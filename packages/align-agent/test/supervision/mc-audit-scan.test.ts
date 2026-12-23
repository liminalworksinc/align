// align audit's transcript reader: resuming a partly read file, skipping rows the ledger holds, unread files, the
// deadline, oversized lines, symlinks and other owners, compressed Codex rollouts, privacy, and the worker runner.
// All transcripts, sessions, folders, models and prompts in this file are SYNTHETIC test data written by the tests.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { openDbReadOnly } from "../../src/supervision/db/open.ts";
import {
  inlineRunner, mergeScanResults, scanFile, settleScanRows, splitBySize, workerRunner, type ScanFile, type ScanResult, type ScanRunner,
} from "../../src/supervision/engine/audit-scan.ts";
import { AUDIT_LINE_MAX_BYTES } from "../../src/supervision/engine/mc-thresholds.ts";
import { AUDIT_DELTA_BUDGET_MS, renderAuditReceipt, renderAuditRubric, runAudit } from "../../src/supervision/engine/audit.ts";
import { rebuildRollups } from "../../src/supervision/engine/rollup.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import { repriceUnknown } from "../../src/supervision/spend/record.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { transcriptPatterns, zstdAvailable, type ParserState } from "../../src/supervision/workers/transcripts.ts";
import { tmpDb, tmpHome } from "./helpers.ts";

const MARKER = "SYNTHETIC-PROMPT-7f3a";
const NOW = Date.now();
const at = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
const pa = platformAdapter({ platform: "darwin", env: {}, homedir: () => "/syn/home", tmpdir: () => "/syn/tmp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });

function roots(base: string) {
  return { claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() };
}

const user = (sid: string, cwd: string, ts: string, text = "synthetic request") => ({ type: "user", sessionId: sid, cwd, timestamp: ts, message: { role: "user", content: text } });
const asst = (sid: string, ts: string, req: string, input = 1000, output = 100) => ({
  type: "assistant", sessionId: sid, timestamp: ts, requestId: req,
  message: { id: `m_${req}`, model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: input, output_tokens: output }, content: [{ type: "text", text: `Synthetic reply for ${req}, long enough to count as prose.` }] },
});
const jsonl = (lines: unknown[]): string => lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";

function claudeFile(base: string, sid: string, lines: unknown[]): string {
  const f = path.join(base, ".claude", "projects", "-synthetic-repo-a", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, jsonl(lines));
  return f;
}

const fileOf = (f: string, over: Partial<ScanFile> = {}): ScanFile => {
  const st = fs.statSync(f);
  return { path: f, parser: "claude", size: st.size, mtimeMs: st.mtimeMs, fromOffset: 0, state: null, compressed: /\.zst$/.test(f), ...over };
};
const keys = (r: ScanResult): string[] => r.rows.map((x) => x.request_key).sort();
const WIN = { from: NOW - 7 * 86_400_000, to: NOW + 60_000 };

test("a partly read file resumes from tail_files.offset with state_json: only the 2 new rows; a key already in the ledger is skipped", async () => {
  const { db, home } = tmpDb();
  const dbFile = path.join(home, "align.db");
  const base = tmpHome();
  const sid = "syn-partial";
  const f = claudeFile(base, sid, [user(sid, "/synthetic/repo-a", at(30)), asst(sid, at(29), "req_1"), asst(sid, at(28), "req_2")]);
  new Tailer(db, roots(base)).poll(NOW);
  assert.deepEqual((db.prepare("SELECT request_key FROM spend_events ORDER BY 1").all() as { request_key: string }[]).map((r) => r.request_key), ["claude-code:req_1", "claude-code:req_2"]);
  const tail = db.prepare("SELECT offset, state_json, size FROM tail_files WHERE path = ?").get(f) as { offset: number; state_json: string; size: number };
  assert.equal(tail.offset, fs.statSync(f).size);
  fs.appendFileSync(f, jsonl([asst(sid, at(20), "req_3"), asst(sid, at(19), "req_4")]));

  const scan = await scanFile(fileOf(f, { fromOffset: tail.offset, state: JSON.parse(tail.state_json) as ParserState }), Infinity, new Map());
  assert.deepEqual(keys(scan), ["claude-code:req_3", "claude-code:req_4"]);
  assert.equal(scan.files_read, 1);
  assert.equal(scan.bytes_read, fs.statSync(f).size - tail.offset);
  const settled = settleScanRows(db, scan, WIN, NOW);
  assert.equal(settled.length, 2);
  assert.ok(settled.every((r) => r.cost_micros! > 0 && r.pricing_basis === "estimated"));
  assert.ok(settled.every((r) => r.cwd === "/synthetic/repo-a"), "the ledger's session supplies the folder");

  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis)
              VALUES ('claude-code:req_3', ?, ?, 'claude-code', 'anthropic', 'claude-sonnet-5-5', 'main', 1, 'estimated')`).run(NOW - 20 * 60_000, sid);
  // 20 minutes ago can be yesterday (UTC), whose spend the audit reads from the day rollups.
  rebuildRollups(db);
  const again = settleScanRows(db, scan, WIN, NOW);
  assert.deepEqual(again.map((r) => r.request_key), ["claude-code:req_4"]);

  // The same through runAudit (delta): the ledger's 3 rows plus the 1 it lacks, the file read once.
  db.close();
  const ledger = openDbReadOnly(dbFile)!;
  try {
    const r = await runAudit({ window: "7d", now: NOW }, { db: ledger, dbFile, pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true });
    assert.equal(r.mode, "hot+delta");
    assert.equal(r.coverage.files_read, 1);
    assert.equal(r.models.reduce((n, m) => n + m.requests, 0), 4);
  } finally {
    ledger.close();
  }
});

test("an unread file gives every row and the session's folder", async () => {
  const base = tmpHome();
  const sid = "syn-unread";
  const f = claudeFile(base, sid, [user(sid, "/synthetic/repo-b", at(40)), asst(sid, at(39), "u1"), asst(sid, at(38), "u2"), asst(sid, at(37), "u3"), asst(sid, at(36), "u4")]);
  const scan = await scanFile(fileOf(f), Infinity, new Map());
  assert.deepEqual(keys(scan), ["claude-code:u1", "claude-code:u2", "claude-code:u3", "claude-code:u4"]);
  assert.equal(scan.sessions.get(sid), "/synthetic/repo-b");
  assert.ok(scan.rows.every((r) => r.cwd === "/synthetic/repo-b" && r.session_id === sid && r.model === "claude-sonnet-5-5"));
  assert.equal(scan.rows.find((r) => r.request_key === "claude-code:u1")!.ts, Date.parse(at(39)));
  const settled = settleScanRows(null, scan, WIN, NOW);
  assert.equal(settled.length, 4, "with no ledger every row is new");
  assert.ok(settled.every((r) => r.repo_root === null && r.workstream_id !== undefined));
});

test("a deadline in the past reads nothing and lists every file as not read within the time limit", async () => {
  const base = tmpHome();
  const files = ["d1", "d2"].map((sid) => claudeFile(base, sid, [user(sid, "/synthetic/repo-a", at(10)), asst(sid, at(9), `${sid}-r`)]));
  const res = await inlineRunner().run(files.map((f) => fileOf(f)), Date.now() - 1, new Map());
  assert.equal(res.files_read, 0);
  assert.equal(res.rows.length, 0);
  assert.deepEqual(res.files_skipped.map((s) => [path.basename(s.path), s.reason]).sort(), [["d1.jsonl", "time_limit"], ["d2.jsonl", "time_limit"]]);
  assert.ok(res.files_skipped.every((s) => s.state === null));

  const r = await runAudit({ window: "7d", now: NOW, deadline: Date.now() - 1 }, { db: null, dbFile: "", pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true });
  assert.equal(r.coverage.files_read, 0);
  assert.equal(r.coverage.files_unread, 2);
  assert.ok(r.coverage.notes.some((n) => n.includes("not read within the time limit")), r.coverage.notes.join(" | "));
  assert.ok(r.actions.some((a) => a.command === "align audit --cold --window 7d"));
});

test("a limited audit that leaves out transcript requests of sessions the ledger never recorded says so in the receipt and the rubric", async () => {
  const base = tmpHome();
  // Real folders (git files only, no git run): the receipt's repository, another repository, and folders that are gone.
  const work = path.join(base, "work");
  const repoA = path.join(work, "repo-a");
  const repoB = path.join(work, "repo-b");
  for (const r of [repoA, repoB]) {
    fs.mkdirSync(path.join(r, ".git"), { recursive: true });
    fs.writeFileSync(path.join(r, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
  const commonA = fs.realpathSync.native(path.join(repoA, ".git"));
  const sessions: [string, string | null, number][] = [
    ["syn-unrecorded", repoA, 3], // in the receipt's repository: left out, and said so
    ["syn-lane-gone", path.join(work, "repo-a.worktrees", "lane-gone"), 2], // a removed lane worktree of it: said so
    ["syn-no-folder", null, 1], // no folder at all: cannot be placed anywhere, said so
    ["syn-other-repo", repoB, 4], // another repository: not this receipt's, not counted at all
    ["syn-gone-elsewhere", path.join(work, "elsewhere", "gone"), 5], // a removed folder outside the repository: not counted
  ];
  for (const [sid, cwd, n] of sessions) {
    const asks = Array.from({ length: n }, (_, i) => asst(sid, at(30 - i - 1), `${sid}-${i}`, 50_000, 100));
    claudeFile(base, sid, cwd ? [user(sid, cwd, at(30)), ...asks] : asks);
  }
  const deps = { db: null, dbFile: "", pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true };
  // Unlimited: every request counts, and nothing is said about left-out requests.
  const all = await runAudit({ window: "7d", now: NOW, cold: true }, deps);
  assert.equal(all.models.reduce((n, m) => n + m.requests, 0), 15);
  assert.equal(all.coverage.unplaced_requests, undefined);
  assert.equal(renderAuditReceipt(all, { title: "relay" }).includes("Not counted"), false);
  // Limited to a repository's sessions (as align audit --pr-receipt builds it): only the 6 that may be this
  // repository's are said to be left out; the other repository's 4 and the 5 from elsewhere are not this receipt's.
  const r = await runAudit({ window: "7d", now: NOW, cold: true, sessions: ["syn-recorded-elsewhere"], repo: commonA }, deps);
  assert.deepEqual(r.models, []);
  assert.equal(r.totals.priced_usd, 0);
  assert.equal(r.coverage.unplaced_requests, 6);
  const sentence = "6 requests read from transcripts could not be matched to this repository's sessions (the Align ledger has not recorded them), so the figures here leave them out.";
  const receipt = renderAuditReceipt(r, { title: "relay" });
  assert.ok(receipt.includes(`**Agent spend:** $0.00 priced across 0 sessions.\n\n**Not counted:** ${sentence}\n`), receipt);
  const rubric = renderAuditRubric(r, { title: "relay" });
  const unresolved = rubric.slice(rubric.indexOf("### Unresolved"));
  assert.ok(unresolved.includes(`- ${sentence}`), rubric);
  assert.equal(unresolved.includes("Nothing found in this window."), false, "the review does not read as complete");
  // The other repository's receipt counts only its own 4 and the folderless 1.
  const other = await runAudit({ window: "7d", now: NOW, cold: true, sessions: [], repo: fs.realpathSync.native(path.join(repoB, ".git")) }, deps);
  assert.equal(other.coverage.unplaced_requests, 5);
  // One request: singular words.
  const one = { ...r, coverage: { ...r.coverage, unplaced_requests: 1 } };
  assert.ok(renderAuditReceipt(one, { title: "relay" }).includes("**Not counted:** 1 request read from transcripts could not be matched to this repository's sessions (the Align ledger has not recorded them), so the figures here leave it out."));
});

test("a mission receipt places unrecorded transcript requests by the mission's own sessions' folders", async () => {
  const { db, home } = tmpDb();
  const base = tmpHome();
  const repoA = path.join(base, "work", "repo-a");
  const repoB = path.join(base, "work", "repo-b");
  for (const r of [repoA, repoB]) {
    fs.mkdirSync(path.join(r, ".git"), { recursive: true });
    fs.writeFileSync(path.join(r, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
  const t0 = NOW - 3_600_000;
  db.prepare("INSERT INTO missions (mission_id, title, repo_root, created_at, updated_at) VALUES ('ms_00000000000000aa', 'Synthetic mission', ?, ?, ?)").run(repoA, t0, t0);
  db.prepare("INSERT INTO sessions (session_id, harness, capture_tier, cwd, repo_root, workstream_id, mission_id, started_at, last_active_at, status) VALUES ('syn-mission-1', 'claude-code', 'native', ?, ?, 'ws_syn', 'ms_00000000000000aa', ?, ?, 'idle')").run(repoA, repoA, t0, t0);
  for (const [sid, cwd, n] of [["syn-unrec-a", repoA, 2], ["syn-unrec-b", repoB, 3]] as const) {
    claudeFile(base, sid, [user(sid, cwd, at(30)), ...Array.from({ length: n }, (_, i) => asst(sid, at(29 - i), `${sid}-${i}`))]);
  }
  const ro = openDbReadOnly(path.join(home, "align.db"));
  try {
    const r = await runAudit({ window: "7d", now: NOW, cold: true, mission: "ms_00000000000000aa" }, { db: ro, dbFile: path.join(home, "align.db"), pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true });
    assert.equal(r.coverage.unplaced_requests, 2, "only the requests in the mission's repository");
  } finally {
    ro.close();
  }
});

test("the delta read stops 12,000 ms after the audit starts by default, budgetMs moves it, cold has none, and files left are time_limit", async () => {
  const base = tmpHome();
  claudeFile(base, "syn-budget", [user("syn-budget", "/synthetic/repo-a", at(10)), asst("syn-budget", at(9), "budget-r")]);
  const seen: number[] = [];
  const recording: ScanRunner = { run: async (files, deadline, manifests, onFile) => (seen.push(deadline), inlineRunner().run(files, deadline, manifests, onFile)) };
  const deps = { db: null, dbFile: "", pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true, runner: recording };
  const within = async (input: Parameters<typeof runAudit>[0], add: number) => {
    const before = Date.now();
    await runAudit({ window: "7d", now: NOW, ...input }, deps);
    const after = Date.now();
    const d = seen.at(-1)!;
    assert.ok(d >= before + add && d <= after + add, `deadline ${d - before} ms after the start, want ${add}`);
  };
  assert.equal(AUDIT_DELTA_BUDGET_MS, 12_000);
  await within({}, AUDIT_DELTA_BUDGET_MS);
  await within({ budgetMs: 250 }, 250);
  await runAudit({ window: "7d", now: NOW, cold: true }, deps);
  assert.equal(seen.at(-1), Infinity, "cold mode has no deadline");

  // A budget of 0: the deadline is the start, so the file is not read and is listed as time_limit.
  const r = await runAudit({ window: "7d", now: NOW, budgetMs: 0 }, { ...deps, runner: undefined });
  assert.equal(r.coverage.files_read, 0);
  assert.equal(r.coverage.files_unread, 1);
  assert.ok(r.coverage.notes.some((n) => n.includes("not read within the time limit")), r.coverage.notes.join(" | "));
});

test("the spend in a line over 512 KiB counts; a line over 32 MB is skipped, and the report says that its spend is not counted", async () => {
  const base = tmpHome();
  const sid = "syn-big";
  const long = asst(sid, at(5), "b2");
  long.message.content[0].text = "x".repeat(700 * 1024);
  const f = claudeFile(base, sid, [user(sid, "/synthetic/repo-a", at(6)), asst(sid, at(6), "b1"), long, asst(sid, at(4), "b3")]);
  const scan = await scanFile(fileOf(f), Infinity, new Map());
  assert.deepEqual([scan.gaps, keys(scan)], [0, ["claude-code:b1", "claude-code:b2", "claude-code:b3"]]);

  fs.appendFileSync(f, `${JSON.stringify({ ...asst(sid, at(3), "b4"), pad: "x".repeat(AUDIT_LINE_MAX_BYTES) })}\n${jsonl([asst(sid, at(2), "b5")])}`);
  const r = await runAudit({ window: "7d", now: NOW, cold: true }, { db: null, pricesFile: "", roots: roots(base), platform: pa });
  assert.equal(r.models.reduce((n, m) => n + m.requests, 0), 4);
  assert.ok(r.coverage.notes.includes("1 transcript line skipped: longer than 32 MB or not readable. Spend in them is not counted."), r.coverage.notes.join(" | "));
});

test("fast mode and US-only inference are in the price with no ledger, as they are with one", async () => {
  const base = tmpHome();
  const sid = "syn-priced";
  const row = (req: string, over: object) => { const r = asst(sid, at(5), req, 100_000, 10_000); return { ...r, message: { ...r.message, model: "claude-opus-5-6", usage: { ...r.message.usage, ...over } } }; };
  const lines = [user(sid, "/synthetic/repo-a", at(6)), row("p1", {}), row("p2", { speed: "fast" }), row("p3", { inference_geo: "us" }), row("p4", { inference_geo: "us", speed: "fast" }), row("p5", { inference_geo: "global", speed: "standard" })];
  const f = claudeFile(base, sid, lines);
  // $0.40 in and $0.20 out; fast mode costs twice that, US-only inference 1.1 times.
  const want = { p1: 600_000, p2: 1_200_000, p3: 660_000, p4: 1_320_000, p5: 600_000 };
  const costs = (rows: { request_key: string; cost_micros: number | null }[]) => Object.fromEntries(rows.map((r) => [r.request_key.split(":")[1], r.cost_micros]).sort());
  assert.deepEqual(costs(settleScanRows(null, await scanFile(fileOf(f), Infinity, new Map()), WIN, NOW)), want);

  const { db } = tmpDb();
  new Tailer(db, roots(base)).poll(NOW);
  const stored = () => costs(db.prepare("SELECT request_key, cost_micros FROM spend_events").all() as { request_key: string; cost_micros: number }[]);
  assert.deepEqual(stored(), want);
  // A row whose model gets its price later is given the same one.
  db.prepare("UPDATE spend_events SET cost_micros = NULL, pricing_basis = 'unpriced', unpriced_reason = 'unknown_model'").run();
  assert.equal(repriceUnknown(db, ["claude-opus-5-6"]), 5);
  assert.deepEqual(stored(), want);
  db.close();
});

test("a symlinked transcript and a file owned by another user are refused", { skip: process.platform === "win32" ? "POSIX only" : false }, async () => {
  const base = tmpHome();
  const sid = "syn-link";
  const real = claudeFile(base, sid, [user(sid, "/synthetic/repo-a", at(3)), asst(sid, at(3), "l1")]);
  const link = path.join(path.dirname(real), "syn-linked.jsonl");
  fs.symlinkSync(real, link);
  const s1 = await scanFile(fileOf(link), Infinity, new Map());
  assert.equal(s1.rows.length, 0);
  assert.deepEqual(s1.files_skipped.map((s) => s.reason), ["symlink"]);
  const s2 = await scanFile(fileOf(real), Infinity, new Map(), { uid: (process.getuid?.() ?? 0) + 1 });
  assert.deepEqual(s2.files_skipped.map((s) => s.reason), ["not_owner"]);
  assert.equal(s2.rows.length, 0);
  const s3 = await scanFile(fileOf(real), Infinity, new Map());
  assert.deepEqual(keys(s3), ["claude-code:l1"], "the real file itself is read");
});

function codexLines(): unknown[] {
  return [
    { type: "session_meta", timestamp: at(50), payload: { id: "thr-z", session_id: "codex-syn-z", cwd: "/synthetic/repo-z", thread_source: "user" } },
    { type: "turn_context", timestamp: at(50), payload: { model: "gpt-5.5", turn_id: "t1" } },
    { type: "event_msg", timestamp: at(49), payload: { type: "user_message", message: `${MARKER} please refactor` } },
    { type: "token_usage_record", timestamp: at(48), payload: { response_id: "resp_z1", usage: { input_tokens: 10_000, cached_input_tokens: 8000, output_tokens: 100 } } },
    { type: "token_usage_record", timestamp: at(47), payload: { response_id: "resp_z2", usage: { input_tokens: 12_000, cached_input_tokens: 9000, output_tokens: 200 } } },
  ];
}

test(".zst rollouts: counted as compressed and unread by default, read in cold mode, skipped with a reason without zstd", async (t) => {
  const base = tmpHome();
  const dir = path.join(base, ".codex", "sessions", "2026", "11", "20");
  fs.mkdirSync(dir, { recursive: true });
  const zst = path.join(dir, "rollout-synthetic-z.jsonl.zst");
  // A build without zstd: the reader names the reason and reads nothing.
  if (zstdAvailable()) fs.writeFileSync(zst, (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(jsonl(codexLines()))));
  else fs.writeFileSync(zst, "not really compressed");
  const noZstd = await scanFile({ ...fileOf(zst), parser: "codex" }, Infinity, new Map(), { zlib: {} as never });
  assert.deepEqual(noZstd.files_skipped.map((s) => s.reason), ["zstd_unavailable"]);
  assert.equal(noZstd.rows.length, 0);
  if (!zstdAvailable()) {
    t.skip("this Node build has no zlib.zstdDecompressSync, so the cold read of a .zst rollout cannot run");
    return;
  }
  const deps = { db: null, dbFile: "", pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true };
  const delta = await runAudit({ window: "7d", now: NOW }, deps);
  assert.equal(delta.coverage.compressed_unread, 1);
  assert.equal(delta.coverage.files_read, 0);
  assert.equal(delta.models.length, 0);
  assert.ok(delta.coverage.notes.some((n) => /compressed Codex transcript.*align audit --cold reads them/.test(n)), delta.coverage.notes.join(" | "));
  const cold = await runAudit({ window: "7d", now: NOW, cold: true }, deps);
  assert.equal(cold.mode, "cold");
  assert.equal(cold.coverage.compressed_unread, 0);
  assert.equal(cold.coverage.files_read, 1);
  assert.equal(cold.coverage.bytes_read, fs.statSync(zst).size);
  const m = cold.models.find((x) => x.harness === "codex")!;
  assert.equal(m.requests, 2);
  assert.ok(m.priced_usd! > 0);
  assert.equal(cold.totals.sessions, 1);
  assert.equal(cold.focus[0]?.label, "repo-z", "no git folder there: the folder name outside git");
});

test("a Codex rollout the service read under sessions/ and Codex then archived is not read again or reported unread, plain or .zst", async () => {
  const { db, home } = tmpDb();
  const dbFile = path.join(home, "align.db");
  const base = tmpHome();
  const sessions = path.join(base, ".codex", "sessions", "2026", "11", "20");
  const archived = path.join(base, ".codex", "archived_sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(archived, { recursive: true });
  const live = path.join(sessions, "rollout-syn-archived.jsonl");
  fs.writeFileSync(live, jsonl(codexLines()));
  new Tailer(db, roots(base)).poll(NOW);
  const row = db.prepare("SELECT offset, size FROM tail_files WHERE path = ?").get(live) as { offset: number; size: number };
  assert.equal(row.offset, fs.statSync(live).size, "the background service read the whole rollout");
  db.close();
  const moved = path.join(archived, path.basename(live));
  fs.renameSync(live, moved);

  const ledger = openDbReadOnly(dbFile)!;
  try {
    const deps = { db: ledger, dbFile, pricesFile: "", roots: roots(base), platform: pa };
    const delta = await runAudit({ window: "7d", now: NOW }, { ...deps, readTranscripts: true });
    assert.equal(delta.coverage.files_read, 0, "the archived file is not read again");
    assert.equal(delta.coverage.files_unread, 0);
    assert.deepEqual(delta.coverage.notes, []);
    assert.equal(delta.models.find((m) => m.harness === "codex")?.requests, 2, "the ledger's two rows, counted once");
    const hot = await runAudit({ window: "7d", now: NOW }, { ...deps, readTranscripts: false });
    assert.equal(hot.coverage.files_unread, 0, "hot mode (align_audit) does not call it unrecorded");
    assert.deepEqual(hot.coverage.notes, []);

    // Appended after the move (same inode): only the new part is read, from the ledger's offset.
    fs.appendFileSync(moved, jsonl([{ type: "token_usage_record", timestamp: at(30), payload: { response_id: "resp_z3", usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 50 } } }]));
    const resumed = await runAudit({ window: "7d", now: NOW }, { ...deps, readTranscripts: true });
    assert.equal(resumed.coverage.files_read, 1);
    assert.equal(resumed.coverage.bytes_read, fs.statSync(moved).size - row.offset, "read from the ledger's offset, not from the start");
    assert.equal(resumed.models.find((m) => m.harness === "codex")?.requests, 3);
  } finally {
    ledger.close();
  }

  // Compressed after archiving: the ledger holds its rows, so it is not "not read".
  if (zstdAvailable()) {
    const zst = `${moved}.zst`;
    fs.writeFileSync(zst, (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(fs.readFileSync(moved)));
    fs.rmSync(moved);
  } else {
    fs.renameSync(moved, `${moved}.zst`);
  }
  const ro = openDbReadOnly(dbFile)!;
  try {
    const r = await runAudit({ window: "7d", now: NOW }, { db: ro, dbFile, pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true });
    assert.equal(r.coverage.compressed_unread, 0);
    assert.equal(r.coverage.files_unread, 0);
    assert.ok(!r.coverage.notes.some((n) => /compressed Codex transcript/.test(n)), r.coverage.notes.join(" | "));
  } finally {
    ro.close();
  }
});

test("an archived Codex rollout over 50 MB that the ledger holds under its sessions/ path is one transcript in the bloat leak", async () => {
  const LIMIT = 50 * 1024 * 1024;
  const { db, home } = tmpDb();
  const dbFile = path.join(home, "align.db");
  const base = tmpHome();
  const archived = path.join(base, ".codex", "archived_sessions");
  fs.mkdirSync(archived, { recursive: true });
  // A sparse file: 52 MiB long, almost no disk used. The ledger row is the one the tailer wrote before Codex moved it.
  const big = path.join(archived, "rollout-syn-big.jsonl");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, LIMIT + 2 * 1024 * 1024);
  const st = fs.statSync(big);
  db.prepare("INSERT INTO tail_files (path, parser, ino, size, offset, state_json, updated_at) VALUES (?, 'codex', ?, ?, ?, '{}', ?)")
    .run(path.join(base, ".codex", "sessions", "2026", "11", "20", "rollout-syn-big.jsonl"), Number(st.ino), st.size, st.size, NOW - 60_000);
  db.close();
  const ro = openDbReadOnly(dbFile)!;
  try {
    const r = await runAudit({ window: "7d", now: NOW }, { db: ro, dbFile, pricesFile: "", roots: roots(base), platform: pa, readTranscripts: false });
    const codex = r.leaks.filter((l) => l.kind === "context_bloat" && l.evidence.label === "Codex transcripts");
    assert.equal(codex.length, 1, JSON.stringify(r.leaks));
    assert.equal(codex[0].count, 1, "the sessions/ row and the archived file are one transcript");
    assert.match(codex[0].text, /^1 Codex transcript grew past 50 MB/);
    assert.equal(r.coverage.files_unread, 0);
  } finally {
    ro.close();
  }
});

test("transcript text never reaches a result: the synthetic prompt marker is absent", async () => {
  const base = tmpHome();
  const sid = "syn-private";
  const f = claudeFile(base, sid, [
    user(sid, "/synthetic/repo-a", at(8), `${MARKER} secret plan`),
    { type: "assistant", sessionId: sid, timestamp: at(7), requestId: "p1", message: { id: "m_p1", model: "claude-sonnet-5-5", stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 5 }, content: [{ type: "text", text: `Echoing ${MARKER} in a reply long enough.` }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: `echo ${MARKER}` } }] } },
  ]);
  const scan = await scanFile(fileOf(f), Infinity, new Map());
  assert.equal(scan.rows.length, 1);
  const flat = (r: ScanResult) => JSON.stringify({ ...r, sessions: [...r.sessions], parents: [...r.parents] });
  assert.ok(!flat(scan).includes(MARKER));
  const report = await runAudit({ window: "7d", now: NOW }, { db: null, dbFile: "", pricesFile: "", roots: roots(base), platform: pa, readTranscripts: true });
  assert.ok(!JSON.stringify(report).includes(MARKER));
  assert.equal(report.coverage.files_read, 1);
});

test("workerRunner(2) returns the same result as inlineRunner() over 4 files", async () => {
  const base = tmpHome();
  const files: ScanFile[] = [];
  for (let i = 0; i < 4; i++) {
    const sid = `syn-w${i}`;
    const lines: unknown[] = [user(sid, `/synthetic/repo-${i}`, at(60))];
    for (let j = 0; j <= i * 3; j++) lines.push(asst(sid, at(59 - j), `w${i}-${j}`, 1000 + j, 10 + i));
    files.push(fileOf(claudeFile(base, sid, lines)));
  }
  assert.deepEqual(splitBySize(files, 2).flat().sort(), [0, 1, 2, 3]);
  const inline = await inlineRunner().run(files, Infinity, new Map());
  // Node 24 always has worker threads, so a failure here is a bug in the worker path, not a host limit: no skip.
  const viaWorkers = await workerRunner(2).run(files, Infinity, new Map());
  const norm = (r: ScanResult) => ({ ...r, rows: [...r.rows].sort((a, b) => (a.request_key < b.request_key ? -1 : 1)), sessions: [...r.sessions].sort(), parents: [...r.parents].sort() });
  assert.deepEqual(norm(viaWorkers), norm(inline));
  assert.equal(inline.rows.length, 1 + 4 + 7 + 10);
  assert.equal(inline.files_read, 4);
  assert.deepEqual(mergeScanResults([inline]).rows.length, inline.rows.length);
});

test("transcriptPatterns for the audit adds archived Codex sessions and .zst rollouts", () => {
  const r = roots("/synthetic/base");
  const audit = transcriptPatterns(r, { audit: true }).map(([g]) => g);
  const plain = transcriptPatterns(r).map(([g]) => g);
  assert.ok(audit.some((g) => g.includes(`${path.sep}archived_sessions${path.sep}`) && g.endsWith("rollout-*.jsonl")));
  assert.ok(audit.some((g) => g.includes(`${path.sep}sessions${path.sep}`) && g.endsWith("rollout-*.jsonl.zst")));
  assert.ok(audit.some((g) => g.includes(`${path.sep}archived_sessions${path.sep}`) && g.endsWith("rollout-*.jsonl.zst")));
  assert.ok(!plain.some((g) => g.includes("archived_sessions") || g.endsWith(".zst")));
});
