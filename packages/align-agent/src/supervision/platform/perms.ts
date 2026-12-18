// Who may read Align's local state. On macOS and Linux the supervision home is a 0700 folder and its files are 0600,
// exactly as paths.ts ensureHome and lockFile do. Windows has no mode bits, so secureHomeAcl runs icacls on the home:
// it removes the inherited entries (SYSTEM, Administrators, Users, app containers) and gives the current user full
// control, and files and folders inside the home inherit that. Then (DECISIONS-RUN2 D42) it reads the access lists of
// the home and everything in it back with a second icacls run and returns ok only when every entry names the current
// user (USERDOMAIN\USERNAME), NT AUTHORITY\SYSTEM or BUILTIN\Administrators, the current user has an entry on the
// home, and every line of the output is one the parser knows. Any other account (an explicit entry the grant left in
// place, a SID that does not resolve, a "CREATOR OWNER" entry) or any line it does not recognize is not ok, so an
// unknown format fails closed, never passes.
// checkSupervisionHome (D41) puts the result to use: on Windows align-d and `align supervise install` refuse a home
// whose read-back is not ok, or that is not inside the person's profile folder or local application data folder.
// inspectSupervisionHome gives `align supervise doctor` the same verdict without changing anything: the place check and
// readHomeAcl, which is the read-back alone (one `icacls <home> /T /L`, never the grant).
//
// The read-back is recursive (`icacls <home> /T /L`): an explicit entry for another account on a file inside the home
// (ipc-salt or the approvals folder restored from a backup, say) survives the grant, because /inheritance:r keeps
// explicit entries and /grant:r replaces only the current user's, so reading back the home folder alone would miss it.
//
// Not verified on Windows: every win32 path in this module (the icacls argv, the /L and /T options, the read-back
// output format and its summary line, systemProgramPath, the default run, homeRefusal, linkRefusal, the profile check)
// was written from Microsoft's documentation and run only against fakes on macOS. The read-back parser expects
// icacls's English output: per file or folder, "<path> <entry>" on a first line and each further entry on an indented
// line, the blocks separated by blank lines, then "Successfully processed <N> files; Failed processing 0 files" with N
// the number of blocks. On a Windows set to another display language icacls
// prints localized account names (for example a translated NT AUTHORITY or BUILTIN) and a localized summary, and the
// read-back then fails closed, so align-d does not start there; the same happens for a user or domain name with
// characters icacls prints in the console code page, which this module reads as UTF-8. Both are listed for the
// Windows manual check.
//
// A pure factory: nothing runs at import, and the only outside program (icacls) goes through an injectable RunSync,
// so tests build the win32 port on any host and see the exact argv. This module does not import paths.ts: paths.ts
// imports platform/ipc.ts, which takes a PermsPort, and a platform module that imported paths.ts would invite an
// import cycle. The POSIX bodies below therefore repeat paths.ts ensureHome and lockFile on purpose.
//
// Builder decision (beyond what PLAN pins): the default win32 RunSync never runs a bare program name. Windows looks
// for a bare name in the current folder before PATH (and tries .com before .exe), so `icacls` run from a folder that
// holds a planted icacls.exe would run that file with the person's rights. The default run starts
// <SystemRoot>\System32\<name>.exe by full path, with System32 as its working folder (systemProgramPath), and returns
// what the program printed. The injected argv stays run("icacls", [...]), as PLAN pins it. install/service.ts starts
// schtasks the same way.
//
// Builder decision (beyond what PLAN pins): the icacls call is recursive (/T) and strips inherited entries; /L (D42)
// makes it act on a link itself rather than its target. Before it runs, secureHomeAcl still refuses, runs nothing
// and returns { ok: false } for:
// - a home that is not a folder of Align's own (homeRefusal): a drive or share root, an administrative share or a
//   share on this computer, a root-relative or device path, the user profile, AppData, ProgramData, Program Files,
//   the Windows folder, a folder holding one of those, or one inside Program Files or the Windows folder. Each is
//   compared both as written and as its real path (fs.realpathSync.native), so 8.3 short names (C:\Users\SAMPLE~1),
//   subst drives, junctions and letter case do not get past the check;
// - a home that is itself a link, or holds a link, a junction, or a file with a second name (hard link) outside the
//   home (linkRefusal), because a recursive access list change there would reach something outside the home.
// /L closes the gap between the link check and the icacls run for links; a hard link made between them still shares
// its access list with the name outside the home.
//
// child_process and fs are used through their default objects (child_process.execFileSync, fs.realpathSync.native,
// fs.lstatSync, fs.readdirSync), so a test can replace them with mock.method: no real program starts, and the win32
// checks run against a fake Windows file system on any host.
import child_process from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface PermsPort {
  /** Create dir (and its parents) if needed and keep it private to the current user. */
  secureDir(dir: string): void;
  /** Keep an existing file private to the current user. A missing file is not an error. */
  secureFile(file: string): void;
  /**
   * Narrow the whole supervision home to the current user. A no-op that reports ok on macOS and Linux (the 0700 folder
   * already does this). On Windows ok: true means icacls ran and the access lists read back afterwards, of the home and
   * of every file and folder in it, name only the current user, SYSTEM and Administrators (D42, see the header). Never
   * throws: a failure comes back as { ok: false, message } with one plain line (no control, format, line separator or
   * paragraph separator characters). checkSupervisionHome turns a failure into a refusal to start (D41).
   */
  secureHomeAcl(home: string): { ok: boolean; message: string | null };
  /**
   * The read-back half of secureHomeAcl alone, for `align supervise doctor`: it changes nothing. A no-op that reports
   * ok on macOS and Linux (doctor checks mode bits there). On Windows it runs `icacls <home> /T /L` once (never the
   * grant) and reports ok only when the D42 rule holds (aclReadBackRefusal). Never throws; a failure is one plain line.
   */
  readHomeAcl(home: string): { ok: boolean; message: string | null };
}

/** Runs one program with an argument list (never a shell), returns what it printed (stdout), and throws when it fails. */
export type RunSync = (cmd: string, args: readonly string[]) => string;

const RUN_TIMEOUT_MS = 10_000;
/**
 * The most output a system program may print before the run fails (execFileSync maxBuffer; Node's default is 1 MiB).
 * The D42 read-back lists every file and folder in the home, up to linkRefusal's 50,000 entries of a few hundred bytes.
 */
const RUN_OUTPUT_MAX = 64 * 1024 * 1024;

/** Where Windows lives when SystemRoot is missing or is not a plain full drive path. */
const DEFAULT_SYSTEM_ROOT = "C:\\Windows";
/** A bare program name: letters, digits, dot, dash and underscore only (no folder, no drive, no quotes). */
const BARE_PROGRAM = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/**
 * The full path of a Windows system program: <SystemRoot>\System32\<name>, with ".exe" added when name has no ".exe"
 * or ".com" ending. SystemRoot (read without regard to case) is used only when it is a full drive path such as
 * C:\Windows or D:\WINNT, with no "." or ".." part and no character Windows does not allow in a path; otherwise
 * C:\Windows. Throws for a name that is not a bare program name.
 */
export function systemProgramPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof name !== "string" || !BARE_PROGRAM.test(name)) throw new Error(`Not a bare Windows program name: ${JSON.stringify(name)}`);
  const root = envValue(env, "SystemRoot", true);
  const usable =
    !!root &&
    /^[A-Za-z]:\\/.test(root) &&
    !/[\x00-\x1f"<>|?*]/.test(root.slice(2)) &&
    !root.slice(2).includes(":") &&
    !root.split(/[\\/]/).some((part) => part === "." || part === "..");
  const base = usable ? path.win32.normalize(root) : DEFAULT_SYSTEM_ROOT;
  const file = /\.(exe|com)$/i.test(name) ? name : `${name}.exe`;
  return path.win32.join(base, "System32", file);
}

/**
 * The default RunSync for win32: the program is started by its full System32 path (systemProgramPath), with System32
 * as the working folder, argv only (never a shell), output captured (not shown, up to RUN_OUTPUT_MAX), a 10 s limit
 * and no console window.
 * Returns stdout read as UTF-8 (empty when the program printed nothing). Exported for install/service.ts (schtasks).
 */
export function win32SystemRun(env: NodeJS.ProcessEnv = process.env): RunSync {
  return (cmd, args) => {
    const exe = systemProgramPath(cmd, env);
    const out: unknown = child_process.execFileSync(exe, [...args], { cwd: path.win32.dirname(exe), stdio: "pipe", timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: RUN_OUTPUT_MAX });
    return Buffer.isBuffer(out) ? out.toString("utf8") : typeof out === "string" ? out : "";
  };
}

/**
 * Characters Windows does not allow in a user or domain name, plus control characters. icacls reads the grant as
 * `<domain>\<user>:(rights)`, so one of these in either value would change what the grant names; such a value is
 * refused rather than passed on.
 */
const BAD_ACCOUNT_CHARS = /[\x00-\x1f\x7f"/\\[\]:;|=,+*?<>]/;

/** Windows variable names ignore case, so a lookup does too on win32 (as platform/os.ts envValue does). */
function envValue(env: NodeJS.ProcessEnv, key: string, win32: boolean): string | undefined {
  if (env[key]) return env[key];
  if (!win32) return undefined;
  const hit = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
  return (hit && env[hit]) || undefined;
}

/** The first non-empty line of a text or Buffer, trimmed, or null. */
function firstLine(value: unknown): string | null {
  const text = Buffer.isBuffer(value) ? value.toString("utf8") : typeof value === "string" ? value : "";
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? null;
}

/**
 * Text made into one plain line. Control characters (C0, DEL, C1) and the line and paragraph separators U+2028 and
 * U+2029 become spaces (each would start a new line in a log viewer), format characters (bidi controls such as U+202E,
 * zero-width marks) are removed (they would reorder or hide the text shown), and a lone surrogate becomes U+FFFD.
 */
function plainLine(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\p{Cf}/gu, "").replace(/\p{Cs}/gu, "\ufffd");
}

/** Text cut to at most max code points (never inside a surrogate pair), with "..." at the end when it was cut. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 3).join("") + "..." : text;
}

/**
 * One plain line saying why a program failed, without control characters, at most 200 characters. execFileSync puts
 * only "Command failed: <program> <arguments>" on the first line of its message; the program's own words are in
 * err.stderr and err.stdout (icacls writes "<file>: Access is denied." to stderr and its "Failed processing N files"
 * summary to stdout). So the first line of stderr comes first, then of stdout, then the first message line that is
 * not the "Command failed:" echo (a spawn error such as "spawnSync icacls ETIMEDOUT" has no output), then the error
 * code. The exit code is added when the program ran and exited. icacls writes in the console code page; the text is
 * read as UTF-8, so a non-ASCII file name can come out garbled but never as control characters.
 *
 * The stderr line names files inside the home, which agents can create, and NTFS allows control, format and separator
 * characters in a file name, so the line goes through plainLine. The 200-character cut counts code points, so it
 * never splits a surrogate pair.
 */
function failureLine(err: unknown): string {
  const e = (typeof err === "object" && err !== null ? err : {}) as { stderr?: unknown; stdout?: unknown; status?: unknown; code?: unknown };
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const fromMessage = message.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith("Command failed:")) ?? null;
  const code = typeof e.code === "string" && e.code ? e.code : null;
  const why = firstLine(e.stderr) ?? firstLine(e.stdout) ?? fromMessage ?? code;
  const status = typeof e.status === "number" ? e.status : null;
  const line = status === null ? (why ?? "unknown error") : why ? `${why} (exit code ${status})` : `it exited with code ${status}`;
  return cut(plainLine(line), 200);
}

/** A full drive path, C:\ and then something. */
const DRIVE_PATH = /^[A-Za-z]:\\/;
/** A share path, \\server\share and then something. Device paths (\\?\, \\.\) are refused before this is checked. */
const SHARE_PATH = /^\\\\[^\\]+\\[^\\]+/;

/**
 * Folders whose access list Align must never replace, from the environment (names read without regard to case; a
 * value that is not a full drive path is ignored). Each refuses the folder itself and any folder that holds it;
 * `inside: true` also refuses any folder below it. The Windows folder is the one systemProgramPath uses (SystemRoot
 * when it is a plain full drive path, else C:\Windows), so it is always guarded.
 */
const PROTECTED_FOLDERS: { key: string; label: string; inside: boolean }[] = [
  { key: "USERPROFILE", label: "your user profile folder", inside: false },
  { key: "APPDATA", label: "your AppData\\Roaming folder", inside: false },
  { key: "LOCALAPPDATA", label: "your AppData\\Local folder", inside: false },
  { key: "ProgramData", label: "the ProgramData folder", inside: false },
  { key: "ProgramFiles", label: "the Program Files folder", inside: true },
  { key: "ProgramFiles(x86)", label: "the Program Files (x86) folder", inside: true },
  { key: "ProgramW6432", label: "the Program Files folder", inside: true },
  { key: "SystemRoot", label: "the Windows folder", inside: true },
];

/** A Windows path for comparing: separators made backslashes, "." and ".." resolved, no trailing backslash, lower case. */
function winKey(p: string): string {
  return path.win32.normalize(p).replace(/\\+$/, "").toLowerCase();
}

/** An administrative share: a drive letter's (C$) or the Windows folder's (ADMIN$). */
const ADMIN_SHARE = /^(?:[a-z]|admin)\$$/i;
/** A path part that looks like a Windows 8.3 short name (SAMPLE~1, PROGRA~2, AB12~1.TXT). */
const SHORT_NAME_PART = /~\d/;

/**
 * Whether a share's server is this computer: localhost, a 127.x.x.x address, the IPv6 loopback written as a UNC host
 * (0--1.ipv6-literal.net), or COMPUTERNAME (alone or followed by a domain).
 */
function isThisComputer(server: string, env: NodeJS.ProcessEnv): boolean {
  const s = server.toLowerCase();
  if (s === "localhost" || s.startsWith("localhost.") || /^127(?:\.\d{1,3}){3}$/.test(s) || /^[0-]*1\.ipv6-literal\.net$/.test(s)) return true;
  const name = envValue(env, "COMPUTERNAME", true)?.toLowerCase();
  return !!name && (s === name || s.startsWith(name + "."));
}

/**
 * Why the place a normalized Windows path names rules it out, or null: a drive or share root, a folder on an
 * administrative share (\\host\C$, \\host\ADMIN$), or a folder on a share of this computer (which can be any local
 * folder, the profile included, and its local path cannot be told from the share name).
 */
function placeRefusal(norm: string, env: NodeJS.ProcessEnv): string | null {
  const root = path.win32.parse(norm).root;
  if (norm.slice(root.length).split("\\").every((part) => part.length === 0)) return "the folder is a whole drive or share, not a folder of its own.";
  if (!norm.startsWith("\\\\")) return null;
  const [server = "", share = ""] = norm.slice(2).split("\\");
  const where = `\\\\${server}\\${share}`;
  if (ADMIN_SHARE.test(share)) return `it is on an administrative share (${where}), and Align changes the access list only of a folder of its own.`;
  if (isThisComputer(server, env)) return `it is on a share of this computer (${where}); give the folder's own path (for example D:\\align-home) instead.`;
  return null;
}

/**
 * The real path Windows stores for p, from fs.realpathSync.native, which resolves links, junctions, subst drives, 8.3
 * short names and letter case. A path that does not exist yet is resolved from its longest part that does, with the
 * parts below it added back as written (those are new folders, so none of them can be another folder's short name).
 * path is null when no part of p exists; unresolved is true when an error other than "not found" stopped the lookup,
 * so the real path is not known.
 */
function realWinPath(p: string): { path: string | null; unresolved: boolean } {
  let head = path.win32.normalize(p);
  const below: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(head);
      return { path: below.length ? path.win32.join(real, ...below.reverse()) : real, unresolved: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { path: null, unresolved: true };
    }
    const parent = path.win32.dirname(head);
    if (parent === head) return { path: null, unresolved: false };
    below.push(path.win32.basename(head));
    head = parent;
  }
}

/** The comparison keys of a path: as written, and as its real path when that is known and differs. */
function keysOf(text: string, real: string | null): string[] {
  const keys = [winKey(text)];
  if (real !== null && !keys.includes(winKey(real))) keys.push(winKey(real));
  return keys;
}

/**
 * Why secureHomeAcl must not run icacls on home, or null when it may. icacls runs with /T and /inheritance:r, so it
 * rewrites the access list of every file and folder below the home and drops the inherited entries (SYSTEM,
 * Administrators, Users, app containers); on macOS and Linux the same setting only changes the home folder's own mode.
 * So the grant is kept to a folder of Align's own. Refused:
 * - anything but a full drive path (C:\...) or share path (\\server\share\...): a root-relative path (\Users\...) would be
 *   read on the drive of icacls' working folder (System32's drive), a device path (\\?\, \\.\) is not a plain folder, an
 *   argument that starts with "/" or "-" is read by icacls as an option, and *, ?, quotes, <, >, | and control
 *   characters (wildcards to icacls) and a ":" after the drive (a data stream) never name one plain folder;
 * - a drive root or a share root, a folder on an administrative share or on a share of this computer (placeRefusal);
 * - a folder name that ends in a dot or a space, which Windows drops, so C:\Users\sampleuser. is the profile itself;
 * - the user profile, AppData, LocalAppData or ProgramData, or a folder that holds one of them; Program Files or the
 *   Windows folder, a folder that holds one, or any folder inside one.
 * The home and each guarded folder are compared both as written and as their real paths (realWinPath), because the
 * supervision home reaching align-d has had only its links resolved (supervision/cli.ts physicalPath uses the JS
 * fs.realpathSync, which keeps 8.3 short names and subst drive letters as written). So C:\Users\SAMPLE~1, a subst
 * drive onto C:\Users, or a junction to the profile are refused like C:\Users\sampleuser; the real path is also held
 * to the root and share rules. A home whose real path cannot be looked up and that has a part shaped like a short
 * name is refused, since it could name any folder.
 */
function homeRefusal(home: string, env: NodeJS.ProcessEnv): string | null {
  const notFull = "the folder is not a full Windows path.";
  if (typeof home !== "string" || !home || home.startsWith("/") || home.startsWith("-") || !path.win32.isAbsolute(home)) return notFull;
  if (/[\x00-\x1f\x7f"*?<>|]/.test(home)) return notFull;
  const norm = path.win32.normalize(home);
  if (norm.startsWith("\\\\?\\") || norm.startsWith("\\\\.\\")) return notFull;
  const drive = DRIVE_PATH.test(norm);
  if (!drive && !SHARE_PATH.test(norm)) return notFull;
  if (norm.slice(drive ? 2 : 0).includes(":")) return notFull;
  const root = path.win32.parse(norm).root;
  const below = norm.slice(root.length).split("\\").filter((part) => part.length > 0);
  if (below.length === 0) return "the folder is a whole drive or share, not a folder of its own.";
  if (below.some((part) => /[. ]$/.test(part))) return "a folder name in it ends in a dot or a space, which Windows drops from the name.";
  const place = placeRefusal(norm, env);
  if (place) return place;
  const real = realWinPath(norm);
  if (real.unresolved && below.some((part) => SHORT_NAME_PART.test(part))) {
    return "a folder name in it looks like a short (8.3) name, and Align could not look up the folder's full name.";
  }
  if (real.path !== null && winKey(real.path) !== winKey(norm)) {
    const realPlace = placeRefusal(path.win32.normalize(real.path), env);
    if (realPlace) return `its real path is ${real.path}, and ${realPlace}`;
  }
  const homeKeys = keysOf(norm, real.path);
  for (const f of PROTECTED_FOLDERS) {
    // The Windows folder is the one systemProgramPath starts icacls from: SystemRoot when usable, else C:\Windows.
    const raw = f.key === "SystemRoot" ? path.win32.dirname(path.win32.dirname(systemProgramPath("icacls", env))) : envValue(env, f.key, true);
    if (!raw || !DRIVE_PATH.test(raw) || /[\x00-\x1f"*?<>|]/.test(raw)) continue;
    // A value that is only a drive root guards nothing more than the root rule does.
    const guardedKeys = keysOf(raw, realWinPath(raw).path).filter((g) => g.length > 3);
    for (const guarded of guardedKeys) {
      for (const key of homeKeys) {
        const holds = guarded === key || guarded.startsWith(key + "\\");
        const within = f.inside && key.startsWith(guarded + "\\");
        if (holds || within) {
          return `it ${within ? "is inside" : guarded === key ? "is" : "holds"} ${f.label} (${raw}), and Align changes the access list only of a folder of its own.`;
        }
      }
    }
  }
  return null;
}

/** How many files and folders linkRefusal looks at before it gives up and refuses the home. */
const LINK_CHECK_MAX_ENTRIES = 50_000;

/** A relative name inside the home, as shown in a message: at most 120 code points (agents can make long names). */
function shownName(rel: string): string {
  return cut(rel, 120);
}

/**
 * Why the contents of home could send icacls outside it, or null. icacls without /L acts on the target of a link or
 * junction, and /T walks into a junction, so a link inside the home would have icacls rewrite the access list of
 * whatever it points to (the profile, for example); a file with a second name outside the home shares one access list
 * with it. So the home is walked without following links (fs.readdirSync and fs.lstatSync; Node's lstat reports a
 * junction as a symbolic link) and refused when it is itself a link or not a folder, holds a link or junction, holds a
 * file whose link count is higher than the number of its names found inside the home (two names inside the home, such
 * as a leftover ipc-salt temp file, are fine), holds more than LINK_CHECK_MAX_ENTRIES entries, or cannot be read. A
 * home that does not exist is not refused here; icacls then reports it. An entry removed during the walk is skipped.
 */
function linkRefusal(home: string): string | null {
  const code = (err: unknown): string => {
    const c = (err as NodeJS.ErrnoException)?.code;
    return typeof c === "string" && c ? c : "unknown error";
  };
  let top: fs.BigIntStats | undefined;
  try {
    top = fs.lstatSync(home, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    return `Align could not look at the folder (${code(err)}).`;
  }
  if (!top) return null;
  if (top.isSymbolicLink()) return "the folder is itself a link or junction, and icacls would change the access list of what it points to.";
  if (!top.isDirectory()) return "it is not a folder.";
  const folders: string[] = [""];
  const multi = new Map<string, { links: bigint; seen: bigint; rel: string }>();
  let entries = 0;
  while (folders.length > 0) {
    const rel = folders.pop()!;
    let names: string[];
    try {
      names = fs.readdirSync(rel ? path.win32.join(home, rel) : home);
    } catch (err) {
      if (rel && code(err) === "ENOENT") continue;
      return rel ? `Align could not look inside ${shownName(rel)} in it (${code(err)}).` : `Align could not look inside the folder (${code(err)}).`;
    }
    for (const name of names) {
      entries++;
      if (entries > LINK_CHECK_MAX_ENTRIES) {
        return `it holds more than ${LINK_CHECK_MAX_ENTRIES} files and folders, so Align did not check them all for links.`;
      }
      const child = rel ? path.win32.join(rel, name) : name;
      let st: fs.BigIntStats | undefined;
      try {
        st = fs.lstatSync(path.win32.join(home, child), { bigint: true, throwIfNoEntry: false });
      } catch (err) {
        return `Align could not look at ${shownName(child)} in it (${code(err)}).`;
      }
      if (!st) continue;
      if (st.isSymbolicLink()) {
        return `it holds a link or junction (${shownName(child)}), and icacls would change the access list of what it points to.`;
      }
      if (st.isDirectory()) {
        folders.push(child);
      } else if (st.nlink > 1n) {
        const id = `${st.dev}:${st.ino}`;
        const known = multi.get(id);
        if (known) known.seen++;
        else multi.set(id, { links: st.nlink, seen: 1n, rel: child });
      }
    }
  }
  for (const file of multi.values()) {
    if (file.seen < file.links) {
      return `the file ${shownName(file.rel)} has another name (a hard link) outside the folder, and icacls would change the access list both names share.`;
    }
  }
  return null;
}

/** The two built-in accounts D42 allows next to the current user, as icacls prints them on an English Windows. */
const ALLOWED_BUILTIN_ACCOUNTS = ["nt authority\\system", "builtin\\administrators"];
/** One access entry: an account name with no ":" or parentheses, then one or more groups of upper case rights. */
const ACL_ENTRY = /^([^:()]+):((?:\([A-Z]+(?:,[A-Z]+)*\))+)$/;
/** The rights part of an entry, as ACL_ENTRY reads it. */
const ACL_RIGHTS = /^(?:\([A-Z]+(?:,[A-Z]+)*\))+$/;
/**
 * The summary icacls prints after listing: how many files and folders it listed, and no failure. Any other wording
 * (another language, a failure) fails closed.
 */
const ACL_SUMMARY = /^Successfully processed (\d{1,9}) files; Failed processing 0 files$/;

/**
 * Why the access lists icacls printed for home and everything below it (`icacls <home> /T /L`) do not show a folder
 * only the current user (account, as DOMAIN\user) can use, or null when they do (D42). The output must be a list of
 * blocks, one per file or folder, separated by blank lines, then the summary line, and nothing else. A block is a first
 * line "<path> <entry>" and then each further entry on its own indented line. The first block is the home exactly as
 * given; every other block names a path inside it (home + "\\"). Every entry, in every block, must name account (any
 * letter case), NT AUTHORITY\SYSTEM or BUILTIN\Administrators; the home must have an entry for account; the summary
 * must count exactly the blocks listed. An entry a grant left on a file inside the home (an explicit entry for another
 * account survives /inheritance:r and /grant:r) is therefore caught, not only one on the home itself. Anything else,
 * a line of any other shape included, is a refusal: the parser is strict on purpose, since neither the argv nor the
 * output was checked on a Windows machine.
 *
 * A path inside the home may hold spaces, so the first line of such a block is split from its end: the rights after
 * the last ":(", then one of the three allowed account names before them. A first line that ends in any other account
 * is a refusal whatever the path, so a file name cannot make another account's entry read as an allowed one.
 */
export function aclReadBackRefusal(output: string, home: string, account: string): string | null {
  const unknown = (line: string) => `icacls printed a line Align does not recognize when it read the access list back (${cut(plainLine(line.trim()), 120)}).`;
  const other = (where: string, who: string) => `another account still has access to ${where} (${cut(plainLine(who), 120)}).`;
  const lines = String(output ?? "").split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return "icacls printed nothing when Align read the access list back.";
  const last = lines[lines.length - 1];
  const summary = ACL_SUMMARY.exec(last.trim());
  if (!summary) return unknown(/^\s/.test(last) || last.startsWith(home) ? "the summary line is missing" : last);
  const body = lines.slice(0, -1);
  if (body.length === 0 || body[body.length - 1].trim() !== "") return unknown(body.length ? body[body.length - 1] : "the access list is missing");
  const own = account.toLowerCase();
  const allowed = [own, ...ALLOWED_BUILTIN_ACCOUNTS];
  const inside = home + "\\";
  let blocks = 0;
  let ownOnHome = false;
  for (let i = 0; i < body.length;) {
    if (body[i].trim() === "") {
      i++;
      continue;
    }
    const first = body[i];
    const isHome = blocks === 0;
    let where: string;
    if (isHome) {
      if (!first.startsWith(home + " ")) return unknown(first);
      const m = ACL_ENTRY.exec(first.slice(home.length + 1));
      if (!m) return unknown(first.slice(home.length + 1));
      const who = m[1].toLowerCase();
      if (who === own) ownOnHome = true;
      else if (!allowed.includes(who)) return other("it", m[1]);
      where = "it";
    } else {
      if (!first.startsWith(inside) || first.length <= inside.length) return unknown(first);
      const colon = first.lastIndexOf(":(");
      if (colon < 0 || !ACL_RIGHTS.test(first.slice(colon + 1))) return unknown(first);
      const head = first.slice(0, colon);
      const hit = allowed.find((a) => head.toLowerCase().endsWith(" " + a) && head.length - a.length - 1 > inside.length);
      if (!hit) return other("something inside it", first.slice(inside.length, colon));
      where = `${cut(plainLine(head.slice(inside.length, head.length - hit.length - 1)), 120)} inside it`;
    }
    blocks++;
    for (i++; i < body.length && body[i].trim() !== ""; i++) {
      if (!/^\s+\S/.test(body[i])) return unknown(body[i]);
      const m = ACL_ENTRY.exec(body[i].trim());
      if (!m) return unknown(body[i]);
      const who = m[1].toLowerCase();
      if (isHome && who === own) ownOnHome = true;
      else if (!allowed.includes(who)) return other(where, m[1]);
    }
  }
  if (Number(summary[1]) !== blocks) return unknown(last);
  if (!ownOnHome) return "the access list read back does not give the current user access to it.";
  return null;
}

function posixPorts(): PermsPort {
  return {
    secureDir(dir) {
      // Same steps as paths.ts ensureHome: mkdir does not change the mode of a folder that already exists.
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const mode = fs.statSync(dir).mode & 0o777;
      if (mode !== 0o700) fs.chmodSync(dir, 0o700);
    },
    secureFile(file) {
      // Same steps as paths.ts lockFile.
      try {
        if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
    secureHomeAcl() {
      return { ok: true, message: null };
    },
    readHomeAcl() {
      return { ok: true, message: null };
    },
  };
}

function win32Ports(run: RunSync, env: NodeJS.ProcessEnv): PermsPort {
  return {
    secureDir(dir) {
      // Mode bits mean nothing to Windows; the folder inherits the access list secureHomeAcl put on the home.
      fs.mkdirSync(dir, { recursive: true });
    },
    secureFile() {
      // Nothing to do: a file inherits the home's access list when it is created.
    },
    secureHomeAcl(home) {
      // The whole line goes through plainLine: the home comes from ALIGN_SUPERVISION_HOME or --home, the refusal
      // reasons quote environment values and names inside the home, and NTFS allows control, format and separator
      // characters in folder names. None of them may start a second line in align-d's log or reorder the text shown.
      const fail = (why: string) => ({ ok: false, message: plainLine(`Could not limit ${String(home)} to the current user: ${why}`) });
      const refused = homeRefusal(home, env);
      if (refused) return fail(refused);
      const user = envValue(env, "USERNAME", true);
      if (!user) return fail("USERNAME is not set.");
      // PLAN pins only the missing USERNAME case. A missing USERDOMAIN is refused as well: a bare user name lets
      // icacls pick the account by its own lookup order, and Align will not guess which account to grant.
      const domain = envValue(env, "USERDOMAIN", true);
      if (!domain) return fail("USERDOMAIN is not set.");
      if (BAD_ACCOUNT_CHARS.test(user) || BAD_ACCOUNT_CHARS.test(domain)) {
        return fail("USERNAME or USERDOMAIN holds a character Windows does not allow in an account name.");
      }
      const linked = linkRefusal(home);
      if (linked) return fail(linked);
      try {
        // /L: act on a link itself, never on what it points to (D42).
        run("icacls", [home, "/inheritance:r", "/grant:r", `${domain}\\${user}:(OI)(CI)F`, "/T", "/L", "/Q"]);
      } catch (err) {
        return fail(`icacls failed: ${failureLine(err)}`);
      }
      // D42: confirm by reading the access lists back, of the home and of everything below it (/T), without following
      // a link (/L); only the current user, SYSTEM and Administrators may be on any of them.
      let listed: string;
      try {
        listed = run("icacls", [home, "/T", "/L"]);
      } catch (err) {
        return fail(`reading the access list back failed: ${failureLine(err)}`);
      }
      const readBack = aclReadBackRefusal(typeof listed === "string" ? listed : "", home, `${domain}\\${user}`);
      if (readBack) return fail(readBack);
      return { ok: true, message: null };
    },
    readHomeAcl(home) {
      const fail = (why: string) => ({ ok: false, message: plainLine(`Could not confirm the access list of ${String(home)}: ${why}`) });
      if (typeof home !== "string" || !home) return fail("no folder was given.");
      const user = envValue(env, "USERNAME", true);
      if (!user) return fail("USERNAME is not set.");
      const domain = envValue(env, "USERDOMAIN", true);
      if (!domain) return fail("USERDOMAIN is not set.");
      if (BAD_ACCOUNT_CHARS.test(user) || BAD_ACCOUNT_CHARS.test(domain)) {
        return fail("USERNAME or USERDOMAIN holds a character Windows does not allow in an account name.");
      }
      let listed: string;
      try {
        listed = run("icacls", [home, "/T", "/L"]);
      } catch (err) {
        return fail(`reading the access list failed: ${failureLine(err)}`);
      }
      const readBack = aclReadBackRefusal(typeof listed === "string" ? listed : "", home, `${domain}\\${user}`);
      return readBack ? fail(readBack) : { ok: true, message: null };
    },
  };
}

/** The folders a Windows supervision home must be inside (D41), from the environment (names read without regard to case). */
const PROFILE_FOLDERS: { key: string; label: string }[] = [
  { key: "USERPROFILE", label: "your user profile folder" },
  { key: "LOCALAPPDATA", label: "your local application data folder" },
];

/**
 * Why home is not inside the person's profile folder or local application data folder, or null when it is. Both
 * sides are compared as their real paths (realWinPath: links, junctions, subst drives, 8.3 short names) folded to lower
 * case. A profile variable that is not a full drive path is ignored; with neither usable, or a home whose real path
 * cannot be looked up, the home is refused.
 */
function profileRefusal(home: string, env: NodeJS.ProcessEnv): string | null {
  if (typeof home !== "string" || !home || (!DRIVE_PATH.test(home) && !SHARE_PATH.test(home))) return "it is not a full Windows path.";
  const real = realWinPath(home);
  if (real.unresolved) return "Align could not look up the folder's real path.";
  const homeKey = winKey(real.path ?? home);
  const named: string[] = [];
  for (const f of PROFILE_FOLDERS) {
    const raw = envValue(env, f.key, true);
    if (!raw || !DRIVE_PATH.test(raw) || /[\x00-\x1f"*?<>|]/.test(raw)) continue;
    named.push(`${f.label} (${raw})`);
    const baseKey = winKey(realWinPath(raw).path ?? raw);
    if (baseKey.length <= 3) continue;
    if (homeKey === baseKey) return `it is ${f.label} (${raw}) itself, and Align needs a folder of its own inside it.`;
    if (homeKey.startsWith(baseKey + "\\")) return null;
  }
  if (named.length === 0) return "Align could not tell where your user profile folder is (USERPROFILE and LOCALAPPDATA are not set).";
  return `it is not inside ${named.join(" or ")}, so other accounts on this computer may be able to read or change it.`;
}

export type HomeCheck = { ok: true } | { ok: false; message: string };

/**
 * The refusal line for a Windows home (D41): what is wrong, where the home came from when it was the default under a
 * HOME other than the profile folder (an MSYS2 or Cygwin shell sets HOME), and the fix: set ALIGN_SUPERVISION_HOME to a
 * folder inside the user profile, with <USERPROFILE>\.align-local as the example when USERPROFILE is a full drive path.
 */
function refuseSupervisionHome(home: string, why: string, env: NodeJS.ProcessEnv): HomeCheck {
  const profile = envValue(env, "USERPROFILE", true);
  const profileOk = !!profile && DRIVE_PATH.test(profile);
  const userHome = envValue(env, "HOME", true);
  const fromHome = typeof home === "string" && !!userHome && DRIVE_PATH.test(userHome) && winKey(path.win32.join(userHome, ".align-local")) === winKey(home) &&
    (!profileOk || winKey(userHome) !== winKey(profile!));
  const source = fromHome ? ` Align chose this folder from HOME (${userHome}), which is not your user profile folder.` : "";
  const fix = `Keep the Align home inside your user profile: set ALIGN_SUPERVISION_HOME to a folder there${profileOk ? `, for example ${path.win32.join(profile!, ".align-local")}` : ""}, then try again.`;
  return { ok: false, message: cut(plainLine(`Align cannot use ${String(home)} as its supervision home on Windows: ${why}${source} ${fix}`), 600) };
}

/**
 * The place half of the D41 check, which runs no program and needs nothing on disk: on win32, a refusal when home is
 * not inside the profile folder or local application data folder (profileRefusal; a home that does not exist yet is
 * judged by the real path of its nearest existing folder plus the rest). Callers run it before they make the home, so
 * a refused home is never created. macOS and Linux: always ok.
 */
export function checkSupervisionHomePlace(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): HomeCheck {
  if (platform !== "win32") return { ok: true };
  const place = profileRefusal(home, env);
  return place ? refuseSupervisionHome(home, place, env) : { ok: true };
}

/**
 * Whether align-d (and `align supervise install`) may use home as the supervision home (DECISIONS-RUN2 D41). macOS
 * and Linux: always ok, nothing runs (the 0700 folder is handled by ensureHome). Windows: refused, before anything
 * runs, when the home is not inside the profile folder or local application data folder (checkSupervisionHomePlace);
 * otherwise perms.secureHomeAcl runs on the existing home (icacls, then the D42 read-back) and any failure there is
 * refused too. The message is one plain line that says what is wrong and that the fix is to keep the Align home inside
 * the user profile (refuseSupervisionHome). There is no override: an agent can pass any flag a person can.
 */
export function checkSupervisionHome(home: string, platform: NodeJS.Platform, perms: PermsPort, env: NodeJS.ProcessEnv = process.env): HomeCheck {
  if (platform !== "win32") return { ok: true };
  const placed = checkSupervisionHomePlace(home, platform, env);
  if (!placed.ok) return placed;
  const acl = perms.secureHomeAcl(home);
  if (!acl.ok) return refuseSupervisionHome(home, `Align could not confirm that only you can use it. ${acl.message ?? "The access list could not be secured."}`, env);
  return { ok: true };
}

/**
 * The same verdict as checkSupervisionHome without changing anything, for `align supervise doctor`: on win32 the place
 * check (checkSupervisionHomePlace), then perms.readHomeAcl (the D42 read-back alone, no grant). The message on a
 * failure is the same refusal line align-d and the installer print, so doctor shows what would stop align-d from
 * starting. macOS and Linux: always ok, nothing runs (doctor checks mode bits there).
 */
export function inspectSupervisionHome(home: string, platform: NodeJS.Platform, perms: PermsPort, env: NodeJS.ProcessEnv = process.env): HomeCheck {
  if (platform !== "win32") return { ok: true };
  const placed = checkSupervisionHomePlace(home, platform, env);
  if (!placed.ok) return placed;
  const acl = perms.readHomeAcl(home);
  if (!acl.ok) return refuseSupervisionHome(home, `Align could not confirm that only you can use it. ${acl.message ?? "The access list could not be read."}`, env);
  return { ok: true };
}

/**
 * The permission port for a platform. win32 uses icacls through run (default: the program's full System32 path with
 * System32 as the working folder, execFileSync with argv only, 10 s limit, no console window), twice per
 * secureHomeAcl: the grant, then the recursive read-back (D42); every other platform uses mode bits and runs no program. env
 * (default process.env) is read when secureHomeAcl runs.
 */
export function permsFor(platform: NodeJS.Platform, run?: RunSync, env: NodeJS.ProcessEnv = process.env): PermsPort {
  return platform === "win32" ? win32Ports(run ?? win32SystemRun(env), env) : posixPorts();
}
