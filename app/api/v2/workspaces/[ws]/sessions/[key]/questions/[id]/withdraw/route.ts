import { badRequest } from "@/lib/v2/errors";
import { deviceAuth, idParam, readJson, route } from "@/lib/v2/http";
import { QUESTION_ID_RE, withdrawQuestion } from "@/lib/v2/questions";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (Bearer), empty body: the asker takes back their waiting question.
export const POST = route<{ ws: string; key: string; id: string }>(async (req, params) => {
  const dev = await deviceAuth(req);
  const pp = enter(dev, idParam(params.ws, ID_RE));
  if (Object.keys(await readJson(req, 256)).length) throw badRequest("Withdrawing takes no body.");
  return withdrawQuestion(pp, dev, idParam(params.key, SESSION_KEY_RE), idParam(params.id, QUESTION_ID_RE));
});
