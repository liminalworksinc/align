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

interface StartedRow {
  event_id: number;
  ts: number;
  workstream_id: string;
  repo_root: string | null;
  harness: string;
  kind: string;
  subagent_id: string | null;
  tool_name: string | null;
  args_redacted: string | null;
  file_hash_before: string | null;
}

const STARTED_COLS = "event_id, ts, workstream_id, repo_root, harness, kind, subagent_id, tool_name, args_redacted, file_hash_before";

/** Fold one started row into its terminal row: copy what only the start knew, repoint references, drop the start. */
export function foldStarted(db: Db, s: StartedRow, terminal: { event_id: number; ts: number }): void {
  const duration = terminal.ts >= s.ts ? terminal.ts - s.ts : null;
  stmt(
    db,
    `UPDATE exec_events SET args_redacted = COALESCE(args_redacted, ?), file_hash_before = COALESCE(file_hash_before, ?), duration_ms = COALESCE(duration_ms, ?),
       subagent_id = COALESCE(subagent_id, ?), tool_name = COALESCE(tool_name, ?) WHERE event_id = ?`,
  ).run(s.args_redacted, s.file_hash_before, duration, s.subagent_id, s.tool_name, terminal.event_id);
  stmt(db, "UPDATE guardrail_hits SET event_id = ? WHERE event_id = ?").run(terminal.event_id, s.event_id);
  stmt(db, "UPDATE open_calls SET event_id = ? WHERE event_id = ?").run(terminal.event_id, s.event_id);
  stmt(db, "DELETE FROM exec_events WHERE event_id = ?").run(s.event_id);
  const day = Math.floor(s.ts / DAY);
  const key = [day, s.workstream_id, s.repo_root ?? "", s.harness, s.kind] as const;
  stmt(db, "UPDATE rollup_events SET n = n - 1 WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND kind = ? AND status = 'started'").run(...key);
  stmt(db, "DELETE FROM rollup_events WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND kind = ? AND status = 'started' AND n <= 0").run(...key);
}

/** At ingest: a terminal row for this call just landed; fold any started row of the same call into it. */
export function foldStartedFor(db: Db, session_id: string, call_id: string, terminal: { event_id: number; ts: number }): number {
  const rows = stmt(db, `SELECT ${STARTED_COLS} FROM exec_events WHERE session_id = ? AND call_id = ? AND status = 'started' AND event_id < ?`).all(session_id, call_id, terminal.event_id) as unknown as StartedRow[];
  for (const s of rows) foldStarted(db, s, terminal);
  return rows.length;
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
    const find = stmt(db, `SELECT ${STARTED_COLS}, session_id, call_id FROM exec_events WHERE event_id > ? AND event_id <= ? AND status = 'started' AND call_id IS NOT NULL ORDER BY event_id LIMIT ?`);
    const term = stmt(db, "SELECT event_id, ts FROM exec_events WHERE session_id = ? AND call_id = ? AND status <> 'started' AND event_id > ? ORDER BY event_id LIMIT 1");
    while (performance.now() - t0 < budgetMs) {
      const rows = find.all(cursor, end, batch) as unknown as (StartedRow & { session_id: string; call_id: string })[];
      if (!rows.length) {
        cursor = end;
        break;
      }
      for (const s of rows) {
        const t = term.get(s.session_id, s.call_id, s.event_id) as { event_id: number; ts: number } | undefined;
        if (t) {
          foldStarted(db, s, t);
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
