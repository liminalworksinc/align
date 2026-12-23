// A busy computer: the app starts the hook, and the event it writes to the hook's input arrives later than the hook's
// own 300 ms (hook.ts INPUT_WAIT_MS). The event is still handled as if it had come at once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { renderHot } from "../src/hot.ts";
import { layout, localId } from "../src/shared/layout.ts";
import { readJson } from "../src/shared/fsx.ts";
import type { HotState } from "../src/shared/types.ts";
import { syncOnce } from "../src/sync.ts";
import { FakeServer } from "./fake-server.ts";
import { ctxFor, HOOK, makeEnv, runCli, shareSession, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

interface Ran {
  denied: string | null;
  context: string;
  ms: number;
}

/** The hook as the app runs it, its input written `late` ms after it starts; `null` never. */
function hook(t: TestEnv, event: string, input: object | string, late: number | null): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [HOOK, "claude", event], { env: t.env, stdio: ["pipe", "pipe", "ignore"] });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.stdin.on("error", () => {});
    p.on("error", reject);
    p.on("close", () => {
      const out = text ? JSON.parse(text).hookSpecificOutput : null;
      resolve({ denied: out?.permissionDecision === "deny" ? out.permissionDecisionReason : null, context: out?.additionalContext ?? "", ms: Date.now() - t0 });
    });
    if (late !== null) setTimeout(() => p.stdin.end(typeof input === "string" ? input : JSON.stringify(input)), late);
  });
}

const LATE = 1_200;

describe("an event that reaches the hook late", () => {
  test("a session's start: it opens with the goal of its folder, is shared toward it, and a hold on the goal blocks it", async () => {
    const fake = new FakeServer();
    await fake.start();
    const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10" });
    cleanups.push(() => t.cleanup());
    cleanups.push(() => fake.stop());
    assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
    const cwd = path.join(t.root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const rule = await runCli(t, ["share", "--dir", cwd, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);
    assert.equal(rule.code, 0, rule.stderr);
    const sid = "aaaaaaaa-1111-2222-3333-444444444444";
    const start = await hook(t, "SessionStart", { session_id: sid, source: "startup", cwd }, LATE);
    assert.match(start.context, /Ship the v2 onboarding flow/);
    const ctx = ctxFor(t);
    cleanups.push(() => ctx.db.close());
    await syncOnce(ctx, { tailBudgetMs: 200 });
    const share = readJson<HotState>(layout.hot(t.home, localId("claude-code", sid)))?.share;
    assert.equal(share?.state, "shared");
    fake.holdGoal("ws_acme", "g_ship", [share!.session_key], "Wait for the review");
    await syncOnce(ctx, { tailBudgetMs: 200 });
    assert.match((await hook(t, "PreToolUse", { session_id: sid, tool_name: "Bash", tool_input: { command: "ls" }, cwd }, 0)).denied ?? "", /Wait for the review/);
  });

  test("a tool call: a stopped session's is refused in its own words, and another session's runs", async () => {
    const t = makeEnv();
    cleanups.push(() => t.cleanup());
    const ctx = ctxFor(t);
    cleanups.push(() => ctx.db.close());
    const lid = shareSession(ctx, "claude-code", "stopped");
    ctx.db.prepare("INSERT INTO latches(local_id, stopped, directive_id, seq, at) VALUES(?,1,'dir_stop',1,?)").run(lid, new Date().toISOString());
    renderHot(ctx, lid);
    const call = (session_id: string, late: number | null) => hook(t, "PreToolUse", { session_id, tool_name: "Bash", tool_input: { command: "ls" }, cwd: t.root }, late);
    assert.match((await call("stopped", LATE)).denied ?? "", /this session was stopped/);
    assert.equal((await call("another", LATE)).denied, null);
    // Input that never comes: whose call it is stays unknown, so it is refused, without saying that it was stopped.
    const never = await call("another", null);
    assert.match(never.denied ?? "", /could not tell in time which session it belongs to, .* Try the call again\. If it is refused again, tell the user/);
    assert.doesNotMatch(never.denied ?? "", /this session was stopped/);
    assert.ok(never.ms < 4_500, `it answered before the app's own 5 s: ${never.ms} ms`);
    // Input that came and names no session (none in it, not JSON, or cut at 8 MB): the same call is refused every time, so
    // it is not told to try again.
    const event = { tool_name: "Bash", tool_input: { command: "ls" }, cwd: t.root };
    const large = JSON.stringify({ ...event, tool_input: { content: "x".repeat(9 * 1024 * 1024) }, session_id: "another" });
    for (const input of [event, "not json", large]) {
      const unnamed = await hook(t, "PreToolUse", input, 0);
      assert.match(unnamed.denied ?? "", /could not read which session it belongs to .* `align latch status` in a terminal shows it\. Tell the user and wait for instructions\.$/);
      assert.doesNotMatch(unnamed.denied ?? "", /Try the call again/);
    }
    ctx.db.prepare("UPDATE latches SET stopped=0 WHERE local_id=?").run(lid);
    renderHot(ctx, lid);
    for (const input of [event, "not json", large]) assert.equal((await hook(t, "PreToolUse", input, 0)).denied, null, "nothing on this computer is stopped");
  });
});
