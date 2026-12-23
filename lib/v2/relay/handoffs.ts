import { randomBytes } from "node:crypto";
import { all, get, run, sql, tx } from "../db";
import type { DevicePrincipal, UserRef } from "../devices";
import { badRequest, conflict, forbidden, notFound } from "../errors";
import { sha256hex } from "../ids";
import { scheduleOptionalSessionExpiry } from "../retention";
import { personLabel, personSubject, workspaceLabel, type ApprovalAssurance, type ApprovalKeyAlg, type RelayAction, type RelayDirection } from "../v3-approval.mts";
import { markStorageCleanup } from "../excerpt-retention.mts";
import { expireLiveHandoffs, HANDOFF_MAX_MS } from "../v3-relay-retention.mts";
import { openLinks } from "./handoff-invites";
import { listPersonRules } from "./rules";
import {
  acceptUnderRule, account, approvalKey, close, consumeSigned, covers, deliverable, device, ensureAccount, grantVoid,
  HANDOFF_COLUMNS, heldRefusal, inviteApprovalStands, isMember, isOpen, issueGrant, itemOf, liveRule, member, MIN_LIFETIME_MS, needLiveRelay,
  needsPerson, nextSeq, notApproved, onceStatements, OPEN, OUTSTANDING_PER_SENDER, POLL_BATCH, PROPOSALS_PER_DAY, ref,
  takingComputer, userRow, wrongState, wsRow, type Decider, type Grant, type Handoff, type HandoffState,
} from "./shared";
import { notifyRelayChange } from "./wakeup";

function handoff(ws: string, id: string, now: number): Handoff {
  const h = get<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND id = ?`, ws, id);
  if (!h) throw notFound();
  // Past its deadline a request is expired for every purpose, whether or not the sweep has reached it.
  return h.expires_at <= now && isOpen(h.state) ? { ...h, state: "expired" } : h;
}
const grantOf = (id: string) => get<Grant>("SELECT * FROM v3_delivery_grants WHERE handoff_id = ?", id);

/** The recipient's side of the delivery check, once a request has been accepted. */
function recipientStillAgrees(h: Handoff) {
  if (h.recipient_authority === "rule") return covers(liveRule(h.ws_id, h.recipient_id, h.sender_id, "receive"), h.action);
  return h.recipient_authority === "browser" || h.recipient_authority === "device";
}

function view(h: Handoff, viewer: string, now: number) {
  const sender = h.sender_id === viewer;
  const peer = userRow(sender ? h.recipient_id : h.sender_id);
  const state: HandoffState = h.expires_at <= now && isOpen(h.state) ? "expired" : h.state;
  const g = sender && state === "accepted" ? grantOf(h.id) : undefined;
  return {
    id: h.id, workspace_id: h.ws_id, role: sender ? "sender" as const : "recipient" as const, state, held: !!h.held,
    held_by_you: !!(sender ? h.held_sender : h.held_recipient), held_by_other: !!(sender ? h.held_recipient : h.held_sender),
    person: { id: peer?.id ?? "", label: peer ? personLabel(peer) : "", ...(peer?.email ? { email: peer.email } : {}) },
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
  notifyRelayChange({ workspaceId: input.workspace, userIds: [p.user.id, input.recipient] });
  scheduleOptionalSessionExpiry();
  return res;
}

/** Accept, deny, withdraw or release one request. Accepting and releasing need the person: see `Decider`. */
export async function decideHandoff(by: Decider, ws: string, id: string, decision: "accept" | "deny" | "withdraw" | "release") {
  needLiveRelay();
  let participants: readonly string[] = [];
  const res = await tx(() => {
    const user = by.via === "browser" ? by.user : by.device.user.id, now = Date.now();
    if (by.via === "device") device(by.device, ws); else member(ws, user);
    const h = handoff(ws, id, now);
    const sender = h.sender_id === user, recipient = h.recipient_id === user;
    if (!sender && !recipient) throw notFound();
    participants = [h.sender_id, h.recipient_id];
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
  notifyRelayChange({ workspaceId: ws, userIds: participants });
  return res;
}

/**
 * The sender's computer uploads the bytes. One transaction: recheck both memberships, both opt-ins, both approvals,
 * the pauses and both revisions; check the bytes against the digest and length the grant was issued for; consume the
 * grant; store the bytes; mark the request deliverable. A failure anywhere stores nothing.
 */
export async function uploadHandoff(p: DevicePrincipal, ws: string, id: string, grantId: string, digest: string, bytes: number, payload: string) {
  needLiveRelay();
  let participants: readonly string[] = [];
  const res = await tx(() => {
    const now = Date.now();
    device(p, ws);
    const h = handoff(ws, id, now);
    if (h.sender_id !== p.user.id || h.sender_device_id !== p.deviceId) throw notFound();
    participants = [h.sender_id, h.recipient_id];
    if (h.state !== "accepted") throw grantVoid();
    deliverable(h, now);
    if (!recipientStillAgrees(h) || !inviteApprovalStands(h)) throw grantVoid();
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
  notifyRelayChange({ workspaceId: ws, userIds: participants });
  scheduleOptionalSessionExpiry();
  return res;
}

/**
 * The recipient's computer takes the bytes: recheck authority, pauses and the deadline, hand the bytes over once and
 * delete them in the same transaction.
 */
export async function claimHandoff(p: DevicePrincipal, ws: string, id: string) {
  needLiveRelay();
  let participants: readonly string[] = [];
  const res = await tx(() => {
    const now = Date.now();
    device(p, ws);
    const h = handoff(ws, id, now);
    if (h.recipient_id !== p.user.id) throw notFound();
    participants = [h.sender_id, h.recipient_id];
    if (h.state !== "deliverable") throw wrongState();
    deliverable(h, now);
    const g = grantOf(h.id);
    if (!recipientStillAgrees(h) || !g || g.consumed_at === null || g.voided_at !== null) throw grantVoid();
    const body = get<{ payload: string | null }>("SELECT payload FROM v3_handoffs WHERE id = ?", h.id)?.payload;
    if (typeof body !== "string" || sha256hex(Buffer.from(body, "utf8")) !== h.payload_digest) throw grantVoid();
    const currentRule = h.recipient_authority === "rule" ? liveRule(ws, h.recipient_id, h.sender_id, "receive") : undefined;
    const draftBranch = h.recipient_authority === "rule"
      ? (!!h.draft_branch && !!currentRule?.draft_branch && h.action === "change")
      : !!h.draft_branch;
    if (run("UPDATE v3_handoffs SET state = 'claimed', payload = NULL, draft_branch = ?, claimed_at = ?, seq = ? WHERE id = ? AND state = 'deliverable' AND held = 0 AND expires_at > ?",
      +draftBranch, now, nextSeq(), h.id, now) !== 1) throw wrongState();
    markStorageCleanup(sql);
    return { ...view(handoff(ws, id, now), p.user.id, now), draft_branch: draftBranch, payload: body };
  });
  notifyRelayChange({ workspaceId: ws, userIds: participants });
  return res;
}

// ---- what a device or a page reads ----

/** The device's own workspaces: paired for them, still a member, and not a viewer. */
export const deviceWorkspaces = (p: DevicePrincipal) => all<{ ws_id: string }>(`SELECT g.ws_id FROM v2_device_grants g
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
  const expired = await tx(() => expireLiveHandoffs(sql, Date.now(), user));
  if (expired > 0) notifyRelayChange({ userIds: [user] });
  return expired;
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

/** The browser's page for one workspace: what is waiting for this person, the links they made that nobody has answered,
 *  what a pause is holding, and their rules. */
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
    requests: rows.map((h) => view(h, user, now)), links: openLinks(ws, user, now), rules: listPersonRules({ user }, ws),
    people: people.map((u) => ({ id: u.id, label: personLabel(u) })),
    computer: takingComputer(ws, user),
    computers: all<{ name: string; key_id: string; key_alg: ApprovalKeyAlg; assurance: ApprovalAssurance }>(
      `SELECT d.name, k.key_id, k.key_alg, k.assurance FROM v3_approval_keys k JOIN v2_devices d ON d.id = k.device_id
       WHERE k.user_id = ? AND d.revoked_at IS NULL ORDER BY d.name, d.id LIMIT 50`,
      user,
    ),
  };
}

/** The teammate requests that wait for this person's answer, the oldest first; none where this server has them off. */
export function waitingHandoffs(user: string, ws: string) {
  try {
    needLiveRelay();
  } catch {
    return [];
  }
  return all<{ id: string; sender_id: string; action: RelayAction; summary: string; created_at: number }>(
    "SELECT id, sender_id, action, summary, created_at FROM v3_handoffs WHERE ws_id = ? AND recipient_id = ? AND state = 'pending_consent' AND expires_at > ? ORDER BY created_at, id",
    ws,
    user,
    Date.now(),
  );
}

export const newCorrelationId = () => randomBytes(18).toString("base64url");
