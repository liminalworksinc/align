// Benchmark: align_brief("30d") over 50,000 SYNTHETIC exec events (generated below, labeled synthetic in harness and
// paths). The fixture goes through the real ingest path, so spans, spin detection and guardrail hits are all built.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb, MIN } from "../helpers.ts";
import { ingestEvent, type ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { recordSpend } from "../../../src/supervision/spend/record.ts";
import { brief } from "../../../src/supervision/engine/brief.ts";
import { addGuardrail } from "../../../src/supervision/engine/guardrails.ts";
import { tx } from "../../../src/supervision/db/open.ts";
import { createProject } from "../../../src/supervision/engine/projects.ts";
import { callTool } from "../../../src/supervision/mcp/server.ts";

const N = 50_000;
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const SPAN_30D = 30 * 24 * 60 * MIN;

function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

test(`align_brief("30d") over ${N} exec events runs in under 50ms`, async () => {
  const { db, home } = tmpDb();
  if (process.env.ALIGN_BENCH_KEEP) console.log(`[bench] db: ${home}/align.db`);
  const r = rng(42);
  const repos = Array.from({ length: 8 }, (_, i) => `/synthetic/repo${i}`);
  const sessions = Array.from({ length: 40 }, (_, i) => ({ id: `synthetic-s${i}`, repo: repos[i % 8], harness: ["claude-code", "codex", "antigravity", "opencode"][i % 4] }));
  addGuardrail(db, { scope: "repo", target_id: repos[0], enforcement: "observe", rule_type: "deny_git_push" });
  const kinds: [ExecEventInput["kind"], number][] = [["file_read", 0.35], ["file_edit", 0.2], ["shell", 0.25], ["search", 0.1], ["mcp", 0.05], ["git", 0.05]];
  const t0 = performance.now();
  tx(db, () => {
    for (let i = 0; i < N; i++) {
      const s = sessions[Math.floor(r() * sessions.length)];
      const ts = NOW - SPAN_30D + Math.floor((i / N) * SPAN_30D);
      let x = r();
      let kind: ExecEventInput["kind"] = "file_read";
      for (const [k, p] of kinds) if ((x -= p) <= 0) { kind = k; break; }
      const target =
        kind === "shell" ? ["npm test", "npm run build", "ls -la", "pytest -x"][Math.floor(r() * 4)] :
        kind === "git" ? (r() < 0.1 ? "git push" : "git status") :
        kind === "search" ? "TODO" : kind === "mcp" ? "synthetic-server/tool" : `${s.repo}/src/file${Math.floor(r() * 60)}.ts`;
      ingestEvent(db, { ts, session_id: s.id, harness: s.harness, repo_root: s.repo, git_branch: "main", kind, target, status: kind === "shell" && r() < 0.3 ? "error" : "ok" }, NOW);
      if (i % 10 === 0) {
        recordSpend(db, { request_key: `synthetic-${i}`, ts, session_id: s.id, harness: s.harness, provider: "anthropic", model: r() < 0.9 ? "claude-sonnet-5-5" : "synthetic-unpriced", input_tokens: 2000, output_tokens: 400, cache_read_tokens: 30_000 });
      }
    }
  });
  const buildMs = performance.now() - t0;
  // Six of the eight repos belong to three projects; two stay unclassified (the zero-key case).
  for (let p = 0; p < 3; p++) {
    createProject(db, { project_id: `synthetic-p${p}`, label: `Synthetic project ${p}`, description: "synthetic benchmark project", workstream_ids: [`repo${2 * p}@main`, `repo${2 * p + 1}@main`] }, "human", NOW);
  }
  db.exec("ANALYZE");
  const counts = db.prepare("SELECT (SELECT COUNT(*) FROM exec_events) AS ev, (SELECT COUNT(*) FROM exec_spans) AS sp, (SELECT COUNT(*) FROM spend_events) AS spend").get() as any;
  assert.equal(counts.ev, N);

  // Collect the fixture build's garbage first, so the timing measures the brief, not GC debt from 50k inserts.
  (globalThis as any).gc?.();
  const times: number[] = [];
  let out: any;
  for (let i = 0; i < 7; i++) {
    const a = performance.now();
    out = brief(db, { window: "30d" }, NOW);
    times.push(performance.now() - a);
  }
  const cold = times[0];
  const warm = times.slice(1).sort((a, b) => a - b);
  const median = warm[Math.floor(warm.length / 2)];
  const json = JSON.stringify(out);
  console.log(`[bench] fixture: ${counts.ev} events, ${counts.sp} spans, ${counts.spend} spend rows, built in ${Math.round(buildMs)}ms`);
  console.log(`[bench] align_brief(30d): first ${cold.toFixed(1)}ms, warm median ${median.toFixed(1)}ms, max ${Math.max(...warm).toFixed(1)}ms; ${json.length} chars (~${Math.round(json.length / 4)} tokens)`);
  assert.equal(out.summary.exec_events, N);
  assert.ok(median < 50, `warm median ${median.toFixed(1)}ms >= 50ms`);
  assert.ok(cold < 50, `first run ${cold.toFixed(1)}ms >= 50ms`);
  assert.ok(json.length <= 12_000, `brief is ${json.length} chars`);
  console.log(`[bench] trimmed_to_fit: ${JSON.stringify(out.trimmed_to_fit ?? [])}`);
  assert.equal(out.group_by, "project");
  assert.deepEqual(out.unclassified_workstreams.sort(), ["repo6@main", "repo7@main"]);

  const time = (f: () => unknown) => {
    const t: number[] = [];
    let last: unknown;
    for (let i = 0; i < 5; i++) {
      const a = performance.now();
      last = f();
      t.push(performance.now() - a);
    }
    return { median: t.sort((a, b) => a - b)[2], last };
  };
  const byWs = time(() => brief(db, { window: "30d", group_by: "workstream" }, NOW));
  console.log(`[bench] align_brief(30d, workstream): warm median ${byWs.median.toFixed(1)}ms; ${JSON.stringify(byWs.last).length} chars`);
  assert.ok(byWs.median < 50 && JSON.stringify(byWs.last).length <= 12_000);
  const ctx = { db, home: null, mcp_session_id: null, now: NOW };
  const spendTimes: number[] = [];
  let spend: any;
  for (let i = 0; i < 5; i++) {
    const a = performance.now();
    spend = JSON.parse((await callTool(ctx, "align_spend", { window: "30d", group_by: "project" })).content[0].text);
    spendTimes.push(performance.now() - a);
  }
  const spendMedian = spendTimes.sort((a, b) => a - b)[2];
  console.log(`[bench] align_spend(30d, project): warm median ${spendMedian.toFixed(1)}ms; groups ${spend.groups.map((g: any) => g.key).join(",")}`);
  assert.ok(spendMedian < 50, `align_spend project ${spendMedian.toFixed(1)}ms`);
  assert.ok(spend.groups.some((g: any) => g.key === "unclassified"));
});
