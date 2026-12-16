import type { Sql } from "./core.mts";

export const RELAY_RETENTION_BATCH = 128;

// ---- the live relay (migration 38) ----

const liveOpen = "'pending_consent','accepted','deliverable'";
const hasLiveRelay = (db: Sql) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('v3_handoffs','v3_delivery_grants','v3_relay_seq','v3_person_rules','v3_relay_accounts')`)?.n === 5;

/** Ends one open request: its grant is void, its bytes are deleted, and both sides hear of it at their next poll. */
function endHandoff(db: Sql, id: string, state: "denied" | "withdrawn", actor: string | null, now: number): number {
  db.run("UPDATE v3_delivery_grants SET voided_at=? WHERE handoff_id=? AND voided_at IS NULL", now, id);
  db.run("UPDATE v3_relay_seq SET n=n+1 WHERE id=1");
  return db.run(`UPDATE v3_handoffs SET state=?, payload=NULL, decided_at=?, decided_by=?, seq=(SELECT n FROM v3_relay_seq WHERE id=1)
    WHERE id=? AND state IN (${liveOpen})`, state, now, actor, id);
}

/**
 * Called inside the transaction that makes someone a Viewer or removes them from a workspace, whether or not the live
 * relay is switched on: nothing of theirs stays in flight there, no bytes wait for them, and no standing rule names
 * them. Older databases have no live relay tables and need nothing.
 */
export function closeLiveHandoffsFor(db: Sql, workspace: string, participant: string, actor: string, now: number) {
  if (!hasLiveRelay(db)) return;
  const open = db.all<{ id: string; sender_id: string; state: string }>(`SELECT id, sender_id, state FROM v3_handoffs
    WHERE ws_id=? AND (sender_id=? OR recipient_id=?) AND state IN (${liveOpen}) ORDER BY seq`, workspace, participant, participant);
  let clearedPayload = false;
  for (const h of open) {
    if (endHandoff(db, h.id, h.sender_id === participant ? "withdrawn" : "denied", actor, now) > 0 && h.state === "deliverable") {
      clearedPayload = true;
    }
  }
  if (clearedPayload) markRelayPayloadCleanup(db);
  db.run(`UPDATE v3_person_rules SET revoked_at=?, revoked_by=? WHERE ws_id=? AND (owner_id=? OR peer_id=?) AND revoked_at IS NULL`,
    now, actor, workspace, participant, participant);
  db.run("UPDATE v3_relay_accounts SET opted_in=0, revision=revision+1, updated_at=? WHERE ws_id=? AND user_id=?", now, workspace, participant);
  if (db.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='v3_handoff_invites'")) {
    const pendingInvites = db.all<{ id: string; invite_id: string }>(
      `SELECT hi.id, hi.invite_id FROM v3_handoff_invites hi
       JOIN v2_invites i ON i.id = hi.invite_id
       WHERE hi.ws_id=? AND hi.sender_id=? AND i.accepted_at IS NULL`,
      workspace,
      participant,
    );
    for (const inv of pendingInvites) {
      db.run("DELETE FROM v3_handoff_invites WHERE id=?", inv.id);
      db.run("DELETE FROM v2_invites WHERE id=? AND accepted_at IS NULL", inv.invite_id);
    }
  }
}

/**
 * Called inside the transaction that deletes a workspace (soft: its owners can restore it). The same as removing
 * everyone: every request in flight there ends and its bytes are deleted, every standing rule ends, and everyone's
 * requests are turned off. A restore revives none of it. `actor` is null for the operator.
 */
export function closeLiveWorkspace(db: Sql, workspace: string, actor: string | null, now: number) {
  if (!hasLiveRelay(db)) return;
  const open = db.all<{ id: string; state: string }>(`SELECT id, state FROM v3_handoffs WHERE ws_id=? AND state IN (${liveOpen}) ORDER BY seq`, workspace);
  let clearedPayload = false;
  for (const h of open) {
    if (endHandoff(db, h.id, "withdrawn", actor, now) > 0 && h.state === "deliverable") clearedPayload = true;
  }
  if (clearedPayload) markRelayPayloadCleanup(db);
  db.run("UPDATE v3_person_rules SET revoked_at=?, revoked_by=? WHERE ws_id=? AND revoked_at IS NULL", now, actor, workspace);
  db.run("UPDATE v3_relay_accounts SET opted_in=0, revision=revision+1, updated_at=? WHERE ws_id=?", now, workspace);
  if (db.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='v3_handoff_invites'")) {
    const pendingInvites = db.all<{ id: string; invite_id: string }>(
      `SELECT hi.id, hi.invite_id FROM v3_handoff_invites hi
       JOIN v2_invites i ON i.id = hi.invite_id
       WHERE hi.ws_id=? AND i.accepted_at IS NULL`,
      workspace,
    );
    for (const inv of pendingInvites) {
      db.run("DELETE FROM v3_handoff_invites WHERE id=?", inv.id);
      db.run("DELETE FROM v2_invites WHERE id=? AND accepted_at IS NULL", inv.invite_id);
    }
  }
}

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
