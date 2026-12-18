// Notifications: the one place rows enter the `notifications` table (schema.ts:532). PR 3 queues them (approval holds,
// circuit breakers); PR 5 delivers them to the desktop, the terminal and remote channels and adds the delivery
// functions here. Nothing in this file sends anything.
//
// One notice can go to several channels, one row per channel. A notice is not queued again on a channel while an
// earlier row with the same dedupe key on that channel is queued, sent or suppressed and younger than the cooldown;
// a failed row does not count, so a source that failed to deliver tries again on its next pass.
//
// Title and body are stripped of escape, control and invisible characters and then scrubbed with redactSecrets (engine/text-checks.ts) when stored. Text that leaves the machine is scrubbed again with
// scrubForRemote (engine/text-checks.ts) at delivery, in PR 5.
import { randomBytes } from "node:crypto";
import { stmt, tx, type Db } from "../db/open.ts";
import { redactSecrets, stripUnsafeText } from "./text-checks.ts";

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

const MINUTE = 60_000;
/** How long a notice with the same dedupe key is not repeated on a channel, by severity, unless cooldown_ms is given. */
export const NOTIFY_COOLDOWN_MS: Readonly<Record<NotifyInput["severity"], number>> = Object.freeze({
  high: 10 * MINUTE,
  medium: 30 * MINUTE,
  low: 120 * MINUTE,
});
/** The channel a notice goes to when the caller names none. */
export const DEFAULT_NOTIFY_CHANNEL: NotifyChannel = "terminal";
export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 600;
const BUTTON_LABEL_MAX = 40;
const CHECK_MAX = 200;
const CHECKS_MAX = 10;

const SOURCES: ReadonlySet<string> = new Set<NotifySource>(["attention", "watch", "circuit_breaker", "boundary_approval", "resource_guard", "daily_brief", "failover", "model_mismatch"]);
const CHANNELS: ReadonlySet<string> = new Set<NotifyChannel>(["desktop", "slack", "teams", "telegram", "terminal", "webhook"]);
const SEVERITIES: ReadonlySet<string> = new Set(["high", "medium", "low"]);
const ACTION_KINDS: ReadonlySet<string> = new Set(["external_action", "failover", "watch", "relax", "test"]);
const BUTTON_IDS: ReadonlySet<string> = new Set(["approve", "deny", "failover", "pause"]);

/** Cut to at most `max` characters, never inside a surrogate pair, with "..." when something was cut. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 3;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${s.slice(0, end)}...`;
}

/**
 * Escape sequences, bidi and zero-width characters and control characters removed first (newlines kept when
 * `lines`), then secrets scrubbed, then clipped. Stripping first matters: a token split by a color code or a NUL would
 * slip past the scrubber and be rejoined by a later strip.
 */
function clean(text: string, max: number, lines: boolean): string {
  let s = redactSecrets(stripUnsafeText(text, lines));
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

/**
 * Queue a notice on each of its channels (terminal when none is named), skipping a channel where the same dedupe key
 * was queued, sent or suppressed within the cooldown. Returns the new row ids; `suppressed` is true when every channel
 * was skipped. Throws a TypeError on an unknown source, severity, channel or card kind, and writes nothing then.
 */
export function enqueueNotification(db: Db, n: NotifyInput, now: number): { queued: string[]; suppressed: boolean } {
  if (!n || typeof n.dedupe_key !== "string" || !n.dedupe_key) throw new TypeError("A notification needs a dedupe key.");
  if (!SOURCES.has(n.source_type)) throw new TypeError(`Unknown notification source: ${String(n.source_type)}`);
  if (!SEVERITIES.has(n.severity)) throw new TypeError(`Unknown notification severity: ${String(n.severity)}`);
  if (typeof n.title !== "string" || typeof n.body !== "string") throw new TypeError("A notification needs a title and a body.");
  if (!Number.isFinite(now)) throw new TypeError("A notification needs a time.");
  const requested = n.channels?.length ? n.channels : [DEFAULT_NOTIFY_CHANNEL];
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
