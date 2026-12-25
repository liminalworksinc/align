// Governed launch CLI commands: `align launch`, `align go <recipe>`, and `align attach [<id-or-mission>]`.
//
// All three commands are human-oriented starting gates that translate Align concepts (goal, mission, lane, mode,
// tier, effort, budget, recipe, workspace launch policy) into exact native harness argv without shell execution
// (`shell: false`). Supports `--dry-run` and `--json` for deterministic inspection and testing.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { hasTable, openDb, openDbReadOnly, stmt, type Db } from "./db/open.ts";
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
import { ensureMission, getMission, LIVE_STATUSES, MISSION_ID, normalizeHarness } from "./engine/missions.ts";
import {
  BUILTIN_PROFILES,
  BUILTIN_RECIPE_NAMES,
  LAUNCH_EFFORTS,
  LAUNCH_EXEC_MODES,
  LAUNCH_MODES,
  LAUNCH_TIERS,
  readWorkspaceLaunchPolicySnapshot,
  resolveRecipe,
  type LaunchEffort,
  type LaunchExecMode,
  type LaunchHarness,
  type LaunchMode,
  type LaunchTier,
  type RecipeSpec,
  type WorkspaceLaunchPolicy,
} from "./engine/recipes.ts";
import { validateAgentVerify, verifyCmdProblem } from "./engine/verify-gate.ts";
import { McStop, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { ensureHome, layout, lockFile } from "./paths.ts";
import {
  attachArgv,
  attachSession,
  launchBackground,
  launchInteractive,
  type BackgroundLaunchOptions,
  type BackgroundLaunchResult,
  type InteractiveLaunchOptions,
  type InteractiveLaunchResult,
  type LaunchSpawnDeps,
} from "./platform/spawn.ts";
import { resolveRepo } from "./workstream.ts";

export interface LaunchCliDeps {
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
  readonly cwd?: string;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly personPresent?: boolean;
  readonly workspaceHome?: string;
  readonly workspacePolicy?: WorkspaceLaunchPolicy | null;
  readonly git?: GitRunner;
  readonly ports?: PortProbe;
  readonly spawnDeps?: LaunchSpawnDeps;
  readonly newSessionId?: () => string;
  readonly runInteractive?: (bin: "claude" | "codex", args: readonly string[], o: InteractiveLaunchOptions) => Promise<InteractiveLaunchResult>;
  readonly runBackground?: (bin: "claude" | "codex", args: readonly string[], o: BackgroundLaunchOptions) => Promise<BackgroundLaunchResult>;
  readonly runAttach?: (harness: "claude-code" | "codex", targetId: string, o: InteractiveLaunchOptions) => Promise<InteractiveLaunchResult>;
}

const LAUNCH_ONE_OPTS = new Set([
  "harness",
  "recipe",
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

/** Write a private 0600 scoped MCP config JSON for `chrome-devtools` pinned to an isolated profile directory. */
function writeDevtoolsMcpConfig(supervisionHome: string, runtimeKey: string, port: number | null, platform: NodeJS.Platform): string {
  const runtimeDir = path.join(supervisionHome, "runtime", runtimeKey);
  const profileDir = path.join(runtimeDir, "chrome-profile");
  ensureHome(runtimeDir, platform);
  ensureHome(profileDir, platform);
  const cfgPath = path.join(runtimeDir, "mcp.json");
  const args = ["-y", "chrome-devtools-mcp@latest", `--user-data-dir=${profileDir}`];
  if (port !== null) args.push(`--browser-url=http://127.0.0.1:${port}`);
  const payload = {
    mcpServers: {
      "chrome-devtools": {
        command: "npx",
        args,
      },
    },
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  lockFile(cfgPath, platform);
  return cfgPath;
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
    mission_id?: string | null;
    lane_id?: string | null;
    lane_cwd?: string | null;
    lane_port?: number | null;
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
  if (meta.mission_id) lines.push(`  mission: ${meta.mission_id}`);
  if (meta.lane_id) lines.push(`  lane: ${meta.lane_id}`);
  if (meta.lane_cwd) lines.push(`  cwd: ${meta.lane_cwd}`);
  if (meta.lane_port != null) lines.push(`  port: ${meta.lane_port}`);
  if (meta.pid != null) lines.push(`  pid: ${meta.pid}`);
  if (meta.handle) lines.push(`  handle: ${meta.handle}`);
  lines.push(`  model: ${spec.effective.model} (tier: ${spec.effective.tier}, effort: ${spec.effective.effort})`);
  lines.push(`  policy_digest: ${spec.policy_digest}`);
  lines.push(`  command: ${spec.bin} ${spec.args.join(" ")}`);
  for (const w of spec.warnings) lines.push(`  warning: ${w}`);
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
      const resolved = resolveRecipe(recipeName, { repoRoot, supervisionHome });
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
    const goalRef = p.one.get("goal") ?? null;
    const explicitMission = p.one.get("mission") ?? null;
    if (explicitMission !== null && !MISSION_ID.test(explicitMission)) {
      usage("A mission id must be ms_ followed by 16 hex characters.");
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
    if (p.one.has("verify")) {
      if (!verifyCmd) usage("--verify needs a non-empty command.");
      const prob = verifyCmdProblem(verifyCmd);
      if (prob) throw new McStop(`The verify command was not accepted: ${prob}`, 1);
      if (!isPerson) {
        const agentCheck = validateAgentVerify(verifyCmd);
        if (!agentCheck.ok) throw new McStop(`The verify command was not accepted: ${agentCheck.reason ?? "unsafe command"}`, 1);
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
      p.one.get("workspace") ?? null,
      deps.workspacePolicy,
    );

    // Resolve mission, lane, session_id, and mcp_config_path.
    const launchId = newLaunchId();
    const sessionId = harness === "claude-code" ? (deps.newSessionId ?? crypto.randomUUID)() : null;
    let missionId: string | null = explicitMission;
    let lane: LaneRow | null = null;
    let laneCwd: string | null = null;
    let lanePort: number | null = explicitPort;
    let laneIdStr: string | null = null;

    if (!dryRun) {
      requirePersonFor(`align ${cmdName}`, env, deps.personPresent);
      ensureHome(supervisionHome, platform);
      db = openDb(layout(supervisionHome).db);

      if (missionId) {
        if (!getMission(db, missionId)) throw new McStop(`No mission with id ${missionId}.`, 1, "Run align mission list.");
      } else if (repoRoot) {
        missionId = ensureMission(db, { repo_root: repoRoot, git_branch: repo.git_branch }, now);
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

    let mcpConfigPath = p.one.get("mcp-config") ?? null;
    if (withDevtools && !mcpConfigPath && harness === "claude-code") {
      const runtimeKey = laneIdStr ?? launchId;
      mcpConfigPath = dryRun
        ? path.join(supervisionHome, "runtime", runtimeKey, "mcp.json")
        : writeDevtoolsMcpConfig(supervisionHome, runtimeKey, lanePort, platform);
    }

    const remoteName = p.one.get("remote-name") ?? p.one.get("name") ?? (execMode === "remote" ? (missionId ?? recipe?.name ?? null) : null);
    const sessionName = p.one.get("name") ?? null;

    const useCodexWorktree = harness === "codex" && !noLane && !lane && !laneCwd && execMode !== "tmux" && execMode !== "remote" && execMode !== "headless" && recipe?.use_lane === true;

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
              mission_id: missionId,
              lane_id: laneIdStr,
              lane_port: lanePort,
              verify_cmd: verifyCmd,
              policy_digest: spec.policy_digest,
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
            mission_id: missionId,
            lane_id: laneIdStr,
            lane_cwd: spec.cwd ?? cwd,
            lane_port: lanePort,
            dryRun: true,
          }),
        );
      }
      return 0;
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
              policy_digest: spec.policy_digest,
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
            mission_id: missionId,
            lane_id: laneIdStr,
            lane_cwd: runCwd,
            lane_port: lanePort,
            pid: res.pid,
            handle: res.handle,
            dryRun: false,
          }),
        );
      }
      return 0;
    }

    // Interactive, tmux, or remote session: run attached to the user's terminal.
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
            policy_digest: spec.policy_digest,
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
