import { idParam, route, webRead } from "@/lib/v2/http";
import { getQuestion, QUESTION_ID_RE } from "@/lib/v2/questions";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (cookie, same site): one question, for the goal's owner or the asker. 404 to everyone else, as for an unknown id.
export const GET = route<{ ws: string; id: string }>(async (req, params) => {
  return getQuestion(enter(await webRead(req), idParam(params.ws, ID_RE)), idParam(params.id, QUESTION_ID_RE));
});
