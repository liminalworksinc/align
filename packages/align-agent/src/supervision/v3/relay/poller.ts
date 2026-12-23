// Relay pause synchronization and long-polling loop.
import { currentEnrollment } from "../rules.ts";
import { relayMeta, setRelayMeta } from "../store.ts";
import { askedLately, claim, cursorKey, cursorOf, endLinks, firstWindow, missingLinks, noteReceived, noteSent, startDrafts, upload } from "./handoffs.ts";
import { settleDenials, settleRules, switchOn } from "./rules.ts";
import {
  IN_SQL, MAX_UPLOAD_ATTEMPTS, allMarked, inRow, isAuthStopped, mark, outRow, setOut,
  type InRow, type PollReport, type Poller, type Relay,
} from "./wire.ts";

const holdKey = (relay: Relay, workspace: string): string => `relay_hold:${relay.options.server}:${workspace}`;

/**
 * Keep the server's pause in step with this computer's. Pausing here holds this person's requests on the server at
 * their original deadlines. Resuming lets new work through. What a pause held stays held until it is released.
 */
export async function syncPause(relay: Relay): Promise<void> {
  const { rt, client } = relay;
  const paused = rt.paused();
  for (const { id } of relay.options.workspaces()) {
    const marked = relayMeta(rt.db, holdKey(relay, id)) !== null;
    if (paused === marked) continue;
    const answer = await client.setAccount(id, { held: paused });
    // A workspace the server refuses for this computer has nothing to hold, so it is not asked about again.
    if (answer.ok || (answer.status >= 400 && answer.status < 500 && !isAuthStopped(answer.code))) {
      setRelayMeta(rt.db, holdKey(relay, id), paused ? "1" : null);
    }
  }
}

/**
 * One pass: ask the server what changed, upload what was accepted, claim what is deliverable, and show the window for
 * a first request from a new person. `waitSeconds` lets the server hold the answer until something changes. With
 * `windows: "background"` the pass does not wait for an approval window to be answered. While Align is paused the
 * pass only keeps the pause in step.
 */
export function pollOnce(relay: Relay, waitSeconds = 0, windows: "wait" | "background" = "wait"): Promise<PollReport> {
  if (relay.live.polling) return relay.live.polling;
  const pass = onePass(relay, waitSeconds, windows === "background").finally(() => { relay.live.polling = null; });
  relay.live.polling = pass;
  return pass;
}

async function onePass(relay: Relay, waitSeconds: number, background: boolean): Promise<PollReport> {
  const { rt, client } = relay;
  const { db } = rt;
  const report = { reachable: true, paused: rt.paused(), changed: 0, uploaded: 0, claimed: 0, asked: 0 };
  if (rt.stopped() === "v3_off") return report;
  await syncPause(relay);
  if (report.paused || !currentEnrollment(db)) return report;
  await switchOn(relay);
  await settleRules(relay);
  await settleDenials(relay);
  startDrafts(relay);

  // Uploads that were accepted earlier and have not gone through. They are made after the server has said what
  // changed, further down: an upload that arrived with its answer lost is known as delivered by then, and is not made
  // a second time.
  const owed = (): { id: string }[] => db.prepare(`SELECT o.id FROM v3_outbox o JOIN v3_relay_out r ON r.id = o.id
    WHERE o.state = 'accepted' AND r.grant_id IS NOT NULL AND r.held = 0 AND r.attempts < ?`).all(MAX_UPLOAD_ATTEMPTS) as { id: string }[];
  // With an upload owed, the first question does not wait for something to change.
  const hold = owed().length === 0 ? waitSeconds : 0;
  const tried = new Set<string>();
  // Deliveries that were seen earlier and not taken, for example because Align was paused.
  const ready = db.prepare(`${IN_SQL} WHERE i.state = 'ready' AND r.held = 0`).all() as unknown as InRow[];
  for (const row of ready) if (await claim(relay, row)) report.claimed++;
  const missing = await missingLinks(relay);

  for (let batch = 0; batch < 20; batch++) {
    const answer = await client.poll(cursorOf(relay), batch === 0 ? hold : 0);
    if (!answer.ok) {
      if (answer.code === "paused") return { ...report, paused: true };
      return { ...report, reachable: answer.status !== 0 && answer.status < 500, code: answer.code };
    }
    for (const item of answer.value.requests) {
      report.changed++;
      if (rt.stopped()) return { ...report, paused: rt.paused() };
      if (item.role === "sender") {
        const row = noteSent(relay, item);
        if (row && row.state === "accepted" && row.grant_id && !row.held) {
          tried.add(row.id);
          if (await upload(relay, row.id) === "sent") report.uploaded++;
        }
      } else {
        const did = await noteReceived(relay, item, { ask: true, background });
        if (did.claimed) report.claimed++;
        if (did.asked) report.asked++;
      }
    }
    setRelayMeta(db, cursorKey(relay), String(answer.value.cursor));
    if (answer.value.requests.length < 50) {
      // Up to date with the server. One try a pass for each upload still owed.
      for (const { id } of owed()) if (!tried.has(id) && await upload(relay, id) === "sent") report.uploaded++;
      await withdrawLost(relay);
      endLinks(relay, missing);
      report.asked += await askOwed(relay, background);
      break;
    }
  }
  return report;
}

/** Withdraw each proposal whose answers were lost and that reached the server after all: the person was told it was not sent. */
async function withdrawLost(relay: Relay): Promise<void> {
  for (const { id, value: workspace } of allMarked(relay, "propose")) {
    const row = outRow(relay, id);
    if (!row || row.state !== "failed" || row.expires_at <= relay.rt.cfg.now()) { mark(relay, "propose", id, null); continue; }
    // Not seen on the server yet. If it is there, the server lists it with this computer's id for it.
    if (!row.remote_id) continue;
    const answer = await relay.client.decide(workspace, row.remote_id, "withdraw");
    if (answer.ok && answer.value.state === "withdrawn") {
      mark(relay, "propose", id, null);
      setOut(relay, id, "failed", { note: "It reached the Align server after all and was withdrawn there, so it was not delivered." });
    } else if (answer.ok || answer.code === "relay_conflict") {
      // It had already moved on, perhaps delivered by the other process on this computer. The server's next answer
      // about it says where it stands, and noteSent records that once it is no longer marked.
      mark(relay, "propose", id, null);
    }
  }
}

/** Show the first window for each request that was owed one when the server could not be read. Returns how many. */
async function askOwed(relay: Relay, background: boolean): Promise<number> {
  let asked = 0;
  for (const { id } of allMarked(relay, "ask")) {
    const row = inRow(relay, id);
    if (!row || row.state !== "waiting" || row.asked_at !== null) { mark(relay, "ask", id, null); continue; }
    if (row.held || askedLately(relay, row) || relay.rt.stopped()) continue;
    // Cleared first, so a pass that starts while this window is still being prepared does not ask a second time. A
    // try that fails again marks it again.
    mark(relay, "ask", id, null);
    const done = { asked: false };
    await firstWindow(relay, row, done, background);
    if (done.asked) asked++;
  }
  return asked;
}

/**
 * Keep polling until stopped. Each pass holds a long poll, so a request is taken within a second or two of becoming
 * deliverable. An unreachable server is retried with a growing wait, up to a minute. `stop` takes effect when the
 * pass in flight returns: `done` resolves then.
 */
export function startPoller(relay: Relay, options: { waitSeconds?: number; idleMs?: number } = {}): Poller {
  let stopped = false;
  let wake: (() => void) | null = null;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    timer.unref?.();
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });
  const done = (async () => {
    let backoff = 1_000;
    while (!stopped) {
      const started = Date.now();
      let report: PollReport;
      try { report = await pollOnce(relay, options.waitSeconds ?? 25, "background"); } catch { report = { reachable: false, paused: false, changed: 0, uploaded: 0, claimed: 0, asked: 0 }; }
      if (stopped) break;
      if (!report.reachable || report.code) {
        // Off on this server, or not there yet: look again in a while. Unreachable: sooner, then less often.
        await sleep(report.code === "not_found" || report.code === "relay_schema_unavailable" ? 5 * 60_000 : backoff);
        backoff = Math.min(backoff * 2, 60_000);
        continue;
      }
      backoff = 1_000;
      if (report.paused) await sleep(2_000);
      else if (report.changed === 0 && Date.now() - started < 500) await sleep(options.idleMs ?? 1_000);
    }
  })();
  return { stop: () => { stopped = true; wake?.(); }, done };
}
