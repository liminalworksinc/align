import { setSharingInBrowser } from "@/lib/v2/data-sharing";
import { deviceOwnedBy } from "@/lib/v2/devices";
import { notFound } from "@/lib/v2/errors";
import { idParam, readJson, requireRecentSignIn, route, webWrite } from "@/lib/v2/http";
import { ID_RE } from "@/lib/v2/validate";

// PUT /api/v2/devices/:id/data-sharing (cookie) { choice: "results"|"excerpts", enabled }: the device's own person turns
// a kind of sharing on or off. Turning one on needs a sign-in from the last 15 minutes. Turning one off never does.
export const PUT = route<{ id: string }>(async (req, params) => {
  const p = await webWrite(req);
  const id = idParam(params.id, ID_RE);
  if (!deviceOwnedBy(id, p.user.id)) throw notFound();
  const body = await readJson(req, 1024);
  if (body.enabled !== false) requireRecentSignIn(p, "turn on sharing");
  return setSharingInBrowser(id, p.user.id, body);
});
