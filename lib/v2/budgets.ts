import { createHash } from "node:crypto";
import { all, audit, get, isBusy, run, tx } from "./db";
import { badRequest, conflict, notFound, V2Error } from "./errors";
import { goalObj, visibleGoal } from "./goals";
import { newId, nowIso } from "./ids";
import { authorize, canReadGoal, type PolicyObject, type PolicyPrincipal } from "./policy";
import { assertRevisionReached, iso, optStr, revisionRead, SESSION_KEY_RE, str, type Body } from "./validate";
import { memberName, memberPrincipal, need } from "./workspaces";
import { noGoalTeamTotals } from "./spend";
import { spendMonth } from "./spend-month";
import { personName } from "./retention-core.mts";
import type { DevicePrincipal } from "./devices";
import { count } from "./plural.mts";
import type { GoalRow } from "./goals";
import { isSample } from "./sample-data";

// Monthly planning amounts at list price. No code in this module stops, holds or launches work.
export const BUDGET_NOTE = "All amounts and forecasts are estimates at list price. Work continues when the budget is reached.";
const currentMonth = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
const monthBefore = (month: string) => {
  const d = new Date(`${month}-01T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};
/** How many days into a month its leads and owners are asked about a team that had a budget last month and has none now. */
const NEW_MONTH_DAYS = 7;

export function budgetTeams(pp: PolicyPrincipal) {
  need(pp, "spend.read");
  return { teams: all<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ? ORDER BY name, id", pp.wsId)
    .filter((t) => pp.wsRole === "owner" || pp.pods.has(t.id)) };
}

function teamOf(pp: PolicyPrincipal, team: string) {
  need(pp, "workspace.read");
  const t = get<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, team);
  if (!t) throw notFound();
  return t;
}

/** Keep currency exact in integer microdollars. JSON amounts accept whole cents only. */
function dollars(b: Body, key: string, positive = false) {
  const v = b[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < (positive ? 0.01 : 0) || v > 1_000_000 || Math.abs(v * 100 - Math.round(v * 100)) > Number.EPSILON * Math.max(1, Math.abs(v * 100)) * 2)
    throw badRequest(`${key} must be ${positive ? "positive" : "zero or positive"}, in whole US cents, at most 1,000,000 US dollars`);
  return Math.round(v * 100) * 10_000;
}

interface BudgetRow {
  amount_usd_micros: number;
  allowance_usd_micros: number | null;
  allowance_ceiling_usd_micros: number | null;
  updated_by: string;
  updated_at: string;
}
const budgetOf = (ws: string, team: string, month: string) => get<BudgetRow>("SELECT * FROM v2_team_budgets WHERE ws_id = ? AND pod_id = ? AND month = ?", ws, team, month);

/** `ifUndecided`: only the month's first decision, so an answer to Home's question never replaces one made meanwhile. */
export async function writeBudget(pp: PolicyPrincipal, team: string, month: string | null, body: Body | null, ifUndecided = false) {
  teamOf(pp, team);
  need(pp, "team_budget.manage", { kind: "pod", podId: team });
  const m = spendMonth(month ?? currentMonth());
  const amount = body ? dollars(body, "amount_usd") : null;
  const allowance = body && body.allowance_usd !== undefined && body.allowance_usd !== null ? dollars(body, "allowance_usd") : null;
  const ceiling = body && body.allowance_ceiling_usd !== undefined && body.allowance_ceiling_usd !== null ? dollars(body, "allowance_ceiling_usd") : allowance;
  if (ceiling !== null && allowance === null) throw badRequest("Set an allowance with its monthly ceiling.");
  await tx(() => {
    const at = nowIso();
    const live = memberPrincipal(pp.wsId, pp.userId);
    need(live, "team_budget.manage", { kind: "pod", podId: team });
    if (m.month < currentMonth()) throw conflict("month_closed", "This month has ended. Its budget cannot change.");
    const old = budgetOf(pp.wsId, team, m.month);
    if (ifUndecided) {
      const last = get<{ actor_id: string }>("SELECT actor_id FROM v2_team_budget_history WHERE ws_id = ? AND pod_id = ? AND month = ? ORDER BY at DESC, rowid DESC LIMIT 1", pp.wsId, team, m.month);
      if (last) throw conflict("budget_decided", `${last.actor_id === pp.userId ? "You" : memberName(last.actor_id)} already decided this month's budget. Read it before you change it.`);
    } else if (!body && !old) return;
    const action = !body ? "removed" : old ? "changed" : "set";
    if (body) run(
      `INSERT INTO v2_team_budgets (ws_id, pod_id, month, amount_usd_micros, allowance_usd_micros, allowance_ceiling_usd_micros, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET
       amount_usd_micros = excluded.amount_usd_micros, allowance_usd_micros = excluded.allowance_usd_micros,
       allowance_ceiling_usd_micros = excluded.allowance_ceiling_usd_micros,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`, pp.wsId, team, m.month, amount, allowance, ceiling, pp.userId, at,
    );
    else run("DELETE FROM v2_team_budgets WHERE ws_id = ? AND pod_id = ? AND month = ?", pp.wsId, team, m.month);
    const id = newId("bh");
    run("INSERT INTO v2_team_budget_history (id, ws_id, pod_id, month, action, amount_usd_micros, allowance_usd_micros, allowance_ceiling_usd_micros, actor_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, pp.wsId, team, m.month, action, amount, allowance, ceiling, pp.userId, at);
    audit(pp.wsId, pp.userId, `team_budget.${action}`, id, at);
  });
  return budgetBurn(memberPrincipal(pp.wsId, pp.userId), team, m.month);
}

const allowanceGranted = (ws: string, team: string, month: string) => get<{ amount: number }>(
  "SELECT COALESCE(SUM(approved_usd_micros), 0) AS amount FROM v2_budget_requests WHERE ws_id = ? AND pod_id = ? AND month = ? AND authority = 'allowance'", ws, team, month,
)!.amount;

interface BurnSum { priced: number; unpriced: number; no_goal_priced: number; no_goal_unpriced: number }

/** Team spend aggregates, never any goal, person or session identifier. */
function teamSums(ws: string, team: string, from: string, to: string): BurnSum {
  const live = get<BurnSum>(
    `SELECT TOTAL(u.est_list_usd_micros) AS priced,
       COALESCE(SUM(u.est_list_usd_micros IS NULL), 0) AS unpriced,
       0 AS no_goal_priced, 0 AS no_goal_unpriced
     FROM v2_usage u JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     LEFT JOIN v2_goals g ON g.ws_id = e.ws_id AND g.id = e.goal_id
     WHERE u.ws_id = ? AND u.ts >= ? AND u.ts < ? AND g.pod_id = ?`,
    ws, from, to, team,
  )!;
  const goalRoll = get<{ priced: number; unpriced: number }>(
    `SELECT TOTAL(r.est_list_usd_micros) AS priced, COALESCE(SUM(r.unpriced_requests), 0) AS unpriced
     FROM v2_spend_rollups r JOIN v2_goals g ON g.ws_id = r.ws_id AND g.id = r.goal_id
     WHERE r.ws_id = ? AND g.pod_id = ? AND r.day || 'T00:00:00.000Z' >= ? AND r.day || 'T00:00:00.000Z' < ?`, ws, team, from, to,
  )!;
  const noGoal = noGoalTeamTotals(ws, from, to, team)[0];
  return { priced: live.priced + goalRoll.priced + (noGoal?.est_list_usd_micros ?? 0), unpriced: live.unpriced + goalRoll.unpriced + (noGoal?.unpriced_requests ?? 0),
    no_goal_priced: noGoal?.est_list_usd_micros ?? 0, no_goal_unpriced: noGoal?.unpriced_requests ?? 0 };
}

/** Stored revisions avoid rereading history. The covering indexes are verified by EXPLAIN QUERY PLAN. */
const STAMP_ROWS = `SELECT s.ws_id AS ws, s.pod_id AS team, s.month, s.revision,
  (SELECT MAX(r.expires_at) FROM v2_budget_requests r
   WHERE r.ws_id = s.ws_id AND r.pod_id = s.pod_id AND r.month = s.month AND r.state = 'granted' AND r.expires_at <= ?) AS expired_at
  FROM v2_budget_stamps s WHERE `;
function stampRows(where: string, args: (string | number)[], now: number) {
  return all<{ ws: string; team: string; month: string; revision: number; expired_at: string | null }>(
    STAMP_ROWS + where + " ORDER BY s.ws_id, s.pod_id", new Date(now).toISOString(), ...args,
  ).map(({ ws, team, month, ...parts }) => ({ ws, team, month, stamp: createHash("sha256").update(JSON.stringify(parts)).digest("hex") }));
}
export function budgetStamp(ws: string, team: string, month: string, now = Date.now()): string | null {
  return stampRows("s.ws_id = ? AND s.pod_id = ? AND s.month = ?", [ws, team, month], now)[0]?.stamp ?? null;
}

/** The existing directive response carries only metadata the device's person is entitled to read. */
export function deviceBudgetStamps(dev: DevicePrincipal, now = Date.now()) {
  const workspaces = [...dev.grants];
  if (!workspaces.length) return [];
  return stampRows(`s.month = ? AND s.ws_id IN (${workspaces.map(() => "?").join(",")}) AND EXISTS
    (SELECT 1 FROM v2_members m WHERE m.ws_id = s.ws_id AND m.user_id = ? AND
      (m.role = 'owner' OR EXISTS (SELECT 1 FROM v2_pod_members pm WHERE pm.ws_id = s.ws_id AND pm.pod_id = s.pod_id AND pm.user_id = m.user_id)))`,
    [currentMonth(now), ...workspaces, dev.user.id], now);
}

/** The first and the last decision about the month's budget after `after`: an amount set, changed or removed, or a grant given. */
const budgetDecisions = (ws: string, team: string, month: string, after: string) => get<{ first: string | null; last: string | null }>(
  `SELECT MIN(at) AS first, MAX(at) AS last FROM (
     SELECT at FROM v2_team_budget_history WHERE ws_id = ? AND pod_id = ? AND month = ? AND at > ?
     UNION ALL SELECT updated_at FROM v2_budget_requests WHERE ws_id = ? AND pod_id = ? AND month = ? AND state = 'granted' AND updated_at > ?)`,
  ws, team, month, after, ws, team, month, after,
)!;

/** The team's priced usage recorded since `since`: what a figure read at that moment did not count yet. */
const spendSince = (ws: string, team: string, from: string, to: string, since: string) => get<{ priced: number }>(
  `SELECT TOTAL(u.est_list_usd_micros) AS priced
   FROM v2_usage u JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
   LEFT JOIN v2_goals g ON g.ws_id = e.ws_id AND g.id = e.goal_id
   WHERE u.ws_id = ? AND u.ts >= ? AND u.ts < ? AND u.received_at >= ?
     AND (g.pod_id = ? OR e.goal_id IS NULL AND e.spend_team_id = ?)`, ws, from, to, since, team, team,
)!.priced;

/** Whether a record `c` of a reached threshold is shown: nothing decided about the budget after its figure still counts.
 *  A grant that has run out by the given time no longer does, and leaves no more than there was before it. */
const SHOWN = `(NOT EXISTS (SELECT 1 FROM v2_team_budget_history h WHERE h.ws_id = c.ws_id AND h.pod_id = c.pod_id AND h.month = c.month AND h.at > c.as_of) AND
     NOT EXISTS (SELECT 1 FROM v2_budget_requests r WHERE r.ws_id = c.ws_id AND r.pod_id = c.pod_id AND r.month = c.month AND r.state = 'granted' AND r.updated_at > c.as_of AND r.expires_at > ?))`;
const crossingRows = (ws: string, team: string, month: string, now: number) => all<{ threshold: number; observed_at: string; as_of: string; shown: number }>(
  `SELECT c.threshold, c.observed_at, c.as_of, ${SHOWN} AS shown FROM v2_budget_crossings c WHERE c.ws_id = ? AND c.pod_id = ? AND c.month = ? ORDER BY c.threshold`,
  new Date(now).toISOString(), ws, team, month);

type Figures = { month: string; from: string; as_of: string; effective_budget_usd_micros: number | null; priced_spend_usd_micros: number; reached_thresholds: number[] };

/**
 * What these figures change in the team's records of reached thresholds. A record's `observed_at` is the time people and
 * sessions are told it was reached, its `as_of` the first figure that showed it since the budget last changed.
 *
 * A budget that only moved never makes a record new. What a record last stood for is the spend at the first decision after
 * its `as_of`: if that alone reaches the threshold of the budget as it is now, the record keeps its time. If it took work
 * recorded since, the record gets a new one, so it is told once more.
 */
function crossingChanges(ws: string, team: string, b: Figures, now: number) {
  if (b.month !== currentMonth(now)) return [];
  const rows = crossingRows(ws, team, b.month, now);
  if (!rows.length && !b.reached_thresholds.length) return [];
  const decided = budgetDecisions(ws, team, b.month, "").last ?? "", asOf = b.as_of > decided ? b.as_of : decided;
  const out: { threshold: number; observed_at: string | null; as_of: string }[] = [];
  for (const threshold of [80, 100]) {
    const row = rows.find((r) => r.threshold === threshold);
    if (!b.reached_thresholds.includes(threshold)) {
      // Still shown, but no longer true: the spend itself fell (a session's shared history was deleted). A record of a newer
      // figure than this one stands.
      if (row?.shown && b.effective_budget_usd_micros && row.as_of <= b.as_of) out.push({ threshold, observed_at: null, as_of: asOf });
    } else if (!row || row.as_of < decided) {
      const before = row && b.priced_spend_usd_micros - spendSince(ws, team, b.from, b.as_of, budgetDecisions(ws, team, b.month, row.as_of).first!);
      const kept = !!row && before! * 100 >= b.effective_budget_usd_micros! * threshold;
      out.push({ threshold, observed_at: kept ? row.observed_at : new Date(now).toISOString(), as_of: asOf });
    }
  }
  return out;
}

/** Caller holds a write transaction. A new or renewed record also moves the change stamp (its trigger), a kept one does not. */
function recordCrossings(ws: string, team: string, b: Figures, now: number) {
  for (const c of crossingChanges(ws, team, b, now)) {
    const key = [ws, team, b.month, c.threshold];
    if (c.observed_at === null) run("DELETE FROM v2_budget_crossings WHERE ws_id = ? AND pod_id = ? AND month = ? AND threshold = ?", ...key);
    else if (!run("UPDATE v2_budget_crossings SET as_of = ? WHERE ws_id = ? AND pod_id = ? AND month = ? AND threshold = ? AND observed_at = ?", c.as_of, ...key, c.observed_at))
      run("INSERT OR REPLACE INTO v2_budget_crossings (ws_id, pod_id, month, threshold, observed_at, as_of) VALUES (?, ?, ?, ?, ?, ?)", ...key, c.observed_at, c.as_of);
  }
}

/**
 * Caller holds a write transaction. Proactively evaluates current-month budget threshold crossings for teams touched
 * by newly recorded session usage so Home alerts appear without waiting for a manual budget read.
 */
export function observeTeamCrossingsInTx(ws: string, teamIds: Iterable<string>, now = Date.now()) {
  const month = currentMonth(now);
  const m = spendMonth(month);
  const asOf = Math.max(m.start, Math.min(now, m.end));
  const asOfIso = new Date(asOf).toISOString();
  const seen = new Set<string>();
  for (const teamId of teamIds) {
    if (!teamId || seen.has(teamId)) continue;
    seen.add(teamId);
    const e = budgetOf(ws, teamId, month);
    if (!e) continue;
    const grants = all<{ approved_usd_micros: number; expires_at: string }>(
      "SELECT approved_usd_micros, expires_at FROM v2_budget_requests WHERE ws_id = ? AND pod_id = ? AND month = ? AND state = 'granted' AND expires_at > ? AND updated_at < ? ORDER BY expires_at",
      ws,
      teamId,
      month,
      now >= m.end ? m.from : new Date(now).toISOString(),
      m.to,
    );
    const effective = e.amount_usd_micros + grants.reduce((n, g) => n + g.approved_usd_micros, 0);
    if (effective <= 0) continue;
    const sums = teamSums(ws, teamId, m.from, asOfIso);
    if (sums.priced <= 0) continue;
    recordCrossings(ws, teamId, { month, from: m.from, as_of: asOfIso, effective_budget_usd_micros: effective, priced_spend_usd_micros: sums.priced,
      reached_thresholds: [80, 100].filter((t) => sums.priced * 100 >= effective * t) }, now);
  }
}

/** The thresholds reached now under the budget as it stands: none where the end of a grant leaves no amount at all. */
export function homeBudgetCrossings(pp: PolicyPrincipal) {
  need(pp, "workspace.read");
  const at = nowIso();
  return all<{ team_id: string; name: string; month: string; threshold: number; observed_at: string; as_of: string }>(
    `SELECT c.pod_id AS team_id, p.name, c.month, c.threshold, c.observed_at, c.as_of FROM v2_budget_crossings c
     JOIN v2_pods p ON p.ws_id = c.ws_id AND p.id = c.pod_id
     JOIN v2_team_budgets b ON b.ws_id = c.ws_id AND b.pod_id = c.pod_id AND b.month = c.month WHERE c.ws_id = ? AND c.month = ? AND
     (b.amount_usd_micros > 0 OR EXISTS (SELECT 1 FROM v2_budget_requests r WHERE r.ws_id = c.ws_id AND r.pod_id = c.pod_id AND r.month = c.month AND r.state = 'granted' AND r.expires_at > ?)) AND
     ${SHOWN} AND
     (? = 'owner' OR EXISTS (SELECT 1 FROM v2_pod_members pm WHERE pm.ws_id = c.ws_id AND pm.pod_id = c.pod_id AND pm.user_id = ? AND pm.role = 'lead'))
     ORDER BY c.observed_at DESC, c.pod_id, c.threshold DESC LIMIT 100`, pp.wsId, currentMonth(), at, at, pp.wsRole, pp.userId,
  ).map(({ team_id, name, ...c }) => ({ team: { id: team_id, name }, ...c }));
}

/** Teams this person can set a budget for, which had one last month and have no decision about this month yet: no budget
 *  carries over by itself, so for the first days of the month Home asks. Setting one or choosing none answers for everyone. */
export function homeMissingBudgets(pp: PolicyPrincipal, now = Date.now()) {
  need(pp, "workspace.read");
  if (new Date(now).getUTCDate() > NEW_MONTH_DAYS) return [];
  const month = currentMonth(now), previous = monthBefore(month);
  return all<{ id: string; name: string; amount_usd_micros: number; allowance_usd_micros: number | null }>(
    `SELECT p.id, p.name, b.amount_usd_micros, b.allowance_usd_micros FROM v2_team_budgets b
     JOIN v2_pods p ON p.ws_id = b.ws_id AND p.id = b.pod_id
     WHERE b.ws_id = ? AND b.month = ? AND
     NOT EXISTS (SELECT 1 FROM v2_team_budget_history h WHERE h.ws_id = b.ws_id AND h.pod_id = b.pod_id AND h.month = ?)
     ORDER BY p.name, p.id`, pp.wsId, previous, month,
  ).filter((t) => authorize(pp, "team_budget.manage", { kind: "pod", podId: t.id }).ok)
    .map(({ id, name, ...b }) => ({ team: { id, name }, month, previous: { month: previous, ...b } }));
}
export type MissingBudget = ReturnType<typeof homeMissingBudgets>[number];

export async function budgetBurn(pp: PolicyPrincipal, teamId: string, month?: string | null, now = Date.now()) {
  const figures = readBudgetBurn(memberPrincipal(pp.wsId, pp.userId), teamId, month, now);
  if (!crossingChanges(pp.wsId, teamId, figures, now).length) return figures;
  let started = false;
  try {
    return await tx(() => {
      started = true;
      const current = readBudgetBurn(memberPrincipal(pp.wsId, pp.userId), teamId, month, now);
      recordCrossings(pp.wsId, teamId, current, now);
      return { ...current, crossings: reachedAt(pp.wsId, teamId, current.month, current.reached_thresholds, now),
        budget_stamp: current.history.length ? budgetStamp(pp.wsId, teamId, current.month, now) : null };
    });
  } catch (error) {
    // A busy start must not fail the read. A later read can record this crossing.
    if (!started && isBusy(error)) return figures;
    throw error;
  }
}

/** When each threshold reached now was recorded. A device tells its sessions once per recorded time. */
const reachedAt = (ws: string, team: string, month: string, reached: number[], now: number) =>
  crossingRows(ws, team, month, now).filter((r) => reached.includes(r.threshold)).map(({ threshold, observed_at }) => ({ threshold, observed_at }));

function readBudgetBurn(pp: PolicyPrincipal, teamId: string, month: string | null | undefined, now: number) {
  need(pp, "spend.read");
  const team = teamOf(pp, teamId);
  if (pp.wsRole !== "owner" && !pp.pods.has(teamId)) throw notFound();
  const m = spendMonth(month ?? currentMonth(now));
  const asOf = Math.max(m.start, Math.min(now, m.end));
  const sums = teamSums(pp.wsId, team.id, m.from, new Date(asOf).toISOString());
  const noGoalContributors = get<{ n: number }>(
    `SELECT COUNT(DISTINCT s.user_id) AS n FROM v2_usage u
     JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     JOIN v2_sessions s ON s.ws_id = e.ws_id AND s.session_key = e.session_key
     WHERE u.ws_id = ? AND e.goal_id IS NULL AND e.spend_team_id = ? AND u.ts >= ? AND u.ts < ?`,
    pp.wsId, team.id, m.from, new Date(asOf).toISOString(),
  )!.n;
  // Retained no-goal usage keeps no identities, so its contributors cannot be counted. Fewer than three known
  // contributors plus any retained amount means the figure may still come from one or two people.
  const rolledNoGoal = !!get<{ rolled: number }>(
    `SELECT EXISTS(SELECT 1 FROM v2_team_no_goal_rollups WHERE ws_id = ? AND pod_id = ?
       AND day || 'T00:00:00.000Z' >= ? AND day || 'T00:00:00.000Z' < ?) AS rolled`,
    pp.wsId, team.id, m.from, new Date(asOf).toISOString(),
  )!.rolled;
  const fewContributors = noGoalContributors < 3 && (noGoalContributors > 0 || rolledNoGoal);
  const rolledAttributionUnknown = !!get<{ incomplete: number }>(
    `SELECT EXISTS(SELECT 1 FROM v2_spend_rollups
     WHERE ws_id = ? AND goal_id = '' AND requests > team_attributed_requests
       AND day || 'T00:00:00.000Z' >= ? AND day || 'T00:00:00.000Z' < ?) AS incomplete`, pp.wsId, m.from, new Date(asOf).toISOString(),
  )!.incomplete;
  const earlierUsage = !!get<{ incomplete: number }>(
    `SELECT EXISTS(SELECT 1 FROM v2_usage u
     JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     JOIN v2_sessions s ON s.ws_id = e.ws_id AND s.session_key = e.session_key
     JOIN v2_pod_members pm ON pm.ws_id = s.ws_id AND pm.user_id = s.user_id AND pm.pod_id = ?
     WHERE u.ws_id = ? AND e.goal_id IS NULL AND e.spend_team_id IS NULL AND u.ts >= ? AND u.ts < ?) AS incomplete`,
    team.id, pp.wsId, m.from, new Date(asOf).toISOString(),
  )!.incomplete;
  const attributionUnknown = rolledAttributionUnknown || earlierUsage;
  const e = budgetOf(pp.wsId, team.id, m.month);
  const before = e ? undefined : budgetOf(pp.wsId, team.id, monthBefore(m.month));
  const usedAllowance = allowanceGranted(pp.wsId, team.id, m.month);
  const grants = all<{ approved_usd_micros: number; expires_at: string }>(
    "SELECT approved_usd_micros, expires_at FROM v2_budget_requests WHERE ws_id = ? AND pod_id = ? AND month = ? AND state = 'granted' AND expires_at > ? AND updated_at < ? ORDER BY expires_at", pp.wsId, team.id, m.month, now >= m.end ? m.from : new Date(now).toISOString(), m.to,
  );
  const effective = e ? e.amount_usd_micros + grants.reduce((n, g) => n + g.approved_usd_micros, 0) : null;
  const complete = sums.unpriced === 0 && !attributionUnknown;
  const elapsed = asOf - m.start;
  const attributed = !attributionUnknown || sums.priced > 0;
  const spendBound = !attributed ? "unknown" as const : sums.unpriced || attributionUnknown ? "lower" as const : "exact" as const;
  const remaining = attributed && effective !== null ? effective - sums.priced : null;
  const forecast = attributed && elapsed > 0 ? (complete ? Math.round : Math.floor)(sums.priced * ((m.end - m.start) / elapsed)) : null;
  let runsOut: number | null = null;
  if (complete && effective !== null && sums.priced > 0 && elapsed > 0) {
    const rate = sums.priced / elapsed;
    let cap = effective;
    let floor = m.start;
    // An expiry can bring the projected crossing forward. Candidate dates remain projections, never observations.
    for (const g of grants) {
      const expiry = Date.parse(g.expires_at);
      const candidate = Math.max(floor, m.start + cap / rate);
      if (candidate <= expiry) { runsOut = candidate; break; }
      cap -= g.approved_usd_micros;
      floor = expiry;
    }
    if (runsOut === null) runsOut = Math.max(floor, m.start + cap / rate);
    if (runsOut >= m.end) runsOut = null;
  }
  const people = new Map(all<{ id: string; name: string }>(`SELECT id, name FROM ba_user WHERE id IN (SELECT actor_id FROM v2_team_budget_history WHERE ws_id = ? AND pod_id = ? AND month = ? UNION SELECT updated_by FROM v2_team_budgets WHERE ws_id = ? AND pod_id = ? AND month = ?)`, pp.wsId, team.id, m.month, pp.wsId, team.id, m.month).map((p) => [p.id, p.name]));
  const person = (id: string) => ({ id, name: personName(id, people.get(id)) });
  const history = all<{ id: string; action: string; amount_usd_micros: number | null; allowance_usd_micros: number | null; allowance_ceiling_usd_micros: number | null; actor_id: string; at: string }>(
    "SELECT id, action, amount_usd_micros, allowance_usd_micros, allowance_ceiling_usd_micros, actor_id, at FROM v2_team_budget_history WHERE ws_id = ? AND pod_id = ? AND month = ? ORDER BY at, rowid", pp.wsId, team.id, m.month,
  ).map(({ actor_id, ...h }) => ({ ...h, actor: person(actor_id) }));
  const reached = effective !== null && effective > 0 && attributed ? [80, 100].filter((t) => sums.priced * 100 >= effective * t) : [];
  return {
    budget_stamp: history.length ? budgetStamp(pp.wsId, team.id, m.month, now) : null, reached_thresholds: reached,
    crossings: reachedAt(pp.wsId, team.id, m.month, reached, now),
    team, team_member_count: get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_pod_members WHERE ws_id = ? AND pod_id = ?", pp.wsId, team.id)!.n, month: m.month, from: m.from, to: m.to, as_of: new Date(asOf).toISOString(), note: BUDGET_NOTE,
    budget: e ? { amount_usd_micros: e.amount_usd_micros, allowance_usd_micros: e.allowance_usd_micros, allowance_ceiling_usd_micros: e.allowance_ceiling_usd_micros, updated_by: person(e.updated_by), updated_at: e.updated_at } : null,
    previous_budget: before ? { month: monthBefore(m.month), amount_usd_micros: before.amount_usd_micros } : null,
    allowance_granted_usd_micros: usedAllowance,
    allowance_remaining_usd_micros: e?.allowance_ceiling_usd_micros == null ? null : Math.max(0, e.allowance_ceiling_usd_micros - usedAllowance),
    effective_budget_usd_micros: effective, priced_spend_usd_micros: sums.priced,
    estimated_spend_usd_micros: attributed ? sums.priced : null, spend_bound: spendBound,
    remaining_usd_micros: remaining, remaining_bound: remaining === null ? null : complete ? "exact" as const : "upper" as const,
    forecast_bound: forecast === null ? null : complete ? "exact" as const : "lower" as const,
    pricing_note: attributionUnknown && attributed ? "Some earlier usage could not be attributed. Spend and forecast, when shown, are at least the priced estimates. Remaining, when shown, is at most its displayed estimate." : !attributed ? "Some earlier usage could not be attributed. Complete spend, remaining and forecast are unknown; the priced subtotal is only the known amount." : sums.unpriced ?
      `${count(sums.unpriced, "unpriced request")} excluded. Spend and forecast are at least the priced estimates. Remaining, when shown, is at most its displayed estimate.` : "All requests in this total have prices.",
    forecast_usd_micros: forecast, runs_out_at: runsOut === null ? null : new Date(Math.ceil(runsOut)).toISOString(),
    unpriced_requests: attributionUnknown ? null : sums.unpriced, known_unpriced_requests: sums.unpriced,
    no_goal: { priced_spend_usd_micros: sums.no_goal_priced, estimated_spend_usd_micros: attributed && (!attributionUnknown || sums.no_goal_priced > 0) ? sums.no_goal_priced : null,
      spend_bound: !attributed ? "unknown" as const : sums.no_goal_unpriced || attributionUnknown ? "lower" as const : "exact" as const,
      unpriced_requests: attributionUnknown ? null : sums.no_goal_unpriced, known_unpriced_requests: sums.no_goal_unpriced, share_percent: complete && sums.priced > 0 ? Math.round(sums.no_goal_priced / sums.priced * 1000) / 10 : null,
      attribution_unknown: attributionUnknown, few_contributors: fewContributors },
    history, can: { manage: m.month >= currentMonth(now) && authorize(pp, "team_budget.manage", { kind: "pod", podId: team.id }).ok,
      request: !!e && m.month === currentMonth(now) && authorize(pp, "budget_request.create", { kind: "pod", podId: team.id }).ok },
  };
}
export type BudgetBurn = Awaited<ReturnType<typeof budgetBurn>>;

interface RequestRow {
  id: string; ws_id: string; pod_id: string; month: string; requester_id: string; filed_from: "browser" | "terminal";
  source_device_name: string | null;
  state: "waiting" | "granted" | "declined" | "withdrawn"; revision: number;
  amount_usd_micros: number; reason: string; goal_id: string | null;
  approved_usd_micros: number | null; authority: "allowance" | "approver" | null; expires_at: string | null;
  requested_session_count: number; second_look: number; created_at: string; updated_at: string;
}
interface DecisionRow { round: number; decision: "granted" | "declined"; actor_id: string; amount_usd_micros: number | null; expires_at: string | null; note: string | null; at: string }
const requestOf = (ws: string, id: string) => get<RequestRow>("SELECT * FROM v2_budget_requests WHERE ws_id = ? AND id = ?", ws, id);
const decisionsOf = (id: string) => all<DecisionRow>("SELECT round, decision, actor_id, amount_usd_micros, expires_at, note, at FROM v2_budget_request_decisions WHERE request_id = ? ORDER BY round", id);
const objectOf = (r: RequestRow, decisions = decisionsOf(r.id)): PolicyObject => ({ kind: "budget_request", podId: r.pod_id, requesterId: r.requester_id, secondLook: !!r.second_look, firstDeciderId: decisions[0]?.actor_id ?? null });
const stateOf = (r: RequestRow, now = Date.now()) =>
  r.state === "granted" && Date.parse(r.expires_at!) <= now || r.state === "waiting" && spendMonth(r.month).end <= now ? "expired" as const : r.state;

/** Say what happened and who did it, with "you" to the actor, as asks and change requests do. */
function stateRefusal(r: RequestRow, reader: string, decisions = decisionsOf(r.id), name = memberName): string {
  const d = decisions.at(-1);
  const by = d ? ` by ${name(d.actor_id)}` : "";
  switch (stateOf(r)) {
    case "waiting": return r.second_look ? "This request already waits for a second look by another owner." : "This request waits for a decision.";
    case "granted": return r.authority === "allowance" ? "This request was recorded under the team's allowance." : d?.actor_id === reader ? "You already granted this request." : `This request was already granted${by}.`;
    case "declined": return d?.actor_id === reader ? "You declined this request, so nothing changes." : `This request was declined${by}, so nothing changes.`;
    case "withdrawn": return r.requester_id === reader ? "You withdrew this request, so nothing changes." : `This request was withdrawn by ${name(r.requester_id)}, so nothing changes.`;
    case "expired": return r.state === "granted" ? "The grant on this request expired, so it adds nothing to the budget." : "This request expired at the end of its month without a grant.";
  }
}

/** A record states its status directly; refusal wording belongs only to refused actions. */
function stateSentence(r: RequestRow, reader: string, decisions: DecisionRow[], name: (id: string) => string): string {
  const d = decisions.at(-1), actor = d ? d.actor_id === reader ? "you" : name(d.actor_id) : "an approver";
  const until = r.expires_at ? new Date(r.expires_at).toLocaleString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) : "the end of this month";
  switch (stateOf(r)) {
    case "waiting": return r.second_look ? "This request is waiting for a second look by another workspace owner." : "This request is waiting for a decision.";
    case "granted": return r.authority === "allowance" ? `This request was recorded under the team's allowance until ${until}.` : `This request was granted by ${actor} until ${until}.`;
    case "declined": return `This request was declined by ${actor}.`;
    case "withdrawn": return "This request was withdrawn.";
    case "expired": return r.state === "granted" ? "This grant expired." : "This request expired at the end of its month without a grant.";
  }
}

export function canSeeBudgetRequest(pp: PolicyPrincipal, id: string): boolean {
  const r = requestOf(pp.wsId, id);
  return !!r && authorize(pp, "budget_request.read", objectOf(r)).ok;
}

function visibleRequest(pp: PolicyPrincipal, id: string) {
  const r = requestOf(pp.wsId, id);
  if (!r) throw notFound();
  need(pp, "budget_request.read", objectOf(r));
  return r;
}

/** All references for one page, loaded in sets before mapping records. */
function requestRefs(pp: PolicyPrincipal, rows: RequestRow[]) {
  const ids = rows.map((r) => r.id), marks = ids.map(() => "?").join(",") || "NULL";
  const decisions = all<DecisionRow & { request_id: string }>(`SELECT request_id, round, decision, actor_id, amount_usd_micros, expires_at, note, at FROM v2_budget_request_decisions WHERE request_id IN (${marks}) ORDER BY round`, ...ids);
  const sessions = all<{ request_id: string; session_key: string }>(`SELECT request_id, session_key FROM v2_budget_request_sessions WHERE request_id IN (${marks}) ORDER BY session_key`, ...ids);
  const teams = new Map(all<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ?", pp.wsId).map((r) => [r.id, r]));
  const goals = new Map(all<GoalRow>(`SELECT * FROM v2_goals WHERE ws_id = ? AND id IN (SELECT goal_id FROM v2_budget_requests WHERE id IN (${marks}))`, pp.wsId, ...ids).map((r) => [r.id, r]));
  const members = all<{ id: string; name: string; role: string; pod_id: string | null; team_role: string | null }>(`SELECT m.user_id AS id, u.name, m.role, pm.pod_id, pm.role AS team_role FROM v2_members m JOIN ba_user u ON u.id = m.user_id LEFT JOIN v2_pod_members pm ON pm.ws_id = m.ws_id AND pm.user_id = m.user_id WHERE m.ws_id = ?`, pp.wsId);
  const people = new Map(all<{ id: string; name: string }>(`SELECT id, name FROM ba_user WHERE id IN (SELECT requester_id FROM v2_budget_requests WHERE id IN (${marks})) OR id IN (SELECT actor_id FROM v2_budget_request_decisions WHERE request_id IN (${marks}))`, ...ids, ...ids).map((r) => [r.id, r.name]));
  return { decisions, sessions, teams, goals, members, person: (id: string) => ({ id, name: personName(id, people.get(id)) }) };
}
type RequestRefs = ReturnType<typeof requestRefs>;
function eligibleApprovers(r: RequestRow, second = !!r.second_look, refs?: RequestRefs) {
  if (!refs) refs = requestRefs(memberPrincipal(r.ws_id, r.requester_id), [r]);
  const first = second ? refs.decisions.find((d) => d.request_id === r.id && d.round === 1)?.actor_id : null;
  return [...new Map(refs.members.filter((m) => m.role !== "viewer" && m.id !== r.requester_id && (!second || m.id !== first) && (m.role === "owner" || !second && m.pod_id === r.pod_id && m.team_role === "lead")).map((m) => [m.id, { id: m.id, name: m.name }])).values()].sort((a, b) => a.id.localeCompare(b.id));
}
const NO_SECOND_OWNER = "No other workspace owner is eligible to decide a second look. The requester and first decider cannot decide it.";
function requestView(pp: PolicyPrincipal, r: RequestRow, refs = requestRefs(pp, [r])) {
  const decisions = refs.decisions.filter((d) => d.request_id === r.id).map((d): DecisionRow => ({ round: d.round, decision: d.decision, actor_id: d.actor_id, amount_usd_micros: d.amount_usd_micros, expires_at: d.expires_at, note: d.note, at: d.at }));
  const o = objectOf(r, decisions), state = stateOf(r), waiting = state === "waiting";
  const mayDecide = authorize(pp, "budget_request.decide", o).ok;
  const goal = r.goal_id ? refs.goals.get(r.goal_id) : null, readable = goal && canReadGoal(pp, goalObj(goal));
  const approvers = eligibleApprovers(r, !!r.second_look, refs);
  const secondLookReason = r.second_look ? "This request already had its second look." : r.month !== currentMonth() ? "This month has ended, so a second look is unavailable." : state === "declined" && !eligibleApprovers(r, true, refs).length ? NO_SECOND_OWNER : null;
  return {
    id: r.id, team: refs.teams.get(r.pod_id)!, month: r.month, revision: r.revision, state, state_note: stateSentence(r, pp.userId, decisions, (id) => refs.person(id).name),
    requester: refs.person(r.requester_id), filed_from: r.filed_from,
    filing_note: isSample(r.id) ? "Sample: it came with this workspace." : r.filed_from === "browser" ? `Filed in the browser by ${refs.person(r.requester_id).name}.` :
      `${r.source_device_name ? `Filed from a terminal on the device ${r.source_device_name}.` : "Filed from a terminal on a device whose name was not recorded."} Align cannot tell whether ${refs.person(r.requester_id).name} or an agent on that device ran the command.`, amount_usd_micros: r.amount_usd_micros, reason: r.reason,
    goal: readable ? { id: goal.id, title: goal.title } : null, goal_hidden: !!r.goal_id && !readable,
    session_count: r.requested_session_count, session_keys: r.requester_id === pp.userId ? refs.sessions.filter((s) => s.request_id === r.id).map((s) => s.session_key) : [],
    approved_usd_micros: r.approved_usd_micros, authority: r.authority,
    authority_label: r.authority === "allowance" ? "This request was recorded under the team's allowance." : r.authority === "approver" ? "This request was granted by an approver." : null,
    expires_at: r.expires_at, second_look: !!r.second_look,
    decisions: decisions.map(({ actor_id, ...d }) => ({ ...d, actor: refs.person(actor_id) })), approvers, waiting_on_me: waiting && mayDecide,
    decision_unavailable_reason: waiting && !approvers.length ? r.second_look ? NO_SECOND_OWNER : "Nobody is eligible to decide this request. A different team lead or workspace owner is needed. The requester cannot decide it." : null,
    second_look_unavailable_reason: secondLookReason,
    can: { approve: waiting && mayDecide, decline: waiting && mayDecide, withdraw: waiting && authorize(pp, "budget_request.withdraw", o).ok, second_look: state === "declined" && !secondLookReason && authorize(pp, "budget_request.second_look", o).ok },
    created_at: r.created_at, updated_at: r.updated_at,
  };
}
const requestViews = (pp: PolicyPrincipal, rows: RequestRow[]) => {
  const refs = requestRefs(pp, rows);
  return rows.filter((r) => authorize(pp, "budget_request.read", objectOf(r, refs.decisions.filter((d) => d.request_id === r.id))).ok).map((r) => requestView(pp, r, refs));
};
export type BudgetRequestView = ReturnType<typeof requestView>;
export const getBudgetRequest = (pp: PolicyPrincipal, id: string) => requestView(pp, visibleRequest(pp, id));

export function listBudgetRequests(pp: PolicyPrincipal, team?: string, month?: string | null, options: { limit?: string | null; cursor?: string | null } = {}) {
  need(pp, "workspace.read");
  if (team) { teamOf(pp, team); if (pp.wsRole !== "owner" && !pp.pods.has(team)) throw notFound(); }
  const m = spendMonth(month ?? currentMonth()).month;
  const limit = options.limit == null ? 50 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("Choose between 1 and 100 requests.");
  const visible = (r: RequestRow) => r.requester_id === pp.userId || pp.wsRole === "owner" || pp.pods.has(r.pod_id);
  const cursor = options.cursor ? requestOf(pp.wsId, options.cursor) : null;
  if (options.cursor && (!cursor || cursor.month !== m || team && cursor.pod_id !== team || !visible(cursor))) throw badRequest("This page link is invalid. Start from the first page.");
  const teams = [...pp.pods.keys()], marks = teams.map(() => "?").join(",") || "NULL";
  const selected = all<RequestRow>(`SELECT * FROM v2_budget_requests WHERE ws_id = ? AND month = ? AND (? IS NULL OR pod_id = ?) AND (? = 'owner' OR requester_id = ? OR pod_id IN (${marks})) AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`, pp.wsId, m, team ?? null, team ?? null, pp.wsRole, pp.userId, ...teams, cursor?.id ?? null, cursor?.created_at ?? null, cursor?.created_at ?? null, cursor?.id ?? null, limit + 1);
  const page = selected.slice(0, limit), rows = requestViews(pp, page);
  return { waiting_on_me: rows.filter((r) => r.waiting_on_me), mine: rows.filter((r) => r.requester.id === pp.userId), others: rows.filter((r) => !r.waiting_on_me && r.requester.id !== pp.userId), next_cursor: selected.length > limit ? page.at(-1)!.id : null };
}

/** Home's bounded read. Reject irrelevant history in SQL before loading any record references or approvers. */
export function homeBudgetRequests(pp: PolicyPrincipal) {
  need(pp, "workspace.read");
  const month = currentMonth();
  const rows = all<RequestRow>(
    `SELECT r.* FROM v2_budget_requests r
     LEFT JOIN v2_budget_request_decisions d ON d.request_id = r.id AND d.round = 1
     WHERE r.ws_id = ? AND r.month >= ? AND r.month <= ? AND
       (r.requester_id = ? OR (r.month = ? AND r.state = 'waiting' AND r.requester_id != ? AND ? != 'viewer' AND
         ((r.second_look = 1 AND ? = 'owner' AND d.actor_id != ?) OR
          (r.second_look = 0 AND (? = 'owner' OR EXISTS (SELECT 1 FROM v2_pod_members pm
             WHERE pm.ws_id = r.ws_id AND pm.pod_id = r.pod_id AND pm.user_id = ? AND pm.role = 'lead'))))))
     ORDER BY r.updated_at DESC, r.id DESC LIMIT 101`, pp.wsId, monthBefore(month), month,
    pp.userId, month, pp.userId, pp.wsRole, pp.wsRole, pp.userId, pp.wsRole, pp.userId,
  );
  const page = requestViews(pp, rows.slice(0, 100));
  return { waiting_on_me: page.filter((r) => r.waiting_on_me), mine: page.filter((r) => r.requester.id === pp.userId), next_cursor: rows.length > 100 ? rows[99].id : null };
}

function waitingRoom(pp: PolicyPrincipal, team: string, month: string) {
  const n = get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_budget_requests WHERE ws_id = ? AND pod_id = ? AND requester_id = ? AND month = ? AND state = 'waiting'", pp.wsId, team, pp.userId, month)!.n;
  if (n >= 5) throw conflict("too_many_waiting_requests", "You already have five budget requests waiting for this team this month. Wait for a decision or withdraw one before asking again.");
}

export async function createBudgetRequest(pp: PolicyPrincipal, team: string, b: Body, filedFrom: "browser" | "terminal", deviceId?: string) {
  teamOf(pp, team);
  need(pp, "budget_request.create", { kind: "pod", podId: team });
  const amount = dollars(b, "amount_usd", true);
  const reason = str(b, "reason", 1000);
  const goalId = b.goal_id === undefined || b.goal_id === null ? null : visibleGoal(pp, typeof b.goal_id === "string" ? b.goal_id : "").id;
  const keys = b.session_keys ?? [];
  if (!Array.isArray(keys) || keys.length > 50 || keys.some((k) => typeof k !== "string" || !SESSION_KEY_RE.test(k)) || new Set(keys).size !== keys.length)
    throw badRequest("session_keys must list at most 50 distinct session keys");
  const id = newId("br");
  await tx(() => {
    const live = memberPrincipal(pp.wsId, pp.userId);
    need(live, "budget_request.create", { kind: "pod", podId: team });
    if (goalId) visibleGoal(live, goalId);
    if (keys.length && get<{ n: number }>(`SELECT COUNT(*) AS n FROM v2_sessions WHERE ws_id = ? AND user_id = ? AND state = 'shared' AND session_key IN (${keys.map(() => "?").join(",")})`, pp.wsId, pp.userId, ...keys)!.n !== keys.length) throw notFound();
    const at = nowIso();
    const m = spendMonth(currentMonth());
    const e = budgetOf(pp.wsId, team, m.month);
    if (!e) throw conflict("budget_missing", "This team has no budget for this month.");
    const since = new Date(Date.now() - 3600_000).toISOString();
    const created = get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_budget_requests WHERE ws_id = ? AND requester_id = ? AND created_at > ?", pp.wsId, pp.userId, since)!.n;
    const workspaceCreated = get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_budget_requests WHERE ws_id = ? AND created_at > ?", pp.wsId, since)!.n;
    if (created >= 60 || workspaceCreated >= 600) throw new V2Error(429, "rate_limited", "Too many budget requests were recorded in the last hour. Try again later.");
    const device = filedFrom === "terminal" ? get<{ id: string; name: string }>("SELECT id, name FROM v2_devices WHERE id = ? AND user_id = ?", deviceId ?? "", pp.userId) : null;
    if (filedFrom === "terminal" && !device) throw notFound();
    const granted = filedFrom === "browser" && e.allowance_usd_micros !== null && amount <= e.allowance_usd_micros &&
      e.allowance_ceiling_usd_micros !== null && allowanceGranted(pp.wsId, team, m.month) + amount <= e.allowance_ceiling_usd_micros;
    if (!granted) waitingRoom(pp, team, m.month);
    run(`INSERT INTO v2_budget_requests (id, ws_id, pod_id, month, requester_id, filed_from, state, amount_usd_micros, reason, goal_id,
      approved_usd_micros, authority, expires_at, created_at, updated_at, requested_session_count, source_device_id, source_device_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, pp.wsId, team, m.month, pp.userId, filedFrom, granted ? "granted" : "waiting", amount, reason, goalId,
      granted ? amount : null, granted ? "allowance" : null, granted ? m.to : null, at, at, keys.length, device?.id ?? null, device?.name ?? null);
    for (const key of keys) run("INSERT INTO v2_budget_request_sessions (ws_id, request_id, session_key) VALUES (?, ?, ?)", pp.wsId, id, key);
    audit(pp.wsId, pp.userId, "budget_request.requested", id, at);
    if (granted) audit(pp.wsId, pp.userId, "budget_request.allowance_granted", id, at);
    if (granted) observeTeamCrossingsInTx(pp.wsId, [team]);
  });
  return getBudgetRequest(memberPrincipal(pp.wsId, pp.userId), id);
}

export const BUDGET_ACTIONS = ["approve", "decline", "withdraw", "second-look"] as const;
export type BudgetAction = typeof BUDGET_ACTIONS[number];
export function budgetAction(v: string): BudgetAction {
  if (!(BUDGET_ACTIONS as readonly string[]).includes(v)) throw notFound();
  return v as BudgetAction;
}

export async function actOnBudgetRequest(pp: PolicyPrincipal, id: string, action: BudgetAction, b: Body) {
  visibleRequest(pp, id);
  const revision = revisionRead(b);
  await tx(() => {
    const live = memberPrincipal(pp.wsId, pp.userId);
    const r = visibleRequest(live, id);
    assertRevisionReached("request", revision, r.revision);
    if (revision !== r.revision) throw conflict("stale_revision", `This request changed after you read it: it is now at revision ${r.revision}. Read it again and decide again.`);
    const policy = action === "approve" || action === "decline" ? "budget_request.decide" : action === "withdraw" ? "budget_request.withdraw" : "budget_request.second_look";
    need(live, policy, objectOf(r));
    const state = stateOf(r);
    const second = action === "second-look";
    if (second ? state !== "declined" || !!r.second_look || r.month !== currentMonth() : state !== "waiting")
      throw conflict("wrong_state", stateRefusal(r, pp.userId));
    if (second && !eligibleApprovers(r, true).length) throw conflict("no_eligible_approver", NO_SECOND_OWNER);
    if (second) waitingRoom(live, r.pod_id, r.month);
    const at = nowIso();
    let event: string;
    if (action === "approve" || action === "decline") {
      const amount = action === "approve" ? dollars(b, "amount_usd", true) : null;
      const expiry = action === "approve" ? iso(b, "expires_at") : null;
      const note = action === "decline" ? str(b, "reason", 1000) : optStr(b, "note", 1000);
      if (amount !== null && amount > r.amount_usd_micros) throw badRequest("The granted amount cannot exceed the amount asked for.");
      if (expiry && (expiry <= at || Date.parse(expiry) > spendMonth(r.month).end)) throw badRequest("Expiry must be after now and no later than the end of this UTC month.");
      const next = action === "approve" ? "granted" : "declined";
      run("INSERT INTO v2_budget_request_decisions (ws_id, request_id, round, decision, actor_id, amount_usd_micros, expires_at, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", pp.wsId, id, r.second_look ? 2 : 1, next, pp.userId, amount, expiry, note, at);
      run("UPDATE v2_budget_requests SET state = ?, approved_usd_micros = ?, authority = ?, expires_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?", next, amount, action === "approve" ? "approver" : null, expiry, at, id);
      if (action === "approve") observeTeamCrossingsInTx(pp.wsId, [r.pod_id]);
      event = action === "approve" ? "approved" : "declined";
    } else {
      run("UPDATE v2_budget_requests SET state = ?, second_look = ?, revision = revision + 1, updated_at = ? WHERE id = ?", second ? "waiting" : "withdrawn", second ? 1 : r.second_look, at, id);
      event = second ? "second_look" : "withdrawn";
    }
    audit(pp.wsId, pp.userId, `budget_request.${event}`, id, at);
  });
  return getBudgetRequest(memberPrincipal(pp.wsId, pp.userId), id);
}
