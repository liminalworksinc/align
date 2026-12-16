// Anthropic Messages API provider (api.anthropic.com/v1/messages).
// Deterministic JSON serialization, x-api-key + anthropic-version headers, stream: false,
// disable_parallel_tool_use: true, coalesced tool_result user turns, thinking/redacted_thinking
// opaqueState replay, optional ephemeral prompt caching, and BigInt 5m/1h/over pricing.
import { actualMicrosForUsage, worstCaseMicrosForPrices } from "../spend.ts";
import type { Probe, ProviderHeaders, ProviderRequestSpec, ReviewProvider } from "../provider.ts";
import type { Destination, ModelResponse, TokenUsage, ToolCall, V3Prices } from "../types.ts";

export const ANTHROPIC_HOST = "api.anthropic.com";
export const ANTHROPIC_PATH = "/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";
export const ANTHROPIC_MODEL_PREFERENCE = Object.freeze([
  "claude-sonnet-5-5",
  "claude-sonnet-4-6",
  "claude-opus-5-5",
  "claude-opus-4-6",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
]);
export const ANTHROPIC_DEFAULT_RETENTION = "Not stored for training (Anthropic commercial API retention applies)";

const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;
const USER_AGENT = "align-local";
const ALLOWED_STOP_REASONS = new Set(["end_turn", "tool_use", "stop_sequence", "max_tokens"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseToolInputObject(argumentsJson: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    throw new TypeError("Malformed request spec");
  }
  if (!isRecord(parsed)) throw new TypeError("Malformed request spec");
  return parsed;
}

function sanitizeOpaqueThinkingBlock(block: unknown): Record<string, unknown> | null {
  if (!isRecord(block) || typeof block.type !== "string") return null;
  if (block.type === "thinking") {
    if (typeof block.thinking !== "string" || !block.thinking.isWellFormed() ||
        typeof block.signature !== "string" || !block.signature || !block.signature.isWellFormed()) {
      return null;
    }
    return { type: "thinking", thinking: block.thinking, signature: block.signature };
  }
  if (block.type === "redacted_thinking") {
    if (typeof block.data !== "string" || !block.data || !block.data.isWellFormed()) return null;
    return { type: "redacted_thinking", data: block.data };
  }
  return null;
}

/**
 * Deterministic UTF-8 JSON bytes for Anthropic Messages API. Fixed key order, stream: false,
 * coalesced user/tool_result turns, thinking/redacted_thinking replay, disable_parallel_tool_use: true.
 * Throws TypeError without echoing request content on any malformed spec.
 */
export function buildAnthropicRequestBody(spec: ProviderRequestSpec): Buffer {
  if (!isRecord(spec) || typeof spec.model !== "string" || !spec.model ||
      typeof spec.instructions !== "string" || !Array.isArray(spec.messages) || spec.messages.length === 0 ||
      !Number.isSafeInteger(spec.maxOutputTokens) || spec.maxOutputTokens <= 0 ||
      (spec.tools !== undefined && !Array.isArray(spec.tools))) {
    throw new TypeError("Malformed request spec");
  }

  const messages: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];
  const appendToRole = (role: "user" | "assistant", blocks: unknown[]) => {
    if (blocks.length === 0) throw new TypeError("Malformed request spec");
    const prev = messages.at(-1);
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of spec.messages) {
    if (!isRecord(msg) || typeof msg.role !== "string") throw new TypeError("Malformed request spec");
    if (msg.role === "user") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      appendToRole("user", [{ type: "text", text: msg.text }]);
    } else if (msg.role === "tool_result") {
      if (typeof msg.callId !== "string" || !msg.callId || typeof msg.output !== "string") {
        throw new TypeError("Malformed request spec");
      }
      appendToRole("user", [{ type: "tool_result", tool_use_id: msg.callId, content: msg.output }]);
    } else if (msg.role === "assistant") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      const blocks: unknown[] = [];
      if (Array.isArray(msg.opaqueState)) {
        for (const item of msg.opaqueState) {
          const clean = sanitizeOpaqueThinkingBlock(item);
          if (!clean) throw new TypeError("Malformed request spec");
          blocks.push(clean);
        }
      }
      if (msg.text.length > 0) {
        blocks.push({ type: "text", text: msg.text });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const call of msg.toolCalls) {
          if (!isRecord(call) || typeof call.id !== "string" || !call.id ||
              typeof call.name !== "string" || !call.name || typeof call.arguments !== "string") {
            throw new TypeError("Malformed request spec");
          }
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: parseToolInputObject(call.arguments),
          });
        }
      }
      appendToRole("assistant", blocks);
    } else {
      throw new TypeError("Malformed request spec");
    }
  }

  if (messages.length === 0 || messages[0]!.role !== "user") {
    throw new TypeError("Malformed request spec");
  }

  const systemBlock: Record<string, unknown> = { type: "text", text: spec.instructions };
  if (spec.cacheSystemPrefix === true) {
    systemBlock.cache_control = { type: "ephemeral" };
  }

  const request: Record<string, unknown> = {
    model: spec.model,
    max_tokens: spec.maxOutputTokens,
    stream: false,
    system: [systemBlock],
    messages,
  };

  if (spec.tools && spec.tools.length > 0) {
    const tools = spec.tools.map((tool, index) => {
      if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name ||
          typeof tool.description !== "string" || !isRecord(tool.parameters)) {
        throw new TypeError("Malformed tool definition");
      }
      const mapped: Record<string, unknown> = {
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      };
      if (spec.cacheSystemPrefix === true && index === spec.tools!.length - 1) {
        mapped.cache_control = { type: "ephemeral" };
      }
      return mapped;
    });
    request.tools = tools;
    request.tool_choice = spec.toolChoice === "none"
      ? { type: "none" }
      : { type: "auto", disable_parallel_tool_use: true };
  }

  return Buffer.from(JSON.stringify(request), "utf8");
}

/**
 * Strict Anthropic Messages API response parser. Returns null for any malformed, errored, refusal,
 * or non-length incomplete response. Never throws.
 */
export function parseAnthropicResponse(body: Buffer): (ModelResponse & { readonly truncated: boolean }) | null {
  try {
    if (!Buffer.isBuffer(body)) return null;
    const response: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isRecord(response) || response.type !== "message" || response.role !== "assistant") return null;
    if (typeof response.stop_reason !== "string" || !ALLOWED_STOP_REASONS.has(response.stop_reason)) return null;
    if (!Array.isArray(response.content)) return null;

    const truncated = response.stop_reason === "max_tokens";
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    const opaqueState: unknown[] = [];

    for (const block of response.content as unknown[]) {
      if (!isRecord(block) || typeof block.type !== "string") return null;
      if (block.type === "text") {
        if (typeof block.text !== "string" || !block.text.isWellFormed()) return null;
        texts.push(block.text);
      } else if (block.type === "tool_use") {
        if (typeof block.id !== "string" || !block.id || !block.id.isWellFormed() ||
            typeof block.name !== "string" || !block.name || !block.name.isWellFormed() ||
            !isRecord(block.input)) {
          return null;
        }
        const args = JSON.stringify(block.input);
        if (!args.isWellFormed()) return null;
        toolCalls.push(Object.freeze({ id: block.id, name: block.name, arguments: args }));
      } else if (block.type === "thinking") {
        if (typeof block.thinking !== "string" || !block.thinking.isWellFormed() ||
            typeof block.signature !== "string" || !block.signature || !block.signature.isWellFormed()) {
          return null;
        }
        opaqueState.push(Object.freeze({
          type: "thinking",
          thinking: block.thinking,
          signature: block.signature,
        }));
      } else if (block.type === "redacted_thinking") {
        if (typeof block.data !== "string" || !block.data || !block.data.isWellFormed()) return null;
        opaqueState.push(Object.freeze({
          type: "redacted_thinking",
          data: block.data,
        }));
      }
    }

    const text = texts.join("\n");
    if (!text.isWellFormed()) return null;

    const rawUsage = isRecord(response.usage) ? response.usage : {};
    let inputTokens = tokenCount(rawUsage.input_tokens);
    let outputTokens = tokenCount(rawUsage.output_tokens);
    let cacheReadTokens = 0;
    let cacheWrite5mTokens = 0;
    let cacheWrite1hTokens = 0;
    let cacheWriteUnsplitTokens = 0;
    let usageCorrupt = false;

    if (rawUsage.cache_read_input_tokens !== undefined && rawUsage.cache_read_input_tokens !== null) {
      const n = tokenCount(rawUsage.cache_read_input_tokens);
      if (n === null) usageCorrupt = true;
      else cacheReadTokens = n;
    }

    if (rawUsage.cache_creation !== undefined && rawUsage.cache_creation !== null) {
      if (!isRecord(rawUsage.cache_creation)) {
        usageCorrupt = true;
      } else {
        if (rawUsage.cache_creation.ephemeral_5m_input_tokens !== undefined &&
            rawUsage.cache_creation.ephemeral_5m_input_tokens !== null) {
          const n = tokenCount(rawUsage.cache_creation.ephemeral_5m_input_tokens);
          if (n === null) usageCorrupt = true;
          else cacheWrite5mTokens = n;
        }
        if (rawUsage.cache_creation.ephemeral_1h_input_tokens !== undefined &&
            rawUsage.cache_creation.ephemeral_1h_input_tokens !== null) {
          const n = tokenCount(rawUsage.cache_creation.ephemeral_1h_input_tokens);
          if (n === null) usageCorrupt = true;
          else cacheWrite1hTokens = n;
        }
        if (rawUsage.cache_creation_input_tokens !== undefined && rawUsage.cache_creation_input_tokens !== null) {
          const total = tokenCount(rawUsage.cache_creation_input_tokens);
          if (total === null) usageCorrupt = true;
          else if (total > cacheWrite5mTokens + cacheWrite1hTokens) {
            cacheWriteUnsplitTokens = total - cacheWrite5mTokens - cacheWrite1hTokens;
          }
        }
      }
    } else if (rawUsage.cache_creation_input_tokens !== undefined && rawUsage.cache_creation_input_tokens !== null) {
      // Legacy unsplit cache write count: fail closed in actualMicros at max(5m, 1h).
      const n = tokenCount(rawUsage.cache_creation_input_tokens);
      if (n === null) usageCorrupt = true;
      else cacheWriteUnsplitTokens = n;
    }

    if (usageCorrupt) {
      // Fail closed: corrupted cache counters invalidate usage so the broker retains worst-case spend.
      inputTokens = null;
      outputTokens = null;
      cacheReadTokens = 0;
      cacheWrite5mTokens = 0;
      cacheWrite1hTokens = 0;
      cacheWriteUnsplitTokens = 0;
    }

    const usage: TokenUsage = Object.freeze({
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWrite5mTokens > 0 ? { cacheWrite5mTokens } : {}),
      ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
      ...(cacheWriteUnsplitTokens > 0 ? { cacheWriteUnsplitTokens } : {}),
    });

    const frozenOpaque = Object.freeze(opaqueState);
    return Object.freeze({
      text,
      toolCalls: Object.freeze(toolCalls),
      outputItems: frozenOpaque,
      opaqueState: frozenOpaque,
      inputTokens,
      outputTokens,
      usage,
      truncated,
    });
  } catch { return null; }
}

export function createAnthropicProvider(destination: Destination): ReviewProvider {
  const dest: Destination = Object.freeze({
    ...destination,
    provider: "anthropic",
    scheme: "https",
    host: destination.host || ANTHROPIC_HOST,
    port: destination.port ?? 443,
    path: destination.path || ANTHROPIC_PATH,
  });

  return Object.freeze({
    kind: "anthropic" as const,
    displayName: "Anthropic",
    destination: dest,
    modelPreference: ANTHROPIC_MODEL_PREFERENCE,
    requiresKey: true,

    buildRequestBody: buildAnthropicRequestBody,

    buildHeaders(apiKey: string | null, bodyByteLength: number): ProviderHeaders | null {
      if (typeof apiKey !== "string" || !KEY_SHAPE.test(apiKey) ||
          !Number.isSafeInteger(bodyByteLength) || bodyByteLength < 0) {
        return null;
      }
      return Object.freeze({
        "content-type": "application/json",
        "content-length": String(bodyByteLength),
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        connection: "close",
        "user-agent": USER_AGENT,
      });
    },

    parseResponse: parseAnthropicResponse,

    worstCaseMicros(
      inputBytes: number,
      maxOutputTokens: number,
      prices: V3Prices,
      options?: { readonly cacheSystemPrefix?: boolean },
    ): number {
      return worstCaseMicrosForPrices(prices, inputBytes, maxOutputTokens, options);
    },

    actualMicros(usage: TokenUsage, prices: V3Prices): number {
      return actualMicrosForUsage(prices, usage);
    },

    buildProbeBody(model: string): Buffer {
      return buildAnthropicRequestBody({
        model,
        instructions: "Reply with ok.",
        messages: [{ role: "user", text: "ok" }],
        maxOutputTokens: 16,
      });
    },

    classifyProbeStatus(status: number | null, body: Buffer | null): Probe {
      if (status === null) return { ok: false, reason: "network" };
      if (status === 200) {
        return body && parseAnthropicResponse(body) ? { ok: true } : { ok: false, reason: "bad_response", status };
      }
      if (status === 401 || status === 403) return { ok: false, reason: "bad_key", status };
      if (status === 404) return { ok: false, reason: "no_model", status };
      if (status === 429 || status === 529) return { ok: false, reason: "rate_limited", status };
      if (status === 400 && body) {
        try {
          const parsed = JSON.parse(body.toString("utf8")) as { error?: { type?: unknown; message?: unknown } };
          const type = typeof parsed?.error?.type === "string" ? parsed.error.type : "";
          const msg = typeof parsed?.error?.message === "string" ? parsed.error.message.toLowerCase() : "";
          if (type === "not_found_error" || msg.includes("model")) return { ok: false, reason: "no_model", status };
        } catch { /* ignore */ }
      }
      return { ok: false, reason: "bad_response", status };
    },
  });
}
