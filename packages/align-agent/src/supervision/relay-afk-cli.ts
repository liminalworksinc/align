// CLI commands for Governed Launch PR 3:
//   - `relayCommand`:          `align relay <mission-id> --to claude|codex [options]`
//   - `afkCommand`:            `align afk [--arm-remote <mission>] [--until <duration>] [options]`
//   - `backCommand`:           `align back [--dry-run] [--json]`
//   - `remoteEscalateCommand`: `align remote allow-escalate on|off|status [--allow-software-key] [--dry-run] [--json]`
//
// Matches `mc-cli.ts` `McIo` conventions (supports either `{ out, err }` or `{ io }` in deps), supports `--dry-run`
// and `--json` across every command, enforces human-only terminal checks and signed confirmation where required,
// refuses Windows confirmation flows honestly until a Windows approval key ships, and writes zero em dashes.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openDb, openDbReadOnly, type Db } from "./db/open.ts";
import { isPrivateSocket, requestOptions } from "./endpoint.ts";
import {
  bindConfirmation,
  confirmCli,
  confirmPreflight,
  revokeBoundConfirmationsWithPrefix,
  revokeConfirmation,
  v3ApprovalPort,
  v3ProofVerifier,
  windowsOverrideText,
  type ApprovalPort,
  type ClosableProofVerifier,
  type ProofVerifier,
} from "./engine/confirm.ts";
import {
  AfkError,
  enqueueAfkRemoteNotice,
  enterAfk,
  exitAfk,
  formatAfkDelta,
  parseAfkDuration,
  type EnterAfkResult,
  type ExitAfkResult,
} from "./engine/afk.ts";
import {
  buildLaunchSpec,
  LaunchError,
  markLaunchEnded,
  newLaunchId,
  recordLaunch,
  updateLaunch,
  type LaunchSpec,
} from "./engine/launch.ts";
import { listLanes } from "./engine/lanes.ts";
import { harnessLabel } from "./engine/mailbox.ts";
import { getMission, MISSION_ID, missionForFolder, normalizeHarness } from "./engine/missions.ts";
import { dbProofVerifier, effectiveRows, liveModes } from "./engine/modes.ts";
import {
  LAUNCH_EFFORTS,
  LAUNCH_EXEC_MODES,
  LAUNCH_MODES,
  LAUNCH_TIERS,
  readWorkspaceLaunchPolicySnapshot,
  type LaunchEffort,
  type LaunchExecMode,
  type LaunchHarness,
  type LaunchMode,
  type LaunchTier,
  type WorkspaceLaunchPolicy,
} from "./engine/recipes.ts";
import { RelayError, relayMissionBaton, type RelayBatonResult } from "./engine/relay.ts";
import {
  DEFAULT_REMOTE_URL_TTL_MS,
  extractRemoteControlUrl,
  formatRemoteControlSummary,
  preflightRemoteControl,
  validateRemoteControlUrl,
  type ValidatedRemoteUrl,
} from "./engine/remote-control.ts";
import type { McIo } from "./mc-cli.ts";
import { McStop, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { ensureHome, layout } from "./paths.ts";
import {
  launchBackground,
  launchInteractive,
  resolveHarness,
  type BackgroundLaunchOptions,
  type BackgroundLaunchResult,
  type InteractiveLaunchOptions,
  type InteractiveLaunchResult,
  type LaunchSpawnDeps,
} from "./platform/spawn.ts";
import {
  isRemoteEscalateEnabled,
  readSlackConfig,
  REMOTE_ESCALATE_BINDING_PREFIX,
  remoteEscalateBinding,
  remoteEscalateConfirmed,
  remoteEscalateRequest,
  writeSlackConfig,
  type SlackConfig,
} from "./remote/config.ts";

export interface RemoteSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly harness: LaunchHarness;
  /** "interactive" forwards output and waits for exit; "detached" resolves as soon as a validated URL is captured. */
  readonly mode: "interactive" | "detached";
  readonly allowedEndpoints?: readonly string[];
  readonly captureTimeoutMs?: number;
  readonly onChunk?: (text: string, stream: "stdout" | "stderr") => void;
  readonly onUrl?: (validated: ValidatedRemoteUrl) => Promise<void> | void;
}

export interface RemoteSpawnResult {
  readonly ok: boolean;
  readonly url: string | null;
  readonly harness: LaunchHarness;
  readonly pid: number | null;
  readonly handle: string | null;
  readonly code: number | null;
  /** True when the remote child process has already exited (interactive exit or early crash). */
  readonly ended?: boolean;
  readonly note: string;
}

export interface RelayAfkCliDeps {
  readonly io?: McIo;
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
  readonly cwd?: string;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly personPresent?: boolean;
  readonly workspaceHome?: string;
  readonly workspacePolicy?: WorkspaceLaunchPolicy | null;
  readonly approvalPort?: ApprovalPort;
  readonly verifier?: ProofVerifier;
  readonly spawnDeps?: LaunchSpawnDeps;
  readonly newSessionId?: () => string;
  /** When false, `align relay` records the handoff and launch spec without spawning a child process. */
  readonly spawn?: boolean;
  readonly runInteractive?: (bin: "claude" | "codex", args: readonly string[], o: InteractiveLaunchOptions) => Promise<InteractiveLaunchResult>;
  readonly runBackground?: (bin: "claude" | "codex", args: readonly string[], o: BackgroundLaunchOptions) => Promise<BackgroundLaunchResult>;
  /** Launch a governed Remote Control session and capture its validated URL strictly in RAM. */
  readonly runRemote?: (bin: "claude" | "codex", args: readonly string[], o: RemoteSpawnOptions) => Promise<RemoteSpawnResult>;
  /** POST JSON to align-d's private socket (default daemonPostJson). */
  readonly postDaemon?: (socket: string, route: string, payload: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
}

export const RELAY_USAGE = `usage: align relay [<mission-id>] --to claude|codex [--mode design_only|draft_only|gated]
                   [--exec-mode bg|interactive|tmux|remote|headless] [--tier fast|standard|frontier]
                   [--effort low|medium|high|xhigh|max] [--lane <id>] [--note <text>] [--dry-run] [--json]

Hand an active mission and its align lane worktree and leases from one harness to another with a verified handoff packet.
`;

export const AFK_USAGE = `usage: align afk [--arm-remote <mission-id>] [--until <duration>] [--harness claude|codex] [--dry-run] [--json]

Activate AFK autopilot: tighten unlocked active missions to draft_only, hold low-priority alerts, and optionally arm Remote Control.
`;

export const BACK_USAGE = `usage: align back [--dry-run] [--json]

Clear AFK autopilot and print a 10-second executive delta since you went AFK.
`;

export const REMOTE_ESCALATE_USAGE = `usage: align remote allow-escalate on|off|status [--allow-software-key] [--dry-run] [--json]

Opt in or out of allowing allowlisted Slack users to escalate a stuck local worker into Remote Control.
Turning it on requires a signed confirmation with your local approval key (Touch ID or Ed25519 TTY key).
`;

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

function ioOf(deps: RelayAfkCliDeps): McIo {
  return {
    out: deps.out ?? deps.io?.out ?? ((t: string) => void process.stdout.write(t)),
    err: deps.err ?? deps.io?.err ?? ((t: string) => void process.stderr.write(t)),
  };
}

function supervisionHomeOf(env: NodeJS.ProcessEnv): string {
  return layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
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
  explicit?: WorkspaceLaunchPolicy | null,
): WorkspaceLaunchPolicy | null {
  if (explicit !== undefined) return explicit;
  const fromWs = readWorkspaceLaunchPolicySnapshot(workspaceHome, null);
  if (fromWs) return fromWs;
  if (supervisionHome !== workspaceHome) {
    return readWorkspaceLaunchPolicySnapshot(supervisionHome, null);
  }
  return null;
}

function handleStop(io: McIo, err: unknown, help: string): number {
  if (!(err instanceof McStop)) throw err;
  io.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}${err.code === 2 ? `\n\n${help}` : ""}\n`);
  return err.code;
}

const REMOTE_CAPTURE_BUF_MAX = 64 * 1024;
const REMOTE_DETACHED_CAPTURE_TIMEOUT_MS = 15_000;

/** POST a JSON body to align-d's private socket (or named pipe on Windows). */
export async function daemonPostJson(
  socket: string,
  route: string,
  payload: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<{ status: number; body: unknown }> {
  if (!isPrivateSocket(socket)) throw new Error("No private socket.");
  const data = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...requestOptions(socket),
        method: "POST",
        path: route,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
          if (raw.length > 64 * 1024) res.destroy(new Error("Response too large."));
        });
        res.on("error", reject);
        res.on("aborted", () => reject(new Error("Response aborted.")));
        res.on("end", () => {
          let body: unknown = null;
          try {
            body = raw ? JSON.parse(raw) : null;
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

/**
 * Spawn a governed Remote Control session (`shell: false`, via `resolveHarness`) and capture its first strictly
 * validated Remote Control URL in a bounded in-memory buffer without ever writing the URL to disk.
 */
export function launchRemoteControl(
  bin: "claude" | "codex",
  args: readonly string[],
  o: RemoteSpawnOptions,
  deps: LaunchSpawnDeps = {},
): Promise<RemoteSpawnResult> {
  const platform = deps.platform ?? process.platform;
  const found = resolveHarness(bin, o.env, platform, deps.fsx);
  if ("refused" in found) {
    return Promise.resolve({
      ok: false,
      url: null,
      harness: o.harness,
      pid: null,
      handle: null,
      code: null,
      ended: true,
      note: found.refused,
    });
  }
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  return new Promise((resolve) => {
    let settled = false;
    let captured: ValidatedRemoteUrl | null = null;
    let onUrlPromise: Promise<void> = Promise.resolve();
    let ring = "";
    let timer: NodeJS.Timeout | null = null;
    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const settle = (res: RemoteSpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve(res);
    };

    let child: ChildProcess;
    try {
      child = spawnFn(found.file, [...args], {
        cwd: o.cwd,
        env: o.env,
        shell: false,
        detached: o.mode === "detached",
        windowsHide: true,
        stdio: [o.mode === "interactive" ? "inherit" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      settle({
        ok: false,
        url: null,
        harness: o.harness,
        pid: null,
        handle: null,
        code: null,
        ended: true,
        note: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const handleChunk = (raw: Buffer | string, stream: "stdout" | "stderr"): void => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (o.mode === "interactive") {
        if (o.onChunk) o.onChunk(text, stream);
        else (stream === "stdout" ? process.stdout : process.stderr).write(text);
      }
      if (captured) return;
      ring = `${ring}${text}`;
      if (ring.length > REMOTE_CAPTURE_BUF_MAX) {
        ring = ring.slice(-REMOTE_CAPTURE_BUF_MAX);
      }
      const hit = extractRemoteControlUrl(ring, {
        harness: o.harness,
        allowedEndpoints: o.allowedEndpoints,
        env: o.env,
      });
      if (!hit) return;
      captured = hit;
      ring = "";
      if (o.onUrl) {
        onUrlPromise = Promise.resolve(o.onUrl(hit)).catch(() => undefined);
      }
      if (o.mode === "detached") {
        clearTimer();
        void onUrlPromise.finally(() => {
          (child.stdout as { unref?: () => void } | null)?.unref?.();
          (child.stderr as { unref?: () => void } | null)?.unref?.();
          child.unref();
          settle({
            ok: true,
            url: hit.url,
            harness: hit.harness,
            pid: child.pid ?? null,
            handle: child.pid != null ? `pid:${child.pid}` : null,
            code: null,
            ended: false,
            note: "started",
          });
        });
      }
    };

    child.stdout?.on("data", (d) => handleChunk(d, "stdout"));
    child.stderr?.on("data", (d) => handleChunk(d, "stderr"));

    if (o.mode === "detached") {
      timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        settle({
          ok: false,
          url: null,
          harness: o.harness,
          pid: child.pid ?? null,
          handle: null,
          code: null,
          ended: true,
          note: "Timed out waiting for a validated Remote Control URL.",
        });
      }, o.captureTimeoutMs ?? REMOTE_DETACHED_CAPTURE_TIMEOUT_MS);
      timer.unref?.();
    }

    child.once("error", (err) => {
      settle({
        ok: false,
        url: null,
        harness: o.harness,
        pid: null,
        handle: null,
        code: null,
        ended: true,
        note: err.message,
      });
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      void onUrlPromise.finally(() => {
        const ok = o.mode === "interactive" ? code === 0 : Boolean(captured);
        const note =
          ok
            ? "exited"
            : signal
              ? `stopped by ${signal}`
              : o.mode === "detached"
                ? `Remote Control exited before emitting a session URL (code ${code ?? "unknown"}).`
                : `exited with code ${code ?? "unknown"}`;
        settle({
          ok,
          url: captured?.url ?? null,
          harness: captured?.harness ?? o.harness,
          pid: child.pid ?? null,
          handle: child.pid != null ? `pid:${child.pid}` : null,
          code: code ?? null,
          ended: true,
          note,
        });
      });
    });
  });
}

function strictestMissionLockMode(db: Db, verifier: ProofVerifier, mission_id: string, repo_root: string | null, now: number): LaunchMode {
  const rows = effectiveRows(
    liveModes(db, verifier, { session_id: null, mission_id, workstream_id: null, repo_root }, now),
    () => true,
  );
  if (rows.some((r) => r.mode === "design_only")) return "design_only";
  return "draft_only";
}

function defaultRemoteHarnessForMission(db: Db, mission_id: string): LaunchHarness {
  const liveLane = listLanes(db, { live_only: true }).find((l) => l.mission_id === mission_id);
  const laneHarness = normalizeHarness(liveLane?.owner_harness ?? null);
  if (laneHarness === "claude-code" || laneHarness === "codex") return laneHarness;
  const latest = db
    .prepare("SELECT harness FROM sessions WHERE mission_id = ? ORDER BY last_active_at DESC LIMIT 1")
    .get(mission_id) as { harness?: string } | undefined;
  const sessionHarness = normalizeHarness(latest?.harness ?? null);
  if (sessionHarness === "claude-code" || sessionHarness === "codex") return sessionHarness;
  return "claude-code";
}

/**
 * Start a governed Remote Control session for a stuck mission (used by `workers/watchdog.ts` `realMissionControlPorts`
 * when opt-in `allow_remote_escalate` is confirmed and an allowlisted Slack user clicks "Start Remote Control").
 * Never approves outbound sends, preserves stricter human locks, and refuses Windows honestly.
 */
export async function escalateMissionRemoteControl(req: {
  db: Db;
  home: string;
  mission_id: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  now: number;
  verifier?: ProofVerifier;
  allowedEndpoints?: readonly string[];
  workspaceHome?: string;
  workspacePolicy?: WorkspaceLaunchPolicy | null;
  spawnDeps?: LaunchSpawnDeps;
  runRemote?: (bin: "claude" | "codex", args: readonly string[], o: RemoteSpawnOptions) => Promise<RemoteSpawnResult>;
}): Promise<{ ok: boolean; url?: string | null; harness?: string | null; launch_id?: string | null; note?: string }> {
  if (req.platform === "win32") {
    return {
      ok: false,
      note: "Remote Control escalation requires a local approval key, which Align does not have for Windows yet.",
    };
  }
  const mission = getMission(req.db, req.mission_id);
  if (!mission || mission.status === "archived") {
    return { ok: false, note: `Mission ${req.mission_id} is not active.` };
  }
  const harness = defaultRemoteHarnessForMission(req.db, mission.mission_id);
  const pre = preflightRemoteControl(harness, req.env, { platform: req.platform, allowedEndpoints: req.allowedEndpoints });
  if (!pre.ok || pre.blockers.length > 0) {
    return { ok: false, note: pre.blockers[0] ?? "Remote Control preflight failed." };
  }
  const lane = listLanes(req.db, { live_only: true }).find((l) => l.mission_id === mission.mission_id) ?? null;
  const verifier = req.verifier ?? dbProofVerifier(req.db);
  const mode = strictestMissionLockMode(req.db, verifier, mission.mission_id, mission.repo_root, req.now);
  const wsHome = req.workspaceHome ?? path.join(req.env.HOME ?? os.homedir(), ".align");
  const workspacePolicy = resolveWorkspacePolicy(req.env, req.home, wsHome, req.workspacePolicy);
  const cwd = lane?.worktree_path ?? mission.repo_root ?? req.home;

  let spec: LaunchSpec;
  try {
    spec = buildLaunchSpec({
      harness,
      recipe: "remote",
      mission_id: mission.mission_id,
      lane_cwd: cwd,
      lane_port: lane?.port_start ?? null,
      mode,
      exec_mode: "remote",
      remote_name: mission.mission_id,
      name: mission.mission_id,
      workspace_policy: workspacePolicy,
      actor: "human_cli",
      base_env: req.env,
    });
  } catch (e) {
    return { ok: false, note: e instanceof LaunchError ? e.message : "Could not build Remote Control launch spec." };
  }

  const launchId = newLaunchId();
  recordLaunch(
    req.db,
    {
      launch_id: launchId,
      mission_id: mission.mission_id,
      lane_id: lane?.lane_id ?? null,
      harness: spec.harness,
      recipe: "remote",
      exec_mode: "remote",
      launched_by: "human_cli",
      policy_digest: spec.policy_digest,
    },
    req.now,
  );

  const runner = req.runRemote ?? ((b, a, o) => launchRemoteControl(b, a, o, req.spawnDeps));
  const started = await runner(spec.bin, spec.args, {
    cwd: spec.cwd ?? cwd,
    env: spec.env,
    harness: spec.harness,
    mode: "detached",
    allowedEndpoints: req.allowedEndpoints,
  });
  if (!started.ok || !started.url) {
    markLaunchEnded(req.db, launchId, req.now);
    return { ok: false, launch_id: launchId, harness: spec.harness, note: started.note };
  }
  const validated = validateRemoteControlUrl(started.url, {
    harness: spec.harness,
    allowedEndpoints: req.allowedEndpoints,
    env: req.env,
  });
  if (!validated.ok) {
    markLaunchEnded(req.db, launchId, req.now);
    return { ok: false, launch_id: launchId, harness: spec.harness, note: validated.reason };
  }
  const expiresAt = Math.floor(req.now + DEFAULT_REMOTE_URL_TTL_MS);
  updateLaunch(req.db, launchId, {
    remote_url_expires_at: expiresAt,
    ...(started.handle ? { bg_handle: started.handle } : {}),
  });
  return { ok: true, url: validated.url, harness: validated.harness, launch_id: launchId };
}

// ---- `align relay` --------------------------------------------------------------------------------------------------

const RELAY_ONE = new Set(["to", "mission", "mode", "exec-mode", "tier", "model", "effort", "budget-usd", "lane", "name", "note"]);
const RELAY_FLAGS = new Set(["dry-run", "json", "help", "h"]);

function formatRelaySummary(res: RelayBatonResult, spawnMeta?: { pid?: number | null; handle?: string | null }): string {
  const head = res.dry_run
    ? `Dry run baton relay to ${harnessLabel(res.to_harness)} (${res.spec.effective.exec_mode}, ${res.spec.effective.mode})`
    : `Relayed mission ${res.mission_id} to ${harnessLabel(res.to_harness)} (${res.spec.effective.exec_mode}, ${res.spec.effective.mode})`;
  const lines = [head];
  lines.push(`  mission: ${res.mission_id} (${res.mission_title})`);
  if (res.from_harness) lines.push(`  from: ${harnessLabel(res.from_harness)}`);
  lines.push(`  to: ${harnessLabel(res.to_harness)} (model: ${res.spec.effective.model})`);
  if (res.lane_id) lines.push(`  lane: ${res.lane_id}`);
  if (res.worktree_path) lines.push(`  cwd: ${res.worktree_path}`);
  if (res.leased_globs.length) lines.push(`  leases: ${res.leased_globs.join(", ")}`);
  lines.push(`  handoff: ${res.handoff.sha256.slice(0, 12)} (${res.handoff.bytes} bytes)`);
  if (res.outgoing_paused.length) {
    lines.push(`  ${res.dry_run ? "would pause" : "paused outgoing"}: ${res.outgoing_paused.join(", ")}`);
  }
  if (res.launch_id) lines.push(`  launch_id: ${res.launch_id}`);
  if (spawnMeta?.pid != null) lines.push(`  pid: ${spawnMeta.pid}`);
  if (spawnMeta?.handle) lines.push(`  handle: ${spawnMeta.handle}`);
  lines.push(`  command: ${res.spec.bin} ${res.spec.args.slice(0, -1).join(" ")}`);
  for (const w of res.warnings) lines.push(`  warning: ${w}`);
  return `${lines.join("\n")}\n`;
}

export async function relayCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: RelayAfkCliDeps = {}): Promise<number> {
  const io = ioOf(deps);
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const cwd = realCwd(deps.cwd);
  const supHome = supervisionHomeOf(env);
  const wsHome = deps.workspaceHome ?? path.join(env.HOME ?? os.homedir(), ".align");

  let db: Db | null = null;
  let ownVerifier: ClosableProofVerifier | null = null;
  try {
    const p = parseCliArgs(argv, RELAY_ONE, RELAY_FLAGS);
    if (p.flags.has("help") || p.flags.has("h")) {
      io.out(RELAY_USAGE);
      return 0;
    }
    if (p.pos.length > 1) usage("align relay takes at most one positional mission id.");

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    const isPerson = personPresentIn(env, deps.personPresent);

    const toRaw = p.one.get("to");
    if (!toRaw) usage("align relay requires --to claude|codex.");
    const normTo = normalizeHarness(toRaw);
    if (normTo !== "claude-code" && normTo !== "codex") {
      throw new McStop(`Unsupported relay target "${cleanShort(toRaw)}". Use claude or codex.`, 1);
    }

    const rawMode = p.one.get("mode");
    let mode: LaunchMode = "draft_only";
    if (rawMode !== undefined) {
      const normMode = rawMode.trim().replace(/-/g, "_");
      if (!(LAUNCH_MODES as readonly string[]).includes(normMode)) {
        usage(`--mode must be one of: ${LAUNCH_MODES.join(", ")}.`);
      }
      mode = normMode as LaunchMode;
    }

    const rawExecMode = p.one.get("exec-mode");
    let execMode: LaunchExecMode = "bg";
    if (rawExecMode !== undefined) {
      if (!(LAUNCH_EXEC_MODES as readonly string[]).includes(rawExecMode)) {
        usage(`--exec-mode must be one of: ${LAUNCH_EXEC_MODES.join(", ")}.`);
      }
      execMode = rawExecMode as LaunchExecMode;
    }

    const rawTier = p.one.get("tier");
    if (rawTier !== undefined && !(LAUNCH_TIERS as readonly string[]).includes(rawTier)) {
      usage(`--tier must be one of: ${LAUNCH_TIERS.join(", ")}.`);
    }
    const rawEffort = p.one.get("effort");
    if (rawEffort !== undefined && !(LAUNCH_EFFORTS as readonly string[]).includes(rawEffort)) {
      usage(`--effort must be one of: ${LAUNCH_EFFORTS.join(", ")}.`);
    }
    let budgetUsd: number | null = null;
    if (p.one.has("budget-usd")) {
      const n = Number(p.one.get("budget-usd"));
      if (!Number.isFinite(n) || n <= 0 || n > 10_000) usage("--budget-usd must be a positive number up to 10000.");
      budgetUsd = n;
    }

    if (!dryRun || execMode === "remote") {
      requirePersonFor("align relay", env, deps.personPresent);
    }
    if (execMode === "remote") {
      if (platform === "win32") {
        throw new McStop("Remote Control relay requires a local approval key, which Align does not have for Windows yet.", 1);
      }
      const pre = preflightRemoteControl(normTo, env, { platform });
      if (!pre.ok || pre.blockers.length > 0) {
        throw new McStop(pre.blockers[0] ?? "Remote Control preflight failed.", 1);
      }
    }

    const dbPath = layout(supHome).db;
    if (dryRun) {
      db = openDbReadOnly(dbPath);
      if (!db) throw new McStop("No Align ledger found yet. Start a mission first.", 1);
    } else {
      ensureHome(supHome, platform);
      db = openDb(dbPath);
    }

    let missionId: string | null = p.one.get("mission") ?? p.pos[0] ?? null;
    if (!missionId) {
      missionId = missionForFolder(db, cwd, now)?.mission_id ?? null;
      if (!missionId) usage("align relay needs a mission id (or run inside a repository with an active mission).");
    }
    if (!MISSION_ID.test(missionId)) usage("A mission id must be ms_ followed by 16 hex characters.");

    ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
    const verifier = deps.verifier ?? ownVerifier!;
    const workspacePolicy = resolveWorkspacePolicy(env, supHome, wsHome, deps.workspacePolicy);

    let res: RelayBatonResult;
    try {
      res = relayMissionBaton(
        db,
        {
          mission_id: missionId,
          to: normTo,
          actor: isPerson ? "human_cli" : "agent_cli",
          lane_id: p.one.get("lane") ?? null,
          cwd,
          mode,
          tier: rawTier as LaunchTier | undefined,
          model: p.one.get("model") ?? null,
          effort: rawEffort as LaunchEffort | undefined,
          budget_usd: budgetUsd,
          exec_mode: execMode,
          name: p.one.get("name") ?? null,
          note: p.one.get("note") ?? null,
          dry_run: dryRun,
          workspace_policy: workspacePolicy,
          base_env: env,
        },
        {
          home: supHome,
          now: () => now,
          platform,
          verifier,
          newSessionId: deps.newSessionId,
          localTerminal: isPerson,
        },
      );
    } catch (e) {
      if (e instanceof RelayError) throw new McStop(e.message, 1);
      throw e;
    }

    let pid: number | null = null;
    let handle: string | null = null;
    let remoteMeta: { url: string; expires_at: number; registered: boolean } | null = null;
    const warnings = [...res.warnings];
    if (!dryRun && deps.spawn !== false) {
      const runCwd = res.spec.cwd ?? cwd;
      const isBgLike = res.spec.effective.exec_mode === "bg" || res.spec.effective.exec_mode === "headless";
      if (isBgLike) {
        const outputLog = path.join(supHome, "launches", `${res.launch_id ?? "relay"}.out`);
        const bgRunner = deps.runBackground ?? ((b, a, o) => launchBackground(b, a, o, deps.spawnDeps));
        const started = await bgRunner(res.spec.bin, res.spec.args, {
          cwd: runCwd,
          env: res.spec.env,
          input: res.spec.stdin_input ?? "",
          output: outputLog,
          onExit: () => {
            try {
              if (db?.isOpen && res.launch_id) markLaunchEnded(db, res.launch_id, (deps.now ?? Date.now)());
            } catch {
              /* ledger closed */
            }
          },
        });
        if (!started.ok) {
          if (res.launch_id) markLaunchEnded(db, res.launch_id, (deps.now ?? Date.now)());
          throw new McStop(`Failed to start ${res.to_harness}: ${started.note}`, 1);
        }
        pid = started.pid;
        handle = started.handle;
        if (res.launch_id && handle) updateLaunch(db, res.launch_id, { bg_handle: handle });
      } else if (res.spec.effective.exec_mode === "remote") {
        const postDaemon = deps.postDaemon ?? daemonPostJson;
        const socketPath = layout(supHome).socket;
        const registerCaptured = async (rawUrl: string): Promise<void> => {
          if (remoteMeta) return;
          const validated = validateRemoteControlUrl(rawUrl, { harness: res.to_harness, env });
          if (!validated.ok) return;
          const at = (deps.now ?? Date.now)();
          const expiresAt = Math.floor(at + DEFAULT_REMOTE_URL_TTL_MS);
          if (res.launch_id) updateLaunch(db!, res.launch_id, { remote_url_expires_at: expiresAt });
          let registered = false;
          try {
            const resp = await postDaemon(socketPath, "/remote-control/register", {
              ...(res.launch_id ? { launch_id: res.launch_id } : {}),
              mission_id: res.mission_id,
              ...(res.session_id ? { session_id: res.session_id } : {}),
              url: validated.url,
              harness: validated.harness,
              ttl_ms: DEFAULT_REMOTE_URL_TTL_MS,
            });
            registered = resp.status >= 200 && resp.status < 300;
          } catch {
            registered = false;
          }
          remoteMeta = { url: validated.url, expires_at: expiresAt, registered };
          if (!asJson) {
            io.out(`${formatRemoteControlSummary({ harness: validated.harness, url: validated.url, expires_at: expiresAt, mission_id: res.mission_id })}\n`);
          }
        };
        const remoteRunner = deps.runRemote ?? ((b, a, o) => launchRemoteControl(b, a, o, deps.spawnDeps));
        const started = await remoteRunner(res.spec.bin, res.spec.args, {
          cwd: runCwd,
          env: res.spec.env,
          harness: res.to_harness,
          mode: "interactive",
          onUrl: async (validated) => {
            await registerCaptured(validated.url);
          },
        });
        pid = started.pid;
        handle = started.handle;
        if (started.url && !remoteMeta) {
          await registerCaptured(started.url);
        }
        if (res.launch_id && handle) updateLaunch(db, res.launch_id, { bg_handle: handle });
        if (!started.ok || started.ended === true) {
          if (res.launch_id) {
            markLaunchEnded(db, res.launch_id, (deps.now ?? Date.now)());
            if (remoteMeta) {
              await postDaemon(socketPath, "/remote-control/revoke", { launch_id: res.launch_id }).catch(() => undefined);
            }
          }
        }
        if (!started.ok) {
          if (asJson) {
            io.out(`${JSON.stringify({ ...res, ok: false, code: started.code }, null, 2)}\n`);
          } else {
            io.err(`align: ${res.to_harness} failed: ${started.note}\n`);
          }
          return started.code && started.code > 0 ? started.code : 1;
        }
      } else {
        const interactiveRunner = deps.runInteractive ?? ((b, a, o) => launchInteractive(b, a, o, deps.spawnDeps));
        const started = await interactiveRunner(res.spec.bin, res.spec.args, { cwd: runCwd, env: res.spec.env });
        if (res.launch_id) markLaunchEnded(db, res.launch_id, (deps.now ?? Date.now)());
        if (!started.ok) {
          if (asJson) {
            io.out(`${JSON.stringify({ ...res, ok: false, code: started.code }, null, 2)}\n`);
          } else {
            io.err(`align: ${res.to_harness} failed: ${started.note}\n`);
          }
          return started.code && started.code > 0 ? started.code : 1;
        }
      }
    }

    if (asJson) {
      io.out(
        `${JSON.stringify(
          {
            ok: true,
            dry_run: res.dry_run,
            mission_id: res.mission_id,
            mission_title: res.mission_title,
            from_harness: res.from_harness,
            to_harness: res.to_harness,
            lane_id: res.lane_id,
            worktree_path: res.worktree_path,
            leased_globs: res.leased_globs,
            outgoing_paused: res.outgoing_paused,
            handoff: { sha256: res.handoff.sha256, bytes: res.handoff.bytes },
            launch_id: res.launch_id,
            session_id: res.session_id,
            bin: res.spec.bin,
            args: res.spec.args,
            effective: res.spec.effective,
            policy_digest: res.spec.policy_digest,
            pid,
            handle,
            ...(remoteMeta ? { remote_control: remoteMeta } : {}),
            warnings,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.out(formatRelaySummary({ ...res, warnings }, { pid, handle }));
    }
    return 0;
  } catch (e) {
    return handleStop(io, e, RELAY_USAGE);
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
    ownVerifier?.close();
  }
}

// ---- `align afk` ----------------------------------------------------------------------------------------------------

const AFK_ONE = new Set(["arm-remote", "until", "harness"]);
const AFK_FLAGS = new Set(["dry-run", "json", "help", "h"]);

function formatAfkEnterSummary(res: EnterAfkResult, preflightWarnings: readonly string[]): string {
  const lines: string[] = [];
  lines.push(res.dry_run ? "Dry run AFK autopilot:" : "AFK autopilot active.");
  lines.push(`  alerts: ${res.holds_alerts ? "low-priority notifications suppressed; high blockers still route to Slack" : "not held"}`);
  if (res.until) {
    lines.push(`  until: ${new Date(res.until).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  }
  lines.push(
    `  missions tightened to draft_only: ${res.tightened_missions.length}`
      + (res.already_locked_missions.length ? ` (${res.already_locked_missions.length} already locked)` : ""),
  );
  if (res.armed_remote_mission_id) {
    lines.push(`  armed Remote Control mission: ${res.armed_remote_mission_id}`);
  }
  for (const w of preflightWarnings) lines.push(`  warning: ${w}`);
  if (!res.dry_run) lines.push("Run `align back` when you return for a 10-second executive delta.");
  return `${lines.join("\n")}\n`;
}

export async function afkCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: RelayAfkCliDeps = {}): Promise<number> {
  const io = ioOf(deps);
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const cwd = realCwd(deps.cwd);
  const supHome = supervisionHomeOf(env);
  const wsHome = deps.workspaceHome ?? path.join(env.HOME ?? os.homedir(), ".align");

  let db: Db | null = null;
  let ownVerifier: ClosableProofVerifier | null = null;
  try {
    const p = parseCliArgs(argv, AFK_ONE, AFK_FLAGS);
    if (p.flags.has("help") || p.flags.has("h")) {
      io.out(AFK_USAGE);
      return 0;
    }
    if (p.pos.length) usage(`align afk takes only options (got ${cleanShort(p.pos[0])}).`);

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    const armRemote = p.one.get("arm-remote") ?? null;
    const untilRaw = p.one.get("until");
    const harnessRaw = p.one.get("harness") ?? "claude-code";

    // Human-only terminal check for AFK (prevents agents from holding alerts or arming Remote Control).
    requirePersonFor("align afk", env, deps.personPresent);

    let durationMs: number | null = null;
    if (untilRaw !== undefined) {
      durationMs = parseAfkDuration(untilRaw);
      if (durationMs === null) {
        usage(`--until takes a duration such as 30m, 2h, 1h30m, or 1d (got "${cleanShort(untilRaw, 20)}").`);
      }
    }
    if (armRemote !== null && !MISSION_ID.test(armRemote)) {
      usage("A mission id for --arm-remote must be ms_ followed by 16 hex characters.");
    }

    const preflightWarnings: string[] = [];
    if (armRemote) {
      if (platform === "win32") {
        throw new McStop(
          "Arming Remote Control during AFK requires a local approval key, which Align does not have for Windows yet.",
          1,
        );
      }
      const pre = preflightRemoteControl(harnessRaw, env, { platform });
      if (!pre.ok || pre.blockers.length > 0) {
        throw new McStop(pre.blockers[0] ?? "Unsupported harness for Remote Control.", 1);
      }
      for (const w of pre.warnings) preflightWarnings.push(w);
    }

    const dbPath = layout(supHome).db;
    if (dryRun) {
      db = openDbReadOnly(dbPath);
      if (!db) {
        // Fresh machine dry-run: report clean empty plan without creating any files.
        const empty: EnterAfkResult = {
          dry_run: true,
          since: now,
          until: durationMs ? now + durationMs : null,
          holds_alerts: true,
          low_priority_suppressed: true,
          armed_remote_mission_id: armRemote,
          tightened_missions: [],
          already_locked_missions: [],
          state: { active: true, since: now, remote_mission_id: armRemote, started_by: "human_cli", until: durationMs ? now + durationMs : null, holds_alerts: true },
        };
        if (armRemote) throw new McStop(`Mission ${armRemote} was not found.`, 1);
        io.out(asJson ? `${JSON.stringify({ ok: true, ...empty, warnings: preflightWarnings }, null, 2)}\n` : formatAfkEnterSummary(empty, preflightWarnings));
        return 0;
      }
    } else {
      ensureHome(supHome, platform);
      db = openDb(dbPath);
    }

    ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
    const verifier = deps.verifier ?? ownVerifier!;

    // Validate Remote Control launch spec against workspace policy before mutating AFK state so a refusal leaves nothing partial.
    let remoteSpec: LaunchSpec | null = null;
    let remoteLaneId: string | null = null;
    let remoteMissionTitle: string | null = null;
    if (armRemote) {
      const targetMission = getMission(db, armRemote);
      if (!targetMission) throw new McStop(`Mission ${armRemote} was not found.`, 1);
      remoteMissionTitle = targetMission.title;
      const liveLane = listLanes(db, { live_only: true }).find((l) => l.mission_id === armRemote) ?? null;
      remoteLaneId = liveLane?.lane_id ?? null;
      const mode = strictestMissionLockMode(db, verifier, armRemote, targetMission.repo_root, now);
      const workspacePolicy = resolveWorkspacePolicy(env, supHome, wsHome, deps.workspacePolicy);
      try {
        remoteSpec = buildLaunchSpec({
          harness: harnessRaw,
          recipe: "remote",
          mission_id: armRemote,
          lane_cwd: liveLane?.worktree_path ?? targetMission.repo_root ?? cwd,
          lane_port: liveLane?.port_start ?? null,
          mode,
          exec_mode: "remote",
          remote_name: armRemote,
          name: armRemote,
          workspace_policy: workspacePolicy,
          actor: "human_cli",
          base_env: env,
        });
      } catch (e) {
        if (e instanceof LaunchError) throw new McStop(e.message, 1);
        throw e;
      }
      for (const w of remoteSpec.warnings) {
        if (!preflightWarnings.includes(w)) preflightWarnings.push(w);
      }
    }

    let res: EnterAfkResult;
    try {
      res = enterAfk(db, {
        actor: "human_cli",
        home: dryRun ? null : supHome,
        arm_remote_mission_id: armRemote,
        duration_ms: durationMs,
        dry_run: dryRun,
        now,
        platform,
        verifier,
      });
    } catch (e) {
      if (e instanceof AfkError) throw new McStop(e.message, 1);
      throw e;
    }

    let remoteControl: {
      launch_id: string;
      harness: LaunchHarness;
      url: string;
      expires_at: number;
      registered: boolean;
      slack_queued: boolean;
      pid: number | null;
      handle: string | null;
    } | null = null;

    if (!dryRun && armRemote && remoteSpec) {
      const launchId = newLaunchId();
      recordLaunch(
        db,
        {
          launch_id: launchId,
          mission_id: armRemote,
          lane_id: remoteLaneId,
          harness: remoteSpec.harness,
          recipe: "remote",
          exec_mode: "remote",
          launched_by: "human_cli",
          policy_digest: remoteSpec.policy_digest,
        },
        now,
      );
      const remoteRunner = deps.runRemote ?? ((b, a, o) => launchRemoteControl(b, a, o, deps.spawnDeps));
      const started = await remoteRunner(remoteSpec.bin, remoteSpec.args, {
        cwd: remoteSpec.cwd ?? cwd,
        env: remoteSpec.env,
        harness: remoteSpec.harness,
        mode: "detached",
      });
      if (!started.ok || !started.url) {
        markLaunchEnded(db, launchId, (deps.now ?? Date.now)());
        throw new McStop(`Failed to arm Remote Control for ${armRemote}: ${started.note}`, 1);
      }
      const validated = validateRemoteControlUrl(started.url, { harness: remoteSpec.harness, env });
      if (!validated.ok) {
        markLaunchEnded(db, launchId, (deps.now ?? Date.now)());
        throw new McStop(`Refused untrusted Remote Control URL: ${validated.reason}`, 1);
      }
      const at = (deps.now ?? Date.now)();
      const expiresAt = Math.floor(at + DEFAULT_REMOTE_URL_TTL_MS);
      // Persist ONLY the expiry timestamp in SQLite; active URL lives strictly in align-d RAM.
      updateLaunch(db, launchId, {
        remote_url_expires_at: expiresAt,
        ...(started.handle ? { bg_handle: started.handle } : {}),
      });
      const postDaemon = deps.postDaemon ?? daemonPostJson;
      let registered = false;
      try {
        const resp = await postDaemon(layout(supHome).socket, "/remote-control/register", {
          launch_id: launchId,
          mission_id: armRemote,
          url: validated.url,
          harness: validated.harness,
          ttl_ms: DEFAULT_REMOTE_URL_TTL_MS,
        });
        registered = resp.status >= 200 && resp.status < 300;
      } catch {
        registered = false;
      }
      if (!registered) {
        preflightWarnings.push(
          "Align's background service did not accept Remote Control registration; start it with `align supervise up` so Slack and `align open` receive the live link.",
        );
      }
      const queued = enqueueAfkRemoteNotice(
        db,
        { mission_id: armRemote, mission_title: remoteMissionTitle, harness: validated.harness },
        at,
      );
      remoteControl = {
        launch_id: launchId,
        harness: validated.harness,
        url: validated.url,
        expires_at: expiresAt,
        registered,
        slack_queued: queued.queued.length > 0,
        pid: started.pid,
        handle: started.handle,
      };
    }

    if (asJson) {
      io.out(
        `${JSON.stringify(
          {
            ok: true,
            ...res,
            ...(remoteControl ? { remote_control: remoteControl } : {}),
            warnings: preflightWarnings,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.out(formatAfkEnterSummary(res, preflightWarnings));
      if (remoteControl) {
        io.out(
          `${formatRemoteControlSummary({
            harness: remoteControl.harness,
            url: remoteControl.url,
            expires_at: remoteControl.expires_at,
            mission_id: armRemote,
          })}\n`,
        );
      }
    }
    return 0;
  } catch (e) {
    return handleStop(io, e, AFK_USAGE);
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
    ownVerifier?.close();
  }
}

// ---- `align back` ---------------------------------------------------------------------------------------------------

const BACK_ONE = new Set<string>();
const BACK_FLAGS = new Set(["dry-run", "json", "help", "h"]);

export async function backCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: RelayAfkCliDeps = {}): Promise<number> {
  const io = ioOf(deps);
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const supHome = supervisionHomeOf(env);

  let db: Db | null = null;
  let ownVerifier: ClosableProofVerifier | null = null;
  try {
    const p = parseCliArgs(argv, BACK_ONE, BACK_FLAGS);
    if (p.flags.has("help") || p.flags.has("h")) {
      io.out(BACK_USAGE);
      return 0;
    }
    if (p.pos.length) usage(`align back takes no positional arguments (got ${cleanShort(p.pos[0])}).`);

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    if (!dryRun) {
      requirePersonFor("align back", env, deps.personPresent);
    }

    const dbPath = layout(supHome).db;
    db = dryRun ? openDbReadOnly(dbPath) : (fs.existsSync(dbPath) ? openDb(dbPath) : null);
    if (!db) {
      const empty: ExitAfkResult = {
        was_afk: false,
        cleared: false,
        afk_since_ts: null,
        returned_at: now,
        duration_ms: 0,
        armed_remote_mission_id: null,
        delta: {
          since: now - 3_600_000,
          until: now,
          verified_lanes: [],
          ui_evidence_lanes: [],
          held_outbound_actions: [],
          attention_sessions: [],
          spend: { total_micros: 0, total_usd: 0, request_count: 0, unpriced_count: 0, by_harness: [] },
        },
      };
      io.out(asJson ? `${JSON.stringify({ ok: true, dry_run: dryRun, ...empty }, null, 2)}\n` : formatAfkDelta(empty));
      return 0;
    }

    ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
    const verifier = deps.verifier ?? ownVerifier!;
    const res = exitAfk(db, {
      now,
      clear: !dryRun,
      home: dryRun ? null : supHome,
      platform,
      verifier,
    });

    if (asJson) {
      io.out(`${JSON.stringify({ ok: true, dry_run: dryRun, ...res }, null, 2)}\n`);
    } else {
      io.out(formatAfkDelta(res));
    }
    return 0;
  } catch (e) {
    return handleStop(io, e, BACK_USAGE);
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
    ownVerifier?.close();
  }
}

// ---- `align remote allow-escalate on|off|status` --------------------------------------------------------------------

const ESCALATE_ONE = new Set<string>();
const ESCALATE_FLAGS = new Set(["allow-software-key", "dry-run", "json", "help", "h"]);
const ESCALATE_ON_LABEL = "align remote allow-escalate on";

export async function remoteEscalateCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: RelayAfkCliDeps = {}): Promise<number> {
  const io = ioOf(deps);
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const supHome = supervisionHomeOf(env);

  let db: Db | null = null;
  let ownVerifier: ClosableProofVerifier | null = null;
  try {
    const p = parseCliArgs(argv, ESCALATE_ONE, ESCALATE_FLAGS);
    if (p.flags.has("help") || p.flags.has("h")) {
      io.out(REMOTE_ESCALATE_USAGE);
      return 0;
    }
    const sub = p.pos[0] ?? "status";
    if (p.pos.length > 1 || !["on", "off", "status"].includes(sub)) {
      usage("align remote allow-escalate expects one of: on, off, status.");
    }

    const dryRun = p.flags.has("dry-run");
    const asJson = p.flags.has("json");
    const dbPath = layout(supHome).db;

    if (sub === "status") {
      const read = readSlackConfig(supHome, platform);
      if (read.state === "absent") {
        const data = { ok: true, configured: false, allow_remote_escalate: false, confirmed: false };
        io.out(asJson ? `${JSON.stringify(data, null, 2)}\n` : "Remote Control escalation: off (Slack is not set up).\n");
        return 0;
      }
      if (read.state === "bad") {
        const data = { ok: false, configured: false, allow_remote_escalate: false, confirmed: false, error: read.why };
        io.out(asJson ? `${JSON.stringify(data, null, 2)}\n` : `Remote Control escalation: off (${read.why})\n`);
        return 1;
      }
      const flagged = isRemoteEscalateEnabled(read.cfg);
      let confirmed = false;
      if (flagged) {
        db = openDbReadOnly(dbPath);
        if (db) {
          ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
          confirmed = remoteEscalateConfirmed(db, deps.verifier ?? ownVerifier!, read.cfg);
        }
      }
      const data = {
        ok: true,
        configured: true,
        enabled: read.cfg.enabled,
        allow_remote_escalate: flagged,
        confirmed,
      };
      if (asJson) {
        io.out(`${JSON.stringify(data, null, 2)}\n`);
      } else if (flagged && confirmed) {
        io.out(`Remote Control escalation: on (confirmed for channel ${read.cfg.channel_id}). Outbound send approvals stay local.\n`);
      } else if (flagged && !confirmed) {
        io.out("Remote Control escalation: off (flag is set in slack.json without a verified local confirmation; run `align remote allow-escalate on`).\n");
      } else {
        io.out("Remote Control escalation: off (default).\n");
      }
      return 0;
    }

    if (sub === "off") {
      const read = readSlackConfig(supHome, platform);
      if (read.state === "absent") {
        const data = { ok: true, dry_run: dryRun, allow_remote_escalate: false, changed: false };
        io.out(asJson ? `${JSON.stringify(data, null, 2)}\n` : "Remote Control escalation is already off (Slack is not set up).\n");
        return 0;
      }
      if (read.state === "bad") throw new McStop(read.why, 1);
      const changed = read.cfg.allow_remote_escalate === true || Boolean(read.cfg.remote_escalate_proof_id);
      if (!dryRun) {
        const updated: SlackConfig = { ...read.cfg };
        delete updated.allow_remote_escalate;
        delete updated.remote_escalate_proof_id;
        writeSlackConfig(supHome, updated);
        if (fs.existsSync(dbPath)) {
          db = openDb(dbPath);
          revokeBoundConfirmationsWithPrefix(db, "cli_override", REMOTE_ESCALATE_BINDING_PREFIX);
        }
      }
      const data = { ok: true, dry_run: dryRun, allow_remote_escalate: false, changed };
      io.out(
        asJson
          ? `${JSON.stringify(data, null, 2)}\n`
          : `${dryRun ? "Dry run: would turn" : "Turned"} Slack Remote Control escalation off.\n`,
      );
      return 0;
    }

    // sub === "on": requires human terminal + Windows refusal + signed human confirmation.
    requirePersonFor(ESCALATE_ON_LABEL, env, deps.personPresent);
    if (platform === "win32") {
      throw new McStop(windowsOverrideText(ESCALATE_ON_LABEL), 1);
    }

    const read = readSlackConfig(supHome, platform);
    if (read.state === "absent") {
      throw new McStop("Slack is not set up yet.", 1, "Run `align remote slack setup` first.");
    }
    if (read.state === "bad") {
      throw new McStop(read.why, 1);
    }
    if (!read.cfg.enabled) {
      throw new McStop("Slack is currently turned off.", 1, "Run `align remote slack setup` first.");
    }
    if (!read.cfg.proof_id) {
      throw new McStop("Slack setup is not confirmed with your approval key.", 1, "Run `align remote slack setup` first.");
    }
    if (!read.cfg.allowed_user_ids.length) {
      throw new McStop("No Slack approvers are configured.", 1, "Run `align remote slack setup --allow <user-id>` first.");
    }

    const request = remoteEscalateRequest(read.cfg);
    if (dryRun) {
      const data = {
        ok: true,
        dry_run: true,
        allow_remote_escalate: true,
        team_id: read.cfg.team_id,
        channel_id: read.cfg.channel_id,
        allowed_user_ids: read.cfg.allowed_user_ids,
        statement: request.statement,
      };
      io.out(
        asJson
          ? `${JSON.stringify(data, null, 2)}\n`
          : `Dry run: would request signed confirmation to enable Remote Control escalation for channel ${read.cfg.channel_id}.\n`,
      );
      return 0;
    }

    ownVerifier = deps.verifier ? null : v3ProofVerifier(supHome, deps.now ? { now: deps.now } : {});
    const verifier = deps.verifier ?? ownVerifier!;
    const port =
      deps.approvalPort ??
      v3ApprovalPort(env, {
        allowSoftwareKey: p.flags.has("allow-software-key"),
        platform,
        ...(deps.now ? { now: deps.now } : {}),
      });
    confirmPreflight(env, port, request, ESCALATE_ON_LABEL);

    ensureHome(supHome, platform);
    db = openDb(dbPath);
    const askedAt = (deps.now ?? Date.now)();
    const proof = await confirmCli(env, port, db, verifier, request, askedAt, deps.clock ?? Date.now, ESCALATE_ON_LABEL);
    const bound = remoteEscalateBinding(read.cfg.channel_id);
    if (!bindConfirmation(db, proof, bound, askedAt)) {
      throw new McStop("That approval was already used, so nothing was saved.", 1, "Run the command again.");
    }
    try {
      writeSlackConfig(supHome, {
        ...read.cfg,
        allow_remote_escalate: true,
        remote_escalate_proof_id: proof,
      });
    } catch (e) {
      revokeConfirmation(db, proof, bound);
      throw new McStop(`Could not write Slack settings: ${e instanceof Error ? e.message : String(e)}`, 1);
    }
    revokeBoundConfirmationsWithPrefix(db, "cli_override", REMOTE_ESCALATE_BINDING_PREFIX, proof);

    const data = {
      ok: true,
      dry_run: false,
      allow_remote_escalate: true,
      confirmed: true,
      proof_id: proof,
      team_id: read.cfg.team_id,
      channel_id: read.cfg.channel_id,
    };
    io.out(
      asJson
        ? `${JSON.stringify(data, null, 2)}\n`
        : `Remote Control escalation enabled for channel ${read.cfg.channel_id} (proof ${proof}). Outbound send approvals still stay on your computer.\n`,
    );
    return 0;
  } catch (e) {
    return handleStop(io, e, REMOTE_ESCALATE_USAGE);
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
    ownVerifier?.close();
  }
}
