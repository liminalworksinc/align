import { badRequest } from "@/lib/v2/errors";
import { previewReallocation } from "@/lib/v2/foresight";
import { idParam, readJson, route, webWrite } from "@/lib/v2/http";
import { assertReallocationAction } from "@/lib/v2/reallocations";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST .../reallocations/:id/preview { action, revision, … } (cookie, body at most 32 KB): what that decision on a target
// change would do, with nothing written and nothing sent, as change-requests/:id/preview does for a change request.
export const POST = route<{ ws: string; id: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  const body = await readJson(req, 32 * 1024);
  if (typeof body.action !== "string") throw badRequest("action is required: the decision to preview");
  const { action, ...rest } = body;
  return previewReallocation(pp, idParam(params.id, ID_RE), assertReallocationAction(action), rest);
});
