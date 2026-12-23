import Link from "next/link";
import type { ReactNode } from "react";
import { AGENT_REPO } from "@/lib/paste-lines";

// The claims follow the README, and the last card is its limits section in short ("What Align does not do yet").
const PILLARS: { eyebrow: string; accent: string; title: string; body: ReactNode; link?: { href: string; text: string } }[] = [
  {
    eyebrow: "Approve, then launch",
    accent: "text-(--between)",
    title: "Approving is not launching",
    body: "Any member can propose a change to a goal, the plan your agents work from. Only its approvers can accept it, and that alone sends nothing. Running agents keep the version they have until the new one is launched. Then each agent gets it at its next prompt or tool call, depending on the app. A goal's owner can also save a new version directly.",
  },
  {
    eyebrow: "Hold",
    accent: "text-(--st-launched)",
    title: "Stop agents from the web app",
    // "Stop sharing" on the web leaves the hold in place; only the command, run at that computer, ends it.
    body: (
      <>
        Put a goal on hold and Align blocks the next tool call of each session your team shares toward it, once that agent&apos;s computer has synced. They stay blocked until an approver of the goal or a workspace owner releases it, or the person
        at that computer runs <code className="font-mono text-[13px] whitespace-nowrap">align stop-sharing</code>.
      </>
    ),
  },
  {
    eyebrow: "Limits",
    accent: "text-(--text-3)",
    title: "What it does not do yet",
    body: "Align does not check the work. It reaches only the sessions you share with its command-line tool, and coverage differs by agent. A goal's limits reach the agent as context and block nothing. No outside team has independently evaluated Align yet.",
    link: { href: `${AGENT_REPO}#what-align-does-not-do-yet`, text: "All the limits, on GitHub" },
  },
];

export function LandingPillars() {
  return (
    <section aria-label="What Align does and does not do" className="mt-10 grid gap-4 md:grid-cols-3">
      {PILLARS.map((p) => (
        <article key={p.eyebrow} className="flex flex-col gap-2 rounded-(--radius-m) border border-(--line) bg-(--bg-panel) p-5">
          <p className={`font-mono text-[11px] uppercase tracking-[0.1em] ${p.accent}`}>{p.eyebrow}</p>
          <h2 className="text-[18px] font-semibold text-(--text-1)">{p.title}</h2>
          <p className="text-[14px] leading-relaxed text-(--text-2)">{p.body}</p>
          {p.link && (
            <a href={p.link.href} className="text-[14px] text-(--text-2) underline decoration-(--text-3) underline-offset-2 hover:text-(--text-1) max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center">
              {p.link.text}
            </a>
          )}
        </article>
      ))}
    </section>
  );
}

export function LandingFooter() {
  return (
    <footer className="mt-14 border-t border-(--line) py-8 text-[13px] text-(--text-3)">
      <div className="mx-auto flex max-w-[1140px] flex-wrap items-center justify-between gap-4 px-6 max-sm:px-4">
        <div className="flex flex-wrap items-center gap-4">
          <span className="font-display text-[20px] leading-none text-(--text-1)">Align</span>
          <span>Open source under the MIT license.</span>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <a href={AGENT_REPO} className="underline decoration-(--line-strong) underline-offset-2 hover:text-(--text-1)">
            Code on GitHub
          </a>
          <Link href="/app/sign-in" className="underline decoration-(--line-strong) underline-offset-2 hover:text-(--text-1)">
            Sign in
          </Link>
          <Link href="/trust" className="underline decoration-(--line-strong) underline-offset-2 hover:text-(--text-1)">
            Trust and security
          </Link>
          <Link href="/privacy" className="underline decoration-(--line-strong) underline-offset-2 hover:text-(--text-1)">
            Privacy
          </Link>
        </div>
      </div>
    </footer>
  );
}
