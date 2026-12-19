// Fast Codex discovery (PR 2): a new rollout in a recent day folder gets its session row on the next 2 s tick, day
// folders are listed only when they change (or every 5th tick), subagent threads never become sessions, and the
// transcript size is written at most once a minute. All repos, sessions, rollouts and models in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import type { Db } from "../../src/supervision/db/open.ts";
import { steerSessions } from "../../src/supervision/engine/dispatch.ts";
import { SteerError } from "../../src/supervision/engine/mailbox.ts";
import { CODEX_DISCOVER_MS, MISSION_LOOP_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import {
  RECENT_BUDGET_MS, RECENT_HOT_MS, RECENT_MAX_READS, RECENT_RELIST_EVERY, TRANSCRIPT_BYTES_EVERY_MS, Tailer, recentCodexDayFolders, type TailerRoots,
} from "../../src/supervision/workers/tailer.ts";
import { MC_T0, fakeClock, fakeWorktreeRepo, localDateOf, missionIdFor, writeRollout } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const roots = (dir: string): TailerRoots => ({
  claudeDir: path.join(dir, ".claude"), codexHome: path.join(dir, ".codex"), geminiDir: path.join(dir, ".gemini"), manifests: new Map(),
});
const sessionOf = (db: Db, id: string) =>
  db.prepare("SELECT session_id, harness, capture_tier, transcript_path, model, mission_id, transcript_bytes FROM sessions WHERE session_id = ?").get(id) as
    | { session_id: string; harness: string; capture_tier: string; transcript_path: string | null; model: string | null; mission_id: string | null; transcript_bytes: number }
    | undefined;
const sessionCount = (db: Db): number => (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The local calendar day before `ms`, by calendar (not 24 hours back). */
const localYesterday = (ms: number): string => {
  const d = new Date(ms);
  return localDateOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12).getTime());
};
/** Run fn with process.env.TZ set, then put it back. */
function withTz<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

test.beforeEach(() => clearMissionCaches());

test("a rollout in today's local folder has a codex session row (transcript path, model, mission) after one discoverRecent call", () => {
  const { db } = tmpDb();
  const dir = tmpDir();
  const r = roots(dir);
  const clock = fakeClock();
  const repo = fakeWorktreeRepo("synthetic-app", "main", dir);
  const file = writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-1", { cwd: repo.main, model: "gpt-5.5", sessionId: "syn-codex-1", ts: iso(clock.now() - 1000) });
  const tailer = new Tailer(db, r);
  assert.equal(sessionOf(db, "syn-codex-1"), undefined);
  const res = tailer.discoverRecent(clock.now());
  assert.deepEqual([res.found, res.read], [1, 1]);
  assert.equal(typeof res.ms, "number");
  const row = sessionOf(db, "syn-codex-1")!;
  assert.deepEqual(
    { harness: row.harness, capture_tier: row.capture_tier, transcript_path: row.transcript_path, model: row.model },
    { harness: "codex", capture_tier: "watcher", transcript_path: file, model: "gpt-5.5" },
  );
  assert.equal(row.mission_id, missionIdFor(`git:${fs.realpathSync.native(repo.gitDir)}@main`));
  assert.equal(row.transcript_bytes, fs.statSync(file).size);
  // Found again on the next tick: nothing new.
  assert.equal(tailer.discoverRecent(clock.advance(2000)).found, 0);
});

test("a new Codex thread can be steered after the next 2 s discovery tick, and not before", async () => {
  // align-d runs discoverRecent every CODEX_DISCOVER_MS and the handoff and dispatch loops every MISSION_LOOP_MS.
  assert.equal(CODEX_DISCOVER_MS, 2_000);
  assert.equal(MISSION_LOOP_MS, 2_000);
  const { db } = tmpDb();
  const dir = tmpDir();
  const r = roots(dir);
  const clock = fakeClock();
  const repo = fakeWorktreeRepo("synthetic-steer-app", "main", dir);
  writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-s", { cwd: repo.main, model: "gpt-5.5", sessionId: "syn-codex-s", ts: iso(clock.now() - 500) });
  const steerIt = (now: number) => steerSessions(db, { target: { session_id: "syn-codex-s" }, mode: "next_turn", message: "Rebase first (synthetic)." }, { wake: null }, now);
  await assert.rejects(steerIt(clock.now()), (err: unknown) => err instanceof SteerError && err.code === "unknown_session");
  new Tailer(db, r).discoverRecent(clock.advance(CODEX_DISCOVER_MS));
  const sent = await steerIt(clock.now());
  assert.deepEqual(sent.messages.map((m) => m.to_session_id), ["syn-codex-s"]);
});

test("a real-shaped rollout names its model in turn_context, and the session row picks it up", () => {
  const { db } = tmpDb();
  const dir = tmpDir();
  const r = roots(dir);
  const clock = fakeClock();
  writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-2", {
    cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-2", ts: iso(clock.now()),
    more: [{ type: "turn_context", timestamp: iso(clock.now()), payload: { model: "gpt-5.5-codex", turn_id: "t1", cwd: "/synthetic/relay-refactor" } }],
  });
  new Tailer(db, r).discoverRecent(clock.now());
  const row = sessionOf(db, "syn-codex-2")!;
  assert.equal(row.model, "gpt-5.5-codex");
  assert.equal((db.prepare("SELECT cwd FROM sessions WHERE session_id = 'syn-codex-2'").get() as { cwd: string }).cwd, "/synthetic/relay-refactor");
});

test("a rollout in the local yesterday folder is found (a thread started before midnight)", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  writeRollout(r.codexHome, localYesterday(clock.now()), "syn-codex-thread-3", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-3", ts: iso(clock.now() - 3_600_000) });
  assert.equal(new Tailer(db, r).discoverRecent(clock.now()).found, 1);
  assert.equal(sessionOf(db, "syn-codex-3")?.harness, "codex");
});

test("the UTC-today folder is watched when it differs from the local date", () => {
  // 03:00 UTC on Nov 20 is 19:00 on Nov 19 in Los Angeles: local today 11/19, local yesterday 11/18, UTC today 11/20,
  // and local tomorrow 11/20, UTC tomorrow 11/21, UTC yesterday 11/19 (repeats left out).
  const now = Date.parse("2026-11-20T03:00:00.000Z");
  withTz("America/Los_Angeles", () => {
    assert.deepEqual(recentCodexDayFolders(now), [path.join("2026", "11", "19"), path.join("2026", "11", "18"), path.join("2026", "11", "20"), path.join("2026", "11", "21")]);
    const { db } = tmpDb();
    const r = roots(tmpDir());
    writeRollout(r.codexHome, "2026-11-20", "syn-codex-thread-4", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-4", ts: iso(now) });
    assert.equal(new Tailer(db, r).discoverRecent(now).found, 1);
    assert.equal(sessionOf(db, "syn-codex-4")?.harness, "codex");
  });
  withTz("UTC", () => {
    assert.deepEqual(recentCodexDayFolders(now), [path.join("2026", "11", "20"), path.join("2026", "11", "19"), path.join("2026", "11", "21")], "same day: three folders");
  });
});

test("a Codex process in a time zone ahead of align-d's writes to tomorrow's folder, and the fast path finds it", () => {
  // align-d runs as a service in UTC; the person's shell runs Codex with TZ=Asia/Tokyo (UTC+9). At 16:00 UTC on Dec 10
  // it is 01:00 on Dec 11 in Tokyo, so Codex writes to 2026/12/11, which is neither align-d's local nor its UTC today.
  const now = Date.parse("2026-12-10T16:00:00.000Z");
  withTz("UTC", () => {
    assert.ok(recentCodexDayFolders(now).includes(path.join("2026", "12", "11")), "UTC tomorrow is watched");
    const { db } = tmpDb();
    const r = roots(tmpDir());
    writeRollout(r.codexHome, "2026-12-11", "syn-codex-thread-ahead", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-ahead", ts: iso(now) });
    assert.equal(new Tailer(db, r).discoverRecent(now).found, 1);
    assert.equal(sessionOf(db, "syn-codex-ahead")?.harness, "codex");
  });
  // And the other way: align-d in Tokyo (local Dec 11 01:00), Codex in Honolulu (UTC-10, Dec 10 06:00).
  withTz("Asia/Tokyo", () => assert.ok(recentCodexDayFolders(now).includes(path.join("2026", "12", "10"))));
});

test("an unchanged day folder is not listed for 4 ticks and is listed on the 5th; a changed one is listed at once", (t) => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  const day = localDateOf(clock.now());
  const first = writeRollout(r.codexHome, day, "syn-codex-thread-5", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-5", ts: iso(clock.now()) });
  const folder = path.dirname(first);
  const tailer = new Tailer(db, r);
  assert.equal(tailer.discoverRecent(clock.now()).found, 1);
  const spy = t.mock.method(fs, "readdirSync");
  const listings = () => spy.mock.calls.filter((c) => String(c.arguments[0]).startsWith(r.codexHome)).length;
  for (let i = 0; i < RECENT_RELIST_EVERY - 1; i++) tailer.discoverRecent(clock.advance(2000));
  assert.equal(listings(), 0, "4 ticks with no listing");
  tailer.discoverRecent(clock.advance(2000));
  assert.equal(listings(), 1, "the 5th tick lists the folder");
  // A new rollout changes the folder's mtime: the next tick lists it and reads the new file.
  writeRollout(r.codexHome, day, "syn-codex-thread-6", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-6", ts: iso(clock.now()) });
  const st = fs.statSync(folder);
  fs.utimesSync(folder, st.atime, new Date(st.mtimeMs + 5000));
  const res = tailer.discoverRecent(clock.advance(2000));
  assert.equal(listings(), 2);
  assert.equal(res.found, 1);
  assert.ok(sessionOf(db, "syn-codex-6"));
});

test("subagent threads (guardian review, parent thread) never create sessions", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  const day = localDateOf(clock.now());
  writeRollout(r.codexHome, day, "syn-thread-guardian", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-root", threadSource: "guardian_review", parentThreadId: "syn-thread-root", ts: iso(clock.now()) });
  writeRollout(r.codexHome, day, "syn-thread-sub", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-root", threadSource: "subagent", parentThreadId: "syn-thread-root", ts: iso(clock.now()) });
  const res = new Tailer(db, r).discoverRecent(clock.now());
  assert.equal(res.found, 2);
  assert.equal(sessionCount(db), 0);
});

test("transcript_bytes is written at most once a minute per file, and after a restart from the saved parser state", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  const file = writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-7", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-7", ts: iso(clock.now()) });
  const tailer = new Tailer(db, r);
  let writes = 0;
  const original = StatementSync.prototype.run;
  StatementSync.prototype.run = function (this: StatementSync, ...args: Parameters<StatementSync["run"]>) {
    if (/SET transcript_bytes/.test(this.sourceSQL)) writes++;
    return original.apply(this, args);
  };
  const t0 = clock.now();
  try {
    for (let i = 0; i <= 60; i++) {
      if (i > 0) fs.appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp: iso(clock.now()), payload: { type: "agent_message", message: `synthetic step ${i}` } }) + "\n");
      clock.set(t0 + i * 2000);
      tailer.discoverRecent(clock.now());
      if (i === 1) assert.notEqual(sessionOf(db, "syn-codex-7")!.transcript_bytes, fs.statSync(file).size, "held back within the minute");
    }
  } finally {
    StatementSync.prototype.run = original;
  }
  assert.equal(TRANSCRIPT_BYTES_EVERY_MS, 60_000);
  assert.equal(writes, 3, "at 0 s, 60 s and 120 s");
  assert.equal(sessionOf(db, "syn-codex-7")!.transcript_bytes, fs.statSync(file).size);
  // A file that stops growing still gets its last size once the minute has passed.
  fs.appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp: iso(clock.now()), payload: { type: "agent_message", message: "synthetic last" } }) + "\n");
  tailer.discoverRecent(clock.advance(2000));
  assert.notEqual(sessionOf(db, "syn-codex-7")!.transcript_bytes, fs.statSync(file).size);
  tailer.discoverRecent(clock.advance(TRANSCRIPT_BYTES_EVERY_MS));
  assert.equal(sessionOf(db, "syn-codex-7")!.transcript_bytes, fs.statSync(file).size);
  // A new tailer (align-d restarted) knows the file's session from the state saved with the file.
  fs.appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp: iso(clock.now()), payload: { type: "agent_message", message: "synthetic after restart" } }) + "\n");
  const again = new Tailer(db, r);
  assert.equal(again.discoverRecent(clock.advance(2000)).found, 1);
  assert.equal(sessionOf(db, "syn-codex-7")!.transcript_bytes, fs.statSync(file).size);
});

test("hot files are re-read each tick for 10 minutes, then left to the regular poll", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-8", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-8", ts: iso(clock.now()) });
  const tailer = new Tailer(db, r);
  tailer.discoverRecent(clock.now());
  assert.equal(tailer.discoverRecent(clock.advance(2000)).read, 1, "one hot file, one cheap re-read");
  assert.equal(tailer.discoverRecent(clock.advance(RECENT_HOT_MS)).read, 0, "out of the hot set");
});

test("a burst of new rollouts is read a few per tick (count bound), the rest first on later ticks, until every thread has its session", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  const n = 20;
  for (let i = 0; i < n; i++) {
    writeRollout(r.codexHome, localDateOf(clock.now()), `syn-codex-burst-${String(i).padStart(2, "0")}`, { cwd: "/synthetic/relay-refactor", sessionId: `syn-burst-${i}`, ts: iso(clock.now() - 1000) });
  }
  const tailer = new Tailer(db, r);
  const big = { maxReads: 8, budgetMs: 1e9 }; // the count bound alone: deterministic on any machine
  const first = tailer.discoverRecent(clock.now(), big);
  assert.deepEqual([first.found, first.read, first.deferred], [n, 8, 12]);
  assert.equal(sessionCount(db), 8, "only the files read have sessions so far");
  const second = tailer.discoverRecent(clock.advance(2000), big);
  assert.deepEqual([second.found, second.read], [0, 8]);
  assert.equal(sessionCount(db), 16, "the held files are read before the ones already read");
  tailer.discoverRecent(clock.advance(2000), big);
  assert.equal(sessionCount(db), n, "every thread has its session by the third tick");
  // Defaults: a bounded number of reads per tick.
  assert.equal(RECENT_MAX_READS, 8);
  assert.equal(RECENT_BUDGET_MS, 20);
});

test("with the time budget spent, a tick still reads one file, so discovery always makes progress", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  for (let i = 0; i < 3; i++) {
    writeRollout(r.codexHome, localDateOf(clock.now()), `syn-codex-slow-${i}`, { cwd: "/synthetic/relay-refactor", sessionId: `syn-slow-${i}`, ts: iso(clock.now() - 1000) });
  }
  const tailer = new Tailer(db, r);
  const spent = { maxReads: 8, budgetMs: 0 };
  assert.deepEqual([tailer.discoverRecent(clock.now(), spent).read, sessionCount(db)], [1, 1]);
  assert.deepEqual([tailer.discoverRecent(clock.advance(2000), spent).read, sessionCount(db)], [1, 2]);
  assert.deepEqual([tailer.discoverRecent(clock.advance(2000), spent).read, sessionCount(db)], [1, 3]);
});

test("a rollout read by discoverRecent is not counted again by poll", () => {
  const { db } = tmpDb();
  const r = roots(tmpDir());
  const clock = fakeClock();
  writeRollout(r.codexHome, localDateOf(clock.now()), "syn-codex-thread-9", {
    cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-9", ts: iso(clock.now()),
    more: [
      { type: "turn_context", timestamp: iso(clock.now()), payload: { model: "gpt-5.5", turn_id: "t1" } },
      { type: "token_usage_record", timestamp: iso(clock.now()), payload: { response_id: "resp_syn_1", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10 } } },
    ],
  });
  const tailer = new Tailer(db, r);
  tailer.discoverRecent(clock.now());
  tailer.poll(clock.advance(2000));
  tailer.poll(clock.advance(2000));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spend_events").get() as { n: number }).n, 1);
  assert.equal(sessionCount(db), 1);
  assert.equal(MC_T0 <= clock.now(), true);
});
