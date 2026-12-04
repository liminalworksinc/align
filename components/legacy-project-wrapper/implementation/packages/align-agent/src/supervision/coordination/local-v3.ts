/** Opt-in local prototype shapes. Parsing is not authorization or content sanitization. */
import { createHash } from "node:crypto";

export const LOCAL_V3_LIMITS = Object.freeze({
  idBytes: 96, idempotencyKeyBytes: 128, maxEpoch: 2_147_483_647,
  maxMicros: 1_000_000_000_000, maxTimestamp: Number.MAX_SAFE_INTEGER,
  planBytes: 16_384, packBytes: 24_000, maxWaitSeconds: 20,
  maxSteps: 25, maxFileReceipts: 64, maxRound: 100,
  routineContextBytes: 0, toolsListBytes: 4_400,
});
const L = LOCAL_V3_LIMITS;

type Rule<T> = (value: unknown, at: string) => T;
type Value<R> = R extends Rule<infer V> ? V : never;
type Optional<R extends Rule<unknown>> = { readonly optional: R };
type Fields = Record<string, Rule<unknown> | Optional<Rule<unknown>>>;
type Parsed<F extends Fields> = {
  readonly [K in keyof F as F[K] extends Rule<unknown> ? K : never]: Value<F[K]>;
} & {
  readonly [K in keyof F as F[K] extends Optional<Rule<unknown>> ? K : never]?:
    F[K] extends Optional<infer R> ? Value<R> : never;
};
function fail(at: string, message: string): never {
  // Never include input values or unknown key names in errors.
  throw new TypeError(`${at}: ${message}`);
}
function optional<R extends Rule<unknown>>(rule: R): Optional<R> { return { optional: rule }; }
function object<const F extends Fields>(fields: F): Rule<Parsed<F>> {
  return (v, at) => {
    if (typeof v !== "object" || v === null || Array.isArray(v) ||
        (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) fail(at, "expected an object");
    for (const k of Reflect.ownKeys(v)) {
      if (typeof k !== "string" || !Object.hasOwn(fields, k)) fail(at, "unknown field");
    }
    const out: Record<string, unknown> = {};
    for (const [k, rule] of Object.entries(fields)) {
      const field = Object.getOwnPropertyDescriptor(v, k);
      if (!field) {
        if (typeof rule !== "function") continue;
        fail(`${at}.${k}`, "required field");
      }
      if (!("value" in field) || !field.enumerable) fail(`${at}.${k}`, "expected a JSON value");
      out[k] = (typeof rule === "function" ? rule : rule.optional)(field.value, `${at}.${k}`);
    }
    return out as Parsed<F>;
  };
}
function oneOf<const E extends readonly string[]>(values: E): Rule<E[number]> {
  return (v, at) => typeof v === "string" && values.includes(v) ? v : fail(at, "unexpected enum value");
}
function integer(min: number, max: number): Rule<number> {
  return (v, at) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? (v || 0) :
    fail(at, `expected an integer in ${min}..${max}`);
}
function text(max: number, pattern?: RegExp): Rule<string> {
  return (v, at) => {
    if (typeof v !== "string" || !v.length || v.length > max || Buffer.byteLength(v, "utf8") > max ||
        !v.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v) || (pattern && pattern.exec(v)?.[0] !== v)) {
      fail(at, `expected valid text up to ${max} UTF-8 bytes`);
    }
    return v;
  };
}
function list<R extends Rule<unknown>>(item: R, max: number, min = 0): Rule<readonly Value<R>[]> {
  return (v, at) => {
    if (!Array.isArray(v) || v.length < min || v.length > max || Reflect.ownKeys(v).length !== v.length + 1) {
      fail(at, `expected an array with ${min}..${max} items`);
    }
    const out: Value<R>[] = [];
    for (let i = 0; i < v.length; i++) {
      const field = Object.getOwnPropertyDescriptor(v, i);
      if (!field || !("value" in field) || !field.enumerable) fail(`${at}[${i}]`, "expected a JSON value");
      out.push(item(field.value, `${at}[${i}]`) as Value<R>);
    }
    return out;
  };
}
function distinct<T>(values: readonly T[], at: string): void {
  if (new Set(values).size !== values.length) fail(at, "expected distinct entries");
}
function bounded<T>(rule: Rule<T>, bytes: number): Rule<T> {
  return (v, at) => {
    const out = rule(v, at);
    if (Buffer.byteLength(JSON.stringify(out), "utf8") > bytes) fail(at, `object exceeds ${bytes} UTF-8 bytes`);
    return out;
  };
}

const id = text(L.idBytes, /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const wsId = text(L.idBytes, /^ws_[A-Za-z0-9][A-Za-z0-9_-]*$/);
const sessionId = text(L.idBytes, /^sess_[A-Za-z0-9][A-Za-z0-9_-]*$/);
const requestId = text(L.idBytes, /^req_[A-Za-z0-9][A-Za-z0-9_-]*$/);
const taskId = text(L.idBytes, /^task_[A-Za-z0-9][A-Za-z0-9_-]*$/);
const episodeId = text(L.idBytes, /^ep_[A-Za-z0-9][A-Za-z0-9_-]*$/);
const key = text(L.idempotencyKeyBytes, /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const sha256 = text(64, /^[0-9a-f]{64}$/);
const gitSha = text(64, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const time = integer(0, L.maxTimestamp);
const epoch = integer(1, L.maxEpoch);
const micropayment = integer(1, L.maxMicros);
const micros = integer(0, L.maxMicros);
const round = integer(1, L.maxRound);
// Lexical path conservatism only. A consumer must separately prove realpath containment in the fixture.
const relativePath: Rule<string> = (v, at) => {
  const p = text(240, /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)(v, at);
  if (p.split("/").some((part) => part === "." || part === ".." || part.toLowerCase() === ".git")) fail(at, "unsafe relative path");
  return p;
};

const workstreamRule = object({
  workstream_id: wsId, owner_id: id, repo_id: id, base_sha: gitSha, policy_version: epoch,
  budget_epoch: epoch, soft_budget_micros: micros, hard_budget_micros: micropayment,
  fixture_kind: oneOf(["docs_typo", "config_compat"]), created_at: time, updated_at: time,
});
export type LocalV3Workstream = Value<typeof workstreamRule>;
export function parseLocalV3Workstream(value: unknown): LocalV3Workstream {
  const out = workstreamRule(value, "workstream");
  if (out.soft_budget_micros > out.hard_budget_micros || out.updated_at < out.created_at) fail("workstream", "inconsistent budget or timestamps");
  return out;
}

const sessionRule = object({
  session_id: sessionId, workstream_id: wsId, role: oneOf(["orchestrator", "executor", "general"]),
  epoch, phase: oneOf(["idle", "planning", "executing", "reviewing", "stopped"]),
  hook_health: oneOf(["unknown", "verified", "unverified", "bypassed", "unsupported"]), last_heartbeat_at: time,
});
export type LocalV3Session = Value<typeof sessionRule>;
export function parseLocalV3Session(value: unknown): LocalV3Session { return sessionRule(value, "session"); }

export const LOCAL_V3_SEND_KINDS = Object.freeze(["message", "task", "constraint"] as const);
export const LOCAL_V3_REQUEST_KINDS = Object.freeze([...LOCAL_V3_SEND_KINDS, "dispatch_plan", "handback"] as const);
export const LOCAL_V3_REQUEST_STATES = Object.freeze(["queued", "delivered", "acknowledged", "completed", "rejected", "cancelled", "expired"] as const);
export type LocalV3RequestState = (typeof LOCAL_V3_REQUEST_STATES)[number];
const transitions: Record<LocalV3RequestState, readonly LocalV3RequestState[]> = {
  queued: ["delivered", "rejected", "cancelled", "expired"],
  delivered: ["acknowledged", "rejected", "cancelled", "expired"],
  acknowledged: ["completed", "rejected", "cancelled", "expired"],
  completed: [], rejected: [], cancelled: [], expired: [],
};
/** Eligibility only; Wave 1 must also enforce current binding, epoch and expiry atomically. */
export function canTransitionLocalV3Request(from: LocalV3RequestState, to: LocalV3RequestState): boolean {
  return Object.hasOwn(transitions, from) && transitions[from].includes(to);
}
const handbackStatuses = ["completed", "plan_review", "blocked", "budget_exceeded"] as const;
const verificationStates = ["not_run", "passed", "failed"] as const;
const decisionCodes = ["ambiguous_requirement", "compatibility_conflict", "verification_failed"] as const;

const requestRule = object({
  request_id: requestId, workstream_id: wsId, sender_id: id, target_session_id: sessionId, target_epoch: epoch,
  kind: oneOf(LOCAL_V3_REQUEST_KINDS), state: oneOf(LOCAL_V3_REQUEST_STATES),
  idempotency_key: key, intent_digest: sha256, task_id: optional(taskId), round: optional(round),
  parent_request_id: optional(requestId), created_at: time, updated_at: time, expires_at: time,
  handback_status: optional(oneOf(handbackStatuses)), verification: optional(oneOf(verificationStates)),
  decision_needed: optional(oneOf(decisionCodes)),
});
export type LocalV3Request = Value<typeof requestRule>;
export function parseLocalV3Request(value: unknown): LocalV3Request {
  const r = requestRule(value, "request");
  const roundKind = r.kind === "dispatch_plan" || r.kind === "handback";
  if ((r.task_id !== undefined) !== roundKind || (r.round !== undefined) !== roundKind ||
      (r.parent_request_id !== undefined) !== (r.kind === "handback" || (r.round ?? 0) > 1) ||
      r.request_id === r.parent_request_id || r.updated_at < r.created_at || r.expires_at <= r.created_at ||
      (r.state === "expired" ? r.updated_at < r.expires_at : r.updated_at >= r.expires_at)) {
    fail("request", "inconsistent lineage or timestamps");
  }
  if ((r.kind === "handback") !== (r.handback_status !== undefined) ||
      (r.kind === "handback") !== (r.verification !== undefined) ||
      (r.handback_status === "plan_review") !== (r.decision_needed !== undefined) ||
      (r.handback_status === "completed" && r.verification !== "passed")) fail("request", "inconsistent handback receipt");
  return r;
}

// Inert, synthetic DTO only: no match, persistence, transition to queued, or grant conversion API.
const standingRule = object({
  rule_id: text(L.idBytes, /^rule_[A-Za-z0-9][A-Za-z0-9_-]*$/), workstream_id: wsId,
  owner_id: id, sender_id: id, allowed_kinds: list(oneOf(LOCAL_V3_SEND_KINDS), 3, 1),
  max_budget_micros: micros, created_at: time, expires_at: time, revoked_at: optional(time),
});
export type LocalV3StandingRulePrototype = Value<typeof standingRule>;
export function parseLocalV3StandingRulePrototype(value: unknown): LocalV3StandingRulePrototype {
  const r = standingRule(value, "standing_rule_prototype");
  distinct(r.allowed_kinds, "standing_rule_prototype.allowed_kinds");
  if (r.owner_id === r.sender_id || r.expires_at <= r.created_at || (r.revoked_at !== undefined && r.revoked_at < r.created_at)) {
    fail("standing_rule_prototype", "inconsistent scope or timestamps");
  }
  return r;
}

export const LOCAL_V3_ALERT_MILESTONES = Object.freeze(["budget_50", "budget_80", "budget_soft", "budget_100"] as const);
const alertRule = object({
  episode_id: episodeId, workstream_id: wsId, kind: oneOf(LOCAL_V3_ALERT_MILESTONES), budget_epoch: epoch,
  state: oneOf(["open", "acknowledged", "resolved"]), occurrence_count: integer(1, L.maxEpoch),
  first_seen_at: time, last_seen_at: time, acknowledged_at: optional(time), resolved_at: optional(time),
});
export type LocalV3AlertEpisode = Value<typeof alertRule>;
export function parseLocalV3AlertEpisode(value: unknown): LocalV3AlertEpisode {
  const r = alertRule(value, "alert");
  if (r.last_seen_at < r.first_seen_at || (r.acknowledged_at !== undefined && r.acknowledged_at < r.first_seen_at) ||
      (r.resolved_at !== undefined && (r.resolved_at < r.last_seen_at || r.resolved_at < (r.acknowledged_at ?? 0))) ||
      (r.state === "open" && r.acknowledged_at !== undefined) || (r.state === "acknowledged" && r.acknowledged_at === undefined) ||
      (r.state === "resolved") !== (r.resolved_at !== undefined)) fail("alert", "inconsistent alert state or timestamps");
  return r;
}

const stepRule = object({ id, action: text(1200), files: list(relativePath, 12, 1) });
const verifyRule = object({ check: oneOf(["docs_assertion", "config_compat_assertion"]), expect: oneOf(["pass"]) });
const dispatchRule = bounded(object({
  workstream_id: wsId, task_id: optional(taskId), parent_request_id: optional(requestId),
  executor: optional(oneOf(["codex", "claude", "agy"])), goal: text(1000),
  steps: list(stepRule, L.maxSteps, 1), verify: list(verifyRule, 4, 1),
  replan_if: list(oneOf(decisionCodes), 3, 1), pitfalls: optional(list(text(384), 12)),
  max_budget_micros: optional(micropayment), idempotency_key: key,
}), L.planBytes);
export type LocalV3DispatchPlan = Value<typeof dispatchRule>;
export function parseLocalV3DispatchPlan(value: unknown): LocalV3DispatchPlan {
  const p = dispatchRule(value, "dispatch_plan");
  if ((p.task_id === undefined) !== (p.parent_request_id === undefined)) fail("dispatch_plan", "a later round needs its task and parent request");
  distinct(p.steps.map((step) => step.id), "dispatch_plan.steps");
  for (const step of p.steps) distinct(step.files, "dispatch_plan.steps.files");
  distinct(p.verify.map((v) => v.check), "dispatch_plan.verify");
  distinct(p.replan_if, "dispatch_plan.replan_if");
  return p;
}

const stats = object({ files: integer(0, 1000), additions: integer(0, 1_000_000), deletions: integer(0, 1_000_000) });
const handbackRule = object({
  task_id: taskId, parent_request_id: requestId, round, epoch, idempotency_key: key,
  status: oneOf(["completed", "plan_review", "blocked", "budget_exceeded"]),
  completed_steps: list(id, L.maxSteps), failed_step_id: optional(id), diff_stat: optional(stats),
  decision_needed: optional(oneOf(decisionCodes)), verification: oneOf(verificationStates),
  spend_micros: optional(micros),
});
export type LocalV3Handback = Value<typeof handbackRule>;
export function parseLocalV3Handback(value: unknown): LocalV3Handback {
  const h = handbackRule(value, "handback");
  distinct(h.completed_steps, "handback.completed_steps");
  if ((h.status === "plan_review") !== (h.decision_needed !== undefined) ||
      (h.failed_step_id !== undefined && h.completed_steps.includes(h.failed_step_id)) ||
      (h.status === "completed" && (h.verification !== "passed" || !h.completed_steps.length || h.failed_step_id !== undefined))) {
    fail("handback", "inconsistent handback status");
  }
  return h;
}

const fileRule = object({ path: relativePath, event_id: integer(1, L.maxTimestamp),
  op: oneOf(["read", "write", "edit", "delete"]), sha256: optional(sha256) });
const packRule = bounded(object({
  workstream_id: wsId, task_id: taskId, dispatch_request_id: requestId, round,
  source_session_id: sessionId, target_session_id: sessionId, target_epoch: epoch,
  base_sha: gitSha, head_sha: gitSha, files: list(fileRule, L.maxFileReceipts), diff_stat: stats,
}), L.packBytes);
/** Local-only references; no logs, excerpts, patches, file bytes or commands. Never routine injected context. */
export type LocalV3ContextPack = Value<typeof packRule>;
export function parseLocalV3ContextPack(value: unknown): LocalV3ContextPack {
  const p = packRule(value, "context_pack");
  if (p.source_session_id === p.target_session_id) fail("context_pack", "source and target must differ");
  distinct(p.files.map((f) => f.event_id), "context_pack.files");
  return p;
}

const wait_sec = optional(integer(0, L.maxWaitSeconds));
const sessionsRule = object({ workstream_id: optional(wsId), scope: optional(oneOf(["mine"])) });
const sendRule = object({ target_id: sessionId, kind: oneOf(LOCAL_V3_SEND_KINDS), body: text(4096), idempotency_key: key, wait_sec });
const pollRule = object({ id: text(L.idBytes, /^(?:req|task)_[A-Za-z0-9][A-Za-z0-9_-]*$/), wait_sec });
const inboxRule = object({ action: oneOf(["list"]) });
const stopRule = object({ action: oneOf(["stop"]), target_id: sessionId, epoch, idempotency_key: key });
const grantRule = object({ action: oneOf(["grant_budget"]), target_id: wsId, amount_micros: micropayment, budget_epoch: epoch, idempotency_key: key });
const ackRule = object({ action: oneOf(["ack_alert"]), target_id: episodeId, idempotency_key: key });
const controlRule: Rule<Value<typeof stopRule> | Value<typeof grantRule> | Value<typeof ackRule>> = (v, at) => {
  const action = typeof v === "object" && v !== null ? Object.getOwnPropertyDescriptor(v, "action")?.value : undefined;
  switch (action) {
    case "stop": return stopRule(v, at);
    case "grant_budget": return grantRule(v, at);
    case "ack_alert": return ackRule(v, at);
    default: return fail(at, "unknown owner control");
  }
};
const toolRules = {
  align_sessions: sessionsRule, align_send: sendRule, align_dispatch_plan: parseLocalV3DispatchPlan,
  align_handback: parseLocalV3Handback, align_poll: pollRule, align_inbox: inboxRule, align_control: controlRule,
} as const;
export type LocalV3ToolName = keyof typeof toolRules;
export type LocalV3ToolInput<K extends LocalV3ToolName> = Value<(typeof toolRules)[K]>;
export function parseLocalV3ToolInput<K extends LocalV3ToolName>(name: K, value: unknown): LocalV3ToolInput<K> {
  if (!Object.hasOwn(toolRules, name)) fail("tool", "unknown tool");
  return toolRules[name](value, name) as LocalV3ToolInput<K>;
}

/** Stable, local-only replay fingerprint for validated mutations. Neither a transfer digest nor a proof of authority.
 * Keep the full digest private. wait_sec is a read preference; compare trusted bindings separately in the write tx.
 */
export function localV3IntentDigest(
  name: "align_send" | "align_dispatch_plan" | "align_handback" | "align_control", input: unknown,
): string {
  if (name !== "align_send" && name !== "align_dispatch_plan" && name !== "align_handback" && name !== "align_control") {
    fail("tool", "expected a mutation");
  }
  const { idempotency_key: _key, ...intent } = parseLocalV3ToolInput(name, input);
  if ("wait_sec" in intent) delete intent.wait_sec;
  return createHash("sha256").update(JSON.stringify(["align-local-v3-intent-1", name, intent])).digest("hex");
}
