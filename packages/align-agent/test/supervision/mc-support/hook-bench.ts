// The ledger and timing helpers of the hook benchmarks (test/supervision/perf/mc-hook.bench.test.ts, and the watchdog
// bench beside it). seedHookBench makes a SYNTHETIC ledger: 100,000 exec events from 20 sessions on 4 fake git
// repositories (no git binary), every session on a mission, and a stored handoff packet per mission. Every
// repository, session, file and command is synthetic. These helpers live here, apart from the test file, so a second
// bench file can build on the same fixture (D24) without loading the first one's tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tx, stmt, type Db } from "../../../src/supervision/db/open.ts";
import { readPacket, refreshPackets } from "../../../src/supervision/engine/handoff.ts";
import { ingestEvent, type ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { clearMissionCaches } from "../../../src/supervision/engine/missions.ts";
import { parseHookInput, type HookInput } from "../../../src/supervision/hooks/handler.ts";
import { clearCommonDirCache, clearRepoCache } from "../../../src/supervision/workstream.ts";
import { fakeWorktreeRepo } from "./fixtures.ts";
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

/** A parsed hook input for one seeded session: a SessionStart, or a PreToolUse of a short shell command. */
export const hookInput = (s: BenchSession, event: "SessionStart" | "PreToolUse", i: number): HookInput => {
  const body: Record<string, unknown> = event === "SessionStart"
    ? { session_id: s.session_id, cwd: s.cwd, source: "startup" }
    : { session_id: s.session_id, cwd: s.cwd, tool_name: "Bash", tool_input: { command: i % 3 ? "npm test" : "ls -la" }, tool_use_id: `synthetic-call-${i}` };
  const input = parseHookInput(s.flavor, event, body, new Map());
  assert.ok(input, `${s.flavor} ${event} parses`);
  return input!;
};

/** The p-th percentile of an ascending list. */
export function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Times `n` calls of f after `warm` untimed ones; `before(i)` runs ahead of each call, outside the timing. Returns sorted milliseconds. */
export function timeCalls(n: number, warm: number, f: (i: number) => void, before?: (i: number) => void): number[] {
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

/** "p50, p99, max" of an ascending list of milliseconds, for a [bench] line. */
export const fmt = (t: number[]) => `p50 ${pct(t, 50).toFixed(3)} ms, p99 ${pct(t, 99).toFixed(3)} ms, max ${t[t.length - 1].toFixed(3)} ms`;
