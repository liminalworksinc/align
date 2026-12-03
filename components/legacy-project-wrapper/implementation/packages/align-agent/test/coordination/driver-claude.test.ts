import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createClaudeFixtureDriver } from "../../src/supervision/coordination/drivers/claude.ts";
import type { ClaudeFixtureQuery, ClaudeFixtureRequest } from "../../src/supervision/coordination/drivers/claude.ts";
import type { FixtureKind, HarnessStartContext } from "../../src/supervision/coordination/types.ts";

const SESSION = "334fc4ba-fd9b-4878-9ad6-155428381925";
const OTHER_SESSION = "38cc5aac-5f89-4c37-9100-cc2613a13d1c";
const PRIVATE = "private text cannot be returned";
const UNKNOWN = { kind: "unknown" };
const ATTESTED = { kind: "attested", source: "harness_protocol", modelId: "claude-fixture-observed" };

function context(signal: AbortSignal, attemptNumber = 1): HarnessStartContext {
  const attemptId = `attempt-${attemptNumber}`;
  return {
    signal, worktreePath: "/fixture/owned-scratch",
    task: {
      taskId: "task-1", workstreamId: "workstream-1", grantId: "grant-1", requesterPrincipal: "requester-1",
      ownerPrincipal: "owner-1", adapterId: "adapter-1", repoId: "repo-1", baseSha: "a".repeat(40),
      fixtureKind: "wait_for_stop", activeAttemptId: attemptId, status: "running", createdAt: 1, expiresAt: 100,
    },
    attempt: {
      taskId: "task-1", attemptId, attemptNumber, idempotencyKey: `retry-${attemptNumber}`, status: "running",
      createdAt: 1, ...(attemptNumber > 1 ? { parentAttemptId: `attempt-${attemptNumber - 1}` } : {}),
    },
  };
}

function fixture(interrupt?: () => Promise<unknown>) {
  const frames: unknown[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  let closed = 0;
  const query: ClaudeFixtureQuery = {
    kind: "offline_fixture",
    async *[Symbol.asyncIterator]() {
      while (!ended || frames.length) {
        if (frames.length) yield frames.shift();
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    ...(interrupt ? { interrupt } : {}),
    close() { closed++; ended = true; wake?.(); },
  };
  return {
    query,
    push(...values: unknown[]) { frames.push(...values); wake?.(); },
    end() { ended = true; wake?.(); },
    get closed() { return closed; },
  };
}

function init(session = SESSION) {
  return { type: "system", subtype: "init", session_id: session, model: "configured-not-observed", cwd: PRIVATE };
}

function first(request: ClaudeFixtureRequest, session = SESSION, model: unknown = ATTESTED.modelId) {
  return {
    type: "stream_event", session_id: session, parent_tool_use_id: null, user_message_uuid: request.messageId,
    event: { type: "message_start", message: { type: "message", role: "assistant", model, content: [PRIVATE] } },
  };
}

function terminal(request: ClaudeFixtureRequest, session = SESSION) {
  return {
    type: "result", subtype: "success", is_error: false, terminal_reason: "completed", result: PRIVATE,
    session_id: session, user_message_uuid: request.messageId, modelUsage: { "configured-not-observed": {} },
  };
}

function observation<T>(promise: Promise<T>) {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  return () => settled;
}

const bounded = { timeout: 3_000 };

test("Claude fixture ACK requires a correlated turn start; result and model are projected separately", bounded, async () => {
  const stream = fixture();
  let opened!: ClaudeFixtureRequest;
  const driver = createClaudeFixtureDriver((request) => { opened = request; return stream.query; });
  assert.equal(driver.kind, "claude_agent_sdk");
  const handle = await driver.start(context(new AbortController().signal));
  assert.deepEqual(Object.keys(opened).sort(), ["fixtureKind", "messageId", "signal"]);
  assert.equal(opened.fixtureKind, "wait_for_stop");
  const ack = observation(handle.acknowledged);
  const result = observation(handle.result);
  stream.push(init(), { type: "user", isReplay: true, session_id: SESSION, user_message_uuid: opened.messageId },
    { ...first(opened), user_message_uuid: "unrelated-turn" },
    { ...first(opened), parent_tool_use_id: "subagent-parent" },
    { ...first(opened), event: { type: "content_block_delta", delta: PRIVATE } },
    { ...first(opened), event: { type: "message_start", message: { model: ATTESTED.modelId } } },
    { ...terminal(opened), user_message_uuid: "unrelated-turn" });
  await setImmediate();
  assert.equal(ack(), false);
  assert.equal(result(), false);
  stream.push(first(opened));
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: SESSION, model: ATTESTED });
  assert.equal(result(), false);
  stream.push(terminal(opened));
  assert.deepEqual(await handle.result, { status: "completed", model: ATTESTED });
  assert.equal(stream.closed, 1);
  assert.equal(await handle.interrupt(), "failed");
});

test("Only exact completed predecessor can resume, and initialization is not continuation ACK", bounded, async () => {
  const calls: { request: ClaudeFixtureRequest; stream: ReturnType<typeof fixture> }[] = [];
  const driver = createClaudeFixtureDriver((request) => {
    const stream = fixture();
    calls.push({ request, stream });
    return stream.query;
  }, { supportsResume: true });
  const signal = new AbortController().signal;
  const created = await driver.start(context(signal));
  const fresh = calls[0];
  fresh.stream.push(init(), first(fresh.request));
  await created.acknowledged;
  await assert.rejects(driver.start(context(signal, 2)), /No owned/);
  fresh.stream.push(terminal(fresh.request));
  assert.equal((await created.result).status, "completed");
  await assert.rejects(driver.start(context(signal)), /already opened/);

  const next = context(signal, 2);
  await assert.rejects(driver.start({ ...next, task: { ...next.task, grantId: "different" } }), /No owned/);
  await assert.rejects(driver.start({ ...next, attempt: { ...next.attempt, parentAttemptId: "other" } }), /No owned/);
  await assert.rejects(driver.start(context(signal, 3)), /No owned/);
  assert.equal(calls.length, 1);
  const continued = await driver.start(next);
  const resumed = calls[1];
  assert.equal(resumed.request.resume, SESSION);
  assert.notEqual(resumed.request.messageId, fresh.request.messageId);
  resumed.stream.push(init(), first(fresh.request), terminal(fresh.request));
  const settled = observation(continued.acknowledged);
  await setImmediate();
  assert.equal(settled(), false);
  resumed.stream.push({ type: "assistant", session_id: SESSION, user_message_uuid: resumed.request.messageId,
    parent_tool_use_id: null, message: { type: "message", role: "assistant", model: "default", content: [PRIVATE] } }, terminal(resumed.request));
  assert.deepEqual(await continued.acknowledged, { harnessSessionId: SESSION, model: UNKNOWN });
  assert.deepEqual(await continued.result, { status: "completed", model: UNKNOWN });
});

test("Fresh scratch or unsupported resume opens a new session with exact revision lineage", bounded, async () => {
  for (const supportsResume of [false, true]) {
    const calls: ClaudeFixtureRequest[] = [];
    const driver = createClaudeFixtureDriver((request) => {
      const stream = fixture();
      const id = calls.length ? OTHER_SESSION : SESSION;
      calls.push(request);
      stream.push(init(id), first(request, id), terminal(request, id));
      return stream.query;
    }, { supportsResume });
    const signal = new AbortController().signal;
    const revision = { ...context(signal, 2), ...(supportsResume ? { worktreePath: "/fixture/revision-scratch" } : {}) };
    await assert.rejects(driver.start(revision), /No owned/);
    assert.equal(calls.length, 0);
    assert.equal((await (await driver.start(context(signal))).result).status, "completed");
    const fresh = await driver.start(revision);
    assert.equal((await fresh.acknowledged).harnessSessionId, OTHER_SESSION);
    assert.equal((await fresh.result).status, "completed");
    assert.equal(calls[1].resume, undefined);
    assert.notEqual(calls[1].messageId, calls[0].messageId);
  }
});

test("An explicit resume fails closed if the init does not report the resumed ID", bounded, async () => {
  const driver = createClaudeFixtureDriver((request) => {
    const stream = fixture();
    const id = request.resume ? OTHER_SESSION : SESSION;
    stream.push(init(id), first(request, id), terminal(request, id));
    return stream.query;
  }, { supportsResume: true });
  const signal = new AbortController().signal;
  assert.equal((await (await driver.start(context(signal))).result).status, "completed");
  const resumed = await driver.start(context(signal, 2));
  await assert.rejects(resumed.acknowledged, /without turn acknowledgement/);
  assert.deepEqual(await resumed.result, { status: "failed", model: UNKNOWN });
  await assert.rejects(driver.start(context(signal, 3)), /No owned/);
});

test("Foreign session, missing start, malformed and truncated streams cannot complete", bounded, async () => {
  for (const makeFrames of [
    (request: ClaudeFixtureRequest) => [init(), first(request, OTHER_SESSION), terminal(request)],
    (request: ClaudeFixtureRequest) => [init(), terminal(request)],
    (request: ClaudeFixtureRequest) => [first(request), init(), terminal(request)],
    () => [null],
    () => [init()],
  ]) {
    const stream = fixture();
    const driver = createClaudeFixtureDriver((request) => { stream.push(...makeFrames(request)); stream.end(); return stream.query; });
    const handle = await driver.start(context(new AbortController().signal));
    await assert.rejects(handle.acknowledged, /without turn acknowledgement/);
    assert.deepEqual(await handle.result, { status: "failed", model: UNKNOWN });
    assert.equal(stream.closed, 1);
  }
});

test("A new task cannot reuse another task's session or its query handle", bounded, async () => {
  const stream = fixture();
  const driver = createClaudeFixtureDriver((request) => {
    if (!stream.closed) stream.push(init(), first(request), terminal(request));
    return stream.query;
  });
  const original = context(new AbortController().signal);
  const other = { ...original, task: { ...original.task, taskId: "task-other" }, attempt: { ...original.attempt, taskId: "task-other" } };
  assert.equal((await (await driver.start(original)).result).status, "completed");
  await assert.rejects(driver.start(other), /could not be opened/);
  assert.equal(stream.closed, 1);

  const duplicateSession = createClaudeFixtureDriver((request) => {
    const distinct = fixture();
    distinct.push(init(), first(request), terminal(request));
    return distinct.query;
  });
  await (await duplicateSession.start(original)).result;
  const duplicate = await duplicateSession.start(other);
  await assert.rejects(duplicate.acknowledged, /without turn acknowledgement/);
  assert.equal((await duplicate.result).status, "failed");
});

test("Interrupt receipt is independent of a correlated aborted terminal frame", bounded, async () => {
  const receipt = Promise.withResolvers<void>();
  let interrupts = 0;
  const stream = fixture(() => { interrupts++; return receipt.promise; });
  let opened!: ClaudeFixtureRequest;
  const driver = createClaudeFixtureDriver((request) => { opened = request; return stream.query; });
  const handle = await driver.start(context(new AbortController().signal));
  assert.equal(await handle.interrupt(), "failed");
  stream.push(init(), first(opened));
  await handle.acknowledged;
  const interrupt = handle.interrupt();
  const duplicate = handle.interrupt();
  const isTerminal = observation(handle.result);
  await setImmediate();
  assert.equal(interrupts, 1);
  assert.equal(isTerminal(), false);
  receipt.resolve();
  assert.equal(await interrupt, "sent");
  assert.equal(await duplicate, "sent");
  assert.equal(isTerminal(), false);
  stream.push({ ...terminal(opened), subtype: "error_during_execution", is_error: true,
    terminal_reason: "aborted_streaming", errors: [PRIVATE] });
  assert.deepEqual(await handle.result, { status: "interrupted", model: ATTESTED });
  assert.equal(stream.closed, 1);
});

test("Unsupported/rejected interrupt and local abort never invent a terminal protocol event", bounded, async () => {
  for (const [interrupt, expected] of [[undefined, "unsupported"], [async () => { throw new Error(PRIVATE); }, "failed"]] as const) {
    const stream = fixture(interrupt);
    let opened!: ClaudeFixtureRequest;
    const driver = createClaudeFixtureDriver((request) => { opened = request; stream.push(init()); return stream.query; });
    const controller = new AbortController();
    const handle = await driver.start(context(controller.signal));
    await setImmediate();
    assert.equal(await handle.interrupt(), expected);
    assert.equal(observation(handle.result)(), false);
    controller.abort(PRIVATE);
    stream.push(first(opened), terminal(opened));
    assert.equal(opened.signal.aborted, true);
    await assert.rejects(handle.acknowledged, /without turn acknowledgement/);
    assert.deepEqual(await handle.result, { status: "failed", model: UNKNOWN });
    assert.equal(stream.closed, 1);
  }
});

test("Local abort settles an outstanding interrupt without claiming a receipt", bounded, async () => {
  const receipt = Promise.withResolvers<void>();
  const dispatched = Promise.withResolvers<void>();
  const stream = fixture(() => { dispatched.resolve(); return receipt.promise; });
  const driver = createClaudeFixtureDriver((request) => { stream.push(init(), first(request)); return stream.query; });
  const controller = new AbortController();
  const handle = await driver.start(context(controller.signal));
  await handle.acknowledged;
  const interrupt = handle.interrupt();
  await dispatched.promise;
  controller.abort();
  assert.equal(await interrupt, "failed");
  assert.deepEqual(await handle.result, { status: "failed", model: ATTESTED });
  assert.equal(stream.closed, 1);
  receipt.resolve();
});

test("Rejects out-of-scope launch, cancelled start and private fixture open errors", bounded, async () => {
  let opens = 0;
  const driver = createClaudeFixtureDriver(() => { opens++; throw new Error(PRIVATE); });
  const controller = new AbortController();
  const original = context(controller.signal);
  await assert.rejects(driver.start({ ...original, task: { ...original.task, fixtureKind: PRIVATE as FixtureKind } }), /Invalid/);
  await assert.rejects(driver.start({ ...original, attempt: { ...original.attempt, taskId: "foreign" } }), /Invalid/);
  await assert.rejects(driver.start({ ...original, task: { ...original.task, activeAttemptId: "newer" } }), /Invalid/);
  assert.equal(opens, 0);
  await assert.rejects(driver.start(original), { message: "Claude fixture stream could not be opened" });
  controller.abort(PRIVATE);
  await assert.rejects(driver.start(original), { message: "Claude fixture start cancelled" });
  assert.equal(opens, 1);
});

test("Reported model conflicts and SDK errors are not relabelled as a default or a STOP", bounded, async () => {
  const driver = createClaudeFixtureDriver((request) => {
    const stream = fixture(async () => {});
    stream.push(init(), first(request));
    pending = () => stream.push(first(request, SESSION, "different-model"), {
      ...terminal(request), subtype: "error_during_execution", is_error: true, terminal_reason: "api_error", errors: [PRIVATE],
    });
    return stream.query;
  });
  let pending!: () => void;
  const handle = await driver.start(context(new AbortController().signal));
  assert.deepEqual(await handle.acknowledged, { harnessSessionId: SESSION, model: ATTESTED });
  assert.equal(await handle.interrupt(), "sent");
  pending();
  assert.deepEqual(await handle.result, { status: "failed", model: UNKNOWN });
});
