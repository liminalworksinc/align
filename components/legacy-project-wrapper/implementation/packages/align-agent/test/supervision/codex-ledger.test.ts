import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openSyntheticCodexLedger, type SyntheticCodexAuthorizations, type SyntheticCodexTurnScope } from "../../src/supervision/coordination/codex-ledger.ts";

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "align-codex-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scope(round = 1): SyntheticCodexTurnScope {
  return { binding: { workstreamId: "fixture-workstream", taskId: "fixture-task", requestId: `fixture-request-${round}`,
    parentRequestId: round === 1 ? undefined : `fixture-review-${round - 1}`, ownerId: "fixture-owner", plannerSessionId: "fixture-planner",
    executorSessionId: "fixture-executor", executorEpoch: 1, round, baseSha: "a".repeat(40), headSha: "a".repeat(40) },
    digest: "b".repeat(64), bytes: 9, threadId: "fixture-thread", destination: "codex-app-server", accountId: "fixture-account", policyRevision: "fixture-policy-1" };
}

function proofs(input: SyntheticCodexTurnScope, localId: string, grantId: string): SyntheticCodexAuthorizations {
  return { localApproval: { ...input, kind: "synthetic_local_approval", id: localId, expiresAt: 500 },
    providerGrant: { ...input, kind: "synthetic_provider_grant", id: grantId, expiresAt: 500 } };
}

test("owned cumulative usage is monotone, idempotent and survives reopening", t => {
  const dir = directory(t);
  const first = scope();
  using ledger = opened(dir);
  ledger.reserve(first, proofs(first, "local-one", "grant-one"), 100);
  assert.deepEqual(ledger.usage(1), { totalTokens: 0, deltaTokens: 0, complete: false });
  ledger.accept(1, first.threadId, "turn-one");
  for (const total of [12, 12, 9]) {
    assert.deepEqual(ledger.observe(1, first.threadId, "turn-one", total), { totalTokens: 12, deltaTokens: 12, complete: false });
  }
  assert.throws(() => ledger.observe(1, first.threadId, "different-turn", 999));
  assert.deepEqual(ledger.finish(1, true), { totalTokens: 12, deltaTokens: 12, complete: true });
  assert.deepEqual(ledger.finish(1, false), ledger.usage(1));
  assert.throws(() => ledger.observe(1, first.threadId, "turn-one", 42));

  using second = opened(dir);
  assert.deepEqual(second.usage(1), ledger.usage(1));
  const next = scope(2);
  assert.throws(() => second.reserve(next, proofs(next, "local-two", "grant-one"), 100));
  assert.throws(() => second.reserve(next, proofs(next, "local-one", "grant-two"), 100));
  second.reserve(next, proofs(next, "local-two", "grant-two"), 100);
  assert.throws(() => second.accept(2, next.threadId, "turn-one"));
  second.accept(2, next.threadId, "turn-two");
  // Equal totals can be a legitimate observed zero-token fixture turn; no sample is different.
  assert.deepEqual(second.observe(2, next.threadId, "turn-two", 12), { totalTokens: 12, deltaTokens: 0, complete: false });
  assert.deepEqual(second.finish(2, true), { totalTokens: 12, deltaTokens: 0, complete: true });
  assert.deepEqual(ledger.usage(2), second.usage(2));
});

test("reserved and partially metered attempts remain incomplete without a clean finish", t => {
  const dir = directory(t);
  const first = scope();
  const authorization = proofs(first, "local-one", "grant-one");
  {
    using ledger = opened(dir);
    assert.throws(() => ledger.reserve(first, authorization, 500));
    ledger.reserve(first, authorization, 499);
    ledger.accept(1, first.threadId, "turn-one");
    ledger.observe(1, first.threadId, "turn-one", 7);
  }
  const next = scope(2);
  using ledger = opened(dir);
  assert.deepEqual(ledger.usage(1), { totalTokens: 7, deltaTokens: 7, complete: false });
  assert.throws(() => ledger.reserve(first, authorization, 499));
  assert.throws(() => ledger.reserve(next, proofs(next, "local-two", "grant-two"), 499));
  assert.deepEqual(ledger.finish(1, false), { totalTokens: 7, deltaTokens: 7, complete: false });
});

function opened(dir: string) {
  const ledger = openSyntheticCodexLedger(dir);
  return { ...ledger, [Symbol.dispose]: ledger.close };
}
