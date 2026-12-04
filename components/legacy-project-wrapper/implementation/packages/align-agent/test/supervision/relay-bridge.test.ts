import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createSyntheticRelayRecipient, createSyntheticRelaySender } from "../../src/supervision/coordination/relay-bridge.ts";

const workspaceId = "ws_fixture";
const app = `alm.${"A".repeat(28)}.${"A".repeat(43)}`;
const alice = `alnd_${"S".repeat(43)}`;
const bob = `alnd_${"R".repeat(43)}`;
const fixtureText = { message: '{"fixture":"hello"}', plan: '{"fixture":"docs_review"}' } as const;
type Kind = keyof typeof fixtureText;
function fixture(kind: Kind) {
  const payload = fixtureText[kind];
  return { digest: createHash("sha256").update(payload).digest("hex"), bytes: Buffer.byteLength(payload) };
}

type Body = Record<string, any>;
type Call = { token: string | undefined; path: string | undefined; body: Body };
async function wire(t: TestContext, handle: (call: Call, req: IncomingMessage, res: ServerResponse) => void) {
  const failures: unknown[] = [];
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers.origin, undefined);
      const data: Buffer[] = [];
      for await (const chunk of req) data.push(chunk);
      const call = { token: req.headers.authorization, path: req.url, body: JSON.parse(Buffer.concat(data).toString("utf8")) };
      calls.push(call);
      handle(call, req, res);
    } catch (error) { failures.push(error); res.writeHead(500).end(); }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    assert.deepEqual(failures, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { origin: `http://127.0.0.1:${address.port}`, calls };
}
function json(res: ServerResponse, data: unknown) {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}
function mcp(res: ServerResponse, id: number, data: unknown, sse = false) {
  const envelope = { jsonrpc: "2.0", id, result: { structuredContent: data, content: [{ type: "text", text: "unused fixture projection" }] } };
  if (!sse) return json(res, envelope);
  return res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\r\ndata: ${JSON.stringify(envelope)}\r\n\r\n`);
}
function sender(origin: string, extra = {}) {
  return createSyntheticRelaySender({ enabled: true, origin, workspaceId, ownerId: "alice", deviceAccessToken: alice,
    appAccessToken: app, pollAttempts: 2, pollIntervalMs: 10, ...extra });
}
function recipient(origin: string, extra = {}) {
  return createSyntheticRelayRecipient({ enabled: true, origin, workspaceId, ownerId: "bob", deviceAccessToken: bob, harness: "codex", ...extra });
}

type Decision = "accept" | "allow_author";
async function rehearsal(t: TestContext, kind: Kind = "message") {
  const id = "req_fixture";
  const session = "sess_fixture";
  const grant = "grant_fixture";
  const decisions = new Set<Decision>();
  const registration = { id: session, harness: "codex", opted_in: 0, epoch: 1 };
  const meta = { id, sender: "alice", recipient: "bob", kind, target_session_id: session, target_epoch: 1,
    task_id: "task_fixture", round: 1, expires_at: Date.now() + 60_000 };
  const flags = { deny: false, standing: false, malformedGrant: false, wrongFixture: false, changedReceipt: false,
    expiredEpoch: false, stalledRedeem: false };
  let status = "pending_consent";
  const digestAndSize = fixture(kind);
  const bodyReceipt = () => ({ ...meta, status,
    consent_source: flags.standing ? "standing_rule" : decisions.has("accept") ? "explicit_accept" : null });
  const local = await wire(t, ({ body, path, token }, _req, res) => {
    if (path === "/api/mcp") {
      assert.equal(token, `Bearer ${app}`);
      assert.equal(body.method, "tools/call");
      assert.equal(body.jsonrpc, "2.0");
      if (body.params.name === "align_poll") {
        assert.deepEqual(body.params.arguments, { id });
        if (flags.deny) status = "denied";
        if (status === "pending_consent" && decisions.size === 2) status = "accepted_awaiting_payload";
        mcp(res, body.id, { ...bodyReceipt(), ...(status === "accepted_awaiting_payload" || flags.malformedGrant ? { grant_id: grant } : {}) });
      } else {
        assert.equal(body.params.name, kind === "message" ? "align_send" : "align_dispatch_plan");
        assert.deepEqual(body.params.arguments, { target_id: session, ...digestAndSize, idempotency_key: "rehearsal" });
        mcp(res, body.id, bodyReceipt(), true);
      }
    } else if (path === "/api/v2/v3/sessions") {
      if (token !== `Bearer ${bob}`) return void res.writeHead(404).end();
      if (body.action === "register") {
        assert.deepEqual(body, { action: "register", workspace_id: workspaceId, harness: "codex", opted_in: body.opted_in });
        if (flags.expiredEpoch) registration.epoch++;
        if (registration.opted_in && !body.opted_in) registration.epoch++;
        registration.opted_in = Number(body.opted_in);
        return json(res, registration);
      }
      if (!registration.opted_in || registration.epoch !== meta.target_epoch) return void res.writeHead(404).end();
      assert.deepEqual(body, { action: body.action, workspace_id: workspaceId, id,
        target_session_id: session, target_epoch: 1 });
      if (body.action === "claim") {
        assert.equal(status, "queued");
        status = "delivered";
        json(res, { ...bodyReceipt(), ...(flags.changedReceipt ? { target_epoch: 2 } : {}),
          fixture: flags.wrongFixture ? "harmless surprise" : JSON.parse(fixtureText[kind]).fixture });
      } else if (body.action === "acknowledge") {
        assert.equal(status, "delivered");
        status = "acknowledged";
        json(res, bodyReceipt());
      } else {
        assert.equal(body.action, "handback");
        assert.equal(status, "acknowledged");
        status = "completed";
        json(res, bodyReceipt());
      }
    } else if (path === `/api/v2/v3/grants/${grant}/redeem`) {
      if (token !== `Bearer ${alice}`) return void res.writeHead(404).end();
      assert.equal(status, "accepted_awaiting_payload");
      assert.deepEqual(body, { workspace_id: workspaceId, request_id: id, payload: fixtureText[kind], ...digestAndSize });
      status = "queued";
      if (!flags.stalledRedeem) json(res, bodyReceipt());
    } else assert.fail(`Unexpected route ${path}`);
  });
  const incoming = recipient(local.origin);
  const outgoing = sender(local.origin);
  const target = await incoming.register();
  const proposal = await outgoing.propose(kind, target, "rehearsal");
  async function authorizedOffer() {
    decisions.add("allow_author").add("accept");
    const result = await outgoing.redeemAfterConsent(proposal);
    assert.equal(result.status, "queued");
    return result.offer;
  }
  return { ...local, incoming, outgoing, target, proposal, decisions, flags, authorizedOffer };
}
const actions = (calls: Call[]) => calls.map(c => c.body.action ?? c.body.params?.name ?? "redeem");

for (const kind of ["message", "plan"] as const) test(`paired ${kind} fixture requires both browser decisions and distinct local review`, async (t) => {
  const f = await rehearsal(t, kind);
  assert.equal(f.target.epoch, 1);
  assert.deepEqual(await f.incoming.heartbeat(), f.target);
  assert.equal(f.proposal.status, "pending_consent");
  assert.equal((await f.outgoing.redeemAfterConsent(f.proposal)).status, "pending_consent");
  f.decisions.add(kind === "message" ? "accept" : "allow_author");
  assert.equal((await f.outgoing.redeemAfterConsent(f.proposal)).status, "pending_consent");
  assert.deepEqual(actions(f.calls), ["register", kind === "message" ? "align_send" : "align_dispatch_plan", "register",
    "align_poll", "align_poll", "align_poll", "align_poll"]);
  const offer = await f.authorizedOffer();
  const review = await f.incoming.claimForReview(offer);
  assert.equal(review.receipt.status, "delivered");
  assert.deepEqual({ digest: review.digest, bytes: review.bytes }, fixture(kind));
  assert.equal(actions(f.calls).at(-1), "claim");
  await assert.rejects(f.incoming.finishReview({ ...review }, "approve_fixture"), /exact outstanding local/);
  assert.equal(actions(f.calls).at(-1), "claim");
  const finish = await f.incoming.finishReview(review, "approve_fixture");
  assert.equal(finish.status, "completed");
  assert.equal(finish.observation, kind === "message" ? "mock_hello_observed" : "mock_docs_review_observed");
  assert.deepEqual(actions(f.calls).slice(-5), ["align_poll", "redeem", "claim", "acknowledge", "handback"]);
  await assert.rejects(f.incoming.finishReview(review, "approve_fixture"), /exact outstanding local/);
  await assert.rejects(f.outgoing.redeemAfterConsent(f.proposal), /exact locally proposed/);
});

test("operator decline locally consumes review with no acknowledgement or handback", async (t) => {
  const f = await rehearsal(t);
  const review = await f.incoming.claimForReview(await f.authorizedOffer());
  assert.deepEqual(await f.incoming.finishReview(review, "decline"), { status: "declined" });
  await assert.rejects(f.incoming.finishReview(review, "approve_fixture"), /exact outstanding local/);
  assert.equal(actions(f.calls).at(-1), "claim");
});

test("pending grant projection, standing-rule substitution, and denial do not upload", async (t) => {
  const f = await rehearsal(t);
  f.flags.malformedGrant = true;
  await assert.rejects(f.outgoing.redeemAfterConsent(f.proposal), /Invalid synthetic relay metadata/);
  f.flags.malformedGrant = false;
  f.flags.standing = true;
  f.decisions.add("allow_author").add("accept");
  await assert.rejects(f.outgoing.redeemAfterConsent(f.proposal), /explicit cross-owner consent/);
  f.flags.deny = true;
  assert.deepEqual(await f.outgoing.redeemAfterConsent(f.proposal), { status: "denied" });
  assert.ok(!actions(f.calls).includes("redeem"));
});

test("wrong device, workspace, session, epoch, or fixture cannot advance a review", async (t) => {
  const f = await rehearsal(t);
  const offer = await f.authorizedOffer();
  const wrongDevice = recipient(f.origin, { deviceAccessToken: alice });
  await assert.rejects(wrongDevice.register(), /HTTP 404/);
  for (const [override, expected] of [
    [{ ...offer, workspaceId: "ws_elsewhere" }, /workspace binding/],
    [{ ...offer, receipt: { ...offer.receipt, target_session_id: "sess_other" } }, /target binding/],
    [{ ...offer, receipt: { ...offer.receipt, target_epoch: 99 } }, /target binding/],
    [{ ...offer, digest: "b".repeat(64) }, /known fixture/],
    [{ ...offer, bytes: 10 }, /known fixture/],
  ] as const) await assert.rejects(f.incoming.claimForReview(override), expected);
  assert.ok(!actions(f.calls).includes("claim"));
  f.flags.wrongFixture = true;
  await assert.rejects(f.incoming.claimForReview(offer), /known fixture/);
  assert.equal(actions(f.calls).at(-1), "claim");
  assert.ok(!actions(f.calls).includes("acknowledge"));
});

test("unexpected claim receipt binding never yields a local review", async (t) => {
  const f = await rehearsal(t);
  const offer = await f.authorizedOffer();
  f.flags.changedReceipt = true;
  await assert.rejects(f.incoming.claimForReview(offer), /receipt binding changed/);
  assert.equal(actions(f.calls).at(-1), "claim");
});

test("withdrawal and heartbeat epoch drift invalidate the local registration", async (t) => {
  const f = await rehearsal(t);
  const offer = await f.authorizedOffer();
  f.flags.expiredEpoch = true;
  await assert.rejects(f.incoming.heartbeat(), /epoch changed/);
  await assert.rejects(f.incoming.claimForReview(offer), /Register the opted-in/);
  f.flags.expiredEpoch = false;
  assert.equal((await f.incoming.register()).epoch, 2);
  await assert.rejects(f.incoming.claimForReview(offer), /target binding changed/);
  await f.incoming.withdrawOptIn();
  await assert.rejects(f.incoming.heartbeat(), /Register the opted-in/);
  assert.equal(f.calls.at(-1)?.body.opted_in, false);
  assert.ok(!actions(f.calls).includes("claim"));
});

test("a timed out upload is attempted once and never automatically replayed", { timeout: 3000 }, async (t) => {
  const f = await rehearsal(t);
  f.flags.stalledRedeem = true;
  const outgoing = sender(f.origin, { requestTimeoutMs: 200 });
  const proposal = await outgoing.propose("message", f.target, "rehearsal");
  f.decisions.add("allow_author").add("accept");
  await assert.rejects(outgoing.redeemAfterConsent(proposal), /did not complete/);
  await assert.rejects(outgoing.redeemAfterConsent(proposal), /exact locally proposed/);
  assert.equal(actions(f.calls).filter((action) => action === "redeem").length, 1);
});

test("oversized responses and redirects fail closed without a second request", async (t) => {
  const server = await wire(t, ({ body }, _req, res) => {
    if (body.harness === "codex") {
      res.writeHead(302, { location: "/never_follow" }).end();
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ fixture: "x".repeat(8193) }));
    }
  });
  await assert.rejects(recipient(server.origin).register(), /HTTP 302/);
  await assert.rejects(recipient(server.origin, { harness: "agy" }).register(), /response is too large/);
  assert.deepEqual(server.calls.map((call) => call.path), ["/api/v2/v3/sessions", "/api/v2/v3/sessions"]);
});

test("opt-in, loopback origin and distinct credential classes fail closed before network I/O", async () => {
  for (const origin of ["https://127.0.0.1", "http://192.0.2.1", "http://localhost:8000", "http://127.0.0.1:8000/route"])
    assert.throws(() => sender(origin), /explicit loopback HTTP origin/);
  assert.throws(() => sender("http://127.0.0.1", { enabled: false }), /not opted in/);
  assert.throws(() => sender("http://127.0.0.1", { appAccessToken: alice }), /scoped app credential/);
  assert.throws(() => recipient("http://127.0.0.1", { deviceAccessToken: app }), /paired-device credential/);
  const client = sender("http://127.0.0.1");
  const target = { workspaceId, id: "sess_fixture", ownerId: "bob", epoch: 1 };
  await assert.rejects(client.propose("toString" as Kind, target, "rehearsal"), /known synthetic relay fixture/);
  await assert.rejects(client.propose("message", { ...target, ownerId: "alice" }, "rehearsal"), /cross-owner target/);
});
