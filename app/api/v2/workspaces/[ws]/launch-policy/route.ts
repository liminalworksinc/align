import { badRequest } from "@/lib/v2/errors";
import { eitherAuth, idParam, readJson, requireRecentSignIn, route, webWrite } from "@/lib/v2/http";
import { getLaunchPolicy, updateLaunchPolicy } from "@/lib/v2/launch-policy";
import { ID_RE } from "@/lib/v2/validate";
import { enter, need } from "@/lib/v2/workspaces";

// GET /api/v2/workspaces/:ws/launch-policy (Bearer device token or browser cookie): read the workspace launch policy.
export const GET = route<{ ws: string }>(async (req, { ws }) => {
  const pp = enter(await eitherAuth(req), idParam(ws, ID_RE));
  return Response.json(getLaunchPolicy(pp), { headers: { "cache-control": "private, no-store" } });
});

// PUT /api/v2/workspaces/:ws/launch-policy (browser cookie, workspace owners with a sign-in from the last 15 minutes):
// update the optional workspace launch policy. Never accepts device tokens or MCP tokens.
export const PUT = route<{ ws: string }>(async (req, { ws }) => {
  const p = await webWrite(req);
  const pp = enter(p, idParam(ws, ID_RE));
  need(pp, "workspace.manage");
  requireRecentSignIn(p, "change the workspace launch policy");
  const contentType = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw badRequest("Send launch policy updates as application/json");
  }
  const body = await readJson(req, 16 * 1024);
  if (Object.keys(body).length === 0) {
    throw badRequest("Send a non-empty JSON object to update the launch policy");
  }
  return updateLaunchPolicy(pp, body);
});
