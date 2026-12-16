import { badRequest } from "@/lib/v2/errors";
import { route } from "@/lib/v2/http";
import {
  acquireRelayPollSlot, changedHandoffs, deviceWorkspaces, expireMine, waitForRelayWakeup,
} from "@/lib/v2/v3-live-relay";
import { noStore, relayDevice } from "@/lib/v2/v3-live-relay-http";

const MAX_WAIT_S = 25;
const FALLBACK_TICK_MS = 5000;

/**
 * A computer waits here for its requests to change: `cursor` is the last change it has seen, `wait` how many seconds
 * to hold the answer when there is nothing new (at most 25). In-process writes wake the waiter immediately via an
 * event emitter; a coarse fallback timer covers expiry transitions without busy-polling SQLite.
 */
export const GET = route(async (req) => {
  const p = await relayDevice(req);
  const q = new URL(req.url).searchParams;
  const cursor = Number(q.get("cursor") ?? "0"), wait = Number(q.get("wait") ?? "0");
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isFinite(wait) || wait < 0) throw badRequest("Those relay fields are not valid.");
  const releaseSlot = acquireRelayPollSlot(p.deviceId);
  try {
    const until = Date.now() + Math.min(wait, MAX_WAIT_S) * 1000;
    await expireMine(p.user.id);
    for (;;) {
      const changed = changedHandoffs(p, cursor);
      if (changed.requests.length || Date.now() >= until || req.signal.aborted) return noStore(changed);
      const remaining = Math.max(1, until - Date.now());
      const woken = await waitForRelayWakeup(p.user.id, deviceWorkspaces(p), Math.min(FALLBACK_TICK_MS, remaining), req.signal);
      if (req.signal.aborted) return noStore(changed);
      if (!woken) await expireMine(p.user.id);
    }
  } finally {
    releaseSlot();
  }
});
