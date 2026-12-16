import type { Metadata } from "next";
import { Suspense } from "react";
import {
  LandingDemoFooter,
  LandingDemoFooterFallback,
  LandingHeader,
  LandingHeaderFallback,
  LandingHeroActions,
  LandingHeroActionsFallback,
} from "./_landing/header";
import { NorthstarDemo } from "./_landing/northstar-demo";
import { LandingFooter, LandingPillars } from "./_landing/pillars";

export const metadata: Metadata = {
  title: "Align · Keep every coding agent on the approved plan",
  description:
    "Versioned goals, offline fail-closed hooks, zero-Docker patch_worktree draft branches with macOS Touch ID / Linux TTY approvals, and BYOK support for Claude Code, Codex, Antigravity, Cursor, and Gemini CLI.",
};

export default function Page() {
  return (
    <div className="min-h-screen bg-(--bg-page) text-(--text-1) [overflow-wrap:anywhere]">
      <Suspense fallback={<LandingHeaderFallback />}>
        <LandingHeader />
      </Suspense>

      <main className="mx-auto max-w-[1140px] px-6 pt-12 pb-6 max-sm:px-4 max-sm:pt-8">
        {/* Hero */}
        <section className="mb-10 max-w-[780px]">
          <p className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-full border border-(--line-strong) bg-(--bg-panel) px-3 py-1 font-mono text-[12px] text-(--text-2)">
            <span className="inline-block h-2 w-2 rounded-full bg-(--accent-text)" />
            <span>
              Versioned goals, zero-Docker patch_worktree, and Teammate Inbox for Claude Code, Codex, Antigravity, Cursor &amp; Gemini CLI
            </span>
          </p>
          <h1 className="mt-4 font-display text-[48px] leading-[1.03] tracking-[-0.015em] text-(--text-1) max-sm:text-[36px]">
            Keep every coding agent on the approved plan.
          </h1>
          <p className="mt-4 max-w-[64ch] text-[17px] leading-[1.55] text-(--text-2) max-sm:text-[16px]">
            People approve and launch goal versions with an auditable record. Local fail-closed hooks keep Claude Code, Codex, Antigravity, Cursor, and Gemini CLI in sync with BYOK providers (OpenAI, Anthropic, or local OpenAI-compatible) without proxying your prompts or model traffic.
          </p>
          <Suspense fallback={<LandingHeroActionsFallback />}>
            <LandingHeroActions />
          </Suspense>
        </section>

        {/* Interactive <15s Northstar Preview */}
        <NorthstarDemo
          footer={
            <Suspense fallback={<LandingDemoFooterFallback />}>
              <LandingDemoFooter />
            </Suspense>
          }
        />

        {/* Core guarantees */}
        <LandingPillars />
      </main>

      <LandingFooter />
    </div>
  );
}
