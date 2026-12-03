#!/usr/bin/env node
// Test-only pump: fixed loopback fixture, no live agent, runtime sender or runnable wire input.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";
import { createAgyDriver } from "../packages/align-agent/src/supervision/coordination/drivers/agy.ts";
import { createCodexDriver } from "../packages/align-agent/src/supervision/coordination/drivers/codex.ts";
import { BridgeJournal } from "../packages/align-agent/src/supervision/coordination/journal.ts";
import { BridgeRunner } from "../packages/align-agent/src/supervision/coordination/runner.ts";

assert.equal(process.argv.length, 2, "This rehearsal does not accept arguments");
const { data, start, stop, post, expect, signup, pair, connect, rest, list, callOk, callDenied, key, logs, cleanup } = await createCoordinationFixture();
const scopes = ["discover", "delegate", "review", "stop"];
const fixtureKind = "wait_for_stop";
const idsOf = ({ task, attempt }) => ({ taskId: task.taskId, attemptId: attempt.attemptId });
const adapters = [];
const gitEnv = { HOME: data, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "init.templateDir=", ...args], {
  cwd, env: gitEnv, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
}).trim();

async function workspace(owner, member, name) {
  const { id } = expect(await post("/api/v2/workspaces", { name }, owner), 201);
  const invite = expect(await post(`/api/v2/workspaces/${id}/invites`, { email: member.email, role: "member" }, owner), 201);
  expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, member), 200);
  return id;
}

async function adapter(name, workspaceId, owner, device, requester, driver) {
  const root = path.join(realpathSync(data), `repo-${name}`);
  mkdirSync(root, { mode: 0o700 });
  git(root, "init", "--quiet");
  git(root, "-c", "user.name=Pilot Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Synthetic baseline");
  const repository = { root, baseSha: git(root, "rev-parse", "HEAD"), repoId: `repo_${name.repeat(32)}` };
  const { workstreamId } = expect(await rest("register", {
    workspaceId, adapterId: device.adapterId, repoId: repository.repoId, baseSha: repository.baseSha, fixtureKind,
  }, owner), 200);
  const grantInput = { workstreamId, oauthGrantId: requester.oauthGrantId, scopes, ttlSeconds: 600 };
  const grant = expect(await rest("grant", grantInput, owner), 200);
  const state = path.join(realpathSync(data), `bridge-${name}`);
  const approval = (task) => task.grantId === grant.grantId ? { repository, grant, fixtures: [fixtureKind] } : undefined;
  let journal, runner;
  const histories = new Map();
  const completions = [];
  const reopen = (nextDriver = driver) => {
    journal?.close();
    journal = new BridgeJournal(state);
    runner = new BridgeRunner({ journal, approval, driver: nextDriver });
    assert.equal(runner.recover(), 0);
  };
  const close = async () => { await Promise.allSettled(completions); journal.close(); };
  reopen();
  const poll = async () => expect(await rest("poll", { workstreamId }, device), 200);
  const attemptRequest = (dispatch, stage) => ({ ...idsOf(dispatch), deliverySeq: dispatch.receipt.deliverySeq, stage });
  function checkReceipt(response, dispatch, stage) {
    assert.equal(response.stage, stage);
    assert.equal(response.adapterId, device.adapterId);
    assert.equal(response.taskId, dispatch.task.taskId);
    assert.equal(response.attemptId, dispatch.attempt.attemptId);
    return response;
  }
  function recordReceipt(response) {
    const history = histories.get(response.attemptId) ?? [];
    assert.ok(!history.length || history.at(-1).deliverySeq < response.deliverySeq, "server receipt order");
    histories.set(response.attemptId, [...history, response]);
  }
  const sendReceipt = async (dispatch, stage) => {
    const receipt = checkReceipt(expect(await rest("receipt", attemptRequest(dispatch, stage), device), 200), dispatch, stage);
    recordReceipt(receipt);
    return receipt;
  };
  async function receive(queued) {
    const { dispatch } = await poll();
    assert.deepEqual(idsOf(dispatch), idsOf(queued));
    assert.deepEqual((await poll()).dispatch, dispatch);
    recordReceipt(checkReceipt(queued.receipt, dispatch, "queued"));
    recordReceipt(checkReceipt(dispatch.receipt, dispatch, "dispatched"));
    const claim = runner.start(dispatch);
    assert.equal(claim.started, true);
    completions.push(claim.completion);
    assert.equal(claim.record.delivery, "delivered");
    assert.equal(runner.start(dispatch).started, false);
    assert.equal(expect(await rest("receipt", attemptRequest(dispatch, "acknowledged"), device), 409).error, "invalid_transition");
    const delivered = await sendReceipt(dispatch, "delivered");
    assert.deepEqual(expect(await rest("receipt", attemptRequest(dispatch, "delivered"), device), 200), delivered);
    const { attemptId } = dispatch.attempt;
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const record = journal.get(attemptId);
      if (record.delivery === "acknowledged") { await sendReceipt(dispatch, "acknowledged"); return { dispatch, completion: claim.completion }; }
      if (record.state === "failed") { assert.equal(record.acknowledgment, undefined); return { dispatch, completion: claim.completion }; }
      await delay(10);
    }
    assert.fail("Fixture did not reach positive ACK or a durable launch failure");
  }

  // Only the SQLite outbox drives the publication below; no result is lifted from the driver promise.
  async function flush(dispatch, now, { discardResponse = false } = {}) {
    const identity = idsOf(dispatch);
    const entries = journal.pending(now);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    const { result, deliveryKey } = entry;
    assert.equal(deliveryKey, `result:${identity.attemptId}`);
    assert.deepEqual(result, { ...identity, status: result.status, ...(result.status === "stopped" ? { stopCommandId: result.stopCommandId } : {}) });
    const local = journal.get(identity.attemptId);
    const preAckFailure = local.delivery !== "acknowledged";
    if (preAckFailure) {
      assert.equal(result.status, "failed");
      assert.equal(local.dispatchSeq, dispatch.receipt.deliverySeq);
    }
    const response = preAckFailure
      ? await rest("receipt", { ...identity, deliverySeq: local.dispatchSeq, stage: "rejected" }, device)
      : await rest("result", result, device);
    // Fault injection at the test pump’s receive boundary: real HTTP reaches the server, but the pump does not use the response.
    if (discardResponse) {
      assert.equal(journal.retry(entry, now), true);
      assert.equal(journal.retry(entry, now), false, "retry is compare-and-set");
      return { entry, retryAt: now + 1000 };
    }
    const accepted = expect(response, 200);
    if (preAckFailure) recordReceipt(checkReceipt(accepted, dispatch, "rejected"));
    else assert.deepEqual(accepted, result);
    assert.equal(journal.accept(deliveryKey, now), true);
    assert.deepEqual(journal.pending(now), []);
    return { entry, accepted };
  }

  async function stopAttempt(requester, dispatch, outcome, expectedStages) {
    const identity = idsOf(dispatch);
    const { command: requested } = await callOk(requester, "stop", { ...identity, idempotencyKey: key() });
    assert.equal(requested.state, "requested");
    const { control } = await poll();
    assert.equal(control.commandId, requested.commandId);
    assert.equal(control.state, "dispatched");
    const wrongAttempt = { ...control, attemptId: `wrong_${key()}` };
    await assert.rejects(async () => runner.stop(wrongAttempt), /owned active attempt/);
    const terminal = await runner.stop(control);
    assert.equal(terminal.state, outcome);
    const history = journal.controlHistory(control);
    assert.deepEqual(history.map(({ state }) => state), ["dispatched", ...expectedStages]);
    for (const progress of history.slice(1)) {
      const { state, evidence } = progress;
      const projection = {
        ...identity, commandId: control.commandId, state,
        ...(state === "confirmed" ? { scope: evidence.scope } : state === "unconfirmed" ? { reason: evidence.reason } : {}),
      };
      const reported = expect(await rest("control-progress", projection, device), 200);
      assert.equal(reported.state, state);
      assert.equal(reported.commandId, control.commandId);
    }
    return terminal;
  }
  const publishTerminal = async ({ dispatch, completion }, options) => {
    await completion; // Wake the test pump; the payload comes only from the persisted outbox.
    return flush(dispatch, Date.now(), options);
  };
  const api = { workstreamId, grant, grantInput, poll, receive, flush, publishTerminal, stopAttempt, reopen, close, histories,
    get journal() { return journal; }, get runner() { return runner; } };
  adapters.push(api);
  return api;
}

let allowAgy = true, resumeAgy = 0;
const agyStarts = [];
const agy = createAgyDriver({
  requestOwnerPermission: () => allowAgy,
  client: {
    kind: "offline_fixture",
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
    newSession: ({ cwd, mcpServers }) => {
      assert.deepEqual(mcpServers, []);
      const sessionId = `agy-fixture-${agyStarts.length + 1}`;
      agyStarts.push({ cwd, sessionId });
      return { sessionId };
    },
    loadSession: () => { resumeAgy++; throw new Error("No same-session continuation in the rehearsal"); },
    prompt: ({ sessionId }, { sessionUpdate }) => {
      sessionUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic" } } });
      return { stopReason: "end_turn" };
    },
  },
});

const codexTurns = [];
const codex = createCodexDriver(() => {
  let observe;
  const index = codexTurns.length + 1, threadId = `thread-${index}`, turnId = `turn-${index}`;
  const complete = (status) => observe({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } });
  return {
    kind: "offline_fixture",
    observe(callback) { observe = callback; return () => { observe = undefined; }; },
    notify(value) { assert.deepEqual(value, { method: "initialized" }); },
    exchange({ method, params, id }) {
      if (method === "initialize") return { id, result: { userAgent: "codex-fixture" } };
      if (method === "thread/start") {
        assert.equal(params.approvalPolicy, "never");
        return { id, result: { cwd: params.cwd, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false }, thread: { id: threadId, ephemeral: true, turns: [] } } };
      }
      if (method === "turn/start") {
        assert.equal(params.threadId, threadId);
        codexTurns.push(complete);
        return { id, result: { turn: { id: turnId, status: "inProgress" } } };
      }
      assert.equal(method, "turn/interrupt");
      assert.deepEqual(params, { threadId, turnId });
      complete("interrupted");
      return { id, result: {} };
    },
  };
});

const inspect = (requester, { taskId }) => callOk(requester, "inspect", { taskId });
const delegate = (requester, grantId) => callOk(requester, "delegate", { grantId, idempotencyKey: key() });
const statuses = (adapter, { attemptId }) => adapter.histories.get(attemptId).map(({ stage }) => stage);
const successReceipts = ["queued", "dispatched", "delivered", "acknowledged"];

try {
  await start();
  const alice = await signup("alice"), bob = await signup("bob");
  const [wa, wb] = [await workspace(alice, bob, "Fixture A"), await workspace(bob, alice, "Fixture B")];
  const [deviceA, deviceB] = [await pair(alice, wa), await pair(bob, wb)];
  const [appA, appB] = [await connect(alice, wb), await connect(bob, wa)];
  const otherApp = await connect(bob, wa);
  const otherDevice = await pair(alice, wa);
  const defaultTools = await list(appB);
  assert.ok(!defaultTools.some((name) => name.startsWith("align_coordination_")));
  expect(await rest("register", {}, alice), 404);
  expect(await rest("export", {}, deviceA), 404);
  await callDenied(appB, "delegate", {});
  console.log("PASS default-off REST and MCP; no coordination tools advertised");
  await stop();
  await start(true);
  assert.deepEqual(await list(appA), defaultTools);
  assert.deepEqual(await list(appB), defaultTools);
  const A = await adapter("a", wa, alice, deviceA, appB, agy);
  const B = await adapter("b", wb, bob, deviceB, appA, codex);
  assert.notEqual(A.workstreamId, B.workstreamId);
  assert.notEqual(deviceA.adapterId, deviceB.adapterId);
  const input = { grantId: A.grant.grantId, idempotencyKey: key() };
  await callDenied(otherApp, "delegate", input); // This OAuth app has no coordination grant; tool is not exposed.
  await callDenied(appA, "delegate", input, "not_found");
  expect(await rest("poll", { workstreamId: A.workstreamId }, otherDevice), 404);
  expect(await rest("poll", { workstreamId: B.workstreamId }, deviceA), 404);
  expect(await rest("register", { workstreamId: A.workstreamId }, otherDevice), 403);

  const first = await callOk(appB, "delegate", input);
  assert.deepEqual(await callOk(appB, "delegate", input), first);
  assert.equal(first.task.requesterPrincipal, bob.id);
  assert.equal(first.task.ownerPrincipal, alice.id);
  assert.equal((await B.poll()).dispatch, null);
  const forwardRun = await A.receive(first);
  const { dispatch: forward } = forwardRun;
  assert.deepEqual(statuses(A, forward.attempt), successReceipts);
  expect(await rest("result", { ...idsOf(forward), status: "completed", artifact: "not metadata" }, deviceA), 400);
  expect(await rest("result", { ...idsOf(forward), status: "completed" }, otherDevice), 404);
  const lost = await A.publishTerminal(forwardRun, { discardResponse: true });
  assert.equal(agyStarts.length, 1);
  const committed = await inspect(appB, idsOf(forward));
  assert.equal(committed.task.status, "awaiting_review", "server must have committed before retry");
  assert.equal(committed.attempt.status, "completed");
  A.reopen();
  assert.equal(A.runner.start(forward).started, false);
  assert.deepEqual(A.journal.pending(lost.retryAt - 1), []);
  const { entry: replay, accepted } = await A.flush(forward, lost.retryAt);
  assert.equal(replay.deliveryKey, lost.entry.deliveryKey);
  assert.equal(replay.failures, 1);
  assert.deepEqual(accepted, lost.entry.result);
  assert.deepEqual(await inspect(appB, idsOf(forward)), committed);
  A.reopen();
  assert.deepEqual(A.journal.pending(lost.retryAt + 5000), [], "accepted delivery remains tombstoned after reopen");
  assert.equal(agyStarts.length, 1);
  console.log("PASS forward handoff; ordered receipts; lost result reply, SQLite reopen/retry/dedup; one synthetic launch");

  const reverse = await B.receive(await delegate(appA, B.grant.grantId));
  assert.equal(reverse.dispatch.task.requesterPrincipal, alice.id);
  assert.equal(reverse.dispatch.task.ownerPrincipal, bob.id);
  assert.deepEqual(statuses(B, reverse.dispatch.attempt), successReceipts);
  assert.equal(codexTurns.length, 1);
  codexTurns[0]("completed");
  assert.equal((await B.publishTerminal(reverse)).accepted.status, "completed");
  assert.equal((await inspect(appA, idsOf(reverse.dispatch))).task.status, "awaiting_review");
  console.log("PASS reverse handoff: distinct app, device, workstream, journal and synthetic driver");

  const review = { ...idsOf(forward), verdict: "changes_requested", idempotencyKey: key() };
  const { revision } = await callOk(appB, "review", review);
  assert.deepEqual((await callOk(appB, "review", review)).revision, revision);
  assert.equal(revision.task.taskId, forward.task.taskId);
  assert.notEqual(revision.attempt.attemptId, forward.attempt.attemptId);
  assert.equal(revision.attempt.parentAttemptId, forward.attempt.attemptId);
  assert.equal(revision.attempt.attemptNumber, 2);
  await callDenied(appB, "stop", { ...idsOf(forward), idempotencyKey: key() }, "stale_attempt");
  expect(await rest("result", accepted, deviceA), 409);
  const attempt2 = await A.receive(revision);
  await A.publishTerminal(attempt2);
  assert.equal(agyStarts.length, 2);
  assert.notEqual(agyStarts[0].cwd, agyStarts[1].cwd);
  assert.notEqual(agyStarts[0].sessionId, agyStarts[1].sessionId);
  assert.equal(resumeAgy, 0);
  console.log("PASS same task / parent-linked attempt 2 in fresh scratch and fresh session; stale attempt fenced");

  allowAgy = false;
  const denied = await A.receive(await delegate(appB, A.grant.grantId));
  const deniedIds = idsOf(denied.dispatch);
  expect(await rest("result", { ...deniedIds, status: "failed" }, deviceA), 409);
  const lostRejection = await A.publishTerminal(denied, { discardResponse: true });
  const rejected = await inspect(appB, deniedIds);
  assert.equal(rejected.task.status, "failed");
  assert.equal(rejected.receipt.stage, "rejected");
  A.reopen();
  assert.equal(A.runner.start(denied.dispatch).started, false);
  const rejectionReplay = await A.flush(denied.dispatch, lostRejection.retryAt);
  assert.deepEqual(rejectionReplay.accepted, rejected.receipt);
  assert.equal(rejectionReplay.entry.failures, 1);
  assert.deepEqual(statuses(A, denied.dispatch.attempt), ["queued", "dispatched", "delivered", "rejected"]);
  assert.equal(agyStarts.length, 2);
  console.log("PASS pre-ACK refusal: no harness start or invented ACK; rejected receipt replay commits failed outbox");

  A.reopen(null); // Locally choose the built-in, fixed owned child; not a dispatch parameter.
  const owned = await A.receive(await delegate(appB, A.grant.grantId));
  const scoped = await A.stopAttempt(appB, owned.dispatch, "confirmed", ["interrupt_sent", "process_reaped", "confirmed"]);
  assert.equal(scoped.evidence.scope, "owned_fixture_child");
  assert.deepEqual((await A.publishTerminal(owned)).accepted, { ...idsOf(owned.dispatch), status: "stopped", stopCommandId: scoped.commandId });
  const stopped = await inspect(appB, idsOf(owned.dispatch));
  assert.equal(stopped.task.status, "stopped");
  assert.equal(stopped.control.evidence.scope, "owned_fixture_child");

  const protocol = await B.receive(await delegate(appA, B.grant.grantId));
  const unconfirmed = await B.stopAttempt(appA, protocol.dispatch, "unconfirmed", ["interrupt_sent", "unconfirmed"]);
  assert.equal(unconfirmed.evidence.reason, "scope_unknown");
  expect(await rest("result", { ...idsOf(protocol.dispatch), status: "stopped", stopCommandId: unconfirmed.commandId }, deviceB), 409);
  assert.equal((await B.publishTerminal(protocol)).accepted.status, "failed");
  assert.equal((await inspect(appA, idsOf(protocol.dispatch))).control.state, "unconfirmed");
  console.log("PASS separate STOP outcomes: scoped OS-confirmed fixed child vs protocol-only unconfirmed");

  const expired = expect(await rest("grant", { ...A.grantInput, ttlSeconds: 1 }, alice), 200);
  const beforeRevoke = { grantId: B.grant.grantId, idempotencyKey: key() };
  await callOk(appA, "delegate", beforeRevoke);
  expect(await rest("revoke", { grantId: B.grant.grantId }, bob), 200);
  assert.equal((await B.poll()).dispatch, null);
  await callDenied(appA, "delegate", beforeRevoke); // Its only coordination grant is gone, so the tool is no longer exposed.
  await delay(Math.max(0, expired.expiresAt - Date.now()) + 20);
  await callDenied(appB, "delegate", { grantId: expired.grantId, idempotencyKey: key() }, "not_found");
  assert.equal(expect(await rest("export", {}, deviceA), 403).error, "transfer_disabled");
  await callDenied(appB, "delegate", { ...input, idempotencyKey: key(), prompt: "not metadata" });
  console.log("PASS wrong OAuth/workstream/device, expired and revoked grants, and independent above-metadata denial");
} catch (error) {
  console.error(logs());
  throw error;
} finally {
  try { await Promise.all(adapters.map((a) => a.close())); }
  finally { await cleanup(); }
}
