// Notifications: the one module that writes the `notifications` table (schema.ts, B3). PR 3 queues rows (approval
// holds, circuit breakers, the lock watch); PR 5 adds the delivery side here: which queued rows go out, which are held
// or suppressed, and the status.json badge. Nothing in this file shows a banner or reaches the network: align-d's
// drain loop (workers/watchdog.ts) asks planDelivery about each queued row, shows desktop rows through the platform
// notifier (re-exported below as notifyPortFor), posts remote rows through the configured transport, and records the
// outcome with markSent, markFailed or markSuppressed.
//
// Queueing. One notice can go to several channels, one row per channel. When the caller names no channel, the
// severity picks them (DEFAULT_NOTIFY_CHANNELS): high to desktop, terminal and slack; medium to desktop and terminal;
// low to terminal. A slack row is queued whether or not Slack is set up: whether a transport exists is decided at
// delivery (planDelivery suppresses the row with channel_off), because queueing runs inside hook and ingest
// transactions and does no file I/O. A notice is not queued again on a channel while an earlier row with the same
// dedupe key on that channel is queued, sent or suppressed and younger than the cooldown (10 minutes high, 30 medium,
// 2 hours low); a failed row does not count, so a source that failed to deliver tries again on its next pass.
//
// Text. Title and body are stripped of escape, control and invisible characters, scrubbed of secrets (redactSecrets),
// home folders are shown as ~ and other accounts' names as <name>, and em and en dashes are replaced, before they are
// stored: a desktop banner can be on a shared screen. Email addresses stay (a held send names its recipient). Text that
// leaves the machine (a Slack card) is scrubbed again with scrubForRemote at delivery.
//
// Delivery rules (planDelivery, PLAN PR 5 task 1):
//   - desktop: at most DESKTOP_MAX_PER_HOUR (30) medium and low rows sent per hour, beyond that suppressed
//     (rate_limit); a high row is never counted against the cap or dropped by it;
//   - On a Call, when a person turned the call on (engine/fleet.ts callHoldsAlerts): desktop and terminal rows of
//     medium and low severity are suppressed (on_a_call); high ones are held queued until the call ends, then
//     delivered, and the badge counts them meanwhile. Slack rows still go. A call an agent's shell turned on pauses
//     sessions and changes no delivery;
//   - quiet hours (fleet_state.quiet_hours_json, engine/fleet.ts): desktop rows of medium and low severity are
//     suppressed (quiet_hours); high is never held back by quiet hours;
//   - terminal means the status.json badge (B6): a terminal row counts as delivered once a badge that includes it is
//     written (deliverTerminalRows);
//   - slack without a configured transport, and teams, telegram and webhook (no transport exists, D8), are suppressed
//     (channel_off). A notice someone acknowledged is not shown any more (acked).
//
// Queued rows that can never go (queued more than NOTIFY_QUEUE_MAX_MS, 7 days, for example a high row held by a call
// that was left on) are marked failed by expireNotifications, which compactor.ts pruneMissionControl runs; failed,
// sent and suppressed rows are deleted there after 30 days.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { writeFileAtomic } from "../../shared/fsx.ts";
import { stmt, tx, type Db } from "../db/open.ts";
import { layout } from "../paths.ts";
import { isPrivateFileStat } from "../platform/private-file.ts";
import { callHoldsAlerts, localMinutes, quietHoursActive, readQuietHours } from "./fleet.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { maskUser, pathContext, redactSecrets, replaceEmDashes, stripUnsafeText, type PathContext } from "./text-checks.ts";

// The desktop notifier, for align-d's drain loop and PR 6's platform ports (pr5.md:103). This module never runs it.
export { notifyPortFor, type NotifyPort } from "../platform/notify.ts";

export type NotifySource = "attention" | "watch" | "circuit_breaker" | "boundary_approval" | "resource_guard" | "daily_brief" | "failover" | "model_mismatch";
export type NotifyChannel = "desktop" | "slack" | "teams" | "telegram" | "terminal" | "webhook";
export interface CardSpec {
  action_kind: "external_action" | "failover" | "watch" | "relax" | "test";
  action_id: string;
  payload_sha256: string;
  buttons: { id: "approve" | "deny" | "failover" | "pause"; label: string }[];
  checks: string[];
}
export interface NotifyInput {
  dedupe_key: string;
  source_type: NotifySource;
  severity: "high" | "medium" | "low";
  title: string;
  body: string;
  mission_id?: string | null;
  action_id?: string | null;
  channels?: NotifyChannel[];
  cooldown_ms?: number;
  card?: CardSpec | null;
}
export type NotifySeverity = NotifyInput["severity"];
export type NotifyStatus = "queued" | "sent" | "suppressed" | "failed";
/**
 * Why a row was not shown, stored in its `error` column: On a Call, quiet hours, the desktop rate limit, no transport
 * for the channel, or the notice was acknowledged before it went out.
 */
export type SuppressReason = "on_a_call" | "quiet_hours" | "rate_limit" | "channel_off" | "acked";

/** One notifications row, as nextQueued returns it. `seq` is the row's rowid (the queue order after created_at). */
export interface NotificationRow {
  seq: number;
  notif_id: string;
  dedupe_key: string;
  mission_id: string | null;
  source_type: NotifySource;
  severity: NotifySeverity;
  title: string;
  body: string;
  action_id: string | null;
  channel: NotifyChannel;
  status: NotifyStatus;
  card_json: string | null;
  ref: string | null;
  attempts: number;
  created_at: number;
  sent_at: number | null;
  acked_at: number | null;
  error: string | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long a notice with the same dedupe key is not repeated on a channel, by severity, unless cooldown_ms is given. */
export const NOTIFY_COOLDOWN_MS: Readonly<Record<NotifySeverity, number>> = Object.freeze({
  high: 10 * MINUTE,
  medium: 30 * MINUTE,
  low: 120 * MINUTE,
});
/**
 * The channels a notice goes to when the caller names none, by severity. Slack is listed for high notices and decided
 * at delivery: without a configured transport its row is suppressed (channel_off).
 */
export const DEFAULT_NOTIFY_CHANNELS: Readonly<Record<NotifySeverity, readonly NotifyChannel[]>> = Object.freeze({
  high: Object.freeze(["desktop", "terminal", "slack"] as NotifyChannel[]),
  medium: Object.freeze(["desktop", "terminal"] as NotifyChannel[]),
  low: Object.freeze(["terminal"] as NotifyChannel[]),
});
export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 600;
/** Desktop banners sent in any hour, at most; beyond that rows are suppressed (rate_limit). */
export const DESKTOP_MAX_PER_HOUR = 30;
/** A failed row's error and a sent row's transport ref, at most this long. */
export const NOTIFY_ERROR_MAX = 200;
export const NOTIFY_REF_MAX = 200;
/** A row still queued this long after it was queued can never go: expireNotifications marks it failed. */
export const NOTIFY_QUEUE_MAX_MS = 7 * DAY;
/** The error text of a row expireNotifications marked failed. */
export const NOTIFY_EXPIRED_TEXT = "Not delivered within 7 days.";
/** openAlerts and the status badge look back this far. */
export const OPEN_ALERTS_WINDOW_MS = DAY;
/** At most this many rows per nextQueued call and entries per openAlerts call. */
export const NEXT_QUEUED_MAX = 500;
export const OPEN_ALERTS_MAX = 200;
/** The ref a terminal row gets when the badge that includes it is written. */
export const TERMINAL_REF = "status.json";
/** The largest status.json read back to compare (the badge is far smaller). */
const STATUS_READ_MAX = 4096;
const BUTTON_LABEL_MAX = 40;
const CHECK_MAX = 200;
const CHECKS_MAX = 10;

const SOURCES: ReadonlySet<string> = new Set<NotifySource>(["attention", "watch", "circuit_breaker", "boundary_approval", "resource_guard", "daily_brief", "failover", "model_mismatch"]);
const CHANNELS: ReadonlySet<string> = new Set<NotifyChannel>(["desktop", "slack", "teams", "telegram", "terminal", "webhook"]);
const SEVERITIES: ReadonlySet<string> = new Set(["high", "medium", "low"]);
const ACTION_KINDS: ReadonlySet<string> = new Set(["external_action", "failover", "watch", "relax", "test"]);
const BUTTON_IDS: ReadonlySet<string> = new Set(["approve", "deny", "failover", "pause"]);
export const SUPPRESS_REASONS: ReadonlySet<SuppressReason> = new Set<SuppressReason>(["on_a_call", "quiet_hours", "rate_limit", "channel_off", "acked"]);

// ---- Text ---------------------------------------------------------------------------------------------------------

/** Cut to at most `max` characters, never inside a surrogate pair, with "..." when something was cut. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 3;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${s.slice(0, end)}...`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let homeRe: { key: string; re: RegExp | null } | null = null;

/** The current account's home folder as a pattern (any separator, either case on macOS and Windows), cached. */
function homePattern(ctx: PathContext): RegExp | null {
  const home = ctx.home?.replace(/[\\/]+$/, "") ?? "";
  const key = `${ctx.platform}\0${home}`;
  if (homeRe?.key === key) return homeRe.re;
  let re: RegExp | null = null;
  if (home.length >= 2 && !/^[A-Za-z]:$/.test(home)) {
    const parts = home.split(/[\\/]+/).map(escapeRe).join(String.raw`(?:\\{1,2}|/)`);
    const flags = ctx.platform === "win32" || ctx.platform === "darwin" ? "giu" : "gu";
    re = new RegExp(String.raw`(?<![\p{L}\p{N}._~\\/-])${parts}(?![\p{L}\p{N}._@+-])`, flags);
  }
  homeRe = { key, re };
  return re;
}

/**
 * Home folders masked: this account's own home (HOME, USERPROFILE on Windows; read from the environment, no file
 * I/O) becomes ~, and any other account's name after a users root becomes <name> (text-checks.ts maskUser).
 */
function maskHomes(text: string): string {
  const re = homePattern(pathContext());
  return maskUser(re ? text.replace(re, "~") : text);
}

/**
 * Escape sequences, bidi and zero-width characters and control characters removed first (newlines kept when
 * `lines`), then secrets scrubbed, home folders masked and dashes replaced, then clipped. Stripping first matters: a
 * token split by a color code or a NUL would slip past the scrubber and be rejoined by a later strip. Running it again
 * on its own output changes nothing.
 */
function clean(text: string, max: number, lines: boolean): string {
  let s = replaceEmDashes(maskHomes(redactSecrets(stripUnsafeText(text, lines))));
  if (!lines) s = s.replace(/ {2,}/g, " ").trim();
  return clip(s, max);
}

function cardJson(card: CardSpec | null | undefined): string | null {
  if (card == null) return null;
  if (!ACTION_KINDS.has(card.action_kind)) throw new TypeError(`Unknown notification card kind: ${String(card.action_kind)}`);
  if (typeof card.action_id !== "string" || typeof card.payload_sha256 !== "string") throw new TypeError("A notification card needs an action id and a payload hash.");
  const buttons = (Array.isArray(card.buttons) ? card.buttons : [])
    .filter((b) => b && BUTTON_IDS.has(b.id))
    .map((b) => ({ id: b.id, label: clean(String(b.label ?? b.id), BUTTON_LABEL_MAX, false) }));
  const checks = (Array.isArray(card.checks) ? card.checks : []).slice(0, CHECKS_MAX).map((c) => clean(String(c), CHECK_MAX, false));
  return JSON.stringify({ action_kind: card.action_kind, action_id: card.action_id, payload_sha256: card.payload_sha256, buttons, checks });
}

// ---- Queue --------------------------------------------------------------------------------------------------------

/**
 * Queue a notice on each of its channels (by severity when none is named, DEFAULT_NOTIFY_CHANNELS), skipping a channel
 * where the same dedupe key was queued, sent or suppressed within the cooldown. Returns the new row ids; `suppressed`
 * is true when every channel was skipped. Throws a TypeError on an unknown source, severity, channel or card kind, and
 * writes nothing then. Reads and writes only the ledger (no file I/O), so hooks and ingest may call it inside their
 * transactions.
 */
export function enqueueNotification(db: Db, n: NotifyInput, now: number): { queued: string[]; suppressed: boolean } {
  if (!n || typeof n.dedupe_key !== "string" || !n.dedupe_key) throw new TypeError("A notification needs a dedupe key.");
  if (!SOURCES.has(n.source_type)) throw new TypeError(`Unknown notification source: ${String(n.source_type)}`);
  if (!SEVERITIES.has(n.severity)) throw new TypeError(`Unknown notification severity: ${String(n.severity)}`);
  if (typeof n.title !== "string" || typeof n.body !== "string") throw new TypeError("A notification needs a title and a body.");
  if (!Number.isFinite(now)) throw new TypeError("A notification needs a time.");
  const requested = n.channels?.length ? n.channels : DEFAULT_NOTIFY_CHANNELS[n.severity];
  for (const c of requested) if (!CHANNELS.has(c)) throw new TypeError(`Unknown notification channel: ${String(c)}`);
  const channels = [...new Set(requested)];
  const cooldown = typeof n.cooldown_ms === "number" && Number.isFinite(n.cooldown_ms) && n.cooldown_ms >= 0 ? n.cooldown_ms : NOTIFY_COOLDOWN_MS[n.severity];
  const title = clean(n.title, NOTIFY_TITLE_MAX, false);
  const body = clean(n.body, NOTIFY_BODY_MAX, true);
  const card = cardJson(n.card);
  const missionId = typeof n.mission_id === "string" && n.mission_id ? n.mission_id : null;
  const actionId = typeof n.action_id === "string" && n.action_id ? n.action_id : null;

  return tx(db, () => {
    const queued: string[] = [];
    for (const channel of channels) {
      const recent = stmt(
        db,
        `SELECT 1 FROM notifications WHERE dedupe_key = ? AND channel = ? AND status IN ('queued','sent','suppressed') AND created_at > ? LIMIT 1`,
      ).get(n.dedupe_key, channel, now - cooldown);
      if (recent) continue;
      const id = `nt_${randomBytes(8).toString("hex")}`;
      stmt(
        db,
        `INSERT INTO notifications (notif_id, dedupe_key, mission_id, source_type, severity, title, body, action_id, channel, status, card_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(id, n.dedupe_key, missionId, n.source_type, n.severity, title, body, actionId, channel, card, now);
      queued.push(id);
    }
    return { queued, suppressed: queued.length === 0 };
  });
}

type RawRow = Record<string, unknown>;
const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: RawRow): NotificationRow {
  return {
    seq: num(r.seq),
    notif_id: String(r.notif_id),
    dedupe_key: String(r.dedupe_key),
    mission_id: strOrNull(r.mission_id),
    source_type: String(r.source_type) as NotifySource,
    severity: String(r.severity) as NotifySeverity,
    title: String(r.title),
    body: String(r.body),
    action_id: strOrNull(r.action_id),
    channel: String(r.channel) as NotifyChannel,
    status: String(r.status) as NotifyStatus,
    card_json: strOrNull(r.card_json),
    ref: strOrNull(r.ref),
    attempts: num(r.attempts),
    created_at: num(r.created_at),
    sent_at: numOrNull(r.sent_at),
    acked_at: numOrNull(r.acked_at),
    error: strOrNull(r.error),
  };
}

function boundedLimit(limit: number, max: number, fallback: number): number {
  return Number.isFinite(limit) ? Math.max(1, Math.min(max, Math.floor(limit))) : fallback;
}

/** Where the previous nextQueued page ended: its last row's created_at and seq. */
export interface QueueCursor {
  created_at: number;
  seq: number;
}

/** The queue in delivery order, through index notifications_queue (status, created_at; the rowid breaks ties). */
export const NEXT_QUEUED_SQL = "SELECT rowid AS seq, * FROM notifications WHERE status = 'queued' ORDER BY created_at, rowid LIMIT ?";
/** The page after a cursor, through the same index. */
export const NEXT_QUEUED_AFTER_SQL =
  "SELECT rowid AS seq, * FROM notifications WHERE status = 'queued' AND (created_at, rowid) > (?, ?) ORDER BY created_at, rowid LIMIT ?";

/**
 * Queued rows, oldest first (created_at, then the order they were inserted), at most `limit` (1 to 500), through
 * index notifications_queue. With `after` (the last row of the previous page), the page after it, so rows a call holds
 * at the head of the queue never keep newer rows from being read.
 */
export function nextQueued(db: Db, limit: number, after: QueueCursor | null = null): NotificationRow[] {
  const n = boundedLimit(limit, NEXT_QUEUED_MAX, 50);
  const rows = after
    ? (stmt(db, NEXT_QUEUED_AFTER_SQL).all(after.created_at, after.seq, n) as RawRow[])
    : (stmt(db, NEXT_QUEUED_SQL).all(n) as RawRow[]);
  return rows.map(toRow);
}

/**
 * A queued row went out: status sent, sent_at, the transport's message ref (cleaned, at most 200 characters), one more
 * attempt. False when the row is not queued (already settled) or does not exist.
 */
export function markSent(db: Db, notif_id: string, ref: string | null, now: number): boolean {
  const r = ref == null ? null : clean(String(ref), NOTIFY_REF_MAX, false) || null;
  const res = stmt(db, "UPDATE notifications SET status = 'sent', sent_at = ?, ref = ?, attempts = attempts + 1, error = NULL WHERE notif_id = ? AND status = 'queued'")
    .run(now, r, notif_id);
  return Number(res.changes) === 1;
}

/**
 * A queued row could not be delivered: status failed, the error scrubbed and clipped to 200 characters, one more
 * attempt. A failed row never blocks the same notice from being queued again (enqueueNotification). The table has no
 * failure time; `now` is taken for the PLAN signature. False when the row is not queued.
 */
export function markFailed(db: Db, notif_id: string, error: string, now: number): boolean {
  void now;
  const e = clean(String(error ?? ""), NOTIFY_ERROR_MAX, false) || "failed";
  const res = stmt(db, "UPDATE notifications SET status = 'failed', error = ?, attempts = attempts + 1 WHERE notif_id = ? AND status = 'queued'").run(e, notif_id);
  return Number(res.changes) === 1;
}

/**
 * A queued row will not be shown: status suppressed, the reason (SUPPRESS_REASONS) in the error column. A suppressed
 * row still blocks the same notice on that channel for its cooldown. Throws a TypeError for an unknown reason. False
 * when the row is not queued.
 */
export function markSuppressed(db: Db, notif_id: string, reason: SuppressReason, now: number): boolean {
  void now;
  if (!SUPPRESS_REASONS.has(reason)) throw new TypeError(`Unknown suppression reason: ${String(reason)}`);
  const res = stmt(db, "UPDATE notifications SET status = 'suppressed', error = ? WHERE notif_id = ? AND status = 'queued'").run(reason, notif_id);
  return Number(res.changes) === 1;
}

/**
 * The person has seen or handled a notice: set acked_at on every row not yet acknowledged that matches the filter
 * (both given: rows matching both). Returns how many rows changed. With neither an action id nor a dedupe key nothing
 * is acknowledged (never everything). A row acknowledged while still queued is not delivered (planDelivery, acked).
 */
export function ackNotifications(db: Db, filter: { action_id?: string | null; dedupe_key?: string | null }, now: number): number {
  const action = typeof filter?.action_id === "string" && filter.action_id ? filter.action_id : null;
  const key = typeof filter?.dedupe_key === "string" && filter.dedupe_key ? filter.dedupe_key : null;
  if ((!action && !key) || !Number.isFinite(now)) return 0;
  const res = stmt(db, "UPDATE notifications SET acked_at = ? WHERE acked_at IS NULL AND (? IS NULL OR action_id = ?) AND (? IS NULL OR dedupe_key = ?)")
    .run(now, action, action, key, key);
  return Number(res.changes);
}

/**
 * Rows still queued NOTIFY_QUEUE_MAX_MS (7 days) after they were queued can never be delivered (a high row held by a
 * call that was left on, a channel nothing drains): mark them failed with NOTIFY_EXPIRED_TEXT, so the 30-day prune
 * removes them and the same notice may be queued again. Returns the rows changed. Run by pruneMissionControl.
 */
export function expireNotifications(db: Db, now: number): number {
  if (!Number.isFinite(now)) return 0;
  return Number(stmt(db, "UPDATE notifications SET status = 'failed', error = ? WHERE status = 'queued' AND created_at < ?").run(NOTIFY_EXPIRED_TEXT, now - NOTIFY_QUEUE_MAX_MS).changes);
}

// ---- Open alerts --------------------------------------------------------------------------------------------------

/** One notice (all of its channel rows) the person has not acknowledged. */
export interface OpenAlert {
  /** The notice's first row. */
  notif_id: string;
  dedupe_key: string;
  source_type: NotifySource;
  severity: NotifySeverity;
  title: string;
  body: string;
  mission_id: string | null;
  action_id: string | null;
  /** Every channel the notice was queued on, in the order of CHANNEL_ORDER. */
  channels: NotifyChannel[];
  created_at: number;
}

/** The order openAlerts lists a notice's channels in. */
export const CHANNEL_ORDER: readonly NotifyChannel[] = Object.freeze(["desktop", "terminal", "slack", "teams", "telegram", "webhook"] as NotifyChannel[]);

/**
 * The open notices, newest first. INDEXED BY keeps the read on the partial index notifications_open (acked_at IS
 * NULL, by created_at): left to itself the planner scans notifications_dedupe for the GROUP BY, which reads every
 * row, acknowledged or not.
 */
export const OPEN_ALERTS_SQL = `SELECT x.notif_id, x.dedupe_key, x.source_type, x.severity, x.title, x.body, x.mission_id, x.action_id, x.created_at, g.channels
  FROM (SELECT MIN(rowid) AS seq, group_concat(channel, ',') AS channels, created_at AS at FROM notifications INDEXED BY notifications_open
        WHERE acked_at IS NULL AND created_at > ? GROUP BY dedupe_key, created_at ORDER BY created_at DESC, MIN(rowid) DESC LIMIT ?) g
  JOIN notifications x ON x.rowid = g.seq
  ORDER BY g.at DESC, g.seq DESC`;

/**
 * Notices not acknowledged, queued in the last 24 hours, newest first, at most `limit` (1 to 200): one entry per
 * notice (its rows share the dedupe key and the time it was queued), never one per channel row. Read through index
 * notifications_open (OPEN_ALERTS_SQL). Title and body are the scrubbed stored text, cleaned again on the way out.
 * For PR 6's `align top` and `/ui`.
 */
export function openAlerts(db: Db, now: number, limit: number): OpenAlert[] {
  const n = boundedLimit(limit, OPEN_ALERTS_MAX, 20);
  const rows = stmt(db, OPEN_ALERTS_SQL).all(now - OPEN_ALERTS_WINDOW_MS, n) as RawRow[];
  return rows.map((r) => ({
    notif_id: String(r.notif_id),
    dedupe_key: String(r.dedupe_key),
    source_type: String(r.source_type) as NotifySource,
    severity: String(r.severity) as NotifySeverity,
    title: clean(String(r.title), NOTIFY_TITLE_MAX, false),
    body: clean(String(r.body), NOTIFY_BODY_MAX, true),
    mission_id: strOrNull(r.mission_id),
    action_id: strOrNull(r.action_id),
    channels: ((got: Set<string>) => CHANNEL_ORDER.filter((c) => got.has(c)))(new Set(String(r.channels ?? "").split(","))),
    created_at: num(r.created_at),
  }));
}

// ---- Delivery planning --------------------------------------------------------------------------------------------

/** What the drain loop knows at the moment it delivers. */
export interface DeliveryContext {
  /** A call the person turned on is on (engine/fleet.ts callHoldsAlerts). A call an agent started holds nothing. */
  onCall: boolean;
  /** Quiet hours cover the local time now (fleet_state.quiet_hours_json). */
  quietNow: boolean;
  /** Desktop rows of medium and low severity sent in the last hour (desktopSentLastHour). */
  desktopSentLastHour: number;
  /** A Slack transport is configured. Decided at delivery, never at enqueue. */
  remoteConfigured: boolean;
  /** This machine can show a desktop banner (NotifyPort.available()); true when not said. */
  desktopAvailable: boolean;
}

export type DeliveryPlan = { kind: "deliver" } | { kind: "hold" } | { kind: "suppress"; reason: SuppressReason };

const DELIVER: DeliveryPlan = Object.freeze({ kind: "deliver" });
const HOLD: DeliveryPlan = Object.freeze({ kind: "hold" });
const suppress = (reason: SuppressReason): DeliveryPlan => ({ kind: "suppress", reason });

/** Desktop rows sent in the hour before `now` (the rate limit's count). */
export function desktopSentLastHour(db: Db, now: number): number {
  return Number((stmt(db, "SELECT COUNT(*) AS n FROM notifications WHERE channel = 'desktop' AND status = 'sent' AND severity <> 'high' AND sent_at > ? AND sent_at <= ?").get(now - HOUR, now) as { n: number }).n);
}

/**
 * The delivery context from the ledger at `now`: the call (readFleet), quiet hours (readQuietHours and
 * quietHoursActive at `localMinute`, default localMinutes(now)) and the desktop rows sent in the last hour. Whether a
 * remote transport is configured and whether a desktop banner can be shown are the caller's to say (false and true
 * when not given). The drain reads it once per pass and adds one to desktopSentLastHour for each desktop row it sends.
 */
export function deliveryContext(db: Db, now: number, opts: { remoteConfigured?: boolean; desktopAvailable?: boolean; localMinute?: number } = {}): DeliveryContext {
  return {
    onCall: callHoldsAlerts(db),
    quietNow: quietHoursActive(readQuietHours(db), opts.localMinute ?? localMinutes(now)),
    desktopSentLastHour: desktopSentLastHour(db, now),
    remoteConfigured: opts.remoteConfigured === true,
    desktopAvailable: opts.desktopAvailable !== false,
  };
}

/**
 * Deliver, hold or suppress one queued row (PLAN PR 5 task 1). Fields missing from `ctx` are read from the ledger at
 * `now` when the row's channel needs them (deliveryContext), except remoteConfigured (false) and desktopAvailable
 * (true). In order:
 *   - acknowledged already: suppress (acked);
 *   - slack: deliver when a transport is configured, else suppress (channel_off); a call or quiet hours never stop it;
 *   - teams, telegram, webhook: suppress (channel_off), no transport exists (D8);
 *   - terminal (the status.json badge): on a call, hold a high row and suppress medium and low (on_a_call); else deliver;
 *   - desktop: no banner on this machine: suppress (channel_off); on a call, hold high and suppress medium and low
 *     (on_a_call); in quiet hours suppress medium and low (quiet_hours), never high; a high row is delivered now; a
 *     medium or low one is suppressed (rate_limit) once DESKTOP_MAX_PER_HOUR medium and low rows were sent in the
 *     last hour; else deliver.
 * "On a call" means a call the person turned on (callHoldsAlerts): a call an agent's shell started holds and
 * suppresses nothing. A held row stays queued; the drain asks again on its next pass and delivers it once the call
 * ends. The badge counts a held high row meanwhile (badgeCounts).
 */
export function planDelivery(
  db: Db, row: Pick<NotificationRow, "channel" | "severity"> & { acked_at?: number | null }, ctx: Partial<DeliveryContext> = {}, now: number = Date.now(),
): DeliveryPlan {
  if (row.acked_at !== null && row.acked_at !== undefined) return suppress("acked");
  const high = row.severity === "high";
  const onCall = (): boolean => ctx.onCall ?? callHoldsAlerts(db);
  switch (row.channel) {
    case "slack":
      return ctx.remoteConfigured === true ? DELIVER : suppress("channel_off");
    case "terminal":
      if (onCall()) return high ? HOLD : suppress("on_a_call");
      return DELIVER;
    case "desktop": {
      if (ctx.desktopAvailable === false) return suppress("channel_off");
      if (onCall()) return high ? HOLD : suppress("on_a_call");
      if (!high && (ctx.quietNow ?? quietHoursActive(readQuietHours(db), localMinutes(now)))) return suppress("quiet_hours");
      // The hourly cap is for medium and low banners. A high one is never dropped by it: an agent can use the cap up
      // with its own watch banners, and a suppressed row is never tried again.
      if (high) return DELIVER;
      const sent = ctx.desktopSentLastHour ?? desktopSentLastHour(db, now);
      return sent >= DESKTOP_MAX_PER_HOUR ? suppress("rate_limit") : DELIVER;
    }
    default:
      return suppress("channel_off");
  }
}

/**
 * Banners and Slack posts of medium and low importance queued before `before` are not shown later: they are what piled up
 * while Mission Control was off, and the person turning it on wants what happens from then on. High ones and the terminal
 * badge stay. Returns how many were dropped.
 */
export function dropNoticesBefore(db: Db, before: number): number {
  return Number(stmt(db, "UPDATE notifications SET status = 'suppressed', error = 'channel_off' WHERE status = 'queued' AND severity <> 'high' AND channel <> 'terminal' AND created_at < ?").run(before).changes);
}

// ---- The status badge (B6) ----------------------------------------------------------------------------------------

/** The status.json badge: what needs the person's call and how many high alerts are open, with one plain line. */
export interface StatusBadge {
  v: 1;
  needs_call: number;
  high: number;
  updated_at: number;
  line: string;
}

/** `<home>/status.json`: the badge file (B6), in the supervision home. The path is paths.ts `layout(home).status`. */
export function statusFile(home: string): string {
  return layout(home).status;
}

/**
 * What the badge counts at `now`:
 *   - needs_call: held sends waiting for the person's approval (external_actions 'pending_approval' queued within
 *     PENDING_TTL_MS, the ones still live) plus failover prompts waiting for an answer (failovers 'prompted' within the
 *     same 24 hours);
 *   - high: high notices not acknowledged, queued in the last 24 hours, with a terminal row that was delivered or is
 *     still queued. A row a call holds is counted too: the badge is a count and fixed words, so it shows nothing a
 *     shared screen should not, and the person is never told "nothing needs you" while a high alert waits. A notice
 *     queued without a terminal row (a held send's desktop row) is counted in needs_call instead.
 */
export function badgeCounts(db: Db, now: number): { needs_call: number; high: number } {
  const sends = Number((stmt(db, "SELECT COUNT(*) AS n FROM external_actions WHERE status = 'pending_approval' AND ts > ?").get(now - PENDING_TTL_MS) as { n: number }).n);
  const prompts = Number((stmt(db, "SELECT COUNT(*) AS n FROM failovers WHERE status = 'prompted' AND created_at > ?").get(now - PENDING_TTL_MS) as { n: number }).n);
  const high = Number((stmt(
    db,
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM notifications
       WHERE acked_at IS NULL AND created_at > ? AND severity = 'high' AND channel = 'terminal'
         AND status IN ('sent', 'queued')
       GROUP BY dedupe_key, created_at)`,
  ).get(now - OPEN_ALERTS_WINDOW_MS) as { n: number }).n);
  return { needs_call: sends + prompts, high };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The badge's one plain line: counts and fixed words only, never a title, a body or a path. */
export function badgeLine(counts: { needs_call: number; high: number }): string {
  const parts: string[] = [];
  if (counts.needs_call > 0) parts.push(`${counts.needs_call} ${counts.needs_call === 1 ? "needs" : "need"} your call`);
  if (counts.high > 0) parts.push(plural(counts.high, "high alert", "high alerts"));
  return parts.length ? `Align: ${parts.join(", ")}.` : "Align: nothing needs you.";
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** The badge already on disk, when it is a private regular file in the B6 shape; else null (it is rewritten). */
function readBadge(file: string): StatusBadge | null {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!isPrivateFileStat(st, process.platform, STATUS_READ_MAX)) return null;
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<StatusBadge> | null;
    if (!v || v.v !== 1 || !isCount(v.needs_call) || !isCount(v.high) || typeof v.updated_at !== "number" || typeof v.line !== "string") return null;
    return { v: 1, needs_call: v.needs_call, high: v.high, updated_at: v.updated_at, line: v.line };
  } catch {
    return null;
  }
}

/**
 * Build the badge (badgeCounts, badgeLine) and write `<home>/status.json` as `{"v":1,"needs_call":n,"high":n,
 * "updated_at":ms,"line":"..."}`, atomically at 0600, only when the counts or the line changed (updated_at alone does
 * not rewrite it). A file that is not a private regular file, or not in this shape, is replaced. Returns the badge as
 * the file now holds it and whether it was written. Throws when the file cannot be written.
 */
export function statusBadge(db: Db, home: string, now: number): { badge: StatusBadge; written: boolean; file: string } {
  const file = statusFile(home);
  const counts = badgeCounts(db, now);
  const line = badgeLine(counts);
  const prev = readBadge(file);
  if (prev && prev.needs_call === counts.needs_call && prev.high === counts.high && prev.line === line) return { badge: prev, written: false, file };
  const badge: StatusBadge = { v: 1, needs_call: counts.needs_call, high: counts.high, updated_at: now, line };
  writeFileAtomic(file, `${JSON.stringify(badge)}\n`, 0o600);
  return { badge, written: true, file };
}

/**
 * Deliver terminal rows: bring the badge up to date (statusBadge counts every high terminal row that is queued), then
 * mark each listed row that is still a queued terminal row sent with ref TERMINAL_REF. Rows of
 * medium and low severity are not counted on the badge; they count as delivered once the badge is current and are
 * shown by openAlerts (align top). Returns the badge and the ids marked sent. Throws, marking nothing, when the badge
 * cannot be written.
 */
export function deliverTerminalRows(db: Db, home: string, ids: readonly string[], now: number): { badge: StatusBadge; written: boolean; sent: string[] } {
  const res = statusBadge(db, home, now);
  const sent = tx(db, () => {
    const done: string[] = [];
    for (const id of ids) {
      const r = stmt(db, "UPDATE notifications SET status = 'sent', sent_at = ?, ref = ?, attempts = attempts + 1, error = NULL WHERE notif_id = ? AND channel = 'terminal' AND status = 'queued'")
        .run(now, TERMINAL_REF, id);
      if (Number(r.changes) === 1) done.push(id);
    }
    return done;
  });
  return { badge: res.badge, written: res.written, sent };
}
