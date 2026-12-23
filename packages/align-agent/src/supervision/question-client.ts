// The link between workspace sync and the local supervisor for questions to a goal's owner. The question's state lives in
// the supervisor's ledger (kind `owner_question`). Calls go over the supervisor's private socket only: any other kind of
// socket is refused. This file loads no database, so a sync pass that asks nothing pays nothing for it.
import http from "node:http";
import { isPrivateSocket } from "./endpoint.ts";
import type { OwnerAnswer, OwnerQuestion } from "./engine/mailbox.ts";

const TIMEOUT_MS = 750;
const MAX_REPLY = 64 * 1024;
/** Ids one `read` answers for, at most. */
export const MAX_IDS = 100;

export interface QuestionState {
  /** The supervisor delivers steering messages, so an answer has a way back to the agent. */
  steering: boolean;
  /** It knows the session asked about. */
  session: boolean;
  /** Per directive asked about: `pending`, `delivered`, `cancelled` or `expired`; absent when never handed over. */
  answers: Record<string, string>;
  /** Per question asked about, as the ledger holds it; absent when it has none. */
  questions: Record<string, { status: string; expires_at: number }>;
}

type Calls = {
  read: [{ session_id?: string; directive_ids?: string[]; question_ids?: string[] }, QuestionState];
  open: [OwnerQuestion, { escalation_id: string }];
  answer: [OwnerAnswer, { message_id: string; status: string }];
  close: [{ question_id: string; request_id?: string }, { closed: boolean }];
};

/** One call to the supervisor. `null`: it is not running, not private, or gave no usable answer. A refusal keeps its code. */
export function askSupervisor<K extends keyof Calls>(socketPath: string, call: K, body: Calls[K][0]): Promise<{ ok: Calls[K][1] } | { refused: string } | null> {
  if (!isPrivateSocket(socketPath)) return Promise.resolve(null);
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    const none = () => resolve(null);
    const request = http.request(
      { socketPath, method: "POST", path: `/questions/${call}`, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
      (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("error", none);
        response.on("aborted", none);
        response.on("data", (chunk: string) => {
          raw += chunk;
          if (raw.length > MAX_REPLY) {
            none();
            response.destroy();
          }
        });
        response.on("end", () => {
          try {
            const v = JSON.parse(raw);
            if (response.statusCode === 200) resolve({ ok: v });
            else if (response.statusCode === 409 && typeof v.error === "string") resolve({ refused: v.error });
            else none();
          } catch {
            none();
          }
        });
      },
    );
    request.on("error", none);
    request.end(payload);
  });
}
