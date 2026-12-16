import { V2Error } from "../errors";

// Process-wide in-memory relay wakeup emitter and long-poll concurrency guard.
// Stored on globalThis so every Next.js route bundle shares the same listener and active-poll tables.

export const MAX_RELAY_POLLS_PER_DEVICE = 2;
export const MAX_RELAY_POLLS_GLOBAL = 120;
export const RELAY_POLL_RETRY_AFTER_S = 5;

interface RelayWakeupState {
  byUser: Map<string, Set<() => void>>;
  byWorkspace: Map<string, Set<() => void>>;
  devicePolls: Map<string, number>;
  totalPolls: number;
}

const g = globalThis as unknown as { __alignRelayWakeup?: RelayWakeupState };

function state(): RelayWakeupState {
  return (g.__alignRelayWakeup ??= {
    byUser: new Map(),
    byWorkspace: new Map(),
    devicePolls: new Map(),
    totalPolls: 0,
  });
}

function addListener(map: Map<string, Set<() => void>>, key: string, fn: () => void) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(fn);
}

function removeListener(map: Map<string, Set<() => void>>, key: string, fn: () => void) {
  const set = map.get(key);
  if (!set) return;
  set.delete(fn);
  if (set.size === 0) map.delete(key);
}

/** Wake active relay long-polls for the named users and/or workspace. */
export function notifyRelayChange(opts: { workspaceId?: string; userIds?: readonly (string | null | undefined)[] }) {
  const s = state();
  const callbacks = new Set<() => void>();
  if (opts.workspaceId) {
    for (const cb of s.byWorkspace.get(opts.workspaceId) ?? []) callbacks.add(cb);
  }
  if (opts.userIds) {
    for (const uid of opts.userIds) {
      if (!uid) continue;
      for (const cb of s.byUser.get(uid) ?? []) callbacks.add(cb);
    }
  }
  for (const cb of callbacks) cb();
}

/** Acquire a concurrent long-poll slot for a device (max 2 per device, max 120 globally), or throw 429. */
export function acquireRelayPollSlot(deviceId: string): () => void {
  const s = state();
  const activeForDevice = s.devicePolls.get(deviceId) ?? 0;
  if (activeForDevice >= MAX_RELAY_POLLS_PER_DEVICE || s.totalPolls >= MAX_RELAY_POLLS_GLOBAL) {
    throw new V2Error(
      429,
      "too_many_polls",
      "Too many relay poll requests are already open. Try again shortly.",
      { retry_after: RELAY_POLL_RETRY_AFTER_S },
    );
  }
  s.devicePolls.set(deviceId, activeForDevice + 1);
  s.totalPolls++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = (s.devicePolls.get(deviceId) ?? 1) - 1;
    if (cur > 0) s.devicePolls.set(deviceId, cur);
    else s.devicePolls.delete(deviceId);
    s.totalPolls = Math.max(0, s.totalPolls - 1);
  };
}

/** Wait until a relay event wakes this user/workspace, the fallback timer expires, or the request aborts. */
export function waitForRelayWakeup(
  userId: string,
  workspaceIds: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || timeoutMs <= 0) return Promise.resolve(false);
  const s = state();
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const cleanup = (woken: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeListener(s.byUser, userId, onEvent);
      for (const wsId of workspaceIds) removeListener(s.byWorkspace, wsId, onEvent);
      signal.removeEventListener("abort", onAbort);
      resolve(woken);
    };
    const onEvent = () => cleanup(true);
    const onAbort = () => cleanup(false);
    const timer = setTimeout(() => cleanup(false), Math.max(1, timeoutMs));
    timer.unref?.();
    addListener(s.byUser, userId, onEvent);
    for (const wsId of workspaceIds) addListener(s.byWorkspace, wsId, onEvent);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
