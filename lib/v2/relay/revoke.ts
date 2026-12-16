import { all, get, run } from "../db";
import { LIVE_RELAY_SCHEMA } from "../v3-relay-policy.mts";
import { bump, close, OPEN, revokeRuleRow } from "./shared";
import { notifyRelayChange } from "./wakeup";

/**
 * Caller holds the transaction (devices.ts revokeInTx). Schema-guarded cleanup when a device is revoked, whether or
 * not the live relay is currently switched on: deletes its approval key, expires pending key requests, revokes rules
 * signed by the device or its key, closes open handoffs from that device or leaning on those rules, and bumps
 * affected relay account revisions.
 */
export function cleanupLiveRelayOnDeviceRevoke(deviceId: string, actor: string | null, now = Date.now()) {
  const version = get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0;
  if (version < LIVE_RELAY_SCHEMA) return;
  const keyRow = get<{ user_id: string; key_id: string }>("SELECT user_id, key_id FROM v3_approval_keys WHERE device_id = ?", deviceId);
  const deviceRow = get<{ user_id: string }>("SELECT user_id FROM v2_devices WHERE id = ?", deviceId);
  const ownerId = keyRow?.user_id ?? deviceRow?.user_id ?? null;
  run("DELETE FROM v3_approval_keys WHERE device_id = ?", deviceId);
  run("UPDATE v3_approval_key_requests SET decided_at = ?, expires_at = MIN(expires_at, ?) WHERE device_id = ? AND decided_at IS NULL", now, now, deviceId);
  const affected = new Map<string, readonly [string, string]>();
  const rules = keyRow
    ? all<{ id: string; ws_id: string; owner_id: string }>(`SELECT id, ws_id, owner_id FROM v3_person_rules
        WHERE revoked_at IS NULL AND (device_id = ? OR key_id = ?)`, deviceId, keyRow.key_id)
    : all<{ id: string; ws_id: string; owner_id: string }>(`SELECT id, ws_id, owner_id FROM v3_person_rules
        WHERE revoked_at IS NULL AND device_id = ?`, deviceId);
  for (const r of rules) {
    revokeRuleRow(r.id, actor, now);
    affected.set(`${r.ws_id}\0${r.owner_id}`, [r.ws_id, r.owner_id]);
  }
  for (const h of all<{ id: string; ws_id: string; sender_id: string }>(`SELECT id, ws_id, sender_id FROM v3_handoffs
    WHERE sender_device_id = ? AND state IN (${OPEN}) ORDER BY seq`, deviceId)) {
    close(h.id, "withdrawn", actor, now);
    affected.set(`${h.ws_id}\0${h.sender_id}`, [h.ws_id, h.sender_id]);
  }
  if (ownerId) {
    for (const row of all<{ ws_id: string }>(
      `SELECT a.ws_id FROM v3_relay_accounts a JOIN v2_device_grants g ON g.ws_id = a.ws_id WHERE g.device_id = ? AND a.user_id = ?`,
      deviceId, ownerId,
    )) {
      affected.set(`${row.ws_id}\0${ownerId}`, [row.ws_id, ownerId]);
    }
  }
  if (get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'v3_handoff_invites'")) {
    const pendingInvites = all<{ id: string; invite_id: string }>(
      `SELECT hi.id, hi.invite_id FROM v3_handoff_invites hi
       JOIN v2_invites i ON i.id = hi.invite_id
       WHERE hi.sender_device_id = ? AND i.accepted_at IS NULL`,
      deviceId,
    );
    for (const inv of pendingInvites) {
      run("DELETE FROM v3_handoff_invites WHERE id = ?", inv.id);
      run("DELETE FROM v2_invites WHERE id = ? AND accepted_at IS NULL", inv.invite_id);
    }
  }
  const wakeTargets: Array<readonly [string, string]> = [];
  for (const [wsId, userId] of affected.values()) {
    bump(wsId, userId, now);
    wakeTargets.push([wsId, userId]);
  }
  if (wakeTargets.length) {
    queueMicrotask(() => {
      for (const [wsId, userId] of wakeTargets) notifyRelayChange({ workspaceId: wsId, userIds: [userId] });
    });
  }
}
