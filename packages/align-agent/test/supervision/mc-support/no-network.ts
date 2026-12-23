// Mission Control test guard (D39). Every repo, mission, person and payload in Mission Control tests is SYNTHETIC; this
// module makes sure none of it can reach the network or a real outside program. Every test/supervision/mc-*.test.ts
// and test/mc-*.test.ts imports it first (mc-test-guard.test.ts checks that).
//
// On import it:
//   1. Loads ./no-egress.mjs into this process: net, tls and dns refuse every destination but a Unix socket, a local
//      pipe, 127.0.0.1, ::1 and localhost.
//   2. Replaces globalThis.fetch and globalThis.WebSocket with functions that always throw. In-process tests use fakes
//      or http.request (test/supervision/helpers.ts request) for local servers.
//   3. Adds `--import <this folder>/no-egress.mjs` to process.env.NODE_OPTIONS (keeping what was there), so every Node
//      program a test starts carries the same destination check. In a child, fetch and WebSocket still reach local
//      URLs (the CLI talks to local test servers); anything else throws.
//   4. Puts <this folder>/shims first on process.env.PATH. The shims stand in for gh, gcloud, codex, claude, osascript,
//      notify-send, powershell, schtasks, launchctl, systemctl, systemd-run, swift and codesign (the approval window build): each
//      records that it ran and exits 97, so a program that is found on PATH is never the real one. A test that wants
//      its own fake puts its folder before the shims; mcChildEnv keeps that. A shim cannot stand in for a program
//      started by an absolute path. The product starts two that way: the macOS notifier (/usr/bin/osascript) and
//      Windows PowerShell (src/supervision/platform/notify.ts). no-egress.mjs refuses those two in child_process
//      before they start and writes them to the same marker file, in this process and in every Node child. Code that
//      builds its own PATH for a child (engine/wake.ts withWakePath) keeps the caller's PATH first, so give it an
//      env that went through mcChildEnv; an env with no PATH at all would find a real codex or claude in the usual
//      install folders.
//   5. Names a shim marker file for this process in ALIGN_MC_SHIM_MARKER (an `align-mc-shim-<pid>-<hex>.log` file in
//      the OS temp folder). A shim appends "<name> <args>" to that file. When this process exits and the marker holds
//      any line, the test file fails and the lines are printed (like test/hermetic.ts does for the real home). A test
//      can check sooner with assertNoShimRun(). A shim started without the variable writes to
//      ${TMPDIR:-/tmp}/align-mc-shim-unscoped.log, which no test reads; pass env through mcChildEnv so that never happens.
//
// Tests that pass their own env object to a child process (spawn, spawnSync, execFile, runCli, runCliAsPerson) must
// pass it through mcChildEnv(env), which merges NODE_OPTIONS, PATH and the marker variable into it.
//
// The shims are POSIX shell scripts. Windows has no CI runner (win32 is covered by fakes only), so on win32 only the
// in-process stubs and NODE_OPTIONS apply.
import "./no-egress.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 0. Refuse to run against the real home. Mission Control tests build fixture repositories and ledgers under
// os.homedir() (for example ~/code/relay-refactor-N), which is only safe when test/hermetic.ts has pointed HOME at a
// new temporary folder. A plain `node --test <file>` would write them into the person's own home, so fail first.
{
  const real = fs.realpathSync(os.userInfo().homedir);
  const now = (() => { try { return fs.realpathSync(os.homedir()); } catch { return os.homedir(); } })();
  if (now === real) {
    throw new Error("Mission Control tests must run with the hermetic home: node --import ./test/hermetic.ts --test <file> (HOME is still the real home folder).");
  }
}

export const SUPPORT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const EGRESS_FILE = path.join(SUPPORT_DIR, "no-egress.mjs");
export const SHIMS_DIR = path.join(SUPPORT_DIR, "shims");
export const SHIM_NAMES = ["gh", "gcloud", "codex", "claude", "osascript", "notify-send", "powershell", "schtasks", "launchctl", "systemctl", "systemd-run", "swift", "codesign"] as const;
export const SHIM_EXIT_CODE = 97;
export const SHIM_MARKER_ENV = "ALIGN_MC_SHIM_MARKER";

/** The NODE_OPTIONS entry that loads the destination check. A file URL on win32, where a bare drive path is not a valid specifier. */
const egressSpecifier = process.platform === "win32" ? pathToFileURL(EGRESS_FILE).href : EGRESS_FILE;
export const EGRESS_IMPORT = `--import ${/\s/.test(egressSpecifier) ? `"${egressSpecifier}"` : egressSpecifier}`;

// 2. In-process network stubs.
function refuse(what: string): never {
  const err = new Error(`Align test network guard: ${what} is not available in Mission Control tests. Use a fake or a local server.`) as NodeJS.ErrnoException;
  err.code = "ERR_ALIGN_TEST_NETWORK";
  throw err;
}
globalThis.fetch = ((..._args: unknown[]) => refuse("fetch")) as unknown as typeof fetch;
globalThis.WebSocket = function WebSocket(..._args: unknown[]) {
  refuse("WebSocket");
} as unknown as typeof WebSocket;

/** NODE_OPTIONS with the destination check added once; an existing value (another --import, a flag) is kept. */
export function withEgressOption(existing: string | undefined): string {
  const cur = (existing ?? "").trim();
  if (cur.includes(egressSpecifier)) return cur;
  return cur ? `${cur} ${EGRESS_IMPORT}` : EGRESS_IMPORT;
}

/** PATH with the shims first, unless they are already on it (a test may have put its own fake before them). */
export function withShimsPath(existing: string | undefined): string {
  const parts = (existing ?? "").split(path.delimiter).filter((p) => p !== "");
  if (parts.some((p) => path.resolve(p) === SHIMS_DIR)) return parts.join(path.delimiter);
  return [SHIMS_DIR, ...parts].join(path.delimiter);
}

/** The env key that holds PATH (Windows spells it Path; its env ignores case, a plain object does not). */
function pathKeyIn(env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "PATH";
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
}

// 4. The shims must be executable. Files written by an editor have no exec bit, so restore it here as a fallback.
if (process.platform !== "win32") {
  for (const name of SHIM_NAMES) {
    const file = path.join(SHIMS_DIR, name);
    try {
      if ((fs.statSync(file).mode & 0o111) !== 0o111) fs.chmodSync(file, 0o755);
    } catch {
      /* a missing shim is reported by mc-test-guard.test.ts */
    }
  }
}

// 5. This process's shim marker.
const inheritedMarker = process.env[SHIM_MARKER_ENV];
const markerFile = inheritedMarker || path.join(fs.realpathSync(os.tmpdir()), `align-mc-shim-${process.pid}-${crypto.randomBytes(4).toString("hex")}.log`);
const ownsMarker = !inheritedMarker;
process.env[SHIM_MARKER_ENV] = markerFile;

// 3 and 4 for children that inherit process.env.
process.env.NODE_OPTIONS = withEgressOption(process.env.NODE_OPTIONS);
process.env[pathKeyIn(process.env)] = withShimsPath(process.env[pathKeyIn(process.env)]);

/**
 * The env to give any child process: the caller's env (default process.env) with the destination check in
 * NODE_OPTIONS, the shims on PATH, and this process's shim marker unless the caller named its own.
 */
export function mcChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  out.NODE_OPTIONS = withEgressOption(env.NODE_OPTIONS);
  const key = pathKeyIn(out);
  out[key] = withShimsPath(out[key] ?? process.env[pathKeyIn(process.env)]);
  if (!out[SHIM_MARKER_ENV]) out[SHIM_MARKER_ENV] = markerFile;
  return out;
}

/** This process's shim marker file. */
export function shimMarkerFile(): string {
  return markerFile;
}

/** The lines shims wrote to a marker file ("<name> <args>"); empty when none ran. */
export function shimRuns(file: string = markerFile): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  } catch {
    return [];
  }
}

/** Throws when any shim ran (that is, a test reached for a real gh, claude, osascript, ...). */
export function assertNoShimRun(file: string = markerFile): void {
  const runs = shimRuns(file);
  if (runs.length) {
    throw new Error(`A Mission Control test ran an outside program that tests must not run:\n${runs.map((r) => `  ${r}`).join("\n")}\nGive the code under test a fake instead.`);
  }
}

/** Forget earlier shim runs (for a test that ran a shim on purpose with this process's marker). */
export function clearShimRuns(file: string = markerFile): void {
  fs.rmSync(file, { force: true });
}

process.on("exit", () => {
  if (!ownsMarker) return;
  const runs = shimRuns();
  try {
    fs.rmSync(markerFile, { force: true });
  } catch {
    /* a leftover marker file in the temp folder is harmless */
  }
  if (!runs.length) return;
  process.stderr.write(`\nThis test file ran outside programs through the Mission Control test shims, which tests must never do:\n${runs.map((r) => `  ${r}`).join("\n")}\n`);
  if (!process.exitCode) process.exitCode = 1;
});
