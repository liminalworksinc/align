// Daily spend limit for the live v3 path. Money is integer micro-USD. A request reserves its worst case before it is
// sent, then settles to the actual cost, stays counted when the outcome is unknown, or is released on a no-send.
import { randomBytes } from "node:crypto";
import { isV3Id, safeInt, v3Atomic } from "./grants.ts";
import { decisionCovers } from "./rules.ts";
import { limitScope } from "./statement.ts";
import type { V3Db } from "./store.ts";
import type { SignedDecision, TokenUsage, V3Config, V3PriceCard, V3Prices } from "./types.ts";

const picoPerMicro = 1_000_000n;
/**
 * What a cost or a total is when it cannot be computed. It is above every limit in a comparison, and it is not an
 * integer, so it cannot be reserved, settled or stored.
 */
const unknownMicros = Number.POSITIVE_INFINITY;
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isPrice = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

function selectCard(prices: V3Prices, promptTokens: bigint): V3PriceCard | null {
  if (!prices || typeof prices !== "object") return null;
  if (prices.over !== undefined) {
    if (!prices.over || typeof prices.over !== "object" || !safeInt(prices.over.inputTokens, 1) ||
        !prices.over.rates || typeof prices.over.rates !== "object") {
      return null;
    }
    if (promptTokens > BigInt(prices.over.inputTokens)) return prices.over.rates;
  }
  return prices;
}

function optionalTokenCount(value: unknown): number | null {
  if (value === undefined) return 0;
  return safeInt(value) ? value : null;
}

/**
 * Worst-case upper bound in whole micro-USD (rounded up) for a given price card: 2 bytes per token input bound
 * plus full output allowance. When `cacheSystemPrefix` is true, prices input at max(input, cache_write_5m) so
 * prompt-cache creation can never exceed the reservation. Returns Infinity if uncomputable.
 */
export function worstCaseMicrosForPrices(
  prices: V3Prices,
  inputBytes: number,
  maxOutputTokens: number,
  options?: { readonly cacheSystemPrefix?: boolean },
): number {
  try {
    if (!prices || typeof prices !== "object" || !safeInt(inputBytes) || !safeInt(maxOutputTokens)) {
      return unknownMicros;
    }
    if (prices.localFree === true) return 0;
    const inputUnits = Math.ceil(inputBytes / 2);
    if (!safeInt(inputUnits)) return unknownMicros;
    const card = selectCard(prices, BigInt(inputUnits));
    if (!card) return unknownMicros;
    let inputRate = card.inputPicoPerToken;
    if (!isPrice(inputRate) || !isPrice(card.outputPicoPerToken)) return unknownMicros;
    if (options?.cacheSystemPrefix) {
      const writeRate = card.cacheWrite5mPicoPerToken ?? card.cacheWritePicoPerToken;
      if (writeRate !== undefined) {
        if (!isPrice(writeRate)) return unknownMicros;
        inputRate = Math.max(inputRate, writeRate);
      }
    }
    // A fractional price counts as the next whole picodollar, so the result is never below the true cost.
    const pico = BigInt(inputUnits) * BigInt(Math.ceil(inputRate)) +
      BigInt(maxOutputTokens) * BigInt(Math.ceil(card.outputPicoPerToken));
    const whole = (pico + picoPerMicro - 1n) / picoPerMicro;
    return whole > BigInt(Number.MAX_SAFE_INTEGER) ? unknownMicros : Number(whole);
  } catch { return unknownMicros; }
}

/**
 * Exact BigInt picodollar cost rounded up to whole micro-USD across fresh input, output, cache reads, typed
 * 5m/1h cache writes, and `over` long-context thresholds. Unsplit cache writes fail closed at max(5m, 1h).
 * Returns Infinity if uncomputable.
 */
export function actualMicrosForUsage(prices: V3Prices, usage: TokenUsage): number {
  try {
    if (!prices || typeof prices !== "object" || !usage || typeof usage !== "object") return unknownMicros;
    const cacheRead = optionalTokenCount(usage.cacheReadTokens);
    const cacheWrite5m = optionalTokenCount(usage.cacheWrite5mTokens);
    const cacheWrite1h = optionalTokenCount(usage.cacheWrite1hTokens);
    const cacheWriteUnsplit = optionalTokenCount(usage.cacheWriteUnsplitTokens);
    if (cacheRead === null || cacheWrite5m === null || cacheWrite1h === null || cacheWriteUnsplit === null) {
      return unknownMicros;
    }
    if (prices.localFree === true) {
      if ((usage.inputTokens !== null && !safeInt(usage.inputTokens)) ||
          (usage.outputTokens !== null && !safeInt(usage.outputTokens))) {
        return unknownMicros;
      }
      return 0;
    }
    if (usage.inputTokens === null || usage.outputTokens === null ||
        !safeInt(usage.inputTokens) || !safeInt(usage.outputTokens)) {
      return unknownMicros;
    }
    const totalPrompt = BigInt(usage.inputTokens) + BigInt(cacheRead) + BigInt(cacheWrite5m) +
      BigInt(cacheWrite1h) + BigInt(cacheWriteUnsplit);
    const card = selectCard(prices, totalPrompt);
    if (!card || !isPrice(card.inputPicoPerToken) || !isPrice(card.outputPicoPerToken)) return unknownMicros;

    let pico = BigInt(usage.inputTokens) * BigInt(Math.ceil(card.inputPicoPerToken)) +
      BigInt(usage.outputTokens) * BigInt(Math.ceil(card.outputPicoPerToken));

    if (cacheRead > 0) {
      const rate = card.cacheReadPicoPerToken ?? card.inputPicoPerToken;
      if (!isPrice(rate)) return unknownMicros;
      pico += BigInt(cacheRead) * BigInt(Math.ceil(rate));
    }
    if (cacheWrite5m > 0) {
      const rate = card.cacheWrite5mPicoPerToken ?? card.cacheWritePicoPerToken ?? card.inputPicoPerToken;
      if (!isPrice(rate)) return unknownMicros;
      pico += BigInt(cacheWrite5m) * BigInt(Math.ceil(rate));
    }
    if (cacheWrite1h > 0) {
      const rate = card.cacheWrite1hPicoPerToken ?? card.cacheWritePicoPerToken ?? card.inputPicoPerToken;
      if (!isPrice(rate)) return unknownMicros;
      pico += BigInt(cacheWrite1h) * BigInt(Math.ceil(rate));
    }
    if (cacheWriteUnsplit > 0) {
      // Fail closed on unsplit cache writes by pricing at max(cache_write_5m, cache_write_1h).
      let rate: number;
      if (card.cacheWrite5mPicoPerToken !== undefined || card.cacheWrite1hPicoPerToken !== undefined) {
        if ((card.cacheWrite5mPicoPerToken !== undefined && !isPrice(card.cacheWrite5mPicoPerToken)) ||
            (card.cacheWrite1hPicoPerToken !== undefined && !isPrice(card.cacheWrite1hPicoPerToken))) {
          return unknownMicros;
        }
        rate = Math.max(card.cacheWrite5mPicoPerToken ?? 0, card.cacheWrite1hPicoPerToken ?? 0, card.inputPicoPerToken);
      } else if (card.cacheWritePicoPerToken !== undefined) {
        if (!isPrice(card.cacheWritePicoPerToken)) return unknownMicros;
        rate = Math.max(card.cacheWritePicoPerToken, card.inputPicoPerToken);
      } else {
        rate = card.inputPicoPerToken;
      }
      pico += BigInt(cacheWriteUnsplit) * BigInt(Math.ceil(rate));
    }
    const whole = (pico + picoPerMicro - 1n) / picoPerMicro;
    return whole > BigInt(Number.MAX_SAFE_INTEGER) ? unknownMicros : Number(whole);
  } catch { return unknownMicros; }
}

/**
 * Upper bound before sending: a conservative 2 bytes per token input bound, plus the full output allowance. Rounded up.
 * Infinity when it cannot be computed.
 */
export function worstCaseMicros(
  cfg: V3Config,
  inputBytes: number,
  maxOutputTokens: number,
  options?: { readonly cacheSystemPrefix?: boolean },
): number {
  return worstCaseMicrosForPrices(cfg?.prices, inputBytes, maxOutputTokens, options);
}

/** Cost of the reported usage, rounded up to the next micro-USD. Infinity when it cannot be computed. */
export function actualMicros(cfg: V3Config, inputTokens: number, outputTokens: number, usage?: TokenUsage): number {
  return actualMicrosForUsage(cfg?.prices, usage ?? { inputTokens, outputTokens });
}

/** Cost of a structured TokenUsage object, rounded up to the next micro-USD. Infinity when it cannot be computed. */
export function actualUsageMicros(cfg: V3Config, usage: TokenUsage): number {
  return actualMicrosForUsage(cfg?.prices, usage);
}

/** Local calendar day, YYYY-MM-DD. Empty when `now` is not a usable time, and no day matches an empty key. */
export function dayKey(now: number): string {
  if (typeof now !== "number" || !Number.isFinite(now)) return "";
  const date = new Date(now);
  const year = date.getFullYear();
  if (!safeInt(year, 0, 9999)) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

// The limit that applies with nobody's signature is `cfg.limits.dailyMicros`: the shipped default, or less when the
// environment or the settings file asks for less. Anything above it exists only as a decision the person signed in
// the approval window for that exact amount, and the signature is checked every time the limit is read. A stored
// number with no signature behind it can lower the limit and can never raise it.
const DAILY_LIMIT_KEY = "daily_micros";
const DAILY_LIMIT_DECISION_KEY = "daily_micros_decision";

const metaValue = (db: V3Db, key: string): string | null =>
  (db.prepare("SELECT value FROM v3_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;

/** The highest standing limit the person signed for, when that signature still verifies. Zero when there is none. */
function signedStandingMicros(db: V3Db): number {
  try {
    const text = metaValue(db, DAILY_LIMIT_DECISION_KEY);
    if (text === null) return 0;
    const kept = JSON.parse(text) as { micros?: unknown; payload?: unknown; signature?: unknown };
    if (!safeInt(kept.micros, 1)) return 0;
    return decisionCovers(db, "raise_limit", { what: limitScope({ day: null, micros: kept.micros }), item: null },
      { payload: kept.payload, signature: kept.signature }) ? kept.micros : 0;
  } catch { return 0; }
}

function readStanding(db: V3Db, cfg: V3Config): number {
  const unsigned = cfg.limits.dailyMicros;
  if (!safeInt(unsigned)) return 0;
  const text = metaValue(db, DAILY_LIMIT_KEY);
  if (text === null) return unsigned;
  const stored = Number(text);
  if (!safeInt(stored, 1)) return 0; // An unreadable stored limit stops spending. It never falls back to a higher one.
  if (stored <= unsigned) return stored;
  // Above the unsigned limit only as far as the person signed for.
  return Math.max(unsigned, Math.min(stored, signedStandingMicros(db)));
}

/** The limit for every day, before any one-day raise. Zero when it cannot be read. */
export function standingLimitMicros(db: V3Db, cfg: V3Config): number {
  try { return readStanding(db, cfg); } catch { return 0; }
}

/**
 * Store the daily limit a person set with `align v3 limit`. A running daemon uses it from its next send, because the
 * limit is read from the store each time. A one-day raise above the new limit ends with it. Without `signed` the
 * limit only goes down. Going up, to any amount, takes `signed`: the decision the person made in the window for
 * exactly this amount, which replaces the one kept before. False when the value is not a whole positive number, is
 * not covered, or the write fails.
 */
export function setDailyLimit(db: V3Db, cfg: V3Config, micros: number, signed?: SignedDecision): boolean {
  if (!safeInt(micros, 1) || !safeInt(cfg.limits.dailyMicros)) return false;
  return v3Atomic(db, () => {
    const put = db.prepare("INSERT INTO v3_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    if (signed !== undefined) {
      if (!decisionCovers(db, "raise_limit", { what: limitScope({ day: null, micros }), item: null }, signed)) return false;
      put.run(DAILY_LIMIT_DECISION_KEY, JSON.stringify({ micros, payload: signed.payload, signature: signed.signature }));
    } else {
      if (micros > readStanding(db, cfg)) return false;
      // Back within what needs no signature: the earlier signature is dropped. Above that, it stays, because it is
      // what still covers the lower amount.
      if (micros <= cfg.limits.dailyMicros) db.prepare("DELETE FROM v3_meta WHERE key = ?").run(DAILY_LIMIT_DECISION_KEY);
    }
    put.run(DAILY_LIMIT_KEY, String(micros));
    db.prepare("DELETE FROM v3_day_limits WHERE daily_micros > ?").run(micros);
    return true;
  }, false);
}

interface DayLimitRow { daily_micros: number; decision_payload: string | null; decision_signature: string | null }

function readLimit(db: V3Db, cfg: V3Config, day: string): number {
  const base = readStanding(db, cfg);
  if (!isDay(day) || !safeInt(base)) return 0;
  const row = db.prepare("SELECT daily_micros, decision_payload, decision_signature FROM v3_day_limits WHERE day = ?").get(day) as
    DayLimitRow | undefined;
  if (!row) return base;
  if (!safeInt(row.daily_micros)) return 0;
  if (row.daily_micros <= base) return base;
  // A one-day raise counts only while the decision that made it verifies for that day and that amount.
  const covered = decisionCovers(db, "raise_limit", { what: limitScope({ day, micros: row.daily_micros }), item: null },
    { payload: row.decision_payload, signature: row.decision_signature });
  return covered ? row.daily_micros : base;
}

function readSpent(db: V3Db, day: string): number {
  if (!isDay(day)) return unknownMicros;
  const row = db.prepare(`SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(settled_micros, reserved_micros)
    ELSE reserved_micros END), 0) AS total FROM v3_spend WHERE day = ?`).get(day) as { total: number };
  return safeInt(row.total) ? row.total : unknownMicros;
}

/** The configured limit, or the day's raised limit when that is higher. Zero when it cannot be read. */
export function dailyLimitMicros(db: V3Db, cfg: V3Config, day: string): number {
  try { return readLimit(db, cfg, day); } catch { return 0; }
}

/**
 * Everything counted against the day: settled actuals, kept reservations and reservations still in flight. Infinity
 * when it cannot be read.
 */
export function spentMicros(db: V3Db, day: string): number {
  try { return readSpent(db, day); } catch { return unknownMicros; }
}

/** Reserve before send. Null when the day's settled, kept and reserved amounts plus this one would pass the limit. */
export function reserveSpend(db: V3Db, cfg: V3Config, conversationId: string, micros: number, now: number): string | null {
  try {
    if (!isV3Id(conversationId) || !safeInt(micros) || !safeInt(now)) return null;
    const day = dayKey(now);
    if (!isDay(day)) return null;
    return v3Atomic<string | null>(db, () => {
      const limit = readLimit(db, cfg, day);
      const spent = readSpent(db, day);
      if (spent > limit || micros > limit - spent) return null;
      const id = `s_${randomBytes(16).toString("hex")}`;
      db.prepare("INSERT INTO v3_spend(id, day, conversation_id, reserved_micros, state, ts) VALUES (?, ?, ?, ?, 'reserved', ?)")
        .run(id, day, conversationId, micros, now);
      return id;
    }, null);
  } catch { return null; }
}

function changed(db: V3Db, sql: string, ...args: (string | number)[]): boolean {
  return v3Atomic(db, () => Number(db.prepare(sql).run(...args).changes) === 1, false);
}

/** After a response with known usage. False leaves the reservation counted at its reserved amount. */
export function settleSpend(db: V3Db, reservationId: string, actual: number): boolean {
  if (typeof reservationId !== "string" || !safeInt(actual)) return false;
  return changed(db, "UPDATE v3_spend SET state = 'settled', settled_micros = ? WHERE id = ? AND state = 'reserved'",
    actual, reservationId);
}

/** After an unknown outcome: the reservation counts as spent. */
export function keepSpend(db: V3Db, reservationId: string): boolean {
  if (typeof reservationId !== "string") return false;
  return changed(db, "UPDATE v3_spend SET state = 'kept' WHERE id = ? AND state = 'reserved'", reservationId);
}

/** After a confirmed no-send: the reservation is removed. */
export function releaseSpend(db: V3Db, reservationId: string): boolean {
  if (typeof reservationId !== "string") return false;
  return changed(db, "DELETE FROM v3_spend WHERE id = ? AND state = 'reserved'", reservationId);
}

/**
 * A person raised today's limit in the approval window. `signed` is that decision, for exactly this day and amount,
 * and it is stored with the raise so the raise can be checked each time it is read. `ruleId` records which rule the
 * request ran under. Never lowers a raise that still counts: true only when the limit for the day went up. A stored
 * raise whose decision no longer verifies, for example one signed by a replaced approval key, counts for nothing and
 * is replaced, whatever its amount. The effective limit is never below the standing one.
 */
export function raiseDailyLimit(db: V3Db, day: string, micros: number, ruleId: string, signed: SignedDecision): boolean {
  if (!isDay(day) || !safeInt(micros, 1) || !isV3Id(ruleId) || typeof signed !== "object" || signed === null) return false;
  if (!decisionCovers(db, "raise_limit", { what: limitScope({ day, micros }), item: null }, signed)) return false;
  return v3Atomic(db, () => {
    const row = db.prepare("SELECT daily_micros, decision_payload, decision_signature FROM v3_day_limits WHERE day = ?").get(day) as
      DayLimitRow | undefined;
    const counts = row !== undefined && safeInt(row.daily_micros) && decisionCovers(db, "raise_limit",
      { what: limitScope({ day, micros: row.daily_micros }), item: null },
      { payload: row.decision_payload, signature: row.decision_signature });
    if (counts && row.daily_micros >= micros) return false;
    return Number(db.prepare(`INSERT INTO v3_day_limits(day, daily_micros, rule_id, decision_payload, decision_signature)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET daily_micros = excluded.daily_micros, rule_id = excluded.rule_id,
        decision_payload = excluded.decision_payload, decision_signature = excluded.decision_signature`)
      .run(day, micros, ruleId, signed.payload, signed.signature).changes) === 1;
  }, false);
}

/**
 * Reservations left in 'reserved' by a crash count as spent. Called at daemon start. Returns how many, or -1 when the
 * database refused the write (they still count while reserved).
 */
export function keepStaleReservations(db: V3Db): number {
  return v3Atomic(db, () => Number(db.prepare("UPDATE v3_spend SET state = 'kept' WHERE state = 'reserved'").run().changes), -1);
}
