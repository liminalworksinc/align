import { setTimeout as delay } from "node:timers/promises";
import { observeOwnedStop } from "./reaper.ts";
import type { HarnessHandle, StopScopeEvidence, StopUnconfirmedReason } from "./types.ts";

const MAX_STOP_MS = 5_000;
const POLL_MS = 25;
const MAX_EVENTS_BYTES = 256;

type Protocol = "sent" | "failed" | "unsupported" | "timeout" | "not_attempted";
export interface LocalV3StopObservation {
  readonly protocol: Protocol;
  readonly exit_observed: boolean;
  readonly containment: StopScopeEvidence;
}

/** Internal port, never populated from tool input. A Linux launcher must establish an exclusive,
 * pre-delegated cgroup v2 domain for this exact owned launch before its first instruction. Neither
 * the workload nor another launch may migrate tasks in/out or reuse it during this lease. Use the
 * same pinned kernel scope for both operations, verify current delegation and identity on each
 * call, and refuse on loss. This module never opens a path, provisions a cgroup, adopts a running
 * process, escalates privileges or falls back to numerical process/group signals. */
export interface DelegatedCgroupStopPort {
  readOwnedEvents(): string | null;
  /** Conditional write of `1` to that same exact owned domain's cgroup.kill. False means no proof. */
  killIfStillOwned(): boolean;
}

type ScopeCheck = { empty: true } | { empty: false; reason: StopUnconfirmedReason };
function populated(events: unknown): boolean | null {
  if (typeof events !== "string" || events.length > MAX_EVENTS_BYTES || !events.endsWith("\n")) return null;
  const seen = new Set<string>();
  let state: boolean | null = null;
  for (const line of events.slice(0, -1).split("\n")) {
    const field = /^([a-z][a-z0-9_]*) ([01])$/.exec(line);
    if (!field || field[0] !== line || seen.has(field[1])) return null;
    seen.add(field[1]);
    if (field[1] === "populated") state = field[2] === "1";
  }
  return state;
}

/** Cgroup v2 evidence algorithm with only a trusted pinned-scope port. The macOS test suite
 * supplies an in-memory port; that does not prove platform integration on Linux. */
export async function observeDelegatedCgroupEmpty(
  port: DelegatedCgroupStopPort, current: () => boolean, budgetMs: number, signal?: AbortSignal,
): Promise<ScopeCheck> {
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_STOP_MS) return { empty: false, reason: "timeout" };
  const deadline = performance.now() + budgetMs;
  let killRequested = false;
  try {
    for (;;) {
      if (signal?.aborted || performance.now() >= deadline) return { empty: false, reason: "timeout" };
      if (current() !== true) return { empty: false, reason: "identity_lost" };
      const raw = port.readOwnedEvents();
      if (raw === null) return { empty: false, reason: "identity_lost" };
      const state = populated(raw);
      if (state === null) return { empty: false, reason: "observation_failed" };
      if (signal?.aborted || performance.now() >= deadline) return { empty: false, reason: "timeout" };
      if (current() !== true) return { empty: false, reason: "identity_lost" };
      // cgroup.events `populated` includes descendants. An accepted cgroup.kill write is not proof
      // of an empty subtree. An already empty, still-owned domain needs no destructive write.
      if (state === false) return { empty: true };
      if (!killRequested) {
        if (port.killIfStillOwned() !== true) return { empty: false, reason: "observation_failed" };
        killRequested = true;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await delay(Math.min(POLL_MS, Math.ceil(remaining)), undefined, { signal });
    }
  } catch {
    return { empty: false, reason: signal?.aborted ? "timeout" : "observation_failed" };
  }
}

/** Register the exact handle at trusted launcher setup only. Never accept a handle, owner claim,
 * platform override, or OS target from a STOP request. Nothing attaches to the default drivers. */
export function createLocalV3StopController() {
  const registered = new WeakSet<HarnessHandle>();
  const active = new WeakSet<HarnessHandle>();
  function own(handle: HarnessHandle, current: () => boolean, delegated?: DelegatedCgroupStopPort) {
    if ((delegated && process.platform !== "linux") || registered.has(handle) || current() !== true) {
      throw new TypeError("Current owned STOP scope required");
    }
    const port = delegated ? Object.freeze({ readOwnedEvents: delegated.readOwnedEvents.bind(delegated),
      killIfStillOwned: delegated.killIfStillOwned.bind(delegated) }) : undefined;
    registered.add(handle);
    return Object.freeze({ stop: (waitMs: number) => stop(handle, current, port, waitMs) });
  }

  async function stop(handle: HarnessHandle, current: () => boolean, port: DelegatedCgroupStopPort | undefined, waitMs: number): Promise<LocalV3StopObservation> {
    let protocol: Protocol = "not_attempted";
    let exit_observed = false;
    const unconfirmed = (reason: StopUnconfirmedReason): LocalV3StopObservation =>
      ({ protocol, exit_observed, containment: { status: "unconfirmed", reason, observedAt: Date.now() } });
    if (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > MAX_STOP_MS) return unconfirmed("timeout");
    if (active.has(handle)) return unconfirmed("not_owned");
    active.add(handle);
    const timer = new AbortController();
    const deadline = performance.now() + waitMs;
    try {
      if (current() !== true) return unconfirmed("not_owned");
      const expired = delay(waitMs, "timeout" as const, { signal: timer.signal });
      protocol = await Promise.race([Promise.resolve().then(() => current() === true ? handle.interrupt() : "failed" as const), expired]);
      if (protocol !== "sent") {
        if (protocol === "timeout") return unconfirmed("timeout");
        protocol = protocol === "unsupported" ? "unsupported" : "failed";
        return unconfirmed("interrupt_failed");
      }
      if (current() !== true) return unconfirmed("identity_lost");
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) return unconfirmed("timeout");
      const exit = observeOwnedStop(handle, remaining, Date.now);
      if (!port) {
        const observed = await exit;
        exit_observed = observed.reaped;
        if (current() !== true) return unconfirmed("identity_lost");
        return { protocol, exit_observed, containment: observed.evidence };
      }
      const [observed, scope] = await Promise.all([exit, observeDelegatedCgroupEmpty(port, current, remaining)]);
      exit_observed = observed.reaped;
      if (current() !== true) return unconfirmed("identity_lost");
      if (!scope.empty) return unconfirmed(scope.reason);
      if (!exit_observed) return unconfirmed("observation_failed");
      if (performance.now() >= deadline) return unconfirmed("timeout");
      // Recheck the pinned scope after the independently observed exit, not just before it.
      const raw = port.readOwnedEvents();
      if (raw === null || current() !== true) return unconfirmed("identity_lost");
      if (populated(raw) !== false) return unconfirmed("observation_failed");
      if (performance.now() >= deadline) return unconfirmed("timeout");
      return { protocol, exit_observed, containment: { status: "confirmed", scope: "owned_process_scope", observedAt: Date.now() } };
    } catch { return unconfirmed("observation_failed"); }
    finally { timer.abort(); active.delete(handle); }
  }

  return Object.freeze({ own });
}
