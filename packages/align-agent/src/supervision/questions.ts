// The supervisor's side of a question to a goal's owner: the calls `align sync` makes over the private socket
// (question-client.ts). It opens the question, hands over the owner's answer, reads whether the answer was delivered,
// and closes it.
import { stmt } from "./db/open.ts";
import type { Handler } from "./daemon.ts";
import { answerDelivery, closeOwnerQuestion, handOverAnswer, openOwnerQuestion, SteerError, type OwnerAnswer, type OwnerQuestion } from "./engine/mailbox.ts";
import { readBody, sendJson } from "./http-io.ts";
import { MAX_IDS, type QuestionState } from "./question-client.ts";

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const time = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

export function questionRoute(steering: boolean): Handler {
  return async (req, res, url, ctx) => {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    let b: Record<string, unknown>;
    try {
      b = JSON.parse((await readBody(req)).toString("utf8"));
    } catch {
      return sendJson(res, 400, { error: "bad_request" });
    }
    const bad = () => sendJson(res, 400, { error: "bad_request" });
    if (!b || typeof b !== "object") return bad();
    const { db } = ctx;
    try {
      switch (url.pathname.slice("/questions/".length)) {
        case "read": {
          const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => text(x, 80)).slice(0, MAX_IDS) : []);
          const answers = Object.fromEntries(ids(b.directive_ids).flatMap((id) => {
            const m = answerDelivery(db, id);
            return m ? [[id, m.status]] : [];
          }));
          const questions = Object.fromEntries(ids(b.question_ids).flatMap((id) => {
            const q = stmt(db, "SELECT status, expires_at FROM escalations WHERE question_id = ?").get(id) as { status: string; expires_at: number } | undefined;
            return q ? [[id, { ...q }]] : [];
          }));
          const session = text(b.session_id, 200) && !!stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(b.session_id);
          return sendJson(res, 200, { steering, session, answers, questions } satisfies QuestionState);
        }
        case "open":
          if (!text(b.question_id, 80) || !text(b.session_id, 200) || !text(b.question, 4000) || !time(b.expires_at)) return bad();
          return sendJson(res, 200, { escalation_id: openOwnerQuestion(db, b as unknown as OwnerQuestion) });
        case "answer":
          if (!text(b.question_id, 80) || !text(b.directive_id, 80) || !["continue", "defer", "dismiss"].includes(String(b.action)) || !text(b.owner, 200) || !text(b.goal_title, 400)
            || !text(b.body, 4000) || (b.expires_at !== undefined && !time(b.expires_at))) return bad();
          return sendJson(res, 200, handOverAnswer(db, b as unknown as OwnerAnswer));
        case "close":
          if (!text(b.question_id, 80) || (b.request_id !== undefined && !text(b.request_id, 80))) return bad();
          return sendJson(res, 200, { closed: closeOwnerQuestion(db, b.question_id, (b.request_id as string | undefined) ?? null) });
        default:
          return sendJson(res, 404, { error: "not found" });
      }
    } catch (e) {
      if (e instanceof SteerError) return sendJson(res, 409, { error: e.code });
      throw e;
    }
  };
}
