// Hook latency as a person experiences it: the whole hook process, Node startup included, under 150 ms at p95 on a
// quiet machine. Each case also times a bare Node process between hook runs, so a busy machine is told apart from a slow hook.
// Runs on its own (`npm test` runs this folder after the concurrent suite, with --test-concurrency=1): timed alongside
// other test files spawning CLIs on the same cores, it measures their load, not the hook.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { after, describe, test } from "node:test";
import { writeJsonAtomic } from "../../src/shared/fsx.ts";
import { layout } from "../../src/shared/layout.ts";
import { ctxFor, makeEnv, PKG, runHook, shareSession, type TestEnv } from "../helpers.ts";

const BLOCK_NET = ["--import", path.join(PKG, "test", "fixtures", "block-net.mjs")];
const envs: TestEnv[] = [];
after(() => envs.forEach((e) => e.cleanup()));

const LIMIT_MS = 150;
/** Hook runs per case. With 30, the p95 was the second-slowest run, so two stalls on a shared machine failed the case
 *  although the hook was fast. With 120, seven runs have to reach the limit. All of them count: none is dropped or
 *  repeated. */
const RUNS = 120;
/** p95 of a Node process that does nothing, on a machine with spare cores. Above this, the machine is busy. */
const QUIET_BARE_P95_MS = 60;
/** A typical hook run takes 1.8 to 2.4 times a typical bare Node run on the CI machines, so more than this means the hook
 *  itself got slower. Stalls don't move a median, and a busy machine slows both. */
const TYPICAL_RATIO = 2.75;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];

/** A Node process that loads nothing and exits, started the same way as a hook and timed the same way. */
function bareNodeMs(): number {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [...BLOCK_NET, "-e", "0"], { input: "{}", encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** Bare Node p95 above which the machine is too busy for the run to say anything about the hook. */
const TOO_BUSY_BARE_P95_MS = 160;

/** The limit is 150 ms on a quiet machine, where a bare Node start has a p95 of at most 60 ms. Bare Node runs are
 *  interleaved with the hook runs. On a busy machine every process slows by about the same factor, so the limit grows
 *  by the factor bare Node slowed by (150 ms times bare p95 over 60 ms). A slower hook still fails: the factor comes
 *  from bare Node alone. Past a bare p95 of 160 ms the case is skipped with its numbers, never passed.
 *  On a fast machine a hook can get much slower and stay under 150 ms, so its median is checked against bare Node's too,
 *  busy or not. */
function assertWithinLimit(tcase: { diagnostic(message: string): void; skip(message?: string): void }, hook: number[], bare: number[]): void {
  const h = p95(hook), b = p95(bare), limit = LIMIT_MS * Math.max(1, b / QUIET_BARE_P95_MS);
  const line = `hook p95 ${h.toFixed(1)} ms, bare Node p95 ${b.toFixed(1)} ms, limit ${limit.toFixed(1)} ms`;
  const ratio = median(hook) / median(bare);
  const typical = `hook median ${median(hook).toFixed(1)} ms, bare Node median ${median(bare).toFixed(1)} ms, ratio ${ratio.toFixed(2)}, limit ${TYPICAL_RATIO}`;
  tcase.diagnostic(line);
  tcase.diagnostic(typical);
  assert.ok(ratio < TYPICAL_RATIO, typical);
  if (b > TOO_BUSY_BARE_P95_MS) return tcase.skip(`machine too busy to measure hook latency: ${line}`);
  assert.ok(h < limit, line);
}

function setup() {
  const t = makeEnv();
  envs.push(t);
  return { t, ctx: ctxFor(t) };
}

/** A shared session with a saved budget, and `RUNS` hook runs over three events, each after a bare Node run. */
function measure(sid: string, spentUsdMicros: number, nodeArgs: string[] = []): { hook: number[]; bare: number[] } {
  const { t, ctx } = setup();
  const lid = shareSession(ctx, "claude-code", sid);
  const at = new Date().toISOString();
  writeJsonAtomic(layout.budgetCache(t.home, lid), {
    workspace_id: "ws_1", session_key: `key-${sid}`, epoch_id: "ep_1", fetched_at: at, as_of: at,
    month: at.slice(0, 7), team: { id: "pod_latency", name: "Build" }, effective_budget_usd_micros: 100,
    estimated_spend_usd_micros: spentUsdMicros, spend_bound: "exact", unpriced_requests: 0,
  });
  const events: [string, object][] = [
    ["SessionStart", { session_id: sid, source: "startup" }],
    ["UserPromptSubmit", { session_id: sid, prompt_id: "p", prompt: "x" }],
    ["PreToolUse", { session_id: sid, tool_name: "Bash" }],
  ];
  const hook: number[] = [], bare: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const [ev, input] = events[i % 3];
    bare.push(bareNodeMs());
    const r = runHook(t, "claude", ev, input, {}, [...BLOCK_NET, ...nodeArgs]);
    assert.equal(r.code, 0, r.stderr);
    hook.push(r.ms);
  }
  return { hook, bare };
}

/** Keeps the hook process busy for `ms` before its code runs. */
const slowedBy = (ms: number): string[] => ["--import", `data:text/javascript,const t=performance.now();while(performance.now()-t<${ms});`];

describe("claude hooks", () => {
  test("p95 latency under 150 ms with networking blocked", (tcase) => {
    const { hook, bare } = measure("sess-latency", 100);
    assertWithinLimit(tcase, hook, bare);
  });
  test("p95 latency under 150 ms with a budget below 80 percent and networking blocked", (tcase) => {
    const { hook, bare } = measure("sess-latency-below", 79);
    assertWithinLimit(tcase, hook, bare);
  });
  test("a hook that is 60 ms slower fails the same measurement", (tcase) => {
    const { hook, bare } = measure("sess-latency-slowed", 100, slowedBy(60));
    assert.throws(() => assertWithinLimit(tcase, hook, bare), /limit/);
  });
});
