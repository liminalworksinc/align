// Cross-Harness Baton Relay (`relayMissionBaton`, Governed Launch PR 3, Spec Section 3 Pillar 4A).
//
// Atomically hands an active mission and its `align lane` worktree + file leases from one coding harness to another
// (`claude-code` <-> `codex`) with zero dual-writer conflict:
//   1. Validates mission, target harness (`claude-code` or `codex`), and actor (human CLI/UI or approved failover).
//   2. Materializes/refreshes the mission's verified <= 2.4 KB `HandoffPacketV1` (`engine/handoff.ts`).
//   3. Pauses outgoing live session(s) on that lane/mission and records `handoff_sha` / `handoff_at` so two harnesses
//      never fight over the same worktree.
//   4. Transfers ownership of the existing `align lane` worktree and leases cleanly to the incoming harness (or falls
//      back to the mission folder when no lane exists).
//   5. Calls `buildLaunchSpec` (`engine/launch.ts`) for the target harness/mode (respecting any stricter live human
//      lock on the mission/repo) and records the new launch via `recordLaunch` (`engine/launch.ts`).
//
// Supports `--dry-run` cleanly: zero DB mutations, zero latch files, zero spawned processes.
import crypto from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import type { Actor, ProofVerifier } from "./confirm.ts";
import type { FailoverDispatch } from "./dispatch.ts";
import { batonFailoverDispatch, getFailover } from "./failover.ts";
import { buildHandoff, materializeHandoff, PACKET_JSON_MAX_BYTES, packetHome } from "./handoff.ts";
import {
  buildLaunchSpec,
  LaunchError,
  markLaunchEnded,
  newLaunchId,
  recordLaunch,
  type HumanLaunchActor,
  type LaunchSpec,
} from "./launch.ts";
import { laneForPath, listLanes, type LaneRow } from "./lanes.ts";
import { control, harnessLabel } from "./mailbox.ts";
import { getMission, LIVE_STATUSES, MISSION_ID, normalizeHarness } from "./missions.ts";
import { dbProofVerifier, effectiveRows, liveModes } from "./modes.ts";
import {
  LAUNCH_EFFORTS,
  LAUNCH_EXEC_MODES,
  LAUNCH_MODES,
  LAUNCH_TIERS,
  type LaunchEffort,
  type LaunchExecMode,
  type LaunchHarness,
  type LaunchMode,
  type LaunchTier,
  type WorkspaceLaunchPolicy,
} from "./recipes.ts";
import { preflightRemoteControl } from "./remote-control.ts";
import { redactSecrets, stripUnsafeText } from "./text-checks.ts";

export type RelayActor = HumanLaunchActor | "human_remote" | "failover_approved" | "agent_cli" | "agent_mcp" | "auto_policy";

export type RelayErrorCode =
  | "unknown_mission"
  | "archived_mission"
  | "unsupported_harness"
  | "unauthorized_actor"
  | "human_only"
  | "unknown_lane"
  | "handoff_failed"
  | "invalid_option";

export class RelayError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode, message: string) {
    super(message);
    this.name = "RelayError";
    this.code = code;
  }
}

export interface RelayBatonOptions {
  readonly mission_id: string;
  readonly to: string;
  readonly actor: RelayActor;
  /** Optional failover row id proving this relay is an approved failover (required for `failover_approved` / `human_remote`). */
  readonly failover_id?: string | null;
  readonly from_harness?: string | null;
  readonly from_session_id?: string | null;
  readonly lane_id?: string | null;
  readonly cwd?: string | null;
  readonly mode?: LaunchMode;
  readonly tier?: LaunchTier;
  readonly model?: string | null;
  readonly effort?: LaunchEffort;
  readonly budget_usd?: number | null;
  readonly exec_mode?: LaunchExecMode;
  readonly name?: string | null;
  readonly note?: string | null;
  readonly dry_run?: boolean;
  readonly workspace_policy?: WorkspaceLaunchPolicy | null;
  readonly base_env?: NodeJS.ProcessEnv;
}

export interface RelayBatonDeps {
  readonly home?: string | null;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly verifier?: ProofVerifier;
  readonly packetHomeDir?: string;
  readonly newSessionId?: () => string;
  readonly localTerminal?: boolean;
}

export interface RelayBatonResult {
  readonly ok: true;
  readonly dry_run: boolean;
  readonly mission_id: string;
  readonly mission_title: string;
  readonly from_harness: string | null;
  readonly to_harness: LaunchHarness;
  readonly lane_id: string | null;
  readonly worktree_path: string | null;
  readonly leased_globs: readonly string[];
  readonly outgoing_paused: readonly string[];
  readonly handoff: {
    readonly sha256: string;
    readonly bytes: number;
    readonly md: string;
  };
  readonly launch_id: string | null;
  readonly session_id: string | null;
  readonly spec: LaunchSpec;
  readonly warnings: readonly string[];
}

const HUMAN_ACTORS: ReadonlySet<string> = new Set<HumanLaunchActor>(["human_cli", "human_ui"]);
const LIVE_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;
const MODE_STRICTNESS: Readonly<Record<LaunchMode, number>> = { design_only: 3, draft_only: 2, gated: 1 };

function parseLeases(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((g): g is string => typeof g === "string" && g.length > 0) : [];
  } catch {
    return [];
  }
}

function cleanNote(raw: string | null | undefined, max = 300): string | null {
  if (typeof raw !== "string") return null;
  const s = redactSecrets(stripUnsafeText(raw, false))
    .replace(/\s*\u2014\s*/g, " - ")
    .replace(/\u2013/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s;
}

/** Build the Turn-0 prompt passed to the incoming harness with the verified `HandoffPacketV1` Markdown. */
export function buildBatonPrompt(input: {
  mission_id: string;
  from_harness: string | null;
  to_harness: LaunchHarness;
  lane_id: string | null;
  note: string | null;
  handoff_md: string;
}): string {
  const from = input.from_harness ? ` from ${harnessLabel(input.from_harness)}` : "";
  const lane = input.lane_id ? ` in lane ${input.lane_id}` : "";
  const lines = [
    `Baton relay${from} to ${harnessLabel(input.to_harness)} for mission ${input.mission_id}${lane}.`,
    ...(input.note ? [`Note: ${input.note}`] : []),
    "",
    input.handoff_md,
  ];
  return lines.join("\n");
}

function resolveMissionLane(db: Db, mission_id: string, opts: RelayBatonOptions, platform: NodeJS.Platform): LaneRow | null {
  const live = listLanes(db, { live_only: true }).filter((l) => l.mission_id === mission_id);
  if (opts.lane_id) {
    const found = live.find((l) => l.lane_id === opts.lane_id || l.lane_id === `ln_${opts.lane_id}`);
    if (!found) {
      throw new RelayError("unknown_lane", `Live lane "${String(opts.lane_id).slice(0, 50)}" was not found on mission ${mission_id}.`);
    }
    return found;
  }
  if (!live.length) return null;
  if (opts.from_session_id) {
    const owned = live.find((l) => l.owner_session_id === opts.from_session_id);
    if (owned) return owned;
  }
  if (opts.cwd) {
    const byCwd = laneForPath(db, opts.cwd, platform);
    if (byCwd && byCwd.mission_id === mission_id) return byCwd;
  }
  return [...live].sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
}

function findOutgoingSessions(
  db: Db,
  mission_id: string,
  lane: LaneRow | null,
  fromSessionId: string | null,
  targetHarness: LaunchHarness,
  platform: NodeJS.Platform,
): { session_id: string; harness: string }[] {
  const rows = stmt(
    db,
    `SELECT session_id, harness, cwd, status FROM sessions
     WHERE mission_id = ? AND status IN ${LIVE_SQL}
     ORDER BY last_active_at DESC LIMIT 50`,
  ).all(mission_id) as { session_id: string; harness: string; cwd: string | null; status: string }[];

  const picked = new Map<string, { session_id: string; harness: string }>();
  if (fromSessionId) {
    const exact = stmt(db, `SELECT session_id, harness, status FROM sessions WHERE session_id = ? AND status IN ${LIVE_SQL}`).get(fromSessionId) as
      | { session_id: string; harness: string; status: string }
      | undefined;
    if (exact) picked.set(exact.session_id, { session_id: exact.session_id, harness: exact.harness });
  }
  if (lane) {
    if (lane.owner_session_id) {
      const owner = stmt(db, `SELECT session_id, harness, status FROM sessions WHERE session_id = ? AND status IN ${LIVE_SQL}`).get(lane.owner_session_id) as
        | { session_id: string; harness: string; status: string }
        | undefined;
      if (owner) picked.set(owner.session_id, { session_id: owner.session_id, harness: owner.harness });
    }
    for (const r of rows) {
      if (r.cwd && laneForPath(db, r.cwd, platform)?.lane_id === lane.lane_id) {
        picked.set(r.session_id, { session_id: r.session_id, harness: r.harness });
      }
    }
  } else {
    for (const r of rows) {
      const h = normalizeHarness(r.harness) ?? r.harness;
      if (h !== targetHarness) {
        picked.set(r.session_id, { session_id: r.session_id, harness: r.harness });
      }
    }
  }
  return [...picked.values()];
}

function clampToExistingLocks(
  db: Db,
  verifier: ProofVerifier,
  mission_id: string,
  repo_root: string | null,
  requested: LaunchMode,
  now: number,
): { mode: LaunchMode; clampedWarning: string | null } {
  const rows = effectiveRows(
    liveModes(db, verifier, { session_id: null, mission_id, workstream_id: null, repo_root }, now),
    () => true,
  );
  let effective = requested;
  let stricter: LaunchMode | null = null;
  for (const r of rows) {
    if (r.mode === "design_only" || r.mode === "draft_only" || r.mode === "gated") {
      if (MODE_STRICTNESS[r.mode] > MODE_STRICTNESS[effective]) {
        effective = r.mode;
        stricter = r.mode;
      }
    }
  }
  return {
    mode: effective,
    clampedWarning: stricter
      ? `Existing lock holds mission ${mission_id} at ${stricter}; relay preserved ${stricter} instead of loosening to ${requested}.`
      : null,
  };
}

/**
 * Execute an atomic cross-harness Baton Relay on a mission (or preview with `dry_run: true`).
 */
export function relayMissionBaton(db: Db, opts: RelayBatonOptions, deps: RelayBatonDeps = {}): RelayBatonResult {
  const now = Math.floor((deps.now ?? Date.now)());
  const platform = deps.platform ?? process.platform;
  const verifier = deps.verifier ?? dbProofVerifier(db);
  const dryRun = opts.dry_run === true;
  const warnings: string[] = [];

  // 1. Validate actor, mission, target harness, mode, exec_mode.
  const isHuman = HUMAN_ACTORS.has(opts.actor);
  const isFailoverActor = opts.actor === "failover_approved" || opts.actor === "human_remote";
  if (!isHuman && !isFailoverActor) {
    throw new RelayError(
      "unauthorized_actor",
      "Baton relay can only be started by a human (human_cli or human_ui) or an approved failover, never directly by an agent.",
    );
  }
  const execMode: LaunchExecMode = opts.exec_mode ?? "bg";
  if (!(LAUNCH_EXEC_MODES as readonly string[]).includes(execMode)) {
    throw new RelayError("invalid_option", `Invalid exec_mode "${String(execMode)}". Use interactive, bg, tmux, remote, or headless.`);
  }
  if (execMode === "remote" && !isHuman) {
    throw new RelayError("human_only", "Remote Control relay can only be started by a human (human_cli or human_ui).");
  }
  if (typeof opts.mission_id !== "string" || !MISSION_ID.test(opts.mission_id)) {
    throw new RelayError("unknown_mission", `Invalid mission id "${String(opts.mission_id ?? "").slice(0, 40)}".`);
  }
  const normTo = normalizeHarness(opts.to);
  if (normTo !== "claude-code" && normTo !== "codex") {
    throw new RelayError(
      "unsupported_harness",
      `Unsupported relay target "${String(opts.to ?? "").slice(0, 40)}". Baton relay supports claude-code (claude) and codex.`,
    );
  }
  const toHarness: LaunchHarness = normTo;
  if (isFailoverActor) {
    if (typeof opts.failover_id !== "string" || !opts.failover_id.trim()) {
      throw new RelayError(
        "unauthorized_actor",
        "Failover baton relay requires a non-empty failover_id with an approved switch decision.",
      );
    }
    const fo = getFailover(db, opts.failover_id.trim());
    if (
      !fo ||
      fo.mission_id !== opts.mission_id ||
      fo.status !== "dispatched" ||
      fo.decided_at === null ||
      (fo.to_harness !== null && normalizeHarness(fo.to_harness) !== toHarness)
    ) {
      throw new RelayError("unauthorized_actor", "Failover approval could not be verified for this mission.");
    }
  }

  const mission = getMission(db, opts.mission_id);
  if (!mission) {
    throw new RelayError("unknown_mission", `Mission ${opts.mission_id} was not found.`);
  }
  if (mission.status === "archived") {
    throw new RelayError("archived_mission", `Mission ${opts.mission_id} is archived and cannot be relayed.`);
  }

  const requestedMode: LaunchMode = opts.mode ?? "draft_only";
  if (!(LAUNCH_MODES as readonly string[]).includes(requestedMode)) {
    throw new RelayError("invalid_option", `Invalid relay mode "${String(requestedMode)}". Use design_only, draft_only, or gated.`);
  }
  if (opts.tier !== undefined && !(LAUNCH_TIERS as readonly string[]).includes(opts.tier)) {
    throw new RelayError("invalid_option", `Invalid tier "${String(opts.tier)}".`);
  }
  if (opts.effort !== undefined && !(LAUNCH_EFFORTS as readonly string[]).includes(opts.effort)) {
    throw new RelayError("invalid_option", `Invalid effort "${String(opts.effort)}".`);
  }

  // Never weaken existing human locks on the mission/repo.
  const clamped = clampToExistingLocks(db, verifier, mission.mission_id, mission.repo_root, requestedMode, now);
  if (clamped.clampedWarning) warnings.push(clamped.clampedWarning);
  const effectiveMode = clamped.mode;

  // Resolve lane (if any) and outgoing live sessions.
  const lane = resolveMissionLane(db, mission.mission_id, opts, platform);
  const outgoing = findOutgoingSessions(db, mission.mission_id, lane, opts.from_session_id ?? null, toHarness, platform);
  const fromHarness = normalizeHarness(opts.from_harness ?? lane?.owner_harness ?? outgoing[0]?.harness ?? null);

  // 2. Build or materialize the verified <= 2.4 KB HandoffPacketV1.
  const homeDir = deps.packetHomeDir ?? packetHome();
  let handoffSha: string;
  let handoffBytes: number;
  let handoffMd: string;
  if (dryRun) {
    const built = buildHandoff(db, mission.mission_id, now, homeDir, verifier);
    if (!built) throw new RelayError("handoff_failed", `Could not build handoff packet for mission ${mission.mission_id}.`);
    handoffSha = built.sha256;
    handoffBytes = built.bytes;
    handoffMd = built.md;
  } else {
    const stored = materializeHandoff(db, mission.mission_id, now, homeDir, verifier);
    if (!stored) throw new RelayError("handoff_failed", `Could not materialize handoff packet for mission ${mission.mission_id}.`);
    handoffSha = stored.packet_sha256;
    handoffBytes = Buffer.byteLength(stored.packet_json, "utf8");
    handoffMd = stored.packet_md;
  }
  if (handoffBytes > PACKET_JSON_MAX_BYTES) {
    throw new RelayError("handoff_failed", `Handoff packet exceeded ${PACKET_JSON_MAX_BYTES} bytes.`);
  }

  // Preflight check when relaying into Remote Control mode.
  if (execMode === "remote") {
    const pre = preflightRemoteControl(toHarness, opts.base_env, { platform });
    for (const w of pre.warnings) warnings.push(w);
  }

  // 5a. Build LaunchSpec before committing mutations so any validation/policy failure writes nothing.
  const launchId = newLaunchId();
  const incomingSessionId = toHarness === "claude-code" ? (deps.newSessionId ?? crypto.randomUUID)() : null;
  const workCwd = lane ? lane.worktree_path : (mission.repo_root ?? opts.cwd ?? null);
  const note = cleanNote(opts.note);
  const batonPrompt = buildBatonPrompt({
    mission_id: mission.mission_id,
    from_harness: fromHarness,
    to_harness: toHarness,
    lane_id: lane?.lane_id ?? null,
    note,
    handoff_md: handoffMd,
  });

  const launchActor: HumanLaunchActor = opts.actor === "human_ui" ? "human_ui" : "human_cli";
  let spec: LaunchSpec;
  try {
    spec = buildLaunchSpec({
      harness: toHarness,
      recipe: "relay",
      mission_id: mission.mission_id,
      lane_cwd: workCwd,
      lane_port: lane ? lane.port_start : null,
      mode: effectiveMode,
      tier: opts.tier ?? "standard",
      tier_explicit: opts.tier !== undefined,
      model: opts.model ?? null,
      effort: opts.effort ?? "high",
      budget_usd: opts.budget_usd ?? null,
      exec_mode: execMode,
      prompt: batonPrompt,
      session_id: incomingSessionId,
      name: opts.name ?? mission.mission_id,
      remote_name: execMode === "remote" ? mission.mission_id : null,
      workspace_policy: opts.workspace_policy ?? null,
      actor: launchActor,
      base_env: opts.base_env,
    });
  } catch (e) {
    if (e instanceof LaunchError) {
      throw new RelayError(e.code === "human_only" ? "human_only" : "invalid_option", e.message);
    }
    throw e;
  }
  for (const w of spec.warnings) {
    if (!warnings.includes(w)) warnings.push(w);
  }

  const leasedGlobs = lane ? parseLeases(lane.leased_globs_json) : [];
  const outgoingIds = outgoing.map((s) => s.session_id);

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      mission_id: mission.mission_id,
      mission_title: mission.title,
      from_harness: fromHarness,
      to_harness: toHarness,
      lane_id: lane?.lane_id ?? null,
      worktree_path: workCwd,
      leased_globs: leasedGlobs,
      outgoing_paused: outgoingIds,
      handoff: { sha256: handoffSha, bytes: handoffBytes, md: handoffMd },
      launch_id: null,
      session_id: incomingSessionId,
      spec,
      warnings,
    };
  }

  // 3 & 4 & 5b. Atomically pause outgoing sessions, transfer lane ownership, and record the new launch.
  const controlActor: Actor =
    opts.actor === "human_ui" ? "human_ui" : opts.actor === "human_remote" ? "human_remote" : opts.actor === "failover_approved" ? "auto_policy" : "human_cli";
  const handoffReason = `handed off to ${harnessLabel(toHarness)} via align relay`;
  const paused: string[] = [];

  tx(db, () => {
    for (const s of outgoing) {
      control(
        db,
        deps.home ?? null,
        { session_id: s.session_id, action: "pause", reason: handoffReason },
        now,
        deps.localTerminal ?? false,
        { origin: "manual", by: controlActor },
      );
      stmt(db, "UPDATE sessions SET handoff_sha = ?, handoff_at = ? WHERE session_id = ?").run(handoffSha, now, s.session_id);
      paused.push(s.session_id);
      // Mark any open launch records for the outgoing session as ended.
      const openLaunches = stmt(db, "SELECT launch_id FROM launches WHERE session_id = ? AND ended_at IS NULL").all(s.session_id) as {
        launch_id: string;
      }[];
      for (const l of openLaunches) markLaunchEnded(db, l.launch_id, now);
    }

    if (lane) {
      // Transfer ownership of the exact same worktree and leases to the incoming harness.
      // For Claude Code, owner_session_id is immediately bound to the pre-assigned UUID; for Codex, owner_session_id is
      // cleared so `claimLaneOwner` binds the incoming Codex session cleanly on start.
      stmt(
        db,
        "UPDATE lanes SET owner_session_id = ?, owner_harness = ?, updated_at = MAX(updated_at, ?) WHERE lane_id = ? AND status IN ('active', 'verified')",
      ).run(incomingSessionId, toHarness, now, lane.lane_id);
    }
  });

  const launchRow = recordLaunch(
    db,
    {
      launch_id: launchId,
      mission_id: mission.mission_id,
      lane_id: lane?.lane_id ?? null,
      session_id: incomingSessionId,
      harness: toHarness,
      recipe: "relay",
      exec_mode: spec.effective.exec_mode,
      launched_by: launchActor,
      policy_digest: spec.policy_digest,
    },
    now,
  );

  return {
    ok: true,
    dry_run: false,
    mission_id: mission.mission_id,
    mission_title: mission.title,
    from_harness: fromHarness,
    to_harness: toHarness,
    lane_id: lane?.lane_id ?? null,
    worktree_path: workCwd,
    leased_globs: leasedGlobs,
    outgoing_paused: paused,
    handoff: { sha256: handoffSha, bytes: handoffBytes, md: handoffMd },
    launch_id: launchRow.launch_id,
    session_id: incomingSessionId,
    spec,
    warnings,
  };
}

export interface FailoverBatonDeps extends RelayBatonDeps {
  readonly exec_mode?: Exclude<LaunchExecMode, "remote">;
  readonly mode?: LaunchMode;
  readonly tier?: LaunchTier;
  readonly effort?: LaunchEffort;
  readonly workspace_policy?: WorkspaceLaunchPolicy | null;
  readonly base_env?: NodeJS.ProcessEnv;
  /** Optional process starter invoked after `relayMissionBaton` transfers the lane and records the launch. */
  readonly spawn?: (res: RelayBatonResult) => Promise<{ ok: boolean; note?: string; handle?: string | null }>;
}

/**
 * Create a `FailoverDispatch` backed by `relayMissionBaton` so a usage/rate-limit failover executes the atomic
 * cross-harness Baton lane handoff cleanly.
 */
export function createFailoverBatonDispatch(deps: FailoverBatonDeps = {}): FailoverDispatch {
  return batonFailoverDispatch(async (db, input, now) => {
    try {
      const matched = stmt(
        db,
        `SELECT failover_id FROM failovers
         WHERE mission_id = ? AND status = 'dispatched' AND decided_at = ?
           AND (? IS NULL OR session_id = ?)
         ORDER BY created_at DESC, failover_id DESC LIMIT 1`,
      ).get(input.mission_id, now, input.from_session_id ?? null, input.from_session_id ?? null) as { failover_id: string } | undefined;
      const res = relayMissionBaton(
        db,
        {
          mission_id: input.mission_id,
          to: input.harness,
          actor: "failover_approved",
          failover_id: matched?.failover_id ?? null,
          from_harness: input.from_harness,
          from_session_id: input.from_session_id,
          mode: deps.mode ?? "draft_only",
          tier: deps.tier ?? "standard",
          effort: deps.effort ?? "high",
          exec_mode: deps.exec_mode ?? "bg",
          note: input.task,
          workspace_policy: deps.workspace_policy ?? null,
          base_env: deps.base_env,
        },
        { ...deps, now: () => now },
      );

      if (deps.spawn) {
        const started = await deps.spawn(res);
        if (!started.ok) {
          if (res.launch_id) markLaunchEnded(db, res.launch_id, now);
          return {
            ok: false,
            note: started.note || `Baton relay prepared lane for ${harnessLabel(res.to_harness)} but failed to start it.`,
            session_id: res.session_id,
            launch_id: res.launch_id,
          };
        }
      }

      const lanePart = res.lane_id ? ` in lane ${res.lane_id}` : "";
      const launchPart = res.launch_id ? ` (launch ${res.launch_id})` : "";
      return {
        ok: true,
        note: `Passed baton to ${harnessLabel(res.to_harness)}${lanePart}${launchPart}.`,
        session_id: res.session_id,
        launch_id: res.launch_id,
      };
    } catch (e) {
      const msg = e instanceof RelayError ? e.message : `Could not pass baton to ${harnessLabel(input.harness)}.`;
      return { ok: false, note: msg, session_id: null };
    }
  });
}
