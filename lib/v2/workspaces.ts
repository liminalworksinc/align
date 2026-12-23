import { all, audit, get, LIVE_WS, run, sql, tx } from "./db";
import { softDeleteWorkspace } from "./core.mts";
import { admitCreation, checkMemberCap, checkRestoreCaps, precheckCreation } from "./creation";
import { V2Error, badRequest, conflict, forbidden, notFound } from "./errors";
import { newId, nowIso, secretToken, sha256hex } from "./ids";
import { hasInviteSetting, isOwnerNow, usableInviteIds } from "./invite-policy";
import { authorize, type Action, type PodRole, type PolicyObject, type PolicyPrincipal, type WsRole } from "./policy";
import type { Principal, WebPrincipal } from "./http";
import { config } from "../config";
import { hasQuestions, workspaceAsksOwners } from "./questions-store";
import { event } from "./events";
import { take } from "./limits";
import { addWorkspaceToDevices, liveDevicesOf } from "./devices";
import { deleteMemberSessions, onMemberRemoved, turnOffNames } from "./lifecycle";
import { cancelDeparture, noteDeparture, personName, RESTORE_DAYS } from "./retention";
import { workspaceSteering, writeSteering } from "./steering";
import { oneLine, type Body } from "./validate";
import { closeLiveHandoffsFor } from "./v3-relay-retention.mts";
import { notifyRelayChange } from "./relay/wakeup";

// Workspaces, members, invites and teams. Teams are stored as pods (v2_pods, pod_ ids); every response, message and
// audit action says "team". The /pods routes remain as aliases of /teams.

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/** The policy principal for this caller in this workspace. A device sees only the workspaces it was granted. */
export function principalIn(p: Principal, wsId: string): PolicyPrincipal {
  const granted = p.kind === "web" || p.grants.has(wsId);
  return granted ? memberPrincipal(wsId, p.user.id) : { userId: p.user.id, wsId, wsRole: null, pods: new Map() };
}

/** The policy principal of a person in a workspace, as on the web (no device grant involved): what they may do there
 *  now. Used to check what another person may do (lib/v2/requests.ts: whether a session's owner may bind a goal). */
export function memberPrincipal(wsId: string, userId: string): PolicyPrincipal {
  const m = get<{ role: WsRole }>(`SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ? AND ${LIVE_WS("ws_id")}`, wsId, userId);
  const pods = new Map<string, PodRole>();
  if (m) for (const r of all<{ pod_id: string; role: PodRole }>("SELECT pod_id, role FROM v2_pod_members WHERE ws_id = ? AND user_id = ?", wsId, userId)) pods.set(r.pod_id, r.role);
  return { userId, wsId, wsRole: m?.role ?? null, pods };
}

/** authorize() or throw its 403/404. */
export function need(p: PolicyPrincipal, action: Action, obj: PolicyObject = { kind: "workspace" }) {
  const d = authorize(p, action, obj);
  if (!d.ok) throw new V2Error(d.status, d.code, d.message);
}

/** The principal for a workspace route, after checking the workspace is visible (404 otherwise). */
export function enter(p: Principal, wsId: string): PolicyPrincipal {
  const pp = principalIn(p, wsId);
  need(pp, "workspace.read");
  return pp;
}

export function workspacesFor(p: Principal) {
  const rows = all<{ id: string; name: string; role: WsRole }>(
    "SELECT w.id, w.name, m.role FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? WHERE w.deleted_at IS NULL ORDER BY w.name, w.id",
    p.user.id,
  ).filter((w) => p.kind === "web" || p.grants.has(w.id));
  return rows.map((w) => ({
    ...w,
    teams: all<{ id: string; name: string; role: PodRole }>(
      "SELECT p.id, p.name, pm.role FROM v2_pods p JOIN v2_pod_members pm ON pm.pod_id = p.id AND pm.user_id = ? WHERE p.ws_id = ? ORDER BY p.name",
      p.user.id,
      w.id,
    ),
  }));
}

/** For a device: the workspaces its person is a member of that this device was not given (names they already see), so
 *  the CLI can point to the Devices page grant instead of saying "unknown workspace" (E2E-AGENT cycle 6). */
export function otherWorkspacesFor(p: Principal) {
  if (p.kind !== "device") return [];
  return all<{ id: string; name: string }>(
    "SELECT w.id, w.name FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? WHERE w.deleted_at IS NULL ORDER BY w.name, w.id",
    p.user.id,
  ).filter((w) => !p.grants.has(w.id));
}

/** A new workspace owned by the caller. When hosted it must pass the creation gate (lib/v2/creation.ts): the mode,
 *  the caps, the address, the captcha and, in `codes` mode, a creation code spent in the same transaction. `seed`,
 *  when given, fills it in that transaction too (the sample workspace). */
export async function createWorkspace(req: Request, p: WebPrincipal, name: string, code: string | null, seed?: (wsId: string, at: string) => void) {
  const userId = p.user.id;
  take(`ws-create:${userId}`, 10, 60 * 60 * 1000);
  const creator = { id: userId, email: p.user.email, emailVerified: p.emailVerified };
  await precheckCreation(req, creator, code);
  const id = newId("ws");
  const at = nowIso();
  await tx(() => {
    const redeemed = admitCreation(creator, code, id);
    run("INSERT INTO v2_workspaces (id, name, created_by, created_at, is_sample) VALUES (?, ?, ?, ?, ?)", id, name, userId, at, seed ? 1 : 0);
    run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", id, userId, at);
    audit(id, userId, "workspace.created", id, at);
    if (redeemed) event("code_redeemed", { ws: id, user: userId, at });
    event("workspace_created", { ws: id, user: userId, props: { kind: seed ? "sample" : "blank" }, at });
    seed?.(id, at);
  });
  return { id, name, role: "owner" as const };
}

export function canReviewGoalList(pp: PolicyPrincipal) {
  return authorize(pp, "workspace.review_goals", { kind: "workspace" }).ok &&
    get<{ is_sample: number | null }>("SELECT is_sample FROM v2_workspaces WHERE id = ?", pp.wsId)?.is_sample === 0;
}

const hasHandoffInvitesTable = () => !!get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'v3_handoff_invites'");

export function workspaceDetail(pp: PolicyPrincipal) {
  const ws = hasInviteSetting()
    ? get<{ id: string; name: string; created_at: string; steering: "off" | "on"; members_may_send_handoff_invites: number }>(
        "SELECT id, name, created_at, steering, members_may_send_handoff_invites FROM v2_workspaces WHERE id = ?",
        pp.wsId,
      )
    : get<{ id: string; name: string; created_at: string; steering: "off" | "on"; members_may_send_handoff_invites?: number }>(
        "SELECT id, name, created_at, steering FROM v2_workspaces WHERE id = ?",
        pp.wsId,
      );
  if (!ws) throw notFound();
  const members = all<{ id: string; name: string; email: string; role: WsRole }>(
    "SELECT u.id, u.name, u.email, m.role FROM v2_members m JOIN ba_user u ON u.id = m.user_id WHERE m.ws_id = ? ORDER BY u.name, u.id",
    pp.wsId,
  );
  const teams = all<{ id: string; name: string }>(`SELECT id, name FROM v2_pods WHERE ws_id = ?${hasTeamArchive() ? " AND archived_at IS NULL" : ""} ORDER BY name, id`, pp.wsId).map((pod) => ({
    ...pod,
    my_role: pp.pods.get(pod.id) ?? null,
    members: all<{ id: string; name: string; role: PodRole }>(
      "SELECT u.id, u.name, pm.role FROM v2_pod_members pm JOIN ba_user u ON u.id = pm.user_id WHERE pm.pod_id = ? ORDER BY u.name",
      pod.id,
    ),
  }));
  return {
    workspace: {
      id: ws.id,
      name: ws.name,
      created_at: ws.created_at,
      steering: ws.steering,
      agent_questions: workspaceAsksOwners(ws.id),
      members_may_send_handoff_invites: Boolean(ws.members_may_send_handoff_invites),
    },
    role: pp.wsRole,
    me: pp.userId,
    members,
    teams,
    /** Teams an owner archived, for the owners who can bring them back. null: this server can't archive teams yet. */
    archived_teams: !hasTeamArchive() ? null : pp.wsRole !== "owner" ? [] : all<{ id: string; name: string; archived_at: string }>("SELECT id, name, archived_at FROM v2_pods WHERE ws_id = ? AND archived_at IS NOT NULL ORDER BY name, id", pp.wsId),
    can_review_goals: canReviewGoalList(pp),
  };
}

/** PATCH { name?, steering?, agent_questions?, members_may_send_handoff_invites? } (owners): rename the workspace, turn
 *  steering on or off (lib/v2/steering.ts), let agents ask goal owners (lib/v2/questions.ts), and/or let members invite
 *  people from outside (lib/v2/invite-policy.ts). At least one of them; all in one tx. */
export async function updateWorkspace(pp: PolicyPrincipal, b: Body) {
  need(pp, "workspace.manage");
  if (b.name === undefined && b.steering === undefined && b.agent_questions === undefined && b.members_may_send_handoff_invites === undefined) {
    throw badRequest("Send name, steering, agent_questions or members_may_send_handoff_invites");
  }
  // A one-line name, cleaned as a device name is: one of only invisible characters or marks is blank (E2E-WEB cycle 13 W8).
  const name = b.name === undefined ? undefined : oneLine(b, "name", 100);
  let handoffInvites: boolean | undefined;
  if (b.members_may_send_handoff_invites !== undefined) {
    if (typeof b.members_may_send_handoff_invites !== "boolean") {
      throw badRequest("members_may_send_handoff_invites must be true or false");
    }
    if (!hasInviteSetting()) {
      throw new V2Error(503, "relay_schema_unavailable", "This setting is not available on this server yet. Only owners can invite people from outside.");
    }
    handoffInvites = b.members_may_send_handoff_invites;
  }
  const questions = b.agent_questions;
  if (questions !== undefined) {
    if (typeof questions !== "boolean") throw badRequest("agent_questions must be true or false");
    if (!hasQuestions()) throw new V2Error(503, "questions_schema_unavailable", "This setting is not available on this server yet. Agents don't ask goal owners here.");
  }
  const at = nowIso();
  let was = "";
  const steering = await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    was = get<{ name: string }>("SELECT name FROM v2_workspaces WHERE id = ?", pp.wsId)!.name;
    if (name !== undefined && name !== was) {
      run("UPDATE v2_workspaces SET name = ? WHERE id = ?", name, pp.wsId);
      audit(pp.wsId, pp.userId, "workspace.renamed", pp.wsId, at);
    }
    if (handoffInvites !== undefined) {
      run("UPDATE v2_workspaces SET members_may_send_handoff_invites = ? WHERE id = ?", +handoffInvites, pp.wsId);
      audit(pp.wsId, pp.userId, handoffInvites ? "workspace.handoff_invites_enabled" : "workspace.handoff_invites_disabled", pp.wsId, at);
    }
    if (questions !== undefined && questions !== workspaceAsksOwners(pp.wsId)) {
      run("UPDATE v2_workspaces SET agent_questions = ? WHERE id = ?", +questions, pp.wsId);
      audit(pp.wsId, pp.userId, questions ? "workspace.agent_questions_on" : "workspace.agent_questions_off", pp.wsId, at);
    }
    return b.steering === undefined ? workspaceSteering(pp.wsId) : writeSteering(pp, b.steering, at);
  });
  const row = hasInviteSetting()
    ? get<{ name: string; members_may_send_handoff_invites: number }>("SELECT name, members_may_send_handoff_invites FROM v2_workspaces WHERE id = ?", pp.wsId)!
    : get<{ name: string; members_may_send_handoff_invites?: number }>("SELECT name FROM v2_workspaces WHERE id = ?", pp.wsId)!;
  return {
    id: pp.wsId,
    name: row.name,
    was,
    steering,
    agent_questions: workspaceAsksOwners(pp.wsId),
    members_may_send_handoff_invites: Boolean(row.members_may_send_handoff_invites),
  };
}

/** Soft delete (softDeleteWorkspace in lib/v2/core.mts, the one deletion path, shared with account deletion and
 *  `align-admin workspaces delete`): the workspace is unreachable to everyone at once (404 everywhere, devices stop
 *  syncing it, its connected AI apps are revoked). Its owners can restore it for 30 days; then the retention job
 *  purges every row (purgeWorkspace in lib/v2/core.mts). */
export async function deleteWorkspace(pp: PolicyPrincipal) {
  need(pp, "workspace.manage");
  await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    softDeleteWorkspace(sql, pp.wsId, pp.userId, nowIso());
  });
}

const restoreUntil = (deletedAt: string) => new Date(Date.parse(deletedAt) + RESTORE_DAYS * DAY_MS).toISOString();

/** Deleted workspaces this person owns that can still be restored, newest first. */
export function deletedWorkspacesFor(userId: string) {
  const since = new Date(Date.now() - RESTORE_DAYS * DAY_MS).toISOString();
  return all<{ id: string; name: string; deleted_at: string }>(
    "SELECT w.id, w.name, w.deleted_at FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? AND m.role = 'owner' WHERE w.deleted_at IS NOT NULL AND w.deleted_at > ? ORDER BY w.deleted_at DESC",
    userId,
    since,
  ).map((w) => ({ ...w, restore_until: restoreUntil(w.deleted_at) }));
}

/** A deleted workspace the caller owns and can still restore, else 404 (a live workspace is 409 not_deleted). */
export function deletedWorkspaceOwnedBy(userId: string, wsId: string) {
  const w = get<{ id: string; name: string; deleted_at: string | null }>(
    "SELECT w.id, w.name, w.deleted_at FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? AND m.role = 'owner' WHERE w.id = ?",
    userId,
    wsId,
  );
  if (!w) throw notFound();
  if (!w.deleted_at) throw conflict("not_deleted", "This workspace is not deleted, so there is nothing to restore.");
  if (Date.parse(restoreUntil(w.deleted_at)) <= Date.now()) throw notFound();
  return { id: w.id, name: w.name };
}

/** An owner restores a deleted workspace within its window: everything is as it was, except connected AI apps (revoked
 *  at deletion), and members' devices sync it again. Hosted, it counts toward the caps again, so a restore that would
 *  pass ALIGN_MAX_WORKSPACES or the restorer's ALIGN_MAX_OWNED_WORKSPACES is refused (409 workspace_cap or
 *  owned_workspace_cap). */
export async function restoreWorkspace(userId: string, wsId: string) {
  const w = deletedWorkspaceOwnedBy(userId, wsId);
  checkRestoreCaps(userId);
  const at = nowIso();
  await tx(() => {
    deletedWorkspaceOwnedBy(userId, wsId);
    checkRestoreCaps(userId);
    run("UPDATE v2_workspaces SET deleted_at = NULL WHERE id = ?", wsId);
    audit(wsId, userId, "workspace.restored", wsId, at);
  });
  return { id: w.id, name: w.name, role: "owner" as const };
}

// ---- members: role changes, removal, leaving ----

const LAST_OWNER = "A workspace needs at least one owner. Make someone else an owner first.";
const ownerCount = (wsId: string) => get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND role = 'owner'", wsId)?.n ?? 0;
const memberRole = (wsId: string, userId: string) => get<{ role: WsRole }>("SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ?", wsId, userId)?.role;

/** An owner changes a member's role (their own included, while another owner remains). */
export async function setMemberRole(pp: PolicyPrincipal, userId: string, role: WsRole) {
  need(pp, "workspace.manage");
  if (!memberRole(pp.wsId, userId)) throw notFound();
  const at = nowIso();
  await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    const current = memberRole(pp.wsId, userId);
    if (!current) throw notFound();
    if (current === role) return;
    if (current === "owner" && ownerCount(pp.wsId) <= 1) throw conflict("last_owner", LAST_OWNER);
    run("UPDATE v2_members SET role = ? WHERE ws_id = ? AND user_id = ?", role, pp.wsId, userId);
    if (role === "viewer") {
      turnOffNames(pp.wsId, userId);
      closeLiveHandoffsFor(sql, pp.wsId, userId, pp.userId, Date.now());
    }
    audit(pp.wsId, pp.userId, "member.role_changed", userId, at);
  });
  if (role === "viewer") notifyRelayChange({ workspaceId: pp.wsId, userIds: [userId] });
  return { user_id: userId, role };
}

/** An owner removes a member, or anyone (viewers included) leaves by naming themselves. Their team memberships and
 *  device grants for this workspace end (lib/v2/lifecycle.ts); their goals, sessions and history stay, under their name
 *  for 30 days and then as "Former member #n" (lib/v2/retention.ts). `deleteSessions` deletes their shared sessions in
 *  this workspace now (spend already rolled up stays). */
export async function removeMember(pp: PolicyPrincipal, userId: string, { deleteSessions = false }: { deleteSessions?: boolean } = {}) {
  const leaving = userId === pp.userId;
  if (!leaving) need(pp, "workspace.manage");
  if (!memberRole(pp.wsId, userId)) throw notFound();
  const at = nowIso();
  await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), leaving ? "workspace.read" : "workspace.manage");
    const current = memberRole(pp.wsId, userId);
    if (!current) throw notFound();
    if (current === "owner" && ownerCount(pp.wsId) <= 1) throw conflict("last_owner", LAST_OWNER);
    onMemberRemoved(pp.wsId, userId);
    run("DELETE FROM v2_members WHERE ws_id = ? AND user_id = ?", pp.wsId, userId);
    noteDeparture(pp.wsId, userId, at);
    audit(pp.wsId, pp.userId, leaving ? "member.left" : "member.removed", userId, at);
    if (deleteSessions && deleteMemberSessions(pp.wsId, userId)) audit(pp.wsId, pp.userId, "member.sessions_deleted", userId, at);
  });
  notifyRelayChange({ workspaceId: pp.wsId, userIds: [userId] });
}

// ---- invites (shown as a link to copy; Align sends no email) ----

export async function createInvite(pp: PolicyPrincipal, email: string, role: WsRole, team: { id: string | null; role: PodRole | null } = { id: null, role: null }) {
  need(pp, "workspace.manage");
  if (team.role && !team.id) throw badRequest("team_role needs a team_id");
  if (team.id) openTeam(pp.wsId, team.id);
  const teamId = team.id;
  const teamRole = teamId ? (team.role ?? "member") : null;
  if (role === "viewer" && teamRole === "lead") throw forbidden("viewer_lead", "A viewer can't lead a team. Invite them as a member of it, or with another workspace role.");
  take(`invite-create:${pp.wsId}`, 50, 60 * 60 * 1000);
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw badRequest("Enter an email address");
  if (get("SELECT 1 AS x FROM v2_members m JOIN ba_user u ON u.id = m.user_id WHERE m.ws_id = ? AND lower(u.email) = ?", pp.wsId, e)) {
    throw conflict("already_member", "That person is already a member.");
  }
  checkMemberCap(pp.wsId, true);
  const token = secretToken(32);
  const id = newId("inv");
  const at = nowIso();
  await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    if (teamId) openTeam(pp.wsId, teamId);
    if (get("SELECT 1 AS x FROM v2_members m JOIN ba_user u ON u.id = m.user_id WHERE m.ws_id = ? AND lower(u.email) = ?", pp.wsId, e)) {
      throw conflict("already_member", "That person is already a member.");
    }
    checkMemberCap(pp.wsId, true);
    run(
      "INSERT INTO v2_invites (id, ws_id, token_hash, email, role, team_id, team_role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      pp.wsId,
      sha256hex(token),
      e,
      role,
      teamId,
      teamRole,
      pp.userId,
      at,
      new Date(Date.now() + INVITE_TTL_MS).toISOString(),
    );
    audit(pp.wsId, pp.userId, "invite.created", id, at);
    event("invite_sent", { ws: pp.wsId, user: pp.userId, props: { role }, at });
  });
  return { id, email: e, role, team_id: teamId, team_role: teamRole, path: `/app/invite/${token}`, token };
}

/** Every invite with who made it (`created_by`) and whether it can still be accepted (`usable`: false once accepted or
 *  expired, and while its maker may not invite, lib/v2/invite-policy.ts). */
export function listInvites(pp: PolicyPrincipal) {
  need(pp, "workspace.manage");
  const usable = usableInviteIds(pp.wsId, nowIso());
  return all<{ id: string; email: string; role: WsRole; team_id: string | null; team_name: string | null; team_role: PodRole | null; created_by: string; created_at: string; expires_at: string; accepted_at: string | null }>(
    `SELECT i.id, i.email, i.role, i.team_id, p.name AS team_name, i.team_role, i.created_by, i.created_at, i.expires_at, i.accepted_at
     FROM v2_invites i LEFT JOIN v2_pods p ON p.ws_id = i.ws_id AND p.id = i.team_id WHERE i.ws_id = ? ORDER BY i.created_at DESC`,
    pp.wsId,
  ).map(({ team_name, created_by, ...i }) => ({
    ...i,
    team: i.team_id ? { id: i.team_id, name: team_name ?? "" } : null,
    created_by: { id: created_by, name: memberName(created_by) },
    usable: usable.has(i.id),
  }));
}

export async function deleteInvite(pp: PolicyPrincipal, inviteId: string) {
  need(pp, "workspace.manage");
  const n = await tx(() => {
    const deleted = run("DELETE FROM v2_invites WHERE ws_id = ? AND id = ? AND accepted_at IS NULL", pp.wsId, inviteId);
    if (deleted) audit(pp.wsId, pp.userId, "invite.withdrawn", inviteId, nowIso());
    return deleted;
  });
  if (!n) throw notFound();
}

interface InviteRow {
  id: string;
  ws_id: string;
  email: string;
  role: WsRole;
  team_id: string | null;
  team_role: PodRole | null;
  created_by: string;
  expires_at: string;
  accepted_at: string | null;
}

/** The waiting invite behind this link, else 404. It works only while the owner who made it is still an owner, so
 *  removing or demoting an owner also ends the invites they left behind, in the preview and inside the accepting tx(). */
function inviteByToken(token: string): InviteRow {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw notFound();
  const r = hasHandoffInvitesTable()
    ? get<InviteRow>(
        `SELECT i.id, i.ws_id, i.email, i.role, i.team_id, i.team_role, i.created_by, i.expires_at, i.accepted_at
         FROM v2_invites i
         WHERE i.token_hash = ? AND NOT EXISTS (SELECT 1 FROM v3_handoff_invites hi WHERE hi.invite_id = i.id)`,
        sha256hex(token),
      )
    : get<InviteRow>("SELECT id, ws_id, email, role, team_id, team_role, created_by, expires_at, accepted_at FROM v2_invites WHERE token_hash = ?", sha256hex(token));
  if (!r || r.accepted_at || Date.parse(r.expires_at) <= Date.now()) throw notFound();
  if (!get(`SELECT 1 AS x WHERE ${LIVE_WS("?")}`, r.ws_id) || !isOwnerNow(r.ws_id, r.created_by)) throw notFound();
  return r;
}

/** The preview also lists, for the invited person only, their paired devices that are not revoked (`devices`: id,
 *  name, last seen), so the accept page can offer to give some of them this workspace (owner decision 2026-11-01). */
export function previewInvite(token: string, user: { id: string; email: string }) {
  const r = inviteByToken(token);
  const matches = r.email === user.email.toLowerCase();
  const ws = get<{ name: string }>("SELECT name FROM v2_workspaces WHERE id = ?", r.ws_id);
  const team = r.team_id ? get<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ? AND id = ?", r.ws_id, r.team_id) : undefined;
  return {
    workspace: { id: r.ws_id, name: ws?.name ?? "" },
    role: r.role,
    team: team ?? null,
    team_role: team ? r.team_role : null,
    email_matches: matches,
    invited_email: r.email,
    devices: matches ? liveDevicesOf(user.id).map((d) => ({ id: d.id, name: d.name, last_seen_at: d.last_seen_at ?? d.created_at })) : [],
  };
}

/** 409 already_member (with workspace_id) when this person already accepted this invite and is still a member: a second
 *  tab's Join says so, instead of a bare 404 (Y1). Anyone else, and an invite they accepted before being removed, gets
 *  the invite's usual 404. */
function alreadyJoinedWith(token: string, userId: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return;
  const used = hasHandoffInvitesTable()
    ? get<{ ws_id: string }>(
        `SELECT i.ws_id FROM v2_invites i
         WHERE i.token_hash = ? AND i.accepted_at IS NOT NULL AND i.accepted_by = ?
           AND NOT EXISTS (SELECT 1 FROM v3_handoff_invites hi WHERE hi.invite_id = i.id)`,
        sha256hex(token),
        userId,
      )
    : get<{ ws_id: string }>("SELECT ws_id FROM v2_invites WHERE token_hash = ? AND accepted_at IS NOT NULL AND accepted_by = ?", sha256hex(token), userId);
  if (used && get(`SELECT 1 AS x FROM v2_members WHERE ws_id = ? AND user_id = ? AND ${LIVE_WS("ws_id")}`, used.ws_id, userId)) {
    throw new V2Error(409, "already_member", "You already joined this workspace with this invite, in another tab or window.", { workspace_id: used.ws_id });
  }
}

/**
 * Join by invite. `deviceIds` are paired devices of the person's own (not revoked) that get this workspace too, in the
 * same transaction: a re-invited person's devices lost it when they were removed, and a pairing grants only the
 * workspaces chosen then (owner decision 2026-11-01). Giving a device a workspace is a device grant, so it needs a
 * recent sign-in (`requireRecent` throws 403 reauth_required); another person's, a revoked or an unknown device is 404,
 * and nothing is joined.
 */
export async function acceptInvite(token: string, user: { id: string; email: string }, emailVerified: boolean, deviceIds: string[] = [], requireRecent: () => void = () => undefined) {
  alreadyJoinedWith(token, user.id);
  let r = inviteByToken(token);
  if (r.email !== user.email.toLowerCase()) throw new V2Error(403, "email_mismatch", "This invite is for a different email address");
  // When hosted, the sign-in method (Google, GitHub or an email code) must have verified the address.
  if (config().hosted && !emailVerified) throw new V2Error(403, "email_unverified", "Your sign-in provider has not verified this email address");
  if (deviceIds.length) requireRecent();
  let devices: string[] = [];
  await tx(() => {
    alreadyJoinedWith(token, user.id);
    r = inviteByToken(token);
    if (r.email !== user.email.toLowerCase()) throw new V2Error(403, "email_mismatch", "This invite is for a different email address");
    if (get("SELECT 1 AS x FROM v2_members WHERE ws_id = ? AND user_id = ?", r.ws_id, user.id)) throw conflict("already_member", "You are already a member.");
    checkMemberCap(r.ws_id, false);
    const at = nowIso();
    const updated = hasHandoffInvitesTable()
      ? run(
          `UPDATE v2_invites SET accepted_at = ?, accepted_by = ?
           WHERE id = ? AND accepted_at IS NULL AND expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM v3_handoff_invites hi WHERE hi.invite_id = v2_invites.id)`,
          at,
          user.id,
          r.id,
          at,
        )
      : run("UPDATE v2_invites SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL AND expires_at > ?", at, user.id, r.id, at);
    if (updated !== 1) throw notFound();
    run("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, ?, ?, ?)", r.ws_id, user.id, r.role, at);
    cancelDeparture(r.ws_id, user.id);
    // An invite that names a team joins that team too (a team archived meanwhile is simply skipped).
    if (r.team_id && teamState(r.ws_id, r.team_id) === "open") {
      run("INSERT INTO v2_pod_members (ws_id, pod_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)", r.ws_id, r.team_id, user.id, r.team_role ?? "member", at);
    } else r.team_id = null;
    audit(r.ws_id, user.id, "invite.accepted", r.id, at);
    devices = addWorkspaceToDevices(user.id, r.ws_id, deviceIds, at);
    event("invite_accepted", { ws: r.ws_id, user: user.id, props: { role: r.role }, at });
    // The workspace's second member (once, however many join or leave later).
    if ((get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ?", r.ws_id)?.n ?? 0) >= 2) event("second_member_joined", { ws: r.ws_id, user: user.id, at });
  });
  return { workspace_id: r.ws_id, role: r.role, team_id: r.team_id, device_ids: devices };
}

// ---- teams (stored as pods) ----

/** `lead`: the person who makes the team is its first lead. Without one nobody could set a goal for it. */
export async function createTeam(pp: PolicyPrincipal, name: string, lead: boolean) {
  need(pp, "workspace.manage");
  const id = newId("pod");
  const at = nowIso();
  await tx(() => {
    run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES (?, ?, ?, ?)", id, pp.wsId, name, at);
    audit(pp.wsId, pp.userId, "team.created", id, at);
    if (!lead) return;
    run("INSERT INTO v2_pod_members (ws_id, pod_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', ?)", pp.wsId, id, pp.userId, at);
    audit(pp.wsId, pp.userId, "team.member_set", id, at);
  });
  return { id, name };
}

const hasTeamArchive = () => (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= 45;

export function teamState(wsId: string, podId: string): "open" | "archived" | null {
  const t = get<{ archived_at?: string | null }>(`SELECT ${hasTeamArchive() ? "archived_at" : "NULL AS archived_at"} FROM v2_pods WHERE ws_id = ? AND id = ?`, wsId, podId);
  return t ? (t.archived_at ? "archived" : "open") : null;
}

/** The team is there and takes new goals, members, invites and asks: 404 for none, 409 team_archived for an archived one. */
export function openTeam(wsId: string, podId: string) {
  const state = teamState(wsId, podId);
  if (!state) throw notFound();
  if (state === "archived") throw conflict("team_archived", "This team is archived. Choose another team. A workspace owner can bring it back on the People page.");
}

/** PATCH (owners) { name?, archived? }: rename a team, archive it or bring it back. An archived team leaves every list to
 *  choose from; its goals, members and history stay as they are. */
export async function updateTeam(pp: PolicyPrincipal, podId: string, b: Body) {
  need(pp, "workspace.manage");
  if (b.name === undefined && b.archived === undefined) throw badRequest("Send name or archived");
  const name = b.name === undefined ? undefined : oneLine(b, "name", 100);
  const archived = b.archived;
  if (archived !== undefined && typeof archived !== "boolean") throw badRequest("archived must be true or false");
  if (archived !== undefined && !hasTeamArchive()) throw new V2Error(503, "team_archive_unavailable", "This server can't archive teams yet.");
  return tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    const state = teamState(pp.wsId, podId);
    if (!state) throw notFound();
    const at = nowIso();
    const called = () => get<{ name: string }>("SELECT name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, podId)!.name;
    const was = called();
    if (name !== undefined && run("UPDATE v2_pods SET name = ? WHERE ws_id = ? AND id = ? AND name <> ?", name, pp.wsId, podId, name)) audit(pp.wsId, pp.userId, "team.renamed", podId, at);
    if (archived !== undefined && archived !== (state === "archived")) {
      run("UPDATE v2_pods SET archived_at = ? WHERE ws_id = ? AND id = ?", archived ? at : null, pp.wsId, podId);
      audit(pp.wsId, pp.userId, archived ? "team.archived" : "team.restored", podId, at);
    }
    return { id: podId, name: called(), was, archived: teamState(pp.wsId, podId) === "archived" };
  });
}

function teamInWs(wsId: string, podId: string) {
  if (!teamState(wsId, podId)) throw notFound();
}

export async function setTeamMember(pp: PolicyPrincipal, podId: string, userId: string, role: PodRole) {
  await tx(() => {
    openTeam(pp.wsId, podId);
    const actor = memberPrincipal(pp.wsId, pp.userId);
    need(actor, "pod.manage_members", { kind: "pod", podId });
    // A lead adds and removes members; only a workspace owner makes someone a lead (or changes a lead's role).
    const current = get<{ role: PodRole }>("SELECT role FROM v2_pod_members WHERE pod_id = ? AND user_id = ?", podId, userId);
    if ((role === "lead" || current?.role === "lead") && actor.wsRole !== "owner") throw forbidden("owner_only", "Only a workspace owner can make someone a team lead.");
    const member = get<{ role: WsRole }>("SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ?", pp.wsId, userId);
    if (!member) throw notFound();
    // A viewer can't change anything, so leading a team would give them nothing; the policy refuses them regardless.
    if (role === "lead" && member.role === "viewer") throw forbidden("viewer_lead", "A viewer can't lead a team. Change their workspace role first, or add them as a member.");
    const at = nowIso();
    run(
      "INSERT INTO v2_pod_members (ws_id, pod_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (pod_id, user_id) DO UPDATE SET role = excluded.role",
      pp.wsId,
      podId,
      userId,
      role,
      at,
    );
    audit(pp.wsId, pp.userId, "team.member_set", podId, at);
  });
  return { team_id: podId, user_id: userId, role };
}

export async function removeTeamMember(pp: PolicyPrincipal, podId: string, userId: string) {
  const n = await tx(() => {
    teamInWs(pp.wsId, podId);
    const actor = memberPrincipal(pp.wsId, pp.userId);
    need(actor, "pod.manage_members", { kind: "pod", podId });
    const current = get<{ role: PodRole }>("SELECT role FROM v2_pod_members WHERE pod_id = ? AND user_id = ?", podId, userId);
    if (current?.role === "lead" && actor.wsRole !== "owner" && userId !== pp.userId) throw forbidden("owner_only", "Only a workspace owner can remove a team lead.");
    const deleted = run("DELETE FROM v2_pod_members WHERE ws_id = ? AND pod_id = ? AND user_id = ?", pp.wsId, podId, userId);
    if (deleted) audit(pp.wsId, pp.userId, "team.member_removed", podId, nowIso());
    return deleted;
  });
  if (!n) throw notFound();
}

/** The name to show for a person id in a workspace's rows ("Former member #n" once pseudonymised). */
export function memberName(userId: string): string {
  return personName(userId, get<{ name: string }>("SELECT name FROM ba_user WHERE id = ?", userId)?.name);
}

/** A person as a message to `reader` names them: "you" when they are the reader, so nobody hears their own name in a
 *  refusal or a record ("This request was countered by you", never "… by dave" to dave; c9 W3), else memberName. A
 *  sentence that opens with the person words it for "you" itself ("You declined this request, …"). */
export function nameTo(userId: string, reader: string): string {
  return userId === reader ? "you" : memberName(userId);
}
