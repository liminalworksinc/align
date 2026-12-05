import type { Sql } from "./core.mts";

const undelivered = ["pending_consent", "accepted_awaiting_payload", "queued"];
export const isUndelivered = (status: string) => undelivered.includes(status);
export const undeliveredSql = undelivered.map(status => `'${status}'`).join(",");

/** Called inside the Viewer role-change transaction, even if the fixture transport is currently off. */
export function cancelRelayForViewer(db: Sql, workspace: string, participant: string, actor: string, now: number) {
  // Older databases need no relay cleanup. A disabled/restarted transport can still have outstanding rows.
  if (db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('v3_relay_requests','v3_transfer_grants')`)?.n !== 2) return;

  const outstanding = `ws_id=? AND (sender_id=? OR recipient_id=?) AND status IN (${undeliveredSql})`;
  db.run(`UPDATE v3_transfer_grants SET voided_at=? WHERE consumed_at IS NULL AND voided_at IS NULL
    AND request_id IN (SELECT id FROM v3_relay_requests WHERE ${outstanding})`, now, workspace, participant, participant);
  // Includes expired-but-not-yet-swept rows. Neither this statement nor the one above touches delivered requests.
  db.run(`UPDATE v3_relay_requests SET status='cancelled',payload_json=NULL,decided_at=?,decided_by=? WHERE ${outstanding}`,
    now, actor, workspace, participant, participant);
}

const liveOpen = "'pending_consent','accepted','deliverable'";

/**
 * Called inside the transaction that makes someone a Viewer or removes them from a workspace, whether or not the live
 * relay is switched on: nothing of theirs stays in flight there, no bytes wait for them, and no standing rule names
 * them. Older databases have no live relay tables and need nothing.
 */
export function closeLiveHandoffsFor(db: Sql, workspace: string, participant: string, actor: string, now: number) {
  if (db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('v3_handoffs','v3_delivery_grants','v3_relay_seq','v3_person_rules','v3_relay_accounts')`)?.n !== 5) return;
  const open = db.all<{ id: string; sender_id: string }>(`SELECT id, sender_id FROM v3_handoffs
    WHERE ws_id=? AND (sender_id=? OR recipient_id=?) AND state IN (${liveOpen}) ORDER BY seq`, workspace, participant, participant);
  for (const h of open) {
    db.run("UPDATE v3_delivery_grants SET voided_at=? WHERE handoff_id=? AND voided_at IS NULL", now, h.id);
    db.run("UPDATE v3_relay_seq SET n=n+1 WHERE id=1");
    db.run(`UPDATE v3_handoffs SET state=?, payload=NULL, decided_at=?, decided_by=?, seq=(SELECT n FROM v3_relay_seq WHERE id=1)
      WHERE id=? AND state IN (${liveOpen})`, h.sender_id === participant ? "withdrawn" : "denied", now, actor, h.id);
  }
  db.run(`UPDATE v3_person_rules SET revoked_at=?, revoked_by=? WHERE ws_id=? AND (owner_id=? OR peer_id=?) AND revoked_at IS NULL`,
    now, actor, workspace, participant, participant);
  db.run("UPDATE v3_relay_accounts SET opted_in=0, revision=revision+1, updated_at=? WHERE ws_id=? AND user_id=?", now, workspace, participant);
}
