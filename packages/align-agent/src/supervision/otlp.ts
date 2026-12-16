// POST /v1/traces: OTLP/HTTP JSON receiver for OpenTelemetry GenAI spans. Tool-execution spans become exec events;
// spans with token usage become spend rows. Protobuf is refused with a clear message instead of being half-parsed.
//
// Per the GenAI semantic conventions gen_ai.usage.input_tokens includes cached input, so fresh input is
// input - cache_read - cache_creation. An Anthropic cache-creation count has no 5m/1h split here and stays unpriced.
import type http from "node:http";
import { gunzipSync } from "node:zlib";
import { stmt, tx, type Db } from "./db/open.ts";
import { ingestEvent, touchSession } from "./engine/ingest.ts";
import { normalizeTool } from "./engine/normalize.ts";
import { providerForModel } from "./spend/provider.ts";
import { recordSpend } from "./spend/record.ts";
import { MAX_BODY, readBody, sendJson } from "./http-io.ts";

type Attrs = Record<string, unknown>;

function value(v: any): unknown {
  if (!v || typeof v !== "object") return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  if ("arrayValue" in v) return Array.isArray(v.arrayValue?.values) ? v.arrayValue.values.map(value) : [];
  return undefined;
}

function attrs(list: unknown): Attrs {
  const out: Attrs = Object.create(null);
  for (const a of Array.isArray(list) ? list : []) if (a && typeof a.key === "string") out[a.key] = value(a.value);
  return out;
}

const s = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

function provider(a: Attrs, model: string): string {
  const raw = (s(a["gen_ai.provider.name"]) ?? s(a["gen_ai.system"]) ?? "").toLowerCase();
  if (raw.includes("anthropic")) return "anthropic";
  if (raw.includes("openai") || raw.includes("azure")) return "openai";
  if (raw.includes("gemini") || raw.includes("google") || raw.includes("vertex")) return "google";
  return providerForModel(model);
}

export interface OtlpResult {
  spans: number;
  exec_events: number;
  spend_rows: number;
}

export function ingestTraces(db: Db, body: any, now = Date.now()): OtlpResult {
  return tx(db, () => ingestBatch(db, body, now));
}

function timestamp(value: unknown, fallback: number): number {
  const time = Math.round(Number(value) / 1e6);
  return Number.isSafeInteger(time) && time > 0 && time <= 8_640_000_000_000_000 ? time : fallback;
}

function ingestBatch(db: Db, body: any, now: number): OtlpResult {
  const out: OtlpResult = { spans: 0, exec_events: 0, spend_rows: 0 };
  for (const rs of Array.isArray(body?.resourceSpans) ? body.resourceSpans : []) {
    const res = attrs(rs?.resource?.attributes);
    for (const ss of Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : []) {
      for (const span of Array.isArray(ss?.spans) ? ss.spans : []) {
        if (!span || typeof span !== "object" || Array.isArray(span)) continue;
        out.spans++;
        const a = { ...res, ...attrs(span.attributes) };
        const ts = timestamp(span.startTimeUnixNano, now);
        const end = Math.max(ts, timestamp(span.endTimeUnixNano, ts));
        const harness = s(a["service.name"]) ?? s(a["gen_ai.agent.name"]) ?? "otlp";
        const session_id = s(a["gen_ai.conversation.id"]) ?? s(a["session.id"]) ?? s(a["conversation.id"]) ?? s(a["thread.id"]) ?? `otlp-${span.traceId ?? "unknown"}`;
        const cwd = s(a["process.cwd"]) ?? s(a["cwd"]) ?? s(a["code.workspace"]);
        const model = s(a["gen_ai.response.model"]) ?? s(a["gen_ai.request.model"]);
        touchSession(db, { session_id, harness, capture_tier: "otlp", cwd, model, kind: "control", status: "ok" }, ts);
        const toolName = s(a["gen_ai.tool.name"]);
        if (toolName || s(a["gen_ai.operation.name"]) === "execute_tool") {
          let args: unknown = a["gen_ai.tool.call.arguments"];
          if (typeof args === "string") {
            try {
              args = JSON.parse(args);
            } catch {
              /* keep string */
            }
          }
          const tool = normalizeTool(toolName ?? s(span.name), args, cwd);
          const failed = span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR";
          const sourceId = s(a["gen_ai.tool.call.id"]) ?? (s(span.traceId) && s(span.spanId) ? `${span.traceId}:${span.spanId}` : null);
          tool.items.forEach((it, i) => {
            const callId = sourceId && (tool.items.length > 1 ? `${sourceId}#${i}` : sourceId);
            if (callId && stmt(db, "SELECT 1 FROM exec_events WHERE session_id = ? AND call_id = ? AND status <> 'started'").get(session_id, callId)) return;
            ingestEvent(db, {
              ts, session_id, harness, capture_tier: "otlp", cwd, call_id: callId,
              kind: it.kind, tool_name: toolName ?? s(span.name), target: it.target, args, status: it.via === "shell" ? "unconfirmed" : failed ? "error" : "ok", error: failed ? s(span.status?.message) ?? "span error" : null, duration_ms: end - ts,
            }, now);
            out.exec_events++;
          });
        }
        const inTok = n(a["gen_ai.usage.input_tokens"]);
        const outTok = n(a["gen_ai.usage.output_tokens"]);
        if (model && (inTok != null || outTok != null)) {
          const cacheRead = n(a["gen_ai.usage.cache_read_input_tokens"]) ?? n(a["gen_ai.usage.cache_read.input_tokens"]) ?? 0;
          const cacheWrite = n(a["gen_ai.usage.cache_creation_input_tokens"]) ?? n(a["gen_ai.usage.cache_creation.input_tokens"]) ?? 0;
          const total = inTok ?? 0;
          const spend = recordSpend(db, {
            request_key: `otlp:${s(a["gen_ai.response.id"]) ?? `${span.traceId}:${span.spanId}`}`,
            ts: end, session_id, harness, provider: provider(a, model), model, query_source: "main",
            input_tokens: Math.max(0, total - cacheRead - cacheWrite), output_tokens: outTok ?? 0, cache_read_tokens: cacheRead, cache_write_unsplit: cacheWrite,
            total_input_for_long_context: total, source: "otlp",
          });
          if (spend.inserted) out.spend_rows++;
        }
      }
    }
  }
  return out;
}

export async function handleOtlp(db: Db, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return sendJson(res, 415, { error: "Use OTLP/HTTP JSON." });
  const encoding = String(req.headers["content-encoding"] ?? "identity").toLowerCase();
  if (encoding !== "identity" && encoding !== "gzip") return sendJson(res, 415, { error: "Unsupported trace compression." });
  let body;
  try {
    const bytes = await readBody(req);
    body = JSON.parse((encoding === "gzip" ? gunzipSync(bytes, { maxOutputLength: MAX_BODY }) : bytes).toString("utf8"));
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number };
    if (err.status === 413 || err.code === "ERR_BUFFER_TOO_LARGE") return sendJson(res, 413, { error: "Trace request is too large." });
    return sendJson(res, 400, { error: "Invalid trace request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || (body.resourceSpans !== undefined && !Array.isArray(body.resourceSpans))) {
    return sendJson(res, 400, { error: "Expected an OTLP trace object." });
  }
  sendJson(res, 200, { partialSuccess: {}, accepted: ingestTraces(db, body) });
}
