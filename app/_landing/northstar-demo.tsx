"use client";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  NORTHSTAR_COMPANY_GOAL,
  NORTHSTAR_PREVIEW_INBOX,
  NORTHSTAR_PRODUCT_GOAL,
  NORTHSTAR_PROPOSED_MEASURE,
  NORTHSTAR_SECURITY_GOAL,
  SAMPLE_NAME,
} from "@/lib/v2/sample-data";

type DemoStep = "approve" | "launch" | "inbox";
type ProposalStage = "pending" | "approved" | "launched";
type InboxState = "waiting" | "landed" | "always" | "declined" | "undone";

const STEP_LIST: { id: DemoStep; num: string; label: string }[] = [
  { id: "approve", num: "1", label: "Approve proposal" },
  { id: "launch", num: "2", label: "Launch v2 or hold" },
  { id: "inbox", num: "3", label: "Teammate inbox" },
];

type Tone = "pending" | "approved" | "launched" | "declined" | "receipt" | "neutral";
const INBOX_WORD: Record<InboxState, string> = {
  waiting: "Waiting for Touch ID",
  landed: "Landed on draft branch",
  always: "Always allow (draft branches)",
  declined: "Declined · 0 bytes uploaded",
  undone: "Rolled back via align undo",
};
const INBOX_TONE: Record<InboxState, Tone> = { waiting: "pending", landed: "approved", always: "launched", declined: "declined", undone: "neutral" };

function StatusPill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const styles = {
    pending: "border-(--st-pending) bg-(--st-pending-soft) text-(--st-pending)",
    approved: "border-(--st-approved) tint-approved text-(--st-approved)",
    launched: "border-(--st-launched) bg-(--st-launched-soft) text-(--st-launched)",
    declined: "border-(--st-declined) bg-(--st-declined-soft) text-(--st-declined)",
    receipt: "border-(--ev-receipt) bg-(--ev-receipt-soft) text-(--ev-receipt)",
    neutral: "border-(--line-strong) bg-(--bg-inset) text-(--text-2)",
  }[tone];
  return (
    <span className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] tracking-[0.04em] ${styles}`}>
      {children}
    </span>
  );
}

const primaryBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--accent) bg-(--accent) px-3.5 py-1.5 text-[14px] font-medium text-(--text-on-accent) transition-[background-color,border-color,opacity] hover:border-(--accent-hover) hover:bg-(--accent-hover) disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]";
const secondaryBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-3.5 py-1.5 text-[14px] font-medium text-(--text-1) transition-[background-color,border-color,opacity] hover:bg-(--bg-overlay) disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]";
const dangerBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--st-declined) bg-(--st-declined-soft) px-3.5 py-1.5 text-[14px] font-medium text-(--st-declined) transition-[background-color,border-color,opacity] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]";

export function NorthstarDemo({ footer }: { footer: ReactNode }) {
  const [step, setStep] = useState<DemoStep>("approve");
  const [proposal, setProposal] = useState<ProposalStage>("pending");
  const [held, setHeld] = useState(false);
  const [inbox, setInbox] = useState<InboxState>("waiting");

  const tabs = useRef(new Map<DemoStep, HTMLButtonElement>());
  /** Show a step and put the keyboard on its tab: from the arrow keys, and from a Next button that leaves with its step. */
  const goTo = (id: DemoStep) => {
    setStep(id);
    tabs.current.get(id)?.focus();
  };
  // One tab stop; the arrow keys, Home and End move between the steps and show them (the ARIA tabs pattern).
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = STEP_LIST.findIndex((s) => s.id === step);
    const last = STEP_LIST.length - 1;
    const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
    if (to === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    goTo(STEP_LIST[to].id);
  };

  const sessionVersion = proposal === "launched" ? "v2" : "v1";
  const record = held
    ? "Goal held by you (agents paused fail-closed)"
    : proposal === "launched"
      ? "Approved rev 1 -> Launched v2 by you"
      : proposal === "approved"
        ? "Approved rev 1 by you (not launched)"
        : "Waiting for Security lead review";
  const receiptState = held ? "enforced" : proposal === "launched" ? "applied" : "received";

  const approveProposal = () => {
    setProposal("approved");
  };

  const launchV2 = () => {
    setProposal("launched");
    setHeld(false);
    setStep("launch");
  };

  const toggleHold = () => {
    setHeld((h) => !h);
    setStep("launch");
  };

  const reset = () => {
    setStep("approve");
    setProposal("pending");
    setHeld(false);
    setInbox("waiting");
  };

  return (
    <section
      id="demo"
      aria-label="Interactive Northstar preview"
      className="scroll-mt-20 rounded-(--radius-l) border border-(--line-strong) bg-(--bg-panel) p-5 max-sm:p-4"
      data-landing-demo
    >
      {/* Demo top bar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-(--line) pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="al-lbl">Interactive preview</span>
            <StatusPill tone="neutral">Fictional: {SAMPLE_NAME}</StatusPill>
            <StatusPill tone="receipt">Zero login · Client-side</StatusPill>
          </div>
          <h2 className="mt-1.5 text-[20px] font-semibold text-(--text-1)">
            Try the full control loop in under 15 seconds
          </h2>
        </div>
        <button type="button" onClick={reset} className="text-[13px] font-medium text-(--text-2) underline underline-offset-2 hover:text-(--text-1)">
          Reset preview
        </button>
      </div>

      {/* 3-step segmented switcher */}
      <div role="tablist" aria-label="Preview steps" onKeyDown={onTabKey} className="mb-5 grid gap-2 sm:grid-cols-3">
        {STEP_LIST.map((item) => {
          const active = step === item.id;
          const completed =
            (item.id === "approve" && proposal !== "pending") ||
            (item.id === "launch" && (proposal === "launched" || held)) ||
            (item.id === "inbox" && inbox !== "waiting");
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`demo-tab-${item.id}`}
              ref={(el) => {
                if (el) tabs.current.set(item.id, el);
                else tabs.current.delete(item.id);
              }}
              aria-selected={active}
              aria-controls="demo-panel"
              tabIndex={active ? 0 : -1}
              onClick={() => setStep(item.id)}
              data-demo-tab={item.id}
              className={`flex min-h-[44px] items-center justify-between gap-2 rounded-(--radius-s) border px-3 py-2 text-left text-[14px] transition-[background-color,border-color,color] ${
                active
                  ? "border-(--accent-text) bg-(--accent-soft) font-medium text-(--text-1)"
                  : "border-(--line) bg-(--bg-inset) text-(--text-2) hover:border-(--line-strong) hover:text-(--text-1)"
              }`}
            >
              <span className="flex items-center gap-2">
                <span
                  className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] ${
                    active
                      ? "bg-(--accent) text-(--text-on-accent)"
                      : completed
                        ? "tint-approved text-(--st-approved)"
                        : "bg-(--bg-raised) text-(--text-3)"
                  }`}
                >
                  {completed && !active ? "ok" : item.num}
                </span>
                <span>{item.label}</span>
              </span>
              {completed && (
                <span className="font-mono text-[11px] text-(--st-approved)">done</span>
              )}
            </button>
          );
        })}
      </div>

      {/* What just happened, said once to a screen reader: the buttons change words and colours all over the pane. */}
      <p role="status" className="sr-only" data-demo-said>
        {step === "inbox" ? INBOX_WORD[inbox] : record}
      </p>

      {/* Main interactive split pane */}
      <div role="tabpanel" id="demo-panel" aria-labelledby={`demo-tab-${step}`}>
      {step !== "inbox" ? (
        <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          {/* Left: Goal proposal & launch / hold controls */}
          <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="al-lbl">{NORTHSTAR_SECURITY_GOAL.team} team goal</p>
                <h3 className="mt-0.5 text-[18px] font-semibold text-(--text-1)">{NORTHSTAR_SECURITY_GOAL.title}</h3>
              </div>
              {held ? (
                <StatusPill tone="declined">Goal held (fail-closed)</StatusPill>
              ) : proposal === "pending" ? (
                <StatusPill tone="pending">Pending approval</StatusPill>
              ) : proposal === "approved" ? (
                <StatusPill tone="approved">Approved, not yet launched</StatusPill>
              ) : (
                <StatusPill tone="launched">Launched v2</StatusPill>
              )}
            </div>

            <p className="text-[13px] text-(--text-3)">
              Contributes to <span className="text-(--text-2)">{NORTHSTAR_COMPANY_GOAL.title}</span> · Blocks{" "}
              <span className="text-(--text-2)">{NORTHSTAR_PRODUCT_GOAL.title}</span>
            </p>

            {/* Current measures + proposed diff */}
            <div className="rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-3 text-[13px]">
              <p className="al-lbl mb-2">Proposed diff (rev 1 -&gt; v2)</p>
              <ul className="flex flex-col gap-1.5 text-(--text-2)">
                {NORTHSTAR_SECURITY_GOAL.measures.map((m) => (
                  <li key={m.text} className="flex flex-wrap justify-between gap-2">
                    <span>{m.text}</span>
                    <span className="font-mono text-[12px] text-(--text-3)">{m.target}</span>
                  </li>
                ))}
                <li className="flex flex-wrap justify-between gap-2 rounded-[6px] border border-(--st-approved)/40 tint-approved px-2 py-1 text-(--text-1)">
                  <span>+ {NORTHSTAR_PROPOSED_MEASURE.text}</span>
                  <span className="font-mono text-[12px] text-(--st-approved)">{NORTHSTAR_PROPOSED_MEASURE.target}</span>
                </li>
              </ul>
              <div className="mt-2.5 border-t border-(--line) pt-2 text-[12px] text-(--text-3)">
                <span className="font-mono uppercase text-(--st-pending)">Must not:</span>{" "}
                <span className="text-(--text-2)">{NORTHSTAR_SECURITY_GOAL.limit.text}</span>{" "}
                <span>({NORTHSTAR_SECURITY_GOAL.limit.sourceTitle})</span>
              </div>
            </div>

            {/* Step controls */}
            {step === "approve" ? (
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={primaryBtn}
                    disabled={proposal !== "pending"}
                    onClick={approveProposal}
                    data-demo-action="approve"
                  >
                    {proposal === "pending" ? "Approve proposal" : "Approved (rev 1)"}
                  </button>
                  {proposal !== "pending" && (
                    <button type="button" className={secondaryBtn} onClick={() => goTo("launch")} data-demo-action="next-launch">
                      Next: Launch v2 or hold -&gt;
                    </button>
                  )}
                </div>
                {proposal === "approved" && (
                  <p className="rounded-(--radius-s) border border-(--st-approved)/40 tint-approved px-3 py-2 text-[13px] text-(--text-1)" data-demo-status="approved-not-launched">
                    Recorded: <strong className="font-semibold">Approved, not yet launched.</strong> Running sessions on the right stay on <code className="font-mono">v1</code> until you explicitly launch <code className="font-mono">v2</code>.
                  </p>
                )}
                {proposal === "pending" && (
                  <p className="text-[13px] text-(--text-3)">
                    Approver set: <span className="text-(--text-2)">{NORTHSTAR_SECURITY_GOAL.approver}</span>. Click <strong className="font-medium text-(--text-2)">Approve proposal</strong> to see why approving never silently mutates running agents.
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={primaryBtn}
                    disabled={proposal === "launched" && !held}
                    onClick={launchV2}
                    data-demo-action="launch"
                  >
                    {proposal === "launched" ? "v2 launched to sessions" : "Launch v2"}
                  </button>
                  <button
                    type="button"
                    className={held ? secondaryBtn : dangerBtn}
                    onClick={toggleHold}
                    data-demo-action="hold"
                  >
                    {held ? "Release hold" : "Hold goal"}
                  </button>
                  <button type="button" className={secondaryBtn} onClick={() => goTo("inbox")} data-demo-action="next-inbox">
                    Next: Teammate inbox -&gt;
                  </button>
                </div>
                <p className="text-[13px] text-(--text-3)">
                  {held
                    ? "Hold active: every local PreToolUse hook bound to this goal fails closed offline until an owner releases the hold."
                    : proposal === "launched"
                      ? "Version 2 is live: the local hook injected the goal delta on the next turn and recorded an applied delivery receipt."
                      : "Click Launch v2 to push the approved change to running agents, or toggle Hold goal to test fail-closed tool blocking."}
                </p>
              </div>
            )}

            {/* Compact decision record strip */}
            <div className="mt-auto border-t border-(--line) pt-2.5 font-mono text-[12px] text-(--text-3)">
              <span>Decision record: </span>
              <span className="text-(--text-2)">{record}</span>
            </div>
          </div>

          {/* Right: Live local coding agent hook pane */}
          <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4 font-mono text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--line) pb-2.5">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-full ${
                    held ? "bg-(--st-declined)" : proposal === "launched" ? "bg-(--st-launched)" : "bg-(--st-approved)"
                  }`}
                />
                <span className="font-medium text-(--text-1)">Claude Code · local hook</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusPill tone={proposal === "launched" ? "launched" : "neutral"}>Plan: {sessionVersion}</StatusPill>
                <StatusPill tone={held ? "declined" : "receipt"}>Receipt: {receiptState}</StatusPill>
              </div>
            </div>

            {held ? (
              <div className="flex flex-col gap-2.5" data-demo-hook="denied">
                <p className="text-(--text-3)">$ Edit src/signup/regulated-gate.ts</p>
                <div className="rounded-(--radius-s) border border-(--st-declined)/50 bg-(--st-declined-soft) p-3 text-[12px] leading-relaxed text-(--text-1)">
                  <p className="font-semibold text-(--st-declined)">PreToolUse DENIED (fail-closed, 38 ms offline)</p>
                  <p className="mt-1 text-(--text-2)">
                    {`{"hookSpecificOutput":{"permissionDecision":"deny","reason":"Goal held: Pass the security review"}}`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-(--text-3)">
                  <span>Delivery:</span>
                  <span className="text-(--ev-receipt)">sent -&gt; received -&gt; enforced</span>
                </div>
              </div>
            ) : proposal === "launched" ? (
              <div className="flex flex-col gap-2.5" data-demo-hook="launched-v2">
                <p className="text-(--text-3)">$ PreToolUse check · offline &lt; 300 ms</p>
                <div className="rounded-(--radius-s) border border-(--st-launched)/50 bg-(--st-launched-soft) p-3 text-[12px] leading-relaxed text-(--text-1)">
                  <p className="font-semibold text-(--st-launched)">&lt;align-goal-delta version=&quot;v1 -&gt; v2&quot;&gt;</p>
                  <p className="mt-1 text-(--text-2)">Goal: {NORTHSTAR_SECURITY_GOAL.title}</p>
                  <p className="text-(--st-approved)">+ Measure: {NORTHSTAR_PROPOSED_MEASURE.text} ({NORTHSTAR_PROPOSED_MEASURE.target})</p>
                  <p className="text-(--st-pending)">Limit (must not): {NORTHSTAR_SECURITY_GOAL.limit.text}</p>
                  <p className="font-semibold text-(--st-launched)">&lt;/align-goal-delta&gt;</p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-(--text-3)">
                  <span>Delivery:</span>
                  <span className="text-(--ev-receipt)">sent -&gt; received -&gt; applied (v2)</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5" data-demo-hook="stay-v1">
                <p className="text-(--text-3)">$ PreToolUse check · offline 24 ms</p>
                <div className="rounded-(--radius-s) border border-(--line-strong) bg-(--bg-panel) p-3 text-[12px] leading-relaxed text-(--text-2)">
                  <p className="text-(--text-1)">Active plan: {NORTHSTAR_SECURITY_GOAL.title} (v1)</p>
                  <p className="mt-1">Measures: Open high-severity findings (0), Review signed off (end of quarter)</p>
                  <p className="mt-1 text-(--st-pending)">Limit: {NORTHSTAR_SECURITY_GOAL.limit.text}</p>
                  <p className="mt-2 text-(--st-approved)">
                    {proposal === "approved"
                      ? "Status: v2 is approved, not launched. Session stays safely on v1."
                      : "Status: PreToolUse allow · No unlaunched changes injected."}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-(--text-3)">
                  <span>Delivery:</span>
                  <span className="text-(--text-2)">received (v1) · 0 prompts proxied</span>
                </div>
              </div>
            )}

            <p className="mt-auto border-t border-(--line) pt-2.5 font-sans text-[12px] text-(--text-3)">
              Hooks read local cached state only. Prompts stay directly between your machine and your BYOK provider (OpenAI, Anthropic, or local OpenAI-compatible).
            </p>
          </div>
        </div>
      ) : (
        /* Step 3: Interactive Teammate Inbox & Touch ID draft-branch preview */
        <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]" data-demo-inbox>
          <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="al-lbl">Teammate inbox · Incoming {NORTHSTAR_PREVIEW_INBOX.action}</p>
                <h3 className="mt-0.5 text-[18px] font-semibold text-(--text-1)">{NORTHSTAR_PREVIEW_INBOX.summary}</h3>
              </div>
              <StatusPill tone={INBOX_TONE[inbox]}>{INBOX_WORD[inbox]}</StatusPill>
            </div>

            <div className="rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-3 text-[13px]">
              <dl className="grid gap-1.5 sm:grid-cols-2">
                <div>
                  <dt className="font-mono text-[11px] uppercase text-(--text-3)">From</dt>
                  <dd className="text-(--text-1)">{NORTHSTAR_PREVIEW_INBOX.sender} ({NORTHSTAR_PREVIEW_INBOX.team})</dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] uppercase text-(--text-3)">Repository</dt>
                  <dd className="font-mono text-[12px] text-(--text-1)">{NORTHSTAR_PREVIEW_INBOX.repo}</dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] uppercase text-(--text-3)">Payload metadata</dt>
                  <dd className="text-(--text-2)">{NORTHSTAR_PREVIEW_INBOX.bytesLabel} · {NORTHSTAR_PREVIEW_INBOX.redactedLabel}</dd>
                </div>
                <div>
                  <dt className="font-mono text-[11px] uppercase text-(--text-3)">SHA-256 binding</dt>
                  <dd className="font-mono text-[12px] text-(--text-2)">{NORTHSTAR_PREVIEW_INBOX.payloadDigest}</dd>
                </div>
              </dl>
              <div className="mt-2.5 border-t border-(--line) pt-2 font-mono text-[12px] text-(--text-3)">
                Files: {NORTHSTAR_PREVIEW_INBOX.files.join(", ")}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={primaryBtn}
                disabled={inbox === "landed"}
                onClick={() => setInbox("landed")}
                data-demo-action="touch-id-land"
              >
                Confirm with Touch ID &amp; land draft branch
              </button>
              <button
                type="button"
                className={secondaryBtn}
                disabled={inbox === "always"}
                onClick={() => setInbox("always")}
                data-demo-action="always-allow"
              >
                Always allow (draft branches)
              </button>
              {inbox === "landed" || inbox === "always" ? (
                <button
                  type="button"
                  className={secondaryBtn}
                  onClick={() => setInbox("undone")}
                  data-demo-action="undo"
                >
                  Preview {NORTHSTAR_PREVIEW_INBOX.undoCommand}
                </button>
              ) : (
                <button
                  type="button"
                  className={dangerBtn}
                  disabled={inbox === "declined"}
                  onClick={() => setInbox("declined")}
                  data-demo-action="decline"
                >
                  Decline
                </button>
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4 font-mono text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--line) pb-2.5">
              <span className="font-medium text-(--text-1)">Local machine · patch_worktree (zero Docker)</span>
              <StatusPill tone={inbox === "declined" ? "declined" : inbox === "waiting" ? "neutral" : "receipt"}>
                Working tree: untouched
              </StatusPill>
            </div>

            {inbox === "waiting" && (
              <div className="flex flex-col gap-2 text-[12px] text-(--text-2)">
                <p className="text-(--text-1)">Zero source bytes on server before consent.</p>
                <p>1. {NORTHSTAR_PREVIEW_INBOX.sender} confirmed locally (macOS Touch ID or Linux TTY) and shared metadata only.</p>
                <p>2. Click <span className="text-(--text-1)">Confirm with Touch ID &amp; land draft branch</span> to issue a single-use SHA-256 grant and land onto <span className="text-(--st-launched)">{NORTHSTAR_PREVIEW_INBOX.draftBranch}</span>.</p>
              </div>
            )}

            {(inbox === "landed" || inbox === "always") && (
              <div className="flex flex-col gap-2 text-[12px]" data-demo-inbox-state={inbox}>
                <div className="rounded-(--radius-s) border border-(--st-approved)/50 tint-approved p-3 text-(--text-1)">
                  <p className="font-semibold text-(--st-approved)">Touch ID verified (Secure Enclave P-256)</p>
                  <p className="mt-1 text-(--text-2)">Key: {NORTHSTAR_PREVIEW_INBOX.keyFingerprint}</p>
                  <p className="text-(--text-2)">Draft branch: {NORTHSTAR_PREVIEW_INBOX.draftBranch}</p>
                  <p className="text-(--text-2)">Working files modified: 0 (isolated ref only)</p>
                  {inbox === "always" && (
                    <p className="mt-1 text-(--st-launched)">Standing rule saved: Maya Chen -&gt; draft branches only.</p>
                  )}
                </div>
                <p className="text-(--text-3)">
                  Receipt recorded: <span className="text-(--ev-receipt)">align sent {NORTHSTAR_PREVIEW_INBOX.shortDigest}</span> · Inspect with <span className="text-(--text-2)">align drafts</span> or revert with <span className="text-(--text-2)">{NORTHSTAR_PREVIEW_INBOX.undoCommand}</span>.
                </p>
              </div>
            )}

            {inbox === "declined" && (
              <div className="rounded-(--radius-s) border border-(--st-declined)/50 bg-(--st-declined-soft) p-3 text-[12px] text-(--text-1)" data-demo-inbox-state="declined">
                <p className="font-semibold text-(--st-declined)">Request declined</p>
                <p className="mt-1 text-(--text-2)">No delivery grant was issued. 0 source bytes left {NORTHSTAR_PREVIEW_INBOX.sender}&apos;s machine.</p>
              </div>
            )}

            {inbox === "undone" && (
              <div className="rounded-(--radius-s) border border-(--line-strong) bg-(--bg-panel) p-3 text-[12px] text-(--text-1)" data-demo-inbox-state="undone">
                <p className="font-semibold text-(--text-1)">$ {NORTHSTAR_PREVIEW_INBOX.undoCommand}</p>
                <p className="mt-1 text-(--st-approved)">Removed draft ref {NORTHSTAR_PREVIEW_INBOX.draftBranch}. Repository state restored cleanly.</p>
              </div>
            )}

            <p className="mt-auto border-t border-(--line) pt-2.5 font-sans text-[12px] text-(--text-3)">
              Incoming edits land via zero-Docker <code className="font-mono">patch_worktree</code> onto isolated <code className="font-mono">align/*</code> draft branches. Your working tree is never touched without explicit apply.
            </p>
          </div>
        </div>
      )}

      </div>

      {/* Mode-aware footer */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-(--line) pt-4">
        {footer}
        <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">
          Zero external requests · MIT local core
        </span>
      </div>
    </section>
  );
}
