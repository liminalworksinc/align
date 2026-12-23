// Canonical list-price estimates shared by workspace metering and local supervision.
// Exact match only (plus documented thinking-level suffixes and dated snapshots of a listed model), no family fallback.
// Rates are picodollars per token (USD per MTok * 1e6) so every sum stays integral.
// These are estimates of list price, never a claim of money spent: a subscription session's row says so via `basis`.

export const PRICE_TABLE_VERSION = "align-local-prices-2026-12-23.1";

export type Provider = "anthropic" | "openai" | "google" | "xai";

/** The speed a request ran at when it was not the standard one: true is fast mode (OpenAI's Fast, once "priority"). */
export type Fast = boolean | "ultrafast" | "flex";

/** OpenAI's `service_tier` value as a speed; undefined is the standard one. */
export function speedOf(tier: unknown): Fast | undefined {
  return tier === "priority" || tier === "fast" ? true : tier === "ultrafast" || tier === "flex" ? tier : undefined;
}

export interface PriceRow {
  input: number;
  output: number;
  cache_read: number;
  /** Anthropic: typed tiers. */
  cache_write_5m?: number;
  cache_write_1h?: number;
  /** The other providers: single cache-write tier. */
  cache_write?: number;
  provider: Provider;
  /** Where the row came from and when it was last read against a source. */
  source: string;
  read: string;
  /** A second rate card for prompts above `input_tokens` (input + cache read + cache write), e.g. Claude Haiku 5.5. */
  over?: { input_tokens: number; rates: PriceRow };
  /** The published price at another speed, as a multiple of every rate on this card. Absent: none is published. */
  fast?: number;
  ultrafast?: number;
  flex?: number;
  /** A published price change: requests at or after `from` (UTC) use `rates`, which can hold a later change of its own. */
  next?: { from: string; rates: PriceRow };
}

const AI_SPEND = "liminal ai-spend pricing.js (operator-maintained table)";
const ANTHROPIC_PAGE = "platform.claude.com/docs/en/about-claude/pricing";
const OPENAI_PAGE = "developers.openai.com/api/docs/pricing";
const UNVERIFIED = "not re-verified for this table";
const GOOGLE_OLD = "ai.google.dev Gemini API pricing (paid tier, as known at authoring)";
const GOOGLE_PAGE = "aistudio.google.com/docs/pricing (paid standard tier, text)";
const XAI_PAGE = "docs.grok.com/developers/pricing (standard tier, text)";
const READ = "2026-12-21";
/** The day the OpenAI, Google and xAI pages were last compared with every row below that is not marked otherwise. */
const READ_LATER = "2026-12-23";

const usd = (perMTok: number): number => Math.round(perMTok * 1_000_000);

function anthropic(input: number, output: number, cw5m: number, cw1h: number, cacheRead: number, extra: Partial<PriceRow> = {}): PriceRow {
  return { provider: "anthropic", input: usd(input), output: usd(output), cache_write_5m: usd(cw5m), cache_write_1h: usd(cw1h), cache_read: usd(cacheRead), source: ANTHROPIC_PAGE, read: READ, ...extra };
}
function openai(input: number, output: number, cw: number, cacheRead: number, source = OPENAI_PAGE, read = READ_LATER): PriceRow {
  return { provider: "openai", input: usd(input), output: usd(output), cache_write: usd(cw), cache_read: usd(cacheRead), source, read };
}
/** OpenAI models with a published second rate card above 272K input tokens: input and cache rates double, output is 1.5x. */
function openaiLong(input: number, output: number, cw: number, cacheRead: number, speeds: Speeds = {}): PriceRow {
  return { ...openai(input, output, cw, cacheRead), ...speeds, over: { input_tokens: OPENAI_LONG_CONTEXT_INPUT, rates: { ...openai(input * 2, output * 1.5, cw * 2, cacheRead * 2), ...speeds } } };
}
/** Ultrafast on GPT-6.2 costs 3x through February 28, 2027 and 6x from March 1, Pacific time (OpenAI's price page). */
function ultrafast62(input: number, output: number, cw: number, cacheRead: number): PriceRow {
  const at = (ultrafast: number) => openaiLong(input, output, cw, cacheRead, { ...FAST, ultrafast });
  return until(at(3), "2027-03-01T08:00:00Z", at(6));
}
/** xAI bills a prompt of 200,000 tokens or more at twice every rate. It publishes no cache-write price: those are input. */
function xai(input: number, output: number, cacheRead: number): PriceRow {
  const card = (x: number): PriceRow => ({ provider: "xai", input: usd(input * x), output: usd(output * x), cache_write: usd(input * x), cache_read: usd(cacheRead * x), source: XAI_PAGE, read: READ_LATER });
  return { ...card(1), over: { input_tokens: 199_999, rates: card(2) } };
}

// Gemini: cache creation is billed as input; hourly cache storage is time-based and not modeled per request.
function google(input: number, output: number, cacheRead: number, source = GOOGLE_PAGE, read = READ_LATER): PriceRow {
  return { provider: "google", input: usd(input), output: usd(output), cache_write: usd(input), cache_read: usd(cacheRead), source, read };
}
/**
 * Gemini 4 and Helium: cache writes cost 1.25x input from January 12, 2027 (aistudio.google.com/docs/caching; Helium's
 * write rate and the same date are on cloud.google.com/model-garden/pricing; both read 2026-12-22).
 */
function gemini4(input: number, output: number, cacheRead: number): PriceRow {
  const now = google(input, output, cacheRead);
  return { ...now, next: { from: "2027-01-12", rates: { ...now, cache_write: usd(input * 1.25) } } };
}
/**
 * Carbon and Argon: $2 in, $10 out, $0.10 cached through November 30, 2026, then double (aistudio.google.com/docs/changelog,
 * "Gemini Carbon and Gemini 4 Argon standard pricing"; cached rate from cloud.google.com/model-garden/pricing; both read
 * 2026-12-22). The pages give the day without a time zone; the table uses UTC.
 */
const CARBON: PriceRow = { ...google(2, 10, 0.1), next: { from: "2026-12-01", rates: gemini4(4, 20, 0.2) } };

const GEMINI_31_PRO: PriceRow = { ...google(2, 12, 0.2), over: { input_tokens: 200_000, rates: google(4, 18, 0.4) } };

/** A row whose price changed on `from` (UTC): `row` before it, `rates` from then on. */
const until = (row: PriceRow, from: string, rates: PriceRow): PriceRow => ({ ...row, next: { from, rates } });

/** OpenAI bills its second rate card above this many input tokens. A model without that card stays unpriced there. */
export const OPENAI_LONG_CONTEXT_INPUT = 272_000;

type Speeds = Pick<PriceRow, "fast" | "ultrafast" | "flex">;
const FAST: Speeds = { fast: 2 };
const FLEX: Speeds = { flex: 0.5 };
const FAST_FLEX: Speeds = { ...FAST, ...FLEX };

export const PRICES: Record<string, PriceRow> = {
  "claude-fable-5-2": anthropic(8, 40, 10, 16, 0.2, FAST),
  "claude-mythos-5-2": anthropic(8, 40, 10, 16, 0.2, FAST),
  "claude-fable-5-1": anthropic(10, 50, 12.5, 20, 0.25),
  "claude-mythos-5-1": anthropic(10, 50, 12.5, 20, 0.25),
  "claude-fable-5": anthropic(10, 50, 12.5, 20, 1.0),
  "claude-mythos-5": anthropic(10, 50, 12.5, 20, 1.0),
  "claude-opus-5-6": anthropic(4, 20, 5, 8, 0.2, FAST),
  "claude-opus-5-5": anthropic(4, 20, 5, 8, 0.2, FAST),
  "claude-opus-5": anthropic(5, 25, 6.25, 10, 0.5, FAST),
  "claude-opus-4-8": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-7": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-6": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-5": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-1": anthropic(15, 75, 18.75, 30, 1.5),
  "claude-opus-4": anthropic(15, 75, 18.75, 30, 1.5),
  "claude-sonnet-5-6": anthropic(2, 10, 2.5, 4, 0.1),
  "claude-sonnet-5-5": anthropic(2, 10, 2.5, 4, 0.1),
  "claude-sonnet-5": anthropic(2, 10, 2.5, 4, 0.2),
  "claude-sonnet-4-6": anthropic(3, 15, 3.75, 6, 0.3),
  "claude-sonnet-4-5": anthropic(3, 15, 3.75, 6, 0.3),
  "claude-sonnet-4": anthropic(3, 15, 3.75, 6, 0.3),
  // Two rate cards by prompt length; cache reads 0.1x input, writes 1.25x (5m) and 2x (1h).
  "claude-haiku-5-5": { ...anthropic(0.1, 0.5, 0.125, 0.2, 0.01), over: { input_tokens: 100_000, rates: anthropic(0.5, 2.5, 0.625, 1, 0.05) } },
  "claude-haiku-4-5": anthropic(1, 5, 1.25, 2, 0.1),
  // Cache writes are priced at the 30 minute rate: the logs do not say which of the two was used, and 12 hours costs double.
  "gpt-6.3-astra": openaiLong(8, 40, 10, 0.4, FAST),
  "gpt-6.2-astra": ultrafast62(8, 40, 10, 0.4),
  "gpt-6-astra": openaiLong(10, 50, 12.5, 1, { ...FAST_FLEX, ultrafast: 6 }),
  "gpt-6.2-sol": ultrafast62(2, 10, 2.5, 0.1),
  "gpt-6.1-sol": openaiLong(2, 10, 2.5, 0.1, { ...FAST_FLEX, ultrafast: 6 }),
  "gpt-6-sol": openaiLong(2, 10, 2.5, 0.2, FAST_FLEX),
  "gpt-6.1-terra": openaiLong(1, 5, 1.25, 0.05, FAST_FLEX),
  "gpt-6-luna": openaiLong(0.1, 0.5, 0.125, 0.01, FAST_FLEX),
  // Decisions API (used by Align's own project classifier): input $0.10/MTok, output not charged. Cached input is not
  // priced on the guide, so it is charged at the uncached rate (an upper bound; classifier prompts are below the cache minimum).
  "gpt-6-luna-decisions": openai(0.1, 0, 0.1, 0.1, "developers.openai.com/api/docs/guides/decisions (Pricing)", "2026-11-24"),
  // Price changes from developers.openai.com/api/docs/changelog (read 2026-12-22). July 30: Luna 80% less, Terra 20% less.
  // August 21: Sol at $4 in, $20 out "at least through November 21, 2026"; its cached and write rates were read from the
  // price page on 2026-10-09. OpenAI's pages do not give the day it ended, and the page has the standard price again, so
  // the standard price applies from November 22.
  "gpt-5.6-sol": until(openaiLong(5, 30, 6.25, 0.5, FAST_FLEX), "2026-08-21", until(openaiLong(4, 20, 5, 0.4, FAST_FLEX), "2026-11-22", openaiLong(5, 30, 6.25, 0.5, FAST_FLEX))),
  "gpt-5.6-terra": until(openaiLong(2.5, 15, 3.125, 0.25, FAST_FLEX), "2026-07-30", openaiLong(2, 12, 2.5, 0.2, FAST_FLEX)),
  "gpt-5.6-luna": until(openaiLong(1, 6, 1.25, 0.1, FAST_FLEX), "2026-07-30", openaiLong(0.2, 1.2, 0.25, 0.02, FAST_FLEX)),
  // Specialised models. The page calls the law, healthcare and gpt-6-rosalind prices promotional, to at least the end of
  // 2026 (gpt-6.3-astra-law: March 31, 2027), and gives no later price.
  "gpt-6.2-cyber": openaiLong(40, 200, 50, 2),
  "gpt-6-cyber": openaiLong(20, 100, 25, 2),
  "gpt-5.6-cyber": openai(12.5, 75, 15.625, 1.25),
  "gpt-6-rosalind": openaiLong(10, 50, 12.5, 1),
  "gpt-6.3-astra-law": openaiLong(8, 40, 10, 0.4),
  "gpt-6.2-astra-law": openaiLong(8, 40, 10, 0.4),
  "gpt-6.3-astra-healthcare": openaiLong(8, 40, 10, 0.4, FAST),
  "gpt-6.2-astra-healthcare": openaiLong(8, 40, 10, 0.4, FAST),
  "gpt-6.2-sol-healthcare": openaiLong(2, 10, 2.5, 0.1, FAST),
  "gpt-6.1-terra-healthcare": openaiLong(1, 5, 1.25, 0.05, FAST),
  "gpt-6-luna-healthcare": openaiLong(0.1, 0.5, 0.125, 0.01, FAST),
  // No cache-write price is published from here down (and no cached price for the pro models), so those tokens are
  // charged as input. Fast has no price above 272K input for GPT-5.5 and 5.4, nor Flex for GPT-5.5 pro.
  "gpt-6-astra-law": openaiLong(10, 50, 10, 1),
  "gpt-6-astra-healthcare": openaiLong(10, 50, 10, 1, FAST),
  "gpt-6.1-sol-healthcare": openaiLong(2, 10, 2, 0.1, FAST),
  "gpt-5.5-cyber-preview": openai(12.5, 75, 12.5, 1.25),
  "gpt-rosalind-research": openai(5, 25, 5, 0.5),
  "gpt-rosalind-discovery": openai(5, 25, 5, 0.5),
  "chat-latest": openai(5, 30, 5, 0.5),
  "gpt-5.5": { ...openaiLong(5, 30, 5, 0.5, FLEX), fast: 2.5 },
  "gpt-5.5-pro": { ...openaiLong(30, 180, 30, 30), ...FLEX },
  "gpt-5.4": { ...openaiLong(2.5, 15, 2.5, 0.25, FLEX), ...FAST },
  "gpt-5.4-pro": openaiLong(30, 180, 30, 30, FLEX),
  "gpt-5.4-mini": { ...openai(0.75, 4.5, 0.75, 0.075), ...FAST_FLEX },
  "gpt-5.4-nano": { ...openai(0.2, 1.25, 0.2, 0.02), ...FLEX },
  "gpt-5.3-codex": { ...openai(1.75, 14, 1.75, 0.175), ...FAST },
  "gpt-5.2": { ...openai(1.75, 14, 1.75, 0.175), ...FAST_FLEX },
  "gpt-5.2-pro": openai(21, 168, 21, 21),
  "gpt-5.1": { ...openai(1.25, 10, 1.25, 0.125), ...FAST_FLEX },
  "gpt-4.1": { ...openai(2, 8, 2, 0.5), fast: 1.75 },
  "gpt-4.1-mini": { ...openai(0.4, 1.6, 0.4, 0.1), fast: 1.75 },
  "gpt-4o": { ...openai(2.5, 10, 2.5, 1.25), fast: 1.7 },
  "gpt-4o-mini": { ...openai(0.15, 0.6, 0.15, 0.075), fast: 5 / 3 },
  // No longer on the page.
  "gpt-5": openai(1.25, 10, 1.25, 0.125, AI_SPEND, UNVERIFIED),
  "gpt-5-codex": openai(1.25, 10, 1.25, 0.125, AI_SPEND, UNVERIFIED),
  "o4": openai(15, 60, 18.75, 1.5, AI_SPEND, UNVERIFIED),
  "o4-mini": openai(1.1, 4.4, 1.1, 0.275, AI_SPEND, UNVERIFIED),
  "gemini-4-carbon": CARBON,
  "gemini-4-argon": CARBON,
  "gemini-4-neon": gemini4(3, 15, 0.15),
  "gemini-4-hydrogen": gemini4(1.5, 7.5, 0.075),
  "gemini-helium": gemini4(1.5, 7.5, 0.075),
  "gemini-3.8-flash": { ...google(0.75, 3.75, 0.075), next: { from: "2027-01-01", rates: google(1.5, 7.5, 0.15) } },
  "gemini-3.6-flash": { ...google(0.75, 3.75, 0.075), next: { from: "2027-01-01", rates: google(1.5, 7.5, 0.15) } },
  "gemini-3.5-flash-lite": google(0.3, 2.5, 0.03),
  "gemini-3.1-flash-lite": google(0.25, 1.5, 0.025),
  "gemini-3-flash-preview": google(0.5, 3, 0.05),
  "gemini-2.5-flash-lite": google(0.1, 0.4, 0.01),
  // Two rate cards above 200K prompt tokens where Google publishes one.
  "gemini-3.1-pro-preview": GEMINI_31_PRO,
  "gemini-3.1-pro-preview-customtools": GEMINI_31_PRO,
  // No longer on the page.
  "gemini-3-pro-preview": { ...google(2, 12, 0.2, GOOGLE_OLD, UNVERIFIED), over: { input_tokens: 200_000, rates: google(4, 18, 0.4, GOOGLE_OLD, UNVERIFIED) } },
  "gemini-2.5-pro": { ...google(1.25, 10, 0.31, GOOGLE_OLD, UNVERIFIED), over: { input_tokens: 200_000, rates: google(2.5, 15, 0.625, GOOGLE_OLD, UNVERIFIED) } },
  "gemini-2.5-flash": google(0.3, 2.5, 0.075, GOOGLE_OLD, UNVERIFIED),
  "grok-4.7": xai(2, 6, 0.5),
  "grok-4.6": xai(2, 6, 0.5),
  "grok-4.5": xai(2, 6, 0.3),
  "grok-4.3": xai(1.25, 2.5, 0.2),
  "grok-4.20-multi-agent-0309": xai(1.25, 2.5, 0.2),
  "grok-4.20-0309-reasoning": xai(1.25, 2.5, 0.2),
  "grok-4.20-0309-non-reasoning": xai(1.25, 2.5, 0.2),
};

/** Models that must stay unpriced even if a row is ever added by mistake. */
const NEVER_PRICED = new Set(["codex-auto-review"]);

export interface Counts {
  input: number; // fresh input, excluding cache reads and writes
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_write_unsplit: number;
}

export type UnpricedReason =
  | "unknown_model"
  | "untyped_cache_write"
  | "long_context_unmodeled"
  | "auto_review_unpriced"
  | "invalid_counters";

export interface PriceResult {
  est_list_usd_micros: number | null;
  unpriced: UnpricedReason | null;
  /** Which table priced it: the built-in version, or "operator:<hash>" for <ALIGN_HOME>/prices.json. */
  table_version?: string;
}

// ---- Operator overrides (<ALIGN_HOME>/prices.json) ------------------------------------------------------------------

let OVERRIDES: Record<string, PriceRow> = {};
let OVERRIDE_VERSION: string | null = null;

export function setPriceOverrides(rows: Record<string, PriceRow>, version: string | null): void {
  OVERRIDES = { ...rows };
  OVERRIDE_VERSION = version;
}

export function priceOverrideModels(): string[] {
  return Object.keys(OVERRIDES);
}

const PROVIDERS = new Set(["anthropic", "openai", "google", "xai"]);

function rateCard(model: string, v: any, at: string): PriceRow {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${at}: must be an object`);
  if (!PROVIDERS.has(v.provider)) throw new Error(`${at}.provider must be "anthropic", "openai", "google" or "xai"`);
  const num = (k: string, required: boolean): number | undefined => {
    const x = v[k];
    if (x === undefined && !required) return undefined;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > 100_000) throw new Error(`${at}.${k} must be a number of USD per 1M tokens`);
    return usd(x);
  };
  const row: PriceRow = {
    provider: v.provider,
    input: num("input", true)!,
    output: num("output", true)!,
    cache_read: num("cache_read", true)!,
    source: typeof v.source === "string" ? v.source.slice(0, 200) : "operator prices.json",
    read: typeof v.read === "string" ? v.read.slice(0, 40) : "operator supplied",
  };
  if (v.provider === "anthropic") {
    // Both cache-write tiers are required: a missing tier must never price a cache write at $0.
    row.cache_write_5m = num("cache_write_5m", true);
    row.cache_write_1h = num("cache_write_1h", true);
  } else {
    const cw = num("cache_write", false);
    if (cw !== undefined) row.cache_write = cw;
  }
  if (v.over !== undefined) {
    if (!v.over || !Number.isSafeInteger(v.over.input_tokens) || v.over.input_tokens <= 0) throw new Error(`${at}.over.input_tokens must be a positive integer`);
    row.over = { input_tokens: v.over.input_tokens, rates: rateCard(model, { provider: v.provider, ...v.over.rates }, `${at}.over.rates`) };
  }
  return row;
}

/**
 * Parse an operator price file: { "<model>": { provider, input, output, cache_read, cache_write_5m, cache_write_1h |
 * cache_write, over?: { input_tokens, rates }, source?, read? } } in USD per 1M tokens (the units of the built-in
 * table's source). A top-level "models" wrapper is accepted; keys starting with "$" or "_" are comments. Invalid entries
 * are reported and skipped, so those models stay unpriced.
 */
export function parsePriceFile(text: string): { rows: Record<string, PriceRow>; errors: string[] } {
  const errors: string[] = [];
  const rows: Record<string, PriceRow> = {};
  let j: any;
  try {
    j = JSON.parse(text);
  } catch (err) {
    return { rows, errors: [`not valid JSON: ${(err as Error).message}`] };
  }
  const models = j && typeof j === "object" && j.models && typeof j.models === "object" ? j.models : j;
  if (!models || typeof models !== "object" || Array.isArray(models)) return { rows, errors: ["expected an object of model rate cards"] };
  for (const [model, v] of Object.entries(models)) {
    if (model.startsWith("$") || model.startsWith("_")) continue;
    try {
      rows[model] = rateCard(model, v, model);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  return { rows, errors };
}

const MAX_COUNT = 1_000_000_000_000;

export function validCounts(c: Counts): boolean {
  return Object.values(c).every((n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_COUNT);
}

export interface PriceContext {
  /** When the request ran (epoch ms), for a card with a published price change. Default: now. */
  at?: number;
  /** The speed the request ran at. */
  fast?: Fast;
}

/**
 * Integer picodollar pricing, rounded half-up to micro-USD once per request.
 * `totalInputForLongContext` is the provider's full input count (OpenAI includes cached tokens in input).
 */
export function priceRequest(model: string, c: Counts, totalInputForLongContext?: number, ctx: PriceContext = {}): PriceResult {
  if (!validCounts(c)) return { est_list_usd_micros: null, unpriced: "invalid_counters" };
  if (NEVER_PRICED.has(model)) return { est_list_usd_micros: null, unpriced: "auto_review_unpriced" };
  const card = cardFor(model);
  if (!card) return { est_list_usd_micros: null, unpriced: "unknown_model" };
  const table_version = card.override ? (OVERRIDE_VERSION ?? "operator") : PRICE_TABLE_VERSION;
  const base = ratesAt(card.row, ctx.at ?? Date.now());
  const writes = c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit;
  let prompt = c.input + c.cache_read + writes;
  if (base.provider === "openai") {
    prompt = totalInputForLongContext ?? prompt;
    // Above 272K input OpenAI bills a second rate card. Without that card the row stays unpriced rather than at
    // short-context rates.
    if (prompt > OPENAI_LONG_CONTEXT_INPUT && !(base.over && base.over.input_tokens <= OPENAI_LONG_CONTEXT_INPUT)) return { est_list_usd_micros: null, unpriced: "long_context_unmodeled" };
  }
  const r = base.over && prompt > base.over.input_tokens ? base.over.rates : base;
  const times = (ctx.fast && r[ctx.fast === true ? "fast" : ctx.fast]) || 1;
  let pico = 0n;
  const add = (n: number, rate: number) => {
    pico += BigInt(n) * BigInt(Math.round(rate * times));
  };
  add(c.input, r.input);
  add(c.output, r.output);
  add(c.cache_read, r.cache_read);
  if (r.provider === "anthropic") {
    // An Anthropic cache write without a 5m/1h split fails closed instead of assuming the cheaper tier.
    if (c.cache_write_unsplit > 0) return { est_list_usd_micros: null, unpriced: "untyped_cache_write" };
    add(c.cache_write_5m, r.cache_write_5m ?? 0);
    add(c.cache_write_1h, r.cache_write_1h ?? 0);
  } else add(writes, r.cache_write ?? r.input);
  return { est_list_usd_micros: picoToMicros(pico), unpriced: null, table_version };
}

export function picoToMicros(pico: bigint): number {
  const PER_MICRO = 1_000_000n;
  return Number((pico + PER_MICRO / 2n) / PER_MICRO);
}

/** The rates in force at a time: follows every published price change up to it. */
function ratesAt(row: PriceRow, at: number): PriceRow {
  let r = row;
  while (r.next && at >= Date.parse(r.next.from)) r = r.next.rates;
  return r;
}

/** The model's rates at a time (default now), or null when it has no price. */
export function priceRow(model: string, at = Date.now()): PriceRow | null {
  const card = cardFor(model);
  return card ? ratesAt(card.row, at) : null;
}

/**
 * Antigravity names models with the thinking level appended ("gemini-4-neon-xhigh", "gemini-helium-medium",
 * "claude-opus-5-5-medium"; antigravity.google/docs/models, read 2026-12-22). The providers price the model, not the
 * level, so a miss on the exact name falls back to the base model's card, and only for these exact suffix shapes and only
 * when that base card exists. No family fallback: any other unknown model stays unpriced. "gemini-4-hydrogen-tiered-high"
 * is one: neither Google's price pages nor Antigravity's documentation says what "tiered" is or costs (read 2026-12-22).
 */
const THINKING_LEVEL = /^(gemini-[a-z0-9.]+(?:-[a-z0-9.]+)?)-(minimal|low|medium|high|xhigh)$|^(claude-[a-z0-9.-]+)-(low|medium|high|xhigh)$/;

/** A dated snapshot of a listed model (claude-sonnet-4-5-20250929, gpt-5.4-2026-03-05) costs what the model costs. */
const SNAPSHOT = /^(claude-[a-z0-9-]+)-20\d{6}$|^(gpt-[a-z0-9.-]+)-20\d{2}-\d{2}-\d{2}$/;

function cardFor(model: string): { row: PriceRow; override: PriceRow | null } | null {
  const level = THINKING_LEVEL.exec(model);
  const dated = SNAPSHOT.exec(model);
  for (const name of [model, level?.[1] ?? level?.[3], dated?.[1] ?? dated?.[2]]) {
    if (!name) continue;
    const override = Object.hasOwn(OVERRIDES, name) ? OVERRIDES[name] : null;
    const row = override ?? (Object.hasOwn(PRICES, name) ? PRICES[name] : null);
    if (row) return { row, override };
  }
  return null;
}
