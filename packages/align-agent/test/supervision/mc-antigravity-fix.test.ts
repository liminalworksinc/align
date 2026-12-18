// Antigravity fixes (spec 5.2.2): double-encoded hook args, the camelCase and snake_case command keys in the sibling
// write scan, and Windows drive folders from transcript tool args. All conversations, folders, commands and payloads in
// this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { folderFromArgs, initAntigravityState, parseAntigravityLine } from "../../src/supervision/spend/antigravity.ts";
import { shellWrites } from "../../src/hooks/siblings.ts";
import { daemon, hook } from "./helpers.ts";

const nested = (args: unknown) => ({ conversationId: "syn-ag", toolCall: { id: "c1", name: "run_command", args } });
const DOUBLE = { CommandLine: "\"git status\"", Cwd: "\"/syn/repo\"" };

test("double-encoded CommandLine and Cwd are decoded for Antigravity only", () => {
  const ag = parseHookInput("antigravity", "PreToolUse", nested(DOUBLE), new Map());
  assert.ok(ag);
  assert.deepEqual(ag.tool_input, { CommandLine: "git status", Cwd: "/syn/repo" });
  assert.equal(ag.tool_name, "run_command");
  assert.equal(ag.session_id, "syn-ag");
  // A whole args object sent as a JSON string is decoded too; values that were never encoded stay as they are.
  const whole = parseHookInput("antigravity", "PreToolUse", nested(JSON.stringify(DOUBLE)), new Map());
  assert.deepEqual(whole?.tool_input, { CommandLine: "git status", Cwd: "/syn/repo" });
  const plain = parseHookInput("antigravity", "PreToolUse", { conversationId: "syn-ag", toolName: "run_command", toolInput: { CommandLine: "ls -la", Blocking: true } }, new Map());
  assert.deepEqual(plain?.tool_input, { CommandLine: "ls -la", Blocking: true });
  const list = parseHookInput("antigravity", "PreToolUse", { conversationId: "syn-ag", toolName: "x", toolInput: ["a", "b"] }, new Map());
  assert.deepEqual(list?.tool_input, ["a", "b"], "an array passes through");
  assert.equal(parseHookInput("antigravity", "PreToolUse", { conversationId: "syn-ag", toolName: "x" }, new Map())?.tool_input, null);

  // Every other flavor gets the args exactly as sent.
  for (const harness of ["claude", "codex", "cursor", "gemini", "opencode"]) {
    const other = parseHookInput(harness, "PreToolUse", { session_id: "syn-x", ...nested(DOUBLE) }, new Map());
    assert.deepEqual(other?.tool_input, DOUBLE, harness);
    const str = parseHookInput(harness, "PreToolUse", { session_id: "syn-x", tool_name: "Bash", tool_input: JSON.stringify(DOUBLE) }, new Map());
    assert.equal(str?.tool_input, JSON.stringify(DOUBLE), `${harness}: a string input stays a string`);
  }
});

test("daemon round trip: an Antigravity run_command with double-encoded args records the plain command", async () => {
  const d = await daemon();
  try {
    assert.equal((await hook(d.port, "antigravity", "PreToolUse", nested(DOUBLE))).exit_code, 0);
    assert.equal((await hook(d.port, "antigravity", "PostToolUse", nested(DOUBLE))).exit_code, 0);
    const rows = d.ctx.db.prepare("SELECT kind, target, status, cmd_prefix, args_redacted FROM exec_events WHERE session_id = 'syn-ag'").all() as Record<string, unknown>[];
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { kind: "git", target: "git status", status: "ok", cmd_prefix: "git status", args_redacted: '{"CommandLine":"git status","Cwd":"/syn/repo"}' });
  } finally {
    await d.close();
  }
});

test("transcript tool args name a working folder on Windows drives and POSIX paths, never under .gemini", () => {
  const sessions = (args: Record<string, unknown>) => {
    const st = initAntigravityState(path.join("/syn", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl"));
    const line = JSON.stringify({ type: "PLANNER_RESPONSE", model: "custom-gpt-6-2-sol-high", step_index: 1, input_tokens: 0, output_tokens: 0,
      created_at: "2026-11-20T10:00:00.000Z", tool_calls: [{ id: "t1", name: "view_file", args }] });
    return parseAntigravityLine(line, st).filter((e) => e.kind === "session").map((e) => (e as { cwd: string | null }).cwd);
  };
  // Transcripts double-encode values too; decodeArgs runs before the folder is taken.
  assert.deepEqual(sessions({ AbsolutePath: JSON.stringify("C:\\work\\repo\\src\\a.ts") }), [null, "C:\\work\\repo\\src"]);
  assert.deepEqual(sessions({ AbsolutePath: "C:/work/repo/src/a.ts" }), [null, "C:/work/repo/src"]);
  assert.deepEqual(sessions({ Cwd: JSON.stringify("D:\\proj") }), [null, "D:\\proj"]);
  assert.deepEqual(sessions({ AbsolutePath: JSON.stringify("C:\\Users\\u\\.gemini\\antigravity\\brain\\x.md") }), [null], ".gemini on Windows is never a project folder");
  assert.deepEqual(sessions({ AbsolutePath: "/home/u/.gemini/antigravity/brain/x.md" }), [null]);
  assert.deepEqual(sessions({ AbsolutePath: "/syn/repo/a.ts" }), [null, "/syn/repo"], "POSIX paths unchanged");
  assert.deepEqual(sessions({ AbsolutePath: "relative\\a.ts" }), [null]);

  assert.equal(folderFromArgs({ TargetFile: "E:\\code\\app\\main.py" }), "E:\\code\\app");
  assert.equal(folderFromArgs({ path: "/syn/repo/src/x.ts" }), "/syn/repo/src");
  assert.equal(folderFromArgs({ Cwd: "\\\\server\\share\\x" }), null, "a network path is not a drive path");
  assert.equal(folderFromArgs({ Cwd: "C:" }), null, "a bare drive is not a folder");
  assert.equal(folderFromArgs(null), null);
});

test("the sibling write scan reads commandLine and command_line", () => {
  for (const key of ["command", "CommandLine", "commandLine", "command_line", "cmd"]) {
    const writes = shellWrites("run_command", { [key]: "echo x > out.txt" }, "/syn/repo");
    assert.deepEqual(writes.map((w) => path.basename(w)), ["out.txt"], key);
  }
  assert.deepEqual(shellWrites("run_command", { CommandLine: "cat out.txt" }, "/syn/repo"), []);
});

test("parsing a 2 KB double-encoded Antigravity payload stays fast (p95 under 0.5 ms over 2,000 runs)", () => {
  const command = `npm run build && ${"echo synthetic-step && ".repeat(80)}npm test`.slice(0, 1900);
  const body = nested({ CommandLine: JSON.stringify(command), Cwd: JSON.stringify("/syn/repo"), Blocking: true, WaitMsBeforeAsync: 500 });
  assert.ok(JSON.stringify(body).length >= 2000);
  const manifests = new Map();
  for (let i = 0; i < 200; i++) parseHookInput("antigravity", "PreToolUse", body, manifests);
  const times: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t = process.hrtime.bigint();
    const r = parseHookInput("antigravity", "PreToolUse", body, manifests);
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
    if (i === 0) assert.equal((r?.tool_input as { CommandLine: string }).CommandLine, command);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`antigravity parseHookInput 2 KB payload: p50 ${times[1000].toFixed(4)} ms, p95 ${p95.toFixed(4)} ms`);
  assert.ok(p95 < 0.5, `p95 ${p95} ms`);
});
