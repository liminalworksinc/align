"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useGoalTitles } from "../goal-titles";
import { api, ApiError } from "../kit";
import type { ChangeRequest } from "../types";
import { Compare } from "./compare";
import { DECISION_LINK, DecisionLinks } from "./decision-links";
import { EmptyState } from "./empty-state";
import { EvidenceLabel } from "./evidence-label";
import { Panel } from "./panel";
import { ReviewActions, ReviewBody } from "./review";
import { useDelivery } from "./evidence-summary";
import { useRead } from "./read";
import { useLiveReload } from "../live";
import type { RecordKind } from "@/lib/v2/record";
import { auditEvents, changeRequestEvents, deliveryEvent, KIND_WORDS, type AuditRow, type RecordEvent } from "./record-events";
import { Say } from "./say";
import { Segmented } from "./segmented";
import { StatusPill, type StatusKind } from "./status-pill";
import { Timeline, type TimelineEvent, type TimelineSource } from "./timeline";

// The decision record as an inspectable timeline (LIM-2472 workstream S, item 1). Body only, no shell: A's and B's
// shells wrap it, and both link here (/app/w/<ws>/record, ?cr=<id> or ?goal=<id> to narrow it). Reads:
//  - GET …/change-requests (every member): the change requests on goals the reader can read, each with its revisions,
//    evidence, decision and launch decision;
//  - GET …/audit (workspace owners; a 403 for anyone else, said as such): the workspace's audit rows, PAGE at a time,
//    each with its sentence, narrowed by the server to who and what the reader picks: both choices come from the whole
//    record, not from the rows read so far. The change requests' own events join the page they fall in, so the list never
//    has a gap.
// Only events Align recorded; the source of each is said as far as Align records it (record-events.ts).

/** Events shown at a time. */
const PAGE = 50;
/** One request's or one goal's record reads the audit log only for a time the request doesn't carry. */
const SCOPED_ROWS = 200;

const FIELD = "min-h-[36px] max-sm:min-h-[44px] rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-2.5 text-[14px] text-(--text-1) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)";

const SUMMARY =
  "inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 text-[14px] font-medium text-(--accent-text) underline-offset-2 hover:underline max-sm:min-h-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) [&::-webkit-details-marker]:hidden before:content-['+'] before:inline-block before:w-3 before:font-mono group-open:before:content-['-']";

const TONE_STATUS: Partial<Record<NonNullable<RecordEvent["tone"]>, StatusKind>> = {
  pending: "pending",
  approved: "approved",
  launched: "launched",
  declined: "declined",
};

function source(e: RecordEvent): TimelineSource {
  if (e.evidence) return { kind: e.evidence, detail: e.evidence === "receipt" ? "Align recorded it" : "nothing recorded yet" };
  if (e.source === "align") return { kind: "system" };
  if (e.source === "app") return { kind: "reported", detail: "connected app via MCP" };
  // A person's evidence link is Self-reported (reported_as on the request read), the fourth evidence class.
  if (e.link?.reported === "self-reported") return { kind: "self" };
  if (e.source === "device") return { kind: "reported", detail: "align CLI" };
  return { kind: "person" };
}

/** The card's detail, or null when there is none (the Timeline draws a box for any detail it gets). */
/** `openCompare`: the before/after tables start open (the workspace-wide record); closed when a ReviewBody for the same
 *  request is on the page, so its table isn't shown three times (open on click). */
/** `ws`: given outside a single request's page, for the proposal's links to its review and its goal's work. */
function detail(e: RecordEvent, titleOf: (id: string) => string, openCompare: boolean, ws?: string): ReactNode {
  const parts: ReactNode[] = [];
  if (e.noTime)
    parts.push(
      <p key="t" className="text-[13px] text-(--text-3)">
        Time not recorded in what you can read: the proposal doesn&apos;t carry it, and the audit log that does is for workspace owners.
      </p>,
    );
  // Only when there are counts to qualify; a failed read says so in the event itself.
  if (e.asOfNow && e.evidence)
    parts.push(
      <p key="now" className="text-[13px] text-(--text-3)">
        As Align has it now: counts, with no time for each receipt.
      </p>,
    );
  if (e.timeNote)
    parts.push(
      <p key="tn" className="text-[13px] text-(--text-3)">
        {e.timeNote}
      </p>,
    );
  if (e.quote)
    parts.push(
      <blockquote key="q" dir="auto" className="border-s-2 border-(--line-strong) ps-3 text-[14px] text-(--text-1) [overflow-wrap:anywhere]">
        {e.quote}
      </blockquote>,
    );
  if (e.link)
    parts.push(
      <p key="l" className="flex flex-wrap items-center gap-2 text-[14px]">
        {e.link.reported === "agent-reported" ? <EvidenceLabel kind="reported" size="s" /> : <EvidenceLabel kind="self" size="s" />}
        <a href={e.link.url} target="_blank" rel="noopener noreferrer" className="max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center text-(--accent-text) underline underline-offset-2 [overflow-wrap:anywhere]">
          {e.link.label || e.link.url}
        </a>
        <span className="text-[13px] text-(--text-3)">Align doesn&apos;t verify links.</span>
      </p>,
    );
  if (e.compare)
    parts.push(
      <details key="c" className="group" open={openCompare || undefined}>
        <summary className={SUMMARY}>
          {e.kind === "counter" ? "What this revision changed" : "What the plan was and what it would become"}
        </summary>
        <div className="mt-2">
          <Compare before={e.compare.before} after={e.compare.after} beforeLabel={e.compare.beforeLabel} afterLabel={e.compare.afterLabel} titleOf={titleOf} />
        </div>
      </details>,
    );
  if (e.kind === "decision" && e.cr?.state === "approved") {
    const cr = e.cr;
    parts.push(
      <details key="d" className="group" open={openCompare || undefined}>
        <summary className={SUMMARY}>What the plan was and what it became</summary>
        <div className="mt-2">
          <Compare before={cr.diff.before} after={cr.diff.after} hidden={cr.diff.hidden_depends_on ?? null} beforeLabel={`Version ${cr.base_version}`} afterLabel={cr.version ? `Version ${cr.version}` : "Approved"} titleOf={titleOf} />
        </div>
      </details>,
    );
    if (cr.launch === "pending" || cr.launch === "not_yet")
      parts.push(
        <p key="l" className="text-[13px] text-(--text-2)">
          Approval is not launch: {cr.launch === "not_yet" ? "someone who can launch it put that off." : "the launch decision hasn't been made."}
        </p>,
      );
    if (cr.approved_without_evidence) parts.push(<p key="ne" className="text-[13px] text-(--text-2)">Approved without evidence.</p>);
  }
  // Workspace and goal scope: from a request's proposal, one click to its review and to the work on its goal.
  if (ws && e.kind === "proposal" && e.cr) parts.push(<DecisionLinks key="dl" ws={ws} goalId={e.cr.goal.id} crId={e.cr.id} here="record" />);
  return parts.length ? <div className="flex flex-col gap-2">{parts}</div> : null;
}

type Order = "newest" | "oldest";

interface AuditPages {
  rows: AuditRow[];
  /** The cursor of the next page, null at the end of the record. */
  next: number | null;
  /** 0 while loading or after success; the status of a refusal, or 1 for a network failure. */
  status: number;
  message: string | null;
  loading: boolean;
  /** The next page didn't come: said at the button that asks for it, and what was read stays. */
  moreFailed: boolean;
}
const NO_PAGES: AuditPages = { rows: [], next: null, status: 0, message: null, loading: true, moreFailed: false };

/** The audit log, `limit` rows at a time in the order asked for, narrowed to one person or kind ("all": not); `more` adds
 *  the next page. `holds`: who and which kinds the whole record holds. */
function useAudit(ws: string, order: Order, limit: number, actor: string, kind: string) {
  const base = `/api/v2/workspaces/${ws}/audit?`;
  const [s, set] = useState<AuditPages & { path: string | null }>({ ...NO_PAGES, path: null });
  const [holds, setHolds] = useState<{ actors: AuditRow["actor"][]; kinds: RecordKind[] } | null>(null);
  // Refused once (not a workspace owner), it is not asked again for each choice.
  const refused = s.status === 403 && s.path?.startsWith(base) ? s.path : null;
  const path = refused ?? `${base}order=${order}&limit=${limit}${actor === "all" ? "" : `&actor=${encodeURIComponent(actor)}`}${kind === "all" ? "" : `&kind=${kind}`}`;
  const asked = useRef(path);
  const read = useCallback(
    async (cursor: number | null, from = path) => {
      try {
        const d = await api<{ audit: AuditRow[]; next: number | null; holds?: { actors: AuditRow["actor"][]; kinds: RecordKind[] } }>(cursor === null ? from : `${from}&cursor=${cursor}`);
        if (asked.current !== path) return; // the choices changed meanwhile
        if (d.holds) setHolds(d.holds);
        // A page that comes back twice adds nothing.
        set((p) => (cursor !== null && p.next !== cursor ? p : { ...NO_PAGES, path, rows: cursor !== null ? [...p.rows, ...d.audit] : d.audit, next: d.next, loading: false }));
      } catch (e) {
        if (asked.current !== path) return;
        const status = e instanceof ApiError ? e.status : 1;
        set((p) => {
          if (cursor !== null) return { ...p, loading: false, moreFailed: true };
          // Read again and not answered for a moment: what is on screen stays.
          if (p.path === path && p.rows.length && (status === 1 || status >= 500)) return p;
          return { ...NO_PAGES, path, status, message: (e as Error).message, loading: false };
        });
      }
    },
    [path],
  );
  useEffect(() => {
    asked.current = path;
    void read(null);
  }, [path, read]);
  const now = s.path === path ? s : NO_PAGES;
  const more = () => {
    if (now.next === null || now.loading) return;
    set((p) => ({ ...p, loading: true, moreFailed: false }));
    void read(now.next);
  };
  /** Read again what is on screen. Past what one read can return nothing is read again: the list would lose its end. */
  const reload = () => {
    if (now.rows.length <= SCOPED_ROWS) void read(null, path.replace(`&limit=${limit}`, `&limit=${Math.max(limit, now.rows.length)}`));
  };
  return { ...now, holds, more, reload };
}

export function DecisionRecord({ ws, me, goalId, crId }: { ws: string; me: string; goalId?: string; crId?: string }) {
  const crs = useRead<{ waiting_on_me: ChangeRequest[]; mine: ChangeRequest[]; others: ChangeRequest[] }>(`/api/v2/workspaces/${ws}/change-requests`);
  // Workspace owners only; anyone else gets a 403, which is shown as what it means, not as an error.
  // On ?cr= and ?goal= it is read only for times the request read doesn't carry; its rows are listed only workspace-wide.
  const scoped = !!(goalId || crId);
  const [order, setOrder] = useState<Order>("newest");
  const [actor, setActor] = useState("all");
  const [kind, setKind] = useState<"all" | RecordKind>("all");
  const audit = useAudit(ws, scoped ? "newest" : order, scoped ? SCOPED_ROWS : PAGE, scoped ? "all" : actor, scoped ? "all" : kind);
  useLiveReload(ws, ["changes"], crs.reload);
  useLiveReload(ws, ["record"], audit.reload);
  const [visible, setVisible] = useState(PAGE);
  const titles = useGoalTitles(ws);
  const titleOf = (id: string) => titles.get(id) ?? "A goal";

  const reviewing = useMemo(() => (crId && crs.data ? [...crs.data.waiting_on_me, ...crs.data.mine, ...crs.data.others].find((c) => c.id === crId) : undefined), [crId, crs.data]);
  // ?cr= on a launched request: its delivery is the record's last event (read once; ReviewBody reads its own).
  const delivery = useDelivery(ws, reviewing);
  const all = useMemo(() => {
    const list = crs.data ? [...crs.data.waiting_on_me, ...crs.data.mine, ...crs.data.others] : [];
    const inScope = list.filter((c) => (!crId || c.id === crId) && (!goalId || c.goal.id === goalId));
    // A proposal's events come oldest first and the audit rows in the order asked for: turned round for newest first, so
    // two of the same moment (approved and launched in one step) stand in that order too.
    let events = inScope.flatMap((c) => (order === "newest" ? changeRequestEvents(ws, c, me, audit.rows).reverse() : changeRequestEvents(ws, c, me, audit.rows)));
    if (!scoped && audit.rows.length) {
      // Only as far as the audit rows go: a request's event past the last row read belongs to a later page.
      const edge = audit.next !== null ? audit.rows[audit.rows.length - 1].at : null;
      if (edge) events = events.filter((e) => (order === "newest" ? e.at >= edge : e.at <= edge));
      events.push(...auditEvents(audit.rows, new Set(list.map((c) => c.id))));
    }
    if (reviewing && delivery.launched && delivery.value !== undefined) events.push(deliveryEvent(reviewing, delivery.value));
    return events;
  }, [crs.data, audit.rows, audit.next, order, ws, me, crId, goalId, scoped, reviewing, delivery.launched, delivery.value]);

  const holds = scoped ? null : audit.holds;
  const actors = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of [...(holds?.actors ?? []), ...all.map((e) => e.actor)]) m.set(a?.id ?? "align", a?.name ?? "Align");
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [all, holds]);
  const kinds = useMemo(() => new Set([...(holds?.kinds ?? []), ...all.map((e) => e.kind)]), [all, holds]);

  const matching = all
    .filter((e) => (actor === "all" || (e.actor?.id ?? "align") === actor) && (kind === "all" || e.kind === kind))
    .sort((a, b) => (order === "newest" ? b.at.localeCompare(a.at) : a.at.localeCompare(b.at)));
  // The audit log comes in pages; without it (not an owner, or one goal) every event is here and shows PAGE at a time.
  const paged = !scoped && audit.rows.length > 0;
  const shown = paged || crId ? matching : matching.slice(0, visible);
  const rest = paged ? audit.next !== null : shown.length < matching.length;
  const list = useRef<HTMLDivElement>(null);
  /** Where the next rows begin, when the button that asked for them had the focus. */
  const before = useRef<number | null>(null);
  const showMore = () => {
    before.current = shown.length;
    if (paged) audit.more();
    else setVisible((n) => n + PAGE);
  };
  // The button keeps the focus while there is more to show. With the last page it goes, so the first new event takes it.
  useEffect(() => {
    if (before.current === null || shown.length <= before.current) return;
    const row = rest ? null : list.current?.querySelectorAll<HTMLElement>("ol > li")[before.current];
    before.current = null;
    if (!row || (document.activeElement && document.activeElement !== document.body)) return;
    row.tabIndex = -1;
    row.focus();
  }, [shown.length, rest]);

  const events: TimelineEvent[] = shown.map((e) => {
    const status = e.tone ? TONE_STATUS[e.tone] : undefined;
    return {
      id: e.id,
      who: e.actor ? (e.actor.id === me ? `${e.actor.name} (you)` : e.actor.name) : "Align",
      what: (
        <span className="inline-flex max-w-full flex-wrap items-center gap-2">
          {typeof e.what === "string" ? e.what : <Say say={e.what} />}
          {status && <StatusPill kind={status} size="s" />}
        </span>
      ),
      when: e.noTime || e.asOfNow ? "" : e.at,
      source: source(e),
      detail: detail(e, titleOf, !crId, crId ? undefined : ws),
    };
  });

  const scope = crId ? "this proposal" : goalId ? "this goal" : "this workspace";
  // ?goal=: the goals the reader can read, to tell an unknown goal from one with nothing recorded yet.
  const feed = useRead<{ goals: { id: string }[] }>(goalId ? `/api/v2/workspaces/${ws}/goals` : null);
  const unknownGoal = !!goalId && !!feed.data && !feed.data.goals.some((g) => g.id === goalId);
  const loading = crs.loading || (audit.loading && !audit.rows.length);

  const filters = (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
      <label className="flex min-w-0 max-w-full flex-col gap-1.5 text-[13px] font-medium text-(--text-2)">
        Who
        <select className={`${FIELD} min-w-0 max-w-full truncate sm:max-w-[320px]`} value={actor} onChange={(e) => setActor(e.target.value)}>
          <option value="all">Everyone</option>
          {actors.map(([id, name]) => (
            <option key={id} value={id}>
              {id === me ? `${name} (you)` : name}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1.5 text-[13px] font-medium text-(--text-2)">
        What
        <select className={FIELD} value={kind} onChange={(e) => setKind(e.target.value as RecordKind | "all")}>
          <option value="all">Every kind</option>
          {(Object.keys(KIND_WORDS) as RecordKind[])
            .filter((k) => kinds.has(k))
            .map((k) => (
              <option key={k} value={k}>
                {KIND_WORDS[k]}
              </option>
            ))}
        </select>
      </label>
      <Segmented<Order>
        label="Order"
        size="s"
        options={[
          { value: "newest", label: "Newest first" },
          { value: "oldest", label: "Oldest first" },
        ]}
        value={order}
        onChange={setOrder}
      />
    </div>
  );

  const timeline = (
    <>
      {loading && <p className="text-[14px] text-(--text-2)">Loading the record…</p>}
      {crs.status !== 0 && !crId && <EmptyState title={crs.status === 404 ? "Not found" : "The record didn't load"} body={crs.message} />}
      {!loading && crs.status === 0 && unknownGoal && (
        <EmptyState title="No such goal in this workspace" body="Align has no goal with this address here that you can read. It may be in another workspace, or a goal you can't see." action={<Link href={`/app/w/${ws}/record`} className={DECISION_LINK}>The whole workspace&apos;s history</Link>} />
      )}
      {!loading && crs.status === 0 && !(crId && !reviewing) && !unknownGoal && (
        <div ref={list}>
        <Timeline
          events={events}
          empty={
            <EmptyState
              title={all.length ? "No events match these filters" : "Nothing you can see recorded yet"}
              body={all.length ? (rest ? "None of the events read so far do. Show more below, or choose Everyone and Every kind." : "Choose Everyone and Every kind to see them all.") : `When someone proposes a change, decides one or launches it, it is recorded here with who did it and when. Nothing you can see has happened on ${scope} yet.`}
            />
          }
        />
        {rest && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <button type="button" onClick={showMore} aria-busy={audit.loading || undefined} aria-describedby={audit.moreFailed ? "record-more-failed" : undefined} data-record-more className="inline-flex min-h-[40px] items-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-3 text-[14px] text-(--text-1) hover:bg-(--bg-overlay) aria-busy:opacity-60 max-sm:min-h-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)">
              {audit.loading ? "Reading more…" : `Show ${PAGE} ${order === "newest" ? "older" : "newer"} events`}
            </button>
            {audit.moreFailed && (
              <p id="record-more-failed" role="alert" className="text-[14px] text-(--st-declined)">
                The {order === "newest" ? "older" : "newer"} events didn&apos;t load. Try again.
              </p>
            )}
          </div>
        )}
        </div>
      )}
    </>
  );
  const footnote = (
    <p className="text-[12.5px] text-(--text-3)">
      &quot;Recorded in Align&quot; is an action a person took that Align recorded. Agent reported is what a connected app or the align CLI sent. Self-reported is a link a person added. Align doesn&apos;t check evidence links.
    </p>
  );

  // ?cr=: a link arrival (a message, an agent, Home's list). The review leads, complete on its own at 320: what is asked,
  // its evidence and the decision; then its record. Filters are folded into the record, which one request rarely needs.
  if (crId)
    return (
      <div data-surface="decision-record" className="flex min-w-0 flex-col gap-4">
        <section data-arrival="review" data-arrival-state={loading ? "loading" : reviewing ? "ready" : crs.status !== 0 ? "error" : "missing"} aria-label="Proposal" className="flex min-w-0 flex-col gap-3">
          <Link href={`/app/w/${ws}`} data-to="needs-you" className={`${DECISION_LINK} self-start`}>
            <span aria-hidden="true" className="mr-1.5 font-mono">&lt;</span>Needs you
          </Link>
          {crs.loading && !crs.data && (
            <Panel eyebrow="Proposal" title="Loading the proposal…">
              <p className="text-[14px] text-(--text-2)">Reading the proposal and its evidence.</p>
            </Panel>
          )}
          {crs.status !== 0 && (
            <Panel eyebrow="Proposal" title={crs.status === 403 ? "You can't read this workspace's proposals" : crs.status === 404 ? "Not found" : "The proposal didn't load"}>
              <p className="text-[14px] text-(--text-2)">{crs.message}</p>
            </Panel>
          )}
          {crs.status === 0 && crs.data && !reviewing && (
            <Panel eyebrow="Proposal" title="No such proposal in this workspace">
              <EmptyState
                title="Nothing to review here"
                body="Align has no proposal with this address here that you can read. It may be in another workspace, or on a goal you can't see."
                action={<Link href={`/app/w/${ws}`} className={DECISION_LINK}>Back to what needs you</Link>}
              />
            </Panel>
          )}
          {reviewing && (
            <Panel eyebrow="Proposal" title={`Change to ${reviewing.goal.title}`}>
              <div className="flex flex-col gap-4">
                <ReviewBody ws={ws} cr={reviewing} me={me} titleOf={titleOf} onDone={crs.reload} />
                <div className="border-t border-(--line) pt-3">
                  <ReviewActions key={reviewing.id} ws={ws} cr={reviewing} me={me} onDone={crs.reload} compact />
                </div>
              </div>
            </Panel>
          )}
        </section>
        {reviewing && (
          <section id="record" aria-label="Its history" className="flex min-w-0 scroll-mt-4 flex-col gap-4">
            <Panel
              eyebrow="Its history"
              title={`${shown.length} ${shown.length === 1 ? "event" : "events"}`}
              actions={
                <Link href={`/app/w/${ws}/record`} className={DECISION_LINK}>
                  Whole workspace
                </Link>
              }
            >
              <details className="group mb-4">
                <summary className={SUMMARY}>Filter and order</summary>
                <div className="mt-3">{filters}</div>
              </details>
              {timeline}
            </Panel>
            {footnote}
          </section>
        )}
      </div>
    );

  return (
    <div data-surface="decision-record" className="flex min-w-0 flex-col gap-4">
      <Panel
        eyebrow={goalId ? "One goal" : "The whole workspace"}
        title={goalId ? "Everything decided on this goal" : "What people decided and changed"}
        actions={
          goalId && (
            <Link href={`/app/w/${ws}/record`} className="inline-flex min-h-[36px] items-center rounded-(--radius-s) border border-(--edge) px-3 text-[14px] text-(--text-1) max-sm:min-h-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)">
              Whole workspace
            </Link>
          )
        }
      >
        <p className="max-w-prose text-[14px] text-(--text-2)">
          Who did what and when, as Align recorded it. Nothing here is worked out from what agents wrote.
        </p>
        <div className="mt-3">{filters}</div>
      </Panel>
      {audit.status === 403 && !scoped && (
        <p role="status" className="rounded-(--radius-m) border border-(--line) bg-(--bg-inset) px-4 py-2.5 text-[14px] text-(--text-2)">
          You see the proposals on goals you can read. The whole workspace&apos;s history (goals, budgets, invites, roles, computers, apps) is for workspace owners.
        </p>
      )}
      {!scoped && audit.status !== 0 && audit.status !== 403 && audit.message && (
        <p role="alert" className="text-[14px] text-(--st-declined)">
          The whole workspace&apos;s history didn&apos;t load: {audit.message}
        </p>
      )}
      <Panel title={`${shown.length} ${shown.length === 1 ? "event" : "events"}${rest ? " so far" : ""}`} eyebrow={scope}>
        {timeline}
      </Panel>
      {footnote}
    </div>
  );
}
