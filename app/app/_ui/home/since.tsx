"use client";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Timeline, type EvidenceKind, type TimelineEvent } from "../ds";
import { useRead } from "../ds/read";
import { Say } from "../ds/say";
import type { EvidenceClass } from "@/lib/v2/home-core.mts";
import type { SinceEvent } from "@/lib/v2/record";
import { when } from "@/lib/v2/when.mts";

// Home, second section (LIM-2472 ruling 9b5b870f): "Since you last looked". What other people did here since this person's
// last visit on this device: GET …/since (lib/v2/record.ts sinceVisit) reads it from what Align recorded, over every goal,
// and leaves out what this person may not know of; Home's own read adds team budgets that crossed a mark and when each app
// they can see last read the goals. Under the list stands what it covers, so an empty list is never read as more than that.
// Nothing here says what an agent did with a goal.
//
// The last visit is when this person last left this workspace's Home on this device, in any tab (specs/align/
// interface.md, Workspace Home; founder ruling, PR 68 pass 1 item 12). It is kept in this browser only (localStorage),
// so the wording always says "on this device", and written when Home is left (unmounted, or the tab hidden for good),
// so coming back to Home in the same tab compares with when they left it. A reload is not leaving: this tab's baseline
// is held in sessionStorage, so a reload keeps the same list (founder ruling, PR 68 audit Low 1, option A). Only a reload
// of Home counts: any other full page load away and back is leaving (LIM-2513, Mini 0's 03c415a8). While Home stays open, the section asks Home
// to read again at most once a minute and adds what changed. With no earlier visit on this device, it says what the
// list will show rather than inventing a history. Storage can be blocked: every access is guarded, and blocked storage
// reads as a first visit.

export interface SinceBudgetCrossing {
  team: { id: string; name: string }; month: string; threshold: number; observed_at: string; as_of: string;
}

export interface SinceApp {
  id: string;
  name: string;
  last_read_at: string | null;
  evidence_class: EvidenceClass;
}

const EV: Record<EvidenceClass, EvidenceKind> = { delivery_receipt: "receipt", agent_reported: "reported", not_observed: "unobserved" };
const SHOWN = 8;
const key = (ws: string, me: string) => `align.lastVisit:${ws}:${me}`;

function read(store: () => Storage, k: string): string | null {
  try {
    return store().getItem(k);
  } catch {
    return null;
  }
}
function write(store: () => Storage, k: string, v: string) {
  try {
    store().setItem(k, v);
  } catch {
    /* storage blocked: the next visit reads as a first one */
  }
}
function remove(store: () => Storage, k: string) {
  try {
    store().removeItem(k);
  } catch {
    /* storage blocked: nothing was kept */
  }
}

/** Whether this page load is a reload of this very Home: the document's navigation was a reload and its URL is this
 *  page's. Any other full load (a link to /trust and back, a typed URL, back from another site) is not. */
function reloadedHere(): boolean {
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return nav?.type === "reload" && new URL(nav.name).pathname === location.pathname;
  } catch {
    return false;
  }
}
const asSince = (base: string) => (base === "none" || Number.isNaN(Date.parse(base)) ? null : base);

/** The baseline: when this person last left this Home on this device (null for a first visit), read once per mount.
 *  This tab keeps it in sessionStorage, so a reload compares against the same time ("none" for a first visit). Leaving
 *  Home inside the app stores now and drops the tab's baseline; the page unloading stores now for other tabs and later
 *  visits but keeps the tab's baseline, which only a reload of this Home uses (LIM-2513: leaving by any other full page
 *  load is leaving Home). null until read after mount, so the server and first client render agree. */
function useLastVisit(ws: string, me: string): { ready: boolean; since: string | null } {
  const [v, setV] = useState<{ ready: boolean; since: string | null }>({ ready: false, since: null });
  useEffect(() => {
    const k = key(ws, me);
    const kept = reloadedHere() ? read(() => sessionStorage, k) : null;
    const base = kept ?? read(() => localStorage, k) ?? "none";
    write(() => sessionStorage, k, base);
    const t = setTimeout(() => setV({ ready: true, since: asSince(base) }), 0);
    let unloading = false;
    const unload = () => {
      unloading = true;
      write(() => localStorage, k, new Date().toISOString());
    };
    // Back from the browser's back-forward cache: the page is live again and Home was left, so it compares against when
    // it was left (stored on pagehide), and leaving it later is leaving Home.
    const shown = (e: PageTransitionEvent) => {
      unloading = false;
      if (!e.persisted) return;
      const left = read(() => localStorage, k) ?? "none";
      write(() => sessionStorage, k, left);
      setV({ ready: true, since: asSince(left) });
    };
    window.addEventListener("pagehide", unload);
    window.addEventListener("pageshow", shown);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pagehide", unload);
      window.removeEventListener("pageshow", shown);
      if (unloading) return;
      write(() => localStorage, k, new Date().toISOString());
      remove(() => sessionStorage, k);
    };
  }, [ws, me]);
  return v;
}

/** While Home stays open and visible, ask it to read again once a minute; its `reloadToken` brings this section along. */
const REFRESH_MS = 60_000;
function useMinuteTick(onRefresh: (() => void) | undefined) {
  useEffect(() => {
    if (!onRefresh) return;
    const id = setInterval(() => document.visibilityState === "visible" && onRefresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [onRefresh]);
}

/** One time format with the record's timeline: "Nov 5, 12:28 PM", no seconds, no numeric date. */
const stamp = (iso: string) => when(iso);
export const budgetReadTime = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
const after = (iso: string | null | undefined, since: string) => !!iso && iso > since;

export default function Since({
  ws,
  apps,
  me,
  onReview,
  onRefresh,
  reloadToken = 0,
  budgetCrossings,
}: {
  ws: string;
  me: string;
  budgetCrossings?: SinceBudgetCrossing[] | null;
  /** Home reads again (once a minute while open, from this section). */
  onRefresh?: () => void;
  /** Changes whenever Home reads again: after a decision, on a live move, once a minute. */
  reloadToken?: number;
  /** The apps the person can see (GET …/home → apps.items), or null when that read failed. */
  apps: SinceApp[] | null;
  /** Opens a proposal in the review drawer; without it a line links to the proposal's record. */
  onReview?: (goal: string, id: string) => void;
}) {
  const visit = useLastVisit(ws, me);
  const since = visit.since;
  useMinuteTick(onRefresh);
  const told = useRead<{ events: SinceEvent[]; more: boolean; everyones_agents: boolean }>(since ? `/api/v2/workspaces/${ws}/since?at=${encodeURIComponent(since)}` : null);
  const { reload } = told;
  const token = useRef(reloadToken);
  useEffect(() => {
    if (token.current === reloadToken) return;
    token.current = reloadToken;
    reload();
  }, [reloadToken, reload]);
  const [all, setAll] = useState(false);

  const events = useMemo(() => {
    if (!since) return [];
    const out: TimelineEvent[] = (told.data?.events ?? []).map((e) => ({
      id: e.id,
      who: e.actor?.name ?? "Align",
      what: <Say say={e.say} review={e.review} onReview={onReview} />,
      when: e.at,
      source: { kind: "person" },
    }));
    for (const c of budgetCrossings ?? []) {
      if (!after(c.observed_at, since)) continue;
      out.push({ id: `budget:${c.team.id}:${c.month}:${c.threshold}`, who: c.team.name,
        what: `reached ${c.threshold}% of its budget this month, estimated at list price. Read on ${budgetReadTime(c.as_of)}.`,
        when: c.observed_at, source: { kind: "system" }, object: <Link href={`/app/w/${ws}/spend?team=${encodeURIComponent(c.team.id)}&month=${c.month}`} className="text-(--text-1) underline-offset-2 hover:underline">Team budget</Link> });
    }
    for (const a of apps ?? []) {
      if (!after(a.last_read_at, since)) continue;
      out.push({ id: `app:${a.id}`, who: a.name, what: "read the goals", when: a.last_read_at!, source: { kind: EV[a.evidence_class], detail: "last read" } });
    }
    return out.sort((x, y) => y.when.localeCompare(x.when));
  }, [since, told.data, apps, budgetCrossings, ws, onReview]);

  const reading = !!since && !told.data && told.status === 0;
  const missing = [told.status !== 0 && "what people did here", apps === null && "connected apps", budgetCrossings === null && "team budget crossings"].filter(Boolean) as string[];
  const shown = all ? events : events.slice(0, SHOWN);

  return (
    <section aria-labelledby="since-title" className="flex min-w-0 flex-col gap-3" data-since={!visit.ready || reading ? "reading" : since ? events.length : "first"}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="since-title" className="text-[16px] font-semibold text-(--text-1)">
          Since you last looked
        </h2>
        {since && <p className="text-[13px] text-(--text-3)">Since your last visit on this device, {stamp(since)}</p>}
      </div>
      {!visit.ready ? null : !since ? (
        <p className="text-[14px] text-(--text-2)" data-since-first>
          From your next visit on this device, this lists what other people changed while you were away.
        </p>
      ) : (
        <div className="flex flex-col gap-2 rounded-(--radius-m) border border-(--line) bg-(--bg-panel) px-4 py-3">
          {missing.length > 0 && <p className="text-[13px] text-(--text-2)">Align couldn&apos;t read {missing.join(" or ")} just now, so this list may be missing changes.</p>}
          {/* "Nothing changed" only when every source was read; an unread source is no evidence of none. */}
          <Timeline events={shown} empty={missing.length > 0 && !reading ? <></> : <p className="text-[14px] text-(--text-2)">{reading ? "Reading what changed…" : "Nothing changed since your last visit."}</p>} />
          {events.length > SHOWN && (
            <button type="button" onClick={() => setAll((x) => !x)} className="inline-flex min-h-[40px] w-fit items-center text-[14px] text-(--text-2) hover:text-(--text-1) hover:underline max-sm:min-h-[44px]" aria-expanded={all}>
              {all ? "Show fewer" : `Show all ${events.length}`}
            </button>
          )}
          {told.data && (
            <p className="text-[13px] text-(--text-3)" data-since-covers>
              {told.data.more ? "There was more than this list holds: it shows the newest. " : ""}
              This covers what other people did on goals you can see: versions, proposals, target changes, holds, alignments and asks, and budgets you may see.{" "}
              {told.data.everyones_agents ? "It also covers every agent someone stopped or resumed." : "Of agents that were stopped or resumed, it shows only yours."}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
