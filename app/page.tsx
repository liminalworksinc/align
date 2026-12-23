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
import { FOR_WHOM, WHAT_IT_DOES, WHY_NOW } from "./_landing/words";

export const metadata: Metadata = {
  title: "Align · Keep every coding agent on the approved plan",
  description: `${WHY_NOW} ${WHAT_IT_DOES}`,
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
          <h1 className="font-display text-[48px] leading-[1.03] tracking-[-0.015em] text-(--text-1) max-sm:text-[36px]">
            Keep every coding agent on the approved plan.
          </h1>
          <p className="mt-4 max-w-[64ch] text-[17px] leading-[1.55] text-(--text-2) max-sm:text-[16px]">
            {FOR_WHOM} {WHY_NOW} {WHAT_IT_DOES}
          </p>
          <p className="mt-3 max-w-[64ch] text-[15px] leading-[1.55] text-(--text-3)">
            Works with Claude Code, Codex, Cursor, Gemini CLI and Antigravity. By default, sharing a session sends metadata only: no prompts, replies or code.
          </p>
          <Suspense fallback={<LandingHeroActionsFallback />}>
            <LandingHeroActions />
          </Suspense>
        </section>

        {/* The interactive Northstar preview */}
        <NorthstarDemo
          footer={
            <Suspense fallback={<LandingDemoFooterFallback />}>
              <LandingDemoFooter />
            </Suspense>
          }
        />

        {/* What it does, and what it does not */}
        <LandingPillars />
      </main>

      <LandingFooter />
    </div>
  );
}
