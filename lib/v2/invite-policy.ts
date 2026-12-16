import { all, get, LIVE_WS } from "./db";

// Who may invite people from outside a workspace. A person who is already in it is not an outsider: members can always
// send requests to each other.

const hasHandoffInvites = () => !!get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'v3_handoff_invites'");

/** The owners' setting starts with migration 40. On an older schema only owners may invite. */
export const hasInviteSetting = () => (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= 40;

/** An owner may. A member may only while the owners' setting is on. A viewer, or someone who has left, may not. */
export function mayInviteOutsiders(wsId: string, userId: string): boolean {
  const role = get<{ role: string }>("SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ?", wsId, userId)?.role;
  if (role === "owner") return true;
  return role === "member" && hasInviteSetting() &&
    !!get("SELECT 1 AS x FROM v2_workspaces WHERE id = ? AND members_may_send_handoff_invites = 1", wsId);
}

/** Is this address (lowercase) already in the workspace? */
export const isMemberEmail = (wsId: string, email: string) =>
  !!get("SELECT 1 AS x FROM v2_members m JOIN ba_user u ON u.id = m.user_id WHERE m.ws_id = ? AND lower(u.email) = ?", wsId, email);

/** True when the sender's signed approval of this invite is on record. Approvals are kept longer than invites live. */
export const inviteApproved = (id: string) => !!get("SELECT 1 AS x FROM v3_relay_decisions WHERE used_for = ?", `invite:${id}`);

/** Does this address hold an invite that can still be accepted? */
export function hasUsableInvite(email: string, now: string): boolean {
  const invites = all<{ id: string; ws_id: string }>(
    `SELECT id, ws_id FROM v2_invites WHERE email = ? AND accepted_at IS NULL AND expires_at > ? AND ${LIVE_WS("ws_id")}`, email, now);
  if (!invites.length || !hasHandoffInvites()) return invites.length > 0;
  return invites.some((i) => {
    const handoff = get<{ id: string; sender_id: string }>("SELECT id, sender_id FROM v3_handoff_invites WHERE invite_id = ?", i.id);
    return !handoff || (inviteApproved(handoff.id) && mayInviteOutsiders(i.ws_id, handoff.sender_id));
  });
}
