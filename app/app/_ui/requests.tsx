"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLiveReload } from "./live";
import { api, Btn, Err, Field, Input, Loading, Note, Pill, scrollToLinkedSection, Select, SignInAgain, TextArea, useAction, useApi, when } from "./kit";
import { Panel } from "./ds";
import type { Me } from "./server";
import type { Goal } from "./types";
import { EvidencePill } from "./evidence";
import { keepPlace, say } from "./action-status";
import { keepWish, useWish } from "./wish";
import { agentsOnGoal, HOLD_REACH_WORDS, holdSentence, type HoldAgents, type HoldReach } from "@/lib/v2/hold-words.mts";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";
import { answerEvidence, receiptEvidence } from "@/lib/v2/home-core.mts";
import type { Reach } from "@/lib/v2/plan-reach";
import { onItsWay } from "@/lib/v2/plan-words.mts";
import { count } from "@/lib/v2/plural.mts";

// Holding a goal's agents (the goal page's Hold beside its title, and the Agents page), and the goal page's "Agents on
// this goal" card (REQ-001): requests to the agents working on the goal (replan, checkpoint, switch goal). Align writes
// the wording the developer and the agent see; the sender is named and their note is quoted. Holding and releasing need
// a sign-in from the last 15 minutes
// (GET/POST .../goals/<goal>/requests, DELETE .../requests/<id>, PUT/DELETE .../goals/<goal>/hold).

type RequestType = "replan" | "checkpoint" | "switch_goal";
type TargetState = "sent" | "received" | "accepted" | "declined" | "expired";
type EndedReason = "device_signed_out" | "member_removed";
interface Person {
  id: string;
  name: string;
}
interface RequestView {
  id: string;
  type: RequestType;
  goal: { id: string; title: string; version: number };
  target_goal: { id: string | null; title: string | null; version: number | null; private?: boolean } | null;
  note: string | null;
  sender: Person & { role: "approver" | "owner" };
  created_at: string;
  cancelled_at: string | null;
  cancelled_by: Person | null;
  state: "open" | "answered" | "cancelled" | "expired";
  /** Why an expired request expired: its goal closed, or every session it waited on ended (C3-1). */
  expired_reason: "goal_closed" | "sessions_ended" | null;
  counts: { pending: number; accepted: number; declined: number; expired: number; not_declined: number };
  sessions: {
    session_key: string;
    owner: Person;
    mine: boolean;
    repo_alias: string | null;
    harness: string;
    title: string | null;
    started_at: string;
    state: TargetState;
    /** Why an expired session's sharing ended (its device signed out, or its person left the workspace), else null. */
    ended_reason: EndedReason | null;
    auto_accepted: boolean;
    updated_at: string;
  }[];
  can_cancel: boolean;
}
export interface HoldState {
  held: { held_by: Person; reason: string | null; held_at: string } | null;
  can_hold: boolean;
  /** The agents on the goal and how far the hold got to them, as counts; null for a viewer. */
  agents: HoldAgents | null;
}
/** GET .../holds: the goals on hold, and the others this person may hold that have an agent on them. */
export interface Holds {
  holds: (NonNullable<HoldState["held"]> & { goal: { id: string; title: string }; can_hold: boolean; agents: HoldAgents | null })[];
  goals: { goal: { id: string; title: string }; agents: HoldAgents }[];
}
/** A session on the goal, as a person who can send to it sees it. `version`: the goal version its agent has in context
 *  (null: none recorded); `reach`: how far the goal's version now got; `heard`: Align heard from it in the last 15 minutes. */
interface GoalSession {
  session_key: string;
  owner: Person;
  mine: boolean;
  repo_alias: string | null;
  harness: string;
  title: string | null;
  started_at: string;
  version: number | null;
  reach: Reach;
  heard: boolean;
  /** How far the goal's hold got to it; null when the goal is not on hold. */
  hold: HoldReach | null;
}
interface RequestsData {
  requests: RequestView[];
  can_send: boolean;
  sessions: GoalSession[] | null;
  hold: HoldState;
}

export const TYPE_LABEL: Record<RequestType, string> = { replan: "Replan", checkpoint: "Checkpoint", switch_goal: "Switch goal" };
const TYPE_HELP: Record<RequestType, string> = {
  replan: "The agent re-reads this goal and drafts an updated plan for the developer. It keeps working as before until the developer agrees.",
  checkpoint: "At the end of its current step the agent commits its work and summarizes where it is, then continues. A safe step: it reaches the agent without waiting for the developer, who can still decline. Align shows it as delivered, not as done.",
  switch_goal: "The sessions you pick move to another goal, only if their developer accepts. Until then they keep working toward this goal.",
};

/** One session's answer, with its evidence class (lib/v2/home-core.mts answerEvidence): received, or delivered and not
 *  declined, is a delivery receipt; the developer's answer is agent reported; nothing back is not observed. */
function statePill(s: { state: TargetState; ended_reason: EndedReason | null; auto_accepted: boolean }) {
  return (
    <>
      {answerPill(s)}
      <EvidencePill c={answerEvidence(s.state, s.auto_accepted)} />
    </>
  );
}

/** pending / accepted / declined / expired. A safe request the developer did not decline by the end of the turn it
 *  reached is "delivered, not declined": Align knows it reached the agent, not what the agent did with it. A session
 *  that ended before it answered says why, as the Sessions tab does (C3-1). */
function answerPill(s: { state: TargetState; ended_reason: EndedReason | null; auto_accepted: boolean }) {
  if (s.state === "accepted") return s.auto_accepted ? <Pill>delivered, not declined</Pill> : <Pill tone="green">accepted by the developer</Pill>;
  if (s.state === "declined") return <Pill tone="red">declined</Pill>;
  if (s.state === "expired" && s.ended_reason === "device_signed_out") return <Pill>ended: device signed out</Pill>;
  if (s.state === "expired" && s.ended_reason === "member_removed") return <Pill>ended: left the workspace</Pill>;
  if (s.state === "expired") return <Pill>expired</Pill>;
  return <Pill tone="violet">pending</Pill>;
}

const sessionName = (s: { owner: Person; mine: boolean; repo_alias: string | null; harness: string; title?: string | null }) =>
  `${s.mine ? "Your" : `${s.owner.name}'s`} ${s.title || s.repo_alias || formatCodingApp(s.harness)} session`;

/** How far the hold got, live. What it says when it comes up is on the page, and in the line about the press; only what
 *  changes after that is read out. */
function HowFar({ agents }: { agents: HoldAgents }) {
  const [live, setLive] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLive(true), 1000);
    return () => clearTimeout(t);
  }, []);
  return (
    <p role="status" aria-live={live ? "polite" : "off"} data-hold-agents>
      {holdSentence(agents)}
    </p>
  );
}

/** What a Hold says about a goal that was on hold already: that hold stands. */
const alreadyHeld = (hold: NonNullable<HoldState["held"]>, me: string, title: string, why?: unknown) =>
  `${hold.held_by.id === me ? "You already have" : `${hold.held_by.name} already has`} “${title}” on hold.${why ? " Your reason was not added." : ""}`;

/** A hold asked for before a new sign-in, on a goal that is on hold by now: it is said and dropped, so that it is not
 *  made by itself once the goal is released. */
function WishDone({ me, goal, title, hold }: { me: Me; goal: string; title: string; hold: NonNullable<HoldState["held"]> }) {
  useWish(me, "hold", goal, (typed) => say(alreadyHeld(hold, me.id, title, typed.reason)));
  return null;
}

const holdPath = (ws: string, goal: string) => `/api/v2/workspaces/${ws}/goals/${goal}/hold`;
const here = () => window.location.pathname + window.location.search;

/** The hold banner for the top of the goal page (also shown on the Agents page): who, why, and how far it got to the
 *  agents, live. `release`: the control, for a person who may. `listed`: on a page that lists several, where the goal is
 *  named and the control sits beside the words. */
export function HoldBanner({ goal, hold, listed = false, me, agents, release }: { goal: { id: string; title: string }; hold: HoldState["held"]; listed?: boolean; me: Me; agents?: HoldAgents | null; release?: ReactNode }) {
  if (!hold) return null;
  return (
    <section
      data-hold-banner={goal.id}
      aria-label={listed ? `On hold: ${goal.title}` : "On hold"}
      className={`rounded-(--radius-m) border border-(--st-pending)/50 bg-(--st-pending-soft) px-4 py-3 text-[15px] text-(--text-1) ${listed ? "mb-3 flex flex-wrap items-center gap-x-4" : "mb-5"}`}
    >
      <WishDone me={me} goal={goal.id} title={goal.title} hold={hold} />
      <div className="min-w-0 flex-1 basis-72">
        <p>
          <strong>On hold{listed ? `: “${goal.title}”` : ""}.</strong> {hold.held_by.id === me.id ? "You" : hold.held_by.name} put its agents on hold, {when(hold.held_at)}.
        </p>
        {hold.reason && <p className="[overflow-wrap:anywhere]">Reason: {hold.reason}</p>}
        {agents && <HowFar agents={agents} />}
        {!(listed && release) && <p className="text-(--text-2)">Once an agent&apos;s computer has the hold, its tools are blocked until someone who can approve for the goal presses Release.</p>}
      </div>
      {release}
    </section>
  );
}

/** What holding and releasing ask for, said beside each button: a sign-in from the last 15 minutes, and what happens
 *  with an older one. */
export const HOLD_HINT = "This needs a sign-in from the last 15 minutes. With an older one Align asks you to sign in again, then finishes the hold.";
export const RELEASE_HINT = "Release needs a sign-in from the last 15 minutes. With an older one Align asks you to sign in again and brings you back here.";

/** "Hold" on one goal: the first press asks for the reason and says who it reaches, the second holds. A sign-in that is
 *  too old keeps the reason through the new one (wish.ts), and the hold then finishes by itself. */
export function HoldControl({ ws, goal, me, hold, onDone }: { ws: string; goal: { id: string; title: string }; me: Me; hold: Pick<HoldState, "agents">; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [back, setBack] = useState(false);
  /** The hold as read when this one was made: until the page has read it again, there is nothing to offer here. */
  const [done, setDone] = useState<HoldState["agents"]>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const box = useRef<HTMLFormElement>(null);
  const act = useAction();
  const keep = (why: string) => () => keepWish(me, "hold", goal.id, { reason: why });
  const send = (why: string, wished = false) =>
    act.run(
      () => api<HoldState & { already: boolean }>(holdPath(ws, goal.id), { method: "PUT", body: { reason: why || null } }),
      () => {
        setOpen(false);
        setReason("");
        setDone(hold.agents);
        onDone();
      },
      {
        said: (h) =>
          h.already && h.held ? alreadyHeld(h.held, me.id, goal.title, why) : `On hold${wished ? ", as you asked before you signed in again" : ""}: “${goal.title}”. ${h.agents ? holdSentence(h.agents) : ""}`,
        keep: keep(why),
        next: `[data-hold-banner="${goal.id}"]`,
      },
    );
  useWish(me, "hold", goal.id, (typed, signedIn) => {
    const why = typeof typed.reason === "string" ? typed.reason : "";
    setReason(why);
    setOpen(true);
    if (signedIn) void send(why, true);
    else setBack(true);
  });
  useEffect(() => {
    if (open) box.current?.querySelector<HTMLElement>(back ? "button[type=submit]" : "input")?.focus();
    else if (cancelled.current) opener.current?.focus();
    cancelled.current = false;
  }, [open, back]);
  const cancel = () => {
    cancelled.current = true;
    setOpen(false);
    setBack(false);
    act.setReauth(null);
    act.setError(null);
  };
  if (done && done === hold.agents) return null;
  return (
    <>
      {!open && (
        <Btn ref={opener} kind="secondary" expanded={false} label={`Hold: ${goal.title}`} onClick={() => setOpen(true)}>
          Hold
        </Btn>
      )}
      {open && (
        <form
          ref={box}
          data-hold-form
          aria-label={`Hold the agents on “${goal.title}”`}
          onSubmit={(e) => {
            e.preventDefault();
            void send(reason.trim());
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") cancel();
          }}
          className="flex w-full min-w-0 basis-full flex-col gap-2 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-raised) p-3 text-[15px]"
        >
          <p className="font-semibold text-(--text-1)">Hold every agent on this goal?</p>
          <p className="text-(--text-2)">
            {hold.agents ? `${agentsOnGoal(hold.agents)} ` : ""}Hold blocks each agent&apos;s tools at its next step, until someone who can approve for the goal presses Release.
          </p>
          <Field label="Reason (optional, shown to the developers)">
            <Input value={reason} maxLength={280} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {act.reauth ? (
            <SignInAgain me={me} next={here()} keep={keep(reason.trim())} cancel={cancel}>
              Not on hold yet. {act.reauth} Align then finishes the hold, with your reason.
            </SignInAgain>
          ) : (
            <>
              {back && <p className="font-medium text-(--text-1)">Not on hold yet. Press Hold to finish.</p>}
              <div className="flex flex-wrap gap-2">
                <Btn type="submit" kind="danger" disabled={act.busy}>
                  Hold
                </Btn>
                <Btn kind="secondary" onClick={cancel}>
                  Cancel
                </Btn>
              </div>
              <p className="text-[13px] text-(--text-3)" data-hold-hint>
                {HOLD_HINT}
              </p>
            </>
          )}
          <Err>{act.error && `Not on hold yet. ${act.error}`}</Err>
        </form>
      )}
    </>
  );
}

/** "Release", inside a hold's banner. After a new sign-in it is offered again, never pressed for the person. `brief`: on a
 *  page with several, which says RELEASE_HINT once itself. */
export function ReleaseControl({ ws, goal, me, brief = false, onDone }: { ws: string; goal: { id: string; title: string }; me: Me; brief?: boolean; onDone: () => void }) {
  const act = useAction();
  const [back, setBack] = useState(false);
  const id = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const keep = () => keepWish(me, "release", goal.id);
  useWish(me, "release", goal.id, () => setBack(true));
  useEffect(() => {
    if (back || cancelled.current) btn.current?.focus();
    cancelled.current = false;
  }, [back, act.reauth]);
  const cancel = () => {
    cancelled.current = true;
    act.setReauth(null);
  };
  if (act.reauth)
    return (
      <div className="mt-3 basis-full">
        <SignInAgain me={me} next={here()} keep={keep} cancel={cancel}>
          Not released yet. {act.reauth} Align then brings you back here.
        </SignInAgain>
      </div>
    );
  return (
    <div className={brief ? "max-sm:mt-2" : "mt-3"}>
      {back && (
        <p id={`${id}-b`} role="status" className="mb-2 font-medium" data-hold-back>
          Not released yet. Press Release to finish.
        </p>
      )}
      <Btn
        ref={btn}
        kind="secondary"
        label={`Release: ${goal.title}`}
        describedBy={back ? `${id}-b` : brief ? undefined : `${id}-h`}
        disabled={act.busy}
        onClick={() =>
          void act.run(() => api(holdPath(ws, goal.id), { method: "DELETE" }), onDone, {
            said: `Released: “${goal.title}”. Its agents can go on as soon as their computers hear of it.`,
            keep,
          })
        }
      >
        Release
      </Btn>
      {/* Said before the press, as for holding: a developer told to lift a hold "from the web" otherwise meets the
          recent sign-in only as a refusal (E2E-AGENT cycle 13, section 5). */}
      {!brief && (
        <p id={`${id}-h`} className="mt-1 text-[13px] text-(--text-2)" data-hold-hint>
          {RELEASE_HINT}
        </p>
      )}
      <Err>{act.error && `Not released. ${act.error}`}</Err>
    </div>
  );
}

/** How many sessions the version list shows before "Show all". */
const VERSION_ROWS = 8;

/** Which version of the goal each session on it has, the ones without the version now first: after a launch, who still
 *  has the old plan. Sessions Align has not heard from in the last 15 minutes are folded under their count. */
function SessionVersions({ now, sessions, held }: { now: number; sessions: GoalSession[]; held: boolean }) {
  const [all, setAll] = useState(false);
  if (!sessions.length) return null;
  const has = (s: GoalSession) => s.reach === "in_context";
  const order = (a: GoalSession, b: GoalSession) => Number(has(a)) - Number(has(b)) || (a.version ?? 0) - (b.version ?? 0) || b.started_at.localeCompare(a.started_at);
  const heard = sessions.filter((s) => s.heard).sort(order);
  const quiet = sessions.filter((s) => !s.heard).sort(order);
  const have = heard.filter(has).length;
  const behind = heard.length - have;
  const row = (s: GoalSession) => {
    const way = onItsWay(s.reach, now, !s.heard);
    return (
      <li key={s.session_key} data-session-version={s.version ?? "none"} data-reach={s.reach} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-[14px] text-(--text-2)">
        <Pill tone={way ? "amber" : "green"}>{s.version === null ? "no version yet" : `version ${s.version}`}</Pill>
        <span className="min-w-0 text-(--text-1) [overflow-wrap:anywhere]">
          {sessionName(s)}{(s.title || s.repo_alias) && ` (${formatCodingApp(s.harness)})`}
          <span className="text-(--text-3)">
            {" "}
            · started {when(s.started_at)} · …{s.session_key.slice(-6)}
          </span>
        </span>
        <EvidencePill c={receiptEvidence(s.reach === "sent" ? 0 : 1)} />
        {way && <span className="basis-full">{way}</span>}
        {s.hold && (
          <span className="basis-full" data-hold-reach={s.hold}>
            {HOLD_REACH_WORDS[s.hold]}
          </span>
        )}
      </li>
    );
  };
  return (
    <div className="mb-4 border-b border-(--line) pb-4" data-goal-versions={now}>
      <h3 className="text-[15px] font-medium text-(--text-1)">Who has version {now}</h3>
      <p className="text-[14px] text-(--text-2)" data-goal-versions-sum>
        {heard.length ? `${have} of ${count(heard.length, "session")} Align heard from in the last 15 minutes.` : "Align has not heard from a session on this goal in the last 15 minutes."}
        {behind > 0 && !held ? " To stop work on an older version now, press Hold at the top of this page." : ""}
      </p>
      <ul className="divide-y divide-(--line)">{(all ? heard : heard.slice(0, VERSION_ROWS)).map(row)}</ul>
      {!all && heard.length > VERSION_ROWS && (
        <Btn
          kind="secondary"
          onClick={() => {
            keepPlace();
            setAll(true);
          }}
        >
          Show all {heard.length}
        </Btn>
      )}
      {quiet.length > 0 && (
        <details data-goal-versions-quiet>
          <summary className="min-h-[44px] cursor-pointer py-3 text-[14px] text-(--text-2) hover:text-(--text-1)">{count(quiet.length, "more session")} not heard from in the last 15 minutes</summary>
          <ul className="divide-y divide-(--line)">{quiet.map(row)}</ul>
        </details>
      )}
      <p className="mt-1 text-[13px] text-(--text-3)">Align records the version it puts in an agent&apos;s context. It can&apos;t tell whether the agent follows it.</p>
    </div>
  );
}

function SendRequest({ ws, goal, goals, me, data, onDone }: { ws: string; goal: Goal; goals: Goal[]; me: Me; data: RequestsData; onDone: () => void }) {
  const [type, setType] = useState<RequestType>("checkpoint");
  const [keys, setKeys] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const [back, setBack] = useState(false);
  const act = useAction();
  const sessions = data.sessions ?? [];
  const others = goals.filter((g) => g.id !== goal.id && g.status === "active");
  // A sign-in that ended while this was being written: what was picked and typed comes back, to send with one press.
  const box = useRef<HTMLDivElement>(null);
  useWish(me, "request", goal.id, (t) => {
    if (typeof t.type === "string" && t.type in TYPE_LABEL) setType(t.type as RequestType);
    if (Array.isArray(t.keys)) setKeys(t.keys.filter((k) => sessions.some((s) => s.session_key === k)));
    if (typeof t.target === "string") setTarget(t.target);
    if (typeof t.note === "string") setNote(t.note);
    setBack(true);
  });
  useEffect(() => {
    if (!back) return;
    const send = box.current?.querySelector<HTMLElement>("[data-send-request] button");
    send?.scrollIntoView({ block: "center" });
    send?.focus({ preventScroll: true });
  }, [back]);
  if (!sessions.length) return <Note>No agent is on this goal now, so there is no one to send a request to.</Note>;
  return (
    <div ref={box} className="mb-4 border-b border-(--line) pb-4" id="send-request">
      <p className="mb-2 text-[15px] font-medium text-(--text-1)">Send a request</p>
      {(Object.keys(TYPE_LABEL) as RequestType[]).map((t) => (
        <label key={t} className="mb-2 flex min-h-[44px] items-start gap-2 text-[15px] text-(--text-1)">
          <input type="radio" className="mt-1 size-4 shrink-0 accent-(--accent-text)" name="request-type" value={t} checked={type === t} onChange={() => setType(t)} />
          <span>
            <strong className="text-(--text-1)">{TYPE_LABEL[t]}.</strong> {TYPE_HELP[t]}
          </span>
        </label>
      ))}
      {type === "switch_goal" && (
        <>
          <p className="mb-1 text-[14px] text-(--text-2)">Sessions to move (pick at least one)</p>
          {sessions.map((s) => (
            <label key={s.session_key} className="mb-1 flex min-h-[44px] items-center gap-2 text-[15px] text-(--text-1)">
              <input type="checkbox" className="size-4 shrink-0 accent-(--accent-text)" checked={keys.includes(s.session_key)} onChange={(e) => setKeys((k) => (e.target.checked ? [...k, s.session_key] : k.filter((x) => x !== s.session_key)))} />
              <span>
                {sessionName(s)}
                {/* Two sessions can share a name (one person, one repository): the start time and the key's end tell them apart. */}
                <span className="text-(--text-3)">
                  {" "}
                  · started {when(s.started_at)} · …{s.session_key.slice(-6)}
                </span>
              </span>
            </label>
          ))}
          <Field label="Move them to">
            <Select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Pick a goal</option>
              {others.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title}
                </option>
              ))}
            </Select>
          </Field>
        </>
      )}
      <Field label="Note (optional; shown to the developer and the agent, quoted)">
        <TextArea rows={2} value={note} maxLength={280} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {back && <p className="mb-2 text-[15px] font-medium text-(--text-1)">Not sent yet. Press Send to finish.</p>}
      <div data-send-request>
        <Btn
          disabled={act.busy || (type === "switch_goal" && (!keys.length || !target))}
          onClick={() =>
            void act.run(
              () => api(`/api/v2/workspaces/${ws}/goals/${goal.id}/requests`, { body: { type, note: note || null, ...(type === "switch_goal" ? { session_keys: keys, target_goal_id: target } : {}) } }),
              () => {
                setNote("");
                setKeys([]);
                setBack(false);
                onDone();
              },
              { said: `Request sent: ${TYPE_LABEL[type]}. The answers show below.`, keep: () => keepWish(me, "request", goal.id, { type, keys, target, note }) },
            )
          }
        >
          Send
        </Btn>
      </div>
      <Err>{act.error}</Err>
    </div>
  );
}

function RequestRow({ ws, r, me, onDone }: { ws: string; r: RequestView; me: string; onDone: () => void }) {
  const act = useAction();
  const c = r.counts;
  return (
    <li className="py-3" data-request={r.id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-semibold text-(--text-1)">{TYPE_LABEL[r.type]}</span>
        {r.state === "cancelled" ? <Pill>cancelled</Pill> : r.state === "expired" ? <Pill>{r.expired_reason === "sessions_ended" ? "expired: its sessions ended" : "expired: the goal closed"}</Pill> : r.state === "open" ? <Pill tone="violet">waiting</Pill> : <Pill>answered</Pill>}
        <span className="text-[14px] text-(--text-3)">
          from {r.sender.id === me ? "you" : r.sender.name} ({r.sender.role === "approver" ? "approver" : "workspace owner"}), {when(r.created_at)}, goal version {r.goal.version}
        </span>
        {r.can_cancel && (
          <span className="ml-auto">
            <Btn kind="secondary" disabled={act.busy} onClick={() => void act.run(() => api(`/api/v2/workspaces/${ws}/goals/${r.goal.id}/requests/${r.id}`, { method: "DELETE" }), onDone, { said: "Request cancelled." })}>
              Cancel
            </Btn>
          </span>
        )}
      </div>
      {r.target_goal && <p className="text-[14px] text-(--text-2)">Move to: {r.target_goal.private ? "a goal you can't see" : r.target_goal.title}</p>}
      {r.note && <p className="text-[14px] text-(--text-2)">Note: &ldquo;{r.note}&rdquo;</p>}
      {r.cancelled_by && <p className="text-[14px] text-(--text-3)">Cancelled by {r.cancelled_by.id === me ? "you" : r.cancelled_by.name}, {when(r.cancelled_at)}</p>}
      <p className="text-[14px] text-(--text-3)">
        {c.pending} pending, {c.accepted} accepted by the developer{c.not_declined ? `, ${c.not_declined} delivered and not declined` : ""}, {c.declined} declined
        {c.expired ? `, ${c.expired} expired` : ""}
      </p>
      {r.sessions.map((s) => (
        <p key={s.session_key} className="flex flex-wrap items-center gap-2 text-[14px] text-(--text-2)">
          {sessionName(s)}
          {/* Two sessions can share a name (one person, one repository): the start time and the key's end tell them apart (X4). */}
          <span className="text-(--text-3)">
            {" "}
            · started {when(s.started_at)} · …{s.session_key.slice(-6)}
          </span>{" "}
          {statePill(s)}
        </p>
      ))}
      <Err>{act.error}</Err>
    </li>
  );
}

/** "Agents on this goal": which version each one has and how far a hold got to it, send a request, and the requests sent
 *  so far with each session's answer. A new goal version (a launch, a version saved above, the goal closing) reloads it
 *  in place, keeping what is on screen and anything typed meanwhile: never a remount and its "Loading…" (C3-4, as the
 *  change-request list, C2 N3). `goals`: the workspace's goals this person can read. */
export function AgentsOnGoalCard({ ws, goal, goals, me }: { ws: string; goal: Goal; goals: Goal[]; me: Me }) {
  const d = useApi<RequestsData>(`/api/v2/workspaces/${ws}/goals/${goal.id}/requests`);
  // Live (LIM-2516): the card reads again when this person's sessions, goals or presence move, or a hold gets further.
  // That covers a hold or release, a stop or resume, a new version, and a request reaching one of this person's own
  // sessions. An answer on someone else's session moves none of this person's views, so it still shows at the next
  // read. In place, like every other reload of this card: a half-written request stays in its box.
  useLiveReload(ws, ["sessions", "goals", "presence", "holds"], d.reload);
  const data = d.data;
  const { reload: reloadList } = d;
  const seenVersion = useRef(goal.version);
  useEffect(() => {
    if (seenVersion.current === goal.version) return;
    seenVersion.current = goal.version;
    reloadList();
  }, [goal.version, reloadList]);
  if (d.loading && !data) return <Loading />;
  if (!data) return null;
  if (!data.can_send && !data.requests.length) return null;
  return (
    <section id="agents-on-goal" ref={scrollToLinkedSection}>
      <Panel className="mb-4" title="Agents on this goal">
        {goal.status === "active" && <SessionVersions now={goal.version} sessions={data.sessions ?? []} held={!!data.hold.held} />}
        {data.can_send && <SendRequest ws={ws} goal={goal} goals={goals} me={me} data={data} onDone={d.reload} />}
        <Err>{d.error}</Err>
        {data.requests.length === 0 ? (
          <Note>No requests sent to agents on this goal yet.</Note>
        ) : (
          <ul className="divide-y divide-(--line)">
            {data.requests.map((r) => (
              <RequestRow key={`${r.id}:${r.state}`} ws={ws} r={r} me={me.id} onDone={d.reload} />
            ))}
          </ul>
        )}
      </Panel>
    </section>
  );
}
