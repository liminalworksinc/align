// Whether the step guard is on, and its log. Every hook imports this, so it uses Node built-ins only, and with the guard
// off (no setting file) a hook takes one look at one path and loads nothing more.
//
// <supervision home>/step-guard/ (0700, files 0600, never synced or uploaded):
//   mode             "watch" or "stop"; no file is off
//   look.json        the person's yes to the second look (look-setting.ts); no file is off
//   log.jsonl        one line per stop, look, override and fault: time, app, reasons, never the command
//   steps-<date>     one byte per step judged that day
//   sessions/        what the guard remembers of a session, and the person's last request
//   cache/           Node's compiled form of the guard's modules, which makes a hook start faster
//   stops/, allow/   the steps it stopped (with their commands), and the person's single-use permits
import fs from "node:fs";
import path from "node:path";
import { isPrivateFileStat } from "../platform/private-file.ts";

export type GuardMode = "off" | "watch" | "stop";

export interface GuardLine {
  /** Epoch milliseconds. */
  readonly t: number;
  readonly app: string | null;
  /** `own`: an agent tried a guard command or a file of Align's. `allow`: the person let a stopped step through. */
  readonly v: "stop" | "look" | "own" | "allow" | "error";
  readonly mode?: GuardMode;
  readonly id?: string;
  readonly reasons?: readonly string[];
  /** The person's permit let this one through, so it is no stop. */
  readonly allowed?: boolean;
  /** What the second look said when it was asked: its decision, or why there was none. */
  readonly look?: "stop" | "go" | string;
}

export const LOG_MAX_BYTES = 1024 * 1024;

export const guardDir = (home: string): string => path.join(home, "step-guard");
export const guardSetting = (home: string): string => path.join(guardDir(home), "mode");
export const guardLog = (home: string): string => path.join(guardDir(home), "log.jsonl");

export function guardOn(home: string): boolean {
  try {
    return fs.statSync(guardSetting(home), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** Whether the second look may be on. One look at one path, for the time a hook sets aside; look-setting.ts reads it. */
export const lookOn = (home: string): boolean => fs.existsSync(path.join(guardDir(home), "look.json"));

/** The setting, or null when there is one that is not a private file with a known word in it. */
export function guardMode(home: string): GuardMode | null {
  try {
    const st = fs.lstatSync(guardSetting(home), { throwIfNoEntry: false });
    if (!st) return "off";
    if (!isPrivateFileStat(st, process.platform, 64)) return null;
    const word = fs.readFileSync(guardSetting(home), "utf8").trim();
    return word === "watch" || word === "stop" ? word : null;
  } catch {
    return null;
  }
}

/** Add a line to the log. Never throws. */
export function noteGuard(home: string, line: Omit<GuardLine, "t">, now = Date.now()): void {
  try {
    const file = guardLog(home);
    if ((fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0) >= LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${JSON.stringify({ t: now, ...line })}\n`, { mode: 0o600 });
  } catch {
    /* the coding app goes on */
  }
}
