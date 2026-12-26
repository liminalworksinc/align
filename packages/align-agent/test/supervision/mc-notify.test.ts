// The notification bus's delivery side (engine/notify.ts, PLAN PR 5 task 1) and quiet hours (engine/fleet.ts): dedupe
// and cooldowns, scrubbing, the desktop rate limit, On a Call, quiet hours (a range across midnight too), the
// status.json badge, open alerts, the queue index, and the rows PR 3 and PR 4 queue. Every mission, session, title,
// token-shaped string, recipient and home folder here is SYNTHETIC; nothing is shown on a desktop and nothing leaves
// the machine: the drain below only records what planDelivery decided, with a fake transport ref.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openPendingAction, type CheckResult } from "../../src/supervision/engine/actions.ts";
import { resetBreakerMemory } from "../../src/supervision/engine/breakers.ts";
import {
  AGENT_CALL_BODY, AGENT_CALL_TITLE, QUIET_HOURS_INVALID_TEXT, QUIET_HOURS_SAME_TEXT, afkHoldsAlerts, callHoldsAlerts, callOff, callOn, callStartedBy, localMinutes, parseQuietTime, quietHoursActive, quietHoursOf, readFleet,
  readQuietHours, setQuietHours,
} from "../../src/supervision/engine/fleet.ts";
import { enterAfk } from "../../src/supervision/engine/afk.ts";
import { ingestEvent, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import { PENDING_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import {
  DESKTOP_MAX_PER_HOUR, NEXT_QUEUED_AFTER_SQL, NEXT_QUEUED_SQL, NOTIFY_ERROR_MAX, OPEN_ALERTS_SQL, NOTIFY_EXPIRED_TEXT, NOTIFY_QUEUE_MAX_MS, TERMINAL_REF, ackNotifications,
  badgeLine, deliverTerminalRows, deliveryContext, desktopSentLastHour, enqueueNotification, expireNotifications, markFailed, markSent, markSuppressed,
  nextQueued, openAlerts, planDelivery, statusBadge, statusFile, type DeliveryContext, type NotifyInput,
} from "../../src/supervision/engine/notify.ts";
import { payloadSha256, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { locksCommand } from "../../src/supervision/locks-cli.ts";
import { layout } from "../../src/supervision/paths.ts";
import { MC_T0, seedPendingSend } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const NOW = MC_T0;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const posixOnly = { skip: process.platform === "win32" ? "file modes are POSIX" : false };

interface Row { notif_id: string; dedupe_key: string; channel: string; severity: string; status: string; title: string; body: string; error: string | null; ref: string | null; attempts: number; sent_at: number | null; card_json: string | null }
const rows = (db: Db, where = "1 = 1", ...args: (string | number)[]): Row[] =>
  (db.prepare(`SELECT notif_id, dedupe_key, channel, severity, status, title, body, error, ref, attempts, sent_at, card_json FROM notifications WHERE ${where} ORDER BY created_at, rowid`)
    .all(...args) as unknown as Row[]).map((r) => ({ ...r }));
const statusOf = (db: Db, key: string): Record<string, string> =>
  Object.fromEntries(rows(db, "dedupe_key = ?", key).map((r) => [r.channel, r.status === "suppressed" ? `suppressed:${r.error}` : r.status]));

function notice(over: Partial<NotifyInput> = {}): NotifyInput {
  return {
    dedupe_key: "brk:synthetic:1",
    source_type: "circuit_breaker",
    severity: "medium",
    title: "relay-refactor: a synthetic notice",
    body: "A synthetic body.",
    mission_id: "ms_0000aaaa0000aaaa",
    ...over,
  };
}

/**
 * One pass of the drain align-d runs (workers/watchdog.ts in production), with every outcome recorded and nothing
 * shown: desktop and slack rows get a fake ref, terminal rows go to the status.json badge (deliverTerminalRows).
 */
function drain(db: Db, home: string, now: number, ctx: Partial<DeliveryContext> = {}): { shown: string[]; held: string[]; badge: ReturnType<typeof deliverTerminalRows> } {
  const c: DeliveryContext = { ...deliveryContext(db, now, { localMinute: 12 * 60 }), ...ctx };
  const shown: string[] = [];
  const held: string[] = [];
  const terminal: string[] = [];
  for (const row of nextQueued(db, 500)) {
    const plan = planDelivery(db, row, c, now);
    if (plan.kind === "hold") held.push(row.notif_id);
    else if (plan.kind === "suppress") assert.equal(markSuppressed(db, row.notif_id, plan.reason, now), true);
    else if (row.channel === "terminal") terminal.push(row.notif_id);
    else {
      assert.equal(markSent(db, row.notif_id, `synthetic-${row.channel}-ref`, now), true);
      if (row.channel === "desktop") c.desktopSentLastHour++;
      shown.push(`${row.channel}:${row.dedupe_key}`);
    }
  }
  return { shown, held, badge: deliverTerminalRows(db, home, terminal, now) };
}

// ---- Queueing: dedupe, cooldowns, failed rows ---------------------------------------------------------------------

test("a notice is queued once per channel within its cooldown and again once the cooldown passes; a failed row never blocks", () => {
  const { db } = tmpDb();
  const first = enqueueNotification(db, notice(), NOW);
  assert.equal(first.queued.length, 2, "medium: desktop and terminal");
  assert.deepEqual(enqueueNotification(db, notice(), NOW + 29 * MIN), { queued: [], suppressed: true }, "within 30 minutes: deduped");
  assert.equal(enqueueNotification(db, notice(), NOW + 30 * MIN).queued.length, 2, "the medium cooldown passed");
  // High: 10 minutes. A row the drain suppressed still counts; a failed one does not.
  const high = notice({ dedupe_key: "brk:synthetic:high", severity: "high" });
  const [desk, term, slack] = enqueueNotification(db, high, NOW).queued;
  assert.ok(desk && term && slack);
  assert.equal(markSuppressed(db, slack, "channel_off", NOW), true);
  assert.equal(markFailed(db, desk, "the notifier exited with code 1", NOW), true);
  const again = enqueueNotification(db, high, NOW + MIN);
  assert.equal(again.queued.length, 1, "only the failed desktop row is queued again");
  assert.deepEqual(rows(db, "notif_id = ?", again.queued[0]).map((r) => r.channel), ["desktop"]);
  assert.equal(enqueueNotification(db, high, NOW + 10 * MIN).queued.length, 2, "10 minutes after the first rows: terminal and slack again");
  assert.equal(enqueueNotification(db, high, NOW + 11 * MIN).queued.length, 1, "10 minutes after the second desktop row: desktop again");
});

test("title, body, error and ref are scrubbed: no token, home folders as ~, no em dash, no bidi or escape characters", () => {
  const { db } = tmpDb();
  const before = process.env.HOME;
  process.env.HOME = "/Users/sampleuser";
  try {
    const token = `sk-ant-api03-${"A1b2C3d4".repeat(8)}`;
    const r = enqueueNotification(db, notice({
      severity: "high",
      title: `Deploy \u2014 failed \u202Egnp.exe with ${token}`,
      body: `See /Users/sampleuser/projects/relay/notes.md and /Users/otherperson/secret.txt\n\u001b[31mred\u001b[0m text \u2013 more, key ${token}`,
    }), NOW);
    assert.equal(r.queued.length, 3);
    const [row] = rows(db, "notif_id = ?", r.queued[0]);
    const text = `${row.title}\n${row.body}`;
    assert.doesNotMatch(text, /sk-ant/);
    assert.doesNotMatch(text, /[\u2013\u2014\u202E\u001b]/);
    assert.match(row.body, /See ~\/projects\/relay\/notes\.md/);
    assert.match(row.body, /\/Users\/<name>\/secret\.txt/);
    assert.doesNotMatch(text, /sampleuser|otherperson/);
    assert.match(row.title, /^Deploy, failed gnp\.exe with /);
    // The error a failed delivery stores is scrubbed and clipped too, and the ref of a sent row.
    assert.equal(markFailed(db, r.queued[0], `osascript said ${token} at /Users/sampleuser/x ${"z".repeat(400)}`, NOW), true);
    const [failed] = rows(db, "notif_id = ?", r.queued[0]);
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts, 1);
    assert.ok(failed.error!.length <= NOTIFY_ERROR_MAX, String(failed.error!.length));
    assert.doesNotMatch(failed.error!, /sk-ant|sampleuser/);
    assert.match(failed.error!, /^osascript said .* at ~\/x z+\.\.\.$/);
    assert.equal(markSent(db, r.queued[1], `ref \u2014 ${token}`, NOW + 1), true);
    const [sent] = rows(db, "notif_id = ?", r.queued[1]);
    assert.deepEqual([sent.status, sent.sent_at, sent.attempts], ["sent", NOW + 1, 1]);
    assert.doesNotMatch(String(sent.ref), /sk-ant|\u2014/);
  } finally {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  }
});

test("mark functions settle only queued rows; an unknown suppression reason throws; ack needs a filter", () => {
  const { db } = tmpDb();
  const [id] = enqueueNotification(db, notice({ severity: "low" }), NOW).queued;
  assert.throws(() => markSuppressed(db, id, "bored" as never, NOW), TypeError);
  assert.equal(rows(db)[0].status, "queued", "nothing written");
  assert.equal(markSent(db, id, null, NOW), true);
  assert.equal(markSent(db, id, "twice", NOW), false, "already sent");
  assert.equal(markFailed(db, id, "late", NOW), false);
  assert.equal(markSuppressed(db, id, "quiet_hours", NOW), false);
  assert.equal(markSent(db, "nt_0000000000000000", null, NOW), false, "no such row");
  assert.deepEqual([rows(db)[0].status, rows(db)[0].attempts, rows(db)[0].ref], ["sent", 1, null]);
  assert.equal(ackNotifications(db, {}, NOW), 0, "never everything");
  assert.equal(ackNotifications(db, { action_id: null, dedupe_key: "" }, NOW), 0);
});

// ---- Channels and delivery rules ----------------------------------------------------------------------------------

test("slack without a configured transport is suppressed channel_off at delivery; teams, telegram and webhook always are", () => {
  const { db, home } = tmpDb();
  enqueueNotification(db, notice({ dedupe_key: "brk:high", severity: "high" }), NOW);
  enqueueNotification(db, notice({ dedupe_key: "brk:other", channels: ["teams", "telegram", "webhook"] }), NOW);
  const r = drain(db, home, NOW);
  assert.deepEqual(r.shown, ["desktop:brk:high"]);
  assert.deepEqual(statusOf(db, "brk:high"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  assert.deepEqual(statusOf(db, "brk:other"), { teams: "suppressed:channel_off", telegram: "suppressed:channel_off", webhook: "suppressed:channel_off" });
  // With a transport, slack goes.
  enqueueNotification(db, notice({ dedupe_key: "brk:remote", severity: "high", channels: ["slack"] }), NOW + MIN);
  assert.deepEqual(drain(db, home, NOW + MIN, { remoteConfigured: true }).shown, ["slack:brk:remote"]);
  // No banner on this machine: desktop rows are suppressed, terminal still goes.
  enqueueNotification(db, notice({ dedupe_key: "brk:nobanner" }), NOW + 2 * MIN);
  drain(db, home, NOW + 2 * MIN, { desktopAvailable: false });
  assert.deepEqual(statusOf(db, "brk:nobanner"), { desktop: "suppressed:channel_off", terminal: "sent" });
});

test("desktop banners stop at 30 an hour (rate_limit) and go again once the hour has passed", () => {
  // The number the plan gives, written out: the rest of this test reads the constant on both sides.
  assert.equal(DESKTOP_MAX_PER_HOUR, 30);
  const { db, home } = tmpDb();
  for (let i = 0; i < DESKTOP_MAX_PER_HOUR + 2; i++) enqueueNotification(db, notice({ dedupe_key: `brk:cap:${i}`, channels: ["desktop"] }), NOW + i);
  const r = drain(db, home, NOW + MIN);
  assert.equal(r.shown.length, DESKTOP_MAX_PER_HOUR);
  assert.deepEqual(rows(db, "status = 'suppressed'").map((x) => [x.dedupe_key, x.error]), [[`brk:cap:${DESKTOP_MAX_PER_HOUR}`, "rate_limit"], [`brk:cap:${DESKTOP_MAX_PER_HOUR + 1}`, "rate_limit"]]);
  assert.equal(desktopSentLastHour(db, NOW + MIN), DESKTOP_MAX_PER_HOUR);
  // The ledger alone says the same when the drain gives no count.
  enqueueNotification(db, notice({ dedupe_key: "brk:cap:late", channels: ["desktop"] }), NOW + 30 * MIN);
  const [late] = nextQueued(db, 10);
  assert.deepEqual(planDelivery(db, late, { onCall: false, quietNow: false }, NOW + 30 * MIN), { kind: "suppress", reason: "rate_limit" });
  assert.deepEqual(planDelivery(db, late, { onCall: false, quietNow: false }, NOW + MIN + HOUR), { kind: "deliver" }, "an hour after they were sent");
});

test("the hourly cap never drops a high banner, and high banners do not use the cap up", () => {
  const { db, home } = tmpDb();
  // Thirty medium banners (what an agent's own watches can produce in a few minutes) use the hour up.
  for (let i = 0; i < DESKTOP_MAX_PER_HOUR; i++) enqueueNotification(db, notice({ dedupe_key: `watch:cap:${i}`, source_type: "watch", channels: ["desktop"] }), NOW + i);
  assert.equal(drain(db, home, NOW + MIN).shown.length, DESKTOP_MAX_PER_HOUR);
  // A high notice queued on the desktop alone in the same hour is still shown, by the drain and by the ledger alone.
  enqueueNotification(db, notice({ dedupe_key: "remote:approvers", source_type: "attention", severity: "high", channels: ["desktop"] }), NOW + 2 * MIN);
  const [high] = nextQueued(db, 10);
  assert.deepEqual(planDelivery(db, high, { onCall: false, quietNow: false }, NOW + 2 * MIN), { kind: "deliver" });
  assert.deepEqual(planDelivery(db, high, { onCall: false, quietNow: false, desktopSentLastHour: DESKTOP_MAX_PER_HOUR + 5 }, NOW + 2 * MIN), { kind: "deliver" });
  assert.deepEqual(drain(db, home, NOW + 3 * MIN).shown, ["desktop:remote:approvers"]);
  assert.deepEqual(statusOf(db, "remote:approvers"), { desktop: "sent" });
  // A medium one is still dropped, and the high banner that was sent is not counted against the cap.
  assert.equal(desktopSentLastHour(db, NOW + 3 * MIN), DESKTOP_MAX_PER_HOUR);
  enqueueNotification(db, notice({ dedupe_key: "watch:cap:late", source_type: "watch", channels: ["desktop"] }), NOW + 4 * MIN);
  drain(db, home, NOW + 5 * MIN);
  assert.deepEqual(statusOf(db, "watch:cap:late"), { desktop: "suppressed:rate_limit" });

  // The other way round: any number of high banners leaves the whole hour to medium and low ones.
  const other = tmpDb();
  for (let i = 0; i < DESKTOP_MAX_PER_HOUR + 3; i++) enqueueNotification(other.db, notice({ dedupe_key: `lock_watch:${i}`, source_type: "attention", severity: "high", channels: ["desktop"] }), NOW + i);
  for (let pass = 1; pass <= 4; pass++) drain(other.db, other.home, NOW + pass * MIN);
  assert.equal(rows(other.db, "status = 'sent'").length, DESKTOP_MAX_PER_HOUR + 3);
  assert.equal(desktopSentLastHour(other.db, NOW + 5 * MIN), 0);
  enqueueNotification(other.db, notice({ dedupe_key: "brk:after", channels: ["desktop"] }), NOW + 6 * MIN);
  assert.deepEqual(drain(other.db, other.home, NOW + 7 * MIN).shown, ["desktop:brk:after"]);
});

test("On a Call: desktop and terminal rows of medium and low are suppressed while slack still goes; a high row is held and goes once the call ends", () => {
  const { db, home } = tmpDb();
  assert.deepEqual(callOn(db, home, NOW, "human_cli", "darwin").paused, []);
  assert.equal(readFleet(db).on_a_call, true);
  enqueueNotification(db, notice({ dedupe_key: "brk:medium", channels: ["desktop", "terminal", "slack"] }), NOW + MIN);
  enqueueNotification(db, notice({ dedupe_key: "verify:low", source_type: "attention", severity: "low", channels: ["desktop", "terminal"] }), NOW + MIN);
  enqueueNotification(db, notice({ dedupe_key: "lock_watch:high", source_type: "attention", severity: "high" }), NOW + MIN);
  const during = drain(db, home, NOW + 2 * MIN, { remoteConfigured: true });
  assert.deepEqual(during.shown.sort(), ["slack:brk:medium", "slack:lock_watch:high"]);
  assert.deepEqual(statusOf(db, "brk:medium"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call", slack: "sent" });
  assert.deepEqual(statusOf(db, "verify:low"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call" });
  assert.deepEqual(statusOf(db, "lock_watch:high"), { desktop: "queued", terminal: "queued", slack: "sent" });
  assert.equal(during.held.length, 2);
  assert.equal(during.badge.badge.high, 1, "a held high row is counted on the badge during the call: a count, no title");
  assert.equal(during.badge.badge.line, "Align: 1 high alert.");
  // Still held on the next pass during the call.
  assert.equal(drain(db, home, NOW + 5 * MIN, { remoteConfigured: true }).held.length, 2);
  callOff(db, home, NOW + 10 * MIN);
  const after = drain(db, home, NOW + 11 * MIN, { remoteConfigured: true });
  assert.deepEqual(after.shown, ["desktop:lock_watch:high"]);
  assert.deepEqual(statusOf(db, "lock_watch:high"), { desktop: "sent", terminal: "sent", slack: "sent" });
  assert.equal(after.badge.badge.high, 1);
  assert.deepEqual(after.badge.sent.length, 1);
  assert.equal(rows(db, "dedupe_key = 'lock_watch:high' AND channel = 'terminal'")[0].ref, TERMINAL_REF);
});

test("a call an agent's shell turned on pauses sessions but holds and drops no notice, and the person is told once; a call the person turns on holds", () => {
  const { db, home } = tmpDb();
  callOn(db, home, NOW, "agent_cli", "darwin");
  assert.equal(readFleet(db).on_a_call, true);
  assert.equal(callStartedBy(db), "agent_cli");
  assert.equal(callHoldsAlerts(db), false);
  // The person hears about the call itself, at once, on the desktop and on the badge.
  assert.deepEqual(rows(db).map((r) => [r.dedupe_key, r.channel, r.severity, r.title, r.body]), [
    [`fleet:agent_call:${NOW}`, "desktop", "high", AGENT_CALL_TITLE, AGENT_CALL_BODY],
    [`fleet:agent_call:${NOW}`, "terminal", "high", AGENT_CALL_TITLE, AGENT_CALL_BODY],
  ]);
  // What the agent does next (a lock row a script changed, say) reaches the person as if no call were on.
  enqueueNotification(db, notice({ dedupe_key: "lock_watch:high", source_type: "attention", severity: "high" }), NOW + MIN);
  enqueueNotification(db, notice({ dedupe_key: "brk:medium", channels: ["desktop", "terminal"] }), NOW + MIN);
  const during = drain(db, home, NOW + 2 * MIN);
  assert.deepEqual(during.shown.sort(), ["desktop:brk:medium", `desktop:fleet:agent_call:${NOW}`, "desktop:lock_watch:high"]);
  assert.equal(during.held.length, 0);
  assert.deepEqual(statusOf(db, "lock_watch:high"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  assert.deepEqual(statusOf(db, "brk:medium"), { desktop: "sent", terminal: "sent" });
  assert.equal(during.badge.badge.high, 2);
  assert.deepEqual(planDelivery(db, { channel: "desktop", severity: "high" }, {}, NOW + 2 * MIN), { kind: "deliver" }, "the ledger alone says the same");
  // The agent asking again during its own call adds no second notice and gains no hold.
  callOn(db, home, NOW + 3 * MIN, "agent_cli", "darwin");
  assert.equal(rows(db, "dedupe_key LIKE 'fleet:agent_call:%'").length, 2);
  assert.equal(callHoldsAlerts(db), false);

  // The person turns the call on themselves: now it is theirs and it holds. An agent's later call on changes nothing.
  callOn(db, home, NOW + 4 * MIN, "human_cli", "darwin");
  assert.equal(callStartedBy(db), "human_cli");
  assert.equal(callHoldsAlerts(db), true);
  callOn(db, home, NOW + 5 * MIN, "agent_cli", "darwin");
  assert.equal(callStartedBy(db), "human_cli");
  enqueueNotification(db, notice({ dedupe_key: "lock_watch:second", source_type: "attention", severity: "high", channels: ["desktop", "terminal"] }), NOW + 6 * MIN);
  const held = drain(db, home, NOW + 7 * MIN);
  assert.deepEqual(held.shown, []);
  assert.equal(held.held.length, 2);
  assert.equal(held.badge.badge.high, 3, "held, and counted");
  // Ending the call forgets who started it.
  callOff(db, home, NOW + 8 * MIN);
  assert.equal(callStartedBy(db), null);
  assert.equal(callHoldsAlerts(db), false);
  // A call row with no recorded starter (a ledger from before the column, or a row a script wrote) holds nothing.
  db.prepare("UPDATE fleet_state SET on_a_call = 1, on_a_call_since = ?, on_a_call_by = NULL WHERE id = 1").run(NOW + 9 * MIN);
  assert.equal(callHoldsAlerts(db), false);
  assert.deepEqual(planDelivery(db, { channel: "terminal", severity: "high" }, {}, NOW + 9 * MIN), { kind: "deliver" });
});

test("quiet hours: parsed and checked in local minutes, a range may cross midnight, the start is in and the end is out", () => {
  assert.equal(parseQuietTime("22:00"), 22 * 60);
  assert.equal(parseQuietTime("7:05"), 7 * 60 + 5);
  for (const bad of ["24:00", "23:60", "7", "07:5", "", "ab:cd", null, 5]) assert.equal(parseQuietTime(bad), null, String(bad));
  const night = { start: "22:00", end: "07:00" };
  for (const [m, quiet] of [[21 * 60 + 59, false], [22 * 60, true], [23 * 60 + 59, true], [0, true], [6 * 60 + 59, true], [7 * 60, false], [12 * 60, false]] as const) {
    assert.equal(quietHoursActive(night, m), quiet, `22:00-07:00 at minute ${m}`);
  }
  const lunch = JSON.stringify({ start: "12:00", end: "13:30" });
  for (const [m, quiet] of [[11 * 60 + 59, false], [12 * 60, true], [13 * 60 + 29, true], [13 * 60 + 30, false], [23 * 60, false]] as const) {
    assert.equal(quietHoursActive(lunch, m), quiet, `12:00-13:30 at minute ${m}`);
  }
  assert.equal(quietHoursActive(night, 24 * 60 + 30), true, "minutes past a day wrap");
  for (const none of [null, undefined, "", "{not json", JSON.stringify({ start: "22:00" }), JSON.stringify({ start: "08:00", end: "08:00" })]) {
    assert.equal(quietHoursActive(none as string | null, 23 * 60), false, String(none));
  }
  assert.deepEqual(quietHoursOf({ start: "7:00", end: "9:30" }), { start: "07:00", end: "09:30" });
  const d = new Date(2026, 10, 20, 22, 15);
  assert.equal(localMinutes(d.getTime()), 22 * 60 + 15, "local time of this process");
});

test("setQuietHours is the only writer of quiet_hours_json: it validates, stores HH:MM, and clears with null", () => {
  const { db } = tmpDb();
  assert.equal(readQuietHours(db), null);
  assert.throws(() => setQuietHours(db, { start: "24:00", end: "07:00" }, NOW), { message: QUIET_HOURS_INVALID_TEXT });
  assert.throws(() => setQuietHours(db, { start: "22:00", end: "22:00" }, NOW), { message: QUIET_HOURS_SAME_TEXT });
  assert.equal(db.prepare("SELECT quiet_hours_json AS v FROM fleet_state WHERE id = 1").get()?.v ?? null, null, "nothing written on a refusal");
  assert.deepEqual(setQuietHours(db, { start: "22:00", end: "7:00" }, NOW), { start: "22:00", end: "07:00" });
  const row = { ...(db.prepare("SELECT on_a_call, quiet_hours_json, updated_at FROM fleet_state WHERE id = 1").get() as object) };
  assert.deepEqual(row, { on_a_call: 0, quiet_hours_json: "{\"start\":\"22:00\",\"end\":\"07:00\"}", updated_at: NOW });
  assert.deepEqual(readQuietHours(db), { start: "22:00", end: "07:00" });
  // A call keeps the quiet hours, and the quiet hours keep the call.
  callOn(db, null, NOW + MIN, "human_cli", "darwin");
  assert.deepEqual(readQuietHours(db), { start: "22:00", end: "07:00" });
  setQuietHours(db, { start: "21:30", end: "06:00" }, NOW + 2 * MIN);
  assert.equal(readFleet(db).on_a_call, true);
  assert.equal(setQuietHours(db, null, NOW + 3 * MIN), null);
  assert.equal(readQuietHours(db), null);
});

test("quiet hours suppress desktop rows of medium and low only; a high row always shows, and the terminal badge is not affected", () => {
  const { db, home } = tmpDb();
  setQuietHours(db, { start: "22:00", end: "07:00" }, NOW);
  enqueueNotification(db, notice({ dedupe_key: "brk:medium" }), NOW);
  enqueueNotification(db, notice({ dedupe_key: "brk:low", severity: "low", channels: ["desktop", "terminal"] }), NOW);
  enqueueNotification(db, notice({ dedupe_key: "brk:high", severity: "high" }), NOW);
  const ctx = deliveryContext(db, NOW, { localMinute: 23 * 60 + 30 });
  assert.equal(ctx.quietNow, true);
  const r = drain(db, home, NOW, ctx);
  assert.deepEqual(r.shown, ["desktop:brk:high"]);
  assert.deepEqual(statusOf(db, "brk:medium"), { desktop: "suppressed:quiet_hours", terminal: "sent" });
  assert.deepEqual(statusOf(db, "brk:low"), { desktop: "suppressed:quiet_hours", terminal: "sent" });
  assert.deepEqual(statusOf(db, "brk:high"), { desktop: "sent", terminal: "sent", slack: "suppressed:channel_off" });
  // Outside the hours (09:00 local) a medium desktop row shows; without a context the ledger is read at `now`.
  enqueueNotification(db, notice({ dedupe_key: "brk:morning" }), NOW + MIN);
  assert.equal(deliveryContext(db, NOW + MIN, { localMinute: 9 * 60 }).quietNow, false);
  assert.deepEqual(drain(db, home, NOW + MIN, deliveryContext(db, NOW + MIN, { localMinute: 9 * 60 })).shown, ["desktop:brk:morning"]);
});

test("align fleet quiet-hours: a range and off need a person (no approval window); a bad range is a usage error", async () => {
  const root = fs.realpathSync(tmpDir("align-mc-notify-"));
  const sup = path.join(root, ".align-local");
  fs.mkdirSync(sup, { mode: 0o700 });
  const env = { HOME: root, ALIGN_HOME: sup };
  const run = async (args: string[], personPresent: boolean) => {
    const o = { out: "", err: "" };
    const code = await locksCommand("fleet", args, env, { out: (t) => void (o.out += t), err: (t) => void (o.err += t), personPresent, now: () => NOW });
    return { code, ...o };
  };
  const agent = await run(["quiet-hours", "22:00-07:00"], false);
  assert.equal(agent.code, 1);
  assert.equal(agent.err, "align: align fleet quiet-hours can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assert.equal(fs.existsSync(path.join(sup, "align.db")), false, "a refusal creates no ledger");
  for (const bad of [["25:00-07:00"], ["22:00"], ["22-07"], []]) {
    const r = await run(["quiet-hours", ...bad], true);
    assert.equal(r.code, 2, bad.join(" "));
    assert.match(r.err, /^align: align fleet quiet-hours takes a range/);
    assert.match(r.err, /\n {2}align fleet quiet-hours <HH:MM>-<HH:MM>\|off\n/, "the usage line");
  }
  assert.equal((await run(["quiet-hours", "08:00-08:00"], true)).code, 2);
  const set = await run(["quiet-hours", "22:00-7:00"], true);
  assert.equal(set.code, 0, set.err);
  assert.equal(set.out, "Quiet hours set: 22:00 to 07:00, local time, across midnight. Align shows no desktop notice of medium or low importance then; high ones always show.\n");
  assert.match((await run(["status"], false)).out, /\nQuiet hours: 22:00 to 07:00, local time\.\n$/);
  const agentOff = await run(["quiet-hours", "off"], false);
  assert.deepEqual([agentOff.code, agentOff.out], [1, ""]);
  assert.match(agentOff.err, /^align: align fleet quiet-hours can only be run by a person/);
  assert.match((await run(["status"], false)).out, /Quiet hours: 22:00 to 07:00/, "an agent's off changed nothing");
  const off = await run(["quiet-hours", "off"], true);
  assert.deepEqual([off.code, off.out], [0, "Quiet hours off (they were 22:00 to 07:00). Desktop notices show at any hour again.\n"]);
  assert.equal((await run(["quiet-hours", "off"], true)).out, "No quiet hours were set.\n");
  assert.doesNotMatch((await run(["status"], false)).out, /Quiet hours/);
});

// ---- The status badge ---------------------------------------------------------------------------------------------

test("status.json: exactly v, needs_call, high, updated_at and line, 0600, plain text, written only when it changes", posixOnly, () => {
  const { db, home } = tmpDb();
  const file = statusFile(home);
  assert.equal(file, path.join(home, "status.json"));
  assert.equal(file, layout(home).status, "the badge file is the layout's status path");
  const empty = statusBadge(db, home, NOW);
  assert.equal(empty.written, true);
  assert.equal(fs.readFileSync(file, "utf8"), `{"v":1,"needs_call":0,"high":0,"updated_at":${NOW},"line":"Align: nothing needs you."}\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(statusBadge(db, home, NOW + MIN), { badge: empty.badge, written: false, file }, "no change, no write");
  // A held send waiting for approval and a prompted failover need the person's call; high alerts count once per notice.
  seedPendingSend(db, { ts: NOW + MIN });
  seedPendingSend(db, { ts: NOW + MIN - PENDING_TTL_MS - 1 });
  db.prepare("INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, to_harness, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'prompted', ?)")
    .run("fo_0000000000000001", "ms_0000aaaa0000aaaa", "ses_synthetic_fo", "claude-code", "codex", "usage_limit", NOW + MIN);
  const token = `ghp_${"Z9y8X7w6".repeat(5)}`;
  enqueueNotification(db, notice({ dedupe_key: "brk:hi:1", severity: "high", title: `Token ${token} at /Users/sampleuser` }), NOW + MIN);
  enqueueNotification(db, notice({ dedupe_key: "brk:hi:2", severity: "high" }), NOW + MIN);
  enqueueNotification(db, notice({ dedupe_key: "brk:medium" }), NOW + MIN);
  const b = drain(db, home, NOW + 2 * MIN).badge;
  assert.equal(b.written, true);
  const text = fs.readFileSync(file, "utf8");
  const json = JSON.parse(text);
  assert.deepEqual(Object.keys(json), ["v", "needs_call", "high", "updated_at", "line"]);
  assert.deepEqual(json, { v: 1, needs_call: 2, high: 2, updated_at: NOW + 2 * MIN, line: "Align: 2 need your call, 2 high alerts." });
  assert.doesNotMatch(text, /ghp_|sk-|sampleuser|[\u2013\u2014]/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Acknowledged notices leave the count; the badge is rewritten because it changed.
  assert.equal(ackNotifications(db, { dedupe_key: "brk:hi:1" }, NOW + 3 * MIN), 3);
  const acked = statusBadge(db, home, NOW + 3 * MIN);
  assert.deepEqual([acked.written, acked.badge.high, acked.badge.line], [true, 1, "Align: 2 need your call, 1 high alert."]);
  // Past 24 hours nothing is counted.
  assert.deepEqual(statusBadge(db, home, NOW + 2 * MIN + DAY).badge.line, "Align: nothing needs you.");
  // A badge file someone made world-readable, or broke, is replaced.
  fs.chmodSync(file, 0o644);
  assert.equal(statusBadge(db, home, NOW + 2 * MIN + DAY).written, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "not json");
  fs.chmodSync(file, 0o600);
  assert.equal(statusBadge(db, home, NOW + 2 * MIN + DAY).written, true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).v, 1);
  assert.equal(badgeLine({ needs_call: 1, high: 0 }), "Align: 1 needs your call.");
  assert.equal(badgeLine({ needs_call: 0, high: 1 }), "Align: 1 high alert.");
  assert.equal(fs.readdirSync(home).filter((f) => f.endsWith(".tmp")).length, 0, "no temporary file left");
});

// ---- Open alerts and the queue ------------------------------------------------------------------------------------

test("openAlerts: one entry per notice, newest first, unacknowledged and from the last 24 hours, scrubbed", () => {
  const { db } = tmpDb();
  const before = process.env.HOME;
  process.env.HOME = "/Users/sampleuser";
  try {
    enqueueNotification(db, notice({ dedupe_key: "brk:old", severity: "high" }), NOW - DAY - 1);
    enqueueNotification(db, notice({ dedupe_key: "brk:a", severity: "high", title: "First \u2014 /Users/sampleuser/a" }), NOW - HOUR);
    enqueueNotification(db, notice({ dedupe_key: "brk:b", severity: "low", action_id: "ea_000000000001" }), NOW - MIN);
    enqueueNotification(db, notice({ dedupe_key: "brk:c" }), NOW - 2 * MIN);
    // A raw row written before scrubbing existed would still be cleaned on the way out.
    db.prepare("UPDATE notifications SET body = ? WHERE dedupe_key = 'brk:c'").run(`leaked sk-ant-api03-${"Q".repeat(40)} \u2014 end`);
    const a = openAlerts(db, NOW, 10);
    assert.deepEqual(a.map((x) => [x.dedupe_key, x.channels]), [["brk:b", ["terminal"]], ["brk:c", ["desktop", "terminal"]], ["brk:a", ["desktop", "terminal", "slack"]]]);
    assert.equal(a[2].title, "First, ~/a");
    assert.doesNotMatch(a[1].body, /sk-ant|\u2014/);
    assert.equal(a[0].action_id, "ea_000000000001");
    assert.match(a[0].notif_id, /^nt_[0-9a-f]{16}$/);
    assert.equal(openAlerts(db, NOW, 1).length, 1);
    assert.equal(ackNotifications(db, { action_id: "ea_000000000001" }, NOW), 1);
    assert.deepEqual(openAlerts(db, NOW, 10).map((x) => x.dedupe_key), ["brk:c", "brk:a"]);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${OPEN_ALERTS_SQL}`).all(NOW - DAY, 10).map((r) => String((r as { detail: string }).detail)).join("\n");
    assert.match(plan, /SEARCH notifications USING INDEX notifications_open \(created_at>\?\)/, plan);
    assert.doesNotMatch(plan, /notifications_dedupe/, plan);
  } finally {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  }
});

test("nextQueued: queued rows oldest first through index notifications_queue, with a cursor past held rows; an acked row is not delivered", () => {
  const { db, home } = tmpDb();
  for (const sql of [NEXT_QUEUED_SQL, NEXT_QUEUED_AFTER_SQL]) {
    const args = sql === NEXT_QUEUED_SQL ? [10] : [NOW, 1, 10];
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String((r as { detail: string }).detail)).join("\n");
    assert.match(plan, /USING INDEX notifications_queue/, plan);
    assert.doesNotMatch(plan, /USE TEMP B-TREE/, plan);
  }
  enqueueNotification(db, notice({ dedupe_key: "brk:2", severity: "low" }), NOW + 2);
  enqueueNotification(db, notice({ dedupe_key: "brk:1", severity: "low" }), NOW + 1);
  enqueueNotification(db, notice({ dedupe_key: "brk:3", severity: "low" }), NOW + 2);
  const all = nextQueued(db, 10);
  assert.deepEqual(all.map((r) => r.dedupe_key), ["brk:1", "brk:2", "brk:3"]);
  assert.deepEqual(nextQueued(db, 1).map((r) => r.dedupe_key), ["brk:1"]);
  assert.deepEqual(nextQueued(db, 10, all[1]).map((r) => r.dedupe_key), ["brk:3"]);
  markSent(db, all[0].notif_id, null, NOW + 3);
  assert.deepEqual(nextQueued(db, 10).map((r) => r.dedupe_key), ["brk:2", "brk:3"]);
  assert.equal(ackNotifications(db, { dedupe_key: "brk:2" }, NOW + 4), 1);
  drain(db, home, NOW + 5);
  assert.deepEqual(statusOf(db, "brk:2"), { terminal: "suppressed:acked" });
  assert.deepEqual(statusOf(db, "brk:3"), { terminal: "sent" });
});

test("a row still queued 7 days later fails (a high row held by a call left on); the same notice may then be queued again", () => {
  const { db, home } = tmpDb();
  callOn(db, home, NOW, "human_cli", "darwin");
  enqueueNotification(db, notice({ dedupe_key: "lock_watch:held", severity: "high", channels: ["desktop"] }), NOW);
  assert.equal(drain(db, home, NOW + MIN).held.length, 1);
  assert.equal(expireNotifications(db, NOW + NOTIFY_QUEUE_MAX_MS), 0, "exactly 7 days: still queued");
  assert.equal(expireNotifications(db, NOW + NOTIFY_QUEUE_MAX_MS + 1), 1);
  assert.deepEqual(rows(db).map((r) => [r.status, r.error]), [["failed", NOTIFY_EXPIRED_TEXT]]);
  assert.equal(enqueueNotification(db, notice({ dedupe_key: "lock_watch:held", severity: "high", channels: ["desktop"] }), NOW + NOTIFY_QUEUE_MAX_MS + 2).queued.length, 1);
});

// ---- Rows PR 3 and PR 4 queue -------------------------------------------------------------------------------------

test("rows PR 3 and PR 4 queue plan to deliver unchanged: a held send's desktop card, breaker notices, a checks-pass notice", () => {
  const { db, home } = tmpDb();
  // A held send (actions.ts): high, desktop only, with an approve and deny card.
  const call = {
    class: "send", channel: "email", operation: "send_message", source: "mcp", server: "synthetic_gmail", tool: "send_message",
    recipient_or_target: "person@example.test", subject_or_summary: "Weekly status (synthetic)", texts: ["Synthetic body text."],
    args: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text." }, confidence: "high", force: false, remote: null, branch: null,
  } as unknown as OutboundCall;
  const checks: CheckResult[] = [{ check: "secrets", result: "pass" }];
  const held = openPendingAction(db, {
    session_id: "ses_synthetic_hold", harness: "claude-code", mission_id: "ms_0000aaaa0000aaaa", call_id: "call_synthetic_1",
    call: { ...call, payload_sha256: payloadSha256(call) }, checks, reason: "require_approval_external_send",
  }, NOW, "darwin");
  const hold = rows(db, "dedupe_key = ?", `ea:${held.action_id}`);
  assert.deepEqual(hold.map((r) => [r.channel, r.severity]), [["desktop", "high"]]);
  const card = hold[0].card_json;
  assert.match(String(card), /"buttons":\[\{"id":"approve","label":"Approve"\},\{"id":"deny","label":"Deny"\}\]/);
  assert.match(hold[0].body, /person@example\.test/, "the recipient stays in the local text");
  // Breaker notices (breakers.ts through ingest): a nudge (medium) and an alert (high), no channel named.
  resetBreakerMemory();
  for (let i = 1; i <= 6; i++) {
    ingestEvent(db, {
      ts: NOW + i * 1000, session_id: "ses_synthetic_thrash", harness: "codex", repo_root: "/synthetic/relay-refactor", git_branch: "main",
      kind: "file_edit", target: "/synthetic/relay-refactor/src/core.ts", status: "ok",
    } as ExecEventInput, NOW + i * 1000);
  }
  const breaker = rows(db, "dedupe_key LIKE 'brk:%'");
  assert.deepEqual(breaker.map((r) => `${r.severity}:${r.channel}`).sort(), ["high:desktop", "high:slack", "high:terminal", "medium:desktop", "medium:terminal"]);
  // A checks-pass notice (verify-gate.ts passGate): attention, low, no channel named, so the terminal only.
  enqueueNotification(db, { source_type: "attention", severity: "low", dedupe_key: "verify:ms_0000aaaa0000aaaa:42", mission_id: "ms_0000aaaa0000aaaa", title: "relay-refactor: checks pass", body: "`npm test` passed at 10:00 after the latest edits." }, NOW + 7000);
  assert.deepEqual(rows(db, "dedupe_key LIKE 'verify:%'").map((r) => r.channel), ["terminal"]);
  const r = drain(db, home, NOW + 8000);
  assert.equal(r.held.length, 0);
  assert.deepEqual(rows(db, "status = 'suppressed'").map((x) => `${x.channel}:${x.error}`), ["slack:channel_off"], "only slack without a transport");
  assert.equal(rows(db, "status = 'sent'").length, rows(db).length - 1);
  assert.equal(rows(db, "dedupe_key = ?", `ea:${held.action_id}`)[0].card_json, card, "the card is delivered as it was queued");
  assert.deepEqual(r.badge.badge, { ...r.badge.badge, needs_call: 1, high: 1 }, "the held send needs a call; the breaker alert is the high one");
});

test("P1 #7 & Gap #13: AFK suppresses low/medium Slack alerts while delivering high blockers, and auto-expires at --until without align back", () => {
  const { db, home } = tmpDb();
  const afkUntil = NOW + HOUR;
  enterAfk(db, { actor: "human_cli", home, duration_ms: HOUR, now: NOW, platform: "darwin" });

  // While AFK is active: desktop/terminal low/medium suppressed, high held; Slack low/medium suppressed, high delivered.
  const activeAt = NOW + 10 * MIN;
  assert.equal(afkHoldsAlerts(db, activeAt), true);
  const activeCtx = deliveryContext(db, activeAt, { remoteConfigured: true, localMinute: 12 * 60 });
  assert.equal(activeCtx.onCall, true);
  assert.equal(activeCtx.afkHolds, true);

  enqueueNotification(db, notice({ dedupe_key: "afk:low", severity: "low", channels: ["desktop", "terminal", "slack"] }), activeAt);
  enqueueNotification(db, notice({ dedupe_key: "afk:med", severity: "medium", channels: ["desktop", "terminal", "slack"] }), activeAt);
  enqueueNotification(db, notice({ dedupe_key: "afk:high", severity: "high", channels: ["desktop", "terminal", "slack"] }), activeAt);

  const during = drain(db, home, activeAt + 1_000, { remoteConfigured: true });
  assert.deepEqual(during.shown, ["slack:afk:high"]);
  assert.deepEqual(statusOf(db, "afk:low"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call", slack: "suppressed:on_a_call" });
  assert.deepEqual(statusOf(db, "afk:med"), { desktop: "suppressed:on_a_call", terminal: "suppressed:on_a_call", slack: "suppressed:on_a_call" });
  assert.deepEqual(statusOf(db, "afk:high"), { desktop: "queued", terminal: "queued", slack: "sent" });
  assert.equal(during.held.length, 2);

  // Direct planDelivery check without pre-built context also respects `now` and AFK Slack suppression.
  assert.deepEqual(planDelivery(db, { channel: "slack", severity: "low" }, { remoteConfigured: true }, activeAt), { kind: "suppress", reason: "on_a_call" });
  assert.deepEqual(planDelivery(db, { channel: "slack", severity: "medium" }, { remoteConfigured: true }, activeAt), { kind: "suppress", reason: "on_a_call" });
  assert.deepEqual(planDelivery(db, { channel: "slack", severity: "high" }, { remoteConfigured: true }, activeAt), { kind: "deliver" });

  // Once --until expires (even without `align back`): desktop, terminal, and Slack ALL resume delivering automatically!
  const expiredAt = afkUntil;
  assert.equal(afkHoldsAlerts(db, expiredAt), false);
  const expiredCtx = deliveryContext(db, expiredAt, { remoteConfigured: true, localMinute: 12 * 60 });
  assert.equal(expiredCtx.onCall, false);
  assert.equal(expiredCtx.afkHolds, false);
  assert.deepEqual(planDelivery(db, { channel: "desktop", severity: "low" }, {}, expiredAt), { kind: "deliver" });
  assert.deepEqual(planDelivery(db, { channel: "slack", severity: "medium" }, { remoteConfigured: true }, expiredAt), { kind: "deliver" });

  enqueueNotification(db, notice({ dedupe_key: "afk:after-expiry", severity: "medium", channels: ["desktop", "terminal", "slack"] }), expiredAt + 1_000);
  const after = drain(db, home, expiredAt + 2_000, { remoteConfigured: true });
  assert.deepEqual(after.shown.sort(), ["desktop:afk:after-expiry", "desktop:afk:high", "slack:afk:after-expiry"]);
  assert.deepEqual(statusOf(db, "afk:after-expiry"), { desktop: "sent", terminal: "sent", slack: "sent" });
  assert.deepEqual(statusOf(db, "afk:high"), { desktop: "sent", terminal: "sent", slack: "sent" });
});
