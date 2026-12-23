// Mission mode switch (B6, D17): <supervision home>/mission-mode.json, written by `align mission enable|disable`.
//
//   { "v": 1, "enabled": <bool>, "allow_spawn": <bool>, "proof_id": <string|null>, "changed_at": <ms> }
//
// and, written by `align mission disable`, "by_agent": whether its shell carried a coding agent's marker. A switch that is
// off without it was changed without the command.
//
// Mission mode is the one switch of Mission Control: the mission MCP profile in Align's MCP registrations (mission-cli.ts
// rewrites them), and in align-d the worker, cloud leases and the mission tools. align-d also reads it on the hook path
// through missionEnabled(), so this module imports node builtins only. A missing,
// unreadable or invalid file means off. On POSIX the file must be a regular file owned by this user with no group or
// other permission bits; anything else is treated as off, because a widened file could have been written by anyone. On
// win32 (no POSIX mode bits or owner ids) only the type and size are checked. The platform and user id are injectable
// (MissionModeReadOptions) so the win32 rules are tested on any host.
// allow_spawn is the separate opt-in for starting worker sessions (PR 4, `align mission enable --allow-spawn`) and
// proof_id the signed confirmation (PR 3):
// `align mission enable` records a person's cli_override confirmation (D34) whose `what` names the command
// (mission_enable), the supervision home (missionEnableTarget) and what the switch turns on (missionEnableSha256), and
// writes its "hc_" id here. Inside align-d a check registered with setMissionModeCheck (D33 verify on read, the pinned
// verifier) decides whether that proof still holds: missionEnabled and spawnAllowed read a switch whose proof does not
// verify, or that has none (written before PR 3), as off. Without a registered check (the CLI, tests) the file alone
// decides, as before. Disabling writes proof_id null and needs no confirmation. It stops the notices the person relies
// on, so align-d sends one last notice unless the person ran it (missionStoppedNotice), and every view says that it is
// off for as long as it is (missionOffText).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface MissionModeV1 {
  v: 1;
  enabled: boolean;
  allow_spawn: boolean;
  proof_id: string | null;
  changed_at: number;
  /** Set by `align mission disable`: whether its shell carried a coding agent's marker (hooks/siblings.ts AGENT_ENV_MARKERS). */
  by_agent?: boolean;
}

/** Writes a file atomically with the given mode. Injectable so callers can test a failed write. */
export type MissionModeWriter = (file: string, data: Buffer, mode: number) => void;

export const MISSION_MODE_FILE = "mission-mode.json";
/** How long missionEnabled() reuses what it read for one home. */
export const MISSION_MODE_CACHE_MS = 2_000;
/** Largest switch file read; a real one is about 100 bytes. */
const MAX_BYTES = 4096;
/** Homes remembered by the cache; the oldest is dropped past this. */
const CACHE_MAX = 64;
const PROOF_ID = /^hc_[0-9a-f]{16}$/;
/** The cli_override command name an `align mission enable` confirmation carries (D34). */
export const MISSION_ENABLE_COMMAND = "mission_enable";
/** Who turns Mission Control on, and how. */
export const MISSION_ON_HOW = "A person can turn it on with `align mission enable` in their own terminal.";
/** What a client, a tool call or a command is told while Mission Control is off. */
export const MISSION_OFF_TEXT = `Mission Control is off. ${MISSION_ON_HOW}`;
/** What align-d prints, once, for a switch that is on without a proof that verifies (D17). */
export const MISSION_CONFIRM_TEXT = "Run align mission enable again to confirm it.";

export function missionModeFile(home: string): string {
  return path.join(home, MISSION_MODE_FILE);
}

export interface MissionModeReadOptions {
  /** Default process.platform. Only darwin and linux (anything but win32) check mode bits and the owner. */
  platform?: NodeJS.Platform | string;
  /** The user the file must belong to (default process.getuid(); null skips the owner check). */
  uid?: number | null;
}

const currentUid = (): number | null => (process.getuid ? process.getuid() : null);

/** The switch as stored, or null when the file is missing, unreadable or invalid (all of which mean off). */
export function readMissionMode(home: string, opts: MissionModeReadOptions = {}): MissionModeV1 | null {
  const file = missionModeFile(home);
  const platform = opts.platform ?? process.platform;
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > MAX_BYTES) return null;
    if (platform !== "win32") {
      if ((st.mode & 0o077) !== 0) return null;
      const uid = opts.uid === undefined ? currentUid() : opts.uid;
      if (uid !== null && st.uid !== uid) return null;
    }
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    if (doc.v !== 1 || typeof doc.enabled !== "boolean" || typeof doc.allow_spawn !== "boolean") return null;
    if (doc.proof_id !== null && !(typeof doc.proof_id === "string" && PROOF_ID.test(doc.proof_id))) return null;
    if (typeof doc.changed_at !== "number" || !Number.isSafeInteger(doc.changed_at) || doc.changed_at < 0) return null;
    return {
      v: 1, enabled: doc.enabled, allow_spawn: doc.allow_spawn, proof_id: doc.proof_id as string | null, changed_at: doc.changed_at,
      ...(!doc.enabled && typeof doc.by_agent === "boolean" ? { by_agent: doc.by_agent } : {}),
    };
  } catch {
    return null;
  }
}

/** Temp file in the same folder, then rename, so a reader sees the old file or the new one and never a partial one. */
function writeAtomic(file: string, data: Buffer, mode: number): void {
  const tmp = `${file}.align-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: "wx" });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * The target an `align mission enable` confirmation names: the supervision home as an absolute path, through the real
 * path of its deepest folder that exists, so the CLI and align-d name the same folder however each was given it, and
 * the name does not change when enable creates the home (on macOS a new home under /var/folders is named under
 * /private/var/folders both before and after).
 */
export function missionEnableTarget(home: string): string {
  const abs = path.resolve(home);
  const rest: string[] = [];
  for (let dir = abs; ; ) {
    try {
      return path.join(fs.realpathSync(dir), ...rest);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/** The sha256 an `align mission enable` confirmation carries: what the switch turns on ({ v, enabled, allow_spawn }). */
export function missionEnableSha256(allow_spawn: boolean): string {
  return crypto.createHash("sha256").update(`{"allow_spawn":${allow_spawn ? "true" : "false"},"enabled":true,"v":1}`).digest("hex");
}

/**
 * Write the switch (0600, atomically) and return what was written. `proof_id` is the "hc_" id of the person's
 * confirmation for an enable (D34); a disable, and an id that is not one, write null. `allow_spawn` (PR 4, `align
 * mission enable --allow-spawn`) is written true only for an enable with a proof id: the proof must be the one whose
 * sha256 is missionEnableSha256(true), which align-d's check (lock-watch.ts missionModeCheck) verifies against the
 * allow_spawn the file holds, so a switch whose allow_spawn was changed by hand reads as off there. Creates the
 * supervision home (0700) when it does not exist yet. The cache entry for this home is dropped, so a later
 * missionEnabled() in this process reads the new value.
 */
export function setMissionMode(
  home: string,
  enabled: boolean,
  now: number,
  write: MissionModeWriter = writeAtomic,
  proof_id: string | null = null,
  allow_spawn = false,
  by_agent = false,
): MissionModeV1 {
  const proof = enabled && typeof proof_id === "string" && PROOF_ID.test(proof_id) ? proof_id : null;
  const mode: MissionModeV1 = { v: 1, enabled, allow_spawn: proof !== null && allow_spawn === true, proof_id: proof, changed_at: Math.trunc(now), ...(enabled ? {} : { by_agent }) };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  write(missionModeFile(home), Buffer.from(JSON.stringify(mode) + "\n"), 0o600);
  cache.delete(home);
  return mode;
}

let cache = new Map<string, { at: number; mode: MissionModeV1 | null }>();

function cached(home: string, now: number, opts: MissionModeReadOptions): MissionModeV1 | null {
  // Keyed by home, plus the platform and user only when a caller overrides them (tests), so setMissionMode's
  // cache.delete(home) drops the entry every real caller uses.
  const key = opts.platform === undefined && opts.uid === undefined ? home : `${home}\u0000${opts.platform ?? ""}\u0000${opts.uid ?? ""}`;
  const hit = cache.get(key);
  if (hit && now >= hit.at && now - hit.at < MISSION_MODE_CACHE_MS) return hit.mode;
  const mode = readMissionMode(home, opts);
  cache.delete(key);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: now, mode });
  return mode;
}

/** align-d's proof checks, by supervision home (setMissionModeCheck). */
const checks = new Map<string, (mode: MissionModeV1, now: number) => boolean>();

/**
 * Register (or with null, remove) the check align-d applies to an enabled switch of this home: true when its proof
 * verifies (D33). align-d registers one at start and removes it at close; the CLI registers none.
 */
export function setMissionModeCheck(home: string, check: ((mode: MissionModeV1, now: number) => boolean) | null): void {
  if (check) checks.set(home, check);
  else checks.delete(home);
}

/** The switch when it is on and, in align-d, its proof holds; else null. */
function onMode(home: string, now: number, opts: MissionModeReadOptions): MissionModeV1 | null {
  const mode = cached(home, now, opts);
  if (mode?.enabled !== true) return null;
  const check = checks.get(home);
  if (!check) return mode;
  try {
    return check(mode, now) === true ? mode : null;
  } catch {
    return null;
  }
}

/**
 * Whether mission mode is on for this supervision home. Reads the file at most once every 2 s per home; inside align-d
 * a switch whose proof does not verify reads as off.
 */
export function missionEnabled(home: string, now: number = Date.now(), opts: MissionModeReadOptions = {}): boolean {
  return onMode(home, now, opts) !== null;
}

/**
 * What the page, `align top`, the brief and `align status` say for as long as Mission Control is off on a computer where
 * it was on: the switch file exists only there. Null while it is `on`, and where it never was.
 */
export function missionOffText(home: string, now: number = Date.now(), on: boolean = missionEnabled(home, now)): string | null {
  const file = fs.lstatSync(missionModeFile(home), { throwIfNoEntry: false });
  if (on || !file) return null;
  const mode = readMissionMode(home);
  // Changed without the command, the file can still hold the time of an earlier change: then its own time is the one.
  const how = !mode ? "" : mode.enabled ? ", because its approval does not verify"
    : ` since ${new Date(mode.by_agent === undefined ? file.mtimeMs : mode.changed_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}${mode.by_agent ? ", turned off from an agent's shell" : ""}`;
  return `Mission Control's notices are off${how}: Align sends none and checks no watches. Locks and held sends still apply. ${MISSION_ON_HOW}`;
}

/** What the same views say while the switch is on and the service that runs was started without the notices. */
export function missionKeptOffText(installed: boolean): string {
  return `Mission Control's notices are off, because Align's background service was started without them (--no-mission-control or ALIGN_MISSION_CONTROL=0): Align sends none and checks no watches. Locks and held sends still apply. To turn them on, run ${installed
    ? "`align supervise uninstall` (it keeps your rules and history), then `align supervise install --start`" : "`align supervise stop`, then `align supervise up`"}.`;
}

/** The last notice for a switch that went off; null when the person turned it off with the command. */
export function missionStoppedNotice(home: string): { title: string; body: string } | null {
  const mode = readMissionMode(home);
  if (mode?.by_agent === false) return null;
  const how = mode?.by_agent ? "`align mission disable` ran in an agent's shell."
    : mode?.enabled ? "Its approval does not verify any more." : "Its switch was changed or removed without `align mission disable`.";
  return {
    title: "Mission Control was turned off",
    body: `${how} This is the last notice: Align sends no more and checks no watches. Locks and held sends still apply. ${MISSION_ON_HOW}`,
  };
}

/** Write a switch file that was removed back as off, so that every view goes on saying so (missionOffText). Never over a file that is there. */
export function keepMissionOff(home: string, now: number = Date.now()): void {
  const off: MissionModeV1 = { v: 1, enabled: false, allow_spawn: false, proof_id: null, changed_at: now };
  try {
    fs.writeFileSync(missionModeFile(home), JSON.stringify(off) + "\n", { mode: 0o600, flag: "wx" });
  } catch {
    // The file is there, or the home is gone.
  }
}

/** Whether starting worker sessions is allowed: mission mode is on and the person opted in to spawning (PR 4). */
export function spawnAllowed(home: string, now: number = Date.now(), opts: MissionModeReadOptions = {}): boolean {
  return onMode(home, now, opts)?.allow_spawn === true;
}

/** Forget every cached read (tests, and callers that just changed the file another way). */
export function clearMissionModeCache(): void {
  cache = new Map();
}
