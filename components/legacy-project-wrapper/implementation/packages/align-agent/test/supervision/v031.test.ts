// Align 0.3.1: fixes from the 11-25 audit. All sessions, repos, commands and outputs here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { put, tmpDb, tmpHome, T0 } from "./helpers.ts";
import { checkOutputVerdict, judgeCheck, maskedVerify } from "../../src/supervision/engine/commands.ts";
import { outcomeTail } from "../../src/supervision/engine/outcomes.ts";
import { checkLabel, statusFields, verificationFor } from "../../src/supervision/engine/status.ts";
import { cleanPrompt, ingestEvent, recordPrompt, touchSession } from "../../src/supervision/engine/ingest.ts";
import { interestingCodexLine, initCodexState, parseCodexLine } from "../../src/supervision/spend/codex.ts";
import { initAntigravityState, parseAntigravityLine } from "../../src/supervision/spend/antigravity.ts";
import { priceRow } from "../../src/supervision/spend/prices.ts";
import { probeQuietSessions, pushMessage, whenBusy, type WakeDeps } from "../../src/supervision/engine/wake.ts";
import { detectorConfig, promoteToAsset, stalledSessions } from "../../src/supervision/engine/detectors.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { brief, fitBudget, LIMITS } from "../../src/supervision/engine/brief.ts";
import { resolveCwd } from "../../src/supervision/engine/filter.ts";
import { createProject } from "../../src/supervision/engine/projects.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { pruneStale } from "../../src/supervision/engine/compactor.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { resolveWindow, MIN, DAY } from "../../src/supervision/time.ts";

const win = (now: number) => resolveWindow("2h", now);
const where = { sql: "workstream_id = ?", args: ["repo@main"] };

// ---- P0-1: a check whose exit status belongs to a filter never verifies on exit 0 alone ----------------------------

test("masked checks: a pipe or a later command hides the check's exit status; pipefail, set -e and && do not", () => {
  const masked = [
    'python -m unittest test_score.ReplayEngine 2>&1 | grep -E "^(FAIL|ERROR|Ran|OK)"',
    "bash scripts/run_tests.sh 2>&1 | grep -E '^(ERROR|FAIL):' | head -20",
    "node --test test/a.test.ts 2>&1 | tail -30",
    "npm test; echo done",
    "pytest -x || true",
    "(cd repo && npm test) | tail -5",
    "npm run build && npm test | tail",
    "ssh -n box 'cd /synthetic/repo && pytest | tail -3'",
  ];
  for (const c of masked) assert.equal(maskedVerify(c), true, c);
  const honest = [
    "npm test",
    "cd repo && npm test",
    "set -o pipefail; npm test | tail -5",
    "set -euo pipefail\npytest | tee log.txt",
    "npm test && echo ok | tail -1",
    "echo start; npm test",
    "ls | grep x",
  ];
  for (const c of honest) assert.equal(maskedVerify(c), false, c);
});

test("check output verdicts: runner failure markers, clean pass summaries, and neither", () => {
  for (const o of ["FAIL: test_one_replay_per_episode (t.ReplayEngine)", "Ran 3 tests\n\nFAILED (failures=1)", "ℹ pass 0\nℹ fail 1", "✖ failing tests:", "2 failed, 10 passed in 1.2s", "Found 4 errors.", "AssertionError [ERR_ASSERTION]: synthetic", "Traceback (most recent call last):\n  File x"]) {
    assert.equal(checkOutputVerdict(o), "failed", o);
  }
  for (const o of ["ℹ pass 12\nℹ fail 0", "Ran 7 tests in 0.2s\n\nOK", "12 passed in 0.5s", "Found 0 errors. Watching for file changes."]) assert.equal(checkOutputVerdict(o), "passed", o);
  for (const o of ["", "building...", "0 failed"]) assert.notEqual(checkOutputVerdict(o), "failed", o);
});

test("judgeCheck: masked exit 0 with failures is an error, ambiguous is unconfirmed, unmasked exit 0 with failures is unconfirmed", () => {
  const piped = "node --test test/v.test.ts 2>&1 | head -30";
  assert.equal(judgeCheck(piped, "ok", "✖ failing tests:\nAssertionError [ERR_ASSERTION]: the delete left free pages").status, "error");
  assert.equal(judgeCheck(piped, "ok", "ℹ tests 4\nℹ pass 4\nℹ fail 0").status, "ok");
  assert.equal(judgeCheck(piped, "ok", "").status, "unconfirmed");
  assert.equal(judgeCheck(piped, "ok", null).status, "unconfirmed");
  // grep found no failure lines and exited 1: the filter failed, not the tests.
  assert.equal(judgeCheck("npm test 2>&1 | grep FAIL", "error", "").status, "unconfirmed");
  assert.equal(judgeCheck("npm test", "ok", "Traceback (most recent call last):").status, "unconfirmed");
  assert.equal(judgeCheck("npm test", "ok", "12 passed").status, "ok");
  assert.equal(judgeCheck("npm test", "error", "").status, "error");
});

test("a piped failing test run is never 'Verified': the event is an error, the span counts a failure, the brief says Failing", () => {
  const { db } = tmpDb();
  const now = T0 + 10 * MIN;
  put(db, { at: T0, session_id: "w", kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  ingestEvent(db, {
    ts: T0 + MIN, session_id: "w", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell",
    target: 'python -m unittest test_score.ReplayEngine 2>&1 | grep -E "^(FAIL|ERROR|Ran|OK|FAILED)"', status: "ok",
    output: "FAIL: test_one_replay_per_episode (test_score.ReplayEngine)\nRan 7 tests in 7.1s\nFAILED (failures=1)\nShell cwd was reset to /synthetic/repo",
  }, now);
  const row = db.prepare("SELECT status, error_summary FROM exec_events WHERE kind = 'shell'").get() as any;
  assert.equal(row.status, "error");
  assert.match(row.error_summary, /output reports failures/);
  const v = verificationFor(db, where, win(now), now);
  assert.equal(v.state, "failing");
  const s = statusFields(db, where, win(now), now, 1, 1);
  assert.match(s.narrative, /^Failing:.*1 failed/);
  assert.doesNotMatch(s.narrative, /Shell cwd was reset/);
  // Masked with nothing to show: unconfirmed, so still not verified.
  ingestEvent(db, { ts: T0 + 2 * MIN, session_id: "w", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "npx tsc --noEmit | head", status: "ok", output: "" }, now);
  assert.equal(verificationFor(db, where, win(now), now).state, "failing");
});

test("outcome tails skip Claude's 'Shell cwd was reset' line; check labels name the remote check over ssh", () => {
  assert.equal(outcomeTail("16\nShell cwd was reset to /synthetic/ardupilot"), "16");
  assert.equal(checkLabel("ssh -n box 'cd /synthetic/x && sha256sum -c G1.sha256 | grep -vc \": OK$\"'"), "sha256sum on box");
  assert.equal(checkLabel("ssh -p 2222 -o BatchMode=yes dev@box 'pytest -q'"), "pytest on box");
  assert.equal(checkLabel("npm run build"), "npm run build");
});

test("the latest check output comes from the deciding check's span, not an older failing span", () => {
  const { db } = tmpDb();
  const now = T0 + 120 * MIN;
  const run = (at: number, session: string, output: string, status: "ok" | "error") =>
    ingestEvent(db, { ts: at, session_id: session, harness: "synthetic-test", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "npm test", status, output }, now);
  put(db, { at: T0, session_id: "a", kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  run(T0 + MIN, "a", "1 failed, 3 passed", "error");
  // A later, passing check in another session's span with no summary line.
  run(T0 + 60 * MIN, "b", "", "ok");
  const s = statusFields(db, where, win(now), now, 1, 0);
  assert.match(s.narrative, /^Verified/);
  assert.doesNotMatch(s.narrative, /latest check output/);
});

// ---- P0-2: Codex assistant replies ----------------------------------------------------------------------------------

test("Codex: assistant replies with status and id before the role pass the pre-filter and are recorded", () => {
  const line = JSON.stringify({
    timestamp: "2026-11-24T16:49:59.951Z", ordinal: 15, type: "response_item",
    payload: { type: "message", status: "completed", id: "msg_synthetic01", role: "assistant", content: [{ type: "output_text", text: "Synthetic: the parser now handles nested tables and all 14 tests pass." }] },
  });
  assert.equal(interestingCodexLine(line), true);
  const user = JSON.stringify({ type: "response_item", payload: { type: "message", status: "completed", id: "msg_u", role: "user", content: [{ type: "input_text", text: "x" }] } });
  assert.equal(interestingCodexLine(user), false);
  const st = initCodexState("/synthetic/rollout-x.jsonl");
  parseCodexLine(JSON.stringify({ type: "session_meta", timestamp: "2026-11-24T16:49:50.000Z", payload: { id: "t", session_id: "cx-msg", cwd: "/synthetic/repo", thread_source: "user" } }), st);
  const evs = parseCodexLine(line, st);
  assert.ok(evs.some((e: any) => e.kind === "assistant_text" && /nested tables/.test(e.text)), JSON.stringify(evs));
});

// ---- P0-3: busy receipts and wedged turns ---------------------------------------------------------------------------

function wakeWith(agents: unknown[]): { deps: WakeDeps; runs: string[][] } {
  const runs: string[][] = [];
  return {
    runs,
    deps: {
      env: {},
      run: async (cmd, args) => (runs.push([cmd, ...args]), cmd === "claude" && args[0] === "agents" ? { code: 0, stdout: JSON.stringify(agents), stderr: "" } : { code: 1, stdout: "", stderr: "" }),
      start: async () => ({ ok: false, note: "synthetic" }),
      post: async () => ({ status: 500 }),
    },
  };
}

test("busy-session receipts say when each mode lands: next_turn waits for a prompt, stop_gate at stop, mid-turn at the next tool call", async () => {
  const { db } = tmpDb();
  put(db, { at: Date.now(), session_id: "busy-1", harness: "claude-code" });
  const w = wakeWith([{ sessionId: "busy-1", kind: "interactive", status: "busy", name: "b" }]);
  const notes: Record<string, string | null> = {};
  for (const mode of ["next_turn", "stop_gate", "mid_turn_advisory", "mid_turn_interrupt"] as const) {
    const m = steer(db, { target: { session_id: "busy-1" }, mode, message: `synthetic ${mode}`, force: true }).messages[0];
    notes[mode] = (await pushMessage(db, m, w.deps)).note;
  }
  assert.match(notes.next_turn!, /next_turn waits for the next user prompt/);
  assert.doesNotMatch(notes.next_turn!, /next tool call/);
  assert.match(notes.stop_gate!, /when it tries to stop/);
  assert.match(notes.mid_turn_advisory!, /next tool call/);
  assert.match(notes.mid_turn_interrupt!, /next tool call/);
  assert.equal(whenBusy("next_turn").includes("mid_turn_interrupt"), true);
});

test("a live session busy by claude agents but silent for 15 minutes, with no open call, is a stalled session", async () => {
  const { db } = tmpDb();
  const now = Date.now();
  put(db, { at: now - 20 * MIN, session_id: "wedged", harness: "claude-code" });
  put(db, { at: now - 20 * MIN, session_id: "waiting", harness: "claude-code", repo_root: "/synthetic/other" });
  put(db, { at: now - MIN, session_id: "fresh", harness: "claude-code", repo_root: "/synthetic/third" });
  db.prepare("UPDATE sessions SET status = 'active'").run();
  const w = wakeWith([
    { sessionId: "wedged", kind: "interactive", status: "busy" },
    { sessionId: "waiting", kind: "interactive", status: "idle" },
    { sessionId: "fresh", kind: "interactive", status: "busy" },
  ]);
  assert.equal(await probeQuietSessions(db, w.deps, now), 1);
  const items = stalledSessions(db, now, undefined, detectorConfig());
  assert.deepEqual(items.map((i) => [i.session_id, i.detail.reason]), [["wedged", "busy_without_events"]]);
  // Nothing quiet: no probe is spawned at all.
  const { db: db2 } = tmpDb();
  put(db2, { at: now - MIN, session_id: "fresh", harness: "claude-code" });
  const w2 = wakeWith([]);
  assert.equal(await probeQuietSessions(db2, w2.deps, now), 0);
  assert.equal(w2.runs.length, 0);
});

// ---- P1-2, P3-1, P3-2: compact wide briefs, attention hygiene, folder scoping --------------------------------------

test("crowded wide briefs drop repeats (empty lists, zero counts, verification, per-model spend, goal) before latest output or projects", () => {
  const group = (i: number) => ({
    id: `p${i}`, narrative: "Verified: 1 live session; npm test passed 2m ago, after the last edit.", verification_state: "verified",
    verification: { last_check: { command: "npm test", status: "ok", exit_code: null, at: "2026-11-25T00:00:00.000Z" }, last_edit_at: "2026-11-25T00:00:00.000Z" },
    session_goal: `<untrusted-text source="user_prompt">${"g".repeat(200)}</untrusted-text>`, latest_pivot: `<untrusted-text source="user_prompt">${"p".repeat(120)}</untrusted-text>`,
    actual_work: { file_edits: 3, file_reads: 0, shell: 5, shell_failed: 0, git: 0, mcp: 0, search: 0, subagent_spawn: 0, denied: 0 },
    top_edited_files: [], recent_spans: [], guardrails: [], steering_snapshots: [],
    spend: { by_harness: { "claude-code": { usd: 1.5, requests: 10, unpriced: 0 } }, by_model: { "claude-opus-5-5": { usd: 1.5, requests: 10, unpriced: 0 } } },
    latest_output: `<untrusted-text source="assistant_output">${"o".repeat(220)}</untrusted-text>`,
  });
  const o: any = { workstreams: Array.from({ length: 12 }, (_, i) => group(i)) };
  const full = JSON.stringify(o).length;
  fitBudget(o, Math.round(full * 0.55));
  assert.equal(o.workstreams.length, 12, JSON.stringify(o.trimmed_to_fit));
  assert.ok(o.workstreams.every((g: any) => g.latest_output), JSON.stringify(o.trimmed_to_fit));
  assert.ok(!("verification" in o.workstreams[0]) && !("top_edited_files" in o.workstreams[0]));
  assert.deepEqual(o.workstreams[0].actual_work, { file_edits: 3, shell: 5 });
  assert.deepEqual(o.workstreams[0].spend, { usd: 1.5, requests: 10 });
  const order = o.trimmed_to_fit as string[];
  assert.ok(order.indexOf("verification<=0") < order.indexOf("spend<=totals") || !order.includes("spend<=totals"));
  assert.ok(!order.includes("latest_output<=0") && !order.some((t) => t.startsWith("workstreams<=")));
});

test("promote_to_asset takes at most 2 attention slots in a brief", () => {
  const { db } = tmpDb();
  const now = T0 + 10 * MIN;
  for (const p of ["a", "b", "c"]) {
    put(db, { at: T0, session_id: `s-${p}`, repo_root: `/synthetic/${p}` });
    for (const msg of ["Use the shared logger", "Use the shared logger, again"]) {
      const m = steer(db, { target: { session_id: `s-${p}` }, mode: "mid_turn_advisory", message: msg, force: true }, T0).messages[0];
      db.prepare("UPDATE mailbox_messages SET status = 'delivered', delivered_at = ? WHERE message_id = ?").run(T0 + MIN, m.message_id);
    }
  }
  assert.equal(promoteToAsset(db, now, detectorConfig()).length, 3);
  const b = brief(db, { window: "2h", include: ["attention"] }, now) as any;
  assert.equal(b.attention.filter((a: any) => a.type === "promote_to_asset").length, LIMITS.promote_to_asset);
  assert.equal(b.attention_more.promote_to_asset, 1);
});

test("filter.cwd resolves a folder to its project, else its workstream, else the sessions working under it", () => {
  const { db } = tmpDb();
  const now = T0 + 10 * MIN;
  put(db, { at: T0, session_id: "orch", repo_root: "/synthetic/ws/trinity", git_branch: "main" });
  put(db, { at: T0, session_id: "work", repo_root: "/synthetic/ws/trinity-mono", git_branch: "main" });
  assert.deepEqual(resolveCwd(db, { cwd: "/synthetic/ws/trinity/src" }, now), { workstream_id: "trinity@main" });
  createProject(db, { project_id: "trinity", label: "Trinity", description: "synthetic", workstream_ids: ["trinity@main", "trinity-mono@main"] }, "human", now);
  assert.deepEqual(resolveCwd(db, { cwd: "/synthetic/ws/trinity" }, now), { project_id: "trinity" });
  // A parent folder of two projects stays a folder filter.
  put(db, { at: T0, session_id: "other", repo_root: "/synthetic/ws/other", git_branch: "main" });
  assert.deepEqual(resolveCwd(db, { cwd: "/synthetic/ws" }, now), { cwd: "/synthetic/ws" });
  const b = brief(db, { window: "2h", filter: { cwd: "/synthetic/ws/trinity" }, include: ["workstreams"] }, now) as any;
  assert.deepEqual(b.resolved_filter, { project_id: "trinity" });
  assert.deepEqual(b.workstreams.map((g: any) => g.id), ["trinity"]);
  const wide = brief(db, { window: "2h", filter: { cwd: "/synthetic/ws" }, include: ["workstreams"] }, now) as any;
  assert.equal(wide.workstreams.length, 2);
});

test("align_exec_log includes the worker's recent replies by default when scoped to a session", async () => {
  const { db } = tmpDb();
  const now = T0 + 10 * MIN;
  put(db, { at: T0, session_id: "w1" });
  db.prepare("UPDATE sessions SET recent_assistant_json = ? WHERE session_id = 'w1'").run(JSON.stringify([{ ts: T0, text: "Synthetic: done, 14 tests pass." }]));
  const ctx = { db, home: null, mcp_session_id: null, now };
  const on = JSON.parse((await callTool(ctx, "align_exec_log", { session_id: "w1" })).content[0].text);
  assert.equal(on.recent_assistant_messages.length, 1);
  const off = JSON.parse((await callTool(ctx, "align_exec_log", { session_id: "w1", include_messages: false })).content[0].text);
  assert.equal(off.recent_assistant_messages, undefined);
  const unscoped = JSON.parse((await callTool(ctx, "align_exec_log", {})).content[0].text);
  assert.equal(unscoped.recent_assistant_messages, undefined);
});

// ---- P1-3, P1-4, P1-5: prompt hygiene, non-git anchoring, pricing, Antigravity subagents ---------------------------

test("relayed and handed-back messages are never the user's intent", () => {
  for (const t of [
    '<agent-message from="a1"> [Subagent hand-back] The text below is the final report of a subagent.</agent-message>',
    'Another Claude session sent a message:\n<cross-session-message from="x">do y</cross-session-message>\n\nThis came from another Claude session.',
    "Stop hook feedback:\nKeep going.",
    "This session is being continued from a previous conversation that ran out of context.",
  ]) assert.equal(cleanPrompt(t), null, t);
  assert.equal(cleanPrompt('Fix the parser <agent-message from="a">report</agent-message>'), "Fix the parser");
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "s" });
  recordPrompt(db, "s", "Ship the parser", T0);
  recordPrompt(db, "s", '<agent-message from="a">report</agent-message>', T0 + MIN);
  assert.equal((db.prepare("SELECT latest_user_prompt FROM sessions").get() as any).latest_user_prompt, "Ship the parser");
});

test("outside git, a session that moves into a subfolder keeps its workstream; generic leaf folders name the parent", () => {
  const { db } = tmpDb();
  const root = path.join(tmpHome(), "hypercap");
  for (const d of ["evidence", "proposal/working-submission"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const at = (cwd: string, i: number) => touchSession(db, { session_id: "ng", harness: "synthetic-test", cwd, kind: "shell", status: "ok" }, T0 + i, T0 + i).workstream_id;
  assert.equal(at(root, 0), "hypercap@nogit");
  assert.equal(at(path.join(root, "evidence"), 1), "hypercap@nogit");
  assert.equal(at(path.join(root, "proposal", "working-submission"), 2), "hypercap@nogit");
  // A new session that starts in a generic leaf is named after its parent.
  assert.equal(touchSession(db, { session_id: "ng2", harness: "synthetic-test", cwd: path.join(root, "evidence"), kind: "shell", status: "ok" }, T0, T0).workstream_id, "hypercap@nogit");
});

test("Claude thinking-level names price on the base card; unknown families stay unpriced", () => {
  assert.deepEqual(priceRow("claude-opus-5-5-medium"), priceRow("claude-opus-5-5"));
  assert.deepEqual(priceRow("claude-opus-5-5-high"), priceRow("claude-opus-5-5"));
  assert.equal(priceRow("claude-unknown-9-high"), null);
  assert.equal(priceRow("gemini-4-hydrogen-tiered-high"), null);
});

test("Antigravity subagent transcripts: subagent spend, no worker reply, and the parent's folder", () => {
  const st = initAntigravityState("/synthetic/brain/sub-1/.system_generated/logs/transcript.jsonl");
  const parent = "5a658f9d-ba70-4cf6-aab7-cd3ec006271f";
  const lines = [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-25T20:49:42Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T20:49:42Z sender=${parent} priority=HIGH content=Synthetic task` },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-25T20:50:00Z", model: "claude-opus-5-5-medium", input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, content: "Synthetic subagent reply that is long enough to count as a summary of the work." },
  ];
  const evs = lines.flatMap((l) => parseAntigravityLine(JSON.stringify(l), st)) as any[];
  assert.equal(evs.find((e) => e.kind === "session").parent_session_id, parent);
  assert.equal(evs.find((e) => e.kind === "request").query_source, "subagent");
  assert.equal(evs.some((e) => e.kind === "assistant_text"), false);

  // Through the tailer: the subagent takes the parent's folder instead of unknown@nogit.
  const { db } = tmpDb();
  const base = tmpHome();
  const repo = path.join(base, "bytefight");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  touchSession(db, { session_id: parent, harness: "antigravity", capture_tier: "watcher", cwd: repo, kind: "control", status: "ok" }, Date.now(), Date.now());
  const f = path.join(base, ".gemini", "antigravity", "brain", "sub-1", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll();
  const s = db.prepare("SELECT workstream_id, last_assistant_summary FROM sessions WHERE session_id = 'sub-1'").get() as any;
  assert.deepEqual([s.workstream_id, s.last_assistant_summary], ["bytefight@main", null]);
  const sp = db.prepare("SELECT query_source, pricing_basis FROM spend_events WHERE session_id = 'sub-1'").get() as any;
  assert.deepEqual([sp.query_source, sp.pricing_basis], ["subagent", "estimated"]);
});

// ---- P2-2, P2-4, migration -----------------------------------------------------------------------------------------

test("transcript-only sessions in a repository get its rule files as steering provenance", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const repo = path.join(base, "ruled");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Synthetic rule: run the tests before committing.\n");
  const f = path.join(base, ".codex", "sessions", "2026", "11", "25", "rollout-synthetic-rules.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const ts = new Date(Date.now() - 5 * MIN).toISOString();
  fs.writeFileSync(f, JSON.stringify({ type: "session_meta", timestamp: ts, payload: { id: "t", session_id: "cx-rules", cwd: repo, thread_source: "user" } }) + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll();
  const s = db.prepare("SELECT current_steering_id FROM sessions WHERE session_id = 'cx-rules'").get() as any;
  assert.ok(s.current_steering_id, "no snapshot");
  const snap = db.prepare("SELECT sources_json FROM steering_snapshots WHERE snapshot_id = ?").get(s.current_steering_id) as any;
  assert.deepEqual(JSON.parse(snap.sources_json).map((r: any) => r.label), ["AGENTS.md"]);
});

test("the sweep drops MCP clients unseen for 7 days", () => {
  const { db } = tmpDb();
  const now = T0 + 30 * DAY;
  db.prepare("INSERT INTO mcp_clients (mcp_session_id, client_name, created_at, last_seen_at) VALUES ('old', 'x', ?, ?), ('new', 'y', ?, ?)").run(T0, T0, now - DAY, now - DAY);
  assert.equal(pruneStale(db, now).mcp_clients, 1);
  assert.deepEqual((db.prepare("SELECT mcp_session_id FROM mcp_clients").all() as any[]).map((r) => r.mcp_session_id), ["new"]);
});

test("the tailer never re-ingests a call older than complete raw history (its counts are already in the rollups)", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  db.prepare("INSERT INTO meta (key, value) VALUES ('raw_complete_since', ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(String(now - 7 * DAY));
  const f = path.join(base, ".codex", "sessions", "2026", "11", "10", "rollout-synthetic-old.jsonl");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const old = new Date(now - 10 * DAY).toISOString();
  const recent = new Date(now - DAY).toISOString();
  fs.writeFileSync(f, [
    { type: "session_meta", timestamp: old, payload: { id: "t", session_id: "cx-old", cwd: "/synthetic/repo", thread_source: "user" } },
    { type: "response_item", timestamp: old, payload: { type: "function_call", name: "shell", call_id: "c-old", arguments: JSON.stringify({ command: ["ls"] }) } },
    { type: "response_item", timestamp: recent, payload: { type: "function_call", name: "shell", call_id: "c-new", arguments: JSON.stringify({ command: ["ls"] }) } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  new Tailer(db, { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() }).poll(now);
  assert.deepEqual((db.prepare("SELECT call_id FROM exec_events WHERE session_id = 'cx-old'").all() as any[]).map((r) => r.call_id), ["c-new"]);
});

test("v13 upgrade: polluted prompts are cleaned or cleared and their transcripts re-read; recent Codex rollouts re-read", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  const db = openDb(file);
  const base = tmpHome();
  const rollout = path.join(base, "rollout-synthetic-v13.jsonl");
  const transcript = path.join(base, "claude-synthetic.jsonl");
  const other = path.join(base, "clean-synthetic.jsonl");
  for (const p of [rollout, transcript, other]) fs.writeFileSync(p, "{}\n");
  put(db, { at: T0, session_id: "polluted", transcript_path: transcript });
  put(db, { at: T0, session_id: "clean", transcript_path: other, repo_root: "/synthetic/clean" });
  db.prepare("UPDATE sessions SET latest_user_prompt = ?, latest_user_prompt_at = ? WHERE session_id = 'polluted'").run('<agent-message from="a"> [Subagent hand-back] report', T0);
  db.prepare("UPDATE sessions SET latest_user_prompt = 'Ship it', latest_user_prompt_at = ? WHERE session_id = 'clean'").run(T0);
  for (const p of [rollout, transcript, other]) db.prepare("INSERT INTO tail_files (path, parser, ino, size, offset, state_json, updated_at) VALUES (?, 'x', 1, 2, 2, '{}', 0)").run(p);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("UPDATE meta SET value = '12' WHERE key = 'schema_version';");
  raw.close();
  const again = openDb(file);
  const p = again.prepare("SELECT session_id, latest_user_prompt, latest_user_prompt_at FROM sessions ORDER BY session_id").all() as any[];
  assert.deepEqual(p.map((r) => [r.session_id, r.latest_user_prompt, r.latest_user_prompt_at]), [["clean", "Ship it", T0], ["polluted", null, null]]);
  assert.deepEqual((again.prepare("SELECT path FROM tail_files").all() as any[]).map((r) => r.path), [other]);
  assert.equal((again.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any).value, String(SCHEMA_VERSION));
});
