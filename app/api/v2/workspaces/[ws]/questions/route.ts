import { idParam, route, webRead } from "@/lib/v2/http";
import { listQuestions } from "@/lib/v2/questions";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (cookie, same site): the agents' questions this person may read, as the goal's owner or the asker.
export const GET = route<{ ws: string }>(async (req, params) => {
  return listQuestions(enter(await webRead(req), idParam(params.ws, ID_RE)));
});
