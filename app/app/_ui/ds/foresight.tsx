"use client";
import { useEffect, useRef, useState } from "react";
import { ApiError, api, sentence } from "../kit";
import { useLiveReload } from "../live";
import type { ChangeFields } from "../types";
import { Compare } from "./compare";

// Approve with foresight (Lane B): what a decision will do, shown in its confirmation above the Confirm button.
// POST …/change-requests/<id>/preview (lib/v2/foresight.ts) runs the decision's own code and rolls it back: nothing is
// recorded and nothing is sent. Each line can open: a goal's before and after (Compare), or the goals and figures behind
// a count. A decision that reaches no agent and moves no spend says so in one line. The send still reads the request
// again and the server checks every rule again.
// LIM-2514: the forecast follows the workspace while it is open. When the workspace's requests, goals or sessions move
// (the live stream, LIM-2503), it is read again. A re-read keeps the last forecast on screen; if the answer differs, the
// panel says it was updated and marks the lines that changed. A re-read that fails keeps the last forecast, says what
// time it shows and offers Try again. A re-read the server refuses because the request itself moved on (decided,
// withdrawn, revised) ends the forecast: it says so and stops, since no retry can succeed.
// Each preview takes the server's write lock and counts against 30 a minute per person, so re-reads are spaced: at
// least REREAD_MS apart across every open forecast in the tab, slower while the answers stay the same, and never while
// the tab is hidden (a move meanwhile is read once the tab is back).

export type ForesightChoice = "approve_and_launch" | "approve" | "launch" | "reject" | "withdraw";
export const FORESIGHT_CHOICES: readonly string[] = ["approve_and_launch", "approve", "launch", "reject", "withdraw"];

/** Re-reads triggered by the workspace moving are at least this far apart, over every open forecast in the tab. */
const REREAD_MS = 5000;
/** While re-reads keep giving the same forecast, the wait doubles up to this. */
const REREAD_MAX_MS = 40_000;
/** The next moment any forecast in this tab may re-read. */
let nextSlot = 0;
function claimSlot(earliest: number): number {
  const at = Math.max(earliest, nextSlot, Date.now());
  nextSlot = at + REREAD_MS;
  return at;
}

interface Line {
  kind: "agents" | "pause" | "goal" | "dependents" | "spend" | "requests" | "record";
  text: string;
  compare?: { before: ChangeFields; after: ChangeFields; before_label: string; after_label: string; hidden: { before: number; after: number } };
  detail?: string[];
  agents?: { names: string[]; more: number };
}
interface Foresight {
  quiet: boolean;
  lines: Line[];
  titles: Record<string, string>;
  held_back: { events: number; mail: number };
}

const LEAD: Record<ForesightChoice, string> = {
  approve_and_launch: "If you approve and launch:",
  approve: "If you approve:",
  launch: "If you launch:",
  reject: "If you decline:",
  withdraw: "If you withdraw:",
};

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Each line's place: its kind and its position among lines of that kind. A line whose count changes keeps its place,
 *  so an opened compare stays open and the change is marked on the same row. */
function placesOf(lines: Line[]): string[] {
  const seen: Record<string, number> = {};
  return lines.map((l) => `${l.kind}-${(seen[l.kind] = (seen[l.kind] ?? -1) + 1)}`);
}
/** Everything a line shows, opened or not: its text, the before and after behind it, and its detail. */
const whole = (l: Line) => JSON.stringify([l.text, l.compare ?? null, l.detail ?? null, l.agents ?? null]);

/** The places whose line is new or reads differently in `next`, and whether the two forecasts differ at all. */
function diff(prev: Foresight, next: Foresight): { changed: Set<string>; differs: boolean } {
  const before = new Map(placesOf(prev.lines).map((p, i) => [p, whole(prev.lines[i])]));
  const places = placesOf(next.lines);
  const changed = new Set(places.filter((p, i) => before.get(p) !== whole(next.lines[i])));
  return { changed, differs: changed.size > 0 || next.lines.length !== prev.lines.length || next.quiet !== prev.quiet };
}

/** Refusals that mean the request itself moved on: no later read of this revision can succeed. */
const ENDED = new Set(["wrong_state", "stale_revision", "unknown_revision", "not_found"]);

/** What the panel shows for one decision: the last forecast it got, when, and what changed in the last re-read. */
interface Shown {
  scope: string;
  f: Foresight;
  at: number;
  /** Set once a re-read gave a different forecast: when, and the places of the lines that changed. */
  updated: { at: number; lines: Set<string> } | null;
}
/** The last read that gave no forecast. `ended`: the request moved on. `retry`: asking again may work. */
interface Fail {
  scope: string;
  want: string;
  msg: string;
  ended: boolean;
  retry: boolean;
}

/** The forecast for `choice` with `body` (what Confirm would send) on the request at `path` in workspace `ws`. */
export function ForesightPanel({ ws, path, choice, body }: { ws: string; path: string; choice: ForesightChoice; body: Record<string, unknown> }) {
  // The decision being forecast. A new body (a new revision of the request) is a re-read of the same decision.
  const scope = JSON.stringify([path, choice]);
  const want = JSON.stringify(body);
  const [tick, setTick] = useState(0);
  const [shown, setShown] = useState<Shown | null>(null);
  const [fail, setFail] = useState<Fail | null>(null);
  /** The workspace moved while the tab was hidden: read again once it is back. */
  const [waiting, setWaiting] = useState(false);
  // The read in flight is the one asked for and not yet answered.
  const ask = JSON.stringify([scope, want, tick]);
  const [answered, setAnswered] = useState<string | null>(null);
  const reading = answered !== ask;
  const last = useRef<Shown | null>(null);
  const lastRead = useRef(0);
  const gap = useRef(REREAD_MS);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The request moved on: no more re-reads for this revision. */
  const over = useRef(false);
  const hiddenMove = useRef(false);

  // A new revision of the request (a new body) starts over: the refusal that ended the last one was about that one.
  // Declared before the read so it runs first.
  useEffect(() => {
    over.current = false;
    gap.current = REREAD_MS;
  }, [scope, want]);

  useEffect(() => {
    let live = true;
    lastRead.current = Date.now();
    api<Foresight>(`${path}/preview`, { body: { action: choice, ...(JSON.parse(want) as Record<string, unknown>) } })
      .then((f) => {
        if (!live) return;
        const at = Date.now();
        const prev = last.current?.scope === scope ? last.current : null;
        const d = prev ? diff(prev.f, f) : null;
        gap.current = !d || d.differs ? REREAD_MS : Math.min(REREAD_MAX_MS, gap.current * 2);
        const next: Shown = { scope, f, at, updated: d?.differs ? { at, lines: d.changed } : (prev?.updated ?? null) };
        last.current = next;
        setShown(next);
        setFail(null);
      })
      .catch((e: unknown) => {
        if (!live) return;
        const refusal = e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429 ? e : null;
        const ended = !!refusal && (ENDED.has(refusal.code) || refusal.status === 404);
        over.current = ended;
        if (!ended) gap.current = Math.min(REREAD_MAX_MS, gap.current * 2);
        setFail({ scope, want, ended, retry: !refusal, msg: refusal ? sentence(refusal.message) : "Align couldn't work out what this would do right now. Nothing was recorded." });
      })
      .finally(() => live && setAnswered(ask));
    return () => {
      live = false;
    };
  }, [path, choice, scope, want, ask]);

  // Read again when the workspace moves: no sooner than the tab's next slot, never while the tab is hidden, and never
  // once the request moved on. Moves meanwhile share one read. useLiveReload keeps the latest function, so no memo.
  const held = () => {
    hiddenMove.current = true;
    setWaiting(true);
  };
  const reread = () => {
    if (timer.current || over.current) return;
    if (document.visibilityState === "hidden") return held();
    const at = claimSlot(lastRead.current + gap.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (document.visibilityState === "hidden") return held();
      setTick((t) => t + 1);
    }, at - Date.now());
  };
  useLiveReload(ws, ["changes", "goals", "sessions"], reread);
  const again = useRef(reread);
  useEffect(() => {
    again.current = reread;
  });
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "hidden" || !hiddenMove.current) return;
      hiddenMove.current = false;
      setWaiting(false);
      again.current();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, []);
  const retry = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setTick((t) => t + 1);
  };

  const now = shown?.scope === scope ? shown : null;
  const failed = fail?.scope === scope && fail.want === want ? fail : null;
  const ended = !!failed?.ended;
  const titleOf = (id: string) => now?.f.titles[id] ?? "A goal you can't see";
  const places = now ? placesOf(now.f.lines) : [];
  const rows = now ? now.f.lines.map((l, i) => ({ l, place: places[i], changed: !!now.updated?.lines.has(places[i]) })) : [];
  const effects = rows.filter((r) => r.l.kind !== "record");
  const record = rows.find((r) => r.l.kind === "record");
  const mark = (changed: boolean) => (changed ? "-ml-2 rounded-r-(--radius-s) border-l-2 border-(--accent) bg-(--accent-soft) pl-1.5" : "");

  return (
    <section data-foresight={choice} data-foresight-waiting={waiting || undefined} aria-live="polite" aria-busy={reading} className="flex min-w-0 flex-col gap-1.5 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2.5">
      <h4 className="text-[13px] font-medium text-(--text-2)">{LEAD[choice]}</h4>
      {!now && !failed && <p className="text-[14px] text-(--text-3)">Working out what this would do…</p>}
      {!now && failed && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p data-foresight-error data-foresight-ended={ended || undefined} className="min-w-0 text-[14px] text-(--text-2) [overflow-wrap:anywhere]">
            {failed.msg}
          </p>
          {failed.retry && <RetryButton onClick={retry} disabled={reading} />}
        </div>
      )}
      {now && ended && (
        // The request moved on (decided, withdrawn or revised elsewhere): the last forecast is about a decision that
        // can no longer be made, so it is taken down and the server's own sentence says what happened.
        <p data-foresight-ended role="status" className="text-[14px] text-(--text-1) [overflow-wrap:anywhere]">
          This forecast no longer applies. {failed?.msg}
        </p>
      )}
      {now && !ended && (
        <ul data-foresight-lines className="flex min-w-0 flex-col gap-1">
          {now.f.quiet && (
            <li data-foresight-line="quiet" className="pl-[18px] text-[14px] text-(--text-1)">
              Nothing changes for agents or spend.
            </li>
          )}
          {effects.map(({ l, place, changed }) => (
            <li key={place} data-foresight-line={l.kind} data-foresight-changed={changed || undefined} className={`min-w-0 text-[14px] text-(--text-1) motion-safe:transition-colors motion-safe:duration-500 ${mark(changed)}`}>
              {l.compare || l.detail?.length ? (
                <details className="group/fl min-w-0">
                  <summary className="flex min-h-[32px] cursor-pointer list-none items-start gap-1.5 rounded-(--radius-s) [overflow-wrap:anywhere] max-sm:min-h-[44px] max-sm:items-center [&::-webkit-details-marker]:hidden">
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="mt-[5px] shrink-0 text-(--text-3) group-open/fl:rotate-90 max-sm:mt-0 motion-safe:transition-transform">
                      <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
                    </svg>
                    <span className="min-w-0 underline decoration-(--line-strong) underline-offset-4">{l.text}</span>
                    {changed && <ChangedTag />}
                  </summary>
                  <div className="mt-1.5 mb-1 flex min-w-0 flex-col gap-1.5 pl-[18px]">
                    {l.compare && <Compare before={l.compare.before} after={l.compare.after} beforeLabel={l.compare.before_label} afterLabel={l.compare.after_label} hidden={l.compare.hidden} titleOf={titleOf} />}
                    {l.detail?.map((d) => (
                      <p key={d} className="text-[13px] text-(--text-2) [overflow-wrap:anywhere]">
                        {d}
                      </p>
                    ))}
                  </div>
                </details>
              ) : (
                <span className="flex min-w-0 items-start gap-1.5 pl-[18px] [overflow-wrap:anywhere]">
                  <span className="min-w-0">{l.text}</span>
                  {changed && <ChangedTag />}
                </span>
              )}
              {!!l.agents?.names.length && (
                <ul data-foresight-agents aria-label="The agents that get it" className="mt-0.5 flex min-w-0 flex-col gap-0.5 pl-[18px] text-[13px] text-(--text-2)">
                  {/* Two sessions of one person in one folder read alike, so the place is part of the key. */}
                  {l.agents.names.map((name, i) => (
                    <li key={`${i}:${name}`} className="min-w-0 [overflow-wrap:anywhere]">
                      {name[0]!.toUpperCase() + name.slice(1)}
                    </li>
                  ))}
                  {l.agents.more > 0 && <li>And {l.agents.more} more</li>}
                </ul>
              )}
            </li>
          ))}
          {record && (
            <li data-foresight-line="record" data-foresight-changed={record.changed || undefined} className={`flex min-w-0 items-start gap-1.5 pt-0.5 pl-[18px] text-[13px] text-(--text-2) ${mark(record.changed)}`}>
              <span className="min-w-0">{record.l.text}.</span>
              {record.changed && <ChangedTag />}
            </li>
          )}
        </ul>
      )}
      {now && failed && !ended && (
        <div data-foresight-stale className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-(--radius-s) border border-(--st-retry) bg-(--st-retry-soft) px-2.5 py-1.5">
          <p role="status" className="min-w-0 text-[13px] text-(--text-1) [overflow-wrap:anywhere]">
            {failed.retry ? `Couldn't update this forecast. It shows the workspace at ${clock(now.at)}.` : `This forecast shows the workspace at ${clock(now.at)}. ${failed.msg}`}
          </p>
          {failed.retry && <RetryButton onClick={retry} disabled={reading} />}
        </div>
      )}
      {now?.updated && !failed && (
        <p data-foresight-updated role="status" className="text-[13px] text-(--accent-text)">
          Updated at {clock(now.updated.at)}: the workspace changed since this opened.
        </p>
      )}
      {now && !ended && <p className="text-[12.5px] text-(--text-3)">A forecast: nothing has been recorded or sent yet.</p>}
    </section>
  );
}

function ChangedTag() {
  return <span className="mt-[3px] shrink-0 rounded-full border border-(--accent) px-1.5 font-mono text-[10.5px] leading-[16px] tracking-[0.06em] text-(--accent-text) uppercase">changed</span>;
}

function RetryButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      data-foresight-retry
      onClick={onClick}
      disabled={disabled}
      className="inline-flex min-h-[32px] shrink-0 items-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-2.5 text-[13px] text-(--text-1) hover:bg-(--bg-overlay) disabled:opacity-60 max-sm:min-h-[44px]"
    >
      {disabled ? "Trying…" : "Try again"}
    </button>
  );
}
