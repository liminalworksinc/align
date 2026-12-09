// OpenAI-compatible Chat Completions provider (Ollama, vLLM, LM Studio, OpenRouter, enterprise gateways).
// Enforces strict endpoint validation and connect-time SSRF / IMDS / DNS-rebinding defenses:
// - Rejects credentials, query strings, fragments, control chars, and non-ASCII homographs.
// - Requires HTTPS for all non-loopback hosts.
// - Permits plain http:// strictly for literal 127.0.0.1, ::1, or localhost verified to loopback at connect time.
// - Blocks cloud IMDS (169.254.0.0/16, fd00:ec2::254, 100.100.100.200), link-local (fe80::/10), multicast, and 0.0.0.0/::.
// - Requires HTTPS + explicit allowLan opt-in for RFC1918 / ULA private LAN hosts.
// - Meters verified loopback endpoints at $0.00 (localFree).
import net from "node:net";
import { actualMicrosForUsage, worstCaseMicrosForPrices } from "../spend.ts";
import type { Probe, ProviderHeaders, ProviderRequestSpec, ReviewProvider } from "../provider.ts";
import { V3Refusal } from "../types.ts";
import type { Destination, ModelResponse, TokenUsage, ToolCall, V3Prices } from "../types.ts";

const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;
const USER_AGENT = "align-local";
const ALLOWED_FINISH_REASONS = new Set(["stop", "tool_calls", "length", "function_call", "eos", "end_turn", "content_filter"]);
const SECRET_QUERY_KEYS = new Set(["api_key", "apikey", "key", "token", "access_token", "secret", "password", "auth", "authorization"]);
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f]/;
const NON_ASCII = /[^\x21-\x7e]/;
const STRICT_IPV4 = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;
const STRICT_HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export type IpClass =
  | "loopback"
  | "public"
  | "private_lan"
  | "blocked_metadata"
  | "blocked_link_local"
  | "blocked_multicast"
  | "blocked_unspecified"
  | "blocked_invalid";

export interface ValidatedEndpoint {
  readonly scheme: "https" | "http";
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly isLoopback: boolean;
  readonly isPrivateLan: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** True only for the literal loopback hostnames permitted for local loopback endpoints. */
export function isLoopbackHostname(host: string): boolean {
  const lower = stripBrackets(host).toLowerCase();
  return lower === "127.0.0.1" || lower === "::1" || lower === "localhost";
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (!STRICT_IPV4.test(ip)) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function classifyIpv4Octets(a: number, b: number, c: number, d: number): IpClass {
  // 0.0.0.0/8 unspecified ("this network")
  if (a === 0) return "blocked_unspecified";
  // 127.0.0.0/8 loopback
  if (a === 127) return "loopback";
  // 169.254.0.0/16 cloud IMDS (169.254.169.254) & link-local
  if (a === 169 && b === 254) return "blocked_metadata";
  // Alibaba Cloud IMDS 100.100.100.200
  if (a === 100 && b === 100 && c === 100 && d === 200) return "blocked_metadata";
  // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved/broadcast (255.255.255.255)
  if (a >= 224) return "blocked_multicast";
  // RFC1918 private networks
  if (a === 10) return "private_lan";
  if (a === 172 && b >= 16 && b <= 31) return "private_lan";
  if (a === 192 && b === 168) return "private_lan";
  // RFC 6598 CGNAT (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return "private_lan";
  return "public";
}

function parseIpv6Groups(raw: string): number[] | null {
  // Strip any IPv6 zone identifier for classification, while rejecting empty/malformed forms.
  const zoneIdx = raw.indexOf("%");
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  if (!net.isIPv6(addr)) return null;

  // Handle dotted-quad IPv4 tail (e.g. ::ffff:169.254.169.254 or 64:ff9b::127.0.0.1).
  let expanded = addr;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    expanded = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;

  const hexGroups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (hexGroups.length !== 8) return null;
  const out: number[] = [];
  for (const part of hexGroups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    out.push(Number.parseInt(part, 16));
  }
  return out;
}

/** Strict IP address classifier for SSRF, cloud IMDS, link-local, multicast, loopback, and RFC1918 checks. */
export function classifyIp(ip: string): IpClass {
  if (typeof ip !== "string" || ip.length === 0) return "blocked_invalid";
  const bare = stripBrackets(ip.trim());
  const v4 = parseIpv4Octets(bare);
  if (v4) return classifyIpv4Octets(v4[0], v4[1], v4[2], v4[3]);

  const g = parseIpv6Groups(bare);
  if (!g) return "blocked_invalid";

  // :: unspecified
  if (g.every(n => n === 0)) return "blocked_unspecified";
  // ::1 loopback
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return "loopback";
  }
  // IPv4-mapped ::ffff:0:0/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return classifyIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // Deprecated IPv4-compatible ::/96 (excluding :: and ::1 already handled above)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // AWS EC2 IPv6 IMDS fd00:ec2::254 (ALWAYS blocked even when allowLan is true)
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
    return "blocked_metadata";
  }
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return "blocked_link_local";
  // Multicast ff00::/8
  if ((g[0]! & 0xff00) === 0xff00) return "blocked_multicast";
  // Unique Local Addresses fc00::/7 (RFC 4193 private LAN)
  if ((g[0]! & 0xfe00) === 0xfc00) return "private_lan";

  return "public";
}

/** Connect-time IP authorization policy shared by endpoint validation and directTransport DNS lookup. */
export function isIpAllowedForTarget(
  ip: string,
  options: { readonly scheme: "https" | "http"; readonly isLoopbackDestination: boolean; readonly allowLan: boolean },
): boolean {
  const kind = classifyIp(ip);
  if (options.scheme === "http") {
    if (options.isLoopbackDestination) return kind === "loopback";
    return options.allowLan === true && kind === "private_lan";
  }
  if (options.isLoopbackDestination) {
    return kind === "loopback";
  }
  if (kind === "public") return true;
  if (kind === "private_lan") return options.allowLan === true;
  return false;
}

function rejectEndpoint(what: string, next = "Pass a valid https:// endpoint (or http://127.0.0.1:<port>/v1 for local loopback)."): never {
  throw new V3Refusal("config_missing", what, next);
}

/** Extract the raw host substring from a URL string before WHATWG URL normalization hides homographs or obfuscated IPs. */
function extractRawHost(rawUrl: string): string | null {
  const match = /^https?:\/\/([^/?#]+)/i.exec(rawUrl);
  if (!match) return null;
  const authority = match[1]!;
  if (authority.includes("@")) return null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) return null;
    const after = authority.slice(close + 1);
    if (after !== "" && !/^:\d{1,5}$/.test(after)) return null;
    return authority.slice(1, close);
  }
  const colon = authority.indexOf(":");
  if (colon !== -1) {
    const portPart = authority.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
    return authority.slice(0, colon);
  }
  return authority;
}

function isValidAsciiHostname(rawHost: string): boolean {
  if (!rawHost || rawHost.length > 253) return false;
  if (STRICT_IPV4.test(rawHost) && parseIpv4Octets(rawHost) !== null) return true;
  if (net.isIPv6(rawHost)) return true;
  // Reject obfuscated single-integer, hex, or octal IPv4 forms (e.g. 2130706433, 0x7f000001, 0177.0.0.1).
  if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost)) return false;
  if (/^[0-9.xX]+$/.test(rawHost)) return false;
  const labels = rawHost.split(".");
  if (labels.some(label => !STRICT_HOSTNAME_LABEL.test(label))) return false;
  // Reject punycode homograph labels encoded as xn-- unless explicitly ASCII DNS? Reject xn-- homographs too.
  if (labels.some(label => label.toLowerCase().startsWith("xn--"))) return false;
  return true;
}

function normalizeCompletionsPath(rawPath: string): string {
  if (rawPath.includes("\\") || rawPath.includes("..")) {
    rejectEndpoint("Custom endpoint path must not contain backslashes or parent directory segments.");
  }
  const trimmed = rawPath.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") return "/v1/chat/completions";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Validate and normalize a custom OpenAI-compatible endpoint URL.
 * Rejects credentials, query strings, fragments, non-ASCII homographs, plain HTTP to non-loopback,
 * cloud IMDS/link-local/multicast/unspecified IPs, and RFC1918 LAN IPs without HTTPS + allowLan.
 */
export function validateCustomEndpoint(
  rawUrl: string,
  options: { readonly allowLan?: boolean } = {},
): ValidatedEndpoint {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    rejectEndpoint("Custom OpenAI-compatible provider requires a base URL.");
  }
  if (CONTROL_OR_SPACE.test(rawUrl)) {
    rejectEndpoint("Custom endpoint URL must not contain spaces or control characters.");
  }
  if (NON_ASCII.test(rawUrl)) {
    rejectEndpoint("Custom endpoint URL must use plain ASCII characters (non-ASCII homographs are rejected).");
  }
  if (rawUrl.includes("#")) {
    rejectEndpoint("Custom endpoint URL must not include a fragment.");
  }
  const qIdx = rawUrl.indexOf("?");
  if (qIdx !== -1) {
    const rawQuery = rawUrl.slice(qIdx + 1);
    if (!rawQuery) {
      rejectEndpoint("Custom endpoint URL must not end with an empty query string.");
    }
    const params = new URLSearchParams(rawQuery);
    for (const [k] of params.entries()) {
      if (SECRET_QUERY_KEYS.has(k.toLowerCase())) {
        rejectEndpoint(`Custom endpoint URL must not include credentials in query parameter "${k}".`);
      }
    }
  }
  const rawWithoutQuery = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const rawPathMatch = /^https?:\/\/[^/?#]+(\/.*)?$/i.exec(rawWithoutQuery);
  const rawPathPart = rawPathMatch?.[1] ?? "";
  if (rawPathPart.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(rawPathPart)) {
    rejectEndpoint("Custom endpoint path must not contain backslashes or parent directory segments.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    rejectEndpoint("Custom endpoint URL could not be parsed.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    rejectEndpoint(`Unsupported custom endpoint scheme "${parsed.protocol}". Use https:// (or http:// for loopback only).`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    rejectEndpoint("Custom endpoint URL must not include embedded credentials.");
  }
  if (parsed.hash !== "") {
    rejectEndpoint("Custom endpoint URL must not include a fragment.");
  }

  const rawHost = extractRawHost(rawUrl);
  if (rawHost === null || !isValidAsciiHostname(rawHost)) {
    rejectEndpoint("Custom endpoint hostname is invalid or uses an obfuscated or homograph form.");
  }

  const scheme: "https" | "http" = parsed.protocol === "http:" ? "http" : "https";
  const host = stripBrackets(parsed.hostname).toLowerCase();
  if (!host) rejectEndpoint("Custom endpoint URL is missing a host.");

  const rawLoopback = isLoopbackHostname(rawHost);
  const hostLoopback = isLoopbackHostname(host);
  const isLoopback = rawLoopback && hostLoopback;
  const allowLan = options.allowLan === true;

  let isPrivateLan = false;
  if (net.isIP(host) !== 0) {
    const ipClass = classifyIp(host);
    if (ipClass === "blocked_metadata" || ipClass === "blocked_link_local" ||
        ipClass === "blocked_multicast" || ipClass === "blocked_unspecified" || ipClass === "blocked_invalid") {
      rejectEndpoint(`Custom endpoint IP ${host} is blocked (${ipClass}).`);
    }
    if (ipClass === "loopback" && !isLoopback) {
      rejectEndpoint(`Loopback IP ${host} is not allowed; use 127.0.0.1 or ::1 explicitly.`);
    }
    if (ipClass === "private_lan") {
      if (!allowLan) {
        rejectEndpoint(
          `Private network IP ${host} requires explicit --allow-lan opt-in.`,
          "Pass --allow-lan if you intend to send code to a private LAN endpoint.",
        );
      }
      isPrivateLan = true;
    } else if (scheme === "http" && !isLoopback) {
      rejectEndpoint(
        "Plain http:// endpoints are allowed only for loopback (127.0.0.1, ::1, or localhost) or RFC1918/CGNAT LAN with --allow-lan.",
      );
    }
  } else if (scheme === "http" && !isLoopback) {
    if (!allowLan) {
      rejectEndpoint(
        "Plain http:// endpoints are allowed only for loopback (127.0.0.1, ::1, or localhost) or private LAN with --allow-lan. Use https:// for remote hosts.",
      );
    }
    isPrivateLan = true;
  }

  const port = parsed.port ? Number(parsed.port) : (scheme === "http" ? 80 : 443);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    rejectEndpoint("Custom endpoint port must be between 1 and 65535.");
  }

  const normalizedPath = `${normalizeCompletionsPath(parsed.pathname)}${parsed.search}`;

  return Object.freeze({
    scheme,
    host,
    port,
    path: normalizedPath,
    isLoopback,
    isPrivateLan,
  });
}

/** Deterministic Chat Completions request body for OpenAI-compatible endpoints. */
export function buildOpenAICompatibleRequestBody(spec: ProviderRequestSpec): Buffer {
  if (!isRecord(spec) || typeof spec.model !== "string" || !spec.model ||
      typeof spec.instructions !== "string" || !Array.isArray(spec.messages) || spec.messages.length === 0 ||
      !Number.isSafeInteger(spec.maxOutputTokens) || spec.maxOutputTokens <= 0 ||
      (spec.tools !== undefined && !Array.isArray(spec.tools))) {
    throw new TypeError("Malformed request spec");
  }

  const messages: Record<string, unknown>[] = [{ role: "system", content: spec.instructions }];
  for (const msg of spec.messages) {
    if (!isRecord(msg) || typeof msg.role !== "string") throw new TypeError("Malformed request spec");
    if (msg.role === "user") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      messages.push({ role: "user", content: msg.text });
    } else if (msg.role === "assistant") {
      if (typeof msg.text !== "string") throw new TypeError("Malformed request spec");
      const opaqueFirst = Array.isArray(msg.opaqueState) && isRecord(msg.opaqueState[0]) ? msg.opaqueState[0] : null;
      const reasoningContent = opaqueFirst && typeof opaqueFirst.reasoning_content === "string" ? opaqueFirst.reasoning_content : undefined;
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        const toolCalls = msg.toolCalls.map(call => {
          if (!isRecord(call) || typeof call.id !== "string" || !call.id ||
              typeof call.name !== "string" || !call.name || typeof call.arguments !== "string") {
            throw new TypeError("Malformed request spec");
          }
          return {
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          };
        });
        messages.push({
          role: "assistant",
          content: msg.text.length > 0 ? msg.text : null,
          ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
          tool_calls: toolCalls,
        });
      } else {
        messages.push({
          role: "assistant",
          content: msg.text,
          ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
        });
      }
    } else if (msg.role === "tool_result") {
      if (typeof msg.callId !== "string" || !msg.callId || typeof msg.output !== "string") {
        throw new TypeError("Malformed request spec");
      }
      messages.push({ role: "tool", tool_call_id: msg.callId, content: msg.output });
    } else {
      throw new TypeError("Malformed request spec");
    }
  }

  const request: Record<string, unknown> = {
    model: spec.model,
    max_tokens: spec.maxOutputTokens,
    stream: false,
    messages,
  };

  if (spec.tools && spec.tools.length > 0) {
    request.tools = spec.tools.map(tool => {
      if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name ||
          typeof tool.description !== "string" || !isRecord(tool.parameters)) {
        throw new TypeError("Malformed tool definition");
      }
      return {
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      };
    });
    request.tool_choice = spec.toolChoice === "none" ? "none" : "auto";
    if (spec.toolChoice !== "none") {
      request.parallel_tool_calls = false;
    }
  }

  return Buffer.from(JSON.stringify(request), "utf8");
}

/** Strict Chat Completions response parser. Returns null for any malformed or errored response. Never throws. */
export function parseOpenAICompatibleResponse(body: Buffer): (ModelResponse & { readonly truncated: boolean }) | null {
  try {
    if (!Buffer.isBuffer(body)) return null;
    const response: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isRecord(response)) return null;
    if (response.error !== undefined && response.error !== null) return null;
    if (!Array.isArray(response.choices) || response.choices.length === 0) return null;

    const choice = response.choices[0];
    if (!isRecord(choice) || !isRecord(choice.message) || choice.message.role !== "assistant") return null;
    const finish = choice.finish_reason;
    if (finish !== null && finish !== undefined && (typeof finish !== "string" || !ALLOWED_FINISH_REASONS.has(finish))) {
      return null;
    }
    const truncated = finish === "length";

    let text = "";
    const content = choice.message.content;
    if (content === null || content === undefined) {
      text = "";
    } else if (typeof content === "string") {
      if (!content.isWellFormed()) return null;
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content as unknown[]) {
        if (!isRecord(part)) return null;
        if (part.type === "text") {
          if (typeof part.text !== "string" || !part.text.isWellFormed()) return null;
          parts.push(part.text);
        }
      }
      text = parts.join("");
    } else {
      return null;
    }
    if (!text.isWellFormed()) return null;

    const toolCalls: ToolCall[] = [];
    if (choice.message.tool_calls !== undefined && choice.message.tool_calls !== null) {
      if (!Array.isArray(choice.message.tool_calls)) return null;
      for (let idx = 0; idx < choice.message.tool_calls.length; idx++) {
        const tc = choice.message.tool_calls[idx] as unknown;
        if (!isRecord(tc)) return null;
        let callId: string;
        if (tc.id === undefined || tc.id === null || tc.id === "") {
          callId = `call_${idx}`;
        } else if (typeof tc.id === "string" && tc.id.isWellFormed()) {
          callId = tc.id;
        } else {
          return null;
        }
        if (tc.type !== undefined && tc.type !== "function") return null;
        if (!isRecord(tc.function)) return null;
        const { name, arguments: rawArgs } = tc.function;
        if (typeof name !== "string" || !name || !name.isWellFormed()) return null;
        let args: string;
        if (typeof rawArgs === "string") {
          if (!rawArgs.isWellFormed()) return null;
          args = rawArgs;
        } else if (rawArgs === undefined || rawArgs === null) {
          args = "{}";
        } else if (isRecord(rawArgs)) {
          args = JSON.stringify(rawArgs);
          if (!args.isWellFormed()) return null;
        } else {
          return null;
        }
        toolCalls.push(Object.freeze({ id: callId, name, arguments: args }));
      }
    }

    const rawUsage = isRecord(response.usage) ? response.usage : {};
    const inputTokens = tokenCount(rawUsage.prompt_tokens);
    const outputTokens = tokenCount(rawUsage.completion_tokens);
    const cached = isRecord(rawUsage.prompt_tokens_details)
      ? tokenCount(rawUsage.prompt_tokens_details.cached_tokens) : null;
    const usage: TokenUsage = cached !== null && cached > 0 && inputTokens !== null && cached <= inputTokens
      ? Object.freeze({ inputTokens: inputTokens - cached, outputTokens, cacheReadTokens: cached })
      : Object.freeze({ inputTokens, outputTokens });

    const cleanAssistant: Record<string, unknown> = {
      role: "assistant",
      content: text.length > 0 ? text : (toolCalls.length > 0 ? null : ""),
    };
    if (typeof choice.message.reasoning_content === "string" && choice.message.reasoning_content.isWellFormed()) {
      cleanAssistant.reasoning_content = choice.message.reasoning_content;
    }
    if (toolCalls.length > 0) {
      cleanAssistant.tool_calls = Object.freeze(toolCalls.map(tc => Object.freeze({
        id: tc.id,
        type: "function",
        function: Object.freeze({ name: tc.name, arguments: tc.arguments }),
      })));
    }
    const opaqueState = Object.freeze([Object.freeze(cleanAssistant)]);

    return Object.freeze({
      text,
      toolCalls: Object.freeze(toolCalls),
      outputItems: opaqueState,
      opaqueState,
      inputTokens,
      outputTokens,
      usage,
      truncated,
    });
  } catch { return null; }
}

export function createOpenAICompatibleProvider(
  destination: Destination,
  options: { readonly allowLan?: boolean } = {},
): ReviewProvider {
  const scheme = destination.scheme ?? "https";
  const port = destination.port ?? (scheme === "http" ? 80 : 443);
  const hostBracketed = destination.host.includes(":") && !destination.host.startsWith("[")
    ? `[${destination.host}]` : destination.host;
  const rawUrl = `${scheme}://${hostBracketed}:${port}${destination.path}`;
  const validated = validateCustomEndpoint(rawUrl, { allowLan: options.allowLan });

  const dest: Destination = Object.freeze({
    ...destination,
    provider: "openai-compatible",
    scheme: validated.scheme,
    host: validated.host,
    port: validated.port,
    path: validated.path,
  });

  const displayName = validated.isLoopback
    ? `Local (${validated.host}:${validated.port})`
    : `OpenAI-compatible (${validated.host})`;
  const requiresKey = !validated.isLoopback;

  return Object.freeze({
    kind: "openai-compatible" as const,
    displayName,
    destination: dest,
    modelPreference: Object.freeze([]),
    requiresKey,
    allowLan: options.allowLan === true,

    buildRequestBody: buildOpenAICompatibleRequestBody,

    buildHeaders(apiKey: string | null, bodyByteLength: number): ProviderHeaders | null {
      if (!Number.isSafeInteger(bodyByteLength) || bodyByteLength < 0) return null;
      if (apiKey !== null) {
        if (typeof apiKey !== "string" || !KEY_SHAPE.test(apiKey)) return null;
        return Object.freeze({
          "content-type": "application/json",
          "content-length": String(bodyByteLength),
          authorization: `Bearer ${apiKey}`,
          connection: "close",
          "user-agent": USER_AGENT,
        });
      }
      if (requiresKey) return null;
      return Object.freeze({
        "content-type": "application/json",
        "content-length": String(bodyByteLength),
        connection: "close",
        "user-agent": USER_AGENT,
      });
    },

    parseResponse: parseOpenAICompatibleResponse,

    worstCaseMicros(
      inputBytes: number,
      maxOutputTokens: number,
      prices: V3Prices,
      opts?: { readonly cacheSystemPrefix?: boolean },
    ): number {
      return worstCaseMicrosForPrices(prices, inputBytes, maxOutputTokens, opts);
    },

    actualMicros(usage: TokenUsage, prices: V3Prices): number {
      return actualMicrosForUsage(prices, usage);
    },

    buildProbeBody(model: string): Buffer {
      return buildOpenAICompatibleRequestBody({
        model,
        instructions: "Reply with ok.",
        messages: [{ role: "user", text: "ok" }],
        maxOutputTokens: 16,
      });
    },

    classifyProbeStatus(status: number | null, body: Buffer | null): Probe {
      if (status === null) return { ok: false, reason: "network" };
      if (status === 200) {
        return body && parseOpenAICompatibleResponse(body) ? { ok: true } : { ok: false, reason: "bad_response", status };
      }
      if (status === 401 || status === 403) return { ok: false, reason: "bad_key", status };
      if (status === 404) return { ok: false, reason: "no_model", status };
      if (status === 429) return { ok: false, reason: "rate_limited", status };
      return { ok: false, reason: "bad_response", status };
    },
  });
}
