// Mission Control's state contract (ui/state.ts, PLAN PR 6 task 5): the UiStateV1 that align top and the /ui popover
// render, built from a temporary ledger seeded with raw rows. Every mission, session, person, address, path and payload
// in this file is SYNTHETIC (relay-refactor style titles, /synthetic/... folders, example.test addresses, the
// /Users/sampleuser home).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpDir } from "./helpers.ts";
import { fakeVerifier } from "./mc-support/fixtures.ts";
import {
  MC_T0, missionIdFor, seedEscalation, seedEvent, seedMission, seedNotification, seedPausedSession, seedPendingSend, seedReceipt, seedResourcesSnapshot,
  seedSession, seedSpan, seedSpend, uiInput,
} from "./mc-support/ui-fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { PENDING_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { MAX_REPLY as UI_CLIENT_MAX_REPLY } from "../../src/supervision/ui/client.ts";
import { denyAction } from "../../src/supervision/engine/actions.ts";
import { BREAKER_COOLDOWN_MS, breakerKey } from "../../src/supervision/engine/breakers.ts";
import { pauseMission, resumeMission, UI_PAUSE_REASON } from "../../src/supervision/engine/fleet.ts";
import { markIdle } from "../../src/supervision/engine/ingest.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { dismissAlert, dismissQuestion } from "../../src/supervision/engine/needs-you.ts";
import { badgeCounts, enqueueNotification } from "../../src/supervision/engine/notify.ts";
import { credentialsFile } from "../../src/api.ts";
import { pluginHooksFile } from "../../src/install.ts";
import { resolvePaths } from "../../src/paths.ts";
import { layout, localId } from "../../src/shared/layout.ts";
import { activityFor } from "../../src/supervision/engine/status.ts";
import { DAY, HOUR, MIN } from "../../src/supervision/time.ts";
import { workspaceReader } from "../../src/supervision/ui/workspace.ts";
import {
  buildUiState, cachedUiState, capUiState, GUARDRAILS_OFF_WARNING, localDayStart, pausedByLabel, readOnlyState, UI_ASK_MAX, UI_MISSIONS_MAX,
  UI_NEEDS_CALL_FIRST, UI_NEEDS_CALL_MAX, UI_PAUSED_SHOWN_MAX, UI_SEND_TEXT_SHORT, UI_STATE_CACHE_MS, UI_STATE_MAX_BYTES, UI_TITLE_MAX, uiStateBytes, type UiStateCacheSlot, type UiStateInput,
} from "../../src/supervision/ui/state.ts";

const NOW = MC_T0 + 60 * MIN;
const HOME = "/Users/sampleuser";
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

function input(over: Partial<UiStateInput> = {}): UiStateInput {
  return uiInput({ now: NOW, dayStart: localDayStart(NOW), verifier: fakeVerifier(), ...over });
}

function fresh(): Db {
  return tmpDb().db;
}

test("an empty ledger gives a valid, empty state", () => {
  const db = fresh();
  const s = buildUiState(db, input());
  assert.equal(s.v, 1);
  assert.equal(s.generated_at, NOW);
  assert.equal(s.offline, false);
  assert.deepEqual(s.host, { platform: "darwin", confirm: "terminal", version: "0.0.0-synthetic", service: { guardrails: true, steering: true, wake: true } });
  assert.deepEqual(s.warnings, []);
  assert.deepEqual(s.badge, { needs_call: 0, high: 0 });
  assert.deepEqual(s.fleet, { on_a_call: false, since: null, paused_by_call: 0 });
  assert.deepEqual(s.needs_call, []);
  assert.equal(s.more_needs_call, 0);
  assert.deepEqual(s.missions, []);
  assert.equal(s.more_missions, 0);
  assert.deepEqual(s.receipts, []);
  assert.equal(s.resources, null);
  assert.ok(uiStateBytes(s) < 2_000);
});

test("the platform is one of darwin, linux, win32, and the default verifier reads the ledger's own home", () => {
  const db = fresh();
  assert.equal(buildUiState(db, input({ platform: "freebsd" })).host.platform, "linux");
  assert.equal(buildUiState(db, input({ platform: "win32", confirm: "none" })).host.platform, "win32");
  // No verifier given: engine/modes.ts dbProofVerifier of the temporary home (nothing is set up there, nothing verifies).
  const s = buildUiState(db, { ...input(), verifier: undefined });
  assert.equal(s.missions.length, 0);
});

test("missions: open ones only, done and archived left out; one that made no progress lately comes before the rest", () => {
  const db = fresh();
  seedMission(db, { title: "relay-older", updated_at: NOW - 2 * HOUR });
  seedMission(db, { title: "relay-newer", updated_at: NOW - HOUR });
  seedMission(db, { title: "relay-stalled", status: "stalled", updated_at: NOW - 3 * HOUR });
  seedMission(db, { title: "relay-done", status: "done", updated_at: NOW });
  seedMission(db, { title: "relay-archived", status: "archived", updated_at: NOW });
  const s = buildUiState(db, input());
  assert.deepEqual(s.missions.map((m) => m.title), ["relay-stalled", "relay-newer", "relay-older"]);
  assert.equal(s.missions[0].status, "stalled");
  assert.ok(s.missions[0].attention.includes("No progress lately"));
  assert.equal(s.more_missions, 0);
});

test("missions: of more than fit, the ones that wait for the person come first, then failing and looping ones, then newest activity", () => {
  const db = fresh();
  const mission = (title: string, at: number) => {
    const id = missionIdFor(title);
    seedMission(db, { mission_id: id, title, repo_root: `/synthetic/${title}`, updated_at: at });
    seedSession(db, { session_id: `ses_${title}`, mission_id: id, repo_root: `/synthetic/${title}`, workstream_id: `${title}@main`, last_active_at: at });
    return { id, at: { session_id: `ses_${title}`, workstream_id: `${title}@main`, repo_root: `/synthetic/${title}` } };
  };
  // 20 missions with newer work than any that needs the person: before, only the 12 newest were ever listed.
  for (let i = 0; i < 20; i++) mission(`busy-${String(i).padStart(2, "0")}`, NOW - i * MIN);
  const asks = mission("asks", NOW - 5 * HOUR);
  seedEscalation(db, { ...{ session_id: asks.at.session_id }, created_at: NOW - 5 * HOUR });
  const holds = mission("holds", NOW - 6 * HOUR);
  seedPendingSend(db, { session_id: holds.at.session_id, mission_id: holds.id, ts: NOW - 6 * HOUR });
  const failing = mission("failing", NOW - 7 * HOUR);
  seedEvent(db, { ...failing.at, ts: NOW - 8 * HOUR });
  seedEvent(db, { ...failing.at, ts: NOW - 7 * HOUR, status: "error", exit_code: 1 });
  const fixed = mission("fixed", NOW - 7 * HOUR);
  seedEvent(db, { ...fixed.at, ts: NOW - 8 * HOUR, status: "error", exit_code: 1 });
  seedEvent(db, { ...fixed.at, ts: NOW - 7 * HOUR });
  const looping = mission("looping", NOW - 4 * HOUR);
  seedSpan(db, { ...looping.at, started_at: NOW - 20 * MIN, ended_at: NOW - 5 * MIN, is_waste: 1, is_open: 1, waste_reason: "4 consecutive failures of \"npm test\"" });
  const s = buildUiState(db, input());
  assert.deepEqual(s.missions.slice(0, 6).map((m) => m.title), ["asks", "holds", "looping", "failing", "busy-00", "busy-01"]);
  assert.equal(s.missions.length, UI_MISSIONS_MAX);
  assert.equal(s.more_missions, 25 - UI_MISSIONS_MAX);
});

test("needs your call: questions first, then live held sends, then high notices; expired and answered ones left out", () => {
  const db = fresh();
  const m = seedMission(db, { title: "relay-refactor" });
  const live = seedPendingSend(db, { ts: NOW - 10 * MIN, mission_id: m.mission_id, blocked_reason: "Held by a boundary: require_approval_external_send" });
  seedPendingSend(db, { ts: NOW - PENDING_TTL_MS - MIN });
  seedPendingSend(db, { ts: NOW - 50 * MIN, status: "denied", recipient_or_target: "other@example.test" });
  seedSession(db, { session_id: "ses_q_1", mission_id: m.mission_id });
  const q = seedEscalation(db, { session_id: "ses_q_1", created_at: NOW - 20 * MIN });
  seedEscalation(db, { status: "answered", created_at: NOW - MIN });
  const alert = seedNotification(db, { created_at: NOW - 30 * MIN, title: "Cloud VM relay-a is still running" });
  seedNotification(db, { created_at: NOW - 2 * MIN, severity: "low", title: "low notice" });
  seedNotification(db, { created_at: NOW - 2 * MIN, acked_at: NOW - MIN, title: "acknowledged notice" });
  seedNotification(db, { created_at: NOW - 3 * MIN, action_id: live.action_id, source_type: "boundary_approval", title: "Approval needed" });
  seedNotification(db, { created_at: NOW - 2 * DAY, title: "old notice" });

  const s = buildUiState(db, input());
  assert.deepEqual(s.needs_call.map((n) => [n.kind, n.id]), [
    ["question", q.escalation_id],
    ["send_approval", live.action_id],
    ["alert", alert.notif_id],
  ]);
  const send = s.needs_call[1];
  assert.equal(send.mission_id, m.mission_id);
  assert.equal(send.mission_title, "relay-refactor");
  assert.equal(send.title, "Approval needed: Email send");
  assert.equal(send.detail, "To: person@example.test. Subject: Weekly status (synthetic)");
  assert.equal(send.boundary, "a boundary: require approval external send", "the words after Held by, which the row's reason starts with");
  assert.equal(send.at, NOW - 10 * MIN);
  assert.equal(send.expires_at, NOW - 10 * MIN + PENDING_TTL_MS);
  assert.deepEqual(send.actions.map((a) => [a.id, a.relaxing, a.command]), [
    ["approve", true, `align approve-action ${live.action_id}`],
    ["deny", false, `align deny-action ${live.action_id}`],
  ]);
  const question = s.needs_call[0];
  assert.equal(question.title, "A question from Claude Code");
  assert.equal(question.detail, "Which retry budget should the relay use? (synthetic)");
  assert.equal(question.mission_title, "relay-refactor");
  assert.deepEqual(question.actions.map((a) => a.id), ["handoff"], "an open question stays until it is answered");
  assert.equal(s.needs_call[2].title, "Cloud VM relay-a is still running");
  assert.deepEqual(s.needs_call[2].actions.map((a) => [a.id, a.label]), [["dismiss", "Dismiss"]]);
  // The badge counts this same list: what waits for an answer or an approval, and the alert rows.
  assert.deepEqual(s.badge, { needs_call: 2, high: 1 });
  assert.deepEqual(badgeCounts(db, NOW), s.badge, "status.json says what the page and align top list");
});

/** A loop alert as engine/breakers.ts queues it: high, on every channel, keyed by the session and the file. */
function loopAlert(db: Db, session_id: string, file: string, at: number): string {
  const title = `Claude Code session is stuck on ${file}`;
  const r = enqueueNotification(db, {
    dedupe_key: breakerKey({ kind: "thrash", level: "alert", session_id, key: file }), source_type: "circuit_breaker", severity: "high", title, body: "Synthetic body.", cooldown_ms: BREAKER_COOLDOWN_MS,
  }, at);
  assert.equal(r.suppressed, false);
  return r.queued[0];
}

test("needs your call: a question and a permission prompt stay on top however many alerts and held sends come after them, and one session has one alert row", () => {
  const db = fresh();
  for (const id of ["ses_ask", "ses_perm", "ses_loop_a", "ses_loop_b"]) seedSession(db, { session_id: id, last_active_at: NOW - MIN });
  const ask = seedEscalation(db, { session_id: "ses_ask", kind: "decision_fork", question_text: "Give back the shipping cost too? (synthetic)", created_at: NOW - 55 * MIN });
  const perm = seedEscalation(db, { session_id: "ses_perm", kind: "permission_block", question_text: "Claude needs your permission to use Bash", created_at: NOW - 55 * MIN + 1 });
  // Two calls are open there; the prompt names the tool, so only the command can be what waits.
  for (const [k, tool, target] of [["1", "Bash", "terraform apply tf.plan"], ["2", "Read", "/synthetic/relay/README.md"]] as const) {
    const event_id = seedEvent(db, { session_id: "ses_perm", ts: NOW - 56 * MIN, status: "started", tool_name: tool, target });
    db.prepare("INSERT INTO open_calls (session_id, call_id, event_id, ts) VALUES ('ses_perm', ?, ?, ?)").run(k, event_id, NOW - 56 * MIN);
  }
  for (let i = 0; i < 9; i++) seedPendingSend(db, { ts: NOW - 40 * MIN + i * MIN, subject_or_summary: `Status ${i} (synthetic)` });
  loopAlert(db, "ses_loop_a", "/synthetic/relay/a.ts", NOW - 30 * MIN);
  loopAlert(db, "ses_loop_a", "/synthetic/relay/b.ts", NOW - 20 * MIN);
  const newest = loopAlert(db, "ses_loop_a", "/synthetic/relay/c.ts", NOW - 10 * MIN);
  const other = loopAlert(db, "ses_loop_b", "/synthetic/relay/a.ts", NOW - 15 * MIN);

  const s = buildUiState(db, input());
  assert.deepEqual(s.needs_call.slice(0, 2).map((n) => [n.id, n.detail]), [
    [perm.escalation_id, "It waits to run terraform apply tf.plan"],
    [ask.escalation_id, "Give back the shipping cost too? (synthetic)"],
  ]);
  assert.deepEqual(s.needs_call.map((n) => n.kind), ["question", "question", ...Array(9).fill("send_approval"), "alert", "alert"]);
  assert.deepEqual(s.needs_call.slice(-2).map((n) => [n.id, n.folded ?? 0]), [[newest, 2], [other, 0]]);
  assert.deepEqual(s.badge, { needs_call: 11, high: 2 });
});

test("needs your call: a session's alerts go when it passes a check after them or is over, and one the person dismisses goes too", () => {
  const db = fresh();
  for (const id of ["ses_passed", "ses_before", "ses_failed", "ses_dismissed"]) seedSession(db, { session_id: id, last_active_at: NOW - MIN });
  // No coding app reports the end of a session: its turn ended and nothing happened for an hour.
  seedSession(db, { session_id: "ses_ended", status: "idle", last_active_at: NOW - 61 * MIN });
  seedSession(db, { session_id: "ses_idle", status: "idle", last_active_at: NOW - 50 * MIN });
  loopAlert(db, "ses_passed", "/synthetic/relay/a.ts", NOW - 30 * MIN);
  seedEvent(db, { session_id: "ses_passed", ts: NOW - 20 * MIN });
  const before = loopAlert(db, "ses_before", "/synthetic/relay/b.ts", NOW - 29 * MIN);
  seedEvent(db, { session_id: "ses_before", ts: NOW - 40 * MIN });
  const failed = loopAlert(db, "ses_failed", "/synthetic/relay/c.ts", NOW - 28 * MIN);
  seedEvent(db, { session_id: "ses_failed", ts: NOW - 20 * MIN, status: "error", exit_code: 1 });
  loopAlert(db, "ses_ended", "/synthetic/relay/d.ts", NOW - 62 * MIN);
  const idle = loopAlert(db, "ses_idle", "/synthetic/relay/d.ts", NOW - 51 * MIN);
  loopAlert(db, "ses_dismissed", "/synthetic/relay/e.ts", NOW - 26 * MIN);
  const shown = loopAlert(db, "ses_dismissed", "/synthetic/relay/f.ts", NOW - 25 * MIN);
  const ids = () => buildUiState(db, input()).needs_call.map((n) => n.id);
  assert.deepEqual(ids(), [shown, failed, before, idle]);

  assert.equal(dismissAlert(db, shown, NOW), 2, "the row stood for two alerts of that session");
  assert.deepEqual(ids(), [failed, before, idle]);
  assert.equal(dismissAlert(db, shown, NOW), 0, "already gone");
  assert.equal(dismissAlert(db, "nt_0000000000000000", NOW), 0);
  // An alert that comes after the person dismissed the session's row is shown again.
  const later = loopAlert(db, "ses_dismissed", "/synthetic/relay/g.ts", NOW - MIN);
  assert.deepEqual(ids(), [later, failed, before, idle]);
  assert.deepEqual(badgeCounts(db, NOW), { needs_call: 0, high: 4 });
  // A formatter's pass answers no alert.
  seedEvent(db, { session_id: "ses_failed", ts: NOW - 2 * MIN, target: "npx prettier --check .", cmd_prefix: "npx prettier" });
  assert.deepEqual(ids(), [later, failed, before, idle]);
  seedEvent(db, { session_id: "ses_failed", ts: NOW - MIN });
  assert.deepEqual(ids(), [later, before, idle]);
});

test("needs your call: a question left for more than 72 hours comes last and is not counted; only that one can be dismissed", () => {
  const db = fresh();
  seedSession(db, { session_id: "ses_gone", last_active_at: NOW - 4 * DAY });
  seedSession(db, { session_id: "ses_now", last_active_at: NOW - MIN });
  const old = seedEscalation(db, { session_id: "ses_gone", created_at: NOW - 4 * DAY });
  const now = seedEscalation(db, { session_id: "ses_now", created_at: NOW - HOUR });
  const alert = seedNotification(db, { created_at: NOW - 30 * MIN });
  const s = buildUiState(db, input());
  assert.deepEqual(s.needs_call.map((n) => [n.id, n.quiet ?? false, n.actions.map((a) => a.id)]), [[now.escalation_id, false, []], [alert.notif_id, false, ["dismiss"]], [old.escalation_id, true, ["dismiss"]]]);
  assert.deepEqual(s.badge, { needs_call: 1, high: 1 });
  assert.equal(dismissQuestion(db, String(now.escalation_id), NOW), false, "an open question stays until it is answered");
  assert.equal(dismissQuestion(db, String(old.escalation_id), NOW), true);
  assert.deepEqual(buildUiState(db, input()).needs_call.map((n) => n.id), [now.escalation_id, alert.notif_id]);
});

test("needs your call: a session that asks in plain text and a stop at a usage limit are questions too", () => {
  const db = fresh();
  const m = seedMission(db, { title: "relay-refactor" });
  seedSession(db, { session_id: "ses_plain", mission_id: m.mission_id });
  seedSession(db, { session_id: "ses_limit", mission_id: m.mission_id });
  db.prepare("INSERT INTO agent_blocked (session_id, workstream_id, ask, ask_kind, first_seen_at, seen_at) VALUES ('ses_plain', 'relay@main', 'Tell me which region to deploy to. (synthetic)', 'needs_input', ?, ?)").run(NOW - 9 * MIN, NOW - MIN);
  db.prepare("INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, to_harness, reason, status, note, created_at) VALUES ('fo_00000000000000aa', ?, 'ses_limit', 'claude-code', 'codex', 'usage_limit', 'prompted', 'Resets at 23:30.', ?)").run(m.mission_id, NOW - 5 * MIN);
  // Its notice says the same thing: one row, not two.
  enqueueNotification(db, { dedupe_key: "fo:fo_00000000000000aa", source_type: "failover", severity: "high", title: "Claude Code reached its usage limit", body: "Synthetic body.", mission_id: String(m.mission_id), action_id: "fo_00000000000000aa" }, NOW - 5 * MIN);
  const s = buildUiState(db, input());
  assert.deepEqual(s.needs_call.map((n) => [n.kind, n.title, n.detail]), [
    ["question", "Claude Code reached its usage limit", "Resets at 23:30. Codex is available."],
    ["question", "A question from Claude Code", "Tell me which region to deploy to. (synthetic)"],
  ]);
  assert.deepEqual(s.needs_call[0].actions[0], { id: "failover", label: "Choose where it goes on", relaxing: false, command: `align mission failover ${m.mission_id}` });
  assert.deepEqual(s.badge, { needs_call: 2, high: 0 });
});

test("needs your call: rows past the most one state carries are counted, and questions are never the ones left out", () => {
  const db = fresh();
  for (let i = 0; i < 50; i++) seedNotification(db, { created_at: NOW - i * MIN });
  for (let i = 0; i < 5; i++) seedEscalation(db, { created_at: NOW - 10 * HOUR - i * MIN });
  const s = buildUiState(db, input());
  assert.equal(s.needs_call.length, UI_NEEDS_CALL_MAX);
  assert.equal(s.more_needs_call, 55 - UI_NEEDS_CALL_MAX);
  assert.deepEqual(s.needs_call.slice(0, 6).map((n) => n.kind), [...Array(5).fill("question"), "alert"]);
  assert.deepEqual(s.badge, { needs_call: 5, high: 50 });
});

test("receipts: sent, drafted and failed since local midnight, newest first; earlier ones and holds left out", () => {
  const db = fresh();
  const dayStart = localDayStart(NOW);
  const m = seedMission(db, { title: "relay-refactor" });
  const today = seedReceipt(db, { ts: NOW, mission_id: m.mission_id });
  const drafted = seedReceipt(db, { ts: dayStart, status: "drafted", channel: "slack", operation: "draft_message", recipient_or_target: "#synthetic-channel", receipt_url: null });
  seedReceipt(db, { ts: dayStart - MIN });
  seedReceipt(db, { ts: NOW, status: "pending_approval", receipt_url: null });
  const failed = seedReceipt(db, { ts: dayStart + 1, status: "failed", receipt_url: "file:///Users/sampleuser/x" });
  const s = buildUiState(db, input({ dayStart }));
  assert.deepEqual(s.receipts.map((r) => r.id), [today.action_id, failed.action_id, drafted.action_id]);
  const r = s.receipts[0];
  assert.deepEqual(r, {
    id: today.action_id, at: NOW, channel: "email", label: "Email send", status: "sent", target: "p***@example.test",
    url: String(today.receipt_url), mission_title: "relay-refactor",
  });
  assert.equal(s.receipts.find((x) => x.id === failed.action_id)!.url, null, "only an https receipt is a link");
  assert.equal(s.receipts.find((x) => x.id === drafted.action_id)!.label, "Slack draft message");
});

test("receipts are dated by their result: a send held yesterday and sent today is today's, at the send time; one sent yesterday is not", () => {
  const db = fresh();
  const dayStart = localDayStart(NOW);
  // recordActionResult keeps the hold's ts on the row its approved retry settles, and moves updated_at to the result.
  const heldThenSent = seedReceipt(db, { ts: dayStart - 20 * HOUR, updated_at: NOW - MIN });
  seedReceipt(db, { ts: dayStart - 20 * HOUR, updated_at: dayStart - MIN });
  // Ten later rows by ts that were sent earlier than the held one: the list is newest result first, so they do not push it out.
  for (let i = 0; i < 10; i++) seedReceipt(db, { ts: dayStart + i, updated_at: dayStart + i });
  const s = buildUiState(db, input({ dayStart }));
  assert.equal(s.receipts.length, 10);
  assert.equal(s.receipts[0].id, heldThenSent.action_id);
  assert.equal(s.receipts[0].at, NOW - MIN, "the time it was sent, not the hold time");
});

test("strings are cleaned: no control or bidi characters, the home written as ~, titles and details clipped", () => {
  const db = fresh();
  const title = `fix \x1b[31mred\x1b[0m \u202e relay in ${HOME}/x`;
  const m = seedMission(db, { title, repo_root: `${HOME}/code/relay`, git_branch: "feat\x07/bell" });
  seedSession(db, { session_id: "ses_clean_1", mission_id: m.mission_id });
  seedEscalation(db, { session_id: "ses_clean_1", question_text: `Use \x1b]52;c;cGF5bG9hZA==\x07 the file at ${HOME}/notes/a.md? ${"long ".repeat(200)}` });
  // The advice of an alert comes last: it is not cut to one line.
  const advice = `${"What happened, in some words. ".repeat(12)}If you did not do this, run align mode status.`;
  seedNotification(db, { title: `Watch \u2066fired\u2069 ${"x".repeat(200)}`, body: `body \u200b${HOME}/y ${advice}` });
  const s = buildUiState(db, input({ home: HOME }));
  const json = JSON.stringify(s);
  assert.doesNotMatch(json.replace(/\\n/g, ""), /\\u00(?:0[0-8bcef]|1[0-9a-f]|7f)/i, "no escaped control characters in the JSON");
  const strings: string[] = [];
  JSON.parse(json, (_k, v) => (typeof v === "string" && strings.push(v), v));
  for (const t of strings) assert.doesNotMatch(t, CONTROL, `control or bidi character in ${JSON.stringify(t)}`);
  assert.equal(json.includes(HOME), false, "the home path never appears");
  const mission = s.missions[0];
  assert.equal(mission.title, "fix red relay in ~/x");
  assert.equal(mission.repo, "~/code/relay");
  assert.equal(mission.branch, "feat/bell");
  const q = s.needs_call.find((n) => n.kind === "question")!;
  assert.ok(q.detail!.startsWith("Use the file at ~/notes/a.md?"), q.detail!);
  assert.ok(q.detail!.length > UI_ASK_MAX - 20 && q.detail!.length <= UI_ASK_MAX && q.detail!.endsWith("..."));
  const a = s.needs_call.find((n) => n.kind === "alert")!;
  assert.ok(a.title.length <= UI_TITLE_MAX && a.title.startsWith("Watch fired"));
  assert.equal(a.detail, `body ~/y ${advice}`);
});

test("each paused session says who paused it", () => {
  assert.equal(pausedByLabel("manual", "human_cli"), "paused by you");
  assert.equal(pausedByLabel("manual", "human_ui"), "paused by you");
  assert.equal(pausedByLabel("manual", "human_remote"), "paused by you");
  assert.equal(pausedByLabel("manual", "agent_mcp"), "paused by an agent");
  assert.equal(pausedByLabel("manual", "agent_cli"), "paused by an agent");
  assert.equal(pausedByLabel("manual", "auto_policy"), "paused by Align");
  assert.equal(pausedByLabel("on_a_call", "human_cli"), "paused for your call");
  assert.equal(pausedByLabel("on_a_call", "agent_cli"), "paused for your call");
  assert.equal(pausedByLabel("fleet_all", "human_cli"), "paused by pause-all");
  assert.equal(pausedByLabel("breaker", "auto_policy", "Reached its $5.00 task budget (dispatch dp_synthetic)."), "paused by Align: task budget");
  assert.equal(pausedByLabel("breaker", "auto_policy", null), "paused by Align: a safety limit");
  assert.equal(pausedByLabel(null, null), "paused, by whom is not recorded");
  assert.equal(pausedByLabel("manual", null), "paused, by whom is not recorded");
  // A button of Mission Control: the record names the place, never "an agent" for a press by the person.
  assert.equal(pausedByLabel("manual", "agent_cli", UI_PAUSE_REASON.web), "paused on the Mission Control page");
  assert.equal(pausedByLabel("manual", "agent_cli", UI_PAUSE_REASON.socket), "paused in align top");

  const db = fresh();
  const m = seedMission(db, { title: "relay-paused", status: "paused" });
  const id = String(m.mission_id);
  const rows = [
    seedPausedSession(db, { mission_id: id, origin: "on_a_call", by: "human_cli", reason: "on a call", at: NOW - MIN }),
    seedPausedSession(db, { mission_id: id, origin: "fleet_all", by: "agent_cli", at: NOW - 2 * MIN }),
    seedPausedSession(db, { mission_id: id, origin: "breaker", by: "auto_policy", reason: "Reached its $5.00 task budget (dispatch dp_synthetic).", at: NOW - 3 * MIN, harness: "codex" }),
    seedPausedSession(db, { mission_id: id, origin: "manual", by: "human_ui", at: NOW - 4 * MIN }),
    seedPausedSession(db, { mission_id: id, origin: "manual", by: "agent_mcp", at: NOW - 5 * MIN }),
    seedPausedSession(db, { mission_id: id, origin: "manual", by: null, at: NOW - 6 * MIN }),
  ];
  seedSession(db, { mission_id: id, status: "active", last_active_at: NOW - MIN });
  const s = buildUiState(db, input());
  const mission = s.missions[0];
  assert.equal(mission.status, "paused");
  assert.equal(mission.paused_sessions, 6);
  assert.equal(mission.live_sessions, 1);
  assert.equal(mission.paused.length, UI_PAUSED_SHOWN_MAX);
  assert.deepEqual(mission.paused.map((p) => [p.session, p.paused_by_label]), [
    [rows[0].session_id, "paused for your call"],
    [rows[1].session_id, "paused by pause-all"],
    [rows[2].session_id, "paused by Align: task budget"],
    [rows[3].session_id, "paused by you"],
    [rows[4].session_id, "paused by an agent"],
  ]);
  assert.equal(mission.paused[2].harness, "Codex");
});

test("a mission's verification, spend, lock, pull request and actions come from its own rows", () => {
  const db = fresh();
  const dayStart = localDayStart(NOW);
  const m = seedMission(db, { title: "relay-refactor", pr_number: 12 });
  const id = String(m.mission_id);
  seedSession(db, { session_id: "ses_m_1", mission_id: id, model: "synthetic-model-large", last_active_at: NOW - MIN });
  seedSession(db, { session_id: "ses_m_2", mission_id: id, harness: "codex", status: "ended", last_active_at: NOW - 3 * HOUR });
  seedEvent(db, { session_id: "ses_m_1", kind: "file_edit", target: "/synthetic/relay-refactor/src/a.ts", status: "ok", ts: NOW - 20 * MIN, is_test: 0, is_verify: 0, cmd_prefix: null, exit_code: null });
  seedEvent(db, { session_id: "ses_m_1", ts: NOW - 10 * MIN });
  seedSpan(db, { session_id: "ses_m_1", ended_at: NOW - 10 * MIN, commands_run: 3, commands_failed: 1 });
  seedSpend(db, { session_id: "ses_m_1", ts: Math.max(dayStart, NOW - 30 * MIN) });
  seedSpend(db, { session_id: "ses_m_1", ts: Math.max(dayStart, NOW - 30 * MIN), pricing_basis: "unpriced" });
  seedSpend(db, { session_id: "ses_other", ts: NOW - 30 * MIN });
  seedPendingSend(db, { mission_id: id, ts: NOW - MIN });
  db.prepare(`INSERT INTO watches (watch_id, mission_id, kind, label, target_json, created_by, created_at, expires_at, last_state_hash, last_checked_at)
              VALUES ('wt_0000000000000012', ?, 'github_pr', 'PR 12 (synthetic)', '{"pr":12}', 'auto_watcher', ?, ?, 'fail:synthetic', ?)`).run(id, NOW - HOUR, NOW + DAY, NOW - MIN);
  setMode(db, { scope: "mission", target_id: id, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "agent_cli" }, NOW - MIN);

  const s = buildUiState(db, input({ dayStart }));
  const mission = s.missions[0];
  assert.equal(mission.id, id);
  assert.equal(mission.repo, "/synthetic/relay-refactor");
  assert.equal(mission.branch, "main");
  assert.deepEqual(mission.harnesses, [
    { harness: "claude-code", label: "Claude Code", model: "synthetic-model-large", live: true },
    { harness: "codex", label: "Codex", model: null, live: false },
  ]);
  assert.deepEqual(mission.verification, { state: "check_passed", check: "npm test", at: NOW - 10 * MIN, passed: true, tally: "3 commands run, 1 failed" });
  assert.deepEqual(mission.pr, { number: 12, ci: "failing" });
  assert.equal(mission.spend_today_usd, 0.25);
  assert.equal(mission.unpriced_today, true);
  assert.equal(mission.mode?.mode, "draft_only");
  assert.equal(mission.mode?.human, false);
  assert.equal(mission.mode?.expires_at, NOW - MIN + 2 * HOUR, "an agent's lock ends on its own");
  assert.equal(mission.pass_until, null);
  assert.equal(mission.live_sessions, 1);
  assert.equal(mission.paused_sessions, 0);
  assert.deepEqual(mission.attention, ["1 held send waits for your approval", "Checks are failing on pull request #12"]);
  assert.deepEqual(mission.actions.map((a) => [a.id, a.relaxing, a.command]), [
    ["handoff", false, null],
    ["pause", false, null],
    ["mode", false, `align mode design-only --scope mission --target ${id}`],
  ]);
  assert.equal(mission.actions.find((a) => a.id === "mode")?.label, "Lock to design only");
  // On Windows a lock needs an end time (D21: locks-cli.ts refuses a lock without --ttl there), so the person's own
  // command names one, the same as the /ui mode route's reply.
  assert.equal(
    buildUiState(db, input({ dayStart, platform: "win32", confirm: "none" })).missions[0].actions.find((a) => a.id === "mode")?.command,
    `align mode design-only --scope mission --target ${id} --ttl 8h`,
  );
  // Once a design-only lock holds here, the action is not offered.
  setMode(db, { scope: "mission", target_id: id, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "agent_cli" }, NOW - MIN);
  assert.deepEqual(buildUiState(db, input({ dayStart })).missions[0].actions.map((a) => a.id), ["handoff", "pause"]);
});

test("a Mission Pass is offered only under a gated lock, the one lock it changes", () => {
  const db = fresh();
  const free = String(seedMission(db, { title: "relay-free" }).mission_id);
  const gated = String(seedMission(db, { title: "relay-gated" }).mission_id);
  const drafts = String(seedMission(db, { title: "relay-drafts" }).mission_id);
  const lock = (id: string, mode: "gated" | "draft_only") => setMode(db, { scope: "mission", target_id: id, mode, allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "agent_cli" }, NOW - MIN);
  lock(gated, "gated");
  lock(drafts, "draft_only");
  const offers = () => Object.fromEntries(buildUiState(db, input()).missions.map((m) => [m.id, m.actions.filter((a) => a.id === "pass").map((a) => a.command)]));
  assert.deepEqual(offers(), { [free]: [], [gated]: [`align mission pass ${gated} 24h`], [drafts]: [] });
});

test("the word for a mission comes from what is known: waiting, working, quiet, a limit with its end, paused, or stopped, and since when", () => {
  const db = fresh();
  const mission = (title: string, session: Parameters<typeof seedSession>[1] = {}) => {
    const id = missionIdFor(title);
    seedMission(db, { mission_id: id, title, updated_at: NOW - HOUR });
    seedSession(db, { session_id: `ses_${title}`, mission_id: id, workstream_id: `${title}@main`, last_active_at: NOW - MIN, ...session });
    return id;
  };
  mission("working");
  mission("long-call", { last_active_at: NOW - 25 * MIN });
  const started = seedEvent(db, { session_id: "ses_long-call", ts: NOW - 25 * MIN, status: "started", exit_code: null });
  db.prepare("INSERT INTO open_calls (session_id, call_id, event_id, ts) VALUES ('ses_long-call', 'toolu_synthetic', ?, ?)").run(started, NOW - 25 * MIN);
  mission("quiet", { last_active_at: NOW - 12 * MIN });
  // A call of 45 minutes: housekeeping marked the session idle after 30, and the call still runs.
  mission("longer-call", { status: "idle", last_active_at: NOW - 45 * MIN, idle_since: NOW - 14 * MIN });
  const longer = seedEvent(db, { session_id: "ses_longer-call", ts: NOW - 45 * MIN, status: "started", exit_code: null });
  db.prepare("INSERT INTO open_calls (session_id, call_id, event_id, ts) VALUES ('ses_longer-call', 'toolu_synthetic', ?, ?)").run(longer, NOW - 45 * MIN);
  // Its turn ended a minute ago: stopped, whatever its mission's own status says.
  mission("stopped", { status: "idle", last_active_at: NOW - MIN });
  mission("asks", { status: "waiting_for_input" });
  seedEscalation(db, { session_id: "ses_asks", created_at: NOW - 40 * MIN });
  const limited = (title: string, ago: number, args: string | null) => {
    mission(title, { status: "idle", last_active_at: NOW - ago });
    seedEvent(db, { session_id: `ses_${title}`, ts: NOW - ago - 1, kind: "control", tool_name: "StopFailure", target: null, status: "error", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, error_summary: "usage limit reached" });
    seedEvent(db, { session_id: `ses_${title}`, ts: NOW - ago, kind: "control", tool_name: "ProviderError", target: null, status: "error", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, error_summary: "rate_limit 429 quota", args_redacted: args });
  };
  limited("limit", 2 * HOUR, JSON.stringify({ resets_at: NOW + HOUR }));
  limited("limit-unknown", 20 * MIN, null);
  limited("limit-over", 3 * HOUR, JSON.stringify({ resets_at: NOW - HOUR }));
  const held = missionIdFor("held");
  seedMission(db, { mission_id: held, title: "held", updated_at: NOW - HOUR });
  seedPausedSession(db, { mission_id: held, origin: "manual", by: "human_cli", at: NOW - 30 * MIN });
  seedMission(db, { title: "empty", updated_at: NOW - HOUR });
  const now = Object.fromEntries(buildUiState(db, input()).missions.map((m) => [m.title, m.now]));
  assert.deepEqual(now, {
    working: { word: "working", at: null },
    "long-call": { word: "working", at: null },
    "longer-call": { word: "working", at: null },
    quiet: { word: "quiet", at: NOW - 12 * MIN },
    stopped: { word: "stopped", at: NOW - MIN },
    asks: { word: "waiting", at: NOW - 40 * MIN },
    limit: { word: "limit", at: NOW + HOUR },
    "limit-unknown": { word: "limit", at: null },
    "limit-over": { word: "stopped", at: NOW - 3 * HOUR },
    held: { word: "paused", at: NOW - 30 * MIN },
    empty: { word: "stopped", at: null },
  });
});

test("an agent that stopped while its mission was paused is not called working once the pause ends", () => {
  const { db, home } = tmpDb();
  const id = missionIdFor("paused-and-stopped");
  seedMission(db, { mission_id: id, title: "relay-stops", updated_at: NOW - HOUR });
  seedSession(db, { session_id: "ses_stops", mission_id: id, last_active_at: NOW - 5 * MIN });
  const word = (now: number) => buildUiState(db, input({ now })).missions[0].now;
  pauseMission(db, home, id, NOW - 4 * MIN, "agent_cli", UI_PAUSE_REASON.web);
  assert.deepEqual(word(NOW), { word: "paused", at: NOW - 4 * MIN });
  // Its next tool call is refused and it ends its turn; a minute later the person presses Resume.
  markIdle(db, "ses_stops", NOW - 3 * MIN);
  assert.deepEqual(word(NOW), { word: "paused", at: NOW - 4 * MIN }, "still paused");
  resumeMission(db, home, id, NOW - 2 * MIN);
  assert.deepEqual(word(NOW), { word: "stopped", at: NOW - 5 * MIN });
  // The person writes to it: at work again.
  db.prepare("UPDATE sessions SET last_active_at = ?, idle_since = NULL WHERE session_id = 'ses_stops'").run(NOW - MIN);
  assert.deepEqual(word(NOW), { word: "working", at: null });
});

test("the page, the brief and align mission say the same of a mission: one function puts it into words", () => {
  const db = fresh();
  const mission = (title: string, session: Parameters<typeof seedSession>[1] = {}) => {
    const id = missionIdFor(title);
    seedMission(db, { mission_id: id, title, updated_at: NOW - HOUR });
    seedSession(db, { session_id: `ses_${title}`, mission_id: id, workstream_id: `${title}@main`, last_active_at: NOW - MIN, ...session });
    return id;
  };
  mission("working");
  mission("quiet", { last_active_at: NOW - 12 * MIN });
  // Housekeeping marked it idle 30 minutes after the last thing it did: that last thing is when it stopped.
  mission("swept", { status: "idle", last_active_at: NOW - 64 * MIN, idle_since: NOW - 10 * MIN });
  seedPendingSend(db, { session_id: "ses_send", mission_id: mission("send"), ts: NOW - 3 * MIN });
  mission("asks", { status: "waiting_for_input" });
  seedEscalation(db, { session_id: "ses_asks", created_at: NOW - 40 * MIN });
  mission("limited", { status: "idle", last_active_at: NOW - 5 * MIN });
  db.prepare("INSERT INTO agent_blocked (session_id, ask, ask_kind, first_seen_at, seen_at) VALUES ('ses_limited', 'You have hit your limit', 'limit', ?, ?)").run(NOW - 5 * MIN, NOW - MIN);
  const held = missionIdFor("held");
  seedMission(db, { mission_id: held, title: "held", updated_at: NOW - HOUR });
  seedPausedSession(db, { mission_id: held, origin: "manual", by: "human_cli", at: NOW - 30 * MIN });
  const missions = buildUiState(db, input()).missions;
  assert.deepEqual(Object.fromEntries(missions.map((m) => [m.title, m.now])), {
    working: { word: "working", at: null }, quiet: { word: "quiet", at: NOW - 12 * MIN }, swept: { word: "stopped", at: NOW - 64 * MIN },
    send: { word: "waiting", at: NOW - 3 * MIN }, asks: { word: "waiting", at: NOW - 40 * MIN }, limited: { word: "limit", at: null }, held: { word: "paused", at: NOW - 30 * MIN },
  });
  for (const m of missions) {
    const a = activityFor(db, { sql: "mission_id = ?", args: [m.id] }, NOW)!;
    assert.deepEqual({ word: a.state === "limited" ? "limit" : a.state, at: a.state === "limited" ? a.until : a.since }, m.now, m.title);
  }
});

test("the check line has what it needs: a check that passed with no edit after or before it, and what repeats in a loop", () => {
  const db = fresh();
  const at = (title: string) => {
    const id = missionIdFor(title);
    seedMission(db, { mission_id: id, title, repo_root: `/synthetic/${title}`, updated_at: NOW });
    seedSession(db, { session_id: `ses_${title}`, mission_id: id, repo_root: `/synthetic/${title}`, workstream_id: `${title}@main`, last_active_at: NOW - MIN });
    return { session_id: `ses_${title}`, workstream_id: `${title}@main`, repo_root: `/synthetic/${title}` };
  };
  seedEvent(db, { ...at("no-edits"), ts: NOW - 5 * MIN });
  at("nothing");
  seedEvent(db, { ...at("edited"), kind: "file_edit", tool_name: "Edit", target: "/synthetic/edited/src/a.ts", ts: NOW - 5 * MIN, is_test: 0, is_verify: 0, cmd_prefix: null, exit_code: null });
  seedSpan(db, { ...at("edits-only"), started_at: NOW - 20 * MIN, ended_at: NOW - 5 * MIN, is_waste: 1, is_open: 1, waste_reason: "6 edits to /synthetic/edits-only/src/a.ts within 15m with no passing test" });
  const s = Object.fromEntries(buildUiState(db, input()).missions.map((m) => [m.title, m]));
  assert.deepEqual([s["no-edits"].verification.state, s["no-edits"].verification.passed, s["no-edits"].verification.check, s["no-edits"].verification.at], ["idle", true, "npm test", NOW - 5 * MIN]);
  assert.deepEqual([s.nothing.verification.state, s.nothing.verification.passed], ["idle", undefined]);
  // No check ever ran, so nothing says "the last passing check"; the check line says it.
  assert.deepEqual([s.edited.verification.state, s.edited.verification.passed, s.edited.attention], ["unverified", undefined, []]);
  assert.equal(s["edits-only"].verification.loop, "6 edits to src/a.ts within 15m with no passing test");
  // The check line says it, so the card's other lines do not say it again.
  assert.deepEqual(s["edits-only"].attention, []);
});

test("a run of no tests and a formatter's pass are said as what they are, and several checkouts are counted", () => {
  const db = fresh();
  const id = missionIdFor("one");
  seedMission(db, { mission_id: id, title: "one", repo_root: "/synthetic/one", updated_at: NOW });
  const work = (session_id: string, repo_root: string, runs: [string, string][]) => {
    let at = NOW - 20 * MIN;
    const step = () => ({ at: (at += MIN), session_id, repo_root, git_branch: "main" });
    put(db, { ...step(), kind: "file_edit", target: `${repo_root}/src/a.ts` });
    for (const [cmd, output] of runs) put(db, { ...step(), kind: "shell", target: cmd, status: "ok", exit_code: 0, output });
    db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = ?").run(id, session_id);
  };
  const checks = () => buildUiState(db, input()).missions[0].verification;
  work("ses_one", "/synthetic/one", [["npx prettier --check .", "All matched files use Prettier code style!"], ["npm test", "No tests found"]]);
  const v = checks();
  assert.deepEqual([v.state, v.passed, v.no_result, v.no_result_why, v.beside, v.checkouts], ["unverified", undefined, "npm test", "no_tests", "prettier passed (formatting only)", undefined]);
  work("ses_two", "/synthetic/two", [["npm test", "12 passed"]]);
  assert.equal(checks().checkouts, "1 not checked, 1 with checks passed");
});

test("a held send's card has everything the person approves: the full target, the subject and the text; a later attempt of a push takes the earlier one's place", () => {
  const db = fresh();
  seedSession(db, { session_id: "ses_push" });
  // As a hold writes them: the target names the commit, which a later attempt changes.
  const push = (commit: string) => ({ session_id: "ses_push", channel: "github_push", operation: "git_push", recipient_or_target: `origin main in ${HOME}/work/relay (https://git.example.test/acme/relay.git, commit ${commit})`, subject_or_summary: "push to origin main" });
  const screen = 'To: "https://git.example.test/acme/relay.git"\nUpdates: "main"\nCommit: 1a2b3c4d5e "Retry the relay (synthetic)"';
  const first = seedPendingSend(db, { ...push("1a2b3c4"), ts: NOW - 20 * MIN, preview: `What it sends:\n${screen}` });
  const later = seedPendingSend(db, { ...push("9f8e7d6"), ts: NOW - 5 * MIN, preview: `What it sends:\n${screen}\nCommit: 9f8e7d6c5b "And a fix (synthetic)"`, blocked_reason: "Held by a lock: this repository is set to gated." });
  const comment = seedPendingSend(db, { session_id: "ses_push", channel: "github_pr", operation: "pr_comment", recipient_or_target: "the repository in /synthetic/relay #12", subject_or_summary: "gh pr comment", preview: "x".repeat(297) + "...", ts: NOW - 10 * MIN });
  const rows = buildUiState(db, input({ home: HOME })).needs_call;
  assert.deepEqual(rows.map((r) => [r.id, r.title, r.folded ?? 0]), [
    [later.action_id, "Approval needed: Git push", 1],
    [comment.action_id, "Approval needed: GitHub pull request comment", 0],
  ]);
  assert.deepEqual(rows[0].send, {
    to: "origin main in ~/work/relay (https://git.example.test/acme/relay.git, commit 9f8e7d6)", subject: "push to origin main",
    text: `${screen}\nCommit: 9f8e7d6c5b "And a fix (synthetic)"`, note: null,
  });
  assert.equal(rows[0].boundary, "a lock: this repository is set to gated.");
  assert.equal(rows[0].expires_at, NOW - 5 * MIN + PENDING_TTL_MS);
  assert.equal(rows[1].send?.note, "Align keeps only the first 300 characters of this text.");
  // The earlier attempt still waits in the ledger, so it is listed as soon as nothing newer stands for it.
  const status = (id: unknown) => (db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(String(id)) as { status: string }).status;
  assert.equal(status(first.action_id), "pending_approval");
  db.prepare("UPDATE external_actions SET status = 'denied' WHERE action_id = ?").run(later.action_id);
  assert.deepEqual(buildUiState(db, input()).needs_call.map((r) => [r.id, r.folded ?? 0]), [[comment.action_id, 0], [first.action_id, 0]]);
  // The person's own answer to the card is the answer to all it stands for.
  db.prepare("UPDATE external_actions SET status = 'pending_approval' WHERE action_id = ?").run(later.action_id);
  assert.ok(denyAction(db, String(later.action_id), NOW).ok);
  assert.deepEqual([status(first.action_id), buildUiState(db, input()).needs_call.map((r) => r.id)], ["denied", [comment.action_id]]);
});

test("two messages held for one place are two cards, whatever they have in common, and an answer to one leaves the other", () => {
  const db = fresh();
  seedSession(db, { session_id: "ses_talk" });
  const held = (n: number, over: Parameters<typeof seedPendingSend>[1]) => String(seedPendingSend(db, { session_id: "ses_talk", ts: NOW - n * MIN, ...over }).action_id);
  const comment = { channel: "github_pr", operation: "pr_comment", recipient_or_target: "the repository in /synthetic/relay #12", subject_or_summary: "gh pr comment" };
  const slack = { channel: "slack", operation: "slack_send_message", recipient_or_target: "C0SYNTHETIC", subject_or_summary: null };
  // The same beginning, more than Align keeps of it (300 characters): only the payload tells them apart.
  const long = "x".repeat(297) + "...";
  const ids = [
    held(1, { ...comment, preview: "Second text: ship it (synthetic)", payload_sha256: "2".repeat(64) }),
    held(2, { ...comment, preview: "First text: hold it (synthetic)", payload_sha256: "1".repeat(64) }),
    held(3, { ...slack, preview: long, payload_sha256: "4".repeat(64) }),
    held(4, { ...slack, preview: long, payload_sha256: "3".repeat(64) }),
  ];
  const s = buildUiState(db, input());
  assert.deepEqual(s.needs_call.map((r) => [r.id, r.folded ?? 0]), ids.map((id) => [id, 0]));
  assert.deepEqual([s.needs_call[0].send?.text, s.needs_call[1].send?.text], ["Second text: ship it (synthetic)", "First text: hold it (synthetic)"]);
  assert.deepEqual([s.badge.needs_call, badgeCounts(db, NOW).needs_call], [4, 4]);
  assert.ok(denyAction(db, ids[0], NOW).ok);
  assert.deepEqual(buildUiState(db, input()).needs_call.map((r) => r.id), ids.slice(1));
});

test("a stored resources snapshot fills resources, with the time it was measured; gauges from the caller win; bad gauge numbers are cleaned", () => {
  // Any age of snapshot counts (plans/pr6.md: the newest resources row, or null); measured_at tells its age.
  const db = fresh();
  seedResourcesSnapshot(db, { at: NOW - HOUR, temp_burn: [{ label: "temp/verifier", model: "synthetic-model", tier: "frontier", usd_24h: 3.456, sessions: 2 }] });
  seedSpend(db, { ts: NOW });
  db.prepare(`INSERT INTO watches (watch_id, kind, label, target_json, created_by, created_at, expires_at, last_state_hash)
              VALUES ('wt_00000000000000aa', 'cloud_vm_lease', 'Cloud VM relay-a', '{}', 'auto_watcher', ?, ?, 'running')`).run(NOW - DAY, NOW + DAY);
  const s = buildUiState(db, input());
  assert.deepEqual(s.resources, {
    spend_today_usd: 0.25, savings_hint_usd: 3.46, disk_free_bytes: 60e9, disk_free_pct: 12, disk_low: true, reclaimable_bytes: 4e9, idle_vms: 1, measured_at: NOW - HOUR,
  });
  const gauges = { spend_today_usd: 1, savings_hint_usd: null, disk_free_bytes: 5, disk_free_pct: 50, disk_low: false, reclaimable_bytes: null, idle_vms: 0, measured_at: NOW };
  assert.deepEqual(buildUiState(db, input({ gauges })).resources, gauges);
  assert.deepEqual(buildUiState(db, input({ gauges: { ...gauges, disk_free_bytes: -1, idle_vms: Number.NaN } })).resources, { ...gauges, disk_free_bytes: null, idle_vms: 0 });
});

test("On a Call: the call and how many sessions it paused", () => {
  const db = fresh();
  db.prepare("INSERT INTO fleet_state (id, on_a_call, updated_at) VALUES (1, 0, ?) ON CONFLICT(id) DO NOTHING").run(NOW);
  db.prepare("UPDATE fleet_state SET on_a_call = 1, on_a_call_since = ?, paused_by_call_json = ? WHERE id = 1").run(NOW - 5 * MIN, JSON.stringify(["ses_a", "ses_b"]));
  assert.deepEqual(buildUiState(db, input()).fleet, { on_a_call: true, since: NOW - 5 * MIN, paused_by_call: 2 });
});

test("1,000 open missions: 12 listed, 988 more, and the JSON stays under 64 KB", () => {
  const db = fresh();
  db.exec("BEGIN");
  for (let i = 0; i < 1000; i++) seedMission(db, { mission_id: missionIdFor(`cap:${i}`), title: `relay-cap-${String(i).padStart(4, "0")} ${"w".repeat(120)}`, updated_at: NOW - i * MIN });
  db.exec("COMMIT");
  const s = buildUiState(db, input());
  assert.equal(s.missions.length, UI_MISSIONS_MAX);
  assert.equal(s.more_missions, 988);
  assert.ok(s.missions[0].title.startsWith("relay-cap-0000"));
  assert.ok(s.missions.every((m) => m.title.length <= UI_TITLE_MAX));
  assert.ok(uiStateBytes(s) <= UI_STATE_MAX_BYTES, `${uiStateBytes(s)} bytes`);
});

test("a state over the byte cap drops rows past the first of needs your call, then missions, from the end, and counts them", () => {
  const db = fresh();
  for (let i = 0; i < 5; i++) seedMission(db, { mission_id: missionIdFor(`bytes:${i}`), title: `relay-bytes-${i}`, updated_at: NOW - i * MIN });
  const s = buildUiState(db, input());
  assert.equal(s.missions.length, 5);
  const one = uiStateBytes({ ...s, missions: s.missions.slice(0, 2) });
  const capped = capUiState(structuredClone(s), one);
  assert.deepEqual(capped.missions.map((m) => m.title), ["relay-bytes-0", "relay-bytes-1"]);
  assert.equal(capped.more_missions, 3);
  assert.ok(uiStateBytes(capped) <= one + 2);
  for (let i = 0; i < 20; i++) seedNotification(db, { created_at: NOW - i * MIN });
  const busy = buildUiState(db, input());
  const first = capUiState(structuredClone(busy), uiStateBytes(busy) - 1);
  assert.deepEqual([first.needs_call.length, first.more_needs_call, first.missions.length], [19, 1, 5]);
  // A long text of a held send gives way before a mission does, and its card says where all of it is.
  const long = structuredClone(busy);
  long.needs_call.length = UI_NEEDS_CALL_FIRST;
  long.needs_call[0] = { ...long.needs_call[0], id: "ea_0123456789ab", send: { to: "x", subject: null, text: "y".repeat(3_000), note: null } };
  const cut = capUiState(structuredClone(long), uiStateBytes(long) - 100);
  assert.equal(cut.missions.length, 5);
  assert.deepEqual([cut.needs_call[0].send?.text?.length, cut.needs_call[0].send?.note], [UI_SEND_TEXT_SHORT, "This is the start of it. align approve-action ea_0123456789ab prints all of it before it asks you."]);
  const least = capUiState(structuredClone(busy), 100);
  assert.deepEqual([least.needs_call.length, least.more_needs_call, least.missions.length, least.more_missions], [UI_NEEDS_CALL_FIRST, 10, 0, 5]);
});

test("the state byte cap is what the UI client reads: a state over 64 KB is cut to fit with the default cap (R1-42)", () => {
  assert.equal(UI_STATE_MAX_BYTES, 64 * 1024);
  assert.ok(UI_STATE_MAX_BYTES <= UI_CLIENT_MAX_REPLY, "align top and the menu bar read every state align-d sends");
  const db = fresh();
  for (let i = 0; i < UI_MISSIONS_MAX; i++) seedMission(db, { mission_id: missionIdFor(`fat:${i}`), title: `relay-fat-${String(i).padStart(2, "0")}`, updated_at: NOW - i * MIN });
  const s = buildUiState(db, input());
  assert.equal(s.missions.length, UI_MISSIONS_MAX);
  // Each mission padded past what the builder writes (its caps keep a real state far smaller), so the whole state is
  // well over the cap.
  const fat = structuredClone(s);
  for (const m of fat.missions) m.attention = Array.from({ length: 40 }, (_, k) => `${k} ${"\u00e9".repeat(150)}`);
  assert.ok(uiStateBytes(fat) > UI_STATE_MAX_BYTES, `${uiStateBytes(fat)} bytes`);
  const capped = capUiState(fat);
  assert.ok(uiStateBytes(capped) <= UI_STATE_MAX_BYTES, `${uiStateBytes(capped)} bytes`);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), "utf8") <= UI_CLIENT_MAX_REPLY, "the reply align-d writes fits the client's cap");
  assert.ok(capped.missions.length > 0 && capped.missions.length < UI_MISSIONS_MAX, `${capped.missions.length} missions kept`);
  assert.equal(capped.more_missions, s.more_missions + UI_MISSIONS_MAX - capped.missions.length);
  assert.deepEqual(capped.missions.map((m) => m.title), s.missions.slice(0, capped.missions.length).map((m) => m.title), "the newest missions stay");
});

test("warnings: guardrails off is said only to someone who has rules, with the commands for the way the service runs", () => {
  const db = fresh();
  const off = { service: { guardrails: false, steering: true, wake: false } };
  assert.deepEqual(buildUiState(db, input(off)).warnings, [], "no rules, nothing to enforce");
  const rule = db.prepare("INSERT INTO guardrails (guardrail_id, scope, target_id, enforcement, rule_type, active, created_at) VALUES (?, 'repo', '/synthetic/repo', 'block', 'deny_git_push', ?, ?)");
  rule.run("gr_old", 0, NOW);
  assert.deepEqual(buildUiState(db, input(off)).warnings, [], "a rule that was turned off does not count");
  rule.run("gr_push", 1, NOW);
  const s = buildUiState(db, input(off));
  assert.deepEqual(s.warnings, [GUARDRAILS_OFF_WARNING]);
  assert.match(s.warnings[0], /not enforced.*run align supervise stop, then align supervise up --guardrails\.$/);
  assert.equal(s.host.service.guardrails, false);
  assert.match(buildUiState(db, input({ ...off, installed: true })).warnings[0], /align supervise uninstall \(it keeps your rules and history\), then align supervise install --guardrails --start\.$/);
  assert.deepEqual(buildUiState(db, input()).warnings, []);
  assert.deepEqual(buildUiState(db, input({ ...off, offline: true })).warnings, [], "with the service down its own line says so");
});

// ---- The first day, the team's plan and a session's goal ---------------------------------------------------------------

/** An Align home as the hooks and `align login` leave it, read through the reader align-d uses. */
function alignHome(o: { hooks?: boolean; signedIn?: boolean; server?: string } = {}) {
  const home = fs.realpathSync(tmpDir("align-mc-home-"));
  const at = path.join(home, ".align");
  const env = { HOME: home, ALIGN_HOME: at, PATH: "/nowhere", CODEX_HOME: path.join(home, ".codex") };
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  };
  write(path.join(home, ".claude", "settings.json"), {});
  if (o.hooks) write(pluginHooksFile(resolvePaths(env)), { hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node ${path.join(at, "bin", "current", "hook.js")}` }] }] } });
  if (o.signedIn) {
    write(credentialsFile(at), { server_url: o.server ?? "https://align.example.test", refresh_token: "synthetic", access_token: "synthetic", access_expires_at: 0 });
    write(layout.me(at), { member: { id: "mb_1" }, workspaces: [{ id: "ws_1", name: "Synthetic" }], default_workspace: "ws_1" });
  }
  return {
    env, at,
    reader: () => workspaceReader(env, path.join(home, ".align-local"), () => NOW),
    shared(session: string, title: string, version: number, delivered: number | null, state = "shared") {
      const lid = localId("claude-code", session);
      write(layout.hot(at, lid), { share: { state, workspace_id: "ws_1" }, goal: { id: "gl_1", title, version } });
      write(layout.injected(at, lid), delivered === null ? {} : { goal_id: "gl_1", goal_version: delivered });
    },
  };
}

test("no agent was ever seen: the state says what to do next, in order, and stops once one is", () => {
  const db = fresh();
  const bare = alignHome();
  const s = buildUiState(db, input({ workspace: bare.reader() }));
  assert.equal(s.plan_url, null);
  assert.deepEqual(s.first_steps.map((x) => x.command), ["align install", null, "align start"]);
  assert.match(s.first_steps[0].text, /^Install Align's hooks in Claude Code\. /);
  assert.match(s.first_steps[1].text, /^Start Claude Code in a git repository and give it a task\. It shows here a few seconds later\.$/);
  assert.deepEqual(s.warnings, [], "the steps say it, not a warning too");
  const ready = buildUiState(db, input({ workspace: alignHome({ hooks: true, signedIn: true }).reader() }));
  assert.deepEqual(ready.first_steps.map((x) => x.command), [null], "hooks in and signed in: start a session is all that is left");
  assert.equal(ready.plan_url, "https://align.example.test/app/w/ws_1");
  // A session was seen: no steps. Without hooks a warning says what does not work, for as long as it is so.
  seedSession(db, { last_active_at: NOW - MIN });
  const after = buildUiState(db, input({ workspace: bare.reader() }));
  assert.deepEqual(after.first_steps, []);
  assert.equal(after.warnings.length, 1);
  assert.match(after.warnings[0], /^Claude Code does not run Align's hooks yet, so .*cannot pause an agent.*`align install`/);
  assert.deepEqual(buildUiState(db, input({ workspace: alignHome({ hooks: true }).reader() })).warnings, []);
});

test("the plan is linked only over http or https, and never with a name or password in the address", () => {
  const db = fresh();
  for (const [server, url] of [
    ["http://127.0.0.1:4100", "http://127.0.0.1:4100/app/w/ws_1"], ["https://align.example.test/deep/path?x=1", "https://align.example.test/app/w/ws_1"],
    ["javascript:alert(1)", null], ["https://pat:secret@align.example.test", null], ["not a url", null],
  ] as const) assert.equal(buildUiState(db, input({ workspace: alignHome({ signedIn: true, server }).reader() })).plan_url, url, server);
});

test("a mission whose session is shared toward a goal names the goal, the version delivered to it, and a newer one", () => {
  const db = fresh();
  const mission = seedMission(db, { title: "Fix the cart rounding bug", updated_at: NOW });
  const session = "ses_shared";
  seedSession(db, { session_id: session, mission_id: mission.mission_id, last_active_at: NOW - MIN });
  const h = alignHome({ hooks: true, signedIn: true });
  const goals = () => buildUiState(db, input({ workspace: h.reader() })).missions[0].goals;
  assert.deepEqual(goals(), [], "not shared");
  h.shared(session, "Ship the synthetic checkout", 3, 3);
  assert.deepEqual(goals(), [{ title: "Ship the synthetic checkout", version: 3, newer: null, url: "https://align.example.test/app/w/ws_1/goals/gl_1" }]);
  h.shared(session, "Ship the synthetic checkout", 4, 3);
  assert.deepEqual(goals().map((g) => [g.version, g.newer]), [[3, 4]], "version 4 is in force and was not delivered yet");
  h.shared(session, "Ship the synthetic checkout", 4, null);
  assert.deepEqual(goals().map((g) => [g.version, g.newer]), [[null, 4]]);
  h.shared(session, "Ship the synthetic checkout", 4, 4, "private");
  assert.deepEqual(goals(), [], "private again");
  assert.deepEqual(buildUiState(db, input()).missions[0].goals, [], "no Align home, no goal named");
});

test("a mission Align only reads the log of offers no Pause, says why, and is never called paused; once a hook runs in its session it can be paused", () => {
  const db = fresh();
  const id = missionIdFor("log-only");
  seedMission(db, { mission_id: id, title: "relay-codex", updated_at: NOW });
  seedSession(db, { session_id: "ses_codex", mission_id: id, harness: "codex", capture_tier: "watcher", last_active_at: NOW - MIN });
  const h = alignHome({ hooks: true });
  const one = (workspace = h.reader()) => buildUiState(db, input({ workspace })).missions[0];
  const pausable = (m = one()) => m.actions.some((a) => a.id === "pause");
  assert.equal(pausable(), false);
  assert.equal(one().log_only, "Align's hooks do not run in its session, so Align only reads its log and cannot pause it. The hooks run in a session started after `align install`; Codex asks you to trust them first.");
  // Paused from a terminal all the same: its row says so, and the agent goes on.
  db.prepare("UPDATE sessions SET status = 'paused', pause_origin = 'manual', paused_by = 'human_cli' WHERE session_id = 'ses_codex'").run();
  db.prepare("INSERT INTO latches (session_id, paused, reason, updated_at) VALUES ('ses_codex', 1, 'synthetic', ?)").run(NOW - 2 * MIN);
  const held = one();
  assert.deepEqual([held.now.word, held.live_sessions, held.paused_sessions, held.harnesses[0].live], ["working", 1, 0, true]);
  assert.deepEqual(held.paused.map((p) => [p.note, p.resume]), [["Align only reads its log, so the pause does not stop it", null]]);
  assert.deepEqual(held.actions.map((a) => a.id).slice(0, 2), ["handoff", "resume"], "the pause of its row can be ended");
  db.prepare("UPDATE sessions SET status = 'active', pause_origin = NULL, paused_by = NULL WHERE session_id = 'ses_codex'").run();
  // Beside a session with hooks: Pause is offered for that one, and the card says which is left out.
  seedSession(db, { session_id: "ses_claude", mission_id: id, last_active_at: NOW - 2 * MIN });
  assert.equal(pausable(), true);
  assert.match(one().log_only ?? "", /^Align's hooks do not run in 1 of its 2 sessions, so Align only reads its log and cannot pause it\./);
  db.prepare("DELETE FROM sessions WHERE session_id = 'ses_claude'").run();
  // No app here runs the hooks: the warning above the missions says it for all of them, once.
  const bare = buildUiState(db, input({ workspace: alignHome().reader() }));
  assert.match(bare.warnings[0], /cannot pause an agent/);
  assert.deepEqual([pausable(bare.missions[0]), bare.missions[0].log_only], [false, null]);

  // The ledger calls a Codex session `watcher` with its hooks too (they report no results). What tells the two apart:
  // a hook that reached the service, or the file a hook leaves for its session in the Align home.
  const heard = h.reader();
  heard.sawHook("ses_codex");
  assert.deepEqual([pausable(one(heard)), one(heard).log_only], [true, null]);
  for (const mark of [layout.privateMark, layout.hot]) {
    const file = mark(h.at, localId("codex", "ses_codex"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}");
    assert.deepEqual([pausable(), one().log_only], [true, null], file);
    fs.rmSync(file);
  }
  assert.equal(pausable(), false);
});

test("a mission's task is the first prompt of its newest session that has one, cleaned and short", () => {
  const db = fresh();
  const id = missionIdFor("task");
  seedMission(db, { mission_id: id, title: "relay (main)", updated_at: NOW });
  seedSession(db, { session_id: "ses_new", mission_id: id, last_active_at: NOW - MIN });
  const task = () => buildUiState(db, input()).missions[0].task;
  assert.equal(task(), null, "Align holds no prompt of it");
  seedSession(db, { session_id: "ses_old", mission_id: id, last_active_at: NOW - HOUR, session_goal: "An earlier piece of work" });
  assert.equal(task(), "An earlier piece of work");
  db.prepare("UPDATE sessions SET session_goal = ? WHERE session_id = 'ses_new'").run(`Move the relay\u202e to the \u001b[31mnew queue. ${"And keep the old one. ".repeat(40)}`);
  assert.match(task() ?? "", /^Move the relay to the .*new queue\. And keep/);
  assert.doesNotMatch(task() ?? "", CONTROL);
  assert.ok((task() ?? "").length <= 300, String(task()?.length));
  assert.equal(buildUiState(db, input()).missions[0].title, "relay (main)", "its name stays its folder and branch");
});

test("cachedUiState reads the ledger at most once per 250 ms", () => {
  assert.equal(UI_STATE_CACHE_MS, 250, "PLAN.md: a 250 ms cache");
  const db = fresh();
  seedMission(db, { title: "relay-first", updated_at: NOW - MIN });
  const slot: UiStateCacheSlot = { cache: null };
  const first = cachedUiState(slot, db, input());
  seedMission(db, { title: "relay-second", updated_at: NOW });
  const again = cachedUiState(slot, db, input({ now: NOW + 100 }));
  assert.equal(again, first, "the same build within 250 ms");
  assert.equal(again.missions.length, 1);
  const changed = cachedUiState(slot, db, input({ now: NOW + 100, confirm: "touch_id" }));
  assert.notEqual(changed, first, "other host settings build again");
  assert.equal(changed.missions.length, 2);
  // Both sides of the limit: 1 ms before it the same build is served, at it a new one is made.
  seedMission(db, { title: "relay-third", updated_at: NOW + 1 });
  assert.equal(cachedUiState(slot, db, input({ now: NOW + 100 + UI_STATE_CACHE_MS - 1, confirm: "touch_id" })), changed, "still cached 1 ms before the limit");
  const later = cachedUiState(slot, db, input({ now: NOW + 100 + UI_STATE_CACHE_MS, confirm: "touch_id" }));
  assert.notEqual(later, changed);
  assert.equal(later.missions.length, 3, "the new build reads the ledger again");
  assert.equal(later.generated_at, NOW + 100 + UI_STATE_CACHE_MS);
  // A clock that went back is not served from the cache either.
  assert.notEqual(cachedUiState(slot, db, input({ now: NOW, confirm: "touch_id" })), later);
});

test("readOnlyState reads a ledger file without align-d; no file gives null", () => {
  const { db, home } = tmpDb();
  seedMission(db, { title: "relay-offline" });
  db.close();
  const file = path.join(home, "align.db");
  const s = readOnlyState(file, { ...input(), offline: undefined });
  assert.ok(s);
  assert.equal(s.offline, true);
  assert.deepEqual(s.missions.map((m) => m.title), ["relay-offline"]);
  assert.equal(readOnlyState(path.join(home, "missing.db"), input()), null);
});

test("a mission's edits and checks are read through an index on its own workstreams, not by walking the day's events", () => {
  // The perf bench (perf/mc-ui.bench.test.ts) times this; here the plan itself is checked, so a change that sends
  // these reads back to a ts-ordered index (which reads every edit in the window for a mission with none) fails on
  // any machine. The SQL is the one buildUiState prepares, caught as it is prepared on a fresh ledger.
  const db = fresh();
  for (let i = 0; i < 3; i++) {
    const id = missionIdFor(`plan:${i}`);
    seedMission(db, { mission_id: id, title: `relay-plan-${i}`, repo_root: `/synthetic/relay-plan-${i}`, updated_at: NOW - i * MIN });
    const at = { session_id: `ses_plan_${i}`, workstream_id: `relay-plan-${i}@main`, repo_root: `/synthetic/relay-plan-${i}` };
    seedSession(db, { ...at, mission_id: id, last_active_at: NOW - i * MIN });
    seedEvent(db, { ...at, ts: NOW - 10 * MIN, kind: "file_edit", target: "src/a.ts" });
    // The last mission's record has no work spans, which is read another way.
    if (i < 2) seedSpan(db, { ...at, ended_at: NOW - 10 * MIN });
  }
  const prepared: string[] = [];
  const prepare = db.prepare.bind(db);
  (db as { prepare: (sql: string) => ReturnType<Db["prepare"]> }).prepare = (sql: string) => {
    prepared.push(sql);
    return prepare(sql);
  };
  buildUiState(db, input());
  const rank = prepared.find((q) => /SELECT w\.mission_id/.test(q))!;
  const reads = prepared.filter((q) => q !== rank && /FROM exec_events/.test(q) && /is_verify = 1|kind = 'file_edit'/.test(q));
  assert.ok(reads.length >= 6, "the last edit, the checks and the edits elsewhere, for a record with spans and for one without");
  // What puts a mission first is read the same way, one index seek for each workstream.
  const seek = (prepare(`EXPLAIN QUERY PLAN ${rank}`).all(NOW - DAY, NOW - DAY) as { detail: string }[]).map((r) => r.detail).filter((d) => /\bSEARCH e\b|\bSCAN e\b/.test(d));
  assert.deepEqual(seek, ["SEARCH e USING INDEX ev_ws_verify (workstream_id=? AND is_verify=? AND ts>?)"]);
  for (const q of reads) {
    const events = (prepare(`EXPLAIN QUERY PLAN ${q}`).all() as { detail: string }[]).map((r) => r.detail).filter((d) => /\bexec_events\b/.test(d));
    assert.ok(events.length, q);
    for (const d of events) assert.match(d, /^SEARCH exec_events USING (COVERING )?INDEX \w+ \((workstream_id|session_id)=\?/, `${d} | ${q}`);
  }
});

test("50k events and 200 missions build in under 100 ms", () => {
  const db = fresh();
  db.exec("BEGIN");
  for (let i = 0; i < 200; i++) {
    const id = missionIdFor(`perf:${i}`);
    seedMission(db, { mission_id: id, title: `relay-perf-${i}`, repo_root: `/synthetic/relay-perf-${i}`, updated_at: NOW - i * MIN });
    seedSession(db, { session_id: `ses_perf_${i}`, mission_id: id, repo_root: `/synthetic/relay-perf-${i}`, workstream_id: `relay-perf-${i}@main`, last_active_at: NOW - i * MIN });
  }
  const ins = db.prepare(`INSERT INTO exec_events (ts, session_id, harness, workstream_id, repo_root, git_branch, kind, target, status, exit_code, cmd_prefix, is_test, is_verify)
                          VALUES (?, ?, 'claude-code', ?, ?, 'main', ?, ?, 'ok', 0, ?, ?, ?)`);
  for (let i = 0; i < 50_000; i++) {
    const k = i % 200;
    const edit = i % 3 === 0;
    ins.run(NOW - DAY + Math.floor((i * DAY) / 50_000), `ses_perf_${k}`, `relay-perf-${k}@main`, `/synthetic/relay-perf-${k}`, edit ? "file_edit" : "shell",
      edit ? `/synthetic/relay-perf-${k}/src/f${i % 50}.ts` : "npm test", edit ? null : "npm test", edit ? 0 : 1, edit ? 0 : 1);
  }
  for (let i = 0; i < 50; i++) seedPendingSend(db, { ts: NOW - i * MIN });
  db.exec("COMMIT");
  buildUiState(db, input()); // prepares the statements
  const t0 = performance.now();
  const s = buildUiState(db, input());
  const ms = performance.now() - t0;
  assert.equal(s.missions.length, UI_MISSIONS_MAX);
  assert.equal(s.more_missions, 188);
  assert.ok(ms < 100, `buildUiState took ${ms.toFixed(1)} ms`);
});

test("AFK state expires when meta.afk_until_ts <= now, and active AFK surfaces afk_delta summary", () => {
  const db = fresh();
  const m = seedMission(db, { title: "afk-delta-mission", updated_at: NOW - 5 * MIN });
  const mid = String(m.mission_id);
  seedSession(db, { session_id: "ses_afk_1", mission_id: mid, last_active_at: NOW - 2 * MIN });
  db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES ('ln_ready', ?, '/synthetic/app', '/synthetic/app.worktrees/ready', 'lane/ready', 'main', 24100, 24109, 'ses_afk_1', 'claude-code', 'verified', ?, ?)`,
  ).run(mid, NOW - 20 * MIN, NOW - 5 * MIN);
  seedPendingSend(db, { mission_id: mid, ts: NOW - 4 * MIN });
  seedSpend(db, { session_id: "ses_afk_1", ts: NOW - 3 * MIN, cost_micros: 2_500_000 });
  db.prepare("UPDATE fleet_state SET afk_since_ts = ?, afk_remote_mission_id = ? WHERE id = 1").run(NOW - 10 * MIN, mid);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('afk_until_ts', ?)").run(String(NOW + 30 * MIN));

  const active = buildUiState(db, input({ now: NOW }));
  assert.equal(active.fleet.afk_since_ts, NOW - 10 * MIN);
  assert.equal(active.fleet.afk_until_ts, NOW + 30 * MIN);
  assert.equal(active.fleet.afk_remote_mission_id, mid);
  assert.ok(active.fleet.afk_delta);
  assert.equal(active.fleet.afk_delta!.verified_lanes, 1);
  assert.equal(active.fleet.afk_delta!.held_actions, 1);
  assert.equal(active.fleet.afk_delta!.spend_usd, 2.5);
  assert.match(active.fleet.afk_delta!.summary, /Since AFK: 1 ready to land, 0 UI screenshots, 1 held send, 0 needing attention, USD 2\.50 spend\./);

  // At or past afk_until_ts: AFK window expired -> banner fields and delta omitted.
  const expired = buildUiState(db, input({ now: NOW + 30 * MIN }));
  assert.equal(expired.fleet.afk_since_ts, undefined);
  assert.equal(expired.fleet.afk_until_ts, undefined);
  assert.equal(expired.fleet.afk_remote_mission_id, undefined);
  assert.equal(expired.fleet.afk_delta, undefined);
  db.close();
});

test("remoteUrlFor re-validates URLs via validateRemoteControlUrl and omits untrusted or ended launch URLs", () => {
  const db = fresh();
  const m = seedMission(db, { title: "remote-url-mission", updated_at: NOW });
  const mid = String(m.mission_id);
  const wt = "/synthetic/remote.worktrees/ui-1";
  seedSession(db, { session_id: "ses_rem_1", mission_id: mid, repo_root: wt, workstream_id: "ui-1@lane/ui-1", last_active_at: NOW - MIN });
  db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES ('ln_ui-1', ?, '/synthetic/remote', ?, 'lane/ui-1', 'main', 24100, 24109, 'ses_rem_1', 'claude-code', 'active', ?, ?)`,
  ).run(mid, wt, NOW - 10 * MIN, NOW - 10 * MIN);
  seedEvent(db, { session_id: "ses_rem_1", workstream_id: "ui-1@lane/ui-1", repo_root: wt, ts: NOW - 5 * MIN, kind: "file_edit", target: `${wt}/src/a.tsx` });
  seedEvent(db, { session_id: "ses_rem_1", workstream_id: "ui-1@lane/ui-1", repo_root: wt, ts: NOW - 4 * MIN, kind: "file_edit", target: `${wt}/src/b.tsx` });
  db.prepare(
    `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
     VALUES ('ln_ui-1', ?, '/app', 0, 0, NULL, ?, 0)`,
  ).run(mid, NOW - 2 * MIN);
  db.prepare(
    `INSERT INTO launches (launch_id, mission_id, lane_id, session_id, harness, recipe, exec_mode, bg_handle, created_at, ended_at, launched_by, policy_digest)
     VALUES ('lnch_0123456789abcdef', ?, 'ln_ui-1', 'ses_rem_1', 'claude-code', 'remote', 'remote', NULL, ?, NULL, 'human_cli', '0123456789abcdef'),
            ('lnch_fedcba9876543210', ?, 'ln_ui-1', 'ses_rem_1', 'codex', 'remote', 'remote', NULL, ?, ?, 'human_cli', '0123456789abcdef')`,
  ).run(mid, NOW - 5 * MIN, mid, NOW - 15 * MIN, NOW - 6 * MIN);

  // Trusted claude.ai URL passes validation and populates mission + active launch; ended launch stays omitted.
  const ok = buildUiState(db, input({
    remoteUrlFor: (_mId, launchId) =>
      launchId === "lnch_0123456789abcdef" ? "https://claude.ai/code/session_syn_ok"
        : launchId === "lnch_fedcba9876543210" ? "https://chatgpt.com/codex/ended"
          : null,
  }));
  const missionOk = ok.missions.find((x) => x.id === mid)!;
  assert.equal(missionOk.remote_url, "https://claude.ai/code/session_syn_ok");
  assert.equal(missionOk.launches![0].remote_url, "https://claude.ai/code/session_syn_ok");
  assert.equal(missionOk.launches![1].remote_url, undefined);
  assert.equal(missionOk.latest_session_id, "ses_rem_1");
  assert.equal(missionOk.ui_evidence![0].lane_name, "ui-1");
  assert.equal(missionOk.ui_evidence![0].diff_stat, "2 files changed on lane/ui-1 vs main");

  // Untrusted URLs are strictly rejected.
  for (const bad of ["javascript:alert(1)", "http://claude.ai/code/1", "https://evil.test/code/1", "ftp://claude.ai/code/1"]) {
    const blocked = buildUiState(db, input({ remoteUrlFor: () => bad }));
    const mBlocked = blocked.missions.find((x) => x.id === mid)!;
    assert.equal(mBlocked.remote_url, undefined, bad);
    assert.equal(mBlocked.launches![0].remote_url, undefined, bad);
  }
  db.close();
});
