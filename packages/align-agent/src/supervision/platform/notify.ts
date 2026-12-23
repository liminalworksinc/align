// Desktop banners, one small adapter per operating system (D5, D16, PLAN B9). align-d shows a banner by running the
// OS's own notifier with execFile and an argv list, never through a shell:
//
//   darwin  /usr/bin/osascript with a fixed script; the title and body travel as argv items after it.
//   linux   notify-send found on PATH, only when a desktop session is reachable (a session bus or a display).
//   win32   Windows PowerShell from the Windows folder (never a PATH lookup), a fixed script passed with
//           -EncodedCommand; the title and body travel in environment variables, never in argv or the script.
//   other   no banner ("none").
//
// Title and body are cleaned (control and invisible characters removed: bidi marks, overrides and isolates,
// zero-width characters, tag characters, variation selectors, fillers; line breaks folded to spaces) and capped,
// between grapheme clusters, before
// they reach any notifier. notify-send reads the body as markup, so the linux body has &, < and > escaped. Importing
// this module runs nothing; a port runs its notifier only in show().
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";

export interface NotifyPort {
  readonly name: "osascript" | "notify-send" | "powershell-toast" | "none";
  /** Whether show() would try to run a notifier. Never runs one. */
  available(): boolean;
  /** One banner. Never throws; `note` is a fixed sentence that never contains the title, the body or a path. */
  show(title: string, body: string, severity: "high" | "medium" | "low"): Promise<{ ok: boolean; note: string }>;
}

/** Runs one program with an argv list. `code` is the exit code (null when it did not exit normally); `error` names why it failed. */
export type NotifyRunner = (file: string, args: string[], opts: { timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<{ code: number | null; error: string | null }>;

/**
 * The fixed PowerShell text for a Windows toast. It reads the title and body from ALIGN_NOTIFY_TITLE and
 * ALIGN_NOTIFY_BODY and sets them as text nodes of the ToastText02 template, so the XML document escapes them; no part
 * of the title or body is ever parsed as script or XML. Shown under the Windows PowerShell app id.
 */
export const WIN_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$nodes = $template.GetElementsByTagName('text')",
  "$nodes.Item(0).InnerText = [string]$env:ALIGN_NOTIFY_TITLE",
  "$nodes.Item(1).InnerText = [string]$env:ALIGN_NOTIFY_BODY",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($template)",
  "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
].join("\r\n");

/** Longest title and body shown, in characters (code points), after cleaning. */
const TITLE_MAX = 120;
const BODY_MAX = 600;
/** A notifier that has not finished in this time is stopped. */
const NOTIFY_TIMEOUT_MS = 5_000;
/** Output a notifier prints is read and thrown away, up to this many bytes. */
const OUTPUT_MAX_BYTES = 64 * 1024;

const OSASCRIPT = "/usr/bin/osascript";
const OSA_SCRIPT = ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run"];
const DESKTOP_SESSION_VARS = ["DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY"];

const NOTE = {
  shown: "Shown.",
  noNotifier: "This computer has no desktop notifier Align can use.",
  noNotifySend: "notify-send is not installed, so Align cannot show desktop notifications.",
  noDesktop: "No desktop session is reachable (no display or session bus), so Align cannot show desktop notifications.",
  noWindowsFolder: "The Windows folder (SystemRoot) is not set, so Align cannot find Windows PowerShell.",
  badWindowsFolder: "The Windows folder (SystemRoot) is not a local drive path, so Align cannot find Windows PowerShell.",
  notStarted: "The desktop notifier could not be started.",
  timedOut: "The desktop notifier did not finish in time.",
  failed: "The desktop notifier reported an error.",
} as const;

// Line breaks and tabs, including the Unicode line and paragraph separators and NEL, become one space.
const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
// C0 and C1 control characters and DEL.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Invisible format characters (Unicode Cf): bidirectional marks, embeddings, overrides and isolates, zero-width
// characters, the soft hyphen, the byte order mark and the tag characters. They can make a banner read differently
// from its bytes, or hide text in it.
const FORMAT = /\p{Cf}/gu;
// Invisible characters that are not format characters: variation selectors (one per byte can spell hidden text), the
// combining grapheme joiner, the Hangul and Khmer fillers and the braille blank. One U+FE0F right after an emoji (its
// color form) is kept.
const INVISIBLE = /[\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\uFE00-\uFE0E\u{E0100}-\u{E01EF}]/gu;
const EMOJI_VS_REPEAT = /(\p{Extended_Pictographic}\uFE0F)\uFE0F+/gu;
const EMOJI_VS_STRAY = /(?<!\p{Extended_Pictographic})\uFE0F/gu;

let graphemes: Intl.Segmenter | undefined;

/**
 * Cleaned, single-line text of at most `max` code points (an over-long text ends in "..."). The cut falls between
 * grapheme clusters, so a flag, an emoji with a modifier or a letter with combining marks is never split.
 */
function cleanText(raw: unknown, max: number): string {
  const s = String(raw ?? "").toWellFormed().replace(LINE_BREAKS, " ").replace(CONTROL, "").replace(FORMAT, "")
    .replace(INVISIBLE, "").replace(EMOJI_VS_REPEAT, "$1").replace(EMOJI_VS_STRAY, "").replace(/ {2,}/g, " ").trim();
  if (Array.from(s).length <= max) return s;
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let out = "";
  let n = 0;
  for (const { segment } of graphemes.segment(s)) {
    const k = Array.from(segment).length;
    if (n + k > max - 3) break;
    out += segment;
    n += k;
  }
  return out.trimEnd() + "...";
}

/**
 * notify-send's body is markup (the freedesktop notification spec allows <b>, <i>, <a href> and <img> there), so a
 * body that holds "<a href=...>" or "<img src=...>" could become a link or load an image. Escaping &, < and > makes
 * it plain text; the summary (title) is never markup.
 */
function markupEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The darwin argv form: osascript reads options until its first plain argument, so a title or body that starts with
 * "-" (say "-e do shell script ...") would be read as another script line. A leading space keeps it plain text.
 */
function notOption(s: string): string {
  return s.startsWith("-") ? ` ${s}` : s;
}

/** An environment value; on win32 the name is matched without regard to case, as Windows does. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name]) return env[name];
  if (platform !== "win32") return undefined;
  const hit = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return (hit && env[hit]) || undefined;
}

/**
 * The absolute path of an executable regular file in a PATH folder, or null. Only absolute PATH folders count: an empty
 * or relative entry (which means align-d's working folder) is skipped, so a notifier is never picked up from there.
 * engine/wake.ts findOnPath does not skip them.
 */
function findOnPathDefault(bin: string, pathVar: string | undefined): string | null {
  for (const dir of (pathVar ?? "").split(path.delimiter).filter(Boolean)) {
    if (!path.isAbsolute(dir)) continue;
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* not here */
    }
  }
  return null;
}

/**
 * The fixed Windows PowerShell path under the Windows folder, or why there is none: the folder (SystemRoot) is unset,
 * or it is not a local drive path (a network path, a relative path, a NUL character).
 */
function windowsPowerShell(env: NodeJS.ProcessEnv): { exe: string } | { exe: null; note: string } {
  const root = envValue(env, "SystemRoot", "win32");
  if (!root) return { exe: null, note: NOTE.noWindowsFolder };
  if (root.includes("\0") || !/^[A-Za-z]:[\\/]/.test(root)) return { exe: null, note: NOTE.badWindowsFolder };
  return { exe: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") };
}

/** The PowerShell -EncodedCommand value for a script: base64 of its UTF-16LE bytes. */
function encodedCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * The real runner: execFile with an argv list, no shell, a hidden window on Windows, the given timeout, and output
 * read and discarded. Never rejects. Results: { code } when the program exited (0 is success); error "timed_out" when
 * it was stopped at the timeout, "output_too_large" when it printed more than 64 KB and was stopped, "signal" when
 * something else ended it with a signal, and "not_started" when it could not be started.
 */
export function realNotifyRunner(): NotifyRunner {
  return (file, args, opts) =>
    new Promise((resolve) => {
      try {
        const child = execFile(
          file,
          args,
          { env: opts.env, timeout: opts.timeoutMs, windowsHide: true, shell: false, maxBuffer: OUTPUT_MAX_BYTES, encoding: "utf8" },
          (err) => {
            if (!err) return resolve({ code: 0, error: null });
            const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
            if (typeof e.code === "number") return resolve({ code: e.code, error: null });
            if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ code: null, error: "output_too_large" });
            // killed is set only when execFile itself stopped the child, which (output size handled above) is the timeout.
            if (e.killed) return resolve({ code: null, error: "timed_out" });
            if (e.signal) return resolve({ code: null, error: "signal" });
            resolve({ code: null, error: "not_started" });
          },
        );
        child.stdin?.end();
      } catch {
        resolve({ code: null, error: "not_started" });
      }
    });
}

interface Launch { file: string; args: string[]; env: NodeJS.ProcessEnv }

/** A port that runs `launch(title, body, severity)` when `ready()` says it can, through `run` (default the real runner). */
function makePort(
  name: NotifyPort["name"],
  ready: () => { ok: true } | { ok: false; note: string },
  launch: (title: string, body: string, severity: "high" | "medium" | "low") => Launch,
  runner: NotifyRunner | undefined,
): NotifyPort {
  let run = runner;
  return {
    name,
    available: () => ready().ok,
    async show(title, body, severity) {
      const state = ready();
      if (!state.ok) return { ok: false, note: state.note };
      const sev = severity === "high" || severity === "medium" ? severity : "low";
      const l = launch(cleanText(title, TITLE_MAX) || "Align", cleanText(body, BODY_MAX), sev);
      try {
        run ??= realNotifyRunner();
        const r = await run(l.file, l.args, { timeoutMs: NOTIFY_TIMEOUT_MS, env: l.env });
        if (r && r.error === null && r.code === 0) return { ok: true, note: NOTE.shown };
        if (r?.error === "timed_out") return { ok: false, note: NOTE.timedOut };
        // It ran: a non-zero exit, a flood of output, or a signal from outside is the notifier's own failure.
        if (r && (r.error === null || r.error === "output_too_large" || r.error === "signal")) return { ok: false, note: NOTE.failed };
        return { ok: false, note: NOTE.notStarted };
      } catch {
        return { ok: false, note: NOTE.notStarted };
      }
    },
  };
}

/**
 * The desktop notifier for a platform. `env` is the environment the notifier runs with (and, on linux, the one whose
 * PATH and display variables decide availability). `run` and `findOnPath` are for tests; by default the real runner
 * and a PATH lookup are used, and only when show() is called.
 */
export function notifyPortFor(
  platform: NodeJS.Platform,
  deps: { env: NodeJS.ProcessEnv; run?: NotifyRunner; findOnPath?: (bin: string, path: string | undefined) => string | null },
): NotifyPort {
  const env = deps.env ?? {};
  if (platform === "darwin") {
    return makePort("osascript", () => ({ ok: true }), (title, body) => ({
      file: OSASCRIPT,
      args: [...OSA_SCRIPT, notOption(title), notOption(body)],
      env,
    }), deps.run);
  }
  if (platform === "linux") {
    const find = deps.findOnPath ?? findOnPathDefault;
    // A path once found is kept; "not found" is not, so installing notify-send later works without a restart.
    let found: string | null = null;
    const binary = (): string | null => {
      if (found === null) {
        try {
          found = find("notify-send", envValue(env, "PATH", platform));
        } catch {
          found = null;
        }
      }
      return found;
    };
    const ready = (): { ok: true } | { ok: false; note: string } => {
      if (!DESKTOP_SESSION_VARS.some((k) => !!envValue(env, k, platform))) return { ok: false, note: NOTE.noDesktop };
      return binary() ? { ok: true } : { ok: false, note: NOTE.noNotifySend };
    };
    return makePort("notify-send", ready, (title, body, severity) => ({
      file: binary() as string,
      args: ["--app-name=Align", `--urgency=${severity === "high" ? "critical" : severity === "medium" ? "normal" : "low"}`, "--", title, markupEscape(body)],
      env,
    }), deps.run);
  }
  if (platform === "win32") {
    const ps = windowsPowerShell(env);
    const exe = ps.exe;
    const ready = (): { ok: true } | { ok: false; note: string } => (ps.exe !== null ? { ok: true } : { ok: false, note: ps.note });
    return makePort("powershell-toast", ready, (title, body) => ({
      file: exe as string,
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCommand(WIN_TOAST_SCRIPT)],
      env: { ...env, ALIGN_NOTIFY_TITLE: title, ALIGN_NOTIFY_BODY: body },
    }), deps.run);
  }
  return { name: "none", available: () => false, show: async () => ({ ok: false, note: NOTE.noNotifier }) };
}
