// Tier A passthrough proxy: /proxy/anthropic/*, /proxy/openai/*, /proxy/google/*. Any BYOK harness pointed at it via
// ANTHROPIC_BASE_URL / OPENAI_BASE_URL / GEMINI_API_BASE gets its requests forwarded unchanged (streams included) while
// Align records the exact wire system prompt, model, token usage and tool calls. API keys are forwarded, never stored.
import crypto from "node:crypto";
import { once } from "node:events";
import type http from "node:http";
import type { Db } from "./db/open.ts";
import { ingestEvent, touchSession } from "./engine/ingest.ts";
import { updateSessionSteering } from "./engine/steering.ts";
import { claudeCounts } from "./spend/claude.ts";
import type { Counts } from "./spend/prices.ts";
import { pricedSource, proxyGroup, recordSpend } from "./spend/record.ts";
import { readBody } from "./http-io.ts";

export type Provider = "anthropic" | "openai" | "google";

export const UPSTREAM_DEFAULTS: Record<Provider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  google: "https://generativelanguage.googleapis.com",
};

export function upstreamFor(p: Provider, env: NodeJS.ProcessEnv = process.env): string {
  return (env[`ALIGN_UPSTREAM_${p.toUpperCase()}`] || UPSTREAM_DEFAULTS[p]).replace(/\/+$/, "");
}

const HOP = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length", "accept-encoding"]);
const MAX_REQ = 32 * 1024 * 1024;
const MAX_CAPTURE = 16 * 1024 * 1024;
const PROVIDER_HEADERS = new Set([
  "accept", "authorization", "content-type", "user-agent", "x-api-key",
  "anthropic-beta", "anthropic-version", "openai-beta", "openai-organization", "openai-project", "openai-intent",
  "x-goog-api-key", "x-goog-user-project",
]);

/** Validate upstreams configured by the operator before opening a listener. */
export function proxyUpstreams(env: NodeJS.ProcessEnv): Record<Provider, string> {
  const checked = {} as Record<Provider, string>;
  for (const provider of Object.keys(UPSTREAM_DEFAULTS) as Provider[]) {
    const url = new URL(upstreamFor(provider, env));
    const localHttp = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((!localHttp && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid upstream URL for " + provider + ".");
    }
    checked[provider] = url.href.replace(/\/+$/, "");
  }
  return checked;
}

// ---- Request-side capture ---------------------------------------------------------------------------------------

function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((b: any) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).filter(Boolean).join("\n");
  if (v && typeof v === "object" && Array.isArray((v as any).parts)) return textOf((v as any).parts);
  if (v && typeof v === "object" && typeof (v as any).text === "string") return (v as any).text;
  return "";
}

/** The system/developer instructions exactly as sent on the wire, one entry per block. */
export function wireSystem(p: Provider, body: any): string[] {
  if (!body || typeof body !== "object") return [];
  if (p === "anthropic") {
    if (typeof body.system === "string") return body.system ? [body.system] : [];
    return Array.isArray(body.system) ? body.system.map((b: any) => textOf(b)).filter(Boolean) : [];
  }
  if (p === "openai") {
    const out: string[] = [];
    if (typeof body.instructions === "string" && body.instructions) out.push(body.instructions);
    for (const m of [...(Array.isArray(body.messages) ? body.messages : []), ...(Array.isArray(body.input) ? body.input : [])]) {
      if (m && (m.role === "system" || m.role === "developer")) {
        const t = textOf(m.content);
        if (t) out.push(t);
      }
    }
    return out;
  }
  const si = body.systemInstruction ?? body.system_instruction;
  const t = si ? textOf(si) : "";
  return t ? [t] : [];
}

function modelFromPath(p: Provider, pathname: string): string | null {
  if (p !== "google") return null;
  const m = /\/models\/([^/:]+)/.exec(pathname);
  return m ? m[1] : null;
}

function harnessFromUa(ua: string): string {
  const u = ua.toLowerCase();
  if (u.includes("claude-cli") || u.includes("claude-code")) return "claude-code";
  if (u.includes("codex")) return "codex";
  if (u.includes("opencode")) return "opencode";
  if (u.includes("antigravity")) return "antigravity";
  if (u.includes("gemini-cli")) return "gemini-cli";
  return "proxy";
}

export function sessionFor(p: Provider, body: any, headers: http.IncomingHttpHeaders, harness: string, sys: string[]): string {
  const h = headers["x-align-session"];
  if (typeof h === "string" && h) return h;
  // Claude Code puts its session id in metadata.user_id; using it joins proxy capture with hook capture.
  const uid = body?.metadata?.user_id;
  if (typeof uid === "string") {
    // `..._session_<id>`, or JSON with a `session_id`.
    const m = /session_(?:id"\s*:\s*")?([0-9a-f-]{36})/i.exec(uid);
    if (m) return m[1];
  }
  const key = typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : null;
  if (key) return `proxy-${p}-${key.slice(0, 64)}`;
  const day = new Date().toISOString().slice(0, 10);
  return `proxy-${p}-${harness}-${crypto.createHash("sha256").update(`${headers["user-agent"] ?? ""}\0${sys.join("\0")}\0${day}`).digest("hex").slice(0, 12)}`;
}

// ---- Response-side capture --------------------------------------------------------------------------------------

export interface Captured {
  id: string | null;
  model: string | null;
  counts: Counts | null;
  /** OpenAI/Google total input (cached included), for the long-context check. */
  total_input?: number;
  tools: string[];
  /** Anthropic usage.speed said "fast". */
  fast?: boolean;
  /** Anthropic usage.inference_geo said "us". */
  us_only?: boolean;
}

function sseEvents(text: string): { event: string | null; data: any }[] {
  const out: { event: string | null; data: any }[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event: string | null = null;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    const raw = data.join("\n");
    if (raw === "[DONE]") continue;
    try {
      out.push({ event, data: JSON.parse(raw) });
    } catch {
      /* not JSON */
    }
  }
  return out;
}

const nn = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);

function openaiCounts(u: any): { counts: Counts; total: number } | null {
  if (!u) return null;
  const input = nn(u.prompt_tokens ?? u.input_tokens);
  const cached = nn(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens);
  const output = nn(u.completion_tokens ?? u.output_tokens);
  return { counts: { input: Math.max(0, input - cached), output, cache_read: cached, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }, total: input };
}

function googleCounts(u: any): { counts: Counts; total: number } | null {
  if (!u) return null;
  const prompt = nn(u.promptTokenCount);
  const cached = nn(u.cachedContentTokenCount);
  const output = nn(u.candidatesTokenCount) + nn(u.thoughtsTokenCount);
  return { counts: { input: Math.max(0, prompt - cached), output, cache_read: cached, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }, total: prompt };
}

export function captureResponse(p: Provider, text: string, streaming: boolean): Captured {
  const out: Captured = { id: null, model: null, counts: null, tools: [] };
  if (p === "anthropic") {
    if (!streaming) {
      const j = JSON.parse(text);
      out.id = j.id ?? null;
      out.model = j.model ?? null;
      out.counts = claudeCounts(j.usage);
      out.fast = j.usage?.speed === "fast";
      out.us_only = j.usage?.inference_geo === "us";
      for (const b of Array.isArray(j.content) ? j.content : []) if (b?.type === "tool_use" && b.name) out.tools.push(b.name);
      return out;
    }
    let usage: any = null;
    for (const { data } of sseEvents(text)) {
      if (data.type === "message_start") {
        out.id = data.message?.id ?? null;
        out.model = data.message?.model ?? null;
        usage = { ...(data.message?.usage ?? {}) };
      } else if (data.type === "message_delta" && data.usage) {
        usage = { ...(usage ?? {}), ...data.usage }; // output_tokens here is the final cumulative count
      } else if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
        out.tools.push(data.content_block.name);
      }
    }
    out.counts = usage ? claudeCounts(usage) : null;
    out.fast = usage?.speed === "fast";
    out.us_only = usage?.inference_geo === "us";
    return out;
  }
  if (p === "openai") {
    const take = (j: any) => {
      out.id = j.id ?? out.id;
      out.model = j.model ?? out.model;
      const c = openaiCounts(j.usage);
      if (c) {
        out.counts = c.counts;
        out.total_input = c.total;
      }
      for (const ch of Array.isArray(j.choices) ? j.choices : []) {
        for (const tc of ch?.message?.tool_calls ?? ch?.delta?.tool_calls ?? []) if (tc?.function?.name) out.tools.push(tc.function.name);
      }
      for (const o of Array.isArray(j.output) ? j.output : []) if ((o?.type === "function_call" || o?.type === "custom_tool_call") && o.name) out.tools.push(o.name);
    };
    if (!streaming) take(JSON.parse(text));
    else for (const { data } of sseEvents(text)) take(data.response && (data.type === "response.completed" || data.type === "response.done") ? data.response : data.type?.startsWith?.("response.") ? {} : data);
    return out;
  }
  const take = (j: any) => {
    out.id = j.responseId ?? out.id;
    out.model = j.modelVersion ?? out.model;
    const c = googleCounts(j.usageMetadata);
    if (c) {
      out.counts = c.counts;
      out.total_input = c.total;
    }
    for (const cand of Array.isArray(j.candidates) ? j.candidates : []) for (const part of cand?.content?.parts ?? []) if (part?.functionCall?.name) out.tools.push(part.functionCall.name);
  };
  if (!streaming) {
    const j = JSON.parse(text);
    for (const x of Array.isArray(j) ? j : [j]) take(x); // streamGenerateContent without alt=sse returns a JSON array
  } else for (const { data } of sseEvents(text)) take(data);
  return out;
}

// ---- Handler --------------------------------------------------------------------------------------------------------

export async function handleProxy(db: Db, req: http.IncomingMessage, res: http.ServerResponse, url: URL, env: NodeJS.ProcessEnv = process.env, upstreams?: Record<Provider, string>): Promise<void> {
  const m = /^\/proxy\/(anthropic|openai|google)(\/.*)?$/.exec(url.pathname);
  if (!m) {
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown proxy provider" }));
    return;
  }
  const p = m[1] as Provider;
  const rest = m[2] ?? "/";
  const body = await readBody(req, MAX_REQ);
  let parsed: any = null;
  if (body.length && String(req.headers["content-type"] ?? "").includes("json")) {
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      /* forward as is */
    }
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP.has(k) || k.startsWith("x-align-") || v == null) continue;
    if (upstreams && !PROVIDER_HEADERS.has(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  headers["accept-encoding"] = "identity"; // so streams can be read as they pass
  if (res.destroyed) return;
  const target = `${upstreams?.[p] ?? upstreamFor(p, env)}${rest}${url.search}`;
  const started = Date.now();
  const disconnect = new AbortController();
  res.once("close", () => disconnect.abort());
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method, headers, body: body.length && req.method !== "GET" && req.method !== "HEAD" ? body : undefined,
      redirect: upstreams ? "error" : "manual", signal: disconnect.signal,
    });
  } catch (err) {
    if (res.destroyed) return;
    const detail = upstreams ? "" : " (" + (err as Error).message + ")";
    res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "align proxy: upstream unreachable" + detail }));
    return;
  }
  const outHeaders: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    if (upstreams && k === "set-cookie") return;
    if (!HOP.has(k) && k !== "content-encoding") outHeaders[k] = v;
  });
  res.writeHead(upstream.status, outHeaders);
  const chunks: Buffer[] = [];
  let captured = 0;
  let truncated = false;
  if (upstream.body) {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      const b = Buffer.from(chunk);
      if (!res.write(b)) await once(res, "drain", { signal: disconnect.signal });
      if (b.length > MAX_CAPTURE - captured) truncated = true;
      if (captured < MAX_CAPTURE) {
        const kept = b.subarray(0, MAX_CAPTURE - captured);
        chunks.push(kept);
        captured += kept.length;
      }
    }
  }
  res.end();
  // Recording happens after the client has its bytes; a capture failure never breaks the call.
  try {
    recordExchange(db, p, rest, req.headers, parsed, upstream.status, String(upstream.headers.get("content-type") ?? ""), Buffer.concat(chunks).toString("utf8"), truncated, started, Date.now(), upstream.headers.get("request-id"));
  } catch {
    /* best effort */
  }
}

export function recordExchange(
  db: Db, p: Provider, pathname: string, reqHeaders: http.IncomingHttpHeaders, body: any, status: number, contentType: string, text: string, truncated: boolean, started: number, now = Date.now(), requestId: string | null = null,
): { session_id: string; captured: Captured | null } | null {
  if (!body || typeof body !== "object") return null;
  const ua = String(reqHeaders["user-agent"] ?? "");
  const harness = typeof reqHeaders["x-align-harness"] === "string" ? (reqHeaders["x-align-harness"] as string) : harnessFromUa(ua);
  const sys = wireSystem(p, body);
  const session_id = sessionFor(p, body, reqHeaders, harness, sys);
  const cwd = typeof reqHeaders["x-align-cwd"] === "string" ? (reqHeaders["x-align-cwd"] as string) : null;
  const reqModel = (typeof body.model === "string" ? body.model : null) ?? modelFromPath(p, pathname);
  touchSession(db, { session_id, harness, capture_tier: "proxy", cwd, model: reqModel, kind: "model_step", status: "ok" }, started);
  if (sys.length) {
    updateSessionSteering(db, session_id, { kind: "wire_system", sources: sys.map((t, i) => ({ kind: "wire_system" as const, label: `${p}:system[${i}]`, content: t, captured_via: "proxy" })) }, started);
  }
  if (status < 200 || status >= 300) return { session_id, captured: null };
  const streaming = contentType.includes("event-stream");
  let cap: Captured;
  try {
    cap = truncated ? { id: null, model: null, counts: null, tools: [] } : captureResponse(p, text, streaming);
  } catch {
    cap = { id: null, model: null, counts: null, tools: [] };
  }
  const model = cap.model ?? reqModel ?? "unknown";
  // Claude Code writes the same request, under the same request id, to its session log. One key means one row, whichever
  // is read first, and the log's row replaces the proxy's.
  const logged = p === "anthropic" && harness === "claude-code" && requestId ? requestId : null;
  const known = logged ? db.prepare("SELECT 1 FROM spend_events WHERE request_key = ?").get(`claude-code:${logged}`) : undefined;
  const key = logged && cap.counts ? `claude-code:${logged}` : cap.id ? `proxy:${p}:${cap.id}` : `proxy:${p}:${crypto.createHash("sha256").update(`${session_id}\0${started}\0${text.length}`).digest("hex").slice(0, 24)}`;
  if (!known) recordSpend(db, {
    request_key: key, ts: now, session_id, harness, provider: p, model, query_source: "main",
    input_tokens: cap.counts?.input ?? 0, output_tokens: cap.counts?.output ?? 0, cache_read_tokens: cap.counts?.cache_read ?? 0,
    cache_write_5m: cap.counts?.cache_write_5m ?? 0, cache_write_1h: cap.counts?.cache_write_1h ?? 0, cache_write_unsplit: cap.counts?.cache_write_unsplit ?? 0,
    total_input_for_long_context: cap.total_input, source: pricedSource("proxy", cap), fast: cap.fast, us_only: cap.us_only, retract_group: logged ? proxyGroup(logged) : null, force_unpriced: cap.counts ? null : truncated ? "capture_truncated" : "usage_missing",
  });
  ingestEvent(db, { ts: now, session_id, harness, kind: "model_step", tool_name: model, target: cap.tools.length ? cap.tools.join(",") : null, args: cap.tools.length ? { tool_calls: cap.tools } : null, status: "ok", duration_ms: now - started }, now);
  return { session_id, captured: cap };
}
