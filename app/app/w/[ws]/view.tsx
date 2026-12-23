"use client";
import type { ExpectationView } from "@/lib/v2/expectations";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { NextAfterDecision, type NextItem } from "../../_ui/ds";
import { BudgetLines } from "../../_ui/home/budget-lines";
import GoalLines from "../../_ui/home/goal-lines";
import { restoreReviewFocus, reviewRowKey } from "../../_ui/home/decision-brief.mts";
import { NeedsList } from "../../_ui/home/needs-list";
import Since, { type SinceBudgetCrossing } from "../../_ui/home/since";
import { useRead } from "../../_ui/ds/read";
import { LiveMark } from "../../_ui/home/presence";
import { useLive, useLiveReload } from "../../_ui/live";
import { Loading, Shell, useApi } from "../../_ui/kit";
import { NotInWorkspace } from "../../_ui/missing";
import { PROPOSED_EVENT } from "../../_ui/propose";
import type { CreationOptions, Me } from "../../_ui/server";
import type { ChangeRequest, Goal, MySession } from "../../_ui/types";
import FirstRun from "./first-run";
import type { HomeBudgets } from "./spend/budgets";
import { ReviewDrawer, useReview } from "./review-drawer";
import type { EvidenceClass, HomePerson } from "@/lib/v2/home-core.mts";
import { mergeSessionLists, unmeteredSessionsNote, type SessionCapabilityInput } from "@/lib/paste-lines";

type HomeSession = SessionCapabilityInput & { session_key: string };

// Home (LIM-2472 direction, 2026-11-05), in this order: Needs you (NeedsList: the one ranked list, with its filters and
// search), Since you last looked (_ui/home/since.tsx), Goals, one line per goal (_ui/home/goal-lines.tsx). Sessions live on
// Work and apps on Apps. A change request opens in the review drawer over the Home (?review=<goal>.<id>), and closing it
// returns to the same picture.
//
// Reads: GET …/home (goals, apps), GET …/change-requests, GET …/goals (the goal lines' feed). NeedsList, Since, FirstRun and
// the goal lines' shared value cache (_ui/home/value-cache.ts) make their own further reads. "Since you last looked" asks
// for everything to be read again once a minute while Home stays open (specs/align/interface.md, Workspace Home), the
// Needs-you list too, so its count never trails what Since shows (PR 68 audit Low 2).

interface HomeGoal {
  id: string;
  title: string;
  version: number;
  level: "company" | "team";
  team: { id: string; name: string } | null;
  owner: HomePerson;
  mine: boolean;
}
interface App {
  id: string;
  name: string;
  connected_by: HomePerson;
  approved_at: string;
  last_used_at: string | null;
  last_read_at: string | null;
  evidence_class: EvidenceClass;
}
interface HomeData {
  budget_requests: HomeBudgets | null;
  budget_crossings: SinceBudgetCrossing[] | null;
  goals: HomeGoal[] | null;
  apps: { everyone: boolean; items: App[] } | null;
  goal_list_review_due: boolean | null;
}
interface Groups {
  waiting_on_me: ChangeRequest[];
  mine: ChangeRequest[];
  others: ChangeRequest[];
}
const UNREAD: HomeData = { goals: null, apps: null, goal_list_review_due: null, budget_requests: null, budget_crossings: null };
/** The page's heading, from NeedsList: its Needs-you count (null while reading, or when nothing is readable); `partial`
 *  when some source couldn't be read, so the count is a lower bound and zero is never claimed. */
function needsHeading(n: number | null, partial: boolean) {
  if (n === null) return "Needs you";
  if (partial) return n === 0 ? "Some of this could not be read" : `At least ${n} ${n === 1 ? "thing needs" : "things need"} you`;
  if (n === 0) return "Nothing needs you";
  return `${n} ${n === 1 ? "thing needs" : "things need"} you`;
}

export default function Home({ me, ws, creation }: { me: Me; ws: string; creation?: CreationOptions }) {
  const d = useRead<HomeData>(`/api/v2/workspaces/${ws}/home`);
  const c = useApi<Groups>(`/api/v2/workspaces/${ws}/change-requests`);
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const [review, setReview] = useReview();
  // Stable: the Drawer re-takes focus whenever onClose changes, which would pull it off a notice that just took it.
  const closeReview = useCallback(() => setReview(null), [setReview]);
  const openReview = useCallback((goal: string, id: string) => setReview({ goal, id }), [setReview]);
  // NeedsList holds its own reads: a new token reads them again after a decision in the drawer.
  const [reloadToken, setReloadToken] = useState(0);
  const [count, setCount] = useState<{ n: number | null; partial: boolean }>({ n: null, partial: false });
  const [firstRunSettled, setFirstRunSettled] = useState(false);
  const onFirstRunSettled = useCallback(() => setFirstRunSettled(true), []);
  const onCount = useCallback((n: number | null, partial: boolean) => setCount({ n, partial }), []);
  const h = d.data ?? (d.status ? UNREAD : null);
  // Read only for the empty state, the one place Home needs the role.
  const list = useRead<{ workspaces: { id: string; role: "owner" | "member" | "viewer" }[] }>(h?.goals?.length === 0 ? "/api/v2/workspaces" : null);
  const role = list.data?.workspaces.find((w) => w.id === ws)?.role ?? null;
  const sessions = useRead<{ mine: (HomeSession & MySession)[]; all: HomeSession[] | null }>(h && h.goals !== null ? `/api/v2/workspaces/${ws}/sessions` : null);
  const unmeteredNote = sessions.data ? unmeteredSessionsNote(mergeSessionLists(sessions.data.mine, sessions.data.all)) : null;
  // Stable (the reloads are): FirstRun's polling restarts whenever onSeen changes.
  const { reload: reloadHome } = d;
  const { reload: reloadChanges } = c;
  // The sessions say which version of its goal each one has, so a launch changes them too.
  const { reload: reloadSessions } = sessions;
  const reloadAll = useCallback(() => {
    reloadHome();
    reloadChanges();
    reloadSessions();
    setReloadToken((t) => t + 1);
  }, [reloadHome, reloadChanges, reloadSessions]);
  // Live (LIM-2503): when the workspace's stream says one of this person's views moved, the Home reads them again, so a
  // decision made in another window shows here within about a second. Without the stream the page keeps the reads below.
  const live = useLive(ws);
  const { reload: reloadFeed } = feed;
  // A live re-read also bumps liveToken, so the Needs list marks what it adds or changes (LIM-2516). The asks view is
  // here because the list shows asks in every state, and the Home read counts only those waiting on this person.
  const [liveToken, setLiveToken] = useState(0);
  const reloadLive = useCallback(() => {
    setLiveToken((t) => t + 1);
    reloadAll();
    reloadFeed();
  }, [reloadAll, reloadFeed]);
  useLiveReload(ws, ["home", "changes", "goals", "alignments", "asks"], reloadLive);
  useLiveReload(ws, ["sessions"], reloadSessions);
  useEffect(() => {
    window.addEventListener("focus", reloadAll);
    return () => window.removeEventListener("focus", reloadAll);
  }, [reloadAll]);
  // A request sent from the shell's Propose a change drawer changes this page's counts: read them again (DEFECT 6,
  // PR 68 pass 1: "Waiting on others" stayed 0 until a reload).
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<string>).detail === ws && reloadAll();
    window.addEventListener(PROPOSED_EVENT, on);
    return () => window.removeEventListener(PROPOSED_EVENT, on);
  }, [ws, reloadAll]);

  // "Next" after a decision (round 2): NeedsList hands over its Needs-you rows in its own order; the keys when this
  // review opened are the snapshot; the rows after the decision are `fresh` (undefined while NeedsList reads again).
  const [items, setItems] = useState<NextItem[] | null | undefined>(undefined);
  const [snap, setSnap] = useState<{ route: string; keys: string[] | null } | null>(null);
  const reviewId = review?.id ?? null;
  const route = review ? `${review.goal}.${review.id}` : null;
  useEffect(() => {
    // Cold links open before the list arrives. Capture its first read, then
    // preserve that order until the drawer closes or opens another review.
    if (route === (snap?.route ?? null) || (route && items === undefined)) return;
    const keys = Array.isArray(items) ? items.map((i) => i.key) : null;
    const timer = setTimeout(() => setSnap(route ? { route, keys } : null), 0);
    return () => clearTimeout(timer);
  }, [route, items, snap]);
  const reviewKeys = snap?.route === route ? snap.keys : null;
  const selected = reviewId ? reviewRowKey(reviewId, reviewKeys) : null;
  const [decided, setDecided] = useState<Set<string>>(new Set());
  const onDecided = useCallback((report?: NonNullable<ExpectationView["outcome"]>) => {
    if (reviewId) setDecided((d) => new Set(d).add(`${report ? "outcome" : "cr"}:${reviewId}`));
    reloadAll();
  }, [reviewId, reloadAll]);
  const backToList = useCallback(() => {
    if (!review) return;
    closeReview();
    requestAnimationFrame(() => restoreReviewFocus(document, review, reviewKeys));
  }, [reviewKeys, review, closeReview]);

  const allCrs = c.data ? [...c.data.waiting_on_me, ...c.data.mine, ...c.data.others] : [];
  // A workspace with no goals: the page says so, and the empty state (FirstRun) leads. The list stays mounted for its
  // count but is hidden while nothing needs the person; Since and Goals have nothing to compare or list.
  const noGoals = !!h && h.goals !== null && h.goals.length === 0;
  // Until /home lands, nothing says whether the workspace has goals: no list and no count unless there are rows to show.
  // A failed /home makes h UNREAD, so this ends either way.
  const homePending = !h && !count.partial && (count.n === null || count.n === 0);
  const quietList = homePending || (noGoals && count.n === 0 && !count.partial);
  // The page checks membership before Home mounts; this is the person removed while Home is open (every read is a 404).
  if (d.status === 404) return <NotInWorkspace me={me} />;

  return (
    <Shell me={me} ws={ws} tab="Home">
      <div className="flex flex-col gap-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 tabIndex={-1} className={`${PAGE_H1} min-w-0`} data-home-count={count.n ?? "reading"}>
            {homePending ? "Home" : noGoals && (count.n === 0 || count.n === null) && !count.partial ? "No goals here yet" : needsHeading(count.n, count.partial)}
          </h1>
          <LiveMark status={live.status} />
        </header>

        {/* Only on what was read: an unread Home says nothing about goals or apps, so it can't choose a first-run card. */}
        {h?.goals && h.apps && <FirstRun ws={ws} onSeen={reloadAll} onSettled={onFirstRunSettled} me={me.id} hasGoals={h.goals.length > 0} creation={creation} feed={feed} sessions={sessions} changes={c.data ? allCrs : null} />}

        <div className={quietList ? "hidden" : "contents"}>
          <NeedsList key={JSON.stringify([ws, me.id])} ws={ws} me={me.id} selected={selected} onCount={onCount} reloadToken={reloadToken} liveToken={liveToken} onItems={setItems} decided={decided} onOutcomeReported={reloadAll} />
        </div>
        {/* Shown once the Needs list above it has been read (its count is known). The Home read lands a moment before
            the list's own reads, and the link used to appear under the one-line "Reading what needs you…", then drop by
            the height of the list: a click aimed at it could land on a row that had just taken its place. The first-run
            card above both has reads of its own, so the link waits for it as well. */}
        {h?.goal_list_review_due && count.n !== null && (!h.apps || firstRunSettled) && (
          <div data-home-goal-review className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 rounded-(--radius-m) border border-(--line) bg-(--bg-panel) px-4 py-1.5">
            <p className="min-w-0 py-1 text-[14px] text-(--text-2)">Are these still the right goals? Once a month, Align lists goals no agent worked on, measures with no new value and results that were due.</p>
            <Link href={`/app/w/${ws}/goals?review=1#goal-list-review`} className="inline-flex min-h-[44px] w-fit items-center text-[14px] font-medium text-(--accent-text) underline underline-offset-2">
              Review the goal list
            </Link>
          </div>
        )}

        {h && count.n !== null && <BudgetLines ws={ws} crossings={h.budget_crossings} token={reloadToken} />}

        {!h ? (
          <Loading />
        ) : noGoals ? null : (
          <>
            <Since budgetCrossings={h.budget_crossings} ws={ws} me={me.id} apps={h.apps?.items ?? null} onReview={openReview} onRefresh={reloadAll} reloadToken={reloadToken} />
            <GoalLines ws={ws} goals={h.goals} changes={c.data ? allCrs : null} feed={feed.data?.goals ?? null} presence={live.presence} canCreate={role === "owner" || role === "member"} onReview={openReview} />
          </>
        )}
        {h && h.goals !== null && unmeteredNote && (
          <p className="text-[13px] text-(--text-3)" data-home-unmetered-note>
            {unmeteredNote}
          </p>
        )}

        {/* The drawers break words only where needed, so a short label ("Close", "Esc") never splits at 320. */}
        <div className="[overflow-wrap:break-word]">
          {review && (
            <ReviewDrawer
              key={`${route}:${review.choice ?? ""}`}
              ws={ws}
              goal={review.goal}
              id={review.id}
              me={me.id}
              choice={review.choice}
              onPick={(c) => setReview({ goal: review.goal, id: review.id, choice: c })}
              onClose={closeReview}
              onChanged={onDecided}
              after={
                <NextAfterDecision
                  current={selected ?? `cr:${review.id}`}
                  snapshot={reviewKeys}
                  fresh={items}
                  onBack={backToList}
                  onGo={(item) => {
                    // A review opens in this drawer's place; anything else is another page, so the drawer closes first.
                    if (!item.review) closeReview();
                  }}
                />
              }
            />
          )}
        </div>
      </div>
    </Shell>
  );
}
