import { all, get, run, touchWs, tx } from "./db";
import { V2Error, badRequest, notFound } from "./errors";
import { event } from "./events";
import { newId, nowIso } from "./ids";
import { goalCore, goalObj, bindableFor, goalRow, type GoalCore, type GoalRow } from "./goals";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import type { DevicePrincipal } from "./devices";
import { displayName } from "./display-name";
import { isSample } from "./sample-data";
import { principalIn } from "./workspaces";
import { answerWire, type AnswerJson } from "./questions";
import { hasQuestions } from "./questions-store";
import { expireStoppedSessionTargets, holdWire, requestReceipt, requestWire, type HoldJson, type RequestJson } from "./requests";

// Directives: what reaches local agents. Only structured content: ratified goal fields, enumerated states and
// Align's typed requests (lib/v2/requests.ts: a request's type, goal, sender and quoted note; a goal hold), never
// alignment notes or counters. Rows are written inside the transaction of the change that caused them (callers run
// these functions inside tx()); devices fetch them by cursor.

export type DirectiveKind = "goal_version" | "binding_changed" | "binding_suspended" | "stop" | "resume" | "request" | "hold" | "release" | "answer";
export interface Binding {
  goal_id: string | null;
  // binding_suspended: "cancel_pending" when the session never opened the binding it is losing (LIM-2441): its machine
  // drops the pending binding_changed and keeps its own binding.
  effective: "next_root_turn" | "cancel_pending";
  cause: string; // "alignment:<al_id>" | "goal_closed:<al_id>" (binding_suspended: the target was achieved or dropped) | "manual"
}

interface DirectiveRow {
  seq: number;
  id: string;
  ws_id: string;
  kind: DirectiveKind;
  goal_id: string | null;
  goal_json: string | null;
  binding_json: string | null;
  request_json: string | null;
  hold_json: string | null;
  answer_json?: string | null;
  created_at: string;
}

/** What a request, hold, release or answer directive carries besides its kind: the goal it is about (no snapshot) and
 *  the request reference, the hold's who, why and when, or the goal owner's answer to an agent's question. A stop or a
 *  resume keeps its who, why and when the same way, for Align's own pages: no device gets them (serialize). */
export interface DirectiveExtra {
  goalId?: string;
  request?: RequestJson;
  hold?: HoldJson;
  answer?: AnswerJson;
}

/** Write one directive and its targets. No targets, no directive. */
export function writeDirective(ws: string, kind: DirectiveKind, sessionKeys: string[], goal: GoalCore | null, binding: Binding | null, extra?: DirectiveExtra, at = nowIso()): string | null {
  const keys = [...new Set(sessionKeys)];
  if (!keys.length) return null;
  const id = newId("dir");
  run(
    // Numbered by the clock, or one above the last number if that is higher: after a restore from an older copy a new
    // message still gets a higher number than any a computer had, and a computer passes over the others.
    "INSERT INTO v2_directives (seq, id, ws_id, kind, goal_id, goal_json, binding_json, request_json, hold_json, created_at) VALUES (max(?, 1 + coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'v2_directives'), 0)), ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    Date.now(),
    id,
    ws,
    kind,
    goal?.id ?? extra?.goalId ?? null,
    goal ? JSON.stringify(goal) : null,
    binding ? JSON.stringify(binding) : null,
    extra?.request ? JSON.stringify(extra.request) : null,
    extra?.hold ? JSON.stringify(extra.hold) : null,
    at,
  );
  // The column exists from migration 43 on, and only a question's answer, which needs that migration, fills it.
  if (extra?.answer) run("UPDATE v2_directives SET answer_json = ? WHERE id = ?", JSON.stringify(extra.answer), id);
  for (const k of keys) run("INSERT INTO v2_directive_targets (ws_id, directive_id, session_key) VALUES (?, ?, ?)", ws, id, k);
  touchWs(ws);
  // The workspace's first directive that reached a session (no actor: several actions write directives).
  event("first_directive", { ws, props: { kind } });
  return id;
}

const onGoal = (ws: string, goalId: string) =>
  all<{ session_key: string }>(
    `SELECT s.session_key FROM v2_sessions s
     LEFT JOIN v2_epochs e ON e.ws_id = s.ws_id AND e.session_key = s.session_key AND e.ends_at IS NULL
     WHERE s.ws_id = ? AND s.state <> 'stopped' AND (e.goal_id = ? OR s.governing_goal_id = ?)
     ORDER BY s.session_key`,
    ws,
    goalId,
    goalId,
  ).map((r) => r.session_key);

/** Sessions a goal change reaches: still shared (or suspended), and either bound to the goal by their current
 *  epoch or governed by it. A sample has no agent behind it, so nothing is ever sent to one. */
export const goalTargets = (ws: string, goalId: string) => onGoal(ws, goalId).filter((k) => !isSample(k));
/** The sample workspace's agents on a goal. */
export const goalSamples = (ws: string, goalId: string) => onGoal(ws, goalId).filter(isSample);

export function goalVersionDirective(ws: string, g: GoalRow): string | null {
  return writeDirective(ws, "goal_version", goalTargets(ws, g.id), goalCore(g), null);
}

/** A goal snapshot as the wire shows it now: snapshots stored before teams were called teams carry `pod` and
 *  visibility "pod" and no level, and those stored before limits existed carry no `limits` (read as none). The MCP
 *  server reads them the same way (lib/mcp/register.ts). A snapshot's limits are those of the saved version it
 *  carries: limit text reaches agents only that way. Snapshots stored before targets existed carry no `target_share`
 *  (read as null, no target). The owner's name is the one they had then, in today's shape (lib/v2/display-name.ts). */
export function goalSnapshot(json: string): GoalCore {
  const { pod, visibility, ...rest } = JSON.parse(json) as Omit<GoalCore, "visibility" | "limits" | "target_share"> & {
    pod?: { id: string; name: string } | null;
    visibility: string;
    limits?: GoalCore["limits"];
    target_share?: number | null;
  };
  return {
    ...rest,
    owner: { ...rest.owner, name: displayName(rest.owner.name) },
    team: rest.team ?? pod ?? null,
    level: rest.level ?? "team",
    visibility: (visibility === "pod" ? "team" : visibility) as GoalCore["visibility"],
    limits: rest.limits ?? [],
    target_share: rest.target_share ?? null,
  };
}

/** The ids among `ids` of goals this person can read. */
const readableIds = (pp: PolicyPrincipal, ids: string[]) =>
  ids.filter((id) => {
    const g = goalRow(pp.wsId, id);
    return !!g && canReadGoal(pp, goalObj(g));
  });

function serialize(dev: DevicePrincipal, d: DirectiveRow, keys: string[]) {
  let goal: (GoalCore & { bindable: boolean }) | null = null;
  const pp = principalIn(dev, d.ws_id);
  if (d.goal_json) {
    // The goal as ratified when the directive was written; withheld if this user can no longer see it.
    const live = d.goal_id ? goalRow(d.ws_id, d.goal_id) : undefined;
    // The snapshot names every goal it depends on; a reader gets only the ones they can read, as in the goals feed.
    if (live && canReadGoal(pp, goalObj(live))) {
      const snap = goalSnapshot(d.goal_json);
      goal = { ...snap, depends_on: readableIds(pp, snap.depends_on ?? []), bindable: bindableFor(pp, live) };
    }
  }
  return {
    id: d.id,
    seq: d.seq,
    ws: d.ws_id,
    kind: d.kind,
    session_keys: keys,
    goal,
    binding: d.binding_json ? (JSON.parse(d.binding_json) as Binding) : null,
    created_at: d.created_at,
    // Only on the kinds that carry them, so the other kinds' shape is unchanged.
    ...(d.kind === "request" ? { request: d.request_json ? requestWire(pp, JSON.parse(d.request_json) as RequestJson) : null } : {}),
    ...(d.kind === "hold" || d.kind === "release" ? { hold: d.hold_json && d.goal_id ? holdWire(pp, d.kind, d.goal_id, JSON.parse(d.hold_json) as HoldJson) : null } : {}),
    ...(d.kind === "answer" ? { answer: d.answer_json ? answerWire(JSON.parse(d.answer_json) as AnswerJson) : null } : {}),
  };
}

export type Directive = ReturnType<typeof serialize>;

/** Directives after `cursor` for this device's own sessions in its granted workspaces, oldest first. */
export function directivesFor(dev: DevicePrincipal, cursor: number, limit = 100): Directive[] {
  const ws = [...dev.grants];
  // Read before every prompt of every session, and nearly always nothing is new.
  const later = get<{ n: number }>("SELECT COUNT(*) AS n FROM (SELECT 1 FROM v2_directives WHERE seq > ? LIMIT ?)", cursor, limit + 1)!.n;
  if (!ws.length || !later) return [];
  // The order of the tables is written out. SQLite has no statistics here, and by itself reads every delivery of the
  // workspace once for each session of the computer: 2 s with 400 sessions and 70,000 deliveries, in which the server
  // answers nobody. It starts from the few messages since the last read, or, for a computer that is far behind, from its
  // own sessions.
  const from =
    later <= limit
      ? `v2_directives d NOT INDEXED CROSS JOIN v2_directive_targets t ON t.directive_id = d.id
         CROSS JOIN v2_sessions s ON s.ws_id = t.ws_id AND s.session_key = t.session_key`
      : `v2_sessions s CROSS JOIN v2_directive_targets t INDEXED BY v2_directive_targets_key ON t.ws_id = s.ws_id AND t.session_key = s.session_key
         CROSS JOIN v2_directives d ON d.id = t.directive_id`;
  const rows = all<DirectiveRow & { keys: string }>(
    `SELECT d.seq, d.id, d.ws_id, d.kind, d.goal_id, d.goal_json, d.binding_json, d.request_json, d.hold_json, ${hasQuestions() ? "d.answer_json, " : ""}d.created_at, group_concat(t.session_key, ' ') AS keys
     FROM ${from}
     WHERE s.device_id = ? AND s.user_id = ? AND d.seq > ? AND d.ws_id IN (${ws.map(() => "?").join(",")})
     GROUP BY d.seq ORDER BY d.seq LIMIT ?`,
    dev.deviceId,
    dev.user.id,
    cursor,
    ...ws,
    limit,
  );
  return rows.map((r) => serialize(dev, r, r.keys.split(" ").sort()));
}

/** How far back the directives answer lists the person's ended sessions (`endedSessionsFor`). */
const ENDED_LOOKBACK_MS = 30 * 86_400_000;

/**
 * The device's person's sessions whose share has ended on the server in the last 30 days, in the workspaces this device
 * reaches now (newest first, at most 200): stopped on the web (Stop sharing) or by the device that shared it
 * (`ended_reason` null; another device can't stop a session it does not hold), ended because the person was removed from the workspace and is back (`member_removed`), or
 * ended when the device holding it signed out (`device_signed_out`). A stop or resume reaches a device as a directive,
 * but an end of sharing has none, and a device would otherwise hear of it only at the session's next usage upload
 * (refused `sharing_stopped`): listed in every directives answer, the device ends its own share at its next pass
 * (E2E-AGENT cycle 8). Every device of the person, not only the asking one: a machine that paired again (`align login`
 * after a logout, or replacing its live pairing) holds the sessions of its earlier device, whose stop on the web it
 * must still hear (E2E-AGENT cycle 9 C9-1). A device matches only the keys it can compute (its machine's secret), so
 * another machine's entries are inert there; the device's own stops are listed too, and it already knows them.
 */
export function endedSessionsFor(dev: DevicePrincipal, nowMs = Date.now()) {
  const ws = [...dev.grants];
  if (!ws.length) return [];
  return all<{ ws_id: string; session_key: string; ended_reason: string | null; stopped_at: string }>(
    `SELECT ws_id, session_key, ended_reason, stopped_at FROM v2_sessions
     WHERE user_id = ? AND state = 'stopped' AND stopped_at >= ? AND ws_id IN (${ws.map(() => "?").join(",")})
     ORDER BY stopped_at DESC LIMIT 200`,
    dev.user.id,
    new Date(nowMs - ENDED_LOOKBACK_MS).toISOString(),
    ...ws,
  ).map((r) => ({ ws: r.ws_id, session_key: r.session_key, ended_reason: r.ended_reason ?? null, stopped_at: r.stopped_at }));
}

export function parseCursor(v: string | null): number {
  if (v === null || v === "") return 0;
  if (!/^\d{1,15}$/.test(v)) throw badRequest("cursor must be a sequence number");
  return Number(v);
}

export const RECEIPT_STATES = ["received", "applied", "enforced", "accepted", "declined"] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

/** A delivery receipt (idempotent per directive, session, state and auto_accepted, so the developer's accept after the
 *  agent's own is recorded too): only for a directive that targets one of this user's sessions on this device.
 *  received, applied and enforced report delivery; accepted and declined answer a request directive (the developer's
 *  answer, or, with `autoAccepted`, the agent doing a safe request on its own) and move that session's request state
 *  (lib/v2/requests.ts requestReceipt), whose result is returned as `request_state`. */
export async function recordReceipt(dev: DevicePrincipal, directiveId: string, sessionKey: string, state: ReceiptState, at: string, autoAccepted = false) {
  const t = get<{ ws_id: string; kind: DirectiveKind; request_json: string | null; session_state: string; ended_reason: string | null }>(
    `SELECT t.ws_id, d.kind, d.request_json, s.state AS session_state, s.ended_reason FROM v2_directive_targets t
     JOIN v2_directives d ON d.id = t.directive_id
     JOIN v2_sessions s ON s.ws_id = t.ws_id AND s.session_key = t.session_key
     WHERE t.directive_id = ? AND t.session_key = ? AND s.user_id = ? AND s.device_id = ?`,
    directiveId,
    sessionKey,
    dev.user.id,
    dev.deviceId,
  );
  if (!t || !dev.grants.has(t.ws_id)) throw notFound();
  const answer = state === "accepted" || state === "declined";
  if (answer && t.kind !== "request") throw badRequest("accepted and declined answer a request directive");
  if (autoAccepted && state !== "accepted") throw badRequest("auto_accepted goes only with state accepted");
  const request = t.kind === "request" && t.request_json ? (JSON.parse(t.request_json) as RequestJson) : null;
  // An answer from a session whose sharing was stopped (or ended): its requests expired then, so the answer is refused
  // with why, never taken as if it reached the sender (E2E-AGENT cycle 13). Delivery receipts are still recorded.
  if (answer && request && t.session_state === "stopped") {
    await tx(() => expireStoppedSessionTargets(t.ws_id, sessionKey, nowIso()));
    throw new V2Error(409, "request_expired", "This request expired: this session's sharing was stopped, so it no longer takes answers.", { ended_reason: t.ended_reason ?? null });
  }
  return tx(() => {
    touchWs(t.ws_id);
    const n = run(
      "INSERT OR IGNORE INTO v2_receipts (ws_id, directive_id, session_key, state, at, recorded_at, auto_accepted) VALUES (?, ?, ?, ?, ?, ?, ?)",
      t.ws_id,
      directiveId,
      sessionKey,
      state,
      at,
      nowIso(),
      autoAccepted ? 1 : 0,
    );
    if (!request) return { fresh: n > 0 };
    return { fresh: n > 0, request_state: requestReceipt(t.ws_id, request.request_id, sessionKey, state, autoAccepted, dev.user.id) };
  });
}

/** A session's latest stop or resume: who asked for it and why (null when Align did not record it, before 2026-12), and
 *  how far it got. */
export interface StopStatus {
  directive_id: string;
  kind: DirectiveKind;
  created_at: string;
  by: string | null;
  reason: string | null;
  receipts: { state: ReceiptState; at: string }[];
}

/** Per session (of `keys`, a JSON list), its latest stop or resume and its receipts. */
export function stopStatuses(ws: string, keys: string): Map<string, StopStatus> {
  const out = new Map<string, StopStatus>();
  const rows = all<{ session_key: string; id: string; kind: DirectiveKind; created_at: string; hold_json: string | null; state: ReceiptState | null; at: string | null }>(
    `SELECT l.session_key, l.id, l.kind, l.created_at, l.hold_json, r.state, r.at FROM (
       SELECT t.session_key, d.id, d.kind, d.created_at, d.hold_json, ROW_NUMBER() OVER (PARTITION BY t.session_key ORDER BY d.seq DESC) AS n
       FROM v2_directive_targets t JOIN v2_directives d ON d.id = t.directive_id
       WHERE t.ws_id = ? AND t.session_key IN (SELECT value FROM json_each(?)) AND d.kind IN ('stop','resume')
     ) l LEFT JOIN v2_receipts r ON r.directive_id = l.id AND r.session_key = l.session_key
     WHERE l.n = 1 ORDER BY l.session_key, r.at, r.state`,
    ws,
    keys,
  );
  for (const r of rows) {
    let s = out.get(r.session_key);
    if (!s) {
      const who = r.hold_json ? (JSON.parse(r.hold_json) as HoldJson) : null;
      out.set(r.session_key, (s = { directive_id: r.id, kind: r.kind, created_at: r.created_at, by: who?.by ?? null, reason: who?.reason ?? null, receipts: [] }));
    }
    if (r.state !== null) s.receipts.push({ state: r.state, at: r.at! });
  }
  return out;
}
