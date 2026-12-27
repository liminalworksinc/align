// Cross-harness governed launcher (`buildLaunchSpec`) and sole writer of the `launches` ledger table (Schema 15).
//
// `buildLaunchSpec` is pure: zero shell execution (`shell: false`), zero filesystem writes, and strict flag validation.
// Every harness capability is modeled as an explicit adapter trait so unsupported harnesses or modes fail honestly
// rather than silently dropping a requested safeguard.
//
// Security boundaries:
//   - `--remote-control`, `--chrome`, and `--cloud` are rejected unless actor is `human_cli` or `human_ui`.
//   - `mode` accepts only `design_only`, `draft_only`, or `gated` (never `unrestricted`).
//   - Prompt text is passed after `--` (or via stdin for Codex `exec --json -`) so prompt text starting with `-` can
//     never be interpreted as a CLI flag.
//   - Workspace launch policies are applied via `applyWorkspaceLaunchPolicy` before argv generation.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { hasTable, stmt, tx } from "../db/open.ts";
import { MISSION_ID, normalizeHarness } from "./missions.ts";
import {
  applyWorkspaceLaunchPolicy,
  extractMcpServerNames,
  formatWorkspaceLaunchPolicySummary,
  LAUNCH_EFFORTS,
  LAUNCH_EXEC_MODES,
  LAUNCH_MODES,
  LAUNCH_TIERS,
  launchPolicyDigest,
  type LaunchEffort,
  type LaunchExecMode,
  type LaunchHarness,
  type LaunchMode,
  type LaunchTier,
  type WorkspaceLaunchPolicy,
} from "./recipes.ts";

export type HumanLaunchActor = "human_cli" | "human_ui";
export type LaunchActor = HumanLaunchActor | "human_remote" | "agent_mcp" | "agent_cli" | "auto_policy";

export const HUMAN_LAUNCH_ACTORS: ReadonlySet<string> = new Set<HumanLaunchActor>(["human_cli", "human_ui"]);

export type LaunchErrorCode =
  | "unsupported_harness"
  | "unsupported_exec_mode"
  | "unsupported_capability"
  | "human_only"
  | "policy_blocked"
  | "invalid_option";

export class LaunchError extends Error {
  readonly code: LaunchErrorCode;
  constructor(code: LaunchErrorCode, message: string) {
    super(message);
    this.name = "LaunchError";
    this.code = code;
  }
}

export interface HarnessCapabilities {
  readonly bin: "claude" | "codex";
  readonly supportsBackground: boolean;
  readonly supportsTmux: boolean;
  readonly supportsRemoteControl: boolean;
  readonly supportsNativeSandbox: boolean;
  readonly supportsBudgetFlag: boolean;
  readonly supportsStrictMcp: boolean;
  readonly supportsEffortFlag: boolean;
  readonly supportsFallbackModel: boolean;
  readonly supportsFromPr: boolean;
}

export const HARNESS_CAPABILITIES: Readonly<Record<LaunchHarness, HarnessCapabilities>> = Object.freeze({
  "claude-code": Object.freeze({
    bin: "claude",
    supportsBackground: true,
    supportsTmux: true,
    supportsRemoteControl: true,
    supportsNativeSandbox: true,
    supportsBudgetFlag: true,
    supportsStrictMcp: true,
    supportsEffortFlag: true,
    supportsFallbackModel: true,
    supportsFromPr: true,
  }),
  codex: Object.freeze({
    bin: "codex",
    supportsBackground: true,
    supportsTmux: false,
    supportsRemoteControl: true,
    supportsNativeSandbox: true,
    supportsBudgetFlag: false,
    supportsStrictMcp: false,
    supportsEffortFlag: false,
    supportsFallbackModel: false,
    supportsFromPr: false,
  }),
});

export const DEFAULT_MODELS: Readonly<Record<LaunchHarness, Readonly<Record<LaunchTier, string>>>> = Object.freeze({
  "claude-code": Object.freeze({ frontier: "opus", standard: "sonnet", fast: "haiku" }),
  codex: Object.freeze({ frontier: "gpt-6.1-sol", standard: "gpt-6.1-terra", fast: "gpt-6-luna" }),
});

export const DEFAULT_FALLBACK_MODELS: Readonly<Record<LaunchHarness, Readonly<Record<LaunchTier, string | null>>>> = Object.freeze({
  "claude-code": Object.freeze({ frontier: "sonnet", standard: "haiku", fast: null }),
  codex: Object.freeze({ frontier: null, standard: null, fast: null }),
});

export function capabilitiesFor(harness: string): HarnessCapabilities | null {
  const norm = normalizeHarness(harness);
  if (norm === "claude-code" || norm === "codex") return HARNESS_CAPABILITIES[norm];
  return null;
}

export interface LaunchOptions {
  readonly harness: string;
  readonly recipe?: string | null;
  readonly goal?: string | null;
  readonly mission_id?: string | null;
  readonly lane_cwd?: string | null;
  readonly lane_port?: number | null;
  readonly mode?: LaunchMode;
  readonly tier?: LaunchTier;
  readonly tier_explicit?: boolean;
  readonly model?: string | null;
  readonly effort?: LaunchEffort;
  readonly budget_usd?: number | null;
  readonly exec_mode?: LaunchExecMode;
  readonly with_devtools?: boolean;
  readonly mcp_config_path?: string | null;
  readonly custom_mcp?: Record<string, unknown> | null;
  readonly mcp_server_names?: readonly string[] | null;
  readonly chrome?: boolean;
  readonly cloud?: boolean;
  readonly from_pr?: string | number | null;
  readonly prompt?: string | null;
  readonly session_id?: string | null;
  readonly remote_name?: string | null;
  readonly name?: string | null;
  readonly use_worktree?: boolean;
  readonly autocompact?: boolean;
  readonly workspace_policy?: WorkspaceLaunchPolicy | null;
  readonly actor?: LaunchActor;
  readonly base_env?: NodeJS.ProcessEnv;
}

export interface LaunchSpec {
  readonly harness: LaunchHarness;
  readonly bin: "claude" | "codex";
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string | null;
  readonly stdin_input: string | null;
  readonly warnings: readonly string[];
  readonly policy_digest: string;
  readonly active_policy_summary: string | null;
  readonly effective: {
    readonly mode: LaunchMode;
    readonly tier: LaunchTier;
    readonly model: string;
    readonly fallback_model: string | null;
    readonly effort: LaunchEffort;
    readonly budget_usd: number | null;
    readonly exec_mode: LaunchExecMode;
    readonly chrome: boolean;
    readonly cloud: boolean;
    readonly with_devtools: boolean;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,120}$/;
const PR_NUM_RE = /^\d{1,7}$/;
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d{1,7}$/;
const SAFE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@ -]{0,79}$/;
const LAUNCH_ID_RE = /^lnch_[0-9a-f]{16}$/;

function hasControlChars(s: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(s);
}

function validateModel(model: string): string {
  const m = model.trim();
  if (!m || m.startsWith("-") || !MODEL_RE.test(m)) {
    throw new LaunchError("invalid_option", `Invalid model name "${m.slice(0, 40)}".`);
  }
  return m;
}

function validatePathOption(label: string, p: string, requireAbsolute = false): string {
  const trimmed = p.trim();
  if (!trimmed || hasControlChars(trimmed) || trimmed.startsWith("-")) {
    throw new LaunchError("invalid_option", `Invalid ${label}: path must not be empty, contain control characters, or start with "-".`);
  }
  if (requireAbsolute && !path.isAbsolute(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new LaunchError("invalid_option", `Invalid ${label}: must be an absolute path.`);
  }
  return trimmed;
}

const MCP_CONFIG_MAX_BYTES = 65_536;

function validateMcpConfigOption(p: string): string {
  const trimmed = p.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new LaunchError("invalid_option", 'Invalid mcp_config_path: value must not be empty or start with "-".');
  }
  if (trimmed.startsWith("{")) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)) {
      throw new LaunchError("invalid_option", "Invalid mcp_config_path: inline JSON must not contain control characters.");
    }
    return trimmed;
  }
  if (hasControlChars(trimmed)) {
    throw new LaunchError("invalid_option", "Invalid mcp_config_path: path must not contain control characters.");
  }
  return trimmed;
}

/**
 * Inspect server names defined in an explicit `--mcp-config <file-or-json>` argument.
 * Refuses symlinks, oversized files, unreadable paths, or invalid JSON so `allowed_mcp_names` fails closed.
 */
export function inspectMcpConfigServers(
  mcpConfig: string,
): { readonly ok: true; readonly names: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const trimmed = mcpConfig.trim();
  if (trimmed.startsWith("{")) {
    let doc: unknown;
    try {
      doc = JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: "inline JSON is not valid" };
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { ok: false, reason: "inline JSON must be an object" };
    }
    return { ok: true, names: extractMcpServerNames(doc) };
  }

  let fd: number | null = null;
  try {
    const st = fs.lstatSync(trimmed, { throwIfNoEntry: false });
    if (!st) return { ok: false, reason: "file does not exist" };
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "path must be a regular non-symlink file" };
    if (st.size > MCP_CONFIG_MAX_BYTES) return { ok: false, reason: "file exceeds maximum allowed size" };
    const c = fs.constants;
    const flags = c.O_RDONLY | (process.platform === "win32" ? 0 : (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    fd = fs.openSync(trimmed, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > MCP_CONFIG_MAX_BYTES || fst.ino !== st.ino || fst.dev !== st.dev) {
      return { ok: false, reason: "file changed or is not a regular file" };
    }
    const buf = Buffer.alloc(MCP_CONFIG_MAX_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > MCP_CONFIG_MAX_BYTES) return { ok: false, reason: "file exceeds maximum allowed size" };
    const text = buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "");
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return { ok: false, reason: "file is not valid JSON" };
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { ok: false, reason: "file must contain a JSON object" };
    }
    return { ok: true, names: extractMcpServerNames(doc) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

function validateFromPr(raw: string | number): string {
  const s = String(raw).trim();
  if (PR_NUM_RE.test(s) || PR_URL_RE.test(s)) return s;
  throw new LaunchError("invalid_option", `Invalid --from-pr value "${s.slice(0, 60)}": provide a pull request number or GitHub pull request URL.`);
}

function validateName(label: string, raw: string): string {
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s || s.startsWith("-") || hasControlChars(s) || !SAFE_LABEL_RE.test(s)) {
    throw new LaunchError("invalid_option", `Invalid ${label} "${s.slice(0, 40)}": use plain characters and do not start with "-".`);
  }
  return s;
}

function formatBudgetUsd(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

/** Resolve default model and fallback model for a harness + tier (honoring optional ALIGN_<HARNESS>_MODEL_<TIER> env). */
export function resolveModelForTier(
  harness: LaunchHarness,
  tier: LaunchTier,
  env?: NodeJS.ProcessEnv,
): { model: string; fallback: string | null } {
  const prefix = harness === "claude-code" ? "ALIGN_CLAUDE_MODEL" : "ALIGN_CODEX_MODEL";
  const override = env?.[`${prefix}_${tier.toUpperCase()}`];
  const model = typeof override === "string" && override.trim() ? validateModel(override) : DEFAULT_MODELS[harness][tier];
  const fallback = DEFAULT_FALLBACK_MODELS[harness][tier];
  return { model, fallback };
}

/** Strip parent-session markers so newly launched workers are not treated as nested Claude subprocesses. */
function buildCleanBaseEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  if (!baseEnv) return out;
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const up = k.toUpperCase();
    if (up === "CLAUDECODE" || up === "CLAUDE_CODE_ENTRYPOINT") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Pure cross-harness governed argv builder. Produces `{ bin, args, env, warnings, policy_digest }` with zero shell
 * execution (`shell: false`).
 */
export function buildLaunchSpec(opts: LaunchOptions): LaunchSpec {
  const norm = normalizeHarness(opts.harness);
  if (norm !== "claude-code" && norm !== "codex") {
    throw new LaunchError(
      "unsupported_harness",
      `Unsupported launch harness "${String(opts.harness ?? "").slice(0, 40)}". Governed launch currently supports claude-code (claude) and codex.`,
    );
  }
  const harness: LaunchHarness = norm;
  const caps = HARNESS_CAPABILITIES[harness];

  const mode: LaunchMode = opts.mode ?? "draft_only";
  if (!(LAUNCH_MODES as readonly string[]).includes(mode)) {
    throw new LaunchError("invalid_option", `Invalid launch mode "${String(mode)}". Use design_only, draft_only, or gated.`);
  }

  const exec_mode: LaunchExecMode = opts.exec_mode ?? "interactive";
  if (!(LAUNCH_EXEC_MODES as readonly string[]).includes(exec_mode)) {
    throw new LaunchError("invalid_option", `Invalid exec_mode "${String(exec_mode)}". Use interactive, bg, tmux, remote, or headless.`);
  }

  if (opts.tier !== undefined && !(LAUNCH_TIERS as readonly string[]).includes(opts.tier)) {
    throw new LaunchError("invalid_option", `Invalid tier "${String(opts.tier)}". Use fast, standard, or frontier.`);
  }
  if (opts.effort !== undefined && !(LAUNCH_EFFORTS as readonly string[]).includes(opts.effort)) {
    throw new LaunchError("invalid_option", `Invalid effort "${String(opts.effort)}". Use low, medium, high, xhigh, or max.`);
  }
  if (opts.budget_usd !== undefined && opts.budget_usd !== null) {
    if (typeof opts.budget_usd !== "number" || !Number.isFinite(opts.budget_usd) || opts.budget_usd <= 0 || opts.budget_usd > 10_000) {
      throw new LaunchError("invalid_option", "budget_usd must be a positive number up to 10000.");
    }
  }
  if (opts.lane_port !== undefined && opts.lane_port !== null) {
    if (!Number.isInteger(opts.lane_port) || opts.lane_port < 1024 || opts.lane_port > 65535 || opts.lane_port === 3100) {
      throw new LaunchError("invalid_option", "lane_port must be an integer between 1024 and 65535 (excluding reserved port 3100).");
    }
  }

  const chrome = opts.chrome === true;
  const cloud = opts.cloud === true;
  const with_devtools = opts.with_devtools === true;
  const isHuman = typeof opts.actor === "string" && HUMAN_LAUNCH_ACTORS.has(opts.actor);

  // Strict human-only gate for Remote Control, live Chrome, and cloud offloading (never agent-initiated).
  if (exec_mode === "remote" && !isHuman) {
    throw new LaunchError("human_only", "--remote-control can only be launched by a human (human_cli or human_ui), never by an agent.");
  }
  if (chrome && !isHuman) {
    throw new LaunchError("human_only", "--chrome can only be enabled by a human (human_cli or human_ui), never by an agent.");
  }
  if (cloud && !isHuman) {
    throw new LaunchError("human_only", "--cloud can only be launched by a human (human_cli or human_ui), never by an agent.");
  }

  // Apply optional workspace launch policy.
  const policyRes = applyWorkspaceLaunchPolicy(
    {
      tier: opts.tier,
      tierExplicit: opts.tier_explicit ?? opts.tier !== undefined,
      effort: opts.effort,
      budget_usd: opts.budget_usd ?? null,
      chrome,
      cloud,
      with_profiles: with_devtools ? ["chrome-devtools"] : [],
    },
    opts.workspace_policy,
  );
  if (policyRes.blocked) {
    throw new LaunchError("policy_blocked", policyRes.blocked);
  }

  const warnings: string[] = [...policyRes.warnings];
  const tier = policyRes.tier;
  const effort = policyRes.effort;
  const budget_usd = policyRes.budget_usd;

  if (cloud) {
    warnings.push("Cloud sessions run off-machine and bypass local Align hooks, locks, and metering.");
  }

  const tierModels = resolveModelForTier(harness, tier, opts.base_env);
  const model = opts.model ? validateModel(opts.model) : tierModels.model;
  const fallback_model = opts.model ? null : tierModels.fallback;

  const laneCwd = opts.lane_cwd ? validatePathOption("lane_cwd", opts.lane_cwd, true) : null;
  const mcpConfigPath = opts.mcp_config_path ? validateMcpConfigOption(opts.mcp_config_path) : null;

  if (opts.custom_mcp) {
    const customNames = extractMcpServerNames(opts.custom_mcp);
    if (customNames.includes("align-supervise")) {
      throw new LaunchError("invalid_option", 'Recipe custom_mcp cannot redefine the reserved "align-supervise" MCP server.');
    }
  }

  // Enforce workspace_policy.allowed_mcp_names (including empty `[]`) against custom_mcp, generated MCP server lists,
  // and explicit user `--mcp-config <file-or-json>` arguments (failing closed if an explicit config cannot be parsed).
  if (Array.isArray(opts.workspace_policy?.allowed_mcp_names)) {
    const allowed = new Set(opts.workspace_policy.allowed_mcp_names);
    if (opts.custom_mcp) {
      const customNames = extractMcpServerNames(opts.custom_mcp);
      const disallowedCustom = customNames.filter((n) => !allowed.has(n));
      if (disallowedCustom.length) {
        throw new LaunchError(
          "policy_blocked",
          `Workspace launch policy does not allow custom MCP server(s): ${disallowedCustom.join(", ")}.`,
        );
      }
    }
    if (opts.mcp_server_names && opts.mcp_server_names.length > 0) {
      const disallowedListed = opts.mcp_server_names.filter((n) => !allowed.has(n));
      if (disallowedListed.length) {
        throw new LaunchError(
          "policy_blocked",
          `Workspace launch policy does not allow MCP server(s): ${disallowedListed.join(", ")}.`,
        );
      }
    } else if (mcpConfigPath) {
      const inspected = inspectMcpConfigServers(mcpConfigPath);
      if (!inspected.ok) {
        throw new LaunchError(
          "policy_blocked",
          `Workspace launch policy restricts MCP servers (allowed_mcp_names), and --mcp-config could not be verified: ${inspected.reason}.`,
        );
      }
      const disallowedConfig = inspected.names.filter((n) => !allowed.has(n));
      if (disallowedConfig.length) {
        throw new LaunchError(
          "policy_blocked",
          `Workspace launch policy does not allow MCP server(s) in --mcp-config: ${disallowedConfig.join(", ")}.`,
        );
      }
    }
  }
  const fromPr = opts.from_pr !== undefined && opts.from_pr !== null && String(opts.from_pr).trim() !== "" ? validateFromPr(opts.from_pr) : null;

  let sessionId: string | null = null;
  if (opts.session_id !== undefined && opts.session_id !== null && opts.session_id !== "") {
    if (harness === "claude-code" && !UUID_RE.test(opts.session_id)) {
      throw new LaunchError("invalid_option", "Claude Code --session-id must be a valid UUID.");
    }
    if (hasControlChars(opts.session_id) || opts.session_id.startsWith("-")) {
      throw new LaunchError("invalid_option", "Invalid session_id.");
    }
    sessionId = opts.session_id;
  }

  const remoteName = opts.remote_name ? validateName("remote_name", opts.remote_name) : null;
  const sessionName = opts.name ? validateName("name", opts.name) : null;

  let prompt: string | null = null;
  if (opts.prompt !== undefined && opts.prompt !== null && opts.prompt.trim() !== "") {
    if (opts.prompt.includes("\0")) throw new LaunchError("invalid_option", "Prompt must not contain NUL bytes.");
    prompt = opts.prompt;
  }

  const args: string[] = [];
  let stdin_input: string | null = null;

  if (harness === "claude-code") {
    // Execution mode flags
    if (exec_mode === "headless") {
      args.push("-p", "--output-format", "json");
    } else if (exec_mode === "bg") {
      args.push("--bg");
    } else if (exec_mode === "tmux") {
      args.push("--worktree", "--tmux");
    } else if (exec_mode === "remote") {
      args.push("--remote-control");
      if (remoteName) args.push(remoteName);
      if (opts.base_env?.ANTHROPIC_API_KEY || opts.base_env?.ANTHROPIC_BASE_URL) {
        warnings.push(
          "ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL is set in the launch environment and may conflict with Claude Remote Control; run `claude doctor` if connection fails.",
        );
      }
    }

    // Native mode mapping
    if (mode === "design_only") {
      args.push("--restricted");
    } else if (mode === "draft_only") {
      args.push("--permission-mode", "acceptEdits");
    } else if (mode === "gated") {
      args.push("--permission-mode", "manual");
    }

    // Session identity & labeling
    if (sessionId) args.push("--session-id", sessionId);
    const labelName = sessionName ?? (exec_mode !== "remote" ? remoteName : null) ?? (opts.mission_id && MISSION_ID.test(opts.mission_id) ? opts.mission_id : null);
    if (labelName) args.push("--name", labelName);

    // Model, effort, fallback
    args.push("--model", model);
    args.push("--effort", effort);
    if (fallback_model) args.push("--fallback-model", fallback_model);

    // Budget flag (only supported on headless -p runs)
    if (budget_usd !== null) {
      if (exec_mode === "headless") {
        args.push("--max-budget-usd", formatBudgetUsd(budget_usd));
      } else {
        warnings.push(`Claude Code --max-budget-usd applies only to headless (-p) runs; Align tracks the $${formatBudgetUsd(budget_usd)} budget locally.`);
      }
    }

    // Compaction & prompt-cache reuse
    if (opts.autocompact !== false) args.push("--autocompact");
    args.push("--exclude-dynamic-system-prompt-sections");

    // Live Chrome defaults to off unless explicitly opted in by a human
    if (chrome) args.push("--chrome");
    else args.push("--no-chrome");

    // Scoped MCP config
    if (mcpConfigPath) {
      args.push("--strict-mcp-config", "--mcp-config", mcpConfigPath);
    } else if (with_devtools) {
      warnings.push("chrome-devtools profile requested without an mcp_config_path; pass --mcp-config or launch via align go ui.");
    }

    // PR context & optional cloud
    if (fromPr) args.push("--from-pr", fromPr);
    if (cloud) args.push("--cloud");

    // Prompt after `--` so leading dashes can never be parsed as flags
    if (prompt !== null) args.push("--", prompt);
  } else {
    // Codex
    if (!caps.supportsTmux && exec_mode === "tmux") {
      throw new LaunchError("unsupported_exec_mode", "Codex does not support --tmux. Use --exec-mode interactive, bg, remote, or headless.");
    }
    if (chrome) {
      throw new LaunchError("unsupported_capability", "Live --chrome integration is only supported with Claude Code.");
    }

    if (exec_mode === "remote") {
      args.push("remote-control");
    } else if (exec_mode === "headless") {
      args.push("exec", "--json");
    }

    if (laneCwd) {
      args.push("-C", laneCwd);
    } else if (opts.use_worktree && exec_mode !== "remote" && exec_mode !== "headless") {
      args.push("--worktree");
    }

    args.push("-m", model);

    // Native mode mapping for Codex
    if (mode === "design_only") {
      args.push("-s", "read-only");
    } else if (mode === "draft_only") {
      args.push("-s", "workspace-write");
    } else if (mode === "gated") {
      args.push("-a", "on-request");
    }

    if (cloud) args.push("--cloud");

    if (budget_usd !== null) {
      warnings.push(`Codex CLI has no --max-budget-usd flag; Align tracks the $${formatBudgetUsd(budget_usd)} budget locally.`);
    }
    if (fromPr) {
      warnings.push(`Codex CLI has no --from-pr flag; include pull request ${fromPr} in the prompt.`);
    }
    if (mcpConfigPath) {
      warnings.push("Codex CLI does not support --strict-mcp-config on launch; configure scoped MCP servers in Codex settings.");
    }

    if (exec_mode === "headless") {
      args.push("-");
      stdin_input = prompt ?? "";
    } else if (prompt !== null) {
      args.push("--", prompt);
    }
  }

  const policy_digest = launchPolicyDigest({
    harness,
    recipe: opts.recipe ?? null,
    mode,
    tier,
    model,
    fallback_model,
    effort,
    budget_usd,
    exec_mode,
    chrome,
    cloud,
    with_devtools,
    workspace_policy: opts.workspace_policy ?? null,
  });

  const env = buildCleanBaseEnv(opts.base_env);
  env.ALIGN_LAUNCH_MODE = mode;
  env.ALIGN_LAUNCH_EXEC_MODE = exec_mode;
  env.ALIGN_LAUNCH_POLICY_DIGEST = policy_digest;
  if (opts.recipe) env.ALIGN_LAUNCH_RECIPE = opts.recipe;
  if (opts.mission_id) env.ALIGN_MISSION_ID = opts.mission_id;
  if (opts.goal) env.ALIGN_GOAL_REF = opts.goal;
  if (opts.lane_port !== undefined && opts.lane_port !== null) env.ALIGN_LANE_PORT = String(opts.lane_port);
  if (sessionId) env.ALIGN_LAUNCH_SESSION_ID = sessionId;

  const active_policy_summary = formatWorkspaceLaunchPolicySummary(opts.workspace_policy);

  return {
    harness,
    bin: caps.bin,
    args: Object.freeze(args),
    env: Object.freeze(env),
    cwd: laneCwd,
    stdin_input,
    warnings: Object.freeze(warnings),
    policy_digest,
    active_policy_summary,
    effective: {
      mode,
      tier,
      model,
      fallback_model,
      effort,
      budget_usd,
      exec_mode,
      chrome,
      cloud,
      with_devtools,
    },
  };
}

// ---- Ledger CRUD: sole writer of the `launches` table (Schema 15) --------------------------------------------------

export interface LaunchRow {
  launch_id: string;
  mission_id: string | null;
  lane_id: string | null;
  session_id: string | null;
  harness: string;
  recipe: string | null;
  exec_mode: LaunchExecMode;
  bg_handle: string | null;
  remote_url_expires_at: number | null;
  launched_by: HumanLaunchActor;
  policy_digest: string | null;
  created_at: number;
  ended_at: number | null;
}

export interface RecordLaunchInput {
  launch_id?: string;
  mission_id?: string | null;
  lane_id?: string | null;
  session_id?: string | null;
  harness: string;
  recipe?: string | null;
  exec_mode: LaunchExecMode;
  bg_handle?: string | null;
  remote_url_expires_at?: number | null;
  launched_by: HumanLaunchActor;
  policy_digest?: string | null;
}

export interface ListLaunchesFilter {
  mission_id?: string;
  harness?: string;
  active_only?: boolean;
  limit?: number;
}

const LAUNCH_COLUMNS =
  "launch_id, mission_id, lane_id, session_id, harness, recipe, exec_mode, bg_handle, remote_url_expires_at, launched_by, policy_digest, created_at, ended_at";

export function newLaunchId(): string {
  return `lnch_${crypto.randomBytes(8).toString("hex")}`;
}

function toLaunchRow(r: Record<string, unknown> | undefined): LaunchRow | null {
  if (!r) return null;
  return {
    launch_id: String(r.launch_id),
    mission_id: r.mission_id == null ? null : String(r.mission_id),
    lane_id: r.lane_id == null ? null : String(r.lane_id),
    session_id: r.session_id == null ? null : String(r.session_id),
    harness: String(r.harness),
    recipe: r.recipe == null ? null : String(r.recipe),
    exec_mode: String(r.exec_mode) as LaunchExecMode,
    bg_handle: r.bg_handle == null ? null : String(r.bg_handle),
    remote_url_expires_at: r.remote_url_expires_at == null ? null : Number(r.remote_url_expires_at),
    launched_by: String(r.launched_by) as HumanLaunchActor,
    policy_digest: r.policy_digest == null ? null : String(r.policy_digest),
    created_at: Number(r.created_at),
    ended_at: r.ended_at == null ? null : Number(r.ended_at),
  };
}

/** Insert a governed launch record (sole writer of `launches`). Only human_cli and human_ui are permitted. */
export function recordLaunch(db: Db, input: RecordLaunchInput, now = Date.now()): LaunchRow {
  if (!HUMAN_LAUNCH_ACTORS.has(input.launched_by)) {
    throw new LaunchError("human_only", `launches.launched_by must be human_cli or human_ui (got "${String(input.launched_by)}").`);
  }
  if (!(LAUNCH_EXEC_MODES as readonly string[]).includes(input.exec_mode)) {
    throw new LaunchError("invalid_option", `Invalid exec_mode "${String(input.exec_mode)}".`);
  }
  const launch_id = input.launch_id ?? newLaunchId();
  if (!LAUNCH_ID_RE.test(launch_id)) {
    throw new LaunchError("invalid_option", `Invalid launch_id "${launch_id}".`);
  }
  const harness = normalizeHarness(input.harness) ?? input.harness;
  const row: LaunchRow = {
    launch_id,
    mission_id: input.mission_id ?? null,
    lane_id: input.lane_id ?? null,
    session_id: input.session_id ?? null,
    harness,
    recipe: input.recipe ?? null,
    exec_mode: input.exec_mode,
    bg_handle: input.bg_handle ?? null,
    remote_url_expires_at: input.remote_url_expires_at ?? null,
    launched_by: input.launched_by,
    policy_digest: input.policy_digest ?? null,
    created_at: now,
    ended_at: null,
  };
  tx(db, () => {
    stmt(
      db,
      `INSERT INTO launches (${LAUNCH_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      row.launch_id,
      row.mission_id,
      row.lane_id,
      row.session_id,
      row.harness,
      row.recipe,
      row.exec_mode,
      row.bg_handle,
      row.remote_url_expires_at,
      row.launched_by,
      row.policy_digest,
      row.created_at,
    );
  });
  return row;
}

/** Fetch one launch row by exact `launch_id`. */
export function getLaunch(db: Db, launch_id: string): LaunchRow | null {
  const r = stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE launch_id = ?`).get(launch_id) as Record<string, unknown> | undefined;
  return toLaunchRow(r);
}

/**
 * Resolve a launch row for `align attach <id-or-mission>`: matches exact launch_id, bg_handle, session_id, launch_id
 * prefix, or mission_id (newest active launch first, then newest overall).
 */
export function findLaunchForAttach(
  db: Db,
  ref?: string | null,
  opts: { mission_id?: string | null } = {},
): LaunchRow | null {
  const q = typeof ref === "string" ? ref.trim() : "";
  if (q) {
    const exact = getLaunch(db, q);
    if (exact) return exact;
    const byHandle = toLaunchRow(
      stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE bg_handle = ? ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT 1`).get(q) as Record<string, unknown> | undefined,
    );
    if (byHandle) return byHandle;
    const bySession = toLaunchRow(
      stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE session_id = ? ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT 1`).get(q) as Record<string, unknown> | undefined,
    );
    if (bySession) return bySession;
    if (MISSION_ID.test(q)) {
      const byMission = toLaunchRow(
        stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE mission_id = ? ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT 1`).get(q) as Record<string, unknown> | undefined,
      );
      if (byMission) return byMission;
    }
    if (q.length >= 4 && /^[A-Za-z0-9_-]+$/.test(q)) {
      const byPrefix = toLaunchRow(
        stmt(
          db,
          `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE substr(launch_id, 1, length(?)) = ? OR substr(session_id, 1, length(?)) = ?
           ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT 1`,
        ).get(q, q, q, q) as Record<string, unknown> | undefined,
      );
      if (byPrefix) return byPrefix;
    }
    return null;
  }
  if (opts.mission_id) {
    const forMission = toLaunchRow(
      stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE mission_id = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(opts.mission_id) as Record<string, unknown> | undefined,
    );
    if (forMission) return forMission;
  }
  return toLaunchRow(
    stmt(db, `SELECT ${LAUNCH_COLUMNS} FROM launches WHERE ended_at IS NULL ORDER BY created_at DESC LIMIT 1`).get() as Record<string, unknown> | undefined,
  );
}

/** List launch rows, newest first. */
export function listLaunches(db: Db, filter: ListLaunchesFilter = {}): LaunchRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.mission_id) {
    where.push("mission_id = ?");
    args.push(filter.mission_id);
  }
  if (filter.harness) {
    where.push("harness = ?");
    args.push(normalizeHarness(filter.harness) ?? filter.harness);
  }
  if (filter.active_only) {
    where.push("ended_at IS NULL");
  }
  const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
  const sql = `SELECT ${LAUNCH_COLUMNS} FROM launches${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, launch_id DESC LIMIT ?`;
  const rows = stmt(db, sql).all(...args, limit) as Record<string, unknown>[];
  return rows.map((r) => toLaunchRow(r)!).filter(Boolean);
}

/** Update mutable handle/session fields on an existing launch row. */
export function updateLaunch(
  db: Db,
  launch_id: string,
  patch: { bg_handle?: string | null; session_id?: string | null; remote_url_expires_at?: number | null },
): boolean {
  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  if (patch.bg_handle !== undefined) {
    sets.push("bg_handle = ?");
    args.push(patch.bg_handle);
  }
  if (patch.session_id !== undefined) {
    sets.push("session_id = ?");
    args.push(patch.session_id);
  }
  if (patch.remote_url_expires_at !== undefined) {
    sets.push("remote_url_expires_at = ?");
    args.push(patch.remote_url_expires_at);
  }
  if (!sets.length) return false;
  args.push(launch_id);
  return tx(db, () => Number(stmt(db, `UPDATE launches SET ${sets.join(", ")} WHERE launch_id = ?`).run(...args).changes) > 0);
}

/** Mark a launch row as ended (idempotent: only sets ended_at when still NULL). */
export function markLaunchEnded(db: Db, launch_id: string, ended_at = Date.now()): boolean {
  return tx(
    db,
    () => Number(stmt(db, "UPDATE launches SET ended_at = ? WHERE launch_id = ? AND ended_at IS NULL").run(ended_at, launch_id).changes) > 0,
  );
}

/**
 * Sole writer of `launches.lane_id` when a lane leaves the live set (`landLane`/`dropLane` `onRetired` hook).
 * Moves launch references to the retired id so a later lane reusing `ln_<name>` is not linked to an older launch.
 */
export function relinkRetiredLaneLaunches(db: Db, old_lane_id: string, retired_lane_id: string): number {
  if (!old_lane_id || !retired_lane_id || old_lane_id === retired_lane_id) return 0;
  if (!hasTable(db, "launches")) return 0;
  return Number(stmt(db, "UPDATE launches SET lane_id = ? WHERE lane_id = ?").run(retired_lane_id, old_lane_id).changes);
}
