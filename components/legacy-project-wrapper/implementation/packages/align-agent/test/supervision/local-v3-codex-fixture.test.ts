import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  LOCAL_V3_CONTEXT_TOKEN_LIMIT, compileLocalV3ContextPack, openLocalV3ScratchWorkspace,
  type LocalV3ContextRound, type LocalV3ContextScope,
} from "../../src/supervision/coordination/context-pack.ts";
import {
  LOCAL_V3_CODEX_FIXTURES, createLocalV3CodexFixture, type LocalV3CodexBinding,
} from "../../src/supervision/coordination/drivers/codex-fixture.ts";
import { localV3IntentDigest } from "../../src/supervision/coordination/local-v3.ts";
import { SCHEMA } from "../../src/supervision/db/schema.ts";

const SHA = "a".repeat(40);
const zero = { files: 0, additions: 0, deletions: 0 };
const scope: LocalV3ContextScope = {
  workstream_id: "ws_fixture", task_id: "task_fixture", dispatch_request_id: "req_first", round: 1,
  source_session_id: "sess_planner", source_epoch: 1, target_session_id: "sess_executor", target_epoch: 2,
  base_sha: SHA, head_sha: SHA,
};

function setup(t: TestContext, kind: keyof typeof LOCAL_V3_CODEX_FIXTURES = "docs_typo", extra: string[] = []) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "align-codex-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = LOCAL_V3_CODEX_FIXTURES[kind];
  fs.mkdirSync(path.join(root, ".git"));
  const headPath = path.join(root, ".git", "HEAD");
  fs.writeFileSync(headPath, SHA + "\n");
  const file = path.join(root, fixture.file);
  fs.writeFileSync(file, fixture.before);
  for (const item of extra) {
    fs.mkdirSync(path.dirname(path.join(root, item)), { recursive: true });
    fs.writeFileSync(path.join(root, item), "Benign fixture note.\n");
  }
  return { root, headPath, file, fixture, workspace: openLocalV3ScratchWorkspace(root, [fixture.file, ...extra]) };
}

function ledger(t: TestContext, root: string) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA);
  const add = db.prepare(`INSERT INTO exec_events
    (ts,session_id,harness,workstream_id,repo_root,kind,status,target,args_redacted,cmd_prefix,error_summary,file_hash_after)
    VALUES (?,?,'codex',?,?,?,?,?,'private fixture marker','never emit command field','never emit error field',?)`);
  const event = (target: string, { session = scope.source_session_id, workstream = scope.workstream_id,
    repoRoot = root, kind = "file_read", status = "ok", ts = 11 } = {}) => {
    return Number(add.run(ts, session, workstream, repoRoot, kind, status, target, "b".repeat(64)).lastInsertRowid);
  };
  return { db, event };
}

function round(event_ids: number[], extra: Partial<LocalV3ContextRound> = {}): LocalV3ContextRound {
  return { ...scope, after_event_id: 0, from: 10, through: 12, diff_stat: zero, event_ids, ...extra };
}

test("context emits only sorted metadata for this synthetic round delta and no older events", (t) => {
  const { root, workspace } = setup(t);
  const { db, event } = ledger(t, root);
  const old = event("README.md");
  const read = event("README.md");
  const edit = event(path.join(root, "README.md"), { kind: "file_edit" });
  event("README.md"); // not independently bound to this round and never selected
  const pack = compileLocalV3ContextPack({ db, workspace, request: scope, current: round([edit, read], { after_event_id: old }) });
  assert.deepEqual(pack.files, [{ event_id: read, path: "README.md", op: "read" }, { event_id: edit, path: "README.md", op: "edit" }]);
  assert.doesNotMatch(JSON.stringify(pack), /private fixture|command field|error field|bbbbbbb|source_epoch|smal example/);
  const next = { ...scope, round: 2, dispatch_request_id: "req_next" };
  assert.deepEqual(compileLocalV3ContextPack({ db, workspace, request: next,
    current: round([], { ...next, after_event_id: edit }) }).files, []);
  assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: next,
    current: round([edit], { ...next, after_event_id: edit }) }), { code: "stale" });
});

test("context rejects stale bindings, live DB handles and non-file or mismatched ledger evidence", (t) => {
  const { root, workspace, headPath } = setup(t);
  const { db, event } = ledger(t, root);
  const id = event("README.md");
  for (const value of [{ source_epoch: 2 }, { target_epoch: 3 }, { round: 2 }, { task_id: "task_other" },
    { source_session_id: "sess_other" }, { target_session_id: "sess_other" }, { base_sha: "b".repeat(40) },
    { head_sha: "b".repeat(40) }, { dispatch_request_id: "req_other" }, { workstream_id: "ws_other" }]) {
    assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: { ...scope, ...value }, current: round([id]) }), { code: "stale" });
  }
  const extra = { ...scope, body: "not a reference" };
  assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: extra, current: round([id]) }), { code: "refused" });
  for (const stale of [999, event("README.md", { session: "sess_other" }), event("README.md", { workstream: "ws_other" }),
    event("README.md", { repoRoot: "/other-fixture" }), event("README.md", { ts: 13 })]) {
    assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: scope, current: round([stale]) }), { code: "stale" });
  }
  for (const refused of [event("README.md", { status: "denied" }), event("README.md", { kind: "shell" }),
    event("README.md\n"), event("../README.md"), event("/other-fixture/README.md"), event("README.md".repeat(100))]) {
    assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: scope, current: round([refused]) }), { code: "refused" });
  }
  const persistent = new DatabaseSync(path.join(root, "fixture.db"));
  t.after(() => persistent.close());
  assert.throws(() => compileLocalV3ContextPack({ db: persistent, workspace, request: scope, current: round([]) }), { code: "refused" });
  db.exec("ATTACH DATABASE ':memory:' AS other");
  assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: scope, current: round([]) }), { code: "refused" });
  db.exec("DETACH DATABASE other");
  const other = "c".repeat(40);
  fs.writeFileSync(headPath, other + "\n");
  assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: scope, current: round([]) }), { code: "stale" });
  const wrongBase = { ...scope, head_sha: other, base_sha: other };
  assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: wrongBase, current: round([], wrongBase) }), { code: "stale" });
  const correctBase = { ...scope, head_sha: other };
  assert.equal(compileLocalV3ContextPack({ db, workspace, request: correctBase, current: round([], correctBase) }).head_sha, other);
});

test("context bounds reference count and conservative byte-as-token estimate", (t) => {
  const note = "docs/" + "a".repeat(215) + ".md";
  const { workspace, root } = setup(t, "docs_typo", [note]);
  const { db, event } = ledger(t, root);
  const manyShort = Array.from({ length: 65 }, () => event("README.md"));
  const manyLong = Array.from({ length: 30 }, () => event(note));
  const full = compileLocalV3ContextPack({ db, workspace, request: scope, current: round(manyShort.slice(1)) });
  assert.equal(full.files.length, 64);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) < LOCAL_V3_CONTEXT_TOKEN_LIMIT);
  for (const events of [manyShort, manyLong]) {
    assert.throws(() => compileLocalV3ContextPack({ db, workspace, request: scope, current: round(events) }), { code: "limit" });
  }
});

test("context and runner refuse substituted parent, symlink, hardlink and missing file", (t) => {
  const { workspace, root, file } = setup(t, "docs_typo", ["docs/note.md"]);
  const { db, event } = ledger(t, root);
  const check = (id: number) => compileLocalV3ContextPack({ db, workspace, request: scope, current: round([id]) });
  const note = event("docs/note.md");
  fs.renameSync(path.join(root, "docs"), path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "docs"));
  assert.throws(() => check(note), { code: "refused" });
  const readme = event("README.md");
  fs.renameSync(file, path.join(root, "other.md"));
  assert.throws(() => check(readme), { code: "stale" });
  fs.symlinkSync(path.join(root, "other.md"), file);
  assert.throws(() => check(readme), { code: "refused" });
  fs.unlinkSync(file);
  fs.linkSync(path.join(root, "other.md"), file);
  assert.throws(() => check(readme), { code: "refused" });
});

function driver(t: TestContext, kind: keyof typeof LOCAL_V3_CODEX_FIXTURES = "docs_typo") {
  const local = setup(t, kind);
  const first = {
    workstream_id: scope.workstream_id, executor: "codex", goal: "Clarify the benign fixture",
    steps: [{ id: "edit", action: "Apply the documented clarification", files: [local.fixture.file] }],
    verify: [{ check: local.fixture.check, expect: "pass" }], replan_if: ["ambiguous_requirement"], idempotency_key: "first",
  };
  let now = 10;
  let binding: LocalV3CodexBinding = { ...scope, owner_id: "fixture-owner", expires_at: 100, idempotency_key: first.idempotency_key,
    intent_digest: localV3IntentDigest("align_dispatch_plan", first) };
  const { operator, coordinator } = createLocalV3CodexFixture({ ...local, kind, owner_id: binding.owner_id,
    current: () => binding, now: () => now });
  const update = (patch: Partial<LocalV3CodexBinding>) => { binding = { ...binding, ...patch }; };
  const expire = () => { now = binding.expires_at; };
  const next = (patch: Partial<LocalV3CodexBinding> = {}) => {
    const plan = { ...first, task_id: scope.task_id, parent_request_id: "req_review", idempotency_key: "second" };
    update({ round: 2, dispatch_request_id: "req_second", parent_request_id: "req_review", idempotency_key: plan.idempotency_key,
      intent_digest: localV3IntentDigest("align_dispatch_plan", plan), ...patch });
    return plan;
  };
  const read = () => fs.readFileSync(local.file, "utf8");
  return { ...local, first, operator, coordinator, update, expire, next, read };
}

const reviewClaim = {
  idempotency_key: "review", task_id: scope.task_id, parent_request_id: scope.dispatch_request_id, round: 1, epoch: scope.target_epoch,
  status: "plan_review", verification: "not_run", decision_needed: "ambiguous_requirement", completed_steps: [],
};

for (const kind of ["docs_typo", "config_compat"] as const) {
  test(`${kind}: exact review, structured next round, persistent fixture thread and independent result`, (t) => {
    const { first, operator, coordinator, next, update, read, file, fixture } = driver(t, kind);
    const proposal = coordinator.propose(first);
    assert.equal(coordinator.propose(first), proposal);
    assert.throws(() => coordinator.propose({ ...first, goal: "Different proposal" }), { code: "refused" });
    assert.throws(() => coordinator.propose({ ...first, idempotency_key: "unbound" }), { code: "refused" });
    assert.throws(() => coordinator.start(proposal), { code: "approval_required" });
    const review = operator.review(proposal);
    assert.equal(review.policy.network_access, false);
    assert.equal(review.policy.command_execution, false);
    assert.throws(() => operator.approve({ ...review }), { code: "refused" });
    operator.approve(review);
    const firstTurn = coordinator.start(proposal);
    assert.equal(firstTurn.thread_method, "thread/start");
    assert.throws(() => coordinator.start(proposal), { code: "conflict" });
    assert.equal(coordinator.steer(firstTurn, "request_plan_review"), "sent");
    const firstResult = coordinator.finish(firstTurn);
    assert.equal(firstResult.status, "plan_review");
    assert.equal(firstResult.usage.measured_tokens, 12);
    assert.equal(firstResult.usage.metered_micros, 25);
    assert.equal(read(), fixture.before);
    assert.throws(() => coordinator.handback(firstTurn, "req_review", { ...reviewClaim, failed_step_id: "edit" }), { code: "refused" });
    assert.equal(coordinator.handback(firstTurn, "req_review", { ...reviewClaim, spend_micros: 0 }).spend_micros, undefined);
    assert.throws(() => coordinator.handback(firstTurn, "req_review", { ...reviewClaim, spend_micros: 0,
      idempotency_key: "other" }), { code: "conflict" });
    const later = next({ target_epoch: 3 });
    assert.throws(() => coordinator.propose(later), { code: "stale" });
    update({ target_epoch: scope.target_epoch });
    const followUp = coordinator.propose(later);
    assert.throws(() => coordinator.resume(followUp, firstTurn.thread_id), { code: "approval_required" });
    operator.approve(operator.review(followUp));
    assert.throws(() => coordinator.resume(followUp, "foreign-thread"), { code: "stale" });
    const lastTurn = coordinator.resume(followUp, firstTurn.thread_id);
    assert.equal(lastTurn.thread_id, firstTurn.thread_id);
    assert.notEqual(lastTurn.turn_id, firstTurn.turn_id);
    assert.equal(lastTurn.thread_method, "thread/resume");
    const result = coordinator.finish(lastTurn);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.verification, { check: fixture.check, status: "passed" });
    assert.deepEqual(result.diff_stat, { files: 1, additions: 1, deletions: 1 });
    assert.equal(result.usage.source, "synthetic_fixture");
    assert.equal(result.usage.measured_tokens, 40);
    assert.equal(result.usage.metered_micros, 125);
    assert.notEqual(result.usage.request_key, firstResult.usage.request_key);
    assert.equal(coordinator.finish(lastTurn), result);
    assert.equal(read(), fixture.after);
    const claim = { idempotency_key: "completed", task_id: scope.task_id, parent_request_id: "req_second", round: 2,
      epoch: scope.target_epoch, status: "completed", verification: "passed", completed_steps: ["edit"],
      spend_micros: 7000, diff_stat: { files: 12, additions: 99, deletions: 20 } };
    assert.throws(() => coordinator.handback(lastTurn, "req_done", { ...claim, epoch: 3 }), { code: "refused" });
    const verified = coordinator.handback(lastTurn, "req_done", claim);
    assert.equal(verified.spend_micros, undefined);
    assert.deepEqual(verified.diff_stat, result.diff_stat);
    assert.deepEqual(coordinator.handback(lastTurn, "req_done", claim), verified);
    fs.writeFileSync(file, fixture.before);
    assert.throws(() => coordinator.handback(lastTurn, "req_done", claim), { code: "stale" });
  });
}

test("fixture interrupt is cooperative before finish; stale scopes cannot complete or receive handback", (t) => {
  const { first, operator, coordinator, expire, update, read, fixture } = driver(t);
  const proposed = coordinator.propose(first);
  const review = operator.review(proposed);
  update({ target_epoch: 3 });
  assert.throws(() => operator.approve(review), { code: "stale" });
  update({ target_epoch: scope.target_epoch });
  operator.approve(review);
  const turn = coordinator.start(proposed);
  assert.throws(() => coordinator.interrupt({ ...turn }), { code: "refused" });
  expire();
  assert.throws(() => coordinator.finish(turn), { code: "stale" });
  assert.equal(coordinator.interrupt(turn), "sent");
  const done = coordinator.finish(turn);
  assert.equal(done.status, "interrupted");
  assert.equal(done.verification.status, "not_run");
  assert.deepEqual(done.diff_stat, zero);
  assert.equal(coordinator.interrupt(turn), "unsupported");
  assert.equal(read(), fixture.before);
  assert.throws(() => coordinator.handback(turn, "req_review", reviewClaim), { code: "stale" });
});

test("fixture refuses post-approval drift and won't accept an unsupported successful handback", (t) => {
  const { first, operator, coordinator, file, read } = driver(t);
  const proposed = coordinator.propose(first);
  operator.approve(operator.review(proposed));
  const turn = coordinator.start(proposed);
  fs.writeFileSync(file, "Not the fixture baseline.\n");
  const result = coordinator.finish(turn);
  assert.equal(result.status, "blocked");
  assert.equal(result.verification.status, "failed");
  assert.equal(result.diff_stat, null);
  assert.equal(read(), "Not the fixture baseline.\n");
  const claim = { idempotency_key: "done", task_id: scope.task_id, parent_request_id: scope.dispatch_request_id,
    round: 1, epoch: scope.target_epoch, status: "completed", verification: "passed", completed_steps: ["edit"] };
  assert.throws(() => coordinator.handback(turn, "req_done", claim), { code: "refused" });
  assert.throws(() => coordinator.handback(turn, "req_done", { ...claim, status: "blocked", verification: "failed" }), { code: "refused" });
});

test("the fixture cannot open a plan below its known synthetic single-turn spend bound", (t) => {
  const { first, coordinator, update } = driver(t);
  const plan = { ...first, max_budget_micros: 124 };
  update({ intent_digest: localV3IntentDigest("align_dispatch_plan", plan) });
  assert.throws(() => coordinator.propose(plan), { code: "refused" });
});
