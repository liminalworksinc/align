// One row per tool call. A hooked or transcript-read call arrives twice: "started" (before it runs) and a terminal
// status (ok, error, unconfirmed) once it finishes. Keeping both doubled exec_events and every index over it. Once the
// terminal row lands, the started row is folded into it (arguments, hash before, duration) and deleted; a started row
// with no terminal row is a call still in flight and stays (the stalled-session detector reads it).
//
// New calls are folded at ingest. Calls stored by earlier versions are folded by a background backfill in small
// time-boxed slices, so align-d never blocks hooks for long.
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { DAY } from "../time.ts";

interface CallRow {
  session_id: string;
  call_id: string;
  event_id: number;
  ts: number;
  workstream_id: string;
  repo_root: string | null;
  harness: string;
  kind: string;
  target: string | null;
  subagent_id: string | null;
  tool_name: string | null;
  args_redacted: string | null;
  file_hash_before: string | null;
  checkout: string | null;
  check_dirs: string | null;
}

const CALL_COLS = "session_id, call_id, event_id, ts, workstream_id, repo_root, harness, kind, target, subagent_id, tool_name, args_redacted, file_hash_before, checkout, check_dirs";

type StartFields = Pick<CallRow, "ts" | "args_redacted" | "file_hash_before" | "subagent_id" | "tool_name" | "checkout" | "check_dirs">;
type Terminal = { event_id: number; ts: number };

/**
 * The terminal's own fields take precedence in either arrival order, except for where the call ran: by its end the
 * shell can be in the folder the command moved to.
 */
export function copyStartFields(db: Db, s: StartFields, terminal: Terminal): void {
  const duration = terminal.ts >= s.ts ? terminal.ts - s.ts : null;
  stmt(
    db,
    `UPDATE exec_events SET args_redacted = COALESCE(args_redacted, ?), file_hash_before = COALESCE(file_hash_before, ?), duration_ms = COALESCE(duration_ms, ?),
       subagent_id = COALESCE(subagent_id, ?), tool_name = COALESCE(tool_name, ?), checkout = ?, check_dirs = ? WHERE event_id = ?`,
  ).run(s.args_redacted, s.file_hash_before, duration, s.subagent_id, s.tool_name, s.checkout, s.check_dirs, terminal.event_id);
}

type CallIdentity = Omit<CallRow, "event_id" | "args_redacted" | "file_hash_before" | "checkout" | "check_dirs">;

type CallScope = Pick<CallIdentity, "session_id" | "call_id" | "harness" | "workstream_id" | "repo_root">;
// Forward, late and historical events must agree on the same identifiers.
const SAME_CALL = `session_id = ? AND call_id = ? AND harness = ? AND workstream_id = ? AND repo_root IS ?
  AND kind = ? AND target IS ?
  AND (subagent_id IS NULL OR ? IS NULL OR subagent_id = ?)
  AND (tool_name IS NULL OR ? IS NULL OR tool_name = ?)`;

function scopeArgs(call: CallScope) {
  return [call.session_id, call.call_id, call.harness, call.workstream_id, call.repo_root] as const;
}

function identityArgs(call: CallIdentity) {
  return [...scopeArgs(call), call.kind, call.target, call.subagent_id, call.subagent_id,
    call.tool_name, call.tool_name] as const;
}

/** Do not guess between competing completions or treat a reused ID as a late start. */
export function terminalForLateStart(db: Db, call: CallIdentity): (Terminal & { span_id: string }) | null {
  const rows = stmt(db,
    `SELECT ${CALL_COLS}, span_id FROM exec_events
     WHERE ${SAME_CALL} AND ts > ? AND status <> 'started'
       AND span_id IS NOT NULL
     LIMIT 2`,
  ).all(...identityArgs(call), call.ts) as unknown as (CallRow & { span_id: string })[];
  // The incoming start is not stored yet. Count existing alternatives from
  // the terminal's perspective, since it may lack the sender's worker ID.
  if (rows.length !== 1 || matchingStarts(db, rows[0]).length) return null;
  return rows[0];
}

/** Fold one started row into its terminal row: copy what only the start knew, repoint references, drop the start. */
export function foldStarted(db: Db, s: CallRow, terminal: Terminal): void {
  copyStartFields(db, s, terminal);
  stmt(db, "UPDATE guardrail_hits SET event_id = ? WHERE event_id = ?").run(terminal.event_id, s.event_id);
  stmt(db, "DELETE FROM exec_events WHERE event_id = ?").run(s.event_id);
  stmt(db, "DELETE FROM open_calls WHERE session_id = ? AND event_id = ?").run(s.session_id, s.event_id);
  const day = Math.floor(s.ts / DAY);
  const key = [day, s.workstream_id, s.repo_root ?? "", s.harness, s.kind] as const;
  stmt(db, "UPDATE rollup_events SET n = n - 1 WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND kind = ? AND status = 'started'").run(...key);
  stmt(db, "DELETE FROM rollup_events WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND kind = ? AND status = 'started' AND n <= 0").run(...key);
}

/** The provider ID lives on exec_events. Index each open start separately.
 * Matching and cleanup also work for legacy keys because they use event_id. */
export function openCall(db: Db, sessionId: string, eventId: number, ts: number): void {
  stmt(db, "INSERT INTO open_calls (session_id, call_id, event_id, ts) VALUES (?,?,?,?)")
    .run(sessionId, `event:${eventId}`, eventId, ts);
}

function matchingStarts(db: Db, call: CallIdentity) {
  return stmt(db, `SELECT ${CALL_COLS} FROM exec_events
    WHERE ${SAME_CALL} AND status = 'started' AND ts <= ? LIMIT 2`)
    .all(...identityArgs(call), call.ts) as unknown as CallRow[];
}

/** No ordering can disambiguate two compatible starts. Keep both for audit. */
function uniqueStart(db: Db, call: CallIdentity) {
  const starts = matchingStarts(db, call);
  return starts.length === 1 ? starts[0] : null;
}

/** Use the same match for the live check and the subsequent event update. */
export function pendingCompletion(db: Db, call: CallIdentity) {
  const start = uniqueStart(db, call);
  if (!start) return null;
  const indexed = stmt(db, "SELECT 1 FROM open_calls WHERE session_id = ? AND event_id = ?");
  return {
    active: !!indexed.get(call.session_id, start.event_id),
    finish(event_id: number) {
      foldStarted(db, start, { event_id, ts: call.ts });
    },
  };
}

const CURSOR = "fold_started_cursor";
const END = "fold_started_end";

/** Record where the backfill must stop (rows after this were folded at ingest). Idempotent. */
export function scheduleFoldBackfill(db: Db): void {
  const max = (db.prepare("SELECT COALESCE(MAX(event_id), 0) AS m FROM exec_events").get() as { m: number }).m;
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run(END, String(max));
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '0')").run(CURSOR);
}

export interface FoldProgress {
  done: boolean;
  cursor: number;
  end: number;
  folded: number;
  ms: number;
}

const meta = (db: Db, k: string) => (stmt(db, "SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value;

/**
 * Fold stored started/terminal pairs, oldest first, for at most `budgetMs` (one transaction). Resumable: progress is a
 * cursor in meta. Returns done once the cursor passes the event id recorded when the backfill was scheduled.
 */
export function foldBackfillSlice(db: Db, budgetMs = 15, batch = 50): FoldProgress {
  const t0 = performance.now();
  const endRaw = meta(db, END);
  if (endRaw == null) return { done: true, cursor: 0, end: 0, folded: 0, ms: 0 };
  const end = Number(endRaw);
  let cursor = Number(meta(db, CURSOR) ?? 0);
  if (cursor >= end) return { done: true, cursor, end, folded: 0, ms: 0 };
  let folded = 0;
  tx(db, () => {
    const find = stmt(db, `SELECT ${CALL_COLS} FROM exec_events WHERE event_id > ? AND event_id <= ? AND status = 'started' AND call_id IS NOT NULL ORDER BY event_id LIMIT ?`);
    const term = stmt(db, `SELECT ${CALL_COLS} FROM exec_events WHERE ${SAME_CALL} AND status <> 'started' AND event_id > ? AND ts >= ? LIMIT 2`);
    while (performance.now() - t0 < budgetMs) {
      const rows = find.all(cursor, end, batch) as unknown as CallRow[];
      if (!rows.length) {
        cursor = end;
        break;
      }
      for (const s of rows) {
        const candidates = term.all(...identityArgs(s), s.event_id, s.ts) as unknown as CallRow[];
        const terminal = candidates.length === 1 ? candidates[0] : null;
        if (terminal && uniqueStart(db, terminal)?.event_id === s.event_id) {
          foldStarted(db, s, terminal);
          folded++;
        }
        cursor = s.event_id;
        if (performance.now() - t0 >= budgetMs) break;
      }
    }
    stmt(db, "UPDATE meta SET value = ? WHERE key = ?").run(String(cursor), CURSOR);
  });
  return { done: cursor >= end, cursor, end, folded, ms: performance.now() - t0 };
}

/** Free pages left in the file as slack for new rows, so the file is not shrunk only to grow again (4 MB at 4 KB pages). */
export const KEEP_FREE_PAGES = 1024;

export interface VacuumProgress {
  /** False until the database is in incremental-vacuum mode (new databases are; older ones after v12 or align compact). */
  incremental: boolean;
  freed_pages: number;
  free_pages: number;
  page_size: number;
  ms: number;
}

const pragma = (db: Db, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0];

/**
 * Return free pages (left by retention, the fold and ordinary churn) to the file system for at most `budgetMs`, `step`
 * pages per SQLite call, keeping `keep` pages as slack. The file shrinks at the next WAL checkpoint.
 */
export function vacuumSlice(db: Db, budgetMs = 15, step = 256, keep = KEEP_FREE_PAGES): VacuumProgress {
  const t0 = performance.now();
  const page_size = pragma(db, "page_size");
  let free = pragma(db, "freelist_count");
  if (pragma(db, "auto_vacuum") !== 2) return { incremental: false, freed_pages: 0, free_pages: free, page_size, ms: 0 };
  let freed = 0;
  while (free > keep && performance.now() - t0 < budgetMs) {
    db.exec(`PRAGMA incremental_vacuum(${Math.min(step, free - keep)})`);
    const now = pragma(db, "freelist_count");
    if (now >= free) break;
    freed += free - now;
    free = now;
  }
  return { incremental: true, freed_pages: freed, free_pages: free, page_size, ms: performance.now() - t0 };
}
