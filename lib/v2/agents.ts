import { all } from "./db";
import { stopStatuses } from "./directives";
import { formatCodingApp } from "./coding-app.mts";
import { goalObj, goalRow } from "./goals";
import type { HoldReach } from "./hold-words.mts";
import { OWN_RECEIPT, PRESENCE_WINDOW_MS, sessionPlans } from "./plan-reach";
import { authorize, canReadGoal, type PolicyPrincipal } from "./policy";
import { holdReach, holdsOf } from "./requests";
import { personName } from "./retention";
import { isSample } from "./sample-data";
import { canBlockTools, epochsOf, mySessions, sessionCapabilities, stopOut, type SessionRow } from "./sessions";
import { memberName } from "./workspaces";

// The Agents page: which agent works on what, which version of its goal it has, when Align last heard from it, and what
// a person can do about it. A workspace owner sees every shared session, by person, app, goal and folder (never a title
// or usage: those stay with its person); anyone else sees their own. Ordered by when Align last heard from each one, and
// those not heard from in a day are counted, and listed only when asked for.
//
// "Last heard" is news from the agent, as in lib/v2/plan-reach.ts: a goal it started on, usage, activity, a receipt of
// its own. A stop, a hold or an alignment made here is not, and neither is what its computer confirms for every session
// it ever shared, finished ones too.

const DAY_MS = 86_400_000;
const FUTURE_SKEW_MS = 5 * 60_000;

/** active: heard from in the last 15 minutes. quiet: not. on_hold: its computer confirmed the hold on its goal; until then
 *  it works on, active or quiet. stopped: its agent is stopped. ended: no longer shared (a person's own sessions only). */
export const AGENT_STATES = ["active", "quiet", "on_hold", "stopped", "ended"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export interface AgentQuery {
  /** Words to find in the person, app, goal and folder. */
  q?: string;
  person?: string | null;
  /** A goal's id; "none": on no goal. */
  goal?: string | null;
  app?: string | null;
  state?: AgentState | null;
  /** How many of those heard from in the last day, and how many of the others (0: only their number). */
  limit?: number;
  older?: number;
}

type Row = SessionRow & { owner_name: string | null; open_goal: string | null; start: number | null; epoch_at: string | null };

/** The newest news from each session since `since`, by key. Each kind is read from its recent end, for the reason
 *  heardSessions gives (lib/v2/plan-reach.ts). */
function newsSince(ws: string, since: string, ahead: string): Map<string, string> {
  const at = new Map<string, string>();
  for (const r of all<{ session_key: string; at: string }>(
    `SELECT session_key, MAX(ts) AS at FROM v2_usage WHERE ws_id = ?1 AND ts >= ?2 AND ts <= ?3 GROUP BY session_key
     UNION ALL SELECT session_key, MAX(at) FROM v2_activity WHERE ws_id = ?1 AND expires_at >= ?2 AND at >= ?2 GROUP BY session_key
     UNION ALL SELECT r.session_key, MAX(r.recorded_at) FROM v2_directives d
       CROSS JOIN v2_receipts r ON r.directive_id = d.id AND ${OWN_RECEIPT}
       WHERE d.ws_id = ?1 AND r.recorded_at >= ?2 GROUP BY r.session_key`,
    ws,
    since,
    ahead,
  ))
    if (r.at > (at.get(r.session_key) ?? "")) at.set(r.session_key, r.at);
  return at;
}

/** The newest news ever from a few sessions, by key: a session's own usage rows are read, so only for what is shown. */
function newsOf(ws: string, keys: string[], ahead: string): Map<string, string> {
  if (!keys.length) return new Map();
  return new Map(
    all<{ session_key: string; at: string }>(
      `SELECT session_key, MAX(at) AS at FROM (
         SELECT session_key, MAX(ts) AS at FROM v2_usage INDEXED BY sqlite_autoindex_v2_usage_1 WHERE ws_id = ?1 AND session_key IN (SELECT value FROM json_each(?2)) AND ts <= ?3 GROUP BY session_key
         UNION ALL SELECT t.session_key, MAX(r.recorded_at) FROM v2_directive_targets t JOIN v2_directives d ON d.id = t.directive_id JOIN v2_receipts r ON r.directive_id = t.directive_id AND r.session_key = t.session_key AND ${OWN_RECEIPT}
           WHERE t.ws_id = ?1 AND t.session_key IN (SELECT value FROM json_each(?2)) GROUP BY t.session_key
       ) GROUP BY session_key`,
      ws,
      JSON.stringify(keys),
      ahead,
    ).map((r) => [r.session_key, r.at]),
  );
}

const later = (...times: (string | null | undefined)[]) => times.reduce<string>((a, b) => (b && b > a ? b : a), "");

export function listAgents(pp: PolicyPrincipal, query: AgentQuery = {}, nowMs = Date.now()) {
  const { q = "", person = null, goal = null, app = null, state = null, limit = 50, older = 0 } = query;
  const owner = pp.wsRole === "owner";
  const iso = (ms: number) => new Date(ms).toISOString();
  const day = iso(nowMs - DAY_MS);
  const lately = iso(nowMs - PRESENCE_WINDOW_MS);
  const ahead = iso(nowMs + FUTURE_SKEW_MS);
  const rows = all<Row>(
    `SELECT s.*, u.name AS owner_name, e.goal_id AS open_goal, e.goal_version_at_start AS start, e.starts_at AS epoch_at
     FROM v2_sessions s LEFT JOIN ba_user u ON u.id = s.user_id
     LEFT JOIN v2_epochs e ON e.ws_id = s.ws_id AND e.session_key = s.session_key AND e.ends_at IS NULL
     WHERE s.ws_id = ?1 AND (s.user_id = ?2 OR (?3 = 1 AND s.state <> 'stopped'))`,
    pp.wsId,
    pp.userId,
    Number(owner),
  );
  const news = newsSince(pp.wsId, day, ahead);
  const holds = holdsOf(pp.wsId);
  const goals = new Map<string, { id: string; title: string; version: number } | { id: null; title: null; private: true }>();
  const goalOf = (id: string | null) => {
    if (!id) return null;
    let g = goals.get(id);
    if (!g) {
      const r = goalRow(pp.wsId, id);
      goals.set(id, (g = r && canReadGoal(pp, goalObj(r)) ? { id: r.id, title: r.title, version: r.version } : { id: null, title: null, private: true }));
    }
    return g;
  };
  const known = rows.map((s) => {
    const goalId = s.state === "stopped" ? null : (s.open_goal ?? s.governing_goal_id);
    // The sample workspace's agents: no person's own, never held or stopped, because no agent runs behind them.
    const sample = isSample(s.session_key);
    // Its goal period starts when the agent was at work: a past session shared now is not news.
    const heard = later(s.epoch_at ?? s.created_at, news.get(s.session_key));
    return { s, sample, mine: s.user_id === pp.userId && !sample, goalId, goal: goalOf(goalId), heard, name: s.user_id === pp.userId ? memberName(s.user_id) : personName(s.user_id, s.owner_name) };
  });
  type Known = (typeof known)[number];
  const heardNow = new Set(known.filter((k) => k.heard >= lately).map((k) => k.s.session_key));
  const reach = new Map<string, HoldReach>();
  for (const [goalId, on] of Map.groupBy(known.filter((k) => !k.sample && k.goalId && holds.has(k.goalId)), (k) => k.goalId!))
    for (const [key, r] of holdReach(pp.wsId, holds.get(goalId)!, on.map((k) => k.s), heardNow)) reach.set(key, r);
  const held = (k: Known) => reach.get(k.s.session_key) === "has";
  const stateOf = (k: Known): AgentState => (k.sample ? "quiet" : k.s.state === "stopped" ? "ended" : k.s.agent_stopped ? "stopped" : held(k) ? "on_hold" : heardNow.has(k.s.session_key) ? "active" : "quiet");

  // What each filter offers comes from every session this person sees, so a choice never disappears while it is made.
  const named = <T extends { id: string; name: string }>(list: T[]) => [...new Map(list.map((x) => [x.id, { id: x.id, name: x.name }])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const choices = {
    people: owner ? named(known.map((k) => ({ id: k.s.user_id, name: k.name }))) : [],
    goals: named(known.flatMap((k) => (k.goal?.id ? [{ id: k.goal.id, name: k.goal.title }] : []))),
    no_goal: known.some((k) => !k.goalId),
    apps: named(known.map((k) => ({ id: k.s.harness, name: formatCodingApp(k.s.harness) }))),
  };
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (k: Known) =>
    (!person || k.s.user_id === person) &&
    (!goal || (goal === "none" ? !k.goalId : k.goal?.id === goal)) &&
    (!app || k.s.harness === app) &&
    // A stopped agent on a goal on hold is both.
    (!state || stateOf(k) === state || (state === "on_hold" && held(k))) &&
    (!words.length ||
      ((text) => words.every((w) => text.includes(w)))([k.name, formatCodingApp(k.s.harness), k.goal?.title ?? "", k.s.repo_alias ?? "", k.s.session_key.slice(-6)].join(" ").toLowerCase()));
  const found = known.filter(matches);
  const newest = (a: Known, b: Known) => b.heard.localeCompare(a.heard) || a.s.session_key.localeCompare(b.s.session_key);
  const recent = found.filter((k) => k.heard >= day).sort(newest);
  const old = found.filter((k) => k.heard < day).sort(newest);
  const shownRecent = recent.slice(0, limit);
  const oldNews = newsOf(pp.wsId, old.slice(0, older).map((k) => k.s.session_key), ahead);
  const shownOld = old.slice(0, older).map((k) => ({ ...k, heard: later(k.heard, oldNews.get(k.s.session_key)) })).sort(newest);

  const shown = [...shownRecent, ...shownOld];
  const keys = shown.map((k) => k.s.session_key);
  const stops = stopStatuses(pp.wsId, JSON.stringify(keys));
  const epochs = epochsOf(pp.wsId, JSON.stringify(keys));
  const plans = sessionPlans(
    pp.wsId,
    shown.flatMap((k) => (k.goal?.id ? [{ session_key: k.s.session_key, goal_id: k.goal.id, start: k.s.open_goal ? k.s.start : null, now: k.goal.version }] : [])),
  );
  const mine = new Map(mySessions(pp, undefined, shown.filter((k) => k.mine).map((k) => k.s.session_key)).map((s) => [s.session_key, s]));
  const out = (k: Known) => ({
    session_key: k.s.session_key,
    /** How its goal was chosen, or with no goal now, how its last one was; null with none ever. */
    chosen: ((list) => ((e) => (e ? { origin: e.origin, now: e.ends_at === null } : null))(list?.find((x) => x.ends_at === null) ?? list?.[0]))(epochs.get(k.s.session_key)),
    owner: { id: k.s.user_id, name: k.name },
    mine: k.mine,
    sample: k.sample,
    harness: k.s.harness,
    ...sessionCapabilities(k.s),
    repo_alias: k.s.repo_alias,
    started_at: k.s.started_at,
    last_heard: k.heard,
    /** Its app asks Align before each tool, so a stop or a hold can block it. */
    blockable: !k.sample && canBlockTools(k.s),
    /** And Align heard from it in the last 15 minutes, so a stop reaches it now. */
    can_stop: !k.sample && k.s.state !== "stopped" && k.heard >= lately && canBlockTools(k.s),
    goal: k.goal,
    plan: plans.get(k.s.session_key) ?? null,
    state: stateOf(k),
    sharing: k.s.state,
    hold: reach.get(k.s.session_key) ?? null,
    agent_stopped: !!k.s.agent_stopped,
    stop_status: stopOut(stops.get(k.s.session_key)),
    /** The rest of a person's own session: its sharing, bindings, budget and usage (lib/v2/sessions.ts mySessions). */
    own: mine.get(k.s.session_key) ?? null,
  });
  return {
    everyone: owner,
    agents: shownRecent.map(out),
    total: recent.length,
    older: shownOld.map(out),
    older_total: old.length,
    /** How many there are with no search and no filter, and how many of them are the reader's own. */
    all_total: known.length,
    mine_total: known.filter((k) => k.mine).length,
    /** Whether the reader may share agents here at all: a viewer may not. */
    can_share: authorize(pp, "session.share", { kind: "workspace" }).ok,
    choices,
  };
}
export type AgentList = ReturnType<typeof listAgents>;
export type Agent = AgentList["agents"][number];

/** What moves the Agents page live besides a person's own sessions: which goal each shared session is on. */
export const openGoals = (ws: string) =>
  all("SELECT session_key, goal_id, goal_version_at_start FROM v2_epochs WHERE ws_id = ? AND ends_at IS NULL ORDER BY session_key", ws);
