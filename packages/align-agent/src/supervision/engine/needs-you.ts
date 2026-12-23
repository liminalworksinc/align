// What waits for the person, read in one place: Mission Control's page and `align top` list it (ui/state.ts) and the
// status badge counts it (notify.ts badgeCounts), so the three cannot disagree.
//
// In this order:
// - questions: every open question and permission prompt, every Claude Code session that says what it needs without
//   asking through a tool (agent_blocked), and every coding app that stopped at its limit and waits for the person to
//   say where the work goes on (failovers). All of them, newest first.
// - sends: every held send that waits for approval, newest first. Only the attempts of one push share a row
//   (actions.ts heldSendKey): the newest of those that wait stands for them.
// - alerts: high notices of the last 24 hours nobody acknowledged, one row for each session, or for each watch or notice
//   key when no session is behind it, newest first. A session's alerts go once it passes a check after them, or ends. No
//   coding app reports the end of a session, so a loop alert also goes when its session finished its turn and then did
//   nothing for ALERT_SESSION_OVER_MS: it is not stuck any more, it stopped, and its mission's card says since when.
// - quiet: questions asked over 72 hours ago by a session that has done nothing since (detectors.ts quietQuestion).
//   They come last and are not counted as waiting, as in the brief.
//
// Reading changes nothing. dismissAlert and dismissQuestion are what the person's Dismiss does.
import { tolerant } from "../db/ledger-fault.ts";
import { stmt, tx, type Db } from "../db/open.ts";
import { heldSendKey, type ActionRow } from "./actions.ts";
import { BLOCKED_FRESH_MS, quietQuestion } from "./detectors.ts";
import { lastPassAt } from "./ingest.ts";
import { resolveOpenEscalations } from "./mailbox.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { ackNotifications, OPEN_ALERTS_WINDOW_MS } from "./notify.ts";

export interface WaitingQuestion {
  /** An escalation id, a failover id, or `blocked:<session>` for a session that asks in plain text. */
  readonly id: string;
  readonly kind: "permission_block" | "decision_fork" | "clarification" | "blocked" | "failover";
  readonly session_id: string;
  readonly harness: string;
  readonly mission_id: string | null;
  /** What was asked, as the agent or its app wrote it. */
  readonly text: string;
  /** For a permission prompt: the tool call that waits for it, when the log has exactly one it can be. */
  readonly call: string | null;
  readonly at: number;
}

export interface WaitingSend {
  readonly action_id: string;
  readonly mission_id: string | null;
  readonly at: number;
  /** Earlier attempts of the same push that still wait. Its answer ends them too (actions.ts endEarlierAttempts). */
  readonly earlier: number;
}

export interface WaitingAlert {
  /** The newest notice of the row. */
  readonly notif_id: string;
  readonly session_id: string | null;
  readonly mission_id: string | null;
  readonly title: string;
  readonly body: string;
  readonly at: number;
  /** Other open alerts about the same session (or watch) that this row stands for. */
  readonly others: number;
}

export interface NeedsYou {
  readonly questions: WaitingQuestion[];
  readonly sends: WaitingSend[];
  readonly alerts: WaitingAlert[];
  readonly quiet: WaitingQuestion[];
}

/** A session that finished its turn and did nothing for this long is taken as over, for its loop alerts. */
export const ALERT_SESSION_OVER_MS = 3_600_000;
/** Rows read of each kind, at most: far above what a person can work through, so a broken writer cannot stall a view. */
const READ_MAX = 500;

// ---- Questions --------------------------------------------------------------------------------------------------------

/** The call a permission prompt waits for: the session's only unfinished call, or its only one with the tool the prompt names. */
function waitingCall(db: Db, session_id: string, text: string): string | null {
  const open = stmt(db, "SELECT e.tool_name, e.target FROM open_calls o JOIN exec_events e ON e.event_id = o.event_id WHERE o.session_id = ? ORDER BY o.ts DESC LIMIT 20")
    .all(session_id) as { tool_name: string | null; target: string | null }[];
  const named = open.filter((c) => c.tool_name && new RegExp(`\\b${c.tool_name.replace(/[^\w]/g, "\\$&")}\\b`).test(text));
  const from = named.length ? named : open;
  return from.length === 1 && from[0].target ? from[0].target : null;
}

function questions(db: Db, now: number): { current: WaitingQuestion[]; quiet: WaitingQuestion[] } {
  const quiet = quietQuestion(now);
  const asked = tolerant(db, () => stmt(db,
    `SELECT escalations.escalation_id AS id, escalations.kind, escalations.session_id, escalations.harness, escalations.question_text AS text, escalations.created_at AS at,
            s.mission_id, ${quiet.sql} AS quiet
       FROM escalations LEFT JOIN sessions s ON s.session_id = escalations.session_id
      WHERE escalations.status = 'open' AND escalations.kind <> 'owner_question' ORDER BY escalations.created_at DESC, escalations.escalation_id DESC LIMIT ${READ_MAX}`,
  ).all(...quiet.args) as unknown as (Omit<WaitingQuestion, "call"> & { quiet: number })[], []);
  const blocked = tolerant(db, () => stmt(db,
    `SELECT 'blocked:' || b.session_id AS id, 'blocked' AS kind, b.session_id, b.harness, b.ask AS text, b.first_seen_at AS at, s.mission_id
       FROM agent_blocked b LEFT JOIN sessions s ON s.session_id = b.session_id
      WHERE b.seen_at >= ? AND b.ask IS NOT NULL AND b.ask_kind IN ('needs_input','question')
        AND NOT EXISTS (SELECT 1 FROM escalations e WHERE e.session_id = b.session_id AND e.status = 'open' AND e.kind <> 'owner_question') LIMIT ${READ_MAX}`,
  ).all(now - BLOCKED_FRESH_MS) as unknown as Omit<WaitingQuestion, "call">[], []);
  const failovers = tolerant(db, () => stmt(db,
    `SELECT failover_id AS id, 'failover' AS kind, session_id, from_harness AS harness, COALESCE(note, '') AS text, created_at AS at, mission_id
       FROM failovers WHERE status = 'prompted' AND mission_id IS NOT NULL AND created_at > ? LIMIT ${READ_MAX}`,
  ).all(now - PENDING_TTL_MS) as unknown as Omit<WaitingQuestion, "call">[], []);
  const row = (q: Omit<WaitingQuestion, "call">): WaitingQuestion => ({
    id: String(q.id), kind: q.kind, session_id: String(q.session_id), harness: String(q.harness), mission_id: q.mission_id ?? null, text: String(q.text ?? ""),
    call: q.kind === "permission_block" ? tolerant(db, () => waitingCall(db, q.session_id, String(q.text ?? "")), null) : null, at: Number(q.at),
  });
  return {
    current: [...asked.filter((q) => !q.quiet), ...blocked, ...failovers].map(row).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)),
    quiet: asked.filter((q) => q.quiet).map(row),
  };
}

// ---- Held sends -------------------------------------------------------------------------------------------------------

function sends(db: Db, now: number): WaitingSend[] {
  const rows = tolerant(db, () => stmt(db,
    `SELECT action_id, ts, mission_id, session_id, channel, operation, recipient_or_target, subject_or_summary, payload_sha256 FROM external_actions
      WHERE status = 'pending_approval' AND ts > ? ORDER BY ts DESC, action_id DESC LIMIT ${READ_MAX}`,
  ).all(now - PENDING_TTL_MS) as unknown as ActionRow[], []);
  const newest = new Map<string, WaitingSend>();
  for (const r of rows) {
    const key = heldSendKey(r);
    const seen = newest.get(key);
    newest.set(key, seen ? { ...seen, earlier: seen.earlier + 1 } : { action_id: r.action_id, mission_id: r.mission_id ?? null, at: Number(r.ts), earlier: 0 });
  }
  return [...newest.values()];
}

// ---- Alerts -----------------------------------------------------------------------------------------------------------

interface NoticeRow { notif_id: string; dedupe_key: string; source_type: string; action_id: string | null; title: string; body: string; mission_id: string | null; created_at: number }

/** Open high notices, one per notice (its channel rows share key and time), newest first, through notifications_open. */
function openHigh(db: Db, now: number): NoticeRow[] {
  return tolerant(db, () => stmt(db,
    `SELECT x.notif_id, x.dedupe_key, x.source_type, x.action_id, x.title, x.body, x.mission_id, x.created_at
       FROM (SELECT MIN(rowid) AS seq, created_at AS at FROM notifications INDEXED BY notifications_open
             WHERE acked_at IS NULL AND created_at > ? AND severity = 'high' GROUP BY dedupe_key, created_at
             ORDER BY created_at DESC, MIN(rowid) DESC LIMIT ${READ_MAX}) g
       JOIN notifications x ON x.rowid = g.seq
      ORDER BY g.at DESC, g.seq DESC`,
  ).all(now - OPEN_ALERTS_WINDOW_MS) as unknown as NoticeRow[], []);
}

/** The session a notice is about: a breaker's own key names it (breakers.ts breakerKey), a stop at a limit and a task budget name their row. */
function sessionOf(db: Db, n: Pick<NoticeRow, "dedupe_key" | "action_id">): string | null {
  const loop = /^brk:[a-z]+:[a-z]+:(.+):[0-9a-f]{8}$/.exec(n.dedupe_key);
  if (loop) return loop[1];
  const budget = /^dispatch_budget:(.+)$/.exec(n.dedupe_key);
  if (budget) return tolerant(db, () => (stmt(db, "SELECT target_session_id AS s FROM dispatches WHERE dispatch_id = ?").get(budget[1]) as { s: string | null } | undefined)?.s ?? null, null);
  if (n.action_id?.startsWith("fo_")) return tolerant(db, () => (stmt(db, "SELECT session_id AS s FROM failovers WHERE failover_id = ?").get(n.action_id) as { s: string } | undefined)?.s ?? null, null);
  return null;
}

/** What a notice is grouped by: its session, else its watch, else its own key. */
function subjectOf(db: Db, n: Pick<NoticeRow, "dedupe_key" | "action_id">): { session_id: string | null; key: string } {
  const session_id = sessionOf(db, n);
  return { session_id, key: session_id !== null ? `session:${session_id}` : (/^wt:[^:]+/.exec(n.dedupe_key)?.[0] ?? n.dedupe_key) };
}

/** Whether an alert of `since` about a session is over: the session ended, or a test, build or lint run of its passed after it. */
function sessionOver(db: Db, session_id: string, since: number, loop: boolean, now: number): boolean {
  return tolerant(db, () => !!stmt(db, "SELECT 1 FROM sessions WHERE session_id = ? AND (status = 'ended' OR (? AND status = 'idle' AND last_active_at <= ?))")
    .get(session_id, loop ? 1 : 0, now - ALERT_SESSION_OVER_MS)
    || lastPassAt(db, session_id, since, now) !== null, false);
}

function alerts(db: Db, now: number, prompts: ReadonlySet<string>): WaitingAlert[] {
  const out = new Map<string, WaitingAlert>();
  for (const n of openHigh(db, now)) {
    // Listed from the ledger itself above: a held send, and a stop at a limit that waits for the person's choice. The
    // notice of a hold that ended asks for nothing any more.
    if (n.action_id?.startsWith("ea_") || (n.action_id && prompts.has(n.action_id))) continue;
    const subject = subjectOf(db, n);
    if (subject.session_id !== null && sessionOver(db, subject.session_id, Number(n.created_at), n.dedupe_key.startsWith("brk:"), now)) continue;
    const seen = out.get(subject.key);
    if (seen) out.set(subject.key, { ...seen, others: seen.others + 1 });
    else out.set(subject.key, { notif_id: n.notif_id, session_id: subject.session_id, mission_id: n.mission_id ?? null, title: n.title, body: n.body, at: Number(n.created_at), others: 0 });
  }
  return [...out.values()];
}

// ---- All of it --------------------------------------------------------------------------------------------------------

/** Everything that waits for the person at `now` (see the top of this file). */
export function needsYou(db: Db, now: number): NeedsYou {
  const q = questions(db, now);
  return { questions: q.current, sends: sends(db, now), alerts: alerts(db, now, new Set(q.current.filter((x) => x.kind === "failover").map((x) => x.id))), quiet: q.quiet };
}

/**
 * The two numbers every view says: what waits for an answer or an approval, and alert rows. Quiet questions are in
 * neither, as in the brief.
 */
export function needsYouCounts(n: NeedsYou): { needs_call: number; high: number } {
  return { needs_call: n.questions.length + n.sends.length, high: n.alerts.length };
}

/**
 * The person dismissed an alert row: its notice and every open one before it about the same session (or watch) are
 * acknowledged. One that came after the row was shown stays. Returns how many notices that was; 0 for an unknown id.
 */
export function dismissAlert(db: Db, notif_id: string, now: number): number {
  return tx(db, () => {
    const at = stmt(db, "SELECT dedupe_key, action_id, created_at FROM notifications WHERE notif_id = ? AND severity = 'high'").get(notif_id) as unknown as Pick<NoticeRow, "dedupe_key" | "action_id" | "created_at"> | undefined;
    if (!at || at.action_id?.startsWith("ea_")) return 0;
    const { key } = subjectOf(db, at);
    let n = 0;
    for (const o of openHigh(db, now)) {
      if (Number(o.created_at) > Number(at.created_at) || subjectOf(db, o).key !== key) continue;
      if (ackNotifications(db, { dedupe_key: o.dedupe_key, created_at: Number(o.created_at) }, now)) n++;
    }
    return n;
  });
}

/** The person dismissed a question nobody has touched for 72 hours. False for any other: an open one stays until it is answered. */
export function dismissQuestion(db: Db, escalation_id: string, now: number): boolean {
  const q = questions(db, now).quiet.find((x) => x.id === escalation_id);
  return !!q && resolveOpenEscalations(db, q.session_id, "dismissed", now, q.id) > 0;
}
