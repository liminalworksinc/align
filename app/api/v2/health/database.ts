import { isBusy, run, tx } from "@/lib/v2/db";
import { safeError } from "@/lib/v2/error-log";

// Can the database be written? A read answers from memory or from an open file, so a full disk or a volume gone
// read-only passes it while every save fails. The only honest test is a write, so this makes the smallest real one: it
// stores the schema version again as it is, in an ordinary transaction (one 4 KB page to the write-ahead log, no row and
// no workspace touched).
// The route is public and the platform calls it every 30 seconds, so a success is remembered for FRESH_MS and calls that
// arrive together share one write: at most one write a minute, whoever asks. A failure is not remembered, so the check
// passes again as soon as writes do (a refused write stores nothing).

const FRESH_MS = 60_000;

interface State {
  okUntil: number;
  running: Promise<boolean> | null;
  failing: boolean;
}
const g = globalThis as unknown as { __alignWriteCheck?: State };
const state = (): State => (g.__alignWriteCheck ??= { okUntil: 0, running: null, failing: false });

async function check(schemaVersion: number): Promise<boolean> {
  const s = state();
  try {
    await tx(() => run(`PRAGMA user_version = ${schemaVersion}`));
    s.okUntil = performance.now() + FRESH_MS;
    if (s.failing) console.error("Health check: the database can be written again");
    s.failing = false;
    return true;
  } catch (e) {
    // Another write holds the lock: writes work, and this one waits for the next call.
    if (isBusy(e)) return true;
    if (!s.failing) console.error("Health check: the database cannot be written", JSON.stringify(safeError(e)));
    s.failing = true;
    return false;
  }
}

/** Whether a write to the database works now, or did within the last minute. `schemaVersion` is the version the caller
 *  has just read; only that same value is ever stored. */
export function databaseWritable(schemaVersion: number): Promise<boolean> {
  const s = state();
  if (performance.now() < s.okUntil) return Promise.resolve(true);
  return (s.running ??= check(schemaVersion).finally(() => {
    s.running = null;
  }));
}
