"use client";
import Link from "next/link";
import { useState } from "react";
import { api, Btn, Err, Loading, Pill, num, PHONE_TABLE, usd, useAction, useApi, ReadErr } from "../../../_ui/kit";
import { Panel } from "../../../_ui/ds";
import type { AllocationResponse, AllocationRow, WsDetail } from "../../../_ui/types";
import { count, plural } from "@/lib/v2/plural.mts";

// Allocation (lib/v2/allocation.ts): where the workspace's shared agent time went against each goal's target, a
// six-week trend, read when it is asked for, and the reminders switch (workspace owners). Targets are versioned goal
// fields: a goal's owner sets one in a new version; anyone else proposes new targets on the Alignments page, where each
// goal's approvers approve them and someone launches them.

const rowLabel = (r: AllocationRow) => (r.kind === "goal" ? r.goal!.title : r.kind === "private" ? "Goals you can't see" : "Work with no goal");

/** A gap in whole points, as the pill shows it. It rounds toward zero, so the label and its colour agree with each
 *  other and with the reminders' "at least 10 points" rule: a 9.6-point gap reads "9 points over" in grey (C4-3). */
const gapPoints = (gap: number) => Math.floor(Math.abs(gap));

function gapText(gap: number | null) {
  if (gap === null) return "no target";
  if (Math.abs(gap) < 1) return "on target";
  const n = gapPoints(gap);
  return `${n} ${n === 1 ? "point" : "points"} ${gap > 0 ? "over" : "under"}`;
}

function Bar({ share, target }: { share: number; target: number | null }) {
  return (
    <div className="relative h-3 w-full rounded-full bg-(--bg-raised)" aria-hidden>
      <div className="h-3 rounded-full bg-(--text-3)" style={{ width: `${Math.min(100, share)}%` }} />
      {target !== null && <div className="absolute top-[-3px] h-[18px] w-[2px] bg-(--text-1)" style={{ left: `calc(${Math.min(100, target)}% - 1px)` }} title={`target ${target}%`} />}
    </div>
  );
}

/** Each goal's share per week, one read per week on the server, so only for a person who asks. On a phone each goal is a
 *  block with a line per week. */
function Weeks({ ws }: { ws: string }) {
  const d = useApi<AllocationResponse>(`/api/v2/workspaces/${ws}/allocation?weeks=6`);
  if (!d.data) return d.error ? <ReadErr read={d} /> : <Loading />;
  const { weekly } = d.data;
  const goals = [...new Map(weekly.flatMap((w) => w.rows.filter((r) => r.kind === "goal").map((r) => [r.goal!.id, r.goal!.title] as const))).entries()];
  if (!goals.length) return <p className="text-[14px] text-(--text-2)">No shared agent time in the last six weeks.</p>;
  const label = (start: string) => new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return (
    <div className="overflow-x-auto" role="region" aria-label="Share of agent time by week" tabIndex={0} data-weeks>
      <p className="mb-1 text-[14px] text-(--text-2)">Share of agent time by week. Weeks start on Monday (UTC).</p>
      <table className={`w-full text-[14px] ${PHONE_TABLE.table}`}>
        <thead className={PHONE_TABLE.head}>
          <tr className="border-b border-(--line-strong) text-left font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">
            <th className="py-1 font-normal">Goal</th>
            {weekly.map((w) => (
              <th key={w.week_start} className="whitespace-nowrap py-1 pl-4 text-right font-normal">
                {label(w.week_start)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={PHONE_TABLE.body}>
          {goals.map(([id, title]) => (
            <tr key={id} className={`border-t border-(--line) ${PHONE_TABLE.row}`}>
              <td className={`min-w-40 py-1 [overflow-wrap:anywhere] ${PHONE_TABLE.whole}`}>{title}</td>
              {weekly.map((w) => {
                const r = w.rows.find((x) => x.goal?.id === id);
                return (
                  <td key={w.week_start} data-label={`Week of ${label(w.week_start)}`} className={`whitespace-nowrap py-1 pl-4 text-right tabular-nums max-sm:pl-0 ${PHONE_TABLE.cell}`}>
                    {w.total_fresh_tokens ? `${r?.share ?? 0}%` : "-"}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AllocationCard({ ws, detail }: { ws: string; detail: WsDetail | null }) {
  // One week, the fewest the server takes: each week is one more read of the usage, and only Weeks shows them.
  const d = useApi<AllocationResponse>(`/api/v2/workspaces/${ws}/allocation?weeks=1`);
  const act = useAction();
  const [weeks, setWeeks] = useState(false);
  const steering = d.data?.steering.steering ?? detail?.workspace.steering ?? "off";
  const isOwner = detail?.role === "owner";
  const next = steering === "on" ? "off" : "on";
  return (
    <Panel className="mb-4" title="Agent time against targets" actions={<span className="text-[13px] text-(--text-2)">Last 7 days</span>}>
      {d.loading && <Loading />}
      <ReadErr read={d} />
      {d.data && (
        <>
          {d.data.window.total_fresh_tokens === 0 && <p className="mb-2 text-[15px] text-(--text-2)">No shared agent time in the last 7 days yet.</p>}
          <ul className="-my-2 divide-y divide-(--line)" aria-label="Allocation by goal">
            {d.data.window.rows.map((r) => (
              <li key={r.kind + (r.goal?.id ?? "")} className="grid items-center gap-x-5 gap-y-1.5 py-2 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_16rem]">
                <div className="min-w-0">
                  <p className="text-[15px] text-(--text-1) [overflow-wrap:anywhere]">{rowLabel(r)}</p>
                  <p className="text-[13px] text-(--text-3)">
                    {num(r.fresh_tokens)} tokens · {usd(r.est_list_usd_micros)} at list price{r.unpriced_requests ? ` · ${count(r.unpriced_requests, "unpriced request", undefined, num)}` : ""} · {count(r.sessions, "session")}
                  </p>
                </div>
                <Bar share={r.share} target={r.target_share} />
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] text-(--text-2)">
                  <span>
                    {r.share}% of agent time{r.target_share !== null ? ` · target ${r.target_share}%` : ""}
                  </span>
                  {r.kind === "goal" && <Pill tone={r.gap !== null && gapPoints(r.gap) >= 10 ? "amber" : "neutral"}>{gapText(r.gap)}</Pill>}
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-4 max-w-prose text-[13px] text-(--text-3)">
            {d.data.window.note} Shares are of all shared agent time in the workspace. There is no per-person view.
            {d.data.window.unpriced_requests > 0 &&
              ` ${count(d.data.window.unpriced_requests, "request", undefined, num)} used a model with no list price. ${plural(d.data.window.unpriced_requests, "It counts", "They count")} in agent time, and not in the list price.`}
          </p>
          <div className="mt-4 border-t border-(--line) pt-4 text-[14px] text-(--text-2)">
            <p className="max-w-prose">
              Reminders to agents are {steering}. When they are on, a shared session that starts on a goal at least 10 points over its target, while another goal is at least 10 points under, gets one line naming both shares. Goals on hold are left
              out. {count(d.data.steering.total, "reminder")} in the last 7 days.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {isOwner && (
                <Btn kind="secondary" disabled={act.busy} onClick={() => void act.run(() => api(`/api/v2/workspaces/${ws}`, { method: "PATCH", body: { steering: next } }), d.reload, { said: `Reminders to agents are ${next}.` })}>
                  Turn reminders {next}
                </Btn>
              )}
              <Btn kind="secondary" expanded={weeks} onClick={() => setWeeks(!weeks)}>
                Share by week
              </Btn>
              <Link href={`/app/w/${ws}/alignments#target-changes`} className="inline-flex min-h-[36px] items-center font-medium text-(--accent-text) underline-offset-2 hover:underline max-sm:min-h-[44px]">
                Propose new targets
              </Link>
            </div>
            <Err>{act.error}</Err>
            {weeks && (
              <div className="mt-4">
                <Weeks ws={ws} />
              </div>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}
