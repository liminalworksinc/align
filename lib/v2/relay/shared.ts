import { randomUUID } from "node:crypto";
import { all, get, run, sql } from "../db";
import type { DevicePrincipal, UserRef } from "../devices";
import { conflict, forbidden, notFound, V2Error } from "../errors";
import { inviteApproved } from "../invite-policy";
import { memberPrincipal } from "../workspaces";
import {
  checkPersonDecision, isAssuranceCompatible, personLabel, personRuleStatement, relayItem, RELAY_ACTIONS, sha256Hex, workspaceLabel,
  type ApprovalAssurance, type ApprovalKeyAlg, type RelayAction, type RelayDirection,
} from "../v3-approval.mts";
import { isV3LiveRelayOn, LIVE_RELAY_SCHEMA } from "../v3-relay-policy.mts";
import { markStorageCleanup } from "../excerpt-retention.mts";
import { scheduleOptionalSessionExpiry } from "../retention";

export const MAX_PAYLOAD_BYTES = 256 * 1024;
/** The largest upload body read. JSON writes a control character as six bytes (\u0000), and a request's text may be
 *  nothing else, so a body may be six times its text and still be one the sender was allowed to propose. The body is
 *  cut off at this size before it is parsed. */
export const MAX_UPLOAD_BODY_BYTES = 6 * MAX_PAYLOAD_BYTES + 4096;
export const MAX_SUMMARY_CHARS = 200;
export const MIN_LIFETIME_MS = 60_000;
export const OUTSTANDING_PER_SENDER = 32;
export const PROPOSALS_PER_DAY = 200;
export const RULES_PER_PERSON = 200;
export const KEY_REQUEST_MS = 10 * 60_000;
export const KEY_REQUESTS_PER_HOUR = 10;
export const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const OPEN = "'pending_consent','accepted','deliverable'";
export const POLL_BATCH = 50;

export type HandoffState = "pending_consent" | "accepted" | "deliverable" | "claimed" | "denied" | "withdrawn" | "expired";
export type Handoff = {
  id: string; ws_id: string; sender_id: string; recipient_id: string; sender_device_id: string; correlation_id: string;
  action: RelayAction; summary: string; payload_digest: string; payload_bytes: number; reply_to: string | null;
  state: HandoffState; held: number; held_sender: number; held_recipient: number; sender_authority: string; sender_rule_id: string | null;
  recipient_authority: string | null; recipient_rule_id: string | null; draft_branch: number; seq: number;
  created_at: number; expires_at: number;
};
export type Grant = {
  id: string; handoff_id: string; payload_digest: string; payload_bytes: number; sender_revision: number;
  recipient_revision: number; issued_at: number; expires_at: number; consumed_at: number | null; voided_at: number | null;
};
export type Rule = {
  id: string; ws_id: string; owner_id: string; peer_id: string; direction: RelayDirection; actions: string;
  draft_branch: number; source: "browser" | "device"; approval_assurance?: ApprovalAssurance | null; created_at: number;
};
export type Account = { opted_in: number; held: number; revision: number };
export type Key = {
  device_id: string; user_id: string; key_id: string; public_key: string; key_alg: ApprovalKeyAlg;
  assurance: ApprovalAssurance; registered_at: number;
};
/** Who is deciding: a browser signed in recently, or a device presenting what its owner signed. */
export type Decider = { via: "browser"; user: string } | { via: "device"; device: DevicePrincipal; signed?: unknown };
/** What the window on a person's computer may have shown: the statement, and the rule it describes. */
export type Shown = { statement: string; binding: string };

export const HANDOFF_COLUMNS = `id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
  reply_to,state,held,held_sender,held_recipient,sender_authority,sender_rule_id,recipient_authority,recipient_rule_id,draft_branch,seq,
  created_at,expires_at`;

export const ref = (prefix: string) => `${prefix}_${randomUUID()}`;
export const heldRefusal = () => conflict("relay_held", "Requests are paused for one of the two people.");
export const notApproved = () => forbidden("relay_send_not_approved", "Approve sending to this person on your computer or in the browser first.");
export const needsPerson = () => forbidden("relay_needs_person", "Only the person can do this: in a browser signed in recently, or in the approval window on their computer.");
export const keyRequired = () => forbidden("approval_key_required", "Verify an approval key for this computer in your browser first.");
export const badDecision = () => forbidden("decision_invalid", "That approval could not be verified.");
export const usedDecision = () => conflict("decision_used", "That approval was already used.");
export const grantVoid = () => conflict("grant_void", "This request can no longer be delivered.");
export const wrongState = () => conflict("relay_conflict", "This request is no longer waiting for that.");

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
  scheduleOptionalSessionExpiry();
}

// ---- people, workspaces, devices ----

export function isMember(ws: string, user: string) {
  const role = memberPrincipal(ws, user).wsRole;
  return !!role && role !== "viewer";
}
export function member(ws: string, user: string) {
  if (!isMember(ws, user)) throw notFound();
}
export const userRow = (id: string) => get<UserRef>("SELECT id, name, email FROM ba_user WHERE id = ?", id);
export const wsRow = (id: string) => get<{ id: string; name: string }>("SELECT id, name FROM v2_workspaces WHERE id = ? AND deleted_at IS NULL", id);
export function labels(ws: string, person: string) {
  const w = wsRow(ws), u = userRow(person);
  if (!w || !u) throw notFound();
  return { person: personLabel(u), workspace: workspaceLabel(w) };
}
/** A device may act in a workspace only while it is paired, granted that workspace, and its owner is a member. */
export function device(p: DevicePrincipal, ws: string) {
  member(ws, p.user.id);
  if (!p.grants.has(ws) || !get(`SELECT 1 AS x FROM v2_devices d JOIN v2_device_grants g ON g.device_id = d.id
    WHERE d.id = ? AND d.user_id = ? AND g.ws_id = ? AND d.revoked_at IS NULL`, p.deviceId, p.user.id, ws)) throw notFound();
}
export const approvalKey = (deviceId: string, user: string) =>
  get<Key>(`SELECT k.* FROM v3_approval_keys k JOIN v2_devices d ON d.id = k.device_id
    WHERE k.device_id = ? AND k.user_id = ? AND d.user_id = k.user_id AND d.revoked_at IS NULL`, deviceId, user);

/** What is missing before a computer of this person can take a request in a workspace: nothing, `align on` on one that
 *  is paired for it, the workspace on one of their computers, or a paired computer. */
export type TakingComputer = "ready" | "turn_on" | "add_workspace" | "none";
export function takingComputer(ws: string, user: string): TakingComputer {
  const computers = all<{ granted: number; keyed: number }>(
    `SELECT EXISTS(SELECT 1 FROM v2_device_grants g WHERE g.device_id = d.id AND g.ws_id = ?) AS granted,
            EXISTS(SELECT 1 FROM v3_approval_keys k WHERE k.device_id = d.id AND k.user_id = d.user_id) AS keyed
     FROM v2_devices d WHERE d.user_id = ? AND d.revoked_at IS NULL`, ws, user);
  if (computers.some((c) => c.granted && c.keyed)) return "ready";
  if (computers.some((c) => c.granted)) return "turn_on";
  return computers.length ? "add_workspace" : "none";
}

// ---- accounts & sequencing ----

export function account(ws: string, user: string): Account {
  return get<Account>("SELECT opted_in, held, revision FROM v3_relay_accounts WHERE ws_id = ? AND user_id = ?", ws, user)
    ?? { opted_in: 0, held: 0, revision: 1 };
}
export function ensureAccount(ws: string, user: string, now: number) {
  run(`INSERT INTO v3_relay_accounts(ws_id, user_id, opted_in, held, revision, updated_at) VALUES(?,?,0,0,1,?)
    ON CONFLICT(ws_id, user_id) DO NOTHING`, ws, user, now);
}
/** Taking away all of a person's authority (turning requests off) moves their revision, which every outstanding
 *  delivery grant binds. Ending one rule does not: it closes the requests that leaned on it (revokeRuleRow). */
export function bump(ws: string, user: string, now: number) {
  ensureAccount(ws, user, now);
  run("UPDATE v3_relay_accounts SET revision = revision + 1, updated_at = ? WHERE ws_id = ? AND user_id = ?", now, ws, user);
}
export function nextSeq(): number {
  run("UPDATE v3_relay_seq SET n = n + 1 WHERE id = 1");
  return get<{ n: number }>("SELECT n FROM v3_relay_seq WHERE id = 1")!.n;
}

// ---- closing handoffs & revoking rules ----

export const isOpen = (s: string) => s === "pending_consent" || s === "accepted" || s === "deliverable";

export function close(id: string, state: "denied" | "withdrawn", actor: string | null, now: number) {
  const hadPayload = !!get("SELECT 1 AS x FROM v3_handoffs WHERE id = ? AND payload IS NOT NULL", id);
  run("UPDATE v3_delivery_grants SET voided_at = ? WHERE handoff_id = ? AND voided_at IS NULL", now, id);
  const changed = run(`UPDATE v3_handoffs SET state = ?, payload = NULL, decided_at = ?, decided_by = ?, seq = ?
    WHERE id = ? AND state IN (${OPEN})`, state, now, actor, nextSeq(), id);
  if (changed > 0 && hadPayload) markStorageCleanup(sql);
  return changed;
}

/** Caller holds the transaction. Ends everything a person has in flight in a workspace. */
export function closeOpen(ws: string, user: string, actor: string | null, now: number) {
  for (const h of all<{ id: string; sender_id: string }>(`SELECT id, sender_id FROM v3_handoffs
    WHERE ws_id = ? AND (sender_id = ? OR recipient_id = ?) AND state IN (${OPEN}) ORDER BY seq`, ws, user, user)) {
    close(h.id, h.sender_id === user ? "withdrawn" : "denied", actor, now);
  }
}

export const liveRule = (ws: string, owner: string, peer: string, direction: RelayDirection) =>
  get<Rule>(`SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, approval_assurance, created_at FROM v3_person_rules
    WHERE ws_id = ? AND owner_id = ? AND peer_id = ? AND direction = ? AND revoked_at IS NULL`, ws, owner, peer, direction);
export const covers = (rule: Rule | undefined, action: RelayAction) => !!rule && (JSON.parse(rule.actions) as string[]).includes(action);
export const ruleView = (r: Rule) => ({
  id: r.id, workspace_id: r.ws_id, person_id: r.peer_id, direction: r.direction,
  actions: JSON.parse(r.actions) as RelayAction[], draft_branch: !!r.draft_branch, source: r.source,
  ...(r.approval_assurance !== undefined ? { approval_assurance: r.approval_assurance } : {}),
  created_at: r.created_at,
});

/** Caller holds the transaction. A revoked rule takes the requests that leaned on it with it, and only those: closing
 *  them voids their grants. It does not move the owner's revision, which would void the grants of every other request
 *  they have in flight, under other rules or a one-time answer. */
export function revokeRuleRow(id: string, actor: string | null, now: number) {
  const r = get<Rule>("SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, approval_assurance, created_at FROM v3_person_rules WHERE id = ? AND revoked_at IS NULL", id);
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

// ---- signed decisions ----

/**
 * Caller holds the transaction. Checks what a person signed on their computer and records it as used, once. The
 * signature must be over one of `shown`, each built here from the server's own records, for the rule subject built
 * here, and for `itemSha256`: the hash of the one request the window was about, or null when it was about none.
 */
export function consumeSigned(
  p: DevicePrincipal, signed: unknown, shown: readonly Shown[], subject: string, itemSha256: string | null,
  choice: "always" | "once", usedFor: string, now: number,
) {
  const key = approvalKey(p.deviceId, p.user.id);
  if (!key) throw keyRequired();
  const keyAlg: ApprovalKeyAlg = key.key_alg ?? "ecdsa-p256";
  const assurance: ApprovalAssurance = key.assurance ?? "touch-id";
  if (!isAssuranceCompatible(keyAlg, assurance)) throw badDecision();
  let decision: ReturnType<typeof checkPersonDecision> = null;
  for (const { statement, binding } of shown) {
    decision = checkPersonDecision({
      publicKey: key.public_key, keyId: key.key_id, keyAlg, assurance, decision: signed,
      statement, subject, binding, itemSha256, choice, now,
    });
    if (decision) break;
  }
  if (!decision) throw badDecision();
  if (get("SELECT 1 AS x FROM v3_relay_decisions WHERE key_id = ? AND challenge_id = ?", key.key_id, decision.challenge_id)) throw usedDecision();
  run("INSERT INTO v3_relay_decisions(key_id, challenge_id, user_id, used_for, used_at, approval_assurance) VALUES(?,?,?,?,?,?)",
    key.key_id, decision.challenge_id, p.user.id, usedFor, now, assurance);
  return { key, decision, payload: (signed as { payload: string }).payload, signature: (signed as { signature: string }).signature, approvalAssurance: assurance };
}

/**
 * What a one-time approval may have been signed over: the window on the person's computer shows either this one kind
 * of request, or every kind (the same window offers "always", which makes the standing rule). Both name the person,
 * the workspace and the direction, and neither allows a draft branch.
 */
export function onceStatements(ws: string, peer: string, direction: RelayDirection, action: RelayAction): Shown[] {
  const names = labels(ws, peer);
  return [[action], [...RELAY_ACTIONS].sort()].map((actions) => personRuleStatement({ ...names, direction, actions, draftBranch: false }));
}

/** The hash of one request as a one-time approval names it. Built from the server's own record of the request. */
export const itemOf = (purpose: "send" | "accept" | "release", id: string, r: { action: string; digest: string; bytes: number }) =>
  sha256Hex(relayItem({ purpose, id, action: r.action, digest: r.digest, bytes: r.bytes }));

// ---- invites by email address ----

export const hasInvites = () => !!get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'v3_handoff_invites'");

/** False only for a request that came from an invite with no approval on record. */
export function inviteApprovalStands(h: Handoff): boolean {
  if (!hasInvites()) return true;
  const invite = get<{ id: string }>("SELECT id FROM v3_handoff_invites WHERE ws_id = ? AND sender_id = ? AND correlation_id = ?",
    h.ws_id, h.sender_id, h.correlation_id);
  return !invite || inviteApproved(invite.id);
}

/** Caller holds the transaction. Ends what a replaced key approved by invite: waiting invites, and requests still open. */
export function endInvitesOfKey(keyId: string, user: string, now: number) {
  if (!hasInvites()) return;
  for (const i of all<{ invite_id: string; handoff_id: string | null }>(`SELECT hi.invite_id, h.id AS handoff_id FROM v3_relay_decisions d
    JOIN v3_handoff_invites hi ON d.used_for = 'invite:' || hi.id
    LEFT JOIN v3_handoffs h ON h.ws_id = hi.ws_id AND h.sender_id = hi.sender_id AND h.correlation_id = hi.correlation_id
    WHERE d.key_id = ? AND d.user_id = ?`, keyId, user)) {
    if (i.handoff_id) close(i.handoff_id, "withdrawn", user, now);
    run("DELETE FROM v2_invites WHERE id = ? AND accepted_at IS NULL", i.invite_id);
  }
}

// ---- delivery checks & grant issuance ----

/**
 * Everything that must hold for a request to move: both people still members, both still taking requests, neither
 * paused, the request itself not held, and the sender's approval still standing. With `quiet` the answer is false
 * instead of a refusal.
 */
export function deliverable(h: Handoff, now: number, mode: "quiet"): boolean;
export function deliverable(h: Handoff, now: number): true;
export function deliverable(h: Handoff, now: number, mode?: "quiet"): boolean {
  const fail = (e: V2Error) => { if (mode) return false; throw e; };
  if (h.expires_at <= now) return fail(grantVoid());
  if (!isMember(h.ws_id, h.sender_id) || !isMember(h.ws_id, h.recipient_id)) return fail(notFound());
  const from = account(h.ws_id, h.sender_id), to = account(h.ws_id, h.recipient_id);
  if (!from.opted_in || !to.opted_in) return fail(conflict("relay_unavailable", "One of the two people has turned requests off in this workspace."));
  if (from.held || to.held || h.held) return fail(heldRefusal());
  if (h.sender_authority === "rule" && !covers(liveRule(h.ws_id, h.sender_id, h.recipient_id, "send"), h.action)) return fail(grantVoid());
  return true;
}

/** Caller holds the transaction and has checked authority. One grant per request, bound to its bytes and to both
 *  people's revisions. */
export function issueGrant(
  h: Handoff, now: number, how: { authority: "rule" | "browser" | "device"; ruleId: string | null; draftBranch: boolean; actor: string },
) {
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
export function acceptUnderRule(h: Handoff, now: number) {
  const rule = liveRule(h.ws_id, h.recipient_id, h.sender_id, "receive");
  if (h.state !== "pending_consent" || !covers(rule, h.action) || !deliverable(h, now, "quiet")) return false;
  issueGrant(h, now, { authority: "rule", ruleId: rule!.id, draftBranch: !!rule!.draft_branch && h.action === "change", actor: h.recipient_id });
  return true;
}
