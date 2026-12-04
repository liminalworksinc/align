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
