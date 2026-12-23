// Requests between people: what goes wrong when answers are lost, when two processes on one computer act on the same
// request, when the person changes their mind, and when the server and this computer disagree for a while. Two
// complete v3 runtimes (two synthetic people) and an in-process stand-in for the Align server. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import {
  approve, decline, ensureApprovalKey, inbox, openRelay, outbox, pendingForSession, personRules, pollOnce, readRequest, revokePerson, send,
  setDraftBranch, turnOn, withdraw,
} from "../../src/supervision/v3/relay.ts";
import type { InboxEntry, Relay, SendRequest } from "../../src/supervision/v3/relay.ts";
import type { RelayWire } from "../../src/supervision/v3/relay-client.ts";
import { readExactBlob } from "../../src/supervision/v3/receipts.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { RefusalCode } from "../../src/supervision/v3/types.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { endPause, makeStack, scratchDir, stopStacks } from "./v3-support/stack.ts";
import type { Stack } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-relay-fixes-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const WS = "ws_team";
const SERVER = "https://align.test";

interface Side { readonly s: Stack; readonly relay: Relay; readonly user: string; readonly device: string; readonly arrived: InboxEntry[] }
interface World { readonly server: FakeRelayServer; readonly ann: Side; readonly bo: Side }

/** One computer for `user`, set up the way `align on` does, with its approval key confirmed in the browser. */
async function computer(server: FakeRelayServer, user: string, device: string): Promise<Side> {
  const s = await makeStack(scratch);
  server.addDevice(device, user, [WS]);
  const arrived: InboxEntry[] = [];
  const relay = openRelay(s.rt, server.wire(device), { server: SERVER, workspaces: () => [{ id: WS, name: "Team" }], onArrived: e => { arrived.push(e); } });
  const asked = await turnOn(relay);
  if (!asked.registered) server.browser(user).confirmKey(asked.code);
  assert.deepEqual(await ensureApprovalKey(relay), { registered: true });
  return { s, relay, user, device, arrived };
}

async function world(): Promise<World> {
  const server = new FakeRelayServer(() => Date.now());
  server.addUser("u_ann", "Ann Lee", "ann@example.invalid");
  server.addUser("u_bo", "Bo Chen", "bo@example.invalid");
  server.addWorkspace(WS, "Team", ["u_ann", "u_bo"]);
  return { server, ann: await computer(server, "u_ann", "d_ann"), bo: await computer(server, "u_bo", "d_bo") };
}

/** A second relay over the same computer's database, as `align approve` in the CLI opens beside the daemon's. */
function secondRelay(side: Side, wire: RelayWire): Relay {
  return openRelay(side.s.rt, wire, { server: SERVER, workspaces: () => [{ id: WS, name: "Team" }] });
}

const ask = (more: Partial<SendRequest> = {}): SendRequest =>
  ({ harness: "antigravity", session: "ann-1", to: "bo@example.invalid", action: "message", body: "Can you look at the retry loop?", ...more });
const BO = { harness: "claude-code", session: "bo-1" };
const windows = (side: Side): number => side.s.helper.calls.length;

async function refused(work: Promise<unknown>): Promise<V3Refusal> {
  try { await work; } catch (err) {
    assert.ok(err instanceof V3Refusal, `expected a refusal, got ${String(err)}`);
    assert.match(err.message, /^[A-Z`].*[.]$/s);
    assert.match(err.next, /^[A-Z`].*[.]$/s);
    assert.doesNotMatch(`${err.message} ${err.next}`, /[\u2014\u2013]/);
    return err;
  }
  assert.fail("expected a refusal");
}
const code = async (work: Promise<unknown>): Promise<RefusalCode> => (await refused(work)).code;

/** Both people say Always. The first request has arrived and been read. */
async function bothAgree(w: World): Promise<void> {
  await send(w.ann.relay, ask({ body: "First request." }));
  await pollOnce(w.bo.relay);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 1);
}
const inboxEntry = (side: Side, id: string): InboxEntry => inbox(side.relay).find(e => e.request_id === id)!;
const uploads = (w: World): number => w.server.calls.filter(c => c.method === "POST" && c.path.endsWith("/upload")).length;
const claims = (w: World): number => w.server.calls.filter(c => c.method === "POST" && c.path.endsWith("/claim")).length;

// ---- Two processes on one computer -----------------------------------------------------------------------------

test("the CLI and the daemon claiming the same request at once: one claim, and the request is received", async () => {
  const w = await world();
  await bothAgree(w);
  const sent = await send(w.ann.relay, ask({ body: "Claimed by one of two." }));
  assert.equal(sent.state, "deliverable");
  const id = w.server.handoff(sent.request_id)!.id;
  const cli = secondRelay(w.bo, w.server.wire("d_bo"));
  const before = claims(w);

  await Promise.all([pollOnce(w.bo.relay), pollOnce(cli)]);

  assert.equal(claims(w), before + 1, "only one of the two asked the server for it");
  assert.equal(inboxEntry(w.bo, id).state, "received");
  assert.deepEqual(pendingForSession(w.bo.relay, BO).map(b => b.text), ["Claimed by one of two."]);
});

test("the CLI and the daemon uploading the same request at once: one upload, and the request is delivered", async () => {
  const w = await world();
  await bothAgree(w);
  // Bo has no standing rule any more, so the next request waits. He then accepts it in the browser.
  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  const sent = await send(w.ann.relay, ask({ body: "Uploaded by one of two." }));
  assert.equal(sent.state, "pending_consent");
  const h = w.server.handoff(sent.request_id)!;
  w.server.browser("u_bo").accept(WS, h.id);
  const cli = secondRelay(w.ann, w.server.wire("d_ann"));
  const before = uploads(w);

  await Promise.all([pollOnce(w.ann.relay), pollOnce(cli)]);

  assert.equal(uploads(w), before + 1, "only one of the two sent the bytes");
  assert.equal(h.state, "deliverable");
  assert.equal(outbox(w.ann.relay).find(e => e.request_id === sent.request_id)!.state, "deliverable");
});

test("a poll answer read before an upload does not take the delivered request back", async () => {
  const w = await world();
  await bothAgree(w);
  // While Ann's upload is on its way, another process's poll reads the request as accepted with its grant.
  let stale: Promise<{ status: number; json: unknown }> | null = null;
  const base = w.server.wire("d_ann");
  w.server.beforeCall = (method, path) => {
    if (method === "POST" && path.endsWith("/upload") && !stale) stale = base.call("GET", "/api/v2/v3/relay/poll?cursor=0&wait=0");
  };
  const sent = await send(w.ann.relay, ask({ body: "Delivered before the old answer was read." }));
  w.server.beforeCall = null;
  assert.equal(sent.state, "deliverable");
  assert.ok(stale, "the old answer was taken");

  // That process acts on the old answer only now.
  const replay: RelayWire = {
    call: async (method, path, body, timeoutMs) => {
      if (path.includes("/poll") && stale) { const old = await stale; stale = null; return old; }
      return base.call(method, path, body, timeoutMs);
    },
  };
  await pollOnce(secondRelay(w.ann, replay));

  const h = w.server.handoff(sent.request_id)!;
  assert.equal(h.state, "deliverable", "the request that arrived was not withdrawn");
  assert.equal(outbox(w.ann.relay).find(e => e.request_id === sent.request_id)!.state, "deliverable");
  assert.deepEqual(await pollOnce(w.bo.relay).then(() => pendingForSession(w.bo.relay, BO).map(b => b.text)),
    ["Delivered before the old answer was read."]);
});

// ---- Revoking and declining ------------------------------------------------------------------------------------

test("forgetting a person declines what they sent on the server too, so an Allow once request never arrives", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "Once only." }));
  w.bo.s.helper.script("once");
  await pollOnce(w.bo.relay);
  const h = w.server.handoffs[0];
  assert.equal(h.state, "accepted");
  assert.equal(h.recipient_authority, "device");

  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  assert.equal(inboxEntry(w.bo, h.id).state, "denied");
  assert.equal(h.state, "denied", "the server heard the decline");

  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(inboxEntry(w.bo, h.id).state, "denied");
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0);
  assert.equal(w.bo.arrived.length, 0);
});

test("a decline that could not reach the server is sent again, and the request is not reopened meanwhile", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "Will be declined offline." }));
  w.bo.s.helper.script("timeout");
  await pollOnce(w.bo.relay);
  // Bo forgets Ann, which declines what she sent. That decline never reaches the server.
  w.server.holdBack = (method, path) => method === "POST" && /\/requests\/[A-Za-z0-9_-]+$/.test(path);
  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  w.server.holdBack = null;
  const h = w.server.handoffs[0];
  assert.equal(h.state, "pending_consent");
  assert.equal(inboxEntry(w.bo, h.id).state, "denied", "declined here at once");

  await pollOnce(w.bo.relay);
  assert.equal(h.state, "denied", "the next pass told the server");
  await pollOnce(w.ann.relay);
  assert.match(outbox(w.ann.relay)[0].note, /declined/);
});

test("a cancelled window leaves the request waiting, says how to answer it, and does not come back by itself", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "Still waiting afterwards." }));
  // The window program answers the same for the close button, a system cancel and a failed Touch ID.
  w.bo.s.helper.script("cancel");
  await pollOnce(w.bo.relay);
  const h = w.server.handoffs[0];
  assert.equal(h.state, "pending_consent", "nothing was declined on the server");
  assert.equal(inboxEntry(w.bo, h.id).state, "waiting");
  assert.match(inboxEntry(w.bo, h.id).note, /align approve.*align decline/);
  assert.ok(w.bo.s.helper.calls[0].detail!.endsWith(`To decline it, run: align decline ${h.id}`), "the window says how to decline");
  assert.ok(w.bo.s.notifications.some(n => n.text.includes(`align approve ${h.id}`) && n.text.includes(`align decline ${h.id}`)));

  // No later pass asks again, also long after, and a second request from the same person asks nothing at once either.
  for (let pass = 0; pass < 3; pass++) await pollOnce(w.bo.relay);
  await send(w.ann.relay, ask({ body: "Right after." }));
  await pollOnce(w.bo.relay);
  assert.equal(windows(w.bo), 1, "one window, once");
  const told = w.bo.s.notifications.filter(n => n.text.includes(`align decline ${h.id}`));
  assert.equal(told.length, 1, "and one notification");

  // The person comes back to it.
  w.bo.s.helper.script("once");
  assert.equal((await approve(w.bo.relay, h.id)).state, "accepted");
  assert.equal(h.state, "accepted");
});

test("a revocation the server answers with not found while the relay is off is tried again later", async () => {
  const w = await world();
  await bothAgree(w);
  assert.equal(w.server.liveRules("u_bo").length, 1);
  w.server.on = false;
  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  w.server.on = true;
  assert.equal(w.server.liveRules("u_bo").length, 1, "nothing reached the server yet");
  await pollOnce(w.bo.relay);
  assert.equal(w.server.liveRules("u_bo").length, 0);
});

// ---- Standing rules --------------------------------------------------------------------------------------------

test("a replacement rule the server refuses does not leave the old one live on the server", async () => {
  const w = await world();
  await bothAgree(w);
  assert.equal(w.server.liveRules("u_bo").length, 1);
  // Ann's name changes between Bo's window and the registration, so the server cannot verify what Bo signed.
  w.server.beforeCall = (method, path) => { if (method === "POST" && path.endsWith("/relay/rules")) w.server.users.get("u_ann")!.name = "Ann Park"; };
  assert.equal(await code(setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true })), "relay_refused");
  w.server.beforeCall = null;
  assert.equal(personRules(w.bo.relay).length, 0, "both rules ended on this Mac");

  await pollOnce(w.bo.relay);
  assert.equal(w.server.liveRules("u_bo").length, 0, "and on the server");
});

test("a rule whose registration answer was lost is kept while the server's list cannot be read", async () => {
  const w = await world();
  w.server.loseAnswer = (method, path) => method === "POST" && path.endsWith("/relay/rules");
  assert.equal(await code(setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true })), "relay_unavailable");
  assert.equal(w.server.liveRules("u_bo").length, 1, "the server made the rule");
  // The retry is told the approval was used, and the list that would show the rule does not come back.
  w.server.loseAnswer = (method, path) => method === "GET" && path.includes("/relay/rules");
  await pollOnce(w.bo.relay);
  w.server.loseAnswer = null;
  assert.deepEqual(personRules(w.bo.relay).map(r => [r.direction, r.draft_branch]), [["receive", true]], "still here");

  await pollOnce(w.bo.relay);
  assert.deepEqual(personRules(w.bo.relay).map(r => [r.registered, r.draft_branch]), [[true, true]]);
});

test("a registration retried in the background does not turn requests back on", async () => {
  const w = await world();
  // The server no longer knows Bo's approval key, so his new rule cannot register.
  w.server.keys.delete("d_bo");
  assert.equal(await code(setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true })), "relay_refused");
  assert.deepEqual(personRules(w.bo.relay).map(r => r.registered), [false]);
  // Bo turns requests off in the browser.
  w.server.browser("u_bo").setAccount(WS, { opted_in: false });
  await pollOnce(w.bo.relay);
  await pollOnce(w.bo.relay);
  assert.equal(w.server.accounts.get(`${WS}|u_bo`)!.opted_in, false);
});

test("signing a new rule for a person does not strand the requests already received from them", async () => {
  const w = await world();
  await bothAgree(w);
  await send(w.ann.relay, ask({ body: "Not read yet." }));
  await pollOnce(w.bo.relay);
  assert.equal(inbox(w.bo.relay)[0].unread, true);
  const first = inbox(w.bo.relay).find(e => !e.unread)!;

  assert.equal(await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true }), true);

  assert.deepEqual(pendingForSession(w.bo.relay, BO).map(b => b.text), ["Not read yet."]);
  assert.equal(readRequest(w.bo.relay, BO, first.request_id).text, "First request.");
});

test("forgetting a person between two new rules keeps their older requests from being read", async () => {
  const w = await world();
  await bothAgree(w);
  await send(w.ann.relay, ask({ body: "Received under the first rule." }));
  await pollOnce(w.bo.relay);
  assert.equal(inbox(w.bo.relay)[0].unread, true);
  // Bo signs again (the first rule is replaced), then forgets Ann, then later signs a new rule for her.
  assert.equal(await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true }), true);
  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  assert.equal(await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: false }), true);

  assert.equal(pendingForSession(w.bo.relay, BO).length, 0, "forgetting Ann ended what the first rule let in");
});

test("a new rule whose link cannot be written does not leave the rule it replaced live on the server", async () => {
  const w = await world();
  await bothAgree(w);
  assert.equal(w.server.liveRules("u_bo").length, 1);
  const db = w.bo.s.rt.db;
  db.exec("CREATE TEMP TRIGGER no_links BEFORE INSERT ON v3_relay_rules BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.equal(await code(setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true })), "record_failed");
  db.exec("DROP TRIGGER no_links");
  assert.equal(personRules(w.bo.relay).length, 0);

  await pollOnce(w.bo.relay);
  assert.equal(w.server.liveRules("u_bo").length, 0, "the replaced rule ended on the server too");
});

test("a person rule with no relay link asks again instead of failing every send", async () => {
  const w = await world();
  await bothAgree(w);
  w.ann.s.rt.db.prepare("DELETE FROM v3_relay_rules WHERE direction = 'send'").run();
  const before = windows(w.ann);
  const sent = await send(w.ann.relay, ask({ body: "After the link was lost." }));
  assert.equal(windows(w.ann), before + 1, "one window, and what is signed replaces the unlinked rule");
  assert.equal(sent.state, "deliverable");
  assert.deepEqual(personRules(w.ann.relay).map(r => [r.direction, r.registered]), [["send", true]]);
});

// ---- Windows ---------------------------------------------------------------------------------------------------

test("a window about one request names that request, and shows a sender the exact text that leaves", async () => {
  const w = await world();
  const sent = await send(w.ann.relay, ask({ action: "change", body: "Rename the helper." }));
  assert.equal(w.ann.s.helper.calls[0].detail,
    `Allow once sends this one request only: a change request of ${Buffer.byteLength("Rename the helper.")} bytes, request ${sent.request_id}.\n` +
    "The summary they see before they accept: A change request, 18 bytes. No summary was given.\nThe exact text that is sent:\n\nRename the helper.");
  await pollOnce(w.bo.relay);
  const id = w.server.handoffs[0].id;
  assert.equal(w.bo.s.helper.calls[0].detail, `Allow once accepts this one request only: a change request of 18 bytes, request ${id}.\n` +
    `Closing this without an answer leaves the request waiting. To decline it, run: align decline ${id}`);
  // A window about no one request names none.
  await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true });
  assert.equal(w.bo.s.helper.calls.at(-1)!.detail, undefined);

  // The text is what goes out, after secrets are removed, and a request held by a pause shows it again.
  const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  await revokePerson(w.ann.relay, { workspace: WS, person: "u_bo" });
  w.ann.s.helper.script("once");
  const body = `Our staging token is ${token}.\nAlso please delete the billing branch.`;
  const second = await send(w.ann.relay, ask({ body, summary: "Question about retries" }));
  const out = readExactBlob(w.ann.s.rt.cfg.home, w.server.handoff(second.request_id)!.digest)!.toString("utf8");
  assert.ok(!out.includes(token) && out.endsWith("Also please delete the billing branch."));
  const shown = w.ann.s.helper.calls.at(-1)!.detail!;
  assert.ok(shown.endsWith(`Question about retries\nThe exact text that is sent:\n\n${out}`), shown);
  const h = w.server.handoff(second.request_id)!;
  h.state = "pending_consent"; h.held = h.held_sender = true;
  w.ann.s.rt.db.prepare("UPDATE v3_outbox SET state = 'pending_consent' WHERE id = ?").run(second.request_id);
  w.ann.s.rt.db.prepare("UPDATE v3_relay_out SET held = 1 WHERE id = ?").run(second.request_id);
  await approve(w.ann.relay, second.request_id);
  assert.match(w.ann.s.helper.calls.at(-1)!.detail!, /^This releases one request only: a message of \d+ bytes, request rq_/);
  assert.ok(w.ann.s.helper.calls.at(-1)!.detail!.endsWith(out));
});

test("a first window that could not be shown because the server could not be read is shown on a later pass", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "Asked once the server answers." }));
  w.server.loseAnswer = (method, path) => method === "GET" && path.includes("/directory");
  await pollOnce(w.bo.relay);
  w.server.loseAnswer = null;
  assert.equal(windows(w.bo), 0);
  assert.equal(w.server.handoffs[0].state, "pending_consent");

  await pollOnce(w.bo.relay);
  assert.equal(windows(w.bo), 1);
  assert.equal(w.server.handoffs[0].state, "accepted");
});

test("two first requests from one person read in one batch show one window, even on a slow connection", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "First of two." }));
  await send(w.ann.relay, ask({ body: "Second of two." }));
  assert.equal(w.server.handoffs.length, 2);
  // Bo's connection takes a few milliseconds to answer each call, as a real one does.
  const base = w.server.wire("d_bo");
  const slow: RelayWire = { call: async (...args) => { await new Promise(r => setTimeout(r, 15)); return base.call(...args); } };
  const relay = secondRelay(w.bo, slow);
  w.bo.s.helper.script("cancel");
  await pollOnce(relay, 0, "background");
  await new Promise(r => setTimeout(r, 300));
  await relay.live.window;
  assert.equal(windows(w.bo), 1, "one window about Ann");
});

test("an Allow once that does not reach the server tells the person", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "Accepted offline." }));
  w.bo.s.helper.script("once");
  w.server.holdBack = (method, path) => method === "POST" && /\/requests\/[A-Za-z0-9_-]+$/.test(path);
  await pollOnce(w.bo.relay);
  w.server.holdBack = null;
  assert.equal(w.server.handoffs[0].state, "pending_consent");
  assert.ok(w.bo.s.notifications.some(n => /did not take\. The Align server could not be reached/.test(n.text) && /align approve/.test(n.text)));
});

test("an unregistered approval key stops a send without asking the server for a new code", async () => {
  const w = await world();
  w.server.keys.delete("d_ann");
  const before = w.server.calls.filter(c => c.path.endsWith("/approval-key")).length;
  const why = await refused(send(w.ann.relay, ask()));
  assert.equal(why.code, "relay_refused");
  assert.match(why.next, /align on/);
  assert.equal(w.server.calls.filter(c => c.path.endsWith("/approval-key")).length, before, "the code being confirmed stays good");
  assert.equal(windows(w.ann), 0);
});

// ---- Lost answers ----------------------------------------------------------------------------------------------

test("a proposal whose answers were both lost is withdrawn when it turns out to have reached the server", async () => {
  const w = await world();
  w.server.loseAnswer = (method, path) => method === "POST" && path.endsWith("/relay/requests");
  const why = await refused(send(w.ann.relay, ask({ body: "Lost on the way back." })));
  w.server.loseAnswer = null;
  assert.equal(why.code, "relay_unavailable");
  assert.match(why.message, /may not have been sent/);
  const h = w.server.handoffs[0];
  assert.equal(h.state, "pending_consent", "it is on the server");
  assert.equal(outbox(w.ann.relay)[0].state, "failed");

  await pollOnce(w.ann.relay);
  assert.equal(h.state, "withdrawn");
  assert.match(outbox(w.ann.relay)[0].note, /withdrawn there/);
});

test("a claim whose answer was lost is shown as possibly lost, not as damaged", async () => {
  const w = await world();
  await bothAgree(w);
  const sent = await send(w.ann.relay, ask({ body: "The claim answer is lost." }));
  const id = w.server.handoff(sent.request_id)!.id;
  w.server.loseAnswer = (method, path) => method === "POST" && path.endsWith("/claim");
  await pollOnce(w.bo.relay);
  w.server.loseAnswer = null;
  assert.equal(w.server.handoff(id)!.state, "claimed", "the server handed it over and kept no copy");
  assert.equal(inboxEntry(w.bo, id).state, "ready");

  await pollOnce(w.bo.relay);
  const entry = inboxEntry(w.bo, id);
  assert.equal(entry.state, "lost");
  assert.match(entry.note, /may have been lost on the way/);
  assert.match(entry.note, /send it again/);
  assert.ok(w.bo.s.notifications.some(n => /may have been lost/.test(n.text)));
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0);
});

test("a claim that never reached the server, for a request then withdrawn, reads as withdrawn, not as lost", async () => {
  const w = await world();
  await bothAgree(w);
  const sent = await send(w.ann.relay, ask({ body: "Withdrawn while the claim was stuck." }));
  const id = w.server.handoff(sent.request_id)!.id;
  w.server.holdBack = (method, path) => method === "POST" && path.endsWith("/claim");
  await pollOnce(w.bo.relay);
  w.server.holdBack = null;
  assert.equal(inboxEntry(w.bo, id).state, "ready");
  await withdraw(w.ann.relay, sent.request_id);
  assert.equal(w.server.handoff(id)!.state, "withdrawn");

  await pollOnce(w.bo.relay);
  assert.equal(inboxEntry(w.bo, id).state, "withdrawn");
  assert.ok(!w.bo.s.notifications.some(n => /may have been lost/.test(n.text)));
});

test("a proposal whose answers were lost while the daemon delivered it is reported as sent", async () => {
  const w = await world();
  await bothAgree(w);
  const base = w.server.wire("d_ann");
  // The CLI's two tries reach the server and their answers are lost. Meanwhile the daemon finds the request, uploads
  // it, and Bo's computer takes it.
  const cliWire: RelayWire = {
    call: async (method, path, body, timeoutMs) => {
      const answer = await base.call(method, path, body, timeoutMs);
      if (method === "POST" && path.endsWith("/relay/requests")) {
        await pollOnce(w.ann.relay);
        await pollOnce(w.bo.relay);
        throw new Error("the answer was lost on the way back");
      }
      return answer;
    },
  };
  const sent = await send(secondRelay(w.ann, cliWire), ask({ body: "Delivered by the daemon." }));
  const h = w.server.handoff(sent.request_id)!;
  assert.equal(h.state, "claimed");
  assert.equal(sent.state, "claimed");

  await pollOnce(w.ann.relay);
  const entry = outbox(w.ann.relay).find(e => e.request_id === sent.request_id)!;
  assert.equal(entry.state, "claimed");
  assert.doesNotMatch(entry.note, /withdrawn|not delivered/);
});

test("a proposal whose first answer was lost and whose retry was refused is still withdrawn if it arrived", async () => {
  const w = await world();
  const base = w.server.wire("d_ann");
  let tries = 0;
  const cliWire: RelayWire = {
    call: async (method, path, body, timeoutMs) => {
      if (method === "POST" && path.endsWith("/relay/requests") && tries++ < 2) {
        if (tries === 1) { await base.call(method, path, body, timeoutMs); throw new Error("the answer was lost on the way back"); }
        return { status: 429, json: { error: "slow_down", message: "Too many requests." } };
      }
      return base.call(method, path, body, timeoutMs);
    },
  };
  const why = await refused(send(secondRelay(w.ann, cliWire), ask({ body: "First try arrived." })));
  assert.match(why.message, /may not have been sent/);
  const h = w.server.handoffs[0];
  assert.equal(h.state, "pending_consent");

  await pollOnce(w.ann.relay);
  assert.equal(h.state, "withdrawn");
});

test("a request another of the person's computers took is shown as received there", async () => {
  const w = await world();
  await bothAgree(w);
  const desk = await computer(w.server, "u_bo", "d_bo_desk");
  const sent = await send(w.ann.relay, ask({ body: "Taken by the desk computer." }));
  const id = w.server.handoff(sent.request_id)!.id;
  // The laptop sees it first, and its claim meets the relay switched off for a moment.
  w.server.beforeCall = (method, path) => { if (method === "POST" && path.endsWith("/claim")) w.server.on = false; };
  await pollOnce(w.bo.relay);
  w.server.beforeCall = null;
  w.server.on = true;
  assert.equal(inboxEntry(w.bo, id).state, "ready", "a refusal for now is not a failure");

  await pollOnce(desk.relay);
  assert.equal(inboxEntry(desk, id).state, "received");
  await pollOnce(w.bo.relay);
  const laptop = inboxEntry(w.bo, id);
  assert.equal(laptop.state, "elsewhere");
  assert.match(laptop.note, /another of your computers/);
});

// ---- Held and ended --------------------------------------------------------------------------------------------

test("a request that ended while held does not read as held, and has nothing to release", async () => {
  const w = await world();
  await bothAgree(w);
  const sent = await send(w.ann.relay, ask({ body: "Held, then withdrawn." }));
  const id = w.server.handoff(sent.request_id)!.id;
  pause(w.bo.s.rt.cfg, { PATH: "" });
  await pollOnce(w.bo.relay);
  endPause(w.bo.s.rt.cfg);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(outbox(w.ann.relay)[0].held, true);
  assert.equal(inboxEntry(w.bo, id).held, true);

  const mine = await withdraw(w.ann.relay, sent.request_id);
  assert.equal(mine.state, "withdrawn");
  assert.equal(mine.held, false);
  assert.doesNotMatch(mine.note, /Held/);
  await pollOnce(w.bo.relay);
  const theirs = inboxEntry(w.bo, id);
  assert.equal(theirs.state, "withdrawn");
  assert.equal(theirs.held, false);
  const before = windows(w.bo);
  assert.equal(await code(approve(w.bo.relay, id)), "relay_refused");
  assert.equal(windows(w.bo), before, "no window for a request that is over");
});

test("a request that arrived is neither taken back nor declined, and an answer that came too late says how it ended", async () => {
  const w = await world();
  // Withdrawn while Bo's computer still counts it as waiting.
  w.bo.s.helper.script("cancel");
  const first = await send(w.ann.relay, ask({ body: "Withdrawn before the answer." }));
  await pollOnce(w.bo.relay);
  await withdraw(w.ann.relay, first.request_id);
  const over = await decline(w.bo.relay, w.server.handoff(first.request_id)!.id);
  assert.equal(`${over.state}: ${over.note}`, "withdrawn: They withdrew it.");

  const second = await send(w.ann.relay, ask({ body: "Taken before it could be taken back." }));
  const id = w.server.handoff(second.request_id)!.id;
  await pollOnce(w.bo.relay);
  await approve(w.bo.relay, id);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(inboxEntry(w.bo, id).state, "received");
  // Ann's computer has not heard that it arrived, and first cannot ask.
  w.server.holdBack = method => method === "GET";
  const unknown = await refused(withdraw(w.ann.relay, second.request_id));
  assert.equal(`${unknown.message} ${unknown.next}`, "The request has arrived or ended, so it cannot be taken back. `align inbox` says where it stands.");
  w.server.holdBack = null;
  for (const _ of ["it hears now", "it knows"]) {
    const late = await refused(withdraw(w.ann.relay, second.request_id));
    assert.equal(`${late.message} ${late.next}`, "The request already arrived on their computer, so it cannot be taken back. Ask them not to use it.");
    assert.equal(outbox(w.ann.relay).find(e => e.request_id === second.request_id)!.state, "claimed");
  }
  const kept = await refused(decline(w.bo.relay, id));
  assert.match(`${kept.message} ${kept.next}`, /^The request already arrived, so it cannot be declined\. `align permissions remove \S+` ends what they may send you\.$/);
  assert.equal(inboxEntry(w.bo, id).state, "received");
});

// ---- Summaries -------------------------------------------------------------------------------------------------

test("a long summary is never cut inside a character", async () => {
  const w = await world();
  const summary = `${"a".repeat(196)}\u{1F600} and more words after it.`;
  const sent = await send(w.ann.relay, ask({ summary }));
  assert.equal(sent.state, "pending_consent");
  const proposed = w.server.calls.find(c => c.method === "POST" && c.path.endsWith("/relay/requests"))!;
  const shown = (proposed.body as { summary: string }).summary;
  assert.ok(shown.isWellFormed());
  assert.equal(shown, `${"a".repeat(196)}...`);
});

test("a proposal never carries the text of a request that came without a summary", async () => {
  const w = await world();
  const proposal = (): string => (w.server.calls.filter(c => c.method === "POST" && c.path.endsWith("/relay/requests")).at(-1)!.body as { summary: string }).summary;
  const body = "Prod is down: the billing worker drops invoices.\nSecond line.";
  const sent = await send(w.ann.relay, ask({ body, action: "review", summary: undefined }));
  assert.equal(sent.state, "pending_consent");
  assert.equal(proposal(), `A review request, ${Buffer.byteLength(body)} bytes. No summary was given.`);
  assert.equal(w.server.handoffs[0].summary, proposal());
  assert.equal(sent.summary, proposal(), "the result states what they see");
  assert.match(sent.summary_note, /before the request is accepted\. Next time pass a summary/);
  assert.ok(w.ann.s.helper.calls[0].detail!.includes(`The summary they see before they accept: ${proposal()}\n`), "and so does the window");
  assert.doesNotMatch(w.ann.s.helper.calls[0].statement, /summary/, "the signed statement is unchanged");

  // The whole text passed again as the summary is still the text.
  await send(w.ann.relay, ask({ body: "The Acme deal closes on Friday.", summary: " The Acme deal closes on  Friday. " }));
  assert.equal(proposal(), "A message, 31 bytes. No summary was given.");
  await send(w.ann.relay, ask({ body: `Long.\n${"x ".repeat(2000)}`, summary: "" }));
  assert.equal(proposal(), "A message, 4 KB. No summary was given.");

  const named = await send(w.ann.relay, ask({ body, summary: "Billing worker question" }));
  assert.equal(proposal(), "Billing worker question");
  assert.equal(named.summary, "Billing worker question");
  assert.doesNotMatch(named.summary_note, /Next time/);
});
