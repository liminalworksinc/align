// What the hook clients share about the lock mirror without loading the engine (B4.6 PR 3 row): the refusal texts of
// the offline lock check, how long a checked PreToolUse waits for align-d while a lock is live, and the one lstat that
// says whether a lock is live. src/hook.ts reads it on every tool call (its deadline and its failure path), so it loads
// node builtins and the pure private-file check only (which src/hook.ts already loads through pause.ts). mission-lock.ts
// (the offline check itself) and workspace-hook.ts re-export what they use.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPrivateFileStat } from "./platform/private-file.ts";

/** The lock mirror align-d keeps in the supervision home while a lock is live (engine/lock-mirror.ts). */
export const MIRROR_FILE = "mission-locks.json";
/** The largest mirror a reader accepts (lockMirrorText keeps it within this). */
export const MIRROR_MAX_BYTES = 256 * 1024;

/** B7: what the agent is told when the offline check stops a call. */
export const FALLBACK_TEXT = "Align could not reach its background service to check this call, and a lock is set here, so the call was not run. Start it with `align supervise up`, then try again.";
/**
 * What the agent is told instead of FALLBACK_TEXT when align-d took the call but did not answer in time (it is
 * running, so starting it is not the fix).
 */
export const LATE_TEXT = "Align's background service did not answer in time to check this call, and a lock is set here, so the call was not run. Try again in a moment.";
/**
 * What the agent is told instead of FALLBACK_TEXT where align-d cannot run (Windows until its named pipe and service
 * land, PR 6): `align supervise up` cannot start it there, and a Windows lock cannot be ended early (D21).
 */
export const WINDOWS_OFFLINE_TEXT = "A lock is set here, and Align cannot check this call on Windows yet because its background service does not run there, so the call was not run. The lock ends at the time it was set to end (--ttl).";

/**
 * How long a PreToolUse call waits for align-d while a lock is live (align-d keeps the lock mirror only then). A reply
 * that comes later is not read, and the offline check then refuses what a lock would hold: on a retry of an approved
 * send align-d has already spent the approval, so a slow align-d must not cost the person a second approval. Unlocked
 * calls keep the short wait (workspace-hook.ts).
 */
export const LOCKED_OBSERVATION_TIMEOUT_MS = 1_000;

/**
 * The supervision home a hook client uses when no variable names one: `.align-local` in the user's home, read the way
 * the CLI finds it (src/paths.ts resolvePaths: HOME, else the account's home, which is USERPROFILE on Windows, where a
 * coding app often starts its hooks without HOME, and the passwd entry elsewhere). The CLI writes the lock mirror
 * there, so the hook must look there, also when a harness starts it with neither variable set.
 */
export function defaultSupervisionHome(env: NodeJS.ProcessEnv = process.env, homedir: () => string = os.homedir): string {
  let home = env.HOME || env.USERPROFILE || "";
  if (!home) {
    try {
      home = homedir();
    } catch {
      home = "";
    }
  }
  // No home at all: a folder that is never there, never the file system root.
  return home ? path.join(home, ".align-local") : path.join(os.tmpdir(), "align-no-home", ".align-local");
}

/** Whether align-d can run on this platform in this build (no Windows named pipe yet; PR 6 brings it). */
export function serviceRunsOn(platform: NodeJS.Platform): boolean {
  return platform !== "win32";
}

/**
 * The offline check's refusal as the agent reads it: LATE_TEXT for FALLBACK_TEXT when align-d answered too late, and
 * WINDOWS_OFFLINE_TEXT for it where align-d cannot run. Any other text is returned as is.
 */
export function offlineRefusal(text: string | null, late: boolean | undefined, platform: NodeJS.Platform = process.platform): string | null {
  if (text !== FALLBACK_TEXT) return text;
  if (late === true) return LATE_TEXT;
  return serviceRunsOn(platform) ? text : WINDOWS_OFFLINE_TEXT;
}

/**
 * The file in the supervision home whose presence says some mission has a check command, so the Proof Gate may hold
 * a stop here (engine/verify-gate.ts writes it in setVerifyCmd and syncProofGateFlag). The hook clients read it before
 * they wait MISSION_STOP_TIMEOUT_MS for align-d's answer at a stop; with no flag a stop keeps the short wait.
 */
export const PROOF_GATE_FLAG = "proof-gate-armed";

/**
 * Whether the Proof Gate may hold a stop on this machine: PROOF_GATE_FLAG is in `home` (one lstat). A missing flag only
 * shortens the client's wait at a stop; align-d still answers with the gate when it answers in time.
 */
export function proofGateArmed(home: string): boolean {
  try {
    return fs.lstatSync(path.join(home, PROOF_GATE_FLAG), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** How many leading bytes of the mirror lockMirrorPresent reads: enough for `{"live_until":<ms>,`. */
const LIVE_UNTIL_PREFIX_BYTES = 40;

/**
 * Whether the lock mirror in this supervision home holds a lock at `now`: it is there as a private regular file of at
 * most MIRROR_MAX_BYTES (one lstat, the same test mission-lock.ts readLockMirror makes, so the two never disagree about
 * a mirror another program widened; align-d writes it only while a lock is live and removes it when nothing is), and
 * the end time written first in it (`live_until`, engine/lock-mirror.ts) has not passed. That end time covers a mirror
 * nobody rewrote after its last lock ended (Windows has no align-d to remove it). A mirror whose first bytes do not
 * give one reads as live. False when there is none or it cannot be found.
 */
export function lockMirrorPresent(home: string, now: number = Date.now(), platform: NodeJS.Platform = process.platform): boolean {
  const file = path.join(home, MIRROR_FILE);
  try {
    if (!isPrivateFileStat(fs.lstatSync(file, { throwIfNoEntry: false }), platform, MIRROR_MAX_BYTES)) return false;
  } catch {
    return false;
  }
  const until = liveUntilOf(file);
  return until === null || until > now;
}

/** The `live_until` time at the start of a mirror file, or null when its first bytes do not give one. */
function liveUntilOf(file: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(LIVE_UNTIL_PREFIX_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /^\{"live_until":(\d{1,16})[,}]/.exec(buf.toString("latin1", 0, n));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* closed already */
      }
    }
  }
}
