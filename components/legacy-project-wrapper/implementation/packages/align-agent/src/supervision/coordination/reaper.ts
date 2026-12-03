import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessDriver, HarnessHandle, HarnessResult, StopScopeEvidence } from "./types.ts";

// The only process allowed to create local OS evidence. Fixed source, no network/repository access,
// no tool calls or descendants; the Node permission model additionally denies FS/child/worker access.
// No local PID is ever signalled or serialized. STOP uses the already-owned IPC channel.
const FIXTURE = `
const kind = process.argv[1];
let stopping = false;
const timer = setTimeout(() => process.exit(2), 30_000);
process.on('disconnect', () => process.exit(2));
process.on('message', (message) => {
  if (message !== 'stop' || stopping) return;
  stopping = true;
  clearTimeout(timer);
  process.send('interrupted', () => process.exit(0));
});
if (!['docs_typo','unit_test','wait_for_stop'].includes(kind)) process.exit(2);
process.send('accepted', () => {
  if (kind === 'wait_for_stop' || stopping) return;
  const passed = kind === 'docs_typo' ? 'a teh typo'.replace('teh','the') === 'a the typo' : [1,2,3].reduce((a,b)=>a+b,0) === 6;
  clearTimeout(timer);
  process.send(passed ? 'completed' : 'failed', () => process.exit(passed ? 0 : 1));
});`;

const owned = new WeakMap<HarnessHandle, Promise<{ exitObserved: boolean; interrupted: boolean }>>();
const liveExit = new WeakMap<HarnessHandle, Promise<boolean>>();

/** For trusted local drivers: associate an actual owned ChildProcess exit observation, never a PID or protocol message. */
export function trackOwnedLiveExit(handle: HarnessHandle, exit: Promise<boolean>): void {
  if (!liveExit.has(handle)) liveExit.set(handle, exit.catch(() => false));
}

export const ownedFixtureDriver: HarnessDriver = {
  kind: "fixture",
  async start({ task, worktreePath, signal }) {
    if (signal.aborted) throw new Error("Fixture lease inactive");
    const child = spawn(process.execPath, ["--permission", "--disable-warning=ExperimentalWarning", "-e", FIXTURE, task.fixtureKind], {
      cwd: worktreePath, env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], shell: false,
    });
    const accepted = Promise.withResolvers<{ model: { kind: "unknown" } }>();
    const result = Promise.withResolvers<HarnessResult>();
    const scope = Promise.withResolvers<{ exitObserved: boolean; interrupted: boolean }>();
    let status: HarnessResult["status"] = "failed";
    let stopSent = false;
    const interrupt = async (): Promise<"sent" | "failed"> => {
      if (!child.connected || stopSent) return "failed";
      stopSent = true;
      return new Promise((resolve) => {
        try { child.send("stop", (err) => resolve(err ? "failed" : "sent")); }
        catch { resolve("failed"); }
      });
    };
    const abort = () => { void interrupt(); };
    signal.addEventListener("abort", abort, { once: true });
    child.on("message", (event) => {
      if (event === "accepted") accepted.resolve({ model: { kind: "unknown" } });
      else if (event === "completed" || event === "failed" || (event === "interrupted" && stopSent)) status = event;
    });
    child.once("error", () => {
      accepted.reject(new Error("Fixture did not acknowledge"));
      result.resolve({ status: "failed" });
      scope.resolve({ exitObserved: false, interrupted: false });
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      accepted.reject(new Error("Fixture exited without acknowledging"));
      result.resolve({ status: code === 0 ? status : "failed" });
    });
    child.once("exit", (code) => scope.resolve({ exitObserved: true, interrupted: code === 0 && status === "interrupted" }));
    const handle = { acknowledged: accepted.promise, result: result.promise, interrupt };
    owned.set(handle, scope.promise);
    return handle;
  },
};

export async function observeOwnedStop(handle: HarnessHandle, waitMs: number, now: () => number): Promise<{
  reaped: boolean; evidence: StopScopeEvidence;
}> {
  const proof = owned.get(handle);
  const observedLive = liveExit.get(handle);
  if (!proof && !observedLive) return { reaped: false, evidence: { status: "unconfirmed", reason: "scope_unknown", observedAt: now() } };
  const timeout = new AbortController();
  try {
    const expired = delay(waitMs, null, { signal: timeout.signal });
    if (!proof && observedLive) {
      const observed = await Promise.race([observedLive, expired]);
      return { reaped: observed === true, evidence: { status: "unconfirmed", reason: "scope_unknown", observedAt: now() } };
    }
    const observed = await Promise.race([proof!, expired]);
    const observedAt = now();
    if (observed?.exitObserved && observed.interrupted) {
      return { reaped: true, evidence: { status: "confirmed", scope: "owned_fixture_child", observedAt } };
    }
    return { reaped: observed?.exitObserved ?? false, evidence: { status: "unconfirmed", reason: !observed ? "timeout" : "observation_failed", observedAt } };
  } finally { timeout.abort(); }
}
