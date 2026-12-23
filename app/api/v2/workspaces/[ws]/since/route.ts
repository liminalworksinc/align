import { idParam, route, webAuth } from "@/lib/v2/http";
import { sinceVisit } from "@/lib/v2/record";
import { ID_RE, iso } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET /api/v2/workspaces/:ws/since?at=<ISO time>: what other people did here after that time that this person may know of,
// newest first, 100 at most (`more` when there was more): Home's "Since you last looked" (lib/v2/record.ts sinceVisit).
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  return sinceVisit(pp, iso({ at: new URL(req.url).searchParams.get("at") }, "at"));
});
