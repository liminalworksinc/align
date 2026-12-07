// Canonical list-price estimates shared by workspace metering and local supervision.
// Exact match only (plus explicit thinking-level suffixes where documented), no family fallback.
// Rates are picodollars per token (USD per MTok * 1e6) so every sum stays integral.
// These are estimates of list price, never a claim of money spent: a subscription session's row says so via `basis`.

export const PRICE_TABLE_VERSION = "align-local-prices-2026-11-24.1";

export type Provider = "anthropic" | "openai" | "google";

export interface PriceRow {
  input: number;
  output: number;
  cache_read: number;
  /** Anthropic: typed tiers. */
  cache_write_5m?: number;
  cache_write_1h?: number;
  /** OpenAI and Google: single cache-write tier. */
  cache_write?: number;
  provider: Provider;
  /** Where the row came from and when it was last read against a source. */
  source: string;
  read: string;
  /** A second rate card for prompts above `input_tokens` (input + cache read + cache write), e.g. Claude Haiku 5.5. */
  over?: { input_tokens: number; rates: PriceRow };
}

const AI_SPEND = "liminal ai-spend pricing.js (operator-maintained table)";
const CLAUDE_API_REF = "Claude API reference (claude-api skill, cached 2026-10-06): models table and Haiku 5.5 migration notes";
const OPENAI_PAGE = "developers.openai.com/api/docs/pricing (per pricing.js)";
const UNVERIFIED = "not re-verified for this table";
const GOOGLE_PAGE = "ai.google.dev Gemini API pricing (paid tier, as known at authoring)";

const usd = (perMTok: number): number => Math.round(perMTok * 1_000_000);

function anthropic(input: number, output: number, cw5m: number, cw1h: number, cacheRead: number, read = UNVERIFIED, source = AI_SPEND): PriceRow {
  return { provider: "anthropic", input: usd(input), output: usd(output), cache_write_5m: usd(cw5m), cache_write_1h: usd(cw1h), cache_read: usd(cacheRead), source, read };
}
function openai(input: number, output: number, cw: number, cacheRead: number, source = AI_SPEND, read = UNVERIFIED): PriceRow {
  return { provider: "openai", input: usd(input), output: usd(output), cache_write: usd(cw), cache_read: usd(cacheRead), source, read };
}

// Gemini: cache creation is billed as input; hourly cache storage is time-based and not modeled per request.
function google(input: number, output: number, cacheRead: number, read = UNVERIFIED, source = GOOGLE_PAGE): PriceRow {
  return { provider: "google", input: usd(input), output: usd(output), cache_write: usd(input), cache_read: usd(cacheRead), source, read };
}

export const PRICES: Record<string, PriceRow> = {
  "claude-fable-5-1": anthropic(10, 50, 12.5, 20, 0.25),
  "claude-opus-5-5": anthropic(4, 20, 5, 8, 0.2),
  "claude-sonnet-5-5": anthropic(2, 10, 2.5, 4, 0.2, "2026-10-22", CLAUDE_API_REF),
  // Two rate cards by prompt length; cache reads 0.1x input, writes 1.25x (5m) and 2x (1h).
  "claude-haiku-5-5": {
    ...anthropic(0.1, 0.5, 0.125, 0.2, 0.01, "2026-10-22", CLAUDE_API_REF),
    over: { input_tokens: 100_000, rates: anthropic(0.5, 2.5, 0.625, 1, 0.05, "2026-10-22", CLAUDE_API_REF) },
  },
  "claude-opus-5": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-sonnet-5": anthropic(3, 15, 3.75, 6, 0.3),
  "claude-mythos-5": anthropic(10, 50, 12.5, 20, 1.0),
  "claude-opus-4-8": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-7": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-6": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-opus-4-5": anthropic(5, 25, 6.25, 10, 0.5),
  "claude-sonnet-4-6": anthropic(3, 15, 3.75, 6, 0.3),
  "claude-sonnet-4-5": anthropic(3, 15, 3.75, 6, 0.3),
  "claude-haiku-4-5": anthropic(1, 5, 1.25, 2, 0.1),
  "claude-haiku-4-5-20251001": anthropic(1, 5, 1.25, 2, 0.1),
  "claude-fable-5": anthropic(10, 50, 12.5, 20, 1.0),
  "gpt-5": openai(1.25, 10, 1.25, 0.125),
  "gpt-5-codex": openai(1.25, 10, 1.25, 0.125),
  "gpt-5.5": openai(5, 30, 5, 0.5),
  "gpt-5.5-pro": openai(30, 180, 30, 3),
  "gpt-6-astra": openai(10, 50, 12.5, 1, OPENAI_PAGE, "2026-10-09"),
  "gpt-6-sol": openai(2, 10, 2.5, 0.2, OPENAI_PAGE, "2026-10-09"),
  "gpt-6.1-sol": openai(2, 10, 2.5, 0.1, OPENAI_PAGE, "2026-10-09"),
  // Decisions API (used by Align's own project classifier): input $0.10/MTok, output not charged. Cached input is not
  // priced on the guide, so it is charged at the uncached rate (an upper bound; classifier prompts are below the cache minimum).
  "gpt-6-luna-decisions": openai(0.1, 0, 0.1, 0.1, "developers.openai.com/api/docs/guides/decisions (Pricing)", "2026-11-24"),
  "gpt-6-luna": openai(0.1, 0.5, 0.125, 0.01, OPENAI_PAGE, "2026-10-09"),
  "gpt-5.6-sol": openai(4, 20, 5, 0.4, OPENAI_PAGE, "2026-10-09"),
  "gpt-5.6-terra": openai(2, 12, 2.5, 0.2, OPENAI_PAGE, "2026-10-09"),
  "gpt-5.6-luna": openai(0.2, 1.2, 0.25, 0.02, OPENAI_PAGE, "2026-10-09"),
  "o4": openai(15, 60, 18.75, 1.5),
  "o4-mini": openai(1.1, 4.4, 1.1, 0.275),
  // Google Gemini. Two rate cards above 200K prompt tokens where Google publishes one.
  "gemini-2.5-pro": { ...google(1.25, 10, 0.31), over: { input_tokens: 200_000, rates: google(2.5, 15, 0.625) } },
  "gemini-2.5-flash": google(0.3, 2.5, 0.075),
  "gemini-2.5-flash-lite": google(0.1, 0.4, 0.025),
  "gemini-3-pro-preview": { ...google(2, 12, 0.2), over: { input_tokens: 200_000, rates: google(4, 18, 0.4) } },
};

/** Models that must stay unpriced even if a row is ever added by mistake. */
const NEVER_PRICED = new Set(["codex-auto-review"]);
/** OpenAI long-context surcharge above this many input tokens is not modeled, so such rows stay unpriced. */
export const OPENAI_LONG_CONTEXT_INPUT = 272_000;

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

const PROVIDERS = new Set(["anthropic", "openai", "google"]);

function rateCard(model: string, v: any, at: string): PriceRow {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${at}: must be an object`);
  if (!PROVIDERS.has(v.provider)) throw new Error(`${at}.provider must be "anthropic", "openai" or "google"`);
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

/**
 * Integer picodollar pricing, rounded half-up to micro-USD once per request.
 * `totalInputForLongContext` is the provider's full input count (OpenAI includes cached tokens in input).
 */
export function priceRequest(model: string, c: Counts, totalInputForLongContext?: number): PriceResult {
  if (!validCounts(c)) return { est_list_usd_micros: null, unpriced: "invalid_counters" };
  if (NEVER_PRICED.has(model)) return { est_list_usd_micros: null, unpriced: "auto_review_unpriced" };
  const card = cardFor(model);
  const override = card?.override ?? null;
  const base = card?.row;
  if (!base) return { est_list_usd_micros: null, unpriced: "unknown_model" };
  const table_version = override ? (OVERRIDE_VERSION ?? "operator") : PRICE_TABLE_VERSION;
  const prompt = c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit;
  const r = base.over && prompt > base.over.input_tokens ? base.over.rates : base;
  let pico = 0n;
  const add = (n: number, rate: number) => {
    pico += BigInt(n) * BigInt(rate);
  };
  add(c.input, r.input);
  add(c.output, r.output);
  add(c.cache_read, r.cache_read);
  if (r.provider === "anthropic") {
    // An Anthropic cache write without a 5m/1h split fails closed instead of assuming the cheaper tier.
    if (c.cache_write_unsplit > 0) return { est_list_usd_micros: null, unpriced: "untyped_cache_write" };
    add(c.cache_write_5m, r.cache_write_5m ?? 0);
    add(c.cache_write_1h, r.cache_write_1h ?? 0);
  } else if (r.provider === "google") {
    add(c.cache_write_unsplit + c.cache_write_5m + c.cache_write_1h, r.cache_write ?? r.input);
  } else {
    const total = totalInputForLongContext ?? c.input + c.cache_read + c.cache_write_unsplit;
    // Above 272K input OpenAI bills a second rate card. Priced only when this card carries it (`over` at or below the
    // threshold, already selected above); otherwise the row stays unpriced rather than at short-context rates.
    const longCard = base.over && base.over.input_tokens <= OPENAI_LONG_CONTEXT_INPUT;
    if (total > OPENAI_LONG_CONTEXT_INPUT && !longCard) return { est_list_usd_micros: null, unpriced: "long_context_unmodeled" };
    if (longCard && total > base.over!.input_tokens && r !== base.over!.rates) return priceRequestWith(base.over!.rates, c, table_version);
    add(c.cache_write_unsplit + c.cache_write_5m + c.cache_write_1h, r.cache_write ?? r.input);
  }
  return { est_list_usd_micros: picoToMicros(pico), unpriced: null, table_version };
}

/** Price counts against one specific OpenAI-style card (no further tier selection). */
function priceRequestWith(r: PriceRow, c: Counts, table_version: string): PriceResult {
  let pico = 0n;
  const add = (n: number, rate: number) => {
    pico += BigInt(n) * BigInt(rate);
  };
  add(c.input, r.input);
  add(c.output, r.output);
  add(c.cache_read, r.cache_read);
  add(c.cache_write_unsplit + c.cache_write_5m + c.cache_write_1h, r.cache_write ?? r.input);
  return { est_list_usd_micros: picoToMicros(pico), unpriced: null, table_version };
}

export function picoToMicros(pico: bigint): number {
  const PER_MICRO = 1_000_000n;
  return Number((pico + PER_MICRO / 2n) / PER_MICRO);
}

export function priceRow(model: string): PriceRow | null {
  return cardFor(model)?.row ?? null;
}

/**
 * Antigravity names models with the thinking level appended ("gemini-4-neon-xhigh", "claude-opus-5-5-medium"). The
 * providers price the model, not the level, so a miss on the exact name falls back to the base model's card, and only
 * for these exact suffix shapes and only when that base card exists. No family fallback: any other unknown model
 * stays unpriced.
 */
const THINKING_LEVEL = /^(gemini-[a-z0-9.]+-[a-z0-9.]+)-(minimal|low|medium|high|xhigh)$|^(claude-[a-z0-9.-]+)-(low|medium|high|xhigh)$/;

function cardFor(model: string): { row: PriceRow; override: PriceRow | null } | null {
  const exact = OVERRIDES[model] ?? PRICES[model];
  if (exact) return { row: exact, override: OVERRIDES[model] ?? null };
  const m = THINKING_LEVEL.exec(model);
  const base = m?.[1] ?? m?.[3];
  if (!base) return null;
  const row = OVERRIDES[base] ?? PRICES[base];
  return row ? { row, override: OVERRIDES[base] ?? null } : null;
}
