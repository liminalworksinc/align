import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { fixtureEgressStatement, fixtureReturnStatement, readReturnGrant,
  type FixtureReturnGrant } from "../../../src/supervision/broker/fixture-grants.ts";
import { FIXTURE_DESTINATION, FixtureReviewExecutor } from "../../../src/supervision/broker/fixture-review-executor.ts";
import { createFixtureDecisionDisplay, prepareFixtureDecision,
  type FixtureChallengeInput } from "../../../src/supervision/confirm/fixture-statement.ts";
import { createFixtureConversationAdapter,
  type FixtureConversationCore } from "../../../src/supervision/harness/fixture-conversation.ts";
import { FixtureReviewLease } from "../../../src/supervision/lease/fixture-review.ts";
import { FixturePolicyRevisions, fixturePolicyDigest, fixturePolicyStatement } from "../../../src/supervision/policy/fixture-revisions.ts";
import { canonicalizeFixedFixture } from "../../../src/supervision/redaction/fixed-fixture.ts";
import type { ConfirmChallenge, ProviderGrant, ReviewBinding } from "../../../src/supervision/types/harness-v3-contract.ts";
import { createFixtureConfirmationAuthority } from "../confirm-authority.ts";

export const scenarios = ["review", "cloud_return", "held_handoff", "delivered_handoff"] as const;
export type Scenario = typeof scenarios[number];
export const controls = ["approve_review", "cancel_review", "stage_exact_turn", "drift", "observe"] as const;
export type Control = typeof controls[number];

const exact = (text: string) => ({ byteLength: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") });
const snapshot = "blue square green circle example café 🟦 [fixture-private:stdio-marker]";
const actor = { personId: "fx-author", deviceId: "fx-device", workspaceId: "fx-workspace" };
const binding: ReviewBinding = {
  actor, originHarnessId: "fx-origin", originSessionId: "fx-origin-session", originEpochId: "fx-origin-epoch",
  executorId: "fx-reviewer", targetThreadId: "fx-stdio-thread", targetEpochId: "fx-target-epoch", workstreamId: "fx-workstream",
  attemptId: "fx-attempt", parentAttemptId: null, repositoryId: "fx-repo", worktreeId: "fx-tree",
  checkoutRevision: exact("fixture checkout").sha256, snapshotId: "fx-snapshot", snapshotBytes: exact(snapshot), purposeId: "fx-review",
};
const prompts = { initial: "compare blue green?", returning_reader: "compare circle square?", next_action: "compare color shape?" };
type Question = keyof typeof prompts;
const questions: readonly Question[] = ["initial", "returning_reader", "next_action"];
const now = 1_000;
const leaseId = "fx-stdio-lease";
const consentSequence = 2;

/** No fixture input, key, decision, handler or authority is selected by MCP. */
export function createStdioReviewFixture(scenario: Scenario) {
  const limits = { expiresAtMs: now + 100, maxTurns: 2, maxInputBytes: 1_024, maxOutputBytes: 96, maxRuntimeMs: 30, maxResourceUnits: 6 };
  let origin = binding;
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
  const challenge: FixtureChallengeInput = { mode: "fixture_only", challengeId: "fx-stdio-review-decision", nonce: "fx-stdio-review-nonce",
    verifierAudience: "fx-stdio-review-audience", actor, policy, consentSequence, issuedAtMs: now, expiresAtMs: now + 25,
    scope: { action: "review_lease", binding, capability: "read_only_no_tools", limits, proposedProvider: FIXTURE_DESTINATION } };
  const review: ConfirmChallenge = { ...challenge, display: createFixtureDecisionDisplay(challenge) };
  const lease = new FixtureReviewLease({ policies, verifierAudience: review.verifierAudience, consume: confirmation.consume,
    observe: () => ({ binding: origin, capability: "read_only_no_tools", proposedProvider: FIXTURE_DESTINATION, consentSequence }) });
  const broker = new FixtureReviewExecutor({ mode: "fixture_only", lease, policies, egressIssuer, returnIssuer, nowMs: () => now });

  let coreCalls = 0;
  let requested = false;
  let localUses = 0;
  let stop: ReturnType<typeof broker.stop> | undefined;
  let staged: { question: Question; grant: ProviderGrant; proof: string } | undefined;
  const ids = new Set<string>();
  const inputs = new Set<string>();
  const dispatches = new Set<string>();
  // Models only fixed handoff status; does not touch the relay, a server or a queue.
  let handoff = scenario === "held_handoff" ? "held" : scenario === "delivered_handoff" ? "delivered" : "unknown";
  let paused = false;
  let heldRequests = 0;

  function fixtureInput(question: Question) {
    const source = { format: "fixed_fixture_text_v1", instruction: "fixture review text only.", snapshot, question: prompts[question] };
    const canonical = canonicalizeFixedFixture(source);
    assert.equal(canonical.status, "canonical");
    const budget = { inputBytes: canonical.exactBytes.byteLength, outputBytes: 32, runtimeMs: 10, resourceUnits: 2 };
    return { source, canonical, budget };
  }

  function stageExactTurn() {
    const question = questions[lease.state?.usage.turnsAttempted ?? 0];
    if (!question || staged || lease.state?.state !== "active") return false;
    const { source, canonical, budget } = fixtureInput(question);
    const preview = broker.preview(source, budget);
    if (!preview) return false;
    assert.deepEqual(preview.input, canonical.exactBytes);
    assert.notDeepEqual(preview.input, exact(JSON.stringify(source)));
    const round = preview.round;
    const grant: ProviderGrant = { mode: "fixture_only", grantId: `fx-stdio-egress-grant-${round}`,
      egressDecisionId: `fx-stdio-egress-decision-${round}`, issuerId: egressIssuer.issuerId, leaseId, binding: preview.binding,
      round, input: preview.input, destination: preview.destination, policy: preview.policy, consentSequence,
      issuedAtMs: now, expiresAtMs: now + 25, state: "issued" };
    staged = { question, grant, proof: sign(null, fixtureEgressStatement(grant, preview), egressKeys.privateKey).toString("hex") };
    ids.add(grant.grantId).add(grant.egressDecisionId);
    inputs.add(grant.input.sha256);
    return true;
  }

  const runTurn: FixtureConversationCore["runTurn"] = ({ question, turn }) => {
    if (lease.state?.state === "prepared") return "confirmation_required";
    if (!lease.resume(now)) return "scope_unavailable";
    if (!staged || staged.question !== question || staged.grant.round !== turn) return "confirmation_required";
    const { source, budget } = fixtureInput(question);
    const { grant, proof } = staged;
    staged = undefined;
    const result = broker.execute({ source, budget, grant, proof });
    if (result.status !== "awaiting_return") return result.status;
    dispatches.add(result.preview.dispatchDigest);
    const local: FixtureReturnGrant = { mode: "fixture_only", grantId: `fx-stdio-return-grant-${turn}`,
      resultDecisionId: `fx-stdio-return-decision-${turn}`, issuerId: returnIssuer.issuerId, route: result.preview.route,
      dispatchDigest: result.preview.dispatchDigest, output: result.preview.output, issuedAtMs: now, expiresAtMs: now + 25 };
    const localProof = sign(null, fixtureReturnStatement(local), returnKeys.privateKey).toString("hex");
    const candidate = scenario === "cloud_return" ? { ...local, route: "cloud_return" } : local;
    if (scenario === "cloud_return") assert.equal(readReturnGrant(candidate), null);
    const used = broker.useResult(candidate, localProof);
    // A denied return is terminal too; a local retry must not recover it.
    assert.deepEqual(broker.useResult(local, localProof), { status: "result_discarded" });
    if (used.status === "result_used") {
      ids.add(local.grantId).add(local.resultDecisionId);
      localUses++;
    }
    return used.status;
  };

  let failure: { error: unknown } | undefined;
  const core: FixtureConversationCore = {
    prepare() { coreCalls++; return lease.prepare(leaseId, review, now) ? "prepared" : "unavailable"; },
    requestConfirmation(target) {
      coreCalls++;
      if (target === "held_handoff") {
        if (paused || handoff !== "held") return "unavailable";
        heldRequests++;
        return "requested";
      }
      requested = lease.state?.state === "prepared" && !!prepareFixtureDecision(review);
      return requested ? "requested" : "unavailable";
    },
    runTurn(input) {
      coreCalls++;
      try { return runTurn(input); } catch (error) { failure = { error }; throw error; }
    },
    endReview() { coreCalls++; staged = undefined; stop = broker.stop(); return "ended"; },
    pauseHandoffs() {
      coreCalls++;
      staged = undefined;
      broker.stop();
      paused = true;
      return handoff === "unknown" ? "unknown" : "paused";
    },
    resumeHandoffs() {
      coreCalls++;
      if (handoff === "unknown") return "unknown";
      paused = false;
      return "resumed";
    },
    withdrawHandoff() {
      coreCalls++;
      if (handoff === "withdrawn") return "withdrawn";
      if (handoff === "delivered") return "too_late";
      if (handoff !== "held") return "unknown";
      handoff = "withdrawn";
      return "withdrawn";
    },
  };
  const adapter = createFixtureConversationAdapter({ optIn: true, core })!;
  return {
    listTools: adapter.listTools,
    async callTool(name: unknown, args: unknown) {
      const result = await adapter.callTool(name, args);
      if (failure) throw failure.error;
      const wire = JSON.stringify(result);
      for (const internal of [snapshot, "fixture-private", "fixture review: blue square", binding.targetThreadId, review.challengeId,
        review.nonce, leaseId, ...ids, ...inputs, ...dispatches]) assert.ok(!wire.includes(internal), "Internal fixture data must not cross the MCP port");
      return result;
    },
    // Invoked exclusively over the private test-runner IPC channel, never tools/call or a notification.
    control(command: Control) {
      switch (command) {
        case "approve_review":
        case "cancel_review": {
          if (!requested || lease.state?.state !== "prepared") return false;
          const attestation = confirmation.decide(review, command === "approve_review" ? "approve" : "cancel", now);
          const activated = lease.activate(attestation, now);
          assert.equal(lease.activate(attestation, now), false);
          return activated;
        }
        case "stage_exact_turn": return stageExactTurn();
        case "drift": origin = { ...binding, checkoutRevision: exact("changed fixture revision").sha256 }; return true;
        case "observe": return { coreCalls, requested, localUses, leaseState: lease.state?.state ?? null, attempted: lease.state?.usage.turnsAttempted ?? 0,
          distinctIds: ids.size, distinctInputs: inputs.size, distinctDispatches: dispatches.size, receipts: broker.receipts,
          handoff, heldRequests, stop: stop ?? null };
      }
    },
  };
}

export type FixtureCallResult = Awaited<ReturnType<ReturnType<typeof createStdioReviewFixture>["callTool"]>>;
export type Observation = Exclude<ReturnType<ReturnType<typeof createStdioReviewFixture>["control"]>, boolean>;
