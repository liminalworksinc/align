// align audit, hot path: its timing guard. Runs on its own (`npm test` runs test/serial after the concurrent suites,
// with --test-concurrency=1): timed beside other test files that spawn CLIs on the same cores, the audit took from
// 1.4 s to 3.8 s on the same macOS CI machine type for the same code, so the time measured their load, not the audit.
// All sessions, models and spend rows in this file are SYNTHETIC; disk figures come from a fake statfs, never the
// host disk.
import "../supervision/mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openDbReadOnly } from "../../src/supervision/db/open.ts";
import { runAudit, type AuditDeps, type AuditReport } from "../../src/supervision/engine/audit.ts";
import { rebuildRollups } from "../../src/supervision/engine/rollup.ts";
import { platformAdapter, type PlatformDeps } from "../../src/supervision/platform/os.ts";
import { tmpDb, tmpHome, T0 } from "../supervision/helpers.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = T0;

function fakeDarwin(over: Partial<PlatformDeps> = {}): PlatformDeps {
  return {
    platform: "darwin",
    env: {},
    homedir: () => "/syn/home",
    tmpdir: () => "/syn/tmp",
    realpath: (p: string) => p,
    statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }),
    ...over,
  };
}
const pa = platformAdapter(fakeDarwin());
const noRoots = () => {
  const base = tmpHome();
  return { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() };
};

async function audit(home: string, input: Parameters<typeof runAudit>[0] = {}, over: Partial<AuditDeps> = {}): Promise<AuditReport> {
  const dbFile = path.join(home, "align.db");
  const db = openDbReadOnly(dbFile)!;
  try {
    return await runAudit({ window: "7d", now: NOW, ...input }, { db, dbFile, pricesFile: "", roots: noRoots(), platform: pa, readTranscripts: false, ...over });
  } finally {
    db.close();
  }
}

test("hot audit of 100,000 spend rows over 90 days and 2,000 sessions finishes in under 3,000 ms", async (t) => {
  const { db, home } = tmpDb();
  t.after(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));
  db.exec("BEGIN");
  const ses = db.prepare(`INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at)
                          VALUES (?, 'claude-code', 'native', ?, 'main', ?, ?, 'idle', ?, ?)`);
  for (let s = 0; s < 2000; s++) {
    const temp = s % 10 === 0;
    const repo = temp ? null : `/syn/code/repo-${s % 40}`;
    ses.run(`s-perf-${s}`, repo, temp ? "job@nogit" : `repo-${s % 40}@main`, temp ? `/syn/tmp/job-${s}/w` : repo, NOW - 90 * DAY, NOW);
  }
  const ins = db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, input_tokens, output_tokens, cost_micros, pricing_basis, unpriced_reason)
                          VALUES (?, ?, ?, 'claude-code', 'anthropic', ?, 'main', ?, ?, ?, ?, ?)`);
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "synthetic-unknown-model"];
  for (let i = 0; i < 100_000; i++) {
    const model = models[i % 4];
    const unpriced = model === "synthetic-unknown-model";
    ins.run(`synthetic:perf-${i}`, NOW - Math.floor((i / 100_000) * 90 * DAY) - 1, `s-perf-${i % 2000}`, model, 1000 + (i % 500), 100, unpriced ? null : 1000 + (i % 977), unpriced ? "unpriced" : "estimated", unpriced ? "unknown_model" : null);
  }
  db.exec("COMMIT");
  rebuildRollups(db);
  db.close();
  const t0 = performance.now();
  const r = await audit(home, { window: "90d", sliceYield: true });
  const ms = performance.now() - t0;
  console.log(`hot audit over 100,000 synthetic spend rows: ${ms.toFixed(0)} ms (report elapsed_ms ${r.coverage.elapsed_ms})`);
  assert.ok(ms < 3000, `${ms} ms`);
  assert.equal(r.totals.sessions, 2000);
  assert.equal(r.totals.unpriced_requests, 25_000);
  assert.ok(Math.abs(r.focus.reduce((n, f) => n + f.share_pct, 0) - 100) <= 0.5);
});
