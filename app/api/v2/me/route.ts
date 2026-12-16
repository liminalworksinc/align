import { deleteAccount } from "@/lib/v2/account";
import { all, audit, run, touchWs, tx } from "@/lib/v2/db";
import { eitherAuth, noContent, readJson, requireRecentSignIn, route, webWrite } from "@/lib/v2/http";
import { nowIso } from "@/lib/v2/ids";
import { oneLine, str } from "@/lib/v2/validate";
import { otherWorkspacesFor, workspacesFor } from "@/lib/v2/workspaces";

// GET /api/v2/me (Bearer or cookie): who this is, the device (Bearer only), and the workspaces in reach; for a device
// also `other_workspaces`, its person's workspaces it was not given ({id, name}; the Devices page gives one).
export const GET = route(async (req) => {
  const p = await eitherAuth(req);
  return {
    user: p.user,
    device: p.kind === "device" ? { id: p.deviceId, name: p.deviceName } : null,
    workspaces: workspacesFor(p),
    ...(p.kind === "device" ? { other_workspaces: otherWorkspacesFor(p) } : {}),
  };
});

// PATCH /api/v2/me (cookie) { name }: update the signed-in person's display name (1..80 chars).
export const PATCH = route(async (req) => {
  const p = await webWrite(req);
  const b = await readJson(req, 4096);
  const name = oneLine(b, "name", 80);
  await tx(() => {
    run("UPDATE ba_user SET name = ? WHERE id = ?", name, p.user.id);
    for (const row of all<{ ws_id: string }>("SELECT ws_id FROM v2_members WHERE user_id = ?", p.user.id)) {
      touchWs(row.ws_id);
    }
    audit(null, p.user.id, "account.name_updated", p.user.id, nowIso());
  });
  const updated = { ...p, user: { ...p.user, name } };
  return {
    user: updated.user,
    device: null,
    workspaces: workspacesFor(updated),
  };
});

// DELETE /api/v2/me (cookie, a sign-in from the last 15 minutes) { email }: delete my account (lib/v2/account.ts).
// 400 when the typed email doesn't match, 403 reauth_required, 409 last_owner.
export const DELETE = route(async (req) => {
  const p = await webWrite(req);
  requireRecentSignIn(p, "delete your account");
  const b = await readJson(req, 4096);
  await deleteAccount(p, str(b, "email", 320));
  return noContent();
});
