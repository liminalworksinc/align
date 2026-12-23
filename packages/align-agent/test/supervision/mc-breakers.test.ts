// Circuit breakers (engine/breakers.ts) wired into ingestEvent, recordContextTokens and the tailer's transcript size:
// exact thresholds, the 2-hour dedupe, one count per started and finished call, live events only, and no writes to
// exec_spans. Every session, file, command and transcript here is SYNTHETIC (/synthetic/... paths, made-up ids).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../src/supervision/db/open.ts";
import { tx } from "../../src/supervision/db/open.ts";
import {
  BREAKER_COOLDOWN_MS, bloatTokens, breakerKey, breakerSafely, checkContextBloat, pollTrip, resetBreakerMemory, setBreakerMessages, shownFile, thrashTrip, tripBreaker, updateBreakers,
} from "../../src/supervision/engine/breakers.ts";
import { ingestEvent, recentEditCount, recordContextTokens, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import { BLOAT_TOKENS, BLOAT_TRANSCRIPT_BYTES, POLL_ALERT, POLL_NUDGE, POLL_WINDOW_MS, THRASH_ALERT, THRASH_NUDGE } from "../../src/supervision/engine/mc-thresholds.ts";
import { TRANSCRIPT_BYTES_EVERY_MS, Tailer, type TailerRoots } from "../../src/supervision/workers/tailer.ts";
import { MC_T0, fakeClock, localDateOf, seedEvent, seedMission, seedSession, seedSpan, writeRollout } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

// As a service with --steering runs; loops.test.ts covers one that sends nothing.
setBreakerMessages(true);

const NOW = MC_T0;
const MIN = 60_000;
const REPO = "/synthetic/relay-refactor";
const CORE = `${REPO}/src/core.ts`;

interface NoteRow { dedupe_key: string; source_type: string; severity: string; title: string; body: string; channel: string; mission_id: string | null; created_at: number }
interface MsgRow { to_session_id: string; mode: string; body: string; origin: string | null; created_at: number; expires_at: number }
// One row per notice: its terminal row. A breaker names no channel, so the severity picks them (engine/notify.ts
// DEFAULT_NOTIFY_CHANNELS, PR 5): every severity includes the terminal, a nudge (medium) adds desktop, an alert (high)
// desktop and slack; channelsOf checks the rest.
const notes = (db: Db): NoteRow[] =>
  (db.prepare("SELECT dedupe_key, source_type, severity, title, body, channel, mission_id, created_at FROM notifications WHERE channel = 'terminal' ORDER BY created_at, rowid").all() as unknown as NoteRow[]).map((r) => ({ ...r }));
const channelsOf = (db: Db, dedupe_key: string): string[] =>
  (db.prepare("SELECT channel FROM notifications WHERE dedupe_key = ? ORDER BY channel").all(dedupe_key) as { channel: string }[]).map((r) => r.channel);
const msgs = (db: Db): MsgRow[] =>
  (db.prepare("SELECT to_session_id, mode, body, origin, created_at, expires_at FROM mailbox_messages ORDER BY created_at, rowid").all() as unknown as MsgRow[]).map((r) => ({ ...r }));
const spans = (db: Db) => (db.prepare("SELECT * FROM exec_spans ORDER BY span_id").all() as Record<string, unknown>[]).map((r) => ({ ...r }));

let calls = 0;
/** Ingest one live event of session `sid` at `at`, judged at `now` (default: the event's own time). */
function put(db: Db, sid: string, over: Partial<ExecEventInput>, at: number, now = at): void {
  ingestEvent(db, {
    ts: at, session_id: sid, harness: "codex", repo_root: REPO, git_branch: "main", kind: "file_read", target: `${REPO}/notes-${calls++}.md`, status: "ok", ...over,
  }, now);
}
const edit = (db: Db, sid: string, at: number, file = CORE) => put(db, sid, { kind: "file_edit", target: file }, at);
const passTest = (db: Db, sid: string, at: number) => put(db, sid, { kind: "shell", target: "npm test", status: "ok", exit_code: 0 }, at);
const sleep = (db: Db, sid: string, at: number, over: Partial<ExecEventInput> = {}) => put(db, sid, { kind: "shell", target: "sleep 30", ...over }, at);

test("thrashTrip and pollTrip fire exactly at their thresholds", () => {
  assert.equal(THRASH_NUDGE, 4);
  assert.equal(THRASH_ALERT, 6);
  assert.equal(POLL_NUDGE, 5);
  assert.equal(POLL_ALERT, 10);
  const levels = (f: (n: number) => { level: string } | null) => Array.from({ length: 12 }, (_, i) => f(i)?.level ?? "-").join(",");
  assert.equal(levels((n) => thrashTrip("ses_t", CORE, n)), "-,-,-,-,nudge,-,alert,-,-,-,-,-");
  assert.equal(levels((n) => pollTrip("ses_t", n)), "-,-,-,-,-,nudge,-,-,-,-,alert,-");
  const texts = [thrashTrip("ses_t", CORE, 4, "src/core.ts")!, thrashTrip("ses_t", CORE, 6, "src/core.ts")!, pollTrip("ses_t", 5)!, pollTrip("ses_t", 10)!].map((t) => t.text);
  assert.deepEqual(texts, [
    "Align: you have edited src/core.ts 4 times with no passing check in between. Run the test or type check that covers it before editing again.",
    "Align: you have edited src/core.ts 6 times with no passing check in between. Stop and explain the problem before the next edit.",
    "Align: this session has waited with sleep 5 times. Ask the person to set up a watch instead of polling.",
    "Align: this session has waited with sleep 10 times in 15 minutes. Stop polling and ask the person to set up a watch.",
  ]);
  for (const t of texts) assert.doesNotMatch(t, /[\u2013\u2014]/);
  assert.equal(shownFile(CORE, REPO), "src/core.ts");
  assert.equal(shownFile("/elsewhere/deep/file.py", REPO), "file.py");
  assert.equal(breakerKey({ kind: "thrash", level: "nudge", session_id: "ses_t", key: CORE }).replace(/[0-9a-f]{8}$/, "<sha8>"), "brk:thrash:nudge:ses_t:<sha8>");
});

test("thrash: a nudge at the 4th edit and an alert at the 6th, each with a notice and an advisory; nothing between", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_thrash";
  for (let i = 1; i <= 7; i++) {
    edit(db, sid, NOW + i * 1000);
    const n = notes(db).length;
    assert.equal(n, i < 4 ? 0 : i < 6 ? 1 : 2, `after edit ${i}`);
  }
  const [nudge, alert] = notes(db);
  assert.equal(nudge.source_type, "circuit_breaker");
  assert.equal(nudge.severity, "medium");
  assert.equal(nudge.channel, "terminal");
  assert.equal(nudge.dedupe_key, breakerKey({ kind: "thrash", level: "nudge", session_id: sid, key: CORE }));
  assert.deepEqual(channelsOf(db, nudge.dedupe_key), ["desktop", "terminal"], "a medium notice: desktop and terminal");
  assert.deepEqual(channelsOf(db, alert.dedupe_key), ["desktop", "slack", "terminal"], "a high notice: desktop, terminal and slack");
  assert.match(nudge.title, /Codex session keeps editing src\/core\.ts/);
  assert.match(nudge.body, /edited src\/core\.ts 4 times in 15 minutes with no passing check in between\. Align has a message waiting for it: run the check that covers the file first\./);
  assert.equal(alert.severity, "high");
  assert.equal(alert.dedupe_key, breakerKey({ kind: "thrash", level: "alert", session_id: sid, key: CORE }));
  assert.match(alert.body, /6 times/);
  const m = msgs(db);
  assert.equal(m.length, 2);
  assert.equal(m[0].mode, "mid_turn_advisory");
  assert.equal(m[0].to_session_id, sid);
  assert.equal(m[0].origin, null, "Align's own message");
  assert.equal(m[0].expires_at - m[0].created_at, 30 * MIN);
  assert.match(m[0].body, /edited src\/core\.ts 4 times/);
  assert.match(m[1].body, /6 times with no passing check in between\. Stop and explain/);
  for (const r of [...notes(db), ...m]) assert.doesNotMatch(`${"title" in r ? r.title : ""} ${r.body}`, /[\u2013\u2014]/);
});

test("thrash counts code files only and starts over after a passing test", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  for (let i = 1; i <= 6; i++) edit(db, "ses_docs", NOW + i * 1000, `${REPO}/README.md`);
  assert.equal(notes(db).length, 0, "a Markdown file is not code");
  for (let i = 1; i <= 3; i++) edit(db, "ses_reset", NOW + i * 1000);
  passTest(db, "ses_reset", NOW + 4000);
  for (let i = 5; i <= 7; i++) edit(db, "ses_reset", NOW + i * 1000);
  assert.equal(notes(db).length, 0, "3 edits since the passing test");
  edit(db, "ses_reset", NOW + 8000);
  assert.equal(notes(db).length, 1, "the 4th edit since the pass nudges");
  // recentEditCount is the spin count: all 7 edits in the window, pass or not.
  assert.equal(recentEditCount(db, "ses_reset", CORE, NOW - 15 * MIN, NOW + 8000), 7);
  // A failing test does not reset the count.
  const { db: db2 } = tmpDb();
  for (let i = 1; i <= 3; i++) edit(db2, "ses_fail", NOW + i * 1000);
  put(db2, "ses_fail", { kind: "shell", target: "npm test", status: "error", exit_code: 1 }, NOW + 3500);
  edit(db2, "ses_fail", NOW + 4000);
  assert.equal(notes(db2).length, 1);
});

test("a trip within 2 hours of the same trip queues no second notice and no second advisory; after 2 hours it does", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_dedupe";
  const four = (start: number) => {
    for (let i = 1; i <= 4; i++) edit(db, sid, start + i * 1000);
  };
  four(NOW);
  assert.equal(notes(db).length, 1);
  passTest(db, sid, NOW + 10_000);
  four(NOW + 20_000);
  assert.equal(notes(db).length, 1, "same nudge within 2 hours: suppressed");
  assert.equal(msgs(db).length, 1, "and no second advisory");
  const later = NOW + BREAKER_COOLDOWN_MS + MIN;
  four(later);
  assert.equal(notes(db).length, 2, "past 2 hours it is queued again");
  assert.equal(msgs(db).length, 2);
  assert.equal(BREAKER_COOLDOWN_MS, 2 * 3_600_000);
  // tripBreaker reports the suppression.
  const trip = thrashTrip(sid, CORE, 4, "src/core.ts")!;
  assert.equal(tripBreaker(db, trip, later + 119 * MIN), false);
  assert.equal(tripBreaker(db, trip, later + 121 * MIN), true);
});

test("poll: a nudge at the 5th wait and an alert at the 10th within 15 minutes; waits older than the window drop out", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_poll";
  for (let i = 1; i <= 11; i++) {
    sleep(db, sid, NOW + i * 1000, i % 2 ? {} : { target: "while ! test -f /tmp/synthetic-ready; do sleep 2; done" });
    assert.equal(notes(db).length, i < 5 ? 0 : i < 10 ? 1 : 2, `after wait ${i}`);
  }
  const [nudge, alert] = notes(db);
  assert.equal(nudge.severity, "medium");
  assert.equal(nudge.dedupe_key, breakerKey({ kind: "poll", level: "nudge", session_id: sid, key: "sleep" }));
  assert.equal(alert.severity, "high");
  assert.match(msgs(db)[0].body, /waited with sleep 5 times/);
  // Another session: 4 waits, a gap longer than the window, then 4 more: never 5 inside 15 minutes.
  for (let i = 0; i < 4; i++) sleep(db, "ses_poll_slow", NOW + i * 1000);
  for (let i = 0; i < 4; i++) sleep(db, "ses_poll_slow", NOW + POLL_WINDOW_MS + MIN + i * 1000);
  assert.equal(notes(db).filter((n) => n.dedupe_key.includes("ses_poll_slow")).length, 0);
  // Commands that are not waits do not count.
  for (let i = 0; i < 6; i++) put(db, "ses_poll_other", { kind: "shell", target: "npm test -- --watch=false" }, NOW + i * 1000);
  assert.equal(notes(db).filter((n) => n.dedupe_key.includes("ses_poll_other")).length, 0);
});

test("a started and finished pair of one call counts once", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_pairs";
  for (let i = 1; i <= 5; i++) {
    const call_id = `toolu_synthetic_${i}`;
    sleep(db, sid, NOW + i * 2000, { call_id, status: "started" });
    if (i === 3) assert.equal(notes(db).length, 0, "after 3 starts (5 events so far)");
    sleep(db, sid, NOW + i * 2000 + 500, { call_id, status: "ok" });
    assert.equal(notes(db).length, i < 5 ? 0 : 1, `after pair ${i}`);
  }
  // A denied wait never ran.
  resetBreakerMemory();
  const { db: db2 } = tmpDb();
  for (let i = 1; i <= 6; i++) sleep(db2, "ses_denied", NOW + i * 1000, { status: "denied" });
  assert.equal(notes(db2).length, 0);
});

test("backfill (events older than 30 minutes) never trips and never fills the poll window", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_backfill";
  const old = NOW - 31 * MIN;
  for (let i = 0; i < 10; i++) {
    put(db, sid, { kind: "file_edit", target: CORE }, old + i * 1000, NOW);
    put(db, sid, { kind: "shell", target: "sleep 10" }, old + i * 1000 + 500, NOW);
  }
  assert.equal(notes(db).length, 0);
  assert.equal(msgs(db).length, 0);
  // The live waits that follow start from zero: the 5th live one nudges, not the 1st.
  for (let i = 1; i <= 5; i++) {
    sleep(db, sid, NOW + i * 1000);
    assert.equal(notes(db).length, i < 5 ? 0 : 1, `live wait ${i}`);
  }
  assert.equal(updateBreakers(db, { session_id: sid, kind: "shell", status: "ok", target: "sleep 1", full: "sleep 1", completion: false, ts: old }, NOW), null);
});

test("breakers never write exec_spans", () => {
  const src = fs.readFileSync(new URL("../../src/supervision/engine/breakers.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b[^"'`]*\bexec_spans\b/i);
  resetBreakerMemory();
  const { db } = tmpDb();
  const sid = "ses_spans";
  seedSession(db, { session_id: sid, harness: "codex", repo_root: REPO });
  seedSpan(db, { session_id: sid, span_id: "sp_synthetic_fixed", poll_count: 2, max_file_edits: 3, thrashed_file: null });
  for (let i = 1; i <= 6; i++) seedEvent(db, { session_id: sid, ts: NOW + i, kind: "file_edit", target: CORE, status: "ok", cmd_prefix: null, is_test: 0, is_verify: 0 });
  const before = spans(db);
  // Called directly (not through ingest, whose span compactor owns the counters): trips at 4 and 6 edits and 5 waits.
  assert.equal(updateBreakers(db, { session_id: sid, kind: "file_edit", status: "ok", target: CORE, full: null, completion: false, ts: NOW + 6, repo_root: REPO }, NOW + 6)?.level, "alert");
  for (let i = 1; i <= 5; i++) updateBreakers(db, { session_id: sid, kind: "shell", status: "ok", target: "sleep 5", full: "sleep 5", completion: false, ts: NOW + 10 + i }, NOW + 10 + i);
  assert.ok(notes(db).length >= 2);
  assert.deepEqual(spans(db), before);
});

test("bloat: the prompt fill crossing the threshold marks the handoff stale and nudges once; ALIGN_COMPACT_WARN_TOKENS overrides", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const mission = seedMission(db, { title: "relay-refactor" });
  const sid = "ses_bloat";
  seedSession(db, { session_id: sid, harness: "claude-code", mission_id: mission.mission_id, last_active_at: NOW });
  db.prepare(`INSERT INTO handoff_packets (packet_key, mission_id, packet_sha256, packet_json, packet_md, dirty, updated_at) VALUES (?, ?, 'sha-synthetic', '{}', '', 0, ?)`)
    .run(`ms:${mission.mission_id}`, mission.mission_id, NOW - MIN);
  const dirty = () => (db.prepare("SELECT dirty FROM handoff_packets WHERE packet_key = ?").get(`ms:${mission.mission_id}`) as { dirty: number }).dirty;
  assert.equal(bloatTokens({}), BLOAT_TOKENS);
  recordContextTokens(db, sid, 400_000, NOW, NOW);
  assert.equal(notes(db).length, 0);
  assert.equal(dirty(), 0);
  recordContextTokens(db, sid, BLOAT_TOKENS + 20_000, NOW + 1000, NOW + 1000);
  assert.equal(notes(db).length, 1);
  assert.equal(dirty(), 1, "the mission's handoff is marked for a rebuild");
  const n = notes(db)[0];
  assert.equal(n.severity, "medium");
  assert.equal(n.mission_id, mission.mission_id);
  assert.equal(n.dedupe_key, breakerKey({ kind: "bloat", level: "nudge", session_id: sid, key: "tokens" }));
  assert.match(n.body, /about 520K tokens/);
  const m = msgs(db);
  assert.equal(m.length, 1);
  assert.equal(m[0].mode, "mid_turn_advisory");
  assert.equal(m[0].body, "Align: this conversation is very large. Consider compacting, or start a fresh session from the mission handoff (align handoff prints it).");
  // Staying above the threshold, an older observation, or a drop and a second crossing within 2 hours: no repeat.
  recordContextTokens(db, sid, BLOAT_TOKENS + 90_000, NOW + 2000, NOW + 2000);
  recordContextTokens(db, sid, BLOAT_TOKENS + 99_000, NOW + 500, NOW + 3000);
  recordContextTokens(db, sid, 90_000, NOW + 4000, NOW + 4000);
  recordContextTokens(db, sid, BLOAT_TOKENS + 1, NOW + 5000, NOW + 5000);
  assert.equal(notes(db).length, 1);
  assert.equal(msgs(db).length, 1);
  // A crossing seen late (history) never nudges.
  seedSession(db, { session_id: "ses_bloat_old", harness: "codex" });
  recordContextTokens(db, "ses_bloat_old", BLOAT_TOKENS + 5, NOW - 40 * MIN, NOW);
  assert.equal(notes(db).length, 1);
  // The override.
  const prev = process.env.ALIGN_COMPACT_WARN_TOKENS;
  process.env.ALIGN_COMPACT_WARN_TOKENS = "100000";
  try {
    assert.equal(bloatTokens(), 100_000);
    seedSession(db, { session_id: "ses_bloat_env", harness: "codex" });
    recordContextTokens(db, "ses_bloat_env", 90_000, NOW, NOW);
    assert.equal(notes(db).length, 1);
    recordContextTokens(db, "ses_bloat_env", 120_000, NOW + 1000, NOW + 1000);
    assert.equal(notes(db).length, 2);
    assert.match(msgs(db).at(-1)!.body, /start a fresh session with a short summary/, "no mission: no handoff named");
  } finally {
    if (prev === undefined) delete process.env.ALIGN_COMPACT_WARN_TOKENS;
    else process.env.ALIGN_COMPACT_WARN_TOKENS = prev;
  }
  assert.equal(bloatTokens({ ALIGN_COMPACT_WARN_TOKENS: "-5" }), BLOAT_TOKENS, "a nonsense override is ignored");
});

test("bloat by transcript size: once when an uncompacted transcript crosses 50 MB", () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  seedSession(db, { session_id: "ses_bytes", harness: "codex" });
  seedSession(db, { session_id: "ses_bytes_compacted", harness: "codex", compaction_count: 2 });
  const mb = 1024 * 1024;
  assert.equal(BLOAT_TRANSCRIPT_BYTES, 50 * mb);
  assert.equal(checkContextBloat(db, "ses_bytes", { tokens: null, bytes: 40 * mb }, { tokens: null, bytes: 49 * mb }, NOW, NOW), null);
  const trip = checkContextBloat(db, "ses_bytes", { tokens: null, bytes: 49 * mb }, { tokens: null, bytes: 51 * mb }, NOW, NOW);
  assert.equal(trip?.key, "bytes");
  assert.equal(checkContextBloat(db, "ses_bytes", { tokens: null, bytes: 51 * mb }, { tokens: null, bytes: 60 * mb }, NOW, NOW), null, "already above");
  assert.equal(checkContextBloat(db, "ses_bytes_compacted", { tokens: null, bytes: 0 }, { tokens: null, bytes: 60 * mb }, NOW, NOW), null, "a compacted session's transcript keeps its old bytes");
  assert.equal(checkContextBloat(db, "ses_unknown", { tokens: null, bytes: 0 }, { tokens: null, bytes: 60 * mb }, NOW, NOW), null);
  assert.equal(notes(db).length, 1);
  assert.match(notes(db)[0].body, /transcript of about 51 MB/);
});

test("the tailer's transcript size write runs the bloat check when a Codex transcript crosses 50 MB", { skip: process.platform === "win32" ? "sparse files" : false }, () => {
  resetBreakerMemory();
  const { db } = tmpDb();
  const dir = tmpDir("align-mc-breakers-");
  const roots: TailerRoots = { claudeDir: path.join(dir, ".claude"), codexHome: path.join(dir, ".codex"), geminiDir: path.join(dir, ".gemini"), manifests: new Map() };
  const clock = fakeClock(Date.now());
  const file = writeRollout(roots.codexHome, localDateOf(clock.now()), "syn-codex-thread-bloat", { cwd: "/synthetic/relay-refactor", sessionId: "syn-codex-bloat", ts: new Date(clock.now()).toISOString() });
  const tailer = new Tailer(db, roots);
  tailer.discoverRecent(clock.now());
  const bytes = () => (db.prepare("SELECT transcript_bytes FROM sessions WHERE session_id = 'syn-codex-bloat'").get() as { transcript_bytes: number }).transcript_bytes;
  assert.equal(bytes(), fs.statSync(file).size);
  assert.equal(notes(db).length, 0);
  // The file grows past 50 MB (a sparse tail: no disk is used).
  fs.truncateSync(file, BLOAT_TRANSCRIPT_BYTES + 4096);
  tailer.discoverRecent(clock.advance(TRANSCRIPT_BYTES_EVERY_MS + 1000));
  assert.equal(bytes(), BLOAT_TRANSCRIPT_BYTES + 4096);
  const n = notes(db);
  assert.equal(n.length, 1);
  assert.equal(n[0].dedupe_key, breakerKey({ kind: "bloat", level: "nudge", session_id: "syn-codex-bloat", key: "bytes" }));
  // More growth: already above, nothing new.
  fs.truncateSync(file, BLOAT_TRANSCRIPT_BYTES + 8192);
  tailer.discoverRecent(clock.advance(TRANSCRIPT_BYTES_EVERY_MS + 1000));
  assert.equal(notes(db).length, 1);
});

test("a breaker fault is skipped without undoing the caller's write", () => {
  const { db } = tmpDb();
  db.exec("CREATE TABLE synthetic_marks (n INTEGER)");
  const err = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  process.stderr.write = ((s: string | Uint8Array) => (lines.push(String(s)), true)) as typeof process.stderr.write;
  try {
    tx(db, () => {
      db.prepare("INSERT INTO synthetic_marks (n) VALUES (1)").run();
      const out = breakerSafely(db, () => {
        db.prepare("INSERT INTO synthetic_marks (n) VALUES (2)").run();
        throw new Error("synthetic breaker fault");
      });
      assert.equal(out, null);
      db.prepare("INSERT INTO synthetic_marks (n) VALUES (3)").run();
    });
    assert.equal(breakerSafely(db, () => 7), 7, "outside a transaction it runs in its own");
  } finally {
    process.stderr.write = err;
  }
  assert.deepEqual((db.prepare("SELECT n FROM synthetic_marks ORDER BY n").all() as { n: number }[]).map((r) => r.n), [1, 3]);
  assert.equal(lines.filter((l) => /circuit breaker check failed/.test(l)).length <= 1, true);
});
