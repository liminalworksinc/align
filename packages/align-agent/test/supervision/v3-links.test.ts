// Links made with `align ask`: the person who made one can take it back, and learns how it ended. Two synthetic
// people, the real local store, and an in-process stand-in for the Align server. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { cmdAsk } from "../../src/commands/ask.ts";
import type { Ctx } from "../../src/context.ts";
import { ensureApprovalKey, inbox, openRelay, outbox, pollOnce, turnOn, withdraw } from "../../src/supervision/v3/relay.ts";
import type { OutboxEntry, Relay } from "../../src/supervision/v3/relay.ts";
import { readExactBlob } from "../../src/supervision/v3/receipts.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { makeStack, scratchDir, stopStacks } from "./v3-support/stack.ts";
import type { Stack } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-links-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const WS = "ws_team";
const HOUR = 3_600_000;

interface Side { readonly s: Stack; readonly relay: Relay; readonly device: string }
interface World { readonly server: FakeRelayServer; readonly ann: Side; readonly clock: { skewMs: number } }

async function computer(server: FakeRelayServer, user: string, device: string): Promise<Side> {
  const s = await makeStack(scratch);
  server.addDevice(device, user, [WS]);
  const relay = openRelay(s.rt, server.wire(device), { server: "https://align.test", workspaces: () => [{ id: WS, name: "Team" }] });
  const asked = await turnOn(relay);
  if (!asked.registered) server.browser(user).confirmKey(asked.code);
  assert.deepEqual(await ensureApprovalKey(relay), { registered: true });
  return { s, relay, device };
}

/** Ann is in the workspace with an approval key. Cy has an account and is not in it. */
async function world(): Promise<World> {
  const clock = { skewMs: 0 };
  const server = new FakeRelayServer(() => Date.now() + clock.skewMs);
  server.addUser("u_ann", "Ann Lee", "ann@example.invalid");
  server.addUser("u_cy", "Cy Park", "cy@example.invalid");
  server.addWorkspace(WS, "Team", ["u_ann"]);
  return { server, ann: await computer(server, "u_ann", "d_ann"), clock };
}

/** `align ask cy@example.invalid ...` on Ann's computer. Returns what it printed and the row it left. */
async function askCy(w: World, summary = "Look at the retry loop", more: string[] = []): Promise<{ id: string; link: string; printed: string; entry: OutboxEntry }> {
  const home = path.join(w.ann.s.home, "paired");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "me.json"), JSON.stringify({ fetched_at: new Date().toISOString(), workspaces: [{ id: WS, name: "Team", role: "member", teams: [] }] }));
  const lines: string[] = [];
  const made = await cmdAsk({ home, log: () => undefined } as unknown as Ctx, ["cy@example.invalid", "--message", ...more, summary], {
    relay: w.ann.relay, writeOut: line => { lines.push(line); },
    postInvite: async (_ws, payload) => ({ ...await w.server.wire("d_ann").call("POST", "/api/v2/v3/relay/handoff-invites", payload), serverOrigin: "https://align.test" }),
  });
  return { id: made.correlation_id, link: made.id, printed: lines.join("\n"), entry: sent(w, made.correlation_id) };
}
const sent = (w: World, id: string): OutboxEntry => outbox(w.ann.relay).find(e => e.request_id === id)!;
async function refused(work: Promise<unknown>): Promise<V3Refusal> {
  try { await work; } catch (err) { assert.ok(err instanceof V3Refusal, String(err)); return err; }
  assert.fail("expected a refusal");
}

test("the approval of a link shows its exact text and files, and what the server and anyone with the link can read at once", async () => {
  const w = await world();
  const repo = fs.mkdtempSync(path.join(scratch, "files-"));
  fs.writeFileSync(path.join(repo, "sync.ts"), "export const retries = 3;\n");
  const made = await askCy(w, "Check the retry count", ["--files", "sync.ts", "--cwd", repo]);
  const h = w.server.links.find(l => l.correlation === made.id)!;
  const text = readExactBlob(w.ann.s.rt.cfg.home, h.digest)!.toString("utf8");
  assert.ok(text.includes("Check the retry count") && text.includes("--- file: sync.ts ---\nexport const retries = 3;"));
  const now = "The Align server gets the summary now, and anyone who has the link can read it: Check the retry count";
  assert.ok(w.ann.s.helper.calls.at(-1)!.detail!.endsWith(
    `Files in it (1): sync.ts.\n${now}\nThe files stay on this computer until the link is accepted.\nThe exact text that is sent:\n\n${text}`));
  assert.match(made.printed, /^Shareable link ready\. The Align server has the summary now, and anyone who has the link can read it\. The files stay on this computer until the link is accepted\.\n/);
  assert.equal(h.summary, "Check the retry count", "what the server has before anyone accepted");

  // Without files the summary is all there is, so nothing is said to stay here.
  const message = await askCy(w, "The build is broken");
  assert.match(w.ann.s.helper.calls.at(-1)!.detail!, /can read it: The build is broken\nThe exact text that is sent:/);
  assert.match(message.printed, /^Shareable link ready\. The Align server has the text now, and anyone who has the link can read it\.\n/);
  assert.doesNotMatch(message.printed, /stays? on this computer/);
});

test("`align withdraw` takes back a link nobody has answered, also while Align is paused", async () => {
  const w = await world();
  const made = await askCy(w);
  assert.match(made.printed, new RegExp(`align withdraw ${made.id}`), "align ask says how to take the link back");
  assert.equal(made.entry.state, "pending_consent");
  await pollOnce(w.ann.relay);
  assert.equal(sent(w, made.id).state, "pending_consent", "a poll leaves a link that still waits alone");
  pause(w.ann.s.rt.cfg);

  const entry = await withdraw(w.ann.relay, made.id);

  assert.equal(entry.state, "withdrawn");
  assert.equal(entry.note, "Withdrawn. The link no longer works.");
  assert.deepEqual(w.server.links, [], "the server has no such link any more");
  assert.throws(() => w.server.browser("u_cy").answerLink(made.link, "accept"), /Not found/);
  await pollOnce(w.ann.relay);
  assert.equal(sent(w, made.id).state, "withdrawn");
});

test("a link the invited person declines says so to the person who made it", async () => {
  const w = await world();
  const made = await askCy(w);
  w.server.browser("u_cy").answerLink(made.link, "decline");
  await pollOnce(w.ann.relay);
  const entry = sent(w, made.id);
  assert.equal(entry.state, "denied");
  assert.equal(entry.note, "They declined the request.");
  assert.equal(entry.to, "Cy Park (cy@example.invalid)");
});

test("a link ended in the browser, and one nobody accepted in time, are recorded as ended", async () => {
  const w = await world();
  const ended = await askCy(w, "Ended in the browser");
  const left = await askCy(w, "Never answered");
  w.server.browser("u_ann").endLink(ended.link);
  await pollOnce(w.ann.relay);
  assert.deepEqual([sent(w, ended.id).state, sent(w, ended.id).note], ["withdrawn", "The link was ended in the browser. It no longer works."]);
  assert.equal(sent(w, left.id).state, "pending_consent");

  w.clock.skewMs = w.ann.s.clock.skewMs = 73 * HOUR;
  await pollOnce(w.ann.relay);
  assert.deepEqual([sent(w, left.id).state, sent(w, left.id).note], ["expired", "Nobody accepted the link in time. It no longer works."]);
});

test("a link that was accepted is taken back while its text has not gone out, and not after it arrived", async () => {
  const w = await world();
  const early = await askCy(w, "Taken back in time");
  w.server.browser("u_cy").answerLink(early.link, "accept");
  // Ann's computer has not heard of the answer yet.
  const entry = await withdraw(w.ann.relay, early.id);
  assert.equal(entry.state, "withdrawn");
  assert.equal(w.server.handoff(early.id)!.state, "withdrawn");
  await pollOnce(w.ann.relay);
  assert.equal(sent(w, early.id).state, "withdrawn");
  assert.equal(w.server.calls.filter(c => c.path.endsWith("/upload")).length, 0, "its text never left the computer");

  const cy = await computer(w.server, "u_cy", "d_cy");
  const late = await askCy(w, "Taken back too late");
  w.server.browser("u_cy").answerLink(late.link, "accept");
  await pollOnce(w.ann.relay);
  await pollOnce(cy.relay);
  assert.equal(inbox(cy.relay)[0]!.state, "received");
  // The answer about the delivery has not been read here, so this computer still counts it as on its way.
  const row = sent(w, late.id);
  assert.equal(row.state, "deliverable");
  assert.match((await refused(withdraw(w.ann.relay, late.id))).message, /^The request already arrived on their computer, so it cannot be taken back\.$/);
  assert.equal(sent(w, late.id).state, "claimed");
});

test("a link that could not be taken back is never called withdrawn", async () => {
  const w = await world();
  const made = await askCy(w);
  w.server.unreachable = true;
  let why = await refused(withdraw(w.ann.relay, made.id));
  assert.match(why.message, /did not confirm it, so the link may still work/);
  assert.match(why.next, new RegExp(`align withdraw ${made.id}`));
  assert.equal(sent(w, made.id).state, "pending_consent");
  w.server.unreachable = false;

  // A server from before links could be taken back. The link ends by itself there, and that is said here in time.
  w.server.linksEnd = false;
  why = await refused(withdraw(w.ann.relay, made.id));
  assert.match(why.message, /^This Align server cannot take a link back yet\. The link works until \d{4}-\d\d-\d\dT\d\d:\d\dZ\.$/);
  assert.match(why.next, /https:\/\/align\.test\/app\/w\/ws_team\/people lists it as an invite for cy@example\.invalid\.$/);
  await pollOnce(w.ann.relay);
  assert.equal(sent(w, made.id).state, "pending_consent");
  w.clock.skewMs = w.ann.s.clock.skewMs = 73 * HOUR;
  await pollOnce(w.ann.relay);
  assert.equal(sent(w, made.id).state, "expired");
});
