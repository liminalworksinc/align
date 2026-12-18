// On a Call and fleet-wide pauses (spec 5.4). The only writer of fleet_state's call and pause columns (on_a_call,
// on_a_call_since, paused_by_call_json; B3). Every pause and resume goes through mailbox.ts control(), which writes the
// session's pause_origin and paused_by and the latch file the hook clients read offline.
//
// - callOn: pause every active session that ran network-heavy work in the last 5 minutes (origin "on_a_call") and
//   remember exactly which ones, so the call's end restores only those.
// - joinCall: a session that starts network-heavy work during the call is paused and added (the hook path, B4.3).
// - callOff: resume only the sessions whose pause is still the call's, leave the rest paused, clear the call, and queue
//   CALL_DONE_TEXT for each resumed session; the caller wakes them with the returned message ids.
// - pauseAll / resumeAll: pause every live session (origin "fleet_all"); resume only those pauses, never a person's or
//   an agent's own pause, a call pause or a breaker pause (Conflicts 26, F10).
// - pauseMission: pause every live session of one mission (an ordinary "manual" pause).
//
// callOff and resumeAll loosen what agents can do; a surface reaches them only through relax.ts applyRelaxAction with a
// fleet_resume confirmation (D34). Here they are plain engine functions. Nothing here awaits inside tx().
//
// The lock watch (engine/lock-watch.ts, D33) puts back a call or a call pause that was lifted outside Align through
// restoreCallPause, and a pause-all pause through restoreFleetAllPause, so the call columns keep this one writer module
// and every pause still goes through control().
//
// The call state is part of the lock mirror the hook clients read offline (engine/lock-mirror.ts). The callers of
// callOn, joinCall, callOff, pauseAll and resumeAll rewrite it with writeLockMirror once their write commits
// (applyRelaxAction for callOff and resumeAll, the mission guard for joinCall, the fleet CLI for callOn and
// pauseAll). This module does not import lock-mirror.ts, which reads fleet_state by SQL, so the engine import graph
// stays acyclic (lock-mirror -> modes -> fleet).
import { createHash } from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { CALL_PAUSE_TEXT, verifyPausePath } from "../pause.ts";
import type { Actor } from "./confirm.ts";
import { control, latchFile, PAUSE_ORIGINS, steer, type PauseOrigin } from "./mailbox.ts";
import { isBrowserMcp, isNetworkHeavyCommand } from "./network-heavy.ts";

export { CALL_PAUSE_TEXT };
export { isBrowserMcp, isNetworkHeavyCall, isNetworkHeavyCommand } from "./network-heavy.ts";
/** Queued (next_turn) for every session the call's end resumes (B7). */
export const CALL_DONE_TEXT = "Call finished; resume cleanly from your last step.";
/** Queued (next_turn) for every session resume-all resumes. */
export const FLEET_RESUMED_TEXT = "Align resumed this session. Continue from your last step.";
/** How far back callOn looks for network-heavy work. */
export const NETWORK_WINDOW_MS = 5 * 60_000;
/** callOn reads at most this many event rows in all. */
export const NETWORK_SCAN_MAX_ROWS = 200;
/** pauseAll and pauseMission also pause idle sessions that were active this recently (older idle ones are left). */
export const PAUSE_IDLE_WINDOW_MS = 24 * 3_600_000;
/** The latch reason (latches.reason) of a call pause. */
const CALL_REASON = "on a call";
const PAUSE_ALL_REASON = "paused with every session (align fleet pause-all)";
const PAUSE_MISSION_REASON = "paused with its mission";

export interface FleetState {
  on_a_call: boolean;
  since: number | null;
  /** The sessions the call paused (and the ones that joined it), in order. */
  paused: string[];
}

export interface WakeMessage {
  session_id: string;
  message_id: string;
}

// ---- Fleet state ----------------------------------------------------------------------------------------------------

function parseIds(json: string | null | undefined): string[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.length > 0))] : [];
  } catch {
    return [];
  }
}

/** The call state (singleton row 1). A missing row or an unreadable list reads as no call and no ids. */
export function readFleet(db: Db): FleetState {
  const r = stmt(db, "SELECT on_a_call, on_a_call_since, paused_by_call_json FROM fleet_state WHERE id = 1").get() as
    | { on_a_call: number; on_a_call_since: number | null; paused_by_call_json: string }
    | undefined;
  if (!r) return { on_a_call: false, since: null, paused: [] };
  return { on_a_call: Number(r.on_a_call) === 1, since: r.on_a_call_since == null ? null : Number(r.on_a_call_since), paused: parseIds(r.paused_by_call_json) };
}

function writeCall(db: Db, on: boolean, since: number | null, ids: readonly string[], now: number): void {
  stmt(db, "INSERT INTO fleet_state (id, on_a_call, updated_at) VALUES (1, 0, ?) ON CONFLICT(id) DO NOTHING").run(now);
  stmt(db, "UPDATE fleet_state SET on_a_call = ?, on_a_call_since = ?, paused_by_call_json = ?, updated_at = ? WHERE id = 1").run(on ? 1 : 0, since, JSON.stringify(ids), now);
}

/**
 * Active sessions that ran network-heavy work in the last NETWORK_WINDOW_MS (shell and git commands, browser MCP
 * calls). Reads at most NETWORK_SCAN_MAX_ROWS event rows in all, shared out across the active sessions (newest first),
 * and stops reading a session at its first heavy row.
 */
export function networkHeavySessions(db: Db, now: number): string[] {
  const sessions = stmt(db, "SELECT session_id FROM sessions WHERE status = 'active' ORDER BY last_active_at DESC LIMIT ?").all(NETWORK_SCAN_MAX_ROWS) as { session_id: string }[];
  if (!sessions.length) return [];
  const per = Math.max(1, Math.floor(NETWORK_SCAN_MAX_ROWS / sessions.length));
  const rows = stmt(db,
    `SELECT kind, target FROM exec_events WHERE session_id = ? AND ts >= ? AND ts <= ? AND kind IN ('shell','git','mcp') AND status <> 'denied'
     ORDER BY ts DESC LIMIT ?`,
  );
  const out: string[] = [];
  let budget = NETWORK_SCAN_MAX_ROWS;
  for (const s of sessions) {
    if (budget <= 0) break;
    const take = Math.min(per, budget);
    const evs = rows.all(s.session_id, now - NETWORK_WINDOW_MS, now, take) as { kind: string; target: string | null }[];
    budget -= evs.length;
    if (evs.some((e) => (e.kind === "mcp" ? isBrowserMcp(e.target) : isNetworkHeavyCommand(e.target)))) out.push(s.session_id);
  }
  return out;
}

function sessionStatus(db: Db, session_id: string): { status: string; pause_origin: string | null } | undefined {
  return stmt(db, "SELECT status, pause_origin FROM sessions WHERE session_id = ?").get(session_id) as { status: string; pause_origin: string | null } | undefined;
}

/** Check every latch path first, so a folder that is not private stops the whole change before any file is written. */
function checkLatchPaths(home: string | null, ids: readonly string[]): void {
  if (!home) return;
  for (const id of ids) verifyPausePath(latchFile(home, id));
}

function pause(db: Db, home: string | null, session_id: string, reason: string, origin: "on_a_call" | "fleet_all" | "manual", by: Actor, now: number): void {
  control(db, home, { session_id, action: "pause", reason }, now, home !== null, { origin, by });
}

/**
 * The Windows refusal for a call and pause-all (D21): ending either needs the person's approval key (call off and
 * resume-all), which Windows does not have yet, and neither has an end time, so neither starts there.
 */
export const FLEET_WIN32_TEXT =
  "On Windows Align cannot start a call or pause-all: ending one needs your approval key, and Align has none for Windows yet. Set a lock with an end time instead, for example align mode design-only --ttl 1h.";

/**
 * Turn On a Call on: pause each active session with network-heavy work in the last 5 minutes (origin "on_a_call",
 * paused_by `by`), and record the call (on_a_call, its start, the paused ids). A session that is already paused, for
 * any reason, is not a candidate and keeps its own pause. Calling it again during a call pauses newcomers and keeps the
 * start time. Throws FLEET_WIN32_TEXT on win32 (D21: it could never end there).
 */
export function callOn(db: Db, home: string | null, now: number, by: Actor, platform: NodeJS.Platform = process.platform): { paused: string[]; since: number } {
  if (platform === "win32") throw new Error(FLEET_WIN32_TEXT);
  return tx(db, () => {
    const fleet = readFleet(db);
    const todo = networkHeavySessions(db, now);
    checkLatchPaths(home, todo);
    const list = [...fleet.paused];
    for (const id of todo) {
      pause(db, home, id, CALL_REASON, "on_a_call", by, now);
      if (!list.includes(id)) list.push(id);
    }
    const since = fleet.on_a_call && fleet.since != null ? fleet.since : now;
    writeCall(db, true, since, list, now);
    return { paused: todo, since };
  });
}

/**
 * During a call, pause one more session that started network-heavy work (origin "on_a_call", paused_by `by`, Align
 * itself by default) and add it to the call's list. False when no call is on, the session is unknown, or it is
 * already paused.
 */
export function joinCall(db: Db, home: string | null, session_id: string, now: number, by: Actor = "auto_policy"): boolean {
  return tx(db, () => {
    const fleet = readFleet(db);
    if (!fleet.on_a_call) return false;
    const s = sessionStatus(db, session_id);
    if (!s || s.status === "paused") return false;
    checkLatchPaths(home, [session_id]);
    pause(db, home, session_id, CALL_REASON, "on_a_call", by, now);
    const list = fleet.paused.includes(session_id) ? fleet.paused : [...fleet.paused, session_id];
    writeCall(db, true, fleet.since ?? now, list, now);
    return true;
  });
}

/**
 * The sessions ending the call would resume, and the ones it would keep paused, as callOff picks them: the call's list
 * plus any session still marked "on_a_call", each resumed only while its pause is still the call's (a session paused
 * again by hand during the call, or a pause-all, is kept), and a listed session that no longer exists skipped. The
 * call-off confirmation statement (relax.ts) counts the same set, so the person approves the number that is resumed.
 */
export function callResumeIds(db: Db): { resume: string[]; keep: string[] } {
  const fleet = readFleet(db);
  const marked = (stmt(db, "SELECT session_id FROM sessions WHERE status = 'paused' AND pause_origin = 'on_a_call'").all() as { session_id: string }[]).map((r) => r.session_id);
  const resume: string[] = [];
  const keep: string[] = [];
  for (const id of new Set([...fleet.paused, ...marked])) {
    const s = sessionStatus(db, id);
    if (!s) continue;
    if (s.pause_origin === "on_a_call") resume.push(id);
    else keep.push(id);
  }
  return { resume, keep };
}

/**
 * End the call: resume each session whose pause is still the call's (the call's list, plus any session still marked
 * "on_a_call", so none is left held by a call that is over), keep the others paused (a pause made by hand during the
 * call, a pause-all), clear the call, and queue CALL_DONE_TEXT (next_turn, forced) for each resumed session. Returns
 * the queued message ids for the caller to wake.
 */
export function callOff(db: Db, home: string | null, now: number): { resumed: string[]; kept: string[]; messages: WakeMessage[] } {
  return tx(db, () => {
    const { resume: resumed, keep: kept } = callResumeIds(db);
    for (const id of resumed) control(db, home, { session_id: id, action: "resume", reason: "call finished" }, now, false, { endCall: true });
    writeCall(db, false, null, [], now);
    const messages: WakeMessage[] = [];
    for (const id of resumed) {
      const m = steer(db, { target: { session_id: id }, mode: "next_turn", message: CALL_DONE_TEXT, force: true }, now).messages[0];
      if (m) messages.push({ session_id: id, message_id: m.message_id });
    }
    return { resumed, kept, messages };
  });
}

/** Live sessions that are not paused: active or waiting, and idle ones active in the last PAUSE_IDLE_WINDOW_MS. */
function liveUnpaused(db: Db, now: number, mission_id: string | null): string[] {
  const rows = stmt(db,
    `SELECT session_id FROM sessions
     WHERE (status IN ('active','waiting_for_input') OR (status = 'idle' AND last_active_at >= ?))
       AND (? IS NULL OR mission_id = ?)
     ORDER BY last_active_at DESC`,
  ).all(now - PAUSE_IDLE_WINDOW_MS, mission_id, mission_id) as { session_id: string }[];
  return rows.map((r) => r.session_id);
}

/**
 * Pause every live session that is not paused (origin "fleet_all", paused_by `by`). Returns the paused ids. Throws
 * FLEET_WIN32_TEXT on win32 (D21: only resume-all, which needs the approval key, ends it).
 */
export function pauseAll(db: Db, home: string | null, now: number, by: Actor, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") throw new Error(FLEET_WIN32_TEXT);
  return tx(db, () => {
    const ids = liveUnpaused(db, now, null);
    checkLatchPaths(home, ids);
    for (const id of ids) pause(db, home, id, PAUSE_ALL_REASON, "fleet_all", by, now);
    return ids;
  });
}

/** The ids pause-all still holds (paused, origin "fleet_all"), sorted: the set a resume_all confirmation names. */
export function pausedByAllIds(db: Db): string[] {
  return (stmt(db, "SELECT session_id FROM sessions WHERE status = 'paused' AND pause_origin = 'fleet_all'").all() as { session_id: string }[])
    .map((r) => r.session_id)
    .sort();
}

/** sha256 (hex) of the canonical JSON list of these ids, sorted: the `paused_sha256` of a resume_all confirmation. */
export function pausedSetSha256(ids: readonly string[]): string {
  return createHash("sha256").update(canonicalJson([...ids].sort())).digest("hex");
}

/**
 * Resume the sessions pause-all paused (pause_origin still "fleet_all") and queue FLEET_RESUMED_TEXT for each.
 * A person's or an agent's own pause, a call pause and a breaker pause stay. Returns the queued message ids to wake.
 */
export function resumeAll(db: Db, home: string | null, now: number): { resumed: string[]; messages: WakeMessage[] } {
  return tx(db, () => {
    const ids = (stmt(db, "SELECT session_id FROM sessions WHERE status = 'paused' AND pause_origin = 'fleet_all' ORDER BY last_active_at DESC").all() as { session_id: string }[]).map((r) => r.session_id);
    const resumed: string[] = [];
    for (const id of ids) {
      // control() refuses a session a running call holds; that one stays paused until the call ends.
      try {
        control(db, home, { session_id: id, action: "resume", reason: "resumed with every session" }, now, false, { endFleet: true });
        resumed.push(id);
      } catch (err) {
        if ((err as { code?: string }).code !== "call_pause") throw err;
      }
    }
    const messages: WakeMessage[] = [];
    for (const id of resumed) {
      const m = steer(db, { target: { session_id: id }, mode: "next_turn", message: FLEET_RESUMED_TEXT, force: true }, now).messages[0];
      if (m) messages.push({ session_id: id, message_id: m.message_id });
    }
    return { resumed, messages };
  });
}

/** Pause every live session of one mission that is not paused (an ordinary "manual" pause by `by`). Returns the ids. */
export function pauseMission(db: Db, home: string | null, mission_id: string, now: number, by: Actor): string[] {
  if (typeof mission_id !== "string" || !mission_id) return [];
  return tx(db, () => {
    const ids = liveUnpaused(db, now, mission_id);
    checkLatchPaths(home, ids);
    for (const id of ids) pause(db, home, id, PAUSE_MISSION_REASON, "manual", by, now);
    return ids;
  });
}


// ---- Putting a call back (D33) --------------------------------------------------------------------------------------

/** One session's call pause as the lock watch last saw it. */
export interface CallPausedSession {
  session_id: string;
  origin: PauseOrigin;
  by: Actor | null;
  reason: string | null;
  /** The session's sessions row as last seen (column name to value), so a row deleted outside Align can be written back. */
  row?: Readonly<Record<string, unknown>>;
}

/**
 * Write a held session's sessions row back as the lock watch last saw it, when another program deleted it (D33): no
 * Align path deletes a sessions row, so a pause cannot end that way. Only the table's own columns are written, and
 * only for the row of this session. False when there is no copy or nothing was written.
 */
function putSessionBack(db: Db, session_id: string, row: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!row || row.session_id !== session_id) return false;
  const columns = new Set((stmt(db, "SELECT name FROM pragma_table_info('sessions')").all() as { name: string }[]).map((c) => c.name));
  const cols = Object.keys(row).filter((c) => columns.has(c));
  const values = cols.map((c) => {
    const v = row[c];
    return v === null || typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? v : null;
  });
  if (!cols.includes("session_id")) return false;
  const r = stmt(db, `INSERT OR IGNORE INTO sessions (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values);
  return Number(r.changes) === 1;
}

/** The call as the lock watch keeps it: its start, the ids it holds, and each held session's pause. */
export interface CallPauseSnapshot {
  since: number;
  paused: readonly string[];
  sessions: readonly CallPausedSession[];
}

/**
 * Put a call that was turned off or changed outside Align back as the snapshot holds it (on, the same start, every id
 * the snapshot or the current list holds), and pause again each session in `repause` that the snapshot holds, with its
 * own origin, actor and reason (control() writes the latch row, the session and the latch file). A session whose row
 * was deleted is written back from the snapshot's copy first (putSessionBack); one with no copy is skipped. One tx();
 * the caller rewrites the lock mirror.
 *
 * The caller decided from reads made before this transaction, so a person's call off may have committed in between
 * (the lock watch reads while the CLI's call-off transaction is open). Inside the transaction the call is read again:
 * when it is no longer on with the snapshot's start and `endedWithProof(snap.since)` says a person's verified call off
 * ended it, nothing is written and `ended` is true. Returns the ids paused again.
 */
export function restoreCallPause(
  db: Db, home: string | null, snap: CallPauseSnapshot, repause: readonly string[], now: number, endedWithProof: (since: number) => boolean = () => false,
): { ended: boolean; repaused: string[] } {
  return tx(db, () => {
    const fleet = readFleet(db);
    if ((!fleet.on_a_call || fleet.since !== snap.since) && endedWithProof(snap.since)) return { ended: true, repaused: [] };
    const list = [...snap.paused];
    if (fleet.on_a_call && fleet.since === snap.since) for (const id of fleet.paused) if (!list.includes(id)) list.push(id);
    if (!fleet.on_a_call || fleet.since !== snap.since || list.length !== fleet.paused.length || list.some((id, i) => fleet.paused[i] !== id)) {
      writeCall(db, true, snap.since, list, now);
    }
    const done: string[] = [];
    for (const id of repause) {
      const s = snap.sessions.find((x) => x.session_id === id);
      if (!s || (!sessionStatus(db, id) && !putSessionBack(db, id, s.row))) continue;
      const origin: PauseOrigin = PAUSE_ORIGINS.has(s.origin) ? s.origin : "on_a_call";
      control(db, home, { session_id: id, action: "pause", reason: s.reason ?? CALL_REASON }, now, home !== null, { origin, ...(s.by ? { by: s.by } : {}) });
      done.push(id);
    }
    return { ended: false, repaused: done };
  });
}


/**
 * Pause again, with origin "fleet_all", each session in `repause` that pause-all held and that was resumed or changed
 * outside Align (no verified resume-all): the lock watch's restore for a pause-all pause (D33, D34), each pause through
 * control() with the snapshot's actor and reason. A session whose row was deleted is written back from the snapshot's
 * copy first (putSessionBack); one with no copy is skipped. One tx(); the caller rewrites the lock mirror. Inside the transaction `endedWithProof()` is asked again, so a person's resume-all that
 * committed after the caller's reads is never undone: then nothing is written and `ended` is true. A session in
 * `notBreaker` whose origin reads "breaker" was not paused by the budget breaker (the lock watch holds no record of
 * align-d's own budget pause for it): its origin is put back to "fleet_all" first, since control() keeps a breaker
 * pause over any other and an origin rewritten with SQL would otherwise stay out of pause-all (and of resume-all's set).
 */
export function restoreFleetAllPause(
  db: Db, home: string | null, sessions: readonly CallPausedSession[], repause: readonly string[], now: number, endedWithProof: () => boolean = () => false,
  notBreaker: ReadonlySet<string> = new Set(),
): { ended: boolean; repaused: string[] } {
  return tx(db, () => {
    if (endedWithProof()) return { ended: true, repaused: [] };
    const done: string[] = [];
    for (const id of repause) {
      const s = sessions.find((x) => x.session_id === id);
      if (!s || (!sessionStatus(db, id) && !putSessionBack(db, id, s.row))) continue;
      if (notBreaker.has(id)) stmt(db, "UPDATE sessions SET pause_origin = 'fleet_all' WHERE session_id = ? AND pause_origin = 'breaker'").run(id);
      control(db, home, { session_id: id, action: "pause", reason: s.reason ?? PAUSE_ALL_REASON }, now, home !== null, { origin: "fleet_all", ...(s.by ? { by: s.by } : {}) });
      done.push(id);
    }
    return { ended: false, repaused: done };
  });
}
