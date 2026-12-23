import { all, get } from "./db";
import type { CanonicalHarness } from "./core.mts";
import { visibleGoals, visibleGoal, type GoalRow } from "./goals";
import { activityEvidence, type EvidenceClass } from "./home-core.mts";
import { nowIso } from "./ids";
import type { PolicyPrincipal } from "./policy";
import { isSample } from "./sample-data";
import { released } from "./transfer-release";

// Agent activity toward a goal (PORT-003), over the last 14 days: derived from bindings (epochs), usage times and work
// signals, never from what agents or people wrote. Counts are for every reader of the goal; the detail (repo-relative
// file paths and the reader's own sessions) only for the goal's owner, members and leads of its team, and workspace
// owners. Never prompts, replies, task labels, commit subjects, tokens or cost: the queries below read only session
// keys, harnesses, states, times and work-signal paths.

export const ACTIVITY_WINDOW_DAYS = 14;
/** A session counts as active now when its latest usage or binding on the goal is this recent. */
const ACTIVE_MS = 90 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;

export type HarnessCounts = Record<CanonicalHarness, number>;

export interface GoalActivity {
  /** Distinct sessions with an epoch bound to (or governed by) the goal that overlaps the window. */
  sessions: number;
  /** The sample workspace's agents on the goal. No agent runs behind them, so nothing else here counts them. */
  samples: number;
  /** Of the sessions: shared, agent not stopped, and active (usage or epoch start) in the last 90 minutes. */
  active_now: number;
  by_harness: HarnessCounts;
  /** The latest usage, epoch start or work signal on the goal, or null. */
  last_activity_at: string | null;
  /** The checklist's §E2: all of the above comes from the align CLI on developers' machines, so agent_reported, or
   *  not_observed when there is none (lib/v2/home-core.mts activityEvidence). Never a delivery receipt. */
  evidence_class: EvidenceClass;
  /** Only for the readers named above, else null. */
  detail: {
    /** The top 4 repo-relative paths of unexpired work signals on the goal; none while the server releases no names. */
    files: string[];
    /** Distinct path hashes that have no path. */
    files_hidden: number;
    /** Every distinct file, named or not. */
    file_count: number;
    /** The reader's own sessions bound to the goal. */
    mine: { session_key: string; harness: CanonicalHarness; state: string; last_activity_at: string | null }[];
  } | null;
}

/** One goal's activity in align_get_goal_activity, with the goal it is for. */
export type GoalActivityItem = GoalActivity & { goal: { id: string; title: string; team: { id: string; name: string } | null } };

interface SessionLine {
  session_key: string;
  user_id: string;
  harness: CanonicalHarness;
  state: string;
  agent_stopped: number;
  governing_goal_id: string | null;
}

/** What Align holds about the sessions on goals, read once for every goal asked about. */
interface GoalRows {
  /** Per goal: the sessions on it in the window, in key order. */
  lines: Map<string, SessionLine[]>;
  /** Per session: the goal of its open epoch. */
  open: Map<string, string | null>;
  /** Per goal and session: the latest usage in an epoch bound to the goal, or the latest such epoch's start. */
  last: Map<string, Map<string, string>>;
  /** Per goal: the latest work signal on it. */
  signal: Map<string, string>;
  /** Per goal: the files its unexpired work signals name, for the readers who see the detail only. */
  touched: Map<string, Touched[]>;
}
interface Touched {
  goal_id: string;
  path: string | null;
  path_hash: string | null;
  n: number;
  t: string;
}

/** The goal's owner, members and leads of its team, and workspace owners see the detail. */
export const seesActivityDetail = (pp: PolicyPrincipal, g: GoalRow) => g.owner_id === pp.userId || (!!g.pod_id && pp.pods.has(g.pod_id)) || pp.wsRole === "owner";

const latest = (...ts: (string | null | undefined)[]) => ts.reduce<string | null>((m, t) => (t && (!m || t > m) ? t : m), null);

/** The rows behind the activity of every goal, or of one. Each query reads the workspace (or the goal) once and is
 *  grouped here: asked per goal and session, "the newest usage" would make SQLite walk the workspace's usage from its
 *  newest row back to that session's, each time. */
function goalRows(ws: string, since: string, goalId: string | null = null): GoalRows {
  const out: GoalRows = { lines: new Map(), open: new Map(), last: new Map(), signal: new Map(), touched: new Map() };
  const epochs = all<SessionLine & { goal_id: string | null; starts_at: string; ends_at: string | null }>(
    `SELECT s.session_key, s.user_id, s.harness, s.state, s.agent_stopped, s.governing_goal_id, e.goal_id, e.starts_at, e.ends_at
     FROM v2_sessions s JOIN v2_epochs e ON e.ws_id = s.ws_id AND e.session_key = s.session_key
     WHERE s.ws_id = ?1${goalId ? " AND (s.governing_goal_id = ?2 OR s.session_key IN (SELECT g.session_key FROM v2_epochs g WHERE g.ws_id = ?1 AND g.goal_id = ?2))" : ""}
     ORDER BY s.session_key`,
    ws,
    ...(goalId ? [goalId] : []),
  );
  const heard = (goal: string, key: string, t: string) => {
    let m = out.last.get(goal);
    if (!m) out.last.set(goal, (m = new Map()));
    m.set(key, latest(m.get(key), t)!);
  };
  for (const e of epochs) {
    if (e.goal_id) heard(e.goal_id, e.session_key, e.starts_at);
    if (e.ends_at === null) out.open.set(e.session_key, e.goal_id);
    else if (e.ends_at < since) continue;
    for (const goal of new Set([e.goal_id, e.governing_goal_id])) {
      if (!goal) continue;
      const lines = out.lines.get(goal);
      if (!lines) out.lines.set(goal, [e]);
      else if (lines[lines.length - 1].session_key !== e.session_key) lines.push(e);
    }
  }
  const usage = all<{ goal_id: string; session_key: string; t: string }>(
    `SELECT e.goal_id, u.session_key, MAX(u.ts) AS t
     FROM v2_epochs e CROSS JOIN v2_usage u ON u.ws_id = e.ws_id AND u.session_key = e.session_key AND u.epoch_id = e.epoch_id
     WHERE e.ws_id = ? AND ${goalId ? "e.goal_id = ?" : "e.goal_id IS NOT NULL"}
     GROUP BY e.goal_id, u.session_key`,
    ws,
    ...(goalId ? [goalId] : []),
  );
  for (const u of usage) heard(u.goal_id, u.session_key, u.t);
  for (const a of all<{ goal_id: string; t: string }>("SELECT goal_id, MAX(at) AS t FROM v2_activity WHERE ws_id = ? AND goal_id IS NOT NULL GROUP BY goal_id", ws)) out.signal.set(a.goal_id, a.t);
  out.touched = Map.groupBy(
    all<Touched>(
      `SELECT goal_id, ${released("activity_names") ? "path" : "NULL AS path"}, path_hash, COUNT(*) AS n, MAX(at) AS t FROM v2_activity
       WHERE ws_id = ? AND ${goalId ? "goal_id = ?" : "goal_id IS NOT NULL"} AND expires_at > ? GROUP BY goal_id, path, path_hash`,
      ws,
      ...(goalId ? [goalId] : []),
      nowIso(),
    ),
    (r) => r.goal_id,
  );
  return out;
}

/** The top 4 paths named by a goal's work signals (most signals, then newest), and how many files have only a hash. */
function filesOf(rows: Touched[]): { files: string[]; files_hidden: number; file_count: number } {
  const paths = new Map<string, { n: number; t: string }>();
  const named = new Set<string>();
  for (const r of rows) {
    if (r.path === null) continue;
    const p = paths.get(r.path);
    paths.set(r.path, { n: (p?.n ?? 0) + r.n, t: latest(p?.t, r.t)! });
    if (r.path_hash) named.add(r.path_hash);
  }
  const files = [...paths].sort(([a, x], [b, y]) => y.n - x.n || (y.t > x.t ? 1 : y.t < x.t ? -1 : 0) || (a < b ? -1 : 1)).slice(0, 4);
  const hidden = new Set(rows.flatMap((r) => (r.path === null && r.path_hash && !named.has(r.path_hash) ? [r.path_hash] : [])));
  return { files: files.map(([path]) => path), files_hidden: hidden.size, file_count: paths.size + hidden.size };
}

const windowStart = (now: number) => new Date(now - ACTIVITY_WINDOW_DAYS * DAY_MS).toISOString();

function activityOf(pp: PolicyPrincipal, g: GoalRow, rows: GoalRows, now: number): GoalActivity {
  const here = rows.lines.get(g.id) ?? [];
  const lines = here.filter((s) => !isSample(s.session_key));
  const lastOf = rows.last.get(g.id) ?? new Map<string, string>();
  const by_harness: HarnessCounts = { "claude-code": 0, codex: 0, antigravity: 0, cursor: 0, "gemini-cli": 0, opencode: 0 };
  let active_now = 0;
  const mine: NonNullable<GoalActivity["detail"]>["mine"] = [];
  const cutoff = new Date(now - ACTIVE_MS).toISOString();
  for (const s of lines) {
    by_harness[s.harness] = (by_harness[s.harness] ?? 0) + 1;
    const last = lastOf.get(s.session_key) ?? null;
    const onGoalNow = rows.open.get(s.session_key) === g.id || s.governing_goal_id === g.id;
    if (s.state === "shared" && !s.agent_stopped && onGoalNow && !!last && last >= cutoff) active_now++;
    if (s.user_id === pp.userId) mine.push({ session_key: s.session_key, harness: s.harness, state: s.state, last_activity_at: last });
  }
  let last_activity_at = rows.signal.get(g.id) ?? null;
  for (const [key, t] of lastOf) if (!isSample(key)) last_activity_at = latest(last_activity_at, t);
  const detail = seesActivityDetail(pp, g) ? { ...filesOf(rows.touched.get(g.id) ?? []), mine } : null;
  return { sessions: lines.length, samples: here.length - lines.length, active_now, by_harness, last_activity_at, evidence_class: activityEvidence({ sessions: lines.length, last_activity_at }), detail };
}

/** One goal's activity for a reader of the goal (404 V2Error when they can't read it). */
export function goalActivity(pp: PolicyPrincipal, goalId: string): GoalActivity {
  const g = visibleGoal(pp, goalId);
  const now = Date.now();
  return activityOf(pp, g, goalRows(pp.wsId, windowStart(now), g.id), now);
}

/** Every readable active goal's activity (those with detail first, then the most recent activity), and how many of
 *  the reader's own shared sessions have no goal in their current epoch (`unbound`). */
export function goalsActivity(pp: PolicyPrincipal): { goals: GoalActivityItem[]; unbound: number } {
  const teams = new Map<string, { id: string; name: string } | null>();
  const team = (id: string | null) => {
    if (!id) return null;
    if (!teams.has(id)) teams.set(id, get<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, id) ?? null);
    return teams.get(id)!;
  };
  const now = Date.now();
  const rows = goalRows(pp.wsId, windowStart(now));
  const goals = visibleGoals(pp)
    .filter((g) => g.status === "active")
    .map((g): GoalActivityItem => ({ goal: { id: g.id, title: g.title, team: team(g.pod_id) }, ...activityOf(pp, g, rows, now) }))
    .sort((a, b) => Number(!!b.detail) - Number(!!a.detail) || (b.last_activity_at ?? "").localeCompare(a.last_activity_at ?? "") || a.goal.title.localeCompare(b.goal.title));
  return { goals, unbound: unboundSessions(pp) };
}

/** How many of the reader's own shared sessions have no goal in their current epoch. */
export function unboundSessions(pp: PolicyPrincipal): number {
  return (
    get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM v2_sessions s WHERE s.ws_id = ? AND s.user_id = ? AND s.state = 'shared' AND s.governing_goal_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM v2_epochs e WHERE e.ws_id = s.ws_id AND e.session_key = s.session_key AND e.ends_at IS NULL AND e.goal_id IS NOT NULL)`,
      pp.wsId,
      pp.userId,
    )?.n ?? 0
  );
}
