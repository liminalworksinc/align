import { randomBytes } from "node:crypto";
import { audit, run } from "./db";
import { newId, rand32 } from "./ids";
import { insertAlignment } from "./alignments";
import { insertChangeRequest } from "./changes";
import { goalRow, insertGoal, type Measure } from "./goals";
import { newLimitId, type Limit } from "./goal-limits";
import type { PodRole, PolicyPrincipal } from "./policy";
import type { WebPrincipal } from "./http";
import { hasCapabilityColumns } from "./sessions";
import { createWorkspace } from "./workspaces";
import {
  NORTHSTAR_COMPANY_GOAL,
  NORTHSTAR_PRODUCT_GOAL,
  NORTHSTAR_PROPOSED_MEASURE,
  NORTHSTAR_SECURITY_GOAL,
  SAMPLE_BUDGET_REASON,
  SAMPLE_LIMIT_SOURCE,
  SAMPLE_LIMIT_TEXT,
  SAMPLE_NAME,
  SAMPLE_REASON,
} from "./sample-data";

export { SAMPLE_LIMIT_TEXT, SAMPLE_NAME, SAMPLE_REASON };

// The Northstar sample: an ordinary workspace, owned by the person who asks for it, filled in the transaction that
// creates it so every flow can be tried at once. The caller leads both teams and owns every goal, so they can act on
// every part. It counts toward the same limits as any new workspace and, hosted, passes the same creation gate (a
// creation code included), and can be renamed or deleted like one.
//   teams Product and Security (caller lead of both)
//   company goal "Expand to regulated customers"
//   "Ship self-serve onboarding" (Product) and "Pass the security review" (Security), visible to the workspace, each
//   contributing to the company goal through an approved contribution; onboarding depends on the security review;
//   the security goal carries one limit (must not), as if it came out of a kickoff meeting
//   one pending change request on the security goal. The caller owns that goal, and an owner can't propose a change
//   to their own goal through the API, so it is seeded directly; its reason says why it is there.
//   two agents, one on each team's goal, with a few days of usage and no machine behind them: their folder names and
//   their ids say they are samples, and Align offers no Stop for one
//   a budget for Product this month and one budget request, which waits: nobody decides on their own request

const measure = (text: string, target: string | null): Measure => ({ id: newId("m"), text, target });
const NO_ANCHORS = { repos: [], branch_patterns: [], issues: [] };

const sampleLimit = (date: string): Limit => ({ id: newLimitId(), type: "must_not", text: SAMPLE_LIMIT_TEXT, source: { kind: "meeting", title: SAMPLE_LIMIT_SOURCE, date } });

const MINUTE = 60_000;
/** Requests of a sample agent, spread over the days before. */
const REQUESTS = 12;
/** List prices per token, in micro US dollars: input, output, cache read, cache write. */
const PRICES = { "claude-sonnet-4-5": [3, 15, 0.3, 3.75], "gpt-5.1": [1.25, 10, 0.125, 1.25] } as const;

/** One sample agent on `goal`: a session its person seems to have shared, with usage up to 20 minutes ago, so it never
 *  reads as working now. The usage stays in this month where the month is old enough, so Spend has something to show. */
function sampleAgent(pp: PolicyPrincipal, at: string, app: "claude-code" | "codex", folder: string, model: keyof typeof PRICES, goal: string) {
  const last = Date.parse(at) - 20 * MINUTE;
  const month = Date.parse(`${at.slice(0, 7)}-01T00:00:00.000Z`);
  const span = last - month > 2 * 60 * MINUTE ? Math.min(3 * 24 * 60 * MINUTE, last - month - MINUTE) : 3 * 24 * 60 * MINUTE;
  const iso = (ms: number) => new Date(ms).toISOString();
  const start = iso(last - span);
  const key = `sample_${randomBytes(27).toString("base64url")}`;
  run(
    `INSERT INTO v2_sessions (ws_id, session_key, user_id, harness, repo_key, repo_alias, started_at, state, created_at, updated_at${hasCapabilityColumns() ? ", enforcement_tier" : ""})
     VALUES (?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?${hasCapabilityColumns() ? ", 'mcp_read_only'" : ""})`,
    pp.wsId, key, pp.userId, app, randomBytes(32).toString("base64url"), `${folder} (sample)`, start, start, iso(last),
  );
  const epoch = `sample_${rand32(15)}`;
  run("INSERT INTO v2_epochs (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, cause, authority, created_at) VALUES (?, ?, ?, ?, 1, ?, 'user', 'own', ?)", pp.wsId, key, epoch, goal, start, start);
  const [input, output, read, write] = PRICES[model];
  for (let i = 0; i < REQUESTS; i++) {
    const n = [9_000 + 700 * i, 2_600 + 350 * (i % 5), 210_000 + 45_000 * i, 18_000 + 4_000 * (i % 4)] as const;
    const ts = iso(last - Math.round((span * (REQUESTS - 1 - i)) / REQUESTS));
    run(
      `INSERT INTO v2_usage (ws_id, session_key, request_key, epoch_id, ts, model, query_source, input, output, cache_read, cache_write_5m, cache_write_1h, cache_write_unsplit, basis, est_list_usd_micros, price_table_version, source, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'main', ?, ?, ?, ?, 0, 0, 'estimated_list_usd', ?, 'sample', ?, ?)`,
      pp.wsId, key, randomBytes(18).toString("base64url"), epoch, ts, model, ...n, Math.round(n[0] * input + n[1] * output + n[2] * read + n[3] * write), app === "codex" ? "rollout" : "transcript", ts,
    );
  }
}

/** Product's budget this month, a little above what its sample agent used, and a request for more. */
function sampleBudget(pp: PolicyPrincipal, at: string, team: string, goal: string) {
  const month = at.slice(0, 7);
  const [budget, more] = [10_000_000, 15_000_000];
  run("INSERT INTO v2_team_budgets (ws_id, pod_id, month, amount_usd_micros, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)", pp.wsId, team, month, budget, pp.userId, at);
  const set = newId("bh");
  run("INSERT INTO v2_team_budget_history (id, ws_id, pod_id, month, action, amount_usd_micros, actor_id, at) VALUES (?, ?, ?, ?, 'set', ?, ?, ?)", set, pp.wsId, team, month, budget, pp.userId, at);
  audit(pp.wsId, pp.userId, "team_budget.set", set, at);
  const id = `br_sample_${newId("br").slice(3)}`;
  run(
    "INSERT INTO v2_budget_requests (id, ws_id, pod_id, month, requester_id, filed_from, state, amount_usd_micros, reason, goal_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'browser', 'waiting', ?, ?, ?, ?, ?)",
    id, pp.wsId, team, month, pp.userId, more, SAMPLE_BUDGET_REASON, goal, at, at,
  );
  audit(pp.wsId, pp.userId, "budget_request.requested", id, at);
}

/** The sample for the signed-in caller: an ordinary creation, so hosted it passes the same gate (`code` included). */
export async function createSampleWorkspace(req: Request, p: WebPrincipal, code: string | null) {
  const userId = p.user.id;
  return createWorkspace(req, p, SAMPLE_NAME, code, (wsId, at) => {
    // Goals a millisecond apart, so the feed (oldest first) lists the company goal first, and what is done with them after.
    const tick = (n: number) => new Date(Date.parse(at) + n).toISOString();
    const pods = new Map<string, PodRole>();
    const pp: PolicyPrincipal = { userId, wsId, wsRole: "owner", pods };
    const team = (name: string) => {
      const id = newId("pod");
      run("INSERT INTO v2_pods (id, ws_id, name, created_at) VALUES (?, ?, ?, ?)", id, wsId, name, at);
      audit(wsId, userId, "team.created", id, at);
      run("INSERT INTO v2_pod_members (ws_id, pod_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', ?)", wsId, id, userId, at);
      audit(wsId, userId, "team.member_set", id, at);
      pods.set(id, "lead");
      return id;
    };
    const product = team(NORTHSTAR_PRODUCT_GOAL.team);
    const security = team(NORTHSTAR_SECURITY_GOAL.team);
    const company = insertGoal(
      pp,
      {
        title: NORTHSTAR_COMPANY_GOAL.title,
        level: "company",
        podId: null,
        visibility: "workspace",
        measures: NORTHSTAR_COMPANY_GOAL.measures.map((m) => measure(m.text, m.target)),
        anchors: NO_ANCHORS,
        dependsOn: [],
      },
      tick(0),
    );
    const review = insertGoal(
      pp,
      {
        title: NORTHSTAR_SECURITY_GOAL.title,
        level: "team",
        podId: security,
        visibility: "workspace",
        measures: NORTHSTAR_SECURITY_GOAL.measures.map((m) => measure(m.text, m.target)),
        anchors: NO_ANCHORS,
        dependsOn: [],
        limits: [sampleLimit(at.slice(0, 10))],
      },
      tick(2),
    );
    const onboarding = insertGoal(
      pp,
      {
        title: NORTHSTAR_PRODUCT_GOAL.title,
        level: "team",
        podId: product,
        visibility: "workspace",
        measures: NORTHSTAR_PRODUCT_GOAL.measures.map((m) => measure(m.text, m.target)),
        anchors: NO_ANCHORS,
        dependsOn: [review],
      },
      tick(1),
    );
    const target = goalRow(wsId, company)!;
    for (const source of [onboarding, review]) insertAlignment(pp, target, goalRow(wsId, source)!, "contribution", [], null, tick(3));
    const reviewGoal = goalRow(wsId, review)!;
    const measures = [...(JSON.parse(reviewGoal.measures_json) as Measure[]), measure(NORTHSTAR_PROPOSED_MEASURE.text, NORTHSTAR_PROPOSED_MEASURE.target)];
    insertChangeRequest(pp, reviewGoal, { measures }, SAMPLE_REASON, tick(4));
    sampleAgent(pp, at, "claude-code", "onboarding", "claude-sonnet-4-5", onboarding);
    sampleAgent(pp, at, "codex", "security-review", "gpt-5.1", review);
    sampleBudget(pp, tick(4), product, onboarding);
  });
}
