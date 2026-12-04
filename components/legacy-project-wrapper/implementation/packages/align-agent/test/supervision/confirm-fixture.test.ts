import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureDecisionDisplay, prepareFixtureDecision, type FixtureChallengeInput } from "../../src/supervision/confirm/fixture-statement.ts";
import type { ConfirmChallenge, ConfirmScope } from "../../src/supervision/types/harness-v3-contract.ts";
import { createFixtureConfirmationAuthority } from "./confirm-authority.ts";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const actor = { personId: "fixture-person", deviceId: "fixture-mac", workspaceId: "fixture-workspace" };
const binding = {
  actor, originHarnessId: "fixture-Antigravity", originSessionId: "fixture-session", originEpochId: "origin-1",
  executorId: "fixture-Codex", targetThreadId: "fixture-thread", targetEpochId: "target-1",
  workstreamId: "fixture-stream", attemptId: "fixture-attempt", parentAttemptId: null,
  repositoryId: "fixture-repository", worktreeId: "fixture-checkout", checkoutRevision: "fixture-revision",
  snapshotId: "fixture-snapshot", snapshotBytes: { sha256: "a".repeat(64), byteLength: 80 }, purposeId: "fixture-review",
};
const limits = { expiresAtMs: T0 + 20 * 60_000, maxTurns: 3, maxInputBytes: 800, maxOutputBytes: 400,
  maxRuntimeMs: 2_000, maxResourceUnits: 4 };
const provider = { providerId: "fixture-provider", endpointId: "fixture-endpoint", accountId: "fixture-account",
  retentionRevision: "fixture-terms-v1" };
const lease: Extract<ConfirmScope, { action: "review_lease" }> = {
  action: "review_lease", binding, capability: "read_only_no_tools", limits, proposedProvider: provider,
};
const egress: Extract<ConfirmScope, { action: "review_egress" }> = {
  action: "review_egress", binding, leaseId: "fixture-lease", inputClassId: "fixture-selected-diff", provider, limits,
};
const receipt: Extract<ConfirmScope, { action: "resume_held_receipt" }> = {
  action: "resume_held_receipt", requestId: "fixture-held", targetSessionId: "fixture-target-session",
  targetEpochId: "fixture-target-epoch", holdRevision: 3, originalExpiresAtMs: T0 + 60_000,
};
const seed: FixtureChallengeInput = {
  mode: "fixture_only", challengeId: "fixture-challenge-1", nonce: "fixture-nonce-1", verifierAudience: "fixture-verifier",
  actor, policy: { workspaceId: actor.workspaceId, revision: 7, policyDigest: "b".repeat(64) }, consentSequence: 8,
  issuedAtMs: T0, expiresAtMs: T0 + 30_000, scope: lease,
};

function challenge(overrides: Partial<FixtureChallengeInput> = {}): ConfirmChallenge {
  const input = { ...seed, ...overrides };
  return { ...input, display: createFixtureDecisionDisplay(input) };
}

function context(expected = challenge(), nowMs = T0 + 1) {
  return { expected, actor, policy: seed.policy, consentSequence: seed.consentSequence,
    verifierAudience: seed.verifierAudience, nowMs };
}

test("local review names the exact boundaries, resource limits and proposed terms without granting egress", () => {
  const statement = prepareFixtureDecision(challenge());
  assert.ok(statement);
  assert.equal(statement.text, [
    "Synthetic confirmation rehearsal — nothing runs or is sent.",
    "From: fixture-person on fixture-mac (fixture-workspace); fixture-Antigravity, session fixture-session, epoch origin-1.",
    "To: Local fixture-Codex, thread fixture-thread, epoch target-1.",
    "Scope: Repository fixture-repository, worktree fixture-checkout, revision fixture-revision; snapshot fixture-snapshot (80 bytes); purpose fixture-review; workstream fixture-stream, attempt fixture-attempt (parent none). Read-only review: no tools, writes, shell, tests, or further delegation. Policy revision 7; consent sequence 8.",
    "Limits: Up to 3 requests, 800 input bytes, 400 output bytes, 2000 ms runtime and 4 local resource units; review expires 2026-01-01T00:20:00.000Z. Decide before 2026-01-01T00:00:30.000Z.",
    "Destination and retention: Proposed separately: Provider fixture-provider, endpoint fixture-endpoint, account fixture-account; retention terms fixture-terms-v1. This decision does not permit sending there.",
    "What happens next: This models local review only. Provider egress and any cloud result return need separate authority.",
    "Cancel leaves authority unchanged.",
  ].join("\n"));
  assert.match(prepareFixtureDecision(challenge({ scope: { ...lease, proposedProvider: null } }))?.text ?? "", /Local only; no provider destination/);
  assert.match(statement.statementDigest, /^[0-9a-f]{64}$/);
});

test("egress names its input class and terms, and never substitutes for a grant or return authority", () => {
  const value = challenge({ scope: egress });
  const statement = prepareFixtureDecision(value);
  assert.ok(statement);
  assert.match(statement.text, /egress decision for lease fixture-lease, input class fixture-selected-diff/);
  assert.match(statement.text, /fixture-account; retention terms fixture-terms-v1/);
  assert.match(statement.text, /fresh exact-byte grant from an independent issuer\. Cloud result return is separate\./);
  assert.notEqual(statement.statementDigest, prepareFixtureDecision(challenge())?.statementDigest);
});

test("held receipt names one item and target and preserves the original deadline", () => {
  const statement = prepareFixtureDecision(challenge({ scope: receipt }));
  assert.ok(statement);
  assert.match(statement.text, /Held receipt target session fixture-target-session, epoch fixture-target-epoch/);
  assert.match(statement.text, /held request fixture-held, hold revision 3/);
  assert.match(statement.text, /Original deadline remains 2026-01-01T00:01:00.000Z/);
  assert.match(statement.text, /does not deliver, authorize execution, or release the hold/);
  assert.throws(() => challenge({ scope: receipt, expiresAtMs: receipt.originalExpiresAtMs + 1 }), /deadline/);
});

test("statement is key-order deterministic and binds structured fields not shown in the display", () => {
  const original = challenge();
  const reversed = Object.fromEntries(Object.entries(original).reverse());
  assert.deepEqual(prepareFixtureDecision(reversed), prepareFixtureDecision(original));
  const changed = challenge({ scope: { ...lease, binding: { ...binding,
    snapshotBytes: { ...binding.snapshotBytes, sha256: "c".repeat(64) } } } });
  assert.equal(prepareFixtureDecision(changed)?.text, prepareFixtureDecision(original)?.text);
  assert.notEqual(prepareFixtureDecision(changed)?.statementDigest, prepareFixtureDecision(original)?.statementDigest);
});

test("inconsistent displays and malformed or out-of-scope model input are refused", () => {
  const value = challenge();
  assert.equal(prepareFixtureDecision({ ...value, display: { ...value.display, to: "Different destination" } }), null);
  assert.equal(prepareFixtureDecision({ ...value, display: { ...value.display, note: "unbound" } }), null);
  assert.equal(prepareFixtureDecision({ ...value, mode: "production" }), null);
  assert.equal(prepareFixtureDecision({ ...value, preview: "not a fixture label" }), null);
  for (const unsafe of ["line-break\n", "line\tbreak", "bidi-\u202e", "/checkout/path", "https://fixture.invalid"]) {
    assert.throws(() => challenge({ scope: { ...lease, binding: { ...binding, worktreeId: unsafe } } }), /Invalid fixture/);
  }
  assert.throws(() => challenge({ scope: { ...lease, limits: { ...limits, maxTurns: Infinity } } }), /Invalid fixture/);
  assert.throws(() => challenge({ scope: { ...lease, binding: { ...binding, actor: { ...actor, personId: "fixture-other" } } } }), /actor/);
  assert.throws(() => challenge({ policy: { ...seed.policy, workspaceId: null } }), /Invalid fixture/);
});

test("fresh proof is accepted once; independent test authority and replay of either identifier are refused", () => {
  const a = createFixtureConfirmationAuthority();
  const ctx = context();
  const signed = a.decide(ctx.expected, "approve", T0);
  assert.equal(createFixtureConfirmationAuthority().consume(signed, ctx), null);
  assert.deepEqual(a.consume(signed, ctx), { status: "fixture_approved", challengeId: ctx.expected.challengeId });
  assert.equal(a.consume(signed, ctx), null);
  for (const fresh of [challenge({ challengeId: "fixture-challenge-2" }), challenge({ nonce: "fixture-nonce-2" })]) {
    assert.equal(a.consume(a.decide(fresh, "approve", T0), context(fresh)), null);
  }
});

test("exclusive expiry, pre-issue and future decisions are refused without consuming valid freshness", () => {
  const a = createFixtureConfirmationAuthority();
  const ctx = context();
  const signed = a.decide(ctx.expected, "approve", T0);
  assert.equal(a.consume(signed, { ...ctx, nowMs: ctx.expected.expiresAtMs }), null);
  assert.equal(a.consume(signed, { ...ctx, nowMs: ctx.expected.expiresAtMs + 1 }), null);
  assert.equal(a.consume(a.decide(ctx.expected, "approve", T0 - 1), ctx), null);
  assert.equal(a.consume(a.decide(ctx.expected, "approve", T0 + 2), ctx), null);
  assert.ok(a.consume(signed, { ...ctx, nowMs: ctx.expected.expiresAtMs - 1 }));
});

test("independently changed policy, consent sequence, person, device, workspace or audience refuses the old fixture", () => {
  const a = createFixtureConfirmationAuthority();
  const ctx = context();
  const signed = a.decide(ctx.expected, "approve", T0);
  for (const update of [
    { policy: { ...seed.policy, revision: 9 } }, { policy: { ...seed.policy, policyDigest: "c".repeat(64) } },
    { consentSequence: 9 }, { actor: { ...actor, personId: "fixture-other" } },
    { actor: { ...actor, deviceId: "fixture-other" } }, { actor: { ...actor, workspaceId: "fixture-other" } },
    { verifierAudience: "fixture-other" },
  ]) assert.equal(a.consume(signed, { ...ctx, ...update }), null);
  assert.ok(a.consume(signed, ctx));
});

test("altered proof, exact display, snapshot, limits, destination and retention do not consume the valid fixture", () => {
  const a = createFixtureConfirmationAuthority();
  const ctx = context();
  const signed = a.decide(ctx.expected, "approve", T0);
  const invalid = signed.fixtureProof[0] === "a" ? "b" : "a";
  assert.equal(a.consume({ ...signed, fixtureProof: invalid + signed.fixtureProof.slice(1) }, ctx), null);
  assert.equal(a.consume({ ...signed, fixtureProof: signed.fixtureProof + "\n" }, ctx), null);
  assert.equal(a.consume({ ...signed, statementDigest: "d".repeat(64) }, ctx), null);
  assert.equal(a.consume({ ...signed, extra: "unbound" }, ctx), null);
  assert.equal(a.consume(signed, { ...ctx, expected: { ...ctx.expected,
    display: { ...ctx.expected.display, limits: "No limit" } } }), null);
  for (const nextScope of [
    { ...lease, binding: { ...binding, snapshotBytes: { ...binding.snapshotBytes, sha256: "d".repeat(64) } } },
    { ...lease, limits: { ...limits, maxTurns: 4 } },
    { ...lease, proposedProvider: { ...provider, accountId: "fixture-other" } },
    { ...lease, proposedProvider: { ...provider, retentionRevision: "fixture-terms-v2" } },
    { ...lease, binding: { ...binding, targetEpochId: "target-2" } },
    egress,
  ]) assert.equal(a.consume(signed, context(challenge({ scope: nextScope }))), null);
  assert.ok(a.consume(signed, ctx));
});

test("authentic fixture cancellation yields no approval and closes only that fixture challenge", () => {
  const a = createFixtureConfirmationAuthority();
  const ctx = context();
  const cancelled = a.decide(ctx.expected, "cancel", T0);
  assert.equal(a.consume({ ...cancelled, decision: "approve" }, ctx), null);
  assert.equal(a.consume(cancelled, ctx), null);
  assert.equal(a.consume(a.decide(ctx.expected, "approve", T0), ctx), null);
  const fresh = challenge({ challengeId: "fixture-challenge-2", nonce: "fixture-nonce-2" });
  assert.ok(a.consume(a.decide(fresh, "approve", T0), context(fresh)));
});
