// Circuit breakers (spec 5.3 step 6): deterministic checks on live activity that nudge a session stuck in a loop and
// tell the person, with no model call.
//
// - Thrash: a session edits one code file again and again with no passing check (test, build, lint or type check).
//   Nudge at THRASH_NUDGE edits, alert at THRASH_ALERT, counted since the session's last passing check within the spin
//   window (ingest.ts recentEditCount).
// - Poll: a session waits with sleep or wait (commands.ts isPollingCommand). Nudge at POLL_NUDGE, alert at POLL_ALERT
//   within POLL_WINDOW_MS. The window lives in this process's memory (spec 5.3 step 6), bounded per session and in
//   sessions; a started and finished pair of one call counts once (completion events are skipped).
// - Bloat: the session's prompt fill crosses BLOAT_TOKENS (ALIGN_COMPACT_WARN_TOKENS overrides), or its uncompacted
//   transcript crosses BLOAT_TRANSCRIPT_BYTES. Once, at the crossing: the mission's handoff is marked stale so the
//   refresh loop rebuilds it, then the session is nudged.
//
// A trip queues one circuit_breaker notification (medium for a nudge, high for an alert) through notify.ts, deduped by
// brk:<kind>:<level>:<session>:<sha8 of what tripped> for 2 hours, and steers the session a mid-turn advisory (30 min)
// when Align's own messages reach it (reaches). The notice says whether a message waits for the session.
// Only live events trip (ingest.ts isRecent): history read later never nudges. Breakers never write exec_spans (the
// span compactor owns poll_count, max_file_edits and thrashed_file, B3) and never pause a session in PR 3.
import { createHash } from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { isCodeFile } from "./codefiles.ts";
import { isPollingCommand } from "./commands.ts";
import { markPacketDirty } from "./handoff.ts";
import { isRecent, lastPassAt, recentEditCount, SPIN_EDIT_WINDOW_MS } from "./ingest.ts";
import { harnessLabel, steer } from "./mailbox.ts";
import { BLOAT_TOKENS, BLOAT_TRANSCRIPT_BYTES, POLL_ALERT, POLL_NUDGE, POLL_WINDOW_MS, THRASH_ALERT, THRASH_NUDGE } from "./mc-thresholds.ts";
import { enqueueNotification } from "./notify.ts";
import { MIN } from "../time.ts";

export type BreakerKind = "thrash" | "poll" | "bloat";
export type BreakerLevel = "nudge" | "alert";

export interface BreakerTrip {
  readonly kind: BreakerKind;
  readonly level: BreakerLevel;
  readonly session_id: string;
  /** What tripped, for the dedupe key: the file for thrash, "sleep" for poll, "tokens" or "bytes" for bloat. */
  readonly key: string;
  /** How the thing that tripped is named in text: the file relative to its repository, or a plain word. */
  readonly shown: string;
  /** The count that tripped (edits, waits, tokens or bytes). */
  readonly count: number;
  /** The advisory the session gets. */
  readonly text: string;
}

/** The input updateBreakers reads from one ingested event. */
export interface BreakerEvent {
  readonly session_id: string;
  readonly kind: string;
  /** The stored status (after a check's output was judged). */
  readonly status: string;
  /** The stored target (scrubbed, at most 1 KB): the file of an edit. */
  readonly target: string | null;
  /** The full command line of a shell event. */
  readonly full: string | null;
  /** A terminal event that closed a call seen starting (ingest.ts): its start already counted. */
  readonly completion: boolean;
  readonly ts: number;
  readonly repo_root?: string | null;
}

/** A breaker notice is not repeated within this time (passed to notify.ts, whose defaults are shorter). */
export const BREAKER_COOLDOWN_MS = 2 * 3_600_000;
/** A call read from a log later than this is past: whatever loop it was part of, the session has moved on. */
export const BREAKER_FRESH_MS = 2 * MIN;
/** How long a breaker advisory waits for the session to pick it up. */
export const BREAKER_ADVISORY_TTL_MIN = 30;
/** Poll memory: waits kept per session, and sessions kept (least recently polled dropped first). */
const POLL_MEMORY_PER_SESSION = 32;
const POLL_MEMORY_SESSIONS = 1000;
const SHOWN_MAX_CHARS = 200;

const polls = new Map<string, number[]>();
let faultLogged = false;
let messages = false;

/** Whether this service hands Align's own messages to sessions (align-d with --steering). Off until it says so. */
export function setBreakerMessages(on: boolean): void {
  messages = on;
}

/** Whether a message to this session is handed over: by this service, or because the session checks in for its messages. */
function reaches(db: Db, session_id: string): boolean {
  return messages || stmt(db, "SELECT 1 FROM mcp_clients WHERE worker_session_id = ? LIMIT 1").get(session_id) !== undefined;
}

/** Forget the in-memory poll windows (tests, and a process that starts over). */
export function resetBreakerMemory(): void {
  polls.clear();
  faultLogged = false;
}

/** The prompt fill that counts as bloat: ALIGN_COMPACT_WARN_TOKENS when it is a positive number, else BLOAT_TOKENS. */
export function bloatTokens(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.ALIGN_COMPACT_WARN_TOKENS);
  return Number.isFinite(v) && v > 0 ? v : BLOAT_TOKENS;
}

const sha8 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 8);

/** The notifications.dedupe_key of a trip. */
export function breakerKey(trip: Pick<BreakerTrip, "kind" | "level" | "session_id" | "key">): string {
  return `brk:${trip.kind}:${trip.level}:${trip.session_id}:${sha8(trip.key)}`;
}

/** A file named for text: relative to the repository when inside it, else its last part; cut to 200 characters. */
export function shownFile(target: string, repo_root: string | null | undefined): string {
  let shown = target;
  if (repo_root && target.startsWith(repo_root.endsWith("/") ? repo_root : repo_root + "/")) shown = target.slice(repo_root.length).replace(/^\/+/, "");
  else shown = target.slice(target.lastIndexOf("/") + 1) || target;
  return shown.length > SHOWN_MAX_CHARS ? shown.slice(0, SHOWN_MAX_CHARS - 3) + "..." : shown;
}

// ---- Pure trips ---------------------------------------------------------------------------------------------------

/** Fires exactly when a file's edit count reaches THRASH_NUDGE (nudge) or THRASH_ALERT (alert); otherwise null. */
export function thrashTrip(session_id: string, target: string, edits: number, shown: string = shownFile(target, null)): BreakerTrip | null {
  if (edits === THRASH_NUDGE) {
    return { kind: "thrash", level: "nudge", session_id, key: target, shown, count: edits,
      text: `Align: you have edited ${shown} ${edits} times with no passing check in between. Run the test or type check that covers it before editing again.` };
  }
  if (edits === THRASH_ALERT) {
    return { kind: "thrash", level: "alert", session_id, key: target, shown, count: edits,
      text: `Align: you have edited ${shown} ${edits} times with no passing check in between. Stop and explain the problem before the next edit.` };
  }
  return null;
}

/** Fires exactly when the waits in the window reach POLL_NUDGE (nudge) or POLL_ALERT (alert); otherwise null. */
export function pollTrip(session_id: string, count: number): BreakerTrip | null {
  if (count === POLL_NUDGE) {
    return { kind: "poll", level: "nudge", session_id, key: "sleep", shown: "sleep", count,
      text: `Align: this session has waited with sleep ${count} times. Ask the person to set up a watch instead of polling.` };
  }
  if (count === POLL_ALERT) {
    return { kind: "poll", level: "alert", session_id, key: "sleep", shown: "sleep", count,
      text: `Align: this session has waited with sleep ${count} times in 15 minutes. Stop polling and ask the person to set up a watch.` };
  }
  return null;
}

function bloatTrip(session_id: string, key: "tokens" | "bytes", count: number, mission: boolean): BreakerTrip {
  const from = mission ? "start a fresh session from the mission handoff (align handoff prints it)" : "start a fresh session with a short summary";
  return { kind: "bloat", level: "nudge", session_id, key, shown: key === "tokens" ? "context" : "transcript", count,
    text: `Align: this conversation is very large. Consider compacting, or ${from}.` };
}

/** The person's notice for a trip. It is written before the session takes the message, so it never says Align told it. */
function notice(trip: BreakerTrip, harness: string, queued: boolean): { title: string; body: string } {
  const who = `A ${harness} session`;
  const told = (what: string): string => (queued ? `Align has a message waiting for it: ${what}.` : "Align sent it nothing, because messages to sessions are off. Open the session to see what it is doing.");
  switch (trip.kind) {
    case "thrash": {
      const did = `${who} edited ${trip.shown} ${trip.count} times in 15 minutes with no passing check in between.`;
      return trip.level === "nudge"
        ? { title: `${harness} session keeps editing ${trip.shown}`, body: `${did} ${told("run the check that covers the file first")}` }
        : { title: `${harness} session is stuck on ${trip.shown}`, body: `${did} ${told("stop and explain the problem")}` };
    }
    case "poll": {
      const did = `${who} waited with sleep ${trip.count} times in 15 minutes.`;
      return trip.level === "nudge"
        ? { title: `${harness} session is polling`, body: `${did} ${told("ask for a watch instead")}` }
        : { title: `${harness} session keeps polling`, body: `${did} ${told("stop polling")}` };
    }
    case "bloat": {
      const advice = told("compact, or start a fresh session");
      return trip.key === "tokens"
        ? { title: `${harness} session has a very large context`, body: `${who} is sending about ${Math.round(trip.count / 1000)}K tokens with each request. Compacting it or starting a fresh session brings that down. ${advice}` }
        : { title: `${harness} session has a very large transcript`, body: `${who} has a transcript of about ${Math.round(trip.count / (1024 * 1024))} MB with no compaction. Compacting it or starting a fresh session brings that down. ${advice}` };
    }
  }
}

// ---- Trips that write ---------------------------------------------------------------------------------------------

/**
 * Queue the trip's notice (circuit_breaker; medium for a nudge, high for an alert; deduped for BREAKER_COOLDOWN_MS)
 * and, unless that notice was a repeat or no message would reach the session, steer the session the trip's advisory
 * (mid_turn_advisory, 30 minutes, past the round limit). True when the notice was queued.
 */
export function tripBreaker(db: Db, trip: BreakerTrip, now: number): boolean {
  const s = stmt(db, "SELECT harness, mission_id FROM sessions WHERE session_id = ?").get(trip.session_id) as { harness: string; mission_id: string | null } | undefined;
  const queues = s !== undefined && reaches(db, trip.session_id);
  const { title, body } = notice(trip, harnessLabel(s?.harness), queues);
  const r = enqueueNotification(db, {
    dedupe_key: breakerKey(trip), source_type: "circuit_breaker", severity: trip.level === "alert" ? "high" : "medium", title, body,
    mission_id: s?.mission_id ?? null, cooldown_ms: BREAKER_COOLDOWN_MS,
  }, now);
  if (r.suppressed) return false;
  if (queues) steer(db, { target: { session_id: trip.session_id }, mode: "mid_turn_advisory", message: trip.text, ttl_minutes: BREAKER_ADVISORY_TTL_MIN, force: true }, now);
  return true;
}

/** Edits of one code file since the session's last passing check within the spin window, up to `ts`. */
function editsSincePass(db: Db, session_id: string, target: string, ts: number): number {
  const windowStart = ts - SPIN_EDIT_WINDOW_MS;
  const pass = lastPassAt(db, session_id, windowStart, ts);
  return recentEditCount(db, session_id, target, pass === null ? windowStart : pass + 1, ts);
}

/** Record one wait at `ts` and return the waits within POLL_WINDOW_MS up to it. */
function notePoll(session_id: string, ts: number): number {
  const list = polls.get(session_id) ?? [];
  polls.delete(session_id); // re-inserted last: the map's order is least recently polled first
  list.push(ts);
  list.sort((a, b) => a - b);
  const newest = list[list.length - 1];
  const kept = list.filter((t) => t >= newest - POLL_WINDOW_MS).slice(-POLL_MEMORY_PER_SESSION);
  polls.set(session_id, kept);
  while (polls.size > POLL_MEMORY_SESSIONS) {
    const oldest = polls.keys().next().value;
    if (oldest === undefined) break;
    polls.delete(oldest);
  }
  return kept.filter((t) => t >= ts - POLL_WINDOW_MS && t <= ts).length;
}

/**
 * The thrash and poll breakers for one ingested event (B4.4; called inside ingestEvent's transaction, after the spin
 * check). Returns the trip that fired, or null. Only live events count; a backfilled event changes nothing, not even
 * the poll window.
 */
export function updateBreakers(db: Db, ev: BreakerEvent, now: number): BreakerTrip | null {
  if (now - ev.ts > BREAKER_FRESH_MS) return null;
  if (ev.kind === "file_edit") {
    if ((ev.status !== "ok" && ev.status !== "unconfirmed") || !ev.target || !isCodeFile(ev.target)) return null;
    const trip = thrashTrip(ev.session_id, ev.target, editsSincePass(db, ev.session_id, ev.target, ev.ts), shownFile(ev.target, ev.repo_root));
    if (trip) tripBreaker(db, trip, now);
    return trip;
  }
  if (ev.kind === "shell") {
    if (ev.completion || ev.status === "denied" || !isPollingCommand(ev.full ?? ev.target)) return null;
    const trip = pollTrip(ev.session_id, notePoll(ev.session_id, ev.ts));
    if (trip) tripBreaker(db, trip, now);
    return trip;
  }
  return null;
}

/**
 * The bloat breaker: fires once when the prompt fill crosses bloatTokens() or the transcript crosses
 * BLOAT_TRANSCRIPT_BYTES between `before` and `after` (a value already above it before never fires again). A
 * transcript of a session that compacted is not judged by its size. Marks the mission's handoff stale (markPacketDirty)
 * and then trips a nudge. Live observations only (`ts` within the live window).
 */
export function checkContextBloat(
  db: Db, session_id: string, before: { tokens: number | null; bytes: number | null }, after: { tokens: number | null; bytes: number | null }, ts: number, now: number,
): BreakerTrip | null {
  if (!isRecent(ts, now)) return null;
  const limit = bloatTokens();
  const tokensCrossed = after.tokens != null && after.tokens >= limit && !(before.tokens != null && before.tokens >= limit);
  const bytesCrossed = after.bytes != null && after.bytes >= BLOAT_TRANSCRIPT_BYTES && !(before.bytes != null && before.bytes >= BLOAT_TRANSCRIPT_BYTES);
  if (!tokensCrossed && !bytesCrossed) return null;
  const s = stmt(db, "SELECT mission_id, compaction_count FROM sessions WHERE session_id = ?").get(session_id) as { mission_id: string | null; compaction_count: number | null } | undefined;
  if (!s) return null;
  if (!tokensCrossed && Number(s.compaction_count ?? 0) > 0) return null;
  if (s.mission_id) markPacketDirty(db, s.mission_id, now);
  const trip = tokensCrossed ? bloatTrip(session_id, "tokens", after.tokens as number, !!s.mission_id) : bloatTrip(session_id, "bytes", after.bytes as number, !!s.mission_id);
  tripBreaker(db, trip, now);
  return trip;
}

/**
 * Run a breaker step so that a fault in it never undoes the caller's write: inside a transaction under a savepoint
 * (rolled back alone on a throw), else in its own transaction. A fault is logged to stderr once per process.
 */
export function breakerSafely<T>(db: Db, fn: () => T): T | null {
  try {
    if (!db.isTransaction) return tx(db, fn);
    db.exec("SAVEPOINT align_breakers");
    try {
      const out = fn();
      db.exec("RELEASE align_breakers");
      return out;
    } catch (err) {
      db.exec("ROLLBACK TO align_breakers");
      db.exec("RELEASE align_breakers");
      throw err;
    }
  } catch (err) {
    if (!faultLogged) {
      faultLogged = true;
      process.stderr.write(`align: a circuit breaker check failed and was skipped: ${(err as Error)?.message ?? String(err)}\n`);
    }
    return null;
  }
}
