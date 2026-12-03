import type { DatabaseSync } from "node:sqlite";
import type { AttemptResult } from "./types.ts";

export interface PendingResult {
  readonly deliveryKey: string;
  readonly result: AttemptResult;
  readonly failures: number;
  readonly retryAt: number;
}

/** Store metadata only. No sender, network integration, artifacts, or model data. */
export function putResult(db: DatabaseSync, result: AttemptResult, now: number): void {
  db.prepare("INSERT INTO result_outbox(attempt_id,result,retry_at) VALUES(?,?,?)").run(result.attemptId, JSON.stringify(
    result.status === "stopped" ? { taskId: result.taskId, attemptId: result.attemptId, status: result.status, stopCommandId: result.stopCommandId }
      : { taskId: result.taskId, attemptId: result.attemptId, status: result.status },
  ), now);
}

export function pendingResults(db: DatabaseSync, now: number): PendingResult[] {
  return db.prepare(`SELECT attempt_id,result,failures,retry_at FROM result_outbox WHERE accepted_at IS NULL
    AND retry_at <= ? ORDER BY retry_at,attempt_id LIMIT 100`).all(now).map((entry) => ({
    deliveryKey: `result:${entry.attempt_id}`, result: JSON.parse(String(entry.result)) as AttemptResult,
    failures: Number(entry.failures), retryAt: Number(entry.retry_at),
  }));
}

/** Compare-and-set against the snapshot so duplicate failure reports do not advance backoff twice. */
export function retryResult(db: DatabaseSync, entry: PendingResult, now: number): boolean {
  if (entry.deliveryKey !== `result:${entry.result.attemptId}`) return false;
  const retryAt = now + Math.min(300_000, 1_000 * 2 ** Math.min(entry.failures, 9));
  return !!db.prepare(`UPDATE result_outbox SET failures=failures+1,retry_at=? WHERE attempt_id=?
    AND accepted_at IS NULL AND failures=? AND retry_at=? AND retry_at<=?`).run(
    retryAt, entry.result.attemptId, entry.failures, entry.retryAt, now).changes;
}

/** Used only after a local consumer durably accepts this exact delivery key. Keep the tombstone for dedup. */
export function acceptResult(db: DatabaseSync, deliveryKey: string, now: number): boolean {
  return !!db.prepare(`UPDATE result_outbox SET accepted_at=COALESCE(accepted_at,?)
    WHERE 'result:'||attempt_id=?`).run(now, deliveryKey).changes;
}
