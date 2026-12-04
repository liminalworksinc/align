import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createExactGrantIssuer } from "../../src/supervision/broker/grant-issuer.ts";
import type { DispatchClaim } from "../../src/supervision/broker/grant-issuer.ts";
import { loopbackGrantAudiences, OpenAILoopbackBroker, startOwnedOpenAIMock } from "../../src/supervision/broker/openai-broker.ts";
import type { MockOutcome } from "../../src/supervision/broker/openai-broker.ts";
import { LocalReviewLeases, mockDestination, reviewClass, reviewMode } from "../../src/supervision/lease/local-lease.ts";
import type { CurrentReviewAuthority, LeaseLimits, LocalDecision, ReviewScope } from "../../src/supervision/lease/local-lease.ts";
import { exactUtf8, redactAtOrigin } from "../../src/supervision/redaction/origin-redact.ts";

const snapshot = "fixture review example blue square green circle sample café 🟦 [fixture-private:sample]";
const source = { format: reviewClass, snapshot, question: "compare blue square green circle?" };
const when = 1_000;
const limits: LeaseLimits = { expiresAtMs: when + 60_000, turns: 2, inputBytes: 4_000, outputBytes: 1_000,
  runtimeMs: 20_000, resourceUnits: 8 };
const ready = (v = source) => {
  const r = redactAtOrigin(v);
  assert.equal(r.status, "ready");
  return r.preview;
};
const preview = ready();
const budget = { inputBytes: preview.exact.byteLength, outputBytes: 64, runtimeMs: 4_000, resourceUnits: 1 };
const scope: ReviewScope = { owner: "fixture-owner", device: "fixture-device", originHarness: "fixture-agy",
  originSession: "fixture-origin", originEpoch: "fixture-origin-epoch", executorHarness: "fixture-executor",
  executorThread: "fixture-review", executorEpoch: "fixture-executor-epoch", workstream: "fixture-workstream",
  purpose: "fixture-review-purpose", attempt: "fixture-attempt", lineage: "fixture-lineage", checkout: "fixture-checkout",
  revision: "fixture-revision", snapshotDigest: preview.snapshotDigest, inputClass: reviewClass, mode: reviewMode };
const noSend = { send: "no_send", result: "none" };
const sent = { send: "sent", result: "awaiting_local_redemption" };
const initial: CurrentReviewAuthority = { scope, originOwner: scope.owner, executorOwner: scope.owner, verifiedDevice: scope.device,
  policyRevision: 1, consentSequence: 1, localReviewAllowed: true, authorEgressAllowed: true,
  localResultAllowed: true, ceiling: limits, destination: mockDestination };

async function setup(t: TestContext, outcome: MockOutcome = "complete", localLimits = limits) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const mock = await startOwnedOpenAIMock(outcome);
  t.after(() => mock.close());
  let now = when;
  let current: CurrentReviewAuthority | null = initial;
  let observationHook: (() => void) | undefined;
  let issuerAllowed = true;
  let redemptionAllowed = true;
  const accepted = new WeakMap<object, string>();
  const approval = (d: LocalDecision) => {
    const opaque = Object.freeze({});
    accepted.set(opaque, JSON.stringify(d));
    return opaque;
  };
  const ports = {
    now: () => now,
    observe: () => { observationHook?.(); return current; },
    verifyDecision: (expected: LocalDecision, opaque: unknown) => !!opaque && typeof opaque === "object" &&
      accepted.get(opaque) === JSON.stringify(expected),
  };
  const leases = new LocalReviewLeases(db, ports);
  const d = leases.prepare(scope, localLimits);
  assert.ok(d);
  const leaseId = d.leaseId;
  const sendKey = generateKeyPairSync("ed25519");
  const resultKey = generateKeyPairSync("ed25519");
  const local: string[] = [];
  const bp = { dispatchKey: sendKey.publicKey, localResultKey: resultKey.publicKey,
    privateLocalSink: (text: string) => { local.push(text); return true; } };
  const broker = new OpenAILoopbackBroker(leases, mock, bp);
  const issuer = createExactGrantIssuer("dispatch", sendKey.privateKey, c => issuerAllowed &&
    current?.authorEgressAllowed === true && current.policyRevision === c.context.policyRevision);
  const redeemer = createExactGrantIssuer("local_result", resultKey.privateKey, c => redemptionAllowed &&
    current?.localResultAllowed === true && current.consentSequence === c.context.consentSequence);
  const activate = () => assert.equal(leases.activate(leaseId, approval(d)), true);
  const authorize = () => {
    activate();
    const a = broker.prepareEgress(leaseId, preview);
    assert.ok(a);
    assert.equal(leases.authorizeEgress(leaseId, approval(a)), true);
  };
  const claim = () => {
    const context = leases.egressContext(leaseId);
    assert.ok(context);
    return { kind: "dispatch", audience: loopbackGrantAudiences.dispatch, context, budget } as const satisfies DispatchClaim;
  };
  const grant = () => {
    const g = issuer.issue(claim(), now);
    assert.ok(g);
    return g;
  };
  const resultGrant = () => {
    const r = broker.localResultClaim(leaseId);
    assert.ok(r);
    return redeemer.issue(r, now);
  };
  return { leases, broker, mock, local, d, leaseId, approval, activate, authorize, claim, grant, resultGrant, issuer,
    advance: (by: number) => { now += by; }, change: (a: CurrentReviewAuthority | null) => { current = a; },
    observeWith: (f: () => void) => { observationHook = f; },
    refuseIssue: () => { issuerAllowed = false; }, refuseRedemption: () => { redemptionAllowed = false; },
    busyEnd: () => {
      db.exec("BEGIN IMMEDIATE");
      try { return broker.concludeLocalReview(leaseId); } finally { db.exec("ROLLBACK"); }
    },
    otherBroker: () => new OpenAILoopbackBroker(leases, mock, bp), restart: () => new LocalReviewLeases(db, ports),
    dispatch: (token: unknown, p = preview, b = budget) => broker.dispatch(leaseId, p, token, b) };
}

test("redaction precedes deterministic request freezing; unknown classes and mostly-redacted content refuse", () => {
  assert.deepEqual(preview.exact, exactUtf8(preview.bodyUtf8));
  assert.deepEqual(ready(), preview);
  const body = JSON.parse(preview.bodyUtf8);
  assert.deepEqual(Object.keys(body), ["model", "store", "stream", "tools", "input"]);
  assert.equal(body.model, mockDestination.model);
  assert.equal(body.store, false);
  assert.equal(body.stream, false);
  assert.deepEqual(body.tools, []);
  assert.match(body.input[0].content[0].text, /café 🟦 \[redacted\]/u);
  assert.ok(!preview.bodyUtf8.includes("fixture-private"));
  const refused = { status: "refused", reason: "unsupported_or_uncertain" };
  for (const v of [{ ...source, attachment: "fixture-blue" }, { ...source, snapshot: "some unknown words" },
    { ...source, format: "fixture-other" }, { ...source, question: "\ud800" }, { ...source, question: " ".repeat(8193) }]) {
    assert.deepEqual(redactAtOrigin(v), refused);
  }
  assert.deepEqual(redactAtOrigin({ ...source, snapshot: `[fixture-private:sample] ${" ".repeat(500)} blue`, question: "square?" }),
    { status: "refused", reason: "mostly_redacted" });
});

test("staging, role text, a lease receipt and independent issuer denial do not grant egress", async t => {
  const f = await setup(t);
  assert.equal(f.leases.status(f.leaseId)?.state, "prepared");
  assert.equal(f.leases.activate(f.leaseId, { kind: "approved" }), false);
  assert.equal(f.broker.prepareEgress(f.leaseId, preview), null);
  f.activate();
  assert.equal(f.leases.resume(f.leaseId), true);
  assert.equal(f.leases.egressContext(f.leaseId), null);
  assert.deepEqual(await f.dispatch(null), noSend);
  const author = f.broker.prepareEgress(f.leaseId, preview);
  assert.ok(author);
  assert.equal(f.leases.authorizeEgress(f.leaseId, f.approval(f.d)), false);
  assert.equal(f.leases.authorizeEgress(f.leaseId, f.approval(author)), true);
  assert.equal(f.leases.authorizeEgress(f.leaseId, f.approval(author)), false);
  f.refuseIssue();
  assert.equal(f.issuer.issue(f.claim(), when), null);
  assert.equal(f.mock.evidence().requests, 0);
});

test("same-owner, device and current authority checks are independent of proposed labels", async t => {
  const f = await setup(t);
  f.change({ ...initial, executorOwner: "fixture-other-owner" });
  assert.equal(f.leases.prepare(scope, limits), null);
  assert.equal(f.leases.activate(f.leaseId, f.approval(f.d)), false);
  assert.equal(f.leases.status(f.leaseId)?.state, "invalidated");
  f.change({ ...initial, verifiedDevice: "fixture-other-device" });
  assert.equal(f.leases.prepare(scope, limits), null);
  f.change(null);
  assert.equal(f.leases.prepare(scope, limits), null);
  assert.equal(f.mock.evidence().requests, 0);
});

test("one exact OpenAI-shaped loopback send; separate single-use local result redemption, no cloud return", async t => {
  const f = await setup(t, "complete", { ...limits, turns: 1 });
  f.authorize();
  const g = f.grant();
  assert.deepEqual(await f.dispatch(g), sent);
  assert.deepEqual(f.mock.evidence(), { requests: 1, exact: preview.exact });
  assert.deepEqual(f.local, []);
  assert.deepEqual(f.broker.status(f.leaseId), { state: "active", phase: "awaiting_local_result", send: "sent", turns: 1 });
  assert.equal(f.broker.useCloudResult(), false);
  const result = f.resultGrant();
  assert.ok(result);
  assert.equal(f.broker.useLocalResult(f.leaseId, result), true);
  assert.deepEqual(f.local, ["fixture review: blue square"]);
  assert.equal(f.broker.useLocalResult(f.leaseId, result), false);
  assert.deepEqual(await f.dispatch(g), noSend);
  assert.deepEqual(f.broker.status(f.leaseId), { state: "exhausted", phase: "local_result_redeemed", send: "sent", turns: 1 });
  assert.equal(f.mock.evidence().requests, 1);
});

test("the selected snapshot and exact redacted wire bytes both remain bound", async t => {
  const f = await setup(t);
  f.activate();
  const sameRedaction = ready({ ...source, snapshot: snapshot.replace(":sample]", ":review]") });
  const otherQuestion = ready({ ...source, question: "compare green circle blue square?" });
  assert.deepEqual(sameRedaction.exact, preview.exact);
  assert.notEqual(sameRedaction.snapshotDigest, preview.snapshotDigest);
  assert.equal(f.broker.prepareEgress(f.leaseId, sameRedaction), null);
  const a = f.broker.prepareEgress(f.leaseId, preview);
  assert.ok(a);
  assert.equal(f.leases.authorizeEgress(f.leaseId, f.approval(a)), true);
  const grant = f.grant();
  assert.deepEqual(await f.dispatch(grant, sameRedaction), noSend);
  assert.deepEqual(await f.dispatch(grant, otherQuestion), noSend);
  assert.deepEqual(await f.dispatch(grant, preview, { ...budget, resourceUnits: 2 }), noSend);
  assert.equal(f.mock.evidence().requests, 0);
});

test("a concurrent or later use of a consumed grant cannot send or charge twice", async t => {
  const f = await setup(t, "tool_item");
  f.authorize();
  const g = f.grant();
  const other = f.otherBroker();
  assert.deepEqual(await Promise.all([f.dispatch(g), other.dispatch(f.leaseId, preview, g, budget)]),
    [{ send: "sent", result: "none" }, noSend]);
  assert.deepEqual(await f.dispatch(g), noSend);
  assert.deepEqual(f.broker.status(f.leaseId), { state: "active", phase: "sent", send: "sent", turns: 1 });
  assert.equal(f.broker.localResultClaim(f.leaseId), null);
  assert.equal(f.mock.evidence().requests, 1);
});

test("grant expiry, changed policy and missing consent refuse without provider traffic", async t => {
  const f = await setup(t);
  f.authorize();
  const g = f.grant();
  f.advance(5_000);
  assert.deepEqual(await f.dispatch(g), noSend);
  const h = f.grant();
  f.change({ ...initial, policyRevision: 2, authorEgressAllowed: false });
  assert.deepEqual(await f.dispatch(h), noSend);
  assert.equal(f.broker.status(f.leaseId)?.state, "invalidated");
  assert.equal(f.mock.evidence().requests, 0);
});

test("authority is observed again at the connected transport boundary", async t => {
  const f = await setup(t);
  f.authorize();
  const g = f.grant();
  let observations = 0;
  f.observeWith(() => { if (++observations === 3) f.change({ ...initial, consentSequence: 2 }); });
  assert.deepEqual(await f.dispatch(g), noSend);
  assert.ok(observations >= 3);
  assert.deepEqual(f.broker.status(f.leaseId), { state: "invalidated", phase: "no_send", send: "no_send", turns: 1 });
  assert.equal(f.mock.evidence().requests, 0);
});

test("a distinct signed result is discarded on consent drift and never reaches the sink", async t => {
  const f = await setup(t);
  f.authorize();
  assert.deepEqual(await f.dispatch(f.grant()), sent);
  const signed = f.resultGrant();
  assert.ok(signed);
  f.change({ ...initial, consentSequence: 2 });
  assert.equal(f.broker.useLocalResult(f.leaseId, signed), false);
  assert.equal(f.broker.status(f.leaseId)?.state, "invalidated");
  assert.equal(f.broker.status(f.leaseId)?.send, "sent");
  assert.deepEqual(f.local, []);
});

test("no result use when the independently modeled result issuer declines", async t => {
  const f = await setup(t);
  f.authorize();
  assert.deepEqual(await f.dispatch(f.grant()), sent);
  f.refuseRedemption();
  assert.equal(f.resultGrant(), null);
  assert.equal(f.broker.useLocalResult(f.leaseId, null), false);
  assert.equal(f.broker.localResultClaim(f.leaseId), null);
  assert.deepEqual(f.local, []);
});

test("a grant from a different issuer and one that expires before local use do not authorize result use", async t => {
  const wrongIssuer = await setup(t);
  wrongIssuer.authorize();
  const g = wrongIssuer.grant();
  assert.deepEqual(await wrongIssuer.dispatch(g), sent);
  assert.equal(wrongIssuer.broker.useLocalResult(wrongIssuer.leaseId, g), false);
  assert.deepEqual(wrongIssuer.local, []);
  const expired = await setup(t);
  expired.authorize();
  assert.deepEqual(await expired.dispatch(expired.grant()), sent);
  const redemption = expired.resultGrant();
  assert.ok(redemption);
  expired.advance(budget.runtimeMs);
  assert.equal(expired.broker.useLocalResult(expired.leaseId, redemption), false);
  assert.equal(expired.broker.status(expired.leaseId)?.phase, "sent");
  assert.deepEqual(expired.local, []);
});

test("redirect is not followed, and disconnect is unknown with no automatic or manual revival", async t => {
  const redirected = await setup(t, "redirect");
  redirected.authorize();
  assert.deepEqual(await redirected.dispatch(redirected.grant()), { send: "sent", result: "none" });
  assert.equal(redirected.mock.evidence().requests, 1);
  const uncertain = await setup(t, "disconnect");
  uncertain.authorize();
  const g = uncertain.grant();
  assert.deepEqual(await uncertain.dispatch(g), { send: "unknown", result: "none" });
  assert.equal(uncertain.leases.resume(uncertain.leaseId), false);
  assert.deepEqual(await uncertain.dispatch(g), noSend);
  assert.deepEqual(uncertain.broker.status(uncertain.leaseId), { state: "invalidated", phase: "unknown", send: "unknown", turns: 1 });
  assert.equal(uncertain.mock.evidence().requests, 1);
});

test("End, lease expiry, narrowed ceiling, checkout drift and restart cannot revive prior authorization", async t => {
  const ended = await setup(t);
  ended.authorize();
  const g = ended.grant();
  ended.broker.concludeLocalReview(ended.leaseId);
  assert.equal(ended.leases.resume(ended.leaseId), false);
  assert.deepEqual(await ended.dispatch(g), noSend);
  assert.equal(ended.leases.status(ended.leaseId)?.state, "ended");
  const expired = await setup(t);
  expired.activate();
  expired.advance(60_000);
  assert.equal(expired.leases.resume(expired.leaseId), false);
  assert.equal(expired.leases.status(expired.leaseId)?.state, "expired");
  const narrower = await setup(t);
  narrower.activate();
  narrower.change({ ...initial, ceiling: { ...limits, turns: 1 } });
  assert.equal(narrower.leases.resume(narrower.leaseId), false);
  assert.equal(narrower.leases.status(narrower.leaseId)?.state, "invalidated");
  const changedCheckout = await setup(t);
  changedCheckout.authorize();
  const reopened = changedCheckout.restart();
  assert.equal(reopened.resume(changedCheckout.leaseId), false);
  assert.equal(reopened.status(changedCheckout.leaseId)?.state, "invalidated");
  changedCheckout.change({ ...initial, scope: { ...scope, revision: "fixture-new-revision" } });
  assert.equal(changedCheckout.leases.resume(changedCheckout.leaseId), false);
});

test("result hold and claim both require current result permission", async t => {
  const deniedHold = await setup(t);
  deniedHold.authorize();
  const grant = deniedHold.grant();
  deniedHold.change({ ...initial, localResultAllowed: false });
  assert.deepEqual(await deniedHold.dispatch(grant), { send: "sent", result: "none" });
  assert.equal(deniedHold.broker.localResultClaim(deniedHold.leaseId), null);
  const revokedHold = await setup(t);
  revokedHold.authorize();
  assert.deepEqual(await revokedHold.dispatch(revokedHold.grant()), sent);
  revokedHold.change({ ...initial, localResultAllowed: false });
  assert.equal(revokedHold.broker.localResultClaim(revokedHold.leaseId), null);
  revokedHold.change(initial);
  assert.equal(revokedHold.broker.localResultClaim(revokedHold.leaseId), null);
  assert.deepEqual(revokedHold.local, []);
});

test("unconfirmed End bars authorization even after the database is available again", async t => {
  const f = await setup(t);
  f.authorize();
  const g = f.grant();
  assert.equal(f.busyEnd(), false);
  assert.equal(f.leases.resume(f.leaseId), false);
  assert.deepEqual(await f.dispatch(g), noSend);
  assert.equal(f.mock.evidence().requests, 0);
  assert.equal(f.broker.concludeLocalReview(f.leaseId), true);
  assert.equal(f.broker.status(f.leaseId)?.state, "ended");
});

test("limits decline over-budget attempts and reject oversized result use", async t => {
  const tooShort = await setup(t, "complete", { ...limits, runtimeMs: budget.runtimeMs - 1 });
  tooShort.authorize();
  assert.deepEqual(await tooShort.dispatch(tooShort.grant()), noSend);
  assert.equal(tooShort.leases.status(tooShort.leaseId)?.turns, 0);
  const bounded = await setup(t);
  bounded.authorize();
  const smaller = { ...budget, outputBytes: 1 };
  const grant = bounded.issuer.issue({ ...bounded.claim(), budget: smaller }, when);
  assert.ok(grant);
  assert.deepEqual(await bounded.dispatch(grant, preview, smaller), { send: "sent", result: "none" });
  assert.equal(bounded.broker.localResultClaim(bounded.leaseId), null);
});
