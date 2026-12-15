import { config } from "../../config";
import { checkMemberCap } from "../creation";
import { audit, get, run, tx } from "../db";
import type { DevicePrincipal, UserRef } from "../devices";
import { V2Error, badRequest, conflict, forbidden, notFound } from "../errors";
import { event } from "../events";
import { newId, nowIso, secretToken, sha256hex } from "../ids";
import { take } from "../limits";
import type { WsRole } from "../policy";
import { cancelDeparture, scheduleOptionalSessionExpiry } from "../retention";
import { inviteeLabel, inviteePerson, personRuleStatement, personSubject, workspaceLabel, type RelayAction } from "../v3-approval.mts";
import { HANDOFF_MAX_MS } from "../v3-relay-retention.mts";
import { memberPrincipal } from "../workspaces";
import { newCorrelationId } from "./handoffs";
import {
  HANDOFF_COLUMNS, MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS, MIN_LIFETIME_MS, OPEN, OUTSTANDING_PER_SENDER,
  PROPOSALS_PER_DAY, account, consumeSigned, device, ensureAccount, heldRefusal, issueGrant, itemOf, liveRule, member,
  needLiveRelay, nextSeq, ref, revokeRuleRow, userRow, type Handoff,
} from "./shared";
import { notifyRelayChange } from "./wakeup";

// Zero-bytes-at-rest shareable handoff invites (/app/h/<token>).
//
// A sender creates a metadata-only invite (action, summary, SHA-256 digest, byte count, <=72h expiry; zero code bytes
// stored on the server) bound 1:1 to a v2_invites row. When the invited recipient authenticates and consents in a
// browser, one atomic SQLite transaction accepts the workspace invite, opts them into v3_relay_accounts, materializes
// the v3_handoffs row, and issues the single-use v3_delivery_grants row bound to the exact payload_digest.
//
// Accepting is all it takes for the sender's computer to upload, and it adds the recipient to the workspace. So a
// computer's token is not enough to make an invite: an agent working there holds it too. The sender signs a one-time
// approval that names the address, the workspace, the kind of request, the exact bytes and this request id.

const HANDOFF_INVITES_SCHEMA = 39;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type HandoffInviteState = "pending" | "accepted" | "expired" | "revoked";

export interface HandoffInviteCaller {
  user: string;
  device?: DevicePrincipal;
}

export interface CreateHandoffInviteInput {
  workspace: string;
  recipientEmail: string;
  action: RelayAction;
  summary: string;
  payloadDigest: string;
  payloadBytes: number;
  expiresAt?: number;
  correlationId?: string;
  senderDeviceId?: string;
  /** What the sender signed in the approval window on their computer. Required when a computer makes the invite. */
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
  members_may_send_handoff_invites: number;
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
            w.name AS workspace_name, w.deleted_at AS ws_deleted_at, w.members_may_send_handoff_invites,
            u.name AS sender_name
     FROM v2_invites i
     JOIN v3_handoff_invites hi ON hi.invite_id = i.id
     JOIN v2_workspaces w ON w.id = hi.ws_id
     LEFT JOIN ba_user u ON u.id = hi.sender_id
     WHERE i.token_hash = ?`,
    sha256hex(token),
  );
}

function inviteState(row: JoinedInviteRow, now: number): HandoffInviteState {
  if (row.accepted_at !== null) return "accepted";
  if (row.expires_at <= now || Date.parse(row.invite_expires_at) <= now) return "expired";
  const senderRole = memberPrincipal(row.ws_id, row.sender_id).wsRole;
  if (!senderRole || senderRole === "viewer") return "revoked";
  if (senderRole !== "owner" && row.members_may_send_handoff_invites !== 1) return "revoked";
  return "pending";
}

/**
 * Create a metadata-only shareable handoff invite (/app/h/<token>).
 * Stores zero code bytes on the server and binds a v2_invites row to a v3_handoff_invites row atomically.
 */
export async function createHandoffInvite(caller: HandoffInviteCaller, input: CreateHandoffInviteInput) {
  needHandoffInvites();
  const ws = input.workspace;
  const senderId = caller.user;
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
  take(`handoff-invite-create:${ws}:${senderId}`, 50, 60 * 60 * 1000);

  const res = await tx(() => {
    const now = Date.now();
    if (caller.device) device(caller.device, ws);
    else member(ws, senderId);

    const workspace = get<{ id: string; name: string; members_may_send_handoff_invites: number }>(
      "SELECT id, name, members_may_send_handoff_invites FROM v2_workspaces WHERE id = ? AND deleted_at IS NULL",
      ws,
    );
    if (!workspace) throw notFound();

    const senderPrincipal = memberPrincipal(ws, senderId);
    if (!senderPrincipal.wsRole || senderPrincipal.wsRole === "viewer") throw notFound();
    if (senderPrincipal.wsRole !== "owner" && workspace.members_may_send_handoff_invites !== 1) {
      throw forbidden("handoff_invites_disabled", "Only workspace owners can send teammate handoff invites in this workspace.");
    }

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
      checkMemberCap(ws, true);
    }

    const expiresAt = input.expiresAt ?? now + HANDOFF_MAX_MS;
    if (expiresAt < now + MIN_LIFETIME_MS || expiresAt > now + HANDOFF_MAX_MS) {
      throw badRequest("The deadline must be between one minute and 72 hours from now.");
    }

    const senderAcc = account(ws, senderId);
    if (senderAcc.held) throw heldRefusal();

    let senderDeviceId: string;
    if (caller.device) {
      if (input.senderDeviceId !== undefined && input.senderDeviceId !== caller.device.deviceId) {
        throw badRequest("The sender device must match the authenticated computer.");
      }
      if (!senderAcc.opted_in) {
        throw forbidden("relay_off", "Turn requests on for this workspace first.");
      }
      senderDeviceId = caller.device.deviceId;
    } else {
      if (!input.senderDeviceId || input.senderDeviceId === "browser") {
        throw badRequest("Choose a paired computer with access to this workspace before sending a handoff invite.");
      }
      const owned = get(
        `SELECT 1 AS x FROM v2_devices d JOIN v2_device_grants g ON g.device_id = d.id
         WHERE d.id = ? AND d.user_id = ? AND g.ws_id = ? AND d.revoked_at IS NULL`,
        input.senderDeviceId,
        senderId,
        ws,
      );
      if (!owned) throw notFound();
      senderDeviceId = input.senderDeviceId;
    }

    // The approval names the request by the id the computer gave it, so a computer has to give one.
    if (caller.device && (input.signed === undefined || input.correlationId === undefined)) {
      throw forbidden("relay_send_not_approved",
        "The sender must approve this invite on their computer. Update Align there, then run `align ask` again.");
    }
    const correlationId = input.correlationId ?? newCorrelationId();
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
    if (!caller.device && !senderAcc.opted_in) {
      run("UPDATE v3_relay_accounts SET opted_in = 1, updated_at = ? WHERE ws_id = ? AND user_id = ?", now, ws, senderId);
    }

    const token = secretToken(32);
    const inviteId = newId("inv");
    const handoffInviteId = ref("hi");
    if (caller.device) {
      const shown = personRuleStatement({
        person: inviteeLabel(recipientEmail), workspace: workspaceLabel(workspace), direction: "send", actions: [input.action], draftBranch: false,
      });
      consumeSigned(caller.device, input.signed, [shown], personSubject(ws, inviteePerson(recipientEmail), "send"),
        itemOf("send", correlationId, { action: input.action, digest: input.payloadDigest, bytes: input.payloadBytes }),
        "once", `invite:${handoffInviteId}`, now);
    }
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
      senderDeviceId,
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
    ...(viewer ? { email_matches: row.invited_email === viewer.email.toLowerCase() } : {}),
  };
}

export interface RespondHandoffInviteInput {
  decision: "accept" | "decline";
  draftBranch?: boolean;
  alwaysAllow?: boolean;
}

/**
 * Authenticated recipient accepts or declines a shareable handoff invite in ONE atomic SQLite transaction.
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
      audit(row.ws_id, user.id, "handoff_invite.declined", row.id, nowIso());
      return { decision: "decline" as const, state: "declined" as const };
    }

    // Fail-closed rechecks on accept: sender must still be an active non-viewer member and allowed by workspace policy.
    const senderRole = memberPrincipal(row.ws_id, row.sender_id).wsRole;
    if (!senderRole || senderRole === "viewer") {
      throw conflict("invite_revoked", "The sender can no longer send requests in this workspace.");
    }
    if (senderRole !== "owner" && row.members_may_send_handoff_invites !== 1) {
      throw forbidden("handoff_invites_disabled", "Only workspace owners can send teammate handoff invites in this workspace.");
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
    const handoffId = ref("ho");
    run(
      `INSERT INTO v3_handoffs(
         id, ws_id, sender_id, recipient_id, sender_device_id, correlation_id,
         action, summary, payload_digest, payload_bytes, reply_to, state,
         sender_authority, sender_rule_id, seq, created_at, expires_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'pending_consent','once',NULL,?,?,?)`,
      handoffId,
      row.ws_id,
      row.sender_id,
      user.id,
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
    };
  });

  notifyRelayChange({ workspaceId: wakeWs, userIds: wakeUsers });
  scheduleOptionalSessionExpiry();
  return res;
}
