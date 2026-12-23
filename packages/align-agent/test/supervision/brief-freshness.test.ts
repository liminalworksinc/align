import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { sinceLastBrief } from "../../src/supervision/engine/brief.ts";
import { put, T0, tmpDb } from "./helpers.ts";

const edit = { kind: "file_edit" as const, target: "/synthetic/repo/a.ts" };
const check = { kind: "shell" as const, target: "npm test" };

function recovered(t: TestContext) {
  const { db } = tmpDb();
  t.after(() => db.close());
  put(db, { ...edit, at: T0 });
  put(db, { ...check, at: T0 + 10, status: "error", exit_code: 1 });
  put(db, { ...edit, at: T0 + 20 });
  const scoped = { session_id: "s1" };
  sinceLastBrief(db, "reader", T0 + 25);
  sinceLastBrief(db, "reader", T0 + 25, scoped);
  const pass = put(db, { ...check, at: T0 + 30, status: "ok", exit_code: 0 });
  return { db, scoped, pass };
}

test("an edit after recovery invalidates now_passing without erasing the original run", (t) => {
  const { db, pass } = recovered(t);
  put(db, { ...edit, at: T0 + 40 });
  assert.equal(sinceLastBrief(db, "reader", T0 + 40)?.now_passing, undefined);
  assert.equal(db.prepare("SELECT close_reason FROM exec_spans WHERE span_id = ?").get(pass.span_id)?.close_reason, "tests_passed_after_failures");
});

test("a newer failed check supersedes a recovery", (t) => {
  const { db } = recovered(t);
  put(db, { ...check, at: T0 + 40, status: "error", exit_code: 1 });
  assert.equal(sinceLastBrief(db, "reader", T0 + 50)?.now_passing, undefined);
});

test("another session's edit on the same workstream affects only the shared brief", (t) => {
  const { db, scoped, pass } = recovered(t);
  put(db, { ...edit, at: T0 + 40, session_id: "other" });
  assert.equal(sinceLastBrief(db, "reader", T0 + 50)?.now_passing, undefined);
  assert.equal(sinceLastBrief(db, "reader", T0 + 50, scoped)?.now_passing?.[0]?.span_id, pass.span_id);
});

test("an older delayed edit, docs and a failed file write leave the recovery current", (t) => {
  const { db, pass } = recovered(t);
  put(db, { ...edit, at: T0 + 27 });
  put(db, { ...edit, at: T0 + 40, target: "/synthetic/repo/README.md" });
  put(db, { ...edit, at: T0 + 45, status: "error" });
  assert.equal(sinceLastBrief(db, "reader", T0 + 50)?.now_passing?.[0]?.span_id, pass.span_id);
  assert.equal(sinceLastBrief(db, "reader", T0 + 60), null);
});

test("a fresh pass after another edit reports the fresh check and its output", (t) => {
  const { db, pass } = recovered(t);
  put(db, { ...edit, at: T0 + 40 });
  const latest = put(db, { ...check, at: T0 + 50, status: "ok", exit_code: 0, output: "17 passed" });
  assert.notEqual(latest.span_id, pass.span_id);
  const passing = sinceLastBrief(db, "reader", T0 + 60)?.now_passing;
  assert.equal(passing?.length, 1);
  assert.equal(passing?.[0].span_id, latest.span_id);
  assert.match(passing?.[0].outcome_tail ?? "", /17 passed/);
});

test("multiple recoveries report one current check per workstream", (t) => {
  const { db } = recovered(t);
  put(db, { ...check, at: T0 + 40, status: "error", exit_code: 1 });
  put(db, { ...edit, at: T0 + 50 });
  const latest = put(db, { ...check, at: T0 + 60, status: "ok", exit_code: 0 });
  const passing = sinceLastBrief(db, "reader", T0 + 70)?.now_passing;
  assert.deepEqual(passing?.map(p => p.span_id), [latest.span_id]);
});
