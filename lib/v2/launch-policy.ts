import { audit, get, run, tx } from "./db";
import { V2Error, badRequest } from "./errors";
import { nowIso } from "./ids";
import type { PolicyPrincipal } from "./policy";
import type { Body } from "./validate";
import { memberPrincipal, need } from "./workspaces";

// Optional workspace launch policies (migration 46). Policies are advisory defaults and guardrails delivered read-only
// during device sync for Align-launched sessions and local hooks; they cannot stop sessions started outside Align.

export const LAUNCH_POLICY_SCHEMA = 46;

export const LAUNCH_TIERS = ["fast", "standard", "frontier"] as const;
export type LaunchTier = (typeof LAUNCH_TIERS)[number];

export const LAUNCH_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type LaunchEffort = (typeof LAUNCH_EFFORTS)[number];

export const CLOUD_SESSION_POLICIES = ["allow", "warn", "block"] as const;
export type CloudSessionPolicy = (typeof CLOUD_SESSION_POLICIES)[number];

export const BINARY_CAPABILITY_POLICIES = ["allow", "block"] as const;
export type BinaryCapabilityPolicy = (typeof BINARY_CAPABILITY_POLICIES)[number];

export const MAX_ALLOWED_MCP_NAMES = 50;
export const MIN_SESSION_BUDGET_USD = 0.01;
export const MAX_SESSION_BUDGET_USD = 10_000;

/** Safe MCP server identifier: starts with ASCII alphanumeric, followed by letters, digits, ., _, or - (max 64 chars). */
const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

export interface WorkspaceLaunchPolicy {
  default_tier: LaunchTier | null;
  max_effort_without_approval: LaunchEffort | null;
  allow_cloud_sessions: CloudSessionPolicy;
  allow_live_chrome: BinaryCapabilityPolicy;
  allow_remote_plugins: BinaryCapabilityPolicy;
  allowed_mcp_names: string[] | null;
  default_session_budget_usd: number | null;
  updated_at: string | null;
  updated_by: string | null;
}

export interface WorkspaceLaunchPolicyInput {
  default_tier: LaunchTier | null;
  max_effort_without_approval: LaunchEffort | null;
  allow_cloud_sessions: CloudSessionPolicy;
  allow_live_chrome: BinaryCapabilityPolicy;
  allow_remote_plugins: BinaryCapabilityPolicy;
  allowed_mcp_names: string[] | null;
  default_session_budget_usd: number | null;
}

export interface WorkspaceLaunchPolicyResponse extends WorkspaceLaunchPolicy {
  available: boolean;
}

const MUTABLE_KEYS = new Set<string>([
  "default_tier",
  "max_effort_without_approval",
  "allow_cloud_sessions",
  "allow_live_chrome",
  "allow_remote_plugins",
  "allowed_mcp_names",
  "default_session_budget_usd",
]);

export function defaultLaunchPolicy(): WorkspaceLaunchPolicy {
  return {
    default_tier: null,
    max_effort_without_approval: null,
    allow_cloud_sessions: "allow",
    allow_live_chrome: "allow",
    allow_remote_plugins: "allow",
    allowed_mcp_names: null,
    default_session_budget_usd: null,
    updated_at: null,
    updated_by: null,
  };
}

/** Whether this database includes migration 46 (`v2_workspaces.launch_policy_json`). */
export const hasLaunchPolicySchema = (): boolean =>
  (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= LAUNCH_POLICY_SCHEMA;

function enumOrNull<T extends string>(b: Body, key: string, allowed: readonly T[]): T | null {
  const v = b[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || CONTROL_CHAR_RE.test(v) || !(allowed as readonly string[]).includes(v)) {
    throw badRequest(`${key} must be one of ${allowed.join(", ")}, or null`);
  }
  return v as T;
}

function enumOrDefault<T extends string>(b: Body, key: string, allowed: readonly T[], fallback: T): T {
  const v = b[key];
  if (v === undefined) return fallback;
  if (typeof v !== "string" || CONTROL_CHAR_RE.test(v) || !(allowed as readonly string[]).includes(v)) {
    throw badRequest(`${key} must be one of ${allowed.join(", ")}`);
  }
  return v as T;
}

function validateAllowedMcpNames(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) throw badRequest("allowed_mcp_names must be a list of MCP server names or null");
  if (v.length > MAX_ALLOWED_MCP_NAMES) {
    throw badRequest(`allowed_mcp_names can contain at most ${MAX_ALLOWED_MCP_NAMES} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") throw badRequest("allowed_mcp_names entries must be strings");
    if (CONTROL_CHAR_RE.test(item) || item.includes("..") || !MCP_NAME_RE.test(item)) {
      throw badRequest("allowed_mcp_names entries must be safe MCP server names (letters, digits, '.', '_', '-', up to 64 characters)");
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateSessionBudgetUsd(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw badRequest("default_session_budget_usd must be a finite number or null");
  }
  if (v < MIN_SESSION_BUDGET_USD || v > MAX_SESSION_BUDGET_USD) {
    throw badRequest(`default_session_budget_usd must be between ${MIN_SESSION_BUDGET_USD} and ${MAX_SESSION_BUDGET_USD}`);
  }
  return v;
}

/** Strictly validate a PUT launch policy body: rejects empty objects, unknown keys, invalid enums, out-of-range numbers, and control chars. */
export function validateLaunchPolicyInput(b: unknown): WorkspaceLaunchPolicyInput {
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    throw badRequest("Send a JSON object");
  }
  const body = b as Body;
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw badRequest("Send a non-empty JSON object");
  }
  for (const key of keys) {
    if (!MUTABLE_KEYS.has(key)) {
      throw badRequest(`Unknown launch policy field "${key}"`);
    }
  }
  return {
    default_tier: enumOrNull(body, "default_tier", LAUNCH_TIERS),
    max_effort_without_approval: enumOrNull(body, "max_effort_without_approval", LAUNCH_EFFORTS),
    allow_cloud_sessions: enumOrDefault(body, "allow_cloud_sessions", CLOUD_SESSION_POLICIES, "allow"),
    allow_live_chrome: enumOrDefault(body, "allow_live_chrome", BINARY_CAPABILITY_POLICIES, "allow"),
    allow_remote_plugins: enumOrDefault(body, "allow_remote_plugins", BINARY_CAPABILITY_POLICIES, "allow"),
    allowed_mcp_names: validateAllowedMcpNames(body.allowed_mcp_names),
    default_session_budget_usd: validateSessionBudgetUsd(body.default_session_budget_usd),
  };
}

/** Safely parse a stored JSON blob from `v2_workspaces.launch_policy_json`, falling back cleanly on corruption. */
export function parseStoredLaunchPolicy(raw: string | null | undefined): WorkspaceLaunchPolicy | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  try {
    const validated = validateLaunchPolicyInput({
      default_tier: rec.default_tier,
      max_effort_without_approval: rec.max_effort_without_approval,
      allow_cloud_sessions: rec.allow_cloud_sessions,
      allow_live_chrome: rec.allow_live_chrome,
      allow_remote_plugins: rec.allow_remote_plugins,
      allowed_mcp_names: rec.allowed_mcp_names,
      default_session_budget_usd: rec.default_session_budget_usd,
    });
    const updated_at = typeof rec.updated_at === "string" && !CONTROL_CHAR_RE.test(rec.updated_at) ? rec.updated_at : null;
    const updated_by = typeof rec.updated_by === "string" && !CONTROL_CHAR_RE.test(rec.updated_by) ? rec.updated_by : null;
    return { ...validated, updated_at, updated_by };
  } catch {
    return null;
  }
}

/** Stored launch policy for a workspace (null when unset or when running under schema < 46). */
export function storedLaunchPolicy(wsId: string): WorkspaceLaunchPolicy | null {
  if (!hasLaunchPolicySchema()) return null;
  const row = get<{ launch_policy_json: string | null }>("SELECT launch_policy_json FROM v2_workspaces WHERE id = ?", wsId);
  return parseStoredLaunchPolicy(row?.launch_policy_json);
}

/** GET /api/v2/workspaces/:ws/launch-policy (any workspace member or paired device granted this workspace). */
export function getLaunchPolicy(pp: PolicyPrincipal): WorkspaceLaunchPolicyResponse {
  need(pp, "workspace.read");
  if (!hasLaunchPolicySchema()) {
    return { ...defaultLaunchPolicy(), available: false };
  }
  const stored = storedLaunchPolicy(pp.wsId);
  return { ...(stored ?? defaultLaunchPolicy()), available: true };
}

/** PUT /api/v2/workspaces/:ws/launch-policy (workspace owners only; route also enforces webWrite + fresh 15-min sign-in). */
export async function updateLaunchPolicy(pp: PolicyPrincipal, b: Body): Promise<WorkspaceLaunchPolicyResponse> {
  need(pp, "workspace.manage");
  if (!hasLaunchPolicySchema()) {
    throw new V2Error(503, "launch_policy_schema_unavailable", "Launch policy is not available on this server yet.");
  }
  const input = validateLaunchPolicyInput(b);
  const at = nowIso();
  const saved: WorkspaceLaunchPolicy = {
    ...input,
    updated_at: at,
    updated_by: pp.userId,
  };
  await tx(() => {
    need(memberPrincipal(pp.wsId, pp.userId), "workspace.manage");
    run("UPDATE v2_workspaces SET launch_policy_json = ? WHERE id = ?", JSON.stringify(saved), pp.wsId);
    audit(pp.wsId, pp.userId, "workspace.launch_policy_updated", pp.wsId, at);
  });
  return { ...saved, available: true };
}
