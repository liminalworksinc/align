import { deviceAuth, idParam, readJson, route } from "@/lib/v2/http";
import { ingestStamps } from "@/lib/v2/stamps";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (Bearer) { stamps: [...] }: an idempotent batch from the device that shares the session, at most 100 and 64 KB.
export const POST = route<{ ws: string; key: string }>(async (req, params) => {
  const dev = await deviceAuth(req);
  const pp = enter(dev, idParam(params.ws, ID_RE));
  return ingestStamps(pp, dev, idParam(params.key, SESSION_KEY_RE), await readJson(req, 64 * 1024));
});
