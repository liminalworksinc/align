// The broker alone: an in-process transport and fake ports that record every call in order. No network, no files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Broker } from "../../src/supervision/v3/broker.ts";
import type { BrokerPorts, BrokerTransfer, DispatchRequest } from "../../src/supervision/v3/broker.ts";
import { DEFAULT_LIMITS, OPENAI_HOST, OPENAI_PATH } from "../../src/supervision/v3/config.ts";
import { mockTransport } from "../../src/supervision/v3/transport.ts";
import type { MockReply, MockTransport } from "../../src/supervision/v3/transport.ts";
import type { Grant, GrantCheck, GrantClaim, Transport, V3Config } from "../../src/supervision/v3/types.ts";

const NOW = 1_800_000_000_000;
const WORST = 900;
const ACTUAL = 14;
const AUDIENCE = OPENAI_HOST + OPENAI_PATH;
const cfg: V3Config = {
  home: "/nonexistent/align-v3-broker-test",
  destination: {
    provider: "openai", host: OPENAI_HOST, path: OPENAI_PATH, account: "test account", model: "gpt-test", retention: "store=false",
  },
  limits: { ...DEFAULT_LIMITS, outputTokens: 256, requestTimeoutMs: 1_234 },
  prices: { inputPicoPerToken: 1, outputPicoPerToken: 1, assumed: false },
  now: () => NOW,
};
const body = Buffer.from("{\"model\":\"gpt-test\",\"input\":\"hello\"}", "utf8");
const grant: Grant = { id: "grant-1", statement: "statement", signature: "signature", expiresAt: NOW + 60_000 };
const claimFor = (bytes: Buffer, conversationId = "conv-1"): GrantClaim => ({
  kind: "dispatch", audience: AUDIENCE, ruleId: "rule-1", conversationId, turn: 3, step: 0, policyRev: 1,
  exact: { sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength },
  account: "test account", model: "gpt-test",
});
const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "fine" }] }];
const responseJson = (over: Record<string, unknown> = {}) => JSON.stringify({
  object: "response", status: "completed", error: null, incomplete_details: null, output,
  usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }, ...over,
});
type ResponseReply = Extract<MockReply, { kind: "response" }>;
const respond = (status: number, body: Buffer | string): ResponseReply => ({ kind: "response", status, body });
const billed = { inputTokens: 10, outputTokens: 4 };
const ok = (): MockReply => respond(200, responseJson());
const expectedRow = {
  grantId: "grant-1", ruleId: "rule-1", conversationId: "conv-1", turn: 3, step: 0, direction: "to_provider",
  destination: AUDIENCE, account: "test account", model: "gpt-test", redactions: 2,
};

type PortName = keyof BrokerPorts;
interface Options {
  readonly reply?: (body: Buffer, attempt: number) => MockReply;
  /** `keyId` is the fingerprint of the key this transport says it is about to send with. Without it, it says nothing. */
  readonly target?: { host: string; path: string; keyId?: () => string };
  readonly check?: GrantCheck;
  readonly reserve?: string | null;
  readonly worst?: number;
  readonly actual?: number;
  readonly throwOn?: readonly PortName[];
  /** Make updateTransfer throw only when it sets one of these outcomes. */
  readonly failUpdateTo?: ReadonlyArray<BrokerTransfer["outcome"]>;
  /** Answers for successive stillAuthorized calls. The last one repeats. "throw" throws. */
  readonly authority?: ReadonlyArray<boolean | "throw">;
}

function setup(options: Options = {}) {
  const calls: string[] = [];
  const transfers: Array<{ id: number; row: BrokerTransfer; bytes: Buffer; now: number }> = [];
  const consumed: Array<{ grant: Grant; claim: GrantClaim; bytes: Buffer; now: number; sentBefore: number }> = [];
  const reply = options.reply ?? ok;
  const transport: MockTransport = mockTransport((bytes, attempt) => {
    calls.push("connect");
    return reply(bytes, attempt);
  }, options.target);
  const fail = (name: PortName) => { if (options.throwOn?.includes(name)) throw new Error(`${name} failed`); };
  const ports: BrokerPorts = {
    worstCaseMicros: (inputBytes, maxOutputTokens) => {
      calls.push(`worstCase:${inputBytes}:${maxOutputTokens}`);
      fail("worstCaseMicros");
      return options.worst ?? WORST;
    },
    reserveSpend: (conversationId, micros, now) => {
      calls.push(`reserve:${conversationId}:${micros}:${now === NOW}`);
      fail("reserveSpend");
      return options.reserve === undefined ? "res-1" : options.reserve;
    },
    consumeGrant: (g, c, bytes, now) => {
      calls.push("consume");
      consumed.push({ grant: g, claim: c, bytes: Buffer.from(bytes), now, sentBefore: transport.sent.length });
      fail("consumeGrant");
      return options.check ?? "ok";
    },
    settleSpend: (id, micros) => { calls.push(`settle:${id}:${micros}`); fail("settleSpend"); },
    keepSpend: id => { calls.push(`keep:${id}`); fail("keepSpend"); },
    releaseSpend: id => { calls.push(`release:${id}`); fail("releaseSpend"); },
    actualMicros: (inputTokens, outputTokens) => {
      calls.push(`actual:${inputTokens}:${outputTokens}`);
      fail("actualMicros");
      return options.actual ?? ACTUAL;
    },
    recordTransfer: (row, bytes, now) => {
      calls.push(`record:${row.outcome}`);
      fail("recordTransfer");
      transfers.push({ id: transfers.length + 1, row, bytes: Buffer.from(bytes), now });
      return transfers.length;
    },
    updateTransfer: (id, patch) => {
      calls.push(`update:${id}:${patch.outcome}`);
      fail("updateTransfer");
      if (options.failUpdateTo?.includes(patch.outcome)) throw new Error("updateTransfer failed");
      const stored = transfers.find(t => t.id === id);
      if (stored) stored.row = { ...stored.row, ...patch };
    },
  };
  let asked = 0;
  const stillAuthorized = () => {
    calls.push("authorized");
    const answers = options.authority ?? [true];
    const answer = answers[Math.min(asked++, answers.length - 1)];
    if (answer === "throw") throw new Error("authority check failed");
    return answer;
  };
  const request = (over: Partial<DispatchRequest> = {}): DispatchRequest =>
    ({ grant, claim: claimFor(body), body, maxOutputTokens: 128, redactions: 2, stillAuthorized, ...over });
  return { calls, transfers, consumed, transport, ports, request, broker: new Broker(ports, cfg, transport) };
}

const START = ["authorized", `worstCase:${body.byteLength}:128`, "reserve:conv-1:900:true"];
// A passed gate writes the receipt, as "unknown", before the body is handed to the transport.
const GATE = ["connect", "authorized", "consume", "record:unknown"];
const GATE_REFUSED = ["connect", "authorized", "consume"];

test("a good response is settled at actual cost, recorded and returned", async () => {
  const h = setup();
  let timeoutSeen = -1;
  const watched: Transport = {
    host: h.transport.host, path: h.transport.path,
    post: (bytes, options) => { timeoutSeen = options.timeoutMs; return h.transport.post(bytes, options); },
  };
  const outcome = await new Broker(h.ports, cfg, watched).dispatch(h.request());
  assert.deepEqual(outcome, {
    outcome: "sent", costMicros: ACTUAL,
    response: { text: "fine", toolCalls: [], outputItems: output, inputTokens: 10, outputTokens: 4, truncated: false },
  });
  assert.deepEqual(h.calls, [...START, ...GATE, "actual:10:4", "settle:res-1:14", "update:1:sent", "authorized"]);
  assert.ok(timeoutSeen > 1_234, "the wait covers more than connecting and sending");
  assert.deepEqual(h.transport.sent, [body]);
  assert.equal(h.transport.attempts, 1);
  const row = { ...expectedRow, outcome: "sent", ...billed, costMicros: ACTUAL };
  assert.deepEqual(h.transfers, [{ id: 1, bytes: body, now: NOW, row }]);
});

test("the wait for an answer covers the provider writing every output token the request allows", async () => {
  const seen: number[] = [];
  const h = setup();
  const watched: Transport = {
    host: h.transport.host, path: h.transport.path,
    post: (bytes, options) => { seen.push(options.timeoutMs); return h.transport.post(bytes, options); },
  };
  const broker = new Broker(h.ports, cfg, watched);
  await broker.dispatch(h.request({ maxOutputTokens: 128 }));
  await broker.dispatch(h.request({ maxOutputTokens: 256 }));
  assert.ok(seen[1] > seen[0], "more output allowed, longer wait");

  // At the shipped limits a long answer is not cut off at two minutes: the provider sends nothing until it has
  // written the whole answer, and an answer that is billed and then lost cannot be asked for again automatically.
  const shipped: V3Config = { ...cfg, limits: { ...DEFAULT_LIMITS } };
  const big = new Broker(h.ports, shipped, watched);
  await big.dispatch(h.request({ maxOutputTokens: DEFAULT_LIMITS.outputTokens }));
  assert.ok(seen[2] >= DEFAULT_LIMITS.requestTimeoutMs + 5 * 60_000, `waited ${seen[2]} ms`);
});

test("the grant is consumed exactly once, after the reservation and the connection, before the body is sent", async () => {
  const h = setup();
  const request = h.request();
  await h.broker.dispatch(request);
  assert.equal(h.consumed.length, 1);
  const [consume] = h.consumed;
  assert.equal(consume.grant, request.grant);
  assert.equal(consume.claim, request.claim);
  assert.ok(consume.bytes.equals(body), "the grant is checked against the actual bytes");
  assert.equal(consume.now, NOW);
  assert.equal(consume.sentBefore, 0, "nothing was sent before the grant was consumed");
  const at = (name: string) => h.calls.findIndex(call => call.startsWith(name));
  assert.ok(at("reserve") < at("connect") && at("connect") < at("consume"), h.calls.join(" > "));
  assert.equal(h.transport.sent.length, 1);
});

test("shape failures refuse as grant_invalid with no side effects", async () => {
  const cases: Array<[string, Partial<DispatchRequest>, Options?]> = [
    ["a claim that is not a dispatch", { claim: { ...claimFor(body), kind: "return" } }],
    ["a claim for another audience", { claim: { ...claimFor(body), audience: `${OPENAI_HOST}/v1/chat/completions` } }],
    ["a claim for another account label", { claim: { ...claimFor(body), account: "another account" } }],
    ["a claim for another model", { claim: { ...claimFor(body), model: "gpt-other" } }],
    ["a claim that names no account", { claim: { ...claimFor(body), account: undefined } }],
    ["a claim that names no model", { claim: { ...claimFor(body), model: undefined } }],
    ["a key fingerprint that is not text", { keyId: 5 as unknown as string }],
    ["an empty key fingerprint", { keyId: "" }],
    ["a transport for another host", {}, { target: { host: "example.invalid", path: OPENAI_PATH } }],
    ["a transport for another path", {}, { target: { host: OPENAI_HOST, path: "/v1/other" } }],
    ["an empty body", { body: Buffer.alloc(0) }],
    ["a body over 2 MiB", { body: Buffer.alloc(2 * 1024 * 1024 + 1, 0x20) }],
    ["a body that is not a Buffer", { body: body.toString("utf8") as unknown as Buffer }],
    ["zero output tokens", { maxOutputTokens: 0 }],
    ["negative output tokens", { maxOutputTokens: -1 }],
    ["fractional output tokens", { maxOutputTokens: 1.5 }],
    ["output tokens that are not a number", { maxOutputTokens: Number.NaN }],
    ["output tokens over the configured limit", { maxOutputTokens: 257 }],
    ["a claim with no conversation", { claim: { ...claimFor(body), conversationId: "" } }],
    ["a missing grant", { grant: undefined as unknown as Grant }],
    ["a missing authority check", { stillAuthorized: undefined as unknown as () => boolean }],
  ];
  for (const [label, over, options] of cases) {
    const h = setup(options);
    assert.deepEqual(await h.broker.dispatch(h.request(over)), { outcome: "refused", reason: "grant_invalid" }, label);
    assert.deepEqual(h.calls, [], label);
    assert.equal(h.transport.attempts, 0, label);
  }
  const h = setup();
  assert.deepEqual(await h.broker.dispatch(null as unknown as DispatchRequest), { outcome: "refused", reason: "grant_invalid" });
  assert.deepEqual(h.calls, []);
});

test("the largest allowed body and output limit pass the shape checks", async () => {
  const large = Buffer.alloc(2 * 1024 * 1024, 0x20);
  const h = setup();
  const outcome = await h.broker.dispatch(h.request({ body: large, claim: claimFor(large), maxOutputTokens: 256 }));
  assert.equal(outcome.outcome, "sent");
  assert.ok(h.transport.sent[0].equals(large));
});

test("only one dispatch runs per conversation at a time", async () => {
  const h = setup();
  const first = h.broker.dispatch(h.request());
  const second = h.broker.dispatch(h.request());
  const other = h.broker.dispatch(h.request({ claim: claimFor(body, "conv-2") }));
  assert.deepEqual(await second, { outcome: "refused", reason: "conversation_closed" });
  assert.equal((await first).outcome, "sent");
  assert.equal((await other).outcome, "sent", "another conversation is not blocked");
  assert.equal(h.transport.attempts, 2);
  assert.equal(h.consumed.length, 2);
  assert.deepEqual(h.transfers.map(t => t.row.conversationId).sort(), ["conv-1", "conv-2"], "the refused call recorded nothing");
  // The marker clears when the first dispatch ends.
  assert.equal((await h.broker.dispatch(h.request())).outcome, "sent");
});

test("the in-flight marker clears after a refusal and after a port failure", async () => {
  const refusing = setup({ reserve: null });
  assert.deepEqual(await refusing.broker.dispatch(refusing.request()), { outcome: "refused", reason: "spend_cap_reached" });
  assert.deepEqual(await refusing.broker.dispatch(refusing.request()), { outcome: "refused", reason: "spend_cap_reached" });
  const failing = setup({ throwOn: ["consumeGrant"] });
  assert.deepEqual(await failing.broker.dispatch(failing.request()), { outcome: "refused", reason: "grant_invalid" });
  assert.deepEqual(await failing.broker.dispatch(failing.request()), { outcome: "refused", reason: "grant_invalid" });
});

test("authority that ended before the start refuses without reserving or recording", async () => {
  const h = setup({ authority: [false] });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "authority_ended" });
  assert.deepEqual(h.calls, ["authorized"]);
  assert.equal(h.transport.attempts, 0);
});

test("a reservation over the daily limit is recorded as refused and nothing connects", async () => {
  const h = setup({ reserve: null });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "spend_cap_reached" });
  assert.deepEqual(h.calls, [...START, "record:refused"]);
  assert.equal(h.transport.attempts, 0);
  assert.deepEqual(h.transfers, [{ id: 1, bytes: body, now: NOW, row: { ...expectedRow, outcome: "refused" } }]);
});

test("a failed grant check refuses with the exact reason and sends nothing", async () => {
  const reasons: Array<[GrantCheck, string]> = [
    ["mismatch", "grant_mismatch"], ["expired", "grant_expired"], ["used", "grant_used"], ["invalid", "grant_invalid"],
  ];
  for (const [check, reason] of reasons) {
    const h = setup({ check });
    assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason }, check);
    assert.deepEqual(h.calls, [...START, ...GATE_REFUSED, "release:res-1", "record:refused"], check);
    assert.equal(h.transport.sent.length, 0, `${check}: no body left the broker`);
    assert.equal(h.consumed.length, 1, check);
    assert.deepEqual(h.transfers.map(t => t.row), [{ ...expectedRow, outcome: "refused", costMicros: 0 }], check);
  }
  const odd = setup({ check: "maybe" as GrantCheck });
  assert.deepEqual(await odd.broker.dispatch(odd.request()), { outcome: "refused", reason: "grant_invalid" });
  assert.equal(odd.transport.sent.length, 0);
});

test("authority that ended while connecting refuses before the grant is touched", async () => {
  const h = setup({ authority: [true, false] });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "authority_ended" });
  assert.deepEqual(h.calls, [...START, "connect", "authorized", "release:res-1", "record:refused"]);
  assert.equal(h.consumed.length, 0);
  assert.equal(h.transport.sent.length, 0);
});

test("a request approved with one provider key is not sent with another", async () => {
  const wire = { host: OPENAI_HOST, path: OPENAI_PATH };
  // The transport is about to send with key-b. The rule was approved with key-a: nothing is written, the grant is
  // not consumed and the money is released.
  const other = setup({ target: { ...wire, keyId: () => "key-b" } });
  assert.deepEqual(await other.broker.dispatch(other.request({ keyId: "key-a" })), { outcome: "refused", reason: "rule_suspended" });
  assert.deepEqual(other.calls, [...START, "connect", "authorized", "release:res-1", "record:refused"]);
  assert.equal(other.consumed.length, 0, "the grant is still unused");
  assert.equal(other.transport.sent.length, 0);
  assert.deepEqual(other.transfers.map(t => t.row), [{ ...expectedRow, outcome: "refused", costMicros: 0 }]);

  // The same key goes through.
  const same = setup({ target: { ...wire, keyId: () => "key-a" } });
  assert.equal((await same.broker.dispatch(same.request({ keyId: "key-a" }))).outcome, "sent");
  assert.deepEqual(same.transport.sent, [body]);

  // The key is read when the request is written, so a key replaced between two requests stops the second.
  let now = "key-a";
  const swapped = setup({ target: { ...wire, keyId: () => now } });
  assert.equal((await swapped.broker.dispatch(swapped.request({ keyId: "key-a" }))).outcome, "sent");
  now = "key-b";
  assert.deepEqual(await swapped.broker.dispatch(swapped.request({ keyId: "key-a" })), { outcome: "refused", reason: "rule_suspended" });
  assert.equal(swapped.transport.sent.length, 1);

  // A caller that holds no rule names no key, and nothing is compared.
  const unbound = setup({ target: { ...wire, keyId: () => "key-b" } });
  assert.equal((await unbound.broker.dispatch(unbound.request())).outcome, "sent");
  assert.equal((await unbound.broker.dispatch(unbound.request({ keyId: null }))).outcome, "sent");
});

test("a connection or key failure releases the money and refuses as send_failed", async () => {
  const h = setup({ reply: () => ({ kind: "never_connect" }) });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "send_failed" });
  assert.deepEqual(h.calls, [...START, "connect", "release:res-1", "record:refused"]);
  assert.equal(h.consumed.length, 0, "the grant is still unused");
  assert.equal(h.transport.sent.length, 0);
});

test("an unknown outcome keeps the money, is recorded and is not retried", async () => {
  const h = setup({ reply: () => ({ kind: "disconnect_before_response" }) });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "unknown", costMicros: WORST });
  assert.deepEqual(h.calls, [...START, ...GATE, "keep:res-1", "update:1:unknown"]);
  assert.equal(h.transport.attempts, 1);
  assert.equal(h.transport.sent.length, 1);
  assert.deepEqual(h.transfers.map(t => t.row), [{ ...expectedRow, outcome: "unknown", costMicros: WORST }]);
});

test("a response without usage is settled at the reservation", async () => {
  const h = setup({ reply: () => respond(200, responseJson({ usage: undefined })) });
  const outcome = await h.broker.dispatch(h.request());
  assert.equal(outcome.outcome, "sent");
  assert.equal(outcome.outcome === "sent" && outcome.costMicros, WORST);
  assert.deepEqual(h.calls, [...START, ...GATE, "settle:res-1:900", "update:1:sent", "authorized"]);
  assert.deepEqual(h.transfers.map(t => t.row), [{ ...expectedRow, outcome: "sent", costMicros: WORST }]);
});

test("a length-limited response is released with its flag", async () => {
  const truncated = responseJson({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  const h = setup({ reply: () => respond(200, truncated) });
  const outcome = await h.broker.dispatch(h.request());
  assert.equal(outcome.outcome, "sent");
  assert.equal(outcome.outcome === "sent" && (outcome.response as { truncated?: boolean }).truncated, true);
});

test("authority that ended while waiting discards the response after charging for it", async () => {
  const h = setup({ authority: [true, true, false] });
  const outcome = await h.broker.dispatch(h.request());
  assert.deepEqual(outcome, { outcome: "refused", reason: "authority_ended" });
  assert.equal("response" in outcome, false);
  assert.deepEqual(h.calls, [...START, ...GATE, "actual:10:4", "settle:res-1:14", "update:1:sent", "authorized", "update:1:discarded"]);
  assert.equal(h.transport.sent.length, 1);
});

test("a provider rejection settles at zero and any other bad response keeps the reservation", async () => {
  const cases: Array<[string, ResponseReply, string, number]> = [
    ["400", respond(400, "{\"error\":{\"type\":\"invalid_request_error\"}}"), "settle:res-1:0", 0],
    ["401", respond(401, "{\"error\":{}}"), "settle:res-1:0", 0],
    ["429", respond(429, ""), "settle:res-1:0", 0],
    ["499", respond(499, ""), "settle:res-1:0", 0],
    ["500", respond(500, "{\"error\":{}}"), "keep:res-1", WORST],
    ["503 with a parseable body", respond(503, responseJson()), "keep:res-1", WORST],
    ["307", respond(307, "moved"), "keep:res-1", WORST],
    ["201 with a parseable body", respond(201, responseJson()), "keep:res-1", WORST],
    ["200 with garbage", respond(200, "not json"), "keep:res-1", WORST],
    ["200 with a failed response", respond(200, responseJson({ status: "failed" })), "keep:res-1", WORST],
    ["200 with an error object", respond(200, responseJson({ error: { code: "server_error" } })), "keep:res-1", WORST],
  ];
  for (const [label, reply, money, costMicros] of cases) {
    const h = setup({ reply: () => reply });
    const httpStatus = reply.status;
    assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "bad_response", httpStatus }, label);
    assert.deepEqual(h.calls, [...START, ...GATE, money, "update:1:sent"], label);
    assert.deepEqual(h.transfers.map(t => t.row), [{ ...expectedRow, outcome: "sent", costMicros }], label);
    assert.equal(h.transport.attempts, 1, label);
  }
});

test("a port that throws before the send refuses and sends nothing", async () => {
  const cases: Array<[PortName, string, string[]]> = [
    ["worstCaseMicros", "spend_cap_reached", ["authorized", `worstCase:${body.byteLength}:128`, "record:refused"]],
    ["reserveSpend", "spend_cap_reached", [...START, "record:refused"]],
    ["consumeGrant", "grant_invalid", [...START, ...GATE_REFUSED, "release:res-1", "record:refused"]],
  ];
  for (const [port, reason, calls] of cases) {
    const h = setup({ throwOn: [port] });
    assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason }, port);
    assert.deepEqual(h.calls, calls, port);
    assert.equal(h.transport.sent.length, 0, port);
  }
  const authority = setup({ authority: ["throw"] });
  assert.deepEqual(await authority.broker.dispatch(authority.request()), { outcome: "refused", reason: "authority_ended" });
  assert.deepEqual(authority.calls, ["authorized"]);
  const atGate = setup({ authority: [true, "throw"] });
  assert.deepEqual(await atGate.broker.dispatch(atGate.request()), { outcome: "refused", reason: "authority_ended" });
  assert.equal(atGate.consumed.length, 0);
  assert.equal(atGate.transport.sent.length, 0);
});

test("a cost that is not a whole non-negative number of micros counts as a port failure", async () => {
  for (const worst of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
    const h = setup({ worst });
    assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "spend_cap_reached" });
    assert.equal(h.transport.attempts, 0);
    assert.equal(h.calls.some(call => call.startsWith("reserve")), false);
  }
  const h = setup({ actual: 1.5 });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "record_failed" });
  assert.deepEqual(h.calls, [...START, ...GATE, "actual:10:4", "keep:res-1", "update:1:discarded"]);
});

test("a recording or refund failure on a refusal still refuses with the same reason", async () => {
  const noRecord = setup({ reserve: null, throwOn: ["recordTransfer"] });
  assert.deepEqual(await noRecord.broker.dispatch(noRecord.request()), { outcome: "refused", reason: "spend_cap_reached" });
  const noRelease = setup({ check: "mismatch", throwOn: ["releaseSpend", "recordTransfer"] });
  assert.deepEqual(await noRelease.broker.dispatch(noRelease.request()), { outcome: "refused", reason: "grant_mismatch" });
  assert.deepEqual(noRelease.calls, [...START, ...GATE_REFUSED, "release:res-1", "record:refused"]);
  assert.equal(noRelease.transport.sent.length, 0);
});

test("a port that throws after a good response withholds the response and keeps the money", async () => {
  const pricing = setup({ throwOn: ["actualMicros"] });
  assert.deepEqual(await pricing.broker.dispatch(pricing.request()), { outcome: "refused", reason: "record_failed" });
  assert.deepEqual(pricing.calls, [...START, ...GATE, "actual:10:4", "keep:res-1", "update:1:discarded"]);
  assert.deepEqual(pricing.transfers.map(t => t.row), [{ ...expectedRow, outcome: "discarded", ...billed, costMicros: WORST }]);

  const settling = setup({ throwOn: ["settleSpend"] });
  assert.deepEqual(await settling.broker.dispatch(settling.request()), { outcome: "refused", reason: "record_failed" });
  assert.deepEqual(settling.calls, [...START, ...GATE, "actual:10:4", "settle:res-1:14", "keep:res-1", "update:1:discarded"]);

  const updating = setup({ throwOn: ["updateTransfer"] });
  assert.deepEqual(await updating.broker.dispatch(updating.request()), { outcome: "refused", reason: "record_failed" });
  assert.deepEqual(updating.calls, [...START, ...GATE, "actual:10:4", "settle:res-1:14", "update:1:sent"]);
  // The receipt written before the send is still there, still saying the request may have left.
  assert.deepEqual(updating.transfers.map(t => t.row), [{ ...expectedRow, outcome: "unknown", costMicros: WORST }]);

  const authority = setup({ authority: [true, true, "throw"], failUpdateTo: ["discarded"] });
  assert.deepEqual(await authority.broker.dispatch(authority.request()), { outcome: "refused", reason: "authority_ended" });
  assert.deepEqual(authority.calls.slice(-3), ["update:1:sent", "authorized", "update:1:discarded"]);

  for (const h of [pricing, settling, updating, authority]) assert.equal(h.transport.attempts, 1, "never retried");
});

test("without a receipt nothing is sent", async () => {
  const h = setup({ throwOn: ["recordTransfer"] });
  assert.deepEqual(await h.broker.dispatch(h.request()), { outcome: "refused", reason: "record_failed" });
  assert.deepEqual(h.calls, [...START, ...GATE, "release:res-1", "record:refused"]);
  assert.equal(h.transport.sent.length, 0, "no body left the broker");
  assert.equal(h.consumed.length, 1, "the grant is spent and cannot be reused");
  assert.deepEqual(h.transfers, []);
});

test("the receipt exists, as unknown, at the moment the body is handed to the transport", async () => {
  const h = setup();
  let seenAtWrite: unknown = null;
  const watching: Transport = {
    host: OPENAI_HOST, path: OPENAI_PATH,
    post: async (_bytes, options) => {
      if (!options.beforeWrite()) return { send: "no_send", status: null, body: null };
      seenAtWrite = h.transfers.map(t => ({ ...t.row }));
      return { send: "sent", status: 200, body: Buffer.from(responseJson()) };
    },
  };
  await new Broker(h.ports, cfg, watching).dispatch(h.request());
  assert.deepEqual(seenAtWrite, [{ ...expectedRow, outcome: "unknown", costMicros: WORST }]);
  assert.deepEqual(h.transfers.map(t => t.row), [{ ...expectedRow, outcome: "sent", ...billed, costMicros: ACTUAL }]);
});

test("port failures on the unknown and bad-response paths do not change the outcome", async () => {
  const unknown = setup({ reply: () => ({ kind: "disconnect_before_response" }), throwOn: ["keepSpend", "updateTransfer"] });
  assert.deepEqual(await unknown.broker.dispatch(unknown.request()), { outcome: "unknown", costMicros: WORST });
  assert.equal(unknown.transport.attempts, 1);
  const rejected = setup({ reply: () => respond(400, ""), throwOn: ["settleSpend", "updateTransfer"] });
  const outcome = await rejected.broker.dispatch(rejected.request());
  assert.deepEqual(outcome, { outcome: "refused", reason: "bad_response", httpStatus: 400 });
});

test("a transport that breaks its contract is handled without throwing", async () => {
  const h = setup();
  const rejecting: Transport = { host: OPENAI_HOST, path: OPENAI_PATH, post: () => Promise.reject(new Error("socket")) };
  assert.deepEqual(await new Broker(h.ports, cfg, rejecting).dispatch(h.request()), { outcome: "refused", reason: "send_failed" });
  assert.deepEqual(h.calls, [...START, "release:res-1", "record:refused"]);

  const late = setup();
  const throwsAfterGate: Transport = {
    host: OPENAI_HOST, path: OPENAI_PATH,
    post: async (_bytes, options) => { options.beforeWrite(); throw new Error("socket"); },
  };
  const afterGate = await new Broker(late.ports, cfg, throwsAfterGate).dispatch(late.request());
  assert.deepEqual(afterGate, { outcome: "unknown", costMicros: WORST });
  assert.deepEqual(late.calls, [...START, "authorized", "consume", "record:unknown", "keep:res-1", "update:1:unknown"]);

  const ungated = setup();
  const skipsGate: Transport = {
    host: OPENAI_HOST, path: OPENAI_PATH,
    post: async () => ({ send: "sent", status: 200, body: Buffer.from(responseJson()) }),
  };
  const withoutGate = await new Broker(ungated.ports, cfg, skipsGate).dispatch(ungated.request());
  assert.deepEqual(withoutGate, { outcome: "unknown", costMicros: WORST });
  assert.deepEqual(ungated.calls, [...START, "keep:res-1", "record:unknown"]);

  const twice = setup();
  const asksTwice: Transport = {
    host: OPENAI_HOST, path: OPENAI_PATH,
    post: async (_bytes, options) => {
      assert.equal(options.beforeWrite(), true);
      assert.equal(options.beforeWrite(), false);
      return { send: "sent", status: 200, body: Buffer.from(responseJson()) };
    },
  };
  assert.equal((await new Broker(twice.ports, cfg, asksTwice).dispatch(twice.request())).outcome, "sent");
  assert.equal(twice.consumed.length, 1, "the grant is consumed once even when the gate is asked twice");
});

test("the bytes checked, sent and recorded are the bytes handed in, even if the caller changes its buffer", async () => {
  const mine = Buffer.from(body);
  const h = setup();
  const pending = h.broker.dispatch(h.request({ body: mine, claim: claimFor(mine) }));
  mine.fill(0x58); // The caller scribbles on its buffer while the request is in flight.
  assert.equal((await pending).outcome, "sent");
  assert.ok(h.consumed[0].bytes.equals(body));
  assert.ok(h.transport.sent[0].equals(body));
  assert.ok(h.transfers[0].bytes.equals(body));
});
