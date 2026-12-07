// Raw-event retention. All sessions, files and commands here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, T0 } from "./helpers.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { DEFAULT_POLICY, loadPolicy, newRetentionState, rawCompleteSince, retentionSlice } from "../../src/supervision/engine/retention.ts";
import { splitWindow } from "../../src/supervision/engine/rollup.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { DAY, HOUR } from "../../src/supervision/time.ts";

// "Now" is 40 days after T0 at 12:00 UTC; events sit at 06:00 UTC on each day.
const NOW = Math.floor(T0 / DAY) * DAY + 40 * DAY + 12 * HOUR;
const at = (daysAgo: number) => Math.floor(NOW / DAY) * DAY - daysAgo * DAY + 6 * HOUR;

function seed() {
  const { db } = tmpDb();
  for (const d of [3, 10, 20, 35]) {
    put(db, { at: at(d), session_id: "s1", kind: "file_read", target: `/synthetic/repo/r${d}.ts` });
    put(db, { at: at(d), session_id: "s1", kind: "shell", target: "ls -la", status: "ok" });
    put(db, { at: at(d), session_id: "s1", kind: "shell", target: "npm test", status: "ok" });
    put(db, { at: at(d), session_id: "s1", kind: "shell", target: "make deploy", status: "error" });
    put(db, { at: at(d), session_id: "s1", kind: "file_edit", target: `/synthetic/repo/e${d}.ts` });
    put(db, { at: at(d), session_id: "s1", kind: "git", target: `git commit -m "synthetic ${d}"`, status: "ok" });
    put(db, { at: at(d), session_id: "s1", kind: "steer_delivered", target: `m_${d}`, status: "ok" });
  }
  // On the 30-day window's edge day, just before the window starts: spend must not be rounded in.
  recordSpend(db, { request_key: "edge-spend", ts: at(30), session_id: "s1", harness: "synthetic-test", provider: "anthropic", model: "claude-sonnet-5-5", output_tokens: 5000 });
  recordSpend(db, { request_key: "old-spend", ts: at(35), session_id: "s1", harness: "synthetic-test", provider: "anthropic", model: "claude-sonnet-5-5", output_tokens: 100 });
  return db;
}

const left = (db: any) =>
  (db.prepare("SELECT kind, target, CAST((? - ts) / 86400000 AS INTEGER) AS age FROM exec_events ORDER BY kind, ts").all(NOW) as any[]).map((r) => `${r.kind}:${r.target}:${r.age}`);

function runAll(db: any, policy = DEFAULT_POLICY, budget = 15) {
  const st = newRetentionState();
  let slices = 0;
  for (let r = retentionSlice(db, policy, st, NOW, budget); r.more && slices < 10_000; r = retentionSlice(db, policy, st, NOW, budget)) slices++;
  return { st, slices };
}

test("raw rows expire by class: reads 7d, routine commands 14d, edits and failures 30d; commits and steering stay", () => {
  const db = seed();
  const rollup = db.prepare("SELECT kind, status, SUM(n) AS n FROM rollup_events GROUP BY 1, 2 ORDER BY 1, 2").all();
  runAll(db);
  const rows = left(db);
  const has = (s: string) => rows.includes(s);
  assert.ok(has("file_read:/synthetic/repo/r3.ts:3") && !has("file_read:/synthetic/repo/r10.ts:10"));
  assert.ok(has("shell:ls -la:10") && !rows.some((r) => r.startsWith("shell:ls -la:20")));
  assert.ok(has("shell:npm test:20") && !rows.some((r) => r.startsWith("shell:npm test:35"))); // a test run is forensic
  assert.ok(has("shell:make deploy:20") && !rows.some((r) => r.startsWith("shell:make deploy:35")));
  assert.ok(has("file_edit:/synthetic/repo/e20.ts:20") && !has("file_edit:/synthetic/repo/e35.ts:35"));
  assert.equal(rows.filter((r) => r.startsWith("git:")).length, 4); // commits are kept
  assert.equal(rows.filter((r) => r.startsWith("steer_delivered:")).length, 4);
  // Rollups and spend are untouched.
  assert.deepEqual(db.prepare("SELECT kind, status, SUM(n) AS n FROM rollup_events GROUP BY 1, 2 ORDER BY 1, 2").all(), rollup);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spend_events").get() as any).n, 2);
  assert.equal(rawCompleteSince(db), NOW - 7 * DAY);
  // A second run finds nothing more and does not rescan kept rows.
  const again = retentionSlice(db, DEFAULT_POLICY, newRetentionState(), NOW);
  assert.deepEqual([again.deleted, again.more], [0, false]);
});

test("expiry runs in time-boxed slices that resume where they stopped", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 3000; i++) put(db, { at: at(20) + i, session_id: "bulk", kind: "file_read", target: `/synthetic/repo/b${i}.ts` });
  const { st, slices } = runAll(db, DEFAULT_POLICY, 1);
  assert.ok(slices > 1, `${slices} slices`);
  assert.equal(st.expired, 3000);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM exec_events").get() as any).n, 0);
});

test("the policy file can lengthen windows but never go under the 7-day floor", () => {
  const f = path.join(tmpHome(), "retention.json");
  assert.deepEqual(loadPolicy(f).policy, DEFAULT_POLICY);
  fs.writeFileSync(f, JSON.stringify({ light_days: 1, routine_days: 60 }));
  assert.deepEqual(loadPolicy(f).policy, { enabled: true, light_days: 7, routine_days: 60, forensic_days: 60 });
  fs.writeFileSync(f, JSON.stringify({ enabled: false }));
  const off = loadPolicy(f).policy;
  assert.equal(off.enabled, false);
  const db = seed();
  const before = left(db).length;
  runAll(db, off);
  assert.equal(left(db).length, before);
  fs.writeFileSync(f, "{not json");
  assert.match(loadPolicy(f).error!, /retention\.json/);
});

test("briefs past the raw window are answered from whole-day rollups and say so; nothing is undercounted", async () => {
  const db = seed();
  const win = { window: "30d" };
  const b = brief(db, win, NOW) as any;
  const before = b.summary.exec_events;
  runAll(db);
  const after = brief(db, win, NOW) as any;
  assert.deepEqual(after.summary.spend, b.summary.spend);
  assert.equal(after.summary.spend.requests, 0);
  // The 30-day window starts at 12:00 on a day whose raw rows expired: that whole day comes from its rollup.
  const edgeDay = (db.prepare("SELECT SUM(n) AS n FROM rollup_events WHERE day = ?").get(Math.floor((NOW - 30 * DAY) / DAY)) as any).n ?? 0;
  assert.equal(after.summary.exec_events, before + edgeDay);
  assert.match(after.coverage.note, /rollups/);
  assert.equal(after.coverage.raw_complete_since, new Date(NOW - 7 * DAY).toISOString());
  assert.equal((brief(db, { window: "2h" }, NOW) as any).coverage, undefined);
  assert.match((brief(db, { window: "30d", filter: { session_id: "s1" } }, NOW) as any).coverage.note, /incomplete/);
  const log = JSON.parse((await callTool({ db, home: null, mcp_session_id: null, now: NOW }, "align_exec_log", { window: "30d" })).content[0].text);
  assert.equal(log.retention.degraded, true);
  const recent = JSON.parse((await callTool({ db, home: null, mcp_session_id: null, now: NOW }, "align_exec_log", { window: "2d" })).content[0].text);
  assert.equal(recent.retention, undefined);
});

test("splitWindow rounds only an edge older than complete raw history out to the whole day", () => {
  const win = { label: "x", from: 10 * DAY + 12 * HOUR, to: 20 * DAY + 6 * HOUR };
  assert.deepEqual(splitWindow(win), { days: [11, 20], raw: [[win.from, 11 * DAY], [20 * DAY, win.to]] });
  assert.deepEqual(splitWindow(win, false, 15 * DAY), { days: [10, 20], raw: [[20 * DAY, win.to]] });
  const old = { label: "x", from: 3 * DAY + HOUR, to: 3 * DAY + 2 * HOUR };
  assert.deepEqual(splitWindow(old, false, 10 * DAY), { days: [3, 4], raw: [] });
});
