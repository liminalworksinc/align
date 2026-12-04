import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { test } from "node:test";
import { createFixtureDecisionDisplay } from "../../src/supervision/confirm/fixture-statement.ts";
import type { FixtureChallengeInput } from "../../src/supervision/confirm/fixture-statement.ts";
import { createFixtureOsReceiptVerifier, prepareOsConfirmation } from "../../src/supervision/confirm/os-helper.ts";
import type { CurrentFixtureOsContext, FixtureOsReceipt, FixtureOsVerifierOptions } from "../../src/supervision/confirm/os-helper.ts";
import type { ConfirmChallenge, ConfirmScope } from "../../src/supervision/types/harness-v3-contract.ts";

const epoch = Date.parse("2026-01-01T00:00:00.137Z");
const actor = { personId: "fixture-owner", deviceId: "fixture-device", workspaceId: "fixture-workspace" };
const binding = { actor, originHarnessId: "fixture-origin", originSessionId: "fixture-session", originEpochId: "fixture-epoch",
  executorId: "fixture-local", targetThreadId: "fixture-thread", targetEpochId: "fixture-target-epoch",
  workstreamId: "fixture-workstream", attemptId: "fixture-attempt", parentAttemptId: null,
  repositoryId: "fixture-repo", worktreeId: "fixture-worktree", checkoutRevision: "fixture-revision",
  snapshotId: "fixture-snapshot", snapshotBytes: { sha256: "a".repeat(64), byteLength: 17 }, purposeId: "fixture-review" };
const limits = { expiresAtMs: epoch + 500_000, maxOutputBytes: 400, maxInputBytes: 800, maxTurns: 3,
  maxRuntimeMs: 1800, maxResourceUnits: 2 };
const provider = { providerId: "fixture-provider", endpointId: "fixture-endpoint", accountId: "fixture-account",
  retentionRevision: "fixture-retention-v1" };
const lease = { action: "review_lease", binding, capability: "read_only_no_tools", limits, proposedProvider: provider } as const;
const egress = { action: "review_egress", binding, limits, leaseId: "fixture-lease", inputClassId: "fixture-diff", provider } as const;
const held = { action: "resume_held_receipt", requestId: "fixture-held", holdRevision: 2, targetSessionId: "fixture-receiver",
  targetEpochId: "fixture-receiver-epoch", originalExpiresAtMs: epoch + 60_000 } as const;

function challenge(overrides: Partial<FixtureChallengeInput> = {}): ConfirmChallenge {
  const seed: FixtureChallengeInput = { mode: "fixture_only", actor, scope: lease, verifierAudience: "fixture-verifier",
    challengeId: "fixture-challenge", nonce: "fixture-nonce", issuedAtMs: epoch, expiresAtMs: epoch + 30_000,
    policy: { workspaceId: actor.workspaceId, revision: 3, policyDigest: "b".repeat(64) }, consentSequence: 7, ...overrides };
  return { ...seed, display: createFixtureDecisionDisplay(seed) };
}

function currentFor(expected: ConfirmChallenge): CurrentFixtureOsContext {
  return { policy: expected.policy, consentSequence: expected.consentSequence, scope: expected.scope, scopeOwner: actor };
}

function issue(expected: ConfirmChallenge, privateKey: KeyObject, edits: Partial<Omit<FixtureOsReceipt, "signatureHex">> = {}): FixtureOsReceipt {
  const preview = prepareOsConfirmation(expected);
  assert.ok(preview);
  const receipt = { mode: "fixture_only", challengeId: expected.challengeId, nonce: expected.nonce,
    statementDigest: preview.statementDigest, previewDigest: preview.previewDigest,
    decision: "approve", decidedAtMs: epoch, ...edits } as const;
  const body = ["align-confirm-os-receipt-fixture/v1", receipt.mode, receipt.challengeId, receipt.nonce, receipt.statementDigest,
    receipt.previewDigest, receipt.decision, receipt.decidedAtMs].join("\0");
  return { ...receipt, signatureHex: sign(null, Buffer.from(body), privateKey).toString("hex") };
}

function setup(expected = challenge()) {
  const keys = generateKeyPairSync("ed25519");
  let clock = epoch + 1;
  let current: CurrentFixtureOsContext | null = currentFor(expected);
  const expectedIdentity = { actor, publicKey: keys.publicKey, verifierAudience: "fixture-verifier" };
  const options: FixtureOsVerifierOptions = { expectedIdentity, now: () => clock, getCurrent: () => current };
  return { ...keys, options, verifier: createFixtureOsReceiptVerifier(options), setClock: (value: number) => { clock = value; },
    setCurrent: (value: CurrentFixtureOsContext | null) => { current = value; } };
}

test("fixture preview binds all three scopes; cannot be changed independently of the challenge", () => {
  for (const scope of [lease, egress, held]) {
    const expected = challenge({ scope });
    const preview = prepareOsConfirmation(expected);
    assert.ok(preview);
    assert.match(preview.text, /^Synthetic confirmation rehearsal .*nothing runs or is sent/m);
    assert.deepEqual(preview.text.split("\n").slice(1, 7).map(line => line.split(": ")[0]),
      ["From", "To", "Scope", "Limits", "Destination and retention", "What happens next"]);
    assert.equal(prepareOsConfirmation({ ...expected, display: { ...expected.display, to: "fixture-other" } }), null);
  }
  const original = prepareOsConfirmation(challenge());
  const newHash = prepareOsConfirmation(challenge({ scope: { ...lease, binding: { ...binding,
    snapshotBytes: { ...binding.snapshotBytes, sha256: "c".repeat(64) },
  } } }));
  assert.equal(newHash?.previewDigest, original?.previewDigest);
  assert.notEqual(newHash?.statementDigest, original?.statementDigest);
  assert.equal(prepareOsConfirmation(challenge({ expiresAtMs: epoch + 120_001 })), null);
  assert.equal(prepareOsConfirmation({ ...challenge(), mode: "production" }), null);
});

test("Ed25519 receipt is accepted as a scope-specific fixture observation exactly once", () => {
  for (const scope of [lease, egress, held]) {
    const expected = challenge({ scope });
    const f = setup(expected);
    const receipt = issue(expected, f.privateKey);
    assert.deepEqual(f.verifier.verify(expected, receipt), { kind: "fixture_approved", action: scope.action,
      statementDigest: receipt.statementDigest });
    assert.equal(f.verifier.verify(expected, receipt), null);
    for (const next of [challenge({ scope, challengeId: "fixture-next" }), challenge({ scope, nonce: "fixture-next" })]) {
      assert.equal(f.verifier.verify(next, issue(next, f.privateKey)), null);
    }
  }
});

test("cancel consumes a fixture nonce without approval; action receipts are not interchangeable", () => {
  const expected = challenge();
  const f = setup();
  const signed = issue(expected, f.privateKey);
  assert.equal(f.verifier.verify(challenge({ scope: egress }), signed), null);
  assert.equal(f.verifier.verify(challenge({ scope: held }), signed), null);
  const cancelled = issue(expected, f.privateKey, { decision: "cancel" });
  assert.equal(f.verifier.verify(expected, cancelled)?.kind, "fixture_cancelled");
  assert.equal(f.verifier.verify(expected, signed), null);
});

test("recovers only from valid fixture signatures and both exact digests", () => {
  const expected = challenge();
  const f = setup();
  const signed = issue(expected, f.privateKey);
  for (const bad of [
    issue(expected, generateKeyPairSync("ed25519").privateKey),
    issue(expected, f.privateKey, { statementDigest: "0".repeat(64) }),
    issue(expected, f.privateKey, { previewDigest: "0".repeat(64) }),
    issue(expected, f.privateKey, { challengeId: "fixture-other-id" }),
    issue(expected, f.privateKey, { nonce: "fixture-other-nonce" }),
    { ...signed, decision: "cancel" }, { ...signed, signatureHex: "x".repeat(128) }, { ...signed, publicKeyHex: "fixture" },
  ]) assert.equal(f.verifier.verify(expected, bad), null);
  assert.equal(f.verifier.verify(expected, signed)?.kind, "fixture_approved");
});

test("identity, verifier audience, and current scope owner are independently expected", () => {
  const expected = challenge({ scope: held });
  const f = setup(expected);
  const identity = f.options.expectedIdentity;
  const signed = issue(expected, f.privateKey);
  for (const unexpected of [
    { ...identity, actor: { ...actor, personId: "fixture-other-owner" } },
    { ...identity, actor: { ...actor, deviceId: "fixture-other-device" } },
    { ...identity, actor: { ...actor, workspaceId: null } },
    { ...identity, verifierAudience: "fixture-unrelated-audience" },
    { ...identity, publicKey: f.privateKey },
    { ...identity, publicKey: generateKeyPairSync("x25519").publicKey },
  ]) assert.equal(createFixtureOsReceiptVerifier({ ...f.options, expectedIdentity: unexpected }).verify(expected, signed), null);
  f.setCurrent({ ...currentFor(expected), scopeOwner: { ...actor, personId: "fixture-recipient" } });
  assert.equal(f.verifier.verify(expected, signed), null);
  f.setCurrent(currentFor(expected));
  assert.equal(f.verifier.verify(expected, signed)?.kind, "fixture_approved");
});

test("fails closed on current policy, consent, scope, destination, quota and hold generation drift", () => {
  for (const [scope, changed] of [
    [lease, { ...lease, limits: { ...limits, maxTurns: 2 } }],
    [lease, { ...lease, binding: { ...binding, snapshotBytes: { ...binding.snapshotBytes, sha256: "d".repeat(64) } } }],
    [egress, { ...egress, provider: { ...provider, accountId: "fixture-other-account" } }],
    [held, { ...held, holdRevision: 3 }],
    [held, { ...held, originalExpiresAtMs: held.originalExpiresAtMs + 1 }],
  ] satisfies Array<[ConfirmScope, ConfirmScope]>) {
    const expected = challenge({ scope });
    const f = setup(expected);
    const current = currentFor(expected);
    const signed = issue(expected, f.privateKey);
    for (const bad of [null, { ...current, scope: changed }, { ...current, consentSequence: 8 },
      { ...current, policy: { ...current.policy, revision: 4 } },
      { ...current, policy: { ...current.policy, policyDigest: "c".repeat(64) } }]) {
      f.setCurrent(bad);
      assert.equal(f.verifier.verify(expected, signed), null);
    }
    f.setCurrent(current);
    assert.equal(f.verifier.verify(expected, signed)?.kind, "fixture_approved");
  }
});

test("challenge and decision time are checked with exclusive expiry and bounded lifetime", () => {
  const expected = challenge();
  const f = setup();
  for (const at of [epoch - 1, epoch + 2, expected.expiresAtMs]) {
    assert.equal(f.verifier.verify(expected, issue(expected, f.privateKey, { decidedAtMs: at })), null);
  }
  const signed = issue(expected, f.privateKey);
  for (const clock of [NaN, epoch - 1, expected.expiresAtMs]) {
    f.setClock(clock);
    assert.equal(f.verifier.verify(expected, signed), null);
  }
  f.setClock(expected.expiresAtMs - 1);
  assert.equal(f.verifier.verify(expected, signed)?.kind, "fixture_approved");
});

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const fields = value as Record<string, unknown>;
  return `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${canonical(fields[key])}`).join(",")}}`;
}

const binary = process.env.ALIGN_CONFIRM_HELPER_BINARY;
const native = { skip: binary ? false : "set ALIGN_CONFIRM_HELPER_BINARY to the locally built macOS helper" };
function run(args: string[], input = "") {
  assert.ok(binary);
  const result = spawnSync(binary, args, { input, encoding: "utf8", timeout: 6_000, env: {} });
  assert.ifError(result.error);
  return result;
}

test("Swift self-check is read-only and only documented switches are accepted", native, () => {
  const result = run(["--self-check"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { authority: "none", mode: "fixture_only", selfCheck: "pass" });
  assert.equal(run([]).status, 2);
  assert.equal(run(["--self-check", "--format-challenge"]).status, 2);
});

test("Swift and TypeScript derive identical text and digests on each fixture scope", native, () => {
  const localActor = { ...actor, workspaceId: null };
  const local = { ...lease, binding: { ...binding, actor: localActor }, proposedProvider: null };
  for (const expected of [challenge(), challenge({ scope: egress }), challenge({ scope: held }),
    challenge({ actor: localActor, scope: local, policy: { ...challenge().policy, workspaceId: null } }),
    challenge({ issuedAtMs: 1, expiresAtMs: 6 }),
    challenge({ issuedAtMs: 253_402_300_799_993, expiresAtMs: 253_402_300_799_999,
      scope: { ...lease, limits: { ...limits, expiresAtMs: 253_402_300_799_999 } } })]) {
    const result = run(["--format-challenge"], canonical(expected));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), prepareOsConfirmation(expected));
  }
});

test("Swift receipt path checks signature and binding only; never reports authority", native, () => {
  const expected = challenge();
  const f = setup(expected);
  const publicKeyHex = f.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  for (const decision of ["approve", "cancel"] as const) {
    const receipt = issue(expected, f.privateKey, { decision });
    const good = run(["--verify-receipt"], canonical({ challenge: expected, publicKeyHex, receipt }));
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(JSON.parse(good.stdout), { authority: "none", mode: "fixture_only", signatureMatchesStatement: true });
    for (const bad of [{ ...receipt, previewDigest: "0".repeat(64) }, { ...receipt, signatureHex: "0".repeat(128) }]) {
      const result = run(["--verify-receipt"], canonical({ challenge: expected, publicKeyHex, receipt: bad }));
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { authority: "none", mode: "fixture_only", signatureMatchesStatement: false });
    }
  }
});

test("Swift refuses malformed, oversized, ambiguous and out-of-scope input without logging it", native, () => {
  const value = challenge();
  const valid = canonical(value);
  const badInputs = ["", "{", ` ${valid}`, valid + "\n", valid.replace('"mode":"fixture_only"', '"mode":"fixture_only","mode":"fixture_only"'),
    valid.replace('"consentSequence":7', '"consentSequence":7.0'), "{" + " ".repeat(16_384) + "}",
    '{"x":'.repeat(13) + '1' + '}'.repeat(13),
    canonical({ ...value, mode: "production" }), canonical({ ...value, display: { ...value.display, from: "fixture-other-owner" } }),
    canonical({ ...value, scope: { ...lease, action: "standing_rule" } }), canonical({ ...value, scope: { ...lease, capability: "write" } }),
    canonical({ ...value, expiresAtMs: epoch + 130_000 }),
  ];
  for (const input of badInputs) {
    const result = run(["--format-challenge"], input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Confirmation fixture unavailable or rejected.\n");
  }
});

test("Swift stdin deadline refuses an incomplete stream", { ...native, timeout: 6_000 }, async () => {
  assert.ok(binary);
  const child = spawn(binary, ["--format-challenge"], { env: {} });
  try {
    child.stdin.write("{"); // Deliberately leave stdin open; helper must not wait indefinitely.
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(status, 1);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
