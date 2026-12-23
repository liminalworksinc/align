// Mission Control's state contract (ui/state.ts, PLAN PR 6 task 5): the UiStateV1 that align top and the /ui popover
// render, built from a temporary ledger seeded with raw rows. Every mission, session, person, address, path and payload
// in this file is SYNTHETIC (relay-refactor style titles, /synthetic/... folders, example.test addresses, the
// /Users/sampleuser home).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpDb } from "./helpers.ts";
import { fakeVerifier } from "./mc-support/fixtures.ts";
import {
  MC_T0, missionIdFor, seedEscalation, seedEvent, seedMission, seedNotification, seedPausedSession, seedPendingSend, seedReceipt, seedResourcesSnapshot,
  seedSession, seedSpan, seedSpend, uiInput,
} from "./mc-support/ui-fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { PENDING_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { MAX_REPLY as UI_CLIENT_MAX_REPLY } from "../../src/supervision/ui/client.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { DAY, HOUR, MIN } from "../../src/supervision/time.ts";
import {
  buildUiState, cachedUiState, capUiState, GUARDRAILS_OFF_WARNING, localDayStart, pausedByLabel, readOnlyState, UI_DETAIL_MAX, UI_MISSIONS_MAX,
  UI_PAUSED_SHOWN_MAX, UI_STATE_CACHE_MS, UI_STATE_MAX_BYTES, UI_TITLE_MAX, uiStateBytes, type UiStateCacheSlot, type UiStateInput,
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

test("missions: open ones only, most recently updated first, done and archived left out", () => {
  const db = fresh();
  seedMission(db, { title: "relay-older", updated_at: NOW - 2 * HOUR });
  seedMission(db, { title: "relay-newer", updated_at: NOW - HOUR });
  seedMission(db, { title: "relay-stalled", status: "stalled", updated_at: NOW - 3 * HOUR });
  seedMission(db, { title: "relay-done", status: "done", updated_at: NOW });
  seedMission(db, { title: "relay-archived", status: "archived", updated_at: NOW });
  const s = buildUiState(db, input());
  assert.deepEqual(s.missions.map((m) => m.title), ["relay-newer", "relay-older", "relay-stalled"]);
  assert.equal(s.missions[2].status, "stalled");
  assert.ok(s.missions[2].attention.includes("No progress lately"));
  assert.equal(s.more_missions, 0);
});

test("needs your call: live held sends, open questions and high notices, newest first; expired and answered ones left out", () => {
  const db = fresh();
  const m = seedMission(db, { title: "relay-refactor" });
  const live = seedPendingSend(db, { ts: NOW - 10 * MIN, mission_id: m.mission_id, blocked_reason: "Held by a boundary: require_approval_external_send" });
  seedPendingSend(db, { ts: NOW - PENDING_TTL_MS - MIN });
  seedPendingSend(db, { ts: NOW - 5 * MIN, status: "denied" });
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
    ["send_approval", live.action_id],
    ["question", q.escalation_id],
    ["alert", alert.notif_id],
  ]);
  const send = s.needs_call[0];
  assert.equal(send.mission_id, m.mission_id);
  assert.equal(send.mission_title, "relay-refactor");
  assert.equal(send.title, "Approval needed: Email send");
  assert.equal(send.detail, "To: p***@example.test. Subject: Weekly status (synthetic)");
  assert.equal(send.boundary, "Held by a boundary: require approval external send");
  assert.equal(send.at, NOW - 10 * MIN);
  assert.equal(send.expires_at, NOW - 10 * MIN + PENDING_TTL_MS);
  assert.deepEqual(send.actions.map((a) => [a.id, a.relaxing, a.command]), [
    ["approve", true, `align approve-action ${live.action_id}`],
    ["deny", false, `align deny-action ${live.action_id}`],
    ["preview", false, "align sent --pending"],
  ]);
  const question = s.needs_call[1];
  assert.equal(question.title, "A question from Claude Code");
  assert.equal(question.detail, "Which retry budget should the relay use? (synthetic)");
  assert.equal(question.mission_title, "relay-refactor");
  assert.equal(s.needs_call[2].title, "Cloud VM relay-a is still running");
  // The badge counts what engine/notify.ts badgeCounts counts: the live hold, and the high terminal notices.
  assert.equal(s.badge.needs_call, 1);
  assert.ok(s.badge.high >= 1);
});

test("needs your call holds at most 10 entries", () => {
  const db = fresh();
  for (let i = 0; i < 8; i++) seedPendingSend(db, { ts: NOW - i * MIN });
  for (let i = 0; i < 8; i++) seedEscalation(db, { created_at: NOW - 30 * MIN - i * MIN });
  const s = buildUiState(db, input());
  assert.equal(s.needs_call.length, 10);
  assert.deepEqual(s.needs_call.map((n) => n.kind), [...Array(8).fill("send_approval"), "question", "question"]);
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
  seedEscalation(db, { session_id: "ses_clean_1", question_text: `Use \x1b]52;c;cGF5bG9hZA==\x07 the file at ${HOME}/notes/a.md? ${"long ".repeat(80)}` });
  seedNotification(db, { title: `Watch \u2066fired\u2069 ${"x".repeat(200)}`, body: `body \u200b${HOME}/y` });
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
  assert.ok(q.detail!.length <= UI_DETAIL_MAX && q.detail!.endsWith("..."));
  const a = s.needs_call.find((n) => n.kind === "alert")!;
  assert.ok(a.title.length <= UI_TITLE_MAX && a.title.startsWith("Watch fired"));
  assert.equal(a.detail, "body ~/y");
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
  assert.deepEqual(mission.verification, { state: "verified", check: "npm test", at: NOW - 10 * MIN, tally: "3 commands run, 1 failed" });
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
    ["pass", true, `align mission pass ${id} 24h`],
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
  assert.deepEqual(buildUiState(db, input({ dayStart })).missions[0].actions.map((a) => a.id), ["handoff", "pass", "pause"]);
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

test("a state over the byte cap drops missions from the end and counts them in more_missions", () => {
  const db = fresh();
  for (let i = 0; i < 5; i++) seedMission(db, { mission_id: missionIdFor(`bytes:${i}`), title: `relay-bytes-${i}`, updated_at: NOW - i * MIN });
  const s = buildUiState(db, input());
  assert.equal(s.missions.length, 5);
  const one = uiStateBytes({ ...s, missions: s.missions.slice(0, 2) });
  const capped = capUiState(structuredClone(s), one);
  assert.deepEqual(capped.missions.map((m) => m.title), ["relay-bytes-0", "relay-bytes-1"]);
  assert.equal(capped.more_missions, 3);
  assert.ok(uiStateBytes(capped) <= one + 2);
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

test("warnings: guardrails off says the guardrail rules are not enforced", () => {
  const db = fresh();
  const s = buildUiState(db, input({ service: { guardrails: false, steering: true, wake: false } }));
  assert.deepEqual(s.warnings, [GUARDRAILS_OFF_WARNING]);
  assert.match(s.warnings[0], /not enforced/);
  assert.equal(s.host.service.guardrails, false);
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

test("a mission's last edit and last check are read through an index on its own workstreams, not by walking the day's events", () => {
  // The perf bench (perf/mc-ui.bench.test.ts) times this; here the plan itself is checked, so a change that sends
  // these reads back to a ts-ordered index (which reads every edit in the window for a mission with none) fails on
  // any machine. The SQL is the one buildUiState prepares, caught as it is prepared on a fresh ledger.
  const db = fresh();
  for (let i = 0; i < 3; i++) {
    const id = missionIdFor(`plan:${i}`);
    seedMission(db, { mission_id: id, title: `relay-plan-${i}`, repo_root: `/synthetic/relay-plan-${i}`, updated_at: NOW - i * MIN });
    seedSession(db, { session_id: `ses_plan_${i}`, mission_id: id, repo_root: `/synthetic/relay-plan-${i}`, workstream_id: `relay-plan-${i}@main`, last_active_at: NOW - i * MIN });
    seedEvent(db, { ts: NOW - 10 * MIN, session_id: `ses_plan_${i}`, workstream_id: `relay-plan-${i}@main`, repo_root: `/synthetic/relay-plan-${i}`, kind: "file_edit", target: "src/a.ts" });
  }
  const prepared: string[] = [];
  const prepare = db.prepare.bind(db);
  (db as { prepare: (sql: string) => ReturnType<Db["prepare"]> }).prepare = (sql: string) => {
    prepared.push(sql);
    return prepare(sql);
  };
  buildUiState(db, input());
  const reads = prepared.filter((q) => /FROM exec_events WHERE workstream_id IN \(SELECT DISTINCT workstream_id FROM sessions WHERE mission_id = \?\)/.test(q) && /ORDER BY/.test(q));
  assert.equal(reads.length, 2, "the last edit and the last check");
  const id = missionIdFor("plan:0");
  for (const q of reads) {
    const plan = (prepare(`EXPLAIN QUERY PLAN ${q}`).all(id, id, NOW - DAY, NOW + 1) as { detail: string }[]).map((r) => r.detail);
    const events = plan.filter((d) => /\bexec_events\b/.test(d));
    assert.equal(events.length, 1, plan.join(" | "));
    assert.match(events[0], /^SEARCH exec_events USING (COVERING )?INDEX \w+ \((workstream_id|session_id)=\?/, plan.join(" | "));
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
