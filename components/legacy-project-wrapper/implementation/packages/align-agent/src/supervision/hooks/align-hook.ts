import { classifyGateShell, type ShellClassification } from "./gate-shell.ts";
import { LOCAL_V3_LIMITS } from "../coordination/local-v3.ts";

export const GATE_HOOK_BYTES = 128 * 1024;
const MAX_RULES = 32;
const MAX_TOOLS = 32;
const actionName = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/;
const callId = /^[a-zA-Z0-9_-]{1,128}$/;
const sessionId = /^[a-zA-Z0-9_-]{1,128}$/;

export interface BudgetSnapshot {
  workstream_id: string;
  budget_epoch: number;
  hard_budget_micros: number;
  as_of: number;
  spend: {
    quality: "metered_only" | "partial" | "unknown";
    metered_micros: number | null;
    estimated_micros: number;
    unpriced_requests: number;
    evidence_through: number | null;
  };
}
export interface BudgetScope { workstream_id: string; budget_epoch: number }
export type BudgetEligibility = "under_metered_threshold" | "budget_unavailable" | "budget_threshold_reached";
const integer = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

export function isGateWorkstreamId(value: unknown): value is string {
  return typeof value === "string" && value.length <= LOCAL_V3_LIMITS.idBytes && /^ws_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

function validBudgetScope(value: unknown): value is BudgetScope {
  const scope = object(value);
  return !!scope && isGateWorkstreamId(scope.workstream_id) && integer(scope.budget_epoch, 1, LOCAL_V3_LIMITS.maxEpoch);
}

/** Threshold evidence only. The managed caller owns current binding, launch authority and reservation. */
export function evaluateManagedBudget(scope: BudgetScope, snapshot: BudgetSnapshot | null, now: number, maxAge: number): BudgetEligibility {
  if (!snapshot || !validBudgetScope(scope) || snapshot.workstream_id !== scope.workstream_id || snapshot.budget_epoch !== scope.budget_epoch
      || !integer(now, 0) || !integer(maxAge, 1) || !integer(snapshot.as_of, 0, now)
      || now - snapshot.as_of > maxAge || !integer(snapshot.hard_budget_micros, 1, LOCAL_V3_LIMITS.maxMicros)) return "budget_unavailable";
  const s = snapshot.spend;
  if (!s || s.quality !== "metered_only" || s.estimated_micros !== 0 || s.unpriced_requests !== 0
      || !integer(s.metered_micros, 0) || !integer(s.evidence_through, 0, snapshot.as_of)
      || now - s.evidence_through > maxAge) return "budget_unavailable";
  return s.metered_micros >= snapshot.hard_budget_micros ? "budget_threshold_reached" : "under_metered_threshold";
}

export type GateMode = "observe" | "enforce";
export type Gate = "routing" | "planning" | "budget" | "must_not";
type Rule = { tool: string; argvPrefix?: readonly string[] };
export interface GatePolicy {
  /** Match a native tool name exactly; no exemptions are inferred from argv or tool labels. */
  routing?: { mode: GateMode; nativeDelegationTools: readonly string[] };
  planning?: {
    mode: GateMode;
    /** Independent adapter must attest this call's exact target is confined by the fixture's artifact writer. */
    constrainedArtifactWrite?: { toolCallId: string; path: string };
  };
  budget?: { mode: GateMode; managedLaunchTools: readonly string[]; scope: BudgetScope; snapshot: BudgetSnapshot | null; now: number; maxAge: number };
  /** Owner-provided exact tool names and optional literal shell argument prefix. No prose, globs or executable policy. */
  mustNot?: { mode: GateMode; rules: readonly Rule[] };
}

const reasons = {
  native_delegation: "Use the workstream's approved delegation route.",
  planning_read_only: "This planning action is not classified as a supported read-only inspection or confined artifact write.",
  budget_unavailable: "Current, scoped metered budget evidence is unavailable for this managed launch.",
  budget_threshold_reached: "Observed metered spend has reached this workstream's managed launch threshold.",
  deterministic_rule: "This action matches an owner-defined workstream restriction.",
} as const;
type DenialCode = keyof typeof reasons;
export type GateRecord = { gate: Gate; code: DenialCode; status: "would_deny" | "denied" }
  | { status: "degraded"; code: "invalid_input" | "internal_error" | "rule_input_unavailable" };
export interface GateCallIdentity { conversationId: string; toolCallId: string; tool: string }
export interface GateDependencies {
  /** Resolver is operator/adapter-owned, scoped to the exact current fixture session. Never trust policy from stdin. */
  resolvePolicy(identity: Readonly<GateCallIdentity>): GatePolicy | undefined;
  record(event: GateRecord): void;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const writable = new Set(["Path", "Content", "Overwrite"]);
const shellArgs = new Set(["CommandLine", "IsDaemon", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "toolSummary"]);
const nativeFileReads = new Set(["read_file", "view_file", "list_directory", "list_dir", "find_by_name", "grep_search"]);
const hasName = (list: readonly string[], tool: string): boolean => {
  if (!Array.isArray(list) || list.length > MAX_TOOLS || list.some(n => typeof n !== "string" || !actionName.test(n))) throw new Error("invalid gate list");
  return list.includes(tool);
};
function applicable(mode: GateMode): GateMode {
  if (mode === "observe" || mode === "enforce") return mode;
  throw new Error("invalid gate mode");
}

/** Returns empty stdout for no opinion, advisory findings, and faults. Never returns an allow or permission override. */
export function runAlignGateHook(input: Uint8Array, deps: GateDependencies): string {
  const degrade = (code: Extract<GateRecord, { status: "degraded" }>["code"]): "" => {
    try { deps.record({ status: "degraded", code }); } catch { /* no raw input or error details */ }
    return "";
  };
  if (input.byteLength > GATE_HOOK_BYTES) return degrade("invalid_input");
  let body: Record<string, unknown> | undefined;
  try { body = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input))); }
  catch { return degrade("invalid_input"); }
  if (!body) return degrade("invalid_input");
  if (typeof body.hookEventName !== "string" || !actionName.test(body.hookEventName)) return degrade("invalid_input");
  if (body.hookEventName !== "PreToolUse") return "";
  const tc = object(body.toolCall);
  const conversationId = body.conversationId;
  const id = tc?.id;
  const tool = tc?.name;
  const args = object(tc?.args);
  if (typeof conversationId !== "string" || !sessionId.test(conversationId) || typeof id !== "string" || !callId.test(id)
      || typeof tool !== "string" || !actionName.test(tool) || !args) return degrade("invalid_input");

  try {
    const policy = deps.resolvePolicy({ conversationId, toolCallId: id, tool });
    if (!policy) return "";
    let shell: ShellClassification | undefined;
    const readShell = () => shell ??= classifyGateShell(typeof args.CommandLine === "string" ? args.CommandLine : "");
    const deny = (gate: Gate, mode: GateMode, code: DenialCode) => {
      try { deps.record({ gate, code, status: mode === "enforce" ? "denied" : "would_deny" }); }
      catch { degrade("internal_error"); } // a sink fault must not erase a computed decision
      return mode === "enforce" ? JSON.stringify({ decision: "deny", reason: reasons[code] }) : "";
    };
    let out: string;
    const { routing, planning, budget, mustNot } = policy;
    if (routing) {
      const mode = applicable(routing.mode);
      if (hasName(routing.nativeDelegationTools, tool) && (out = deny("routing", mode, "native_delegation"))) return out;
    }
    if (planning) {
      const mode = applicable(planning.mode);
      const confined = planning.constrainedArtifactWrite;
      const artifactWrite = tool === "write_file" && confined?.toolCallId === id && typeof args.Path === "string"
        && args.Path === confined.path && typeof args.Content === "string" && (args.Overwrite === undefined || args.Overwrite === false)
        && Object.keys(args).every(key => writable.has(key));
      const readOnly = nativeFileReads.has(tool) || (tool === "run_command"
        && (args.IsDaemon === undefined || args.IsDaemon === false) && Object.keys(args).every(key => shellArgs.has(key))
        && readShell().kind === "read_only");
      if (!artifactWrite && !readOnly && (out = deny("planning", mode, "planning_read_only"))) return out;
    }
    if (budget) {
      const mode = applicable(budget.mode);
      if (hasName(budget.managedLaunchTools, tool)) {
        // The caller's scope and clock are policy, not evidence. A malformed
        // policy degrades; valid policy with unavailable evidence can deny.
        if (!validBudgetScope(budget.scope) || !integer(budget.now, 0) || !integer(budget.maxAge, 1)) throw new Error("invalid budget policy");
        const eligibility = evaluateManagedBudget(budget.scope, budget.snapshot, budget.now, budget.maxAge);
        if (eligibility !== "under_metered_threshold" && (out = deny("budget", mode, eligibility))) return out;
      }
    }
    if (mustNot) {
      const mode = applicable(mustNot.mode);
      if (!Array.isArray(mustNot.rules) || mustNot.rules.length > MAX_RULES) throw new Error("invalid gate rules");
      let incomplete = false;
      for (const rule of mustNot.rules as readonly Rule[]) {
        const prefix = rule.argvPrefix;
        if (typeof rule.tool !== "string" || !actionName.test(rule.tool) || (prefix !== undefined && (rule.tool !== "run_command"
          || !Array.isArray(prefix) || prefix.length < 1 || prefix.length > 16
          || prefix.some(v => typeof v !== "string" || !v.length || v.length > 128)))) throw new Error("invalid gate rule");
        if (rule.tool !== tool) continue;
        if (prefix) {
          const parsed = readShell();
          if (parsed.kind === "unavailable") {
            if (!incomplete) degrade("rule_input_unavailable");
            incomplete = true;
            continue;
          }
          if (!parsed.stages.some(stage => prefix.every((v, i) => stage[i] === v))) continue;
        }
        if ((out = deny("must_not", mode, "deterministic_rule"))) return out;
        break;
      }
    }
    return "";
  } catch {
    return degrade("internal_error");
  }
}
