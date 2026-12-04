import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { LOCAL_REVIEW_FIXTURE_SCOPE, type LocalReviewStatusPorts } from "../../src/supervision/harness/local-review-session.ts";
import { localV3HarnessToolsListResult, localV3ToolsListResult } from "../../src/supervision/mcp/local-v3-listed.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { serveV3HarnessStdio, V3_HARNESS_FRAME_BYTES, V3_HARNESS_FRAME_LIMIT } from "../../src/supervision/mcp/v3-harness-tools.ts";

const noStatus = () => null;
const emptyPorts: LocalReviewStatusPorts = {
  verifier: noStatus, lease: noStatus, issuer: noStatus, broker: noStatus, relay: noStatus,
};
const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic-client", version: "1" } };
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
const request = (id: number, method: string, params?: object) => ({ jsonrpc: "2.0" as const, id, method, params });
const call = (id: number, name: string, args?: unknown) => request(id, "tools/call", { name, arguments: args });
const PREPARE = "align_review_prepare";
const POLL = "align_review_poll";
const FOREIGN_DRAFT = "00000000-0000-4000-a000-000000000001";
const encode = (r: unknown) => `${JSON.stringify(r)}\n`;

function memoryWire(ports: LocalReviewStatusPorts = emptyPorts, optIn = true) {
  const responses: any[] = [];
  const output = new Writable({ write(chunk, _encoding, complete) { responses.push(JSON.parse(String(chunk))); complete(); } });
  const run = (chunks: Buffer[], options: Parameters<typeof serveV3HarnessStdio>[2] = { optIn, syntheticStatusPorts: ports }) =>
    serveV3HarnessStdio(Readable.from(chunks), output, options);
  return { responses, run };
}

function childWire(ports: string, t: TestContext) {
  const moduleUrl = new URL("../../src/supervision/mcp/v3-harness-tools.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { serveV3HarnessStdio } from ${JSON.stringify(moduleUrl)};
    const noStatus = () => null;
    const ports = { verifier:noStatus, lease:noStatus, issuer:noStatus, broker:noStatus, relay:noStatus };
    ${ports}
    const end = await serveV3HarnessStdio(process.stdin, process.stdout, {optIn:true, syntheticStatusPorts:ports});
    if (end !== 'eof') process.exitCode = 1;
  `], { stdio: ["pipe", "pipe", "pipe"], env: {} });
  const close = once(child, "close");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const send = (msg: unknown) => child.stdin.write(encode(msg));
  const reply = async () => {
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value);
  };
  return { send, reply, finish: async () => { child.stdin.end(); assert.deepEqual(await close, [0, null], stderr); assert.equal(stderr, ""); } };
}

function toolError(response: any, error: string) {
  assert.deepEqual(response.result, { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true });
}

test("default MCP discovery keeps nine tools and byte count; legacy v3 discovery stays separate", async () => {
  const { response } = await handleRpc(null!, null, null, request(1, "tools/list"));
  const { result } = response as { result: { tools: { name: string }[] } };
  assert.deepEqual(result.tools.map(tool => tool.name), ["align_brief", "align_exec_log", "align_steering", "align_spend",
    "align_collisions", "align_steer", "align_guardrail", "align_control", "align_project"]);
  assert.equal(Buffer.byteLength(JSON.stringify(result)), 4399);
  const defaultCall = await handleRpc(null!, null, null, call(2, PREPARE));
  assert.equal((defaultCall.response as any).result.isError, true);
  assert.equal(localV3ToolsListResult().tools.length, 7);
  assert.deepEqual(localV3HarnessToolsListResult().tools.map(tool => tool.name), [PREPARE, POLL]);
});

test("strict opt-in and every local status capability required before reading frames", async () => {
  const wire = memoryWire();
  const initFrame = Buffer.from(encode(request(1, "initialize", init)));
  for (const options of [{}, { optIn: true }, { optIn: false, syntheticStatusPorts: emptyPorts },
    { optIn: true, syntheticStatusPorts: { ...emptyPorts, broker: null! } }]) {
    assert.equal(await wire.run([initFrame], options), "disabled");
  }
  assert.deepEqual(wire.responses, []);
});

test("spawned stdio negotiates discovery and prepares an inert, idempotent draft", { timeout: 5000 }, async t => {
  const wire = childWire(`for (const source of Object.keys(ports)) ports[source] = () => { throw Error('unused'); };`, t);
  wire.send(request(1, "initialize", init));
  assert.equal((await wire.reply()).result.protocolVersion, init.protocolVersion);
  wire.send(request(2, "tools/list"));
  assert.equal((await wire.reply()).error.code, -32002);
  wire.send(ready);
  wire.send(request(3, "tools/list"));
  assert.deepEqual((await wire.reply()).result, localV3HarnessToolsListResult());
  wire.send(call(4, PREPARE));
  const draft = (await wire.reply()).result.structuredContent;
  assert.deepEqual(draft, { review_id: draft.review_id, mode: "synthetic_local", draft: "prepared", grants_authority: false });
  wire.send(call(5, PREPARE, {}));
  assert.deepEqual((await wire.reply()).result.structuredContent, draft);
  wire.send(call(6, POLL, { review_id: draft.review_id }));
  const status = (await wire.reply()).result.structuredContent.status;
  assert.deepEqual(status.verifier, { last_confirmed: null, observation: "unavailable" });
  assert.deepEqual(status.broker, { last_confirmed: null, observation: "not_checked" });
  await wire.finish();
});

test("a new stdio connection does not recover or resume an old draft", { timeout: 5000 }, async t => {
  const first = childWire("", t);
  first.send(request(1, "initialize", init)); await first.reply();
  first.send(ready);
  first.send(call(2, PREPARE));
  const { review_id } = (await first.reply()).result.structuredContent;
  await first.finish();

  const second = childWire("", t);
  second.send(request(1, "initialize", init)); await second.reply();
  second.send(ready);
  second.send(call(2, PREPARE));
  assert.notEqual((await second.reply()).result.structuredContent.review_id, review_id);
  second.send(call(3, POLL, { review_id }));
  toolError(await second.reply(), "draft_unavailable");
  await second.finish();
});

test("prepare reads no status and only a local author observation permits downstream status reads", { timeout: 5000 }, async () => {
  const output: any[] = [];
  const input = new Readable({ read() {} });
  const responses = new Writable({ write(chunk, _encoding, complete) { output.push(JSON.parse(String(chunk))); this.emit("response"); complete(); } });
  const reads: string[] = [];
  let state: "lease_confirmation_observed" | "author_confirmation_observed" = "lease_confirmation_observed";
  const ports: LocalReviewStatusPorts = {
    verifier: binding => {
      reads.push("verifier");
      assert.deepEqual(binding.scope, LOCAL_REVIEW_FIXTURE_SCOPE);
      assert.ok(Object.isFrozen(binding) && Object.isFrozen(binding.scope));
      return { revision: state === "lease_confirmation_observed" ? 1 : 2, state };
    },
    lease: () => { reads.push("lease"); return { revision: 1, state: "active" }; },
    issuer: () => { reads.push("issuer"); return { revision: 1, state: "not_issued" }; },
    broker: () => { reads.push("broker"); return { revision: 1, state: "not_sent" }; },
    relay: () => { reads.push("relay"); return null; },
  };
  const serving = serveV3HarnessStdio(input, responses, { optIn: true, syntheticStatusPorts: ports });
  const rpc = async (message: unknown) => {
    const received = once(responses, "response");
    input.push(encode(message), "utf8");
    await received;
    return output.at(-1);
  };
  await rpc(request(1, "initialize", init));
  input.push(encode(ready), "utf8");
  toolError(await rpc(call(2, POLL, { review_id: FOREIGN_DRAFT })), "draft_unavailable");
  const { review_id } = (await rpc(call(3, PREPARE))).result.structuredContent;
  assert.deepEqual(reads, []);
  toolError(await rpc(call(4, POLL, { review_id: FOREIGN_DRAFT })), "draft_unavailable");
  assert.deepEqual(reads, []);
  const poll = (id: number) => rpc(call(id, POLL, { review_id }));
  const preAuthor = (await poll(5)).result.structuredContent;
  assert.deepEqual(reads, ["verifier", "lease"]);
  assert.equal(preAuthor.grants_authority, false);
  for (const source of ["issuer", "broker", "relay"]) assert.deepEqual(preAuthor.status[source], { last_confirmed: null, observation: "not_checked" });
  state = "author_confirmation_observed";
  const observed = (await poll(6)).result.structuredContent;
  assert.deepEqual(reads.slice(2), ["verifier", "lease", "issuer", "broker", "relay"]);
  assert.equal(observed.status.broker.last_confirmed, "not_sent");
  assert.deepEqual(observed.status.relay, { last_confirmed: null, observation: "unavailable" });
  input.push(null);
  assert.equal(await serving, "eof");
});

test("spawned poll shows last-confirmed state without inferring no-send, delivery, or STOP", { timeout: 5000 }, async t => {
  const wire = childWire(`
    let poll = 0;
    ports.verifier = () => (++poll < 6 ? {revision:1,state:'author_confirmation_observed'} : null);
    ports.lease = () => poll === 1 ? {revision:1,state:'active'} : {revision:2,state:'revoked'};
    ports.broker = () => {
      if (poll === 1) return {revision:2,state:'send_unknown'};
      if (poll === 2) return {revision:1,state:'not_sent'};
      if (poll === 3) return {revision:2,state:'sent'};
      if (poll === 4) throw Error('fixture detail not projected');
      return {revision:3,state:'sent',detail:'fixture detail not projected'};
    };
    ports.relay = () => poll === 1 ? {revision:3,state:'held'} : null;
  `, t);
  wire.send(request(1, "initialize", init)); await wire.reply();
  wire.send(ready);
  wire.send(call(2, PREPARE));
  const { review_id } = (await wire.reply()).result.structuredContent;
  for (const [index, expected] of [
    ["send_unknown", "confirmed"], ["send_unknown", "unavailable"], ["send_unknown", "unavailable"],
    ["send_unknown", "unavailable"], ["sent", "confirmed"], ["sent", "not_checked"],
  ].entries()) {
    wire.send(call(3 + index, POLL, { review_id }));
    const raw = await wire.reply();
    const { status } = raw.result.structuredContent;
    assert.deepEqual(status.broker, { last_confirmed: expected[0], observation: expected[1] });
    assert.equal(status.lease.last_confirmed, index === 0 ? "active" : "revoked");
    assert.deepEqual(status.relay, { last_confirmed: "held", observation: index === 0 ? "confirmed" : index === 5 ? "not_checked" : "unavailable" });
    assert.ok(!JSON.stringify(raw).includes("fixture detail not projected"));
  }
  await wire.finish();
});

test("disconnected tool surface accepts no authority or content arguments", async () => {
  const wire = memoryWire();
  const frames: unknown[] = [request(1, "initialize", init), ready,
    call(2, PREPARE, { selection: "synthetic notes" }), call(3, PREPARE, { goal: "synthetic goal" }),
    call(4, PREPARE, { origin: "claude_web" }), call(5, POLL, { review_id: FOREIGN_DRAFT, wait_sec: 1 }),
    call(6, POLL, { review_id: "unknown" }), call(7, "align_review_approve", {}),
    call(8, "align_review_submit", {}), call(9, "align_review_cloud_return", {}),
    { jsonrpc: "2.0", method: "tools/call", params: { name: PREPARE } }, call(10, POLL, { review_id: FOREIGN_DRAFT })];
  assert.equal(await wire.run([Buffer.from(frames.map(encode).join(""))]), "eof");
  assert.equal(wire.responses.length, 10);
  wire.responses.slice(1, 6).forEach(response => toolError(response, "invalid_arguments"));
  wire.responses.slice(6, 9).forEach(response => toolError(response, "tool_unavailable"));
  toolError(wire.responses[9], "draft_unavailable");
});

test("stdio handles split frames and rejects non-JSON without echoing input", async () => {
  const wire = memoryWire();
  const hello = Buffer.from(encode(request(1, "initialize", init)));
  const bad = Buffer.concat([Buffer.from("synthetic note"), Buffer.from([0xff, 10])]);
  assert.equal(await wire.run([hello.subarray(0, 5), hello.subarray(5), bad, Buffer.from(encode(ready)),
    Buffer.from("[]\n"), Buffer.from(encode(request(2, "tools/list")))]), "eof");
  assert.deepEqual(wire.responses.slice(1, 3).map(response => response.error.code), [-32700, -32600]);
  assert.equal(wire.responses[3].result.tools.length, 2);
  assert.ok(!JSON.stringify(wire.responses).includes("synthetic note"));
});

test("stdio rejects oversized and incomplete frames and bounds frames per connection", async () => {
  const oversize = memoryWire();
  assert.equal(await oversize.run([Buffer.alloc(V3_HARNESS_FRAME_BYTES + 1, 32)]), "frame_rejected");
  assert.deepEqual(oversize.responses, []);
  const partial = memoryWire();
  assert.equal(await partial.run([Buffer.from(encode(request(1, "initialize", init)).trimEnd())]), "frame_rejected");
  assert.deepEqual(partial.responses, []);
  const limit = memoryWire();
  const ping = encode(request(1, "ping"));
  assert.equal(await limit.run([Buffer.from(ping.repeat(V3_HARNESS_FRAME_LIMIT + 1))]), "frame_limit");
  assert.equal(limit.responses.length, V3_HARNESS_FRAME_LIMIT);
});
