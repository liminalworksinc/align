// The failover engine (engine/failover.ts and dispatch.ts failoverDispatch; spec 5.2.3, PLAN PR 5 task 7): the ladder,
// passing over a harness with recent provider errors, one row per stop, the prompt card, decisions that can never hand
// a task over twice, the automatic switch and its 6 hour spacing, and the detector item that starts it all. Every
// mission, session, harness state, reset time and task in this file is SYNTHETIC. Fakes only: the dispatch port is a
// recorder or delegate over a recording wake port, so no harness CLI and no outside program runs.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/supervision/db/open.ts";
import {
  PROVIDER_ERROR_TOOLS, allAttention, detectorConfig, fileCollisions, guardrailViolations, promoteToAsset, providerUnavailable, quotaOrOverload, quotaOrOverloadItems, spendSpikes, spinLoops,
  stalledSessions, steeringDrift, waitingForInput, type Attention,
} from "../../src/supervision/engine/detectors.ts";
import { renderBrief } from "../../src/supervision/brief-cli.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { clearDispatchMemory, FAILOVER_DISPATCH_ERROR_TEXT, failoverDispatch } from "../../src/supervision/engine/dispatch.ts";
import {
  AGENT_SHELL_NOTE, AUTO_FAILOVER_SPACING_MS, DEFAULT_LADDER, FAILOVER_QUIET_MS, FAILOVER_REOPEN_MS, FAILOVER_TASK, FAILOVER_TASK_OVERLOAD, FailoverError, LADDER_MAX,
  autoFailoverDue, autoFailoverOn, decideFailover, failoverCard, failoverNotice, failoverPayloadSha256, firstHealthy, getFailover, ladderFor, listFailovers, needsPushNote,
  noMissionNote, noTargetText, openFailover, pickTarget, reopenFailover, resetText, setAutoFailover, setFailoverTarget, FAILOVER_HOLD_COMMAND, failoverHoldBinding,
  failoverHoldRequest, failoverHoldSha256, type FailoverDispatch, type FailoverRow,
} from "../../src/supervision/engine/failover.ts";
import { relaxWhat } from "../../src/supervision/engine/confirm.ts";
import { approveHoldChange } from "./mc-support/approvals.ts";
import { readPacket } from "../../src/supervision/engine/handoff.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { enqueueNotification, type NotifyInput } from "../../src/supervision/engine/notify.ts";
import type { WakeDeps } from "../../src/supervision/engine/wake.ts";
import { resolveWindow } from "../../src/supervision/time.ts";
import { MC_T0, missionIdFor, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T = MC_T0;
const HOME_ARG = "/synthetic/align-home";

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
});

interface M { id: string; title: string; repo: string; ws: string }
let missionN = 0;
function mission(db: Db, over: Record<string, unknown> = {}): M {
  const title = `relay-refactor-${++missionN}`;
  const m = seedMission(db, { mission_id: missionIdFor(`slug:${title}`), title, repo_root: `/synthetic/${title}`, git_branch: "main", ...over });
  return { id: String(m.mission_id), title, repo: `/synthetic/${title}`, ws: `${title}@main` };
}
function session(db: Db, m: M, session_id: string, harness: string, status = "active", over: Record<string, unknown> = {}): string {
  seedSession(db, {
    session_id, harness, mission_id: m.id, status, repo_root: m.repo, git_branch: "main", workstream_id: m.ws, cwd: m.repo,
    started_at: T - HOUR, last_active_at: T - MIN, idle_since: status === "idle" ? T - MIN : null, ...over,
  });
  return session_id;
}
/** A provider error row of `harness` at `at`, as the tailer or the hook stores one. */
function controlError(db: Db, harness: string, at: number, session_id = `ses_synthetic_${harness}_err`, error = "overloaded 529 transient"): void {
  seedEvent(db, { ts: at, session_id, harness, kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error_summary: error, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
}
/** A mission with a Claude Code session that stopped, and its prompted row. */
function stopped(db: Db, over: { reason?: "usage_limit" | "overload"; detail?: string } = {}): { m: M; row: FailoverRow; from: string } {
  const m = mission(db);
  const from = session(db, m, `cc-${missionN}`, "claude-code");
  const row = openFailover(db, { session_id: from, mission_id: m.id, from_harness: "claude-code", reason: over.reason ?? "usage_limit", detail: over.detail ?? "" }, T);
  assert.ok(row);
  return { m, row, from };
}
/** A dispatch port that records its calls and answers `result`. */
function recorder(result: { ok: boolean; note: string; session_id: string | null } = { ok: true, note: "The Codex session is busy; the task is delivered at the start of its next turn.", session_id: "cx-synthetic" }) {
  const calls: Parameters<FailoverDispatch>[1][] = [];
  const dispatch: FailoverDispatch = async (_db, input) => {
    calls.push(input);
    return result;
  };
  return { calls, dispatch };
}
const count = (db: Db, sql: string, ...args: (string | number)[]): number => Number((db.prepare(sql).get(...args) as { n: number }).n);
const noDashes = (s: string): boolean => !/[\u2014\u2013]/.test(s);
const text = (n: NotifyInput): string => `${n.title}\n${n.body}`;
async function refuses(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof FailoverError, `expected FailoverError ${code}, got ${(err as Error).message}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected FailoverError ${code}`);
}

// ---- the ladder ------------------------------------------------------------------------------------------------------

test("ladder: the mission's own list read through the harness names, else the default", () => {
  const { db } = tmpDb();
  assert.deepEqual(DEFAULT_LADDER, ["claude-code", "codex", "antigravity"]);
  assert.deepEqual(ladderFor(db, null), ["claude-code", "codex", "antigravity"]);
  assert.deepEqual(ladderFor(db, missionIdFor("slug:not-there")), ["claude-code", "codex", "antigravity"]);
  assert.deepEqual(ladderFor(db, "not a mission id"), ["claude-code", "codex", "antigravity"]);
  const plain = mission(db);
  assert.deepEqual(ladderFor(db, plain.id), ["claude-code", "codex", "antigravity"], "the column default");
  const own = mission(db, { failover_ladder_json: JSON.stringify(["codex", "Claude", "gemini", "codex", "not-a-harness", 7, null]) });
  assert.deepEqual(ladderFor(db, own.id), ["codex", "claude-code", "gemini-cli"], "aliases normalized, repeats and unknown names dropped");
  for (const bad of ["", "not json", "{}", "[]", '"codex"', JSON.stringify(["nope", 3]), "x".repeat(5_000)]) {
    assert.deepEqual(ladderFor(db, mission(db, { failover_ladder_json: bad }).id), ["claude-code", "codex", "antigravity"], bad.slice(0, 20));
  }
  const long = mission(db, { failover_ladder_json: JSON.stringify(["codex", "claude-code", "antigravity", "cursor", "gemini-cli", "opencode", "codex", "claude"]) });
  assert.ok(ladderFor(db, long.id).length <= LADDER_MAX);
  // The answer is a fresh list: changing it does not change the default.
  ladderFor(db, null).push("codex");
  assert.deepEqual(ladderFor(db, null), ["claude-code", "codex", "antigravity"]);
});

test("target: the harness that stopped is skipped, and one with a provider error in the last 15 minutes is passed over", () => {
  const { db } = tmpDb();
  const ladder = ["claude-code", "codex", "antigravity"];
  const unknown = (): null => null;
  assert.deepEqual(pickTarget(db, "claude-code", ladder, T, unknown), [{ harness: "codex", healthy: true, why: null }, { harness: "antigravity", healthy: true, why: null }]);
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, unknown)), "codex");
  // Codex errored 5 minutes ago: Antigravity is next.
  controlError(db, "codex", T - 5 * MIN);
  const five = pickTarget(db, "claude-code", ladder, T, unknown);
  assert.deepEqual(five, [{ harness: "codex", healthy: false, why: "provider errors in the last 15 minutes" }, { harness: "antigravity", healthy: true, why: null }]);
  assert.equal(firstHealthy(five), "antigravity");
  // 20 minutes after that error Codex is healthy again.
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T + 15 * MIN, unknown)), "codex");
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T - 5 * MIN + FAILOVER_QUIET_MS - 1, unknown)), "antigravity", "one millisecond inside the 15 minutes");
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T - 5 * MIN + FAILOVER_QUIET_MS, unknown)), "codex", "exactly 15 minutes later");
  assert.equal(FAILOVER_QUIET_MS, 15 * MIN);
  // Its own errors do not matter to the harness that stopped, and a typed alias is the same harness.
  controlError(db, "claude-code", T - MIN);
  assert.deepEqual(pickTarget(db, "claude", ladder, T, unknown).map((c) => c.harness), ["codex", "antigravity"]);
  // A sign-in error counts too (a harness that cannot sign in is not a place to send work).
  controlError(db, "antigravity", T - 2 * MIN, "ses_synthetic_ag", "authentication_failed 401 transient");
  const none = pickTarget(db, "claude-code", ladder, T, unknown);
  assert.equal(firstHealthy(none), null);
  assert.ok(none.every((c) => !c.healthy && c.why));
  assert.equal(firstHealthy([]), null);
});

test("target: a failed tool call of kind control is not a provider error, so its harness is still picked", () => {
  const { db } = tmpDb();
  const ladder = ["claude-code", "codex", "antigravity"];
  const unknown = (): null => null;
  const failedCall = (harness: string, tool_name: string, error: string, at = T - 2 * MIN): void => {
    seedEvent(db, { ts: at, session_id: `ses_synthetic_${harness}_tool`, harness, kind: "control", tool_name, target: tool_name, status: "error", error_summary: error, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  };
  // Tools Align does not classify are stored with kind control (normalize.ts). A failed one says nothing about the provider.
  for (const tool of ["update_plan", "view_image", "Skill", "KillShell", "AskUserQuestion"]) failedCall("codex", tool, "overloaded 529 transient");
  failedCall("codex", "update_plan", "rate_limit 429 quota");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE kind = 'control' AND status = 'error' AND harness = 'codex'").get() as { n: number }).n, 6);
  assert.deepEqual(pickTarget(db, "claude-code", ladder, T, unknown), [{ harness: "codex", healthy: true, why: null }, { harness: "antigravity", healthy: true, why: null }]);
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, unknown)), "codex");
  // A provider error row that is the session's own to fix (a bad request, a reply cut at the output limit) does not count either.
  controlError(db, "codex", T - MIN, "ses_synthetic_cx_bad", "invalid_request_error 400 transient");
  controlError(db, "codex", T - MIN, "ses_synthetic_cx_cut", "max_output_tokens - transient");
  seedEvent(db, { ts: T - MIN, session_id: "ses_synthetic_ag_stop", harness: "antigravity", kind: "control", tool_name: "StopFailure", target: "turn", status: "error", error_summary: "max_output_tokens", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, unknown)), "codex");
  assert.ok(pickTarget(db, "claude-code", ladder, T, unknown).every((c) => c.healthy));
  // The rows that do count: a usage limit, an overload, a sign-in or billing error, from the transcript or the hook.
  for (const [tool, error, counts] of [
    ["ProviderError", "rate_limit 429 quota", true], ["ProviderError", "overloaded 529 transient", true], ["ProviderError", "api_error 502 transient", true],
    ["ProviderError", "authentication_failed 401 transient", true], ["ProviderError", "billing_error 402 transient", true], ["ProviderError", "permission_error 403 transient", true],
    ["StopFailure", "rate_limit", true], ["StopFailure", "server_error", true], ["StopFailure", "authentication_failed", true], ["StopFailure", "billing_error", true],
    ["ProviderError", "invalid_request_error 400 transient", false], ["ProviderError", "not_found_error 404 transient", false], ["ProviderError", "not the stored form", false],
    ["StopFailure", "invalid_request", false], ["StopFailure", "max_output_tokens", false], ["StopFailure", "", false],
    ["update_plan", "rate_limit 429 quota", false], ["Skill", "overloaded", false], [null, "overloaded 529 transient", false],
  ] as const) {
    assert.equal(providerUnavailable(tool, error), counts, `${tool} ${error}`);
  }
  assert.deepEqual([...PROVIDER_ERROR_TOOLS], ["ProviderError", "StopFailure"]);
  // With a real overload in Codex the harness is passed over, as before.
  controlError(db, "codex", T - MIN, "ses_synthetic_cx_over");
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, unknown)), "antigravity");
});

test("target: a harness that is known not to be installed is passed over; unknown is not a reason", () => {
  const { db } = tmpDb();
  const ladder = ["claude-code", "codex", "antigravity", "codex", "not-a-harness"];
  const asked: string[] = [];
  const cands = pickTarget(db, "claude-code", ladder, T, (h) => (asked.push(h), h === "codex" ? false : null));
  assert.deepEqual(cands, [{ harness: "codex", healthy: false, why: "not installed" }, { harness: "antigravity", healthy: true, why: null }]);
  assert.deepEqual(asked, ["codex", "antigravity"], "each ladder entry is asked about once, never the harness that stopped");
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, () => true)), "codex");
  assert.equal(firstHealthy(pickTarget(db, "claude-code", ladder, T, () => {
    throw new Error("synthetic probe failure");
  })), "codex", "a probe that throws is read as unknown");
  assert.deepEqual(pickTarget(db, "codex", ["codex"], T, () => true), []);
  // The error read goes through the partial index of control errors.
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT harness FROM exec_events INDEXED BY ev_control_err WHERE kind = 'control' AND status = 'error' AND ts > ? AND ts <= ?").all(0, 1) as { detail: string }[];
  assert.match(plan.map((p) => p.detail).join("\n"), /ev_control_err/);
});

// ---- one row per stop --------------------------------------------------------------------------------------------------

test("open: one prompted row per mission and harness in 30 minutes, whatever the earlier row's state", async () => {
  const { db } = tmpDb();
  const m = mission(db);
  const a = session(db, m, "cc-a", "claude-code");
  const b = session(db, m, "cc-b", "claude-code");
  const row = openFailover(db, { session_id: a, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "Resets at 14:00." }, T);
  assert.ok(row);
  assert.match(row.failover_id, /^fo_[0-9a-f]{16}$/);
  assert.deepEqual({ ...row, failover_id: "" }, {
    failover_id: "", mission_id: m.id, session_id: a, from_harness: "claude-code", to_harness: null, reason: "usage_limit", status: "prompted",
    decided_by: null, decided_via: null, note: "Resets at 14:00.", created_at: T, decided_at: null,
  });
  assert.deepEqual(getFailover(db, row.failover_id), row);
  // The same mission and harness: no second row, from this session or another one.
  assert.equal(openFailover(db, { session_id: a, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + MIN), null);
  assert.equal(openFailover(db, { session_id: b, mission_id: m.id, from_harness: "claude", reason: "overload", detail: "" }, T + 29 * MIN), null, "an alias is the same harness");
  // A decided row still counts for the 30 minutes.
  await decideFailover(db, row.failover_id, { decision: "hold", by: "human_cli", via: null }, null, T + 2 * MIN);
  assert.equal(openFailover(db, { session_id: a, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + FAILOVER_REOPEN_MS - 1), null);
  // Another harness of the mission, another mission, or 30 minutes later: a new row.
  const other = openFailover(db, { session_id: session(db, m, "cx-a", "codex"), mission_id: m.id, from_harness: "codex", reason: "overload", detail: "" }, T + MIN);
  assert.equal(other?.status, "prompted");
  assert.equal(other?.note, null);
  const m2 = mission(db);
  assert.ok(openFailover(db, { session_id: session(db, m2, "cc-c", "claude-code"), mission_id: m2.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + MIN));
  const later = openFailover(db, { session_id: a, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + FAILOVER_REOPEN_MS);
  assert.ok(later);
  assert.notEqual(later.failover_id, row.failover_id);
  assert.equal(FAILOVER_REOPEN_MS, 30 * MIN);
  assert.deepEqual(listFailovers(db, { mission_id: m.id }).map((r) => r.failover_id), [later.failover_id, other!.failover_id, row.failover_id], "newest first");
  assert.deepEqual(listFailovers(db, { mission_id: m.id, status: "held" }).map((r) => r.failover_id), [row.failover_id]);
  assert.equal(listFailovers(db).length, 4);
  assert.equal(getFailover(db, "fo_0000000000000000"), null);
  assert.equal(getFailover(db, "not an id"), null);
});

test("open: a stop with no mission is recorded once per session and closed with what the person can run", () => {
  const { db } = tmpDb();
  const row = openFailover(db, { session_id: "ses_synthetic_lone", mission_id: null, from_harness: "claude-code", reason: "usage_limit", detail: "Resets at 14:00." }, T);
  assert.ok(row);
  assert.equal(row.status, "failed", "nothing waits for an answer nobody can give");
  assert.equal(row.mission_id, null);
  assert.equal(row.decided_at, T);
  assert.equal(row.decided_by, null);
  assert.equal(row.note, `Resets at 14:00. ${noMissionNote(null)}`);
  assert.match(row.note ?? "", /Run `align handoff` in its folder/);
  assert.equal(openFailover(db, { session_id: "ses_synthetic_lone", mission_id: null, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + 10 * MIN), null);
  assert.ok(openFailover(db, { session_id: "ses_synthetic_lone_2", mission_id: null, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + 10 * MIN), "another session with no mission is its own stop");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE status = 'prompted'"), 0);
  const notice = failoverNotice(row, null, "codex");
  assert.equal(notice.title, "Claude Code reached its usage limit");
  assert.match(notice.body, /Resets at 14:00\. This session is not on a mission, so Align cannot hand its work over\. Run `align handoff` in its folder and start Codex with the result\./);
  assert.equal(notice.card ?? null, null, "no button that could not work");
  assert.deepEqual(failoverCard(row, null, "codex"), notice, "the card of a row that does not wait is its result notice");
  assert.equal(enqueueNotification(db, notice, T).queued.length, 3);
});

test("open: a caller's mistake is a TypeError and writes nothing; the detail is kept as one clean line", () => {
  const { db } = tmpDb();
  const m = mission(db);
  const good = { session_id: "ses_synthetic_x", mission_id: m.id, from_harness: "claude-code", reason: "usage_limit" as const, detail: "" };
  for (const bad of [{ ...good, session_id: "" }, { ...good, from_harness: "" }, { ...good, reason: "billing" }, { ...good, mission_id: "relay-refactor" }, { ...good, mission_id: 7 }, null]) {
    assert.throws(() => openFailover(db, bad as never, T), TypeError);
  }
  assert.throws(() => openFailover(db, good, Number.NaN), TypeError);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers"), 0);
  const row = openFailover(db, { ...good, detail: `Resets\u001b[31m at\n14:00\u202e ${"x".repeat(400)}` }, T);
  assert.ok(row?.note);
  assert.ok(row.note.length <= 200 && !/[\u001b\u202e\n]/.test(row.note));
  assert.ok(row.note.startsWith("Resets at 14:00 "));
});

test("target stored on the prompt, or the row closed when there is none", () => {
  const { db } = tmpDb();
  const { row } = stopped(db, { detail: "Resets at 14:00." });
  const named = setFailoverTarget(db, row.failover_id, "Codex", T);
  assert.equal(named.to_harness, "codex");
  assert.equal(named.status, "prompted");
  assert.equal(named.note, "Resets at 14:00.");
  assert.throws(() => setFailoverTarget(db, row.failover_id, "not-a-harness", T), (e) => e instanceof FailoverError && e.code === "unknown_harness");
  assert.throws(() => setFailoverTarget(db, row.failover_id, "claude", T), (e) => e instanceof FailoverError && e.code === "same_harness");
  assert.throws(() => setFailoverTarget(db, "fo_0000000000000000", "codex", T), (e) => e instanceof FailoverError && e.code === "unknown_failover");
  assert.equal(getFailover(db, row.failover_id)?.to_harness, "codex", "a refused target changes nothing");

  const { row: lone, m } = stopped(db, { detail: "Resets at 14:00." });
  const closed = setFailoverTarget(db, lone.failover_id, null, T + MIN);
  assert.equal(closed.status, "no_target");
  assert.equal(closed.to_harness, null);
  assert.equal(closed.decided_at, T + MIN);
  assert.equal(closed.decided_by, null, "nobody decided it");
  assert.equal(closed.note, "Claude Code reached its usage limit and no other coding app on the list is available. Resets at 14:00.");
  // A closed row is never changed again.
  assert.deepEqual(setFailoverTarget(db, lone.failover_id, "codex", T + 2 * MIN), closed);
  const notice = failoverNotice(closed, m.title);
  assert.equal(notice.severity, "high");
  assert.equal(notice.source_type, "failover");
  assert.match(text(notice), /no other coding app on the list is available/);
  assert.equal(notice.title, "Claude Code reached its usage limit");
  assert.equal(notice.dedupe_key, `fo:${closed.failover_id}:no_target`);
  assert.equal(notice.card ?? null, null);
  assert.equal(noTargetText("codex", "overload"), "Codex keeps failing with provider errors and no other coding app on the list is available.");
});

// ---- the prompt --------------------------------------------------------------------------------------------------------

test("card: the prompt names the stop, the mission, the reset time and the next harness, with Switch and Hold", () => {
  const { db } = tmpDb();
  const { row: opened, m } = stopped(db, { detail: "Resets at 14:00." });
  const row = setFailoverTarget(db, opened.failover_id, "codex", T);
  const card = failoverCard(row, m.title, null);
  assert.deepEqual(card, {
    dedupe_key: `fo:${row.failover_id}`,
    source_type: "failover",
    severity: "high",
    title: "Claude Code reached its usage limit",
    body: `Mission: ${m.title}. Resets at 14:00. Codex is available.\nTo switch, run: align mission failover ${m.id} --to codex`,
    mission_id: m.id,
    action_id: row.failover_id,
    card: {
      action_kind: "failover", action_id: row.failover_id, payload_sha256: failoverPayloadSha256(row, "codex"),
      buttons: [{ id: "failover", label: "Switch to Codex" }, { id: "deny", label: "Hold" }],
      checks: [],
    },
  });
  assert.ok(card.body.endsWith(`To switch, run: align mission failover ${m.id} --to codex`));
  assert.match(card.card!.payload_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(failoverNotice(row, m.title), card, "the notice of a row that waits is its card");
  // The hash is bound to the row and the target: another target or another row is another hash.
  assert.notEqual(failoverPayloadSha256(row, "antigravity"), card.card!.payload_sha256);
  assert.notEqual(failoverPayloadSha256({ ...row, failover_id: "fo_0000000000000000" }, "codex"), card.card!.payload_sha256);
  assert.equal(failoverPayloadSha256(row, "codex"), card.card!.payload_sha256);
  // A target given to the card wins over the stored one; an alias is read as its harness.
  const ag = failoverCard(row, m.title, "Antigravity");
  assert.match(ag.body, /Antigravity is available\.\nTo switch, run: align mission failover ms_[0-9a-f]{16} --to antigravity$/);
  assert.deepEqual(ag.card!.buttons, [{ id: "failover", label: "Switch to Antigravity" }, { id: "deny", label: "Hold" }]);
  // No mission title, an overload and no known target: still a true notice, and no button that names nothing.
  const { row: bare } = stopped(db, { reason: "overload" });
  const plain = failoverCard(bare, null, null);
  assert.equal(plain.title, "Claude Code keeps failing with provider errors");
  assert.equal(plain.body, `To switch, run: align mission failover ${bare.mission_id} --to <harness>`);
  assert.equal(plain.card, null);
  // A mission title is other people's text: it is cut to one line.
  const odd = failoverCard(row, `relay\nrefactor\u001b[0m ${"y".repeat(200)}.`, null);
  assert.ok(odd.body.split("\n").length === 2 && odd.body.split("\n")[0].length < 160);
  for (const n of [card, ag, plain, odd]) assert.ok(noDashes(text(n)));

  // The notification bus takes it: one row per high channel, each with the card.
  const out = enqueueNotification(db, card, T);
  assert.equal(out.queued.length, 3);
  const stored = db.prepare("SELECT channel, source_type, severity, title, body, mission_id, action_id, card_json FROM notifications ORDER BY channel").all() as Record<string, string>[];
  assert.deepEqual(stored.map((r) => r.channel), ["desktop", "slack", "terminal"]);
  for (const r of stored) {
    assert.equal(r.source_type, "failover");
    assert.equal(r.title, card.title);
    assert.equal(r.body, card.body);
    assert.equal(r.action_id, row.failover_id);
    assert.deepEqual(JSON.parse(r.card_json), card.card);
  }
  assert.equal(enqueueNotification(db, card, T + MIN).suppressed, true, "the same prompt is not sent twice");
});

test("reset time: today as a clock time, another day with its date, nothing when unknown or past", () => {
  const noon = new Date(2026, 10, 20, 12, 0, 0).getTime();
  assert.equal(resetText(new Date(2026, 10, 20, 14, 0, 0).getTime(), noon), "Resets at 14:00.");
  assert.equal(resetText(new Date(2026, 10, 20, 23, 59, 0).getTime(), noon), "Resets at 23:59.");
  assert.equal(resetText(new Date(2026, 11, 16, 9, 30, 0).getTime(), noon), "Resets at 09:30 on Dec 16.");
  assert.equal(resetText(new Date(2026, 10, 21, 0, 5, 0).getTime(), noon), "Resets at 00:05 on Nov 21.");
  // The detector gives an ISO time.
  assert.equal(resetText(new Date(2026, 10, 20, 14, 0, 0).toISOString(), noon), "Resets at 14:00.");
  for (const none of [null, undefined, "", "soon", Number.NaN, noon, noon - 1, 0]) assert.equal(resetText(none as never, noon), "", String(none));
  assert.equal(resetText(noon + HOUR, Number.NaN), "");
});

// ---- decisions ---------------------------------------------------------------------------------------------------------

test("decide: Switch builds the handoff, hands the task over once and records how it was delivered", async () => {
  const { db } = tmpDb();
  const { row: opened, m, from } = stopped(db, { detail: "Resets at 14:00." });
  setFailoverTarget(db, opened.failover_id, "codex", T);
  assert.equal(readPacket(db, m.id), null, "no handoff is built while the prompt waits");
  const r = recorder();
  const row = await decideFailover(db, opened.failover_id, { decision: "failover", by: "human_remote", via: "slack" }, r.dispatch, T + MIN);
  assert.deepEqual(r.calls, [{ mission_id: m.id, harness: "codex", task: FAILOVER_TASK, from_harness: "claude-code", from_session_id: from }]);
  assert.equal(FAILOVER_TASK, "Continue this mission from the handoff. The previous harness stopped because it reached its usage limit.");
  assert.deepEqual({ status: row.status, to: row.to_harness, by: row.decided_by, via: row.decided_via, at: row.decided_at, note: row.note }, {
    status: "dispatched", to: "codex", by: "human_remote", via: "slack", at: T + MIN, note: "The Codex session is busy; the task is delivered at the start of its next turn.",
  });
  const packet = readPacket(db, m.id);
  assert.ok(packet, "the mission's handoff was built for the worker");
  assert.equal(packet.dirty, 0);
  const notice = failoverNotice(row, m.title);
  assert.equal(notice.title, "Claude Code reached its usage limit. Align switched to Codex.");
  assert.equal(notice.body, `Mission: ${m.title}. The Codex session is busy; the task is delivered at the start of its next turn.`);
  assert.equal(notice.dedupe_key, `fo:${row.failover_id}:dispatched`);
  assert.equal(notice.card ?? null, null);
  // Deciding again changes nothing and hands nothing over.
  assert.deepEqual(await decideFailover(db, opened.failover_id, { decision: "failover", by: "human_cli", via: null }, r.dispatch, T + 2 * MIN), row);
  assert.deepEqual(await decideFailover(db, opened.failover_id, { decision: "hold", by: "human_cli", via: null }, r.dispatch, T + 2 * MIN), row);
  assert.equal(r.calls.length, 1);
});

test("decide: two answers at the same moment hand the task over once", async () => {
  const { db } = tmpDb();
  const { row, m } = stopped(db);
  setFailoverTarget(db, row.failover_id, "codex", T);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: string[] = [];
  const slow: FailoverDispatch = async (_db, input) => {
    calls.push(input.harness);
    await gate;
    return { ok: true, note: "Delivered to the idle Codex session.", session_id: "cx-synthetic" };
  };
  const first = decideFailover(db, row.failover_id, { decision: "failover", by: "human_remote", via: "slack" }, slow, T + MIN);
  const second = decideFailover(db, row.failover_id, { decision: "failover", by: "auto", via: null }, slow, T + MIN);
  const third = decideFailover(db, row.failover_id, { decision: "hold", by: "human_cli", via: null }, slow, T + MIN);
  // While the first hand-over runs, the others see a row that is already taken.
  const [b, c] = await Promise.all([second, third]);
  for (const seen of [b, c]) assert.deepEqual({ status: seen.status, by: seen.decided_by, note: seen.note }, { status: "dispatched", by: "human_remote", note: "Switching to Codex." });
  release();
  const a = await first;
  assert.deepEqual(calls, ["codex"], "one hand-over");
  assert.deepEqual({ status: a.status, by: a.decided_by, via: a.decided_via, note: a.note }, { status: "dispatched", by: "human_remote", via: "slack", note: "Delivered to the idle Codex session." });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE mission_id = ?", m.id), 1);
});

test("decide: an answer that lands between the read and the write loses, and nothing is handed over", async () => {
  const { db } = tmpDb();
  const { row } = stopped(db);
  setFailoverTarget(db, row.failover_id, "codex", T);
  const r = recorder();
  // `to` is read after the row was read as prompted: another process's Hold lands exactly there.
  const decision = {
    decision: "failover" as const, by: "auto" as const, via: null,
    get to(): string {
      void decideFailover(db, row.failover_id, { decision: "hold", by: "human_remote", via: "slack" }, null, T + MIN);
      return "codex";
    },
  };
  const out = await decideFailover(db, row.failover_id, decision, r.dispatch, T + MIN);
  assert.deepEqual({ status: out.status, by: out.decided_by, via: out.decided_via }, { status: "held", by: "human_remote", via: "slack" });
  assert.equal(r.calls.length, 0);
});

test("decide: Hold leaves the mission where it is", async () => {
  const { db } = tmpDb();
  const { row, m } = stopped(db);
  setFailoverTarget(db, row.failover_id, "codex", T);
  const r = recorder();
  const held = await decideFailover(db, row.failover_id, { decision: "hold", by: "human_remote", via: "slack" }, r.dispatch, T + MIN);
  assert.deepEqual({ status: held.status, to: held.to_harness, by: held.decided_by, via: held.decided_via, at: held.decided_at, note: held.note }, {
    status: "held", to: "codex", by: "human_remote", via: "slack", at: T + MIN, note: "Held. Claude Code stays on this mission.",
  });
  assert.equal(r.calls.length, 0);
  assert.equal(readPacket(db, m.id), null);
  const notice = failoverNotice(held, m.title);
  assert.equal(notice.severity, "low");
  assert.equal(notice.title, "Claude Code reached its usage limit. The switch was held.");
});

test("decide: with no dispatch port the row fails with the command to run in a terminal", async () => {
  const { db } = tmpDb();
  const { row, m } = stopped(db);
  setFailoverTarget(db, row.failover_id, "codex", T);
  const out = await decideFailover(db, row.failover_id, { decision: "failover", by: "human_remote", via: "slack" }, null, T + MIN);
  assert.equal(out.status, "failed");
  assert.equal(out.note, `Switching needs active push. Run \`align mission failover ${m.id} --to codex\` in a terminal.`);
  assert.equal(out.note, needsPushNote(m.id, "codex"));
  assert.match(out.note ?? "", /align mission failover/);
  assert.equal(out.to_harness, "codex");
  assert.equal(out.decided_by, "human_remote");
  assert.equal(readPacket(db, m.id), null, "nothing was built for a switch that did not run");
  const notice = failoverNotice(out, m.title);
  assert.equal(notice.title, "Claude Code reached its usage limit. Align could not switch to Codex.");
  assert.equal(notice.body, `Mission: ${m.title}. ${out.note}`);
  assert.equal(notice.severity, "high");
});

test("decide: a hand-over that is refused or breaks is a failed row with a plain reason", async () => {
  const { db } = tmpDb();
  const a = stopped(db);
  setFailoverTarget(db, a.row.failover_id, "codex", T);
  const refused = await decideFailover(db, a.row.failover_id, { decision: "failover", by: "auto", via: null }, recorder({ ok: false, note: "This session already sent 6 messages (synthetic)", session_id: null }).dispatch, T + MIN);
  assert.deepEqual({ status: refused.status, note: refused.note, by: refused.decided_by, to: refused.to_harness }, { status: "failed", note: "This session already sent 6 messages (synthetic).", by: "auto", to: "codex" });

  const b = stopped(db);
  setFailoverTarget(db, b.row.failover_id, "codex", T);
  const broke = await decideFailover(db, b.row.failover_id, { decision: "failover", by: "human_cli", via: null }, async () => {
    throw new Error("synthetic failure with /synthetic/private/path");
  }, T + MIN);
  assert.equal(broke.status, "failed");
  assert.equal(broke.note, "Align could not hand the mission to Codex because of an internal error.");
  assert.ok(!String(broke.note).includes("/synthetic/private"), "nothing of the error is kept");

  const c = stopped(db);
  setFailoverTarget(db, c.row.failover_id, "codex", T);
  const silent = await decideFailover(db, c.row.failover_id, { decision: "failover", by: "human_cli", via: null }, recorder({ ok: true, note: "", session_id: null }).dispatch, T + MIN);
  assert.deepEqual({ status: silent.status, note: silent.note }, { status: "dispatched", note: "Handed to Codex." });
});

test("decide: no stored target picks from the ladder; no healthy harness closes the row as no_target", async () => {
  const { db } = tmpDb();
  const a = stopped(db);
  const r = recorder();
  // Codex errored 5 minutes ago, so the ladder gives Antigravity.
  controlError(db, "codex", T - 5 * MIN);
  const picked = await decideFailover(db, a.row.failover_id, { decision: "failover", by: "human_cli", via: null }, r.dispatch, T);
  assert.equal(picked.to_harness, "antigravity");
  assert.equal(r.calls[0].harness, "antigravity");
  // With Antigravity failing too there is nowhere to go.
  controlError(db, "antigravity", T - MIN, "ses_synthetic_ag");
  const b = stopped(db);
  const none = await decideFailover(db, b.row.failover_id, { decision: "failover", by: "human_remote", via: "slack" }, r.dispatch, T);
  assert.deepEqual({ status: none.status, to: none.to_harness, by: none.decided_by, note: none.note }, {
    status: "no_target", to: null, by: "human_remote", note: "Claude Code reached its usage limit and no other coding app on the list is available.",
  });
  assert.equal(r.calls.length, 1);
  assert.match(text(failoverNotice(none, b.m.title)), /no other coding app on the list is available/);
  // A named target is the person's choice, whatever its recent errors.
  const c = stopped(db);
  const chosen = await decideFailover(db, c.row.failover_id, { decision: "failover", by: "human_cli", via: null, to: "gemini" }, r.dispatch, T);
  assert.equal(chosen.to_harness, "gemini-cli");
  assert.equal(r.calls[1].harness, "gemini-cli");
});

test("decide: an overload hands over a task that says so", async () => {
  const { db } = tmpDb();
  const { row } = stopped(db, { reason: "overload" });
  const r = recorder();
  await decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null, to: "codex" }, r.dispatch, T);
  assert.equal(r.calls[0].task, FAILOVER_TASK_OVERLOAD);
  assert.equal(FAILOVER_TASK_OVERLOAD, "Continue this mission from the handoff. The previous harness stopped because its provider kept returning errors.");
});

test("decide: a mission that is gone gives a note that says to run align handoff, and nothing is handed over", async () => {
  const { db } = tmpDb();
  const { row, m } = stopped(db);
  setFailoverTarget(db, row.failover_id, "codex", T);
  db.prepare("DELETE FROM missions WHERE mission_id = ?").run(m.id);
  const r = recorder();
  const out = await decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null }, r.dispatch, T + MIN);
  assert.equal(out.status, "failed");
  assert.equal(out.note, "This session is not on a mission, so Align cannot hand its work over. Run `align handoff` in its folder and start Codex with the result.");
  assert.equal(r.calls.length, 0);
});

test("decide: a caller's mistake is refused before anything is written", async () => {
  const { db } = tmpDb();
  const { row } = stopped(db);
  const r = recorder();
  await refuses(decideFailover(db, "fo_0000000000000000", { decision: "hold", by: "human_cli", via: null }, r.dispatch, T), "unknown_failover");
  await refuses(decideFailover(db, row.failover_id, { decision: "switch" as never, by: "human_cli", via: null }, r.dispatch, T), "invalid_decision");
  await refuses(decideFailover(db, row.failover_id, { decision: "failover", by: "agent_mcp" as never, via: null }, r.dispatch, T), "invalid_decision");
  await refuses(decideFailover(db, row.failover_id, { decision: "failover", by: "human_remote", via: "email" as never }, r.dispatch, T), "invalid_decision");
  await refuses(decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null, to: "not-a-harness" }, r.dispatch, T), "unknown_harness");
  await refuses(decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null, to: "claude" }, r.dispatch, T), "same_harness");
  assert.deepEqual(getFailover(db, row.failover_id), row, "still waiting, unchanged");
  assert.equal(r.calls.length, 0);
  // `via` may be left out for a terminal.
  assert.equal((await decideFailover(db, row.failover_id, { decision: "hold", by: "human_cli" }, null, T)).decided_via, null);
});

// ---- the automatic switch ----------------------------------------------------------------------------------------------

test("automatic switch: only when the mission's switch is on, and at most one attempt per mission in 6 hours", async () => {
  const { db } = tmpDb();
  const m = mission(db);
  const from = session(db, m, "cc-auto", "claude-code");
  const before = db.prepare("SELECT * FROM missions WHERE mission_id = ?").get(m.id) as Record<string, unknown>;
  assert.equal(autoFailoverOn(db, m.id), false);
  assert.equal(autoFailoverDue(db, m.id, T), false, "off by default");
  assert.equal(setAutoFailover(db, m.id, true, T + 1), true);
  const after = db.prepare("SELECT * FROM missions WHERE mission_id = ?").get(m.id) as Record<string, unknown>;
  assert.deepEqual({ ...after }, { ...before, auto_failover: 1, updated_at: T + 1 }, "only the switch and the update time change");
  assert.equal(autoFailoverOn(db, m.id), true);
  assert.equal(autoFailoverDue(db, m.id, T), true);
  assert.equal(setAutoFailover(db, missionIdFor("slug:not-there"), true, T), false);
  assert.equal(setAutoFailover(db, "not a mission id", true, T), false);
  assert.throws(() => setAutoFailover(db, m.id, 1 as never, T), TypeError);
  assert.equal(autoFailoverDue(db, null, T), false);
  assert.equal(autoFailoverDue(db, missionIdFor("slug:not-there"), T), false);

  // The first stop: the watchdog's steps, with the automatic decision.
  const r = recorder();
  const opened = openFailover(db, { session_id: from, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T);
  assert.ok(opened);
  const target = firstHealthy(pickTarget(db, "claude-code", ladderFor(db, m.id), T, () => null));
  setFailoverTarget(db, opened.failover_id, target, T);
  assert.equal(autoFailoverDue(db, m.id, T), true);
  const switched = await decideFailover(db, opened.failover_id, { decision: "failover", by: "auto", via: null }, r.dispatch, T);
  assert.deepEqual({ status: switched.status, to: switched.to_harness, by: switched.decided_by }, { status: "dispatched", to: "codex", by: "auto" });
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].harness, "codex");
  assert.ok(readPacket(db, m.id), "the handoff was built");
  assert.match(text(failoverNotice(switched, m.title)), /switched to Codex/);

  // A second stop an hour later asks the person instead.
  assert.equal(autoFailoverDue(db, m.id, T + HOUR), false);
  const again = openFailover(db, { session_id: from, mission_id: m.id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T + HOUR);
  assert.equal(again?.status, "prompted");
  const prompt = failoverNotice(setFailoverTarget(db, again!.failover_id, "codex", T + HOUR), m.title);
  assert.deepEqual(prompt.card?.buttons.map((b) => b.label), ["Switch to Codex", "Hold"]);
  assert.equal(r.calls.length, 1);
  // 6 hours after the automatic switch it may run again.
  assert.equal(autoFailoverDue(db, m.id, T + AUTO_FAILOVER_SPACING_MS - 1), false);
  assert.equal(autoFailoverDue(db, m.id, T + AUTO_FAILOVER_SPACING_MS), true);
  assert.equal(AUTO_FAILOVER_SPACING_MS, 6 * HOUR);
  // Turning the switch off needs nothing more.
  assert.equal(setAutoFailover(db, m.id, false, T + 7 * HOUR), true);
  assert.equal(autoFailoverDue(db, m.id, T + 7 * HOUR), false);
});

test("automatic switch: a person's switch does not use up the spacing, a failed automatic attempt does, and each mission has its own", async () => {
  const { db } = tmpDb();
  const a = stopped(db);
  setAutoFailover(db, a.m.id, true, T);
  await decideFailover(db, a.row.failover_id, { decision: "failover", by: "human_remote", via: "slack", to: "codex" }, recorder().dispatch, T);
  assert.equal(autoFailoverDue(db, a.m.id, T + MIN), true, "a person switched; the automatic one has not run");

  const b = stopped(db);
  setAutoFailover(db, b.m.id, true, T);
  await decideFailover(db, b.row.failover_id, { decision: "failover", by: "auto", via: null, to: "codex" }, recorder({ ok: false, note: "Refused (synthetic).", session_id: null }).dispatch, T);
  assert.equal(autoFailoverDue(db, b.m.id, T + MIN), false, "one automatic attempt in 6 hours, even one that failed");
  assert.equal(autoFailoverDue(db, a.m.id, T + MIN), true, "another mission is not affected");

  const c = stopped(db);
  setAutoFailover(db, c.m.id, true, T);
  await decideFailover(db, c.row.failover_id, { decision: "hold", by: "auto", via: null }, null, T);
  assert.equal(autoFailoverDue(db, c.m.id, T + MIN), true, "a hold handed nothing over");
});

// ---- the terminal command ------------------------------------------------------------------------------------------------

test("reopen: the terminal command decides the waiting row, or a copy of a switch that did not run, never one that did", async () => {
  const { db } = tmpDb();
  assert.equal(reopenFailover(db, missionIdFor("slug:not-there"), T, true), null);
  assert.equal(reopenFailover(db, "not a mission id", T, true), null);
  const a = stopped(db);
  assert.equal(reopenFailover(db, mission(db).id, T), null, "a mission where nothing stopped");
  assert.deepEqual(reopenFailover(db, a.m.id, T + MIN, true), a.row, "the waiting row itself");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE mission_id = ?", a.m.id), 1);
  // A tap on the phone failed for want of active push; the command it printed now has a row to decide.
  setFailoverTarget(db, a.row.failover_id, "codex", T);
  const failed = await decideFailover(db, a.row.failover_id, { decision: "failover", by: "human_remote", via: "slack" }, null, T + MIN);
  assert.equal(failed.status, "failed");
  const copy = reopenFailover(db, a.m.id, T + 2 * MIN, true);
  assert.ok(copy);
  assert.notEqual(copy.failover_id, failed.failover_id);
  assert.deepEqual({ ...copy, failover_id: "" }, {
    failover_id: "", mission_id: a.m.id, session_id: a.from, from_harness: "claude-code", to_harness: "codex", reason: "usage_limit", status: "prompted",
    decided_by: null, decided_via: null, note: null, created_at: T + 2 * MIN, decided_at: null,
  });
  const r = recorder();
  const done = await decideFailover(db, copy.failover_id, { decision: "failover", by: "human_cli", via: null }, r.dispatch, T + 3 * MIN);
  assert.equal(done.status, "dispatched");
  assert.equal(r.calls.length, 1);
  // The mission was handed over: the command does not hand it over again.
  assert.equal(reopenFailover(db, a.m.id, T + 4 * MIN, true), null);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE mission_id = ?", a.m.id), 2);
  // A day later an old row is not brought back.
  const b = stopped(db);
  const bHeld = await decideFailover(db, b.row.failover_id, { decision: "hold", by: "human_cli", via: null }, null, T);
  assert.ok(reopenFailover(db, b.m.id, T + 23 * HOUR, true, approveHoldChange(db, bHeld, { mission_id: b.m.id, title: b.m.title }, null, T + 23 * HOUR)));
  const c = stopped(db);
  const cHeld = await decideFailover(db, c.row.failover_id, { decision: "hold", by: "human_cli", via: null }, null, T);
  assert.equal(reopenFailover(db, c.m.id, T + 25 * HOUR, true, approveHoldChange(db, cHeld, { mission_id: c.m.id, title: c.m.title }, null, T + 25 * HOUR)), null);
});

test("an agent's shell cannot undo the person's Hold, and a switch it makes is never recorded as the person's", async () => {
  const { db } = tmpDb();
  // The person answered Hold on the phone.
  const a = stopped(db);
  setFailoverTarget(db, a.row.failover_id, "codex", T);
  const held = await decideFailover(db, a.row.failover_id, { decision: "hold", by: "human_remote", via: "slack" }, null, T + MIN);
  assert.deepEqual([held.status, held.decided_by, held.decided_via], ["held", "human_remote", "slack"]);
  // Not a person: the held row is not reopened, and nothing is written.
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, false), null);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE mission_id = ?", a.m.id), 1);
  assert.deepEqual({ ...getFailover(db, a.row.failover_id)! }, { ...held }, "the row is as the person left it");
  // A terminal alone is not a person (an agent passes that check under a pseudo-terminal): without the person's signed
  // approval the held row stays as it is, nothing is written, and the same holds for an approval of another row or
  // another target, or one that no longer verifies.
  const asPerson = { mission_id: a.m.id, title: a.m.title };
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, true), null, "the terminal check alone");
  const other = stopped(db);
  const otherHeld = await decideFailover(db, other.row.failover_id, { decision: "hold", by: "human_remote", via: "slack" }, null, T + MIN);
  const forOther = approveHoldChange(db, otherHeld, { mission_id: other.m.id, title: other.m.title }, "codex", T + 2 * MIN);
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, true, forOther), null, "an approval for another row");
  const forGemini = approveHoldChange(db, held, asPerson, "gemini-cli", T + 2 * MIN);
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, true, { ...forGemini, to: "codex" }), null, "an approval for another target");
  const unverified = approveHoldChange(db, held, asPerson, "codex", T + 2 * MIN);
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, true, { ...unverified, verifier: { covers: () => false, deviceId: () => null } }), null, "an approval the verifier refuses");
  assert.equal(reopenFailover(db, a.m.id, T + 2 * MIN, false, unverified), null, "an approval passed from an agent's shell");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE mission_id = ?", a.m.id), 1);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM human_confirmations WHERE bound_at IS NOT NULL"), 0, "no approval was spent");
  // The person may change their own answer, with their approval for this row and target, spent once.
  const change = approveHoldChange(db, held, asPerson, "codex", T + 3 * MIN);
  const request = failoverHoldRequest(held, asPerson, "codex");
  assert.equal(request.what, relaxWhat("cli_override", { command: FAILOVER_HOLD_COMMAND, target: held.failover_id, sha256: failoverHoldSha256(held, "codex") }));
  assert.match(request.statement, /^Change your Hold to a switch\? Mission: relay-refactor-\d+ \(ms_[0-9a-f]{16}\)\. Claude Code stopped and you answered Hold\. Align hands the work to Codex now, /);
  assert.notEqual(failoverHoldSha256(held, "codex"), failoverHoldSha256({ ...held, decided_by: "human_cli" }, "codex"), "bound to the Hold as the person left it");
  const again = reopenFailover(db, a.m.id, T + 3 * MIN, true, change);
  assert.equal(again?.status, "prompted");
  assert.equal(String((db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(change.proof_id) as { bound_to: string }).bound_to), failoverHoldBinding(held.failover_id));

  // A stop nobody answered yet: an agent's shell may switch (as align_delegate would), and the row says who asked.
  const b = stopped(db);
  setFailoverTarget(db, b.row.failover_id, "codex", T);
  const waiting = reopenFailover(db, b.m.id, T + MIN, false);
  assert.equal(waiting?.failover_id, b.row.failover_id);
  const r = recorder();
  const done = await decideFailover(db, b.row.failover_id, { decision: "failover", by: "agent_cli" }, r.dispatch, T + 2 * MIN);
  assert.equal(r.calls.length, 1);
  assert.deepEqual([done.status, done.decided_by, done.decided_via, done.decided_at], ["dispatched", null, null, T + 2 * MIN]);
  assert.ok(String(done.note).endsWith(` ${AGENT_SHELL_NOTE}`), String(done.note));
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE decided_by = 'human_cli'"), 0, "no row claims a person's terminal decided");
  // A switch that failed for the agent is marked the same way, and it may try again (nobody answered Hold).
  const c = stopped(db);
  setFailoverTarget(db, c.row.failover_id, "codex", T);
  const failed = await decideFailover(db, c.row.failover_id, { decision: "failover", by: "agent_cli" }, null, T + MIN);
  assert.deepEqual([failed.status, failed.decided_by], ["failed", null]);
  assert.ok(String(failed.note).endsWith(` ${AGENT_SHELL_NOTE}`), String(failed.note));
  assert.equal(reopenFailover(db, c.m.id, T + 2 * MIN, false)?.status, "prompted");
  // An agent's shell cannot answer Hold, and only a remote decision names a transport. Nothing is written for either.
  const d = stopped(db);
  await assert.rejects(decideFailover(db, d.row.failover_id, { decision: "hold", by: "agent_cli" }, null, T + MIN), (e: unknown) => e instanceof FailoverError && e.code === "invalid_decision");
  await assert.rejects(decideFailover(db, d.row.failover_id, { decision: "failover", by: "human_cli", via: "slack" }, null, T + MIN), (e: unknown) => e instanceof FailoverError && e.code === "invalid_decision");
  await assert.rejects(decideFailover(db, d.row.failover_id, { decision: "failover", by: "agent_cli", via: "slack" }, null, T + MIN), (e: unknown) => e instanceof FailoverError && e.code === "invalid_decision");
  await assert.rejects(decideFailover(db, d.row.failover_id, { decision: "failover", by: "auto", via: "slack" }, null, T + MIN), (e: unknown) => e instanceof FailoverError && e.code === "invalid_decision");
  assert.equal(getFailover(db, d.row.failover_id)!.status, "prompted");
});

// ---- the dispatch port over delegate -------------------------------------------------------------------------------------

/** WakeDeps that records every command and starts nothing. */
function mockWake() {
  const runs: { cmd: string; args: string[] }[] = [];
  const deps: WakeDeps = {
    env: {},
    run: async (cmd, args) => (runs.push({ cmd, args }), { code: 0, stdout: "", stderr: "" }),
    start: async (cmd, args) => (runs.push({ cmd, args }), { ok: true, note: "running" }),
    post: async () => ({ status: 200 }),
    now: () => T,
  };
  return { deps, runs };
}

test("dispatch port: a switch is a delegated task from the session that stopped, with the handoff in its packet", async () => {
  const { db } = tmpDb();
  const { row, m, from } = stopped(db);
  session(db, m, "cx-busy", "codex", "active");
  setFailoverTarget(db, row.failover_id, "codex", T);
  const w = mockWake();
  const out = await decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null }, failoverDispatch({ wake: w.deps, home: HOME_ARG }), T);
  assert.equal(out.status, "dispatched");
  assert.match(out.note ?? "", /The Codex session is busy; the task is delivered at the start of its next turn\./);
  const d = db.prepare("SELECT harness, from_harness, from_session_id, target_session_id, rung, state FROM dispatches WHERE mission_id = ?").all(m.id);
  assert.deepEqual(d.map((x) => ({ ...x })), [{ harness: "codex", from_harness: "claude-code", from_session_id: from, target_session_id: "cx-busy", rung: "mailbox", state: "queued" }]);
  const msg = db.prepare("SELECT to_session_id, origin, body FROM mailbox_messages").all() as { to_session_id: string; origin: string; body: string }[];
  assert.equal(msg.length, 1);
  assert.equal(msg[0].to_session_id, "cx-busy");
  assert.equal(msg[0].origin, "agent_peer");
  assert.ok(msg[0].body.includes(FAILOVER_TASK));
  assert.ok(msg[0].body.includes(`Mission: ${m.title}`));
  assert.match(msg[0].body, /Handoff:/, "the mission's handoff travels with the task");
  assert.equal(w.runs.length, 0, "a busy session is not pushed");
  assertNoShimRun();
});

test("dispatch port: no live session of the other harness leaves the task waiting, and a refusal comes back as a sentence", async () => {
  const { db } = tmpDb();
  const port = failoverDispatch({ wake: null, home: HOME_ARG, spawn: null });
  const { row, m, from } = stopped(db);
  const waiting = await decideFailover(db, row.failover_id, { decision: "failover", by: "human_cli", via: null, to: "codex" }, port, T);
  assert.equal(waiting.status, "dispatched");
  assert.match(waiting.note ?? "", /No live Codex session on this mission\. The task is delivered when one starts\./);
  assert.deepEqual(db.prepare("SELECT rung, state, target_session_id FROM dispatches WHERE mission_id = ?").all(m.id).map((x) => ({ ...x })), [{ rung: "deferred", state: "spawn_deferred", target_session_id: null }]);
  assert.ok(readPacket(db, m.id), "the handoff is stored for the session that will take the task");
  // The port itself: what it returns, and that it never throws.
  const ok = await port(db, { mission_id: m.id, harness: "codex", task: FAILOVER_TASK, from_harness: "claude-code", from_session_id: from }, T + MIN);
  assert.deepEqual({ ok: ok.ok, session_id: ok.session_id }, { ok: true, session_id: null });
  const gone = await port(db, { mission_id: missionIdFor("slug:not-there"), harness: "codex", task: FAILOVER_TASK, from_harness: "claude-code" }, T);
  assert.equal(gone.ok, false);
  assert.equal(gone.session_id, null);
  assert.match(gone.note, /^No mission .* is known to Align\.$/);
  const odd = await port(db, { mission_id: m.id, harness: "not-a-harness", task: FAILOVER_TASK, from_harness: "claude-code" }, T);
  assert.equal(odd.ok, false);
  assert.ok(odd.note.endsWith(".") && odd.note.length <= 401);
  const broken = await port(null as never, { mission_id: m.id, harness: "codex", task: FAILOVER_TASK, from_harness: "claude-code" }, T);
  assert.deepEqual(broken, { ok: false, note: FAILOVER_DISPATCH_ERROR_TEXT, session_id: null });
  assertNoShimRun();
});

// ---- from the detector to the prompt -------------------------------------------------------------------------------------

/** A ProviderError row as the tailer stores it, and a StopFailure row as the Claude Code hook stores it. */
function perr(db: Db, session_id: string, at: number, error: string, ref: string, resets_at: number | null = null, harness = "claude-code"): void {
  ingestEvent(db, { ts: at, session_id, harness, capture_tier: "watcher", call_id: `perr:${ref}`, kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error, args: resets_at == null ? null : { resets_at } }, at);
}
function stopFailure(db: Db, session_id: string, at: number, error: string): void {
  ingestEvent(db, { ts: at, session_id, harness: "claude-code", kind: "control", tool_name: "StopFailure", target: "turn", status: "error", error }, at);
}
function liveSession(db: Db): string {
  ingestEvent(db, { ts: T - 30 * MIN, session_id: "ses_synthetic_q", harness: "claude-code", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, T - 30 * MIN);
  return "ses_synthetic_q";
}
const SEV = { high: 0, medium: 1, low: 2 } as const;
/** The attention list as it was built before the quota item existed. */
function attentionBefore(db: Db, now: number): Attention[] {
  const win = resolveWindow("24h", now);
  const cfg = detectorConfig();
  const items = [
    ...waitingForInput(db, undefined, cfg), ...guardrailViolations(db, win, undefined, cfg), ...spinLoops(db, win, undefined, cfg), ...fileCollisions(db, win, undefined, cfg),
    ...steeringDrift(db, win, undefined, cfg), ...stalledSessions(db, now, undefined, cfg), ...spendSpikes(db, win, undefined, cfg), ...promoteToAsset(db, now, cfg, undefined),
  ];
  return items.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (b.ts ?? "").localeCompare(a.ts ?? ""));
}

test("detector to prompt: one usage-limit failure gives one item, one row and one card; a sign-in error gives nothing", () => {
  const { db } = tmpDb();
  const s = liveSession(db);
  const resets = T + 4 * HOUR;
  // Sign-in failures never count, however many.
  for (let i = 0; i < 4; i++) perr(db, s, T - 2 * MIN + i * 31_000, "authentication_failed 401 transient", `u-auth-${i}`);
  assert.equal(quotaOrOverload(db, s, T), null, "authentication_failed gives no item");
  assert.deepEqual(quotaOrOverloadItems(db, T, undefined, detectorConfig()), []);
  // One usage-limit failure makes the item (D44). Its hook row and its transcript row, 5 s apart, count once.
  stopFailure(db, s, T - 3 * MIN, "rate_limit");
  assert.equal(quotaOrOverload(db, s, T), null, "the hook row alone reads as one overload, which is not enough");
  perr(db, s, T - 3 * MIN + 5_000, "rate_limit 429 quota", "u-1", resets);
  const item = quotaOrOverload(db, s, T);
  assert.ok(item);
  assert.deepEqual(item.detail, { harness: "claude-code", reason: "usage_limit", resets_at: new Date(resets).toISOString(), failures: 1 });
  const all = allAttention(db, resolveWindow("24h", T), undefined, T);
  assert.deepEqual(all.filter((a) => a.type === "quota_or_overload"), [item], "allAttention carries it");
  assert.match(JSON.stringify(brief(db, { window: "24h" }, T)), /quota_or_overload/);

  // The watchdog's steps from the item to the prompt.
  const m = mission(db);
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = ?").run(m.id, s);
  const missionId = m.id;
  const detail = resetText(item.detail.resets_at as string, T);
  assert.match(detail, /^Resets at \d{2}:\d{2}( on [A-Z][a-z]{2} \d{1,2})?\.$/);
  const row = openFailover(db, { session_id: s, mission_id: missionId, from_harness: String(item.detail.harness), reason: item.detail.reason as "usage_limit", detail }, T);
  assert.ok(row);
  const prompt = failoverNotice(setFailoverTarget(db, row.failover_id, firstHealthy(pickTarget(db, row.from_harness, ladderFor(db, missionId), T, () => null)), T), m.title);
  assert.equal(prompt.title, "Claude Code reached its usage limit");
  assert.ok(prompt.body.startsWith(`Mission: ${m.title}. ${detail} Codex is available.`));
  assert.deepEqual(prompt.card?.buttons, [{ id: "failover", label: "Switch to Codex" }, { id: "deny", label: "Hold" }]);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM failovers WHERE status = 'prompted'"), 1);
  assert.equal(enqueueNotification(db, prompt, T).queued.length, 3);
  // The next pass finds the stop already recorded.
  assert.equal(openFailover(db, { session_id: s, mission_id: missionId, from_harness: "claude-code", reason: "usage_limit", detail }, T + MIN), null);
});

test("a ledger with no counted provider error has the attention list and the brief it had before", () => {
  const { db } = tmpDb();
  const s = liveSession(db);
  // Ordinary activity: edits, a failing command repeated, a second session in the same file.
  for (let i = 0; i < 6; i++) ingestEvent(db, { ts: T - 20 * MIN + i * MIN, session_id: s, harness: "claude-code", kind: "shell", target: "npm test", status: "error", exit_code: 1, error: "1 failing (synthetic)", cwd: "/synthetic/relay-refactor" }, T - 20 * MIN + i * MIN);
  ingestEvent(db, { ts: T - 5 * MIN, session_id: s, harness: "claude-code", kind: "file_edit", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, T - 5 * MIN);
  ingestEvent(db, { ts: T - 4 * MIN, session_id: "ses_synthetic_r", harness: "codex", kind: "file_edit", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, T - 4 * MIN);
  const win = resolveWindow("24h", T);
  assert.deepEqual(quotaOrOverloadItems(db, T, undefined, detectorConfig()), []);
  assert.equal(JSON.stringify(allAttention(db, win, undefined, T)), JSON.stringify(attentionBefore(db, T)), "byte for byte the list the other detectors give");
  const plain = JSON.stringify(brief(db, { window: "24h" }, T));
  assert.ok(!plain.includes("quota_or_overload"));
  // Provider errors that never count (a sign-in failure, one overload) add no item either.
  perr(db, s, T - 3 * MIN, "authentication_failed 401 transient", "u-auth-1");
  perr(db, s, T - 2 * MIN, "authentication_failed 401 transient", "u-auth-2");
  perr(db, s, T - MIN, "overloaded 529 transient", "u-over-1");
  assert.deepEqual(quotaOrOverloadItems(db, T, undefined, detectorConfig()), []);
  assert.equal(JSON.stringify(allAttention(db, win, undefined, T)), JSON.stringify(attentionBefore(db, T)));
  assert.ok(!JSON.stringify(brief(db, { window: "24h" }, T)).includes("quota_or_overload"));
});

test("align brief says a usage limit and a failing provider in plain words, never as raw fields", () => {
  const { db } = tmpDb();
  const m = mission(db);
  const limited = session(db, m, "cc-brief-limit", "claude-code");
  const failing = session(db, m, "cx-brief-over", "codex");
  const resets = T + 2 * HOUR;
  perr(db, limited, T - 3 * MIN, "rate_limit 429 quota", "u-brief-1", resets);
  perr(db, failing, T - 4 * MIN, "overloaded 529 transient", "u-brief-2", null, "codex");
  perr(db, failing, T - 2 * MIN, "api_error 502 transient", "u-brief-3", null, "codex");
  perr(db, failing, T - MIN, "overloaded 529 transient", "u-brief-4", null, "codex");
  const text = renderBrief(brief(db, { window: "24h" }, T));
  const lines = text.split("\n").filter((l) => l.includes("quota_or_overload"));
  assert.equal(lines.length, 2);
  const clock = new Date(resets).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = new Date(resets).toDateString() === new Date(T).toDateString() ? "" : ` on ${new Date(resets).toLocaleDateString([], { month: "short", day: "numeric" })}`;
  assert.ok(lines.some((l) => l.startsWith("  HIGH  quota_or_overload") && l.endsWith(`Claude Code reached its usage limit, resets at ${clock}${day}`)), lines.join(" | "));
  assert.ok(lines.some((l) => l.startsWith("  HIGH  quota_or_overload") && l.endsWith("Codex keeps failing with provider errors (3 in the last 10m)")), lines.join(" | "));
  for (const l of lines) {
    assert.ok(!/[{}"]|resets_at|failures|usage_limit|\d{4}-\d{2}-\d{2}T/.test(l), `no field names, braces or UTC stamps: ${l}`);
    assert.ok(noDashes(l));
  }
  // A reset time that has passed, or none in the log, is left out; so is a harness name Align does not know.
  const past = { type: "quota_or_overload", severity: "high", session_id: "ses_synthetic_p", detail: { harness: "claude-code", reason: "usage_limit", resets_at: new Date(T - MIN).toISOString(), failures: 1 } };
  const none = { ...past, detail: { ...past.detail, resets_at: null } };
  const odd = { ...past, detail: { harness: null, reason: "overload", resets_at: null, failures: 2 } };
  const shown = renderBrief({ window: { label: "24h", from: new Date(T - 24 * HOUR).toISOString(), to: new Date(T).toISOString() }, generated_at: new Date(T).toISOString(), attention: [past, none, odd] });
  assert.deepEqual(shown.split("\n").slice(3).map((l) => l.replace(/^.*ses_synthetic_p\s+/, "")), [
    "Claude Code reached its usage limit", "Claude Code reached its usage limit", "The coding app keeps failing with provider errors (2 in the last 10m)",
  ]);
});

// ---- module rules --------------------------------------------------------------------------------------------------------

test("engine/failover.ts starts no program and is the only writer of the failovers table", () => {
  const src = (rel: string): string => fs.readFileSync(fileURLToPath(new URL(`../../src/supervision/${rel}`, import.meta.url)), "utf8");
  const failover = src("engine/failover.ts");
  const banned = ["child", "process"].join("_");
  assert.ok(!failover.includes(banned), "no subprocess module in engine/failover.ts");
  assert.ok(!/\bexecFile\b|\bspawn\(|\bfetch\(/.test(failover));
  assert.ok(noDashes(failover));
  // Other engine and platform modules of this chunk only read the table or never touch it.
  const writes = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+failovers\b/i;
  assert.ok(writes.test(failover));
  for (const rel of ["engine/dispatch.ts", "engine/detectors.ts", "engine/notify.ts", "engine/ingest.ts", "platform/gh.ts", "platform/gcloud.ts", "workers/tailer.ts"]) {
    assert.ok(!writes.test(src(rel)), `${rel} must not write failovers`);
    assert.ok(!/SET\s+auto_failover\b/i.test(src(rel)), `${rel} must not set auto_failover`);
  }
  assert.ok(/SET auto_failover = \?/.test(failover));
});
