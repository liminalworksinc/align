import { config } from "../../config";
import { checkMemberCap } from "../creation";
import { all, audit, get, run, tx } from "../db";
import type { DevicePrincipal, UserRef } from "../devices";
import { V2Error, badRequest, conflict, forbidden, notFound } from "../errors";
import { event } from "../events";
import { newId, nowIso, secretToken, sha256hex } from "../ids";
import { inviteApproved, isMemberEmail, mayInviteOutsiders } from "../invite-policy";
import { take } from "../limits";
import type { WsRole } from "../policy";
import { cancelDeparture, scheduleOptionalSessionExpiry } from "../retention";
import { inviteeLabel, inviteePerson, personRuleStatement, personSubject, workspaceLabel, type RelayAction } from "../v3-approval.mts";
import { HANDOFF_MAX_MS } from "../v3-relay-retention.mts";
import { memberPrincipal } from "../workspaces";
import {
  HANDOFF_COLUMNS, MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS, MIN_LIFETIME_MS, OPEN, OUTSTANDING_PER_SENDER,
  PROPOSALS_PER_DAY, account, close, consumeSigned, device, ensureAccount, hasInvites, heldRefusal, issueGrant, itemOf, liveRule,
  member, needLiveRelay, nextSeq, ref, revokeRuleRow, takingComputer, userRow, wrongState, type Handoff,
} from "./shared";
import { notifyRelayChange } from "./wakeup";

// Shareable links for a person (/app/h/<token>). The server has no text of the request until the link is accepted.
//
// A sender creates a metadata-only invite (action, summary, SHA-256 digest, byte count, <=72h expiry) bound 1:1 to a
// v2_invites row. When the invited recipient authenticates and consents in a browser, one atomic SQLite transaction
// accepts the workspace invite, opts them into v3_relay_accounts, materializes the v3_handoffs row, and issues the
// single-use v3_delivery_grants row bound to the exact payload_digest. The sender's computer then uploads the exact
// bytes, and the server keeps them until a computer of the recipient collects them, or until the deadline.
//
// Every invite is made on the sender's computer and carries the sender's signed one-time approval. It names the
// address, the workspace, the kind of request, the exact bytes and this request id. The approval on record is checked
// again when the recipient accepts and when the bytes arrive.
//
// The sender hears how a link ended. A decline leaves a v3_handoffs row that is already denied, so it reaches the
// sender's computer with its next poll, as any other answer does. A link the sender withdrew, or that an owner removed,
// is gone from the sender's own list of links.

const HANDOFF_INVITES_SCHEMA = 39;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type HandoffInviteState = "pending" | "accepted" | "expired" | "revoked";

export interface CreateHandoffInviteInput {
  workspace: string;
  recipientEmail: string;
  action: RelayAction;
  summary: string;
  payloadDigest: string;
  payloadBytes: number;
  expiresAt?: number;
  correlationId?: string;
  /** What the sender signed in the approval window on their computer. */
  signed?: unknown;
}

export interface HandoffInvitePreview {
  id: string;
  workspace_name: string;
  sender_name: string;
  action: RelayAction;
  summary: string;
  payload_bytes: number;
  payload_digest_prefix: string;
  expires_at: number;
  created_at: number;
  state: HandoffInviteState;
  email_matches?: boolean;
  /** Only for the person it is for: they are in the workspace already, so accepting does not make them join. */
  member?: boolean;
}

interface JoinedInviteRow {
  id: string;
  invite_id: string;
  ws_id: string;
  sender_id: string;
  sender_device_id: string;
  correlation_id: string;
  action: RelayAction;
  summary: string;
  payload_digest: string;
  payload_bytes: number;
  expires_at: number;
  created_at: number;
  invited_email: string;
  accepted_at: string | null;
  accepted_by: string | null;
  invite_expires_at: string;
  workspace_name: string;
  ws_deleted_at: string | null;
  sender_name: string | null;
}

/** 404 while the live relay is off; 503 while the database is below migration 39. */
export function needHandoffInvites() {
  needLiveRelay();
  const version = get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0;
  if (version < HANDOFF_INVITES_SCHEMA) {
    throw new V2Error(503, "relay_schema_unavailable", "Shareable handoff links are not available on this server yet.");
  }
}

const ownersInvite = () => forbidden("handoff_invites_disabled",
  "Only owners can invite people from outside this workspace. Ask an owner to invite them, or to let members invite people on the People page.");

/** Sanitized display name for public/preview cards: never exposes an email address. */
function safeSenderName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed || trimmed.includes("@")) return "A workspace member";
  return trimmed;
}

function lookupJoinedInvite(token: string): JoinedInviteRow | undefined {
  if (!TOKEN_RE.test(token)) return undefined;
  return get<JoinedInviteRow>(
    `SELECT hi.id, hi.invite_id, hi.ws_id, hi.sender_id, hi.sender_device_id, hi.correlation_id, hi.action, hi.summary,
            hi.payload_digest, hi.payload_bytes, hi.expires_at, hi.created_at,
            i.email AS invited_email, i.accepted_at, i.accepted_by, i.expires_at AS invite_expires_at,
            w.name AS workspace_name, w.deleted_at AS ws_deleted_at,
            u.name AS sender_name
     FROM v2_invites i
     JOIN v3_handoff_invites hi ON hi.invite_id = i.id
     JOIN v2_workspaces w ON w.id = hi.ws_id
     LEFT JOIN ba_user u ON u.id = hi.sender_id
     WHERE i.token_hash = ?`,
    sha256hex(token),
  );
}

/** The request a link turned into, as it starts: waiting for the recipient, with no bytes. */
function materialize(row: JoinedInviteRow, recipientId: string, now: number): string {
  const id = ref("ho");
  run(
    `INSERT INTO v3_handoffs(
       id, ws_id, sender_id, recipient_id, sender_device_id, correlation_id,
       action, summary, payload_digest, payload_bytes, reply_to, state,
       sender_authority, sender_rule_id, seq, created_at, expires_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'pending_consent','once',NULL,?,?,?)`,
    id,
    row.ws_id,
    row.sender_id,
    recipientId,
    row.sender_device_id,
    row.correlation_id,
    row.action,
    row.summary,
    row.payload_digest,
    row.payload_bytes,
    nextSeq(),
    now,
    row.expires_at,
  );
  return id;
}

function inviteState(row: JoinedInviteRow, now: number): HandoffInviteState {
  if (row.accepted_at !== null) return "accepted";
  if (row.expires_at <= now || Date.parse(row.invite_expires_at) <= now) return "expired";
  const senderRole = memberPrincipal(row.ws_id, row.sender_id).wsRole;
  if (!senderRole || senderRole === "viewer") return "revoked";
  if (!isMemberEmail(row.ws_id, row.invited_email) && !mayInviteOutsiders(row.ws_id, row.sender_id)) return "revoked";
  if (!inviteApproved(row.id)) return "revoked";
  return "pending";
}

/**
 * Create a metadata-only shareable link for a person (/app/h/<token>).
 * Stores zero code bytes on the server and binds a v2_invites row to a v3_handoff_invites row atomically.
 */
export async function createHandoffInvite(p: DevicePrincipal, input: CreateHandoffInviteInput) {
  needHandoffInvites();
  const ws = input.workspace;
  const senderId = p.user.id;
  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(recipientEmail) || recipientEmail.length > 254) {
    throw badRequest("Enter a valid recipient email address.");
  }
  if (input.payloadBytes < 1 || input.payloadBytes > MAX_PAYLOAD_BYTES) {
    throw badRequest("Payload size is out of bounds.");
  }
  if (input.summary.length > MAX_SUMMARY_CHARS) {
    throw badRequest("Summary is too long.");
  }
  const res = await tx(() => {
    const now = Date.now();
    device(p, ws);

    const workspace = get<{ id: string; name: string }>(
      "SELECT id, name FROM v2_workspaces WHERE id = ? AND deleted_at IS NULL",
      ws,
    );
    if (!workspace) throw notFound();

    const senderPrincipal = memberPrincipal(ws, senderId);
    if (!senderPrincipal.wsRole || senderPrincipal.wsRole === "viewer") throw notFound();

    const senderUser = userRow(senderId);
    if (!senderUser) throw notFound();
    if (senderUser.email.toLowerCase() === recipientEmail) {
      throw badRequest("You cannot send a handoff invite to yourself.");
    }

    const existingMember = get<{ role: WsRole }>(
      "SELECT m.role FROM v2_members m JOIN ba_user u ON u.id = m.user_id WHERE m.ws_id = ? AND lower(u.email) = ?",
      ws,
      recipientEmail,
    );
    if (existingMember?.role === "viewer") {
      throw forbidden("viewer_cannot_receive", "Viewers cannot receive handoff requests in this workspace.");
    }
    if (!existingMember) {
      if (!mayInviteOutsiders(ws, senderId)) throw ownersInvite();
      checkMemberCap(ws, true);
    }

    const expiresAt = input.expiresAt ?? now + HANDOFF_MAX_MS;
    if (expiresAt < now + MIN_LIFETIME_MS || expiresAt > now + HANDOFF_MAX_MS) {
      throw badRequest("The deadline must be between one minute and 72 hours from now.");
    }

    const senderAcc = account(ws, senderId);
    if (senderAcc.held) throw heldRefusal();

    if (!senderAcc.opted_in) {
      throw forbidden("relay_off", "Turn requests on for this workspace first.");
    }

    const { signed, correlationId } = input;
    if (signed === undefined || correlationId === undefined) {
      throw forbidden("relay_send_not_approved",
        "The sender must approve this invite on their computer. Update Align there, then run `align ask` again.");
    }
    if (
      get("SELECT 1 AS x FROM v3_handoff_invites WHERE ws_id = ? AND sender_id = ? AND correlation_id = ?", ws, senderId, correlationId) ||
      get("SELECT 1 AS x FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND correlation_id = ?", ws, senderId, correlationId)
    ) {
      throw conflict("relay_conflict", "That request id was already used.");
    }

    const counts = get<{ total: number; open: number }>(
      `SELECT
        ((SELECT COUNT(*) FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND created_at > ?) +
         (SELECT COUNT(*) FROM v3_handoff_invites WHERE ws_id = ? AND sender_id = ? AND created_at > ?)) AS total,
        ((SELECT COUNT(*) FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND state IN (${OPEN}) AND expires_at > ?) +
         (SELECT COUNT(*) FROM v3_handoff_invites hi JOIN v2_invites i ON i.id = hi.invite_id
          WHERE hi.ws_id = ? AND hi.sender_id = ? AND i.accepted_at IS NULL AND hi.expires_at > ?)) AS open`,
      ws, senderId, now - 86_400_000,
      ws, senderId, now - 86_400_000,
      ws, senderId, now,
      ws, senderId, now,
    )!;
    if (counts.open >= OUTSTANDING_PER_SENDER || counts.total >= PROPOSALS_PER_DAY) {
      throw conflict("relay_conflict", "You have too many requests waiting in this workspace. Wait for some to be answered.");
    }

    ensureAccount(ws, senderId, now);

    const token = secretToken(32);
    const inviteId = newId("inv");
    const handoffInviteId = ref("hi");
    const shown = personRuleStatement({
      person: inviteeLabel(recipientEmail), workspace: workspaceLabel(workspace), direction: "send", actions: [input.action], draftBranch: false,
    });
    consumeSigned(p, signed, [shown], personSubject(ws, inviteePerson(recipientEmail), "send"),
      itemOf("send", correlationId, { action: input.action, digest: input.payloadDigest, bytes: input.payloadBytes }),
      "once", `invite:${handoffInviteId}`, now);
    // Counted only once approved, so a refused attempt uses up none of the person's invites.
    take(`handoff-invite-create:${ws}:${senderId}`, 50, 60 * 60 * 1000);
    const at = nowIso();
    const expiresIso = new Date(expiresAt).toISOString();

    run(
      `INSERT INTO v2_invites (id, ws_id, token_hash, email, role, team_id, team_role, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'member', NULL, NULL, ?, ?, ?)`,
      inviteId,
      ws,
      sha256hex(token),
      recipientEmail,
      senderId,
      at,
      expiresIso,
    );
    run(
      `INSERT INTO v3_handoff_invites (
         id, invite_id, ws_id, sender_id, sender_device_id, correlation_id,
         action, summary, payload_digest, payload_bytes, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      handoffInviteId,
      inviteId,
      ws,
      senderId,
      p.deviceId,
      correlationId,
      input.action,
      input.summary,
      input.payloadDigest,
      input.payloadBytes,
      expiresAt,
      now,
    );
    audit(ws, senderId, "invite.created", inviteId, at);
    audit(ws, senderId, "handoff_invite.created", handoffInviteId, at);
    event("invite_sent", { ws, user: senderId, props: { role: "member" }, at });

    return {
      id: handoffInviteId,
      invite_id: inviteId,
      workspace_id: ws,
      correlation_id: correlationId,
      action: input.action,
      summary: input.summary,
      payload_digest: input.payloadDigest,
      payload_bytes: input.payloadBytes,
      expires_at: expiresAt,
      created_at: now,
      token,
      path: `/app/h/${token}`,
    };
  });

  notifyRelayChange({ workspaceId: ws, userIds: [senderId] });
  scheduleOptionalSessionExpiry();
  return res;
}

/**
 * Sanitized metadata preview for /app/h/<token>.
 * Never leaks recipient or sender email addresses and never returns code bytes.
 */
export function previewHandoffInvite(token: string, viewer: Pick<UserRef, "id" | "email"> | null = null): HandoffInvitePreview {
  needHandoffInvites();
  const row = lookupJoinedInvite(token);
  if (!row || row.ws_deleted_at !== null) throw notFound();
  const now = Date.now();
  const state = inviteState(row, now);
  const forViewer = !!viewer && row.invited_email === viewer.email.toLowerCase();
  return {
    id: row.id,
    workspace_name: row.workspace_name,
    sender_name: safeSenderName(row.sender_name),
    action: row.action,
    summary: row.summary,
    payload_bytes: row.payload_bytes,
    payload_digest_prefix: row.payload_digest.slice(0, 12),
    expires_at: row.expires_at,
    created_at: row.created_at,
    state,
    ...(viewer ? { email_matches: forViewer } : {}),
    ...(viewer && forViewer ? { member: !!memberPrincipal(row.ws_id, viewer.id).wsRole } : {}),
  };
}

/** Someone reading or ending their own links: a browser they are signed in to, or one of their paired computers. */
type LinkOwner = { user: string; device?: DevicePrincipal };

/** The links someone made in a workspace that nobody has answered yet, newest first. Never the link itself: only the
 *  computer that made it has that. */
export function openLinks(ws: string, sender: string, now: number) {
  if (!hasInvites()) return [];
  return all<{ id: string; correlation_id: string; email: string; action: RelayAction; summary: string; bytes: number; created_at: number; expires_at: number }>(
    `SELECT hi.id, hi.correlation_id, i.email, hi.action, hi.summary, hi.payload_bytes AS bytes, hi.created_at, hi.expires_at
     FROM v3_handoff_invites hi JOIN v2_invites i ON i.id = hi.invite_id
     WHERE hi.ws_id = ? AND hi.sender_id = ? AND i.accepted_at IS NULL AND hi.expires_at > ? ORDER BY hi.created_at DESC, hi.id LIMIT ?`,
    ws, sender, now, OUTSTANDING_PER_SENDER);
}

export function listHandoffInvites(by: LinkOwner, ws: string) {
  needHandoffInvites();
  if (by.device) device(by.device, ws); else member(ws, by.user);
  return openLinks(ws, by.user, Date.now());
}

/**
 * The sender takes a link back. An unanswered link stops working. One that was accepted already became a request, which
 * is withdrawn while its text has not reached the other computer.
 */
export async function withdrawHandoffInvite(by: LinkOwner, ws: string, id: string) {
  needHandoffInvites();
  const sent = await tx(() => {
    if (by.device) device(by.device, ws); else member(ws, by.user);
    const now = Date.now();
    const link = get<{ invite_id: string; correlation_id: string }>(
      "SELECT invite_id, correlation_id FROM v3_handoff_invites WHERE id = ? AND ws_id = ? AND sender_id = ?", id, ws, by.user);
    if (!link) throw notFound();
    let recipient: string | null = null;
    if (run("DELETE FROM v2_invites WHERE id = ? AND accepted_at IS NULL", link.invite_id) === 1) {
      audit(ws, by.user, "invite.withdrawn", link.invite_id, nowIso());
    } else {
      const request = get<{ id: string; recipient_id: string }>(
        "SELECT id, recipient_id FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND correlation_id = ?", ws, by.user, link.correlation_id);
      if (!request || close(request.id, "withdrawn", by.user, now) !== 1) throw wrongState();
      recipient = request.recipient_id;
    }
    audit(ws, by.user, "handoff_invite.withdrawn", id, nowIso());
    return { recipient };
  });
  notifyRelayChange({ workspaceId: ws, userIds: sent.recipient ? [by.user, sent.recipient] : [by.user] });
  return { id, state: "withdrawn" as const };
}

export interface RespondHandoffInviteInput {
  decision: "accept" | "decline";
  draftBranch?: boolean;
  alwaysAllow?: boolean;
}

/**
 * Authenticated recipient accepts or declines a shareable link for a person (/app/h/<token>) in ONE atomic SQLite transaction.
 * On accept: accepts v2_invites, joins workspace (if not already a member), opts into v3_relay_accounts,
 * materializes v3_handoffs (with draft_branch defaulting true for `change`), and issues the single-use
 * v3_delivery_grants row bound to the exact payload_digest.
 */
export async function respondHandoffInvite(
  token: string,
  user: UserRef,
  emailVerified: boolean,
  input: RespondHandoffInviteInput,
) {
  needHandoffInvites();
  if (!TOKEN_RE.test(token)) throw notFound();

  let wakeWs: string | undefined;
  let wakeUsers: readonly string[] = [];
  const res = await tx(() => {
    const now = Date.now();
    const row = lookupJoinedInvite(token);
    if (!row || row.ws_deleted_at !== null) throw notFound();
    wakeWs = row.ws_id;
    wakeUsers = [row.sender_id, user.id];

    if (row.accepted_at !== null) {
      throw conflict("invite_used", "This handoff invite has already been used.");
    }
    if (row.expires_at <= now || Date.parse(row.invite_expires_at) <= now) {
      throw conflict("invite_expired", "This handoff invite has expired.");
    }
    if (row.invited_email !== user.email.toLowerCase()) {
      throw forbidden("email_mismatch", "This handoff invite is for a different email address.");
    }
    if (config().hosted && !emailVerified) {
      throw forbidden("email_unverified", "Your sign-in provider has not verified this email address.");
    }
    if (row.sender_id === user.id) {
      throw badRequest("You cannot answer your own handoff invite.");
    }

    if (input.decision === "decline") {
      const deleted = run("DELETE FROM v2_invites WHERE id = ? AND accepted_at IS NULL", row.invite_id);
      if (deleted !== 1) throw conflict("invite_used", "This handoff invite has already been used.");
      // Only so that the sender's computer hears the answer: the words go with the link, and none are kept.
      close(materialize({ ...row, summary: "" }, user.id, now), "denied", user.id, now);
      audit(row.ws_id, user.id, "handoff_invite.declined", row.id, nowIso());
      return { decision: "decline" as const, state: "declined" as const };
    }

    // Checked again on accept: the sender must still be a member who is not a viewer, and allowed to invite outsiders
    // if this person is not in the workspace yet.
    const senderRole = memberPrincipal(row.ws_id, row.sender_id).wsRole;
    if (!senderRole || senderRole === "viewer") {
      throw conflict("invite_revoked", "The sender can no longer send requests in this workspace.");
    }
    if (!inviteApproved(row.id)) {
      throw conflict("invite_revoked", "This invite is no longer valid. Ask the sender for a new one.");
    }

    const senderAcc = account(row.ws_id, row.sender_id);
    if (!senderAcc.opted_in) {
      throw conflict("relay_unavailable", "The sender has turned requests off in this workspace.");
    }
    if (senderAcc.held) throw heldRefusal();

    const existingMember = get<{ role: WsRole }>(
      "SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ?",
      row.ws_id,
      user.id,
    );
    if (existingMember?.role === "viewer") {
      throw forbidden("viewer_cannot_receive", "Viewers cannot receive handoff requests in this workspace.");
    }

    const at = nowIso();
    if (!existingMember) {
      if (!mayInviteOutsiders(row.ws_id, row.sender_id)) throw ownersInvite();
      checkMemberCap(row.ws_id, false);
    }

    // 1. Mark v2_invites accepted atomically.
    const updatedInvite = run(
      "UPDATE v2_invites SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL AND expires_at > ?",
      at,
      user.id,
      row.invite_id,
      at,
    );
    if (updatedInvite !== 1) {
      throw conflict("invite_used", "This handoff invite has already been used or expired.");
    }

    // 2. Add recipient to workspace if not already a member.
    if (!existingMember) {
      run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)", row.ws_id, user.id, at);
      cancelDeparture(row.ws_id, user.id);
      if ((get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ?", row.ws_id)?.n ?? 0) >= 2) {
        event("second_member_joined", { ws: row.ws_id, user: user.id, at });
      }
    }

    // 3. Opt recipient into v3_relay_accounts (refuse if paused).
    ensureAccount(row.ws_id, user.id, now);
    if (account(row.ws_id, user.id).held) throw heldRefusal();
    run("UPDATE v3_relay_accounts SET opted_in = 1, updated_at = ? WHERE ws_id = ? AND user_id = ?", now, row.ws_id, user.id);

    // 4. Materialize v3_handoffs in pending_consent (satisfying v3_handoffs_start trigger).
    const draftBranch = row.action === "change" ? (input.draftBranch ?? true) : false;
    const handoffId = materialize(row, user.id, now);

    // Optional standing receive rule if recipient explicitly selected "Always allow".
    let authority: "browser" | "rule" = "browser";
    let ruleId: string | null = null;
    if (input.alwaysAllow) {
      const prior = liveRule(row.ws_id, user.id, row.sender_id, "receive");
      if (prior) revokeRuleRow(prior.id, user.id, now);
      ruleId = ref("pr");
      run(
        `INSERT INTO v3_person_rules(
           id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, created_at
         ) VALUES(?,?,?,?,?,?,?,'browser',?)`,
        ruleId,
        row.ws_id,
        user.id,
        row.sender_id,
        "receive",
        JSON.stringify([row.action]),
        +draftBranch,
        now,
      );
      authority = "rule";
    }

    // 5. Issue single-use v3_delivery_grants bound to exact payload_digest + transition handoff to accepted.
    const h = get<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE id = ?`, handoffId)!;
    const grantId = issueGrant(h, now, { authority, ruleId, draftBranch, actor: user.id });

    audit(row.ws_id, user.id, "invite.accepted", row.invite_id, at);
    audit(row.ws_id, user.id, "handoff_invite.accepted", row.id, at);
    event("invite_accepted", { ws: row.ws_id, user: user.id, props: { role: "member" }, at });

    return {
      decision: "accept" as const,
      workspace_id: row.ws_id,
      handoff_id: handoffId,
      grant_id: grantId,
      state: "accepted" as const,
      action: row.action,
      draft_branch: draftBranch,
      payload_digest: row.payload_digest,
      payload_bytes: row.payload_bytes,
      expires_at: row.expires_at,
      // For the page's next steps: whether this made the person join, which computer is missing, and who to name.
      joined: !existingMember,
      computer: takingComputer(row.ws_id, user.id),
      sender_email: userRow(row.sender_id)?.email ?? null,
    };
  });

  notifyRelayChange({ workspaceId: wakeWs, userIds: wakeUsers });
  scheduleOptionalSessionExpiry();
  return res;
}
