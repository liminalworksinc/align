// Settings for the live v3 path. Everything has a default, so a first review needs no setting after `align on`.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { alignHome } from "../paths.ts";
import { priceRow } from "../spend/prices.ts";
import type { PriceRow } from "../spend/prices.ts";
import {
  ANTHROPIC_DEFAULT_RETENTION,
  ANTHROPIC_HOST,
  ANTHROPIC_MODEL_PREFERENCE,
  ANTHROPIC_PATH,
} from "./providers/anthropic.ts";
import {
  OPENAI_DEFAULT_RETENTION,
  OPENAI_HOST,
  OPENAI_MODEL_PREFERENCE,
  OPENAI_PATH,
} from "./providers/openai.ts";
import { validateCustomEndpoint } from "./providers/openai-compatible.ts";
import type {
  Destination,
  ExecutionPreference,
  ProviderKind,
  V3Config,
  V3Limits,
  V3PriceCard,
  V3Prices,
} from "./types.ts";

export {
  ANTHROPIC_DEFAULT_RETENTION,
  ANTHROPIC_HOST,
  ANTHROPIC_MODEL_PREFERENCE,
  ANTHROPIC_PATH,
  OPENAI_DEFAULT_RETENTION,
  OPENAI_HOST,
  OPENAI_MODEL_PREFERENCE,
  OPENAI_PATH,
};

/** Tried in order by `align v3 on` against the OpenAI account's model list. */
export const MODEL_PREFERENCE = OPENAI_MODEL_PREFERENCE;
/** Live tests use the cheapest capable model so they cost fractions of a cent. */
export const TEST_MODEL = "gpt-6-luna";
/** Highest input and output rate in the shipped table, used when a model has no row. Picodollars per token. */
const ASSUMED_PRICE: V3Prices = Object.freeze({
  inputPicoPerToken: 30_000_000,
  outputPicoPerToken: 180_000_000,
  cacheReadPicoPerToken: 30_000_000,
  cacheWrite5mPicoPerToken: 37_500_000,
  cacheWrite1hPicoPerToken: 60_000_000,
  assumed: true,
});
/** Zero-dollar price card for verified loopback local endpoints (Ollama, vLLM, LM Studio). */
export const LOCAL_FREE_PRICES: V3Prices = Object.freeze({
  inputPicoPerToken: 0,
  outputPicoPerToken: 0,
  cacheReadPicoPerToken: 0,
  cacheWrite5mPicoPerToken: 0,
  cacheWrite1hPicoPerToken: 0,
  cacheWritePicoPerToken: 0,
  assumed: false,
  localFree: true,
});

export const DEFAULT_LIMITS: V3Limits = Object.freeze({
  inputBytes: 512 * 1024,
  contextBytes: 128 * 1024,
  outputTokens: 8_192,
  turnsPerConversation: 20,
  conversationMs: 30 * 60_000,
  stepsPerChange: 20,
  changeMs: 10 * 60_000,
  dailyMicros: 5_000_000,
  grantTtlMs: 60_000,
  requestTimeoutMs: 120_000,
  challengeMs: 120_000,
});

export function v3Home(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(alignHome(env), "v3");
}

export const enabledMarker = (alignHomeDir: string): string => path.join(alignHomeDir, "v3", "enabled");

/**
 * v3 is on when `align v3 on` wrote the marker in this Align home, or ALIGN_V3=1 for development. Off means no tool,
 * table or file. A daemon passes its own home, so it never looks in another one. With no home only ALIGN_V3 counts.
 */
export function v3EnabledAt(alignHomeDir: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ALIGN_V3 === "0") return false;
  if (env.ALIGN_V3 === "1") return true;
  return alignHomeDir !== null && fs.existsSync(enabledMarker(alignHomeDir));
}
/** The same answer for a command that takes its home from the environment. */
export function v3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return v3EnabledAt(alignHome(env), env);
}

interface Saved {
  provider?: string;
  model?: string;
  baseUrl?: string;
  account?: string;
  retention?: string;
  dailyMicros?: number;
  executionPreference?: string;
  allowLan?: boolean;
  priceModel?: string;
}

function readSaved(home: string): Saved {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Saved : {};
  } catch { return {}; }
}

function priceCardFromRow(row: PriceRow): V3PriceCard {
  return Object.freeze({
    inputPicoPerToken: row.input,
    outputPicoPerToken: row.output,
    cacheReadPicoPerToken: row.cache_read,
    ...(row.cache_write_5m !== undefined ? { cacheWrite5mPicoPerToken: row.cache_write_5m } : {}),
    ...(row.cache_write_1h !== undefined ? { cacheWrite1hPicoPerToken: row.cache_write_1h } : {}),
    ...(row.cache_write !== undefined ? { cacheWritePicoPerToken: row.cache_write } : {}),
  });
}

export function pricesFor(
  model: string,
  options: { readonly localFree?: boolean; readonly priceModel?: string } = {},
): V3Prices {
  if (options.localFree === true) return LOCAL_FREE_PRICES;
  const row = priceRow(model) ?? (options.priceModel ? priceRow(options.priceModel) : null);
  if (!row) return ASSUMED_PRICE;
  return Object.freeze({
    ...priceCardFromRow(row),
    ...(row.over ? {
      over: Object.freeze({
        inputTokens: row.over.input_tokens,
        rates: priceCardFromRow(row.over.rates),
      }),
    } : {}),
    assumed: false,
  });
}

function isProviderKind(value: unknown): value is ProviderKind {
  return value === "openai" || value === "anthropic" || value === "openai-compatible";
}

function isExecutionPreference(value: unknown): value is ExecutionPreference {
  return value === "auto" || value === "no_docker" || value === "docker_only";
}

function selectProvider(saved: Saved, env: NodeJS.ProcessEnv): ProviderKind {
  const fromEnv = env.ALIGN_PROVIDER?.trim();
  if (isProviderKind(fromEnv)) return fromEnv;
  if (isProviderKind(saved.provider)) return saved.provider;
  if (env.ALIGN_PROVIDER_BASE_URL?.trim()) return "openai-compatible";
  if (env.ALIGN_OPENAI_API_KEY?.trim() || env.ALIGN_OPENAI_MODEL?.trim()) return "openai";
  if (env.ALIGN_ANTHROPIC_API_KEY?.trim() || env.ALIGN_ANTHROPIC_MODEL?.trim()) return "anthropic";
  return "openai";
}

export function loadV3Config(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now): V3Config {
  const home = v3Home(env);
  const saved = readSaved(home);
  const provider = selectProvider(saved, env);

  let destination: Destination;
  let prices: V3Prices;
  let allowLan = false;

  if (provider === "anthropic") {
    const model = env.ALIGN_ANTHROPIC_MODEL || env.ALIGN_PROVIDER_MODEL || saved.model || ANTHROPIC_MODEL_PREFERENCE[0];
    destination = Object.freeze({
      provider: "anthropic",
      scheme: "https",
      host: ANTHROPIC_HOST,
      port: 443,
      path: ANTHROPIC_PATH,
      account: env.ALIGN_ANTHROPIC_ACCOUNT_LABEL || env.ALIGN_PROVIDER_ACCOUNT_LABEL || saved.account || "dedicated Align key",
      model,
      retention: env.ALIGN_ANTHROPIC_RETENTION || env.ALIGN_PROVIDER_RETENTION || saved.retention || ANTHROPIC_DEFAULT_RETENTION,
    });
    prices = pricesFor(model);
  } else if (provider === "openai-compatible") {
    allowLan = env.ALIGN_PROVIDER_ALLOW_LAN === "1" || saved.allowLan === true;
    const rawUrl = env.ALIGN_PROVIDER_BASE_URL?.trim() || saved.baseUrl?.trim() || "";
    const validated = validateCustomEndpoint(rawUrl, { allowLan });
    const model = env.ALIGN_PROVIDER_MODEL || saved.model || "local-model";
    const defaultRetention = validated.isLoopback
      ? "Local loopback endpoint (never leaves this machine)"
      : "Custom endpoint: Align cannot verify provider data retention";
    destination = Object.freeze({
      provider: "openai-compatible",
      scheme: validated.scheme,
      host: validated.host,
      port: validated.port,
      path: validated.path,
      account: env.ALIGN_PROVIDER_ACCOUNT_LABEL || saved.account || (validated.isLoopback ? "local endpoint" : "custom endpoint key"),
      model,
      retention: env.ALIGN_PROVIDER_RETENTION || saved.retention || defaultRetention,
    });
    prices = pricesFor(model, {
      localFree: validated.isLoopback,
      priceModel: env.ALIGN_PRICE_MODEL || saved.priceModel,
    });
  } else {
    const model = env.ALIGN_OPENAI_MODEL || env.ALIGN_PROVIDER_MODEL || saved.model || MODEL_PREFERENCE[0];
    destination = Object.freeze({
      provider: "openai",
      host: OPENAI_HOST,
      path: OPENAI_PATH,
      account: env.ALIGN_OPENAI_ACCOUNT_LABEL || env.ALIGN_PROVIDER_ACCOUNT_LABEL || saved.account || "dedicated Align key",
      model,
      retention: env.ALIGN_OPENAI_RETENTION || env.ALIGN_PROVIDER_RETENTION || saved.retention || OPENAI_DEFAULT_RETENTION,
    });
    prices = pricesFor(model);
  }

  const usdRaw = env.ALIGN_MAX_USD_PER_DAY ?? env.ALIGN_OPENAI_MAX_USD_PER_DAY;
  const usd = Number(usdRaw);
  const asked = Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1_000_000)
    : Number.isSafeInteger(saved.dailyMicros) && saved.dailyMicros! > 0 ? saved.dailyMicros! : DEFAULT_LIMITS.dailyMicros;
  // Nobody signs the environment or the settings file, so they can lower the daily limit and never raise it. A higher
  // limit takes the approval window: `align v3 limit`, or the raise window when a request reaches the limit.
  const dailyMicros = Math.min(asked, DEFAULT_LIMITS.dailyMicros);
  const executionPreference = isExecutionPreference(saved.executionPreference) ? saved.executionPreference : undefined;
  return Object.freeze({
    home,
    destination,
    limits: Object.freeze({ ...DEFAULT_LIMITS, dailyMicros }),
    prices,
    now,
    ...(executionPreference ? { executionPreference } : {}),
    ...(allowLan ? { allowLan: true } : {}),
  });
}

/**
 * A fingerprint of a provider key: the first 12 hex characters of its SHA-256. A repository rule is bound to it, so
 * the rule stops covering requests when the key is replaced. It holds no character of the key.
 */
export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
}

/** Path where a provider's dedicated API key is stored (mode 0600 under <v3Home>/keys/). */
export function providerKeyPath(home: string, provider: ProviderKind): string {
  return path.join(home, "keys", `${provider}.key`);
}

function readPrivateKeyFile(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (process.getuid !== undefined && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      return null; // Refuse non-regular files, other owners, or a key file other users could read.
    }
    const value = fs.readFileSync(fd, "utf8").trim();
    return value || null;
  } catch { return null; }
  finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Read a provider API key. Called by the broker transport only, at send time. Never logged, stored in the database,
 * placed in a child process environment, or returned from a tool. Returns null when no key is configured.
 * OpenAI transparently falls back to legacy `<v3Home>/openai.key` so existing users need zero migration.
 */
export function readProviderKey(
  home: string,
  provider: ProviderKind,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (provider === "openai") {
    const fromEnv = env.ALIGN_OPENAI_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    return readPrivateKeyFile(providerKeyPath(home, "openai")) ?? readPrivateKeyFile(path.join(home, "openai.key"));
  }
  if (provider === "anthropic") {
    const fromEnv = env.ALIGN_ANTHROPIC_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    return readPrivateKeyFile(providerKeyPath(home, "anthropic"));
  }
  const fromEnv = env.ALIGN_PROVIDER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  return readPrivateKeyFile(providerKeyPath(home, "openai-compatible"));
}

/**
 * Legacy helper for OpenAI key reads (preserves 100% backwards compatibility with existing callers and tests).
 */
export function readOpenAIKey(home: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return readProviderKey(home, "openai", env);
}
