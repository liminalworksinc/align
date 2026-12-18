// Handoff delivery (spec 5.1): offer a new session on a mission the stored handoff packet once, at its first hook that
// can carry context, when there is something to hand over. The offer is reserved for 2 s like a mailbox offer
// (steering-delivery.ts); the hook client acknowledges after the text reached the session, and only then does Align
// record it. The hook never builds a packet (D2): align-d's refresh loop does, and a missing packet means no offer yet.
//
// This module is the only writer of sessions.handoff_sha and sessions.handoff_at.
import { createHash, randomUUID } from "node:crypto";
import { stmt, tx, type Db } from "../db/open.ts";
import { hasSubstance, readPacket, type HandoffPacketV1, type StoredPacket } from "../engine/handoff.ts";
import { ingestEvent } from "../engine/ingest.ts";
import { updateSessionSteering } from "../engine/steering.ts";
import { DAY, MIN } from "../time.ts";
import type { SteeringOffer } from "../workspace-hook.ts";
import type { HookInput } from "./handler.ts";

export const HANDOFF_OFFER_TTL_MS = 2000;

// Keep only a digest for the latest delivery per session. A retry proves possession
// of both the original offer and a separate key generated once by its recipient.
function retryDigest(token: string, key: string): string {
  return createHash("sha256").update(JSON.stringify([token, key])).digest("hex");
}
/**
 * Events that repeat on every model call (pre_invocation, system_transform): Antigravity and OpenCode carry context on
 * one, and so does a manifest adapter that maps its per-turn hook to pre_invocation. Only a session this young gets a
 * handoff on one, so a long session never gets a packet in the middle of its work.
 */
export const HANDOFF_FRESH_SESSION_MS = 10 * MIN;
/** The every-turn events HANDOFF_FRESH_SESSION_MS applies to, whatever the hook flavor. */
const EVERY_TURN_EVENTS: ReadonlySet<string> = new Set(["pre_invocation", "system_transform"]);
/** Another session of the mission counts as ended after this long without activity. */
export const HANDOFF_ENDED_AFTER_MS = 30 * MIN;
const TRIGGER_WINDOW_MS = DAY;

/**
 * The event that carries a handoff, per hook flavor: SessionStart where the harness has one; Antigravity's
 * PreInvocation and OpenCode's system transform otherwise, and a manifest adapter's pre_invocation (first only: see the
 * startup rule and the 10 minute window, which every every-turn event gets).
 */
export const HANDOFF_EVENT: Record<HookInput["flavor"], readonly HookInput["event"][]> = {
  claude: ["session_start"],
  codex: ["session_start"],
  cursor: ["session_start"],
  "gemini-cli": ["session_start"],
  antigravity: ["pre_invocation"],
  opencode: ["system_transform"],
  manifest: ["session_start", "pre_invocation"],
};

/** Sources after which a session may get a newer packet again (its context was rebuilt). */
const RESTART_SOURCES = new Set(["compact", "clear", "resume"]);

/** Why no handoff was offered: the first rule that failed, in the order they are checked. */
export type HandoffSkip =
  | "mission_mode_off"
  | "no_session"
  | "subagent"
  | "continuation"
  | "wrong_event"
  | "no_mission"
  | "no_packet"
  | "same_packet"
  | "already_handed_off"
  | "no_trigger"
  | "no_substance"
  | "session_too_old"
  | "reserved";

export type HandoffTrigger = "compacted" | "other_harness" | "ended_session" | "errored_session";

export type HandoffGate =
  | { ok: true; mission_id: string; packet: StoredPacket; trigger: HandoffTrigger }
  | { ok: false; skip: HandoffSkip };

interface SessionPoint {
  mission_id: string | null;
  harness: string;
  handoff_sha: string | null;
  started_at: number;
}

/**
 * The gating rule, cheapest check first (pr2.md 4.3). Reads at most: one session row, one packet row, and one indexed
 * query per trigger until one hits. Writes nothing. pre_invocation and system_transform (Antigravity, OpenCode, and a
 * manifest adapter that maps its per-turn hook there) run on every model call, so a session past
 * HANDOFF_FRESH_SESSION_MS stops on them right after its session row is read, whatever its flavor.
 */
export function handoffGate(db: Db, input: HookInput, now: number, enabled: () => boolean): HandoffGate {
  if (!enabled()) return { ok: false, skip: "mission_mode_off" };
  if (!input.session_id) return { ok: false, skip: "no_session" };
  if (input.agent_id) return { ok: false, skip: "subagent" };
  if (input.continuation_active) return { ok: false, skip: "continuation" };
  if (!HANDOFF_EVENT[input.flavor]?.includes(input.event)) return { ok: false, skip: "wrong_event" };

  const s = stmt(db, "SELECT mission_id, harness, handoff_sha, started_at FROM sessions WHERE session_id = ?").get(input.session_id) as
    | SessionPoint
    | undefined;
  if (!s?.mission_id) return { ok: false, skip: "no_mission" };
  if (EVERY_TURN_EVENTS.has(input.event) && !(s.started_at >= now - HANDOFF_FRESH_SESSION_MS)) {
    return { ok: false, skip: "session_too_old" };
  }
  const packet = readPacket(db, s.mission_id);
  if (!packet) return { ok: false, skip: "no_packet" };

  if (s.handoff_sha === packet.packet_sha256) return { ok: false, skip: "same_packet" };
  // A session that already got a packet gets a newer one only after its context was rebuilt. Antigravity and
  // OpenCode send no source, so this also keeps their every-turn event to the first offer.
  if (s.handoff_sha != null && !(input.source != null && RESTART_SOURCES.has(input.source))) return { ok: false, skip: "already_handed_off" };

  const trigger = triggerFor(db, input, s, now);
  if (!trigger) return { ok: false, skip: "no_trigger" };

  let parsed: HandoffPacketV1 | null = null;
  try {
    parsed = JSON.parse(packet.packet_json) as HandoffPacketV1;
  } catch {
    parsed = null;
  }
  if (!hasSubstance(parsed)) return { ok: false, skip: "no_substance" };
  return { ok: true, mission_id: s.mission_id, packet, trigger };
}

/** Why this session should hear about the mission now. First hit wins; each check is one indexed query at most. */
function triggerFor(db: Db, input: HookInput, s: SessionPoint, now: number): HandoffTrigger | null {
  const mission_id = s.mission_id!;
  const since = now - TRIGGER_WINDOW_MS;
  // This session was just compacted.
  if (input.source === "compact") return "compacted";
  // Another harness worked on the mission in the last 24 h (index sessions_by_mission).
  if (stmt(db, "SELECT 1 FROM sessions WHERE mission_id = ? AND last_active_at >= ? AND harness <> ? LIMIT 1").get(mission_id, since, s.harness)) {
    return "other_harness";
  }
  // Another session of the mission went quiet for 30 min or more within the last 24 h (index sessions_by_mission).
  if (
    stmt(db, "SELECT 1 FROM sessions WHERE mission_id = ? AND last_active_at >= ? AND last_active_at <= ? AND session_id <> ? LIMIT 1")
      .get(mission_id, since, now - HANDOFF_ENDED_AFTER_MS, input.session_id)
  ) {
    return "ended_session";
  }
  // Another session of the mission stopped on an API error (StopFailure, hooks/handler.ts; index ev_session_kind). Only
  // sessions active within the window can have one there (ingest raises last_active_at to every event's time), so a
  // long-lived mission's older sessions are never listed (index sessions_by_mission).
  if (
    stmt(db,
      `SELECT 1 FROM exec_events WHERE session_id IN (SELECT session_id FROM sessions WHERE mission_id = ? AND session_id <> ? AND last_active_at >= ?)
         AND kind = 'control' AND tool_name = 'StopFailure' AND ts >= ? LIMIT 1`,
    ).get(mission_id, input.session_id, since, since)
  ) {
    return "errored_session";
  }
  return null;
}

interface Reservation {
  session_id: string;
  harness: string;
  native_event: string;
  cwd: string | null;
  mission_id: string;
  sha: string;
  md: string;
  expiresAt: number;
}

/** Reserve a handoff briefly so one session is offered it once, and record it only when the client acknowledges. */
export class HandoffDelivery {
  private readonly enabled: () => boolean;
  private reservations = new Map<string, Reservation>();

  constructor(opts: { enabled: () => boolean }) {
    this.enabled = opts.enabled;
  }

  /** Why an offer for this input would be skipped (tests and diagnostics); null when it would be offered. */
  skipReason(db: Db, input: HookInput, now: number): HandoffSkip | null {
    this.purge(now);
    if (input.session_id && this.reservedFor(input.session_id)) return "reserved";
    const gate = handoffGate(db, input, now, this.enabled);
    return gate.ok ? null : gate.skip;
  }

  offer(db: Db, input: HookInput, now: number): SteeringOffer | undefined {
    this.purge(now);
    // A concurrent hook of the same session (Antigravity and OpenCode repeat their event) waits for the first offer.
    if (input.session_id && this.reservedFor(input.session_id)) return undefined;
    const gate = handoffGate(db, input, now, this.enabled);
    if (!gate.ok) return undefined;
    const token = randomUUID();
    this.reservations.set(token, {
      session_id: input.session_id,
      harness: input.harness,
      native_event: input.native_event,
      cwd: input.cwd,
      mission_id: gate.mission_id,
      sha: gate.packet.packet_sha256,
      md: gate.packet.packet_md,
      expiresAt: now + HANDOFF_OFFER_TTL_MS,
    });
    return { token, mode: "next_turn", text: gate.packet.packet_md };
  }

  /**
   * The client showed the packet to the session: record the packet's sha on the session, the exact injected text as
   * an align_injection steering source, and one control event (tool_name "handoff"). False for an unknown or expired
   * token, except for a matching retry within a minute of the last commit. A retry
   * only reads the earlier result, including across a daemon restart.
   */
  acknowledge(db: Db, token: string, now: number, retryKey?: string): boolean {
    this.purge(now);
    const digest = retryKey ? retryDigest(token, retryKey) : null;
    const r = this.reservations.get(token);
    if (!r) {
      return digest !== null && !!stmt(db,
        "SELECT 1 FROM sessions WHERE handoff_retry_hash = ? AND handoff_at > ? AND handoff_at <= ?",
      ).get(digest, now - MIN, now);
    }
    const recorded = tx(db, () => {
      const changed = Number(
        stmt(db, "UPDATE sessions SET handoff_sha = ?, handoff_at = ?, handoff_retry_hash = ? WHERE session_id = ? AND (handoff_sha IS NULL OR handoff_sha <> ?)")
          .run(r.sha, now, digest, r.session_id, r.sha).changes,
      );
      if (changed === 0) return false;
      updateSessionSteering(db, r.session_id, {
        append: { kind: "align_injection", label: `handoff:${r.sha.slice(0, 8)}`, content: r.md, captured_via: `${r.harness}:${r.native_event}` },
      }, now);
      ingestEvent(db, { ts: now, session_id: r.session_id, harness: r.harness, kind: "control", tool_name: "handoff", target: r.mission_id, status: "ok", cwd: r.cwd }, now);
      return true;
    });
    // Keep an unexpired token retryable if the transaction throws.
    this.reservations.delete(token);
    return recorded;
  }

  /** Live reservations (tests). */
  pending(now: number): number {
    this.purge(now);
    return this.reservations.size;
  }

  private reservedFor(session_id: string): boolean {
    for (const r of this.reservations.values()) if (r.session_id === session_id) return true;
    return false;
  }

  private purge(now: number): void {
    for (const [token, r] of this.reservations) if (r.expiresAt <= now) this.reservations.delete(token);
  }
}
