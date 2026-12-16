import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { DEFAULT_LIMITS, loadV3Config } from "../../src/supervision/v3/config.ts";
import { requestDecision } from "../../src/supervision/v3/rules.ts";
import { actualMicros, dailyLimitMicros, dayKey, keepSpend, keepStaleReservations, raiseDailyLimit, releaseSpend, reserveSpend,
  setDailyLimit, settleSpend, spentMicros, standingLimitMicros, worstCaseMicros } from "../../src/supervision/v3/spend.ts";
import { limitScope, raiseLimitStatement, standingLimitStatement } from "../../src/supervision/v3/statement.ts";
import { openV3Store, v3Tx } from "../../src/supervision/v3/store.ts";
import type { V3Db } from "../../src/supervision/v3/store.ts";
import type { SignedDecision, V3Config, V3Limits, V3Prices } from "../../src/supervision/v3/types.ts";
import { mustEnroll, softwareHelper } from "./v3-support/software-helper.ts";

// Local noon, so the day key is the same in every time zone the tests run in.
const noon = new Date(2026, 11, 4, 12, 0, 0).getTime();
const today = "2026-12-04";
const tomorrow = "2026-12-05";
const dayMs = 24 * 60 * 60_000;
const conversation = "c_conv-1";

function config(home: string, limits: Partial<V3Limits> = {}, prices: Partial<V3Prices> = {}): V3Config {
  return {
    home,
    destination: {
      provider: "openai", host: "api.openai.com", path: "/v1/responses", account: "test", model: "test-model", retention: "none",
    },
    limits: { ...DEFAULT_LIMITS, dailyMicros: 1_000, ...limits },
    prices: { inputPicoPerToken: 2_000_000, outputPicoPerToken: 10_000_000, assumed: false, ...prices },
    now: () => noon,
  };
}

function setup(t: TestContext, limits: Partial<V3Limits> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  const db = openV3Store(home);
  t.after(() => {
    try { db.close(); } catch { /* A test may have closed it. */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const cfg = config(home, limits);
  const reserve = (micros: number, now = noon): string => {
    const id = reserveSpend(db, cfg, conversation, micros, now);
    assert.equal(typeof id, "string", `expected a reservation for ${micros}`);
    return id as string;
  };
  return { home, db, cfg, reserve };
}

const rows = (db: V3Db) =>
  db.prepare("SELECT id, day, conversation_id, reserved_micros, settled_micros, state, ts FROM v3_spend ORDER BY rowid")
    .all().map(r => ({ ...r }));

/**
 * Enrolls a software approval key in this store and returns a function that approves a limit in the window: for one
 * day, or with `day` null for every day. What comes back is the decision the person signed for exactly that amount.
 */
async function approver(db: V3Db, cfg: V3Config): Promise<(day: string | null, micros: number) => Promise<SignedDecision>> {
  const helper = softwareHelper(() => noon);
  await mustEnroll(db, cfg, helper);
  return async (day, micros) => {
    const usd = (micros / 1_000_000).toFixed(6);
    const made = await requestDecision(db, cfg, helper, {
      kind: "raise_limit",
      statement: day === null ? standingLimitStatement({ currentUsd: "0.001", newUsd: usd })
        : raiseLimitStatement({ day, spentUsd: "0.001", currentUsd: "0.001", newUsd: usd }),
      scope: { what: limitScope({ day, micros }), item: null },
    });
    assert.equal(typeof made, "object", "the approval window was answered");
    if (typeof made === "string") throw new Error("unreachable");
    return made.signed;
  };
}
const dayRow = (db: V3Db, day: string) => ({ ...db.prepare("SELECT day, daily_micros, rule_id FROM v3_day_limits WHERE day = ?").get(day) });
const meta = (db: V3Db, key: string): string | undefined =>
  (db.prepare("SELECT value FROM v3_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
const setMeta = (db: V3Db, key: string, value: string): void => {
  db.prepare("INSERT INTO v3_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
};

test("costs are computed in picodollars and rounded up to the next micro-USD", () => {
  const cfg = config("/unused", {}, { inputPicoPerToken: 100_000, outputPicoPerToken: 500_000 });
  assert.equal(worstCaseMicros(cfg, 0, 0), 0);
  assert.equal(worstCaseMicros(cfg, 1, 0), 1);
  assert.equal(worstCaseMicros(cfg, 20, 0), 1);
  assert.equal(worstCaseMicros(cfg, 21, 0), 2);
  assert.equal(worstCaseMicros(cfg, 0, 1), 1);
  assert.equal(worstCaseMicros(cfg, 0, 2), 1);
  assert.equal(worstCaseMicros(cfg, 0, 3), 2);
  assert.equal(worstCaseMicros(cfg, 10, 1), 1);
  assert.equal(worstCaseMicros(cfg, 11, 1), 2);
  assert.equal(actualMicros(cfg, 1_000_000, 1_000_000), 600_000);
  assert.equal(actualMicros(cfg, 1_000_001, 1_000_000), 600_001);

  // The default request ceiling at the assumed price: 512 KiB in (2 bytes/token conservative bound), 8192 tokens out.
  const assumed = config("/unused", {}, { inputPicoPerToken: 30_000_000, outputPicoPerToken: 180_000_000 });
  assert.equal(worstCaseMicros(assumed, 512 * 1024, 8_192), 9_338_880);
  // Exact beyond the range where floating point multiplication stays exact.
  const odd = config("/unused", {}, { inputPicoPerToken: 1_000_001, outputPicoPerToken: 0 });
  assert.equal(actualMicros(odd, 9_007_199_254, 123), 9_007_208_262);
  // A fractional price is taken at the next whole picodollar.
  assert.equal(worstCaseMicros(config("/unused", {}, { inputPicoPerToken: 999_999.5, outputPicoPerToken: 0 }), 1, 0), 1);
  assert.equal(worstCaseMicros(config("/unused", {}, { inputPicoPerToken: 1_000_000.5, outputPicoPerToken: 0 }), 1, 0), 2);
});

test("a cost that cannot be computed is above every limit and cannot be reserved or settled", t => {
  const { db, cfg, reserve } = setup(t);
  const bad: [number, number][] = [[-1, 0], [0, -1], [1.5, 0], [0, Number.NaN], [Number.POSITIVE_INFINITY, 0],
    [Number.MAX_SAFE_INTEGER + 1, 0]];
  for (const [input, output] of bad) {
    assert.equal(worstCaseMicros(cfg, input, output), Number.POSITIVE_INFINITY, `${input},${output}`);
    assert.equal(actualMicros(cfg, input, output), Number.POSITIVE_INFINITY, `${input},${output}`);
  }
  const priced = (prices: Partial<V3Prices> | null) =>
    ({ ...cfg, prices: prices && { ...cfg.prices, ...prices } }) as V3Config;
  assert.equal(worstCaseMicros(priced({ inputPicoPerToken: Number.NaN }), 1, 1), Number.POSITIVE_INFINITY);
  assert.equal(worstCaseMicros(priced({ outputPicoPerToken: -1 }), 1, 1), Number.POSITIVE_INFINITY);
  assert.equal(worstCaseMicros(priced(null), 1, 1), Number.POSITIVE_INFINITY);
  assert.equal(worstCaseMicros(cfg, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), Number.POSITIVE_INFINITY);
  assert.equal(worstCaseMicros(cfg, "12" as unknown as number, 1), Number.POSITIVE_INFINITY);

  const unknown = worstCaseMicros(cfg, -1, 0);
  assert.equal(unknown > dailyLimitMicros(db, cfg, today), true);
  for (const micros of [unknown, Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.equal(reserveSpend(db, cfg, conversation, micros, noon), null, String(micros));
  }
  const id = reserve(600);
  for (const actual of [unknown, Number.NaN, -1, 1.5]) assert.equal(settleSpend(db, id, actual), false, String(actual));
  assert.equal(spentMicros(db, today), 600);
});

test("the day key is the local calendar day", () => {
  assert.equal(dayKey(noon), today);
  assert.equal(dayKey(new Date(2026, 11, 4, 0, 0, 0, 0).getTime()), today);
  assert.equal(dayKey(new Date(2026, 11, 4, 23, 59, 59, 999).getTime()), today);
  assert.equal(dayKey(new Date(2026, 11, 5, 0, 0, 0, 0).getTime()), tomorrow);
  assert.equal(dayKey(new Date(2027, 0, 9, 8, 0, 0).getTime()), "2027-01-09");
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1, "2026-12-04" as unknown as number]) {
    assert.equal(dayKey(value), "");
  }
});

test("reservations are admitted up to the limit and refused one past it", t => {
  const { db, cfg, reserve } = setup(t);
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(spentMicros(db, today), 0);
  const first = reserve(600);
  assert.match(first, /^s_[a-f0-9]{32}$/);
  assert.equal(reserveSpend(db, cfg, conversation, 401, noon), null);
  const second = reserve(400);
  assert.notEqual(second, first);
  assert.equal(spentMicros(db, today), 1_000);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  const common = { day: today, conversation_id: conversation, settled_micros: null, state: "reserved", ts: noon };
  assert.deepEqual(rows(db), [{ id: first, reserved_micros: 600, ...common }, { id: second, reserved_micros: 400, ...common }]);

  // Each local day has its own total.
  assert.equal(spentMicros(db, tomorrow), 0);
  reserve(1_000, noon + dayMs);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon + dayMs), null);
  assert.equal(spentMicros(db, tomorrow), 1_000);
  assert.equal(spentMicros(db, today), 1_000);

  assert.equal(reserveSpend(db, cfg, "bad id", 1, noon - dayMs), null);
  assert.equal(reserveSpend(db, cfg, conversation, 1, Number.NaN), null);
  const noLimit = { ...cfg, limits: { ...cfg.limits, dailyMicros: Number.NaN } };
  assert.equal(reserveSpend(db, noLimit, conversation, 1, noon - dayMs), null);
});

test("settling lowers the day's total to the actual cost", t => {
  const { db, cfg, reserve } = setup(t);
  const id = reserve(600);
  assert.equal(reserveSpend(db, cfg, conversation, 500, noon), null);
  assert.equal(settleSpend(db, id, 250), true);
  assert.equal(spentMicros(db, today), 250);
  assert.deepEqual(rows(db).map(r => [r.reserved_micros, r.settled_micros, r.state]), [[600, 250, "settled"]]);
  reserve(500);
  assert.equal(spentMicros(db, today), 750);

  // A reservation settles once.
  assert.equal(settleSpend(db, id, 0), false);
  assert.equal(keepSpend(db, id), false);
  assert.equal(releaseSpend(db, id), false);
  assert.equal(settleSpend(db, "s_unknown", 1), false);
  assert.equal(spentMicros(db, today), 750);

  // An actual above the reservation is recorded as it is.
  const { db: other, cfg: otherCfg, reserve: reserveOther } = setup(t);
  assert.equal(settleSpend(other, reserveOther(100), 2_500), true);
  assert.equal(spentMicros(other, today), 2_500);
  assert.equal(reserveSpend(other, otherCfg, conversation, 0, noon), null);
});

test("keeping leaves the reservation counted and releasing frees it", t => {
  const { db, cfg, reserve } = setup(t);
  const kept = reserve(600);
  assert.equal(keepSpend(db, kept), true);
  assert.equal(spentMicros(db, today), 600);
  assert.deepEqual(rows(db).map(r => [r.reserved_micros, r.settled_micros, r.state]), [[600, null, "kept"]]);
  assert.equal(keepSpend(db, kept), false);
  assert.equal(settleSpend(db, kept, 1), false);
  assert.equal(releaseSpend(db, kept), false);
  assert.equal(spentMicros(db, today), 600);

  const released = reserve(400);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  assert.equal(releaseSpend(db, released), true);
  assert.equal(spentMicros(db, today), 600);
  assert.equal(rows(db).length, 1);
  assert.equal(releaseSpend(db, released), false);
  assert.equal(keepSpend(db, "s_unknown"), false);
  reserve(400);
  assert.equal(spentMicros(db, today), 1_000);
});

test("a raised limit applies to that day only and never lowers", async t => {
  const { db, cfg, reserve } = setup(t);
  const approve = await approver(db, cfg);
  reserve(1_000);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);

  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", await approve(today, 5_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 5_000);
  assert.equal(dailyLimitMicros(db, cfg, tomorrow), 1_000);
  reserve(4_000);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  reserve(1_000, noon + dayMs);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon + dayMs), null);

  assert.equal(raiseDailyLimit(db, today, 3_000, "r_raise-2", await approve(today, 3_000)), false);
  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-2", await approve(today, 5_000)), false);
  assert.equal(dailyLimitMicros(db, cfg, today), 5_000);
  assert.deepEqual(dayRow(db, today), { day: today, daily_micros: 5_000, rule_id: "r_raise-1" });
  assert.equal(raiseDailyLimit(db, today, 8_000, "r_raise-3", await approve(today, 8_000)), true);
  assert.deepEqual(dayRow(db, today), { day: today, daily_micros: 8_000, rule_id: "r_raise-3" });
  assert.equal(dailyLimitMicros(db, cfg, today), 8_000);

  // A stored value below the configured limit never lowers the limit in effect.
  assert.equal(raiseDailyLimit(db, "2026-12-06", 10, "r_raise-4", await approve("2026-12-06", 10)), true);
  assert.equal(dailyLimitMicros(db, cfg, "2026-12-06"), 1_000);
  assert.equal(dailyLimitMicros(db, { ...cfg, limits: { ...cfg.limits, dailyMicros: 20_000 } }, today), 20_000);

  const good = await approve(today, 9_000);
  for (const [day, micros, rule] of [["12/04/2026", 9_000, "r_x"], [today, 0, "r_x"], [today, -5, "r_x"], [today, 9_000.5, "r_x"],
    [today, Number.POSITIVE_INFINITY, "r_x"], [today, 9_000, ""], [today, 9_000, "bad id"]] as [string, number, string][]) {
    assert.equal(raiseDailyLimit(db, day, micros, rule, good), false, `${day} ${micros} ${rule}`);
  }
  assert.equal(dailyLimitMicros(db, cfg, today), 8_000);
});

test("a one-day raise counts only with the decision the person signed for that day and that amount", async t => {
  const { db, cfg } = setup(t);
  const approve = await approver(db, cfg);
  const forFive = await approve(today, 5_000);

  // The decision has to be for exactly what is stored.
  assert.equal(raiseDailyLimit(db, today, 9_000, "r_raise-1", forFive), false, "a higher amount than was signed");
  assert.equal(raiseDailyLimit(db, tomorrow, 5_000, "r_raise-1", forFive), false, "another day");
  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", await approve(null, 5_000)), false, "a decision about the standing limit");
  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", { payload: forFive.payload, signature: "AAAA" }), false, "a bad signature");
  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", undefined as unknown as SignedDecision), false, "no decision");
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM v3_day_limits").get()!.n, 0);

  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", forFive), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 5_000);

  // Another process that can write the store raises the number. The signature is for 5000, so the raise stops counting.
  db.prepare("UPDATE v3_day_limits SET daily_micros = 900000000 WHERE day = ?").run(today);
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(reserveSpend(db, cfg, conversation, 1_001, noon), null);
  db.prepare("UPDATE v3_day_limits SET daily_micros = 5000 WHERE day = ?").run(today);
  assert.equal(dailyLimitMicros(db, cfg, today), 5_000);

  // The same decision moved to another day, and a row written with no decision at all, raise nothing.
  db.prepare(`INSERT INTO v3_day_limits(day, daily_micros, rule_id, decision_payload, decision_signature)
    SELECT ?, daily_micros, rule_id, decision_payload, decision_signature FROM v3_day_limits WHERE day = ?`).run(tomorrow, today);
  assert.equal(dailyLimitMicros(db, cfg, tomorrow), 1_000);
  db.prepare("INSERT INTO v3_day_limits(day, daily_micros, rule_id) VALUES ('2026-12-06', 900000000, 'r_none')").run();
  assert.equal(dailyLimitMicros(db, cfg, "2026-12-06"), 1_000);

  // Replacing the approval key ends every raise the old key signed.
  await mustEnroll(db, cfg, softwareHelper(() => noon));
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
});

test("a raise replaces a stored one-day raise that no longer verifies, even a larger one", async t => {
  const { db, cfg } = setup(t);
  const approve = await approver(db, cfg);
  assert.equal(raiseDailyLimit(db, today, 20_000, "r_raise-1", await approve(today, 20_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 20_000);

  // A new approval key ends the old raise. The next raise, signed with the new key, is for less than the old number.
  const again = await approver(db, cfg);
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(raiseDailyLimit(db, today, 10_000, "r_raise-2", await again(today, 10_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 10_000);
  assert.deepEqual(dayRow(db, today), { day: today, daily_micros: 10_000, rule_id: "r_raise-2" });
  assert.equal(typeof reserveSpend(db, cfg, conversation, 6_000, noon), "string");

  // A row from before decisions were stored, with no decision, is replaced the same way.
  db.prepare("INSERT INTO v3_day_limits(day, daily_micros, rule_id) VALUES (?, 900000000, 'r_none')").run(tomorrow);
  assert.equal(raiseDailyLimit(db, tomorrow, 5_000, "r_raise-3", await again(tomorrow, 5_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, tomorrow), 5_000);
  // A raise that still verifies is never lowered.
  assert.equal(raiseDailyLimit(db, tomorrow, 4_000, "r_raise-4", await again(tomorrow, 4_000)), false);
  assert.equal(dailyLimitMicros(db, cfg, tomorrow), 5_000);
});

test("the standing limit goes down without a signature and up only with one", async t => {
  const { db, cfg, reserve } = setup(t);
  const approve = await approver(db, cfg);
  assert.equal(standingLimitMicros(db, cfg), 1_000);

  // Lower: no window.
  assert.equal(setDailyLimit(db, cfg, 400), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 400);
  reserve(400);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  // Up again takes the window, also back to where it started.
  assert.equal(setDailyLimit(db, cfg, 1_000), false);
  assert.equal(setDailyLimit(db, cfg, 401), false);
  assert.equal(dailyLimitMicros(db, cfg, today), 400);
  assert.equal(setDailyLimit(db, cfg, 400), true, "the same amount is not a raise");
  assert.equal(setDailyLimit(db, cfg, 1_000, await approve(null, 1_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(JSON.parse(meta(db, "daily_micros_decision")!).micros, 1_000);

  // Higher than the unsigned limit: refused without the decision, and a stored number alone raises nothing.
  assert.equal(setDailyLimit(db, cfg, 3_000), false);
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  setMeta(db, "daily_micros", "900000000");
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000, "a number written into the store is not a signature");
  assert.equal(standingLimitMicros(db, cfg), 1_000);
  assert.equal(reserveSpend(db, cfg, conversation, 601, noon), null);
  setMeta(db, "daily_micros", "1000");

  // A decision for another amount, or for one day, does not cover it.
  const forThree = await approve(null, 3_000);
  assert.equal(setDailyLimit(db, cfg, 4_000, forThree), false, "a higher amount than was signed");
  assert.equal(setDailyLimit(db, cfg, 3_000, await approve(today, 3_000)), false, "a one-day decision");
  assert.equal(setDailyLimit(db, cfg, 3_000, { payload: forThree.payload, signature: "AAAA" }), false, "a bad signature");
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
  assert.equal(JSON.parse(meta(db, "daily_micros_decision")!).micros, 1_000, "a refused decision replaced nothing");

  // The signed amount.
  assert.equal(setDailyLimit(db, cfg, 3_000, forThree), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);
  assert.equal(dailyLimitMicros(db, cfg, tomorrow), 3_000, "a standing limit applies every day");
  assert.deepEqual(JSON.parse(meta(db, "daily_micros_decision")!), { micros: 3_000, payload: forThree.payload, signature: forThree.signature });

  // The stored number can be pushed up, and the limit in effect stays at what was signed. The kept decision cannot be
  // edited to say more: its amount is part of what the signature covers.
  setMeta(db, "daily_micros", "900000000");
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);
  setMeta(db, "daily_micros_decision", JSON.stringify({ micros: 900_000_000, payload: forThree.payload, signature: forThree.signature }));
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000, "an edited amount is not covered, so only the unsigned limit is left");
  setMeta(db, "daily_micros_decision", JSON.stringify({ micros: 3_000, payload: forThree.payload, signature: forThree.signature }));
  setMeta(db, "daily_micros", "3000");
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);

  // Lowering needs no window. Above the unsigned limit the earlier approval stays, because it is what covers the
  // lower amount. Going up again takes the window, also to an amount that was approved before.
  assert.equal(setDailyLimit(db, cfg, 2_000), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 2_000);
  assert.equal(JSON.parse(meta(db, "daily_micros_decision")!).micros, 3_000);
  assert.equal(setDailyLimit(db, cfg, 3_000), false, "up again, with no decision");
  assert.equal(setDailyLimit(db, cfg, 2_500, forThree), false, "the earlier decision is for another amount");
  assert.equal(dailyLimitMicros(db, cfg, today), 2_000);
  assert.equal(setDailyLimit(db, cfg, 2_500, await approve(null, 2_500)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 2_500);
  assert.equal(JSON.parse(meta(db, "daily_micros_decision")!).micros, 2_500, "the newest approval replaces the one kept before");
  setMeta(db, "daily_micros", "3000");
  assert.equal(dailyLimitMicros(db, cfg, today), 2_500, "a stored number past the newest approval counts only up to it");
  // The stated limit of this design: a decision the person did sign keeps verifying, so a process that can write
  // Align's own files could put an amount they approved earlier back in place. It can never go past what they signed.
  setMeta(db, "daily_micros_decision", JSON.stringify({ micros: 3_000, payload: forThree.payload, signature: forThree.signature }));
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);
  setMeta(db, "daily_micros", "3001");
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);
  // Back within the unsigned range the kept approval is dropped.
  assert.equal(setDailyLimit(db, cfg, 900), true);
  assert.equal(meta(db, "daily_micros_decision"), undefined);
  assert.equal(setDailyLimit(db, cfg, 3_000), false, "the earlier approval is gone, and this takes the window");
  assert.equal(dailyLimitMicros(db, cfg, today), 900);

  // A one-day raise above a new standing limit ends with it.
  assert.equal(raiseDailyLimit(db, today, 5_000, "r_raise-1", await approve(today, 5_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 5_000);
  assert.equal(setDailyLimit(db, cfg, 700), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 700);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM v3_day_limits").get()!.n, 0);

  // A stored value nobody can read stops spending. It never falls back to a higher limit.
  setMeta(db, "daily_micros", "plenty");
  assert.equal(dailyLimitMicros(db, cfg, today), 0);
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(setDailyLimit(db, cfg, bad), false, String(bad));
  assert.equal(setDailyLimit(db, cfg, 500), false, "with no readable limit nothing is a lowering");
  assert.equal(setDailyLimit(db, cfg, 500, await approve(null, 500)), true, "a signed amount repairs it");
  assert.equal(dailyLimitMicros(db, cfg, today), 500);

  // Replacing the approval key ends a standing limit the old key signed.
  setMeta(db, "daily_micros", "1000");
  assert.equal(setDailyLimit(db, cfg, 3_000, await approve(null, 3_000)), true);
  assert.equal(dailyLimitMicros(db, cfg, today), 3_000);
  await mustEnroll(db, cfg, softwareHelper(() => noon));
  assert.equal(dailyLimitMicros(db, cfg, today), 1_000);
});

test("the environment and the settings file can lower the daily limit and never raise it", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "v3-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ALIGN_HOME: root, ...more });
  const limit = (more: Record<string, string> = {}): number => loadV3Config(env(more), () => noon).limits.dailyMicros;
  assert.equal(limit(), DEFAULT_LIMITS.dailyMicros);
  assert.equal(limit({ ALIGN_OPENAI_MAX_USD_PER_DAY: "1.25" }), 1_250_000);
  assert.equal(limit({ ALIGN_OPENAI_MAX_USD_PER_DAY: "1000" }), DEFAULT_LIMITS.dailyMicros, "a higher amount in the environment is not a signature");
  assert.equal(limit({ ALIGN_OPENAI_MAX_USD_PER_DAY: "nonsense" }), DEFAULT_LIMITS.dailyMicros);

  fs.mkdirSync(path.join(root, "v3"), { recursive: true });
  const settings = path.join(root, "v3", "config.json");
  fs.writeFileSync(settings, JSON.stringify({ dailyMicros: 900_000_000 }));
  assert.equal(limit(), DEFAULT_LIMITS.dailyMicros, "a higher amount in the settings file is not a signature");
  fs.writeFileSync(settings, JSON.stringify({ dailyMicros: 2_000_000 }));
  assert.equal(limit(), 2_000_000);
  assert.equal(limit({ ALIGN_OPENAI_MAX_USD_PER_DAY: "0.5" }), 500_000, "the environment is read first");
});

test("reservations left by a crash become kept and still count", t => {
  const { db, cfg, reserve } = setup(t, { dailyMicros: 10_000 });
  const settled = reserve(300);
  assert.equal(settleSpend(db, settled, 100), true);
  reserve(400);
  reserve(500);
  reserve(700, noon - dayMs);
  assert.equal(spentMicros(db, today), 1_000);

  assert.equal(keepStaleReservations(db), 3);
  assert.deepEqual(rows(db).map(r => [r.reserved_micros, r.settled_micros, r.state]),
    [[300, 100, "settled"], [400, null, "kept"], [500, null, "kept"], [700, null, "kept"]]);
  assert.equal(spentMicros(db, today), 1_000);
  assert.equal(spentMicros(db, dayKey(noon - dayMs)), 700);
  assert.equal(keepStaleReservations(db), 0);
  assert.equal(reserveSpend(db, cfg, conversation, 9_001, noon), null);
});

test("two handles cannot both pass the limit", t => {
  const { home, db: a, cfg } = setup(t);
  const b = new DatabaseSync(path.join(home, "state.db"), { timeout: 25 });
  t.after(() => b.close());

  assert.ok(reserveSpend(a, cfg, conversation, 600, noon));
  assert.equal(reserveSpend(b, cfg, conversation, 600, noon), null);

  // While one handle is inside its reserve transaction the other is refused, even for an amount that would fit.
  a.exec("BEGIN IMMEDIATE");
  const inside = reserveSpend(a, cfg, conversation, 400, noon);
  assert.ok(inside);
  assert.equal(reserveSpend(b, cfg, conversation, 400, noon), null);
  assert.equal(reserveSpend(b, cfg, conversation, 1, noon), null);
  a.exec("COMMIT");
  assert.equal(reserveSpend(b, cfg, conversation, 1, noon), null);
  assert.equal(spentMicros(b, today), 1_000);
  assert.equal(releaseSpend(b, inside as string), true);
  assert.ok(reserveSpend(b, cfg, conversation, 400, noon));
  assert.equal(reserveSpend(a, cfg, conversation, 1, noon), null);
  assert.equal(spentMicros(a, today), 1_000);
});

test("threads racing on separate connections never reserve past the limit", { timeout: 60_000 }, async t => {
  const { home, db, cfg } = setup(t, { dailyMicros: 10_000 });
  const racer = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    import(workerData.module).then(({ reserveSpend }) => {
      const db = new DatabaseSync(workerData.file, { timeout: 10000 });
      const gate = new Int32Array(workerData.gate);
      parentPort.postMessage("ready");
      Atomics.wait(gate, 0, 0);
      let admitted = 0;
      for (let i = 0; i < workerData.attempts; i++) {
        if (reserveSpend(db, { ...workerData.cfg, now: () => workerData.now }, "c_conv-1", 300, workerData.now)) admitted++;
      }
      db.close();
      parentPort.postMessage(admitted);
    });`;
  const gate = new SharedArrayBuffer(4);
  const { now: _clock, ...plain } = cfg;
  const workerData = {
    module: new URL("../../src/supervision/v3/spend.ts", import.meta.url).href, file: path.join(home, "state.db"), gate,
    cfg: plain, now: noon, attempts: 20,
  };
  let ready = 0;
  const admitted = await Promise.all(Array.from({ length: 4 }, () => new Promise<number>((resolve, reject) => {
    const worker = new Worker(racer, { eval: true, workerData });
    t.after(() => worker.terminate());
    worker.on("error", reject);
    worker.on("message", (message: "ready" | number) => {
      if (message !== "ready") return resolve(message);
      if (++ready === 4) {
        Atomics.store(new Int32Array(gate), 0, 1);
        Atomics.notify(new Int32Array(gate), 0);
      }
    });
  })));
  // 10000 admits 33 reservations of 300. The 34th would pass the limit.
  assert.equal(admitted.reduce((sum, n) => sum + n, 0), 33);
  assert.equal(spentMicros(db, today), 9_900);
});

test("a caller's transaction that rolls back takes its reservation with it", t => {
  const { db, cfg } = setup(t);
  const seen: (string | null)[] = [];
  assert.equal(v3Tx(db, () => {
    seen.push(reserveSpend(db, cfg, conversation, 600, noon), reserveSpend(db, cfg, conversation, 600, noon));
    throw new Error("the caller's work failed");
  }, "rolled back"), "rolled back");
  assert.equal(typeof seen[0], "string");
  assert.equal(seen[1], null);
  assert.equal(spentMicros(db, today), 0);
});

test("a failing database refuses", t => {
  const { db, cfg, reserve } = setup(t);
  const id = reserve(100);
  db.close();
  assert.equal(reserveSpend(db, cfg, conversation, 1, noon), null);
  assert.equal(spentMicros(db, today), Number.POSITIVE_INFINITY);
  assert.equal(dailyLimitMicros(db, cfg, today), 0);
  assert.equal(settleSpend(db, id, 1), false);
  assert.equal(keepSpend(db, id), false);
  assert.equal(releaseSpend(db, id), false);
  assert.equal(raiseDailyLimit(db, today, 9_000, "r_x", { payload: "{}", signature: "AAAA" }), false);
  assert.equal(setDailyLimit(db, cfg, 500), false);
  assert.equal(standingLimitMicros(db, cfg), 0);
  assert.equal(keepStaleReservations(db), -1);
  assert.equal(spentMicros(db, "not a day"), Number.POSITIVE_INFINITY);
});
