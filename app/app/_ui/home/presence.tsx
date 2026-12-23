"use client";
import { useEffect, useRef, useState } from "react";
import type { GoalPresence, LiveStatus } from "../live";
import { planSentence, yourAgents } from "@/lib/v2/plan-words.mts";
import { count } from "@/lib/v2/plural.mts";

// Live presence on a goal (LIM-2503): the shared sessions bound to it now, from lib/v2/live.ts presenceFor (sessions
// Align heard from in the last 15 minutes). Founder ruling 2026-11-11: everyone's sessions only as counts ("3 agents
// are working toward this goal now · 1 paused"); the reader's OWN sessions in full, a dot each: filled once
// the session confirmed the newest directive Align sent it (a delivery receipt), hollow while it is sent and not
// confirmed, two bars when paused (stopped, or on hold once its computer confirmed the hold on this goal). When a new
// directive reaches one of them its dot is ringed for a moment and the line says what was sent, so a launch is seen
// arriving where it lands. After it, which version of the goal the sessions have ("2 have version 5 · 1 still has
// version 4 and gets version 5 at its next prompt or tool call"), as counts too. Viewers get no presence (the server
// sends none).

const KIND: Record<string, string> = {
  goal_version: "the new goal version",
  binding_changed: "its new goal",
  binding_suspended: "a change to its goal",
  stop: "Stop",
  resume: "Resume",
  request: "a request",
  hold: "a hold",
  release: "a release",
};
const DELIVERY: Record<string, string> = { sent: "sent, not confirmed yet", received: "received", applied: "applied", enforced: "enforced" };

/** Why a session isn't working: its computer confirmed the hold on its goal, or its agent was stopped or its sharing
 *  paused. */
const idle = (p: GoalPresence) => (p.on_hold ? "on hold" : "paused");

export function presenceSentence(p: GoalPresence): string {
  const s = (n: number) => count(n, "agent");
  const yours = p.mine.length ? ` (${p.mine.length === p.working + p.paused ? (p.mine.length === 1 ? "yours" : "all yours") : `${p.mine.length} yours`})` : "";
  if (p.working && p.paused) return `${s(p.working)} ${p.working === 1 ? "is" : "are"} working toward this goal now · ${p.paused} ${idle(p)}${yours}`;
  if (p.working) return `${s(p.working)} ${p.working === 1 ? "is" : "are"} working toward this goal now${yours}`;
  return `${s(p.paused)} on this goal ${p.paused === 1 ? "is" : "are"} ${idle(p)}${yours}`;
}

/** What changed for the reader's own sessions on this goal since the last picture: a new directive reached some, or
 *  some paused or resumed. */
function news(prev: GoalPresence | undefined, next: GoalPresence): { reached: Set<string>; line: string | null } {
  const reached = new Set<string>();
  if (!prev) return { reached, line: null };
  const before = new Map(prev.mine.map((s) => [s.id, s]));
  const kinds = new Map<string, number>();
  let paused = 0;
  let resumed = 0;
  for (const s of next.mine) {
    const b = before.get(s.id);
    if (!b) continue;
    if (s.directive && (s.directive.at !== b.directive?.at || s.directive.delivery !== b.directive?.delivery)) {
      reached.add(s.id);
      if (s.directive.at !== b.directive?.at) kinds.set(s.directive.kind, (kinds.get(s.directive.kind) ?? 0) + 1);
    }
    if (s.state === "paused" && b.state === "working") paused++;
    if (s.state === "working" && b.state === "paused") resumed++;
  }
  const yours = (n: number) => yourAgents(n, next.mine.length);
  const parts: string[] = [];
  for (const [k, n] of kinds) parts.push(`Align sent ${KIND[k] ?? k} to ${yours(n)}`);
  if (!kinds.size && reached.size) parts.push(`${yours(reached.size)} received what Align sent`);
  if (paused) parts.push(`${yours(paused)} ${next.on_hold ? (paused === 1 ? "is on hold" : "are on hold") : "paused"}`);
  if (resumed) parts.push(`${yours(resumed)} resumed`);
  const line = parts.join(" · ");
  return { reached, line: line ? `${line[0].toUpperCase()}${line.slice(1)}.` : null };
}

export function GoalPresenceLine({ p }: { p: GoalPresence }) {
  const prev = useRef<GoalPresence | undefined>(undefined);
  const [flash, setFlash] = useState<{ reached: Set<string>; line: string | null; n: number }>({ reached: new Set(), line: null, n: 0 });
  useEffect(() => {
    const n = news(prev.current, p);
    prev.current = p;
    if (!n.reached.size && !n.line) return;
    const on = setTimeout(() => setFlash((f) => ({ ...n, n: f.n + 1 })), 0);
    const off = setTimeout(() => setFlash((f) => ({ reached: new Set(), line: null, n: f.n })), 4000);
    return () => {
      clearTimeout(on);
      clearTimeout(off);
    };
  }, [p]);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-(--text-2)" data-presence={p.goal_id} data-presence-working={p.working} data-presence-paused={p.paused}>
      <span className="flex items-center gap-1" aria-hidden="true">
        {p.mine.slice(0, 12).map((s) => {
          const confirmed = s.directive && s.directive.delivery !== "sent";
          const ring = flash.reached.has(s.id) ? " al-reach" : "";
          const has = s.version === null ? "" : `; has version ${s.version}`;
          return s.state === "paused" ? (
            <span key={`${s.id}:${flash.n}`} data-presence-dot="paused" title={`${p.on_hold ? "On hold" : "Paused"}${has}${s.directive ? `; ${KIND[s.directive.kind] ?? s.directive.kind} ${DELIVERY[s.directive.delivery]}` : ""}`} className={`inline-flex h-2.5 w-2.5 items-center justify-center gap-[2px] rounded-full${ring}`}>
              <span className="h-2.5 w-[3px] rounded-[1px] bg-(--text-3)" />
              <span className="h-2.5 w-[3px] rounded-[1px] bg-(--text-3)" />
            </span>
          ) : (
            <span
              key={`${s.id}:${flash.n}`}
              data-presence-dot={confirmed ? "confirmed" : "sent"}
              title={`Working${has}; ${s.directive ? `${KIND[s.directive.kind] ?? s.directive.kind} ${DELIVERY[s.directive.delivery]}` : "nothing sent to it yet"}`}
              className={`inline-block h-2.5 w-2.5 rounded-full border-[1.5px] border-(--ev-receipt) ${confirmed || !s.directive ? "bg-(--ev-receipt)" : "bg-transparent"}${ring}`}
            />
          );
        })}
        {p.mine.length > 12 && <span className="font-mono text-[11px] text-(--text-3)">+{p.mine.length - 12}</span>}
      </span>
      <span data-presence-sentence>{presenceSentence(p)}</span>
      <span data-presence-plan={p.plan.have === p.working + p.paused ? "all" : "behind"} className={p.plan.have === p.working + p.paused ? "text-(--text-3)" : "text-(--st-pending)"}>
        {planSentence(p.plan)}
      </span>
      <span className="font-mono text-[11px] text-(--text-3)" aria-live="polite" data-presence-news>
        {flash.line}
      </span>
    </div>
  );
}

/** A small mark whether this page updates by itself: in Home's header, and in the frame of any page that doesn't. */
export function LiveMark({ status }: { status: LiveStatus }) {
  const word = status === "live" ? "Live" : status === "reconnecting" ? "Reconnecting" : status === "connecting" ? "Connecting" : "Updates when you act or reload";
  const tip =
    status === "live"
      ? "Changes others make here show up within about a second."
      : status === "off"
        ? "Live updates aren't reaching this tab, so it reads when you act or reload."
        : "Live updates will resume in a moment.";
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.1em] text-(--text-3)" title={tip} data-live-status={status}>
      <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 rounded-full ${status === "live" ? "al-breathe bg-(--ev-receipt)" : status === "off" ? "border border-(--text-3)" : "bg-(--st-pending)"}`} />
      <span className={status === "off" ? "normal-case tracking-normal" : undefined}>{word}</span>
    </span>
  );
}
