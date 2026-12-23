"use client";
import Link from "next/link";
import type { BudgetRequestView } from "@/lib/v2/budgets";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EvidenceLabel, NeedAction, NeedList, NeedRow, Segmented, type Delivery, type NextItem } from "../ds";
import { OutcomeForm } from "../expectations";
import type { DueExpectation } from "@/lib/v2/expectations";
import { api, useApi } from "../kit";
import { ConflictNotice, DecisionInbox } from "./decision-inbox";
import { hasReadableSource, readableData, reconcileNeeds } from "./decision-brief.mts";
import { NeedEvidence, needHref } from "./need-context";
import { readValue } from "./value-cache";
import { freshSentence, useFresh } from "../fresh";
import type { Alignment, ChangeRequest, Goal } from "../types";
import { buildNeeds, inPhase, type Unknown, KIND_WORDS, latestLaunches, ORDER_LINE, ORDER_WHY, rankNote, REQ_GOALS_MAX, SENT_GOALS_MAX, type AppLite, type AskLite, type Need, type NeedPhase, type NeedsInput, type RequestLite } from "./needs";

// LIM-2472 Home, section 1: the "Needs you" list (direction LIM-2472 9b5b870f). Four cookie reads, the model in needs.ts,
// and the foundation's NeedList / NeedRow / NeedAction. Filters: Needs you (default), Waiting on others, Done; search over
// what the reads returned. Rows carry only outlined actions; the one filled action lives in the review a row opens. A
// read that failed is named as unknown above the list, never shown as "nothing".

type Groups<T> = { waiting_on_me: T[]; mine: T[]; others: T[] };

const PHASES: { value: NeedPhase; label: string; short: string }[] = [
  { value: "needs_you", label: "Needs you", short: "Needs you" },
  { value: "waiting_on_others", label: "Waiting on others", short: "Waiting" },
  { value: "done", label: "Done", short: "Done" },
];

/** True below 400px, so the phase filter stays on one line at 320. Null until mounted (server and first render agree). */
export function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 399px)");
    const on = () => setNarrow(mq.matches);
    const t = setTimeout(on, 0);
    mq.addEventListener("change", on);
    return () => {
      clearTimeout(t);
      mq.removeEventListener("change", on);
    };
  }, []);
  return narrow;
}

/** How long a row has waited, from its `since` time. */
export function waited(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** REQ: the requests to agents on up to REQ_GOALS_MAX active goals this person reads, their own goals first, read in
 *  parallel. `unchecked` counts the active goals past the cap (deliberate); `failed` counts goals whose read failed,
 *  which makes "requests to agents" unknown like any unread source. `groups` is null when the goals couldn't be read. */
function useRequestsToAgents(W: string, me: string, goals: Goal[] | null, failed: boolean) {
  const [state, setState] = useState<{ key: string; groups: NonNullable<NeedsInput["requests"]>; unchecked: number; failed: number } | null>(null);
  const list = useMemo(
    () => (goals ? goals.filter((g) => g.status === "active").sort((a, b) => Number(b.owner.id === me) - Number(a.owner.id === me) || a.id.localeCompare(b.id)) : null),
    [goals, me],
  );
  const key = list ? JSON.stringify([W, me, list.map((g) => g.id)]) : null;
  useEffect(() => {
    if (!list || key === null) return;
    let live = true;
    const pick = list.slice(0, REQ_GOALS_MAX);
    void Promise.all(pick.map((g) => api<{ requests: RequestLite[] }>(`${W}/goals/${g.id}/requests`).then((r) => ({ goal: { id: g.id, title: g.title }, requests: r.requests }), () => null))).then((res) => {
      if (!live) return;
      const ok = res.filter((x): x is NonNullable<typeof x> => !!x);
      setState({ key, groups: ok, unchecked: list.length - pick.length, failed: res.length - ok.length });
    });
    return () => {
      live = false;
    };
  }, [W, list, key]);
  if (failed) return { groups: null, unchecked: 0, failed: 0, loading: false };
  const ready = state && state.key === key;
  return { groups: ready ? state.groups : undefined, unchecked: ready ? state.unchecked : 0, failed: ready ? state.failed : 0, loading: !ready };
}

/** The value read's delivery fields (ds/evidence-facts.mts Delivery): sessions with receipts, and apps sent the version. */
type ValueLite = Delivery;

/** SENT: for the latest launch on up to SENT_GOALS_MAX goals (newest first), the value read's list of apps Align sent
 *  that version. `values` keeps each read for the rows' evidence summaries, so a row and the review never disagree.
 *  Launches past the cap are `unchecked` (deliberate); a value read that fails is `failed`, which makes "what Align
 *  sent apps" unknown like any unread source. */
function useSends(ws: string, crs: ChangeRequest[] | null, failed: boolean) {
  const launches = useMemo(() => (crs ? latestLaunches(crs) : null), [crs]);
  const key = launches ? JSON.stringify([ws, launches.map((c) => [c.id, c.version, c.goal.version])]) : null;
  const [state, setState] = useState<{ key: string; sends: NonNullable<NeedsInput["sends"]>; values: Map<string, ValueLite>; unchecked: number; failed: number } | null>(null);
  useEffect(() => {
    if (!launches || key === null) return;
    let live = true;
    const pick = launches.slice(0, SENT_GOALS_MAX);
    // Through Home's shared cache (value-cache.ts): one read per launch per page, shared with the goal lines. A read that
    // failed comes back null and counts as failed (unknown), never as "nothing sent".
    void Promise.all(pick.map((c) => readValue(ws, c.goal.id, c.id).then((v) => (v ? { c, v } : null)))).then((res) => {
      if (!live) return;
      const ok = res.filter((x): x is NonNullable<typeof x> => !!x);
      setState({
        key,
        sends: ok.map(({ c, v }) => ({ goal: { id: c.goal.id, title: c.goal.title }, cr: c.id, version: c.version!, launched_at: c.launch_decided_at!, apps: v.apps?.items ?? [], current_version: c.goal.version })),
        values: new Map(ok.map(({ c, v }) => [c.id, v])),
        unchecked: launches.length - pick.length,
        failed: res.length - ok.length,
      });
    });
    return () => {
      live = false;
    };
  }, [ws, launches, key]);
  if (failed) return { sends: null, values: new Map<string, ValueLite>(), unchecked: 0, failed: 0, loading: false };
  const ready = state && state.key === key;
  return { sends: ready ? state.sends : undefined, values: ready ? state.values : new Map<string, ValueLite>(), unchecked: ready ? state.unchecked : 0, failed: ready ? state.failed : 0, loading: !ready };
}

/** "a", "a and b", "a, b and c". */
const listWords = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Search shows only when a phase has more rows than this. */
const SEARCH_FROM = 8;

/** Declined requests this person has opened, per workspace and person, in this browser's local storage only: a
 *  declined request comes back to its requester's Home until they open it (founder ruling, LIM-2472 eaa5cf92). Across
 *  devices it needs a server field (on Sean's list). Storage blocked: nothing is remembered, so it keeps coming back. */
function useDeclinedSeen(ws: string, me: string) {
  const key = `align.declinedSeen:${ws}:${me}`;
  const [seen, setSeen] = useState<Set<string> | null>(null);
  useEffect(() => {
    let ids: string[] = [];
    try {
      ids = JSON.parse(localStorage.getItem(key) ?? "[]") as string[];
    } catch {
      /* storage blocked or unreadable */
    }
    const t = setTimeout(() => setSeen(new Set(Array.isArray(ids) ? ids : [])), 0);
    return () => clearTimeout(t);
  }, [key]);
  const mark = useCallback(
    (id: string) =>
      setSeen((prev) => {
        if (prev?.has(id)) return prev;
        const next = new Set(prev ?? []);
        next.add(id);
        try {
          localStorage.setItem(key, JSON.stringify([...next].slice(-200)));
        } catch {
          /* storage blocked */
        }
        return next;
      }),
    [key],
  );
  return { seen, mark };
}

export function NeedsList({
  ws,
  me,
  selected,
  reviewBase = "",
  onCount,
  reloadToken = 0,
  onItems,
  decided,
  onOutcomeReported,
  liveToken = 0,
}: {
  ws: string;
  me: string;
  selected?: string | null;
  reviewBase?: string;
  /** The number of Needs-you rows (never notices, other phases or the search's filter); null while any read is in
   *  flight and when nothing is readable, so a page never prints "Nothing needs you" for a non-member. `partial` is
   *  true when a source couldn't be read: then `n` is only a lower bound, and 0 must not read as "nothing". */
  onCount?: (n: number | null, partial: boolean) => void;
  /** Change it to read everything again in place (after a decision): the list keeps its filter, search and any decided
   *  rows, which a remount would lose. */
  reloadToken?: number;
  /** The Needs-you rows as "Next" items (ds/next-core.mts), in this list's own order: undefined while a read after
   *  `reloadToken` is still in flight, null when a source couldn't be read (no Next is guessed from a partial list). */
  onItems?: (items: NextItem[] | null | undefined) => void;
  /** Rows decided on this page (keys): when one leaves Needs you it stays in place, greyed, until the filter changes. */
  decided?: ReadonlySet<string>;
  onOutcomeReported: () => void;
  /** Bumped together with `reloadToken` when the read is for a move on the workspace's live stream: the rows that read
   *  adds or changes are marked "New" or "Changed just now" for a moment (LIM-2516). */
  liveToken?: number;
}) {
  const W = `/api/v2/workspaces/${ws}`;
  const cr = useApi<Groups<ChangeRequest>>(`${W}/change-requests`);
  const asks = useApi<{ asks: AskLite[] }>(`${W}/asks?state=open,accepted,done,declined`);
  const al = useApi<Groups<Alignment>>(`${W}/alignments`);
  const home = useApi<{ outcomes: { waiting_on_me: DueExpectation[] } | null; apps: { items: AppLite[] } | null; budget_requests: { waiting_on_me: BudgetRequestView[]; mine: BudgetRequestView[]; next_cursor: string | null } | null }>(`${W}/home`);
  const goals = useApi<{ goals: Goal[] }>(`${W}/goals`);
  // The approver rule's other read: this workspace's role and the teams this person leads.
  const wsList = useApi<{ workspaces: { id: string; role: "owner" | "member" | "viewer"; teams: { id: string; role: "lead" | "member" }[] }[] }>("/api/v2/workspaces");
  const [brief, setBrief] = useState(false);
  const changes = readableData(cr);
  const goalData = readableData(goals);
  const askData = readableData(asks);
  const alignmentData = readableData(al);
  const summary = readableData(home);
  const reqs = useRequestsToAgents(W, me, goalData?.goals ?? null, !!goals.error);
  const crList = useMemo(() => (changes ? [...changes.waiting_on_me, ...changes.mine, ...changes.others] : null), [changes]);
  const sent = useSends(ws, crList, !!cr.error);
  const [phase, setPhase] = useState<NeedPhase>("needs_you");
  const narrow = useNarrow();
  // Read everything again in place when the page says so; until the change requests come back, Next waits.
  const [awaiting, setAwaiting] = useState<{ token: number; data: unknown; err: string | null } | null>(null);
  const reloaders = useRef([cr.reload, asks.reload, al.reload, home.reload, goals.reload, wsList.reload]);
  useEffect(() => {
    reloaders.current = [cr.reload, asks.reload, al.reload, home.reload, goals.reload, wsList.reload];
  });
  const crRef = useRef({ data: cr.data as unknown, err: cr.error });
  useEffect(() => {
    crRef.current = { data: cr.data, err: cr.error };
  });
  useEffect(() => {
    if (!reloadToken) return;
    const t = setTimeout(() => setAwaiting({ token: reloadToken, data: crRef.current.data, err: crRef.current.err }), 0);
    for (const r of reloaders.current) r();
    return () => clearTimeout(t);
  }, [reloadToken]);
  const reread = !awaiting || cr.data !== awaiting.data || (cr.error !== null && cr.error !== awaiting.err);
  const [q, setQ] = useState("");

  const declined = useDeclinedSeen(ws, me);
  const router = useRouter();
  const activeGoals = useMemo(() => (goalData ? new Set(goalData.goals.filter((g) => g.status === "active").map((g) => g.id)) : null), [goalData]);
  const loading = [cr, asks, al, home, goals, wsList].some((r) => r.loading && !r.data && !r.error) || reqs.loading || sent.loading || declined.seen === null;
  const wsRow = readableData(wsList)?.workspaces.find((w) => w.id === ws) ?? null;
  const approver = useMemo(
    () => ({
      role: wsRow?.role ?? null,
      leads: wsRow ? wsRow.teams.filter((t) => t.role === "lead").map((t) => t.id) : null,
      goals: goalData?.goals ?? null,
    }),
    [wsRow, goalData],
  );
  const { rows: ranked, unknown: unreadSources, notices, order, orderFallback, readable } = useMemo(
    () => {
      const input: NeedsInput = {
        ws,
        me,
        crs: crList,
        asks: askData?.asks ?? null,
        alignments: alignmentData ? [...alignmentData.waiting_on_me, ...alignmentData.mine, ...alignmentData.others] : null,
        apps: summary?.apps?.items ?? null,
        outcomes: summary?.outcomes?.waiting_on_me ?? null,
        budgets: summary?.budget_requests ? [...summary.budget_requests.waiting_on_me, ...summary.budget_requests.mine] : null,
        requests: reqs.groups,
        sends: sent.sends,
        approver,
        declinedSeen: declined.seen ?? undefined,
        activeGoals,
      };
      return { ...buildNeeds(input), readable: hasReadableSource(input, reqs.failed) };
    },
    [ws, me, crList, askData, alignmentData, summary, reqs.groups, reqs.failed, sent.sends, approver, declined.seen, activeGoals],
  );
  const { rows, conflicts } = useMemo(() => reconcileNeeds(ranked), [ranked]);
  // Opening a returned declined request's review marks it seen, so it leaves Needs you (into Done) on the next read.
  const markSeen = declined.mark;
  useEffect(() => {
    const row = selected ? rows.find((r) => r.key === selected && r.word === "Declined" && r.phase === "needs_you") : null;
    if (row?.cr) markSeen(row.cr.id);
  }, [selected, rows, markSeen]);
  // A failed per-goal read is an unread source like any other (amber line, lower-bound counts, partial); only the
  // deliberate cap has a separate scope note. Neither allows an exact count.
  const unknown: Unknown[] = [...unreadSources, ...(sent.failed ? (["deliveries to apps"] as const) : []), ...(reqs.failed ? (["requests to agents"] as const) : [])].filter((x, i, a) => a.indexOf(x) === i);
  const capped = reqs.unchecked + sent.unchecked;
  // A row decided here stays in place, greyed, until the filter changes (founder ruling): captured when the page marks it
  // decided, from the rows as they were, and dropped when the phase changes.
  const [stuck, setStuck] = useState<Map<string, { row: Need; index: number }>>(new Map());
  const currentRows = useMemo(() => rows.filter((r) => r.kind !== "outcome" || !stuck.has(r.key)), [rows, stuck]);
  const counts = Object.fromEntries(PHASES.map((p) => [p.value, inPhase(currentRows, p.value).length])) as Record<NeedPhase, number>;
  const needsNow = useMemo(() => inPhase(currentRows, "needs_you"), [currentRows]);
  const lastNeeds = useRef(needsNow);
  useEffect(() => {
    if (!decided?.size) return;
    const add = [...decided].filter((k) => !stuck.has(k)).map((k) => [k, lastNeeds.current.findIndex((r) => r.key === k)] as const).filter(([, i]) => i >= 0);
    if (!add.length) return;
    const t = setTimeout(() => setStuck((m) => new Map([...m, ...add.map(([k, i]) => [k, { row: lastNeeds.current[i]!, index: i }] as const)])), 0);
    return () => clearTimeout(t);
  }, [decided, stuck]);
  useEffect(() => {
    if (!awaiting || reread) lastNeeds.current = needsNow;
  });
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list: (Need & { stuck?: boolean })[] = inPhase(currentRows, phase).filter((n) => !needle || [n.goal?.title, n.cause, n.quote, n.who, KIND_WORDS[n.kind]].join(" ").toLowerCase().includes(needle));
    if (phase === "needs_you" && !needle && !cr.error && !home.error && !conflicts)
      for (const [k, { row, index }] of [...stuck].sort((a, b) => a[1].index - b[1].index)) if (!list.some((r) => r.key === k)) list.splice(Math.min(index, list.length), 0, { ...row, stuck: true });
    return list;
  }, [currentRows, phase, q, stuck, cr.error, home.error, conflicts]);

  // Every read refused or failed (a signed-in non-member gets 404 on all of them): say so, never "Nothing needs you".
  const unreadable = !loading && !readable;
  const needCount = loading || unreadable ? null : counts.needs_you;
  const partial = !loading && (conflicts > 0 || unknown.length > 0 || capped > 0 || !!summary?.budget_requests?.next_cursor);
  // Called only when the number changes; the latest callback is kept in a ref so a new function identity doesn't re-fire.
  const items = useMemo<NextItem[] | null | undefined>(() => {
    if (loading || !reread || reqs.loading || sent.loading) return undefined;
    if (partial || cr.error) return null;
    return needsNow.map((n) => ({ key: n.key, kind: n.word, title: n.goal?.title ?? n.cause, waited: n.since ? waited(n.since.at) : undefined, href: needHref(ws, n, reviewBase), review: !!n.review, actionable: !!n.action && n.tone !== "held" }));
  }, [loading, reread, reqs.loading, sent.loading, partial, cr.error, needsNow, ws, reviewBase]);
  // What a live re-read added or changed. The rows are handed over only once every read has landed, and useFresh keeps
  // comparing while the list's reads arrive one after another, so a half-read list marks nothing wrongly. A source that couldn't be read
  // drops its rows here, so nothing is compared until it can be: they would all come back as "New".
  const settled = !loading && reread && !reqs.loading && !sent.loading && !conflicts && !unknown.length;
  const fresh = useFresh(settled ? rows : undefined, (n) => n.key, (n) => `${n.phase}|${n.word}|${n.action?.label ?? ""}`);
  const { arm } = fresh;
  useEffect(() => {
    if (liveToken) arm();
  }, [liveToken, arm]);
  // One sentence per live re-read: what newly needs this person first, then the rest by count.
  const freshSaid = useMemo(() => {
    if (!fresh.said) return "";
    const needs = new Map([...fresh.said.marks].filter(([k, v]) => v === "new" && rows.some((r) => r.key === k && r.phase === "needs_you")));
    const rest = new Map([...fresh.said.marks].filter(([k]) => !needs.has(k)));
    return [
      freshSentence(needs, (n) => `${n} new ${n === 1 ? "thing needs" : "things need"} you.`, () => ""),
      freshSentence(rest, (n) => `${n} new ${n === 1 ? "item" : "items"} in this list.`, (n) => `${n} ${n === 1 ? "item" : "items"} changed just now.`),
    ]
      .filter(Boolean)
      .join(" ");
  }, [fresh.said, rows]);
  const itemsCb = useRef(onItems);
  useEffect(() => {
    itemsCb.current = onItems;
  }, [onItems]);
  useEffect(() => {
    itemsCb.current?.(items);
  }, [items]);
  const countCb = useRef(onCount);
  useEffect(() => {
    countCb.current = onCount;
  }, [onCount]);
  useEffect(() => {
    countCb.current?.(needCount, partial);
  }, [needCount, partial]);
  if (unreadable)
    return (
      <section id="decision-inbox-title" tabIndex={-1} aria-label="Needs you" data-needs="unreadable" className="flex min-w-0 flex-col gap-2">
        <p role="status" className="rounded-(--radius-m) border border-(--line) bg-(--bg-panel) px-3 py-2.5 text-[14px] text-(--text-2)">
          Align couldn&apos;t read this workspace for you, so what needs you here is unknown. If you aren&apos;t a member, ask a workspace owner for an invite.
        </p>
      </section>
    );

  return (
    <section aria-labelledby="decision-inbox-title" data-needs="list" className="@container/needs flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="decision-inbox-title" tabIndex={-1} className="text-lg font-semibold text-(--text-1)">Decision inbox</h2>
        <NeedAction onClick={() => setBrief(!brief)}>{brief ? "Show full inbox" : "Show brief"}</NeedAction>
      </div>
      {/* Keyed by the re-read, so two re-reads that say the same words are both announced. */}
      <p className="sr-only" aria-live="polite" data-needs-fresh>
        {fresh.said && freshSaid && <span key={fresh.said.id}>{freshSaid}</span>}
      </p>
      <div hidden={brief} className="flex min-w-0 flex-wrap items-end gap-2">
        <Segmented
          label="Show"
          hideLabel
          size="s"
          // With a source unread, a count is a lower bound ("2+"), and a zero is unknown ("?"), never a bare 0.
          options={PHASES.map((p) => ({ value: p.value, label: loading ? (narrow ? p.short : p.label) : `${narrow ? p.short : p.label} ${partial ? (counts[p.value] ? `${counts[p.value]}+` : "?") : counts[p.value]}` }))}
          value={phase}
          onChange={(v) => {
            setPhase(v);
            setQ("");
            setStuck(new Map());
          }}
        />
        {!loading && (counts[phase] > SEARCH_FROM || q.length > 0) && (
          <label className="flex min-w-[200px] flex-1 sm:max-w-[320px]">
            <span className="sr-only">Search what needs you</span>
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search"
              className="min-h-[36px] w-full rounded-(--radius-s) border border-(--edge) bg-(--bg-inset) px-3 text-[14px] text-(--text-1) placeholder:text-(--text-3) max-sm:min-h-[44px]"
            />
          </label>
        )}
      </div>
      {summary?.budget_requests?.next_cursor && <Link href={`/app/w/${ws}/requests`} className="min-h-[44px] text-(--accent-text) underline">More budget requests are available on Requests.</Link>}
      {capped > 0 && !loading && (
        // What WAS checked, then what wasn't: a statement of scope, not an alarm.
        <p data-needs-capped className="mt-1 mb-1.5 px-1 text-[12px] text-(--text-3)">
          {reqs.unchecked ? `Checked ${REQ_GOALS_MAX} goals for requests to agents, yours first; ${reqs.unchecked} more not checked. ` : ""}
          {sent.unchecked ? `Checked the ${SENT_GOALS_MAX} most recent launches for what Align sent apps; ${sent.unchecked} more not checked.` : ""}
        </p>
      )}
      {!loading && conflicts > 0 && <ConflictNotice count={conflicts} />}
      {unknown.length > 0 && !loading && (
        <p role="status" data-needs-partial className="rounded-(--radius-s) border border-(--st-retry)/50 bg-(--st-retry-soft) px-3 py-2 text-[13px] text-(--text-1)">
          Align couldn&apos;t read {listWords(unknown.map((u) => `the ${u}`))} just now, so this list may be missing items and its counts are at least what you see. Reload to try again.
        </p>
      )}
      {loading ? (
        <p className="text-[14px] text-(--text-2)" data-needs-loading>
          {sent.loading && !reqs.loading ? "Checking what Align sent…" : "Reading what needs you…"}
        </p>
      ) : brief ? (
        <DecisionInbox
          ws={ws}
          rows={currentRows}
          handled={reread ? undefined : decided}
          partial={partial}
          orderFallback={orderFallback}
          values={sent.values}
          reviewBase={reviewBase}
          selected={selected}
          fresh={fresh.marks}
        />
      ) : (
        <NeedList
          rankNote={
            shown.length < 2 ? undefined :
            <details data-rank-note>
              <summary className="inline-flex min-h-[44px] cursor-pointer items-center gap-1">
                <span data-rank-order={order}>{ORDER_LINE[order]}</span>{" "}
                <span className="text-(--text-2) underline underline-offset-4 hover:text-(--text-1)">How it&apos;s ranked</span>
                <span aria-hidden="true">▾</span>
              </summary>
              <p className="pb-1">{rankNote(reqs.unchecked, sent.unchecked, order)}</p>
              <p className="pb-1">
                {orderFallback ? "Align couldn't read what says whether you approve on a goal here, so this is the approvers' order, which leaves nothing out. " : ""}
                {ORDER_WHY[order]}
              </p>
            </details>
          }
          // No empty line when a read failed (the amber line says what is unknown) or in Needs you (the page's heading
          // says the count once).
          empty={partial ? null : q ? `Nothing here mentions "${q}".` : phase === "needs_you" ? null : phase === "waiting_on_others" ? "Nothing you're part of is waiting on someone else." : "Nothing decided yet."}
        >
          {shown.map((n) =>
            n.stuck ? (
              <NeedRow
                key={n.key}
                kind={n.outcome ? "Outcome reported" : "Decided"}
                tone="draft"
                title={<span className="text-(--text-3)">{n.goal?.title ?? n.cause}</span>}
                sub={n.outcome ? `${n.cause} · You reported the outcome.` : "You decided this just now. It leaves Needs you when you change the filter."}
                evidence={n.outcome ? <EvidenceLabel kind="self" size="s" /> : undefined}
                wrapText={!!n.outcome}
                href={needHref(ws, n, reviewBase)}
              />
            ) : (
            <NeedRow
              key={n.key}
              kind={n.word}
              fresh={fresh.marks.get(n.key)}
              tone={n.tone}
              title={n.goal?.title ?? n.cause}
              sub={n.goal ? (n.who ? `${n.cause} · ${n.who}` : n.cause) : (n.who ?? undefined)}
              waited={n.outcome
                ? n.outcome.days_due === 0 ? "Due today" : `${n.outcome.days_due} ${n.outcome.days_due === 1 ? "day" : "days"} overdue`
                : n.since ? waited(n.since.at) : "time not recorded"}
              waitedLabel={n.outcome ? "" : undefined}
              wrapText={!!n.outcome}
              evidence={<NeedEvidence ws={ws} need={n} values={sent.values} />}
              action={
                n.outcome ? (
                  <OutcomeForm ws={ws} goal={n.outcome.goal.id} request={n.outcome.change_request_id} onAnswered={() => {
                    const index = needsNow.findIndex((row) => row.key === n.key);
                    setStuck((m) => new Map(m).set(n.key, { row: n, index }));
                    onOutcomeReported();
                  }} />
                ) : n.action?.opens === "goal" && n.goal ? (
                  // Propose again: on the goal page, where a change is proposed; opening it marks the decline as seen.
                  // TODO(LIM-2472 r2): once r2-shell's "Propose a change" drawer is on this branch, open it with this
                  // goal pre-filled instead of navigating to the goal page.
                  <NeedAction
                    onClick={() => {
                      declined.mark(n.cr!.id);
                      router.push(`/app/w/${ws}/goals/${n.goal!.id}#change-requests`);
                    }}
                  >
                    {n.action.label}
                  </NeedAction>
                ) : n.action ? (
                  <NeedAction href={needHref(ws, n, reviewBase)}>{n.action.label}</NeedAction>
                ) : undefined
              }
              href={needHref(ws, n, reviewBase)}
              selected={!!selected && n.key === selected}
            />
            ),
          )}
        </NeedList>
      )}
      {!loading && notices.length > 0 && (
        <p data-needs-notice className="px-1 text-[12px] text-(--text-3)">
          Align has recorded no goal read from {notices[0]!.app.name}
          {notices[0]!.connected_by.id === me ? "" : ` (connected by ${notices[0]!.connected_by.name})`}
          {notices.length > 1 ? ` or ${notices.length - 1} other app${notices.length === 2 ? "" : "s"}` : ""}.
          {/* On its own line, so its 44px target never stretches the sentence's line. */}
          <Link href={`/app/w/${ws}/apps`} className="flex w-fit items-center whitespace-nowrap text-(--text-2) underline underline-offset-4 hover:text-(--text-1) max-sm:min-h-[44px]">
            See apps
          </Link>
        </p>
      )}
    </section>
  );
}
