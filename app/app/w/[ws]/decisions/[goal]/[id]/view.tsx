"use client";
import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { EmptyState, EvidenceLabel, Panel, ReviewActions, ReviewBody, StatusPill, type EvidenceKind } from "../../../../../_ui/ds";
import { useGoalTitles } from "../../../../../_ui/goal-titles";
import { Shell, useApi, when } from "../../../../../_ui/kit";
import { GoalPresenceLine } from "../../../../../_ui/home/presence";
import { byApp, samplesLine, type Activity } from "../../../../../_ui/activity";
import { useLive, useLiveReload } from "../../../../../_ui/live";
import type { Me } from "../../../../../_ui/server";
import type { ChangeRequest } from "../../../../../_ui/types";
import { actsFor, notYours, QuietLink, type Act } from "../../../../../_ui/b/act";
import { crStatus, nameList, versions, waitsOn } from "../../../../../_ui/b/model";
import { WhoDecidesMap } from "../../../../../_ui/b/who-decides";
import { appStatusWords, type EvidenceClass } from "@/lib/v2/home-core.mts";
import { count } from "@/lib/v2/plural.mts";

interface HomeApp {
  id: string;
  name: string;
  connected_by: { id: string; name: string };
  approved_at: string;
  last_used_at: string | null;
  last_read_at: string | null;
  evidence_class: EvidenceClass;
}

const EV: Record<EvidenceClass, EvidenceKind> = {
  delivery_receipt: "receipt",
  agent_reported: "reported",
  not_observed: "unobserved",
};

function Fact({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-(--text-3)">{k}</dt>
      <dd className="min-w-0 text-[14px] text-(--text-1)">{children}</dd>
    </div>
  );
}

function DecisionFacts({ cr, me }: { cr: ChangeRequest; me: string }) {
  const s = crStatus(cr);
  const w = waitsOn(cr);
  const v = versions(cr);
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
      <Fact k="State">
        <StatusPill kind={s.kind} label={s.label} />
      </Fact>
      <Fact k="Waiting on">{w ? `${nameList(w.people, me)} (${w.for})` : "Nobody: it's decided"}</Fact>
      <Fact k="Asked by">
        {cr.requester.id === me ? "You" : cr.requester.name} <span className="text-[12px] text-(--text-3)">{when(cr.created_at)}</span>
      </Fact>
      <Fact k="Approvers">{cr.approvers.length ? cr.approvers.map((p) => (p.id === me ? "You" : p.name)).join(", ") : "Nobody yet"}</Fact>
      <Fact k="Current">{v.launched}</Fact>
      <Fact k="Approved">{v.approved}</Fact>
      {cr.approved_by && <Fact k="Approved by">{cr.approved_by.id === me ? "You" : cr.approved_by.name}</Fact>}
      {cr.rejected_by && <Fact k="Declined by">{cr.rejected_by.id === me ? "You" : cr.rejected_by.name}</Fact>}
      {cr.launch_decided_by && (
        <Fact k={cr.launch === "launched" ? "Launched by" : "Launch decided by"}>
          {cr.launch_decided_by.id === me ? "You" : cr.launch_decided_by.name} <span className="text-[12px] text-(--text-3)">{when(cr.launch_decided_at)}</span>
        </Fact>
      )}
    </dl>
  );
}

/** The agents on this goal, both ways Align knows them: the shared sessions that count toward it, and the connected apps
 *  that read goals. The live line is about the sessions heard from in the last minutes and members alone get it, so the
 *  count of the last days, which every reader gets, stands under it, and only that count says there are none. */
function AgentsOnGoal({ ws, goal, apps }: { ws: string; goal: string; apps: { everyone: boolean; items: HomeApp[] } | null | undefined }) {
  const { presence } = useLive(ws);
  const activity = useApi<Activity>(`/api/v2/workspaces/${ws}/goals/${goal}/activity`);
  useLiveReload(ws, ["sessions"], activity.reload);
  const here = presence?.find((p) => p.goal_id === goal) ?? null;
  const a = activity.data;
  const known = a ? (a.sessions ? "sessions" : "none") : "unknown";
  return (
    <div className="flex flex-col gap-2" data-agents={known}>
      {here && <GoalPresenceLine p={here} />}
      {!!a?.sessions && (
        <p className="text-[13px] text-(--text-2)">
          {count(a.sessions, "shared agent")} counted toward this goal in the last {a.window_days} days ({byApp(a)}).{a.last_activity_at ? ` The last one was heard from ${when(a.last_activity_at)}.` : ""}
        </p>
      )}
      {a && !a.sessions && (
        <p className="text-[13px] text-(--text-2)">
          No shared agent counted toward this goal in the last {a.window_days} days.{" "}
          <Link href={`/app/w/${ws}/apps`} className="text-(--accent-text) underline underline-offset-4">
            Connect an agent
          </Link>
        </p>
      )}
      {!!a?.samples && <p className="text-[13px] text-(--text-2)">{samplesLine(a.samples)}</p>}
      {!a && activity.error && <p className="text-[13px] text-(--text-2)">Align couldn&apos;t read the agents on this goal just now.</p>}
      {apps === null && <p className="text-[13px] text-(--text-2)">Align couldn&apos;t read the connected apps just now, so whether one read this goal is unknown.</p>}
      {apps && (apps.items.length ? <AppList apps={apps.items} /> : <p className="text-[13px] text-(--text-3)">{apps.everyone ? "No AI app is connected to this workspace." : "You haven't connected an AI app here."}</p>)}
    </div>
  );
}

function AppList({ apps }: { apps: HomeApp[] }) {
  return (
    <ul className="mt-1 flex flex-col gap-2" data-agent-apps>
      {apps.map((a) => (
        <li key={a.id} className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-medium text-(--text-1)">{a.name}</span>
            <EvidenceLabel kind={EV[a.evidence_class]} size="s" />
          </div>
          <span className="text-[12px] text-(--text-3)">{appStatusWords(a, when)}. Align sees when an app reads the goals, not what it does with them.</span>
        </li>
      ))}
    </ul>
  );
}

// One proposal's page, built on canonical Shell, ds/lane-map.tsx (via WhoDecidesMap), ReviewBody, and ReviewActions.
export default function DecisionPage({ me, ws, goal, id }: { me: Me; ws: string; goal: string; id: string }) {
  const d = useApi<ChangeRequest>(`/api/v2/workspaces/${ws}/goals/${goal}/change-requests/${id}`);
  const home = useApi<{ apps: { everyone: boolean; items: HomeApp[] } | null }>(`/api/v2/workspaces/${ws}/home`);
  useLiveReload(ws, ["changes"], d.reload);
  useLiveReload(ws, ["home"], home.reload);
  const titles = useGoalTitles(ws);
  const [opened, setOpened] = useState<{ act: Act | undefined; n: number }>({ act: undefined, n: 0 });
  const [picked, setPicked] = useState<Act | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const base = `/app/w/${ws}`;
  const cr = d.data;

  const open = (a: Act) => {
    setOpened((o) => ({ act: a, n: o.n + 1 }));
    requestAnimationFrame(() => bar.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  };
  const acts = cr ? actsFor(cr) : [];
  const apps = home.data?.apps ?? (home.error ? null : undefined);

  return (
    <Shell me={me} ws={ws} tab="Proposals">
      {!cr && d.loading && <p className="text-[14px] text-(--text-2)">Reading the proposal…</p>}
      {!cr && d.error && (
        <EmptyState
          title="This proposal doesn't exist or you can't see it"
          body="It may be on a goal you can't read, or the link is wrong."
          action={<QuietLink href={`${base}/requests`}>Back to proposals</QuietLink>}
        />
      )}
      {cr && (
        <div className="flex flex-col gap-5" data-decision={cr.id}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-(--text-3)">
                {cr.requester.id === me.id ? "Your" : `${cr.requester.name}'s`} proposal · revision {cr.revision}
              </p>
              <h1 dir="auto" tabIndex={-1} className="text-[24px] font-semibold tracking-[-0.01em] text-(--text-1) focus:outline-none">
                {cr.goal.title}
              </h1>
            </div>
            <StatusPill kind={crStatus(cr).kind} label={crStatus(cr).label} />
          </div>

          <div ref={bar} className="scroll-mt-4 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) p-4" data-action-bar>
            {!acts.length && (
              <p className="mb-2 text-[13px] text-(--text-2)" data-not-yours>
                Nothing here is yours to decide now. {notYours(cr, me.id)}
              </p>
            )}
            <ReviewActions
              key={`${cr.id}:${opened.n}`}
              ws={ws}
              cr={cr}
              me={me.id}
              compact
              initialChoice={opened.act}
              onChoice={setPicked}
              onDone={() => {
                d.reload();
                home.reload();
              }}
            />
          </div>

          <Panel eyebrow="Who decides" title="Where this proposal is">
            <WhoDecidesMap cr={cr} me={me.id} onAct={open} picked={picked} />
          </Panel>

          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]">
            <Panel eyebrow="Proposal" title="What was asked, the change and its evidence">
              <ReviewBody ws={ws} cr={cr} me={me.id} titleOf={(gid) => titles.get(gid) ?? "a goal"} onDone={d.reload} />
            </Panel>
            <div className="flex min-w-0 flex-col gap-5">
              <Panel eyebrow="Facts" title="State, people and versions">
                <DecisionFacts cr={cr} me={me.id} />
              </Panel>
              <Panel eyebrow="Agents" title="Agents on this goal">
                <AgentsOnGoal ws={ws} goal={cr.goal.id} apps={apps} />
              </Panel>
              <div className="flex flex-wrap gap-2">
                <QuietLink href={`${base}/record?cr=${cr.id}`}>History</QuietLink>
                <QuietLink href={`${base}/work?goal=${cr.goal.id}`}>Work and evidence</QuietLink>
                <QuietLink href={`${base}/dependencies`}>Goal dependencies</QuietLink>
                <Link href={`${base}/requests`} className="inline-flex min-h-[36px] items-center px-2 text-[13px] text-(--text-2) hover:text-(--text-1) max-sm:min-h-[44px]">
                  Back to proposals
                </Link>
              </div>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}
