"use client";
import Link from "next/link";
import { useEffect, useRef } from "react";
import type { BudgetBurn, MissingBudget } from "@/lib/v2/budgets";
import { monthName, plainUsd, usedWords } from "@/lib/v2/budget-words.mts";
import { NeedAction } from "../ds";
import { api, Err, useAction, useApi } from "../kit";
import { budgetReadTime, type SinceBudgetCrossing } from "./since";

// Home's budget lines for team leads and workspace owners (specs/align/budgets.md): a plain line while a team is at or
// over 80% of its month's budget, also on a first visit, and the answer to a new month without a budget.

/** Teams whose amounts Home reads; the rest are one link to Spend. */
const LINES = 5;
/** Adding up a team's month is the slow part, so Home reads the amounts again only when something about the team's
 *  thresholds changed, or when they are as old as a running session may use. The line says when they were read. */
const READ_AGAIN_MS = 5 * 60_000;

export function BudgetLines({ ws, crossings, token }: { ws: string; crossings: SinceBudgetCrossing[] | null; token: number }) {
  const teams = new Map<string, SinceBudgetCrossing[]>();
  for (const c of crossings ?? []) teams.set(c.team.id, [...(teams.get(c.team.id) ?? []), c]);
  if (!teams.size) return null;
  const rest = teams.size - LINES;
  return (
    <ul aria-label="Team budgets" data-budget-lines className="flex flex-col divide-y divide-(--line) rounded-(--radius-m) border border-(--line) bg-(--bg-panel) px-4 text-[14px] text-(--text-1) [overflow-wrap:anywhere] empty:hidden">
      {[...teams.values()].slice(0, LINES).map((reached) => <BudgetLine key={`${reached[0]!.team.id}:${reached[0]!.month}`} ws={ws} reached={reached} token={token} />)}
      {rest > 0 && (
        <li className="py-1.5">
          <Link href={`/app/w/${ws}/spend`} className="inline-flex min-h-[44px] items-center text-(--accent-text) underline underline-offset-2">
            {rest === 1 ? "1 more team is" : `${rest} more teams are`} at or over 80% of the budget
          </Link>
        </li>
      )}
    </ul>
  );
}

function BudgetLine({ ws, reached, token }: { ws: string; reached: SinceBudgetCrossing[]; token: number }) {
  const { team, month } = reached[0]!;
  const d = useApi<BudgetBurn>(`/api/v2/workspaces/${ws}/teams/${team.id}/budget?month=${month}`);
  const { reload } = d;
  const seen = JSON.stringify(reached);
  const last = useRef<{ at: number; seen: string } | null>(null);
  useEffect(() => {
    const now = Date.now(), before = last.current;
    if (before && before.seen === seen && now - before.at < READ_AGAIN_MS) return;
    last.current = { at: now, seen };
    if (before) reload();
  }, [seen, token, reload]);
  const b = d.error ? null : d.data;
  // The amounts were read after the list above: a budget raised in between ends the line here first.
  if (b && !b.reached_thresholds.length) return null;
  return (
    <li className="flex flex-wrap items-center gap-x-4 py-1.5" data-budget-line={team.id}>
      <span className="min-w-[14rem] flex-1 py-1.5">
        {b
          ? `${usedWords(team.name, month, b.estimated_spend_usd_micros!, b.spend_bound, b.effective_budget_usd_micros!)} Read on ${budgetReadTime(b.as_of)}.`
          : `${team.name} reached ${Math.max(...reached.map((c) => c.threshold))}% of its team budget for ${monthName(month, "numeric")}, estimated at list price. ${d.error ? "Align couldn't read the amounts just now." : "Reading the amounts…"}`}
      </span>
      <Link href={`/app/w/${ws}/spend?team=${encodeURIComponent(team.id)}&month=${month}`} className="inline-flex min-h-[44px] items-center text-(--accent-text) underline underline-offset-2">
        Open the team budget
      </Link>
    </li>
  );
}

/** The two answers to "Platform has no budget for January": last month's amount, or none. Each is this person's own
 *  recorded decision, and only the month's first (`if_undecided`), so a row left open never undoes a colleague's. */
export function MonthBudget({ ws, missing, onDecided }: { ws: string; missing: MissingBudget; onDecided: (said: string) => void }) {
  const act = useAction();
  const { team, month, previous } = missing;
  const name = monthName(month), amount = plainUsd(previous.amount_usd_micros);
  const decide = (set: boolean) => void act.run(async () => {
    await api(`/api/v2/workspaces/${ws}/teams/${team.id}/budget?month=${month}&if_undecided=1`, set ? { method: "PUT", body: { amount_usd: previous.amount_usd_micros / 1_000_000 } } : { method: "DELETE" });
    onDecided(set ? `You set ${team.name}'s budget for ${name} to ${amount}.` : `You chose no budget for ${team.name} in ${name}.`);
  });
  return (
    <div data-month-budget={team.id}>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <NeedAction disabled={act.busy} onClick={() => decide(true)} name={`Set ${amount} for ${name} for ${team.name}`}>{`Set ${amount} for ${name}`}</NeedAction>
        <NeedAction quiet disabled={act.busy} onClick={() => decide(false)} name={`No budget in ${name} for ${team.name}`}>{`No budget in ${name}`}</NeedAction>
      </div>
      <Err>{act.error}</Err>
    </div>
  );
}
