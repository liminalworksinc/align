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
