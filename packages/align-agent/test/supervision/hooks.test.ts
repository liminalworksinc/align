// Native hook endpoints. Payloads are SYNTHETIC but follow each harness's documented field casing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { daemon, hook, fakeRepo } from "./helpers.ts";
import { steer, control } from "../../src/supervision/engine/mailbox.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";

const claude = (session: string, extra: Record<string, unknown>) => ({ session_id: session, cwd: "/synthetic/repo", hook_event_name: "PreToolUse", ...extra });

test("parallel PreToolUse hooks deliver a pending message exactly once", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "claude", "SessionStart", { session_id: "par", cwd: "/synthetic/repo", source: "startup" });
    steer(d.ctx.db, { target: { session_id: "par" }, mode: "mid_turn_advisory", message: "Prefer the existing parser." });
    const outs = await Promise.all(
      Array.from({ length: 12 }, (_, i) => hook(d.port, "claude", "PreToolUse", claude("par", { tool_name: "Read", tool_use_id: `t${i}`, tool_input: { file_path: `/synthetic/repo/f${i}.ts` } }))),
    );
    const delivered = outs.filter((o) => o.stdout.includes("Prefer the existing parser."));
    assert.equal(delivered.length, 1);
    const j = JSON.parse(delivered[0].stdout);
    assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(j.hookSpecificOutput.additionalContext, /Align supervisor message/);
    assert.equal(d.ctx.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE kind = 'steer_delivered'").get().n, 1);
  } finally {
    await d.close();
  }
});

test("Antigravity advisories go out on PreInvocation as injectSteps; Claude uses additionalContext", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "antigravity", "SessionStart", { conversationId: "ag-1", cwd: "/synthetic/repo" });
    steer(d.ctx.db, { target: { session_id: "ag-1" }, mode: "mid_turn_advisory", message: "Run the unit tests before pushing." });
    // PostToolUse cannot inject in Antigravity: it returns {} and leaves the message pending.
    const post = await hook(d.port, "antigravity", "PostToolUse", { conversationId: "ag-1", toolName: "view_file", toolInput: { AbsolutePath: "/synthetic/repo/a.ts" } });
    assert.equal(post.stdout, "{}");
    const pre = await hook(d.port, "antigravity", "PreInvocation", { conversationId: "ag-1" });
    const j = JSON.parse(pre.stdout);
    assert.match(j.injectSteps[0].systemMessage.systemMessage, /Run the unit tests before pushing\./);

    await hook(d.port, "claude", "SessionStart", { session_id: "cc-1", cwd: "/synthetic/repo" });
    steer(d.ctx.db, { target: { session_id: "cc-1" }, mode: "next_turn", message: "Next turn: summarize the diff." });
    const p = JSON.parse((await hook(d.port, "claude", "UserPromptSubmit", { session_id: "cc-1", prompt: "go" })).stdout);
    assert.equal(p.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(p.hookSpecificOutput.additionalContext, /summarize the diff/);
  } finally {
    await d.close();
  }
});

test("block guardrails and pause latches deny with JSON plus exit 2 for Claude/Codex, decision deny for Antigravity", async () => {
  const d = await daemon();
  try {
    const repo = fakeRepo("svc", "main");
    await hook(d.port, "claude", "SessionStart", { session_id: "g1", cwd: repo });
    addGuardrail(d.ctx.db, { scope: "repo", target_id: repo, enforcement: "block", rule_type: "deny_git_push", label: "release freeze" });
    const out = await hook(d.port, "claude", "PreToolUse", { session_id: "g1", cwd: repo, tool_name: "Bash", tool_use_id: "b1", tool_input: { command: "git push origin main" } });
    assert.equal(out.exit_code, 2);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.stderr, /release freeze/);
    const ok = await hook(d.port, "codex", "PreToolUse", { session_id: "g1", cwd: repo, tool_name: "shell", tool_use_id: "b2", tool_input: { command: ["bash", "-lc", "git status"] } });
    assert.equal(ok.exit_code, 0);

    await hook(d.port, "antigravity", "SessionStart", { conversationId: "ag-p", cwd: repo });
    control(d.ctx.db, d.home, { session_id: "ag-p", action: "pause", reason: "reviewing" });
    const ag = await hook(d.port, "antigravity", "PreToolUse", { conversationId: "ag-p", toolName: "run_command", toolInput: { CommandLine: "ls" } });
    assert.deepEqual(JSON.parse(ag.stdout).decision, "deny");
    const ev = d.ctx.db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = 'ag-p'").get() as any;
    assert.deepEqual({ ...ev }, { status: "denied", error_summary: "paused" });
  } finally {
    await d.close();
  }
});

test("Stop: stop_gate keeps the agent going once; continuationActive / stop_hook_active prevents a loop", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "antigravity", "SessionStart", { conversationId: "ag-s" });
    steer(d.ctx.db, { target: { session_id: "ag-s" }, mode: "stop_gate", message: "Also update the changelog." });
    steer(d.ctx.db, { target: { session_id: "ag-s" }, mode: "stop_gate", message: "Second gate." });
    const looping = await hook(d.port, "antigravity", "Stop", { conversationId: "ag-s", continuationActive: true });
    assert.equal(looping.stdout, "{}");
    const s = JSON.parse((await hook(d.port, "antigravity", "Stop", { conversationId: "ag-s", continuationActive: false })).stdout);
    assert.equal(s.decision, "continue");
    assert.match(s.reason, /changelog/);
    await hook(d.port, "claude", "SessionStart", { session_id: "cc-s" });
    steer(d.ctx.db, { target: { session_id: "cc-s" }, mode: "stop_gate", message: "Run lint." });
    assert.equal((await hook(d.port, "claude", "Stop", { session_id: "cc-s", stop_hook_active: true })).stdout, "");
    assert.equal(JSON.parse((await hook(d.port, "claude", "Stop", { session_id: "cc-s", stop_hook_active: false })).stdout).decision, "block");
  } finally {
    await d.close();
  }
});

test("AskUserQuestion and ask_question become open escalations; the answered tool call closes them", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "claude", "PreToolUse", { session_id: "q1", cwd: "/synthetic/repo", tool_name: "AskUserQuestion", tool_use_id: "ask1", tool_input: { questions: [{ question: "Which DB?", header: "DB", options: [{ label: "Postgres" }, { label: "SQLite" }] }] } });
    await hook(d.port, "antigravity", "PreToolUse", { conversationId: "q2", toolName: "ask_question", toolInput: { question: "Ship now?" } });
    const rows = d.ctx.db.prepare("SELECT escalation_id, session_id, kind, question_text, options_json, status FROM escalations ORDER BY session_id").all() as any[];
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].kind, rows[0].question_text, JSON.parse(rows[0].options_json)], ["decision_fork", "Which DB?", ["Postgres", "SQLite"]]);
    assert.equal(rows[1].kind, "clarification");
    assert.equal(d.ctx.db.prepare("SELECT status FROM sessions WHERE session_id = 'q1'").get().status, "waiting_for_input");
    await hook(d.port, "claude", "PostToolUse", { session_id: "q1", tool_name: "AskUserQuestion", tool_use_id: "ask1", tool_input: {}, tool_response: { answers: { DB: "SQLite" } } });
    assert.equal(d.ctx.db.prepare("SELECT status FROM escalations WHERE session_id = 'q1'").get().status, "answered");
    assert.equal(d.ctx.db.prepare("SELECT status FROM sessions WHERE session_id = 'q1'").get().status, "active");
  } finally {
    await d.close();
  }
});

test("Codex PostToolUse confirms edits by content hash: unchanged file is unconfirmed, changed file is ok", async () => {
  const d = await daemon();
  try {
    const repo = fakeRepo("cx", "main");
    const f = path.join(repo, "a.ts");
    fs.writeFileSync(f, "one\n");
    const patch = `*** Begin Patch\n*** Update File: a.ts\n@@\n-one\n+two\n*** End Patch`;
    await hook(d.port, "codex", "PreToolUse", { session_id: "cx1", cwd: repo, tool_name: "apply_patch", tool_use_id: "p1", tool_input: { command: patch } });
    await hook(d.port, "codex", "PostToolUse", { session_id: "cx1", cwd: repo, tool_name: "apply_patch", tool_use_id: "p1", tool_input: { command: patch }, tool_response: "Done" });
    await hook(d.port, "codex", "PreToolUse", { session_id: "cx1", cwd: repo, tool_name: "apply_patch", tool_use_id: "p2", tool_input: { command: patch } });
    fs.writeFileSync(f, "two\n");
    await hook(d.port, "codex", "PostToolUse", { session_id: "cx1", cwd: repo, tool_name: "apply_patch", tool_use_id: "p2", tool_input: { command: patch }, tool_response: "Done" });
    const rows = d.ctx.db.prepare("SELECT call_id, target, status FROM exec_events WHERE status <> 'started' ORDER BY event_id").all() as any[];
    assert.deepEqual(rows.map((r) => [r.call_id, r.target, r.status]), [["p1", f, "unconfirmed"], ["p2", f, "ok"]]);
  } finally {
    await d.close();
  }
});

test("hook.js forwards to align-d, and fails closed on a mirrored pause latch when align-d is down", async () => {
  const d = await daemon();
  const run = (port: number, args: string[], stdin: unknown) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const p = spawn(process.execPath, ["src/supervision/hook.ts", ...args], { env: { ...process.env, ALIGN_PORT: String(port), ALIGN_HOME: d.home } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (c) => (stdout += c));
      p.stderr.on("data", (c) => (stderr += c));
      p.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
      p.stdin.end(JSON.stringify(stdin));
    });
  try {
    await hook(d.port, "claude", "SessionStart", { session_id: "hk", cwd: "/synthetic/repo" });
    const up = await run(d.port, ["claude", "PreToolUse"], { session_id: "hk", tool_name: "Read", tool_use_id: "r1", tool_input: { file_path: "/synthetic/repo/x" } });
    assert.equal(up.code, 0);
    control(d.ctx.db, d.home, { session_id: "hk", action: "pause", reason: "investigating" });
  } finally {
    await d.close();
  }
  // align-d is gone now. Unknown sessions fail open; the paused one fails closed from the latch file.
  const open = await run(d.port, ["claude", "PreToolUse"], { session_id: "other", tool_name: "Read" });
  assert.equal(open.code, 0);
  assert.equal(open.stdout, "");
  const closed = await run(d.port, ["claude", "PreToolUse"], { session_id: "hk", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(closed.code, 2);
  assert.equal(JSON.parse(closed.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(closed.stderr, /investigating/);
});

test("manifest adapters map custom hook fields (Tier B)", async () => {
  const base = await daemon();
  const home = base.home;
  await base.close();
  fs.mkdirSync(path.join(home, "adapters"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "adapters", "synthetic.json"),
    JSON.stringify({ id: "synthharness", hooks: { events: { BeforeTool: "pre_tool" }, field_map: { session_id: "meta.sid", tool_name: "call.name", tool_input: "call.args", cwd: "meta.dir" } } }),
  );
  const { startDaemon } = await import("../../src/supervision/daemon.ts");
  const d = await startDaemon({ home, port: 0, workers: false });
  try {
    addGuardrail(d.ctx.db, { scope: "session", target_id: "m1", enforcement: "block", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "rm -rf" } });
    const out = await hook(d.port, "synthharness", "BeforeTool", { meta: { sid: "m1", dir: "/synthetic/repo" }, call: { name: "shell", args: { command: "rm -rf /" } } });
    assert.equal(JSON.parse(out.stdout).decision, "deny");
  } finally {
    await d.close();
  }
});

test("legacy hook calls (no PostToolUse) enforce guardrails but leave the record to the transcript tailer", async () => {
  const d = await daemon();
  try {
    const { request } = await import("./helpers.ts");
    const call = async (event: string, body: unknown) => (await request(d.port, "POST", `/hook/claude/${event}?legacy=1`, body)).json;
    await call("SessionStart", { session_id: "old-s", cwd: "/synthetic/repo" });
    addGuardrail(d.ctx.db, { scope: "session", target_id: "old-s", enforcement: "block", rule_type: "deny_git_push" });
    const ok = await call("PreToolUse", { session_id: "old-s", tool_name: "Read", tool_use_id: "r1", tool_input: { file_path: "/synthetic/repo/a" } });
    assert.equal(ok.exit_code, 0);
    const push = await call("PreToolUse", { session_id: "old-s", tool_name: "Bash", tool_use_id: "p1", tool_input: { command: "git push" } });
    assert.equal(push.exit_code, 2);
    const s = d.ctx.db.prepare("SELECT capture_tier FROM sessions WHERE session_id = 'old-s'").get() as any;
    assert.equal(s.capture_tier, "watcher"); // the tailer keeps the record; legacy hooks never take it over
    const rows = d.ctx.db.prepare("SELECT status FROM exec_events WHERE session_id = 'old-s'").all() as any[];
    assert.deepEqual(rows.map((r) => r.status), ["denied"]); // only the denial is recorded; no dangling "started"
    assert.equal(d.ctx.db.prepare("SELECT COUNT(*) AS n FROM open_calls").get().n, 0);
  } finally {
    await d.close();
  }
});

test("all rows of a multi-file hook share scrubbed arguments only for that call", async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  for (const id of ["first", "second"]) {
    const session = "multiple-edits";
    const tool_input = { command: `echo ${id} > a.ts && echo ${id} > b.ts`, password: "synthetic-value" };
    const call = claude(session, { tool_name: "Bash", tool_use_id: id, tool_input });
    await hook(d.port, "claude", "PreToolUse", call);
    await hook(d.port, "claude", "PostToolUse", { ...call, hook_event_name: "PostToolUse", tool_response: { exit_code: 0 } });
    const rows = d.ctx.db.prepare("SELECT args_redacted FROM exec_events WHERE session_id = ? AND call_id LIKE ?").all(session, id + "%");
    assert.ok(rows.length >= 3);
    const args = rows.map(row => String(row.args_redacted));
    assert.equal(new Set(args).size, 1);
    assert.ok(args[0].includes(id));
    assert.doesNotMatch(args[0], /synthetic-value/);
  }
});
