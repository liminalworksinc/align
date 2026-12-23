// Codex "code mode" (one `exec` tool running a JS script that calls tools.exec_command / tools.apply_patch), as seen in
// real rollouts. Scripts and outputs below are SYNTHETIC in that shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { codeModeItems, codeModeOutcomes, normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { daemon, hook, tmpDb, tmpHome, put, T0 } from "./helpers.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { brief } from "../../src/supervision/engine/brief.ts";

const SCRIPT = [
  'const a = await tools.exec_command({ cmd: "npm test", workdir: "/synthetic/repo" });',
  "const b = await tools.exec_command({ cmd: ['bash', '-lc', 'git push origin main'] });",
  "await tools.apply_patch(`*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-x\\n+y\\n*** Add File: src/b.ts\\n+z\\n*** End Patch`);",
  "await tools.write_stdin({ session_id: 3, chars: 'q' });",
].join("\n");

test("code-mode scripts expand into one item per nested call, in order", () => {
  const items = codeModeItems(SCRIPT, "/synthetic/repo");
  assert.deepEqual(items, [
    { kind: "shell", target: "npm test" },
    { kind: "git", target: "git push origin main" },
    { kind: "file_edit", target: "/synthetic/repo/src/a.ts" },
    { kind: "file_edit", target: "/synthetic/repo/src/b.ts" },
  ]);
  // Hooks record the outer script once (nested calls fire their own hooks).
  assert.deepEqual(normalizeTool("exec", SCRIPT).items, [{ kind: "control", target: "code_mode_script" }]);
});

test("code-mode outcomes map exit codes onto shell items in order", () => {
  const items = codeModeItems(SCRIPT, "/synthetic/repo");
  const out = codeModeOutcomes(items, 'Script completed\n{"exit_code": 0, "output": "ok"}\n{"exit_code": 1, "output": "rejected"}');
  assert.deepEqual(out.map((o) => o.status), ["ok", "error", "ok", "ok"]);
  const failed = codeModeOutcomes(items, "Script failed\nTypeError: synthetic");
  assert.deepEqual(failed.map((o) => o.status), ["error", "error", "error", "error"]);
  const unknown = codeModeOutcomes(items, "Script completed");
  assert.deepEqual(unknown.map((o) => o.status), ["unconfirmed", "unconfirmed", "ok", "ok"]);
});

test("the tailer records code-mode work from a rollout with per-command outcomes", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const f = path.join(base, ".codex", "sessions", "2026", "11", "24", "rollout-synthetic-cm.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const ts = new Date(Date.now() - 3600_000).toISOString();
  fs.writeFileSync(f, [
    { type: "session_meta", timestamp: ts, payload: { id: "t", session_id: "cm-1", cwd: "/synthetic/repo", thread_source: "user" } },
    { type: "response_item", timestamp: ts, payload: { type: "custom_tool_call", name: "exec", call_id: "x1", input: SCRIPT } },
    { type: "response_item", timestamp: ts, payload: { type: "custom_tool_call_output", call_id: "x1", output: [{ type: "input_text", text: 'Script completed\n{"exit_code": 0}\n{"exit_code": 1}' }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll();
  const rows = db.prepare("SELECT kind, target, status, exit_code FROM exec_events WHERE status <> 'started' ORDER BY event_id").all() as any[];
  assert.deepEqual(rows.map((r) => [r.kind, r.target, r.status, r.exit_code]), [
    ["shell", "npm test", "ok", 0],
    ["git", "git push origin main", "error", 1],
    ["file_edit", "/synthetic/repo/src/a.ts", "ok", null],
    ["file_edit", "/synthetic/repo/src/b.ts", "ok", null],
  ]);
});

test("a Codex check without an exit status failed when its own output says so, and has no result otherwise", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const f = path.join(base, ".codex", "sessions", "2026", "11", "24", "rollout-synthetic-out.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const call = (call_id: string, cmds: string[], output: string) => [
    { type: "response_item", timestamp: ts, payload: { type: "custom_tool_call", name: "exec", call_id, input: cmds.map((cmd) => `text((await tools.exec_command({ cmd: "${cmd}" })).output);`).join("\n") } },
    { type: "response_item", timestamp: ts, payload: { type: "custom_tool_call_output", call_id, output: [{ type: "input_text", text: `Script completed\nOutput:\n${output}` }] } },
  ];
  fs.writeFileSync(f, [
    { type: "session_meta", timestamp: ts, payload: { id: "t", session_id: "cm-2", cwd: "/synthetic/repo", thread_source: "user" } },
    ...call("x1", ["npm test"], "Tests  3 failed | 9 passed (12)"), ...call("x2", ["npm test"], "Tests  12 passed (12)"),
    ...call("x3", ["npm run lint", "npm test"], "Tests  3 failed | 9 passed (12)"), ...call("x4", ["npm run report"], "3 failed"),
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll();
  const rows = db.prepare("SELECT target, status, exit_code, error_summary FROM exec_events WHERE status <> 'started' ORDER BY event_id").all() as any[];
  assert.deepEqual(rows.map((r) => [r.target, r.status, r.exit_code, r.error_summary]), [
    ["npm test", "error", null, "check output reports failures (its exit status is not known)"], ["npm test", "unconfirmed", null, null],
    ["npm run lint", "unconfirmed", null, null], ["npm test", "unconfirmed", null, null], ["npm run report", "unconfirmed", null, null],
  ]);
});

test("a blocked git push inside a code-mode script denies the whole script at the hook", async () => {
  const d = await daemon();
  try {
    await hook(d.port, "codex", "SessionStart", { session_id: "cm-h", cwd: "/synthetic/repo" });
    addGuardrail(d.ctx.db, { scope: "session", target_id: "cm-h", enforcement: "block", rule_type: "deny_git_push" });
    const out = await hook(d.port, "codex", "PreToolUse", { session_id: "cm-h", cwd: "/synthetic/repo", tool_name: "exec", tool_use_id: "s1", tool_input: SCRIPT });
    assert.equal(out.exit_code, 2);
    const ok = await hook(d.port, "codex", "PreToolUse", { session_id: "cm-h", cwd: "/synthetic/repo", tool_name: "exec", tool_use_id: "s2", tool_input: 'await tools.exec_command({ cmd: "ls" });' });
    assert.equal(ok.exit_code, 0);
  } finally {
    await d.close();
  }
});

test("attention keeps at most 4 items per type so other types stay visible", () => {
  const { db } = tmpDb();
  for (let s = 0; s < 7; s++) for (let i = 0; i < 4; i++) put(db, { at: T0 + i, session_id: `spin${s}`, kind: "shell", target: "npm test", status: "error" });
  db.prepare("INSERT INTO escalations (escalation_id, session_id, harness, workstream_id, kind, question_text, status, created_at) VALUES ('e1','spin0','synthetic-test','repo@main','clarification','synthetic?','open',?)").run(T0 - 1000);
  const b = brief(db, { window: "24h" }, T0 + 60_000) as any;
  const counts: Record<string, number> = {};
  for (const a of b.attention) counts[a.type] = (counts[a.type] ?? 0) + 1;
  assert.deepEqual(counts, { waiting_for_input: 1, spin_loop: 4 });
  assert.deepEqual(b.attention_more, { spin_loop: 3 });
});
