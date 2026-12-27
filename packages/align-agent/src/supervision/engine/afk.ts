// AFK Autopilot (`enterAfk` / `exitAfk`, Governed Launch PR 3, Spec Section 3 Pillar 4B).
//
// `enterAfk` (`align afk [--arm-remote <mission>] [--until <duration>]`):
//   - Enforces human-only check for holding alerts (matching `fleet.ts` `callHoldsAlerts`) and for arming Remote Control.
//   - Records `afk_since_ts` and optional `afk_remote_mission_id` in `fleet_state` (Schema 15) without disturbing
//     `on_a_call` pause/resume state.
//   - Tightens unlocked active missions to `draft_only` (worktree + verify gate allowed; outbound sends strictly held)
//     while never weakening existing human locks (such as `design_only`).
//   - Suppresses low/medium desktop and terminal alerts while AFK (through `fleet.ts` `callHoldsAlerts`), keeping
//     Slack high-priority blockers active.
//
// `exitAfk` (`align back`):
//   - Clears the AFK fleet latch and computes a clean 10-second executive delta since `afk_since_ts`:
//     1) Lanes verified / ready to land (`align lane land <name>`)
//     2) Lanes with fresh `lane_ui_evidence` screenshots waiting for review (tolerant on older read-only DBs)
//     3) Pending held outbound actions (`external_actions` waiting for local approval)
//     4) Sessions waiting for input, blocked, or hit by a rate limit
//     5) List-price spend accrued since `afk_since_ts`
import { hasTable, stmt, type Db } from "../db/open.ts";
import { HOUR, MIN } from "../time.ts";
import type { Actor, ProofVerifier } from "./confirm.ts";
import { BLOCKED_FRESH_MS } from "./detectors.ts";
import { afkHoldsAlerts, readAfk, writeAfkState, type AfkFleetState } from "./fleet.ts";
import { homeless, packetHome } from "./handoff.ts";
import { writeLockMirror } from "./lock-mirror.ts";
import { harnessLabel } from "./mailbox.ts";
import { PENDING_TTL_MS, WIN32_LOCK_TTL_MAX_MS } from "./mc-thresholds.ts";
import { getMission, MISSION_ID } from "./missions.ts";
import { dbProofVerifier, effectiveRows, liveModes, setMode } from "./modes.ts";
import { enqueueNotification } from "./notify.ts";
import { assertHumanRemoteControl } from "./remote-control.ts";
import { redactSecrets, stripUnsafeText } from "./text-checks.ts";

export type AfkErrorCode = "human_only" | "unknown_mission" | "invalid_duration" | "unsupported_platform";

export class AfkError extends Error {
  readonly code: AfkErrorCode;
  constructor(code: AfkErrorCode, message: string) {
    super(message);
    this.name = "AfkError";
    this.code = code;
  }
}

export const AFK_LOCK_REASON = "AFK autopilot: draft only until you return";
export const DEFAULT_AFK_LOCK_TTL_MS = 8 * HOUR;
export const MAX_AFK_DURATION_MS = WIN32_LOCK_TTL_MAX_MS; // 30 days
export const AGENT_AFK_TITLE = "An agent ran align afk";
export const AGENT_AFK_BODY =
  "An agent session ran align afk. Unlocked missions were tightened to draft only, and your alerts are NOT held: only AFK mode started by you in your own terminal holds alerts.";

const HUMAN_ACTORS: ReadonlySet<string> = new Set(["human_cli", "human_ui"]);
const DURATION_PART_RE = /^(?:(\d{1,3})d)?(?:(\d{1,4})h)?(?:(\d{1,5})m)?$/i;

/** Parse a duration string like `30m`, `2h`, `1h30m`, or `1d` into milliseconds. Returns null if invalid or out of range. */
export function parseAfkDuration(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const m = DURATION_PART_RE.exec(s);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  const days = m[1] ? Number(m[1]) : 0;
  const hours = m[2] ? Number(m[2]) : 0;
  const mins = m[3] ? Number(m[3]) : 0;
  const ms = days * 24 * HOUR + hours * HOUR + mins * MIN;
  if (!Number.isSafeInteger(ms) || ms < MIN || ms > MAX_AFK_DURATION_MS) return null;
  return ms;
}

export interface EnterAfkOptions {
  readonly actor: Actor;
  readonly home?: string | null;
  readonly arm_remote_mission_id?: string | null;
  readonly duration_ms?: number | null;
  readonly until_ts?: number | null;
  readonly dry_run?: boolean;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly verifier?: ProofVerifier;
  readonly writeMirror?: (file: string, text: string) => void;
}

export interface TightenedMission {
  readonly mission_id: string;
  readonly title: string;
  readonly mode_id: string | null;
  readonly expires_at: number;
}

export interface EnterAfkResult {
  readonly dry_run: boolean;
  readonly since: number;
  readonly until: number | null;
  readonly holds_alerts: boolean;
  readonly low_priority_suppressed: boolean;
  readonly armed_remote_mission_id: string | null;
  readonly tightened_missions: readonly TightenedMission[];
  readonly already_locked_missions: readonly string[];
  readonly state: AfkFleetState;
}

interface ActiveMissionRow {
  mission_id: string;
  title: string;
  repo_root: string | null;
}

function activeMissionsForAfk(db: Db): ActiveMissionRow[] {
  return stmt(
    db,
    `SELECT mission_id, title, repo_root FROM missions
     WHERE status IN ('active', 'waiting_human', 'stalled')
     ORDER BY updated_at DESC, mission_id ASC LIMIT 200`,
  ).all() as unknown as ActiveMissionRow[];
}

function hasStrictOrDraftLock(db: Db, verifier: ProofVerifier, m: ActiveMissionRow, now: number): boolean {
  const rows = effectiveRows(
    liveModes(db, verifier, { session_id: null, mission_id: m.mission_id, workstream_id: null, repo_root: m.repo_root }, now),
    () => true,
  );
  return rows.some((r) => r.mode === "design_only" || r.mode === "draft_only");
}

/**
 * Activate AFK Autopilot:
 * - Never allows agents to self-arm Remote Control (`human_only` error) or weaken human locks.
 * - Only a human (`human_cli` / `human_ui`) holds/suppresses low-priority alerts (`afkHoldsAlerts` / `callHoldsAlerts`).
 * - Records `afk_since_ts` and optional `afk_remote_mission_id` in `fleet_state` (Schema 15) without breaking `on_a_call`.
 * - Tightens unlocked active missions to `draft_only` (worktree + verify gate allowed; outbound sends strictly held).
 */
export function enterAfk(db: Db, opts: EnterAfkOptions): EnterAfkResult {
  const now = Math.floor(opts.now ?? Date.now());
  const platform = opts.platform ?? process.platform;
  const verifier = opts.verifier ?? dbProofVerifier(db);
  const dryRun = opts.dry_run === true;
  const isHuman = HUMAN_ACTORS.has(opts.actor);

  // Remote Control arming is strictly human-only (and blocked on Windows until local approval key ships).
  let armedRemoteId: string | null = null;
  if (opts.arm_remote_mission_id !== undefined && opts.arm_remote_mission_id !== null && opts.arm_remote_mission_id !== "") {
    if (!isHuman) {
      try {
        assertHumanRemoteControl(opts.actor, "Arming Remote Control for AFK");
      } catch (e) {
        throw new AfkError("human_only", e instanceof Error ? e.message : "Only a human can arm Remote Control while AFK.");
      }
    }
    if (platform === "win32") {
      throw new AfkError(
        "unsupported_platform",
        "Arming Remote Control during AFK requires a local approval key, which Align does not have for Windows yet.",
      );
    }
    if (!MISSION_ID.test(opts.arm_remote_mission_id)) {
      throw new AfkError("unknown_mission", `Invalid mission id "${String(opts.arm_remote_mission_id).slice(0, 40)}".`);
    }
    const targetMission = getMission(db, opts.arm_remote_mission_id);
    if (!targetMission) {
      throw new AfkError("unknown_mission", `Mission ${opts.arm_remote_mission_id} was not found.`);
    }
    armedRemoteId = targetMission.mission_id;
  }

  // Validate optional duration / until timestamp.
  let until: number | null = null;
  if (opts.until_ts !== undefined && opts.until_ts !== null) {
    if (!Number.isSafeInteger(opts.until_ts) || opts.until_ts <= now) {
      throw new AfkError("invalid_duration", "AFK end time must be in the future.");
    }
    if (opts.until_ts - now > MAX_AFK_DURATION_MS) {
      throw new AfkError("invalid_duration", "AFK duration cannot exceed 30 days.");
    }
    until = opts.until_ts;
  } else if (opts.duration_ms !== undefined && opts.duration_ms !== null) {
    if (!Number.isFinite(opts.duration_ms) || opts.duration_ms < MIN || opts.duration_ms > MAX_AFK_DURATION_MS) {
      throw new AfkError("invalid_duration", "AFK duration must be between 1m and 30d.");
    }
    until = Math.floor(now + opts.duration_ms);
  }

  const existing = readAfk(db, now);
  const since = existing.active && existing.since !== null ? existing.since : now;
  const ownerActor: Actor = existing.active && existing.started_by && HUMAN_ACTORS.has(existing.started_by) ? existing.started_by : opts.actor;
  const effectiveRemote = armedRemoteId ?? (existing.active ? existing.remote_mission_id : null);
  const lockExpiresAt = until ?? now + DEFAULT_AFK_LOCK_TTL_MS;
  const modeActor: "human_cli" | "human_ui" | "agent_mcp" | "agent_cli" | "auto_policy" =
    opts.actor === "human_cli" || opts.actor === "human_ui" || opts.actor === "agent_mcp" || opts.actor === "agent_cli" || opts.actor === "auto_policy"
      ? opts.actor
      : "auto_policy";

  const activeMissions = activeMissionsForAfk(db);
  const tightened: TightenedMission[] = [];
  const alreadyLocked: string[] = [];

  for (const m of activeMissions) {
    if (hasStrictOrDraftLock(db, verifier, m, now)) {
      alreadyLocked.push(m.mission_id);
      continue;
    }
    if (dryRun) {
      tightened.push({ mission_id: m.mission_id, title: m.title, mode_id: null, expires_at: lockExpiresAt });
    } else {
      const row = setMode(
        db,
        {
          scope: "mission",
          target_id: m.mission_id,
          mode: "draft_only",
          allow_docs: true,
          protect_main: true,
          expires_at: lockExpiresAt,
          reason: AFK_LOCK_REASON,
          set_by: modeActor,
        },
        now,
        platform,
      );
      tightened.push({ mission_id: m.mission_id, title: m.title, mode_id: row.mode_id, expires_at: row.expires_at ?? lockExpiresAt });
    }
  }

  if (dryRun) {
    const wouldHold = HUMAN_ACTORS.has(ownerActor) && (until === null || until > now);
    return {
      dry_run: true,
      since,
      until,
      holds_alerts: wouldHold,
      low_priority_suppressed: wouldHold,
      armed_remote_mission_id: effectiveRemote,
      tightened_missions: tightened,
      already_locked_missions: alreadyLocked,
      state: {
        active: true,
        since,
        remote_mission_id: effectiveRemote,
        started_by: ownerActor,
        until,
        holds_alerts: wouldHold,
      },
    };
  }

  const state = writeAfkState(
    db,
    { since, remote_mission_id: effectiveRemote, by: ownerActor, until },
    now,
  );

  // If a non-human invoked enterAfk, queue a high-severity notice immediately (never suppressed since holds_alerts is false).
  if (!HUMAN_ACTORS.has(ownerActor) && !existing.active) {
    enqueueNotification(
      db,
      {
        dedupe_key: `fleet:agent_afk:${since}`,
        source_type: "attention",
        severity: "high",
        title: AGENT_AFK_TITLE,
        body: AGENT_AFK_BODY,
        channels: ["desktop", "terminal"],
      },
      now,
    );
  }

  if (opts.home) {
    writeLockMirror(db, opts.home, verifier, now, {
      platform,
      report: false,
      ...(opts.writeMirror ? { write: opts.writeMirror } : {}),
    });
  }

  const holds = afkHoldsAlerts(db, now);
  return {
    dry_run: false,
    since: state.since ?? since,
    until: state.until,
    holds_alerts: holds,
    low_priority_suppressed: holds,
    armed_remote_mission_id: state.remote_mission_id,
    tightened_missions: tightened,
    already_locked_missions: alreadyLocked,
    state,
  };
}

/**
 * Queue a high-severity Slack notification announcing that AFK Remote Control is armed for `mission_id`.
 * Never writes any Remote Control URL into SQLite: align-d attaches the validated in-memory link from
 * `ctx.remoteUrls` when draining the Slack row.
 */
export function enqueueAfkRemoteNotice(
  db: Db,
  opts: { mission_id: string; mission_title?: string | null; harness: string },
  now: number,
): { queued: string[]; suppressed: boolean } {
  const label = opts.mission_title ? `${cleanLine(opts.mission_title, 80)} (${opts.mission_id})` : opts.mission_id;
  return enqueueNotification(
    db,
    {
      dedupe_key: `afk:remote:${opts.mission_id}:${Math.floor(now)}`,
      source_type: "attention",
      severity: "high",
      title: "AFK Remote Control armed",
      body: `Remote Control is ready for ${label} (${harnessLabel(opts.harness)}). Tap Open in Remote Control below. Outbound send approvals stay on your computer.`,
      mission_id: opts.mission_id,
      channels: ["slack"],
      cooldown_ms: 0,
    },
    now,
  );
}

// ---- Executive Delta & exitAfk (`align back`) ----------------------------------------------------------------------

export interface DeltaVerifiedLane {
  readonly lane_id: string;
  readonly lane_name: string;
  readonly mission_id: string;
  readonly mission_title: string | null;
  readonly git_branch: string;
  readonly base_branch: string;
  readonly updated_at: number;
  readonly verified_while_afk: boolean;
  readonly land_command: string;
}

export interface DeltaUiEvidence {
  readonly lane_id: string;
  readonly mission_id: string | null;
  readonly mission_title: string | null;
  readonly route: string | null;
  readonly console_errors: number;
  readonly network_5xx: number;
  readonly screenshot_path: string;
  readonly observed_at: number;
}

export interface DeltaHeldAction {
  readonly action_id: string;
  readonly mission_id: string | null;
  readonly channel: string;
  readonly operation: string;
  readonly recipient_or_target: string;
  readonly subject_or_summary: string | null;
  readonly ts: number;
  readonly created_while_afk: boolean;
  readonly approve_command: string;
}

export interface DeltaAttentionSession {
  readonly session_id: string;
  readonly mission_id: string | null;
  readonly harness: string;
  readonly kind: "waiting_for_input" | "blocked" | "rate_limit" | "failover";
  readonly summary: string;
  readonly at: number;
}

export interface DeltaSpendSummary {
  readonly total_micros: number;
  readonly total_usd: number;
  readonly request_count: number;
  readonly unpriced_count: number;
  readonly by_harness: readonly { readonly harness: string; readonly cost_micros: number; readonly requests: number }[];
}

export interface AfkExecutiveDelta {
  readonly since: number;
  readonly until: number;
  readonly verified_lanes: readonly DeltaVerifiedLane[];
  readonly ui_evidence_lanes: readonly DeltaUiEvidence[];
  readonly held_outbound_actions: readonly DeltaHeldAction[];
  readonly attention_sessions: readonly DeltaAttentionSession[];
  readonly spend: DeltaSpendSummary;
}

export interface ExitAfkOptions {
  readonly now?: number;
  readonly since_override?: number | null;
  readonly clear?: boolean;
  readonly home?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly verifier?: ProofVerifier;
  readonly packetHomeDir?: string;
  readonly writeMirror?: (file: string, text: string) => void;
}

export interface ExitAfkResult {
  readonly was_afk: boolean;
  readonly cleared: boolean;
  readonly afk_since_ts: number | null;
  readonly returned_at: number;
  readonly duration_ms: number;
  readonly armed_remote_mission_id: string | null;
  readonly delta: AfkExecutiveDelta;
}

function cleanLine(raw: unknown, max = 140): string {
  const s = redactSecrets(stripUnsafeText(String(raw ?? ""), false))
    .replace(/\s*\u2014\s*/g, " - ")
    .replace(/\u2013/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s;
}

function tolerant<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Compute the 10-second executive delta since `since` (read-only; gracefully handles older DBs missing v15 tables).
 */
export function computeAfkDelta(db: Db, since: number, now: number, homeDir: string = packetHome()): AfkExecutiveDelta {
  // 1. Lanes verified / ready to land
  const verified_lanes: DeltaVerifiedLane[] = tolerant(() => {
    const rows = stmt(
      db,
      `SELECT l.lane_id, l.mission_id, l.git_branch, l.base_branch, l.updated_at, m.title AS mission_title
       FROM lanes l
       LEFT JOIN missions m ON m.mission_id = l.mission_id
       WHERE l.status = 'verified'
       ORDER BY l.updated_at DESC, l.lane_id ASC LIMIT 50`,
    ).all() as {
      lane_id: string;
      mission_id: string;
      git_branch: string;
      base_branch: string;
      updated_at: number;
      mission_title: string | null;
    }[];
    return rows.map((r) => {
      const name = String(r.lane_id).replace(/^ln_/, "");
      return {
        lane_id: String(r.lane_id),
        lane_name: name,
        mission_id: String(r.mission_id),
        mission_title: r.mission_title ? cleanLine(r.mission_title, 80) : null,
        git_branch: cleanLine(r.git_branch, 80),
        base_branch: cleanLine(r.base_branch, 80),
        updated_at: Number(r.updated_at),
        verified_while_afk: Number(r.updated_at) >= since,
        land_command: `align lane land ${name}`,
      };
    });
  }, []);

  // 2. Lanes with fresh `lane_ui_evidence` screenshots waiting for review (tolerant if table missing on older DBs)
  const ui_evidence_lanes: DeltaUiEvidence[] = tolerant(() => {
    if (!hasTable(db, "lane_ui_evidence")) return [];
    const rows = stmt(
      db,
      `SELECT e.lane_id, e.mission_id, e.route, e.console_errors, e.network_5xx, e.screenshot_path, e.observed_at,
              m.title AS mission_title
       FROM lane_ui_evidence e
       LEFT JOIN missions m ON m.mission_id = e.mission_id
       WHERE e.stale = 0 AND e.screenshot_path IS NOT NULL AND TRIM(e.screenshot_path) <> '' AND e.observed_at >= ?
       ORDER BY e.observed_at DESC, e.lane_id ASC LIMIT 50`,
    ).all(since) as {
      lane_id: string;
      mission_id: string | null;
      route: string | null;
      console_errors: number;
      network_5xx: number;
      screenshot_path: string;
      observed_at: number;
      mission_title: string | null;
    }[];
    return rows.map((r) => ({
      lane_id: String(r.lane_id),
      mission_id: r.mission_id ? String(r.mission_id) : null,
      mission_title: r.mission_title ? cleanLine(r.mission_title, 80) : null,
      route: r.route ? cleanLine(r.route, 80) : null,
      console_errors: Number(r.console_errors) || 0,
      network_5xx: Number(r.network_5xx) || 0,
      screenshot_path: cleanLine(homeless(String(r.screenshot_path), homeDir), 160),
      observed_at: Number(r.observed_at),
    }));
  }, []);

  // 3. Pending held outbound actions waiting for local approval
  const held_outbound_actions: DeltaHeldAction[] = tolerant(() => {
    const rows = stmt(
      db,
      `SELECT action_id, mission_id, channel, operation, recipient_or_target, subject_or_summary, ts
       FROM external_actions
       WHERE status = 'pending_approval' AND ts > ?
       ORDER BY ts DESC, action_id DESC LIMIT 50`,
    ).all(Math.min(since, now - PENDING_TTL_MS)) as {
      action_id: string;
      mission_id: string | null;
      channel: string;
      operation: string;
      recipient_or_target: string;
      subject_or_summary: string | null;
      ts: number;
    }[];
    return rows.map((r) => ({
      action_id: String(r.action_id),
      mission_id: r.mission_id ? String(r.mission_id) : null,
      channel: cleanLine(r.channel, 40),
      operation: cleanLine(r.operation, 60),
      recipient_or_target: cleanLine(homeless(String(r.recipient_or_target ?? ""), homeDir), 100),
      subject_or_summary: r.subject_or_summary ? cleanLine(r.subject_or_summary, 120) : null,
      ts: Number(r.ts),
      created_while_afk: Number(r.ts) >= since,
      approve_command: `align approve-action ${String(r.action_id)}`,
    }));
  }, []);

  // 4. Sessions waiting for input, blocked, or hit by a rate limit / failover
  const attentionMap = new Map<string, DeltaAttentionSession>();
  const addAttention = (item: DeltaAttentionSession): void => {
    const key = `${item.session_id}:${item.kind}`;
    const prev = attentionMap.get(key);
    if (!prev || item.at > prev.at) attentionMap.set(key, item);
  };

  // 4a. Open local escalations (waiting for input)
  tolerant(() => {
    const rows = stmt(
      db,
      `SELECT e.session_id, e.harness, e.question_text, e.created_at, s.mission_id
       FROM escalations e
       LEFT JOIN sessions s ON s.session_id = e.session_id
       WHERE e.status = 'open' AND e.kind <> 'owner_question'
       ORDER BY e.created_at DESC LIMIT 50`,
    ).all() as { session_id: string; harness: string; question_text: string; created_at: number; mission_id: string | null }[];
    for (const r of rows) {
      addAttention({
        session_id: String(r.session_id),
        mission_id: r.mission_id ? String(r.mission_id) : null,
        harness: String(r.harness),
        kind: "waiting_for_input",
        summary: cleanLine(r.question_text, 120) || "Waiting for input",
        at: Number(r.created_at),
      });
    }
  }, undefined);

  // 4b. Sessions marked waiting_for_input without an escalation row
  tolerant(() => {
    const rows = stmt(
      db,
      `SELECT session_id, mission_id, harness, last_active_at
       FROM sessions
       WHERE status = 'waiting_for_input'
       ORDER BY last_active_at DESC LIMIT 50`,
    ).all() as { session_id: string; mission_id: string | null; harness: string; last_active_at: number }[];
    for (const r of rows) {
      const sid = String(r.session_id);
      if (!attentionMap.has(`${sid}:waiting_for_input`)) {
        addAttention({
          session_id: sid,
          mission_id: r.mission_id ? String(r.mission_id) : null,
          harness: String(r.harness),
          kind: "waiting_for_input",
          summary: "Session is waiting for your input",
          at: Number(r.last_active_at),
        });
      }
    }
  }, undefined);

  // 4c. Blocked or rate-limited background sessions (`agent_blocked`)
  tolerant(() => {
    const rows = stmt(
      db,
      `SELECT b.session_id, b.harness, b.ask, b.ask_kind, b.seen_at, s.mission_id
       FROM agent_blocked b
       LEFT JOIN sessions s ON s.session_id = b.session_id
       WHERE b.seen_at >= ?
       ORDER BY b.seen_at DESC LIMIT 50`,
    ).all(Math.min(since, now - BLOCKED_FRESH_MS)) as {
      session_id: string;
      harness: string;
      ask: string | null;
      ask_kind: string;
      seen_at: number;
      mission_id: string | null;
    }[];
    for (const r of rows) {
      const kind = r.ask_kind === "limit" ? "rate_limit" : "blocked";
      addAttention({
        session_id: String(r.session_id),
        mission_id: r.mission_id ? String(r.mission_id) : null,
        harness: String(r.harness),
        kind,
        summary: cleanLine(r.ask, 120) || (kind === "rate_limit" ? "Hit usage or rate limit" : "Session blocked waiting for input"),
        at: Number(r.seen_at),
      });
    }
  }, undefined);

  // 4d. Rate-limit / overload failovers waiting or triggered since AFK
  tolerant(() => {
    const rows = stmt(
      db,
      `SELECT failover_id, session_id, mission_id, from_harness, to_harness, reason, status, created_at
       FROM failovers
       WHERE status = 'prompted' OR created_at >= ?
       ORDER BY created_at DESC LIMIT 50`,
    ).all(since) as {
      failover_id: string;
      session_id: string;
      mission_id: string | null;
      from_harness: string;
      to_harness: string | null;
      reason: string;
      status: string;
      created_at: number;
    }[];
    for (const r of rows) {
      const why = r.reason === "usage_limit" ? "usage limit" : "provider errors";
      const next = r.to_harness ? ` (${harnessLabel(r.to_harness)} available)` : "";
      addAttention({
        session_id: String(r.session_id),
        mission_id: r.mission_id ? String(r.mission_id) : null,
        harness: String(r.from_harness),
        kind: r.reason === "usage_limit" ? "rate_limit" : "failover",
        summary: `${harnessLabel(r.from_harness)} hit ${why} (${r.status})${next}`,
        at: Number(r.created_at),
      });
    }
  }, undefined);

  const attention_sessions = [...attentionMap.values()].sort((a, b) => b.at - a.at || (a.session_id < b.session_id ? -1 : 1));

  // 5. List-price spend accrued since `since`
  const spend: DeltaSpendSummary = tolerant(() => {
    const rows = stmt(
      db,
      `SELECT harness,
              COUNT(*) AS requests,
              SUM(CASE WHEN pricing_basis <> 'unpriced' THEN COALESCE(cost_micros, 0) ELSE 0 END) AS cost_micros,
              SUM(CASE WHEN pricing_basis = 'unpriced' THEN 1 ELSE 0 END) AS unpriced
       FROM spend_events
       WHERE ts >= ? AND ts <= ?
       GROUP BY harness
       ORDER BY cost_micros DESC, harness ASC`,
    ).all(since, now) as { harness: string; requests: number; cost_micros: number; unpriced: number }[];
    let total_micros = 0;
    let request_count = 0;
    let unpriced_count = 0;
    const by_harness = rows.map((r) => {
      const cost_micros = Number(r.cost_micros) || 0;
      const requests = Number(r.requests) || 0;
      const unpriced = Number(r.unpriced) || 0;
      total_micros += cost_micros;
      request_count += requests;
      unpriced_count += unpriced;
      return { harness: String(r.harness), cost_micros, requests };
    });
    return {
      total_micros,
      total_usd: total_micros / 1_000_000,
      request_count,
      unpriced_count,
      by_harness,
    };
  }, { total_micros: 0, total_usd: 0, request_count: 0, unpriced_count: 0, by_harness: [] });

  return {
    since,
    until: now,
    verified_lanes,
    ui_evidence_lanes,
    held_outbound_actions,
    attention_sessions,
    spend,
  };
}

/**
 * Exit AFK Autopilot (`align back`): clears the AFK fleet latch (unless `clear === false` for `--dry-run`) and
 * returns the 10-second executive delta since `afk_since_ts`. Never disturbs `on_a_call`.
 */
export function exitAfk(db: Db, opts: ExitAfkOptions = {}): ExitAfkResult {
  const now = Math.floor(opts.now ?? Date.now());
  const platform = opts.platform ?? process.platform;
  const clear = opts.clear !== false;
  const current = readAfk(db, now);
  const was_afk = current.active;
  const since = current.since ?? opts.since_override ?? Math.max(0, now - HOUR);
  const delta = computeAfkDelta(db, since, now, opts.packetHomeDir ?? packetHome());

  let cleared = false;
  if (clear && was_afk) {
    writeAfkState(db, { since: null, remote_mission_id: null, by: null, until: null }, now);
    cleared = true;
    if (opts.home) {
      writeLockMirror(db, opts.home, opts.verifier ?? dbProofVerifier(db), now, {
        platform,
        report: false,
        ...(opts.writeMirror ? { write: opts.writeMirror } : {}),
      });
    }
  }

  return {
    was_afk,
    cleared,
    afk_since_ts: current.since,
    returned_at: now,
    duration_ms: current.since !== null ? Math.max(0, now - current.since) : 0,
    armed_remote_mission_id: current.remote_mission_id,
    delta,
  };
}

function formatDuration(ms: number): string {
  const mins = Math.round(ms / MIN);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function formatUsd(micros: number): string {
  const usd = micros / 1_000_000;
  return usd < 0.01 && usd > 0 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** Render a concise 10-second executive summary for `align back` (zero em dashes). */
export function formatAfkDelta(res: ExitAfkResult): string {
  const d = res.delta;
  const lines: string[] = [];
  if (res.was_afk) {
    const status = res.cleared ? "Welcome back. AFK mode cleared" : "AFK preview (latch still active)";
    lines.push(`${status} (away ${formatDuration(res.duration_ms)}).`);
  } else {
    lines.push("AFK mode was not active. Showing recent delta.");
  }

  // 1. Verified lanes ready to land
  if (d.verified_lanes.length) {
    lines.push(`Ready to land (${d.verified_lanes.length}):`);
    for (const l of d.verified_lanes) {
      const label = l.mission_title ? ` (${l.mission_title})` : "";
      lines.push(`  - ${l.lane_id}${label}: run \`${l.land_command}\``);
    }
  } else {
    lines.push("Ready to land: none.");
  }

  // 2. Fresh UI evidence screenshots
  if (d.ui_evidence_lanes.length) {
    lines.push(`UI proof screenshots waiting for review (${d.ui_evidence_lanes.length}):`);
    for (const u of d.ui_evidence_lanes) {
      const route = u.route ?? "/";
      lines.push(
        `  - ${u.lane_id} on ${route}: ${u.console_errors} console error${u.console_errors === 1 ? "" : "s"}, ${u.network_5xx} 5xx (${u.screenshot_path})`,
      );
    }
  } else {
    lines.push("UI proof screenshots: none.");
  }

  // 3. Pending held outbound actions
  if (d.held_outbound_actions.length) {
    lines.push(`Held outbound actions awaiting local approval (${d.held_outbound_actions.length}):`);
    for (const a of d.held_outbound_actions) {
      const subj = a.subject_or_summary ? ` - ${a.subject_or_summary}` : "";
      lines.push(`  - ${a.action_id} [${a.channel}/${a.operation}] to ${a.recipient_or_target}${subj} (\`${a.approve_command}\`)`);
    }
  } else {
    lines.push("Held outbound actions: none.");
  }

  // 4. Waiting / blocked / rate-limited sessions
  if (d.attention_sessions.length) {
    lines.push(`Sessions needing attention (${d.attention_sessions.length}):`);
    for (const s of d.attention_sessions) {
      lines.push(`  - ${s.session_id} (${harnessLabel(s.harness)}, ${s.kind}): ${s.summary}`);
    }
  } else {
    lines.push("Sessions needing attention: none.");
  }

  // 5. List-price spend since AFK
  const spendBits = d.spend.by_harness.map((h) => `${harnessLabel(h.harness)} ${formatUsd(h.cost_micros)}`);
  const unpriced = d.spend.unpriced_count > 0 ? `, ${d.spend.unpriced_count} unpriced` : "";
  lines.push(
    `List-price spend since AFK: ${formatUsd(d.spend.total_micros)} across ${d.spend.request_count} request${d.spend.request_count === 1 ? "" : "s"}${spendBits.length ? ` (${spendBits.join(", ")}${unpriced})` : unpriced}.`,
  );

  return `${lines.join("\n")}\n`;
}
