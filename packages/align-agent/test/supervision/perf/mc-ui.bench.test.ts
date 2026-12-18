// Benchmark (PLAN PR 6, pr6.md 8.11): what Mission Control's /ui surface costs. buildUiState over a SYNTHETIC ledger
// of 50,000 exec events, 200 missions with 400 sessions, and 1,000 external actions (held sends, sends, drafts and
// failed sends); and the hook hot path over align-d's private socket while a surface polls GET /ui/state ten times a
// second, against the same path with no poller. Every mission, session, command and recipient is synthetic. Wall clock
// (DECISIONS-RUN2 D47): run it alone (npm run test:supervision:perf), since percentiles measured beside other test
// files also measure how busy the machine is. With CI set, the absolute limits are relaxed 3x, as the other benches do;
// the 1.2x comparison is not.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startDaemon } from "../../../src/supervision/daemon.ts";
import { tx, type Db } from "../../../src/supervision/db/open.ts";
import { buildUiState } from "../../../src/supervision/ui/state.ts";
import { observeHook } from "../../../src/supervision/workspace-hook.ts";
import { fakeWorktreeRepo } from "../mc-support/fixtures.ts";
import { fakeConfirm, seedEvent, seedMission, seedPendingSend, seedReceipt, seedSession, uiInput } from "../mc-support/ui-fixtures.ts";
import { tmpDb } from "../helpers.ts";

const SLACK = process.env.CI ? 3 : 1;
const posixOnly = { skip: process.platform === "win32" ? "align-d's private socket is a Unix socket (no Windows runner)" : false };
const MIN = 60_000;
const HOUR = 60 * MIN;

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * The /ui fixture on a ledger, timed from `now`: 200 missions (12 shown, the rest counted), 2 sessions each, 50,000
 * exec events spread over the sessions in the last day, and 1,000 external actions: 100 held sends (40 still waiting),
 * and 900 that went out or failed, half of them today.
 */
function seedUiBench(db: Db, now: number): { missions: number; sessions: number; events: number; actions: number } {
  const statuses = ["sent", "drafted", "failed"] as const;
  tx(db, () => {
    for (let m = 0; m < 200; m++) {
      const mission = seedMission(db, { title: `synthetic-mission-${m}`, repo_root: `/synthetic/repo-${m % 40}`, git_branch: `lane-${m}`, created_at: now - 2 * HOUR, updated_at: now - m * MIN });
      for (let s = 0; s < 2; s++) {
        seedSession(db, {
          session_id: `ses_synthetic_bench_${m}_${s}`, mission_id: mission.mission_id, repo_root: `/synthetic/repo-${m % 40}`, git_branch: `lane-${m}`,
          started_at: now - 2 * HOUR, last_active_at: now - (m % 30) * MIN,
        });
      }
    }
    const kinds = ["shell", "file_edit", "file_read", "git"];
    for (let i = 0; i < 50_000; i++) {
      const m = i % 200;
      const s = (i >> 1) % 2;
      seedEvent(db, {
        ts: now - (50_000 - i) * 1_500, session_id: `ses_synthetic_bench_${m}_${s}`, workstream_id: `repo-${m % 40}@lane-${m}`,
        repo_root: `/synthetic/repo-${m % 40}`, git_branch: `lane-${m}`, kind: kinds[i % kinds.length], target: i % 4 === 0 ? "npm test" : `src/file-${i % 97}.ts`,
        is_test: i % 4 === 0 ? 1 : 0, is_verify: i % 4 === 0 ? 1 : 0,
      });
    }
    for (let i = 0; i < 100; i++) {
      const ts = i < 40 ? now - (i + 1) * MIN : now - 2 * HOUR - i * MIN;
      seedPendingSend(db, { session_id: `ses_synthetic_bench_${i % 200}_0`, mission_id: null, ts, updated_at: ts, approval_expires_at: i < 40 ? now + HOUR : ts + MIN });
    }
    for (let i = 0; i < 900; i++) {
      const ts = i % 2 === 0 ? now - (i + 1) * 10_000 : now - 30 * HOUR - i * MIN;
      seedReceipt(db, { session_id: `ses_synthetic_bench_${i % 200}_1`, ts, updated_at: ts, status: statuses[i % statuses.length], ...(i % 3 === 2 ? { receipt_url: null } : {}) });
    }
  });
  const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { missions: count("missions"), sessions: count("sessions"), events: count("exec_events"), actions: count("external_actions") };
}

test("buildUiState over 50,000 events, 200 missions and 1,000 actions: p95 under 10 ms", () => {
  const { db } = tmpDb();
  try {
    const now = Date.now();
    const built = Date.now();
    const sizes = seedUiBench(db, now);
    console.log(`[bench] /ui fixture: ${sizes.events} events, ${sizes.missions} missions, ${sizes.sessions} sessions, ${sizes.actions} actions, built in ${Date.now() - built} ms`);
    assert.deepEqual(sizes, { missions: 200, sessions: 400, events: 50_000, actions: 1_000 });
    const input = uiInput({ now, dayStart: new Date(new Date(now).setHours(0, 0, 0, 0)).getTime() });
    const first = buildUiState(db, input);
    // The state is a full one: the list caps apply and the rest is counted.
    assert.equal(first.missions.length, 12);
    assert.equal(first.more_missions, 188);
    assert.ok(first.needs_call.length > 0, "held sends are waiting");
    assert.ok(first.receipts.length > 0, "receipts today");
    for (let i = 0; i < 20; i++) buildUiState(db, input);
    (globalThis as { gc?: () => void }).gc?.();
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const a = performance.now();
      buildUiState(db, { ...input, now: now + i });
      times.push(performance.now() - a);
    }
    times.sort((x, y) => x - y);
    console.log(`[bench] buildUiState: p50 ${pct(times, 50).toFixed(3)} ms, p95 ${pct(times, 95).toFixed(3)} ms, max ${times[times.length - 1].toFixed(3)} ms over ${times.length} builds`);
    console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
    assert.ok(pct(times, 95) < 10 * SLACK, `p95 ${pct(times, 95).toFixed(3)} ms`);
  } finally {
    db.close();
  }
});

/** Each side runs in blocks of this long, interleaved, so the poller has time to poll and rebuild many times. */
const BLOCK_MS = 1_500;
const BLOCKS = 4;

test("the PreToolUse hook over align-d's socket while a surface polls /ui/state at 10 Hz: p99 under 25 ms, and no worse than 1.2x with no poller", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repos = Array.from({ length: 4 }, (_, i) => fakeWorktreeRepo(`synthetic-ui-bench-${i}`, "main", base).main);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null, ui: { confirm: fakeConfirm({ mode: "terminal" }) } });
  try {
    const db = d.ctx.db;
    const home = d.ctx.layout.home;
    seedUiBench(db, Date.now());
    const socket = d.socketPath!;
    const commands = ["npm test", "ls -la", "git status", "npm run build"];
    const body = (i: number): string => {
      const s = i % 20;
      const cwd = repos[s % repos.length];
      return JSON.stringify({ session_id: `synthetic-ui-bench-${s}`, cwd, tool_name: "Bash", tool_input: { command: commands[i % commands.length] }, tool_use_id: `synthetic-ui-bench-call-${i}` });
    };
    let answered = 0;
    const hook = async (i: number): Promise<number> => {
      const a = performance.now();
      const reply = await observeHook(socket, "claude", "PreToolUse", body(i), null, true, true, false, home);
      const ms = performance.now() - a;
      if (reply === null || !reply.denial) answered++;
      return ms;
    };
    // The poller: GET /ui/state every 100 ms over the same socket, as `align top` and the browser page do. Polls start
    // on an absolute 100 ms grid from the block's start (a late timer does not push every later poll back, and a slot
    // missed while the event loop was busy is skipped, not made up in a burst). `started` counts polls begun; each
    // block waits for its polls in flight before the next block, so none spills into a block without the poller.
    let polls = 0;
    let started = 0;
    let pollErrors = 0;
    let polling = false;
    let pollTimer: NodeJS.Timeout | null = null;
    const inFlight = new Set<Promise<void>>();
    const pollOnce = (): Promise<void> =>
      new Promise((resolve) => {
        const req = http.request({ socketPath: socket, path: "/ui/state", method: "GET" }, (res) => {
          res.resume();
          res.on("end", () => {
            if (res.statusCode === 200) polls++;
            else pollErrors++;
            resolve();
          });
        });
        req.on("error", () => {
          pollErrors++;
          resolve();
        });
        req.end();
      });
    const startPoller = () => {
      polling = true;
      const t0 = Date.now();
      let slot = 0;
      const tick = () => {
        if (!polling) return;
        started++;
        const p = pollOnce();
        inFlight.add(p);
        void p.then(() => inFlight.delete(p));
        slot = Math.max(slot + 1, Math.floor((Date.now() - t0) / 100) + 1);
        pollTimer = setTimeout(tick, Math.max(0, t0 + slot * 100 - Date.now()));
      };
      tick();
    };
    const stopPoller = () => {
      polling = false;
      if (pollTimer) clearTimeout(pollTimer);
    };

    let i = 0;
    for (let w = 0; w < 300; w++) await hook(i++);
    const without: number[] = [];
    const withPoller: number[] = [];
    let pollMs = 0;
    // Interleaved blocks of equal length, so a busy moment on the machine lands on both sides alike.
    for (let b = 0; b < BLOCKS; b++) {
      (globalThis as { gc?: () => void }).gc?.();
      let until = Date.now() + BLOCK_MS;
      while (Date.now() < until) without.push(await hook(i++));
      const blockStart = Date.now();
      until = blockStart + BLOCK_MS;
      startPoller();
      while (Date.now() < until) withPoller.push(await hook(i++));
      stopPoller();
      pollMs += Date.now() - blockStart;
      await Promise.all([...inFlight]);
    }
    without.sort((x, y) => x - y);
    withPoller.sort((x, y) => x - y);
    console.log(`[bench] hook PreToolUse, no poller: p50 ${pct(without, 50).toFixed(3)} ms, p99 ${pct(without, 99).toFixed(3)} ms over ${without.length}`);
    console.log(`[bench] hook PreToolUse, /ui/state at 10 Hz: p50 ${pct(withPoller, 50).toFixed(3)} ms, p99 ${pct(withPoller, 99).toFixed(3)} ms over ${withPoller.length}; ${started} polls in ${pollMs} ms`);
    console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
    assert.equal(answered, i, "every hook call was answered and none was refused");
    assert.equal(pollErrors, 0);
    assert.equal(polls, started, "every poll begun was answered");
    // That the poller ran at all, not its timing: half the 10 Hz slots (a third of that with CI set) is load enough
    // for the 1.2x comparison below, and a loaded machine that skips slots does not fail the bench for it.
    assert.ok(started >= (Math.floor(pollMs / 100) * 0.5) / SLACK, `the poller ran: ${started} polls in ${pollMs} ms`);
    assert.ok(pct(withPoller, 99) < 25 * SLACK, `p99 with the poller ${pct(withPoller, 99).toFixed(3)} ms`);
    assert.ok(pct(withPoller, 99) <= 1.2 * pct(without, 99), `p99 with the poller ${pct(withPoller, 99).toFixed(3)} ms against ${pct(without, 99).toFixed(3)} ms without`);
  } finally {
    await d.close();
  }
});
