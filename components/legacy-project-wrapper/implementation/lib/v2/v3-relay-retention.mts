import type { Sql } from "./core.mts";

export const RELAY_RETENTION_BATCH = 128;
const staleSessionMs = 24 * 60 * 60_000;

/** Caller holds a write transaction. Delete leaves first so a schema-37 cascade cannot delete a live round
 * or turn a bounded batch into an unbounded delete. Grants cascade one-for-one with the expired requests. */
export function deleteExpiredRelayRequests(db: Sql, now: number, filter?: { workspace: string; sender: string }) {
  const where = filter ? "AND r.ws_id=? AND r.sender_id=?" : "";
  let deleted = 0;
  // New rounds share their root's expiry. Legacy rounds may extend it; never delete a live descendant.
  while (deleted < RELAY_RETENTION_BATCH) {
    const count = db.run(`DELETE FROM v3_relay_requests WHERE id IN (
      SELECT r.id FROM v3_relay_requests r WHERE r.expires_at<=? ${where}
        AND r.id NOT IN (SELECT parent_request_id FROM v3_relay_requests WHERE parent_request_id IS NOT NULL)
      ORDER BY r.expires_at,r.id LIMIT ?)`, now, ...(filter ? [filter.workspace, filter.sender] : []), RELAY_RETENTION_BATCH-deleted);
    if (count === 0) break;
    deleted += count;
  }
  return deleted;
}

export function deleteExpiredRelayRules(db: Sql, now: number) {
  // A receipt may still depend on provenance after the rule no longer authorizes delivery.
  return db.run(`DELETE FROM v3_standing_rules WHERE id IN (
    SELECT id FROM v3_standing_rules WHERE (expires_at<=? OR revoked_at IS NOT NULL)
      AND id NOT IN (SELECT rule_id FROM v3_transfer_grants WHERE rule_id IS NOT NULL)
    ORDER BY expires_at,id LIMIT ?)`, now, RELAY_RETENTION_BATCH);
}

export function deleteStaleRelaySessions(db: Sql, now: number) {
  return db.run(`DELETE FROM v3_relay_sessions WHERE id IN (
    SELECT id FROM v3_relay_sessions WHERE last_seen_at<=?
      AND id NOT IN (SELECT target_session_id FROM v3_relay_requests)
    ORDER BY last_seen_at,id LIMIT ?)`, now-staleSessionMs, RELAY_RETENTION_BATCH);
}

// ---- the live relay (migration 38) ----

/** A request can wait for at most this long, so no unclaimed bytes outlive it. */
export const HANDOFF_MAX_MS = 72 * 60 * 60_000;
const HANDOFF_RECORD_MS = 30 * 24 * 60 * 60_000;
const DECISION_RECORD_MS = 7 * 24 * 60 * 60_000;
const KEY_REQUEST_RECORD_MS = 24 * 60 * 60_000;

/**
 * Caller holds a write transaction. A request past its deadline becomes `expired` and its bytes are deleted with it.
 * Bounded: one batch per call. `participant` limits the pass to one person's requests (a poll does that for its own).
 */
export function expireLiveHandoffs(db: Sql, now: number, participant?: string) {
  const who = participant ? "AND (sender_id=? OR recipient_id=?)" : "";
  const due = db.all<{ id: string }>(`SELECT id FROM v3_handoffs WHERE state IN ('pending_consent','accepted','deliverable')
    AND expires_at<=? ${who} ORDER BY expires_at,id LIMIT ?`, now, ...(participant ? [participant, participant] : []), RELAY_RETENTION_BATCH);
  for (const { id } of due) {
    db.run("UPDATE v3_relay_seq SET n=n+1 WHERE id=1");
    db.run(`UPDATE v3_handoffs SET state='expired', payload=NULL, seq=(SELECT n FROM v3_relay_seq WHERE id=1)
      WHERE id=? AND state IN ('pending_consent','accepted','deliverable')`, id);
  }
  return due.length;
}

/** Caller holds a write transaction. The record of a finished request keeps 30 days past its deadline; a used
 *  approval, 7 days; an approval-key request, 1 day. Grants go with their requests. */
export function deleteOldLiveRelayRows(db: Sql, now: number) {
  const handoffs = db.run(`DELETE FROM v3_handoffs WHERE id IN (
    SELECT id FROM v3_handoffs WHERE expires_at<=? AND state NOT IN ('pending_consent','accepted','deliverable')
    ORDER BY expires_at,id LIMIT ?)`, now - HANDOFF_RECORD_MS, RELAY_RETENTION_BATCH);
  db.run("DELETE FROM v3_relay_decisions WHERE used_at<=?", now - DECISION_RECORD_MS);
  db.run("DELETE FROM v3_approval_key_requests WHERE expires_at<=?", now - KEY_REQUEST_RECORD_MS);
  return handoffs;
}
