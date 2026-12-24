import { setShared, shareView } from "@/lib/v2/firebase-share";
import { badRequest } from "@/lib/v2/errors";
import { readJson, route, webAuth, webWrite } from "@/lib/v2/http";
import { str } from "@/lib/v2/validate";

// GET /api/v2/firebase-share (cookie): the workspaces I share through Firebase and everyone's shared records.
// 404 when the Firebase settings are not set.
export const GET = route(async (req) => shareView((await webAuth(req)).user.id));

// PUT /api/v2/firebase-share (cookie) { workspace_id, shared }: turn sharing of one of my workspaces on or off.
export const PUT = route(async (req) => {
  const p = await webWrite(req);
  const b = await readJson(req, 4096);
  if (typeof b.shared !== "boolean") throw badRequest("shared must be true or false");
  await setShared(p.user.id, str(b, "workspace_id", 100), b.shared);
  return shareView(p.user.id);
});
