import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLocalV3FixtureDispatcher, createLocalV3FixtureOperatorControl, localV3FixtureReceipt,
  LOCAL_V3_ARGUMENT_BYTES, type LocalV3FixtureEffects, type LocalV3FixtureReceipt,
} from "../../src/supervision/mcp/local-v3-fixture.ts";
import { LOCAL_V3_TOOL_NAMES } from "../../src/supervision/mcp/local-v3-listed.ts";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const binding = { owner_id: "owner-local", workstream_id: "ws_docs", session_id: "sess_local", epoch: 2 };
const session = { session_id: "sess_local", workstream_id: "ws_docs", epoch: 2, role: "executor", phase: "idle",
  hook_health: "verified", last_heartbeat_at: 200 } as const;
const send = { target_id: "sess_target", kind: "message", body: "Synthetic fixture message", idempotency_key: "send-1" } as const;
const sendReceipt = { request_id: "req_send", workstream_id: "ws_docs", target_session_id: "sess_target", target_epoch: 1,
  kind: "message", state: "queued" } as const;
const plan = { workstream_id: "ws_docs", goal: "Fix a fixture typo", steps: [{ id: "typo", action: "Fix typo in the fixture heading.", files: ["README.md"] }],
  verify: [{ check: "docs_assertion", expect: "pass" }], replan_if: ["verification_failed"], idempotency_key: "plan-1" };
const planReceipt = { ...sendReceipt, request_id: "req_plan", kind: "dispatch_plan", task_id: "task_docs", round: 1 } as const;
const handback = { task_id: "task_docs", parent_request_id: "req_plan", round: 1, epoch: 2, idempotency_key: "handback-1",
  status: "plan_review", completed_steps: [], verification: "failed", decision_needed: "verification_failed" } as const;
const handbackReceipt = { ...planReceipt, request_id: "req_handback", kind: "handback", parent_request_id: "req_plan",
  handback_status: "plan_review", verification: "failed", decision_needed: "verification_failed" } as const;
const stop = { action: "stop", target_id: "sess_target", epoch: 1, idempotency_key: "stop-1" } as const;

function opts(overrides: Partial<LocalV3FixtureEffects> = {}) {
  const effects: LocalV3FixtureEffects = {
    isCurrent: () => true, sessions: () => [session], proposeSend: () => sendReceipt,
    proposePlan: () => planReceipt, proposeHandback: () => handbackReceipt,
    poll: (_, { id }) => id === "req_send" ? sendReceipt : id === "task_docs" ? planReceipt : null,
    ...overrides,
  };
  return { mode: "local_fixture" as const, binding: { ...binding }, effects };
}
const error = (code: string) => ({ content: [{ type: "text", text: JSON.stringify({ error: code }) }], isError: true });

test("opt-in fixture replaces the catalog without reading effects and exposes six model handlers with metadata only", async () => {
  const calls: unknown[] = [];
  const options = opts({
    isCurrent(scope) { assert.deepEqual(scope, binding); assert.ok(Object.isFrozen(scope)); return true; },
    proposeSend(_, input) { calls.push(input); return sendReceipt; },
    proposePlan(_, input) { calls.push(input); return planReceipt; },
    proposeHandback(_, input) { calls.push(input); return handbackReceipt; },
  });
  assert.throws(() => createLocalV3FixtureDispatcher({ ...options, mode: "default" as never }), /opt-in/);
  const { listTools, callTool } = createLocalV3FixtureDispatcher(options);
  options.binding.owner_id = "other-owner";
  const list = listTools();
  assert.deepEqual(list.tools.map((tool) => tool.name), LOCAL_V3_TOOL_NAMES);
  assert.equal(list.tools.length, 7);
  assert.equal(Buffer.byteLength(JSON.stringify(list)), 4341);
  assert.equal(Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, result: list })), 4375);
  list.tools.length = 0;
  assert.equal(listTools().tools.length, 7);
  const cases = [
    ["align_sessions", {}, { items: [session] }],
    ["align_send", { ...send, wait_sec: 0 }, sendReceipt],
    ["align_dispatch_plan", plan, planReceipt],
    ["align_handback", handback, handbackReceipt],
    ["align_poll", { id: "task_docs" }, planReceipt],
    ["align_inbox", { action: "list" }, { items: [] }],
  ] as const;
  for (const [name, input, expected] of cases) {
    const r = await callTool(name, bytes(input));
    assert.equal(r.isError, undefined, JSON.stringify(r));
    assert.deepEqual(r.structuredContent, expected);
    assert.deepEqual(JSON.parse(r.content[0].text), expected);
    assert.notEqual(r.structuredContent, expected);
  }
  assert.deepEqual(calls, [send, plan, handback]);
  assert.deepEqual(await callTool("align_control", bytes(stop)), error("control_refused"));
  assert.deepEqual(await callTool("align_exec_log", bytes({})), error("unknown_tool"));
});

test("bounds raw arguments before parsing and never invokes write effects for invalid input or mismatched scope", async () => {
  let proposals = 0;
  const { callTool } = createLocalV3FixtureDispatcher(opts({ proposeSend() { proposals++; return sendReceipt; } }));
  const oversized = Buffer.concat([bytes(send), Buffer.alloc(LOCAL_V3_ARGUMENT_BYTES, 32)]);
  const badUtf8 = Buffer.concat([Buffer.from('{"body":"'), Buffer.of(0xff), Buffer.from('"}')]);
  for (const bad of [oversized, badUtf8, Buffer.from("{broken"), bytes(null), bytes({ ...send, owner_id: "forged" }),
    bytes({ ...send, wait_sec: 21 }), bytes({ ...send, body: "é".repeat(2049) })]) {
    assert.deepEqual(await callTool("align_send", bad), error("invalid_arguments"));
  }
  assert.deepEqual(await callTool("align_sessions", bytes({ workstream_id: "ws_other" })), error("not_available"));
  assert.deepEqual(await callTool("align_dispatch_plan", bytes({ ...plan, workstream_id: "ws_other" })), error("not_available"));
  assert.deepEqual(await callTool("align_dispatch_plan", bytes({ ...plan, verify: [{ cmd: "synthetic", expect: "pass" }] })), error("invalid_arguments"));
  assert.deepEqual(await callTool("align_handback", bytes({ ...handback, epoch: 1 })), error("not_available"));
  assert.deepEqual(await callTool("align_inbox", bytes({ action: "accept" })), error("invalid_arguments"));
  assert.deepEqual(await callTool("align_control", bytes({ ...stop, pid: 42 })), error("invalid_arguments"));
  assert.equal(proposals, 0);
});

test("runtime output rejects unscoped fields, payloads, storage receipts, accessors, and wrong poll IDs", async () => {
  const attempts: (() => LocalV3FixtureReceipt | null)[] = [
    () => ({ ...sendReceipt, body: "private synthetic body" }),
    () => ({ ...sendReceipt, workstream_id: "ws_other" }),
    () => ({ ...sendReceipt, target_session_id: "sess_local", target_epoch: 1 }),
    () => ({ ...sendReceipt, request_id: "req_other" }),
    () => ({ ...sendReceipt, state: "pending_consent" as never }),
    () => Object.defineProperty({ ...sendReceipt }, "kind", { get() { assert.fail("property access invoked"); } }),
  ];
  for (const poll of attempts) {
    const { callTool } = createLocalV3FixtureDispatcher(opts({ poll }));
    assert.deepEqual(await callTool("align_poll", bytes({ id: "req_send" })), error("invalid_result"));
  }
  const stored = { ...sendReceipt, sender_id: "owner-local", idempotency_key: "send-1", intent_digest: "a".repeat(64),
    created_at: 100, updated_at: 100, expires_at: 999 };
  assert.deepEqual(localV3FixtureReceipt(stored), sendReceipt);
  const { callTool } = createLocalV3FixtureDispatcher(opts({ poll: () => stored, sessions: () => [{ ...session, transcript: "local only" }],
    proposeSend: () => { throw new Error("private adapter text"); } }));
  assert.deepEqual(await callTool("align_poll", bytes({ id: "req_send" })), error("invalid_result"));
  assert.deepEqual(await callTool("align_sessions", bytes({})), error("invalid_result"));
  assert.deepEqual(await callTool("align_send", bytes(send)), error("fixture_error"));
});

test("bounded wait polls fresh scope, returns terminal metadata, and never changes request identity", async () => {
  let current = true;
  let reads = 0;
  const sent = { ...sendReceipt, state: "completed" } as const;
  const options = opts({ isCurrent: () => current, poll() { reads++; return sent; } });
  const { callTool } = createLocalV3FixtureDispatcher(options);
  const result = await callTool("align_send", bytes({ ...send, wait_sec: 1 }));
  assert.deepEqual(result.structuredContent, sent);
  assert.equal(reads, 1);
  const waiting = callTool("align_send", bytes({ ...send, wait_sec: 1 }));
  current = false;
  assert.deepEqual(await waiting, error("not_available"));
  assert.equal(reads, 1);
  current = true;
  const replaced = createLocalV3FixtureDispatcher(opts({ poll: () => ({ ...sent, target_epoch: 2 }) }));
  assert.deepEqual(await replaced.callTool("align_send", bytes({ ...send, wait_sec: 1 })), error("invalid_result"));
  const task = createLocalV3FixtureDispatcher(opts({ poll: () => (++reads === 2 ? planReceipt : { ...handbackReceipt, state: "completed" }) }));
  assert.equal((await task.callTool("align_poll", bytes({ id: "task_docs", wait_sec: 1 }))).structuredContent?.request_id, "req_handback");
});

test("waiter cap is checked before proposing, cancellation clears slots, and missing receipts do not wait", async () => {
  let proposed = 0;
  const { callTool } = createLocalV3FixtureDispatcher(opts({ proposeSend: () => { proposed++; return sendReceipt; }, poll: () => null }));
  const ac = new AbortController();
  const argument = bytes({ ...send, wait_sec: 20 });
  const pending = Array.from({ length: 8 }, () => callTool("align_send", argument, ac.signal));
  assert.deepEqual(await callTool("align_send", argument), error("busy"));
  assert.equal(proposed, 8);
  ac.abort();
  for (const out of await Promise.all(pending)) assert.deepEqual(out, error("cancelled"));
  assert.deepEqual(await callTool("align_poll", bytes({ id: "req_missing", wait_sec: 20 })), error("not_available"));
});

test("control authority is independently injected; model controls never call it", async () => {
  let approved = false;
  let applies = 0;
  const operator = createLocalV3FixtureOperatorControl({ ...opts(), authorize(scope, input) {
    assert.deepEqual(scope, binding);
    return approved && input.action === "stop" && input.target_id === stop.target_id && input.epoch === stop.epoch;
  }, apply(_, input) { applies++; return { action: "stop", target_id: input.target_id, status: "unconfirmed" }; } });
  assert.deepEqual(await operator(bytes({ ...stop, owner_id: binding.owner_id })), error("invalid_arguments"));
  assert.deepEqual(await operator(bytes(stop)), error("control_refused"));
  approved = true;
  assert.deepEqual(await createLocalV3FixtureDispatcher(opts()).callTool("align_control", bytes(stop)), error("control_refused"));
  assert.equal(applies, 0);
  assert.deepEqual((await operator(bytes(stop))).structuredContent, { action: "stop", target_id: stop.target_id, status: "unconfirmed" });
  assert.equal(applies, 1);
  const wrong = createLocalV3FixtureOperatorControl({ ...opts(), authorize: () => true, apply: () => ({ action: "stop", target_id: "sess_other", status: "confirmed" }) });
  assert.deepEqual(await wrong(bytes(stop)), error("invalid_result"));
});
