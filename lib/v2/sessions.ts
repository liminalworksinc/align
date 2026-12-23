import { caps } from "./config";
import { sessionCapError } from "./creation";
import { all, audit, get, run, sql, touchWs, tx } from "./db";
import { takeDurable } from "./limits";
import { V2Error, badRequest, conflict, notFound } from "./errors";
import { event } from "./events";
import { markStorageCleanup } from "./excerpt-retention.mts";
import { nowIso, sha256hex } from "./ids";
import { goalCore, goalObj, goalRow, transferFor, type GoalRow } from "./goals";
import { sessionPlans } from "./plan-reach";
import { authorize, canReadGoal, type PolicyPrincipal } from "./policy";
import { stopStatuses, writeDirective, type StopStatus } from "./directives";
import type { DevicePrincipal } from "./devices";
import type { Principal } from "./http";
import { memberName, memberPrincipal, need } from "./workspaces";
import { expireStoppedSessionTargets, holdNewlyBound } from "./requests";
import { personName } from "./retention";
import { homeTeamId } from "./spend-home";
import { closeSessionQuestions } from "./questions-store";
import { budgetBurn, budgetStamp, observeTeamCrossingsInTx } from "./budgets";
import { shareAgainText, shareAgainWords, sharingStoppedText } from "./share-again.mts";
import { b64url, iso, nonNegInt, oneOf, optInt, optOneOf, optStr, str, type Body } from "./validate";
import {
  CANONICAL_HARNESSES,
  ENFORCEMENT_TIERS,
  METERING_FIDELITIES,
  normalizeHarness,
  type CanonicalHarness,
  type EnforcementTier,
  type MeteringFidelity,
} from "./core.mts";
import { EPOCH_ORIGINS, type EpochOrigin } from "./epoch-origin.mts";
import { isSample, SAMPLE_AGENT_NOTE } from "./sample-data";

// Shared sessions, binding epochs and usage. docs/v2/WIRE.md "Shared sessions".
// A session belongs to the device (and user) that shared it: any other caller gets 404 for its key, except that any
// live device of that user may delete its history (deleteSession).
// Audit rows for session actions name the actor but not the session key, so deleting a session's history leaves no
// row that mentions it.

export interface SessionRow {
  ws_id: string;
  session_key: string;
  user_id: string;
  device_id: string | null;
  harness: CanonicalHarness;
  repo_key: string;
  repo_alias: string | null;
  title: string | null;
  started_at: string;
  state: "shared" | "suspended" | "stopped";
  stopped_at: string | null;
  /** Why a stopped session ended when its person did not stop it: its device signed out (lib/v2/devices.ts), or its
   *  person was removed from the workspace or left it (lib/v2/lifecycle.ts). Nothing can reach it any more. */
  ended_reason: EndedReason | null;
  governing_goal_id: string | null;
  governing_alignment_id: string | null;
  agent_stopped: number;
  conflicts: number;
  work_signals: number | null;
  analysis_deleted_at: string | null;
  enforcement_tier?: EnforcementTier | null;
  metering_fidelity?: MeteringFidelity | null;
  bypasses_pre_tool_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface DefaultHarnessCapabilities {
  enforcement_tier: EnforcementTier;
  metering_fidelity: MeteringFidelity;
  bypasses_pre_tool: readonly string[];
}

const DEFAULT_HARNESS_CAPABILITIES: Readonly<Record<CanonicalHarness, DefaultHarnessCapabilities>> = {
  "claude-code": { enforcement_tier: "hard_fail_closed", metering_fidelity: "exact_tokens", bypasses_pre_tool: [] },
  codex: { enforcement_tier: "hard_fail_closed", metering_fidelity: "exact_tokens", bypasses_pre_tool: ["web_search"] },
  antigravity: { enforcement_tier: "hard_fail_closed", metering_fidelity: "exact_tokens", bypasses_pre_tool: [] },
  cursor: { enforcement_tier: "hard_fail_closed", metering_fidelity: "partial_unmetered", bypasses_pre_tool: [] },
  "gemini-cli": { enforcement_tier: "hard_fail_closed", metering_fidelity: "exact_tokens", bypasses_pre_tool: [] },
  opencode: { enforcement_tier: "hard_fail_closed", metering_fidelity: "plugin_reported", bypasses_pre_tool: [] },
};

const MAX_BYPASS_ITEMS = 20;
const MAX_BYPASS_ITEM_LEN = 64;

export function hasCapabilityColumns(): boolean {
  return (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= 39;
}

function parseBypassList(raw: unknown, fieldName: string): string[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      throw badRequest(`${fieldName} must be valid JSON array of tool names`);
    }
  }
  if (!Array.isArray(list)) throw badRequest(`${fieldName} must be an array of tool names`);
  if (list.length > MAX_BYPASS_ITEMS) throw badRequest(`${fieldName} may have at most ${MAX_BYPASS_ITEMS} items`);
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") throw badRequest(`each entry in ${fieldName} must be a string`);
    const cleaned = item.trim();
    if (!cleaned || cleaned.length > MAX_BYPASS_ITEM_LEN) {
      throw badRequest(`each entry in ${fieldName} must be 1 to ${MAX_BYPASS_ITEM_LEN} characters`);
    }
    if (!out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

function parseSessionCapabilities(b: Body): {
  enforcement_tier: EnforcementTier | null;
  metering_fidelity: MeteringFidelity | null;
  bypasses_pre_tool_json: string | null;
} {
  const nested = b.capabilities && typeof b.capabilities === "object" && !Array.isArray(b.capabilities) ? (b.capabilities as Body) : null;
  const src: Body = nested ? { ...nested, ...b } : b;
  const enforcement_tier = optOneOf(src, "enforcement_tier", ENFORCEMENT_TIERS);
  const metering_fidelity = optOneOf(src, "metering_fidelity", METERING_FIDELITIES);
  let bypasses_pre_tool_json: string | null = null;
  if (src.bypasses_pre_tool !== undefined && src.bypasses_pre_tool !== null) {
    bypasses_pre_tool_json = JSON.stringify(parseBypassList(src.bypasses_pre_tool, "bypasses_pre_tool"));
  } else if (src.bypasses_pre_tool_json !== undefined && src.bypasses_pre_tool_json !== null) {
    bypasses_pre_tool_json = JSON.stringify(parseBypassList(src.bypasses_pre_tool_json, "bypasses_pre_tool_json"));
  }
  return { enforcement_tier, metering_fidelity, bypasses_pre_tool_json };
}

function storedBypassList(json: string | null | undefined, fallback: readonly string[]): string[] {
  if (json === null || json === undefined) return [...fallback];
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) return parsed;
  } catch {
    /* fall back to defaults */
  }
  return [...fallback];
}

export function sessionCapabilities(s: Pick<SessionRow, "harness" | "enforcement_tier" | "metering_fidelity" | "bypasses_pre_tool_json">) {
  const defaults = DEFAULT_HARNESS_CAPABILITIES[s.harness] ?? DEFAULT_HARNESS_CAPABILITIES["claude-code"];
  const enforcement_tier = s.enforcement_tier ?? defaults.enforcement_tier;
  const metering_fidelity = s.metering_fidelity ?? defaults.metering_fidelity;
  const bypasses_pre_tool = storedBypassList(s.bypasses_pre_tool_json, defaults.bypasses_pre_tool);
  const bypasses_pre_tool_json = s.bypasses_pre_tool_json ?? JSON.stringify(bypasses_pre_tool);
  return { enforcement_tier, metering_fidelity, bypasses_pre_tool, bypasses_pre_tool_json };
}

/** Whether Align can block this session's tools (a stop or a hold): its app asks Align before each one. */
export const canBlockTools = (s: Parameters<typeof sessionCapabilities>[0]) => sessionCapabilities(s).enforcement_tier === "hard_fail_closed";

interface EpochRow {
  ws_id: string;
  session_key: string;
  epoch_id: string;
  goal_id: string | null;
  goal_version_at_start: number | null;
  starts_at: string;
  ends_at: string | null;
  root_turn: string | null;
  cause: string;
  origin: EpochOrigin | null;
  authority: "none" | "own" | "pod" | "alignment";
  alignment_id: string | null;
  spend_team_id: string | null;
}

export type EndedReason = "device_signed_out" | "member_removed";

/**
 * End sessions nothing can deliver a stop, a resume or a release to any more (inside the caller's tx()): each one still
 * shared (or suspended) is stopped as stop-sharing would stop it (open epoch closed, no governing goal), marked with
 * why, and the requests still waiting on it expire, each target marked with the same reason (a request no device can
 * answer never stays open, and it says its sessions ended rather than that its goal closed). Its history
 * stays. A goal hold already set on the machine stays until the developer runs `align stop-sharing`; a stop stays
 * until a resume from here reaches it, once the session is shared again (`align stop-sharing` never lifts it: LIM-2441).
 * Used when a device is revoked (lib/v2/devices.ts) and when a member leaves or is removed (lib/v2/lifecycle.ts).
 * Returns how many ended.
 */
export function endSessions(live: { ws_id: string; session_key: string }[], reason: EndedReason, at: string): number {
  for (const s of live) {
    run("UPDATE v2_epochs SET ends_at = ? WHERE ws_id = ? AND session_key = ? AND ends_at IS NULL", at, s.ws_id, s.session_key);
    run(
      `UPDATE v2_sessions SET state = 'stopped', stopped_at = COALESCE(stopped_at, ?), ended_reason = ?, governing_goal_id = NULL,
         governing_alignment_id = NULL, work_signals = NULL, updated_at = ? WHERE ws_id = ? AND session_key = ?`,
      at,
      reason,
      at,
      s.ws_id,
      s.session_key,
    );
    // The target keeps why it expired (C3-1): the request then says its sessions ended, never that the goal closed.
    run(
      "UPDATE v2_request_targets SET state = 'expired', ended_reason = ?, updated_at = ? WHERE ws_id = ? AND session_key = ? AND state IN ('sent','received')",
      reason,
      at,
      s.ws_id,
      s.session_key,
    );
    closeSessionQuestions(s.ws_id, s.session_key, at);
  }
  return live.length;
}

/** The refusal for a time a device sent that lies too far ahead of the server's clock: its clock is off (400
 *  clock_skew with the server's time, as a refresh gets), never a bare bad_request. */
function clockSkew(field: string, sent: string) {
  const minutes = Math.round((Date.parse(sent) - Date.now()) / 60_000);
  return new V2Error(400, "clock_skew", `${field} is ${minutes} minutes ahead of the server's clock; this device's clock is off`, { server_time: nowIso() });
}

const epochOut = (e: EpochRow) => ({ epoch_id: e.epoch_id, goal_id: e.goal_id, goal_version_at_start: e.goal_version_at_start, starts_at: e.starts_at, ends_at: e.ends_at, origin: e.origin });

export const sessionRow = (ws: string, key: string) => get<SessionRow>("SELECT * FROM v2_sessions WHERE ws_id = ? AND session_key = ?", ws, key);
export const openEpoch = (ws: string, key: string) => get<EpochRow>("SELECT * FROM v2_epochs WHERE ws_id = ? AND session_key = ? AND ends_at IS NULL", ws, key);

/** The session if this caller owns it (the device that shared it, or its user on the web), else 404. */
export function ownSession(pp: PolicyPrincipal, p: Principal, key: string): SessionRow {
  const s = sessionRow(pp.wsId, key);
  if (!s) throw notFound();
  need(pp, "session.manage", { kind: "session", ownerId: s.user_id });
  if (p.kind === "device" && s.device_id !== p.deviceId) throw notFound();
  return s;
}

const shareOut = (s: SessionRow) => {
  const e = openEpoch(s.ws_id, s.session_key);
  return {
    session_key: s.session_key,
    harness: s.harness,
    state: s.state as "shared" | "suspended" | "stopped",
    current_epoch: e ? epochOut(e) : null,
    ...sessionCapabilities(s),
  };
};

/** Current captured attribution for the owner's hook. No current-home guess can rewrite an existing epoch. */
export async function currentSessionBudget(pp: PolicyPrincipal, key: string, attribution = false) {
  const s = sessionRow(pp.wsId, key);
  if (!s) throw notFound();
  need(pp, "session.manage", { kind: "session", ownerId: s.user_id });
  const e = openEpoch(pp.wsId, key);
  if (s.state !== "shared" || !e) return null;
  const g = e.goal_id ? goalRow(pp.wsId, e.goal_id) : null;
  if (e.goal_id && (!g || !canReadGoal(pp, goalObj(g)))) return null;
  const team = g ? g.pod_id : e.spend_team_id;
  if (!team || pp.wsRole !== "owner" && !pp.pods.has(team)) return null;
  if (attribution) {
    const t = get<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, team);
    const month = new Date().toISOString().slice(0, 7);
    return t ? { epoch_id: e.epoch_id, team: t, month, budget_stamp: budgetStamp(pp.wsId, team, month) } : null;
  }
  return { epoch_id: e.epoch_id, ...await budgetBurn(pp, team) };
}

export async function putSession(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  need(pp, "session.share");
  // A sample's agent is told by its key (lib/v2/sample.ts), so no device may send one.
  if (isSample(key)) throw badRequest("This session key belongs to a sample.");
  const rawHarness = str(b, "harness", 64);
  const harness = normalizeHarness(rawHarness);
  if (!harness) throw badRequest(`harness must be one of ${CANONICAL_HARNESSES.join(", ")}`);
  const capabilities = parseSessionCapabilities(b);
  const repoKey = b64url(b, "repo_key", 43, 43);
  const alias = optStr(b, "repo_alias", 100);
  const startedAt = iso(b, "started_at");
  if (Date.parse(startedAt) > Date.now() + FUTURE_SKEW_MS) throw clockSkew("started_at", startedAt);
  // A title is a person's words, and no release covers it: the field is still accepted from older clients, never stored.
  optStr(b, "title", 200);
  const title = null;
  const at = nowIso();
  const out = await tx(() => {
    const capCols = hasCapabilityColumns();
    if (!capCols && harness !== "claude-code" && harness !== "codex") {
      throw badRequest("harness must be claude-code or codex on this database schema version");
    }
    const defaults = DEFAULT_HARNESS_CAPABILITIES[harness];
    need(memberPrincipal(pp.wsId, pp.userId), "session.share"); // again, inside the transaction
    touchWs(pp.wsId);
    const s = sessionRow(pp.wsId, key);
    const ended = s?.state === "stopped" && (s.ended_reason === "device_signed_out" ? s.device_id !== dev.deviceId : s.ended_reason === "member_removed");
    if (s && ended && s.user_id === dev.user.id) {
      // The session ended because the machine that shared it signed out, or because its person left the workspace (and
      // has been let back in): the same person's machine, paired again (it still derives the same session key from its
      // local secret), shares it again from now on. File names start off: their person turns them on again in the browser.
      if (s.harness !== harness || s.repo_key !== repoKey) throw conflict("session_conflict", "This session key was shared with a different harness or repo");
      if (capCols) {
        run(
          `UPDATE v2_sessions SET device_id = ?, state = 'shared', stopped_at = NULL, ended_reason = NULL,
             work_signals = NULL, repo_alias = ?, title = ?,
             enforcement_tier = COALESCE(?, enforcement_tier), metering_fidelity = COALESCE(?, metering_fidelity),
             bypasses_pre_tool_json = COALESCE(?, bypasses_pre_tool_json), updated_at = ?
           WHERE ws_id = ? AND session_key = ?`,
          dev.deviceId,
          alias,
          title,
          capabilities.enforcement_tier,
          capabilities.metering_fidelity,
          capabilities.bypasses_pre_tool_json,
          at,
          pp.wsId,
          key,
        );
      } else {
        run(
          "UPDATE v2_sessions SET device_id = ?, state = 'shared', stopped_at = NULL, ended_reason = NULL, work_signals = NULL, repo_alias = ?, title = ?, updated_at = ? WHERE ws_id = ? AND session_key = ?",
          dev.deviceId,
          alias,
          title,
          at,
          pp.wsId,
          key,
        );
      }
      audit(pp.wsId, dev.user.id, "session.shared_again", null, at);
    } else if (s) {
      if (s.user_id !== dev.user.id) throw notFound();
      // A session its person stopped sharing stays stopped, whichever of their devices asks (C4-8): the same answer the
      // device that shared it gets, not a 404 that reads as "another device holds it".
      if (s.state === "stopped") throw conflict("sharing_stopped", "Sharing was stopped for this session");
      if (s.device_id !== dev.deviceId) throw notFound();
      if (s.harness !== harness || s.repo_key !== repoKey) throw conflict("session_conflict", "This session key was shared with a different harness or repo");
      if (capCols) {
        run(
          `UPDATE v2_sessions SET repo_alias = ?, title = ?,
             enforcement_tier = COALESCE(?, enforcement_tier), metering_fidelity = COALESCE(?, metering_fidelity),
             bypasses_pre_tool_json = COALESCE(?, bypasses_pre_tool_json), updated_at = ?
           WHERE ws_id = ? AND session_key = ?`,
          alias,
          title,
          capabilities.enforcement_tier,
          capabilities.metering_fidelity,
          capabilities.bypasses_pre_tool_json,
          at,
          pp.wsId,
          key,
        );
      } else {
        run("UPDATE v2_sessions SET repo_alias = ?, title = ?, updated_at = ? WHERE ws_id = ? AND session_key = ?", alias, title, at, pp.wsId, key);
      }
    } else {
      // Hosted: at most ALIGN_MAX_SESSIONS_PER_DEVICE_DAY new sessions per device in any 24 hours (counted durably, so
      // deleting a session doesn't give the slot back).
      const c = caps();
      if (c && !takeDurable([{ key: `sessions-device:${dev.deviceId}`, max: c.sessionsPerDeviceDay, windowMs: 24 * 3600 * 1000 }])) throw sessionCapError(c.sessionsPerDeviceDay);
      if (capCols) {
        run(
          `INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, enforcement_tier, metering_fidelity, bypasses_pre_tool_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?, ?, ?, ?)`,
          pp.wsId,
          key,
          dev.user.id,
          dev.deviceId,
          harness,
          repoKey,
          alias,
          title,
          startedAt,
          capabilities.enforcement_tier ?? defaults.enforcement_tier,
          capabilities.metering_fidelity ?? defaults.metering_fidelity,
          capabilities.bypasses_pre_tool_json ?? JSON.stringify(defaults.bypasses_pre_tool),
          at,
          at,
        );
      } else {
        run(
          `INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?)`,
          pp.wsId,
          key,
          dev.user.id,
          dev.deviceId,
          harness,
          repoKey,
          alias,
          title,
          startedAt,
          at,
          at,
        );
      }
      // The workspace's first shared session, and each person's first in it.
      event("first_session_captured", { ws: pp.wsId, user: dev.user.id, props: { harness }, at });
      event("member_first_session_captured", { ws: pp.wsId, user: dev.user.id, props: { harness }, at });
    }
    return shareOut(sessionRow(pp.wsId, key)!);
  });
  if (out.state === "stopped") throw conflict("sharing_stopped", "Sharing was stopped for this session");
  return out;
}

const EPOCH_ID = /^ep_[A-Za-z0-9_-]{22,64}$/;
/** How far ahead of the server's clock a time from a device may lie. */
export const FUTURE_SKEW_MS = 5 * 60 * 1000;

function recordedEpochOrigin(ws: string, key: string, cause: string, origin: EpochOrigin | null, goalId: string | null): EpochOrigin | null {
  const directiveOrigin = origin === "alignment" || origin === "switch_request";
  const suggestionWithoutGoal = !goalId && (origin === "suggested_rule" || origin === "suggested_agent" || origin === "suggested_model");
  if (cause === "manual") return directiveOrigin || suggestionWithoutGoal ? null : origin;
  if (!/^directive:dir_[a-z2-7]{24}$/.test(cause)) throw badRequest('cause must be "manual" or "directive:<dir_id>"');
  const id = cause.slice(10);
  const directive = get<{ kind: string | null; goal_id: string | null }>(
    `SELECT d.kind, d.goal_id FROM v2_directive_targets t LEFT JOIN v2_directives d ON d.ws_id = t.ws_id AND d.id = t.directive_id
     WHERE t.ws_id = ? AND t.directive_id = ? AND t.session_key = ?`, ws, id, key,
  );
  if (!directive) throw badRequest("cause names a directive that was not sent to this session");
  if (!directiveOrigin) return null;
  if (origin === "alignment") {
    return directive.kind === "binding_changed" && goalId && directive.goal_id === goalId ? origin : null;
  }
  const accepted = directive.kind === "request" && get(
    `SELECT 1 FROM v2_requests r JOIN v2_request_targets t ON t.ws_id = r.ws_id AND t.request_id = r.id
     WHERE r.ws_id = ? AND r.directive_id = ? AND r.type = 'switch_goal' AND r.target_goal_id = ?
       AND t.session_key = ? AND t.state = 'accepted' AND t.auto_accepted = 0`, ws, id, goalId, key,
  );
  return accepted ? origin : null;
}

export function openBindingEpoch(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  // The role as it is when the epoch is written: a person made a viewer meanwhile opens none.
  return tx(() => recordBindingEpoch(memberPrincipal(pp.wsId, pp.userId), dev, key, b));
}

function recordBindingEpoch(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  const s = ownSession(pp, dev, key);
  if (s.state === "stopped") throw sharingStopped(s);
  const epochId = str(b, "epoch_id", 70);
  if (!EPOCH_ID.test(epochId)) throw badRequest("epoch_id must be ep_ followed by 22+ url-safe characters");
  const goalId = b.goal_id === null || b.goal_id === undefined ? null : str(b, "goal_id", 64);
  const startsAt = iso(b, "starts_at");
  const rootTurn = optStr(b, "root_turn", 200);
  const cause = str(b, "cause", 80);
  const origin = recordedEpochOrigin(pp.wsId, key, cause, optOneOf(b, "origin", EPOCH_ORIGINS), goalId);
  // The version of this goal the session's agent has in its context (null: none). An older CLI does not say.
  const inContext = b.in_context === undefined ? undefined : optInt(b, "in_context");

  const same = get<EpochRow>("SELECT * FROM v2_epochs WHERE ws_id = ? AND session_key = ? AND epoch_id = ?", pp.wsId, key, epochId);
  if (same) {
    const originConflict = same.origin !== null && origin !== null && same.origin !== origin;
    if (same.goal_id === goalId && same.starts_at === startsAt && same.root_turn === rootTurn && same.cause === cause && !originConflict) return epochOut(same);
    throw conflict("epoch_conflict", "This epoch id was already used with different values");
  }
  // A viewer changes nothing, so opens no spending period, with a goal or without one. Repeating a stored one, above, does
  // not change anything.
  need(pp, "session.share");

  if (Date.parse(startsAt) > Date.now() + FUTURE_SKEW_MS) throw clockSkew("starts_at", startsAt);
  // A start stored in the future came from a clock that ran ahead: an epoch from the corrected clock moves it back
  // (below, in the transaction) instead of waiting for real time to catch up.
  const futureStart = Date.parse(s.started_at) > Date.now();
  if (Date.parse(startsAt) < Date.parse(s.started_at) && !futureStart) throw badRequest("starts_at is before the session started");

  // Authority for the binding: own goal, pod goal, or an approved allocation transfer for this session.
  let authority: EpochRow["authority"] = "none";
  let alignmentId: string | null = null;
  let version: number | null = null;
  let behind: GoalRow | null = null;
  if (goalId) {
    const g = goalRow(pp.wsId, goalId);
    if (!g || !canReadGoal(pp, goalObj(g))) throw notFound();
    const transfer = transferFor(pp.wsId, key, goalId);
    const d = authorize(pp, "goal.bind", { kind: "bind", goal: goalObj(g), hasTransfer: !!transfer });
    if (!d.ok) throw new V2Error(d.status, d.code, d.message);
    if (g.status !== "active") throw conflict("goal_not_active", "That goal is no longer active");
    authority = g.owner_id === pp.userId ? "own" : g.pod_id && pp.pods.has(g.pod_id) ? "pod" : "alignment";
    alignmentId = authority === "alignment" ? transfer : null;
    version = Math.min(inContext || g.version, g.version);
    if (inContext !== undefined && inContext !== g.version) behind = g;
  }

  const at = nowIso();
  touchWs(pp.wsId);
  const open = openEpoch(pp.wsId, key);
  const lastEnd = get<{ m: string | null }>("SELECT MAX(ends_at) AS m FROM v2_epochs WHERE ws_id = ? AND session_key = ?", pp.wsId, key)?.m ?? null;
  if (open && startsAt < open.starts_at) throw conflict("epoch_overlap", "starts_at is before the current epoch started");
  if (lastEnd && startsAt < lastEnd) throw conflict("epoch_overlap", "starts_at is before the last epoch ended");
  if (open) run("UPDATE v2_epochs SET ends_at = ? WHERE ws_id = ? AND session_key = ? AND epoch_id = ?", startsAt, pp.wsId, key, open.epoch_id);
  closeSessionQuestions(pp.wsId, key, at); // a question is about the binding it was asked under
  if (startsAt < s.started_at) run("UPDATE v2_sessions SET started_at = ? WHERE ws_id = ? AND session_key = ?", startsAt, pp.wsId, key);
  run(
    `INSERT INTO v2_epochs (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, root_turn, cause, origin, authority, alignment_id, created_at, spend_team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pp.wsId,
    key,
    epochId,
    goalId,
    version,
    startsAt,
    rootTurn,
    cause,
    origin,
    authority,
    alignmentId,
    at,
    goalId ? null : homeTeamId(pp.wsId, pp.userId),
  );
  // Picking a goal ends a suspension. A manual binding to another goal ends any governing goal.
  const cur = sessionRow(pp.wsId, key)!;
  const keepGoverning = cur.governing_goal_id !== null && cur.governing_goal_id === goalId;
  run(
    "UPDATE v2_sessions SET state = 'shared', governing_goal_id = ?, governing_alignment_id = ?, updated_at = ? WHERE ws_id = ? AND session_key = ?",
    keepGoverning ? cur.governing_goal_id : null,
    keepGoverning ? cur.governing_alignment_id : null,
    at,
    pp.wsId,
    key,
  );
  // A held goal holds this session too.
  if (goalId) holdNewlyBound(pp.wsId, goalId, key);
  // Its agent does not have the goal's version now (it was shared from a terminal, say, or opened offline from an older
  // copy): sent to it like a launch, so its machine confirms when the agent has it. The same time as the period's marks
  // it as this one's (lib/v2/plan-reach.ts, lib/v2/value.ts).
  if (behind) writeDirective(pp.wsId, "goal_version", [key], goalCore(behind), null, undefined, at);
  // First value: the first time a session in this workspace is bound to a goal.
  if (goalId && authority !== "none") event("first_session_bound", { ws: pp.wsId, user: pp.userId, props: { harness: cur.harness, authority }, at });
  return epochOut(get<EpochRow>("SELECT * FROM v2_epochs WHERE ws_id = ? AND session_key = ? AND epoch_id = ?", pp.wsId, key, epochId)!);
}

const QUERY_SOURCES = ["main", "subagent", "auxiliary", "unknown"] as const;
const BASES = ["api_usd", "subscription_included", "workspace_credits", "estimated_list_usd", "unknown"] as const;
const SOURCES = ["otel", "transcript", "rollout"] as const;
export const USAGE_FIELDS = ["epoch_id", "ts", "model", "query_source", "input", "output", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_unsplit", "basis", "est_list_usd_micros", "price_table_version", "source"] as const;

type UsageRow = Record<(typeof USAGE_FIELDS)[number] | "request_key", string | number | null>;

/** The most one row may count: a row is one request to a model, so a billion tokens of one kind or an estimate of a
 *  million US dollars is a broken client, never real use (the largest context windows are a few million tokens). */
export const MAX_ROW_TOKENS = 1_000_000_000;
export const MAX_ROW_USD_MICROS = 1_000_000_000_000;

function usageRowIn(v: unknown, i: number): UsageRow {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest(`rows[${i}] must be an object`);
  const b = v as Body;
  try {
    return {
      request_key: b64url(b, "request_key", 16, 128),
      epoch_id: str(b, "epoch_id", 70),
      ts: iso(b, "ts"),
      model: str(b, "model", 100),
      query_source: oneOf(b, "query_source", QUERY_SOURCES),
      input: nonNegInt(b, "input", MAX_ROW_TOKENS),
      output: nonNegInt(b, "output", MAX_ROW_TOKENS),
      cache_read: nonNegInt(b, "cache_read", MAX_ROW_TOKENS),
      cache_write_5m: nonNegInt(b, "cache_write_5m", MAX_ROW_TOKENS),
      cache_write_1h: nonNegInt(b, "cache_write_1h", MAX_ROW_TOKENS),
      cache_write_unsplit: nonNegInt(b, "cache_write_unsplit", MAX_ROW_TOKENS),
      basis: oneOf(b, "basis", BASES),
      est_list_usd_micros: optInt(b, "est_list_usd_micros", MAX_ROW_USD_MICROS),
      price_table_version: optStr(b, "price_table_version", 64),
      source: oneOf(b, "source", SOURCES),
    };
  } catch (e) {
    if (e instanceof V2Error) throw badRequest(`rows[${i}]: ${e.message}`);
    throw e;
  }
}

/** 409 sharing_stopped, with why the session's sharing ended when its person did not stop it (`member_removed`: they
 *  left the workspace or were removed, and may be back; `device_signed_out`), else `ended_reason: null`: a device
 *  that never saw the ending can then say what its user can do (`::align share` once they are back), not that the
 *  session was stopped for good (E2E-AGENT cycle 6 C6-3). */
export const sharingStopped = (s: SessionRow) => new V2Error(409, "sharing_stopped", "Sharing was stopped for this session", { ended_reason: s.ended_reason ?? null });

/** From when this person's usage and stamps no longer count here: null while their role may share. A viewer never changes anything
 *  (specs/align/workspaces.md, Vocabulary), so what they used from the moment they became one is not stored; what they
 *  used before it, as a member, still is. That moment is their latest role change on the audit trail. Without that row
 *  (audit rows are kept 12 months) nothing says when, so nothing counts ("" is before every time). */
export function sharingEndedAt(pp: PolicyPrincipal): string | null {
  if (authorize(pp, "session.share", { kind: "workspace" }).ok) return null;
  return (
    get<{ at: string }>("SELECT at FROM v2_audit WHERE ws_id = ? AND object_id = ? AND action = 'member.role_changed' ORDER BY seq DESC LIMIT 1", pp.wsId, pp.userId)?.at ?? ""
  );
}

/** Idempotent usage batch: INSERT OR IGNORE on (ws, session_key, request_key). The same key with different values is
 *  a conflict and never overwrites; a row whose epoch is unknown or another session's is a conflict too. */
export async function ingestUsage(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  const sharedNow = (by: PolicyPrincipal) => {
    const s = ownSession(by, dev, key);
    if (s.state === "stopped") throw sharingStopped(s);
  };
  sharedNow(pp);
  if (!Array.isArray(b.rows)) throw badRequest("rows must be a list");
  if (b.rows.length > 500) throw new V2Error(413, "too_many_rows", "At most 500 rows per batch");
  const rows = b.rows.map(usageRowIn);
  return tx(() => {
    // Again, inside the transaction: sharing may have stopped, or the person's role changed, while this waited.
    const now = memberPrincipal(pp.wsId, pp.userId);
    sharedNow(now);
    const endedAt = sharingEndedAt(now);
    const at = nowIso();
    const latest = Date.parse(at) + FUTURE_SKEW_MS;
    touchWs(pp.wsId);
    const list = all<{ epoch_id: string; starts_at: string; ends_at: string | null; goal_id: string | null; spend_team_id: string | null }>(
      "SELECT epoch_id, starts_at, ends_at, goal_id, spend_team_id FROM v2_epochs WHERE ws_id = ? AND session_key = ?",
      pp.wsId,
      key,
    );
    const epochs = new Map(list.map((e) => [e.epoch_id, e]));
    // Whether some epoch of this session was open at `t`, i.e. the session was shared then.
    const shared = (t: number) => list.some((e) => Date.parse(e.starts_at) <= t && (e.ends_at === null || t < Date.parse(e.ends_at)));
    let accepted = 0;
    let duplicates = 0;
    let conflicts = 0;
    // The conflicts that were never stored (an unknown epoch, made while the session was not shared, before its epoch
    // started or while its person was a viewer), by key, so the
    // device counts them as not shared (E2E-AGENT cycle 6); a key stored before with other values is not one of them.
    const refused: string[] = [];
    const thisMonth = at.slice(0, 7);
    const touchedEpochs = new Set<string>();
    for (const r of rows) {
      const e = epochs.get(r.epoch_id as string);
      if (!e) {
        conflicts++;
        refused.push(r.request_key as string);
        continue;
      }
      // A row from after its epoch ended, at a time no epoch of this session covers, was made while the session was not
      // shared (its share had ended and it was shared again later): it is never stored (C5-1). A row from after its
      // epoch ended while a later epoch was open is the tail of a turn that started in its epoch, and counts there.
      // Dated more than a few minutes ahead: that computer's clock jumped. The request was made by now at the latest, so
      // it counts now. Kept as sent, it would count in a month that has not come and keep its session "working";
      // refused, its cost would be lost for good, since a device never sends a refused row again.
      const sent = r.ts as string;
      const ts = Date.parse(sent) > latest ? at : sent;
      const t = Date.parse(ts);
      if (endedAt !== null && ts >= endedAt) {
        conflicts++;
        refused.push(r.request_key as string);
        continue;
      }
      // A row from before its epoch started can't have been made in it (in the gap before a re-share, say): never
      // stored either (Z7).
      if (t < Date.parse(e.starts_at)) {
        conflicts++;
        refused.push(r.request_key as string);
        continue;
      }
      if (e.ends_at !== null && t >= Date.parse(e.ends_at) && !shared(t)) {
        conflicts++;
        refused.push(r.request_key as string);
        continue;
      }
      const n = run(
        `INSERT OR IGNORE INTO v2_usage (ws_id, session_key, request_key, ${USAGE_FIELDS.join(", ")}, received_at)
         VALUES (?, ?, ?, ${USAGE_FIELDS.map(() => "?").join(", ")}, ?)`,
        pp.wsId,
        key,
        r.request_key,
        ...USAGE_FIELDS.map((f) => (f === "ts" ? ts : r[f])),
        at,
      );
      if (n) {
        accepted++;
        if (ts.slice(0, 7) === thisMonth && typeof r.est_list_usd_micros === "number" && r.est_list_usd_micros > 0) {
          touchedEpochs.add(e.epoch_id);
        }
        continue;
      }
      const prev = get<Record<string, unknown>>(`SELECT ${USAGE_FIELDS.join(", ")}, received_at FROM v2_usage WHERE ws_id = ? AND session_key = ? AND request_key = ?`, pp.wsId, key, r.request_key);
      // A row that came dated ahead was stored with the time it came.
      const sameTime = prev && (prev.ts === sent || (prev.ts === prev.received_at && Date.parse(sent) > Date.parse(prev.received_at as string) + FUTURE_SKEW_MS));
      if (prev && sameTime && USAGE_FIELDS.every((f) => f === "ts" || prev[f] === r[f])) duplicates++;
      else conflicts++;
    }
    if (conflicts) run("UPDATE v2_sessions SET conflicts = conflicts + ? WHERE ws_id = ? AND session_key = ?", conflicts, pp.wsId, key);
    if (touchedEpochs.size) {
      const teams = new Set<string>();
      for (const epochId of touchedEpochs) {
        const e = epochs.get(epochId);
        if (!e) continue;
        const teamId = e.goal_id ? goalRow(pp.wsId, e.goal_id)?.pod_id : e.spend_team_id;
        if (teamId) teams.add(teamId);
      }
      if (teams.size) observeTeamCrossingsInTx(pp.wsId, teams);
    }
    return { accepted, duplicates, conflicts, refused };
  });
}

/** Stop sharing (future only): no more uploads; the open epoch ends now. History stays until deleted. It is its person's
 *  stop also for a session that had ended (`member_removed`, `device_signed_out`): the reason goes, so it is never
 *  shared again and its refusals say `ended_reason: null` (E2E-AGENT cycle 6). */
export async function stopSharing(pp: PolicyPrincipal, p: Principal, key: string) {
  await tx(() => {
    const current = memberPrincipal(pp.wsId, pp.userId);
    need(current, "workspace.read");
    if (p.kind === "device" && !get(`SELECT 1 FROM v2_device_grants g JOIN v2_devices d ON d.id = g.device_id
      WHERE g.ws_id = ? AND g.device_id = ? AND d.revoked_at IS NULL`, pp.wsId, p.deviceId)) throw notFound();
    ownSession(current, p, key);
    const at = nowIso();
    run("UPDATE v2_epochs SET ends_at = ? WHERE ws_id = ? AND session_key = ? AND ends_at IS NULL", at, pp.wsId, key);
    run(
      "UPDATE v2_sessions SET state = 'stopped', stopped_at = COALESCE(stopped_at, ?), ended_reason = NULL, governing_goal_id = NULL, governing_alignment_id = NULL, work_signals = NULL, updated_at = ? WHERE ws_id = ? AND session_key = ?",
      at,
      at,
      pp.wsId,
      key,
    );
    // Nothing answers the requests still waiting on it now: they expire, as for a session that ended (E2E-AGENT cycle 13).
    expireStoppedSessionTargets(pp.wsId, key, at);
    closeSessionQuestions(pp.wsId, key, at);
    audit(pp.wsId, pp.userId, "session.sharing_stopped", null, at);
  });
  return { session_key: key, state: "stopped" as const };
}

/** The marker a deleted session leaves: a hash of the person who shared it and its key, never either one. */
const deletedKeyHash = (userId: string, key: string) => sha256hex(`deleted-session\0${userId}\0${key}`);
export function wasSessionDeleted(pp: PolicyPrincipal, key: string) {
  return !!get("SELECT 1 FROM v2_deleted_sessions WHERE ws_id = ? AND key_hash = ?", pp.wsId, deletedKeyHash(pp.userId, key));
}

/** Delete shared history: the session, its epochs, usage, directive deliveries and receipts, hard-deleted.
 *  Spend totals change. Directives left with no recipient are removed too. Unlike the session's other calls, any live
 *  device of the person who shared it may do this, not only the device that shared it (C4-1): a re-pair would
 *  otherwise strand the history where only the web could delete it. The audit row names the device that did it. */
export async function deleteSession(pp: PolicyPrincipal, p: Principal, key: string) {
  await tx(() => {
    const current = memberPrincipal(pp.wsId, pp.userId);
    need(current, "workspace.read");
    if (p.kind === "device" && !get(`SELECT 1 FROM v2_device_grants g JOIN v2_devices d ON d.id = g.device_id
      WHERE g.ws_id = ? AND g.device_id = ? AND d.revoked_at IS NULL`, pp.wsId, p.deviceId)) throw notFound();
    const s = sessionRow(pp.wsId, key);
    if (!s) {
      if (wasSessionDeleted(current, key)) {
        throw new V2Error(410, "history_deleted", "This session's shared history was already deleted; nothing is left to delete");
      }
      throw notFound();
    }
    need(current, "session.manage", { kind: "session", ownerId: s.user_id });
    const at = nowIso();
    run("DELETE FROM v2_sessions WHERE ws_id = ? AND session_key = ?", pp.wsId, key);
    run("INSERT OR REPLACE INTO v2_deleted_sessions (ws_id, key_hash, deleted_at) VALUES (?, ?, ?)", pp.wsId, deletedKeyHash(s.user_id, key), at);
    run("DELETE FROM v2_directives WHERE ws_id = ? AND NOT EXISTS (SELECT 1 FROM v2_directive_targets t WHERE t.directive_id = v2_directives.id)", pp.wsId);
    audit(pp.wsId, pp.userId, "session.history_deleted", p.kind === "device" ? p.deviceId : null, at);
    markStorageCleanup(sql);
  });
}

/** How long a stop's reason may be, as a hold's (lib/v2/requests.ts NOTE_MAX). */
const STOP_REASON_MAX = 280;

/** Stop or resume the session's agent (its local stop latch). The session owner or a workspace owner. Who asked and, for
 *  a stop, why are kept with the directive for the Agents page. An agent that is already stopped keeps the stop it has:
 *  a second one writes nothing and is answered with the first (`already`). Resuming a stop someone else made is audited
 *  as session.stop_lifted too: actor, who resumed; object, the person whose stop it was, for their Home. */
export async function setAgentStop(pp: PolicyPrincipal, key: string, stop: boolean, b: Body = {}) {
  const reason = stop ? (optStr(b, "reason", STOP_REASON_MAX) ?? null) : null;
  // Checked in the transaction that writes it: sharing may end while this waits for its turn.
  return tx(() => {
    const s = sessionRow(pp.wsId, key);
    if (!s) throw notFound();
    need(pp, "session.stop", { kind: "session", ownerId: s.user_id });
    if (isSample(key)) throw conflict("sample", SAMPLE_AGENT_NOTE);
    // Never report a stop or resume as sent when nothing can deliver it.
    if (s.ended_reason === "device_signed_out") {
      throw conflict(
        "device_signed_out",
        // The machine offers `::align share` once it is signed in again, as the member_removed refusal says (E2E-AGENT
        // cycle 14, section 5).
        "The machine that shared this session signed out of Align, so its sharing ended and a stop or resume can't reach it. Once that machine is signed in again (align login), ::align share in the session shares it again, and then Stop and Resume here reach it; until then, a stopped session stays stopped.",
      );
    }
    if (s.ended_reason === "member_removed") throw conflict("member_removed", memberRemovedRefusal(pp, s));
    if (s.state === "stopped") throw conflict("sharing_stopped", sharingStoppedRefusal(pp, s));
    const at = nowIso();
    const before = s.agent_stopped ? stopStatuses(pp.wsId, JSON.stringify([key])).get(key) : undefined;
    if (stop && before?.kind === "stop") return { directive_id: before.directive_id, agent_stopped: true, already: stopOut(before) };
    // Not updated_at: a press here is no news from the agent, and heardSessions (lib/v2/plan-reach.ts) reads that as news.
    run("UPDATE v2_sessions SET agent_stopped = ? WHERE ws_id = ? AND session_key = ?", stop ? 1 : 0, pp.wsId, key);
    const directive = writeDirective(pp.wsId, stop ? "stop" : "resume", [key], null, null, { hold: { by: pp.userId, reason, at } });
    // The record names the agent through this directive, never by a key that would outlive its history (lib/v2/record.ts).
    audit(pp.wsId, pp.userId, stop ? "session.agent_stopped" : "session.agent_resumed", directive, at);
    if (!stop && before?.kind === "stop" && before.by && before.by !== pp.userId) audit(pp.wsId, pp.userId, "session.stop_lifted", before.by, at);
    return { directive_id: directive, agent_stopped: stop };
  });
}

/** Why a stop or resume can't reach a session that ended when its person left the workspace, and what shares it again
 *  as things stand (E2E-AGENT cycle 12, section 6: never only "align stop-sharing", which gives the session up): while
 *  they are out, back in the workspace with its machine given the workspace again; once they are back, the Sessions
 *  tab's own words for where that machine stands (lib/v2/share-again.mts, E2E-WEB cycle 13 W1: a signed-out machine
 *  needs align login, never just "has this workspace again"), then Stop and Resume here reach it; and once their
 *  account is deleted, nothing (its devices are gone and nobody else can share it: E2E-WEB cycle 13 C13-1). Its
 *  person is "you" to the reader. */
function memberRemovedRefusal(pp: PolicyPrincipal, s: SessionRow): string {
  const you = s.user_id === pp.userId;
  const user = get<{ name: string }>("SELECT name FROM ba_user WHERE id = ?", s.user_id);
  const name = personName(s.user_id, user?.name);
  const lead = `This session's sharing ended when ${you ? "you" : name} left this workspace, so a stop or resume can't reach it.`;
  if (!user) return `${lead} Their account was deleted, so nothing can share it again.`;
  const member = !!get("SELECT 1 AS x FROM v2_members WHERE ws_id = ? AND user_id = ?", pp.wsId, s.user_id);
  if (!member) {
    return `${lead} Once ${you ? "you are" : `${name} is`} back in the workspace and the machine that shared it has the workspace again, ::align share in that session shares it again, and then Stop and Resume here reach it.`;
  }
  return `${lead} ${shareAgainText(shareAgainWords(sharedFrom(pp.wsId, s.device_id), you ? null : name))} Then Stop and Resume here reach it.`;
}

/** Why a stop or resume can't reach a session that is stopped with no `ended_reason`: its person stopped sharing it (only
 *  they can), for good (E2E-WEB cycle 14 W3). Its person is "you" to the reader; once their account is deleted, nothing
 *  shares their work again. */
function sharingStoppedRefusal(pp: PolicyPrincipal, s: SessionRow): string {
  if (s.user_id === pp.userId) return sharingStoppedText(null);
  const user = get<{ name: string }>("SELECT name FROM ba_user WHERE id = ?", s.user_id);
  return sharingStoppedText(personName(s.user_id, user?.name), { deleted: !user });
}

/** The machine that shared one of the caller's own sessions, as the Sessions tab words how to share it again (W7): its
 *  name, whether it signed out of Align, and whether it has this workspace now (given back on Join or from the Devices
 *  page). Null when no device is left (its person's account was deleted). */
function sharedFrom(wsId: string, deviceId: string | null) {
  const d = deviceId ? get<{ id: string; name: string; revoked_at: string | null }>("SELECT id, name, revoked_at FROM v2_devices WHERE id = ?", deviceId) : undefined;
  if (!d) return null;
  const has = !d.revoked_at && !!get("SELECT 1 AS x FROM v2_device_grants WHERE device_id = ? AND ws_id = ?", d.id, wsId);
  return { id: d.id, name: d.name, signed_out: !!d.revoked_at, has_workspace: has };
}

/** Per session (of `keys`, a JSON list), its spending periods, latest start first. They can share a start time: the one
 *  recorded last comes first. */
export function epochsOf(ws: string, keys: string): Map<string, EpochRow[]> {
  return Map.groupBy(
    all<EpochRow>("SELECT * FROM v2_epochs WHERE ws_id = ? AND session_key IN (SELECT value FROM json_each(?)) ORDER BY session_key, starts_at DESC, rowid DESC", ws, keys),
    (e) => e.session_key,
  );
}

/** A stop or resume as the pages show it: who asked, by name. */
export const stopOut = (s: StopStatus | undefined) => (s ? { ...s, by: s.by ? { id: s.by, name: memberName(s.by) } : null } : null);

const keysOf = (rows: { session_key: string }[]) => JSON.stringify(rows.map((r) => r.session_key));
/** SQLite reads LIMIT -1 as no limit. */
const NO_LIMIT = -1;

/** The sample workspace's agents have no computer behind them, so they are no person's own: owners see them under
 *  everyone's. */
const NO_SAMPLE = "substr(session_key, 1, 7) <> 'sample_'";

/** The caller's own shared sessions in full, newest first (at most `limit`; with `only`, those of these keys). */
export function mySessions(pp: PolicyPrincipal, limit = NO_LIMIT, only: string[] | null = null) {
  const rows = all<SessionRow>(
    `SELECT * FROM v2_sessions WHERE ws_id = ?1 AND user_id = ?2 AND ${NO_SAMPLE} AND (?3 IS NULL OR session_key IN (SELECT value FROM json_each(?3))) ORDER BY started_at DESC, session_key LIMIT ?4`,
    pp.wsId,
    pp.userId,
    only && JSON.stringify(only),
    limit,
  );
  const keys = keysOf(rows);
  const labels = new Map(all<{ session_key: string; name: string; goal_id: string | null; owner_id: string; visibility: "private" | "pod" | "workspace"; pod_id: string | null }>(
    `SELECT s.session_key, p.name, e.goal_id, g.owner_id, g.visibility, g.pod_id FROM v2_sessions s
     JOIN v2_epochs e ON e.ws_id = s.ws_id AND e.session_key = s.session_key AND e.ends_at IS NULL
     LEFT JOIN v2_goals g ON g.ws_id = e.ws_id AND g.id = e.goal_id
     JOIN v2_pods p ON p.ws_id = e.ws_id AND p.id = CASE WHEN e.goal_id IS NULL THEN e.spend_team_id ELSE g.pod_id END
     JOIN v2_team_budgets b ON b.ws_id = p.ws_id AND b.pod_id = p.id AND b.month = ?
     WHERE s.ws_id = ? AND s.user_id = ? AND (? = 'owner' OR EXISTS (SELECT 1 FROM v2_pod_members pm WHERE pm.ws_id = p.ws_id AND pm.pod_id = p.id AND pm.user_id = ?))`, new Date().toISOString().slice(0, 7), pp.wsId, pp.userId, pp.wsRole, pp.userId,
  ).filter((r) => !r.goal_id || canReadGoal(pp, { kind: "goal", ownerId: r.owner_id, visibility: r.visibility, podId: r.pod_id })).map((r) => [r.session_key, `This session's spend counts toward ${r.name}'s team budget this month.`]));
  const once = <T>(read: (id: string) => T) => {
    const seen = new Map<string, T>();
    return (id: string): T => {
      if (!seen.has(id)) seen.set(id, read(id));
      return seen.get(id)!;
    };
  };
  const label = once((id) => {
    const g = goalRow(pp.wsId, id);
    return g && canReadGoal(pp, goalObj(g)) ? { id: g.id, title: g.title, version: g.version } : { id: null, title: null, private: true };
  });
  const goalLabel = (id: string | null) => (id ? label(id) : null);
  const machine = once((id) => sharedFrom(pp.wsId, id));
  const epochs = epochsOf(pp.wsId, keys);
  // Which version of its goal each open session has, for the goals this person can read.
  const plans = sessionPlans(
    pp.wsId,
    rows.flatMap((s) => {
      const e = epochs.get(s.session_key)?.find((x) => x.ends_at === null);
      const g = goalLabel(e?.goal_id ?? null);
      return e && g && g.id !== null ? [{ session_key: s.session_key, goal_id: g.id, start: e.goal_version_at_start, now: g.version }] : [];
    }),
  );
  const stops = stopStatuses(pp.wsId, keys);
  // TOTAL, not SUM: a sum past what a JavaScript number holds makes node:sqlite throw (see lib/v2/spend.ts).
  const usage = new Map(
    all<{ session_key: string; requests: number; input: number; output: number }>(
      "SELECT session_key, COUNT(*) AS requests, TOTAL(input) AS input, TOTAL(output) AS output FROM v2_usage WHERE ws_id = ? AND session_key IN (SELECT value FROM json_each(?)) GROUP BY session_key",
      pp.wsId,
      keys,
    ).map(({ session_key, ...sums }) => [session_key, sums]),
  );
  return rows.map((s) => {
    const list = epochs.get(s.session_key) ?? [];
    const earlier = list.filter((e): e is EpochRow & { ends_at: string } => e.ends_at !== null);
    const e = list.find((x) => x.ends_at === null);
    return {
      session_key: s.session_key,
      harness: s.harness,
      ...sessionCapabilities(s),
      repo_alias: s.repo_alias,
      title: null, // no release covers one, and rows from before that rule may still hold one until the daily job
      work_signals: s.work_signals === 1,
      started_at: s.started_at,
      state: s.state,
      stopped_at: s.stopped_at,
      ended_reason: s.ended_reason,
      device: s.device_id ? machine(s.device_id) : null,
      current_epoch: e ? { ...epochOut(e), goal: goalLabel(e.goal_id) } : null,
      plan: plans.get(s.session_key) ?? null,
      last_epoch: !e && earlier[0] ? { origin: earlier[0].origin } : null,
      earlier_bindings: earlier.map((b) => ({
        goal: goalLabel(b.goal_id), origin: b.origin, starts_at: b.starts_at, ends_at: b.ends_at,
      })),
      team_budget_label: labels.get(s.session_key) ?? null,
      governing_goal: goalLabel(s.governing_goal_id),
      agent_stopped: !!s.agent_stopped,
      stop_status: stopOut(stops.get(s.session_key)),
      conflicts: s.conflicts,
      usage: usage.get(s.session_key) ?? { requests: 0, input: 0, output: 0 },
    };
  });
}

/** Every session shared in the workspace now, newest first (at most `limit`), as its owners see it: alias, person, start
 *  and state (for stop/resume), never a title or usage. The same for every owner; null for anyone else. */
export function everyonesSessions(pp: PolicyPrincipal, limit = NO_LIMIT) {
  if (pp.wsRole !== "owner") return null;
  const rows = all<SessionRow & { owner_name: string | null }>(
    `SELECT s.*, u.name AS owner_name FROM v2_sessions s LEFT JOIN ba_user u ON u.id = s.user_id
     WHERE s.ws_id = ? AND s.state <> 'stopped' ORDER BY s.started_at DESC, s.session_key LIMIT ?`,
    pp.wsId,
    limit,
  );
  const keys = keysOf(rows);
  const epochs = epochsOf(pp.wsId, keys);
  const stops = stopStatuses(pp.wsId, keys);
  return rows.map((s) => {
    const list = epochs.get(s.session_key);
    const e = list?.find((x) => x.ends_at === null) ?? list?.[0];
    return {
      session_key: s.session_key,
      owner: { id: s.user_id, name: personName(s.user_id, s.owner_name) },
      repo_alias: s.repo_alias,
      harness: s.harness,
      ...sessionCapabilities(s),
      // When it started: with the key's end, it tells one person's sessions in one repository apart (W3).
      started_at: s.started_at,
      origin: e?.origin ?? null,
      origin_scope: e ? (e.ends_at === null ? "current" : "last") : null,
      state: s.state,
      agent_stopped: !!s.agent_stopped,
      stop_status: stopOut(stops.get(s.session_key)),
    };
  });
}

/** The sessions page: the caller's own sessions, and for workspace owners everyone's. With `limit`, the newest that
 *  many of each; `mine_total` and `all_total` always say how many there are, so a page that shows fewer says so. */
export function listSessions(pp: PolicyPrincipal, limit: number | null = null) {
  const count = (sql: string, ...args: string[]) => get<{ n: number }>(`SELECT COUNT(*) AS n FROM v2_sessions WHERE ws_id = ? AND ${sql}`, pp.wsId, ...args)!.n;
  const mine = mySessions(pp, limit ?? NO_LIMIT);
  const everyone = everyonesSessions(pp, limit ?? NO_LIMIT);
  return {
    mine,
    mine_total: limit === null ? mine.length : count(`user_id = ? AND ${NO_SAMPLE}`, pp.userId),
    all: everyone,
    all_total: everyone && (limit === null ? everyone.length : count("state <> 'stopped'")),
  };
}
