import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acceptResult, pendingResults, putResult, retryResult } from "./outbox.ts";
import type { PendingResult } from "./outbox.ts";
import type { Attempt, AttemptResult, ControlCommand, ControlProgress, DeliveryReceipt, HarnessAcknowledgement, ModelProvenance, Task } from "./types.ts";
import { privateDirectory } from "./worktree.ts";
import type { ScratchIdentity } from "./worktree.ts";

export const HEARTBEAT_MS = 15_000;
export const LEASE_MS = 45_000;
const DB_NAME = "bridge.sqlite";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, attempt_number INTEGER NOT NULL, idem TEXT NOT NULL,
  dispatch_seq INTEGER NOT NULL, fingerprint TEXT NOT NULL, lease_token TEXT NOT NULL, lease_until INTEGER NOT NULL,
  delivery TEXT NOT NULL CHECK(delivery IN ('delivered','acknowledged')), state TEXT NOT NULL
    CHECK(state IN ('active','completed','failed','stopped','orphaned_timeout')),
  acknowledgment TEXT, result TEXT, model TEXT,
  UNIQUE(task_id,attempt_number), UNIQUE(task_id,idem)
) STRICT;
CREATE TABLE IF NOT EXISTS controls (
  command_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
  identity TEXT NOT NULL, history TEXT NOT NULL CHECK(json_array_length(history)>0), UNIQUE(attempt_id)
) STRICT;
CREATE TABLE IF NOT EXISTS result_outbox (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), result TEXT NOT NULL,
  retry_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, accepted_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS live_launches (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), binding TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS relay_attempts (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), scope TEXT NOT NULL,
  receipt_seq INTEGER, receipt_stage TEXT, control_steps INTEGER NOT NULL DEFAULT 0
) STRICT;`;

export interface LiveLaunch {
  readonly harness: string;
  readonly accountId: string;
  readonly repoId: string;
  readonly baseSha: string;
  readonly scratch: ScratchIdentity;
  readonly resumeSessionId?: string;
}
export interface RelayAttempt {
  readonly local: LocalAttempt;
  readonly receiptSeq?: number;
  readonly receiptStage?: "delivered" | "acknowledged" | "rejected";
  readonly controlSteps: number;
}

export interface Lease { readonly attemptId: string; readonly token: string }
export interface LocalAttempt {
  readonly attemptId: string;
  readonly taskId: string;
  readonly attemptNumber: number;
  readonly dispatchSeq: number;
  readonly delivery: "delivered" | "acknowledged";
  readonly state: "active" | "completed" | "failed" | "stopped" | "orphaned_timeout";
  readonly acknowledgment?: HarnessAcknowledgement;
  readonly model?: ModelProvenance;
  readonly result?: AttemptResult;
}
interface Row {
  attempt_id: string; task_id: string; attempt_number: number; dispatch_seq: number; fingerprint: string;
  lease_token: string; delivery: LocalAttempt["delivery"]; state: LocalAttempt["state"];
  acknowledgment: string | null; result: string | null; model: string | null;
}
function project(row: Row): LocalAttempt {
  return { attemptId: row.attempt_id, taskId: row.task_id, attemptNumber: row.attempt_number, dispatchSeq: row.dispatch_seq,
    delivery: row.delivery, state: row.state, ...(row.acknowledgment ? { acknowledgment: JSON.parse(row.acknowledgment) } : {}),
    ...(row.result ? { result: JSON.parse(row.result) } : {}), ...(row.model ? { model: JSON.parse(row.model) } : {}) };
}
function checkedFile(st: Stats) {
  if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) {
    throw new Error("Bridge journal requires a private owned file");
  }
}
function fileFor(state: string, create: boolean): string {
  const file = path.join(privateDirectory(state, create), DB_NAME);
  if (create) {
    const fd = openSync(file, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR, 0o600);
    try { checkedFile(fstatSync(fd)); } finally { closeSync(fd); }
  } else { checkedFile(lstatSync(file)); }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { checkedFile(lstatSync(file + suffix)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return file;
}

function controlIdentity(c: ControlCommand) {
  return { commandId: c.commandId, attemptId: c.attemptId, taskId: c.taskId, issuerPrincipal: c.issuerPrincipal,
    adapterId: c.adapterId, verb: c.verb, idempotencyKey: c.idempotencyKey, requestedAt: c.requestedAt };
}

function binding(t: Task): string {
  return JSON.stringify([t.taskId, t.workstreamId, t.grantId, t.requesterPrincipal, t.ownerPrincipal, t.adapterId, t.repoId,
    t.baseSha, t.fixtureKind, t.createdAt, t.expiresAt]);
}
function fingerprint(t: Task, a: Attempt, d: DeliveryReceipt): string {
  return JSON.stringify([binding(t), t.activeAttemptId, a.attemptId, a.attemptNumber,
    a.parentAttemptId ?? null, a.idempotencyKey, a.createdAt, d.deliverySeq, d.receiptId, d.recordedAt]);
}

export class BridgeJournal {
  readonly stateDirectory: string;
  readonly #db: DatabaseSync;
  constructor(state: string) {
    const file = fileFor(state, true);
    this.stateDirectory = path.dirname(file);
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      this.#db.exec(SCHEMA);
    } catch (error) { this.#db.close(); throw error; }
  }
  close(): void { this.#db.close(); }
  #atomic<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }
  get(attemptId: string): LocalAttempt | undefined {
    const row = this.#db.prepare("SELECT * FROM attempts WHERE attempt_id=?").get(attemptId) as Row | undefined;
    return row ? project(row) : undefined;
  }
  claim(task: Task, attempt: Attempt, dispatch: DeliveryReceipt, now: number, relayScope?: string): { record: LocalAttempt; lease?: Lease } {
    const key = fingerprint(task, attempt, dispatch);
    return this.#atomic(() => {
      const prior = this.#db.prepare("SELECT * FROM attempts WHERE attempt_id=?").get(attempt.attemptId) as Row | undefined;
      if (prior) {
        if (prior.fingerprint !== key) throw new Error("Conflicting replay of existing attempt");
        if (relayScope && !this.#db.prepare("SELECT 1 FROM relay_attempts WHERE attempt_id=? AND scope=?")
          .get(attempt.attemptId, relayScope)) throw new Error("Attempt is not bound to this relay policy");
        return { record: project(prior) };
      }
      const latest = this.#db.prepare(`SELECT * FROM attempts WHERE task_id=? ORDER BY attempt_number DESC LIMIT 1`)
        .get(task.taskId) as Row | undefined;
      if (latest ? (latest.state !== "completed" || latest.attempt_id !== attempt.parentAttemptId ||
          latest.attempt_number + 1 !== attempt.attemptNumber || latest.dispatch_seq >= dispatch.deliverySeq ||
          JSON.parse(latest.fingerprint)[0] !== binding(task))
        : (attempt.attemptNumber !== 1 || attempt.parentAttemptId !== undefined)) throw new Error("Stale or unverified attempt lineage");
      const token = randomUUID();
      this.#db.prepare(`INSERT INTO attempts(attempt_id,task_id,attempt_number,idem,dispatch_seq,fingerprint,lease_token,lease_until,delivery,state)
        VALUES(?,?,?,?,?,?,?,?,'delivered','active')`).run(attempt.attemptId, task.taskId, attempt.attemptNumber,
        attempt.idempotencyKey, dispatch.deliverySeq, key, token, now + LEASE_MS);
      if (relayScope) this.#db.prepare("INSERT INTO relay_attempts(attempt_id,scope) VALUES(?,?)").run(attempt.attemptId, relayScope);
      return { record: this.get(attempt.attemptId)!, lease: { attemptId: attempt.attemptId, token } };
    });
  }
  parentLaunch(lease: Lease, parentId: string, now: number): { launch: LiveLaunch; sessionId: string } | undefined {
    if (!this.owns(lease, now)) return;
    const row = this.#db.prepare(`SELECT p.acknowledgment,l.binding FROM attempts a JOIN attempts p
      ON a.task_id=p.task_id AND a.attempt_number=p.attempt_number+1
      JOIN live_launches l ON p.attempt_id=l.attempt_id
      WHERE a.attempt_id=? AND p.attempt_id=? AND json_extract(a.fingerprint,'$[4]')=p.attempt_id
        AND p.state='completed' AND p.delivery='acknowledged'`).get(lease.attemptId, parentId);
    if (!row) return;
    const sessionId = (JSON.parse(String(row.acknowledgment)) as HarnessAcknowledgement).harnessSessionId;
    return sessionId ? { launch: JSON.parse(String(row.binding)) as LiveLaunch, sessionId } : undefined;
  }
  recordLaunch(lease: Lease, launch: LiveLaunch, now: number): boolean {
    return !!this.#db.prepare(`INSERT INTO live_launches(attempt_id,binding) SELECT attempt_id,? FROM attempts
      WHERE attempt_id=? AND lease_token=? AND lease_until>? AND state='active' AND delivery='delivered'`)
      .run(JSON.stringify(launch), lease.attemptId, lease.token, now).changes;
  }
  relayAttempt(attemptId: string, scope: string): RelayAttempt | undefined {
    const row = this.#db.prepare(`SELECT receipt_seq,receipt_stage,control_steps FROM relay_attempts WHERE attempt_id=? AND scope=?`)
      .get(attemptId, scope);
    if (!row) return;
    return { local: this.get(attemptId)!, receiptSeq: row.receipt_seq === null ? undefined : Number(row.receipt_seq),
      receiptStage: (row.receipt_stage ?? undefined) as RelayAttempt["receiptStage"], controlSteps: Number(row.control_steps) };
  }
  relayPending(scope: string, now: number): RelayAttempt[] {
    const rows = this.#db.prepare(`SELECT r.attempt_id FROM relay_attempts r JOIN attempts a USING(attempt_id)
      LEFT JOIN result_outbox o USING(attempt_id)
      WHERE r.scope=? AND (a.state='active' OR (o.accepted_at IS NULL AND o.retry_at<=?))
      ORDER BY a.dispatch_seq LIMIT 100`).all(scope, now);
    return rows.map((row) => this.relayAttempt(String(row.attempt_id), scope)!);
  }
  relayReceipt(scope: string, attemptId: string, stage: NonNullable<RelayAttempt["receiptStage"]>, seq: number): boolean {
    return !!this.#db.prepare(`UPDATE relay_attempts SET receipt_stage=?,receipt_seq=? WHERE scope=? AND attempt_id=?
      AND ? > COALESCE(receipt_seq,(SELECT dispatch_seq FROM attempts WHERE attempt_id=?))
      AND ((?='delivered' AND receipt_stage IS NULL) OR
        (?='acknowledged' AND receipt_stage='delivered' AND EXISTS(SELECT 1 FROM attempts WHERE attempt_id=? AND delivery='acknowledged')) OR
        (?='rejected' AND (receipt_stage IS NULL OR receipt_stage='delivered') AND EXISTS(SELECT 1 FROM attempts WHERE attempt_id=? AND delivery='delivered' AND state IN ('failed','orphaned_timeout'))))`)
      .run(stage, seq, scope, attemptId, seq, attemptId, stage, stage, attemptId, stage, attemptId).changes;
  }
  relayControl(attemptId: string): ControlCommand[] {
    const row = this.#db.prepare("SELECT identity,history FROM controls WHERE attempt_id=?").get(attemptId);
    return row ? (JSON.parse(String(row.history)) as ControlProgress[])
      .map((progress) => ({ ...JSON.parse(String(row.identity)), ...progress })) : [];
  }
  relayMarkOrphanStop(scope: string, command: ControlCommand, now: number): void {
    this.#db.prepare(`INSERT OR IGNORE INTO controls(command_id,attempt_id,identity,history)
      SELECT ?,a.attempt_id,?,? FROM attempts a JOIN relay_attempts r USING(attempt_id)
      WHERE a.attempt_id=? AND a.task_id=? AND r.scope=? AND r.receipt_stage='acknowledged' AND a.state='orphaned_timeout'`)
      .run(command.commandId, JSON.stringify(controlIdentity(command)), JSON.stringify([
        { state: "dispatched", recordedAt: now },
        { state: "unconfirmed", recordedAt: now, evidence: { status: "unconfirmed", reason: "identity_lost", observedAt: now } },
      ]), command.attemptId, command.taskId, scope);
  }
  relayControlSent(scope: string, attemptId: string, expected: number): boolean {
    return !!this.#db.prepare(`UPDATE relay_attempts SET control_steps=control_steps+1 WHERE scope=? AND attempt_id=?
      AND control_steps=? AND receipt_stage='acknowledged'`).run(scope, attemptId, expected).changes;
  }
  relayResult(scope: string, attemptId: string, now: number): PendingResult | undefined {
    const row = this.#db.prepare(`SELECT o.result,o.failures,o.retry_at FROM result_outbox o JOIN relay_attempts r USING(attempt_id)
      WHERE r.scope=? AND o.attempt_id=? AND o.accepted_at IS NULL AND o.retry_at<=?`).get(scope, attemptId, now);
    return row ? { deliveryKey: `result:${attemptId}`, result: JSON.parse(String(row.result)) as AttemptResult,
      failures: Number(row.failures), retryAt: Number(row.retry_at) } : undefined;
  }
  owns(lease: Lease, now: number): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM attempts WHERE attempt_id=? AND lease_token=? AND state='active' AND lease_until>?`)
      .get(lease.attemptId, lease.token, now);
  }
  renew(lease: Lease, now: number): boolean {
    return !!this.#db.prepare(`UPDATE attempts SET lease_until=? WHERE attempt_id=? AND lease_token=? AND state='active' AND lease_until>?`)
      .run(now + LEASE_MS, lease.attemptId, lease.token, now).changes;
  }
  acknowledge(lease: Lease, ack: HarnessAcknowledgement, now: number): boolean {
    return !!this.#db.prepare(`UPDATE attempts SET delivery='acknowledged',acknowledgment=? WHERE attempt_id=? AND lease_token=?
      AND state='active' AND lease_until>? AND delivery='delivered'`).run(JSON.stringify(ack), lease.attemptId, lease.token, now).changes;
  }
  finish(lease: Lease, result: AttemptResult, now: number, model?: ModelProvenance): boolean {
    return this.#atomic(() => {
      const attempt = this.get(lease.attemptId);
      if (!attempt || !this.owns(lease, now) || attempt.taskId !== result.taskId || attempt.attemptId !== result.attemptId) return false;
      const control = this.#db.prepare("SELECT identity,history FROM controls WHERE attempt_id=?").get(lease.attemptId);
      const progress = control && (JSON.parse(String(control.history)) as ControlProgress[]).at(-1);
      if (progress && progress.state !== "confirmed" && progress.state !== "unconfirmed") return false;
      if (result.status === "stopped" ? progress?.state !== "confirmed" ||
          result.stopCommandId !== JSON.parse(String(control!.identity)).commandId
        : progress?.state === "confirmed") return false;
      if (result.status === "completed" && attempt.delivery !== "acknowledged") return false;
      this.#db.prepare("UPDATE attempts SET state=?,result=?,model=? WHERE attempt_id=?")
        .run(result.status, JSON.stringify(result), model ? JSON.stringify(model) : null, lease.attemptId);
      putResult(this.#db, result, now);
      return true;
    });
  }
  recoverExpired(now: number): number {
    return this.#atomic(() => {
      const rows = this.#db.prepare("SELECT * FROM attempts WHERE state='active' AND lease_until<=?").all(now) as unknown as Row[];
      for (const row of rows) {
        this.#db.prepare(`UPDATE controls SET history=json_insert(history,'$[#]',json(?)) WHERE attempt_id=?
          AND json_extract(history,'$[#-1].state') NOT IN ('confirmed','unconfirmed')`)
          .run(JSON.stringify({ state: "unconfirmed", recordedAt: now,
            evidence: { status: "unconfirmed", reason: "identity_lost", observedAt: now } }), row.attempt_id);
        const confirmed = this.#db.prepare(`SELECT command_id FROM controls WHERE attempt_id=? AND json_extract(history,'$[#-1].state')='confirmed'`).get(row.attempt_id);
        const result: AttemptResult = confirmed ? { taskId: row.task_id, attemptId: row.attempt_id, status: "stopped", stopCommandId: String(confirmed.command_id) }
          : { taskId: row.task_id, attemptId: row.attempt_id, status: "failed" };
        this.#db.prepare("UPDATE attempts SET state=?,result=? WHERE attempt_id=?")
          .run(confirmed ? "stopped" : "orphaned_timeout", JSON.stringify(result), row.attempt_id);
        putResult(this.#db, result, now);
      }
      return rows.length;
    });
  }
  controlHistory(command: ControlCommand): ControlCommand[] {
    const row = this.#db.prepare("SELECT identity,history FROM controls WHERE command_id=?").get(command.commandId);
    if (!row) return [];
    const identity = controlIdentity(command);
    if (row.identity !== JSON.stringify(identity)) throw new Error("Conflicting STOP replay");
    return (JSON.parse(String(row.history)) as ControlProgress[]).map((progress) => ({ ...identity, ...progress }));
  }
  getControl(command: ControlCommand): ControlCommand | undefined { return this.controlHistory(command).at(-1); }
  beginControl(lease: Lease, command: ControlCommand, now: number): void {
    this.#atomic(() => {
      const attempt = this.get(lease.attemptId);
      if (!this.owns(lease, now) || !attempt || attempt.delivery !== "acknowledged" ||
          attempt.taskId !== command.taskId || attempt.attemptId !== command.attemptId) {
        throw new Error("STOP does not target an acknowledged, owned active attempt");
      }
      this.#db.prepare("INSERT INTO controls(command_id,attempt_id,identity,history) VALUES(?,?,?,?)").run(command.commandId,
        command.attemptId, JSON.stringify(controlIdentity(command)), JSON.stringify([{ state: "dispatched", recordedAt: now }]));
    });
  }
  advanceControl(lease: Lease, command: ControlCommand, expected: ControlProgress["state"], progress: ControlProgress): boolean {
    const next = progress.state;
    if (!["dispatched", "interrupt_sent", "process_reaped"].includes(expected) || !(next === "unconfirmed" ||
        (expected === "dispatched" && next === "interrupt_sent") || (expected === "interrupt_sent" && next === "process_reaped") ||
        (expected === "process_reaped" && next === "confirmed"))) return false;
    return !!this.#db.prepare(`UPDATE controls SET history=json_insert(history,'$[#]',json(?)) WHERE command_id=? AND attempt_id=?
      AND json_extract(history,'$[#-1].state')=?
      AND EXISTS(SELECT 1 FROM attempts WHERE attempt_id=? AND lease_token=? AND state='active' AND lease_until>?)`).run(
      JSON.stringify(progress), command.commandId, lease.attemptId, expected, lease.attemptId, lease.token, progress.recordedAt).changes;
  }
  pending(now: number): PendingResult[] { return pendingResults(this.#db, now); }
  retry(entry: PendingResult, now: number): boolean { return retryResult(this.#db, entry, now); }
  accept(deliveryKey: string, now: number): boolean { return acceptResult(this.#db, deliveryKey, now); }
}

/** Counts only; no state directory is created when nothing has ever run. */
export function bridgeStatus(state: string): { active: number; pendingResults: number; expiredLeases: number } {
  let file: string;
  try { file = fileFor(state, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { active: 0, pendingResults: 0, expiredLeases: 0 };
    throw error;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const now = Date.now();
    return { active: Number(db.prepare("SELECT count(*) AS n FROM attempts WHERE state='active' AND lease_until>?").get(now)!.n),
      pendingResults: Number(db.prepare("SELECT count(*) AS n FROM result_outbox WHERE accepted_at IS NULL").get()!.n),
      expiredLeases: Number(db.prepare("SELECT count(*) AS n FROM attempts WHERE state='active' AND lease_until<=?").get(now)!.n) };
  } finally { db.close(); }
}
