"use client";
import Link from "next/link";
import { useState } from "react";
import type { AnswerAction, QuestionView } from "@/lib/v2/questions";
import { api, ApiError, Btn, Err, Field, Pill, Select, sentence, TextArea, useAction, useApi, when } from "../../../_ui/kit";
import { EvidenceLabel, Panel, type EvidenceKind } from "../../../_ui/ds";
import { useLiveReload } from "../../../_ui/live";
import { NoticeBox, useNotice } from "../../../_ui/notice";
import type { Goal } from "../../../_ui/types";

// "Agents asking" (LIM-2505): when an agent's work may conflict with a limit of its goal, its machine asks the goal's
// owner once, and the owner answers here. A question holds ids, counts and times only: the limit's text is the goal's
// own, and nothing the agent wrote, no file name and no path is on this page, because the server has none. Each line
// says what Align knows and how; a receipt says something arrived, never that the agent followed it.

const LIMIT_WORD: Record<QuestionView["limit"]["type"], string> = { must: "Must", must_not: "Must not", out_of_scope: "Out of scope" };
const EVIDENCE_WORD: Record<QuestionView["evidence"], string> = {
  tool: "a tool the agent ran",
  git: "the session's changes in git",
  file: "a file the session changed",
  model: "the person's own model check",
  example: "wording like the limit's example",
  wording: "wording in the agent's replies",
};
const ANSWER_WORD: Record<AnswerAction, string> = { continue: "Continue", steer: "Steer", switch_goal: "Switch goal", defer: "Defer", dismiss: "Dismiss finding" };
const CLOSED_WORD: Record<NonNullable<QuestionView["closed_reason"]>, string> = {
  timed_out: "Nobody answered in time.",
  limit_removed: "The goal no longer has this limit.",
  goal_closed: "The goal was achieved or dropped.",
  epoch_ended: "The session left this goal, or stopped sharing.",
  owner_left: "The goal's owner left the workspace.",
  asker_withdrew: "The person whose agent asked took the question back.",
};
const TONE: Record<QuestionView["state"], "violet" | "amber" | "green" | "neutral"> = { open: "violet", deferred: "amber", answered: "green", dismissed: "neutral", expired: "neutral", superseded: "neutral", withdrawn: "neutral" };
const NOTE_MAX = 280;

const count = (n: number, one: string) => `${n >= 99 ? "99 or more" : n} ${one}${n === 1 ? "" : "s"}`;

type FactLine = { kind: EvidenceKind | null; text: string };
/** What is known about a question, one line for each fact, none worked out from another. */
function facts(q: QuestionView, me: string): FactLine[] {
  const owner = q.goal.owner.id === me ? "you" : q.goal.owner.name;
  const asker = q.asker.id === me ? "Your" : `${q.asker.name}'s`;
  const open = q.state === "open" || q.state === "deferred";
  const out: FactLine[] = [
    { kind: "reported", text: `${asker} machine reported a possible conflict` },
    q.owner_seen_at ? { kind: "receipt", text: `Shown to ${owner}, ${when(q.owner_seen_at)}` } : { kind: "unobserved", text: `Not yet shown to ${owner}` },
  ];
  if (!q.answer) return open && q.goal.owner.id !== me ? [...out, { kind: null, text: `Waiting for ${owner}, not yet answered` }] : out;
  const by = q.answer.by.id === me ? "You" : q.answer.by.name;
  out.push({ kind: null, text: `${by} answered: ${ANSWER_WORD[q.answer.action]}, ${when(q.answer.at)}` });
  const got = q.answer_status?.receipts ?? [];
  const has = (state: string, auto = false) => got.some((r) => r.state === state && r.auto_accepted === auto);
  out.push(got.length ? { kind: "receipt", text: "Answer received by the machine" } : { kind: "unobserved", text: "Answer sent, not yet received" });
  const person = q.asker.id === me ? "you" : q.asker.name;
  if (has("applied")) out.push({ kind: "receipt", text: "Answer put in front of the agent" });
  if (has("declined")) out.push({ kind: "reported", text: `Declined by ${person}` });
  else if (has("accepted")) out.push({ kind: "reported", text: `Accepted by ${person}` });
  else if (has("accepted", true)) out.push({ kind: "reported", text: "Delivered to the agent, not declined" });
  if (q.answer.request_id) out.push(q.asked_again_at ? { kind: "reported", text: `Reported again after the answer, ${when(q.asked_again_at)}` } : { kind: "unobserved", text: "Nothing later reported about this limit" });
  return out;
}

function QuestionCard({ ws, q, me, goals, onDone }: { ws: string; q: QuestionView; me: string; goals: Goal[]; onDone: () => void }) {
  const act = useAction();
  const [form, setForm] = useState<"steer" | "switch_goal" | null>(null);
  const [note, setNote] = useState("");
  const [target, setTarget] = useState("");
  const [notice, setNotice] = useNotice(`question:${q.id}`);
  const others = goals.filter((g) => g.id !== q.goal.id && g.status === "active");
  const answer = (action: AnswerAction) =>
    act.run(async () => {
      setNotice(null);
      const extra = action === "steer" ? { note: note.trim() || null } : action === "switch_goal" ? { note: note.trim() || null, target_goal_id: target } : {};
      try {
        await api(`/api/v2/workspaces/${ws}/questions/${q.id}/answer`, { body: { action, ...extra } });
        setForm(null);
        setNote("");
      } catch (e) {
        // Refused in the server's words: another request still waits on this goal, or the question closed meanwhile.
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
        setNotice({ kind: "refused", text: `Not recorded. ${sentence(e.message)}` });
      }
      onDone();
    });
  const s = q.stretch;
  return (
    <div className="mb-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4 last:mb-0" data-question={q.id} data-state={q.state}>
      {notice && <NoticeBox notice={notice} />}
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words text-[15px] font-semibold text-(--text-1)">{q.asker.id === me ? "Your agent asked" : `${q.asker.name}'s agent asked`}</span>
        <Pill tone={TONE[q.state]}>{q.state}</Pill>
        {q.goal.title && (
          <Link href={`/app/w/${ws}/goals/${q.goal.id}`} className="inline-flex min-h-[28px] min-w-0 items-center break-words text-[14px] font-medium text-(--accent-text) underline-offset-2 hover:underline max-sm:min-h-[44px]">
            {q.goal.title}
          </Link>
        )}
      </div>
      <p className="text-[15px] text-(--text-1)">
        {q.reason === "after_answer" ? "Its work may conflict with this limit again, after an earlier answer." : "Its work may conflict with this limit of the goal."}
      </p>
      <blockquote className="my-2 border-l-2 border-(--edge) pl-3 text-[15px] break-words text-(--text-1)">
        <strong>{LIMIT_WORD[q.limit.type]}</strong>
        {q.limit.text ? ` “${q.limit.text}”` : ""}
      </blockquote>
      <p className="text-[14px] text-(--text-2)">
        Seen in {EVIDENCE_WORD[q.evidence]}: {count(s.turns, "turn")}, {count(s.findings, "finding")}
        {s.files === null ? "" : `, ${count(s.files, "file")}`}. {when(s.first_at)}
        {s.last_at === s.first_at ? "" : ` to ${when(s.last_at)}`}, goal version {q.goal.version}.
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {facts(q, me).map((f) => (
          <li key={f.text} className="flex flex-wrap items-center gap-2 text-[14px] text-(--text-2)">
            {f.kind && <EvidenceLabel kind={f.kind} size="s" />}
            <span className="min-w-0 break-words">{f.text}</span>
          </li>
        ))}
      </ul>
      {q.closed_reason && <p className="mt-2 text-[14px] text-(--text-2)">{CLOSED_WORD[q.closed_reason]}</p>}
      {(q.state === "open" || q.state === "deferred") && <p className="mt-2 text-[13px] text-(--text-3)">The agent keeps working meanwhile. This question closes {when(q.expires_at)}.</p>}
      {q.can.withdraw && (
        <p className="mt-1 text-[13px] text-(--text-3)">
          To take it back, type <code>::align question withdraw</code> in the session.
        </p>
      )}
      {q.can.answer && (
        <>
          <div className="mt-3 flex flex-wrap gap-2">
            <Btn disabled={act.busy} onClick={() => void answer("continue")}>
              Continue
            </Btn>
            <Btn kind="secondary" disabled={act.busy} onClick={() => setForm(form === "steer" ? null : "steer")}>
              Steer
            </Btn>
            <Btn kind="secondary" disabled={act.busy} onClick={() => setForm(form === "switch_goal" ? null : "switch_goal")}>
              Switch goal
            </Btn>
            {q.state === "open" && (
              <Btn kind="secondary" disabled={act.busy} onClick={() => void answer("defer")}>
                Defer
              </Btn>
            )}
            <Btn kind="secondary" disabled={act.busy} onClick={() => void answer("dismiss")}>
              Dismiss finding
            </Btn>
          </div>
          {form && (
            <div className="mt-3 rounded-(--radius-m) border border-(--edge) p-3">
              <p className="mb-2 text-[14px] text-(--text-2)">
                {form === "steer"
                  ? "Asks the session to plan again within the goal. The new plan takes effect when its developer accepts it."
                  : "Asks the session to move to another goal. It moves only when its developer accepts, and this goal does not change."}
              </p>
              {form === "switch_goal" && (
                <Field label="Move it to">
                  <Select value={target} onChange={(e) => setTarget(e.target.value)}>
                    <option value="">Pick a goal</option>
                    {others.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.title}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label="Note (optional; shown to the developer and the agent, quoted)" hint="People who can read this goal's requests can read it too.">
                <TextArea value={note} rows={2} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
              </Field>
              <Btn disabled={act.busy || (form === "switch_goal" && !target)} onClick={() => void answer(form)}>
                {form === "steer" ? "Send steer" : "Send switch goal"}
              </Btn>
            </div>
          )}
        </>
      )}
      <Err>{act.error}</Err>
    </div>
  );
}

/** The panel, only for someone with a question to read: the owner of a goal one is about, or the person whose session
 *  asked. Everyone else sees nothing here, not an empty panel. */
export function AgentsAsking({ ws, me, goals }: { ws: string; me: string; goals: Goal[] }) {
  const d = useApi<{ questions: QuestionView[] }>(`/api/v2/workspaces/${ws}/questions`);
  useLiveReload(ws, ["questions"], d.reload);
  const questions = d.data?.questions ?? [];
  if (!questions.length) return null;
  return (
    <Panel className="mb-4" title="Agents asking">
      {questions.map((q) => (
        <QuestionCard key={q.id} ws={ws} q={q} me={me} goals={goals} onDone={d.reload} />
      ))}
    </Panel>
  );
}

/** The workspace switch, for its owners: off until one of them turns it on. */
export function AgentQuestionsSetting({ ws, on, onDone }: { ws: string; on: boolean; onDone: () => void }) {
  const act = useAction();
  return (
    <Panel className="mb-4" title="Questions from agents">
      <p className="mb-2 text-[14px] text-(--text-2)">
        When an agent&apos;s work may conflict with a limit of its goal, its machine can ask the goal&apos;s owner once. The question says which limit, when, and how many turns and files. It holds nothing the agent wrote, no file names and no paths.
        Each person also turns this on for their own machine with <code>align config questions on</code>.
      </p>
      <label className="flex min-h-[44px] items-center gap-2 text-[14px] text-(--text-1)">
        <input
          type="checkbox"
          name="agent-questions"
          className="size-4 shrink-0 accent-(--accent-text)"
          checked={on}
          disabled={act.busy}
          onChange={(e) => {
            const next = e.target.checked;
            void act.run(() => api(`/api/v2/workspaces/${ws}`, { method: "PATCH", body: { agent_questions: next } }), onDone);
          }}
        />
        <span>Agents may ask goal owners</span>
      </label>
      <Err>{act.error}</Err>
    </Panel>
  );
}
