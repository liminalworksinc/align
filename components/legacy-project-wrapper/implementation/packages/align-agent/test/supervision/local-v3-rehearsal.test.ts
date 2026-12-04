import assert from "node:assert/strict";
import { readFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { compileLocalV3ContextPack, openLocalV3ScratchWorkspace, type LocalV3ContextScope } from "../../src/supervision/coordination/context-pack.ts";
import { createLocalV3CodexFixture, LOCAL_V3_CODEX_FIXTURES, type LocalV3CodexBinding, type LocalV3CodexTurn, type LocalV3CodexUsage } from "../../src/supervision/coordination/drivers/codex-fixture.ts";
import { grantLocalV3Budget, observeLocalV3Budget, readLocalV3Budget } from "../../src/supervision/coordination/local-v3-budget.ts";
import { recordLocalV3CumulativeUsage } from "../../src/supervision/coordination/local-v3-cumulative.ts";
import { canTransitionLocalV3Request, localV3IntentDigest, parseLocalV3Request, type LocalV3Request, type LocalV3Handback } from "../../src/supervision/coordination/local-v3.ts";
import { withImmediateTransaction } from "../../src/supervision/db/immediate.ts";
import { migrateLocalV3 } from "../../src/supervision/db/local-v3.ts";
import { SCHEMA } from "../../src/supervision/db/schema.ts";
import { evaluateManagedBudget } from "../../src/supervision/hooks/align-hook.ts";
import { createLocalV3FixtureDispatcher, createLocalV3FixtureOperatorControl, localV3FixtureReceipt, type LocalV3FixtureBinding, type LocalV3FixtureEffects, type LocalV3FixtureReceipt } from "../../src/supervision/mcp/local-v3-fixture.ts";

const sha = "c".repeat(40);
const zeroDiff = { files: 0, additions: 0, deletions: 0 };
const owner = { owner_id: "fixture-owner", workstream_id: "ws_rehearsal" };
const planner = { ...owner, session_id: "sess_planner", epoch: 1 };
const executor = { ...owner, session_id: "sess_executor", epoch: 2 };
const task_id = "task_fixture";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");

// Test-only composition. It owns the entire lifetime of the database and scratch tree. No caller can
// choose a root, database, authority, clock, external transport, check program, or executable.
function rehearsal(t: TestContext, kind: keyof typeof LOCAL_V3_CODEX_FIXTURES) {
  const fixture = LOCAL_V3_CODEX_FIXTURES[kind];
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "align-v3-rehearsal-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(path.join(root, ".git"), { mode: 0o700 });
  writeFileSync(path.join(root, ".git", "HEAD"), `${sha}\n`);
  const file = path.join(root, fixture.file);
  writeFileSync(file, fixture.before, { mode: 0o600 });
  const workspace = openLocalV3ScratchWorkspace(root, [fixture.file]);
  db.exec(SCHEMA);
  db.exec("INSERT INTO meta VALUES ('schema_version','13')");
  migrateLocalV3(db);
  db.prepare("INSERT INTO local_v3_workstreams VALUES (?,?,'fixture-repo',?,?,1,1,135000,150000,10,10)")
    .run(owner.workstream_id, owner.owner_id, sha, kind);
  for (const [binding, role] of [[planner, "orchestrator"], [executor, "executor"]] as const) {
    db.prepare(`INSERT INTO sessions(session_id,harness,capture_tier,workstream_id,started_at,last_active_at)
      VALUES (?,'fixture','native','fixture',10,10)`).run(binding.session_id);
    db.prepare("INSERT INTO local_v3_session_bindings VALUES (?,?,?,?,?,'idle','unknown',10)")
      .run(binding.session_id, binding.workstream_id, binding.session_id, role, binding.epoch);
  }
  let now = 10;
  let activeID: string | undefined;
  let turn: LocalV3CodexTurn | undefined;
  let safeHandback: LocalV3Handback | undefined;
  let number = 0;
  const requestID = () => `req_rehearsal_${++number}`;
  const current = (binding: LocalV3FixtureBinding) => Boolean(db.prepare(`SELECT 1 FROM local_v3_session_bindings b
    JOIN local_v3_workstreams w USING(workstream_id) WHERE w.owner_id=? AND b.workstream_id=? AND b.session_id=? AND b.epoch=?`)
    .get(binding.owner_id, binding.workstream_id, binding.session_id, binding.epoch));
  function lookup(id: string): LocalV3Request | undefined {
    const row = db.prepare("SELECT * FROM local_v3_requests WHERE workstream_id=? AND request_id=?").get(owner.workstream_id, id);
    if (!row) return;
    return parseLocalV3Request(Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)));
  }
  function scope(id: string): LocalV3ContextScope | undefined {
    const row = lookup(id);
    if (!row?.round || row.kind !== "dispatch_plan" || row.task_id !== task_id || row.sender_id !== planner.session_id ||
        row.target_session_id !== executor.session_id || row.target_epoch !== executor.epoch || now >= row.expires_at ||
        !current(planner) || !current(executor)) return;
    const revision = db.prepare("SELECT base_sha FROM local_v3_workstreams WHERE workstream_id=? AND owner_id=?")
      .get(row.workstream_id, owner.owner_id)?.base_sha;
    if (typeof revision !== "string") return;
    return { workstream_id: row.workstream_id, task_id: row.task_id, dispatch_request_id: row.request_id, round: row.round,
      source_session_id: row.sender_id, source_epoch: planner.epoch, target_session_id: row.target_session_id,
      target_epoch: row.target_epoch, base_sha: revision, head_sha: revision };
  }
  function activeBinding(): LocalV3CodexBinding | undefined {
    const row = activeID && lookup(activeID);
    const pinned = row && scope(row.request_id);
    if (!pinned || !row) return;
    return { ...pinned, owner_id: owner.owner_id, idempotency_key: row.idempotency_key,
      intent_digest: row.intent_digest, expires_at: row.expires_at,
      ...(row.parent_request_id ? { parent_request_id: row.parent_request_id } : {}) };
  }
  const { coordinator, operator } = createLocalV3CodexFixture({ workspace, kind, owner_id: owner.owner_id, current: activeBinding, now: () => now });
  function writeRequest(row: LocalV3Request, sender: LocalV3FixtureBinding, target: LocalV3FixtureBinding) {
    if (!current(sender) || !current(target) || now >= row.expires_at) return null;
    const previous = db.prepare(`SELECT request_id FROM local_v3_requests WHERE workstream_id=? AND sender_id=? AND kind=? AND idempotency_key=?`)
      .get(row.workstream_id, row.sender_id, row.kind, row.idempotency_key);
    if (previous) {
      const existing = lookup(String(previous.request_id))!;
      if (existing.intent_digest !== row.intent_digest || existing.target_session_id !== row.target_session_id ||
          existing.target_epoch !== target.epoch || now >= existing.expires_at) return null;
      return localV3FixtureReceipt(existing);
    }
    db.prepare(`INSERT INTO local_v3_requests(request_id,workstream_id,sender_id,target_session_id,target_epoch,kind,state,idempotency_key,
      intent_digest,task_id,round,parent_request_id,created_at,updated_at,expires_at,handback_status,verification,decision_needed)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.request_id, row.workstream_id, row.sender_id, row.target_session_id,
      row.target_epoch, row.kind, row.state, row.idempotency_key, row.intent_digest, row.task_id ?? null, row.round ?? null,
      row.parent_request_id ?? null, row.created_at, row.updated_at, row.expires_at, row.handback_status ?? null,
      row.verification ?? null, row.decision_needed ?? null);
    return localV3FixtureReceipt(lookup(row.request_id)!);
  }
  const draft = (id: string, sender: LocalV3FixtureBinding, target: LocalV3FixtureBinding) => ({ request_id: id,
    workstream_id: owner.workstream_id, sender_id: sender.session_id, target_session_id: target.session_id, target_epoch: target.epoch,
    task_id, state: "queued" as const, created_at: now, updated_at: now, expires_at: 100 });
  const effects: LocalV3FixtureEffects = {
    isCurrent: current, sessions: () => [], proposeSend: () => null,
    poll(binding, { id }) {
      const row = lookup(id);
      return current(binding) && current(planner) && current(executor) && row && now < row.expires_at &&
        (row.sender_id === binding.session_id || (row.target_session_id === binding.session_id && row.target_epoch === binding.epoch))
        ? localV3FixtureReceipt(row) : null;
    },
    proposePlan(binding, input) {
      const id = requestID();
      return withImmediateTransaction(db, () => {
        if (binding.session_id !== planner.session_id) return null;
        const parent = input.parent_request_id && lookup(input.parent_request_id);
        if (input.task_id !== undefined && (input.task_id !== task_id || !parent || parent.kind !== "handback" ||
            parent.task_id !== task_id || parent.round !== 1 || parent.state !== "completed" || parent.handback_status !== "plan_review" ||
            parent.sender_id !== executor.session_id || parent.target_epoch !== planner.epoch || now >= parent.expires_at)) return null;
        return writeRequest({ ...draft(id, binding, executor), kind: "dispatch_plan", round: parent ? 2 : 1,
          parent_request_id: input.parent_request_id, idempotency_key: input.idempotency_key,
          intent_digest: localV3IntentDigest("align_dispatch_plan", input) }, binding, executor);
      });
    },
    proposeHandback(binding, input) {
      if (binding.session_id !== executor.session_id || input.parent_request_id !== activeID || !turn) return null;
      const prior = db.prepare("SELECT request_id FROM local_v3_requests WHERE workstream_id=? AND sender_id=? AND kind='handback' AND idempotency_key=?")
        .get(owner.workstream_id, binding.session_id, input.idempotency_key);
      const id = prior ? String(prior.request_id) : requestID();
      // File evidence is checked outside the SQLite write lock. The write rechecks exact active lineage.
      const verified = coordinator.handback(turn, id, input);
      const receipt = withImmediateTransaction(db, () => {
        const parent = lookup(input.parent_request_id);
        if (parent?.request_id !== activeID || parent?.state !== "completed" || parent?.round !== input.round ||
            parent.target_epoch !== binding.epoch || now >= parent.expires_at) return null;
        return writeRequest({ ...draft(id, binding, planner), kind: "handback", round: input.round,
          parent_request_id: input.parent_request_id, idempotency_key: input.idempotency_key,
          intent_digest: localV3IntentDigest("align_handback", input), handback_status: verified.status,
          verification: verified.verification, decision_needed: verified.decision_needed }, binding, planner);
      });
      if (receipt) safeHandback = verified;
      return receipt;
    },
  };
  const model = (binding: LocalV3FixtureBinding) => createLocalV3FixtureDispatcher({ mode: "local_fixture", binding, effects });
  const plannerTool = model(planner);
  const executorTool = model(executor);
  async function receipt(modelTool: typeof plannerTool, name: string, value: unknown): Promise<LocalV3FixtureReceipt> {
    const result = await modelTool.callTool(name, encode(value));
    assert.ok(result.structuredContent && "request_id" in result.structuredContent, result.content[0].text);
    return result.structuredContent;
  }
  function advance(id: string, target: LocalV3FixtureBinding, from: LocalV3Request["state"], to: LocalV3Request["state"]) {
    withImmediateTransaction(db, () => {
      assert.ok(current(planner) && current(executor) && canTransitionLocalV3Request(from, to));
      assert.equal(db.prepare(`UPDATE local_v3_requests SET state=?,updated_at=? WHERE request_id=? AND workstream_id=? AND
        target_session_id=? AND target_epoch=? AND state=? AND expires_at>?`).run(to, now, id, owner.workstream_id,
        target.session_id, target.epoch, from, now).changes, 1);
    });
  }
  function complete(id: string, target: LocalV3FixtureBinding) {
    advance(id, target, "queued", "delivered");
    advance(id, target, "delivered", "acknowledged");
    advance(id, target, "acknowledged", "completed");
  }
  const plan = { workstream_id: owner.workstream_id, goal: "Apply the benign fixture clarification", executor: "codex",
    steps: [{ id: "edit", action: "Update the fixture line", files: [fixture.file] }], verify: [{ check: fixture.check, expect: "pass" }],
    replan_if: ["ambiguous_requirement"], idempotency_key: "round-one" };
  const references = new Map<string, { event_ids: number[]; after_event_id: number; from: number; through: number }>();
  let watermark = 0;
  function addReference() {
    assert.ok(activeID && scope(activeID) && !references.has(activeID));
    const id = Number(db.prepare(`INSERT INTO exec_events(ts,session_id,harness,workstream_id,repo_root,kind,status,target,args_redacted,file_hash_after)
      VALUES (?,?,'fixture',?,?,'file_read','ok',?,'fixture sentinel must not travel',?)`).run(now, planner.session_id, owner.workstream_id,
      root, fixture.file, "d".repeat(64)).lastInsertRowid);
    references.set(activeID, { event_ids: [id], after_event_id: watermark, from: now, through: now });
    watermark = id;
    return id;
  }
  function pack(pinned: LocalV3ContextScope) {
    const resolved = activeID && scope(activeID);
    const delta = activeID && references.get(activeID);
    assert.ok(resolved && delta);
    return compileLocalV3ContextPack({ db, workspace, request: pinned, current: { ...resolved, ...delta, diff_stat: zeroDiff } });
  }
  function meter(binding: LocalV3FixtureBinding, thread: string, tokens: number, cost: number, began = 10) {
    return recordLocalV3CumulativeUsage(db, { ...binding, fixture_thread_id: `thr_${thread}`, thread_started_at: began },
      { observed_at: now, input_tokens: tokens, output_tokens: 0, metered_micros: cost }).status;
  }
  const recorded = new Set<string>();
  let cumulativeTokens = 0, cumulativeCost = 0;
  function account(usage: LocalV3CodexUsage) {
    assert.equal(usage.source, "synthetic_fixture");
    if (!recorded.has(usage.request_key)) {
      recorded.add(usage.request_key);
      cumulativeTokens += usage.measured_tokens;
      cumulativeCost += usage.metered_micros;
    }
    return meter(executor, turn!.thread_id, cumulativeTokens, cumulativeCost);
  }
  function eligibility() {
    const snapshot = readLocalV3Budget(db, owner, now);
    return evaluateManagedBudget({ workstream_id: owner.workstream_id, budget_epoch: snapshot.budget_epoch },
      { ...snapshot, spend: { ...snapshot.spend, estimated_micros: snapshot.spend.estimated_micros ?? 0 } }, now, 20);
  }
  async function prepareTwoRounds() {
    const first = await receipt(plannerTool, "align_dispatch_plan", plan);
    assert.equal(first.state, "queued");
    assert.deepEqual(await receipt(plannerTool, "align_dispatch_plan", plan), first);
    assert.equal((await plannerTool.callTool("align_dispatch_plan", encode({ ...plan, goal: "Different intent" }))).isError, true);
    activeID = first.request_id;
    const firstSource = addReference();
    assert.deepEqual(pack(scope(activeID)!).files, [{ path: fixture.file, op: "read", event_id: firstSource }]);
    const firstPinned = scope(activeID)!;
    const firstProposal = coordinator.propose(plan);
    assert.throws(() => coordinator.start(firstProposal), { code: "approval_required" });
    const firstReview = operator.review(firstProposal);
    assert.equal(firstReview.policy.command_execution, false);
    assert.equal(firstReview.policy.network_access, false);
    operator.approve(firstReview); // separate simulated operator gesture, off the dispatcher
    advance(first.request_id, executor, "queued", "delivered");
    const firstTurn = turn = coordinator.start(firstProposal);
    assert.equal(firstTurn.thread_method, "thread/start");
    advance(first.request_id, executor, "delivered", "acknowledged");
    assert.equal(coordinator.steer(firstTurn, "request_plan_review"), "sent");
    const firstEvidence = coordinator.finish(firstTurn);
    assert.equal(firstEvidence.status, "plan_review");
    assert.equal(firstEvidence.usage.metered_micros, 25);
    assert.equal(account(firstEvidence.usage), "recorded");
    assert.equal(readFileSync(file, "utf8"), fixture.before);
    advance(first.request_id, executor, "acknowledged", "completed");
    const reviewClaim = { task_id, parent_request_id: first.request_id, round: 1, epoch: executor.epoch,
      idempotency_key: "review", status: "plan_review", decision_needed: "ambiguous_requirement", verification: "not_run",
      completed_steps: [], spend_micros: 0 };
    const handback = await receipt(executorTool, "align_handback", reviewClaim);
    assert.deepEqual(await receipt(executorTool, "align_handback", reviewClaim), handback);
    assert.equal(safeHandback!.spend_micros, undefined);
    complete(handback.request_id, planner);
    assert.equal((await receipt(plannerTool, "align_poll", { id: handback.request_id })).decision_needed, "ambiguous_requirement");
    now++;
    const next = { ...plan, task_id, goal: "Apply the clarified single-line change", parent_request_id: handback.request_id, idempotency_key: "round-two" };
    assert.equal((await plannerTool.callTool("align_dispatch_plan", encode({ ...next, parent_request_id: first.request_id }))).isError, true);
    const second = await receipt(plannerTool, "align_dispatch_plan", next);
    activeID = second.request_id;
    const secondSource = addReference();
    const pinned = scope(activeID)!;
    assert.throws(() => pack(firstPinned), { code: "stale" });
    assert.throws(() => pack({ ...pinned, source_epoch: 2 }), { code: "stale" });
    const nextPack = pack(pinned);
    assert.deepEqual(nextPack.files, [{ path: fixture.file, op: "read", event_id: secondSource }]);
    const serialized = JSON.stringify(nextPack);
    for (const hidden of [root, fixture.before, fixture.after, "fixture sentinel", "d".repeat(64)]) assert.ok(!serialized.includes(hidden));
    const proposal = coordinator.propose(next);
    assert.throws(() => coordinator.resume(proposal, firstTurn.thread_id), { code: "approval_required" });
    return { second, next, proposal, firstTurn, nextPack, pinned };
  }
  function resume({ second, proposal, firstTurn, nextPack, pinned }: Awaited<ReturnType<typeof prepareTwoRounds>>) {
    assert.equal(eligibility(), "under_metered_threshold");
    // The local coordinator checks the reference packet at review time, not as a substitute for approval.
    // The fixed executor itself takes only the approved proposal and an exact thread handle.
    const review = operator.review(proposal);
    assert.equal(nextPack.dispatch_request_id, review.binding.dispatch_request_id);
    assert.deepEqual(nextPack, pack(pinned));
    operator.approve(review);
    advance(second.request_id, executor, "queued", "delivered");
    turn = coordinator.resume(proposal, firstTurn.thread_id);
    assert.equal(turn.thread_id, firstTurn.thread_id);
    assert.notEqual(turn.turn_id, firstTurn.turn_id);
    assert.equal(turn.thread_method, "thread/resume");
    advance(second.request_id, executor, "delivered", "acknowledged");
    return turn;
  }
  function checkpoint(active: LocalV3CodexTurn) {
    assert.ok(activeID);
    if (eligibility() !== "under_metered_threshold") assert.equal(coordinator.interrupt(active), "sent");
    const evidence = coordinator.finish(active);
    advance(activeID, executor, "acknowledged", evidence.status === "completed" ? "completed" : "cancelled");
    return evidence;
  }
  return { db, file, fixture, coordinator, plannerTool, executorTool, receipt, complete, meter, account, eligibility,
    prepareTwoRounds, resume, checkpoint, now: () => now, tick: () => ++now, safeHandback: () => safeHandback };
}

for (const kind of ["docs_typo", "config_compat"] as const) {
  test(`integrated ${kind}: two explicit approvals, same thread, reference delta and independently checked result`, async (t) => {
    const r = rehearsal(t, kind);
    assert.equal(r.meter(planner, "planner", 0, 0), "recorded");
    const next = await r.prepareTwoRounds();
    const turn = r.resume(next);
    const evidence = r.checkpoint(turn);
    assert.equal(evidence.status, "completed");
    assert.equal(readFileSync(r.file, "utf8"), r.fixture.after);
    assert.deepEqual(evidence.diff_stat, { files: 1, additions: 1, deletions: 1 });
    assert.deepEqual(evidence.verification, { check: r.fixture.check, status: "passed" });
    assert.equal(r.account(evidence.usage), "recorded");
    assert.equal(r.account(r.coordinator.finish(turn).usage), "repeat");
    const handback = await r.receipt(r.executorTool, "align_handback", { task_id, parent_request_id: next.second.request_id, round: 2,
      epoch: executor.epoch, idempotency_key: "complete", status: "completed", verification: "passed", completed_steps: ["edit"],
      spend_micros: 999_999, diff_stat: { files: 5, additions: 5, deletions: 5 } });
    assert.deepEqual(r.safeHandback()!.diff_stat, evidence.diff_stat);
    assert.equal(r.safeHandback()!.spend_micros, undefined);
    r.complete(handback.request_id, planner);
    assert.equal((await r.receipt(r.plannerTool, "align_poll", { id: handback.request_id })).state, "completed");
    assert.deepEqual(readLocalV3Budget(r.db, owner, r.now()).spend, { metered_micros: 150, priced_micros: 150,
      estimated_micros: null, priced_requests: 3, unpriced_requests: 0, measured_input_tokens: 52, measured_output_tokens: 0,
      evidence_through: 10, quality: "metered_only" });
  });
}

test("$0.15 fixture budget interrupts before write, deduplicates ten retries, and only owner can add $1", async (t) => {
  const r = rehearsal(t, "docs_typo");
  assert.equal(r.meter(planner, "planner", 1, 149_950), "recorded");
  const next = await r.prepareTwoRounds();
  const turn = r.resume(next);
  const below = observeLocalV3Budget(r.db, owner, r.now());
  assert.equal(below.budget.spend.metered_micros, 149_975);
  assert.equal(below.opened.length, 3);
  r.tick();
  assert.equal(r.meter(planner, "planner", 2, 149_975), "recorded");
  const reached = observeLocalV3Budget(r.db, owner, r.now());
  assert.equal(reached.budget.spend.metered_micros, 150_000);
  assert.deepEqual(reached.opened.map(({ kind }) => kind), ["budget_100"]);
  assert.equal(r.eligibility(), "budget_threshold_reached");
  const interrupted = r.checkpoint(turn);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.verification.status, "not_run");
  assert.deepEqual(interrupted.diff_stat, zeroDiff);
  assert.equal(readFileSync(r.file, "utf8"), r.fixture.before);
  assert.equal(r.account(interrupted.usage), "recorded");
  const settled = observeLocalV3Budget(r.db, owner, r.now());
  assert.equal(settled.budget.spend.metered_micros, 150_025); // finishing the checkpoint also has a synthetic cost
  const notifications = [...below.opened, ...reached.opened, ...settled.opened];
  assert.equal(notifications.length, 4);
  for (let i = 0; i < 10; i++) {
    assert.equal(r.account(r.coordinator.finish(turn).usage), "repeat");
    assert.equal(r.meter(planner, "planner", 2, 149_975), "repeat");
    const replay = await r.receipt(r.plannerTool, "align_dispatch_plan", next.next);
    assert.deepEqual(replay, { ...next.second, state: "cancelled" });
    const checked = observeLocalV3Budget(r.db, owner, r.now());
    assert.deepEqual(checked.opened, []);
    assert.deepEqual(checked.episodes, settled.episodes);
  }
  const grant = { action: "grant_budget", target_id: owner.workstream_id, amount_micros: 1_000_000, budget_epoch: 1, idempotency_key: "owner-top-up" } as const;
  assert.equal((await r.plannerTool.callTool("align_control", encode(grant))).isError, true);
  assert.throws(() => grantLocalV3Budget(r.db, { kind: "fixture_operator", owner_id: "other" }, grant, r.now()), /unavailable/);
  const operatorControl = createLocalV3FixtureOperatorControl({ mode: "local_fixture", binding: planner,
    authorize: (binding, input) => binding.owner_id === owner.owner_id && input.action === "grant_budget" &&
      input.target_id === grant.target_id && input.budget_epoch === grant.budget_epoch && input.idempotency_key === grant.idempotency_key &&
      input.amount_micros === grant.amount_micros,
    apply: (binding, input) => {
      const applied = grantLocalV3Budget(r.db, { kind: "fixture_operator", owner_id: binding.owner_id }, input, r.now());
      return { action: "grant_budget", target_id: applied.workstream_id, status: "applied" };
    } });
  const approved = await operatorControl(encode(grant));
  assert.deepEqual(approved.structuredContent, { action: "grant_budget", target_id: owner.workstream_id, status: "applied" });
  assert.deepEqual(await operatorControl(encode(grant)), approved);
  assert.equal((await operatorControl(encode({ ...grant, amount_micros: 2_000_000 }))).isError, true);
  assert.equal(readLocalV3Budget(r.db, owner, r.now()).hard_budget_micros, 1_150_000);
  assert.equal(readLocalV3Budget(r.db, owner, r.now()).budget_epoch, 2);
  assert.equal(r.eligibility(), "under_metered_threshold");
  // The hard-limit grant does not change the soft threshold; the new epoch gets one independent soft episode.
  const afterGrant = observeLocalV3Budget(r.db, owner, r.now());
  assert.deepEqual(afterGrant.opened.map(({ kind }) => kind), ["budget_soft"]);
  assert.deepEqual(observeLocalV3Budget(r.db, owner, r.now()).opened, []);
  assert.deepEqual(r.db.prepare("SELECT state FROM local_v3_alert_episodes WHERE budget_epoch=1").all().map(({ state }) => state), Array(4).fill("resolved"));
  assert.throws(() => r.coordinator.resume(next.proposal, next.firstTurn.thread_id), { code: "conflict" });
  assert.equal(readFileSync(r.file, "utf8"), r.fixture.before);
});
