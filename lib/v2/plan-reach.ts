import { all } from "./db";

// A priority changed: which running sessions have the new version of their goal, and which still have an older one?
// Answered from what Align recorded, never from what an agent did: the version its agent had when the session was bound,
// and the versions its machine confirmed (a receipt, docs/v2/WIRE.md). `applied` means the version is in the agent's
// context. It says nothing about whether the agent follows it.

/** A session counts as "now" when Align heard from its agent (shared, bound, usage, activity, a receipt of its own) this recently. */
export const PRESENCE_WINDOW_MS = 15 * 60_000;
/** Receipt `r` of directive `d` was sent by an agent's own turn: a hook put a version or an answer in its context, or a
 *  request was answered in the session. A computer confirms the others (`received`, `enforced`, and a release or a
 *  resume as `applied`) for every session it ever shared, finished ones too: news of the computer, not of the agent. */
export const OWN_RECEIPT = "r.state IN ('applied', 'accepted', 'declined') AND d.kind IN ('goal_version', 'request', 'answer')";
/** As for session starts and stamps: a device clock may run this far ahead. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** How far the goal's version now got to a session: in its agent's context; on its machine, so the agent gets it at its
 *  next turn; or sent, with nothing back yet. */
export type Reach = "in_context" | "received" | "sent";
/** The goal version a session's agent has in context (null: none recorded), and how far the version now got to it. */
export interface SessionPlan {
  version: number | null;
  reach: Reach;
}
/** The versions of its goal recorded for one session: the one its agent had at its binding, and the newest its machine
 *  confirmed. */
interface Recorded {
  start: number | null;
  received: number | null;
  applied: number | null;
}

export interface HeardSession extends Recorded {
  session_key: string;
  user_id: string;
  goal_id: string;
  state: string;
  agent_stopped: number;
}

export function reachOf(r: Recorded, versionNow: number): SessionPlan {
  const has = Math.max(r.start ?? 0, r.applied ?? 0);
  return { version: has || null, reach: has >= versionNow ? "in_context" : (r.received ?? 0) >= versionNow ? "received" : "sent" };
}

interface Confirmed {
  received: number | null;
  applied: number | null;
  /** The session was bound while its agent had no version of the goal: the one recorded at its binding was sent with it. */
  untold: 0 | 1;
}

/** Per `<session>\0<goal>`, the newest version of the goal the session's machine said it received, and the newest it put
 *  in the agent's context. `keys`: a JSON list of session keys. */
function confirmed(wsId: string, keys: string): Map<string, Confirmed> {
  // Each launched version's goal is read once, not once per session it went to: finding its version parses all of it.
  return new Map(
    all<Confirmed & { session_key: string; goal_id: string }>(
      `WITH target AS MATERIALIZED (
         SELECT directive_id, session_key FROM v2_directive_targets WHERE ws_id = ?1 AND session_key IN (SELECT value FROM json_each(?2))
       ), sent AS MATERIALIZED (
         SELECT id, kind, goal_id, created_at, json_extract(goal_json, '$.version') AS version FROM v2_directives
         WHERE id IN (SELECT directive_id FROM target) AND goal_id IS NOT NULL AND goal_json IS NOT NULL
       )
       SELECT t.session_key, d.goal_id, MAX(CASE WHEN r.state IS NOT NULL THEN d.version END) AS received,
         MAX(CASE WHEN r.state = 'applied' THEN d.version END) AS applied,
         MAX(d.kind = 'goal_version' AND e.goal_version_at_start IS d.version AND e.created_at IS d.created_at AND e.goal_id IS d.goal_id) AS untold
       FROM target t
       JOIN sent d ON d.id = t.directive_id
       LEFT JOIN v2_epochs e ON e.ws_id = ?1 AND e.session_key = t.session_key AND e.ends_at IS NULL
       LEFT JOIN v2_receipts r ON r.directive_id = t.directive_id AND r.session_key = t.session_key AND r.state IN ('received', 'applied')
       GROUP BY t.session_key, d.goal_id`,
      wsId,
      keys,
    ).map(({ session_key, goal_id, ...rest }) => [`${session_key}\0${goal_id}`, rest]),
  );
}

const record = (start: number | null, c: Confirmed | undefined): Recorded => ({ start: c?.untold ? null : start, received: c?.received ?? null, applied: c?.applied ?? null });

/** Where each of these sessions stands on its goal, by session key. `start`: the version recorded when it was bound (null
 *  for one that follows the goal through an alignment and has not started on it). `now`: the goal's version now. */
export function sessionPlans(wsId: string, on: { session_key: string; goal_id: string; start: number | null; now: number }[]): Map<string, SessionPlan> {
  if (!on.length) return new Map();
  const by = confirmed(wsId, JSON.stringify(on.map((s) => s.session_key)));
  return new Map(on.map((s) => [s.session_key, reachOf(record(s.start, by.get(`${s.session_key}\0${s.goal_id}`)), s.now)]));
}

/** The workspace's shared sessions with a goal now that Align heard from in the last PRESENCE_WINDOW_MS: what presence
 *  is counted from, before any reader's view of it (it names sessions and goals a reader may not see, so a caller only
 *  passes on what its reader may read). Each kind of news is read from its recent end, never as a session's newest row:
 *  MAX(ts) for one session makes SQLite walk the workspace's usage from its newest row back to that session's, once per
 *  session. Usage dated in the future (stored before uploads refused it) is not news, and neither is what is done to a
 *  session elsewhere (`updated_at`): a stop from the web, an alignment, a past session shared now. */
export function heardSessions(wsId: string, nowMs: number): HeardSession[] {
  const since = new Date(nowMs - PRESENCE_WINDOW_MS).toISOString();
  const rows = all<Omit<HeardSession, "received" | "applied">>(
    `SELECT s.session_key, s.user_id, e.goal_id, s.state, s.agent_stopped, e.goal_version_at_start AS start
     FROM v2_sessions s
     JOIN v2_epochs e ON e.ws_id = s.ws_id AND e.session_key = s.session_key AND e.ends_at IS NULL
     WHERE s.ws_id = ?1 AND s.state <> 'stopped' AND e.goal_id IS NOT NULL
       AND (e.starts_at >= ?2
         OR s.session_key IN (SELECT u.session_key FROM v2_usage u WHERE u.ws_id = ?1 AND u.ts >= ?2 AND u.ts <= ?3)
         OR s.session_key IN (SELECT a.session_key FROM v2_activity a WHERE a.ws_id = ?1 AND a.expires_at >= ?2 AND a.at >= ?2)
         OR s.session_key IN (SELECT r.session_key FROM v2_directives d CROSS JOIN v2_receipts r ON r.directive_id = d.id AND ${OWN_RECEIPT} WHERE d.ws_id = ?1 AND r.recorded_at >= ?2))
     ORDER BY s.started_at, s.session_key`,
    wsId,
    since,
    new Date(nowMs + FUTURE_SKEW_MS).toISOString(),
  );
  if (!rows.length) return [];
  const by = confirmed(wsId, JSON.stringify(rows.map((r) => r.session_key)));
  return rows.map((r) => ({ ...r, ...record(r.start, by.get(`${r.session_key}\0${r.goal_id}`)) }));
}
