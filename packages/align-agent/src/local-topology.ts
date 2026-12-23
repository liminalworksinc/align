// Side-effect-free read-only inspector across Align's 3 local state stores:
//   1. Workspace & sync home (~/.align or ALIGN_HOME)
//   2. Supervision home (~/.align-local or ALIGN_SUPERVISION_HOME)
//   3. Coordination / v3 vault (~/.align-local/v3 or ALIGN_V3_HOME)
//
// Invariant: nothing in this file creates directories, opens SQLite read-write,
// mutates permissions, or touches files outside the paths resolved from `env`.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveHarnessPaths } from "./adapters/registry.ts";
import { ANTIGRAVITY_HOT, CURSOR_HOT, GEMINI_CLI_HOT } from "./adapters/hot.ts";
import { credentialsFile, loadCredentials, loadPendingRevokes } from "./api.ts";
import { hooksBuildDiffers } from "./build.ts";
import type { Config } from "./context.ts";
import { claudeHookState, hookEvents, pluginHooksFile, POST_FLAG, sha256File, type InstallRecord } from "./install.ts";
import { resolvePaths } from "./paths.ts";
import { readJson } from "./shared/fsx.ts";
import { layout } from "./shared/layout.ts";
import type { MeFile } from "./shared/types.ts";
import { requestOptions } from "./supervision/endpoint.ts";
import { ipcEndpoint, isAlignPipe } from "./supervision/platform/ipc.ts";
import { recordedSupervisionHome, supervisionHomeNote } from "./supervision/v3/armed.ts";
import { loadV3Config, providerKeyPath, readProviderKey } from "./supervision/v3/config.ts";
import { createProvider } from "./supervision/v3/provider.ts";
import { readRelayLink } from "./supervision/v3/relay-host.ts";
import { listRules } from "./supervision/v3/rules.ts";
import { findDockerCli, hostIsLocal } from "./supervision/v3/runner.ts";
import { dailyLimitMicros, dayKey, spentMicros } from "./supervision/v3/spend.ts";
import type { ProviderKind } from "./supervision/v3/types.ts";

export interface TopologyPaths {
  workspaceHome: string;
  supervisionHome: string;
  supervisionSource: "env" | "recorded" | "default";
  v3Home: string;
  v3Source: "env" | "supervision";
  socketPath: string;
}

export interface SecretFileStat {
  name: string;
  path: string;
  mode: number;
  modeOk: boolean;
}

export interface WorkspaceStoreInspect {
  path: string;
  exists: boolean;
  isSymlink: boolean;
  mode: number | null;
  modeOk: boolean;
  secretFiles: SecretFileStat[];
}

export interface SupervisionStoreInspect {
  path: string;
  exists: boolean;
  isSymlink: boolean;
  mode: number | null;
  modeOk: boolean;
  overlapsWorkspace: boolean;
  hasWorkspaceCredentials: boolean;
  installRecordExists: boolean;
  dbExists: boolean;
  dbMode: number | null;
  /**
   * Whether align.db's permissions keep other users out: mode with no group or other bits on macOS and Linux; always
   * true on Windows, which has no mode bits (the home's access list covers the file; `align supervise doctor` reads it).
   */
  dbModeOk: boolean;
}

export interface V3StoreInspect {
  path: string;
  exists: boolean;
  isSymlink: boolean;
  mode: number | null;
  modeOk: boolean;
  armed: boolean;
  paused: boolean;
  stateDbExists: boolean;
  stateDbMode: number | null;
  keyFileExists: boolean;
  keyFileMode: number | null;
  keyFromEnv: boolean;
}

export interface PairingInspect {
  signedIn: boolean;
  signedOutReason: string | null;
  serverUrl: string | null;
  deviceId: string | null;
  deviceName: string | null;
  userName: string | null;
  userEmail: string | null;
  workspacesCount: number;
  pendingRevokesCount: number;
}

export interface HooksInspect {
  claude: string;
  codex: string;
  antigravity: string;
  cursor: string;
  gemini: string;
  opencode: string;
  hash: string;
  hookNodePath: string | null;
  hookNodeMissing: boolean;
  buildDiffers: boolean;
}

export interface SandboxInspect {
  runtime: boolean;
  dockerPath: string | null;
  dockerHost: string | null;
  localHost: boolean;
}

export interface InboxInspect {
  linked: boolean;
  relayWorkspaceHome: string | null;
  unread: number;
  waitingForYou: number;
  inFlightOutbox: number;
}

export interface V3Inspect {
  armed: boolean;
  paused: boolean;
  setUp: boolean;
  schemaVersion: string | null;
  unreadableError: string | null;
  enrolled: boolean;
  deviceId: string | null;
  provider: ProviderKind;
  model: string;
  hasProviderKey: boolean;
  requiresProviderKey?: boolean;
  helperPath: string;
  helperReady: boolean;
  helperPlatform: NodeJS.Platform;
  sandbox: SandboxInspect;
  dailySpendMicros: number | null;
  dailyLimitMicros: number | null;
  savedPermissions: number;
  repoRules: number;
  personRules: number;
  transfersCount: number;
  inbox: InboxInspect;
}

export interface LinksInspect {
  supervisionHomeNoteRaw: string | null;
  supervisionHomeNoteMatches: boolean;
  relayLinkWorkspaceHome: string | null;
  relayLinkMatches: boolean;
}

export interface ServiceHealth {
  socketPath: string;
  socketExists: boolean;
  staleSocket: boolean;
  running: boolean;
  pid: number | null;
  version: string | null;
  journalMode: string | null;
  guardrails: boolean | null;
  /** Why the service sends no notices, in words for a person (daemon.ts missionOff); null when it does. */
  missionOff: string | null;
  error: string | null;
}

export interface TopologyWarning {
  code: string;
  level: "warn" | "fail";
  message: string;
  fixable?: boolean;
}

export interface LocalTopology {
  paths: TopologyPaths;
  stores: {
    workspace: WorkspaceStoreInspect;
    supervision: SupervisionStoreInspect;
    v3: V3StoreInspect;
  };
  pairing: PairingInspect;
  hooks: HooksInspect;
  v3: V3Inspect;
  links: LinksInspect;
  service: ServiceHealth;
  warnings: TopologyWarning[];
}

export interface InspectOptions {
  /**
   * Probe align-d's /health over its endpoint (the Unix socket in the supervision home on macOS and Linux, when it
   * exists; the salted named pipe on Windows, when its name could be made). Default true.
   */
  probeService?: boolean;
  /** Socket /health timeout in ms. Default 250. */
  serviceTimeoutMs?: number;
  /** Optional dist directory used for checking hook build drift. */
  distDir?: string;
  /**
   * Which platform's rules apply to the supervision store: its endpoint (socket or named pipe) and its permission
   * check. Windows has no mode bits (Node reports 0o666 or 0o777 for any folder or file there), so on win32 the store's
   * folder and align.db are not judged by mode; the access list align-d sets is reported by `align supervise doctor`.
   * Default process.platform.
   */
  platform?: NodeJS.Platform;
}

const WORKSPACE_CREDENTIAL_FILES = ["device_key", "device_secret", "credentials.json"] as const;
const DOCKER_SOCKETS = [
  ".colima/default/docker.sock",
  ".docker/run/docker.sock",
  ".orbstack/run/docker.sock",
  ".rd/docker.sock",
] as const;

function physicalPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return path.resolve(file);
    const parent = path.dirname(file);
    if (parent === file) return path.resolve(file);
    return path.join(physicalPath(parent), path.basename(file));
  }
}

function inside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..");
}

function statEntry(target: string): { exists: boolean; isSymlink: boolean; isDir: boolean; isFile: boolean; isSocket: boolean; mode: number | null } {
  try {
    const lst = fs.lstatSync(target);
    if (lst.isSymbolicLink()) {
      let isDir = false;
      let isFile = false;
      let isSocket = false;
      try {
        const st = fs.statSync(target);
        isDir = st.isDirectory();
        isFile = st.isFile();
        isSocket = st.isSocket();
      } catch {
        /* dangling symlink */
      }
      return { exists: true, isSymlink: true, isDir, isFile, isSocket, mode: lst.mode & 0o777 };
    }
    return {
      exists: true,
      isSymlink: false,
      isDir: lst.isDirectory(),
      isFile: lst.isFile(),
      isSocket: lst.isSocket(),
      mode: lst.mode & 0o777,
    };
  } catch {
    return { exists: false, isSymlink: false, isDir: false, isFile: false, isSocket: false, mode: null };
  }
}

function readRawNote(file: string): string | null {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

function findDockerHostForEnv(homeDir: string, v3Home: string, env: NodeJS.ProcessEnv): string | null {
  let savedHost: string | undefined;
  try {
    const saved = readJson<{ runner?: { host?: unknown } }>(path.join(v3Home, "config.json"));
    if (typeof saved?.runner?.host === "string" && saved.runner.host) savedHost = saved.runner.host;
  } catch {
    /* ignore */
  }
  const explicit = env.ALIGN_V3_DOCKER_HOST || savedHost || env.DOCKER_HOST;
  if (explicit) return explicit;
  for (const rel of DOCKER_SOCKETS) {
    const file = path.join(homeDir, rel);
    if (statEntry(file).isSocket) return `unix://${file}`;
  }
  return statEntry("/var/run/docker.sock").isSocket ? "unix:///var/run/docker.sock" : null;
}

export function inspectHooksReadOnly(env: NodeJS.ProcessEnv, distDir?: string): HooksInspect {
  const paths = resolvePaths(env);
  const hPaths = resolveHarnessPaths(paths, env);
  const home = paths.alignHome;
  const rec = readJson<InstallRecord>(layout.install(home));
  const marker = path.join(home, "bin", "current", "hook.js");
  const present = (file: string, events: readonly string[], key: (j: Record<string, unknown>) => unknown): readonly string[] => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      const hooks = (key(j) || {}) as Record<string, unknown>;
      return events.filter((e) => JSON.stringify(hooks[e] || []).includes(marker));
    } catch {
      return [];
    }
  };
  const countEvents = (...a: Parameters<typeof present>) => present(...a).length;
  const claudeEvents = present(pluginHooksFile(paths), hookEvents("claude"), (j) => j.hooks);
  let older = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginHooksFile(paths), "utf8")) as { hooks?: { PreToolUse?: unknown } };
    older = claudeEvents.length > 0 && !JSON.stringify(parsed.hooks?.PreToolUse || []).includes(POST_FLAG);
  } catch {
    /* not installed */
  }
  const x = countEvents(path.join(paths.codexHome, "hooks.json"), hookEvents("codex"), (j) => j.hooks);
  const agCount = countEvents(path.join(hPaths.geminiConfigDir, "hooks.json"), ANTIGRAVITY_HOT.hookEvents, (j) => j.hooks);
  const curCount = countEvents(path.join(hPaths.cursorDir, "hooks.json"), CURSOR_HOT.hookEvents, (j) => j.hooks);
  const gemCount = countEvents(hPaths.geminiSettingsFile, GEMINI_CLI_HOT.hookEvents, (j) => j.hooks);
  let opencode = "not installed";
  const ocPlugin = path.join(hPaths.opencodeDir, "plugins", "align.ts");
  try {
    const raw = fs.readFileSync(ocPlugin, "utf8");
    if (raw.includes(home) || raw.includes("opencode-plugin.js")) opencode = "installed";
  } catch {
    /* not installed */
  }
  const installed = sha256File(marker);
  const hash = !rec ? "not installed" : !installed ? "missing" : installed === rec.hook_sha256 ? "ok" : "modified since install";
  const m = hookEvents("codex").length;
  const agTotal = ANTIGRAVITY_HOT.hookEvents.length;
  const curTotal = CURSOR_HOT.hookEvents.length;
  const gemTotal = GEMINI_CLI_HOT.hookEvents.length;
  const claude = claudeHookState(claudeEvents, older);
  const codex = x === m ? "installed (trust them in Codex /hooks)" : x ? `partial (${x}/${m})` : "not installed";
  const antigravity = agCount === agTotal ? "installed" : agCount ? `partial (${agCount}/${agTotal})` : "not installed";
  const cursor = curCount === curTotal ? "installed" : curCount ? `partial (${curCount}/${curTotal})` : "not installed";
  const gemini = gemCount === gemTotal ? "installed" : gemCount ? `partial (${gemCount}/${gemTotal})` : "not installed";
  const hookNodePath = rec?.node ?? null;
  const hookNodeMissing = !!(hookNodePath && !fs.existsSync(hookNodePath));
  const buildDiffers = distDir ? !!hooksBuildDiffers(home, distDir) : false;
  return { claude, codex, antigravity, cursor, gemini, opencode, hash, hookNodePath, hookNodeMissing, buildDiffers };
}

function collectWarnings(t: Omit<LocalTopology, "warnings">): TopologyWarning[] {
  const warnings: TopologyWarning[] = [];
  if (t.stores.supervision.overlapsWorkspace) {
    warnings.push({
      code: "supervision_overlaps_workspace",
      level: "fail",
      message: "Supervision directory overlaps workspace home; set ALIGN_SUPERVISION_HOME to a separate directory.",
    });
  }
  if (t.stores.supervision.hasWorkspaceCredentials) {
    warnings.push({
      code: "supervision_contains_credentials",
      level: "fail",
      message: "Supervision directory contains workspace credentials; set ALIGN_SUPERVISION_HOME to a separate directory.",
    });
  }
  if (t.stores.workspace.exists && !t.stores.workspace.modeOk) {
    warnings.push({
      code: "workspace_dir_mode",
      level: "fail",
      message: `Workspace home ${t.stores.workspace.path} has permissions ${(t.stores.workspace.mode ?? 0).toString(8)} (expected 700).`,
      fixable: !t.stores.workspace.isSymlink,
    });
  }
  for (const sf of t.stores.workspace.secretFiles) {
    if (!sf.modeOk) {
      warnings.push({
        code: `workspace_secret_mode_${sf.name}`,
        level: "fail",
        message: `${sf.name} has permissions ${sf.mode.toString(8)} (expected 600).`,
        fixable: true,
      });
    }
  }
  if (t.stores.supervision.exists && !t.stores.supervision.modeOk) {
    warnings.push({
      code: "supervision_dir_mode",
      level: "fail",
      message: `Supervision home ${t.stores.supervision.path} has permissions ${(t.stores.supervision.mode ?? 0).toString(8)} (expected 700).`,
      fixable: !t.stores.supervision.isSymlink,
    });
  }
  if (t.stores.supervision.dbExists && t.stores.supervision.dbMode !== null && !t.stores.supervision.dbModeOk) {
    warnings.push({
      code: "supervision_db_mode",
      level: "fail",
      message: `Supervision database has permissions ${t.stores.supervision.dbMode.toString(8)} (expected 600).`,
      fixable: true,
    });
  }
  if (t.stores.v3.exists && !t.stores.v3.modeOk) {
    warnings.push({
      code: "v3_dir_mode",
      level: "fail",
      message: `v3 vault ${t.stores.v3.path} has permissions ${(t.stores.v3.mode ?? 0).toString(8)} (expected 700).`,
      fixable: !t.stores.v3.isSymlink,
    });
  }
  if (t.stores.v3.stateDbExists && t.stores.v3.stateDbMode !== null && (t.stores.v3.stateDbMode & 0o077) !== 0) {
    warnings.push({
      code: "v3_db_mode",
      level: "fail",
      message: `v3 state.db has permissions ${t.stores.v3.stateDbMode.toString(8)} (expected 600).`,
      fixable: true,
    });
  }
  if (t.stores.v3.keyFileExists && t.stores.v3.keyFileMode !== null && (t.stores.v3.keyFileMode & 0o077) !== 0) {
    const keyLabel = t.v3.provider === "openai" ? "openai.key" : `keys/${t.v3.provider}.key`;
    warnings.push({
      code: "v3_key_mode",
      level: "fail",
      message: `v3 ${keyLabel} has permissions ${t.stores.v3.keyFileMode.toString(8)} (expected 600).`,
      fixable: true,
    });
  }
  if (!t.links.supervisionHomeNoteMatches && t.links.supervisionHomeNoteRaw) {
    warnings.push({
      code: "supervision_home_mismatch",
      level: "warn",
      message: `Workspace supervision-home note points to ${t.links.supervisionHomeNoteRaw}, but active supervision home is ${t.paths.supervisionHome}.`,
      fixable: t.stores.v3.armed && !t.stores.supervision.overlapsWorkspace,
    });
  }
  if (!t.links.relayLinkMatches && t.links.relayLinkWorkspaceHome) {
    warnings.push({
      code: "relay_link_mismatch",
      level: "warn",
      message: `v3/relay.json points to ${t.links.relayLinkWorkspaceHome}, but active workspace home is ${t.paths.workspaceHome}.`,
    });
  }
  if (t.v3.armed && t.v3.unreadableError) {
    warnings.push({
      code: "v3_db_unreadable",
      level: "fail",
      message: `v3 state.db could not be read: ${t.v3.unreadableError}`,
    });
  }
  if (t.v3.armed && !t.v3.setUp) {
    warnings.push({
      code: "v3_armed_not_set_up",
      level: "warn",
      message: "v3 is marked enabled, but state.db is missing. Run `align on`.",
    });
  }
  if (t.v3.armed && t.v3.setUp && !t.v3.enrolled) {
    warnings.push({
      code: "v3_not_enrolled",
      level: "warn",
      message: "v3 approval key is not enrolled. Run `align on`.",
    });
  }
  if (t.v3.armed && t.v3.helperPlatform === "darwin" && !t.v3.helperReady) {
    warnings.push({
      code: "v3_helper_missing",
      level: "warn",
      message: "Touch ID approval helper is missing or not executable. Run `align on`.",
    });
  }
  if (t.v3.armed && t.v3.requiresProviderKey !== false && !t.v3.hasProviderKey) {
    const keyLabel = t.v3.provider === "openai" ? "openai.key" : `keys/${t.v3.provider}.key`;
    warnings.push({
      code: "v3_provider_key_missing",
      level: "warn",
      message: `No v3 provider API key is readable. Run \`align on\` or check ${keyLabel} permissions.`,
    });
  }
  if (t.service.staleSocket) {
    warnings.push({
      code: "stale_socket",
      level: "warn",
      message: `Stale supervision socket at ${t.service.socketPath} (service not responding). Run \`align doctor --fix\`.`,
      fixable: true,
    });
  } else if (!t.service.running && (t.v3.armed || t.stores.supervision.installRecordExists)) {
    warnings.push({
      code: "service_stopped",
      level: "warn",
      message: "Align background service is not running. Start it with `align supervise up`.",
    });
  }
  return warnings;
}

/**
 * Probe the local supervision background service's `/health` endpoint over its Unix socket, or on Windows over its
 * named pipe. Read-only: never creates or deletes the socket file. On Windows there is no file to stat, so the stat
 * gate is skipped for an Align pipe name and the request decides: it runs the D40 proof first (endpoint.ts
 * requestOptions, with timeoutMs for the proof), and a pipe is never reported stale (it is gone when its server
 * closes; a holder that fails the proof is reported as not running, with the reason in `error`).
 */
export async function probeServiceHealth(socketPath: string, timeoutMs = 250, platform: NodeJS.Platform = process.platform): Promise<ServiceHealth> {
  const win32 = platform === "win32";
  const st = win32 ? { exists: isAlignPipe(socketPath), isSocket: isAlignPipe(socketPath) } : statEntry(socketPath);
  const base: ServiceHealth = {
    socketPath,
    socketExists: st.exists,
    staleSocket: false,
    running: false,
    pid: null,
    version: null,
    journalMode: null,
    guardrails: null,
    missionOff: null,
    error: null,
  };
  if (!st.exists || !st.isSocket) return base;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (next: ServiceHealth) => {
      if (settled) return;
      settled = true;
      resolve(next);
    };
    const req = http.request({ ...requestOptions(socketPath, { proofTimeoutMs: timeoutMs }), path: "/health", method: "GET", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body) as {
            ok?: boolean;
            pid?: number;
            version?: string;
            journal_mode?: string;
            guardrails?: boolean;
            mission_off?: string | null;
          };
          if (res.statusCode === 200 && parsed?.ok) {
            finish({
              ...base,
              running: true,
              pid: typeof parsed.pid === "number" ? parsed.pid : null,
              version: typeof parsed.version === "string" ? parsed.version : null,
              journalMode: typeof parsed.journal_mode === "string" ? parsed.journal_mode : null,
              guardrails: typeof parsed.guardrails === "boolean" ? parsed.guardrails : null,
              missionOff: typeof parsed.mission_off === "string" ? parsed.mission_off : null,
            });
            return;
          }
          finish({ ...base, error: `unexpected /health status ${res.statusCode ?? 0}` });
        } catch {
          finish({ ...base, error: "invalid /health JSON response" });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      const code = err?.code;
      const stale = !win32 && (code === "ECONNREFUSED" || code === "ENOENT" || code === "ENOTSOCK");
      finish({ ...base, staleSocket: stale, error: err?.message || String(err) });
    });
    req.end();
  });
}

/**
 * Synchronous, strictly side-effect-free inspection of all 3 Align local state stores.
 * Does not probe the Unix domain socket; call `inspectLocalTopology` for live socket health.
 */
export function inspectLocalTopologySync(env: NodeJS.ProcessEnv = process.env, options: Pick<InspectOptions, "distDir" | "platform"> = {}): LocalTopology {
  const platform = options.platform ?? process.platform;
  const paths = resolvePaths(env);
  const workspaceHome = path.resolve(paths.alignHome);
  const defaultWorkspaceHome = path.resolve(path.join(paths.home, ".align"));

  const supervisionHomeNoteRaw = readRawNote(supervisionHomeNote(workspaceHome));
  let supervisionHome: string;
  let supervisionSource: "env" | "recorded" | "default";
  if (env.ALIGN_SUPERVISION_HOME) {
    supervisionHome = path.resolve(env.ALIGN_SUPERVISION_HOME);
    supervisionSource = "env";
  } else {
    const recorded = recordedSupervisionHome(workspaceHome);
    if (recorded) {
      supervisionHome = path.resolve(recorded);
      supervisionSource = "recorded";
    } else {
      supervisionHome = path.resolve(path.join(paths.home, ".align-local"));
      supervisionSource = "default";
    }
  }

  const v3Source: "env" | "supervision" = env.ALIGN_V3_HOME ? "env" : "supervision";
  const v3Home = env.ALIGN_V3_HOME ? path.resolve(env.ALIGN_V3_HOME) : path.join(supervisionHome, "v3");
  // The socket path on macOS and Linux; on Windows the pipe name made from <home>/ipc-salt (read only, never created).
  const socketPath = ipcEndpoint(supervisionHome, platform);

  // Overlap and credential checks (mirrors supervisionEnv() without throwing).
  const physSup = physicalPath(supervisionHome);
  let overlapsWorkspace = false;
  for (const wsCandidate of [workspaceHome, defaultWorkspaceHome]) {
    const physWs = physicalPath(wsCandidate);
    if (inside(physWs, physSup) || inside(physSup, physWs)) {
      overlapsWorkspace = true;
      break;
    }
  }
  const hasWorkspaceCredentials = WORKSPACE_CREDENTIAL_FILES.some((f) => fs.existsSync(path.join(supervisionHome, f)));

  // Store 1: workspace (~/.align)
  const wsStat = statEntry(workspaceHome);
  const secretFiles: SecretFileStat[] = [];
  for (const file of [layout.deviceSecret(workspaceHome), credentialsFile(workspaceHome), layout.deviceKey(workspaceHome)]) {
    const st = statEntry(file);
    if (!st.exists || st.mode === null) continue;
    secretFiles.push({
      name: path.basename(file),
      path: file,
      mode: st.mode,
      modeOk: !st.isSymlink && st.mode === 0o600,
    });
  }
  const workspaceStore: WorkspaceStoreInspect = {
    path: workspaceHome,
    exists: wsStat.exists && wsStat.isDir,
    isSymlink: wsStat.isSymlink,
    mode: wsStat.mode,
    modeOk: !wsStat.exists || (!wsStat.isSymlink && wsStat.isDir && wsStat.mode !== null && (wsStat.mode & 0o077) === 0),
    secretFiles,
  };

  // Store 2: supervision (~/.align-local)
  const supStat = statEntry(supervisionHome);
  const supDbStat = statEntry(path.join(supervisionHome, "align.db"));
  const supervisionStore: SupervisionStoreInspect = {
    path: supervisionHome,
    exists: supStat.exists && supStat.isDir,
    isSymlink: supStat.isSymlink,
    mode: supStat.mode,
    // Windows: no mode bits, so only the shape is checked here (see InspectOptions.platform).
    modeOk: !supStat.exists || (!supStat.isSymlink && supStat.isDir && (platform === "win32" || (supStat.mode !== null && (supStat.mode & 0o077) === 0))),
    overlapsWorkspace,
    hasWorkspaceCredentials,
    installRecordExists: fs.existsSync(path.join(supervisionHome, "install.json")),
    dbExists: supDbStat.exists && supDbStat.isFile,
    dbMode: supDbStat.mode,
    dbModeOk: platform === "win32" || supDbStat.mode === null || (supDbStat.mode & 0o077) === 0,
  };

  // Store 3: v3 vault (~/.align-local/v3)
  const v3Stat = statEntry(v3Home);
  const v3DbPath = path.join(v3Home, "state.db");
  const v3DbStat = statEntry(v3DbPath);
  // Load active configured provider so key checks inspect the configured provider (openai / anthropic / openai-compatible).
  const v3CfgEnv: NodeJS.ProcessEnv = { ...env, ALIGN_HOME: path.dirname(v3Home) };
  let v3Cfg;
  try {
    v3Cfg = loadV3Config(v3CfgEnv);
  } catch {
    v3Cfg = loadV3Config({ ...v3CfgEnv, ALIGN_PROVIDER: "openai" });
  }
  let activeProvider: ProviderKind = v3Cfg.destination.provider;
  let model = v3Cfg.destination.model;
  if (v3Cfg.home !== v3Home) {
    const saved = readJson<{ provider?: unknown; model?: unknown }>(path.join(v3Home, "config.json"));
    if (saved?.provider === "openai" || saved?.provider === "anthropic" || saved?.provider === "openai-compatible") {
      if (!env.ALIGN_PROVIDER) activeProvider = saved.provider;
    }
    if (!env.ALIGN_OPENAI_MODEL && !env.ALIGN_ANTHROPIC_MODEL && !env.ALIGN_PROVIDER_MODEL && typeof saved?.model === "string" && saved.model) {
      model = saved.model;
    }
  }
  const providerKeyFile = providerKeyPath(v3Home, activeProvider);
  const legacyOpenAiKeyFile = path.join(v3Home, "openai.key");
  const primaryKeyStat = statEntry(providerKeyFile);
  const legacyKeyStat = activeProvider === "openai" ? statEntry(legacyOpenAiKeyFile) : { exists: false, isFile: false, mode: null };
  const v3KeyStat = primaryKeyStat.exists && primaryKeyStat.isFile ? primaryKeyStat : legacyKeyStat;
  const v3Armed = env.ALIGN_V3 === "0" ? false : env.ALIGN_V3 === "1" ? true : fs.existsSync(path.join(v3Home, "enabled"));
  const v3Paused = fs.existsSync(path.join(v3Home, "paused"));
  const keyFromEnv = activeProvider === "anthropic"
    ? !!env.ALIGN_ANTHROPIC_API_KEY?.trim()
    : activeProvider === "openai-compatible"
      ? !!env.ALIGN_PROVIDER_API_KEY?.trim()
      : !!env.ALIGN_OPENAI_API_KEY?.trim();

  const v3Store: V3StoreInspect = {
    path: v3Home,
    exists: v3Stat.exists && v3Stat.isDir,
    isSymlink: v3Stat.isSymlink,
    mode: v3Stat.mode,
    modeOk: !v3Stat.exists || (!v3Stat.isSymlink && v3Stat.isDir && v3Stat.mode !== null && (v3Stat.mode & 0o077) === 0),
    armed: v3Armed,
    paused: v3Paused,
    stateDbExists: v3DbStat.exists && v3DbStat.isFile,
    stateDbMode: v3DbStat.mode,
    keyFileExists: v3KeyStat.exists && v3KeyStat.isFile,
    keyFileMode: v3KeyStat.mode,
    keyFromEnv,
  };

  // Pairing status (read-only)
  const creds = wsStat.exists ? loadCredentials(workspaceHome) : null;
  const me = wsStat.exists ? readJson<MeFile>(layout.me(workspaceHome)) : null;
  const cfg = wsStat.exists ? readJson<Partial<Config>>(layout.config(workspaceHome)) : null;
  const pendingRevokes = wsStat.exists ? loadPendingRevokes(workspaceHome) : [];
  const isSignedIn = !!(creds && !creds.signed_out && creds.refresh_token);
  const pairing: PairingInspect = {
    signedIn: isSignedIn,
    signedOutReason: !isSignedIn && creds?.signed_out_reason ? creds.signed_out_reason : null,
    serverUrl: creds?.server_url || cfg?.server_url || env.ALIGN_SERVER || null,
    deviceId: creds?.device_id || null,
    deviceName: me?.device?.id === creds?.device_id ? me?.device?.name ?? null : null,
    userName: me?.user?.name || creds?.user?.name || null,
    userEmail: me?.user?.email || creds?.user?.email || null,
    workspacesCount: Array.isArray(me?.workspaces) ? me.workspaces.length : 0,
    pendingRevokesCount: pendingRevokes.length,
  };

  // Hooks inspection (read-only)
  const hooks = inspectHooksReadOnly(env, options.distDir);

  // Links between stores
  const relayLink = v3Stat.exists ? readRelayLink(v3Home) : null;
  const relayLinkWorkspaceHome = relayLink?.workspaceHome ?? null;
  const supervisionHomeNoteMatches = !supervisionHomeNoteRaw || physicalPath(supervisionHomeNoteRaw) === physSup;
  const relayLinkMatches = !relayLinkWorkspaceHome || physicalPath(relayLinkWorkspaceHome) === physicalPath(workspaceHome);
  const links: LinksInspect = {
    supervisionHomeNoteRaw,
    supervisionHomeNoteMatches,
    relayLinkWorkspaceHome,
    relayLinkMatches,
  };

  // v3 provider key, helper, sandbox, and read-only SQLite inspection
  let requiresProviderKey = true;
  try {
    requiresProviderKey = createProvider(v3Cfg.destination, { allowLan: v3Cfg.allowLan }).requiresKey;
  } catch {
    requiresProviderKey = true;
  }
  const hasProviderKey = readProviderKey(v3Home, activeProvider, env) !== null;
  const helperPath = path.join(v3Home, "bin", "align-confirm-helper");
  let helperReady = false;
  try {
    fs.accessSync(helperPath, fs.constants.X_OK);
    helperReady = true;
  } catch {
    helperReady = false;
  }

  const dockerPath = findDockerCli(env);
  const dockerHost = findDockerHostForEnv(paths.home, v3Home, env);
  const localHost = hostIsLocal(dockerHost);
  const sandbox: SandboxInspect = {
    runtime: !!(dockerPath && dockerHost && localHost),
    dockerPath,
    dockerHost,
    localHost,
  };

  let schemaVersion: string | null = null;
  let unreadableError: string | null = null;
  let enrolled = false;
  let v3DeviceId: string | null = null;
  let dailySpend: number | null = null;
  let dailyLimit: number | null = null;
  let repoRules = 0;
  let personRules = 0;
  let transfersCount = 0;
  let unread = 0;
  let waitingForYou = 0;
  let inFlightOutbox = 0;

  if (v3Store.stateDbExists) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(v3DbPath, { readOnly: true, timeout: 250 });
      const schemaRow = db.prepare("SELECT value FROM v3_meta WHERE key = 'schema'").get() as { value: string } | undefined;
      schemaVersion = schemaRow?.value ?? null;
      const enrollRow = db.prepare("SELECT device_id FROM v3_enrollment WHERE revoked_at IS NULL LIMIT 1").get() as { device_id: string } | undefined;
      enrolled = !!enrollRow;
      v3DeviceId = enrollRow?.device_id ?? null;

      const today = dayKey(Date.now());
      const spent = spentMicros(db, today);
      dailySpend = Number.isFinite(spent) ? spent : null;
      const limit = dailyLimitMicros(db, v3Cfg, today);
      dailyLimit = Number.isFinite(limit) && limit > 0 ? limit : v3Cfg.limits.dailyMicros;

      // Counted as `align permissions` lists them, not as rows: Align goes by no other ones.
      const rules = listRules(db);
      repoRules = rules.filter(rule => rule.kind === "repo").length;
      personRules = rules.length - repoRules;

      const txRow = db.prepare("SELECT COUNT(*) AS n FROM v3_transfers").get() as { n: number } | undefined;
      transfersCount = Number(txRow?.n) || 0;

      const unreadRow = db.prepare("SELECT COUNT(*) AS n FROM v3_inbox WHERE state = 'received' AND surfaced_at IS NULL").get() as { n: number } | undefined;
      unread = Number(unreadRow?.n) || 0;
      const waitingRow = db.prepare("SELECT COUNT(*) AS n FROM v3_inbox WHERE state = 'waiting'").get() as { n: number } | undefined;
      waitingForYou = Number(waitingRow?.n) || 0;
      const outboxRow = db.prepare("SELECT COUNT(*) AS n FROM v3_outbox WHERE state IN ('pending_consent','accepted','deliverable')").get() as { n: number } | undefined;
      inFlightOutbox = Number(outboxRow?.n) || 0;
    } catch (e) {
      unreadableError = (e as Error).message || String(e);
    } finally {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
    }
  }

  const v3: V3Inspect = {
    armed: v3Armed,
    paused: v3Paused,
    setUp: v3Store.stateDbExists && unreadableError === null,
    schemaVersion,
    unreadableError,
    enrolled,
    deviceId: v3DeviceId,
    provider: activeProvider,
    model,
    hasProviderKey,
    requiresProviderKey,
    helperPath,
    helperReady,
    helperPlatform: process.platform,
    sandbox,
    dailySpendMicros: dailySpend,
    dailyLimitMicros: dailyLimit,
    savedPermissions: repoRules + personRules,
    repoRules,
    personRules,
    transfersCount,
    inbox: {
      linked: relayLinkWorkspaceHome !== null,
      relayWorkspaceHome: relayLinkWorkspaceHome,
      unread,
      waitingForYou,
      inFlightOutbox,
    },
  };

  // A Windows pipe is not a file: "exists" there means the name could be made, and the /health probe decides.
  const sockStat = platform === "win32" ? { exists: isAlignPipe(socketPath), isSocket: isAlignPipe(socketPath) } : statEntry(socketPath);
  const service: ServiceHealth = {
    socketPath,
    socketExists: sockStat.exists && sockStat.isSocket,
    staleSocket: false,
    running: false,
    pid: null,
    version: null,
    journalMode: null,
    guardrails: null,
    missionOff: null,
    error: null,
  };

  const partial: Omit<LocalTopology, "warnings"> = {
    paths: { workspaceHome, supervisionHome, supervisionSource, v3Home, v3Source, socketPath },
    stores: { workspace: workspaceStore, supervision: supervisionStore, v3: v3Store },
    pairing,
    hooks,
    v3,
    links,
    service,
  };

  return { ...partial, warnings: collectWarnings(partial) };
}

/**
 * Full read-only inspection of all 3 local state stores plus optional live `/health` socket probe.
 * Never creates directories, mutates databases, or writes files.
 */
export async function inspectLocalTopology(env: NodeJS.ProcessEnv = process.env, options: InspectOptions = {}): Promise<LocalTopology> {
  const base = inspectLocalTopologySync(env, { distDir: options.distDir, ...(options.platform ? { platform: options.platform } : {}) });
  if (options.probeService === false || !base.service.socketExists) return base;
  const service = await probeServiceHealth(base.paths.socketPath, options.serviceTimeoutMs ?? 250, options.platform);
  const next: Omit<LocalTopology, "warnings"> = { ...base, service };
  return { ...next, warnings: collectWarnings(next) };
}
