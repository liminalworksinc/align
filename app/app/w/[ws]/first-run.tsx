"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, Btn, go, when, type WsSummary } from "../../_ui/kit";
import type { CreationOptions } from "../../_ui/server";
import { useTurnstile } from "../../_ui/turnstile";
import type { ChangeRequest, Goal, MySession } from "../../_ui/types";
import { CopyLine } from "../../_ui/copy-line";
import { ShareStep, useComputers } from "./share-step";
import { READ_TOOLS } from "@/lib/mcp/read-tools";
import { claudeCodeLine } from "@/lib/paste-lines";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";
import { onItsWay } from "@/lib/v2/plan-words.mts";
import { count } from "@/lib/v2/plural.mts";
import { SAMPLE_NAME, SAMPLE_REASON, SAMPLE_UPDATE_NOTE } from "@/lib/v2/sample-data";

// The Home's first-run card (main #47, on v2): shown until this person has connected an agent. In a workspace with goals
// it leads with the one step that brings a goal into a coding session: the filled-in command that shares a project
// folder (share-step.tsx). Connecting an AI app over MCP is the second way, with what it can read
// (lib/mcp/read-tools.ts, checked against the server's tools/list), what it can't do, and its status as Align sees it.
//
// LIM-2472 (ruling 9b5b870f; founder rulings 9fae06af and eaa5cf92): first run is part of the Home, not a separate
// screen, and it ends by rule, never by a dismiss: it stays until this person has shared a session here (Home then names
// it in the card's place) or an app they connected has made a request, whether or not goals exist. A waiting decision is
// never hidden behind setup: the Home puts this panel ABOVE its list. Viewers get no connect path (they can't connect
// one), and no panel at all once a goal exists. On the theme tokens throughout.
//
// While shown it reads the apps, the computers and the sessions every few seconds (only while the tab is visible).

const POLL_MS = 5000;

export interface FirstRunApp {
  id: string;
  name: string;
  approved_at: string;
  last_used_at: string | null;
  last_read_at: string | null;
  /** Who connected it (the grant's person); an owner sees everyone's apps. */
  user?: { id: string; name: string };
}

/** An app Align has seen make a request (a connection; a goal read is one too). */
export const seenApp = (a: { last_used_at: string | null; last_read_at: string | null }) => !!(a.last_used_at || a.last_read_at);

/** A change that waits for this person's decision, or for them to launch it. */
const decides = (c: ChangeRequest) => c.can.approve_and_launch || c.can.launch;

/** In place of the card once this person has shared a session here: the newest that is shared now, by name, and which
 *  version of its goal its agent has. In the sample (`next`), what to try next stands under it. */
function SharedNow({ ws, sessions, next }: { ws: string; sessions: MySession[]; next: { me: string; goals: Goal[]; changes: ChangeRequest[] } | null }) {
  const s = sessions[0];
  const app = formatCodingApp(s.harness);
  const goal = s.current_epoch?.goal ?? null;
  const opened = s.current_epoch?.goal_version_at_start ?? null;
  const has = s.plan?.version ?? null;
  const more = sessions.length - 1;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-[14px] text-(--text-2) [overflow-wrap:anywhere]" data-first-run-session={s.session_key}>
      <p>
        Shared now:{" "}
        <Link href={`/app/w/${ws}/sessions`} className="font-medium text-(--text-1) underline underline-offset-2">
          {s.repo_alias ? `${s.repo_alias} (${app})` : `${app} session`}
        </Link>
        {s.device && <> on {s.device.name}</>}
        {goal && !goal.private && <>, toward &ldquo;{goal.title}&rdquo;</>}.
        {s.plan && goal?.version !== undefined && (
          <>
            {" "}
            {has === null ? "No version of the goal recorded for it yet." : `Its agent has version ${has}${s.plan.reach === "in_context" ? ", the newest" : ""}.`} {onItsWay(s.plan.reach, goal.version)}
          </>
        )}
        {more > 0 && ` ${count(more, "more session is", "more sessions are")} shared.`}
      </p>
      {next && goal?.id && goal.title && goal.version !== undefined && opened !== null && has !== null && (
        <SampleNext
          ws={ws}
          goal={{ id: goal.id, title: goal.title, version: goal.version }}
          opened={opened}
          has={has}
          changes={next.changes.filter((c) => c.goal.id === goal.id)}
          editable={next.goals.some((g) => g.id === goal.id && g.owner.id === next.me)}
        />
      )}
    </div>
  );
}

/** The sample's one lesson, from a running session: its goal changes, and the session gets the new version. `opened`: the
 *  version the session started with; `has`: the one its agent has. `changes`: the requests to change the goal. A session
 *  that started with the newest version, with no change waiting for this person, is offered an edit of the goal. */
function SampleNext({ ws, goal, opened, has, changes, editable }: { ws: string; goal: { id: string; title: string; version: number }; opened: number; has: number; changes: ChangeRequest[]; editable: boolean }) {
  const now = goal.version;
  const change = changes.find((c) => (now > has ? c.launch === "launched" && c.version === now : decides(c)));
  const step = now > has ? "launched" : has > opened ? "reached" : change ? "waiting" : "newest";
  if (step === "newest" && !editable) return null;
  // Of the change the sample came with, what the session gets is known word for word.
  const known = change?.reason === SAMPLE_REASON && change.revision === 1;
  const link = "font-medium text-(--text-1) underline underline-offset-2";
  return (
    <div className="rounded-(--radius-m) border border-(--line-strong) px-4 py-3" data-sample-next={step}>
      <p className="font-semibold text-(--text-1)">{step === "reached" ? "The running session has the new plan" : step === "launched" ? "Now ask the session" : "Now change the plan while the session runs"}</p>
      {step === "reached" ? (
        <p>
          The goal changed while the session ran, and its agent has the new version now. Nobody copied it over. Do the same with a goal of your own:{" "}
          <Link href="/app" className={link}>
            create your workspace
          </Link>
          .
        </p>
      ) : (
        <p>
          {step === "launched" && `The goal is at version ${now} now. `}
          {step === "waiting" && (change?.state === "approved" ? `Below, press Launch v${now + 1} on “${goal.title}”, then Confirm. ` : `Below, press Review on “${goal.title}”, then Approve and launch, Review this decision and Confirm. `)}
          {step === "newest" && (
            <>
              This session opened with version {has}, the newest. Open{" "}
              <Link href={`/app/w/${ws}/goals/${goal.id}#new-version`} className={link}>
                {goal.title}
              </Link>
              , change a measure and press Save version {now + 1}.{" "}
            </>
          )}
          {step === "launched" ? "Type" : "Then type"} anything in the session, for example “What changed in my goal?” Align adds {known ? "this" : "what changed"} to your message, and the agent can answer from it{known ? ":" : "."}
        </p>
      )}
      {known && step !== "reached" && <code className="mt-2 block rounded-[8px] bg-(--bg-inset) px-3 py-2 font-mono text-[13px] text-(--text-1)">{SAMPLE_UPDATE_NOTE}</code>}
    </div>
  );
}

/** `me`: the person; first run lasts until THEY shared a session or an app they connected has made a request (an owner
 *  sees everyone's apps, and someone else's agent doesn't end this person's setup). `hasGoals`: the person can read a
 *  goal, so this panel sits above Home's list with the command. `feed`, `sessions` and `changes`: Home's own reads of the
 *  goals, of the sessions shared here and of the requests to change a goal (null until read). */
export default function FirstRun({
  ws,
  onSeen,
  onSettled,
  me,
  hasGoals = false,
  creation,
  feed,
  sessions,
  changes,
}: {
  ws: string;
  onSeen: () => void;
  /** Called once this card has its first reads (or they failed), so what is below it no longer moves. */
  onSettled?: () => void;
  me: string;
  hasGoals?: boolean;
  /** The server's rules for creating a workspace, so an empty workspace offers to create the sample only when it can. */
  creation?: CreationOptions;
  feed: { data: { goals: Goal[] } | null; loading: boolean };
  sessions: { data: { mine: MySession[] } | null; status: number; reload: () => void };
  changes: ChangeRequest[] | null;
}) {
  const [open, setOpen] = useState(false);
  // Creating the sample from an empty workspace: the same route and gate as /app's "Create the Northstar sample". The
  // bot check (hosted) is shown only once the person asks for the sample.
  const [makeSample, setMakeSample] = useState<{ asked: boolean; busy: boolean; error: string | null }>({ asked: false, busy: false, error: null });
  const bot = useTurnstile(makeSample.asked ? (creation?.captchaSiteKey ?? null) : null);
  const [apps, setApps] = useState<{ url: string; apps: FirstRunApp[]; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [list, setList] = useState<WsSummary[] | null>(null);
  const mine = sessions.data?.mine ?? null;
  // Someone who has shared a session here, stopped ones included, is past the setup: nothing below is read for them.
  const past = hasGoals && !!mine?.length;
  const { computers, settled: computersRead } = useComputers(ws, hasGoals && !past);
  const { reload: reloadSessions } = sessions;

  useEffect(() => {
    let live = true;
    api<{ workspaces: WsSummary[] }>("/api/v2/workspaces").then(
      (d) => live && setList(d.workspaces),
      () => live && setList([]),
    );
    return () => {
      live = false;
    };
  }, []);

  // This mount has seen the person with no app that made a request: only then does a seen app mean Home changed.
  const sawUnseen = useRef(false);
  // The status: read now, then every few seconds while the card is shown and the tab visible.
  useEffect(() => {
    if (past) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        try {
          const d = await api<{ url: string; apps: FirstRunApp[] }>(`/api/v2/workspaces/${ws}/apps`);
          if (!live) return;
          setApps({ ...d, at: Date.now() });
          setFailed(false);
          if (d.apps.some((a) => seenApp(a) && a.user?.id === me)) {
            // They just connected: the Home reads again. Already connected on load: nothing changed, just stop checking.
            if (sawUnseen.current) onSeen();
            return;
          }
          if (hasGoals && sawUnseen.current) reloadSessions();
          sawUnseen.current = true;
        } catch {
          if (!live) return;
          setFailed(true);
        }
      }
      timer = setTimeout(() => void check(), POLL_MS);
    };
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ws, onSeen, me, past, hasGoals, reloadSessions]);

  // Everything the card needs, or a read that failed: it then appears whole.
  const settled = list !== null && (past || ((apps !== null || failed) && (!hasGoals || ((mine !== null || sessions.status !== 0) && !feed.loading && computersRead))));
  useEffect(() => {
    if (settled) onSettled?.();
  }, [settled, onSettled]);

  if (!list || !settled) return null;
  const connected = !!apps?.apps.some((a) => seenApp(a) && a.user?.id === me);
  const self = list.find((w) => w.id === ws);
  const viewer = self?.role === "viewer";
  // An empty workspace is its own state (below), shown whether or not this person has connected an agent: the first
  // goal is the step that matters, and it must not vanish with the connect panel.
  const isSample = (w: WsSummary | undefined) =>
    Boolean(w && (w.is_sample === true || (w.is_sample === undefined && w.name === SAMPLE_NAME)));
  const sample = isSample(self) ? self : list.find((w) => isSample(w) && w.id !== ws);
  const inSample = sample?.id === ws;
  // The sample label describes the workspace, so it survives connecting an app and read-only access.
  const sampleNotice = inSample ? (
    <p data-sample-fictional className="text-[14px] text-(--text-2)">
      Northstar is fictional. Its company, teams, goals, proposal, agents and spend are made up so you can try each step.
    </p>
  ) : null;
  if (hasGoals && (viewer || connected || mine === null || mine.length > 0)) {
    const shared = mine?.filter((s) => s.state === "shared") ?? [];
    return (
      <>
        {sampleNotice}
        {shared.length > 0 && <SharedNow ws={ws} sessions={shared} next={inSample && feed.data && changes ? { me, goals: feed.data.goals, changes } : null} />}
      </>
    );
  }

  const approvedOnly = apps?.apps.filter((a) => !seenApp(a) && a.user?.id === me) ?? [];
  const line = apps ? claudeCodeLine(apps.url) : null;

  const status = failed
    ? "Couldn't check connected AI apps just now. Align tries again in a few seconds."
    : !apps
      ? "Checking…"
      : approvedOnly.length
        ? `${approvedOnly.map((a) => `${a.name}: approved ${when(a.approved_at)}, Align hasn't seen it connect yet`).join(". ")}.`
        : self?.role === "owner"
          ? "No AI app is connected to this workspace yet."
          : "You haven't connected an AI app to this workspace yet.";

  const connect = (
    <>
      {viewer ? (
        <p className="text-(--text-2)">Viewers can&apos;t connect AI apps to this workspace. Ask a workspace owner to make you a member.</p>
      ) : (
        <>
          <p className="text-(--text-2)">An app connected this way reads the goals when it asks. It gets no update by itself, and Align can&apos;t stop it.</p>
          {apps && line === null && <p className="text-(--text-2)">This server&apos;s address can&apos;t be turned into a command. Copy the URL from the Apps tab instead.</p>}
          {line && (
            <CopyLine line={line}>
              <p className="min-w-0 flex-1 basis-56 text-(--text-2)">Paste this into a terminal (sh, bash or zsh), then choose this workspace and Allow on the Align page that opens:</p>
            </CopyLine>
          )}
          <p className="text-[14px] text-(--text-2)">It adds Align to Claude Code for your user account (every folder) and starts the sign-in. It writes no hooks and no settings in your folder.</p>
          {line && <p className="text-[14px] text-(--text-2)">If the terminal says “command not found: claude”, Claude Code&apos;s terminal command is not installed on this computer. Install it, then paste the line again.</p>}
        </>
      )}
      <div>
        <p className="font-semibold text-(--text-1)">It can read, as you</p>
        <ul aria-label="What a connected agent can read" className="ml-5 list-disc text-(--text-2)">
          {READ_TOOLS.map((t) => (
            <li key={t.name} data-tool={t.name}>
              {t.reads}
              {t.agentReported ? " (agent reported, not observed by Align)" : ""}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-(--text-2)">
        <span className="font-semibold text-(--text-1)">It can&apos;t</span> propose, approve, launch or change anything here. If you allow it when you connect, it can add evidence links to change
        requests, labelled agent reported.
      </p>
      <p
        role="status"
        aria-live="polite"
        className={failed ? "text-(--st-retry)" : "text-(--text-2)"}
        data-first-run-status={failed ? "error" : !apps ? "checking" : approvedOnly.length ? "approved" : "none"}
      >
        {status}
      </p>
      <p className="text-[14px] text-(--text-2)">
        Once it connects, the Apps tab shows when it last connected (any request to Align) and, separately, when it last read the goals. Connecting is not a read.
      </p>
      <Link href={`/app/w/${ws}/apps`} className="w-fit text-[14px] font-medium text-(--text-1) underline underline-offset-2">
        Using Codex or another app? See the Apps tab.
      </Link>
    </>
  );

  // A workspace with no goals (LIM-2472 round 2): what this person can do first. An owner or member: "Set the first goal"
  // is the one filled action, then the two paths (the sample, one agent) outlined, the connect steps folded behind
  // their action. A viewer, who can do neither, gets one line.
  if (!hasGoals) {
    if (viewer)
      return (
        <p className="rounded-(--radius-m) border border-dashed border-(--line-strong) px-4 py-3 text-[14px] text-(--text-2)" data-first-run="viewer-empty">
          This workspace has no goals yet. A workspace owner or member sets them.
        </p>
      );
    const pathBtn =
      "inline-flex min-h-[40px] items-center justify-center rounded-(--radius-s) border border-(--line-strong) px-3.5 text-[14px] font-medium text-(--text-1) hover:bg-(--bg-raised) disabled:opacity-50 max-sm:min-h-[44px]";
    // The sample is always offered when it can be had: a link when this person already has one, else created on click.
    const canMake = !!creation && !creation.closed && !creation.needsCode;
    const sampleHere = sample && !inSample ? sample : null;
    const offerSample = !!sampleHere || canMake;
    const createSample = async () => {
      if (!bot.ready) {
        setMakeSample((m) => ({ ...m, asked: true }));
        return;
      }
      setMakeSample((m) => ({ ...m, asked: true, busy: true, error: null }));
      try {
        const w = await api<{ id: string }>("/api/v2/workspaces/sample", { body: {}, headers: bot.headers });
        go(`/app/w/${w.id}`);
      } catch (e) {
        bot.reset();
        setMakeSample((m) => ({ ...m, busy: false, error: e instanceof Error ? e.message : "Align couldn't create the sample just now." }));
      }
    };
    // Only what the page shows is promised.
    const next = offerSample ? "Set the first one, or look around the sample first." : !connected ? "Set the first one, or connect one agent first." : "Set the first one.";
    return (
      <section aria-label="Get started" className="min-w-0 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-panel) px-4 py-4 text-[14px] text-(--text-1)" data-first-run="empty">
        <p className="text-[16px] font-semibold">Start with a goal</p>
        <p className="mt-1 max-w-prose text-(--text-2)">A goal comes first: it is what people decide on here, and what Align sends to agents. {next}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Link
            href={`/app/w/${ws}/goals?first=1`}
            className="inline-flex min-h-[40px] items-center justify-center rounded-(--radius-s) bg-(--accent) px-3.5 text-[14px] font-medium text-(--text-on-accent) hover:bg-(--accent-hover) max-sm:min-h-[44px]"
            data-first-goal
          >
            Set the first goal
          </Link>
          {sampleHere ? (
            <Link href={`/app/w/${sampleHere.id}`} className={pathBtn} aria-label="Explore the Northstar sample (fictional)" data-sample-link>
              Explore the sample
            </Link>
          ) : (
            canMake && (
              <button type="button" className={pathBtn} disabled={makeSample.busy} onClick={() => void createSample()} aria-label="Explore the sample: create the Northstar sample (fictional)" data-sample-create>
                {makeSample.busy ? "Creating the sample…" : "Explore the sample"}
              </button>
            )
          )}
          {!connected && (
            <button type="button" className={pathBtn} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {open ? "Hide the steps" : "Connect one agent"}
            </button>
          )}
          <Link href={`/app/inbox?workspace_id=${ws}`} prefetch={false} className={pathBtn}>
            Open teammate requests
          </Link>
        </div>
        {makeSample.asked && !sampleHere && (
          <div className="mt-3 flex min-w-0 flex-col gap-1 text-[14px] text-(--text-2)">
            <p>The sample is Northstar, a made-up company in its own workspace, with goals and a change request to try. Nothing in it is real.</p>
            {bot.widget}
            {creation?.captchaSiteKey && !bot.ready && <p>Complete the check, then press Explore the sample again.</p>}
            {makeSample.error && (
              <p role="alert" className="font-medium text-(--st-declined)">
                Not created. {makeSample.error}
              </p>
            )}
          </div>
        )}
        {open && !connected && (
          <div className="mt-3 flex min-w-0 flex-col gap-2 border-t border-(--line) pt-3 text-[15px]" data-first-run-path="connect">
            {connect}
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Get started" className="min-w-0 rounded-(--radius-m) border border-dashed border-(--line-strong) px-4 py-3 text-[14px] text-(--text-1)" data-first-run="compact">
      {sampleNotice && <div className="mb-2">{sampleNotice}</div>}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <p className="font-semibold">Connect your agent</p>
          <p className="text-(--text-2)">Share a project folder toward a goal. New Claude Code and Codex sessions there open with it, and get the new version when it changes.</p>
        </div>
        {sample && !inSample && (
          <Link
            href={`/app/w/${sample.id}`}
            className="inline-flex min-h-[40px] items-center text-[14px] text-(--text-2) hover:text-(--text-1) hover:underline max-sm:min-h-[44px]"
            data-sample-link
          >
            Explore the sample
          </Link>
        )}
      </div>
      <div className="mt-2">
        {apps && feed.data && computers ? (
          <ShareStep ws={ws} workspaces={list} goals={feed.data.goals} url={apps.url} computers={computers} deciding={inSample ? changes?.filter(decides).map((c) => c.goal.id) : undefined} />
        ) : (
          <p className="text-(--st-retry)">Couldn&apos;t read what the command needs just now. Reload to try again.</p>
        )}
      </div>
      <div className="mt-3 border-t border-(--line) pt-3">
        <Btn kind="secondary" onClick={() => setOpen((o) => !o)} expanded={open}>
          {open ? "Hide the steps" : "Connect another AI app"}
        </Btn>
        {open && (
          <div className="mt-3 flex min-w-0 flex-col gap-2 text-[15px]" data-first-run-path="connect">
            {connect}
          </div>
        )}
      </div>
    </section>
  );
}
