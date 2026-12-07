// The friction budget, counted the way a coding app meets it: through the MCP server's request handler, with a
// software approval key that records every window. Acceptance checks 1 and 2. The timing check (3) runs alone, in
// perf/v3-friction.bench.test.ts. Every repository is synthetic.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import type { V3Runtime } from "../../src/supervision/v3/runtime.ts";
import { setV3RuntimeForTests } from "../../src/supervision/v3/tools.ts";
import { makeStack, scratchDir, stopStacks, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-friction-");
const savedSwitch = process.env.ALIGN_V3;
afterEach(() => {
  setV3RuntimeForTests(null);
  if (savedSwitch === undefined) delete process.env.ALIGN_V3; else process.env.ALIGN_V3 = savedSwitch;
});
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";

interface Called { readonly isError?: boolean; readonly out: Record<string, any> }
/** One coding app connected to the MCP server. `calls` counts the tool calls it made. */
async function codingApp(rt: V3Runtime, clientName: string) {
  process.env.ALIGN_V3 = "1";
  setV3RuntimeForTests(rt);
  const db = openDb(path.join(fs.mkdtempSync(path.join(scratch, "agent-")), "align.db"));
  const opened = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "1" } } });
  assert.ok(opened.newSession);
  const session = opened.newSession;
  const counter = { calls: 0 };
  const call = async (name: string, args: object): Promise<Called> => {
    counter.calls++;
    // As the installed daemon serves it: observation mode.
    const { response } = await handleRpc(db, null, session, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, Date.now(), "supervisor", null, true);
    const result = (response as { result: { isError?: boolean; structuredContent?: Record<string, any> } }).result;
    return { isError: result.isError, out: result.structuredContent ?? {} };
  };
  return { call, counter };
}

test("acceptance 1 and 2: one window the first time in a repository, none after, one tool call for each request", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const app = await codingApp(s.rt, "antigravity-client");
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Synthetic\n" });

  // 1. The first review in a new repository.
  s.replies.push(textReply("add subtracts."));
  const first = await app.call("align_review", { prompt: "Review add.", cwd: repo.root });
  assert.equal(first.out.status, "done");
  assert.match(first.out.review, /add subtracts\./);
  assert.equal(first.out.first_use, true);
  assert.equal(s.helper.calls.length, 1, "exactly one window");
  assert.equal(app.counter.calls, 1, "exactly one tool call");

  // 2. A second review and a change in that repository.
  s.replies.push(textReply("Still subtracts."));
  const second = await app.call("align_review", { prompt: "Review it again.", cwd: repo.root });
  assert.equal(second.out.status, "done");
  assert.equal(second.out.first_use, false);
  assert.equal(app.counter.calls, 2);
  s.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Fixed add."));
  const changed = await app.call("align_change", { instruction: "Fix add.", cwd: repo.root });
  assert.equal(changed.out.status, "done");
  assert.equal(changed.out.landed, "applied");
  assert.equal(repo.read("src/app.ts"), APP.replace("a - b", "a + b"));
  assert.equal(app.counter.calls, 3, "one tool call for the change");
  assert.equal(s.helper.calls.length, 1, "no window after the first");

  // A second coding app in the same repository is a new place for results to go, so it gets its own single window.
  const other = await codingApp(s.rt, "claude-code");
  await other.call("align_review", { prompt: "Review add.", cwd: repo.root });
  assert.equal(s.helper.calls.length, 2);
  await other.call("align_review", { prompt: "And again.", cwd: repo.root });
  assert.equal(s.helper.calls.length, 2);
});
