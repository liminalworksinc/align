import { setTimeout as sleep } from "node:timers/promises";
import { badRequest } from "@/lib/v2/errors";
import { route } from "@/lib/v2/http";
import { changedHandoffs, expireMine } from "@/lib/v2/v3-live-relay";
import { noStore, relayDevice } from "@/lib/v2/v3-live-relay-http";

const MAX_WAIT_S = 25;
const TICK_MS = 200;

/**
 * A computer waits here for its requests to change: `cursor` is the last change it has seen, `wait` how many seconds
 * to hold the answer when there is nothing new (at most 25). The answer comes as soon as something changes, so a
 * request is claimed within a second of becoming deliverable.
 */
export const GET = route(async (req) => {
  const p = relayDevice(req);
  const q = new URL(req.url).searchParams;
  const cursor = Number(q.get("cursor") ?? "0"), wait = Number(q.get("wait") ?? "0");
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isFinite(wait) || wait < 0) throw badRequest("Those relay fields are not valid.");
  const until = Date.now() + Math.min(wait, MAX_WAIT_S) * 1000;
  await expireMine(p.user.id);
  for (;;) {
    const changed = changedHandoffs(p, cursor);
    if (changed.requests.length || Date.now() >= until || req.signal.aborted) return noStore(changed);
    try {
      await sleep(Math.min(TICK_MS, Math.max(1, until - Date.now())), undefined, { signal: req.signal });
    } catch {
      return noStore(changed);
    }
  }
});
