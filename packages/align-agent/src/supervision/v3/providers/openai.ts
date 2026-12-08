// OpenAI Responses API provider. Preserves 100% of existing responses.ts request/response semantics:
// store: false, no streaming, encrypted reasoning item replay, and Bearer token authentication.
import {
  assistantText,
  buildRequestBody as buildResponsesBody,
  functionOutput,
  parseResponse as parseResponsesBody,
  userText,
} from "../responses.ts";
import type { InputItem } from "../responses.ts";
import { actualMicrosForUsage, worstCaseMicrosForPrices } from "../spend.ts";
import type { Probe, ProviderHeaders, ProviderRequestSpec, ReviewProvider } from "../provider.ts";
import type { Destination, ModelResponse, TokenUsage, V3Prices } from "../types.ts";

export const OPENAI_HOST = "api.openai.com";
export const OPENAI_PATH = "/v1/responses";
/** Tried in order by `align on` against the account's model list. */
export const OPENAI_MODEL_PREFERENCE = Object.freeze([
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5",
]);
export const OPENAI_DEFAULT_RETENTION = "Not stored for training (provider abuse-monitoring retention applies)";

const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;
const USER_AGENT = "align-local";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Build deterministic OpenAI Responses API bytes from provider-neutral messages. */
export function buildOpenAIRequestBody(spec: ProviderRequestSpec): Buffer {
  if (!isRecord(spec) || !Array.isArray(spec.messages)) throw new TypeError("Malformed request spec");
  const input: InputItem[] = [];
  for (const msg of spec.messages) {
    if (!isRecord(msg) || typeof msg.role !== "string") throw new TypeError("Malformed request spec");
    if (msg.role === "user") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      input.push(userText(msg.text));
    } else if (msg.role === "assistant") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      if (Array.isArray(msg.opaqueState) && msg.opaqueState.length > 0) {
        input.push(...msg.opaqueState);
      } else {
        if (msg.text.length > 0 || !Array.isArray(msg.toolCalls) || msg.toolCalls.length === 0) {
          input.push(assistantText(msg.text));
        }
        if (Array.isArray(msg.toolCalls)) {
          for (const call of msg.toolCalls) {
            if (!isRecord(call) || typeof call.id !== "string" || !call.id ||
                typeof call.name !== "string" || !call.name || typeof call.arguments !== "string") {
              throw new TypeError("Malformed request spec");
            }
            input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
          }
        }
      }
    } else if (msg.role === "tool_result") {
      if (typeof msg.callId !== "string" || !msg.callId || typeof msg.output !== "string") {
        throw new TypeError("Malformed request spec");
      }
      input.push(functionOutput(msg.callId, msg.output));
    } else {
      throw new TypeError("Malformed request spec");
    }
  }
  return buildResponsesBody({
    model: spec.model,
    instructions: spec.instructions,
    input,
    maxOutputTokens: spec.maxOutputTokens,
    tools: spec.tools,
    toolChoice: spec.toolChoice,
  });
}

/**
 * Parse an OpenAI Responses API body. Preserves the exact shape of responses.ts:parseResponse, attaching
 * structured `usage` when `input_tokens_details.cached_tokens` is reported. Never throws.
 */
export function parseOpenAIResponse(body: Buffer): ModelResponse | null {
  const parsed = parseResponsesBody(body);
  if (!parsed) return null;
  try {
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as {
      usage?: { input_tokens_details?: { cached_tokens?: unknown } };
    };
    const cached = isRecord(raw?.usage) && isRecord(raw.usage.input_tokens_details)
      ? tokenCount(raw.usage.input_tokens_details.cached_tokens) : null;
    if (cached !== null && cached > 0 && parsed.inputTokens !== null && cached <= parsed.inputTokens) {
      const usage: TokenUsage = Object.freeze({
        inputTokens: parsed.inputTokens - cached,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: cached,
      });
      return Object.freeze({ ...parsed, usage });
    }
  } catch { /* fall through to base parsed response */ }
  return parsed;
}

export function createOpenAIProvider(destination: Destination): ReviewProvider {
  const dest: Destination = Object.freeze({ ...destination, provider: "openai" });
  return Object.freeze({
    kind: "openai" as const,
    displayName: "OpenAI",
    destination: dest,
    modelPreference: OPENAI_MODEL_PREFERENCE,
    requiresKey: true,

    buildRequestBody: buildOpenAIRequestBody,

    buildHeaders(apiKey: string | null, bodyByteLength: number): ProviderHeaders | null {
      if (typeof apiKey !== "string" || !KEY_SHAPE.test(apiKey) ||
          !Number.isSafeInteger(bodyByteLength) || bodyByteLength < 0) {
        return null;
      }
      return Object.freeze({
        "content-type": "application/json",
        "content-length": String(bodyByteLength),
        authorization: `Bearer ${apiKey}`,
        connection: "close",
        "user-agent": USER_AGENT,
      });
    },

    parseResponse: parseOpenAIResponse,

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
      return buildOpenAIRequestBody({
        model,
        instructions: "Reply with the single word ok.",
        messages: [{ role: "user", text: "ok" }],
        maxOutputTokens: 16,
      });
    },

    classifyProbeStatus(status: number | null, body: Buffer | null): Probe {
      if (status === null) return { ok: false, reason: "network" };
      if (status === 200) {
        return body && parseOpenAIResponse(body) ? { ok: true } : { ok: false, reason: "bad_response", status };
      }
      if (status === 401 || status === 403) return { ok: false, reason: "bad_key", status };
      if (status === 404) return { ok: false, reason: "no_model", status };
      if (status === 429) return { ok: false, reason: "rate_limited", status };
      if (status === 400 && body) {
        try {
          const parsed = JSON.parse(body.toString("utf8")) as { error?: { code?: unknown; message?: unknown } };
          const code = typeof parsed?.error?.code === "string" ? parsed.error.code : "";
          const msg = typeof parsed?.error?.message === "string" ? parsed.error.message.toLowerCase() : "";
          if (code === "model_not_found" || msg.includes("model")) return { ok: false, reason: "no_model", status };
        } catch { /* ignore */ }
      }
      return { ok: false, reason: "bad_response", status };
    },
  });
}
