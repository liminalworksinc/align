import { test } from "node:test";
import assert from "node:assert/strict";
import { put, tmpDb, T0, MIN } from "./helpers.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { brief } from "../../src/supervision/engine/brief.ts";

test("4 consecutive failures of the same command prefix mark the span as waste", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  const r: any[] = [];
  for (let i = 0; i < 4; i++) r.push(put(db, { at: T0 + (i + 1) * 1000, kind: "shell", target: `npm test -- --grep case${i}`, status: "error", exit_code: 1 }));
  assert.equal(r[2].spin, null);
  assert.equal(r[3].spin, '4 consecutive failures of "npm test"');
  const s = db.prepare("SELECT kind, is_waste, waste_reason, status FROM exec_spans").get() as any;
  assert.deepEqual({ ...s }, { kind: "spin_loop", is_waste: 1, waste_reason: '4 consecutive failures of "npm test"', status: "failing" });
});

test("failures of different commands, or a success in between, are not a spin", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "shell", target: "npm test", status: "error" });
  put(db, { at: T0 + 1, kind: "shell", target: "npm test", status: "error" });
  put(db, { at: T0 + 2, kind: "shell", target: "npm test", status: "ok" });
  put(db, { at: T0 + 3, kind: "shell", target: "npm test", status: "error" });
  put(db, { at: T0 + 4, kind: "shell", target: "cargo build", status: "error" });
  const r = put(db, { at: T0 + 5, kind: "shell", target: "npm test", status: "error" });
  assert.equal(r.spin, null);
  assert.equal(db.prepare("SELECT SUM(is_waste) AS w FROM exec_spans").get().w, 0);
});

test("5 edits to one file within 15 minutes with no passing test is a spin; a passing test clears it", () => {
  const { db } = tmpDb();
  let last: any;
  for (let i = 0; i < 5; i++) last = put(db, { at: T0 + i * 2 * MIN, session_id: "spin", kind: "file_edit", target: "/synthetic/repo/x.ts" });
  assert.match(last.spin, /^5 edits to \/synthetic\/repo\/x\.ts within 15m/);

  put(db, { at: T0, session_id: "ok", kind: "shell", target: "pytest", status: "ok" });
  for (let i = 0; i < 5; i++) last = put(db, { at: T0 + i * 2 * MIN, session_id: "ok", kind: "file_edit", target: "/synthetic/repo/y.ts" });
  assert.equal(last.spin, null);

  // Spread over more than 15 minutes: never 5 inside one window.
  for (let i = 0; i < 6; i++) last = put(db, { at: T0 + i * 4 * MIN, session_id: "slow", kind: "file_edit", target: "/synthetic/repo/z.ts" });
  assert.equal(last.spin, null);
});

test("waste_usd sums the priced cost of waste spans and is honest about unpriced requests", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 4; i++) put(db, { at: T0 + i * 1000, kind: "shell", target: "go test ./...", status: "error" });
  recordSpend(db, { request_key: "r1", ts: T0 + 500, session_id: "s1", harness: "synthetic-test", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 100_000, output_tokens: 10_000 });
  recordSpend(db, { request_key: "r2", ts: T0 + 1500, session_id: "s1", harness: "synthetic-test", provider: "anthropic", model: "synthetic-unknown-model", input_tokens: 5, output_tokens: 5 });
  // A span with spend that is not waste.
  put(db, { at: T0 + 20 * MIN, session_id: "s2", kind: "file_read" });
  recordSpend(db, { request_key: "r3", ts: T0 + 20 * MIN, session_id: "s2", harness: "synthetic-test", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 1000, output_tokens: 0 });

  const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + 30 * MIN) as any;
  // opus 5.5: 100k in * $4/MTok + 10k out * $20/MTok = $0.40 + $0.20
  assert.equal(b.summary.waste_usd, 0.6);
  assert.equal(b.summary.waste_spans, 1);
  assert.equal(b.summary.waste_unpriced_spans, 1);
  assert.match(b.summary.waste_note, /lower bound/);
  assert.equal(b.summary.spend.estimated_usd, 0.604);
  assert.equal(b.summary.spend.unpriced_requests, 1);
  assert.deepEqual(b.summary.spend.unpriced_tokens, { input: 5, output: 5, cache_read: 0, cache_write: 0 });
  const spin = b.attention.find((a: any) => a.type === "spin_loop");
  assert.ok(spin);
  assert.equal(spin.detail.pricing_basis, "unpriced");
});
