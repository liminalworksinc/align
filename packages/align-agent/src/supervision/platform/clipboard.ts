// Clipboard adapter (B9, D16): copy text to the system clipboard with the platform's own tool, for `align handoff
// --copy`. The text always goes to the tool on stdin, never into its arguments, so nothing in it can become an option
// or show up in a process list. A pure factory: nothing runs at import, and the program lookup and the runner are
// injectable, so tests build adapters for darwin, linux, WSL and win32 on any host and never start a real program.
//
//   darwin  pbcopy (LC_CTYPE=UTF-8, so text that is not ASCII is copied as written)
//   linux   the programs found on PATH of wl-copy, xclip -selection clipboard, xsel --clipboard --input (and clip.exe
//           under WSL), in the order the session suggests: a Wayland session (WAYLAND_DISPLAY) tries wl-copy first, an
//           X11 session (DISPLAY only) tries xclip and xsel first, and WSL with neither tries clip.exe first. When one
//           fails the next is tried, so a program installed for the other display server cannot stop the copy.
//   win32   clip.exe from System32 by its full path (systemProgramPath, as Align starts every Windows system
//           program), given UTF-16 with a byte order mark, the form it reads as Unicode. PATH is asked only when
//           System32 holds none, so a clip.exe planted in a folder on PATH is not run in its place.
//
// A PATH search reads only full folder paths: an empty or relative entry ("." or "bin") would find a program in
// whatever folder the command runs in, such as a repository an agent wrote.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WIN32_ABS_DIR } from "./exec.ts";
import { systemProgramPath } from "./perms.ts";

/** What one copy did; note is a plain sentence fragment when ok is false ("" when it worked). */
export interface CopyResult {
  ok: boolean;
  note: string;
}

export interface ClipboardAdapter {
  /** The program that copies, as a person knows it ("pbcopy", "xclip", "clip.exe"). */
  readonly name: string;
  copy(text: string): Promise<CopyResult>;
}

/**
 * Start `cmd` with `args` (argv only, never a shell), write `input` to its stdin and close it. `env` holds the
 * variables to set on top of the caller's environment. Resolves with the exit code, or null and an error when the
 * program could not be started or did not finish in time.
 */
export type CopyRunner = (cmd: string, args: readonly string[], input: Buffer, env: Readonly<Record<string, string>>) => Promise<{ code: number | null; error?: string }>;

export interface ClipboardDeps {
  /** The full path of a program found on PATH, or null (default: a search of env.PATH, and PATHEXT on win32). */
  which?: (name: string) => string | null;
  /** Whether this Linux is WSL (default: WSL_DISTRO_NAME or WSL_INTEROP set, or "microsoft" in the kernel release). */
  wsl?: boolean;
  /** Whether a file exists, for the System32 clip.exe on win32 (default fs.existsSync). */
  exists?: (file: string) => boolean;
}

/** Longest time a clipboard program may take before it is stopped and the copy counts as failed. */
export const COPY_TIMEOUT_MS = 10_000;

interface Tool {
  name: string;
  args: readonly string[];
  /** How the text is encoded on stdin. */
  encoding: "utf8" | "utf16le-bom";
  env?: Readonly<Record<string, string>>;
}

const PBCOPY: Tool = { name: "pbcopy", args: [], encoding: "utf8", env: { LC_CTYPE: "UTF-8" } };
const WL_COPY: Tool = { name: "wl-copy", args: [], encoding: "utf8" };
const XCLIP: Tool = { name: "xclip", args: ["-selection", "clipboard"], encoding: "utf8" };
const XSEL: Tool = { name: "xsel", args: ["--clipboard", "--input"], encoding: "utf8" };
const CLIP_EXE: Tool = { name: "clip.exe", args: [], encoding: "utf16le-bom" };

/**
 * The Linux clipboard programs in the order this session should try them. wl-copy needs a Wayland session and xclip
 * and xsel an X11 one (XWayland included), so the display variables decide; WSL without either display has only the
 * Windows clipboard. With no display and no WSL the order is wl-copy, xclip, xsel.
 */
export function linuxToolOrder(env: NodeJS.ProcessEnv, wsl: boolean): string[] {
  const wayland = !!env.WAYLAND_DISPLAY, x11 = !!env.DISPLAY;
  const linux = wayland || !x11 ? [WL_COPY, XCLIP, XSEL] : [XCLIP, XSEL, WL_COPY];
  if (!wsl) return linux.map((t) => t.name);
  return (wayland || x11 ? [...linux, CLIP_EXE] : [CLIP_EXE, ...linux]).map((t) => t.name);
}
const BY_NAME = new Map([WL_COPY, XCLIP, XSEL, CLIP_EXE].map((t) => [t.name, t]));

/** What to install when no clipboard program was found, per platform (one plain sentence for `--copy`). */
export function clipboardHint(platform: NodeJS.Platform | string): string {
  if (platform === "linux") return "No clipboard tool found. Install wl-clipboard or xclip (or xsel), or leave out --copy.";
  if (platform === "darwin") return "No clipboard tool found: pbcopy is missing from this Mac. Leave out --copy.";
  if (platform === "win32") return "No clipboard tool found: clip.exe is missing from this computer. Leave out --copy.";
  return "Copying to the clipboard is not supported on this system. Leave out --copy.";
}

function isWsl(env: NodeJS.ProcessEnv): boolean {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8"));
  } catch {
    return false;
  }
}

/**
 * A search of PATH (and PATHEXT on win32) for a regular file this user may run; the full path, or null. Only full
 * folder paths are searched (a drive or UNC folder on win32, a folder from / elsewhere): an empty or relative entry
 * would find a program in the current folder.
 */
export function pathLookup(platform: NodeJS.Platform | string, env: NodeJS.ProcessEnv): (name: string) => string | null {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const dirs = (env.PATH ?? env.Path ?? "").split(win ? ";" : ":")
    .map((d) => (win ? d.trim().replace(/^"(.*)"$/, "$1") : d))
    .filter((d) => (win ? WIN32_ABS_DIR.test(d) : d.startsWith("/")));
  const exts = win ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())] : [""];
  return (name: string): string | null => {
    for (const dir of dirs) {
      for (const ext of exts) {
        const file = p.join(dir, name + ext);
        try {
          if (!fs.statSync(file).isFile()) continue;
          if (!win) fs.accessSync(file, fs.constants.X_OK);
          return file;
        } catch {
          // not here, or not runnable
        }
      }
    }
    return null;
  };
}

/** "10 seconds" for a timeout given in ms ("1 second", "50 ms" below a second). */
function durationText(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = Math.round(ms / 1000);
  return `${s} ${s === 1 ? "second" : "seconds"}`;
}

/**
 * The real runner: argv only, no shell, no window, stdout and stderr ignored, stopped (killed) after `timeoutMs`
 * (default COPY_TIMEOUT_MS; tests pass less).
 */
export function realCopyRunner(baseEnv: NodeJS.ProcessEnv, timeoutMs: number = COPY_TIMEOUT_MS): CopyRunner {
  return (cmd, args, input, env) =>
    new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (r: { code: number | null; error?: string }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      // stdout and stderr are not piped: xclip, xsel and wl-copy leave a child running to serve the clipboard, and a
      // pipe that child inherits would keep this command waiting until something else is copied. "exit" (not
      // "close") ends the wait for the same reason.
      const child = spawn(cmd, [...args], { env: { ...baseEnv, ...env }, stdio: ["pipe", "ignore", "ignore"], shell: false, windowsHide: true });
      timer = setTimeout(() => {
        child.kill();
        done({ code: null, error: `it did not finish within ${durationText(timeoutMs)}` });
      }, timeoutMs);
      child.on("error", (err) => done({ code: null, error: err.message }));
      child.on("exit", (code) => done({ code: code ?? null, ...(code == null ? { error: "it was stopped" } : {}) }));
      child.stdin?.on("error", () => {
        // EPIPE when the program exits early; its exit code reports the failure.
      });
      child.stdin?.end(input);
    });
}

function encode(text: string, encoding: Tool["encoding"]): Buffer {
  if (encoding === "utf8") return Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function adapter(tool: Tool, file: string, run: CopyRunner): ClipboardAdapter {
  return {
    name: tool.name,
    async copy(text: string): Promise<CopyResult> {
      const r = await run(file, tool.args, encode(text, tool.encoding), tool.env ?? {});
      if (r.code === 0) return { ok: true, note: "" };
      if (r.code == null) return { ok: false, note: `${tool.name} could not copy (${r.error ?? "it could not be started"})` };
      return { ok: false, note: `${tool.name} exited with code ${r.code}` };
    },
  };
}

/** Try each adapter in turn until one copies; named after the first. The notes of the ones that failed are joined. */
function chain(list: ClipboardAdapter[]): ClipboardAdapter {
  if (list.length === 1) return list[0];
  return {
    name: list[0].name,
    async copy(text: string): Promise<CopyResult> {
      const notes: string[] = [];
      for (const a of list) {
        const r = await a.copy(text);
        if (r.ok) return r;
        notes.push(r.note);
      }
      return { ok: false, note: notes.join("; ") };
    },
  };
}

/**
 * The clipboard of this platform, or null when no clipboard program is found (clipboardHint says what to install).
 * Nothing runs until copy() is called.
 */
export function clipboardFor(platform: NodeJS.Platform | string, env: NodeJS.ProcessEnv, run?: CopyRunner, deps: ClipboardDeps = {}): ClipboardAdapter | null {
  const runner = run ?? realCopyRunner(env);
  const which = deps.which ?? pathLookup(platform, env);
  if (platform === "darwin") {
    const file = which("pbcopy") ?? (fs.existsSync("/usr/bin/pbcopy") && !deps.which ? "/usr/bin/pbcopy" : null);
    return file ? adapter(PBCOPY, file, runner) : null;
  }
  if (platform === "win32") {
    const system = systemProgramPath("clip", env);
    const file = ((deps.exists ?? fs.existsSync)(system) ? system : null) ?? which("clip.exe");
    return file ? adapter(CLIP_EXE, file, runner) : null;
  }
  if (platform === "linux") {
    const wsl = deps.wsl ?? isWsl(env);
    const found: ClipboardAdapter[] = [];
    for (const name of linuxToolOrder(env, wsl)) {
      const tool = BY_NAME.get(name)!;
      // WSL puts the Windows folders on PATH by default; without them clip.exe is still in its usual place.
      const fallback = "/mnt/c/Windows/System32/clip.exe";
      const file = which(name) ?? (tool === CLIP_EXE && !deps.which && fs.existsSync(fallback) ? fallback : null);
      if (file) found.push(adapter(tool, file, runner));
    }
    return found.length ? chain(found) : null;
  }
  return null;
}
