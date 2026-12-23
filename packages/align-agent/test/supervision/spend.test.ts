import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb, put, T0 } from "./helpers.ts";
import { pricedSource, priceSpend, recordSpend, repriceUnknown } from "../../src/supervision/spend/record.ts";

const base = { harness: "synthetic-test", provider: "anthropic", ts: T0 };

test("unknown models are unpriced with exact tokens, never $0", () => {
  const { db } = tmpDb();
  const r = recordSpend(db, { ...base, request_key: "k1", model: "synthetic-model-nobody-prices", input_tokens: 123, output_tokens: 45 });
  assert.equal(r.pricing_basis, "unpriced");
  assert.equal(r.cost_micros, null);
  assert.equal(r.unpriced_reason, "unknown_model");
  const row = db.prepare("SELECT * FROM spend_events WHERE request_key = 'k1'").get() as any;
  assert.equal(row.input_tokens, 123);
  assert.equal(row.cost_micros, null);
});

test("the schema refuses an unpriced row with a cost or without a reason", () => {
  const { db } = tmpDb();
  const ins = (cost: number | null, basis: string, reason: string | null) =>
    db.prepare("INSERT INTO spend_events (request_key, ts, harness, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason) VALUES (?,?,?,?,?,?,?,?,?)").run(String(Math.random()), T0, "h", "p", "m", "main", cost, basis, reason);
  assert.throws(() => ins(0, "unpriced", "unknown_model"));
  assert.throws(() => ins(null, "unpriced", null));
  assert.throws(() => ins(null, "estimated", null));
  ins(10, "estimated", null);
});

test("request_key dedupes, metered beats estimated, untyped Anthropic cache writes fail closed", () => {
  const { db } = tmpDb();
  const a = recordSpend(db, { ...base, request_key: "dup", model: "claude-sonnet-5-5", input_tokens: 1_000_000 });
  const b = recordSpend(db, { ...base, request_key: "dup", model: "claude-sonnet-5-5", input_tokens: 9 });
  assert.equal(a.inserted, true);
  assert.equal(b.inserted, false);
  assert.equal(a.cost_micros, 2_000_000);
  assert.equal(priceSpend({ ...base, request_key: "m", model: "anything", metered_cost_micros: 1234 }).pricing_basis, "metered");
  const u = priceSpend({ ...base, request_key: "u", model: "claude-opus-5-5", cache_write_unsplit: 10 });
  assert.deepEqual(u, { cost_micros: null, pricing_basis: "unpriced", unpriced_reason: "untyped_cache_write" });
});

test("a request stored before its model had a price is priced later at the speed it ran at", () => {
  const { db } = tmpDb();
  for (const [key, fast] of [["standard", undefined], ["fast", true], ["ultrafast", "ultrafast"], ["flex", "flex"]] as const) {
    recordSpend(db, { ...base, provider: "openai", request_key: key, model: "synthetic-model-nobody-prices", input_tokens: 100_000, source: pricedSource("codex:rollout", { fast }), fast });
  }
  db.prepare("UPDATE spend_events SET model = 'gpt-6-astra'").run();
  assert.equal(repriceUnknown(db, ["gpt-6-astra"]), 4);
  const cost = db.prepare("SELECT cost_micros FROM spend_events WHERE request_key = ?");
  assert.deepEqual(["standard", "fast", "ultrafast", "flex"].map((k) => (cost.get(k) as any).cost_micros), [1_000_000, 2_000_000, 6_000_000, 500_000]);
});

test("Gemini rows price with the long-context tier", () => {
  const g = { ...base, provider: "google", request_key: "g" };
  assert.equal(priceSpend({ ...g, model: "gemini-2.5-pro", input_tokens: 100_000, output_tokens: 1000 }).cost_micros, 125_000 + 10_000);
  assert.equal(priceSpend({ ...g, model: "gemini-2.5-pro", input_tokens: 300_000 }).cost_micros, 750_000);
  assert.equal(priceSpend({ ...g, model: "gemini-9-imaginary", input_tokens: 1 }).pricing_basis, "unpriced");
});

test("spend attaches to the span running at that time", () => {
  const { db } = tmpDb();
  const e = put(db, { at: T0 });
  const r = recordSpend(db, { ...base, request_key: "s", session_id: "s1", ts: T0 + 1000, model: "claude-opus-5-5", output_tokens: 1000 });
  assert.equal(r.span_id, e.span_id);
  const span = db.prepare("SELECT cost_micros, pricing_basis FROM exec_spans").get() as any;
  assert.deepEqual({ ...span }, { cost_micros: 20_000, pricing_basis: "estimated" });
});
