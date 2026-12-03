import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { supervise } from "../../src/supervision/cli.ts";
import { BridgeJournal } from "../../src/supervision/coordination/journal.ts";
import { observeOwnedStop, trackOwnedLiveExit } from "../../src/supervision/coordination/reaper.ts";
import { BridgeRelay } from "../../src/supervision/coordination/relay.ts";
import { BridgeRunner } from "../../src/supervision/coordination/runner.ts";
import type { Dispatch, OwnerApproval } from "../../src/supervision/coordination/runner.ts";
import type { ControlCommand, FixtureKind, HarnessDriver, HarnessHandle, HarnessResult } from "../../src/supervision/coordination/types.ts";
import { createGeneratedFixtureRepository, GENERATED_FIXTURE_README, verifyGeneratedFixtureCwd } from "../../src/supervision/coordination/worktree.ts";

const TOKEN = "alnd_" + "a".repeat(43);
function setup(t: TestContext, fixtureKind: FixtureKind = "docs_typo") {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "align-bridge-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, "state");
  const repository = createGeneratedFixtureRepository(path.join(dir, "source"), "repo");
  const now = Date.now();
  const grant: OwnerApproval["grant"] = { grantId: "grant", workstreamId: "stream", ownerPrincipal: "owner", granteePrincipal: "requester",
    oauthGrantId: "oauth", adapterId: "adapter", repoId: "repo", scopes: ["delegate", "stop"], createdAt: now, expiresAt: now + 60_000 };
  const task: Dispatch["task"] = { taskId: "task", workstreamId: grant.workstreamId, grantId: grant.grantId, requesterPrincipal: grant.granteePrincipal,
    ownerPrincipal: grant.ownerPrincipal, adapterId: grant.adapterId, repoId: grant.repoId, baseSha: repository.baseSha, fixtureKind,
    activeAttemptId: "attempt1", status: "queued", createdAt: now, expiresAt: grant.expiresAt };
  const attempt: Dispatch["attempt"] = { taskId: task.taskId, attemptId: task.activeAttemptId, attemptNumber: 1, idempotencyKey: "new",
    status: "queued", createdAt: now };
  const receipt: Dispatch["receipt"] = { taskId: task.taskId, attemptId: attempt.attemptId, receiptId: "dispatch", deliverySeq: 2,
    stage: "dispatched", adapterId: grant.adapterId, recordedAt: now };
  const command: ControlCommand = { commandId: "stop", taskId: task.taskId, attemptId: attempt.attemptId, issuerPrincipal: task.requesterPrincipal,
    adapterId: task.adapterId, verb: "stop", idempotencyKey: "stop", state: "dispatched", requestedAt: now, recordedAt: now };
  const dispatch = { task, attempt, receipt };
  const approval = { grant, repository, fixtures: [fixtureKind] };
  const revision: Dispatch = { task: { ...task, activeAttemptId: "attempt2" }, attempt: { ...attempt, attemptId: "attempt2",
    attemptNumber: 2, parentAttemptId: attempt.attemptId, idempotencyKey: "revise" },
  receipt: { ...receipt, attemptId: "attempt2", receiptId: "dispatch2", deliverySeq: 8 } };
  return { dir, state, approval, dispatch, revision, command };
}

const git = (root: string, ...args: string[]) => execFileSync("/usr/bin/git", ["-C", root, ...args], {
  encoding: "utf8", env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
}).trim();

function liveDriver(requests: Array<{ cwd: string; resume?: string }>): HarnessDriver {
  return { kind: "codex_app_server", async start({ worktreePath, resumeSessionId }): Promise<HarnessHandle> {
    assert.equal(verifyGeneratedFixtureCwd(worktreePath), true);
    assert.equal(git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.deepEqual(fs.readdirSync(worktreePath).sort(), [".git", "README.md"]);
    assert.equal(fs.readFileSync(path.join(worktreePath, "README.md"), "utf8"), GENERATED_FIXTURE_README);
    requests.push({ cwd: worktreePath, resume: resumeSessionId });
    return { acknowledged: Promise.resolve({ model: { kind: "unknown" }, harnessSessionId: "local-owned-session" }),
      result: Promise.resolve({ status: "completed" }), interrupt: async () => "unsupported" };
  } };
}

test("generated checkout is detached and independent; exact completed parent resumes after reopen", async (t) => {
  const f = setup(t);
  const requests: Array<{ cwd: string; resume?: string }> = [];
  const driver = liveDriver(requests);
  let journal = new BridgeJournal(f.state);
  try {
    const compose = () => new BridgeRunner({ journal, approval: () => f.approval, live: { driver, accountId: "account" } });
    assert.equal((await compose().start(f.dispatch).completion)?.state, "completed");
    assert.equal(requests[0].resume, undefined);
    const source = f.approval.repository.root;
    assert.notEqual(requests[0].cwd, source);
    assert.equal(git(source, "status", "--porcelain"), "");
    assert.equal(git(source, "rev-parse", "--abbrev-ref", "HEAD"), "fixture");
    assert.equal(fs.existsSync(path.join(source, ".git", "worktrees")), false);
    journal.close();
    journal = new BridgeJournal(f.state);
    assert.equal(compose().start(f.dispatch).started, false);
    assert.throws(() => compose().start({ ...f.revision, attempt: { ...f.revision.attempt, harnessSessionId: "wire" } } as Dispatch), /dispatch/);
    assert.throws(() => compose().start({ ...f.revision, attempt: { ...f.revision.attempt, parentAttemptId: "wrong" } }), /lineage/);
    const revised = await compose().start(f.revision).completion;
    assert.equal(revised?.state, "completed");
    assert.deepEqual(requests, [{ cwd: requests[0].cwd, resume: undefined }, { cwd: requests[0].cwd, resume: "local-owned-session" }]);
  } finally { journal.close(); }
});

for (const change of ["cwd", "account", "harness", "source config", "no checkout"] as const) {
  test(`live continuation refuses changed ${change} before launch`, async (t) => {
    const f = setup(t);
    const launches: Array<{ cwd: string; resume?: string }> = [];
    const driver = liveDriver(launches);
    const journal = new BridgeJournal(f.state);
    try {
      const first = new BridgeRunner({ journal, approval: () => f.approval, live: { driver, accountId: "account" } });
      assert.equal((await first.start(f.dispatch).completion)?.state, "completed");
      if (change === "cwd") {
        const cwd = launches[0].cwd;
        fs.renameSync(cwd, cwd + "-previous");
        fs.cpSync(cwd + "-previous", cwd, { recursive: true });
      }
      if (change === "source config") fs.appendFileSync(path.join(f.approval.repository.root, ".git", "config"), "[filter \"fixture\"]\n\trequired = true\n");
      const approval = change === "no checkout" ? { ...f.approval, repository: { ...f.approval.repository, checkoutPolicy: undefined } } : f.approval;
      const different: HarnessDriver = change === "harness" ? { ...driver, kind: "claude_agent_sdk" } : driver;
      const next = new BridgeRunner({ journal, approval: () => approval, live: { driver: different, accountId: change === "account" ? "different" : "account" } });
      const refused = await next.start(f.revision).completion;
      assert.equal(refused?.state, "failed");
      assert.equal(refused?.acknowledgment, undefined);
      assert.equal(launches.length, 1);
    } finally { journal.close(); }
  });
}

test("generated preflight refuses instructions, changed README and metadata", (t) => {
  const f = setup(t);
  const root = f.approval.repository.root;
  assert.equal(verifyGeneratedFixtureCwd(root), true);
  fs.writeFileSync(path.join(root, "AGENTS.md"), "benign test input");
  assert.equal(verifyGeneratedFixtureCwd(root), false);
  fs.unlinkSync(path.join(root, "AGENTS.md"));
  fs.writeFileSync(path.join(root, "README.md"), "not the fixed sample");
  assert.equal(verifyGeneratedFixtureCwd(root), false);
  fs.writeFileSync(path.join(root, "README.md"), GENERATED_FIXTURE_README);
  fs.mkdirSync(path.join(root, ".git", "hooks"));
  assert.equal(verifyGeneratedFixtureCwd(root), false);
});

test("live child reap remains unconfirmed; protocol-only interrupt cannot prove reap", async (t) => {
  const f = setup(t, "wait_for_stop");
  const journal = new BridgeJournal(f.state);
  try {
    const exited = Promise.withResolvers<boolean>();
    const terminal = Promise.withResolvers<HarnessResult>();
    const ready = Promise.withResolvers<void>();
    const handle: HarnessHandle = { acknowledged: Promise.resolve({ model: { kind: "unknown" }, harnessSessionId: "owned" }), result: terminal.promise,
      interrupt: async () => { exited.resolve(true); terminal.resolve({ status: "interrupted" }); return "sent"; } };
    assert.equal((await observeOwnedStop(handle, 100, Date.now)).reaped, false);
    const driver: HarnessDriver = { kind: "claude_agent_sdk", async start() { trackOwnedLiveExit(handle, exited.promise); ready.resolve(); return handle; } };
    const runner = new BridgeRunner({ journal, approval: () => f.approval, live: { driver, accountId: "account" } });
    const active = runner.start(f.dispatch);
    await ready.promise;
    await until(() => journal.get(f.dispatch.attempt.attemptId)?.delivery === "acknowledged");
    assert.equal((await runner.stop(f.command)).state, "unconfirmed");
    assert.deepEqual(journal.controlHistory(f.command).map((c) => c.state), ["dispatched", "interrupt_sent", "process_reaped", "unconfirmed"]);
    assert.equal((await active.completion)?.result?.status, "failed");
  } finally { journal.close(); }
});

async function until(check: () => boolean, tick: () => Promise<unknown> = () => delay(15), timeout = 4500) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() >= deadline) assert.fail("Timed out waiting for durable test event"); await tick(); }
}

type PeerResponder = (action: string, body: any) => object | "drop" | "redirect";
async function localPeer(t: TestContext, respond: PeerResponder) {
  const seen: Array<{ action: string; body: any }> = [];
  const failures: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
      const action = (req.url ?? "").replace(/^\/api\/v2\/coordination\//, "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ action, body });
      const result = respond(action, body);
      if (result === "drop") return req.socket.destroy();
      if (result === "redirect") return res.writeHead(307, { location: "/different" }).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) { failures.push(error); res.writeHead(500).end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    assert.deepEqual(failures, []);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { seen, origin: `http://127.0.0.1:${address.port}` };
}

function policy(f: ReturnType<typeof setup>, endpoint: string, patch: Record<string, unknown> = {}) {
  const file = path.join(f.dir, "policy");
  const tokenFile = path.join(f.dir, "token");
  fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const { checkoutPolicy: _checkout, ...repository } = f.approval.repository;
  fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: true, endpoint, transport: "loopback", tokenFile: "token",
    grant: f.approval.grant, repository, fixtures: f.approval.fixtures, ...patch }), { mode: 0o600 });
  return file;
}

function serverReceipt(f: ReturnType<typeof setup>, body: any) {
  assert.deepEqual(body, { taskId: f.dispatch.task.taskId, attemptId: f.dispatch.attempt.attemptId,
    deliverySeq: f.dispatch.receipt.deliverySeq, stage: body.stage });
  const stage = body.stage as "delivered" | "acknowledged" | "rejected";
  return { ...f.dispatch.receipt, stage, receiptId: stage, deliverySeq: { delivered: 3, acknowledged: 4, rejected: 5 }[stage] };
}

for (const lostAt of ["delivered", "acknowledged", "result", "rejected"] as const) {
  test(`relay reopens after lost ${lostAt} reply; no duplicate launch or fabricated ACK`, async (t) => {
    const f = setup(t);
    const rejection = lostAt === "rejected";
    const accepted: string[] = [];
    let lost = false;
    let reported: object | undefined;
    const peer = await localPeer(t, (action, body) => {
      if (action === "poll") {
        assert.deepEqual(body, { workstreamId: f.approval.grant.workstreamId });
        return { dispatch: f.dispatch, control: null };
      }
      if (action === "receipt") {
        const receipt = serverReceipt(f, body);
        if (!accepted.includes(receipt.stage)) accepted.push(receipt.stage);
        if (!lost && receipt.stage === lostAt) { lost = true; return "drop"; }
        return receipt;
      }
      assert.equal(action, "result");
      assert.deepEqual(body, { taskId: "task", attemptId: "attempt1", status: "completed" });
      if (!accepted.includes("result")) accepted.push("result");
      if (!lost && lostAt === "result") { lost = true; return "drop"; }
      reported = body;
      return body;
    });
    const file = policy(f, peer.origin, rejection ? { repository: { repoId: f.approval.repository.repoId,
      root: path.join(f.dir, "missing-fixture"), baseSha: f.approval.repository.baseSha } } : {});
    let relay = new BridgeRelay(file, f.state);
    const tick = async () => relay.cycle().catch((e: unknown) => {
      assert.match(String(e), /did not complete/);
    });
    await until(() => lost, tick);
    const journal = new BridgeJournal(f.state);
    try {
      await until(() => journal.get("attempt1")?.state === (rejection ? "failed" : "completed"));
      await relay.close();
      relay = new BridgeRelay(file, f.state);
      await until(() => (rejection || reported !== undefined) && journal.pending(Date.now() + 60_000).length === 0, async () => {
        await tick(); await delay(25);
      });
      assert.deepEqual(accepted, rejection ? (accepted.includes("delivered") ? ["delivered", "rejected"] : ["rejected"]) : ["delivered", "acknowledged", "result"]);
      const scratch = path.join(f.state, "worktrees");
      assert.equal(fs.existsSync(scratch) ? fs.readdirSync(scratch).length : 0, rejection ? 0 : 1);
      assert.equal(journal.get("attempt1")?.delivery, rejection ? "delivered" : "acknowledged");
      if (rejection) assert.equal(peer.seen.some(({ action }) => action === "result"), false);
    } finally { await relay.close(); journal.close(); }
  });
}

test("relay publishes owned fixture STOP in order and result only after confirmation", async (t) => {
  const f = setup(t, "wait_for_stop");
  const seen: string[] = [];
  const peer = await localPeer(t, (action, body) => {
    if (action === "poll") return { dispatch: seen.includes("acknowledged") ? null : f.dispatch,
      control: seen.includes("acknowledged") && !seen.includes("confirmed") ? f.command : null };
    if (action === "receipt") { seen.push(body.stage); return serverReceipt(f, body); }
    if (action === "control-progress") {
      seen.push(body.state);
      const base = { ...f.command, state: body.state };
      return body.state === "confirmed" ? { ...base, evidence: { status: "confirmed", scope: body.scope, observedAt: Date.now() } } : base;
    }
    assert.equal(action, "result");
    assert.deepEqual(body, { taskId: "task", attemptId: "attempt1", status: "stopped", stopCommandId: "stop" });
    seen.push("result");
    return body;
  });
  const relay = new BridgeRelay(policy(f, peer.origin), f.state);
  try {
    await until(() => seen.includes("result"), async () => { await relay.cycle(); await delay(15); });
    assert.deepEqual(seen, ["delivered", "acknowledged", "interrupt_sent", "process_reaped", "confirmed", "result"]);
  } finally { await relay.close(); }
});

test("relay rejects redirects, owner mismatches, and policy or wire additions without a launch", async (t) => {
  const f = setup(t);
  let mode: "redirect" | "owner" | "extra" = "redirect";
  const peer = await localPeer(t, (action) => {
    assert.equal(action, "poll");
    if (mode === "redirect") return "redirect";
    const dispatch = mode === "owner" ? { ...f.dispatch, task: { ...f.dispatch.task, ownerPrincipal: "wrong" } } :
      { ...f.dispatch, attempt: { ...f.dispatch.attempt, resumeSessionId: "remote-value" } };
    return { dispatch, control: null };
  });
  assert.throws(() => new BridgeRelay(policy(f, peer.origin, { enabled: false }), f.state), /not explicitly enabled/);
  assert.throws(() => new BridgeRelay(policy(f, "http://example.test"), f.state), /not an approved origin/);
  assert.throws(() => new BridgeRelay(policy(f, peer.origin, { driver: "codex" }), f.state), /metadata fields/);
  const file = policy(f, peer.origin);
  fs.chmodSync(file, 0o644);
  assert.throws(() => new BridgeRelay(file, f.state), /private owner-local JSON/);
  fs.chmodSync(file, 0o600);
  const relay = new BridgeRelay(file, f.state);
  try {
    await assert.rejects(relay.cycle(), /does not follow redirects/);
    mode = "owner";
    await assert.rejects(relay.cycle(), /owner policy/);
    mode = "extra";
    await assert.rejects(relay.cycle(), /fixture dispatch/);
    assert.deepEqual(peer.seen.map(({ action }) => action), ["poll", "poll", "poll"]);
    assert.equal(fs.existsSync(path.join(f.state, "worktrees")), false);
  } finally { await relay.close(); }
});

test("CLI bridge remains off until explicit relay with an absolute owner policy", async (t) => {
  const f = setup(t);
  const env = { HOME: f.dir, ALIGN_SUPERVISION_HOME: path.join(f.dir, "supervision") };
  await assert.rejects(supervise(["bridge", "relay"], env), /--policy/);
  await assert.rejects(supervise(["bridge", "relay", "--policy", "relative"], env), /--policy/);
  assert.equal(fs.existsSync(env.ALIGN_SUPERVISION_HOME), false);
});
