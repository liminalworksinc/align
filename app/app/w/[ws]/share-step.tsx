"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { CopyLine } from "../../_ui/copy-line";
import { Select, useApi, type WsSummary } from "../../_ui/kit";
import type { Goal } from "../../_ui/types";
import { firstShareLine, nameOrId, onThisComputer, shareLine } from "@/lib/paste-lines";
import { iso } from "@/lib/v2/text-core.mts";

// The next step after a goal, on Home (first-run.tsx) and on the Goals tab after a workspace's first goal: one filled-in
// terminal command that shares a project folder toward the goal, so the sessions a coding app starts there open with it,
// then what the person will see.

const POLL_MS = 5000;

interface Computer {
  id: string;
  name: string;
  revoked_at: string | null;
  workspaces: { id: string }[];
}

/** This person's computers that are paired, or null until they are read. While none can use workspace `ws` they are read
 *  again every few seconds: approving one happens on another page, and changes the command here. */
export function useComputers(ws: string, on: boolean): { computers: Computer[] | null; settled: boolean } {
  const { data, loading, reload } = useApi<{ devices: Computer[] }>(on ? "/api/v2/devices" : null);
  const computers = data?.devices.filter((c) => !c.revoked_at) ?? null;
  const waiting = on && !computers?.some((c) => c.workspaces.some((w) => w.id === ws));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, reload]);
  return { computers, settled: !loading };
}

/** `goal`: the goal to start with (the one just created); else the newest one this person's sessions can work toward.
 *  `deciding`: the goals with a change below that waits for this person. A computer that is paired gets the share alone:
 *  pairing it again would end the sharing of the sessions on it. */
export function ShareStep({ ws, workspaces, goals, url, computers, goal, deciding = [] }: { ws: string; workspaces: WsSummary[]; goals: Goal[]; url: string; computers: Computer[]; goal?: string; deciding?: string[] }) {
  const [picked, setPicked] = useState<string | null>(goal ?? null);
  const self = workspaces.find((w) => w.id === ws);
  const mine = goals.filter((g) => g.status === "active" && g.bindable);
  const chosen = mine.find((g) => g.id === picked) ?? mine.at(-1);
  if (!self) return null;
  if (!chosen) {
    // Someone made a goal and gave it no team: the way on is one request to its owner.
    const teamless = self.teams.length ? goals.findLast((g) => g.status === "active" && g.level !== "company" && !g.team) : undefined;
    const link = "font-medium text-(--text-1) underline underline-offset-2";
    const set = (words: string) => (
      <Link href={`/app/w/${ws}/goals#new-goal`} className={link}>
        {words}
      </Link>
    );
    return (
      <p className="text-(--text-2)" data-share-step="no-goal">
        A session can work toward your own goals and your team&apos;s, and none here is yours yet.{" "}
        {teamless ? (
          <>
            <Link href={`/app/w/${ws}/goals/${teamless.id}`} className={link}>
              <bdi>{teamless.title}</bdi>
            </Link>{" "}
            has no team: ask {iso(teamless.owner.name)} to give it yours, or {set("set your own goal")}.
          </>
        ) : (
          <>{set("Set one")}, or ask a workspace owner to add you to a team.</>
        )}
      </p>
    );
  }
  const workspace = nameOrId(self, workspaces);
  const toward = nameOrId({ id: chosen.id, name: chosen.title }, goals.map((g) => ({ name: g.title })));
  const here = computers.find((c) => c.workspaces.some((w) => w.id === ws));
  const paired = here ?? computers[0];
  const line = paired ? shareLine(workspace, toward) : firstShareLine(url, workspace, toward);
  const code = "rounded-[6px] bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[13px] text-(--text-1) [overflow-wrap:anywhere]";
  return (
    <div className="flex min-w-0 flex-col gap-2 text-[14px] text-(--text-2)" data-share-step={here ? "paired" : paired ? "needs-workspace" : "first"}>
      {mine.length > 1 && (
        <div className="max-w-md">
          <Select aria-label="Goal the sessions work toward" value={chosen.id} onChange={(e) => setPicked(e.target.value)}>
            {mine.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title}
              </option>
            ))}
          </Select>
        </div>
      )}
      {paired && (
        <p data-share-computer>
          <span className="font-medium text-(--text-1) [overflow-wrap:anywhere]">{paired.name}</span>{" "}
          {here ? (
            <>is connected, and no session is shared here yet. If you have shared a folder, start a new Claude Code or Codex session in it: it then shows here.</>
          ) : (
            <>
              is connected to Align but can&apos;t use this workspace yet. First give it the workspace on{" "}
              <Link href="/app/devices" className="font-medium text-(--text-1) underline underline-offset-2">
                Your computers
              </Link>
              .
            </>
          )}
        </p>
      )}
      {line ? (
        <CopyLine line={line} main>
          <p className="min-w-0 flex-1 basis-56 font-medium text-(--text-1)">
            {here ? "To share a folder, paste this into a terminal in it:" : "Paste this into a terminal, in the folder of a project you work on:"}
            {!paired && line.includes("npm install --global") && <span className="block font-normal text-(--text-2)">It needs Node 24 or later, and installs the align command if this computer doesn&apos;t have it.</span>}
          </p>
        </CopyLine>
      ) : (
        <p>This server&apos;s address can&apos;t be turned into a command. The Apps tab has the address to copy.</p>
      )}
      <p className="font-medium text-(--text-1)">What you will see</p>
      <ol className="ml-5 list-decimal [overflow-wrap:anywhere]">
        {!paired && <li>The terminal links to a page where you approve this computer (on a Mac it opens by itself). Check that the code is the one in the terminal and that {self.name} is ticked, then press Approve.</li>}
        <li>The terminal shows the folder and what Align sends about its sessions (times, models and token counts, never prompts, replies or code). Answer y. It may also ask about recording commits: either answer is fine.</li>
        <li>
          Start a new Claude Code or Codex session in that folder. It opens with &ldquo;{chosen.title}&rdquo;, its measures and its limits. In Codex, open <code className={code}>/hooks</code> first and trust the Align hooks.
        </li>
        {deciding.includes(chosen.id) && <li>Approve and launch the change that waits below: the running session gets the new version.</li>}
      </ol>
      {paired && !onThisComputer(url) && (
        <p>
          On another computer, connect that one first: the{" "}
          <Link href={`/app/w/${ws}/apps#connect`} className="font-medium text-(--text-1) underline underline-offset-2">
            Apps tab
          </Link>{" "}
          has the command.
        </p>
      )}
    </div>
  );
}

/** The step on a page that has read none of what it needs: it appears whole once that is read. */
export function NextStep({ ws, goal }: { ws: string; goal: string }) {
  const all = useApi<{ workspaces: WsSummary[] }>("/api/v2/workspaces");
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const apps = useApi<{ url: string }>(`/api/v2/workspaces/${ws}/apps`);
  const { computers, settled } = useComputers(ws, true);
  if (all.loading || feed.loading || apps.loading || !settled) return null;
  if (!all.data || !feed.data || !apps.data || !computers) return <p className="text-(--st-retry)">Couldn&apos;t read what the next step needs just now. Home shows it too.</p>;
  return <ShareStep ws={ws} workspaces={all.data.workspaces} goals={feed.data.goals} url={apps.data.url} computers={computers} goal={goal} />;
}
