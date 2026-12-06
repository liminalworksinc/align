// Settings for the live v3 path. Everything has a default, so a first review needs no setting after `align v3 on`.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { alignHome } from "../paths.ts";
import { priceRow } from "../spend/prices.ts";
import type { Destination, V3Config, V3Limits, V3Prices } from "./types.ts";

export const OPENAI_HOST = "api.openai.com";
export const OPENAI_PATH = "/v1/responses";
/** Tried in order by `align v3 on` against the account's model list. */
export const MODEL_PREFERENCE = Object.freeze(["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-terra", "gpt-5.5", "gpt-5"]);
/** Live tests use the cheapest capable model so they cost fractions of a cent. */
export const TEST_MODEL = "gpt-6-luna";
/** Highest input and output rate in the shipped table, used when a model has no row. Picodollars per token. */
const ASSUMED_PRICE = Object.freeze({ input: 30_000_000, output: 180_000_000 });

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

interface Saved { model?: string; account?: string; retention?: string; dailyMicros?: number }
function readSaved(home: string): Saved {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Saved : {};
  } catch { return {}; }
}

export function pricesFor(model: string): V3Prices {
  const row = priceRow(model);
  return row ? { inputPicoPerToken: row.input, outputPicoPerToken: row.output, assumed: false }
    : { inputPicoPerToken: ASSUMED_PRICE.input, outputPicoPerToken: ASSUMED_PRICE.output, assumed: true };
}

export function loadV3Config(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now): V3Config {
  const home = v3Home(env);
  const saved = readSaved(home);
  const model = env.ALIGN_OPENAI_MODEL || saved.model || MODEL_PREFERENCE[0];
  const destination: Destination = Object.freeze({
    provider: "openai", host: OPENAI_HOST, path: OPENAI_PATH,
    account: env.ALIGN_OPENAI_ACCOUNT_LABEL || saved.account || "dedicated Align key",
    model,
    retention: env.ALIGN_OPENAI_RETENTION || saved.retention || "Not stored for training (provider abuse-monitoring retention applies)",
  });
  const usd = Number(env.ALIGN_OPENAI_MAX_USD_PER_DAY);
  const asked = Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1_000_000)
    : Number.isSafeInteger(saved.dailyMicros) && saved.dailyMicros! > 0 ? saved.dailyMicros! : DEFAULT_LIMITS.dailyMicros;
  // Nobody signs the environment or the settings file, so they can lower the daily limit and never raise it. A higher
  // limit takes the approval window: `align v3 limit`, or the raise window when a request reaches the limit.
  const dailyMicros = Math.min(asked, DEFAULT_LIMITS.dailyMicros);
  return Object.freeze({ home, destination, limits: Object.freeze({ ...DEFAULT_LIMITS, dailyMicros }), prices: pricesFor(model), now });
}

/**
 * A fingerprint of a provider key: the first 12 hex characters of its SHA-256. A repository rule is bound to it, so
 * the rule stops covering requests when the key is replaced. It holds no character of the key.
 */
export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
}

/**
 * The provider key. Read by the broker transport only, at send time. Never logged, stored in the database, placed in
 * a child process environment, or returned from a tool. Returns null when no key is configured.
 */
export function readOpenAIKey(home: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.ALIGN_OPENAI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  let fd: number | null = null;
  try {
    const file = path.join(home, "openai.key");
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
