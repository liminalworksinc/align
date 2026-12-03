import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexDriver, type CodexFixtureConnection } from "../../src/supervision/coordination/drivers/codex.ts";
import type { HarnessStartContext } from "../../src/supervision/coordination/types.ts";

const scratch = "/synthetic/owner/fixture";
const threadId = "thread-owned";
const turnId = "turn-owned";
const unknown = { kind: "unknown" };
const deadline = { timeout: 2_000 };
type Request = Parameters<CodexFixtureConnection["exchange"]>[0];

function context(signal = new AbortController().signal): HarnessStartContext {
  return {
    task: {
      taskId: "task", workstreamId: "stream", grantId: "grant", requesterPrincipal: "requester",
      ownerPrincipal: "owner", adapterId: "codex-fixture", repoId: "repo", baseSha: "a".repeat(40),
      fixtureKind: "wait_for_stop", activeAttemptId: "attempt", status: "running", createdAt: 0, expiresAt: 2_000,
    },
    attempt: { taskId: "task", attemptId: "attempt", attemptNumber: 1, idempotencyKey: "request", status: "running", createdAt: 0 },
    worktreePath: scratch,
    signal,
  };
}

function fakeServer() {
  const frames: Array<{ method: string; id?: number; params?: unknown }> = [];
  const replies = new Map<number, (reply: unknown) => void>();
  let onMessage: ((message: unknown) => void) | undefined;
  let onDisconnect: (() => void) | undefined;
  const fixtureExit = Promise.withResolvers<void>();
  let generation = Promise.withResolvers<void>();
  function frame(message: typeof frames[number]) {
    frames.push(message);
    generation.resolve();
    generation = Promise.withResolvers<void>();
  }
  const connection: CodexFixtureConnection = {
    kind: "offline_fixture",
    exchange(request) {
      return new Promise((resolve) => {
        replies.set(request.id, resolve);
        frame(request);
      });
    },
    notify: frame,
    observe(message, disconnect) {
      onMessage = message;
      onDisconnect = disconnect;
      return () => { onMessage = undefined; onDisconnect = undefined; };
    },
  };
  return {
    connection,
    frames,
    emit: (message: unknown) => onMessage?.(message),
    exit: () => { fixtureExit.resolve(); onDisconnect?.(); },
    exited: fixtureExit.promise,
    get observing() { return !!onMessage; },
    async call(method: Request["method"]): Promise<Request> {
      while (true) {
        const found = frames.find((item) => item.method === method);
        if (found) return found as Request;
        await generation.promise;
      }
    },
    reply(request: Request, result: unknown, envelope?: unknown) {
      const resolve = replies.get(request.id);
      assert.ok(resolve);
      replies.delete(request.id);
      resolve(envelope ?? { id: request.id, result });
    },
  };
}

type MockServer = ReturnType<typeof fakeServer>;

async function threadStart(server: MockServer) {
  const initialize = await server.call("initialize");
  server.reply(initialize, { userAgent: "fake-codex/0.171.0" });
  return server.call("thread/start");
}

function startedThread() {
  return {
    thread: { id: threadId, ephemeral: true, turns: [], preview: "synthetic-private-preview" },
    cwd: scratch, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false },
    model: "configured-not-observed", modelProvider: "configured-provider",
  };
}

async function turnStart(server: MockServer) {
  const request = await threadStart(server);
  server.reply(request, startedThread());
  return server.call("turn/start");
}

function acceptedTurn() {
  return { turn: { id: turnId, status: "inProgress", items: [{ text: "synthetic-private-item" }] } };
}

function completed(status: string, thread = threadId, turn = turnId) {
  return {
    method: "turn/completed",
    params: { threadId: thread, turn: { id: turn, status, items: [{ text: "synthetic-private-item" }] } },
  };
}

function routed(model: string, thread = threadId, turn = turnId) {
  return { method: "model/rerouted", params: { threadId: thread, turnId: turn, fromModel: "prior-model", toModel: model } };
}

// Advance promise continuations without an arbitrary sleep or waiting for an external service.
async function assertPending(promise: Promise<unknown>) {
  const sentinel = Symbol();
  assert.equal(await Promise.race([promise, Promise.resolve().then(() => sentinel)]), sentinel);
}

test("acknowledges a correlated turn reply, and reports only thread+turn-scoped metadata", deadline, async () => {
  const server = fakeServer();
  const driver = createCodexDriver(() => server.connection);
  const handle = await driver.start(context());
  assert.equal(driver.kind, "codex_app_server");
  const turn = await turnStart(server);
  assert.deepEqual(server.frames.map(({ method }) => method), ["initialize", "initialized", "thread/start", "turn/start"]);
  assert.deepEqual((await server.call("thread/start")).params, {
    cwd: scratch, sandbox: "read-only", approvalPolicy: "never", ephemeral: true,
  });
  assert.equal(turn.params.threadId, threadId);
  assert.deepEqual(Object.keys(turn.params).sort(), ["input", "threadId"]);
  // Even a matching-looking notification cannot assign ownership without the correlated reply.
  server.emit({ method: "turn/started", params: { threadId, ...acceptedTurn() } });
  await assertPending(handle.acknowledged);
  assert.equal(await handle.interrupt(), "unsupported");
  server.reply(turn, acceptedTurn());
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: threadId, model: unknown });
  server.emit(routed("other-thread-model", "unrelated", turnId));
  server.emit(completed("failed", "unrelated", turnId));
  server.emit(completed("failed", threadId, "wrong-turn"));
  server.emit({ method: "item/completed", params: { threadId, turnId, item: { text: "synthetic-private-item", model: "unattested" } } });
  await assertPending(handle.result);
  server.emit(routed("other-turn-model", threadId, "wrong-turn"));
  server.emit(completed("completed"));
  assert.deepEqual(await handle.result, { status: "completed", model: unknown });
  assert.equal(server.observing, false);
  assert.equal(await handle.interrupt(), "unsupported");
});

test("projects early lifecycle events only after the correlated reply binds the turn", deadline, async () => {
  const server = fakeServer();
  const handle = await createCodexDriver(() => server.connection).start(context());
  const turn = await turnStart(server);
  server.emit(completed("failed", threadId, "unowned-turn"));
  server.emit(routed("fixture-provider/model-2"));
  server.emit(completed("completed"));
  await assertPending(handle.result);
  server.reply(turn, acceptedTurn());
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: threadId, model: unknown });
  assert.deepEqual(await handle.result, {
    status: "completed",
    model: { kind: "attested", source: "harness_protocol", modelId: "fixture-provider/model-2" },
  });
});

test("interrupt acknowledgement and protocol terminal are separate from any child exit", deadline, async () => {
  const server = fakeServer();
  const handle = await createCodexDriver(() => server.connection).start(context());
  server.reply(await turnStart(server), acceptedTurn());
  await handle.acknowledged;
  const first = handle.interrupt();
  assert.equal(handle.interrupt(), first);
  const interrupt = await server.call("turn/interrupt");
  assert.deepEqual(interrupt.params, { threadId, turnId });
  await assertPending(first);
  server.reply(interrupt, {});
  assert.equal(await first, "sent");
  await assertPending(handle.result);
  await assertPending(server.exited);
  server.emit(completed("interrupted", "unowned-thread"));
  await assertPending(handle.result);
  server.emit(completed("interrupted"));
  assert.deepEqual(await handle.result, { status: "interrupted", model: unknown });
  await assertPending(server.exited);
  // Simulate eventual connection/child exit; the driver still reports no OS evidence.
  server.exit();
  await server.exited;
  assert.deepEqual(await handle.result, { status: "interrupted", model: unknown });
  assert.equal(server.frames.filter(({ method }) => method === "turn/interrupt").length, 1);
});

test("an interrupted terminal cannot stand in for a rejected interrupt request", deadline, async () => {
  const server = fakeServer();
  const handle = await createCodexDriver(() => server.connection).start(context());
  server.reply(await turnStart(server), acceptedTurn());
  await handle.acknowledged;
  const pending = handle.interrupt();
  const request = await server.call("turn/interrupt");
  server.emit(completed("interrupted"));
  await assertPending(pending);
  assert.equal(server.observing, true);
  server.reply(request, undefined, { id: request.id + 1, result: {} });
  assert.equal(await pending, "failed");
  assert.deepEqual(await handle.result, { status: "interrupted", model: unknown });
  assert.equal(server.observing, false);
});

test("disconnect without a matching terminal never yields interruption or OS stop", deadline, async () => {
  const server = fakeServer();
  const handle = await createCodexDriver(() => server.connection).start(context());
  server.reply(await turnStart(server), acceptedTurn());
  await handle.acknowledged;
  const interrupt = handle.interrupt();
  await server.call("turn/interrupt");
  server.exit();
  assert.equal(await interrupt, "failed");
  assert.deepEqual(await handle.result, { status: "failed", model: unknown });
  assert.equal(server.observing, false);
});

test("fails closed on RPC errors, wrong reply ids or unsupported thread and turn shapes", deadline, async (t) => {
  const variants: Array<{
    name: string; stage: "initialize" | "thread/start" | "turn/start"; reply: (request: Request) => unknown;
  }> = [
    { name: "initialize lacks documented version agent", stage: "initialize", reply: () => ({}) },
    { name: "thread was not ephemeral", stage: "thread/start", reply: () => ({ ...startedThread(), thread: { id: threadId, ephemeral: false, turns: [] } }) },
    { name: "thread already has turns", stage: "thread/start", reply: () => ({ ...startedThread(), thread: { id: threadId, ephemeral: true, turns: [acceptedTurn()] } }) },
    { name: "thread allows networking", stage: "thread/start", reply: () => ({ ...startedThread(), sandbox: { type: "readOnly", networkAccess: true } }) },
    { name: "thread returned a different local directory", stage: "thread/start", reply: () => ({ ...startedThread(), cwd: "/unrelated" }) },
    { name: "turn reply contained an RPC error", stage: "turn/start", reply: (req) => ({ id: req.id, error: { code: -32601, message: "synthetic-private-error" } }) },
    { name: "turn reply has wrong id", stage: "turn/start", reply: (req) => ({ id: req.id + 1, result: acceptedTurn() }) },
    { name: "turn reply identifies another thread", stage: "turn/start", reply: (req) => ({ id: req.id, result: { ...acceptedTurn(), threadId: "unrelated" } }) },
    { name: "turn reply has no positive start state", stage: "turn/start", reply: (req) => ({ id: req.id, result: { turn: { id: turnId, status: "stopped" } } }) },
  ];
  for (const variant of variants) {
    await t.test(variant.name, async () => {
      const server = fakeServer();
      const handle = await createCodexDriver(() => server.connection).start(context());
      if (variant.stage === "initialize") {
        const req = await server.call("initialize");
        server.reply(req, variant.reply(req));
      } else if (variant.stage === "thread/start") {
        const req = await threadStart(server);
        server.reply(req, variant.reply(req));
      } else {
        const req = await turnStart(server);
        server.reply(req, undefined, variant.reply(req));
      }
      await assert.rejects(handle.acknowledged, { message: "Codex fixture protocol declined or unavailable" });
      assert.deepEqual(await handle.result, { status: "failed", model: unknown });
      assert.equal(server.frames.at(-1)?.method, variant.stage);
      assert.equal(await handle.interrupt(), "unsupported");
      assert.equal(server.observing, false);
    });
  }
});

test("abort and inbound approval requests never launch or approve an arbitrary callback", deadline, async () => {
  const first = fakeServer();
  const abort = new AbortController();
  const aborted = await createCodexDriver(() => first.connection).start(context(abort.signal));
  await first.call("initialize");
  abort.abort(new Error("synthetic-private-reason"));
  await assert.rejects(aborted.acknowledged, { message: "Codex fixture protocol declined or unavailable" });
  assert.deepEqual(await aborted.result, { status: "failed", model: unknown });
  assert.deepEqual(first.frames.map(({ method }) => method), ["initialize"]);
  assert.equal(first.observing, false);

  const second = fakeServer();
  const awaiting = await createCodexDriver(() => second.connection).start(context());
  second.reply(await turnStart(second), acceptedTurn());
  await awaiting.acknowledged;
  second.emit({ id: 703, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
  assert.deepEqual(await awaiting.result, { status: "failed", model: unknown });
  assert.equal(second.frames.at(-1)?.method, "turn/start");
  assert.equal(second.observing, false);
});

test("validates the fixed fixture and never reuses a connection for a later attempt", deadline, async () => {
  const first = fakeServer();
  const second = fakeServer();
  let opens = 0;
  const driver = createCodexDriver(() => [first, first, second][opens++]!.connection);
  const input = context();
  await assert.rejects(() => driver.start({ ...input, task: { ...input.task, fixtureKind: "__proto__" as never } }));
  await assert.rejects(() => driver.start({ ...input, attempt: { ...input.attempt, attemptId: "unowned" } }));
  assert.equal(opens, 0);
  const initial = await driver.start(input);
  first.reply(await turnStart(first), acceptedTurn());
  first.emit(completed("completed"));
  await initial.result;

  const revision = {
    ...input,
    task: { ...input.task, activeAttemptId: "attempt-2" },
    attempt: { ...input.attempt, attemptId: "attempt-2", attemptNumber: 2, parentAttemptId: "attempt" },
  };
  await assert.rejects(() => driver.start(revision));
  const revised = await driver.start(revision);
  second.reply(await turnStart(second), acceptedTurn());
  first.emit(completed("failed"));
  await assertPending(revised.result);
  second.emit(completed("completed"));
  assert.deepEqual(await revised.result, { status: "completed", model: unknown });
  assert.ok(second.frames.every(({ method }) => !method.includes("resume")));
});
