import { observeTeamCrossingsInTx } from "./budgets";
import { audit, run, tx } from "./db";
import { conflict, notFound } from "./errors";
import { goalObj, goalRow, serializeGoal, type Goal } from "./goals";
import { nowIso } from "./ids";
import type { PolicyPrincipal } from "./policy";
import { memberPrincipal, need, openTeam } from "./workspaces";

// A goal made without a team is its owner's alone: nobody else's sessions can work toward it. Its owner gives it one of
// the teams they are in, once. From then on the team's members can work toward it without asking, its leads approve
// changes with the owner, and what its work cost, also before, is the team's spend. What agents are asked to do stays
// the same, so it is no new version. Taking the team away again would move spend and approvals after the fact, so
// that is not offered.

/** POST .../goals/:goal/team { team_id } (the goal's owner, in the browser). */
export async function giveGoalTeam(pp: PolicyPrincipal, goalId: string, teamId: string): Promise<Goal> {
  await tx(() => {
    const g = goalRow(pp.wsId, goalId);
    if (!g) throw notFound();
    const actor = memberPrincipal(pp.wsId, pp.userId);
    need(actor, "goal.edit", goalObj(g));
    if (g.level === "company") throw conflict("company_goal", "A company goal has no team.");
    if (g.pod_id) throw conflict("has_team", "This goal has a team already.");
    openTeam(pp.wsId, teamId);
    need(actor, "goal.create", { kind: "goal_draft", podId: teamId });
    const at = nowIso();
    run("UPDATE v2_goals SET pod_id = ?, updated_at = ? WHERE ws_id = ? AND id = ?", teamId, at, pp.wsId, goalId);
    audit(pp.wsId, pp.userId, "goal.team_given", goalId, at);
    observeTeamCrossingsInTx(pp.wsId, [teamId]);
  });
  return serializeGoal(pp, goalRow(pp.wsId, goalId)!);
}
