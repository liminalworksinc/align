// The lock mirror (<supervision home>/mission-locks.json): what the hook clients enforce on their own while align-d
// cannot be reached (B4.6 PR 3 row, task 13). It holds the live scope modes (a repo lock keyed by its git common dir,
// D35; mission and workstream locks flattened to the sessions and places they cover), the boundaries that are in force
// (kind, enforcement and end time, plus the destructive-command options; never a term list), the live Mission Passes,
// and whether a call is on. Written atomically at mode 0600, and deleted when nothing is live, so a hook client with
// no mirror never loads the engine.
//
// A person's rows are never left out. When there are more rows than the mirror holds (agent rows first to go), or the
// file would pass LOCK_MIRROR_MAX_BYTES even after the session lists are dropped, the mirror says `incomplete`, and the
// clients then treat every call as under design only (reads and local commands still run).
//
// Every lock write calls writeLockMirror after it commits (setMode, the relax paths, the fleet call paths, the hook's
// late join of a call) and align-d writes it once at start. Callers call it: fleet.ts never imports this module, and
// this module reads fleet_state by SQL, so the engine import graph stays acyclic.
import fs from "node:fs";
import path from "node:path";
import { stmt, type Db } from "../db/open.ts";
import { writeAtomic } from "../install/fsx.ts";
import { MIRROR_MAX_BYTES } from "../lock-refusal.ts";
import { gitCommonDirFor } from "../workstream.ts";
import { liveBoundaries, type BoundaryKind, type Enforcement } from "./boundaries.ts";
import type { ProofVerifier } from "./confirm.ts";
import { liveModes, lockedRemoteKeys, passUntil, type ModeName, type ModeRow, type ScopeLevel, type Targets } from "./modes.ts";

export const LOCK_MIRROR = "mission-locks.json";
/** A mirror larger than this is not one Align wrote; readers ignore it. */
export const LOCK_MIRROR_MAX_BYTES = MIRROR_MAX_BYTES;
/** Rows of each kind written to the mirror (a person's rows are always written), and sessions listed per row. */
const MIRROR_ROWS_MAX = 200;
const MIRROR_SESSIONS_MAX = 200;
/** Distinct (scope, target) pairs read when collecting every live mode row (those with a person's row first). */
const PAIRS_MAX = 500;
/** setBy values of a person's rows. */
const HUMAN_SET_BY = "('human_cli', 'human_ui', 'human_remote')";
/** Strictest first, for the order rows are kept in. */
const MODE_ORDER: Readonly<Record<string, number>> = { design_only: 0, draft_only: 1, gated: 2, unrestricted: 3 };

/** Where a mission lock applies offline: a repository (realpath git common dir, D35) and branch (null: any branch). */
export interface MirrorPlace {
  readonly repo_key: string;
  readonly git_branch: string | null;
}

export interface MirrorBoundary {
  readonly kind: BoundaryKind;
  readonly enforcement: Enforcement;
  /** The boundary's own end time (null: none); a client ignores it from then on, even before the mirror is rewritten. */
  readonly expires_at: number | null;
  readonly protected_branches?: readonly string[];
  readonly rm_allow?: readonly string[];
}

export interface MirrorMode {
  readonly mode_id: string;
  readonly scope: ScopeLevel;
  /** session id, mission id, workstream id, or (repo scope) the realpath git common dir. */
  readonly target_id: string;
  readonly mode: ModeName;
  readonly allow_docs: number;
  readonly protect_main: number;
  readonly created_at: number;
  readonly expires_at: number | null;
  /** The sessions the row covers when it was written (session, mission and workstream scope). */
  readonly session_ids: readonly string[];
  /** Mission scope: the mission's repository and branch, and those of its sessions. Repo scope: the repository. */
  readonly places: readonly MirrorPlace[];
  /**
   * Repo scope under design_only or draft_only (D49): the repository's origin URL in its comparable forms
   * (lockedRemoteKeys), so the offline check refuses a push or pull request to that remote from a copy. Absent when the
   * repository has no origin.
   */
  readonly origin_urls?: readonly string[];
}

export interface MirrorPass {
  readonly mission_id: string;
  readonly until: number;
  readonly session_ids: readonly string[];
  readonly places: readonly MirrorPlace[];
}

export interface LockMirrorV1 {
  /**
   * Written first in the file (lockMirrorText, mirrorLiveUntil): after this time nothing in the mirror can stop a call,
   * so a hook client that reads only the file's first bytes treats the home as unlocked. Null: no such time.
   */
  readonly live_until?: number | null;
  readonly v: 1;
  readonly written_at: number;
  readonly boundaries: readonly MirrorBoundary[];
  readonly modes: readonly MirrorMode[];
  readonly passes: readonly MirrorPass[];
  readonly call: { readonly on_a_call: boolean; readonly since: number | null };
  /**
   * True when the mirror could not hold every live lock (more rows than it keeps, or too large to write in full). A
   * client then treats every call as under design only: reads and local commands run, edits, sends and pushes do not.
   */
  readonly incomplete?: boolean;
  /**
   * True while pause-all holds a session (only a person's signed resume-all lifts it, D34): the offline check then
   * runs its tamper and own-command checks, as align-d does.
   */
  readonly paused_all?: boolean;
}

// ---- Lock writes seen by the mission guard's cache -----------------------------------------------------------------

let lockWrites = 0;

/**
 * Count a lock write made through this process's own connection (PRAGMA data_version only moves for other
 * connections' commits). missionStateLive (engine/mission-guard.ts) keys its cache on this count. writeLockMirror
 * calls it; a writer without a supervision home calls it directly.
 */
export function noteLockWrite(): void {
  lockWrites = (lockWrites + 1) % Number.MAX_SAFE_INTEGER;
}

export function lockWriteCount(): number {
  return lockWrites;
}

// ---- Reading what is live ------------------------------------------------------------------------------------------

function targetsFor(scope: ScopeLevel, target_id: string): Targets {
  return {
    session_id: scope === "session" ? target_id : null,
    mission_id: scope === "mission" ? target_id : null,
    workstream_id: scope === "workstream" ? target_id : null,
    repo_root: null,
    repo_key: scope === "repo" ? target_id : null,
  };
}

/**
 * Every scope_modes row that holds now, verified on read (liveModes per distinct target, B10 rule 6), oldest first
 * within a target. Includes verified `unrestricted` rows. Targets that hold a person's row are read first, so a flood
 * of agent targets cannot push a person's lock out; `truncated` says targets were left unread.
 */
export function allLiveModesRead(db: Db, verifier: ProofVerifier, now: number): { rows: ModeRow[]; truncated: boolean } {
  const pairs = stmt(db,
    `SELECT scope, target_id FROM scope_modes WHERE active IN (0, 1) AND (expires_at IS NULL OR expires_at > ?)
     GROUP BY scope, target_id ORDER BY MAX(set_by IN ${HUMAN_SET_BY}) DESC, MAX(created_at) DESC, scope, target_id LIMIT ${PAIRS_MAX + 1}`,
  ).all(now) as { scope: ScopeLevel; target_id: string }[];
  const truncated = pairs.length > PAIRS_MAX;
  const out: ModeRow[] = [];
  for (const p of pairs.slice(0, PAIRS_MAX)) {
    const scope = String(p.scope) as ScopeLevel;
    const target = String(p.target_id);
    for (const r of liveModes(db, verifier, targetsFor(scope, target), now)) if (r.scope === scope && r.target_id === target) out.push(r);
  }
  return { rows: out, truncated };
}

/** allLiveModesRead's rows. */
export function allLiveModes(db: Db, verifier: ProofVerifier, now: number): ModeRow[] {
  return allLiveModesRead(db, verifier, now).rows;
}

const isHuman = (r: Pick<ModeRow, "set_by">): boolean => String(r.set_by).startsWith("human_");

/**
 * The mode rows the mirror keeps: every person's row, then the strictest and newest of the rest up to MIRROR_ROWS_MAX
 * in all. `dropped` says some row was left out.
 */
function keptRows(rows: readonly ModeRow[]): { rows: ModeRow[]; dropped: boolean } {
  const order = (a: ModeRow, b: ModeRow): number =>
    Number(isHuman(b)) - Number(isHuman(a)) || (MODE_ORDER[a.mode] ?? 0) - (MODE_ORDER[b.mode] ?? 0) || b.created_at - a.created_at || (a.mode_id < b.mode_id ? -1 : 1);
  const sorted = [...rows].sort(order);
  const kept = sorted.filter((r, i) => isHuman(r) || i < MIRROR_ROWS_MAX);
  return { rows: kept, dropped: kept.length < sorted.length };
}

function keyOf(dir: string | null, now: number): string | null {
  if (!dir) return null;
  try {
    return gitCommonDirFor(dir, now);
  } catch {
    return null;
  }
}

function addPlace(places: MirrorPlace[], repo_root: string | null, git_branch: string | null, now: number): void {
  const key = keyOf(repo_root, now);
  if (!key) return;
  const branch = typeof git_branch === "string" && git_branch ? git_branch : null;
  if (!places.some((p) => p.repo_key === key && p.git_branch === branch)) places.push({ repo_key: key, git_branch: branch });
}

type SessionPlace = { session_id: string; repo_root: string | null; git_branch: string | null };

function sessionsWhere(db: Db, column: "mission_id" | "workstream_id", value: string): SessionPlace[] {
  return stmt(db,
    `SELECT session_id, repo_root, git_branch FROM sessions WHERE ${column} = ? ORDER BY last_active_at DESC LIMIT ${MIRROR_SESSIONS_MAX}`,
  ).all(value) as SessionPlace[];
}

/** How many live lanes of one mission the mirror names as places. */
const MIRROR_LANES_MAX = 64;

/**
 * Where a mission works: its own repository and branch, its sessions' places, and each live lane of it (the common dir
 * every worktree shares, on branch lane/<name>). A session started in a lane is filed under the lane's mission while
 * align-d runs (resolveMission, D35); the lane places let the hook's offline check (mission-lock.ts) cover it too when
 * align-d is down and the session is newer than the mirror.
 */
function missionPlaces(db: Db, mission_id: string, sessions: readonly SessionPlace[], now: number): MirrorPlace[] {
  const places: MirrorPlace[] = [];
  const m = stmt(db, "SELECT repo_root, git_branch FROM missions WHERE mission_id = ?").get(mission_id) as { repo_root: string | null; git_branch: string | null } | undefined;
  if (m) addPlace(places, m.repo_root, m.git_branch, now);
  for (const s of sessions) addPlace(places, s.repo_root, s.git_branch, now);
  const lanes = stmt(db,
    `SELECT repo_root, git_branch FROM lanes WHERE mission_id = ? AND status IN ('active','verified') ORDER BY created_at DESC LIMIT ${MIRROR_LANES_MAX}`,
  ).all(mission_id) as { repo_root: string; git_branch: string }[];
  for (const l of lanes) addPlace(places, l.repo_root, l.git_branch, now);
  return places;
}

/**
 * The common dirs (repository keys) of every repository a live lock other than a session's is set on: a repo lock's own
 * key, the places of a mission (missionPlaces), and the repositories of a workstream's sessions. writesElsewhere reads
 * them for a tree write (`rm -rf <folder above a locked repository>`). At most PAIRS_MAX locks are read (allLiveModesRead).
 */
export function lockedRepoKeys(db: Db, verifier: ProofVerifier, now: number): string[] {
  const keys = new Set<string>();
  for (const r of allLiveModesRead(db, verifier, now).rows) {
    if (r.mode === "unrestricted" || r.scope === "session") continue;
    if (r.scope === "repo") keys.add(r.target_id);
    else if (r.scope === "mission") for (const p of missionPlaces(db, r.target_id, sessionsWhere(db, "mission_id", r.target_id), now)) keys.add(p.repo_key);
    else if (r.scope === "workstream") {
      for (const s of sessionsWhere(db, "workstream_id", r.target_id)) {
        const k = keyOf(s.repo_root, now);
        if (k) keys.add(k);
      }
    }
  }
  return [...keys];
}

function mirrorMode(db: Db, r: ModeRow, now: number): MirrorMode {
  let session_ids: string[] = [];
  let places: MirrorPlace[] = [];
  if (r.scope === "session") session_ids = [r.target_id];
  else if (r.scope === "mission") {
    const sessions = sessionsWhere(db, "mission_id", r.target_id);
    session_ids = sessions.map((s) => s.session_id);
    places = missionPlaces(db, r.target_id, sessions, now);
  } else if (r.scope === "workstream") {
    session_ids = sessionsWhere(db, "workstream_id", r.target_id).map((s) => s.session_id);
  } else places = [{ repo_key: r.target_id, git_branch: null }];
  const origin_urls = r.scope === "repo" && (r.mode === "design_only" || r.mode === "draft_only") ? lockedRemoteKeys(r.target_id, process.env.HOME ?? process.env.USERPROFILE ?? null) : [];
  return {
    mode_id: r.mode_id, scope: r.scope, target_id: r.target_id, mode: r.mode, allow_docs: Number(r.allow_docs) === 1 ? 1 : 0,
    protect_main: Number(r.protect_main) === 0 ? 0 : 1, created_at: r.created_at, expires_at: r.expires_at, session_ids, places,
    ...(origin_urls.length ? { origin_urls } : {}),
  };
}

/** The mirror's content now, or null when nothing is live (no mode, no boundary that can stop a call, no call). */
export function lockMirrorContent(db: Db, verifier: ProofVerifier, now: number): LockMirrorV1 | null {
  const boundaries: MirrorBoundary[] = [];
  let incomplete = false;
  // When the last lock ends, every row and boundary read counted, kept in the file or not (an incomplete mirror is
  // read as design only everywhere until then, and as nothing after it: Windows has no align-d to rewrite it).
  let liveUntil: number | null = 0;
  const ends = (e: number | null | undefined): void => {
    if (liveUntil === null) return;
    liveUntil = e === null || e === undefined || !Number.isSafeInteger(Number(e)) ? null : Math.max(liveUntil, Number(e));
  };
  for (const b of liveBoundaries(db, verifier, now)) {
    if (b.enforcement === "observe") continue;
    ends(b.expires_at);
    if (boundaries.length >= MIRROR_ROWS_MAX) {
      incomplete = true;
      continue;
    }
    const expires_at = b.expires_at === null || b.expires_at === undefined ? null : Number(b.expires_at);
    if (b.kind === "deny_destructive_shell") {
      boundaries.push({
        kind: b.kind, enforcement: b.enforcement, expires_at,
        ...(b.config.protected_branches?.length ? { protected_branches: [...b.config.protected_branches] } : {}),
        ...(b.config.rm_allow ? { rm_allow: [...b.config.rm_allow] } : {}),
      });
    } else boundaries.push({ kind: b.kind, enforcement: b.enforcement, expires_at });
  }
  const read = allLiveModesRead(db, verifier, now);
  const kept = keptRows(read.rows);
  if (read.truncated || kept.dropped) incomplete = true;
  for (const r of read.rows) if (r.mode !== "unrestricted") ends(r.expires_at);
  if (read.truncated) {
    // Targets left unread: every row that may hold counts, ended ones too (that can only keep the mirror longer).
    const left = stmt(db,
      `SELECT SUM(expires_at IS NULL) AS open, MAX(expires_at) AS last FROM scope_modes
       WHERE mode <> 'unrestricted' AND active IN (0, 1) AND (expires_at IS NULL OR expires_at > ?)`,
    ).get(now) as { open: number | null; last: number | null } | undefined;
    if (!left || Number(left.open) > 0) liveUntil = null;
    else ends(left.last);
  }
  const rows = kept.rows;
  const modes = rows.map((r) => mirrorMode(db, r, now));
  const passes: MirrorPass[] = [];
  if (rows.some((r) => r.mode === "gated")) {
    const missions = stmt(db, `SELECT mission_id FROM missions WHERE mission_pass_until > ? LIMIT ${MIRROR_ROWS_MAX}`).all(now) as { mission_id: string }[];
    for (const { mission_id } of missions) {
      const until = passUntil(db, verifier, mission_id, now);
      if (until === null) continue;
      const sessions = sessionsWhere(db, "mission_id", mission_id);
      passes.push({ mission_id, until, session_ids: sessions.map((s) => s.session_id), places: missionPlaces(db, mission_id, sessions, now) });
    }
  }
  const f = stmt(db, "SELECT on_a_call, on_a_call_since FROM fleet_state WHERE id = 1").get() as { on_a_call: number; on_a_call_since: number | null } | undefined;
  const onCall = !!f && Number(f.on_a_call) === 1;
  const pausedAll = !!stmt(db, "SELECT 1 AS x FROM sessions WHERE status = 'paused' AND pause_origin = 'fleet_all' LIMIT 1").get();
  const restricting = modes.some((m) => m.mode !== "unrestricted");
  if (!boundaries.length && !restricting && !onCall && !incomplete && !pausedAll) return null;
  return {
    live_until: onCall || pausedAll ? null : liveUntil,
    v: 1,
    written_at: now,
    boundaries,
    modes,
    passes,
    call: { on_a_call: onCall, since: onCall && f?.on_a_call_since != null ? Number(f.on_a_call_since) : null },
    ...(incomplete ? { incomplete: true } : {}),
    ...(pausedAll ? { paused_all: true } : {}),
  };
}

/**
 * The mirror's text within LOCK_MIRROR_MAX_BYTES: in full when it fits; else with the session lists of mission and
 * workstream rows and the Mission Passes dropped (session rows keep their one id; mission rows still match by
 * repository and branch, workstream rows by workstream), marked incomplete; else a minimal mirror (boundary kinds and
 * end times, the call, no modes) marked incomplete, which clients read as design only everywhere.
 */
export function lockMirrorText(content: LockMirrorV1): string {
  // live_until comes first, so a hook client reads it from the file's first bytes (lock-refusal.ts lockMirrorPresent).
  // lockMirrorContent read every row, so its value holds for the slim and minimal forms too.
  const until = mirrorLiveUntil(content);
  const { live_until: _given, ...rest } = content;
  const full = JSON.stringify({ live_until: until, ...rest });
  if (Buffer.byteLength(full) <= LOCK_MIRROR_MAX_BYTES) return full;
  const slim = JSON.stringify({
    live_until: until,
    ...rest,
    modes: content.modes.map((m) => (m.scope === "session" ? m : { ...m, session_ids: [] })),
    passes: [],
    incomplete: true,
  });
  if (Buffer.byteLength(slim) <= LOCK_MIRROR_MAX_BYTES) return slim;
  const kinds = new Map<string, MirrorBoundary>();
  for (const b of content.boundaries) {
    const k = `${b.kind}\0${b.enforcement}`;
    const had = kinds.get(k);
    // The latest end of the same kind: the minimal mirror may hold a boundary longer, never shorter.
    const end = had === undefined ? b.expires_at : had.expires_at === null || b.expires_at === null ? null : Math.max(had.expires_at, b.expires_at);
    kinds.set(k, { kind: b.kind, enforcement: b.enforcement, expires_at: end });
  }
  return JSON.stringify({
    live_until: until, v: 1, written_at: content.written_at, boundaries: [...kinds.values()], modes: [], passes: [], call: content.call, incomplete: true,
    ...(content.paused_all ? { paused_all: true } : {}),
  });
}

/**
 * The time after which nothing in this mirror can stop a call (the latest end time of its boundaries and of its modes
 * other than unrestricted), or null when something in it has no end: a lock without an end time, a call that is on,
 * or pause-all. An incomplete mirror's rows are not all in it, so only the value lockMirrorContent worked out from
 * every row it read (content.live_until) counts there; with none, null.
 */
export function mirrorLiveUntil(content: LockMirrorV1): number | null {
  if (content.call?.on_a_call || content.paused_all) return null;
  if (content.incomplete) return typeof content.live_until === "number" && Number.isSafeInteger(content.live_until) ? content.live_until : null;
  let until = 0;
  for (const r of [...content.boundaries, ...content.modes.filter((m) => m.mode !== "unrestricted")]) {
    if (r.expires_at === null || r.expires_at === undefined || !Number.isSafeInteger(r.expires_at)) return null;
    until = Math.max(until, r.expires_at);
  }
  return until;
}

export function lockMirrorPath(home: string): string {
  return path.join(home, LOCK_MIRROR);
}

let warned = false;

/** Errors a Windows rename returns while another program (antivirus, the search indexer) holds the file for a moment. */
const TRANSIENT_WIN32 = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Waits before each retry of a refused rename on Windows (ms): about 150 ms in all. */
const RETRY_WAITS_MS = [10, 20, 40, 80];

function pause(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no wait available: retry at once */
  }
}

export interface MirrorWriteOptions {
  /** Default process.platform: on win32 a rename refused for a moment is tried again. */
  readonly platform?: NodeJS.Platform;
  /** Print the once-per-process stderr line on a failure (default true; the locks CLI prints its own). */
  readonly report?: boolean;
  /** The atomic writer (tests inject a failing one). */
  readonly write?: (file: string, text: string) => void;
}

/**
 * Rewrite <home>/mission-locks.json from the ledger: an atomic write at 0600 (writeAtomic), or the file removed when
 * nothing is live. On Windows a write another program refused for a moment is tried again a few times. Never throws:
 * true when the file now says what the ledger holds (or there is no home to write to); false on a failure, which
 * leaves the previous file and logs one stderr line per process. Where align-d cannot run (Windows) the mirror is the
 * only thing the hooks read, so a caller that set a lock reports a false.
 */
export function writeLockMirror(db: Db, home: string, verifier: ProofVerifier, now: number, opts: MirrorWriteOptions = {}): boolean {
  noteLockWrite();
  const platform = opts.platform ?? process.platform;
  const write = opts.write ?? ((file: string, text: string) => writeAtomic(file, text, 0o600, false));
  let file: string | null = null;
  try {
    if (typeof home !== "string" || !home) return true;
    file = lockMirrorPath(home);
    const content = lockMirrorContent(db, verifier, now);
    if (!content) {
      fs.rmSync(file, { force: true });
      return true;
    }
    const text = lockMirrorText(content);
    for (let attempt = 0; ; attempt++) {
      try {
        write(file, text);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (platform !== "win32" || !code || !TRANSIENT_WIN32.has(code) || attempt >= RETRY_WAITS_MS.length) throw err;
        pause(RETRY_WAITS_MS[attempt]);
      }
    }
  } catch (err) {
    if (file) {
      try {
        fs.rmSync(`${file}.align-tmp-${process.pid}`, { force: true });
      } catch {
        /* nothing left behind, or it cannot be removed */
      }
    }
    if (!warned && opts.report !== false) {
      warned = true;
      try {
        process.stderr.write(`Align: could not write the lock mirror (${err instanceof Error ? err.message : String(err)}).\n`);
      } catch {
        /* stderr closed */
      }
    }
    return false;
  }
}
