"use client";
import { useCallback, useEffect, useRef } from "react";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";
import { agentName, agentOrder } from "@/lib/v2/plan-words.mts";
import type { SessionPlan } from "@/lib/v2/plan-reach";
import { plural } from "@/lib/v2/plural.mts";
import { SAMPLE_AGENT_NOTE } from "@/lib/v2/sample-data";
import { useLiveReload } from "../live";
import { useRead } from "./read";

// What a launch does next, under its "Recorded" notice and live: each agent on the goal, by person, app and folder, in the
// order the confirm step named them, and whether it has the new version. Read from GET …/goals/<goal>/requests, whose
// `sessions` (for the people who may launch) carry the version each agent has, from the receipts its computer sent
// (lib/v2/plan-reach.ts). It never says more than "has version 5": Align can't see whether an agent follows it.

const NAMED = 5;

interface OnGoal extends SessionPlan {
  session_key: string;
  owner: { id: string; name: string };
  mine: boolean;
  repo_alias: string | null;
  harness: string;
  started_at: string;
  heard: boolean;
  stopped: boolean;
}
/** Has it; gets it at its next step; the same, and its computer has not said it received it; or waits for a person. */
type Standing = "has" | "next" | "sent" | "stopped";

const upper = (s: string) => s[0]!.toUpperCase() + s.slice(1);

function Mark({ has }: { has: boolean }) {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={`mt-[4px] shrink-0 ${has ? "text-(--st-approved)" : "text-(--text-3)"}`}>
      <circle cx="7" cy="7" r="5.6" strokeDasharray={has ? undefined : "2.4 2.4"} />
      {has && <path d="m4.6 7.2 1.7 1.7 3.2-3.6" />}
    </svg>
  );
}

/** `fn`, at once and then at most once a second: each agent's receipt asks for a read, and a goal can have hundreds. */
function useOnceASecond(fn: () => void) {
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );
  return useCallback(() => {
    timer.current ??= setTimeout(() => {
      timer.current = null;
      last.current = Date.now();
      fn();
    }, Math.max(0, last.current + 1000 - Date.now()));
  }, [fn]);
}

export function LaunchReach({ ws, goalId, version }: { ws: string; goalId: string; version: number }) {
  const feed = useRead<{ sessions: OnGoal[] | null; samples: Pick<OnGoal, "session_key" | "repo_alias" | "harness">[] | null; hold: { held: unknown } }>(`/api/v2/workspaces/${ws}/goals/${goalId}/requests`);
  // `sessions` moves for a workspace owner on any receipt; `presence` (its counts) also for an approver, who isn't told
  // which agent it came from.
  useLiveReload(ws, ["sessions", "presence", "goals"], useOnceASecond(feed.reload));
  const all = feed.data?.sessions && [...feed.data.sessions].sort(agentOrder);
  const standing = (s: OnGoal): Standing => (s.version !== null && s.version >= version ? "has" : s.stopped ? "stopped" : s.reach === "sent" ? "sent" : "next");
  const line = (s: OnGoal) => {
    const name = upper(agentName(s));
    const at = standing(s);
    if (at === "has") return `${name} has version ${s.version}`;
    if (at === "stopped") return `${name} is stopped. It gets version ${version} and waits until someone resumes it.`;
    const facts = [at === "sent" && "Its computer has not confirmed it yet.", !s.heard && "Align last heard from it more than 15 minutes ago."].filter(Boolean);
    return `${name} has it at its next prompt or tool call${facts.length ? `. ${facts.join(" ")}` : ""}`;
  };
  const samples = feed.data?.samples ?? [];
  const rest = (all ?? []).slice(NAMED);
  const does: Record<Standing, (n: number) => string> = {
    has: (n) => `${plural(n, "has", "have")} version ${version}`,
    next: (n) => `${plural(n, "has", "have")} it at ${plural(n, "its", "their")} next prompt or tool call`,
    sent: (n) => `${plural(n, "has", "have")} not confirmed it yet`,
    stopped: (n) => `${plural(n, "is", "are")} stopped`,
  };
  const counted = (Object.keys(does) as Standing[]).flatMap((k) => {
    const n = rest.filter((s) => standing(s) === k).length;
    return n ? { n, does: does[k](n) } : [];
  });
  return (
    <section data-launch-reach={version} aria-label="Who has the new version" className="flex min-w-0 flex-col gap-1.5 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) px-3 py-2.5">
      <h3 className="text-[14px] font-semibold text-(--text-1)">
        Version {version} is launched.{all?.length && all.every((s) => standing(s) === "has") ? ` ${all.length === 1 ? "The agent on this goal has it." : `All ${all.length} agents on this goal have it.`}` : ""}
      </h3>
      {!feed.data && feed.loading && <p className="text-[14px] text-(--text-3)">Reading which agents have it…</p>}
      {!feed.data && feed.status !== 0 && <p className="text-[14px] text-(--text-2)">Align couldn&apos;t read which agents have it just now. The goal&apos;s page shows it.</p>}
      {samples.map((s) => (
        <p key={s.session_key} data-reach="sample" className="text-[14px] text-(--text-2) [overflow-wrap:anywhere]">
          {formatCodingApp(s.harness)}{s.repo_alias && ` in ${s.repo_alias}`}. {SAMPLE_AGENT_NOTE}
        </p>
      ))}
      {all?.length === 0 && <p className="text-[14px] text-(--text-2)">No {samples.length ? "real" : "shared"} agent is on this goal now. The next one that starts on it gets version {version}.</p>}
      {!!all?.length && !!feed.data?.hold.held && <p className="text-[14px] text-(--text-2)">This goal is on hold: its agents get version {version} and wait until someone releases them.</p>}
      {!!all?.length && (
        <ul aria-live="polite" className="flex min-w-0 flex-col gap-1">
          {all.slice(0, NAMED).map((s) => (
            <li key={s.session_key} data-reach={standing(s)} className="flex min-w-0 items-start gap-2 text-[14px] text-(--text-1)">
              <Mark has={standing(s) === "has"} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{line(s)}</span>
            </li>
          ))}
          {rest.length > 0 && (
            <li data-reach="rest" className="pl-[22px] text-[14px] text-(--text-2)">
              And {rest.length} more{counted.length === 1 ? ` ${counted[0]!.does}` : `: ${counted.map((c) => `${c.n} ${c.does}`).join(", ")}`}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
