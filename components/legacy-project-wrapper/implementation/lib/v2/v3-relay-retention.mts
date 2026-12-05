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
export const RELAY_RETENTION_MAX_BATCHES = 16;

/**
 * Caller holds a write transaction. Mark the WAL cleanup table so after commit, `flushExcerptStorage` truncates
 * WAL frames that may still carry nulled relay payloads. No-op on older schemas without that table.
 */
export function markRelayPayloadCleanup(db: Sql) {
  if (!db.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='v2_excerpt_storage_cleanup'")) return;
  db.run(`INSERT INTO v2_excerpt_storage_cleanup(id, generation) VALUES (1, randomblob(16))
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation`);
}

/**
 * Caller holds a write transaction. A request past its deadline becomes `expired`, its grant is voided, and its bytes
 * are deleted with it. Loops in bounded batches up to RELAY_RETENTION_MAX_BATCHES per sweep until drained.
 * `participant` limits the pass to one person's requests (a poll does that for its own).
 */
export function expireLiveHandoffs(db: Sql, now: number, participant?: string) {
  const who = participant ? "AND (sender_id=? OR recipient_id=?)" : "";
  let expired = 0;
  let clearedPayload = false;
  for (let batch = 0; batch < RELAY_RETENTION_MAX_BATCHES; batch++) {
    const due = db.all<{ id: string; state: string }>(`SELECT id, state FROM v3_handoffs WHERE state IN ('pending_consent','accepted','deliverable')
      AND expires_at<=? ${who} ORDER BY expires_at,id LIMIT ?`, now, ...(participant ? [participant, participant] : []), RELAY_RETENTION_BATCH);
    if (due.length === 0) break;
    for (const { id, state } of due) {
      db.run("UPDATE v3_delivery_grants SET voided_at=? WHERE handoff_id=? AND voided_at IS NULL", now, id);
      db.run("UPDATE v3_relay_seq SET n=n+1 WHERE id=1");
      const changed = db.run(`UPDATE v3_handoffs SET state='expired', payload=NULL, seq=(SELECT n FROM v3_relay_seq WHERE id=1)
        WHERE id=? AND state IN ('pending_consent','accepted','deliverable')`, id);
      if (changed > 0) {
        expired += changed;
        if (state === "deliverable") clearedPayload = true;
      }
    }
    if (due.length < RELAY_RETENTION_BATCH) break;
  }
  if (clearedPayload) markRelayPayloadCleanup(db);
  return expired;
}

/** Caller holds a write transaction. The record of a finished request keeps 30 days past its deadline; a revoked rule
 *  without referencing handoffs, 30 days; a used approval, 7 days; an approval-key request, 1 day. Grants go with
 *  their requests. Loops in bounded batches until drained (up to RELAY_RETENTION_MAX_BATCHES per table). */
export function deleteOldLiveRelayRows(db: Sql, now: number) {
  let handoffs = 0;
  for (let batch = 0; batch < RELAY_RETENTION_MAX_BATCHES; batch++) {
    const deleted = db.run(`DELETE FROM v3_handoffs WHERE id IN (
      SELECT id FROM v3_handoffs WHERE expires_at<=? AND state NOT IN ('pending_consent','accepted','deliverable')
      ORDER BY expires_at,id LIMIT ?)`, now - HANDOFF_RECORD_MS, RELAY_RETENTION_BATCH);
    handoffs += deleted;
    if (deleted < RELAY_RETENTION_BATCH) break;
  }
  for (let batch = 0; batch < RELAY_RETENTION_MAX_BATCHES; batch++) {
    const deleted = db.run(`DELETE FROM v3_person_rules WHERE id IN (
      SELECT r.id FROM v3_person_rules r
      WHERE r.revoked_at IS NOT NULL AND r.revoked_at<=?
        AND NOT EXISTS (SELECT 1 FROM v3_handoffs h WHERE h.sender_rule_id = r.id OR h.recipient_rule_id = r.id)
      ORDER BY r.revoked_at,r.id LIMIT ?)`, now - HANDOFF_RECORD_MS, RELAY_RETENTION_BATCH);
    if (deleted < RELAY_RETENTION_BATCH) break;
  }
  for (let batch = 0; batch < RELAY_RETENTION_MAX_BATCHES; batch++) {
    const deleted = db.run(`DELETE FROM v3_relay_decisions WHERE rowid IN (
      SELECT rowid FROM v3_relay_decisions WHERE used_at<=? ORDER BY used_at,rowid LIMIT ?)`,
      now - DECISION_RECORD_MS, RELAY_RETENTION_BATCH);
    if (deleted < RELAY_RETENTION_BATCH) break;
  }
  for (let batch = 0; batch < RELAY_RETENTION_MAX_BATCHES; batch++) {
    const deleted = db.run(`DELETE FROM v3_approval_key_requests WHERE id IN (
      SELECT id FROM v3_approval_key_requests WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?)`,
      now - KEY_REQUEST_RECORD_MS, RELAY_RETENTION_BATCH);
    if (deleted < RELAY_RETENTION_BATCH) break;
  }
  return handoffs;
}
