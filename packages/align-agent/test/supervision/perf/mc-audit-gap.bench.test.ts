// Benchmark: the worst event loop gap while align_audit runs through its MCP handler, over a SYNTHETIC ledger made
// below (150,000 exec events, 30,000 stretches and 100,000 spend rows over 90 days, and a second ledger with 60,000 spend
// rows in one day). Every session, folder, model and amount is synthetic. Run it alone (npm run test:supervision:perf):
// a wall-clock gap measured beside other test files also measures how busy the machine is, which is why this guard
// lives here and test/supervision/mc-audit.test.ts checks the slicing itself (spendSlices, and a turn per slice).
// Other programs on the same machine can still take the thread off its core in the middle of a slice; how a gap is
// counted then is explained at worstGap.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openDbReadOnly } from "../../../src/supervision/db/open.ts";
import type { AuditReport } from "../../../src/supervision/engine/audit.ts";
import { rebuildRollups } from "../../../src/supervision/engine/rollup.ts";
import { alignAudit, resetAuditMemoForTests } from "../../../src/supervision/mcp/mission-tools.ts";
import { T0, tmpDb } from "../helpers.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = T0;
type Ctx = Parameters<typeof alignAudit.handler>[0];

/** CPU time the main thread itself has used so far, user and system, in milliseconds. */
const threadMs = (): number => {
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
};
/** How many times the operating system has taken a thread of this process off its core without the thread asking. */
const preemptions = (): number => process.resourceUsage().involuntaryContextSwitches;

interface Gap {
  /** The longest time the audit held the event loop between two ticks: what the guard checks. */
  held: number;
  /** The longest wall-clock time between two ticks, printed beside it. */
  wall: number;
}

/**
 * The worst event loop gaps while the calls run, measured with a 1 ms timer. Every gap counts in full, wall clock,
 * unless the operating system preempted the process during it. On a busy machine it moves align-d's thread off its core
 * at any point, inside a slice of 3 ms as much as inside one of 50 ms, and no code in align-d can prevent that, so a gap
 * with a preemption counts only the CPU time the main thread itself used in it: the audit's own synchronous work, which
 * is what the guard is about. On a quiet machine nothing is preempted and held equals wall.
 */
async function worstGap(calls: () => Promise<unknown>): Promise<Gap> {
  resetAuditMemoForTests();
  let last = 0;
  let lastCpu = 0;
  let lastPre = 0;
  const worst: Gap = { held: 0, wall: 0 };
  const start = (): void => {
    last = performance.now();
    lastCpu = threadMs();
    lastPre = preemptions();
  };
  const sample = (): void => {
    const n = performance.now();
    const cpu = threadMs();
    const pre = preemptions();
    const wall = n - last;
    worst.wall = Math.max(worst.wall, wall);
    worst.held = Math.max(worst.held, pre === lastPre ? wall : Math.min(wall, cpu - lastCpu));
    last = n;
    lastCpu = cpu;
    lastPre = pre;
  };
  start();
  const tick = setInterval(sample, 1);
  try {
    await new Promise((r) => setTimeout(r, 20));
    start();
    worst.held = 0;
    worst.wall = 0;
    await calls();
    sample();
    return worst;
  } finally {
    clearInterval(tick);
  }
}
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ms = (gaps: Gap[], k: keyof Gap): string => gaps.map((g) => g[k].toFixed(1)).join(", ");

test("align_audit through its MCP handler never holds the event loop for 50 ms, alone or with 4 windows asked at once: 150,000 exec events, 30,000 stretches and 100,000 spend rows over 90 days", async (t) => {
  // align-d answers hooks on the same event loop, and the hook client gives up after 75 ms, so no single query or loop
  // in the audit may run long. Before the exec-log reads were cut into hour and day slices the worst gap here was about
  // 230 ms; with them it is about 15 ms. With 4 windows asked at once the handler must run one new report at a time: 4
  // audits in flight would run one slice of each per event loop turn. The guard is 50 ms, two thirds of the hook
  // budget; each round is run 3 times and the median of the worst held gaps is checked (see worstGap).
  const { db, home } = tmpDb();
  t.after(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));
  db.exec("BEGIN");
  const ev = db.prepare(`INSERT INTO exec_events (ts, session_id, harness, workstream_id, repo_root, kind, target, status, is_test)
                         VALUES (?, ?, 'claude-code', ?, ?, ?, ?, 'ok', ?)`);
  const EVENTS = 150_000;
  for (let i = 0; i < EVENTS; i++) {
    const r = i % 200;
    const shell = i % 3 === 0;
    ev.run(NOW - Math.floor((i / EVENTS) * 7 * DAY) - 1, `s-${r}`, `repo-${r}@main`, `/syn/code/repo-${r}`, shell ? "shell" : "file_edit",
      shell ? (i % 9 === 0 ? "sleep 5" : "npm test") : `/syn/code/repo-${r}/src/f${i % 50}.ts`, shell && i % 9 !== 0 ? 1 : 0);
  }
  const sp = db.prepare(`INSERT INTO exec_spans (span_id, session_id, harness, workstream_id, repo_root, started_at, ended_at, kind, status, is_open, files_edited_json, stats_json, git_milestones_json, cost_micros)
                         VALUES (?, ?, 'claude-code', ?, ?, ?, ?, ?, 'done', 0, ?, '{"tests_passed":1}', ?, ?)`);
  const SPANS = 30_000;
  for (let i = 0; i < SPANS; i++) {
    const r = i % 200;
    const at = NOW - Math.floor((i / SPANS) * 89 * DAY) - 1;
    sp.run(`sp_syn_${i}`, `s-${r}`, `repo-${r}@main`, `/syn/code/repo-${r}`, at - 60_000, at, i % 10 === 0 ? "exploration" : "edit_test_loop",
      JSON.stringify([`/syn/code/repo-${r}/a.ts`]), JSON.stringify([{ sha: "a".repeat(40) }]), i % 10 === 0 ? 4_000_000 : 100);
  }
  // Spend: 2,000 sessions (every tenth in a temp folder) and 100,000 priced and unpriced requests over 90 days, so the
  // day-sliced spend query and the rollup read are measured too.
  const ses = db.prepare(`INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at)
                          VALUES (?, 'claude-code', 'native', ?, 'main', ?, ?, 'idle', ?, ?)`);
  for (let s = 0; s < 2000; s++) {
    const temp = s % 10 === 0;
    const repo = temp ? null : `/syn/code/repo-${s % 200}`;
    ses.run(`s-gap-${s}`, repo, temp ? "job@nogit" : `repo-${s % 200}@main`, temp ? `/syn/tmp/job-${s}/w` : repo, NOW - 90 * DAY, NOW);
  }
  const ins = db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, input_tokens, output_tokens, cost_micros, pricing_basis, unpriced_reason)
                          VALUES (?, ?, ?, 'claude-code', 'anthropic', ?, 'main', ?, ?, ?, ?, ?)`);
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "synthetic-unknown-model"];
  for (let i = 0; i < 100_000; i++) {
    const model = models[i % 4];
    const unpriced = model === "synthetic-unknown-model";
    ins.run(`synthetic:gap-${i}`, NOW - Math.floor((i / 100_000) * 90 * DAY) - 1, `s-gap-${i % 2000}`, model, 1000 + (i % 500), 100, unpriced ? null : 1000 + (i % 977), unpriced ? "unpriced" : "estimated", unpriced ? "unknown_model" : null);
  }
  db.exec("COMMIT");
  rebuildRollups(db);
  db.prepare("INSERT INTO meta (key, value) VALUES ('raw_complete_since', ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(String(NOW - 7 * DAY));
  db.close();
  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  const ctx = { db: ro, home: null, mcp_session_id: null, now: NOW };

  try {
    const one = await alignAudit.handler(ctx, { window: "90d" }) as AuditReport;
    assert.equal(one.version, 1);
    assert.ok(one.totals.priced_usd > 0 && one.totals.sessions === 2000, JSON.stringify(one.totals));
    assert.ok(one.leaks.some((l) => l.kind === "polling"), "the exec events were read");

    const alone: Gap[] = [];
    const together: Gap[] = [];
    for (let round = 0; round < 3; round++) {
      alone.push(await worstGap(() => Promise.resolve(alignAudit.handler(ctx, { window: "90d" }))));
      together.push(await worstGap(() => Promise.all(["90d", "89d", "88d", "87d"].map((window) => alignAudit.handler(ctx, { window })))));
    }
    console.log(`align_audit worst event loop gaps held, one window: ${ms(alone, "held")} ms (wall ${ms(alone, "wall")}); 4 windows at once: ${ms(together, "held")} ms (wall ${ms(together, "wall")})`);
    assert.ok(median(alone.map((g) => g.held)) < 50, `one window: worst gaps held ${ms(alone, "held")} ms (wall ${ms(alone, "wall")})`);
    assert.ok(median(together.map((g) => g.held)) < 50, `4 windows at once: worst gaps held ${ms(together, "held")} ms (wall ${ms(together, "wall")})`);
  } finally {
    resetAuditMemoForTests();
    ro.close();
  }
});

test("align_audit through its MCP handler never holds the event loop for 50 ms on a day of 60,000 spend rows", async (t) => {
  // A fleet of parallel agents can log tens of thousands of requests in one UTC day. Grouping that day in one query
  // held the loop for about 60 ms; the spend pass now cuts a busy day into slices of at most 5,000 rows.
  const { db, home } = tmpDb();
  t.after(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));
  const day = Math.floor(NOW / DAY) - 1;
  db.exec("BEGIN");
  const ses = db.prepare(`INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at)
                          VALUES (?, 'claude-code', 'native', ?, 'main', ?, ?, 'idle', ?, ?)`);
  for (let s = 0; s < 2000; s++) ses.run(`s-dense-${s}`, `/syn/code/repo-${s % 50}`, `repo-${s % 50}@main`, `/syn/code/repo-${s % 50}`, NOW - 7 * DAY, NOW);
  const ins = db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, input_tokens, output_tokens, cost_micros, pricing_basis)
                          VALUES (?, ?, ?, 'claude-code', 'anthropic', 'claude-sonnet-5-5', 'main', 1000, 100, ?, 'estimated')`);
  for (let i = 0; i < 60_000; i++) ins.run(`synthetic:dense-${i}`, day * DAY + Math.floor((i / 60_000) * DAY), `s-dense-${i % 2000}`, 1000 + (i % 97));
  db.exec("COMMIT");
  rebuildRollups(db);
  db.close();
  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  const ctx: Ctx = { db: ro, home: null, mcp_session_id: null, now: NOW };
  try {
    const gaps: Gap[] = [];
    for (let round = 0; round < 3; round++) gaps.push(await worstGap(() => Promise.resolve(alignAudit.handler(ctx, { window: "7d" }))));
    console.log(`align_audit worst event loop gaps held on a day of 60,000 spend rows: ${ms(gaps, "held")} ms (wall ${ms(gaps, "wall")})`);
    assert.ok(median(gaps.map((g) => g.held)) < 50, `worst gaps held ${ms(gaps, "held")} ms (wall ${ms(gaps, "wall")})`);
  } finally {
    resetAuditMemoForTests();
    ro.close();
  }
});
