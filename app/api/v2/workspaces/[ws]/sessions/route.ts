import { idParam, route, webAuth } from "@/lib/v2/http";
import { badRequest } from "@/lib/v2/errors";
import { listSessions } from "@/lib/v2/sessions";
import { released } from "@/lib/v2/transfer-release";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (cookie): my shared sessions; for workspace owners also every shared session's alias and state.
// ?limit=<n>: the newest n of each list, with how many there are in all; without it, every one.
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  const limit = new URL(req.url).searchParams.get("limit");
  if (limit !== null && !/^[1-9]\d{0,6}$/.test(limit)) throw badRequest("limit must be a whole number from 1");
  // Whether this server lets a person turn on file names and labels for a session at all.
  return { ...listSessions(pp, limit === null ? null : Number(limit)), names_available: released("activity_names") };
});
