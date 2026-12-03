import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgyDriver } from "../../src/supervision/coordination/drivers/agy.ts";
import type { AgyAcpFixtureClient, AgyDriverOptions, AgyFixturePermission } from "../../src/supervision/coordination/drivers/agy.ts";
import type { HarnessHandle, HarnessStartContext } from "../../src/supervision/coordination/types.ts";

function context(number = 1, suffix = "", signal = new AbortController().signal): HarnessStartContext {
  const taskId = `task${suffix}`;
  const attemptId = `attempt-${number}${suffix}`;
  return {
    task: {
      taskId, workstreamId: "workstream", grantId: "grant", requesterPrincipal: "requester", ownerPrincipal: "owner",
      adapterId: "adapter", repoId: "synthetic-repo", baseSha: "a".repeat(40), fixtureKind: "docs_typo",
      activeAttemptId: attemptId, status: "running", createdAt: 1, expiresAt: 99,
    },
    attempt: {
      taskId, attemptId, attemptNumber: number, idempotencyKey: `key-${attemptId}`, status: "running", createdAt: 1,
      ...(number > 1 ? { parentAttemptId: `attempt-${number - 1}${suffix}` } : {}),
    },
    worktreePath: "/synthetic/local-fixture",
    signal,
  };
}

function mock(hello: unknown = { protocolVersion: 1, agentCapabilities: { loadSession: true } }) {
  type Prompt = Parameters<AgyAcpFixtureClient["prompt"]>;
  type Callbacks = Parameters<AgyAcpFixtureClient["initialize"]>[1];
  const callLog: Array<{ method: string; params: unknown }> = [];
  const turns: Array<{ params: Prompt[0]; callbacks: Prompt[1]; reply: PromiseWithResolvers<unknown> }> = [];
  let permission: Callbacks["requestPermission"] | undefined;
  let sessions = 0;
  const client: AgyAcpFixtureClient = {
    kind: "offline_fixture",
    async initialize(params, callbacks) {
      callLog.push({ method: "initialize", params });
      permission = callbacks.requestPermission;
      return hello;
    },
    async newSession(params) {
      callLog.push({ method: "session/new", params });
      return { sessionId: `fixture-session-${++sessions}`, models: { currentModelId: "selected-not-executed" } };
    },
    async loadSession(params) { callLog.push({ method: "session/load", params }); return {}; },
    prompt(params, callbacks) {
      callLog.push({ method: "session/prompt", params });
      const reply = Promise.withResolvers<unknown>();
      turns.push({ params, callbacks, reply });
      return reply.promise;
    },
    async cancel(params) { callLog.push({ method: "session/cancel", params }); },
  };
  return { client, callLog, turns, permission: (request: unknown) => permission?.(request) };
}

const allowOwner = () => true;
const unknown = { kind: "unknown" };
const finish = (turn: ReturnType<typeof mock>["turns"][number]) => turn.reply.resolve({ stopReason: "end_turn" });

async function assertNotAcknowledged(handle: HarnessHandle) {
  // Flush the promise queue and assert before the test explicitly supplies turn evidence.
  let settled = false;
  void handle.acknowledged.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
}

function message(sessionId: string, text: string) {
  return { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } };
}

test("offline only; validates fixture context and fails closed before any ACP method", async () => {
  const fixture = mock();
  assert.throws(() => createAgyDriver({ client: { ...fixture.client, kind: "other" } as unknown as AgyAcpFixtureClient }), /offline/);
  const denied: AgyDriverOptions["requestOwnerPermission"][] = [undefined, () => false, () => Promise.reject(new Error("private")),
    (() => "yes") as unknown as AgyDriverOptions["requestOwnerPermission"]];
  for (const requestOwnerPermission of denied) {
    await assert.rejects(createAgyDriver({ client: fixture.client, requestOwnerPermission }).start(context()), /owner approval/);
  }
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
  const input = context();
  await assert.rejects(driver.start({ ...input, task: { ...input.task, fixtureKind: "constructor" as never } }), /Invalid ACP fixture/);
  await assert.rejects(driver.start({ ...input, task: { ...input.task, activeAttemptId: "not-active" } }), /Invalid ACP fixture/);
  await assert.rejects(driver.start({ ...input, worktreePath: "relative" }), /Invalid ACP fixture/);
  assert.deepEqual(fixture.callLog, []);
});

test("only a fixed user content block is sent; tool requests always cancel; ACK needs turn evidence", async () => {
  const fixture = mock({ protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } });
  const grants: AgyFixturePermission[] = [];
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission(scope) {
    grants.push(scope);
    return scope.ownerPrincipal === "owner";
  } });
  const input = context();
  const handle = await driver.start({ ...input, task: { ...input.task, prompt: "private caller text" } as typeof input.task });
  const [turn] = fixture.turns;
  assert.equal(driver.kind, "agy_acp");
  assert.equal(grants.length, 1);
  assert.equal(grants[0].taskId, input.task.taskId);
  assert.equal(grants[0].attemptId, input.attempt.attemptId);
  assert.equal(grants[0].baseSha, input.task.baseSha);
  assert.ok(Object.isFrozen(grants[0]));
  assert.deepEqual(fixture.callLog.slice(0, 2), [
    { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { method: "session/new", params: { cwd: input.worktreePath, mcpServers: [] } },
  ]);
  assert.deepEqual(Object.keys(turn.params), ["sessionId", "prompt"]);
  assert.deepEqual(Object.keys(turn.params.prompt[0]), ["type", "text"]);
  const text = turn.params.prompt[0].text;
  assert.equal(turn.params.prompt.length, 1);
  assert.match(text, /Read-only offline planner fixture/);
  assert.ok(Buffer.byteLength(text) <= 400);
  assert.ok(!text.includes("private caller text") && !text.includes(input.worktreePath));
  assert.deepEqual(fixture.permission({ sessionId: turn.params.sessionId, options: [{ kind: "allow_once" }] }),
    { outcome: { outcome: "cancelled" } });
  await assertNotAcknowledged(handle);
  turn.callbacks.sessionUpdate(message("different-session", "not current"));
  turn.callbacks.sessionUpdate({ sessionId: turn.params.sessionId, update: { sessionUpdate: "plan" } });
  turn.callbacks.sessionUpdate(message(turn.params.sessionId, ""));
  await assertNotAcknowledged(handle);
  turn.callbacks.sessionUpdate(message(turn.params.sessionId, "private fixture output"));
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: turn.params.sessionId, model: unknown });
  turn.reply.resolve({ stopReason: "end_turn", transcript: "private transcript", modelId: "not attested" });
  assert.deepEqual(await handle.result, { status: "completed", model: unknown });
});

test("only explicitly observed execution provenance for the current turn is attested", async () => {
  const fixture = mock();
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
  const handle = await driver.start(context());
  const [turn] = fixture.turns;
  const { sessionId } = turn.params;
  turn.callbacks.sessionUpdate({ sessionId, update: { sessionUpdate: "current_model_update", modelId: "not-attested" } });
  turn.callbacks.executionModelObserved({ sessionId: "unrelated-session", modelId: "not-attested" });
  turn.callbacks.executionModelObserved({ sessionId, modelId: "invalid model id" });
  turn.callbacks.executionModelObserved({ sessionId, modelId: "fixture:model", providerId: "fixture-provider", text: "private" });
  await assertNotAcknowledged(handle);
  finish(turn);
  const model = { kind: "attested", source: "harness_protocol", modelId: "fixture:model", providerId: "fixture-provider" };
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: sessionId, model });
  assert.deepEqual(await handle.result, { status: "completed", model });
});

test("same driver loads only its exact completed and locally approved predecessor", async () => {
  const fixture = mock();
  const approvals: string[] = [];
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission({ attemptId }) {
    approvals.push(attemptId);
    return true;
  } });
  const first = await driver.start(context());
  await assert.rejects(driver.start(context(2)), /busy/);
  finish(fixture.turns[0]);
  await first.result;
  const second = await driver.start(context(2));
  fixture.turns[0].callbacks.sessionUpdate(message(fixture.turns[0].params.sessionId, "stale update"));
  await assertNotAcknowledged(second);
  finish(fixture.turns[1]);
  const ack = await second.acknowledged;
  assert.equal(ack.harnessSessionId, fixture.turns[0].params.sessionId);
  assert.deepEqual(approvals, ["attempt-1", "attempt-2"]);
  assert.deepEqual(fixture.callLog.filter(({ method }) => method === "session/load"), [
    { method: "session/load", params: { sessionId: ack.harnessSessionId, cwd: context().worktreePath, mcpServers: [] } },
  ]);
});

test("unsupported or unowned revisions always start a fresh session", async () => {
  const unsupported = mock({ protocolVersion: 1, agentCapabilities: { load_session: true, loadSession: "true" } });
  const missingMethod = mock();
  delete missingMethod.client.loadSession;
  const rebound = context(2);
  const cases = [
    { fixture: unsupported, second: context(2) },
    { fixture: missingMethod, second: context(2) },
    { fixture: mock(), second: { ...rebound, worktreePath: "/synthetic/other-fixture" } },
    { fixture: mock(), second: { ...rebound, task: { ...rebound.task, grantId: "different-grant" } } },
    { fixture: mock(), second: context(2, "-other-task") },
  ];
  for (const { fixture, second } of cases) {
    const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
    const first = await driver.start(context());
    finish(fixture.turns[0]);
    await first.result;
    const next = await driver.start(second);
    finish(fixture.turns[1]);
    assert.equal((await next.acknowledged).harnessSessionId, "fixture-session-2");
    assert.equal(fixture.callLog.some(({ method }) => method === "session/load"), false);
  }
});

test("version mismatch, duplicate session IDs, and failed owned loads cannot send a prompt", async () => {
  const wrong = mock({ protocolVersion: 2 });
  await assert.rejects(createAgyDriver({ client: wrong.client, requestOwnerPermission: allowOwner }).start(context()), /protocol/);
  assert.equal(wrong.callLog.length, 1);
  for (const mode of ["duplicate", "load throws", "load malformed", "load wrong session"]) {
    const fixture = mock();
    const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
    const first = await driver.start(context());
    finish(fixture.turns[0]);
    await first.result;
    fixture.client.newSession = async () => ({ sessionId: "fixture-session-1" });
    fixture.client.loadSession = async () => {
      if (mode === "load throws") throw new Error("private backend error");
      if (mode === "load wrong session") return { sessionId: "unrelated-session" };
      return undefined;
    };
    await assert.rejects(driver.start(mode === "duplicate" ? context(1, "-other") : context(2)),
      mode === "duplicate" ? /fresh session/ : /^Error: ACP fixture session load failed$/);
    assert.equal(fixture.turns.length, 1);
  }
});

test("cancel is deduplicated, session-scoped, and distinct from turn or OS STOP evidence", async () => {
  const fixture = mock();
  const controller = new AbortController();
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
  const base = context(1, "", controller.signal);
  const handle = await driver.start({ ...base, task: { ...base.task, fixtureKind: "wait_for_stop" } });
  const [turn] = fixture.turns;
  const { sessionId } = turn.params;
  const sent = handle.interrupt();
  controller.abort();
  assert.deepEqual(await Promise.all([sent, handle.interrupt()]), ["sent", "sent"]);
  assert.deepEqual(fixture.callLog.filter(({ method }) => method === "session/cancel"), [
    { method: "session/cancel", params: { sessionId } },
  ]);
  await assertNotAcknowledged(handle);
  turn.reply.resolve({ stopReason: "cancelled", evidence: { scope: "owned_process_scope" } });
  await assert.rejects(handle.acknowledged, /not acknowledged/);
  assert.deepEqual(await handle.result, { status: "interrupted", model: unknown });
  assert.equal(await handle.interrupt(), "unsupported");
});

test("failed or unsupported cancellation and rejected turns never claim stop or acceptance", async () => {
  for (const cancel of [undefined, async () => { throw new Error("private cancellation detail"); }]) {
    const fixture = mock();
    fixture.client.cancel = cancel;
    const handle = await createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner }).start(context());
    assert.equal(await handle.interrupt(), cancel ? "failed" : "unsupported");
    fixture.turns[0].reply.reject(new Error("private transport error"));
    assert.deepEqual(await handle.result, { status: "failed", model: unknown });
    await assert.rejects(handle.acknowledged, /^Error: ACP fixture turn was not acknowledged$/);
  }
});

test("abort before startup and while owner permission is pending sends nothing", async () => {
  const fixture = mock();
  const controller = new AbortController();
  const permission = Promise.withResolvers<boolean>();
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: () => permission.promise });
  const pending = driver.start(context(1, "", controller.signal));
  controller.abort();
  permission.resolve(true);
  await assert.rejects(pending, /start cancelled/);
  await assert.rejects(driver.start(context(1, "", controller.signal)), /start cancelled/);
  assert.deepEqual(fixture.callLog, []);
});

test("a pending cancellation cannot be retargeted to the next turn even if the first completes", async () => {
  const fixture = mock();
  const cancelled = Promise.withResolvers<void>();
  fixture.client.cancel = ({ sessionId }) => {
    assert.equal(sessionId, "fixture-session-1");
    return cancelled.promise;
  };
  const driver = createAgyDriver({ client: fixture.client, requestOwnerPermission: allowOwner });
  const first = await driver.start(context());
  const sent = first.interrupt();
  await Promise.resolve(); // Let the cancel notification be in flight when the prompt completes.
  finish(fixture.turns[0]);
  assert.deepEqual(await first.result, { status: "completed", model: unknown });
  const second = await driver.start(context(2));
  assert.equal(fixture.turns[1].params.sessionId, "fixture-session-2");
  assert.equal(fixture.callLog.some(({ method }) => method === "session/load"), false);
  cancelled.resolve();
  assert.equal(await sent, "sent");
  finish(fixture.turns[1]);
  await second.result;
});
