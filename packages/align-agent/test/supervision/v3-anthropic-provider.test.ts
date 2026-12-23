// Anthropic Messages API provider tests: deterministic serialization, coalesced tool_result turns,
// thinking/redacted_thinking opaqueState replay, 5m/1h cache + >100K over pricing, unsplit fail-closed
// pricing, post-TLS beforeWrite receipt ordering over direct node:https, and key/env stripping.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { Broker } from "../../src/supervision/v3/broker.ts";
import type { BrokerPorts, BrokerTransfer } from "../../src/supervision/v3/broker.ts";
import {
  ANTHROPIC_HOST,
  ANTHROPIC_PATH,
  DEFAULT_LIMITS,
  keyFingerprint,
  loadV3Config,
  pricesFor,
  providerKeyPath,
  readOpenAIKey,
  readProviderKey,
} from "../../src/supervision/v3/config.ts";
import { gitEnv as landGitEnv } from "../../src/supervision/v3/land.ts";
import { createProvider, destinationAudience } from "../../src/supervision/v3/provider.ts";
import type { ProviderRequestSpec } from "../../src/supervision/v3/provider.ts";
import {
  ANTHROPIC_VERSION,
  buildAnthropicRequestBody,
  createAnthropicProvider,
  parseAnthropicResponse,
} from "../../src/supervision/v3/providers/anthropic.ts";
import type { FunctionTool } from "../../src/supervision/v3/responses.ts";
import { gitEnv as snapshotGitEnv } from "../../src/supervision/v3/snapshot/git.ts";
import { actualMicros, actualUsageMicros, worstCaseMicros } from "../../src/supervision/v3/spend.ts";
import { directTransport } from "../../src/supervision/v3/transport.ts";
import type { Destination, Grant, GrantClaim, V3Config } from "../../src/supervision/v3/types.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-anthropic-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const TOOL_READ: FunctionTool = {
  name: "read_file",
  description: "Read a file from the workspace.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const TOOL_LIST: FunctionTool = {
  name: "list_dir",
  description: "List directory entries.",
  parameters: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
};

const ANTHROPIC_DEST: Destination = Object.freeze({
  provider: "anthropic",
  scheme: "https",
  host: ANTHROPIC_HOST,
  port: 443,
  path: ANTHROPIC_PATH,
  account: "synthetic-anthropic",
  model: "claude-sonnet-4-6",
  retention: "Not stored for training (Anthropic commercial API retention applies)",
});

const jsonBuf = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");

test("Anthropic request serialization is deterministic, non-streaming, disables parallel tools, and supports ephemeral cache prefix", () => {
  const specA: ProviderRequestSpec = {
    model: "claude-sonnet-4-6",
    instructions: "Review carefully.",
    messages: [{ role: "user", text: "Check src/app.ts" }],
    maxOutputTokens: 2048,
    tools: [TOOL_READ, TOOL_LIST],
    cacheSystemPrefix: true,
  };
  const specB: ProviderRequestSpec = {
    cacheSystemPrefix: true,
    tools: [TOOL_READ, TOOL_LIST],
    maxOutputTokens: 2048,
    messages: [{ role: "user", text: "Check src/app.ts" }],
    instructions: "Review carefully.",
    model: "claude-sonnet-4-6",
  };
  const a = buildAnthropicRequestBody(specA);
  const b = buildAnthropicRequestBody(specB);
  assert.ok(a.equals(b), "identical bytes regardless of spec key order");

  const parsed = JSON.parse(a.toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["model", "max_tokens", "stream", "system", "messages", "tools", "tool_choice"]);
  assert.equal(parsed.stream, false);
  assert.deepEqual(parsed.tool_choice, { type: "auto", disable_parallel_tool_use: true });
  assert.deepEqual(parsed.system, [{ type: "text", text: "Review carefully.", cache_control: { type: "ephemeral" } }]);
  const tools = parsed.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 2);
  assert.equal("cache_control" in tools[0]!, false);
  assert.deepEqual(tools[1]!.cache_control, { type: "ephemeral" });

  // toolChoice: "none" emits { type: "none" }
  const finalStep = JSON.parse(buildAnthropicRequestBody({ ...specA, toolChoice: "none" }).toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(finalStep.tool_choice, { type: "none" });
});

test("Anthropic coalesces consecutive tool_result turns into one user message and replays thinking/redacted_thinking opaqueState verbatim", () => {
  const thinking = { type: "thinking", thinking: "Step 1: inspect imports", signature: "sig_abc123" };
  const redacted = { type: "redacted_thinking", data: "opaque_blob_xyz" };
  const body = buildAnthropicRequestBody({
    model: "claude-opus-4-6",
    instructions: "Edit cleanly.",
    maxOutputTokens: 4096,
    tools: [TOOL_READ, TOOL_LIST],
    messages: [
      { role: "user", text: "Fix the bug in src/app.ts" },
      {
        role: "assistant",
        text: "Let me inspect the files.",
        opaqueState: [thinking, redacted],
        toolCalls: [
          { id: "toolu_1", name: "read_file", arguments: "{\"path\":\"src/app.ts\"}" },
          { id: "toolu_2", name: "list_dir", arguments: "{\"dir\":\"src\"}" },
        ],
      },
      { role: "tool_result", callId: "toolu_1", toolName: "read_file", output: "export const x = 1;" },
      { role: "tool_result", callId: "toolu_2", toolName: "list_dir", output: "app.ts" },
    ],
  });
  const parsed = JSON.parse(body.toString("utf8")) as { messages: Array<{ role: string; content: unknown[] }> };
  assert.equal(parsed.messages.length, 3, "strict alternating user / assistant / user turns");
  assert.equal(parsed.messages[0]!.role, "user");
  assert.equal(parsed.messages[1]!.role, "assistant");
  assert.deepEqual(parsed.messages[1]!.content, [
    thinking,
    redacted,
    { type: "text", text: "Let me inspect the files." },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "src/app.ts" } },
    { type: "tool_use", id: "toolu_2", name: "list_dir", input: { dir: "src" } },
  ]);
  assert.equal(parsed.messages[2]!.role, "user");
  assert.deepEqual(parsed.messages[2]!.content, [
    { type: "tool_result", tool_use_id: "toolu_1", content: "export const x = 1;" },
    { type: "tool_result", tool_use_id: "toolu_2", content: "app.ts" },
  ]);
});

test("Anthropic parseResponse extracts text, tool_use, thinking/redacted_thinking, truncation, and rejects refusals and malformed payloads", () => {
  const raw = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    stop_reason: "tool_use",
    content: [
      { type: "thinking", thinking: "checking", signature: "sig_1", smuggled: "drop" },
      { type: "redacted_thinking", data: "cipher_1", extra: 99 },
      { type: "text", text: "Reading file." },
      { type: "tool_use", id: "toolu_9", name: "read_file", input: { path: "a.ts" } },
      { type: "unknown_future_block", evil: true },
    ],
    usage: {
      input_tokens: 150,
      output_tokens: 40,
      cache_read_input_tokens: 5000,
      cache_creation: {
        ephemeral_5m_input_tokens: 1200,
        ephemeral_1h_input_tokens: 300,
      },
    },
  };
  const parsed = parseAnthropicResponse(jsonBuf(raw));
  assert.ok(parsed);
  assert.equal(parsed.text, "Reading file.");
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.toolCalls, [{ id: "toolu_9", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }]);
  assert.deepEqual(parsed.opaqueState, [
    { type: "thinking", thinking: "checking", signature: "sig_1" },
    { type: "redacted_thinking", data: "cipher_1" },
  ]);
  assert.deepEqual(parsed.usage, {
    inputTokens: 150,
    outputTokens: 40,
    cacheReadTokens: 5000,
    cacheWrite5mTokens: 1200,
    cacheWrite1hTokens: 300,
  });

  // max_tokens sets truncated = true
  const maxTok = parseAnthropicResponse(jsonBuf({ ...raw, stop_reason: "max_tokens" }));
  assert.equal(maxTok?.truncated, true);

  // Refusals and malformed payloads return null and never throw
  const bad: unknown[] = [
    { ...raw, stop_reason: "refusal" },
    { ...raw, stop_reason: "unknown_reason" },
    { ...raw, type: "error" },
    { ...raw, role: "user" },
    { ...raw, content: [{ type: "thinking", thinking: "no signature" }] },
    { ...raw, content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: "not-an-object" }] },
    null,
    "nope",
  ];
  for (const item of bad) {
    assert.equal(parseAnthropicResponse(jsonBuf(item)), null);
  }
  // Invalid UTF-8 and lone surrogates return null
  assert.equal(parseAnthropicResponse(Buffer.from([0xc3, 0x28])), null);
  assert.equal(
    parseAnthropicResponse(Buffer.from('{"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"bad \\ud800"}]}', "utf8")),
    null,
  );
});

test("Anthropic pricing handles 5m/1h cache tiers, fails closed on unsplit cache writes at max(5m, 1h), and applies >100K over threshold", () => {
  // claude-sonnet-4-6: input $3/MTok, output $15/MTok, cache_read $0.30/MTok, 5m $3.75/MTok, 1h $6/MTok
  const sonnetPrices = pricesFor("claude-sonnet-4-6");
  assert.equal(sonnetPrices.assumed, false);
  const provider = createAnthropicProvider(ANTHROPIC_DEST);

  // Split 5m + 1h + read:
  // 1000 * 3e6 + 500 * 15e6 + 10000 * 0.3e6 + 2000 * 3.75e6 + 1000 * 6e6
  // = 3e9 + 7.5e9 + 3e9 + 7.5e9 + 6e9 = 27e9 pico = 27_000 micros ($0.027)
  assert.equal(provider.actualMicros({
    inputTokens: 1_000,
    outputTokens: 500,
    cacheReadTokens: 10_000,
    cacheWrite5mTokens: 2_000,
    cacheWrite1hTokens: 1_000,
  }, sonnetPrices), 27_000);

  // Legacy unsplit cache_creation_input_tokens MUST fail closed at max(5m, 1h) = 1h ($6/MTok), NOT $3.75/MTok!
  // 1000 * 3e6 + 0 + 1000 * 6e6 = 9e9 pico = 9_000 micros
  const legacyParsed = parseAnthropicResponse(jsonBuf({
    type: "message",
    role: "assistant",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 1_000, output_tokens: 0, cache_creation_input_tokens: 1_000 },
  }));
  assert.equal(legacyParsed?.usage?.cacheWriteUnsplitTokens, 1_000);
  assert.equal(provider.actualMicros(legacyParsed!.usage!, sonnetPrices), 9_000);

  // worstCaseMicros with cacheSystemPrefix reserves at max(input, cache_write_5m) = $3.75/MTok
  // 2000 bytes -> 1000 input tokens * 3.75e6 + 100 * 15e6 = 3.75e9 + 1.5e9 = 5.25e9 -> 5250 micros
  assert.equal(provider.worstCaseMicros(2_000, 100, sonnetPrices, { cacheSystemPrefix: true }), 5_250);
  // Without cacheSystemPrefix: 1000 * 3e6 + 100 * 15e6 = 4.5e9 -> 4500 micros
  assert.equal(provider.worstCaseMicros(2_000, 100, sonnetPrices), 4_500);

  // claude-haiku-5-5 has `over: { input_tokens: 100_000 }` ($0.10/$0.50 base vs $0.50/$2.50 over 100K)
  const haikuPrices = pricesFor("claude-haiku-5-5");
  assert.equal(haikuPrices.assumed, false);
  assert.equal(haikuPrices.over?.inputTokens, 100_000);

  // At exactly 100_000 total prompt tokens: base card ($0.10 input, $0.50 output, $0.01 read)
  // 20_000 * 0.1e6 + 1_000 * 0.5e6 + 80_000 * 0.01e6 = 2e9 + 0.5e9 + 0.8e9 = 3.3e9 -> 3_300 micros
  assert.equal(provider.actualMicros({
    inputTokens: 20_000,
    outputTokens: 1_000,
    cacheReadTokens: 80_000,
  }, haikuPrices), 3_300);

  // At 100_001 total prompt tokens (20_001 + 80_000): `over` card ($0.50 input, $2.50 output, $0.05 read)
  // 20_001 * 0.5e6 + 1_000 * 2.5e6 + 80_000 * 0.05e6 = 10_000_500_000 + 2_500_000_000 + 4_000_000_000 = 16_500_500_000 -> 16_501 micros
  assert.equal(provider.actualMicros({
    inputTokens: 20_001,
    outputTokens: 1_000,
    cacheReadTokens: 80_000,
  }, haikuPrices), 16_501);

  // Same via spend.ts actualUsageMicros & actualMicros
  const cfg: V3Config = {
    home: tmp,
    destination: { ...ANTHROPIC_DEST, model: "claude-haiku-5-5" },
    limits: DEFAULT_LIMITS,
    prices: haikuPrices,
    now: Date.now,
  };
  assert.equal(actualUsageMicros(cfg, { inputTokens: 20_001, outputTokens: 1_000, cacheReadTokens: 80_000 }), 16_501);
  assert.equal(actualMicros(cfg, 20_001, 1_000, { inputTokens: 20_001, outputTokens: 1_000, cacheReadTokens: 80_000 }), 16_501);
  // worstCaseMicros above 100K tokens (>200_000 bytes) selects over card
  assert.equal(worstCaseMicros(cfg, 200_002, 0), 50_001); // 100_001 * 0.5e6 = 50_000_500_000 -> 50_001 micros
});

test("config loads Anthropic keys with 0600 + O_NOFOLLOW, preserves OpenAI legacy key fallback, and git env strips all provider keys", () => {
  const alignHome = fs.mkdtempSync(path.join(tmp, "align-home-"));
  const v3Dir = path.join(alignHome, "v3");
  fs.mkdirSync(path.join(v3Dir, "keys"), { recursive: true, mode: 0o700 });

  // OpenAI legacy fallback works when keys/openai.key is absent
  fs.writeFileSync(path.join(v3Dir, "openai.key"), "synthetic-legacy-openai\n", { mode: 0o600 });
  assert.equal(readOpenAIKey(v3Dir, {}), "synthetic-legacy-openai");

  // New keys/openai.key takes precedence over legacy openai.key
  fs.writeFileSync(providerKeyPath(v3Dir, "openai"), "synthetic-new-openai\n", { mode: 0o600 });
  assert.equal(readOpenAIKey(v3Dir, {}), "synthetic-new-openai");

  // Anthropic key file checks mode 0600 and O_NOFOLLOW
  const anthKey = providerKeyPath(v3Dir, "anthropic");
  fs.writeFileSync(anthKey, "synthetic-anth-key\n", { mode: 0o600 });
  // Creation respects the process umask. Set the rejected mode explicitly.
  fs.chmodSync(anthKey, 0o644);
  assert.equal(readProviderKey(v3Dir, "anthropic", {}), null, "world-readable anthropic.key rejected");
  fs.chmodSync(anthKey, 0o600);
  assert.equal(readProviderKey(v3Dir, "anthropic", {}), "synthetic-anth-key");
  assert.equal(readProviderKey(v3Dir, "anthropic", { ALIGN_ANTHROPIC_API_KEY: "synthetic-env-anth" }), "synthetic-env-anth");

  // Symlinked key file rejected
  const realTarget = path.join(tmp, "target.key");
  fs.writeFileSync(realTarget, "synthetic-link-key\n", { mode: 0o600 });
  fs.rmSync(anthKey);
  fs.symlinkSync(realTarget, anthKey);
  assert.equal(readProviderKey(v3Dir, "anthropic", {}), null, "symlinked anthropic.key rejected");

  // loadV3Config selects Anthropic when configured
  const cfg = loadV3Config({ ALIGN_HOME: alignHome, ALIGN_PROVIDER: "anthropic", ALIGN_ANTHROPIC_MODEL: "claude-sonnet-4-6" });
  assert.equal(cfg.destination.provider, "anthropic");
  assert.equal(cfg.destination.host, ANTHROPIC_HOST);
  assert.equal(cfg.destination.path, ANTHROPIC_PATH);
  assert.equal(cfg.destination.model, "claude-sonnet-4-6");
  assert.equal(cfg.prices.assumed, false);

  // Env stripping in land.ts and snapshot/git.ts removes all provider keys
  const saved = { ...process.env };
  try {
    process.env.ALIGN_OPENAI_API_KEY = "sk-test-1";
    process.env.OPENAI_API_KEY = "sk-test-2";
    process.env.ALIGN_ANTHROPIC_API_KEY = "sk-ant-1";
    process.env.ANTHROPIC_API_KEY = "sk-ant-2";
    process.env.ALIGN_PROVIDER_API_KEY = "sk-custom-1";
    process.env.OPENROUTER_API_KEY = "sk-or-1";
    for (const env of [landGitEnv(), snapshotGitEnv()]) {
      for (const k of ["ALIGN_OPENAI_API_KEY", "OPENAI_API_KEY", "ALIGN_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "ALIGN_PROVIDER_API_KEY", "OPENROUTER_API_KEY"]) {
        assert.equal(env[k], undefined, `${k} must be stripped from git subprocess env`);
      }
    }
  } finally {
    for (const k of ["ALIGN_OPENAI_API_KEY", "OPENAI_API_KEY", "ALIGN_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "ALIGN_PROVIDER_API_KEY", "OPENROUTER_API_KEY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---- End-to-end Broker + directTransport over local TLS server ------------------------------------------------

const SERVERNAME = "anthropic-test.local";
function makeCert(): { key: Buffer; cert: Buffer } | null {
  const keyFile = path.join(tmp, "anth.key.pem");
  const certFile = path.join(tmp, "anth.cert.pem");
  const run = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${SERVERNAME}`, "-addext", `subjectAltName=DNS:${SERVERNAME}`,
    "-keyout", keyFile, "-out", certFile,
  ], { env: { PATH: process.env.PATH ?? "", HOME: tmp }, stdio: "ignore", timeout: 30_000 });
  if (run.error || run.status !== 0) return null;
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}
const cert = makeCert();

describe("Anthropic end-to-end Broker + directTransport over TLS", { skip: cert ? false : "openssl unavailable" }, () => {
  test("sends x-api-key + anthropic-version, runs beforeWrite strictly post-TLS before body, and settles cache-aware cost", async (t: TestContext) => {
    const state = {
      connections: 0,
      started: 0,
      headers: null as http.IncomingHttpHeaders | null,
      url: "",
      body: Buffer.alloc(0),
    };
    const server = https.createServer({ key: cert!.key, cert: cert!.cert }, (req, res) => {
      state.started++;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        state.headers = { ...req.headers };
        state.url = req.url ?? "";
        state.body = Buffer.concat(chunks);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "msg_live",
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Looks solid." }],
          usage: {
            input_tokens: 1_000,
            output_tokens: 200,
            cache_read_input_tokens: 10_000,
            cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
          },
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

    const apiKey = "synthetic-anth-live-key";
    const dest: Destination = Object.freeze({ ...ANTHROPIC_DEST, host: "127.0.0.1", port });
    const provider = createProvider(dest);
    const transport = directTransport(provider, {
      readKey: () => apiKey,
      testEndpoint: { scheme: "https", host: "127.0.0.1", port, ca: cert!.cert, servername: SERVERNAME },
    });
    assert.equal(transport.keyId!(), keyFingerprint(apiKey));

    const cfg: V3Config = {
      home: tmp,
      destination: dest,
      limits: DEFAULT_LIMITS,
      prices: pricesFor("claude-sonnet-4-6"),
      now: () => 1_800_000_000_000,
    };
    const body = provider.buildRequestBody({
      model: dest.model,
      instructions: "Review code.",
      messages: [{ role: "user", text: "hello" }],
      maxOutputTokens: 256,
    });

    const events: string[] = [];
    const transfers: BrokerTransfer[] = [];
    let connectionsAtRecord = -1;
    let startedAtRecord = -1;
    let settledMicros = -1;

    const ports: BrokerPorts = {
      consumeGrant: () => { events.push("consume"); return "ok"; },
      reserveSpend: () => { events.push("reserve"); return "s_1"; },
      settleSpend: (_id, micros) => { events.push(`settle:${micros}`); settledMicros = micros; },
      keepSpend: () => { events.push("keep"); },
      releaseSpend: () => { events.push("release"); },
      worstCaseMicros: (bytes, out) => provider.worstCaseMicros(bytes, out, cfg.prices),
      actualMicros: (i, o, usage) => actualMicros(cfg, i, o, usage),
      recordTransfer: (row) => {
        events.push(`record:${row.outcome}`);
        connectionsAtRecord = state.connections;
        startedAtRecord = state.started;
        transfers.push(row);
        return transfers.length;
      },
      updateTransfer: (_id, patch) => { events.push(`update:${patch.outcome}`); },
    };

    const broker = new Broker(ports, cfg, transport, provider);
    const claim: GrantClaim = {
      kind: "dispatch",
      audience: destinationAudience(dest),
      ruleId: "r_1",
      conversationId: "c_1",
      turn: 1,
      step: 0,
      policyRev: 1,
      exact: { sha256: createHash("sha256").update(body).digest("hex"), byteLength: body.byteLength },
      account: dest.account,
      model: dest.model,
    };
    const grant: Grant = { id: "g_1", statement: "s", signature: "sig", expiresAt: cfg.now() + 60_000 };
    const outcome = await broker.dispatch({
      grant,
      claim,
      body,
      maxOutputTokens: 256,
      redactions: 0,
      stillAuthorized: () => true,
      keyId: keyFingerprint(apiKey),
    });

    assert.equal(outcome.outcome, "sent");
    if (outcome.outcome !== "sent") return;
    assert.equal(outcome.response.text, "Looks solid.");
    assert.equal(connectionsAtRecord, 1, "TLS connection existed before receipt was recorded");
    assert.equal(startedAtRecord, 0, "no HTTP bytes reached server before beforeWrite recorded unknown receipt");
    assert.equal(state.url, ANTHROPIC_PATH);
    assert.equal(state.headers?.["x-api-key"], apiKey);
    assert.equal(state.headers?.["anthropic-version"], ANTHROPIC_VERSION);
    assert.equal(state.headers?.authorization, undefined);
    assert.ok(state.body.equals(body));

    // Expected cost on claude-sonnet-4-6:
    // 1000*3e6 + 200*15e6 + 10000*0.3e6 + 2000*3.75e6 = 3e9 + 3e9 + 3e9 + 7.5e9 = 16.5e9 pico = 16_500 micros
    assert.equal(outcome.costMicros, 16_500);
    assert.equal(settledMicros, 16_500);
    assert.deepEqual(events, ["reserve", "consume", "record:unknown", "settle:16500", "update:sent"]);
  });
});
