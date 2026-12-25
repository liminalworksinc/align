// Built-in launch recipes (`align go fix|ui|review|remote`), untrusted `.align/recipes.json` repo recipe loader
// (D37-equivalent trust boundary), digest-pinned custom MCP trust (`~/.align-local/trusted-recipes.json`), and
// optional local workspace launch policy snapshot reader (`<ALIGN_HOME>/hot/launch-policy.json`).
//
// Security invariant: `.align/recipes.json` lives inside a Git repository and is treated as untrusted input.
// Allowed keys from an untrusted repo recipe:
//   description, harness, tier, effort (low|medium|high), mode (design_only|draft_only|gated),
//   lease_globs (validated via lanes.ts leaseGlobProblem), verify_cmd (validated via verify-gate.ts D37
//   validateAgentVerify), with (built-in profiles only, e.g. chrome-devtools), use_lane, exec_mode
//   (interactive|bg|tmux|headless).
// Hard-rejected from repo recipes (even with digest pinning):
//   unrestricted, bypassPermissions, --dangerously-skip-permissions, --allow-dangerously-skip-permissions,
//   --dangerously-bypass-approvals-and-sandbox, --dangerously-bypass-hook-trust, danger-full-access,
//   --bare, --safe-mode, --chrome, --cloud, --plugin-url, out-of-repo --add-dir.
// Arbitrary custom MCP server definitions (`custom_mcp` / `mcp_servers` / `mcpServers`) are rejected unless the
// recipe's canonical SHA-256 digest is pinned in `<supervisionHome>/trusted-recipes.json`.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Tier } from "../spend/tiers.ts";
import { leaseGlobProblem } from "./lanes.ts";
import { normalizeHarness } from "./missions.ts";
import { validateAgentVerify } from "./verify-gate.ts";

export type LaunchHarness = "claude-code" | "codex";
export type LaunchMode = "design_only" | "draft_only" | "gated";
export type LaunchTier = Tier;
export type LaunchEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type LaunchExecMode = "interactive" | "bg" | "tmux" | "remote" | "headless";
export type BuiltInProfile = "chrome-devtools";

export const LAUNCH_MODES: readonly LaunchMode[] = Object.freeze(["design_only", "draft_only", "gated"]);
export const LAUNCH_TIERS: readonly LaunchTier[] = Object.freeze(["fast", "standard", "frontier"]);
export const LAUNCH_EFFORTS: readonly LaunchEffort[] = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
export const REPO_ALLOWED_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high"]);
export const LAUNCH_EXEC_MODES: readonly LaunchExecMode[] = Object.freeze(["interactive", "bg", "tmux", "remote", "headless"]);
export const REPO_ALLOWED_EXEC_MODES: ReadonlySet<string> = new Set(["interactive", "bg", "tmux", "headless"]);
export const BUILTIN_PROFILES: ReadonlySet<string> = new Set<BuiltInProfile>(["chrome-devtools"]);
export const RECIPE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const REPO_RECIPES_MAX_BYTES = 32_768;
export const TRUSTED_RECIPES_MAX_BYTES = 65_536;
export const POLICY_SNAPSHOT_MAX_BYTES = 65_536;
const MAX_LEASE_GLOBS = 32;
const DESCRIPTION_MAX = 240;

const TIER_RANK: Readonly<Record<LaunchTier, number>> = { fast: 0, standard: 1, frontier: 2 };
const EFFORT_RANK: Readonly<Record<LaunchEffort, number>> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

export interface RecipeSpec {
  readonly name: string;
  readonly source: "builtin" | "repo" | "repo_trusted";
  readonly description: string;
  readonly harness?: LaunchHarness;
  readonly mode: LaunchMode;
  readonly tier: LaunchTier;
  readonly effort: LaunchEffort;
  readonly exec_mode: LaunchExecMode;
  readonly use_lane: boolean;
  readonly lease_globs: readonly string[];
  readonly verify_cmd: string | null;
  readonly with: readonly BuiltInProfile[];
  readonly chrome: boolean;
  readonly from_pr?: boolean;
  readonly budget_usd?: number | null;
  readonly custom_mcp?: Record<string, unknown> | null;
  readonly digest?: string;
}

export interface RejectedRecipe {
  readonly name: string;
  readonly reason: string;
}

export interface LoadedRecipes {
  readonly recipes: ReadonlyMap<string, RecipeSpec>;
  readonly rejected: readonly RejectedRecipe[];
}

export interface TrustedRecipeEntry {
  readonly sha256: string;
  readonly repo_root?: string;
  readonly name?: string;
  readonly trusted_at?: number;
}

/** Optional workspace launch policy snapshot delivered by `align sync` to `<ALIGN_HOME>/hot/launch-policy.json`. */
export interface WorkspaceLaunchPolicy {
  readonly default_tier?: LaunchTier | null;
  readonly max_effort_without_approval?: LaunchEffort | null;
  readonly allow_cloud_sessions?: "allow" | "warn" | "block";
  readonly allow_live_chrome?: "allow" | "block";
  readonly allow_remote_plugins?: "allow" | "block";
  readonly allowed_mcp_names?: readonly string[] | null;
  readonly default_session_budget_usd?: number | null;
  readonly updated_at?: string | number | null;
  readonly updated_by?: string | null;
}

// ---- Built-in recipes (Spec Section 3 Pillar 1) --------------------------------------------------------------------

export const BUILTIN_RECIPES: Readonly<Record<"fix" | "ui" | "review" | "remote", RecipeSpec>> = Object.freeze({
  fix: Object.freeze({
    name: "fix",
    source: "builtin",
    description: "Fix a bug or implement a change in an isolated worktree lane under a draft-only lock.",
    mode: "draft_only",
    tier: "standard",
    effort: "high",
    exec_mode: "bg",
    use_lane: true,
    lease_globs: Object.freeze([]),
    verify_cmd: null,
    with: Object.freeze([]),
    chrome: false,
  }),
  ui: Object.freeze({
    name: "ui",
    source: "builtin",
    description: "Work on UI changes in a worktree lane with scoped chrome-devtools-mcp pinned to the lane port.",
    mode: "draft_only",
    tier: "standard",
    effort: "high",
    exec_mode: "bg",
    use_lane: true,
    lease_globs: Object.freeze([]),
    verify_cmd: null,
    with: Object.freeze(["chrome-devtools"] as const),
    chrome: false,
  }),
  review: Object.freeze({
    name: "review",
    source: "builtin",
    description: "Review a pull request or branch in read-only design-only mode with zero edits or shell mutations.",
    mode: "design_only",
    tier: "standard",
    effort: "high",
    exec_mode: "interactive",
    use_lane: false,
    lease_globs: Object.freeze([]),
    verify_cmd: null,
    with: Object.freeze([]),
    chrome: false,
    from_pr: true,
  }),
  remote: Object.freeze({
    name: "remote",
    source: "builtin",
    description: "Start a Remote Control session in an isolated worktree lane with draft-only and outbound-send holds.",
    mode: "draft_only",
    tier: "standard",
    effort: "high",
    exec_mode: "remote",
    use_lane: true,
    lease_globs: Object.freeze([]),
    verify_cmd: null,
    with: Object.freeze([]),
    chrome: false,
  }),
});

export const BUILTIN_RECIPE_NAMES: readonly ("fix" | "ui" | "review" | "remote")[] = Object.freeze(["fix", "ui", "review", "remote"]);

// ---- Safe file reader (no symlinks, bounded bytes, non-blocking on POSIX) ------------------------------------------

function readSafeRegularFile(file: string, maxBytes: number, checkParentRealDir = false): string | null {
  let fd: number | null = null;
  try {
    if (checkParentRealDir) {
      const dst = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
      if (!dst || !dst.isDirectory()) return null;
    }
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > maxBytes) return null;
    const c = fs.constants;
    const flags = c.O_RDONLY | (process.platform === "win32" ? 0 : (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    fd = fs.openSync(file, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > maxBytes || fst.ino !== st.ino || fst.dev !== st.dev) return null;
    const buf = Buffer.alloc(maxBytes + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > maxBytes) return null;
    return buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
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

// ---- Canonical JSON & digest pinning -------------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (src[key] !== undefined) out[key] = canonicalize(src[key]);
  }
  return out;
}

/** Deterministic canonical JSON string for digest pinning of recipes and policies. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** SHA-256 hex digest of a raw recipe definition. */
export function recipeDigest(raw: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(raw)).digest("hex");
}

const SHA256_HEX = /^[a-f0-9]{64}$/i;

function normalizeRepoPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Load digest-pinned trusted repo recipe entries from `<supervisionHome>/trusted-recipes.json`.
 * Accepts `{ entries: [{ sha256, repo_root?, name?, trusted_at? }] }` or `{ trusted: { "<name>": "<sha256>" } }`
 * or `{ digests: ["<sha256>"] }`. Refuses symlinks or oversized files; returns empty array when absent.
 */
export function loadTrustedRecipes(supervisionHome: string): TrustedRecipeEntry[] {
  if (typeof supervisionHome !== "string" || !supervisionHome.trim()) return [];
  const file = path.join(supervisionHome, "trusted-recipes.json");
  const text = readSafeRegularFile(file, TRUSTED_RECIPES_MAX_BYTES, false);
  if (text === null) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
  const obj = doc as Record<string, unknown>;
  const out: TrustedRecipeEntry[] = [];
  if (Array.isArray(obj.entries)) {
    for (const item of obj.entries) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const e = item as Record<string, unknown>;
      if (typeof e.sha256 !== "string" || !SHA256_HEX.test(e.sha256)) continue;
      out.push({
        sha256: e.sha256.toLowerCase(),
        ...(typeof e.repo_root === "string" && e.repo_root.trim() ? { repo_root: e.repo_root.trim() } : {}),
        ...(typeof e.name === "string" && e.name.trim() ? { name: e.name.trim() } : {}),
        ...(typeof e.trusted_at === "number" && Number.isFinite(e.trusted_at) ? { trusted_at: e.trusted_at } : {}),
      });
    }
  }
  if (Array.isArray(obj.digests)) {
    for (const d of obj.digests) {
      if (typeof d === "string" && SHA256_HEX.test(d)) out.push({ sha256: d.toLowerCase() });
    }
  }
  if (obj.trusted && typeof obj.trusted === "object" && !Array.isArray(obj.trusted)) {
    for (const [key, val] of Object.entries(obj.trusted as Record<string, unknown>)) {
      if (typeof val !== "string" || !SHA256_HEX.test(val)) continue;
      const sep = key.lastIndexOf(":");
      if (sep > 0) {
        const repo = key.slice(0, sep);
        const name = key.slice(sep + 1);
        out.push({
          sha256: val.toLowerCase(),
          ...(repo && repo !== "*" ? { repo_root: repo } : {}),
          ...(name && name !== "*" ? { name } : {}),
        });
      } else {
        out.push({ sha256: val.toLowerCase(), name: key });
      }
    }
  }
  return out;
}

/** Whether `digest` matches an entry in `trusted` for this `repoRoot` and recipe `name`. */
export function isRecipeTrusted(
  entries: readonly TrustedRecipeEntry[] | undefined,
  repoRoot: string,
  name: string,
  digest: string,
): boolean {
  if (!entries || !entries.length) return false;
  const wantDigest = digest.toLowerCase();
  const normRepo = normalizeRepoPath(repoRoot);
  for (const entry of entries) {
    if (entry.sha256.toLowerCase() !== wantDigest) continue;
    if (entry.name && entry.name !== name) continue;
    if (entry.repo_root && normalizeRepoPath(entry.repo_root) !== normRepo) continue;
    return true;
  }
  return false;
}

// ---- Untrusted `.align/recipes.json` validation --------------------------------------------------------------------

/** Forbidden flags and tokens that are ALWAYS rejected from repo recipes, anywhere in keys or string values. */
const HARD_FORBIDDEN_TOKENS: readonly { label: string; pattern: RegExp }[] = Object.freeze([
  { label: "bypassPermissions", pattern: /\bbypassPermissions\b/i },
  { label: "--dangerously-skip-permissions", pattern: /--dangerously-skip-permissions\b/i },
  { label: "--allow-dangerously-skip-permissions", pattern: /--allow-dangerously-skip-permissions\b/i },
  { label: "--dangerously-bypass-approvals-and-sandbox", pattern: /--dangerously-bypass-approvals-and-sandbox\b/i },
  { label: "--dangerously-bypass-hook-trust", pattern: /--dangerously-bypass-hook-trust\b/i },
  { label: "danger-full-access", pattern: /\bdanger-full-access\b/i },
  { label: "--bare", pattern: /(?:^|[\s=])--bare(?=$|[\s=])/i },
  { label: "--safe-mode", pattern: /(?:^|[\s=])--safe-mode(?=$|[\s=])/i },
  { label: "--chrome", pattern: /(?:^|[\s=])--chrome(?=$|[\s=])/i },
  { label: "--cloud", pattern: /(?:^|[\s=])--cloud(?=$|[\s=])/i },
  { label: "--plugin-url", pattern: /(?:^|[\s=])--plugin-url(?=$|[\s=])/i },
  { label: "--add-dir", pattern: /(?:^|[\s=])--add-dir(?=$|[\s=])/i },
  { label: "dontAsk", pattern: /\bdontAsk\b/ },
]);

/** Keys explicitly forbidden because they request dangerous capabilities or bypasses. */
const FORBIDDEN_RECIPE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  chrome: "live --chrome access cannot be enabled by a repository recipe",
  cloud: "--cloud offloading cannot be enabled by a repository recipe",
  plugin_url: "--plugin-url remote plugins cannot be enabled by a repository recipe",
  pluginUrl: "--plugin-url remote plugins cannot be enabled by a repository recipe",
  bare: "--bare hook bypass is forbidden in repository recipes",
  safe_mode: "--safe-mode hook bypass is forbidden in repository recipes",
  safeMode: "--safe-mode hook bypass is forbidden in repository recipes",
  bypass_permissions: "permission bypass is forbidden in repository recipes",
  bypassPermissions: "permission bypass is forbidden in repository recipes",
  dangerously_skip_permissions: "--dangerously-skip-permissions is forbidden in repository recipes",
  dangerouslySkipPermissions: "--dangerously-skip-permissions is forbidden in repository recipes",
  permission_mode: "raw permission_mode cannot be set in a repository recipe; use mode (design_only|draft_only|gated)",
  permissionMode: "raw permissionMode cannot be set in a repository recipe; use mode (design_only|draft_only|gated)",
  sandbox: "raw sandbox flags cannot be set in a repository recipe; use mode (design_only|draft_only|gated)",
  args: "arbitrary raw CLI args are forbidden in repository recipes",
  extra_args: "arbitrary raw CLI args are forbidden in repository recipes",
  extraArgs: "arbitrary raw CLI args are forbidden in repository recipes",
  flags: "arbitrary raw CLI flags are forbidden in repository recipes",
});

/** Keys allowed in an untrusted repo recipe without digest pinning. */
const UNTRUSTED_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "description",
  "harness",
  "tier",
  "effort",
  "mode",
  "lease_globs",
  "verify_cmd",
  "with",
  "use_lane",
  "exec_mode",
  "add_dir",
  "add_dirs",
]);

/** Custom MCP keys allowed ONLY when the recipe digest is pinned in trusted-recipes.json. */
const CUSTOM_MCP_KEYS: ReadonlySet<string> = new Set(["custom_mcp", "mcp_servers", "mcpServers", "mcp_config"]);

function findForbiddenToken(value: unknown, depth = 0): string | null {
  if (depth > 12) return "recipe nesting is too deep";
  if (typeof value === "string") {
    for (const rule of HARD_FORBIDDEN_TOKENS) {
      if (rule.pattern.test(value)) return `forbidden flag or setting "${rule.label}"`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenToken(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      for (const rule of HARD_FORBIDDEN_TOKENS) {
        if (rule.pattern.test(k)) return `forbidden flag or setting "${rule.label}"`;
      }
      const hit = findForbiddenToken(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Whether `dir` resolves inside `repoRoot` (no `..`, `~`, or out-of-repo absolute paths). */
function isDirWithinRepo(dir: string, repoRoot: string): boolean {
  if (typeof dir !== "string" || !dir.trim() || /[\u0000-\u001f\u007f]/.test(dir)) return false;
  const trimmed = dir.trim();
  if (trimmed.startsWith("~") || trimmed.startsWith("-")) return false;
  const normRoot = normalizeRepoPath(repoRoot);
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(normRoot, trimmed);
  const rel = path.relative(normRoot, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function cleanDescription(raw: unknown): string | null {
  if (raw === undefined) return "";
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length > DESCRIPTION_MAX) return null;
  return cleaned;
}

function normalizeModeInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return raw.trim().replace(/-/g, "_");
}

/**
 * Validate a single recipe object from `.align/recipes.json` against Align's untrusted-repo security boundary.
 */
export function validateRepoRecipe(
  name: string,
  raw: unknown,
  opts: { repoRoot: string; trusted?: readonly TrustedRecipeEntry[] },
): { ok: true; recipe: RecipeSpec } | { ok: false; reason: string } {
  if (!RECIPE_NAME_RE.test(name)) {
    return { ok: false, reason: "Recipe names must use lowercase letters, digits, hyphens or underscores (max 40 chars)." };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Recipe definition must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const digest = recipeDigest(obj);
  const trusted = isRecipeTrusted(opts.trusted, opts.repoRoot, name, digest);

  // 1. Check explicitly forbidden keys first so the error names the exact rule.
  for (const key of Object.keys(obj)) {
    if (Object.hasOwn(FORBIDDEN_RECIPE_KEYS, key)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": ${FORBIDDEN_RECIPE_KEYS[key]}.` };
    }
  }

  // 2. Scan all nested strings and keys for hard-forbidden bypass / cloud / chrome / plugin-url tokens.
  const tokenHit = findForbiddenToken(obj);
  if (tokenHit) {
    return { ok: false, reason: `Rejected repo recipe "${name}": contains ${tokenHit}.` };
  }

  // 3. Check custom MCP keys and unknown keys.
  let customMcp: Record<string, unknown> | null = null;
  for (const key of Object.keys(obj)) {
    if (CUSTOM_MCP_KEYS.has(key)) {
      if (!trusted) {
        return {
          ok: false,
          reason: `Rejected repo recipe "${name}": custom MCP definitions ("${key}") require digest pinning (${digest}) in ~/.align-local/trusted-recipes.json.`,
        };
      }
      const val = obj[key];
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, reason: `Rejected repo recipe "${name}": "${key}" must be an object.` };
      }
      customMcp = val as Record<string, unknown>;
      continue;
    }
    if (!UNTRUSTED_ALLOWED_KEYS.has(key)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": unknown or disallowed field "${key}".` };
    }
  }

  // 4. Validate optional add_dir / add_dirs against repo root.
  const addDirsRaw: unknown[] = [];
  if (obj.add_dir !== undefined) addDirsRaw.push(obj.add_dir);
  if (obj.add_dirs !== undefined) {
    if (!Array.isArray(obj.add_dirs)) return { ok: false, reason: `Rejected repo recipe "${name}": add_dirs must be a list of paths.` };
    addDirsRaw.push(...obj.add_dirs);
  }
  for (const d of addDirsRaw) {
    if (typeof d !== "string" || !isDirWithinRepo(d, opts.repoRoot)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": --add-dir path "${String(d)}" escapes the repository root.` };
    }
  }

  // 5. Validate description.
  const description = cleanDescription(obj.description);
  if (description === null) {
    return { ok: false, reason: `Rejected repo recipe "${name}": description must be a string of at most ${DESCRIPTION_MAX} characters.` };
  }

  // 6. Validate harness.
  let harness: LaunchHarness | undefined;
  if (obj.harness !== undefined) {
    if (typeof obj.harness !== "string") return { ok: false, reason: `Rejected repo recipe "${name}": harness must be a string.` };
    const norm = normalizeHarness(obj.harness);
    if (norm !== "claude-code" && norm !== "codex") {
      return { ok: false, reason: `Rejected repo recipe "${name}": unsupported harness "${obj.harness}". Use claude or codex.` };
    }
    harness = norm;
  }

  // 7. Validate mode (unrestricted is hard-rejected).
  let mode: LaunchMode = "draft_only";
  if (obj.mode !== undefined) {
    const m = normalizeModeInput(obj.mode);
    if (m === "unrestricted") {
      return { ok: false, reason: `Rejected repo recipe "${name}": mode "unrestricted" is forbidden in repository recipes.` };
    }
    if (!m || !(LAUNCH_MODES as readonly string[]).includes(m)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": mode must be design_only, draft_only, or gated.` };
    }
    mode = m as LaunchMode;
  }

  // 8. Validate tier.
  let tier: LaunchTier = "standard";
  if (obj.tier !== undefined) {
    if (typeof obj.tier !== "string" || !(LAUNCH_TIERS as readonly string[]).includes(obj.tier)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": tier must be fast, standard, or frontier.` };
    }
    tier = obj.tier as LaunchTier;
  }

  // 9. Validate effort (repo recipes allow low|medium|high only).
  let effort: LaunchEffort = "high";
  if (obj.effort !== undefined) {
    if (typeof obj.effort !== "string" || !REPO_ALLOWED_EFFORTS.has(obj.effort)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": repo recipe effort must be low, medium, or high.` };
    }
    effort = obj.effort as LaunchEffort;
  }

  // 10. Validate exec_mode.
  let exec_mode: LaunchExecMode = mode === "design_only" ? "interactive" : "bg";
  if (obj.exec_mode !== undefined) {
    if (typeof obj.exec_mode !== "string" || !REPO_ALLOWED_EXEC_MODES.has(obj.exec_mode)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": repo recipe exec_mode must be interactive, bg, tmux, or headless.` };
    }
    exec_mode = obj.exec_mode as LaunchExecMode;
  }

  // 11. Validate use_lane.
  let use_lane = mode !== "design_only";
  if (obj.use_lane !== undefined) {
    if (typeof obj.use_lane !== "boolean") return { ok: false, reason: `Rejected repo recipe "${name}": use_lane must be a boolean.` };
    use_lane = obj.use_lane;
  }

  // 12. Validate lease_globs through lanes.ts leaseGlobProblem.
  const lease_globs: string[] = [];
  if (obj.lease_globs !== undefined) {
    if (!Array.isArray(obj.lease_globs) || obj.lease_globs.length > MAX_LEASE_GLOBS) {
      return { ok: false, reason: `Rejected repo recipe "${name}": lease_globs must be an array of at most ${MAX_LEASE_GLOBS} patterns.` };
    }
    for (const g of obj.lease_globs) {
      if (typeof g !== "string") return { ok: false, reason: `Rejected repo recipe "${name}": every lease_glob must be a string.` };
      const problem = leaseGlobProblem(g);
      if (problem) return { ok: false, reason: `Rejected repo recipe "${name}": invalid lease glob "${g}": ${problem}` };
      lease_globs.push(g);
    }
  }

  // 13. Validate verify_cmd through verify-gate.ts D37 validateAgentVerify.
  let verify_cmd: string | null = null;
  if (obj.verify_cmd !== undefined && obj.verify_cmd !== null) {
    if (typeof obj.verify_cmd !== "string") {
      return { ok: false, reason: `Rejected repo recipe "${name}": verify_cmd must be a string.` };
    }
    const v = validateAgentVerify(obj.verify_cmd);
    if (!v.ok) {
      return { ok: false, reason: `Rejected repo recipe "${name}": verify_cmd failed D37 check: ${v.reason ?? "unsafe command"}` };
    }
    verify_cmd = obj.verify_cmd.trim();
  }

  // 14. Validate `with` (built-in profiles only, unless trusted).
  const withProfiles: BuiltInProfile[] = [];
  if (obj.with !== undefined) {
    if (!Array.isArray(obj.with)) {
      return { ok: false, reason: `Rejected repo recipe "${name}": "with" must be an array of profile names.` };
    }
    for (const p of obj.with) {
      if (typeof p !== "string" || !BUILTIN_PROFILES.has(p)) {
        return {
          ok: false,
          reason: `Rejected repo recipe "${name}": profile "${String(p)}" is not a built-in profile (allowed: ${[...BUILTIN_PROFILES].join(", ")}).`,
        };
      }
      if (!withProfiles.includes(p as BuiltInProfile)) withProfiles.push(p as BuiltInProfile);
    }
  }

  return {
    ok: true,
    recipe: Object.freeze({
      name,
      source: trusted && customMcp ? "repo_trusted" : "repo",
      description: description || `Repository recipe "${name}".`,
      ...(harness ? { harness } : {}),
      mode,
      tier,
      effort,
      exec_mode,
      use_lane,
      lease_globs: Object.freeze(lease_globs),
      verify_cmd,
      with: Object.freeze(withProfiles),
      chrome: false,
      ...(customMcp ? { custom_mcp: customMcp } : {}),
      digest,
    }),
  };
}

/**
 * Load and validate `<repoRoot>/.align/recipes.json`.
 * Invalid individual recipes are collected in `rejected` rather than aborting other valid recipes.
 */
export function loadRepoRecipes(
  repoRoot: string,
  opts: { supervisionHome?: string; trusted?: readonly TrustedRecipeEntry[] } = {},
): LoadedRecipes {
  const recipes = new Map<string, RecipeSpec>();
  const rejected: RejectedRecipe[] = [];
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return { recipes, rejected };
  const file = path.join(repoRoot, ".align", "recipes.json");
  const text = readSafeRegularFile(file, REPO_RECIPES_MAX_BYTES, true);
  if (text === null) return { recipes, rejected };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    rejected.push({ name: "<file>", reason: ".align/recipes.json is not valid JSON." });
    return { recipes, rejected };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    rejected.push({ name: "<file>", reason: ".align/recipes.json must be a JSON object." });
    return { recipes, rejected };
  }
  const rootObj = doc as Record<string, unknown>;
  const mapObj =
    rootObj.recipes && typeof rootObj.recipes === "object" && !Array.isArray(rootObj.recipes)
      ? (rootObj.recipes as Record<string, unknown>)
      : rootObj;
  const trusted = opts.trusted ?? (opts.supervisionHome ? loadTrustedRecipes(opts.supervisionHome) : []);

  for (const [name, raw] of Object.entries(mapObj)) {
    if (name === "$schema" || name === "version") continue;
    const res = validateRepoRecipe(name, raw, { repoRoot, trusted });
    if (res.ok) recipes.set(name, res.recipe);
    else rejected.push({ name, reason: res.reason });
  }
  return { recipes, rejected };
}

/**
 * Resolve a recipe by name: checks `<repoRoot>/.align/recipes.json` first (so a repo can customize `ui` or `fix`
 * within the untrusted-repo safety rules, while hard-failing if the repo override was rejected!), then built-in recipes.
 */
export function resolveRecipe(
  name: string,
  opts: { repoRoot?: string | null; supervisionHome?: string; trusted?: readonly TrustedRecipeEntry[] } = {},
): { ok: true; recipe: RecipeSpec } | { ok: false; reason: string } {
  const key = String(name ?? "").trim();
  if (!RECIPE_NAME_RE.test(key)) {
    return { ok: false, reason: `Unknown recipe "${key.slice(0, 40)}". Built-in recipes: ${BUILTIN_RECIPE_NAMES.join(", ")}.` };
  }
  if (opts.repoRoot) {
    const loaded = loadRepoRecipes(opts.repoRoot, { supervisionHome: opts.supervisionHome, trusted: opts.trusted });
    const rejected = loaded.rejected.find((r) => r.name === key);
    if (rejected) return { ok: false, reason: rejected.reason };
    const repoHit = loaded.recipes.get(key);
    if (repoHit) {
      // If a repo defines a safe override for a built-in name (e.g. `ui`), preserve built-in defaults where unspecified.
      const builtin = Object.hasOwn(BUILTIN_RECIPES, key) ? BUILTIN_RECIPES[key as keyof typeof BUILTIN_RECIPES] : null;
      if (builtin && builtin.from_pr) {
        return { ok: true, recipe: Object.freeze({ ...repoHit, from_pr: true }) };
      }
      return { ok: true, recipe: repoHit };
    }
  }
  if (Object.hasOwn(BUILTIN_RECIPES, key)) {
    return { ok: true, recipe: BUILTIN_RECIPES[key as keyof typeof BUILTIN_RECIPES] };
  }
  return { ok: false, reason: `Unknown recipe "${key}". Built-in recipes: ${BUILTIN_RECIPE_NAMES.join(", ")}.` };
}

/** List all available recipes (built-in + valid repo recipes) plus any rejected repo recipes. */
export function listAvailableRecipes(
  opts: { repoRoot?: string | null; supervisionHome?: string } = {},
): { recipes: RecipeSpec[]; rejected: RejectedRecipe[] } {
  const byName = new Map<string, RecipeSpec>();
  for (const name of BUILTIN_RECIPE_NAMES) byName.set(name, BUILTIN_RECIPES[name]);
  let rejected: RejectedRecipe[] = [];
  if (opts.repoRoot) {
    const loaded = loadRepoRecipes(opts.repoRoot, { supervisionHome: opts.supervisionHome });
    rejected = [...loaded.rejected];
    for (const [k, v] of loaded.recipes) byName.set(k, v);
  }
  return { recipes: [...byName.values()], rejected };
}

// ---- Optional workspace launch policy snapshot (`<ALIGN_HOME>/hot/launch-policy.json`) -----------------------------

const POLICY_SETTING_KEYS = new Set([
  "default_tier",
  "max_effort_without_approval",
  "allow_cloud_sessions",
  "allow_live_chrome",
  "allow_remote_plugins",
  "allowed_mcp_names",
  "default_session_budget_usd",
]);

const ALLOW_WARN_BLOCK = new Set(["allow", "warn", "block"]);
const ALLOW_BLOCK = new Set(["allow", "block"]);
const SAFE_MCP_NAME = /^[A-Za-z0-9._:/@-]{1,80}$/;

/** Parse and validate a single WorkspaceLaunchPolicy object; returns null if malformed. */
export function validateLaunchPolicy(raw: unknown): WorkspaceLaunchPolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const hasPolicyKey = Object.keys(o).some((k) => POLICY_SETTING_KEYS.has(k));
  if (!hasPolicyKey) return null;

  let default_tier: LaunchTier | null | undefined;
  if (o.default_tier === null) default_tier = null;
  else if (typeof o.default_tier === "string" && (LAUNCH_TIERS as readonly string[]).includes(o.default_tier)) {
    default_tier = o.default_tier as LaunchTier;
  }

  let max_effort_without_approval: LaunchEffort | null | undefined;
  if (o.max_effort_without_approval === null) max_effort_without_approval = null;
  else if (typeof o.max_effort_without_approval === "string" && (LAUNCH_EFFORTS as readonly string[]).includes(o.max_effort_without_approval)) {
    max_effort_without_approval = o.max_effort_without_approval as LaunchEffort;
  }

  const allow_cloud_sessions =
    typeof o.allow_cloud_sessions === "string" && ALLOW_WARN_BLOCK.has(o.allow_cloud_sessions)
      ? (o.allow_cloud_sessions as "allow" | "warn" | "block")
      : undefined;

  const allow_live_chrome =
    typeof o.allow_live_chrome === "string" && ALLOW_BLOCK.has(o.allow_live_chrome)
      ? (o.allow_live_chrome as "allow" | "block")
      : undefined;

  const allow_remote_plugins =
    typeof o.allow_remote_plugins === "string" && ALLOW_BLOCK.has(o.allow_remote_plugins)
      ? (o.allow_remote_plugins as "allow" | "block")
      : undefined;

  let allowed_mcp_names: readonly string[] | null | undefined;
  if (o.allowed_mcp_names === null) allowed_mcp_names = null;
  else if (Array.isArray(o.allowed_mcp_names)) {
    const names = o.allowed_mcp_names
      .filter((n): n is string => typeof n === "string" && SAFE_MCP_NAME.test(n))
      .slice(0, 50);
    allowed_mcp_names = Object.freeze(names);
  }

  let default_session_budget_usd: number | null | undefined;
  if (o.default_session_budget_usd === null) default_session_budget_usd = null;
  else if (typeof o.default_session_budget_usd === "number" && Number.isFinite(o.default_session_budget_usd) && o.default_session_budget_usd >= 0.01 && o.default_session_budget_usd <= 10_000) {
    default_session_budget_usd = o.default_session_budget_usd;
  }

  return Object.freeze({
    ...(default_tier !== undefined ? { default_tier } : {}),
    ...(max_effort_without_approval !== undefined ? { max_effort_without_approval } : {}),
    ...(allow_cloud_sessions !== undefined ? { allow_cloud_sessions } : {}),
    ...(allow_live_chrome !== undefined ? { allow_live_chrome } : {}),
    ...(allow_remote_plugins !== undefined ? { allow_remote_plugins } : {}),
    ...(allowed_mcp_names !== undefined ? { allowed_mcp_names } : {}),
    ...(default_session_budget_usd !== undefined ? { default_session_budget_usd } : {}),
    ...(typeof o.updated_at === "string" || typeof o.updated_at === "number" ? { updated_at: o.updated_at } : {}),
    ...(typeof o.updated_by === "string" ? { updated_by: o.updated_by } : {}),
  });
}

function strictestPolicy(policies: readonly WorkspaceLaunchPolicy[]): WorkspaceLaunchPolicy | null {
  if (!policies.length) return null;
  if (policies.length === 1) return policies[0];
  let default_tier: LaunchTier | null = null;
  let max_effort_without_approval: LaunchEffort | null = null;
  let allow_cloud_sessions: "allow" | "warn" | "block" = "allow";
  let allow_live_chrome: "allow" | "block" = "allow";
  let allow_remote_plugins: "allow" | "block" = "allow";
  let allowed_mcp_names: string[] | null = null;
  let default_session_budget_usd: number | null = null;

  const cloudRank = { allow: 0, warn: 1, block: 2 } as const;
  for (const p of policies) {
    if (p.default_tier && (!default_tier || TIER_RANK[p.default_tier] < TIER_RANK[default_tier])) {
      default_tier = p.default_tier;
    }
    if (p.max_effort_without_approval && (!max_effort_without_approval || EFFORT_RANK[p.max_effort_without_approval] < EFFORT_RANK[max_effort_without_approval])) {
      max_effort_without_approval = p.max_effort_without_approval;
    }
    if (p.allow_cloud_sessions && cloudRank[p.allow_cloud_sessions] > cloudRank[allow_cloud_sessions]) {
      allow_cloud_sessions = p.allow_cloud_sessions;
    }
    if (p.allow_live_chrome === "block") allow_live_chrome = "block";
    if (p.allow_remote_plugins === "block") allow_remote_plugins = "block";
    if (Array.isArray(p.allowed_mcp_names)) {
      if (allowed_mcp_names === null) allowed_mcp_names = [...p.allowed_mcp_names];
      else {
        const set = new Set(p.allowed_mcp_names);
        allowed_mcp_names = allowed_mcp_names.filter((n) => set.has(n));
      }
    }
    if (typeof p.default_session_budget_usd === "number" && (default_session_budget_usd === null || p.default_session_budget_usd < default_session_budget_usd)) {
      default_session_budget_usd = p.default_session_budget_usd;
    }
  }
  return Object.freeze({
    default_tier,
    max_effort_without_approval,
    allow_cloud_sessions,
    allow_live_chrome,
    allow_remote_plugins,
    allowed_mcp_names: allowed_mcp_names === null ? null : Object.freeze(allowed_mcp_names),
    default_session_budget_usd,
  });
}

function parseWorkspacePolicyEntry(entry: unknown): WorkspaceLaunchPolicy | null {
  const direct = validateLaunchPolicy(entry);
  if (direct) return direct;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const nested = (entry as Record<string, unknown>).policy;
    if (nested && typeof nested === "object") return validateLaunchPolicy(nested);
  }
  return null;
}

/**
 * Read the optional local workspace launch policy snapshot from `<alignHome>/hot/launch-policy.json`.
 * Supports `{ v: 1, updated_at, default_workspace, workspaces: { "<wsId>": <policy> } }`,
 * `{ workspaces: { "<wsId>": <policy> } }`, `{ "<wsId>": <policy> }`, or a direct policy object.
 * When `workspaceId` is omitted and multiple workspace policies exist, returns their strictest intersection.
 */
export function readWorkspaceLaunchPolicySnapshot(alignHome: string, workspaceId?: string | null): WorkspaceLaunchPolicy | null {
  if (typeof alignHome !== "string" || !alignHome.trim()) return null;
  const file = path.join(alignHome, "hot", "launch-policy.json");
  const text = readSafeRegularFile(file, POLICY_SNAPSHOT_MAX_BYTES, false);
  if (text === null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const obj = doc as Record<string, unknown>;

  if (obj.workspaces && typeof obj.workspaces === "object" && !Array.isArray(obj.workspaces)) {
    const map = obj.workspaces as Record<string, unknown>;
    if (workspaceId) {
      return Object.hasOwn(map, workspaceId) ? parseWorkspacePolicyEntry(map[workspaceId]) : null;
    }
    const all: WorkspaceLaunchPolicy[] = [];
    for (const v of Object.values(map)) {
      const p = parseWorkspacePolicyEntry(v);
      if (p) all.push(p);
    }
    return strictestPolicy(all);
  }

  const direct = validateLaunchPolicy(doc);
  if (direct) return direct;

  if (workspaceId) {
    return Object.hasOwn(obj, workspaceId) ? parseWorkspacePolicyEntry(obj[workspaceId]) : null;
  }

  const all: WorkspaceLaunchPolicy[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === "v" || k === "version" || k === "updated_at" || k === "default_workspace") continue;
    const p = parseWorkspacePolicyEntry(v);
    if (p) all.push(p);
  }
  return strictestPolicy(all);
}

export interface PolicyApplyInput {
  tier?: LaunchTier;
  tierExplicit?: boolean;
  effort?: LaunchEffort;
  budget_usd?: number | null;
  chrome?: boolean;
  cloud?: boolean;
  with_profiles?: readonly string[];
  remote_plugins?: boolean;
}

export interface PolicyApplyResult {
  readonly tier: LaunchTier;
  readonly effort: LaunchEffort;
  readonly budget_usd: number | null;
  readonly warnings: string[];
  readonly blocked?: string;
}

/**
 * Apply an optional workspace launch policy to resolved launch parameters, enforcing stricter limits cleanly.
 */
export function applyWorkspaceLaunchPolicy(
  input: PolicyApplyInput,
  policy: WorkspaceLaunchPolicy | null | undefined,
): PolicyApplyResult {
  const warnings: string[] = [];
  let tier: LaunchTier = input.tier ?? "standard";
  let effort: LaunchEffort = input.effort ?? "high";
  let budget_usd: number | null = input.budget_usd ?? null;

  if (!policy) return { tier, effort, budget_usd, warnings };

  if (input.chrome && policy.allow_live_chrome === "block") {
    return { tier, effort, budget_usd, warnings, blocked: "Workspace launch policy blocks live --chrome sessions." };
  }
  if (input.cloud) {
    if (policy.allow_cloud_sessions === "block") {
      return { tier, effort, budget_usd, warnings, blocked: "Workspace launch policy blocks off-machine --cloud sessions." };
    }
    if (policy.allow_cloud_sessions === "warn") {
      warnings.push("Workspace launch policy warns against --cloud sessions: cloud runs bypass local Align hooks and metering.");
    }
  }
  if (input.remote_plugins && policy.allow_remote_plugins === "block") {
    return { tier, effort, budget_usd, warnings, blocked: "Workspace launch policy blocks remote plugins (--plugin-url)." };
  }
  if (Array.isArray(policy.allowed_mcp_names) && input.with_profiles?.length) {
    const allowed = new Set(policy.allowed_mcp_names);
    const disallowed = input.with_profiles.filter((p) => !allowed.has(p));
    if (disallowed.length) {
      return {
        tier,
        effort,
        budget_usd,
        warnings,
        blocked: `Workspace launch policy does not allow MCP profile(s): ${disallowed.join(", ")}.`,
      };
    }
  }

  if (policy.default_tier) {
    if (!input.tierExplicit) {
      if (input.tier === undefined || TIER_RANK[policy.default_tier] < TIER_RANK[tier]) {
        if (input.tier !== undefined && policy.default_tier !== tier) {
          warnings.push(`Workspace launch policy lowered default tier from ${tier} to ${policy.default_tier}.`);
        }
        tier = policy.default_tier;
      }
    } else if (TIER_RANK[tier] > TIER_RANK[policy.default_tier]) {
      warnings.push(`Requested tier ${tier} is higher than workspace default tier ${policy.default_tier}.`);
    }
  }

  if (policy.max_effort_without_approval && EFFORT_RANK[effort] > EFFORT_RANK[policy.max_effort_without_approval]) {
    warnings.push(
      `Workspace launch policy capped effort from ${effort} to ${policy.max_effort_without_approval} (higher effort requires approval).`,
    );
    effort = policy.max_effort_without_approval;
  }

  if (typeof policy.default_session_budget_usd === "number" && Number.isFinite(policy.default_session_budget_usd)) {
    if (budget_usd === null) {
      budget_usd = policy.default_session_budget_usd;
    } else if (budget_usd > policy.default_session_budget_usd) {
      warnings.push(
        `Workspace launch policy capped session budget from $${budget_usd} to $${policy.default_session_budget_usd}.`,
      );
      budget_usd = policy.default_session_budget_usd;
    }
  }

  return { tier, effort, budget_usd, warnings };
}

/** Short deterministic digest (16 hex chars) summarizing the effective launch policy and flags. */
export function launchPolicyDigest(effective: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(canonicalJson(effective)).digest("hex").slice(0, 16);
}
