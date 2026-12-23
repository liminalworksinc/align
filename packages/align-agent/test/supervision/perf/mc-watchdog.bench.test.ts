// Benchmark (D24, PLAN PR 5 task 13): the Mission Control watchdog (workers/watchdog.ts) at its limit of 100 active
// watches, and the hook path while it runs. The watches are 20 processes, 15 files watched for a change, 15 log files
// watched for a line, 20 sessions, 20 GitHub pull requests and CI runs, and 10 cloud VM leases whose owners have been
// idle for three hours. Every repository, session, file, process id, pull request, VM name, zone and project is
// SYNTHETIC. GitHub, Google Cloud, the desktop notifier and the process check are fakes that answer at once, so no
// port latency is in any number here; nothing starts a program or opens a connection.
//
// Three cases:
//   1. On the hook bench ledger (seedHookBench: 100,000 events), one watchdogPass with every watch and every scan due
//      takes under 20 ms: the first pass of a worker, and the 99th percentile of 100 more (the slowest is printed).
//      The injected clock moves ten minutes between passes, longer than every poll interval, so each pass checks
//      50 local rows (its cap), starts 2 probes (its cap) and runs every scan. The longest stretch of synchronous
//      work in a pass (max_slice_ms, what a hook can wait behind) is reported and kept under 15 ms, and so is a whole
//      notification drain. At align-d's one pass and one drain a second the two together hold the thread for under
//      1 percent of the time, so fewer than 1 hook in 100 can wait for them.
//   2. handleHook PreToolUse on the same ledger, the hook bench harness: 1,000 calls with a pass and a drain run before
//      every tenth one, against 1,000 calls with the watchdog still, in turns of 100. Both stay under the hook limits
//      (p50 5 ms, p99 25 ms) and the median does not move. The calls made right after a pass are also reported on
//      their own: they run on cold processor caches, as a hook that arrives after any other work does.
//   3. The whole round trip a hook client makes, over align-d's private socket, while passes and drains run on
//      align-d's thread with a 10 ms pause between them (align-d itself runs one a second), each pass with its 50
//      local rows due: still p50 under 5 ms and p99 under 25 ms.
// Run it alone (npm run test:supervision:perf): wall-clock percentiles measured beside other test files also measure
// how busy the machine is. With CI set, the limits are relaxed 3x.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../../../src/supervision/db/open.ts";
import { startDaemon } from "../../../src/supervision/daemon.ts";
import { setLeaseGate } from "../../../src/supervision/engine/leases.ts";
import { ingestEvent } from "../../../src/supervision/engine/ingest.ts";
import { MAX_ACTIVE_WATCHES, addWatch } from "../../../src/supervision/engine/watches.ts";
import { handleHook } from "../../../src/supervision/hooks/handler.ts";
import {
  LOCAL_MAX_PER_PASS, PROBES_IN_FLIGHT_MAX, WATCHDOG_INTERVAL_MS, drainNotifications, newWatchdogState, watchdogPass,
  type MissionControlPorts, type PassReport, type WatchdogState,
} from "../../../src/supervision/workers/watchdog.ts";
import { observeHook } from "../../../src/supervision/workspace-hook.ts";
import { fakeCloud, fakeDaemon, fakeGithub, fakeKill, fakeNotify, fakePorts, type FakeDaemon, type FakeGithub, type FakeCloud } from "../mc-support/fake-ports.ts";
import { fakeWorktreeRepo } from "../mc-support/fixtures.ts";
import { fmt, hookInput, pct, seedHookBench, type HookBench } from "../mc-support/hook-bench.ts";
import { T0, tmpDir } from "../helpers.ts";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = T0;
const SLACK = process.env.CI ? 3 : 1;
const REPO = "octo-org/demo-repo";
const posixOnly = { skip: process.platform === "win32" ? "align-d's private socket is a Unix socket (no Windows runner)" : false };

/** How many watches of each kind seedWatches adds: 100 in all, the most that can be active at once. */
const COUNTS = { pid: 20, file_mtime: 15, file_regex: 15, session_done: 10, session_idle: 10, github_pr: 12, github_ci: 8, cloud_vm_lease: 10 } as const;
const LOCAL = COUNTS.pid + COUNTS.file_mtime + COUNTS.file_regex + COUNTS.session_done + COUNTS.session_idle;

interface WatchBench {
  db: Db;
  daemon: FakeDaemon;
  ports: MissionControlPorts;
  state: WatchdogState;
  github: FakeGithub;
  cloud: FakeCloud;
  /** The log files of the file_regex watches. */
  logs: string[];
  pass(now: number): Promise<PassReport>;
  drain(now: number): Promise<{ sent: number; failed: number; suppressed: number }>;
  /** One more line in every watched log, so the next pass has new text to match. Never a matching line. */
  appendLogs(n: number): void;
}

const logLine = (n: number): string => `2026-01-01T00:00:00Z INFO synthetic worker step ${n} finished in 12 ms\n`;

/**
 * 100 active watches on `db`, added the way a person's command and ingest add them (addWatch, and registerLeases
 * through ingestEvent), and a watchdog with fake ports to check them.
 * - `sessions`: 20 sessions the ledger knows. The first 10 get a session_done watch, the others a session_idle one of
 *   24 hours, so none fires while the sessions keep working.
 * - `dir`: an empty folder for the watched files (it is not a git repository, so the lease sessions join no bench
 *   mission).
 * - `leaseAt`: when the commands that created the VMs ran, three hours before the first pass: their sessions have
 *   been idle since, so every lease check asks the cloud port, which says each machine is still up.
 */
function seedWatches(db: Db, home: string, o: { sessions: string[]; dir: string; now: number; leaseAt: number }): WatchBench {
  assert.equal(o.sessions.length, COUNTS.session_done + COUNTS.session_idle);
  const person = { created_by: "human_cli" as const, ttl_ms: 7 * DAY };
  fs.mkdirSync(o.dir, { recursive: true });
  for (let i = 0; i < COUNTS.pid; i++) addWatch(db, { kind: "pid", target: { pid: 40_000 + i }, ...person }, o.now);
  for (let i = 0; i < COUNTS.file_mtime; i++) {
    const file = path.join(o.dir, `build-${i}.out`);
    fs.writeFileSync(file, "synthetic build output\n");
    addWatch(db, { kind: "file_mtime", target: { path: file }, ...person }, o.now);
  }
  const logs: string[] = [];
  for (let i = 0; i < COUNTS.file_regex; i++) {
    const file = path.join(o.dir, `run-${i}.log`);
    fs.writeFileSync(file, Array.from({ length: 400 }, (_, n) => logLine(n)).join(""));
    logs.push(file);
    // Two in three are a person's regular expression, the rest a literal.
    addWatch(db, { kind: "file_regex", target: i % 3 ? { path: file, regex: "ERROR: .*timeout" } : { path: file, contains: "SYNTHETIC-DONE" }, ...person }, o.now);
  }
  o.sessions.forEach((session_id, i) => {
    if (i < COUNTS.session_done) addWatch(db, { kind: "session_done", target: { session_id }, ...person }, o.now);
    else addWatch(db, { kind: "session_idle", target: { session_id, idle_minutes: 1_440 }, ...person }, o.now);
  });
  for (let i = 0; i < COUNTS.github_pr; i++) addWatch(db, { kind: "github_pr", target: { repo: REPO, pr: 12 + i }, ...person }, o.now);
  for (let i = 0; i < COUNTS.github_ci; i++) addWatch(db, { kind: "github_ci", target: { repo: REPO, run_id: 9_001 + i }, ...person }, o.now);
  // Leases are kept only while Mission Control is on; this bench measures the service with it on.
  setLeaseGate(db, () => true);
  for (let i = 0; i < COUNTS.cloud_vm_lease; i++) {
    const cmd = i % 5 === 4
      ? `gcloud compute tpus tpu-vm create tpu-test-${i} --zone=us-central1-b --project=demo-project-1`
      : `gcloud compute instances create gpu-test-${i} --zone=us-central1-a --project=demo-project-1 --machine-type=g2-standard-8`;
    ingestEvent(db, { ts: o.leaseAt, session_id: `synthetic-lease-owner-${i}`, harness: "claude-code", cwd: o.dir, kind: "shell", target: cmd, status: "ok" }, o.leaseAt);
  }
  const byKind = Object.fromEntries((db.prepare("SELECT kind, COUNT(*) AS n FROM watches WHERE status = 'active' GROUP BY kind").all() as { kind: string; n: number }[]).map((r) => [r.kind, Number(r.n)]));
  assert.deepEqual(byKind, { ...COUNTS }, "every watch was accepted, the leases through ingest");
  assert.equal(Object.values(byKind).reduce((a, b) => a + b, 0), MAX_ACTIVE_WATCHES);

  const github = fakeGithub({
    pull: { ok: true, value: { state: "open", merged: false, head_sha: "a".repeat(40), head_ref: "feat-x", title: "Synthetic pull request" } },
    checks: { ok: true, value: { total: 5, pending: 2, failed: [], passed: 3 } },
    run: { ok: true, value: { status: "in_progress", conclusion: null, head_sha: "b".repeat(40), name: "unit-tests" } },
  });
  // Every machine is up and was made by the command Align saw, so its lease stays active and is asked about again.
  const cloud = fakeCloud((spec) => ({ ok: true, state: spec.resource === "tpu" ? "READY" : "RUNNING", created_at_ms: o.leaseAt }));
  const ports = fakePorts({ github, cloud, notify: fakeNotify(), kill: fakeKill() });
  const daemon = fakeDaemon(db, home);
  const state = newWatchdogState();
  return {
    db, daemon, ports, state, github, cloud, logs,
    pass: (now) => watchdogPass(daemon.ctx, ports, state, now),
    drain: (now) => drainNotifications(daemon.ctx, ports, state, now),
    appendLogs: (n) => {
      for (const file of logs) fs.appendFileSync(file, logLine(n));
    },
  };
}

const activeWatches = (db: Db): number => Number((db.prepare("SELECT COUNT(*) AS n FROM watches WHERE status = 'active'").get() as { n: number }).n);
const mean = (t: number[]): number => t.reduce((a, b) => a + b, 0) / t.length;
const loadLine = (): string => `[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`;

let bench: HookBench | null = null;
let rigged: WatchBench | null = null;
/** The clock of the first two cases. It starts three hours after the lease commands and only moves forward. */
let clock = NOW + 3 * HOUR;

/** The hook bench ledger with the 100 watches on it (built once for the first two cases). */
function rig(): { b: HookBench; w: WatchBench } {
  bench ??= seedHookBench();
  const b = bench;
  if (!rigged) {
    // Each watched session did something at NOW, so the 24-hour idle watches stay quiet for the whole run.
    for (const s of b.sessions) ingestEvent(b.db, { ts: NOW, session_id: s.session_id, harness: s.harness, repo_root: s.repo_root, git_branch: s.git_branch, kind: "file_read", target: path.join(s.repo_root, "README.md"), status: "ok" }, NOW);
    rigged = seedWatches(b.db, b.home, { sessions: b.sessions.map((s) => s.session_id), dir: tmpDir("align-mc-watchbench-"), now: NOW, leaseAt: NOW });
  }
  return { b, w: rigged };
}

test("100 active watches on a 100,000-event ledger: one watchdogPass with every watch and scan due takes under 20 ms, in stretches of under 15 ms", async () => {
  const { b, w } = rig();
  // Ten minutes and a second: longer than every poll interval (15 s local, 60 s GitHub, 10 minutes for a lease) and
  // every scan interval, so each pass finds all 100 rows and every scan due. The 110 passes span 18.4 hours of this
  // clock: inside the 24 hours of the idle watches and the 7 days every watch lasts, so no row ends on its own.
  const STEP = 10 * MIN + SEC;
  const WARM = 10;
  const PASSES = 100;
  // The first pass of a worker: nothing is remembered, so every log is read from its tail and every scan runs first.
  const coldStart = performance.now();
  const cold = await w.pass(clock);
  const coldMs = performance.now() - coldStart;
  const coldSlice = w.state.max_slice_ms;
  assert.equal(cold.local_checked, LOCAL_MAX_PER_PASS);
  assert.equal(cold.local_deferred, LOCAL - LOCAL_MAX_PER_PASS);
  assert.equal(cold.probes_started, PROBES_IN_FLIGHT_MAX);
  await w.drain(clock);

  const passMs: number[] = [];
  const drainMs: number[] = [];
  const total = { local: 0, probes: 0, applied: 0, slices: 0, triggered: 0, failed: 0 };
  /** Alerts in the warm-up passes, which are not timed. */
  let warmTriggered = 0;
  for (let i = 0; i < WARM + PASSES; i++) {
    clock += STEP;
    w.appendLogs(i);
    if (i === WARM) {
      (globalThis as { gc?: () => void }).gc?.();
      w.state.max_slice_ms = 0;
    }
    const a = performance.now();
    const rep = await w.pass(clock);
    const mid = performance.now();
    await w.drain(clock);
    const end = performance.now();
    if (i < WARM) {
      warmTriggered += rep.triggered;
      continue;
    }
    passMs.push(mid - a);
    drainMs.push(end - mid);
    total.local += rep.local_checked;
    total.probes += rep.probes_started;
    total.applied += rep.probes_applied;
    total.slices += rep.slices;
    total.triggered += rep.triggered;
    total.failed += rep.failed;
  }
  const maxSlice = w.state.max_slice_ms;
  const share = (mean(passMs) + mean(drainMs)) / WATCHDOG_INTERVAL_MS;
  passMs.sort((x, y) => x - y);
  drainMs.sort((x, y) => x - y);
  const counts = b.db.prepare("SELECT (SELECT COUNT(*) FROM exec_events) AS ev, (SELECT COUNT(*) FROM notifications) AS notices").get() as { ev: number; notices: number };
  console.log(`[bench] watchdogPass, 100 active watches, every watch and scan due, ${counts.ev} events in the ledger: ${fmt(passMs)} over ${PASSES} passes; the first pass of the worker took ${coldMs.toFixed(3)} ms`);
  console.log(`[bench] longest stretch of synchronous work (max_slice_ms): ${maxSlice.toFixed(3)} ms over the ${PASSES} passes, ${coldSlice.toFixed(3)} ms in the first pass; ${(total.slices / PASSES).toFixed(2)} stretches a pass`);
  console.log(`[bench] each pass: ${total.local / PASSES} local checks, ${total.probes / PASSES} probes started; drainNotifications after it: ${fmt(drainMs)}; ${counts.notices} notification rows`);
  console.log(`[bench] at one pass and one drain a second the watchdog holds align-d's thread ${(share * 100).toFixed(3)} percent of the time`);
  console.log(loadLine());
  // Every pass did the most a pass may do.
  assert.equal(total.local, PASSES * LOCAL_MAX_PER_PASS, "50 local rows checked in every pass");
  assert.equal(total.probes, PASSES * PROBES_IN_FLIGHT_MAX, "2 probes started in every pass");
  assert.equal(total.applied, PASSES * PROBES_IN_FLIGHT_MAX, "every probe's answer was applied inside its pass");
  // The only thing that fires is each lease's alert, once (the machine is up, its owner idle), and it leaves the
  // lease active: every lease alerts exactly once over the run, the first pass and the warm-up included, and each alert is
  // one high notice queued for the person. Nothing fails and no step throws.
  assert.equal(cold.triggered + warmTriggered + total.triggered, COUNTS.cloud_vm_lease, `${cold.triggered} alerts in the first pass, ${warmTriggered} in the warm-up and ${total.triggered} in the timed passes`);
  assert.ok(total.triggered > 0, "leases alert in the timed passes too, so their probes are part of what was timed");
  const leaseAlerts = Number((b.db.prepare("SELECT COUNT(DISTINCT dedupe_key) AS n FROM notifications WHERE source_type = 'watch' AND severity = 'high' AND dedupe_key LIKE 'wt:%:running'").get() as { n: number }).n);
  assert.equal(leaseAlerts, COUNTS.cloud_vm_lease, "one high notice per lease");
  assert.deepEqual([total.failed, w.state.errors], [0, 0]);
  assert.equal(activeWatches(b.db), MAX_ACTIVE_WATCHES);
  assert.ok(w.github.calls.length > 0 && w.cloud.calls.length > 0, "GitHub and the cloud port were both asked");
  assert.ok(coldMs < 20 * SLACK, `the first pass took ${coldMs.toFixed(3)} ms`);
  assert.ok(pct(passMs, 99) < 20 * SLACK, `pass p99 ${pct(passMs, 99).toFixed(3)} ms`);
  assert.ok(maxSlice < 15 * SLACK, `longest stretch ${maxSlice.toFixed(3)} ms`);
  // A drain shows banners through the notifier and rewrites status.json when the badge changes; all of it under 15 ms.
  assert.ok(pct(drainMs, 99) < 15 * SLACK, `drain p99 ${pct(drainMs, 99).toFixed(3)} ms`);
  // Under 1 percent of the thread's time: fewer than 1 hook in 100 can arrive while the watchdog holds it, so the
  // watchdog cannot move the 99th percentile of the hook's answer time.
  assert.ok(share < 0.01, `the pass and the drain hold the thread ${(share * 100).toFixed(3)} percent of a second`);
});

test("handleHook PreToolUse with a watchdog pass and a drain before every tenth call: p50 under 5 ms and p99 under 25 ms, the median as with the watchdog still", async () => {
  const { b, w } = rig();
  const WARM = 200;
  const TURN = 100;
  const CALLS = 1_000;
  /** Calls between two passes. align-d runs a pass a second; a busy session sends a few hooks in that time. */
  const EVERY = 10;
  // 15 seconds between passes: every local row is due each time (50 checked), GitHub rows once a minute.
  const STEP = 15 * SEC;
  const on: number[] = [];
  const off: number[] = [];
  /** The calls made right after a pass, which are also in `on`. */
  const first: number[] = [];
  let passes = 0;
  let checked = 0;
  let n = 0;
  const hook = (...out: number[][]): void => {
    const s = b.sessions[n % b.sessions.length];
    const input = hookInput(s, "PreToolUse", 1_000_000 + n);
    n += 1;
    const a = performance.now();
    handleHook(b.db, b.home, input, (clock += 50), true);
    const ms = performance.now() - a;
    for (const list of out) list.push(ms);
  };
  const watchdog = async (): Promise<void> => {
    clock += STEP;
    w.appendLogs(passes);
    checked += (await w.pass(clock)).local_checked;
    await w.drain(clock);
    passes += 1;
  };
  for (let i = 0; i < WARM; i++) {
    if (i % EVERY === 0) await watchdog();
    hook();
  }
  passes = 0;
  checked = 0;
  (globalThis as { gc?: () => void }).gc?.();
  // Turns of 100 calls, the watchdog still and running by turns, so a busy stretch of the machine falls on both.
  for (let turn = 0; on.length < CALLS || off.length < CALLS; turn++) {
    const running = turn % 2 === 1;
    for (let i = 0; i < TURN; i++) {
      if (!running) hook(off);
      else if (i % EVERY === 0) {
        await watchdog();
        hook(on, first);
      } else hook(on);
    }
  }
  on.sort((x, y) => x - y);
  off.sort((x, y) => x - y);
  first.sort((x, y) => x - y);
  console.log(`[bench] handleHook PreToolUse, a watchdog pass and drain before every tenth call (100 active watches): ${fmt(on)}; with the watchdog still: ${fmt(off)}`);
  console.log(`[bench] the ${first.length} calls made right after a pass: ${fmt(first)}; ${passes} passes, ${(checked / passes).toFixed(1)} local checks a pass`);
  console.log(loadLine());
  assert.equal(on.length, CALLS);
  assert.equal(off.length, CALLS);
  assert.equal(passes, CALLS / EVERY);
  assert.equal(checked, passes * LOCAL_MAX_PER_PASS, "every pass checked 50 local rows");
  assert.equal(activeWatches(b.db), MAX_ACTIVE_WATCHES, "the 100 watches are still active");
  assert.equal(w.state.errors, 0);
  assert.ok(pct(on, 50) < 5 * SLACK, `p50 ${pct(on, 50).toFixed(3)} ms`);
  assert.ok(pct(on, 99) < 25 * SLACK, `p99 ${pct(on, 99).toFixed(3)} ms`);
  assert.ok(pct(first, 99) < 25 * SLACK, `p99 of the calls right after a pass ${pct(first, 99).toFixed(3)} ms`);
  // The hook's own work is not slower on a ledger the watchdog writes to: the median within 10 percent, with 0.05 ms
  // of room for the clock (the median is a few tenths of a millisecond).
  assert.ok(pct(on, 50) <= pct(off, 50) * 1.1 + 0.05 * SLACK, `p50 ${pct(on, 50).toFixed(3)} ms with the watchdog, ${pct(off, 50).toFixed(3)} ms without`);
  // PLAN PR 5 task 13: the hook's p99 is unchanged while the watchdog runs, not only under the absolute 25 ms. Within
  // a quarter of the p99 with the watchdog still, with 1 ms of room for the tail of 1,000 calls.
  assert.ok(pct(on, 99) <= pct(off, 99) * 1.25 + 1 * SLACK, `p99 ${pct(on, 99).toFixed(3)} ms with the watchdog, ${pct(off, 99).toFixed(3)} ms without`);
});

const SOCKET_TURN = 500;
const SOCKET_CALLS = 3_000;

test(`${SOCKET_CALLS.toLocaleString("en-US")} PreToolUse requests over align-d's private socket while a watchdog pass runs on its thread about every 12 ms (100 active watches): p50 under 5 ms, p99 under 25 ms`, posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repos = Array.from({ length: 4 }, (_, i) => fakeWorktreeRepo(`synthetic-watchdog-${i}`, "main", base).main);
  // Mission Control's own timers stay off: this case runs the passes itself, about a hundred times as often.
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null, missionControl: false });
  let running = false;
  let loop: Promise<void> | null = null;
  try {
    const db = d.ctx.db;
    const home = d.ctx.layout.home;
    const socket = d.socketPath!;
    const SESSIONS = 20;
    const commands = ["npm test", "ls -la", "git status", "npm run build"];
    const body = (i: number): string => {
      const s = i % SESSIONS;
      const cwd = repos[s % repos.length];
      return i % 5 === 4
        ? JSON.stringify({ session_id: `synthetic-watchdog-${s}`, cwd, tool_name: "Read", tool_input: { file_path: path.join(cwd, "README.md") }, tool_use_id: `synthetic-watchdog-call-${i}` })
        : JSON.stringify({ session_id: `synthetic-watchdog-${s}`, cwd, tool_name: "Bash", tool_input: { command: commands[i % commands.length] }, tool_use_id: `synthetic-watchdog-call-${i}` });
    };
    let answered = 0;
    let n = 0;
    const call = async (out: number[] | null): Promise<void> => {
      const i = n++;
      const a = performance.now();
      const reply = await observeHook(socket, "claude", "PreToolUse", body(i), null, true, true, false, home);
      out?.push(performance.now() - a);
      if (reply) answered++;
    };
    // The warm-up makes the 20 sessions the watches name.
    for (let i = 0; i < 500; i++) await call(null);
    const now = Date.now();
    const w = seedWatches(db, home, { sessions: Array.from({ length: SESSIONS }, (_, s) => `synthetic-watchdog-${s}`), dir: path.join(base, "watched"), now, leaseAt: now - 3 * HOUR });

    // The watchdog's clock runs ahead of the wall clock, 15 seconds a pass, so every local row is due in every pass
    // (50 checked) while the hooks record at the real time.
    let passClock = now;
    let passes = 0;
    let checked = 0;
    const passMs: number[] = [];
    const start = (): void => {
      running = true;
      loop = (async () => {
        while (running) {
          passClock += 15 * SEC;
          w.appendLogs(passes);
          const a = performance.now();
          checked += (await w.pass(passClock)).local_checked;
          await w.drain(passClock);
          passMs.push(performance.now() - a);
          passes += 1;
          await sleep(10);
        }
      })();
    };
    const stop = async (): Promise<void> => {
      running = false;
      await loop;
      loop = null;
    };
    // A first pass before anything is timed: it reads every log from its tail.
    await w.pass(passClock);
    w.state.max_slice_ms = 0;
    answered = 0;
    (globalThis as { gc?: () => void }).gc?.();
    const on: number[] = [];
    const off: number[] = [];
    for (let turn = 0; on.length < SOCKET_CALLS || off.length < SOCKET_CALLS; turn++) {
      const withWatchdog = turn % 2 === 1;
      if (withWatchdog) start();
      for (let i = 0; i < SOCKET_TURN; i++) await call(withWatchdog ? on : off);
      if (withWatchdog) await stop();
    }
    on.sort((x, y) => x - y);
    off.sort((x, y) => x - y);
    passMs.sort((x, y) => x - y);
    console.log(`[bench] observeHook PreToolUse over the private socket while the watchdog runs (100 active watches, a pass and a drain about every ${(10 + mean(passMs)).toFixed(0)} ms): ${fmt(on)}; with the watchdog still: ${fmt(off)}`);
    console.log(`[bench] ${passes} passes while the requests ran, ${(checked / Math.max(1, passes)).toFixed(1)} local checks a pass; pass and drain together: ${fmt(passMs)}; longest stretch of synchronous work ${w.state.max_slice_ms.toFixed(3)} ms`);
    console.log(`[bench] a request that waits for the whole of the longest stretch: ${(pct(off, 99) + w.state.max_slice_ms).toFixed(3)} ms (p99 with the watchdog still plus that stretch)`);
    console.log(loadLine());
    assert.equal(answered, 2 * SOCKET_CALLS, "align-d answered every request");
    assert.ok(passes >= 20, `the watchdog ran while the requests did (${passes} passes)`);
    assert.equal(checked, passes * LOCAL_MAX_PER_PASS, "every pass checked 50 local rows");
    assert.equal(activeWatches(db), MAX_ACTIVE_WATCHES, "the 100 watches are still active");
    assert.equal(w.state.errors, 0);
    assert.ok(pct(on, 50) < 5 * SLACK, `p50 ${pct(on, 50).toFixed(3)} ms`);
    assert.ok(pct(on, 99) < 25 * SLACK, `p99 ${pct(on, 99).toFixed(3)} ms`);
    // Against the p99 with the watchdog still: a request waits at most for the one stretch of the watchdog's work that
    // holds the thread when it arrives, so the tail grows by no more than the longest stretch (with 1 ms of room).
    assert.ok(pct(on, 99) <= pct(off, 99) + w.state.max_slice_ms + 1 * SLACK, `p99 ${pct(on, 99).toFixed(3)} ms with the watchdog, ${pct(off, 99).toFixed(3)} ms without, longest stretch ${w.state.max_slice_ms.toFixed(3)} ms`);
  } finally {
    running = false;
    await loop;
    await d.close();
  }
});
