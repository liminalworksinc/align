import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { FixtureReviewLease, type FixtureReviewObservation } from "../../src/supervision/lease/fixture-review.ts";
import { FixturePolicyRevisions, fixturePolicyDigest, fixturePolicyStatement, readFixturePolicyRules } from "../../src/supervision/policy/fixture-revisions.ts";
import type { ConfirmAttestation, ConfirmChallenge, PolicyBinding, PolicyRevision, ReviewBinding } from "../../src/supervision/types/harness-v3-contract.ts";

const now = 1_000;
const actor = { personId: "fx-person", deviceId: "fx-device", workspaceId: "fx-workspace" };
const provider = { providerId: "fx-provider", endpointId: "fx-endpoint", accountId: "fx-account", retentionRevision: "fx-retention" };
const budget = { inputBytes: 12, outputBytes: 10, runtimeMs: 10, resourceUnits: 3 };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const snapshot = "blue circle.";
const binding: ReviewBinding = { actor, originHarnessId: "fx-origin", originSessionId: "fx-session", originEpochId: "fx-origin-epoch",
  executorId: "fx-executor", targetThreadId: "fx-thread", targetEpochId: "fx-target-epoch", workstreamId: "fx-workstream",
  attemptId: "fx-attempt", parentAttemptId: "fx-parent", repositoryId: "fx-repo", worktreeId: "fx-worktree",
  checkoutRevision: digest("fixture checkout"), snapshotId: "fx-snapshot",
  snapshotBytes: { sha256: digest(snapshot), byteLength: Buffer.byteLength(snapshot) }, purposeId: "fx-purpose" };

function authority() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const issuerId = "fx-policy-signer";
  const rules = readFixturePolicyRules({ proposedProvider: provider, ceiling: { maxResourceUnits: 10, maxLeaseTtlMs: 500,
    maxTurns: 3, maxInputBytes: 36, maxOutputBytes: 30, maxRuntimeMs: 60 } })!;
  function revision(value = 1, change: Partial<Omit<PolicyRevision, "fixtureProof">> = {}): PolicyRevision {
    const payload = { workspaceId: actor.workspaceId, revision: value, policyDigest: fixturePolicyDigest(rules), activatedAtMs: now,
      issuerId, ...change };
    return { ...payload, fixtureProof: sign(null, fixturePolicyStatement(payload), privateKey).toString("hex") };
  }
  const policies = new FixturePolicyRevisions({ issuerId, publicKey, workspaceId: actor.workspaceId });
  return { policies, rules, revision };
}

function setup(options: { maxTurns?: number; maxInputBytes?: number; maxOutputBytes?: number; maxRuntimeMs?: number;
  maxResourceUnits?: number; expiresAtMs?: number } = {}) {
  const auth = authority();
  assert.equal(auth.policies.activate(auth.revision(), auth.rules, now), true);
  const { workspaceId, revision, policyDigest } = auth.policies.current!.revision;
  const policy: PolicyBinding = { workspaceId, revision, policyDigest };
  const challenge = { mode: "fixture_only", challengeId: "fx-challenge", nonce: "fixture-nonce", verifierAudience: "fx-display",
    policy, actor, consentSequence: 2, issuedAtMs: now, expiresAtMs: now + 25,
    display: { from: "Example device", to: "Example reviewer", scope: "One fixture snapshot", limits: "Fixed fixture limits",
      whatHappensNext: "Local review only", destinationAndRetention: "No egress authorized" },
    scope: { action: "review_lease", capability: "read_only_no_tools", binding, proposedProvider: provider,
      limits: { expiresAtMs: now + 100, maxTurns: 3, maxInputBytes: 36, maxOutputBytes: 30, maxRuntimeMs: 50,
        maxResourceUnits: 10, ...options } } } as const satisfies ConfirmChallenge;
  const approval: ConfirmAttestation = Object.freeze({ mode: "fixture_only", challengeId: "fx-challenge", nonce: "fixture-nonce",
    verifierAudience: "fx-display", statementDigest: digest("unit seam"), actor, decision: "approve", decidedAtMs: now + 1,
    signerId: "fx-confirm-signer", fixtureProof: "test seam only" });
  let observation: FixtureReviewObservation | null = { binding, capability: "read_only_no_tools", proposedProvider: provider, consentSequence: 2 };
  let consumed = 0;
  const makeLease = () => new FixtureReviewLease({ policies: auth.policies, verifierAudience: "fx-display", observe: () => observation,
    // Unit seam only: proof, statement canonicalization and replay belong to the separate confirmation fixture.
    consume: (proof, ctx) => proof === approval && !consumed && assertDecisionContext(ctx.expected)
      ? (++consumed, { status: "fixture_approved", challengeId: ctx.expected.challengeId }) : null });
  function assertDecisionContext(expected: ConfirmChallenge) {
    assert.deepEqual(JSON.parse(JSON.stringify(expected)), challenge);
    return true;
  }
  const lease = makeLease();
  function activate() {
    assert.equal(lease.prepare("fx-lease", challenge, now)?.state, "prepared");
    assert.equal(lease.activate(approval, now + 1), true);
  }
  return { ...auth, lease, makeLease, challenge, approval, activate, consumed: () => consumed,
    observe: () => observation!, setObservation: (v: FixtureReviewObservation | null) => { observation = v; } };
}

const complete = { status: "completed", measured: budget } as const;

test("only an activated authenticated revision with exact rules, issuer, workspace and time is current", () => {
  const { policies, rules, revision } = authority();
  const signed = revision();
  const currentRevision = () => policies.current?.revision.revision;
  assert.equal(currentRevision(), undefined);
  assert.equal(policies.activate(signed, { ...rules, proposedProvider: null }, now), false);
  assert.equal(policies.activate({ ...signed, fixtureProof: "" }, rules, now), false);
  assert.equal(policies.activate({ ...signed, fixtureProof: `${signed.fixtureProof}\n` }, rules, now), false);
  assert.equal(policies.activate(authority().revision(), rules, now), false);
  assert.equal(policies.activate({ ...signed, revision: 3 }, rules, now), false);
  assert.equal(policies.activate(revision(1, { issuerId: "fx-wrong-key" }), rules, now), false);
  assert.equal(policies.activate(revision(1, { workspaceId: null }), rules, now), false);
  assert.equal(policies.activate(revision(1, { activatedAtMs: now + 1 }), rules, now), false);
  assert.equal(policies.activate(signed, rules, now), true);
  assert.equal(policies.activate(revision(2), rules, now), true);
  assert.equal(policies.activate(signed, rules, now), false);
  assert.equal(policies.activate(revision(3, { activatedAtMs: now - 1 }), rules, now), false);
  assert.equal(currentRevision(), 2);
});

test("prepare is inert; only a current one-use decision activates this exact proposal", () => {
  const f = setup();
  assert.equal(f.lease.prepare("fx-lease", f.challenge, now)?.state, "prepared");
  assert.equal(f.lease.state?.approvalId, null);
  assert.equal(f.lease.beginTurn(budget, now), null);
  assert.equal(f.lease.activate({ ...f.approval, decision: "cancel" }, now + 1), false);
  assert.equal(f.lease.activate(f.approval, now + 1), true);
  assert.equal(f.lease.state?.approvalId, f.challenge.challengeId);
  assert.equal(f.lease.activate(f.approval, now + 1), false);
  const restarted = f.makeLease();
  assert.equal(restarted.resume(now + 1), false);
  assert.equal(restarted.prepare("fx-restart", f.challenge, now + 1)?.state, "prepared");
  assert.equal(restarted.activate(f.approval, now + 1), false);
  assert.equal(f.consumed(), 1);
});

test("challenge and current policy reject wrong purpose, expiry, ceilings, audience or consent", () => {
  const f = setup();
  const c = f.challenge;
  for (const change of [{ verifierAudience: "fx-other" }, { issuedAtMs: now + 1 }, { consentSequence: 3 },
    { policy: { ...c.policy, policyDigest: digest("other policy") } },
    { scope: { ...c.scope, capability: "tools" } }, { scope: { ...c.scope, limits: { ...c.scope.limits, maxTurns: 4 } } },
    { scope: { ...c.scope, binding: { ...binding, purposeId: "fx-other-purpose" } } },
    { scope: { ...c.scope, limits: { ...c.scope.limits, expiresAtMs: now + 501 } } }]) {
    assert.equal(f.lease.prepare("fx-lease", { ...c, ...change }, now), null);
  }
  assert.equal(f.lease.prepare("fx-lease", c, now)?.state, "prepared");
  assert.equal(f.lease.activate(f.approval, c.expiresAtMs), false);
  assert.equal(f.lease.state?.state, "expired");
  assert.equal(f.consumed(), 0);
});

test("all exact observed identity, checkout, staged bytes, session, lineage and destination changes invalidate", () => {
  const changes: Partial<ReviewBinding>[] = [ { actor: { ...actor, personId: "fx-other-person" } },
    { actor: { ...actor, deviceId: "fx-other-device" } }, { actor: { ...actor, workspaceId: null } },
    { originHarnessId: "fx-other-harness" }, { originSessionId: "fx-other-session" }, { originEpochId: "fx-other-origin-epoch" },
    { executorId: "fx-alternate-executor" }, { targetThreadId: "fx-other-thread" }, { targetEpochId: "fx-other-target-epoch" },
    { attemptId: "fx-other-attempt" }, { parentAttemptId: null }, { workstreamId: "fx-other-workstream" },
    { repositoryId: "fx-other-repo" }, { worktreeId: "fx-other-tree" }, { checkoutRevision: digest("other checkout") },
    { snapshotId: "fx-other-snapshot" }, { snapshotBytes: { ...binding.snapshotBytes, sha256: digest("other bytes") } },
    { snapshotBytes: { ...binding.snapshotBytes, byteLength: binding.snapshotBytes.byteLength + 1 } }, { purposeId: "fx-other-purpose" } ];
  for (const change of [ ...changes.map(change => ({ binding: { ...binding, ...change } })), { consentSequence: 3 },
    { capability: "tools" as never }, { proposedProvider: null },
    ...Object.keys(provider).map(key => ({ proposedProvider: { ...provider, [key]: "fx-changed" } })) ]) {
    const f = setup();
    f.activate();
    f.setObservation({ ...f.observe(), ...change });
    assert.equal(f.lease.resume(now + 2), false, JSON.stringify(change));
    assert.equal(f.lease.state?.state, "invalidated");
  }
});

test("activating a new signed revision invalidates prepared approvals and discards in-flight results", () => {
  const p = setup();
  assert.equal(p.lease.prepare("fx-lease", p.challenge, now)?.state, "prepared");
  assert.equal(p.policies.activate(p.revision(2, { activatedAtMs: now + 1 }), p.rules, now + 1), true);
  assert.equal(p.lease.activate(p.approval, now + 2), false);
  assert.equal(p.consumed(), 0);
  const f = setup();
  f.activate();
  assert.equal(f.lease.beginTurn(budget, now + 2), 1);
  assert.equal(f.policies.activate(f.revision(2, { activatedAtMs: now + 3 }), f.rules, now + 3), true);
  assert.equal(f.lease.settleTurn(1, complete, now + 4), false);
  assert.equal(f.lease.state?.state, "invalidated");
  assert.equal(f.lease.receipts.at(-1)?.status, "result_discarded");
  assert.equal(f.lease.receipts.at(-1)?.accounting, "unknown");
});

test("turn admission charges one bounded reservation, never permits overlap or credits failed work", () => {
  const f = setup();
  f.activate();
  assert.equal(f.lease.beginTurn({ ...budget, inputBytes: 11 }, now + 2), null);
  assert.equal(f.lease.beginTurn({ ...budget, outputBytes: 31 }, now + 2), null);
  assert.equal(f.lease.beginTurn({ ...budget, runtimeMs: Infinity }, now + 2), null);
  assert.equal(f.lease.beginTurn(budget, now + 2), 1);
  assert.equal(f.lease.beginTurn(budget, now + 2), null);
  assert.equal(f.lease.settleTurn(2, complete, now + 3), false);
  assert.equal(f.lease.settleTurn(1, { status: "failed" }, now + 4), false);
  assert.deepEqual(f.lease.state?.usage, { turnsAttempted: 1, ...budget });
  assert.equal(f.lease.receipts.at(-1)?.accounting, "partial");
  assert.equal(f.lease.beginTurn(budget, now + 5), 2);
  assert.equal(f.lease.settleTurn(2, complete, now + 6), true);
  assert.equal(f.lease.settleTurn(2, complete, now + 7), false);
  assert.equal(f.lease.beginTurn(budget, now + 8), 3);
  assert.equal(f.lease.settleTurn(3, complete, now + 9), true);
  assert.equal(f.lease.state?.state, "exhausted");
  assert.equal(f.lease.beginTurn(budget, now + 10), null);
});

test("exhaustion applies to each bound independently", () => {
  for (const options of [{ maxTurns: 1 }, { maxInputBytes: 13 }, { maxOutputBytes: 10 }, { maxRuntimeMs: 10 }, { maxResourceUnits: 3 }]) {
    const f = setup(options);
    f.activate();
    assert.equal(f.lease.beginTurn(budget, now + 2), 1);
    assert.equal(f.lease.settleTurn(1, complete, now + 3), true);
    assert.equal(f.lease.state?.state, "exhausted");
  }
});

test("unknown, missing observation, clock regression, late or over-limit results never permit a retry", () => {
  for (const [outcome, time] of [ [{ status: "unknown" }, now + 3],
    [{ status: "completed", measured: { ...budget, resourceUnits: 4 } }, now + 3], [complete, now + 13], [complete, now + 1] ] as const) {
    const f = setup();
    f.activate();
    assert.equal(f.lease.beginTurn(budget, now + 2), 1);
    assert.equal(f.lease.settleTurn(1, outcome, time), false);
    assert.equal(f.lease.state?.state, "invalidated");
    assert.equal(f.lease.state?.usage.turnsAttempted, 1);
    assert.equal(f.lease.receipts.at(-1)?.accounting, "unknown");
    assert.equal(f.lease.beginTurn(budget, now + 14), null);
  }
  const f = setup();
  f.activate();
  f.setObservation(null);
  assert.equal(f.lease.beginTurn(budget, now + 2), null);
  assert.equal(f.lease.state?.state, "invalidated");
});

test("finish, revoke, expiry and explicit invalidation are irreversible and disallow result use", () => {
  for (const end of ["finished", "revoked", "invalidated", "expired"] as const) {
    const f = setup();
    f.activate();
    assert.equal(f.lease.beginTurn(budget, now + 2), 1);
    if (end === "finished") f.lease.finish(now + 3);
    if (end === "revoked") f.lease.revoke();
    if (end === "invalidated") f.lease.invalidate();
    if (end === "expired") assert.equal(f.lease.resume(now + 100), false);
    assert.equal(f.lease.state?.state, end);
    assert.equal(f.lease.settleTurn(1, complete, now + 101), false);
    f.lease.revoke();
    assert.equal(f.lease.state?.state, end);
    assert.equal(f.lease.prepare("fx-new", f.challenge, now + 101), null);
  }
});

test("receipts are bounded, immutable, local metadata only and not a grant or payload locator", () => {
  const f = setup();
  f.activate();
  assert.equal(f.lease.beginTurn(budget, now + 2), 1);
  assert.equal(f.lease.settleTurn(1, complete, now + 3), true);
  assert.equal(f.lease.resume(now + 100), false);
  const receipts = f.lease.receipts;
  assert.deepEqual(receipts.map(r => r.status), ["staged", "result_used", "expired"]);
  assert.equal(Object.isFrozen(receipts), true);
  for (const r of receipts) {
    assert.deepEqual(Object.keys(r), ["mode", "receiptId", "actor", "route", "originLabel", "destinationLabel", "provider",
      "status", "observedAtMs", "receiptRuleId", "accounting"]);
    assert.equal(r.route, "local");
    assert.equal(r.provider, null);
    assert.equal(Object.isFrozen(r), true);
  }
  const text = JSON.stringify(receipts);
  for (const value of [snapshot, binding.snapshotId, binding.snapshotBytes.sha256, provider.endpointId, "fixture-nonce", "One fixture snapshot"]) {
    assert.ok(!text.includes(value));
  }
  assert.ok(!("grantId" in f.lease.state!));
});
