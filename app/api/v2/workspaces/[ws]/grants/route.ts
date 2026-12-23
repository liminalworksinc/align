import { deviceAuth, idParam, readJson, route } from "@/lib/v2/http";
import { requestGrant } from "@/lib/v2/transfer-requests";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (Bearer): permission for one transfer above metadata, for exactly the content its digest names.
export const POST = route<{ ws: string }>(async (req, { ws }) => {
  const dev = await deviceAuth(req);
  return Response.json(await requestGrant(enter(dev, idParam(ws, ID_RE)), dev, await readJson(req, 2048)), {
    status: 201, headers: { "Cache-Control": "private, no-store" },
  });
});
