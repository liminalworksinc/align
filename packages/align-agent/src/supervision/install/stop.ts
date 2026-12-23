// `align supervise stop`: stop the local service of one supervision home, however it was started. A background service
// is stopped through launchd or systemd, so it is not started again at once. A foreground one gets the signal Ctrl-C
// sends, after its own /health says which process it is. The ledger, rules and registrations all stay.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePaths } from "../../paths.ts";
import { requestOptions, type Endpoint } from "../endpoint.ts";
import { blockRecordFile } from "../block-rules.ts";
import { layout } from "../paths.ts";
import { isListening } from "../socket.ts";
import { DEFAULT_PORT } from "../version.ts";
import { readRecord } from "./install.ts";
import { LABEL, serviceFile, UNIFIED_LABEL } from "./service.ts";

export interface StopDeps {
  platform?: NodeJS.Platform;
  /** Run a service manager command and return its output. Throws when it fails. */
  exec?: (command: string, args: string[]) => string;
  kill?: (pid: number) => void;
  /** How long to wait for the process to finish. */
  waitMs?: number;
}

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });

/** The process answering as Align on this endpoint, or null. */
function runningPid(endpoint: Endpoint): Promise<number | null> {
  return new Promise((resolve) => {
    const request = http.get({ ...requestOptions(endpoint), path: "/health", timeout: 2000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("error", () => resolve(null));
      res.on("end", () => {
        try {
          const pid = JSON.parse(text).pid;
          resolve(Number.isSafeInteger(pid) && pid > 1 ? pid : null);
        } catch {
          resolve(null);
        }
      });
    });
    request.on("error", () => resolve(null));
    request.on("timeout", () => request.destroy());
  });
}

const attempt = (fn: () => string): string | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

const text = (file: string) => attempt(() => fs.readFileSync(file, "utf8"));
const escaped = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Stop the service `label` if the service manager runs it from this home's own file. The label is shared by the whole
 * account, so a service installed for another supervision home is left alone. Returns how to start it again, or null.
 */
function stopService(home: string, userHome: string, label: string, exec: NonNullable<StopDeps["exec"]>, platform: NodeJS.Platform): string | null {
  const { kind, file } = serviceFile(userHome, platform, label);
  const definition = file && text(file);
  if (!file || !definition) return null;
  if (kind === "launchd") {
    if (!definition.includes(`<string>${escaped(home)}</string>`)) return null;
    const domain = `gui/${os.userInfo().uid}`;
    const loaded = attempt(() => exec("launchctl", ["print", `${domain}/${label}`]));
    if (!loaded?.split("\n").some((line) => line.trim() === `path = ${file}`)) return null;
    exec("launchctl", ["bootout", `${domain}/${label}`]);
    return `launchctl bootstrap ${domain} "${file}"`;
  }
  if (!definition.includes(`_HOME=${home.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`)) return null;
  const unit = `${label}.service`;
  const shown = attempt(() => exec("systemctl", ["--user", "show", unit, "--property=FragmentPath", "--property=ActiveState"]))?.split("\n");
  if (!shown?.includes(`FragmentPath=${file}`) || shown.includes("ActiveState=inactive")) return null;
  exec("systemctl", ["--user", "stop", unit]);
  return `systemctl --user start ${unit}`;
}

/** Hooks go on refusing what a block rule could cover while the service is stopped. */
function blockRulesHold(home: string): boolean {
  const record = attempt(() => fs.readFileSync(blockRecordFile(home), "utf8"));
  if (record === null) return false;
  try {
    return Object.values(JSON.parse(record)).some((list) => Array.isArray(list) && list.length > 0);
  } catch {
    return true;
  }
}

export async function stopSupervision(home: string, env: NodeJS.ProcessEnv, deps: StopDeps = {}): Promise<string[]> {
  const { platform = process.platform, exec = run, kill = (pid) => void process.kill(pid, "SIGTERM"), waitMs = 10_000 } = deps;
  const lay = layout(home);
  const userHome = resolvePaths(env).home;
  // The previous standalone service listened on a port. A port says nothing about the home, so its PID file must agree.
  const old = readRecord(home);
  const oldPid = async () => {
    const pid = old ? await runningPid(old.port ?? DEFAULT_PORT) : null;
    return pid !== null && attempt(() => fs.readFileSync(lay.pidFile, "utf8"))?.trim() === String(pid) ? pid : null;
  };
  const listening = async () => (await isListening(lay.socket)) || (await oldPid()) !== null;

  const wasListening = await listening();
  let restart: string | null = null;
  let failed: Error | null = null;
  if (env.ALIGN_NO_SERVICE !== "1") {
    for (const label of old ? [UNIFIED_LABEL, LABEL] : [UNIFIED_LABEL]) {
      try {
        restart = stopService(home, userHome, label, exec, platform) ?? restart;
      } catch (error) {
        failed = error as Error;
      }
    }
  }
  const gone = async () => {
    const until = Date.now() + waitMs;
    while (await listening()) {
      if (Date.now() >= until) return false;
      await delay(100);
    }
    return true;
  };
  // No service, or one that was loaded while a foreground process held the socket: stop the process that answers.
  if (!failed && wasListening && !(restart && (await gone()))) {
    const pid = (await runningPid(lay.socket)) ?? (await oldPid());
    if (pid === null) throw new Error(`Something answers at ${lay.socket}, but it does not say which process it is. Nothing was stopped.`);
    try {
      kill(pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  if (failed || !(await gone())) {
    const why = failed ? `the service manager refused: ${failed.message.split("\n")[0]}` : `it still answers after ${Math.round(waitMs / 1000)} seconds`;
    throw new Error(`Align supervision did not stop (${why}). Run \`align supervise doctor\`.`);
  }
  if (!wasListening && !restart) return ["Align supervision is not running."];
  return [
    "Stopped Align supervision. The ledger, your rules and the installed files stay.",
    restart ? `Start it again with \`${restart}\`. If it was installed with --start, it also starts when you next sign in.` : "Start it again with `align open`, which keeps its options, or with `align supervise up` and the same flags.",
    ...(blockRulesHold(home) ? ["Block rules still hold: until Align runs again, hooks refuse any action a block rule could cover. `align supervise uninstall` turns them off."] : []),
  ];
}
