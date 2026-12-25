"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { FreshTag } from "../../../_ui/ds";
import { FirstSteps } from "../../../_ui/first-steps";
import { freshSentence, useFresh } from "../../../_ui/fresh";
import { useLiveReload } from "../../../_ui/live";
import { Btn, Card, Loading, Note, Pill, ReadErr, sentence, Shell, useApi } from "../../../_ui/kit";
import { VISIBILITY_LABEL } from "../../../_ui/goalform";
import { LimitChips, NotesSuggest } from "../../../_ui/limits";
import type { Me } from "../../../_ui/server";
import type { Goal, WsDetail } from "../../../_ui/types";
import { GoalListReviewCard } from "./goal-list-review";
import { NextStep } from "../share-step";
import { ConnectStep } from "./connect-step";
import { NewGoal } from "./new-goal";

const STATUS_TONE = { active: "violet", achieved: "green", dropped: "neutral" } as const;

export default function Goals({ me, ws }: { me: Me; ws: string }) {
  // ?first=1: arrived from creating a first workspace, or from an empty workspace's "Set the first goal". The page is
  // then steps 2 and 3 of the setup and nothing else: the form, whose Goal field takes focus, then the command that
  // connects an agent. The list and the notes box are left out until that is done.
  const params = useSearchParams();
  const first = params.get("first") === "1";
  const detail = useApi<WsDetail>(`/api/v2/workspaces/${ws}`);
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const holds = useApi<{ holds: { goal: { id: string } }[] }>(`/api/v2/workspaces/${ws}/holds`);
  const held = new Set(holds.data?.holds.map((h) => h.goal.id) ?? []);
  // Live, as Home is: a goal someone else creates, launches, holds or closes shows here, marked for a moment.
  const goals = feed.data?.goals;
  const { marks, said, arm } = useFresh(goals, (g) => g.id, (g) => `${g.version}|${g.status}|${g.target_share ?? ""}|${g.owner.id}`);
  const { reload: readGoals } = feed;
  useLiveReload(ws, ["goals"], useCallback(() => (arm(), readGoals()), [arm, readGoals]));
  useLiveReload(ws, ["holds"], holds.reload);
  const [created, setCreated] = useState<{ id: string; title: string; first: boolean } | null>(null);
  // The form folds away once a goal is made, so an empty copy of it never follows the good news.
  const [again, setAgain] = useState(false);
  const done = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (created) done.current?.focus();
  }, [created]);
  const canCreate = detail.data && detail.data.role !== "viewer";
  // Step 3 is in the address (&goal=), so a reload, or coming back from the terminal, does not lose it.
  const setupGoal = !first || !canCreate ? null : created?.first ? created : (goals?.find((g) => g.id === params.get("goal")) ?? null);
  const step = setupGoal ? 3 : first && canCreate && !created && goals?.length === 0 ? 2 : null;
  const reading = first && !detail.error && !feed.error && !(detail.data && feed.data);

  if (reading || setupGoal)
    return (
      <Shell me={me} ws={ws} tab="Goals">
        {setupGoal ? <ConnectStep ws={ws} goal={setupGoal} /> : <Loading />}
      </Shell>
    );
  return (
    <Shell me={me} ws={ws} tab="Goals">
      {step && <FirstSteps at={step} />}
      <h1 className={`${PAGE_H1} mb-5`}>{step === 2 ? "Set your first goal" : "Goals"}</h1>
      <ReadErr read={{ ...(detail.error ? detail : feed.error ? feed : holds), reload: () => (detail.reload(), feed.reload(), holds.reload()) }}>
        {!detail.error && !feed.error && holds.error && `Align could not read which goals are on hold. ${sentence(holds.error)}`}
      </ReadErr>
      {detail.data?.can_review_goals && !first && !!feed.data?.goals.length && <GoalListReviewCard ws={ws} openOnArrival={params.get("review") === "1"} />}
      {!step && (
      <Card>
        {feed.loading && <Loading />}
        {feed.data?.goals.length === 0 && !first && <Note>No goals you can see yet.</Note>}
        <p role="status" className="sr-only">
          {said && freshSentence(said.marks, (n) => `${n} new ${n === 1 ? "goal" : "goals"}.`, (n) => `${n} ${n === 1 ? "goal" : "goals"} changed just now.`)}
        </p>
        <ul className="divide-y divide-zinc-200">
          {feed.data?.goals.map((g) => (
            <li key={g.id} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/app/w/${ws}/goals/${g.id}`} className="text-[17px] text-zinc-900 hover:underline">
                  {g.title}
                </Link>
                {marks.has(g.id) && <FreshTag fresh={marks.get(g.id)!} />}
                <Pill tone={STATUS_TONE[g.status]}>{g.status}</Pill>
                {g.level === "company" && <Pill tone="violet">company</Pill>}
                <Pill>{VISIBILITY_LABEL[g.visibility]}</Pill>
                {g.team && <Pill tone="violet">{g.team.name}</Pill>}
                {/* Binding is about active goals only: a dropped or achieved goal says nothing about it (DEFECT 15, PR 68 pass 1). */}
                {g.status === "active" && (g.bindable ? <Pill tone="green">your work can count here</Pill> : <Pill tone="amber">ask before your work counts here</Pill>)}
                {held.has(g.id) && (
                  <span data-held-goal={g.id}>
                    <Pill tone="amber">On hold</Pill>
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
        <div ref={done} tabIndex={-1} role="status" data-notice="done" data-goal-created={created.first ? "first" : "more"} className="mb-4 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) px-4 py-3 text-[15px] text-(--text-1)">
          <p className="font-semibold">
            Goal created:{" "}
            <Link href={`/app/w/${ws}/goals/${created.id}`} dir="auto" className="underline underline-offset-2">
              {created.title}
            </Link>
          </p>
          {created.first ? (
            <div className="mt-1 flex min-w-0 flex-col gap-2">
              <p className="text-(--text-2)">Next, give it to a coding agent: share a project folder toward it.</p>
              <NextStep ws={ws} goal={created.id} />
              <p className="text-[14px] text-(--text-2)">
                Another AI app can read it over MCP: see the{" "}
                <Link href={`/app/w/${ws}/apps#connect`} className="font-medium text-(--text-1) underline underline-offset-2">
                  Apps tab
                </Link>
                .
              </p>
            </div>
          ) : (
            <p className="mt-1 text-(--text-2)">It is version 1. People can propose changes to it from its page.</p>
          )}
          {!again && (
            <div className="mt-3">
              <Btn kind="secondary" onClick={() => setAgain(true)}>
                Set another goal
              </Btn>
            </div>
          )}
        </div>
      )}
      {canCreate && (!created || again) && (
        <NewGoal
          key={created?.id}
          ws={ws}
          detail={detail.data!}
          goals={feed.data?.goals}
          focus={first || again}
          first={step === 2}
          onTeams={detail.reload}
          onCreated={(g) => {
            setCreated(g);
            if (first && g.first) window.history.replaceState(null, "", `?first=1&goal=${g.id}`);
            setAgain(false);
            feed.reload();
          }}
        />
      )}
      {/* A second way in, after the form rather than above it (founder ruling, PR 68 pass 1 item 19). */}
      {canCreate && !step && <NotesSuggest ws={ws} onDone={feed.reload} />}
    </Shell>
  );
}
