import { eitherAuth, idParam, route } from "@/lib/v2/http";
import { lookupStamps } from "@/lib/v2/stamps";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (Bearer or cookie) ?commit=<sha> or ?patch_id=<id>: the goal versions agents had in context when they made that commit.
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await eitherAuth(req), idParam(params.ws, ID_RE));
  return Response.json(lookupStamps(pp, new URL(req.url).searchParams), { headers: { "cache-control": "private, no-store" } });
});
