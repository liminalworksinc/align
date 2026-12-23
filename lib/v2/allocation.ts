import { all, openDb } from "./db";
import { badRequest } from "./errors";
import { goalObj, type GoalRow } from "./goals";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import { IN_RANGE } from "./spend";
import { need } from "./workspaces";

// Allocation (PORT29, main #29): where the workspace's shared agent time goes, against the target share each goal's
// approvers set (a versioned goal field, lib/v2/goals.ts). The unit is fresh tokens (input + output + cache writes),
// counted for every model, priced or not; cache reads are left out because they grow with session length rather than
// with work. List price is reported beside it. Usage counts under the goal of the epoch it was uploaded with, as in
// spend.ts, and rolled-up days (v2_spend_rollups) count by goal too. Shares are of everything shared in the workspace
// in the window, so unallocated and unnamed usage still take their part of the total.
// Privacy matches spend.ts: a goal the caller can't read is never named and its target is not shown (one "private"
// row); there is no per-person or per-session view.

const DAY = 86_400_000;
/** Fresh tokens of a row (`p` is the table's alias and a dot, or nothing). */
export const freshTokensSql = (p = "") => `(${p}input + ${p}output + ${p}cache_write_5m + ${p}cache_write_1h + ${p}cache_write_unsplit)`;

interface GoalAgg {
  goal_id: string | null;
  fresh: number;
  est: number;
  unpriced: number;
  sessions: number;
  /** Usage rows read for it. */
  rows: number;
}

/** Fresh tokens, list price, unpriced requests and sessions per goal (null: no goal) in [from, to). `samples: false`
 *  leaves out the sample workspace's agents (lib/v2/sample-data.ts). */
function sums(wsId: string, from: string | null, to: string | null, { samples = true } = {}): GoalAgg[] {
  const live = all<GoalAgg>(
    `SELECT e.goal_id, TOTAL(${freshTokensSql("u.")}) AS fresh,
            TOTAL(u.est_list_usd_micros) AS est,
            SUM(CASE WHEN u.est_list_usd_micros IS NULL THEN 1 ELSE 0 END) AS unpriced, COUNT(DISTINCT u.session_key) AS sessions, COUNT(*) AS rows
     FROM v2_usage u
     JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     WHERE u.ws_id = ? AND ${IN_RANGE}${samples ? "" : " AND substr(u.session_key, 1, 7) <> 'sample_'"}
     GROUP BY e.goal_id`,
    wsId,
    from,
    to,
  );
  const rolled = all<GoalAgg>(
    `SELECT NULLIF(goal_id, '') AS goal_id, TOTAL(${freshTokensSql()}) AS fresh, TOTAL(est_list_usd_micros) AS est, SUM(unpriced_requests) AS unpriced, 0 AS sessions, 0 AS rows
     FROM v2_spend_rollups
     WHERE ws_id = ? AND (? IS NULL OR day || 'T00:00:00.000Z' >= ?) AND (? IS NULL OR day || 'T00:00:00.000Z' < ?)
     GROUP BY goal_id`,
    wsId,
    from,
    from,
    to,
    to,
  );
  const by = new Map<string | null, GoalAgg>();
  for (const r of [...live, ...rolled]) {
    const a = by.get(r.goal_id);
    if (!a) by.set(r.goal_id, { ...r });
    else Object.assign(a, { fresh: a.fresh + r.fresh, est: a.est + r.est, unpriced: a.unpriced + r.unpriced, sessions: a.sessions + r.sessions, rows: a.rows + r.rows });
  }
  return [...by.values()];
}

// The last 7 days' sums are in every goals feed, which every sync and every open page asks for, and reading a row takes
// about 2 µs of the server's one thread. So a busy workspace's are kept 100 times as long as they took to read, at most
// 30 s; one with fewer rows than BUSY_ROWS always gets its newest. On globalThis, as the route bundles share it.
const BUSY_ROWS = 5_000;
const KEPT_MS_PER_ROW = 0.2;
const KEPT_MS = 30_000;
const gw = globalThis as unknown as { __alignWeekSums?: Map<string, { db: object; at: number; ms: number; sums: GoalAgg[] }> };

function weekSums(wsId: string, now: number): GoalAgg[] {
  const kept = (gw.__alignWeekSums ??= new Map());
  const db = openDb().domain;
  const last = kept.get(wsId);
  if (last && last.db === db && now >= last.at && now - last.at < last.ms) return last.sums;
  const fresh = sums(wsId, new Date(now - 7 * DAY).toISOString(), null, { samples: false });
  const rows = fresh.reduce((a, r) => a + r.rows, 0);
  kept.delete(wsId);
  if (rows >= BUSY_ROWS) kept.set(wsId, { db, at: now, ms: Math.min(KEPT_MS, rows * KEPT_MS_PER_ROW), sums: fresh });
  return fresh;
}

const pct = (part: number, total: number, digits = 1) => (total > 0 ? Math.round((part / total) * 100 * 10 ** digits) / 10 ** digits : 0);

export interface AllocationRow {
  kind: "goal" | "private" | "unallocated";
  goal: { id: string; title: string } | null;
  fresh_tokens: number;
  share: number;
  target_share: number | null;
  gap: number | null;
  est_list_usd_micros: number;
  unpriced_requests: number;
  sessions: number;
}

/** Actual against target for [from, to). Active goals the caller can read appear with no usage when they have a target. */
export function allocation(pp: PolicyPrincipal, from: string | null, to: string | null) {
  need(pp, "spend.read");
  if (from && to && from >= to) throw badRequest("from must be before to");
  const rows = sums(pp.wsId, from, to);
  const goals = new Map(all<GoalRow>("SELECT * FROM v2_goals WHERE ws_id = ?", pp.wsId).map((g) => [g.id, g]));
  const total = rows.reduce((a, r) => a + r.fresh, 0);
  const out: AllocationRow[] = [];
  const priv: AllocationRow = { kind: "private", goal: null, fresh_tokens: 0, share: 0, target_share: null, gap: null, est_list_usd_micros: 0, unpriced_requests: 0, sessions: 0 };
  const unalloc: AllocationRow = { ...priv, kind: "unallocated" };
  const seen = new Set<string>();
  for (const r of rows) {
    const g = r.goal_id ? goals.get(r.goal_id) : undefined;
    const into = !r.goal_id ? unalloc : g && canReadGoal(pp, goalObj(g)) ? null : priv;
    if (into) {
      into.fresh_tokens += r.fresh;
      into.est_list_usd_micros += r.est;
      into.unpriced_requests += r.unpriced;
      into.sessions += r.sessions;
      continue;
    }
    seen.add(g!.id);
    const share = pct(r.fresh, total);
    const target = g!.status === "active" ? (g!.target_share ?? null) : null;
    out.push({
      kind: "goal",
      goal: { id: g!.id, title: g!.title },
      fresh_tokens: r.fresh,
      share,
      target_share: target,
      gap: target === null ? null : Math.round((share - target) * 10) / 10,
      est_list_usd_micros: r.est,
      unpriced_requests: r.unpriced,
      sessions: r.sessions,
    });
  }
  for (const g of goals.values()) {
    if (seen.has(g.id) || g.status !== "active" || g.target_share === null || g.target_share === undefined || !canReadGoal(pp, goalObj(g))) continue;
    out.push({ kind: "goal", goal: { id: g.id, title: g.title }, fresh_tokens: 0, share: 0, target_share: g.target_share, gap: -g.target_share, est_list_usd_micros: 0, unpriced_requests: 0, sessions: 0 });
  }
  for (const r of [priv, unalloc]) r.share = pct(r.fresh_tokens, total);
  out.sort((a, b) => b.fresh_tokens - a.fresh_tokens || (b.target_share ?? -1) - (a.target_share ?? -1) || a.goal!.title.localeCompare(b.goal!.title));
  if (priv.fresh_tokens) out.push(priv);
  if (unalloc.fresh_tokens) out.push(unalloc);
  return {
    from,
    to,
    total_fresh_tokens: total,
    total_est_list_usd_micros: rows.reduce((a, r) => a + r.est, 0),
    unpriced_requests: rows.reduce((a, r) => a + r.unpriced, 0),
    rows: out,
    note: "Agent time is counted in tokens without cache reads, for every model. Costs are estimates at list price, not a bill.",
  };
}

/** Monday 00:00 UTC of the week containing `t`. */
export function weekStart(t: number): number {
  const d = new Date(t);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * DAY;
}

/** The last `weeks` calendar weeks (UTC, Monday start), oldest first: each week's share per readable goal. */
export function weeklyAllocation(pp: PolicyPrincipal, weeks = 6, now = Date.now()) {
  need(pp, "spend.read");
  const n = Math.max(1, Math.min(26, Math.floor(weeks)));
  const thisWeek = weekStart(now);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const from = new Date(thisWeek - i * 7 * DAY).toISOString();
    const to = new Date(thisWeek - (i - 1) * 7 * DAY).toISOString();
    const a = allocation(pp, from, to);
    out.push({ week_start: from, total_fresh_tokens: a.total_fresh_tokens, rows: a.rows.map((r) => ({ kind: r.kind, goal: r.goal, share: r.share, target_share: r.target_share })) });
  }
  return out;
}

export interface FeedAllocation {
  target_share: number | null;
  share_7d: number;
  /** Points over (+) or under (-) the target, to one decimal: the Spend tab's gap, never the rounded share's, so steering
   *  (at 10 points or more) acts exactly where the page's pill turns amber (C5-2). null without a target, or with no
   *  shared usage in the window. */
  gap_7d: number | null;
  /** The goal is on hold (lib/v2/requests.ts): agents never steer from or toward it. */
  held: boolean;
}

/** Trailing-7-day share (a whole percent) and gap (to one decimal, as `allocation` gives it) per active goal the caller
 *  can read, for the goals feed. Real agents only: Home calls it reported by agents, and reminders act on it. */
export function feedAllocation(pp: PolicyPrincipal, now = Date.now()): Map<string, FeedAllocation> {
  const rows = weekSums(pp.wsId, now);
  const total = rows.reduce((a, r) => a + r.fresh, 0);
  const byGoal = new Map(rows.filter((r) => r.goal_id).map((r) => [r.goal_id as string, r.fresh]));
  const held = new Set(all<{ goal_id: string }>("SELECT goal_id FROM v2_goal_holds WHERE ws_id = ?", pp.wsId).map((h) => h.goal_id));
  const out = new Map<string, FeedAllocation>();
  for (const g of all<GoalRow>("SELECT * FROM v2_goals WHERE ws_id = ? AND status = 'active'", pp.wsId)) {
    if (!canReadGoal(pp, goalObj(g))) continue;
    const exact = pct(byGoal.get(g.id) ?? 0, total);
    const target = g.target_share ?? null;
    out.set(g.id, { target_share: target, share_7d: Math.round(exact), gap_7d: target === null || total === 0 ? null : Math.round((exact - target) * 10) / 10, held: held.has(g.id) });
  }
  return out;
}
