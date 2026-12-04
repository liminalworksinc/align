import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { fixtureEgressStatement, fixtureReturnStatement, type FixtureDispatchPreview, type FixtureReturnGrant } from "../../src/supervision/broker/fixture-grants.ts";
import { FIXTURE_DESTINATION, FixtureReviewExecutor } from "../../src/supervision/broker/fixture-review-executor.ts";
import { createFixtureDecisionDisplay, prepareFixtureDecision, type FixtureChallengeInput } from "../../src/supervision/confirm/fixture-statement.ts";
import { createFixtureConversationAdapter, type FixtureConversationCore } from "../../src/supervision/harness/fixture-conversation.ts";
import { LOCAL_FALLBACK, REVIEW_EXAMPLE, WEB_EXAMPLE } from "../../src/supervision/harness/fixture-examples.ts";
import { FixtureReviewLease } from "../../src/supervision/lease/fixture-review.ts";
import { FixturePolicyRevisions, fixturePolicyDigest, fixturePolicyStatement } from "../../src/supervision/policy/fixture-revisions.ts";
import { canonicalizeFixedFixture } from "../../src/supervision/redaction/fixed-fixture.ts";
import type { ConfirmChallenge, ProviderGrant, ReviewBinding } from "../../src/supervision/types/harness-v3-contract.ts";
import { createFixtureConfirmationAuthority } from "./confirm-authority.ts";

const exact = (text: string) => ({ byteLength: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") });
const snapshot = "blue square green circle example café 🟦 [fixture-private:marker]";
const actor = { personId: "fx-author", deviceId: "fx-device", workspaceId: "fx-workspace" };
const binding: ReviewBinding = {
  actor, originHarnessId: "fx-origin", originSessionId: "fx-origin-session", originEpochId: "fx-origin-epoch",
  executorId: "fx-reviewer", targetThreadId: "fx-thread", targetEpochId: "fx-target-epoch", workstreamId: "fx-workstream",
  attemptId: "fx-attempt", parentAttemptId: null, repositoryId: "fx-repo", worktreeId: "fx-tree",
  checkoutRevision: exact("fixture checkout").sha256, snapshotId: "fx-snapshot", snapshotBytes: exact(snapshot), purposeId: "fx-review",
};
const questions = { initial: "compare blue green?", returning_reader: "compare circle square?", next_action: "compare color shape?" };
const tool = "align_fixture_conversation";

/** Test composition only: keys, clock, selection, decisions and local result sink never cross the harness port. */
function setup(options: { maxTurns?: number; stopReturnAt?: number; scenario?: "dispatch_unknown" } = {}) {
  const now = 1_000;
  const leaseId = "fx-lease";
  const limits = { expiresAtMs: now + 100, maxTurns: options.maxTurns ?? 3, maxInputBytes: 1_024,
    maxOutputBytes: 96, maxRuntimeMs: 30, maxResourceUnits: 6 };
  const consentSequence = 2;
  let origin: ReviewBinding | null = binding;
  const policyKeys = generateKeyPairSync("ed25519"), egressKeys = generateKeyPairSync("ed25519"), returnKeys = generateKeyPairSync("ed25519");
  const policyIssuer = { issuerId: "fx-policy-issuer", publicKey: policyKeys.publicKey };
  const egressIssuer = { issuerId: "fx-egress-issuer", publicKey: egressKeys.publicKey };
  const returnIssuer = { issuerId: "fx-return-issuer", publicKey: returnKeys.publicKey };
  const policies = new FixturePolicyRevisions({ ...policyIssuer, workspaceId: actor.workspaceId });
  const rules = { proposedProvider: FIXTURE_DESTINATION, ceiling: { maxLeaseTtlMs: 200, maxTurns: limits.maxTurns,
    maxInputBytes: limits.maxInputBytes, maxOutputBytes: limits.maxOutputBytes, maxRuntimeMs: limits.maxRuntimeMs, maxResourceUnits: limits.maxResourceUnits } };
  const policy = { workspaceId: actor.workspaceId, revision: 1, policyDigest: fixturePolicyDigest(rules) };
  const revision = { ...policy, issuerId: policyIssuer.issuerId, activatedAtMs: now };
  assert.equal(policies.activate({ ...revision, fixtureProof: sign(null, fixturePolicyStatement(revision), policyKeys.privateKey).toString("hex") }, rules, now), true);

  const confirmation = createFixtureConfirmationAuthority();
  const challenge = (action: ConfirmChallenge["scope"], id: string, audience: string): ConfirmChallenge => {
    const input: FixtureChallengeInput = { mode: "fixture_only", challengeId: id, nonce: `${id}-nonce`, verifierAudience: audience,
      actor, policy, consentSequence, issuedAtMs: now, expiresAtMs: now + 25, scope: action };
    return { ...input, display: createFixtureDecisionDisplay(input) };
  };
  const review = challenge({ action: "review_lease", binding, capability: "read_only_no_tools", limits,
    proposedProvider: FIXTURE_DESTINATION }, "fx-local-decision", "fx-local-review");
  const egress = challenge({ action: "review_egress", binding, leaseId, provider: FIXTURE_DESTINATION, limits,
    inputClassId: "fx-generated-text" }, "fx-egress-decision", "fx-egress-review");
  const lease = new FixtureReviewLease({ policies, verifierAudience: review.verifierAudience, consume: confirmation.consume,
    observe: () => origin && ({ binding: origin, capability: "read_only_no_tools", proposedProvider: FIXTURE_DESTINATION, consentSequence }) });
  const broker = new FixtureReviewExecutor({ mode: "fixture_only", lease, policies, egressIssuer, returnIssuer,
    nowMs: () => now, scenario: options.scenario });
  let requested = false;
  let egressApproved = false;
  let coreCalls = 0;
  const ids: string[] = [];
  const bytes: string[] = [];
  const localResults: string[] = [];
  let previous: { grant: ProviderGrant; proof: string } | undefined;
  let stop: ReturnType<typeof broker.stop> | undefined;
  function issue(preview: FixtureDispatchPreview) {
    assert.ok(egressApproved && preview.leaseId === leaseId && preview.round <= limits.maxTurns);
    assert.deepEqual(preview.binding, binding);
    assert.deepEqual(preview.destination, FIXTURE_DESTINATION);
    assert.deepEqual(preview.policy, policy);
    assert.equal(preview.consentSequence, consentSequence);
    const grant: ProviderGrant = { mode: "fixture_only", grantId: `fx-egress-grant-${preview.round}`,
      issuerId: egressIssuer.issuerId, egressDecisionId: `fx-byte-decision-${preview.round}`, leaseId, binding: preview.binding,
      round: preview.round, input: preview.input, destination: preview.destination, policy: preview.policy,
      consentSequence: preview.consentSequence, issuedAtMs: now, expiresAtMs: now + 25, state: "issued" };
    ids.push(grant.grantId, grant.egressDecisionId);
    return { grant, proof: sign(null, fixtureEgressStatement(grant, preview), egressKeys.privateKey).toString("hex") };
  }
  let coreFailure: { error: unknown } | undefined;
  const runTurn: FixtureConversationCore["runTurn"] = ({ question, turn }) => {
    if (lease.state?.state === "prepared" || (lease.state?.state === "active" && !egressApproved)) return "confirmation_required";
    if (!lease.resume(now)) return "scope_unavailable";
    const source = { format: "fixed_fixture_text_v1", instruction: "fixture review text only.", snapshot, question: questions[question] };
    const canonical = canonicalizeFixedFixture(source);
    assert.equal(canonical.status, "canonical");
    const budget = { inputBytes: canonical.exactBytes.byteLength, outputBytes: 32, runtimeMs: 10, resourceUnits: 2 };
    const preview = broker.preview(source, budget);
    assert.ok(preview && preview.round === turn);
    assert.deepEqual(preview.input, canonical.exactBytes);
    assert.notDeepEqual(preview.input, exact(JSON.stringify(source)));
    if (previous) assert.deepEqual(broker.execute({ source, budget, ...previous }), { status: "not_sent" });
    const command = issue(preview);
    bytes.push(preview.input.sha256);
    previous = command;
    const sent = broker.execute({ source, budget, ...command });
    if (sent.status !== "awaiting_return") return sent.status;
    assert.equal(sent.preview.route, "local_same_origin");
    // Simulated local decision channel, separate from outbound dispatch and completely outside the harness.
    const grant: FixtureReturnGrant = { mode: "fixture_only", grantId: `fx-return-grant-${turn}`,
      resultDecisionId: `fx-result-decision-${turn}`, issuerId: returnIssuer.issuerId, route: sent.preview.route,
      dispatchDigest: sent.preview.dispatchDigest, output: sent.preview.output, issuedAtMs: now, expiresAtMs: now + 25 };
    const proof = sign(null, fixtureReturnStatement(grant),
      options.stopReturnAt === turn ? egressKeys.privateKey : returnKeys.privateKey).toString("hex");
    const result = broker.useResult(grant, proof);
    assert.deepEqual(broker.useResult(grant, proof), { status: "result_discarded" });
    if (result.status === "result_used") localResults.push(result.result);
    return result.status;
  };
  const core: FixtureConversationCore = {
    prepare() { coreCalls++; return lease.prepare(leaseId, review, now) ? "prepared" : "unavailable"; },
    requestConfirmation(target) { requested = target === "review" && lease.state?.state === "prepared"; return requested ? "requested" : "unavailable"; },
    runTurn(input) {
      try { return runTurn(input); }
      catch (error) { coreFailure = { error }; throw error; }
    },
    endReview() { stop = broker.stop(); return "ended"; },
    pauseHandoffs() { return "unknown"; },
    resumeHandoffs() { return "unknown"; },
    withdrawHandoff() { return "unknown"; },
  };
  assert.equal(createFixtureConversationAdapter({ core }), undefined);
  const harness = createFixtureConversationAdapter({ optIn: true, core })!;
  const transcript: string[] = [];
  async function call(action: string, argument: object = {}) {
    const result = await harness.callTool(tool, { action, ...argument });
    if (coreFailure) throw coreFailure.error; // Preserve fixture assertion diagnostics outside the harness port.
    transcript.push(result.structuredContent.status);
    const projected = JSON.stringify(result);
    for (const unavailable of [snapshot, "fixture-private", "fixture review: blue square", binding.targetThreadId, review.challengeId,
      egress.challengeId, ...ids, ...bytes]) assert.ok(!projected.includes(unavailable));
    return result.structuredContent;
  }
  return { broker, lease, call, transcript, ids, bytes, localResults, getCoreCalls: () => coreCalls, getStop: () => stop,
    drift: () => { origin = { ...binding, checkoutRevision: exact("different revision").sha256 }; },
    decideReview(decision: "approve" | "cancel" = "approve") {
      assert.ok(requested && prepareFixtureDecision(review)?.text.includes("does not permit sending"));
      const a = confirmation.decide(review, decision, now);
      const activated = lease.activate(a, now);
      assert.equal(lease.activate(a, now), false);
      return activated;
    },
    decideEgress() {
      assert.equal(lease.state?.state, "active");
      assert.ok(prepareFixtureDecision(egress)?.text.includes("fresh exact-byte grant"));
      const ctx = { expected: egress, actor, policy, consentSequence, verifierAudience: egress.verifierAudience, nowMs: now };
      const a = confirmation.decide(egress, "approve", now);
      egressApproved = confirmation.consume(a, ctx)?.status === "fixture_approved";
      assert.equal(confirmation.consume(a, ctx), null);
      return egressApproved;
    },
  };
}

async function prepare(f: ReturnType<typeof setup>) {
  assert.equal((await f.call("prepare", { example: REVIEW_EXAMPLE })).status, "prepared");
  assert.equal(f.broker.receipts.length, 0);
  assert.equal((await f.call("request_confirmation")).status, "confirmation_requested");
}

test("A: no Goal, separate fixture decisions, fresh exact grants, local-only returns and cap", async () => {
  const f = setup({ maxTurns: 2 }); // lower independent lease limit than the adapter's three-turn limit
  await prepare(f);
  assert.equal((await f.call("start_review")).status, "confirmation_required");
  assert.equal((await f.call("start_review", { approve: true })).status, "invalid_request");
  assert.equal(f.decideReview(), true);
  assert.equal((await f.call("start_review")).status, "confirmation_required");
  assert.equal(f.broker.receipts.length, 0);
  assert.equal(f.decideEgress(), true);
  assert.equal((await f.call("start_review")).status, "result_used");
  assert.equal((await f.call("follow_up", { question: "returning_reader" })).status, "result_used");
  assert.equal(f.localResults.length, 2);
  assert.equal(new Set(f.bytes).size, 2);
  assert.equal(new Set(f.ids).size, 4);
  assert.equal(f.lease.state?.state, "exhausted");
  assert.equal((await f.call("follow_up", { question: "next_action" })).status, "scope_unavailable");
  const observed = await f.call("receipt");
  assert.equal(observed.receipt?.turn, 2);
  assert.equal(observed.receipt?.dispatch, "simulated_send");
  assert.deepEqual(f.broker.receipts.map(x => [x.status, x.round]), [["sent", 1], ["result_used", 1], ["sent", 2], ["result_used", 2]]);
  assert.deepEqual(f.transcript, ["prepared", "confirmation_requested", "confirmation_required", "invalid_request", "confirmation_required",
    "result_used", "result_used", "scope_unavailable", "receipt"]);
});

test("B: Claude Web refusal never reaches the core or attaches content", async () => {
  const f = setup();
  assert.equal((await f.call("prepare", { example: WEB_EXAMPLE })).status, "unverified_origin");
  assert.equal((await f.call("receipt")).status, "no_receipt");
  assert.equal(f.getCoreCalls(), 0);
  assert.equal(f.lease.state, null);
  assert.equal(f.broker.receipts.length, 0);
});

test("E: cancel and revision drift do not authorize a dispatch or silent rebind", async () => {
  const cancelled = setup();
  await prepare(cancelled);
  assert.equal(cancelled.decideReview("cancel"), false);
  assert.equal((await cancelled.call("start_review")).status, "confirmation_required");
  assert.deepEqual(cancelled.broker.receipts, []);
  const stale = setup();
  await prepare(stale);
  assert.equal(stale.decideReview() && stale.decideEgress(), true);
  stale.drift();
  assert.equal((await stale.call("start_review")).status, "scope_unavailable");
  assert.deepEqual(stale.broker.receipts, []);
});

test("E: a sent result needs its own issuer; withheld text never supplies fallback", async () => {
  const f = setup({ stopReturnAt: 1 });
  await prepare(f);
  assert.equal(f.decideReview() && f.decideEgress(), true);
  const blocked = await f.call("start_review");
  assert.equal(blocked.status, "result_discarded");
  assert.equal(blocked.localFallback, LOCAL_FALLBACK);
  assert.deepEqual(f.localResults, []);
  assert.deepEqual(f.broker.receipts.map(x => x.status), ["sent", "result_discarded"]);
  assert.equal((await f.call("follow_up", { question: "returning_reader" })).status, "review_unavailable");
  assert.match((await f.call("end_review")).message, /Runtime stop is not verified/);
  assert.equal(f.getStop()?.wholeScope, "unverified");
});

test("E: unknown dispatch is not no-send and the harness does not retry", async () => {
  const f = setup({ scenario: "dispatch_unknown" });
  await prepare(f);
  assert.equal(f.decideReview() && f.decideEgress(), true);
  assert.equal((await f.call("start_review")).status, "dispatch_unknown");
  assert.equal((await f.call("receipt")).receipt?.dispatch, "unknown");
  assert.equal((await f.call("start_review")).status, "review_unavailable");
  assert.deepEqual(f.broker.receipts, [{ status: "dispatch_unknown", round: 1 }]);
  assert.equal(f.lease.state?.usage.turnsAttempted, 1);
});
