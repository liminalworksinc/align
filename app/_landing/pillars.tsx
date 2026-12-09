import Link from "next/link";

const PILLARS = [
  {
    eyebrow: "01 · Versioned plans",
    accent: "text-(--between)",
    title: "Approving is never silently launching",
    body: "Propose goal updates, collect explicit owner approvals with a full decision record, and choose the exact moment running sessions receive version 2.",
  },
  {
    eyebrow: "02 · Offline fail-closed hooks",
    accent: "text-(--st-launched)",
    title: "Sub-300 ms local enforcement, zero prompt proxy",
    body: "Local hooks for Claude Code, Codex, Antigravity, Cursor, and Gemini CLI enforce goal holds and inject launched deltas offline with BYOK providers (OpenAI, Anthropic, or local OpenAI-compatible).",
  },
  {
    eyebrow: "03 · patch_worktree & Teammate Inbox",
    accent: "text-(--st-approved)",
    title: "Zero-Docker draft branches with instant undo",
    body: "Review and hand off isolated agent edits via zero-Docker patch_worktree with macOS Touch ID or Linux TTY approvals, local secret redaction, draft-branch landing, and one-command rollback.",
  },
] as const;

export function LandingPillars() {
  return (
    <section aria-label="Core guarantees" className="mt-10 grid gap-4 md:grid-cols-3">
      {PILLARS.map((p) => (
        <article key={p.eyebrow} className="flex flex-col gap-2 rounded-(--radius-m) border border-(--line) bg-(--bg-panel) p-5">
          <p className={`font-mono text-[11px] uppercase tracking-[0.1em] ${p.accent}`}>{p.eyebrow}</p>
          <h3 className="text-[18px] font-semibold text-(--text-1)">{p.title}</h3>
          <p className="text-[14px] leading-relaxed text-(--text-2)">{p.body}</p>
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
          <span>Local-first multiplayer control plane for coding agents.</span>
        </div>
        <div className="flex flex-wrap items-center gap-4">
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
