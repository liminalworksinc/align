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
import { closingReply, extractAsk, findClaudeTranscript, jobNeeds, probeBlockedSessions, probeQuietSessions, pushMessage, whenBusy, type WakeDeps } from "../../src/supervision/engine/wake.ts";
import { BLOCKED_FRESH_MS, blockedSessions, detectorConfig, promoteToAsset, stalledSessions } from "../../src/supervision/engine/detectors.ts";
import { openEscalation, steer } from "../../src/supervision/engine/mailbox.ts";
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

test("a piped failing test run is never a pass: the event is an error, the span counts a failure, the brief says Failing", () => {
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
  // Masked with nothing to show: unconfirmed, so still not a pass.
  ingestEvent(db, { ts: T0 + 2 * MIN, session_id: "w", harness: "claude-code", repo_root: "/synthetic/repo", git_branch: "main", kind: "shell", target: "npx tsc --noEmit | head", status: "ok", output: "" }, now);
  assert.equal(verificationFor(db, where, win(now), now).state, "failing");
});

test("outcome tails skip Claude's 'Shell cwd was reset' line; check labels name the remote check over ssh", () => {
  assert.equal(outcomeTail("16\nShell cwd was reset to /synthetic/ardupilot"), "16");
  assert.equal(checkLabel("ssh -n box 'cd /synthetic/x && sha256sum -c G1.sha256 | grep -vc \": OK$\"'"), "sha256sum -c G1.sha256 on box");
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
  assert.match(s.narrative, /^Check passed/);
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

// ---- Blocked background jobs count as waiting on a person ------------------------------------------------------------

test("extractAsk: the last needs-input line wins, else a closing question, else nothing is stated", () => {
  assert.deepEqual(extractAsk("Did the work.\n\nneeds input: which workspace should this pair to?"), { ask: "which workspace should this pair to?", kind: "needs_input" });
  assert.deepEqual(extractAsk("**needs input:** approve the plan\n\nMore text after."), { ask: "approve the plan", kind: "needs_input" });
  assert.deepEqual(extractAsk("needs input: first\nlater\n> Needs input: second"), { ask: "second", kind: "needs_input" });
  assert.deepEqual(extractAsk("needs input:\n\nsend the draft to the reviewer?"), { ask: "send the draft to the reviewer?", kind: "needs_input" });
  assert.deepEqual(extractAsk("All done.\n\nWant me to install the hooks?\n"), { ask: "Want me to install the hooks?", kind: "question" });
  assert.deepEqual(extractAsk("Is this right? Yes. result: shipped."), { ask: null, kind: "unstated" });
  assert.deepEqual(extractAsk(null), { ask: null, kind: "unstated" });
  const long = extractAsk("needs input: " + "x".repeat(900));
  assert.equal(long.ask!.length, 400);
  assert.ok(long.ask!.endsWith("..."));
  assert.ok(!extractAsk("needs input: use sk-ant-api03-" + "A".repeat(90) + " as the key?").ask!.includes("A".repeat(40)));
  // Code is not prose: a reply that ends with a fenced block asks nothing, and a needs-input line inside one is code.
  assert.deepEqual(extractAsk("Here is the query.\n\n```sql\nSELECT * FROM t WHERE id = ?\n```"), { ask: null, kind: "unstated" });
  assert.deepEqual(extractAsk("Ran it.\n\n~~~\nneeds input: synthetic log line\n~~~\n\nAll green."), { ask: null, kind: "unstated" });
  assert.deepEqual(extractAsk("```\ncode?\n```\n\nShip it today?"), { ask: "Ship it today?", kind: "question" });
  // Linear time on a hostile line: this took seconds when the marks were trimmed with a regular expression.
  const t0 = performance.now();
  assert.deepEqual(extractAsk("a" + " ".repeat(200_000) + "x?"), { ask: null, kind: "unstated" });
  assert.deepEqual(extractAsk(("pad \n").repeat(50_000) + "still there?"), { ask: "still there?", kind: "question" });
  assert.ok(performance.now() - t0 < 500, `extractAsk took ${Math.round(performance.now() - t0)} ms`);
});

test("closingReply: only the reply a turn ended with counts; a turn stopped on a tool call has none", () => {
  const dir = tmpHome();
  const write = (name: string, rows: unknown[]) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return f;
  };
  const say = (text: string, extra: Record<string, unknown> = {}) => ({ type: "assistant", message: { content: [{ type: "text", text }] }, ...extra });
  const call = { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } };
  const result = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
  // Ended on text, with bookkeeping rows after it.
  assert.deepEqual(closingReply(write("a.jsonl", [say("Why does this fail?"), call, result, say("Done. Merge it?"), { type: "system", subtype: "turn_duration" }, { type: "cost-state" }])), { text: "Done. Merge it?", limit: false });
  // Stopped on a tool call (a permission prompt): the earlier rhetorical question is not the ask.
  assert.equal(closingReply(write("b.jsonl", [say("Why does this fail?"), call])), null);
  assert.equal(closingReply(write("c.jsonl", [say("Why does this fail?"), call, result])), null);
  // A subagent's text never stands in for the session's own.
  assert.equal(closingReply(write("d.jsonl", [call, say("Should the parent retry?", { isSidechain: true })])), null);
  assert.deepEqual(closingReply(write("e.jsonl", [say("You've hit your weekly limit", { isApiErrorMessage: true })])), { text: "You've hit your weekly limit", limit: true });
  assert.equal(closingReply(path.join(dir, "missing.jsonl")), null);
  assert.equal(closingReply(write("f.txt", [say("Not a transcript?")])), null);
});

test("blocked Claude Code sessions reach the brief as waiting on a person, with each one's own ask", async () => {
  const { db, home } = tmpDb();
  const now = Date.now();
  const claudeDir = path.join(home, "claude");
  const proj = path.join(claudeDir, "projects", "-synthetic-repo");
  fs.mkdirSync(proj, { recursive: true });
  const transcript = (id: string, text: string) =>
    fs.writeFileSync(path.join(proj, `${id}.jsonl`), [{ type: "user", message: { content: "start" } }, { type: "assistant", message: { content: [{ type: "text", text }] } }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  // In the ledger, last active three days ago: far outside a 2h brief window.
  put(db, { at: now - 3 * 24 * 60 * MIN, session_id: "sess-asking-1", harness: "claude-code" });
  transcript("sess-asking-1", "x".repeat(2000) + "\n\nneeds input: which of the two budgets should go to the partner?");
  // Never seen by the ledger (its transcript predates the tailer).
  transcript("sess-untracked-2", "Draft is ready.\n\nShould I send it to the reviewer?");
  // Blocked without saying why (a usage limit reads the same).
  put(db, { at: now - 60 * MIN, session_id: "sess-limit-3", harness: "claude-code" });
  transcript("sess-limit-3", "Working through the list. result: half done.");
  put(db, { at: now - MIN, session_id: "sess-busy-4", harness: "claude-code" });
  assert.equal(findClaudeTranscript(claudeDir, "../../etc/passwd"), null);
  // Claude Code's own job records (jobs/<first 8>/state.json): the transcript of the first is gone, the second is
  // held by a usage limit, the third names another session and is ignored.
  const job = (id: string, state: Record<string, unknown>) => {
    fs.mkdirSync(path.join(claudeDir, "jobs", id.slice(0, 8)), { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "jobs", id.slice(0, 8), "state.json"), JSON.stringify(state));
  };
  job("jobgone5-0000", { sessionId: "jobgone5-0000", state: "blocked", needs: "choose: allow or deny the computer-use action" });
  job("joblimit6-000", { sessionId: "joblimit6-000", state: "blocked", needs: "rate limited \u2014 wait and retry \u00b7 You've hit your weekly limit" });
  job("sess-limit-3", { sessionId: "another-session", state: "blocked", needs: "not this session's ask" });
  assert.deepEqual(jobNeeds(claudeDir, "jobgone5-0000"), { ask: "choose: allow or deny the computer-use action", kind: "needs_input" });
  assert.equal(jobNeeds(claudeDir, "joblimit6-000")!.kind, "limit");
  assert.equal(jobNeeds(claudeDir, "sess-limit-3"), null);
  assert.equal(jobNeeds(claudeDir, "sess-asking-1"), null);

  const before = brief(db, { window: "2h", group_by: "workstream" }, now) as any;
  assert.equal(before.summary.sessions.waiting_for_input, 0);
  assert.ok(!before.attention.some((a: any) => a.type === "waiting_for_input"));

  const w = wakeWith([
    { sessionId: "sess-asking-1", kind: "background", state: "blocked", name: "budget job", cwd: "/synthetic/repo" },
    { sessionId: "sess-untracked-2", kind: "background", state: "blocked", status: "idle", name: "reviewer draft" },
    { sessionId: "sess-limit-3", kind: "background", state: "blocked" },
    { sessionId: "sess-busy-4", kind: "background", state: "working", status: "busy" },
    { kind: "background", state: "blocked" },
    { sessionId: "jobgone5-0000", kind: "background", state: "blocked", name: "permission job", cwd: "/synthetic/elsewhere" },
    { sessionId: "joblimit6-000", kind: "background", state: "blocked", name: "limited job" },
  ]);
  assert.equal(await probeBlockedSessions(db, w.deps, now, claudeDir), 5);

  const b = brief(db, { window: "2h", group_by: "workstream" }, now) as any;
  const ss = b.summary.sessions;
  assert.deepEqual([ss.waiting_for_input, ss.blocked, ss.blocked_limited, ss.blocked_unstated], [3, 5, 1, 1]);
  const items = b.attention.filter((a: any) => a.type === "waiting_for_input");
  assert.deepEqual(items.map((a: any) => [a.session_id, a.severity, a.detail.kind]).sort(), [
    ["jobgone5-0000", "high", "blocked_needs_input"],
    ["joblimit6-000", "low", "blocked_limit"],
    ["sess-asking-1", "high", "blocked_needs_input"],
    ["sess-limit-3", "low", "blocked_unstated"],
    ["sess-untracked-2", "high", "blocked_question"],
  ]);
  assert.equal(b.attention_more, undefined);
  assert.equal(LIMITS.waiting_for_input, 8);
  const all = blockedSessions(db, now, undefined, detectorConfig());
  // Asks first, then the usage limit (with its notice as the reason, never as a question), then the unstated one.
  const rank = (k: unknown) => (k === "blocked_unstated" ? 2 : k === "blocked_limit" ? 1 : 0);
  assert.deepEqual(all.map((a) => rank(a.detail.kind)), [0, 0, 0, 1, 2]);
  const limited = all.find((a) => a.detail.kind === "blocked_limit")!;
  assert.equal(limited.detail.question, null);
  assert.match(String(limited.detail.reason), /rate limited/);
  const asking = items.find((a: any) => a.session_id === "sess-asking-1");
  assert.equal(asking.detail.question, '<untrusted-text source="blocked:sess-asking-1">which of the two budgets should go to the partner?</untrusted-text>');
  assert.equal(asking.detail.name, '<untrusted-text source="session_name">budget job</untrusted-text>');
  assert.equal(all.find((a) => a.session_id === "sess-limit-3")!.detail.question, null);
  // Asks come first, so when the brief runs out of room the ones cut are the limit and the unstated session.
  assert.deepEqual(items.slice(-2).map((a: any) => a.session_id), ["joblimit6-000", "sess-limit-3"]);
  // A brief filtered to one session shows only that session's ask.
  const one = blockedSessions(db, now, { session_id: "sess-limit-3" }, detectorConfig());
  assert.deepEqual(one.map((a) => a.session_id), ["sess-limit-3"]);
  // Scoped briefs keep sessions the ledger never saw: harness is the table's own column, and a folder or repository
  // filter matches the folder `claude agents` reported.
  const scoped = (f: Record<string, string>) => blockedSessions(db, now, f, detectorConfig()).map((a) => a.session_id).sort();
  assert.equal(scoped({ harness: "claude-code" }).length, 5);
  assert.deepEqual(scoped({ harness: "codex" }), []);
  assert.deepEqual(scoped({ cwd: "/synthetic/elsewhere" }), ["jobgone5-0000"]);
  // Under /synthetic: the two ledger sessions (their repository is /synthetic/repo) and the untracked job by its folder.
  assert.deepEqual(scoped({ cwd: "/synthetic" }), ["jobgone5-0000", "sess-asking-1", "sess-limit-3"]);
  assert.deepEqual(scoped({ repo_root: "/synthetic/elsewhere" }), ["jobgone5-0000"]);
  assert.equal((brief(db, { window: "2h", group_by: "workstream", filter: { cwd: "/synthetic/elsewhere/sub" } }, now) as any).summary.sessions.waiting_for_input, 0);
  assert.equal((brief(db, { window: "2h", group_by: "workstream", filter: { harness: "claude-code" } }, now) as any).summary.sessions.blocked, 5);

  // A session with its own open escalation is reported once, by the escalation.
  openEscalation(db, { session_id: "sess-asking-1", harness: "claude-code", workstream_id: "repo@main", kind: "clarification", question: "synthetic question" }, now);
  const dedup = (brief(db, { window: "2h", group_by: "workstream" }, now) as any).attention.filter((a: any) => a.session_id === "sess-asking-1" && a.type === "waiting_for_input");
  assert.deepEqual(dedup.map((a: any) => a.detail.kind), ["clarification"]);

  // `claude agents` unreadable: nothing is changed, and rows no probe has confirmed for 10 minutes are not reported.
  const down: WakeDeps = { ...w.deps, run: async () => ({ code: 1, stdout: "", stderr: "synthetic failure" }) };
  assert.equal(await probeBlockedSessions(db, down, now + MIN, claudeDir), -1);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_blocked").get() as any).n, 5);
  assert.equal(blockedSessions(db, now + BLOCKED_FRESH_MS + MIN, undefined, detectorConfig()).length, 0);

  // Answered: the job is no longer blocked, so the next probe drops it. first_seen_at survives for the rest.
  const w2 = wakeWith([{ sessionId: "sess-limit-3", kind: "background", state: "blocked" }, { sessionId: "sess-untracked-2", kind: "background", state: "working" }]);
  assert.equal(await probeBlockedSessions(db, w2.deps, now + 2 * MIN, claudeDir), 1);
  assert.deepEqual(db.prepare("SELECT session_id, first_seen_at, seen_at FROM agent_blocked").all().map((r: any) => [r.session_id, r.first_seen_at, r.seen_at]), [["sess-limit-3", now, now + 2 * MIN]]);
});

// ---- P1-2, P3-1, P3-2: compact wide briefs, attention hygiene, folder scoping --------------------------------------

test("crowded wide briefs drop repeats (empty lists, zero counts, verification, per-model spend, goal) before latest output or projects", () => {
  const group = (i: number) => ({
    id: `p${i}`, narrative: "Check passed: 1 live session; npm test passed 2m ago, after the last edit.", verification_state: "check_passed",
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
