"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { api, Btn, Card, Err, Field, Input, Loading, Note, Pill, scrollToLinkedSection, Select, Shell, useAction, useApi } from "../../../_ui/kit";
import { AnchorsEditor, LimitEditor, MeasuresEditor, TargetShareField, VISIBILITY_LABEL, anchorsDraft, anchorsOut, hasUnlabelledSource, limitsOut, measuresDraft, measuresOut, takenBy, targetOut, type LimitDraft } from "../../../_ui/goalform";
import { LimitChips, NotesSuggest } from "../../../_ui/limits";
import type { Me } from "../../../_ui/server";
import type { Goal, WsDetail } from "../../../_ui/types";
import { isBlankText } from "@/lib/v2/text-core.mts";
import { GoalListReviewCard } from "./goal-list-review";

const STATUS_TONE = { active: "violet", achieved: "green", dropped: "neutral" } as const;

export default function Goals({ me, ws }: { me: Me; ws: string }) {
  // ?first=1: arrived from an empty workspace's "Set the first goal". The form is the point: its Goal field takes focus
  // and the empty line above it, which the person has just been told, is left out.
  const params = useSearchParams();
  const first = params.get("first") === "1";
  const detail = useApi<WsDetail>(`/api/v2/workspaces/${ws}`);
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const holds = useApi<{ holds: { goal: { id: string } }[] }>(`/api/v2/workspaces/${ws}/holds`);
  const held = new Set(holds.data?.holds.map((h) => h.goal.id) ?? []);
  const [title, setTitle] = useState("");
  const [level, setLevel] = useState<Goal["level"]>("team");
  const [visibility, setVisibility] = useState<Goal["visibility"]>("workspace");
  const [team, setTeam] = useState("");
  const [measures, setMeasures] = useState(measuresDraft());
  const [showMeasureLabelErrors, setShowMeasureLabelErrors] = useState(false);
  const [anchors, setAnchors] = useState(anchorsDraft());
  const [limits, setLimits] = useState<LimitDraft[]>([]);
  const [target, setTarget] = useState("");
  const act = useAction();
  const [created, setCreated] = useState<{ id: string; title: string; first: boolean } | null>(null);
  const myTeams = detail.data?.teams.filter((p) => p.my_role) ?? [];
  const canCreate = detail.data && detail.data.role !== "viewer";
  const owner = detail.data?.role === "owner";
  const company = owner && level === "company";

  return (
    <Shell me={me} ws={ws} tab="Goals">
      <h1 className={`${PAGE_H1} mb-5`}>Goals</h1>
      <Err>{detail.error ?? feed.error}</Err>
      {detail.data?.can_review_goals && !first && <GoalListReviewCard ws={ws} openOnArrival={params.get("review") === "1"} />}
      {/* Arriving from "Set the first goal" with no goals: no empty list card above the form. */}
      {!(first && feed.data?.goals.length === 0) && (
      <Card>
        {feed.loading && <Loading />}
        {feed.data?.goals.length === 0 && !first && <Note>No goals you can see yet.</Note>}
        <ul className="divide-y divide-zinc-200">
          {feed.data?.goals.map((g) => (
            <li key={g.id} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/app/w/${ws}/goals/${g.id}`} className="text-[17px] text-zinc-900 hover:underline">
                  {g.title}
                </Link>
                <Pill tone={STATUS_TONE[g.status]}>{g.status}</Pill>
                {g.level === "company" && <Pill tone="violet">company</Pill>}
                <Pill>{VISIBILITY_LABEL[g.visibility]}</Pill>
                {g.team && <Pill tone="violet">{g.team.name}</Pill>}
                {/* Binding is about active goals only: a dropped or achieved goal says nothing about it (DEFECT 15, PR 68 pass 1). */}
                {g.status === "active" && (g.bindable ? <Pill tone="green">you can bind sessions</Pill> : <Pill tone="amber">needs alignment to bind</Pill>)}
                {held.has(g.id) && (
                  <span data-held-goal={g.id}>
                    <Pill tone="red">agents on hold</Pill>
                  </span>
                )}
                {g.target_share !== null && g.target_share !== undefined && <Pill tone="violet">target {g.target_share}%</Pill>}
                {g.allocation && (g.allocation.share_7d > 0 || g.target_share !== null) && (
                  <Pill tone={g.allocation.gap_7d !== null && Math.abs(g.allocation.gap_7d) >= 10 ? "amber" : "neutral"}>last 7 days {g.allocation.share_7d}%</Pill>
                )}
              </div>
              <p className="text-[14px] text-zinc-500">
                {g.owner.id === me.id ? "Yours" : g.owner.name}, version {g.version}
                {g.measures.length ? `. Measures: ${g.measures.map((m) => m.text + (m.target ? ` (target ${m.target})` : "")).join("; ")}` : ""}
              </p>
              <LimitChips goal={g} />
            </li>
          ))}
        </ul>
      </Card>
      )}
      {created && (
        <div role="status" data-goal-created={created.first ? "first" : "more"} className="mb-4 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) px-4 py-3 text-[15px] text-(--text-1)">
          <p className="font-semibold">
            Goal created:{" "}
            <Link href={`/app/w/${ws}/goals/${created.id}`} className="underline underline-offset-2">
              {created.title}
            </Link>
          </p>
          {created.first ? (
            <>
              <p className="mt-1 text-(--text-2)">Next: connect one agent. A coding session gets this goal once you share it (align share). An app connected over MCP reads it when it asks.</p>
              <Link
                href={`/app/w/${ws}?connect=1`}
                className="mt-3 inline-flex min-h-[40px] items-center rounded-(--radius-s) bg-(--accent) px-3.5 text-[14px] font-medium text-(--text-on-accent) hover:bg-(--accent-hover) max-sm:min-h-[44px]"
                data-goal-created-next
              >
                Connect one agent
              </Link>
            </>
          ) : (
            <p className="mt-1 text-(--text-2)">It is version 1. People can ask to change it from its page.</p>
          )}
        </div>
      )}
      {canCreate && (
        <section id="new-goal" ref={scrollToLinkedSection}>
        <Card title="New goal">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (hasUnlabelledSource(measures)) {
                setShowMeasureLabelErrors(true);
                return;
              }
              // The workspace's first active goal gets "Connect one agent" as its next step (founder ruling, PR 68 pass 1 item 7).
              // Unknown until the goals are read: then it is not called the first (PR 68 audit Low 4).
              const firstGoal = !!feed.data && !feed.data.goals.some((g) => g.status === "active");
              const sentTitle = title.trim();
              void act.run(
                async () => {
                  const g = await api<{ id: string }>(`/api/v2/workspaces/${ws}/goals`, {
                    body: company
                      ? { title, level: "company", visibility: "workspace", measures: measuresOut(measures, true), anchors: anchorsOut(anchors), limits: limitsOut(limits), target_share: targetOut(target) }
                      : { title, level: "team", visibility, team_id: team || null, measures: measuresOut(measures, true), anchors: anchorsOut(anchors), limits: limitsOut(limits), target_share: targetOut(target) },
                  });
                  setCreated({ id: g.id, title: sentTitle, first: firstGoal });
                },
                () => {
                  setTitle("");
                  setMeasures(measuresDraft());
                  setShowMeasureLabelErrors(false);
                  setAnchors(anchorsDraft());
                  setLimits([]);
                  setTarget("");
                  feed.reload();
                },
              );
            }}
          >
            <Field label="Goal">
              <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required autoFocus={first} />
            </Field>
            <MeasuresEditor value={measures} onChange={setMeasures} configureSource showLabelErrors={showMeasureLabelErrors} keepOne />
            <LimitEditor value={limits} onChange={setLimits} />
            {owner && (
              <Field label="Level" hint="Only workspace owners create company goals. A company goal has no team and everyone in the workspace sees it.">
                <Select value={level} onChange={(e) => setLevel(e.target.value as Goal["level"])}>
                  <option value="team">Team goal</option>
                  <option value="company">Company goal</option>
                </Select>
              </Field>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Who can see it">
                <Select
                  value={company ? "workspace" : visibility}
                  disabled={company}
                  onChange={(e) => {
                    const v = e.target.value as Goal["visibility"];
                    setVisibility(v);
                    if (v === "team" && !team && myTeams[0]) setTeam(myTeams[0].id);
                  }}
                >
                  <option value="workspace">{VISIBILITY_LABEL.workspace}</option>
                  <option value="team" disabled={!myTeams.length}>
                    {VISIBILITY_LABEL.team}
                  </option>
                  <option value="private">{VISIBILITY_LABEL.private}</option>
                </Select>
              </Field>
              {!company && (
                <Field label="Team" hint="Members of the team can bind their sessions to it">
                  <Select value={team} onChange={(e) => setTeam(e.target.value)}>
                    <option value="">No team</option>
                    {myTeams.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
            <TargetShareField value={target} onChange={setTarget} taken={takenBy(feed.data?.goals)} />
            <AnchorsEditor value={anchors} onChange={setAnchors} />
            <Btn type="submit" disabled={act.busy || isBlankText(title) || (!company && visibility === "team" && !team)}>
              Create goal
            </Btn>
            <Err>{act.error}</Err>
          </form>
        </Card>
        </section>
      )}
      {/* A second way in, after the form rather than above it (founder ruling, PR 68 pass 1 item 19). */}
      {canCreate && <NotesSuggest ws={ws} onDone={feed.reload} />}
    </Shell>
  );
}
