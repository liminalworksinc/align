import { deviceAuth, idParam, readJson, route } from "@/lib/v2/http";
import { askQuestion, countQuestionRequest, QUESTION_BODY_MAX } from "@/lib/v2/questions";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// POST (Bearer): this session's agent asks the goal's owner. Every request counts toward the device's limit, so it is
// counted before the body is read.
export const POST = route<{ ws: string; key: string }>(async (req, params) => {
  const dev = await deviceAuth(req);
  const pp = enter(dev, idParam(params.ws, ID_RE));
  const key = idParam(params.key, SESSION_KEY_RE);
  await countQuestionRequest(pp, dev);
  const { status, body } = await askQuestion(pp, dev, key, await readJson(req, QUESTION_BODY_MAX));
  return Response.json(body, { status });
});
