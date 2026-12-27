// Scoped DevTools lane wiring (`--with chrome-devtools`) and read-only `claude-devtools` detection.
//
// Security invariants:
//   - Per-lane MCP config lives at `<home>/runtime/<lane_id>/mcp.json` (mode 0600, parent folders 0700).
//   - `lane_id` is strictly validated and every directory/file is checked for symlinks and realpath containment inside
//     `<home>/runtime/`.
//   - `chrome-devtools-mcp` is always bound to an isolated `--user-data-dir=<home>/runtime/<lane_id>/chrome-profile`
//     directory so a lane never touches the user's personal Chrome profile or authenticated cookies.
//   - `detectClaudeDevtools` only inspects PATH and standard install locations read-only; it NEVER spawns or executes
//     `claude-devtools` or any browser binary.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHome, lockFile } from "../paths.ts";

/**
 * Strict lane identifier pattern for filesystem paths under `<home>/runtime/<lane_id>` and `<home>/evidence/<lane_id>.*`.
 * Matches live lane ids (`ln_<name>`), retired lane ids (`ln_<name>.<ts36>`), and safe alphanumeric lane slugs while
 * rejecting path separators, `..`, leading dots/hyphens, percent encodings, whitespace, and control characters.
 */
export const SAFE_LANE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9]{1,12})?$/;

/** Windows reserved device basenames (case-insensitive) refused as path segments on every platform. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Validate a lane identifier for safe single-segment path construction. */
export function isSafeLaneId(laneId: unknown): laneId is string {
  if (typeof laneId !== "string" || !SAFE_LANE_ID.test(laneId)) return false;
  if (laneId.includes("..") || RESERVED_NAME.test(laneId)) return false;
  return true;
}

/** Validate and return a sanitized lane_id, or throw a plain Error. */
export function assertSafeLaneId(laneId: unknown): string {
  if (!isSafeLaneId(laneId)) {
    throw new Error("Invalid lane_id: use letters, digits, underscores, or hyphens without path separators or traversal segments.");
  }
  return laneId;
}

export interface WriteLaneDevtoolsMcpOptions {
  /** Dev server port allocated to this lane (1024..65535, never 3100). Exposed as `env.ALIGN_LANE_PORT`. */
  port?: number | null;
  /** Target OS platform for permission locking (default `process.platform`). */
  platform?: NodeJS.Platform;
  /** Harness name passed to `align supervise mcp-stdio --harness <h>` (default `"claude-code"`). */
  harness?: string;
  /** Optional MCP profile (`"mission"` or `null`). */
  profile?: "mission" | null;
  /** Optional Node executable path when invoking a specific CLI script instead of `align` on PATH. */
  nodePath?: string | null;
  /** Optional path to the Align CLI script; paired with `nodePath` (default `process.execPath`). */
  cliPath?: string | null;
  /** Optional `chrome-devtools-mcp` npm package specifier (default `"chrome-devtools-mcp@latest"`). */
  devtoolsPackage?: string;
  /** Optional headless browser mode for `chrome-devtools-mcp`. */
  headless?: boolean;
}

export interface LaneDevtoolsMcpResult {
  readonly mcpConfigPath: string;
  readonly profileDir: string;
  readonly env: Readonly<Record<string, string>>;
}

const SAFE_PKG_RE = /^[@A-Za-z0-9][A-Za-z0-9._/@-]{0,120}$/;
const SAFE_HARNESS_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isContained(parentReal: string, childReal: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string): string => (platform === "win32" || platform === "darwin" ? p.toLowerCase() : p);
  const base = norm(parentReal);
  const target = norm(childReal);
  const sep = base.endsWith(path.sep) ? "" : path.sep;
  return target.startsWith(`${base}${sep}`);
}

function ensureRealPrivateDir(dir: string, label: string, platform: NodeJS.Platform): string {
  const before = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (before && (!before.isDirectory() || before.isSymbolicLink())) {
    throw new Error(`Refusing ${label} path: expected a private directory, not a symlink or file.`);
  }
  ensureHome(dir, platform);
  const after = fs.lstatSync(dir);
  if (!after.isDirectory() || after.isSymbolicLink()) {
    throw new Error(`Refusing ${label} path: expected a private directory, not a symlink.`);
  }
  return fs.realpathSync(dir);
}

/**
 * Write a private per-lane MCP config at `<home>/runtime/<lane_id>/mcp.json` (mode 0600) registering
 * `align-supervise` plus `chrome-devtools-mcp` pinned to an isolated user-data dir at
 * `<home>/runtime/<lane_id>/chrome-profile` (never the user's personal Chrome profile or cookies).
 */
export function writeLaneDevtoolsMcpConfig(
  home: string,
  laneId: string,
  opts: WriteLaneDevtoolsMcpOptions = {},
): LaneDevtoolsMcpResult {
  if (typeof home !== "string" || !home.trim() || home.includes("\0")) {
    throw new Error("A supervision home folder path is required.");
  }
  const safeLane = assertSafeLaneId(laneId);
  const platform = opts.platform ?? process.platform;

  let port: number | null = null;
  if (opts.port !== undefined && opts.port !== null) {
    if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535 || opts.port === 3100) {
      throw new Error("Lane port must be an integer between 1024 and 65535 (excluding reserved port 3100).");
    }
    port = opts.port;
  }

  const harness = typeof opts.harness === "string" && SAFE_HARNESS_RE.test(opts.harness) ? opts.harness : "claude-code";
  const devtoolsPkg = opts.devtoolsPackage ?? "chrome-devtools-mcp@latest";
  if (typeof devtoolsPkg !== "string" || devtoolsPkg.startsWith("-") || !SAFE_PKG_RE.test(devtoolsPkg) || devtoolsPkg.includes("..")) {
    throw new Error("Invalid chrome-devtools-mcp package specifier.");
  }

  const resolvedHome = path.resolve(home);
  const homeReal = ensureRealPrivateDir(resolvedHome, "supervision home", platform);
  const runtimeDir = path.join(homeReal, "runtime");
  const runtimeReal = ensureRealPrivateDir(runtimeDir, "runtime", platform);
  if (!isContained(homeReal, runtimeReal, platform)) {
    throw new Error("Runtime directory escaped supervision home.");
  }

  const laneDir = path.join(runtimeReal, safeLane);
  if (path.dirname(laneDir) !== runtimeReal) {
    throw new Error("Lane runtime path escaped runtime directory.");
  }
  const laneReal = ensureRealPrivateDir(laneDir, "lane runtime", platform);
  if (!isContained(runtimeReal, laneReal, platform)) {
    throw new Error("Lane runtime directory escaped runtime root.");
  }

  const profileDir = path.join(laneReal, "chrome-profile");
  const profileReal = ensureRealPrivateDir(profileDir, "chrome profile", platform);
  if (!isContained(laneReal, profileReal, platform)) {
    throw new Error("Chrome profile directory escaped lane runtime directory.");
  }

  const mcpConfigPath = path.join(laneReal, "mcp.json");
  const existingCfg = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
  if (existingCfg && (!existingCfg.isFile() || existingCfg.isSymbolicLink())) {
    throw new Error("Refusing to write mcp.json: path is a symlink or directory.");
  }

  const alignArgs = [
    "supervise",
    "mcp-stdio",
    "--harness",
    harness,
    ...(opts.profile === "mission" ? ["--profile", "mission"] : []),
    "--home",
    homeReal,
  ];
  const useCliScript = typeof opts.cliPath === "string" && opts.cliPath.trim().length > 0;
  const alignCommand = useCliScript ? (opts.nodePath?.trim() || process.execPath) : "align";
  const alignFinalArgs = useCliScript ? [opts.cliPath!.trim(), ...alignArgs] : alignArgs;

  const devtoolsArgs = [
    "-y",
    devtoolsPkg,
    `--user-data-dir=${profileReal}`,
    ...(opts.headless === true ? ["--headless"] : []),
  ];

  const config = {
    mcpServers: {
      "align-supervise": {
        type: "stdio",
        command: alignCommand,
        args: alignFinalArgs,
      },
      "chrome-devtools": {
        type: "stdio",
        command: "npx",
        args: devtoolsArgs,
      },
    },
  };

  const tmpFile = path.join(laneReal, `.mcp-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    lockFile(tmpFile, platform);
    const destStat = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
    if (destStat && destStat.isSymbolicLink()) {
      throw new Error("Refusing to overwrite symlinked mcp.json.");
    }
    fs.renameSync(tmpFile, mcpConfigPath);
    lockFile(mcpConfigPath, platform);
  } catch (err) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* cleaned up */
    }
    throw err;
  }

  const finalReal = fs.realpathSync(mcpConfigPath);
  if (!isContained(laneReal, finalReal, platform)) {
    throw new Error("Written mcp.json escaped lane runtime directory.");
  }

  const env: Record<string, string> = {};
  if (port !== null) env.ALIGN_LANE_PORT = String(port);

  return {
    mcpConfigPath: finalReal,
    profileDir: profileReal,
    env: Object.freeze(env),
  };
}

// ---- Read-only `claude-devtools` detection --------------------------------------------------------------------------

export interface ClaudeDevtoolsDetection {
  readonly installed: boolean;
  readonly path: string | null;
  readonly source: "path" | "app" | null;
}

export interface DetectClaudeDevtoolsDeps {
  statSync?: (p: string) => { isFile(): boolean; isDirectory(): boolean; mode: number } | null;
}

function defaultStat(p: string): { isFile(): boolean; isDirectory(): boolean; mode: number } | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function isRunnableFile(st: { isFile(): boolean; mode: number } | null, platform: NodeJS.Platform): boolean {
  if (!st || !st.isFile()) return false;
  if (platform === "win32") return true;
  return (st.mode & 0o111) !== 0;
}

/**
 * Read-only check for whether `claude-devtools` is installed locally on PATH or standard OS application locations.
 * Never spawns or executes `claude-devtools`.
 */
export function detectClaudeDevtools(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: DetectClaudeDevtoolsDeps = {},
): ClaudeDevtoolsDetection {
  const stat = deps.statSync ?? defaultStat;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const rawPath = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  const binNames = platform === "win32" ? ["claude-devtools.exe", "claude-devtools.cmd", "claude-devtools.bat"] : ["claude-devtools"];

  if (rawPath) {
    const dirs = rawPath.split(sep).map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
    for (const dir of dirs) {
      for (const name of binNames) {
        const candidate = pathApi.join(dir, name);
        if (isRunnableFile(stat(candidate), platform)) {
          return { installed: true, path: candidate, source: "path" };
        }
      }
    }
  }

  const home = env.HOME || env.USERPROFILE || (deps.statSync ? "" : os.homedir());
  if (platform === "darwin") {
    const apps = [
      "/Applications/Claude DevTools.app",
      "/Applications/claude-devtools.app",
      ...(home ? [pathApi.join(home, "Applications", "Claude DevTools.app"), pathApi.join(home, "Applications", "claude-devtools.app")] : []),
    ];
    for (const app of apps) {
      const st = stat(app);
      if (st && st.isDirectory()) return { installed: true, path: app, source: "app" };
    }
    if (home) {
      const localBin = pathApi.join(home, ".local", "bin", "claude-devtools");
      if (isRunnableFile(stat(localBin), platform)) return { installed: true, path: localBin, source: "app" };
    }
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (home ? pathApi.join(home, "AppData", "Local") : "");
    const appData = env.APPDATA || (home ? pathApi.join(home, "AppData", "Roaming") : "");
    const candidates = [
      ...(localAppData
        ? [
            pathApi.join(localAppData, "Programs", "claude-devtools", "claude-devtools.exe"),
            pathApi.join(localAppData, "Programs", "Claude DevTools", "Claude DevTools.exe"),
          ]
        : []),
      ...(appData ? [pathApi.join(appData, "npm", "claude-devtools.cmd"), pathApi.join(appData, "npm", "claude-devtools.exe")] : []),
    ];
    for (const c of candidates) {
      if (isRunnableFile(stat(c), platform)) return { installed: true, path: c, source: "app" };
    }
  } else {
    const candidates = [
      "/usr/local/bin/claude-devtools",
      "/usr/bin/claude-devtools",
      ...(home ? [pathApi.join(home, ".local", "bin", "claude-devtools"), pathApi.join(home, ".npm-global", "bin", "claude-devtools")] : []),
    ];
    for (const c of candidates) {
      if (isRunnableFile(stat(c), platform)) return { installed: true, path: c, source: "app" };
    }
  }

  return { installed: false, path: null, source: null };
}
