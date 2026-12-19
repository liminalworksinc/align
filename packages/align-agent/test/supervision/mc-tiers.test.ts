// Model names and tiers: canonical and display names, built-in tiers, operator overrides, downgrade candidates, and
// proof that pricing stays exact match. All model rows, price files and folders in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONFIG_ERROR_MAX, canonicalModel, displayModel, downgradeFor, loadTierOverrides, modelTier, plainConfigText, setTierOverridesForTests,
} from "../../src/supervision/spend/tiers.ts";
import { parsePriceFile, priceRequest, priceRow, setPriceOverrides, type Counts } from "../../src/supervision/spend/prices.ts";
import { tmpDir } from "./helpers.ts";

const counts: Counts = { input: 100_000, output: 2_000, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
const priceFile = (body: unknown): string => {
  const file = path.join(tmpDir("align-mc-tiers-"), "prices.json");
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
};
const reset = () => {
  setTierOverridesForTests(null);
  setPriceOverrides({}, null);
};

test("canonicalModel splits the thinking level, drops custom-, and writes a custom GPT version with a dot", () => {
  assert.deepEqual(canonicalModel("custom-gpt-6-2-sol-high"), { base: "gpt-6.2-sol", level: "high", custom: true });
  assert.equal(canonicalModel("claude-opus-5-5-medium").base, "claude-opus-5-5");
  assert.equal(canonicalModel("claude-opus-5-5-medium").level, "medium");
  assert.deepEqual(canonicalModel("gemini-4-hydrogen-tiered-high"), { base: "gemini-4-hydrogen-tiered", level: "high", custom: false });
  assert.deepEqual(canonicalModel("gemini-4-neon-xhigh"), { base: "gemini-4-neon", level: "xhigh", custom: false });
  assert.deepEqual(canonicalModel("gemini-2.5-flash-lite"), { base: "gemini-2.5-flash-lite", level: null, custom: false });
  assert.deepEqual(canonicalModel("gpt-6-sol"), { base: "gpt-6-sol", level: null, custom: false }, "a single version number stays");
  assert.deepEqual(canonicalModel("claude-haiku-4-5-20251001"), { base: "claude-haiku-4-5-20251001", level: null, custom: false });
});

test("displayModel gives the name a person reads", () => {
  assert.equal(displayModel("custom-gpt-6-2-sol-high"), "gpt-6.2-sol (high)");
  assert.equal(displayModel("gemini-4-neon-xhigh"), "gemini-4-neon (xhigh)");
  assert.equal(displayModel("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(displayModel("antigravity-checkpoint"), "Antigravity checkpoint summaries");
  assert.equal(displayModel("MODEL_PLACEHOLDER_M1"), "unnamed model (Antigravity placeholder)");
  assert.equal(displayModel("synthetic\u0007model\u202e"), "synthetic model", "control characters from a transcript are dropped");
  assert.equal(Array.from(displayModel("m".repeat(500))).length, 100);
  assert.equal(displayModel(""), "unnamed model");
});

test("modelTier: built-in rules, unclassified names, and operator overrides first", () => {
  reset();
  const cases: [string, string | null][] = [
    ["claude-opus-5-5", "frontier"], ["claude-opus-5-5-high", "frontier"], ["claude-fable-5-1", "frontier"], ["claude-mythos-5", "frontier"],
    ["claude-sonnet-5-5", "standard"], ["claude-haiku-5-5", "fast"],
    ["gpt-6-astra", "frontier"], ["gpt-6-sol", "frontier"], ["custom-gpt-6-2-sol-high", "frontier"], ["gpt-5.6-terra", "standard"],
    ["gpt-6-luna", "fast"], ["gpt-6-luna-decisions", "fast"], ["o4-mini", "fast"],
    ["gemini-2.5-pro", "frontier"], ["gemini-3-pro-preview", "frontier"], ["gemini-2.5-flash", "standard"], ["gemini-2.5-flash-lite", "fast"],
    ["gemini-4-neon-high", null], ["gemini-4-hydrogen-tiered-high", null], ["gemini-4-carbon-high", null], ["antigravity-checkpoint", null],
    ["MODEL_PLACEHOLDER_M1", null], ["gpt-5", null],
  ];
  for (const [m, tier] of cases) assert.equal(modelTier(m), tier, m);
  setTierOverridesForTests({ "gemini-4-neon": "standard", "claude-opus-5-5-high": "standard" });
  assert.equal(modelTier("gemini-4-neon-high"), "standard", "an override on the base name covers every level");
  assert.equal(modelTier("claude-opus-5-5-high"), "standard", "an exact name override beats the built-in rule");
  assert.equal(modelTier("claude-opus-5-5"), "frontier");
  setTierOverridesForTests({ "gemini-4-neon": "huge" as never });
  assert.equal(modelTier("gemini-4-neon-high"), null, "only the three tier names are accepted");
  reset();
  assert.equal(modelTier("gemini-4-neon-high"), null);
});

test("downgradeFor: same family and version one tier lower, only when the price table has it", () => {
  reset();
  assert.equal(downgradeFor("claude-opus-5-5"), "claude-sonnet-5-5");
  assert.equal(downgradeFor("claude-opus-5-5-high"), "claude-sonnet-5-5");
  assert.equal(downgradeFor("claude-sonnet-5-5"), "claude-haiku-5-5");
  assert.equal(downgradeFor("claude-mythos-5"), "claude-sonnet-5");
  assert.equal(downgradeFor("claude-fable-5-1"), null, "claude-sonnet-5-1 has no price card");
  assert.equal(downgradeFor("claude-haiku-5-5"), null, "nothing below haiku");
  assert.equal(downgradeFor("gpt-6-sol"), null, "gpt-6-terra has no price card");
  assert.equal(downgradeFor("gpt-5.6-sol"), "gpt-5.6-terra");
  assert.equal(downgradeFor("gpt-5.6-terra"), "gpt-5.6-luna");
  assert.equal(downgradeFor("gpt-6-luna"), null);
  assert.equal(downgradeFor("gemini-2.5-pro"), "gemini-2.5-flash");
  assert.equal(downgradeFor("gemini-2.5-flash"), "gemini-2.5-flash-lite");
  assert.equal(downgradeFor("gemini-2.5-flash-lite"), null);
  assert.equal(downgradeFor("gemini-3-pro-preview"), null, "gemini-3-flash-preview has no price card");
  assert.equal(downgradeFor("custom-gpt-6-2-sol-high"), null);
  assert.equal(downgradeFor("gemini-4-neon-high"), null);
  // An operator price card makes the candidate eligible.
  const { rows } = parsePriceFile(JSON.stringify({ "gpt-6-terra": { provider: "openai", input: 1, output: 5, cache_read: 0.1 } }));
  setPriceOverrides(rows, "operator:synthetic");
  assert.ok(priceRow("gpt-6-terra"));
  assert.equal(downgradeFor("gpt-6-sol"), "gpt-6-terra");
  reset();
  assert.equal(downgradeFor("gpt-6-sol"), null);
});

test("loadTierOverrides keeps valid entries, reports the rest, and never throws", () => {
  reset();
  const file = priceFile({ "$tiers": { m1: "fast", m2: "huge" }, "gemini-4-neon": { provider: "google", input: 1, output: 2, cache_read: 0.1 } });
  const r = loadTierOverrides(file);
  assert.deepEqual(r.tiers, { m1: "fast" });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /m2/);
  assert.equal(modelTier("m1"), "fast", "loaded overrides are in force");
  // The same text is a valid price file: "$tiers" is skipped there, so older builds ignore it.
  const parsed = parsePriceFile(fs.readFileSync(file, "utf8"));
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(Object.keys(parsed.rows), ["gemini-4-neon"]);

  // A card's own "tier" field counts too; "$tiers" wins over it; a "models" wrapper is read as parsePriceFile reads it.
  const cards = loadTierOverrides(priceFile({
    models: {
      "gemini-4-neon": { provider: "google", input: 1, output: 2, cache_read: 0.1, tier: "standard" },
      "gemini-4-carbon": { provider: "google", input: 1, output: 2, cache_read: 0.1, tier: "fast" },
      "gemini-4-hydrogen": { provider: "google", input: 1, output: 2, cache_read: 0.1, tier: 3 },
      "$tiers": { "gemini-4-carbon": "frontier" },
    },
  }));
  assert.deepEqual(cards.tiers, { "gemini-4-neon": "standard", "gemini-4-carbon": "frontier" });
  assert.equal(cards.errors.length, 1);
  assert.match(cards.errors[0], /gemini-4-hydrogen\.tier/);
  assert.equal(modelTier("gemini-4-neon-high"), "standard");
  assert.equal(parsePriceFile(fs.readFileSync(priceFile({ "x": { provider: "google", input: 1, output: 2, cache_read: 0.1, tier: "fast" } }), "utf8")).errors.length, 0, "rateCard ignores the tier field");

  // Problems are reported, never thrown, and leave no overrides behind.
  assert.deepEqual(loadTierOverrides(path.join(os.tmpdir(), "align-mc-no-such-dir", "prices.json")), { tiers: {}, errors: [] }, "no file, no overrides");
  assert.equal(modelTier("gemini-4-neon-high"), null);
  const bad = loadTierOverrides(priceFile("{ not json"));
  assert.deepEqual(bad.tiers, {});
  assert.match(bad.errors[0], /not valid JSON/);
  const notObject = loadTierOverrides(priceFile({ "$tiers": ["fast"] }));
  assert.match(notObject.errors[0], /"\$tiers" must be an object/);
  assert.deepEqual(loadTierOverrides(priceFile("[]")), { tiers: {}, errors: [] });
  const longName = loadTierOverrides(priceFile({ "$tiers": { ["m".repeat(201)]: "fast", "": "fast" } }));
  assert.deepEqual(longName.tiers, {});
  assert.equal(longName.errors.length, 2);
  // The name in an error is a short copy without control characters: a 1 MB key is reported, not echoed, and an escape
  // sequence or bidi override in a name never reaches the terminal or align-d's log.
  const hostile = loadTierOverrides(priceFile({ "$tiers": { ["k".repeat(1_000_000)]: "fast", "\u001b[2Jsyn\u202eevil": "huge" }, "\u001bcard": { tier: 3 } }));
  assert.equal(hostile.errors.length, 3, hostile.errors.join(" | ").slice(0, 500));
  for (const e of hostile.errors) {
    assert.ok(e.length <= 120, `${e.length} characters`);
    assert.doesNotMatch(e, /[\p{Cc}\p{Cf}]/u);
  }
  assert.ok(hostile.errors.some((e) => e.startsWith("$tiers.kkk") && e.includes("...: model name must be 1 to 200 characters")), hostile.errors.join(" | ").slice(0, 300));
  assert.ok(hostile.errors.includes('$tiers.[2Jsynevil: tier must be "frontier", "standard" or "fast"'), hostile.errors.join(" | "));
  assert.equal(plainConfigText(`x\u0007y${"z".repeat(500)}`).length, CONFIG_ERROR_MAX);
  assert.ok(plainConfigText(`x\u0007y${"z".repeat(500)}`).startsWith("x y"));
  const dir = tmpDir("align-mc-tiers-dir-");
  assert.match(loadTierOverrides(dir).errors[0], /could not read/, "a folder where the file should be");
  reset();
});

test("pricing stays exact match: tiers never price a model", () => {
  reset();
  setTierOverridesForTests({ "gpt-6.2-sol": "frontier" });
  assert.equal(priceRequest("custom-gpt-6-2-sol-high", counts).unpriced, "unknown_model");
  assert.equal(priceRequest("custom-gpt-6-2-sol-high", counts).est_list_usd_micros, null);
  assert.equal(priceRequest("gemini-4-neon-high", counts).unpriced, "unknown_model");
  assert.equal(priceRow("gpt-6.2-sol"), null);
  // A priced model is priced the same with or without tiers.
  const before = priceRequest("claude-opus-5-5", counts).est_list_usd_micros;
  setTierOverridesForTests({ "claude-opus-5-5": "fast" });
  assert.equal(priceRequest("claude-opus-5-5", counts).est_list_usd_micros, before);
  reset();
});
