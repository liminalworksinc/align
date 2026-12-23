// LIM-2472 Home, section 1 "Needs you": one ranked list of what needs a human, built only from reads this person may
// make in the browser. A pure function of those reads (no fetch here), so the page, the integrator and a Node check run
// the same rules. Every row kind names the read behind it.
//
// Reads (all cookie GETs the person makes as themselves):
//   CR     GET /api/v2/workspaces/<ws>/change-requests        -> { waiting_on_me, mine, others }: ChangeRequest views
//          (lib/v2/changes.ts requestView: state, launch, can, waiting_on_me, approvers, launchers, revisions, times)
//   ASKS   GET /api/v2/workspaces/<ws>/asks?state=open,accepted,done,declined -> { asks: AskView[] } (lib/v2/asks.ts:57-80)
//   AL     GET /api/v2/workspaces/<ws>/alignments              -> { waiting_on_me, mine, others } (lib/v2/alignments.ts:577)
//   HOME   GET /api/v2/workspaces/<ws>/home                    -> over every goal at once (lib/v2/home.ts workspaceHome):
//          apps.items (an owner sees every app, anyone else their own), outcomes, budget_requests, target_changes (new
//          targets for agent time), agent_requests.declined (this person's requests that a session declined) and unsent
//          (the newest launched version of a goal, for each app Align has not sent it to)
//
// An ask here is always one that people made of a team (lib/v2/asks.ts), so its row never calls it an agent's.

import type { DueExpectation } from "../../../../lib/v2/expectations";
import type { BudgetRequestView, MissingBudget } from "../../../../lib/v2/budgets";
import { monthName, noBudgetWords } from "../../../../lib/v2/budget-words.mts";
import type { HomeOutdatedTargets, HomeTargetChange, HomeTeammateRequest, HomeUnsent } from "../../../../lib/v2/home";
import type { DeclinedAgentRequest } from "../../../../lib/v2/requests";
import type { StatusKind } from "../ds";
import type { Alignment, ChangeRequest } from "../types";
import { changeWaits, launchWaits, type HomePerson } from "../../../../lib/v2/home-core.mts";
import { formatCodingApp } from "../../../../lib/v2/coding-app.mts";
import { crStatus, oneLine, outOfDateLine, PUT_OFF, targetsOutOfDateLine } from "../b/model";
import { isSample } from "../../../../lib/v2/sample-data";
import { iso } from "@/lib/v2/text-core.mts";

export type NeedKind = "launch" | "decide" | "outcome" | "returned" | "agent_declined" | "team_ask" | "teammate_request" | "alignment" | "app_behind" | "budget_request" | "no_budget";
export type NeedPhase = "needs_you" | "waiting_on_others" | "done";

/** Two orders, by person (founder ruling, LIM-2472 eaa5cf92). The order only ORDERS rows: what a person may do or see
 *  stays the server's (`cr.can`), whichever order they get.
 *    approver   launches and decisions first: approved work Align hasn't released, then what is yours to decide, then
 *               your own proposals that came back, requests an agent declined, team asks, alignments, launched versions
 *               Align has not sent to an app;
 *    requester  your own proposals first: those that came back, requests an agent declined, then any decision or launch
 *               that is yours, then the rest as above.
 *  A target change is a proposal too, so it ranks with the others: as a launch, a decision or one that came back. */
export type RankOrder = "approver" | "requester";
export const ORDERS: Record<RankOrder, NeedKind[]> = {
  approver: ["launch", "decide", "budget_request", "no_budget", "outcome", "returned", "agent_declined", "team_ask", "teammate_request", "alignment", "app_behind"],
  requester: ["returned", "agent_declined", "decide", "budget_request", "no_budget", "launch", "outcome", "team_ask", "teammate_request", "alignment", "app_behind"],
};
/** The one visible line: which order this is, never the rule behind it. */
export const ORDER_LINE: Record<RankOrder, string> = { approver: "Ranked for someone who approves: launches and decisions first.", requester: "Ranked for your own proposals first." };
/** The full sentence, behind "How it's ranked". */
export const ORDER_SENTENCE: Record<RankOrder, string> = {
  approver:
    "Ranked for someone who approves on a goal here: approved proposals waiting to launch, then proposals waiting on your decision, then budget requests, then teams with no budget for the new month, then outcomes due, then your proposals that came back, then requests an agent declined, then asks from other teams, then requests from teammates, then alignments, then launched versions Align has not sent to an app. Oldest first within each.",
  requester:
    "Ranked for your own proposals first: those that came back, then requests an agent declined, then any decision that is yours, then budget requests, then teams with no budget for the new month, then launches, then outcomes due, then asks from other teams, then requests from teammates, then alignments, then launched versions Align has not sent to an app. Oldest first within each.",
};
/** Why this order: the rule, in words, behind "How it's ranked". */
export const ORDER_WHY: Record<RankOrder, string> = {
  approver: "You get this order because you can approve on at least one goal here: you own one, lead its team, own the workspace with a company goal, or are named on a proposal's approvers or launchers.",
  requester: "You get this order because nothing your reads show lets you approve on a goal here. What you may do on any proposal is still decided on that proposal.",
};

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

// Rows rank by what the person can do about them. An app that hasn't read the launched plan comes last: the person's
// action there is the weakest (Align notifies nobody), and its real home as evidence is the launched goal's line.
export const KIND_ORDER: NeedKind[] = ORDERS.approver;

export const KIND_WORDS: Record<NeedKind, string> = {
  budget_request: "Budget request",
  no_budget: "No budget yet",
  launch: "Approved, not yet launched",
  decide: "Proposal",
  outcome: "Outcome due",
  returned: "Your proposal came back",
  agent_declined: "Agent declined",
  team_ask: "Ask",
  teammate_request: "Teammate request",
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
  /** The row's label: the kind's word (KIND_WORDS) while open; once done, what happened ("Launched v2", "Declined"). */
  word: string;
  /** One of the sample workspace's own rows. */
  sample?: boolean;
  /** The change request a row is about, for the renderer's evidence summary. */
  cr?: ChangeRequest;
  /** Your closed target change: opening it marks this id seen, so the row goes. */
  returned?: string;
  outcome?: DueExpectation;
  /** The team and month a "no budget yet" row asks about. */
  missing?: MissingBudget;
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
  /** HOME missing_budgets: teams with a budget last month and no decision about this one (an older server: absent). */
  missingBudgets?: MissingBudget[] | null;
  /** HOME teammate_requests: a teammate's requests that wait for this person's answer. */
  teammates?: HomeTeammateRequest[] | null;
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
  /** HOME unsent: the newest launched version of a goal, for each app Align has not sent it to; null when it couldn't be read. */
  unsent?: HomeUnsent[] | null;
  /** HOME target_changes: new targets for agent time that wait on someone; null when it couldn't be read. */
  target_changes?: HomeTargetChange[] | null;
  /** HOME target_changes.out_of_date: this person's own that someone else's change put out of date. */
  outdated_targets?: HomeOutdatedTargets[];
  /** What came back (declined and out-of-date proposals, out-of-date target changes) that this person has opened since
   *  (local storage); absent: proposals stay in Done, and target changes on Alignments. */
  declinedSeen?: Set<string>;
  /** Active goals, by id (goals read); null when it failed. */
  activeGoals?: Set<string> | null;
  /** The approver rule's reads (rankOrder); absent: approver order. */
  approver?: ApproverFacts;
  /** HOME agent_requests.declined: this person's requests to agents that a session declined; null when it couldn't be read. */
  declined_by_agents?: DeclinedAgentRequest[] | null;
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
const names = (ps: HomePerson[], me: string) => (ps.length ? ps.map((p) => (p.id === me ? "you" : iso(p.name))).join(", ") : "nobody yet");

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

/** One proposal as at most one row (CR read). */
function crNeed(cr: ChangeRequest, me: string, returning?: Set<string>): Need | null {
  const base = { key: `cr:${cr.id}`, goal: goalOf(cr), quote: cr.reason, evidence: crEvidence(cr), review: reviewOf(cr), cr, word: "" };
  // Asking on a goal they own, the requester can decide it too (the server's approval set): say why it is theirs to
  // decide, so "Review" beside "Your proposal" doesn't read as a mistake (LIM-2513 journey pass).
  const asker = cr.requester.id === me ? (cr.can.approve ? "Your proposal, on your own goal" : "Your proposal") : `${iso(cr.requester.name)}'s proposal`;
  const c = cr.can;
  const next = cr.version ?? cr.base_version + 1;

  // (b) An approved change not launched (launchWaits: state approved, launch pending or not_yet).
  const lw = launchWaits(cr);
  if (lw) {
    // Nobody can launch it as it stands: a dependency it adds would close a loop (C5-1). Shown, with the server's reason.
    if (cr.dependency_loop)
      return { ...base, kind: "launch", phase: "waiting_on_others", tone: "held", cause: asker, since: cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null, action: null, who: `Nobody can launch it as it stands: ${cr.dependency_loop}` };
    const since = cr.launch === "not_yet" && cr.launch_decided_at ? { at: cr.launch_decided_at, field: "launch_decided_at" } : cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null;
    // One that waits and one that someone chose not to launch yet are two states, so they never share a label.
    if (cr.launch === "not_yet") base.word = PUT_OFF;
    return lw.can_launch
      ? { ...base, kind: "launch", phase: "needs_you", tone: cr.launch === "not_yet" ? "held" : "approved", cause: `${oneLine(cr)} · ${asker}, approved by ${cr.approved_by?.id === me ? "you" : iso(cr.approved_by?.name ?? "an approver")}`, since, action: { label: `Launch v${next}`, opens: "review: launch" }, who: null }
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
      const condition = !c.accept_counter && c.acknowledge && !cr.condition?.acknowledged_by ? cr.condition : null;
      const label = c.accept_counter ? "See the change" : condition ? "See the condition" : `Update to v${cr.goal.version}`;
      const why = c.accept_counter ? "An approver suggested a change" : condition ? `It has a condition nobody has confirmed yet: “${iso(condition.text)}”` : `The goal moved on to v${cr.goal.version}`;
      return { ...base, kind: "returned", phase: "needs_you", tone: c.accept_counter ? "countered" : "pending", cause: why, since, action: { label, opens: "review" }, who: null };
    }
    // "Your proposal came back" only for the requester; anyone else sees what the proposal waits for.
    const other = cr.requester.id !== me && (w.next === "accept_counter" || w.next === "rebase");
    return { ...base, word: other ? (w.next === "accept_counter" ? "Change suggested" : "Needs an update") : "", kind: w.next === "accept_counter" || w.next === "rebase" ? "returned" : "decide", phase: "waiting_on_others", tone: cr.state === "countered" ? "countered" : "pending", cause: asker, since, action: null, who: `Waiting on ${names(w.waiting_on, me)}` };
  }

  // (c) Your closed proposal, back on your Home until you open it (founder ruling, LIM-2472 eaa5cf92): the newest of yours
  // on an active goal, declined, with the decider's reason, or put out of date by someone else's change, with what did
  // it; "Propose again" (closedReturns says which).
  if (returning?.has(cr.id) && cr.state === "superseded")
    return {
      ...base,
      kind: "returned",
      phase: "needs_you",
      tone: "draft",
      word: crStatus(cr).label,
      cause: `${outOfDateLine(cr, me)} Your proposal never reached agents.`,
      quote: null,
      since: { at: cr.out_of_date?.at ?? cr.updated_at, field: cr.out_of_date ? "out_of_date.at" : "updated_at" },
      action: { label: "Propose again", opens: "goal" },
      who: null,
    };
  if (returning?.has(cr.id)) {
    const by = cr.rejected_by ? (cr.rejected_by.id === me ? "you" : iso(cr.rejected_by.name)) : "an approver";
    return {
      ...base,
      kind: "returned",
      phase: "needs_you",
      tone: "declined",
      word: "Declined",
      cause: `Declined by ${by}${cr.rejection_reason ? `: “${iso(cr.rejection_reason)}”` : ""}`,
      quote: cr.rejection_reason,
      since: cr.decided_at ? { at: cr.decided_at, field: "decided_at" } : null,
      action: { label: "Propose again", opens: "goal" },
      who: null,
    };
  }

  // Done: decided, withdrawn, out of date, or launched.
  const at = cr.launch_decided_at ?? cr.decided_at ?? cr.updated_at;
  const field = cr.launch_decided_at ? "launch_decided_at" : cr.decided_at ? "decided_at" : "updated_at";
  const tone: StatusKind = cr.launch === "launched" ? "launched" : cr.state === "rejected" ? "declined" : cr.state === "approved" ? "approved" : "draft";
  return { ...base, kind: cr.launch === "launched" ? "launch" : "decide", phase: "done", tone, word: crStatus(cr).label, cause: cr.state === "superseded" ? `${asker}. ${outOfDateLine(cr, me)}` : asker, since: { at, field }, action: null, who: null };
}

/** One team ask as a row (ASKS read). Waiting on you: open and you lead the team, or accepted and your team finishes it
 *  (AskView.waiting_on_me, lib/v2/asks.ts:220). */
function askNeed(a: AskLite, me: string): Need {
  const base = { key: `ask:${a.id}`, kind: "team_ask" as const, goal: a.goal, quote: a.text, evidence: none(), review: null, word: "" };
  const cause = `${iso(a.from_label ?? (a.requester.id === me ? "You" : a.requester.name))} asked ${iso(a.team.name)}`;
  if (a.state === "done" || a.state === "declined" || a.state === "withdrawn")
    return { ...base, phase: "done", tone: a.state === "done" ? "approved" : a.state === "declined" ? "declined" : "draft", word: a.state === "done" ? "Ask done" : a.state === "declined" ? "Ask declined" : "Ask withdrawn", cause, since: { at: a.decided_at ?? a.updated_at, field: a.decided_at ? "decided_at" : "updated_at" }, action: null, who: null };
  const since = { at: a.state === "accepted" && a.decided_at ? a.decided_at : a.created_at, field: a.state === "accepted" && a.decided_at ? "decided_at" : "created_at" };
  if (a.waiting_on_me)
    return { ...base, phase: "needs_you", tone: "pending", cause, since, action: a.state === "open" ? { label: "Accept or decline", opens: "asks" } : { label: "Mark done", opens: "asks" }, who: null };
  return { ...base, phase: "waiting_on_others", tone: "pending", cause, since, action: null, who: a.state === "open" ? `Waiting on a lead of ${iso(a.team.name)}` : `Accepted; waiting on ${iso(a.team.name)} to finish it` };
}

/** One alignment as a row (AL read; alignmentWaits would give the same people). */
function alignmentNeed(a: Alignment, me: string): Need | null {
  const target = a.target_goal?.visible && a.target_goal.id && a.target_goal.title ? { id: a.target_goal.id, title: a.target_goal.title } : null;
  const base = { key: `al:${a.id}`, kind: "alignment" as const, goal: target, quote: a.note, evidence: none(), review: null, word: "" };
  // What tells two alignments on one goal apart leads, so a one-line row never truncates it away: the source goal, or
  // for sessions the choice and each session's key end (A1-cross-9, as the Alignments tab names them).
  const src = a.source_goal ? (a.source_goal.visible && a.source_goal.title ? iso(a.source_goal.title) : "a goal you can't see") : null;
  const asker = a.requester.id === me ? "You ask" : `${iso(a.requester.name)} asks`;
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

/** A connected app Align has not sent every launched version to (HOME unsent, newest launch first): one row however many,
 *  because one thing settles them all, the app reading the goals again. For an app this person can see that Align has served some goal read.
 *  An app with no goal read at all is a notice, not a row (neverRead). Nothing is said about what the app or its agent is
 *  doing. */
function appNeed(unsent: HomeUnsent[], me: string): Need {
  const [u] = unsent;
  const mine = u.connected_by.id === me;
  // A newer version saved directly (no proposal) may have been sent; this read can't tell, so the row names the goal's
  // current version rather than reading as "behind".
  const now = u.current_version > u.version ? ` The goal is now at v${u.current_version}.` : "";
  const more = unsent.length - 2;
  const versions = `${unsent.slice(0, 2).map((x) => `v${x.version} of “${iso(x.goal.title)}”`).join(more > 0 ? ", " : " and ")}${more > 0 ? ` and ${more} more` : ""}`;
  return {
    key: `app:${u.app.id}`,
    kind: "app_behind",
    phase: mine ? "needs_you" : "waiting_on_others",
    goal: unsent.length === 1 ? u.goal : null,
    cause: unsent.length === 1 ? `Align has not sent v${u.version} to the app ${iso(u.app.name)}.${now}` : `Align has not sent ${unsent.length} launched versions to the app ${iso(u.app.name)}`,
    quote: null,
    since: { at: unsent.at(-1)!.launched_at, field: "launch_decided_at" },
    evidence: { ...none(), not_observed: 1 },
    action: mine ? { label: "See apps", opens: "apps" } : null,
    who: [unsent.length > 1 && versions, !mine && `Connected by ${iso(u.connected_by.name)}`].filter(Boolean).join(" · ") || null,
    review: null,
    tone: "draft",
    word: "",
  };
}

const share = (v: number | null) => (v === null ? "no target" : `${v}%`);

/** What a target change asks for, and its goal when it is about one. */
function targetWords(t: Pick<HomeTargetChange, "goals" | "hidden_goals">) {
  const one = t.goals.length === 1 && !t.hidden_goals ? t.goals[0] : null;
  const what = one
    ? `Target of agent time: ${share(one.from)} → ${share(one.to)}`
    : `Targets of agent time: ${[...t.goals.map((g) => `${iso(g.title)} ${share(g.from)} → ${share(g.to)}`), ...(t.hidden_goals ? [t.hidden_goals === 1 ? "1 goal you can't see" : `${t.hidden_goals} goals you can't see`] : [])].join(", ")}`;
  return { one, what };
}
const targetHref = (ws: string, id: string) => `/app/w/${ws}/alignments#target-change-${id}`;

/** Your target change that went out of date before it reached agents: back on your Home until you open it, as your
 *  proposals come back (closedReturns). */
function outdatedTargetNeed(t: HomeOutdatedTargets, ws: string, me: string): Need {
  const { one, what } = targetWords(t);
  const why = `${targetsOutOfDateLine(t.out_of_date, me)} Your target change never reached agents.`;
  return {
    key: `targets:${t.id}`,
    kind: "returned",
    phase: "needs_you",
    goal: one ? { id: one.id, title: one.title } : null,
    cause: one ? why : what,
    quote: null,
    since: { at: t.updated_at, field: "updated_at" },
    evidence: none(),
    action: { label: "See the target change", opens: "target changes" },
    who: one ? null : why,
    review: null,
    tone: "draft",
    word: "Target change out of date",
    returned: t.id,
    href: targetHref(ws, t.id),
  };
}

/** New targets for agent time that wait on someone (HOME target_changes): decided and launched on Alignments, where the
 *  row opens them. */
function targetNeed(t: HomeTargetChange, ws: string, me: string): Need {
  const mine = t.requester.id === me;
  const by = `${mine ? "Your" : `${iso(t.requester.name)}'s`} target change`;
  const { one, what } = targetWords(t);
  const needs = t.waiting_on.some((p) => p.id === me);
  const kind = t.next === "launch" ? "launch" : t.next === "accept_counter" ? "returned" : "decide";
  return {
    key: `targets:${t.id}`,
    kind,
    phase: needs ? "needs_you" : "waiting_on_others",
    goal: one ? { id: one.id, title: one.title } : null,
    cause: one ? `${what} · ${by}` : what,
    quote: t.reason,
    since: { at: t.updated_at, field: "updated_at" },
    evidence: none(),
    action: needs ? { label: kind === "launch" ? "Launch" : kind === "returned" ? "See the change" : "Review", opens: "target changes" } : null,
    who: [one ? "" : by, needs ? "" : `Waiting on ${names(t.waiting_on, me)}`].filter(Boolean).join(" · ") || null,
    review: null,
    tone: kind === "returned" ? "countered" : kind === "decide" ? "pending" : t.launch === "not_yet" ? "held" : "approved",
    word: kind === "returned" ? (mine ? "Your target change came back" : "Target change suggested") : kind === "decide" ? "Target change" : t.launch === "not_yet" ? "Target change, launch put off" : "Target change, not yet launched",
    href: targetHref(ws, t.id),
  };
}

/** Apps Align has recorded no goal read from (HOME apps): notices, launches or not. */
function neverRead(apps: AppLite[]): Notice[] {
  return apps.filter((a) => !a.last_read_at).map((a) => ({ kind: "app_never_read", app: { id: a.id, name: a.name }, connected_by: a.connected_by, action: { label: "See apps", opens: "apps" } }));
}

const TYPE_WORDS: Record<DeclinedAgentRequest["type"], string> = { replan: "to plan again", checkpoint: "for a checkpoint", switch_goal: "to switch goal" };

/** Your request to agents that a session declined (HOME agent_requests). The decline is the session's own answer, so it
 *  is Agent reported, never "the agent is blocked". One row per request; it goes once you cancel the request. */
function declinedNeed(r: DeclinedAgentRequest): Need {
  const first = r.sessions[0]!;
  const latest = r.sessions.reduce((a, b) => (b.declined_at > a.declined_at ? b : a));
  const who = `${formatCodingApp(first.harness)}${first.repo_alias ? ` in ${first.repo_alias}` : ""}${r.sessions.length > 1 ? ` and ${r.sessions.length - 1} more` : ""}`;
  return {
    key: `req:${r.id}`,
    kind: "agent_declined",
    phase: "needs_you",
    goal: r.goal,
    cause: `${who} declined your request ${TYPE_WORDS[r.type]}`,
    quote: null,
    since: { at: latest.declined_at, field: "sessions[].declined_at" },
    evidence: { ...none(), agent_reported: r.sessions.length },
    action: { label: "Open the requests", opens: "goal requests" },
    who: null,
    review: null,
    tone: "draft",
    word: "",
  };
}

/** Which of this person's closed proposals come back to their Home: per active goal, the newest of theirs (by
 *  created_at, then id), when it was declined, or put out of date by someone else, and they haven't opened it since.
 *  "Opened" is a seen-marker kept in this browser's local storage only (needs-list.tsx); across devices it needs a
 *  server field, which is on Sean's list. With the goals read failed (activeGoals null) every goal counts as active, so
 *  nothing is hidden for a read failure. */
export function closedReturns(crs: ChangeRequest[], me: string, seen: Set<string>, activeGoals: Set<string> | null): Set<string> {
  const newest = new Map<string, ChangeRequest>();
  for (const c of crs) {
    if (c.requester.id !== me) continue;
    const p = newest.get(c.goal.id);
    if (!p || c.created_at > p.created_at || (c.created_at === p.created_at && c.id > p.id)) newest.set(c.goal.id, c);
  }
  const theirs = (c: ChangeRequest) => c.state === "rejected" || (c.state === "superseded" && c.out_of_date?.by.id !== me);
  return new Set([...newest.values()].filter((c) => theirs(c) && !seen.has(c.id) && (!activeGoals || activeGoals.has(c.goal.id))).map((c) => c.id));
}

/** A row's label: its own once done, else its kind's word. */
const withWord = (n: Need): Need => ({ ...n, word: n.word || KIND_WORDS[n.kind] });

/** One proposal as the row Home would show for it, for the action the Proposals page offers on it, so both offer the same
 *  one. Null when Home shows no row (an approved change that can't launch is shown). */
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
    cause: `${iso(outcome.measure_text)} · Expected: ${iso(outcome.expected)}`,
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

const TEAMMATE_ASKS: Record<HomeTeammateRequest["action"], string> = { message: "sent you a message", review: "asks you for a code review", change: "asks you for an edit" };

/** A teammate's request that waits for this person's answer (HOME teammate_requests), given on Teammate requests. */
const teammateNeed = (r: HomeTeammateRequest, ws: string): Need => ({
  key: `teammate:${r.id}`,
  kind: "teammate_request",
  phase: "needs_you",
  goal: null,
  cause: `${r.from.name} ${TEAMMATE_ASKS[r.action]}`,
  quote: r.summary || null,
  since: { at: r.created_at, field: "created_at" },
  evidence: none(),
  action: { label: "Answer", opens: "teammate requests" },
  who: r.summary ? `“${r.summary}”` : null,
  review: null,
  tone: "pending",
  word: "",
  href: `/app/inbox?workspace_id=${ws}`,
});

/** Every row this person's reads support, ranked, in its phase. A read that failed (null) contributes no rows; the
 *  renderer says that kind is unknown rather than showing nothing. */
/** A source Align couldn't read, as a noun phrase that reads after "the" ("Align couldn't read the asks and the
 *  deliveries to apps"). */
export type Unknown = "proposals" | "target changes" | "asks" | "alignments" | "workspace summary" | "requests to agents" | "deliveries to apps" | "outcomes due" | "budget requests" | "teammate requests" | "team budgets";

export function buildNeeds(input: NeedsInput): { rows: Need[]; unknown: Unknown[]; notices: Notice[]; order: RankOrder; orderFallback: boolean } {
  const { me } = input;
  const rows: Need[] = [];
  const unknown: Unknown[] = [];
  const returning = input.crs && input.declinedSeen ? closedReturns(input.crs, me, input.declinedSeen, input.activeGoals ?? null) : undefined;
  if (input.crs) for (const cr of input.crs) {
    const n = crNeed(cr, me, returning);
    if (n) rows.push(n);
  }
  else unknown.push("proposals");
  if (input.target_changes) rows.push(...input.target_changes.map((t) => targetNeed(t, input.ws, me)));
  else if (input.target_changes === null) unknown.push("target changes");
  const { declinedSeen } = input;
  if (declinedSeen) rows.push(...(input.outdated_targets ?? []).filter((t) => !declinedSeen.has(t.id)).map((t) => outdatedTargetNeed(t, input.ws, me)));
  if (input.asks) for (const a of input.asks) rows.push(askNeed(a, me));
  else unknown.push("asks");
  if (input.alignments) for (const a of input.alignments) {
    const n = alignmentNeed(a, me);
    if (n) rows.push(n);
  }
  else unknown.push("alignments");
  if (input.declined_by_agents) rows.push(...input.declined_by_agents.map(declinedNeed));
  else if (input.declined_by_agents === null) unknown.push("requests to agents");
  const byApp = new Map<string, HomeUnsent[]>();
  for (const u of input.unsent ?? []) byApp.set(u.app.id, [...(byApp.get(u.app.id) ?? []), u]);
  rows.push(...[...byApp.values()].map((us) => appNeed(us, me)));
  if (input.unsent === null) unknown.push("deliveries to apps");
  if (!input.apps) unknown.push("workspace summary");
  if (input.outcomes) rows.push(...input.outcomes.map(outcomeNeed));
  else if (input.outcomes === null) unknown.push("outcomes due");
  if (input.teammates) rows.push(...input.teammates.map((r) => teammateNeed(r, input.ws)));
  else if (input.teammates === null) unknown.push("teammate requests");
  if (input.budgets === null) unknown.push("budget requests");
  for (const r of input.budgets ?? []) {
    const mine = r.requester.id === me, needs = r.waiting_on_me || mine && r.state === "declined" && r.can.second_look;
    rows.push({ key: `budget:${r.id}`, kind: "budget_request", sample: isSample(r.id), phase: needs ? "needs_you" : r.state === "waiting" ? "waiting_on_others" : "done", goal: r.goal,
      cause: `${iso(r.team.name)}: ${mine ? "you" : iso(r.requester.name)} asked for more team budget`, quote: r.reason,
      since: { at: r.updated_at, field: "updated_at" }, evidence: none(), action: needs ? { label: r.state === "declined" ? "Ask for a second look" : "Review budget request", opens: "budget" } : null,
      who: `${r.state_note} ${r.filing_note}`, review: null, tone: r.state === "declined" ? "declined" : r.state === "granted" ? "approved" : "pending", word: r.state === "waiting" ? "Budget request" : r.state === "granted" ? "Budget granted" : r.state === "declined" ? "Budget declined" : r.state === "withdrawn" ? "Budget withdrawn" : "Budget expired",
      href: `/app/w/${input.ws}/spend?team=${encodeURIComponent(r.team.id)}&month=${r.month}&request=${encodeURIComponent(r.id)}` });
  }
  if (input.missingBudgets === null) unknown.push("team budgets");
  for (const missing of input.missingBudgets ?? []) {
    const { team, month, previous } = missing;
    rows.push({ key: `no_budget:${team.id}:${month}`, kind: "no_budget", phase: "needs_you", goal: null, cause: noBudgetWords(team.name, month, previous), quote: null,
      since: { at: `${month}-01T00:00:00.000Z`, field: "month" }, evidence: none(), action: { label: "Set the budget", opens: "budget" },
      who: `Each month has its own budget.${previous.allowance_usd_micros === null ? "" : ` ${monthName(previous.month)}'s allowance is not copied: set it on Spend.`}`,
      review: null, tone: "pending", word: "", missing, href: `/app/w/${input.ws}/spend?team=${encodeURIComponent(team.id)}&month=${month}` });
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
