// Benchmark (D24, PLAN PR 3 task 18, spec 1.2.2): the whole PreToolUse round trip a hook client makes with Mission
// Control locks live: observeHook posts the call over align-d's private socket, align-d records it and runs the mission
// guard, and the client reads the answer. align-d runs in this process on a private socket under /tmp/align-mc-* (the
// macOS socket path limit), with 20 live modes and 10 boundaries. PR 4 adds a second case with 40 live lanes of 5 lease
// globs each, where file edits go through the lease layer over the same socket. Every repository, session, command,
// lane and term is SYNTHETIC. Run it alone (npm run test:supervision:perf): wall-clock percentiles measured beside
// other test files also measure how busy the machine is. With CI set, the limits are relaxed 3x.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon } from "../../../src/supervision/daemon.ts";
import { addBoundary, type BoundaryConfig, type BoundaryKind } from "../../../src/supervision/engine/boundaries.ts";
import { nullProofVerifier } from "../../../src/supervision/engine/confirm.ts";
import { writeLockMirror } from "../../../src/supervision/engine/lock-mirror.ts";
import { liveModes, setMode, type Targets } from "../../../src/supervision/engine/modes.ts";
import { LOCKED_OBSERVATION_TIMEOUT_MS, observeHook, observationTimeout } from "../../../src/supervision/workspace-hook.ts";
import { fakeWorktreeRepo } from "../mc-support/fixtures.ts";

const N = 10_000;
const WARMUP = 500;
const SESSIONS = 20;
const SLACK = process.env.CI ? 3 : 1;
const posixOnly = { skip: process.platform === "win32" ? "align-d's private socket is a Unix socket (no Windows runner)" : false };

const BOUNDARIES: [BoundaryKind, BoundaryConfig, "block" | "approve" | "observe"][] = [
  ["require_approval_external_send", {}, "approve"],
  ["require_approval_external_send", { channels: ["slack"] }, "block"],
  ["require_approval_public_push", {}, "approve"],
  ["deny_outbound_terms", { terms: ["Synthetic Corp", "Project Synthetic"] }, "block"],
  ["deny_outbound_terms", { terms: ["synthetic-codename"], channels: ["email"] }, "observe"],
  ["deny_em_dash_external", {}, "block"],
  ["deny_em_dash_external", { surfaces: ["docs"] }, "observe"],
  ["deny_secrets_and_local_paths", {}, "block"],
  ["deny_destructive_shell", {}, "block"],
  ["deny_destructive_shell", { protected_branches: ["release/*"] }, "block"],
];

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

test(`${N.toLocaleString("en-US")} PreToolUse requests through observeHook over align-d's private socket, 20 modes and 10 boundaries live: p50 under 5 ms, p99 under 25 ms`, posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repos = Array.from({ length: 4 }, (_, i) => fakeWorktreeRepo(`synthetic-socket-${i}`, "main", base).main);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    const db = d.ctx.db;
    const home = d.ctx.layout.home;
    const now = Date.now();
    // Draft only on each repository (the bench calls are local runs and reads, so each is checked and allowed) and
    // design only on 16 sessions that do not post here: 20 live modes. Ten boundaries of every kind.
    for (const repo of repos) setMode(db, { scope: "repo", target_id: repo, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
    for (let i = 0; i < 16; i++) setMode(db, { scope: "session", target_id: `synthetic-socket-other-${i}`, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
    for (const [kind, config, enforcement] of BOUNDARIES) addBoundary(db, kind, config, enforcement, "human_cli", now);
    writeLockMirror(db, home, nullProofVerifier(), now);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM scope_modes WHERE active = 1").get() as { n: number }).n), 20);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM permanent_boundaries WHERE active = 1").get() as { n: number }).n), 10);
    assert.ok(fs.existsSync(path.join(home, "mission-locks.json")));
    // With the mirror there, each timed call waits up to the locked wait for align-d (not the 75 ms unlocked one).
    assert.equal(observationTimeout(true, home), LOCKED_OBSERVATION_TIMEOUT_MS);

    const socket = d.socketPath!;
    const commands = ["npm test", "ls -la", "git status", "npm run build"];
    const body = (i: number): string => {
      const s = i % SESSIONS;
      const cwd = repos[s % repos.length];
      return i % 5 === 4
        ? JSON.stringify({ session_id: `synthetic-socket-${s}`, cwd, tool_name: "Read", tool_input: { file_path: path.join(cwd, "README.md") }, tool_use_id: `synthetic-socket-call-${i}` })
        : JSON.stringify({ session_id: `synthetic-socket-${s}`, cwd, tool_name: "Bash", tool_input: { command: commands[i % commands.length] }, tool_use_id: `synthetic-socket-call-${i}` });
    };
    let evaluated = 0;
    let denied = 0;
    const call = async (i: number): Promise<void> => {
      const reply = await observeHook(socket, "claude", "PreToolUse", body(i), null, true, true, false, home);
      if (reply?.evaluated) evaluated++;
      if (reply?.denial) denied++;
    };
    for (let i = 0; i < WARMUP; i++) await call(i);
    // The timed calls are checked against the draft-only lock of their repository: each bench session matches it as
    // align-d recorded the session (repository key from its cwd). Without this, a key mismatch would time a path where
    // no mode applies and still pass.
    for (let s = 0; s < SESSIONS; s++) {
      const t = db.prepare("SELECT session_id, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(`synthetic-socket-${s}`) as unknown as Targets | undefined;
      assert.ok(t, `align-d recorded synthetic-socket-${s}`);
      assert.deepEqual(liveModes(db, nullProofVerifier(), { ...t }, now).map((r) => r.mode), ["draft_only"], `synthetic-socket-${s}`);
    }
    evaluated = 0;
    denied = 0;
    (globalThis as { gc?: () => void }).gc?.();
    const times: number[] = [];
    for (let i = 0; i < N; i++) {
      const a = performance.now();
      await call(WARMUP + i);
      times.push(performance.now() - a);
    }
    times.sort((x, y) => x - y);
    console.log(`[bench] observeHook PreToolUse over the private socket, 20 modes and 10 boundaries live: p50 ${pct(times, 50).toFixed(3)} ms, p99 ${pct(times, 99).toFixed(3)} ms, max ${times[times.length - 1].toFixed(3)} ms over ${N} requests`);
    console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
    assert.equal(evaluated, N, `align-d checked every call (none fell back to the client's own check after its ${LOCKED_OBSERVATION_TIMEOUT_MS} ms locked wait)`);
    assert.equal(denied, 0, "no bench call breaks a lock");
    const recorded = Number((db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id LIKE 'synthetic-socket-%'").get() as { n: number }).n);
    assert.ok(recorded >= N, `align-d recorded the calls (${recorded})`);
    // The mode layer ran on this path: a commit on main in a draft-only repository is refused by the mode itself over
    // the same socket (no boundary refuses a local commit, so only the mode can give this text).
    const commit = await observeHook(socket, "claude", "PreToolUse", JSON.stringify({
      session_id: "synthetic-socket-commit", cwd: repos[0], tool_name: "Bash", tool_input: { command: "git commit -m \"synthetic change\"" }, tool_use_id: "synthetic-socket-commit-1",
    }), null, true, true, false, home);
    assert.match(commit?.denial ?? "", /^Align: this repository is set to draft only, so committing to a protected branch is not allowed\./, JSON.stringify(commit));
    assert.ok(pct(times, 50) < 5 * SLACK, `p50 ${pct(times, 50).toFixed(3)} ms`);
    assert.ok(pct(times, 99) < 25 * SLACK, `p99 ${pct(times, 99).toFixed(3)} ms`);
  } finally {
    await d.close();
  }
});

const LEASE_N = 5_000;

test(`${LEASE_N.toLocaleString("en-US")} PreToolUse requests over align-d's private socket with 40 live lanes of 5 lease globs (PR 4): p50 under 5 ms, p99 under 25 ms; leased files are refused`, posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repos = Array.from({ length: 4 }, (_, i) => fakeWorktreeRepo(`synthetic-lease-${i}`, "main", base).main);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    const db = d.ctx.db;
    const home = d.ctx.layout.home;
    const now = Date.now();
    // Draft only on each repository (an edit is allowed by it, then checked against the leases) and 40 live lanes of
    // 5 globs, 10 per repository, rows as engine/lanes.ts writes them; no lane folder exists or is read.
    for (const repo of repos) setMode(db, { scope: "repo", target_id: repo, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
    const insert = db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json,
      owner_session_id, owner_harness, status, created_at, updated_at) VALUES (?, 'ms_00000000000000ff', ?, ?, ?, 'main', ?, ?, ?, NULL, NULL, 'active', ?, ?)`);
    for (let i = 0; i < 40; i++) {
      const repo = repos[i % repos.length];
      const globs = [`src/lane${i}/**`, `docs/lane${i}/*.md`, `test/lane${i}/**/*.test.ts`, `lib/lane${i}-*.ts`, `config/lane${i}/*.json`];
      insert.run(`ln_bench-${i}`, repo, `${repo}.worktrees/bench-${i}`, `lane/bench-${i}`, 24100 + i * 10, 24109 + i * 10, JSON.stringify(globs), now, now);
    }
    writeLockMirror(db, home, nullProofVerifier(), now);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM lanes WHERE status = 'active'").get() as { n: number }).n), 40);
    const socket = d.socketPath!;
    // Four in five calls edit a file: one edit in ten is a file another lane of that repository leases.
    const body = (i: number): string => {
      const s = i % SESSIONS;
      const cwd = repos[s % repos.length];
      if (i % 5 === 4) {
        return JSON.stringify({ session_id: `synthetic-lease-${s}`, cwd, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: `synthetic-lease-call-${i}` });
      }
      const rel = i % 10 === 3 ? `src/lane${(s % repos.length) + repos.length * (Math.floor(i / 10) % 10)}/part${i % 3}.ts` : `src/relay${i % 7}.ts`;
      return JSON.stringify({ session_id: `synthetic-lease-${s}`, cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, rel), old_string: "a", new_string: "b" }, tool_use_id: `synthetic-lease-call-${i}` });
    };
    let evaluated = 0;
    let leased = 0;
    let other = 0;
    const call = async (i: number): Promise<void> => {
      const reply = await observeHook(socket, "claude", "PreToolUse", body(i), null, true, true, false, home);
      if (reply?.evaluated) evaluated++;
      if (reply?.denial) {
        if (/is leased by lane `ln_bench-\d+`/.test(reply.denial)) leased++;
        else other++;
      }
    };
    for (let i = 0; i < WARMUP; i++) await call(i);
    evaluated = 0;
    leased = 0;
    other = 0;
    (globalThis as { gc?: () => void }).gc?.();
    const times: number[] = [];
    for (let i = 0; i < LEASE_N; i++) {
      const a = performance.now();
      await call(WARMUP + i);
      times.push(performance.now() - a);
    }
    times.sort((x, y) => x - y);
    console.log(`[bench] observeHook PreToolUse over the private socket, 40 lanes of 5 globs live: p50 ${pct(times, 50).toFixed(3)} ms, p99 ${pct(times, 99).toFixed(3)} ms, max ${times[times.length - 1].toFixed(3)} ms over ${LEASE_N} requests; ${leased} refused by a lease`);
    console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
    assert.equal(evaluated, LEASE_N, "align-d checked every call");
    assert.equal(leased, LEASE_N / 10, "every edit of a leased file was refused by its lease, over the socket");
    assert.equal(other, 0, "nothing else was refused");
    assert.ok(pct(times, 50) < 5 * SLACK, `p50 ${pct(times, 50).toFixed(3)} ms`);
    assert.ok(pct(times, 99) < 25 * SLACK, `p99 ${pct(times, 99).toFixed(3)} ms`);
  } finally {
    await d.close();
  }
});
