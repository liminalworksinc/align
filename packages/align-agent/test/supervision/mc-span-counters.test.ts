// Span counters for Mission Control: polling commands, edits per file since the last passing test, the thrashed file,
// and the polling detector itself. All repos, files, sessions and commands in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../../src/supervision/db/open.ts";
import { isPollingCommand } from "../../src/supervision/engine/commands.ts";
import { attributeSpendToSpan, openSpanFor, summarize, sweep, type SpanState } from "../../src/supervision/engine/compactor.ts";
import { THRASH_NUDGE } from "../../src/supervision/engine/mc-thresholds.ts";
import { MIN, T0, put, tmpDb } from "./helpers.ts";

const REPO = "/syn/repo";
const FILE = "/syn/repo/a.ts";
const at = (i: number) => T0 + i * 1000;
type SpanRow = { span_id: string; is_open: number; poll_count: number; max_file_edits: number; thrashed_file: string | null; stats_json: string; summary: string };
const spans = (db: Db): SpanRow[] => db.prepare("SELECT * FROM exec_spans ORDER BY started_at, rowid").all() as unknown as SpanRow[];
const shell = (db: Db, i: number, target: string, status = "ok") => put(db, { at: at(i), repo_root: REPO, kind: "shell", target, status: status as "ok" });
const edit = (db: Db, i: number, target = FILE) => put(db, { at: at(i), repo_root: REPO, kind: "file_edit", target });

test("isPollingCommand: sleep and wait, inside loops too; other programs and words are not polling", () => {
  for (const cmd of ["sleep 30", "wait", "sleep", "/bin/sleep 2", "env A=1 sleep 2", "sleep 5 >/dev/null 2>&1", "while true; do sleep 5; done",
    "until curl -s http://127.0.0.1:4100/health; do sleep 1; done", "until gh pr checks 7; do sleep 30; done", "while sleep 5; do date; done",
    "for i in 1 2 3; do sleep 1; done", "npm start & wait", "{ sleep 3; }", "Start-Sleep -Seconds 5", "npm run build && sleep 10"]) {
    assert.equal(isPollingCommand(cmd), true, cmd);
  }
  for (const cmd of ["sleepy", "npm test", "echo sleep", "echo '&' sleep", "grep -r wait src", "wait-for-it.sh db:5432", "cat <<EOF\nsleep 3\nEOF",
    "ls &>/dev/null", "while true; do curl -s localhost; done", "", null, undefined]) {
    assert.equal(isPollingCommand(cmd as string), false, String(cmd));
  }
});

test("five sleep commands and one test run in a span give poll_count 5", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 5; i++) shell(db, i, "sleep 30");
  shell(db, 5, "npm test");
  const [s] = spans(db);
  assert.equal(spans(db).length, 1);
  assert.equal(s.poll_count, 5);
  assert.equal(JSON.parse(s.stats_json).polls, 5);
});

test("a loop around sleep counts from the stored command text, where cmd_prefix alone would not show it", () => {
  const { db } = tmpDb();
  shell(db, 0, "while true; do sleep 5; done");
  shell(db, 1, "until curl -s http://127.0.0.1:4100/health; do sleep 1; done");
  shell(db, 2, "git status");
  const ev = db.prepare("SELECT cmd_prefix FROM exec_events ORDER BY event_id").all() as { cmd_prefix: string }[];
  assert.deepEqual(ev.map((e) => e.cmd_prefix), ["while true", "until curl", "git status"], "the prefixes name the loop, not the sleep");
  assert.equal(spans(db)[0].poll_count, 2);
  // A denied sleep never ran, and a started call is not terminal yet: neither counts.
  put(db, { at: at(3), repo_root: REPO, kind: "shell", target: "sleep 9", status: "denied" });
  put(db, { at: at(4), repo_root: REPO, kind: "shell", target: "sleep 9", status: "started", call_id: "c-sleep" });
  assert.equal(spans(db)[0].poll_count, 2);
});

test("six successful edits of one file give max_file_edits 6 and name the thrashed file; failed edits do not count", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 6; i++) edit(db, i);
  put(db, { at: at(6), repo_root: REPO, kind: "file_edit", target: FILE, status: "error" });
  edit(db, 7, "/syn/repo/b.ts");
  const [s] = spans(db);
  assert.equal(s.max_file_edits, 6);
  assert.equal(s.thrashed_file, FILE);
  assert.deepEqual(JSON.parse(s.stats_json).edits_since_pass, { [FILE]: 6, "/syn/repo/b.ts": 1 });
});

test("a passing test resets the run: 3 edits, a pass, 3 more edits keep max_file_edits 3 and no thrashed file", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 3; i++) edit(db, i);
  shell(db, 3, "npm test");
  for (let i = 4; i < 7; i++) edit(db, i);
  const all = spans(db);
  assert.equal(all.length, 1, "a pass with no earlier failure is no boundary");
  assert.equal(all[0].max_file_edits, 3);
  assert.equal(all[0].thrashed_file, null, `below ${THRASH_NUDGE} edits no file is named`);
  assert.deepEqual(JSON.parse(all[0].stats_json).edits_since_pass, { [FILE]: 3 });
  // At THRASH_NUDGE edits since the pass the file is named; the column keeps the span maximum.
  edit(db, 7);
  const s = spans(db)[0];
  assert.equal(s.max_file_edits, 4);
  assert.equal(s.thrashed_file, FILE);
  // A failing test does not reset the run.
  shell(db, 8, "npm test", "error");
  edit(db, 9);
  assert.equal(spans(db)[0].max_file_edits, 5);
});

test("edits_since_pass lives on the open span, or on the newest closed span until the next one opens and takes it over", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 4; i++) edit(db, i);
  shell(db, 4, "sleep 2");
  const open = openSpanFor(db, "s1");
  assert.ok(open);
  assert.deepEqual(open.stats.edits_since_pass, { [FILE]: 4 });
  assert.equal(open.stats.polls, 1);
  assert.equal(open.stats.max_file_edits, 4);
  // One more edit continues from the reloaded counts.
  edit(db, 5);
  assert.deepEqual(openSpanFor(db, "s1")?.stats.edits_since_pass, { [FILE]: 5 });

  // The sweep closes the idle span: the counts stay on it, since the session's next span takes them over.
  sweep(db, at(5) + 31 * MIN);
  const [closed] = spans(db);
  assert.equal(closed.is_open, 0);
  const stats = JSON.parse(closed.stats_json);
  assert.deepEqual(stats.edits_since_pass, { [FILE]: 5 });
  assert.deepEqual({ polls: stats.polls, max: stats.max_file_edits, file: stats.thrashed_file }, { polls: 1, max: 5, file: FILE });
  assert.deepEqual({ p: closed.poll_count, m: closed.max_file_edits, f: closed.thrashed_file }, { p: 1, m: 5, f: FILE });
  // Spend attributed to the closed span later keeps them where they are.
  attributeSpendToSpan(db, "s1", at(5), 1000, "estimated");
  assert.deepEqual(JSON.parse(spans(db)[0].stats_json).edits_since_pass, { [FILE]: 5 });

  // The session's next event, an hour later, opens a span that takes the counts over: the old span no longer has them.
  put(db, { at: at(5) + 60 * MIN, repo_root: REPO, kind: "file_edit", target: FILE });
  const [old, next] = spans(db);
  assert.equal("edits_since_pass" in JSON.parse(old.stats_json), false);
  assert.deepEqual(JSON.parse(next.stats_json).edits_since_pass, { [FILE]: 6 });
  assert.deepEqual({ m: next.max_file_edits, f: next.thrashed_file }, { m: 6, f: FILE }, "the run of 6 edits with no passing test goes on in the new span");
  assert.equal(spans(db).filter((r) => "edits_since_pass" in JSON.parse(r.stats_json)).length, 1, "only one span of the session holds the counts");

  // Another session's spans never see these counts.
  put(db, { at: at(5) + 61 * MIN, session_id: "s2", repo_root: REPO, kind: "file_edit", target: FILE });
  const other = spans(db).find((r) => r.span_id !== old.span_id && r.span_id !== next.span_id)!;
  assert.deepEqual(JSON.parse(other.stats_json).edits_since_pass, { [FILE]: 1 });
});

test("a run of edits that crosses a span boundary (a gap, or the 40-event limit) is one run, as the raw events count it", () => {
  // A gap closes the span inside compactEvent, before any sweep: 2 edits, a 6-minute pause, 1 more.
  const { db } = tmpDb();
  for (let i = 0; i < 2; i++) edit(db, i);
  put(db, { at: at(2) + 6 * MIN, repo_root: REPO, kind: "file_edit", target: FILE });
  const [first, second] = spans(db);
  assert.equal("edits_since_pass" in JSON.parse(first.stats_json), false, "the new span took the counts over");
  assert.equal(first.max_file_edits, 2);
  assert.deepEqual(JSON.parse(second.stats_json).edits_since_pass, { [FILE]: 3 });
  assert.equal(second.max_file_edits, 3);

  // 37 shell commands, then 6 edits of one file: the span closes at 40 events after 3 edits; the 3 in the next span
  // continue the run, so that span records 6 edits and names the file (the audit's stretch fallback reports it).
  const { db: db2 } = tmpDb();
  for (let i = 0; i < 37; i++) shell(db2, i, "ls");
  for (let i = 37; i < 43; i++) edit(db2, i);
  const rows = spans(db2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.max_file_edits), [3, 6]);
  assert.deepEqual(rows.map((r) => r.thrashed_file), [null, FILE]);
  const closeReason = (db2.prepare("SELECT close_reason FROM exec_spans WHERE span_id = ?").get(rows[0].span_id) as { close_reason: string }).close_reason;
  assert.equal(closeReason, "max_events");

  // A passing test still ends the run, across spans too.
  const { db: db3 } = tmpDb();
  for (let i = 0; i < 3; i++) edit(db3, i);
  shell(db3, 3, "npm test");
  put(db3, { at: at(4) + 6 * MIN, repo_root: REPO, kind: "file_edit", target: FILE });
  assert.deepEqual(spans(db3).map((r) => r.max_file_edits), [3, 1]);
});

test("edits_since_pass holds at most 50 files and forgets the one with the fewest edits", () => {
  const { db } = tmpDb();
  edit(db, 0, "/syn/repo/seed.ts");
  const counts: Record<string, number> = {};
  for (let i = 0; i < 50; i++) counts[`/syn/repo/f${i}.ts`] = i === 7 ? 1 : 2;
  const [s] = spans(db);
  const stats = { ...JSON.parse(s.stats_json), edits_since_pass: counts };
  db.prepare("UPDATE exec_spans SET stats_json = ? WHERE span_id = ?").run(JSON.stringify(stats), s.span_id);
  edit(db, 1, "/syn/repo/new.ts");
  const after = JSON.parse(spans(db)[0].stats_json).edits_since_pass as Record<string, number>;
  assert.equal(Object.keys(after).length, 50);
  assert.equal(after["/syn/repo/new.ts"], 1);
  assert.equal("/syn/repo/f7.ts" in after, false, "the quietest file is the one dropped");
  // A file named like an object prototype key counts like any other.
  edit(db, 2, "__proto__");
  edit(db, 3, "__proto__");
  const again = JSON.parse(spans(db)[0].stats_json).edits_since_pass as Record<string, number>;
  assert.equal(Object.getOwnPropertyDescriptor(again, "__proto__")?.value, 2);
});

test("summarize output for old-shape stats is unchanged, and the new counters never change it", () => {
  const oldStats = {
    reads: 0, searches: 0, edits: 1, shells: 1, shell_failed: 1, tests: 1, tests_failed: 1, tests_passed: 0, mcp: 0, mcp_failed: 0, git: 0,
    spawns: 0, denied: 0, last_shell_failed: true, last_failed_prefix: "pytest tests/test_a.py", unpriced_requests: 0, files_overflow: 0,
  };
  const state = (stats: object): SpanState => ({
    span_id: "sp_synthetic", session_id: "s1", harness: "synthetic-test", workstream_id: "repo@main", repo_root: REPO, git_branch: "main",
    steering_snapshot_id: null, started_at: T0, ended_at: T0 + 60_000, kind: "edit_test_loop", status: "failing", event_count: 2,
    files_edited: ["/syn/repo/src/a.ts"], is_waste: 0, waste_reason: null, stats: stats as SpanState["stats"],
  });
  const expected = "edit_test_loop: edited 1 file (a.ts); ran 1 command (1 failed); 1 test run (0 passed, 1 failed) over 1m; last failure: pytest tests/test_a.py";
  assert.equal(summarize(state(oldStats)), expected);
  assert.equal(summarize(state({ ...oldStats, polls: 7, max_file_edits: 9, thrashed_file: "/syn/repo/src/a.ts", edits_since_pass: { "/syn/repo/src/a.ts": 9 } })), expected);

  // A span row written before these counters existed closes with the same summary and zero counters.
  const { db } = tmpDb();
  edit(db, 0, "/syn/repo/src/a.ts");
  const [s] = spans(db);
  db.prepare("UPDATE exec_spans SET stats_json = ?, poll_count = 0, max_file_edits = 0, thrashed_file = NULL WHERE span_id = ?")
    .run(JSON.stringify({ ...oldStats, tests: 0, tests_failed: 0, shells: 0, shell_failed: 0, last_shell_failed: false, last_failed_prefix: null }), s.span_id);
  sweep(db, at(0) + 31 * MIN);
  const closed = spans(db)[0];
  assert.equal(closed.summary, "editing: edited 1 file (a.ts) over 0s");
  assert.deepEqual({ p: closed.poll_count, m: closed.max_file_edits, f: closed.thrashed_file }, { p: 0, m: 0, f: null });
});
