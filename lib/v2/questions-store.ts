import { all, get, run, touchWs } from "./db";

// Agents' questions to goal owners (lib/v2/questions.ts has the rest): whether this database and this workspace take
// them, and what closes one without an answer. The closing functions run
// inside the transaction of the change that made the question moot, so no answer can be given to a question about a
// limit, a goal, a binding or an owner that is gone. Closing writes no directive and no audit row. The module imports
// only the database, so goals, sessions, alignments and lifecycle can all call it.

/** Why a question closed without its owner's decision. */
export type ClosedReason = "timed_out" | "limit_removed" | "goal_closed" | "epoch_ended" | "owner_left" | "asker_withdrew";

/** Whether this database has questions at all (migration 43): hosted startup stops at an earlier schema by default. */
export const hasQuestions = () => (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= 43;

/** Whether agents in this workspace may ask goal owners: off until a workspace owner turns it on. */
export const workspaceAsksOwners = (ws: string) => hasQuestions() && get<{ on: number }>('SELECT agent_questions AS "on" FROM v2_workspaces WHERE id = ?', ws)?.on === 1;

const WAITING = "state IN ('open','deferred')";

/** Record as expired every waiting question whose time is up. Reads already treat it as expired. */
export function expireQuestions(ws: string, at: string): number {
  if (!hasQuestions()) return 0;
  return run(`UPDATE v2_agent_questions SET state = 'expired', closed_reason = 'timed_out', closed_at = expires_at WHERE ws_id = ? AND ${WAITING} AND expires_at <= ?`, ws, at);
}

function supersede(ws: string, where: string, params: string[], reason: ClosedReason, at: string): number {
  if (!hasQuestions()) return 0;
  expireQuestions(ws, at); // one whose time was already up expired; it was not overtaken
  const n = run(`UPDATE v2_agent_questions SET state = 'superseded', closed_reason = ?, closed_at = ? WHERE ws_id = ? AND ${WAITING} AND ${where}`, reason, at, ws, ...params);
  if (n) touchWs(ws);
  return n;
}

/** The session's binding epoch ended: it was rebound or suspended, its sharing ended, its device was revoked or its
 *  person left. */
export const closeSessionQuestions = (ws: string, sessionKey: string, at: string) => supersede(ws, "session_key = ?", [sessionKey], "epoch_ended", at);

/** The goal was achieved or dropped. */
export const closeGoalQuestions = (ws: string, goalId: string, at: string) => supersede(ws, "goal_id = ?", [goalId], "goal_closed", at);

/** The goal's owner left the workspace or was removed: nobody can answer. */
export const closeOwnerQuestions = (ws: string, ownerId: string, at: string) =>
  supersede(ws, "goal_id IN (SELECT id FROM v2_goals WHERE ws_id = ? AND owner_id = ?)", [ws, ownerId], "owner_left", at);

/** A goal version was saved: the questions about limits it no longer has. */
export function closeRemovedLimitQuestions(ws: string, goalId: string, limitIds: string[], at: string): number {
  if (!hasQuestions()) return 0;
  const kept = new Set(limitIds);
  let n = 0;
  for (const q of all<{ limit_id: string }>(`SELECT DISTINCT limit_id FROM v2_agent_questions WHERE ws_id = ? AND goal_id = ? AND ${WAITING}`, ws, goalId)) {
    if (!kept.has(q.limit_id)) n += supersede(ws, "goal_id = ? AND limit_id = ?", [goalId, q.limit_id], "limit_removed", at);
  }
  return n;
}
