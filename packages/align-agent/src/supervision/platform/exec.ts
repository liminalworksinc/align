// Run an outside program and collect what it printed. This is the one subprocess port Mission Control uses off the hook
// path: git for lanes (PR 4 nodeGit), the gh and gcloud ports (PR 5) and the sticky PR comment (PR 6). Hooks never call
// it (D2).
//
// Every call is node's execFile with an argument vector: shell false on every OS, so no argument is ever read by a shell
// (`; echo hacked`, `$(whoami)` and `|` reach the program as plain text); windowsHide true, so no console window opens
// on win32 (B9: darwin and linux use the same call); a time limit that ends the program with SIGKILL; an output limit;
// utf8 text; stdin closed at once, so a program that waits for input cannot hang until the time limit. A caller that
// gives opts.input (the sticky PR comment sends its JSON body this way, so the body never appears in an argument) has
// that text written to stdin before it is closed; every other call closes stdin exactly as before, with nothing written.
//
// Which program starts: on darwin and linux a bare name ("git") is found by execvp in the child's PATH; the working
// folder is searched only when PATH itself names it (".", an empty or a relative entry). On win32 Windows would look in the working folder first, and callers run git with a repository or a
// lane folder as cwd, so a git.exe committed to a repository or written by an agent would run instead of Git. realExec
// therefore turns a bare name into <dir>\<name>.exe from the absolute entries of the child's PATH only (never the
// working folder, "." or a relative entry), and passes that full path to execFile. A command script (.cmd, .bat) is not
// started (B9: Align never starts programs through cmd.exe). A name with a folder in it is used as given.
//
// The promise never rejects. The result says what happened:
//   - exit status n            -> code n (0 is success), timedOut false, overflow false
//   - time limit reached       -> code null, timedOut true
//   - output above maxBuffer   -> code null, overflow true (the program is stopped; stdout and stderr hold what came)
//   - ended by another signal  -> code null, timedOut false, overflow false
//   - program not found        -> code 127, stderr ends with a line naming ENOENT (or ENOTDIR; on win32 also when no
//                                 PATH folder holds <name>.exe). Same code as an
//                                 unscripted call to fakeExec (test/supervision/mc-support/fixtures.ts), so a port
//                                 maps "127" to not_installed (PR 5) the same way under the fake and for real.
//   - program could not start  -> code 126 and a stderr line naming the reason: not executable (EACCES), a win32
//                                 command script node refuses without a shell (EINVAL) or realExec refuses on win32,
//                                 an argument node rejects, a
//                                 time or output limit that is not a positive number, or a working folder (opts.cwd)
//                                 that is not a folder. The working folder is checked first because node reports a
//                                 missing one as ENOENT on the program, which would read as "not installed".
//
// Environment: opts.env is the child's whole environment, never merged with anything. The env given to realExec is
// used only when opts.env has no keys at all ({}), so a caller that builds no env still runs with the one the port was
// made with. A caller that wants both merges them itself.
//
// Nothing here touches the OS at import time (B9); the folder check and the child start happen inside a call.
import { execFile as nodeExecFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** What a caller sets for one run. timeoutMs and maxBuffer are required; there is no unlimited run. */
export interface ExecOpts {
  timeoutMs: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** Text written to the program's stdin before it is closed (utf8). Absent: nothing is written. */
  input?: string;
}

/** The outcome of one run (see the file header for each case). */
export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  overflow: boolean;
}

/** Run file with args. Never rejects. Same shape as fakeExec in the test fixtures and the PR 5 ports' ExecPort. */
export type ExecPort = (file: string, args: string[], opts: ExecOpts) => Promise<ExecResult>;

/** The options realExec hands to execFile. Fixed values are typed as literals so a test of the call can see them. */
export interface ExecFileOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  encoding: "utf8";
  timeout: number;
  killSignal: "SIGKILL";
  maxBuffer: number;
  shell: false;
  windowsHide: true;
}

/** The error execFile passes its callback: a number code is an exit status, a string code a start failure. */
export type ExecFileError = Error & { code?: unknown; killed?: boolean; signal?: unknown };

/** The part of a child process realExec touches (its stdin, to write opts.input when given and close it). */
export interface ExecChild {
  stdin?: { on(event: "error", listener: () => void): unknown; end(chunk?: string): unknown } | null;
}

/** The execFile realExec calls. A test passes a fake to see the options or to replay an error shape. */
export type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: ExecFileError | null, stdout: string, stderr: string) => void,
) => ExecChild | void;

export interface ExecDeps {
  /** Default node:child_process execFile. */
  execFile?: ExecFileFn;
  /** Default: fs.statSync(p).isDirectory(), false when it throws. */
  isDirectory?: (p: string) => boolean;
  /** Default process.platform. On win32 a bare program name is looked up in PATH (see the file header). */
  platform?: NodeJS.Platform;
  /** Default: fs.statSync(p).isFile(), false when it throws. Used for the win32 PATH lookup. */
  isFile?: (p: string) => boolean;
}

const NOT_FOUND = 127;
const CANNOT_START = 126;
/** setTimeout's largest delay; a longer limit is the same as this one. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const MAXBUFFER_CODE = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

const defaultExecFile: ExecFileFn = (file, args, options, callback) =>
  nodeExecFile(file, args, options, (error, stdout, stderr) => callback(error as ExecFileError | null, String(stdout ?? ""), String(stderr ?? "")));

function defaultIsDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The PATH the child gets on win32, whose variable names ignore case. When env holds more than one spelling (Path and
 * PATH), Node keeps only the first in sorted order (child_process normalizeSpawnArguments: sort the keys, keep the first
 * per upper-case name, then drop undefined values), so the lookup here reads that same one. Reading another spelling
 * would pick a git.exe from folders the child never sees.
 */
export function win32PathOf(env: NodeJS.ProcessEnv): string {
  const keys: string[] = [];
  for (const k in env) if (k.toUpperCase() === "PATH") keys.push(k);
  if (!keys.length) return "";
  const v = env[keys.sort()[0]];
  return v === undefined ? "" : String(v);
}

/** An absolute win32 folder: a drive root (C:\ or C:/) or a UNC share (\\server\share). Never "", "." or a relative one. */
export const WIN32_ABS_DIR = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;

/**
 * The program win32 should start for `file`: a name with a folder in it as given; otherwise <name>.exe (or the name, when
 * it already ends in .exe) in the first absolute PATH folder that holds it. "missing" when none does; "script" for a
 * .cmd or .bat name, which needs cmd.exe.
 */
function win32Program(file: string, env: NodeJS.ProcessEnv, isFile: (p: string) => boolean): { file: string } | "missing" | "script" {
  if (/[\\/:]/.test(file)) return { file };
  if (/\.(cmd|bat)$/i.test(file)) return "script";
  const name = /\.exe$/i.test(file) ? file : `${file}.exe`;
  for (const entry of win32PathOf(env).split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!WIN32_ABS_DIR.test(dir)) continue;
    const candidate = path.win32.join(dir, name);
    if (isFile(candidate)) return { file: candidate };
  }
  return "missing";
}

/** Always the same five keys in the same order, whatever happened. */
function result(code: number | null, stdout: string, stderr: string, timedOut: boolean, overflow: boolean): ExecResult {
  return { code, stdout, stderr, timedOut, overflow };
}

/** The program never ran: 127 when it was not found, else 126. The reason is one stderr line after what came before. */
function startFailure(file: string, reason: string, stdout = "", stderr = ""): ExecResult {
  const notFound = reason === "ENOENT" || reason === "ENOTDIR";
  const what = notFound ? "program not found" : "program could not be started";
  const sep = stderr && !stderr.endsWith("\n") ? "\n" : "";
  return result(notFound ? NOT_FOUND : CANNOT_START, stdout, `${stderr}${sep}exec: ${file}: ${reason} (${what})\n`, false, false);
}

/** Map execFile's callback arguments onto an ExecResult (cases in the file header). */
function classify(file: string, error: ExecFileError | null, stdout: string, stderr: string): ExecResult {
  if (!error) return result(0, stdout, stderr, false, false);
  // Checked first: node stops the program after an overflow, and that error carries no exit status of its own.
  if (error.code === MAXBUFFER_CODE) return result(null, stdout, stderr, false, true);
  // A string code is a start failure (ENOENT, EACCES, EINVAL, ...); the program never ran.
  if (typeof error.code === "string") return startFailure(file, error.code, stdout, stderr);
  // killed is set only when execFile itself stopped the program, and with no overflow that is the time limit.
  if (error.killed === true) return result(null, stdout, stderr, true, false);
  if (typeof error.code === "number" && Number.isInteger(error.code)) return result(error.code, stdout, stderr, false, false);
  // Ended by a signal it was not sent by us (an outside kill, a crash).
  return result(null, stdout, stderr, false, false);
}

/** A reason the call cannot start, checked before anything runs, or null. */
function badCall(file: unknown, args: unknown, opts: Partial<ExecOpts> | null | undefined): string | null {
  if (typeof file !== "string" || file === "") return "no program named";
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return "arguments must be text";
  if (!opts || typeof opts !== "object") return "no options given";
  if (typeof opts.timeoutMs !== "number" || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) return "timeoutMs must be a positive number";
  if (typeof opts.maxBuffer !== "number" || !Number.isFinite(opts.maxBuffer) || opts.maxBuffer <= 0) return "maxBuffer must be a positive number";
  if (opts.env != null && typeof opts.env !== "object") return "env must be an object";
  if (opts.cwd !== undefined && (typeof opts.cwd !== "string" || opts.cwd === "")) return "cwd must be a folder path";
  if (opts.input !== undefined && typeof opts.input !== "string") return "input must be text";
  return null;
}

/**
 * The real ExecPort. `env` is the fallback environment, used only for a call whose opts.env is empty (see the file
 * header); `deps` replaces execFile, the folder and file checks, or the platform in tests.
 */
export function realExec(env: NodeJS.ProcessEnv, deps: ExecDeps = {}): ExecPort {
  const execFile = deps.execFile ?? defaultExecFile;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const isFile = deps.isFile ?? defaultIsFile;
  const platform = deps.platform ?? process.platform;
  return (file, args, opts) =>
    new Promise<ExecResult>((resolve) => {
      let settled = false;
      const done = (r: ExecResult): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      try {
        const bad = badCall(file, args, opts);
        if (bad) return done(startFailure(String(file), bad));
        if (opts.cwd !== undefined && !isDirectory(opts.cwd)) return done(startFailure(file, `working folder ${opts.cwd} is not a folder`));
        const childEnv = opts.env && Object.keys(opts.env).length > 0 ? opts.env : env;
        let program = file;
        if (platform === "win32") {
          const found = win32Program(file, childEnv, isFile);
          if (found === "missing") return done(startFailure(file, "ENOENT"));
          if (found === "script") return done(startFailure(file, "a command script, which Align does not start on Windows"));
          program = found.file;
        }
        const options: ExecFileOptions = {
          env: childEnv,
          encoding: "utf8",
          timeout: Math.min(Math.ceil(opts.timeoutMs), MAX_TIMEOUT_MS),
          killSignal: "SIGKILL",
          maxBuffer: Math.ceil(opts.maxBuffer),
          shell: false,
          windowsHide: true,
        };
        if (opts.cwd !== undefined) options.cwd = opts.cwd;
        const child = execFile(program, [...args], options, (error, stdout, stderr) => done(classify(file, error, stdout ?? "", stderr ?? "")));
        // Close the program's input so a prompt fails instead of waiting. Only a caller's opts.input is ever written
        // first; a program that exits before reading it raises EPIPE on stdin, which the listener swallows (the exit
        // status still decides the result).
        if (child && child.stdin) {
          child.stdin.on("error", () => {});
          if (typeof opts.input === "string") child.stdin.end(opts.input);
          else child.stdin.end();
        }
      } catch (err) {
        // execFile throws for arguments node rejects (a NUL byte, say); the call still resolves.
        const code = (err as { code?: unknown } | null)?.code;
        done(startFailure(String(file), typeof code === "string" && code ? code : "start failed"));
      }
    });
}
