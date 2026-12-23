"use client";
import { EvidencePill } from "./evidence";
import { Card, Note, Pill, useApi, when } from "./kit";
import { useLiveReload } from "./live";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";
import type { EvidenceClass } from "@/lib/v2/home-core.mts";
import type { Me } from "./server";
import type { Goal } from "./types";

// The goal page's "Agent activity" card (PORT-003): sessions shared toward the goal in the last 14 days, how many are
// active now, by harness, the last activity, and (for its owner, its team and workspace owners) the files and the
// reader's own sessions. From bindings, usage times and work signals, never from what agents wrote
// (GET .../goals/<goal>/activity). All of it comes from the align CLI on developers' machines, so the card carries one
// evidence class (the checklist's §E2): agent reported, or not observed when there is nothing.

export interface Activity {
  window_days: number;
  sessions: number;
  samples: number;
  active_now: number;
  by_harness: Record<string, number>;
  last_activity_at: string | null;
  evidence_class: EvidenceClass;
  detail: {
    files: string[];
    files_hidden: number;
    mine: { session_key: string; harness: string; state: string; last_activity_at: string | null }[];
  } | null;
}

/** "2 Claude Code, 1 Codex": the sessions counted, by app. */
export const byApp = (a: Activity) =>
  Object.entries(a.by_harness)
    .filter(([, n]) => n > 0)
    .map(([app, n]) => `${n} ${formatCodingApp(app)}`)
    .join(", ");

/** The sample workspace's agents on the goal, which no count includes. */
export const samplesLine = (n: number) => (n === 1 ? "There is 1 sample agent on this goal. No agent runs behind it, so it isn't counted." : `There are ${n} sample agents on this goal. No agent runs behind them, so they aren't counted.`);

export function GoalActivityCard({ ws, goal, me }: { ws: string; goal: Goal; me: Me }) {
  void me;
  const d = useApi<Activity>(`/api/v2/workspaces/${ws}/goals/${goal.id}/activity`);
  // Live (LIM-2516): agent activity moves the sessions and presence views. The read keeps the card as it is until the
  // new numbers land.
  useLiveReload(ws, ["sessions", "presence"], d.reload);
  const a = d.data;
  if (!a) return null;
  const apps = byApp(a);
  return (
    <Card title="Agent activity">
      <div id="goal-activity">
        <p className="mb-2 flex flex-wrap items-center gap-2 text-[14px] text-zinc-500">
          <EvidencePill c={a.evidence_class} />
          <span>Agents people shared toward this goal, last {a.window_days} days. Counts come from the goal each agent counts toward, not from what agents wrote.</span>
        </p>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[15px]">
          <dt className="text-zinc-500">Agents</dt>
          <dd className="text-zinc-900">
            {a.sessions}
            {apps && <span className="text-zinc-500"> ({apps})</span>}
          </dd>
          {/* What the align CLI reported in the last 90 minutes (lib/v2/goal-activity.ts active_now), never "active now". */}
          <dt className="text-zinc-500">Reported activity, last 90 min</dt>
          <dd className="text-zinc-900">{a.active_now}</dd>
          <dt className="text-zinc-500">Last reported activity</dt>
          <dd className="text-zinc-900">{a.last_activity_at ? when(a.last_activity_at) : "None yet"}</dd>
        </dl>
        {a.detail && (
          <>
            {a.detail.files.length > 0 && (
              <div className="mt-3" data-activity-files>
                <p className="text-[14px] text-zinc-500">Files these agents reported working on</p>
                <ul className="list-disc pl-5 font-mono text-[13px] text-zinc-700 [overflow-wrap:anywhere]">
                  {a.detail.files.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
                {a.detail.files_hidden > 0 && <p className="text-[13px] text-zinc-500">and {a.detail.files_hidden} more whose paths aren&apos;t shared</p>}
              </div>
            )}
            {/* Only files whose paths aren't shared: one sentence, never a heading over an empty list. */}
            {a.detail.files.length === 0 && a.detail.files_hidden > 0 && (
              <p className="mt-3 text-[14px] text-zinc-500" data-activity-files>
                These agents reported working on {a.detail.files_hidden === 1 ? "1 file whose path isn't shared" : `${a.detail.files_hidden} files whose paths aren't shared`}.
              </p>
            )}
            {a.detail.mine.length > 0 && (
              <div className="mt-3">
                <p className="text-[14px] text-zinc-500">Your agents</p>
                {a.detail.mine.map((s) => (
                  <p key={s.session_key} className="text-[14px] text-zinc-700">
                    {formatCodingApp(s.harness)} <Pill tone={s.state === "shared" ? "green" : s.state === "suspended" ? "amber" : "neutral"}>{s.state}</Pill> {s.last_activity_at ? `last ${when(s.last_activity_at)}` : ""}
                  </p>
                ))}
              </div>
            )}
          </>
        )}
        {a.sessions === 0 && <Note>No shared agents worked toward this goal in the last {a.window_days} days.</Note>}
        {a.samples > 0 && <Note>{samplesLine(a.samples)}</Note>}
      </div>
    </Card>
  );
}
