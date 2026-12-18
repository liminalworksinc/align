// Per-dispatch budget (PR 4 task 7b, D27): dispatchTick sums spend_events.cost_micros of a dispatch's session since
// the dispatch was made. At or over budget_micros, once (budget_tripped_at): a session the spawn rung started is paused
// by the breaker (pause_origin 'breaker', paused_by 'auto_policy', its latch file in the supervision home) with one
// high circuit_breaker notice; a session that only received the task (mailbox or wake) gets one medium notice and is
// not paused; no budget means no check. Dispatch rows and spend are inserted straight into a temp ledger at injected
// times. Every mission, session, model, cost and task in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../src/supervision/db/open.ts";
import { BUDGET_CHECK_SQL, BUDGET_PAGE, BUDGET_SPAWN_MAX_MS, BUDGET_SPEND_SQL, SPAWN_REAP_EVERY_MS, clearDispatchMemory, dispatchTick } from "../../src/supervision/engine/dispatch.ts";
import { pauseAll, resumeAll } from "../../src/supervision/engine/fleet.ts";
import { BUDGET_PAUSE_RESUME_TEXT, control, latchFile, SteerError } from "../../src/supervision/engine/mailbox.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { localPauseReason } from "../../src/supervision/pause.ts";
import { homeProofVerifier } from "../../src/supervision/engine/modes.ts";
import { MC_T0, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { supervise } from "../../src/supervision/cli.ts";
import { v3ApprovalPort } from "../../src/supervision/engine/confirm.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const MIN = 60_000;
const T = MC_T0;

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
});

const one = (db: Db, sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as any;
const rows = (db: Db, sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as any[];

function world(title = "relay-budget") {
  const { db, home } = tmpDb();
  const mission_id = String(seedMission(db, { title, repo_root: `/synthetic/${title}` }).mission_id);
  return { db, home, mission_id, title };
}

/** A dispatch handed to `session_id`: rung spawn (state linked) or mailbox/wake (state delivered). */
function dispatch(db: Db, id: string, mission_id: string, session_id: string, rung: "spawn" | "mailbox" | "wake", budget_micros: number | null, at = T) {
  db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, budget_micros, rung, state, target_session_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "claude-code", "0".repeat(64), "Synthetic task.", budget_micros, rung, rung === "spawn" ? "linked" : "delivered", session_id,
    rung === "spawn" ? 4242 : null, at, at);
}

let req = 0;
/** One priced request of `session_id` at `ts` costing `micros` (or unpriced when null). */
function spend(db: Db, session_id: string, ts: number, micros: number | null) {
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(`req_synthetic_${++req}`, ts, session_id, "claude-code", "anthropic", "synthetic-model", "main", micros,
    micros === null ? "unpriced" : "metered", micros === null ? "synthetic unpriced" : null);
}

test("a synthetic cost stream on a spawned session crosses budget_micros: paused by the breaker, one high notice, no second trip", async () => {
  const { db, home, mission_id, title } = world();
  seedSession(db, { session_id: "cc-worker", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, "dp_00000000000000b1", mission_id, "cc-worker", "spawn", 1_000_000);
  // Spend before the dispatch was made is not the task's.
  spend(db, "cc-worker", T - MIN, 5_000_000);
  spend(db, "cc-worker", T + MIN, 400_000);
  spend(db, "cc-worker", T + 2 * MIN, 400_000);
  spend(db, "cc-worker", T + 2 * MIN, null);
  const logs: string[] = [];
  const tick = (at: number) => dispatchTick(db, { wake: null, supervisionHome: home, log: (l) => void logs.push(l) }, at);
  assert.equal((await tick(T + 3 * MIN)).budget_trips, 0, "$0.80 of $1");
  assert.equal(one(db, "SELECT status FROM sessions WHERE session_id = 'cc-worker'").status, "active");
  spend(db, "cc-worker", T + 4 * MIN, 200_000);
  const r = await tick(T + 5 * MIN);
  assert.equal(r.budget_trips, 1, "$1.00 of $1: at the budget");
  const s = one(db, "SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = 'cc-worker'");
  assert.deepEqual({ ...s }, { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000b1'").budget_tripped_at, T + 5 * MIN);
  const latch = JSON.parse(fs.readFileSync(latchFile(home, "cc-worker"), "utf8"));
  assert.equal(latch.origin, "breaker");
  const n = rows(db, "SELECT source_type, severity, title, body, mission_id FROM notifications WHERE dedupe_key = 'dispatch_budget:dp_00000000000000b1' AND channel = 'terminal'");
  assert.equal(n.length, 1);
  assert.deepEqual([n[0].source_type, n[0].severity, n[0].mission_id], ["circuit_breaker", "high", mission_id]);
  assert.equal(n[0].title, `${title}: a task Align started reached its $1 budget and was paused.`);
  assert.match(n[0].body, /has spent \$1 since the task began/);
  assert.ok(logs.some((l) => l.includes("dp_00000000000000b1 reached its budget")));
  // More spend: no second trip, no second notice.
  spend(db, "cc-worker", T + 6 * MIN, 900_000);
  assert.equal((await tick(T + 7 * MIN)).budget_trips, 0);
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_budget:dp_00000000000000b1' AND channel = 'terminal'").length, 1);
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE source_type = 'circuit_breaker' AND channel = 'terminal'").length, 1);
});

test("a spawned worker still running a day after its dispatch is still checked: spend that crosses the budget 25 hours in pauses it; once the reap sees it exit it is no longer checked", async () => {
  const { db, home, mission_id } = world();
  seedSession(db, { session_id: "cc-long", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  seedSession(db, { session_id: "cc-gone", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, "dp_00000000000000c1", mission_id, "cc-long", "spawn", 5_000_000);
  dispatch(db, "dp_00000000000000c2", mission_id, "cc-gone", "spawn", 5_000_000);
  db.prepare("UPDATE dispatches SET spawn_pid = 4343 WHERE dispatch_id = 'dp_00000000000000c2'").run();
  spend(db, "cc-long", T + 60 * MIN, 3_000_000);
  spend(db, "cc-gone", T + 60 * MIN, 3_000_000);
  // Both workers alive: under budget after the first day.
  const tick = (at: number, alive: (pid: number) => boolean) => dispatchTick(db, { wake: null, supervisionHome: home, log: () => {}, reap: alive, verifier: homeProofVerifier(home) }, at);
  assert.equal((await tick(T + 24 * 60 * MIN, () => true)).budget_trips, 0);
  // The second worker exits unseen (an earlier align-d started it); the next reap, a minute later, records it.
  assert.equal(one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000c2'").spawn_pid, 4343);
  spend(db, "cc-long", T + 25 * 60 * MIN, 3_000_000);
  spend(db, "cc-gone", T + 25 * 60 * MIN, 3_000_000);
  const r = await tick(T + 25 * 60 * MIN + SPAWN_REAP_EVERY_MS, (pid) => pid !== 4343);
  assert.equal(one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000c2'").spawn_pid, null, "reaped");
  assert.equal(r.budget_trips, 1, "only the worker still running");
  assert.ok(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000c1'").budget_tripped_at);
  assert.equal(one(db, "SELECT status, pause_origin FROM sessions WHERE session_id = 'cc-long'").pause_origin, "breaker");
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000c2'").budget_tripped_at, null);
  assert.ok(BUDGET_SPAWN_MAX_MS > 24 * 60 * MIN);
});

test("the same stream on a mailbox or wake delivery: one medium notice, the session is not paused", async () => {
  const { db, home, mission_id, title } = world("relay-budget-mailbox");
  seedSession(db, { session_id: "cc-own", harness: "claude-code", mission_id, status: "active", started_at: T - MIN, last_active_at: T });
  seedSession(db, { session_id: "cc-woken", harness: "claude-code", mission_id, status: "idle", started_at: T - MIN, last_active_at: T });
  dispatch(db, "dp_00000000000000b2", mission_id, "cc-own", "mailbox", 1_000_000);
  dispatch(db, "dp_00000000000000b3", mission_id, "cc-woken", "wake", 500_000);
  for (const [i, c] of [400_000, 400_000, 200_000].entries()) spend(db, "cc-own", T + (i + 1) * MIN, c);
  spend(db, "cc-woken", T + MIN, 600_000);
  const r = await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 5 * MIN);
  assert.equal(r.budget_trips, 2);
  for (const id of ["cc-own", "cc-woken"]) {
    const s = one(db, "SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?", id);
    assert.notEqual(s.status, "paused", id);
    assert.equal(s.pause_origin, null);
    assert.equal(fs.existsSync(latchFile(home, id)), false);
  }
  const n = rows(db, "SELECT dedupe_key, severity, title, body FROM notifications WHERE dedupe_key LIKE 'dispatch_budget:%' AND channel = 'terminal' ORDER BY dedupe_key");
  assert.deepEqual(n.map((x) => [x.dedupe_key, x.severity]), [["dispatch_budget:dp_00000000000000b2", "medium"], ["dispatch_budget:dp_00000000000000b3", "medium"]]);
  assert.equal(n[0].title, `${title}: a delegated task reached its $1 budget`);
  assert.match(n[0].body, /Align did not pause it/);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 6 * MIN)).budget_trips, 0, "once per dispatch");
});

test("no budget, no check; a dispatch not yet handed over, or older than the check window, is not read", async () => {
  const { db, home, mission_id } = world("relay-budget-none");
  seedSession(db, { session_id: "cc-free", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, "dp_00000000000000b4", mission_id, "cc-free", "spawn", null);
  spend(db, "cc-free", T + MIN, 50_000_000);
  const r = await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 2 * MIN);
  assert.equal(r.budget_trips, 0);
  assert.equal(one(db, "SELECT status FROM sessions WHERE session_id = 'cc-free'").status, "active");
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000b4'").budget_tripped_at, null);
  assert.equal(rows(db, "SELECT 1 FROM notifications").length, 0);
  // A queued (not yet handed over) dispatch and a deferred one are not checked.
  db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, budget_micros, rung, state, target_session_id, created_at, updated_at)
    VALUES ('dp_00000000000000b5', ?, 'claude-code', ?, 'Synthetic.', 1, 'mailbox', 'queued', 'cc-free', ?, ?)`).run(mission_id, "0".repeat(64), T, T);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 3 * MIN)).budget_trips, 0);
  // A task handed to a session more than 24 hours before the tick (DEFERRED_DISPATCH_TTL_MS) is no longer checked, nor
  // is a spawned worker whose exit was seen (spawn_pid cleared) or one made more than BUDGET_SPAWN_MAX_MS ago.
  seedSession(db, { session_id: "cc-old", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, "dp_00000000000000b7", mission_id, "cc-old", "mailbox", 1, T - 25 * 60 * MIN);
  dispatch(db, "dp_00000000000000b8", mission_id, "cc-old", "spawn", 1, T - 25 * 60 * MIN);
  db.prepare("UPDATE dispatches SET spawn_pid = NULL WHERE dispatch_id = 'dp_00000000000000b8'").run();
  dispatch(db, "dp_00000000000000b9", mission_id, "cc-old", "spawn", 1, T - BUDGET_SPAWN_MAX_MS - MIN);
  spend(db, "cc-old", T + MIN, 5_000_000);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 4 * MIN)).budget_trips, 0);
  assert.equal(one(db, "SELECT status FROM sessions WHERE session_id = 'cc-old'").status, "active");
  // The check reads pages through the dispatches_budget partial index and each session's spend through
  // spend_session_ts: the plans of the text the tick runs, never a scan of every past dispatch or spend row.
  const spendPlan = rows(db, `EXPLAIN QUERY PLAN ${BUDGET_SPEND_SQL}`, "cc-free", T).map((p) => String(p.detail)).join(" | ");
  assert.match(spendPlan, /spend_session_ts/);
  const pagePlan = rows(db, `EXPLAIN QUERY PLAN ${BUDGET_CHECK_SQL}`, T, T, T, T, "").map((p) => String(p.detail));
  assert.ok(pagePlan.some((d) => /^SEARCH d USING INDEX dispatches_budget\b/.test(d)), pagePlan.join("\n"));
  assert.ok(!pagePlan.some((d) => /^SCAN d\b|TEMP B-TREE/.test(d)), pagePlan.join("\n"));
});

test("more open budgets than one page: the newest dispatch past its budget is still found (every page is read)", async () => {
  const { db, home, mission_id } = world("relay-budget-pages");
  // BUDGET_PAGE + 1 older dispatches whose sessions spent little: none reaches its budget.
  for (let i = 0; i <= BUDGET_PAGE; i++) {
    const sid = `cc-small-${i}`;
    seedSession(db, { session_id: sid, harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
    dispatch(db, `dp_${String(i).padStart(16, "0")}`, mission_id, sid, "mailbox", 10_000_000, T + i);
    spend(db, sid, T + MIN, 1_000);
  }
  // The newest one is over its budget.
  seedSession(db, { session_id: "cc-newest", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, "dp_ffffffffffffffff", mission_id, "cc-newest", "mailbox", 100_000, T + 10 * MIN);
  spend(db, "cc-newest", T + 11 * MIN, 500_000);
  const r = await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 12 * MIN);
  assert.equal(r.budget_trips, 1);
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_ffffffffffffffff'").budget_tripped_at, T + 12 * MIN);
  assert.equal(rows(db, "SELECT 1 FROM dispatches WHERE budget_tripped_at IS NOT NULL").length, 1);
  // Two dispatches made in the same millisecond on the page boundary are both read (the cursor takes the id too).
  seedSession(db, { session_id: "cc-tie", harness: "claude-code", mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(db, `dp_${String(BUDGET_PAGE - 1).padStart(15, "0")}z`, mission_id, "cc-tie", "mailbox", 100_000, T + BUDGET_PAGE - 1);
  spend(db, "cc-tie", T + 11 * MIN, 500_000);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 13 * MIN)).budget_trips, 1);
  assert.notEqual(one(db, `SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_${String(BUDGET_PAGE - 1).padStart(15, "0")}z'`).budget_tripped_at, null);
});

test("a spawned dispatch whose session row is gone: the budget is marked tripped and noticed, and nothing throws", async () => {
  const { db, home, mission_id } = world("relay-budget-gone");
  dispatch(db, "dp_00000000000000b6", mission_id, "cc-vanished", "spawn", 100_000);
  spend(db, "cc-vanished", T + MIN, 200_000);
  const r = await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 2 * MIN);
  assert.equal(r.budget_trips, 1);
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000b6'").budget_tripped_at, T + 2 * MIN, "marked tripped");
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_budget:dp_00000000000000b6' AND channel = 'terminal'").length, 1);
  assert.equal(fs.existsSync(path.join(home, "latches")) && fs.readdirSync(path.join(home, "latches")).length > 0, false);
  // No pause was written, so the notice must not say there was one, nor print a resume command that would fail.
  const notice = one(db, "SELECT severity, title, body FROM notifications WHERE dedupe_key = 'dispatch_budget:dp_00000000000000b6'");
  assert.equal(notice.severity, "high");
  assert.doesNotMatch(notice.title, /was paused/);
  assert.match(notice.title, /reached its \$0\.10 budget; Align could not pause its session\./);
  assert.doesNotMatch(notice.body, /resume/);
  assert.match(notice.body, /stop it in its own terminal/);
  // Once per dispatch: more spend and a later tick do not trip it again.
  spend(db, "cc-vanished", T + 2 * MIN + 1, 900_000);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 3 * MIN)).budget_trips, 0);
  assert.equal(one(db, "SELECT budget_tripped_at FROM dispatches WHERE dispatch_id = 'dp_00000000000000b6'").budget_tripped_at, T + 2 * MIN);
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_budget:dp_00000000000000b6' AND channel = 'terminal'").length, 1);
});

/** One spawned worker past its $1 budget, tripped by one tick at T + 2 min. */
async function tripped(title: string, before?: (db: Db, home: string) => void) {
  const w = world(title);
  seedSession(w.db, { session_id: "cc-worker", harness: "claude-code", mission_id: w.mission_id, status: "active", started_at: T, last_active_at: T });
  dispatch(w.db, "dp_00000000000000d1", w.mission_id, "cc-worker", "spawn", 1_000_000);
  spend(w.db, "cc-worker", T + MIN, 2_000_000);
  before?.(w.db, w.home);
  const logs: string[] = [];
  const r = await dispatchTick(w.db, { wake: null, supervisionHome: w.home, log: (l) => void logs.push(l) }, T + 2 * MIN);
  return { ...w, r, logs };
}

const stateOf = (db: Db, id: string) => ({ ...one(db, "SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?", id) });

test("the breaker's pause holds offline outside a managed install: the latch file carries the offline mark, so the hook clients refuse the worker", async () => {
  const { db, home, r } = await tripped("relay-budget-offline");
  assert.equal(r.budget_trips, 1);
  assert.equal(fs.existsSync(path.join(home, "supervise-install.json")), false, "no managed install");
  const latch = JSON.parse(fs.readFileSync(latchFile(home, "cc-worker"), "utf8"));
  assert.equal(latch.local_supervision, true);
  assert.equal(latch.origin, "breaker");
  // What every hook client (and align-d in observe mode, daemon.ts localPaused) reads before it lets a call run.
  const reason = localPauseReason(home, "cc-worker");
  assert.ok(reason, "the worker is paused offline");
  assert.match(reason, /Reached its \$1 task budget/);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
});

test("a latch folder that is not private does not stop the trip: the pause is recorded, the file has no offline mark, and the reason is logged", { skip: process.platform === "win32" }, async () => {
  const { db, home, r, logs } = await tripped("relay-budget-open-folder", (_db, h) => {
    fs.mkdirSync(path.join(h, "latches"), { recursive: true });
    fs.chmodSync(path.join(h, "latches"), 0o755);
  });
  assert.equal(r.budget_trips, 1);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.ok(logs.some((l) => l.includes("dp_00000000000000d1") && l.includes("without the offline mark")), logs.join("\n"));
  assert.equal(JSON.parse(fs.readFileSync(latchFile(home, "cc-worker"), "utf8")).local_supervision, undefined);
});

test("only the person lifts a budget pause: align_control, an agent's align supervise control and a pause then resume are refused; the person's confirmed resume lifts it", async () => {
  const { db, home } = await tripped("relay-budget-resume");
  const refused = (err: unknown) => {
    assert.ok(err instanceof SteerError);
    assert.equal(err.code, "budget_pause");
    assert.equal(err.message, BUDGET_PAUSE_RESUME_TEXT);
    return true;
  };
  // The engine, with no person's confirmation.
  assert.throws(() => control(db, home, { session_id: "cc-worker", action: "resume", reason: "go on" }, T + 3 * MIN, true), refused);
  // MCP align_control, and the same tool as align supervise control calls it for an agent's shell.
  for (const actor of [undefined, "agent_cli"] as const) {
    const out = await callTool({ db, home, mcp_session_id: null, now: T + 3 * MIN, wake: null, localTerminal: true, ...(actor ? { actor } : {}) }, "align_control", { session_id: "cc-worker", action: "resume", reason: "continue" });
    assert.equal(out.isError, true);
    assert.deepEqual(JSON.parse(out.content[0].text), { error: "budget_pause", message: BUDGET_PAUSE_RESUME_TEXT });
  }
  // A pause over it keeps the breaker's hold (origin, reason, paused_by), so pausing then resuming cannot lift it.
  control(db, home, { session_id: "cc-worker", action: "pause", reason: "agent hold" }, T + 4 * MIN, true, { by: "agent_mcp" });
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.match(String(localPauseReason(home, "cc-worker")), /Reached its \$1 task budget/);
  assert.throws(() => control(db, home, { session_id: "cc-worker", action: "resume", reason: "go on" }, T + 5 * MIN, true, { by: "agent_mcp" }), refused);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.ok(localPauseReason(home, "cc-worker"), "still paused offline");
  // The person's confirmed resume (supervision/cli.ts passes endBudget only after the signed confirmation).
  control(db, home, { session_id: "cc-worker", action: "resume", reason: "budget raised" }, T + 6 * MIN, true, { endBudget: true });
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "active", pause_origin: null, paused_by: null });
  assert.equal(localPauseReason(home, "cc-worker"), null);
  // Each dispatch trips once: once the person let it go on, more spend does not pause it again.
  spend(db, "cc-worker", T + 7 * MIN, 5_000_000);
  assert.equal((await dispatchTick(db, { wake: null, supervisionHome: home, log: () => {} }, T + 8 * MIN)).budget_trips, 0);
  assert.equal(stateOf(db, "cc-worker").status, "active");
});

test("a budget trip on a worker pause-all holds becomes the breaker's hold: no resume but the person's lifts it, and resume-all leaves it paused", async () => {
  const { db, home, mission_id, r } = await tripped("relay-budget-pause-all", (db, home) => {
    seedSession(db, { session_id: "cc-other", harness: "claude-code", status: "active", started_at: T, last_active_at: T });
    assert.deepEqual(pauseAll(db, home, T + MIN, "human_cli", "linux").sort(), ["cc-other", "cc-worker"]);
  });
  void mission_id;
  assert.equal(r.budget_trips, 1);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.deepEqual(stateOf(db, "cc-other"), { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" });
  const out = await callTool({ db, home, mcp_session_id: null, now: T + 3 * MIN, wake: null, localTerminal: true }, "align_control", { session_id: "cc-worker", action: "resume", reason: "continue" });
  assert.equal(out.isError, true);
  assert.equal(JSON.parse(out.content[0].text).error, "budget_pause");
  assert.equal(stateOf(db, "cc-worker").status, "paused");
  // resume-all lifts pause-all's own pauses only.
  assert.deepEqual(resumeAll(db, home, T + 4 * MIN).resumed, ["cc-other"]);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.ok(localPauseReason(home, "cc-worker"));
});

/** align supervise control in process, its output captured; the terminal check sees a TTY when `tty` is set. */
async function superviseControl(env: NodeJS.ProcessEnv, args: object, tty: boolean, deps: Parameters<typeof supervise>[2] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const keep = { out: process.stdout.write, err: process.stderr.write, tty: { out: process.stdout.isTTY, in: process.stdin.isTTY } };
  process.stdout.write = ((c: string | Uint8Array) => typeof c === "string" ? (out.push(c), true) : keep.out.call(process.stdout, c)) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => (err.push(String(c)), true)) as typeof process.stderr.write;
  process.stdout.isTTY = tty;
  process.stdin.isTTY = tty;
  try {
    return { code: await supervise(["control", JSON.stringify(args)], env, deps), out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = keep.out;
    process.stderr.write = keep.err;
    process.stdout.isTTY = keep.tty.out;
    process.stdin.isTTY = keep.tty.in;
  }
}

test("align supervise control: an agent's resume of a budget pause is refused; the person's, with their key, resumes it and binds the confirmation", { skip: process.platform === "win32" }, async () => {
  const { db, home } = await tripped("relay-budget-cli");
  const user = tmpDir("align-budget-user-");
  // A plain environment: no agent markers from the shell the tests run in.
  const env: NodeJS.ProcessEnv = { HOME: user, ALIGN_HOME: path.join(user, ".align"), ALIGN_SUPERVISION_HOME: home, PATH: process.env.PATH };
  const args = { session_id: "cc-worker", action: "resume", reason: "budget raised" };
  const agent = await superviseControl({ ...env, AI_AGENT: "synthetic-agent" }, args, false);
  assert.equal(agent.code, 1);
  assert.match(agent.err, /align supervise control can only be run by a person in their own terminal/);
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  const helper = softwareHelper(Date.now);
  const port = v3ApprovalPort({ HOME: user, ALIGN_HOME: home }, { helper, platform: "darwin", io: { err: () => {} } });
  const person = await superviseControl(env, args, true, { approvalPort: port });
  assert.equal(person.code, 0, person.err);
  assert.equal(helper.calls.length, 1, "one approval window");
  assert.deepEqual(JSON.parse(person.out), { session_id: "cc-worker", action: "resume", paused: false, reason: "budget raised" });
  assert.deepEqual(stateOf(db, "cc-worker"), { status: "active", pause_origin: null, paused_by: null });
  assert.equal(fs.existsSync(latchFile(home, "cc-worker")), false);
  const proofs = rows(db, "SELECT kind, what, actor, bound_to FROM human_confirmations").map((r) => ({ ...r }));
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].kind, "cli_override");
  assert.equal(JSON.parse(proofs[0].what).command, "budget_resume");
  assert.equal(JSON.parse(proofs[0].what).target, "cc-worker");
  assert.deepEqual([proofs[0].actor, proofs[0].bound_to], ["human_cli", "budget_resume:cc-worker"]);
});
