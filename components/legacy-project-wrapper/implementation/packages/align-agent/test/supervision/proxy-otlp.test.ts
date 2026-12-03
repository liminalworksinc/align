// Proxy passthrough against a local fake upstream (SYNTHETIC responses in each provider's wire format) and OTLP JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { daemon, request } from "./helpers.ts";

function upstream(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<{ url: string; close: () => Promise<void>; seen: any[] }> {
  const seen: any[] = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, body, res);
    });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(srv.address() as any).port}`, seen, close: () => new Promise((r) => srv.close(() => r())) })));
}

const SSE_ANTHROPIC = [
  ["message_start", { type: "message_start", message: { id: "msg_synth_1", model: "claude-sonnet-5-5", usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_x", name: "Bash", input: {} } }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 340 } }],
  ["message_stop", { type: "message_stop" }],
].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");

test("Anthropic streaming passthrough: bytes unchanged, system prompt and usage captured, key forwarded not stored", async () => {
  const up = await upstream((_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(SSE_ANTHROPIC.slice(0, 50));
    setTimeout(() => res.end(SSE_ANTHROPIC.slice(50)), 20);
  });
  const d = await daemon({ env: { ...process.env, ALIGN_UPSTREAM_ANTHROPIC: up.url } });
  const prev = process.env.ALIGN_UPSTREAM_ANTHROPIC;
  process.env.ALIGN_UPSTREAM_ANTHROPIC = up.url;
  try {
    const body = { model: "claude-sonnet-5-5", stream: true, system: [{ type: "text", text: "You are a careful synthetic agent." }], metadata: { user_id: "user_x_account__session_11111111-2222-3333-4444-555555555555" }, messages: [{ role: "user", content: "hi" }] };
    const r = await request(d.port, "POST", "/proxy/anthropic/v1/messages", body, { "x-api-key": "sk-ant-synthetic-key-not-real-000000", "anthropic-version": "2023-06-01" });
    assert.equal(r.status, 200);
    assert.equal(r.text, SSE_ANTHROPIC);
    assert.equal(up.seen[0].url, "/v1/messages");
    assert.equal(up.seen[0].headers["x-api-key"], "sk-ant-synthetic-key-not-real-000000");
    await new Promise((res) => setTimeout(res, 30));
    const s = d.ctx.db.prepare("SELECT * FROM spend_events").get() as any;
    assert.equal(s.request_key, "proxy:anthropic:msg_synth_1");
    assert.equal(s.session_id, "11111111-2222-3333-4444-555555555555"); // joins Claude Code hook sessions
    assert.deepEqual([s.input_tokens, s.output_tokens, s.pricing_basis], [1200, 340, "estimated"]);
    const blob = d.ctx.db.prepare("SELECT content FROM steering_blobs").get() as any;
    assert.equal(blob.content, "You are a careful synthetic agent.");
    const step = d.ctx.db.prepare("SELECT kind, target FROM exec_events").get() as any;
    assert.deepEqual({ ...step }, { kind: "model_step", target: "Bash" });
    const dump = JSON.stringify(d.ctx.db.prepare("SELECT * FROM exec_events").all()) + JSON.stringify(d.ctx.db.prepare("SELECT * FROM steering_blobs").all());
    assert.ok(!dump.includes("sk-ant-synthetic"));
  } finally {
    process.env.ALIGN_UPSTREAM_ANTHROPIC = prev;
    await d.close();
    await up.close();
  }
});

test("OpenAI chat and Google generateContent: system prompts, usage with cached tokens, unknown models unpriced", async () => {
  const up = await upstream((req, _b, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url!.startsWith("/v1/chat")) {
      res.end(JSON.stringify({ id: "chatcmpl-synth", model: "gpt-synthetic-unknown", usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 300 } }, choices: [{ message: { tool_calls: [{ function: { name: "apply_patch" } }] } }] }));
    } else {
      res.end(JSON.stringify({ responseId: "g-synth", modelVersion: "gemini-2.5-flash", usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, cachedContentTokenCount: 400, thoughtsTokenCount: 50 } }));
    }
  });
  process.env.ALIGN_UPSTREAM_OPENAI = up.url;
  process.env.ALIGN_UPSTREAM_GOOGLE = up.url;
  const d = await daemon();
  try {
    await request(d.port, "POST", "/proxy/openai/v1/chat/completions", { model: "gpt-synthetic-unknown", messages: [{ role: "developer", content: "Synthetic developer rules." }, { role: "user", content: "x" }] }, { authorization: "Bearer sk-synthetic" , "x-align-session": "oa-1" });
    await request(d.port, "POST", "/proxy/google/v1beta/models/gemini-2.5-flash:generateContent", { systemInstruction: { parts: [{ text: "Synthetic Gemini system." }] }, contents: [] }, { "x-align-session": "gg-1" });
    await new Promise((res) => setTimeout(res, 30));
    const rows = d.ctx.db.prepare("SELECT session_id, model, input_tokens, cache_read_tokens, output_tokens, pricing_basis, unpriced_reason FROM spend_events ORDER BY session_id").all() as any[];
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { session_id: "gg-1", model: "gemini-2.5-flash", input_tokens: 600, cache_read_tokens: 400, output_tokens: 150, pricing_basis: "estimated", unpriced_reason: null },
      { session_id: "oa-1", model: "gpt-synthetic-unknown", input_tokens: 200, cache_read_tokens: 300, output_tokens: 20, pricing_basis: "unpriced", unpriced_reason: "unknown_model" },
    ]);
    const blobs = (d.ctx.db.prepare("SELECT content FROM steering_blobs ORDER BY content").all() as any[]).map((b) => b.content);
    assert.deepEqual(blobs, ["Synthetic Gemini system.", "Synthetic developer rules."]);
  } finally {
    delete process.env.ALIGN_UPSTREAM_OPENAI;
    delete process.env.ALIGN_UPSTREAM_GOOGLE;
    await d.close();
    await up.close();
  }
});

test("OTLP /v1/traces: GenAI tool spans become exec events and usage spans become spend; protobuf is refused", async () => {
  const d = await daemon();
  try {
    const attr = (key: string, v: string | number) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v } });
    const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
    const t = Date.parse("2026-11-24T10:00:00Z");
    const body = {
      resourceSpans: [{
        resource: { attributes: [attr("service.name", "synthetic-otel-agent")] },
        scopeSpans: [{ spans: [
          { traceId: "a1", spanId: "s1", name: "chat", startTimeUnixNano: ns(t), endTimeUnixNano: ns(t + 900), attributes: [attr("gen_ai.conversation.id", "ot-1"), attr("gen_ai.provider.name", "anthropic"), attr("gen_ai.response.model", "claude-haiku-5-5"), attr("gen_ai.usage.input_tokens", 3000), attr("gen_ai.usage.output_tokens", 200), attr("gen_ai.usage.cache_read_input_tokens", 1000), attr("gen_ai.response.id", "msg_otel")] },
          { traceId: "a1", spanId: "s2", name: "execute_tool", startTimeUnixNano: ns(t + 1000), endTimeUnixNano: ns(t + 1500), status: { code: 2, message: "exit 1" }, attributes: [attr("gen_ai.conversation.id", "ot-1"), attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", "bash"), attr("gen_ai.tool.call.id", "c-otel"), attr("gen_ai.tool.call.arguments", JSON.stringify({ command: "npm test" }))] },
        ] }],
      }],
    };
    const r = await request(d.port, "POST", "/v1/traces", body);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.accepted, { spans: 2, exec_events: 1, spend_rows: 1 });
    const s = d.ctx.db.prepare("SELECT request_key, input_tokens, cache_read_tokens, pricing_basis FROM spend_events").get() as any;
    assert.deepEqual({ ...s }, { request_key: "otlp:msg_otel", input_tokens: 2000, cache_read_tokens: 1000, pricing_basis: "estimated" });
    const e = d.ctx.db.prepare("SELECT harness, kind, target, status, duration_ms FROM exec_events").get() as any;
    assert.deepEqual({ ...e }, { harness: "synthetic-otel-agent", kind: "shell", target: "npm test", status: "error", duration_ms: 500 });
    const pb = await request(d.port, "POST", "/v1/traces", "\x0a\x00", { "content-type": "application/x-protobuf" });
    assert.equal(pb.status, 415);
  } finally {
    await d.close();
  }
});
