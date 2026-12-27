// What a button press from a phone does (PLAN PR 5 task 9, B10 rule 5, spec 5.8). One function for every transport:
// a transport hands over the press it read (RemoteDecisionEvent) and nothing in it is trusted until checked here.
//
// The order never changes:
//   1. the allowlist: the press came from the configured workspace and from one of the configured approvers;
//   2. the token: consumeToken (remote/tokens.ts) spends it in one transaction, checking its MAC, its expiry, that it
//      was not used, that the press came from the message align-d itself posted, and that the button was offered;
//   3. the effect, by what the card was about;
//   4. the card is replaced by one result line;
//   5. the notices for that action are acknowledged.
//
// Loosening goes through the one path every surface uses (engine/relax.ts): the press becomes a remote proof signed
// with this process's key, recordConfirmation stores it as the person's decision (actor human_remote, method
// remote_token, the transport as `via`), and applyRelaxAction spends it. A phone can approve one held send or grant a
// Mission Pass, nothing else. Deny, Hold and Pause tighten, so they need no proof.
//
// A press that fails a check changes nothing and the card it was on is left alone, so someone who is not an approver
// cannot take a card away from the person who is. Two cases post a fresh card instead (which approves nothing): an
// approver pressed a card that expired, or a card whose token was made by an align-d that has since restarted.
//
// This module reads and writes no table itself: every write is a call into the module that owns the table (D13).
import { createHash } from "node:crypto";
import { stmt, type Db } from "../db/open.ts";
import { denyAction, getAction } from "../engine/actions.ts";
import { recordConfirmation, relaxWhat, type ProofVerifier, type RemoteKind } from "../engine/confirm.ts";
import type { PushChecks } from "../engine/dispatch.ts";
import { decideFailover, failoverPayloadSha256, getFailover, type FailoverDispatch } from "../engine/failover.ts";
import { control, harnessLabel, steer, type MessageRow } from "../engine/mailbox.ts";
import { missionSessions } from "../engine/missions.ts";
import { ackNotifications, enqueueNotification } from "../engine/notify.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../engine/relax.ts";
import { validateRemoteControlUrl } from "../engine/remote-control.ts";
import { scrubForRemote } from "../engine/text-checks.ts";
import { answerWithin, pushMessage, type WakeDeps } from "../engine/wake.ts";
import { readSlackConfig, remoteEscalateConfirmed } from "./config.ts";
import {
  approvedSteerText, APPROVED_NO_STEER_TEXT, APPROVED_TEXT, cardShowsAll, CHANGED_REFRESHED_TEXT, CHANGED_TEXT, DENIED_TEXT, EXPIRED_REFRESHED_TEXT, EXPIRED_TEXT,
  FAILOVER_DECIDED_TEXT, FAILOVER_HELD_TEXT, INVALID_BUTTON_TEXT, NOT_APPLIED_TEXT, NOT_ON_CARD_TEXT, NOT_WAITING_TEXT, NOTHING_TO_PAUSE_TEXT, PASS_DENIED_TEXT,
  PASS_GRANTED_TEXT, PAUSE_REASON, PAUSED_SESSIONS_TEXT, PAUSED_TEXT, REFUSED_PRESS_BODY, REFUSED_PRESS_TITLE,
  REMOTE_ESCALATE_DISABLED_TEXT, REMOTE_ESCALATE_DISMISSED_TEXT, REMOTE_ESCALATE_FAILED_TEXT, REMOTE_ESCALATE_STARTED_TEXT,
  relaxActionOf, remoteEscalateActionOf, remoteEscalatePayloadSha256, TEST_RECEIVED_TEXT,
} from "./remote-text.ts";
import { consumeToken, remoteProof, retireToken, type ConsumeResult, type RemoteTokenRow, type TokenKey } from "./tokens.ts";
import type { RemoteDecisionEvent } from "./transport.ts";

export interface DecisionDeps {
  db: Db;
  home: string;
  /** This process's token key (remote/tokens.ts newTokenKey). */
  key: TokenKey;
  /**
   * align-d's verifier: the pinned approval key joined with remoteVerifier(key). The whole verifier, not the remote
   * one alone, because applyRelaxAction rewrites the lock mirror with the verifier it is given.
   */
  verifier: ProofVerifier;
  /** The workspace and the approvers of a transport, or null when that transport is not configured. */
  allowlist: (t: RemoteKind) => { team_id: string | null; users: ReadonlySet<string> } | null;
  dispatch: FailoverDispatch | null;
  /** Null when active push is off: an approved session then reads its message at its next turn. */
  wake: WakeDeps | null;
  /** Replace the card at `ref` with one line (the transport's resolve). */
  resolve: (ref: string, text: string) => Promise<void>;
  /** Post a fresh card for what a stale token was about. True when one was posted. Approves nothing. */
  refresh: (row: RemoteTokenRow) => Promise<boolean>;
  /** align-d's checks around a push (the gate and the reservations of its /wake route). */
  push?: PushChecks;
  /** align-d's tracker, so close() waits for a push that is still running. */
  track?: <T>(p: Promise<T>) => Promise<T>;
  /**
   * Opt-in Remote Control escalation check (OFF by default). When omitted, reads `<home>/remote/slack.json` and
   * requires `remoteEscalateConfirmed(db, verifier, cfg)` (signed local Touch ID / Ed25519 confirmation).
   */
  allowRemoteEscalate?: () => boolean;
  /**
   * Invoked only when `allow_remote_escalate` is verified and an allowlisted user presses the single-use HMAC button
   * on a `remote_escalate:<mission_id>` card. Never approves outbound sends.
   */
  escalateRemote?: (req: { mission_id: string; actor_id: string; transport: RemoteKind; now: number }) => Promise<{
    ok: boolean;
    url?: string | null;
    harness?: string | null;
    note?: string;
  }>;
  /** Optional explicitly configured Codex HTTPS/WSS endpoints for validating an escalated Remote Control URL. */
  allowedRemoteEndpoints?: readonly string[];
}

export interface DecisionResult {
  /** True when the press was accepted and did what its button says. */
  applied: boolean;
  /** One plain line saying what happened. */
  result: string;
}

interface Outcome extends DecisionResult {
  /** The action whose notices are acknowledged, or null. */
  ack: string | null;
  /** Work that runs after the card was resolved (waking the session), so the phone is not kept waiting for it. */
  after?: () => Promise<void>;
}

const LIVE: ReadonlySet<string> = new Set(["active", "waiting_for_input", "paused", "idle"]);
const NOTE_MAX = 300;
const invalid = (): DecisionResult => ({ applied: false, result: INVALID_BUTTON_TEXT });
const notApplied = (result: string = NOT_APPLIED_TEXT): Outcome => ({ applied: false, result, ack: null });

/**
 * Handle one button press. Never throws: a press that cannot be applied returns `applied: false` with one line.
 * `now` is the time of the press as align-d read it (the clock of this machine, never the event's own).
 */
export async function handleDecision(ev: RemoteDecisionEvent, d: DecisionDeps, now: number): Promise<DecisionResult> {
  try {
    if (!ev || typeof ev !== "object" || !Number.isFinite(now)) return invalid();
    return await decide(ev, d, Math.floor(now));
  } catch {
    return { applied: false, result: NOT_APPLIED_TEXT };
  }
}

async function decide(ev: RemoteDecisionEvent, d: DecisionDeps, now: number): Promise<DecisionResult> {
  // 1. The allowlist, before the token is even looked at.
  const allow = d.allowlist(ev.transport);
  if (!allow) return invalid();
  const sameTeam = allow.team_id === null || (typeof ev.team_id === "string" && ev.team_id === allow.team_id);
  if (!sameTeam || typeof ev.actor_id !== "string" || !allow.users.has(ev.actor_id)) {
    refusedNotice(d.db, ev.transport, now);
    return invalid();
  }

  // 2. The token.
  const taken = consumeToken(d.db, d.key, ev, now);
  if (!taken.ok) return stale(ev, d, taken, now);
  const row = taken.row;

  // 3. The effect.
  let out: Outcome;
  try {
    out = await effect(ev, d, row, now);
  } catch {
    out = notApplied();
  }

  // 4. The card, then 5. the notices.
  await d.resolve(ev.message_ref, out.result).catch(() => undefined);
  if (out.ack) {
    try {
      ackNotifications(d.db, { action_id: out.ack }, now);
    } catch {
      /* the decision stands; the notice clears at its next pass */
    }
  }
  if (out.after) await out.after().catch(() => undefined);
  return { applied: out.applied, result: out.result };
}

/** One notice on the desktop and the terminal badge, at most one per cooldown, for a press by someone who may not decide. */
function refusedNotice(db: Db, transport: RemoteKind, now: number): void {
  try {
    enqueueNotification(db, {
      dedupe_key: `remote:refused:${transport}`, source_type: "attention", severity: "high", title: REFUSED_PRESS_TITLE, body: REFUSED_PRESS_BODY, channels: ["desktop", "terminal"],
    }, now);
  } catch {
    /* the press is refused whether or not the notice could be queued */
  }
}

/**
 * A press whose token was not accepted. Nothing changes, with one exception that approves nothing: when the token is
 * the very one align-d stored for the pressed message, was never used, and either expired or was made before align-d
 * restarted, it is retired and a fresh card is posted for the same action.
 */
async function stale(ev: RemoteDecisionEvent, d: DecisionDeps, taken: Extract<ConsumeResult, { ok: false }>, now: number): Promise<DecisionResult> {
  const row = taken.row;
  const replaceable = (taken.why === "expired" || taken.why === "bad_mac") && row !== null && row.consumed_at === null
    && row.message_ref !== null && row.message_ref === ev.message_ref && row.transport === ev.transport && row.action_id === ev.action_id;
  if (!replaceable || !row) return invalid();
  // Retired first, in one UPDATE: of two presses at the same moment only one posts a fresh card.
  if (!retireToken(d.db, row.token_hash, ev.actor_id, now)) return invalid();
  let fresh = false;
  try {
    fresh = (await d.refresh(row)) === true;
  } catch {
    fresh = false;
  }
  const result = fresh ? EXPIRED_REFRESHED_TEXT : EXPIRED_TEXT;
  await d.resolve(ev.message_ref, result).catch(() => undefined);
  return { applied: false, result };
}

async function effect(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, now: number): Promise<Outcome> {
  switch (row.action_kind) {
    case "external_action":
      return actionEffect(ev, d, row, now);
    case "failover":
      return failoverEffect(ev, d, row, now);
    case "relax":
      return relaxEffect(ev, d, row, now);
    case "watch":
      return remoteEscalateEffect(ev, d, row, now);
    case "test":
      return { applied: true, result: TEST_RECEIVED_TEXT, ack: null };
    default:
      // No card of this kind has buttons yet.
      return notApplied();
  }
}

/**
 * Loosen with the press as the person's confirmation: record the remote proof, then spend it on the change. False when
 * the change no longer fits the ledger (the held send changed or is no longer waiting, the mission is gone) or the
 * proof was refused; nothing is loosened then.
 */
function relaxWith(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, action: RelaxAction, now: number): boolean {
  let confirmation_id: string;
  try {
    const req = relaxRequestFor(d.db, action, now);
    const proof = remoteProof(d.key, {
      what: req.what, transport: ev.transport, actor_id: ev.actor_id, team_id: ev.team_id, message_ref: ev.message_ref, token_hash: row.token_hash, decided_at: now,
    });
    confirmation_id = recordConfirmation(d.db, req, { method: proof.method, payload: proof.payload, signature: proof.signature, decided_at: now }, "human_remote", ev.transport, d.verifier, now);
  } catch {
    return false;
  }
  return applyRelaxAction(d.db, d.home, d.verifier, action, { confirmation_id, actor: "human_remote", via: ev.transport }, now).ok;
}

/**
 * Pause every live session of the mission, else the one session that held the send (whatever its state, as align
 * supervise control does: it stays latched if it comes back). Returns how many were paused.
 */
function pauseSessions(d: DecisionDeps, mission_id: string | null, session_id: string | null, now: number): number {
  const ids = mission_id ? missionSessions(d.db, mission_id, null, now).map((s) => s.session_id) : [];
  if (!ids.length && session_id) ids.push(session_id);
  let n = 0;
  for (const id of ids) {
    try {
      control(d.db, d.home, { session_id: id, action: "pause", reason: PAUSE_REASON }, now, false, { by: "human_remote" });
      n += 1;
    } catch {
      /* a session that is gone is not paused; the others still are */
    }
  }
  return n;
}

/** Push a stored message the way align-d's /wake route does: reserved while it runs, and tracked so close() waits. */
async function push(d: DecisionDeps, m: MessageRow, now: number): Promise<void> {
  const wake = d.wake;
  if (!wake) return;
  const checks = d.push ?? {};
  if (checks.delivery && !checks.delivery.beginWake(m, now)) return;
  const running = pushMessage(d.db, m, wake, now, checks.gate ?? undefined).finally(() => checks.delivery?.endWake(m.message_id));
  if (d.track) void d.track(running.then(() => undefined, () => undefined));
  await answerWithin(d.db, m, running, checks.waitMs).catch(() => undefined);
}

/** Tell the session that held the send to retry it. Returns the stored messages (none when the session is not live). */
function tellSession(d: DecisionDeps, session_id: string, action_id: string, now: number): MessageRow[] {
  const s = stmt(d.db, "SELECT status FROM sessions WHERE session_id = ?").get(session_id) as { status: string } | undefined;
  if (!s || !LIVE.has(String(s.status))) return [];
  try {
    return steer(d.db, { target: { session_id }, mode: "next_turn", message: approvedSteerText(action_id), force: true }, now).messages;
  } catch {
    return [];
  }
}

async function actionEffect(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, now: number): Promise<Outcome> {
  const action = getAction(d.db, row.action_id);
  if (!action) return notApplied();
  if (ev.decision === "pause") {
    // The send itself is not decided by a pause: it stays held, and its notices stay open.
    if (!pauseSessions(d, action.mission_id, action.session_id, now)) return notApplied(NOTHING_TO_PAUSE_TEXT);
    return { applied: true, result: action.status === "pending_approval" ? PAUSED_TEXT : PAUSED_SESSIONS_TEXT, ack: null };
  }
  if (ev.decision === "deny") {
    const r = denyAction(d.db, row.action_id, now);
    return r.ok ? { applied: true, result: DENIED_TEXT, ack: row.action_id } : notApplied(NOT_WAITING_TEXT);
  }
  if (ev.decision !== "approve") return notApplied();
  if (action.status !== "pending_approval") return notApplied(NOT_WAITING_TEXT);
  if (!cardShowsAll(action)) return notApplied(NOT_ON_CARD_TEXT);
  // The token names the content the card showed. relaxRequestFor and applyRelaxAction refuse when the held send is
  // for other content now, so a card can never approve something the person did not see.
  if (!relaxWith(ev, d, row, { kind: "action_approve", action_id: row.action_id, payload_sha256: row.payload_sha256 }, now)) {
    const now_ = getAction(d.db, row.action_id);
    if (!now_ || now_.status !== "pending_approval") return notApplied(NOT_WAITING_TEXT);
    if (now_.payload_sha256 === row.payload_sha256) return notApplied();
    let fresh = false;
    try {
      fresh = (await d.refresh(row)) === true;
    } catch {
      fresh = false;
    }
    return notApplied(fresh ? CHANGED_REFRESHED_TEXT : CHANGED_TEXT);
  }
  const messages = tellSession(d, action.session_id, row.action_id, now);
  return {
    applied: true,
    result: messages.length ? APPROVED_TEXT : APPROVED_NO_STEER_TEXT,
    ack: row.action_id,
    after: async () => {
      for (const m of messages) await push(d, m, now);
    },
  };
}

async function failoverEffect(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, now: number): Promise<Outcome> {
  const fo = getFailover(d.db, row.action_id);
  if (!fo) return notApplied();
  // Today's failover card offers Switch and Hold only (the deny button means Hold), so its token allows no pause and
  // consumeToken refuses one before this point. A card that does offer Pause pauses the mission's sessions.
  if (ev.decision === "pause") {
    return pauseSessions(d, fo.mission_id, fo.session_id, now) ? { applied: true, result: PAUSED_SESSIONS_TEXT, ack: null } : notApplied(NOTHING_TO_PAUSE_TEXT);
  }
  if (ev.decision !== "failover" && ev.decision !== "deny") return notApplied();
  if (fo.status !== "prompted") return notApplied(FAILOVER_DECIDED_TEXT);
  // The card named one target; a row that would now switch somewhere else is not what the person answered.
  if (failoverPayloadSha256(fo, fo.to_harness) !== row.payload_sha256) return notApplied(CHANGED_TEXT);
  const decided = await decideFailover(d.db, fo.failover_id, { decision: ev.decision === "failover" ? "failover" : "hold", by: "human_remote", via: ev.transport }, d.dispatch, now);
  const mine = decided.decided_by === "human_remote" && decided.decided_at === now;
  if (!mine) return notApplied(FAILOVER_DECIDED_TEXT);
  const note = scrubForRemote(decided.note ?? "", NOTE_MAX).replace(/\s+/g, " ").trim();
  switch (decided.status) {
    case "held":
      return { applied: true, result: FAILOVER_HELD_TEXT, ack: fo.failover_id };
    case "dispatched":
      return { applied: true, result: note || `Switched to ${harnessLabel(decided.to_harness)}.`, ack: fo.failover_id };
    default:
      return { applied: false, result: note || NOT_APPLIED_TEXT, ack: fo.failover_id };
  }
}

async function relaxEffect(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, now: number): Promise<Outcome> {
  // Only a Mission Pass is ever asked for on a phone. The card's action id names the mission and the end time, and
  // its payload hash is the hash of exactly that request.
  const pass = relaxActionOf(row.action_id);
  if (!pass) return notApplied();
  let what: string;
  try {
    what = relaxWhat("mission_pass", { mission_id: pass.mission_id, until: pass.until });
  } catch {
    return notApplied();
  }
  if (createHash("sha256").update(what).digest("hex") !== row.payload_sha256) return notApplied();
  if (ev.decision === "deny") return { applied: true, result: PASS_DENIED_TEXT, ack: row.action_id };
  if (ev.decision !== "approve") return notApplied();
  return relaxWith(ev, d, row, pass, now) ? { applied: true, result: PASS_GRANTED_TEXT, ack: row.action_id } : notApplied();
}

/** Whether opt-in Slack -> Remote Control escalation is enabled and backed by a verified local human confirmation. */
function remoteEscalateAuthorized(d: DecisionDeps): boolean {
  if (typeof d.allowRemoteEscalate === "function") {
    try {
      return d.allowRemoteEscalate() === true;
    } catch {
      return false;
    }
  }
  const read = readSlackConfig(d.home);
  if (read.state !== "ok") return false;
  return remoteEscalateConfirmed(d.db, d.verifier, read.cfg);
}

/**
 * Opt-in `remote_escalate` decision handler: escalates a stuck mission into Remote Control ONLY when
 * `allow_remote_escalate` is enabled and locally confirmed, the Slack user is allowlisted, and the single-use HMAC
 * token binds this exact mission and payload hash. Never approves outbound sends.
 */
async function remoteEscalateEffect(ev: RemoteDecisionEvent, d: DecisionDeps, row: RemoteTokenRow, now: number): Promise<Outcome> {
  const esc = remoteEscalateActionOf(row.action_id);
  if (!esc) return notApplied();
  if (ev.decision === "pause") {
    return pauseSessions(d, esc.mission_id, null, now)
      ? { applied: true, result: PAUSED_SESSIONS_TEXT, ack: null }
      : notApplied(NOTHING_TO_PAUSE_TEXT);
  }
  if (ev.decision === "deny") {
    return { applied: true, result: REMOTE_ESCALATE_DISMISSED_TEXT, ack: row.action_id };
  }
  if (ev.decision !== "approve") return notApplied();
  // Opt-in gate: OFF by default; must be backed by signed local confirmation AND an escalation handler.
  if (!remoteEscalateAuthorized(d) || typeof d.escalateRemote !== "function") {
    return notApplied(REMOTE_ESCALATE_DISABLED_TEXT);
  }
  // Mission must exist and payload hash must match the mission (optionally pinned to a harness).
  const exists = stmt(d.db, "SELECT 1 FROM missions WHERE mission_id = ?").get(esc.mission_id);
  if (!exists) return notApplied();
  const validHashes = new Set([
    remoteEscalatePayloadSha256(esc.mission_id, null),
    remoteEscalatePayloadSha256(esc.mission_id, "claude-code"),
    remoteEscalatePayloadSha256(esc.mission_id, "codex"),
  ]);
  if (!validHashes.has(row.payload_sha256)) return notApplied(CHANGED_TEXT);

  let started: { ok: boolean; url?: string | null; harness?: string | null; note?: string };
  try {
    started = await d.escalateRemote({ mission_id: esc.mission_id, actor_id: ev.actor_id, transport: ev.transport, now });
  } catch {
    return notApplied(REMOTE_ESCALATE_FAILED_TEXT);
  }
  if (!started?.ok) {
    const note = scrubForRemote(started?.note ?? "", NOTE_MAX).replace(/\s+/g, " ").trim();
    return notApplied(note || REMOTE_ESCALATE_FAILED_TEXT);
  }
  const validated = started.url
    ? validateRemoteControlUrl(started.url, { harness: started.harness ?? null, allowedEndpoints: d.allowedRemoteEndpoints })
    : null;
  const safeLine = validated?.ok ? `${REMOTE_ESCALATE_STARTED_TEXT}\n${validated.url}` : REMOTE_ESCALATE_STARTED_TEXT;
  return { applied: true, result: safeLine, ack: row.action_id };
}
