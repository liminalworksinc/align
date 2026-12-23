"use client";
import type { ExpectationView } from "@/lib/v2/expectations";
import { EMPTY_EXPECTATION, ExpectationFields, ExpectationRecord, expectationBody, expectationProblem, expectationValidationMessage, type ExpectationProblem } from "../expectations";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ApiError, api, sentence } from "../kit";
import { RequestPrecedents } from "../precedents";
import { crStatus, outOfDateLine, proposeAgainHref } from "../b/model";
import { CounterInput } from "../propose-change";
import type { ChangeFields, ChangeRequest, Goal } from "../types";
import { hiddenGoals, withHidden } from "@/lib/v2/change-words.mts";
import { changeWaits, launchWaits } from "@/lib/v2/home-core.mts";
import { Compare } from "./compare";
import { DECISION_LINK, DecisionLinks } from "./decision-links";
import { EvidenceLabel } from "./evidence-label";
import { deliveryStatement, hasEvidence } from "./evidence-facts.mts";
import { EvidenceSummary, useDelivery } from "./evidence-summary";
import { FORESIGHT_CHOICES, ForesightPanel, type ForesightChoice } from "./foresight";
import { LaunchReach } from "./launch-reach";
import { StatusPill } from "./status-pill";
import { when } from "@/lib/v2/when.mts";

// Canonical review UI for one change request, shared across the review drawer, decision record, decision page,
// and goal detail page:
//  - ReviewBody: who asked and when, the reason once, the diff (Compare), evidence with its class, what Align recorded
//    about the goal when the revision was written (bound sessions only), and what it waits for and on whom
//    (changeWaits / launchWaits, lib/v2/home-core.mts).
//  - ReviewActions: the real POSTs to …/change-requests/<id>/<action>, offered exactly as the request's `can` flags say
//    for the signed-in person (the server decides; the flags are its answer). One dominant action, then the others.
//    Each choice shows its input, then a confirmation ("Confirm: <choice>") before anything is sent; Launch is the
//    confirmation itself. Before sending, the request is read again: if it changed, nothing is sent. 403/404/409 re-read
//    and say what changed (red); a network failure, 429 or 5xx says to try again (amber).
// Kept from main for its tests: data-decision="<choice title>", data-confirm="<choice>", "Confirm: <title>" buttons,
// data-cr / data-cr-view. Wording: a launch makes a version the launched one; never what agents "are on" or "released".

type Person = { id: string; name: string };
type Choice = "approve_and_launch" | "approve" | "launch" | "not_yet" | "accept_if" | "counter" | "reject" | "accept_counter" | "acknowledge" | "rebase" | "withdraw";

const BTN = "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center whitespace-nowrap rounded-(--radius-s) border px-3 text-[14px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY = `${BTN} border-(--accent) bg-(--accent) text-(--text-on-accent) hover:bg-(--accent-hover)`;
const SECONDARY = `${BTN} border-(--edge) bg-(--bg-raised) text-(--text-1) hover:bg-(--bg-overlay)`;
const FIELD = "min-h-[36px] max-sm:min-h-[44px] w-full rounded-(--radius-s) border border-(--edge) bg-(--bg-inset) px-2.5 py-2 text-[14px] text-(--text-1) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)";
const at = when;
const blank = (s: string) => s.trim() === "";
const crPath = (ws: string, cr: ChangeRequest) => `/api/v2/workspaces/${ws}/goals/${cr.goal.id}/change-requests/${cr.id}`;
const who = (p: Person | null | undefined, me: string) => (!p ? "someone" : p.id === me ? "you" : p.name);
const people = (ps: Person[], me: string) => (ps.length ? ps.map((p) => who(p, me)).join(" or ") : "nobody yet");

// ---------------------------------------------------------------------------------------------------------------------

/**
 * "My proposal came back" (LIM-2472 round 2): for the person who asked, when someone else's move has sent it back to them,
 * the decider's words first, then what they can do, in what Align records. Shown only to the requester:
 *  - a suggested change (countered): accept it, or withdraw. Align records no "keep mine", so the page says the way to
 *    keep their own version is to withdraw and propose it again;
 *  - accepted on a condition not yet confirmed: the condition, then "Confirm the condition is met";
 *  - the goal moved on (pending, behind): update it to the goal's version;
 *  - declined: the reason; a declined request is closed (it can't be withdrawn or revised), so "Propose again" opens the
 *    goal's change form filled in from it;
 *  - out of date (superseded): who changed the goal first and how, and "Propose again".
 * The actions themselves are ReviewActions' (the server's `can` flags), right under the request.
 */
function Returned({ ws, cr, me }: { ws: string; cr: ChangeRequest; me: string }) {
  if (cr.requester.id !== me) return null;
  const rev = cr.revisions.find((r) => r.revision === cr.revision);
  const author = rev?.author && rev.author.id !== me ? rev.author : null;
  const cond = cr.condition && !cr.condition.acknowledged_by && (cr.state === "pending" || cr.state === "approved") ? cr.condition : null;
  let kind: "counter" | "condition" | "behind" | "declined" | "out_of_date" | null = null;
  if (cr.state === "countered") kind = "counter";
  else if (cond) kind = "condition";
  else if (cr.state === "pending" && cr.behind) kind = "behind";
  else if (cr.state === "rejected") kind = "declined";
  else if (cr.state === "superseded") kind = "out_of_date";
  if (!kind) return null;
  const decider = kind === "declined" ? cr.rejected_by : author;
  const words = kind === "declined" ? cr.rejection_reason : kind === "condition" ? cond!.text : kind === "counter" ? rev?.note : null;
  const head =
    kind === "counter"
      ? `${decider?.name ?? "An approver"} suggested a change to your proposal`
      : kind === "condition"
        ? `${decider?.name ?? "An approver"} accepts it if you confirm a condition`
        : kind === "behind"
          ? `The goal moved on to version ${cr.goal.version}`
          : kind === "out_of_date"
            ? cr.approved_by
              ? "Your proposal was approved, then went out of date"
              : "Your proposal went out of date"
            : `${decider?.name ?? "An approver"} declined your proposal`;
  const closed = kind === "out_of_date" && cr.out_of_date?.how === "closed";
  const next =
    kind === "counter"
      ? "You can accept their change, or withdraw your proposal. Align doesn't record keeping your own version: to keep it, withdraw this and propose it again."
      : kind === "condition"
        ? "Confirm the condition is met when it is. Whoever launches it is asked about it too. Align records who confirmed it and when; it doesn't check it."
        : kind === "behind"
          ? `You asked against version ${cr.base_version}. Update it to version ${cr.goal.version} so it can be decided, or withdraw it.`
          : kind === "out_of_date"
            ? `${outOfDateLine(cr, me)} It never reached agents.${closed ? "" : " If it still applies, propose it again on the goal as it is now."}`
            : "A declined proposal is closed. Propose again opens the same change as a new one, which you can edit before you send it.";
  return (
    <section data-returned={kind} aria-label="Your proposal came back" className="flex flex-col gap-2 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-inset) px-3 py-3">
      <h3 className="text-[15px] font-semibold text-(--text-1)">{head}</h3>
      {words && <blockquote dir="auto" className="border-s-2 border-(--line-strong) ps-3 text-[15px] text-(--text-1) [overflow-wrap:anywhere]">{kind === "condition" ? `Accept if: ${words}` : words}</blockquote>}
      <p className="text-[14px] text-(--text-2)">{next}</p>
      {(kind === "declined" || (kind === "out_of_date" && !closed)) && (
        <Link href={proposeAgainHref(ws, cr)} className={`${DECISION_LINK} self-start`} data-propose-again={cr.id}>
          Propose again
        </Link>
      )}
    </section>
  );
}

/** The request itself: everything a reviewer needs before choosing, nothing they don't. */
/** `onDone`: called after an evidence link is added (or refused), to re-read the request; without it the Add evidence
 *  control isn't offered. */
export function ReviewBody({
  ws,
  cr,
  me,
  titleOf = (id) => id,
  onDone,
  embedded = false,
}: {
  ws: string;
  cr: ChangeRequest;
  me: string;
  titleOf?: (id: string) => string;
  onDone?: (report?: NonNullable<ExpectationView["outcome"]>) => void;
  embedded?: boolean;
}) {
  // Add/remove evidence's result lives here, outside the can.add_evidence gate: a refusal re-reads the request, and the new
  // read may no longer allow adding (declined meanwhile), which unmounts the form but must not take its statement along.
  const [evNotice, setEvNotice] = useOneNotice(cr.id, "body");
  const [removing, setRemoving] = useState<string | null>(null);
  const evRef = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    if (evNotice) evRef.current?.focus();
  }, [evNotice]);
  const removeLink = async (id: string) => {
    if (!onDone || removing) return;
    setRemoving(id);
    setEvNotice(null);
    try {
      await api(`${crPath(ws, cr)}/evidence/${id}`, { method: "DELETE" });
      onDone();
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 403 || status === 404 || status === 409) {
        setEvNotice({ kind: "refused", text: `Not recorded. ${sentence((e as Error).message)}` });
        onDone();
      } else {
        setEvNotice({ kind: "retry", text: `Not recorded yet. ${sentence((e as Error).message)} Nothing changed; try again.` });
      }
    } finally {
      setRemoving(null);
    }
  };
  const s = crStatus(cr);
  const current = cr.revisions.find((r) => r.revision === cr.revision) ?? cr.revisions[cr.revisions.length - 1];
  const evidence = cr.revisions.flatMap((r) => r.evidence);
  const waits = changeWaits(cr);
  const launch = launchWaits(cr);
  const n = cr.base_version;
  // Read once: the state line's delivery statement and the evidence summary both use it.
  // On the goal page (embedded), non-approvers do not fetch /value (LIM-2472 defect 4).
  const delivery = useDelivery(ws, embedded && cr.approved_by?.id !== me ? undefined : cr, !embedded);
  // The columns are named by the request's state: what it asks while undecided, what was decided once it is.
  const undecided = cr.state === "pending" || cr.state === "countered";
  const currentLabel = undecided ? `Current (v${n})` : `Version ${n}`;
  const proposedLabel =
    cr.state === "approved"
      ? cr.launch === "launched" && cr.version
        ? `Launched v${cr.version}`
        : "Approved"
      : cr.state === "countered"
        ? `Suggested (revision ${cr.revision})`
        : cr.state === "rejected"
          ? "Declined"
          : cr.state === "withdrawn"
            ? "Withdrawn"
            : cr.state === "superseded"
              ? cr.approved_by
                ? "Approved, never launched"
                : "Out of date"
              : "Proposed";
  const conditionText = cr.condition?.text ?? current?.condition ?? null;
  const conditionClosed = cr.state === "rejected" ? "was declined" : cr.state === "withdrawn" ? "was withdrawn" : cr.state === "superseded" ? "went out of date" : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-4" {...(embedded ? {} : { "data-cr": cr.id, "data-cr-view": "review" })}>
      <Returned ws={ws} cr={cr} me={me} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StatusPill kind={s.kind} label={s.label} size="s" />
        <p className="text-[14px] text-(--text-2)">
          <bdi className="font-medium text-(--text-1)">{who(cr.requester, me) === "you" ? "You" : cr.requester.name}</bdi> asked to change{" "}
          <bdi className="font-medium text-(--text-1)">{cr.goal.title}</bdi> (version {n}) · {at(cr.created_at)}
          {cr.revision > 1 && ` · revision ${cr.revision}`}
        </p>
      </div>
      <DecisionLinks ws={ws} goalId={cr.goal.id} crId={cr.id} here="review" className="-mt-2" />

      {!blank(cr.reason) && (
        <blockquote dir="auto" className="border-s-2 border-(--line-strong) ps-3 text-[15px] text-(--text-1) [overflow-wrap:anywhere]">
          {cr.reason}
        </blockquote>
      )}
      {cr.state === "countered" && current && current.author.id !== cr.requester.id && current.note && cr.requester.id !== me && (
        <p className="text-[14px] text-(--text-2) [overflow-wrap:anywhere]">
          {current.author.id === me ? `Your note on revision ${current.revision}, as written` : `${current.author.name}'s note on revision ${current.revision}, as written`}: “<bdi>{current.note}</bdi>”
        </p>
      )}
      {conditionText && (
        <p className="text-[14px] text-(--text-1)" data-condition={cr.condition?.acknowledged_by ? "acknowledged" : "open"}>
          <span className="font-medium">Accept if:</span> <bdi>{conditionText}</bdi>
          {cr.condition?.acknowledged_by ? (
            <span className="text-(--text-2)">
              {" "}
              · {cr.condition.open_at_launch ? "Launched with this condition still open, then confirmed" : "Confirmed"} by {who(cr.condition.acknowledged_by, me)}, {at(cr.condition.acknowledged_at)}
            </span>
          ) : cr.condition?.open_at_launch ? (
            <span className="text-(--text-2)"> · Launched with this condition still open</span>
          ) : conditionClosed ? (
            <span className="text-(--text-2)"> · Never confirmed: the proposal {conditionClosed}</span>
          ) : (
            <span className="text-(--text-2)"> · Not confirmed yet</span>
          )}
        </p>
      )}

      <ExpectationRecord ws={ws} cr={cr} me={me} onDone={onDone} />
      <Compare before={cr.diff.before} after={cr.diff.after} hidden={cr.diff.hidden_depends_on ?? null} beforeLabel={currentLabel} afterLabel={proposedLabel} titleOf={titleOf} />
      <RequestPrecedents ws={ws} cr={cr} />
      {cr.behind && <p className="text-[14px] text-(--st-pending)">The goal moved on to version {cr.goal.version} since this was asked against version {n}.</p>}
      {cr.dependency_loop && (
        <p className="text-[14px] text-(--text-1)" data-dependency-loop>
          Nobody can {cr.state === "approved" ? "launch" : "approve"} this as it stands. {cr.dependency_loop}
        </p>
      )}
      {cr.dependency_not_visible && (
        <p className="text-[14px] text-(--text-1)" data-dependency-not-visible>
          You can&apos;t {cr.state === "approved" ? "launch" : "approve"} this. {cr.dependency_not_visible}
        </p>
      )}

      <section aria-label="Evidence" className="flex flex-col gap-2">
        <p className="text-[13px] font-medium text-(--text-2)">Evidence</p>
        {delivery.launched && delivery.value === undefined ? (
          <p className="text-[13px] text-(--text-3)">Reading evidence…</p>
        ) : (
          <EvidenceSummary ws={ws} cr={cr} variant="full" value={delivery.launched ? delivery.value : null} sayUnread={false} />
        )}
        {!hasEvidence(cr) && (
          <p className="text-[14px] text-(--text-2)">
            {cr.state === "approved"
              ? cr.approved_without_evidence
                ? "Approved without evidence."
                : `No evidence attached${cr.revision > 1 ? ` to revision ${cr.revision}` : ""}.`
              : cr.state === "pending" || cr.state === "countered"
                ? `No evidence attached${cr.revision > 1 ? ` to revision ${cr.revision}` : ""}. Approving without evidence is recorded as such.`
                : `No evidence attached${cr.revision > 1 ? ` to revision ${cr.revision}` : ""}.`}
          </p>
        )}
        {evidence.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {evidence.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center gap-2 text-[14px]">
                <span data-reported-as={e.reported_as} className="inline-flex">
                  {e.reported_as === "agent-reported" ? <EvidenceLabel kind="reported" size="s" detail="connected app" /> : <EvidenceLabel kind="self" size="s" />}
                </span>
                <a href={e.url} target="_blank" rel="noopener noreferrer" className="max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center text-(--text-1) underline decoration-(--line-strong) underline-offset-2 hover:decoration-(--text-1) [overflow-wrap:anywhere]">
                  {e.label || e.url}
                </a>
                <span className="text-[13px] text-(--text-3)">
                  {who(e.added_by, me)}, revision {e.revision}
                </span>
                {e.can_remove && onDone && (
                  <button
                    type="button"
                    className="text-[13px] text-(--st-declined) underline disabled:opacity-50"
                    disabled={removing === e.id}
                    onClick={() => void removeLink(e.id)}
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {evNotice && <NoticeLine n={evNotice} r={evRef} />}
        {cr.can.add_evidence && onDone && <AddEvidence ws={ws} cr={cr} onDone={onDone} setNotice={setEvNotice} />}
      </section>

      {current?.snapshot && (
        <p className="text-[13px] text-(--text-2)">
          When revision {current.snapshot.revision} was written, {current.snapshot.bound_sessions === 1 ? "1 shared agent" : `${current.snapshot.bound_sessions || "no"} shared agents`} counted toward this goal.
        </p>
      )}

      <p data-waits className="rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2 text-[14px] text-(--text-1)">
        {waits?.next === "rebase" && `Waits on ${people(waits.waiting_on, me)} to update it to version ${cr.goal.version}.`}
        {waits?.next === "resolve_loop" && `Waits on ${people(waits.waiting_on, me)}: nobody can approve it as it stands. ${cr.dependency_loop ?? ""}`}
        {waits?.next === "decide" && `Waits on ${people(waits.waiting_on, me)} to decide.`}
        {waits?.next === "accept_counter" && `Waits on ${people(waits.waiting_on, me)} to accept the suggested change.`}
        {!waits && launch && (
          <>
            {cr.launch === "not_yet" && cr.launch_decided_by && (
              <>
                Not launched yet: {who(cr.launch_decided_by, me)} decided not yet{cr.launch_decided_at ? `, ${at(cr.launch_decided_at)}` : ""}.{" "}
              </>
            )}
            Approval is not launch: version {cr.version ?? cr.goal.version + 1} becomes the launched version only when {people(launch.launchers, me)} launch
            {launch.launchers.length === 1 && launch.launchers[0].id !== me ? "es" : ""} it.
          </>
        )}
        {!waits && !launch && cr.state === "approved" && cr.launch === "launched" && (
          <>
            {cr.approved_by ? `Approved by ${who(cr.approved_by, me)}. ` : ""}
            Launched by {who(cr.launch_decided_by, me)}, {at(cr.launch_decided_at)}: {cr.version === cr.goal.version ? `version ${cr.version} is now the launched version.` : `it became version ${cr.version}. The goal is at version ${cr.goal.version} now.`}
            {delivery.value !== undefined ? ` ${deliveryStatement(cr.version!, delivery.value)}` : ""}
          </>
        )}
        {!waits && !launch && cr.state !== "approved" && cr.state_note}
      </p>
      {cr.state === "rejected" && (
        <p data-declined-line className="text-[14px] text-(--text-2)">
          Declined by {who(cr.rejected_by, me)}
          {cr.decided_at ? `, ${at(cr.decided_at)}` : ""}.
        </p>
      )}
      {/* The reason given shows to the decider and the request's approvers only (founder rulings, PR 68 pass 1 item 17 and
          LIM-2472 60253f95): never to a viewer or someone outside the team. The requester's Returned block quotes it.
          Display only: the server sends it to every reader of the request. */}
      {cr.state === "rejected" && cr.rejection_reason && cr.requester.id !== me && (cr.rejected_by?.id === me || cr.approvers.some((a) => a.id === me)) && (
        <p data-decline-reason className="text-[14px] text-(--text-1) [overflow-wrap:anywhere]">
          Reason: “<bdi>{cr.rejection_reason}</bdi>”
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

/** Below 640px (Tailwind's sm). Server render and first paint say "not a phone". */
const PHONE = "(max-width: 639.98px)";
function usePhone() {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(PHONE);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}
/** Choices whose only text is an optional note: in compact mode on a phone they go straight to a one-row confirmation,
 *  the note behind "Add a note". */
const NOTE_ONLY: Choice[] = ["approve", "approve_and_launch"];

const NO_TEXT: Choice[] = ["launch", "not_yet", "accept_counter", "acknowledge", "rebase", "withdraw"];

/** The choices whose confirmation shows the open condition, to confirm it there. A launch needs an answer either way. */
const LAUNCHES: Choice[] = ["approve_and_launch", "launch"];
const ASKS_CONDITION: Choice[] = [...LAUNCHES, "approve"];

const EVIDENCE_KINDS = { pr: "Pull request", ci_run: "CI run", incident: "Incident", dashboard: "Dashboard", doc: "Doc", other: "Link" } as const;

/** Add a link to the current revision, as main's card does (POST …/evidence {kind, url, label, revision}): shown as
 *  self-reported, never verified. Kept from main for its tests: the "Add evidence" and "Add link" buttons, the
 *  url input, the 120-character label input and the "Link (https)" / "What it shows" labels. Refusals as ReviewActions:
 *  403/404/409 red, then the request is read again; anything else amber, try again. */
function AddEvidence({ ws, cr, onDone, setNotice }: { ws: string; cr: ChangeRequest; onDone: () => void; setNotice: (n: Notice | null) => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<keyof typeof EVIDENCE_KINDS>("pr");
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const https = /^https:\/\//i.test(url.trim());
  const typing = url.trim() !== "" && !https && !"https://".startsWith(url.trim().toLowerCase());
  if (!open)
    return (
      <div>
        <button
          type="button"
          className={SECONDARY}
          onClick={() => {
            setNotice(null);
            setOpen(true);
          }}
        >
          Add evidence
        </button>
      </div>
    );
  return (
    <form
      data-add-evidence
      className="flex flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-3"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (busy || !https || blank(label)) return;
        setBusy(true);
        setNotice(null);
        api(`${crPath(ws, cr)}/evidence`, { body: { kind, url: url.trim(), label: label.trim(), revision: cr.revision } })
          .then(
            () => {
              setNotice({ kind: "done", text: "Recorded: your link was added, shown as self-reported." });
              setOpen(false);
              setUrl("");
              setLabel("");
              onDone();
            },
            (e: Error) => {
              const status = e instanceof ApiError ? e.status : 0;
              if (status === 403 || status === 404 || status === 409) {
                setNotice({ kind: "refused", text: `Not recorded. ${sentence(e.message)}` });
                setOpen(false);
                onDone();
              } else setNotice({ kind: "retry", text: `Not recorded yet. ${sentence(e.message)} Nothing changed; try again.` });
            },
          )
          .finally(() => setBusy(false));
      }}
    >
      <p className="text-[14px] text-(--text-2)">A link that supports this change. It is shown as self-reported: Align doesn&apos;t check it.</p>
      <Labelled label="Kind">
        <select className={FIELD} value={kind} onChange={(e) => setKind(e.target.value as keyof typeof EVIDENCE_KINDS)}>
          {(Object.keys(EVIDENCE_KINDS) as (keyof typeof EVIDENCE_KINDS)[]).map((k) => (
            <option key={k} value={k}>
              {EVIDENCE_KINDS[k]}
            </option>
          ))}
        </select>
      </Labelled>
      <Labelled label="Link (https)">
        <input className={FIELD} type="url" value={url} onChange={(e) => setUrl(e.target.value)} maxLength={2048} placeholder="https://" required />
      </Labelled>
      {typing && <p className="-mt-2 text-[13px] text-(--st-declined)">Use an https:// link: Align keeps only https links.</p>}
      <Labelled label="What it shows">
        <input className={FIELD} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} required />
      </Labelled>
      <p className="-mt-2 text-[13px] text-(--text-3)">At most 120 characters.</p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY} disabled={busy || !https || blank(label)}>
          Add link
        </button>
        <button type="button" className={SECONDARY} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type Notice = { kind: "done" | "refused" | "retry"; text: string };

// One result notice at a time per request: the body's (Add evidence) and the actions' (a decision) live in two
// components a consumer mounts separately, so a new notice in one clears the other's through a window event.
const NOTICE_EVENT = "align-review-notice";
function useOneNotice(crId: string, from: "body" | "actions") {
  const [notice, set] = useState<Notice | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ cr: string; from: string }>).detail;
      if (d.cr === crId && d.from !== from) set(null);
    };
    window.addEventListener(NOTICE_EVENT, on);
    return () => window.removeEventListener(NOTICE_EVENT, on);
  }, [crId, from]);
  const show = useCallback(
    (n: Notice | null) => {
      set(n);
      if (n) window.dispatchEvent(new CustomEvent(NOTICE_EVENT, { detail: { cr: crId, from } }));
    },
    [crId, from],
  );
  return [notice, show] as const;
}

/** The choices this person has, from the request's `can` flags (the server's answer), dominant first. */
function choicesFor(cr: ChangeRequest): Choice[] {
  const c = cr.can;
  const out: Choice[] = [];
  if (c.approve_and_launch) out.push("approve_and_launch");
  if (c.launch) out.push("launch");
  if (c.accept_counter) out.push("accept_counter");
  if (c.acknowledge && cr.condition) out.push("acknowledge");
  if (c.rebase && cr.behind) out.push("rebase");
  if (c.approve) out.push("approve");
  if (c.not_yet && cr.launch !== "not_yet") out.push("not_yet");
  if (c.counter && !cr.dependency_loop) out.push("accept_if");
  if (c.counter) out.push("counter");
  if (c.reject) out.push("reject");
  if (c.withdraw) out.push("withdraw");
  return out;
}

export type ReviewChoice = Choice;

/** The POST each choice makes (…/change-requests/<id>/<action>): Accept if is a counter with a condition. */
const ACTION: Record<Choice, string> = {
  approve_and_launch: "approve_and_launch",
  approve: "approve",
  launch: "launch",
  not_yet: "not_yet",
  accept_if: "counter",
  counter: "counter",
  reject: "reject",
  accept_counter: "accept_counter",
  acknowledge: "acknowledge",
  rebase: "rebase",
  withdraw: "withdraw",
};

/** The body for a choice that needs no words from the person; null for one that does (Accept if, counter, decline). */
/** What the preview of a choice sends: the decision's body without its note (a note changes nothing it would do, and
 *  typing one shouldn't ask again), and a decline's reason, which the decision requires. A launch with an open condition
 *  is previewed as one: nobody has ticked anything yet, and what it does to agents is the same. */
function foresightBody(cr: ChangeRequest, choice: Choice, reason: string): Record<string, unknown> {
  if (choice === "reject") return { revision: cr.revision, reason: reason.trim() };
  return { revision: cr.revision, ...(LAUNCHES.includes(choice) ? { condition_open: true } : {}) };
}

export function defaultBody(cr: ChangeRequest, choice: Choice): Record<string, unknown> | null {
  switch (choice) {
    case "approve":
    case "approve_and_launch":
      return { revision: cr.revision, note: null };
    case "launch":
    case "not_yet":
    case "accept_counter":
    case "withdraw":
      return { revision: cr.revision };
    case "acknowledge":
      return { revision: cr.condition?.revision };
    case "rebase":
      return { revision: cr.revision, base_version: cr.goal.version };
    default:
      return null;
  }
}

/** What a recorded choice says, after "Recorded: " (empty: just "Recorded."). */
function doneWords(cr: ChangeRequest, choice: Choice): string {
  switch (choice) {
    // The notice names the launch too (founder ruling, PR 68 pass 1 item 8): the request's own line says who and when.
    case "approve_and_launch":
      return `you approved revision ${cr.revision} and launched version ${cr.version ?? cr.goal.version + 1}`;
    // One job each: this says what was recorded; the waits line under the request says approval is not launch, and who
    // launches, once (it is there on a cold open too).
    case "approve":
      return `you approved revision ${cr.revision}`;
    case "launch":
      return `you launched version ${cr.version ?? cr.goal.version + 1}`;
    case "not_yet":
      return "you decided not yet";
    case "accept_if":
      return `you accepted it if ${cr.requester.name} confirms your condition`;
    case "counter":
      return `you suggested a change to ${cr.requester.name}`;
    case "reject":
      return "you declined this proposal";
    case "accept_counter":
      return "you accepted the suggested change. It waits for approval again";
    case "acknowledge":
      return "you confirmed the condition is met";
    case "rebase":
      return `you updated your proposal to version ${cr.goal.version}. It waits for approval again`;
    case "withdraw":
      return "you withdrew your proposal";
  }
}

/** The outcome of sending a choice: the notice to show, and whether the request should be read again (anything but a
 *  retry: a decision, or a refusal that says how it stands now). */
export interface SendResult {
  kind: "done" | "refused" | "retry";
  text: string;
  reread: boolean;
}

/**
 * The one way a decision is sent, for the review and for any shortcut to it (the Desk's one-click Approve only):
 *  1. Read the request again. If its revision, state, launch decision or its goal's version changed since `cr` was read,
 *     nothing is sent (a confirmation can name a version a moved goal makes stale): refused, saying what changed.
 *  An approval that leaves launch pending always ends "Not launched yet.", so the review and the Desk row say the same
 *  sentence for the same act. `launchNote` is accepted for callers that pass it and changes nothing now.
 *  2. `requireEvidence`: the caller offered this only because the request had evidence; if the re-read has none on its
 *     current revision (a link removed in another session meanwhile), nothing is sent.
 *  3. POST …/<action> with `body` (default: defaultBody, for the choices that need no words; throws for one that does).
 *  4. 403/404/409: refused, in the server's words (409 adds "Here it is as it stands now."). Anything else (network, 429,
 *     5xx): retry, nothing changed. The server checks every rule again on the write; this never decides for it.
 */
export async function sendChoice(ws: string, cr: ChangeRequest, choice: Choice, body?: Record<string, unknown> | null, opts: { requireEvidence?: boolean; launchNote?: boolean } = {}): Promise<SendResult> {
  const b = body ?? defaultBody(cr, choice);
  if (!b) throw new Error(`sendChoice: "${choice}" needs a body (a note, a condition, changes or a reason)`);
  const path = crPath(ws, cr);
  try {
    const now = await api<ChangeRequest>(path);
    // When another launcher already chose "not_yet", let the server's 409 refusal explain who decided not yet
    // rather than substituting the generic "approved" state_note.
    const launchChanged = now.launch !== cr.launch && !(choice === "not_yet" && now.state === cr.state && now.launch === "not_yet");
    if (now.revision !== cr.revision || now.state !== cr.state || launchChanged || now.goal.version !== cr.goal.version) {
      const what =
        now.state !== cr.state || now.launch !== cr.launch
          ? now.state_note
          : now.revision !== cr.revision
            ? `It changed after you opened it: it is now at revision ${now.revision}.`
            : `The goal moved to version ${now.goal.version} after you opened it.`;
      return { kind: "refused", text: `Not recorded. ${what} Nothing was sent. Read it again and decide again.`, reread: true };
    }
    if (opts.requireEvidence && !hasEvidence(now))
      return { kind: "refused", text: "Not recorded. Its evidence was removed after you opened it. Nothing was sent. Open it to decide.", reread: true };
    await api(`${path}/${ACTION[choice]}`, { body: b });
    const words = doneWords(cr, choice);
    void opts.launchNote;
    const note = choice === "approve" ? " Not launched yet." : "";
    return { kind: "done", text: `${words ? `Recorded: ${words}.` : "Recorded."}${note}`, reread: true };
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    if (status === 403 || status === 404 || status === 409)
      return { kind: "refused", text: `Not recorded. ${sentence((e as Error).message)}${status === 409 ? " Here it is as it stands now." : " Nothing changed."}`, reread: true };
    const message = (choice === "launch" || choice === "approve_and_launch") && e instanceof ApiError && e.code === "bad_request"
      ? expectationValidationMessage(e.message) : (e as Error).message;
    return { kind: "retry", text: `Not recorded yet. ${sentence(message)} Nothing changed; try again.`, reread: false };
  }
}

/** `compact`: below 640px the secondary actions fold into a "More actions" menu (the dominant one stays a button).
 *  `initialChoice`: open with this choice already picked (its input, or its confirmation for a choice that needs no
 *  text), e.g. from a concept's own "Decline" or "Launch" button; ignored when this person can't make it. Remount (a new
 *  `key`) to apply a different one. `onChoice` hears every pick and cancel (null). */
export function ReviewActions({
  ws,
  cr,
  me,
  onDone,
  compact = false,
  initialChoice,
  onChoice,
  after,
  fullCounter = false,
  titles,
}: {
  ws: string;
  cr: ChangeRequest;
  me: string;
  onDone: () => void;
  compact?: boolean;
  initialChoice?: ReviewChoice;
  onChoice?: (c: ReviewChoice | null) => void;
  /** Shown under a recorded decision's notice only (never under a refusal or a retry): the host's "Next" (NextAfterDecision). */
  after?: ReactNode;
  /** When true, "Suggest a change" loads the full field editor (including limits, status, dependencies, and optional condition). */
  fullCounter?: boolean;
  /** Optional goal title map for displaying dependency names on counter confirmation. */
  titles?: Map<string, string>;
}) {
  const next = cr.version ?? cr.goal.version + 1;
  const n = cr.goal.version;
  const TITLE: Record<Choice, string> = {
    approve_and_launch: "Approve and launch",
    approve: cr.can.approve_and_launch ? "Approve only" : "Approve",
    launch: `Launch v${next}`,
    not_yet: "Not yet",
    accept_if: "Accept if…",
    counter: "Suggest a change",
    reject: "Decline",
    accept_counter: "Accept the change",
    acknowledge: "Confirm the condition is met",
    rebase: `Update to version ${n}`,
    withdraw: "Withdraw",
  };
  const SAYS: Record<Choice, string> = {
    approve_and_launch: `Approves revision ${cr.revision}, then launches it: version ${next} becomes the goal's launched version.`,
    approve: `Records the approval. Approval is not launch: version ${next} becomes the launched version only when someone launches it.`,
    launch: `Version ${next} becomes the goal's launched version. Agents on this goal can get it at their next prompt or tool call, connected apps the next time they read the goal.`,
    not_yet: `Records that it isn't launched yet. The goal stays at version ${n}.`,
    accept_if: `Keeps this change and adds a condition ${cr.requester.name} confirms. Whoever launches it is asked about it too.`,
    counter: `Sends different values back to ${cr.requester.name}, who accepts them before it can be approved.`,
    reject: `The goal stays at version ${n}. ${cr.requester.name} sees your reason.`,
    accept_counter: "Your proposal goes back for approval with the suggested change.",
    acknowledge: "Your statement, recorded with your name and the time. Align doesn't check it.",
    rebase: `Moves your proposal onto version ${n} of the goal. It waits for approval again.`,
    withdraw: "Closes your proposal. The goal doesn't change.",
  };

  /** The phone confirmation's one line: what the action does, nothing more. */
  const SHORT: Record<Choice, string> = {
    ...SAYS,
    approve_and_launch: `Approves revision ${cr.revision} and launches version ${next}.`,
    approve: `Approves revision ${cr.revision}. Launching it is a separate step.`,
    launch: `Launches version ${next}.`,
  };
  const choices = choicesFor(cr);
  const phone = usePhone();
  const oneRow = compact && phone;
  const first = initialChoice && choices.includes(initialChoice) ? initialChoice : null;
  const [choice, setChoiceState] = useState<Choice | null>(first);
  const [step, setStep] = useState<"input" | "confirm">(first && NO_TEXT.includes(first) ? "confirm" : "input");
  // On a phone in compact mode a note-only choice shows the one-row confirmation (the note behind "Add a note"), also
  // when it was picked before the page knew it was on a phone (initialChoice): derived, never a second state.
  const shown: "input" | "confirm" = oneRow && choice && NOTE_ONLY.includes(choice) ? "confirm" : step;
  const setChoice = (c: Choice | null) => {
    setChoiceState(c);
    // Clearing a choice (Cancel, Back from a no-text confirmation, or after a decision) always returns to the choices.
    if (c === null) {
      setStep("input");
      setExpectation(EMPTY_EXPECTATION);
      setMet(false);
      setStillOpen(false);
    }
    onChoice?.(c);
  };
  const [drafted, setExpectation] = useState(EMPTY_EXPECTATION);
  const expectation = cr.launch_measures.length ? drafted : EMPTY_EXPECTATION; // no fields without a measure, so nothing to complete
  // The condition this was accepted on, while nobody has confirmed it: the confirmation asks for one of these two.
  const openCondition = cr.condition && !cr.condition.acknowledged_by ? cr.condition : null;
  const [met, setMet] = useState(false);
  const [stillOpen, setStillOpen] = useState(false);
  /** The version this person just launched here, for what happens next (LaunchReach). A launch that closes the goal has
   *  no agent to follow: the goal's sessions stop counting toward it. */
  const [launched, setLaunched] = useState<number | null>(null);
  const closesGoal = !!cr.changes.status && cr.changes.status !== "active";
  const [note, setNote] = useState("");
  const [condition, setCondition] = useState("");
  const [reason, setReason] = useState("");
  const [counter, setCounter] = useState<ChangeFields>(() => structuredClone(cr.changes));
  const [counterHidden, setCounterHidden] = useState(0);
  /** Why nothing was sent; with a `field`, it is about that part of the expectation, which says it itself. */
  const [err, setErr] = useState<{ text: string } | ExpectationProblem | null>(null);
  const problem = err && "field" in err ? err : null;
  /** What the person changes next answers that reason. */
  const answered = <T,>(set: (v: T) => void) => (v: T) => {
    setErr(null);
    set(v);
  };
  const [notice, setNotice] = useOneNotice(cr.id, "actions");
  const [sending, setSending] = useState(false);
  const inputBoxRef = useRef<HTMLDivElement | null>(null);
  const errRef = useRef<HTMLParagraphElement | null>(null);
  const confirmRef = useRef<HTMLHeadingElement | null>(null);
  const noticeRef = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    if (shown === "confirm") confirmRef.current?.focus();
    else if (choice && !(choice === "counter" && fullCounter)) {
      inputBoxRef.current?.querySelector<HTMLElement>("textarea, input, button")?.focus();
    }
  }, [choice, shown, fullCounter]);
  const conditionRef = useRef<HTMLFieldSetElement | null>(null);
  useEffect(() => {
    // The expectation's fields take the focus themselves. The confirm step's other refusal is about the condition, so its
    // first box takes it and says why.
    if (err && !problem) (shown === "confirm" ? conditionRef.current?.querySelector("input") : errRef.current)?.focus();
  }, [err, problem, shown]);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const pick = (c: Choice) => {
    setChoice(c);
    setErr(null);
    setNotice(null);
    setLaunched(null);
    // Launch, Not yet, Accept the change, Acknowledge, Update and Withdraw need no text: straight to the confirmation.
    setStep(NO_TEXT.includes(c) || (oneRow && NOTE_ONLY.includes(c)) ? "confirm" : "input");
  };

  function invalid(): typeof err {
    if (choice === "launch" || choice === "approve_and_launch") return expectationProblem(expectation);
    if (choice === "accept_if") {
      if (blank(condition)) return { text: `Write the condition ${cr.requester.name} confirms.` };
      if (blank(note)) return { text: `Write a note to ${cr.requester.name}: why you accept only on this condition.` };
    }
    if (choice === "counter") {
      if (!fullCounter && JSON.stringify(counter) === JSON.stringify(cr.changes)) return { text: "Change at least one value, or choose Approve instead." };
      if (blank(note)) return { text: `Write a note to ${cr.requester.name}: what you changed and why.` };
    }
    if (choice === "reject" && blank(reason)) return { text: `Write why you're declining. ${cr.requester.name} sees it.` };
    return null;
  }

  function request(): Record<string, unknown> | null {
    const stands = openCondition ? (met ? { condition_met: true } : choice && LAUNCHES.includes(choice) && stillOpen ? { condition_open: true } : {}) : {};
    switch (choice) {
      case "approve":
      case "approve_and_launch":
        return { revision: cr.revision, note: note.trim() || null, ...stands, ...(choice === "approve_and_launch" ? expectationBody(expectation) : {}) };
      case "launch":
        return { revision: cr.revision, ...stands, ...expectationBody(expectation) };
      case "accept_if":
        return { revision: cr.revision, changes: cr.changes, note: note.trim(), condition: condition.trim() };
      case "counter":
        return { revision: cr.revision, changes: counter, note: note.trim(), ...(condition.trim() ? { condition: condition.trim() } : {}) };
      case "reject":
        return { revision: cr.revision, reason: reason.trim() };
      case null:
        return null;
      default:
        return defaultBody(cr, choice);
    }
  }


  const send = async () => {
    const body = request();
    if (!body || sending || !choice) return;
    const error = invalid() ?? (openCondition && LAUNCHES.includes(choice) && !met && !stillOpen ? { text: "Tick the condition if it is met, or tick that you launch with it still open." } : null);
    setErr(error);
    if (error) return;
    setSending(true);
    try {
      const r = await sendChoice(ws, cr, choice, body);
      setNotice({ kind: r.kind, text: r.text });
      if (r.kind === "done" && LAUNCHES.includes(choice) && !closesGoal) setLaunched(next);
      if (r.reread) {
        setChoice(null);
        onDone();
      }
    } finally {
      setSending(false);
    }
  };

  // Nobody's move is this person's: say whose it is.
  if (!choices.length) {
    const waits = changeWaits(cr);
    const launch = launchWaits(cr);
    const line = waits
      ? `Not yours: ${people(waits.waiting_on, me)} can ${waits.next === "decide" ? "decide on it" : waits.next === "rebase" ? "update it" : waits.next === "accept_counter" ? "accept the suggested change" : "suggest a change or decline it"}.`
      : launch
        ? `Not yours: ${people(cr.dependency_not_visible ? launch.launchers.filter((p) => p.id !== me) : launch.launchers, me)} can launch it.`
        : null;
    // Somebody else decided while this person was at a step of theirs: said where the step stood.
    const meanwhile = cr.launch === "launched" ? `${cr.launch_decided_by?.id === me ? "You" : (cr.launch_decided_by?.name ?? "Someone")} launched it meanwhile, as version ${cr.version}.` : cr.state_note;
    return (
      <div className={`flex min-w-0 flex-col gap-2 ${launched !== null ? "w-full" : ""}`}>
        {notice ? <NoticeLine n={notice} r={noticeRef} /> : choice && !sending && <NoticeLine n={{ kind: "refused", text: `Not recorded. ${meanwhile} Nothing was sent.` }} r={takeLostFocus} />}
        {notice?.kind === "done" && launched !== null && <LaunchReach ws={ws} goalId={cr.goal.id} version={launched} />}
        {notice?.kind === "done" && after}
        {line && (
          <p data-not-yours className="text-[14px] text-(--text-2)">
            {line}
          </p>
        )}
        {cr.dependency_not_visible && <p className="text-[14px] text-(--text-2)">You can&apos;t act on this. {cr.dependency_not_visible}</p>}
      </div>
    );
  }

  const [dominant, ...rest] = choices;
  return (
    <div className={`flex min-w-0 flex-col gap-3 ${launched !== null ? "w-full" : compact ? "max-sm:w-full" : ""}`} data-review-actions={cr.id}>
      {notice && <NoticeLine n={notice} r={noticeRef} />}
      {notice?.kind === "done" && launched !== null && <LaunchReach ws={ws} goalId={cr.goal.id} version={launched} />}
      {notice?.kind === "done" && after}
      {shown !== "confirm" && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-decision={TITLE[dominant]} aria-pressed={choice === dominant} className={`${dominant === "withdraw" || choice ? SECONDARY : PRIMARY} ${compact ? "max-sm:w-full" : ""}`} onClick={() => pick(dominant)}>
            {TITLE[dominant]}
          </button>
          {rest.map((c) => (
            <button key={c} type="button" data-decision={TITLE[c]} aria-pressed={choice === c} className={`${SECONDARY} ${compact ? "max-sm:hidden" : ""}`} onClick={() => pick(c)}>
              {TITLE[c]}
            </button>
          ))}
          {compact && rest.length > 0 && (
            // Phones only: the same choices in a menu, so the dominant action stands alone on a narrow drawer. The menu is
            // in the flow (never absolute: in the review drawer these actions are the footer at the foot of the screen, and
            // an absolute menu hung below it, Decline off screen at 390 wide, Mini 5's click walk, Nov 11). Open, it makes
            // the footer taller and the body above it shorter, and scrolls so its last item is in view.
            <details
              className="w-full sm:hidden"
              data-more-actions
              onToggle={(e) => {
                const d = e.currentTarget;
                if (d.open) requestAnimationFrame(() => d.querySelector("[role=menu] > :last-child")?.scrollIntoView({ block: "nearest" }));
              }}
            >
              <summary className={`${SECONDARY} w-full list-none [&::-webkit-details-marker]:hidden`}>More actions</summary>
              <div role="menu" aria-label="More actions" className="mt-1 flex min-w-[12rem] flex-col gap-1 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-overlay) p-1">
                {rest.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="menuitem"
                    data-decision={TITLE[c]}
                    className="flex min-h-[44px] items-center rounded-(--radius-s) px-3 text-left text-[14px] text-(--text-1) hover:bg-(--bg-raised) focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-(--focus)"
                    onClick={(e) => {
                      (e.currentTarget.closest("details") as HTMLDetailsElement | null)?.removeAttribute("open");
                      pick(c);
                    }}
                  >
                    {TITLE[c]}
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {choice && shown === "input" && (
        <div ref={inputBoxRef} data-decision-input={choice} className="flex flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-3">
          {choice === "counter" && fullCounter ? (
            <CounterInput
              ws={ws}
              cr={cr}
              focus
              onCancel={() => setChoice(null)}
              onReview={(changes, counterNote, counterCond, hidden) => {
                setCounter(changes);
                setNote(counterNote);
                setCondition(counterCond);
                setCounterHidden(hidden);
                setErr(null);
                setStep("confirm");
              }}
            />
          ) : (
            <>
              <p className="text-[14px] text-(--text-2)">{SAYS[choice]}</p>
              {(choice === "approve" || choice === "approve_and_launch") && (
                <Labelled label="Note (optional)">
                  <textarea className={FIELD} rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
                </Labelled>
              )}
              {choice === "approve_and_launch" && <ExpectationFields measures={cr.launch_measures} value={expectation} onChange={answered(setExpectation)} problem={problem} />}
              {choice === "accept_if" && (
                <>
                  <Labelled label={`Accept if (${cr.requester.name} confirms this)`}>
                    <textarea className={FIELD} rows={2} maxLength={2000} value={condition} onChange={(e) => setCondition(e.target.value)} />
                  </Labelled>
                  <Labelled label={`Note to ${cr.requester.name}`}>
                    <textarea className={FIELD} rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
                  </Labelled>
                </>
              )}
              {choice === "counter" && <CounterFields value={counter} onChange={setCounter} note={note} setNote={setNote} requester={cr.requester.name} />}
              {choice === "reject" && (
                <Labelled label={`Why you're declining (${cr.requester.name} sees it)`}>
                  <textarea className={FIELD} rows={2} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
                </Labelled>
              )}
              {err && !problem && (
                <p ref={errRef} tabIndex={-1} role="alert" className="text-[14px] text-(--st-declined) outline-none">
                  {err.text}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={PRIMARY}
                  onClick={() => {
                    const v = invalid();
                    setErr(v);
                    if (!v) setStep("confirm");
                  }}
                >
                  Review this decision
                </button>
                <button type="button" className={SECONDARY} onClick={() => setChoice(null)}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {choice && shown === "confirm" && (
        <div role="region" aria-labelledby={`confirm-${cr.id}`} data-confirm={choice} className="flex flex-col gap-2 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-raised) p-3">
          <h3 id={`confirm-${cr.id}`} ref={confirmRef} tabIndex={-1} className="text-[15px] font-semibold text-(--text-1) outline-none">
            {TITLE[choice]}: {cr.goal.title}
          </h3>
          {oneRow ? (
            // One short consequence line at every width: approval and launch stay distinguishable in words.
            <p data-consequence className="text-[14px] text-(--text-2)">{SHORT[choice]}</p>
          ) : (
            <p className="text-[14px] text-(--text-2)">{SAYS[choice]}</p>
          )}
          {!oneRow && (choice === "approve" || choice === "approve_and_launch") && cr.evidence_count === 0 && <p className="text-[14px] text-(--text-2)">No evidence: the record will say it was approved without evidence.</p>}
          {oneRow && NOTE_ONLY.includes(choice) && (
            <details data-add-note className="text-[14px]" open={note.trim() !== "" || undefined}>
              <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-(--text-1) underline decoration-(--line-strong) underline-offset-2 [&::-webkit-details-marker]:hidden">Add a note</summary>
              <textarea aria-label="Note (optional)" className={FIELD} rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
            </details>
          )}
          {(choice === "launch" || (oneRow && choice === "approve_and_launch")) && (
            <div className="max-h-[32dvh] overflow-y-auto">
              <ExpectationFields measures={cr.launch_measures} value={expectation} onChange={answered(setExpectation)} problem={problem} />
            </div>
          )}
          {!oneRow && choice === "approve_and_launch" && expectationBody(expectation).expectation && (
            <div className="min-w-0 text-[14px] [overflow-wrap:anywhere]">
              <p>{cr.launch_measures.find((m) => m.id === expectation.measure_id)?.text}</p>
              <p>Expected: {expectation.expected} by {expectation.due_on}</p>
              {!blank(expectation.evidence) && <p>Counts as evidence: {expectation.evidence}</p>}
            </div>
          )}
          {choice === "reject" && <p className="text-[14px] text-(--text-1)">Your reason: {reason.trim()}</p>}
          {(choice === "accept_if" || (choice === "counter" && condition.trim())) && <p className="text-[14px] text-(--text-1)">Accept if: {condition.trim()}</p>}
          {choice === "counter" && counter.depends_on && counterHidden > 0 && (
            <dl className="flex flex-col gap-1 text-[14px] text-(--text-1)">
              <div>
                <dt className="font-medium text-(--text-2)">Depends on would be</dt>
                <dd>{withHidden(counter.depends_on.map((id) => titles?.get(id) ?? "a goal"), counterHidden)}</dd>
              </div>
              <div>
                <dt className="font-medium text-(--text-2)">Kept</dt>
                <dd>
                  {hiddenGoals(counterHidden).replace(/^[a-z]/, (c) => c.toUpperCase())}{" "}
                  {counterHidden === 1 ? "stays a dependency: your suggestion keeps it, and only someone who can see it can remove it." : "stay dependencies: your suggestion keeps them, and only someone who can see them can remove them."}
                </dd>
              </div>
            </dl>
          )}
          {FORESIGHT_CHOICES.includes(choice) && <ForesightPanel ws={ws} path={crPath(ws, cr)} choice={choice as ForesightChoice} body={foresightBody(cr, choice, reason)} />}
          {openCondition && ASKS_CONDITION.includes(choice) && (
            <fieldset ref={conditionRef} data-open-condition aria-describedby={err && !problem ? `refused-${cr.id}` : undefined} className="flex min-w-0 flex-col gap-0.5 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2.5">
              <legend className="sr-only">The condition it was accepted on</legend>
              <p className="text-[13px] font-medium text-(--text-2)">Accepted if this is met. Nobody has confirmed it yet:</p>
              <Tick checked={met} onChange={answered(setMet)}>
                {openCondition.text}
              </Tick>
              {LAUNCHES.includes(choice) && !met && (
                <Tick checked={stillOpen} onChange={answered(setStillOpen)}>
                  Launch with this condition still open
                </Tick>
              )}
              <p className="text-[12.5px] text-(--text-3)">What you tick is recorded with your name and the time. Align doesn&apos;t check it.</p>
            </fieldset>
          )}
          {!oneRow && <p className="text-[13px] text-(--text-3)">Align reads the proposal again before sending. If it changed meanwhile, nothing is sent.</p>}
          {/* On a phone the step scrolls and its two buttons stay in view under it, with the reason when one is refused. */}
          <div className="flex flex-col gap-2 max-sm:sticky max-sm:-bottom-3 max-sm:-mx-3 max-sm:-mb-3 max-sm:rounded-b-(--radius-m) max-sm:border-t max-sm:border-(--line) max-sm:bg-(--bg-raised) max-sm:p-3">
            {err && !problem && (
              <p id={`refused-${cr.id}`} role="alert" className="text-[14px] text-(--st-declined)">
                {err.text}
              </p>
            )}
            <div className={`flex gap-2 ${oneRow ? "flex-nowrap [&>button]:min-w-0 [&>button:first-child]:flex-1 [&>button:first-child]:whitespace-normal" : "flex-wrap"}`}>
              <button type="button" className={PRIMARY} disabled={sending} onClick={() => void send()}>
                Confirm: {TITLE[choice]}
              </button>
              <button type="button" className={SECONDARY} disabled={sending} onClick={() => (NO_TEXT.includes(choice) || oneRow ? setChoice(null) : setStep("input"))}>
                {oneRow ? "Cancel" : "Back"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Takes the focus when what had it is gone. */
const takeLostFocus = (el: HTMLElement | null) => {
  if (document.activeElement === document.body) el?.focus();
};

function NoticeLine({ n, r }: { n: Notice; r: React.Ref<HTMLParagraphElement> }) {
  const tone = n.kind === "done" ? "border-(--line-strong) bg-(--bg-inset) text-(--text-1)" : n.kind === "retry" ? "border-(--st-retry) bg-(--st-retry-soft) text-(--text-1)" : "border-(--st-declined) bg-(--st-declined-soft) text-(--text-1)";
  return (
    <p ref={r} tabIndex={-1} role={n.kind === "done" ? "status" : "alert"} data-notice={n.kind} className={`rounded-(--radius-s) border px-3 py-2 text-[14px] [overflow-wrap:anywhere] outline-none ${tone}`}>
      {n.text}
    </p>
  );
}

function Tick({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex min-h-[32px] items-start gap-2.5 py-1 text-[14px] text-(--text-1) max-sm:min-h-[44px]">
      <input type="checkbox" className="mt-[3px] size-4 shrink-0 accent-(--accent-text)" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
        {children}
      </span>
    </label>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-(--text-2)">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** Suggest a change, compactly: the values this request changes (title, measures' text and targets) as editable fields.
 *  Limits and dependencies keep what the request asks; the goal page's full form changes those. */
function CounterFields({ value, onChange, note, setNote, requester }: { value: ChangeFields; onChange: (v: ChangeFields) => void; note: string; setNote: (s: string) => void; requester: string }) {
  const measures = value.measures as Goal["measures"] | undefined;
  return (
    <div className="flex flex-col gap-3">
      {value.title !== undefined && (
        <Labelled label="Title">
          <input className={FIELD} value={value.title} maxLength={200} onChange={(e) => onChange({ ...value, title: e.target.value })} />
        </Labelled>
      )}
      {measures?.map((m, i) => (
        <div key={m.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Labelled label={`Measure ${i + 1}`}>
            <input className={FIELD} value={m.text} maxLength={300} onChange={(e) => onChange({ ...value, measures: measures.map((x) => (x.id === m.id ? { ...x, text: e.target.value } : x)) })} />
          </Labelled>
          <Labelled label="Target">
            <input className={FIELD} value={m.target ?? ""} maxLength={100} onChange={(e) => onChange({ ...value, measures: measures.map((x) => (x.id === m.id ? { ...x, target: e.target.value || null } : x)) })} />
          </Labelled>
        </div>
      ))}
      {value.title === undefined && !measures && <p className="text-[14px] text-(--text-2)">This proposal changes limits, status or dependencies: suggest a change to those from the goal page.</p>}
      <Labelled label={`Note to ${requester}`}>
        <textarea className={FIELD} rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
      </Labelled>
    </div>
  );
}
