import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { all, get, run, sql, tx } from "./db";
import type { DevicePrincipal, UserRef } from "./devices";
import { badRequest, conflict, forbidden, notFound, V2Error } from "./errors";
import { sha256hex } from "./ids";
import { memberPrincipal } from "./workspaces";
import { scheduleOptionalSessionExpiry } from "./retention";
import {
  approvalKeyId, canonicalJson, checkPersonDecision, orderedActions, personLabel, personRuleStatement, personSubject, relayItem,
  RELAY_ACTIONS, sha256Hex, workspaceLabel, type RelayAction, type RelayDirection,
} from "./v3-approval.mts";
import { isV3LiveRelayOn, LIVE_RELAY_SCHEMA } from "./v3-relay-policy.mts";
import { expireLiveHandoffs, HANDOFF_MAX_MS, markRelayPayloadCleanup } from "./v3-relay-retention.mts";

// The live relay: one person's computer sends a request to another person's computer in a workspace both belong to.
//
// The server never decides for a person. A request is sent under the sender's approval and delivered under the
// recipient's, and each approval is either made in a browser signed in within the last 15 minutes or signed on the
// person's own computer by the approval key they registered from such a browser. A device token alone can propose,
// upload the exact bytes it was granted, claim, deny and withdraw. It can never accept, release, register a key or
// create a rule. What a person signs names what it is for: a standing rule, or the one request it answers. A
// one-time approval is good for that request and no other.
//
// Until both people agree the server holds metadata only: who, to whom, what kind, a digest, a size and a summary.
// The bytes arrive in one transaction that rechecks everything and consumes the delivery grant, wait at most 72
// hours, and are deleted the moment the recipient's computer takes them. Migration 38's triggers hold the same rules
// in the database, so a bug here cannot deliver twice or skip a step.

export const MAX_PAYLOAD_BYTES = 256 * 1024;
export const MAX_SUMMARY_CHARS = 200;
const MIN_LIFETIME_MS = 60_000;
const OUTSTANDING_PER_SENDER = 32;
const PROPOSALS_PER_DAY = 200;
const RULES_PER_PERSON = 200;
const KEY_REQUEST_MS = 10 * 60_000;
const KEY_REQUESTS_PER_HOUR = 10;
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const OPEN = "'pending_consent','accepted','deliverable'";
const POLL_BATCH = 50;

export type HandoffState = "pending_consent" | "accepted" | "deliverable" | "claimed" | "denied" | "withdrawn" | "expired";
type Handoff = {
  id: string; ws_id: string; sender_id: string; recipient_id: string; sender_device_id: string; correlation_id: string;
  action: RelayAction; summary: string; payload_digest: string; payload_bytes: number; reply_to: string | null;
  state: HandoffState; held: number; held_sender: number; held_recipient: number; sender_authority: string; sender_rule_id: string | null;
  recipient_authority: string | null; recipient_rule_id: string | null; draft_branch: number; seq: number;
  created_at: number; expires_at: number;
};
type Grant = { id: string; handoff_id: string; payload_digest: string; payload_bytes: number; sender_revision: number;
  recipient_revision: number; issued_at: number; expires_at: number; consumed_at: number | null; voided_at: number | null };
type Rule = { id: string; ws_id: string; owner_id: string; peer_id: string; direction: RelayDirection; actions: string;
  draft_branch: number; source: "browser" | "device"; created_at: number };
type Account = { opted_in: number; held: number; revision: number };
type Key = { device_id: string; user_id: string; key_id: string; public_key: string; registered_at: number };
/** Who is deciding: a browser signed in recently, or a device presenting what its owner signed. */
export type Decider = { via: "browser"; user: string } | { via: "device"; device: DevicePrincipal; signed?: unknown };

const HANDOFF_COLUMNS = `id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
  reply_to,state,held,held_sender,held_recipient,sender_authority,sender_rule_id,recipient_authority,recipient_rule_id,draft_branch,seq,
  created_at,expires_at`;

const ref = (prefix: string) => `${prefix}_${randomUUID()}`;
const heldRefusal = () => conflict("relay_held", "Requests are paused for one of the two people.");
const notApproved = () => forbidden("relay_send_not_approved", "Approve sending to this person on your computer or in the browser first.");
const needsPerson = () => forbidden("relay_needs_person", "Only the person can do this: in a browser signed in recently, or in the approval window on their computer.");
const keyRequired = () => forbidden("approval_key_required", "Register this computer's approval key in the browser first.");
const badDecision = () => forbidden("decision_invalid", "That approval could not be verified.");
const usedDecision = () => conflict("decision_used", "That approval was already used.");
const grantVoid = () => conflict("grant_void", "This request can no longer be delivered.");
const wrongState = () => conflict("relay_conflict", "This request is no longer waiting for that.");

// ---- on or off ----

let schemaReady = false;
/** 404 while the relay is switched off; 503 while the database is older than the relay's tables. */
export function needLiveRelay() {
  if (!isV3LiveRelayOn()) throw notFound();
  if (schemaReady) return;
  const version = get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0;
  if (version < LIVE_RELAY_SCHEMA) {
    throw new V2Error(503, "relay_schema_unavailable", "Requests between people are not available on this server yet.");
  }
  schemaReady = true;
}

// ---- people, workspaces, devices ----

function isMember(ws: string, user: string) {
  const role = memberPrincipal(ws, user).wsRole;
  return !!role && role !== "viewer";
}
function member(ws: string, user: string) {
  if (!isMember(ws, user)) throw notFound();
}
const userRow = (id: string) => get<UserRef>("SELECT id, name, email FROM ba_user WHERE id = ?", id);
const wsRow = (id: string) => get<{ id: string; name: string }>("SELECT id, name FROM v2_workspaces WHERE id = ? AND deleted_at IS NULL", id);
function labels(ws: string, person: string) {
  const w = wsRow(ws), u = userRow(person);
  if (!w || !u) throw notFound();
  return { person: personLabel(u), workspace: workspaceLabel(w) };
}
/** A device may act in a workspace only while it is paired, granted that workspace, and its owner is a member. */
function device(p: DevicePrincipal, ws: string) {
  member(ws, p.user.id);
  if (!p.grants.has(ws) || !get(`SELECT 1 AS x FROM v2_devices d JOIN v2_device_grants g ON g.device_id = d.id
    WHERE d.id = ? AND d.user_id = ? AND g.ws_id = ? AND d.revoked_at IS NULL`, p.deviceId, p.user.id, ws)) throw notFound();
}
const approvalKey = (deviceId: string, user: string) =>
  get<Key>(`SELECT k.* FROM v3_approval_keys k JOIN v2_devices d ON d.id = k.device_id
    WHERE k.device_id = ? AND k.user_id = ? AND d.user_id = k.user_id AND d.revoked_at IS NULL`, deviceId, user);

// ---- accounts: opt-in, pause, revision ----

function account(ws: string, user: string): Account {
  return get<Account>("SELECT opted_in, held, revision FROM v3_relay_accounts WHERE ws_id = ? AND user_id = ?", ws, user)
    ?? { opted_in: 0, held: 0, revision: 1 };
}
function ensureAccount(ws: string, user: string, now: number) {
  run(`INSERT INTO v3_relay_accounts(ws_id, user_id, opted_in, held, revision, updated_at) VALUES(?,?,0,0,1,?)
    ON CONFLICT(ws_id, user_id) DO NOTHING`, ws, user, now);
}
/** Anything that takes authority away moves the person's revision, which every outstanding delivery grant binds. */
function bump(ws: string, user: string, now: number) {
  ensureAccount(ws, user, now);
  run("UPDATE v3_relay_accounts SET revision = revision + 1, updated_at = ? WHERE ws_id = ? AND user_id = ?", now, ws, user);
}
function nextSeq(): number {
  run("UPDATE v3_relay_seq SET n = n + 1 WHERE id = 1");
  return get<{ n: number }>("SELECT n FROM v3_relay_seq WHERE id = 1")!.n;
}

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

/** Caller holds the transaction. Ends everything a person has in flight in a workspace. */
function closeOpen(ws: string, user: string, actor: string | null, now: number) {
  for (const h of all<{ id: string; sender_id: string }>(`SELECT id, sender_id FROM v3_handoffs
    WHERE ws_id = ? AND (sender_id = ? OR recipient_id = ?) AND state IN (${OPEN}) ORDER BY seq`, ws, user, user)) {
    close(h.id, h.sender_id === user ? "withdrawn" : "denied", actor, now);
  }
}
function close(id: string, state: "denied" | "withdrawn", actor: string | null, now: number) {
  const hadPayload = !!get("SELECT 1 AS x FROM v3_handoffs WHERE id = ? AND payload IS NOT NULL", id);
  run("UPDATE v3_delivery_grants SET voided_at = ? WHERE handoff_id = ? AND voided_at IS NULL", now, id);
  const changed = run(`UPDATE v3_handoffs SET state = ?, payload = NULL, decided_at = ?, decided_by = ?, seq = ?
    WHERE id = ? AND state IN (${OPEN})`, state, now, actor, nextSeq(), id);
  if (changed > 0 && hadPayload) markRelayPayloadCleanup(sql);
  return changed;
}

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
  for (const [wsId, userId] of affected.values()) bump(wsId, userId, now);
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
      throw new V2Error(429, "slow_down", "Too many approval key requests from this computer. Try again in an hour.", { retry_after: 3600 });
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
  return { device_name: deviceName, key_id: request.key_id, replaces: current && current.key_id !== request.key_id ? current.key_id : null,
    expires_at: request.expires_at };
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
    }
    run(`INSERT INTO v3_approval_keys(device_id, user_id, key_id, public_key, registered_at) VALUES(?,?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET user_id = excluded.user_id, key_id = excluded.key_id,
        public_key = excluded.public_key, registered_at = excluded.registered_at`,
      request.device_id, user, request.key_id, request.public_key, now);
    run("UPDATE v3_approval_key_requests SET decided_at = ? WHERE id = ?", now, request.id);
    return { device_id: request.device_id, key_id: request.key_id, registered: true };
  });
}

/** What the window on a person's computer may have shown: the statement, and the rule it describes. */
type Shown = { statement: string; binding: string };

/**
 * Caller holds the transaction. Checks what a person signed on their computer and records it as used, once. The
 * signature must be over one of `shown`, each built here from the server's own records, for the rule subject built
 * here, and for `itemSha256`: the hash of the one request the window was about, or null when it was about none.
 */
function consumeSigned(p: DevicePrincipal, signed: unknown, shown: readonly Shown[], subject: string, itemSha256: string | null,
  choice: "always" | "once", usedFor: string, now: number) {
  const key = approvalKey(p.deviceId, p.user.id);
  if (!key) throw keyRequired();
  let decision: ReturnType<typeof checkPersonDecision> = null;
  for (const { statement, binding } of shown) {
    decision = checkPersonDecision({ publicKey: key.public_key, keyId: key.key_id, decision: signed, statement, subject, binding, itemSha256, choice, now });
    if (decision) break;
  }
  if (!decision) throw badDecision();
  if (get("SELECT 1 AS x FROM v3_relay_decisions WHERE key_id = ? AND challenge_id = ?", key.key_id, decision.challenge_id)) throw usedDecision();
  run("INSERT INTO v3_relay_decisions(key_id, challenge_id, user_id, used_for, used_at) VALUES(?,?,?,?,?)",
    key.key_id, decision.challenge_id, p.user.id, usedFor, now);
  return { key, decision, payload: (signed as { payload: string }).payload, signature: (signed as { signature: string }).signature };
}

/**
 * What a one-time approval may have been signed over: the window on the person's computer shows either this one kind
 * of request, or every kind (the same window offers "always", which makes the standing rule). Both name the person,
 * the workspace and the direction, and neither allows a draft branch.
 */
function onceStatements(ws: string, peer: string, direction: RelayDirection, action: RelayAction): Shown[] {
  const names = labels(ws, peer);
  return [[action], [...RELAY_ACTIONS].sort()].map((actions) => personRuleStatement({ ...names, direction, actions, draftBranch: false }));
}

/** The hash of one request as a one-time approval names it. Built from the server's own record of the request. */
const itemOf = (purpose: "send" | "accept" | "release", id: string, r: { action: string; digest: string; bytes: number }) =>
  sha256Hex(relayItem({ purpose, id, action: r.action, digest: r.digest, bytes: r.bytes }));

// ---- person rules ----

const liveRule = (ws: string, owner: string, peer: string, direction: RelayDirection) =>
  get<Rule>(`SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, created_at FROM v3_person_rules
    WHERE ws_id = ? AND owner_id = ? AND peer_id = ? AND direction = ? AND revoked_at IS NULL`, ws, owner, peer, direction);
const covers = (rule: Rule | undefined, action: RelayAction) => !!rule && (JSON.parse(rule.actions) as string[]).includes(action);
const ruleView = (r: Rule) => ({ id: r.id, workspace_id: r.ws_id, person_id: r.peer_id, direction: r.direction,
  actions: JSON.parse(r.actions) as RelayAction[], draft_branch: !!r.draft_branch, source: r.source, created_at: r.created_at });

/** Caller holds the transaction. A revoked rule takes the requests that leaned on it with it. */
function revokeRuleRow(id: string, actor: string | null, now: number) {
  const r = get<Rule>("SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, created_at FROM v3_person_rules WHERE id = ? AND revoked_at IS NULL", id);
  if (!r) return false;
  run("UPDATE v3_person_rules SET revoked_at = ?, revoked_by = ? WHERE id = ?", now, actor, id);
  const [sender, recipient] = r.direction === "send" ? [r.owner_id, r.peer_id] : [r.peer_id, r.owner_id];
  const column = r.direction === "send" ? "sender_rule_id" : "recipient_rule_id";
  for (const h of all<{ id: string }>(`SELECT id FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND recipient_id = ?
    AND ${column} = ? AND state IN (${OPEN}) ORDER BY seq`, r.ws_id, sender, recipient, r.id)) {
    close(h.id, r.direction === "send" ? "withdrawn" : "denied", actor, now);
  }
  return true;
}

/**
 * A standing rule for one person in one workspace: "I may send requests to them" or "they may send requests to me".
 * From a browser the caller has checked the session is recent. From a device the rule exists only if its owner signed
 * exactly the statement the server builds here, with the key registered for that device.
 */
export async function createPersonRule(by: Decider, ws: string, peer: string, direction: RelayDirection, wanted: readonly unknown[],
  draftBranch: boolean, itemSha256: string | null = null) {
  needLiveRelay();
  const actions = orderedActions(wanted);
  if (!actions) throw badRequest("Name each kind of request once: message, review or change.");
  if (direction === "send" && draftBranch) throw badRequest("Only a rule for requests you receive can allow a draft branch.");
  return tx(() => {
    const owner = by.via === "browser" ? by.user : by.device.user.id;
    if (by.via === "device") device(by.device, ws); else member(ws, owner);
    if (owner === peer || !isMember(ws, peer)) throw notFound();
    const now = Date.now();
    const names = labels(ws, peer);
    let signed: ReturnType<typeof consumeSigned> | undefined;
    const signingDevice = by.via === "device" ? by.device.deviceId : null;
    if (by.via === "device") {
      if (by.signed === undefined) throw needsPerson();
      // The window that made this rule may have been about one request ("Always" for the person who sent it). The
      // computer says which, as a hash the server does not interpret: it only has to be the one that was signed.
      signed = consumeSigned(by.device, by.signed, [personRuleStatement({ ...names, direction, actions, draftBranch })],
        personSubject(ws, peer, direction), itemSha256, "always", `rule:${direction}`, now);
    }
    if (get<{ n: number }>("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id = ? AND owner_id = ? AND revoked_at IS NULL", ws, owner)!.n >= RULES_PER_PERSON) {
      throw conflict("relay_conflict", "You have too many standing rules in this workspace. Remove one first.");
    }
    ensureAccount(ws, owner, now);
    const old = liveRule(ws, owner, peer, direction);
    // Replacing a rule ends only the requests the new one no longer covers (below).
    if (old) run("UPDATE v3_person_rules SET revoked_at = ?, revoked_by = ? WHERE id = ?", now, owner, old.id);
    const id = ref("prule");
    run(`INSERT INTO v3_person_rules(id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, device_id, key_id,
      statement_sha256, decision_payload, decision_signature, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, ws, owner, peer, direction, canonicalJson(actions), +draftBranch, by.via, signingDevice,
      signed?.key.key_id ?? null, signed?.decision.statement_sha256 ?? null, signed?.payload ?? null, signed?.signature ?? null, now);
    const rule = liveRule(ws, owner, peer, direction)!;
    const [sender, recipient] = direction === "send" ? [owner, peer] : [peer, owner];
    const column = direction === "send" ? "sender_rule_id" : "recipient_rule_id";
    if (old) {
      for (const h of all<{ id: string; action: RelayAction; draft_branch: number }>(`SELECT id, action, draft_branch FROM v3_handoffs WHERE ws_id = ? AND sender_id = ?
        AND recipient_id = ? AND ${column} = ? AND state IN (${OPEN}) ORDER BY seq`, ws, sender, recipient, old.id)) {
        if (covers(rule, h.action)) {
          if (direction === "receive") {
            const nextDraft = +(draftBranch && h.action === "change");
            if (nextDraft !== h.draft_branch) {
              run("UPDATE v3_handoffs SET recipient_rule_id = ?, draft_branch = ?, seq = ? WHERE id = ?", id, nextDraft, nextSeq(), h.id);
            } else {
              run("UPDATE v3_handoffs SET recipient_rule_id = ? WHERE id = ?", id, h.id);
            }
          } else {
            run("UPDATE v3_handoffs SET sender_rule_id = ? WHERE id = ?", id, h.id);
          }
        } else close(h.id, direction === "send" ? "withdrawn" : "denied", owner, now);
      }
    }
    // "Always" for a person also answers what they already asked.
    const accepted: string[] = [];
    if (direction === "receive") {
      for (const h of all<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND recipient_id = ?
        AND state = 'pending_consent' AND held = 0 AND expires_at > ? ORDER BY seq LIMIT ?`, ws, sender, recipient, now, OUTSTANDING_PER_SENDER)) {
        if (acceptUnderRule(h, now)) accepted.push(h.id);
      }
    }
    return { ...ruleView(rule), accepted };
  });
}

/** Either person can end their own rule at any time, from a browser or their device. */
export async function revokePersonRule(by: { user: string; device?: DevicePrincipal }, ws: string, id: string) {
  needLiveRelay();
  return tx(() => {
    if (by.device) device(by.device, ws); else member(ws, by.user);
    const owned = get("SELECT 1 AS x FROM v3_person_rules WHERE id = ? AND ws_id = ? AND owner_id = ? AND revoked_at IS NULL", id, ws, by.user);
    if (!owned || !revokeRuleRow(id, by.user, Date.now())) throw notFound();
    return { id, revoked: true };
  });
}

export function listPersonRules(by: { user: string; device?: DevicePrincipal }, ws: string) {
  needLiveRelay();
  if (by.device) device(by.device, ws); else member(ws, by.user);
  return all<Rule>(`SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, created_at FROM v3_person_rules
    WHERE ws_id = ? AND owner_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id LIMIT ?`, ws, by.user, RULES_PER_PERSON).map(ruleView);
}

// ---- requests ----

function handoff(ws: string, id: string, now: number): Handoff {
  const h = get<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND id = ?`, ws, id);
  if (!h) throw notFound();
  // Past its deadline a request is expired for every purpose, whether or not the sweep has reached it.
  return h.expires_at <= now && isOpen(h.state) ? { ...h, state: "expired" } : h;
}
const isOpen = (s: string) => s === "pending_consent" || s === "accepted" || s === "deliverable";
const grantOf = (id: string) => get<Grant>("SELECT * FROM v3_delivery_grants WHERE handoff_id = ?", id);

/**
 * Everything that must hold for a request to move: both people still members, both still taking requests, neither
 * paused, the request itself not held, and the sender's approval still standing. With `quiet` the answer is false
 * instead of a refusal.
 */
function deliverable(h: Handoff, now: number, mode: "quiet"): boolean;
function deliverable(h: Handoff, now: number): true;
function deliverable(h: Handoff, now: number, mode?: "quiet"): boolean {
  const fail = (e: V2Error) => { if (mode) return false; throw e; };
  if (h.expires_at <= now) return fail(grantVoid());
  if (!isMember(h.ws_id, h.sender_id) || !isMember(h.ws_id, h.recipient_id)) return fail(notFound());
  const from = account(h.ws_id, h.sender_id), to = account(h.ws_id, h.recipient_id);
  if (!from.opted_in || !to.opted_in) return fail(conflict("relay_unavailable", "One of the two people has turned requests off in this workspace."));
  if (from.held || to.held || h.held) return fail(heldRefusal());
  if (h.sender_authority === "rule" && !covers(liveRule(h.ws_id, h.sender_id, h.recipient_id, "send"), h.action)) return fail(grantVoid());
  return true;
}
/** The recipient's side of the same question, once a request has been accepted. */
function recipientStillAgrees(h: Handoff) {
  if (h.recipient_authority === "rule") return covers(liveRule(h.ws_id, h.recipient_id, h.sender_id, "receive"), h.action);
  return h.recipient_authority === "browser" || h.recipient_authority === "device";
}

/** Caller holds the transaction and has checked authority. One grant per request, bound to its bytes and to both
 *  people's revisions. */
function issueGrant(h: Handoff, now: number, how: { authority: "rule" | "browser" | "device"; ruleId: string | null; draftBranch: boolean; actor: string }) {
  const id = ref("dgrant");
  run(`INSERT INTO v3_delivery_grants(id, handoff_id, payload_digest, payload_bytes, sender_revision, recipient_revision, issued_at, expires_at)
    VALUES(?,?,?,?,?,?,?,?)`, id, h.id, h.payload_digest, h.payload_bytes, account(h.ws_id, h.sender_id).revision,
    account(h.ws_id, h.recipient_id).revision, now, h.expires_at);
  if (run(`UPDATE v3_handoffs SET state = 'accepted', recipient_authority = ?, recipient_rule_id = ?, draft_branch = ?, decided_at = ?,
    decided_by = ?, seq = ? WHERE id = ? AND state = 'pending_consent' AND held = 0 AND expires_at > ?`,
    how.authority, how.ruleId, +how.draftBranch, now, how.actor, nextSeq(), h.id, now) !== 1) throw wrongState();
  return id;
}

/** Caller holds the transaction. Accepts a waiting request when the recipient's standing rule covers it. */
function acceptUnderRule(h: Handoff, now: number) {
  const rule = liveRule(h.ws_id, h.recipient_id, h.sender_id, "receive");
  if (h.state !== "pending_consent" || !covers(rule, h.action) || !deliverable(h, now, "quiet")) return false;
  issueGrant(h, now, { authority: "rule", ruleId: rule!.id, draftBranch: !!rule!.draft_branch && h.action === "change", actor: h.recipient_id });
  return true;
}

function view(h: Handoff, viewer: string, now: number) {
  const sender = h.sender_id === viewer;
  const peer = userRow(sender ? h.recipient_id : h.sender_id);
  const state: HandoffState = h.expires_at <= now && isOpen(h.state) ? "expired" : h.state;
  const g = sender && state === "accepted" ? grantOf(h.id) : undefined;
  return {
    id: h.id, workspace_id: h.ws_id, role: sender ? "sender" as const : "recipient" as const, state, held: !!h.held,
    held_by_you: !!(sender ? h.held_sender : h.held_recipient), person: { id: peer?.id ?? "", label: peer ? personLabel(peer) : "" },
    action: h.action, summary: h.summary, digest: h.payload_digest, bytes: h.payload_bytes, reply_to: h.reply_to,
    created_at: h.created_at, expires_at: h.expires_at, seq: h.seq,
    ...(sender ? { correlation_id: h.correlation_id } : { draft_branch: !!h.draft_branch }),
    ...(g && g.consumed_at === null && g.voided_at === null && !h.held ? { grant_id: g.id } : {}),
  };
}

export interface Proposal {
  workspace: string; correlation: string; recipient: string; action: RelayAction; expiresAt: number; digest: string; bytes: number;
  summary: string; replyTo?: string; signed?: unknown;
}

/**
 * The sender's computer proposes a request: who, to whom, what kind, a digest, a size, a summary and a deadline. No
 * bytes. It goes ahead only under the sender's standing rule, or a one-time approval they signed for this request:
 * this person, this kind, these bytes and this request id.
 * When the recipient's rule covers it the request is accepted at once and the answer carries the delivery grant.
 */
export async function proposeHandoff(p: DevicePrincipal, input: Proposal) {
  needLiveRelay();
  const res = await tx(() => {
    const ws = input.workspace, sender = p.user.id, now = Date.now();
    device(p, ws);
    if (input.recipient === sender || !isMember(ws, input.recipient)) throw notFound();
    const existing = get<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND correlation_id = ?`, ws, sender, input.correlation);
    if (existing) {
      if (existing.recipient_id !== input.recipient || existing.action !== input.action || existing.payload_digest !== input.digest ||
          existing.payload_bytes !== input.bytes || existing.summary !== input.summary || existing.expires_at !== input.expiresAt ||
          existing.reply_to !== (input.replyTo ?? null) || existing.sender_device_id !== p.deviceId) {
        throw conflict("relay_conflict", "That request id was already used for a different request.");
      }
      return view(existing, sender, now);
    }
    if (input.expiresAt < now + MIN_LIFETIME_MS || input.expiresAt > now + HANDOFF_MAX_MS) {
      throw badRequest("The deadline must be between one minute and 72 hours from now.");
    }
    const mine = account(ws, sender), theirs = account(ws, input.recipient);
    if (!mine.opted_in) throw forbidden("relay_off", "Turn requests on for this workspace first.");
    if (mine.held) throw heldRefusal();
    if (!theirs.opted_in) throw conflict("relay_unavailable", "That person has not turned requests on in this workspace.");
    if (input.replyTo !== undefined) {
      const parent = get<{ sender_id: string; recipient_id: string; state: string }>("SELECT sender_id, recipient_id, state FROM v3_handoffs WHERE ws_id = ? AND id = ?", ws, input.replyTo);
      // A reply answers a request this person actually received from that person.
      if (!parent || parent.state !== "claimed" || parent.recipient_id !== sender || parent.sender_id !== input.recipient) throw notFound();
    }
    const rule = liveRule(ws, sender, input.recipient, "send");
    const id = ref("ho");
    let authority: "rule" | "once";
    if (covers(rule, input.action)) authority = "rule";
    else if (input.signed !== undefined) {
      consumeSigned(p, input.signed, onceStatements(ws, input.recipient, "send", input.action), personSubject(ws, input.recipient, "send"),
        itemOf("send", input.correlation, input), "once", `send:${id}`, now);
      authority = "once";
    } else throw notApproved();
    const counts = get<{ total: number; open: number }>(`SELECT
      (SELECT COUNT(*) FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND created_at > ?) AS total,
      (SELECT COUNT(*) FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND state IN (${OPEN}) AND expires_at > ?) AS open`,
      ws, sender, now - 86_400_000, ws, sender, now)!;
    if (counts.open >= OUTSTANDING_PER_SENDER || counts.total >= PROPOSALS_PER_DAY) {
      throw conflict("relay_conflict", "You have too many requests waiting in this workspace. Wait for some to be answered.");
    }
    ensureAccount(ws, sender, now);
    run(`INSERT INTO v3_handoffs(id, ws_id, sender_id, recipient_id, sender_device_id, correlation_id, action, summary, payload_digest,
      payload_bytes, reply_to, state, sender_authority, sender_rule_id, seq, created_at, expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending_consent',?,?,?,?,?)`, id, ws, sender, input.recipient, p.deviceId, input.correlation, input.action,
      input.summary, input.digest, input.bytes, input.replyTo ?? null, authority, authority === "rule" ? rule!.id : null, nextSeq(), now, input.expiresAt);
    // A request that arrives while the recipient is paused is held with the rest: it waits for their own decision.
    if (theirs.held) run("UPDATE v3_handoffs SET held = 1, held_recipient = 1 WHERE id = ?", id);
    else acceptUnderRule(handoff(ws, id, now), now);
    return view(handoff(ws, id, now), sender, now);
  });
  scheduleOptionalSessionExpiry();
  return res;
}

/** Accept, deny, withdraw or release one request. Accepting and releasing need the person: see `Decider`. */
export async function decideHandoff(by: Decider, ws: string, id: string, decision: "accept" | "deny" | "withdraw" | "release") {
  needLiveRelay();
  return tx(() => {
    const user = by.via === "browser" ? by.user : by.device.user.id, now = Date.now();
    if (by.via === "device") device(by.device, ws); else member(ws, user);
    const h = handoff(ws, id, now);
    const sender = h.sender_id === user, recipient = h.recipient_id === user;
    if (!sender && !recipient) throw notFound();
    if (!isOpen(h.state)) throw wrongState();
    if (decision === "withdraw" || decision === "deny") {
      // The sender withdraws, the recipient denies. Either may do so from a device: it only ever stops a request.
      if (decision === "withdraw" ? !sender : !recipient) throw notFound();
      if (close(h.id, decision === "withdraw" ? "withdrawn" : "denied", user, now) !== 1) throw wrongState();
      return view(handoff(ws, id, now), user, now);
    }
    const peer = sender ? h.recipient_id : h.sender_id, direction: RelayDirection = sender ? "send" : "receive";
    // A decision signed on a computer is for this request and this purpose: it names the request's id, kind and bytes.
    const person = (purpose: "accept" | "release") => {
      if (by.via === "browser") return;
      if (by.signed === undefined) throw needsPerson();
      consumeSigned(by.device, by.signed, onceStatements(ws, peer, direction, h.action), personSubject(ws, peer, direction),
        itemOf(purpose, h.id, { action: h.action, digest: h.payload_digest, bytes: h.payload_bytes }), "once", `${purpose}:${h.id}`, now);
    };
    if (decision === "release") {
      // Resuming does not release what a pause held. Each held request needs its own fresh decision from each person
      // whose pause held it, and keeps its original deadline. Releasing lifts only this person's hold.
      const mine = sender ? "held_sender" : "held_recipient", theirs = sender ? "held_recipient" : "held_sender";
      if (!h.held || !(sender ? h.held_sender : h.held_recipient)) throw wrongState();
      if (account(ws, user).held) throw heldRefusal();
      person("release");
      run(`UPDATE v3_handoffs SET ${mine} = 0, held = ${theirs}, seq = ? WHERE id = ? AND ${mine} = 1`, nextSeq(), h.id);
      const released = handoff(ws, id, now);
      // The recipient's release of a request still waiting for them is their answer to it.
      if (!released.held && released.state === "pending_consent" && deliverable(released, now, "quiet")) {
        if (recipient) issueGrant(released, now, { authority: by.via, ruleId: null, draftBranch: false, actor: user });
        else acceptUnderRule(released, now);
      }
      return view(handoff(ws, id, now), user, now);
    }
    if (!recipient) throw notFound();
    if (h.state !== "pending_consent") throw wrongState();
    deliverable(h, now);
    person("accept");
    issueGrant(h, now, { authority: by.via, ruleId: null, draftBranch: false, actor: user });
    return view(handoff(ws, id, now), user, now);
  });
}

/**
 * The sender's computer uploads the bytes. One transaction: recheck both memberships, both opt-ins, both approvals,
 * the pauses and both revisions; check the bytes against the digest and length the grant was issued for; consume the
 * grant; store the bytes; mark the request deliverable. A failure anywhere stores nothing.
 */
export async function uploadHandoff(p: DevicePrincipal, ws: string, id: string, grantId: string, digest: string, bytes: number, payload: string) {
  needLiveRelay();
  const res = await tx(() => {
    const now = Date.now();
    device(p, ws);
    const h = handoff(ws, id, now);
    if (h.sender_id !== p.user.id || h.sender_device_id !== p.deviceId) throw notFound();
    if (h.state !== "accepted") throw grantVoid();
    deliverable(h, now);
    if (!recipientStillAgrees(h)) throw grantVoid();
    const actual = Buffer.from(payload, "utf8");
    if (!payload.isWellFormed() || digest !== h.payload_digest || bytes !== h.payload_bytes || actual.byteLength !== h.payload_bytes ||
        sha256hex(actual) !== h.payload_digest) throw badRequest("The bytes do not match the digest and length this request was approved for.");
    const g = grantOf(h.id);
    if (!g || g.id !== grantId || g.consumed_at !== null || g.voided_at !== null || g.expires_at <= now || g.issued_at > now ||
        g.payload_digest !== h.payload_digest || g.payload_bytes !== h.payload_bytes ||
        g.sender_revision !== account(ws, h.sender_id).revision || g.recipient_revision !== account(ws, h.recipient_id).revision) throw grantVoid();
    if (run("UPDATE v3_delivery_grants SET consumed_at = ? WHERE id = ? AND handoff_id = ? AND consumed_at IS NULL AND voided_at IS NULL AND expires_at > ?",
      now, g.id, h.id, now) !== 1) throw grantVoid();
    if (run("UPDATE v3_handoffs SET state = 'deliverable', payload = ?, seq = ? WHERE id = ? AND state = 'accepted' AND held = 0 AND expires_at > ?",
      payload, nextSeq(), h.id, now) !== 1) throw wrongState();
    return view(handoff(ws, id, now), p.user.id, now);
  });
  scheduleOptionalSessionExpiry();
  return res;
}

/**
 * The recipient's computer takes the bytes: recheck authority, pauses and the deadline, hand the bytes over once and
 * delete them in the same transaction.
 */
export async function claimHandoff(p: DevicePrincipal, ws: string, id: string) {
  needLiveRelay();
  return tx(() => {
    const now = Date.now();
    device(p, ws);
    const h = handoff(ws, id, now);
    if (h.recipient_id !== p.user.id) throw notFound();
    if (h.state !== "deliverable") throw wrongState();
    deliverable(h, now);
    const g = grantOf(h.id);
    if (!recipientStillAgrees(h) || !g || g.consumed_at === null || g.voided_at !== null) throw grantVoid();
    const body = get<{ payload: string | null }>("SELECT payload FROM v3_handoffs WHERE id = ?", h.id)?.payload;
    if (typeof body !== "string" || sha256hex(Buffer.from(body, "utf8")) !== h.payload_digest) throw grantVoid();
    const currentRule = h.recipient_authority === "rule" ? liveRule(ws, h.recipient_id, h.sender_id, "receive") : undefined;
    const draftBranch = h.recipient_authority === "rule"
      ? (!!currentRule?.draft_branch && h.action === "change")
      : !!h.draft_branch;
    if (run("UPDATE v3_handoffs SET state = 'claimed', payload = NULL, draft_branch = ?, claimed_at = ?, seq = ? WHERE id = ? AND state = 'deliverable' AND held = 0 AND expires_at > ?",
      +draftBranch, now, nextSeq(), h.id, now) !== 1) throw wrongState();
    markRelayPayloadCleanup(sql);
    return { ...view(handoff(ws, id, now), p.user.id, now), draft_branch: draftBranch, payload: body };
  });
}

// ---- what a device or a page reads ----

/** The device's own workspaces: paired for them, still a member, and not a viewer. */
const deviceWorkspaces = (p: DevicePrincipal) => all<{ ws_id: string }>(`SELECT g.ws_id FROM v2_device_grants g
  JOIN v2_devices d ON d.id = g.device_id AND d.revoked_at IS NULL AND d.user_id = ?
  JOIN v2_members m ON m.ws_id = g.ws_id AND m.user_id = d.user_id AND m.role <> 'viewer'
  JOIN v2_workspaces w ON w.id = g.ws_id AND w.deleted_at IS NULL WHERE g.device_id = ? ORDER BY g.ws_id LIMIT 100`, p.user.id, p.deviceId).map((r) => r.ws_id);

/** Requests that changed after `cursor`, oldest change first, for the workspaces this device may use. */
export function changedHandoffs(p: DevicePrincipal, cursor: number, now = Date.now()) {
  const mine = deviceWorkspaces(p);
  if (!mine.length) return { cursor, requests: [] };
  const marks = mine.map(() => "?").join(",");
  const rows = all<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id IN (${marks}) AND (sender_id = ? OR recipient_id = ?)
    AND seq > ? ORDER BY seq LIMIT ?`, ...mine, p.user.id, p.user.id, cursor, POLL_BATCH);
  return { cursor: rows.length ? rows[rows.length - 1].seq : cursor, requests: rows.map((h) => view(h, p.user.id, now)) };
}

/** A poll's own housekeeping: this person's requests past their deadline expire now, so both sides hear of it. */
export async function expireMine(user: string) {
  const now = Date.now();
  if (!get(`SELECT 1 AS x FROM v3_handoffs WHERE (sender_id = ? OR recipient_id = ?)
    AND state IN (${OPEN}) AND expires_at <= ? LIMIT 1`, user, user, now)) return 0;
  return tx(() => expireLiveHandoffs(sql, Date.now(), user));
}

/** What a computer needs to address a request: the workspace, its own state there, and who can be asked. */
export function relayDirectory(p: DevicePrincipal, ws: string) {
  needLiveRelay();
  device(p, ws);
  const w = wsRow(ws)!;
  const a = account(ws, p.user.id);
  const key = approvalKey(p.deviceId, p.user.id);
  const people = all<UserRef & { opted_in: number | null }>(`SELECT u.id, u.name, u.email, a.opted_in FROM v2_members m JOIN ba_user u ON u.id = m.user_id
    LEFT JOIN v3_relay_accounts a ON a.ws_id = m.ws_id AND a.user_id = m.user_id
    WHERE m.ws_id = ? AND m.role <> 'viewer' AND m.user_id <> ? ORDER BY u.email, u.id LIMIT 500`, ws, p.user.id);
  return {
    workspace: { id: w.id, name: w.name, label: workspaceLabel(w) },
    me: { id: p.user.id, label: personLabel(p.user) },
    account: { opted_in: !!a.opted_in, held: !!a.held },
    approval_key: { registered: !!key, key_id: key?.key_id ?? null },
    people: people.map((u) => ({ id: u.id, name: u.name, email: u.email, label: personLabel(u), takes_requests: !!u.opted_in })),
    rules: listPersonRules({ user: p.user.id, device: p }, ws),
  };
}

/** The browser's page for one workspace: what is waiting for this person, what a pause is holding, and their rules. */
export function relayInbox(user: string, ws: string) {
  needLiveRelay();
  member(ws, user);
  const now = Date.now();
  const w = wsRow(ws)!;
  const a = account(ws, user);
  const rows = all<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND (sender_id = ? OR recipient_id = ?)
    AND state IN (${OPEN}) AND expires_at > ? ORDER BY created_at DESC, id LIMIT 100`, ws, user, user, now);
  const people = all<UserRef>(`SELECT u.id, u.name, u.email FROM v2_members m JOIN ba_user u ON u.id = m.user_id
    WHERE m.ws_id = ? AND m.role <> 'viewer' AND m.user_id <> ? ORDER BY u.email, u.id LIMIT 500`, ws, user);
  return {
    workspace: { id: w.id, name: w.name }, account: { opted_in: !!a.opted_in, held: !!a.held },
    requests: rows.map((h) => view(h, user, now)), rules: listPersonRules({ user }, ws),
    people: people.map((u) => ({ id: u.id, label: personLabel(u) })),
    computers: all<{ name: string; key_id: string }>(`SELECT d.name, k.key_id FROM v3_approval_keys k JOIN v2_devices d ON d.id = k.device_id
      WHERE k.user_id = ? AND d.revoked_at IS NULL ORDER BY d.name, d.id LIMIT 50`, user),
  };
}

export const newCorrelationId = () => randomBytes(18).toString("base64url");
