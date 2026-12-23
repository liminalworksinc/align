// What the record lacks, and since when: the calls hooks could not hand to align-d (missed-calls.ts), counted per
// session once the coding app's own log had its chance to fill them in, and when align-d was last at work.
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { MISSED_CWD_MAX, MISSED_FILE, MISSED_ID_MAX, MISSED_MAX_BYTES, type MissedLine } from "../missed-calls.ts";
import { DAY, MIN } from "../time.ts";
import { markPacketsChanged } from "./handoff.ts";
import { ingestEvent, markIdle, touchSession, type ExecEventInput } from "./ingest.ts";

/**
 * How old a line is before it is judged: a log that began meanwhile is found within a minute and read within seconds,
 * and a request that got no answer in time is long in the record.
 */
export const MISSED_SETTLE_MS = 90_000;
/** A reader that cannot finish a round holds the judgement up no longer than this. */
const MISSED_WAIT_MAX_MS = 10 * MIN;
/** An event without a call id that align-d recorded late lies this close to its line. */
const NEAR_MS = 2_000;
/** Older lines say nothing the record still shows. */
const KEEP_MS = 30 * DAY;

const name = (v: unknown, max: number): v is string => typeof v === "string" && v !== "" && v.length <= max && !/\p{Cc}/u.test(v);

/** The lines a hook wrote (missed-calls.ts). Any program of this user can write the file, so a line out of its bounds is dropped. */
function linesOf(file: string, now: number): MissedLine[] {
  const buf = Buffer.alloc(MISSED_MAX_BYTES + 8 * 1024);
  const fd = fs.openSync(file, "r");
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const out: MissedLine[] = [];
  for (const raw of buf.toString("utf8", 0, n).split("\n")) {
    if (!raw) continue;
    try {
      const l = JSON.parse(raw) as MissedLine;
      if (!(l.t > now - KEEP_MS && l.t <= now + MIN) || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(l.app) || !name(l.session, MISSED_ID_MAX) || !["call", "start", "stop"].includes(l.what)) continue;
      out.push({ ...l, call: name(l.call, MISSED_ID_MAX) ? l.call : null, cwd: name(l.cwd, MISSED_CWD_MAX) && path.isAbsolute(l.cwd) ? l.cwd : null });
    } catch {
      /* cut off by a crash */
    }
  }
  return out;
}

/** The missions of these sessions. */
export const missionsOf = (db: Db, sessions: Iterable<string>): string[] =>
  [...new Set(sessions)].map((id) => (stmt(db, "SELECT mission_id FROM sessions WHERE session_id = ?").get(id) as { mission_id: string | null } | undefined)?.mission_id).filter((m): m is string => !!m);

const CALLS = "kind NOT IN ('control','model_step','steer_delivered')";

/**
 * A call without an id is on record when the session's call before it was seen to begin only, or when align-d took it
 * after the hook gave up: then one event close to the line, which no other line stands for, is it.
 */
function recordedWithoutId(db: Db, l: MissedLine, used: Set<number>): boolean {
  const before = stmt(db, `SELECT event_id, status FROM exec_events INDEXED BY ev_session_ts WHERE session_id = ? AND ts <= ? AND ${CALLS} ORDER BY ts DESC, event_id DESC LIMIT 1`)
    .get(l.session, l.t) as { event_id: number; status: string } | undefined;
  const near = before?.status === "started" ? [before] : l.unsent ? []
    : stmt(db, `SELECT event_id FROM exec_events INDEXED BY ev_session_ts WHERE session_id = ? AND ts >= ? AND ts <= ? AND ${CALLS} ORDER BY ABS(ts - ?)`)
      .all(l.session, l.t - NEAR_MS, l.t + NEAR_MS, l.t) as { event_id: number }[];
  const it = near.find((r) => !used.has(r.event_id));
  if (it) used.add(it.event_id);
  return it !== undefined;
}

/**
 * Whether the record has this call, under its id (or its items' "<id>#<n>"). A call it saw begin has ended by now, and
 * nobody can say how: "unconfirmed", or it would run for good.
 */
function recorded(db: Db, l: MissedLine, now: number, used: Set<number>): boolean {
  if (!l.call) return recordedWithoutId(db, l, used);
  const rows = stmt(db, "SELECT call_id, status, harness, kind, target, tool_name, subagent_id, repo_root, git_branch FROM exec_events WHERE session_id = ? AND call_id >= ? AND call_id < ?")
    .all(l.session, l.call, `${l.call}$`) as unknown as (Pick<ExecEventInput, "harness" | "kind" | "target" | "tool_name" | "subagent_id" | "repo_root" | "git_branch"> & { call_id: string; status: string })[];
  if (l.what === "call" && rows.length && rows.every((r) => r.status === "started")) {
    for (const r of rows) ingestEvent(db, { ...r, session_id: l.session, capture_tier: "watcher", ts: l.t, status: "unconfirmed" }, now);
  }
  return rows.length > 0;
}

/**
 * Judge the calls the hooks could not hand over. `readTo`: every log align-d reads was read at least up to this time
 * (null: it reads none); `logged`: whether a session's record is its log. Returns how many are missing from the record
 * for good. The file is set aside first, so hooks go on writing to a new one, and it is judged as a whole once its
 * newest line is old enough.
 */
export function takeMissed(db: Db, home: string, now: number, readTo: number | null, logged: (session_id: string) => boolean = () => false): number {
  const file = path.join(home, MISSED_FILE);
  const taken = `${file}.taken`;
  if (!fs.existsSync(taken)) {
    if (!fs.existsSync(file)) return 0;
    fs.renameSync(file, taken);
  }
  const lines = linesOf(taken, now);
  const newest = Math.min(now, lines.reduce((t, l) => Math.max(t, l.t), 0));
  if (lines.length && now - newest < MISSED_SETTLE_MS) return 0;
  if (lines.length && readTo !== null && readTo < newest + MISSED_SETTLE_MS && now - newest < MISSED_WAIT_MAX_MS) return 0;
  const missing = new Map<string, { app: string; cwd: string | null; calls: number; from: number; to: number; stop: number | null }>();
  let calls = 0;
  const used = new Set<number>();
  // Codex names a call a script makes one way in its hooks and another in its log, so no id is looked for there.
  const inLog = (l: MissedLine): boolean => readTo !== null && readTo >= l.t && logged(l.session);
  tx(db, () => {
    for (const l of lines) {
      if (l.what !== "stop" && (inLog(l) || recorded(db, l, now, used))) continue;
      const m = missing.get(l.session) ?? { app: l.app, cwd: null, calls: 0, from: l.t, to: l.t, stop: null };
      m.cwd ??= l.cwd;
      if (l.what === "stop") m.stop = l.t;
      else {
        if (!m.calls++) m.from = l.t;
        m.from = Math.min(m.from, l.t);
        m.to = Math.max(m.to, l.t);
      }
      missing.set(l.session, m);
    }
    for (const [session_id, m] of missing) {
      const known = stmt(db, "SELECT last_active_at FROM sessions WHERE session_id = ?").get(session_id) as { last_active_at: number } | undefined;
      // A session that lived only while align-d was off is on record with what is known of it.
      if (!known && !m.calls) continue;
      if (!known) touchSession(db, { session_id, harness: m.app, capture_tier: "watcher", cwd: m.cwd ?? undefined, kind: "control", status: "ok" }, m.to, now);
      if (m.calls) {
        stmt(db, `UPDATE sessions SET missed_calls = missed_calls + ?, missed_from = MIN(COALESCE(missed_from, ?), ?), missed_to = MAX(COALESCE(missed_to, ?), ?) WHERE session_id = ?`)
          .run(m.calls, m.from, m.from, m.to, m.to, session_id);
        calls += m.calls;
      }
      if (m.stop !== null && m.stop >= m.to && (known?.last_active_at ?? 0) <= m.stop) markIdle(db, session_id, m.stop);
    }
    markPacketsChanged(db, missionsOf(db, missing.keys()));
  });
  fs.rmSync(taken, { force: true });
  return calls;
}

const SEEN = "service_seen_at";
const UNREAD = "service_unread_since";

const metaTime = (db: Db, key: string): number | null => {
  const v = Number((stmt(db, "SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value);
  return Number.isFinite(v) && v > 0 ? v : null;
};
const setMetaTime = (db: Db, key: string, at: number): void => {
  stmt(db, "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(key, String(at));
};

/** align-d is at work now: at its start, twice a minute, and when it stops. */
export const noteServiceSeen = (db: Db, now: number): void => setMetaTime(db, SEEN, now);

/** align-d starts and reads the coding apps' logs: until it read them once, the record lacks what happened since it was last at work. */
export function noteServiceStart(db: Db, now: number): void {
  const since = serviceUnreadSince(db) ?? serviceSeenAt(db, now);
  if (since !== null) setMetaTime(db, UNREAD, since);
  noteServiceSeen(db, now);
}

/** Every log was read since the start. */
export const noteLogsRead = (db: Db): void => void stmt(db, "DELETE FROM meta WHERE key = ?").run(UNREAD);

/** Since when the record of a service that runs again may still lack work, or null. */
export const serviceUnreadSince = (db: Db): number | null => metaTime(db, UNREAD);

/**
 * When align-d was last at work on this record: its own note, or the newest thing on record when that is later (an older
 * version, which writes no note). Null for a record that has neither.
 */
export function serviceSeenAt(db: Db, now = Date.now()): number | null {
  const newest = (stmt(db, "SELECT MAX(last_active_at) AS at FROM sessions WHERE last_active_at <= ?").get(now) as { at: number | null }).at;
  const seen = Math.max(metaTime(db, SEEN) ?? 0, newest ?? 0);
  return seen || null;
}
