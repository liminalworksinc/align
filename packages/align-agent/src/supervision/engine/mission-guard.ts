// The mission guard (B4.3 step 2): what align-d checks before a tool call runs, after the pause latch and before the
// v3 gate and guardrails. In order: (0) the lock watch (D33, engine/lock-watch.ts), (1) the missionStateLive shortcut, (2)
// classifyOutbound once, (3) On a Call: a network-heavy call from a session that joins during a call pauses it, (4)
// tamper: a call that names the supervision home or a service file, (5) own command: an agent running a command that
// loosens a lock or stops Align, (6) the permanent boundaries, (7) scope modes and Mission Pass, with the strict-mode
// escape check (D35), and (8) file leases (PR 4: leaseConflict, then leaseDenial, for every file_edit item). Leases
// hold whether or not any lock is live, so the missionStateLive shortcut checks them too. Any exception denies with
// COULD_NOT_CHECK when the call was recognized as a send or a public push, or while a lock on local work is live.
// Otherwise it logs one stderr line and leaves the call unchecked (GuardResult.unchecked): the hook client then runs its
// offline check against the lock mirror, as when align-d does not answer. So a ledger whose lock tables cannot be read
// never lets a call past a lock.
//
// missionOwnCommand, lockTamperReason, mcpTamperReason (engine/guard-text.ts) and escapeCommand (engine/mode-rules.ts)
// are pure text matchers, also run by the hook clients' offline fallback (S/mission-lock.ts). They read command lines as
// text and are best effort (Known limits 7): a program that computes a path or a command at run time is not seen. The
// signed confirmation (D34) is what holds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stmt, tx, type Db } from "../db/open.ts";
import { gitCommonDirFor, resolveRepo } from "../workstream.ts";
import { knownWorkstreamId } from "./workstream-name.ts";
import { recordBlocked, findApprovedForRetry, holdRefusal, openPendingAction, releaseApprovals, takeApproval } from "./actions.ts";
import { tooTangled } from "./shell-unwrap.ts";
import { checkBoundaries, heldSendText, liveBoundaries, type BoundaryDecision, type GuardInput, type GuardSession } from "./boundaries.ts";
import { nullProofVerifier, type ProofVerifier } from "./confirm.ts";
import { CALL_PAUSE_TEXT, isNetworkHeavyCall, joinCall } from "./fleet.ts";
import { anyLiveLease, LANE_NAME, laneForPath, leaseConflict, leaseDenial, listLanes, type LaneRow } from "./lanes.ts";
import { allLiveModes, allLiveModesRead, lockedRepoKeys, lockWriteCount, writeLockMirror } from "./lock-mirror.ts";
import { lockWatchStale, reconcileLocks } from "./lock-watch.ts";
import {
  agentLaunched, atLeastAsStrict, branchUnsureText, capabilitiesOf, checkModes, cliLockDenyText, cliLockHit, effectiveRows, elsewhereDenyText, escapeCommand, escapeContextFor, laneCreateCommand, laneCreateText, laneLandHold, liveModes,
  protectedRemoteKeys, strictFindings, strictWorkDenial, unheldSend, unreadCommandDenial, mayEscape, modeVerdict, outboundCapability,
  planModeRelax, reachesRemote, REMOTE_UNKNOWN_TEXT, remoteReach, strictLaunchText, strictLocalRow, strictSteerText, supervisorSteerCommand, UNPLACED_WRITE_TEXT, writesElsewhere, writtenPaths, type Capability, type ModeRow,
  type Targets,
} from "./modes.ts";
import type { ToolItem } from "./normalize.ts";
import { classifyOutbound, type OutboundCall } from "./outbound.ts";
import { sendEnv } from "./send-env.ts";
import { scriptSendText, sealCalls, UNREAD_SEND_TEXT } from "./send-seal.ts";
import { missionForFolder, MISSION_ID } from "./missions.ts";
import { PENDING_TTL_MS } from "./mc-thresholds.ts";
import { literalTarget, stateOwnCommand } from "./own-args.ts";
import { cancelNeedsKey, type WatchRow } from "./watches.ts";
import {
  alignModeRequestsInfo, approvalsTamperReason, lockTamperReason, mcpApprovalsTamperReason, mcpTamperReason, missionOwnCommand, ownCommandText, type TamperContext,
} from "./guard-text.ts";

export { escapeCommand } from "./modes.ts";
export { alignModeRequests, lockTamperReason, mcpTamperReason, missionOwnCommand, ownCommandText, type AlignModeRequest, type TamperContext } from "./guard-text.ts";

/** Why a call was refused, for exec_events.error_summary (record("denied", label)). */
export type GuardLayer = "call" | "tamper" | "own_command" | "boundary" | "mode" | "lease" | "error";
export const GUARD_LAYER_LABELS: Readonly<Record<GuardLayer, string>> = Object.freeze({
  call: "on a call",
  tamper: "lock tamper",
  own_command: "own command",
  boundary: "boundary",
  mode: "scope mode",
  lease: "file lease",
  error: "could not check",
});

export interface GuardResult {
  readonly decision: "allow" | "deny";
  readonly reason: string | null;
  readonly layer: GuardLayer | null;
  readonly action_id: string | null;
  /**
   * On an allow: the external_actions ids whose single-use approvals this call took (a boundary's and a gated mode's).
   * A caller that refuses the call after all (the v3 gate, a guardrail) or cannot deliver the answer gives them back
   * with releaseGuardApprovals.
   */
  readonly taken?: readonly string[];
  /**
   * On an allow: the guard failed and did not decide. The caller must not say it checked the call: the hook client's
   * offline check (mission-lock.ts) decides then.
   */
  readonly unchecked?: true;
}

/** The deny text when the guard itself failed on a call it recognized as a send or a public push. */
export const COULD_NOT_CHECK = "Align could not check this call against the locks the person set, so it was not run. Try again; if it keeps failing, ask the person.";

/** Told when a call holds more than Align reads in one call (shell-unwrap.ts tooTangled) while a lock is set. */
export const TOO_MUCH_IN_ONE_CALL_TEXT =
  "Align: this call holds more commands, brace lists or open brackets than Align reads in one call (2,000 commands), and a lock is set, so it was not run. Split it into smaller calls.";

/** The steps checkMission runs, named for GuardWhere.probe. */
export type GuardStep = "state" | "classify" | "call" | "tamper" | "own_command" | "boundaries" | "modes" | "leases";

/** What checkMission reads from its surroundings. Defaults: this process. */
export interface GuardWhere {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** The variables around the agent's shell that change where a send goes, as the hook client names them (send-env.ts). Default: those in `env`. */
  readonly sendEnv?: Readonly<Record<string, string>>;
  /** align-d's own process id: `kill <pid>` of it is an own command. Default process.pid. */
  readonly pid?: number | null;
  /** Where the one stderr line about a guard failure goes. */
  readonly log?: (line: string) => void;
  /** Test seam: called before each step; a test makes it throw to exercise the failure rule. */
  readonly probe?: (step: GuardStep) => void;
}

const ALLOW: GuardResult = Object.freeze({ decision: "allow", reason: null, layer: null, action_id: null });
const deny = (reason: string, layer: GuardLayer, action_id: string | null = null): GuardResult => ({ decision: "deny", reason, layer, action_id });

// ---- Verifier ------------------------------------------------------------------------------------------------------

let currentVerifier: ProofVerifier = nullProofVerifier();
let configured = false;

/**
 * The verifier the guard checks proofs with: align-d sets its own (v3ProofVerifier of its home, pinned to the key it
 * saw first by the lock watch, D33) when it starts. The default accepts nothing, which fails safe: an approval never verifies and a relaxed row counts
 * as not relaxed. Passing null restores the default.
 */
export function setGuardVerifier(v: ProofVerifier | null): void {
  currentVerifier = v ?? nullProofVerifier();
  configured = v !== null && v !== undefined;
  liveCache = new WeakMap();
}

export function guardVerifier(): ProofVerifier {
  return currentVerifier;
}

/** The verifier align-d set with setGuardVerifier, or null in a process where none was set (the CLI, a test). */
export function configuredGuardVerifier(): ProofVerifier | null {
  return configured ? currentVerifier : null;
}

// ---- Shortcut ------------------------------------------------------------------------------------------------------

/** The live state is read again at least this often, so a row that reaches its end time stops counting. */
const LIVE_CACHE_MS = 30_000;

interface LiveEntry {
  readonly key: string;
  readonly verifier: ProofVerifier;
  readonly live: boolean;
  /** Valid for times in [at, until): before `at` a row that has ended since may still have held. */
  readonly at: number;
  readonly until: number;
}
let liveCache = new WeakMap<Db, LiveEntry>();

interface StateRow {
  v: number;
  m: number | null;
  mn: number;
  b: number | null;
  bn: number;
  c: number | null;
  /** 1 while pause-all holds a session (paused, origin fleet_all). */
  fa: number;
}

/**
 * One statement per hook call: the data version, each lock table's size and largest rowid, the call state, and whether
 * pause-all holds a session (a few paused rows through sessions_by_status).
 */
function stateRow(db: Db): StateRow {
  return stmt(db,
    `SELECT (SELECT data_version FROM pragma_data_version) AS v, (SELECT MAX(rowid) FROM scope_modes) AS m, (SELECT COUNT(*) FROM scope_modes) AS mn,
       (SELECT MAX(rowid) FROM permanent_boundaries) AS b, (SELECT COUNT(*) FROM permanent_boundaries) AS bn, (SELECT on_a_call FROM fleet_state WHERE id = 1) AS c,
       EXISTS (SELECT 1 FROM sessions WHERE status = 'paused' AND pause_origin = 'fleet_all') AS fa`,
  ).get() as unknown as StateRow;
}

function liveFor(db: Db, state: StateRow, now: number, verifier: ProofVerifier): boolean {
  const key = `${state.v}:${state.m ?? 0}:${state.mn}:${state.b ?? 0}:${state.bn}:${lockWriteCount()}`;
  const hit = liveCache.get(db);
  if (hit && hit.key === key && hit.verifier === verifier && now >= hit.at && now < hit.until) return hit.live;
  let until = now + LIVE_CACHE_MS;
  const boundaries = liveBoundaries(db, verifier, now);
  const modes = allLiveModes(db, verifier, now);
  for (const r of [...boundaries, ...modes]) if (r.expires_at !== null && r.expires_at > now) until = Math.min(until, r.expires_at);
  const live = boundaries.length > 0 || modes.some((r) => r.mode !== "unrestricted");
  liveCache.set(db, { key, verifier, live, at: now, until });
  return live;
}

/**
 * Whether any lock is live: a scope mode stricter than unrestricted or a boundary in force (both verified on read).
 * Cached per connection on PRAGMA data_version (other connections' commits), the largest rowid of the lock tables and
 * this process's lock write count (its own commits), and the next end time. Read-only, so the CLI can call it on a
 * read-only open (task 15a).
 */
export function missionStateLive(db: Db, now: number, verifier: ProofVerifier = currentVerifier): boolean {
  return liveFor(db, stateRow(db), now, verifier);
}

/**
 * missionStateLive, or a person-level hold the guard also treats as a lock (B4.3 steps 4 and 5): On a Call, or a
 * session paused by pause-all (only a signed `fleet call off` or `fleet resume-all` ends them, D34). The CLI's
 * confirmation before uninstall, rollback-legacy and an install that changes the recorded one reads this. Read-only.
 */
export function missionLockOrHoldLive(db: Db, now: number, verifier: ProofVerifier = currentVerifier): boolean {
  const state = stateRow(db);
  return Number(state.c) === 1 || Number(state.fa) === 1 || liveFor(db, state, now, verifier);
}

// ---- The guard -----------------------------------------------------------------------------------------------------

/** A session as checkMission reads it; `repo_key` is filled from gitCommonDirFor when absent (D35). */
export type GuardSessionInput = Omit<GuardSession, "repo_key"> & { readonly repo_key?: string | null };

let loggedFailure = false;

function userHomeOf(env: NodeJS.ProcessEnv | undefined): string | null {
  const h = env?.HOME ?? env?.USERPROFILE;
  if (typeof h === "string" && h) return h;
  try {
    return os.homedir() || null;
  } catch {
    return null;
  }
}

/**
 * The repository key of a folder (gitCommonDirFor), or null outside a repository. Throws when a `.git` is there and
 * cannot be read: a lock on that repository may hold here, so the guard's failure rule applies.
 */
function commonDir(dir: string | null, now: number): string | null {
  if (!dir) return null;
  const key = gitCommonDirFor(dir, now);
  for (let at = path.resolve(dir), up = ""; key === null && at !== up; up = at, at = path.dirname(at)) {
    const dotgit = path.join(at, ".git");
    const st = statOrGone(dotgit);
    if (st?.isFile()) fs.readFileSync(dotgit);
    if (st) break;
  }
  return key;
}

/** The file's details, or undefined when it is not there; any other fault throws. */
function statOrGone(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file, { throwIfNoEntry: false });
  } catch (err) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"].includes(String((err as NodeJS.ErrnoException)?.code))) return undefined;
    throw err;
  }
}

/** The boundary layer's verdict as a block label for recordBlocked: `secret`, `local_path`, `term`, `em_dash`, ... */
function recordRefusal(db: Db, input: GuardInput, session: GuardSession, b: BoundaryDecision, now: number): void {
  if (!b.blocked) return;
  try {
    recordBlocked(db, { session_id: input.session_id, harness: input.harness, mission_id: session.mission_id, call_id: input.call_id, call: b.blocked.call, reason_label: b.blocked.label }, now);
  } catch {
    /* The ledger row is a record of the refusal; the refusal stands without it. */
  }
}

/**
 * The label of an `align mode design-only|draft-only|gated ...` in this command that would loosen a lock where it
 * points (planModeRelax returns a plan: the new mode is not as strict as a row there in every capability), or null.
 * The target is read as the CLI reads it: --scope repo (the default) is the repository at --target or the folder the
 * command runs in (the call's cwd moved by any `cd` before it), --scope mission is --target or the mission of the folder
 * the command runs in (missionForFolder, as locks-cli.ts modeTarget; the session's mission when Align finds none or was
 * given no folder), --scope session is --target. A repository Align cannot place (a `cd` to a variable, or one that may
 * not have run or may not have moved the shell, alignModeRequests) is compared with every repository lock, and so is a
 * folder it placed that is not in a repository (a `cd` that failed leaves the command where it was); a mission request
 * Align cannot place is compared with every mission lock. Any other target Align cannot read is left to the CLI, which
 * asks for the person's key when it loosens.
 */
function loosensMode(db: Db, verifier: ProofVerifier, cmd: string, cwd: string | null, mission_id: string | null, userHome: string | null, now: number): string | null {
  if (!/\balign|\bcli\.[cm]?[jt]s\b/.test(cmd) || !/\bmode\b/.test(cmd)) return null;
  const read = alignModeRequestsInfo(cmd, cwd, userHome);
  // Too many requests to read them all: a later one may loosen a lock, so while any mode lock holds it counts as one.
  if (read.truncated && allLiveModes(db, verifier, now).length) return "align mode";
  for (const r of read.requests) {
    let target: string | null;
    const wanted = { mode: r.mode, allow_docs: r.allow_docs ? 1 : 0, protect_main: r.protect_main ? 1 : 0 } as const;
    const looserThanAny = (scope: ModeRow["scope"]) => allLiveModes(db, verifier, now).some((m) => m.scope === scope && !atLeastAsStrict(wanted, m));
    const looserThanAnyRepoLock = () => looserThanAny("repo");
    if (r.scope === "repo" && !r.placed && (r.target === null || !path.isAbsolute(r.target))) {
      if (looserThanAnyRepoLock()) return `align mode ${r.word}`;
      continue;
    }
    if (r.scope === "mission" && r.target === null && !r.placed) {
      if (looserThanAny("mission")) return `align mode ${r.word}`;
      continue;
    }
    if (r.scope === "repo") target = r.target !== null ? (r.dir ? path.resolve(r.dir, r.target) : r.target) : r.dir;
    else if (r.scope === "mission") target = r.target ?? (r.dir !== null ? folderMission(db, r.dir, now) : null) ?? mission_id;
    else target = r.target;
    if (!target) continue;
    try {
      if (planModeRelax(db, verifier, { scope: r.scope, target_id: target }, r.mode, { allow_docs: r.allow_docs, protect_main: r.protect_main, expires_at: null }, now)) {
        return `align mode ${r.word}`;
      }
    } catch {
      // A target Align cannot resolve (a repository target not in a repository) or read: compared with every lock of
      // its scope.
      if (looserThanAny(r.scope)) return `align mode ${r.word}`;
    }
  }
  return null;
}

/** How many live lanes signedByState reads for one lane landing; past it the landing counts as held (fail closed). */
const LAND_LANES_MAX = 50;

/** A folder and its realpath when that differs (the CLI reads its folder as a realpath; a hook's cwd may not be one). */
function folderForms(dir: string): string[] {
  const out = [path.resolve(dir)];
  try {
    const real = fs.realpathSync.native(dir);
    if (!out.includes(real)) out.push(real);
  } catch {
    /* gone or synthetic: the folder as given */
  }
  return out;
}

/**
 * The live lanes an `align lane land` that names no lane literally would land, read as lane-cli.ts landCommand reads
 * them (F1-40): with no name, the lane whose worktree holds the folder it runs in (laneForPath); with --all, the live
 * lanes of the repository it runs in (gitCommonDirFor). `cwd` null (no folder, or a call that may run the command
 * elsewhere: a `cd`, `env -C`) or a target that is not literal reads every live lane (fail closed).
 */
function landingLanes(db: Db, s: { id: string }, args: readonly string[], cwd: string | null, platform: NodeJS.Platform, now: number): LaneRow[] {
  const live = () => listLanes(db, { live_only: true });
  if (literalTarget(s.id) && LANE_NAME.test(s.id)) return live().filter((l) => l.lane_id === `ln_${s.id}`);
  const all = args.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === "all");
  if (cwd === null || (s.id !== "" && !all)) return live();
  const forms = folderForms(cwd);
  if (!all) {
    for (const f of forms) {
      const lane = laneForPath(db, f, platform);
      if (lane) return [lane];
    }
    return [];
  }
  const roots = new Set<string>();
  for (const f of forms) {
    const common = gitCommonDirFor(f, now);
    if (common) roots.add(path.dirname(common));
  }
  return [...roots].flatMap((root) => listLanes(db, { repo_root: root, live_only: true }));
}

/**
 * The label of an `align` command (the words after `align`) that opens the person's approval window only in some
 * states (own-args.ts stateOwnCommand), when the ledger shows it would open it now, or null (R2-43): a failover whose
 * mission's newest stop was answered with Hold (mission-cli.ts failoverNow asks for the key to change it), a watch a
 * person set or a lease (watches.ts cancelNeedsKey, D46), a session the budget breaker paused (cli.ts budgetResume),
 * a lane whose landing a lock holds (modes.ts laneLandHold, read from the call's folder as lane-cli.ts reads it from
 * its own; R3-45), of the lanes that landing would land (landingLanes, F1-40). A target that is not a literal id (own-args.ts literalTarget: a variable, a substitution, a glob)
 * counts when any target would (R3-63). A ledger read that fails ends the guard: its failure rule decides.
 */
function signedByState(db: Db, verifier: ProofVerifier, args: readonly string[], cwd: string | null, platform: NodeJS.Platform, now: number): string | null {
  const s = stateOwnCommand(args);
  if (!s) return null;
  if (s.kind === "lane_land") {
    const lanes = landingLanes(db, s, args, cwd, platform, now);
    if (lanes.length > LAND_LANES_MAX) return "align lane land";
    return lanes.some((l) => laneLandHold(db, l, cwd, now, verifier) !== null) ? "align lane land" : null;
  }
  if (s.kind === "failover") {
    const since = now - PENDING_TTL_MS;
    const held = MISSION_ID.test(s.id)
      ? (stmt(db, "SELECT status FROM failovers WHERE mission_id = ? AND created_at > ? ORDER BY created_at DESC, failover_id DESC LIMIT 1").get(s.id, since) as { status: string } | undefined)?.status === "held"
      : !!stmt(db, "SELECT 1 AS x FROM failovers WHERE status = 'held' AND created_at > ? LIMIT 1").get(since);
    return held ? "align mission failover" : null;
  }
  if (s.kind === "watch_cancel") {
    const rows = (/^wt_[a-f0-9]{16}$/.test(s.id)
      ? stmt(db, "SELECT created_by, status, expires_at FROM watches WHERE watch_id = ?").all(s.id)
      : stmt(db, "SELECT created_by, status, expires_at FROM watches WHERE status = 'active' AND expires_at > ?").all(now)) as Pick<WatchRow, "created_by" | "status" | "expires_at">[];
    return rows.some((r) => cancelNeedsKey(r, now)) ? "align watch cancel" : null;
  }
  const paused = literalTarget(s.id)
    ? stmt(db, "SELECT 1 AS x FROM sessions WHERE session_id = ? AND status = 'paused' AND pause_origin = 'breaker'").get(s.id)
    : stmt(db, "SELECT 1 AS x FROM sessions WHERE status = 'paused' AND pause_origin = 'breaker' LIMIT 1").get();
  return paused ? "align supervise control" : null;
}

/** The mission `align mode --scope mission` with no --target names from `folder` (locks-cli.ts modeTarget), or null. */
function folderMission(db: Db, folder: string, now: number): string | null {
  return missionForFolder(db, folder, now)?.mission_id ?? null;
}

/** The outbound calls of this check as an approval binds them (sealCalls); `dry` adds the pushes that only try. */
type Sealed = (dry?: boolean) => readonly OutboundCall[];

/** The capabilities a gated mode sends to the person, and the outbound class that names each. */
const APPROVE_CLASSES: readonly (readonly [Capability, OutboundCall["class"]])[] = [["send", "send"], ["push", "public_push"], ["draft", "draft"]];

/**
 * Hold or let through the calls a gated scope mode sends to the person (B4.3 step 7): every send, push or draft the
 * call makes whose payload the boundary layer did not already take an approval for (`settled`, by payload_sha256,
 * never by class) takes an approval (all or none, verified on read, single use) or is held with openPendingAction, and
 * the call is denied with the held-send text. The call is let through without a new approval only when every send,
 * push and draft in it was settled. When a capability that asks for approval has no call the outbound reader named for
 * it (a `git push` in a form the reader does not read, such as an abbreviated option), the call is refused with how to
 * write it (send-seal.ts UNREAD_SEND_TEXT): the person could not be shown what goes out. `sealed` gives the calls as
 * an approval binds them (sealCalls): the files a send reads and where it goes as well as the command. A call
 * that makes several sends is refused there, so one approval lets one send out.
 */
function settleModeApproval(
  db: Db, verifier: ProofVerifier, input: GuardInput, session: GuardSession, sealed: Sealed, caps: ReadonlySet<Capability>,
  settled: ReadonlySet<string>, reason: string, now: number, platform: NodeJS.Platform,
): GuardResult {
  let readable = sealed();
  const missing = (): boolean => !readable.length || APPROVE_CLASSES.some(([cap, cls]) => caps.has(cap) && !readable.some((c) => c.class === cls));
  // `git push --dry-run` sends nothing, but it runs hooks and contacts the remote: the mode asks about it as a push.
  if (missing()) readable = sealed(true);
  const unread = missing();
  if (unread) return deny(UNREAD_SEND_TEXT, "mode");
  const calls = readable.filter((c) => !settled.has(c.payload_sha256));
  if (!calls.length) return ALLOW;
  // A send Align cannot show in full (recipients cut to fit, text or a destination only known when it runs) is not held,
  // and no approval is spent on it.
  const unshown = calls.map((c) => holdRefusal(c)).find((t) => t !== null);
  if (unshown) return deny(unshown, "mode");
  const sid = input.session_id;
  let need = calls.filter((c) => findApprovedForRetry(db, { session_id: sid, payload_sha256: c.payload_sha256 }, now) === null);
  if (!need.length) {
    const taken: string[] = [];
    try {
      tx(db, () => {
        for (const c of calls) {
          const id = takeApproval(db, verifier, sid, c.payload_sha256, input.call_id ?? null, now);
          if (!id) throw new Error("approval did not verify");
          taken.push(id);
        }
      });
      return { decision: "allow", reason: null, layer: null, action_id: taken[0] ?? null, taken };
    } catch {
      need = calls;
    }
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const c of need) {
    if (seen.has(c.payload_sha256)) continue;
    seen.add(c.payload_sha256);
    const row = openPendingAction(db, {
      session_id: sid, harness: input.harness, mission_id: session.mission_id, call_id: input.call_id ?? null, call: c,
      checks: [{ check: "scope_mode", result: "needs_approval" }],
      reason: `Held by a lock: ${reason.replace(/^Align: /, "")}`,
    }, now, platform);
    ids.push(row.action_id);
  }
  return deny(heldSendText(ids, "send", platform), "mode", ids[0] ?? null);
}

/**
 * Give back the approvals a guard answer took (GuardResult.taken), for a call refused after all by a later check or
 * whose answer never reached the client. Best effort; returns how many were given back.
 */
export function releaseGuardApprovals(db: Db, result: GuardResult | null | undefined, now: number): number {
  const taken = result?.decision === "allow" ? result.taken ?? [] : [];
  if (!taken.length) return 0;
  try {
    return releaseApprovals(db, taken, now);
  } catch {
    return 0;
  }
}

/** Give back the approvals the boundary layer took for a call that was refused after all. Best effort. */
function giveBack(db: Db, taken: readonly string[], now: number): void {
  if (!taken.length) return;
  try {
    releaseApprovals(db, taken, now);
  } catch {
    /* The approvals stay spent; the person approves the send again. */
  }
}

/** approvalsTamperReason over a call's items and MCP arguments, or null. */
function approvalsTamper(input: GuardInput, home: string, userHome: string | null, platform: NodeJS.Platform): string | null {
  const items: readonly ToolItem[] = Array.isArray(input.items) ? input.items : [];
  const ctx: TamperContext = { home, cwd: input.cwd, userHome, platform };
  for (const it of items) {
    const t = approvalsTamperReason(it, ctx);
    if (t) return t;
  }
  return items.some((it) => it.kind === "mcp") ? mcpApprovalsTamperReason(input.tool_name, input.tool_input, ctx) : null;
}

/** Whether a repo, workstream or mission lock row is set anywhere and not past its end (unverified; a cheap gate). */
function placeLocksSet(db: Db, now: number): boolean {
  return stmt(db, "SELECT 1 FROM scope_modes WHERE scope IN ('repo', 'workstream', 'mission') AND active IN (0, 1) AND (expires_at IS NULL OR expires_at > ?) LIMIT 1").get(now) !== undefined;
}

/** Told when a call writes in more folders than Align places while a repository lock is set (writesElsewhere). */
export const TOO_MANY_WRITE_FOLDERS_TEXT =
  "Align: this call writes in more folders than Align checks at once, and a lock is set on a repository, so it was not run. Write in fewer folders per call.";

/**
 * The refusal for a call that writes into another repository whose lock refuses those writes, or null. A repo lock
 * names a repository, not the sessions standing in it: an edit, a file a shell command writes, or a git command run
 * there (by `cd` or `git -C`) is checked against that repository's repo and workstream rows and its mission's rows,
 * besides the caller's own. The capabilities checked there are only the writes that land there.
 */
function elsewhereDenial(
  db: Db, verifier: ProofVerifier, session: GuardSession, writes: readonly { folder: string; cap: Capability; tree?: boolean; carry?: boolean }[], unplaced: ReadonlySet<Capability>, now: number,
  callCaps: ReadonlySet<Capability> | null = null,
): string | null {
  // A push, commit or destructive command in a folder Align cannot place may land in any repository: refused while a
  // lock on a repository, workstream or mission would refuse it there (CapabilityContext.onUnplaced).
  if (unplaced.size) {
    const read = allLiveModesRead(db, verifier, now);
    if (read.truncated) return UNPLACED_WRITE_TEXT;
    if (read.rows.some((r) => r.scope !== "session" && r.mode !== "unrestricted" && modeVerdict(r, unplaced, false).decision !== "allow")) return UNPLACED_WRITE_TEXT;
  }
  if (!writes.length) return null;
  // A deletion or move of a folder at or above a locked repository (a tree write) writes that repository too.
  // A repository moved or linked to a new name in the call is checked against every capability of the call (R2-19).
  const read = writesElsewhere(writes, session.repo_key ?? null, now, () => lockedRepoKeys(db, verifier, now), callCaps);
  if (read.truncated) return TOO_MANY_WRITE_FOLDERS_TEXT;
  for (const place of read.places) {
    const repo = resolveRepo(place.folder, now);
    const t: Targets = { session_id: null, mission_id: folderMission(db, place.folder, now), workstream_id: repo.repo_root ? knownWorkstreamId(db, repo.repo_root, repo.git_branch) : null, repo_root: repo.repo_root, repo_key: place.key };
    const v = checkModes(db, verifier, t, place.caps, now);
    // A write there is never held for approval (no gated cell holds a local write); anything but allow is refused.
    if (v.decision !== "allow" && v.row && v.capability) return elsewhereDenyText(v.row, v.capability, v.pass === true, repo.repo_root ?? place.folder);
    if (v.decision !== "allow") return v.reason ?? COULD_NOT_CHECK;
  }
  return null;
}

/**
 * D49: a push or pull request from any folder (a copy of a locked repository included) that reaches the origin remote
 * of a repository under a live repo-scoped design_only or draft_only row is checked against that repository's rules
 * (remoteReach, reachesRemote), and refused with the text naming it. One whose remote Align cannot read is refused with
 * REMOTE_UNKNOWN_TEXT while such a lock would refuse it. Null when nothing applies; reads files only.
 */
function remoteLockDenial(db: Db, verifier: ProofVerifier, outbound: readonly OutboundCall[], userHome: string | null, now: number): string | null {
  if (!outbound.length) return null;
  const locks = allLiveModesRead(db, verifier, now).rows.filter((r) => r.scope === "repo" && (r.mode === "design_only" || r.mode === "draft_only"));
  if (!locks.length) return null;
  const calls = outbound.flatMap((c) => {
    const reach = remoteReach(c, userHome);
    return reach ? [{ cap: outboundCapability(c), reach }] : [];
  });
  if (!calls.length) return null;
  for (const row of locks) {
    const key = row.target_id;
    const locked = { keys: protectedRemoteKeys(row, userHome), common_dir: key };
    const caps = new Set<Capability>();
    const unknownCaps = new Set<Capability>();
    for (const { cap, reach } of calls) {
      // A remote Align cannot read is held while the locked repository has an origin it may reach; a push to a local
      // path in the locked repository is compared whether or not it has one (F1-20).
      if (reach.unknown) {
        if (locked.keys.length) unknownCaps.add(cap);
      } else if (reachesRemote(reach, locked)) caps.add(cap);
    }
    if (!caps.size && !unknownCaps.size) continue;
    const root = path.basename(key) === ".git" ? path.dirname(key) : key;
    const repo = resolveRepo(root, now);
    const t: Targets = { session_id: null, mission_id: folderMission(db, root, now), workstream_id: repo.repo_root ? knownWorkstreamId(db, repo.repo_root, repo.git_branch) : null, repo_root: repo.repo_root ?? root, repo_key: key };
    if (caps.size) {
      const v = checkModes(db, verifier, t, caps, now);
      if (v.decision !== "allow" && v.row && v.capability) return elsewhereDenyText(v.row, v.capability, v.pass === true, repo.repo_root ?? root);
      if (v.decision !== "allow") return v.reason ?? COULD_NOT_CHECK;
    }
    if (unknownCaps.size && checkModes(db, verifier, t, unknownCaps, now).decision !== "allow") return REMOTE_UNKNOWN_TEXT;
  }
  return null;
}

/**
 * The refusal for what the scripts, package scripts, make targets and aliases a command runs do (strictFindings), or
 * null: under design only or draft only, here or on a repository the call reaches, and under a gated mode for a push or
 * send found there, which cannot be held because the script can change after the approval. Runs last, on calls
 * everything else allows.
 */
function followedDenial(
  db: Db, verifier: ProofVerifier, input: GuardInput, session: GuardSession, items: readonly ToolItem[], modeRows: readonly ModeRow[], outbound: readonly OutboundCall[], userHome: string | null, now: number, platform: NodeJS.Platform,
): string | null {
  const isStrict = (r: ModeRow) => r.mode === "design_only" || r.mode === "draft_only";
  const here = modeRows.some(isStrict);
  const gated = modeRows.some((r) => r.mode === "gated");
  const elsewhere = placeLocksSet(db, now) && allLiveModesRead(db, verifier, now).rows.some((r) => r.scope !== "session" && isStrict(r));
  if (!here && !elsewhere && !gated) return null;
  const findings = strictFindings(items, { git_branch: session.git_branch, cwd: input.cwd, repo_root: session.repo_root, home: userHome, platform, tool_name: input.tool_name },
    (command, cwd) => classifyOutbound({ ...input, tool_name: "Bash", tool_input: { command }, items: [{ kind: "shell", target: command }], cwd }, userHome));
  if (!findings.length) return null;
  const own = here ? strictWorkDenial(modeRows, findings, platform === "win32") : null;
  if (own) return own;
  if (gated) {
    const t: Targets = { session_id: session.session_id, mission_id: session.mission_id, workstream_id: session.workstream_id, repo_root: session.repo_root, repo_key: session.repo_key ?? null };
    // A dry run pushes nothing, but the mode asks about it, so it counts as a push the reader has a call for.
    const read = outbound.length ? outbound : classifyOutbound(input, userHome, true);
    const hit = unheldSend(findings, read, (caps) => checkModes(db, verifier, t, caps, now).decision !== "allow");
    if (hit) return hit.via === null ? UNREAD_SEND_TEXT : scriptSendText(hit.via);
  }
  if (!elsewhere) return null;
  // A remote only the script knows is not a reason to refuse it in a folder no lock covers.
  const calls = findings.flatMap((f) => f.calls).filter((c) => remoteReach(c, userHome)?.unknown === false);
  return elsewhereDenial(db, verifier, session, findings.flatMap((f) => f.writes), new Set(), now) ?? remoteLockDenial(db, verifier, calls, userHome, now);
}

/** Step 7: the scope modes and Mission Pass, with the strict-mode escape check (D35). Null when no mode applies. */
function modeLayer(
  db: Db, verifier: ProofVerifier, input: GuardInput, session: GuardSession, items: readonly ToolItem[], outbound: readonly OutboundCall[], sealed: Sealed, settled: ReadonlySet<string>,
  userHome: string | null, now: number, platform: NodeJS.Platform,
): GuardResult | null {
  const t: Targets = { session_id: session.session_id, mission_id: session.mission_id, workstream_id: session.workstream_id, repo_root: session.repo_root, repo_key: session.repo_key ?? null };
  const modeRows: ModeRow[] = effectiveRows(liveModes(db, verifier, t, now), () => true);
  // A lock on another repository holds for writes into it from here (elsewhereDenial).
  const elsewhere = placeLocksSet(db, now);
  if (!modeRows.length && !elsewhere) return null;
  const writes: { folder: string; cap: Capability; tree?: boolean; carry?: boolean }[] = [];
  const unplaced = new Set<Capability>();
  let missed: string | null = null;
  const caps = capabilitiesOf(items, outbound, {
    git_branch: session.git_branch, cwd: input.cwd, repo_root: session.repo_root, home: userHome, platform, tool_name: input.tool_name,
    onWrite: elsewhere ? (folder, cap, tree, carry) => writes.push({ folder, cap, tree: tree === true, carry: carry === true }) : null,
    onUnread: part => { missed ??= part; },
    onUnplaced: cap => { missed ??= "unplaced write"; if (elsewhere) unplaced.add(cap); },
  });
  const unread = () => unreadCommandDenial(items, modeRows,
    () => elsewhere ? allLiveModesRead(db, verifier, now).rows : [], input.cwd, userHome, now, missed);
  if (!modeRows.length) {
    const other = elsewhereDenial(db, verifier, session, writes, unplaced, now, caps) ?? remoteLockDenial(db, verifier, outbound, userHome, now) ?? unread()
      ?? followedDenial(db, verifier, input, session, items, modeRows, outbound, userHome, now, platform);
    return other ? deny(other, "mode") : null;
  }
  // Any active non-unrestricted scope mode blocks CLI hook-bypass and permission-escalation flags even before a
  // separate permanent boundary row is added.
  const activeLock = modeRows.find((r) => r.mode === "design_only")
    ?? modeRows.find((r) => r.mode === "draft_only")
    ?? modeRows.find((r) => r.mode !== "unrestricted");
  if (activeLock) {
    let cliCtx: { cwd: string | null; repo_root: string | null; home: string | null; platform: NodeJS.Platform } | null = null;
    for (const it of items) {
      if ((it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string") continue;
      const hit = cliLockHit(it.target, (cliCtx ??= { cwd: input.cwd, repo_root: session.repo_root, home: userHome, platform }));
      if (hit) return deny(cliLockDenyText(activeLock, hit), "mode");
    }
  }
  const strict = modeRows.find((r) => r.mode === "design_only") ?? modeRows.find((r) => r.mode === "draft_only");
  // A session or workstream lock does not follow work into another session: starting another coding agent from the
  // shell is the same hand-off align_delegate refuses (D35), and so is making a lane for other sessions to work in
  // (PR 4 task 7a; the CLI's own check, laneCreateRefusal, cannot always tell which session runs it), and steering or
  // waking another session through the supervisor channel (`align supervise steer|wake`, D50).
  const local = strictLocalRow(modeRows);
  if (local) {
    for (const it of items) {
      if ((it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string") continue;
      const program = agentLaunched(it.target);
      if (program) return deny(strictLaunchText(local.mode, program), "mode");
      if (laneCreateCommand(it.target)) return deny(laneCreateText(local.mode, true), "mode");
      const steerSub = supervisorSteerCommand(it.target);
      if (steerSub) return deny(strictSteerText(local.mode, steerSub), "mode");
    }
  }
  if (strict) {
    let ctx: ReturnType<typeof escapeContextFor> | null = null;
    for (const it of items) {
      // Only a `worktree add` or a `clone` can carry work out: other git commands never read the repository's worktrees.
      if ((it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string" || !mayEscape(it.target)) continue;
      ctx ??= escapeContextFor(strict.mode, input.cwd, session.repo_root, now, platform);
      const e = escapeCommand(it.target, ctx);
      if (e) return deny(e, "mode");
    }
  }
  const v = checkModes(db, verifier, t, caps, now);
  if (v.decision === "deny") {
    // A commit refused only because Align could not tell its folder or branch (`source <(fnm env) && git commit`) is
    // told so, not that it commits to a protected branch (F1-57): the call is read again with such a branch unprotected.
    const unsure = v.capability === "git_main" && v.reason !== null && !capabilitiesOf(items, outbound, {
      git_branch: session.git_branch, cwd: input.cwd, repo_root: session.repo_root, home: userHome, platform, tool_name: input.tool_name, unsureBranchFree: true,
    }).has("git_main");
    return deny(unsure ? branchUnsureText(v.reason!) : (v.reason ?? COULD_NOT_CHECK), "mode");
  }
  // Before any hold: an approval of this call must not carry a write another repository's lock refuses, nor a push
  // or pull request to a locked repository's remote (D49).
  const other = elsewhereDenial(db, verifier, session, writes, unplaced, now, caps) ?? (elsewhere ? remoteLockDenial(db, verifier, outbound, userHome, now) : null);
  if (other) return deny(other, "mode");
  const unknown = unread() ?? followedDenial(db, verifier, input, session, items, modeRows, outbound, userHome, now, platform);
  if (unknown) return deny(unknown, "mode");
  if (v.decision === "approve") return settleModeApproval(db, verifier, input, session, sealed, caps, settled, v.reason ?? "this call needs the person's approval", now, platform);
  return null;
}

/**
 * Step 8 (PR 4): file leases. Every file_edit item of the call (an edit tool's file, a file a redirection, tee or sed -i
 * writes) is checked with leaseConflict, and so is every path a shell or git command writes, deletes or moves
 * (writtenPaths, the mode layer's reader: rm, mv, cp, touch, patch, find -delete, a formatter's files, git rm, git mv,
 * git checkout and git restore of paths, git clean; a path that goes as a whole, such as `rm -r src`, is checked
 * against every lease under it; R1-27). The first file another live lane leases refuses the call with the B7 text
 * (leaseDenial). A path Align cannot name (a variable, the files a diff names) is not checked: leases are cooperative.
 * Null without any query when the call edits no file. Runs with or without a live lock: a lease is not a lock.
 */
function leaseLayer(db: Db, input: GuardInput, items: readonly ToolItem[], platform: NodeJS.Platform, userHome: string | null): GuardResult | null {
  for (const it of items) {
    if (it.kind !== "file_edit" || typeof it.target !== "string" || it.target === "") continue;
    const c = leaseConflict(db, { cwd: input.cwd ?? null, target: it.target, session_id: input.session_id }, platform);
    if (c) return deny(leaseDenial(c), "lease");
  }
  if (!items.some((it) => (it.kind === "shell" || it.kind === "git") && typeof it.target === "string") || !anyLiveLease(db, platform)) return null;
  const cwd = input.cwd ?? null;
  for (const w of writtenPaths(items, { git_branch: null, cwd, repo_root: null, home: userHome, platform })) {
    const c = leaseConflict(db, { cwd, target: w.path, session_id: input.session_id, tree: w.tree }, platform);
    if (c) return deny(leaseDenial(c), "lease");
  }
  return null;
}

/**
 * Check one tool call against the locks (B4.3 step 2). `input.items` is the handler's toolItems list (Codex code-mode
 * scripts expanded); `verifier` is guardVerifier() in align-d. Returns allow, or deny with the text for the agent and
 * the layer that refused. Writes: joinCall and the mirror for a late joiner, a held or approved external action, and
 * a blocked row (recordBlocked) for a call a boundary refused outright.
 */
export function checkMission(
  db: Db, home: string, verifier: ProofVerifier, input: GuardInput, sessionIn: GuardSessionInput, now: number, where: GuardWhere = {},
): GuardResult {
  const platform: NodeJS.Platform = where.platform ?? process.platform;
  const env = where.env ?? process.env;
  let outbound: OutboundCall[] | null = null;
  const boundaryTaken: string[] = [];
  const userHome = userHomeOf(env);
  try {
    // (0) D33 lock watch: when another connection committed since align-d's watch last looked (PRAGMA data_version),
    // reconcileLocks runs first, so a lock row another process deleted or changed is back before anything reads it.
    // (1) Nothing live, no call and no pause-all: nothing to check.
    where.probe?.("state");
    let state = stateRow(db);
    if (lockWatchStale(db, state.v)) {
      reconcileLocks(db, home, verifier, now);
      state = stateRow(db);
    }
    const onCall = Number(state.c) === 1;
    const live = liveFor(db, state, now, verifier);
    // A pause-all pause is a person-level lock too (only a signed resume-all lifts it, D34): while one holds, the
    // tamper and own-command steps run, so an unpaused session cannot lift it by editing the ledger or the latches.
    const pausedAll = Number(state.fa) === 1;
    if (!live && !onCall && !pausedAll) {
      // The approval key folder is guarded even then: a key an agent set up now would be the first one align-d pins,
      // and would sign the agent's own approvals once the person sets a lock (D33).
      const t = approvalsTamper(input, home, userHome, platform);
      if (t) return deny(t, "tamper");
      // (8) File leases hold without any lock.
      where.probe?.("leases");
      return leaseLayer(db, input, Array.isArray(input.items) ? input.items : [], platform, userHome) ?? ALLOW;
    }
    // (2) The outbound calls, once; the failure rule below needs them.
    where.probe?.("classify");
    outbound = classifyOutbound(input, userHome);
    const items: readonly ToolItem[] = Array.isArray(input.items) ? input.items : [];
    // (3) On a Call: a network-heavy call during a call pauses the session that made it.
    where.probe?.("call");
    if (onCall && isNetworkHeavyCall(items, outbound)) {
      if (joinCall(db, home, input.session_id, now)) writeLockMirror(db, home, verifier, now);
      return deny(CALL_PAUSE_TEXT, "call");
    }
    // (4) Tamper.
    where.probe?.("tamper");
    const tctx: TamperContext = { home, cwd: input.cwd, userHome, platform };
    for (const it of items) {
      const t = lockTamperReason(it, tctx);
      if (t) return deny(t, "tamper");
    }
    if (items.some((it) => it.kind === "mcp")) {
      const t = mcpTamperReason(input.tool_name, input.tool_input, tctx);
      if (t) return deny(t, "tamper");
    }
    // (5) Own command.
    where.probe?.("own_command");
    const pid = where.pid === undefined ? process.pid : where.pid;
    for (const it of items) {
      if ((it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string") continue;
      const own = missionOwnCommand(it.target, { pid, signed: (args, moved) => signedByState(db, verifier, args, moved ? null : input.cwd ?? null, platform, now) });
      if (own) return deny(tooTangled(it.target) ? TOO_MUCH_IN_ONE_CALL_TEXT : ownCommandText(own), "own_command");
      const looser = loosensMode(db, verifier, it.target, input.cwd, sessionIn.mission_id, userHome, now);
      if (looser) return deny(ownCommandText(looser), "own_command");
    }
    const session: GuardSession = { ...sessionIn, repo_key: sessionIn.repo_key !== undefined ? sessionIn.repo_key : commonDir(sessionIn.repo_root, now) };
    // (6) Boundaries.
    where.probe?.("boundaries");
    const settled = new Set<string>();
    const rows = liveBoundaries(db, verifier, now);
    // The files a send reads and where it goes, read once per check: at the hold, and again when its approval is spent.
    const plain = outbound;
    let seals: OutboundCall[] | null = null;
    const around = { home: userHome, env: where.sendEnv ?? sendEnv(env) };
    const sealed: Sealed = (dry = false) => (dry ? sealCalls(classifyOutbound(input, userHome, true), around, input) : (seals ??= sealCalls(plain, around, input)));
    if (rows.length) {
      const b = checkBoundaries(db, verifier, input, session, rows, sealed(), now, { platform, env, repoKeyOf: (dir) => commonDir(dir, now) });
      if (b.decision === "deny") {
        recordRefusal(db, input, session, b, now);
        return deny(b.reason ?? COULD_NOT_CHECK, "boundary", b.action_id);
      }
      // An approval the boundary layer took covers exactly the calls it was taken for (by payload) for a gated mode
      // below: one approval, one send. A send the boundary never matched (a channel, repos or missions filter) is not
      // covered and still needs the gated mode's approval.
      for (const sha of b.settled ?? []) settled.add(sha);
      for (const id of b.taken ?? []) boundaryTaken.push(id);
    }
    // (7) Scope modes and Mission Pass, with the strict-mode escape check (D35). When it refuses or holds the call,
    // the approvals the boundary layer took above are given back: the call did not run, so the person does not have to
    // approve those sends again.
    where.probe?.("modes");
    const m = modeLayer(db, verifier, input, session, items, outbound, sealed, settled, userHome, now, platform);
    if (m && m.decision === "deny") giveBack(db, boundaryTaken, now);
    if (m && m.decision === "deny") return m;
    // (8) File leases. A refusal here, or a failure, gives back every approval taken above, the mode layer's too.
    for (const id of m?.taken ?? []) boundaryTaken.push(id);
    const taken = [...boundaryTaken];
    where.probe?.("leases");
    const lease = leaseLayer(db, input, items, platform, userHome);
    if (lease) {
      giveBack(db, taken, now);
      return lease;
    }
    if (m) return taken.length ? { ...m, taken } : m;
    return taken.length ? { ...ALLOW, taken } : ALLOW;
  } catch (err) {
    giveBack(db, boundaryTaken, now);
    let calls: readonly OutboundCall[] | null = outbound;
    if (calls === null) {
      try {
        calls = classifyOutbound(input, userHome);
      } catch {
        calls = null; // what it sends is not known
      }
    }
    if (calls?.some((c) => c.class === "send" || c.class === "public_push") || localLockLive(db, verifier, now, calls === null)) return deny(COULD_NOT_CHECK, "error");
    if (!loggedFailure) {
      loggedFailure = true;
      const line = `Align: the mission guard could not check a call and let it run (${err instanceof Error ? err.message : String(err)}).\n`;
      try {
        (where.log ?? ((l: string) => process.stderr.write(l)))(line);
      } catch {
        /* stderr closed */
      }
    }
    return { ...ALLOW, unchecked: true };
  }
}

/**
 * Whether a lock that covers local work is live: a scope mode, or a boundary on commands or on text (a commit message
 * is local work too). `any`: every boundary counts, for a call whose sends could not be read either. False when the
 * locks themselves cannot be read: the call is then left unchecked, never reported as checked.
 */
function localLockLive(db: Db, verifier: ProofVerifier, now: number, any: boolean): boolean {
  try {
    return allLiveModes(db, verifier, now).some((m) => m.mode !== "unrestricted")
      || liveBoundaries(db, verifier, now).some((b) => (any || b.kind.startsWith("deny_") || b.kind.startsWith("cli_")) && b.enforcement !== "observe");
  } catch {
    return false;
  }
}

/** Test seam: forget that a failure was already logged, so a test sees its own line. */
export function resetGuardLogForTests(): void {
  loggedFailure = false;
}
