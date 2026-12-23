"use client";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, Btn, Err, Field, Input, Loading, Note, Pill, scrollToLinkedSection, sentence, TextArea, useAction, useApi, when } from "./kit";
import { Panel, StatusPill, type StatusKind } from "./ds";
import { ForesightPanel } from "./ds/foresight";
import { NoticeBox, useNotice, type Notice } from "./notice";
import type { Me } from "./server";
import { targetsOutOfDateLine } from "./b/model";
import { COUNTER_SAME_AS_PROPOSAL } from "@/lib/v2/change-words.mts";
import type { Goal, Reallocation, WsDetail } from "./types";

// Target changes on the Alignments page (lib/v2/reallocations.ts): proposals to change the target share of agent time
// of one or more goals at once. Each goal's approval set approves its part; once every goal is approved, someone who
// may launch for all of them launches it (or "not yet"), and only then do the goals get new versions and their agents
// get the new targets. A launch is confirmed first, with what it would do (lib/v2/foresight.ts): which agents get it and
// which proposals it puts out of date.

const pctOr = (v: number | null) => (v === null ? "no target" : `${v}%`);
/** A person as the reader hears them: "you" for themself, as change requests say it (c9 W3), never their own name. */
const said = (p: { id: string; name: string } | null, me: string) => (!p ? "someone" : p.id === me ? "you" : p.name);
const names = (l: { id: string; name: string }[], me: string) => l.map((p) => said(p, me)).join(", ");
/** Closed: nothing more can happen to it, so a goal not approved in it needs nobody (c9 W7). */
const closed = (r: Reallocation) => r.state === "rejected" || r.state === "withdrawn" || r.state === "superseded";

// LIM-2472 (stream R): the state as a word and a shape (ds StatusPill), in the product's own words; launched is cerulean.
const STATE_KIND: Partial<Record<string, StatusKind>> = { pending: "pending", countered: "countered", approved: "approved", rejected: "declined" };

const STATE_WORDS: Record<Reallocation["state"], string> = {
  pending: "Waiting for approval",
  countered: "Approver suggested other targets",
  approved: "Approved",
  rejected: "Declined",
  withdrawn: "Withdrawn",
  superseded: "Out of date",
};
type Launching = "approve_and_launch" | "launch";

function launchLine(r: Reallocation, me: string) {
  if (r.state === "superseded") return `Out of date. ${targetsOutOfDateLine(r.out_of_date, me)} It never reached agents. Propose it again if it still applies.`;
  if (r.state !== "approved") return null;
  if (r.launch === "launched") return `Launched by ${said(r.launch_decided_by, me)}, ${when(r.launch_decided_at)}. Agents on these goals have the new targets at their next prompt or tool call.`;
  if (r.launch === "not_yet") return `Approved, not launched yet: ${said(r.launch_decided_by, me)} decided not yet. Agents still have the old targets.`;
  return "Approved, waiting for launch. Agents still have the old targets.";
}

/** What a decision recorded, for its "Recorded: …" line (W2, as change requests confirm every decision). `after` is
 *  the proposal as the server answered. */
function recordedLine(action: string, r: Reallocation, after: Reallocation | null): string {
  const allApproved = after?.state === "approved";
  switch (action) {
    case "approve":
      return allApproved
        ? `Recorded: you approved revision ${r.revision}. Every goal in it is approved; agents keep the old targets until someone launches it.`
        : `Recorded: you approved revision ${r.revision} for the goals you decide on. Other goals in it still need an approval.`;
    case "approve_and_launch":
      return `Recorded: you approved revision ${r.revision} and launched it. Agents on these goals have the new targets at their next prompt or tool call.`;
    case "launch":
      return "Recorded: you launched the new targets. Agents on these goals have them at their next prompt or tool call.";
    case "not_yet":
      return "Recorded: you decided not yet. Agents keep the old targets until someone launches the new ones.";
    case "counter":
      return `Recorded: you suggested other targets to ${r.requester.name}. They accept them, then they can be approved.`;
    case "accept_counter":
      return allApproved ? "Recorded: you accepted the suggested targets. Every goal in it is approved; agents keep the old targets until someone launches it." : "Recorded: you accepted the suggested targets. They wait for approval again.";
    case "reject":
      return "Recorded: you declined these targets. The goals keep their targets.";
    case "withdraw":
      return "Recorded: you withdrew your proposal. The goals keep their targets.";
    default:
      return "Recorded.";
  }
}

/** The launches being confirmed on this page: the target change's id, and its list key at the time. The item remounts when
 *  somebody else decides on it meanwhile. */
const confirming = new Map<string, string>();

/** What somebody else did while this person was at the confirm step, said where the step was. */
function changedMeanwhile(r: Reallocation, me: string): Notice | null {
  const was = confirming.get(r.id);
  if (!was || was === targetChangeKey(r)) return null;
  const did = (p: { id: string; name: string } | null, what: string) => `${said(p, me).replace(/^(you|someone)$/, (w) => (w === "you" ? "You" : "Someone"))} ${what} this target change meanwhile.`;
  const line =
    r.state === "withdrawn" ? did(r.requester, "withdrew")
    : r.state === "rejected" ? did(r.rejected_by, "declined")
    : r.launch === "launched" ? did(r.launch_decided_by, "launched")
    : r.state === "superseded" ? "This target change went out of date meanwhile."
    : "Someone decided on this target change meanwhile: here it is as it stands now.";
  return { kind: "stale", text: `${line} Nothing was sent.` };
}

export function TargetChange({ ws, r, me, onDone }: { ws: string; r: Reallocation; me: Me; onDone: () => void }) {
  const act = useAction();
  const [launching, setLaunching] = useState<Launching | null>(null);
  const confirm = useRef<HTMLDivElement | null>(null);
  const choices = useRef<HTMLDivElement | null>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (launching) confirm.current?.focus();
    else if (opened.current) choices.current?.querySelector("button")?.focus();
    opened.current = !!launching;
  }, [launching]);
  const [countering, setCountering] = useState(false);
  const [values, setValues] = useState<string[]>(r.targets.map((t) => (t.target_share === null ? "" : String(t.target_share))));
  // A counter asking for exactly the proposal's targets is refused (approve instead), so it is never sent (W5).
  const sameAsProposal = values.every((v, i) => (v.trim() === "" ? null : Number(v)) === r.targets[i].target_share);
  const [note, setNote] = useState("");
  // The item is keyed by its revision, state and launch, so a decision remounts it: the notice outlives that.
  const [notice, setNotice] = useNotice(`reallocation:${r.id}`);
  const [meanwhile, setMeanwhile] = useState(() => changedMeanwhile(r, me.id));
  const key = targetChangeKey(r);
  useEffect(() => {
    if (launching) confirming.set(r.id, key);
    else confirming.delete(r.id);
  }, [launching, r.id, key]);
  const base = `/api/v2/workspaces/${ws}/reallocations/${r.id}`;
  const visible = r.targets.every((t) => t.goal);
  /** Send a decision on the revision on screen: "Recorded: …" when it is, "Not recorded. <why>" when the server refuses
   *  it (a 409 reloads, to show the proposal as it is now). Every decision names the revision, so a Decline or Withdraw
   *  on an older view is refused instead of recorded against a counter the person never saw (c10 C10-2). */
  const decide = (action: string, body: Record<string, unknown> = {}, after?: () => void) =>
    void act.run(async () => {
      setNotice(null);
      setMeanwhile(null);
      confirming.delete(r.id);
      try {
        const out = await api<Reallocation>(`${base}/${action}`, { body: { ...body, revision: r.revision } });
        setNotice({ kind: "done", text: recordedLine(action, r, out ?? null) });
        after?.();
        onDone();
      } catch (e) {
        const conflict = e instanceof ApiError && e.status === 409;
        if (launching && !conflict) confirming.set(r.id, key); // still at the step
        if (!(e instanceof ApiError)) throw e;
        setNotice({ kind: "refused", text: `Not recorded. ${sentence(e.message)}${conflict ? "" : " Nothing changed."}` });
        if (conflict) onDone();
      }
    });
  const doIt = decide;
  const putOff = r.state === "approved" && r.launch === "not_yet";
  const line = launchLine(r, me.id);
  const reason = r.history.find((h) => h.revision === 1)?.note ?? null;
  const counterNote = [...r.history].reverse().find((h) => h.revision > 1 && h.author.id !== r.requester.id && h.note) ?? null;
  return (
    <li className="py-3" id={`target-change-${r.id}`} ref={scrollToLinkedSection} data-reallocation={r.id}>
      {(meanwhile ?? notice) && <NoticeBox notice={(meanwhile ?? notice)!} />}
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="min-w-0 text-[15px] font-semibold text-(--text-1)">{r.requester.id === me.id ? "You" : r.requester.name} proposed new targets</span>
        {putOff ? (
          <StatusPill kind="held" label="Approved, launch put off" size="s" />
        ) : STATE_KIND[r.state] ? (
          <StatusPill kind={STATE_KIND[r.state]!} label={STATE_WORDS[r.state]} size="s" />
        ) : (
          <Pill>{STATE_WORDS[r.state]}</Pill>
        )}
        {r.launch === "launched" && <StatusPill kind="launched" label="Launched" size="s" />}
        <span className="text-[13px] text-(--text-3)">
          revision {r.revision} · {when(r.updated_at)}
        </span>
      </div>
      <ul className="text-[15px]">
        {r.targets.map((t, i) => (
          <li key={i} className="break-words">
            <bdi>{t.goal ? t.goal.title : "A goal you can't see"}</bdi>: {t.goal ? `${pctOr(t.from_share)} → ${pctOr(t.target_share)}` : "changes"}
            {t.goal &&
              (t.approved ? (
                <span className="text-(--text-3)"> (approved by {said(t.approved_by, me.id)})</span>
              ) : (
                !closed(r) && <span className="text-(--text-3)"> (needs one of: {names(t.approvers, me.id) || "nobody yet"})</span>
              ))}
          </li>
        ))}
      </ul>
      {/* The requester's reason (their first revision's note) stays on the card whatever a counter says or leaves out, as a
          change request keeps "<requester>'s reason, as written" next to a counter's note (X3). */}
      {reason && (
        <p className="text-[14px] text-(--text-2)" data-reallocation-reason>
          {r.requester.id === me.id ? "Your" : `${r.requester.name}'s`} reason: “{reason}”
        </p>
      )}
      {counterNote && (
        <p className="text-[14px] text-(--text-2)" data-reallocation-counter-note>
          {counterNote.author.id === me.id ? "Your" : `${counterNote.author.name}'s`} note on revision {counterNote.revision}: “{counterNote.note}”
        </p>
      )}
      {r.state === "rejected" && (
        <p className="text-[14px] text-(--text-2)" data-reallocation-declined>
          Declined by {said(r.rejected_by, me.id)}
          {r.rejection_reason ? <>: “{r.rejection_reason}”</> : "."}
        </p>
      )}
      {line && <p className="text-[14px] text-(--text-2)">{line}</p>}
      <div ref={choices} className="mt-2 flex flex-wrap gap-2" hidden={!!launching}>
        {r.can.approve && (
          <Btn disabled={act.busy} onClick={() => doIt("approve")}>
            Approve (agents switch at launch)
          </Btn>
        )}
        {r.can.approve_and_launch && (
          <Btn kind="secondary" disabled={act.busy} onClick={() => setLaunching("approve_and_launch")}>
            Approve and launch
          </Btn>
        )}
        {r.can.launch && (
          <Btn disabled={act.busy} onClick={() => setLaunching("launch")}>
            Launch
          </Btn>
        )}
        {r.can.not_yet && r.launch !== "not_yet" && (
          <Btn kind="secondary" disabled={act.busy} onClick={() => doIt("not_yet")}>
            Not yet
          </Btn>
        )}
        {r.can.accept_counter && (
          <Btn disabled={act.busy} onClick={() => doIt("accept_counter")}>
            Accept the change
          </Btn>
        )}
        {r.can.counter && visible && (
          <Btn kind="secondary" disabled={act.busy} onClick={() => setCountering((c) => !c)}>
            Suggest other targets
          </Btn>
        )}
        {r.can.reject && (
          <Btn kind="danger" disabled={act.busy} onClick={() => doIt("reject")}>
            Decline
          </Btn>
        )}
        {r.can.withdraw && (
          <Btn kind="secondary" disabled={act.busy} onClick={() => doIt("withdraw")}>
            Withdraw
          </Btn>
        )}
      </div>
      {launching && (
        <div ref={confirm} tabIndex={-1} role="region" aria-label="Confirm the launch" data-target-confirm className="mt-3 flex flex-col gap-2.5 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) p-3 focus:outline-none">
          <p className="text-[15px] font-semibold text-(--text-1)">{launching === "launch" ? "Launch these targets?" : "Approve these targets and launch them?"}</p>
          <ForesightPanel ws={ws} path={base} choice={launching} body={{ revision: r.revision }} />
          <div className="flex flex-wrap gap-2">
            <Btn disabled={act.busy} onClick={() => doIt(launching)}>
              {launching === "launch" ? "Confirm: launch" : "Confirm: approve and launch"}
            </Btn>
            <Btn kind="secondary" disabled={act.busy} onClick={() => setLaunching(null)}>
              Back
            </Btn>
          </div>
        </div>
      )}
      {countering && (
        <form
          className="mt-3 rounded-(--radius-s) border border-(--edge) bg-(--bg-inset) p-3"
          onSubmit={(e) => {
            e.preventDefault();
            decide("counter", { targets: r.targets.map((t, i) => ({ goal_id: t.goal!.id, target_share: values[i].trim() === "" ? null : Number(values[i]) })), note: note || null }, () => setCountering(false));
          }}
        >
          {r.targets.map((t, i) => (
            <Field key={t.goal!.id} label={`${t.goal!.title}: target %`}>
              <Input type="number" min={0} max={100} step={1} value={values[i]} onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))} />
            </Field>
          ))}
          <Field label="Note (optional)">
            <TextArea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {sameAsProposal && (
            <p className="mb-2 text-[14px] text-(--text-2)" data-counter-same>
              {COUNTER_SAME_AS_PROPOSAL}
            </p>
          )}
          <Btn type="submit" disabled={act.busy || sameAsProposal}>
            Send the suggestion
          </Btn>
        </form>
      )}
      <Err>{act.error}</Err>
    </li>
  );
}

export type TargetChanges = { waiting_on_me: Reallocation[]; mine: Reallocation[]; others: Reallocation[] };
/** One target change as a list item, keyed so a decision remounts it (its notice outlives that). */
export const targetChangeKey = (r: Reallocation) => `${r.id}:${r.revision}:${r.state}:${r.launch}`;

/** The target changes that don't wait on this person (the page lists those under "Waiting on you"), and the form that
 *  proposes one. `list`: the page's own read. */
export function TargetChangesCard({ ws, me, detail, list }: { ws: string; me: Me; detail: WsDetail | null; list: { data: TargetChanges | null; error: string | null; loading: boolean; reload: () => void } }) {
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const [values, setValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [proposed, setProposed] = useState<Notice | null>(null);
  const act = useAction();
  const active = feed.data?.goals.filter((g) => g.status === "active") ?? [];
  const changes = active.filter((g) => (values[g.id] ?? "").trim() !== "" && Number(values[g.id]) !== (g.target_share ?? -1));
  const canPropose = detail && detail.role !== "viewer";
  const waiting = list.data?.waiting_on_me.length ?? 0;
  const all = [...(list.data?.mine ?? []), ...(list.data?.others ?? [])];
  const reload = () => {
    list.reload();
    feed.reload();
  };
  return (
    <section id="target-changes">
      <Panel className="mb-4" title="Target changes">
        <Note>
          A target change moves the share of agent time that one or more goals should get. Someone who can approve for each goal approves its part. Then someone who can launch for every goal launches it, and
          only then do agents on those goals get the new targets.
        </Note>
        {list.loading && <Loading />}
        <Err>{list.error}</Err>
        {list.data && all.length === 0 && <p className="text-[15px] text-(--text-2)">{waiting ? "The ones waiting on you are at the top of this page." : "No target changes yet."}</p>}
        <ul className="divide-y divide-(--line)">
          {all.map((r) => (
            <TargetChange key={targetChangeKey(r)} ws={ws} r={r} me={me} onDone={reload} />
          ))}
        </ul>
        {canPropose && active.length > 0 && (
          <form
            className="mt-4 border-t border-(--line) pt-4"
            onSubmit={(e) => {
              e.preventDefault();
              const n = changes.length;
              setProposed(null);
              void act.run(
                () => api(`/api/v2/workspaces/${ws}/reallocations`, { body: { targets: changes.map((g) => ({ goal_id: g.id, target_share: Number(values[g.id]) })), note: note || null } }),
                () => {
                  setProposed({ kind: "done", text: `Recorded: you proposed new targets for ${n === 1 ? "1 goal" : `${n} goals`}. Someone who can approve for each goal decides on its part.` });
                  setValues({});
                  setNote("");
                  reload();
                },
              );
            }}
          >
            <h3 className="mb-2 text-[15px] font-semibold text-(--text-1)">Propose new targets</h3>
            {proposed && <NoticeBox notice={proposed} />}
            <div className="grid gap-2 sm:grid-cols-2">
              {active.map((g) => (
                <Field key={g.id} label={`${g.title} (now ${g.target_share === null || g.target_share === undefined ? "no target" : `${g.target_share}%`})`}>
                  <Input type="number" min={0} max={100} step={1} placeholder="unchanged" aria-label={`New target for ${g.title}`} value={values[g.id] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [g.id]: e.target.value }))} />
                </Field>
              ))}
            </div>
            <Field label="Why (optional)">
              <TextArea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            <Btn type="submit" disabled={act.busy || changes.length === 0}>
              Propose {changes.length || ""} {changes.length === 1 ? "change" : "changes"}
            </Btn>
            <Err>{act.error}</Err>
          </form>
        )}
      </Panel>
    </section>
  );
}
