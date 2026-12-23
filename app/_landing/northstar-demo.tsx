"use client";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { NORTHSTAR_PREVIEW_INBOX, NORTHSTAR_PROPOSED_MEASURE, NORTHSTAR_SECURITY_GOAL, SAMPLE_NAME, SAMPLE_UPDATE_NOTE } from "@/lib/v2/sample-data";

type DemoStep = "approve" | "launch" | "inbox";
type ProposalStage = "pending" | "approved" | "launched";
type InboxState = "waiting" | "once" | "always" | "declined";

const STEP_LIST: { id: DemoStep; num: string; label: string }[] = [
  { id: "approve", num: "1", label: "Approve the change" },
  { id: "launch", num: "2", label: "Launch or hold" },
  { id: "inbox", num: "3", label: "Teammate requests" },
];

const GOAL = NORTHSTAR_SECURITY_GOAL;
const REQUEST = NORTHSTAR_PREVIEW_INBOX;
/** The two sample sessions, both already working on the goal. */
const SESSIONS = ["Claude Code", "Codex"];
/** Word for word what the align agent gives a session (packages/align-agent/src/shared/envelope.ts renderDelta and
 *  holdReason, hooks/handlers.ts TELL_USER). scripts/test-v2.mjs compares them. */
const HOLD_REFUSAL = `Align: ${GOAL.approver} paused all agents on goal "${GOAL.title}". Work resumes when they release it. Your changes so far stay in place. Tell the user and wait for instructions.`;

type Tone = "pending" | "approved" | "launched" | "declined" | "receipt" | "neutral";
const PROPOSAL: Record<ProposalStage, { tone: Tone; word: string; record: string }> = {
  pending: { tone: "pending", word: "Waiting for approval", record: "No decision yet." },
  approved: { tone: "approved", word: "Approved, not launched", record: "Approved by you. Not launched." },
  launched: { tone: "launched", word: "Version 2 launched", record: "Approved by you, then launched by you as version 2." },
};
/** What each answer to a teammate's request does, as the page Teammate requests and `align drafts` do it. */
const INBOX: Record<InboxState, { tone: Tone; word: string; now: string; draft?: string }> = {
  waiting: {
    tone: "pending",
    word: "Waiting for you",
    now: `Until you allow it, none of its contents leave ${REQUEST.sender}'s computer. You see who sent it, what kind it is, its size and a short summary.`,
  },
  once: {
    tone: "approved",
    word: "Allowed once",
    now: `${REQUEST.sender}'s computer sends this one request to yours. It lands in your inbox and changes none of your files.`,
  },
  always: {
    tone: "launched",
    word: "Always allowed",
    now: `This request and later edit requests from ${REQUEST.sender} arrive without asking you, until you remove the permission.`,
    draft: `If you also turn on draft branches for ${REQUEST.sender}, each edit can be drafted on a new branch such as ${REQUEST.draftBranch}. Your working files are not touched.`,
  },
  declined: {
    tone: "declined",
    word: "Declined",
    now: `The request is closed. None of its contents left ${REQUEST.sender}'s computer.`,
  },
};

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

// A button that can't be pressed now is aria-disabled, not disabled: disabling the one just pressed would drop the
// keyboard off it. So each press below checks for itself whether it applies.
const primaryBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--accent) bg-(--accent) px-3.5 py-1.5 text-[14px] font-medium text-(--text-on-accent) transition-[background-color,border-color,opacity] hover:border-(--accent-hover) hover:bg-(--accent-hover) aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-sm:min-h-[44px]";
const secondaryBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-3.5 py-1.5 text-[14px] font-medium text-(--text-1) transition-[background-color,border-color,opacity] hover:bg-(--bg-overlay) aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-sm:min-h-[44px]";
const dangerBtn =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--st-declined) bg-(--st-declined-soft) px-3.5 py-1.5 text-[14px] font-medium text-(--st-declined) transition-[background-color,border-color,opacity] hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-sm:min-h-[44px]";

const textBtn = "text-[13px] font-medium text-(--text-2) underline underline-offset-2 hover:text-(--text-1)";

/** The goal's limit, always with the words that make it a limit: without them it reads as something to do. */
function MustNot({ className }: { className: string }) {
  return (
    <p className={className}>
      <span className="font-medium text-(--st-pending)">Must not:</span> <span className="text-(--text-2)">{GOAL.limit.text}</span>
    </p>
  );
}

export function NorthstarDemo({ footer }: { footer: ReactNode }) {
  const [step, setStep] = useState<DemoStep>("approve");
  // Two separate facts, as in the app: how far the change got, and whether the goal is on hold. Only an approved change
  // launches, and only Release the hold ends a hold.
  const [proposal, setProposal] = useState<ProposalStage>("pending");
  const [held, setHeld] = useState(false);
  const [inbox, setInbox] = useState<InboxState>("waiting");
  /** What the last button did, said once to a screen reader: words and colours change all over the panel. */
  const [said, setSaid] = useState("");

  const tabs = useRef(new Map<DemoStep, HTMLButtonElement>());
  /** Show a step and put the keyboard on its tab: from the arrow keys, and from a Next button that leaves with its step.
   *  Steps 1 and 2 share a panel, so the page stays where it is and, on a phone, the next button comes up under the thumb. */
  const goTo = (id: DemoStep) => {
    setStep(id);
    tabs.current.get(id)?.focus({ preventScroll: id !== "inbox" });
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

  const version = proposal === "launched" ? 2 : 1;

  /** The box that shows what a press did. On a phone it lies below the screen, so the page moves just far enough to show it. */
  const result = useRef<HTMLDivElement>(null);
  const showResult = () => requestAnimationFrame(() => result.current?.scrollIntoView({ block: "nearest" }));

  const approve = () => {
    if (proposal !== "pending") return;
    setProposal("approved");
    setSaid("Approved, not launched. Both agents keep version 1.");
    showResult();
  };
  const launch = () => {
    if (proposal !== "approved") return;
    setProposal("launched");
    // A refused tool call carries no note, so during a hold the version waits for the next prompt.
    setSaid(
      held
        ? "Version 2 launched. Both agents get it at their next prompt. The goal is still on hold, so their next edit is blocked."
        : "Version 2 launched. Both agents get it at their next prompt or tool call.",
    );
    showResult();
  };
  const hold = () => {
    setHeld(true);
    setSaid("Goal on hold. The next edit is blocked for both agents.");
    showResult();
  };
  const release = () => {
    setHeld(false);
    setSaid(`Hold released. Both agents can edit again, on version ${version}.`);
    showResult();
  };
  const answer = (to: InboxState) => {
    if (inbox !== "waiting") return;
    setInbox(to);
    setSaid(`${INBOX[to].word}. ${INBOX[to].now}`);
    showResult();
  };
  const reset = () => {
    setStep("approve");
    setProposal("pending");
    setHeld(false);
    setInbox("waiting");
    setSaid("Preview reset. Both agents have version 1.");
  };

  return (
    <section
      id="demo"
      aria-label="Interactive Northstar preview"
      className="scroll-mt-20 rounded-(--radius-l) border border-(--line-strong) bg-(--bg-panel) p-5 max-sm:scroll-mt-28 max-sm:p-4"
      data-landing-demo
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-(--line) pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="al-lbl">Interactive preview</span>
            <StatusPill tone="neutral">Fictional: {SAMPLE_NAME}</StatusPill>
          </div>
          <h2 className="mt-1.5 text-[20px] font-semibold text-(--text-1)">Approve a change, launch it, then stop an agent</h2>
        </div>
        <button type="button" onClick={reset} className={textBtn}>
          Reset preview
        </button>
      </div>

      <div role="tablist" aria-label="Preview steps" onKeyDown={onTabKey} className="mb-5 grid grid-cols-3 gap-2 max-[359px]:grid-cols-1">
        {STEP_LIST.map((item) => {
          const active = step === item.id;
          const done =
            (item.id === "approve" && proposal !== "pending") || (item.id === "launch" && proposal === "launched") || (item.id === "inbox" && inbox !== "waiting");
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
              className={`relative flex min-h-[44px] items-center justify-between gap-2 rounded-(--radius-s) border px-3 py-2 text-left text-[14px] transition-[background-color,border-color,color] max-sm:items-start max-sm:px-2 max-sm:text-[13px] ${
                active
                  ? "border-(--accent-text) bg-(--accent-soft) font-medium text-(--text-1)"
                  : "border-(--line) bg-(--bg-inset) text-(--text-2) hover:border-(--line-strong) hover:text-(--text-1)"
              }`}
            >
              <span className="flex min-w-0 items-center gap-2 max-sm:flex-col max-sm:items-start max-sm:gap-1">
                <span
                  className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] ${
                    active ? "bg-(--accent) text-(--text-on-accent)" : done ? "tint-approved text-(--st-approved)" : "bg-(--bg-raised) text-(--text-3)"
                  }`}
                >
                  {item.num}
                </span>
                <span>{item.label}</span>
              </span>
              {done && <span className="whitespace-nowrap font-mono text-[11px] text-(--st-approved) max-sm:absolute max-sm:top-2.5 max-sm:right-2">done</span>}
            </button>
          );
        })}
      </div>

      <p role="status" className="sr-only" data-demo-said>
        {said}
      </p>

      <div role="tabpanel" id="demo-panel" aria-labelledby={`demo-tab-${step}`}>
        {step !== "inbox" ? (
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
            {/* The goal, the proposed change and what the reader can do. The agents' panel follows right after the buttons,
                so on a phone what a button did shows just below it. */}
            <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="al-lbl">The plan: a {GOAL.team} team goal</p>
                  <h3 className="mt-0.5 text-[18px] font-semibold text-(--text-1)">{GOAL.title}</h3>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <StatusPill tone={PROPOSAL[proposal].tone}>{PROPOSAL[proposal].word}</StatusPill>
                  {held && <StatusPill tone="declined">On hold</StatusPill>}
                </div>
              </div>

              <div className="rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-3 text-[13px]">
                <p className="al-lbl mb-2">Proposed change: version 1 to version 2</p>
                <ul className="flex flex-col gap-1.5 text-(--text-2)">
                  {GOAL.measures.map((m) => (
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
                <MustNot className="mt-2.5 border-t border-(--line) pt-2 text-[12px]" />
              </div>

              <p className="font-mono text-[12px] text-(--text-3)">
                Decision record: <span className="text-(--text-2)" data-demo-record>{PROPOSAL[proposal].record}</span>
              </p>

              {step === "approve" ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className={primaryBtn} aria-disabled={proposal !== "pending"} onClick={approve} data-demo-action="approve">
                      {proposal === "pending" ? "Approve the change" : "Approved"}
                    </button>
                    {proposal !== "pending" && (
                      <button type="button" className={secondaryBtn} onClick={() => goTo("launch")} data-demo-action="next-launch">
                        Next: launch or hold
                      </button>
                    )}
                  </div>
                  <p className="text-[13px] text-(--text-3)">
                    {proposal === "pending"
                      ? `You are the ${GOAL.approver}, who approves changes to this goal. Approving records your decision and sends nothing to the agents.`
                      : proposal === "approved"
                        ? "Approving sent nothing: both agents keep version 1 until you launch version 2."
                        : "You approved this change, then launched it. Both agents have version 2."}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className={primaryBtn} aria-disabled={proposal !== "approved"} onClick={launch} data-demo-action="launch">
                      {proposal === "pending" ? "Approve first, then launch" : proposal === "approved" ? "Launch version 2" : "Version 2 launched"}
                    </button>
                    <button type="button" className={held ? secondaryBtn : dangerBtn} onClick={held ? release : hold} data-demo-action="hold">
                      {held ? "Release the hold" : "Hold the goal"}
                    </button>
                    <button type="button" className={secondaryBtn} onClick={() => goTo("inbox")} data-demo-action="next-inbox">
                      Next: teammate requests
                    </button>
                  </div>
                  <p className="text-[13px] text-(--text-3)">
                    {proposal === "pending" && (
                      <>
                        Nobody has approved version 2 yet, so it can&apos;t be launched.{" "}
                        <button type="button" onClick={() => goTo("approve")} className={textBtn} data-demo-action="back-approve">
                          Approve it in step 1
                        </button>
                        .{" "}
                      </>
                    )}
                    {held
                      ? "Both agents are blocked until you press Release the hold. Launching does not release it."
                      : proposal === "launched"
                        ? "Both agents have version 2. Now hold the goal to see what happens to their next edit."
                        : "Holding the goal blocks each agent's next edit."}
                  </p>
                </>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4 text-[13px]">
              <p className="al-lbl">Two agents already working on this goal</p>
              <ul className="flex flex-col gap-2">
                {SESSIONS.map((app) => (
                  <li
                    key={app}
                    data-demo-session={app}
                    data-version={version}
                    data-blocked={held}
                    className={`flex flex-wrap items-center gap-1.5 rounded-(--radius-s) border bg-(--bg-panel) px-3 py-2 ${held ? "border-(--st-declined)/50" : "border-(--line-strong)"}`}
                  >
                    <span className="text-[14px] font-medium text-(--text-1) sm:mr-auto">{app}</span>
                    <StatusPill tone={version === 2 ? "launched" : "neutral"}>Version {version}</StatusPill>
                    <StatusPill tone={held ? "declined" : "receipt"}>{held ? "Next edit blocked" : "In the agent's context"}</StatusPill>
                  </li>
                ))}
              </ul>

              <div
                ref={result}
                data-demo-told
                className={`scroll-mt-20 scroll-mb-4 rounded-(--radius-s) border p-3 leading-relaxed ${
                  held
                    ? "border-(--st-declined)/50 bg-(--st-declined-soft) text-(--text-1)"
                    : version === 2
                      ? "border-(--st-launched)/50 bg-(--st-launched-soft) text-(--text-1)"
                      : "border-(--line-strong) bg-(--bg-panel) text-(--text-2)"
                }`}
              >
                <p className="mb-1.5 font-medium text-(--text-1)">
                  {held ? "What each agent gets instead of its next edit" : version === 2 ? "Added to each agent's context at its next prompt or tool call" : "What each agent was told when it started"}
                </p>
                {held ? (
                  <p className="font-mono text-[12px]">{HOLD_REFUSAL}</p>
                ) : version === 2 ? (
                  <p className="font-mono text-[12px]">{SAMPLE_UPDATE_NOTE}</p>
                ) : (
                  <>
                    <p>
                      {GOAL.title}, version 1. Measures: {GOAL.measures.map((m) => `${m.text} (${m.target})`).join(", ")}.
                    </p>
                    <MustNot className="mt-1" />
                  </>
                )}
              </div>

              <p className="mt-auto border-t border-(--line) pt-2.5 text-[12px] text-(--text-3)">
                The plan and its limits reach an agent as context and block nothing. A hold blocks its tools, once its computer has synced, until someone releases it or the person at that computer runs <code className="font-mono whitespace-nowrap">align stop-sharing</code>.
              </p>
            </div>
          </div>
        ) : (
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]" data-demo-inbox>
            <div className="flex min-w-0 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="al-lbl">{REQUEST.action} from a teammate</p>
                  <h3 className="mt-0.5 text-[18px] font-semibold text-(--text-1)">{REQUEST.summary}</h3>
                </div>
                <StatusPill tone={INBOX[inbox].tone}>{INBOX[inbox].word}</StatusPill>
              </div>

              <dl className="grid gap-1.5 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-3 text-[13px] sm:grid-cols-2">
                <div>
                  <dt className="text-(--text-3)">From</dt>
                  <dd className="text-(--text-1)">
                    {REQUEST.sender} ({REQUEST.team})
                  </dd>
                </div>
                <div>
                  <dt className="text-(--text-3)">Size</dt>
                  <dd className="text-(--text-1)">{REQUEST.bytesLabel}</dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={primaryBtn} aria-disabled={inbox !== "waiting"} onClick={() => answer("once")} data-demo-action="allow-once">
                  Allow once
                </button>
                <button type="button" className={secondaryBtn} aria-disabled={inbox !== "waiting"} onClick={() => answer("always")} data-demo-action="always-allow">
                  Always allow edit requests
                </button>
                <button type="button" className={dangerBtn} aria-disabled={inbox !== "waiting"} onClick={() => answer("declined")} data-demo-action="decline">
                  Decline
                </button>
              </div>
            </div>

            <div ref={result} className="flex min-w-0 scroll-mt-20 scroll-mb-4 flex-col gap-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4 text-[13px]" data-demo-inbox-state={inbox}>
              <p className="al-lbl">What happens to it</p>
              <p className="text-[14px] text-(--text-1)">{INBOX[inbox].now}</p>
              {INBOX[inbox].draft && <p className="text-[14px] text-(--text-2)">{INBOX[inbox].draft}</p>}
            </div>
          </div>
        )}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-(--line) pt-4">
        {footer}
        <span className="text-[13px] text-(--text-3)">Sample data. Nothing you press here is sent anywhere.</span>
      </div>
    </section>
  );
}
