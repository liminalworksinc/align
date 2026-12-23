import { idParam, readJson, route, webWrite } from "@/lib/v2/http";
import { ID_RE } from "@/lib/v2/validate";
import { enter, updateTeam } from "@/lib/v2/workspaces";

// PATCH /api/v2/workspaces/:ws/teams/:team (owners) { name?, archived? }: rename a team, archive it, or bring it back.
export const PATCH = route<{ ws: string; team: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  return updateTeam(pp, idParam(params.team, ID_RE), await readJson(req, 4096));
});
