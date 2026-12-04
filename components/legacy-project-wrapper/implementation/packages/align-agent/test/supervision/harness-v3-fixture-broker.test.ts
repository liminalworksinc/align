import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { FixtureReviewExecutor, FIXTURE_DESTINATION } from "../../src/supervision/broker/fixture-review-executor.ts";
import { fixtureEgressStatement, fixtureReturnStatement, type FixtureDispatchPreview, type FixtureReturnGrant,
  type FixtureReturnPreview } from "../../src/supervision/broker/fixture-grants.ts";
import { FixtureReviewLease, type FixtureReviewObservation } from "../../src/supervision/lease/fixture-review.ts";
import { FixturePolicyRevisions, fixturePolicyDigest, fixturePolicyStatement } from "../../src/supervision/policy/fixture-revisions.ts";
import type { ConfirmAttestation, ConfirmChallenge, ExactFixtureBytes, FixtureProvider, ProviderGrant,
  ReviewBinding } from "../../src/supervision/types/harness-v3-contract.ts";

const start = 1_000;
const actor = { personId: "fx-person", deviceId: "fx-device", workspaceId: "fx-workspace" };
const source = { format: "fixed_fixture_text_v1", instruction: "fixture review text only.",
  snapshot: "blue square green circle example café 🟦 [fixture-private:marker]", question: "compare blue green?" };
const redacted = '{"format":"fixed_fixture_text_v1","instruction":"fixture review text only.","snapshot":"blue square green circle example café 🟦 [redacted]","question":"compare blue green?"}';
const exact = (text: string): ExactFixtureBytes => ({ byteLength: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") });
const budget = { inputBytes: Buffer.byteLength(redacted), outputBytes: 32, runtimeMs: 10, resourceUnits: 2 };
const binding: ReviewBinding = { actor, originHarnessId: "fx-origin", originSessionId: "fx-session", originEpochId: "fx-origin-epoch",
  executorId: "fx-executor", targetThreadId: "fx-thread", targetEpochId: "fx-target-epoch", workstreamId: "fx-workstream",
  attemptId: "fx-attempt", parentAttemptId: null, repositoryId: "fx-repo", worktreeId: "fx-worktree",
  checkoutRevision: exact("fixture checkout").sha256, snapshotId: "fx-snapshot", snapshotBytes: exact(source.snapshot), purposeId: "fx-review" };
const egress = generateKeyPairSync("ed25519"), returns = generateKeyPairSync("ed25519");
const egressIssuer = { issuerId: "fx-egress-authority", publicKey: egress.publicKey };
const returnIssuer = { issuerId: "fx-return-authority", publicKey: returns.publicKey };

type Options = { scenario?: "success" | "dispatch_unknown" | "tool_request"; provider?: FixtureProvider | null;
  leavePrepared?: boolean; maxTurns?: number };
function setup(options: Options = {}) {
  const policyKeys = generateKeyPairSync("ed25519"), issuerId = "fx-policy-authority";
  const policies = new FixturePolicyRevisions({ issuerId, publicKey: policyKeys.publicKey, workspaceId: actor.workspaceId });
  const destination = options.provider === undefined ? FIXTURE_DESTINATION : options.provider;
  const rules = { proposedProvider: destination, ceiling: { maxTurns: 2, maxLeaseTtlMs: 200, maxInputBytes: budget.inputBytes * 2,
    maxOutputBytes: 64, maxRuntimeMs: 20, maxResourceUnits: 4 } };
  let now = start;
  let readClock = () => now;
  const revise = (revision: number) => {
    const p = { workspaceId: actor.workspaceId, revision, policyDigest: fixturePolicyDigest(rules), activatedAtMs: now, issuerId };
    const fixtureProof = sign(null, fixturePolicyStatement(p), policyKeys.privateKey).toString("hex");
    assert.equal(policies.activate({ ...p, fixtureProof }, rules, now), true);
    return { workspaceId: p.workspaceId, revision, policyDigest: p.policyDigest };
  };
  const policy = revise(1);
  const challenge = { mode: "fixture_only", challengeId: "fx-lease-approval", nonce: "generated-nonce", verifierAudience: "fx-fixture-screen",
    actor, policy, consentSequence: 2, issuedAtMs: now, expiresAtMs: now + 25,
    scope: { action: "review_lease", binding, capability: "read_only_no_tools", proposedProvider: destination,
      limits: { expiresAtMs: now + 100, maxTurns: options.maxTurns ?? 2, maxInputBytes: budget.inputBytes * 2, maxOutputBytes: 64,
        maxRuntimeMs: 20, maxResourceUnits: 4 } },
    display: { from: "Generated origin", to: "Generated review", scope: "Generated snapshot", whatHappensNext: "No transfer without approval",
      limits: "Short bounded review", destinationAndRetention: "Named in-process fixture terms" } } as const satisfies ConfirmChallenge;
  const approval = { fixture: "identity-only test seam, not an OS attestation" } as unknown as ConfirmAttestation;
  let observation: FixtureReviewObservation | null = { binding, capability: "read_only_no_tools", proposedProvider: destination, consentSequence: 2 };
  const lease = new FixtureReviewLease({ policies, observe: () => observation, verifierAudience: challenge.verifierAudience,
    consume: (decision, ctx) => decision === approval ? { status: "fixture_approved", challengeId: ctx.expected.challengeId } : null });
  assert.equal(lease.prepare("fx-lease", challenge, now)?.state, "prepared");
  if (!options.leavePrepared) assert.equal(lease.activate(approval, now), true);
  const config = { mode: "fixture_only", lease, policies, nowMs: () => readClock(), egressIssuer, returnIssuer,
    ...(options.scenario ? { scenario: options.scenario } : {}) } as const;
  const broker = new FixtureReviewExecutor(config);
  return { lease, broker, config, revise, approval, policy, setNow: (value: number) => { now = value; },
    setClock: (observe: () => number) => { readClock = observe; }, setConsent: (value: number) => { observation = { ...observation!, consentSequence: value }; }, forgetOrigin: () => { observation = null; } };
}

function command(preview: FixtureDispatchPreview, change: Partial<ProviderGrant> = {}, signer = egress.privateKey) {
  const { leaseId, binding, round, input, destination, policy, consentSequence, budget } = preview;
  const grant: ProviderGrant = { mode: "fixture_only", grantId: `fx-egress-${round}`, issuerId: egressIssuer.issuerId,
    egressDecisionId: `fx-egress-decision-${round}`, leaseId, binding, round, input, destination, policy, consentSequence,
    issuedAtMs: start, expiresAtMs: start + 50, state: "issued", ...change };
  return { source, budget, grant, proof: sign(null, fixtureEgressStatement(grant, preview), signer).toString("hex") };
}

function resultGrant(preview: FixtureReturnPreview, change: Partial<FixtureReturnGrant> = {}, signer = returns.privateKey) {
  const { dispatchDigest, output, round, route } = preview;
  const grant: FixtureReturnGrant = { mode: "fixture_only", grantId: `fx-return-${round}`, issuerId: returnIssuer.issuerId,
    resultDecisionId: `fx-result-decision-${round}`, route, dispatchDigest, output, issuedAtMs: start, expiresAtMs: start + 50, ...change };
  return { grant, proof: sign(null, fixtureReturnStatement(grant), signer).toString("hex") };
}

function dispatch(f = setup(), b = budget) {
  const p = f.broker.preview(source, b);
  assert.ok(p);
  const req = command(p);
  const sent = f.broker.execute(req);
  assert.equal(sent.status, "awaiting_return");
  return { ...f, req, preview: sent.preview };
}

test("dispatch approves exactly the redacted UTF-8 bytes and releases only an independently approved local result", () => {
  const f = dispatch();
  assert.deepEqual(f.preview.input, exact(redacted));
  assert.notDeepEqual(f.preview.input, exact(JSON.stringify(source)));
  assert.equal(f.preview.route, "local_same_origin");
  assert.equal(JSON.stringify(f.preview).includes("[fixture-private:marker]"), false);
  assert.deepEqual(f.broker.receipts, [{ status: "sent", round: 1 }]);
  assert.equal(f.broker.preview(source, budget), null);
  assert.deepEqual(f.broker.execute(f.req), { status: "not_sent" });
  const own = resultGrant(f.preview);
  assert.deepEqual(f.broker.useResult(own.grant, own.proof), { status: "result_used", result: "fixture review: blue square" });
  assert.deepEqual(f.broker.useResult(own.grant, own.proof), { status: "result_discarded" });
  assert.deepEqual(f.broker.receipts, [{ status: "sent", round: 1 }, { status: "result_used", round: 1 }]);
  assert.equal(f.lease.state?.usage.turnsAttempted, 1);
});

test("ineligible, unprepared and untrusted setup never calls the simulated provider", () => {
  for (const options of [{ leavePrepared: true }, { provider: null }, { provider: { ...FIXTURE_DESTINATION, accountId: "fx-other" } }]) {
    const f = setup(options);
    assert.equal(f.broker.preview(source, budget), null);
    assert.equal(f.broker.execute({ source, budget, grant: null, proof: null }).status, "not_sent");
    assert.deepEqual(f.broker.receipts, []);
  }
  const f = setup();
  assert.throws(() => new FixtureReviewExecutor(f.config), /unused fixture/);
  const other = setup({ leavePrepared: true });
  const unownedLease = new FixtureReviewLease({ policies: other.config.policies, verifierAudience: "fx-fixture-screen",
    observe: () => null, consume: () => null });
  assert.throws(() => new FixtureReviewExecutor({ ...other.config, lease: unownedLease,
    returnIssuer: { issuerId: returnIssuer.issuerId, publicKey: egress.publicKey } }), /independent fixture authorities/);
});

test("no egress for request, snapshot, reservation, destination, round, lease, policy, consent or time drift", () => {
  const f = setup();
  const p = f.broker.preview(source, budget)!;
  const req = command(p);
  const changes: Partial<ProviderGrant>[] = [
    { input: exact(JSON.stringify(source)) }, { input: { ...p.input, byteLength: p.input.byteLength - 1 } },
    { destination: { ...p.destination, providerId: "fx-other-provider" } }, { destination: { ...p.destination, endpointId: "fx-other-endpoint" } },
    { destination: { ...p.destination, accountId: "fx-other-account" } }, { destination: { ...p.destination, retentionRevision: "fx-other-terms" } },
    { binding: { ...binding, targetEpochId: "fx-other-epoch" } }, { binding: { ...binding, attemptId: "fx-other-attempt" } },
    { round: 2 }, { leaseId: "fx-other-lease" }, { consentSequence: 3 }, { policy: { ...p.policy, revision: 2 } },
    { egressDecisionId: "fx-lease-approval" }, { issuedAtMs: start + 1 }, { expiresAtMs: start }, { expiresAtMs: start + 101 },
  ];
  for (const change of changes) assert.equal(f.broker.execute(command(p, change)).status, "not_sent");
  assert.equal(f.broker.execute(command(p, {}, returns.privateKey)).status, "not_sent");
  assert.equal(f.broker.execute({ ...req, proof: `${req.proof}\n` }).status, "not_sent");
  assert.equal(f.broker.execute({ ...req, source: { ...source, question: "compare blue blue?" } }).status, "not_sent");
  assert.equal(f.broker.execute({ ...req, budget: { ...budget, outputBytes: 33 } }).status, "not_sent");
  assert.equal(f.broker.preview({ ...source, snapshot: source.snapshot.replace("blue", "green") }, budget), null);
  assert.equal(f.broker.preview({ ...source, question: "fixture-unknown" }, budget), null);
  assert.deepEqual(f.broker.receipts, []);
  assert.equal(f.lease.state?.usage.turnsAttempted, 0);
  f.revise(2);
  assert.equal(f.broker.execute(req).status, "not_sent");
});

test("policy, consent and grant validity are checked at admission, not cached at preview", () => {
  for (const drift of [(f: ReturnType<typeof setup>) => f.revise(2),
    (f: ReturnType<typeof setup>) => f.setConsent(3), (f: ReturnType<typeof setup>) => f.setNow(start + 60),
    (f: ReturnType<typeof setup>) => f.setNow(start - 1)]) {
    const f = setup(), req = command(f.broker.preview(source, budget)!, { expiresAtMs: start + 60 });
    drift(f);
    assert.equal(f.broker.execute(req).status, "not_sent");
    assert.deepEqual(f.broker.receipts, []);
    assert.equal(f.lease.state?.usage.turnsAttempted, 0);
  }
});

test("clock advance at the dispatch edge does not spend or send a newly expired grant", () => {
  const f = setup(), req = command(f.broker.preview(source, budget)!, { expiresAtMs: start + 1 });
  let reads = 0;
  f.setClock(() => start + reads++);
  assert.deepEqual(f.broker.execute(req), { status: "not_sent" });
  assert.deepEqual(f.broker.receipts, []);
  assert.equal(f.lease.state?.usage.turnsAttempted, 0);
});

test("fresh grants are single-use within and across executor instances; attempts are bounded", () => {
  const f = dispatch(), duplicate = setup();
  assert.equal(duplicate.broker.execute(f.req).status, "not_sent");
  const first = resultGrant(f.preview);
  assert.equal(f.broker.useResult(first.grant, first.proof).status, "result_used");
  const next = f.broker.preview(source, budget)!;
  assert.equal(next.round, 2);
  for (const change of [{ grantId: f.req.grant.grantId }, { egressDecisionId: f.req.grant.egressDecisionId }]) {
    assert.equal(f.broker.execute(command(next, change)).status, "not_sent");
  }
  const second = dispatch(f);
  assert.notEqual(second.preview.dispatchDigest, f.preview.dispatchDigest);
  const approved = resultGrant(second.preview);
  assert.equal(f.broker.useResult(approved.grant, approved.proof).status, "result_used");
  assert.equal(f.lease.state?.state, "exhausted");
  assert.equal(f.broker.preview(source, budget), null);
  assert.equal(f.broker.execute(f.req).status, "not_sent");
});

test("bad or missing return authority discards the result without derivatives or disclosure", () => {
  for (const make of [
    (p: FixtureReturnPreview) => resultGrant(p, {}, egress.privateKey),
    (p: FixtureReturnPreview) => resultGrant(p, { output: exact("fixture review: green circle") }),
    (p: FixtureReturnPreview) => resultGrant(p, { dispatchDigest: exact("different turn").sha256 }),
    (p: FixtureReturnPreview) => resultGrant(p, { resultDecisionId: p.egressDecisionId }),
    (p: FixtureReturnPreview) => resultGrant(p, { grantId: "fx-egress-1" }),
    (p: FixtureReturnPreview) => resultGrant(p, { expiresAtMs: start }),
    (p: FixtureReturnPreview) => ({ ...resultGrant(p), grant: { ...resultGrant(p).grant, route: "cloud_return" } }),
    () => ({ grant: null, proof: null }),
  ]) {
    const f = dispatch(), denied = make(f.preview);
    assert.deepEqual(f.broker.useResult(denied.grant, denied.proof), { status: "result_discarded" });
    const good = resultGrant(f.preview);
    assert.deepEqual(f.broker.useResult(good.grant, good.proof), { status: "result_discarded" });
    assert.deepEqual(f.broker.receipts, [{ status: "sent", round: 1 }, { status: "result_discarded", round: 1 }]);
    assert.equal(f.lease.state?.usage.turnsAttempted, 1);
  }
});

test("return rechecks current scope, consent, signed policy and elapsed bound", () => {
  for (const drift of [(f: ReturnType<typeof dispatch>) => f.forgetOrigin(),
    (f: ReturnType<typeof dispatch>) => f.setConsent(3), (f: ReturnType<typeof dispatch>) => f.revise(2),
    (f: ReturnType<typeof dispatch>) => f.setNow(start + budget.runtimeMs + 1)]) {
    const f = dispatch(), good = resultGrant(f.preview);
    drift(f);
    assert.deepEqual(f.broker.useResult(good.grant, good.proof), { status: "result_discarded" });
    assert.equal(f.lease.state?.state, "invalidated");
  }
});

test("unconfirmed dispatch is charged and terminal; never auto-retry or infer not sent", () => {
  const f = setup({ scenario: "dispatch_unknown" });
  const req = command(f.broker.preview(source, budget)!);
  assert.deepEqual(f.broker.execute(req), { status: "dispatch_unknown", round: 1 });
  assert.deepEqual(f.broker.receipts, [{ status: "dispatch_unknown", round: 1 }]);
  assert.equal(f.lease.state?.usage.inputBytes, budget.inputBytes);
  assert.equal(f.lease.state?.state, "invalidated");
  assert.equal(f.broker.execute(req).status, "not_sent");
  assert.equal(f.broker.preview(source, budget), null);
  assert.deepEqual(f.broker.receipts, [{ status: "dispatch_unknown", round: 1 }]);
});

test("unexpected tool requests and excess output stop local review; STOP never claims scope isolation", () => {
  for (const [f, b] of [[setup({ scenario: "tool_request" }), budget], [setup(), { ...budget, outputBytes: 1 }]] as const) {
    const req = command(f.broker.preview(source, b)!);
    assert.deepEqual(f.broker.execute(req), { status: "result_discarded", dispatch: "sent", round: 1 });
    assert.equal(f.lease.state?.state, "invalidated");
    assert.deepEqual(f.broker.stop(), { localDispatch: "blocked", wholeScope: "unverified" });
  }
  const f = dispatch();
  assert.deepEqual(f.broker.stop(), { localDispatch: "blocked", wholeScope: "unverified" });
  assert.equal(f.lease.state?.state, "revoked");
  const good = resultGrant(f.preview);
  assert.equal(f.broker.useResult(good.grant, good.proof).status, "result_discarded");
  assert.equal(f.broker.execute(f.req).status, "not_sent");
  assert.deepEqual(f.broker.receipts, [{ status: "sent", round: 1 }, { status: "result_discarded", round: 1 }]);
});
