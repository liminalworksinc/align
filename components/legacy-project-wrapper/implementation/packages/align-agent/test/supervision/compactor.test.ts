import { test } from "node:test";
import assert from "node:assert/strict";
import { put, tmpDb, T0, MIN } from "./helpers.ts";
import { sweep, summarize } from "../../src/supervision/engine/compactor.ts";

const spans = (db: any) => db.prepare("SELECT * FROM exec_spans ORDER BY started_at, rowid").all() as any[];

test("events within 5 minutes fold into one span; a longer gap opens a new one", () => {
  const { db } = tmpDb();
  put(db, { at: T0 });
  put(db, { at: T0 + 4 * MIN });
  put(db, { at: T0 + 4 * MIN + 5 * MIN + 1 });
  const s = spans(db);
  assert.equal(s.length, 2);
  assert.equal(s[0].event_count, 2);
  assert.equal(s[0].is_open, 0);
  assert.equal(s[0].close_reason, "gap");
  assert.equal(s[1].is_open, 1);
});

test("branch change and steering change are boundaries", () => {
  const { db } = tmpDb();
  put(db, { at: T0, git_branch: "main" });
  put(db, { at: T0 + 1000, git_branch: "feature" });
  put(db, { at: T0 + 2000, git_branch: "feature", steering_snapshot_id: "st_a" });
  put(db, { at: T0 + 3000, git_branch: "feature", steering_snapshot_id: "st_b" });
  const s = spans(db);
  assert.deepEqual(s.map((x) => x.close_reason), ["branch_change", "steering_change", null]);
});

test("read to write phase shift closes an exploration span", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_read" });
  put(db, { at: T0 + 1000, kind: "search", target: "TODO" });
  put(db, { at: T0 + 2000, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  put(db, { at: T0 + 3000, kind: "file_read" }); // reads after edits do not split
  const s = spans(db);
  assert.equal(s.length, 2);
  assert.equal(s[0].kind, "exploration");
  assert.equal(s[0].close_reason, "read_to_write");
  assert.equal(s[1].kind, "editing");
  assert.equal(s[1].event_count, 2);
});

test("a passing test after failures closes the span with the passing run inside it", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  put(db, { at: T0 + 1000, kind: "shell", target: "npm test", status: "error", exit_code: 1 });
  put(db, { at: T0 + 2000, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  put(db, { at: T0 + 3000, kind: "shell", target: "npm test", status: "ok", exit_code: 0 });
  put(db, { at: T0 + 4000, kind: "file_read" });
  const s = spans(db);
  assert.equal(s.length, 2);
  assert.equal(s[0].close_reason, "tests_passed_after_failures");
  assert.equal(s[0].kind, "edit_test_loop");
  assert.equal(s[0].status, "done");
  assert.equal(s[0].commands_run, 2);
  assert.equal(s[0].commands_failed, 1);
  assert.equal(s[0].event_count, 4);
  assert.deepEqual(JSON.parse(s[0].files_edited_json), ["/synthetic/repo/a.ts"]);
});

test("more than 40 events rotates the span", () => {
  const { db } = tmpDb();
  for (let i = 0; i < 85; i++) put(db, { at: T0 + i * 1000, kind: "shell", target: `echo ${i}` });
  const s = spans(db);
  assert.deepEqual(s.map((x) => x.event_count), [40, 40, 5]);
  assert.equal(s[0].close_reason, "max_events");
  assert.equal(s[0].kind, "shell_task");
});

test("started and completed halves of one call count once", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "shell", target: "make build", status: "started", call_id: "c1" });
  put(db, { at: T0 + 500, kind: "shell", target: "make build", status: "error", exit_code: 2, call_id: "c1" });
  const [s] = spans(db);
  assert.equal(s.event_count, 2);
  assert.equal(s.commands_run, 1);
  assert.equal(s.commands_failed, 1);
  assert.equal(s.status, "failing");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM open_calls").get().n, 0);
});

test("summary is a deterministic template", () => {
  const { db } = tmpDb();
  put(db, { at: T0, kind: "file_edit", target: "/synthetic/repo/src/a.ts" });
  put(db, { at: T0 + 60_000, kind: "shell", target: "pytest -x tests/test_a.py", status: "error" });
  const [s] = spans(db);
  assert.equal(s.summary, "edit_test_loop: edited 1 file (a.ts); ran 1 command (1 failed); 1 test run (0 passed, 1 failed) over 1m; last failure: pytest tests/test_a.py");
  // Same input, same output.
  const again = summarize({ ...JSON.parse(JSON.stringify({})), ...{
    span_id: s.span_id, session_id: "s1", harness: "x", workstream_id: "w", repo_root: null, git_branch: null, steering_snapshot_id: null,
    started_at: s.started_at, ended_at: s.ended_at, kind: s.kind, status: s.status, event_count: s.event_count,
    files_edited: JSON.parse(s.files_edited_json), is_waste: 0, waste_reason: null, stats: JSON.parse(s.stats_json),
  } });
  assert.equal(again, s.summary);
});

test("sweep closes idle spans, marks stalls, and idles quiet sessions", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "a" });
  put(db, { at: T0, session_id: "b", kind: "shell", target: "sleep 999", status: "started", call_id: "c9" });
  const r = sweep(db, T0 + 31 * MIN);
  assert.equal(r.closed, 1); // a closes; b has a call in flight
  assert.equal(r.stalled, 1);
  assert.equal(r.idled, 2);
  const b = db.prepare("SELECT status, is_open FROM exec_spans WHERE session_id = 'b'").get() as any;
  assert.deepEqual({ ...b }, { status: "stalled", is_open: 1 });
});
