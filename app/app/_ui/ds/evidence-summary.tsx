"use client";
import { useLayoutEffect, useRef, useState } from "react";
import type { ChangeRequest, Goal } from "../types";
import { changeFacts, deliveryStatement, FACT_WORD, goalFacts, type Delivery, type Fact } from "./evidence-facts.mts";
import { EvidenceLabel } from "./evidence-label";
import { useLiveReload } from "../live";
import { useRead } from "./read";

// EvidenceSummary (LIM-2472 direction 9b5b870f): the one renderer for "the evidence behind this item", so Home's rows,
// the goal lines and the review never say it differently. The facts come from evidence-facts.mts; this file only reads
// what they need and draws them.
//   inline: a list row's evidence, strongest fact first: every chip that fits on the row's first line (measured, so all
//           of them at 1440, one or two at 320), then "+N more" as plain text. A chip is never cut: its icon and word
//           stay together and its detail wraps inside the chip when even one chip is wider than the row. The facts
//           behind "+N more" are in the row's text for screen readers (visually hidden); sighted readers get them on
//           the review and on Work, which say every fact.
//   full:   every fact, each chip with its sentence.
// Reads, only when the caller hasn't passed them: a launched request's GET …/value; a goal's approved requests
// (GET …/goals/<goal>/change-requests?state=approved) for its newest launch, then that launch's …/value.

type ValueRead = Delivery & { goal?: unknown };

export type EvidenceSummaryProps = {
  ws: string;
  variant?: "inline" | "full";
  /** inline: the most chips shown before "+N more" (fewer when they don't fit). Default: as many as fit. */
  max?: number;
  /** false where the page already says a failed delivery read in its own words (the review's state line, Work's
   *  delivery statement), so it isn't said twice. */
  sayUnread?: boolean;
} & (
  | { cr: ChangeRequest; goal?: never; value?: Delivery | null; launched?: never }
  | {
      goal: Goal;
      cr?: never;
      value?: never;
      launched?: { version: number; value: Delivery | null } | null;
      /** Goal lines: omit facts of pure absence (no agent time); a launched version's Not observed delivery stays. */
      quiet?: boolean;
    }
);

function Chip({ f, detail }: { f: Fact; detail?: string }) {
  return <EvidenceLabel kind={f.kind} size="s" detail={detail} />;
}

/** The newest launched version on a goal and its delivery, unless the caller passed it. */
function useGoalLaunch(ws: string, goal: Goal | undefined, skip: boolean) {
  const crs = useRead<{ change_requests: ChangeRequest[] }>(goal && !skip ? `/api/v2/workspaces/${ws}/goals/${goal.id}/change-requests?state=approved` : null);
  const cr = (crs.data?.change_requests ?? []).filter((c) => c.launch === "launched" && c.version).sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0] ?? null;
  const value = useRead<ValueRead>(goal && cr ? `/api/v2/workspaces/${ws}/goals/${goal.id}/change-requests/${cr.id}/value` : null);
  if (skip || !goal) return { launched: undefined, loading: false };
  if (crs.loading) return { launched: undefined, loading: true };
  if (!cr) return { launched: null, loading: false };
  return { launched: { version: cr.version!, value: value.status === 0 ? (value.data ?? null) : null }, loading: value.loading };
}

/** Fits chips on one line: how many of them show before "+N more", re-measured when the row's width changes. */
function useFit(count: number, max: number) {
  const box = useRef<HTMLSpanElement | null>(null);
  const probe = useRef<HTMLSpanElement | null>(null);
  const [shown, setShown] = useState(Math.min(count, max));
  useLayoutEffect(() => {
    const el = box.current;
    const p = probe.current;
    if (!el || !p) return;
    const measure = () => {
      const kids = [...p.children] as HTMLElement[];
      const chips = kids.slice(0, count).map((k) => k.offsetWidth);
      const more = kids[count]?.offsetWidth ?? 0;
      const gap = 6;
      const room = el.clientWidth;
      let k = Math.min(count, max);
      const width = (m: number) => chips.slice(0, m).reduce((s, w) => s + w, 0) + Math.max(0, m - 1) * gap + (m < count ? gap + more : 0);
      // At least the strongest chip, whole: when it and "+N more" don't fit on one line, the count wraps under it.
      while (k > 1 && width(k) > room) k--;
      setShown(k);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count, max]);
  return { box, probe, shown };
}

function Inline({ facts, max, unread }: { facts: Fact[]; max: number; unread: number | null }) {
  const { box, probe, shown } = useFit(facts.length, max);
  const hidden = facts.slice(shown);
  return (
    <span ref={box} data-evidence-summary="inline" className="relative flex w-full min-w-0 flex-wrap items-center gap-1.5 overflow-hidden">
      {facts.slice(0, shown).map((f, i) => (
        <span key={i} className="flex min-w-0 max-w-full">
          <Chip f={f} detail={f.short} />
        </span>
      ))}
      {hidden.length > 0 && (
        <>
          <span aria-hidden="true" data-more={hidden.length} className="shrink-0 text-[12px] whitespace-nowrap text-(--text-3)">
            +{hidden.length} more
          </span>
          <span className="sr-only">Also: {hidden.map((f) => `${FACT_WORD[f.kind]}, ${f.short}`).join("; ")}.</span>
        </>
      )}
      {unread !== null && (
        <span data-delivery-unread className="shrink-0 text-[12px] whitespace-nowrap text-(--text-3)">
          Delivery not read
        </span>
      )}
      {/* The measuring copy: every chip at its natural width and the widest "+N more", never seen or read out. */}
      <span ref={probe} aria-hidden="true" className="invisible absolute top-0 left-0 flex flex-nowrap gap-1.5 whitespace-nowrap">
        {facts.map((f, i) => (
          <span key={i} className="shrink-0">
            <Chip f={f} detail={f.short} />
          </span>
        ))}
        <span className="shrink-0 text-[12px]">+{facts.length} more</span>
      </span>
    </span>
  );
}

function Full({ facts, unread }: { facts: Fact[]; unread: number | null }) {
  return (
    <ul data-evidence-summary="full" className="flex flex-col gap-2">
      {facts.map((f, i) => (
        <li key={i} className="flex min-w-0 flex-col items-start gap-1 text-[14px] sm:flex-row sm:items-baseline sm:gap-2">
          <span className="shrink-0">
            <Chip f={f} />
          </span>
          <span className="min-w-0 text-(--text-2) [overflow-wrap:anywhere]">{f.long}</span>
        </li>
      ))}
      {unread !== null && (
        <li data-delivery-unread className="text-[14px] text-(--text-2)">
          {deliveryStatement(unread, null)}
        </li>
      )}
    </ul>
  );
}

/**
 * A launched request's delivery (GET …/change-requests/<id>/value), read once for a page that shows it twice (the
 * statement and the summary): `undefined` while reading or when the request isn't launched, `null` when the read
 * failed. Pass the result to EvidenceSummary's `value` once it isn't undefined, so the summary doesn't read it again.
 * `live`: read again when an agent's receipt arrives, so the counts never stay behind the page's own list of agents.
 */
export function useDelivery(ws: string, cr: ChangeRequest | null | undefined, live = true): { launched: boolean; value: Delivery | null | undefined } {
  const launched = !!cr && cr.launch === "launched" && !!cr.version;
  const r = useRead<ValueRead>(launched ? `/api/v2/workspaces/${ws}/goals/${cr!.goal.id}/change-requests/${cr!.id}/value` : null);
  const reload = r.reload;
  useLiveReload(ws, ["sessions", "presence"], () => {
    if (live && launched) reload();
  });
  return { launched, value: !launched || r.loading ? undefined : r.status === 0 ? (r.data ?? null) : null };
}

export function EvidenceSummary(props: EvidenceSummaryProps) {
  const { ws, variant = "inline", max = Infinity, sayUnread = true } = props;
  const cr = props.cr;
  const needValue = !!cr && cr.launch === "launched" && !!cr.version && props.value === undefined;
  const value = useRead<ValueRead>(needValue ? `/api/v2/workspaces/${ws}/goals/${cr!.goal.id}/change-requests/${cr!.id}/value` : null);
  const g = useGoalLaunch(ws, props.goal, props.launched !== undefined);

  const loading = (needValue && value.loading) || g.loading;
  if (loading) return <span className="text-[12px] leading-5 text-(--text-3)">Reading evidence…</span>;
  const crValue = cr ? (props.value !== undefined ? props.value : needValue ? (value.status === 0 ? (value.data ?? null) : null) : undefined) : undefined;
  const launched = props.goal ? (props.launched !== undefined ? props.launched : g.launched) : undefined;
  const facts = cr ? changeFacts(cr, crValue) : props.goal ? goalFacts(props.goal, launched, { quiet: props.quiet }) : [];
  // A launched version whose delivery couldn't be read: said in words, never dropped (its facts would otherwise vanish
  // and read as nothing to say). Not an evidence class: Align has the facts, this page couldn't get them.
  const failed = cr ? (cr.launch === "launched" && cr.version && crValue === null ? cr.version : null) : launched && launched.value === null ? launched.version : null;
  const unread = sayUnread ? failed : null;
  if (!facts.length && unread === null) return null;
  return variant === "full" ? <Full facts={facts} unread={unread} /> : <Inline facts={facts} max={max} unread={unread} />;
}
