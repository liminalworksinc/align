"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CopyLine } from "../../../_ui/copy-line";
import { FirstSteps } from "../../../_ui/first-steps";
import { Loading, useApi, type WsSummary } from "../../../_ui/kit";
import { useLiveReload } from "../../../_ui/live";
import { PAGE_H1 } from "../../../_ui/page-title";
import type { MySession } from "../../../_ui/types";
import { useComputers } from "../share-step";
import { firstShareLine, nameOrId, shareLine } from "@/lib/paste-lines";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";

// Step 3 of the setup: connect a coding agent. The work happens in a terminal, so the page says what to do there and
// shows, from what this server really received, which part is done: the computer (a paired device that has this
// workspace) and the first session shared toward a goal. Nothing here is ticked by a click.

const POLL_MS = 5000;
const LINK = "font-medium text-(--text-1) underline underline-offset-2";
const PRIMARY = "inline-flex min-h-[44px] items-center justify-center rounded-(--radius-s) bg-(--accent) px-4 text-[15px] font-semibold text-(--text-on-accent) hover:bg-(--accent-hover) sm:min-h-[40px]";

// In words: an empty or dotted circle would read as a radio button to press.
const WHEN = { done: "Done", now: "Now", later: "Next" };

function Part({ name, state, title, children }: { name: string; state: "done" | "now" | "later"; title: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex min-w-0 gap-x-4 gap-y-1 max-sm:flex-col" data-part={name} data-state={state} aria-current={state === "now" ? "step" : undefined}>
      <span className={`w-12 shrink-0 text-[14px] leading-6 ${state === "now" ? "font-semibold text-(--accent-text)" : "text-(--text-2)"}`}>{WHEN[state]}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 text-[14px] text-(--text-2)">
        <p className={`text-[16px] leading-6 [overflow-wrap:anywhere] ${state === "later" ? "" : "font-semibold text-(--text-1)"}`}>{title}</p>
        {children}
      </div>
    </li>
  );
}

export function ConnectStep({ ws, goal }: { ws: string; goal: { id: string; title: string } }) {
  const all = useApi<{ workspaces: WsSummary[] }>("/api/v2/workspaces");
  const feed = useApi<{ goals: { title: string }[] }>(`/api/v2/workspaces/${ws}/goals`);
  const apps = useApi<{ url: string }>(`/api/v2/workspaces/${ws}/apps`);
  const sessions = useApi<{ mine: MySession[] }>(`/api/v2/workspaces/${ws}/sessions`);
  const { computers, settled } = useComputers(ws, true);
  // Whether a computer was paired before this page: then no terminal is waiting, and the second part needs the command.
  const [pairedBefore, setPairedBefore] = useState<boolean | null>(null);
  if (computers && pairedBefore === null) setPairedBefore(computers.length > 0);

  const session = sessions.data?.mine.find((s) => s.state === "shared" && s.current_epoch?.goal);
  const done = !!session;
  const { reload } = sessions;
  useLiveReload(ws, ["sessions"], reload);
  useEffect(() => {
    if (done) return;
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [done, reload]);

  // The form this page replaced held the focus: the heading of the new step takes it, once.
  const focused = useRef(false);
  const heading = useCallback((e: HTMLHeadingElement | null) => {
    if (e && !focused.current) {
      focused.current = true;
      e.focus();
    }
  }, []);

  const self = all.data?.workspaces.find((w) => w.id === ws);
  const here = computers?.find((c) => c.workspaces.some((w) => w.id === ws));
  const lacks = !here ? computers?.[0] : undefined;
  const failed = settled && (all.error || feed.error || apps.error || sessions.error || !computers);
  const ready = self && feed.data && apps.data && computers && sessions.data;
  const workspace = self ? nameOrId(self, all.data!.workspaces) : "";
  const toward = nameOrId({ id: goal.id, name: goal.title }, feed.data?.goals.map((g) => ({ name: g.title })) ?? []);
  const share = shareLine(workspace, toward);
  const line = apps.data ? firstShareLine(apps.data.url, workspace, toward) : null;
  const app = session ? formatCodingApp(session.harness) : "";
  const working = session?.current_epoch?.goal;
  const home = `/app/w/${ws}`;

  return (
    <>
      <FirstSteps at={done ? 4 : 3} />
      <h1 ref={heading} tabIndex={-1} className={`${PAGE_H1} mb-5 outline-none`}>
        {done ? "Your agent is connected" : "Connect a coding agent"}
      </h1>
      <section
        aria-label="Connect a coding agent"
        className="max-w-3xl rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) px-4 py-4 text-[15px] text-(--text-1) sm:px-5"
        data-goal-created="first"
        data-share-step={!ready ? undefined : here ? "paired" : lacks ? "needs-workspace" : "first"}
      >
        {!ready ? (
          failed ? <p className="text-(--st-retry)">Couldn&apos;t read what this step needs just now. Reload the page to try again, or finish it later from Home.</p> : <Loading />
        ) : done ? (
          <p className="max-w-prose [overflow-wrap:anywhere]" data-connected={session.session_key}>
            A {app} session{session.device && <> on {session.device.name}</>} is working toward{" "}
            {working && !working.private && working.id ? (
              <Link href={`${home}/goals/${working.id}`} className={LINK}>
                {working.title}
              </Link>
            ) : (
              "your goal"
            )}
            . When the goal changes, the session gets the new version with its next message.
          </p>
        ) : (
          <>
            <p className="mb-4 max-w-prose [overflow-wrap:anywhere]">
              <Link href={`${home}/goals/${goal.id}`} dir="auto" className={LINK}>
                {goal.title}
              </Link>{" "}
              is saved. Now choose a project folder: each new Claude Code or Codex session you start there opens with this goal.
            </p>
            <ol className="flex flex-col gap-5">
              {here ? (
                <Part name="computer" state="done" title={<>{here.name} is connected</>} />
              ) : lacks ? (
                <Part name="computer" state="now" title={<>Give {lacks.name} this workspace</>}>
                  <p>
                    It is connected to Align, but can&apos;t use {self.name} yet. Add the workspace to it on{" "}
                    <Link href="/app/devices" className={LINK}>
                      Your computers
                    </Link>
                    .
                  </p>
                </Part>
              ) : (
                <Part name="computer" state="now" title="Connect this computer">
                  {line ? (
                    <CopyLine line={line} main>
                      <p className="min-w-0 flex-1 basis-56">
                        Open a terminal in the project folder and paste this.
                        {line.includes("npm install --global") && " It needs Node 24 or later, and installs the align command if this computer doesn't have it."}
                      </p>
                    </CopyLine>
                  ) : (
                    <p>This server&apos;s address can&apos;t be turned into a command. The Apps tab has the address to copy.</p>
                  )}
                  <p>Your browser opens a page to approve this computer. If it doesn&apos;t, open the link in the terminal. Check that both show the same code, then press Approve.</p>
                </Part>
              )}
              <Part name="session" state={here ? "now" : "later"} title="Share the folder and start a session">
                {pairedBefore ? (
                  here && (
                    <CopyLine line={share} main>
                      <p className="min-w-0 flex-1 basis-56">Open a terminal in the project folder and paste this.</p>
                    </CopyLine>
                  )
                ) : null}
                <p>
                  The terminal asks whether to share the folder: answer y. Then start a new Claude Code or Codex session in it. In Codex, first open{" "}
                  <code className="rounded-[6px] bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[13px] text-(--text-1)">/hooks</code> and trust the Align hooks.
                </p>
                <p>Before you answer, the terminal lists what Align receives: mainly times, models and token counts, never your prompts, replies or code.</p>
                {here && !pairedBefore && (
                  <details data-closed-terminal>
                    <summary className="cursor-pointer py-1 font-medium text-(--text-1) underline decoration-(--line-strong) underline-offset-4">Closed the terminal?</summary>
                    <div className="mt-2">
                      <CopyLine line={share}>
                        <p className="min-w-0 flex-1 basis-56">Open one in the project folder and paste this. It only shares the folder.</p>
                      </CopyLine>
                    </div>
                  </details>
                )}
              </Part>
            </ol>
          </>
        )}
        <p role="status" className={done ? "sr-only" : "mt-5 text-[14px] text-(--text-2) empty:hidden"} data-connect-status>
          {!ready ? "" : done ? "Your agent is connected." : here ? "Waiting for your first session. This page updates by itself." : lacks ? "This page updates by itself." : "Waiting for your terminal. This page updates by itself."}
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-(--line) pt-4">
          <Link href={home} className={done ? PRIMARY : `inline-flex min-h-[44px] items-center text-[15px] sm:min-h-[36px] ${LINK}`} data-first-home>
            {done ? "Open Home" : "Finish later"}
          </Link>
          {!done && (
            <p className="text-[14px] text-(--text-2)">
              Home keeps these steps. Using another AI app? See the{" "}
              <Link href={`${home}/apps#connect`} className={LINK}>
                Apps tab
              </Link>
              .
            </p>
          )}
        </div>
      </section>
    </>
  );
}
