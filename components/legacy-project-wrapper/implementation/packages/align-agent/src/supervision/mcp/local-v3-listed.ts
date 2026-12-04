import { LOCAL_V3_LIMITS, LOCAL_V3_SEND_KINDS, type LocalV3ToolName } from "../coordination/local-v3.ts";
import { REVIEW_OBSERVATION_STATES } from "../harness/local-review-session.ts";

const S = { type: "string" } as const;
const O = { type: "object" } as const;
const A = { type: "array", items: O } as const;
const I = { type: "integer", minimum: 1 } as const;
const wait = { type: "integer", minimum: 0, maximum: LOCAL_V3_LIMITS.maxWaitSeconds } as const;
const properties = (value: Record<string, object>, required: string[] = []) => ({
  ...O, properties: value, ...(required.length ? { required } : {}), additionalProperties: false,
});
const annotations = (title: string, readOnlyHint: boolean, destructiveHint = false) => ({
  title, readOnlyHint, ...(!readOnlyHint ? { destructiveHint } : {}), idempotentHint: true, openWorldHint: false,
});
const itemResult = properties({ items: A }, ["items"]);

// Discovery only. The full validation boundary is parseLocalV3ToolInput. Never merge with LISTED or register handlers here.
const definitions = {
  align_sessions: {
    description: "List bound local sessions.",
    annotations: annotations("Local sessions", true),
    inputSchema: properties({ workstream_id: S, scope: { enum: ["mine"] } }), outputSchema: itemResult,
  },
  align_send: {
    description: "Propose a same-owner request.",
    annotations: annotations("Propose request", false),
    inputSchema: properties({ target_id: S, kind: { enum: LOCAL_V3_SEND_KINDS }, body: S, idempotency_key: S, wait_sec: wait },
      ["target_id", "kind", "body", "idempotency_key"]), outputSchema: O,
  },
  align_dispatch_plan: {
    description: "Propose a fixture plan for operator review.",
    annotations: annotations("Propose plan", false),
    inputSchema: properties({ workstream_id: S, goal: S, steps: A, verify: A, replan_if: { type: "array", items: S },
      task_id: S, parent_request_id: S, executor: { enum: ["codex", "claude", "agy"] }, pitfalls: { type: "array", items: S },
      max_budget_micros: I, idempotency_key: S }, ["workstream_id", "goal", "steps", "verify", "replan_if", "idempotency_key"]), outputSchema: O,
  },
  align_handback: {
    description: "Report a fixture result or decision needed.",
    annotations: annotations("Fixture handback", false),
    inputSchema: properties({ task_id: S, parent_request_id: S, round: I, epoch: I, idempotency_key: S,
      status: { enum: ["completed", "plan_review", "blocked", "budget_exceeded"] }, completed_steps: { type: "array", items: S },
      failed_step_id: S, diff_stat: O, decision_needed: S, verification: { enum: ["not_run", "passed", "failed"] }, spend_micros: { type: "integer", minimum: 0 } },
    ["task_id", "parent_request_id", "round", "epoch", "idempotency_key", "status", "completed_steps", "verification"]), outputSchema: O,
  },
  align_poll: {
    description: "Read local request or task metadata.",
    annotations: annotations("Poll metadata", true),
    inputSchema: properties({ id: S, wait_sec: wait }, ["id"]), outputSchema: O,
  },
  align_inbox: {
    description: "List prototype inbox metadata; no approval actions.",
    annotations: annotations("Prototype inbox", true),
    inputSchema: properties({ action: { enum: ["list"] } }, ["action"]), outputSchema: itemResult,
  },
  align_control: {
    description: "Owner-only local control shapes.",
    annotations: annotations("Owner control", false, true),
    inputSchema: properties({ action: { enum: ["stop", "grant_budget", "ack_alert"] }, target_id: S, epoch: I, budget_epoch: I,
      amount_micros: I, idempotency_key: S }, ["action", "target_id", "idempotency_key"]), outputSchema: O,
  },
} satisfies Record<LocalV3ToolName, { description: string; annotations: object; inputSchema: object; outputSchema: object }>;

export const LOCAL_V3_TOOL_NAMES = Object.freeze(Object.keys(definitions) as LocalV3ToolName[]);
const wire = JSON.stringify({ tools: LOCAL_V3_TOOL_NAMES.map((name) => ({ name, ...definitions[name] })) });

/** Fresh copy of the stand-alone proposed tools/list result. Does not opt in or register a tool. */
export function localV3ToolsListResult(): { tools: Array<{ name: LocalV3ToolName } & typeof definitions[LocalV3ToolName]> } {
  return JSON.parse(wire);
}

// Separate, disconnected local synthetic stdio catalog. Do not add these to either default tool list.

export const REVIEW_ID_PATTERN = "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$";
const reviewId = { ...S, minLength: 36, maxLength: 36, pattern: REVIEW_ID_PATTERN };
const draftFields = {
  review_id: reviewId, mode: { const: "synthetic_local" }, draft: { const: "prepared" }, grants_authority: { const: false },
};
const statusFields = Object.fromEntries(Object.entries(REVIEW_OBSERVATION_STATES).map(([key, states]) => [key, properties({
  last_confirmed: { enum: [null, ...states] }, observation: { enum: ["confirmed", "unavailable", "not_checked"] },
}, ["last_confirmed", "observation"])]));

const reviewCatalog = JSON.stringify({ tools: [{
  name: "align_review_prepare",
  description: "Stage one inert synthetic review draft locally. Does not request or grant approval and sends nothing.",
  annotations: annotations("Prepare synthetic review", false),
  inputSchema: properties({}), outputSchema: properties(draftFields, Object.keys(draftFields)),
}, {
  name: "align_review_poll",
  description: "Read last-confirmed synthetic status for this connection's draft. Not approval, delivery, or runtime STOP evidence.",
  annotations: annotations("Poll synthetic review status", true),
  inputSchema: properties({ review_id: reviewId }, ["review_id"]),
  outputSchema: properties({ ...draftFields, status: properties(statusFields, Object.keys(statusFields)) }, [...Object.keys(draftFields), "status"]),
}] });

export function localV3HarnessToolsListResult() {
  return JSON.parse(reviewCatalog) as { tools: { name: string; description: string; annotations: object; inputSchema: object; outputSchema: object }[] };
}
