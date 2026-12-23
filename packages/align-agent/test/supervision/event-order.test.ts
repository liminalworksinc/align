// Synthetic file reads and edits. Event timestamps and arrival order vary independently.
import assert from "node:assert/strict";
import test from "node:test";
import { attributeSpendToSpan, closeSpan, openSpanFor } from "../../src/supervision/engine/compactor.ts";
import { archiveMission } from "../../src/supervision/engine/missions.ts";
import { T0, put, tmpDb } from "./helpers.ts";

function read(tag: string, at: number) {
  return {
    at: T0 + at,
    repo_root: "/synthetic/" + tag,
    git_branch: "branch-" + tag,
    cwd: "/synthetic/" + tag,
    model: "model-" + tag,
    transcript_path: "/synthetic/" + tag + ".jsonl",
  };
}

const events = [read("a", 5000), read("c", 7000), read("b", 9000)];
for (const order of ["012", "021", "102", "120", "201", "210"]) {
  test("current session follows event time, arrival order " + order, (t) => {
    const { db } = tmpDb();
    t.after(() => db.close());
    let latest;
    for (const index of order) {
      const event = events[Number(index)];
      const recorded = put(db, event);
      if (event === events[2]) latest = recorded;
    }
    assert.ok(latest);
    const session = db.prepare("SELECT * FROM sessions WHERE session_id = 's1'").get()!;
    assert.equal(session.last_active_at, events[2].at);
    assert.equal(session.workstream_id, latest.workstream_id);
    for (const key of ["repo_root", "git_branch", "cwd", "model", "transcript_path"] as const) {
      assert.equal(session[key], events[2][key], key);
    }
    const open = db.prepare("SELECT span_id FROM exec_spans WHERE is_open = 1").all();
    assert.deepEqual(open.map(row => row.span_id), [latest.span_id]);
    const rows = db.prepare(`SELECT e.ts, e.repo_root, e.git_branch, s.repo_root AS span_repo, s.workstream_id = e.workstream_id AS aligned
      FROM exec_events e JOIN exec_spans s USING (span_id) ORDER BY e.ts`).all();
    assert.deepEqual(
      rows.map(row => [row.ts, row.repo_root, row.git_branch, row.span_repo, row.aligned]),
      events.map(event => [event.at, event.repo_root, event.git_branch, event.repo_root, 1]),
    );
    const totals = db.prepare("SELECT repo_root, SUM(n) AS n FROM rollup_events GROUP BY repo_root ORDER BY repo_root").all();
    assert.deepEqual(totals.map(row => [row.repo_root, row.n]), ["/synthetic/a", "/synthetic/b", "/synthetic/c"].map(repo => [repo, 1]));
  });
}

test("equal timestamps retain arrival order", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, read("a", 1000));
  const second = put(db, read("b", 1000));
  assert.equal(openSpanFor(db, "s1")?.span_id, second.span_id);
  assert.equal(db.prepare("SELECT repo_root FROM sessions").get()?.repo_root, "/synthetic/b");
  assert.equal(attributeSpendToSpan(db, "s1", T0 + 1000, 1, "metered"), second.span_id);
});

test("a late edit after a sweep neither wakes an idle session nor steals its edit counts", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const edit = { ...read("b", 9000), kind: "file_edit" as const, target: "/synthetic/b/foo.ts" };
  put(db, edit);
  closeSpan(db, openSpanFor(db, "s1")!, "idle");
  db.exec("UPDATE sessions SET status = 'idle', idle_since = last_active_at");
  put(db, { ...edit, at: T0 + 8000 });
  assert.equal(db.prepare("SELECT status FROM sessions").get()?.status, "idle");
  assert.equal(openSpanFor(db, "s1"), null);
  put(db, { ...edit, at: T0 + 10000 });
  assert.equal(openSpanFor(db, "s1")?.stats.edits_since_pass?.[edit.target], 2);
});

test("a late command inside a live span cannot change its outcome or take later spend", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const live = put(db, read("b", 1000));
  put(db, { ...read("b", 9000), kind: "shell", target: "git status" });
  const before = openSpanFor(db, "s1");
  const past = put(db, { ...read("b", 5000), kind: "shell", status: "error", target: "npm test" });
  assert.notEqual(past.span_id, live.span_id);
  assert.deepEqual(openSpanFor(db, "s1"), before);
  assert.equal(attributeSpendToSpan(db, "s1", T0 + 5000, 12, "metered"), past.span_id);
  assert.equal(attributeSpendToSpan(db, "s1", T0 + 10000, 34, "metered"), live.span_id);
});

test("a newer session clock alone does not split a chronological stream of tool calls", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const live = put(db, read("b", 1000));
  db.prepare("UPDATE sessions SET last_active_at = ?").run(T0 + 9000);
  assert.equal(put(db, read("b", 5000)).span_id, live.span_id);
  assert.equal(openSpanFor(db, "s1")?.event_count, 2);
  assert.equal(db.prepare("SELECT last_active_at FROM sessions").get()?.last_active_at, T0 + 9000);
});

test("a delayed event cannot rejoin an archived mission or inherit newer steering", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, { ...read("a", 1000), session_id: "other" });
  const oldMission = db.prepare("SELECT mission_id FROM sessions WHERE session_id = 'other'").get()?.mission_id;
  assert.equal(typeof oldMission, "string");
  assert.ok(archiveMission(db, String(oldMission), T0 + 2000));
  put(db, { ...read("b", 9000), steering_snapshot_id: "st_b" });
  const before = db.prepare("SELECT * FROM sessions WHERE session_id = 's1'").get();
  const past = put(db, read("a", 5000));
  assert.deepEqual(db.prepare("SELECT * FROM sessions WHERE session_id = 's1'").get(), before);
  assert.equal(db.prepare("SELECT status FROM missions WHERE mission_id = ?").get(oldMission)?.status, "archived");
  assert.equal(db.prepare("SELECT steering_snapshot_id FROM exec_events WHERE event_id = ?").get(past.event_id)?.steering_snapshot_id, null);
});

test("a provider report cannot advance the span beyond the activity clock", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const first = put(db, read("b", 1000));
  put(db, { ...read("b", 9000), kind: "control", status: "error", report: true });
  assert.equal(openSpanFor(db, "s1")?.ended_at, T0 + 1000);
  assert.equal(put(db, read("b", 5000)).span_id, first.span_id);
  assert.equal(openSpanFor(db, "s1")?.ended_at, T0 + 5000);
});

test("backfilled collisions keep the newest edit's workstream on insert and update", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const edit = (session_id: string, git_branch: string, at: number) =>
    put(db, { session_id, git_branch, at: T0 + at, kind: "file_edit", target: "/synthetic/repo/a.ts" });
  const newest = edit("s1", "current", 9000);
  edit("s2", "previous", 5000);
  const collision = () => db.prepare("SELECT workstream_id, first_ts, last_ts, edits FROM collisions").get();
  assert.equal(collision()?.workstream_id, newest.workstream_id);
  edit("s1", "oldest", 1000);
  assert.deepEqual({ ...collision() }, {
    workstream_id: newest.workstream_id, first_ts: T0 + 1000, last_ts: T0 + 9000, edits: 3,
  });
});

test("an earlier passing test cannot clear later failures or reset live edit counts", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const edit = { kind: "file_edit" as const, target: "/synthetic/repo/a.ts" };
  put(db, { ...edit, at: T0 + 6000 });
  const check = { kind: "shell" as const, target: "npm test" };
  put(db, { ...check, at: T0 + 9000, status: "error" });
  const before = openSpanFor(db, "s1");
  put(db, { ...check, at: T0 + 4000, status: "ok" });
  assert.deepEqual(openSpanFor(db, "s1"), before);
  put(db, { ...edit, at: T0 + 10000 });
  assert.equal(openSpanFor(db, "s1")?.stats.edits_since_pass?.[edit.target], 2);
});

test("a failure from before a successful command cannot extend a later failure streak", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  const command = { kind: "shell" as const, target: "npm run build", status: "error" as const };
  put(db, { ...command, at: T0 + 2000, status: "ok" });
  for (const at of [3000, 4000, 5000]) put(db, { ...command, at: T0 + at });
  assert.equal(put(db, { ...command, at: T0 + 1000 }).spin, null);
  assert.ok(put(db, { ...command, at: T0 + 6000 }).spin);
});

test("a provider report for an unknown session records history without opening a tool span", (t) => {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, { ...read("a", 5000), kind: "control", status: "error", report: true });
  assert.equal(openSpanFor(db, "s1"), null);
  assert.equal(db.prepare("SELECT status FROM sessions").get()?.status, "idle");
  const active = put(db, read("a", 7000));
  assert.equal(openSpanFor(db, "s1")?.span_id, active.span_id);
  assert.equal(db.prepare("SELECT status FROM sessions").get()?.status, "active");
});
