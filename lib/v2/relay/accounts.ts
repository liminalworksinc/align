import { randomInt } from "node:crypto";
import { all, get, run, tx } from "../db";
import type { DevicePrincipal } from "../devices";
import { badRequest, notFound, V2Error } from "../errors";
import { sha256hex } from "../ids";
import { approvalKeyId } from "../v3-approval.mts";
import {
  account, approvalKey, bump, close, closeOpen, CODE_ALPHABET, device, ensureAccount, KEY_REQUEST_MS,
  KEY_REQUESTS_PER_HOUR, member, needLiveRelay, nextSeq, OPEN, ref, revokeRuleRow,
} from "./shared";

/** Turn requests on or off for yourself in a workspace, or pause and resume them. A device may do all four: opting
 *  in grants nothing without a rule, and resuming never releases what a pause held. */
export async function setRelayAccount(by: { user: string; device?: DevicePrincipal }, ws: string, change: { opted_in?: boolean; held?: boolean }) {
  needLiveRelay();
  return tx(() => {
    if (by.device) device(by.device, ws); else member(ws, by.user);
    const now = Date.now();
    ensureAccount(ws, by.user, now);
    const before = account(ws, by.user);
    if (change.opted_in !== undefined && +change.opted_in !== before.opted_in) {
      run("UPDATE v3_relay_accounts SET opted_in = ?, updated_at = ? WHERE ws_id = ? AND user_id = ?", +change.opted_in, now, ws, by.user);
      if (!change.opted_in) {
        bump(ws, by.user, now);
        closeOpen(ws, by.user, by.user, now);
      }
    }
    if (change.held !== undefined && +change.held !== before.held) {
      run("UPDATE v3_relay_accounts SET held = ?, updated_at = ? WHERE ws_id = ? AND user_id = ?", +change.held, now, ws, by.user);
      if (change.held) {
        // Everything of theirs in flight is held where it stands. Its deadline does not move. Each person's pause is
        // its own hold: a request the other person already holds is held by this person as well, and is released
        // only when each of them has released it.
        for (const h of all<{ id: string; sender_id: string }>(`SELECT id, sender_id FROM v3_handoffs
          WHERE ws_id = ? AND (sender_id = ? OR recipient_id = ?) AND state IN (${OPEN}) AND expires_at > ? ORDER BY seq`, ws, by.user, by.user, now)) {
          const mine = h.sender_id === by.user ? "held_sender" : "held_recipient";
          run(`UPDATE v3_handoffs SET held = 1, ${mine} = 1, seq = ? WHERE id = ? AND ${mine} = 0`, nextSeq(), h.id);
        }
      }
    }
    const a = account(ws, by.user);
    return { workspace_id: ws, opted_in: !!a.opted_in, held: !!a.held };
  });
}

// ---- the approval key ----

function code(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export function normalizeKeyCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 40) return null;
  const s = input.toUpperCase().replace(/[^A-Z]/g, "");
  if (s.length !== 8 || [...s].some((c) => !CODE_ALPHABET.includes(c))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A device asks for its approval key to be registered. Nothing is registered here: the answer is a code its owner
 *  confirms in a browser signed in recently. */
export async function requestApprovalKey(p: DevicePrincipal, publicKey: string) {
  needLiveRelay();
  const keyId = approvalKeyId(publicKey);
  if (!keyId) throw badRequest("The approval key must be the base64 of an uncompressed P-256 public key (65 bytes).");
  return tx(() => {
    if (!get("SELECT 1 AS x FROM v2_devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL", p.deviceId, p.user.id)) throw notFound();
    const current = approvalKey(p.deviceId, p.user.id);
    if (current?.key_id === keyId && current.public_key === publicKey) return { registered: true, key_id: keyId };
    const now = Date.now();
    const recent = get<{ n: number }>("SELECT COUNT(*) AS n FROM v3_approval_key_requests WHERE device_id = ? AND created_at > ?", p.deviceId, now - 3_600_000)!.n;
    if (recent >= KEY_REQUESTS_PER_HOUR) {
      throw new V2Error(429, "slow_down", "Too many verification requests from this computer. Try again in an hour.", { retry_after: 3600 });
    }
    // One live request per device: a new one replaces the last.
    run("UPDATE v3_approval_key_requests SET decided_at = ? WHERE device_id = ? AND decided_at IS NULL", now, p.deviceId);
    const c = code();
    run(`INSERT INTO v3_approval_key_requests(id, code_hash, device_id, user_id, key_id, public_key, created_at, expires_at)
      VALUES(?,?,?,?,?,?,?,?)`, ref("akr"), sha256hex(c), p.deviceId, p.user.id, keyId, publicKey, now, now + KEY_REQUEST_MS);
    return { registered: false, key_id: keyId, code: c, verify_path: `/app/approval-key?code=${c}`, expires_at: now + KEY_REQUEST_MS };
  });
}

type KeyRequest = { id: string; device_id: string; user_id: string; key_id: string; public_key: string; expires_at: number };
function pendingKeyRequest(user: string, input: unknown, now: number) {
  const c = normalizeKeyCode(input);
  const r = c ? get<KeyRequest>(`SELECT id, device_id, user_id, key_id, public_key, expires_at FROM v3_approval_key_requests
    WHERE code_hash = ? AND decided_at IS NULL AND expires_at > ?`, sha256hex(c), now) : undefined;
  // A code for someone else's computer is simply not found.
  if (!r || r.user_id !== user) throw notFound();
  const d = get<{ name: string }>("SELECT name FROM v2_devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL", r.device_id, user);
  if (!d) throw notFound();
  return { request: r, deviceName: d.name };
}

/** What the confirm page shows: the computer, the key, and whether it replaces one. */
export function lookupApprovalKeyRequest(user: string, input: unknown) {
  needLiveRelay();
  const now = Date.now();
  const { request, deviceName } = pendingKeyRequest(user, input, now);
  const current = approvalKey(request.device_id, user);
  return {
    device_name: deviceName, key_id: request.key_id, replaces: current && current.key_id !== request.key_id ? current.key_id : null,
    expires_at: request.expires_at,
  };
}

/** The caller has checked the browser session is recent. Registers the key, replacing any earlier one for that
 *  computer. Rules signed by the replaced key end with it. */
export async function confirmApprovalKey(user: string, input: unknown) {
  needLiveRelay();
  return tx(() => {
    const now = Date.now();
    const { request } = pendingKeyRequest(user, input, now);
    const old = approvalKey(request.device_id, user);
    if (old && old.key_id !== request.key_id) {
      for (const r of all<{ id: string; ws_id: string }>(`SELECT id, ws_id FROM v3_person_rules
        WHERE owner_id = ? AND key_id = ? AND revoked_at IS NULL`, user, old.key_id)) revokeRuleRow(r.id, user, now);
      // So do the requests still open on a one-time answer the old key signed: to send one, accept one or release one.
      // The decision names the request it was for. Answers given in a browser are not the key's, and stand.
      for (const h of all<{ id: string; sender_id: string }>(`SELECT h.id, h.sender_id FROM v3_relay_decisions d
        JOIN v3_handoffs h ON h.id = substr(d.used_for, instr(d.used_for, ':') + 1)
        WHERE d.key_id = ? AND d.user_id = ? AND (d.used_for LIKE 'send:%' OR d.used_for LIKE 'accept:%' OR d.used_for LIKE 'release:%')
          AND h.state IN (${OPEN}) ORDER BY h.seq`, old.key_id, user)) {
        close(h.id, h.sender_id === user ? "withdrawn" : "denied", user, now);
      }
    }
    run(`INSERT INTO v3_approval_keys(device_id, user_id, key_id, public_key, registered_at) VALUES(?,?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET user_id = excluded.user_id, key_id = excluded.key_id,
        public_key = excluded.public_key, registered_at = excluded.registered_at`,
      request.device_id, user, request.key_id, request.public_key, now);
    run("UPDATE v3_approval_key_requests SET decided_at = ? WHERE id = ?", now, request.id);
    return { device_id: request.device_id, key_id: request.key_id, registered: true };
  });
}
