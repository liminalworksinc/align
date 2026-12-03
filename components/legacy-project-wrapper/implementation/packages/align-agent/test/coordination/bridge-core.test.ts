import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BridgeJournal, bridgeStatus, HEARTBEAT_MS, LEASE_MS } from "../../src/supervision/coordination/journal.ts";
import { BridgeRunner } from "../../src/supervision/coordination/runner.ts";
import type { Dispatch, OwnerApproval } from "../../src/supervision/coordination/runner.ts";
import type { ControlCommand, FixtureKind, HarnessDriver, HarnessResult } from "../../src/supervision/coordination/types.ts";
import { provisionWorktree } from "../../src/supervision/coordination/worktree.ts";
import { supervise } from "../../src/supervision/cli.ts";

function setup(t: TestContext, fixtureKind: FixtureKind = "unit_test") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-bridge-fixture-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, "repo");
  const state = path.join(home, "state");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "README.md"), "Owner fixture only\n");
  git("add", "README.md");
  git("commit", "-qm", "Fixture");
  const baseSha = git("rev-parse", "HEAD");
  let now = Date.now();
  const clock = () => now;
  const advance = (ms: number) => { now += ms; };
  const task: Dispatch["task"] = { taskId: "taskA", workstreamId: "stream", grantId: "grant", requesterPrincipal: "requester",
    ownerPrincipal: "owner", adapterId: "adapter", repoId: "repo", baseSha, fixtureKind, activeAttemptId: "attempt1", status: "queued",
    createdAt: now, expiresAt: now + 60_000 };
  const attempt: Dispatch["attempt"] = { taskId: task.taskId, attemptId: task.activeAttemptId, attemptNumber: 1,
    idempotencyKey: "new-task", status: "queued", createdAt: now };
  const receipt: Dispatch["receipt"] = { taskId: task.taskId, attemptId: attempt.attemptId, receiptId: "receipt1", deliverySeq: 2,
    stage: "dispatched", adapterId: task.adapterId, recordedAt: now };
  const local: OwnerApproval = { repository: { repoId: task.repoId, root: repo, baseSha }, fixtures: [fixtureKind], grant: {
    grantId: task.grantId, ownerPrincipal: task.ownerPrincipal, granteePrincipal: task.requesterPrincipal,
    workstreamId: task.workstreamId, adapterId: task.adapterId, repoId: task.repoId, oauthGrantId: "scoped-app",
    scopes: ["delegate", "stop"], createdAt: now, expiresAt: now + 60_000,
  } };
  const command: ControlCommand = { commandId: "stop1", taskId: task.taskId, attemptId: attempt.attemptId,
    issuerPrincipal: task.requesterPrincipal, adapterId: task.adapterId, verb: "stop", idempotencyKey: "stop1", state: "dispatched",
    requestedAt: now, recordedAt: now };
  const dispatch = { task, attempt, receipt };
  return { home, repo, state, git, dispatch, local, clock, advance, command };
}

test("durable claim deduplicates across journal handles; positive ACK and revision are distinct", async (t) => {
  const f = setup(t);
  const journal = new BridgeJournal(f.state);
  const other = new BridgeJournal(f.state);
  try {
    let spawns = 0;
    const ready = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const driver: HarnessDriver = { kind: "fixture", async start({ worktreePath }) {
      spawns++;
      assert.deepEqual(fs.readdirSync(worktreePath), [".git"]);
      running.resolve();
      return { acknowledged: ready.promise.then(() => ({ model: { kind: "unknown" } })), result: Promise.resolve({ status: "completed",
        model: { kind: "attested", source: "harness_protocol", modelId: "synthetic-model" } }), interrupt: async () => "unsupported" };
    } };
    const runner = new BridgeRunner({ journal, approval: () => f.local, driver, now: f.clock });
    const independent = new BridgeRunner({ journal: other, approval: () => f.local, driver, now: f.clock });
    const first = runner.start(f.dispatch);
    assert.equal(first.record.delivery, "delivered");
    assert.equal(independent.start(f.dispatch).started, false);
    await running.promise;
    assert.equal(other.get(first.record.attemptId)?.delivery, "delivered", "start alone does not ACK");
    assert.throws(() => runner.stop(f.command), /acknowledged/);
    assert.equal(spawns, 1);
    assert.throws(() => independent.start({ ...f.dispatch, receipt: { ...f.dispatch.receipt, receiptId: "conflicting" } }), /Conflicting replay/);
    ready.resolve();
    const completed = await first.completion;
    assert.equal(completed?.delivery, "acknowledged");
    assert.deepEqual(completed?.model, { kind: "attested", source: "harness_protocol", modelId: "synthetic-model" });
    const revision: Dispatch = { task: { ...f.dispatch.task, activeAttemptId: "attempt2" }, attempt: { ...f.dispatch.attempt,
      attemptId: "attempt2", attemptNumber: 2, idempotencyKey: "review-2", parentAttemptId: "attempt1" }, receipt: {
      ...f.dispatch.receipt, attemptId: "attempt2", receiptId: "receipt2", deliverySeq: 5 } };
    assert.throws(() => runner.start({ ...revision, attempt: { ...revision.attempt, parentAttemptId: "unknown" } }), /lineage/);
    const revised = await runner.start(revision).completion;
    assert.equal(revised?.taskId, f.dispatch.task.taskId);
    assert.equal(revised?.attemptNumber, 2);
    assert.equal(revised?.state, "completed");
    assert.equal(spawns, 2);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(f.git("rev-parse", "HEAD"), f.local.repository.baseSha);
  } finally { other.close(); journal.close(); }
});

test("real owned fixture stops with OS exit evidence; unrelated attempts and actors are rejected", async (t) => {
  const f = setup(t, "wait_for_stop");
  const journal = new BridgeJournal(f.state);
  try {
    const runner = new BridgeRunner({ journal, approval: () => f.local, now: f.clock });
    const started = runner.start(f.dispatch);
    const deadline = Date.now() + 4_000;
    while (journal.get(started.record.attemptId)?.delivery !== "acknowledged" && Date.now() < deadline) await setImmediate();
    assert.equal(journal.get(started.record.attemptId)?.delivery, "acknowledged");
    assert.throws(() => runner.stop({ ...f.command, attemptId: "wrong-attempt" }), /owned active/);
    assert.throws(() => runner.stop({ ...f.command, issuerPrincipal: "unrelated" }), /not authorized/);
    const stop = await runner.stop(f.command);
    assert.equal(stop.state, "confirmed");
    if (stop.state === "confirmed") assert.equal(stop.evidence.scope, "owned_fixture_child");
    assert.deepEqual(await runner.stop(f.command), stop);
    assert.deepEqual(journal.controlHistory(f.command).map((step) => step.state), ["dispatched", "interrupt_sent", "process_reaped", "confirmed"]);
    assert.deepEqual((await started.completion)?.result, { taskId: f.command.taskId, attemptId: f.command.attemptId,
      status: "stopped", stopCommandId: f.command.commandId });
  } finally { journal.close(); }
});

test("protocol-only interruption without owned OS scope remains unconfirmed", async (t) => {
  const f = setup(t, "wait_for_stop");
  const journal = new BridgeJournal(f.state);
  try {
    const result = Promise.withResolvers<HarnessResult>();
    const driver: HarnessDriver = { kind: "fixture", async start() {
      return { acknowledged: Promise.resolve({ model: { kind: "unknown" } }), result: result.promise, async interrupt() {
        result.resolve({ status: "interrupted" });
        return "sent";
      } };
    } };
    const runner = new BridgeRunner({ journal, approval: () => f.local, now: f.clock, driver });
    const started = runner.start(f.dispatch);
    const deadline = Date.now() + 4_000;
    while (journal.get(started.record.attemptId)?.delivery !== "acknowledged" && Date.now() < deadline) await setImmediate();
    assert.equal(journal.get(started.record.attemptId)?.delivery, "acknowledged");
    const stop = await runner.stop(f.command);
    assert.equal(stop.state, "unconfirmed");
    if (stop.state === "unconfirmed") assert.equal(stop.evidence.reason, "scope_unknown");
    assert.deepEqual(journal.controlHistory(f.command).map((step) => step.state), ["dispatched", "interrupt_sent", "unconfirmed"]);
    assert.equal((await started.completion)?.state, "failed");
    assert.equal(journal.pending(f.clock())[0].result.status, "failed");
  } finally { journal.close(); }
});

test("expired launch lease survives restart and fences all writes without implicit respawn", (t) => {
  const f = setup(t);
  assert.equal(HEARTBEAT_MS, 15_000);
  assert.equal(LEASE_MS, 45_000);
  let journal = new BridgeJournal(f.state);
  const { task, attempt, receipt } = f.dispatch;
  const { lease } = journal.claim(task, attempt, receipt, f.clock());
  assert.ok(lease);
  assert.equal(journal.renew({ ...lease, token: "wrong-token" }, f.clock()), false);
  f.advance(HEARTBEAT_MS);
  assert.equal(journal.renew(lease, f.clock()), true);
  journal.close();
  journal = new BridgeJournal(f.state);
  try {
    assert.equal(journal.recoverExpired(f.clock()), 0);
    f.advance(LEASE_MS);
    assert.equal(journal.renew(lease, f.clock()), false);
    assert.equal(journal.acknowledge(lease, { model: { kind: "unknown" } }, f.clock()), false);
    assert.equal(journal.recoverExpired(f.clock()), 1);
    assert.equal(journal.finish(lease, { taskId: task.taskId, attemptId: attempt.attemptId, status: "failed" }, f.clock()), false);
    assert.equal(journal.claim(task, attempt, receipt, f.clock()).lease, undefined);
    assert.equal(journal.get(attempt.attemptId)?.state, "orphaned_timeout");
    assert.equal(journal.getControl(f.command), undefined);
    const [entry] = journal.pending(f.clock());
    assert.equal(entry.result.status, "failed");
    assert.equal(journal.get(entry.result.attemptId)?.delivery, "delivered");
    assert.equal(journal.get(entry.result.attemptId)?.dispatchSeq, receipt.deliverySeq);
    // Relay reports the terminal `rejected` receipt using this dispatch seq. Only after the
    // exact receipt response is accepted should the local key be committed (no Result POST/ACK).
    assert.equal(journal.retry(entry, f.clock()), true);
    f.advance(1_000);
    assert.equal(journal.pending(f.clock())[0].deliveryKey, entry.deliveryKey);
    assert.ok(!fs.existsSync(path.join(f.state, "worktrees")), "recovery never spawns or provisions");
  } finally { journal.close(); }
});

test("status-only result is durable before return and replays with same retry key after lost acknowledgement", async (t) => {
  const f = setup(t, "docs_typo");
  let journal = new BridgeJournal(f.state);
  const runner = new BridgeRunner({ journal, approval: () => f.local, now: f.clock });
  const started = runner.start(f.dispatch);
  assert.equal((await started.completion)?.state, "completed");
  const [first] = journal.pending(f.clock());
  assert.deepEqual(Object.keys(first.result).sort(), ["attemptId", "status", "taskId"]);
  assert.equal(journal.retry(first, f.clock()), true);
  assert.equal(journal.retry(first, f.clock()), false);
  assert.equal(journal.pending(f.clock()).length, 0);
  journal.close();
  journal = new BridgeJournal(f.state);
  try {
    f.advance(1_000);
    const [retry] = journal.pending(f.clock());
    assert.equal(retry.deliveryKey, first.deliveryKey);
    assert.deepEqual(retry.result, first.result);
    assert.equal(retry.failures, 1);
    assert.equal(journal.accept(retry.deliveryKey, f.clock()), true);
    assert.equal(journal.accept(retry.deliveryKey, f.clock()), true);
    assert.equal(journal.pending(f.clock()).length, 0);
    assert.equal(new BridgeRunner({ journal, approval: () => f.local, now: f.clock }).start(f.dispatch).started, false);
  } finally { journal.close(); }
});

test("owner scope checks, empty scratch checkout, and inspection-only CLI", async (t) => {
  const f = setup(t);
  assert.deepEqual(bridgeStatus(f.state), { active: 0, pendingResults: 0, expiredLeases: 0 });
  assert.ok(!fs.existsSync(f.state));
  const cliHome = path.join(f.home, "explicit-supervision-home");
  assert.equal(await supervise(["bridge", "status"], { HOME: f.home, ALIGN_SUPERVISION_HOME: cliHome }), 0);
  await assert.rejects(supervise(["bridge", "run"], { HOME: f.home, ALIGN_SUPERVISION_HOME: cliHome }), /bridge status/);
  assert.ok(!fs.existsSync(cliHome));
  const journal = new BridgeJournal(f.state);
  try {
    let approval: OwnerApproval | undefined = f.local;
    const runner = new BridgeRunner({ journal, approval: () => approval, now: f.clock });
    for (const task of [{ ...f.dispatch.task, requesterPrincipal: "other" }, { ...f.dispatch.task, baseSha: "f".repeat(40) },
      { ...f.dispatch.task, repoId: "other" }, { ...f.dispatch.task, fixtureKind: "wait_for_stop" as const }]) {
      assert.throws(() => runner.start({ ...f.dispatch, task }), /approval/);
    }
    assert.throws(() => runner.start({ ...f.dispatch, task: { ...f.dispatch.task, shell: "ignored" } } as Dispatch), /Invalid/);
    assert.throws(() => provisionWorktree({ ...f.local.repository, root: path.join(f.repo, ".git") }, "repo", f.local.repository.baseSha, f.state));
    assert.throws(() => provisionWorktree(f.local.repository, "not-approved", f.local.repository.baseSha, f.state), /owner-approved/);
    approval = { ...f.local, grant: { ...f.local.grant, revokedAt: f.clock() } };
    assert.throws(() => runner.start(f.dispatch), /approval/);
    approval = { ...f.local, grant: { ...f.local.grant, expiresAt: f.clock() } };
    assert.throws(() => runner.start(f.dispatch), /approval/);
    assert.ok(!fs.existsSync(path.join(f.state, "worktrees")));
  } finally { journal.close(); }
});

test("a revoked approval after journal claim blocks scratch preparation and worker launch", async (t) => {
  const f = setup(t);
  const journal = new BridgeJournal(f.state);
  try {
    let approval: OwnerApproval | undefined = f.local;
    const runner = new BridgeRunner({ journal, approval: () => approval, now: f.clock,
      driver: { kind: "fixture", async start() { assert.fail("revoked fixture reached the driver"); } } });
    const started = runner.start(f.dispatch);
    approval = undefined;
    assert.equal((await started.completion)?.state, "failed");
    assert.equal(journal.get(started.record.attemptId)?.delivery, "delivered");
    assert.ok(!fs.existsSync(path.join(f.state, "worktrees")));
  } finally { journal.close(); }
});

test("an untrusted directory or linked journal is never opened for bridge state", (t) => {
  const f = setup(t);
  const wide = path.join(f.home, "wide");
  const link = path.join(f.home, "symlink");
  fs.mkdirSync(wide, { mode: 0o755 });
  fs.symlinkSync(wide, link);
  assert.throws(() => new BridgeJournal(wide), /private owner directory/);
  assert.throws(() => new BridgeJournal(link), /private owner directory/);
  fs.mkdirSync(f.state, { mode: 0o700 });
  fs.writeFileSync(path.join(wide, "other"), "untouched\n", { mode: 0o600 });
  fs.symlinkSync(path.join(wide, "other"), path.join(f.state, "bridge.sqlite"));
  assert.throws(() => bridgeStatus(f.state), /private owned file/);
  assert.throws(() => new BridgeJournal(f.state));
  assert.equal(fs.readFileSync(path.join(wide, "other"), "utf8"), "untouched\n");
});
