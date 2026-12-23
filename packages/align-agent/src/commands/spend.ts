// Spend, allocation, steering, and team budget commands.
import { parseArgs } from "node:util";
import { computeUnsharedDigest } from "../allocation.ts";
import { api, HttpError, signedIn, SignedOut } from "../api.ts";
import { budgetFailure, budgetFolder, budgetMonthLabel, budgetReadLabel, budgetTeam, cacheTerminalBudget, noBudgetWords, requestAmount } from "../budgets.ts";
import type { Ctx } from "../context.ts";
import { loadFeed, loadMe, refreshFeed, refreshMe, resolveGoal, resolveWorkspace } from "../goals.ts";
import { getShare } from "../hot.ts";
import { clean } from "../shared/envelope.ts";
import { matchRule, readRules } from "../shared/rules.ts";
import { listSteering, weekKey } from "../shared/steering.ts";
import {
  fmtTokens,
  needLogin,
  NO_WORKSPACES,
  out,
  pad,
  prepare,
  resolveSession,
  shortTime,
  unknownWorkspace,
  UsageError,
} from "./common.ts";

function allocationTargets(ctx: Ctx, ref: string | undefined): { id: string; name: string }[] {
  const me = loadMe(ctx.home);
  if (!me) throw new UsageError("no cached workspaces; run `align login`");
  if (!ref && !me.workspaces.length) return [];
  const list = ref ? [resolveWorkspace(ctx.home, ref)].filter((w): w is { id: string; name: string } => !!w) : me.workspaces.map((w) => ({ id: w.id, name: w.name }));
  if (!list.length) throw unknownWorkspace(ctx, ref!);
  return list;
}

/** A gap as the web's Spend tab words it (app/app/w/[ws]/spend/allocation.tsx): whole points, rounded toward zero, so a
 *  9.6-point gap reads "9 points over", agreeing with steering's "at least 10 points" (which compares the exact gap). */
export function gapWords(gap: number | null, target: number | null = null): string {
  if (gap === null) return target === null ? "no target" : "no shared time";
  if (Math.abs(gap) < 1) return "on target";
  const n = Math.floor(Math.abs(gap));
  return `${n} ${n === 1 ? "point" : "points"} ${gap > 0 ? "over" : "under"}`;
}

export async function cmdAllocation(ctx: Ctx, argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { workspace: { type: "string" }, week: { type: "string" }, refresh: { type: "boolean" }, json: { type: "boolean" } } });
  const targets = allocationTargets(ctx, values.workspace);
  if (!targets.length) return out(NO_WORKSPACES);
  prepare(ctx);
  const digest = computeUnsharedDigest(ctx, Date.now(), true);
  if (values.week) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.week) || Number.isNaN(Date.parse(`${values.week}T00:00:00Z`))) throw new UsageError("--week must be a date, YYYY-MM-DD");
    await needLogin(ctx);
    const from = new Date(`${weekKey(Date.parse(`${values.week}T00:00:00Z`))}T00:00:00.000Z`);
    const to = new Date(from.getTime() + 7 * 86_400_000);
    const all = [];
    for (const w of targets) {
      const r = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(w.id)}/allocation?from=${from.toISOString()}&to=${to.toISOString()}&weeks=1`);
      if (r.status !== 200) throw new Error(r.json?.message ?? `allocation failed (${r.status})`);
      all.push({ workspace: w.name, ...r.json });
    }
    if (values.json) return out(JSON.stringify(all, null, 2));
    for (const a of all as {
      workspace: string;
      window: { total_fresh_tokens?: number; rows: { kind: string; goal: { title: string } | null; share: number; target_share: number | null; gap: number | null }[] };
      steering: { steering: string; total: number };
    }[]) {
      out(`${a.workspace}, week of ${from.toISOString().slice(0, 10)} (steering ${a.steering.steering}, ${a.steering.total} lines shown)`);
      const none = a.window.total_fresh_tokens === 0;
      if (none) out("  No shared agent time that week.");
      out(`  ${pad("SHARE", 7)} ${pad("TARGET", 6)} ${pad("GAP", 16)} GOAL`);
      for (const r of a.window.rows) {
        const label = r.kind === "goal" ? r.goal!.title : r.kind === "private" ? "Goals you can't see" : "No goal";
        out(`  ${pad(`${r.share}%`, 7)} ${pad(r.target_share === null ? "-" : `${r.target_share}%`, 6)} ${pad(gapWords(none ? null : r.gap, r.target_share), 16)} ${label}`);
      }
    }
    return;
  }
  if (values.refresh) {
    await needLogin(ctx);
    for (const w of targets) await refreshFeed(ctx, w.id);
  }
  const feeds = targets.map((w) => ({ workspace: w.name, feed: loadFeed(ctx.home, w.id) }));
  if (values.json) return out(JSON.stringify({ workspaces: feeds.map((f) => ({ workspace: f.workspace, steering: f.feed?.steering ?? "off", fetched_at: f.feed?.fetched_at ?? null, goals: (f.feed?.goals ?? []).map((g) => ({ id: g.id, title: g.title, ...(g.allocation ?? {}) })) })), unshared: digest }, null, 2));
  for (const f of feeds) {
    out(`${f.workspace}, last 7 days${f.feed ? ` (cached ${shortTime(f.feed.fetched_at)}, steering ${f.feed.steering ?? "off"})` : " (not fetched yet; use --refresh)"}`);
    const goals = [...(f.feed?.goals ?? [])].filter((g) => g.status === "active").sort((a, b) => (b.allocation?.share_7d ?? 0) - (a.allocation?.share_7d ?? 0));
    if (goals.some((g) => g.allocation && g.allocation.target_share !== null && g.allocation.gap_7d === null)) out("  No shared agent time in the last 7 days yet.");
    out(`  ${pad("SHARE", 7)} ${pad("TARGET", 6)} ${pad("GAP", 16)} GOAL`);
    for (const g of goals) {
      const a = g.allocation;
      const target = a?.target_share ?? null;
      out(`  ${pad(a ? `${a.share_7d}%` : "-", 7)} ${pad(target === null ? "-" : `${target}%`, 6)} ${pad(gapWords(a ? a.gap_7d : null, target), 16)} ${g.title}`);
    }
  }
  if (digest && digest.total_tokens) {
    out(`This machine: ${digest.share}% of agent time in the last 7 days was in sessions not shared toward a goal.`);
    for (const t of digest.top.slice(0, 3)) out(`  ${pad(fmtTokens(t.tokens), 8)} ${t.dir}`);
    out("This part stays on this machine. Shares above are of shared agent time in each workspace.");
  }
}

export async function cmdSteering(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "status") throw new UsageError("usage: align steering status [--workspace <name|id>]");
  const { values } = parseArgs({ args: rest, options: { workspace: { type: "string" } } });
  const queued = listSteering(ctx.home).length;
  const targets = allocationTargets(ctx, values.workspace);
  if (!targets.length) out(NO_WORKSPACES);
  for (const w of targets) {
    const feed = loadFeed(ctx.home, w.id);
    let shown = "";
    if (signedIn(ctx.home)) {
      const from = `${weekKey(Date.now())}T00:00:00.000Z`;
      const r = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(w.id)}/allocation?from=${from}&weeks=1`).catch(() => null);
      if (r?.status === 200) shown = `, ${r.json.steering.total} ${r.json.steering.total === 1 ? "line" : "lines"} shown this week`;
    }
    out(`${w.name}: steering ${feed?.steering ?? "off"}${shown}`);
  }
  out(`${queued} ${queued === 1 ? "line" : "lines"} waiting to be reported by the next sync.`);
}

export async function cmdBudget(ctx: Ctx, argv: string[], request: boolean): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { team: { type: "string" }, workspace: { type: "string" },
    ...(request ? { amount: { type: "string" as const }, reason: { type: "string" as const }, goal: { type: "string" as const }, session: { type: "string" as const, multiple: true } } : {}) } });
  const requestedAmount = request ? requestAmount(values.amount as string | undefined) : null;
  if (request && (!(values.reason as string | undefined)?.trim() || String(values.reason).trim().length > 1000)) throw new UsageError("--reason is required, at most 1000 characters.");
  const explainReadFailure = (e: unknown): never => { throw new Error(budgetFailure(e instanceof SignedOut ? 401 : e instanceof HttpError ? e.status : 500, e instanceof HttpError ? e.code ?? undefined : undefined)); };
  await refreshMe(ctx).catch(explainReadFailure);
  const rule = matchRule(readRules(ctx.home), process.cwd()) ?? (values.workspace && (values.team || values.goal) ? null : budgetFolder(ctx, process.cwd()));
  const ws = resolveWorkspace(ctx.home, values.workspace || rule?.workspace_id);
  if (!ws) throw new UsageError("No single workspace applies. Pass --workspace <name|id>.");
  await refreshFeed(ctx, ws.id).catch(explainReadFailure);
  const goalRef = values.goal as string | undefined ?? (rule?.workspace_id === ws.id ? rule.goal_id : null);
  const goal = goalRef ? resolveGoal(loadFeed(ctx.home, ws.id), goalRef) : null;
  const detail = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(ws.id)}/spend/teams`);
  if (detail.status !== 200) throw new Error("The teams could not be read. Try again.");
  const teams = detail.json.teams as { id: string; name: string }[];
  out(teams.length ? `Teams you can choose: ${teams.map((t) => clean(t.name, 80)).join(", ")}. Use --team with a team name.` : "No team budgets are available to you.");
  const team = budgetTeam(goal, values.team, teams);
  if (request) {
    const sessionKeys = ((values.session as string[] | undefined) ?? []).map((ref) => {
      const local = resolveSession(ctx, ref), s = getShare(ctx, local.local_id);
      if (!s || s.workspace_id !== ws.id || s.state !== "shared") throw new UsageError("Every attached session must be shared in this workspace.");
      return s.session_key;
    });
    const r = await api(ctx, "POST", `/api/v2/workspaces/${encodeURIComponent(ws.id)}/teams/${encodeURIComponent(team)}/budget-requests`, {
      body: { amount_usd: requestedAmount, reason: values.reason, goal_id: goal?.id ?? null, session_keys: sessionKeys },
    });
    if (r.status !== 201) throw new Error(budgetFailure(r.status, r.json?.error));
    out(`Budget request recorded for ${clean(r.json.team.name, 80)}. All amounts are estimates at list price.`);
    out("This terminal request waits for a person to decide in Align. The request grants no authority.");
    if (r.json.decision_unavailable_reason) out("Nobody else is eligible to decide this request. A different team lead or workspace owner is needed.");
    return;
  }
  const r = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(ws.id)}/teams/${encodeURIComponent(team)}/budget`);
  if (r.status !== 200) throw new Error(budgetFailure(r.status, r.json?.error));
  const b = r.json;
  const money = (v: number | null, bound?: string) => v === null ? "unknown" : `${bound === "lower" ? "at least " : bound === "upper" ? "at most " : ""}$${(v / 1_000_000).toFixed(2)}`;
  out(`${clean(b.team.name, 80)}, ${budgetMonthLabel(b.month)} UTC. All amounts are estimates at list price. Read on ${budgetReadLabel(b.as_of)}.`);
  out(b.budget ? `Base budget: ${money(b.budget.amount_usd_micros)}. Budget including grants: ${money(b.effective_budget_usd_micros)}.` : noBudgetWords(clean(b.team.name, 80), b.month, b.previous_budget));
  out(`Spend: ${money(b.estimated_spend_usd_micros, b.spend_bound)}. Remaining: ${b.budget ? money(b.remaining_usd_micros, b.remaining_bound) : "no team budget"}. Month-end forecast: ${b.budget ? money(b.forecast_usd_micros, b.forecast_bound) : "no team budget"}.`);
  out(`Remaining monthly allowance: ${b.allowance_remaining_usd_micros === null ? "no allowance" : money(b.allowance_remaining_usd_micros)}. Unpriced requests: ${b.unpriced_requests ?? "unknown"}.`);
  out(b.no_goal?.attribution_unknown ? "Some earlier usage could not be attributed. The displayed bounds show only known spend." : b.unpriced_requests ? "Some requests have no price. Spend and forecast are at least the priced estimates, and remaining is at most its estimate." : "All requests in this total have prices.");
  out("Goal-bound spend counts toward the goal team's budget. Spend in no goal counts toward the home team's budget recorded when its spending period began. Work continues.");
  await cacheTerminalBudget(ctx, ws.id, team, b, process.cwd());
}
