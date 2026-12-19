// Benchmark: the hook hot path with missions on (PR 2 task 12, spec 1.2.2), over a SYNTHETIC ledger made below by
// seedHookBench: 100,000 exec events from 20 sessions on 4 fake git repositories (no git binary), every session on a
// mission, and a stored handoff packet per mission. Every repository, session, file and command is synthetic. Run it
// alone (npm run test:supervision:perf): wall-clock percentiles measured beside other test files also measure how busy
// the machine is. PR 3 and PR 4 extend this file (D24): build on seedHookBench rather than a second fixture. PR 3 adds
// the mission guard (20 live modes and 10 boundaries on the same ledger), the missionStateLive shortcut with nothing
// set, and reconcileLocks after an outside write with 200 live lock rows (a second small ledger: the lock watch keeps
// one snapshot per connection). With CI set, the PR 3 limits are relaxed 3x.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tx, stmt, type Db } from "../../../src/supervision/db/open.ts";
import { addBoundary, type BoundaryConfig, type BoundaryKind } from "../../../src/supervision/engine/boundaries.ts";
import { nullProofVerifier, recordConfirmation, v3ApprovalPort, v3ProofVerifier, type ConfirmedRelax, type RelaxRequest } from "../../../src/supervision/engine/confirm.ts";
import { reconcileLocks, startLockWatch } from "../../../src/supervision/engine/lock-watch.ts";
import { checkMission, guardVerifier, missionStateLive, setGuardVerifier } from "../../../src/supervision/engine/mission-guard.ts";
import { liveModes, passUntil, planModeRelax, setMode } from "../../../src/supervision/engine/modes.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../../../src/supervision/engine/relax.ts";
import type { GuardInput } from "../../../src/supervision/engine/boundaries.ts";
import { buildHandoff, markPacketDirty, materializeHandoff, readPacket, refreshPackets } from "../../../src/supervision/engine/handoff.ts";
import { ingestEvent, type ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { clearMissionCaches, missionCounters } from "../../../src/supervision/engine/missions.ts";
import { handleHook, parseHookInput, type HookInput } from "../../../src/supervision/hooks/handler.ts";
import { HandoffDelivery, handoffGate } from "../../../src/supervision/hooks/handoff-delivery.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../../src/supervision/workstream.ts";
import { fakeClock, fakeWorktreeRepo } from "../mc-support/fixtures.ts";
import { softwareHelper } from "../v3-support/software-helper.ts";
import { T0, tmpDb } from "../helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = T0;

/** One seeded session: its hook flavor, the harness it records as, and the folder it works in. */
export interface BenchSession {
  session_id: string;
  flavor: "claude" | "codex";
  harness: string;
  cwd: string;
  repo_root: string;
  git_branch: string;
  mission_id: string;
}

export interface HookBench {
  db: Db;
  /** The supervision home of the ledger (tmpDb). */
  home: string;
  repos: string[];
  sessions: BenchSession[];
  missions: string[];
  events: number;
  buildMs: number;
}

export interface HookBenchOptions {
  events?: number;
  sessions?: number;
  repos?: number;
  /** The newest event's time; events spread over the 7 days before it. */
  now?: number;
  seed?: number;
}

function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

/**
 * A ledger for hook benchmarks: `repos` fake git repositories on main, `sessions` sessions spread over them (Claude
 * Code and Codex in turn within each repository, so every mission has a second harness), `events` exec events through the real ingest path
 * over the last 7 days, the newest within the last hour, and a stored handoff packet for each mission. Each session's
 * first event carries only its folder, so its repository and mission are resolved the way a hook resolves them.
 */
export function seedHookBench(opts: HookBenchOptions = {}): HookBench {
  const N = opts.events ?? 100_000;
  const S = opts.sessions ?? 20;
  const R = opts.repos ?? 4;
  const now = opts.now ?? NOW;
  const r = rng(opts.seed ?? 7);
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
  const { db, home } = tmpDb();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-hookbench-")));
  process.on("exit", () => fs.rmSync(base, { recursive: true, force: true }));
  const repos = Array.from({ length: R }, (_, i) => fakeWorktreeRepo(`synthetic-repo-${i}`, "main", base).main);
  const t0 = performance.now();
  const sessions: BenchSession[] = [];
  for (let i = 0; i < S; i++) {
    // Sessions i, i + R, i + 2R... share a repository; alternate the app among them so each mission has both.
    const flavor = Math.floor(i / R) % 2 ? "codex" : "claude";
    const harness = flavor === "claude" ? "claude-code" : "codex";
    const cwd = repos[i % R];
    const session_id = `synthetic-hookbench-${i}`;
    ingestEvent(db, { ts: now - 7 * DAY + i * MIN, session_id, harness, cwd, kind: "file_read", target: path.join(cwd, "README.md"), status: "ok" }, now);
    const row = stmt(db, "SELECT repo_root, git_branch, mission_id FROM sessions WHERE session_id = ?").get(session_id) as { repo_root: string; git_branch: string; mission_id: string };
    assert.ok(row.mission_id, `session ${i} has a mission`);
    sessions.push({ session_id, flavor, harness, cwd, repo_root: row.repo_root, git_branch: row.git_branch, mission_id: row.mission_id });
  }
  const kinds: [ExecEventInput["kind"], number][] = [["file_read", 0.35], ["file_edit", 0.2], ["shell", 0.25], ["search", 0.1], ["mcp", 0.05], ["git", 0.05]];
  const span = 7 * DAY - HOUR;
  tx(db, () => {
    for (let i = S; i < N; i++) {
      const s = sessions[Math.floor(r() * S)];
      const ts = now - 7 * DAY + Math.floor((i / N) * span);
      let x = r();
      let kind: ExecEventInput["kind"] = "file_read";
      for (const [k, p] of kinds) if ((x -= p) <= 0) { kind = k; break; }
      const target =
        kind === "shell" ? ["npm test", "npm run build", "ls -la", "pytest -x"][Math.floor(r() * 4)] :
        kind === "git" ? "git status" :
        kind === "search" ? "TODO" : kind === "mcp" ? "synthetic-server/tool" : path.join(s.repo_root, "src", `file${Math.floor(r() * 60)}.ts`);
      ingestEvent(db, { ts, session_id: s.session_id, harness: s.harness, repo_root: s.repo_root, git_branch: s.git_branch, kind, target, status: kind === "shell" && r() < 0.3 ? "error" : "ok" }, now);
    }
  });
  const missions = [...new Set(sessions.map((s) => s.mission_id))];
  refreshPackets(db, now, { max: missions.length, budgetMs: 60_000, since: now - 8 * DAY });
  for (const m of missions) assert.ok(readPacket(db, m), `mission ${m} has a stored packet`);
  db.exec("ANALYZE");
  return { db, home, repos, sessions, missions, events: N, buildMs: performance.now() - t0 };
}

const hookInput = (s: BenchSession, event: "SessionStart" | "PreToolUse", i: number): HookInput => {
  const body: Record<string, unknown> = event === "SessionStart"
    ? { session_id: s.session_id, cwd: s.cwd, source: "startup" }
    : { session_id: s.session_id, cwd: s.cwd, tool_name: "Bash", tool_input: { command: i % 3 ? "npm test" : "ls -la" }, tool_use_id: `synthetic-call-${i}` };
  const input = parseHookInput(s.flavor, event, body, new Map());
  assert.ok(input, `${s.flavor} ${event} parses`);
  return input!;
};

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Times `n` calls of f after `warm` untimed ones; `before(i)` runs ahead of each call, outside the timing. Returns sorted milliseconds. */
function timeCalls(n: number, warm: number, f: (i: number) => void, before?: (i: number) => void): number[] {
  for (let i = 0; i < warm; i++) {
    before?.(i);
    f(i);
  }
  (globalThis as { gc?: () => void }).gc?.();
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
    before?.(warm + i);
    const a = performance.now();
    f(warm + i);
    t.push(performance.now() - a);
  }
  return t.sort((a, b) => a - b);
}

const fmt = (t: number[]) => `p50 ${pct(t, 50).toFixed(3)} ms, p99 ${pct(t, 99).toFixed(3)} ms, max ${t[t.length - 1].toFixed(3)} ms`;

let bench: HookBench | null = null;
const seeded = (): HookBench => (bench ??= seedHookBench());

test("seedHookBench: 100,000 events, 20 sessions on 4 repositories, every session on a mission with a stored packet", () => {
  const b = seeded();
  const counts = b.db.prepare("SELECT (SELECT COUNT(*) FROM exec_events) AS ev, (SELECT COUNT(*) FROM sessions) AS s, (SELECT COUNT(*) FROM missions) AS m, (SELECT COUNT(*) FROM handoff_packets) AS p").get() as Record<string, number>;
  console.log(`[bench] fixture: ${counts.ev} events, ${counts.s} sessions, ${counts.m} missions, ${counts.p} packets, built in ${Math.round(b.buildMs)} ms`);
  assert.ok(Number(counts.ev) >= 100_000, `${counts.ev} events`);
  assert.equal(Number(counts.s), 20);
  assert.equal(b.missions.length, 4);
  assert.equal(Number(counts.p), 4);
});

test("handleHook SessionStart and PreToolUse on known sessions: p50 under 5 ms and p99 under 25 ms", () => {
  const b = seeded();
  let t = NOW;
  const start = timeCalls(2_000, 200, (i) => {
    const s = b.sessions[i % b.sessions.length];
    handleHook(b.db, b.home, hookInput(s, "SessionStart", i), (t += 50), true);
  });
  const pre = timeCalls(2_000, 200, (i) => {
    const s = b.sessions[i % b.sessions.length];
    handleHook(b.db, b.home, hookInput(s, "PreToolUse", i), (t += 50), true);
  });
  console.log(`[bench] handleHook SessionStart: ${fmt(start)}`);
  console.log(`[bench] handleHook PreToolUse: ${fmt(pre)}`);
  console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
  assert.ok(pct(start, 50) < 5, `SessionStart p50 ${pct(start, 50).toFixed(3)} ms`);
  assert.ok(pct(start, 99) < 25, `SessionStart p99 ${pct(start, 99).toFixed(3)} ms`);
  assert.ok(pct(pre, 50) < 5, `PreToolUse p50 ${pct(pre, 50).toFixed(3)} ms`);
  assert.ok(pct(pre, 99) < 25, `PreToolUse p99 ${pct(pre, 99).toFixed(3)} ms`);
});

test("the handoff offer adds p99 under 1 ms to a SessionStart", () => {
  const b = seeded();
  // Every session is new to its packet and its mission has another harness active: each offer runs the whole gate
  // (session row, stored packet, trigger query, packet parse) and returns the packet. A new HandoffDelivery per call
  // keeps the reservation of the previous call from short-cutting the gate.
  b.db.prepare("UPDATE sessions SET handoff_sha = NULL").run();
  let made = 0;
  let t = NOW + HOUR;
  const offer = timeCalls(2_000, 200, (i) => {
    const s = b.sessions[i % b.sessions.length];
    const input = hookInput(s, "SessionStart", i);
    if (new HandoffDelivery({ enabled: () => true }).offer(b.db, input, (t += 50))) made++;
  });
  console.log(`[bench] handoff offer: ${fmt(offer)}; ${made} of 2,200 calls offered a packet`);
  assert.ok(made >= 2_000, `the gate offered the packet (${made} offers), so the timing covers the full gate`);
  assert.ok(pct(offer, 99) < 1, `offer p99 ${pct(offer, 99).toFixed(3)} ms`);
});

test("the handoff gate on missions with 5,000 past sessions: OpenCode's every-request transform and a full trigger check stay under 1 ms p99", () => {
  const b = seeded();
  const now = NOW + 90 * MIN;
  // Two long-lived branch missions, each with 5,000 sessions from earlier days and a stored packet. On the first, one
  // Claude Code session today with nothing to trigger a handoff, so all three trigger queries run. On the second, one
  // OpenCode session that started two hours ago and never got a handoff; its system transform runs on every request.
  const repo = b.repos[0];
  const insert = stmt(b.db, `INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at, mission_id)
                             VALUES (?, ?, 'native', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const longLived = (mission_id: string, branch: string, harness: string, subject: { id: string; started: number }) => {
    const ws = `${path.basename(repo)}@${branch}`;
    tx(b.db, () => {
      stmt(b.db, "INSERT INTO missions (mission_id, title, repo_root, git_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
        .run(mission_id, `synthetic ${branch}`, repo, branch, now - 30 * DAY, now);
      for (let i = 0; i < 5_000; i++) {
        const at = now - 2 * DAY - i * MIN;
        insert.run(`synthetic-${branch}-past-${i}`, harness, repo, branch, ws, repo, "idle", at - HOUR, at, mission_id);
      }
      insert.run(subject.id, harness, repo, branch, ws, repo, "active", subject.started, now - 1000, mission_id);
    });
    assert.ok(materializeHandoff(b.db, mission_id, now), `a stored packet for ${branch}`);
  };
  longLived("ms_00000000000000aa", "long-lived-a", "claude-code", { id: "synthetic-today-claude", started: now - MIN });
  longLived("ms_00000000000000bb", "long-lived-b", "opencode", { id: "synthetic-old-opencode", started: now - 2 * HOUR });
  // A control row in the last 24 h elsewhere: the errored-session query then has rows to look through.
  ingestEvent(b.db, { ts: now - 10 * MIN, session_id: b.sessions[1].session_id, harness: b.sessions[1].harness, kind: "control", tool_name: "StopFailure", target: "turn", status: "error" }, now);
  b.db.exec("ANALYZE");
  const opencode = parseHookInput("opencode", "SystemTransform", { session_id: "synthetic-old-opencode" }, new Map())!;
  const claude = parseHookInput("claude", "SessionStart", { session_id: "synthetic-today-claude", cwd: repo, source: "startup" }, new Map())!;
  const on = () => true;
  const skip = (input: HookInput) => {
    const g = handoffGate(b.db, input, now, on);
    return g.ok ? "ok" : g.skip;
  };
  assert.equal(skip(opencode), "session_too_old");
  assert.equal(skip(claude), "no_trigger", "every trigger query runs and none hits");
  const old = timeCalls(2_000, 200, () => void handoffGate(b.db, opencode, now, on));
  const full = timeCalls(2_000, 200, () => void handoffGate(b.db, claude, now, on));
  console.log(`[bench] handoff gate, OpenCode transform of a session past 10 minutes: ${fmt(old)}`);
  console.log(`[bench] handoff gate, all three trigger queries on a mission with 5,000 past sessions: ${fmt(full)}`);
  assert.ok(pct(old, 99) < 1, `OpenCode gate p99 ${pct(old, 99).toFixed(3)} ms`);
  assert.ok(pct(full, 99) < 1, `full trigger check p99 ${pct(full, 99).toFixed(3)} ms`);
});

test("mission resolution on a known session adds zero queries: no resolveMission call over 400 hooks", () => {
  const b = seeded();
  const before = missionCounters.resolves;
  const missionsBefore = b.sessions.map((s) => (stmt(b.db, "SELECT mission_id FROM sessions WHERE session_id = ?").get(s.session_id) as { mission_id: string }).mission_id);
  let t = NOW + 2 * HOUR;
  for (let i = 0; i < 200; i++) {
    const s = b.sessions[i % b.sessions.length];
    handleHook(b.db, b.home, hookInput(s, "SessionStart", i), (t += 50), true);
    handleHook(b.db, b.home, hookInput(s, "PreToolUse", i), (t += 50), true);
  }
  assert.equal(missionCounters.resolves - before, 0, "no mission was resolved for a known session");
  const missionsAfter = b.sessions.map((s) => (stmt(b.db, "SELECT mission_id FROM sessions WHERE session_id = ?").get(s.session_id) as { mission_id: string }).mission_id);
  assert.deepEqual(missionsAfter, missionsBefore);
  // The control: a session the ledger has not seen resolves its mission exactly once.
  const fresh: BenchSession = { ...b.sessions[0], session_id: "synthetic-hookbench-new" };
  handleHook(b.db, b.home, hookInput(fresh, "SessionStart", 0), (t += 50), true);
  assert.equal(missionCounters.resolves - before, 1, "a new session resolves once");
  handleHook(b.db, b.home, hookInput(fresh, "PreToolUse", 1), (t += 50), true);
  assert.equal(missionCounters.resolves - before, 1, "and never again");
});

test("packets: refreshPackets with 4 rebuilds under 30 ms and buildHandoff of the largest mission under 15 ms (medians)", () => {
  const b = seeded();
  let t = NOW + 3 * HOUR;
  const refresh: number[] = [];
  for (let i = 0; i < 7; i++) {
    t += MIN;
    for (const m of b.missions) markPacketDirty(b.db, m, t);
    const a = performance.now();
    const r = refreshPackets(b.db, t, { max: 4, budgetMs: 30 });
    refresh.push(performance.now() - a);
    if (i === 0) assert.equal(r.rebuilt, 4, "four rebuilds per tick");
  }
  const largest = (stmt(b.db, "SELECT mission_id, COUNT(*) AS n FROM exec_events e JOIN sessions s USING (session_id) GROUP BY mission_id ORDER BY n DESC LIMIT 1").get() as { mission_id: string }).mission_id;
  const build: number[] = [];
  for (let i = 0; i < 7; i++) {
    const a = performance.now();
    assert.ok(buildHandoff(b.db, largest, t, b.home));
    build.push(performance.now() - a);
  }
  refresh.sort((x, y) => x - y);
  build.sort((x, y) => x - y);
  console.log(`[bench] refreshPackets (4 rebuilds): median ${refresh[3].toFixed(2)} ms, max ${refresh[6].toFixed(2)} ms`);
  console.log(`[bench] buildHandoff (largest mission): median ${build[3].toFixed(2)} ms, max ${build[6].toFixed(2)} ms`);
  assert.ok(refresh[3] < 30, `refreshPackets median ${refresh[3].toFixed(2)} ms`);
  assert.ok(build[3] < 15, `buildHandoff median ${build[3].toFixed(2)} ms`);
});

// ---- PR 3: the mission guard, its shortcut, and the lock watch (PLAN PR 3 task 18) ---------------------------------------

/** The PR 3 limits, relaxed 3x when CI is set (shared runners). */
const SLACK = process.env.CI ? 3 : 1;

/** The GuardInput and session handleHook gives checkMission for a bench session's Bash call. */
function guardCall(s: BenchSession, i: number): { input: GuardInput; session: { session_id: string; mission_id: string; workstream_id: string; repo_root: string; git_branch: string } } {
  const command = ["npm test", "ls -la", "git status", "npm run build"][i % 4];
  return {
    input: { harness: s.harness, flavor: s.flavor, tool_name: "Bash", tool_input: { command }, cwd: s.cwd, items: [{ kind: command.startsWith("git ") ? "git" : "shell", target: command }], session_id: s.session_id, call_id: `synthetic-guard-${i}` },
    session: { session_id: s.session_id, mission_id: s.mission_id, workstream_id: `${path.basename(s.repo_root)}@${s.git_branch}`, repo_root: s.repo_root, git_branch: s.git_branch },
  };
}

/** Mean milliseconds per call over n calls after a warm-up. */
function meanMs(n: number, warm: number, f: (i: number) => void): number {
  for (let i = 0; i < warm; i++) f(i);
  const a = performance.now();
  for (let i = 0; i < n; i++) f(warm + i);
  return (performance.now() - a) / n;
}

test("the missionStateLive shortcut adds under 0.1 ms to a call when nothing is set", () => {
  const b = seeded();
  const now = NOW + 4 * HOUR;
  const verifier = guardVerifier();
  assert.equal(missionStateLive(b.db, now, verifier), false, "no lock and no call on the bench ledger");
  const state = meanMs(10_000, 1_000, () => void missionStateLive(b.db, now, verifier));
  let allowed = 0;
  const guard = meanMs(10_000, 1_000, (i) => {
    const { input, session } = guardCall(b.sessions[i % b.sessions.length], i);
    if (checkMission(b.db, b.home, verifier, input, session, now).decision === "allow") allowed++;
  });
  console.log(`[bench] missionStateLive with nothing set: mean ${(state * 1000).toFixed(1)} us; the whole guard (the shortcut) mean ${(guard * 1000).toFixed(1)} us`);
  assert.equal(allowed, 11_000);
  assert.ok(state < 0.1 * SLACK, `missionStateLive mean ${state.toFixed(4)} ms`);
  assert.ok(guard < 0.1 * SLACK, `checkMission with nothing set mean ${guard.toFixed(4)} ms`);
});

/** Ten boundaries of every kind, none of which a bench call breaks. */
const BENCH_BOUNDARIES: [BoundaryKind, BoundaryConfig, "block" | "approve" | "observe"][] = [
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

test("the mission guard with 20 live modes and 10 boundaries adds p99 under 2 ms to a PreToolUse", () => {
  const b = seeded();
  const now = NOW + 5 * HOUR;
  // Draft only on each of the 4 repositories (every bench call is a local run or read, so it is allowed after every
  // layer ran) and design only on 16 sessions that are not in the bench.
  for (const repo of b.repos) setMode(b.db, { scope: "repo", target_id: repo, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now - HOUR);
  for (let i = 0; i < 16; i++) setMode(b.db, { scope: "session", target_id: `synthetic-other-${i}`, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now - HOUR);
  for (const [kind, config, enforcement] of BENCH_BOUNDARIES) addBoundary(b.db, kind, config, enforcement, "human_cli", now - HOUR);
  assert.equal(Number((b.db.prepare("SELECT COUNT(*) AS n FROM scope_modes WHERE active = 1").get() as { n: number }).n), 20);
  assert.equal(Number((b.db.prepare("SELECT COUNT(*) AS n FROM permanent_boundaries WHERE active = 1").get() as { n: number }).n), 10);
  const verifier = guardVerifier();
  assert.equal(missionStateLive(b.db, now, verifier), true);
  // Every bench session reads its repository's draft only row (keyed by the git common dir, D35), so the mode layer
  // decides each timed call rather than finding no row.
  for (const repo of b.repos) {
    const s = b.sessions.find((x) => x.repo_root === repo);
    assert.ok(s, `a bench session in ${repo}`);
    const { session } = guardCall(s, 0);
    const rows = liveModes(b.db, verifier, { ...session, repo_key: gitCommonDirFor(repo, now) }, now);
    assert.deepEqual(rows.filter((r) => r.scope === "repo").map((r) => r.mode), ["draft_only"], repo);
  }
  let allowed = 0;
  const guard = timeCalls(2_000, 200, (i) => {
    const { input, session } = guardCall(b.sessions[i % b.sessions.length], i);
    if (checkMission(b.db, b.home, verifier, input, session, now + i).decision === "allow") allowed++;
  });
  // The same PreToolUse through handleHook with the guard on and off, interleaved, for the record.
  let t = now;
  const on: number[] = [];
  const off: number[] = [];
  for (let i = 0; i < 2_200; i++) {
    const s = b.sessions[i % b.sessions.length];
    for (const [enforce, out] of [[true, on], [false, off]] as const) {
      const input = hookInput(s, "PreToolUse", i);
      const a = performance.now();
      handleHook(b.db, b.home, input, (t += 50), true, null, false, true, enforce);
      if (i >= 200) out.push(performance.now() - a);
    }
  }
  on.sort((x, y) => x - y);
  off.sort((x, y) => x - y);
  console.log(`[bench] checkMission, 20 modes and 10 boundaries live: ${fmt(guard)}; ${allowed} of 2,200 allowed`);
  console.log(`[bench] handleHook PreToolUse with the guard: ${fmt(on)}; without: ${fmt(off)}`);
  console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
  assert.equal(allowed, 2_200, "every bench call ran every layer and was allowed");
  assert.ok(pct(guard, 99) < 2 * SLACK, `mission guard p99 ${pct(guard, 99).toFixed(3)} ms`);
  assert.ok(pct(on, 99) < 25 * SLACK, `handleHook PreToolUse with the guard p99 ${pct(on, 99).toFixed(3)} ms`);
});

test("reconcileLocks after an outside write, with 200 live lock rows, adds p99 under 2 ms", () => {
  const { db, home } = tmpDb();
  const now = NOW;
  for (let i = 0; i < 150; i++) {
    setMode(db, { scope: "session", target_id: `synthetic-watch-${i}`, mode: i % 3 ? "gated" : "draft_only", allow_docs: i % 2 === 0, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now - HOUR + i);
  }
  for (let i = 0; i < 50; i++) addBoundary(db, "deny_outbound_terms", { terms: [`synthetic-term-${i}`] }, "block", "human_cli", now - HOUR + i);
  const verifier = nullProofVerifier();
  const first = reconcileLocks(db, home, verifier, now);
  assert.equal(first.read, true);
  assert.equal(first.joined, 200, "the watch took all 200 rows into its snapshot");
  // Another connection commits between hook calls (align-d sees it through PRAGMA data_version). Its commit is the
  // other process's cost, so it runs outside the timed interval, with the sync setting align-d's own connection uses
  // (db/open.ts), so a disk flush in it cannot slow the reads being timed.
  const other = new DatabaseSync(db.location() as string);
  other.exec("PRAGMA busy_timeout = 1000");
  other.exec("PRAGMA synchronous = NORMAL");
  other.prepare("INSERT INTO fleet_state (id, on_a_call, updated_at) VALUES (1, 0, ?) ON CONFLICT(id) DO NOTHING").run(now);
  const touch = other.prepare("UPDATE fleet_state SET updated_at = ? WHERE id = 1");
  let reads = 0;
  let restored = 0;
  const after = timeCalls(1_000, 100, (i) => {
    const r = reconcileLocks(db, home, verifier, now + i);
    if (r.read) reads++;
    restored += r.restored.length;
  }, (i) => void touch.run(now + i + 1));
  touch.run(now + 5_000);
  // Without an outside write the watch reads nothing.
  reconcileLocks(db, home, verifier, now + 5_000);
  const quiet = timeCalls(1_000, 100, (i) => void reconcileLocks(db, home, verifier, now + 5_000 + i));
  other.close();
  console.log(`[bench] reconcileLocks after an outside write, 200 live rows: ${fmt(after)}; with no outside write: ${fmt(quiet)}`);
  assert.equal(reads, 1_100, "every timed reconcile read the lock tables");
  assert.equal(restored, 0, "nothing was removed, so nothing was put back");
  assert.ok(pct(after, 99) < 2 * SLACK, `reconcileLocks p99 ${pct(after, 99).toFixed(3)} ms`);
});

/** A PreToolUse Edit of a code file in the session's repository, as checkMission gets it. */
function guardEdit(s: BenchSession, i: number): { input: GuardInput; session: { session_id: string; mission_id: string; workstream_id: string; repo_root: string; git_branch: string } } {
  const file = path.join(s.repo_root, "src", `relay${i % 7}.ts`);
  return {
    input: { harness: s.harness, flavor: s.flavor, tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" }, cwd: s.cwd, items: [{ kind: "file_edit", target: file }], session_id: s.session_id, call_id: `synthetic-guard-edit-${i}` },
    session: { session_id: s.session_id, mission_id: s.mission_id, workstream_id: `${path.basename(s.repo_root)}@${s.git_branch}`, repo_root: s.repo_root, git_branch: s.git_branch },
  };
}

test("the mission guard under align-d's pinned verifier, with a signed Mission Pass and a signed unrestricted lock deciding each call, adds p99 under 2 ms", async () => {
  const b = seeded();
  const now = NOW + 6 * HOUR;
  const clock = fakeClock();
  clock.set(now);
  const env: NodeJS.ProcessEnv = { HOME: path.dirname(b.home), ALIGN_HOME: b.home };
  const helper = softwareHelper(clock.now);
  const sign = async (req: RelaxRequest): Promise<ConfirmedRelax> => {
    const answer = await v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin" }).confirm(req);
    assert.ok(!("refused" in answer), JSON.stringify(answer));
    return answer as ConfirmedRelax;
  };
  // The first signature sets the approval key up; align-d's lock watch then pins it, as startDaemon does.
  const [passMission, lockMission] = b.missions;
  await sign(relaxRequestFor(b.db, { kind: "mission_pass", mission_id: passMission, until: now + 8 * HOUR }, now));
  const base = v3ProofVerifier(b.home, { now: clock.now });
  const watch = startLockWatch({ db: b.db, home: b.home, base, intervalMs: null, now: clock.now });
  setGuardVerifier(watch.verifier);
  try {
    const verifier = guardVerifier();
    assert.equal(verifier, watch.verifier);
    const relax = async (a: RelaxAction): Promise<void> => {
      const req = relaxRequestFor(b.db, a, now);
      const hc = recordConfirmation(b.db, req, await sign(req), "human_cli", null, verifier, now);
      const r = applyRelaxAction(b.db, b.home, verifier, a, { confirmation_id: hc, actor: "human_cli", via: null }, now);
      assert.equal(r.ok, true, JSON.stringify(r));
    };
    // Mission A is gated with a signed pass: its sessions' edits are allowed only while the pass verifies.
    setMode(b.db, { scope: "mission", target_id: passMission, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now - HOUR);
    await relax({ kind: "mission_pass", mission_id: passMission, until: now + 8 * HOUR });
    // Mission B is design only, and one of its sessions has a signed unrestricted lock that cuts the wider rows.
    const open = b.sessions.find((x) => x.mission_id === lockMission)!;
    setMode(b.db, { scope: "mission", target_id: lockMission, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now - HOUR);
    const plan = planModeRelax(b.db, verifier, { scope: "session", target_id: open.session_id }, "unrestricted", { allow_docs: false, protect_main: true, expires_at: null }, now);
    assert.ok(plan, "a plan for the unrestricted lock");
    await relax({ kind: "mode_relax", plan });
    assert.ok(passUntil(b.db, verifier, passMission, now) !== null, "the pass verifies under the pinned verifier");
    assert.ok(liveModes(b.db, verifier, guardEdit(open, 0).session, now).some((r) => r.mode === "unrestricted"), "the unrestricted lock verifies");

    const timed = [...b.sessions.filter((x) => x.mission_id === passMission), open];
    assert.ok(timed.length >= 2);
    // Without the proofs verifying, every one of these edits is denied: the timed calls only pass by checking them.
    for (let i = 0; i < timed.length; i++) {
      const { input, session } = guardEdit(timed[i], i);
      assert.equal(checkMission(b.db, b.home, nullProofVerifier(), input, session, now).decision, "deny", timed[i].session_id);
    }
    let allowed = 0;
    const guard = timeCalls(2_000, 200, (i) => {
      const { input, session } = guardEdit(timed[i % timed.length], i);
      if (checkMission(b.db, b.home, verifier, input, session, now + i).decision === "allow") allowed++;
    });
    console.log(`[bench] checkMission with a verified pass and a verified unrestricted lock (pinned verifier): ${fmt(guard)}; ${allowed} of 2,200 allowed`);
    assert.equal(allowed, 2_200, "every call was allowed by a proof that verified");
    assert.ok(pct(guard, 99) < 2 * SLACK, `mission guard with proofs p99 ${pct(guard, 99).toFixed(3)} ms`);
  } finally {
    setGuardVerifier(null);
    watch.stop();
    base.close();
  }
});
