// Provider-neutral review/change model abstraction.
// Isolates OpenAI Responses, Anthropic Messages, and OpenAI-compatible Chat Completions behind one contract
// so ask.ts, change.ts, broker.ts, transport.ts, and cli.ts never hardcode provider wire schemas.
import type { FunctionTool } from "./responses.ts";
import { createAnthropicProvider, parseAnthropicResponse } from "./providers/anthropic.ts";
import { createOpenAIProvider, parseOpenAIResponse } from "./providers/openai.ts";
import {
  classifyIp,
  createOpenAICompatibleProvider,
  isIpAllowedForTarget,
  isLoopbackHostname,
  parseOpenAICompatibleResponse,
  validateCustomEndpoint,
} from "./providers/openai-compatible.ts";
import type { IpClass, ValidatedEndpoint } from "./providers/openai-compatible.ts";
import type {
  ConversationMessage,
  Destination,
  ModelResponse,
  ProviderKind,
  TokenUsage,
  V3Prices,
} from "./types.ts";

export { classifyIp, isIpAllowedForTarget, isLoopbackHostname, validateCustomEndpoint };
export type { IpClass, ValidatedEndpoint };

/** A key must be a single header-safe token. Anything else counts as no key, so it can never break a header. */
export const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;
/** Key fingerprint bound into rules when a loopback provider requires no key and none is configured. */
export const LOCAL_NO_KEY_ID = "local-no-key";
export const USER_AGENT = "align-local";

export interface ProviderRequestSpec {
  readonly model: string;
  readonly instructions: string;
  readonly messages: readonly ConversationMessage[];
  readonly maxOutputTokens: number;
  readonly tools?: readonly FunctionTool[];
  readonly toolChoice?: "auto" | "none";
  /** Optional provider-level prompt caching hint (Anthropic ephemeral cache_control on system/prefix). */
  readonly cacheSystemPrefix?: boolean;
}

export interface ProviderHeaders {
  readonly [name: string]: string;
}

export type Probe =
  | { readonly ok: true; readonly detail?: string }
  | {
      readonly ok: false;
      readonly reason: "bad_key" | "no_model" | "rate_limited" | "network" | "bad_response";
      readonly status?: number;
      readonly detail?: string;
    };

export interface ReviewProvider {
  readonly kind: ProviderKind;
  readonly displayName: string;
  readonly destination: Destination;
  readonly modelPreference: readonly string[];
  readonly requiresKey: boolean;
  readonly allowLan?: boolean;

  /** Deterministic UTF-8 JSON bytes for the request. No streaming, stateless, no provider-side storage. */
  buildRequestBody(spec: ProviderRequestSpec): Buffer;

  /** Auth and protocol headers built at send time inside the transport. Key never leaves transport. */
  buildHeaders(apiKey: string | null, bodyByteLength: number): ProviderHeaders | null;

  /** Strict parser returning null on any malformed, errored, or incomplete non-length response. Never throws. */
  parseResponse(body: Buffer): ModelResponse | null;

  /** Exact micro-USD worst-case reservation (rounded up) or Infinity if uncomputable. */
  worstCaseMicros(
    inputBytes: number,
    maxOutputTokens: number,
    prices: V3Prices,
    options?: { readonly cacheSystemPrefix?: boolean },
  ): number;

  /** Exact micro-USD actual cost (rounded up) or Infinity if uncomputable. */
  actualMicros(usage: TokenUsage, prices: V3Prices): number;

  /** Small fixed key/model probe body (zero code, zero user text) for `align on`. */
  buildProbeBody(model: string): Buffer;

  /** Classify HTTP status + optional error body for `align on` setup probe. */
  classifyProbeStatus(status: number | null, body: Buffer | null): Probe;
}

export function destinationScheme(d: Pick<Destination, "scheme">): "https" | "http" {
  return d.scheme === "http" ? "http" : "https";
}

export function destinationPort(d: Pick<Destination, "scheme" | "port">): number {
  if (typeof d.port === "number" && Number.isSafeInteger(d.port) && d.port >= 1 && d.port <= 65535) {
    return d.port;
  }
  return destinationScheme(d) === "http" ? 80 : 443;
}

/**
 * Canonical destination string bound into grants and recorded in v3_transfers.
 * Keeps `host + path` for default HTTPS on port 443 (100% backwards-compatible with existing OpenAI receipts)
 * and renders explicit `scheme://host:port/path` for non-default ports or loopback http:// endpoints.
 */
export function destinationAudience(d: Pick<Destination, "scheme" | "host" | "port" | "path">): string {
  const scheme = destinationScheme(d);
  const port = destinationPort(d);
  if (scheme === "https" && port === 443) {
    return `${d.host}${d.path}`;
  }
  const host = d.host.includes(":") && !d.host.startsWith("[") ? `[${d.host}]` : d.host;
  const defaultPort = scheme === "http" ? 80 : 443;
  const portSuffix = port === defaultPort ? "" : `:${port}`;
  return `${scheme}://${host}${portSuffix}${d.path}`;
}

/** Human-readable provider label for notifications, refusals, and status displays. */
export function providerDisplayName(d: Destination): string {
  if (d.provider === "openai") return "OpenAI";
  if (d.provider === "anthropic") return "Anthropic";
  if (isLoopbackHostname(d.host)) return `Local (${d.host}:${destinationPort(d)})`;
  return `OpenAI-compatible (${d.host})`;
}

export function responseUsage(response: ModelResponse): TokenUsage {
  return response.usage ?? { inputTokens: response.inputTokens, outputTokens: response.outputTokens };
}

export function responseOpaqueState(response: ModelResponse): readonly unknown[] {
  return response.opaqueState ?? response.outputItems;
}

export function createProvider(
  destination: Destination,
  options: { readonly allowLan?: boolean } = {},
): ReviewProvider {
  if (destination.provider === "anthropic") return createAnthropicProvider(destination);
  if (destination.provider === "openai-compatible") return createOpenAICompatibleProvider(destination, options);
  return createOpenAIProvider(destination);
}

export function parseResponseForProvider(provider: ProviderKind, body: Buffer): ModelResponse | null {
  if (provider === "anthropic") return parseAnthropicResponse(body);
  if (provider === "openai-compatible") return parseOpenAICompatibleResponse(body);
  return parseOpenAIResponse(body);
}
