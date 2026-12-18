// SYNTHETIC test helper for mc-lock-watch.test.ts: the CLI side of `align fleet call off` on its own ledger connection,
// in a worker thread, for a temporary supervision home only. It opens the transaction the way applyRelaxAction's
// caller does (BEGIN IMMEDIATE), applies the person's recorded call_off confirmation, posts "applied" (the latch files
// are gone, nothing is committed yet), then waits until the test thread sets go[0] (it does so just before its
// reconcile, so the hold cannot run out while that thread is still busy elsewhere), holds the transaction for holdMs
// more, commits, and posts "committed" with whether the go flag came and the wall clock time of the commit. Nothing
// here reaches the network or starts a program.
import "./no-network.ts";
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { openDb } from "../../../src/supervision/db/open.ts";
import { v3ProofVerifier } from "../../../src/supervision/engine/confirm.ts";
import { latchFile } from "../../../src/supervision/engine/mailbox.ts";
import { applyRelaxAction } from "../../../src/supervision/engine/relax.ts";

const { file, home, hc, now, holdMs, ids, go } = workerData as {
  file: string; home: string; hc: string; now: number; holdMs: number; ids: string[]; go: SharedArrayBuffer;
};
const flag = new Int32Array(go);
const c = openDb(file);
const v = v3ProofVerifier(home, { now: () => now });
try {
  c.exec("BEGIN IMMEDIATE");
  const r = applyRelaxAction(c, home, v, { kind: "fleet_resume", scope: "call_off" }, { confirmation_id: hc, actor: "human_cli", via: null }, now);
  parentPort!.postMessage({ stage: "applied", ok: r.ok, files: ids.map((id) => fs.existsSync(latchFile(home, id))) });
  // Generous: under load the test thread may take seconds to reach its reconcile.
  const signalled = Atomics.wait(flag, 0, 0, 30_000) !== "timed-out" || Atomics.load(flag, 0) === 1;
  if (holdMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  const committedAt = Date.now();
  c.exec("COMMIT");
  parentPort!.postMessage({ stage: "committed", signalled, committedAt });
} finally {
  c.close();
  v.close();
}
