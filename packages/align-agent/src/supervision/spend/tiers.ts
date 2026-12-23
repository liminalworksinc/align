// Model names and tiers for display and downgrade guidance. Nothing here prices anything: pricing stays exact match in
// prices.ts (plus its documented thinking-level fallback), so a model without a card stays unpriced whatever its tier.
//
// Tiers come from the operator first ("$tiers" in <ALIGN_HOME>/prices.json, or a card's "tier" field), then from the
// built-in name rules below, else the model is unclassified (null). parsePriceFile skips keys that start with "$" and
// rateCard ignores unknown card fields, so both override forms are invisible to the price table and to older builds.
import fs from "node:fs";
import { priceRow } from "./prices.ts";

export type Tier = "frontier" | "standard" | "fast";
export interface ModelName {
  /** The model without a thinking-level suffix, "custom-" prefix removed, GPT version written with a dot. */
  base: string;
  /** The thinking level the harness appended ("high", "xhigh", ...), or null. */
  level: string | null;
  /** True when the harness named the model "custom-<name>" (Antigravity's form for user-selected models). */
  custom: boolean;
}

const TIERS: ReadonlySet<string> = new Set(["frontier", "standard", "fast"]);
const isTier = (v: unknown): v is Tier => typeof v === "string" && TIERS.has(v);

/** Thinking levels harnesses append to a model name; the same set prices.ts strips for its fallback. */
const LEVEL = /^(.+)-(minimal|low|medium|high|xhigh)$/;
const MODEL_MAX = 200;

/**
 * "custom-gpt-6-2-sol-high" -> { base: "gpt-6.2-sol", level: "high", custom: true };
 * "claude-opus-5-5-medium" -> { base: "claude-opus-5-5", level: "medium", custom: false };
 * "gemini-4-hydrogen-tiered-high" -> { base: "gemini-4-hydrogen-tiered", level: "high", custom: false }.
 */
export function canonicalModel(model: string): ModelName {
  let name = String(model ?? "").trim();
  const custom = /^custom-/i.test(name);
  if (custom) name = name.slice("custom-".length);
  const m = LEVEL.exec(name);
  const level = m ? m[2] : null;
  if (m) name = m[1];
  // Antigravity spells a GPT version with a hyphen in custom slugs ("gpt-6-2-sol"); OpenAI writes "gpt-6.2-sol".
  if (custom) name = name.replace(/^gpt-(\d+)-(\d{1,2})(?=-[a-z])/i, "gpt-$1.$2");
  return { base: name, level, custom };
}

/** Control characters out (C0 and C1 become spaces, invisible format characters such as bidi overrides go), at most max characters. */
const plainCapped = (s: string, max: number): string => {
  const t = String(s ?? "").replace(/\p{Cc}+/gu, " ").replace(/\p{Cf}+/gu, "").trim();
  const cps = Array.from(t);
  return cps.length <= max ? t : `${cps.slice(0, max - 3).join("")}...`;
};

/** Control characters out, at most 100 characters: model names come from transcripts. */
const clean = (s: string): string => plainCapped(s, 100);

/** Longest prices.json problem printed to a terminal or a log. */
export const CONFIG_ERROR_MAX = 200;

/**
 * A prices.json problem as it is printed (align audit's stderr, align-d's log): control characters removed and at
 * most 200 characters. Agents can write prices.json, and its model names and parser messages reach the person's
 * terminal, so escape sequences, bidi overrides and huge keys never pass through.
 */
export function plainConfigText(s: string): string {
  return plainCapped(s, CONFIG_ERROR_MAX);
}

/**
 * A name a person reads: "gpt-6.2-sol (high)", "claude-opus-5-5", "Antigravity checkpoint summaries" for
 * antigravity-checkpoint rows, "unnamed model (Antigravity placeholder)" for MODEL_PLACEHOLDER_* names.
 */
export function displayModel(model: string): string {
  const raw = String(model ?? "");
  if (raw === "antigravity-checkpoint") return "Antigravity checkpoint summaries";
  if (/^MODEL_PLACEHOLDER_/.test(raw)) return "unnamed model (Antigravity placeholder)";
  const { base, level } = canonicalModel(raw);
  return clean(level ? `${base} (${level})` : base) || "unnamed model";
}

/** Built-in tier rules over the canonical base name, first match wins. */
const RULES: [RegExp, Tier][] = [
  [/^claude-(opus|fable|mythos)-/, "frontier"],
  [/^claude-sonnet-/, "standard"],
  [/^claude-haiku-/, "fast"],
  [/^gpt-[\d.]+-(astra|sol)$/, "frontier"],
  [/^gpt-[\d.]+-terra$/, "standard"],
  [/^gpt-[\d.]+-luna/, "fast"],
  [/^gemini-[\d.]+-pro/, "frontier"],
  [/^gemini-[\d.]+-flash-lite/, "fast"],
  [/^gemini-[\d.]+-flash/, "standard"],
  [/-(mini|nano)$/, "fast"],
];

let OVERRIDES: Record<string, Tier> = {};

/**
 * The model's tier: an operator override for the exact name, then for its canonical base name, then the built-in
 * rules, else null (unclassified, for example gemini-4-neon until the operator sets it).
 */
export function modelTier(model: string): Tier | null {
  const raw = String(model ?? "");
  const { base } = canonicalModel(raw);
  const own = (k: string): Tier | null => (Object.hasOwn(OVERRIDES, k) ? OVERRIDES[k] : null);
  const set = own(raw) ?? own(base);
  if (set) return set;
  for (const [re, tier] of RULES) if (re.test(base)) return tier;
  return null;
}

/** Next lower tier in the same family and version, as a name candidate (not yet checked against the price table). */
const DOWNGRADES: [RegExp, string][] = [
  [/^claude-(opus|fable|mythos)-(.+)$/, "claude-sonnet-$2"],
  [/^claude-sonnet-(.+)$/, "claude-haiku-$1"],
  [/^gpt-([\d.]+)-(astra|sol)$/, "gpt-$1-terra"],
  [/^gpt-([\d.]+)-terra$/, "gpt-$1-luna"],
  [/^gemini-([\d.]+)-pro((?:-.+)?)$/, "gemini-$1-flash$2"],
  [/^gemini-([\d.]+)-flash((?:-(?!lite(?:-|$)).+)?)$/, "gemini-$1-flash-lite$2"],
];

/**
 * The same family and version one tier lower ("claude-opus-5-5" -> "claude-sonnet-5-5"), only when the price table
 * (built-in or operator) has a card for it; else null. Haiku, Luna and Flash-Lite have nothing lower.
 */
export function downgradeFor(model: string): string | null {
  const { base } = canonicalModel(String(model ?? ""));
  for (const [re, to] of DOWNGRADES) {
    if (!re.test(base)) continue;
    const candidate = base.replace(re, to);
    return candidate !== base && priceRow(candidate) ? candidate : null;
  }
  return null;
}

/**
 * Read tier overrides from an operator prices.json: the optional "$tiers" object ({ "<model>": "frontier" | "standard"
 * | "fast" }, top level or inside a "models" wrapper) and any card's "tier" field. Valid entries are installed for
 * modelTier and returned; anything else is reported in errors and ignored. A missing file means no overrides. Never
 * throws.
 */
export function loadTierOverrides(pricesFile: string): { tiers: Record<string, Tier>; errors: string[] } {
  const tiers: Record<string, Tier> = {};
  const errors: string[] = [];
  const done = () => {
    OVERRIDES = { ...tiers };
    return { tiers, errors };
  };
  let text: string;
  try {
    text = fs.readFileSync(pricesFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") errors.push(`could not read the price file: ${(err as Error).message}`);
    return done();
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch (err) {
    errors.push(`not valid JSON: ${(err as Error).message}`);
    return done();
  }
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const top = obj(j);
  if (!top) return done();
  const models = obj(top.models) ?? top;
  // Errors name the model as a short, control-free copy (a 1 MB key is reported, not echoed).
  const named = (model: string): string => plainCapped(model, 60);
  const put = (model: string, v: unknown, at: string) => {
    if (!model || model.length > MODEL_MAX) errors.push(`${at}: model name must be 1 to ${MODEL_MAX} characters`);
    else if (!isTier(v)) errors.push(`${at}: tier must be "frontier", "standard" or "fast"`);
    else Object.defineProperty(tiers, model, { value: v, enumerable: true, writable: true, configurable: true });
  };
  // Cards first, so an explicit "$tiers" entry wins over a card's own field.
  for (const [model, card] of Object.entries(models)) {
    if (model.startsWith("$") || model.startsWith("_")) continue;
    const c = obj(card);
    if (c && c.tier !== undefined) put(model, c.tier, `${named(model)}.tier`);
  }
  for (const holder of models === top ? [top] : [top, models]) {
    if (holder.$tiers === undefined) continue;
    const map = obj(holder.$tiers);
    if (!map) {
      errors.push('"$tiers" must be an object of model names to "frontier", "standard" or "fast"');
      continue;
    }
    for (const [model, v] of Object.entries(map)) put(model, v, `$tiers.${named(model)}`);
  }
  return done();
}

/** Replace the installed overrides (null clears them). For tests and for callers that loaded tiers another way. */
export function setTierOverridesForTests(t: Record<string, Tier> | null): void {
  const next: Record<string, Tier> = {};
  for (const [k, v] of Object.entries(t ?? {})) if (isTier(v)) Object.defineProperty(next, k, { value: v, enumerable: true, writable: true, configurable: true });
  OVERRIDES = next;
}
