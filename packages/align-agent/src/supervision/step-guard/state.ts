// What the step guard keeps on this computer between hooks (setting.ts lists the files). Every write goes to a new file
// that is then renamed, so a reader never sees half of one; a file that is missing, damaged or not private counts as none.
// Nothing here is sent anywhere.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPrivateFileStat } from "../platform/private-file.ts";
import type { Memory } from "./facts.ts";
import type { RecentStep } from "./second-look.ts";
import { guardDir } from "./setting.ts";

export const REQUEST_MAX = 6000;
const MEMORY_MAX_BYTES = 1024 * 1024;
const RECENT_MAX = 6;
const RECORD_MAX_BYTES = 64 * 1024;
export const COMMAND_KEPT = 4000;
/** A permit is good for this long, and only once. */
export const ALLOW_MS = 10 * 60_000;
export const STOP_KEPT_MS = 24 * 3_600_000;
const SESSION_KEPT_MS = 14 * 24 * 3_600_000;
export const LOG_KEPT_DAYS = 35;
/** How long a hook waits for another hook of the same session. After that it leaves this one step out of the memory. */
const LOCK_WAIT_MS = 150;
const LOCK_DEAD_MS = 2_000;
/** Cursor reports one shell call with two events; the second comes at most this long after the first. */
const SAME_CALL_MS = 60_000;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

export function readPrivate(file: string, max: number): string | null {
  try {
    if (!isPrivateFileStat(fs.lstatSync(file, { throwIfNoEntry: false }), process.platform, max)) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Without fsync: after a power cut the file may be damaged, and then it counts as none. */
export function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function parsed(file: string, max: number): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readPrivate(file, max) ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---- A session ------------------------------------------------------------------------------------------------------

const sessionFile = (home: string, app: string, session: string): string => path.join(guardDir(home), "sessions", sha(`${app}\0${session}`).slice(0, 32));

export const readRequest = (home: string, app: string, session: string): string => readPrivate(`${sessionFile(home, app, session)}.request`, REQUEST_MAX * 4) ?? "";
export const writeRequest = (home: string, app: string, session: string, request: string): void => writePrivate(`${sessionFile(home, app, session)}.request`, request.slice(0, REQUEST_MAX));

/** The memory as far as it can be read: a field that is missing or of another kind is the one of `fresh`. */
export function readMemory(home: string, app: string, session: string, fresh: Memory): Memory {
  const kept = parsed(`${sessionFile(home, app, session)}.json`, MEMORY_MAX_BYTES);
  if (!kept) return fresh;
  const out: Record<string, unknown> = { ...fresh };
  for (const [name, plain] of Object.entries(fresh)) {
    const v = kept[name];
    if (Array.isArray(plain)) {
      const kind = name === "shingles" ? "number" : "string";
      if (Array.isArray(v) && v.every((x) => typeof x === kind)) out[name] = v;
    } else if (typeof plain === "number") {
      if (typeof v === "number" && Number.isFinite(v)) out[name] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[name] = Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === "number"));
    }
  }
  return out as unknown as Memory;
}

/** The last steps of the session, kept only while the second look is on, already without secrets and cut (second-look.ts). */
export function readRecent(home: string, app: string, session: string): RecentStep[] {
  const steps = parsed(`${sessionFile(home, app, session)}.recent`, RECORD_MAX_BYTES)?.steps;
  return Array.isArray(steps) ? steps.filter((s) => typeof s?.command === "string" && typeof s?.output === "string").slice(-RECENT_MAX) : [];
}

/**
 * Change the memory with no other hook changing it at the same time, and add `recent` to the last steps. False when
 * another one held it for too long.
 */
export function changeMemory(home: string, app: string, session: string, fresh: Memory, change: (memory: Memory) => Memory, recent: readonly RecentStep[] = []): boolean {
  const file = `${sessionFile(home, app, session)}.json`;
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (const until = Date.now() + LOCK_WAIT_MS; ; ) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const held = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > LOCK_DEAD_MS) fs.rmSync(lock, { recursive: true, force: true });
      else if (Date.now() > until) return false;
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
    }
  }
  try {
    const next = change(readMemory(home, app, session, fresh));
    let text = JSON.stringify(next);
    if (Buffer.byteLength(text) > MEMORY_MAX_BYTES) {
      text = JSON.stringify(Object.fromEntries(Object.entries(next).map(([k, v]) => [k, Array.isArray(v) ? v.slice(-20) : v])));
    }
    writePrivate(file, text);
    if (recent.length) writePrivate(`${sessionFile(home, app, session)}.recent`, JSON.stringify({ steps: [...readRecent(home, app, session), ...recent].slice(-RECENT_MAX) }));
    return true;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

// ---- Stopped steps and permits ----------------------------------------------------------------------------------------

export interface StoppedStep {
  readonly id: string;
  /** The app, session, folder, tool and whole command: a permit is for these alone. */
  readonly hash: string;
  readonly at: number;
  readonly app: string;
  readonly tool: string;
  readonly cwd: string | null;
  /** The command, cut at COMMAND_KEPT characters. */
  readonly command: string;
  readonly cut: boolean;
  readonly reasons: readonly string[];
  /** The second look decided this one, for the request with this hash: its own few words, for the person only. */
  readonly look?: { readonly request: string; readonly why: string };
}

export const stepHash = (parts: readonly (string | null)[]): string => sha(JSON.stringify(parts));
/** The same step gets the same id, so an agent that repeats a stopped step asks the person for one permit, not several. */
export const stopId = (hash: string): string => BigInt(`0x${sha(`stop\0${hash}`).slice(0, 16)}`).toString(36).padStart(8, "0").slice(-8);

const stopFile = (home: string, id: string): string => path.join(guardDir(home), "stops", `${id}.json`);
const allowFile = (home: string, hash: string): string => path.join(guardDir(home), "allow", `${hash}.json`);

export const writeStop = (home: string, stop: StoppedStep): void => writePrivate(stopFile(home, stop.id), JSON.stringify(stop));

export function readStop(home: string, id: string, now = Date.now()): StoppedStep | null {
  if (!/^[0-9a-z]{8}$/.test(id)) return null;
  const s = parsed(stopFile(home, id), RECORD_MAX_BYTES) as unknown as StoppedStep | null;
  return s && s.id === id && typeof s.hash === "string" && /^[0-9a-f]{64}$/.test(s.hash) && stopId(s.hash) === id && now - s.at < STOP_KEPT_MS ? s : null;
}

export const writeAllow = (home: string, hash: string, now = Date.now()): void => writePrivate(allowFile(home, hash), JSON.stringify({ until: now + ALLOW_MS }));

/** Use up the permit for this step. Of two hooks that ask at once, the one that removes the file has it. */
export function takeAllow(home: string, hash: string, now = Date.now()): boolean {
  const file = allowFile(home, hash);
  const until = parsed(file, 1024)?.until;
  if (typeof until !== "number") return false;
  try {
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  return until > now && until <= now + ALLOW_MS;
}

/** Whether the app's other event for this very call let it through already (Cursor), and a note of this one if not. */
export function passedAlready(home: string, hash: string, other: string, now = Date.now()): boolean {
  const file = path.join(guardDir(home), "allow", `${hash}.${other}`);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return false;
  try {
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  return isPrivateFileStat(st, process.platform, 0) && now - st.mtimeMs < SAME_CALL_MS;
}
export const notePassed = (home: string, hash: string, event: string): void => writePrivate(path.join(guardDir(home), "allow", `${hash}.${event}`), "");

// ---- Counting and cleaning -----------------------------------------------------------------------------------------------

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
export const stepsFile = (home: string, day: string): string => path.join(guardDir(home), `steps-${day}`);

/** One more step judged today: a byte added to a file, which hooks running at once cannot lose. */
export function countStep(home: string, now = Date.now()): void {
  fs.appendFileSync(stepsFile(home, dayOf(now)), ".", { mode: 0o600 });
}

/** At most once a day, remove what is too old to use. */
export function cleanOld(home: string, now = Date.now()): void {
  const dir = guardDir(home);
  const mark = path.join(dir, "cleaned");
  if (now - (fs.lstatSync(mark, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 24 * 3_600_000) return;
  writePrivate(mark, "");
  const sweep = (sub: string, kept: number, which = /./): void => {
    const names = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
    for (const e of names.slice(0, 5_000)) {
      if (!which.test(e.name)) continue;
      const file = path.join(dir, sub, e.name);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st && now - st.mtimeMs > kept) fs.rmSync(file, { recursive: true, force: true });
    }
  };
  for (const [sub, kept, which] of [["sessions", SESSION_KEPT_MS], ["stops", STOP_KEPT_MS], ["allow", ALLOW_MS], ["cache", LOG_KEPT_DAYS * 86_400_000],
    ["", LOG_KEPT_DAYS * 86_400_000, /^(?:steps-|log\.jsonl\.1$)|\.tmp$/]] as [string, number, RegExp?][]) {
    try {
      sweep(sub, kept, which);
    } catch {
      /* no such folder yet */
    }
  }
}
