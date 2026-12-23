import { giveGoalTeam } from "@/lib/v2/goal-team";
import { idParam, readJson, route, webWrite } from "@/lib/v2/http";
import { ID_RE, str } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (cookie, the goal's owner) { team_id }: give a goal without a team one of the caller's teams, once.
export const POST = route<{ ws: string; goal: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  return giveGoalTeam(pp, idParam(params.goal, ID_RE), idParam(str(await readJson(req, 4096), "team_id", 64), ID_RE));
});
