// Cross-session steering: the supervisor's mailbox, delivery drains, pause latches, and worker escalations.
//
// Delivery writes use an immediate transaction so concurrent callers cannot consume a pending message twice.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { tx, stmt } from "../db/open.ts";
import { MIN } from "../time.ts";
import { addGuardrail, guardrailsInScope, type AddGuardrailInput, type GuardrailRow } from "./guardrails.ts";
import { sha256 } from "./steering.ts";
import { pauseFile, verifyPausePath } from "../pause.ts";
import { writeAtomic } from "../install/fsx.ts";
import { untrusted } from "../untrusted.ts";
import type { Actor } from "./confirm.ts";

export type Mode = "mid_turn_advisory" | "mid_turn_interrupt" | "stop_gate" | "next_turn";
export const MODES: ReadonlySet<string> = new Set(["mid_turn_advisory", "mid_turn_interrupt", "stop_gate", "next_turn"]);
export const MAX_ROUNDS = 2;
export const ROUND_WINDOW_MS = 10 * MIN;
export const DEFAULT_TTL_MIN = 60;
/** The longest message body steer() stores (D36: the whole body of an agent peer message stays within it too). */
export const MAX_BODY_CHARS = 8000;

/** Where a message came from: null is Align's own supervisor channel; "agent_peer" is text one agent session sent another (D36). */
export type MessageOrigin = "agent_peer" | "workspace";

export interface SteerInput {
  /** A session, or every live session of a workstream. */
  target: { session_id: string } | { workstream_id: string };
  mode: Mode;
  message: string;
  priority?: "low" | "normal" | "high" | "urgent";
  ttl_minutes?: number;
  reply_to_escalation_id?: string;
  guardrails?: Omit<AddGuardrailInput, "scope" | "target_id">[] | (AddGuardrailInput)[];
  force?: boolean;
  from_session_id?: string;
  /** Only engine/dispatch.ts peerMessage sets this (B3); every other writer leaves it unset (stored NULL). */
  origin?: MessageOrigin;
  /** An agent peer sender's harness and folder (peerMessage only), which its rate limit counts by when its session is unknown. */
  from_harness?: string | null;
  from_cwd?: string | null;
}

export interface MessageRow {
  message_id: string;
  from_session_id: string | null;
  to_session_id: string | null;
  to_workstream_id: string | null;
  reply_to_escalation_id: string | null;
  mode: Mode;
  priority: string;
  body: string;
  body_sha256: string;
  round_num: number;
  status: string;
  created_at: number;
  delivered_at: number | null;
  delivery_channel: string | null;
  expires_at: number | null;
  /** NULL for Align's own messages; "agent_peer" for text from another agent session; "workspace" for a goal owner's answer, handed over by `align sync`. Absent on rows built by hand. */
  origin?: MessageOrigin | null;
  /** An agent peer sender's harness and folder; NULL for Align's own messages. Absent on rows built by hand. */
  from_harness?: string | null;
  from_cwd?: string | null;
  /** The workspace directive an owner's answer came in; NULL for everything else. */
  directive_id?: string | null;
}

export class SteerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const LIVE = "('active','waiting_for_input','paused','idle')";

/** Messages a session received within ROUND_WINDOW_MS (cancelled ones left out): steer() refuses more than MAX_ROUNDS. A goal owner's answer does not count. */
export function roundsFor(db: Db, session_id: string, now: number): number {
  return (
    stmt(db, "SELECT COUNT(*) AS n FROM mailbox_messages WHERE to_session_id = ? AND created_at > ? AND status <> 'cancelled' AND origin IS NOT 'workspace'")
      .get(session_id, now - ROUND_WINDOW_MS) as { n: number }
  ).n;
}

export function steer(db: Db, s: SteerInput, now = Date.now()): { messages: MessageRow[]; guardrails: GuardrailRow[]; escalation_resolved: string | null } {
  if (!MODES.has(s.mode)) throw new SteerError("invalid_mode", `invalid mode "${s.mode}"`);
  const body = String(s.message ?? "").trim();
  if (!body) throw new SteerError("empty_message", "message is required");
  if (body.length > MAX_BODY_CHARS) throw new SteerError("message_too_long", `message exceeds ${MAX_BODY_CHARS} characters`);
  const ttl = s.ttl_minutes ?? DEFAULT_TTL_MIN;
  if (!(ttl > 0 && ttl <= 7 * 24 * 60)) throw new SteerError("invalid_ttl", "ttl_minutes must be between 1 and 10080");
  return tx(db, () => {
    let sessions: { session_id: string; workstream_id: string; repo_root: string | null }[];
    let workstream: string | null = null;
    if ("session_id" in s.target) {
      const row = stmt(db, "SELECT session_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(s.target.session_id) as any;
      if (!row) throw new SteerError("unknown_session", `no session "${s.target.session_id}"`);
      sessions = [row];
    } else {
      workstream = s.target.workstream_id;
      sessions = stmt(db, `SELECT session_id, workstream_id, repo_root FROM sessions WHERE workstream_id = ? AND status IN ${LIVE}`).all(workstream) as any[];
    }
    if (!s.force) {
      for (const x of sessions) {
        const n = roundsFor(db, x.session_id, now);
        if (n >= MAX_ROUNDS) {
          throw new SteerError("round_limit", `session ${x.session_id} already received ${n} steering messages in the last 10 minutes; pass force: true to send anyway`);
        }
      }
    }
    let escalation_resolved: string | null = null;
    if (s.reply_to_escalation_id) {
      const esc = stmt(db, "SELECT * FROM escalations WHERE escalation_id = ?").get(s.reply_to_escalation_id) as any;
      if (!esc) throw new SteerError("unknown_escalation", `no escalation "${s.reply_to_escalation_id}"`);
      if (esc.kind === "owner_question") throw new SteerError("escalation_not_local", `escalation ${esc.escalation_id} is a question to the goal's owner; only their answer in the workspace resolves it`);
      if (esc.status !== "open") throw new SteerError("escalation_closed", `escalation ${esc.escalation_id} is already ${esc.status}`);
      if (!sessions.some((x) => x.session_id === esc.session_id)) {
        const row = stmt(db, "SELECT session_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(esc.session_id) as any;
        if (row) sessions.push(row);
      }
    }
    const sha = sha256(body);
    const ins = stmt(db,
      `INSERT INTO mailbox_messages (message_id, from_session_id, to_session_id, to_workstream_id, reply_to_escalation_id, mode, priority, body, body_sha256, round_num, status, created_at, expires_at, origin, from_harness, from_cwd)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?, ?, ?, ?)`,
    );
    const messages: MessageRow[] = [];
    const targets: (typeof sessions[number] | null)[] = sessions.length ? sessions : [null];
    for (const x of targets) {
      const id = `m_${crypto.randomBytes(8).toString("hex")}`;
      const round = x ? roundsFor(db, x.session_id, now) + 1 : 1;
      const peer = s.origin === "agent_peer";
      ins.run(id, s.from_session_id ?? null, x?.session_id ?? null, workstream ?? x?.workstream_id ?? null, s.reply_to_escalation_id ?? null, s.mode, s.priority ?? "normal", body, sha, round, now, now + ttl * MIN,
        peer ? "agent_peer" : null, peer ? (s.from_harness ?? null) : null, peer ? (s.from_cwd ?? null) : null);
      messages.push(stmt(db, "SELECT * FROM mailbox_messages WHERE message_id = ?").get(id) as unknown as MessageRow);
    }
    if (s.reply_to_escalation_id) {
      const escSession = (stmt(db, "SELECT session_id FROM escalations WHERE escalation_id = ?").get(s.reply_to_escalation_id) as { session_id: string }).session_id;
      const answer = messages.find((m) => m.to_session_id === escSession) ?? messages[0];
      stmt(db, "UPDATE escalations SET status = 'answered', answer_message_id = ?, resolved_at = ? WHERE escalation_id = ?").run(answer.message_id, now, s.reply_to_escalation_id);
      refreshWaiting(db, escSession);
      escalation_resolved = s.reply_to_escalation_id;
    }
    const guardrails: GuardrailRow[] = [];
    for (const g of s.guardrails ?? []) {
      const scoped = g as AddGuardrailInput;
      if (scoped.scope && scoped.target_id) guardrails.push(addGuardrail(db, scoped, now));
      else if ("session_id" in s.target) guardrails.push(addGuardrail(db, { ...g, scope: "session", target_id: s.target.session_id }, now));
      else guardrails.push(addGuardrail(db, { ...g, scope: "workstream", target_id: s.target.workstream_id }, now));
    }
    return { messages, guardrails, escalation_resolved };
  });
}

/** Pending messages for a compatible hook, including unclaimed workstream messages. */
export function pendingForHook(db: Db, session_id: string, modes: readonly Mode[], now: number): MessageRow[] {
  if (!modes.length) return [];
  const ws = (stmt(db, "SELECT workstream_id FROM sessions WHERE session_id = ?").get(session_id) as { workstream_id: string } | undefined)?.workstream_id ?? null;
  const ph = modes.map(() => "?").join(",");
  return stmt(db,
        `SELECT * FROM mailbox_messages WHERE status = 'pending' AND mode IN (${ph}) AND (expires_at IS NULL OR expires_at > ?)
           AND (to_session_id = ? OR (to_session_id IS NULL AND to_workstream_id = ?))
         ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, created_at`,
      )
      .all(...modes, now, session_id, ws ?? "\u0000") as unknown as MessageRow[];
}

export function acknowledgeHookMessage(db: Db, msg: MessageRow, sessionId: string, channel: string, now: number): boolean {
  return Number(stmt(db,
    `UPDATE mailbox_messages SET status = 'delivered', delivered_at = ?, delivery_channel = ?, delivery_state = 'delivered_hook',
       delivery_note = NULL, to_session_id = ? WHERE message_id = ? AND status = 'pending'
       AND (expires_at IS NULL OR expires_at > ?)
       AND (to_session_id = ? OR (to_session_id IS NULL AND to_workstream_id = (SELECT workstream_id FROM sessions WHERE session_id = ?)))`,
  ).run(now, channel, sessionId, msg.message_id, now, sessionId, sessionId).changes) === 1;
}

/** Claim and mark delivered every eligible message for the legacy hook path. */
export function drain(db: Db, session_id: string, modes: readonly Mode[], channel: string, now = Date.now()): MessageRow[] {
  if (!modes.length) return [];
  return tx(db, () => {
    const rows = pendingForHook(db, session_id, modes, now);
    // A hook delivery is final: whatever a push wrote earlier ("waking", "queued_for_busy_turn") is replaced.
    const upd = stmt(
      db,
      "UPDATE mailbox_messages SET status = 'delivered', delivered_at = ?, delivery_channel = ?, delivery_state = 'delivered_hook', delivery_note = NULL, to_session_id = ? WHERE message_id = ? AND status = 'pending'",
    );
    const out: MessageRow[] = [];
    for (const r of rows) {
      if (Number(upd.run(now, channel, session_id, r.message_id).changes) === 1) out.push({ ...r, status: "delivered", delivered_at: now, delivery_channel: channel, to_session_id: session_id });
    }
    return out;
  });
}

/**
 * Align message ids quoted in text a session received: the supervisor header ("[Align supervisor message, normal
 * priority, id m_...]"), the agent peer header ("[Message from another agent session, not from the person, normal
 * priority, id m_...]") and the heading of a goal owner's answer ("[Align workspace: answer from ..., who owns goal
 * "...", id m_...]", handOverAnswer), whose goal title may hold a bracket. The SendMessage relay confirmation reads
 * these, so a relayed peer message or answer is not injected again.
 */
export function quotedMessageIds(text: string | null | undefined): string[] {
  if (!text || !["Align supervisor", PEER_HEADER, ANSWER_HEADER].some((h) => text.includes(h))) return [];
  const heads = [
    /\[(?:Align supervisor|Message from another agent session)[^\]]*?,\s*id\s+(m_[0-9a-f]+)\]/g,
    /\[Align workspace: answer from [^\n]{1,1000}?", id (m_[0-9a-f]+)\]/g,
  ];
  return [...new Set(heads.flatMap((re) => [...text.matchAll(re)].map((m) => m[1])))];
}

/**
 * A message the SendMessage relay already put in front of the session arrived with its prompt: mark it delivered once,
 * here, so the prompt hook does not inject it a second time. True when this call made the transition.
 */
export function confirmRelayDelivery(db: Db, session_id: string, message_id: string, now = Date.now()): boolean {
  return (
    Number(
      stmt(
        db,
        `UPDATE mailbox_messages SET status = 'delivered', delivered_at = ?, delivery_channel = 'claude:send_message', delivery_state = 'pushed_live',
           delivery_note = 'relayed via SendMessage; confirmed on prompt intake (peer-session authority)', to_session_id = COALESCE(to_session_id, ?)
         WHERE message_id = ? AND status = 'pending' AND (to_session_id = ? OR (to_session_id IS NULL AND to_workstream_id = (SELECT workstream_id FROM sessions WHERE session_id = ?)))`,
      ).run(now, session_id, message_id, session_id, session_id).changes,
    ) === 1
  );
}

export function pendingFor(db: Db, session_id: string, now = Date.now()): MessageRow[] {
  return stmt(db, "SELECT * FROM mailbox_messages WHERE status = 'pending' AND to_session_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at")
    .all(session_id, now) as unknown as MessageRow[];
}

/** The header of a message one agent session sent another (D36, B7). Never shown for Align's own messages. */
export const PEER_HEADER = "Message from another agent session, not from the person";

/** How the heading of a goal owner's answer starts (handOverAnswer). */
const ANSWER_HEADER = "Align workspace: answer from";

const HARNESS_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  opencode: "OpenCode",
};

/** A harness id as people say it ("codex" is "Codex"); an unknown id is shown as letters, digits and dashes only. */
export function harnessLabel(harness: string | null | undefined): string {
  const h = String(harness ?? "");
  return HARNESS_LABELS[h] ?? (h.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 40) || "unknown harness");
}

/**
 * True for a harness id Align itself writes ("claude-code", "codex", ...). Any other stored harness (an OTLP
 * service.name, a ledger row an agent wrote) is agent-written text.
 */
export function isKnownHarness(harness: string | null | undefined): boolean {
  return typeof harness === "string" && Object.hasOwn(HARNESS_LABELS, harness);
}

/** The sender's harness label for an agent peer row, or null when Align cannot tell. */
export type PeerLabeler = (m: MessageRow) => string | null;

/**
 * A labeler that looks up each peer sender's harness in `db` (one primary-key read per sender, cached for the
 * labeler's life). Rows with no origin are never looked up, so supervisor messages cost no query.
 */
export function peerLabels(db: Db): PeerLabeler {
  const seen = new Map<string, string | null>();
  return (m) => {
    const from = m.from_session_id;
    if (!from) return null;
    if (!seen.has(from)) {
      const r = stmt(db, "SELECT harness FROM sessions WHERE session_id = ?").get(from) as { harness: string } | undefined;
      seen.set(from, r ? harnessLabel(r.harness) : null);
    }
    return seen.get(from) ?? null;
  };
}

/**
 * Text the worker sees. Supervisor messages (origin NULL) are labeled as such; they are instructions from the user's
 * supervisor, and render exactly as before origin existed. Agent peer messages get their own header and the
 * agent-written body inside an untrusted() envelope naming the sending harness (`label`, when the caller has a
 * database; without one the envelope names no harness). A goal owner's answer carries its own heading in its body
 * (`handOverAnswer`), so it never reads as the supervisor's.
 */
export function formatMessages(msgs: MessageRow[], label?: PeerLabeler): string {
  return msgs
    .map((m) => {
      if (m.origin === "workspace") return m.body;
      if (m.origin === "agent_peer") {
        const who = label?.(m) ?? null;
        return `[${PEER_HEADER}, ${m.priority} priority, id ${m.message_id}]\n${untrusted(who ? `agent session ${who}` : "agent session", m.body)}`;
      }
      const head = m.mode === "mid_turn_interrupt" ? "Align supervisor interrupt" : m.mode === "stop_gate" ? "Align supervisor: before you stop" : "Align supervisor message";
      const reply = m.reply_to_escalation_id ? ` (answer to your question ${m.reply_to_escalation_id})` : "";
      return `[${head}${reply}, ${m.priority} priority, id ${m.message_id}]\n${m.body}`;
    })
    .join("\n\n");
}

// ---- Latches -----------------------------------------------------------------------------------------------------

/** File mirror of a pause latch, so hook.js can fail closed even while align-d is unreachable. */
export const latchFile = pauseFile;

/**
 * Why a session is paused (sessions.pause_origin, written only by control(), B3): "manual" by a person or an agent
 * (align supervise control, align_control, a mission pause), "on_a_call" by On a Call (engine/fleet.ts), "breaker" by
 * a circuit breaker or budget, "fleet_all" by align fleet pause-all. The latch file carries the same word.
 */
export type PauseOrigin = "manual" | "on_a_call" | "breaker" | "fleet_all";
export const PAUSE_ORIGINS: ReadonlySet<string> = new Set<PauseOrigin>(["manual", "on_a_call", "breaker", "fleet_all"]);
/** Who paused, as sessions.paused_by records it (the Actor of B2; its CHECK list is the same six words). */
const PAUSE_ACTORS: ReadonlySet<string> = new Set<Actor>(["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_policy"]);

/** The refusal for resuming a session On a Call paused, from anywhere but align fleet call off (D3 amendment 4). */
export const CALL_PAUSE_RESUME_TEXT = "This session was paused for a call. The person ends the call with align fleet call off.";
/** The refusal for resuming one session pause-all paused, from anywhere but align fleet resume-all (D34). */
export const FLEET_PAUSE_RESUME_TEXT = "This session was paused by pause-all. The person resumes every session with align fleet resume-all.";
/**
 * The refusal for resuming a session the budget breaker paused (D27), from anywhere but the person's confirmed resume
 * (supervision/cli.ts `align supervise control`, opts.endBudget): letting it go on starts paid work again (D34).
 */
export const BUDGET_PAUSE_RESUME_TEXT =
  "This session was paused when it reached its task budget. Only the person can let it go on: they run align supervise control with action resume in their own terminal and approve it with their key.";

export interface ControlOptions {
  /** Pause: why (default "manual"). Ignored for resume and cancel. */
  origin?: PauseOrigin;
  /** Resume: this resume ends a call (engine/fleet.ts callOff only), so an "on_a_call" pause may be lifted. */
  endCall?: boolean;
  /** Resume: this resume is align fleet resume-all (engine/fleet.ts resumeAll only), so a "fleet_all" pause may be lifted. */
  endFleet?: boolean;
  /**
   * Resume: the person confirmed letting a session the budget breaker paused go on (supervision/cli.ts only, after
   * requirePersonFor and a signed cli_override budget_resume confirmation), so a "breaker" pause may be lifted.
   */
  endBudget?: boolean;
  /** Pause: the actor of the surface that paused (sessions.paused_by). Absent: not recorded (NULL). */
  by?: Actor;
}

/**
 * Pause or resume a session, or cancel its queued steering. A pause writes the latch row, the session status, its
 * pause_origin and paused_by, and (with a home) the latch file the hook clients read offline. A resume clears all of
 * them, except that a session paused for a call is resumed only by the call ending (opts.endCall): any other resume
 * throws SteerError "call_pause" and changes nothing; and a session pause-all paused is resumed only by resume-all
 * (opts.endFleet), which needs the person's approval key: any other resume (align_control, align supervise control, a
 * person's own resume of that one session) throws SteerError "fleet_pause" and changes nothing; and a session the
 * budget breaker paused (origin "breaker") is resumed only by the person's confirmed resume (opts.endBudget): any other
 * resume (align_control, an agent's align supervise control, resume-all) throws SteerError "budget_pause" and changes
 * nothing. A pause of a held session keeps the stricter hold: a breaker pause wins over pause-all (both need the
 * person's key, and resume-all leaves a breaker pause), and any other pause of a session pause-all or the breaker holds
 * keeps that origin (and, for the breaker, its reason and paused_by), so pausing and resuming it cannot lift it either.
 * Callers that pass no opts behave as before origins existed (a pause is "manual").
 */
export function control(
  db: Db, home: string | null, c: { session_id: string; action: "pause" | "resume" | "cancel_pending_steer"; reason?: string }, now = Date.now(), localTerminal = false,
  opts: ControlOptions = {},
) {
  const exists = stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(c.session_id);
  if (!exists) throw new SteerError("unknown_session", `no session "${c.session_id}"`);
  const origin: PauseOrigin = opts.origin ?? "manual";
  if (!PAUSE_ORIGINS.has(origin)) throw new SteerError("invalid_origin", `invalid pause origin "${String(origin)}"`);
  const by = opts.by ?? null;
  if (by !== null && !PAUSE_ACTORS.has(by)) throw new SteerError("invalid_actor", `invalid actor "${String(by)}"`);
  return tx(db, () => {
    if (c.action === "cancel_pending_steer") {
      const n = Number(stmt(db, "UPDATE mailbox_messages SET status = 'cancelled' WHERE status = 'pending' AND origin IS NOT 'workspace' AND to_session_id = ?").run(c.session_id).changes);
      return { session_id: c.session_id, action: c.action, cancelled: n };
    }
    const paused = c.action === "pause" ? 1 : 0;
    if (!paused && !opts.endCall && heldForCall(db, c.session_id)) throw new SteerError("call_pause", CALL_PAUSE_RESUME_TEXT);
    const held = stmt(db, "SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(c.session_id) as
      | { status: string; pause_origin: string | null; paused_by: string | null }
      | undefined;
    const fleetHeld = held?.status === "paused" && held.pause_origin === "fleet_all";
    const budgetHeld = held?.status === "paused" && held.pause_origin === "breaker";
    if (!paused && !opts.endFleet && fleetHeld) throw new SteerError("fleet_pause", FLEET_PAUSE_RESUME_TEXT);
    if (!paused && !opts.endBudget && budgetHeld) throw new SteerError("budget_pause", BUDGET_PAUSE_RESUME_TEXT);
    // Pausing a held session keeps the stricter hold, so a pause then a resume cannot lift it: the breaker's over
    // anything, pause-all's over any pause but the breaker's.
    const keepBudget = !!paused && budgetHeld && origin !== "breaker";
    const pauseOrigin: PauseOrigin = !paused ? origin : budgetHeld || origin === "breaker" ? "breaker" : fleetHeld ? "fleet_all" : origin;
    const pausedBy = keepBudget && held?.paused_by && PAUSE_ACTORS.has(held.paused_by) ? held.paused_by : by;
    const priorReason = keepBudget ? ((stmt(db, "SELECT reason FROM latches WHERE session_id = ?").get(c.session_id) as { reason: string | null } | undefined)?.reason ?? null) : null;
    const reason = keepBudget && priorReason ? priorReason : (c.reason ?? null);
    stmt(db, "INSERT INTO latches (session_id, paused, reason, updated_at) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET paused = excluded.paused, reason = excluded.reason, updated_at = excluded.updated_at").run(
      c.session_id, paused, reason, now,
    );
    if (paused) stmt(db, "UPDATE sessions SET status = 'paused', pause_origin = ?, paused_by = ? WHERE session_id = ?").run(pauseOrigin, pausedBy, c.session_id);
    // A session that still has a question open waits for the person again.
    else stmt(db, `UPDATE sessions SET status = CASE WHEN EXISTS (${OPEN_QUESTION}) THEN 'waiting_for_input' ELSE 'active' END, pause_origin = NULL, paused_by = NULL WHERE session_id = ?`).run(c.session_id, c.session_id);
    if (home) {
      const f = latchFile(home, c.session_id);
      if (localTerminal) verifyPausePath(f);
      if (paused) {
        fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
        writeAtomic(f, JSON.stringify({ session_id: c.session_id, reason, at: now, origin: pauseOrigin, ...(localTerminal ? { local_supervision: true } : {}) }));
      } else fs.rmSync(f, { force: true });
    }
    return { session_id: c.session_id, action: c.action, paused: !!paused, reason };
  });
}

/**
 * True while a call holds this session: its pause origin is "on_a_call", or a call is on and the session is in the
 * call's list (paused for the call, then paused again by hand). The second case stops a pause-then-resume from lifting
 * a call pause before the call ends; once the call ends, a hand pause made during it is an ordinary pause.
 */
function heldForCall(db: Db, session_id: string): boolean {
  const s = stmt(db, "SELECT pause_origin FROM sessions WHERE session_id = ?").get(session_id) as { pause_origin: string | null } | undefined;
  if (s?.pause_origin === "on_a_call") return true;
  const f = stmt(db, "SELECT on_a_call, paused_by_call_json FROM fleet_state WHERE id = 1").get() as { on_a_call: number; paused_by_call_json: string } | undefined;
  if (!f || Number(f.on_a_call) !== 1) return false;
  try {
    const ids: unknown = JSON.parse(f.paused_by_call_json);
    return Array.isArray(ids) && ids.includes(session_id);
  } catch {
    return false;
  }
}

export function latchFor(db: Db, session_id: string): { paused: boolean; reason: string | null } {
  const r = stmt(db, "SELECT paused, reason FROM latches WHERE session_id = ?").get(session_id) as { paused: number; reason: string | null } | undefined;
  return { paused: !!r?.paused, reason: r?.reason ?? null };
}

// ---- Escalations -------------------------------------------------------------------------------------------------

/** What a worker escalates to its supervisor. `owner_question` rows are opened by `openOwnerQuestion` only. */
export type EscalationKind = "decision_fork" | "permission_block" | "clarification";

export function openEscalation(
  db: Db,
  e: { session_id: string; harness: string; workstream_id: string; kind: EscalationKind; question: string; options?: unknown[]; context_span_id?: string | null; id?: string },
  now = Date.now(),
): string {
  const id = e.id ?? `esc_${crypto.randomBytes(8).toString("hex")}`;
  const opts = (e.options ?? []).slice(0, 12).map((o) => (typeof o === "string" ? o.slice(0, 300) : o));
  stmt(db,
    `INSERT OR IGNORE INTO escalations (escalation_id, session_id, harness, workstream_id, kind, question_text, options_json, context_span_id, status, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'open', ?)`,
  ).run(id, e.session_id, e.harness, e.workstream_id, e.kind, e.question.slice(0, 4000), opts.length ? JSON.stringify(opts) : null, e.context_span_id ?? null, now);
  stmt(db, "UPDATE sessions SET status = 'waiting_for_input' WHERE session_id = ? AND status <> 'paused'").run(e.session_id);
  return id;
}

/**
 * The worker got its answer some other way (the user replied in the harness UI): close its open escalations. Never a
 * question to the goal's owner: another person answers that one, in the workspace, possibly days later. This holds with
 * or without `onlyId`, and matters most without it: a harness that reports no call id closes everything else here.
 */
export function resolveOpenEscalations(db: Db, session_id: string, how: "answered" | "dismissed", now = Date.now(), onlyId?: string): number {
  const n = Number(
    (onlyId
      ? stmt(db, "UPDATE escalations SET status = ?, resolved_at = ? WHERE session_id = ? AND status = 'open' AND kind <> 'owner_question' AND escalation_id = ?").run(how, now, session_id, onlyId)
      : stmt(db, "UPDATE escalations SET status = ?, resolved_at = ? WHERE session_id = ? AND status = 'open' AND kind <> 'owner_question'").run(how, now, session_id)
    ).changes,
  );
  refreshWaiting(db, session_id);
  return n;
}

/** The ids of permission prompts an app showed. A question an agent asked itself has another one, and no call answers it. */
const PROMPT_ID = "esc_ask_";
const OPEN_PROMPTS = `SELECT escalation_id, question_text, created_at FROM escalations WHERE session_id = ? AND status = 'open' AND kind = 'permission_block' AND substr(escalation_id, 1, ${PROMPT_ID.length}) = '${PROMPT_ID}' AND created_at <= ?`;
type Prompt = { escalation_id: string; question_text: string; created_at: number };

export function openPermissionPrompt(db: Db, e: Omit<Parameters<typeof openEscalation>[1], "id" | "kind">, now: number): void {
  openEscalation(db, { ...e, id: `${PROMPT_ID}${crypto.randomBytes(8).toString("hex")}`, kind: "permission_block" }, now);
}

/** Whether a prompt ("Claude needs your permission to use Bash", "... to use Fetch") names this tool. */
function namesTool(prompt: string, tool: string | null): boolean {
  const word = (s: string): string => s.toLowerCase().replace(/^mcp__/, "").replace(/[^a-z0-9]+/g, "");
  const named = word(/ (?:to use|requested for) (.+?)(?: \(MCP\))?\.?$/.exec(prompt)?.[1] ?? "");
  return named !== "" && word(tool ?? "").endsWith(named);
}

/**
 * A call ended at `at`. A prompt names a tool at most, never the call that asked, so it counts as answered once none of
 * the calls that ran when it came can still be the one: the end of a parallel call, or of a subagent's, says nothing.
 */
export function answerPermissionPrompts(db: Db, session_id: string, call: { call_id: string | null; tool_name: string | null }, at: number): void {
  const prompts = stmt(db, OPEN_PROMPTS).all(session_id, at) as unknown as Prompt[];
  if (!prompts.length) return;
  const running = (stmt(db, "SELECT o.ts, e.tool_name, e.call_id FROM open_calls o JOIN exec_events e ON e.event_id = o.event_id WHERE o.session_id = ?").all(session_id) as { ts: number; tool_name: string | null; call_id: string | null }[])
    .filter((r) => r.call_id === null || r.call_id.replace(/#\d+$/, "") !== call.call_id);
  const answered = prompts.filter((p) => {
    const its = namesTool(p.question_text, call.tool_name);
    return !running.some((r) => r.ts <= p.created_at && (!its || namesTool(p.question_text, r.tool_name)));
  });
  closePrompts(db, session_id, answered, "answered", at);
}

/** The turn ended, so no prompt of it is on the screen. A subagent that still runs may have one open. */
export function endPermissionPrompts(db: Db, session_id: string, at: number): void {
  const subagent = stmt(db, "SELECT 1 FROM open_calls o JOIN exec_events e ON e.event_id = o.event_id WHERE o.session_id = ? AND e.subagent_id IS NOT NULL LIMIT 1").get(session_id);
  if (!subagent) closePrompts(db, session_id, stmt(db, OPEN_PROMPTS).all(session_id, at) as unknown as Prompt[], "dismissed", at);
}

function closePrompts(db: Db, session_id: string, prompts: readonly Prompt[], how: "answered" | "dismissed", at: number): void {
  for (const p of prompts) stmt(db, "UPDATE escalations SET status = ?, resolved_at = ? WHERE escalation_id = ? AND status = 'open'").run(how, at, p.escalation_id);
  if (prompts.length) refreshWaiting(db, session_id);
}

/** A question of this session that waits for its person. The goal owner's questions hold no session up. */
const OPEN_QUESTION = "SELECT 1 FROM escalations WHERE session_id = ? AND status = 'open' AND kind <> 'owner_question' LIMIT 1";

function refreshWaiting(db: Db, session_id: string): void {
  const open = stmt(db, OPEN_QUESTION).get(session_id);
  if (!open) stmt(db, "UPDATE sessions SET status = 'active' WHERE session_id = ? AND status = 'waiting_for_input'").run(session_id);
}

// ---- Questions to the goal's owner --------------------------------------------------------------------------------
// `align sync` opens one when the workspace accepted a question, hands over the owner's answer, and closes one that
// expired, was withdrawn or was superseded. The session never waits on it: its status stays as it is.

export interface OwnerQuestion {
  question_id: string;
  session_id: string;
  /** Written on this machine from the limit's own text. */
  question: string;
  expires_at: number;
}

/** The escalation of a question the workspace accepted. Repeating the call returns the same one. */
export function openOwnerQuestion(db: Db, q: OwnerQuestion, now = Date.now()): string {
  return tx(db, () => {
    const had = stmt(db, "SELECT escalation_id, session_id FROM escalations WHERE question_id = ?").get(q.question_id) as { escalation_id: string; session_id: string } | undefined;
    if (had) {
      if (had.session_id !== q.session_id) throw new SteerError("question_conflict", "this question belongs to another session");
      return had.escalation_id;
    }
    const s = stmt(db, "SELECT harness, workstream_id FROM sessions WHERE session_id = ?").get(q.session_id) as { harness: string; workstream_id: string } | undefined;
    if (!s) throw new SteerError("unknown_session", `no session "${q.session_id}"`);
    const id = `esc_${crypto.randomBytes(8).toString("hex")}`;
    stmt(db,
      `INSERT INTO escalations (escalation_id, session_id, harness, workstream_id, kind, question_text, status, created_at, question_id, expires_at)
       VALUES (?,?,?,?,'owner_question',?,'open',?,?,?)`,
    ).run(id, q.session_id, s.harness, s.workstream_id, q.question.slice(0, 4000), now, q.question_id, q.expires_at);
    return id;
  });
}

export interface OwnerAnswer {
  question_id: string;
  directive_id: string;
  action: "continue" | "defer" | "dismiss";
  /** The heading's two names, cleaned by the caller. The body is Align's own words, never the owner's. */
  owner: string;
  goal_title: string;
  body: string;
  /** Defer only: when the question's longer wait ends. */
  expires_at?: number;
}

/** How long an owner's answer waits for the session: the mailbox's longest lifetime. */
export const ANSWER_TTL_MS = 7 * 24 * 60 * MIN;

/**
 * Queue a goal owner's answer for the session, once per directive. Continue and Dismiss close the question; Defer leaves
 * it open with a later expiry. An answer to a question that is closed or out of time is refused.
 */
export function handOverAnswer(db: Db, a: OwnerAnswer, now = Date.now()): { message_id: string; status: string } {
  return tx(db, () => {
    const had = stmt(db, "SELECT message_id, status FROM mailbox_messages WHERE directive_id = ?").get(a.directive_id) as { message_id: string; status: string } | undefined;
    if (had) return had;
    const esc = stmt(db, "SELECT escalation_id, session_id, workstream_id, status, expires_at FROM escalations WHERE question_id = ?").get(a.question_id) as
      | { escalation_id: string; session_id: string; workstream_id: string; status: string; expires_at: number }
      | undefined;
    if (!esc) throw new SteerError("unknown_escalation", "no such question");
    if (esc.status !== "open" || esc.expires_at <= now) throw new SteerError("escalation_closed", "the question is closed");
    const id = `m_${crypto.randomBytes(8).toString("hex")}`;
    const body = `[${ANSWER_HEADER} ${a.owner}, who owns goal "${a.goal_title}", id ${id}]\n${a.body}`;
    stmt(db,
      `INSERT INTO mailbox_messages (message_id, to_session_id, to_workstream_id, reply_to_escalation_id, mode, priority, body, body_sha256, round_num, status, created_at, expires_at, origin, directive_id)
       VALUES (?,?,?,?,'next_turn','normal',?,?,0,'pending',?,?,'workspace',?)`,
    ).run(id, esc.session_id, esc.workstream_id, esc.escalation_id, body, sha256(body), now, now + ANSWER_TTL_MS, a.directive_id);
    if (a.action === "defer") {
      if (a.expires_at && a.expires_at > esc.expires_at) stmt(db, "UPDATE escalations SET expires_at = ? WHERE escalation_id = ?").run(a.expires_at, esc.escalation_id);
    } else {
      stmt(db, "UPDATE escalations SET status = 'answered', answer_message_id = ?, resolved_at = ? WHERE escalation_id = ?").run(id, now, esc.escalation_id);
    }
    return { message_id: id, status: "pending" };
  });
}

/** Close an open question: `dismissed`, or `answered` when the answer came as a request (Steer, Switch goal), whose id is
 *  recorded. True when this call closed it. */
export function closeOwnerQuestion(db: Db, question_id: string, requestId: string | null = null, now = Date.now()): boolean {
  return Number(
    stmt(db, "UPDATE escalations SET status = ?, answer_message_id = ?, resolved_at = ? WHERE question_id = ? AND status = 'open'")
      .run(requestId ? "answered" : "dismissed", requestId, now, question_id).changes,
  ) === 1;
}

/** Whether an answer reached the session: `expired` once its time is up undelivered, null for one never handed over. */
export function answerDelivery(db: Db, directive_id: string, now = Date.now()): { status: string; delivered_at: number | null } | null {
  const m = stmt(db, "SELECT status, delivered_at, expires_at FROM mailbox_messages WHERE directive_id = ?").get(directive_id) as
    | { status: string; delivered_at: number | null; expires_at: number }
    | undefined;
  return m ? { status: m.status === "pending" && m.expires_at <= now ? "expired" : m.status, delivered_at: m.delivered_at } : null;
}

export function guardrailContext(db: Db, session_id: string): { rules: GuardrailRow[]; text: string } {
  const s = stmt(db, "SELECT workstream_id, repo_root FROM sessions WHERE session_id = ?").get(session_id) as { workstream_id: string; repo_root: string | null } | undefined;
  if (!s) return { rules: [], text: "" };
  const rules = guardrailsInScope(db, session_id, s.workstream_id, s.repo_root);
  const lines = rules.map((g) => {
    const spec = JSON.parse(g.rule_spec_json);
    if (g.rule_type === "intent_note") return `- Note: ${spec.note}`;
    const what =
      g.rule_type === "deny_git_push" ? "git push" :
      g.rule_type === "deny_cmd_pattern" ? `commands matching "${spec.pattern}"` :
      g.rule_type === "deny_path_glob" ? `${spec.ops.join("/")} of ${spec.globs.join(", ")}` :
      `harness/model ${[...spec.harnesses, ...spec.models].join(", ")}`;
    return `- ${g.enforcement === "block" ? "Blocked" : "Watched"}: ${what}${g.label ? ` (${g.label})` : ""}`;
  });
  return { rules, text: lines.length ? `Align guardrails for this session:\n${lines.join("\n")}` : "" };
}
