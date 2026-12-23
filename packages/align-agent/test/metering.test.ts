// Goldens for the metering plane: transcript and rollout parsing, prices, keys, epochs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { applyEvents, basisFor, ensureSession, epochFor, recordRootTurn, repriceRequests } from "../src/ledger.ts";
import { deviceSecret, repoKey, requestKey, sessionKey } from "../src/keys.ts";
import { layout, localId } from "../src/shared/layout.ts";
import { parsePriceFile, picoToMicros, PRICE_TABLE_VERSION, priceRequest, priceRow, type Fast } from "../src/spend/prices.ts";
import { tailFile } from "../src/tailer.ts";
import { promoteSettled } from "../src/sync.ts";
import {
  appendLines,
  claudeAssistant,
  claudeUser,
  codexMeta,
  codexTaskStarted,
  codexTokenCount,
  codexTur,
  codexTurnContext,
  ctxFor,
  makeEnv,
  rows,
  runCli,
  tok,
  usage,
  writeLines,
} from "./helpers.ts";

const envs: { cleanup: () => void }[] = [];
after(() => envs.forEach((e) => e.cleanup()));
function sandbox() {
  const t = makeEnv();
  envs.push(t);
  return { t, ctx: ctxFor(t) };
}

const SID = "11111111-2222-3333-4444-555555555555";

describe("claude transcript", () => {
  test("content-block lines of one request count once; finalized row wins; unfinalized kept local", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "-tmp-synthetic", `${SID}.jsonl`);
    writeLines(file, [
      claudeUser(SID, "p1", "2026-10-22T10:00:00.000Z"),
      claudeAssistant(SID, "req_A", "2026-10-22T10:00:01.000Z", usage(10, 1, 100, 20, 0), { stop: null }),
      claudeAssistant(SID, "req_A", "2026-10-22T10:00:02.000Z", usage(10, 50, 100, 20, 0), { stop: "tool_use" }),
      claudeAssistant(SID, "req_A", "2026-10-22T10:00:03.000Z", usage(10, 2, 100, 20, 0), { stop: null }),
      claudeAssistant(SID, "req_B", "2026-10-22T10:00:04.000Z", usage(5, 3, 0, 0, 0), { stop: null }),
    ]);
    tailFile(ctx, file, "claude-code");
    const r = rows(ctx);
    assert.equal(r.length, 2);
    const a = r.find((x) => x.request_key === requestKey(ctx.secret, "anthropic", "req_A"));
    assert.equal(a.output, 50, "finalized row wins over later unfinalized copies");
    assert.equal(a.finalized, 1);
    assert.equal(a.cache_write_5m, 20);
    assert.equal(a.root_turn, "p1");
    const b = r.find((x) => x.request_key === requestKey(ctx.secret, "anthropic", "req_B"));
    assert.equal(b.finalized, 0, "unfinalized request kept locally");
    assert.equal(rows(ctx, "SELECT * FROM root_turns").length, 1);
  });

  test("an unfinalized row is billed from its last copy once it has been idle for the settle window", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", SID, "subagents", "agent-z.jsonl");
    writeLines(file, [
      claudeAssistant(SID, "req_Z", "2026-10-22T10:00:01.000Z", usage(10, 1), { stop: null, sidechain: true }),
      claudeAssistant(SID, "req_Z", "2026-10-22T10:00:02.000Z", usage(10, 7), { stop: null, sidechain: true }),
    ]);
    tailFile(ctx, file, "claude-code");
    assert.equal(promoteSettled(ctx), 0, "fresh rows stay unfinalized");
    assert.equal(promoteSettled({ ...ctx, env: { ...ctx.env, ALIGN_UNFINALIZED_SETTLE_MS: "-1000" } }), 1);
    const [r] = rows(ctx);
    assert.equal(r.finalized, 1);
    assert.equal(r.output, 7, "last copy seen");
  });

  test("split lines across passes, last line without newline, malformed line", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "-tmp-synthetic", `${SID}.jsonl`);
    const l1 = JSON.stringify(claudeUser(SID, "p1", "2026-10-22T10:00:00.000Z"));
    const l2 = JSON.stringify(claudeAssistant(SID, "req_A", "2026-10-22T10:00:01.000Z", usage(10, 5)));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${l1}\n{not json "usage"\n${l2.slice(0, 40)}`);
    tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 0, "partial line waits");
    fs.appendFileSync(file, l2.slice(40));
    tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 1, "complete JSON without newline is read");
    const off1 = (ctx.db.prepare("SELECT offset FROM files").get() as any).offset;
    fs.appendFileSync(file, "\n");
    tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 1, "re-reading the same line does not double count");
    assert.ok((ctx.db.prepare("SELECT offset FROM files").get() as any).offset > off1);
    assert.equal((ctx.db.prepare("SELECT n FROM gaps WHERE reason='malformed_line'").get() as any).n, 1);
  });

  test("conflicting finalized rows keep the first and are counted", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    writeLines(file, [
      claudeAssistant(SID, "req_C", "2026-10-22T10:00:01.000Z", usage(10, 5)),
      claudeAssistant(SID, "req_C", "2026-10-22T10:00:02.000Z", usage(10, 9)),
    ]);
    tailFile(ctx, file, "claude-code");
    const [r] = rows(ctx);
    assert.equal(r.output, 5);
    assert.equal(r.conflict, 1);
  });

  test("subagent transcripts fold into the parent session and add no root turns", () => {
    const { t, ctx } = sandbox();
    const main = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    const sub = path.join(t.claudeDir, "projects", "p", SID, "subagents", "agent-abc.jsonl");
    writeLines(main, [claudeUser(SID, "p1", "2026-10-22T10:00:00.000Z"), claudeAssistant(SID, "req_M", "2026-10-22T10:00:01.000Z", usage(1, 1))]);
    writeLines(sub, [
      claudeUser("other-id", "p-sub", "2026-10-22T10:00:02.000Z", { isSidechain: true }),
      claudeAssistant("other-id", "req_S", "2026-10-22T10:00:03.000Z", usage(2, 2), { sidechain: true }),
    ]);
    tailFile(ctx, main, "claude-code");
    tailFile(ctx, sub, "claude-code");
    const r = rows(ctx);
    assert.equal(r.length, 2);
    assert.ok(r.every((x) => x.local_id === localId("claude-code", SID)));
    assert.equal(r.find((x) => x.query_source === "subagent").input, 2);
    assert.equal(rows(ctx, "SELECT * FROM root_turns").length, 1);
  });

  test("5m/1h split priced; untyped cache-write total stays unpriced", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    const untyped = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 500 };
    writeLines(file, [
      claudeAssistant(SID, "req_T", "2026-10-22T10:00:01.000Z", usage(1000, 1000, 1000, 1000, 1000)),
      claudeAssistant(SID, "req_U", "2026-10-22T10:00:02.000Z", untyped),
      claudeAssistant(SID, "req_X", "2026-10-22T10:00:03.000Z", usage(1, 1), { model: "claude-unknown-9" }),
      claudeAssistant(SID, "req_Y", "2026-10-22T10:00:04.000Z", { input_tokens: -1, output_tokens: 2 }),
    ]);
    tailFile(ctx, file, "claude-code");
    const by = (id: string) => rows(ctx).find((x) => x.request_key === requestKey(ctx.secret, "anthropic", id));
    // opus-5-5: in 4, out 20, cache read 0.2, 5m 5, 1h 8 ($/MTok) => 1000 tokens each = (4+20+0.2+5+8)/1000 $ = 0.0372 $
    assert.equal(by("req_T").est_list_usd_micros, 37_200);
    assert.equal(by("req_T").unpriced, null);
    assert.equal(by("req_U").cache_write_unsplit, 500);
    assert.equal(by("req_U").unpriced, "untyped_cache_write");
    assert.equal(by("req_X").unpriced, "unknown_model");
    assert.equal(by("req_Y").unpriced, "invalid_counters");
    assert.equal(by("req_T").price_table_version, PRICE_TABLE_VERSION);
  });

  test("rewrite and truncate are detected and re-read without double counting", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    writeLines(file, [claudeAssistant(SID, "req_1", "2026-10-22T10:00:01.000Z", usage(1, 1)), claudeAssistant(SID, "req_2", "2026-10-22T10:00:02.000Z", usage(2, 2))]);
    tailFile(ctx, file, "claude-code");
    writeLines(file, [claudeAssistant(SID, "req_9", "2026-10-22T10:00:09.000Z", usage(9, 9))]);
    const r = tailFile(ctx, file, "claude-code");
    assert.equal(r.rewrite, true);
    assert.equal(rows(ctx).length, 3);
    writeLines(file, [claudeAssistant(SID, "req_9", "2026-10-22T10:00:09.000Z", usage(9, 9)), claudeAssistant(SID, "req_10", "2026-10-22T10:00:10.000Z", usage(1, 1))]);
    tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 4);
    assert.equal((ctx.db.prepare("SELECT rewrites FROM files").get() as any).rewrites, 1);
  });
});

describe("codex rollout", () => {
  const T = "01a1-thread-main";
  test("token_usage_record and token_count for the same response count once", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.codexHome, "sessions", "2026", "10", "20", `rollout-2026-10-20T10-00-00-${T}.jsonl`);
    writeLines(file, [
      codexMeta(T, T),
      codexTaskStarted("turn1"),
      codexTurnContext("turn1", "gpt-6.1-sol"),
      codexTur("resp_1", T, T, "turn1", tok(1000, 400, 100)),
      codexTokenCount(tok(1000, 400, 100), tok(1000, 400, 100)),
      codexTur("resp_2", T, T, "turn1", tok(2000, 1500, 50)),
      codexTokenCount(tok(3000, 1900, 150), tok(2000, 1500, 50)),
      codexTokenCount(tok(3000, 1900, 150), tok(2000, 1500, 50)),
    ]);
    tailFile(ctx, file, "codex");
    const r = rows(ctx);
    assert.equal(r.length, 2);
    const one = r.find((x) => x.request_key === requestKey(ctx.secret, "openai", "resp:resp_1"));
    assert.equal(one.input, 600, "fresh input excludes cached");
    assert.equal(one.cache_read, 400);
    assert.equal(one.root_turn, "turn1");
    // gpt-6.1-sol: 2/MTok in, 10 out, 0.1 cached => 600*2 + 100*10 + 400*0.1 = 1200+1000+40 = 2240 micro-USD/1e6 tokens
    assert.equal(one.est_list_usd_micros, 2240 / 1);
    assert.equal(rows(ctx, "SELECT * FROM root_turns").length, 1);
  });

  test("legacy token_count path: repeats dropped, cumulative regression rejected", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.codexHome, "sessions", "2026", "10", "20", `rollout-x-${T}.jsonl`);
    writeLines(file, [
      codexMeta(T, T),
      codexTurnContext("turn1", "gpt-5"),
      codexTokenCount(tok(100, 0, 10), tok(100, 0, 10)),
      codexTokenCount(tok(100, 0, 10), tok(100, 0, 10)),
      codexTokenCount(tok(250, 50, 30), tok(150, 50, 20)),
      codexTokenCount(tok(200, 50, 30), tok(10, 0, 1)),
      codexTokenCount(tok(260, 50, 31), null),
    ]);
    tailFile(ctx, file, "codex");
    const r = rows(ctx, "SELECT * FROM requests ORDER BY input, cache_read");
    assert.equal(r.length, 3, "repeat and regression dropped; the row after a regression counts its delta from the new baseline");
    assert.deepEqual(
      r.map((x) => [x.input, x.cache_read, x.output]),
      [
        [60, 0, 1],
        [100, 0, 10],
        [100, 50, 20],
      ],
    );
    assert.equal((ctx.db.prepare("SELECT n FROM gaps WHERE reason='cumulative_regression'").get() as any).n, 1);
  });

  test("token_count rows are retracted once token_usage_record appears in the same rollout", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.codexHome, "sessions", "r", `rollout-y-${T}.jsonl`);
    writeLines(file, [codexMeta(T, T), codexTurnContext("turn1", "gpt-5"), codexTokenCount(tok(100, 0, 10), tok(100, 0, 10))]);
    tailFile(ctx, file, "codex");
    assert.equal(rows(ctx).length, 1);
    appendLines(file, [codexTur("resp_1", T, T, "turn1", tok(100, 0, 10)), codexTokenCount(tok(100, 0, 10), tok(100, 0, 10))]);
    tailFile(ctx, file, "codex");
    const r = rows(ctx);
    assert.equal(r.length, 1);
    assert.equal(r[0].request_key, requestKey(ctx.secret, "openai", "resp:resp_1"));
  });

  test("subagent and guardian_review threads fold into the parent; auto-review unpriced; model switch", () => {
    const { t, ctx } = sandbox();
    const dir = path.join(t.codexHome, "sessions", "2026", "10", "20");
    const main = path.join(dir, `rollout-a-${T}.jsonl`);
    const sub = path.join(dir, "rollout-b-sub.jsonl");
    const guard = path.join(dir, "rollout-c-guard.jsonl");
    writeLines(main, [
      codexMeta(T, T),
      codexTurnContext("turn1", "gpt-6.1-sol"),
      codexTur("resp_m1", T, T, "turn1", tok(100, 0, 10)),
      codexTurnContext("turn2", "gpt-6-astra", "2026-10-20T10:05:00.000Z"),
      codexTur("resp_m2", T, T, "turn2", tok(100, 0, 10), "2026-10-20T10:05:01.000Z"),
    ]);
    writeLines(sub, [
      codexMeta("sub-thread", T, { parent: T, threadSource: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: T, depth: 1 } } } }),
      codexTurnContext("turn1", "gpt-6-astra"),
      codexTur("resp_s1", "sub-thread", T, "turn1", tok(50, 0, 5)),
    ]);
    writeLines(guard, [
      codexMeta("guard-thread", "guard-thread", { parent: T, threadSource: "guardian_review", source: { subagent: { other: "guardian" } } }),
      codexTurnContext("g1", "codex-auto-review"),
      codexTur("resp_g1", "guard-thread", "guard-thread", "g1", tok(40000, 0, 100)),
    ]);
    for (const f of [main, sub, guard]) tailFile(ctx, f, "codex");
    const r = rows(ctx);
    assert.equal(r.length, 4);
    assert.ok(r.every((x) => x.local_id === localId("codex", T)), "all fold into the root session");
    const m1 = r.find((x) => x.request_key === requestKey(ctx.secret, "openai", "resp:resp_m1"));
    const m2 = r.find((x) => x.request_key === requestKey(ctx.secret, "openai", "resp:resp_m2"));
    assert.equal(m1.model, "gpt-6.1-sol");
    assert.equal(m2.model, "gpt-6-astra");
    const s1 = r.find((x) => x.request_key === requestKey(ctx.secret, "openai", "resp:resp_s1"));
    assert.equal(s1.query_source, "subagent");
    const g = r.find((x) => x.request_key === requestKey(ctx.secret, "openai", "resp:resp_g1"));
    assert.equal(g.query_source, "auxiliary");
    assert.equal(g.unpriced, "auto_review_unpriced");
    assert.equal(g.est_list_usd_micros, null);
  });

  test("a Codex request is priced at the speed its log names, and at the standard price where the model has none for that speed", () => {
    const { t, ctx } = sandbox();
    const at = "2026-12-22T10:00:00.000Z";
    const speed = (service_tier?: string, thread_id = T) => ({ timestamp: at, type: "event_msg", payload: { type: "thread_settings_applied", thread_id, thread_settings: { model: "gpt-6.2-sol", model_provider_id: "openai", service_tier } } });
    const ask = (id: string) => codexTur(id, T, T, "turn1", tok(100_000, 0, 10_000), at);
    const file = path.join(t.codexHome, "sessions", "2026", "12", "22", `rollout-z-${T}.jsonl`);
    writeLines(file, [
      codexMeta(T, T),
      codexTurnContext("turn1", "gpt-6.2-sol", at),
      ask("resp_1"),
      ...[speed("priority"), ask("resp_2"), speed("ultrafast"), ask("resp_3")],
      ...[speed("default", "another-thread"), ask("resp_4"), speed(), ask("resp_5")],
      codexTurnContext("turn2", "gpt-6.1-terra", at),
      ...[speed("flex"), ask("resp_6"), speed("ultrafast"), ask("resp_7")],
    ]);
    tailFile(ctx, file, "codex");
    const cost = (id: string) => rows(ctx).find((x) => x.request_key === requestKey(ctx.secret, "openai", `resp:${id}`))?.est_list_usd_micros;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => cost(`resp_${n}`)), [300_000, 600_000, 900_000, 900_000, 300_000, 75_000, 150_000]);
  });

  test("a request whose model gets a price later is priced at the speed it ran at", () => {
    const { t, ctx } = sandbox();
    const at = "2026-12-22T10:00:00.000Z";
    const file = path.join(t.codexHome, "sessions", "2026", "12", "22", `rollout-s-${T}.jsonl`);
    writeLines(file, [
      codexMeta(T, T),
      codexTurnContext("turn1", "gpt-6-astra", at),
      ...["default", "priority", "ultrafast", "flex"].flatMap((service_tier) => [
        { timestamp: at, type: "event_msg", payload: { type: "thread_settings_applied", thread_id: T, thread_settings: { model: "gpt-6-astra", service_tier } } },
        codexTur(service_tier, T, T, "turn1", tok(100_000, 0, 10_000), at),
      ]),
    ]);
    tailFile(ctx, file, "codex");
    ctx.db.prepare("UPDATE requests SET est_list_usd_micros=NULL, unpriced='unknown_model', price_table_version='older'").run();
    assert.equal(repriceRequests(ctx), 4);
    const cost = (id: string) => rows(ctx).find((x) => x.request_key === requestKey(ctx.secret, "openai", `resp:${id}`))?.est_list_usd_micros;
    assert.deepEqual(["default", "priority", "ultrafast", "flex"].map(cost), [1_500_000, 3_000_000, 9_000_000, 750_000]);
  });

  test("an automatic approval review in the log of the session that asked for it counts once, without a price", () => {
    const { t, ctx } = sandbox();
    const dir = path.join(t.codexHome, "sessions", "2026", "12", "22");
    const main = path.join(dir, `rollout-p-${T}.jsonl`);
    const own = path.join(dir, "rollout-q-guard.jsonl");
    const review = { timestamp: "2026-12-22T10:00:03.000Z", type: "event_msg", payload: { type: "raw_response_completed", response_id: "resp_g1", guardian: { parent_turn_id: "turn1", model: "codex-auto-review", incomplete_error: false }, token_usage: tok(20_000, 5_000, 300), usage_metadata: null } };
    writeLines(main, [codexMeta(T, T), codexTurnContext("turn1", "gpt-6.1-sol"), codexTur("resp_m1", T, T, "turn1", tok(100, 0, 10)), review]);
    writeLines(own, [
      codexMeta("guard-thread", "guard-thread", { parent: T, threadSource: "guardian_review", source: { subagent: { other: "guardian" } } }),
      codexTur("resp_g1", "guard-thread", "guard-thread", "g1", tok(20_000, 5_000, 300)),
    ]);
    tailFile(ctx, main, "codex");
    const seen = () => rows(ctx).filter((x) => x.model === "codex-auto-review").map((x) => [x.local_id, x.query_source, x.input, x.cache_read, x.output, x.root_turn, x.est_list_usd_micros, x.unpriced]);
    const once = [[localId("codex", T), "auxiliary", 15_000, 5_000, 300, "turn1", null, "auto_review_unpriced"]];
    assert.deepEqual(seen(), once);
    tailFile(ctx, own, "codex");
    assert.deepEqual(seen(), once);
    assert.equal(rows(ctx).length, 2);
  });

  test("OpenAI input above 272K uses the published second rate card, and stays unpriced for a model without one", () => {
    const c = { input: 200_000, output: 10_000, cache_read: 100_000, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    // 200K x $4 + 100K x $0.20 + 10K x $15 = 0.80 + 0.02 + 0.15
    assert.equal(priceRequest("gpt-6.1-sol", c, 300_000).est_list_usd_micros, 970_000);
    // At the threshold the first card still applies: 172K x $2 + 100K x $0.10 + 10K x $10.
    assert.equal(priceRequest("gpt-6.1-sol", { ...c, input: 172_000 }, 272_000).est_list_usd_micros, 344_000 + 10_000 + 100_000);
    assert.equal(priceRequest("gpt-5.2", c, 300_000).unpriced, "long_context_unmodeled");
  });
});

describe("keys, prices, epochs", () => {
  test("Sonnet 5.5 and Haiku 5.5 rows; Haiku switches rate card above a 100K-token prompt", () => {
    const zero = { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    // 1M input + 1M output at $2/$10 = $12.
    assert.equal(priceRequest("claude-sonnet-5-5", { ...zero, input: 1_000_000, output: 1_000_000 }).est_list_usd_micros, 12_000_000);
    // Short prompt: 50K input at $0.10 + 10K output at $0.50 = $0.005 + $0.005.
    assert.equal(priceRequest("claude-haiku-5-5", { ...zero, input: 50_000, output: 10_000 }).est_list_usd_micros, 10_000);
    // Long prompt (cache reads count toward length): 20K input + 200K cache read at the $0.50 card, cache read 0.05.
    assert.equal(priceRequest("claude-haiku-5-5", { ...zero, input: 20_000, cache_read: 200_000, output: 1_000 }).est_list_usd_micros, 10_000 + 10_000 + 2_500);
  });

  test("current Claude models have a price, with the published cache-read rates", () => {
    const zero = { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    const M = 1_000_000;
    // [input, output, cache read, 5m write, 1h write] in micro-USD per million tokens, read from the price page 2026-12-21.
    for (const [model, ...usd] of [
      ["claude-fable-5-2", 8, 40, 0.2, 10, 16], ["claude-mythos-5-2", 8, 40, 0.2, 10, 16], ["claude-opus-5-6", 4, 20, 0.2, 5, 8],
      ["claude-sonnet-5-6", 2, 10, 0.1, 2.5, 4], ["claude-sonnet-5-5", 2, 10, 0.1, 2.5, 4], ["claude-sonnet-5", 2, 10, 0.2, 2.5, 4],
    ] as [string, number, number, number, number, number][]) {
      const got = (["input", "output", "cache_read", "cache_write_5m", "cache_write_1h"] as const).map((k) => priceRequest(model, { ...zero, [k]: M }).est_list_usd_micros! / M);
      assert.deepEqual(got, usd, model);
    }
  });

  test("a dated snapshot costs what its model costs; an unknown model with a date stays unpriced", () => {
    const c = { input: 1000, output: 1000, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    assert.equal(priceRequest("claude-sonnet-4-5-20250929", c).est_list_usd_micros, priceRequest("claude-sonnet-4-5", c).est_list_usd_micros);
    assert.equal(priceRequest("claude-opus-4-5-20251101", c).est_list_usd_micros, 30_000);
    assert.equal(priceRequest("claude-nova-9-20270101", c).unpriced, "unknown_model");
    assert.equal(priceRequest("constructor", c).unpriced, "unknown_model");
  });

  test("fast mode doubles every rate where a fast price is published and changes nothing elsewhere", () => {
    const c = { input: 100_000, output: 10_000, cache_read: 1_000_000, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    assert.equal(priceRequest("claude-opus-5-5", c).est_list_usd_micros, 800_000);
    assert.equal(priceRequest("claude-opus-5-5", c, undefined, { fast: true }).est_list_usd_micros, 1_600_000);
    assert.equal(priceRequest("claude-sonnet-5-5", c, undefined, { fast: true }).est_list_usd_micros, priceRequest("claude-sonnet-5-5", c).est_list_usd_micros);
  });

  test("a published price change applies from its date, by the time the request ran", () => {
    const c = { input: 1_000_000, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    const at = (d: string) => priceRequest("gemini-3.8-flash", c, undefined, { at: Date.parse(d) }).est_list_usd_micros;
    assert.equal(at("2026-12-31T23:59:59Z"), 750_000);
    assert.equal(at("2027-01-01T00:00:00Z"), 1_500_000);
  });

  // [input, output, cache read, cache write] in micro-USD per million tokens at a time.
  const ratesOn = (model: string, d: string, fast?: Fast, prompt = 1) => {
    const M = 1_000_000;
    const zero = { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    return (["input", "output", "cache_read", "cache_write_unsplit"] as const).map((k) => priceRequest(model, { ...zero, [k]: M }, prompt, { at: Date.parse(d), fast }).est_list_usd_micros! / M);
  };

  test("OpenAI's Fast, Ultrafast and Flex cost what the price page says, and GPT-6.2 Ultrafast doubles on March 1, 2027, Pacific time", () => {
    const day = "2026-12-23";
    const long = 300_000;
    assert.deepEqual(ratesOn("gpt-6.2-sol", day, true), [4, 20, 0.2, 5]);
    assert.deepEqual(ratesOn("gpt-6.2-sol", day, true, long), [8, 30, 0.4, 10]);
    assert.deepEqual(ratesOn("gpt-6.2-sol", "2027-03-01T07:59:59Z", "ultrafast"), [6, 30, 0.3, 7.5]);
    assert.deepEqual(ratesOn("gpt-6.2-sol", "2027-03-01T08:00:00Z", "ultrafast"), [12, 60, 0.6, 15]);
    assert.deepEqual(ratesOn("gpt-6.2-astra", day, "ultrafast", long), [48, 180, 2.4, 60]);
    assert.deepEqual(ratesOn("gpt-6-astra", day, "ultrafast"), [60, 300, 6, 75]);
    assert.deepEqual(ratesOn("gpt-6.1-sol", day, "ultrafast"), [12, 60, 0.6, 15]);
    assert.deepEqual(ratesOn("gpt-6.1-terra", day, "flex"), [0.5, 2.5, 0.025, 0.625]);
    assert.deepEqual(ratesOn("gpt-5.5", day, true), [12.5, 75, 1.25, 12.5]);
    assert.deepEqual(ratesOn("gpt-4o-mini", day, true), [0.25, 1, 0.125, 0.25]);
    // No price at that speed is published: the standard one.
    assert.deepEqual(ratesOn("gpt-5.5", day, true, long), [10, 45, 1, 10]);
    assert.deepEqual(ratesOn("gpt-6.2-sol", day, "flex"), [2, 10, 0.1, 2.5]);
    assert.deepEqual(ratesOn("gpt-6.3-astra", day, "ultrafast"), [8, 40, 0.4, 10]);
  });

  test("specialised and older OpenAI models, Grok models and Gemini's custom tools name have the published price", () => {
    // Read from the price pages 2026-12-23; where no cache-write price is published those tokens cost what input costs.
    for (const [model, short, long] of [
      ["gpt-6.2-cyber", [40, 200, 2, 50], [80, 300, 4, 100]], ["gpt-6-cyber", [20, 100, 2, 25], [40, 150, 4, 50]],
      ["gpt-5.6-cyber", [12.5, 75, 1.25, 15.625]], ["gpt-5.5-cyber-preview", [12.5, 75, 1.25, 12.5]],
      ["gpt-6-rosalind", [10, 50, 1, 12.5], [20, 75, 2, 25]], ["gpt-rosalind-research", [5, 25, 0.5, 5]], ["gpt-rosalind-discovery", [5, 25, 0.5, 5]],
      ["gpt-6.3-astra-law", [8, 40, 0.4, 10], [16, 60, 0.8, 20]], ["gpt-6.2-astra-law", [8, 40, 0.4, 10], [16, 60, 0.8, 20]], ["gpt-6-astra-law", [10, 50, 1, 10], [20, 75, 2, 20]],
      ["gpt-6.3-astra-healthcare", [8, 40, 0.4, 10], [16, 60, 0.8, 20]], ["gpt-6.2-astra-healthcare", [8, 40, 0.4, 10], [16, 60, 0.8, 20]],
      ["gpt-6.2-sol-healthcare", [2, 10, 0.1, 2.5], [4, 15, 0.2, 5]], ["gpt-6-astra-healthcare", [10, 50, 1, 10], [20, 75, 2, 20]], ["gpt-6.1-sol-healthcare", [2, 10, 0.1, 2], [4, 15, 0.2, 4]],
      ["gpt-6.1-terra-healthcare", [1, 5, 0.05, 1.25], [2, 7.5, 0.1, 2.5]], ["gpt-6-luna-healthcare", [0.1, 0.5, 0.01, 0.125], [0.2, 0.75, 0.02, 0.25]],
      ["chat-latest", [5, 30, 0.5, 5]], ["gpt-5.2-pro", [21, 168, 21, 21]], ["gpt-4.1", [2, 8, 0.5, 2]], ["gpt-4.1-mini", [0.4, 1.6, 0.1, 0.4]], ["gpt-4o", [2.5, 10, 1.25, 2.5]], ["gpt-4o-mini", [0.15, 0.6, 0.075, 0.15]],
    ] as [string, number[], number[]?][]) {
      assert.deepEqual(ratesOn(model, "2026-12-23"), short, model);
      if (long) assert.deepEqual(ratesOn(model, "2026-12-23", undefined, 300_000), long, model);
      else assert.equal(priceRequest(model, { input: 1, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }, 300_000).unpriced, "long_context_unmodeled", model);
    }
    const ask = (model: string, input: number) => priceRequest(model, { input, output: 10_000, cache_read: 90_000, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }).est_list_usd_micros;
    // Under 200,000 prompt tokens, then from 200,000.
    for (const [model, under, from] of [
      ["grok-4.7", 305_000, 650_000], ["grok-4.6", 305_000, 650_000], ["grok-4.5", 287_000, 614_000], ["grok-4.3", 168_000, 361_000],
      ["grok-4.20-multi-agent-0309", 168_000, 361_000], ["grok-4.20-0309-reasoning", 168_000, 361_000], ["grok-4.20-0309-non-reasoning", 168_000, 361_000],
    ] as const) assert.deepEqual([ask(model, 100_000), ask(model, 110_000)], [under, from], model);
    assert.deepEqual([ask("gemini-3.1-pro-preview-customtools", 100_000), ask("gemini-3.1-pro-preview-customtools", 200_000)], [ask("gemini-3.1-pro-preview", 100_000), ask("gemini-3.1-pro-preview", 200_000)]);
    assert.equal(ask("gemini-3.1-pro-preview-customtools", 100_000), 338_000);
  });

  test("a price file can price an xAI model; a provider Align does not know is named", () => {
    const { rows: own, errors } = parsePriceFile(JSON.stringify({ "grok-next": { provider: "xai", input: 1, output: 2, cache_read: 0.1 }, other: { provider: "elsewhere", input: 1, output: 2, cache_read: 0.1 } }));
    assert.equal(own["grok-next"]?.input, 1_000_000);
    assert.deepEqual(errors, ['other.provider must be "anthropic", "openai", "google" or "xai"']);
  });

  test("Gemini 4 Carbon and Argon cost half until November 30, 2026, cached input included", () => {
    for (const model of ["gemini-4-carbon", "gemini-4-argon", "gemini-4-carbon-high"]) {
      assert.deepEqual(ratesOn(model, "2026-11-30T23:59:59Z"), [2, 10, 0.1, 2], model);
      assert.deepEqual(ratesOn(model, "2026-12-01T00:00:00Z"), [4, 20, 0.2, 4], model);
      assert.deepEqual(ratesOn(model, "2027-01-12T00:00:00Z"), [4, 20, 0.2, 5], model);
    }
  });

  test("Gemini cache writes cost 1.25 times input from January 12, 2027", () => {
    for (const [model, now, later] of [["gemini-4-neon", [3, 15, 0.15, 3], 3.75], ["gemini-4-hydrogen", [1.5, 7.5, 0.075, 1.5], 1.875], ["gemini-helium", [1.5, 7.5, 0.075, 1.5], 1.875]] as const) {
      assert.deepEqual(ratesOn(model, "2027-01-11T23:59:59Z"), [...now], model);
      assert.deepEqual(ratesOn(model, "2027-01-12T00:00:00Z"), [...now.slice(0, 3), later], model);
    }
  });

  test("a one-word Gemini name with a thinking level costs what the model costs; a name Google does not price stays unpriced", () => {
    for (const level of ["low", "medium", "high", "xhigh"]) assert.deepEqual(ratesOn(`gemini-helium-${level}`, "2026-12-20"), ratesOn("gemini-helium", "2026-12-20"), level);
    const c = { input: 1, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 };
    for (const model of ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen-tiered", "gemini-high", "gemini-nitrogen-high"]) assert.equal(priceRequest(model, c).unpriced, "unknown_model", model);
  });

  test("GPT-5.6 price changes apply from their dates, one after another", () => {
    assert.deepEqual(ratesOn("gpt-5.6-sol", "2026-08-20T23:59:59Z"), [5, 30, 0.5, 6.25]);
    assert.deepEqual(ratesOn("gpt-5.6-sol", "2026-08-21T00:00:00Z"), [4, 20, 0.4, 5]);
    assert.deepEqual(ratesOn("gpt-5.6-sol", "2026-11-21T23:59:59Z"), [4, 20, 0.4, 5]);
    assert.deepEqual(ratesOn("gpt-5.6-sol", "2026-11-22T00:00:00Z"), [5, 30, 0.5, 6.25]);
    assert.deepEqual(ratesOn("gpt-5.6-terra", "2026-07-29T23:59:59Z"), [2.5, 15, 0.25, 3.125]);
    assert.deepEqual(ratesOn("gpt-5.6-terra", "2026-07-30T00:00:00Z"), [2, 12, 0.2, 2.5]);
    assert.deepEqual(ratesOn("gpt-5.6-luna", "2026-07-29T23:59:59Z"), [1, 6, 0.1, 1.25]);
    assert.deepEqual(ratesOn("gpt-5.6-luna", "2026-07-30T00:00:00Z"), [0.2, 1.2, 0.02, 0.25]);
  });

  test("priceRow gives the rates in force at a time, which is what a spending limit is worked out from", () => {
    const input = (d: string) => priceRow("gemini-4-carbon", Date.parse(d))!.input;
    assert.deepEqual([input("2026-11-30"), input("2026-12-01"), input("2027-06-01")], [2_000_000, 4_000_000, 4_000_000]);
    assert.ok(priceRow("gemini-4-carbon")!.input === 4_000_000, "now");
    assert.equal(priceRow("gemini-4-hydrogen-tiered-high"), null);
  });

  test("align status names the models without a price, and prices.json does not change what a workspace is sent", async () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    writeLines(file, ["req_1", "req_2", "req_3"].map((id, i) => claudeAssistant(SID, id, `2026-12-20T10:00:0${i}.000Z`, usage(1000, 1000))));
    tailFile(ctx, file, "claude-code");
    const none = await runCli(t, ["status"]);
    assert.doesNotMatch(none.stdout, /No price:/);
    ctx.db.prepare("UPDATE requests SET model='gemini-4-hydrogen-tiered-high', est_list_usd_micros=NULL, unpriced='unknown_model', price_table_version='older' WHERE request_key<>?").run(requestKey(ctx.secret, "anthropic", "req_3"));
    ctx.db.prepare("UPDATE requests SET model='antigravity-checkpoint', est_list_usd_micros=NULL, unpriced='unknown_model' WHERE request_key=?").run(requestKey(ctx.secret, "anthropic", "req_3"));
    const card = JSON.stringify({ "gemini-4-hydrogen-tiered-high": { provider: "google", input: 1.5, output: 7.5, cache_read: 0.075 } });
    for (const dir of [t.home, path.join(t.root, "home", ".align-local")]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "prices.json"), card);
    }
    repriceRequests(ctx);
    assert.equal(rows(ctx).filter((r) => r.unpriced === "unknown_model").length, 3);
    const shown = await runCli(t, ["status"]);
    assert.match(shown.stdout, /Unpriced: +3 unknown_model\n +No price: +gemini-4-hydrogen-tiered-high \(2\); their tokens are counted and their cost is left out/);
    assert.deepEqual(JSON.parse((await runCli(t, ["status", "--json"])).stdout).workspace.unpricedModels, { "gemini-4-hydrogen-tiered-high": 2 });
  });

  test("a price table update prices rows an older table did not know, except rows already uploaded", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    writeLines(file, [
      claudeAssistant(SID, "req_1", "2026-12-20T10:00:01.000Z", usage(1000, 1000)),
      claudeAssistant(SID, "req_2", "2026-12-20T10:00:02.000Z", usage(1000, 1000)),
    ]);
    tailFile(ctx, file, "claude-code");
    ctx.db.prepare("UPDATE requests SET model='claude-opus-5-6', est_list_usd_micros=NULL, unpriced='unknown_model', price_table_version='older'").run();
    ctx.db.prepare("UPDATE requests SET uploaded=1 WHERE request_key=?").run(requestKey(ctx.secret, "anthropic", "req_2"));
    assert.equal(repriceRequests(ctx), 1);
    const by = (id: string) => rows(ctx).find((x) => x.request_key === requestKey(ctx.secret, "anthropic", id));
    assert.deepEqual([by("req_1").est_list_usd_micros, by("req_1").unpriced, by("req_1").price_table_version], [24_000, null, PRICE_TABLE_VERSION]);
    assert.deepEqual([by("req_2").est_list_usd_micros, by("req_2").price_table_version], [null, "older"]);
    assert.equal(repriceRequests(ctx), 0, "once per table version");
  });

  test("one line longer than a whole read is skipped and counted, and the lines after it are metered", () => {
    const { t, ctx } = sandbox();
    const file = path.join(t.claudeDir, "projects", "p", `${SID}.jsonl`);
    writeLines(file, [claudeAssistant(SID, "req_1", "2026-12-20T10:00:01.000Z", usage(1, 1))]);
    fs.appendFileSync(file, `{"type":"user","x":"${"x".repeat(17 * 1024 * 1024)}`);
    tailFile(ctx, file, "claude-code");
    tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 1, "the long line is still being written");
    fs.appendFileSync(file, '"}\n');
    appendLines(file, [claudeAssistant(SID, "req_2", "2026-12-20T10:00:03.000Z", usage(1, 1))]);
    for (let i = 0; i < 3; i++) tailFile(ctx, file, "claude-code");
    assert.equal(rows(ctx).length, 2);
    assert.deepEqual(rows(ctx, "SELECT reason, n FROM gaps").map((g) => [g.reason, g.n]), [["oversized_line", 1]]);
  });

  test("only Codex takes its billing basis from the Codex login", () => {
    const { t, ctx } = sandbox();
    fs.mkdirSync(ctx.paths.codexHome, { recursive: true });
    fs.writeFileSync(path.join(ctx.paths.codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
    void t;
    const lid = ensureSession(ctx.db, "gemini-cli", "g1");
    assert.equal(basisFor(ctx, "gemini-cli", lid), "unknown");
    ctx.db.prepare("UPDATE sessions SET api_key_env=1 WHERE local_id=?").run(lid);
    assert.equal(basisFor(ctx, "gemini-cli", lid), "api_usd");
    assert.equal(basisFor(ctx, "codex", ensureSession(ctx.db, "codex", "c1")), "subscription_included");
  });

  test("device secret: created once, stable, never silently replaced", () => {
    const t = makeEnv();
    envs.push(t);
    fs.mkdirSync(t.home, { recursive: true, mode: 0o700 });
    const a = deviceSecret(t.home);
    assert.equal(a.length, 32);
    assert.equal(fs.statSync(layout.deviceSecret(t.home)).mode & 0o777, 0o600);
    assert.deepEqual(deviceSecret(t.home), a, "same secret on every read");
    fs.writeFileSync(layout.deviceSecret(t.home), a.subarray(0, 20));
    assert.throws(() => deviceSecret(t.home), /20 bytes, expected 32; refusing to replace it/);
    assert.equal(fs.readFileSync(layout.deviceSecret(t.home)).length, 20, "the damaged file is left for recovery");
  });

  test("keys are 43-char base64url HMACs and differ by workspace", () => {
    const secret = Buffer.alloc(32, 7);
    const a = sessionKey(secret, "ws_a", "claude-code", SID);
    const b = sessionKey(secret, "ws_b", "claude-code", SID);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
    assert.match(repoKey(secret, "ws_a", "/x/y"), /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(repoKey(secret, "ws_a", "/x/y"), repoKey(secret, "ws_b", "/x/y"));
    // Golden: HMAC-SHA256(key=0x07*32, "ws_a\0claude-code\0<SID>")
    assert.equal(a, "DLuGzsKG0-RFWPJX-YsKBpP-X4DLKo5Zh8Rilj6dOC0");
    assert.equal(repoKey(secret, "ws_a", "/x/y"), "Tfycc8b-HlBLqP_8e6nSSNRjxfJgLYCAaslBV6I3GxE");
  });

  test("integer picodollar math rounds half up once", () => {
    assert.equal(picoToMicros(499_999n), 0);
    assert.equal(picoToMicros(500_000n), 1);
    // haiku 4.5 at $1/MTok: 1 token = 1e6 pico = 1 micro
    assert.equal(priceRequest("claude-haiku-4-5", { input: 1, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }).est_list_usd_micros, 1);
    // gpt-6-luna cache read $0.01/MTok: 49 tokens = 490,000 pico -> 0 micro; 50 -> 1
    const luna = (n: number) => priceRequest("gpt-6-luna", { input: 0, output: 0, cache_read: n, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }).est_list_usd_micros;
    assert.equal(luna(49), 0);
    assert.equal(luna(50), 1);
    assert.equal(priceRequest("codex-auto-review", { input: 1, output: 1, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }).unpriced, "auto_review_unpriced");
  });

  test("epoch assignment by root turn, with timestamp fallback", () => {
    const { ctx } = sandbox();
    const lid = ensureSession(ctx.db, "claude-code", SID, { ts: "2026-10-22T09:00:00.000Z" });
    const ins = (id: string, starts: string, root: string | null) =>
      ctx.db.prepare("INSERT INTO epochs(epoch_id, local_id, workspace_id, goal_id, starts_at, root_turn, cause, created_at) VALUES(?,?,?,?,?,?,?,?)").run(id, lid, "ws", id, starts, root, "manual", starts);
    ins("ep_1", "2026-10-22T09:00:00.000Z", null);
    recordRootTurn(ctx.db, "claude-code", SID, "p1", "2026-10-22T10:00:00.000Z");
    recordRootTurn(ctx.db, "claude-code", SID, "p2", "2026-10-22T11:00:00.000Z", null, true);
    ins("ep_2", "2026-10-22T11:00:00.000Z", "p2");
    // A late request of root turn p1 that lands after ep_2 started still belongs to ep_1.
    assert.equal(epochFor(ctx.db, lid, "p1", "2026-10-22T11:30:00.000Z")?.epoch_id, "ep_1");
    assert.equal(epochFor(ctx.db, lid, "p2", "2026-10-22T11:00:05.000Z")?.epoch_id, "ep_2");
    // Subagent request carrying p2 inherits ep_2 even with an early-looking timestamp.
    assert.equal(epochFor(ctx.db, lid, "p2", "2026-10-22T10:59:00.000Z")?.epoch_id, "ep_2");
    // Unknown root turn: timestamp fallback.
    assert.equal(epochFor(ctx.db, lid, null, "2026-10-22T10:30:00.000Z")?.epoch_id, "ep_1");
    assert.equal(epochFor(ctx.db, lid, "p-unknown", "2026-10-22T12:00:00.000Z")?.epoch_id, "ep_2");
    assert.equal(epochFor(ctx.db, lid, null, "2026-10-22T08:00:00.000Z"), null, "before the first epoch: private");
  });
});
