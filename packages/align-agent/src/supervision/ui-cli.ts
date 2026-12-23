// `align top` and `align open` (PLAN PR 6 task 10, pr6.md 2.3). env is the supervision environment (supervisionEnv:
// ALIGN_HOME is the supervision home); both commands talk to align-d over its private endpoint, layout(home).socket
// (the Unix socket, or the Windows named pipe with the D40 proof), through ui/client.ts.
//
// align top: ui/tui.ts runTop with the real terminal. A loosening that needs the person in a terminal runs here, in
// this process, through mc-cli.ts mcCommand (that command makes the person check and asks for the approval key).
// --offline reads the ledger read-only (ui/state.ts readOnlyState) while align-d is not running.
//
// align open [--print] [--stop]: starts align-d in the background when it is not running (install/start.ts) and says so
// on stderr. POST /ui/open makes align-d start its 127.0.0.1 listener and write a launch file (D43). The reply's URL
// must have the one-time link shape and its launch file must pass the opener's path check (platform/opener.ts
// isLaunchFilePath, inside <home>/ui-launch) before anything is printed or started. The line
// "Mission Control: <url> (link works once, for 60 seconds)" always goes to stdout (never into a program's arguments);
// then the opener starts the browser on the launch file, unless --print, ALIGN_NO_BROWSER, an SSH session or no
// display (the opener says which). --stop asks align-d to close the listener (POST /ui/close).
//
// The browser starter (browserRun) runs one program with an argument list, never a shell, with no console window, as
// a detached start: it waits at most BROWSER_WAIT_MS for the program to finish, so a launcher that stays running (on
// some Linux desktops xdg-open runs the browser in the foreground) cannot keep align open waiting. On Windows the
// program is rundll32.exe from System32 by full path (platform/perms.ts systemProgramPath), started in System32; on
// macOS, Linux and WSL it is found on PATH.
import child_process from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Endpoint } from "./endpoint.ts";
import { startInBackground } from "./install/start.ts";
import { mcCommand, parseOptions, type McIo } from "./mc-cli.ts";
import { McStop } from "./mc-person.ts";
import { pathLookup } from "./platform/clipboard.ts";
import { isLaunchFilePath, openerFor, type OpenerPort } from "./platform/opener.ts";
import { systemProgramPath } from "./platform/perms.ts";
import { layout } from "./paths.ts";
import { isListening } from "./socket.ts";
import { uiClient, type UiClient } from "./ui/client.ts";
import { LAUNCH_CODE_TTL_MS } from "./ui/server.ts";
import { localDayStart, readOnlyState, type UiStateV1 } from "./ui/state.ts";
import { clientErrorText, cleanText, NO_UI_TEXT, runTop, SERVICE_SLOW_TEXT, STOPPING_TEXT, type TopDeps } from "./ui/tui.ts";
import { missionOffNow } from "./mission-cli.ts";
import { workspaceReader } from "./ui/workspace.ts";
import { VERSION } from "./version.ts";

export const OPEN_USAGE = [
  "Usage: align open [--print] [--stop]",
  "Open Mission Control in your browser: your agents on this computer and what they need from you. Align's background",
  "service serves it and is started if it is not running. Your team's plan is in the web app that align start runs.",
  "  --print   print the link instead of opening a browser",
  "  --stop    close the Mission Control page in the background service",
].join("\n");

/** The one-time link align-d hands out (pr6.md 2.3): loopback, the /ui page, the launch code in the fragment. */
export const UI_LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/ui#c=[a-f0-9]{32}$/;
/** A reply from POST /ui/open that is not a link and launch file this version trusts. */
export const BAD_LAUNCH_TEXT = "The background service sent a Mission Control link this version of align does not trust, so nothing was opened. Stop it with `align supervise stop`, then run `align open` again.";
/** How long align open waits for an answer: longer than align top, which asks again every second. */
const OPEN_TIMEOUT_MS = 15_000;
/** How long the browser starter waits for the starting program to finish before leaving it running. */
export const BROWSER_WAIT_MS = 5_000;

/** What align open says after the browser was started. */
export const OPENED_TEXT = "Opened in your browser.";
/**
 * The same on Linux, where a browser installed as a Snap or a Flatpak (Ubuntu's default Firefox is a Snap) may not
 * read a file in a hidden folder such as ~/.align-local, and shows a file error while xdg-open reports success.
 */
export const OPENED_LINUX_TEXT = "Opened in your browser. If the page shows a file error (a Snap or Flatpak browser cannot read the launch file), open the link above instead.";

/** The line align open prints: on stdout only, never in a program's arguments. */
export function linkLine(url: string): string {
  return `Mission Control: ${url} (link works once, for ${Math.round(LAUNCH_CODE_TTL_MS / 1000)} seconds)`;
}

export interface UiCliDeps {
  out?: (text: string) => void;
  err?: (text: string) => void;
  platform?: NodeJS.Platform;
  /** The browser opener (tests give a fake or one built on a recording run); default openerFor with browserRun. */
  opener?: OpenerPort;
  /** Parts of align top's terminal and timers to replace (tests). */
  top?: Partial<TopDeps>;
  /** align-d's endpoint; default layout(home).socket. */
  endpoint?: Endpoint;
  /** The client for that endpoint; default uiClient(endpoint). */
  client?: UiClient;
  /** The workspace agent's home (mc-cli.ts McOptions): for a command align top runs in this process, and a started service. */
  workspaceHome?: string;
  /** Starts the service and says what it did (tests). */
  start?: (home: string, env: NodeJS.ProcessEnv) => Promise<string>;
}

interface Ctx {
  out: (text: string) => void;
  err: (text: string) => void;
  platform: NodeJS.Platform;
  home: string;
  client: UiClient;
}

function context(env: NodeJS.ProcessEnv, deps: UiCliDeps, timeoutMs?: number): Ctx {
  const platform = deps.platform ?? process.platform;
  const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined, platform).home;
  return {
    out: deps.out ?? ((t) => void process.stdout.write(t)),
    err: deps.err ?? ((t) => void process.stderr.write(t)),
    platform,
    home,
    client: deps.client ?? uiClient(deps.endpoint ?? layout(home, platform).socket, timeoutMs),
  };
}

// ---- align open ------------------------------------------------------------------------------------------------------

/**
 * The browser starter for platform/opener.ts (see the header). Rejects when the program is not found, cannot start, or
 * exits with a failure within BROWSER_WAIT_MS.
 */
export function browserRun(o: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
  spawn?: typeof child_process.spawn;
  waitMs?: number;
}): (cmd: string, args: readonly string[]) => Promise<void> {
  const which = o.which ?? pathLookup(o.platform, o.env);
  const spawn = o.spawn ?? child_process.spawn;
  const waitMs = o.waitMs ?? BROWSER_WAIT_MS;
  return (cmd, args) =>
    new Promise<void>((resolve, reject) => {
      let file: string;
      let cwd: string | undefined;
      try {
        if (o.platform === "win32") {
          file = systemProgramPath(cmd, o.env);
          cwd = path.win32.dirname(file);
        } else {
          const found = which(cmd);
          if (!found || !path.posix.isAbsolute(found)) {
            const e = new Error(`${cmd} was not found on PATH.`) as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          file = found;
        }
      } catch (e) {
        reject(e);
        return;
      }
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const child = spawn(file, [...args], {
        ...(cwd ? { cwd } : {}),
        shell: false,
        stdio: "ignore",
        windowsHide: true,
        detached: o.platform !== "win32",
      });
      const timer = setTimeout(() => {
        child.unref();
        settle();
      }, waitMs);
      child.once("error", (e) => settle(e));
      child.once("exit", (code, signal) => {
        if (code === 0) settle();
        else settle(new Error(`${path.basename(file)} stopped ${signal ? `on ${signal}` : `with exit code ${code}`}.`));
      });
    });
}

/** The production opener: openerFor with browserRun, a PATH lookup and a file read that gives null on any error. */
export function defaultOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): OpenerPort {
  return openerFor({
    platform,
    env,
    run: browserRun({ platform, env }),
    which: pathLookup(platform, env),
    readFile: (f) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return null;
      }
    },
    home,
  });
}

function usageStop(message: string, usage: string): never {
  throw new McStop(`${message}\n${usage}`, 2);
}

/** The error for a reply that is not 200. */
function replyStop(status: number, json: unknown): McStop {
  if (status === 404) return new McStop(NO_UI_TEXT, 1);
  if (status === 503) return new McStop(STOPPING_TEXT, 1);
  const j = json && typeof json === "object" ? (json as { error?: unknown; message?: unknown }) : {};
  const said = cleanText(j.message) || cleanText(j.error);
  return new McStop(`The Align background service answered ${status}${said ? `: ${said}` : "."}`, 1);
}

async function post(c: Ctx, route: string): Promise<{ status: number; json: any }> {
  try {
    return await c.client.post(route, {});
  } catch (e) {
    const said = clientErrorText(e);
    throw new McStop(said === SERVICE_SLOW_TEXT ? `${said} Try again in a moment.` : said, 1);
  }
}

const workspaceHomeOf = (env: NodeJS.ProcessEnv, deps: UiCliDeps): string => deps.workspaceHome ?? path.join(env.HOME || os.homedir(), ".align");

/** Start align-d when nothing answers at its endpoint, and say so. Null when it runs. */
async function startIfDown(c: Ctx, env: NodeJS.ProcessEnv, deps: UiCliDeps): Promise<string | null> {
  const answers = () => isListening(layout(c.home, c.platform).socket).catch(() => false);
  if (deps.client || deps.endpoint !== undefined || (await answers())) return null;
  c.err("Align's background service is not running. Starting it...\n");
  const caller = { ...env, ALIGN_HOME: workspaceHomeOf(env, deps), ALIGN_SUPERVISION_HOME: c.home };
  const said = await (deps.start ?? ((home, e) => startInBackground(home, e, answers, { platform: c.platform })))(c.home, caller);
  c.err(`${said}\n`);
  // On Windows the endpoint has its name only after the first start.
  c.client = uiClient(layout(c.home, c.platform).socket, OPEN_TIMEOUT_MS);
  return said;
}

/**
 * Ask align-d for a one-time link and open it (see the header), starting align-d first when it is not running. Returns
 * the lines shown (also written with c.out), so align top can show the same words. Throws McStop when the link could
 * not be made.
 */
async function openFlow(c: Ctx, env: NodeJS.ProcessEnv, deps: UiCliDeps, print: boolean): Promise<string> {
  const started = await startIfDown(c, env, deps);
  const r = await post(c, "/ui/open");
  if (r.status !== 200) throw replyStop(r.status, r.json);
  const j = r.json && typeof r.json === "object" ? (r.json as { url?: unknown; launch_file?: unknown }) : {};
  if (typeof j.url !== "string" || !UI_LINK.test(j.url) || !isLaunchFilePath(j.launch_file, c.platform, c.home)) throw new McStop(BAD_LAUNCH_TEXT, 1);
  const lines = [...(started ? [started] : []), linkLine(j.url)];
  c.out(`${lines.at(-1)}\n`);
  if (print) return lines.join("\n");
  const opener = deps.opener ?? defaultOpener(c.platform, env, c.home);
  let note: string;
  try {
    const how = await opener.open(j.launch_file);
    note = how === "printed" ? (opener.reason ?? "The link was printed instead of opened.") : c.platform === "linux" ? OPENED_LINUX_TEXT : OPENED_TEXT;
  } catch (e) {
    note = `The browser could not be started (${cleanText((e as Error)?.message) || "no reason given"}), so use the link above.`;
  }
  lines.push(note);
  c.out(`${note}\n`);
  return lines.join("\n");
}

/** `align open [--print] [--stop]`. 0 when the link was printed (and opened, if it could be) or the page closed. */
export async function openCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: UiCliDeps = {}): Promise<number> {
  const c = context(env, deps, OPEN_TIMEOUT_MS);
  try {
    const o = parseOptions(argv, { flags: ["print", "stop"] }, (m) => usageStop(m, OPEN_USAGE));
    if (o.pos.length) usageStop(`align open takes no arguments (got ${cleanText(o.pos[0]).slice(0, 40)}).`, OPEN_USAGE);
    if (o.flags.has("print") && o.flags.has("stop")) usageStop("Give --print or --stop, not both.", OPEN_USAGE);
    if (o.flags.has("stop")) {
      const r = await post(c, "/ui/close");
      if (r.status !== 200) throw replyStop(r.status, r.json);
      c.out(r.json?.closed === true ? "Mission Control is closed. Its open browser pages stop working.\n" : "Mission Control was not open.\n");
      return 0;
    }
    await openFlow(c, env, deps, o.flags.has("print"));
    return 0;
  } catch (e) {
    if (e instanceof McStop) {
      c.err(`align: ${e.message}${e.hint ? ` ${e.hint}` : ""}\n`);
      return e.code;
    }
    throw e;
  }
}

// ---- align top -------------------------------------------------------------------------------------------------------

/** The state from the ledger, read-only, while align-d is not running (`align top --offline`). */
export function offlineState(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, now: number, workspaceHome?: string): UiStateV1 | null {
  return readOnlyState(layout(home, platform).db, {
    now,
    dayStart: localDayStart(now),
    home: env.HOME || env.USERPROFILE || os.homedir() || null,
    platform,
    version: VERSION,
    // align-d is not running, so none of its parts run. The offline banner says so.
    service: { guardrails: false, steering: false, wake: false },
    confirm: "none",
    offline: true,
    workspace: workspaceHome ? workspaceReader({ ...env, ALIGN_HOME: workspaceHome }, home) : null,
    mission_off: missionOffNow(home),
  });
}

/** `align top` (ui/tui.ts runTop) wired to align-d's endpoint, the terminal and this process. */
export async function topCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: UiCliDeps = {}): Promise<number> {
  const c = context(env, deps);
  const io: McIo = { out: c.out, err: c.err };
  const t = deps.top ?? {};
  const stdout: TopDeps["stdout"] = t.stdout ?? (deps.out ? { isTTY: false, columns: 80, write: (s: string) => c.out(s) } : process.stdout);
  const quiet: McIo = { out: () => {}, err: () => {} };
  const top: TopDeps = {
    client: t.client ?? c.client,
    stdin: t.stdin ?? process.stdin,
    stdout,
    env: t.env ?? env,
    platform: t.platform ?? c.platform,
    now: t.now ?? Date.now,
    runCli: t.runCli ?? ((words) => mcCommand(words[0], words.slice(1), env, io, deps.workspaceHome ? { workspaceHome: deps.workspaceHome } : {})),
    openUi:
      t.openUi ??
      (async () => {
        try {
          return await openFlow({ ...c, ...quiet }, env, deps, false);
        } catch (e) {
          return e instanceof McStop ? e.message : clientErrorText(e);
        }
      }),
    offline: t.offline ?? (() => offlineState(c.home, c.platform, env, Date.now(), workspaceHomeOf(env, deps))),
    setInterval: t.setInterval ?? setInterval,
    clearInterval: t.clearInterval ?? clearInterval,
    err: t.err ?? c.err,
    signals: t.signals ?? (t.stdin ? undefined : (process as unknown as TopDeps["signals"])),
    exit: t.exit ?? (t.stdin ? undefined : (code: number) => process.exit(code)),
  };
  return runTop(argv, top);
}
