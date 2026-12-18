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
 * What the agent is told when the supervision folder `align on` noted is gone (moved or deleted, `mv
 * ~/.align-local{,-old}`) after the hook saw a lock live in it: its locks, its mirror and align-d's socket went with it,
 * so Align cannot tell what is locked and the call is not run (R2-5). Putting the folder back, or running `align on`
 * (or `align doctor --fix`), which notes the folder in use again, is the person's to do (R3-20).
 */
export const HOME_GONE_TEXT = "Align's supervision folder is missing, and a lock was set in it, so Align cannot check this call against the person's locks, and the call was not run. Ask the person to put the folder back or run `align on` again; do not try another way.";

/**
 * The marker the hook keeps next to the supervision-home note (in the Align home) while it sees a lock live in the noted
 * supervision folder (R3-20): a noted folder that goes missing refuses calls only when it held a lock, so a trial folder
 * deleted later turns nothing off and refuses nothing.
 */
export const LOCK_SEEN_FILE = "supervision-lock-seen";

/**
 * Whether the supervision folder noted in `noteFile` (the Align home's supervision-home note, v3/armed.ts) is gone
 * while a lock was seen live in it: the note names an absolute folder that no longer exists, the folder that held it
 * does, and `seenFile` (LOCK_SEEN_FILE beside the note) is there. A missing note, a relative or unreadable one, a
 * missing parent (another machine's path) or no marker is not gone. Builtins only, three stats.
 */
export function notedHomeGone(noteFile: string, seenFile: string = path.join(path.dirname(noteFile), LOCK_SEEN_FILE)): boolean {
  try {
    if (fs.lstatSync(seenFile, { throwIfNoEntry: false }) === undefined) return false;
    const noted = fs.readFileSync(noteFile, "utf8").trim();
    if (!noted || !path.isAbsolute(noted) || noted.includes("\0")) return false;
    return fs.lstatSync(noted, { throwIfNoEntry: false }) === undefined && fs.lstatSync(path.dirname(noted), { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/**
 * Keep LOCK_SEEN_FILE in `workspaceHome` in step with whether a lock is live in the noted supervision folder (R3-20):
 * made when one is, removed when none is. One lstat when nothing changes. Never throws: without the marker a missing
 * folder refuses nothing, as before R2-5.
 */
export function noteLockSeen(workspaceHome: string, live: boolean): void {
  const file = path.join(workspaceHome, LOCK_SEEN_FILE);
  try {
    const there = fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (live && !there) fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" });
    else if (!live && there) fs.unlinkSync(file);
  } catch {
    /* another hook made or removed it first, or the Align home is not writable */
  }
}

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

/**
 * The offline check's refusal as the agent reads it: LATE_TEXT for FALLBACK_TEXT when align-d answered too late. Any
 * other text is returned as is. align-d runs on every platform Align supports (on Windows from PR 6, over its named
 * pipe and Task Scheduler service), so FALLBACK_TEXT's advice to start it holds everywhere.
 */
export function offlineRefusal(text: string | null, late: boolean | undefined): string | null {
  if (text === FALLBACK_TEXT && late === true) return LATE_TEXT;
  return text;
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
 * nobody rewrote after its last lock ended (align-d was stopped then, so it could not remove it). A mirror whose first
 * bytes do not give one reads as live. False when there is none or it cannot be found.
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
