import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EXAMPLE_SCOPE, LOCAL_FALLBACK, REVIEW_EXAMPLE, WEB_EXAMPLE } from "../../src/supervision/harness/fixture-examples.ts";
import type { Control, FixtureCallResult, Observation, Scenario } from "./rehearsal/stdio-review-fixture.ts";

const tool = "align_fixture_conversation";
const protocolVersion = "2025-06-18";
const hello = { protocolVersion, capabilities: {}, clientInfo: { name: "fixture-test", version: "0.0.0" } };
const childPath = fileURLToPath(new URL("./rehearsal/stdio-review-child.ts", import.meta.url));
const timeout = () => ({ signal: AbortSignal.timeout(4_000) });

function start(t: TestContext, scenario: Scenario = "review") {
  // No inherited flags, environment, launch configuration, or test-supplied paths.
  const child = fork(childPath, [scenario], { execArgv: [], env: {}, stdio: ["pipe", "pipe", "pipe", "ipc"] });
  const input = child.stdin!, output = child.stdout!, stderr = child.stderr!;
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  const closed = once(child, "close");
  void closed.catch(() => {}); // t.after surfaces any SpawnError even if the first request also fails.
  let normalClose = false;
  let stderrText = "";
  stderr.setEncoding("utf8").on("data", (chunk: string) => { stderrText = (stderrText + chunk).slice(-4_096); });
  t.after(async () => {
    lines.close();
    input.destroy();
    if (!normalClose && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  let id = 0;
  function notify(method: string, params?: object) {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
  async function request(method: string, params?: object, fragment = false) {
    const response = once(lines, "line", timeout());
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`;
    if (fragment) await new Promise<void>((resolve, reject) => {
      input.write(frame.slice(0, 9), error => error ? reject(error) : resolve());
    });
    input.write(fragment ? frame.slice(9) : frame);
    const wire: string = (await response)[0];
    assert.ok(Buffer.byteLength(wire) < 4_096);
    const reply = JSON.parse(wire);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply as { result?: unknown; error?: { code: number; message: string } };
  }
  async function initialize() {
    assert.deepEqual(await request("initialize", hello, true), { jsonrpc: "2.0", id,
      result: { protocolVersion, serverInfo: { name: "align-stdio-review-rehearsal", version: "0.0.0" }, capabilities: { tools: {} } } });
    notify("notifications/initialized");
  }
  async function call(action: string, params: object = {}, name = tool) {
    const reply = await request("tools/call", { name, arguments: { action, ...params } });
    assert.equal(reply.error, undefined);
    const result = reply.result as FixtureCallResult;
    assert.equal(result.structuredContent.mode, "fixture_only");
    assert.equal(result.isError, result.structuredContent.status === "invalid_request");
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.ok(result.content[0].text.startsWith(result.structuredContent.message));
    return result.structuredContent;
  }
  async function ipc(command: Control): Promise<unknown> {
    const response = once(child, "message", timeout());
    child.send(command);
    const [reply] = await response;
    assert.deepEqual(Object.keys(reply).sort(), ["control", "result"]);
    assert.equal(reply.control, command);
    return reply.result;
  }
  async function finish() {
    input.end();
    const result = await Promise.race([closed, once(AbortSignal.timeout(4_000), "abort").then(() => { throw new Error("Fixture child did not exit on EOF"); })]);
    normalClose = true;
    assert.deepEqual(result, [0, null], stderrText);
    assert.equal(stderrText, "");
  }
  return { request, initialize, notify, call, finish,
    async control(command: Exclude<Control, "observe">) { const result = await ipc(command); assert.equal(typeof result, "boolean"); return result; },
    async observe() { return await ipc("observe") as Observation; } };
}

type Rehearsal = ReturnType<typeof start>;
async function prepare(f: Rehearsal) {
  await f.initialize();
  assert.equal((await f.call("prepare", { example: REVIEW_EXAMPLE })).status, "prepared");
  const prepared = await f.call("receipt");
  assert.equal(prepared.receipt?.turn, 0);
  assert.equal(prepared.receipt?.dispatch, "not_sent");
  const challenge = await f.call("request_confirmation");
  assert.equal(challenge.status, "confirmation_requested");
  assert.match(challenge.message, /cannot approve/);
}

test("stdio MCP requires initialization and lists only closed fixture choices", async (t) => {
  const f = start(t);
  assert.equal((await f.request("tools/list")).error?.code, -32002);
  assert.equal((await f.request("initialize", { ...hello, protocolVersion: "other" })).error?.code, -32602);
  assert.ok((await f.request("initialize", hello, true)).result);
  assert.equal((await f.request("tools/list")).error?.code, -32002);
  f.notify("notifications/initialized");
  const listed = (await f.request("tools/list", {})).result as { tools: { name: string; inputSchema: { oneOf: object[] } }[] };
  assert.deepEqual(listed.tools.map(({ name }) => name), [tool]);
  assert.deepEqual(listed.tools[0].inputSchema.oneOf, [
    { type: "object", properties: { action: { const: "prepare" }, example: { enum: [REVIEW_EXAMPLE, WEB_EXAMPLE] } }, required: ["action", "example"], additionalProperties: false },
    { type: "object", properties: { action: { const: "follow_up" }, question: { enum: ["returning_reader", "next_action"] } }, required: ["action", "question"], additionalProperties: false },
    { type: "object", properties: { action: { enum: ["request_confirmation", "start_review", "receipt", "end_review", "pause_handoffs", "resume_handoffs", "request_held_confirmation", "withdraw_handoff"] } }, required: ["action"], additionalProperties: false },
  ]);
  assert.equal((await f.request("resources/list")).error?.code, -32601);
  assert.equal((await f.request("initialize", hello)).error?.code, -32600);
  assert.equal((await f.observe()).coreCalls, 0);
  await f.finish();
});

test("no Goal or agent approval: two separately granted exact turns, receipt, cap, and end", async (t) => {
  const f = start(t);
  assert.equal(await f.control("approve_review"), false);
  await prepare(f);
  assert.equal((await f.call("start_review")).status, "confirmation_required");
  assert.equal((await f.call("approve_review")).status, "invalid_request");
  assert.equal((await f.call("start_review", { approve: true })).status, "invalid_request");
  assert.equal((await f.call("prepare", { example: REVIEW_EXAMPLE, goal: "fixture goal" })).status, "invalid_request");
  assert.equal((await f.call("follow_up", { question: "an unlisted example" })).status, "invalid_request");
  assert.equal((await f.call("start_review", {}, "approve_review")).status, "invalid_request");
  f.notify("approve_review");
  f.notify("tools/call", { name: tool, arguments: { action: "end_review" } });
  assert.equal((await f.request("approve_review")).error?.code, -32601);
  assert.equal(await f.control("stage_exact_turn"), false);
  assert.equal((await f.observe()).leaseState, "prepared");
  assert.equal(await f.control("approve_review"), true);
  assert.equal(await f.control("approve_review"), false);
  assert.equal((await f.call("start_review")).status, "confirmation_required");
  assert.deepEqual((await f.observe()).receipts, []);
  assert.equal(await f.control("stage_exact_turn"), true);
  const first = await f.call("start_review");
  assert.equal(first.status, "result_used");
  assert.match(first.message, /local use only.*No result was returned/);
  assert.equal((await f.call("follow_up", { question: "returning_reader" })).status, "confirmation_required");
  assert.equal(await f.control("stage_exact_turn"), true);
  assert.equal((await f.call("follow_up", { question: "next_action" })).status, "confirmation_required");
  assert.equal((await f.call("follow_up", { question: "returning_reader" })).status, "result_used");
  assert.equal(await f.control("stage_exact_turn"), false);
  assert.equal((await f.call("follow_up", { question: "next_action" })).status, "scope_unavailable");
  assert.deepEqual((await f.call("receipt")).receipt, { scope: "generated_fixture", origin: EXAMPLE_SCOPE.from,
    reviewer: EXAMPLE_SCOPE.to, destination: EXAMPLE_SCOPE.destination, turn: 2, status: "result_used", dispatch: "simulated_send" });
  const observed = await f.observe();
  assert.equal(observed.attempted, 2);
  assert.equal(observed.distinctInputs, 2);
  assert.equal(observed.distinctIds, 8); // Two outbound plus two local-return decision/grant pairs.
  assert.equal(observed.distinctDispatches, 2);
  assert.equal(observed.localUses, 2);
  assert.equal(observed.leaseState, "exhausted");
  assert.deepEqual(observed.receipts.map(({ status, round }) => [status, round]), [["sent", 1], ["result_used", 1], ["sent", 2], ["result_used", 2]]);
  const end = await f.call("end_review");
  assert.equal(end.status, "ended");
  assert.match(end.message, /Runtime stop is not verified/);
  assert.deepEqual((await f.observe()).stop, { localDispatch: "blocked", wholeScope: "unverified" });
  assert.equal((await f.call("start_review")).status, "review_unavailable");
  await f.finish();
});

test("end revokes an active fixture lease and prevents its staged turn", async (t) => {
  const f = start(t);
  await prepare(f);
  assert.equal(await f.control("approve_review"), true);
  assert.equal(await f.control("stage_exact_turn"), true);
  assert.equal((await f.observe()).leaseState, "active");
  const end = await f.call("end_review");
  assert.equal(end.status, "ended");
  assert.match(end.message, /Runtime stop is not verified/);
  assert.equal((await f.call("start_review")).status, "review_unavailable");
  const observed = await f.observe();
  assert.equal(observed.leaseState, "revoked");
  assert.equal(observed.attempted, 0);
  assert.deepEqual(observed.receipts, []);
  assert.deepEqual(observed.stop, { localDispatch: "blocked", wholeScope: "unverified" });
  await f.finish();
});

test("a cancelled fixture decision cannot authorize a turn", async (t) => {
  const f = start(t);
  await prepare(f);
  assert.equal(await f.control("cancel_review"), false);
  assert.equal(await f.control("approve_review"), false);
  assert.equal((await f.call("start_review")).status, "confirmation_required");
  assert.deepEqual((await f.observe()).receipts, []);
  await f.finish();
});

test("checkout drift after exact staging denies the send without rebinding", async (t) => {
  const f = start(t);
  await prepare(f);
  assert.equal(await f.control("approve_review"), true);
  assert.equal(await f.control("stage_exact_turn"), true);
  assert.equal(await f.control("drift"), true);
  assert.equal((await f.call("start_review")).status, "scope_unavailable");
  assert.equal((await f.call("start_review")).status, "review_unavailable");
  const observed = await f.observe();
  assert.equal(observed.attempted, 0);
  assert.deepEqual(observed.receipts, []);
  await f.finish();
});

test("Claude Web refuses before core calls; cloud return is discarded with no alternate route", async (t) => {
  const f = start(t, "cloud_return");
  await f.initialize();
  const web = await f.call("prepare", { example: WEB_EXAMPLE });
  assert.equal(web.status, "unverified_origin");
  assert.match(web.message, /hasn't attached/);
  assert.equal((await f.call("receipt")).status, "no_receipt");
  assert.equal((await f.observe()).coreCalls, 0);
  assert.equal((await f.call("prepare", { example: REVIEW_EXAMPLE })).status, "prepared");
  assert.equal((await f.call("request_confirmation")).status, "confirmation_requested");
  assert.equal(await f.control("approve_review"), true);
  assert.equal(await f.control("stage_exact_turn"), true);
  const blocked = await f.call("start_review");
  assert.equal(blocked.status, "result_discarded");
  assert.equal(blocked.localFallback, LOCAL_FALLBACK);
  assert.equal((await f.call("receipt")).receipt?.dispatch, "simulated_send");
  assert.equal((await f.call("follow_up", { question: "returning_reader" })).status, "review_unavailable");
  const observed = await f.observe();
  assert.equal(observed.localUses, 0);
  assert.deepEqual(observed.receipts.map(({ status }) => status), ["sent", "result_discarded"]);
  await f.finish();
});

test("modeled Pause and Resume leave the held item untouched; Withdraw is independent", async (t) => {
  const f = start(t, "held_handoff");
  await prepare(f);
  assert.equal(await f.control("approve_review"), true);
  assert.equal(await f.control("stage_exact_turn"), true);
  assert.equal((await f.call("resume_handoffs")).status, "not_paused");
  assert.equal((await f.call("pause_handoffs")).status, "paused");
  assert.equal((await f.call("request_held_confirmation")).status, "held");
  assert.equal((await f.observe()).heldRequests, 0);
  assert.equal((await f.call("resume_handoffs")).status, "resumed");
  assert.equal((await f.call("start_review")).status, "review_unavailable");
  assert.equal((await f.observe()).handoff, "held");
  assert.equal((await f.call("request_held_confirmation")).status, "confirmation_requested");
  assert.equal((await f.observe()).handoff, "held");
  assert.equal((await f.call("pause_handoffs")).status, "paused");
  assert.equal((await f.call("withdraw_handoff")).status, "withdrawn");
  const observed = await f.observe();
  assert.equal(observed.handoff, "withdrawn");
  assert.equal(observed.heldRequests, 1);
  assert.deepEqual(observed.receipts, []);
  await f.finish();
});

test("unconfirmed handoff operations stay unknown, and delivery is too late to withdraw", async (t) => {
  const unknown = start(t);
  await unknown.initialize();
  assert.equal((await unknown.call("pause_handoffs")).status, "pause_local");
  assert.equal((await unknown.call("resume_handoffs")).status, "resume_unknown");
  assert.equal((await unknown.call("request_held_confirmation")).status, "held");
  assert.equal((await unknown.call("withdraw_handoff")).status, "withdrawal_unknown");
  assert.deepEqual((await unknown.observe()).receipts, []);
  await unknown.finish();
  const delivered = start(t, "delivered_handoff");
  await delivered.initialize();
  assert.equal((await delivered.call("withdraw_handoff")).status, "too_late");
  assert.equal((await delivered.observe()).handoff, "delivered");
  await delivered.finish();
});
