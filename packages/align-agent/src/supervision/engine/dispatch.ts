// Mission-addressed dispatch (spec 5.2.1 and 5.2.2; PLAN PR 2 task 9): steer the live sessions of a mission by
// mission id, hand a task to a harness on a mission through the delivery ladder, and the background tick that
// delivers deferred tasks, records the model a dispatched session runs, and re-pushes waiting tasks.
//
//   delegate ladder (one target: the mission's live sessions of that harness, newest first)
//     busy (active, waiting_for_input)  -> mailbox rung: a next_turn message, taken at its next turn ($0)
//     idle, active push on              -> wake rung: the message, then pushWithin (engine/wake.ts)
//     idle, active push off             -> mailbox rung, queued_target_idle: taken at its next hook
//     paused                            -> mailbox rung: taken after it resumes
//     no live session, spawn allowed    -> spawn rung (PR 4, D38): only with the person's opt-in (mission-mode.json
//                                          allow_spawn with a proof that verifies), active push on, and a Claude Code
//                                          or Codex task. The worker starts in a lane worktree (a free lane of the
//                                          mission, else a new dl-<8 hex> lane), never the repository root, under a
//                                          workstream draft_only lock. Caps: SPAWN_MAX_PER_DAY, SPAWN_MAX_LIVE_PER_MISSION.
//                                          Any failure falls back to deferred with the reason.
//     no live session                   -> deferred: nothing is launched. dispatchTick delivers the task through
//                                          the mailbox when a session of that mission and harness appears within
//                                          DEFERRED_DISPATCH_TTL_MS; after that the row is left alone. One low
//                                          notification per deferred dispatch tells the person (PR 3 task 15a).
//
// A dispatch is `queued` while its mailbox message waits and `delivered` once a hook, a relay or a push handed it
// over (dispatchTick keeps the two in step). Text one agent session sends another goes through peerMessage only
// (D36): secret-scrubbed, home paths masked, capped, rate limited per sender, stored with origin 'agent_peer', and
// shown under its own header by engine/mailbox.ts formatMessages. align-d never runs a dispatch's verify_cmd: it is
// text in the work packet for the worker to run itself (D2), and missions.verify_cmd is never written here (B3, D37).
//
// dispatchTick also links spawned sessions to their dispatch (Claude Code by the --session-id Align chose, Codex by the
// lane owner claim at its session start) and checks per-dispatch budgets (D27): a session Align started is paused by
// the breaker at its budget, a session that only received the task gets a notice.
//
// This module is the only writer of the dispatches table (D13). It imports no child_process: pushes go through the
// injected WakeDeps and spawns through SpawnDeps (platform/spawn.ts realSpawnDeps, loaded only when a spawn runs).
// No await runs inside tx() (D24).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { scrubText } from "../scrub.ts";
import { maskUser, redactSecrets, stripUnsafeText } from "./text-checks.ts";
import { modelTier, type Tier } from "../spend/tiers.ts";
import {
  AFTER_OPTION, AFTER_WIN_OPTION, defuseHeaders, HANDOFF_HEADER, homeless, markPacketsChanged, materializeHandoff, packetHome, packetOutOfDate, readPacket, unbracket,
} from "./handoff.ts";
import { control, harnessLabel, latchFile, MAX_BODY_CHARS, MAX_ROUNDS, MODES, PEER_HEADER, ROUND_WINDOW_MS, roundsFor, SteerError, steer, type MessageRow, type Mode } from "./mailbox.ts";
import { verifyPausePath } from "../pause.ts";
import {
  DEFERRED_DISPATCH_TTL_MS, PEER_MSG_PER_WINDOW, PEER_MSG_WINDOW_MS, PEER_STEER_MAX_CHARS, SPAWN_MAX_LIVE_PER_MISSION, SPAWN_MAX_PER_DAY,
} from "./mc-thresholds.ts";
import {
  canonicalFolder, folderPaths, getMission, hostFolderSys, LIVE_STATUSES, MISSION_ID, MISSION_LIVE_WINDOW_MS, missionForSession, missionSessions, normalizeHarness,
  type FolderSys, type MissionRow, type MissionSessionRow,
} from "./missions.ts";
import { answerWithin, pushMessage, type DeliveryState, type Receipt, type WakeDeps, type WakeGate } from "./wake.ts";
import { gitCommonDirFor, gitDirFor, nogitFolder } from "../workstream.ts";
import { knownWorkstreamId, ledgerWorkstreamId } from "./workstream-name.ts";
import type { ProofVerifier } from "./confirm.ts";
import { dbProofVerifier, homeProofVerifier, MODE_WORDS, setMode, strictHandoffText, strictLocalMode, strictSenderFolder, type ModeName } from "./modes.ts";
import { enqueueNotification } from "./notify.ts";
import { claimLaneForDelegate, createLane, DELEGATE_LANE_PREFIX, LaneRefusal, releaseDelegateLane, type LaneDeps, type LaneRow } from "./lanes.ts";
import { writeLockMirror } from "./lock-mirror.ts";
import { missionModeCheck, noteBudgetPause } from "./lock-watch.ts";
import { readMissionMode, spawnAllowed } from "../mission-mode.ts";
import { untrusted } from "../untrusted.ts";

export type { Tier };
export type Rung = "mailbox" | "wake" | "spawn" | "deferred";
export type DispatchState = "queued" | "delivered" | "spawning" | "spawned" | "spawn_failed" | "spawn_deferred" | "linked";
export const TIERS: ReadonlySet<string> = new Set(["frontier", "standard", "fast"]);

/** A candidate with the caller's harness and folder, active this recently, is taken to be the caller (pr2.md A9). */
export const CALLER_RECENT_MS = 2 * 60_000;
/** Longest task an agent may delegate (the align_delegate schema cap, D36). */
export const DELEGATE_TASK_MAX_CHARS = 6_000;
export const VERIFY_CMD_MAX_CHARS = 500;
/** Longest requested_model: the align_delegate schema uses this same number, so both layers refuse the same input. */
export const REQUESTED_MODEL_MAX_CHARS = 120;
export const BUDGET_USD_MAX = 1_000;
/**
 * Longest work packet. Below MAX_BODY_CHARS (8,000) so the rendered peer message (its header line and untrusted
 * envelope add about 150 characters) still fits the smallest hook context cap, Cursor's 8,000 (hooks/handler.ts).
 */
export const WORK_PACKET_MAX_CHARS = 7_600;
/** A delegated task waits in the mailbox as long as a deferred dispatch may wait for a session: 24 hours. */
export const TASK_TTL_MINUTES = DEFERRED_DISPATCH_TTL_MS / 60_000;
/** dispatchTick re-pushes a waiting task at most this often per message, and at most this many per tick. */
export const REPUSH_INTERVAL_MS = 5 * 60_000;
export const REPUSH_MAX_PER_TICK = 2;
/** Harnesses engine/wake.ts can push to an idle session; a re-push to any other only records "queued_target_idle". */
const PUSHABLE: ReadonlySet<string> = new Set(["claude-code", "codex", "opencode"]);
const LIVE_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

export interface MissionTarget {
  mission_id: string;
  /** A harness id or alias ("claude", "gemini"); null for every harness. */
  harness: string | null;
}

/** Who is calling: its session when known, else its harness and folder (the MCP bridge's x-align-harness and cwd). */
export interface Caller {
  session_id?: string | null;
  harness?: string | null;
  cwd?: string | null;
}

export interface DispatchInput {
  mission_id: string;
  harness: string;
  task: string;
  /** Text for the worker to run itself; align-d never runs it and never stores it on the mission. */
  verify_cmd?: string | null;
  /** 0 to 1,000; stored as budget_micros (D27). PR 4 enforces it. */
  budget_usd?: number | null;
  requested_tier?: Tier | null;
  requested_model?: string | null;
  from_harness?: string | null;
  from_cwd?: string | null;
  from_session_id?: string | null;
}

export interface DispatchReceipt {
  /** "dp_" + 16 hex */
  dispatch_id: string;
  mission_id: string;
  harness: string;
  rung: Rung;
  /** A mailbox delivery state (engine/wake.ts DeliveryState), "spawned" (the spawn rung started a worker), or "spawn_deferred". */
  delivery_state: DeliveryState | "spawned" | "spawn_deferred";
  target_session_id: string | null;
  message_id: string | null;
  /** Plain English, one sentence. */
  note: string;
}

export interface MissionSteerInput {
  target: MissionTarget;
  mode: Mode;
  message: string;
  priority?: "low" | "normal" | "high" | "urgent";
  ttl_minutes?: number;
}

export interface MissionSteerResult {
  messages: MessageRow[];
  /** An agent peer cannot attach guardrails or answer the person's escalations: always empty and null. */
  guardrails: never[];
  escalation_resolved: null;
  receipts: Receipt[];
}

// ---- text ---------------------------------------------------------------------------------------------------------

/** Clip to n code points (never splitting a surrogate pair), marking the cut with "...". */
function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const cps = Array.from(s);
  if (cps.length <= n) return s;
  return cps.slice(0, Math.max(0, n - 3)).join("").trimEnd() + "...";
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const noDashes = (s: string): string => s.replace(/\s*\u2014\s*/g, " - ").replace(/\u2013/g, "-");
/** A model or harness name for a log line: letters, digits and . _ : / @ + - only. */
const nameToken = (s: unknown, max = 80): string => String(s ?? "").replace(/[^A-Za-z0-9._:/@+-]+/g, "").slice(0, max);

/** An account folder's name in a path: everything up to the next separator, quote, space or punctuation. */
const ACCOUNT = String.raw`[^\\/\s"'` + "`" + String.raw`<>|;,:()[\]{}]+`;
/**
 * A Windows account folder's name, which may hold spaces ("C:\Users\Sample Person\repo"): up to four words joined by
 * single spaces when a separator follows the last one, else the first word alone, so prose after a bare
 * "C:\Users\<name>" is never taken for part of the name.
 */
const WIN_ACCOUNT = String.raw`${ACCOUNT}(?: ${ACCOUNT}){1,3}(?=[\\/])|${ACCOUNT}`;
/**
 * Folders under /Users, /home or C:\Users that belong to no one account: macOS's shared folder and guest account,
 * Homebrew on Linux (/home/linuxbrew), and Windows' Public, Default, "Default User" and "All Users" profiles. A path into
 * one of them means the same place for every session on the machine, so it is shown as it was written.
 */
const SHARED_FOLDER = /^(?:shared|guest|linuxbrew|public|default|default user|all|all users)$/i;
/** C:\Users\<name> with one or two separators of either kind (JSON doubles each backslash), any letter case. */
const DRIVE_USERS = new RegExp(String.raw`(?:(?<![A-Za-z0-9])|${AFTER_WIN_OPTION})[A-Za-z]:(?:[\\/]{1,2})Users(?:[\\/]{1,2})(${WIN_ACCOUNT})`, "gi");
/** The same folder as WSL (/mnt/c/Users/<name>) and Git Bash (/c/Users/<name>) print it. */
const MOUNTED_USERS = new RegExp(String.raw`(?:(?<![A-Za-z0-9._~-])|${AFTER_OPTION})/(?:mnt/)?[A-Za-z]/Users/(${WIN_ACCOUNT})`, "gi");
/** /Users/<name> and /home/<name>, also right after ":" or "=" (a PATH list, an option value) or an option letter. */
const POSIX_HOME = new RegExp(String.raw`(?:(?<![A-Za-z0-9._~-])|${AFTER_OPTION})/(?:Users|home)/(${ACCOUNT})`, "g");
/** What another account's name becomes in a path. */
export const OTHER_ACCOUNT = "<name>";
/**
 * Another account's folder with its name hidden and its root kept ("/Users/<name>/x", "C:\Users\<name>\x",
 * "/mnt/c/Users/<name>/x"), so the path can never be read as the receiving session's own home folder (~). A shared
 * folder's path (SHARED_FOLDER) is shown as it was written.
 */
const accountMask = (match: string, account: string): string =>
  (SHARED_FOLDER.test(account) ? match : match.slice(0, match.length - account.length) + OTHER_ACCOUNT);

/**
 * Home folders masked in text one session sends another: the current account's own home as ~ (handoff.ts homeless;
 * sender and receiver run as the same account), and any other /Users/<name>, /home/<name> or C:\Users\<name> as that
 * root with the name replaced by OTHER_ACCOUNT, in every form tools print them (a doubled backslash in JSON, WSL's
 * /mnt/c/Users, Git Bash's /c/Users, after a ":" in a PATH list, right after an option letter such as -I or /I), so no
 * account name reaches another session and no other folder reads as the receiver's ~. peerScrub then adds the forms
 * only the full local path scan knows (text-checks.ts maskUser).
 */
export function maskHomePaths(text: string, home: string = packetHome()): string {
  // The drive and mounted forms first: "C:/Users/<name>" and "/mnt/c/Users/<name>" also hold "/Users/<name>".
  return homeless(text, home).replace(DRIVE_USERS, accountMask).replace(MOUNTED_USERS, accountMask).replace(POSIX_HOME, accountMask);
}

/**
 * The part of peerText that is safe to run twice over any text (D36): escape, control and invisible characters removed
 * (stripUnsafeText, so a token split by a zero-width character is seen whole), secrets redacted (text-checks.ts
 * redactSecrets: the scrub.ts patterns plus every provider key and token kind the secret scan counts as hard), and
 * home folders masked: this account's own as ~ and every other account's name as <name> (maskHomePaths), then the
 * forms only the full local path scan knows (text-checks.ts maskUser: JSON-escaped \/Users\/, percent-encoded
 * %2FUsers%2F, WSL's \\wsl$\<distro>\home\). Email addresses and random-looking ids stay (redactSecrets keeps
 * them: recipients, commit and object ids), as do folders that belong to no one account. The callers' caps
 * (PEER_STEER_MAX_CHARS, MAX_BODY_CHARS) are far below the 16 KB redactSecrets reads.
 */
function peerScrub(text: string, home: string): string {
  const s = redactSecrets(stripUnsafeText(String(text ?? ""), true));
  return maskUser(maskHomePaths(s, home), (name) => SHARED_FOLDER.test(name));
}

/**
 * Agent-written text on its way to another session: secrets redacted, home paths masked (peerScrub), and anything
 * that reads like one of Align's own message headers defused, so it cannot pose as the supervisor or a handoff.
 */
export function peerText(text: string, home: string = packetHome()): string {
  return defuseHeaders(peerScrub(text, home)).trim();
}

/** The platform and home folder folders are compared on: missions.ts FolderSys, shared so both modules fold alike. */
export type { FolderSys };
const hostSys = hostFolderSys;
const pathsOf = folderPaths;

/**
 * A path compared as a folder: resolved, no trailing separator, and lower case on Windows, whose paths ignore letter
 * case (a coding app may report "c:\\Users\\dev\\app" where the MCP client's folder is "C:\\Users\\dev\\app").
 */
function dirKey(p: string | null | undefined, sys: FolderSys = hostSys()): string | null {
  if (typeof p !== "string" || !p.trim()) return null;
  const out = pathsOf(sys).resolve(p.trim());
  return sys.platform === "win32" ? out.toLowerCase() : out;
}

/** True when folder `dir` is `root` or a folder inside it (both resolved by dirKey). */
function within(dir: string | null, root: string, sys: FolderSys): boolean {
  if (!dir) return false;
  if (dir === root) return true;
  const p = pathsOf(sys);
  const rel = p.relative(root, dir);
  return !!rel && rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

function callerIdent(caller: Caller | undefined): { harness: string | null; cwd: string | null } {
  const raw = caller?.harness ?? null;
  const harness = raw == null ? null : normalizeHarness(raw) ?? (nameToken(raw, 40) || null);
  const cwd = typeof caller?.cwd === "string" && caller.cwd.trim() ? caller.cwd.trim() : null;
  return { harness, cwd };
}

// ---- targets ------------------------------------------------------------------------------------------------------

/**
 * A folder too broad to stand for one session's work: a filesystem root, the home folder, or the folder that holds the
 * home folders. Sessions anywhere below it are not taken for the caller by folder alone.
 */
function broadFolder(dir: string, sys: FolderSys): boolean {
  const p = pathsOf(sys);
  if (p.parse(dir).root === dir) return true;
  const home = dirKey(sys.home, sys);
  return !!home && (dir === home || dir === p.dirname(home));
}

/**
 * How a session's folder relates to the caller's folder (the MCP client's x-align-cwd): the same folder, a folder
 * inside it (a session's folder follows `cd`; the MCP client keeps the folder its coding app started in), or neither.
 * "inside" is never answered under a broad folder (broadFolder).
 */
function folderMatch(sessionCwd: string | null | undefined, callerCwd: string, sys: FolderSys = hostSys()): "exact" | "inside" | null {
  const dir = dirKey(sessionCwd, sys);
  if (!dir) return null;
  if (dir === callerCwd) return "exact";
  return !broadFolder(callerCwd, sys) && within(dir, callerCwd, sys) ? "inside" : null;
}

/** An Align mission tool a caller is in the middle of while callerSession runs (`<server>/<tool>` event targets). */
const CALLER_TOOL = /(?:^|\/)align_(?:steer|delegate|watch)$/;
/** The same for one tool by name: the tool a caller must be in the middle of to count as proven (provenCaller). */
const CALLER_TOOLS: Readonly<Record<ProvenTool, RegExp>> = { align_watch: /(?:^|\/)align_watch$/ };
export type ProvenTool = "align_watch";

/**
 * True when one of the session's newest MCP calls is an unfinished call to align_steer, align_delegate or align_watch
 * (or, with `tool`, to that tool) that started at or after `since`: harnesses that run a hook before an MCP call
 * (Claude Code, Antigravity) leave that row while the call runs. Reads at most the 5 newest MCP rows of the session
 * (index ev_session_kind).
 */
function callingAlign(db: Db, session_id: string, since: number, tool: RegExp = CALLER_TOOL): boolean {
  const rows = stmt(db, "SELECT target, status, ts FROM exec_events WHERE session_id = ? AND kind = 'mcp' ORDER BY event_id DESC LIMIT 5")
    .all(session_id) as { target: string | null; status: string; ts: number }[];
  return rows.some((r) => r.status === "started" && r.ts >= since && tool.test(String(r.target ?? "")));
}

/**
 * The caller's session when its own hooks say so, else null: the one live session of the caller's harness, active in
 * the last 2 minutes, whose hook recorded a call to `tool` that has started and not finished. That row is written by
 * the session's own hook before the call runs, so it is the session itself saying "I am calling this tool now".
 *
 * callerSession is a guess a caller can steer: the harness and the folder come from headers the MCP client sends, and
 * any program can start a client that names another session's harness and folder; a session id given at check-in is
 * the client's own claim too. Use this where the caller's identity authorizes something Align then does in its own
 * voice (an automatic fix that Align sends, and may wake a session for). Null for a harness that runs no hook before
 * an MCP call, when no session or more than one is in the middle of the call, and when the client checked in as
 * another session than the one that is.
 */
export function provenCaller(db: Db, caller: Caller | undefined, tool: ProvenTool, now: number): string | null {
  if (!caller || !Number.isFinite(now)) return null;
  const harness = callerIdent(caller).harness;
  if (!harness) return null;
  const since = now - CALLER_RECENT_MS;
  const rows = stmt(db,
    `SELECT session_id FROM sessions WHERE last_active_at >= ? AND harness = ? AND status IN ${LIVE_SQL} ORDER BY last_active_at DESC, session_id LIMIT 50`,
  ).all(since, harness) as { session_id: string }[];
  const calling = rows.filter((r) => callingAlign(db, r.session_id, since, CALLER_TOOLS[tool]));
  if (calling.length !== 1) return null;
  const id = calling[0].session_id;
  return caller.session_id && caller.session_id !== id ? null : id;
}

/**
 * The caller's own session: its session id when Align knows it, else one live session of the caller's harness that was
 * active in the last 2 minutes, chosen in this order: among those that work in the caller's folder or a folder inside
 * it (folderMatch), (1) the newest one in the middle of an align_steer, align_delegate or align_watch call, (2) the
 * newest one in exactly the caller's folder, (3) the only one inside it; then, in any folder, (4) the only one in the
 * middle of such a call (an MCP client that started outside the workspace, as Antigravity's often does,
 * reports a folder no session works in). Only that one session is the caller: another session of the same harness in
 * the same folder is a peer (pr2.md A9). Null when Align cannot tell: several sessions below the caller's folder and
 * none of them in it, and not exactly one calling Align (a newer session in a subfolder is not taken for a caller that
 * works in the parent folder), or nothing below a broad folder such as the home folder and nobody calling Align.
 */
export function callerSession(db: Db, caller: Caller | undefined, now: number, sys: FolderSys = hostSys()): string | null {
  if (!caller) return null;
  if (caller.session_id && stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(caller.session_id)) return caller.session_id;
  const ident = callerIdent(caller);
  if (!ident.harness) return null;
  const cwd = dirKey(ident.cwd, sys);
  const since = now - CALLER_RECENT_MS;
  const rows = stmt(db,
    `SELECT session_id, cwd FROM sessions WHERE last_active_at >= ? AND harness = ? AND status IN ${LIVE_SQL} ORDER BY last_active_at DESC, session_id LIMIT 50`,
  ).all(since, ident.harness) as { session_id: string; cwd: string | null }[];
  if (cwd) {
    const near = rows.map((r) => ({ id: r.session_id, match: folderMatch(r.cwd, cwd, sys) })).filter((r) => r.match);
    const calling = near.find((r) => callingAlign(db, r.id, since));
    if (calling) return calling.id;
    const exact = near.find((r) => r.match === "exact");
    if (exact) return exact.id;
    if (near.length === 1) return near[0].id;
  }
  const anywhere = rows.filter((r) => callingAlign(db, r.session_id, since));
  return anywhere.length === 1 ? anywhere[0].session_id : null;
}

/** Rows without the caller's own session (`self`, from callerSession) and without a session id it gave. */
function withoutCaller<T extends { session_id: string }>(rows: T[], self: string | null, caller?: Caller): T[] {
  const given = caller?.session_id ?? null;
  return rows.filter((r) => r.session_id !== self && r.session_id !== given);
}

/**
 * The live sessions (active, waiting_for_input, paused, idle; active in the last 24 h) of a mission, of one harness
 * when given, newest first. Always explicit session ids: never a fan-out by workstream id, which two repositories with
 * the same folder and branch name share (G9). The caller's own session (callerSession) is dropped.
 */
export function resolveTargets(db: Db, t: MissionTarget, now: number, caller?: Caller): MissionSessionRow[] {
  if (!MISSION_ID.test(String(t.mission_id ?? ""))) return [];
  const rows = missionSessions(db, t.mission_id, t.harness, now);
  return caller ? withoutCaller(rows, callerSession(db, caller, now), caller) : rows;
}

const BUSY = new Set(["active", "waiting_for_input"]);

/** One target for a task: the newest busy session, else the newest idle one, else the newest paused one. */
function pickTarget<T extends { status: string }>(rows: T[]): T | null {
  return rows.find((r) => BUSY.has(r.status)) ?? rows.find((r) => r.status === "idle") ?? rows.find((r) => r.status === "paused") ?? null;
}

function requireMission(db: Db, mission_id: unknown): MissionRow {
  const id = String(mission_id ?? "");
  const m = MISSION_ID.test(id) ? getMission(db, id) : null;
  if (!m) throw new SteerError("unknown_mission", `No mission "${nameToken(id, 40)}" is known to Align.`);
  return m;
}

function requireHarness(name: unknown): string {
  const h = normalizeHarness(typeof name === "string" ? name : null);
  if (!h) throw new SteerError("unknown_harness", `Unknown harness "${nameToken(name, 40)}". Use claude-code, codex, antigravity, cursor, gemini-cli or opencode.`);
  return h;
}

// ---- peer messages (D36) --------------------------------------------------------------------------------------------

/**
 * The modes one agent session may steer another with: text the receiving model reads at its next turn or next tool
 * call. stop_gate (a blocked Stop that forces another turn) and mid_turn_interrupt (a refused tool call) would turn an
 * agent's text into a control the harness enforces, so they stay with the supervisor's own channel.
 */
export const PEER_STEER_MODES: ReadonlySet<string> = new Set<Mode>(["next_turn", "mid_turn_advisory"]);

/** Always one explicit session: a peer message is never left for whichever session of a workstream comes next (G9). */
export type PeerTarget = { session_id: string };

export interface PeerMessageInput {
  /**
   * "steer": agent text capped at PEER_STEER_MAX_CHARS, run through peerText. "task": a work packet from workPacket
   * capped at MAX_BODY_CHARS, scrubbed and masked again but not defused a second time: workPacket already defused the
   * agent-written parts (task and verify_cmd, and the mission title, whose brackets it rounds), and the rest is Align's
   * own handoff text, whose closing directive ("[Align Handoff: ...]") must reach the worker as written.
   */
  kind: "steer" | "task";
  targets: PeerTarget[];
  mode: Mode;
  text: string;
  priority?: "low" | "normal" | "high" | "urgent";
  ttl_minutes?: number;
  /**
   * Past the limit of MAX_ROUNDS messages per session per ROUND_WINDOW_MS: set for the packet delegate hands to the
   * session it picked when the call is made (the sender's own rate limit bounds those). No agent sets it: the mission
   * align_steer has no force field, and steerMission and steerSessions never pass one. A held task the dispatch tick
   * hands over later is not forced: it waits for a session with room (deferredCandidates).
   */
  force?: boolean;
  /** The sending session, or null when Align cannot tell (such senders are rate limited by harness and folder). */
  from_session_id: string | null;
  /**
   * The sender's harness and folder, stored on each message: when its session is unknown, its messages and the
   * deferred dispatches it made count toward its rate limit by these.
   */
  from_harness?: string | null;
  from_cwd?: string | null;
  /** dispatchTick delivering a task Align already accepted: not counted again. */
  rate_exempt?: boolean;
}

/** Dispatches a sender is charged for that no mailbox message stands for: deferred ones, and those a spawn took. */
const UNDELIVERED_SQL = "(state = 'spawn_deferred' OR (rung = 'spawn' AND message_id IS NULL))";

/**
 * Peer messages the sender has sent within PEER_MSG_WINDOW_MS, plus its deferred dispatches still waiting and the
 * dispatches the spawn rung took (rung 'spawn': a worker started for it, so no mailbox message ever counts it). A task
 * dispatchTick hands over later is charged once, when the sender made it: while it waits it counts as a deferred
 * dispatch, and the message stored at delivery counts only when its dispatch was made within the window too. Both
 * halves count by the sending session when Align knows it, so another session of the same harness in the same folder
 * is never charged for this one's tasks; senders Align could not tell are counted by their harness and folder (the
 * x-align-harness and x-align-cwd of their MCP client), in both halves, so one such agent never uses up the limit of
 * another in a different harness or folder. Callers that send neither share one count.
 */
export function peerMessagesSent(db: Db, from_session_id: string | null, ident: { harness: string | null; cwd: string | null }, now: number): number {
  const since = now - PEER_MSG_WINDOW_MS;
  // `origin = 'agent_peer'` in the WHERE clause lets SQLite use the partial index mailbox_peer_rate.
  const notEarlier = "AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.message_id = m.message_id AND d.created_at <= ?)";
  const msgs = (from_session_id
    ? stmt(db, `SELECT COUNT(*) AS n FROM mailbox_messages m WHERE m.origin = 'agent_peer' AND m.from_session_id = ? AND m.created_at > ? ${notEarlier}`).get(from_session_id, since, since)
    : stmt(db,
      `SELECT COUNT(*) AS n FROM mailbox_messages m WHERE m.origin = 'agent_peer' AND m.from_session_id IS NULL AND m.created_at > ?
         AND m.from_harness IS ? AND m.from_cwd IS ? ${notEarlier}`,
    ).get(since, ident.harness, ident.cwd, since)) as { n: number };
  const deferred = (from_session_id
    ? stmt(db, `SELECT COUNT(*) AS n FROM dispatches WHERE ${UNDELIVERED_SQL} AND created_at > ? AND from_session_id = ?`).get(since, from_session_id)
    : stmt(db, `SELECT COUNT(*) AS n FROM dispatches WHERE ${UNDELIVERED_SQL} AND created_at > ? AND from_session_id IS NULL AND from_harness IS ? AND from_cwd IS ?`)
      .get(since, ident.harness, ident.cwd)) as { n: number };
  return Number(msgs.n) + Number(deferred.n);
}

const WINDOW_MIN = Math.round(PEER_MSG_WINDOW_MS / 60_000);

/**
 * Refuse a send that would take the sender past PEER_MSG_PER_WINDOW within PEER_MSG_WINDOW_MS. One send to more
 * sessions than the whole limit can never go through, so it gets its own error (`too_many_targets`) that says how to
 * reach fewer sessions instead of telling the caller to wait.
 */
function assertPeerBudget(db: Db, from_session_id: string | null, ident: { harness: string | null; cwd: string | null }, adding: number, now: number): void {
  if (adding > PEER_MSG_PER_WINDOW) {
    throw new SteerError(
      "too_many_targets",
      `This would send ${adding} messages, one per session, and a session may send at most ${PEER_MSG_PER_WINDOW} in ${WINDOW_MIN} minutes. Name a harness or a session_id to reach fewer sessions.`,
    );
  }
  const used = peerMessagesSent(db, from_session_id, ident, now);
  if (used + adding > PEER_MSG_PER_WINDOW) {
    throw new SteerError(
      "steer_rate_limited",
      `This session already sent ${used} messages or tasks to other agent sessions in the last ${WINDOW_MIN} minutes (limit ${PEER_MSG_PER_WINDOW})`
        + `${adding > 1 ? ` and this would send ${adding} more` : ""}; wait before sending more${adding > 1 ? ", or reach fewer sessions" : ""}.`,
    );
  }
}

/**
 * The only path that stores text one agent session wrote for another (B3 `mailbox_messages.origin`). Scrubs it
 * (peerText), refuses a steer over PEER_STEER_MAX_CHARS or a task over MAX_BODY_CHARS, refuses the message that would
 * take the sender past PEER_MSG_PER_WINDOW within PEER_MSG_WINDOW_MS (`steer_rate_limited`), then stores one steer()
 * per target with origin 'agent_peer', all in one transaction: either every target gets the message or none does.
 */
export function peerMessage(db: Db, input: PeerMessageInput, now: number, home: string = packetHome()): MessageRow[] {
  const raw = String(input.text ?? "").trim();
  if (!raw) throw new SteerError("empty_message", "message is required");
  const cap = input.kind === "steer" ? PEER_STEER_MAX_CHARS : MAX_BODY_CHARS;
  if (raw.length > cap) throw new SteerError("message_too_long", `message exceeds ${cap} characters`);
  if (!MODES.has(input.mode)) throw new SteerError("invalid_mode", `invalid mode "${nameToken(input.mode, 40)}"`);
  if (input.kind === "steer" && !PEER_STEER_MODES.has(input.mode)) {
    throw new SteerError("invalid_mode", `An agent session can send next_turn or mid_turn_advisory messages only; ${nameToken(input.mode, 40)} stays with the supervisor.`);
  }
  if (!input.targets.length) throw new SteerError("no_live_session", "No session to deliver the message to.");
  const body = clip(input.kind === "steer" ? peerText(raw, home) : peerScrub(raw, home).trim(), cap);
  if (!body) throw new SteerError("empty_message", "message is required");
  const ident = { harness: input.from_harness ?? null, cwd: input.from_cwd ?? null };
  return tx(db, () => {
    if (!input.rate_exempt) assertPeerBudget(db, input.from_session_id, ident, input.targets.length, now);
    const out: MessageRow[] = [];
    for (const target of input.targets) {
      try {
        out.push(...steer(db, {
          target, mode: input.mode, message: body, priority: input.priority, ttl_minutes: input.ttl_minutes, force: input.force,
          from_session_id: input.from_session_id ?? undefined, origin: "agent_peer", from_harness: ident.harness, from_cwd: ident.cwd,
        }, now).messages);
      } catch (err) {
        // steer()'s own text offers force, which an agent's message does not have.
        if (err instanceof SteerError && err.code === "round_limit") {
          throw new SteerError("round_limit", `Session "${shownId(target.session_id)}" already received ${MAX_ROUNDS} messages in the last ${Math.round(ROUND_WINDOW_MS / 60_000)} minutes; wait before sending it more. Nothing was sent.`);
        }
        throw err;
      }
    }
    return out;
  });
}

/** Record a delivery state on a pending message (no push) and return its receipt. */
function mark(db: Db, m: MessageRow, state: DeliveryState, note: string): Receipt {
  stmt(db, "UPDATE mailbox_messages SET delivery_state = ?, delivery_note = ? WHERE message_id = ? AND status = 'pending'").run(state, note, m.message_id);
  return { message_id: m.message_id, to_session_id: m.to_session_id, delivery_state: state, delivery_channel: null, note };
}

/** Without active push: say where the message waits, by the target's status. */
function queuedReceipt(db: Db, m: MessageRow): Receipt {
  const st = (stmt(db, "SELECT status FROM sessions WHERE session_id = ?").get(m.to_session_id) as { status: string } | undefined)?.status;
  if (st === "idle") return mark(db, m, "queued_target_idle", "active push is off; delivered at its next hook");
  if (st === "paused") return mark(db, m, "queued_target_idle", "the session is paused; delivered after it resumes");
  return mark(db, m, "queued_for_busy_turn", "the session is busy; delivered at its next hook");
}

/** A message active push leaves alone (`why`, without a final period): an idle target takes it at its next hook. */
function heldReceipt(db: Db, m: MessageRow, why: string): Receipt {
  const st = (stmt(db, "SELECT status FROM sessions WHERE session_id = ?").get(m.to_session_id) as { status: string } | undefined)?.status;
  if (st === "idle") return mark(db, m, "queued_target_idle", `${why}; delivered at its next hook`);
  return queuedReceipt(db, m);
}

// ---- pushes ---------------------------------------------------------------------------------------------------------

/** align-d's offer reservations (hooks/steering-delivery.ts SteeringDelivery). */
export interface WakeReservations {
  beginWake(m: MessageRow, now: number): boolean;
  endWake(messageId: string): void;
}

/**
 * The checks align-d's /wake route makes before a push, which every push of a peer message makes too. `gate` is
 * daemon.ts wakeBlock: a session the person stopped or held from the workspace, paused, or one waiting for input, is
 * never pushed. `delivery` reserves the message, so a hook offer of it, or another push to the same session, cannot
 * run at the same time.
 */
export interface PushChecks {
  gate?: WakeGate | null;
  delivery?: WakeReservations | null;
  /** How long the answer waits for the push before it says "waking" (default WAKE_WAIT_MS; tests pass less). */
  waitMs?: number;
}

/** Per database: messages a push from this process is still delivering (a steer, a delegate wake, or a re-push). */
let inFlight = new WeakMap<Db, Set<string>>();

function flights(db: Db): Set<string> {
  let set = inFlight.get(db);
  if (!set) inFlight.set(db, (set = new Set()));
  return set;
}

/**
 * Push one new peer message (a steer to one session, a delegate's wake rung), answering within the pushWithin wait.
 * The push runs through the gate, and the message stays reserved, and known to repush as pushed for the target's
 * current idle period, until the push itself settles: a relay or `codex queue` that outlives the answer is never
 * started a second time by the dispatch tick. Refused (queued_target_idle) while align-d already delivers to that
 * session.
 */
async function pushOnce(db: Db, m: MessageRow, wake: WakeDeps, checks: PushChecks, now: number): Promise<Receipt> {
  const live = flights(db);
  if (live.has(m.message_id)) return mark(db, m, "queued_target_idle", "a push of this message is already running; delivered at its next hook");
  if (checks.delivery && !checks.delivery.beginWake(m, now)) {
    return mark(db, m, "queued_target_idle", "another delivery to this session is in progress; delivered at its next hook");
  }
  live.add(m.message_id);
  notePushed(db, m, now);
  const push = pushMessage(db, m, wake, now, checks.gate ?? undefined).finally(() => {
    live.delete(m.message_id);
    checks.delivery?.endWake(m.message_id);
  });
  return answerWithin(db, m, push, checks.waitMs);
}

/** A session a peer message may be pushed to: where it works and how recently. */
export interface PushTarget {
  session_id: string;
  /** Its mission, or null while it has none. */
  mission_id: string | null;
  status: string;
  last_active_at: number;
}

function pushTarget(db: Db, id: string): PushTarget | undefined {
  return stmt(db, "SELECT session_id, mission_id, status, last_active_at FROM sessions WHERE session_id = ?").get(id) as PushTarget | undefined;
}

/** A manual retry still carries the original sender. Both sessions may have
 * moved since the message was queued, so check the current rows at delivery. */
export function peerWakeHold(db: Db, message: MessageRow, now: number): string | null {
  if (message.origin !== "agent_peer") return null;
  const target = message.to_session_id && pushTarget(db, message.to_session_id);
  if (!target || !LIVE_STATUSES.includes(target.status)) return "no live target session";
  return pushHold(db, message.from_session_id, target, now, true);
}

/**
 * Why a peer message must not be pushed to `target` (a push starts a turn in that session, which may cost money), or
 * null when it may: only when Align knows the sending session (callerSession) and that session works on the target's
 * own mission, so an agent can never start a turn in another mission's session. With `recentOnly` (steers), the
 * target must also be one a mission steer reaches (reachable: busy, paused, or idle within STEER_FANOUT_IDLE_MS);
 * a delegated task may wake any live idle session of its mission (spec 5.2.1). Every push of a peer message asks this:
 * steers of every target form, a delegate's wake rung and the dispatch tick's re-push. Without a push the message
 * waits for the session's next hook.
 */
export function pushHold(db: Db, sender: string | null, target: PushTarget, now: number, recentOnly: boolean): string | null {
  if (recentOnly && !reachable([target], now).length) return `idle for more than ${Math.round(STEER_FANOUT_IDLE_MS / 60_000)} minutes, so not pushed`;
  if (!sender) return "Align could not tell which session sent it, so not pushed";
  if (!target.mission_id || missionForSession(db, sender) !== target.mission_id) return "not on the sending session's mission, so not pushed";
  return null;
}

// ---- mission steer --------------------------------------------------------------------------------------------------

/** Who a peer steer goes out as, and how each stored message is delivered (with active push: `wake` and its checks). */
interface PeerSteerCtx extends PushChecks {
  wake: WakeDeps | null;
  caller?: Caller;
  /** The home folder shown as ~ in the text (default packetHome()). */
  home?: string;
  /** Checks the person's proofs behind the caller's scope modes (default: the approval key of this ledger's home). */
  verifier?: ProofVerifier;
}

/**
 * The sessions the strict-mode check reads for a caller (refuseStrictSender): the one Align names without guessing
 * (the session id the caller gave, or the sessions in the middle of an align_steer or align_delegate call, as
 * callerSession reads them), else every live session of the caller's harness callerSession would choose among (those
 * in or below the caller's folder; every recent one when none is there or the folder is unknown). `named` is false
 * when Align guessed. A caller that names no harness (a bridge started without --harness, a custom adapter) is read
 * the same way over the live sessions of every harness, so it cannot hand work on past a strict lock by staying
 * anonymous. Empty only for an internal caller (no Caller at all).
 */
function senderCandidates(db: Db, caller: Caller | undefined, now: number, sys: FolderSys = hostSys()): { ids: string[]; named: boolean } {
  if (!caller) return { ids: [], named: false };
  if (caller.session_id && stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(caller.session_id)) return { ids: [caller.session_id], named: true };
  const ident = callerIdent(caller);
  const cwd = dirKey(ident.cwd, sys);
  const since = now - CALLER_RECENT_MS;
  const rows = (ident.harness
    ? stmt(db,
      `SELECT session_id, cwd FROM sessions WHERE last_active_at >= ? AND harness = ? AND status IN ${LIVE_SQL} ORDER BY last_active_at DESC, session_id LIMIT 50`,
    ).all(since, ident.harness)
    : stmt(db,
      `SELECT session_id, cwd FROM sessions WHERE last_active_at >= ? AND status IN ${LIVE_SQL} ORDER BY last_active_at DESC, session_id LIMIT 50`,
    ).all(since)) as { session_id: string; cwd: string | null }[];
  const near = cwd ? rows.filter((r) => folderMatch(r.cwd, cwd, sys)) : [];
  const callingNear = near.filter((r) => callingAlign(db, r.session_id, since));
  if (callingNear.length) return { ids: callingNear.map((r) => r.session_id), named: true };
  if (near.length) return { ids: near.map((r) => r.session_id), named: near.length === 1 };
  const anywhere = rows.filter((r) => callingAlign(db, r.session_id, since));
  if (anywhere.length === 1) return { ids: [anywhere[0].session_id], named: true };
  return { ids: rows.map((r) => r.session_id), named: false };
}

/** The strict_mode text when Align could not tell which session is calling and one that may be is under such a lock. */
export function strictUnnamedSenderText(mode: ModeName): string {
  return `Align could not tell which session is calling, and one that may be is limited to ${MODE_WORDS[mode]} by a lock that does not cover other sessions, so no work was handed on. Ask the person to hand it on, or to end that lock.`;
}

/**
 * A session under a session- or workstream-scoped mode stricter than gated (engine/modes.ts strictLocalMode) cannot
 * hand work to other sessions: those locks do not follow the work there (D35, PLAN PR 3 task 15b). Throws SteerError
 * `strict_mode` for such a sender. When Align cannot name the sender for certain (senderCandidates), every session
 * that may be it is read, and the hand-off is refused when any of them is under such a lock (fail closed). A message to
 * a session that is itself under a strict mode is delivered: modes apply to that session's own tool calls.
 */
function refuseStrictSender(db: Db, caller: Caller | undefined, now: number, verifier: ProofVerifier): void {
  if (caller?.cwd && !caller.session_id && !caller.harness) {
    const row = strictSenderFolder(db, caller.cwd, now, verifier);
    if (row && (row.scope === "session" || row.scope === "workstream")) throw new SteerError("strict_mode", strictUnnamedSenderText(row.mode));
    if (row) throw new SteerError("strict_mode",
      `Align could not identify the sender in a folder limited to ${MODE_WORDS[row.mode]}. Ask the person to confirm and send this handoff.`);
    return;
  }
  const { ids, named } = senderCandidates(db, caller, now);
  for (const id of ids) {
    const row = strictLocalMode(db, id, now, verifier);
    if (row) throw new SteerError("strict_mode", named && ids.length === 1 ? strictHandoffText(row.mode) : strictUnnamedSenderText(row.mode));
  }
}

/**
 * Store one peer steer per target, then deliver. With active push on, a steer that reaches one session is pushed
 * (pushOnce, through align-d's gate) unless pushHold says why not, whatever form named it (a session, a workstream, a
 * mission); a steer to several sessions is never pushed, so one agent's call cannot start a paid turn in every session
 * of a mission. A message not pushed waits for its session's next hook.
 */
async function sendPeerSteer(db: Db, targets: PushTarget[], input: Omit<MissionSteerInput, "target">, raw: string, sender: string | null, ctx: PeerSteerCtx, now: number): Promise<MissionSteerResult> {
  const ident = callerIdent(ctx.caller);
  const messages = peerMessage(db, {
    kind: "steer", targets: targets.map((t) => ({ session_id: t.session_id })), mode: input.mode, text: raw, priority: input.priority, ttl_minutes: input.ttl_minutes,
    from_session_id: sender, from_harness: ident.harness, from_cwd: ident.cwd,
  }, now, ctx.home);
  let receipts: Receipt[];
  if (!ctx.wake) receipts = messages.map((m) => queuedReceipt(db, m));
  else if (messages.length > 1) receipts = messages.map((m) => heldReceipt(db, m, "sent to several sessions, so not pushed"));
  else {
    const hold = pushHold(db, sender, targets[0], now, true);
    receipts = [hold ? heldReceipt(db, messages[0], hold) : await pushOnce(db, messages[0], ctx.wake, ctx, now)];
  }
  return { messages, guardrails: [], escalation_resolved: null, receipts };
}

function peerSteerText(message: unknown): string {
  const raw = String(message ?? "").trim();
  if (raw.length > PEER_STEER_MAX_CHARS) throw new SteerError("message_too_long", `message exceeds ${PEER_STEER_MAX_CHARS} characters`);
  return raw;
}

/** The text that says a mission has no live session to steer (with or without a harness). */
export function noLiveSessionText(harness: string | null): string {
  return harness
    ? `No live ${harnessLabel(harness)} session on this mission. Use align_delegate to start one.`
    : "No live session on this mission. Use align_delegate with a harness to leave a task; it is held until a session of that harness starts.";
}

/**
 * A steer to a mission or a workstream reaches the sessions that can take it soon: busy and paused ones, and idle ones
 * active within this time. An idle session from hours ago is left out: the message would wait for a turn that may never
 * come (a steer lives 60 minutes by default), and a busy repository and branch gathers many such sessions in a day.
 */
export const STEER_FANOUT_IDLE_MS = 30 * 60_000;

/** The sessions a steer to many reaches (STEER_FANOUT_IDLE_MS), in the order given. */
function reachable<T extends { status: string; last_active_at: number }>(rows: T[], now: number): T[] {
  return rows.filter((r) => r.status !== "idle" || Number(r.last_active_at) >= now - STEER_FANOUT_IDLE_MS);
}

function noRecentSessionText(where: string): string {
  return `No session ${where} was active in the last ${Math.round(STEER_FANOUT_IDLE_MS / 60_000)} minutes. `
    + "Name a session_id to leave one a message, or use align_delegate with a harness.";
}

/**
 * Steer a mission: one peer message per session of the mission (of one harness when given) that can take it soon
 * (reachable: busy, paused, or idle within STEER_FANOUT_IDLE_MS), so the round limit stays per session (G8). Each
 * message counts toward the sender's rate limit; more sessions than the whole limit is `too_many_targets`. Delivery as
 * in sendPeerSteer. With no live session, `no_live_session`: a message is never left in a workstream for the next
 * session there, because another repository with the same folder and branch name shares that workstream id (G9).
 * align_delegate holds a task for the mission instead.
 */
export async function steerMission(db: Db, input: MissionSteerInput, ctx: PeerSteerCtx, now: number): Promise<MissionSteerResult> {
  const m = requireMission(db, input.target?.mission_id);
  const harness = input.target.harness == null ? null : requireHarness(input.target.harness);
  const raw = peerSteerText(input.message);
  const sender = callerSession(db, ctx.caller, now);
  refuseStrictSender(db, ctx.caller, now, ctx.verifier ?? dbProofVerifier(db));
  const live = withoutCaller(missionSessions(db, m.mission_id, harness, now), sender, ctx.caller);
  if (!live.length) throw new SteerError("no_live_session", noLiveSessionText(harness));
  const near = reachable(live, now);
  if (!near.length) throw new SteerError("no_live_session", noRecentSessionText(harness ? `of ${harnessLabel(harness)} on this mission` : "on this mission"));
  return sendPeerSteer(db, near.map((s) => ({ ...s, mission_id: m.mission_id })), input, raw, sender, ctx, now);
}

export interface SessionSteerInput extends Omit<MissionSteerInput, "target"> {
  target: { session_id: string } | { workstream_id: string };
}

/** An id shown in an error: control characters removed, at most 80 characters. */
const shownId = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, "").slice(0, 80);

interface WorkstreamRow {
  session_id: string;
  mission_id: string | null;
  repo_root: string | null;
  cwd: string | null;
  status: string;
  last_active_at: number;
}

/**
 * Where a session works, as a workstream target tells sessions apart: in a repository, that repository ("git:" and its
 * git common dir, which every worktree of it shares; the root as given when Align cannot read it); outside git, the
 * folder its workstream is named after ("dir:" and nogitFolder of its folder, canonical). Never the mission: sessions
 * in one folder outside git each take their mission from their own first prompt, and a session can still be waiting
 * for its mission, yet both work in the same place.
 */
function placeOf(r: { repo_root: string | null; cwd: string | null }, now: number, sys: FolderSys = hostSys()): string {
  const p = pathsOf(sys);
  const fold = (d: string): string => (sys.platform === "win32" ? d.toLowerCase() : d);
  if (r.repo_root) {
    let common: string | null = null;
    try {
      // Only the repository at repo_root itself (missions.ts missionKeyFor): a stale root never borrows an enclosing one.
      common = gitDirFor(r.repo_root) ? gitCommonDirFor(r.repo_root, now) : null;
    } catch {
      common = null;
    }
    return `git:${fold(common ?? p.resolve(r.repo_root))}`;
  }
  return r.cwd ? `dir:${canonicalFolder(nogitFolder(r.cwd), sys)}` : "dir:";
}

/** How the places of one workstream are named in an error: repositories, folders, or both. */
function placesText(places: Set<string>): string {
  const keys = [...places];
  if (keys.every((k) => k.startsWith("git:"))) return `${keys.length} repositories with the same folder and branch name`;
  if (keys.every((k) => k.startsWith("dir:"))) return `${keys.length} folders with the same name`;
  return `${keys.length} repositories and folders with the same name`;
}

/**
 * The sessions a workstream target names, as explicit ids. A workstream id is "<folder name>@<branch>" or "<folder
 * name>@nogit", so two repositories, or two folders outside git, with the same name share it (G9). Sessions are told
 * apart by where they work (placeOf), never by mission: when they work in more than one place, only the caller's own
 * place is meant when the caller's session works in one of them, and otherwise the target is refused
 * (`ambiguous_workstream`).
 */
function workstreamTargets(db: Db, ws: string, sender: string | null, caller: Caller | undefined, now: number): WorkstreamRow[] {
  // The caller's own session stays in the rows until the place is known: it tells which place is meant.
  const rows = stmt(db,
    `SELECT session_id, mission_id, repo_root, cwd, status, last_active_at FROM sessions WHERE workstream_id = ? AND last_active_at >= ? AND status IN ${LIVE_SQL}
     ORDER BY last_active_at DESC, session_id LIMIT 50`,
  ).all(ws, now - MISSION_LIVE_WINDOW_MS) as unknown as WorkstreamRow[];
  const places = new Map(rows.map((r) => [r.session_id, placeOf(r, now)]));
  const distinct = new Set(places.values());
  if (distinct.size <= 1) return withoutCaller(rows, sender, caller);
  let own: string | null = sender ? (places.get(sender) ?? null) : null;
  if (sender && own == null) {
    const r = stmt(db, "SELECT repo_root, cwd FROM sessions WHERE session_id = ?").get(sender) as { repo_root: string | null; cwd: string | null } | undefined;
    own = r ? placeOf(r, now) : null;
  }
  if (own && distinct.has(own)) return withoutCaller(rows.filter((r) => places.get(r.session_id) === own), sender, caller);
  throw new SteerError(
    "ambiguous_workstream",
    `Workstream "${shownId(ws)}" has sessions in ${placesText(distinct)}. Name a mission (ms_...) or a session_id instead.`,
  );
}

/**
 * align_steer on the mission profile with a session or workstream target. Agents reach this profile, so the text is
 * a peer message like a mission steer (D36): scrubbed, at most PEER_STEER_MAX_CHARS, rate limited per sender, stored
 * with origin 'agent_peer' and shown under the peer header. A named session must be live and active within
 * MISSION_LIVE_WINDOW_MS (else `no_live_session`). A workstream target is each reachable session of that workstream in
 * one repository (workstreamTargets, reachable), the caller's own left out; with none, `no_live_session`. One target,
 * of either form, is pushed only as pushHold allows (the sending session known and on the target's own mission, and
 * the target busy, paused, or idle within STEER_FANOUT_IDLE_MS); otherwise it takes the message at its next hook, so
 * an agent can never start a headless turn in another mission's session, or in one that finished long ago, by naming
 * its id or its workstream. Guardrails and escalation answers are not part of a peer message: they stay with the
 * supervisor's own tools.
 */
export async function steerSessions(db: Db, input: SessionSteerInput, ctx: PeerSteerCtx, now: number): Promise<MissionSteerResult> {
  const raw = peerSteerText(input.message);
  const sender = callerSession(db, ctx.caller, now);
  refuseStrictSender(db, ctx.caller, now, ctx.verifier ?? dbProofVerifier(db));
  let targets: PushTarget[];
  if ("session_id" in input.target) {
    const id = String(input.target.session_id ?? "");
    const row = pushTarget(db, id);
    if (!row) throw new SteerError("unknown_session", `no session "${shownId(id)}"`);
    if (!LIVE_STATUSES.includes(row.status) || Number(row.last_active_at) < now - MISSION_LIVE_WINDOW_MS) {
      throw new SteerError(
        "no_live_session",
        `Session "${shownId(id)}" was not active in the last ${Math.round(MISSION_LIVE_WINDOW_MS / 3_600_000)} hours, so a message would not be read. Use align_delegate to leave a task on its mission.`,
      );
    }
    targets = [{ ...row }];
  } else {
    const ws = String(input.target.workstream_id ?? "");
    const rows = workstreamTargets(db, ws, sender, ctx.caller, now);
    if (!rows.length) throw new SteerError("no_live_session", `No other live session in workstream "${shownId(ws)}".`);
    const near = reachable(rows, now);
    if (!near.length) throw new SteerError("no_live_session", noRecentSessionText(`in workstream "${shownId(ws)}"`));
    targets = near;
  }
  return sendPeerSteer(db, targets, input, raw, sender, ctx, now);
}

// ---- delegate -------------------------------------------------------------------------------------------------------

interface CleanDispatch {
  mission: MissionRow;
  harness: string;
  task: string;
  verify_cmd: string | null;
  budget_micros: number | null;
  requested_tier: Tier | null;
  requested_model: string | null;
}

function invalid(message: string): SteerError {
  return new SteerError("invalid_arguments", message);
}

/** Validate and clean a dispatch input. Throws SteerError for input an agent must fix; nothing is written. */
function cleanDispatch(db: Db, input: DispatchInput, home: string): CleanDispatch {
  const mission = requireMission(db, input.mission_id);
  const harness = requireHarness(input.harness);
  const rawTask = typeof input.task === "string" ? input.task.trim() : "";
  if (!rawTask) throw new SteerError("empty_message", "task is required");
  if (rawTask.length > DELEGATE_TASK_MAX_CHARS) throw new SteerError("message_too_long", `task exceeds ${DELEGATE_TASK_MAX_CHARS} characters`);
  let verify_cmd: string | null = null;
  if (input.verify_cmd != null) {
    if (typeof input.verify_cmd !== "string" || !input.verify_cmd.trim()) throw invalid("verify_cmd must be a non-empty command");
    if (input.verify_cmd.length > VERIFY_CMD_MAX_CHARS) throw invalid(`verify_cmd exceeds ${VERIFY_CMD_MAX_CHARS} characters`);
    verify_cmd = noDashes(oneLine(peerText(input.verify_cmd, home))) || null;
  }
  let budget_micros: number | null = null;
  if (input.budget_usd != null) {
    const b = input.budget_usd;
    if (typeof b !== "number" || !Number.isFinite(b) || b < 0 || b > BUDGET_USD_MAX) throw invalid(`budget_usd must be a number from 0 to ${BUDGET_USD_MAX}`);
    budget_micros = Math.round(b * 1e6);
  }
  let requested_tier: Tier | null = null;
  if (input.requested_tier != null) {
    if (!TIERS.has(String(input.requested_tier))) throw invalid("requested_tier must be frontier, standard or fast");
    requested_tier = input.requested_tier;
  }
  let requested_model: string | null = null;
  if (input.requested_model != null) {
    if (typeof input.requested_model !== "string" || !input.requested_model.trim()) throw invalid("requested_model must be a model name");
    if (input.requested_model.length > REQUESTED_MODEL_MAX_CHARS) throw invalid(`requested_model exceeds ${REQUESTED_MODEL_MAX_CHARS} characters`);
    requested_model = oneLine(scrubText(input.requested_model)) || null;
  }
  return { mission, harness, task: clip(peerText(rawTask, home), MAX_BODY_CHARS), verify_cmd, budget_micros, requested_tier, requested_model };
}

const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const newDispatchId = (): string => `dp_${crypto.randomBytes(8).toString("hex")}`;

interface DispatchInsert {
  dispatch_id: string;
  c: CleanDispatch;
  from_harness: string | null;
  from_cwd: string | null;
  /** The caller's own session (callerSession), so a deferred dispatch is never handed back to it. */
  from_session_id: string | null;
  rung: Rung;
  state: DispatchState;
  message_id: string | null;
  target_session_id: string | null;
}

function insertDispatch(db: Db, d: DispatchInsert, now: number): void {
  stmt(db,
    `INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, verify_cmd, budget_micros, requested_tier, requested_model,
       from_harness, from_cwd, from_session_id, rung, state, message_id, target_session_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    d.dispatch_id, d.c.mission.mission_id, d.c.harness, sha256(d.c.task), d.c.task, d.c.verify_cmd, d.c.budget_micros, d.c.requested_tier,
    d.c.requested_model, d.from_harness, d.from_cwd, d.from_session_id, d.rung, d.state, d.message_id, d.target_session_id, now, now,
  );
  // A held or queued task is an open item of the mission's handoff (unresolvedFor).
  markPacketsChanged(db, [d.c.mission.mission_id]);
}

/**
 * The open states, word for word as the partial index dispatches_open (db/schema.ts) names them. SQLite uses a partial
 * index only when the statement's WHERE holds the index's own term, so `state = 'queued'` alone scans every past
 * dispatch (finished rows stay 30 days); a statement over open rows adds this term as well.
 */
const OPEN_STATES_SQL = "state IN ('queued','spawning','spawned')";

/** syncDelivered's UPDATE, for every queued dispatch or (one) for one dispatch id; searches dispatches_open (mc-v14-schema test). */
export const syncDeliveredSql = (one: boolean): string =>
  `UPDATE dispatches SET state = 'delivered', updated_at = ? WHERE ${OPEN_STATES_SQL} AND state = 'queued'${one ? " AND dispatch_id = ?" : ""}
       AND EXISTS (SELECT 1 FROM mailbox_messages m WHERE m.message_id = dispatches.message_id AND m.status = 'delivered')
     RETURNING mission_id`;

/**
 * queued -> delivered for dispatches whose mailbox message was handed over. Returns how many moved. Their missions'
 * stored handoffs are marked stale: a delivered task is no longer an open item, and nothing else tells the refresh loop
 * (the session that took the task may send no further hook).
 */
function syncDelivered(db: Db, now: number, dispatch_id?: string): number {
  const args: (string | number)[] = [now];
  if (dispatch_id) args.push(dispatch_id);
  const moved = stmt(db, syncDeliveredSql(!!dispatch_id)).all(...args) as { mission_id: string }[];
  markPacketsChanged(db, moved.map((r) => r.mission_id));
  return moved.length;
}

function oneSentence(note: string | null | undefined): string {
  return clip(oneLine(String(note ?? "")).replace(/[.;]+$/, ""), 160);
}

function wakeNote(r: Receipt, label: string): string {
  const why = oneSentence(r.note);
  switch (r.delivery_state) {
    case "pushed_live":
    case "woke_via_resume":
      return `Delivered to the idle ${label} session${why ? ` (${why})` : ""}.`;
    case "delivered_hook":
      return `The ${label} session took the task at a hook.`;
    case "waking":
      return `Waking the idle ${label} session; align_brief shows how the push ended.`;
    case "queued_for_busy_turn":
      return `The ${label} session became busy; the task is delivered at the start of its next turn.`;
    default:
      return `The idle ${label} session could not be woken now${why ? ` (${why})` : ""}; the task is delivered at its next hook.`;
  }
}

/**
 * Hand a task to a harness on a mission (the ladder at the top of this file). Writes one dispatches row. Throws
 * SteerError only for input the caller must fix (unknown mission or harness, a field out of range), for the peer
 * rate limit (`steer_rate_limited`), and for a caller under a session- or workstream-scoped mode stricter than gated
 * (`strict_mode`, refuseStrictSender); a delivery problem is reported in the receipt, never thrown. `deps.home` is the
 * supervision home: its mission-mode switch decides the spawn rung (spawnOpen), and its approval key verifies the
 * caller's mode rows and the switch's proof unless `deps.verifier` is given. `deps.spawn` starts the worker: left out,
 * the real one (platform/spawn.ts) is loaded when a spawn runs; null never spawns.
 */
export async function delegate(
  db: Db,
  input: DispatchInput,
  deps: { wake: WakeDeps | null; home: string; verifier?: ProofVerifier; spawn?: SpawnDeps | null } & PushChecks,
  now: number,
): Promise<DispatchReceipt> {
  const userHome = packetHome();
  const c = cleanDispatch(db, input, userHome);
  const caller: Caller = { session_id: input.from_session_id ?? null, harness: input.from_harness ?? null, cwd: input.from_cwd ?? null };
  const ident = callerIdent(caller);
  const sender = callerSession(db, caller, now);
  refuseStrictSender(db, caller, now, deps.verifier ?? (deps.home ? homeProofVerifier(deps.home) : dbProofVerifier(db)));
  const target = pickTarget(withoutCaller(missionSessions(db, c.mission.mission_id, c.harness, now), sender, caller));
  const label = harnessLabel(c.harness);
  const dispatch_id = newDispatchId();
  const base = { dispatch_id, mission_id: c.mission.mission_id, harness: c.harness };

  if (!target && spawnOpen(db, c.harness, deps, now)) {
    const spawn = deps.spawn !== undefined ? deps.spawn : await defaultSpawnDeps(deps.wake?.env);
    if (spawn) {
      return spawnRung(db, c, {
        dispatch_id, sender, ident, label, userHome, home: deps.home, spawn,
        verifier: deps.verifier ?? homeProofVerifier(deps.home),
      }, now);
    }
  }
  if (!target) {
    // The person allowed spawning, but this align-d runs without active push, so the spawn rung is closed: say so.
    const noPush = !deps.wake && spawnOptedIn(db, c.harness, deps, now) ? ` ${SPAWN_NEEDS_PUSH_TEXT}` : "";
    tx(db, () => {
      assertPeerBudget(db, sender, ident, 1, now);
      insertDispatch(db, { dispatch_id, c, from_harness: ident.harness, from_cwd: ident.cwd, from_session_id: sender, rung: "deferred", state: "spawn_deferred", message_id: null, target_session_id: null }, now);
      // One low notice per deferred task (dedupe key per dispatch id), in the same transaction as its row.
      enqueueNotification(db, {
        dedupe_key: `dispatch_deferred:${dispatch_id}`, source_type: "attention", severity: "low", mission_id: c.mission.mission_id,
        title: `A task for ${label} is waiting for a session`,
        body: `No ${label} session is live on ${c.mission.title}. The task is delivered when one starts there.${noPush}`,
      }, now);
    });
    return {
      ...base, rung: "deferred", delivery_state: "spawn_deferred", target_session_id: null, message_id: null,
      note: `No live ${label} session on this mission. The task is delivered when one starts.${noPush}`,
    };
  }

  // Built before the transaction: it may build and store the mission's handoff packet.
  const packet = workPacket(db, dispatchText(c), now, userHome);
  // An idle target is woken only for a sender Align knows on this mission (pushHold); any live idle session of the
  // mission qualifies (spec 5.2.1), not only one a steer would reach. Otherwise the task waits for its next hook.
  const hold = target.status === "idle" && deps.wake != null ? pushHold(db, sender, { ...target, mission_id: c.mission.mission_id }, now, false) : null;
  const wakeRung = target.status === "idle" && deps.wake != null && !hold;
  const rung: Rung = wakeRung ? "wake" : "mailbox";
  const msg = tx(db, () => {
    const [m] = peerMessage(db, {
      kind: "task", targets: [{ session_id: target.session_id }], mode: "next_turn", text: packet, force: true, ttl_minutes: TASK_TTL_MINUTES,
      from_session_id: sender, from_harness: ident.harness, from_cwd: ident.cwd,
    }, now, userHome);
    insertDispatch(db, { dispatch_id, c, from_harness: ident.harness, from_cwd: ident.cwd, from_session_id: sender, rung, state: "queued", message_id: m.message_id, target_session_id: target.session_id }, now);
    return m;
  });

  let receipt: Receipt;
  let note: string;
  if (wakeRung) {
    try {
      receipt = await pushOnce(db, msg, deps.wake!, deps, now);
    } catch (err) {
      receipt = mark(db, msg, "queued_target_idle", `push failed: ${oneSentence((err as Error).message)}`);
    }
    note = wakeNote(receipt, label);
  } else if (hold) {
    receipt = heldReceipt(db, msg, hold);
    note = `The ${label} session is idle and was not woken: ${oneSentence(hold)}. The task is delivered at its next hook.`;
  } else {
    receipt = queuedReceipt(db, msg);
    note = target.status === "paused"
      ? `The ${label} session is paused; the task is delivered after it resumes.`
      : target.status === "idle"
        ? `The ${label} session is idle and active push is off; delivered at its next hook.`
        : `The ${label} session is busy; the task is delivered at the start of its next turn.`;
  }
  syncDelivered(db, now, dispatch_id);
  return { ...base, rung, delivery_state: receipt.delivery_state, target_session_id: target.session_id, message_id: msg.message_id, note };
}

/**
 * How engine/failover.ts hands a mission to another harness (PR 5): one call that never throws. `ok` is true when the
 * task was recorded for that harness (delivered, queued for a session, or waiting for one to start); `note` is one
 * plain sentence about what happened; `session_id` is the session that got the task, or null while none has.
 */
export interface FailoverDispatch {
  (db: Db, input: { mission_id: string; harness: string; task: string; from_harness: string; from_session_id?: string | null }, now: number): Promise<{ ok: boolean; note: string; session_id: string | null }>;
}

/** The note of a switch that stopped on an error Align did not expect. Nothing of the error is shown. */
export const FAILOVER_DISPATCH_ERROR_TEXT = "Align could not hand the task over because of an internal error.";

/**
 * delegate as a FailoverDispatch, with the same deps (the wake port, the supervision home, the proof verifier, the
 * spawn port and the push checks). The task goes out as a task from the session that stopped (`from_session_id`), so
 * everything delegate checks holds for a switch too: a session under a strict lock cannot hand its work on, the peer
 * rate limit counts it, and an idle session of the other harness is woken only on the same mission. A refusal
 * (SteerError) comes back as `ok: false` with its sentence.
 */
export function failoverDispatch(deps: { wake: WakeDeps | null; home: string; verifier?: ProofVerifier; spawn?: SpawnDeps | null } & PushChecks): FailoverDispatch {
  return async (db, input, now) => {
    try {
      const r = await delegate(db, {
        mission_id: input.mission_id, harness: input.harness, task: input.task, from_harness: input.from_harness, from_session_id: input.from_session_id ?? null,
      }, deps, now);
      return { ok: true, note: r.note, session_id: r.target_session_id };
    } catch (err) {
      if (err instanceof SteerError) {
        const why = clip(oneLine(err.message), 400);
        return { ok: false, note: /[.!?]$/.test(why) ? why : `${why}.`, session_id: null };
      }
      return { ok: false, note: FAILOVER_DISPATCH_ERROR_TEXT, session_id: null };
    }
  };
}

/** The cleaned dispatch back in DispatchInput form (workPacket cleans again; peerText and oneLine are idempotent). */
function dispatchText(c: CleanDispatch): DispatchInput {
  return {
    mission_id: c.mission.mission_id, harness: c.harness, task: c.task, verify_cmd: c.verify_cmd,
    budget_usd: c.budget_micros == null ? null : c.budget_micros / 1e6,
  };
}

// ---- work packet -----------------------------------------------------------------------------------------------------

function budgetText(usd: number | null | undefined): string | null {
  if (usd == null || typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  if (Number.isInteger(usd)) return `$${usd}`;
  return `$${usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`;
}

/**
 * The mission's stored handoff Markdown, rebuilt first when there is none, it is marked dirty, or a session of the
 * mission was active after it was built (handoff.ts packetOutOfDate: align-d's refresh loop runs only while mission
 * mode is on). Its "[Align handoff]" header becomes "Handoff:": the packet travels as a peer message, whose text may
 * not carry Align's own headers.
 */
function handoffMarkdown(db: Db, mission_id: string, now: number, home: string): string | null {
  const stored = readPacket(db, mission_id);
  const fresh = !stored || packetOutOfDate(db, stored) ? (materializeHandoff(db, mission_id, now, home) ?? stored) : stored;
  const md = fresh?.packet_md ?? null;
  return md && md.startsWith(HANDOFF_HEADER) ? `Handoff:${md.slice(HANDOFF_HEADER.length)}` : md;
}

/**
 * The text a worker receives for a task, plain and with no em dashes: the task, `Mission: <title>`, the mission's
 * handoff Markdown, `Definition of done: run <verify_cmd> yourself and report the exit code.` when a command was
 * given, and `Budget: $<n>` when a budget was given. For a worker the spawn rung starts in a lane (`lane`), two lines
 * come first in that tail: `Lane: <path>, ports <a>-<b>` and `You are in a lane worktree on branch lane/<name>; commit
 * there; do not push.` At most WORK_PACKET_MAX_CHARS: when it would be longer the handoff is replaced by a pointer to
 * align_handoff, then the task is clipped (the tail is always kept). align-d never runs verify_cmd.
 */
export function workPacket(db: Db, input: DispatchInput, now: number, home: string = packetHome(), lane: PacketLane | null = null): string {
  const m = MISSION_ID.test(String(input.mission_id ?? "")) ? getMission(db, input.mission_id) : null;
  const task = noDashes(peerText(String(input.task ?? ""), home));
  // The title is a folder and branch name (missions.ts) or a prompt slug: names an agent can choose, so it is scrubbed
  // like the task and its brackets become round ones (unbracket), and it can never pose as one of Align's headers or
  // quote a message id (mailbox.ts quotedMessageIds) inside the packet.
  const title = m ? noDashes(oneLine(unbracket(peerScrub(m.title, home)))).slice(0, 120) : "";
  const missionLine = `Mission: ${m ? title || "untitled" : "unknown"}`;
  const tail: string[] = [];
  if (lane) {
    const where = noDashes(oneLine(peerScrub(String(lane.worktree_path), home))).slice(0, 400);
    const branch = noDashes(oneLine(String(lane.git_branch))).slice(0, 80);
    tail.push(`Lane: ${where}, ports ${Math.floor(lane.port_start)}-${Math.floor(lane.port_end)}`);
    tail.push(`You are in a lane worktree on branch ${branch}; commit there; do not push.`);
  }
  const verify = typeof input.verify_cmd === "string" ? noDashes(oneLine(peerText(input.verify_cmd, home))).slice(0, VERIFY_CMD_MAX_CHARS) : "";
  if (verify) tail.push(`Definition of done: run ${verify} yourself and report the exit code.`);
  const budget = budgetText(input.budget_usd);
  if (budget) tail.push(`Budget: ${budget}`);
  const assemble = (t: string, handoff: string | null): string => [t, missionLine, handoff, ...tail].filter((x): x is string => !!x).join("\n\n");
  const md = m ? handoffMarkdown(db, m.mission_id, now, home) : null;
  let out = assemble(task, md ? noDashes(md) : null);
  if (out.length <= WORK_PACKET_MAX_CHARS) return out;
  const pointer = m ? `The mission handoff did not fit here; call align_handoff with mission_id ${m.mission_id} to read it.` : null;
  out = assemble(task, pointer);
  if (out.length <= WORK_PACKET_MAX_CHARS) return out;
  const room = WORK_PACKET_MAX_CHARS - (out.length - task.length);
  return assemble(clip(task, Math.max(20, room)), pointer).slice(0, WORK_PACKET_MAX_CHARS);
}

/** The lane a spawned worker runs in, as the work packet names it. */
export type PacketLane = Pick<LaneRow, "worktree_path" | "git_branch" | "port_start" | "port_end">;

// ---- spawn rung (PR 4 task 7, D38) -----------------------------------------------------------------------------------

/**
 * Said when the person allowed spawning (align mission enable --allow-spawn) but align-d runs without active push, the
 * other condition of the spawn rung (spawnOpen): status, enable and a deferred delegate say the same. It names the
 * steps that work for both kinds of align-d: an installed service cannot be installed again over itself (installUnified
 * refuses while its install record exists), so it is removed first (uninstall needs it stopped and keeps the ledger),
 * and one started by hand is started again with --wake. No internal names: the person reads it.
 */
/**
 * The steps that turn active push on, for both kinds of align-d (SPAWN_NEEDS_PUSH_TEXT's second half). mission-cli.ts
 * gives them too when it cannot tell how align-d runs, so the two texts cannot drift apart.
 */
export const SPAWN_PUSH_STEPS_TEXT = "To turn it on for an installed service: stop the Align background service, run align supervise uninstall, then run align supervise install --wake with the other options you installed it with. For a service you started yourself: stop it and run align supervise up --wake.";
export const SPAWN_NEEDS_PUSH_TEXT = `Align starts worker sessions only while its background service runs with --wake (it wakes idle sessions), and it runs without it now, so Align starts none. ${SPAWN_PUSH_STEPS_TEXT}`;

/** Harnesses the spawn rung starts headless: Claude Code (`claude -p`) and Codex (`codex exec`). */
export type SpawnHarness = "claude-code" | "codex";
export const SPAWN_HARNESSES: ReadonlySet<string> = new Set<SpawnHarness>(["claude-code", "codex"]);
/**
 * How long the draft_only lock on a spawned worker's lane lasts: 24 hours, the cap for an auto_policy row. While the
 * worker runs, align-d's reap renews it (renewWorkerLock) once less than SPAWN_LOCK_RENEW_MS of it is left.
 */
export const SPAWN_LOCK_MS = 24 * 60 * 60_000;
/** A running worker's lock is renewed once less than this is left: half a lock, so align-d may be down half a day. */
export const SPAWN_LOCK_RENEW_MS = 12 * 60 * 60_000;
/**
 * A dispatch still 'spawning' with no pid this long after spawnRung reserved it was left behind by a process that
 * stopped while starting the worker (align-d shut down during `git worktree add` or the launch): no start takes this
 * long (each git call stops at 30 s, the launch at 3 s), so the reap records it as ended (spawnExited).
 */
export const SPAWN_ORPHAN_MS = 15 * 60_000;
/**
 * A worker counts against SPAWN_MAX_LIVE_PER_MISSION until its process exits (seen by the process that started it, or
 * by align-d's once-a-minute reap when an earlier align-d started it), and at most this long: a pid the reap still
 * finds alive (reused by another program) stops counting after 24 hours.
 */
export const SPAWN_LIVE_MAX_MS = 24 * 60 * 60_000;
const SPAWN_DAY_MS = 24 * 60 * 60_000;
/** Most of a worker's output read back when it exits (it is read only to find refused edits). */
const SPAWN_OUTPUT_READ_MAX = 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Claude Code tools that edit files: a permission denial of one means the worker could not edit files. */
const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** The plain report for a worker whose own harness settings refused its file edits (Known limit 9). */
export const WORKER_NO_EDIT_TEXT = "worker could not edit files";

export interface SpawnLaunchOptions {
  /** The lane worktree the worker runs in. */
  cwd: string;
  /** The work packet, written to the child's stdin, which is then closed. Task text never goes in argv. */
  input: string;
  env: NodeJS.ProcessEnv;
  /** File for the child's stdout and stderr (created 0600), or null to discard them. */
  output: string | null;
  /** Called once when the child exits, if this process is still running then. */
  onExit?: (code: number | null) => void;
}

/**
 * The spawn seam (D5, B1). platform/spawn.ts realSpawnDeps is the real one; tests inject fakes. `resolve` finds the
 * harness CLI (on win32 only a .exe; a .cmd or .bat is refused with WIN32_SCRIPT_REFUSAL); `launch` starts it
 * detached, argv only, no shell, and resolves once it started or failed; `lanes` runs git and probes ports for a new
 * dl- lane.
 */
export interface SpawnDeps {
  platform: NodeJS.Platform;
  /** The worker's environment before spawnEnv removes CLAUDECODE and CLAUDE_CODE_ENTRYPOINT. */
  env: NodeJS.ProcessEnv;
  resolve(bin: "claude" | "codex"): { file: string } | { refused: string };
  launch(file: string, args: string[], o: SpawnLaunchOptions): Promise<{ ok: boolean; pid: number | null; note: string }>;
  lanes: LaneDeps;
  /** The Claude Code session id to start with (default crypto.randomUUID). */
  newSessionId?: () => string;
}

/**
 * Argv for a spawn (pure). Only fixed flags, a UUID and the lane folder; never task text (it goes on stdin) and no
 * permission flag: the person's own harness settings decide what the worker may do (Known limit 9).
 *   claude-code: claude -p --session-id <uuid> --output-format json
 *   codex:       codex exec --json -C <lane path> -
 */
export function spawnArgs(harness: SpawnHarness, o: { session_id: string | null; cwd: string }): { bin: "claude" | "codex"; args: string[] } {
  if (harness === "claude-code") {
    if (typeof o.session_id !== "string" || !UUID_RE.test(o.session_id)) throw new Error("A Claude Code worker needs a session id (a UUID).");
    return { bin: "claude", args: ["-p", "--session-id", o.session_id, "--output-format", "json"] };
  }
  if (harness === "codex") {
    if (typeof o.cwd !== "string" || !path.isAbsolute(o.cwd) || o.cwd.startsWith("-")) throw new Error("A Codex worker needs an absolute lane folder.");
    return { bin: "codex", args: ["exec", "--json", "-C", o.cwd, "-"] };
  }
  throw new Error(`Align does not start ${String(harness)} sessions.`);
}

/**
 * The worker's environment: `env` without CLAUDECODE and CLAUDE_CODE_ENTRYPOINT (any letter case; a worker must not
 * look like a child of the calling Claude Code session), plus ALIGN_DISPATCH_ID.
 */
export function spawnEnv(env: NodeJS.ProcessEnv, dispatch_id: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    const up = k.toUpperCase();
    if (up === "CLAUDECODE" || up === "CLAUDE_CODE_ENTRYPOINT" || up === "ALIGN_DISPATCH_ID" || v === undefined) continue;
    out[k] = v;
  }
  out.ALIGN_DISPATCH_ID = dispatch_id;
  return out;
}

/**
 * What a spawned worker reads on stdin: the work packet as agent peer text (D36), under the same header and
 * untrusted() envelope engine/mailbox.ts formatMessages gives a task delivered through the mailbox.
 */
export function spawnInput(packet: string, dispatch_id: string, from_harness: string | null): string {
  const who = from_harness ? `agent session ${harnessLabel(from_harness)}` : "agent session";
  return `[${PEER_HEADER}, normal priority, id ${dispatch_id}]\n${untrusted(who, packet)}`;
}

/**
 * Whether the spawn rung may run for this delegate: active push on, a supervision home, a Claude Code or Codex task,
 * and the person's opt-in. The opt-in is mission-mode.json with allow_spawn (spawnAllowed) whose proof verifies here
 * (missionModeCheck against `deps.verifier`, else the home's approval key): outside align-d no check is registered
 * with the switch, so a forged file alone never starts anything.
 */
function spawnOpen(db: Db, harness: string, deps: { wake: WakeDeps | null; home: string; verifier?: ProofVerifier; spawn?: SpawnDeps | null }, now: number): boolean {
  return !!deps.wake && spawnOptedIn(db, harness, deps, now);
}

/** spawnOpen without the active push condition: the person allowed spawning for this harness's task (mission-mode.json). */
function spawnOptedIn(db: Db, harness: string, deps: { home: string; verifier?: ProofVerifier; spawn?: SpawnDeps | null }, now: number): boolean {
  if (!deps.home || deps.spawn === null || !SPAWN_HARNESSES.has(harness)) return false;
  try {
    if (!spawnAllowed(deps.home, now)) return false;
    const mode = readMissionMode(deps.home);
    if (!mode || !mode.enabled || !mode.allow_spawn) return false;
    return missionModeCheck(db, deps.home, deps.verifier ?? homeProofVerifier(deps.home), () => {})(mode, now);
  } catch {
    return false;
  }
}

/** The real spawn seam, loaded only when a spawn runs, so this module never imports child_process itself. */
async function defaultSpawnDeps(env: NodeJS.ProcessEnv | undefined): Promise<SpawnDeps | null> {
  try {
    return (await import("../platform/spawn.ts")).realSpawnDeps(env ?? process.env);
  } catch {
    return null;
  }
}

/**
 * Why a new spawn would pass a cap, or null: SPAWN_MAX_PER_DAY workers started or tried in the last 24 hours (every mission),
 * or SPAWN_MAX_LIVE_PER_MISSION of this mission's workers still starting or running (SPAWN_LIVE_MAX_MS).
 */
export function spawnCapReason(db: Db, mission_id: string, now: number): string | null {
  // A start that failed after its lane was taken (spawn_cwd set, the dispatch then deferred) counts as well.
  const day = stmt(db, "SELECT COUNT(*) AS n FROM dispatches WHERE (rung = 'spawn' OR spawn_cwd IS NOT NULL) AND created_at > ?").get(now - SPAWN_DAY_MS) as { n: number };
  if (Number(day.n) >= SPAWN_MAX_PER_DAY) return `Align already started ${SPAWN_MAX_PER_DAY} sessions in the last 24 hours, its daily limit`;
  const live = stmt(db,
    `SELECT COUNT(*) AS n FROM dispatches WHERE mission_id = ? AND created_at > ? AND rung = 'spawn'
       AND (state = 'spawning' OR (state IN ('spawned','linked') AND spawn_pid IS NOT NULL))`,
  ).get(mission_id, now - SPAWN_LIVE_MAX_MS) as { n: number };
  if (Number(live.n) >= SPAWN_MAX_LIVE_PER_MISSION) {
    return `${SPAWN_MAX_LIVE_PER_MISSION} sessions Align started for this mission are still running, the most it runs at once`;
  }
  return null;
}

interface SpawnContext {
  dispatch_id: string;
  sender: string | null;
  ident: { harness: string | null; cwd: string | null };
  label: string;
  /** The user home, for ~ paths in the packet. */
  userHome: string;
  /** The supervision home: the lock mirror and worker output files. */
  home: string;
  verifier: ProofVerifier;
  spawn: SpawnDeps;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The spawn rung. Reserves the dispatch (rung 'spawn', state 'spawning') with the peer budget and the caps checked in
 * one transaction (a cap hit is deferred with its reason, like PR 2's deferred rung); finds the harness CLI; takes a
 * free dl- lane of the mission that Align made for an earlier delegate (claimLaneForDelegate; never a lane the person
 * made) or creates `dl-<first 8 hex of the dispatch id>` with no leases;
 * sets a workstream draft_only lock on the lane (auto_policy, SPAWN_LOCK_MS) and rewrites the lock mirror; then
 * starts the worker in the lane with the work packet on stdin. Success: state 'spawned' with spawn_pid, lane_id,
 * spawn_cwd and, for Claude Code, target_session_id (the --session-id). Any failure: state 'spawn_deferred' with the
 * reason in the receipt and in a low notification; dispatchTick then delivers the task to a session that starts.
 */
async function spawnRung(db: Db, c: CleanDispatch, x: SpawnContext, now: number): Promise<DispatchReceipt> {
  const { dispatch_id, label } = x;
  const harness = c.harness as SpawnHarness;
  const mission_id = c.mission.mission_id;
  const base = { dispatch_id, mission_id, harness: c.harness, message_id: null };
  const cap = tx(db, () => {
    assertPeerBudget(db, x.sender, x.ident, 1, now);
    const why = spawnCapReason(db, mission_id, now);
    insertDispatch(db, {
      dispatch_id, c, from_harness: x.ident.harness, from_cwd: x.ident.cwd, from_session_id: x.sender,
      rung: why ? "deferred" : "spawn", state: why ? "spawn_deferred" : "spawning", message_id: null, target_session_id: null,
    }, now);
    if (why) deferredNotice(db, c, dispatch_id, label, `${why}.`, now);
    return why;
  });
  if (cap) {
    return { ...base, rung: "deferred", delivery_state: "spawn_deferred", target_session_id: null, note: `${cap}. The task is delivered when a ${label} session starts on this mission.` };
  }
  let lane: LaneRow | null = null;
  const fail = (reason: string, exact = false): DispatchReceipt => {
    const said = exact ? reason : `Align could not start a ${label} session (${oneSentence(reason)}).`;
    tx(db, () => {
      // spawn_cwd stays set once a lane was taken: the attempt counts toward SPAWN_MAX_PER_DAY (spawnCapReason).
      stmt(db, "UPDATE dispatches SET rung = 'deferred', state = 'spawn_deferred', target_session_id = NULL, lane_id = ?, spawn_cwd = ?, updated_at = ? WHERE dispatch_id = ?")
        .run(lane?.lane_id ?? null, lane?.worktree_path ?? null, now, dispatch_id);
      // No worker runs (launchDetached stops a child that starts after its time limit), so the lane is free again for
      // the next delegate rather than reserved for good. Its draft_only row stays until its end time: an auto_policy
      // lock is never lifted without the person (D33).
      if (lane) releaseDelegateLane(db, lane.lane_id, c.harness, now);
      deferredNotice(db, c, dispatch_id, label, said, now);
    });
    return { ...base, rung: "deferred", delivery_state: "spawn_deferred", target_session_id: null, note: exact ? said : `${said} The task is delivered when one starts on this mission.` };
  };
  let found: { file: string } | { refused: string };
  try {
    found = x.spawn.resolve(harness === "claude-code" ? "claude" : "codex");
  } catch (err) {
    return fail(errText(err));
  }
  if ("refused" in found) return fail(found.refused, true);
  if (!("file" in found) || typeof found.file !== "string" || !found.file) return fail(`the ${label} program was not found`);
  // Never the repository root, and never a lane the person made (D38): a free dl- lane Align made for an earlier
  // delegate, else a new one, reserved by its own id (an older lane that became free meanwhile is not taken instead).
  lane = claimLaneForDelegate(db, mission_id, c.harness, now);
  if (!lane) {
    if (!c.mission.repo_root) return fail("the mission has no repository folder to make a lane in");
    try {
      const made = await createLane(db, x.spawn.lanes, { name: `${DELEGATE_LANE_PREFIX}${dispatch_id.slice(3, 11)}`, cwd: c.mission.repo_root, mission_id });
      lane = claimLaneForDelegate(db, mission_id, c.harness, now, made.lane_id);
      if (!lane) return fail("the lane Align made was taken before the worker could start");
    } catch (err) {
      return fail(err instanceof LaneRefusal ? err.message : `the lane could not be made: ${errText(err)}`);
    }
  }
  const laneName = lane.git_branch.startsWith("lane/") ? lane.git_branch.slice(5) : lane.lane_id.replace(/^ln_/, "");
  const session_id = harness === "claude-code" ? (x.spawn.newSessionId ?? crypto.randomUUID)() : null;
  let argv: { bin: string; args: string[] };
  try {
    argv = spawnArgs(harness, { session_id, cwd: lane.worktree_path });
  } catch (err) {
    return fail(errText(err));
  }
  try {
    setWorkerLock(db, { lane, laneName, label, session_id, expires_at: now + SPAWN_LOCK_MS }, now, x.spawn.platform);
    writeLockMirror(db, x.home, x.verifier, now);
  } catch (err) {
    return fail(`the lane's draft-only lock could not be set: ${errText(err)}`);
  }
  const packet = workPacket(db, dispatchText(c), now, x.userHome, lane);
  const output = path.join(x.home, "spawn", `${dispatch_id}.out`);
  sweepSpawnOutput(path.dirname(output), now);
  // The lane, folder and Claude Code session id are on the row before the worker starts, so a session that starts at
  // once is linked by the next tick.
  stmt(db, "UPDATE dispatches SET lane_id = ?, spawn_cwd = ?, target_session_id = ?, updated_at = ? WHERE dispatch_id = ?")
    .run(lane.lane_id, lane.worktree_path, session_id, now, dispatch_id);
  let started: { ok: boolean; pid: number | null; note: string };
  try {
    started = await x.spawn.launch(found.file, argv.args, {
      cwd: lane.worktree_path, input: spawnInput(packet, dispatch_id, x.ident.harness), env: spawnEnv(x.spawn.env, dispatch_id), output,
      onExit: (code) => spawnExited(db, dispatch_id, code, output, x.spawn.lanes.now()),
    });
  } catch (err) {
    started = { ok: false, pid: null, note: errText(err) };
  }
  if (!started.ok) return fail(started.note || "the program did not start");
  stmt(db, "UPDATE dispatches SET state = CASE WHEN state = 'spawning' THEN 'spawned' ELSE state END, spawn_pid = ?, updated_at = ? WHERE dispatch_id = ?")
    .run(Number.isSafeInteger(started.pid) ? started.pid : null, now, dispatch_id);
  markPacketsChanged(db, [mission_id]);
  const where = `lane ${laneName}`;
  const note = session_id
    ? `Started a ${label} session in ${where} as session ${session_id}; it may edit files only as far as its own settings allow.`
    : `Started a ${label} session in ${where}; Align links it to this task when it starts there, and it may edit files only as far as its own settings allow.`;
  return { ...base, rung: "spawn", delivery_state: "spawned", target_session_id: session_id, note };
}

/**
 * The D38 lock on a spawned worker: draft_only with protect_main, set_by auto_policy, until `expires_at`. It is set on
 * the lane's workstream (sessions in the lane stay in it whatever branch they switch to, ingest.ts sessionWorkstream)
 * and, once the worker's session id is known (Claude Code's --session-id before launch, a Codex session when
 * linkSpawned links it), on that session too, so the lock follows the worker into any folder or branch.
 */
function setWorkerLock(
  db: Db, w: { lane: Pick<LaneRow, "worktree_path" | "git_branch"> | null; laneName: string; label: string; session_id: string | null; expires_at: number },
  now: number, platform: NodeJS.Platform,
): void {
  const base = {
    mode: "draft_only" as const, allow_docs: false, protect_main: true, expires_at: w.expires_at,
    reason: `Align started a ${w.label} worker in lane ${w.laneName}`, set_by: "auto_policy" as const,
  };
  if (w.lane) setMode(db, { ...base, scope: "workstream", target_id: ledgerWorkstreamId(db, w.lane.worktree_path, w.lane.git_branch) }, now, platform);
  if (w.session_id) setMode(db, { ...base, scope: "session", target_id: w.session_id }, now, platform);
}

/** One low notice for a task left waiting (the PR 2 notice), with the reason when the spawn rung could not start one. */
function deferredNotice(db: Db, c: CleanDispatch, dispatch_id: string, label: string, reason: string | null, now: number): void {
  enqueueNotification(db, {
    dedupe_key: `dispatch_deferred:${dispatch_id}`, source_type: "attention", severity: "low", mission_id: c.mission.mission_id,
    title: `A task for ${label} is waiting for a session`,
    body: `${reason ? `${reason} ` : ""}No ${label} session is live on ${c.mission.title}. The task is delivered when one starts there.`,
  }, now);
}

/**
 * The process that started a worker saw it exit: link it first (its session may have started just before), then
 * clear spawn_pid (it no longer counts as running), mark a worker that never linked 'spawn_failed', and read its
 * output once for refused edits (Claude Code's `permission_denials` naming an edit tool), which queue a medium notice
 * "<mission>: worker could not edit files". The output file is removed. Never throws.
 */
export function spawnExited(
  db: Db, dispatch_id: string, code: number | null, output: string | null, now: number, log: (line: string) => void = stderrLog,
  why: "exited" | "never_started" = "exited",
): void {
  let text = "";
  try {
    if (output) text = readHead(output, SPAWN_OUTPUT_READ_MAX);
  } catch {
    /* no output */
  }
  try {
    if (!db.isOpen) return;
    linkSpawned(db, now, log, dispatch_id);
    tx(db, () => {
      const row = stmt(db,
        `UPDATE dispatches SET spawn_pid = NULL, state = CASE WHEN state IN ('spawning','spawned') THEN 'spawn_failed' ELSE state END, updated_at = MAX(updated_at, ?)
           WHERE dispatch_id = ? RETURNING mission_id, harness, state, lane_id`,
      ).get(now, dispatch_id) as { mission_id: string; harness: string; state: string; lane_id: string | null } | undefined;
      if (!row) return;
      markPacketsChanged(db, [row.mission_id]);
      if (row.state === "spawn_failed") {
        const never = why === "never_started";
        log(never
          ? `align-d: ${new Date(now).toISOString()} dispatch ${dispatch_id}: the worker never started (Align stopped while starting it)`
          : `align-d: ${new Date(now).toISOString()} dispatch ${dispatch_id}: the worker ended (code ${code ?? "none"}) before Align saw its session`);
        // The lane is free for the next delegate (no session ever owned it), and the person hears the task may not be done.
        if (row.lane_id) releaseDelegateLane(db, row.lane_id, row.harness, now);
        const m = getMission(db, row.mission_id);
        const name = row.lane_id ? `lane ${row.lane_id.replace(/^ln_/, "")}` : "its lane";
        enqueueNotification(db, {
          dedupe_key: `dispatch_spawn_failed:${dispatch_id}`, source_type: "attention", severity: "medium", mission_id: row.mission_id,
          title: `${m?.title ?? "A mission"}: a worker Align started ended early`,
          body: (never
            ? `Align stopped while it was starting a ${harnessLabel(row.harness)} session in ${name}, so the task is probably not done. `
            : `The ${harnessLabel(row.harness)} session Align started in ${name} ended (code ${code ?? "none"}) before Align saw it start, so the task is probably not done. `)
            + "Check the lane, then start a session there yourself or delegate the task again.",
        }, now);
      }
      if (row.harness === "claude-code" && editDenied(text)) {
        const m = getMission(db, row.mission_id);
        const name = row.lane_id ? row.lane_id.replace(/^ln_/, "") : "its lane";
        enqueueNotification(db, {
          dedupe_key: `dispatch_no_edit:${dispatch_id}`, source_type: "attention", severity: "medium", mission_id: row.mission_id,
          title: `${m?.title ?? "A mission"}: ${WORKER_NO_EDIT_TEXT}`,
          body: `The ${harnessLabel(row.harness)} session Align started in lane ${name} was refused file edits by its own settings, so the task is probably not done. `
            + "Start a session there yourself, or allow edits in that harness's settings.",
        }, now);
      }
    });
  } catch (err) {
    log(`align-d: dispatch ${dispatch_id}: recording the worker's exit failed: ${oneSentence(errText(err))}`);
  } finally {
    if (output) {
      try {
        fs.rmSync(output, { force: true });
      } catch {
        /* left for the next spawn's sweep */
      }
    }
  }
}

/** Whether a worker Align started is still running (reapSpawned's test seam): its pid and when its dispatch was made. */
export type WorkerAlive = (pid: number, created_at: number) => boolean;

/** How far the clock may be off between a dispatch's created_at and the boot time read from the system uptime. */
const BOOT_MARGIN_MS = 5 * 60_000;

/**
 * Whether the worker Align started with this pid is still running. A dispatch made before this computer last started
 * cannot have a running worker (its pid now belongs to whatever got it after the boot). Otherwise signal 0: success
 * means a process with the pid exists. EPERM means it exists but belongs to another user: Align starts workers as
 * this same user, so that process is not the worker (the pid was reused), and it counts as gone.
 */
function pidAlive(pid: number, created_at?: number): boolean {
  if (typeof created_at === "number" && Number.isFinite(created_at)) {
    let bootAt = Number.NaN;
    try {
      bootAt = Date.now() - os.uptime() * 1000;
    } catch {
      bootAt = Number.NaN;
    }
    if (Number.isFinite(bootAt) && created_at < bootAt - BOOT_MARGIN_MS) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The newest draft_only lock with protected branches that Align set (auto_policy) at one target, live, ended or past
 * its end time (scope_modes_lookup through `active IN (0, 1)`).
 */
const WORKER_LOCK_NEWEST_SQL = `SELECT active, ended_at, expires_at, created_at FROM scope_modes WHERE active IN (0, 1) AND scope = ? AND target_id = ?
  AND mode = 'draft_only' AND protect_main = 1 AND set_by = 'auto_policy' ORDER BY created_at DESC, rowid DESC LIMIT 1`;

/**
 * Whether the worker did anything at or after `since`: its session was active (sessions.last_active_at), or it wrote
 * to its output file (<home>/spawn/<dispatch id>.out). A pid the reap finds alive proves only that some process holds
 * it; a worker that has done nothing for a whole lock's span has most likely ended and the pid gone to another program.
 */
function workerActiveSince(db: Db, d: { dispatch_id: string; target_session_id: string | null }, home: string | null, since: number): boolean {
  if (typeof d.target_session_id === "string" && d.target_session_id) {
    const s = stmt(db, "SELECT last_active_at FROM sessions WHERE session_id = ?").get(d.target_session_id) as { last_active_at: number } | undefined;
    if (s && Number(s.last_active_at) >= since) return true;
  }
  if (!home) return false;
  try {
    const st = fs.statSync(path.join(home, "spawn", `${d.dispatch_id}.out`), { throwIfNoEntry: false });
    return !!st && st.mtimeMs >= since;
  } catch {
    return false;
  }
}

/**
 * D38 for a worker that runs longer than its lock: while reapSpawned finds it running, its lane's workstream row and
 * its session row (once the session id is known) are set again for SPAWN_LOCK_MS from now when less than
 * SPAWN_LOCK_RENEW_MS of the newest such lock is left, or it has already ended at its own end time (the computer slept,
 * or no align-d ran, through the whole renewal window: the worker must not go on unlocked). One the person ended (a
 * relax sets active = 0 and ended_at) stays ended, and an older row that only ran out is never brought back past it.
 * Each renewal must be earned: the worker did something since the newest lock was set (workerActiveSince), so a pid
 * that another program got after the worker ended renews the lock at most once more. A new row, never a longer end on
 * the old one: setMode only adds rows (D33). True when a row was added, so the caller rewrites the lock mirror.
 */
function renewWorkerLock(
  db: Db, d: { dispatch_id: string; harness: string; lane_id: string | null; target_session_id: string | null }, home: string | null, now: number,
): boolean {
  const lane = d.lane_id
    ? (stmt(db, "SELECT worktree_path, git_branch, lane_id FROM lanes WHERE lane_id = ?").get(d.lane_id) as Pick<LaneRow, "worktree_path" | "git_branch" | "lane_id"> | undefined)
    : undefined;
  const due = (scope: "workstream" | "session", target: string): boolean => {
    const row = stmt(db, WORKER_LOCK_NEWEST_SQL).get(scope, target) as { active: number; ended_at: number | null; expires_at: number | null; created_at: number } | undefined;
    if (!row || Number(row.active) !== 1 || row.ended_at !== null) return false;
    const end = row.expires_at === null ? Number.MAX_SAFE_INTEGER : Number(row.expires_at);
    return end - now < SPAWN_LOCK_RENEW_MS && workerActiveSince(db, d, home, Number(row.created_at));
  };
  const wsDue = !!lane && due("workstream", knownWorkstreamId(db, lane.worktree_path, lane.git_branch));
  const session = typeof d.target_session_id === "string" && d.target_session_id ? d.target_session_id : null;
  const sesDue = session !== null && due("session", session);
  if (!wsDue && !sesDue) return false;
  const laneName = lane ? (lane.git_branch.startsWith("lane/") ? lane.git_branch.slice(5) : lane.lane_id.replace(/^ln_/, "")) : (d.lane_id ?? "its lane").replace(/^ln_/, "");
  setWorkerLock(db, { lane: wsDue && lane ? lane : null, laneName, label: harnessLabel(d.harness), session_id: sesDue ? session : null, expires_at: now + SPAWN_LOCK_MS }, now, process.platform);
  return true;
}

/**
 * At align-d's start and once a minute after (reapDue): workers the ledger still counts as running (spawn_pid set,
 * within SPAWN_LIVE_MAX_MS, or BUDGET_SPAWN_MAX_MS for the budget check, whichever is longer) whose
 * process is gone ended while no align-d watched them (a crash, a reboot, or on linux a service restart without
 * systemd-run, platform/spawn.ts). Each is recorded the way spawnExited records an exit it saw: the pid cleared, so it
 * no longer holds a SPAWN_MAX_LIVE_PER_MISSION place, and a worker that never linked becomes spawn_failed with its
 * medium notice and its lane freed. A worker made before the last boot, or whose pid now belongs to another user, is
 * gone (pidAlive). A worker still running keeps its D38 lock (renewWorkerLock, then the lock mirror is rewritten). A
 * dispatch left 'spawning' with no pid for SPAWN_ORPHAN_MS (its process stopped while starting the worker) is
 * recorded the same way, so it stops holding a live place. Returns how many were recorded. `alive` is a test seam.
 * `verifier` lists Mission Passes in the rewritten mirror: align-d passes its own (ctx.verifier), so a pass granted
 * from the Slack remote, which only that verifier accepts, stays listed. It has no default, so a caller that leaves it
 * out fails the type check rather than listing passes with a weaker verifier (R2-48; pass `undefined` for `log` or
 * `alive` to keep theirs). Never throws.
 */
export function reapSpawned(
  db: Db, home: string | null, now: number, log: ((line: string) => void) | undefined, alive: WorkerAlive | undefined, verifier: ProofVerifier,
): number {
  log ??= stderrLog;
  alive ??= pidAlive;
  type Row = { dispatch_id: string; spawn_pid: number; created_at: number; harness: string; lane_id: string | null; target_session_id: string | null };
  let rows: Row[];
  let orphans: { dispatch_id: string }[];
  const since = now - Math.max(SPAWN_LIVE_MAX_MS, BUDGET_SPAWN_MAX_MS);
  try {
    rows = stmt(db,
      `SELECT dispatch_id, spawn_pid, created_at, harness, lane_id, target_session_id FROM dispatches
         WHERE spawn_pid IS NOT NULL AND state IN ('spawning','spawned','linked') AND created_at > ? ORDER BY created_at LIMIT 500`,
    ).all(since) as Row[];
    orphans = stmt(db,
      `SELECT dispatch_id FROM dispatches WHERE state = 'spawning' AND spawn_pid IS NULL AND rung = 'spawn' AND created_at > ? AND updated_at < ?
         ORDER BY created_at LIMIT 500`,
    ).all(since, now - SPAWN_ORPHAN_MS) as { dispatch_id: string }[];
  } catch {
    return 0;
  }
  let n = 0;
  let renewed = false;
  for (const r of rows) {
    const pid = Number(r.spawn_pid);
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid, Number(r.created_at))) {
      try {
        if (renewWorkerLock(db, r, home, now)) renewed = true;
      } catch (err) {
        log(`align-d: ${new Date(now).toISOString()} dispatch ${r.dispatch_id}: the running worker's lock was not renewed: ${oneSentence(errText(err))}`);
      }
      continue;
    }
    log(`align-d: ${new Date(now).toISOString()} dispatch ${r.dispatch_id}: its worker (pid ${r.spawn_pid}) is no longer running`);
    spawnExited(db, r.dispatch_id, null, home ? path.join(home, "spawn", `${r.dispatch_id}.out`) : null, now, log);
    n++;
  }
  for (const o of orphans) {
    log(`align-d: ${new Date(now).toISOString()} dispatch ${o.dispatch_id}: Align stopped while starting its worker, so it is recorded as ended`);
    spawnExited(db, o.dispatch_id, null, home ? path.join(home, "spawn", `${o.dispatch_id}.out`) : null, now, log, "never_started");
    n++;
  }
  if (renewed && home) {
    try {
      writeLockMirror(db, home, verifier, now);
    } catch (err) {
      log(`align-d: ${new Date(now).toISOString()} the lock mirror was not rewritten after a worker's lock was renewed: ${oneSentence(errText(err))}`);
    }
  }
  return n;
}

/** How often the dispatch loop looks for workers that ended unseen (reapDue). */
export const SPAWN_REAP_EVERY_MS = 60_000;
/** When each ledger's dispatch loop last looked (reapDue). */
let reapedAt = new WeakMap<Db, number>();

/**
 * reapSpawned from the dispatch loop, at most once per SPAWN_REAP_EVERY_MS per ledger. A worker outlives an align-d
 * restart on darwin (and on linux under systemd-run), and only the align-d that started it hears its exit: a worker
 * still running when a new align-d started, which exits later, would otherwise keep spawn_pid set and hold a
 * SPAWN_MAX_LIVE_PER_MISSION place until SPAWN_LIVE_MAX_MS. Never throws.
 */
function reapDue(db: Db, home: string | null, now: number, log: (line: string) => void, alive: WorkerAlive, verifier: ProofVerifier): void {
  const last = reapedAt.get(db);
  if (last !== undefined && now - last < SPAWN_REAP_EVERY_MS && now >= last) return;
  reapedAt.set(db, now);
  reapSpawned(db, home, now, log, alive, verifier);
}

/** Worker output files older than SPAWN_OUTPUT_KEEP_MS (their exit was seen by no running process) are removed. */
const SPAWN_OUTPUT_KEEP_MS = 7 * 24 * 60 * 60_000;

function sweepSpawnOutput(dir: string, now: number): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^dp_[0-9a-f]{16}\.out$/.test(name)) continue;
      const f = path.join(dir, name);
      const st = fs.lstatSync(f, { throwIfNoEntry: false });
      if (st?.isFile() && now - st.mtimeMs > SPAWN_OUTPUT_KEEP_MS) fs.rmSync(f, { force: true });
    }
  } catch {
    /* no folder yet */
  }
}

/** True when a Claude Code `--output-format json` result lists a permission denial of a tool that edits files. */
export function editDenied(text: string): boolean {
  const start = text.indexOf("{");
  if (start < 0) return false;
  let doc: unknown;
  try {
    doc = JSON.parse(text.slice(start));
  } catch {
    return false;
  }
  const denials = (doc as { permission_denials?: unknown })?.permission_denials;
  return Array.isArray(denials) && denials.some((d) => EDIT_TOOLS.has(String((d as { tool_name?: unknown })?.tool_name ?? "")));
}

function readHead(file: string, max: number): string {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** linkSpawned's UPDATE for Claude Code workers (by the session id Align chose); searches dispatches_open (mc-v14-schema test). */
export const linkByIdSql = (one: boolean): string =>
  `UPDATE dispatches SET state = 'linked', updated_at = ? WHERE ${OPEN_STATES_SQL} AND state IN ('spawning','spawned') AND harness = 'claude-code' AND target_session_id IS NOT NULL${one ? " AND dispatch_id = ?" : ""}
       AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = dispatches.target_session_id) RETURNING dispatch_id, mission_id, target_session_id`;

/** linkSpawned's UPDATE for Codex workers (by the lane owner claim); searches dispatches_open (mc-v14-schema test). */
export const linkByLaneSql = (one: boolean): string =>
  `UPDATE dispatches SET state = 'linked', target_session_id = (SELECT l.owner_session_id FROM lanes l WHERE l.lane_id = dispatches.lane_id), updated_at = ?
       WHERE ${OPEN_STATES_SQL} AND state IN ('spawning','spawned') AND harness = 'codex' AND lane_id IS NOT NULL${one ? " AND dispatch_id = ?" : ""}
         AND EXISTS (SELECT 1 FROM lanes l JOIN sessions s ON s.session_id = l.owner_session_id
           WHERE l.lane_id = dispatches.lane_id AND s.harness = 'codex' AND s.started_at >= dispatches.created_at)
     RETURNING dispatch_id, mission_id, target_session_id`;

/**
 * Link spawned dispatches to their session (state 'linked'): Claude Code by the --session-id Align chose (a sessions
 * row with that id exists); Codex by the lane owner claim (lanes.ts claimLaneOwner at the session's start in the
 * lane: a Codex session that started after the dispatch owns its lane, and becomes target_session_id, and gets the
 * session-scoped D38 lock until the dispatch's lock ends). Each link is logged with how it was made. Reads through the
 * dispatches_open index (OPEN_STATES_SQL). Returns how many were linked.
 */
function linkSpawned(db: Db, now: number, log: (line: string) => void, dispatch_id?: string): number {
  const args = (...a: (string | number)[]): (string | number)[] => (dispatch_id ? [...a, dispatch_id] : a);
  const byId = stmt(db, linkByIdSql(!!dispatch_id)).all(...args(now)) as { dispatch_id: string; mission_id: string; target_session_id: string }[];
  const byLane = stmt(db, linkByLaneSql(!!dispatch_id)).all(...args(now)) as { dispatch_id: string; mission_id: string; target_session_id: string }[];
  // A Codex worker's session id is known only now: its D38 lock follows that session from here on (setWorkerLock).
  for (const r of byLane) {
    try {
      const d = stmt(db, "SELECT created_at, lane_id, harness FROM dispatches WHERE dispatch_id = ?").get(r.dispatch_id) as { created_at: number; lane_id: string | null; harness: string } | undefined;
      const until = d ? Number(d.created_at) + SPAWN_LOCK_MS : 0;
      if (d && until > now && r.target_session_id) {
        setWorkerLock(db, { lane: null, laneName: d.lane_id ? d.lane_id.replace(/^ln_/, "") : "its lane", label: harnessLabel(d.harness), session_id: r.target_session_id, expires_at: until }, now, process.platform);
      }
    } catch (err) {
      log(`align-d: ${new Date(now).toISOString()} dispatch ${r.dispatch_id}: the worker's session lock was not set: ${oneSentence(errText(err))}`);
    }
  }
  for (const r of byId) log(`align-d: ${new Date(now).toISOString()} dispatch ${r.dispatch_id} linked to session ${r.target_session_id} by its --session-id`);
  for (const r of byLane) log(`align-d: ${new Date(now).toISOString()} dispatch ${r.dispatch_id} linked to session ${r.target_session_id} by its lane owner claim`);
  markPacketsChanged(db, [...byId, ...byLane].map((r) => r.mission_id));
  return byId.length + byLane.length;
}

/**
 * The writer of dispatches.lane_id for a lane that leaves the live set: landLane and dropLane (engine/lanes.ts) call
 * it through their onRetired hook inside the transaction that renames ln_<name> to its retired id, so a dispatch
 * never names a lane id a new lane of the same name takes. Returns how many rows moved.
 */
export function relinkRetiredLane(db: Db, old_lane_id: string, retired_lane_id: string, now: number): number {
  if (!old_lane_id || !retired_lane_id || old_lane_id === retired_lane_id) return 0;
  return Number(stmt(db, "UPDATE dispatches SET lane_id = ?, updated_at = MAX(updated_at, ?) WHERE lane_id = ?").run(retired_lane_id, now, old_lane_id).changes);
}

// ---- per-dispatch budget (D27) -------------------------------------------------------------------------------------

/**
 * Dispatches whose budget the tick checks: a budget, not tripped yet, a linked or target session, handed over
 * (delivered) or started by the spawn rung (spawned, linked). A task handed to a session (mailbox, wake) is checked for
 * DEFERRED_DISPATCH_TTL_MS after it was made; a worker the spawn rung started is checked for as long as its process
 * runs (spawn_pid set: cleared when its exit is seen, by the process that started it or by reapSpawned), up to
 * BUDGET_SPAWN_MAX_MS. Exported for the query plan test.
 */
export const BUDGET_PAGE = 50;
/** Pages of BUDGET_PAGE read in one tick at most (2,000 dispatches with a budget). */
export const BUDGET_MAX_PAGES = 40;
/** The longest a running worker's budget is checked: a week after its dispatch was made. */
export const BUDGET_SPAWN_MAX_MS = 7 * 24 * 60 * 60_000;
/**
 * One page of the dispatches whose budget is checked, in age order after the (created_at, dispatch_id) cursor. It reads
 * through the dispatches_budget partial index (db/schema.ts), whose WHERE is this one's. Parameters: the oldest a
 * running worker's dispatch may be (now - BUDGET_SPAWN_MAX_MS), the oldest any other may be (now -
 * DEFERRED_DISPATCH_TTL_MS), then the cursor (created_at, created_at, dispatch_id). Exported for the query plan test.
 */
export const BUDGET_CHECK_SQL =
  `SELECT d.dispatch_id, d.mission_id, d.rung, d.harness, d.target_session_id, d.budget_micros, d.created_at FROM dispatches d
     WHERE d.budget_micros IS NOT NULL AND d.budget_tripped_at IS NULL AND d.target_session_id IS NOT NULL
       AND d.state IN ('delivered','spawned','linked') AND d.created_at > ?
       AND (d.created_at > ? OR (d.rung = 'spawn' AND d.spawn_pid IS NOT NULL))
       AND (d.created_at > ? OR (d.created_at = ? AND d.dispatch_id > ?))
     ORDER BY d.created_at, d.dispatch_id LIMIT ${BUDGET_PAGE}`;
/** A session's cost since a time (spend_session_ts index). Exported for the query plan test. */
export const BUDGET_SPEND_SQL = "SELECT COALESCE(SUM(cost_micros), 0) AS m FROM spend_events WHERE session_id = ? AND ts >= ?";

function usd(micros: number): string {
  const v = micros / 1e6;
  return budgetText(v) ?? "$0";
}

/**
 * D27: for each dispatch with a budget not yet reached, handed over in the last DEFERRED_DISPATCH_TTL_MS or started by
 * the spawn rung and still running (every page of BUDGET_CHECK_SQL, up to BUDGET_MAX_PAGES), the cost of its session
 * since the dispatch was made (spend_events through
 * spend_session_ts). At or over the budget (and above zero), once per dispatch (budget_tripped_at): a session the
 * spawn rung started is paused by the breaker (control, origin 'breaker', by 'auto_policy') with a high
 * circuit_breaker notice "<mission title>: a task Align started reached its $<n> budget and was paused."; a session
 * that only received the task (mailbox or wake) gets a medium notice and keeps running. Returns the trips.
 *
 * The breaker's latch file is written for the hook clients' offline check (local_supervision, as every fleet pause):
 * without it a hook that align-d answers in observe mode, or that finds align-d down, outside a managed install would
 * let the paused worker go on. A latch folder that is not private (verifyPausePath) does not stop the trip: the pause
 * is still recorded in the ledger and the file written without that mark, and the reason is logged. Only the person's
 * confirmed resume lifts the pause (control, opts.endBudget); a session pause-all held becomes the breaker's, which
 * resume-all leaves (the lock watch learns of it from noteBudgetPause, never from the ledger rows alone).
 */
function checkBudgets(db: Db, home: string | null, now: number, log: (line: string) => void): number {
  type Row = { dispatch_id: string; mission_id: string; rung: string; harness: string; target_session_id: string; budget_micros: number; created_at: number };
  // Every page, in age order: dispatches whose budget is not reached yet never hide a newer one (keyset cursor).
  const rows: Row[] = [];
  const page = stmt(db, BUDGET_CHECK_SQL);
  let cursor: { at: number; id: string } = { at: Number.MIN_SAFE_INTEGER, id: "" };
  for (let n = 0; n < BUDGET_MAX_PAGES; n++) {
    const got = page.all(now - BUDGET_SPAWN_MAX_MS, now - DEFERRED_DISPATCH_TTL_MS, cursor.at, cursor.at, cursor.id) as Row[];
    rows.push(...got);
    if (got.length < BUDGET_PAGE) break;
    const last = got[got.length - 1];
    cursor = { at: last.created_at, id: last.dispatch_id };
  }
  let trips = 0;
  for (const d of rows) {
    try {
      const spent = Number((stmt(db, BUDGET_SPEND_SQL).get(d.target_session_id, d.created_at) as { m: number }).m);
      const budget = Number(d.budget_micros);
      if (!(spent > 0 && spent >= budget)) continue;
      let local = home !== null;
      if (home !== null && d.rung === "spawn") {
        try {
          verifyPausePath(latchFile(home, d.target_session_id));
        } catch (err) {
          local = false;
          log(`align-d: ${new Date(now).toISOString()} dispatch ${d.dispatch_id}: the pause file is written without the offline mark: ${oneSentence(errText(err))}`);
        }
      }
      let paused = false;
      const tripped = tx(db, () => {
        if (!Number(stmt(db, "UPDATE dispatches SET budget_tripped_at = ?, updated_at = ? WHERE dispatch_id = ? AND budget_tripped_at IS NULL").run(now, now, d.dispatch_id).changes)) return false;
        const title = getMission(db, d.mission_id)?.title ?? "A mission";
        const label = harnessLabel(d.harness);
        const spawned = d.rung === "spawn";
        const known = !!stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(d.target_session_id);
        if (spawned && known) {
          control(db, home, { session_id: d.target_session_id, action: "pause", reason: `Reached its ${usd(budget)} task budget (dispatch ${d.dispatch_id}).` }, now, local, { origin: "breaker", by: "auto_policy" });
          paused = true;
        }
        // The "was paused" notice (and its resume command) only when the pause above was written: with no session row
        // there is nothing to pause or resume, so the person is told the worker may still be running.
        enqueueNotification(db, spawned && known
          ? {
            dedupe_key: `dispatch_budget:${d.dispatch_id}`, source_type: "circuit_breaker", severity: "high", mission_id: d.mission_id,
            title: `${title}: a task Align started reached its ${usd(budget)} budget and was paused.`,
            body: `The ${label} session Align started for dispatch ${d.dispatch_id} has spent ${usd(spent)} since the task began. If it should go on, run align supervise control '${JSON.stringify({ session_id: d.target_session_id, action: "resume", reason: "budget raised" })}' in your own terminal and approve it with your key; an agent cannot resume it.`,
          }
          : spawned
          ? {
            dedupe_key: `dispatch_budget:${d.dispatch_id}`, source_type: "circuit_breaker", severity: "high", mission_id: d.mission_id,
            title: `${title}: a task Align started reached its ${usd(budget)} budget; Align could not pause its session.`,
            body: `The ${label} session Align started for dispatch ${d.dispatch_id} has spent ${usd(spent)} since the task began, but Align has no record of session ${d.target_session_id}, so it wrote no pause. If that session is still running, stop it in its own terminal.`,
          }
          : {
            dedupe_key: `dispatch_budget:${d.dispatch_id}`, source_type: "circuit_breaker", severity: "medium", mission_id: d.mission_id,
            title: `${title}: a delegated task reached its ${usd(budget)} budget`,
            body: `The ${label} session that took dispatch ${d.dispatch_id} has spent ${usd(spent)} since the task was handed over. Align did not pause it: Align did not start that session, and its spend may include other work.`,
          }, now);
        return true;
      });
      if (tripped) {
        // Committed: the lock watch on this connection learns the breaker's pause is real (pause-all leaves it).
        if (paused) noteBudgetPause(db, d.target_session_id);
        trips++;
        log(`align-d: ${new Date(now).toISOString()} dispatch ${d.dispatch_id} reached its budget (${usd(spent)} of ${usd(budget)})`);
      }
    } catch (err) {
      log(`align-d: ${new Date(now).toISOString()} budget check of dispatch ${d.dispatch_id} failed: ${oneSentence(errText(err))}`);
    }
  }
  return trips;
}

// ---- background tick --------------------------------------------------------------------------------------------------

/**
 * What dispatchTick needs. With `reap` set, `verifier` is required (R2-48): the reap rewrites the lock mirror, and only
 * align-d's own verifier lists a Mission Pass granted from the Slack remote.
 */
export type DispatchTickDeps = DispatchTickBase & DispatchTickReap;

interface DispatchTickBase {
  /** Active push (align-d's --wake); null turns re-pushes off. */
  wake: WakeDeps | null;
  /** align-d's SteeringDelivery, so a re-push never races a hook offer of the same message. */
  delivery?: WakeReservations | null;
  /** align-d's wake gate (daemon.ts wakeBlock), so a re-push never reaches a session the person stopped, held or paused. */
  gate?: WakeGate | null;
  /**
   * False while peer messages are off (align-d in observation mode with mission mode off and no --steering): held tasks
   * are not handed to new sessions and waiting ones are not re-pushed. Delivery states and model checks still run.
   */
  deliver?: boolean;
  /** Where the model mismatch line goes (default stderr). */
  log?: (line: string) => void;
  /** Home folder for ~ paths in work packets (default packetHome()). */
  home?: string;
  /** The supervision home: where a budget pause writes the session's latch file (control). Null writes none. */
  supervisionHome?: string | null;
  /**
   * When given, re-pushes run in the background: dispatchTick starts them, hands their settling to `track` (align-d's
   * in-flight set, which close() waits for) and returns without waiting, so a slow push (a Claude relay of up to about
   * a minute, a `codex queue` of 20 s) never holds up the next tick's deliveries and delivery states. Each message
   * stays reserved and in flight until its own push settles, so the next tick never pushes it a second time. Without
   * it (tests, one-shot callers) the tick waits for its pushes.
   */
  track?: (settled: Promise<void>) => unknown;
}

/**
 * `reap`: look for workers that ended while no running process watched them (reapSpawned) at most once per
 * SPAWN_REAP_EVERY_MS: true with the real process check (align-d), or the check itself (a test seam). Off by default,
 * so a one-shot caller never reads process state. Set, it needs `verifier`: the one the reap's lock mirror rewrite
 * lists Mission Passes with, align-d's ctx.verifier, the one every other align-d mirror writer uses (a pass granted
 * from the Slack remote verifies only with it).
 */
type DispatchTickReap = { reap?: false; verifier?: ProofVerifier } | { reap: true | WorkerAlive; verifier: ProofVerifier };

export interface DispatchTickResult {
  /** queued dispatches whose message was handed over since the last tick */
  synced: number;
  /** deferred dispatches handed to a session that appeared */
  delivered: number;
  /** model checks that found a mismatch */
  mismatches: number;
  /** waiting tasks pushed to a target that turned idle */
  repushed: number;
  /** spawned dispatches linked to their session */
  linked: number;
  /** dispatches that reached their budget (D27) */
  budget_trips: number;
}

const stderrLog = (line: string): void => void process.stderr.write(`${line}\n`);

/** Per database: message id -> when it was last re-pushed and the idle period of the target then. */
let repushLog = new WeakMap<Db, Map<string, { at: number; idle: number }>>();

function repushSeen(db: Db): Map<string, { at: number; idle: number }> {
  let seen = repushLog.get(db);
  if (!seen) repushLog.set(db, (seen = new Map()));
  return seen;
}

/** A message pushed for its target's current idle period: repush leaves it alone until the target is idle again. */
function notePushed(db: Db, m: MessageRow, now: number): void {
  if (!m.to_session_id) return;
  const r = stmt(db, "SELECT idle_since FROM sessions WHERE session_id = ?").get(m.to_session_id) as { idle_since: number | null } | undefined;
  repushSeen(db).set(m.message_id, { at: now, idle: Number(r?.idle_since ?? -1) });
}

interface DeferredRow {
  dispatch_id: string;
  mission_id: string;
  harness: string;
  task: string;
  verify_cmd: string | null;
  budget_micros: number | null;
  from_harness: string | null;
  from_cwd: string | null;
  from_session_id: string | null;
  created_at: number;
}

/** The SQL function deliverDeferred's page query calls: 1 when folderMatch(session_cwd, from_cwd) holds, else 0. */
const CALLER_FOLDER_FN = "align_caller_folder";
/** Connections CALLER_FOLDER_FN is registered on. */
const withFolderFn = new WeakSet<Db>();

export function registerCallerFolder(db: Db): void {
  if (withFolderFn.has(db)) return;
  db.function(CALLER_FOLDER_FN, (sessionCwd, fromCwd) => {
    const from = dirKey(typeof fromCwd === "string" ? fromCwd : null);
    return from && folderMatch(typeof sessionCwd === "string" ? sessionCwd : null, from) ? 1 : 0;
  });
  withFolderFn.add(db);
}

/**
 * The rule that leaves the caller's own session out of a deferred dispatch's targets, as SQL over `s` (sessions) and
 * `d` (dispatches), for deliverDeferred's page query; deferredCandidates applies the same rule in code. delegate
 * recorded the caller (from_session_id); when it could not tell, any session of the caller's harness in the caller's
 * folder (or inside it, unless that folder is a broad one such as the home folder: folderMatch) that started before the
 * dispatch is left out instead.
 */
const NOT_CALLER_SQL = `(CASE WHEN d.from_session_id IS NOT NULL THEN s.session_id <> d.from_session_id
  ELSE NOT (d.from_harness IS d.harness AND s.started_at <= d.created_at AND ${CALLER_FOLDER_FN}(s.cwd, d.from_cwd) = 1) END)`;

/**
 * Sessions a deferred dispatch may go to: live sessions of its mission and harness active since it was made, except
 * the caller's own session, which delegate passed over too (NOT_CALLER_SQL), and except sessions that already took
 * MAX_ROUNDS messages within ROUND_WINDOW_MS: held tasks are handed over at the pace any session takes messages, so a
 * pile of them never lands on one new session at once.
 */
function deferredCandidates(db: Db, d: DeferredRow, now: number): { session_id: string; status: string }[] {
  const rows = stmt(db,
    `SELECT session_id, status, cwd, started_at, last_active_at FROM sessions
     WHERE mission_id = ? AND last_active_at >= ? AND harness = ? AND status IN ${LIVE_SQL} ORDER BY last_active_at DESC, session_id LIMIT 20`,
  ).all(d.mission_id, Math.max(now - MISSION_LIVE_WINDOW_MS, d.created_at), d.harness) as { session_id: string; status: string; cwd: string | null; started_at: number }[];
  const fromCwd = dirKey(d.from_cwd);
  const notCaller = d.from_session_id
    ? rows.filter((r) => r.session_id !== d.from_session_id)
    : rows.filter((r) => !(d.from_harness === d.harness && fromCwd && folderMatch(r.cwd, fromCwd) && r.started_at <= d.created_at));
  return notCaller.filter((r) => roundsFor(db, r.session_id, now) < MAX_ROUNDS);
}

/**
 * The session that made a dispatch: the one delegate recorded, else the one of its harness in its folder that had
 * started by then, picked as callerSession picks (the newest in exactly that folder, else the only one inside it).
 * Null when unknown.
 */
function dispatchSender(db: Db, d: DeferredRow): string | null {
  if (d.from_session_id) return d.from_session_id;
  const cwd = dirKey(d.from_cwd);
  if (!d.from_harness || !cwd) return null;
  const rows = stmt(db,
    "SELECT session_id, cwd FROM sessions WHERE last_active_at >= ? AND harness = ? AND started_at <= ? ORDER BY last_active_at DESC, session_id LIMIT 50",
  ).all(d.created_at - MISSION_LIVE_WINDOW_MS, d.from_harness, d.created_at) as { session_id: string; cwd: string | null }[];
  const near = rows.map((r) => ({ id: r.session_id, match: folderMatch(r.cwd, cwd) })).filter((r) => r.match);
  return near.find((r) => r.match === "exact")?.id ?? (near.length === 1 ? near[0].id : null);
}

/** Deferred dispatches read per page, pages read per tick, and deliveries per tick. */
export const DEFERRED_PAGE = 20, DEFERRED_MAX_PAGES = 10, DEFERRED_MAX_PER_TICK = 20;

/**
 * Hand deferred dispatches to a session that appeared. Only rows that have a live session of their mission and harness
 * active since they were made, other than the caller's own (NOT_CALLER_SQL, the rule deferredCandidates applies), are
 * read, so dispatches that wait for a harness nobody opens, or whose only session is the one that made them, never
 * hide a newer one whose session has started. Rows are read page by page in age order, so rows that pass that filter
 * but wait for room (a session that already took MAX_ROUNDS messages) never hide a newer one either, up to
 * DEFERRED_MAX_PAGES pages and DEFERRED_MAX_PER_TICK deliveries a tick.
 */
/**
 * One page of deferred dispatches (deliverDeferred). It reads through the dispatches_deferred index (db/schema.ts), so
 * each tick touches only the rows still waiting. Exported for the query plan test.
 */
export const DEFERRED_PAGE_SQL =
  `SELECT d.dispatch_id, d.mission_id, d.harness, d.task, d.verify_cmd, d.budget_micros, d.from_harness, d.from_cwd, d.from_session_id, d.created_at
     FROM dispatches d
     WHERE d.state = 'spawn_deferred' AND d.created_at > ? AND (d.created_at > ? OR (d.created_at = ? AND d.dispatch_id > ?))
       AND EXISTS (SELECT 1 FROM sessions s WHERE s.mission_id = d.mission_id AND s.harness = d.harness AND s.status IN ${LIVE_SQL}
         AND s.last_active_at >= MAX(?, d.created_at) AND ${NOT_CALLER_SQL})
     ORDER BY d.created_at, d.dispatch_id LIMIT ${DEFERRED_PAGE}`;

function deliverDeferred(db: Db, now: number, home: string, log: (line: string) => void): number {
  registerCallerFolder(db);
  const page = stmt(db, DEFERRED_PAGE_SQL);
  let delivered = 0;
  let after = { at: -1, id: "" };
  for (let pages = 0; pages < DEFERRED_MAX_PAGES && delivered < DEFERRED_MAX_PER_TICK; pages++) {
    const rows = page.all(now - DEFERRED_DISPATCH_TTL_MS, after.at, after.at, after.id, now - MISSION_LIVE_WINDOW_MS) as unknown as DeferredRow[];
    for (const d of rows) {
      after = { at: Number(d.created_at), id: d.dispatch_id };
      if (delivered >= DEFERRED_MAX_PER_TICK) break;
      if (deliverOne(db, d, now, home, log)) delivered++;
    }
    if (rows.length < DEFERRED_PAGE) break;
  }
  return delivered;
}

/** Deliver one deferred dispatch through the mailbox rung. True when this call delivered it. */
function deliverOne(db: Db, d: DeferredRow, now: number, home: string, log: (line: string) => void): boolean {
  const target = pickTarget(deferredCandidates(db, d, now));
  if (!target) return false;
  try {
    // Built outside the transaction: the packet may build and store the mission's handoff.
    const packet = workPacket(db, {
      mission_id: d.mission_id, harness: d.harness, task: d.task, verify_cmd: d.verify_cmd, budget_usd: d.budget_micros == null ? null : d.budget_micros / 1e6,
    }, now, home);
    const sender = dispatchSender(db, d);
    return tx(db, () => {
      // Claim the row first: a second align-d tick (or the CLI) that got here too changes nothing.
      const claimed = Number(stmt(db, "UPDATE dispatches SET rung = 'mailbox', state = 'queued', target_session_id = ?, updated_at = ? WHERE dispatch_id = ? AND state = 'spawn_deferred'")
        .run(target.session_id, now, d.dispatch_id).changes);
      if (!claimed) return false;
      // The sender was charged for this task when it made it (peerMessagesSent), so this delivery is not counted again.
      // Not forced: the target's round limit holds (deferredCandidates only offers sessions with room).
      const [m] = peerMessage(db, {
        kind: "task", targets: [{ session_id: target.session_id }], mode: "next_turn", text: packet, ttl_minutes: TASK_TTL_MINUTES,
        from_session_id: sender, from_harness: d.from_harness, from_cwd: d.from_cwd, rate_exempt: true,
      }, now, home);
      stmt(db, "UPDATE dispatches SET message_id = ? WHERE dispatch_id = ?").run(m.message_id, d.dispatch_id);
      queuedReceipt(db, m);
      markPacketsChanged(db, [d.mission_id]);
      return true;
    });
  } catch (err) {
    log(`align-d: ${new Date(now).toISOString()} deferred dispatch ${d.dispatch_id} not delivered: ${oneSentence((err as Error).message)}`);
    return false;
  }
}

/**
 * Model check for handed-over dispatches that asked for a model or a tier, once the target reports a model:
 * requested_model compares case-insensitively and exactly; otherwise requested_tier compares with modelTier (an
 * unclassified model is not called a mismatch). Records observed_model either way, so each dispatch is checked once.
 */
/**
 * Dispatches that asked for a model and have not had the running one checked (checkModels). It reads through the
 * dispatches_model_check index (db/schema.ts), never every past dispatch. Exported for the query plan test.
 */
export const MODEL_CHECK_SQL =
  `SELECT d.dispatch_id, d.mission_id, d.requested_model, d.requested_tier, s.model FROM dispatches d JOIN sessions s ON s.session_id = d.target_session_id
     WHERE d.state IN ('delivered','linked') AND d.observed_model IS NULL AND (d.requested_model IS NOT NULL OR d.requested_tier IS NOT NULL)
       AND d.created_at > ? AND s.model IS NOT NULL AND s.model <> '' ORDER BY d.created_at LIMIT 50`;

function checkModels(db: Db, now: number, log: (line: string) => void): number {
  const rows = stmt(db, MODEL_CHECK_SQL).all(now - DEFERRED_DISPATCH_TTL_MS) as { dispatch_id: string; mission_id: string; requested_model: string | null; requested_tier: string | null; model: string }[];
  let found = 0;
  for (const r of rows) {
    const observed = oneLine(r.model).slice(0, 200);
    let mismatch = false;
    let asked = "";
    let running = nameToken(observed) || "an unnamed model";
    if (r.requested_model) {
      mismatch = r.requested_model.trim().toLowerCase() !== observed.toLowerCase();
      asked = nameToken(r.requested_model) || "a model";
    } else if (r.requested_tier) {
      const tier = modelTier(observed);
      mismatch = tier !== null && tier !== r.requested_tier;
      asked = `${nameToken(r.requested_tier)} tier`;
      if (tier) running = `${running} (${tier} tier)`;
    }
    const changed = Number(stmt(db, "UPDATE dispatches SET observed_model = ?, mismatch = ?, updated_at = ? WHERE dispatch_id = ? AND observed_model IS NULL")
      .run(observed, mismatch ? 1 : 0, now, r.dispatch_id).changes);
    if (changed && mismatch) {
      found++;
      // The handoff is where the next agent reads "asked for X but ran Y" (unresolvedFor), and the worker that ran the
      // other model may send no further hook, so its packet is marked stale here.
      markPacketsChanged(db, [r.mission_id]);
      log(`align-d: ${new Date(now).toISOString()} model mismatch on dispatch ${r.dispatch_id}: asked for ${asked}, running ${running}`);
    }
  }
  return found;
}

/**
 * repush's page of queued tasks for idle sessions: the open-states term (OPEN_STATES_SQL) lets it search the partial
 * index dispatches_open instead of scanning every past dispatch (mc-v14-schema test).
 */
export function repushPageSql(): string {
  const pushable = [...PUSHABLE].map((h) => `'${h}'`).join(",");
  return `SELECT d.dispatch_id, d.mission_id, d.harness AS dispatch_harness, d.task, d.verify_cmd, d.budget_micros, d.from_harness, d.from_cwd, d.from_session_id,
            d.message_id, d.created_at, s.session_id AS target_id, s.mission_id AS target_mission, s.status AS target_status, s.last_active_at AS target_active,
            s.harness, s.idle_since FROM dispatches d
       JOIN mailbox_messages m ON m.message_id = d.message_id JOIN sessions s ON s.session_id = d.target_session_id
     WHERE d.${OPEN_STATES_SQL} AND d.state = 'queued' AND d.created_at > ? AND (d.created_at > ? OR (d.created_at = ? AND d.dispatch_id > ?))
       AND m.status = 'pending' AND (m.expires_at IS NULL OR m.expires_at > ?) AND s.status = 'idle' AND s.harness IN (${pushable})
       AND (d.from_session_id IS NULL OR EXISTS (SELECT 1 FROM sessions f WHERE f.session_id = d.from_session_id AND f.mission_id IS s.mission_id))
     ORDER BY d.created_at, d.dispatch_id LIMIT ${DEFERRED_PAGE}`;
}

/**
 * With active push on: a task still waiting in the mailbox of a target that turned idle is pushed once for that idle
 * period, each message at most once per REPUSH_INTERVAL_MS and at most REPUSH_MAX_PER_TICK per tick, only to
 * harnesses engine/wake.ts can push to (filtered in the query), and only as pushHold allows: the dispatch's sender
 * (dispatchSender) known and working on the target's mission, as for a delegate's own wake rung (a sender on another
 * mission is filtered in the query). Rows already pushed for this idle period, or held, are passed over page by page,
 * so they never hide a newer task that can be pushed. Returns how many pushes it started; with `deps.track` they finish
 * in the background (DispatchTickDeps.track).
 */
async function repush(db: Db, deps: DispatchTickDeps, now: number, log: (line: string) => void): Promise<number> {
  const wake = deps.wake;
  if (!wake) return 0;
  const seen = repushSeen(db);
  const live = flights(db);
  for (const [id, r] of seen) if (now - r.at > DEFERRED_DISPATCH_TTL_MS || r.at > now + DEFERRED_DISPATCH_TTL_MS) seen.delete(id);
  const page = stmt(db, repushPageSql());
  type Row = Omit<DeferredRow, "harness"> & {
    dispatch_harness: string; message_id: string; target_id: string; target_mission: string | null; target_status: string; target_active: number;
    harness: string; idle_since: number | null;
  };
  const picked: { row: Row; msg: MessageRow }[] = [];
  let after = { at: -1, id: "" };
  for (let pages = 0; pages < DEFERRED_MAX_PAGES && picked.length < REPUSH_MAX_PER_TICK; pages++) {
    const rows = page.all(now - DEFERRED_DISPATCH_TTL_MS, after.at, after.at, after.id, now) as unknown as Row[];
    for (const r of rows) {
      after = { at: Number(r.created_at), id: r.dispatch_id };
      if (picked.length >= REPUSH_MAX_PER_TICK) break;
      const idle = Number(r.idle_since ?? -1);
      const last = seen.get(r.message_id);
      if (last && (last.idle === idle || Math.abs(now - last.at) < REPUSH_INTERVAL_MS)) continue;
      // A push of it (delegate's wake rung, or an earlier tick's) is still running.
      if (live.has(r.message_id)) continue;
      const sender = dispatchSender(db, { ...r, harness: r.dispatch_harness });
      if (pushHold(db, sender, { session_id: r.target_id, mission_id: r.target_mission, status: r.target_status, last_active_at: r.target_active }, now, false)) continue;
      const msg = stmt(db, "SELECT * FROM mailbox_messages WHERE message_id = ?").get(r.message_id) as MessageRow | undefined;
      if (!msg) continue;
      if (deps.delivery && !deps.delivery.beginWake(msg, now)) continue;
      seen.set(r.message_id, { at: now, idle });
      live.add(r.message_id);
      picked.push({ row: r, msg });
    }
    if (rows.length < DEFERRED_PAGE) break;
  }
  if (!picked.length) return 0;
  const settled = Promise.all(picked.map(async ({ row, msg }) => {
    try {
      await pushMessage(db, msg, wake, now, deps.gate ?? undefined);
    } finally {
      live.delete(msg.message_id);
      deps.delivery?.endWake(msg.message_id);
    }
    syncDelivered(db, now, row.dispatch_id);
  })).then(() => undefined);
  if (deps.track) {
    deps.track(settled.catch((err) => log(`align-d: ${new Date(now).toISOString()} re-push failed: ${oneSentence((err as Error)?.message)}`)));
  } else {
    await settled;
  }
  return picked.length;
}

/**
 * align-d's dispatch loop (every 2 s, B13): (1) queued dispatches whose message was handed over become delivered,
 * (2) deferred dispatches go to a session of their mission and harness that appeared within
 * DEFERRED_DISPATCH_TTL_MS, once, through the mailbox rung (an older one is left alone: expiry is by age, there is no
 * expired state), (3) the model check, (4) re-pushes when active push is on (in the background with `deps.track`).
 * Steps 2 and 4 hand peer text to a session, so they run only while `deps.deliver` is not false. (5) spawned
 * dispatches are linked to their session (linkSpawned) and (6) per-dispatch budgets are checked (checkBudgets, D27).
 * Before them, with `deps.reap`, workers that ended unseen are recorded (reapDue, at most once a minute). Never throws
 * for one bad row.
 */
export async function dispatchTick(db: Db, deps: DispatchTickDeps, now: number): Promise<DispatchTickResult> {
  const log = deps.log ?? stderrLog;
  const home = deps.home ?? packetHome();
  const on = deps.deliver !== false;
  if (deps.reap) reapDue(db, deps.supervisionHome ?? null, now, log, deps.reap === true ? pidAlive : deps.reap, deps.verifier);
  const synced = syncDelivered(db, now);
  const delivered = on ? deliverDeferred(db, now, home, log) : 0;
  const linked = linkSpawned(db, now, log);
  const mismatches = checkModels(db, now, log);
  const budget_trips = checkBudgets(db, deps.supervisionHome ?? null, now, log);
  const repushed = on ? await repush(db, deps, now, log) : 0;
  return { synced, delivered, mismatches, repushed, linked, budget_trips };
}

/** Test seam: forget which messages were re-pushed and which pushes are running. */
export function clearDispatchMemory(): void {
  repushLog = new WeakMap();
  inFlight = new WeakMap();
  reapedAt = new WeakMap();
}
