// Spend parsers through the real tailer. Every transcript line below is SYNTHETIC (shapes follow the harness formats;
// ids and content are made up).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb, tmpHome } from "./helpers.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const iso = (min: number) => new Date(NOW - 60 * 60_000 + min * 60_000).toISOString();

function roots() {
  const base = tmpHome();
  const r = { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() };
  return r;
}
function write(file: string, lines: unknown[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const t = new Date(NOW - 60_000);
  fs.utimesSync(file, t, t);
}
const spend = (db: any) => db.prepare("SELECT * FROM spend_events ORDER BY request_key").all() as any[];

test("Antigravity PLANNER_RESPONSE lines become one spend row per step, keyed by conversation and step", () => {
  const { db } = tmpDb();
  const r = roots();
  const file = path.join(r.geminiDir, "antigravity", "brain", "conv-synthetic-1", "transcript.jsonl");
  write(file, [
    { type: "USER_INPUT", created_at: iso(0) },
    { type: "PLANNER_RESPONSE", model: "gemini-2.5-pro", input_tokens: 10_000, cache_read_tokens: 2000, output_tokens: 500, step_index: 1, created_at: iso(1), tool_calls: [{ id: "tc1", name: "run_command", args: { CommandLine: "npm test" } }] },
    { type: "PLANNER_RESPONSE", model: "gemini-9-synthetic", input_tokens: 7, cache_read_tokens: 0, output_tokens: 3, step_index: 2, created_at: iso(2) },
    { type: "PLANNER_RESPONSE", model: "gemini-2.5-pro", input_tokens: 10_000, cache_read_tokens: 2000, output_tokens: 500, step_index: 1, created_at: iso(1) },
  ]);
  const t = new Tailer(db, r);
  t.poll(NOW);
  const rows = spend(db);
  assert.deepEqual(rows.map((x) => x.request_key), ["antigravity:conv-synthetic-1:step:1", "antigravity:conv-synthetic-1:step:2"]);
  // 10k in at $1.25/MTok + 2k cached at $0.31 + 500 out at $10 = 0.0125 + 0.00062 + 0.005
  assert.equal(rows[0].cost_micros, 18_120);
  assert.equal(rows[0].provider, "google");
  assert.equal(rows[1].pricing_basis, "unpriced");
  assert.equal(rows[1].cost_micros, null);
  assert.equal(rows[1].input_tokens, 7);
  // The planned tool call is recorded for a session without hooks.
  const ev = db.prepare("SELECT kind, target, status FROM exec_events").get() as any;
  assert.deepEqual({ ...ev }, { kind: "shell", target: "npm test", status: "unconfirmed" });
});

test("Claude transcripts dedupe by requestId, wait for the finalized row, and keep unsplit cache writes unpriced", () => {
  const { db } = tmpDb();
  const r = roots();
  const file = path.join(r.claudeDir, "projects", "-synthetic-repo", "sess-claude-1.jsonl");
  const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 };
  write(file, [
    { type: "user", sessionId: "sess-claude-1", cwd: "/synthetic/repo", promptId: "p1", timestamp: iso(0), message: { role: "user", content: "synthetic prompt" } },
    { type: "assistant", sessionId: "sess-claude-1", requestId: "req_1", timestamp: iso(1), message: { id: "msg_1", model: "claude-sonnet-5-5", usage: { ...usage, output_tokens: 10 }, stop_reason: null, content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } },
    { type: "assistant", sessionId: "sess-claude-1", requestId: "req_1", timestamp: iso(1), message: { id: "msg_1", model: "claude-sonnet-5-5", usage, stop_reason: "tool_use", content: [] } },
    { type: "user", sessionId: "sess-claude-1", timestamp: iso(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "Exit code 1\nFAIL" }] } },
    { type: "assistant", sessionId: "sess-claude-1", requestId: "req_2", timestamp: iso(3), message: { id: "msg_2", model: "claude-sonnet-5-5", usage: { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: 400 }, stop_reason: "end_turn", content: [] } },
  ]);
  new Tailer(db, r).poll(NOW);
  const rows = spend(db);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].request_key, "claude-code:req_1");
  assert.equal(rows[0].output_tokens, 50); // finalized row, not the partial one
  assert.equal(rows[0].pricing_basis, "estimated");
  assert.equal(rows[1].pricing_basis, "unpriced");
  assert.equal(rows[1].unpriced_reason, "untyped_cache_write");
  assert.equal(rows[1].cache_write_unsplit, 400);
  const ev = db.prepare("SELECT kind, target, status, exit_code FROM exec_events WHERE status <> 'started'").get() as any;
  assert.deepEqual({ ...ev }, { kind: "shell", target: "npm test", status: "error", exit_code: 1 });
  const sess = db.prepare("SELECT workstream_id, capture_tier FROM sessions").get() as any;
  assert.deepEqual({ ...sess }, { workstream_id: "repo@nogit", capture_tier: "watcher" });
});

test("Codex rollouts: token_usage_record keyed by response_id, model from turn_context, guardian unpriced", () => {
  const { db } = tmpDb();
  const r = roots();
  const dir = path.join(r.codexHome, "sessions", "2026", "11", "24");
  write(path.join(dir, "rollout-synthetic-main.jsonl"), [
    { type: "session_meta", timestamp: iso(0), payload: { id: "thr-1", session_id: "codex-sess-1", cwd: "/synthetic/repo", thread_source: "user" } },
    { type: "turn_context", timestamp: iso(0), payload: { model: "gpt-5.5", turn_id: "t1" } },
    { type: "token_usage_record", timestamp: iso(1), payload: { response_id: "resp_1", usage: { input_tokens: 10_000, cached_input_tokens: 8000, output_tokens: 100, cache_write_input_tokens: 0 } } },
    { type: "token_usage_record", timestamp: iso(1), payload: { response_id: "resp_1", usage: { input_tokens: 10_000, cached_input_tokens: 8000, output_tokens: 100, cache_write_input_tokens: 0 } } },
    { type: "response_item", timestamp: iso(2), payload: { type: "function_call", name: "shell", call_id: "call_1", arguments: JSON.stringify({ command: ["bash", "-lc", "git push origin main"] }) } },
    { type: "response_item", timestamp: iso(2), payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ output: "rejected", metadata: { exit_code: 1 } }) } },
  ]);
  write(path.join(dir, "rollout-synthetic-guardian.jsonl"), [
    { type: "session_meta", timestamp: iso(0), payload: { id: "thr-2", session_id: "codex-sess-1", parent_thread_id: "thr-1", thread_source: "guardian_review" } },
    { type: "token_usage_record", timestamp: iso(1), payload: { response_id: "resp_g", usage: { input_tokens: 50, output_tokens: 5 } } },
  ]);
  new Tailer(db, r).poll(NOW);
  const rows = spend(db);
  assert.deepEqual(rows.map((x) => [x.request_key, x.model, x.pricing_basis]), [
    ["codex:resp:resp_1", "gpt-5.5", "estimated"],
    ["codex:resp:resp_g", "codex-auto-review", "unpriced"],
  ]);
  assert.equal(rows[0].input_tokens, 2000); // fresh = 10k - 8k cached
  assert.equal(rows[0].cache_read_tokens, 8000);
  const ev = db.prepare("SELECT kind, target, status, exit_code FROM exec_events WHERE status <> 'started'").get() as any;
  assert.deepEqual({ ...ev }, { kind: "git", target: "git push origin main", status: "error", exit_code: 1 });
});

test("the tailer is incremental: appended lines only, partial lines wait, truncation restarts", () => {
  const { db } = tmpDb();
  const r = roots();
  const file = path.join(r.geminiDir, "antigravity", "conv-inc", "transcript.jsonl");
  write(file, [{ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 1, created_at: iso(0) }]);
  const t = new Tailer(db, r);
  t.poll(NOW);
  fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 2, created_at: iso(1) }) + "\n" + '{"type":"PLANNER_RESP');
  t.poll(NOW);
  assert.equal(spend(db).length, 2);
  fs.appendFileSync(file, 'ONSE","model":"gemini-2.5-flash","input_tokens":1,"output_tokens":1,"step_index":3}\n');
  t.poll(NOW);
  assert.equal(spend(db).length, 3);
  assert.equal(t.stats.gaps, 0);
});

test("a line longer than the read chunk is skipped as a gap instead of stalling the file", () => {
  const { db } = tmpDb();
  const r = roots();
  const file = path.join(r.geminiDir, "antigravity", "conv-big", "transcript.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const huge = JSON.stringify({ type: "USER_INPUT", blob: "x".repeat(9 * 1024 * 1024) });
  const ok = JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-2.5-flash", input_tokens: 1, output_tokens: 1, step_index: 1, created_at: iso(0) });
  fs.writeFileSync(file, huge + "\n" + ok + "\n");
  const t = new Tailer(db, r);
  for (let i = 0; i < 4; i++) t.poll(NOW);
  assert.equal(t.stats.gaps, 1);
  assert.equal(spend(db).length, 1);
});
