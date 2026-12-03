#!/usr/bin/env node
// Isolated loopback rehearsal. Uses documented test sign-in, real OAuth/PKCE and paired-device APIs.
// Usage from the app worktree: node scripts/test-coordination.mjs [--production] (with a prior build for --production).
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";

assert.equal(process.argv.slice(2).every((a) => a === "--production"), true, "Only --production is supported");
const fixture = await createCoordinationFixture({ production: process.argv.includes("--production") });
const { start, stop, signup, pair, connect, post, expect, rest, list, callOk, callDenied, key } = fixture;

try {
  await start();
  const alice = await signup("alice"), bob = await signup("bob");
  const { id: workspaceId } = expect(await post("/api/v2/workspaces", { name: "Fixture rehearsal" }, alice), 201);
  const invite = expect(await post(`/api/v2/workspaces/${workspaceId}/invites`, { email: bob.email, role: "member" }, alice), 201);
  expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, bob), 200);
  const A = await pair(alice, workspaceId), otherA = await pair(alice, workspaceId);
  const B = await connect(bob, workspaceId), otherB = await connect(bob, workspaceId);
  const normalTools = await list(B);
  assert.equal(normalTools.some((name) => name.startsWith("align_coordination_")), false);
  expect(await rest("register", {}, alice), 404);
  expect(await rest("export", {}, alice), 404);
  await callDenied(B, "delegate", {});
  console.log("PASS default-off REST and MCP call/list");
  await stop();
  await start(true);
  assert.deepEqual(await list(B), normalTools);
  const spec = { workspaceId, adapterId: A.adapterId, repoId: `repo_${"a".repeat(32)}`, baseSha: "b".repeat(40), fixtureKind: "wait_for_stop" };
  const { workstreamId } = expect(await rest("register", spec, alice), 200);
  expect(await rest("register", spec, A), 403);
  expect(await rest("register", spec, bob), 404);
  expect(await rest("register", { ...spec, prompt: "fixture content must not be stored" }, alice), 400);
  const grantInput = { workstreamId, oauthGrantId: B.oauthGrantId, scopes: ["discover", "delegate", "review", "stop"], ttlSeconds: 600 };
  expect(await rest("grant", grantInput, A), 403);
  expect(await rest("grant", grantInput, { ...alice, site: false }), 403);
  expect(await rest("grant", grantInput, bob), 404);
  const grant = expect(await rest("grant", grantInput, alice), 200);
  assert.equal(grant.granteePrincipal, bob.id);
  assert.equal(grant.ownerPrincipal, alice.id);
  assert.equal(grant.adapterId, A.adapterId);
  assert.deepEqual(await list(otherB), normalTools);
  assert.deepEqual(await list(A), normalTools);
  assert.equal((await callOk(B, "discover", {})).grants[0].grantId, grant.grantId);
  await callDenied(B, "delegate", { grantId: grant.grantId, idempotencyKey: key(), command: "not accepted" });
  const input = { grantId: grant.grantId, idempotencyKey: key() };
  const [first, replay] = await Promise.all([callOk(B, "delegate", input), callOk(B, "delegate", input)]);
  assert.deepEqual(first, replay);
  assert.equal(first.task.requesterPrincipal, bob.id);
  assert.equal(first.task.ownerPrincipal, alice.id);
  assert.equal(first.receipt.stage, "queued");
  assert.equal(first.attempt.attemptNumber, 1);
  const otherGrant = expect(await rest("grant", { ...grantInput, oauthGrantId: otherB.oauthGrantId }, alice), 200);
  await callDenied(otherB, "inspect", { taskId: first.task.taskId }, "not_found");
  await callDenied(otherB, "delegate", input, "not_found");
  const narrower = expect(await rest("grant", { ...grantInput, scopes: ["discover"] }, alice), 200);
  await callDenied(B, "delegate", { grantId: narrower.grantId, idempotencyKey: key() }, "not_found");
  const otherAllowed = expect(await rest("grant", grantInput, alice), 200);
  await callDenied(B, "delegate", { ...input, grantId: otherAllowed.grantId }, "idempotency_conflict");
  expect(await rest("poll", { workstreamId }, otherA), 404);
  expect(await rest("poll", { workstreamId }, B), 401);
  console.log("PASS exact OAuth grant, owner, device and scoped delegation; concurrency fetches a single queued attempt");

  const queued = async () => expect(await rest("poll", { workstreamId }, A), 200);
  async function deliver(expected) {
    const d = (await queued()).dispatch;
    assert.equal(d.attempt.attemptId, expected.attempt.attemptId);
    assert.equal(d.receipt.stage, "dispatched");
    assert.ok(d.receipt.deliverySeq > expected.receipt.deliverySeq);
    assert.deepEqual((await queued()).dispatch, d);
    const ids = { taskId: d.task.taskId, attemptId: d.attempt.attemptId };
    const receipt = { ...ids, deliverySeq: d.receipt.deliverySeq };
    expect(await rest("receipt", { ...receipt, stage: "delivered" }, otherA), 404);
    expect(await rest("receipt", { ...receipt, stage: "acknowledged" }, A), 409);
    expect(await rest("receipt", { ...receipt, deliverySeq: expected.receipt.deliverySeq, stage: "delivered" }, A), 409);
    const delivered = expect(await rest("receipt", { ...receipt, stage: "delivered" }, A), 200);
    const acknowledged = expect(await rest("receipt", { ...receipt, stage: "acknowledged" }, A), 200);
    assert.ok(delivered.deliverySeq > d.receipt.deliverySeq && acknowledged.deliverySeq > delivered.deliverySeq);
    assert.deepEqual(expect(await rest("receipt", { ...receipt, stage: "delivered" }, A), 200), delivered);
    assert.equal((await queued()).dispatch, null);
    return ids;
  }
  const ids = await deliver(first);
  expect(await rest("result", { ...ids, status: "completed", artifacts: [] }, A), 400);
  const completed = { ...ids, status: "completed" };
  assert.deepEqual(expect(await rest("result", completed, A), 200), completed);
  await stop();
  await start(true);
  assert.deepEqual(await callOk(B, "delegate", input), first);
  assert.deepEqual(expect(await rest("result", completed, A), 200), completed);
  const askRevision = { ...ids, verdict: "changes_requested", idempotencyKey: key() };
  const revised = await callOk(B, "review", askRevision);
  assert.deepEqual(await callOk(B, "review", askRevision), revised);
  assert.equal(revised.revision.task.taskId, ids.taskId);
  assert.equal(revised.revision.attempt.parentAttemptId, ids.attemptId);
  assert.equal(revised.revision.attempt.attemptNumber, 2);
  await callDenied(B, "stop", { ...ids, idempotencyKey: key() }, "stale_attempt");
  expect(await rest("result", completed, A), 409);
  console.log("PASS durable metadata, replay after reopen, distinct delivery stages, and exact-attempt review fencing");

  const next = await deliver(revised.revision);
  const stopInput = { ...next, idempotencyKey: key() };
  const { command } = await callOk(B, "stop", stopInput);
  assert.equal(command.state, "requested");
  assert.equal((await queued()).control.state, "dispatched");
  const control = { ...next, commandId: command.commandId };
  const outcome = { ...next, status: "stopped", stopCommandId: command.commandId };
  expect(await rest("result", outcome, A), 409);
  expect(await rest("control-progress", { ...control, state: "confirmed", scope: "owned_fixture_child" }, A), 409);
  for (const state of ["interrupt_sent", "process_reaped"]) {
    assert.equal(expect(await rest("control-progress", { ...control, state }, A), 200).state, state);
    expect(await rest("result", outcome, A), 409);
  }
  expect(await rest("control-progress", { ...control, state: "confirmed", scope: "owned_process_scope" }, A), 400);
  const confirm = expect(await rest("control-progress", { ...control, state: "confirmed", scope: "owned_fixture_child" }, A), 200);
  assert.equal(confirm.evidence.scope, "owned_fixture_child");
  assert.deepEqual(expect(await rest("result", outcome, A), 200), outcome);
  assert.equal((await callOk(B, "inspect", { taskId: ids.taskId })).task.status, "stopped");
  const expired = expect(await rest("grant", { ...grantInput, ttlSeconds: 1 }, alice), 200);
  await delay(Math.max(0, expired.expiresAt - Date.now()) + 30);
  await callDenied(B, "delegate", { grantId: expired.grantId, idempotencyKey: key() }, "not_found");
  await callDenied(B, "delegate", { grantId: otherGrant.grantId, idempotencyKey: key() }, "not_found");
  const refused = await callOk(B, "delegate", { grantId: grant.grantId, idempotencyKey: key() });
  const refusal = (await queued()).dispatch;
  assert.equal(refusal.attempt.attemptId, refused.attempt.attemptId);
  const failedBeforeAck = { taskId: refusal.task.taskId, attemptId: refusal.attempt.attemptId };
  const refusalReceipt = { ...failedBeforeAck, deliverySeq: refusal.receipt.deliverySeq };
  expect(await rest("receipt", { ...refusalReceipt, stage: "delivered" }, A), 200);
  expect(await rest("result", { ...failedBeforeAck, status: "failed" }, A), 409);
  const rejected = expect(await rest("receipt", { ...refusalReceipt, stage: "rejected" }, A), 200);
  assert.deepEqual(expect(await rest("receipt", { ...refusalReceipt, stage: "rejected" }, A), 200), rejected);
  expect(await rest("receipt", { ...refusalReceipt, stage: "acknowledged" }, A), 409);
  const inspectedRefusal = await callOk(B, "inspect", { taskId: refusal.task.taskId });
  assert.equal(inspectedRefusal.task.status, "failed");
  assert.equal(inspectedRefusal.attempt.status, "failed");
  assert.deepEqual(inspectedRefusal.receipt, rejected);
  console.log("PASS failed pre-ACK launch is durable rejection, never an acknowledged result");
  const blockedInput = { grantId: otherAllowed.grantId, idempotencyKey: key() };
  await callOk(B, "delegate", blockedInput);
  expect(await rest("revoke", { grantId: otherAllowed.grantId }, alice), 200);
  assert.equal((await queued()).dispatch, null);
  await callDenied(B, "delegate", blockedInput, "not_found");
  expect(await rest("revoke", { grantId: grant.grantId }, alice), 200);
  await callDenied(B, "delegate", input, "not_found");
  expect(await rest("result", outcome, A), 404);
  expect(await rest("export", { grantId: otherAllowed.grantId, digest: "a".repeat(64) }, A), 403);
  assert.equal((await rest("export", {}, alice)).json.error, "transfer_disabled");
  console.log("PASS separate STOP evidence, grant expiry/revocation, and independent export denial");
} catch (error) {
  console.error(fixture.logs());
  throw error;
} finally {
  await fixture.cleanup();
}
