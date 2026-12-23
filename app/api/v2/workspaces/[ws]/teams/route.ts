import { badRequest } from "@/lib/v2/errors";
import { idParam, readJson, route, webWrite } from "@/lib/v2/http";
import { ID_RE, oneLine } from "@/lib/v2/validate";
import { createTeam, enter } from "@/lib/v2/workspaces";

// POST /api/v2/workspaces/:ws/teams (owners) { name, lead? }: with lead true the caller is the new team's first lead.
// Also served at /pods (alias).
export const POST = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  const b = await readJson(req, 4096);
  if (b.lead !== undefined && typeof b.lead !== "boolean") throw badRequest("lead must be true or false");
  return Response.json(await createTeam(pp, oneLine(b, "name", 100), b.lead === true), { status: 201 });
});
