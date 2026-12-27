// Governed launch CLI commands: `align launch`, `align go <recipe>`, and `align attach [<id-or-mission>]`.
//
// All three commands are human-oriented starting gates that translate Align concepts (goal, mission, lane, mode,
// tier, effort, budget, recipe, workspace launch policy) into exact native harness argv without shell execution
// (`shell: false`). Supports `--dry-run`, `--json`, `--list`/`--list-recipes`, and `--trust-recipe <name>`.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { loadFeed, loadMe } from "../goals.ts";
import { hasTable, openDb, openDbReadOnly, stmt, type Db } from "./db/open.ts";
import { isPrivateSocket, requestOptions } from "./endpoint.ts";
import {
  bindConfirmation,
  confirmCli,
  confirmPreflight,
  relaxWhat,
  revokeConfirmation,
  v3ApprovalPort,
  v3ProofVerifier,
  windowsOverrideText,
  type ApprovalPort,
  type ClosableProofVerifier,
  type ProofVerifier,
} from "./engine/confirm.ts";
import { assertSafeLaneId, writeLaneDevtoolsMcpConfig } from "./engine/devtools.ts";
import {
  buildLaunchSpec,
  findLaunchForAttach,
  LaunchError,
  markLaunchEnded,
  newLaunchId,
  recordLaunch,
  updateLaunch,
  type LaunchActor,
  type LaunchRow,
  type LaunchSpec,
} from "./engine/launch.ts";
import {
  createLane,
  LANE_NAME,
  laneForPath,
  LaneRefusal,
  listLanes,
  nodeGit,
  nodePorts,
  worktreeFor,
  type GitRunner,
  type LaneDeps,
  type LaneRow,
  type PortProbe,
} from "./engine/lanes.ts";
import { writeLockMirror } from "./engine/lock-mirror.ts";
import { ensureMission, getMission, LIVE_STATUSES, MISSION_ID, normalizeHarness } from "./engine/missions.ts";
import { setMode } from "./engine/modes.ts";
import {
  BUILTIN_PROFILES,
  BUILTIN_RECIPE_NAMES,
  extractMcpServerNames,
  inspectRepoRecipeForTrust,
  LAUNCH_EFFORTS,
  LAUNCH_EXEC_MODES,
  LAUNCH_MODES,
  LAUNCH_TIERS,
  listAvailableRecipes,
  readWorkspaceLaunchPolicySnapshot,
  resolveRecipe,
  trustRepoRecipe,
  type LaunchEffort,
  type LaunchExecMode,
  type LaunchHarness,
  type LaunchMode,
  type LaunchTier,
  type RecipeSpec,
  type WorkspaceLaunchPolicy,
} from "./engine/recipes.ts";
import {
  DEFAULT_REMOTE_URL_TTL_MS,
  extractRemoteControlUrl,
  formatRemoteControlSummary,
  preflightRemoteControl,
  type RemoteControlHarness,
  type ValidatedRemoteUrl,
} from "./engine/remote-control.ts";
import { setVerifyCmd, syncProofGateFlag, validateAgentVerify, verifyCmdProblem, verifyCmdSha256 } from "./engine/verify-gate.ts";
import { McStop, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { ensureHome, layout, lockFile } from "./paths.ts";
import {
  attachArgv,
  attachSession,
  launchBackground,
  launchInteractive,
  resolveHarness,
  type BackgroundLaunchOptions,
  type BackgroundLaunchResult,
  type InteractiveLaunchOptions,
  type InteractiveLaunchResult,
  type LaunchSpawnDeps,
} from "./platform/spawn.ts";
import { resolveRepo } from "./workstream.ts";

export interface RemoteLaunchOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onChunk?: (chunk: string) => void;
}

export interface RemoteLaunchResult extends InteractiveLaunchResult {
  readonly output?: string;
}

export interface RemoteRegisterPayload {
  readonly launch_id: string;
  readonly mission_id: string | null;
  readonly session_id: string | null;
  readonly url: string;
  readonly harness: RemoteControlHarness;
  readonly ttl_ms: number;
}

export interface LaunchCliDeps {
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
  readonly cwd?: string;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly personPresent?: boolean;
  readonly workspaceHome?: string;
  readonly workspacePolicy?: WorkspaceLaunchPolicy | null;
  readonly git?: GitRunner;
  readonly ports?: PortProbe;
  readonly spawnDeps?: LaunchSpawnDeps;
  readonly newSessionId?: () => string;
  readonly approvalPort?: ApprovalPort;
  readonly verifier?: ProofVerifier;
  readonly preflightRemote?: typeof preflightRemoteControl;
  readonly runInteractive?: (bin: "claude" | "codex", args: readonly string[], o: InteractiveLaunchOptions) => Promise<InteractiveLaunchResult>;
  readonly runBackground?: (bin: "claude" | "codex", args: readonly string[], o: BackgroundLaunchOptions) => Promise<BackgroundLaunchResult>;
  readonly runRemote?: (bin: "claude" | "codex", args: readonly string[], o: RemoteLaunchOptions) => Promise<RemoteLaunchResult>;
  readonly registerRemoteUrl?: (socketPath: string, payload: RemoteRegisterPayload) => Promise<boolean>;
  readonly runAttach?: (harness: "claude-code" | "codex", targetId: string, o: InteractiveLaunchOptions) => Promise<InteractiveLaunchResult>;
}

const LAUNCH_ONE_OPTS = new Set([
  "harness",
  "recipe",
  "trust-recipe",
  "goal",
  "mission",
  "lane",
  "mode",
  "tier",
  "model",
  "effort",
  "budget-usd",
  "exec-mode",
  "with",
  "from-pr",
  "verify",
  "port",
  "name",
  "remote-name",
  "mcp-config",
  "workspace",
]);

const LAUNCH_FLAG_OPTS = new Set([
  "no-lane",
  "chrome",
  "cloud",
  "remote-control",
  "bg",
  "tmux",
  "headless",
  "dry-run",
  "json",
  "list",
  "list-recipes",
  "allow-software-key",
  "help",
  "h",
]);

const ATTACH_ONE_OPTS = new Set(["harness"]);
const ATTACH_FLAG_OPTS = new Set(["dry-run", "json", "help", "h"]);
const PR_ARG_RE = /^(\d{1,7}|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d{1,7})$/;
const LIVE_SESSION_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

interface ParsedArgs {
  pos: string[];
  one: Map<string, string>;
  flags: Set<string>;
}

function usage(message: string): never {
  throw new McStop(message, 2);
}

function cleanShort(s: string, max = 40): string {
  return s.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max);
}

function parseCliArgs(args: readonly string[], oneOpts: ReadonlySet<string>, flagOpts: ReadonlySet<string>): ParsedArgs {
  const out: ParsedArgs = { pos: [], one: new Map(), flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (flagOpts.has(name)) {
      if (inline !== undefined) usage(`--${name} takes no value.`);
      if (out.flags.has(name)) usage(`--${name} was given twice.`);
      out.flags.add(name);
      continue;
    }
    if (!oneOpts.has(name)) usage(`Unknown option ${cleanShort(a)}.`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= args.length) usage(`--${name} needs a value.`);
      value = args[++i];
    }
    if (out.one.has(name)) usage(`--${name} was given twice.`);
    out.one.set(name, value);
  }
  return out;
}

function realCwd(raw?: string): string {
  const resolved = path.resolve(raw ?? process.cwd());
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function resolveWorkspacePolicy(
  env: NodeJS.ProcessEnv,
  supervisionHome: string,
  workspaceHome: string,
  workspaceId: string | null,
  explicit?: WorkspaceLaunchPolicy | null,
): WorkspaceLaunchPolicy | null {
  if (explicit !== undefined) return explicit;
  const fromWs = readWorkspaceLaunchPolicySnapshot(workspaceHome, workspaceId);
  if (fromWs) return fromWs;
  if (supervisionHome !== workspaceHome) {
    const fromSup = readWorkspaceLaunchPolicySnapshot(supervisionHome, workspaceId);
    if (fromSup) return fromSup;
  }
  const envHome = env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : null;
  if (envHome && envHome !== workspaceHome && envHome !== supervisionHome) {
    return readWorkspaceLaunchPolicySnapshot(envHome, workspaceId);
  }
  return null;
}

const SAFE_CUSTOM_MCP_NAME = /^[A-Za-z0-9._:/@-]{1,80}$/;
const RESERVED_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function extractValidatedCustomMcp(
  customMcp: Record<string, unknown> | null | undefined,
  withDevtools: boolean,
): Record<string, Record<string, unknown>> {
  if (!customMcp) return {};
  const map =
    customMcp.mcpServers && typeof customMcp.mcpServers === "object" && !Array.isArray(customMcp.mcpServers)
      ? (customMcp.mcpServers as Record<string, unknown>)
      : customMcp.mcp_servers && typeof customMcp.mcp_servers === "object" && !Array.isArray(customMcp.mcp_servers)
        ? (customMcp.mcp_servers as Record<string, unknown>)
        : customMcp;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, def] of Object.entries(map)) {
    if (name === "$schema" || name === "version") continue;
    if (RESERVED_PROTO_KEYS.has(name) || !SAFE_CUSTOM_MCP_NAME.test(name)) {
      throw new McStop(`Invalid custom MCP server name "${cleanShort(name, 40)}" in trusted recipe.`, 1);
    }
    if (name === "align-supervise") {
      throw new McStop('Trusted recipe custom_mcp cannot redefine the reserved "align-supervise" MCP server.', 1);
    }
    if (withDevtools && name === "chrome-devtools") {
      throw new McStop('Trusted recipe custom_mcp cannot override the built-in "chrome-devtools" profile.', 1);
    }
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      throw new McStop(`Custom MCP server "${name}" in trusted recipe must be a JSON object.`, 1);
    }
    out[name] = def as Record<string, unknown>;
  }
  return out;
}

function isContainedPath(parentReal: string, childReal: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string): string => (platform === "win32" || platform === "darwin" ? p.toLowerCase() : p);
  const base = norm(parentReal);
  const target = norm(childReal);
  const sep = base.endsWith(path.sep) ? "" : path.sep;
  return target.startsWith(`${base}${sep}`);
}

function ensurePrivateDir(dir: string, label: string, platform: NodeJS.Platform): string {
  const before = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (before && (!before.isDirectory() || before.isSymbolicLink())) {
    throw new McStop(`Refusing ${label} path: expected a private directory, not a symlink or file.`, 1);
  }
  ensureHome(dir, platform);
  const after = fs.lstatSync(dir);
  if (!after.isDirectory() || after.isSymbolicLink()) {
    throw new McStop(`Refusing ${label} path: expected a private directory, not a symlink.`, 1);
  }
  return fs.realpathSync.native(dir);
}

/**
 * Write a private 0600 scoped MCP config JSON for `chrome-devtools` and/or digest-pinned `recipe.custom_mcp`
 * alongside Align's own `align-supervise` bridge. Refuses symlinks and verifies realpath containment.
 */
function writeScopedMcpConfig(
  supervisionHome: string,
  runtimeKey: string,
  opts: {
    port: number | null;
    platform: NodeJS.Platform;
    harness: LaunchHarness;
    withDevtools: boolean;
    customMcp?: Record<string, unknown> | null;
  },
): string {
  const customServers = extractValidatedCustomMcp(opts.customMcp, opts.withDevtools);
  const hasCustom = Object.keys(customServers).length > 0;
  if (opts.withDevtools && !hasCustom) {
    return writeLaneDevtoolsMcpConfig(supervisionHome, runtimeKey, {
      port: opts.port,
      platform: opts.platform,
      harness: opts.harness,
    }).mcpConfigPath;
  }

  let mcpConfigPath: string;
  let laneReal: string;
  let mcpServers: Record<string, unknown>;

  if (opts.withDevtools) {
    const base = writeLaneDevtoolsMcpConfig(supervisionHome, runtimeKey, {
      port: opts.port,
      platform: opts.platform,
      harness: opts.harness,
    });
    mcpConfigPath = base.mcpConfigPath;
    laneReal = path.dirname(mcpConfigPath);
    const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    mcpServers = { ...(parsed.mcpServers ?? {}), ...customServers };
  } else {
    const safeLane = assertSafeLaneId(runtimeKey);
    const homeReal = ensurePrivateDir(path.resolve(supervisionHome), "supervision home", opts.platform);
    const runtimeReal = ensurePrivateDir(path.join(homeReal, "runtime"), "runtime", opts.platform);
    if (!isContainedPath(homeReal, runtimeReal, opts.platform)) {
      throw new McStop("Runtime directory escaped supervision home.", 1);
    }
    const laneDir = path.join(runtimeReal, safeLane);
    if (path.dirname(laneDir) !== runtimeReal) {
      throw new McStop("Lane runtime path escaped runtime directory.", 1);
    }
    laneReal = ensurePrivateDir(laneDir, "lane runtime", opts.platform);
    if (!isContainedPath(runtimeReal, laneReal, opts.platform)) {
      throw new McStop("Lane runtime directory escaped runtime root.", 1);
    }
    mcpConfigPath = path.join(laneReal, "mcp.json");
    const existingCfg = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
    if (existingCfg && (!existingCfg.isFile() || existingCfg.isSymbolicLink())) {
      throw new McStop("Refusing to write mcp.json: path is a symlink or directory.", 1);
    }
    mcpServers = {
      "align-supervise": {
        type: "stdio",
        command: "align",
        args: ["supervise", "mcp-stdio", "--harness", opts.harness, "--home", homeReal],
      },
      ...customServers,
    };
  }

  const tmpFile = path.join(laneReal, `.mcp-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    lockFile(tmpFile, opts.platform);
    const destStat = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
    if (destStat && (destStat.isSymbolicLink() || !destStat.isFile())) {
      throw new McStop("Refusing to overwrite symlinked mcp.json.", 1);
    }
    fs.renameSync(tmpFile, mcpConfigPath);
    lockFile(mcpConfigPath, opts.platform);
  } catch (err) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* already cleaned */
    }
    throw err;
  }
  const finalReal = fs.realpathSync.native(mcpConfigPath);
  if (!isContainedPath(laneReal, finalReal, opts.platform)) {
    throw new McStop("Written mcp.json escaped lane runtime directory.", 1);
  }
  return finalReal;
}

interface ResolvedGoalInfo {
  readonly id: string;
  readonly title: string;
  readonly version: number;
  readonly status: string;
  readonly workspace_id: string;
  readonly workspace_name: string;
}

interface GoalLookupResult {
  readonly ref: string;
  readonly found: boolean;
  readonly goal: ResolvedGoalInfo | null;
  readonly note: string | null;
}

function candidateFeedWorkspaces(homeDir: string, explicitWs: string | null): string[] {
  if (explicitWs) return [explicitWs];
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined) => {
    if (typeof id === "string" && id.trim() && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  const me = loadMe(homeDir);
  if (me) {
    push(me.default_workspace);
    for (const w of me.workspaces ?? []) push(w?.id);
  }
  const feedsDir = path.join(homeDir, "feeds");
  try {
    const st = fs.lstatSync(feedsDir, { throwIfNoEntry: false });
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      for (const entry of fs.readdirSync(feedsDir)) {
        if (!entry.endsWith(".json") || entry.startsWith("activity-") || entry.startsWith("asks-")) continue;
        push(entry.slice(0, -5));
      }
    }
  } catch {
    /* ignore unreadable feeds dir */
  }
  return ids;
}

/** Read-only local workspace goal cache lookup (never makes network calls). */
function resolveCachedGoal(
  homes: readonly string[],
  goalRef: string,
  explicitWs: string | null,
): GoalLookupResult {
  const ref = goalRef.trim();
  const refLower = ref.toLowerCase();
  let sawFeed = false;
  const allGoals: ResolvedGoalInfo[] = [];

  for (const home of homes) {
    if (!home) continue;
    for (const wsId of candidateFeedWorkspaces(home, explicitWs)) {
      const feed = loadFeed(home, wsId);
      if (!feed || !Array.isArray(feed.goals)) continue;
      sawFeed = true;
      for (const g of feed.goals) {
        if (!g || typeof g.id !== "string" || typeof g.title !== "string") continue;
        allGoals.push({
          id: g.id,
          title: g.title,
          version: Number(g.version ?? 1),
          status: String(g.status ?? "active"),
          workspace_id: feed.workspace_id || wsId,
          workspace_name: feed.workspace_name || wsId,
        });
      }
    }
  }

  const exactId = allGoals.find((g) => g.id === ref);
  if (exactId) return { ref, found: true, goal: exactId, note: null };
  const ciId = allGoals.find((g) => g.id.toLowerCase() === refLower);
  if (ciId) return { ref, found: true, goal: ciId, note: null };
  const ciTitle = allGoals.find((g) => g.title.toLowerCase() === refLower);
  if (ciTitle) return { ref, found: true, goal: ciTitle, note: null };
  if (ref.length >= 4) {
    const prefixHits = allGoals.filter((g) => g.id.startsWith(ref));
    if (prefixHits.length === 1) return { ref, found: true, goal: prefixHits[0], note: null };
  }

  return {
    ref,
    found: false,
    goal: null,
    note: sawFeed
      ? "not found in local workspace goal cache (using raw ALIGN_GOAL_REF)"
      : "offline or unpaired (local workspace goal cache unavailable)",
  };
}

/** Best-effort registration of a live Remote Control URL with align-d over its private socket. Never throws. */
function postRemoteControlRegister(
  socketPath: string,
  payload: RemoteRegisterPayload,
  platform: NodeJS.Platform,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      if (platform !== "win32" && !isPrivateSocket(socketPath)) {
        resolve(false);
        return;
      }
      const data = Buffer.from(JSON.stringify(payload), "utf8");
      const req = http.request(
        {
          ...requestOptions(socketPath, { platform }),
          method: "POST",
          path: "/remote-control/register",
          headers: {
            "content-type": "application/json",
            "content-length": data.length,
          },
          timeout: 2_000,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
      req.end(data);
    } catch {
      resolve(false);
    }
  });
}

function revokeRemoteControlUrl(
  socketPath: string,
  payload: { launch_id?: string | null; mission_id?: string | null },
  platform: NodeJS.Platform,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      if (platform !== "win32" && !isPrivateSocket(socketPath)) {
        resolve(false);
        return;
      }
      const data = Buffer.from(JSON.stringify(payload), "utf8");
      const req = http.request(
        {
          ...requestOptions(socketPath, { platform }),
          method: "POST",
          path: "/remote-control/revoke",
          headers: {
            "content-type": "application/json",
            "content-length": data.length,
          },
          timeout: 2_000,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
      req.end(data);
    } catch {
      resolve(false);
    }
  });
}

const REMOTE_OUTPUT_CAP = 32_768;

/**
 * Spawn a Remote Control harness with `shell: false`, forwarding output live to the user terminal while capturing
 * chunks through `opts.onChunk` so Align can extract and register the validated Remote Control URL.
 */
function launchRemoteCapture(
  bin: "claude" | "codex",
  args: readonly string[],
  opts: RemoteLaunchOptions,
  spawnDeps: LaunchSpawnDeps | undefined,
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<RemoteLaunchResult> {
  const platform = spawnDeps?.platform ?? process.platform;
  const found = resolveHarness(bin, opts.env, platform, spawnDeps?.fsx);
  if ("refused" in found) {
    return Promise.resolve({ ok: false, code: null, signal: null, note: found.refused });
  }
  const spawnFn = spawnDeps?.spawnFn ?? nodeSpawn;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    const settle = (r: RemoteLaunchResult): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child: ChildProcess;
    try {
      child = spawnFn(found.file, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        stdio: ["inherit", "pipe", "pipe"],
      });
    } catch (e) {
      settle({ ok: false, code: null, signal: null, note: e instanceof Error ? e.message : String(e) });
      return;
    }
    const pushChunk = (text: string, writer: (t: string) => void): void => {
      writer(text);
      output += text;
      if (output.length > REMOTE_OUTPUT_CAP) output = output.slice(-REMOTE_OUTPUT_CAP);
      opts.onChunk?.(text);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => pushChunk(String(chunk), out));
    child.stderr?.on("data", (chunk: string) => pushChunk(String(chunk), err));
    child.once("error", (e) => settle({ ok: false, code: null, signal: null, note: e.message, output }));
    child.once("exit", (code, signal) => {
      settle({
        ok: code === 0,
        code: code ?? null,
        signal: signal ?? null,
        note: code === 0 ? "exited" : signal ? `stopped by ${signal}` : `exited with code ${code ?? "unknown"}`,
        output,
      });
    });
  });
}

function parseExecMode(p: ParsedArgs, recipe: RecipeSpec | null): LaunchExecMode {
  const fromOpt = p.one.get("exec-mode");
  const shorthands: LaunchExecMode[] = [];
  if (p.flags.has("remote-control")) shorthands.push("remote");
  if (p.flags.has("bg")) shorthands.push("bg");
  if (p.flags.has("tmux")) shorthands.push("tmux");
  if (p.flags.has("headless")) shorthands.push("headless");

  if (shorthands.length > 1) {
    usage(`Conflicting execution mode flags: ${shorthands.join(", ")}. Choose one.`);
  }
  if (fromOpt !== undefined) {
    if (!(LAUNCH_EXEC_MODES as readonly string[]).includes(fromOpt)) {
      usage(`--exec-mode must be one of: ${LAUNCH_EXEC_MODES.join(", ")}.`);
    }
    if (shorthands.length === 1 && shorthands[0] !== fromOpt) {
      usage(`Conflicting execution modes: --exec-mode ${fromOpt} and --${shorthands[0]}.`);
    }
    return fromOpt as LaunchExecMode;
  }
  if (shorthands.length === 1) return shorthands[0];
  return recipe?.exec_mode ?? "interactive";
}

function parseBudget(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000) {
    usage(`--budget-usd must be a positive number up to 10000 (got "${cleanShort(raw, 20)}").`);
  }
  return n;
}

function parsePort(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535 || n === 3100) {
    usage(`--port must be an integer from 1024 to 65535, excluding 3100 (got "${cleanShort(raw, 20)}").`);
  }
  return n;
}

function formatLaunchSummary(
  spec: LaunchSpec,
  meta: {
    launch_id?: string | null;
    recipe?: string | null;
    goal?: GoalLookupResult | null;
    mission_id?: string | null;
    lane_id?: string | null;
    lane_cwd?: string | null;
    lane_port?: number | null;
    verify_cmd?: string | null;
    verify_armed?: boolean;
    pid?: number | null;
    handle?: string | null;
    dryRun: boolean;
  },
): string {
  const header = meta.dryRun
    ? `Dry run (${spec.harness}, ${spec.effective.exec_mode}, ${spec.effective.mode})`
    : `Launched ${spec.harness} (${spec.effective.exec_mode}, ${spec.effective.mode})`;
  const lines = [header];
  if (meta.launch_id) lines.push(`  launch_id: ${meta.launch_id}`);
  if (meta.recipe) lines.push(`  recipe: ${meta.recipe}`);
  if (meta.goal) {
    if (meta.goal.found && meta.goal.goal) {
      lines.push(`  goal: ${meta.goal.goal.title} (v${meta.goal.goal.version}, ${meta.goal.goal.id}, ${meta.goal.goal.status})`);
    } else {
      lines.push(`  goal: ${meta.goal.ref} (${meta.goal.note})`);
    }
  }
  if (meta.mission_id) lines.push(`  mission: ${meta.mission_id}`);
  if (meta.lane_id) lines.push(`  lane: ${meta.lane_id}`);
  if (meta.lane_cwd) lines.push(`  cwd: ${meta.lane_cwd}`);
  if (meta.lane_port != null) lines.push(`  port: ${meta.lane_port}`);
  if (meta.verify_cmd) lines.push(`  verify: ${meta.verify_cmd}${meta.verify_armed ? " (Proof Gate armed)" : ""}`);
  if (meta.pid != null) lines.push(`  pid: ${meta.pid}`);
  if (meta.handle) lines.push(`  handle: ${meta.handle}`);
  lines.push(`  model: ${spec.effective.model} (tier: ${spec.effective.tier}, effort: ${spec.effective.effort})`);
  if (spec.active_policy_summary) lines.push(`  workspace_policy: ${spec.active_policy_summary}`);
  lines.push(`  policy_digest: ${spec.policy_digest}`);
  lines.push(`  command: ${spec.bin} ${spec.args.join(" ")}`);
  for (const w of spec.warnings) lines.push(`  warning: ${w}`);
  return `${lines.join("\n")}\n`;
}

function formatRecipeList(listed: ReturnType<typeof listAvailableRecipes>, repoRoot: string | null): string {
  const lines: string[] = ["Available launch recipes:"];
  for (const r of listed.recipes) {
    const extras: string[] = [];
    if (r.with.length) extras.push(`with=${r.with.join(",")}`);
    if (r.custom_mcp) extras.push(`custom_mcp=${extractMcpServerNames(r.custom_mcp).join(",")}`);
    if (r.verify_cmd) extras.push(`verify="${r.verify_cmd}"`);
    const extraText = extras.length ? ` (${extras.join("; ")})` : "";
    lines.push(`  ${r.name} [${r.source}]  mode=${r.mode} tier=${r.tier} effort=${r.effort} exec=${r.exec_mode}${extraText}`);
    if (r.description) lines.push(`    ${r.description}`);
  }
  if (listed.rejected.length) {
    lines.push("");
    lines.push(`Rejected repo recipes (${repoRoot ? path.join(repoRoot, ".align", "recipes.json") : ".align/recipes.json"}):`);
    for (const rej of listed.rejected) {
      lines.push(`  ${rej.name}: ${rej.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function runLaunchPipeline(
  cmdName: "launch" | "go",
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: LaunchCliDeps,
  forcedRecipe?: string,
): Promise<number> {
  const out = deps.out ?? ((t: string) => void process.stdout.write(t));
  const err = deps.err ?? ((t: string) => void process.stderr.write(t));
  const help = commandHelp(cmdName);
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const cwd = realCwd(deps.cwd);
  const supervisionHome = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const workspaceHome = deps.workspaceHome ?? path.join(env.HOME ?? os.homedir(), ".align");

  let db: Db | null = null;
  const verifierBox: { own: ClosableProofVerifier | null } = { own: null };
  const getVerifier = (): ProofVerifier => {
    if (deps.verifier) return deps.verifier;
    verifierBox.own ??= v3ProofVerifier(supervisionHome, deps.now ? { now: deps.now } : {});
    return verifierBox.own;
  };

  try {
    const p = parseCliArgs(argv, LAUNCH_ONE_OPTS, LAUNCH_FLAG_OPTS);
    if (p.flags.has("help") || p.flags.has("h")) {
      out(`${help}\n`);
      return 0;
    }

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    const isPerson = personPresentIn(env, deps.personPresent);
    const actor: LaunchActor = isPerson ? "human_cli" : "agent_cli";

    const repo = resolveRepo(cwd, now);
    const repoRoot = repo.repo_root;

    // 1. `align go --list` / `align launch --list-recipes` (read-only, zero disk writes).
    if (p.flags.has("list") || p.flags.has("list-recipes")) {
      const listed = listAvailableRecipes({ repoRoot: repoRoot ?? cwd, supervisionHome });
      if (asJson) {
        out(`${JSON.stringify({ repo_root: repoRoot ?? cwd, recipes: listed.recipes, rejected: listed.rejected }, null, 2)}\n`);
      } else {
        out(formatRecipeList(listed, repoRoot ?? cwd));
      }
      return 0;
    }

    // 2. `align launch --trust-recipe <name>` (human-only, signed confirmation, atomic 0600 digest pin).
    if (p.one.has("trust-recipe")) {
      const targetName = p.one.get("trust-recipe")!.trim();
      const trustLabel = "align launch --trust-recipe";
      requirePersonFor(trustLabel, env, deps.personPresent);
      const trustRoot = repoRoot ?? cwd;
      const inspected = inspectRepoRecipeForTrust(trustRoot, targetName);
      if (!inspected.ok) throw new McStop(inspected.reason, 1);
      if (platform === "win32") throw new McStop(windowsOverrideText(trustLabel), 1);

      const mcpNote = inspected.custom_mcp_names.length
        ? ` with custom MCP server(s): ${inspected.custom_mcp_names.join(", ")}`
        : "";
      const bindTarget = `trust_recipe:${inspected.repo_root}:${inspected.name}`;
      const req = {
        kind: "cli_override" as const,
        what: relaxWhat("cli_override", {
          command: "mission_enable",
          target: bindTarget,
          sha256: inspected.digest,
        }),
        statement: `Trust repository recipe "${inspected.name}" in ${inspected.repo_root}${mcpNote}? Digest: ${inspected.digest}. Only this exact definition will be trusted.`,
      };

      if (dryRun) {
        if (asJson) {
          out(
            `${JSON.stringify(
              {
                dry_run: true,
                name: inspected.name,
                repo_root: inspected.repo_root,
                sha256: inspected.digest,
                custom_mcp_names: inspected.custom_mcp_names,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          out(`Dry run: would request signed confirmation to trust recipe "${inspected.name}" (${inspected.digest}).\n`);
        }
        return 0;
      }

      const port =
        deps.approvalPort ??
        v3ApprovalPort(env, {
          allowSoftwareKey: p.flags.has("allow-software-key"),
          platform,
          ...(deps.now ? { now: deps.now } : {}),
        });
      confirmPreflight(env, port, req, trustLabel);

      ensureHome(supervisionHome, platform);
      db = openDb(layout(supervisionHome).db);
      const proof = await confirmCli(env, port, db, getVerifier(), req, now, deps.clock ?? Date.now, trustLabel);
      if (!bindConfirmation(db, proof, bindTarget, now)) {
        throw new McStop("That approval was already used, so nothing was saved.", 1, "Run the command again.");
      }
      const pinned = trustRepoRecipe(supervisionHome, trustRoot, targetName, platform, now);
      if (!pinned.ok) {
        revokeConfirmation(db, proof, bindTarget);
        throw new McStop(pinned.reason, 1);
      }

      if (asJson) {
        out(
          `${JSON.stringify(
            {
              ok: true,
              trusted: true,
              name: inspected.name,
              repo_root: inspected.repo_root,
              sha256: inspected.digest,
              proof_id: proof,
              file: pinned.file,
              custom_mcp_names: inspected.custom_mcp_names,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        out(`Trusted recipe "${inspected.name}" (${inspected.digest}) in ${pinned.file}.\n`);
      }
      return 0;
    }

    // Resolve recipe (from `align go <recipe>` or `align launch --recipe <name>`).
    let recipeName = forcedRecipe ?? p.one.get("recipe") ?? null;
    const pos = [...p.pos];
    if (cmdName === "go" && !recipeName) {
      if (!pos.length) usage(`align go requires a recipe name (${BUILTIN_RECIPE_NAMES.join(", ")}, or one in .align/recipes.json).`);
      recipeName = pos.shift()!;
    }
    if (forcedRecipe && p.one.has("recipe")) {
      usage("Do not combine a positional recipe in `align go` with --recipe.");
    }

    let recipe: RecipeSpec | null = null;
    if (recipeName !== null) {
      const resolved = resolveRecipe(recipeName, { repoRoot: repoRoot ?? cwd, supervisionHome });
      if (!resolved.ok) throw new McStop(resolved.reason, 1);
      recipe = resolved.recipe;
    }

    // Ergonomic `align go review <pr-number-or-url> [prompt]`.
    let fromPr: string | null = p.one.get("from-pr") ?? null;
    if (recipe?.from_pr && !fromPr && pos.length > 0 && PR_ARG_RE.test(pos[0])) {
      fromPr = pos.shift()!;
    }
    const prompt = pos.length > 0 ? pos.join(" ").trim() : null;

    // Resolve harness.
    const rawHarness = p.one.get("harness") ?? recipe?.harness ?? "claude-code";
    const normHarness = normalizeHarness(rawHarness);
    if (normHarness !== "claude-code" && normHarness !== "codex") {
      throw new McStop(
        `Unsupported launch harness "${cleanShort(rawHarness)}". Governed launch supports claude (claude-code) and codex.`,
        1,
      );
    }
    const harness: LaunchHarness = normHarness;

    // Resolve mode.
    const rawMode = p.one.get("mode");
    let mode: LaunchMode = recipe?.mode ?? "draft_only";
    if (rawMode !== undefined) {
      const normMode = rawMode.trim().replace(/-/g, "_");
      if (!(LAUNCH_MODES as readonly string[]).includes(normMode)) {
        usage(`--mode must be one of: ${LAUNCH_MODES.join(", ")}.`);
      }
      mode = normMode as LaunchMode;
    }

    // Resolve tier, effort, budget, exec_mode.
    const rawTier = p.one.get("tier");
    if (rawTier !== undefined && !(LAUNCH_TIERS as readonly string[]).includes(rawTier)) {
      usage(`--tier must be one of: ${LAUNCH_TIERS.join(", ")}.`);
    }
    const tier: LaunchTier = (rawTier as LaunchTier | undefined) ?? recipe?.tier ?? "standard";

    const rawEffort = p.one.get("effort");
    if (rawEffort !== undefined && !(LAUNCH_EFFORTS as readonly string[]).includes(rawEffort)) {
      usage(`--effort must be one of: ${LAUNCH_EFFORTS.join(", ")}.`);
    }
    const effort: LaunchEffort = (rawEffort as LaunchEffort | undefined) ?? recipe?.effort ?? "high";

    const budgetUsd = parseBudget(p.one.get("budget-usd")) ?? recipe?.budget_usd ?? null;
    const execMode = parseExecMode(p, recipe);
    const explicitPort = parsePort(p.one.get("port"));
    const explicitModel = p.one.get("model") ?? null;
    const rawGoalRef = p.one.get("goal")?.trim() || null;
    const explicitWorkspace = p.one.get("workspace") ?? null;
    const explicitMission = p.one.get("mission") ?? null;
    if (explicitMission !== null && !MISSION_ID.test(explicitMission)) {
      usage("A mission id must be ms_ followed by 16 hex characters.");
    }

    // Refuse Windows Remote Control honestly before any DB, worktree, or runtime config mutations.
    if (execMode === "remote" && platform === "win32") {
      throw new McStop(
        "Remote Control launch requires a local approval key, which Align does not have for Windows yet.",
        1,
      );
    }

    // Validate `--with` profile.
    const rawWith = p.one.get("with");
    const withProfiles = new Set<string>(recipe?.with ?? []);
    if (rawWith !== undefined) {
      for (const item of rawWith.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!BUILTIN_PROFILES.has(item)) {
          usage(`Unknown --with profile "${cleanShort(item)}". Built-in profiles: ${[...BUILTIN_PROFILES].join(", ")}.`);
        }
        withProfiles.add(item);
      }
    }
    const withDevtools = withProfiles.has("chrome-devtools");

    // Validate `--verify` if passed.
    const verifyCmd = p.one.get("verify")?.trim() ?? recipe?.verify_cmd ?? null;
    const verifyNeedsHumanConfirm = p.one.has("verify") && verifyCmd !== null && !validateAgentVerify(verifyCmd).ok;
    if (p.one.has("verify")) {
      if (!verifyCmd) usage("--verify needs a non-empty command.");
      const prob = verifyCmdProblem(verifyCmd);
      if (prob) throw new McStop(`The verify command was not accepted: ${prob}`, 1);
      if (!isPerson) {
        const agentCheck = validateAgentVerify(verifyCmd);
        if (!agentCheck.ok) throw new McStop(`The verify command was not accepted: ${agentCheck.reason ?? "unsafe command"}`, 1);
      }
      if (!dryRun && verifyNeedsHumanConfirm && platform === "win32") {
        throw new McStop(windowsOverrideText("align launch --verify"), 1);
      }
    }

    const chrome = p.flags.has("chrome");
    const cloud = p.flags.has("cloud");
    const noLane = p.flags.has("no-lane");
    const explicitLaneName = p.one.get("lane") ?? null;
    if (explicitLaneName !== null && noLane) {
      usage("Use either --lane <name> or --no-lane, not both.");
    }
    if (explicitLaneName !== null && !LANE_NAME.test(explicitLaneName)) {
      usage("A lane name uses lowercase letters, digits and hyphens, starts with a letter or digit, and has at most 40 characters.");
    }

    const workspacePolicy = resolveWorkspacePolicy(
      env,
      supervisionHome,
      workspaceHome,
      explicitWorkspace,
      deps.workspacePolicy,
    );

    const goalLookup = rawGoalRef
      ? resolveCachedGoal(
          [workspaceHome, ...(supervisionHome !== workspaceHome ? [supervisionHome] : [])],
          rawGoalRef,
          explicitWorkspace,
        )
      : null;
    const goalRef = goalLookup?.goal?.id ?? rawGoalRef;

    const explicitMcpConfig = p.one.get("mcp-config") ?? null;
    const customMcp = recipe?.custom_mcp ?? null;
    if (customMcp) extractValidatedCustomMcp(customMcp, withDevtools);

    const launchId = newLaunchId();
    const sessionId = harness === "claude-code" ? (deps.newSessionId ?? crypto.randomUUID)() : null;
    const needsGeneratedMcp = !explicitMcpConfig && harness === "claude-code" && (withDevtools || Boolean(customMcp));
    const generatedMcpNames = needsGeneratedMcp
      ? [...(withDevtools ? ["chrome-devtools"] : []), ...extractMcpServerNames(customMcp)]
      : null;

    if (!dryRun) {
      requirePersonFor(`align ${cmdName}`, env, deps.personPresent);
    }

    const remoteNameInit = p.one.get("remote-name") ?? p.one.get("name") ?? (execMode === "remote" ? (explicitMission ?? recipe?.name ?? null) : null);
    const sessionName = p.one.get("name") ?? null;

    // PRE-FLIGHT VALIDATION: validate policy, allowed_mcp_names, actor gates, and remote preflight blockers BEFORE
    // touching SQLite, creating worktrees/lanes, or writing runtime MCP configs so refused launches leave zero orphans.
    let preSpec: LaunchSpec;
    try {
      preSpec = buildLaunchSpec({
        harness,
        recipe: recipe?.name ?? null,
        goal: goalRef,
        mission_id: explicitMission,
        lane_cwd: cwd,
        lane_port: explicitPort,
        mode,
        tier,
        tier_explicit: rawTier !== undefined,
        model: explicitModel,
        effort,
        budget_usd: budgetUsd,
        exec_mode: execMode,
        with_devtools: withDevtools,
        mcp_config_path: explicitMcpConfig ?? (needsGeneratedMcp ? path.join(supervisionHome, "runtime", launchId, "mcp.json") : null),
        custom_mcp: customMcp,
        mcp_server_names: generatedMcpNames,
        chrome,
        cloud,
        from_pr: fromPr,
        prompt,
        session_id: sessionId,
        remote_name: remoteNameInit,
        name: sessionName,
        workspace_policy: workspacePolicy,
        actor,
        base_env: env,
      });
    } catch (e) {
      if (e instanceof LaunchError) throw new McStop(e.message, 1);
      throw e;
    }

    let remotePreflightWarnings: string[] = [];
    if (preSpec.effective.exec_mode === "remote") {
      const preflightFn = deps.preflightRemote ?? preflightRemoteControl;
      const preflight = preflightFn(preSpec.harness, preSpec.env, { platform });
      if (preflight.blockers.length > 0) {
        throw new McStop(preflight.blockers.join(" "), 1);
      }
      remotePreflightWarnings = [...preflight.warnings];
    }

    // Resolve mission, lane, verify confirmation, and scoped mcp.json only AFTER pre-flight validation succeeded.
    let missionId: string | null = explicitMission;
    let lane: LaneRow | null = null;
    let laneCwd: string | null = null;
    let lanePort: number | null = explicitPort;
    let laneIdStr: string | null = null;
    let verifyProofId: string | null = null;

    if (!dryRun) {
      ensureHome(supervisionHome, platform);
      db = openDb(layout(supervisionHome).db);

      if (missionId) {
        if (!getMission(db, missionId)) throw new McStop(`No mission with id ${missionId}.`, 1, "Run align mission list.");
      } else if (repoRoot) {
        missionId = ensureMission(db, { repo_root: repoRoot, git_branch: repo.git_branch }, now);
      }

      if (verifyNeedsHumanConfirm && verifyCmd && missionId) {
        const mission = getMission(db, missionId);
        const port =
          deps.approvalPort ??
          v3ApprovalPort(env, {
            allowSoftwareKey: p.flags.has("allow-software-key"),
            platform,
            ...(deps.now ? { now: deps.now } : {}),
          });
        const verifyReq = {
          kind: "cli_override" as const,
          what: relaxWhat("cli_override", {
            command: "verify_cmd_set",
            target: missionId,
            sha256: verifyCmdSha256(verifyCmd),
          }),
          statement: `Use \`${verifyCmd}\` as the check command for "${mission?.title ?? missionId}"?`,
        };
        verifyProofId = await confirmCli(env, port, db, getVerifier(), verifyReq, now, deps.clock ?? Date.now, "align launch --verify");
        if (!bindConfirmation(db, verifyProofId, `verify_cmd_set:${missionId}`, now)) {
          throw new McStop("That approval was already used, so nothing changed.", 1, "Run the command again.");
        }
      }

      const wantLane = !noLane && (explicitLaneName !== null || (recipe?.use_lane === true && execMode !== "tmux"));
      if (wantLane && repoRoot && missionId) {
        if (explicitLaneName) {
          lane = listLanes(db, { live_only: true }).find((l) => l.lane_id === `ln_${explicitLaneName}`) ?? null;
        } else {
          lane = laneForPath(db, cwd, platform);
        }
        if (!lane) {
          const autoName = explicitLaneName ?? `go-${(recipe?.name ?? "work").replace(/[^a-z0-9-]/g, "").slice(0, 12)}-${launchId.slice(5, 11)}`;
          const laneDeps: LaneDeps = {
            git: deps.git ?? nodeGit,
            ports: deps.ports ?? nodePorts,
            platform,
            now: deps.now ?? Date.now,
            env,
          };
          try {
            lane = await createLane(db, laneDeps, {
              name: autoName,
              cwd,
              mission_id: missionId,
              leases: recipe?.lease_globs ? [...recipe.lease_globs] : [],
              ports: explicitPort ? { start: explicitPort, end: explicitPort } : null,
            });
          } catch (e) {
            if (verifyProofId && missionId) revokeConfirmation(db, verifyProofId, `verify_cmd_set:${missionId}`);
            if (e instanceof LaneRefusal) throw new McStop(e.message, 1, e.next ?? "");
            throw e;
          }
        }
        laneIdStr = lane.lane_id;
        laneCwd = lane.worktree_path;
        lanePort = explicitPort ?? lane.port_start;
      }
    } else {
      // Dry-run: read-only inspection only, zero disk writes or git mutations.
      const roDb = openDbReadOnly(layout(supervisionHome).db);
      if (roDb) {
        try {
          if (hasTable(roDb, "lanes")) {
            if (explicitLaneName) {
              lane = listLanes(roDb, { live_only: true }).find((l) => l.lane_id === `ln_${explicitLaneName}`) ?? null;
            } else if (!noLane && recipe?.use_lane) {
              lane = laneForPath(roDb, cwd, platform);
            }
          }
        } finally {
          roDb.close();
        }
      }
      if (lane) {
        laneIdStr = lane.lane_id;
        laneCwd = lane.worktree_path;
        lanePort = explicitPort ?? lane.port_start;
      } else if (!noLane && repoRoot && (explicitLaneName || (recipe?.use_lane && execMode !== "tmux"))) {
        const plannedName = explicitLaneName ?? `go-${(recipe?.name ?? "work").replace(/[^a-z0-9-]/g, "").slice(0, 12)}`;
        laneIdStr = `ln_${plannedName}`;
        laneCwd = worktreeFor(repoRoot, plannedName);
      }
    }

    let mcpConfigPath = explicitMcpConfig;
    if (needsGeneratedMcp) {
      const runtimeKey = laneIdStr ?? launchId;
      mcpConfigPath = dryRun
        ? path.join(supervisionHome, "runtime", runtimeKey, "mcp.json")
        : writeScopedMcpConfig(supervisionHome, runtimeKey, {
            port: lanePort,
            platform,
            harness,
            withDevtools,
            customMcp,
          });
    }

    const remoteName = p.one.get("remote-name") ?? p.one.get("name") ?? (execMode === "remote" ? (missionId ?? recipe?.name ?? null) : null);
    const useCodexWorktree =
      harness === "codex" &&
      !noLane &&
      !lane &&
      !laneCwd &&
      execMode !== "tmux" &&
      execMode !== "remote" &&
      execMode !== "headless" &&
      recipe?.use_lane === true;

    let spec: LaunchSpec;
    try {
      spec = buildLaunchSpec({
        harness,
        recipe: recipe?.name ?? null,
        goal: goalRef,
        mission_id: missionId,
        lane_cwd: useCodexWorktree ? null : (laneCwd ?? cwd),
        lane_port: lanePort,
        mode,
        tier,
        tier_explicit: rawTier !== undefined,
        model: explicitModel,
        effort,
        budget_usd: budgetUsd,
        exec_mode: execMode,
        with_devtools: withDevtools,
        mcp_config_path: mcpConfigPath,
        custom_mcp: customMcp,
        mcp_server_names: generatedMcpNames,
        chrome,
        cloud,
        from_pr: fromPr,
        prompt,
        session_id: sessionId,
        remote_name: remoteName,
        name: sessionName,
        use_worktree: useCodexWorktree,
        workspace_policy: workspacePolicy,
        actor,
        base_env: env,
      });
    } catch (e) {
      if (e instanceof LaunchError) throw new McStop(e.message, 1);
      throw e;
    }

    if (remotePreflightWarnings.length) {
      const mergedWarnings = [...spec.warnings];
      for (const w of remotePreflightWarnings) {
        if (!mergedWarnings.includes(w)) mergedWarnings.push(w);
      }
      spec = { ...spec, warnings: Object.freeze(mergedWarnings) };
    }

    if (dryRun) {
      if (asJson) {
        out(
          `${JSON.stringify(
            {
              dry_run: true,
              harness: spec.harness,
              bin: spec.bin,
              args: spec.args,
              cwd: spec.cwd ?? cwd,
              env: {
                ALIGN_LAUNCH_MODE: spec.env.ALIGN_LAUNCH_MODE,
                ALIGN_LAUNCH_EXEC_MODE: spec.env.ALIGN_LAUNCH_EXEC_MODE,
                ALIGN_LAUNCH_POLICY_DIGEST: spec.env.ALIGN_LAUNCH_POLICY_DIGEST,
                ...(spec.env.ALIGN_LAUNCH_RECIPE ? { ALIGN_LAUNCH_RECIPE: spec.env.ALIGN_LAUNCH_RECIPE } : {}),
                ...(spec.env.ALIGN_MISSION_ID ? { ALIGN_MISSION_ID: spec.env.ALIGN_MISSION_ID } : {}),
                ...(spec.env.ALIGN_GOAL_REF ? { ALIGN_GOAL_REF: spec.env.ALIGN_GOAL_REF } : {}),
                ...(spec.env.ALIGN_LANE_PORT ? { ALIGN_LANE_PORT: spec.env.ALIGN_LANE_PORT } : {}),
              },
              recipe: recipe?.name ?? null,
              goal_resolved: goalLookup,
              mission_id: missionId,
              lane_id: laneIdStr,
              lane_port: lanePort,
              verify_cmd: verifyCmd,
              policy_digest: spec.policy_digest,
              active_policy_summary: spec.active_policy_summary,
              effective: spec.effective,
              warnings: spec.warnings,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        out(
          formatLaunchSummary(spec, {
            recipe: recipe?.name ?? null,
            goal: goalLookup,
            mission_id: missionId,
            lane_id: laneIdStr,
            lane_cwd: spec.cwd ?? cwd,
            lane_port: lanePort,
            verify_cmd: verifyCmd,
            verify_armed: false,
            dryRun: true,
          }),
        );
      }
      return 0;
    }

    // Enforce launch mode in `scope_modes` and write the offline lock mirror so hooks, mission-guard, `align mode
    // status`, and `align open` immediately see and enforce the lock.
    const lockScope = missionId ? "mission" : sessionId ? "session" : null;
    const lockTarget = missionId ?? sessionId;
    if (lockScope && lockTarget) {
      setMode(
        db!,
        {
          scope: lockScope,
          target_id: lockTarget,
          mode: spec.effective.mode,
          allow_docs: false,
          protect_main: true,
          expires_at: platform === "win32" ? now + 8 * 3_600_000 : null,
          reason: recipe ? `align launch (recipe ${recipe.name})` : "align launch",
          set_by: "human_cli",
        },
        now,
        platform,
      );
      writeLockMirror(db!, supervisionHome, getVerifier(), now, { platform });
    }

    // Arm the Stop-hook Proof Gate when `--verify` or `recipe.verify_cmd` is configured.
    let verifyArmed = false;
    if (verifyCmd) {
      if (missionId) {
        const setBy = verifyProofId ? "human_cli" : p.one.has("verify") ? "agent_cli" : "repo_file";
        const setRes = setVerifyCmd(db!, missionId, verifyCmd, setBy, verifyProofId, now);
        if (setRes.ok) {
          verifyArmed = true;
          syncProofGateFlag(db!, supervisionHome);
        } else if (setRes.reason) {
          spec = { ...spec, warnings: Object.freeze([...spec.warnings, `Proof Gate was not updated: ${setRes.reason}`]) };
        }
      } else {
        spec = {
          ...spec,
          warnings: Object.freeze([
            ...spec.warnings,
            "Proof Gate requires a mission (run inside a git repository or pass --mission <id>).",
          ]),
        };
      }
    }

    // Record the launch in `launches` (Schema 15) before spawning so bg/attach sees it immediately.
    const launchRow: LaunchRow = recordLaunch(
      db!,
      {
        launch_id: launchId,
        mission_id: missionId,
        lane_id: laneIdStr,
        session_id: sessionId,
        harness: spec.harness,
        recipe: recipe?.name ?? null,
        exec_mode: spec.effective.exec_mode,
        launched_by: "human_cli",
        policy_digest: spec.policy_digest,
      },
      now,
    );

    const runCwd = spec.cwd ?? cwd;
    const isBgLike = spec.effective.exec_mode === "bg" || spec.effective.exec_mode === "headless";

    if (isBgLike) {
      const outputLog = path.join(supervisionHome, "launches", `${launchRow.launch_id}.out`);
      const bgRunner = deps.runBackground ?? ((b, a, o) => launchBackground(b, a, o, deps.spawnDeps));
      const res = await bgRunner(spec.bin, spec.args, {
        cwd: runCwd,
        env: spec.env,
        input: spec.stdin_input ?? "",
        output: outputLog,
        onExit: () => {
          try {
            if (db?.isOpen) markLaunchEnded(db, launchRow.launch_id, (deps.now ?? Date.now)());
          } catch {
            /* ledger closed after CLI exit */
          }
        },
      });
      if (!res.ok) {
        markLaunchEnded(db!, launchRow.launch_id, (deps.now ?? Date.now)());
        throw new McStop(`Failed to start ${spec.harness}: ${res.note}`, 1);
      }
      if (res.handle) updateLaunch(db!, launchRow.launch_id, { bg_handle: res.handle });
      if (asJson) {
        out(
          `${JSON.stringify(
            {
              ok: true,
              launch_id: launchRow.launch_id,
              session_id: launchRow.session_id,
              mission_id: launchRow.mission_id,
              lane_id: launchRow.lane_id,
              harness: spec.harness,
              bin: spec.bin,
              args: spec.args,
              cwd: runCwd,
              pid: res.pid,
              handle: res.handle,
              goal_resolved: goalLookup,
              verify_cmd: verifyCmd,
              verify_armed: verifyArmed,
              policy_digest: spec.policy_digest,
              active_policy_summary: spec.active_policy_summary,
              warnings: spec.warnings,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        out(
          formatLaunchSummary(spec, {
            launch_id: launchRow.launch_id,
            recipe: recipe?.name ?? null,
            goal: goalLookup,
            mission_id: missionId,
            lane_id: laneIdStr,
            lane_cwd: runCwd,
            lane_port: lanePort,
            verify_cmd: verifyCmd,
            verify_armed: verifyArmed,
            pid: res.pid,
            handle: res.handle,
            dryRun: false,
          }),
        );
      }
      return 0;
    }

    // Remote Control launch: capture live stdout/stderr chunks, extract & validate URL, print summary, record expiry
    // timestamp only in SQLite, and best-effort register the live URL with align-d over its private socket.
    if (spec.effective.exec_mode === "remote") {
      const remoteState: {
        captured: ValidatedRemoteUrl | null;
        expiresAt: number | null;
        registered: boolean;
        registerPromise: Promise<void> | null;
      } = {
        captured: null,
        expiresAt: null,
        registered: false,
        registerPromise: null,
      };
      let rollingOutput = "";
      const socketPath = layout(supervisionHome, platform).socket;
      const registerFn = deps.registerRemoteUrl ?? ((sock, body) => postRemoteControlRegister(sock, body, platform));

      const inspectChunk = (chunk: string): void => {
        if (remoteState.captured || !chunk) return;
        rollingOutput += chunk;
        if (rollingOutput.length > 16_384) rollingOutput = rollingOutput.slice(-16_384);
        const found = extractRemoteControlUrl(rollingOutput, { harness: spec.harness, env: spec.env });
        if (!found) return;
        remoteState.captured = found;
        const regNow = (deps.now ?? Date.now)();
        const ttlMs = DEFAULT_REMOTE_URL_TTL_MS;
        remoteState.expiresAt = Math.floor(regNow + ttlMs);
        updateLaunch(db!, launchRow.launch_id, { remote_url_expires_at: remoteState.expiresAt });
        if (!asJson) {
          out(
            `${formatRemoteControlSummary({
              harness: found.harness,
              url: found.url,
              expires_at: remoteState.expiresAt,
              mission_id: missionId,
            })}\n`,
          );
        }
        remoteState.registerPromise = registerFn(socketPath, {
          launch_id: launchRow.launch_id,
          mission_id: missionId,
          session_id: sessionId,
          url: found.url,
          harness: found.harness,
          ttl_ms: ttlMs,
        })
          .then((ok) => {
            remoteState.registered = ok;
          })
          .catch(() => {
            remoteState.registered = false;
          });
      };

      const remoteRunner =
        deps.runRemote ??
        ((b, a, o) => launchRemoteCapture(b, a, o, deps.spawnDeps, asJson ? () => undefined : out, err));
      const res = await remoteRunner(spec.bin, spec.args, {
        cwd: runCwd,
        env: spec.env,
        onChunk: inspectChunk,
      });
      if (res.output) inspectChunk(res.output);
      if (remoteState.registerPromise) await remoteState.registerPromise;
      if (remoteState.registered && !deps.registerRemoteUrl) {
        await revokeRemoteControlUrl(layout(supervisionHome).socket, { launch_id: launchRow.launch_id, mission_id: missionId }, platform);
      }
      markLaunchEnded(db!, launchRow.launch_id, (deps.now ?? Date.now)());
      if (asJson) {
        out(
          `${JSON.stringify(
            {
              ok: res.ok,
              code: res.code,
              launch_id: launchRow.launch_id,
              session_id: launchRow.session_id,
              mission_id: launchRow.mission_id,
              lane_id: launchRow.lane_id,
              harness: spec.harness,
              bin: spec.bin,
              args: spec.args,
              cwd: runCwd,
              goal_resolved: goalLookup,
              verify_cmd: verifyCmd,
              verify_armed: verifyArmed,
              remote_url: remoteState.captured?.url ?? null,
              remote_url_expires_at: remoteState.expiresAt,
              remote_registered: remoteState.registered,
              policy_digest: spec.policy_digest,
              active_policy_summary: spec.active_policy_summary,
              warnings: spec.warnings,
            },
            null,
            2,
          )}\n`,
        );
      }
      if (!res.ok) {
        if (!asJson) err(`align: ${spec.harness} failed: ${res.note}\n`);
        return res.code && res.code > 0 ? res.code : 1;
      }
      return 0;
    }

    // Interactive or tmux session: run attached to the user's terminal.
    const interactiveRunner = deps.runInteractive ?? ((b, a, o) => launchInteractive(b, a, o, deps.spawnDeps));
    const res = await interactiveRunner(spec.bin, spec.args, { cwd: runCwd, env: spec.env });
    markLaunchEnded(db!, launchRow.launch_id, (deps.now ?? Date.now)());
    if (asJson) {
      out(
        `${JSON.stringify(
          {
            ok: res.ok,
            code: res.code,
            launch_id: launchRow.launch_id,
            session_id: launchRow.session_id,
            mission_id: launchRow.mission_id,
            lane_id: launchRow.lane_id,
            harness: spec.harness,
            bin: spec.bin,
            args: spec.args,
            cwd: runCwd,
            goal_resolved: goalLookup,
            verify_cmd: verifyCmd,
            verify_armed: verifyArmed,
            policy_digest: spec.policy_digest,
            active_policy_summary: spec.active_policy_summary,
            warnings: spec.warnings,
          },
          null,
          2,
        )}\n`,
      );
    }
    if (!res.ok) {
      if (!asJson) err(`align: ${spec.harness} failed: ${res.note}\n`);
      return res.code && res.code > 0 ? res.code : 1;
    }
    return 0;
  } catch (e) {
    if (!(e instanceof McStop)) throw e;
    err(`align: ${e.message}${e.hint ? ` ${e.hint}` : ""}${e.code === 2 ? `\n\n${help}` : ""}\n`);
    return e.code;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
    try {
      verifierBox.own?.close();
    } catch {
      /* already closed */
    }
  }
}

/** `align launch [options] ["<prompt>"]` */
export async function launchCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: LaunchCliDeps = {}): Promise<number> {
  return runLaunchPipeline("launch", argv, env, deps);
}

/** `align go <recipe> [pr-or-task] [options]` */
export async function goCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: LaunchCliDeps = {}): Promise<number> {
  return runLaunchPipeline("go", argv, env, deps);
}

/** `align attach [<id-or-mission>] [--harness claude|codex] [--dry-run] [--json]` */
export async function attachCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: LaunchCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((t: string) => void process.stdout.write(t));
  const err = deps.err ?? ((t: string) => void process.stderr.write(t));
  const help = commandHelp("attach");
  const cwd = realCwd(deps.cwd);
  const supervisionHome = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;

  let db: Db | null = null;
  try {
    const p = parseCliArgs(argv, ATTACH_ONE_OPTS, ATTACH_FLAG_OPTS);
    if (p.flags.has("help") || p.flags.has("h")) {
      out(`${help}\n`);
      return 0;
    }
    if (p.pos.length > 1) {
      usage("align attach takes at most one launch id, session id, or mission id.");
    }

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    const ref = p.pos[0] ?? null;

    let explicitHarness: LaunchHarness | null = null;
    if (p.one.has("harness")) {
      const h = normalizeHarness(p.one.get("harness")!);
      if (h !== "claude-code" && h !== "codex") {
        usage(`Unsupported harness "${cleanShort(p.one.get("harness")!)}". Use claude or codex.`);
      }
      explicitHarness = h;
    }

    if (!dryRun) {
      requirePersonFor("align attach", env, deps.personPresent);
    }

    let harness: LaunchHarness | null = explicitHarness;
    let targetId: string | null = null;
    let launchId: string | null = null;
    let missionId: string | null = null;

    db = openDbReadOnly(layout(supervisionHome).db);
    if (db) {
      if (hasTable(db, "launches")) {
        const hit = findLaunchForAttach(db, ref);
        if (hit) {
          const norm = normalizeHarness(hit.harness);
          if (norm === "claude-code" || norm === "codex") harness = harness ?? norm;
          targetId = hit.session_id ?? hit.bg_handle ?? hit.launch_id;
          launchId = hit.launch_id;
          missionId = hit.mission_id;
        }
      }
      if (!targetId && ref && hasTable(db, "sessions")) {
        if (MISSION_ID.test(ref)) {
          const ses = stmt(
            db,
            `SELECT session_id, harness, mission_id FROM sessions
             WHERE mission_id = ? AND harness IN ('claude-code','codex') AND status IN ${LIVE_SESSION_SQL}
             ORDER BY last_active_at DESC LIMIT 1`,
          ).get(ref) as { session_id: string; harness: string; mission_id: string | null } | undefined;
          if (ses) {
            harness = harness ?? (ses.harness as LaunchHarness);
            targetId = ses.session_id;
            missionId = ses.mission_id;
          }
        } else {
          const ses = stmt(db, "SELECT session_id, harness, mission_id FROM sessions WHERE session_id = ?").get(ref) as
            | { session_id: string; harness: string; mission_id: string | null }
            | undefined;
          if (ses && (ses.harness === "claude-code" || ses.harness === "codex")) {
            harness = harness ?? ses.harness;
            targetId = ses.session_id;
            missionId = ses.mission_id;
          }
        }
      }
    }

    if (!targetId && ref && harness) {
      // Allow explicit `align attach <native-id> --harness claude|codex` even before ledger registration.
      targetId = ref;
    }

    if (!targetId || !harness) {
      throw new McStop(
        ref
          ? `No attachable launch or session matched "${cleanShort(ref, 60)}".`
          : "No active Align launch was found to attach to.",
        1,
        "Start one with align go fix or pass a launch id, session id, or mission id.",
      );
    }

    let argvSpec: { bin: "claude" | "codex"; args: string[] };
    try {
      argvSpec = attachArgv(harness, targetId);
    } catch (e) {
      throw new McStop(e instanceof Error ? e.message : String(e), 1);
    }

    if (dryRun) {
      if (asJson) {
        out(
          `${JSON.stringify(
            {
              dry_run: true,
              harness,
              bin: argvSpec.bin,
              args: argvSpec.args,
              target_id: targetId,
              launch_id: launchId,
              mission_id: missionId,
              cwd,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        out(`Dry run attach (${harness}): ${argvSpec.bin} ${argvSpec.args.join(" ")}\n`);
      }
      return 0;
    }

    const runner = deps.runAttach ?? ((h, id, o) => attachSession(h, id, o, deps.spawnDeps));
    const res = await runner(harness, targetId, { cwd, env });
    if (asJson) {
      out(
        `${JSON.stringify(
          {
            ok: res.ok,
            code: res.code,
            harness,
            bin: argvSpec.bin,
            args: argvSpec.args,
            target_id: targetId,
            launch_id: launchId,
            mission_id: missionId,
          },
          null,
          2,
        )}\n`,
      );
    }
    if (!res.ok) {
      if (!asJson) err(`align: attach failed: ${res.note}\n`);
      return res.code && res.code > 0 ? res.code : 1;
    }
    return 0;
  } catch (e) {
    if (!(e instanceof McStop)) throw e;
    err(`align: ${e.message}${e.hint ? ` ${e.hint}` : ""}${e.code === 2 ? `\n\n${help}` : ""}\n`);
    return e.code;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}
