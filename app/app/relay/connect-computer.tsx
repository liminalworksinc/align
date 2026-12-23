"use client";

import Link from "next/link";
import { AGENT_RELEASE, agentInstallLine, shq } from "@/lib/paste-lines";
import type { TakingComputer } from "@/lib/v2/relay/shared";
import { CopyLine } from "../_ui/copy-line";

const TITLE: Record<Exclude<TakingComputer, "ready">, string> = {
  none: "Requests are delivered to your computer, and none is connected yet.",
  turn_on: "Your computer does not take requests yet.",
  add_workspace: "Your computer is not connected to this workspace yet.",
};

export function Cmd({ children }: { children: string }) {
  return <code className="inline-block max-w-full rounded-[6px] border border-(--line) bg-(--bg-raised) px-1.5 font-mono text-[13px] text-(--text-1) [overflow-wrap:anywhere]">{children}</code>;
}

/** How to call Align on a computer: by its full path where it was only just installed, since the folder may not be on PATH. */
export const alignOn = (state: TakingComputer) => (state === "none" ? "~/.local/bin/align" : "align");

/** Said after a command that came after 0.5.0, for as long as that is the version this page installs. */
export const LATER = AGENT_RELEASE?.version === "0.5.0" ? " (in versions after 0.5.0)" : "";

/** The command that allows drafts of this person's edit requests. `who` is an address, or a label that ends with one. */
export function draftsOn(who: string, state: TakingComputer): string {
  const word = /\(([^()\s]+)\)$/.exec(who)?.[1] ?? who;
  return `${alignOn(state)} drafts ${/^[\w@.+-]+$/.test(word) ? word : shq(word)} on`;
}

const STEP = "min-w-0 flex-1 basis-56";
const INSTALL = "Install Align and sign in. It needs Node 24 or later and no administrator rights. When your browser opens, tick this workspace and approve the computer.";

/**
 * What is left to do before a request can reach a computer of this person, with the lines to paste. Nothing when one is
 * ready. Rendered only once the server has answered, so never on the server itself.
 */
export function ConnectComputer({ state }: { state: TakingComputer }) {
  if (state === "ready") return null;
  const install = agentInstallLine(`${window.location.origin}/api/mcp`);
  return (
    <div data-connect-computer={state} className="space-y-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4 text-[14px] text-(--text-2)">
      <p className="font-medium text-(--text-1)">{TITLE[state]}</p>
      <ol className="list-decimal space-y-3 pl-5">
        {state === "none" && (
          <li>
            {install ? (
              <CopyLine line={install}>
                <p className={STEP}>{INSTALL}</p>
              </CopyLine>
            ) : (
              INSTALL
            )}
          </li>
        )}
        {state === "add_workspace" ? (
          <li>
            Give it this workspace under{" "}
            <Link href="/app/devices" className="font-medium text-(--accent-text) underline underline-offset-2">
              Your computers
            </Link>
            . If you have not turned requests on there, run <Cmd>align on</Cmd> next.
          </li>
        ) : (
          <li>
            <CopyLine line={`${alignOn(state)} on`}>
              <p className={STEP}>
                {state === "none"
                  ? "Turn requests on. This sets up your approval key and asks for the key of your model provider."
                  : "Turn requests on there. This sets up your approval key, which you confirm in this browser."}{" "}
                On Linux, add <Cmd>--allow-software-key</Cmd>.
              </p>
            </CopyLine>
          </li>
        )}
        <li>
          <CopyLine line={`${alignOn(state)} supervise up`}>
            <p className={STEP}>Start the service that collects your requests, if it is not running yet, and leave it running.</p>
          </CopyLine>
        </li>
      </ol>
    </div>
  );
}
