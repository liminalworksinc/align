"use client";
import { useState, type ReactNode } from "react";
import { epochOriginLabel } from "@/lib/v2/epoch-origin.mts";
import { splitUsd } from "@/lib/v2/money.mts";
import { count, plural } from "@/lib/v2/plural.mts";
import type { OriginSpend } from "@/lib/v2/spend";
import { mergeSessionLists, resolveSessionHonesty, unmeteredSessionsNote, type SessionCapabilityInput } from "@/lib/paste-lines";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { keepPlace } from "../../../_ui/action-status";
import { useAddress } from "../../../_ui/address";
import { EmptyState, Panel, Segmented } from "../../../_ui/ds";
import { Btn, Loading, Select, Shell, num, usd, useApi, ReadErr } from "../../../_ui/kit";
import { OutcomePeriods } from "../../../_ui/outcome-periods";
import type { Me } from "../../../_ui/server";
import type { WsDetail } from "../../../_ui/types";
import { AllocationCard } from "./allocation";
import { BudgetFact, BudgetRequestRecord, TeamBudgets, useBudget } from "./budgets";
import { SpendExport } from "./export";

// Spend: what the shared sessions cost, where agent time went against each goal's target, and the team's budget, all in
// the first screen; then the table behind the total, and what can be changed behind buttons. It opens on the last 30
// days: one read of all time holds the server for everybody once a team has months of usage (lib/v2/spend.ts).

type SpendSession = SessionCapabilityInput & { session_key: string };

type Nums = { requests: number; input: number; output: number; cache_read: number; cache_write_5m: number; cache_write_1h: number; cache_write_unsplit: number; est_list_usd_micros: number; unpriced_requests: number };
type Sums = Nums & { by_basis: Record<string, Nums> };
interface Spend {
  note: string;
  total: Sums;
  unallocated: Sums;
  unpriced_requests: number;
  rows: (Sums & { key: string; kind: string; label: string; session_key?: string; by_origin?: OriginSpend[] })[];
}

const BASIS_LABEL: Record<string, string> = {
  api_usd: "API billing",
  subscription_included: "Included in a subscription",
  workspace_credits: "Workspace credits",
  estimated_list_usd: "Estimated at list price",
  unknown: "Unknown basis",
};

const BY = { goal: "Goal", team: "Team", session: "Session" } as const;
type By = keyof typeof BY;

const DAYS = 30;
const DAY = 86_400_000;
/** Midnight UTC, so that today and the 29 days before it are the last 30 days. */
const firstDay = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - (DAYS - 1) * DAY).toISOString();
};
const dayLabel = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const cacheWrite = (s: Nums) => s.cache_write_5m + s.cache_write_1h + s.cache_write_unsplit;
const withoutCacheReads = (s: Nums) => s.input + s.output + cacheWrite(s);
const cost = (s: Nums) => (s.requests > 0 && s.unpriced_requests === s.requests ? "Unknown" : usd(s.est_list_usd_micros));

// The table is a list of cards where its own box is narrower than 42rem; a number never breaks, so a very long one makes
// the table (never the page) scroll sideways. The cost comes first, so that it is what stays in view.
const NUMBER = "whitespace-nowrap py-2 pl-4 text-right tabular-nums";
const CARD = {
  table: "@max-2xl:block",
  head: "@max-2xl:sr-only",
  body: "@max-2xl:block",
  row: "@max-2xl:block @max-2xl:py-2",
  cell: "@max-2xl:flex @max-2xl:justify-between @max-2xl:gap-3 @max-2xl:py-0.5 @max-2xl:pl-0 @max-2xl:before:text-[13px] @max-2xl:before:font-normal @max-2xl:before:text-(--text-3) @max-2xl:before:content-[attr(data-label)]",
  whole: "@max-2xl:block @max-2xl:py-0.5",
};
const COLUMNS = [
  ["Cost at list price", (s: Nums) => s.est_list_usd_micros],
  ["Requests", (s: Nums) => s.requests],
  ["Input", (s: Nums) => s.input],
  ["Output", (s: Nums) => s.output],
  ["Cache read", (s: Nums) => s.cache_read],
  ["Cache write", cacheWrite],
] as const;

function Row({ label, s, strong, origins, unmetered }: { label: string; s: Sums; strong?: boolean; origins?: OriginSpend[]; unmetered?: string | null }) {
  const bases = Object.entries(s.by_basis).filter(([, v]) => v.requests > 0);
  const originCosts = origins ? splitUsd(s.est_list_usd_micros, origins.map((part) => part.est_list_usd_micros)) : [];
  return (
    <tr className={`border-t border-(--line) align-top ${CARD.row} ${strong ? "font-semibold text-(--text-1)" : ""}`}>
      <td className={`min-w-40 py-2 ${CARD.whole}`}>
        <span className="[overflow-wrap:anywhere]">{label}</span>
        {bases.length > 0 && (
          <div className="text-[13px] font-normal text-(--text-3)">
            {bases.map(([b, v]) => `${BASIS_LABEL[b] ?? b}: ${count(v.requests, "request", undefined, num)}`).join(", ")}
          </div>
        )}
        {origins && (
          <details className="text-[14px] font-normal">
            <summary className="w-fit cursor-pointer py-1.5 text-(--accent-text) max-sm:min-h-11 max-sm:py-3">By sharing source</summary>
            <dl className="space-y-2 pb-2">
              {origins.map((part, index) => (
                <div key={part.rolled_up ? "rolled_up" : part.origin ?? "unknown"}>
                  <dt className="font-medium">{epochOriginLabel(part.origin)}{part.rolled_up && " (rolled up)"}</dt>
                  <dd className="text-(--text-2)">
                    {count(part.requests, "request", undefined, num)} · {part.unpriced_requests === part.requests ? "Unknown" : originCosts[index]}
                    {part.unpriced_requests > 0 && part.unpriced_requests < part.requests && ` (${count(part.unpriced_requests, "unpriced request", undefined, num)})`}
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </td>
      <td data-label={COLUMNS[0][0]} className={`${NUMBER} ${CARD.cell}`}>
        <span>
          {unmetered ?? cost(s)}
          {!unmetered && s.unpriced_requests > 0 && <span className="block text-[13px] font-normal text-(--st-retry)">{num(s.unpriced_requests)} unpriced</span>}
        </span>
      </td>
      {COLUMNS.slice(1).map(([name, of]) => (
        <td key={name} data-label={name} className={`${NUMBER} ${CARD.cell}`}>
          {num(of(s))}
        </td>
      ))}
    </tr>
  );
}

/** One of the three facts the page opens with. */
export function Fact({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="min-w-0 bg-(--bg-panel) px-4 py-3">
      <dt className="text-[13px] text-(--text-2)">{label}</dt>
      <dd>
        <span className="text-[22px] font-semibold tabular-nums text-(--text-1) [overflow-wrap:anywhere]">{value}</span>
        {children && <div className="text-[13px] text-(--text-2)">{children}</div>}
      </dd>
    </div>
  );
}

export default function SpendPage({ me, ws }: { me: Me; ws: string }) {
  const [params, setAddress] = useAddress();
  const chosen = params.get("by");
  const by: By = chosen === "team" || chosen === "session" ? chosen : "goal";
  const allTime = params.get("period") === "all";
  const [from] = useState(firstDay);
  const period = allTime ? "All time" : `Last ${DAYS} days, since ${dayLabel(from)}`;
  const d = useApi<Spend>(`/api/v2/workspaces/${ws}/spend?by=${by}${allTime ? "" : `&from=${from}`}`);
  const detail = useApi<WsDetail>(`/api/v2/workspaces/${ws}`);
  const budget = useBudget(ws, detail);
  const request = params.get("request");
  const sessions = useApi<{ mine: SpendSession[]; all: SpendSession[] | null }>(`/api/v2/workspaces/${ws}/sessions`);
  const mergedSessions = sessions.data ? mergeSessionLists(sessions.data.mine, sessions.data.all) : [];
  const unmeteredNote = unmeteredSessionsNote(mergedSessions);
  const unmetered = new Map(mergedSessions.map((s) => [s.session_key, resolveSessionHonesty(s).meteringLabel]));
  const total = d.data?.total;
  const reading = d.error ? "Unknown" : "…";
  const setPeriod = (v: "30" | "all") => setAddress({ period: v === "all" ? "all" : null });
  return (
    <Shell me={me} ws={ws} tab="Spend">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className={PAGE_H1}>Spend</h1>
          <p className="max-w-prose text-[15px] text-(--text-2)">What the sessions your team shares cost at list price. An estimate, not a bill.</p>
        </div>
        <Segmented
          label="Period"
          hideLabel
          options={[
            { value: "30", label: `Last ${DAYS} days` },
            { value: "all", label: "All time" },
          ]}
          value={allTime ? "all" : "30"}
          onChange={setPeriod}
        />
      </div>
      {request && <BudgetRequestRecord key={request} ws={ws} id={request} onChanged={budget.reload} />}
      <dl data-spend-facts className="mb-4 grid gap-px overflow-hidden rounded-(--radius-m) border border-(--line) bg-(--line) sm:grid-cols-3">
        <Fact label="Cost at list price" value={total ? cost(total) : reading}>
          {period}.{" "}
          {!!total?.unpriced_requests && (
            <span className="text-(--st-retry)">
              {count(total.unpriced_requests, "request", undefined, num)} used a model with no list price, so {plural(total.unpriced_requests, "it is", "they are")} not in the estimate.
            </span>
          )}
        </Fact>
        <Fact label="Tokens (without cache reads)" value={total ? num(withoutCacheReads(total)) : reading}>
          {total && `${count(total.requests, "request", undefined, num)}, and ${num(total.cache_read)} tokens read from cache.`}
        </Fact>
        <BudgetFact b={budget} />
      </dl>
      <AllocationCard ws={ws} detail={detail.data} />
      <Panel
        className="mb-4"
        title={`Cost by ${BY[by].toLowerCase()}`}
        actions={
          <Select aria-label="Group by" value={by} onChange={(e) => setAddress({ by: e.target.value === "goal" ? null : e.target.value })}>
            <option value="goal">By goal</option>
            <option value="team">By team</option>
            <option value="session">By my sessions</option>
          </Select>
        }
      >
        {d.loading && <Loading />}
        <ReadErr read={d} />
        {d.data && !d.data.total.requests && (
          <EmptyState
            title={allTime ? "No spend yet" : `No spend in the last ${DAYS} days`}
            body="Cost shows here once somebody works in a session they share with this workspace."
            action={
              !allTime && (
                <Btn
                  kind="secondary"
                  onClick={() => {
                    keepPlace();
                    setPeriod("all");
                  }}
                >
                  See all time
                </Btn>
              )
            }
          />
        )}
        {d.data && d.data.total.requests > 0 && (
          <>
            <div className="@container">
              {/* The box takes the keyboard, so that a table wider than it can be scrolled without a mouse. */}
              <div className="overflow-x-auto" role="region" aria-label={`Cost by ${BY[by].toLowerCase()}, ${period}`} tabIndex={0}>
                <table className={`w-full text-[15px] ${CARD.table}`}>
                  <thead className={CARD.head}>
                    <tr className="border-b border-(--line-strong) text-left font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3) [overflow-wrap:normal]">
                      <th className="py-2 align-bottom font-normal">{BY[by]}</th>
                      {COLUMNS.map(([name]) => (
                        <th key={name} className="py-2 pl-4 text-right align-bottom font-normal">
                          {name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className={CARD.body}>
                    {d.data.rows.map((r) => (
                      <Row key={r.key} label={r.label} s={r} origins={r.by_origin} unmetered={r.session_key ? unmetered.get(r.session_key) : null} />
                    ))}
                    <Row label="Work with no goal" s={d.data.unallocated} />
                    <Row label="Total" s={d.data.total} strong />
                  </tbody>
                </table>
              </div>
            </div>
            <p className="mt-3 max-w-prose text-[13px] text-(--text-3)">
              Tokens count under the goal each session counted toward when the work happened. {d.data.note} Goals you can&apos;t see are one row with no names. Align offers no per-person spend view. Team totals can reveal one person&apos;s
              spend when the team has fewer than three members.
            </p>
            {unmeteredNote && (
              <p className="mt-2 text-[13px] text-(--text-3)" data-unmetered-spend-note>
                {unmeteredNote}
              </p>
            )}
          </>
        )}
        <SpendExport ws={ws} />
      </Panel>
      {by === "goal" && <OutcomePeriods ws={ws} me={me.id} />}
      <TeamBudgets ws={ws} b={budget} />
    </Shell>
  );
}
