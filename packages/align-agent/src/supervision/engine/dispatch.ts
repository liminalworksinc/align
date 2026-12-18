// Mission-addressed dispatch (spec 5.2.1 and 5.2.2; PLAN PR 2 task 9): steer the live sessions of a mission by
// mission id, hand a task to a harness on a mission through the delivery ladder, and the background tick that
// delivers deferred tasks, records the model a dispatched session runs, and re-pushes waiting tasks.
//
//   delegate ladder (one target: the mission's live sessions of that harness, newest first)
//     busy (active, waiting_for_input)  -> mailbox rung: a next_turn message, taken at its next turn ($0)
//     idle, active push on              -> wake rung: the message, then pushWithin (engine/wake.ts)
//     idle, active push off             -> mailbox rung, queued_target_idle: taken at its next hook
//     paused                            -> mailbox rung: taken after it resumes
//     no live session                   -> deferred: PR 2 launches nothing (D38). dispatchTick delivers the task
//                                          through the mailbox when a session of that mission and harness appears
//                                          within DEFERRED_DISPATCH_TTL_MS; after that the row is left alone. One
//                                          low notification per deferred dispatch tells the person (PR 3 task 15a).
//
// A dispatch is `queued` while its mailbox message waits and `delivered` once a hook, a relay or a push handed it
// over (dispatchTick keeps the two in step). Text one agent session sends another goes through peerMessage only
// (D36): secret-scrubbed, home paths masked, capped, rate limited per sender, stored with origin 'agent_peer', and
// shown under its own header by engine/mailbox.ts formatMessages. align-d never runs a dispatch's verify_cmd: it is
// text in the work packet for the worker to run itself (D2), and missions.verify_cmd is never written here (B3, D37).
//
// This module is the only writer of the dispatches table (D13). It starts no process and imports no child_process:
// pushes go through the injected WakeDeps. No await runs inside tx() (D24).
import crypto from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { scrubText } from "../scrub.ts";
import { maskUser, redactSecrets, stripUnsafeText } from "./text-checks.ts";
import { modelTier, type Tier } from "../spend/tiers.ts";
import {
  AFTER_OPTION, AFTER_WIN_OPTION, defuseHeaders, HANDOFF_HEADER, homeless, markPacketsChanged, materializeHandoff, packetHome, packetOutOfDate, readPacket, unbracket,
} from "./handoff.ts";
import { harnessLabel, MAX_BODY_CHARS, MAX_ROUNDS, MODES, ROUND_WINDOW_MS, roundsFor, SteerError, steer, type MessageRow, type Mode } from "./mailbox.ts";
import { DEFERRED_DISPATCH_TTL_MS, PEER_MSG_PER_WINDOW, PEER_MSG_WINDOW_MS, PEER_STEER_MAX_CHARS } from "./mc-thresholds.ts";
import {
  canonicalFolder, folderPaths, getMission, hostFolderSys, LIVE_STATUSES, MISSION_ID, MISSION_LIVE_WINDOW_MS, missionForSession, missionSessions, normalizeHarness,
  type FolderSys, type MissionRow, type MissionSessionRow,
} from "./missions.ts";
import { answerWithin, pushMessage, type DeliveryState, type Receipt, type WakeDeps, type WakeGate } from "./wake.ts";
import { gitCommonDirFor, gitDirFor, nogitFolder } from "../workstream.ts";
import type { ProofVerifier } from "./confirm.ts";
import { dbProofVerifier, homeProofVerifier, strictHandoffText, strictLocalMode, type ModeName } from "./modes.ts";
import { enqueueNotification } from "./notify.ts";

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
  /** A mailbox delivery state (engine/wake.ts DeliveryState), or "spawn_deferred". */
  delivery_state: DeliveryState | "spawn_deferred";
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
const CALLER_TOOL = /(?:^|\/)align_(?:steer|delegate)$/;

/**
 * True when one of the session's newest MCP calls is an unfinished call to align_steer or align_delegate that started
 * at or after `since`: harnesses that run a hook before an MCP call (Claude Code, Antigravity) leave that row while the
 * call runs. Reads at most the 5 newest MCP rows of the session (index ev_session_kind).
 */
function callingAlign(db: Db, session_id: string, since: number): boolean {
  const rows = stmt(db, "SELECT target, status, ts FROM exec_events WHERE session_id = ? AND kind = 'mcp' ORDER BY event_id DESC LIMIT 5")
    .all(session_id) as { target: string | null; status: string; ts: number }[];
  return rows.some((r) => r.status === "started" && r.ts >= since && CALLER_TOOL.test(String(r.target ?? "")));
}

/**
 * The caller's own session: its session id when Align knows it, else one live session of the caller's harness that was
 * active in the last 2 minutes, chosen in this order: among those that work in the caller's folder or a folder inside
 * it (folderMatch), (1) the newest one in the middle of an align_steer or align_delegate call, (2) the newest one in
 * exactly the caller's folder, (3) the only one inside it; then, in any folder, (4) the only one in the middle of an
 * align_steer or align_delegate call (an MCP client that started outside the workspace, as Antigravity's often does,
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

/**
 * Peer messages the sender has sent within PEER_MSG_WINDOW_MS, plus its deferred dispatches still waiting. A task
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
    ? stmt(db, "SELECT COUNT(*) AS n FROM dispatches WHERE state = 'spawn_deferred' AND created_at > ? AND from_session_id = ?").get(since, from_session_id)
    : stmt(db, "SELECT COUNT(*) AS n FROM dispatches WHERE state = 'spawn_deferred' AND created_at > ? AND from_session_id IS NULL AND from_harness IS ? AND from_cwd IS ?")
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
  return `Align could not tell which session is calling, and one that may be is limited to ${mode} by a lock that does not cover other sessions, so no work was handed on. Ask the person to hand it on, or to end that lock.`;
}

/**
 * A session under a session- or workstream-scoped mode stricter than gated (engine/modes.ts strictLocalMode) cannot
 * hand work to other sessions: those locks do not follow the work there (D35, PLAN PR 3 task 15b). Throws SteerError
 * `strict_mode` for such a sender. When Align cannot name the sender for certain (senderCandidates), every session
 * that may be it is read, and the hand-off is refused when any of them is under such a lock (fail closed). A message to
 * a session that is itself under a strict mode is delivered: modes apply to that session's own tool calls.
 */
function refuseStrictSender(db: Db, caller: Caller | undefined, now: number, verifier: ProofVerifier): void {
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
    const row = stmt(db, "SELECT session_id, mission_id, status, last_active_at FROM sessions WHERE session_id = ?").get(id) as PushTarget | undefined;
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
 * queued -> delivered for dispatches whose mailbox message was handed over. Returns how many moved. Their missions'
 * stored handoffs are marked stale: a delivered task is no longer an open item, and nothing else tells the refresh loop
 * (the session that took the task may send no further hook).
 */
function syncDelivered(db: Db, now: number, dispatch_id?: string): number {
  const one = dispatch_id ? " AND dispatch_id = ?" : "";
  const args: (string | number)[] = [now];
  if (dispatch_id) args.push(dispatch_id);
  const moved = stmt(db,
    `UPDATE dispatches SET state = 'delivered', updated_at = ? WHERE state = 'queued'${one}
       AND EXISTS (SELECT 1 FROM mailbox_messages m WHERE m.message_id = dispatches.message_id AND m.status = 'delivered')
     RETURNING mission_id`,
  ).all(...args) as { mission_id: string }[];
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
 * supervision home (PR 4 reads its spawn switch; its approval key verifies the caller's mode rows unless
 * `deps.verifier` is given); PR 2 starts nothing.
 */
export async function delegate(
  db: Db,
  input: DispatchInput,
  deps: { wake: WakeDeps | null; home: string; verifier?: ProofVerifier } & PushChecks,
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

  if (!target) {
    tx(db, () => {
      assertPeerBudget(db, sender, ident, 1, now);
      insertDispatch(db, { dispatch_id, c, from_harness: ident.harness, from_cwd: ident.cwd, from_session_id: sender, rung: "deferred", state: "spawn_deferred", message_id: null, target_session_id: null }, now);
      // One low notice per deferred task (dedupe key per dispatch id), in the same transaction as its row.
      enqueueNotification(db, {
        dedupe_key: `dispatch_deferred:${dispatch_id}`, source_type: "attention", severity: "low", mission_id: c.mission.mission_id,
        title: `A task for ${label} is waiting for a session`,
        body: `No ${label} session is live on ${c.mission.title}. The task is delivered when one starts there.`,
      }, now);
    });
    return {
      ...base, rung: "deferred", delivery_state: "spawn_deferred", target_session_id: null, message_id: null,
      note: `No live ${label} session on this mission. The task is delivered when one starts.`,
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
 * given, and `Budget: $<n>` when a budget was given. At most WORK_PACKET_MAX_CHARS: when it would be longer the
 * handoff is replaced by a pointer to align_handoff, then the task is clipped. align-d never runs verify_cmd.
 */
export function workPacket(db: Db, input: DispatchInput, now: number, home: string = packetHome()): string {
  const m = MISSION_ID.test(String(input.mission_id ?? "")) ? getMission(db, input.mission_id) : null;
  const task = noDashes(peerText(String(input.task ?? ""), home));
  // The title is a folder and branch name (missions.ts) or a prompt slug: names an agent can choose, so it is scrubbed
  // like the task and its brackets become round ones (unbracket), and it can never pose as one of Align's headers or
  // quote a message id (mailbox.ts quotedMessageIds) inside the packet.
  const title = m ? noDashes(oneLine(unbracket(peerScrub(m.title, home)))).slice(0, 120) : "";
  const missionLine = `Mission: ${m ? title || "untitled" : "unknown"}`;
  const tail: string[] = [];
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

// ---- background tick --------------------------------------------------------------------------------------------------

export interface DispatchTickDeps {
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
  /**
   * When given, re-pushes run in the background: dispatchTick starts them, hands their settling to `track` (align-d's
   * in-flight set, which close() waits for) and returns without waiting, so a slow push (a Claude relay of up to about
   * a minute, a `codex queue` of 20 s) never holds up the next tick's deliveries and delivery states. Each message
   * stays reserved and in flight until its own push settles, so the next tick never pushes it a second time. Without
   * it (tests, one-shot callers) the tick waits for its pushes.
   */
  track?: (settled: Promise<void>) => unknown;
}

export interface DispatchTickResult {
  /** queued dispatches whose message was handed over since the last tick */
  synced: number;
  /** deferred dispatches handed to a session that appeared */
  delivered: number;
  /** model checks that found a mismatch */
  mismatches: number;
  /** waiting tasks pushed to a target that turned idle */
  repushed: number;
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
  const pushable = [...PUSHABLE].map((h) => `'${h}'`).join(",");
  const page = stmt(db,
    `SELECT d.dispatch_id, d.mission_id, d.harness AS dispatch_harness, d.task, d.verify_cmd, d.budget_micros, d.from_harness, d.from_cwd, d.from_session_id,
            d.message_id, d.created_at, s.session_id AS target_id, s.mission_id AS target_mission, s.status AS target_status, s.last_active_at AS target_active,
            s.harness, s.idle_since FROM dispatches d
       JOIN mailbox_messages m ON m.message_id = d.message_id JOIN sessions s ON s.session_id = d.target_session_id
     WHERE d.state = 'queued' AND d.created_at > ? AND (d.created_at > ? OR (d.created_at = ? AND d.dispatch_id > ?))
       AND m.status = 'pending' AND (m.expires_at IS NULL OR m.expires_at > ?) AND s.status = 'idle' AND s.harness IN (${pushable})
       AND (d.from_session_id IS NULL OR EXISTS (SELECT 1 FROM sessions f WHERE f.session_id = d.from_session_id AND f.mission_id IS s.mission_id))
     ORDER BY d.created_at, d.dispatch_id LIMIT ${DEFERRED_PAGE}`,
  );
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
 * Steps 2 and 4 hand peer text to a session, so they run only while `deps.deliver` is not false. Never throws for one
 * bad row.
 */
export async function dispatchTick(db: Db, deps: DispatchTickDeps, now: number): Promise<DispatchTickResult> {
  const log = deps.log ?? stderrLog;
  const home = deps.home ?? packetHome();
  const on = deps.deliver !== false;
  const synced = syncDelivered(db, now);
  const delivered = on ? deliverDeferred(db, now, home, log) : 0;
  const mismatches = checkModels(db, now, log);
  const repushed = on ? await repush(db, deps, now, log) : 0;
  return { synced, delivered, mismatches, repushed };
}

/** Test seam: forget which messages were re-pushed and which pushes are running. */
export function clearDispatchMemory(): void {
  repushLog = new WeakMap();
  inFlight = new WeakMap();
}
