// Hook latency as a person experiences it: the whole hook process, Node startup included, under 150 ms at p95 on a
// quiet machine. Each case also times a bare Node process and two synced writes between hook runs, so a busy machine or
// disk is told apart from a slow hook.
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
/** A Node process that does nothing, on a machine with spare cores: its p95, and its median. Above these, the machine is
 *  busy. Linux CI machines start Node in 20 to 34 ms, so the macOS numbers would call a swamped one quiet. */
const QUIET_BARE_P95_MS = process.platform === "linux" ? 50 : 60;
const QUIET_BARE_MEDIAN_MS = process.platform === "linux" ? 36 : 54;
/** Two synced writes like the ones a hook makes take at most this long on a quiet disk. */
const QUIET_DISK_MS = 10;
/** Past either of these the machine is too busy to judge the hook's slowest runs. */
const TOO_BUSY_BARE_P95_MS = 160;
const TOO_BUSY_DISK_P95_MS = 100;
/** What a typical hook run adds to the bare Node run beside it: 26 to 48 ms on quiet CI machines. */
const TYPICAL_EXTRA_MS = 70;

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

interface Samples { hook: number[]; bare: number[]; disk: number[] }

/** A Node process that loads nothing and exits, started the same way as a hook and timed the same way. */
function bareNodeMs(): number {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [...BLOCK_NET, "-e", "0"], { input: "{}", encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** Two small synced writes, as `SessionStart` and `UserPromptSubmit` make. Bare Node writes nothing, so it can't show
 *  that the disk is busy. */
function diskMs(home: string): number {
  const t0 = process.hrtime.bigint();
  for (const name of ["a", "b"]) writeJsonAtomic(path.join(home, `latency-${name}.json`), { name });
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** Two checks, with the numbers printed on every run.
 *  - The slowest runs: p95 under 150 ms on a quiet machine. Bare Node runs and synced writes are interleaved with the
 *    hook runs. On a busy machine every process slows by about the same factor, so the limit grows by the factor bare
 *    Node slowed by (150 ms times bare p95 over its quiet p95), and on a busy disk by the writes' p95 above 10 ms. Neither
 *    number comes from the hook, so a slower hook still fails.
 *  - The typical run: on a fast machine a hook can get much slower and stay under 150 ms, so the median extra time over
 *    the bare Node run beside it is limited too, and that limit grows with the medians of bare Node
 *    and the writes in the same way.
 *  Past a bare p95 of 160 ms the case is skipped with its numbers, never passed. Past a disk p95 of 100 ms only the
 *  slowest runs can't be judged: the typical run is still checked, and the case is then skipped with its numbers. */
function assertWithinLimit(tcase: { diagnostic(message: string): void; skip(message?: string): void }, { hook, bare, disk }: Samples): void {
  const h = p95(hook), b = p95(bare), d = p95(disk);
  const limit = LIMIT_MS * Math.max(1, b / QUIET_BARE_P95_MS) + Math.max(0, d - QUIET_DISK_MS);
  const slowest = `hook p95 ${h.toFixed(1)} ms, bare Node p95 ${b.toFixed(1)} ms, disk p95 ${d.toFixed(1)} ms, limit ${limit.toFixed(1)} ms`;
  const extra = median(hook.map((ms, i) => ms - bare[i]));
  const extraLimit = TYPICAL_EXTRA_MS * Math.max(1, median(bare) / QUIET_BARE_MEDIAN_MS) + Math.max(0, median(disk) - QUIET_DISK_MS);
  const typical = `hook median extra ${extra.toFixed(1)} ms over bare Node (median ${median(bare).toFixed(1)} ms), disk median ${median(disk).toFixed(1)} ms, limit ${extraLimit.toFixed(1)} ms`;
  tcase.diagnostic(slowest);
  tcase.diagnostic(typical);
  if (b > TOO_BUSY_BARE_P95_MS) return tcase.skip(`machine too busy to measure hook latency: ${slowest}`);
  assert.ok(extra < extraLimit, typical);
  if (d > TOO_BUSY_DISK_P95_MS) return tcase.skip(`disk too busy to measure the slowest hook runs, typical run checked: ${slowest}`);
  assert.ok(h < limit, slowest);
}

function setup() {
  const t = makeEnv();
  envs.push(t);
  return { t, ctx: ctxFor(t) };
}

/** A shared session with a saved budget, and `RUNS` hook runs over three events, each after a bare Node run and two
 *  synced writes. */
function measure(sid: string, spentUsdMicros: number, nodeArgs: string[] = []): Samples {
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
  const hook: number[] = [], bare: number[] = [], disk: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const [ev, input] = events[i % 3];
    disk.push(diskMs(t.root));
    bare.push(bareNodeMs());
    const r = runHook(t, "claude", ev, input, {}, [...BLOCK_NET, ...nodeArgs]);
    assert.equal(r.code, 0, r.stderr);
    hook.push(r.ms);
  }
  return { hook, bare, disk };
}

/** Makes the hook process use `ms` more CPU time before its code runs, as slower code would. */
const slowedBy = (ms: number): string[] => ["--import", `data:text/javascript,const u=()=>{const c=process.cpuUsage();return c.user+c.system},t=u();while(u()-t<${ms * 1000});`];

describe("claude hooks", () => {
  test("p95 latency under 150 ms with networking blocked", (tcase) => {
    assertWithinLimit(tcase, measure("sess-latency", 100));
  });
  test("p95 latency under 150 ms with a budget below 80 percent and networking blocked", (tcase) => {
    assertWithinLimit(tcase, measure("sess-latency-below", 79));
  });
  test("a hook that uses 60 ms more CPU time fails the same measurement", (tcase) => {
    const slowed = measure("sess-latency-slowed", 100, slowedBy(60));
    if (p95(slowed.bare) > TOO_BUSY_BARE_P95_MS) return assertWithinLimit(tcase, slowed);
    assert.throws(() => assertWithinLimit(tcase, slowed), /limit/);
  });
});
