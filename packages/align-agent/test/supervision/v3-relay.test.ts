// Requests between people, end to end on one machine: two complete v3 runtimes (two synthetic people), each with a
// software approval key, and an in-process stand-in for the Align server. Nothing here reaches a network.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import { listTransfers } from "../../src/supervision/v3/receipts.ts";
import {
  approve, decline, ensureApprovalKey, inbox, openRelay, outbox, pendingForSession, personRules, pollOnce, readRequest, relayStatus,
  revokePerson, send, setDraftBranch, startPoller, turnOff, turnOn, withdraw,
} from "../../src/supervision/v3/relay.ts";
import type { InboxEntry, Relay, SendRequest } from "../../src/supervision/v3/relay.ts";
import { ALL_ACTIONS } from "../../src/supervision/v3/relay-client.ts";
import { listRules, requestRule } from "../../src/supervision/v3/rules.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { personRuleStatement, personSubject, relayItem } from "../../src/supervision/v3/statement.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { DecisionChoice, RefusalCode, RelayDirection, SignedDecision } from "../../src/supervision/v3/types.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { endPause, makeStack, scratchDir, stopStacks, storedBlobs } from "./v3-support/stack.ts";
import type { Stack } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-relay-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

// A synthetic value in the shape of a real secret, assembled at run time so no scanner mistakes this file for a leak.
const PLANTED_TOKEN = "ghp_" + "Zq3LmT8vXc1Rb7Nw5Kd9Py2Hs6Jf4Ga0UeWi";
const WS = "ws_team";
const SERVER = "https://align.test";

interface Side { readonly s: Stack; readonly relay: Relay; readonly user: string; readonly arrived: InboxEntry[]; readonly drafts: InboxEntry[] }
interface World { readonly server: FakeRelayServer; readonly ann: Side; readonly bo: Side; readonly refusals: V3Refusal[] }

/** Two people in one workspace, each on their own computer with a registered approval key. No rules yet. */
async function world(): Promise<World> {
  const ann = await makeStack(scratch), bo = await makeStack(scratch);
  const server = new FakeRelayServer(() => Date.now());
  server.addUser("u_ann", "Ann Lee", "ann@example.invalid");
  server.addUser("u_bo", "Bo Chen", "bo@example.invalid");
  server.addUser("u_cy", "Cy Park", "cy@example.invalid");
  server.addWorkspace(WS, "Team", ["u_ann", "u_bo", "u_cy"]);
  server.addDevice("d_ann", "u_ann", [WS]);
  server.addDevice("d_bo", "u_bo", [WS]);
  const side = async (s: Stack, user: string, device: string): Promise<Side> => {
    const arrived: InboxEntry[] = [], drafts: InboxEntry[] = [];
    const relay = openRelay(s.rt, server.wire(device), {
      server: SERVER, workspaces: () => [{ id: WS, name: "Team" }],
      onArrived: entry => { arrived.push(entry); }, makeDraft: async entry => { drafts.push(entry); return true; },
    });
    // What `align v3 on` does. The approval key is registered by its owner in a browser, never by the computer alone.
    const asked = await turnOn(relay);
    assert.equal(asked.registered, false);
    if (!asked.registered) {
      assert.match(asked.url, /^https:\/\/align\.test\/app\/approval-key\?code=[A-Z]{4}-[A-Z]{4}$/);
      server.browser(user).confirmKey(asked.code);
    }
    assert.deepEqual(await ensureApprovalKey(relay), { registered: true });
    assert.equal(server.accounts.get(`${WS}|${user}`)!.opted_in, true);
    assert.equal(s.helper.calls.length, 0, "turning it on shows no person window");
    return { s, relay, user, arrived, drafts };
  };
  return { server, ann: await side(ann, "u_ann", "d_ann"), bo: await side(bo, "u_bo", "d_bo"), refusals: [] };
}

function ask(more: Partial<SendRequest> = {}): SendRequest {
  return { harness: "antigravity", session: "ann-1", to: "bo@example.invalid", action: "message", body: "Can you look at the retry loop in sync.ts?", ...more };
}
const BO = { harness: "claude-code", session: "bo-1" };
const ANN = { harness: "antigravity", session: "ann-1" };

async function refused(w: World, work: Promise<unknown>): Promise<RefusalCode> {
  try {
    await work;
  } catch (err) {
    assert.ok(err instanceof V3Refusal, `expected a refusal, got ${String(err)}`);
    w.refusals.push(err);
    return err.code;
  }
  assert.fail("expected a refusal");
}
/** A refusal says what happened and the one next step, in full sentences, and never tells anyone to reload. */
function checkRefusals(w: World): void {
  for (const r of w.refusals) {
    for (const text of [r.message, r.next]) {
      assert.match(text, /^[A-Z`].*[.]$/s, `not a sentence: ${text}`);
      assert.doesNotMatch(text, /reload and try again|[\u2014\u2013]/i);
    }
  }
}
const windows = (side: Side): number => side.s.helper.calls.length;
const proposals = (w: World): number => w.server.calls.filter(c => c.method === "POST" && c.path.endsWith("/relay/requests")).length;

/** Both people say Always, once each. Returns after the first request has arrived. */
async function bothAgree(w: World): Promise<void> {
  await send(w.ann.relay, ask({ body: "First request." }));
  await pollOnce(w.bo.relay);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 1);
}

test("nothing about a draft reaches the server before its author approves", async () => {
  const w = await world();
  w.ann.s.helper.script("cancel");
  const before = w.server.calls.length;

  assert.equal(await refused(w, send(w.ann.relay, ask({ body: `Use ${PLANTED_TOKEN} for the deploy.` }))), "decision_cancelled");

  assert.equal(windows(w.ann), 1, "exactly one window: the person rule");
  const made = w.server.calls.slice(before);
  assert.deepEqual(made.map(c => `${c.method} ${c.path}`), [`GET /api/v2/v3/relay/directory?workspace_id=${WS}`],
    "the only call is the workspace directory, which names no recipient and carries nothing of the draft");
  assert.equal(w.server.handoffs.length, 0);
  assert.equal(w.server.liveRules("u_ann").length, 0);
  assert.equal(outbox(w.ann.relay)[0].state, "cancelled");
  assert.equal(storedBlobs(w.ann.s.home).length, 0, "the draft's bytes were never written");
  assert.equal(listTransfers(w.ann.s.rt.db).length, 0);
  assert.equal(listRules(w.ann.s.rt.db).filter(r => r.kind === "person").length, 0);
  checkRefusals(w);
});

test("first request: one window on each side, redacted bytes, a grant and a record for every transfer", async () => {
  const w = await world();
  const sent = await send(w.ann.relay, ask({ body: `Can you look at the retry loop?\nThe token is ${PLANTED_TOKEN}.`, summary: "Retry loop question" }));

  assert.equal(windows(w.ann), 1);
  const shown = w.ann.s.helper.calls[0];
  assert.equal(shown.kind, "person_rule");
  assert.equal(shown.statement, "You may send requests to Bo Chen (bo@example.invalid) in the workspace Team [ws_team].\n" +
    "Kinds of request: change, message and review.\nA request may not create a draft branch.");
  assert.deepEqual([...shown.choices], ["always", "once"]);
  assert.equal(sent.first_use, true);
  assert.equal(sent.state, "pending_consent");
  assert.equal(sent.secrets_removed, 1);
  assert.match(sent.note, /Waiting for them to accept/);

  // The proposal carries exactly the agreed fields and none of the bytes.
  const proposal = w.server.calls.find(c => c.method === "POST" && c.path.endsWith("/relay/requests"))!;
  assert.deepEqual(Object.keys(proposal.body as object).sort(),
    ["action", "bytes", "correlation_id", "digest", "expires_at", "recipient_id", "summary", "workspace_id"]);
  assert.equal((proposal.body as { summary: string }).summary, "Retry loop question");
  assert.equal(w.server.handoffs[0].payload, null);
  assert.equal(listTransfers(w.ann.s.rt.db).length, 0, "nothing has left yet");

  // Bo's computer hears of it and shows Bo one window. Bo says Always.
  const first = await pollOnce(w.bo.relay);
  assert.equal(first.asked, 1);
  assert.equal(windows(w.bo), 1);
  assert.equal(w.bo.s.helper.calls[0].statement, "Ann Lee (ann@example.invalid) may send requests to this Mac from the workspace Team [ws_team].\n" +
    "Kinds of request: change, message and review.\nA request may not create a draft branch.");
  assert.equal(w.server.handoffs[0].state, "accepted");
  assert.equal(w.server.liveRules("u_bo")[0].source, "device");

  // Ann's computer uploads the exact bytes under the delivery grant. Bo's computer takes them once.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 1);
  assert.equal(w.server.handoffs[0].state, "deliverable");
  assert.equal((await pollOnce(w.bo.relay)).claimed, 1);
  assert.equal(w.server.handoffs[0].state, "claimed");
  assert.equal(w.server.handoffs[0].payload, null, "the server keeps no copy after delivery");
  assert.equal(w.bo.arrived.length, 1);
  assert.equal(w.bo.drafts.length, 0);

  const [given] = pendingForSession(w.bo.relay, BO);
  assert.match(given.text!, /Can you look at the retry loop\?/);
  assert.match(given.untrusted!, /^<untrusted-text source="request from Ann Lee \(ann@example.invalid\)">/);
  assert.equal(given.entry.from, "Ann Lee (ann@example.invalid)");
  assert.match(given.entry.summary, /^<untrusted-text source="summary from Ann Lee \(ann@example.invalid\)">Retry loop question</);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0, "a request is given to a session once");
  assert.equal(readRequest(w.bo.relay, BO, given.entry.request_id).text, given.text);
  assert.equal(inbox(w.bo.relay)[0].unread, false);

  // The planted secret is nowhere: not on the server, not in either record, not in what the harness was given.
  for (const text of [JSON.stringify(w.server.calls), ...storedBlobs(w.ann.s.home), ...storedBlobs(w.bo.s.home), given.text!]) {
    assert.ok(!text.includes(PLANTED_TOKEN));
  }
  const out = listTransfers(w.ann.s.rt.db);
  assert.deepEqual(out.map(t => [t.direction, t.outcome, t.redactions]), [["to_relay", "sent", 1]]);
  assert.equal(out[0].destination, "Bo Chen (bo@example.invalid) in Team [ws_team]");
  assert.equal(out[0].sha256, w.server.handoffs[0].digest);
  assert.deepEqual(listTransfers(w.bo.s.rt.db).map(t => [t.direction, t.outcome]).sort(),
    [["from_relay", "sent"], ["to_harness", "sent"], ["to_harness", "sent"]]);
  const grants = w.ann.s.rt.db.prepare("SELECT kind, state FROM v3_grants").all() as { kind: string; state: string }[];
  assert.deepEqual(grants.map(g => [g.kind, g.state]), [["relay", "consumed"]]);
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  await pollOnce(w.ann.relay);
  assert.equal(outbox(w.ann.relay)[0].state, "claimed");
  assert.match(outbox(w.ann.relay)[0].note, /Delivered to their computer/);
});

test("after both rules exist a request reaches the other person's next tool result with no window", async () => {
  const w = await world();
  await bothAgree(w);
  const annWindows = windows(w.ann), boWindows = windows(w.bo);
  const started = Date.now();
  const poller = startPoller(w.bo.relay, { waitSeconds: 0, idleMs: 20 });
  try {
    const sent = await send(w.ann.relay, ask({ body: "Second request: please review the pause code.", action: "review" }));
    assert.equal(sent.first_use, false);
    assert.equal(sent.state, "deliverable", "accepted under Bo's rule at once and uploaded in the same call");
    let given = pendingForSession(w.bo.relay, BO);
    while (given.length === 0 && Date.now() - started < 10_000) {
      await new Promise(resolve => setTimeout(resolve, 10));
      given = pendingForSession(w.bo.relay, BO);
    }
    assert.equal(given.length, 1, "arrived within the ten second budget");
    assert.match(given[0].text!, /please review the pause code/);
    assert.equal(given[0].entry.action, "review");
    assert.ok(Date.now() - started < 10_000);
  } finally {
    poller.stop();
    await poller.done;
  }
  assert.equal(windows(w.ann), annWindows, "no window for the sender");
  assert.equal(windows(w.bo), boWindows, "no window for the recipient");
  assert.deepEqual(personRules(w.ann.relay).map(r => [r.person, r.direction, r.registered]), [["Bo Chen (bo@example.invalid)", "send", true]]);
  assert.deepEqual(personRules(w.bo.relay).map(r => [r.person, r.direction, r.registered]), [["Ann Lee (ann@example.invalid)", "receive", true]]);
});

test("the poller shows the first-request window without waiting on it, then delivers", async () => {
  const w = await world();
  const poller = startPoller(w.bo.relay, { waitSeconds: 0, idleMs: 10 });
  const annPoller = startPoller(w.ann.relay, { waitSeconds: 0, idleMs: 10 });
  try {
    await send(w.ann.relay, ask({ body: "Delivered by the two pollers." }));
    const started = Date.now();
    let given = pendingForSession(w.bo.relay, BO);
    while (given.length === 0 && Date.now() - started < 10_000) {
      await new Promise(resolve => setTimeout(resolve, 10));
      given = pendingForSession(w.bo.relay, BO);
    }
    assert.equal(given.length, 1);
    assert.match(given[0].text!, /Delivered by the two pollers/);
    assert.equal(windows(w.bo), 1);
  } finally {
    poller.stop(); annPoller.stop();
    await Promise.all([poller.done, annPoller.done]);
  }
});

test("Allow once covers one request on each side", async () => {
  const w = await world();
  w.ann.s.helper.script("once");
  const one = await send(w.ann.relay, ask({ body: "Once only." }));
  assert.equal(one.state, "pending_consent");
  assert.equal(w.server.handoffs[0].sender_authority, "once");
  assert.equal(w.server.liveRules("u_ann").length, 0, "no standing rule came from Allow once");
  assert.equal(personRules(w.ann.relay).length, 0);

  w.bo.s.helper.script("once");
  await pollOnce(w.bo.relay);
  assert.equal(w.server.handoffs[0].recipient_authority, "device");
  assert.equal(w.server.liveRules("u_bo").length, 0);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 1);

  // The next request asks the sender again. The recipient was just asked about this person, so no second window
  // appears by itself: the request waits in the inbox until they answer it.
  const annWindows = windows(w.ann), boWindows = windows(w.bo);
  w.ann.s.helper.script("once");
  await send(w.ann.relay, ask({ body: "A second one." }));
  assert.equal(windows(w.ann), annWindows + 1);
  await pollOnce(w.bo.relay);
  assert.equal(windows(w.bo), boWindows, "no window so soon after the last one about this person");
  const waiting = inbox(w.bo.relay).find(e => e.state === "waiting")!;
  assert.equal(relayStatus(w.bo.relay).waiting_for_you, 1);
  assert.equal(await refused(w, Promise.resolve().then(() => readRequest(w.bo.relay, BO, waiting.request_id))), "relay_refused");

  w.bo.s.helper.script("cancel");
  const left = await approve(w.bo.relay, waiting.request_id);
  assert.equal(left.state, "waiting", "a cancelled window answers nothing");
  assert.equal(w.server.handoffs[1].state, "pending_consent", "and the server still has the request open");
  await decline(w.bo.relay, waiting.request_id);
  assert.equal(w.server.handoffs[1].state, "denied", "only an explicit decline declines it");
  assert.equal(inbox(w.bo.relay).find(e => e.request_id === waiting.request_id)!.state, "denied");
  await pollOnce(w.ann.relay);
  assert.match(outbox(w.ann.relay)[0].note, /declined/);
  checkRefusals(w);
});

/**
 * What a person signs in the window on their computer about one request, made the way the relay makes it: the same
 * statement, the same rule and the same request. For presenting a decision to the server by hand.
 */
async function signedAbout(w: World, side: Side, peer: string, direction: RelayDirection, item: string | null,
  choice: DecisionChoice = "once"): Promise<SignedDecision> {
  const names = { person: w.server.browser(side.user).label(peer), workspace: w.server.browser(side.user).workspaceLabel(WS) };
  const { statement, binding } = personRuleStatement({ ...names, direction, actions: ALL_ACTIONS, draftBranch: false });
  side.s.helper.script(choice);
  const rule = await requestRule(side.s.rt.db, side.s.rt.cfg, side.s.helper, {
    kind: "person", subject: personSubject(WS, peer, direction), binding, statement, choices: [choice], item,
  });
  assert.equal(typeof rule, "object", "the window was answered");
  if (typeof rule === "string") throw new Error("unreachable");
  const row = side.s.rt.db.prepare("SELECT decision_payload, decision_signature FROM v3_rules WHERE id = ?").get(rule.id) as
    { decision_payload: string; decision_signature: string };
  return { payload: row.decision_payload, signature: row.decision_signature };
}
const errorOf = (answer: { status: number; json: unknown }): [number, unknown] => [answer.status, (answer.json as { error?: unknown }).error];

test("an Allow once approval to send is good for the one request the window was about", async () => {
  const w = await world();
  const wire = w.server.wire("d_ann");
  const digest = "a".repeat(64);
  const shown = { id: "rq_shown", action: "message", digest, bytes: 40 } as const;
  const signed = await signedAbout(w, w.ann, "u_bo", "send", relayItem({ purpose: "send", ...shown }));
  const proposal = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    workspace_id: WS, correlation_id: shown.id, recipient_id: "u_bo", action: shown.action, expires_at: Date.now() + 3_600_000,
    digest, bytes: shown.bytes, summary: "What Ann approved.", signed, ...over,
  });
  // Whoever holds the computer's token and the signed decision still cannot spend it on a request Ann never saw.
  const others: [string, Record<string, unknown>][] = [
    ["another request id", { correlation_id: "rq_other" }],
    ["other bytes", { digest: "b".repeat(64) }],
    ["another size", { bytes: 4_000 }],
    ["another kind of request", { action: "change" }],
    ["another person", { recipient_id: "u_cy" }],
  ];
  w.server.browser("u_cy").setAccount(WS, { opted_in: true });
  for (const [name, over] of others) {
    assert.deepEqual(errorOf(await wire.call("POST", "/api/v2/v3/relay/requests", proposal(over))), [403, "decision_invalid"], name);
  }
  assert.equal(w.server.handoffs.length, 0, "none of them became a request");
  // A refused attempt does not use the approval up. The request Ann approved goes through, and only once.
  const sent = await wire.call("POST", "/api/v2/v3/relay/requests", proposal());
  assert.equal(sent.status, 200);
  assert.equal(w.server.handoffs.length, 1);
  assert.equal(w.server.handoffs[0].sender_authority, "once");
  assert.deepEqual(errorOf(await wire.call("POST", "/api/v2/v3/relay/requests", proposal({ correlation_id: "rq_again" }))), [403, "decision_invalid"]);
  // It is not a standing rule either, with or without the request named.
  const rule = { workspace_id: WS, person_id: "u_bo", direction: "send", actions: [...ALL_ACTIONS], draft_branch: false, signed };
  assert.deepEqual(errorOf(await wire.call("POST", "/api/v2/v3/relay/rules", rule)), [403, "decision_invalid"]);
  assert.equal(w.server.liveRules("u_ann").length, 0);
});

test("an approval to accept or release one request does not fit another, or another purpose", async () => {
  const w = await world();
  // Ann may always send to Bo. Two requests wait for Bo, who has no rule yet and is not asked by a poll here.
  await send(w.ann.relay, ask({ body: "First of two." }));
  await send(w.ann.relay, ask({ body: "Second of two." }));
  const [first, second] = w.server.handoffs;
  assert.deepEqual([first.state, second.state], ["pending_consent", "pending_consent"]);
  const wire = w.server.wire("d_bo");
  const decide = (id: string, decision: string, signed: SignedDecision) =>
    wire.call("POST", `/api/v2/v3/relay/requests/${id}`, { workspace_id: WS, decision, signed });
  const about = (purpose: "accept" | "release", h: typeof first): string =>
    relayItem({ purpose, id: h.id, action: h.action, digest: h.digest, bytes: h.bytes });

  // Bo approves the first one in the window. That approval does not accept the second.
  const forFirst = await signedAbout(w, w.bo, "u_ann", "receive", about("accept", first));
  assert.deepEqual(errorOf(await decide(second.id, "accept", forFirst)), [403, "decision_invalid"]);
  assert.equal(second.state, "pending_consent");
  assert.equal((await decide(first.id, "accept", forFirst)).status, 200);
  assert.equal(first.state, "accepted");
  assert.deepEqual(errorOf(await decide(second.id, "accept", forFirst)), [403, "decision_invalid"], "and it is used up for the first");

  // A window about no particular request accepts nothing.
  const aboutNone = await signedAbout(w, w.bo, "u_ann", "receive", null);
  assert.deepEqual(errorOf(await decide(second.id, "accept", aboutNone)), [403, "decision_invalid"]);

  // Bo pauses, which holds the second request. An approval to accept it does not release it, and the other way round.
  w.server.browser("u_bo").setAccount(WS, { held: true });
  w.server.browser("u_bo").setAccount(WS, { held: false });
  assert.equal(second.held, true);
  const toAccept = await signedAbout(w, w.bo, "u_ann", "receive", about("accept", second));
  assert.deepEqual(errorOf(await decide(second.id, "release", toAccept)), [403, "decision_invalid"]);
  assert.equal(second.held, true);
  const toRelease = await signedAbout(w, w.bo, "u_ann", "receive", about("release", second));
  assert.equal((await decide(second.id, "release", toRelease)).status, 200);
  assert.equal(second.held, false);
  assert.equal(second.state, "accepted", "the recipient's release of a waiting request is their answer to it");
});

test("each person's pause is its own hold, and a request moves on when each has released theirs", async () => {
  const w = await world();
  await bothAgree(w);
  const sent = await send(w.ann.relay, ask({ body: "Held twice." }));
  assert.equal(sent.state, "deliverable");
  const h = w.server.handoff(sent.request_id)!;

  // Bo pauses while it is on the way. Then Ann pauses too: her pause holds the same request as well.
  pause(w.bo.s.rt.cfg, { PATH: "" });
  await pollOnce(w.bo.relay);
  assert.deepEqual([h.held, h.held_sender, h.held_recipient], [true, false, true]);
  pause(w.ann.s.rt.cfg, { PATH: "" });
  await pollOnce(w.ann.relay);
  assert.deepEqual([h.held, h.held_sender, h.held_recipient], [true, true, true], "the second pause is recorded, not dropped");
  endPause(w.bo.s.rt.cfg);
  endPause(w.ann.s.rt.cfg);
  await pollOnce(w.bo.relay);
  await pollOnce(w.ann.relay);
  assert.equal(h.held, true, "resuming releases nothing");
  assert.match(inbox(w.bo.relay).find(e => e.request_id === h.id)!.note, /Held by a pause/);
  assert.match(outbox(w.ann.relay)[0].note, /Held by a pause/);

  // Bo releases his hold. Ann's still stands, so nothing is delivered and Bo is told whose hold is left.
  const boWindows = windows(w.bo);
  const afterBo = await approve(w.bo.relay, h.id);
  assert.equal(windows(w.bo), boWindows + 1);
  assert.deepEqual([h.held, h.held_sender, h.held_recipient], [true, true, false]);
  assert.equal(afterBo.held, true);
  assert.match(afterBo.note, /Held by the other person's pause until they release it/);
  assert.equal((await pollOnce(w.bo.relay)).claimed, 0);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0, "nothing new has arrived");
  // Bo cannot release Ann's hold, and is not shown a window for it.
  assert.equal(await refused(w, approve(w.bo.relay, h.id)), "relay_refused");
  assert.equal(windows(w.bo), boWindows + 1);
  // Nor can his computer's token, with or without something signed.
  const again = await signedAbout(w, w.bo, "u_ann", "receive", relayItem({ purpose: "release", id: h.id, action: h.action, digest: h.digest, bytes: h.bytes }));
  assert.deepEqual(errorOf(await w.server.wire("d_bo").call("POST", `/api/v2/v3/relay/requests/${h.id}`, { workspace_id: WS, decision: "release", signed: again })),
    [409, "relay_conflict"]);
  assert.equal(h.held, true);

  // Ann releases hers, in her own window. Now it moves.
  const annWindows = windows(w.ann);
  const afterAnn = await approve(w.ann.relay, sent.request_id);
  assert.equal(windows(w.ann), annWindows + 1);
  assert.deepEqual([h.held, h.held_sender, h.held_recipient], [false, false, false]);
  assert.equal(afterAnn.held, false);
  assert.equal((await pollOnce(w.bo.relay)).claimed, 1);
  const arrived = pendingForSession(w.bo.relay, BO);
  assert.equal(arrived.length, 1);
  assert.match(arrived[0].text!, /Held twice/);
  assert.equal(h.expires_at, sent.expires_at, "the deadline did not move");
  checkRefusals(w);
});

test("pause stops sends, uploads, claims and windows, and holds requests on the server", async () => {
  const w = await world();
  await bothAgree(w);

  pause(w.ann.s.rt.cfg, { PATH: "" });
  const before = w.server.calls.length;
  assert.equal(await refused(w, send(w.ann.relay, ask())), "paused");
  assert.equal(w.server.calls.length, before, "a paused send makes no call at all");
  const report = await pollOnce(w.ann.relay);
  assert.equal(report.paused, true);
  assert.deepEqual(w.server.calls.slice(before).map(c => `${c.method} ${c.path}`), ["POST /api/v2/v3/relay/account"], "only the hold is sent");
  assert.equal(w.server.accounts.get(`${WS}|u_ann`)!.held, true);
  endPause(w.ann.s.rt.cfg);
  await pollOnce(w.ann.relay);
  assert.equal(w.server.accounts.get(`${WS}|u_ann`)!.held, false);

  // A request that is in flight when the recipient pauses is held where it stands and is not taken.
  const held = await send(w.ann.relay, ask({ body: "Held on the way." }));
  assert.equal(held.state, "deliverable");
  pause(w.bo.s.rt.cfg, { PATH: "" });
  const boWindows = windows(w.bo);
  assert.equal((await pollOnce(w.bo.relay)).claimed, 0);
  assert.equal(w.server.handoff(held.request_id)!.held, true);
  assert.equal(w.server.handoff(held.request_id)!.state, "deliverable");
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0);

  // Resuming lets new work through. What the pause held needs a fresh decision for that request.
  endPause(w.bo.s.rt.cfg);
  assert.equal((await pollOnce(w.bo.relay)).claimed, 0);
  assert.equal(w.server.handoff(held.request_id)!.held, true, "resume does not release it");
  const entry = inbox(w.bo.relay).find(e => e.held)!;
  assert.match(entry.note, /Held by a pause/);
  assert.equal(windows(w.bo), boWindows, "no window appears by itself for a held request");
  const released = await approve(w.bo.relay, entry.request_id);
  assert.equal(windows(w.bo), boWindows + 1);
  assert.deepEqual([...w.bo.s.helper.calls[boWindows].choices], ["once"]);
  assert.equal(released.state, "received");
  assert.match(pendingForSession(w.bo.relay, BO)[0].text!, /Held on the way/);
  assert.equal(w.server.handoff(held.request_id)!.expires_at, held.expires_at, "the deadline did not move");
  checkRefusals(w);
});

test("either side can revoke, from the computer or the browser, and the other side's next request waits", async () => {
  const w = await world();
  await bothAgree(w);

  // Bo forgets Ann on his computer: his rule ends here at once and on the server.
  assert.equal(await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" }), 1);
  assert.equal(personRules(w.bo.relay).length, 0);
  assert.equal(w.server.liveRules("u_bo").length, 0);
  const waits = await send(w.ann.relay, ask({ body: "After Bo revoked." }));
  assert.equal(waits.state, "pending_consent");
  assert.equal(await withdraw(w.ann.relay, waits.request_id).then(e => e.state), "withdrawn");
  assert.equal(w.server.handoff(waits.request_id)!.state, "withdrawn");

  // Ann's rule is revoked in the browser: her computer notices before it sends, drops its copy and asks her again.
  w.server.browser("u_ann").revokeRule(w.server.liveRules("u_ann")[0].id);
  const annWindows = windows(w.ann);
  w.ann.s.helper.script("cancel");
  assert.equal(await refused(w, send(w.ann.relay, ask({ body: "After the browser revoke." }))), "decision_cancelled");
  assert.equal(windows(w.ann), annWindows + 1);
  assert.equal(personRules(w.ann.relay).length, 0);
  assert.equal(w.server.handoffs.filter(h => h.state === "pending_consent").length, 0);
  checkRefusals(w);
});

test("a reply is a request in the other direction with its lineage", async () => {
  const w = await world();
  await send(w.ann.relay, ask({ body: "What is the status of the migration?" }));
  await pollOnce(w.bo.relay);
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  const [asked] = pendingForSession(w.bo.relay, BO);

  assert.equal(await refused(w, send(w.bo.relay, { ...BO, action: "message", body: "No such parent.", replyTo: "ho_missing" })), "relay_refused");
  const reply = await send(w.bo.relay, { ...BO, action: "message", body: "It finished last night.", replyTo: asked.entry.request_id });
  assert.equal(reply.first_use, true, "sending to Ann is Bo's own decision: one window");
  assert.equal(reply.to, "Ann Lee (ann@example.invalid)");
  await pollOnce(w.ann.relay);
  await pollOnce(w.bo.relay);
  await pollOnce(w.ann.relay);
  const [answer] = pendingForSession(w.ann.relay, ANN);
  assert.match(answer.text!, /It finished last night/);
  assert.equal(answer.entry.reply_to, w.server.handoffs[0].id);
  assert.equal(w.server.handoffs[1].reply_to, w.server.handoffs[0].id);
  checkRefusals(w);
});

test("a draft branch is offered only when the recipient's own rule says so, and only for a change", async () => {
  const w = await world();
  await bothAgree(w);
  await send(w.ann.relay, ask({ action: "change", body: "Please rename the helper." }));
  await pollOnce(w.bo.relay);
  assert.equal(w.bo.drafts.length, 0, "off by default");

  const boWindows = windows(w.bo);
  assert.equal(await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true }), true);
  assert.equal(windows(w.bo), boWindows + 1);
  assert.match(w.bo.s.helper.calls[boWindows].statement, /\nA request for changes may create a draft branch\.$/);
  assert.equal(w.server.liveRules("u_bo").length, 1);
  assert.equal(w.server.liveRules("u_bo")[0].draft_branch, true);
  assert.equal(personRules(w.bo.relay)[0].draft_branch, true);

  await send(w.ann.relay, ask({ action: "message", body: "Just a note." }));
  await pollOnce(w.bo.relay);
  assert.equal(w.bo.drafts.length, 0, "a message never drafts");
  await send(w.ann.relay, ask({ action: "change", body: "Please fix the flaky test." }));
  await pollOnce(w.bo.relay);
  assert.equal(w.bo.drafts.length, 1);
  assert.equal(w.bo.drafts[0].action, "change");
  assert.equal(w.bo.drafts[0].draft_branch, true);
  assert.match(readRequest(w.bo.relay, BO, w.bo.drafts[0].request_id).untrusted!, /^<untrusted-text source="request from Ann Lee/);
  assert.equal(windows(w.bo), boWindows + 1, "no window for the requests themselves");

  // A server that claims a draft is allowed cannot make it so: this computer's signed rule decides.
  const other = await world();
  await bothAgree(other);
  other.server.liveRules("u_bo")[0].draft_branch = true;
  await send(other.ann.relay, ask({ action: "change", body: "Please fix it." }));
  await pollOnce(other.bo.relay);
  assert.equal(other.bo.arrived.length, 2);
  assert.equal(other.bo.drafts.length, 0);
});

test("bytes that changed on the way are discarded, and a request the author can no longer back is withdrawn", async () => {
  const w = await world();
  await bothAgree(w);
  w.server.tamper = payload => `${payload} `;
  await send(w.ann.relay, ask({ body: "Exact bytes or nothing." }));
  await pollOnce(w.bo.relay);
  const damaged = inbox(w.bo.relay)[0];
  assert.equal(damaged.state, "failed");
  assert.match(damaged.note, /damaged/);
  assert.equal(pendingForSession(w.bo.relay, BO).length, 0);
  assert.equal(await refused(w, Promise.resolve().then(() => readRequest(w.bo.relay, BO, damaged.request_id))), "relay_refused");
  assert.ok(storedBlobs(w.bo.s.home).every(text => !text.includes("Exact bytes or nothing.")));
  w.server.tamper = null;

  // Bo revokes, Ann sends (it waits), Ann forgets Bo, then Bo accepts in the browser: Ann's computer does not upload.
  await revokePerson(w.bo.relay, { workspace: WS, person: "u_ann" });
  const waits = await send(w.ann.relay, ask({ body: "Sent before I changed my mind." }));
  assert.equal(waits.state, "pending_consent");
  w.ann.s.rt.db.prepare("UPDATE v3_rules SET revoked_at = 1, revoke_reason = 'test' WHERE kind = 'person'").run();
  w.server.browser("u_bo").accept(WS, w.server.handoff(waits.request_id)!.id);
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.equal(w.server.handoff(waits.request_id)!.state, "withdrawn");
  assert.equal(w.server.handoff(waits.request_id)!.payload, null);
  assert.match(outbox(w.ann.relay)[0].note, /withdrawn/);
  assert.equal(listTransfers(w.ann.s.rt.db, { direction: "to_relay" }).filter(t => t.outcome !== "sent").length, 0);
  checkRefusals(w);
});

// ---- An upload with no answer: the bytes may or may not be on the server ----

const isUpload = (_method: string, path: string): boolean => path.endsWith("/upload");
const uploads = (w: World) => w.server.calls.filter(c => c.method === "POST" && c.path.endsWith("/upload"));
/** What the record says about each try to upload one request, newest first. */
const tries = (side: Side, requestId: string): string[] =>
  listTransfers(side.s.rt.db, { conversationId: `relay:${requestId}`, direction: "to_relay" }).map(t => t.outcome);
/** Bo's computer takes what is deliverable and gives it to his session. Returns the texts. */
async function boReceives(w: World): Promise<string[]> {
  await pollOnce(w.bo.relay);
  return pendingForSession(w.bo.relay, BO).map(given => given.text ?? "");
}

test("an upload whose answer is lost is not made a second time, and the request still arrives", async () => {
  const w = await world();
  await bothAgree(w);
  const before = uploads(w).length;

  // The server stores the bytes and its answer never reaches Ann's computer.
  w.server.loseAnswer = isUpload;
  const sent = await send(w.ann.relay, ask({ body: "The answer to this upload is lost." }));
  w.server.loseAnswer = null;
  assert.equal(uploads(w).length, before + 1);
  assert.equal(w.server.handoff(sent.request_id)!.state, "deliverable", "the server has the bytes");
  assert.equal(sent.state, "accepted", "Ann's computer cannot know that yet");
  assert.deepEqual(tries(w.ann, sent.request_id), ["unknown"]);

  // The next pass asks the server what changed before it uploads anything.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.equal(uploads(w).length, before + 1, "the bytes were sent once");
  assert.equal(w.server.handoff(sent.request_id)!.state, "deliverable", "and the request was not taken back");
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  assert.deepEqual(tries(w.ann, sent.request_id), ["sent"], "the record now says the try arrived");

  assert.deepEqual(await boReceives(w), ["The answer to this upload is lost."]);
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  checkRefusals(w);
});

test("an upload that arrives late is not taken back when the second try is refused", async () => {
  const w = await world();
  await bothAgree(w);
  const before = uploads(w).length;

  // Ann's computer gives up waiting on the first try while its bytes are still on the way.
  w.server.holdBack = isUpload;
  const sent = await send(w.ann.relay, ask({ body: "This upload arrives late." }));
  w.server.holdBack = null;
  assert.equal(sent.state, "accepted");
  assert.equal(w.server.handoff(sent.request_id)!.state, "accepted", "nothing has arrived yet");

  // They arrive after the server said nothing had changed and just before the second try, which the server refuses.
  w.server.beforeCall = (method, path) => { if (isUpload(method, path)) w.server.arriveLate(); };
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  w.server.beforeCall = null;
  assert.deepEqual(uploads(w).slice(before).map(c => c.status), [0, 409]);
  assert.equal(w.server.handoff(sent.request_id)!.state, "deliverable", "the request that arrived was not taken back");
  assert.equal(outbox(w.ann.relay)[0].state, "accepted", "Ann's computer waits for the server to say which it is");
  assert.deepEqual(tries(w.ann, sent.request_id), ["refused", "unknown"]);

  // The server's next answer settles it, and nothing is uploaded again.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.equal(uploads(w).length, before + 2);
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  assert.deepEqual(tries(w.ann, sent.request_id), ["refused", "sent"], "the first try is the one that arrived");

  assert.deepEqual(await boReceives(w), ["This upload arrives late."]);
  checkRefusals(w);
});

test("a request the server will not take is withdrawn once the server has had its say", async () => {
  const w = await world();
  await bothAgree(w);
  const before = uploads(w).length;

  // The first try never arrives. Then the grant stops matching Bo's account on the server, which still shows the
  // request as accepted with that grant.
  w.server.holdBack = isUpload;
  const sent = await send(w.ann.relay, ask({ body: "The server will not take this one." }));
  w.server.holdBack = null;
  w.server.accounts.get(`${WS}|u_bo`)!.revision += 1;

  // Second try: refused. The first got no answer, so the request is left for the server's next answer.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.equal(outbox(w.ann.relay)[0].state, "accepted");
  assert.equal(w.server.handoff(sent.request_id)!.state, "accepted");

  // The server reports nothing new, the third try is refused too, and now the request is withdrawn.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.deepEqual(uploads(w).slice(before).map(c => c.status), [0, 409, 409]);
  assert.equal(outbox(w.ann.relay)[0].state, "withdrawn");
  assert.match(outbox(w.ann.relay)[0].note, /withdrawn/);
  assert.equal(w.server.handoff(sent.request_id)!.state, "withdrawn");
  assert.equal(w.server.handoff(sent.request_id)!.payload, null);
  assert.deepEqual(tries(w.ann, sent.request_id), ["refused", "refused", "unknown"]);

  // Nothing more is tried, and nothing reaches Bo.
  await pollOnce(w.ann.relay);
  assert.equal(uploads(w).length, before + 3);
  assert.deepEqual(await boReceives(w), []);
  checkRefusals(w);
});

test("while the server cannot be reached no try is used up, and the upload goes through when it is back", async () => {
  const w = await world();
  await bothAgree(w);
  const before = uploads(w).length;

  w.server.holdBack = isUpload;
  const sent = await send(w.ann.relay, ask({ body: "Sent just before the network went away." }));
  w.server.holdBack = null;

  // More passes than there are tries: none of them reaches the server, so none is a try.
  w.server.unreachable = true;
  for (let pass = 0; pass < 7; pass++) assert.equal((await pollOnce(w.ann.relay)).reachable, false);
  assert.equal(uploads(w).length, before + 1);
  assert.equal(outbox(w.ann.relay)[0].state, "accepted", "still waiting, not given up");

  w.server.unreachable = false;
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 1);
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  assert.deepEqual(tries(w.ann, sent.request_id), ["sent", "unknown"], "the try that got no answer stays unknown");
  assert.deepEqual(await boReceives(w), ["Sent just before the network went away."]);
  checkRefusals(w);
});

test("after five tries with no answer Align gives up, and the record is put right if one of them had arrived", async () => {
  const w = await world();
  await bothAgree(w);
  const before = uploads(w).length;

  // Four tries never arrive. The fifth does, and its answer is lost.
  w.server.holdBack = isUpload;
  const sent = await send(w.ann.relay, ask({ body: "Five tries." }));
  for (let pass = 0; pass < 3; pass++) await pollOnce(w.ann.relay);
  w.server.holdBack = null;
  assert.equal(uploads(w).length, before + 4);
  assert.equal(outbox(w.ann.relay)[0].state, "accepted");
  w.server.loseAnswer = isUpload;
  await pollOnce(w.ann.relay);
  w.server.loseAnswer = null;
  assert.equal(uploads(w).length, before + 5);
  assert.equal(outbox(w.ann.relay)[0].state, "failed");
  assert.match(outbox(w.ann.relay)[0].note, /could not be reached/);
  assert.deepEqual(tries(w.ann, sent.request_id), ["unknown", "unknown", "unknown", "unknown", "unknown"]);

  // The server has the bytes of the fifth try. Its next answer says so, and Ann's record follows it.
  assert.equal((await pollOnce(w.ann.relay)).uploaded, 0);
  assert.equal(uploads(w).length, before + 5, "no sixth try");
  assert.equal(outbox(w.ann.relay)[0].state, "deliverable");
  assert.deepEqual(tries(w.ann, sent.request_id), ["sent", "unknown", "unknown", "unknown", "unknown"]);
  assert.deepEqual(await boReceives(w), ["Five tries."]);

  // A request Align gave up on that never arrived stays as it is: the four held back are discarded here.
  checkRefusals(w);
});

test("refusals: nobody by that name, a server without the relay, an unreachable server, and declining", async () => {
  const w = await world();
  assert.equal(await refused(w, send(w.ann.relay, ask({ to: "nobody@example.invalid" }))), "person_unknown");
  assert.equal(await refused(w, send(w.ann.relay, ask({ workspace: "Elsewhere" }))), "person_unknown");
  assert.equal(await refused(w, send(w.ann.relay, ask({ body: "   " }))), "nothing_to_send");
  assert.equal(await refused(w, send(w.ann.relay, ask({ body: "x".repeat(256 * 1024 + 1) }))), "relay_refused");
  assert.equal(await refused(w, send(w.ann.relay, ask({ action: "deploy" as never }))), "relay_refused");
  assert.equal(windows(w.ann), 0, "none of these showed a window");
  assert.equal(proposals(w), 0);

  // Cy has not turned requests on: Ann approves, the server says so, and nothing is stored.
  assert.equal(await refused(w, send(w.ann.relay, ask({ to: "Cy Park" }))), "relay_refused");
  assert.match(w.refusals.at(-1)!.message, /has not turned requests on/);
  assert.equal(w.server.handoffs.length, 0);

  w.server.schemaReady = false;
  assert.equal(await refused(w, send(w.ann.relay, ask())), "relay_unavailable");
  assert.equal((await pollOnce(w.ann.relay)).code, "relay_schema_unavailable");
  w.server.schemaReady = true;
  w.server.on = false;
  assert.equal(await refused(w, send(w.ann.relay, ask())), "person_unknown");
  w.server.on = true;
  w.server.unreachable = true;
  assert.equal(await refused(w, send(w.ann.relay, ask())), "relay_unavailable");
  assert.equal((await pollOnce(w.ann.relay)).reachable, false);
  w.server.unreachable = false;

  // Bo declines a waiting request without a window.
  await send(w.ann.relay, ask({ body: "Will be declined." }));
  w.bo.s.helper.script("timeout");
  await pollOnce(w.bo.relay);
  const waiting = inbox(w.bo.relay)[0];
  assert.equal(waiting.state, "waiting", "an unanswered window leaves the request waiting");
  assert.equal((await decline(w.bo.relay, waiting.request_id)).state, "denied");
  assert.equal(w.server.handoffs.at(-1)!.state, "denied");
  assert.equal(await refused(w, withdraw(w.ann.relay, "rq_missing")), "relay_refused");

  // Turning Align's requests off stops them for this person on the server, and a later pass does not turn them back on.
  await turnOff(w.bo.relay);
  assert.equal(w.server.accounts.get(`${WS}|u_bo`)!.opted_in, false);
  await pollOnce(w.bo.relay);
  assert.equal(w.server.accounts.get(`${WS}|u_bo`)!.opted_in, false);
  assert.equal(await refused(w, send(w.ann.relay, ask())), "relay_refused");
  assert.deepEqual(await turnOn(w.bo.relay), { registered: true });
  assert.equal(w.server.accounts.get(`${WS}|u_bo`)!.opted_in, true);
  checkRefusals(w);
});

test("browser-created send rules skip re-prompting, and relay_off/relay_held links carry workspace_id", async () => {
  const w = await world();
  // Ann adds a send rule in /app/relay (browser), and Bo adds a receive rule in /app/relay.
  w.server.browser("u_ann").createRule(WS, "u_bo", "send", [...ALL_ACTIONS]);
  w.server.browser("u_bo").createRule(WS, "u_ann", "receive", [...ALL_ACTIONS]);

  const sent = await send(w.ann.relay, ask({ body: "Sent under browser send rule." }));
  assert.equal(sent.first_use, false, "browser send rule did not re-prompt");
  assert.equal(windows(w.ann), 0);
  assert.equal(sent.state, "deliverable", "uploaded cleanly under BROWSER_RULE");
  assert.equal((await pollOnce(w.bo.relay)).claimed, 1);
  assert.match(pendingForSession(w.bo.relay, BO)[0].text!, /Sent under browser send rule\./);

  // Refusals for relay_off and relay_held point to /app/relay?workspace_id=... so the link works.
  w.server.browser("u_ann").setAccount(WS, { opted_in: false });
  assert.equal(await refused(w, send(w.ann.relay, ask({ body: "While opted out." }))), "relay_refused");
  assert.ok(w.refusals.at(-1)!.next.includes(`${SERVER}/app/relay?workspace_id=${WS}`), w.refusals.at(-1)!.next);

  w.server.browser("u_ann").setAccount(WS, { opted_in: true, held: true });
  assert.equal(await refused(w, send(w.ann.relay, ask({ body: "While held on server." }))), "relay_refused");
  assert.ok(w.refusals.at(-1)!.next.includes(`${SERVER}/app/relay?workspace_id=${WS}`), w.refusals.at(-1)!.next);
  checkRefusals(w);
});

test("narrowing draft_branch from true to false on the server immediately prevents drafting on claim", async () => {
  const w = await world();
  await bothAgree(w);
  assert.equal(await setDraftBranch(w.bo.relay, { workspace: WS, person: "u_ann", on: true }), true);
  assert.equal(personRules(w.bo.relay)[0].draft_branch, true);

  // Ann sends a change request while draft_branch is true; it is accepted and uploaded.
  const sent = await send(w.ann.relay, ask({ action: "change", body: "Please update config." }));
  assert.equal(sent.state, "deliverable");

  // Before Bo claims it, Bo replaces the receive rule in the browser with draft_branch: false and server narrows the handoff.
  w.server.browser("u_bo").createRule(WS, "u_ann", "receive", [...ALL_ACTIONS], false);
  w.server.handoff(sent.request_id)!.draft_branch = false;

  assert.equal((await pollOnce(w.bo.relay)).claimed, 1);
  assert.equal(w.bo.arrived.length, 2);
  assert.equal(w.bo.arrived[1].draft_branch, false);
  assert.equal(w.bo.drafts.length, 0, "narrowing to false immediately suppressed auto-drafting");
  assert.equal(personRules(w.bo.relay).length, 0, "stale local draftBranch=true rule was reconciled away");
});

test("propose retry re-checks pause and standing rule validity before resending", async () => {
  const w = await world();
  await bothAgree(w);

  // Case 1: first propose returns 500, and Align pauses before the retry -> stops with paused, no retry.
  let proposeCalls = 0;
  const baseWire = w.server.wire("d_ann");
  const pauseRelay = openRelay(w.ann.s.rt, {
    async call(method, path, body, timeoutMs) {
      if (method === "POST" && path.endsWith("/relay/requests")) {
        proposeCalls++;
        pause(w.ann.s.rt.cfg, { PATH: "" });
        return { status: 500, json: { error: "internal", message: "Server error." } };
      }
      return baseWire.call(method, path, body, timeoutMs);
    },
  }, { server: SERVER, workspaces: () => [{ id: WS, name: "Team" }] });

  assert.equal(await refused(w, send(pauseRelay, ask({ body: "Transient failure then pause." }))), "paused");
  assert.equal(proposeCalls, 1, "did not retry after Align paused");
  endPause(w.ann.s.rt.cfg);

  // Case 2: first propose returns 500, and local standing rule is revoked before retry -> stops with authority_ended, no retry.
  let revokeProposeCalls = 0;
  const revokeRelay = openRelay(w.ann.s.rt, {
    async call(method, path, body, timeoutMs) {
      if (method === "POST" && path.endsWith("/relay/requests")) {
        revokeProposeCalls++;
        w.ann.s.rt.db.prepare("UPDATE v3_rules SET revoked_at = 1, revoke_reason = 'test' WHERE kind = 'person'").run();
        return { status: 500, json: { error: "internal", message: "Server error." } };
      }
      return baseWire.call(method, path, body, timeoutMs);
    },
  }, { server: SERVER, workspaces: () => [{ id: WS, name: "Team" }] });

  assert.equal(await refused(w, send(revokeRelay, ask({ body: "Transient failure then revoke." }))), "authority_ended");
  assert.equal(revokeProposeCalls, 1, "did not retry after standing rule was revoked");
  checkRefusals(w);
});
