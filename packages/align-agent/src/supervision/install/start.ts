// Starting the local service without a terminal to keep open: what `align open` does while it is not running. An
// installed service that starts when the person signs in is started through the service manager, so there is one and
// not two. Any other start runs `align supervise up` as a process of its own, with the options the service last had.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { McStop } from "../mc-person.ts";
import { ensureHome } from "../paths.ts";
import { checkSupervisionHomePlace } from "../platform/perms.ts";
import { lastUpFlags } from "../up-flags.ts";
import { servicePortFor, UNIFIED_LABEL, type ServicePort, type ServiceSpec } from "./service.ts";

export interface StartDeps {
  platform?: NodeJS.Platform;
  /** The service manager (tests). */
  port?: ServicePort;
  /** Starts the service's own process, its output going to `log`. */
  run?: (args: string[], env: NodeJS.ProcessEnv, home: string, log: string) => { pid?: number; ended: () => boolean };
  waitMs?: number;
}

/** How long align open waits for the service to answer. A large ledger can take this long after an update. */
export const START_WAIT_MS = 30_000;

function runDetached(args: string[], env: NodeJS.ProcessEnv, home: string, log: string): { pid?: number; ended: () => boolean } {
  const out = fs.openSync(log, "a", 0o600);
  try {
    const here = fileURLToPath(import.meta.url);
    const cli = path.resolve(path.dirname(here), "..", "..", `cli${path.extname(here)}`);
    const child = spawn(process.execPath, [cli, ...args], { cwd: home, env, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
    let ended = false;
    child.on("exit", () => (ended = true)).on("error", () => (ended = true));
    child.unref();
    return { pid: child.pid, ended: () => ended };
  } finally {
    fs.closeSync(out);
  }
}

/** The last thing the service wrote to its log after `from`, without its "align:" prefix. */
function lastLine(log: string, from: number): string {
  try {
    const text = fs.readFileSync(log).subarray(from).toString("utf8");
    return (text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "").replace(/^align(?:-d)?: /, "");
  } catch {
    return "";
  }
}

/**
 * Start the service of `home` and wait until `answers`. Returns what was done, in a sentence. `env` is the caller's
 * environment with the Align home as ALIGN_HOME and `home` as ALIGN_SUPERVISION_HOME. Throws McStop when it did not start.
 */
export async function startInBackground(home: string, env: NodeJS.ProcessEnv, answers: () => Promise<boolean>, deps: StartDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  const { installedService } = await import("./unified.ts");
  const installed = installedService(home, platform);
  const flags = lastUpFlags(home) ?? installed?.flags ?? [];
  const log = path.join(home, "supervise.log");
  let ended = () => false;
  let what = "";
  let from = 0;
  if (installed?.atLogin && env.ALIGN_NO_SERVICE !== "1") {
    from = fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0;
    try {
      // startOnLogin false: start it, and leave alone whether it starts at sign-in.
      (deps.port ?? servicePortFor(platform)).load(UNIFIED_LABEL, installed.file, { startOnLogin: false } as ServiceSpec);
    } catch (e) {
      throw new McStop(`The installed Align background service did not start (${(e as Error).message.split("\n")[0]}).`, 1, "Look at it with `align supervise doctor`.");
    }
    what = "Started Align's installed background service.";
  } else {
    if (platform === "win32") {
      const place = checkSupervisionHomePlace(home, platform, env);
      if (!place.ok) throw new McStop(place.message, 1);
    }
    ensureHome(home, platform);
    from = fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0;
    const child = (deps.run ?? runDetached)(["supervise", "up", ...flags], env, home, log);
    ended = child.ended;
    what = `Started Align's background service${flags.length ? ` with ${flags.join(" ")}` : ""}${child.pid ? ` (process ${child.pid})` : ""}.`;
  }
  const until = Date.now() + (deps.waitMs ?? START_WAIT_MS);
  for (;;) {
    const over = ended() || Date.now() >= until;
    if (await answers()) return `${ended() ? "Align's background service is already running." : what} Stop it with \`align supervise stop\`.`;
    if (over) break;
    await delay(100);
  }
  const said = lastLine(log, from);
  if (ended()) throw new McStop(`Align's background service did not start${said ? `: ${said}` : "."}`, 1, `Its log is ${log}.`);
  throw new McStop("Align's background service has started and does not answer yet.", 1, `Run \`align open\` again in a minute. Its log is ${log}.`);
}
