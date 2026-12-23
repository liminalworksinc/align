import { eventActor, purgeWorkspace, RESTORE_DAYS, sessionMaxDays, testIdpEnabled, type Sql } from "./core.mts";
import { deleteExpiredExcerpts, markStorageCleanup } from "./excerpt-retention.mts";
import {
  deleteOldLiveRelayRows, expireLiveHandoffs, RELAY_RETENTION_BATCH, RELAY_RETENTION_MAX_BATCHES,
} from "./v3-relay-retention.mts";

// The retention schedule (docs/RETENTION.md): one idempotent job, runRetention(db, tx, now), run by the server at every
// start and every 24 hours (lib/v2/retention.ts, instrumentation.ts), and by the operator with
// `node scripts/align-admin.mjs retention run [--dry-run]` (scripts/retention.mjs is the same command).
//   1. A workspace deleted more than 30 days ago is purged (purgeWorkspace in lib/v2/core.mts): every row, its audit
//      included.
//   2. A shared session whose end (stop, else its last activity) is more than 13 months old is rolled up into
//      v2_spend_rollups (workspace, goal, UTC day, model, basis: no person, no session) and its rows are deleted.
//   3. A person who left or was removed more than 30 days ago becomes "Former member #n" in that workspace's rows, and
//      their actor hash leaves that workspace's product events.
//   4. Audit rows older than 1 year are deleted.
//   5. Expired email codes (and other expired Better Auth verification values), expired sign-in sessions and those
//      past the absolute cap (ALIGN_SESSION_MAX_DAYS after their sign-in: lib/v2/auth.ts), expired activity signals,
//      and invites 7 days past their expiry are deleted.
//   6. Access requests (PRESEED-002) are deleted 13 months after they were approved or declined, or, still pending,
//      13 months after they were made.
//   7. Product events (v2_events, PRESEED-007) older than 13 months are deleted.
//   8. Closed asks (done, declined or withdrawn: PORT-003) are deleted, with their mentions, 13 months after their last
//      change; open and accepted ones stay.
//   9. Value reports on approved change requests (PORT-004) are deleted 13 months after their last change.
//  10. Requests to agents (REQ-001) are deleted 13 months after they were sent, with their per-session states and the
//      directives that carried them (this step runs right after step 1). A goal hold has no expiry: it ends when it is
//      released.
//  11. Requests between people (the live relay, migration 38): a request past its deadline (at most 72 hours) expires
//      and its bytes are deleted; the record of a finished request is deleted 30 days after its deadline, a used
//      approval after 7 days, and an approval-key request after 1 day.
//  12. Agents' questions to goal owners (migration 43): one past its time is recorded as expired, and a question is
//      deleted 30 days after it closed, with the directives that carried its answer. A request that answered one keeps
//      its own schedule and loses the question's id.
//  13. Session titles, which no release covers, are cleared on every schema. So are the file names and labels of
//      activity signals when the server that runs the job releases none (the operator script leaves those to it).
// Asks, their mentions and value reports go with their workspace when it is purged (they cascade from v2_workspaces).
// Like lib/v2/core.mts, Node runs this file directly (type stripping): it imports only core.mts and takes its database
// as an argument. Account deletion (lib/v2/account.ts) uses pseudonymise() at once instead of after 30 days.

export const FINDING_RETENTION_MS = 30 * 86_400_000;

export function deleteExpiredFindings(db: Sql, now: Date) {
  const cutoff = new Date(now.getTime() - FINDING_RETENTION_MS).toISOString();
  const expired = "turn_started_at <= ? OR received_at <= ?";
  db.run(`INSERT INTO v2_audit (ws_id, actor_id, action, object_id, at)
    SELECT DISTINCT ws_id, NULL, 'data_sharing.results_expired', NULL, ?
    FROM v2_analysis_findings WHERE ${expired}`, now.toISOString(), cutoff, cutoff);
  return db.run(`DELETE FROM v2_analysis_findings WHERE ${expired}`, cutoff, cutoff);
}

export { RESTORE_DAYS };
export const FORMER_MEMBER_DAYS = 30;
export const SESSION_MONTHS = 13;
export const AUDIT_MONTHS = 12;
export const INVITE_GRACE_DAYS = 7;
export const ACCESS_REQUEST_MONTHS = 13;
export const EVENT_MONTHS = 13;
export const CLOSED_ASK_MONTHS = 13;
export const VALUE_REPORT_MONTHS = 13;
export const REQUEST_MONTHS = 13;
export const DELETED_SESSION_MONTHS = 13;
export const CLOSED_QUESTION_DAYS = 30;
export const RETENTION_INTERVAL_MS = 24 * 3600 * 1000;

const DAY_MS = 24 * 3600 * 1000;
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
/** The same day and time `months` calendar months earlier, or that month's last day when it has no such day (13 months
 *  before 31 March is 28 February, 29 in a leap year): setUTCMonth alone would run on into the next month, so rows would
 *  go up to 3 days early. */
export const monthsBefore = (now: Date, months: number) => {
  const d = new Date(now.getTime());
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return d.toISOString();
};

/** The time the job runs at: now, or ALIGN_TEST_NOW for tests (only with ALIGN_TEST_IDP=1, never hosted). */
export function retentionNow(env: NodeJS.ProcessEnv = process.env): Date {
  if (testIdpEnabled(env) && env.ALIGN_TEST_NOW) {
    const t = Date.parse(env.ALIGN_TEST_NOW);
    if (Number.isFinite(t)) return new Date(t);
  }
  return new Date();
}

// ---- former members ----

/** A pseudonymised person in one workspace: fm_<n>, shown as "Former member #n". */
const FORMER = /^fm_(\d+)$/;
export const formerMemberId = (n: number) => `fm_${n}`;

/** The name to show for a person id in a workspace's rows: "Former member #n" for a pseudonym, `name` when the
 *  account exists, else "Former member". */
export function personName(id: string, name: string | null | undefined): string {
  const m = FORMER.exec(id);
  if (m) return `Former member #${m[1]}`;
  return name ?? "Former member";
}

/** Columns that name a person in a workspace's rows (ws_id names the workspace). Pseudonymisation rewrites each. */
export const PERSON_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ["v2_invites", "created_by"],
  ["v2_goals", "owner_id"],
  ["v2_goal_versions", "created_by"],
  ["v2_audit", "actor_id"],
  ["v2_audit", "object_id"],
  ["v2_alignments", "requester_id"],
  ["v2_alignments", "revoked_by"],
  ["v2_alignment_revisions", "author_id"],
  ["v2_alignment_approvals", "user_id"],
  ["v2_sessions", "user_id"],
  ["v2_activity", "user_id"],
  ["v2_change_requests", "requester_id"],
  ["v2_change_requests", "approved_by"],
  ["v2_change_requests", "rejected_by"],
  ["v2_change_requests", "launch_by"],
  ["v2_change_request_revisions", "author_id"],
  ["v2_change_request_revisions", "acknowledged_by"],
  ["v2_change_request_evidence", "added_by"],
  ["v2_asks", "created_by"],
  ["v2_asks", "decided_by"],
  ["v2_ask_mentions", "added_by"],
  ["v2_value_reports", "person_id"],
  ["v2_expectations", "assignee_id"],
  ["v2_outcome_reports", "reported_by"],
  ["v2_measure_readings", "recorded_by"],
  ["v2_reading_credentials", "created_by"],
  ["v2_goal_list_reviews", "user_id"],
  ["v2_goal_list_snoozes", "user_id"],
  ["v2_requests", "sender_id"],
  ["v2_requests", "cancelled_by"],
  ["v2_goal_holds", "held_by"],
  ["v2_team_budgets", "updated_by"],
  ["v2_team_budget_history", "actor_id"],
  ["v2_budget_requests", "requester_id"],
  ["v2_budget_request_decisions", "actor_id"],
  ["v2_reallocations", "requester_id"],
  ["v2_reallocations", "launch_by"],
  ["v2_reallocations", "decided_by"],
  ["v2_reallocation_revisions", "author_id"],
  ["v2_reallocation_approvals", "user_id"],
];

/** The live relay's columns (migration 38) that name a person. pseudonymise() deletes the rows that are about the
 *  person and renames them where they only ended someone else's rule or request. */
const LIVE_RELAY_PERSON_COLUMNS = [
  ["v3_person_rules", "owner_id"], ["v3_person_rules", "peer_id"], ["v3_person_rules", "revoked_by"], ["v3_relay_accounts", "user_id"],
  ["v3_handoffs", "sender_id"], ["v3_handoffs", "recipient_id"], ["v3_handoffs", "decided_by"],
] as const;

/** Every workspace whose rows name this person (or hold their pending departure). */
export function workspacesNaming(db: Sql, userId: string): string[] {
  const parts = PERSON_COLUMNS.map(([t, c]) => `SELECT ws_id FROM ${t} WHERE ${c} = ?1 AND ws_id IS NOT NULL`);
  parts.push("SELECT id AS ws_id FROM v2_workspaces WHERE created_by = ?1");
  parts.push("SELECT ws_id FROM v2_former_members WHERE user_id = ?1");
  parts.push("SELECT ws_id FROM v2_alignment_revisions WHERE instr(approvers_json, ?1) > 0");
  parts.push("SELECT ws_id FROM v2_directives WHERE goal_json IS NOT NULL AND json_extract(goal_json, '$.owner.id') = ?1");
  parts.push("SELECT ws_id FROM v2_directives WHERE hold_json IS NOT NULL AND json_extract(hold_json, '$.by') = ?1");
  parts.push("SELECT ws_id FROM v2_invites WHERE accepted_by = ?1");
  if (tableExists(db, "v3_handoffs")) for (const [t, c] of LIVE_RELAY_PERSON_COLUMNS) parts.push(`SELECT ws_id FROM ${t} WHERE ${c} = ?1`);
  if (tableExists(db, "v2_agent_questions")) {
    parts.push("SELECT ws_id FROM v2_agent_questions WHERE asker_id = ?1 OR answered_by = ?1");
    parts.push("SELECT ws_id FROM v2_directives WHERE kind = 'answer' AND json_extract(answer_json, '$.by') = ?1");
  }
  if (tableExists(db, "v3_handoff_invites")) parts.push("SELECT ws_id FROM v3_handoff_invites WHERE sender_id = ?1");
  return db.all<{ ws_id: string }>(parts.join(" UNION "), userId).map((r) => r.ws_id);
}

/** Note that a person left or was removed (call inside the removal's tx): 30 days later they become a former member
 *  in this workspace's rows. Leaving again before then keeps the first date. */
export function noteDeparture(db: Sql, wsId: string, userId: string, at: string) {
  db.run("INSERT OR IGNORE INTO v2_former_members (ws_id, user_id, removed_at) VALUES (?, ?, ?)", wsId, userId, at);
}

/** A person joined again before being pseudonymised: their pending departure is dropped. */
export function cancelDeparture(db: Sql, wsId: string, userId: string) {
  db.run("DELETE FROM v2_former_members WHERE ws_id = ? AND user_id = ? AND n IS NULL", wsId, userId);
}

/** Replace a person's identity in one workspace's rows with "Former member #n" (n stable in that workspace), clear
 *  their sessions' device, drop their email from the workspace (invites to or accepted by them), and clear their
 *  actor (the keyed hash of their id, under `secret`, ALIGN_SECRET) from that workspace's product events. Call inside
 *  a tx, after the person's membership is gone. Returns the pseudonym. */
export function pseudonymise(db: Sql, wsId: string, userId: string, at: string, secret: string): string {
  const n = (db.get<{ n: number | null }>("SELECT MAX(n) AS n FROM v2_former_members WHERE ws_id = ?", wsId)?.n ?? 0) + 1;
  const pending = db.get<{ id: number; removed_at: string }>("SELECT rowid AS id, removed_at FROM v2_former_members WHERE ws_id = ? AND user_id = ?", wsId, userId);
  if (pending) db.run("UPDATE v2_former_members SET user_id = NULL, n = ?, pseudonymised_at = ? WHERE rowid = ?", n, at, pending.id);
  else db.run("INSERT INTO v2_former_members (ws_id, user_id, n, removed_at, pseudonymised_at) VALUES (?, NULL, ?, ?, ?)", wsId, n, at, at);
  const pid = formerMemberId(n);
  const email = db.get<{ email: string }>("SELECT lower(email) AS email FROM ba_user WHERE id = ?", userId)?.email ?? null;
  db.run("DELETE FROM v2_invites WHERE ws_id = ? AND (accepted_by = ? OR (? IS NOT NULL AND lower(email) = ?))", wsId, userId, email, email);
  db.run("UPDATE v2_sessions SET device_id = NULL WHERE ws_id = ? AND user_id = ?", wsId, userId);
  db.run("UPDATE v2_events SET actor = NULL WHERE ws_id = ? AND actor = ?", wsId, eventActor(secret, userId));
  db.run("UPDATE v2_budget_requests SET source_device_id = NULL, source_device_name = CASE WHEN filed_from = 'terminal' THEN 'Former member device' ELSE NULL END WHERE ws_id = ? AND requester_id = ?", wsId, userId);
  for (const [t, c] of PERSON_COLUMNS) db.run(`UPDATE ${t} SET ${c} = ? WHERE ws_id = ? AND ${c} = ?`, pid, wsId, userId);
  db.run("UPDATE v2_workspaces SET created_by = ? WHERE id = ? AND created_by = ?", pid, wsId, userId);
  // Approval requirements (sets, approved_by, "sessions:<user id>") hold ids inside JSON; ids are 24 random
  // characters, so a plain replacement touches nothing else.
  db.run("UPDATE v2_alignment_revisions SET approvers_json = replace(approvers_json, ?, ?) WHERE ws_id = ? AND instr(approvers_json, ?) > 0", userId, pid, wsId, userId);
  // A directive's goal snapshot names the goal's owner.
  db.run(
    "UPDATE v2_directives SET goal_json = json_set(goal_json, '$.owner', json_object('id', ?, 'name', ?)) WHERE ws_id = ? AND goal_json IS NOT NULL AND json_extract(goal_json, '$.owner.id') = ?",
    pid,
    personName(pid, null),
    wsId,
    userId,
  );
  // A hold or release directive names who held or released the goal.
  db.run("UPDATE v2_directives SET hold_json = json_set(hold_json, '$.by', ?) WHERE ws_id = ? AND hold_json IS NOT NULL AND json_extract(hold_json, '$.by') = ?", pid, wsId, userId);
  // An agent's question names who asked and who answered; its answer directive names who answered.
  if (tableExists(db, "v2_agent_questions")) {
    db.run("UPDATE v2_agent_questions SET asker_id = ?, device_id = NULL WHERE ws_id = ? AND asker_id = ?", pid, wsId, userId);
    db.run("UPDATE v2_agent_questions SET answered_by = ? WHERE ws_id = ? AND answered_by = ?", pid, wsId, userId);
    db.run("UPDATE v2_directives SET answer_json = json_set(answer_json, '$.by', ?) WHERE ws_id = ? AND kind = 'answer' AND json_extract(answer_json, '$.by') = ?", pid, wsId, userId);
  }
  // The live relay (migration 38). Leaving ended everything of theirs there (closeLiveHandoffsFor), so their ended
  // rules, their settings and their finished requests go now: the database keeps a request's people fixed, so it
  // cannot be renamed, and it would otherwise stay until 30 days after its deadline, at most 3 days from now. Where
  // they only ended someone else's rule or request, they are renamed.
  if (tableExists(db, "v3_handoffs")) {
    db.run(`DELETE FROM v3_handoffs WHERE ws_id = ? AND (sender_id = ? OR recipient_id = ?)
      AND state NOT IN ('pending_consent','accepted','deliverable')`, wsId, userId, userId);
    db.run("DELETE FROM v3_person_rules WHERE ws_id = ? AND (owner_id = ? OR peer_id = ?) AND revoked_at IS NOT NULL", wsId, userId, userId);
    db.run("DELETE FROM v3_relay_accounts WHERE ws_id = ? AND user_id = ?", wsId, userId);
    db.run("UPDATE v3_person_rules SET revoked_by = ? WHERE ws_id = ? AND revoked_by = ?", pid, wsId, userId);
    db.run("UPDATE v3_handoffs SET decided_by = ? WHERE ws_id = ? AND decided_by = ?", pid, wsId, userId);
  }
  if (tableExists(db, "v3_handoff_invites")) {
    // v3_handoff_invites.sender_id has a foreign key to ba_user(id) and stores sender_device_id, so remove the
    // departed member's handoff-invite records (and any still-unaccepted paired invite rows) rather than keeping them.
    db.run(
      "DELETE FROM v2_invites WHERE ws_id = ? AND accepted_at IS NULL AND id IN (SELECT invite_id FROM v3_handoff_invites WHERE ws_id = ? AND sender_id = ?)",
      wsId,
      wsId,
      userId,
    );
    db.run("DELETE FROM v3_handoff_invites WHERE ws_id = ? AND sender_id = ?", wsId, userId);
  }
  return pid;
}

// ---- roll-up and trims (purging a workspace is purgeWorkspace in lib/v2/core.mts) ----

/** Directives left with no recipient (their sessions were deleted or rolled up). */
export const deleteOrphanDirectives = (db: Sql) => db.run("DELETE FROM v2_directives WHERE NOT EXISTS (SELECT 1 FROM v2_directive_targets t WHERE t.directive_id = v2_directives.id)");

const ROLLUP_SUMS = ["requests", "input", "output", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_unsplit", "est_list_usd_micros", "unpriced_requests"] as const;

const SUMMED = ["input", "output", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_unsplit", "est_list_usd_micros"] as const;
/** A roll-up keeps at most the largest whole number JavaScript holds. Only rows from before uploads had a limit
 *  (MAX_ROW_TOKENS in lib/v2/sessions.ts) can add up to more, and without this SUM's overflow would stop the whole job. */
const MAX_KEPT = Number.MAX_SAFE_INTEGER;
const kept = (column: (typeof SUMMED)[number]) => `MIN(TOTAL(u.${column}), ${MAX_KEPT})`;

/** Add one session's usage to the roll-ups, then delete the session (its epochs, usage, deliveries and receipts
 *  cascade). Returns the number of usage rows rolled up. */
function rollUpSession(db: Sql, wsId: string, key: string): number {
  const rows = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_usage WHERE ws_id = ? AND session_key = ?", wsId, key)?.n ?? 0;
  db.run(
    `INSERT INTO v2_spend_rollups (ws_id, goal_id, day, model, basis, ${ROLLUP_SUMS.join(", ")})
     SELECT u.ws_id, COALESCE(e.goal_id, ''), substr(u.ts, 1, 10), u.model, u.basis,
            COUNT(*), ${SUMMED.map(kept).join(", ")}, SUM(CASE WHEN u.est_list_usd_micros IS NULL THEN 1 ELSE 0 END)
     FROM v2_usage u JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     WHERE u.ws_id = ? AND u.session_key = ?
     GROUP BY 1, 2, 3, 4, 5
     ON CONFLICT (ws_id, goal_id, day, model, basis) DO UPDATE SET ${ROLLUP_SUMS.map((k) => `${k} = MIN(${k} + excluded.${k}, ${MAX_KEPT})`).join(", ")}`,
    wsId,
    key,
  );
  db.run(
    `INSERT INTO v2_team_no_goal_rollups (ws_id, pod_id, day, basis, ${ROLLUP_SUMS.join(", ")})
     SELECT u.ws_id, e.spend_team_id, substr(u.ts, 1, 10), u.basis,
            COUNT(*), ${SUMMED.map(kept).join(", ")}, SUM(CASE WHEN u.est_list_usd_micros IS NULL THEN 1 ELSE 0 END)
     FROM v2_usage u JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     WHERE u.ws_id = ? AND u.session_key = ? AND e.goal_id IS NULL AND e.spend_team_id IS NOT NULL GROUP BY 1, 2, 3, 4
     ON CONFLICT (ws_id, pod_id, day, basis) DO UPDATE SET ${ROLLUP_SUMS.map((k) => `${k} = MIN(${k} + excluded.${k}, ${MAX_KEPT})`).join(", ")}`, wsId, key,
  );
  // Count only usage with a recorded home team as attributed, then touch only matching rows.
  const coverage = db.all<{ day: string; model: string; basis: string; requests: number; unpriced: number }>(
    `SELECT substr(u.ts, 1, 10) AS day, u.model, u.basis, COUNT(*) AS requests,
       SUM(u.est_list_usd_micros IS NULL) AS unpriced
     FROM v2_usage u JOIN v2_epochs e ON e.ws_id = u.ws_id AND e.session_key = u.session_key AND e.epoch_id = u.epoch_id
     WHERE u.ws_id = ? AND u.session_key = ? AND e.goal_id IS NULL AND e.spend_team_id IS NOT NULL GROUP BY 1, 2, 3`, wsId, key,
  );
  for (const c of coverage) db.run(
    `UPDATE v2_spend_rollups SET team_attributed_requests = team_attributed_requests + ?,
       team_attributed_unpriced_requests = team_attributed_unpriced_requests + ?
     WHERE ws_id = ? AND goal_id = '' AND day = ? AND model = ? AND basis = ?`,
    c.requests, c.unpriced, wsId, c.day, c.model, c.basis,
  );
  db.run("DELETE FROM v2_sessions WHERE ws_id = ? AND session_key = ?", wsId, key);
  return rows;
}

/** Delete one question and every trace of its id: the directives that carried its answer (their targets and receipts
 *  cascade) and the link on the request that answered it. */
function deleteQuestion(db: Sql, wsId: string, id: string): number {
  db.run("DELETE FROM v2_directives WHERE ws_id = ? AND kind = 'answer' AND json_extract(answer_json, '$.question_id') = ?", wsId, id);
  db.run("UPDATE v2_directives SET request_json = json_remove(request_json, '$.in_answer_to') WHERE ws_id = ? AND kind = 'request' AND json_extract(request_json, '$.in_answer_to') = ?", wsId, id);
  return db.run("DELETE FROM v2_agent_questions WHERE ws_id = ? AND id = ?", wsId, id);
}

const tableExists = (db: Sql, name: string) => !!db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name);

export interface RetentionCounts {
  workspaces_purged: number;
  sessions_rolled_up: number;
  usage_rows_rolled_up: number;
  former_members_pseudonymised: number;
  audit_rows_deleted: number;
  codes_deleted: number;
  sign_in_sessions_deleted: number;
  activity_deleted: number;
  stored_names_cleared: number;
  analysis_findings_deleted: number;
  session_excerpts_deleted: number;
  invites_deleted: number;
  access_requests_deleted: number;
  events_deleted: number;
  asks_deleted: number;
  value_reports_deleted: number;
  requests_deleted: number;
  agent_questions_deleted: number;
  deleted_session_markers_deleted: number;
  handoffs_expired: number;
  handoffs_deleted: number;
}

interface StepOptions {
  env: NodeJS.ProcessEnv;
  /** ALIGN_SECRET: the key of the product events' actor hash (lib/v2/core.mts eventActor). */
  secret: string;
  /** Whether this server releases file names and labels (lib/v2/transfer-release.ts). Stored ones go only when it says no. */
  namesReleased?: boolean;
}

/** A step returns true when a bounded batch came back full: runRetention runs it again, each time in its own
 *  transaction, until it does not. */
const STEPS: ((db: Sql, now: Date, c: RetentionCounts, o: StepOptions) => boolean | void)[] = [
  // 13. Names from before the release switch. No release covers a session title, so none is kept on any schema
  //     (migration 44 clears them too, but hosted stops below it). File names, branches and labels go when the server
  //     releases none: their activity stays as hashes.
  (db, _now, c, { namesReleased }) => {
    c.stored_names_cleared += db.run("UPDATE v2_sessions SET title = NULL WHERE title IS NOT NULL");
    if (namesReleased === false) c.stored_names_cleared += db.run("UPDATE v2_activity SET path = NULL, text = NULL WHERE path IS NOT NULL OR text IS NOT NULL");
  },
  // 1. Deleted workspaces past the restore window.
  (db, now, c) => {
    for (const w of db.all<{ id: string }>("SELECT id FROM v2_workspaces WHERE deleted_at IS NOT NULL AND deleted_at <= ?", daysBefore(now, RESTORE_DAYS))) {
      purgeWorkspace(db, w.id);
      c.workspaces_purged++;
    }
  },
  // 10. Requests keep 13 months after they were sent; their targets and the directives that carried them (the request
  //     and its cancellation) go with them. Run before the roll-up, which would otherwise take a request with the last
  //     directive that reached a session.
  (db, now, c) => {
    const old = db.all<{ id: string }>("SELECT id FROM v2_requests WHERE created_at < ?", monthsBefore(now, REQUEST_MONTHS));
    for (const r of old) {
      c.requests_deleted += db.run("DELETE FROM v2_requests WHERE id = ?", r.id);
      db.run("DELETE FROM v2_directives WHERE kind = 'request' AND json_extract(request_json, '$.request_id') = ?", r.id);
    }
  },
  // 2. Sessions whose end (stop, else last activity: the row, its last upload or epoch) is 13 months old.
  (db, now, c) => {
    const old = db.all<{ ws_id: string; session_key: string }>(
      `SELECT s.ws_id, s.session_key FROM v2_sessions s
       WHERE COALESCE(s.stopped_at, max(s.updated_at,
               COALESCE((SELECT MAX(u.received_at) FROM v2_usage u WHERE u.ws_id = s.ws_id AND u.session_key = s.session_key), ''),
               COALESCE((SELECT MAX(e.created_at) FROM v2_epochs e WHERE e.ws_id = s.ws_id AND e.session_key = s.session_key), ''))) < ?`,
      monthsBefore(now, SESSION_MONTHS),
    );
    for (const s of old) {
      c.usage_rows_rolled_up += rollUpSession(db, s.ws_id, s.session_key);
      c.sessions_rolled_up++;
    }
    if (old.length) deleteOrphanDirectives(db);
  },
  // 3. People who left or were removed 30 days ago (unless they are members again).
  (db, now, c, o) => {
    const at = now.toISOString();
    for (const f of db.all<{ ws_id: string; user_id: string }>(
      "SELECT ws_id, user_id FROM v2_former_members WHERE user_id IS NOT NULL AND n IS NULL AND removed_at <= ? ORDER BY removed_at, rowid",
      daysBefore(now, FORMER_MEMBER_DAYS),
    )) {
      if (db.get("SELECT 1 AS x FROM v2_members WHERE ws_id = ? AND user_id = ?", f.ws_id, f.user_id)) cancelDeparture(db, f.ws_id, f.user_id);
      else {
        pseudonymise(db, f.ws_id, f.user_id, at, o.secret);
        c.former_members_pseudonymised++;
      }
    }
  },
  // 4. The audit log keeps 1 year.
  (db, now, c) => {
    c.audit_rows_deleted += db.run("DELETE FROM v2_audit WHERE at < ?", monthsBefore(now, AUDIT_MONTHS));
  },
  // 5. Expired codes, sign-in sessions (expired, or past the absolute cap) and activity signals; invites 7 days after
  //    they expire.
  (db, now, c, { env }) => {
    const at = now.toISOString();
    if (tableExists(db, "ba_verification")) c.codes_deleted += db.run("DELETE FROM ba_verification WHERE expiresAt < ?", at);
    if (tableExists(db, "ba_session")) c.sign_in_sessions_deleted += db.run("DELETE FROM ba_session WHERE expiresAt < ? OR createdAt < ?", at, daysBefore(now, sessionMaxDays(env)));
    if (tableExists(db, "v2_analysis_findings")) {
      c.analysis_findings_deleted += deleteExpiredFindings(db, now);
    }
    if (tableExists(db, "v2_session_excerpts")) c.session_excerpts_deleted += deleteExpiredExcerpts(db, at);
    // Transfer grants: single use, 60 seconds. The row is kept an hour so a retried send gets its first answer.
    if (tableExists(db, "v2_transfer_grants")) db.run("DELETE FROM v2_transfer_grants WHERE expires_ms < ?", now.getTime() - 60 * 60_000);
    c.activity_deleted += db.run("DELETE FROM v2_activity WHERE expires_at < ?", at);
    c.invites_deleted += db.run("DELETE FROM v2_invites WHERE accepted_at IS NULL AND expires_at < ?", daysBefore(now, INVITE_GRACE_DAYS));
  },
  // 6. Access requests: 13 months after the decision, or after the request while it is still pending.
  (db, now, c) => {
    const before = monthsBefore(now, ACCESS_REQUEST_MONTHS);
    c.access_requests_deleted += db.run(
      "DELETE FROM v2_access_requests WHERE (status = 'pending' AND created_at < ?) OR (status <> 'pending' AND COALESCE(decided_at, created_at) < ?)",
      before,
      before,
    );
  },
  // 7. Product events keep 13 months.
  (db, now, c) => {
    c.events_deleted += db.run("DELETE FROM v2_events WHERE at < ?", monthsBefore(now, EVENT_MONTHS));
  },
  // 8. Closed asks keep 13 months after their last change (state change or mention); their mentions go with them.
  (db, now, c) => {
    const before = monthsBefore(now, CLOSED_ASK_MONTHS);
    const closed = "state IN ('done','declined','withdrawn') AND updated_at < ?";
    db.run(`DELETE FROM v2_ask_mentions WHERE ask_id IN (SELECT id FROM v2_asks WHERE ${closed})`, before);
    c.asks_deleted += db.run(`DELETE FROM v2_asks WHERE ${closed}`, before);
  },
  // 9. Value reports keep 13 months after their last change.
  (db, now, c) => {
    c.value_reports_deleted += db.run("DELETE FROM v2_value_reports WHERE updated_at < ?", monthsBefore(now, VALUE_REPORT_MONTHS));
  },
  // 10. The markers deleted sessions leave (lib/v2/sessions.ts deleteSession) keep 13 months.
  (db, now, c) => {
    if (tableExists(db, "v2_deleted_sessions")) c.deleted_session_markers_deleted += db.run("DELETE FROM v2_deleted_sessions WHERE deleted_at < ?", monthsBefore(now, DELETED_SESSION_MONTHS));
  },
  // 11. Requests between people (the live relay): past its deadline a request expires and its bytes are deleted;
  //     the record of a finished request keeps 30 days. Runs whether or not the relay is switched on, in batches
  //     until none is left.
  (db, now, c) => {
    if (!tableExists(db, "v3_handoffs")) return;
    const at = now.getTime();
    const expired = expireLiveHandoffs(db, at), deleted = deleteOldLiveRelayRows(db, at);
    c.handoffs_expired += expired;
    c.handoffs_deleted += deleted;
    const sweepCap = RELAY_RETENTION_BATCH * RELAY_RETENTION_MAX_BATCHES;
    return expired >= sweepCap || deleted >= sweepCap;
  },
  // 12. Agents' questions: record the ones whose time is up, then delete the ones closed 30 days ago.
  (db, now, c) => {
    if (!tableExists(db, "v2_agent_questions")) return;
    db.run("UPDATE v2_agent_questions SET state = 'expired', closed_reason = 'timed_out', closed_at = expires_at WHERE state IN ('open','deferred') AND expires_at <= ?", now.toISOString());
    for (const q of db.all<{ ws_id: string; id: string }>("SELECT ws_id, id FROM v2_agent_questions WHERE closed_at <= ?", daysBefore(now, CLOSED_QUESTION_DAYS)))
      c.agent_questions_deleted += deleteQuestion(db, q.ws_id, q.id);
  },
];

const ROLLBACK = Symbol("dry run");

/** A transaction runner: lib/v2/db.ts's tx() in the app, a BEGIN IMMEDIATE wrapper in the operator script. */
export type Tx = <T>(fn: () => T) => T | Promise<T>;

/** Apply the schedule as of `now`. Each step is one transaction; a dry run does every step in one transaction and
 *  rolls it back, so its counts are exactly what a real run would do. A bounded step that fills its batch runs again
 *  until it does not, each run in its own transaction (in the dry run's one transaction). `env` gives
 *  ALIGN_SESSION_MAX_DAYS, read as the server reads it; `secret` is ALIGN_SECRET, which keys the product events'
 *  actor hash (cleared for a person who becomes a former member). */
export async function runRetention(
  db: Sql,
  tx: Tx,
  now: Date,
  { dryRun = false, env = process.env, secret, namesReleased }: { dryRun?: boolean; env?: NodeJS.ProcessEnv; secret: string; namesReleased?: boolean },
): Promise<RetentionCounts> {
  const c: RetentionCounts = {
    workspaces_purged: 0,
    sessions_rolled_up: 0,
    usage_rows_rolled_up: 0,
    former_members_pseudonymised: 0,
    audit_rows_deleted: 0,
    codes_deleted: 0,
    sign_in_sessions_deleted: 0,
    activity_deleted: 0,
    stored_names_cleared: 0,
    analysis_findings_deleted: 0,
    session_excerpts_deleted: 0,
    invites_deleted: 0,
    access_requests_deleted: 0,
    events_deleted: 0,
    asks_deleted: 0,
    value_reports_deleted: 0,
    requests_deleted: 0,
    agent_questions_deleted: 0,
    deleted_session_markers_deleted: 0,
    handoffs_expired: 0,
    handoffs_deleted: 0,
  };
  if (dryRun) {
    try {
      await tx(() => {
        for (const s of STEPS) while (s(db, now, c, { env, secret, namesReleased }) === true);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    return c;
  }
  const removed = () => Object.values(c).reduce((sum, n) => sum + n, 0);
  for (const s of STEPS) while ((await tx(() => {
    const before = removed();
    const more = s(db, now, c, { env, secret, namesReleased });
    if (removed() !== before) markStorageCleanup(db);
    return more;
  })) === true);
  return c;
}

/** One line for the log: counts only, never a name, email or id. */
export function describeCounts(c: RetentionCounts): string {
  return Object.entries(c)
    .map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`)
    .join(", ");
}
