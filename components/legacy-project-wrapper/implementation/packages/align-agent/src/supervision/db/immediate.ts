import type { Db } from "./open.ts";

/** Own a short, synchronous write transaction. Never join a possibly deferred transaction. */
export function withImmediateTransaction<T>(db: Db, write: () => T): T {
  if (db.isTransaction) throw new Error("An independent immediate transaction is required");
  // BEGIN can fail with SQLITE_BUSY. If it does, we do not own a transaction to roll back.
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = write();
    if (value !== null && (typeof value === "object" || typeof value === "function") &&
        typeof (value as { then?: unknown }).then === "function") {
      // Guard accidental async callbacks; this cannot cancel work they've already started.
      void Promise.resolve(value).catch(() => {});
      throw new TypeError("Immediate transaction callback must be synchronous");
    }
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
