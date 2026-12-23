// Opens Mission Control in the person's browser, or says why it did not. Every OS effect (running a program, finding
// one on PATH, reading a file, the environment) is injected, so tests cover darwin, linux, WSL and win32 on any host
// and no test opens a real browser.
//
// What it opens (DECISIONS-RUN2 D43): the launch file align-d wrote for one `align open`
// (<supervision home>/ui-launch/launch-<32 hex>.html, ui/server.ts), never a URL. The file is a small page that sends
// the browser on to http://127.0.0.1:<port>/ui with the one-time launch code in the URL fragment. So the code is never
// an argument of the program started here (open, xdg-open, wslview, rundll32): on Linux (/proc/<pid>/cmdline) and
// macOS (ps) every local user can read a program's arguments, but not a file in a 0700 folder of the person's home.
// The file's name is random and says nothing about the code.
//
// The path is checked before any program sees it: an absolute path in this platform's form, already normalized (no
// `.` or `..` parts, no doubled separators), no control characters, in a folder named ui-launch (exactly
// <home>/ui-launch when the caller names the home), with the launch file name pattern and nothing else. A drive path
// on Windows (C:\...), never a share or a device path. So no other file, URL or program argument can be handed over
// through this port, and no argv carries an option (every accepted path starts with / or a drive letter).
//
// WSL: the browser is the Windows one. wslview (wslu) converts a Linux path itself. Without wslview the path would
// have to be converted with `wslpath -w` before `cmd.exe /c start` could use it, and cmd.exe reads its own command
// line (so `&` or `%` in a folder name would mean something to it); this module prints the path instead and says to
// install wslu. Not verified on a WSL machine: that wslview hands a \\wsl.localhost\ path to the Windows browser, and
// that the browser reaches align-d's 127.0.0.1 listener through WSL's localhost forwarding.

import path from "node:path";

export interface OpenerPort {
  /**
   * Opens Align's launch file in the browser, or prints instead when no browser can be reached here. Throws before
   * running anything if file is not a launch file Align wrote (see the header).
   */
  open(file: string): Promise<"opened" | "printed">;
  /** Null after an open; after "printed", one short plain sentence saying why. */
  reason: string | null;
  /**
   * What open() would do here, without running anything (for `align supervise doctor`): the program it would start, or
   * the sentence it would set as reason when it prints instead. open() itself follows this answer.
   */
  plan(): { program: string } | { printed: string };
}

/** The folder in the supervision home that holds launch files (0700; ui/server.ts writes them 0600). */
export const LAUNCH_DIR = "ui-launch";
/** A launch file's name: random, unrelated to the code inside. */
export const LAUNCH_FILE_NAME = /^launch-[a-f0-9]{32}\.html$/;
/** The error open() throws for anything but a launch file. */
export const NOT_A_LAUNCH_FILE_TEXT = "Align opens only its own Mission Control launch file, in the ui-launch folder of its home.";

const LAUNCH_PATH_MAX = 4096;
/** C0 and C1 controls, line and paragraph separators, bidi controls: never in a path handed to a program. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** A Windows drive path (C:\...), never \\server\share, \\?\ or \\.\. */
const DRIVE = /^[A-Za-z]:\\/;

/** Windows variable names ignore case, so a lookup does too on win32 (as platform/os.ts envValue does). */
function envValue(env: NodeJS.ProcessEnv, key: string, win32: boolean): string | undefined {
  if (env[key]) return env[key];
  if (!win32) return undefined;
  const hit = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
  return (hit && env[hit]) || undefined;
}

/**
 * Whether file is a launch file path Align would write on this platform (see the header). With home, the file must be
 * directly inside <home>/ui-launch (compared without case on win32). Reads nothing from the disk.
 */
export function isLaunchFilePath(file: unknown, platform: NodeJS.Platform, home?: string | null): file is string {
  if (typeof file !== "string" || !file || file.length > LAUNCH_PATH_MAX || UNSAFE.test(file)) return false;
  const win32 = platform === "win32";
  const p = win32 ? path.win32 : path.posix;
  if (win32 ? !DRIVE.test(file) : !file.startsWith("/")) return false;
  if (!p.isAbsolute(file) || p.normalize(file) !== file) return false;
  // basename ignores a trailing separator, so the file name must also be the path's last characters.
  const base = p.basename(file);
  if (!LAUNCH_FILE_NAME.test(base) || !file.endsWith(p.sep + base)) return false;
  const dir = p.dirname(file);
  if (p.basename(dir) !== LAUNCH_DIR) return false;
  if (home !== undefined && home !== null) {
    if (typeof home !== "string" || !home) return false;
    const want = p.join(p.resolve(home), LAUNCH_DIR);
    if (win32 ? dir.toLowerCase() !== want.toLowerCase() : dir !== want) return false;
  }
  return true;
}

export function openerFor(o: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  run: (cmd: string, args: readonly string[]) => Promise<void>;
  which: (cmd: string) => string | null;
  readFile: (f: string) => string | null;
  /** The supervision home: when given, open() accepts only a launch file directly inside <home>/ui-launch. */
  home?: string;
}): OpenerPort {
  const win32 = o.platform === "win32";
  const has = (key: string): boolean => !!envValue(o.env, key, win32);
  const which = (cmd: string): string | null => {
    try {
      return o.which(cmd);
    } catch {
      return null;
    }
  };
  const readFile = (f: string): string | null => {
    try {
      return o.readFile(f);
    } catch {
      return null;
    }
  };
  /** WSL: the distro name Windows sets, or the kernel release string Microsoft's WSL kernels carry. */
  const isWsl = (): boolean => has("WSL_DISTRO_NAME") || /microsoft/i.test(readFile("/proc/sys/kernel/osrelease") ?? "");

  /** The program open() starts and the arguments before the file, or why it prints instead. Runs nothing. */
  const choose = (): { program: string; args: string[] } | { printed: string } => {
    // Same rule as `align login` (commands/auth.ts:240): any value turns the browser off.
    if (has("ALIGN_NO_BROWSER")) return { printed: "ALIGN_NO_BROWSER is set, so the link was printed instead of opened." };
    if (has("SSH_CONNECTION") || has("SSH_TTY")) {
      return {
        printed: "This is an SSH session, so the link was printed instead of opened. It works only in a browser on the computer Align runs on, or through a forwarded port.",
      };
    }
    if (o.platform === "darwin") return { program: "open", args: [] };
    if (win32) return { program: "rundll32.exe", args: ["url.dll,FileProtocolHandler"] };
    // WSL is checked before DISPLAY: WSLg sets DISPLAY and WAYLAND_DISPLAY, but the person's browser is the Windows
    // one, and xdg-open inside WSL usually has no browser to start.
    if (isWsl()) {
      if (!which("wslview")) return { printed: "This is WSL and wslview was not found, so the link was printed instead of opened. Install wslu to open it from WSL." };
      return { program: "wslview", args: [] };
    }
    if (has("DISPLAY") || has("WAYLAND_DISPLAY")) return { program: "xdg-open", args: [] };
    return { printed: "No graphical display was found, so the link was printed instead of opened." };
  };

  const port: OpenerPort = {
    reason: null,
    async open(file) {
      port.reason = null;
      if (!isLaunchFilePath(file, o.platform, o.home)) throw new Error(NOT_A_LAUNCH_FILE_TEXT);
      const how = choose();
      if ("printed" in how) {
        port.reason = how.printed;
        return "printed";
      }
      await o.run(how.program, [...how.args, file]);
      return "opened";
    },
    plan() {
      const how = choose();
      return "printed" in how ? { printed: how.printed } : { program: how.program };
    },
  };
  return port;
}
