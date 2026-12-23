import { listGrants } from "../oauth/grants";
import { config } from "../config";
import { listAlignments } from "./alignments";
import { listAsks } from "./asks";
import { changeRequestGroups } from "./changes";
import { all } from "./db";
import { dueExpectations } from "./expectations";
import { goalListReviewDue } from "./goal-list-review";
import { goalRow, visibleGoals } from "./goals";
import { alignmentWaits, appEvidence, changeWaits, launchWaits, type EvidenceClass, type HomeNext, type HomePerson } from "./home-core.mts";
import type { PolicyPrincipal } from "./policy";
import { openReallocations, outdatedReallocations, type ReallocationView } from "./reallocations";
import { declinedAgentRequests } from "./requests";
import { waitingHandoffs } from "./relay/handoffs";
import { memberName } from "./workspaces";
import { homeBudgetRequests, homeBudgetCrossings, homeMissingBudgets } from "./budgets";

// The workspace Home (PORT2-001, from v1's "Know what needs you", main #41/#42): one read of what needs this person
// and what waits on others, the active goals, and the connected AI apps with when each last read the goals. Built
// only from what the server already holds; it records nothing. The rules that need no database (evidence classes,
// what an open item waits on, whether an approved change waits on a launch) are in lib/v2/home-core.mts.
// Each section is read on its own: a section whose read fails is null, which the page shows as "unknown", never as
// zero. Change requests and alignments "waiting on others" are the open ones that involve the reader: they asked, or
// the goal is theirs, their team's, or (for a workspace owner) a company goal, or they are in its approval set.
// "Declined" (main #53, M2): the reader's own latest request on an active goal, when an approver declined it, so the
// requester sees the decision and its reason ("<requester> sees your reason", the decide card) without opening the goal;
// it stays until they send a newer request on that goal or the goal closes. It waits on nobody and is never counted.
// Target changes, the reader's requests to agents that were declined, and launched versions an app was not sent are read
// here over every goal, in one query each, so Home's list needs no read per goal and no limit on how many it checks.

export interface HomeChange {
  id: string;
  goal: { id: string; title: string; version: number };
  state: string;
  requester: HomePerson;
  reason: string;
  next: HomeNext;
  /** Who it waits on; empty when nobody can approve it yet. */
  waiting_on: HomePerson[];
  updated_at: string;
}

/** The reader's latest request on an active goal, declined (main #53): who declined it, why and when. */
export interface HomeDeclined {
  id: string;
  goal: { id: string; title: string; version: number };
  reason: string;
  rejected_by: HomePerson | null;
  rejection_reason: string | null;
  decided_at: string | null;
}

/** A target change (lib/v2/reallocations.ts) that waits on someone and involves the reader. */
export interface HomeTargetChange {
  id: string;
  state: string;
  launch: string | null;
  requester: HomePerson;
  /** The goals in it the reader can read, with the target now and the one proposed; `hidden_goals` counts the others. */
  goals: { id: string; title: string; from: number | null; to: number | null }[];
  hidden_goals: number;
  reason: string | null;
  next: HomeNext;
  waiting_on: HomePerson[];
  updated_at: string;
}

/** The reader's own target change that someone else's change put out of date (outdatedReallocations). */
export type HomeOutdatedTargets = Pick<HomeTargetChange, "id" | "goals" | "hidden_goals" | "updated_at"> & { out_of_date: ReallocationView["out_of_date"] };

/** A launched version an app was not sent: the newest one of a goal, for an app that has read some goal. */
export interface HomeUnsent {
  app: { id: string; name: string };
  connected_by: HomePerson;
  goal: { id: string; title: string };
  version: number;
  current_version: number;
  launched_at: string;
}

export interface HomeAsk {
  id: string;
  state: string;
  team: { id: string; name: string };
  goal: { id: string; title: string } | null;
  text: string;
  from_label: string | null;
  requester: HomePerson;
  next: HomeNext;
}

export interface HomeAlignment {
  id: string;
  state: string;
  requester: HomePerson;
  target_goal: { id: string | null; title: string | null; visible: boolean } | null;
  /** What it asks for and from what, so two requests of one person on one goal differ on the Home (A1-cross-9): the
   *  choice, the requester's goal that contributes (if any) and its sessions as the Alignments tab names them. */
  choice: "contribution" | "work_toward";
  source_goal: { id: string | null; title: string | null; visible: boolean } | null;
  sessions: { label: string; started_at: string | null; key_end: string }[];
  next: HomeNext;
  waiting_on: HomePerson[];
  updated_at: string;
}

export interface HomeGoal {
  id: string;
  title: string;
  version: number;
  level: "company" | "team";
  team: { id: string; name: string } | null;
  owner: HomePerson;
  /** The reader owns it, it is their team's, or it is a company goal and they are a workspace owner. */
  mine: boolean;
}

export interface HomeApp {
  id: string;
  name: string;
  connected_by: HomePerson;
  approved_at: string;
  /** The last MCP request whose token verified: the app connected. Never a read on its own. */
  last_used_at: string | null;
  /** The last tool call that returned goal content (lib/mcp/register.ts): the only read Align observes. */
  last_read_at: string | null;
  evidence_class: EvidenceClass;
}

/** A request from a teammate that waits for the reader's answer, under Teammate requests. */
export interface HomeTeammateRequest {
  id: string;
  from: HomePerson;
  action: "message" | "review" | "change";
  /** The sender's own words for it. */
  summary: string;
  created_at: string;
}

/** One section, or null when reading it failed (logged like a route's server error). */
function section<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    if (config().hosted) console.error("Home section error:", (e as Error)?.name ?? "unknown");
    else console.error(e);
    return null;
  }
}

const byName = (list: HomePerson[]) => [...new Map(list.map((p) => [p.id, p])).values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

export function workspaceHome(pp: PolicyPrincipal) {
  const me = pp.userId;
  const goals = section(() => visibleGoals(pp));
  const goalById = new Map((goals ?? []).map((g) => [g.id, g]));
  const ours = (goalId: string | null | undefined) => {
    const g = goalId ? goalById.get(goalId) : undefined;
    return !!g && (g.owner_id === me || (!!g.pod_id && pp.pods.has(g.pod_id)) || (pp.wsRole === "owner" && g.level === "company"));
  };
  const teamName = (podId: string | null) => (podId ? (all<{ name: string }>("SELECT name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, podId)[0]?.name ?? "") : "");

  const change_requests = section(() => {
    const g = changeRequestGroups(pp);
    const views = [...g.waiting_on_me, ...g.mine, ...g.others];
    const onMe: HomeChange[] = [];
    const onOthers: HomeChange[] = [];
    for (const v of views) {
      const item = (next: HomeNext, waiting_on: HomePerson[]): HomeChange => ({
        id: v.id,
        goal: v.goal,
        state: v.state,
        requester: v.requester,
        reason: v.reason,
        next,
        waiting_on,
        updated_at: v.updated_at,
      });
      // Waiting on others: never on the reader, who is in the set only when the server would refuse them (a dependency
      // they can't see, C4-1).
      const notMe = (ps: HomePerson[]) => ps.filter((p) => p.id !== me);
      const launch = launchWaits(v);
      // An approved change that would close a dependency loop can't launch as it stands, so it waits on nobody (C5-1);
      // its card says why.
      if (launch && v.dependency_loop) continue;
      if (launch) {
        // LAUNCH-001: an approved change agents don't have yet (see lib/v2/home-core.mts).
        if (launch.can_launch) onMe.push(item("launch", [{ id: me, name: memberName(me) }]));
        else if (v.requester.id === me || ours(v.goal.id)) onOthers.push(item("launch", notMe(byName(launch.launchers))));
        continue;
      }
      const w = changeWaits(v);
      if (!w) continue;
      const mineToAct = v.waiting_on_me || (w.next === "rebase" && v.can.rebase);
      if (mineToAct) onMe.push(item(w.next, w.waiting_on));
      else if (v.requester.id === me || ours(v.goal.id) || v.approvers.some((a) => a.id === me)) onOthers.push(item(w.next, w.next === "decide" || w.next === "resolve_loop" ? notMe(w.waiting_on) : w.waiting_on));
    }
    // Declined: per goal, the reader's newest request (requests are created in order; an id breaks a same-time tie).
    const latest = new Map<string, (typeof views)[number]>();
    for (const v of views) {
      if (v.requester.id !== me) continue;
      const p = latest.get(v.goal.id);
      if (!p || v.created_at > p.created_at || (v.created_at === p.created_at && v.id > p.id)) latest.set(v.goal.id, v);
    }
    const declined = [...latest.values()]
      .filter((v) => v.state === "rejected" && goalRow(pp.wsId, v.goal.id)?.status === "active")
      .map((v): HomeDeclined => ({ id: v.id, goal: v.goal, reason: v.reason, rejected_by: v.rejected_by, rejection_reason: v.rejection_reason, decided_at: v.decided_at }))
      .sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? "") || a.id.localeCompare(b.id));
    return { waiting_on_me: onMe, waiting_on_others: onOthers, declined };
  });

  const asks = section(() => ({
    waiting_on_me: listAsks(pp, { states: ["open", "accepted"] })
      .filter((a) => a.waiting_on_me)
      .map(
        (a): HomeAsk => ({ id: a.id, state: a.state, team: a.team, goal: a.goal, text: a.text, from_label: a.from_label, requester: a.requester, next: a.state === "open" ? "accept" : "done" }),
      ),
  }));

  const alignments = section(() => {
    const l = listAlignments(pp);
    const onMe: HomeAlignment[] = [];
    const onOthers: HomeAlignment[] = [];
    for (const a of [...l.waiting_on_me, ...l.mine, ...l.others]) {
      const w = alignmentWaits(a);
      if (!w) continue;
      const item: HomeAlignment = {
        id: a.id,
        state: a.state,
        requester: a.requester,
        target_goal: a.target_goal,
        choice: a.choice,
        source_goal: a.source_goal,
        sessions: a.sessions.map((x) => ({ label: x!.label, started_at: x!.started_at, key_end: x!.key_end })),
        next: w.next,
        waiting_on: w.waiting_on,
        updated_at: a.updated_at,
      };
      (a.waiting_on_me ? onMe : onOthers).push(item);
    }
    return { waiting_on_me: onMe, waiting_on_others: onOthers };
  });

  const target_changes = section(() => {
    const onMe: HomeTargetChange[] = [];
    const onOthers: HomeTargetChange[] = [];
    /** The goals the reader can read, with the target now and the one proposed, and how many others there are. */
    const goalsIn = (v: ReallocationView) => {
      const read = v.targets.filter((t) => t.goal);
      return { goals: read.map((t) => ({ ...t.goal!, from: t.current_share, to: t.target_share })), hidden_goals: v.targets.length - read.length };
    };
    for (const { view: v, launchers } of openReallocations(pp)) {
      const next: HomeNext = v.state === "countered" ? "accept_counter" : v.state === "approved" ? "launch" : "decide";
      const mineToAct = v.can.approve || v.can.accept_counter || v.can.launch;
      const deciders = next === "accept_counter" ? [v.requester] : next === "launch" ? launchers : v.targets.filter((t) => !t.approved).flatMap((t) => t.approvers);
      if (!mineToAct && v.requester.id !== me && !v.targets.some((t) => t.goal && ours(t.goal.id))) continue;
      (mineToAct ? onMe : onOthers).push({
        id: v.id,
        state: v.state,
        launch: v.launch,
        requester: v.requester,
        ...goalsIn(v),
        reason: v.history[0]?.note ?? null,
        next,
        waiting_on: mineToAct ? [{ id: me, name: memberName(me) }] : byName(deciders.filter((p) => p.id !== me)),
        updated_at: v.updated_at,
      });
    }
    const outdated = outdatedReallocations(pp).map((v): HomeOutdatedTargets => ({ id: v.id, ...goalsIn(v), out_of_date: v.out_of_date, updated_at: v.updated_at }));
    return { waiting_on_me: onMe, waiting_on_others: onOthers, out_of_date: outdated };
  });

  const agent_requests = section(() => ({ declined: declinedAgentRequests(pp) }));

  const active_goals =
    goals &&
    section(() =>
      goals
        .filter((g) => g.status === "active")
        .map(
          (g): HomeGoal => ({
            id: g.id,
            title: g.title,
            version: g.version,
            level: g.level === "company" ? "company" : "team",
            team: g.pod_id ? { id: g.pod_id, name: teamName(g.pod_id) } : null,
            owner: { id: g.owner_id, name: memberName(g.owner_id) },
            mine: ours(g.id),
          }),
        )
        .sort((a, b) => Number(b.mine) - Number(a.mine)),
    );

  const apps = section(() => ({
    /** A workspace owner sees every connected app; anyone else, their own (as on the Apps tab). */
    everyone: pp.wsRole === "owner",
    items: listGrants(pp).map(
      (g): HomeApp => ({
        id: g.id,
        name: g.name,
        connected_by: g.user,
        approved_at: g.approved_at,
        last_used_at: g.last_used_at,
        last_read_at: g.last_read_at,
        evidence_class: appEvidence(g.last_read_at),
      }),
    ),
  }));

  const unsent = section((): HomeUnsent[] => {
    const read = listGrants(pp).filter((a) => a.last_read_at);
    if (!read.length) return [];
    const sent = new Set(all<{ k: string }>("SELECT grant_id || ' ' || goal_id || ' ' || version AS k FROM v2_oauth_goal_sends WHERE ws_id = ?", pp.wsId).map((r) => r.k));
    return all<{ goal_id: string; version: number; launch_at: string }>(
      `SELECT goal_id, MAX(version) AS version, launch_at FROM v2_change_requests WHERE ws_id = ? AND launch = 'launched' GROUP BY goal_id ORDER BY launch_at DESC, goal_id`,
      pp.wsId,
    ).flatMap((r) => {
      const g = goalById.get(r.goal_id);
      if (!g) return [];
      return read
        .filter((a) => !sent.has(`${a.id} ${r.goal_id} ${r.version}`))
        .map((a) => ({ app: { id: a.id, name: a.name }, connected_by: a.user, goal: { id: g.id, title: g.title }, version: r.version, current_version: g.version, launched_at: r.launch_at }));
    });
  });

  const outcomes = section(() => ({ waiting_on_me: dueExpectations(pp) }));
  const goal_list_review_due = active_goals === null ? null : active_goals.length > 0 && section(() => goalListReviewDue(pp));
  const budget_requests = section(() => homeBudgetRequests(pp));
  const teammate_requests = section(() =>
    waitingHandoffs(me, pp.wsId).map((h): HomeTeammateRequest => ({ id: h.id, from: { id: h.sender_id, name: memberName(h.sender_id) }, action: h.action, summary: h.summary, created_at: new Date(h.created_at).toISOString() })),
  );
  return { me, change_requests, asks, alignments, target_changes, agent_requests, unsent, budget_requests, budget_crossings: section(() => homeBudgetCrossings(pp)), missing_budgets: section(() => homeMissingBudgets(pp)), goals: active_goals, apps, outcomes, goal_list_review_due, teammate_requests };
}

export type WorkspaceHome = ReturnType<typeof workspaceHome>;
