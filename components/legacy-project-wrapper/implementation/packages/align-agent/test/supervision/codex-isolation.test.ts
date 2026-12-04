import assert from "node:assert/strict";
import { test } from "node:test";
import { preflightCodexConfinement } from "../../src/supervision/coordination/codex-confinement.ts";
import { createCodexProviderGrantVerifier, type CodexProviderDestination, type CodexProviderGrantAuthority,
  type CodexProviderGrantReceipt } from "../../src/supervision/coordination/codex-provider-grant.ts";

const grantId = "fixture-grant";
const destination: CodexProviderDestination = { providerId: "fixture-model", accountId: "fixture-account",
  retention: "fixture retention terms v1", policyRevision: "fixture-policy-1", workstreamId: "fixture-workstream",
  requestId: "fixture-request", round: 1 };
const input = Buffer.from("hello");
const expiresAtMs = 10_000;
const receipt: CodexProviderGrantReceipt = { status: "consumed", grantId, expiresAtMs,
  scope: { ...destination, inputSha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", inputBytes: 5 } };

function fixtureAuthority() {
  // Private in-memory simulation of one atomic consume in this test process.
  // Not an issuer, persistent ledger, or authentication backend.
  let state: "issued" | "consumed" | "revoked" = "issued";
  const authority: CodexProviderGrantAuthority = {
    async consumeExact(id, scope) {
      if (state !== "issued" || id !== grantId || Date.now() >= expiresAtMs ||
          Object.entries(receipt.scope).some(([key, value]) => scope[key as keyof typeof scope] !== value)) return null;
      state = "consumed";
      return receipt;
    },
  };
  return { authority, revoke() { state = "revoked"; } };
}

test("confinement preflight reports unavailable without launching a backend", () => {
  assert.deepEqual(preflightCodexConfinement("darwin"), { status: "unavailable", reason: "deprecated-macos-backend" });
  assert.deepEqual(preflightCodexConfinement("linux"), { status: "unavailable", reason: "no-supported-backend" });
  assert.equal(preflightCodexConfinement().status, "unavailable");
});

test("missing authority, invalid references, and unavailable authority cannot verify a grant", async () => {
  assert.equal(await createCodexProviderGrantVerifier()(grantId, destination, input), false);
  let calls = 0;
  const verify = createCodexProviderGrantVerifier({ async consumeExact() { calls++; throw new Error("fixture unavailable"); } });
  for (const invalid of [undefined, "", " ", receipt]) assert.equal(await verify(invalid, destination, input), false);
  assert.equal(await verify(grantId, { ...destination, round: 0 }, input), false);
  assert.equal(await verify(grantId, { ...destination, retention: "   " }, input), false);
  assert.equal(calls, 0);
  assert.equal(await verify(grantId, destination, input), false);
  assert.equal(calls, 1);
});

test("foreign grants, destination drift and different exact bytes are refused without consuming a valid grant", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: expiresAtMs - 1 });
  const verify = createCodexProviderGrantVerifier(fixtureAuthority().authority);
  assert.equal(await verify("missing-fixture-grant", destination, input), false);
  for (const patch of [{ providerId: "other-provider" }, { accountId: "other-account" }, { retention: "different terms" },
    { policyRevision: "newer-policy" }, { workstreamId: "other-workstream" }, { requestId: "other-request" }, { round: 2 }]) {
    assert.equal(await verify(grantId, { ...destination, ...patch }, input), false);
  }
  assert.equal(await verify(grantId, destination, Buffer.from("hallo")), false); // same byte count, different digest
  assert.equal(await verify(grantId, destination, Buffer.from("hello\n")), false);
  assert.equal(await verify(grantId, destination, input), true);
});

test("the authoritative fixture grants at most one concurrent consume and refuses replay", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: expiresAtMs - 1 });
  const { authority } = fixtureAuthority();
  const first = createCodexProviderGrantVerifier(authority);
  const second = createCodexProviderGrantVerifier(authority);
  const results = await Promise.all([first(grantId, destination, input), second(grantId, destination, input)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await second(grantId, destination, input), false);
});

test("authoritative expiry is exclusive and revoked grants are refused before expiry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: expiresAtMs - 1 });
  const fixture = fixtureAuthority();
  fixture.revoke();
  assert.equal(await createCodexProviderGrantVerifier(fixture.authority)(grantId, destination, input), false);
  const verify = createCodexProviderGrantVerifier(fixtureAuthority().authority);
  t.mock.timers.setTime(expiresAtMs);
  assert.equal(await verify(grantId, destination, input), false);
});

test("a mismatched, absent or already-expired consume receipt does not verify", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: expiresAtMs - 1 });
  for (const response of [null, { ...receipt, grantId: "other-grant" }, { ...receipt, expiresAtMs: expiresAtMs - 1 },
    { ...receipt, expiresAtMs: Infinity }, { ...receipt, scope: { ...receipt.scope, inputBytes: receipt.scope.inputBytes + 1 } },
    { ...receipt, scope: { ...receipt.scope, round: 2 } }]) {
    const verify = createCodexProviderGrantVerifier({ async consumeExact() { return response; } });
    assert.equal(await verify(grantId, destination, input), false);
  }
});
