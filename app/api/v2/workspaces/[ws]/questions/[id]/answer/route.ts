import { idParam, readJson, route, webWrite } from "@/lib/v2/http";
import { answerQuestion, QUESTION_ID_RE } from "@/lib/v2/questions";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (cookie, same site) { action, note?, target_goal_id? }: the goal's owner answers.
export const POST = route<{ ws: string; id: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  return answerQuestion(pp, idParam(params.id, QUESTION_ID_RE), await readJson(req, 4096));
});
