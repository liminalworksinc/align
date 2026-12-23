import { stmt } from "../db/open.ts";
// Ingest-time rollups and the window splitter that reads them. A window is answered from daily rollups for every whole
// UTC day inside it, plus raw rows for the partial days at its edges, so query cost tracks days, not events.
import type { Db } from "../db/open.ts";
import { DAY, MIN, type ResolvedWindow } from "../time.ts";

export const COLLISION_WINDOW_MS = 30 * MIN;

const day = (ts: number) => Math.floor(ts / DAY);

export function bumpEvent(
  db: Db,
  e: { ts: number; workstream_id: string; repo_root: string | null; harness: string; kind: string; status: string; target: string | null },
): void {
  stmt(db,
    `INSERT INTO rollup_events (day, workstream_id, repo_root, harness, kind, status, n) VALUES (?,?,?,?,?,?,1)
     ON CONFLICT DO UPDATE SET n = n + 1`,
  ).run(day(e.ts), e.workstream_id, e.repo_root ?? "", e.harness, e.kind, e.status);
  if (e.kind === "file_edit" && (e.status === "ok" || e.status === "unconfirmed") && e.target) {
    stmt(db,
      `INSERT INTO rollup_edits (day, workstream_id, repo_root, harness, target, n) VALUES (?,?,?,?,?,1)
       ON CONFLICT DO UPDATE SET n = n + 1`,
    ).run(day(e.ts), e.workstream_id, e.repo_root ?? "", e.harness, e.target);
  }
}

export function bumpSpend(
  db: Db,
  s: { ts: number; workstream_id: string | null; repo_root: string | null; harness: string; model: string; pricing_basis: string; cost_micros: number | null; input: number; output: number; cache_read: number; cache_write: number },
  sign: 1 | -1 = 1,
): void {
  stmt(db,
    `INSERT INTO rollup_spend (day, workstream_id, repo_root, harness, model, pricing_basis, requests, micros, input, output, cache_read, cache_write)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, micros = micros + excluded.micros, input = input + excluded.input,
       output = output + excluded.output, cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`,
  ).run(day(s.ts), s.workstream_id ?? "", s.repo_root ?? "", s.harness, s.model, s.pricing_basis, sign, sign * (s.cost_micros ?? 0), sign * s.input, sign * s.output, sign * s.cache_read, sign * s.cache_write);
}

/**
 * Record a collision if another session edited the same repo file within 30 minutes either side of this edit. Looking
 * both ways keeps backfilled (out-of-order) transcript events correct.
 */
export function detectCollision(db: Db, e: { ts: number; session_id: string; workstream_id: string; repo_root: string | null; target: string | null; kind: string; status: string }): string | null {
  if (e.kind !== "file_edit" || !(e.status === "ok" || e.status === "unconfirmed") || !e.repo_root || !e.target) return null;
  const other = stmt(db,
      `SELECT session_id, ts, workstream_id FROM exec_events WHERE repo_root = ? AND target = ? AND ts >= ? AND ts <= ?
         AND session_id <> ? AND kind = 'file_edit' AND status IN ('ok','unconfirmed') ORDER BY ABS(ts - ?), ts DESC, event_id DESC LIMIT 1`,
    )
    .get(e.repo_root, e.target, e.ts - COLLISION_WINDOW_MS, e.ts + COLLISION_WINDOW_MS, e.session_id, e.ts) as
      | { session_id: string; ts: number; workstream_id: string }
      | undefined;
  if (!other) return null;
  const [a, b] = [e.session_id, other.session_id].sort();
  const latest = e.ts >= other.ts ? e : other;
  stmt(db,
    `INSERT INTO collisions (repo_root, target, session_a, session_b, workstream_id, first_ts, last_ts, edits) VALUES (?,?,?,?,?,?,?,2)
     ON CONFLICT DO UPDATE SET first_ts = MIN(first_ts, excluded.first_ts), last_ts = MAX(last_ts, excluded.last_ts), edits = edits + 1,
       workstream_id = CASE WHEN excluded.last_ts > last_ts OR ? >= last_ts THEN excluded.workstream_id ELSE workstream_id END`,
  ).run(e.repo_root, e.target, a, b, latest.workstream_id, Math.min(e.ts, other.ts), latest.ts, e.ts);
  return other.session_id;
}

export interface WindowParts {
  /** Whole UTC days [from, to) answered from rollups, or null. */
  days: [number, number] | null;
  /** Raw [from, to) millisecond ranges answered from base tables. */
  raw: [number, number][];
}

/**
 * `rawFrom`: raw rows are complete only from this time on (older ones expired by retention). A partial edge day before
 * it is answered from that whole day's rollup instead, so the window is rounded out to the day there (never
 * undercounted).
 */
export function splitWindow(win: ResolvedWindow, rawOnly = false, rawFrom: number | null = null): WindowParts {
  const old = rawFrom != null && win.from < rawFrom;
  const d0 = old ? Math.floor(win.from / DAY) : Math.ceil(win.from / DAY);
  let d1 = Math.floor(win.to / DAY);
  if (old && win.to <= rawFrom!) d1 = Math.ceil(win.to / DAY);
  if (rawOnly || d1 <= d0) return { days: null, raw: [[win.from, win.to]] };
  const raw: [number, number][] = [];
  if (win.from < d0 * DAY) raw.push([win.from, d0 * DAY]);
  if (d1 * DAY < win.to) raw.push([d1 * DAY, win.to]);
  return { days: [d0, d1], raw };
}

/** Recompute every rollup from the base tables (used after migrations that delete or regroup rows). */
export function rebuildRollups(db: Db): void {
  db.exec(`
    DELETE FROM rollup_events;
    INSERT INTO rollup_events (day, workstream_id, repo_root, harness, kind, status, n)
      SELECT ts / ${DAY}, workstream_id, COALESCE(repo_root, ''), harness, kind, status, COUNT(*) FROM exec_events GROUP BY 1, 2, 3, 4, 5, 6;
    DELETE FROM rollup_edits;
    INSERT INTO rollup_edits (day, workstream_id, repo_root, harness, target, n)
      SELECT ts / ${DAY}, workstream_id, COALESCE(repo_root, ''), harness, target, COUNT(*) FROM exec_events
      WHERE kind = 'file_edit' AND status IN ('ok','unconfirmed') AND target IS NOT NULL GROUP BY 1, 2, 3, 4, 5;
    DELETE FROM rollup_spend;
    INSERT INTO rollup_spend (day, workstream_id, repo_root, harness, model, pricing_basis, requests, micros, input, output, cache_read, cache_write)
      SELECT ts / ${DAY}, COALESCE(workstream_id, ''), COALESCE(repo_root, ''), harness, model, pricing_basis, COUNT(*), SUM(COALESCE(cost_micros, 0)),
             SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_write_5m + cache_write_1h + cache_write_unsplit)
      FROM spend_events GROUP BY 1, 2, 3, 4, 5, 6;
  `);
}
