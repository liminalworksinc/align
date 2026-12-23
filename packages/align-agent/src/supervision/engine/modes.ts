// Scope modes and the Mission Pass (spec 5.3 step 3, PLAN PR 3 task 9, D35, A1, A15). This module is the only writer
// of scope_modes and of missions.mission_pass_* (B3). The lock watch (engine/lock-watch.ts, D33) puts back a row that
// was removed or changed outside Align through restoreModeRow here, so the table keeps one writer module.
//
// A scope mode limits what agents may do in a session, a mission, a workstream or a repository:
//   design_only   read and run local commands; docs edits only with allow_docs; no code edits, commits, sends or pushes
//   draft_only    edits and local commits; no commits to a protected branch while protect_main; no sends or pushes
//   gated         local changes need a Mission Pass; sends, pushes and drafts go to the person for approval
//   unrestricted  a person's row with a signed proof: cuts off every wider level (boundaries still apply)
// Every live row applies at once (they intersect), so adding any row other than `unrestricted` only tightens, and an
// agent may add one freely (with an end time of at most 24 hours). Ending a row, or adding `unrestricted`, loosens:
// that takes a signed confirmation from the person (engine/confirm.ts) and goes through applyRelaxAction
// (engine/relax.ts), the only caller of applyModeRelax and grantPass. Readers verify on read (B10 rule 6): an
// `unrestricted` row or a Mission Pass whose proof does not verify is ignored, and a row turned off without a proof
// that verifies still holds.
//
// Repo-scoped rows are keyed by the realpath of the repository's git common dir (D35), so every worktree of the
// repository is under the same lock; a session matches through gitCommonDirFor(session.repo_root).
//
// The pure core (capabilitiesOf, isDocsPath, modeVerdict, effectiveRows, escapeCommand) lives in engine/mode-rules.ts,
// which this module re-exports: it takes no database and runs nothing, so the hook client's offline check loads it
// alone with the mirrored rows.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stmt, tx, type Db } from "../db/open.ts";
import { scrubText } from "../scrub.ts";
import { gitCommonDirFor, resolveRepo } from "../workstream.ts";
import { knownWorkstreamId } from "./workstream-name.ts";
import { liveBoundaries, type BoundaryKind } from "./boundaries.ts";
import {
  bindConfirmation, confirmationCovers, confirmationDecidedAt, endConfirmationCovers, nullProofVerifier, RELAX_FRESH_MS, relaxWhat, revokeConfirmation, v3ProofVerifier,
  type ClosableProofVerifier, type HumanActor, type ModeDraft, type ModeName, type ProofVerifier, type RemoteKind, type ScopeLevel,
} from "./confirm.ts";
import { readFleet } from "./fleet.ts";
import { AGENT_MODE_ROWS_MAX, AGENT_MODE_TTL_DEFAULT_MS, AGENT_MODE_TTL_MAX_MS, MISSION_PASS_MAX_MS, WIN32_LOCK_TTL_MAX_MS } from "./mc-thresholds.ts";
import { getMission, missionForFolder, MISSION_ID } from "./missions.ts";
import {
  atLeastAsStrict, CAP_WORDS, effectiveRows, insidePath, lockedRemoteKeys, MODE_NAMES, MODE_REASON_MAX, MODE_TARGET_MAX, MODE_WORDS, modeDenyText, modeVerdict, SCOPE_LEVELS, SCOPE_WORDS,
  strictHandoffText, strictLocalRow, type Capability, type Decision, type ModeRow, type ModeSetBy, type Targets,
} from "./mode-rules.ts";
import { stripUnsafeText } from "./text-checks.ts";
import { alignCommandArgs, alignPositionals } from "./guard-text.ts";

export * from "./mode-rules.ts";

const HUMAN: ReadonlySet<string> = new Set<HumanActor>(["human_cli", "human_ui", "human_remote"]);
const REMOTES: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);

// ---- Verifiers for callers outside align-d -------------------------------------------------------------------------

const NULL_VERIFIER = nullProofVerifier();
const HOME_VERIFIERS = new Map<string, ClosableProofVerifier>();
const HOME_VERIFIERS_MAX = 16;

/**
 * The person-proof verifier of a supervision home (v3ProofVerifier, one per home in this process), or one that accepts
 * nothing when the home is unknown (relaxations then read as not relaxed, the safe side). align-d's guard uses its
 * pinned verifier instead (D33).
 */
export function homeProofVerifier(home: string | null | undefined): ProofVerifier {
  if (typeof home !== "string" || !home) return NULL_VERIFIER;
  const key = path.resolve(home);
  let v = HOME_VERIFIERS.get(key);
  if (!v) {
    if (HOME_VERIFIERS.size >= HOME_VERIFIERS_MAX) {
      const [oldKey, old] = HOME_VERIFIERS.entries().next().value as [string, ClosableProofVerifier];
      HOME_VERIFIERS.delete(oldKey);
      old.close();
    }
    v = v3ProofVerifier(key);
    HOME_VERIFIERS.set(key, v);
  }
  return v;
}

/** homeProofVerifier for the supervision home that holds this ledger (align.db sits at the top of it). */
export function dbProofVerifier(db: Db): ProofVerifier {
  let file: string | null = null;
  try {
    file = db.location();
  } catch {
    file = null;
  }
  return file ? homeProofVerifier(path.dirname(file)) : NULL_VERIFIER;
}

// ---- Reading rows --------------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function toRow(r: Raw): ModeRow {
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    mode_id: String(r.mode_id),
    ...(r.remote_keys_json == null ? {} : { remote_keys_json: String(r.remote_keys_json) }),
    scope: String(r.scope) as ScopeLevel,
    target_id: String(r.target_id),
    mode: String(r.mode) as ModeName,
    allow_docs: Number(r.allow_docs),
    protect_main: Number(r.protect_main),
    set_by: String(r.set_by) as ModeSetBy,
    set_via: str(r.set_via) as RemoteKind | null,
    reason: str(r.reason),
    active: Number(r.active),
    created_at: Number(r.created_at),
    expires_at: num(r.expires_at),
    proof_id: str(r.proof_id),
    ended_at: num(r.ended_at),
    ended_by: str(r.ended_by),
    ended_proof_id: str(r.ended_proof_id),
  };
}

/**
 * Rows read for one call's targets. A person's rows and active rows come first, so they are never the ones left out;
 * when more active rows than this match, liveModes fails closed (overflowRow).
 */
const ROWS_MAX = 500;
/** The id of the row liveModes adds when more rows match than it reads (never stored). */
export const OVERFLOW_MODE_ID = "sm_overflow_rows";

/**
 * True when a person's signed mode_relax decision ended this row. A later revocation of that decision (ending the
 * unrestricted row it also inserted) does not bring the ended row back (confirm.ts endConfirmationCovers), so every
 * process reads it as ended, whether or not it saw the revocation.
 */
function endVerifies(db: Db, verifier: ProofVerifier, r: ModeRow): boolean {
  if (!r.ended_proof_id) return false;
  return endConfirmationCovers(db, verifier, r.ended_proof_id, "mode_relax", (w) => {
    const end = (w as { end?: unknown }).end;
    return Array.isArray(end) && end.includes(r.mode_id);
  });
}

/**
 * True when a person's signed mode_relax decision inserted exactly this row (its id, target, mode, flags and end) and
 * that decision is still spent on this row: bound_to is the row's own id. Ending the row revokes the binding
 * (applyModeRelax), so an ended unrestricted row written back to active with SQL does not verify again.
 */
function insertVerifies(db: Db, verifier: ProofVerifier, r: ModeRow): boolean {
  if (!r.proof_id || !HUMAN.has(r.set_by)) return false;
  if (confirmationRow(db, r.proof_id)?.bound_to !== r.mode_id) return false;
  return confirmationCovers(db, verifier, r.proof_id, "mode_relax", (w) => {
    const d = (w as { insert?: Partial<ModeDraft> | null }).insert;
    return !!d && d.mode_id === r.mode_id && d.scope === r.scope && d.target_id === r.target_id && d.mode === r.mode
      && d.allow_docs === r.allow_docs && d.protect_main === r.protect_main && (d.expires_at ?? null) === r.expires_at;
  });
}

/** A row that holds now: not past its end time, and active, or turned off without a proof that verifies (B10 rule 6). */
function rowLive(db: Db, verifier: ProofVerifier, r: ModeRow, now: number): boolean {
  if (r.expires_at !== null && r.expires_at <= now) return false;
  if (r.mode === "unrestricted") return r.active === 1 && insertVerifies(db, verifier, r); // ending it tightens: no proof needed
  return r.active === 1 || !endVerifies(db, verifier, r);
}

// For the lock watch (engine/lock-watch.ts, D33): it reads rows by SQL, judges them with the same rules as every
// reader, and puts a row back only through restoreModeRow below.

function remoteSnapshot(scope: ScopeLevel, target: string, mode: ModeName): string | null {
  if (scope !== "repo" || (mode !== "design_only" && mode !== "draft_only")) return null;
  return JSON.stringify(lockedRemoteKeys(target, process.env.HOME ?? process.env.USERPROFILE ?? null));
}

/** A scope_modes row as read by `SELECT *`, typed. */
export function modeRowOf(raw: Record<string, unknown>): ModeRow {
  return toRow(raw);
}

/** Whether a row holds now under this verifier (B10 rule 6), as liveModes judges it. */
export function modeRowHolds(db: Db, verifier: ProofVerifier, r: ModeRow, now: number): boolean {
  return rowLive(db, verifier, r, now);
}

/** Whether a person's signed mode_relax decision, verified now, ended this row. */
export function modeEndVerifies(db: Db, verifier: ProofVerifier, r: ModeRow): boolean {
  return endVerifies(db, verifier, r);
}

/** The realpath git common dir of the target's repository (D35). */
function repoKeyOf(t: Targets, now: number): string | null {
  if (t.repo_key !== undefined) return t.repo_key;
  try {
    return t.repo_root ? gitCommonDirFor(t.repo_root, now) : null;
  } catch {
    return null;
  }
}

type Keys = { session: string | null; mission: string | null; workstream: string | null; repo: string | null };

/**
 * The rows at these targets not past their end time: active rows before ended ones, a person's rows first, then the
 * newest, at most ROWS_MAX. `overflow` is true when an active row was left out (ended rows matter only when their end
 * does not verify, which the lock watch puts right).
 */
function rowsAt(db: Db, keys: Keys, now: number): { rows: ModeRow[]; overflow: boolean } {
  const raw = (stmt(db,
    `SELECT * FROM scope_modes WHERE active IN (0, 1) AND (expires_at IS NULL OR expires_at > ?)
       AND ((scope = 'session' AND target_id = ?) OR (scope = 'mission' AND target_id = ?) OR (scope = 'workstream' AND target_id = ?) OR (scope = 'repo' AND target_id = ?))
     ORDER BY active DESC, (ended_proof_id IS NULL) DESC, (set_by IN ('human_cli', 'human_ui', 'human_remote')) DESC, created_at DESC, mode_id LIMIT ${ROWS_MAX + 1}`,
  ).all(now, keys.session, keys.mission, keys.workstream, keys.repo) as Raw[]).map(toRow);
  if (raw.length <= ROWS_MAX) return { rows: raw, overflow: false };
  return { rows: raw.slice(0, ROWS_MAX), overflow: raw[ROWS_MAX].active === 1 };
}

/** The design_only row liveModes adds at the narrowest target when it could not read every active row (fail closed). */
function overflowRow(keys: Keys, now: number): ModeRow {
  const scope: ScopeLevel = keys.session ? "session" : keys.mission ? "mission" : keys.workstream ? "workstream" : "repo";
  return {
    mode_id: OVERFLOW_MODE_ID, scope, target_id: String(keys[scope] ?? ""), mode: "design_only", allow_docs: 0, protect_main: 1, set_by: "auto_policy",
    set_via: null, reason: "More locks are set here than Align reads at once, so it treats this as design only until some end.", active: 1,
    created_at: now, expires_at: null, proof_id: null, ended_at: null, ended_by: null, ended_proof_id: null,
  };
}

/**
 * The rows that hold for a call at these targets now (verify on read): rows not past their end time that are active
 * or were turned off without a proof that verifies, and `unrestricted` rows only while their own proof verifies.
 * Oldest first. effectiveRows then applies the unrestricted cut-off. When more active rows match than Align reads at
 * once (ROWS_MAX), a design_only row (OVERFLOW_MODE_ID) is added at the narrowest target: the call fails closed.
 */
export function liveModes(db: Db, verifier: ProofVerifier, t: Targets, now: number): ModeRow[] {
  const keys: Keys = { session: t.session_id || null, mission: t.mission_id || null, workstream: t.workstream_id || null, repo: repoKeyOf(t, now) };
  if (!keys.session && !keys.mission && !keys.workstream && !keys.repo) return [];
  const read = rowsAt(db, keys, now);
  const rows = read.rows.filter((r) => rowLive(db, verifier, r, now))
    .sort((a, b) => a.created_at - b.created_at || (a.mode_id < b.mode_id ? -1 : a.mode_id > b.mode_id ? 1 : 0));
  if (read.overflow) rows.push(overflowRow(keys, now));
  return rows;
}

/**
 * The end of the mission's Mission Pass when one is live: mission_pass_until after now, within MISSION_PASS_MAX_MS of
 * the person's decision, and a proof that verifies for exactly this mission and end and is bound to this mission (spent
 * on it by grantPass and not revoked). Else null (a pass written by SQL, expired, revoked and written back, or with a
 * proof that does not verify has no effect).
 */
export function passUntil(db: Db, verifier: ProofVerifier, mission_id: string | null, now: number): number | null {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return null;
  const r = stmt(db, "SELECT mission_pass_until, mission_pass_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as
    | { mission_pass_until: number | null; mission_pass_proof_id: string | null }
    | undefined;
  if (!r || r.mission_pass_until === null || r.mission_pass_proof_id === null) return null;
  const until = Number(r.mission_pass_until);
  if (!Number.isSafeInteger(until) || until <= now) return null;
  const c = stmt(db, "SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(r.mission_pass_proof_id) as
    | { bound_to: string | null }
    | undefined;
  // The proof was spent on this mission (grantPass binds it) and not revoked since (revokePass marks it; the lock watch
  // remembers a revoked decision, so writing bound_to back or copying the row does not bring it back in align-d).
  if (!c || c.bound_to !== mission_id) return null;
  let expected: string;
  try {
    expected = relaxWhat("mission_pass", { mission_id, until });
  } catch {
    return null;
  }
  // The decision time is the one signed inside the proof, not the row's column.
  const decided = confirmationDecidedAt(db, verifier, r.mission_pass_proof_id, "mission_pass", (w) => canonicalWhat(w) === expected);
  return decided !== null && until <= decided + MISSION_PASS_MAX_MS + RELAX_FRESH_MS ? until : null;
}

/** The canonical JSON of a parsed `what` (confirm.ts parses it from canonical JSON, so this round-trips exactly). */
function canonicalWhat(w: unknown): string | null {
  try {
    const o = w as Record<string, unknown>;
    if (o.kind === "mission_pass") return relaxWhat("mission_pass", { mission_id: String(o.mission_id), until: o.until as number });
    if (o.kind === "mode_relax") return relaxWhat("mode_relax", { end: o.end as string[], insert: (o.insert as ModeDraft | null) ?? null });
    return null;
  } catch {
    return null;
  }
}

// ---- Deciding a call -----------------------------------------------------------------------------------------------

/**
 * The scope modes' answer for a call at `t` with capabilities `caps` (B4.3 step 7): `deny` with the text for the agent
 * when any row that applies denies (narrowest row first), else `approve` when one needs the person's approval (the
 * caller holds it like an external send, Layer 1), else `allow`. A live, verified Mission Pass of t.mission_id changes
 * only gated rows.
 */
export function checkModes(
  db: Db, verifier: ProofVerifier, t: Targets, caps: ReadonlySet<Capability>, now: number,
): { decision: Decision; reason: string | null; row: ModeRow | null; capability?: Capability; pass?: boolean } {
  const rows = effectiveRows(liveModes(db, verifier, t, now), () => true);
  if (!rows.length) return { decision: "allow", reason: null, row: null };
  const pass = rows.some((r) => r.mode === "gated") && passUntil(db, verifier, t.mission_id, now) !== null;
  let approve: { row: ModeRow; cap: Capability } | null = null;
  for (const r of rows) {
    const v = modeVerdict(r, caps, pass);
    if (v.decision === "deny") return { decision: "deny", reason: modeDenyText(r, v.capability!, pass), row: r, capability: v.capability!, pass };
    if (v.decision === "approve" && !approve) approve = { row: r, cap: v.capability! };
  }
  if (approve) {
    return {
      decision: "approve",
      reason: `Align: ${SCOPE_WORDS[approve.row.scope]} is set to gated, so ${CAP_WORDS[approve.cap]} needs the person's approval.`,
      row: approve.row,
      capability: approve.cap,
      pass,
    };
  }
  return { decision: "allow", reason: null, row: null };
}

/** The session or workstream row stricter than gated (design_only or draft_only) that applies to a session, or null. */
export function strictLocalMode(db: Db, session_id: string | null, now: number, verifier: ProofVerifier = dbProofVerifier(db)): ModeRow | null {
  if (typeof session_id !== "string" || !session_id) return null;
  const s = stmt(db, "SELECT session_id, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(session_id) as
    | { session_id: string; mission_id: string | null; workstream_id: string | null; repo_root: string | null }
    | undefined;
  if (!s) return null;
  return strictLocalRow(effectiveRows(liveModes(db, verifier, s, now), () => true));
}

// ---- align lane create under a strict local mode (D35, PR 4 task 7a) ---------------------------------------------

/**
 * How recently a session must have been active to be read as one that may be running `align lane create` when the
 * caller does not name its session (the same window as engine/dispatch.ts CALLER_RECENT_MS). An agent's shell command
 * fires its PreToolUse hook first, which marks the session active, so the session running the command is always this
 * recent while align-d is up.
 */
export const LANE_CALLER_RECENT_MS = 2 * 60_000;
const LANE_CALLER_ROWS = 50;
const LIVE_SESSION_SQL = "('active','waiting_for_input','paused','idle')";

/** Who runs `align lane create`, as far as the caller knows. */
export interface LaneCreateCaller {
  /** The session running the command, when the caller knows it for certain (a session the ledger has). */
  readonly session_id?: string | null;
  /** The folder the command runs in. */
  readonly cwd?: string | null;
  /** The mission the new lane will belong to (`--mission`, or the folder's own). */
  readonly target_mission_id?: string | null;
  /** The mission the folder itself belongs to (resolveMission of the folder), when the caller knows it. */
  readonly cwd_mission_id?: string | null;
}

export interface LaneCreateRefusal {
  /** The strict mode that refuses (design_only or draft_only). */
  readonly mode: ModeName;
  /** The session under that mode. */
  readonly session_id: string;
  /** True when Align knows that session is the caller (named, or the only one that may be). */
  readonly named: boolean;
  /** The refusal for the person or agent. */
  readonly text: string;
}

/** The refusal text for `align lane create` from a session under a strict session or workstream mode. */
export function laneCreateText(mode: ModeName, named: boolean): string {
  return named
    ? `${strictHandoffText(mode)} A lane is a new folder for other sessions to work in, so no lane was created. End that lock first; only the person can.`
    : `Align could not tell which session is running align lane create, and one that may be is limited to ${MODE_WORDS[mode]} by a lock that does not cover other sessions, so no lane was created. End that lock first; only the person can.`;
}

/**
 * Whether a shell command line runs `align lane create`, read from its shell words as the CLI receives them
 * (guard-text.ts alignCommandArgs: quotes removed, npx and the package runners, a path to the align script, a node
 * runner of cli.ts, nested texts), so a mention in another program's words (`grep -rn 'align lane create' docs/`) is
 * not one and a quoted `align "lane" create` is (F1-14). Best effort (Known limits 7): the mission guard refuses such a
 * command from a session under strictLocalRow, where it knows the session for certain.
 */
export function laneCreateCommand(text: string): boolean {
  return alignCommandArgs(text).some((args) => {
    const [a0, a1] = alignPositionals(args);
    return a0 === "lane" && a1 === "create";
  });
}

/** A folder in the forms laneCallerSessions compares: resolved and realpath, folded on darwin and win32. */
function folderForms(folder: string): string[] {
  const fold = (d: string): string => (process.platform === "darwin" || process.platform === "win32" ? d.toLowerCase() : d);
  const out = new Set<string>([fold(path.resolve(folder))]);
  try {
    out.add(fold(fs.realpathSync.native(folder)));
  } catch {
    /* gone: the resolved form only */
  }
  return [...out];
}

/** True when `dir` is a folder strictly inside `root` (both in folderForms). */
function insideFolder(dir: string, root: string): boolean {
  const rel = path.relative(root, dir);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The git common dir (D35) of a folder, or null outside git or when it cannot be read. */
function commonOf(folder: string | null, now: number): string | null {
  if (!folder) return null;
  try {
    return gitCommonDirFor(folder, now);
  } catch {
    return null;
  }
}

type FolderSession = { session_id: string; cwd: string | null; repo_root: string | null };

/**
 * The live sessions active within LANE_CALLER_RECENT_MS that may be running a command in `cwd` (at most
 * LANE_CALLER_ROWS, newest first): those whose folder or repository root is `cwd`, is inside it, or holds it, and those
 * in any worktree of the same repository (the same git common dir). "Inside" is not read under a broad folder (a
 * filesystem root, the home folder, the folder of home folders), so a command run from the home folder does not take
 * every session for its caller. With no `cwd`, every such session.
 */
function laneCallerSessions(db: Db, cwd: string | null, now: number): string[] {
  const rows = stmt(db,
    `SELECT session_id, cwd, repo_root FROM sessions WHERE last_active_at >= ? AND status IN ${LIVE_SESSION_SQL}
     ORDER BY last_active_at DESC, session_id LIMIT ${LANE_CALLER_ROWS}`,
  ).all(now - LANE_CALLER_RECENT_MS) as FolderSession[];
  return (cwd ? rows.filter(inCallerFolder(cwd, now)) : rows).map(r => r.session_id);
}

function inCallerFolder(cwd: string, now: number): (row: FolderSession) => boolean {
  const mine = folderForms(cwd);
  const homes = folderForms(os.homedir());
  const broad = (d: string): boolean => path.parse(d).root === d || homes.some((h) => h === d || path.dirname(h) === d);
  const common = commonOf(cwd, now);
  return r => {
    for (const f of [r.cwd, r.repo_root]) {
      if (!f) continue;
      for (const theirs of folderForms(f)) {
        for (const c of mine) {
          if (theirs === c || (!broad(c) && insideFolder(theirs, c)) || (!broad(theirs) && insideFolder(c, theirs))) return true;
        }
      }
    }
    return common !== null && commonOf(r.repo_root ?? r.cwd, now) === common;
  };
}

/** A folder identifies possible senders, never a person. Include direct folder locks even
 * when no recent session is available. An unrelated session elsewhere cannot block the call. */
export function strictSenderFolder(db: Db, cwd: string, now: number, verifier: ProofVerifier): ModeRow | null {
  const repo = resolveRepo(cwd, now);
  const rows = liveModes(db, verifier, {
    session_id: null, mission_id: missionForFolder(db, cwd, now)?.mission_id ?? null,
    workstream_id: knownWorkstreamId(db, repo.repo_root, repo.git_branch, cwd), repo_root: repo.repo_root,
  }, now);
  const direct = effectiveRows(rows, () => true).find(r => r.mode === "design_only" || r.mode === "draft_only");
  if (direct) return direct;
  // Identity hints expire after two minutes. Locks do not. Start with live
  // sessions with a potentially matching lock, then verify that lock normally.
  const candidates = stmt(db,
    `SELECT session_id, cwd, repo_root FROM sessions WHERE status IN ${LIVE_SESSION_SQL}
     AND (session_id IN (SELECT target_id FROM scope_modes WHERE scope = 'session' AND mode IN ('design_only','draft_only') AND (expires_at IS NULL OR expires_at > ?))
       OR workstream_id IN (SELECT target_id FROM scope_modes WHERE scope = 'workstream' AND mode IN ('design_only','draft_only') AND (expires_at IS NULL OR expires_at > ?)))`,
  ).all(now, now) as FolderSession[];
  const matches = inCallerFolder(cwd, now);
  for (const candidate of candidates) {
    if (!matches(candidate)) continue;
    const row = strictLocalMode(db, candidate.session_id, now, verifier);
    if (row) return row;
  }
  return null;
}

/** The refusal text for `align lane create --mission` naming another mission than one under a strict mission lock. */
export function laneOtherMissionText(mode: ModeName): string {
  return `This folder's mission is limited to ${MODE_WORDS[mode]}, and that lock does not cover a lane of another mission, so no lane was created. Leave --mission out to make the lane for this mission; its lock then covers the lane.`;
}

/** The mission-scoped row stricter than gated (design_only first) that holds for a mission now, or null. */
function strictMissionRow(db: Db, verifier: ProofVerifier, mission_id: string, now: number): ModeRow | null {
  const rows = effectiveRows(liveModes(db, verifier, { session_id: null, mission_id, workstream_id: null, repo_root: null, repo_key: null }, now), () => true)
    .filter((r) => r.scope === "mission" && (r.mode === "design_only" || r.mode === "draft_only"));
  return rows.find((r) => r.mode === "design_only") ?? rows[0] ?? null;
}

/**
 * The refusal for `align lane create` (PR 4 task 7a, D35), or null when it may run. A session under a session- or
 * workstream-scoped mode stricter than gated (strictLocalMode) may not make a lane: other sessions work there, and
 * those locks do not follow the work. A caller that names a session the ledger has is checked alone. Otherwise every
 * session that may be the caller (laneCallerSessions) is read, and the command is refused when any of them is under
 * such a lock (fail closed, as engine/dispatch.ts refuseStrictSender does for a hand-off). A mission or repository
 * lock does not refuse a lane of the same mission: it covers the lane's sessions too (resolveMission files them under
 * the lane's mission, and a repository lock is keyed by the common dir every worktree shares). A lane of ANOTHER mission
 * (`target_mission_id`) is refused when the folder's mission (`cwd_mission_id`) or the mission of a session that may
 * be the caller is under a mission-scoped mode stricter than gated: that lock would not follow the lane's sessions.
 */
export function laneCreateRefusal(db: Db, caller: LaneCreateCaller, now: number, verifier: ProofVerifier = dbProofVerifier(db)): LaneCreateRefusal | null {
  const target = typeof caller?.target_mission_id === "string" && caller.target_mission_id ? caller.target_mission_id : null;
  const missionOf = (sid: string): string | null =>
    (stmt(db, "SELECT mission_id FROM sessions WHERE session_id = ?").get(sid) as { mission_id: string | null } | undefined)?.mission_id ?? null;
  /** A strict lock on a mission other than the lane's, among these (the folder's mission first). */
  const otherMission = (missions: readonly (string | null)[]): ModeRow | null => {
    if (!target) return null;
    for (const m of new Set(missions)) {
      if (!m || m === target) continue;
      const row = strictMissionRow(db, verifier, m, now);
      if (row) return row;
    }
    return null;
  };
  const cwdMission = typeof caller?.cwd_mission_id === "string" && caller.cwd_mission_id ? caller.cwd_mission_id : null;
  const id = typeof caller?.session_id === "string" && caller.session_id ? caller.session_id : null;
  if (id && stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(id)) {
    const row = strictLocalMode(db, id, now, verifier);
    if (row) return { mode: row.mode, session_id: id, named: true, text: laneCreateText(row.mode, true) };
    const other = otherMission([cwdMission, missionOf(id)]);
    return other ? { mode: other.mode, session_id: id, named: true, text: laneOtherMissionText(other.mode) } : null;
  }
  const cwd = typeof caller?.cwd === "string" && caller.cwd.trim() ? caller.cwd.trim() : null;
  const ids = laneCallerSessions(db, cwd, now);
  for (const sid of ids) {
    const row = strictLocalMode(db, sid, now, verifier);
    if (row) {
      const named = ids.length === 1;
      return { mode: row.mode, session_id: sid, named, text: laneCreateText(row.mode, named) };
    }
  }
  const other = otherMission([cwdMission, ...ids.map(missionOf)]);
  if (other) return { mode: other.mode, session_id: ids[0] ?? "", named: ids.length === 1, text: laneOtherMissionText(other.mode) };
  return null;
}

/**
 * The lock that holds `align lane drop` for whoever runs it, or null when none does. Dropping a lane runs `git worktree
 * remove`, which needs git_local (a design_only lock denies it, gated without a pass holds it), so a session under such
 * a lock may not drop a lane through the CLI either, any more than with git itself. The CLI does not know which session
 * runs it, so every session that may be the caller (laneCallerSessions, as laneCreateRefusal reads them) is checked at
 * its own places (checkModes, a Mission Pass included), fail closed. A deny or a gated approval both hold it: the CLI
 * then needs the person (lane-cli.ts). `text` says which lock and why.
 */
export function laneDropHold(db: Db, cwd: string | null, now: number, verifier: ProofVerifier = dbProofVerifier(db)): { row: ModeRow; text: string } | null {
  const caps: ReadonlySet<Capability> = new Set<Capability>(["git_local"]);
  const ids = laneCallerSessions(db, typeof cwd === "string" && cwd.trim() ? cwd.trim() : null, now);
  for (const sid of ids) {
    const s = stmt(db, "SELECT session_id, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(sid) as
      | { session_id: string; mission_id: string | null; workstream_id: string | null; repo_root: string | null }
      | undefined;
    if (!s) continue;
    const v = checkModes(db, verifier, s, caps, now);
    if (v.decision === "allow" || !v.row) continue;
    const who = ids.length === 1
      ? `${SCOPE_WORDS[v.row.scope]} is set to ${MODE_WORDS[v.row.mode]}`
      : `Align could not tell which session is running align lane drop, and one that may be is under a lock set to ${MODE_WORDS[v.row.mode]}`;
    return { row: v.row, text: `Dropping a lane removes its folder with git, and ${who}, so only the person can drop it.` };
  }
  return null;
}

/** The lane facts laneLandHold reads. */
export type LandingLane = { lane_id: string; mission_id: string; repo_root: string; worktree_path: string; git_branch: string; base_branch: string; owner_session_id: string | null };

/**
 * The lock that holds `align lane land` for this lane, or null when none does. Landing fast-forwards the lane's base
 * branch in the main checkout, which a direct `git merge` there would need `git_main` (and `git_local`) for, so the same
 * capabilities are checked (checkModes, a Mission Pass included) at every place the landing touches or comes from: the
 * main checkout (the lane's mission, its repository and the base branch's workstream), the lane's own workstream (the
 * draft_only lock a spawned worker runs under, D38) and the lane's owner session. Then whoever runs it: the CLI does not
 * know which session runs it, so every session that may be the caller (laneCallerSessions of `cwd`, as laneDropHold and
 * laneCreateRefusal read them) is checked at its own places, fail closed. A session the person barred from main (a D38
 * worker's session lock, `align mode draft-only --session`) may not land another lane through a package script any more
 * than with `git merge`. The cost of failing closed: while such a session is live in any worktree of the repository, an
 * agent's landing there needs the person too. A deny or a gated approval both hold it: the CLI then needs the person and
 * their signed confirmation (lane-cli.ts). `text` says which lock and why.
 */
export function laneLandHold(db: Db, lane: LandingLane, cwd: string | null, now: number, verifier: ProofVerifier = dbProofVerifier(db)): { row: ModeRow; text: string } | null {
  const caps: ReadonlySet<Capability> = new Set<Capability>(["git_local", "git_main"]);
  const places: Targets[] = [
    { session_id: null, mission_id: lane.mission_id, workstream_id: knownWorkstreamId(db, lane.repo_root, lane.base_branch), repo_root: lane.repo_root },
    { session_id: null, mission_id: null, workstream_id: knownWorkstreamId(db, lane.worktree_path, lane.git_branch), repo_root: null, repo_key: null },
  ];
  if (lane.owner_session_id) places.push({ session_id: lane.owner_session_id, mission_id: null, workstream_id: null, repo_root: null, repo_key: null });
  // Every other mission of this repository with a mission-scoped lock: landing moves the main checkout those missions
  // work in, whichever mission the lane was made for (a lane bound to another mission must not slip past their locks).
  for (const mission_id of lockedRepoMissions(db, lane, now)) places.push({ session_id: null, mission_id, workstream_id: null, repo_root: null, repo_key: null });
  for (const t of places) {
    const v = checkModes(db, verifier, t, caps, now);
    if (v.decision === "allow" || !v.row) continue;
    return {
      row: v.row,
      text: `Landing lane ${lane.lane_id} moves ${lane.base_branch} in the main checkout, and ${SCOPE_WORDS[v.row.scope]} is set to ${MODE_WORDS[v.row.mode]}, so only the person can land it, with their approval key.`,
    };
  }
  const ids = laneCallerSessions(db, typeof cwd === "string" && cwd.trim() ? cwd.trim() : null, now);
  for (const sid of ids) {
    const s = stmt(db, "SELECT session_id, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(sid) as
      | { session_id: string; mission_id: string | null; workstream_id: string | null; repo_root: string | null }
      | undefined;
    if (!s) continue;
    const v = checkModes(db, verifier, s, caps, now);
    if (v.decision === "allow" || !v.row) continue;
    const who = ids.length === 1
      ? `the session running it is under a lock set to ${MODE_WORDS[v.row.mode]}`
      : `Align could not tell which session is running align lane land, and one that may be is under a lock set to ${MODE_WORDS[v.row.mode]}`;
    return {
      row: v.row,
      text: `Landing lane ${lane.lane_id} moves ${lane.base_branch} in the main checkout, and ${who}, so only the person can land it, with their approval key.`,
    };
  }
  return null;
}

/** How many locked missions laneLandHold reads at most (newest rows first); more is far beyond any real ledger. */
const LAND_MISSIONS_MAX = 200;

/** The missions other than the lane's own with a mission-scoped row not past its end, in the lane's repository. */
function lockedRepoMissions(db: Db, lane: LandingLane, now: number): string[] {
  const common = repoKeyOf({ session_id: null, mission_id: null, workstream_id: null, repo_root: lane.repo_root }, now);
  if (!common) return [];
  const rows = stmt(db,
    `SELECT m.mission_id, m.repo_root FROM missions m
     WHERE m.mission_id <> ? AND m.repo_root IS NOT NULL AND m.mission_id IN (
       SELECT target_id FROM scope_modes WHERE scope = 'mission' AND active IN (0, 1) AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC LIMIT ${LAND_MISSIONS_MAX})`,
  ).all(lane.mission_id, now) as { mission_id: string; repo_root: string }[];
  return rows.filter((m) => repoKeyOf({ session_id: null, mission_id: null, workstream_id: null, repo_root: m.repo_root }, now) === common).map((m) => m.mission_id);
}

// ---- Writing rows --------------------------------------------------------------------------------------------------

const newModeId = (): string => `sm_${randomBytes(8).toString("hex")}`;

function cleanReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string") return null;
  const s = scrubText(stripUnsafeText(reason, false)).trim().slice(0, MODE_REASON_MAX);
  return s || null;
}

/**
 * The target_id a row is stored under: a repository folder (any worktree, or its common dir) becomes the realpath of
 * its git common dir (D35); other levels keep the id given. Throws for a repository Align cannot find.
 */
export function modeTargetId(scope: ScopeLevel, target_id: string, now: number): string {
  if (typeof target_id !== "string" || !target_id.trim() || target_id.length > MODE_TARGET_MAX || /[\u0000-\u001f]/.test(target_id)) {
    throw new Error(`A lock needs a target id of at most ${MODE_TARGET_MAX} characters.`);
  }
  if (scope !== "repo") return target_id;
  if (!path.isAbsolute(target_id)) throw new Error("A repository lock needs the repository's full folder path.");
  const common = gitCommonDirFor(target_id, now);
  if (!common) throw new Error("That folder is not inside a git repository, so a repository lock cannot be set there.");
  return common;
}

function getModeRow(db: Db, mode_id: string): ModeRow | null {
  const r = stmt(db, "SELECT * FROM scope_modes WHERE mode_id = ?").get(mode_id) as Raw | undefined;
  return r ? toRow(r) : null;
}

/**
 * Add a scope mode row: always a tightening (every live row applies at once), so it needs no proof; `unrestricted` is
 * refused. Agent rows (agent_mcp, agent_cli) get an end time: AGENT_MODE_TTL_DEFAULT_MS from now when none is given,
 * and at most AGENT_MODE_TTL_MAX_MS. On win32 every row needs an end time within WIN32_LOCK_TTL_MAX_MS (D21). A repo
 * target is stored as its git common dir (modeTargetId). The reason is scrubbed. The caller rewrites the lock mirror.
 * The same lock (mode, flags, setter, reason) set again while one lasting at least as long is active returns that row; agents
 * may hold at most AGENT_MODE_ROWS_MAX active rows at one target, so a loop cannot bury a person's lock under rows.
 * Throws an Error with a plain message for input it refuses; writes nothing then.
 */
export function setMode(
  db: Db,
  req: {
    scope: ScopeLevel;
    target_id: string;
    mode: Exclude<ModeName, "unrestricted">;
    allow_docs: boolean;
    protect_main: boolean;
    expires_at: number | null;
    reason: string | null;
    set_by: "human_cli" | "human_ui" | "agent_mcp" | "agent_cli" | "auto_policy";
  },
  now: number,
  platform: NodeJS.Platform = process.platform,
): ModeRow {
  if (!Number.isSafeInteger(now)) throw new Error("Setting a lock needs the current time.");
  if (!SCOPE_LEVELS.includes(req.scope)) throw new Error(`Unknown lock scope: ${String(req.scope)}.`);
  if ((req.mode as string) === "unrestricted") throw new Error("unrestricted loosens every lock, so only the person can set it, with their approval key (align mode unrestricted).");
  if (req.mode !== "design_only" && req.mode !== "draft_only" && req.mode !== "gated") throw new Error(`Unknown mode: ${String(req.mode)}.`);
  if (!["human_cli", "human_ui", "agent_mcp", "agent_cli", "auto_policy"].includes(req.set_by)) throw new Error(`Unknown setter: ${String(req.set_by)}.`);
  let expires = req.expires_at;
  if (expires !== null && (!Number.isSafeInteger(expires) || expires <= now)) throw new Error("A lock's end time must be in the future.");
  if (req.set_by === "agent_mcp" || req.set_by === "agent_cli" || req.set_by === "auto_policy") {
    expires = Math.min(expires ?? now + AGENT_MODE_TTL_DEFAULT_MS, now + AGENT_MODE_TTL_MAX_MS);
  }
  if (platform === "win32") {
    if (expires === null) throw new Error("On Windows a lock needs an end time (--ttl), because Align cannot loosen one there yet.");
    if (expires - now > WIN32_LOCK_TTL_MAX_MS) throw new Error(`On Windows a lock can last at most ${Math.round(WIN32_LOCK_TTL_MAX_MS / 86_400_000)} days.`);
  }
  const target = modeTargetId(req.scope, req.target_id, now);
  const allow_docs = req.allow_docs ? 1 : 0;
  const protect_main = req.protect_main === false ? 0 : 1;
  const reason = cleanReason(req.reason);
  // The same lock (mode, flags, setter and reason), set again while one that lasts at least as long holds: keep that one.
  const same = stmt(db,
    `SELECT mode_id FROM scope_modes WHERE scope = ? AND target_id = ? AND active = 1 AND mode = ? AND allow_docs = ? AND protect_main = ? AND set_by = ?
       AND reason IS ? AND (expires_at IS NULL OR (expires_at > ? AND ? IS NOT NULL AND expires_at >= ?)) ORDER BY created_at DESC LIMIT 1`,
  ).get(req.scope, target, req.mode, allow_docs, protect_main, req.set_by, reason, now, expires, expires) as { mode_id: string } | undefined;
  if (same) return getModeRow(db, same.mode_id) as ModeRow;
  if (req.set_by === "agent_mcp" || req.set_by === "agent_cli") {
    const held = stmt(db,
      `SELECT COUNT(*) AS n FROM scope_modes WHERE scope = ? AND target_id = ? AND active = 1 AND set_by IN ('agent_mcp', 'agent_cli')
         AND (expires_at IS NULL OR expires_at > ?)`,
    ).get(req.scope, target, now) as { n: number };
    if (Number(held.n) >= AGENT_MODE_ROWS_MAX) {
      throw new Error(`Agents already hold ${AGENT_MODE_ROWS_MAX} locks here, the most Align keeps for agents at one place. One must end or be turned off (align mode status) before another is set.`);
    }
  }
  const row = {
    mode_id: newModeId(),
    allow_docs,
    protect_main,
    reason,
  };
  stmt(db,
    `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, set_via, proof_id, reason, active, created_at, expires_at, remote_keys_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, ?, ?)`,
  ).run(row.mode_id, req.scope, target, req.mode, row.allow_docs, row.protect_main, req.set_by, row.reason, now, expires, remoteSnapshot(req.scope, target, req.mode));
  return getModeRow(db, row.mode_id) as ModeRow;
}

/** What a mode relax ends and inserts, the `what` its proof signs (relaxWhat), and the question shown to the person. */
export interface ModeRelaxPlan {
  readonly end: readonly string[];
  readonly insert: ModeDraft | null;
  readonly what: string;
  readonly statement: string;
}

/** A name for a lock's target in a question to the person: control characters removed, quoted, clipped. */
function targetLabel(db: Db, scope: ScopeLevel, target_id: string): string {
  const clean = (s: string, n: number): string => {
    const t = stripUnsafeText(s, false).replace(/["\u201c\u201d]/g, "'").trim();
    return t.length > n ? `${t.slice(0, n - 3)}...` : t;
  };
  if (scope === "mission") {
    const m = MISSION_ID.test(target_id) ? getMission(db, target_id) : null;
    return m ? `mission "${clean(m.title, 60)}" (${target_id})` : `mission ${clean(target_id, 40)}`;
  }
  if (scope === "repo") {
    const root = path.basename(target_id) === ".git" ? path.dirname(target_id) : target_id;
    return `repository "${clean(path.basename(root), 60)}"`;
  }
  if (scope === "workstream") return `workstream "${clean(target_id, 60)}"`;
  return `session ${clean(target_id, 60)}`;
}

function untilText(expires_at: number | null, now: number): string {
  if (expires_at === null) return "";
  const h = (expires_at - now) / 3_600_000;
  if (h <= 0) return "";
  return h >= 1 ? ` for ${Math.round(h)} hour${Math.round(h) === 1 ? "" : "s"}` : ` for ${Math.max(1, Math.round(h * 60))} minutes`;
}

/**
 * What a new row's flags allow that a row there now refuses, as a clause for the person's statement (empty when the
 * flags loosen nothing): edits to docs files under design_only (allow_docs), and commits to a protected branch under
 * draft_only, or under gated with a Mission Pass (protect_main off). A change that keeps the mode and only flips a flag
 * is a real loosening, so the window must say what it allows; otherwise it would read "from design only to design only".
 */
function flagsLoosened(draft: ModeDraft, current: readonly ModeRow[]): string {
  const parts: string[] = [];
  const refuses = (cap: Capability, pass: boolean) => current.some((r) => modeVerdict(r, new Set([cap]), pass).decision !== "allow");
  if (draft.mode === "design_only" && draft.allow_docs === 1 && refuses("edit_docs", false)) parts.push("edits to docs files");
  if ((draft.mode === "draft_only" || draft.mode === "gated") && draft.protect_main === 0 && refuses("git_main", true)) {
    parts.push(draft.mode === "gated" ? "commits to protected branches such as main under a Mission Pass" : "commits to protected branches such as main");
  }
  return parts.length ? ` with ${parts.join(" and ")} allowed` : "";
}

/**
 * The plan for leaving the target (scope, target_id) with only `wanted` ("off": no row), or null when that is no
 * loosening: `wanted` is at least as strict as every row that holds there now in every capability (setMode adds it,
 * no proof needed), or "off" with no row there. Otherwise the plan ends every row that holds at the target and inserts
 * `wanted` as a person's row; its `what` (relaxWhat) is what the person's confirmation must sign, and applyModeRelax
 * (through applyRelaxAction) carries it out. `unrestricted` is always a loosening. A repo target is read as its git
 * common dir (modeTargetId). Throws for a target or end time it refuses.
 */
export function planModeRelax(
  db: Db,
  verifier: ProofVerifier,
  at: { scope: ScopeLevel; target_id: string },
  wanted: ModeName | "off",
  opts: { allow_docs: boolean; protect_main: boolean; expires_at: number | null },
  now: number,
): ModeRelaxPlan | null {
  if (!SCOPE_LEVELS.includes(at.scope)) throw new Error(`Unknown lock scope: ${String(at.scope)}.`);
  if (wanted !== "off" && !MODE_NAMES.includes(wanted)) throw new Error(`Unknown mode: ${String(wanted)}.`);
  if (opts.expires_at !== null && (!Number.isSafeInteger(opts.expires_at) || opts.expires_at <= now)) throw new Error("A lock's end time must be in the future.");
  const target = modeTargetId(at.scope, at.target_id, now);
  const keys = { session: null, mission: null, workstream: null, repo: null, [at.scope]: target } as { session: string | null; mission: string | null; workstream: string | null; repo: string | null };
  const current = rowsAt(db, keys, now).rows.filter((r) => r.scope === at.scope && r.target_id === target && rowLive(db, verifier, r, now));
  const label = targetLabel(db, at.scope, target);
  if (wanted === "off") {
    if (!current.length) return null;
    const end = current.map((r) => r.mode_id);
    const modes = [...new Set(current.map((r) => MODE_WORDS[r.mode]))].join(" and ");
    return { end: [...end].sort(), insert: null, what: relaxWhat("mode_relax", { end, insert: null }), statement: `Turn off the ${modes} lock on ${label}, so agents are no longer limited by it there?` };
  }
  const draft: ModeDraft = {
    mode_id: newModeId(),
    scope: at.scope,
    target_id: target,
    mode: wanted,
    allow_docs: opts.allow_docs ? 1 : 0,
    protect_main: opts.protect_main === false ? 0 : 1,
    expires_at: opts.expires_at,
  };
  if (wanted !== "unrestricted" && current.every((r) => atLeastAsStrict(draft, r))) return null;
  const end = current.map((r) => r.mode_id);
  const span = untilText(opts.expires_at, now);
  const flags = wanted === "unrestricted" ? "" : flagsLoosened(draft, current);
  const statement = wanted === "unrestricted"
    ? `Let agents work on ${label} without any mode limits${span}? Boundaries still apply.`
    : current.length
      ? `Change the lock on ${label} from ${[...new Set(current.map((r) => MODE_WORDS[r.mode]))].join(" and ")} to ${MODE_WORDS[wanted]}${flags}${span}?`
      : `Set ${label} to ${MODE_WORDS[wanted]}${flags}${span}?`;
  return { end: [...end].sort(), insert: draft, what: relaxWhat("mode_relax", { end, insert: draft }), statement };
}

export type ModeWriteResult<T> = { ok: true } & T | { ok: false; status: 403 | 404 | 409; error: string };

interface ConfirmationRow { kind: string; what: string; actor: string; via: string | null; decided_at: number; bound_to: string | null }

function confirmationRow(db: Db, id: string): ConfirmationRow | null {
  if (typeof id !== "string" || !id) return null;
  const r = stmt(db, "SELECT kind, what, actor, via, decided_at, bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id) as Raw | undefined;
  if (!r) return null;
  return { kind: String(r.kind), what: String(r.what), actor: String(r.actor), via: r.via == null ? null : String(r.via), decided_at: Number(r.decided_at), bound_to: r.bound_to == null ? null : String(r.bound_to) };
}

type By = { confirmation_id: string; actor: HumanActor; via: RemoteKind | null };

/**
 * The checks every relax write makes on its confirmation: a person's decision of `kind` for exactly `what`, from the
 * actor and channel in `by`, decided at most RELAX_FRESH_MS ago, whose signature the verifier accepts now, and spent on
 * nothing but `bindTo` (bound here when it is not bound yet). Null when it holds, else the refusal.
 */
function useConfirmation(db: Db, verifier: ProofVerifier, by: By, kind: "mode_relax" | "mission_pass", what: string, bindTo: string, now: number): { status: 403 | 409; error: string } | null {
  if (!by || !HUMAN.has(by.actor)) return { status: 409, error: "Only a person can loosen a lock." };
  const via = by.via ?? null;
  if (via !== null && (by.actor !== "human_remote" || !REMOTES.has(via))) return { status: 409, error: "Only a remote approval names the channel it came from." };
  const c = confirmationRow(db, by.confirmation_id);
  if (!c || c.kind !== kind || c.what !== what || c.actor !== by.actor || c.via !== via) return { status: 409, error: "The approval does not match this change." };
  if (!Number.isFinite(c.decided_at) || now - c.decided_at > RELAX_FRESH_MS) return { status: 409, error: "That approval is too old to use. Approve again." };
  if (!confirmationCovers(db, verifier, by.confirmation_id, kind, (w) => canonicalWhat(w) === what)) {
    return { status: 403, error: "The approval did not verify for this change, so nothing changed." };
  }
  if (c.bound_to !== null && c.bound_to !== bindTo) return { status: 409, error: "That approval was already used." };
  if (c.bound_to === null && !bindConfirmation(db, by.confirmation_id, bindTo, now)) return { status: 409, error: "That approval was already used." };
  return null;
}

/** The row id a mode relax binds its confirmation to: the inserted row, else the first ended row. */
export function modeRelaxBindId(plan: Pick<ModeRelaxPlan, "end" | "insert">): string {
  return plan.insert?.mode_id ?? [...new Set(plan.end)].sort()[0] ?? "";
}

/**
 * Carry out a mode relax plan: the relax path only (applyRelaxAction routes `mode_relax` here, B10 rule 4). The
 * confirmation must be the person's mode_relax decision for exactly relaxWhat(plan) (useConfirmation). Each ended row
 * gets active 0, ended_at, ended_by = by.actor and ended_proof_id = the confirmation; the inserted row gets set_by =
 * by.actor, set_via = by.via and proof_id = the confirmation. 404 when a row to end no longer exists; 409 when the
 * inserted id is taken or the confirmation does not fit; 403 when it does not verify. The caller rewrites the lock
 * mirror.
 */
export function applyModeRelax(db: Db, verifier: ProofVerifier, plan: Pick<ModeRelaxPlan, "end" | "insert">, by: By, now: number): ModeWriteResult<{ ended: string[]; inserted: ModeRow | null }> {
  let what: string;
  try {
    what = relaxWhat("mode_relax", { end: plan.end, insert: plan.insert });
  } catch {
    return { ok: false, status: 409, error: "The lock change is not valid." };
  }
  const ins = plan.insert;
  if (ins && (!/^sm_[0-9a-f]{16}$/.test(ins.mode_id) || !SCOPE_LEVELS.includes(ins.scope) || !MODE_NAMES.includes(ins.mode))) {
    return { ok: false, status: 409, error: "The lock to set is not valid." };
  }
  return tx(db, () => {
    const end = [...new Set(plan.end)].sort();
    for (const id of end) if (!getModeRow(db, id)) return { ok: false as const, status: 404 as const, error: "A lock this change ends no longer exists." };
    if (ins && getModeRow(db, ins.mode_id)) return { ok: false as const, status: 409 as const, error: "That lock was already set." };
    const refused = useConfirmation(db, verifier, by, "mode_relax", what, modeRelaxBindId(plan), now);
    if (refused) return { ok: false as const, ...refused };
    for (const id of end) {
      const prior = getModeRow(db, id);
      stmt(db, "UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = ?, ended_proof_id = ? WHERE mode_id = ?").run(now, by.actor, by.confirmation_id, id);
      // An ended unrestricted row's insert proof is revoked, so writing the row back to active with SQL does not bring
      // it back (insertVerifies requires the proof still bound to the row), as for a revoked Mission Pass.
      if (prior?.mode === "unrestricted" && prior.proof_id) revokeConfirmation(db, prior.proof_id, prior.mode_id);
    }
    let inserted: ModeRow | null = null;
    if (ins) {
      stmt(db,
        `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, set_via, proof_id, reason, active, created_at, expires_at, remote_keys_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)`,
      ).run(ins.mode_id, ins.scope, ins.target_id, ins.mode, ins.allow_docs, ins.protect_main, by.actor, by.via ?? null, by.confirmation_id, now, ins.expires_at, remoteSnapshot(ins.scope, ins.target_id, ins.mode));
      inserted = getModeRow(db, ins.mode_id);
    }
    return { ok: true as const, ended: end, inserted };
  });
}

/**
 * Turn on a mission's Mission Pass until `until`: the relax path only (applyRelaxAction routes `mission_pass` here).
 * `until` must be after now and at most MISSION_PASS_MAX_MS ahead; the confirmation must be the person's mission_pass
 * decision for exactly relaxWhat("mission_pass", { mission_id, until }) (bound to the mission id). Writes
 * mission_pass_until, mission_pass_set_by = by.actor, mission_pass_via = by.via and mission_pass_proof_id. 404 for an
 * unknown mission.
 */
export function grantPass(db: Db, verifier: ProofVerifier, mission_id: string, until: number, by: By, now: number): ModeWriteResult<{ until: number }> {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return { ok: false, status: 404, error: "No mission with that id." };
  if (!Number.isSafeInteger(until) || until <= now) return { ok: false, status: 409, error: "A Mission Pass must end in the future." };
  if (until - now > MISSION_PASS_MAX_MS) return { ok: false, status: 409, error: `A Mission Pass lasts at most ${MISSION_PASS_MAX_MS / 3_600_000} hours.` };
  const what = relaxWhat("mission_pass", { mission_id, until });
  return tx(db, () => {
    if (!getMission(db, mission_id)) return { ok: false as const, status: 404 as const, error: "No mission with that id." };
    const refused = useConfirmation(db, verifier, by, "mission_pass", what, mission_id, now);
    if (refused) return { ok: false as const, ...refused };
    // The pass this one replaces can no longer be written back.
    const prior = stmt(db, "SELECT mission_pass_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as { mission_pass_proof_id: string | null } | undefined;
    if (prior?.mission_pass_proof_id && prior.mission_pass_proof_id !== by.confirmation_id) revokeConfirmation(db, prior.mission_pass_proof_id, mission_id);
    stmt(db,
      "UPDATE missions SET mission_pass_until = ?, mission_pass_set_by = ?, mission_pass_via = ?, mission_pass_proof_id = ?, updated_at = ? WHERE mission_id = ?",
    ).run(until, by.actor, by.via ?? null, by.confirmation_id, now, mission_id);
    return { ok: true as const, until };
  });
}

/**
 * End a mission's Mission Pass (a tightening: no proof). Its proof is marked revoked (confirm.ts revokeConfirmation),
 * so writing the pass back with SQL does not bring it back (passUntil). True when the mission had one.
 */
export function revokePass(db: Db, mission_id: string, now: number): boolean {
  if (typeof mission_id !== "string" || !MISSION_ID.test(mission_id)) return false;
  return tx(db, () => {
    const prior = stmt(db, "SELECT mission_pass_proof_id FROM missions WHERE mission_id = ? AND mission_pass_until IS NOT NULL").get(mission_id) as
      | { mission_pass_proof_id: string | null }
      | undefined;
    if (!prior) return false;
    if (prior.mission_pass_proof_id) revokeConfirmation(db, prior.mission_pass_proof_id, mission_id);
    const r = stmt(db,
      `UPDATE missions SET mission_pass_until = NULL, mission_pass_set_by = NULL, mission_pass_via = NULL, mission_pass_proof_id = NULL, updated_at = ?
       WHERE mission_id = ? AND mission_pass_until IS NOT NULL`,
    ).run(now, mission_id);
    return Number(r.changes) > 0;
  });
}

// ---- Putting a lock back (D33) --------------------------------------------------------------------------------------

/**
 * Write a scope_modes row back exactly as the lock watch last saw it (every column), inserting it when it was deleted
 * and overwriting it when it was changed. The second writer path of this table, used only by engine/lock-watch.ts for
 * a lock that was removed or changed outside Align (D33; LEAF open finding 2(b): restore functions live in each table's
 * own writer, and the watch calls them). The row was valid when it was read, so the table's CHECKs hold. The caller
 * runs it inside its own tx() and rewrites the lock mirror after the commit.
 */
export function restoreModeRow(db: Db, r: ModeRow): void {
  stmt(db,
    `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, set_via, proof_id, reason, active, created_at, expires_at,
       ended_at, ended_by, ended_proof_id, remote_keys_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(mode_id) DO UPDATE SET scope = excluded.scope, target_id = excluded.target_id, mode = excluded.mode, allow_docs = excluded.allow_docs,
       protect_main = excluded.protect_main, set_by = excluded.set_by, set_via = excluded.set_via, proof_id = excluded.proof_id, reason = excluded.reason,
       active = excluded.active, created_at = excluded.created_at, expires_at = excluded.expires_at, ended_at = excluded.ended_at,
       ended_by = excluded.ended_by, ended_proof_id = excluded.ended_proof_id, remote_keys_json = excluded.remote_keys_json`,
  ).run(
    r.mode_id, r.scope, r.target_id, r.mode, r.allow_docs, r.protect_main, r.set_by, r.set_via, r.proof_id, r.reason, r.active, r.created_at, r.expires_at,
    r.ended_at, r.ended_by, r.ended_proof_id, r.remote_keys_json ?? null,
  );
}

// ---- Status --------------------------------------------------------------------------------------------------------

/** The rows that hold at the targets, the ones that apply (effectiveRows), and the live Mission Pass end. */
export function modeStatus(db: Db, verifier: ProofVerifier, t: Targets, now: number): { rows: ModeRow[]; effective: ModeRow[]; pass_until: number | null } {
  const rows = liveModes(db, verifier, t, now);
  return { rows, effective: effectiveRows(rows, () => true), pass_until: passUntil(db, verifier, t.mission_id, now) };
}

/**
 * The locks a mission's handoff packet lists (PR 2 `constraints`): the mode rows that apply at the targets (narrowest
 * first), the live Mission Pass end, whether a call is on, and the kinds of the live boundaries that can apply there
 * (no terms: kinds only). Verified on read like every other reader.
 */
export function missionConstraints(db: Db, verifier: ProofVerifier, t: Targets, now: number): { modes: { scope: ScopeLevel; mode: ModeName; expires_at: number | null }[]; pass_until: number | null; on_a_call: boolean; boundaries: BoundaryKind[] } {
  const st = modeStatus(db, verifier, t, now);
  const repoKey = repoKeyOf(t, now);
  const kinds = new Set<BoundaryKind>();
  for (const b of liveBoundaries(db, verifier, now)) {
    const c = b.config ?? {};
    if (c.missions?.length && !(t.mission_id && c.missions.includes(t.mission_id))) continue;
    if (c.repos?.length) {
      const hit = c.repos.some((r) => {
        if (typeof r !== "string" || !r) return false;
        if (t.repo_root && insidePath(t.repo_root, r, process.platform === "darwin" || process.platform === "win32")) return true;
        try {
          return repoKey !== null && gitCommonDirFor(r, now) === repoKey;
        } catch {
          return false;
        }
      });
      if (!hit) continue;
    }
    kinds.add(b.kind);
  }
  return {
    modes: st.effective.map((r) => ({ scope: r.scope, mode: r.mode, expires_at: r.expires_at })),
    pass_until: st.pass_until,
    on_a_call: readFleet(db).on_a_call,
    boundaries: [...kinds].sort(),
  };
}
