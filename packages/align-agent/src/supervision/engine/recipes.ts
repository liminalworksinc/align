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
import { ensureHome, lockFile } from "../paths.ts";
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
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolve `p` using `realpathSync.native` on `p` or its deepest existing ancestor.
 * Fails closed (returns null) if an existing component is a dangling/looping symlink or cannot be resolved.
 */
function resolveDeepestRealPath(p: string): string | null {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.resolve(real, ...tail.reverse()) : real;
    } catch {
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (st) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** Extract MCP server names from a parsed MCP config or custom_mcp object. */
export function extractMcpServerNames(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  const map =
    obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : obj.mcp_servers && typeof obj.mcp_servers === "object" && !Array.isArray(obj.mcp_servers)
        ? (obj.mcp_servers as Record<string, unknown>)
        : obj;
  const out: string[] = [];
  for (const key of Object.keys(map)) {
    if (key === "$schema" || key === "version") continue;
    out.push(key);
  }
  return out;
}

/**
 * Atomically write `<supervisionHome>/trusted-recipes.json` at mode `0600`, refusing symlinks on both the supervision
 * home directory and target file.
 */
export function writeTrustedRecipes(
  supervisionHome: string,
  entries: readonly TrustedRecipeEntry[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof supervisionHome !== "string" || !supervisionHome.trim() || supervisionHome.includes("\0")) {
    throw new Error("A supervision home folder path is required.");
  }
  const resolvedHome = path.resolve(supervisionHome);
  const beforeHome = fs.lstatSync(resolvedHome, { throwIfNoEntry: false });
  if (beforeHome && (!beforeHome.isDirectory() || beforeHome.isSymbolicLink())) {
    throw new Error("Refusing to write trusted-recipes.json: supervision home is a symlink or not a directory.");
  }
  ensureHome(resolvedHome, platform);
  const afterHome = fs.lstatSync(resolvedHome);
  if (!afterHome.isDirectory() || afterHome.isSymbolicLink()) {
    throw new Error("Refusing to write trusted-recipes.json: supervision home is a symlink.");
  }
  const homeReal = fs.realpathSync.native(resolvedHome);
  const dest = path.join(homeReal, "trusted-recipes.json");
  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Refusing to write trusted-recipes.json: target is a symlink or not a regular file.");
  }

  const seen = new Set<string>();
  const cleaned: TrustedRecipeEntry[] = [];
  for (const e of entries) {
    if (!e || typeof e.sha256 !== "string" || !SHA256_HEX.test(e.sha256)) continue;
    const sha = e.sha256.toLowerCase();
    const repo = typeof e.repo_root === "string" && e.repo_root.trim() ? normalizeRepoPath(e.repo_root.trim()) : undefined;
    const name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined;
    const dedupeKey = `${repo ?? "*"}::${name ?? "*"}::${sha}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    cleaned.push({
      sha256: sha,
      ...(repo ? { repo_root: repo } : {}),
      ...(name ? { name } : {}),
      ...(typeof e.trusted_at === "number" && Number.isFinite(e.trusted_at) ? { trusted_at: Math.floor(e.trusted_at) } : {}),
    });
  }

  const body = `${JSON.stringify({ v: 1, entries: cleaned }, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > TRUSTED_RECIPES_MAX_BYTES) {
    throw new Error("trusted-recipes.json exceeds the maximum allowed size.");
  }

  const tmp = path.join(homeReal, `.trusted-recipes-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    lockFile(tmp, platform);
    const destCheck = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (destCheck && (destCheck.isSymbolicLink() || !destCheck.isFile())) {
      throw new Error("Refusing to overwrite symlinked trusted-recipes.json.");
    }
    fs.renameSync(tmp, dest);
    lockFile(dest, platform);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already cleaned */
    }
    throw err;
  }
  return dest;
}

export interface InspectedRepoRecipeForTrust {
  readonly ok: true;
  readonly name: string;
  readonly repo_root: string;
  readonly digest: string;
  readonly recipe: RecipeSpec;
  readonly custom_mcp_names: readonly string[];
}

/**
 * Inspect a single recipe in `<repoRoot>/.align/recipes.json` before pinning its digest: refuses symlinks, missing
 * recipes, malformed JSON, and any recipe carrying hard-forbidden flags or modes.
 */
export function inspectRepoRecipeForTrust(
  repoRoot: string,
  recipeName: string,
): InspectedRepoRecipeForTrust | { readonly ok: false; readonly reason: string } {
  const key = String(recipeName ?? "").trim();
  if (!RECIPE_NAME_RE.test(key)) {
    return { ok: false, reason: "Recipe names must use lowercase letters, digits, hyphens or underscores (max 40 chars)." };
  }
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    return { ok: false, reason: "A repository root is required to trust a repo recipe." };
  }
  const file = path.join(repoRoot, ".align", "recipes.json");
  const text = readSafeRegularFile(file, REPO_RECIPES_MAX_BYTES, true);
  if (text === null) {
    return { ok: false, reason: `No readable non-symlink .align/recipes.json found in ${repoRoot}.` };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: ".align/recipes.json is not valid JSON." };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, reason: ".align/recipes.json must be a JSON object." };
  }
  const rootObj = doc as Record<string, unknown>;
  const mapObj =
    rootObj.recipes && typeof rootObj.recipes === "object" && !Array.isArray(rootObj.recipes)
      ? (rootObj.recipes as Record<string, unknown>)
      : rootObj;
  if (!Object.hasOwn(mapObj, key)) {
    return { ok: false, reason: `Recipe "${key}" was not found in .align/recipes.json.` };
  }
  const raw = mapObj[key];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `Recipe "${key}" in .align/recipes.json must be a JSON object.` };
  }
  const normRepo = normalizeRepoPath(repoRoot);
  const digest = recipeDigest(raw);
  const checked = validateRepoRecipe(key, raw, {
    repoRoot: normRepo,
    trusted: [{ sha256: digest, repo_root: normRepo, name: key }],
  });
  if (!checked.ok) return checked;
  return {
    ok: true,
    name: key,
    repo_root: normRepo,
    digest,
    recipe: checked.recipe,
    custom_mcp_names: Object.freeze(extractMcpServerNames(checked.recipe.custom_mcp)),
  };
}

/**
 * Pin the SHA-256 digest of `<repoRoot>/.align/recipes.json` recipe `recipeName` into
 * `<supervisionHome>/trusted-recipes.json` (atomic mode `0600`, refusing symlinks and hard-forbidden recipes).
 */
export function trustRepoRecipe(
  supervisionHome: string,
  repoRoot: string,
  recipeName: string,
  platform: NodeJS.Platform = process.platform,
  now = Date.now(),
):
  | { readonly ok: true; readonly entry: TrustedRecipeEntry; readonly file: string; readonly recipe: RecipeSpec }
  | { readonly ok: false; readonly reason: string } {
  const inspected = inspectRepoRecipeForTrust(repoRoot, recipeName);
  if (!inspected.ok) return inspected;
  const dest = path.join(path.resolve(supervisionHome), "trusted-recipes.json");
  const existingStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    return { ok: false, reason: "Refusing to write trusted-recipes.json: target is a symlink or not a regular file." };
  }
  const current = loadTrustedRecipes(supervisionHome);
  const kept = current.filter((e) => !(e.name === inspected.name && e.repo_root && normalizeRepoPath(e.repo_root) === inspected.repo_root));
  const entry: TrustedRecipeEntry = {
    sha256: inspected.digest,
    repo_root: inspected.repo_root,
    name: inspected.name,
    trusted_at: Math.floor(now),
  };
  try {
    const file = writeTrustedRecipes(supervisionHome, [...kept, entry], platform);
    return { ok: true, entry, file, recipe: inspected.recipe };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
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

/** Whether `dir` resolves inside `repoRoot` after realpath resolution (blocks `..`, `~`, out-of-repo paths, and symlink escapes). */
function isDirWithinRepo(dir: string, repoRoot: string): boolean {
  if (typeof dir !== "string" || !dir.trim() || /[\u0000-\u001f\u007f]/.test(dir)) return false;
  const trimmed = dir.trim();
  if (trimmed.startsWith("~") || trimmed.startsWith("-")) return false;
  const normRoot = resolveDeepestRealPath(repoRoot) ?? normalizeRepoPath(repoRoot);
  const rawCandidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(normRoot, trimmed);
  const resolvedCandidate = resolveDeepestRealPath(rawCandidate);
  if (!resolvedCandidate) return false;
  const rel = path.relative(normRoot, resolvedCandidate);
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

/** Human-readable one-line summary of an active workspace launch policy (includes allowed_mcp_names when set). */
export function formatWorkspaceLaunchPolicySummary(policy: WorkspaceLaunchPolicy | null | undefined): string | null {
  if (!policy) return null;
  const parts: string[] = [];
  if (policy.default_tier) parts.push(`tier=${policy.default_tier}`);
  if (policy.max_effort_without_approval) parts.push(`max-effort=${policy.max_effort_without_approval}`);
  if (policy.allow_cloud_sessions && policy.allow_cloud_sessions !== "allow") parts.push(`cloud=${policy.allow_cloud_sessions}`);
  if (policy.allow_live_chrome && policy.allow_live_chrome !== "allow") parts.push(`chrome=${policy.allow_live_chrome}`);
  if (policy.allow_remote_plugins && policy.allow_remote_plugins !== "allow") parts.push(`remote-plugins=${policy.allow_remote_plugins}`);
  if (Array.isArray(policy.allowed_mcp_names)) {
    parts.push(policy.allowed_mcp_names.length ? `mcp=[${policy.allowed_mcp_names.join(",")}]` : "mcp=none");
  }
  if (policy.default_session_budget_usd != null) parts.push(`budget=$${policy.default_session_budget_usd}`);
  return parts.length ? parts.join(", ") : "defaults";
}

export interface LaunchPolicyDriftOptions {
  readonly policy: WorkspaceLaunchPolicy;
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly supervisionHome?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface LaunchPolicyDriftReport {
  readonly summary: string;
  readonly conflicts: readonly string[];
}

function findEnclosingRepoDir(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git")) || fs.existsSync(path.join(cur, ".align", "recipes.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function readJsonMcpNames(file: string): { names: string[]; raw: Record<string, unknown> | null } {
  const text = readSafeRegularFile(file, POLICY_SNAPSHOT_MAX_BYTES, false);
  if (text === null) return { names: [], raw: null };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { names: [], raw: null };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { names: [], raw: null };
  const obj = doc as Record<string, unknown>;
  const servers =
    obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
      ? Object.keys(obj.mcpServers as Record<string, unknown>)
      : obj.mcp_servers && typeof obj.mcp_servers === "object" && !Array.isArray(obj.mcp_servers)
        ? Object.keys(obj.mcp_servers as Record<string, unknown>)
        : [];
  return { names: servers, raw: obj };
}

function readCodexTomlMcpNames(file: string): string[] {
  const text = readSafeRegularFile(file, POLICY_SNAPSHOT_MAX_BYTES, false);
  if (text === null) return [];
  const names = new Set<string>();
  const re = /^\s*\[mcp_servers\.([^\]]+)\]\s*(?:#.*)?$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const seg = m[1].trim();
    let name: string;
    if (seg.startsWith('"') || seg.startsWith("'")) {
      const q = seg[0];
      const end = seg.indexOf(q, 1);
      name = end > 1 ? seg.slice(1, end) : seg.slice(1);
    } else {
      name = seg.split(".")[0].trim();
    }
    if (name) names.add(name);
  }
  return [...names];
}

function hasRemotePluginUrl(obj: Record<string, unknown>): boolean {
  const keys = ["pluginUrls", "plugin_urls", "plugins", "extraKnownMarketplaces"];
  for (const key of keys) {
    if (!Object.hasOwn(obj, key)) continue;
    const text = JSON.stringify(obj[key]);
    if (text && /https?:\/\//i.test(text)) return true;
  }
  return false;
}

const MODEL_OVERRIDE_ENV_KEYS = [
  "ALIGN_CLAUDE_MODEL_FAST",
  "ALIGN_CLAUDE_MODEL_STANDARD",
  "ALIGN_CLAUDE_MODEL_FRONTIER",
  "ALIGN_CODEX_MODEL_FAST",
  "ALIGN_CODEX_MODEL_STANDARD",
  "ALIGN_CODEX_MODEL_FRONTIER",
] as const;

/**
 * Read-only drift and conflict detector shared by `align doctor` and `align supervise doctor`.
 * Checks repo `.align/recipes.json`, local MCP/harness configs (`.mcp.json`, `~/.claude/settings.json`,
 * `~/.codex/config.toml`), and environment overrides against the active workspace launch policy.
 */
export function inspectLaunchPolicyDrift(opts: LaunchPolicyDriftOptions): LaunchPolicyDriftReport {
  const { policy } = opts;
  const summary = formatWorkspaceLaunchPolicySummary(policy) ?? "defaults";
  const conflicts: string[] = [];
  const cwd = opts.cwd ? path.resolve(opts.cwd) : null;
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : null;
  const env = opts.env ?? {};
  const allowedMcp = Array.isArray(policy.allowed_mcp_names) ? new Set(policy.allowed_mcp_names) : null;

  // (a) Repo `.align/recipes.json` checks in cwd or enclosing repo root.
  const repoDir = cwd ? findEnclosingRepoDir(cwd) : null;
  if (repoDir) {
    const loaded = loadRepoRecipes(repoDir, { supervisionHome: opts.supervisionHome });
    for (const rej of loaded.rejected) {
      conflicts.push(`.align/recipes.json recipe "${rej.name}" rejected (${rej.reason})`);
    }
    for (const [name, rec] of loaded.recipes) {
      if (policy.max_effort_without_approval && EFFORT_RANK[rec.effort] > EFFORT_RANK[policy.max_effort_without_approval]) {
        conflicts.push(
          `.align/recipes.json recipe "${name}" effort "${rec.effort}" exceeds max_effort_without_approval "${policy.max_effort_without_approval}"`,
        );
      }
      if (policy.default_tier && TIER_RANK[rec.tier] > TIER_RANK[policy.default_tier]) {
        conflicts.push(`.align/recipes.json recipe "${name}" tier "${rec.tier}" exceeds default_tier "${policy.default_tier}"`);
      }
      if (allowedMcp) {
        const badWith = rec.with.filter((p) => !allowedMcp.has(p));
        if (badWith.length) {
          conflicts.push(`.align/recipes.json recipe "${name}" uses disallowed MCP profile(s): ${badWith.join(", ")}`);
        }
        if (rec.custom_mcp) {
          const badCustom = extractMcpServerNames(rec.custom_mcp).filter((s) => !allowedMcp.has(s));
          if (badCustom.length) {
            conflicts.push(`.align/recipes.json recipe "${name}" defines disallowed custom MCP server(s): ${badCustom.join(", ")}`);
          }
        }
      }
    }
  }

  // (b) Local MCP and harness config checks against allowed_mcp_names and allow_remote_plugins.
  const checkedMcpFiles = new Set<string>();
  const checkJsonMcpFile = (file: string, label: string, checkPlugins = false): void => {
    const abs = path.resolve(file);
    if (checkedMcpFiles.has(abs)) return;
    checkedMcpFiles.add(abs);
    const parsed = readJsonMcpNames(abs);
    if (allowedMcp && parsed.names.length) {
      const bad = parsed.names.filter((n) => !allowedMcp.has(n));
      if (bad.length) conflicts.push(`${label} defines MCP server(s) not in allowed_mcp_names: ${bad.join(", ")}`);
    }
    if (checkPlugins && policy.allow_remote_plugins === "block" && parsed.raw && hasRemotePluginUrl(parsed.raw)) {
      conflicts.push(`${label} configures remote plugin URLs while allow_remote_plugins=block`);
    }
  };

  if (cwd) checkJsonMcpFile(path.join(cwd, ".mcp.json"), ".mcp.json");
  if (repoDir && repoDir !== cwd) checkJsonMcpFile(path.join(repoDir, ".mcp.json"), ".mcp.json");
  if (homeDir) {
    checkJsonMcpFile(path.join(homeDir, ".claude", "settings.json"), "~/.claude/settings.json", true);
    if (allowedMcp) {
      const codexNames = readCodexTomlMcpNames(path.join(homeDir, ".codex", "config.toml"));
      const badCodex = codexNames.filter((n) => !allowedMcp.has(n));
      if (badCodex.length) {
        conflicts.push(`~/.codex/config.toml defines MCP server(s) not in allowed_mcp_names: ${badCodex.join(", ")}`);
      }
    }
  }

  // (c) Environment overrides conflicting with Remote Control or workspace tier defaults.
  const remoteEnvHits: string[] = [];
  if (typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim()) remoteEnvHits.push("ANTHROPIC_API_KEY");
  if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim()) remoteEnvHits.push("ANTHROPIC_BASE_URL");
  if (remoteEnvHits.length) {
    conflicts.push(`env ${remoteEnvHits.join(" and ")} set (conflicts with claude.ai Remote Control)`);
  }
  const modelEnvHits = MODEL_OVERRIDE_ENV_KEYS.filter((k) => typeof env[k] === "string" && env[k]!.trim().length > 0);
  if (modelEnvHits.length && policy.default_tier) {
    conflicts.push(`env ${modelEnvHits.join(", ")} set alongside workspace default_tier=${policy.default_tier}`);
  }

  return { summary, conflicts: Object.freeze(conflicts) };
}
