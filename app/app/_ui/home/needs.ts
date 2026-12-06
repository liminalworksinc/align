// LIM-2472 Home, section 1 "Needs you": one ranked list of what needs a human, built only from reads this person may
// make in the browser. A pure function of those reads (no fetch here), so the page, the integrator and a Node check run
// the same rules. Every row kind names the read behind it; a kind with no backing read is left out (see LEFT OUT).
//
// Reads (all cookie GETs the person makes as themselves):
//   CR     GET /api/v2/workspaces/<ws>/change-requests        -> { waiting_on_me, mine, others }: ChangeRequest views
//          (lib/v2/changes.ts requestView: state, launch, can, waiting_on_me, approvers, launchers, revisions, times)
//   ASKS   GET /api/v2/workspaces/<ws>/asks?state=open,accepted,done,declined -> { asks: AskView[] } (lib/v2/asks.ts:57-80)
//   AL     GET /api/v2/workspaces/<ws>/alignments              -> { waiting_on_me, mine, others } (lib/v2/alignments.ts:577)
//   HOME   GET /api/v2/workspaces/<ws>/home                    -> apps.items: { last_used_at, last_read_at, ... }
//          (lib/v2/home.ts workspaceHome; an owner sees every app, anyone else their own)
//   REQ    GET /api/v2/workspaces/<ws>/goals/<g>/requests      -> { requests: RequestView[] } per goal (lib/v2/requests.ts
//          requestView: type, sender, sessions[].state incl. "declined" with updated_at), read for at most REQ_GOALS_MAX
//          goals this person reads (their own first), in parallel
//
// LEFT OUT, no read backs them for the browser:
//   - "An agent's ask waiting on a person": v2 has no agent-originated ask. Asks (lib/v2/asks.ts) are what one team was
//     asked by people, recorded by a person or imported by an owner; POST …/asks is cookie-only. They appear below as
//     kind "team_ask", worded as a team's ask, never as an agent's.
//   - "A session not on the launched plan": the sessions read (GET …/sessions) gives a session's current goal but not
//     which version it was last sent or applied; per-session receipts exist only on the goal's value read after a launch.
//     Saying a session is "not on" a version would be a claim Align can't make from these reads.

import type { DueExpectation } from "../../../../lib/v2/expectations";
import type { BudgetRequestView } from "../../../../lib/v2/budgets";
import type { StatusKind } from "../ds";
import type { Alignment, ChangeRequest } from "../types";
import { changeWaits, launchWaits, type HomePerson } from "../../../../lib/v2/home-core.mts";
import { formatCodingApp } from "../../../../lib/v2/coding-app.mts";
import { oneLine } from "../b/model";

export type NeedKind = "launch" | "decide" | "outcome" | "returned" | "agent_declined" | "team_ask" | "alignment" | "app_behind" | "budget_request";
export type NeedPhase = "needs_you" | "waiting_on_others" | "done";

/** Two orders, by person (founder ruling, LIM-2472 eaa5cf92). The order only ORDERS rows: what a person may do or see
 *  stays the server's (`cr.can`), whichever order they get.
 *    approver   launches and decisions first: approved work Align hasn't released, then what is yours to decide, then
 *               your own requests that came back, requests an agent declined, team asks, alignments, launched versions
 *               Align has not sent to an app;
 *    requester  your own requests first: those that came back, requests an agent declined, then any decision or launch
 *               that is yours, then the rest as above. */
export type RankOrder = "approver" | "requester";
export const ORDERS: Record<RankOrder, NeedKind[]> = {
  approver: ["launch", "decide", "budget_request", "outcome", "returned", "agent_declined", "team_ask", "alignment", "app_behind"],
  requester: ["returned", "agent_declined", "decide", "budget_request", "launch", "outcome", "team_ask", "alignment", "app_behind"],
};
/** The one visible line: which order this is, never the rule behind it. */
export const ORDER_LINE: Record<RankOrder, string> = { approver: "Ranked for someone who approves: launches and decisions first.", requester: "Ranked for your own requests first." };
/** The full sentence, behind "How it's ranked". */
export const ORDER_SENTENCE: Record<RankOrder, string> = {
  approver:
    "Ranked for someone who approves on a goal here: approved changes waiting to launch, then decisions waiting on you, then budget requests, then outcomes due, then your requests that came back, then requests an agent declined, then team asks, then alignments, then launched versions Align has not sent to an app. Oldest first within each.",
  requester:
    "Ranked for your own requests first: your requests that came back, then requests an agent declined, then any decision that is yours, then budget requests, then launches, then outcomes due, then team asks, then alignments, then launched versions Align has not sent to an app. Oldest first within each.",
};
/** Why this order: the rule, in words, behind "How it's ranked". */
export const ORDER_WHY: Record<RankOrder, string> = {
  approver: "You get this order because you can approve on at least one goal here: you own one, lead its team, own the workspace with a company goal, or are named on a request's approvers or launchers.",
  requester: "You get this order because nothing your reads show lets you approve on a goal here. What you may do on any request is still decided on that request.",
};
/** The approver order's sentence, kept for callers of the round-1 API. */
export const RANK_NOTE = ORDER_SENTENCE.approver;
/** The rank note, plus what wasn't checked: requests to agents are read per goal, at most REQ_GOALS_MAX goals. */
export const rankNote = (unchecked: number, unsent = 0, order: RankOrder = "approver") =>
  [ORDER_SENTENCE[order], unchecked ? `Requests to agents not checked on ${unchecked} goal${unchecked === 1 ? "" : "s"}.` : "", unsent ? `Deliveries to apps not checked on ${unsent} launch${unsent === 1 ? "" : "es"}.` : ""].filter(Boolean).join(" ");

/** What the approver rule reads. `role` and `leads` come from GET /api/v2/workspaces (this workspace's role and the teams
 *  this person leads); `goals` from GET …/goals. null: that read failed. */
export interface ApproverFacts {
  role: "owner" | "member" | "viewer" | null;
  leads: string[] | null;
  goals: { owner: { id: string }; team: { id: string } | null; level: "company" | "team"; status: string }[] | null;
}

/** Which order this person gets. Approver when their workspace role is owner or member AND any of: (a) they own an
 *  active goal; (b) they lead a team that owns an active team goal; (c) they are a workspace owner and an active company
 *  goal exists; (d) a change request lists them among its approvers or launchers, or lets them approve or launch. The
 *  server's own approval set (lib/v2/approval.ts approvalSet) is the same people; (d) also covers its fallback, where
 *  workspace owners decide for a goal whose set is empty. When a read a clause needs failed, (d) decides; when the
 *  requests failed too, approver order, which hides nothing a decider needs (`fallback` says so). */
export function rankOrder(me: string, facts: ApproverFacts | undefined, crs: ChangeRequest[] | null): { order: RankOrder; fallback: boolean } {
  if (!facts) return { order: "approver", fallback: false };
  if (facts.role === "viewer") return { order: "requester", fallback: false };
  const d = crs?.some((c) => c.approvers.some((p) => p.id === me) || c.launchers.some((p) => p.id === me) || c.can.approve || c.can.approve_and_launch || c.can.launch) ?? null;
  if (d) return { order: "approver", fallback: false };
  if (facts.role === null || facts.goals === null || facts.leads === null) return d === false ? { order: "requester", fallback: false } : { order: "approver", fallback: true };
  const active = facts.goals.filter((g) => g.status === "active");
  const a = active.some((g) => g.owner.id === me);
  const b = active.some((g) => g.team && facts.leads!.includes(g.team.id));
  const c = facts.role === "owner" && active.some((g) => g.level === "company");
  if (a || b || c) return { order: "approver", fallback: false };
  return crs === null ? { order: "approver", fallback: true } : { order: "requester", fallback: false };
}

/** The latest launch on each goal, newest first: the change requests whose value read SENT checks. */
export function latestLaunches(crs: ChangeRequest[]): ChangeRequest[] {
  const by = new Map<string, ChangeRequest>();
  for (const c of crs) {
    if (c.launch !== "launched" || !c.launch_decided_at || !c.version) continue;
    const p = by.get(c.goal.id);
    if (!p || c.version > p.version!) by.set(c.goal.id, c);
  }
  return [...by.values()].sort((a, b) => b.launch_decided_at!.localeCompare(a.launch_decided_at!) || a.id.localeCompare(b.id));
}
/** Goals whose requests to agents are read for this list. */
export const REQ_GOALS_MAX = 12;
/** Goals whose latest launch is checked for what Align sent each app. */
export const SENT_GOALS_MAX = 12;
// Rows rank by what the person can do about them. An app that hasn't read the launched plan comes last: the person's
// action there is the weakest (Align notifies nobody), and its real home as evidence is the launched goal's line.
export const KIND_ORDER: NeedKind[] = ORDERS.approver;

export const KIND_WORDS: Record<NeedKind, string> = {
  budget_request: "Budget request",
  launch: "Approved, not yet launched",
  decide: "Decision",
  outcome: "Outcome due",
  returned: "Your request came back",
  agent_declined: "Agent declined",
  team_ask: "Team ask",
  alignment: "Alignment",
  app_behind: "Launched, not sent",
};

/** Evidence counts by class. Self-reported is a person's link; agent reported is a link a connected app added; a receipt
 *  is a goal read Align served (apps) ; not observed is an app Align has seen no goal read from. */
export interface EvidenceCounts {
  receipt: number;
  agent_reported: number;
  not_observed: number;
  self_reported: number;
}

export interface Need {
  key: string;
  kind: NeedKind;
  phase: NeedPhase;
  goal: { id: string; title: string } | null;
  /** Who asked, or what caused it. */
  cause: string;
  /** The person's words for the row (the request's reason, the ask text), quoted by the renderer. */
  quote: string | null;
  /** When the wait is measured from, and which field that is. */
  since: { at: string; field: string } | null;
  evidence: EvidenceCounts;
  /** The one action: its label and what it opens. Empty when the row is someone else's (`who` says whose). */
  action: { label: string; opens: string } | null;
  /** Whose move it is when it isn't this person's. */
  who: string | null;
  /** The review link target, "?review=<goal>.<id>", for a change request. */
  review: string | null;
  tone: StatusKind;
  /** The row's label: the kind's word (KIND_WORDS) while open; once done, what happened ("Launched as v2", "Declined"). */
  word: string;
  /** The change request a row is about, for the renderer's evidence summary. */
  cr?: ChangeRequest;
  outcome?: DueExpectation;
  href?: string;
}

/** Not a judgment, so never a row and never counted: a connected app Align has recorded no goal read from (a setup
 *  state, with no goal). Home prints at most one muted line for these under the list. */
export interface Notice {
  kind: "app_never_read";
  app: { id: string; name: string };
  connected_by: HomePerson;
  action: { label: "See apps"; opens: "apps" };
}

export interface NeedsInput {
  budgets?: BudgetRequestView[] | null;
  ws: string;
  me: string;
  /** CR: every view from the three groups. */
  crs: ChangeRequest[] | null;
  /** ASKS. */
  asks: AskLite[] | null;
  /** AL: every view from the three groups. */
  alignments: Alignment[] | null;
  /** HOME apps.items. */
  apps: AppLite[] | null;
  outcomes?: DueExpectation[] | null;
  /** SENT: per goal, the latest launch and the apps the value read says Align sent that version
   *  (GET …/change-requests/<id>/value apps.items); null when it couldn't be read. */
  sends?: { goal: { id: string; title: string }; cr: string; version: number; launched_at: string; apps: { id: string }[]; current_version?: number }[] | null;
  /** Declined requests this person has opened since (local storage); absent: declined requests stay in Done. */
  declinedSeen?: Set<string>;
  /** Active goals, by id (goals read); null when it failed. */
  activeGoals?: Set<string> | null;
  /** The approver rule's reads (rankOrder); absent: approver order. */
  approver?: ApproverFacts;
  /** REQ, per goal read; null when none could be read. */
  requests?: { goal: { id: string; title: string }; requests: RequestLite[] }[] | null;
}

/** The fields of a request to agents (lib/v2/requests.ts requestView) this model reads. */
export interface RequestLite {
  id: string;
  type: "replan" | "checkpoint" | "switch_goal";
  sender: HomePerson;
  state: "open" | "answered" | "expired" | "cancelled";
  sessions: { session_key: string; owner: HomePerson; repo_alias: string | null; harness: string; state: string; updated_at: string }[];
}

/** The fields of an AskView (lib/v2/asks.ts:57-80) this model reads. */
export interface AskLite {
  id: string;
  state: "open" | "accepted" | "done" | "declined" | "withdrawn";
  team: { id: string; name: string };
  goal: { id: string; title: string } | null;
  text: string;
  from_label: string | null;
  requester: HomePerson;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
  waiting_on_me: boolean;
  can: { accept: boolean; decline: boolean; done: boolean };
}

/** The fields of a Home app item (lib/v2/home.ts) this model reads. */
export interface AppLite {
  id: string;
  name: string;
  connected_by: HomePerson;
  approved_at: string;
  last_used_at: string | null;
  last_read_at: string | null;
}

const none = (): EvidenceCounts => ({ receipt: 0, agent_reported: 0, not_observed: 0, self_reported: 0 });
const names = (ps: HomePerson[], me: string) => (ps.length ? ps.map((p) => (p.id === me ? "you" : p.name)).join(", ") : "nobody yet");

/** A request's links on its current revision, by who reported them (Evidence.source, lib/v2/evidence.ts). */
function crEvidence(cr: ChangeRequest): EvidenceCounts {
  const e = none();
  for (const x of cr.revisions.find((r) => r.revision === cr.revision)?.evidence ?? []) {
    if (x.source === "agent") e.agent_reported++;
    else e.self_reported++;
  }
  return e;
}

const reviewOf = (cr: ChangeRequest) => `?review=${cr.goal.id}.${cr.id}`;
const goalOf = (cr: ChangeRequest) => ({ id: cr.goal.id, title: cr.goal.title });

/** One change request as at most one row (CR read). */
function crNeed(cr: ChangeRequest, me: string, returning?: Set<string>): Need | null {
  const base = { key: `cr:${cr.id}`, goal: goalOf(cr), quote: cr.reason, evidence: crEvidence(cr), review: reviewOf(cr), cr, word: "" };
  // Asking on a goal they own, the requester can decide it too (the server's approval set): say why it is theirs to
  // decide, so "Decision" beside "Your request" doesn't read as a mistake (LIM-2513 journey pass).
  const asker = cr.requester.id === me ? (cr.can.approve ? "Your request, on your own goal" : "Your request") : `${cr.requester.name}'s request`;
  const c = cr.can;
  const next = cr.version ?? cr.base_version + 1;

  // (b) An approved change not launched (launchWaits: state approved, launch pending or not_yet).
  const lw = launchWaits(cr);
  if (lw) {
    // Nobody can launch it as it stands: a dependency it adds would close a loop (C5-1). Shown, with the server's reason.
    if (cr.dependency_loop)
      return { ...base, kind: "launch", phase: "waiting_on_others", tone: "held", cause: asker, since: cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null, action: null, who: `Nobody can launch it as it stands: ${cr.dependency_loop}` };
    const since = cr.launch === "not_yet" && cr.launch_decided_at ? { at: cr.launch_decided_at, field: "launch_decided_at" } : cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null;
    return lw.can_launch
      ? { ...base, kind: "launch", phase: "needs_you", tone: cr.launch === "not_yet" ? "held" : "approved", cause: `${oneLine(cr)} · ${asker}, approved by ${cr.approved_by?.id === me ? "you" : (cr.approved_by?.name ?? "an approver")}`, since, action: { label: `Launch v${next}`, opens: "review: launch" }, who: null }
      : { ...base, kind: "launch", phase: "waiting_on_others", tone: cr.launch === "not_yet" ? "held" : "approved", cause: asker, since, action: null, who: `${names(lw.launchers, me)} can launch it` };
  }

  // (a) and (c): open requests (changeWaits: pending, countered).
  const w = changeWaits(cr);
  if (w) {
    // The wait starts at the latest revision (a counter or an update writes one); updated_at would restart it whenever
    // evidence is added or a condition acknowledged.
    const last = cr.revisions.reduce<ChangeRequest["revisions"][number] | null>((m, r) => (!m || r.revision > m.revision ? r : m), null);
    const since = last ? { at: last.created_at, field: "revisions[latest].created_at" } : { at: cr.created_at, field: "created_at" };
    // (a) A decision waiting on you: your `can` has a decision (approve, approve_and_launch, reject or counter).
    if ((w.next === "decide" || w.next === "resolve_loop") && (c.approve || c.approve_and_launch || c.reject || c.counter)) {
      // "Review", not a decision's name: the choice is made in the review.
      // What it changes leads, so two requests on one goal never read alike (founder ruling, PR 68 pass 1 item 9).
      return { ...base, kind: "decide", phase: "needs_you", tone: "pending", cause: `${oneLine(cr)} · ${asker}`, since, action: { label: "Review", opens: "review" }, who: null };
    }
    // (c) Your request that came back: a suggested change to accept, a condition to acknowledge, an update to the
    // goal's current version.
    if (cr.requester.id === me && (c.accept_counter || (c.acknowledge && cr.condition && !cr.condition.acknowledged_by) || (c.rebase && cr.behind))) {
      // The row names what to look at, never the decision before the review ("See the change", not "Accept the change").
      const label = c.accept_counter ? "See the change" : c.acknowledge && cr.condition && !cr.condition.acknowledged_by ? "See the condition" : `Update to v${cr.goal.version}`;
      const why = c.accept_counter ? "An approver suggested a change" : label === "Confirm the condition" ? "Approved on a condition" : `The goal moved on to v${cr.goal.version}`;
      return { ...base, kind: "returned", phase: "needs_you", tone: c.accept_counter ? "countered" : "pending", cause: why, since, action: { label, opens: "review" }, who: null };
    }
    // "Your request came back" only for the requester; anyone else sees what the request waits for.
    const other = cr.requester.id !== me && (w.next === "accept_counter" || w.next === "rebase");
    return { ...base, word: other ? (w.next === "accept_counter" ? "Change suggested" : "Needs an update") : "", kind: w.next === "accept_counter" || w.next === "rebase" ? "returned" : "decide", phase: "waiting_on_others", tone: cr.state === "countered" ? "countered" : "pending", cause: asker, since, action: null, who: `Waiting on ${names(w.waiting_on, me)}` };
  }

  // (c) Your declined request, back on your Home until you open it (founder ruling, LIM-2472 eaa5cf92): the newest of your
  // requests on an active goal, declined, with the decider's reason; "Propose again" (decidedReturns says which).
  if (returning?.has(cr.id)) {
    const by = cr.rejected_by ? (cr.rejected_by.id === me ? "you" : cr.rejected_by.name) : "an approver";
    return {
      ...base,
      kind: "returned",
      phase: "needs_you",
      tone: "declined",
      word: "Declined",
      cause: `Declined by ${by}${cr.rejection_reason ? `: “${cr.rejection_reason}”` : ""}`,
      quote: cr.rejection_reason,
      since: cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null,
      action: { label: "Propose again", opens: "goal" },
      who: null,
    };
  }

  // Done: decided, withdrawn, superseded, or launched.
  const at = cr.launch_decided_at ?? cr.decided_at ?? cr.updated_at;
  const field = cr.launch_decided_at ? "launch_decided_at" : cr.decided_at ? "decided_at" : "updated_at";
  const tone: StatusKind = cr.launch === "launched" ? "launched" : cr.state === "rejected" ? "declined" : cr.state === "approved" ? "approved" : "draft";
  const word = cr.launch === "launched" ? `Launched as v${cr.version}` : cr.state === "rejected" ? "Declined" : cr.state === "withdrawn" ? "Withdrawn" : cr.launch === "superseded" || cr.state === "superseded" ? "Superseded" : "Approved";
  return { ...base, kind: cr.launch === "launched" ? "launch" : "decide", phase: "done", tone, word, cause: asker, since: { at, field }, action: null, who: null };
}

/** One team ask as a row (ASKS read). Waiting on you: open and you lead the team, or accepted and your team finishes it
 *  (AskView.waiting_on_me, lib/v2/asks.ts:220). */
function askNeed(a: AskLite, me: string): Need {
  const base = { key: `ask:${a.id}`, kind: "team_ask" as const, goal: a.goal, quote: a.text, evidence: none(), review: null, word: "" };
  const cause = `${a.from_label ?? (a.requester.id === me ? "You" : a.requester.name)} asked ${a.team.name}`;
  if (a.state === "done" || a.state === "declined" || a.state === "withdrawn")
    return { ...base, phase: "done", tone: a.state === "done" ? "approved" : a.state === "declined" ? "declined" : "draft", word: a.state === "done" ? "Ask done" : a.state === "declined" ? "Ask declined" : "Ask withdrawn", cause, since: { at: a.decided_at ?? a.updated_at, field: a.decided_at ? "decided_at" : "updated_at" }, action: null, who: null };
  const since = { at: a.state === "accepted" && a.decided_at ? a.decided_at : a.created_at, field: a.state === "accepted" && a.decided_at ? "decided_at" : "created_at" };
  if (a.waiting_on_me)
    return { ...base, phase: "needs_you", tone: "pending", cause, since, action: a.state === "open" ? { label: "Accept or decline", opens: "asks" } : { label: "Mark done", opens: "asks" }, who: null };
  return { ...base, phase: "waiting_on_others", tone: "pending", cause, since, action: null, who: a.state === "open" ? `Waiting on a lead of ${a.team.name}` : `Accepted; waiting on ${a.team.name} to finish it` };
}

/** One alignment as a row (AL read; alignmentWaits would give the same people). */
function alignmentNeed(a: Alignment, me: string): Need | null {
  const target = a.target_goal?.visible && a.target_goal.id && a.target_goal.title ? { id: a.target_goal.id, title: a.target_goal.title } : null;
  const base = { key: `al:${a.id}`, kind: "alignment" as const, goal: target, quote: a.note, evidence: none(), review: null, word: "" };
  // What tells two alignments on one goal apart leads, so a one-line row never truncates it away: the source goal, or
  // for sessions the choice and each session's key end (A1-cross-9, as the Alignments tab names them).
  const src = a.source_goal ? (a.source_goal.visible && a.source_goal.title ? a.source_goal.title : "a goal you can't see") : null;
  const asker = a.requester.id === me ? "You ask" : `${a.requester.name} asks`;
  const choice = a.choice === "contribution" ? "Contribution only" : "Work toward, usage moves";
  const sessions = a.sessions.length === 1 ? `session …${a.sessions[0].key_end}` : a.sessions.length ? `sessions ${a.sessions.map((x) => `…${x.key_end}`).join(", ")}` : "";
  const cause = src
    ? `From ${src}: ${asker.toLowerCase().startsWith("you") ? "you ask" : asker} to align with ${target ? "this goal" : "a goal you can't see"}`
    : `${[choice, sessions].filter(Boolean).join(" · ")}: ${asker.toLowerCase().startsWith("you") ? "you ask" : asker} to align with ${target ? "this goal" : "a goal you can't see"}`;
  if (a.state === "approved" || a.state === "rejected" || a.state === "withdrawn" || a.state === "revoked")
    return { ...base, phase: "done", tone: a.state === "approved" ? "approved" : a.state === "rejected" ? "declined" : "draft", word: a.state === "approved" ? "Alignment approved" : a.state === "rejected" ? "Alignment declined" : a.state === "revoked" ? "Alignment revoked" : "Alignment withdrawn", cause, since: { at: a.closed_at ?? a.updated_at, field: a.closed_at ? "closed_at" : "updated_at" }, action: null, who: null };
  const lastH = a.history.reduce<Alignment["history"][number] | null>((m, h) => (!m || h.revision > m.revision ? h : m), null);
  const since = lastH ? { at: lastH.created_at, field: "history[latest].created_at" } : { at: a.created_at, field: "created_at" };
  if (a.waiting_on_me) {
    const label = a.can.accept_counter ? "Accept the change" : "Review";
    return { ...base, phase: "needs_you", tone: a.state === "countered" ? "countered" : "pending", cause, since, action: { label, opens: "alignments" }, who: null };
  }
  const waiting = a.state === "countered" ? [a.requester] : a.requirements.filter((r) => !r.approved_by).flatMap((r) => r.approvers);
  return { ...base, phase: "waiting_on_others", tone: a.state === "countered" ? "countered" : "pending", cause, since, action: null, who: `Waiting on ${names(waiting, me)}` };
}

/** Connected apps Align has not sent a launched version to (HOME apps + SENT). For the latest launch on each goal
 *  (at most SENT_GOALS_MAX goals, newest launches first), the value read lists the apps an MCP goal read was sent that
 *  version (lib/oauth/grants.ts appsSentGoalVersion, recorded per app, goal and version); an app this person can see,
 *  that Align has served some goal read, and that isn't in that list gets a row: "Align has not sent v<n> to <app>."
 *  Not observed for v<n>. An app with no goal read at all is a notice, not a row (neverRead). Nothing is said about
 *  what the app or its agent is doing. */
function appNeeds(apps: AppLite[], sends: NonNullable<NeedsInput["sends"]> | undefined, me: string): Need[] {
  const out: Need[] = [];
  const mine = (a: AppLite) => a.connected_by.id === me;
  const row = (a: AppLite, key: string, goal: Need["goal"], cause: string, since: Need["since"], e: EvidenceCounts): Need => ({
    key,
    kind: "app_behind",
    phase: mine(a) ? "needs_you" : "waiting_on_others",
    goal,
    cause,
    quote: null,
    since,
    evidence: e,
    action: mine(a) ? { label: "See apps", opens: "apps" } : null,
    who: mine(a) ? null : `Connected by ${a.connected_by.name}`,
    review: null,
    tone: "draft",
    word: "",
  });
  for (const s of sends ?? []) {
    const sent = new Set(s.apps.map((x) => x.id));
    for (const a of apps) {
      if (!a.last_read_at || sent.has(a.id)) continue;
      const e = none();
      e.not_observed = 1;
      // A newer version saved directly (no change request) may have been sent; these reads can't tell, so the row
      // names the goal's current version rather than reading as "behind".
      const now = s.current_version && s.current_version > s.version ? ` The goal is now at v${s.current_version}.` : "";
      out.push(row(a, `app:${a.id}:${s.goal.id}:${s.version}`, s.goal, `Align has not sent v${s.version} to the app ${a.name}.${now}`, { at: s.launched_at, field: "launch_decided_at" }, e));
    }
  }
  return out;
}

/** Apps Align has recorded no goal read from (HOME apps): notices, launches or not. */
function neverRead(apps: AppLite[]): Notice[] {
  return apps.filter((a) => !a.last_read_at).map((a) => ({ kind: "app_never_read", app: { id: a.id, name: a.name }, connected_by: a.connected_by, action: { label: "See apps", opens: "apps" } }));
}

const TYPE_WORDS: Record<RequestLite["type"], string> = { replan: "replan", checkpoint: "checkpoint", switch_goal: "switch goal" };

/** Your requests to agents that a session declined (REQ). The decline is the session's own answer, so it is Agent
 *  reported, never "the agent is blocked". One row per request; done once the request is cancelled. */
function declinedNeeds(groups: NonNullable<NeedsInput["requests"]>, me: string): Need[] {
  const out: Need[] = [];
  for (const { goal, requests } of groups)
    for (const r of requests) {
      if (r.sender.id !== me) continue;
      const declined = r.sessions.filter((x) => x.state === "declined");
      if (!declined.length) continue;
      const first = declined[0]!;
      const latest = declined.reduce((a, b) => (b.updated_at > a.updated_at ? b : a));
      const who = `${formatCodingApp(first.harness)}${first.repo_alias ? ` in ${first.repo_alias}` : ""}${declined.length > 1 ? ` and ${declined.length - 1} more` : ""}`;
      const e = none();
      e.agent_reported = declined.length;
      out.push({
        key: `req:${r.id}`,
        kind: "agent_declined",
        phase: r.state === "cancelled" ? "done" : "needs_you",
        goal,
        cause: `${who} declined your ${TYPE_WORDS[r.type]} request`,
        quote: null,
        since: { at: latest.updated_at, field: "sessions[].updated_at" },
        evidence: e,
        action: r.state === "cancelled" ? null : { label: "Open the requests", opens: "goal requests" },
        who: null,
        review: null,
        tone: "draft",
        word: "",
      });
    }
  return out;
}

/** Which of this person's declined requests come back to their Home: per active goal, the newest of their requests
 *  (by created_at, then id), when it was declined and they haven't opened it since. "Opened" is a seen-marker kept in
 *  this browser's local storage only (needs-list.tsx); across devices it needs a server field, which is on Sean's list.
 *  With the goals read failed (activeGoals null) every goal counts as active, so nothing is hidden for a read failure. */
export function declinedReturns(crs: ChangeRequest[], me: string, seen: Set<string>, activeGoals: Set<string> | null): Set<string> {
  const newest = new Map<string, ChangeRequest>();
  for (const c of crs) {
    if (c.requester.id !== me) continue;
    const p = newest.get(c.goal.id);
    if (!p || c.created_at > p.created_at || (c.created_at === p.created_at && c.id > p.id)) newest.set(c.goal.id, c);
  }
  return new Set([...newest.values()].filter((c) => c.state === "rejected" && !seen.has(c.id) && (!activeGoals || activeGoals.has(c.goal.id))).map((c) => c.id));
}

/** A row's label: its own once done, else its kind's word. */
const withWord = (n: Need): Need => ({ ...n, word: n.word || KIND_WORDS[n.kind] });

/** One change request as the row Home would show for it (kind, word, tone, action), for the desk's rows, so a request
 *  has the same label in both places. Null when Home shows no row (an approved change that can't launch is shown). */
export function needForChangeRequest(cr: ChangeRequest, me: string): Need | null {
  const n = crNeed(cr, me);
  return n && withWord(n);
}

function outcomeNeed(outcome: DueExpectation): Need {
  return {
    key: `outcome:${outcome.change_request_id}`,
    kind: "outcome",
    phase: "needs_you",
    goal: outcome.goal,
    cause: `${outcome.measure_text} · Expected: ${outcome.expected}`,
    quote: outcome.expected,
    since: { at: outcome.due_on, field: "due_on" },
    evidence: { ...none(), self_reported: 1 },
    action: { label: "Report outcome", opens: "review" },
    who: null,
    review: `?review=${outcome.goal.id}.${outcome.change_request_id}`,
    tone: "pending",
    word: "",
    outcome,
  };
}

/** Every row this person's reads support, ranked, in its phase. A read that failed (null) contributes no rows; the
 *  renderer says that kind is unknown rather than showing nothing. */
/** A source Align couldn't read, as a noun phrase that reads after "the" ("Align couldn't read the asks and the
 *  deliveries to apps"). */
export type Unknown = "change requests" | "asks" | "alignments" | "workspace summary" | "requests to agents" | "deliveries to apps" | "outcomes due" | "budget requests";

export function buildNeeds(input: NeedsInput): { rows: Need[]; unknown: Unknown[]; notices: Notice[]; order: RankOrder; orderFallback: boolean } {
  const { me } = input;
  const rows: Need[] = [];
  const unknown: Unknown[] = [];
  const returning = input.crs && input.declinedSeen ? declinedReturns(input.crs, me, input.declinedSeen, input.activeGoals ?? null) : undefined;
  if (input.crs) for (const cr of input.crs) {
    const n = crNeed(cr, me, returning);
    if (n) rows.push(n);
  }
  else unknown.push("change requests");
  if (input.asks) for (const a of input.asks) rows.push(askNeed(a, me));
  else unknown.push("asks");
  if (input.alignments) for (const a of input.alignments) {
    const n = alignmentNeed(a, me);
    if (n) rows.push(n);
  }
  else unknown.push("alignments");
  if (input.requests) rows.push(...declinedNeeds(input.requests, me));
  else if (input.requests === null) unknown.push("requests to agents");
  if (input.apps) rows.push(...appNeeds(input.apps, input.sends ?? undefined, me));
  else unknown.push("workspace summary");
  if (input.outcomes) rows.push(...input.outcomes.map(outcomeNeed));
  else if (input.outcomes === null) unknown.push("outcomes due");
  if (input.sends === null) unknown.push("deliveries to apps");
  if (input.budgets === null) unknown.push("budget requests");
  for (const r of input.budgets ?? []) {
    const mine = r.requester.id === me, needs = r.waiting_on_me || mine && r.state === "declined" && r.can.second_look;
    rows.push({ key: `budget:${r.id}`, kind: "budget_request", phase: needs ? "needs_you" : r.state === "waiting" ? "waiting_on_others" : "done", goal: r.goal,
      cause: `${r.team.name}: ${mine ? "you" : r.requester.name} asked for more team budget`, quote: r.reason,
      since: { at: r.updated_at, field: "updated_at" }, evidence: none(), action: needs ? { label: r.state === "declined" ? "Ask for a second look" : "Review budget request", opens: "budget" } : null,
      who: `${r.state_note} ${r.filing_note}`, review: null, tone: r.state === "declined" ? "declined" : r.state === "granted" ? "approved" : "pending", word: r.state === "waiting" ? "Budget request" : r.state === "granted" ? "Budget granted" : r.state === "declined" ? "Budget declined" : r.state === "withdrawn" ? "Budget withdrawn" : "Budget expired",
      href: `/app/w/${input.ws}/spend?team=${encodeURIComponent(r.team.id)}&month=${r.month}&request=${encodeURIComponent(r.id)}` });
  }
  const { order, fallback } = rankOrder(me, input.approver, input.crs);
  return { rows: rankNeeds(rows.map(withWord), order), unknown, notices: input.apps ? neverRead(input.apps) : [], order, orderFallback: fallback };
}

const PHASE_ORDER: NeedPhase[] = ["needs_you", "waiting_on_others", "done"];

/** Phase, then kind order, then oldest first (done: newest first, by time alone), then key, so the order never depends
 *  on the order a read returned. */
export function rankNeeds(rows: Need[], order: RankOrder = "approver"): Need[] {
  const KIND_ORDER = ORDERS[order];
  return [...rows].sort((x, y) => {
    const ph = PHASE_ORDER.indexOf(x.phase) - PHASE_ORDER.indexOf(y.phase);
    if (ph) return ph;
    const k = KIND_ORDER.indexOf(x.kind) - KIND_ORDER.indexOf(y.kind);
    if (x.phase !== "done" && k) return k;
    // A row with no recorded time goes last within its kind (the renderer says "time not recorded").
    if (!x.since !== !y.since) return x.since ? -1 : 1;
    const ax = x.since?.at ?? "";
    const ay = y.since?.at ?? "";
    if (ax !== ay) return x.phase === "done" ? ay.localeCompare(ax) : ax.localeCompare(ay);
    if (k) return k;
    return x.key.localeCompare(y.key);
  });
}

export const inPhase = (rows: Need[], p: NeedPhase) => rows.filter((r) => r.phase === p);
