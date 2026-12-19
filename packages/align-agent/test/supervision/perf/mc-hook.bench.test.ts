// Benchmark: the hook hot path with missions on (PR 2 task 12, spec 1.2.2), over a SYNTHETIC ledger made below by
// seedHookBench: 100,000 exec events from 20 sessions on 4 fake git repositories (no git binary), every session on a
// mission, and a stored handoff packet per mission. Every repository, session, file and command is synthetic. Run it
// alone (npm run test:supervision:perf): wall-clock percentiles measured beside other test files also measure how busy
// the machine is. PR 3 and PR 4 extend this file (D24): build on seedHookBench rather than a second fixture. PR 3 adds
// the mission guard (20 live modes and 10 boundaries on the same ledger), the missionStateLive shortcut with nothing
// set, and reconcileLocks after an outside write with 200 live lock rows (a second small ledger: the lock watch keeps
// one snapshot per connection). With CI set, the PR 3 limits are relaxed 3x. PR 4 adds 40 live lanes of 5 lease globs
// each on the same ledger: the lease layer and the whole handleHook over 2,000 PreToolUse file edits, 500 Stop calls
// with the Proof Gate holding (once with no run after the edit, once with 1,200 shell results per session after it, so
// the gate reads candidate runs up to its cap of 5 pages), and the outbound ledger plus the pending-check hook over 2,000 shell results with
// output (the same 3x relaxation with CI set; the earlier limits are unchanged).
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
import { afterIngestLedger, ingestEvent, type ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { clearMissionCaches, missionCounters } from "../../../src/supervision/engine/missions.ts";
import { handleHook, isDenyOutput, parseHookInput, type HookInput } from "../../../src/supervision/hooks/handler.ts";
import { HandoffDelivery, handoffGate } from "../../../src/supervision/hooks/handoff-delivery.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor, workstreamId } from "../../../src/supervision/workstream.ts";
import { leaseConflict, leaseGlobProblem } from "../../../src/supervision/engine/lanes.ts";
import { afterVerifyIngest, resetGate } from "../../../src/supervision/engine/verify-gate.ts";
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

// ---- PR 4: lanes, the Proof Gate at Stop, and the ledger plus verify hooks after ingest (PLAN PR 4 task 11) --------------

/** The five lease globs of bench lane `i` (all relative to its repository root). */
const laneGlobs = (i: number): string[] => [`src/lane${i}/**`, `docs/lane${i}/*.md`, `test/lane${i}/**/*.test.ts`, `lib/lane${i}-*.ts`, `config/lane${i}/*.json`];

/**
 * 40 live lanes of 5 globs on the bench ledger, 10 per repository (rows as lanes.ts writes them; folders that do not
 * exist, which the lease check never reads), owned by no bench session. The locks earlier cases left live stay live;
 * the lease case below times only sessions those locks let edit.
 */
function seedBenchLanes(b: HookBench, now: number): { lane: number; repo: string }[] {
  const insert = stmt(b.db, `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json,
    owner_session_id, owner_harness, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'main', ?, ?, ?, NULL, ?, 'active', ?, ?)`);
  const out: { lane: number; repo: string }[] = [];
  tx(b.db, () => {
    for (let i = 0; i < 40; i++) {
      const repo = b.repos[i % b.repos.length];
      const mission = b.sessions.find((x) => x.repo_root === repo)!.mission_id;
      const globs = laneGlobs(i);
      for (const g of globs) assert.equal(leaseGlobProblem(g), null, g);
      insert.run(`ln_bench-${i}`, mission, repo, `${repo}.worktrees/bench-${i}`, `lane/bench-${i}`, 24100 + i * 10, 24109 + i * 10, JSON.stringify(globs), i % 2 ? "codex" : null, now - HOUR + i, now - HOUR + i);
      out.push({ lane: i, repo });
    }
  });
  b.db.exec("ANALYZE");
  return out;
}

/** A Claude Code PreToolUse Edit of `rel` in the session's repository. */
function editInput(s: BenchSession, rel: string, i: number): HookInput {
  const file_path = path.join(s.repo_root, rel);
  const input = parseHookInput("claude", "PreToolUse", {
    session_id: s.session_id, cwd: s.cwd, tool_name: "Edit", tool_input: { file_path, old_string: "a", new_string: "b" }, tool_use_id: `synthetic-lease-${i}`,
  }, new Map());
  assert.ok(input);
  return input!;
}

let lanesSeeded: { lane: number; repo: string }[] | null = null;
const benchLanes = (b: HookBench): { lane: number; repo: string }[] => (lanesSeeded ??= seedBenchLanes(b, NOW + 7 * HOUR));

test("40 live lanes of 5 globs: the lease layer adds p99 under 2 ms and the whole handleHook PreToolUse edit stays under 25 ms p99", () => {
  const b = seeded();
  const lanes = benchLanes(b);
  assert.equal(Number((b.db.prepare("SELECT COUNT(*) AS n FROM lanes WHERE status = 'active'").get() as { n: number }).n), 40);
  // Claude Code sessions whose own locks allow an edit (a design-only mission from an earlier case refuses it before
  // the lease layer, the last layer of the guard): every timed edit then reaches the lease layer.
  let probe = NOW + 7 * HOUR - MIN;
  const editors = b.sessions.filter((x) => x.flavor === "claude"
    && !isDenyOutput("claude", handleHook(b.db, b.home, editInput(x, path.join("src", "relay0.ts"), -1), (probe += 50), true, null, false, true, true)));
  assert.ok(editors.length >= 4, `${editors.length} sessions may edit`);
  // One edit in ten is a file another lane of the same repository leases (denied), spread over the sessions, lanes
  // and files; the rest are not leased (allowed after every lane of that repository was checked).
  const edit = (i: number): { s: BenchSession; rel: string } => {
    if (i % 10 !== 9) return { s: editors[i % editors.length], rel: path.join("src", `relay${i % 7}.ts`) };
    const k = Math.floor(i / 10);
    const s = editors[k % editors.length];
    const own = lanes.filter((l) => l.repo === s.repo_root);
    return { s, rel: path.join("src", `lane${own[k % own.length].lane}`, `part${k}.ts`) };
  };
  let conflicts = 0;
  const layer = timeCalls(2_000, 200, (i) => {
    const { s, rel } = edit(i);
    if (leaseConflict(b.db, { cwd: s.cwd, target: path.join(s.repo_root, rel), session_id: s.session_id }, process.platform)) conflicts++;
  });
  let t = NOW + 7 * HOUR;
  let denied = 0;
  const whole = timeCalls(2_000, 200, (i) => {
    const { s, rel } = edit(i);
    const out = handleHook(b.db, b.home, editInput(s, rel, i), (t += 50), true, null, false, true, true);
    if (/is leased by lane `ln_bench-\d+`/.test(out.stdout)) denied++;
  });
  console.log(`[bench] leaseConflict, 40 lanes of 5 globs: ${fmt(layer)}; ${conflicts} of 2,200 edits leased by another lane`);
  console.log(`[bench] handleHook PreToolUse Edit with 40 live lanes: ${fmt(whole)}; ${denied} of 2,200 denied by a lease`);
  console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
  assert.equal(conflicts, 220, "the timed checks found the leased files, so they compared every lane of the repository");
  assert.equal(denied, 220, "handleHook ran the lease layer on every edit and denied exactly the leased ones");
  assert.ok(pct(layer, 99) < 2 * SLACK, `lease layer p99 ${pct(layer, 99).toFixed(3)} ms`);
  assert.ok(pct(whole, 99) < 25 * SLACK, `handleHook PreToolUse edit p99 ${pct(whole, 99).toFixed(3)} ms`);
});

test("500 Stop calls with the Proof Gate holding (a code edit after the mission's last check): p99 under 5 ms", () => {
  const b = seeded();
  benchLanes(b);
  const now = NOW + 8 * HOUR;
  b.db.prepare("UPDATE missions SET verify_cmd = 'npm test', verify_cmd_set_by = 'agent_cli', verify_cmd_proof_id = NULL").run();
  const stoppers = b.sessions.filter((x) => x.flavor === "claude");
  let t = now;
  let held = 0;
  const stop = timeCalls(500, 50, (i) => {
    const s = stoppers[i % stoppers.length];
    const input = parseHookInput("claude", "Stop", { session_id: s.session_id, cwd: s.cwd, stop_hook_active: false }, new Map())!;
    // Full mode (align-d over HTTP): the gate holds a stop with Claude Code's block answer.
    const out = handleHook(b.db, b.home, input, t);
    if (/"decision":"block"/.test(out.stdout)) held++;
  }, (i) => {
    // Outside the timing: a new stop sequence (as a prompt starts one) and a code edit after the last check run, then a
    // WAL checkpoint, which any hook's commit pays about once per 1,000 written pages whatever it did (most of those
    // pages are this setup's), so the timing measures the stop and its gate.
    const s = stoppers[i % stoppers.length];
    t += 50;
    resetGate(b.db, s.session_id);
    ingestEvent(b.db, { ts: t - 10, session_id: s.session_id, harness: s.harness, repo_root: s.repo_root, git_branch: s.git_branch, kind: "file_edit", target: path.join(s.repo_root, "src", `relay${i % 7}.ts`), status: "ok" }, t);
    b.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  });
  console.log(`[bench] handleHook Stop with the Proof Gate: ${fmt(stop)}; ${held} of 550 stops held by the gate`);
  assert.equal(held, 550, "every stop ran the whole gate and was held");
  assert.ok(pct(stop, 99) < 5 * SLACK, `Stop with the gate p99 ${pct(stop, 99).toFixed(3)} ms`);
});

test("500 Stop calls whose gate reads candidate runs page by page up to its page cap (1,200 shell results per session after the last edit): p99 under 5 ms", () => {
  const b = seeded();
  benchLanes(b);
  const now = NOW + 8 * HOUR + 30 * 60_000;
  b.db.prepare("UPDATE missions SET verify_cmd = 'npm test', verify_cmd_set_by = 'agent_cli', verify_cmd_proof_id = NULL").run();
  // Ten Claude sessions (three, three, two and two per workstream), each with one code edit and then 1,200 shell
  // results, none a passing run of `npm test`: 800 other commands (the SQL prefilter drops them) and 400 that hold every
  // prefilter word but are not the check (`npm test -- --grep synthetic-<k>`), which the gate judges one by one (a text
  // it already judged for the same command and folder is answered from its match memo, as at every bounce of a real
  // stop; the SQL still reads every page). Runs of every session of the workstream count, so a workstream holds 800 or
  // 1,200 such candidates: past the gate's cap of 5 pages of 200 (verify-gate.ts RUNS_PAGE, RUNS_MAX_PAGES) in two of
  // them. Every stop bounces on missing evidence.
  const stoppers = b.sessions.filter((x) => x.flavor === "claude").slice(0, 10);
  const ins = b.db.prepare(`INSERT INTO exec_events (ts, session_id, harness, workstream_id, repo_root, git_branch, kind, target, status, exit_code, cmd_prefix, is_test, is_verify)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const other = ["npm run lint", "ls src", "git status", "cat src/relay.ts", "rg relay src", "node scripts/report.js"];
  // After every row the earlier benches of this file add to the shared ledger (the Stop bench above edits up to about
  // NOW + 8 h + 28 s), so each stopper's last code edit is the one made here.
  const e0 = now - 25 * 60_000;
  const wsOf = (s: BenchSession) => (b.db.prepare("SELECT workstream_id FROM sessions WHERE session_id = ?").get(s.session_id) as { workstream_id: string }).workstream_id;
  b.db.exec("BEGIN");
  for (const s of stoppers) {
    const ws = wsOf(s);
    ins.run(e0, s.session_id, s.harness, ws, s.repo_root, s.git_branch, "file_edit", path.join(s.repo_root, "src", "relay.ts"), "ok", null, null, 0, 0);
    for (let k = 0; k < 1_200; k++) {
      const like = k % 3 === 0;
      const target = like ? `npm test -- --grep synthetic-${k}` : other[k % other.length];
      ins.run(e0 + 1_000 + k * 1_000, s.session_id, s.harness, ws, s.repo_root, s.git_branch, target.startsWith("git ") ? "git" : "shell", target, "ok", 0, null, like ? 1 : 0, 0);
    }
  }
  b.db.exec("COMMIT");
  b.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  // The page count each workstream's gate reaches, from the candidates the prefilter keeps after the edit.
  const pages = [...new Set(stoppers.map(wsOf))].map((ws) => {
    const n = Number((b.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE workstream_id = ? AND ts >= ? AND kind IN ('shell','git') AND instr(target, 'npm') > 0 AND instr(target, 'test') > 0")
      .get(ws, e0) as { n: number }).n);
    return { n, pages: Math.min(5, Math.floor(n / 200) + 1) };
  });
  assert.deepEqual(pages.map((x) => x.n).sort((x, y) => x - y), [800, 800, 1_200, 1_200]);
  for (const s of stoppers) {
    const last = (b.db.prepare("SELECT MAX(ts) AS ts FROM exec_events WHERE session_id = ? AND kind = 'file_edit'").get(s.session_id) as { ts: number }).ts;
    assert.equal(last, e0, "the edit made here is the session's last, so every shell result above comes after it");
  }
  let t = now;
  let held = 0;
  const stop = timeCalls(500, 50, (i) => {
    const s = stoppers[i % stoppers.length];
    const input = parseHookInput("claude", "Stop", { session_id: s.session_id, cwd: s.cwd, stop_hook_active: false }, new Map())!;
    const out = handleHook(b.db, b.home, input, t);
    if (/"decision":"block"/.test(out.stdout)) held++;
  }, (i) => {
    // Outside the timing: a new stop sequence, so each stop is a first bounce that reads the whole evidence again. Then a
    // WAL checkpoint, as in the Stop bench above: each stop's commit writes about 8 WAL pages, so without it about 4 of
    // the 500 timed stops would also copy 1,000 pages back into the database file. Any hook's commit pays that once per
    // 1,000 written pages whatever it did; the timing measures the stop and its paged gate read.
    t += 50;
    resetGate(b.db, stoppers[i % stoppers.length].session_id);
    b.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  });
  console.log(`[bench] handleHook Stop, gate over candidate pages (${pages.map((x) => `${x.n} candidates, ${x.pages} pages`).join("; ")}): ${fmt(stop)}; ${held} of 550 stops held by the gate`);
  console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
  assert.equal(held, 550, "every stop read its candidate pages and found no passing run");
  assert.ok(pct(stop, 99) < 5 * SLACK, `Stop with the gate at its page cap p99 ${pct(stop, 99).toFixed(3)} ms`);
});

test("2,000 shell results with output: the outbound ledger plus the pending-check hook add p99 under 1 ms", () => {
  const b = seeded();
  benchLanes(b);
  const now = NOW + 9 * HOUR;
  const commands = [
    "npm test", "git push origin lane/bench-1", "gh pr create --title synthetic --body synthetic", "curl -X POST https://hooks.example.test/synthetic -d @payload.json",
    "npm run build", "pytest -x",
  ];
  const output = "synthetic output line\n".repeat(40);
  let t = now;
  const ev = (i: number, tag: string): ExecEventInput => {
    const s = b.sessions[i % b.sessions.length];
    return { ts: t, session_id: s.session_id, harness: s.harness, repo_root: s.repo_root, git_branch: s.git_branch, cwd: s.cwd, kind: "shell", target: commands[i % commands.length], status: i % 5 ? "ok" : "error", output, call_id: `synthetic-${tag}-${i}` };
  };
  // The hooks run inside ingestEvent's transaction (under a savepoint), whose commit the ingest pays once whatever
  // they do: each timed pair runs inside an open transaction too, committed outside the timing.
  const commit = () => {
    if (b.db.isTransaction) b.db.exec("COMMIT");
  };
  const pair = (tag: string) => (i: number): number => {
    const e = ev(i, tag);
    const s = b.sessions[i % b.sessions.length];
    const n = afterIngestLedger(b.db, e, { ts: t, mission_id: s.mission_id, cwd: s.cwd });
    afterVerifyIngest(b.db, { session_id: s.session_id, workstream_id: workstreamId(s.repo_root, s.git_branch), event_id: i + 1, kind: "shell", status: e.status, ts: t }, t);
    return n;
  };
  const step = () => {
    commit();
    t += 50;
    b.db.exec("BEGIN IMMEDIATE");
  };
  // No stop waiting on a check (the usual case): the ledger's work per outbound call and one indexed read.
  b.db.prepare("UPDATE sessions SET proof_gate_state = NULL, proof_gate_at = NULL WHERE proof_gate_state = 'pending'").run();
  let recorded = 0;
  const plain = pair("ledger");
  const hooks = timeCalls(2_000, 200, (i) => void (recorded += plain(i)), step);
  commit();
  // For the record (not a limit): the same results while a stop of each repository and harness waits on its check
  // (each result in that workstream reads the waiting session's evidence again until the check settles it).
  const waiting = b.sessions.filter((x, i) => b.sessions.findIndex((y) => y.repo_root === x.repo_root && y.flavor === x.flavor) === i);
  for (const s of waiting) b.db.prepare("UPDATE sessions SET proof_gate_state = 'pending', proof_gate_at = ? WHERE session_id = ?").run(t, s.session_id);
  const pend = pair("pending");
  const withPending = timeCalls(400, 40, (i) => void pend(i), step);
  commit();
  // The whole ingest of the same kind of result, for the record (the hooks run inside it, under a savepoint).
  const whole = timeCalls(2_000, 200, (i) => void ingestEvent(b.db, ev(10_000 + i, "ingest"), (t += 50)));
  console.log(`[bench] afterIngestLedger + afterVerifyIngest, no stop waiting: ${fmt(hooks)}; ${recorded} outbound calls recorded`);
  console.log(`[bench] the same while ${waiting.length} stops (one per repository and harness) wait on a check: ${fmt(withPending)}`);
  console.log(`[bench] ingestEvent shell with output (hooks included): ${fmt(whole)}`);
  assert.ok(recorded >= 1_000, `the ledger recorded the outbound calls (${recorded})`);
  assert.ok(pct(hooks, 99) < 1 * SLACK, `ledger plus verify hooks p99 ${pct(hooks, 99).toFixed(3)} ms`);
});
