"use client";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Btn, Field, Input, Note, num, Pill, sentence, when } from "../../../_ui/kit";
import { ConfirmBtn } from "../../../_ui/confirm";
import { Disclosure } from "../../../_ui/ds";
import { EvidencePill } from "../../../_ui/evidence";
import type { Agent } from "@/lib/v2/agents";
import { epochOriginLabel } from "@/lib/v2/epoch-origin.mts";
import { HOLD_REACH_WORDS } from "@/lib/v2/hold-words.mts";
import { receiptEvidence } from "@/lib/v2/home-core.mts";
import { agentApp, agentName, onItsWay } from "@/lib/v2/plan-words.mts";
import { count } from "@/lib/v2/plural.mts";
import { SAMPLE_AGENT_NOTE } from "@/lib/v2/sample-data";
import { shareAgainWords } from "@/lib/v2/share-again.mts";
import { ago } from "@/lib/v2/when.mts";
import { resolveSessionHonesty } from "@/lib/paste-lines";

// One agent on the Agents page: who runs it, in which app and folder, its goal and which version of it the agent has,
// when Align last heard from it, its state, and Stop or Resume. Its person's own row also holds what they share.

const goalText = (g: { title?: string | null; private?: boolean } | null | undefined) => (!g ? "No goal" : g.private ? "a goal you can't see" : g.title);

export interface RowActions {
  busy: boolean;
  stop: (a: Agent, reason: string) => Promise<unknown>;
  resume: (a: Agent) => Promise<unknown>;
  names: (a: Agent, on: boolean) => Promise<unknown>;
  stopSharing: (a: Agent) => Promise<unknown>;
  remove: (a: Agent) => Promise<unknown>;
}

/** Plain words for how far a stop or resume got: sent, received by the computer, blocking there. */
function stopText(a: Agent): string | null {
  const s = a.stop_status;
  if (a.state === "ended") return a.agent_stopped ? "Stopped; can't be resumed from here" : null;
  if (!s) return a.agent_stopped ? "Stop requested" : null;
  const has = (x: string) => s.receipts.some((r) => r.state === x);
  if (s.kind === "stop") return has("enforced") ? "Stopped: its next tool call is blocked" : has("received") ? "Stop received by its computer" : "Stop sent, not yet received";
  return has("applied") || has("received") ? "Resumed" : "Resume sent, not yet received";
}

const ENDED = { device_signed_out: "ended: device signed out", member_removed: "ended: left the workspace" };

/** "On hold" only once its computer confirmed the hold: until then it is active or quiet, and not on hold yet. A stopped
 *  agent's state is how far its stop got (stopText). */
function StatePill({ a }: { a: Agent }) {
  const why = a.own?.ended_reason;
  if (a.sample) return <Pill>Sample</Pill>;
  if (a.state === "ended") return <Pill tone={why ? "red" : "neutral"}>{why ? ENDED[why] : "not shared"}</Pill>;
  if (a.hold === "has") return <Pill tone="amber">On hold</Pill>;
  return (
    <>
      {!a.agent_stopped && (a.state === "active" ? <Pill tone="green">Active</Pill> : <Pill>Quiet</Pill>)}
      {a.hold && <Pill>{a.hold === "cannot" ? "Not on hold" : "Not on hold yet"}</Pill>}
    </>
  );
}

/** What Align can do about it now, in a few words. */
function Reach({ a }: { a: Agent }) {
  if (a.state === "ended") return null;
  const text = a.sample ? SAMPLE_AGENT_NOTE : a.hold ? (a.hold === "has" ? "Its next tool call is blocked" : HOLD_REACH_WORDS[a.hold]) : !a.blockable ? HOLD_REACH_WORDS.cannot : a.can_stop && !a.agent_stopped ? "Align can stop this agent" : null;
  return text && <span data-agent-reach={a.hold ?? (a.blockable ? "can" : "cannot")} className="text-[13px] text-(--text-2)">{text}</span>;
}

/** Who pressed Stop, when and why, for everyone who sees the row. */
function StoppedBy({ a, me }: { a: Agent; me: string }) {
  const s = a.stop_status;
  if (!a.agent_stopped || s?.kind !== "stop" || !s.by) return null;
  return (
    <p data-stopped-by className="mt-2 text-[14px] text-(--text-1) [overflow-wrap:anywhere]">
      {s.by.id === me ? "You" : s.by.name} pressed Stop, {when(s.created_at)}.{s.reason && ` Reason: ${s.reason}`}
    </p>
  );
}

/** Stop agent. Someone else's agent: the first press asks for a reason its person will read, the second stops it. */
function StopControl({ a, act }: { a: Agent; act: RowActions }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const box = useRef<HTMLFormElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (open) box.current?.querySelector("input")?.focus();
    else if (asked.current) opener.current?.focus();
    asked.current = open;
  }, [open]);
  const label = `Stop agent: ${agentName(a)}`;
  if (!open)
    return (
      <Btn ref={opener} kind="secondary" label={label} disabled={act.busy} expanded={a.mine ? undefined : false} onClick={() => (a.mine ? void act.stop(a, "") : setOpen(true))}>
        Stop agent
      </Btn>
    );
  return (
    <form
      ref={box}
      data-stop-form
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        void act.stop(a, reason.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
      className="w-full rounded-(--radius-m) border border-(--line-strong) bg-(--bg-raised) p-3"
    >
      <p className="mb-2 font-semibold text-(--text-1)">Stop {agentName(a)}?</p>
      <p className="mb-2 text-[14px] text-(--text-2)">
        Align blocks its tools at its next step, until you or {a.owner.name} press Resume agent. {a.owner.name} sees that you pressed Stop, and the reason.
      </p>
      <Field label="Reason (optional)">
        <Input value={reason} maxLength={280} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Btn type="submit" kind="danger" disabled={act.busy}>
          Stop agent
        </Btn>
        <Btn kind="secondary" onClick={() => setOpen(false)}>
          Cancel
        </Btn>
      </div>
    </form>
  );
}

/** Resume agent. A stop someone else made is asked about before it is undone. */
function ResumeControl({ a, act, me }: { a: Agent; act: RowActions; me: string }) {
  const s = a.stop_status;
  const label = `Resume agent: ${agentName(a)}`;
  const by = s?.kind === "stop" && s.by && s.by.id !== me ? s.by.name : null;
  if (!by)
    return (
      <Btn kind="secondary" label={label} disabled={act.busy} onClick={() => void act.resume(a)}>
        Resume agent
      </Btn>
    );
  return (
    <ConfirmBtn
      label={label}
      disabled={act.busy}
      onConfirm={() => act.resume(a)}
      question={
        <>
          {by} stopped this agent, {when(s!.created_at)}. {s!.reason ? sentence(`The reason: “${s!.reason}”`) : "No reason was given."} Resume it anyway? The workspace&apos;s History will say
          that you did.
        </>
      }
    >
      Resume agent
    </ConfirmBtn>
  );
}

/** How to share a session again that ended when its person left the workspace, by where its machine stands now (W7):
 *  the words the Stop and Resume refusal uses too (lib/v2/share-again.mts, E2E-WEB cycle 13 W1), with the machine's
 *  name wrapped anywhere and the Your computers page linked. */
function shareAgain(s: NonNullable<Agent["own"]>): ReactNode {
  return shareAgainWords(s.device, null).map((p, i) =>
    typeof p === "string" ? (
      p
    ) : "device" in p ? (
      <span key={i} className="[overflow-wrap:anywhere]">
        {p.device}
      </span>
    ) : (
      <Link key={i} href="/app/devices" className="text-(--accent-text) underline">
        {p.devices_page}
      </Link>
    ),
  );
}

/** What a person shares from their own session, and how to share less. */
function OwnDetails({ a, children }: { a: Agent; children?: ReactNode }) {
  const s = a.own!;
  const h = resolveSessionHonesty(s);
  return (
    <div className="flex flex-col gap-2 text-[14px] text-(--text-2)">
      {h.hostedToolCaveat && <p data-hosted-tool-note>{h.hostedToolCaveat}</p>}
      <p data-metering-fidelity={h.meteringFidelity ?? undefined}>
        {h.spendUnmeteredLocally
          ? `${s.usage.requests > 0 ? `${count(s.usage.requests, "request", undefined, num)} seen. ` : ""}${h.meteringLabel}.`
          : `${count(s.usage.requests, "request", undefined, num)}, ${num(s.usage.input + s.usage.output)} input and output tokens.`}
      </p>
      {s.governing_goal && <p>Follows the goal: {goalText(s.governing_goal)}.</p>}
      {s.team_budget_label && <p>{s.team_budget_label}</p>}
      {s.earlier_bindings.length > 0 && (
        <details>
          <summary className="min-h-[44px] cursor-pointer content-center font-medium text-(--text-1)">Earlier goals</summary>
          <ul className="space-y-2 border-l border-(--line) pl-3 [overflow-wrap:anywhere]">
            {s.earlier_bindings.map((b, index) => (
              <li key={index}>
                <p className="text-(--text-1)">{goalText(b.goal)}</p>
                <p>How it was chosen: {b.origin ? epochOriginLabel(b.origin) : "Not recorded"}</p>
                <p>
                  Started <time dateTime={b.starts_at}>{when(b.starts_at)}</time>
                </p>
                <p>
                  Ended <time dateTime={b.ends_at}>{when(b.ends_at)}</time>
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {children}
    </div>
  );
}

function Sharing({ a, act, namesAvailable }: { a: Agent; act: RowActions; namesAvailable: boolean }) {
  const s = a.own!;
  return (
    <div className="mt-1 flex flex-wrap gap-2">
      {s.work_signals && (
        <Btn kind="secondary" disabled={act.busy} onClick={() => void act.names(a, false)}>
          Stop sharing file names
        </Btn>
      )}
      {!s.work_signals && namesAvailable && s.state === "shared" && (
        <ConfirmBtn
          disabled={act.busy}
          onConfirm={() => act.names(a, true)}
          question="Share file names from this session? File paths inside the repository, branch names, commit subjects and task labels go to Align. People who can read the session's goal can see them. You can turn this off here at any time."
        >
          Share file names
        </ConfirmBtn>
      )}
      {s.state !== "stopped" && (
        <ConfirmBtn disabled={act.busy} onConfirm={() => act.stopSharing(a)} question="Stop sharing this session? Nothing more will be uploaded. What was already shared stays until you delete it.">
          Stop sharing
        </ConfirmBtn>
      )}
      {/* An ended session can still be stopped by its person, for good: it is then never shared again, from any of their
          machines (W8; workspaces "Stopping a session that had ended"). */}
      {s.state === "stopped" && s.ended_reason && (
        <ConfirmBtn
          disabled={act.busy}
          onConfirm={() => act.stopSharing(a)}
          question="Stop sharing this session for good? It won't be shared again, even if its machine runs ::align share. What was already shared stays until you delete it."
        >
          Stop sharing for good
        </ConfirmBtn>
      )}
      <ConfirmBtn
        kind="danger"
        disabled={act.busy}
        onConfirm={() => act.remove(a)}
        question="Delete this session's shared history? Its usage is removed from every total, so goal and team totals will change. This can't be undone."
      >
        Delete shared history
      </ConfirmBtn>
    </div>
  );
}

/** Why a person's own session is no longer shared, and what to do. */
function OwnNotes({ a }: { a: Agent }) {
  const s = a.own!;
  if (s.state === "suspended") return <Note>The alignment this session counted under was revoked. Pick a goal for it on your machine to resume uploads.</Note>;
  if (s.ended_reason === "device_signed_out")
    return (
      <Note>
        The machine that shared this session signed out of Align, so sharing ended and Stop or Resume can&apos;t reach it.
        {s.agent_stopped ? " It stays stopped on that machine until it is shared again and you resume it here." : ""} To share it again, run align login on that machine, then ::align share
        in the session. To keep it from being shared again, press Stop sharing for good.
      </Note>
    );
  if (s.ended_reason === "member_removed")
    return (
      <Note>
        {/* Its machine's name wraps anywhere and what can't wrap is clipped inside the note (C11-2). */}
        <span className="block overflow-hidden [overflow-wrap:anywhere]">
          Sharing ended when you left this workspace (or were removed from it), so Stop or Resume can&apos;t reach it.
          {s.agent_stopped ? " It stays stopped on your machine until it is shared again and you resume it here." : ""} {shareAgain(s)} To keep it from being shared again, press Stop
          sharing for good.
        </span>
      </Note>
    );
  return null;
}

/** A Stop or Resume refused because the session's sharing ended: at its row, as an alert that takes focus, so a
 *  keyboard or screen reader user hears why where they pressed. */
function RowRefusal({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [text]);
  return (
    <p
      ref={ref}
      tabIndex={-1}
      role="alert"
      data-row-refusal
      data-notice="refusal"
      className="my-2 w-full rounded-(--radius-s) border border-(--st-declined) bg-(--st-declined-soft) px-3 py-2 text-[15px] text-(--text-1) [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)"
    >
      {text}
    </p>
  );
}

export function AgentRow({ a, ws, me, act, refusal, trouble, namesAvailable }: { a: Agent; ws: string; me: string; act: RowActions; refusal: string | null; trouble: ReactNode; namesAvailable: boolean }) {
  const stop = stopText(a);
  const ended = a.state === "ended";
  // Nothing is ever sent to a sample.
  const way = a.plan && a.goal?.id && !a.sample ? onItsWay(a.plan.reach, a.goal.version, a.state !== "active") : null;
  const sharing = <Sharing a={a} act={act} namesAvailable={namesAvailable} />;
  return (
    <li data-session-row={a.session_key} data-agent-state={a.state} tabIndex={-1} className="py-3 focus-visible:outline-2 focus-visible:outline-(--focus)">
      {/* From 640 px three columns (who and when, goal, state and Stop); from 1280 px one line. An open form takes the
          row's whole width below them. */}
      <div className="grid min-w-0 gap-x-6 gap-y-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.1fr)_9.25rem]">
        <div className="min-w-0 space-y-2 xl:contents">
          <div className="min-w-0">
            <p className="text-[15px] font-medium text-(--text-1)">{a.sample ? "Sample agent" : a.mine ? "You" : a.owner.name}</p>
            <p className="text-[14px] text-(--text-2)">{agentApp(a)}</p>
            {a.own?.title && <p className="text-[14px] text-(--text-2)">{a.own.title}</p>}
          </div>
          <div className="min-w-0 text-[14px] text-(--text-2) xl:col-start-3 xl:row-start-1">
            <p>
              Last heard{" "}
              <time dateTime={a.last_heard} title={when(a.last_heard)} className="text-(--text-1)">
                {ago(a.last_heard)}
              </time>
            </p>
            {/* Titles stay private; the start time and the key's end tell one person's sessions apart (W3). */}
            <p className="font-mono text-[12.5px] text-(--text-3)" data-session-detail>
              started {when(a.started_at)} · …{a.session_key.slice(-6)}
            </p>
          </div>
        </div>
        <div className="min-w-0 text-[14px] xl:col-start-2 xl:row-start-1" data-agent-goal>
          {/* A session no longer shared counts toward nothing from then on: say so, never "No goal". */}
          {ended ? (
            <p className="text-(--text-2)">
              Sharing {a.own?.ended_reason ? "ended" : "stopped"}
              {a.own?.stopped_at ? ` ${when(a.own.stopped_at)}` : ""}, so nothing more counts.
            </p>
          ) : (
            <p className="text-(--text-1)">
              <span className="text-(--text-2)">Goal: </span>
              {a.goal?.id ? (
                <Link href={`/app/w/${ws}/goals/${a.goal.id}`} className="font-medium underline-offset-4 hover:underline max-sm:py-[14px]">
                  {a.goal.title}
                </Link>
              ) : (
                goalText(a.goal)
              )}
            </p>
          )}
          {a.plan && a.goal?.id && (
            <p className={way ? "text-(--st-pending)" : "text-(--text-2)"} data-session-plan={a.plan.reach}>
              {a.plan.version === null ? "No version of this goal recorded yet." : `Has version ${a.plan.version} of this goal${a.plan.reach === "in_context" ? ", the newest" : ""}.`} {way}
            </p>
          )}
          {a.chosen?.origin && (
            <p className="text-[13px] text-(--text-3)">
              {a.chosen.now ? "How it was chosen: " : "How its last goal was chosen: "}
              {epochOriginLabel(a.chosen.origin)}
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col items-start gap-2 has-[[data-stop-form],[data-confirm]]:contents xl:contents">
          <div className="flex min-w-0 flex-col items-start gap-1 xl:col-start-4 xl:row-start-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <StatePill a={a} />
              {stop && (
                <>
                  <Pill tone={!a.agent_stopped ? "neutral" : a.stop_status?.receipts.some((r) => r.state === "enforced") ? "red" : "amber"}>{stop}</Pill>
                  <EvidencePill c={receiptEvidence(a.stop_status?.receipts.length ?? 0)} />
                </>
              )}
            </span>
            <Reach a={a} />
          </div>
          {!ended && refusal === null && (a.agent_stopped || a.blockable) && (
            <div className="flex min-w-0 flex-wrap items-start sm:has-[[data-stop-form],[data-confirm]]:col-span-full xl:not-has-[[data-stop-form],[data-confirm]]:col-start-5 xl:not-has-[[data-stop-form],[data-confirm]]:row-start-1">
              {a.agent_stopped ? <ResumeControl a={a} act={act} me={me} /> : <StopControl a={a} act={act} />}
            </div>
          )}
        </div>
      </div>
      <StoppedBy a={a} me={me} />
      {refusal !== null && <RowRefusal text={refusal} />}
      {trouble}
      {a.own && <OwnNotes a={a} />}
      {/* One that ended says what to press, so its buttons are in view; for the others they are one step away. */}
      {a.own?.ended_reason && sharing}
      {a.own && (
        <Disclosure summary={a.own.ended_reason ? "Details" : "Details and what you share"} className="mt-1">
          <OwnDetails a={a}>{!a.own.ended_reason && sharing}</OwnDetails>
        </Disclosure>
      )}
    </li>
  );
}
