"use client";
import { OutcomePeriods } from "../../../_ui/outcome-periods";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useState } from "react";
import { SpendExport } from "./export";
import { TeamBudgets } from "./budgets";
import { Err, Loading, Note, PHONE_TABLE, Select, Shell, num, usd, useApi } from "../../../_ui/kit";
import { Panel } from "../../../_ui/ds";
import type { Me } from "../../../_ui/server";
import type { WsDetail } from "../../../_ui/types";
import { AllocationCard } from "./allocation";
import { count } from "@/lib/v2/plural.mts";
import type { OriginSpend } from "@/lib/v2/spend";
import { epochOriginLabel } from "@/lib/v2/epoch-origin.mts";
import { splitUsd } from "@/lib/v2/money.mts";
import { mergeSessionLists, resolveSessionHonesty, unmeteredSessionsNote, type SessionCapabilityInput } from "@/lib/paste-lines";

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

const cacheWrite = (s: Nums) => s.cache_write_5m + s.cache_write_1h + s.cache_write_unsplit;

function Row({ label, s, strong, origins, unmetered }: { label: string; s: Sums; strong?: boolean; origins?: OriginSpend[]; unmetered?: boolean }) {
  const bases = Object.entries(s.by_basis).filter(([, v]) => v.requests > 0);
  const originCosts = origins ? splitUsd(s.est_list_usd_micros, origins.map((part) => part.est_list_usd_micros)) : [];
  return (
    <tr className={`border-t border-(--line) align-top ${PHONE_TABLE.row} ${strong ? "font-semibold text-(--text-1)" : ""}`}>
      <td className={`py-2 pr-3 ${PHONE_TABLE.whole}`}>
        <span className="[overflow-wrap:anywhere]">{label}</span>
        {bases.length > 0 && (
          <div className="text-[13px] font-normal text-(--text-3)">
            {bases.map(([b, v]) => `${BASIS_LABEL[b] ?? b}: ${count(v.requests, "request", undefined, num)}`).join(", ")}
          </div>
        )}
        {origins && (
          <details className="mt-1 text-[14px] font-normal">
            <summary className="min-h-11 cursor-pointer py-3 text-(--accent-text)">By sharing source</summary>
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
      <td data-label="Requests" className={`py-2 pr-3 text-right ${PHONE_TABLE.cell}`}>{num(s.requests)}</td>
      <td data-label="Input" className={`py-2 pr-3 text-right ${PHONE_TABLE.cell}`}>{num(s.input)}</td>
      <td data-label="Output" className={`py-2 pr-3 text-right ${PHONE_TABLE.cell}`}>{num(s.output)}</td>
      <td data-label="Cache read" className={`py-2 pr-3 text-right ${PHONE_TABLE.cell}`}>{num(s.cache_read)}</td>
      <td data-label="Cache write" className={`py-2 pr-3 text-right ${PHONE_TABLE.cell}`}>{num(cacheWrite(s))}</td>
      <td data-label="Estimated list cost" className={`py-2 text-right ${PHONE_TABLE.cell}`}>
        <span>
          {unmetered ? "Spend not metered locally" : s.requests > 0 && s.unpriced_requests === s.requests ? "Unknown" : usd(s.est_list_usd_micros)}
          {!unmetered && s.unpriced_requests > 0 && <span className="block text-[13px] font-normal text-(--st-retry)">{num(s.unpriced_requests)} unpriced</span>}
        </span>
      </td>
    </tr>
  );
}


export default function SpendPage({ me, ws }: { me: Me; ws: string }) {
  const [by, setBy] = useState<"goal" | "team" | "session">("goal");
  const d = useApi<Spend>(`/api/v2/workspaces/${ws}/spend?by=${by}`);
  const detail = useApi<WsDetail>(`/api/v2/workspaces/${ws}`);
  const sessions = useApi<{ mine: SpendSession[]; all: SpendSession[] | null }>(`/api/v2/workspaces/${ws}/sessions`);
  const mergedSessions = sessions.data ? mergeSessionLists(sessions.data.mine, sessions.data.all) : [];
  const unmeteredNote = unmeteredSessionsNote(mergedSessions);
  const unmeteredKeys = new Set(mergedSessions.filter((s) => resolveSessionHonesty(s).spendUnmeteredLocally).map((s) => s.session_key));
  return (
    <Shell me={me} ws={ws} tab="Spend">
      <h1 className={`${PAGE_H1} mb-2`}>Usage by goal</h1>
      <p className="mb-5 max-w-prose text-[15px] text-(--text-2)">Tokens from shared sessions, counted under the goal each session was bound to when the work happened.</p>
      <SpendExport ws={ws} />
      <TeamBudgets ws={ws} detail={detail.data} />
      <AllocationCard ws={ws} detail={detail.data} />
      <Panel className="mb-4"
        actions={
          <Select aria-label="Group by" value={by} onChange={(e) => setBy(e.target.value as "goal" | "team" | "session")}>
            <option value="goal">By goal</option>
            <option value="team">By team</option>
            <option value="session">By my sessions</option>
          </Select>
        }
        title="Estimate"
      >
        {d.loading && <Loading />}
        <Err>{d.error}</Err>
        {d.data && (
          <>
            <Note>{d.data.note} Goals you can&apos;t see are grouped without names. Align offers no per-person spend view. Team totals can reveal one person&apos;s spend when the team has fewer than three members.</Note>
            <div className="overflow-x-auto">
              <table className={`w-full text-[15px] ${PHONE_TABLE.table}`}>
                <thead className={PHONE_TABLE.head}>
                  <tr className="border-b border-(--line-strong) text-left font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">
                    <th className="py-2 pr-3 font-normal">{by === "goal" ? "Goal" : by === "team" ? "Team" : "Session"}</th>
                    <th className="py-2 pr-3 text-right font-normal">Requests</th>
                    <th className="py-2 pr-3 text-right font-normal">Input</th>
                    <th className="py-2 pr-3 text-right font-normal">Output</th>
                    <th className="py-2 pr-3 text-right font-normal">Cache read</th>
                    <th className="py-2 pr-3 text-right font-normal">Cache write</th>
                    <th className="py-2 text-right font-normal">Estimated list cost</th>
                  </tr>
                </thead>
                <tbody className={PHONE_TABLE.body}>
                  {d.data.rows.map((r) => (
                    <Row
                      key={r.key}
                      label={r.label}
                      s={r}
                      origins={r.by_origin}
                      unmetered={by === "session" && r.kind === "session" && unmeteredKeys.has(r.session_key ?? r.key.replace(/^session:/, ""))}
                    />
                  ))}
                  <Row label="Not bound to a goal" s={d.data.unallocated} />
                  <Row label="Total" s={d.data.total} strong />
                </tbody>
              </table>
            </div>
            {d.data.unpriced_requests > 0 && <p className="mt-2 text-[14px] text-(--st-retry)">{num(d.data.unpriced_requests)} {d.data.unpriced_requests === 1 ? "request" : "requests"} used a model with no list price, so {d.data.unpriced_requests === 1 ? "it is" : "they are"} not in the estimate.</p>}
            {unmeteredNote && (
              <p className="mt-2 text-[13px] text-(--text-3)" data-unmetered-spend-note>
                {unmeteredNote}
              </p>
            )}
          </>
        )}
      </Panel>
      {by === "goal" && <OutcomePeriods ws={ws} me={me.id} />}
    </Shell>
  );
}
