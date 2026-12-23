// The lock watch (D33): align-d guards the person proof chain and the lock rows in memory, because verify on read only
// checks rows that still exist and trusts whatever key the approvals store names, and a program running as the same
// user can write both files.
//
// 1. Key pin. At start align-d reads the enrollment in <home>/approvals/state.db (read-only) and pins its device id and
//    public key; approvals/pin.json records { v: 1, device_id, pinned_at } (0600). A key that differs from the one
//    pin.json names raises a high notification. With no key at start, the first key seen is pinned and a medium
//    notification says a key was set up. A key that changes while align-d runs is never trusted: pinnedVerifier refuses
//    every proof from then on, a high notification says so (KEY_CHANGED_TEXT, B7), and only a restart pins again.
// 2. Lock snapshot. The watch keeps every live scope_modes and permanent_boundaries row (as stored), the live call and
//    its call pauses, and the align.db file identity (dev and inode). It reconciles every LOCK_WATCH_INTERVAL_MS and,
//    through lockWatchStale, inside checkMission before the missionStateLive shortcut whenever PRAGMA data_version
//    moved (only other connections' commits move it). A row that vanished, whose lock columns changed, or that was
//    turned off without a proof that verifies against the pin, is written back as the snapshot holds it, in one tx():
//    then the lock mirror is rewritten, one high notification is queued (LOCK_RESTORED_TEXT, dedupe 10 minutes) and one
//    stderr line is written. A row that reached its own expires_at, or ended with an ended_proof_id or removed_proof_id
//    that verifies, leaves the snapshot; so does an ended row the prune removed at the end of its retention
//    (SCOPE_MODE_RETENTION_MS). An unrestricted row loosens rather than locks, so it is not in the snapshot, but once
//    it ended the watch remembers it: written back to active with SQL, it is ended again the same way. A replaced
//    align.db raises a high notification; align-d keeps enforcing from the connection it opened.
// 3. Revoked decisions. Every confirmation the watch sees revoked (a Mission Pass turned off or replaced, a mission
//    mode enable after align mission disable, an ended unrestricted row) is remembered by its signature for the life
//    of the connection: readers refuse that decision from then on, and a row carrying it that no longer reads as
//    revoked (bound_to written back, or a copy under another id) is marked revoked again and counts as a lock put back.
//    A write that undoes a revocation before the watch first sees it is not caught (Known limits 1).
//
// Writes go through each table's own writer (D13; LEAF open finding 2(b) decided this way): modes.ts restoreModeRow,
// boundaries.ts restoreBoundaryRow and fleet.ts restoreCallPause (whose pauses go through mailbox.ts control()). This
// module only reads by SQL and calls them. A tick that sees no outside write costs two prepared selects (the data
// version here, the enrollment in the approvals store) and one stat of align.db; nothing awaits inside tx().
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stmt, tx, type Db } from "../db/open.ts";
import { writeAtomic } from "../install/fsx.ts";
import { MISSION_CONFIRM_TEXT, MISSION_ENABLE_COMMAND, MISSION_MODE_CACHE_MS, missionEnableSha256, missionEnableTarget, type MissionModeV1 } from "../mission-mode.ts";
import { currentEnrollment, type Enrollment } from "../v3/rules.ts";
import { boundaryRemovalVerifies, restoreBoundaryRow, storedBoundaryHolds, storedBoundaryOf, type StoredBoundary } from "./boundaries.ts";
import {
  approvalsHome, confirmationCovers, confirmationDecidedAt, keyAccepted, newestBoundConfirmation, NEWEST_DECISION_ORDER, REVOKED_PREFIX, rememberRevoked, relaxWhat,
  revokeConfirmation, revokedSignatures, type Actor, type ProofVerifier,
} from "./confirm.ts";
import { pausedByAllIds, pausedSetSha256, readFleet, restoreCallPause, restoreFleetAllPause, type CallPausedSession, type CallPauseSnapshot } from "./fleet.ts";
import { LOCK_MIRROR_MAX_BYTES, lockMirrorContent, lockMirrorPath, lockMirrorText, lockWriteCount, writeLockMirror } from "./lock-mirror.ts";
import { latchFile, PAUSE_ORIGINS, type PauseOrigin } from "./mailbox.ts";
import { LOCK_WATCH_INTERVAL_MS, SCOPE_MODE_RETENTION_MS } from "./mc-thresholds.ts";
import { modeEndVerifies, modeRowHolds, modeRowOf, restoreModeRow, type ModeRow } from "./modes.ts";
import { enqueueNotification, type NotifyInput } from "./notify.ts";

/** B7: the high notification when the approval key changed while align-d runs. */
export const KEY_CHANGED_TEXT =
  "The approval key on this computer changed while Align was running, so Align will not accept approvals from it. If you set up a new key yourself, restart the Align background service. If you did not, something on this computer replaced it.";
/** B7: the high notification when a lock row was put back. */
export const LOCK_RESTORED_TEXT = "A lock you set was removed or changed outside Align. Align put it back and is still enforcing it.";
/**
 * The high notification when align-d pins a key for the first time: at start with a key and no approvals/pin.json, or
 * the first key it sees while it runs. It names the key's device id, since an agent that set up the first key would
 * sign its own approvals from then on (D33 amended in PR 3 review: high, not medium, and also at start).
 */
export function keySetUpText(device_id: string): string {
  const id = /^[A-Za-z0-9_.:-]{1,80}$/.test(device_id) ? device_id : "with an id Align cannot show";
  return `An approval key (${id}) was set up on this computer, and Align now accepts approvals signed with it. If you did not just set up a key yourself, something on this computer did, and approvals signed with it may not be yours.`;
}
/** The high notification for a software key on a Mac (confirm.ts keyAccepted). */
export const KEY_REFUSED_TEXT =
  "Something on this computer set up an approval key that is not a Touch ID key. No Align command does that on a Mac, so Align does not accept approvals signed with it. The next command that needs your approval sets up a key of your own in its place.";
/** The high notification when align-d starts with a key other than the one approvals/pin.json names. */
export const KEY_DIFFERS_TEXT =
  "The approval key on this computer is not the one Align used when it last ran. If you set up a new key yourself, you can ignore this. If you did not, something on this computer replaced it.";
/** The high notification when the align.db file align-d opened was replaced or removed. */
export const LEDGER_REPLACED_TEXT =
  "The Align ledger file was replaced or removed while Align was running. Align keeps enforcing the locks it had from the file it opened. Restart the Align background service once you have checked what changed.";

/** The pin record in the approvals folder. */
export const PIN_FILE = "pin.json";

export function pinFile(home: string): string {
  return path.join(approvalsHome(home), PIN_FILE);
}

const ACTORS: ReadonlySet<string> = new Set<Actor>(["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_policy"]);
/** The bound_to prefix of a spent fleet_resume confirmation (engine/relax.ts binds it to "fleet:<scope>"). */
const FLEET_BIND = "fleet:";
const SOURCE = "attention" as const;

// ---- Key pin ---------------------------------------------------------------------------------------------------------

/** The key align-d trusts: the enrollment it pinned. */
export interface PinnedKey {
  readonly device_id: string;
  readonly public_key: string;
  readonly pinned_at: number;
}

export interface KeyPin {
  /** The pinned key, or null while none has been seen. */
  pinned(): PinnedKey | null;
  /** True once the enrolled key differed from the pin while align-d ran; stays true until a restart. */
  changed(): boolean;
  /**
   * True when the key enrolled now is the pinned one (and nothing changed). Reads the enrollment; pins the first key
   * seen when none is pinned; marks the pin changed when the key differs.
   */
  check(): boolean;
}

/** pin.json as stored, or null when it is missing or not one. */
export function readPinFile(home: string): { v: 1; device_id: string; pinned_at: number } | null {
  try {
    const doc = JSON.parse(fs.readFileSync(pinFile(home), "utf8")) as Record<string, unknown>;
    if (!doc || doc.v !== 1 || typeof doc.device_id !== "string" || !doc.device_id || !Number.isSafeInteger(doc.pinned_at)) return null;
    return { v: 1, device_id: doc.device_id, pinned_at: Number(doc.pinned_at) };
  } catch {
    return null;
  }
}

class PinState implements KeyPin {
  private store: DatabaseSync | null = null;
  /** The device and inode of the state.db file the open connection reads, to see the file replaced or removed. */
  private storeIdent: { dev: number; ino: number } | null = null;
  private key: PinnedKey | null = null;
  private wasChanged = false;
  /** Notifications and stderr lines waiting for the next reconcile (the pin is checked inside proof checks). */
  readonly notes: { note: Omit<NotifyInput, "source_type"> | null; line: string | null }[] = [];

  private readonly home: string;
  private readonly clock: () => number;
  private readonly accepts: (key: Enrollment) => boolean;
  private refused: string | null = null;

  constructor(home: string, clock: () => number, accepts: (key: Enrollment) => boolean) {
    this.home = home;
    this.clock = clock;
    this.accepts = accepts;
  }

  private file(): string {
    return path.join(approvalsHome(this.home), "state.db");
  }

  private open(): DatabaseSync | null {
    if (this.store) {
      // A connection keeps reading the file it opened, even after another file is renamed over it or it is removed.
      // Read the key from the file that is there now: when the path no longer names the opened file, open it again.
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(this.file(), { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (st?.isFile() && this.storeIdent && st.dev === this.storeIdent.dev && st.ino === this.storeIdent.ino) return this.store;
      this.close();
    }
    const file = this.file();
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile()) return null;
      this.store = new DatabaseSync(file, { readOnly: true, timeout: 500 });
      this.storeIdent = { dev: st.dev, ino: st.ino };
    } catch {
      this.store = null;
      this.storeIdent = null;
    }
    return this.store;
  }

  /** The key enrolled now, or null when there is no store or no single valid key that this computer accepts. */
  enrolled(): { device_id: string; public_key: string } | null {
    const store = this.open();
    if (!store) return null;
    const e = currentEnrollment(store);
    if (e && this.accepts(e)) return { device_id: e.deviceId, public_key: e.publicKeyX963 };
    if (e && e.deviceId !== this.refused) {
      this.refused = e.deviceId;
      this.notes.push({
        note: { dedupe_key: `lock_watch:key_refused:${e.deviceId}`, severity: "high", title: "Align refused an approval key", body: KEY_REFUSED_TEXT },
        line: "Align: the approval key found now is a software key, which Align does not accept on a Mac.",
      });
    }
    return null;
  }

  pinned(): PinnedKey | null {
    return this.key;
  }

  changed(): boolean {
    return this.wasChanged;
  }

  /**
   * At start: pin the enrolled key; warn when pin.json named another one, and say a key was set up when no pin.json
   * named one (a key set up while align-d was not running, perhaps by something other than the person).
   */
  start(): void {
    const cur = this.enrolled();
    if (!cur) return;
    const before = readPinFile(this.home);
    if (before && before.device_id !== cur.device_id) {
      this.notes.push({
        note: { dedupe_key: `lock_watch:key_differs:${cur.device_id}`, severity: "high", title: "The approval key is not the one Align used before", body: KEY_DIFFERS_TEXT },
        line: "Align: the approval key is not the one approvals/pin.json names; Align pinned the key it found now.",
      });
    } else if (!before) {
      this.notes.push(this.setUpNote(cur.device_id));
    }
    this.pin(cur);
  }

  private setUpNote(device_id: string): { note: Omit<NotifyInput, "source_type">; line: string | null } {
    return { note: { dedupe_key: `lock_watch:key_set_up:${device_id}`, severity: "high", title: "An approval key was set up", body: keySetUpText(device_id) }, line: null };
  }

  private pin(cur: { device_id: string; public_key: string }): void {
    const at = this.clock();
    this.key = Object.freeze({ device_id: cur.device_id, public_key: cur.public_key, pinned_at: at });
    try {
      writeAtomic(pinFile(this.home), `${JSON.stringify({ v: 1, device_id: cur.device_id, pinned_at: at })}\n`, 0o600, false);
    } catch (err) {
      this.notes.push({ note: null, line: `Align: could not write approvals/pin.json (${(err as Error).message}).` });
    }
  }

  check(): boolean {
    if (this.wasChanged) return false;
    let cur: { device_id: string; public_key: string } | null;
    try {
      cur = this.enrolled();
    } catch {
      cur = null;
    }
    if (!cur) return false;
    if (!this.key) {
      const before = readPinFile(this.home);
      this.pin(cur);
      this.notes.push(this.setUpNote(cur.device_id));
      if (before && before.device_id !== cur.device_id) {
        this.notes.push({
          note: { dedupe_key: `lock_watch:key_differs:${cur.device_id}`, severity: "high", title: "The approval key is not the one Align used before", body: KEY_DIFFERS_TEXT },
          line: "Align: the approval key set up now is not the one approvals/pin.json named.",
        });
      }
      return true;
    }
    if (cur.device_id === this.key.device_id && cur.public_key === this.key.public_key) return true;
    this.wasChanged = true;
    this.notes.push({
      note: { dedupe_key: "lock_watch:key_changed", severity: "high", title: "Align stopped accepting approvals from the approval key", body: KEY_CHANGED_TEXT },
      line: "Align: the approval key changed while Align was running; approvals are refused until the Align background service restarts.",
    });
    return false;
  }

  close(): void {
    try {
      this.store?.close();
    } catch {
      /* closed */
    }
    this.store = null;
    this.storeIdent = null;
  }
}

/** Whether this proof's signed payload names the pinned device. */
function signedByPin(payload: string, key: PinnedKey): boolean {
  try {
    const signed: unknown = JSON.parse(payload);
    return !!signed && typeof signed === "object" && (signed as { device_id?: unknown }).device_id === key.device_id;
  } catch {
    return false;
  }
}

/**
 * B10 rule 2 inside align-d: `base` (v3ProofVerifier of the home) restricted to the pinned key. A proof verifies only
 * while the enrolled key is the pinned one (device id and public key) and its signed payload names the pinned device,
 * so a key swapped between the two reads cannot slip through. deviceId() is the pinned id while the pin holds and null
 * otherwise, so confirmationCovers' signature cache (keyed by the device id) never answers for a changed key.
 */
export function pinnedVerifier(base: ProofVerifier, pin: KeyPin): ProofVerifier {
  return {
    covers(what, proof) {
      if (!proof || typeof proof.payload !== "string" || !pin.check()) return false;
      const key = pin.pinned();
      return key !== null && signedByPin(proof.payload, key) && base.covers(what, proof) === true;
    },
    deviceId() {
      if (!pin.check()) return null;
      return pin.pinned()?.device_id ?? null;
    },
  };
}

// ---- Lock snapshot -------------------------------------------------------------------------------------------------

interface CallSnap {
  since: number;
  paused: string[];
  sessions: Map<string, CallPausedSession>;
}

/** What one reconcile did. */
export interface ReconcileResult {
  /** False when nothing outside wrote the ledger since the last reconcile, so the lock tables were not read. */
  read: boolean;
  /** Mode and boundary ids written back, "call" when the call itself was put back, "pause:<session>" per session. */
  restored: string[];
  /** Ids that left the snapshot (ended at their own time, or with a proof that verifies), "call" for a call ended so. */
  left: string[];
  /** Rows (and calls) newly taken into the snapshot. */
  joined: number;
  /** The dedupe keys of the notifications queued. */
  notified: string[];
}

const SAME_MODE_LOCK: readonly (keyof ModeRow)[] = [
  "scope", "target_id", "mode", "allow_docs", "protect_main", "set_by", "set_via", "proof_id", "reason", "created_at", "expires_at",
];
const SAME_MODE_END: readonly (keyof ModeRow)[] = ["active", "ended_at", "ended_by", "ended_proof_id"];
const SAME_BOUNDARY_LOCK: readonly (keyof StoredBoundary)[] = ["kind", "config_json", "enforcement", "created_by", "created_at", "expires_at"];
const SAME_BOUNDARY_END: readonly (keyof StoredBoundary)[] = ["active", "removed_at", "removed_by", "removed_proof_id"];

function same<T>(a: T, b: T, keys: readonly (keyof T)[]): boolean {
  return keys.every((k) => a[k] === b[k]);
}

const expired = (expires_at: number | null, now: number): boolean => expires_at !== null && expires_at <= now;

class WatchState {
  v: number | null = null;
  writes = -1;
  started = false;
  stopped = false;
  readonly modes = new Map<string, ModeRow>();
  /**
   * Unrestricted rows that ended (as stored), kept so one written back to active with SQL is ended again: no Align
   * path turns an ended row on again (a new relax inserts a new row), so that change is tamper.
   */
  readonly endedRelax = new Map<string, ModeRow>();
  readonly boundaries = new Map<string, StoredBoundary>();
  call: CallSnap | null = null;
  /** The sessions pause-all holds (origin "fleet_all"), each with its pause as last seen. */
  readonly fleetAll = new Map<string, CallPausedSession>();
  /** When each of them was paused (its latch row's time when the watch took it in). */
  readonly fleetAllAt = new Map<string, number>();
  /**
   * Sessions of the pause-all snapshot that align-d's own dispatch tick paused for a task budget (noteBudgetPause). Held
   * in this process only: the ledger's pause_origin and dispatches rows are plain columns another program can write, so
   * they never prove that a breaker pause is real.
   */
  readonly budgetPaused = new Set<string>();
  ident: { dev: number; ino: number } | null = null;
  replacedNoted: string | null = null;
  pin: PinState | null = null;
  /**
   * The verifier the watch's own lock mirror writes list Mission Passes with (LockWatch.useMirrorVerifier): align-d's
   * joined verifier, so a rewrite here lists the same passes as every other align-d writer. Null: the reconcile's own.
   */
  mirrorVerifier: ProofVerifier | null = null;
  /** The lock mirror file as this watch last saw it (mirrorStatKey), so a write by another process shows (R2-47). */
  mirrorKey: string | null = null;
  readonly logged = new Set<string>();

  readonly db: Db;
  readonly dbFile: string | null;
  readonly log: (line: string) => void;

  constructor(db: Db, dbFile: string | null, log: (line: string) => void) {
    this.db = db;
    this.dbFile = dbFile;
    this.log = log;
  }

  logOnce(line: string): void {
    if (this.logged.has(line)) return;
    if (this.logged.size > 100) this.logged.clear();
    this.logged.add(line);
    this.log(line);
  }
}

const WATCHES = new WeakMap<Db, WatchState>();

function defaultLog(line: string): void {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    /* stderr closed */
  }
}

function dbFileOf(db: Db): string | null {
  try {
    const f = db.location();
    return typeof f === "string" && f ? f : null;
  } catch {
    return null;
  }
}

function stateFor(db: Db, log?: (line: string) => void): WatchState {
  let w = WATCHES.get(db);
  if (!w) {
    w = new WatchState(db, dbFileOf(db), log ?? defaultLog);
    WATCHES.set(db, w);
  }
  return w;
}

function dataVersion(db: Db): number {
  return Number((stmt(db, "SELECT data_version AS v FROM pragma_data_version").get() as { v: number }).v);
}

/**
 * True when align-d watches this connection and another connection committed since the last reconcile (`v` is the
 * PRAGMA data_version the caller just read). checkMission calls reconcileLocks first then (B4.3 step 0).
 */
export function lockWatchStale(db: Db, v: number): boolean {
  const w = WATCHES.get(db);
  return !!w && !w.stopped && w.v !== Number(v);
}

/**
 * The session state a call pause is judged by. A paused session's pause carries a copy of its sessions row, so a row
 * another program deletes is written back (fleet.ts restoreCallPause and restoreFleetAllPause) rather than dropped.
 */
function sessionPause(db: Db, home: string, id: string): { exists: boolean; held: boolean; pause: CallPausedSession | null } {
  const s = stmt(db, "SELECT * FROM sessions WHERE session_id = ?").get(id) as
    | ({ status: string; pause_origin: string | null; paused_by: string | null } & Record<string, unknown>)
    | undefined;
  if (!s) return { exists: false, held: false, pause: null };
  const latch = stmt(db, "SELECT paused, reason FROM latches WHERE session_id = ?").get(id) as { paused: number; reason: string | null } | undefined;
  const paused = s.status === "paused" && Number(latch?.paused) === 1;
  const file = paused ? fileThere(latchFile(home, id)) : false;
  const origin = (s.pause_origin && PAUSE_ORIGINS.has(s.pause_origin) ? s.pause_origin : "on_a_call") as PauseOrigin;
  const by = s.paused_by && ACTORS.has(s.paused_by) ? (s.paused_by as Actor) : null;
  return { exists: true, held: paused && file, pause: paused ? { session_id: id, origin, by, reason: latch?.reason ?? null, row: { ...s } } : null };
}

/**
 * Called by align-d's dispatch tick (dispatch.ts checkBudgets) right after it paused a spawned worker for its task budget
 * (D27) on this connection: when the lock watch holds that session for pause-all, the breaker's pause is real, so the
 * session may leave the pause-all snapshot (comparePauseAll). Only this in-process record counts, never ledger rows.
 * Nothing is recorded for a session the snapshot does not hold, or when no watch runs on this connection.
 */
export function noteBudgetPause(db: Db, session_id: string): void {
  const w = WATCHES.get(db);
  if (w && !w.stopped && w.fleetAll.has(session_id)) w.budgetPaused.add(session_id);
}

function fileThere(file: string): boolean {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

/**
 * Whether a person's fleet_resume call_off confirmation for this call verifies now and was spent on the call off
 * (applyRelaxAction binds it in the same transaction that ends the call). A confirmation recorded for a call off whose
 * apply then failed and rolled back is not spent, so it ends nothing.
 */
function callOffVerifies(db: Db, verifier: ProofVerifier, since: number): boolean {
  let what: string;
  try {
    what = relaxWhat("fleet_resume", { scope: "call_off", since });
  } catch {
    return false;
  }
  const rows = stmt(db,
    `SELECT confirmation_id FROM human_confirmations WHERE kind = 'fleet_resume' AND what = ? AND bound_to = '${FLEET_BIND}call_off' AND bound_at IS NOT NULL
     ORDER BY created_at DESC LIMIT 5`,
  ).all(what) as { confirmation_id: string }[];
  return rows.some((r) =>
    confirmationCovers(db, verifier, r.confirmation_id, "fleet_resume", (w) => {
      const o = w as { scope?: unknown; since?: unknown };
      return o.scope === "call_off" && o.since === since;
    }));
}

function newCallSnap(db: Db, home: string, since: number, ids: readonly string[]): CallSnap {
  const snap: CallSnap = { since, paused: [...ids], sessions: new Map() };
  for (const id of ids) {
    const p = sessionPause(db, home, id).pause;
    if (p) snap.sessions.set(id, p);
  }
  return snap;
}

/** The mode rows to compare: every active non-unrestricted row not past its end time, and every row the snapshot holds. */
function modeRows(db: Db, ids: readonly string[], now: number, all: boolean): Map<string, ModeRow> {
  const raw = all
    ? stmt(db, "SELECT * FROM scope_modes WHERE mode <> 'unrestricted' AND (expires_at IS NULL OR expires_at > ?)").all(now)
    : stmt(db,
      `SELECT * FROM scope_modes WHERE (active = 1 AND mode <> 'unrestricted' AND (expires_at IS NULL OR expires_at > ?))
         OR mode_id IN (SELECT value FROM json_each(?))`,
    ).all(now, JSON.stringify(ids));
  const out = new Map<string, ModeRow>();
  for (const r of raw as Record<string, unknown>[]) {
    const row = modeRowOf(r);
    out.set(row.mode_id, row);
  }
  return out;
}

/** Every unrestricted row not past its own end time (a handful at most: each needs a person's signed relax). */
function relaxRows(db: Db, now: number): ModeRow[] {
  return (stmt(db, "SELECT * FROM scope_modes WHERE mode = 'unrestricted' AND (expires_at IS NULL OR expires_at > ?)").all(now) as Record<string, unknown>[]).map(modeRowOf);
}

/** An ended row (inactive or ended) whose end is older than the prune retention: compactor.ts deletes it. */
function pastRetention(r: ModeRow, now: number): boolean {
  return (r.active !== 1 || r.ended_at !== null) && (r.ended_at ?? r.expires_at ?? r.created_at) < now - SCOPE_MODE_RETENTION_MS;
}

function boundaryRows(db: Db, ids: readonly string[], now: number, all: boolean): Map<string, StoredBoundary> {
  const raw = all
    ? stmt(db, "SELECT * FROM permanent_boundaries WHERE expires_at IS NULL OR expires_at > ?").all(now)
    : stmt(db,
      `SELECT * FROM permanent_boundaries WHERE (active = 1 AND (expires_at IS NULL OR expires_at > ?))
         OR boundary_id IN (SELECT value FROM json_each(?))`,
    ).all(now, JSON.stringify(ids));
  const out = new Map<string, StoredBoundary>();
  for (const r of raw as Record<string, unknown>[]) {
    const row = storedBoundaryOf(r);
    out.set(row.boundary_id, row);
  }
  return out;
}

/**
 * Revoked decisions. A tightening that withdraws a proof (align mission pass off, a replaced pass, align mission
 * disable, an ended unrestricted row) only rewrites the confirmation's bound_to to "revoked:...", a column another
 * program can write back, and a copy of the row under another id carries the same signed decision. The watch remembers
 * every decision it sees revoked (by signature: confirm.ts rememberRevoked, which every reader on this connection then
 * refuses), and marks any row that carries one of them but no longer reads as revoked (written back, or copied) as
 * revoked again, which counts as a lock put back.
 */
function guardRevocations(w: WatchState, out: ReconcileResult): void {
  const db = w.db;
  const revoked = stmt(db, "SELECT decision_signature FROM human_confirmations WHERE substr(bound_to, 1, ?) = ?").all(REVOKED_PREFIX.length, REVOKED_PREFIX) as
    { decision_signature: string }[];
  rememberRevoked(db, revoked.map((r) => r.decision_signature));
  const known = revokedSignatures(db);
  if (!known.size) return;
  const back = stmt(db,
    `SELECT confirmation_id, bound_to FROM human_confirmations WHERE decision_signature IN (SELECT value FROM json_each(?))
       AND bound_to IS NOT NULL AND substr(bound_to, 1, ?) <> ?`,
  ).all(JSON.stringify([...known]), REVOKED_PREFIX.length, REVOKED_PREFIX) as { confirmation_id: string; bound_to: string }[];
  for (const r of back) if (revokeConfirmation(db, r.confirmation_id, r.bound_to)) out.restored.push(`${REVOKED_PREFIX}${r.confirmation_id}`);
}

/** Compare the lock tables and the call with the snapshot, put back what was removed or changed, take in new locks. */
function compare(w: WatchState, home: string, verifier: ProofVerifier, now: number, out: ReconcileResult): void {
  const db = w.db;
  const first = !w.started;
  guardRevocations(w, out);
  // Modes. The first read takes every row that holds now (one turned off without a proof that verifies holds too);
  // later reads take new rows only while active, since the snapshot already holds every row that was live.
  const modes = modeRows(db, [...w.modes.keys()], now, first);
  const putModes: ModeRow[] = [];
  for (const [id, snap] of w.modes) {
    if (expired(snap.expires_at, now)) {
      w.modes.delete(id);
      out.left.push(id);
      continue;
    }
    const cur = modes.get(id);
    if (!cur && pastRetention(snap, now)) {
      // An ended row the snapshot kept (its end proof does not verify under the pin, for example after a key change)
      // that the prune removed at the end of its retention: it leaves, it is not put back.
      w.modes.delete(id);
      out.left.push(id);
      continue;
    }
    if (!cur || !same(snap, cur, SAME_MODE_LOCK)) {
      putModes.push(snap);
      continue;
    }
    if (same(snap, cur, SAME_MODE_END)) continue;
    if (modeEndVerifies(db, verifier, cur)) {
      w.modes.delete(id);
      out.left.push(id);
    } else if (cur.active === 1 && cur.ended_at === null && cur.ended_by === null && cur.ended_proof_id === null) {
      w.modes.set(id, cur); // turned back on: the stricter form, kept as it is
    } else {
      putModes.push(snap);
    }
  }
  for (const [id, row] of modes) {
    if (w.modes.has(id) || out.left.includes(id) || putModes.some((r) => r.mode_id === id)) continue;
    if (row.mode === "unrestricted" || expired(row.expires_at, now)) continue;
    if (first ? modeRowHolds(db, verifier, row, now) : row.active === 1) {
      w.modes.set(id, row);
      out.joined++;
    }
  }
  // Unrestricted rows: one that ended is remembered; one that turns active again afterwards is ended again as it was.
  const relax = relaxRows(db, now);
  const seen = new Set<string>();
  for (const row of relax) {
    seen.add(row.mode_id);
    const ended = row.active !== 1 || row.ended_at !== null || row.ended_by !== null || row.ended_proof_id !== null;
    if (ended) {
      w.endedRelax.set(row.mode_id, row);
      continue;
    }
    const snap = w.endedRelax.get(row.mode_id);
    if (snap && !expired(snap.expires_at, now)) putModes.push(snap);
  }
  for (const [id, snap] of w.endedRelax) if (!seen.has(id) || expired(snap.expires_at, now)) w.endedRelax.delete(id);
  // Boundaries, the same way.
  const bounds = boundaryRows(db, [...w.boundaries.keys()], now, first);
  const putBounds: StoredBoundary[] = [];
  for (const [id, snap] of w.boundaries) {
    if (expired(snap.expires_at, now)) {
      w.boundaries.delete(id);
      out.left.push(id);
      continue;
    }
    const cur = bounds.get(id);
    if (!cur || !same(snap, cur, SAME_BOUNDARY_LOCK)) {
      putBounds.push(snap);
      continue;
    }
    if (same(snap, cur, SAME_BOUNDARY_END)) continue;
    if (boundaryRemovalVerifies(db, verifier, cur)) {
      w.boundaries.delete(id);
      out.left.push(id);
    } else if (cur.active === 1 && cur.removed_at === null && cur.removed_by === null && cur.removed_proof_id === null) {
      w.boundaries.set(id, cur);
    } else {
      putBounds.push(snap);
    }
  }
  for (const [id, row] of bounds) {
    if (w.boundaries.has(id) || out.left.includes(id) || putBounds.some((r) => r.boundary_id === id)) continue;
    if (first ? storedBoundaryHolds(db, verifier, row, now) : row.active === 1 && storedBoundaryHolds(db, verifier, row, now)) {
      w.boundaries.set(id, row);
      out.joined++;
    }
  }
  if (putModes.length || putBounds.length) {
    tx(db, () => {
      for (const r of putModes) restoreModeRow(db, r);
      for (const b of putBounds) restoreBoundaryRow(db, b);
    });
    out.restored.push(...putModes.map((r) => r.mode_id), ...putBounds.map((b) => b.boundary_id));
  }
  comparePauseAll(w, home, verifier, now, out);
  // The call.
  const fleet = readFleet(db);
  const snap = w.call;
  if (!snap) {
    if (fleet.on_a_call && fleet.since !== null) {
      w.call = newCallSnap(db, home, fleet.since, fleet.paused);
      out.joined++;
    }
    return;
  }
  let callBack = false;
  if (!fleet.on_a_call || fleet.since !== snap.since) {
    if (callOffVerifies(db, verifier, snap.since)) {
      w.call = null;
      out.left.push("call");
      if (fleet.on_a_call && fleet.since !== null) {
        w.call = newCallSnap(db, home, fleet.since, fleet.paused);
        out.joined++;
      }
      return;
    }
    callBack = true;
  } else {
    if (snap.paused.some((id) => !fleet.paused.includes(id))) callBack = true;
    for (const id of fleet.paused) {
      if (snap.paused.includes(id)) continue;
      snap.paused.push(id); // joined the call
      const p = sessionPause(db, home, id).pause;
      if (p) snap.sessions.set(id, p);
    }
  }
  const repause: string[] = [];
  for (const [id, held] of snap.sessions) {
    const now_ = sessionPause(db, home, id);
    // A held session whose row was deleted is tamper like a resumed one: its row is written back and paused again.
    if (now_.exists && now_.held && now_.pause) snap.sessions.set(id, now_.pause); // a person may re-pause by hand during the call
    else repause.push(held.session_id);
  }
  if (callBack || repause.length) {
    const back: CallPauseSnapshot = { since: snap.since, paused: snap.paused, sessions: [...snap.sessions.values()] };
    const r = restoreCallPause(db, home, back, repause, now, (since) => callOffVerifies(db, verifier, since));
    if (r.ended) {
      // A person's verified call off committed after the reads above: the call ended, nothing to put back.
      w.call = null;
      out.left.push("call");
      const after = readFleet(db);
      if (after.on_a_call && after.since !== null) {
        w.call = newCallSnap(db, home, after.since, after.paused);
        out.joined++;
      }
      return;
    }
    if (callBack) out.restored.push("call");
    out.restored.push(...r.repaused.map((id) => `pause:${id}`));
  }
}

/**
 * Pause-all (D34): only a person's resume-all, with a fleet_resume confirmation for the exact set it resumes, ends a
 * pause-all pause. A session the snapshot holds that is no longer paused by pause-all (resumed, its origin rewritten,
 * its latch row or file removed, its sessions row deleted) is paused again through fleet.ts restoreFleetAllPause
 * (a deleted row is written back from the snapshot's copy first), unless a person's verified resume-all for the
 * snapshot's set was spent: or for that set without the sessions whose rows are gone, which the person's resume-all
 * could not list. Sessions newly paused by pause-all join the snapshot. A session the budget breaker paused while
 * pause-all held it (paused, origin "breaker", and recorded by align-d's own dispatch tick in this process:
 * noteBudgetPause) is held more strictly than pause-all (only the person's confirmed resume lifts it, and resume-all
 * leaves it), so it leaves the snapshot and is not put back. An origin rewritten to "breaker" with SQL, a forged tripped
 * dispatch row beside it or not, is no such record: the session's pause-all origin is put back, so a later resume with
 * SQL is still restored and the person's resume-all names it.
 */
function comparePauseAll(w: WatchState, home: string, verifier: ProofVerifier, now: number, out: ReconcileResult): void {
  const db = w.db;
  const held = new Set(pausedByAllIds(db));
  const repause: string[] = [];
  const gone: string[] = [];
  const forget = (id: string): void => {
    w.fleetAll.delete(id);
    w.fleetAllAt.delete(id);
    w.budgetPaused.delete(id);
  };
  for (const [id, last] of w.fleetAll) {
    const p = sessionPause(db, home, id);
    if (!p.exists) {
      gone.push(id);
      repause.push(last.session_id);
      continue;
    }
    if (!held.has(id) && p.held && p.pause?.origin === "breaker" && w.budgetPaused.has(id)) {
      forget(id);
      continue;
    }
    if (held.has(id) && p.held && p.pause) {
      w.fleetAll.set(id, p.pause);
      // A later pause-all of the same session (resume-all and pause-all again between two reconciles) moves its pause
      // time on. It only ever moves forward, so a latch time written back cannot make an older resume-all count.
      const at = latchTime(db, id);
      if (at !== null && at > (w.fleetAllAt.get(id) ?? 0)) w.fleetAllAt.set(id, at);
    } else repause.push(last.session_id);
  }
  if (repause.length) {
    const set = pausedSetSha256([...w.fleetAll.keys()]);
    // A resume-all for this pause-all was decided after it began (the earliest pause the snapshot holds): one spent on
    // an equal set before that (an earlier pause-all of the same sessions, already ended) does not end this one.
    const times = [...w.fleetAll.keys()].map((id) => w.fleetAllAt.get(id) ?? 0);
    const notBefore = times.length ? Math.min(...times) : 0;
    const sessions = [...w.fleetAll.values()];
    const rest = [...w.fleetAll.keys()].filter((id) => !gone.includes(id));
    const listed = gone.length && rest.length ? pausedSetSha256(rest) : null;
    const ended = () => resumeAllVerifies(db, verifier, set, notBefore) || (listed !== null && resumeAllVerifies(db, verifier, listed, notBefore));
    if (ended()) {
      for (const id of repause) forget(id);
      out.left.push("pause_all");
    } else {
      // A "breaker" origin with no record of align-d's own budget pause was written by another program: pause-all's
      // origin is put back (fleet.ts restoreFleetAllPause), so the session stays in this pause-all and resume-all's set.
      const notBreaker = new Set(repause.filter((id) => !w.budgetPaused.has(id)));
      const r = restoreFleetAllPause(db, home, sessions, repause, now, ended, notBreaker);
      if (r.ended) {
        for (const id of repause) forget(id);
        out.left.push("pause_all");
      } else out.restored.push(...r.repaused.map((id) => `pause_all:${id}`));
    }
  }
  for (const id of pausedByAllIds(db)) {
    if (w.fleetAll.has(id)) continue;
    const p = sessionPause(db, home, id).pause;
    if (p) {
      w.fleetAll.set(id, p);
      w.fleetAllAt.set(id, latchTime(db, id) ?? now);
      out.joined++;
    }
  }
}

/** The time a session's latch row was last written (its pause), or null. */
function latchTime(db: Db, id: string): number | null {
  const at = Number((stmt(db, "SELECT updated_at FROM latches WHERE session_id = ?").get(id) as { updated_at?: unknown } | undefined)?.updated_at);
  return Number.isFinite(at) ? at : null;
}

/**
 * Whether a person's fleet_resume resume_all confirmation for this exact set of sessions, decided at or after
 * `notBefore` (when this pause-all began), verifies now and was spent on a resume-all. The decision time is the one
 * signed inside the proof: the row's created_at and bound_at are plain columns, so an earlier resume-all of the same
 * sessions with its row redated (or copied under a new id) still reads as decided before this pause-all and ends
 * nothing.
 */
function resumeAllVerifies(db: Db, verifier: ProofVerifier, paused_sha256: string, notBefore: number): boolean {
  let what: string;
  try {
    what = relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256 });
  } catch {
    return false;
  }
  const rows = stmt(db,
    `SELECT confirmation_id FROM human_confirmations WHERE kind = 'fleet_resume' AND what = ? AND bound_to = '${FLEET_BIND}resume_all' AND bound_at IS NOT NULL
     ORDER BY ${NEWEST_DECISION_ORDER} LIMIT 5`,
  ).all(what) as { confirmation_id: string }[];
  return rows.some((r) => {
    const at = confirmationDecidedAt(db, verifier, r.confirmation_id, "fleet_resume", (x) => {
      const o = x as { scope?: unknown; paused_sha256?: unknown };
      return o.scope === "resume_all" && o.paused_sha256 === paused_sha256;
    });
    return at !== null && at >= notBefore;
  });
}

/** Whether a latch file of the call, or of a pause-all pause, went missing (no ledger write shows that). */
function latchFileGone(w: WatchState, home: string): boolean {
  if (w.call) for (const id of w.call.sessions.keys()) if (!fileThere(latchFile(home, id))) return true;
  for (const id of w.fleetAll.keys()) if (!fileThere(latchFile(home, id))) return true;
  return false;
}

function queue(w: WatchState, note: Omit<NotifyInput, "source_type">, now: number, out: ReconcileResult): void {
  try {
    const r = enqueueNotification(w.db, { ...note, source_type: SOURCE }, now);
    if (!r.suppressed) out.notified.push(note.dedupe_key);
  } catch (err) {
    w.logOnce(`Align: the lock watch could not queue a notification (${(err as Error).message}).`);
  }
}

function checkIdentity(w: WatchState, now: number, out: ReconcileResult): void {
  if (!w.dbFile || !w.ident) return;
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(w.dbFile, { throwIfNoEntry: false });
  } catch {
    st = undefined;
  }
  const same_ = !!st && st.dev === w.ident.dev && st.ino === w.ident.ino;
  if (same_) {
    w.replacedNoted = null;
    return;
  }
  const key = st ? `${st.dev}:${st.ino}` : "missing";
  if (w.replacedNoted === key) return;
  w.replacedNoted = key;
  queue(w, { dedupe_key: `lock_watch:ledger_replaced:${key}`, severity: "high", title: "The Align ledger file was replaced", body: LEDGER_REPLACED_TEXT }, now, out);
  w.log(`Align: ${w.dbFile} was ${st ? "replaced" : "removed"} while Align was running; Align keeps enforcing from the file it opened.`);
}

/** Rows that reached their own end time leave the snapshot on every tick, with no read (a row is never put back past it). */
function dropExpired(w: WatchState, now: number, out: ReconcileResult): void {
  for (const [id, r] of w.modes) if (expired(r.expires_at, now)) (w.modes.delete(id), out.left.push(id));
  for (const [id, r] of w.endedRelax) if (expired(r.expires_at, now)) w.endedRelax.delete(id);
  for (const [id, b] of w.boundaries) if (expired(b.expires_at, now)) (w.boundaries.delete(id), out.left.push(id));
}

/** A mirror's Mission Passes as one comparable text: each mission id and end time, sorted. */
function passesKey(passes: unknown): string {
  if (!Array.isArray(passes)) return "";
  return passes.map((p) => `${String((p as { mission_id?: unknown })?.mission_id)}:${String((p as { until?: unknown })?.until)}`).sort().join(",");
}

/**
 * The lock mirror file's identity, size and change time ("none" when it is missing or cannot be read). An atomic
 * rewrite (writeAtomic renames a new file into place) changes it, so a write by another process shows here even when it
 * committed nothing to the ledger.
 */
function mirrorStatKey(home: string): string {
  if (typeof home !== "string" || !home) return "none";
  try {
    const st = fs.statSync(lockMirrorPath(home), { throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : "none";
  } catch {
    return "none";
  }
}

/**
 * Whether <home>/mission-locks.json lists other Mission Passes than `verifier` lists now (R2-47): checked only while
 * some mission has a pass that has not ended, so the usual read costs one query. The text compared is the one
 * writeLockMirror would write (lockMirrorText drops the passes of a mirror too large to hold them), so a mirror that
 * cannot hold them is not rewritten on every read. A file that is missing, unreadable, oversized or not JSON while a
 * pass is live counts as stale.
 */
function mirrorPassesStale(db: Db, home: string, verifier: ProofVerifier, now: number): boolean {
  if (typeof home !== "string" || !home) return false;
  if (!stmt(db, "SELECT 1 AS x FROM missions WHERE mission_pass_until > ? LIMIT 1").get(now)) return false;
  const want = lockMirrorContent(db, verifier, now);
  if (!want) return false;
  const wantKey = passesKey((JSON.parse(lockMirrorText(want)) as { passes?: unknown }).passes);
  try {
    const file = lockMirrorPath(home);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > LOCK_MIRROR_MAX_BYTES * 2) return true;
    return passesKey((JSON.parse(fs.readFileSync(file, "utf8")) as { passes?: unknown } | null)?.passes) !== wantKey;
  } catch {
    return true;
  }
}

function run(w: WatchState, home: string, verifier: ProofVerifier, now: number): ReconcileResult {
  const out: ReconcileResult = { read: false, restored: [], left: [], joined: 0, notified: [] };
  if (w.stopped) return out;
  w.pin?.check();
  checkIdentity(w, now, out);
  dropExpired(w, now, out);
  const v = dataVersion(w.db);
  const writes = lockWriteCount();
  const first = !w.started;
  // compare() judges end and removal proofs with `verifier`; the mirror lists Mission Passes with align-d's joined
  // verifier when it set one, since a pass granted from the Slack remote verifies only with that (remote/tokens.ts).
  // With the pinned one, every rewrite here would drop that pass from the mirror the hooks read on a late answer.
  const mirrorVerifier = w.mirrorVerifier ?? verifier;
  let wrote = false;
  if (!w.started || v !== w.v || writes !== w.writes || latchFileGone(w, home)) {
    out.read = true;
    compare(w, home, verifier, now, out);
    w.started = true;
    if (out.restored.length) {
      writeLockMirror(w.db, home, mirrorVerifier, now);
      wrote = true;
      queue(w, { dedupe_key: "lock_watch:lock_restored", severity: "high", title: "Align put a lock back", body: LOCK_RESTORED_TEXT }, now, out);
      w.log(`Align: a lock was removed or changed outside Align and was put back (${out.restored.join(", ")}).`);
    }
  }
  // A lock that reached its end time (or ended with a proof) leaves the mirror too: it is rewritten, or removed when
  // nothing is live, so the hook clients stop treating this home as locked. A lock another process added joins it:
  // that writer rewrites the mirror itself, but when its write failed (it says "the service enforces the change while
  // it runs"), the hooks would read no mirror, wait only the short unlocked time for align-d and run no offline check
  // on a late answer. Rewriting it here repairs that at the next tick. The first snapshot needs none: align-d writes the
  // mirror when it starts.
  if (!out.restored.length && (out.left.length || (out.joined && !first))) {
    writeLockMirror(w.db, home, mirrorVerifier, now);
    wrote = true;
  }
  // Another process's mirror write that changed no lock row (the CLI's pass grant or `mission pass off`, a lane
  // command, align deny-action, a boundary that was already set) lists passes with that process's verifier, which
  // cannot verify a pass granted from the Slack remote, so the pass drops out of the file. When the file changed since
  // this watch last saw it and its passes differ from align-d's, it is rewritten (R2-47). The first snapshot needs no
  // check: align-d writes the mirror when it starts.
  let key = mirrorStatKey(home);
  if (!wrote && !first && key !== w.mirrorKey && mirrorPassesStale(w.db, home, mirrorVerifier, now)) {
    writeLockMirror(w.db, home, mirrorVerifier, now);
    wrote = true;
  }
  if (wrote) key = mirrorStatKey(home);
  w.mirrorKey = key;
  w.v = v;
  w.writes = lockWriteCount();
  if (w.pin) {
    for (const n of w.pin.notes.splice(0)) {
      if (n.note) queue(w, n.note, now, out);
      if (n.line) w.log(n.line);
    }
  }
  return out;
}

/**
 * Reconcile the lock snapshot of this connection once (D33): the first call takes the snapshot; later calls read the
 * lock tables only when another connection committed, this process wrote a lock, or a call's latch file went missing,
 * and put back what was removed or changed. `verifier` judges end and removal proofs (align-d passes its pinned
 * verifier). Never throws: a failure logs one stderr line per distinct message and changes nothing it did not commit.
 */
export function reconcileLocks(db: Db, home: string, verifier: ProofVerifier, now: number): ReconcileResult {
  const w = stateFor(db);
  try {
    return run(w, home, verifier, now);
  } catch (err) {
    w.logOnce(`Align: the lock watch could not check the locks (${(err as Error).message}).`);
    return { read: true, restored: [], left: [], joined: 0, notified: [] };
  }
}

// ---- align-d -------------------------------------------------------------------------------------------------------

export interface LockWatchContext {
  /** align-d's ledger connection. */
  readonly db: Db;
  /** The supervision home. */
  readonly home: string;
  /** The verifier of the approvals store (v3ProofVerifier of the home); the watch pins it. */
  readonly base: ProofVerifier;
  /** Where stderr lines go (default process.stderr). */
  readonly log?: (line: string) => void;
  /** The reconcile interval (default LOCK_WATCH_INTERVAL_MS); null starts no timer (tests call reconcile). */
  readonly intervalMs?: number | null;
  /** Clock (default Date.now). */
  readonly now?: () => number;
  /** Which approval keys count (default confirm.ts keyAccepted for this process). */
  readonly accepts?: (key: Enrollment) => boolean;
}

export interface LockWatch {
  /** The pinned verifier: align-d's guard, readers and the watch itself use it (B10 rule 2, B13). */
  readonly verifier: ProofVerifier;
  readonly pin: KeyPin;
  /** The reconcile timer (unref'd), or null. */
  readonly timer: NodeJS.Timeout | null;
  /** One reconcile now. */
  reconcile(now?: number): ReconcileResult;
  /**
   * The verifier the watch's lock mirror rewrites list Mission Passes with (align-d's ctx.verifier, the pinned key
   * joined with the remote one). End and removal proofs are still judged with the pinned `verifier`.
   */
  useMirrorVerifier(v: ProofVerifier): void;
  /** Stop the timer, close the approvals store and stop answering lockWatchStale. */
  stop(): void;
}

/**
 * Start the lock watch for align-d (D33): pin the key (writing approvals/pin.json), record the align.db identity, take
 * the first snapshot, and reconcile every LOCK_WATCH_INTERVAL_MS. startDaemon keeps the timer with its own and stops
 * the watch in close().
 */
export function startLockWatch(ctx: LockWatchContext): LockWatch {
  const clock = ctx.now ?? Date.now;
  const w = stateFor(ctx.db, ctx.log);
  w.stopped = false;
  const pin = new PinState(ctx.home, clock, ctx.accepts ?? ((key) => keyAccepted(key)));
  w.pin = pin;
  try {
    pin.start();
  } catch (err) {
    w.logOnce(`Align: the lock watch could not read the approval key (${(err as Error).message}).`);
  }
  if (w.dbFile) {
    try {
      const st = fs.statSync(w.dbFile);
      w.ident = { dev: st.dev, ino: st.ino };
    } catch {
      w.ident = null;
    }
  }
  const verifier = pinnedVerifier(ctx.base, pin);
  const reconcile = (now = clock()): ReconcileResult => reconcileLocks(ctx.db, ctx.home, verifier, now);
  reconcile();
  const every = ctx.intervalMs === undefined ? LOCK_WATCH_INTERVAL_MS : ctx.intervalMs;
  const timer = every === null ? null : setInterval(() => {
    try {
      if (ctx.db.isOpen) reconcile();
    } catch {
      /* reconcileLocks never throws; a closed connection is not watched */
    }
  }, every);
  timer?.unref();
  return {
    verifier,
    pin,
    timer,
    reconcile,
    useMirrorVerifier(v) {
      w.mirrorVerifier = v;
    },
    stop() {
      if (timer) clearInterval(timer);
      w.stopped = true;
      pin.close();
      if (WATCHES.get(ctx.db) === w) WATCHES.delete(ctx.db);
    },
  };
}

// ---- The mission mode switch inside align-d (D17, D33) -------------------------------------------------------------

/**
 * The check align-d registers with setMissionModeCheck: an enabled switch holds only while its proof_id names a
 * person's cli_override confirmation for `mission_enable` of this home and of what the switch turns on, verified with
 * `verifier` (the pinned one). A switch with no proof (written before PR 3) or one that does not verify reads as off,
 * and align-d prints MISSION_CONFIRM_TEXT once per switch file state. The answer is kept for MISSION_MODE_CACHE_MS per
 * file state and key.
 */
export function missionModeCheck(db: Db, home: string, verifier: ProofVerifier, log: (line: string) => void = defaultLog): (mode: MissionModeV1, now: number) => boolean {
  const target = missionEnableTarget(home);
  let memo: { key: string; at: number; ok: boolean } | null = null;
  const told = new Set<string>();
  return (mode, now) => {
    const state = `${mode.changed_at}:${mode.proof_id ?? "none"}:${mode.allow_spawn ? 1 : 0}`;
    const key = `${state}:${verifier.deviceId() ?? "none"}`;
    if (memo && memo.key === key && now >= memo.at && now - memo.at < MISSION_MODE_CACHE_MS) return memo.ok;
    const sha = missionEnableSha256(mode.allow_spawn);
    // The proof must be the newest enable still spent on this home (by its signed decision time): `align mission
    // disable` revokes it, and a later enable supersedes it, so an old proof id written back into the switch reads as
    // off. A revoked enable written back to bound in the ledger, or copied, stays refused once the watch saw it revoked.
    const ok = mode.proof_id !== null && db.isOpen && newestBoundConfirmation(db, "cli_override", `${MISSION_ENABLE_COMMAND}:${target}`) === mode.proof_id
      && confirmationCovers(db, verifier, mode.proof_id, "cli_override", (w) => {
        const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
        return o.command === MISSION_ENABLE_COMMAND && o.target === target && o.sha256 === sha;
      });
    memo = { key, at: now, ok };
    if (!ok && !told.has(state)) {
      told.add(state);
      log(`Align: mission mode is switched on, but the switch has no approval that verifies, so Align treats it as off. ${MISSION_CONFIRM_TEXT}`);
    }
    return ok;
  };
}
