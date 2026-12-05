import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  Attempt, AttemptResult, AttemptStatus, ControlCommand, ControlState, DeliveryReceipt, DeliveryStage,
  ReviewDecision, ReviewVerdict, StopUnconfirmedReason, Task, TaskStatus,
} from "../../packages/align-agent/src/supervision/coordination/types";
import { all, get, run, tx } from "./db";
import { conflict, forbidden, notFound, V2Error } from "./errors";
import {
  coordId, coordinationId, grantForAdapter, grantForApp, requireCoordination, requireLoopbackCoordination, requireWorkstreamAdapter, strictInput,
  workstreamGrantIdSchema, workstreamIdSchema, type AdapterActor, type AppActor, type GrantBinding,
} from "./grants";

const taskId = coordId("ct");
const attemptId = coordId("ca");
const commandId = coordId("cc");
const key = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const pair = { taskId, attemptId };
export const discoverInput = z.strictObject({});
export const delegateInput = z.strictObject({ grantId: workstreamGrantIdSchema, idempotencyKey: key });
export const inspectInput = z.strictObject({ taskId });
export const reviewInput = z.strictObject({ ...pair, verdict: z.enum(["accepted", "changes_requested", "aborted"]), idempotencyKey: key });
export const stopInput = z.strictObject({ ...pair, idempotencyKey: key });
const pollInput = z.strictObject({ workstreamId: workstreamIdSchema });
const receiptInput = z.strictObject({ ...pair, deliverySeq: z.number().int().positive(), stage: z.enum(["delivered", "acknowledged", "rejected"]) });
const resultInput = z.union([
  z.strictObject({ ...pair, status: z.enum(["completed", "failed"]) }),
  z.strictObject({ ...pair, status: z.literal("stopped"), stopCommandId: commandId }),
]);
const stopReportIdentity = { ...pair, commandId };
const stopReason = z.enum(["not_owned", "identity_lost", "scope_unknown", "timeout", "interrupt_failed", "observation_failed"]);
const stopProgressInput = z.union([
  z.strictObject({ ...stopReportIdentity, state: z.enum(["interrupt_sent", "process_reaped"]) }),
  z.strictObject({ ...stopReportIdentity, state: z.literal("confirmed"), scope: z.literal("owned_fixture_child") }),
  z.strictObject({ ...stopReportIdentity, state: z.literal("unconfirmed"), reason: stopReason }),
]);

const TASK_TTL_MS = 30 * 60_000;
const stale = () => conflict("stale_attempt", "Expected the current attempt.");
const invalidStage = () => conflict("invalid_transition", "The fixture lifecycle cannot advance to that state.");
const differentRequest = () => conflict("idempotency_conflict", "The request key already names a different operation input.");

interface TaskRow { id: string; grant_id: string; active_attempt_id: string; status: TaskStatus; created_at: number; expires_at: number }
interface AttemptRow { id: string; task_id: string; number: number; parent_id: string | null; status: AttemptStatus; created_at: number }
interface ReceiptRow { id: string; seq: number; stage: DeliveryStage; recorded_at: number }
interface ControlRow { id: string; attempt_id: string; issuer_id: string; requested_at: number }
interface ControlEventRow { state: ControlState; recorded_at: number; observed_at: number | null; evidence: string | null }
interface ReviewRow { id: string; reviewer_id: string; verdict: ReviewVerdict; idempotency_key: string; recorded_at: number }
interface ReplayRow { fingerprint: string; task_id: string; attempt_id: string }

function taskRow(id: string, now: number): TaskRow {
  const row = get<TaskRow>("SELECT * FROM v2_coord_tasks WHERE id=? AND expires_at>?", id, now);
  if (!row) throw notFound();
  return row;
}
function attemptRow(t: TaskRow, id = t.active_attempt_id): AttemptRow {
  const row = get<AttemptRow>("SELECT * FROM v2_coord_attempts WHERE task_id=? AND id=?", t.id, id);
  if (!row) throw stale();
  return row;
}
function current(t: TaskRow, id: string): AttemptRow {
  if (t.active_attempt_id !== id) throw stale();
  return attemptRow(t);
}
function task(t: TaskRow, g: GrantBinding): Task {
  return { taskId: t.id, workstreamId: g.workstream_id, grantId: g.grant_id, requesterPrincipal: g.grantee_id,
    ownerPrincipal: g.owner_id, adapterId: g.adapter_id, repoId: g.repo_id, baseSha: g.base_sha, fixtureKind: g.fixture_kind,
    activeAttemptId: t.active_attempt_id, status: t.status, createdAt: t.created_at, expiresAt: t.expires_at };
}
// The local journal uses an opaque server-minted retry key. Caller keys never go to the adapter.
function attempt(a: AttemptRow): Attempt {
  return { attemptId: a.id, taskId: a.task_id, attemptNumber: a.number, ...(a.parent_id === null ? {} : { parentAttemptId: a.parent_id }),
    idempotencyKey: a.id, status: a.status, createdAt: a.created_at };
}
function receipt(a: AttemptRow, g: GrantBinding, r: ReceiptRow): DeliveryReceipt {
  return { receiptId: r.id, taskId: a.task_id, attemptId: a.id, adapterId: g.adapter_id,
    deliverySeq: r.seq, stage: r.stage, recordedAt: r.recorded_at };
}
function publish(a: AttemptRow, stage: DeliveryStage, now: number): ReceiptRow {
  const id = coordinationId("cr");
  run("INSERT INTO v2_coord_receipts (id,attempt_id,stage,recorded_at) VALUES (?,?,?,?)", id, a.id, stage, now);
  return receiptStage(a, stage)!;
}
const receiptStage = (a: AttemptRow, stage: DeliveryStage) => get<ReceiptRow>("SELECT * FROM v2_coord_receipts WHERE attempt_id=? AND stage=?", a.id, stage);
const latestReceipt = (a: AttemptRow) => get<ReceiptRow>("SELECT * FROM v2_coord_receipts WHERE attempt_id=? ORDER BY seq DESC LIMIT 1", a.id)!;
const controlRow = (a: AttemptRow) => get<ControlRow>("SELECT * FROM v2_coord_controls WHERE attempt_id=?", a.id);
const controlEvent = (c: ControlRow, state: ControlState) => get<ControlEventRow>("SELECT * FROM v2_coord_control_events WHERE command_id=? AND state=?", c.id, state);
const latestControl = (c: ControlRow) => get<ControlEventRow>("SELECT * FROM v2_coord_control_events WHERE command_id=? ORDER BY seq DESC LIMIT 1", c.id)!;

function control(a: AttemptRow, g: GrantBinding, c: ControlRow, e: ControlEventRow): ControlCommand {
  const base = { commandId: c.id, taskId: a.task_id, attemptId: a.id, issuerPrincipal: c.issuer_id, adapterId: g.adapter_id,
    verb: "stop" as const, idempotencyKey: c.id, requestedAt: c.requested_at, recordedAt: e.recorded_at };
  switch (e.state) {
    case "confirmed": return { ...base, state: e.state, evidence: { status: "confirmed", scope: "owned_fixture_child", observedAt: e.observed_at! } };
    case "unconfirmed": return { ...base, state: e.state, evidence: { status: "unconfirmed", reason: e.evidence as StopUnconfirmedReason, observedAt: e.observed_at! } };
    default: return { ...base, state: e.state };
  }
}
function publishControl(c: ControlRow, state: ControlState, now: number, evidence?: string): ControlEventRow {
  run("INSERT INTO v2_coord_control_events (command_id,state,recorded_at,observed_at,evidence) VALUES (?,?,?,?,?)",
    c.id, state, now, evidence === undefined ? null : now, evidence ?? null);
  return controlEvent(c, state)!;
}
function reviewDecision(a: AttemptRow, r: ReviewRow): ReviewDecision {
  return { reviewId: r.id, taskId: a.task_id, attemptId: a.id, reviewerPrincipal: r.reviewer_id, verdict: r.verdict,
    idempotencyKey: r.idempotency_key, createdAt: r.recorded_at };
}
function replay(actor: AppActor, op: string, k: string): ReplayRow | undefined {
  return get<ReplayRow>("SELECT * FROM v2_coord_requests WHERE oauth_grant_id=? AND actor_id=? AND operation=? AND idempotency_key=?",
    actor.oauthGrantId, actor.principal, op, k);
}
function remember(actor: AppActor, op: string, k: string, hash: string, a: AttemptRow) {
  run("INSERT INTO v2_coord_requests (oauth_grant_id,actor_id,operation,idempotency_key,fingerprint,task_id,attempt_id) VALUES (?,?,?,?,?,?,?)",
    actor.oauthGrantId, actor.principal, op, k, hash, a.task_id, a.id);
}
const fingerprint = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function setState(t: TaskRow, a: AttemptRow, taskStatus: TaskStatus, attemptStatus: AttemptStatus) {
  run("UPDATE v2_coord_tasks SET status=? WHERE id=?", taskStatus, t.id);
  run("UPDATE v2_coord_attempts SET status=? WHERE id=?", attemptStatus, a.id);
}
function queue(t: TaskRow, a: AttemptRow, g: GrantBinding) {
  return { task: task({ ...t, active_attempt_id: a.id, status: "queued" }, g), attempt: attempt({ ...a, status: "queued" }),
    receipt: receipt(a, g, receiptStage(a, "queued")!) };
}
function insertAttempt(id: string, t: TaskRow, parent: AttemptRow | undefined, now: number): AttemptRow {
  run("INSERT INTO v2_coord_attempts (id,task_id,number,parent_id,status,created_at) VALUES (?,?,?,?,'queued',?)",
    id, t.id, (parent?.number ?? 0) + 1, parent?.id ?? null, now);
  const a = attemptRow(t, id);
  publish(a, "queued", now);
  return a;
}

export async function delegateFixture(actor: AppActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(delegateInput, raw);
  return tx(() => {
    const now = Date.now();
    const g = grantForApp(actor, p.grantId, "delegate", now);
    const hash = fingerprint(p.grantId);
    const old = replay(actor, "delegate", p.idempotencyKey);
    if (old) {
      if (old.fingerprint !== hash) throw differentRequest();
      const t = taskRow(old.task_id, now);
      return queue(t, attemptRow(t, old.attempt_id), g);
    }
    const id = coordinationId("ct"), aId = coordinationId("ca");
    run("INSERT INTO v2_coord_tasks (id,grant_id,active_attempt_id,status,created_at,expires_at) VALUES (?,?,?,'queued',?,?)",
      id, g.grant_id, aId, now, Math.min(now + TASK_TTL_MS, g.expires_at));
    const t = taskRow(id, now);
    const a = insertAttempt(aId, t, undefined, now);
    remember(actor, "delegate", p.idempotencyKey, hash, a);
    return queue(t, a, g);
  });
}

export async function inspectFixture(actor: AppActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(inspectInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    const g = grantForApp(actor, t.grant_id, "discover", now);
    const a = attemptRow(t), c = controlRow(a);
    return { task: task(t, g), attempt: attempt(a), receipt: receipt(a, g, latestReceipt(a)), control: c ? control(a, g, c, latestControl(c)) : null };
  });
}

export async function reviewFixture(actor: AppActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(reviewInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    const g = grantForApp(actor, t.grant_id, "review", now);
    if (p.verdict === "changes_requested") grantForApp(actor, t.grant_id, "delegate", now);
    const hash = fingerprint(p.taskId, p.attemptId, p.verdict);
    const old = replay(actor, "review", p.idempotencyKey);
    if (old && old.fingerprint !== hash) throw differentRequest();
    const a = old ? attemptRow(t, old.attempt_id) : current(t, p.attemptId);
    const previous = get<ReviewRow>("SELECT * FROM v2_coord_reviews WHERE attempt_id=?", a.id);
    if (old && previous) {
      const next = get<AttemptRow>("SELECT * FROM v2_coord_attempts WHERE task_id=? AND parent_id=?", t.id, a.id);
      return { review: reviewDecision(a, previous), revision: next ? queue(t, next, g) : null };
    }
    if (t.status !== "awaiting_review" || previous) throw invalidStage();
    const r = { id: coordinationId("cv"), reviewer_id: actor.principal, verdict: p.verdict, idempotency_key: p.idempotencyKey, recorded_at: now };
    run("INSERT INTO v2_coord_reviews (id,attempt_id,reviewer_id,verdict,idempotency_key,recorded_at) VALUES (?,?,?,?,?,?)",
      r.id, a.id, r.reviewer_id, r.verdict, r.idempotency_key, now);
    remember(actor, "review", p.idempotencyKey, hash, a);
    if (p.verdict !== "changes_requested") {
      run("UPDATE v2_coord_tasks SET status=? WHERE id=?", p.verdict, t.id);
      return { review: reviewDecision(a, r), revision: null };
    }
    const next = insertAttempt(coordinationId("ca"), t, a, now);
    run("UPDATE v2_coord_tasks SET active_attempt_id=?, status='queued' WHERE id=?", next.id, t.id);
    return { review: reviewDecision(a, r), revision: queue(t, next, g) };
  });
}

export async function stopFixture(actor: AppActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(stopInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    const g = grantForApp(actor, t.grant_id, "stop", now);
    const a = current(t, p.attemptId);
    const hash = fingerprint(p.taskId, p.attemptId);
    const old = replay(actor, "stop", p.idempotencyKey);
    const prev = controlRow(a);
    if (old) {
      if (old.fingerprint !== hash) throw differentRequest();
      return control(a, g, prev!, controlEvent(prev!, "requested")!);
    }
    if (a.status !== "running" || prev) throw invalidStage();
    const c = { id: coordinationId("cc"), attempt_id: a.id, issuer_id: actor.principal, requested_at: now };
    run("INSERT INTO v2_coord_controls (id,attempt_id,issuer_id,requested_at) VALUES (?,?,?,?)", c.id, a.id, c.issuer_id, now);
    const e = publishControl(c, "requested", now);
    remember(actor, "stop", p.idempotencyKey, hash, a);
    return control(a, g, c, e);
  });
}

export async function pollFixture(actor: AdapterActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(pollInput, raw);
  return tx(() => {
    const now = Date.now();
    requireWorkstreamAdapter(actor, p.workstreamId, now);
    const candidates = all<TaskRow>(`SELECT t.* FROM v2_coord_tasks t JOIN v2_coord_grants g ON g.id=t.grant_id
      WHERE g.workstream_id=? AND g.revoked_at IS NULL AND g.expires_at>? AND t.expires_at>? AND t.status IN ('queued','running')
      ORDER BY t.created_at, t.id`, p.workstreamId, now, now);
    let dispatch: { task: Task; attempt: Attempt; receipt: DeliveryReceipt } | null = null;
    let command: ControlCommand | null = null;
    for (const t of candidates) {
      let g;
      try { g = grantForAdapter(actor, t.grant_id, now); }
      catch (e) { if (e instanceof V2Error && e.code === "not_found") continue; throw e; }
      const a = attemptRow(t);
      if (a.status === "queued" && !dispatch) {
        const dispatched = receiptStage(a, "dispatched") ?? publish(a, "dispatched", now);
        dispatch = { task: task(t, g), attempt: attempt(a), receipt: receipt(a, g, dispatched) };
      } else if (a.status === "running" && !command) {
        const c = controlRow(a);
        if (c) {
          const e = latestControl(c);
          if (e.state === "requested" || e.state === "dispatched" || e.state === "interrupt_sent" || e.state === "process_reaped") {
            command = control(a, g, c, e.state === "requested" ? publishControl(c, "dispatched", now) : e);
          }
        }
      }
      if (dispatch && command) break;
    }
    return { dispatch, control: command };
  });
}

export async function reportReceipt(actor: AdapterActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(receiptInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    const g = grantForAdapter(actor, t.grant_id, now), a = current(t, p.attemptId);
    if (receiptStage(a, "dispatched")?.seq !== p.deliverySeq) throw invalidStage();
    const existing = receiptStage(a, p.stage);
    if (existing) return receipt(a, g, existing);
    const previous = latestReceipt(a).stage;
    const valid = p.stage === "delivered" ? previous === "dispatched" : p.stage === "acknowledged" ? previous === "delivered" : (previous === "dispatched" || previous === "delivered");
    if (!valid) throw invalidStage();
    const r = publish(a, p.stage, now);
    if (p.stage === "acknowledged") setState(t, a, "running", "running");
    if (p.stage === "rejected") setState(t, a, "failed", "failed");
    return receipt(a, g, r);
  });
}

export async function reportControl(actor: AdapterActor, raw: unknown) {
  requireCoordination();
  const p = strictInput(stopProgressInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    const g = grantForAdapter(actor, t.grant_id, now), a = current(t, p.attemptId), c = controlRow(a);
    if (!c || c.id !== p.commandId) throw notFound();
    const e = latestControl(c), evidence = "scope" in p ? p.scope : "reason" in p ? p.reason : undefined;
    const old = controlEvent(c, p.state);
    if (old) {
      if ((old.evidence ?? undefined) !== evidence) throw invalidStage();
      return control(a, g, c, old);
    }
    if (a.status !== "running") throw invalidStage();
    const valid = p.state === "interrupt_sent" ? e.state === "dispatched" : p.state === "process_reaped" ? e.state === "interrupt_sent" :
      p.state === "confirmed" ? e.state === "process_reaped" : ["dispatched", "interrupt_sent", "process_reaped"].includes(e.state);
    if (!valid) throw invalidStage();
    return control(a, g, c, publishControl(c, p.state, now, evidence));
  });
}

export async function reportResult(actor: AdapterActor, raw: unknown): Promise<AttemptResult> {
  requireCoordination();
  const p = strictInput(resultInput, raw);
  return tx(() => {
    const now = Date.now(), t = taskRow(p.taskId, now);
    grantForAdapter(actor, t.grant_id, now);
    const a = current(t, p.attemptId), c = controlRow(a);
    const confirmed = c && latestControl(c).state === "confirmed";
    if (p.status === "stopped" ? (!confirmed || c.id !== p.stopCommandId) : confirmed) throw invalidStage();
    if (latestReceipt(a).stage !== "acknowledged") throw invalidStage();
    if (a.status === p.status) return p;
    if (a.status !== "running") throw invalidStage();
    // If a command raced with completion, the fixture may finish before interrupt; don't leave a dispatched
    // command looking actionable and don't turn a completed run into a stop claim.
    if (c && !confirmed && p.status !== "stopped" && latestControl(c).state !== "unconfirmed") publishControl(c, "unconfirmed", now, "scope_unknown");
    setState(t, a, p.status === "completed" ? "awaiting_review" : p.status, p.status);
    return p;
  });
}

export function denyCoordinationTransfer(): never {
  requireLoopbackCoordination();
  throw forbidden("transfer_disabled", "Pilot 1 does not authorize above-metadata transfers.");
}
