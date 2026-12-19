// Benchmark: the hook hot path with missions on (PR 2 task 12, spec 1.2.2), over a SYNTHETIC ledger made below by
// seedHookBench: 100,000 exec events from 20 sessions on 4 fake git repositories (no git binary), every session on a
// mission, and a stored handoff packet per mission. Every repository, session, file and command is synthetic. Run it
// alone (npm run test:supervision:perf): wall-clock percentiles measured beside other test files also measure how busy
// the machine is. PR 3 and PR 4 extend this file (D24): build on seedHookBench rather than a second fixture.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tx, stmt, type Db } from "../../../src/supervision/db/open.ts";
import { buildHandoff, markPacketDirty, materializeHandoff, readPacket, refreshPackets } from "../../../src/supervision/engine/handoff.ts";
import { ingestEvent, type ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { clearMissionCaches, missionCounters } from "../../../src/supervision/engine/missions.ts";
import { handleHook, parseHookInput, type HookInput } from "../../../src/supervision/hooks/handler.ts";
import { HandoffDelivery, handoffGate } from "../../../src/supervision/hooks/handoff-delivery.ts";
import { clearCommonDirCache, clearRepoCache } from "../../../src/supervision/workstream.ts";
import { fakeWorktreeRepo } from "../mc-support/fixtures.ts";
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

/** Times `n` calls of f after `warm` untimed ones; returns sorted milliseconds. */
function timeCalls(n: number, warm: number, f: (i: number) => void): number[] {
  for (let i = 0; i < warm; i++) f(i);
  (globalThis as { gc?: () => void }).gc?.();
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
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
