// From implementation/ in an isolated Git worktree: npm run build && node --test scripts/test-v3-bridge-e2e.mjs
// Production loopback HTTP and Test-IDP browser-auth APIs; no rendered browser, provider, or execution.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  createSyntheticRelayRecipient, createSyntheticRelaySender,
} from "../packages/align-agent/src/supervision/coordination/relay-bridge.ts";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";

const rounds = [
  { kind: "message", fixtureName: "hello", observation: "mock_hello_observed", authorFirst: true },
  { kind: "plan", fixtureName: "docs_review", observation: "mock_docs_review_observed", authorFirst: false },
];

test("fixed-fixture relay bridge over the built loopback server", { timeout: 120_000 }, async (t) => {
  const fixture = await createCoordinationFixture({ production: true });
  t.after(fixture.cleanup);
  const { start, signup, post, expect, pair, connect, rpc, key } = fixture;
  await start(false, { relay: true });

  const alice = await signup("bridge-author");
  const bob = await signup("bridge-recipient");
  const { id: workspaceId } = expect(await post("/api/v2/workspaces", { name: "Bridge rehearsal" }, alice), 201);
  const invite = expect(await post(`/api/v2/workspaces/${workspaceId}/invites`, { email: bob.email, role: "owner" }, alice), 201);
  expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, bob), 200);

  const authorDevice = await pair(alice, workspaceId);
  const recipientDevice = await pair(bob, workspaceId);
  const authorApp = await connect(alice, workspaceId, { scope: "coordination:relay" });
  const config = (ownerId, deviceAccessToken) => ({ enabled: true, origin: fixture.origin, workspaceId, ownerId, deviceAccessToken });
  const sender = createSyntheticRelaySender({ ...config(alice.id, authorDevice.token), appAccessToken: authorApp.token, pollAttempts: 1 });
  const recipient = createSyntheticRelayRecipient({ ...config(bob.id, recipientDevice.token), harness: "codex" });
  const target = await recipient.register();
  assert.deepEqual(await recipient.heartbeat(), target);
  assert.equal(target.workspaceId, workspaceId);
  assert.equal(target.ownerId, bob.id);

  async function authorRead(tool, id) {
    const { error, result } = await rpc(authorApp, "tools/call", { name: tool, arguments: { id } });
    assert.ok(!error && !result?.isError && result?.structuredContent, `${tool} did not return a receipt`);
    return result.structuredContent;
  }

  for (const { kind, fixtureName, observation, authorFirst } of rounds) {
    await t.test(`${kind}: both consent decisions, bound claim, local review, and handback`, async () => {
      const canonical = JSON.stringify({ fixture: fixtureName });
      const digest = createHash("sha256").update(canonical).digest("hex");
      const bytes = Buffer.byteLength(canonical);
      const proposal = await sender.propose(kind, target, key());
      assert.equal(proposal.status, "pending_consent");
      assert.equal(proposal.sender, alice.id);
      assert.equal(proposal.recipient, bob.id);
      assert.equal(proposal.target_session_id, target.id);
      assert.equal(proposal.target_epoch, target.epoch);
      assert.equal(proposal.consent_source, null);
      assert.deepEqual(await sender.redeemAfterConsent(proposal), { status: "pending_consent" });

      const decide = async (user, decision) => expect(await post(`/api/v2/v3/consent/${proposal.id}`, {
        workspace_id: workspaceId, decision, digest,
      }, { cookie: user.cookie }), 200);
      const browserDecisions = [[alice, "allow_author"], [bob, "accept"]];
      if (!authorFirst) browserDecisions.reverse();
      assert.equal((await decide(...browserDecisions[0])).status, "pending_consent");
      assert.deepEqual(await sender.redeemAfterConsent(proposal), { status: "pending_consent" });
      const accepted = await decide(...browserDecisions[1]);
      assert.equal(accepted.status, "accepted_awaiting_payload");
      assert.equal(accepted.consent_source, "explicit_accept");

      // The bridge polls via the scoped app and redeems the fixed bytes via the separate paired device.
      const redeemed = await sender.redeemAfterConsent(proposal);
      assert.equal(redeemed.status, "queued");
      const { offer } = redeemed;
      const withConsent = { ...proposal, consent_source: "explicit_accept" };
      assert.deepEqual(offer, { workspaceId, digest, bytes, receipt: { ...withConsent, status: "queued" } });
      assert.deepEqual(await authorRead("align_poll", proposal.id), offer.receipt);

      // These are bridge-side preflight refusals on the local handoff, not server-hardening probes.
      // Each rejected copy leaves the authentic server-issued offer queued for the eventual claim.
      for (const [invalid, reason] of [
        [{ ...offer, receipt: { ...offer.receipt, expires_at: 1 } }, /receipt expired/],
        [{ ...offer, receipt: { ...offer.receipt, target_epoch: target.epoch + 1 } }, /target binding changed/],
        [{ ...offer, digest: "0".repeat(64) }, /offer does not match the known fixture/],
        [{ ...offer, bytes: bytes + 1 }, /offer does not match the known fixture/],
      ]) {
        await assert.rejects(recipient.claimForReview(invalid), reason);
        assert.deepEqual(await authorRead("align_poll", proposal.id), offer.receipt);
      }

      const review = await recipient.claimForReview(offer);
      const delivered = { ...withConsent, status: "delivered" };
      assert.deepEqual(review, { receipt: delivered, fixture: fixtureName, digest, bytes });
      await assert.rejects(recipient.finishReview(review, undefined), /explicit local review decision/);
      assert.deepEqual(await authorRead("align_poll", proposal.id), delivered);

      // The test acts as the local reviewer. Approval exercises acknowledge and handback;
      // the bridge's inert consumer returns only an observation enum, never executes the fixture.
      const completed = { ...withConsent, status: "completed" };
      assert.deepEqual(await recipient.finishReview(review, "approve_fixture"), { status: "completed", receipt: completed, observation });
      assert.deepEqual(await authorRead("align_handback", proposal.id), completed);
    });
  }
});
