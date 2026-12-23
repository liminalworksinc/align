// Pure, client-safe fixture constants for the fictional Northstar workspace.
// Shared between server-side sample workspace seeding (lib/v2/sample.ts) and the
// zero-login interactive preview on `/` (app/_landing/northstar-demo.tsx).

export const SAMPLE_NAME = "Northstar (sample)";

export const SAMPLE_REASON =
  "This is a sample proposal. Onboarding can't launch to regulated customers until a pen test is booked, so this asks the security goal to measure that too. In a real workspace a teammate proposes changes to a goal they don't own and the goal's owner or team lead decides. Here you own the goal, so you can approve it (then launch it, which is when agents get the new version), suggest a change, decline it, withdraw it or update it to try each step.";

/** What marks the sample's agents and its budget request: their ids. No device can send such a session key
 *  (lib/v2/sessions.ts putSession), so a real agent never reads as a sample. */
export const isSample = (id: string) => /^(sample|br_sample)_/.test(id);
/** Where a control would act on an agent. */
export const SAMPLE_AGENT_NOTE = "This is a sample: no agent runs behind it.";
export const SAMPLE_BUDGET_REASON =
  "This is a sample budget request: more for the Product team this month, for its onboarding goal. In a real workspace another owner or a lead of the team grants or declines it. You asked for this one yourself, so you can only withdraw it.";

/** The sample's one limit, on "Pass the security review". */
export const SAMPLE_LIMIT_TEXT = "Push the pen-test window past May";
export const SAMPLE_LIMIT_SOURCE = "Security review kickoff";

export interface SampleMeasureSeed {
  readonly text: string;
  readonly target: string | null;
}

export const NORTHSTAR_COMPANY_GOAL = {
  title: "Expand to regulated customers",
  measures: [{ text: "Regulated customers live", target: "3 this year" }] as readonly SampleMeasureSeed[],
} as const;

export const NORTHSTAR_PRODUCT_GOAL = {
  team: "Product",
  title: "Ship self-serve onboarding",
  measures: [{ text: "New teams set up without help", target: "80%" }] as readonly SampleMeasureSeed[],
} as const;

export const NORTHSTAR_SECURITY_GOAL = {
  team: "Security",
  title: "Pass the security review",
  version: 1,
  approver: "Security lead",
  measures: [
    { text: "Open high-severity findings", target: "0" },
    { text: "Review signed off", target: "end of quarter" },
  ] as readonly SampleMeasureSeed[],
  limit: {
    type: "must_not" as const,
    text: SAMPLE_LIMIT_TEXT,
    sourceTitle: SAMPLE_LIMIT_SOURCE,
  },
} as const;

export const NORTHSTAR_PROPOSED_MEASURE: SampleMeasureSeed = {
  text: "Pen test window booked",
  target: "end of April",
};

/** What Align adds to a session's next message once the sample's change is launched, word for word (the test "the
 *  sample's words" in packages/align-agent/test/hooks.test.ts makes it with the hook's own code). */
export const SAMPLE_UPDATE_NOTE = `[Align] Goal "${NORTHSTAR_SECURITY_GOAL.title}" is now v${NORTHSTAR_SECURITY_GOAL.version + 1} (active). Added measure: "${NORTHSTAR_PROPOSED_MEASURE.text}" (target: ${NORTHSTAR_PROPOSED_MEASURE.target}). The rest of the goal is unchanged. No added authority.`;

export const NORTHSTAR_PREVIEW_INBOX = {
  sender: "Maya Chen",
  team: "Product",
  action: "Edit request",
  repo: "northstar/onboarding",
  summary: "Add SOC 2 pen-test window check to self-serve signup route",
  files: ["src/signup/regulated-gate.ts", "test/signup/regulated-gate.test.ts"] as readonly string[],
  bytesLabel: "4.2 KB",
  redactedLabel: "1 secret redacted locally",
  draftBranch: "align/pen-test-gate-check",
  payloadDigest: "9f3a81e4d0c2b719...4d2c",
  shortDigest: "9f3a81e4",
  keyFingerprint: "8a1f 920b ... 4d2c",
  undoCommand: "align undo 9f3a81e4",
} as const;
