// Raw execution-log retention. Daily rollups (rollup_events, rollup_edits, rollup_spend) are maintained at ingest and
// never expire, so briefs over whole days stay exact; only raw rows age out, by how useful they are for forensics:
//
//   light     file_read, search, control                                  7 days
//   routine   shell, git, mcp, subagent_spawn that ran ok or unconfirmed, 14 days
//             and were not a test or check
//   forensic  file_edit; failed, denied, test or check runs; stale starts  30 days
//   kept      steer_delivered; git commit, push, merge, rebase, tag        forever
//
// Spend rows, spans, steering provenance, escalations, guardrail hits and collisions are not touched. Expiry runs in
// align-d in small time-boxed slices; each kind has a cursor so a slice never rescans rows it already kept.
import fs from "node:fs";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { DAY } from "../time.ts";

export interface RetentionPolicy {
  enabled: boolean;
  light_days: number;
  routine_days: number;
  forensic_days: number;
}

export const DEFAULT_POLICY: RetentionPolicy = { enabled: true, light_days: 7, routine_days: 14, forensic_days: 30 };
/**
 * No raw row younger than this is ever expired: detectors read the last 30 minutes, and transcript re-reads after an
 * upgrade (up to 3 days) dedupe against raw rows, so a shorter window could count re-read history twice in rollups.
 */
export const MIN_RETENTION_DAYS = 7;

const LIGHT = ["file_read", "search", "control"];
const ROUTINE_KINDS = ["shell", "git", "mcp", "subagent_spawn"];
const MILESTONE = new Set(["git commit", "git push", "git merge", "git rebase", "git tag"]);

/** Policy from <ALIGN_HOME>/retention.json (any subset of the fields), clamped to the 7-day floor. */
export function loadPolicy(file: string | null): { policy: RetentionPolicy; error: string | null } {
  let raw: Partial<RetentionPolicy> = {};
  let error: string | null = null;
  if (file) {
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") error = `retention.json: ${(e as Error).message}`;
    }
  }
  const days = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(MIN_RETENTION_DAYS, Math.round(v)) : d);
  const light = days(raw.light_days, DEFAULT_POLICY.light_days);
  const routine = Math.max(light, days(raw.routine_days, DEFAULT_POLICY.routine_days));
  const forensic = Math.max(routine, days(raw.forensic_days, DEFAULT_POLICY.forensic_days));
  return { policy: { enabled: raw.enabled !== false, light_days: light, routine_days: routine, forensic_days: forensic }, error };
}

interface Row {
  event_id: number;
  ts: number;
  status: string;
  is_test: number;
  is_verify: number;
  cmd_prefix: string | null;
}

const isRoutine = (r: Row) => (r.status === "ok" || r.status === "unconfirmed") && !r.is_test && !r.is_verify;
const isKept = (kind: string, r: Row) => kind === "steer_delivered" || ((kind === "git" || kind === "shell") && !!r.cmd_prefix && MILESTONE.has(r.cmd_prefix));

/** One expiry pass: rows of `kind` older than `days`; `only` limits it to a class (the rest wait for a longer pass). */
interface Pass {
  kind: string;
  days: (p: RetentionPolicy) => number;
  only?: (r: Row) => boolean;
}

const PASSES: Pass[] = [
  ...LIGHT.map((kind) => ({ kind, days: (p: RetentionPolicy) => p.light_days })),
  ...ROUTINE_KINDS.map((kind) => ({ kind, days: (p: RetentionPolicy) => p.forensic_days })),
  ...ROUTINE_KINDS.map((kind) => ({ kind, days: (p: RetentionPolicy) => p.routine_days, only: isRoutine })),
  { kind: "file_edit", days: (p) => p.forensic_days },
];

export interface RetentionState {
  /** Per pass: [ts, event_id] of the last row examined. In memory; a restart rescans from the start once. */
  cursors: Map<number, [number, number]>;
  expired: number;
  slices: number;
  max_slice_ms: number;
  last_run_at: number | null;
}

export const newRetentionState = (): RetentionState => ({ cursors: new Map(), expired: 0, slices: 0, max_slice_ms: 0, last_run_at: null });

const RAW_SINCE = "raw_complete_since";

/**
 * Expire raw rows for at most `budgetMs` (one transaction), `batch` rows read per query. The budget is checked before
 * each row, and every slice examines at least one row, so a slow disk cannot stall align-d for a whole batch and a tiny
 * budget still makes progress. Returns the number deleted and whether any pass still has work. Records
 * raw_complete_since (meta) once the shortest window has been applied.
 */
export function retentionSlice(db: Db, policy: RetentionPolicy, st: RetentionState, now = Date.now(), budgetMs = 15, batch = 100): { deleted: number; more: boolean; ms: number } {
  const t0 = performance.now();
  if (!policy.enabled) return { deleted: 0, more: false, ms: 0 };
  let deleted = 0;
  let examined = 0;
  let more = false;
  const spent = () => examined > 0 && performance.now() - t0 >= budgetMs;
  tx(db, () => {
    const del = stmt(db, "DELETE FROM exec_events WHERE event_id = ?");
    for (let i = 0; i < PASSES.length; i++) {
      const p = PASSES[i];
      const cutoff = now - p.days(policy) * DAY;
      let [cts, cid] = st.cursors.get(i) ?? [0, 0];
      for (;;) {
        if (spent()) {
          more = true;
          break;
        }
        const rows = stmt(
          db,
          `SELECT event_id, ts, status, is_test, is_verify, cmd_prefix FROM exec_events INDEXED BY ev_kind_ts_v9
           WHERE kind = ? AND ts < ? AND (ts > ? OR (ts = ? AND event_id > ?)) ORDER BY ts, event_id LIMIT ?`,
        ).all(p.kind, cutoff, cts, cts, cid, batch) as unknown as Row[];
        for (const r of rows) {
          if (spent()) {
            more = true;
            break;
          }
          if (!isKept(p.kind, r) && (!p.only || p.only(r))) {
            del.run(r.event_id);
            deleted++;
          }
          examined++;
          [cts, cid] = [r.ts, r.event_id];
        }
        st.cursors.set(i, [cts, cid]);
        if (more || rows.length < batch) break;
      }
      if (more) break;
    }
    if (!more) {
      // Every pass reached its cutoff: raw rows of every kind are complete from the shortest window on.
      const since = now - policy.light_days * DAY;
      stmt(db, "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(RAW_SINCE, String(since));
    }
  });
  const ms = performance.now() - t0;
  st.expired += deleted;
  st.slices++;
  st.max_slice_ms = Math.max(st.max_slice_ms, Math.round(ms));
  st.last_run_at = now;
  return { deleted, more, ms };
}

/**
 * The time from which raw rows of every kind are complete, or null when retention never ran. Raw reads before it can
 * undercount; briefs answer those days from rollups instead.
 */
export function rawCompleteSince(db: Db): number | null {
  const v = (stmt(db, "SELECT value FROM meta WHERE key = ?").get(RAW_SINCE) as { value: string } | undefined)?.value;
  return v == null ? null : Number(v);
}

/** Rows per retention class with the oldest of each, for `align retention status`. */
export function retentionStatus(db: Db, policy: RetentionPolicy, now = Date.now()) {
  const classes = db
    .prepare(
      `SELECT CASE
         WHEN kind = 'steer_delivered' OR (kind IN ('git','shell') AND cmd_prefix IN ('git commit','git push','git merge','git rebase','git tag')) THEN 'kept'
         WHEN kind IN ('file_read','search','control') THEN 'light'
         WHEN kind IN ('shell','git','mcp','subagent_spawn') AND status IN ('ok','unconfirmed') AND is_test = 0 AND is_verify = 0 THEN 'routine'
         ELSE 'forensic' END AS class, COUNT(*) AS n, MIN(ts) AS oldest
       FROM exec_events GROUP BY 1 ORDER BY 1`,
    )
    .all() as { class: string; n: number; oldest: number }[];
  const days: Record<string, number | null> = { light: policy.light_days, routine: policy.routine_days, forensic: policy.forensic_days, kept: null };
  return {
    policy,
    raw_complete_since: rawCompleteSince(db),
    classes: classes.map((c) => ({ class: c.class, rows: c.n, oldest: new Date(c.oldest).toISOString(), keep_days: days[c.class] ?? null, past_window: days[c.class] != null && c.oldest < now - days[c.class]! * DAY })),
  };
}
