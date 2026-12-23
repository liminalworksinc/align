import { buildNeeds, inPhase, type NeedsInput } from "@/app/app/_ui/home/needs";
import { listAlignments } from "@/lib/v2/alignments";
import { listAsks } from "@/lib/v2/asks";
import { listChangeRequests } from "@/lib/v2/changes";
import { visibleGoals } from "@/lib/v2/goals";
import { workspaceHome } from "@/lib/v2/home";
import { idParam, route, webAuth } from "@/lib/v2/http";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (cookie, members and viewers): the numbers in the menu, on every page of the workspace.
//  - needs_you: how many rows Home's list has for this person, counted by the list's own rules from the reads it is built
//    from (app/app/_ui/home/needs-list.tsx). A read that list gains belongs here too: `scripts/test-agents-pages.mjs`
//    compares the two numbers;
//  - returned: their declined proposals counted in it, until they have opened them, which only their browser knows;
//  - partial: a read failed, so there may be more;
//  - no_goals: there is no goal this person can see, so there is nothing to propose a change to;
//  - teammate_requests: requests from a teammate that wait for their answer; null when they could not be read.
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  const home = workspaceHome(pp);
  const alignments = listAlignments(pp);
  // The browser reads the same objects as JSON; its types for them (app/app/_ui/types.ts) are written by hand.
  const input = {
    ws: pp.wsId,
    me: pp.userId,
    crs: listChangeRequests(pp),
    asks: listAsks(pp, { states: ["open", "accepted", "done", "declined"] }),
    alignments: [...alignments.waiting_on_me, ...alignments.mine, ...alignments.others],
    apps: home.apps?.items ?? null,
    outcomes: home.outcomes?.waiting_on_me ?? null,
    budgets: home.budget_requests && [...home.budget_requests.waiting_on_me, ...home.budget_requests.mine],
    missingBudgets: home.missing_budgets,
    target_changes: home.target_changes && [...home.target_changes.waiting_on_me, ...home.target_changes.waiting_on_others],
    declined_by_agents: home.agent_requests?.declined ?? null,
    unsent: home.unsent,
    teammates: home.teammate_requests,
    declinedSeen: new Set<string>(),
    activeGoals: home.goals && new Set(home.goals.map((g) => g.id)),
  } as unknown as NeedsInput;
  const { rows, unknown } = buildNeeds(input);
  const mine = inPhase(rows, "needs_you");
  return Response.json(
    { needs_you: mine.length, returned: mine.flatMap((n) => (n.kind === "returned" && n.cr ? [n.cr.id] : [])), partial: unknown.length > 0, no_goals: visibleGoals(pp).length === 0, teammate_requests: home.teammate_requests?.length ?? null },
    { headers: { "cache-control": "no-store" } },
  );
});
