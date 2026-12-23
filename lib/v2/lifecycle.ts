import { revokeGrantsFor } from "../oauth/grants";
import { turnOffDeviceChoices } from "./data-sharing";
import { all, run, sql } from "./db";
import { dropPendingGrant } from "./devices";
import { markStorageCleanup } from "./excerpt-retention.mts";
import { nowIso } from "./ids";
import { closeOwnerQuestions } from "./questions-store";
import { endSessions } from "./sessions";
import { deleteOrphanDirectives } from "./retention";
import { closeLiveHandoffsFor } from "./v3-relay-retention.mts";

// What ends when a person stops being a member of a workspace. It runs inside the caller's tx(), so the change and its
// effects commit together. Every route that removes a member (an owner removing them, leaving, deleting an account)
// calls it. Deleting a workspace is softDeleteWorkspace in lib/v2/core.mts, and purging one purgeWorkspace there, both
// shared with the operator script.
//
// Connected AI apps (v2_oauth_grants, lib/oauth/grants.ts) are bound to one person and one workspace: they are revoked
// here explicitly (and by softDeleteWorkspace). The grant's foreign key to v2_members (and v2_workspaces) cascades as
// well, as a backstop.

/** A member was removed or left: their team memberships, their devices' grants and their connected AI apps for this
 *  workspace end, and so do their live shared sessions there (ended_reason member_removed, as a revoked device's end:
 *  no device of theirs can fetch this workspace's directives any more, so nothing could deliver a stop, a resume or a
 *  release, and requests still waiting on them expire). Their goals, sessions and history stay (pseudonymised 30 days
 *  later, lib/v2/retention-core.mts).
 *
 *  What an owner made for others to use needs nothing here: an invite (lib/v2/invite-policy.ts) and a CI reading
 *  credential (lib/v2/readings.ts) are checked against their maker's current role each time they are used, so a removal,
 *  a demotion and an account deletion all end them, including the ones made before that rule. */
export function onMemberRemoved(wsId: string, userId: string) {
  revokeGrantsFor(wsId, userId);
  endSessions(all<{ ws_id: string; session_key: string }>("SELECT ws_id, session_key FROM v2_sessions WHERE ws_id = ? AND user_id = ? AND state <> 'stopped'", wsId, userId), "member_removed", nowIso());
  closeOwnerQuestions(wsId, userId, nowIso()); // agents' questions to them: nobody is left to answer
  // What they chose to share ends too, so someone let back in starts with everything off. Findings and excerpts are
  // chosen for a device, not a workspace, so those go off for each of their devices that had this workspace.
  turnOffNames(wsId, userId);
  for (const d of all<{ id: string }>("SELECT d.id FROM v2_devices d JOIN v2_device_grants g ON g.device_id = d.id WHERE g.ws_id = ? AND d.user_id = ?", wsId, userId)) turnOffDeviceChoices(d.id);
  run("DELETE FROM v2_pod_members WHERE ws_id = ? AND user_id = ?", wsId, userId);
  run("DELETE FROM v2_device_grants WHERE ws_id = ? AND device_id IN (SELECT id FROM v2_devices WHERE user_id = ?)", wsId, userId);
  dropPendingGrant(userId, wsId);
  // Requests between people (the live relay): nothing of theirs stays in flight here, and no rule names them.
  closeLiveHandoffsFor(sql, wsId, userId, userId, Date.now());
}

/** File names are off again for every session this person shares in the workspace: they left, or can no longer share
 *  (made a viewer). Only they can turn them on, in the browser. Inside the caller's tx(). */
export function turnOffNames(wsId: string, userId: string) {
  run("UPDATE v2_sessions SET work_signals = NULL WHERE ws_id = ? AND user_id = ? AND work_signals = 1", wsId, userId);
}

/** Delete a person's shared sessions in one workspace now (their epochs, usage, deliveries and receipts cascade).
 *  Spend already rolled up stays. Returns how many sessions were deleted. */
export function deleteMemberSessions(wsId: string, userId: string): number {
  const n = run("DELETE FROM v2_sessions WHERE ws_id = ? AND user_id = ?", wsId, userId);
  if (n) {
    deleteOrphanDirectives();
    markStorageCleanup(sql);
  }
  return n;
}
