// The single write path for normalized exec events. Every adapter (hooks, transcript tailer, proxy, OTLP, MCP
// check-ins) produces ExecEventInput; this module scrubs it, resolves the session and workstream, assigns the span,
// records guardrail hits, and runs the spin-loop detector. Agent prose is never an input here: only tool activity.
//
// PR 4 (B4.4): a run of the session's mission check command (verify-gate.ts missionVerifyInfo) is a check like a known
// test run: judged with judgeCheck, given the command's own words as `extra` so masking is seen in it, and stored with
// its scrubbed tail (exec_events.verify_tail, this module is its only writer). After the breakers, a terminal shell,
// git or mcp row records the outbound calls it made (afterIngestLedger) and lets a stop that waited on a pending check
// run learn how it ended (afterVerifyIngest). Both run in the same transaction under a savepoint, with no subprocess
// and no network, so a fault in them never undoes the event.
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { tx, stmt } from "../db/open.ts";
import { redactArgs, redactError, scrubPrefix, truncateBytes } from "../scrub.ts";
import { DAY, MIN, toMs } from "../time.ts";
import { anchoredNogitCwd, resolveRepo } from "../workstream.ts";
import { ledgerWorkstreamId, plainWorkstreamId } from "./workstream-name.ts";
import { commandPrefix, gitSubcommands, isTestCommand, isVerifyCommand, judgeCheck, looksOnly } from "./commands.ts";
import { recordOutcome } from "./outcomes.ts";
import { isCodeFile } from "./codefiles.ts";
import { clearWaste, compactEvent, hasLaterSpan, markWaste } from "./compactor.ts";
import { checkGuardrails, recordHits, type CheckResult } from "./guardrails.ts";
import { bumpEvent, detectCollision } from "./rollup.ts";
import { copyStartFields, openCall, pendingCompletion, terminalForLateStart } from "./maintenance.ts";
import { reopenArchived, resolveMission } from "./missions.ts";
import { laneWorkstreamFor } from "./lanes.ts";
import { bloatTokens, breakerSafely, checkContextBloat, updateBreakers } from "./breakers.ts";
import { recordActionResult } from "./actions.ts";
import { classifyEvent } from "./outbound.ts";
import { afterVerifyIngest, missionVerifyInfo, verifyTail } from "./verify-gate.ts";
import { captureDevtoolsPostToolUse, isDevtoolsToolName, markUiEvidenceStaleForEdit } from "./ui-evidence.ts";
import { registerLeases } from "./leases.ts";
import { endPermissionPrompts } from "./mailbox.ts";
import { checkPlaces, editCheckout, followed, type CheckPlaces } from "./places.ts";

export type EventKind = "file_edit" | "file_read" | "shell" | "mcp" | "git" | "search" | "subagent_spawn" | "model_step" | "steer_delivered" | "control";
export type EventStatus = "started" | "ok" | "error" | "denied" | "unconfirmed";
export type CaptureTier = "proxy" | "otlp" | "manifest" | "native" | "watcher";

export const KINDS: ReadonlySet<string> = new Set(["file_edit", "file_read", "shell", "mcp", "git", "search", "subagent_spawn", "model_step", "steer_delivered", "control"]);
export const STATUSES: ReadonlySet<string> = new Set(["started", "ok", "error", "denied", "unconfirmed"]);

export interface ExecEventInput {
  ts?: number | string;
  session_id: string;
  subagent_id?: string | null;
  harness: string;
  capture_tier?: CaptureTier;
  cwd?: string | null;
  /** The folder the tool was told to run the command in, when that is not `cwd` (normalize.ts ToolItem.folder); null when Align cannot tell. */
  folder?: string | null;
  repo_root?: string | null;
  git_branch?: string | null;
  steering_snapshot_id?: string | null;
  call_id?: string | null;
  kind: EventKind;
  tool_name?: string | null;
  /** File path for file kinds, command line for shell and git, server/tool for mcp, query for search. */
  target?: string | null;
  args?: unknown;
  status: EventStatus;
  exit_code?: number | null;
  /** The app says that the command ended, and not how: a check whose output reports failures then failed. */
  exit_unknown?: boolean;
  error?: unknown;
  duration_ms?: number | null;
  file_hash_before?: string | null;
  file_hash_after?: string | null;
  model?: string | null;
  transcript_path?: string | null;
  /** The tool's output text, when known: feeds outcome tails and commit milestones (never stored whole). */
  output?: string | null;
  /**
   * True for a row that reports something about the session and is not something the session did: a transcript line
   * that says the provider refused its last call, read after the turn ended. The row is stored as any other, and the
   * session's liveness is left as it is: an idle or ended session stays so, its last activity time does not move, and
   * an archived mission is not reopened.
   */
  report?: boolean;
  /** Internal flag set by hooks/handler.ts postTool when it captures raw devtools PostToolUse payloads directly. */
  skip_ui_evidence?: boolean;
}

export interface IngestResult {
  event_id: number;
  span_id: string;
  session_id: string;
  workstream_id: string;
  repo_root: string | null;
  guardrail: CheckResult | null;
  spin: string | null;
}

export const SPIN_FAILS = 4;
export const SPIN_EDITS = 5;
export const SPIN_EDIT_WINDOW_MS = 15 * MIN;
const TARGET_MAX_BYTES = 1024;
const NO_GUARDRAIL_KINDS = new Set(["model_step", "steer_delivered", "control"]);

interface SessionRow {
  last_active_at: number;
  session_id: string;
  repo_root: string | null;
  git_branch: string | null;
  workstream_id: string;
  cwd: string | null;
  model: string | null;
  current_steering_id: string | null;
  status: string;
  mission_id: string | null;
  session_goal?: string | null;
}

function validate(ev: ExecEventInput): void {
  if (!ev.session_id || typeof ev.session_id !== "string") throw new Error("session_id is required");
  if (!ev.harness || typeof ev.harness !== "string") throw new Error("harness is required");
  if (!KINDS.has(ev.kind)) throw new Error(`invalid kind "${ev.kind}"`);
  if (!STATUSES.has(ev.status)) throw new Error(`invalid status "${ev.status}"`);
}

/** Activity this recent makes a session live; backfilled history never does (the sweep idles sessions at 30 min). */
export const LIVE_WINDOW_MS = 30 * MIN;
export function isRecent(ts: number, now = Date.now()): boolean {
  return ts >= now - LIVE_WINDOW_MS;
}

/**
 * The session's workstream id. A session working in a live lane's worktree stays in the lane's workstream
 * (`<name>@lane/<name>`, laneWorkstreamFor) whatever branch the worktree is on, so the draft_only lock a spawned worker
 * runs under (D38) and the lane's evidence (laneEvidence) are not left behind by `git switch -c`. The lane is looked up
 * only when the repository or branch changed and the folder sits in a `<repo>.worktrees` folder (where every lane is);
 * otherwise a pinned id is kept without a query.
 */
function sessionWorkstream(db: Db, existing: SessionRow | undefined, repo_root: string | null, git_branch: string | null, cwd: string | null, moved: boolean): string {
  const plain = ledgerWorkstreamId(db, repo_root, git_branch, cwd);
  if (!repo_root) return plain;
  const name = path.basename(repo_root);
  if (!moved) {
    const kept = existing?.workstream_id;
    return kept && kept !== plain && plainWorkstreamId(kept).toLowerCase() === `${name}@lane/${name}`.toLowerCase() ? kept : plain;
  }
  if (!path.basename(path.dirname(repo_root)).toLowerCase().endsWith(".worktrees")) return plain;
  try {
    return laneWorkstreamFor(db, repo_root, process.platform) ?? plain;
  } catch {
    return plain;
  }
}

/** Create or refresh the session row and return the effective repo context for this event. */
export function touchSession(db: Db, ev: ExecEventInput, ts: number, now = Date.now()): SessionRow & { historical?: boolean; created?: boolean } {
  const existing = stmt(db, "SELECT * FROM sessions WHERE session_id = ?").get(ev.session_id) as SessionRow | undefined;
  let repo_root = ev.repo_root ?? null;
  let git_branch = ev.git_branch ?? null;
  let cwd = ev.cwd ?? existing?.cwd ?? null;
  if (!repo_root && ev.cwd) {
    const info = resolveRepo(ev.cwd, ts);
    repo_root = info.repo_root;
    git_branch ??= info.git_branch;
    // Outside git, a move into a subfolder stays in the session's workstream.
    if (!repo_root && existing && !existing.repo_root) cwd = anchoredNogitCwd(existing.cwd, ev.cwd);
  }
  if (!repo_root && existing) {
    repo_root = existing.repo_root;
    git_branch ??= existing.git_branch;
  }
  const moved = !existing || existing.repo_root !== repo_root || existing.git_branch !== git_branch;
  const workstream_id = sessionWorkstream(db, existing, repo_root, git_branch, cwd, moved);
  // Keep late activity and provider reports under their own workspace without
  // moving the live session, joining a mission or waking an idle session.
  if (existing && (ev.report || ts < existing.last_active_at)) {
    return {
      ...existing, repo_root, git_branch, workstream_id,
      // A prompt or proxy update can advance last_active_at ahead of an
      // otherwise chronological stream of tool events in this workspace.
      historical: ev.report || moved || existing.status !== "active" || hasLaterSpan(db, ev.session_id, ts),
      cwd: moved ? ev.cwd ?? repo_root : cwd,
      model: ev.model ?? existing.model,
      mission_id: moved ? null : existing.mission_id,
      current_steering_id: moved ? null : existing.current_steering_id,
    };
  }
  // The mission is resolved only for a new session, one without a mission yet, or one whose repository or branch
  // changed. Otherwise this adds no query and no file read.
  const needMission = moved || existing?.mission_id == null;
  const mission_id = needMission
    ? resolveMission(db, { repo_root, git_branch, cwd, session_goal: existing?.session_goal ?? null }, now)
    : (existing?.mission_id ?? null);
  // New live work on a mission the person archived brings it back to the list: a session that joins it, or one of its
  // sessions that resumes after going idle. History read later (an old event) does not.
  const live = !ev.report && isRecent(ts, now);
  if (mission_id && live) {
    const joined = needMission && mission_id !== (existing?.mission_id ?? null);
    const resumed = !!existing && (existing.status === "idle" || existing.status === "ended");
    if (joined || resumed) reopenArchived(db, mission_id, now);
  }
  if (!existing) {
    const status = live ? "active" : "idle";
    stmt(db,
      `INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, model, transcript_path, current_steering_id, status, started_at, last_active_at, mission_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?, ?, ?, ?)`,
    ).run(ev.session_id, ev.harness, ev.capture_tier ?? "native", repo_root, git_branch, workstream_id, cwd, ev.model ?? null, ev.transcript_path ?? null, ev.steering_snapshot_id ?? null, status, ts, ts, mission_id);
    return { session_id: ev.session_id, repo_root, git_branch, workstream_id, cwd, model: ev.model ?? null, current_steering_id: ev.steering_snapshot_id ?? null, status, last_active_at: ts, mission_id, historical: ev.report, created: true };
  }
  stmt(db,
    `UPDATE sessions SET repo_root = ?, git_branch = ?, workstream_id = ?, cwd = ?, model = COALESCE(?, model),
       transcript_path = COALESCE(?, transcript_path), last_active_at = MAX(last_active_at, ?),
       idle_since = CASE WHEN ? THEN NULL ELSE idle_since END,
       status = CASE WHEN status IN ('idle','ended') AND ? THEN 'active' ELSE status END,
       mission_id = CASE WHEN ? THEN ? ELSE mission_id END
     WHERE session_id = ?`,
  ).run(repo_root, git_branch, workstream_id, cwd, ev.model ?? null, ev.transcript_path ?? null, ts, live ? 1 : 0, live ? 1 : 0, needMission ? 1 : 0, mission_id, ev.session_id);
  return {
    ...existing, repo_root, git_branch, workstream_id, cwd, model: ev.model ?? existing.model, mission_id,
    last_active_at: ts,
    status: live && (existing.status === "idle" || existing.status === "ended") ? "active" : existing.status,
  };
}

/** Scrub and bound the event target: commands can carry tokens, and paths can be absurdly long. */
export function cleanTarget(target: string | null | undefined): string | null {
  if (target == null || target === "") return null;
  return truncateBytes(scrubPrefix(String(target), 8192), TARGET_MAX_BYTES);
}

/**
 * Successful edits (status ok or unconfirmed) of one file by one session with a time in [since, ts]: the count
 * detectSpin judges, shared with the thrash breaker (engine/breakers.ts), which counts from the last passing check.
 */
export function recentEditCount(db: Db, session_id: string, target: string, since: number, ts: number): number {
  return (
    stmt(db, "SELECT COUNT(*) AS n FROM exec_events WHERE session_id = ? AND target = ? AND ts >= ? AND ts <= ? AND kind = 'file_edit' AND status IN ('ok','unconfirmed')")
      .get(session_id, target, since, ts) as { n: number }
  ).n;
}

function detectSpin(db: Db, session_id: string, kind: string, status: string, target: string | null, ts: number): string | null {
  if ((kind === "shell" || kind === "git") && status === "error") {
    const rows = stmt(db,
      `SELECT status, cmd_prefix FROM exec_events WHERE session_id = ? AND ts <= ?
       AND kind IN ('shell','git') AND status IN ('ok','error') ORDER BY ts DESC, event_id DESC LIMIT 20`,
    ).all(session_id, ts) as { status: string; cmd_prefix: string | null }[];
    const prefix = rows[0]?.cmd_prefix;
    if (!prefix) return null;
    let n = 0;
    for (const r of rows) {
      if (r.status !== "error" || r.cmd_prefix !== prefix) break;
      n++;
    }
    return n >= SPIN_FAILS ? `${n} consecutive failures of "${prefix}"` : null;
  }
  if (kind === "file_edit" && (status === "ok" || status === "unconfirmed") && target && isCodeFile(target)) {
    const since = ts - SPIN_EDIT_WINDOW_MS;
    const edits = recentEditCount(db, session_id, target, since, ts);
    if (edits < SPIN_EDITS) return null;
    return lastPassAt(db, session_id, since, ts) !== null ? null : `${edits} edits to ${target} within 15m with no passing check`;
  }
  return null;
}

/** When a test, build, lint or type check of the session last passed within [since, ts]. */
export function lastPassAt(db: Db, session_id: string, since: number, ts: number): number | null {
  const passes = stmt(db, "SELECT ts, target FROM exec_events WHERE session_id = ? AND ts >= ? AND ts <= ? AND is_verify = 1 AND status = 'ok' ORDER BY ts DESC LIMIT 50")
    .all(session_id, since, ts) as { ts: number; target: string | null }[];
  return passes.find((p) => !looksOnly(p.target))?.ts ?? null;
}

/**
 * A command that succeeded at `ts` ends the loops it answers, and their spend is no waste: a passing check ends a run
 * of edits, and a command that kept failing is over when it succeeds. A result read late from the log counts the same.
 */
function endLoops(db: Db, session_id: string, cmd_prefix: string | null, ends_edits: boolean, ts: number): void {
  const loops = stmt(db, "SELECT span_id, waste_reason, ended_at FROM exec_spans INDEXED BY spans_waste WHERE is_waste = 1 AND ended_at >= ? AND session_id = ?")
    .all(ts - DAY, session_id) as { span_id: string; waste_reason: string | null; ended_at: number }[];
  for (const l of loops) {
    const failing = /^\d+ consecutive failures of "(.+)"$/s.exec(l.waste_reason ?? "")?.[1];
    const over = failing === undefined
      ? ends_edits && ts >= l.ended_at - SPIN_EDIT_WINDOW_MS
      : failing === cmd_prefix
        && (stmt(db, "SELECT COUNT(*) AS n FROM exec_events WHERE session_id = ? AND ts > ? AND ts <= ? AND cmd_prefix = ? AND status = 'error'").get(session_id, ts, l.ended_at, failing) as { n: number }).n < SPIN_FAILS;
    if (over) clearWaste(db, l.span_id);
  }
}

export function ingestEvent(db: Db, ev: ExecEventInput, now = Date.now()): IngestResult {
  validate(ev);
  return ingestValidated(db, ev, now, redactArgs(ev.args));
}

/** A shell call can produce hundreds of file events. Scrub its common arguments once per
 * call, keeping the original arguments for the ledger. Never reuse them across calls. */
export function toolEventRecorder(db: Db, args: unknown, now: number) {
  const storedArgs = redactArgs(args);
  return (item: Omit<ExecEventInput, "args">): IngestResult => {
    const event = { ...item, args };
    validate(event);
    return ingestValidated(db, event, now, storedArgs);
  };
}

function ingestValidated(db: Db, ev: ExecEventInput, now: number, storedArgs: string | null): IngestResult {
  return tx(db, () => {
    const ts = toMs(ev.ts, now);
    const session = touchSession(db, ev, ts, now);
    const historical = session.historical === true;
    const target = cleanTarget(ev.target);
    const isCommand = ev.kind === "shell" || ev.kind === "git";
    // Classify from the full command: the stored target is cut at 1 KB, which can sever a heredoc from its terminator.
    const full = typeof ev.target === "string" ? ev.target : target;
    const cmd_prefix = isCommand ? commandPrefix(full) : null;
    const is_test = isCommand && isTestCommand(full);
    // The checkout this worked in: a line can move to another one, and an edit can name a file in it.
    const own = session.repo_root ?? session.cwd;
    const from = ev.folder === null ? own : ev.folder ?? ev.cwd ?? session.cwd;
    let ran: CheckPlaces | null = null;
    const places = (): CheckPlaces => (ran ??= checkPlaces(full ?? "", own, from, now));
    // A run of the mission's own check command is a check too (PR 4): one prepared lookup, only for a mission session.
    const mission = isCommand && session.mission_id ? missionVerifyInfo(db, ev.session_id, full, ev.args, () => followed(places().dirs)) : null;
    const is_verify = isCommand && (isVerifyCommand(full) || mission?.matches === true);
    const checkout = is_verify ? places().checkout : ev.kind === "file_edit" ? editCheckout(full, own, from, now) : null;
    const check_dirs = is_verify ? places().dirs : null;
    // A check's exit status can belong to a filter (`npm test | tail`): its output decides what the run proved. The
    // mission command's own segments are checks for masking too (`./scripts/check.sh | tail` without pipefail).
    const judged = is_verify ? judgeCheck(full, ev.status, ev.output, mission?.checkWords ?? undefined, ev.exit_unknown) : null;
    const status = (judged?.status ?? ev.status) as EventStatus;
    const error = (status !== ev.status ? judged?.reason : null) ?? ev.error;
    const ends_edits = is_verify && status === "ok" && !looksOnly(full);
    const steering = ev.steering_snapshot_id ?? session.current_steering_id ?? null;

    const checkInput = {
      session_id: ev.session_id, workstream_id: session.workstream_id, repo_root: session.repo_root, harness: ev.harness,
      model: ev.model ?? session.model, kind: ev.kind, tool_name: ev.tool_name ?? null, target,
    };
    const call = ev.call_id ? { ...checkInput, ts, call_id: ev.call_id, subagent_id: ev.subagent_id ?? null } : null;
    const pending = call && ev.status !== "started" ? pendingCompletion(db, call) : null;
    const completion = pending?.active ?? false;
    const guardrail = !completion && !NO_GUARDRAIL_KINDS.has(ev.kind) ? checkGuardrails(db, checkInput) : null;

    // A delayed start can fill gaps in an existing completion. Its guardrail
    // decision still runs above. The original call already owns the span,
    // guardrail observations, breaker accounting and rollup.
    if (historical && call && ev.status === "started") {
      const terminal = terminalForLateStart(db, call);
      if (terminal) {
        copyStartFields(db, {
          ts, args_redacted: storedArgs, file_hash_before: ev.file_hash_before ?? null,
          subagent_id: ev.subagent_id ?? null, tool_name: ev.tool_name ?? null, checkout, check_dirs,
        }, terminal);
        return {
          event_id: terminal.event_id, span_id: terminal.span_id, session_id: ev.session_id,
          workstream_id: session.workstream_id, repo_root: session.repo_root, guardrail, spin: null,
        };
      }
    }

    const span_id = compactEvent(db, {
      ts, session_id: ev.session_id, harness: ev.harness, workstream_id: session.workstream_id, repo_root: session.repo_root,
      git_branch: session.git_branch, steering_snapshot_id: steering, kind: ev.kind, target, status, cmd_prefix, is_test, ends_edits,
    }, historical);

    const res = stmt(db,
        `INSERT INTO exec_events (ts, session_id, subagent_id, harness, workstream_id, repo_root, git_branch, steering_snapshot_id, span_id, call_id,
           kind, tool_name, target, args_redacted, status, exit_code, error_summary, duration_ms, file_hash_before, file_hash_after, cmd_prefix, is_test, is_verify,
           verify_tail, checkout, check_dirs)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        ts, ev.session_id, ev.subagent_id ?? null, ev.harness, session.workstream_id, session.repo_root, session.git_branch, steering, span_id,
        ev.call_id ?? null, ev.kind, ev.tool_name ?? null, target, storedArgs, status,
        Number.isInteger(ev.exit_code) ? (ev.exit_code as number) : null, redactError(error),
        Number.isFinite(ev.duration_ms) ? Math.round(ev.duration_ms as number) : null, ev.file_hash_before ?? null, ev.file_hash_after ?? null,
        cmd_prefix, is_test ? 1 : 0, is_verify ? 1 : 0,
        // The check's last lines (scrubbed, at most 10 lines and 1 KB): what the Proof Gate shows for a failing run.
        is_verify ? verifyTail(ev.output ?? null) : null, checkout, check_dirs,
      );
    const event_id = Number(res.lastInsertRowid);
    if (call && ev.status === "started") {
      openCall(db, ev.session_id, event_id, ts);
    } else {
      pending?.finish(event_id);
    }
    if (guardrail) recordHits(db, guardrail, checkInput, event_id, ts, ev.status === "denied");
    const is_commit = isCommand && gitSubcommands(full).includes("commit");
    if (ev.output != null || status === "error" || is_commit) {
      recordOutcome(db, { span_id, event_id, ts, kind: ev.kind, status, is_verify, is_commit, output: ev.output ?? null, command: full, cwd: ev.cwd ?? session.cwd });
    }
    const rollupRow = { ts, session_id: ev.session_id, workstream_id: session.workstream_id, repo_root: session.repo_root, harness: ev.harness, kind: ev.kind, status, target };
    bumpEvent(db, rollupRow);
    detectCollision(db, rollupRow);

    const spin = detectSpin(db, ev.session_id, ev.kind, status, target, ts);
    if (spin && !historical) markWaste(db, ev.session_id, spin);
    if (isCommand && status === "ok") endLoops(db, ev.session_id, cmd_prefix, ends_edits, ts);
    // Circuit breakers (B4.4): live edits and shell commands only. A breaker fault never undoes the event.
    if ((ev.kind === "file_edit" || ev.kind === "shell") && isRecent(ts, now)) {
      breakerSafely(db, () => updateBreakers(db, { session_id: ev.session_id, kind: ev.kind, status, target, full, completion, ts, repo_root: session.repo_root }, now));
    }
    // Passive UI evidence freshness: flip lane_ui_evidence.stale = 1 whenever a code file_edit lands in that lane.
    if (ev.kind === "file_edit" && (status === "ok" || status === "unconfirmed") && (full ?? target)) {
      afterIngestSafely(db, "ui_evidence_stale", () =>
        markUiEvidenceStaleForEdit(db, {
          session_id: ev.session_id,
          cwd: ev.cwd ?? session.cwd,
          repo_root: session.repo_root,
          target: full ?? target,
        }),
      );
    }
    // B4.4: a terminal shell, git or mcp row records the outbound calls it made, then may settle a pending check.
    if (TERMINAL.has(ev.status) && (isCommand || ev.kind === "mcp")) {
      afterIngestSafely(db, "ledger", () => afterIngestLedger(db, ev, { ts, mission_id: session.mission_id, cwd: ev.cwd ?? session.cwd }));
      if (ev.kind === "mcp" && status === "ok" && !ev.skip_ui_evidence && isDevtoolsToolName(ev.tool_name ?? full)) {
        afterIngestSafely(db, "ui_evidence", () =>
          captureDevtoolsPostToolUse(
            db,
            ledgerHome(db),
            {
              session_id: ev.session_id,
              mission_id: session.mission_id,
              cwd: ev.cwd ?? session.cwd,
              repo_root: session.repo_root,
              tool_name: ev.tool_name ?? full,
              tool_input: ev.args,
              tool_response: ev.output ?? null,
            },
            ts,
          ),
        );
      }
      if (isCommand) {
        afterIngestSafely(db, "verify", () => afterVerifyIngest(db, { session_id: ev.session_id, workstream_id: session.workstream_id, event_id, kind: ev.kind, status, ts }, now));
        // Cloud VM and Colab leases (PR 5 task 8): a live command that created one registers its watch with the event.
        // registerLeases gets the event as it came in (its target is the whole command, not the stored 1 KB), returns
        // before any SQL for a command that names neither, and checks kind, status and the 30-minute live window itself.
        // The event id names the stored row, which now holds how long the call ran (its started row was folded in
        // above): a lease is stamped with the time its command started, not the time it was read.
        afterIngestSafely(db, "leases", () => registerLeases(db, ev, now, event_id));
      }
    }

    return { event_id, span_id, session_id: ev.session_id, workstream_id: session.workstream_id, repo_root: session.repo_root, guardrail, spin };
  });
}

/** The supervision home of a ledger: the folder of its file, or null in memory. */
function ledgerHome(db: Db): string | null {
  try {
    const file = (db as { location?: () => string | null }).location?.();
    return typeof file === "string" && file && path.isAbsolute(file) ? path.dirname(file) : null;
  } catch {
    return null;
  }
}

/** The statuses of a call that ran: started has not ended yet, and denied never ran. */
const TERMINAL: ReadonlySet<string> = new Set(["ok", "error", "unconfirmed"]);

/** The user's home folder, for a `cd ~/...` in a command (as the mission guard reads it), or null. */
function userHome(): string | null {
  const h = process.env.HOME ?? process.env.USERPROFILE;
  if (typeof h === "string" && h) return h;
  try {
    return os.homedir() || null;
  } catch {
    return null;
  }
}

/** Sends recorded for one tool call. Each is looked up among the call's others, so thousands in one line took seconds. */
const ACTIONS_PER_EVENT = 200;

/**
 * B4.4 (PR 4): record the result of each outbound call one terminal shell, git or mcp event made (classifyEvent, then
 * actions.ts recordActionResult per call), so the call the hook saw and the transcript row of the same call id give
 * one external_actions row. The status is the one the harness reported for the call (ev.status), not the judged
 * status of a check run: judging reads test output, which says nothing about whether a send happened. Started and
 * denied rows are skipped (the call has not run). Pure reads plus one write per outbound call; no subprocess, no
 * network. Returns how many calls were recorded.
 */
export function afterIngestLedger(db: Db, ev: ExecEventInput, at: { ts: number; mission_id: string | null; cwd: string | null }): number {
  if (!TERMINAL.has(ev.status)) return 0;
  if (ev.kind !== "shell" && ev.kind !== "git" && ev.kind !== "mcp") return 0;
  const calls = classifyEvent({ kind: ev.kind, target: ev.target ?? null, tool_name: ev.tool_name ?? null, args: ev.args, cwd: at.cwd }, userHome());
  let n = 0;
  // Every call of this event shares its call id: each takes its own row (two sends to one target in `a && b` stay two).
  const taken = new Set<string>();
  for (const call of calls.slice(0, ACTIONS_PER_EVENT)) {
    const row = recordActionResult(db, {
      session_id: ev.session_id, harness: ev.harness, mission_id: at.mission_id, call_id: ev.call_id ?? null, call,
      status: ev.status as "ok" | "error" | "unconfirmed", output: ev.output ?? null, ts: at.ts,
    }, taken);
    if (row) n++;
  }
  return n;
}

const afterFaultLogged = new Set<string>();

/**
 * Run an after-ingest step (the ledger, the pending check) so that a fault in it never undoes the event: under a
 * savepoint inside the ingest transaction (rolled back alone on a throw), else in its own transaction. A fault is
 * logged to stderr once per step per process.
 */
function afterIngestSafely(db: Db, step: string, fn: () => unknown): void {
  try {
    if (!db.isTransaction) {
      tx(db, fn);
      return;
    }
    db.exec("SAVEPOINT align_after_ingest");
    try {
      fn();
      db.exec("RELEASE align_after_ingest");
    } catch (err) {
      db.exec("ROLLBACK TO align_after_ingest");
      db.exec("RELEASE align_after_ingest");
      throw err;
    }
  } catch (err) {
    if (!afterFaultLogged.has(step)) {
      afterFaultLogged.add(step);
      process.stderr.write(`align: an after-ingest step (${step}) failed and was skipped: ${(err as Error)?.message ?? String(err)}\n`);
    }
  }
}

export const PROMPT_MAX_CHARS = 300;
/** Harness-injected wrappers that arrive as "user" text but are not something the user typed. */
const WRAPPER_PREFIXES = ["Goal check-in:", "[Align supervisor", "[Align workspace", "[Align handoff", "[Message from another agent session", "<cross-session-message", "<agent-message", "Another Claude session sent a message", "Stop hook feedback:", "This session is being continued from a previous conversation", "<bash-", "<task-notification", "<local-command", "<system-reminder", "<command-name", "<command-message", "<command-args", "<environment_context", "<user_instructions", "<turn_aborted", "[Request interrupted", "Caveat: The messages below were generated"];

/** The user's own words, scrubbed and bounded, or null for empty text and harness wrappers. */
export function cleanPrompt(text: unknown): string | null {
  if (typeof text !== "string") return null;
  // Remove harness-injected sections wherever they sit in the message, and the markup around pasted content.
  // Antigravity: <USER_REQUEST>words</USER_REQUEST> <ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>: keep the request.
  const req = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
  const t = (req ? req[1] : text)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, " ")
    .replace(/<(system-reminder|task-notification|local-command-[\w-]+|command-[\w-]+|bash-[\w-]+|environment_context|user_instructions|turn_aborted)\b[^>]*>[\s\S]*?<\/\1>/g, " ")
    .replace(/<\/?pasted_content\b[^>]*>/g, " ")
    // A message relayed from another session (an Align steer via SendMessage) is not the user's own intent.
    .replace(/<cross-session-message\b[^>]*>[\s\S]*?<\/cross-session-message>/g, " ")
    // A subagent's hand-back is its report, not the user's intent.
    .replace(/<agent-message\b[^>]*>[\s\S]*?<\/agent-message>/g, " ")
    .trim();
  if (!t || WRAPPER_PREFIXES.some((p) => t.startsWith(p))) return null;
  // Harness slash commands (/compact, /clear, /goal ..., /status) steer the harness, not the work.
  if (/^\/[a-z][a-z0-9_:-]*(\s[\s\S]*)?$/i.test(t) && !/^\/[a-z][a-z0-9_-]*\//i.test(t)) return null;
  // Automated check-ins from goal and watchdog hooks arrive as user text; they are not the human's intent.
  if (/This is a check-in, not a completion/i.test(t)) return null;
  const one = scrubPrefix(t, 4096).replace(/\s+/g, " ").trim();
  return one.length <= PROMPT_MAX_CHARS ? one : one.slice(0, PROMPT_MAX_CHARS - 3) + "...";
}

/**
 * Record a genuine user prompt: the session's latest pivot (only if newer than what is stored) and its goal, the first
 * genuine prompt by its own time: a log read late can hold an earlier one than a hook told. Returns true when the pivot
 * was stored.
 */
export function recordPrompt(db: Db, session_id: string, text: unknown, ts: number, now = Date.now()): boolean {
  const clean = cleanPrompt(text);
  if (!clean) return false;
  const goalSet = Number(stmt(db, "UPDATE sessions SET session_goal = ?, session_goal_at = ? WHERE session_id = ? AND (session_goal IS NULL OR session_goal_at > ?)").run(clean, ts, session_id, ts).changes) > 0;
  // A session outside git with no project folder gets its mission from its first genuine prompt.
  if (goalSet) {
    const s = stmt(db, "SELECT cwd FROM sessions WHERE session_id = ? AND mission_id IS NULL AND repo_root IS NULL").get(session_id) as { cwd: string | null } | undefined;
    if (s) {
      const mission_id = resolveMission(db, { repo_root: null, git_branch: null, cwd: s.cwd, session_goal: clean }, now);
      if (mission_id && Number(stmt(db, "UPDATE sessions SET mission_id = ? WHERE session_id = ? AND mission_id IS NULL AND repo_root IS NULL").run(mission_id, session_id).changes) && isRecent(ts, now)) {
        reopenArchived(db, mission_id, now);
      }
    }
  }
  return (
    Number(
      stmt(db, "UPDATE sessions SET latest_user_prompt = ?, latest_user_prompt_at = ? WHERE session_id = ? AND (latest_user_prompt_at IS NULL OR latest_user_prompt_at <= ?)").run(clean, ts, session_id, ts).changes,
    ) > 0
  );
}

export const SUMMARY_MAX_CHARS = 600;
export const RECENT_MAX_CHARS = 500;
/** Narration before a tool call counts as a summary only when it says this much. */
export const NARRATION_MIN_CHARS = 120;

/**
 * Store what a worker last said: scrubbed, blank lines collapsed, clipped (600 chars for the summary, 500 for each of
 * the 3 newest distinct replies kept in recent_assistant_json). Older text never overwrites newer. Short narration
 * before a tool call ("Let me check the tests") is skipped; final replies always count.
 */
export function recordAssistantSummary(db: Db, session_id: string, text: string, ts: number, final = true): boolean {
  const clean = scrubPrefix(text, 4096).replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length < 20 || (!final && clean.length < NARRATION_MIN_CHARS)) return false;
  const clip = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n - 3).trimEnd() + "...");
  const cur = stmt(db, "SELECT last_assistant_at, recent_assistant_json FROM sessions WHERE session_id = ?").get(session_id) as
    | { last_assistant_at: number | null; recent_assistant_json: string | null }
    | undefined;
  if (!cur) return false;
  let recent: { ts: number; text: string }[] = [];
  try {
    recent = cur.recent_assistant_json ? JSON.parse(cur.recent_assistant_json) : [];
  } catch {
    recent = [];
  }
  const entry = { ts, text: clip(clean, RECENT_MAX_CHARS) };
  if (!recent.some((r) => r.text === entry.text)) recent = [...recent, entry].sort((a, b) => b.ts - a.ts).slice(0, 3);
  stmt(db, "UPDATE sessions SET recent_assistant_json = ? WHERE session_id = ?").run(JSON.stringify(recent), session_id);
  if (cur.last_assistant_at != null && ts < cur.last_assistant_at) return false;
  stmt(db, "UPDATE sessions SET last_assistant_summary = ?, last_assistant_at = ? WHERE session_id = ?").run(clip(clean, SUMMARY_MAX_CHARS), ts, session_id);
  return true;
}

/**
 * The latest main-thread prompt fill; a fresher observation always wins, so a /compact shows up as a drop. A fill that
 * crosses the bloat threshold (engine/breakers.ts checkContextBloat) marks the mission's handoff stale and nudges the
 * session once.
 */
export function recordContextTokens(db: Db, session_id: string, tokens: number, ts: number, now = Date.now()): void {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return;
  const update = stmt(db, "UPDATE sessions SET context_tokens = ?, context_tokens_at = ? WHERE session_id = ? AND (context_tokens_at IS NULL OR context_tokens_at <= ?)");
  // Below the threshold a fill cannot cross it upward: no read of the old value.
  if (tokens < bloatTokens()) {
    update.run(tokens, ts, session_id, ts);
    return;
  }
  const before = stmt(db, "SELECT context_tokens FROM sessions WHERE session_id = ?").get(session_id) as { context_tokens: number | null } | undefined;
  if (!before || Number(update.run(tokens, ts, session_id, ts).changes) === 0) return;
  breakerSafely(db, () => checkContextBloat(db, session_id, { tokens: before.context_tokens ?? null, bytes: null }, { tokens, bytes: null }, ts, now));
}

/**
 * A finished turn: the session waits at its prompt (an idle target for active wake-up). Paused and waiting stay; a
 * paused one keeps the time, so that it is not taken for a working session once the pause ends. So does one the person
 * interrupted: an agent that was just told to stop is no target to wake until the half-hour sweep (compactor.ts).
 */
export function markIdle(db: Db, session_id: string, now: number, interrupted = false): void {
  endOpenCalls(db, session_id, now);
  stmt(db, "UPDATE sessions SET status = CASE WHEN status = 'active' AND ? THEN 'idle' ELSE status END, idle_since = ? WHERE session_id = ? AND status IN ('active','paused')").run(interrupted ? 0 : 1, now, session_id);
}

/**
 * The turn ended, so no tool call of this session is still running, and no permission prompt is open: both are cleared.
 * markIdle does this, and so does a stop the Proof Gate holds (the session goes on working, so it is not marked idle).
 */
export function endOpenCalls(db: Db, session_id: string, now = Date.now()): void {
  endPermissionPrompts(db, session_id, now);
  stmt(db, "DELETE FROM open_calls WHERE session_id = ?").run(session_id);
}
