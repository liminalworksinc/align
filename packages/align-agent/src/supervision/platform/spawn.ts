// The real spawn seam for the dispatch spawn rung (engine/dispatch.ts SpawnDeps, PR 4 task 7, D38, B9).
//
// A worker is started detached (its own process group on darwin and linux), with an argument vector only and no shell
// on any OS, windowsHide on win32, stdin a pipe that gets the work packet and is closed, stdout and stderr into one 0600
// file in the supervision home (or discarded), and unref() so align-d never waits for it. The worker's environment is
// built by dispatch.ts spawnEnv (no CLAUDECODE or CLAUDE_CODE_ENTRYPOINT).
//
// Outliving align-d, per OS: on darwin launchd stops only align-d's own process group, so the detached worker keeps
// running when the service stops or restarts. On linux a systemd unit stops every process in its control group, and a
// new process group does not leave it; so when align-d runs as a systemd user unit (runsInUserUnit: INVOCATION_ID is
// set, /proc/self/cgroup is under a user@<uid>.service manager, and the user bus socket <XDG_RUNTIME_DIR>/bus exists;
// INVOCATION_ID alone is inherited by every child of any unit, a terminal or a CI runner too) the worker is
// started through `systemd-run --user --scope --collect --quiet -- <harness> ...`, which puts it in a scope of its own
// and then runs the harness in place (same pid, same stdin). Without systemd-run on PATH it starts directly and a
// service restart stops it; align-d's start then finds the worker gone (dispatch.ts reapSpawned). On win32 the worker
// is not in a job object of align-d's and keeps running.
//
// Which program starts: on darwin and linux the first executable file named `claude` or `codex` in an absolute PATH
// folder. On win32 only `<name>.exe`, from the absolute PATH folders read as platform/exec.ts reads them (win32PathOf,
// WIN32_ABS_DIR: never the working folder, "." or a relative entry). A harness installed as a command script (.cmd or
// .bat, the npm install form) is refused with WIN32_SCRIPT_REFUSAL, because Align never starts programs through
// cmd.exe (B9). Folders are walked in PATH order and in each one the .exe is looked for before the scripts, the order
// Windows' default PATHEXT gives.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SpawnDeps, SpawnLaunchOptions } from "../engine/dispatch.ts";
import { nodeGit, nodePorts } from "../engine/lanes.ts";
import { WIN32_ABS_DIR, win32PathOf } from "./exec.ts";

/** B9: the reason a win32 harness installed as a .cmd or .bat is not started. */
export const WIN32_SCRIPT_REFUSAL =
  "This harness is installed as a command script, which Align does not start on Windows. Start a session yourself and the task is delivered to it.";

/** How long launch waits for the child to start (or fail) before it reports a failure. */
export const SPAWN_START_TIMEOUT_MS = 3_000;

export type SpawnFn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface SpawnFs {
  isFile(p: string): boolean;
  isExecutable(p: string): boolean;
}

const realFs: SpawnFs = {
  isFile: (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  isExecutable: (p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

/** The harness CLI for `bin` under `platform` and `env` (header rules). */
export function resolveHarness(bin: "claude" | "codex", env: NodeJS.ProcessEnv, platform: NodeJS.Platform, fsx: SpawnFs = realFs): { file: string } | { refused: string } {
  if (platform === "win32") {
    for (const entry of win32PathOf(env).split(";")) {
      const dir = entry.trim().replace(/^"(.*)"$/, "$1");
      if (!WIN32_ABS_DIR.test(dir)) continue;
      const exe = path.win32.join(dir, `${bin}.exe`);
      if (fsx.isFile(exe)) return { file: exe };
      if (fsx.isFile(path.win32.join(dir, `${bin}.cmd`)) || fsx.isFile(path.win32.join(dir, `${bin}.bat`))) return { refused: WIN32_SCRIPT_REFUSAL };
    }
    return { refused: `${bin === "claude" ? "Claude Code" : "Codex"} (${bin}.exe) was not found on PATH.` };
  }
  for (const dir of String(env.PATH ?? "").split(":")) {
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    const f = path.posix.join(dir, bin);
    if (fsx.isFile(f) && fsx.isExecutable(f)) return { file: f };
  }
  return { refused: `${bin === "claude" ? "Claude Code" : "Codex"} (${bin}) was not found on PATH.` };
}

/**
 * Start one worker (header rules). Resolves { ok: true, pid } once the child started, { ok: false, note } when it
 * could not start or did not within SPAWN_START_TIMEOUT_MS; a child that starts after that limit is stopped at once
 * and never gets the task, so a failure always means no worker runs. Never rejects. `o.onExit` runs once when the
 * child exits.
 */
export function launchDetached(file: string, args: string[], o: SpawnLaunchOptions, spawnFn: SpawnFn = nodeSpawn): Promise<{ ok: boolean; pid: number | null; note: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (r: { ok: boolean; pid: number | null; note: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => settle({ ok: false, pid: null, note: "the program did not start within 3 seconds" }), SPAWN_START_TIMEOUT_MS);
    timer.unref?.();
    let out: number | "ignore" = "ignore";
    try {
      if (o.output) {
        fs.mkdirSync(path.dirname(o.output), { recursive: true, mode: 0o700 });
        out = fs.openSync(o.output, "w", 0o600);
      }
    } catch {
      out = "ignore";
    }
    let child: ChildProcess;
    try {
      child = spawnFn(file, args, {
        cwd: o.cwd, env: o.env, detached: true, shell: false, windowsHide: true, stdio: ["pipe", out, out],
      });
    } catch (err) {
      if (typeof out === "number") fs.closeSync(out);
      settle({ ok: false, pid: null, note: err instanceof Error ? err.message : String(err) });
      return;
    }
    // The child holds its own copy of the output file.
    if (typeof out === "number") {
      try {
        fs.closeSync(out);
      } catch {
        /* already closed */
      }
    }
    let exited = false;
    child.once("error", (err) => settle({ ok: false, pid: null, note: err.message }));
    child.once("spawn", () => {
      child.stdin?.on("error", () => {
        /* the worker ended before reading all of it */
      });
      if (settled) {
        // Started after the time limit, which already reported a failure: the caller moved the task on and freed its
        // lane, so this worker must not run. It gets no task (stdin closed empty) and is stopped.
        child.stdin?.end();
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        return;
      }
      child.stdin?.end(o.input);
      settle({ ok: true, pid: child.pid ?? null, note: "started" });
    });
    child.once("exit", (code) => {
      if (exited) return;
      exited = true;
      try {
        o.onExit?.(code);
      } catch {
        /* the exit handler reports its own failures */
      }
    });
    child.unref();
  });
}

/** The first executable `systemd-run` in an absolute PATH folder (darwin and linux rules of resolveHarness), or null. */
export function resolveSystemdRun(env: NodeJS.ProcessEnv, fsx: SpawnFs = realFs): string | null {
  for (const dir of String(env.PATH ?? "").split(":")) {
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    const f = path.posix.join(dir, "systemd-run");
    if (fsx.isFile(f) && fsx.isExecutable(f)) return f;
  }
  return null;
}

/**
 * The program and argv that start `file args` (pure). With `systemdRun` (linux, align-d running as a systemd unit) the
 * worker runs in its own transient scope, so stopping or restarting align-d's unit does not stop it; otherwise as is.
 */
export function workerArgv(file: string, args: readonly string[], systemdRun: string | null): { file: string; args: string[] } {
  if (!systemdRun) return { file, args: [...args] };
  return { file: systemdRun, args: ["--user", "--scope", "--collect", "--quiet", "--", file, ...args] };
}

/** What runsInUserUnit reads: this process's environment, its cgroup file, and whether a path exists. */
export interface UnitProbe {
  readonly env: NodeJS.ProcessEnv;
  /** The text of /proc/self/cgroup, or null when it cannot be read. */
  cgroup(): string | null;
  exists(p: string): boolean;
}

const realProbe: UnitProbe = {
  env: process.env,
  cgroup: () => {
    try {
      return fs.readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      return null;
    }
  },
  exists: (p) => {
    try {
      fs.statSync(p);
      return true;
    } catch {
      return false;
    }
  },
};

/** A cgroup line of a unit under a user's systemd manager: ".../user@<uid>.service/...". */
const USER_MANAGER_CGROUP = /\/user@\d+\.service\//;

/**
 * Whether this process runs as a unit of the user's systemd manager, so `systemd-run --user --scope` can move a worker
 * out of its control group: INVOCATION_ID is set (systemd sets it for a unit's processes), /proc/self/cgroup names a
 * user@<uid>.service manager, and the user bus socket exists (<XDG_RUNTIME_DIR>/bus, from the worker's environment
 * `workerEnv`, else this process's). INVOCATION_ID alone is not enough: every child of a unit inherits it (a shell in
 * a terminal a unit started, a CI runner's job), and outside a user manager systemd-run --user fails and the worker
 * never starts.
 */
export function runsInUserUnit(workerEnv: NodeJS.ProcessEnv, probe: UnitProbe = realProbe): boolean {
  if (!probe.env.INVOCATION_ID) return false;
  const cgroup = probe.cgroup();
  if (!cgroup || !cgroup.split("\n").some((line) => USER_MANAGER_CGROUP.test(line))) return false;
  const runtime = workerEnv.XDG_RUNTIME_DIR || probe.env.XDG_RUNTIME_DIR;
  return typeof runtime === "string" && path.posix.isAbsolute(runtime) && probe.exists(path.posix.join(runtime, "bus"));
}

/**
 * The real SpawnDeps for `env` (align-d passes its wake environment, which has the usual harness CLI folders).
 * `underSystemd` defaults to whether this process runs as a systemd user unit (runsInUserUnit, linux only).
 */
export function realSpawnDeps(
  env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
  o: { underSystemd?: boolean; fsx?: SpawnFs; spawnFn?: SpawnFn; probe?: UnitProbe } = {},
): SpawnDeps {
  const systemd = platform === "linux" && (o.underSystemd ?? runsInUserUnit(env, o.probe));
  return {
    platform,
    env,
    resolve: (bin) => resolveHarness(bin, env, platform, o.fsx),
    launch: (file, args, lo) => {
      const run = workerArgv(file, args, systemd ? resolveSystemdRun(env, o.fsx) : null);
      return launchDetached(run.file, run.args, lo, o.spawnFn);
    },
    lanes: { git: nodeGit, ports: nodePorts, platform, now: () => Date.now(), env },
  };
}
