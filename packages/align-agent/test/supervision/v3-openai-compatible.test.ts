// OpenAI-compatible Chat Completions provider tests: endpoint validation, SSRF/IMDS/DNS-rebinding defenses,
// loopback-only HTTP enforcement, local $0.00 metering vs remote ASSUMED_PRICE, post-connect beforeWrite
// receipt ordering, and Broker integration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { TestContext } from "node:test";
import { Broker } from "../../src/supervision/v3/broker.ts";
import type { BrokerPorts, BrokerTransfer } from "../../src/supervision/v3/broker.ts";
import { DEFAULT_LIMITS, loadV3Config } from "../../src/supervision/v3/config.ts";
import {
  classifyIp,
  createProvider,
  destinationAudience,
  LOCAL_NO_KEY_ID,
  validateCustomEndpoint,
} from "../../src/supervision/v3/provider.ts";
import {
  buildOpenAICompatibleRequestBody,
  parseOpenAICompatibleResponse,
} from "../../src/supervision/v3/providers/openai-compatible.ts";
import { actualMicros, worstCaseMicros } from "../../src/supervision/v3/spend.ts";
import { directTransport } from "../../src/supervision/v3/transport.ts";
import type { LookupFunction } from "../../src/supervision/v3/transport.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { Destination, Grant, GrantClaim } from "../../src/supervision/v3/types.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-compat-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("validateCustomEndpoint enforces HTTPS for remote, loopback-only HTTP, homograph/cred/query rejection, and IMDS/RFC1918 blocking", () => {
  // Valid loopback HTTP endpoints (Ollama, vLLM, LM Studio)
  assert.deepEqual(validateCustomEndpoint("http://127.0.0.1:11434/v1"), {
    scheme: "http",
    host: "127.0.0.1",
    port: 11434,
    path: "/v1/chat/completions",
    isLoopback: true,
    isPrivateLan: false,
  });
  assert.deepEqual(validateCustomEndpoint("http://[::1]:8000"), {
    scheme: "http",
    host: "::1",
    port: 8000,
    path: "/v1/chat/completions",
    isLoopback: true,
    isPrivateLan: false,
  });
  assert.deepEqual(validateCustomEndpoint("http://localhost:1234/v1/chat/completions"), {
    scheme: "http",
    host: "localhost",
    port: 1234,
    path: "/v1/chat/completions",
    isLoopback: true,
    isPrivateLan: false,
  });

  // Valid remote HTTPS endpoints (OpenRouter, gateways)
  assert.deepEqual(validateCustomEndpoint("https://openrouter.ai/api/v1"), {
    scheme: "https",
    host: "openrouter.ai",
    port: 443,
    path: "/api/v1/chat/completions",
    isLoopback: false,
    isPrivateLan: false,
  });

  // Private RFC1918 / ULA requires explicit allowLan: true (HTTPS or plain HTTP when explicitly opted in).
  assert.throws(() => validateCustomEndpoint("https://192.168.1.25:8443/v1"), V3Refusal);
  assert.throws(() => validateCustomEndpoint("http://192.168.1.25:8443/v1"), V3Refusal);
  assert.throws(() => validateCustomEndpoint("https://10.0.0.8/v1"), V3Refusal);
  assert.throws(() => validateCustomEndpoint("https://[fd12:3456::1]:8443/v1"), V3Refusal);
  const lanOk = validateCustomEndpoint("https://192.168.1.25:8443/v1", { allowLan: true });
  assert.equal(lanOk.isPrivateLan, true);
  assert.equal(lanOk.isLoopback, false);
  assert.equal(lanOk.scheme, "https");
  const lanHttpOk = validateCustomEndpoint("http://192.168.1.25:11434/v1", { allowLan: true });
  assert.equal(lanHttpOk.isPrivateLan, true);
  assert.equal(lanHttpOk.isLoopback, false);
  assert.equal(lanHttpOk.scheme, "http");
  const cgnatHttpOk = validateCustomEndpoint("http://100.64.1.5:8000/v1", { allowLan: true });
  assert.equal(cgnatHttpOk.isPrivateLan, true);
  assert.equal(cgnatHttpOk.scheme, "http");

  // Azure-style query params (e.g. ?api-version=...) are allowed and preserved on path; secret params are rejected.
  const azureOk = validateCustomEndpoint("https://my-resource.openai.azure.com/openai/deployments/gpt-4o?api-version=2024-10-21");
  assert.equal(azureOk.path, "/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21");

  // Forbidden URLs: creds, queries, fragments, homographs, plain HTTP remote, IMDS, link-local, multicast, unspecified, obfuscated IPs
  const rejected: Array<[string, string, boolean?]> = [
    ["empty", ""],
    ["credentials user:pass", "https://user:pass@openrouter.ai/api/v1"],
    ["credentials user@", "https://user@openrouter.ai/api/v1"],
    ["query string", "https://openrouter.ai/api/v1?api_key=abc"],
    ["bare query", "https://openrouter.ai/api/v1?"],
    ["fragment", "https://openrouter.ai/api/v1#frag"],
    ["control char", "https://openrouter.ai/api/v1\r\nX-Evil: 1"],
    ["Cyrillic homograph", "https://\u0430pi.openai.com/v1"],
    ["punycode xn--", "https://xn--pi-8kc.openai.com/v1"],
    ["file scheme", "file:///etc/passwd"],
    ["plain http remote", "http://openrouter.ai/api/v1"],
    ["plain http non-literal loopback 127.0.0.2", "http://127.0.0.2:11434/v1"],
    ["obfuscated decimal IP loopback", "http://2130706433:11434/v1"],
    ["obfuscated hex IP loopback", "http://0x7f000001:11434/v1"],
    ["AWS/GCP/Azure IMDS http", "http://169.254.169.254/latest/meta-data"],
    ["AWS/GCP/Azure IMDS https even with allowLan", "https://169.254.169.254/v1", true],
    ["Alibaba IMDS https even with allowLan", "https://100.100.100.200/v1", true],
    ["AWS IPv6 IMDS fd00:ec2::254 even with allowLan", "https://[fd00:ec2::254]/v1", true],
    ["IPv6 link-local fe80::1 even with allowLan", "https://[fe80::1]/v1", true],
    ["IPv4-mapped IMDS even with allowLan", "https://[::ffff:169.254.169.254]/v1", true],
    ["multicast 224.0.0.1", "https://224.0.0.1/v1", true],
    ["IPv6 multicast ff02::1", "https://[ff02::1]/v1", true],
    ["unspecified 0.0.0.0", "https://0.0.0.0/v1", true],
    ["unspecified ::", "https://[::]/v1", true],
    ["path traversal", "https://openrouter.ai/api/../v1"],
  ];
  for (const [label, url, allowLan] of rejected) {
    assert.throws(() => validateCustomEndpoint(url, { allowLan }), V3Refusal, `expected rejection for ${label}: ${url}`);
  }
});

test("classifyIp accurately categorizes IPv4, IPv6, IPv4-mapped, NAT64, IMDS, link-local, multicast, and RFC1918", () => {
  assert.equal(classifyIp("127.0.0.1"), "loopback");
  assert.equal(classifyIp("::1"), "loopback");
  assert.equal(classifyIp("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyIp("169.254.169.254"), "blocked_metadata");
  assert.equal(classifyIp("::ffff:169.254.169.254"), "blocked_metadata");
  assert.equal(classifyIp("::ffff:a9fe:a9fe"), "blocked_metadata");
  assert.equal(classifyIp("64:ff9b::169.254.169.254"), "blocked_metadata");
  assert.equal(classifyIp("fd00:ec2::254"), "blocked_metadata");
  assert.equal(classifyIp("100.100.100.200"), "blocked_metadata");
  assert.equal(classifyIp("fe80::1"), "blocked_link_local");
  assert.equal(classifyIp("fe80::1%en0"), "blocked_link_local");
  assert.equal(classifyIp("224.0.0.1"), "blocked_multicast");
  assert.equal(classifyIp("ff02::1"), "blocked_multicast");
  assert.equal(classifyIp("0.0.0.0"), "blocked_unspecified");
  assert.equal(classifyIp("::"), "blocked_unspecified");
  assert.equal(classifyIp("10.1.2.3"), "private_lan");
  assert.equal(classifyIp("172.16.0.1"), "private_lan");
  assert.equal(classifyIp("192.168.0.1"), "private_lan");
  assert.equal(classifyIp("fd12:3456:789a::1"), "private_lan");
  assert.equal(classifyIp("93.184.216.34"), "public");
  assert.equal(classifyIp("2606:4700:4700::1111"), "public");
  assert.equal(classifyIp("not-an-ip"), "blocked_invalid");
});

test("directTransport connect-time DNS lookup blocks IMDS, link-local, RFC1918, mixed-record DNS rebinding, and non-loopback localhost", async () => {
  const remoteDest: Destination = Object.freeze({
    provider: "openai-compatible",
    scheme: "https",
    host: "gateway.example.invalid",
    port: 443,
    path: "/v1/chat/completions",
    account: "gateway",
    model: "qwen2.5-coder",
    retention: "Custom endpoint: Align cannot verify provider data retention",
  });
  const remoteProvider = createProvider(remoteDest);

  const rebindCases: Array<[string, Array<{ address: string; family: number }>]> = [
    ["AWS IMDS v4", [{ address: "169.254.169.254", family: 4 }]],
    ["AWS IMDS v6", [{ address: "fd00:ec2::254", family: 6 }]],
    ["link-local fe80::1", [{ address: "fe80::1", family: 6 }]],
    ["rebinding public host to loopback 127.0.0.1", [{ address: "127.0.0.1", family: 4 }]],
    ["rebinding public host to loopback ::1", [{ address: "::1", family: 6 }]],
    ["RFC1918 without allowLan", [{ address: "10.0.0.5", family: 4 }]],
    ["mixed A records with one IMDS", [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }]],
  ];

  for (const [label, records] of rebindCases) {
    let lookupCalls = 0;
    let beforeWriteCalls = 0;
    const fakeLookup: LookupFunction = (_host, opts, cb) => {
      lookupCalls++;
      if (opts && typeof opts === "object" && opts.all) {
        cb(null, records);
      } else {
        cb(null, records[0]!.address, records[0]!.family);
      }
    };
    const transport = directTransport(remoteProvider, {
      readKey: () => "synthetic-remote-key",
      lookup: fakeLookup,
    });
    const res = await transport.post(Buffer.from("{}"), {
      timeoutMs: 2_000,
      beforeWrite: () => { beforeWriteCalls++; return true; },
    });
    assert.deepEqual(res, { send: "no_send", status: null, body: null }, `${label}: must fail closed as no_send`);
    assert.equal(lookupCalls, 1, `${label}: custom DNS lookup ran`);
    assert.equal(beforeWriteCalls, 0, `${label}: beforeWrite must never run on blocked IP`);
  }

  // Plain http://localhost whose DNS resolves to a non-loopback IP MUST be blocked
  const localHostDest: Destination = Object.freeze({
    provider: "openai-compatible",
    scheme: "http",
    host: "localhost",
    port: 11434,
    path: "/v1/chat/completions",
    account: "local endpoint",
    model: "qwen2.5-coder:32b",
    retention: "Local loopback endpoint (never leaves this machine)",
  });
  let beforeWriteCalls = 0;
  const evilLocalLookup: LookupFunction = (_host, opts, cb) => {
    if (opts && typeof opts === "object" && opts.all) {
      cb(null, [{ address: "169.254.169.254", family: 4 }]);
    } else {
      cb(null, "169.254.169.254", 4);
    }
  };
  const localTransport = directTransport(createProvider(localHostDest), {
    readKey: () => null,
    lookup: evilLocalLookup,
  });
  const res = await localTransport.post(Buffer.from("{}"), {
    timeoutMs: 2_000,
    beforeWrite: () => { beforeWriteCalls++; return true; },
  });
  assert.deepEqual(res, { send: "no_send", status: null, body: null });
  assert.equal(beforeWriteCalls, 0);
});

test("Chat Completions serialization and parsing handles tools, tool results, truncation, and cached prompt tokens", () => {
  const body = buildOpenAICompatibleRequestBody({
    model: "qwen2.5-coder:32b",
    instructions: "Be concise.",
    maxOutputTokens: 512,
    tools: [{
      name: "read_file",
      description: "Read a file.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }],
    messages: [
      { role: "user", text: "Check a.ts" },
      { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }] },
      { role: "tool_result", callId: "call_1", toolName: "read_file", output: "export const a = 1;" },
    ],
  });
  const parsedReq = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  assert.equal(parsedReq.stream, false);
  assert.equal(parsedReq.parallel_tool_calls, false);
  assert.equal(parsedReq.tool_choice, "auto");
  assert.deepEqual(parsedReq.messages, [
    { role: "system", content: "Be concise." },
    { role: "user", content: "Check a.ts" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "export const a = 1;" },
  ]);

  const parsedRes = parseOpenAICompatibleResponse(Buffer.from(JSON.stringify({
    id: "chatcmpl-1",
    choices: [{
      index: 0,
      finish_reason: "length",
      message: {
        role: "assistant",
        content: "Partial answer",
        tool_calls: [{ id: "call_2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"b.ts\"}" } }],
      },
    }],
    usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40 } },
  }), "utf8"));
  assert.ok(parsedRes);
  assert.equal(parsedRes.text, "Partial answer");
  assert.equal(parsedRes.truncated, true);
  assert.deepEqual(parsedRes.toolCalls, [{ id: "call_2", name: "read_file", arguments: "{\"path\":\"b.ts\"}" }]);
  assert.deepEqual(parsedRes.usage, { inputTokens: 60, outputTokens: 50, cacheReadTokens: 40 });

  // tool_choice === "none" omits parallel_tool_calls for local server compatibility
  const noToolsReq = JSON.parse(buildOpenAICompatibleRequestBody({
    model: "qwen2.5-coder:32b",
    instructions: "Be concise.",
    maxOutputTokens: 128,
    tools: [{ name: "read_file", description: "Read", parameters: { type: "object", properties: {} } }],
    toolChoice: "none",
    messages: [{ role: "user", text: "hi" }],
  }).toString("utf8")) as Record<string, unknown>;
  assert.equal(noToolsReq.tool_choice, "none");
  assert.equal("parallel_tool_calls" in noToolsReq, false);

  // eos, end_turn, and content_filter finish_reasons are accepted; unknown finish_reason is rejected.
  for (const finishReason of ["eos", "end_turn", "content_filter"]) {
    const okFinish = parseOpenAICompatibleResponse(Buffer.from(JSON.stringify({
      choices: [{ finish_reason: finishReason, message: { role: "assistant", content: "ok" } }],
    }), "utf8"));
    assert.ok(okFinish, `expected finish_reason ${finishReason} to be accepted`);
    assert.equal(okFinish.text, "ok");
  }
  assert.equal(parseOpenAICompatibleResponse(Buffer.from(JSON.stringify({
    choices: [{ finish_reason: "unexpected_error_reason", message: { role: "assistant", content: "x" } }],
  }), "utf8")), null);

  // Object tc.function.arguments, missing tc.id, and reasoning_content preservation in opaqueState.
  const localCompat = parseOpenAICompatibleResponse(Buffer.from(JSON.stringify({
    choices: [{
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        reasoning_content: "checking file first",
        tool_calls: [{ function: { name: "read_file", arguments: { path: "src/a.ts" } } }],
      },
    }],
  }), "utf8"));
  assert.ok(localCompat);
  assert.deepEqual(localCompat.toolCalls, [{ id: "call_0", name: "read_file", arguments: "{\"path\":\"src/a.ts\"}" }]);
  assert.equal((localCompat.opaqueState?.[0] as Record<string, unknown>)?.reasoning_content, "checking file first");
  const resent = JSON.parse(buildOpenAICompatibleRequestBody({
    model: "deepseek-r1",
    instructions: "Help.",
    maxOutputTokens: 128,
    messages: [
      { role: "user", text: "Check" },
      { role: "assistant", text: "", toolCalls: localCompat.toolCalls, opaqueState: localCompat.opaqueState },
      { role: "tool_result", callId: "call_0", toolName: "read_file", output: "ok" },
    ],
  }).toString("utf8")) as { messages: Array<Record<string, unknown>> };
  assert.equal(resent.messages[2]?.reasoning_content, "checking file first");
});

test("loopback HTTP Ollama/vLLM endpoint runs without API key, meters at $0.00, runs beforeWrite after connect, and records full destination", async (t: TestContext) => {
  const state = {
    connections: 0,
    started: 0,
    headers: null as http.IncomingHttpHeaders | null,
    url: "",
    body: Buffer.alloc(0),
  };
  const server = http.createServer((req, res) => {
    state.started++;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      state.headers = { ...req.headers };
      state.url = req.url ?? "";
      state.body = Buffer.concat(chunks);
      res.writeHead(200, { "content-type": "application/json" });
      // Local models like Ollama sometimes omit usage; localFree still settles cleanly to $0.00!
      res.end(JSON.stringify({
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "No bugs found." } }],
      }));
    });
  });
  server.on("connection", () => { state.connections++; });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as net.AddressInfo).port;

  const alignHome = fs.mkdtempSync(path.join(tmp, "local-home-"));
  const cfg = loadV3Config({
    ALIGN_HOME: alignHome,
    ALIGN_PROVIDER: "openai-compatible",
    ALIGN_PROVIDER_BASE_URL: `http://127.0.0.1:${port}/v1`,
    ALIGN_PROVIDER_MODEL: "qwen2.5-coder:32b",
  }, () => 1_800_000_000_000);

  // Verify local loopback pricing is $0.00 (never ASSUMED_PRICE!)
  assert.equal(cfg.prices.localFree, true);
  assert.equal(cfg.prices.assumed, false);
  assert.equal(worstCaseMicros(cfg, 512 * 1024, 8_192), 0);
  assert.equal(actualMicros(cfg, 100_000, 8_192), 0);

  // Remote custom endpoint with unknown model falls back to ASSUMED_PRICE
  const remoteCfg = loadV3Config({
    ALIGN_HOME: alignHome,
    ALIGN_PROVIDER: "openai-compatible",
    ALIGN_PROVIDER_BASE_URL: "https://openrouter.ai/api/v1",
    ALIGN_PROVIDER_MODEL: "vendor/unknown-model",
  });
  assert.equal(remoteCfg.prices.localFree, undefined);
  assert.equal(remoteCfg.prices.assumed, true);
  assert.ok(worstCaseMicros(remoteCfg, 1024, 100) > 0);

  const provider = createProvider(cfg.destination);
  assert.equal(provider.requiresKey, false);
  const transport = directTransport(provider, { readKey: () => null });
  assert.equal(transport.keyId!(), LOCAL_NO_KEY_ID);

  const body = provider.buildRequestBody({
    model: cfg.destination.model,
    instructions: "Review code.",
    messages: [{ role: "user", text: "export const x = 1;" }],
    maxOutputTokens: 256,
  });

  const transfers: BrokerTransfer[] = [];
  let connectionsAtRecord = -1;
  let startedAtRecord = -1;
  let settledMicros = -1;
  const ports: BrokerPorts = {
    consumeGrant: () => "ok",
    reserveSpend: (_conv, micros) => { assert.equal(micros, 0); return "s_local"; },
    settleSpend: (_id, micros) => { settledMicros = micros; },
    keepSpend: () => { assert.fail("unexpected keepSpend"); },
    releaseSpend: () => { assert.fail("unexpected releaseSpend"); },
    worstCaseMicros: (bytes, out) => worstCaseMicros(cfg, bytes, out),
    actualMicros: (i, o, usage) => actualMicros(cfg, i, o, usage),
    recordTransfer: (row) => {
      connectionsAtRecord = state.connections;
      startedAtRecord = state.started;
      transfers.push(row);
      return transfers.length;
    },
    updateTransfer: (_id, patch) => {
      const last = transfers.at(-1);
      if (last) transfers[transfers.length - 1] = { ...last, ...patch };
    },
  };

  const expectedDest = `http://127.0.0.1:${port}/v1/chat/completions`;
  assert.equal(destinationAudience(cfg.destination), expectedDest);

  const broker = new Broker(ports, cfg, transport, provider);
  const claim: GrantClaim = {
    kind: "dispatch",
    audience: expectedDest,
    ruleId: "r_local",
    conversationId: "c_local",
    turn: 1,
    step: 0,
    policyRev: 1,
    exact: { sha256: createHash("sha256").update(body).digest("hex"), byteLength: body.byteLength },
    account: cfg.destination.account,
    model: cfg.destination.model,
  };
  const grant: Grant = { id: "g_local", statement: "s", signature: "sig", expiresAt: cfg.now() + 60_000 };
  const outcome = await broker.dispatch({
    grant,
    claim,
    body,
    maxOutputTokens: 256,
    redactions: 0,
    stillAuthorized: () => true,
    keyId: LOCAL_NO_KEY_ID,
  });

  assert.equal(outcome.outcome, "sent");
  if (outcome.outcome !== "sent") return;
  assert.equal(outcome.response.text, "No bugs found.");
  assert.equal(outcome.costMicros, 0);
  assert.equal(settledMicros, 0);
  assert.equal(connectionsAtRecord, 1, "loopback TCP connection existed before beforeWrite");
  assert.equal(startedAtRecord, 0, "no HTTP bytes left before beforeWrite recorded unknown receipt");
  assert.equal(state.url, "/v1/chat/completions");
  assert.equal(state.headers?.authorization, undefined, "no Authorization header when local key is omitted");
  assert.equal(transfers[0]!.destination, expectedDest);
  assert.equal(transfers[0]!.outcome, "sent");
  assert.equal(transfers[0]!.costMicros, 0);
});
