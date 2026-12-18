// Mission mode switch (B6, D17): <supervision home>/mission-mode.json, written by `align mission enable|disable`.
//
//   { "v": 1, "enabled": <bool>, "allow_spawn": <bool>, "proof_id": <string|null>, "changed_at": <ms> }
//
// Mission mode turns on the mission MCP profile in Align's MCP registrations (mission-cli.ts rewrites them), and later
// PRs read it on align-d's hook path through missionEnabled(), so this module imports node builtins only. A missing,
// unreadable or invalid file means off. On POSIX the file must be a regular file owned by this user with no group or
// other permission bits; anything else is treated as off, because a widened file could have been written by anyone. On
// win32 (no POSIX mode bits or owner ids) only the type and size are checked. The platform and user id are injectable
// (MissionModeReadOptions) so the win32 rules are tested on any host.
// allow_spawn is the separate opt-in for starting worker sessions (PR 4) and proof_id the signed confirmation (PR 3);
// PR 1 always writes false and null.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface MissionModeV1 {
  v: 1;
  enabled: boolean;
  allow_spawn: boolean;
  proof_id: string | null;
  changed_at: number;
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
    return { v: 1, enabled: doc.enabled, allow_spawn: doc.allow_spawn, proof_id: doc.proof_id as string | null, changed_at: doc.changed_at };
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
 * Write the switch (0600, atomically) and return what was written. PR 1 always writes allow_spawn false and proof_id
 * null. Creates the supervision home (0700) when it does not exist yet. The cache entry for this home is dropped, so a
 * later missionEnabled() in this process reads the new value.
 */
export function setMissionMode(home: string, enabled: boolean, now: number, write: MissionModeWriter = writeAtomic): MissionModeV1 {
  const mode: MissionModeV1 = { v: 1, enabled, allow_spawn: false, proof_id: null, changed_at: Math.trunc(now) };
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

/** Whether mission mode is on for this supervision home. Reads the file at most once every 2 s per home. */
export function missionEnabled(home: string, now: number = Date.now(), opts: MissionModeReadOptions = {}): boolean {
  return cached(home, now, opts)?.enabled === true;
}

/** Whether starting worker sessions is allowed: mission mode is on and the person opted in to spawning (PR 4). */
export function spawnAllowed(home: string, now: number = Date.now(), opts: MissionModeReadOptions = {}): boolean {
  const mode = cached(home, now, opts);
  return mode?.enabled === true && mode.allow_spawn === true;
}

/** Forget every cached read (tests, and callers that just changed the file another way). */
export function clearMissionModeCache(): void {
  cache = new Map();
}
