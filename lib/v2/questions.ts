import { all, get, run, touchWs, tx } from "./db";
import { goalRow, versionContentOf, type GoalRow } from "./goals";
import type { Limit, LimitType } from "./goal-limits";
import type { DevicePrincipal } from "./devices";
import { writeDirective, type ReceiptState } from "./directives";
import { V2Error, badRequest, conflict, notFound } from "./errors";
import { event } from "./events";
import { nowIso } from "./ids";
import { durableRetryAfterMs, takeDurable } from "./limits";
import { authorize, type PolicyPrincipal } from "./policy";
import { expireQuestions, hasQuestions, workspaceAsksOwners, type ClosedReason } from "./questions-store";
import { NOTE_MAX, requestWriter } from "./requests";
import { FUTURE_SKEW_MS, openEpoch, ownSession } from "./sessions";
import { iso, oneOf, optStr, type Body } from "./validate";
import { memberName, memberPrincipal, need } from "./workspaces";

// An agent's question to the goal's owner (LIM-2505; specs/align/directives.md "An agent's question to the goal's
// owner"). When a machine's limit check finds that a shared session's work may conflict with a limit of its goal, the
// machine may ask the goal's owner once. What it sends is ids, fixed words, counts and times: never text, a path, a
// file name or a digest, and the server refuses a body with anything else in it. The owner's page shows the limit's
// text from the goal version the server already holds. The owner answers in the browser: Continue, Defer and Dismiss
// finding reach the session as an `answer` directive; Steer and Switch goal are ordinary replan and switch_goal
// requests (lib/v2/requests.ts), so an answer never moves a session or changes a goal by itself.
//
// Only the goal's current owner and the asker read a question. No audit row names one, because workspace owners read
// the audit trail for a year. Refusals are a fixed code and a fixed sentence and never repeat what was sent.

/** aq_ and 24 base32 characters, made at random on the device: the idempotency key. */
export const QUESTION_ID_RE = /^aq_[a-z2-7]{24}$/;
export const ANSWER_ACTIONS = ["continue", "steer", "switch_goal", "defer", "dismiss"] as const;
export type AnswerAction = (typeof ANSWER_ACTIONS)[number];
const EVIDENCE = ["tool", "git", "file", "model", "example", "wording"] as const;
const REASONS = ["crossed", "after_answer"] as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How long a question waits for its owner, and how long once deferred; both from when it was created. */
export const QUESTION_WAIT_MS = 72 * HOUR_MS;
export const QUESTION_DEFERRED_WAIT_MS = 7 * DAY_MS;
/** One question per session, goal and limit in this long. */
const REPEAT_WINDOW_MS = DAY_MS;
/** Questions one asker may send about one goal in seven days, whatever became of them. */
const BUDGET = 3;
const BUDGET_WINDOW_MS = 7 * DAY_MS;
/** Question requests one device may make in one workspace, accepted or refused. */
const PER_HOUR = 6;
const PER_DAY = 20;
export const QUESTION_BODY_MAX = 1024;

type QuestionState = "open" | "deferred" | "answered" | "dismissed" | "expired" | "superseded" | "withdrawn";
interface QuestionRow {
  ws_id: string;
  id: string;
  session_key: string;
  epoch_id: string;
  device_id: string | null;
  asker_id: string;
  goal_id: string;
  goal_version: number;
  limit_id: string;
  limit_type: LimitType;
  evidence: (typeof EVIDENCE)[number];
  reason: (typeof REASONS)[number];
  first_at: string;
  last_at: string;
  turns: number;
  findings: number;
  files: number | null;
  created_at: string;
  expires_at: string;
  state: QuestionState;
  closed_reason: ClosedReason | null;
  closed_at: string | null;
  owner_seen_at: string | null;
  answer_action: AnswerAction | null;
  answered_by: string | null;
  answered_at: string | null;
  answered_at_version: number | null;
  answer_directive_id: string | null;
  answer_request_id: string | null;
}

/** v2_directives.answer_json. No text at all: the owner's name is read when it is served. */
export interface AnswerJson {
  question_id: string;
  action: Extract<AnswerAction, "continue" | "defer" | "dismiss">;
  goal: { id: string; version: number };
  limit_id: string;
  by: string;
  at: string;
}
export const answerWire = (j: AnswerJson) => ({ ...j, by: { id: j.by, name: memberName(j.by) } });

const waiting = (q: Pick<QuestionRow, "state">) => q.state === "open" || q.state === "deferred";
/** The question as it is at `now`: one past its time is expired whether or not a write has recorded it yet. */
const asOf = (q: QuestionRow, now: string): QuestionRow =>
  waiting(q) && q.expires_at <= now ? { ...q, state: "expired", closed_reason: "timed_out", closed_at: q.expires_at } : q;
const questionRow = (ws: string, id: string) => get<QuestionRow>("SELECT * FROM v2_agent_questions WHERE ws_id = ? AND id = ?", ws, id);
const later = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const secondsUntil = (at: string, now: string) => Math.max(1, Math.ceil((Date.parse(at) - Date.parse(now)) / 1000));

// ---- what a device sends ----

const BAD_QUESTION = "This question is not in the form Align takes, so nothing was stored.";
const bad = () => badRequest(BAD_QUESTION);
const SENT_KEYS = ["epoch_id", "evidence", "goal_id", "goal_version", "id", "limit_id", "limit_type", "reason", "stretch"].join();
const STRETCH_KEYS = ["files", "findings", "first_at", "last_at", "turns"].join();
const PATTERNS = { epoch_id: /^ep_[A-Za-z0-9_-]{22,64}$/, goal_id: /^g_[A-Za-z0-9_-]{8,64}$/, limit_id: /^lim_[A-Za-z0-9_-]{4,40}$/ };

type SentQuestion = Pick<QuestionRow, "id" | "epoch_id" | "goal_id" | "goal_version" | "limit_id" | "limit_type" | "evidence" | "reason" | "first_at" | "last_at" | "turns" | "findings" | "files">;

/** The nine keys a question has, each with its own pattern, and no other: 400 with one fixed sentence for anything else. */
function questionIn(b: Body): SentQuestion {
  try {
    const s = b.stretch as Body;
    if (Object.keys(b).sort().join() !== SENT_KEYS || !s || typeof s !== "object" || Array.isArray(s) || Object.keys(s).sort().join() !== STRETCH_KEYS) throw bad();
    const id = (k: keyof typeof PATTERNS) => {
      const v = b[k];
      if (typeof v !== "string" || !PATTERNS[k].test(v)) throw bad();
      return v;
    };
    const whole = (v: unknown, min: number, max: number) => {
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad();
      return v;
    };
    if (typeof b.id !== "string" || !QUESTION_ID_RE.test(b.id)) throw bad();
    const q: SentQuestion = {
      id: b.id,
      epoch_id: id("epoch_id"),
      goal_id: id("goal_id"),
      goal_version: whole(b.goal_version, 1, Number.MAX_SAFE_INTEGER),
      limit_id: id("limit_id"),
      limit_type: oneOf(b, "limit_type", ["must", "must_not", "out_of_scope"] as const),
      evidence: oneOf(b, "evidence", EVIDENCE),
      reason: oneOf(b, "reason", REASONS),
      first_at: iso(s, "first_at"),
      last_at: iso(s, "last_at"),
      turns: whole(s.turns, 1, 99),
      findings: whole(s.findings, 1, 99),
      files: s.files === null ? null : whole(s.files, 0, 99),
    };
    // Files are counted only where files are the evidence.
    if ((q.files === null) !== ["model", "example", "wording"].includes(q.evidence)) throw bad();
    if (q.last_at < q.first_at) throw bad();
    return q;
  } catch {
    throw bad(); // a validator's own message names what was sent
  }
}

const LIMIT_FIELDS = (l: Limit) => JSON.stringify([l.type, l.text, l.path_anchors ?? [], l.example_crossing ?? null, l.example_within ?? null]);
const limitOf = (ws: string, goalId: string, version: number, limitId: string) => versionContentOf(ws, goalId, version)?.limits.find((l) => l.id === limitId);

/** Count one question request of this device, accepted or refused later: 6 an hour and 20 a day in one workspace. Its
 *  own transaction, so a refusal of the question keeps the count. */
export async function countQuestionRequest(pp: PolicyPrincipal, dev: DevicePrincipal) {
  const limits = [
    { key: `questions-hour:${pp.wsId}:${dev.deviceId}`, max: PER_HOUR, windowMs: HOUR_MS },
    { key: `questions-day:${pp.wsId}:${dev.deviceId}`, max: PER_DAY, windowMs: DAY_MS },
  ];
  const wait = await tx(() => {
    if (takeDurable(limits)) return 0;
    event("agent_question_rate_limited", { ws: pp.wsId, props: { count: 1 } });
    return Math.max(1, Math.ceil(durableRetryAfterMs(limits) / 1000));
  });
  if (wait) throw new V2Error(429, "rate_limited", "This machine has asked too often. Try again later.", { retry_after: wait });
}

const sharingStopped = () => conflict("sharing_stopped", "Sharing was stopped for this session.");
const stored = (q: QuestionRow) => ({ question: { id: q.id, state: q.state, created_at: q.created_at, expires_at: q.expires_at } });

/** POST …/sessions/{key}/questions: 201 with the stored question, 200 for an identical repeat. */
export async function askQuestion(pp0: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  const q = questionIn(b);
  return tx(() => {
    const pp = memberPrincipal(pp0.wsId, pp0.userId);
    const ws = pp.wsId;
    const s = ownSession(pp, dev, key);
    need(pp, "question.ask", { kind: "session", ownerId: s.user_id });
    if (!hasQuestions()) throw conflict("questions_off", "Agents don't ask goal owners in this workspace.");
    const at = nowIso();
    expireQuestions(ws, at);
    const same = questionRow(ws, q.id);
    if (same) {
      if (same.session_key !== key || !Object.entries(q).every(([k, v]) => same[k as keyof QuestionRow] === v))
        throw conflict("question_conflict", "This question id was already used with different values.");
      return { status: 200, body: stored(same) };
    }
    if (s.state === "stopped") throw sharingStopped();
    if (!workspaceAsksOwners(ws)) throw conflict("questions_off", "Agents don't ask goal owners in this workspace.");
    if (Date.parse(q.last_at) > Date.now() + FUTURE_SKEW_MS || Date.parse(q.first_at) > Date.now() + FUTURE_SKEW_MS)
      throw new V2Error(400, "clock_skew", "This question's times are ahead of the server's clock; this device's clock is off.", { server_time: at });

    const e = openEpoch(ws, key);
    if (s.state !== "shared" || !e || e.epoch_id !== q.epoch_id || e.goal_id !== q.goal_id) throw conflict("not_bound", "This session is not on that goal now.");
    // Times are sent to the second, so the epoch's start is compared to the second too.
    if (Math.floor(Date.parse(q.first_at) / 1000) < Math.floor(Date.parse(e.starts_at) / 1000)) throw bad();
    const g = goalRow(ws, q.goal_id)!;
    if (g.status !== "active") throw conflict("goal_closed", "That goal is achieved or dropped.");
    const named = q.goal_version <= g.version ? limitOf(ws, g.id, q.goal_version, q.limit_id) : undefined;
    const current = limitOf(ws, g.id, g.version, q.limit_id);
    if (!named || !current || named.type !== q.limit_type || current.type !== q.limit_type) throw badRequest("That goal has no such limit.", "unknown_limit");
    // A limit the goal's owner added or reworded after the session took the goal asks nothing: else they could test
    // guesses about the session's work, one limit at a time.
    const opened = limitOf(ws, g.id, e.goal_version_at_start ?? 0, q.limit_id);
    if (!opened || LIMIT_FIELDS(opened) !== LIMIT_FIELDS(named) || LIMIT_FIELDS(opened) !== LIMIT_FIELDS(current))
      throw conflict("limit_changed_in_epoch", "This limit changed after the session took the goal, so no question is asked about it.");
    if (g.owner_id === pp.userId) throw conflict("own_goal", "You own this goal, so there is nobody else to ask.");
    if ((q.evidence === "example" || q.evidence === "wording") && q.turns < 2) throw badRequest("This evidence needs at least two turns.", "below_bar");

    const about = [ws, key, g.id, q.limit_id] as const;
    const ABOUT = "ws_id = ? AND session_key = ? AND goal_id = ? AND limit_id = ?";
    if (q.reason === "after_answer") {
      const acknowledged = get(
        `SELECT 1 AS x FROM v2_agent_questions q WHERE ${ABOUT} AND answer_action IN ('steer','switch_goal') AND state = 'answered'
           AND EXISTS (SELECT 1 FROM v2_receipts r WHERE r.ws_id = q.ws_id AND r.directive_id = q.answer_directive_id AND r.session_key = q.session_key)`,
        ...about,
      );
      if (!acknowledged) throw bad();
    }
    if (get("SELECT 1 AS x FROM v2_agent_questions WHERE ws_id = ? AND session_key = ? AND state IN ('open','deferred')", ws, key))
      throw conflict("question_open", "This session already has a question waiting for an answer.");
    if (get(`SELECT 1 AS x FROM v2_agent_questions WHERE ${ABOUT} AND epoch_id = ? AND answer_action IN ('continue','dismiss')`, ...about, e.epoch_id))
      throw conflict("question_suppressed", "The goal's owner already answered about this limit.");
    const last = get<{ at: string | null }>(`SELECT MAX(created_at) AS at FROM v2_agent_questions WHERE ${ABOUT}`, ...about)?.at;
    if (last && later(last, REPEAT_WINDOW_MS) > at)
      throw new V2Error(409, "question_suppressed", "This session already asked about this limit today.", { retry_after: secondsUntil(later(last, REPEAT_WINDOW_MS), at) });
    const spent = all<{ created_at: string }>(
      "SELECT created_at FROM v2_agent_questions WHERE ws_id = ? AND asker_id = ? AND goal_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?",
      ws,
      pp.userId,
      g.id,
      later(at, -BUDGET_WINDOW_MS),
      BUDGET,
    );
    if (spent.length >= BUDGET)
      throw new V2Error(429, "question_budget", "Your sessions have asked about this goal as often as they may this week.", {
        retry_after: secondsUntil(later(spent[BUDGET - 1].created_at, BUDGET_WINDOW_MS), at),
      });

    run(
      `INSERT INTO v2_agent_questions (ws_id, id, session_key, epoch_id, device_id, asker_id, goal_id, goal_version, limit_id, limit_type, evidence, reason,
         first_at, last_at, turns, findings, files, created_at, expires_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      ws, q.id, key, q.epoch_id, dev.deviceId, pp.userId, g.id, q.goal_version, q.limit_id, q.limit_type, q.evidence, q.reason,
      q.first_at, q.last_at, q.turns, q.findings, q.files, at, later(at, QUESTION_WAIT_MS),
    );
    touchWs(ws);
    return { status: 201, body: stored(questionRow(ws, q.id)!) };
  });
}

/** POST …/sessions/{key}/questions/{id}/withdraw: the asker takes back their waiting question, from the device that
 *  shares the session. Again changes nothing; one that closed another way is 409 question_closed. */
export async function withdrawQuestion(pp0: PolicyPrincipal, dev: DevicePrincipal, key: string, id: string) {
  return tx(() => {
    const pp = memberPrincipal(pp0.wsId, pp0.userId);
    ownSession(pp, dev, key);
    const at = nowIso();
    expireQuestions(pp.wsId, at);
    const q = hasQuestions() ? questionRow(pp.wsId, id) : undefined;
    if (!q || q.session_key !== key) throw notFound();
    if (!waiting(q) && q.state !== "withdrawn") throw closed(q);
    if (waiting(q)) {
      run("UPDATE v2_agent_questions SET state = 'withdrawn', closed_reason = 'asker_withdrew', closed_at = ? WHERE ws_id = ? AND id = ?", at, pp.wsId, id);
      touchWs(pp.wsId);
    }
    return stored(questionRow(pp.wsId, id)!);
  });
}

// ---- what people read ----

const closed = (q: QuestionRow) => new V2Error(409, "question_closed", "This question is closed, so nothing was recorded.", { state: q.state, closed_reason: q.closed_reason });
const objectOf = (q: QuestionRow, g: GoalRow) => ({ kind: "question" as const, goalOwnerId: g.owner_id, askerId: q.asker_id });
const person = (id: string) => ({ id, name: memberName(id) });

function questionView(pp: PolicyPrincipal, q: QuestionRow, g: GoalRow) {
  const canRead = authorize(pp, "goal.read", { kind: "goal", ownerId: g.owner_id, visibility: g.visibility, podId: g.pod_id }).ok;
  const mine = q.asker_id === pp.userId;
  const s = get<{ harness: string; started_at: string }>("SELECT harness, started_at FROM v2_sessions WHERE ws_id = ? AND session_key = ?", q.ws_id, q.session_key);
  const d = q.answer_directive_id ? get<{ kind: string; created_at: string }>("SELECT kind, created_at FROM v2_directives WHERE ws_id = ? AND id = ?", q.ws_id, q.answer_directive_id) : undefined;
  return {
    id: q.id,
    state: q.state,
    closed_reason: q.closed_reason,
    goal: { id: q.goal_id, title: canRead ? g.title : null, version: q.goal_version, owner: person(g.owner_id) },
    limit: { id: q.limit_id, type: q.limit_type, text: canRead ? (limitOf(q.ws_id, q.goal_id, q.goal_version, q.limit_id)?.text ?? null) : null },
    evidence: q.evidence,
    reason: q.reason,
    stretch: { first_at: q.first_at, last_at: q.last_at, turns: q.turns, findings: q.findings, files: q.files },
    asker: person(q.asker_id),
    // Only what the goal page already shows about a session on it; the key only to the person whose session it is.
    session: s ? { harness: s.harness, started_at: s.started_at, session_key: mine ? q.session_key : null } : null,
    created_at: q.created_at,
    expires_at: q.expires_at,
    closed_at: q.closed_at,
    owner_seen_at: q.owner_seen_at,
    answer: q.answer_action ? { action: q.answer_action, by: person(q.answered_by!), at: q.answered_at!, goal_version: q.answered_at_version!, request_id: q.answer_request_id } : null,
    // How far the answer got, in receipts. A receipt says it arrived, never what the agent then did.
    answer_status: d
      ? {
          directive_id: q.answer_directive_id!,
          kind: d.kind,
          created_at: d.created_at,
          receipts: all<{ state: ReceiptState; at: string; auto_accepted: number }>(
            "SELECT state, at, auto_accepted FROM v2_receipts WHERE ws_id = ? AND directive_id = ? AND session_key = ? ORDER BY recorded_at, rowid",
            q.ws_id,
            q.answer_directive_id!,
            q.session_key,
          ).map((r) => ({ state: r.state, at: r.at, auto_accepted: !!r.auto_accepted })),
        }
      : null,
    // The one later thing Align can know: the same session asked again about this limit after acknowledging the answer.
    asked_again_at: q.answer_request_id
      ? (get<{ at: string | null }>(
          "SELECT MIN(created_at) AS at FROM v2_agent_questions WHERE ws_id = ? AND session_key = ? AND goal_id = ? AND limit_id = ? AND reason = 'after_answer' AND created_at > ?",
          q.ws_id,
          q.session_key,
          q.goal_id,
          q.limit_id,
          q.answered_at,
        )?.at ?? null)
      : null,
    can: { answer: waiting(q) && authorize(pp, "question.answer", objectOf(q, g)).ok, withdraw: waiting(q) && mine },
  };
}
export type QuestionView = ReturnType<typeof questionView>;

const LIST_MAX = 50;
/** The questions this person may read: the ones about goals they own and the ones their own sessions asked. Waiting
 *  first, then newest. Reads only (the live stream uses it too). */
export function questionsFor(pp: PolicyPrincipal): QuestionView[] {
  if (!hasQuestions()) return [];
  const now = nowIso();
  return all<QuestionRow>(
    `SELECT q.* FROM v2_agent_questions q JOIN v2_goals g ON g.ws_id = q.ws_id AND g.id = q.goal_id
     WHERE q.ws_id = ?1 AND (g.owner_id = ?2 OR q.asker_id = ?2)
     ORDER BY q.state IN ('open','deferred') AND q.expires_at > ?3 DESC, q.created_at DESC, q.id LIMIT ${LIST_MAX}`,
    pp.wsId,
    pp.userId,
    now,
  ).map((q) => questionView(pp, asOf(q, now), goalRow(q.ws_id, q.goal_id)!));
}

/** Record that the goal's owner was shown these questions, once each. */
async function markSeen(pp: PolicyPrincipal, views: QuestionView[]) {
  const fresh = views.filter((v) => !v.owner_seen_at && v.goal.owner.id === pp.userId);
  if (!fresh.length) return;
  const at = nowIso();
  await tx(() => {
    for (const v of fresh) if (run("UPDATE v2_agent_questions SET owner_seen_at = ? WHERE ws_id = ? AND id = ? AND owner_seen_at IS NULL", at, pp.wsId, v.id)) v.owner_seen_at = at;
    touchWs(pp.wsId);
  });
}

/** GET …/questions. What a person may not read is simply not listed. */
export async function listQuestions(pp: PolicyPrincipal) {
  const questions = questionsFor(pp);
  await markSeen(pp, questions);
  return { questions };
}

/** The question for a reader, else the 404 an unknown id gets. */
function readable(pp: PolicyPrincipal, id: string) {
  const row = hasQuestions() ? questionRow(pp.wsId, id) : undefined;
  if (!row) throw notFound();
  const g = goalRow(pp.wsId, row.goal_id)!;
  need(pp, "question.read", objectOf(row, g));
  return { q: asOf(row, nowIso()), g };
}

/** GET …/questions/{id}. */
export async function getQuestion(pp: PolicyPrincipal, id: string) {
  const { q, g } = readable(pp, id);
  const v = questionView(pp, q, g);
  await markSeen(pp, [v]);
  return { question: v };
}

// ---- the owner's answer ----

/** POST …/questions/{id}/answer { action, note?, target_goal_id? }: the goal's owner only. The question's new state and
 *  the directive that carries the answer are one transaction, and a request the request path refuses refuses the answer
 *  with the same code and leaves the question as it was. */
export async function answerQuestion(pp0: PolicyPrincipal, id: string, b: Body) {
  const out = await tx(() => {
    const pp = memberPrincipal(pp0.wsId, pp0.userId);
    const { q, g } = readable(pp, id);
    need(pp, "question.answer", objectOf(q, g));
    const action = oneOf(b, "action", ANSWER_ACTIONS);
    const sends = action === "steer" || action === "switch_goal";
    if (!sends && b.note !== undefined && b.note !== null) throw badRequest("A note goes only with Steer or Switch goal.");
    if (action !== "switch_goal" && b.target_goal_id !== undefined && b.target_goal_id !== null) throw badRequest("target_goal_id goes only with switch_goal.");
    const request = { type: action === "steer" ? "replan" : "switch_goal", note: b.note, session_keys: [q.session_key], target_goal_id: b.target_goal_id };
    if (!waiting(q)) {
      if (q.answer_action !== action || q.answered_by !== pp.userId || !["answered", "dismissed"].includes(q.state) || !repeats(q, b)) throw closed(q);
      return q.answer_request_id;
    }
    if (action === "defer" && q.state === "deferred") throw conflict("already_deferred", "You already deferred this question. It still waits for an answer.");
    const at = nowIso();
    let directive: string;
    let requestId: string | null = null;
    if (sends) ({ id: requestId, directive_id: directive } = requestWriter(pp, g.id, request, q.id)());
    else {
      const answer: AnswerJson = { question_id: q.id, action: action as AnswerJson["action"], goal: { id: g.id, version: g.version }, limit_id: q.limit_id, by: pp.userId, at };
      directive = writeDirective(pp.wsId, "answer", [q.session_key], null, null, { goalId: g.id, answer })!;
    }
    const state: QuestionState = action === "defer" ? "deferred" : action === "dismiss" ? "dismissed" : "answered";
    run(
      `UPDATE v2_agent_questions SET state = ?, closed_at = ?, expires_at = ?, answer_action = ?, answered_by = ?, answered_at = ?, answered_at_version = ?,
         answer_directive_id = ?, answer_request_id = ?, owner_seen_at = COALESCE(owner_seen_at, ?) WHERE ws_id = ? AND id = ?`,
      state,
      action === "defer" ? null : at,
      action === "defer" ? later(q.created_at, QUESTION_DEFERRED_WAIT_MS) : q.expires_at,
      action,
      pp.userId,
      at,
      g.version,
      directive,
      requestId,
      at,
      pp.wsId,
      q.id,
    );
    touchWs(pp.wsId);
    return requestId;
  });
  const { q, g } = readable(pp0, id);
  return { question: questionView(pp0, q, g), request_id: out };
}

/** Whether this answer says exactly what the recorded one said: a Steer's or Switch goal's note and goal are on its
 *  request. */
function repeats(q: QuestionRow, b: Body): boolean {
  if (!q.answer_request_id) return true;
  const r = get<{ note: string | null; target_goal_id: string | null }>("SELECT note, target_goal_id FROM v2_requests WHERE ws_id = ? AND id = ?", q.ws_id, q.answer_request_id);
  return !!r && r.note === (optStr(b, "note", NOTE_MAX) ?? null) && r.target_goal_id === (b.target_goal_id ?? null);
}
