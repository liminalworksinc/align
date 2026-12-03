#!/usr/bin/env node
// Opt-in only. Run from the implementation directory in an isolated Git worktree with
// Node >=24 and the existing Next.js test dependencies, with no local Next .env files.
// Do not add this to default CI.
// Run only after the owner independently verifies and authorizes both installed
// stock executables, named provider accounts/recipients, and isolated no-tools profiles.
// If the supported provider configuration cannot enforce that boundary, do not run.
// This script cannot establish profile authorization or isolation on its own and will
// not sign in, inspect/copy credentials, change approvals/settings, or fall back to a
// normal profile. Provider calls may cost money and retain the generated sample.
//
// Set ALIGN_PILOT1_LIVE_SMOKE=1 and ALIGN_PILOT1_LIVE_PROFILES to the absolute
// canonical path of the owner's `align-pilot1-live-profiles.json` attestation
// (mode 0600, no credentials), shape:
// {"authorizedSyntheticOnly":true,"profiles":{
//   "claude":{"executable":"/absolute/claude","home":"/private/claude-home","accountId":"claude-smoke","isolatedNoTools":true},
//   "codex":{"executable":"/absolute/codex","home":"/private/codex-home","accountId":"codex-smoke","isolatedNoTools":true}}}
// Account IDs are owner-local opaque binding labels, not provider identity evidence.
// The executable is an absolute normalized stock entrypoint; install symlinks are
// allowed, with the resolved target checked by the driver at launch. Each HOME
// must already be canonical, mode 0700, and provisioned for only that provider;
// disallow tool access, hooks, plugins and MCP.
// The server and all Align requests are loopback only, with synthetic identities.
// No live replies, credentials, prompts, paths, or session IDs go to Align or stdout.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const providers = ["claude", "codex"];
const opts = process.env;
const phaseError = (phase) => console.error(`BLOCKED Pilot 1 live smoke: ${phase}. No provider output is reported.`);

if (process.argv.length !== 2 || opts.ALIGN_PILOT1_LIVE_SMOKE !== "1") {
  phaseError("requires no arguments and explicit ALIGN_PILOT1_LIVE_SMOKE=1 opt-in");
  process.exit(2);
}

function exactKeys(value, keys) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}

function loadProfiles(filename) {
  assert.ok(typeof filename === "string" && path.isAbsolute(filename));
  assert.equal(path.basename(filename), "align-pilot1-live-profiles.json");
  assert.ok(!filename.split(path.sep).some((segment) => [".align", ".config", ".codex", ".claude", ".gemini"].includes(segment)));
  assert.equal(realpathSync(filename), filename);
  assert.ok(process.getuid && lstatSync(filename).isFile());
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const buffer = Buffer.alloc(4097);
  let used = 0;
  try {
    const st = fstatSync(fd);
    assert.ok(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && (st.mode & 0o7777) === 0o600);
    assert.ok(st.size > 0 && st.size < buffer.length);
    while (used < buffer.length) {
      const n = readSync(fd, buffer, used, buffer.length - used, used);
      if (!n) break;
      used += n;
    }
    assert.equal(used, st.size);
    const declaration = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)));
    exactKeys(declaration, ["authorizedSyntheticOnly", "profiles"]);
    assert.equal(declaration.authorizedSyntheticOnly, true);
    exactKeys(declaration.profiles, providers);
    for (const provider of providers) {
      const profile = declaration.profiles[provider];
      exactKeys(profile, ["executable", "home", "accountId", "isolatedNoTools"]);
      assert.equal(profile.isolatedNoTools, true);
      for (const field of ["executable", "home", "accountId"]) assert.equal(typeof profile[field], "string");
      assert.ok(path.isAbsolute(profile.home) && path.isAbsolute(profile.executable));
      assert.equal(realpathSync(profile.home), profile.home);
      assert.equal(path.normalize(profile.executable), profile.executable);
      assert.equal(lstatSync(profile.home).mode & 0o7777, 0o700);
      Object.freeze(profile);
    }
    const homes = providers.map((provider) => declaration.profiles[provider].home);
    assert.ok(homes.every((home, i) => homes.every((other, j) => i === j || (other !== home && !other.startsWith(`${home}${path.sep}`)))));
    return Object.freeze(declaration.profiles);
  } finally {
    buffer.fill(0);
    closeSync(fd);
  }
}

let phase = "owner profile attestation missing or invalid";
let fixture;
const adapters = [];
try {
  // This gate precedes all project/driver imports, server setup, and provider calls.
  const profiles = loadProfiles(opts.ALIGN_PILOT1_LIVE_PROFILES);
  phase = "local stdio profile preflight failed";
  const { validateStdioProfile } = await import("../packages/align-agent/src/supervision/coordination/drivers/stdio.ts");
  for (const provider of providers) validateStdioProfile(profiles[provider], provider);

  phase = "required worktree or local smoke dependencies unavailable, or local Next .env files present";
  assert.ok(lstatSync("node_modules/next/dist/bin/next").isFile());
  assert.ok(!readdirSync(".").some((name) => name === ".env" || name.startsWith(".env.")));
  const { createCoordinationFixture } = await import("./fixtures/coordination.mjs");
  const { createClaudeStdioDriver } = await import("../packages/align-agent/src/supervision/coordination/drivers/claude-stdio.ts");
  const { createCodexStdioDriver } = await import("../packages/align-agent/src/supervision/coordination/drivers/codex-stdio.ts");
  const { BridgeJournal } = await import("../packages/align-agent/src/supervision/coordination/journal.ts");
  const { BridgeRunner } = await import("../packages/align-agent/src/supervision/coordination/runner.ts");
  const { createGeneratedFixtureRepository } = await import("../packages/align-agent/src/supervision/coordination/worktree.ts");
  const claudeStarts = [];
  const claudeDriver = createClaudeStdioDriver({ profile: profiles.claude });
  const claude = {
    kind: claudeDriver.kind,
    start(context) {
      // Never exported; observation is paired with the runner's durable positive ACK.
      const { dev, ino } = lstatSync(context.worktreePath, { bigint: true });
      claudeStarts.push({ ...idsOf(context), cwd: context.worktreePath, dev, ino, resumed: context.resumeSessionId });
      return claudeDriver.start(context);
    },
  };
  const codex = createCodexStdioDriver({ profile: profiles.codex });

  phase = "loopback fixture setup failed";
  fixture = await createCoordinationFixture();
  const data = realpathSync(fixture.data);
  const { start, post, signup, pair, connect, rest, callOk, key } = fixture;
  const checked = (response, status = 200) => {
    assert.equal(response.status, status);
    return response.json;
  };
  const makeRepo = (name) => createGeneratedFixtureRepository(path.join(data, `repo-${name}`), `repo_${randomBytes(16).toString("hex")}`);
  const inspect = (requester, { taskId }) => callOk(requester, "inspect", { taskId });
  const delegate = (requester, grant) => callOk(requester, "delegate", { grantId: grant.grantId, idempotencyKey: key() });

  async function lane(name, owner, member, fixtureKind, live) {
    const { id: workspaceId } = checked(await post("/api/v2/workspaces", { name: `Pilot sample ${name}` }, owner), 201);
    const { token: invite } = checked(await post(`/api/v2/workspaces/${workspaceId}/invites`, { email: member.email, role: "member" }, owner), 201);
    checked(await post(`/api/v2/invites/${invite}/accept`, {}, member));
    const device = await pair(owner, workspaceId);
    const requester = await connect(member, workspaceId);
    const generated = makeRepo(name);
    const repository = live ? generated : { ...generated, checkoutPolicy: "no_checkout" };
    const { repoId, baseSha } = repository;
    const { workstreamId } = checked(await rest("register", { workspaceId, adapterId: device.adapterId, repoId, baseSha, fixtureKind }, owner));
    const scopes = ["discover", "delegate", ...(name === "claude" ? ["review"] : []), ...(fixtureKind === "wait_for_stop" ? ["stop"] : [])];
    const grant = checked(await rest("grant", { workstreamId, oauthGrantId: requester.oauthGrantId, scopes, ttlSeconds: 600 }, owner));
    const approval = (task) => task.grantId === grant.grantId ? { repository, grant, fixtures: [fixtureKind] } : undefined;
    const state = path.join(data, `bridge-${name}`);
    let journal, runner;
    const pending = [];
    function reopen() {
      journal?.close();
      journal = undefined;
      journal = new BridgeJournal(state);
      runner = new BridgeRunner({ journal, approval, ...(live ? { live } : {}) });
      assert.equal(runner.recover(), 0);
    }
    const close = async () => {
      runner?.cancel();
      await Promise.allSettled(pending);
      journal?.close();
    };
    adapters.push({ close });
    reopen();
    const postDevice = async (action, body) => checked(await rest(action, body, device));
    const poll = () => postDevice("poll", { workstreamId });
    function checkReceipt(receipt, identity, stage, after = 0) {
      assert.deepEqual({ taskId: receipt.taskId, attemptId: receipt.attemptId }, identity);
      assert.equal(receipt.adapterId, device.adapterId);
      assert.equal(receipt.stage, stage);
      assert.ok(Number.isSafeInteger(receipt.deliverySeq) && receipt.deliverySeq > after);
      return receipt.deliverySeq;
    }
    async function run(queued) {
      const { dispatch } = await poll();
      const identity = idsOf(queued);
      assert.deepEqual(idsOf(dispatch), identity);
      assert.equal(dispatch.task.workstreamId, grant.workstreamId);
      const q = checkReceipt(queued.receipt, identity, "queued");
      const deliverySeq = checkReceipt(dispatch.receipt, identity, "dispatched", q);
      const claim = runner.start(dispatch);
      assert.equal(claim.started, true);
      pending.push(claim.completion);
      void claim.completion.catch(() => {}); // Publication/cleanup explicitly observe it later.
      assert.equal(claim.record.delivery, "delivered");
      assert.equal(runner.start(dispatch).started, false);
      const receipt = (stage) => postDevice("receipt", { ...identity, deliverySeq, stage });
      const delivered = checkReceipt(await receipt("delivered"), identity, "delivered", deliverySeq);
      const until = Date.now() + 45_000;
      while (Date.now() < until) {
        const record = journal.get(identity.attemptId);
        if (record.delivery === "acknowledged") {
          checkReceipt(await receipt("acknowledged"), identity, "acknowledged", delivered);
          return { dispatch, completion: claim.completion };
        }
        if (record.state !== "active") {
          const [entry] = journal.pending(Date.now());
          assert.deepEqual(entry?.result, { ...identity, status: "failed" });
          checkReceipt(await receipt("rejected"), identity, "rejected", delivered);
          assert.equal(journal.accept(entry.deliveryKey, Date.now()), true);
          break;
        }
        await delay(10);
      }
      assert.fail("no positive owner ACK");
    }
    async function publish({ dispatch, completion }, status, stopCommandId) {
      // Wake on completion, but read only the reopened durable outbox for publication.
      await completion;
      reopen();
      const identity = idsOf(dispatch);
      assert.equal(runner.start(dispatch).started, false);
      const now = Date.now();
      const entries = journal.pending(now);
      assert.equal(entries.length, 1);
      const [entry] = entries;
      assert.equal(entry.deliveryKey, `result:${identity.attemptId}`);
      assert.deepEqual(entry.result, { ...identity, status, ...(stopCommandId ? { stopCommandId } : {}) });
      assert.deepEqual(await postDevice("result", entry.result), entry.result);
      assert.equal(journal.accept(entry.deliveryKey, now), true);
      reopen();
      assert.deepEqual(journal.pending(Date.now()), []);
      return journal.get(identity.attemptId);
    }
    async function stopped({ dispatch }, fixed) {
      const identity = idsOf(dispatch);
      assert.equal(journal.get(identity.attemptId).state, "active"); // Fast completion is a failed smoke, not STOP evidence.
      const { command: requested } = await callOk(requester, "stop", { ...identity, idempotencyKey: key() });
      assert.equal(requested.state, "requested");
      const { control } = await poll();
      assert.equal(control.commandId, requested.commandId);
      assert.equal(control.state, "dispatched");
      assert.deepEqual({ taskId: control.taskId, attemptId: control.attemptId }, identity);
      const terminal = await runner.stop(control);
      const state = fixed ? "confirmed" : "unconfirmed";
      assert.equal(terminal.state, state);
      const history = journal.controlHistory(control);
      const states = history.map((e) => e.state);
      if (fixed) assert.deepEqual(states, ["dispatched", "interrupt_sent", "process_reaped", "confirmed"]);
      else assert.deepEqual(states, ["dispatched", "interrupt_sent", ...(states.includes("process_reaped") ? ["process_reaped"] : []), "unconfirmed"]);
      if (fixed) assert.equal(terminal.evidence.scope, "owned_fixture_child");
      else assert.equal(terminal.evidence.reason, "scope_unknown");
      for (const e of history.slice(1)) {
        const report = {
          ...identity, commandId: control.commandId, state: e.state,
          ...(e.state === "confirmed" ? { scope: e.evidence.scope } : {}),
          ...(e.state === "unconfirmed" ? { reason: e.evidence.reason } : {}),
        };
        const recorded = await postDevice("control-progress", report);
        assert.equal(recorded.commandId, control.commandId);
        assert.equal(recorded.state, e.state);
      }
      return terminal;
    }
    const denyExport = async () => {
      assert.equal(checked(await rest("export", {}, device), 403).error, "transfer_disabled");
    };
    return { requester, grant, workstreamId, deviceId: device.adapterId, poll, run, publish, stopped, denyExport };
  }

  // Standalone origin turn, not a synthetic MCP call pretending to be a model. Only
  // a single closed, successful model decision can invoke its preselected local grant.
  async function modelHandoff(makeDriver, provider, purpose, decision, destination) {
    const repository = makeRepo(`origin-${provider}`);
    const observed = [];
    const driver = makeDriver({ profile: profiles[provider], purpose, onDecision: (value) => observed.push(value) });
    const taskId = `local_task_${key()}`, attemptId = `local_attempt_${key()}`;
    const createdAt = Date.now();
    const task = {
      taskId, workstreamId: "local_sample", grantId: "local_sample", requesterPrincipal: "local_sample", ownerPrincipal: "local_sample",
      adapterId: "local_sample", repoId: repository.repoId, baseSha: repository.baseSha, fixtureKind: provider === "codex" ? "docs_typo" : "unit_test",
      activeAttemptId: attemptId, status: "running", createdAt, expiresAt: createdAt + 60_000,
    };
    const attempt = { taskId, attemptId, attemptNumber: 1, idempotencyKey: key(), status: "running", createdAt };
    const abort = new AbortController();
    let handle;
    try {
      handle = await driver.start({ task, attempt, worktreePath: repository.root, signal: abort.signal });
      const [, result] = await Promise.all([handle.acknowledged, handle.result]);
      assert.equal(result.status, "completed");
      // `retain_local`, absent, ambiguous, unexpected or wrong direction: no delegation.
      assert.deepEqual(observed, [decision]);
    } finally {
      abort.abort();
      if (handle) await Promise.allSettled([handle.acknowledged, handle.result]);
    }
    return delegate(destination.requester, destination.grant);
  }

  phase = "loopback identity, authorization or metadata boundary setup failed";
  await start(true);
  const alice = await signup("alice"), bob = await signup("bob");
  const claudeLane = await lane("claude", alice, bob, "docs_typo", { driver: claude, accountId: profiles.claude.accountId });
  const codexLane = await lane("codex", bob, alice, "unit_test", { driver: codex, accountId: profiles.codex.accountId });
  const stopLane = await lane("codex-stop", bob, alice, "wait_for_stop", { driver: codex, accountId: profiles.codex.accountId });
  const fixedLane = await lane("fixed", bob, alice, "wait_for_stop");
  assert.notEqual(claudeLane.workstreamId, codexLane.workstreamId);
  assert.notEqual(claudeLane.deviceId, codexLane.deviceId);
  await claudeLane.denyExport();

  phase = "script-triggered fixed-child STOP did not establish exact child exit";
  const fixed = await fixedLane.run(await delegate(fixedLane.requester, fixedLane.grant));
  const confirmed = await fixedLane.stopped(fixed, true);
  await fixedLane.publish(fixed, "stopped", confirmed.commandId);
  const fixedEvidence = await inspect(fixedLane.requester, idsOf(fixed.dispatch));
  assert.equal(fixedEvidence.task.status, "stopped");
  assert.equal(fixedEvidence.control.evidence.scope, "owned_fixture_child");
  console.log("PASS script-triggered fixed fixture STOP: owned_fixture_child only");

  phase = "Codex-to-Claude model decision or metadata delivery did not complete";
  const forwardQueued = await modelHandoff(createCodexStdioDriver, "codex", "request_claude", "delegate_claude", claudeLane);
  assert.equal((await codexLane.poll()).dispatch, null);
  const forward = await claudeLane.run(forwardQueued);
  const first = await claudeLane.publish(forward, "completed");
  assert.equal((await inspect(claudeLane.requester, idsOf(forward.dispatch))).task.status, "awaiting_review");
  assert.ok(first.acknowledgment?.harnessSessionId);
  assert.equal(claudeStarts.length, 1);
  assert.equal(claudeStarts[0].resumed, undefined);
  console.log("PASS Codex model chose Claude; fixed localhost grant and durable metadata-only result");

  phase = "Claude-to-Codex model decision or metadata delivery did not complete";
  const reverseQueued = await modelHandoff(createClaudeStdioDriver, "claude", "request_codex", "delegate_codex", codexLane);
  assert.equal((await claudeLane.poll()).dispatch, null);
  const reverse = await codexLane.run(reverseQueued);
  await codexLane.publish(reverse, "completed");
  assert.equal((await inspect(codexLane.requester, idsOf(reverse.dispatch))).task.status, "awaiting_review");
  console.log("PASS Claude model chose Codex; fixed localhost grant and durable metadata-only result");

  phase = "script-triggered Claude review did not prove owned same-session continuation";
  const firstIds = idsOf(forward.dispatch);
  const { revision } = await callOk(claudeLane.requester, "review", { ...firstIds, verdict: "changes_requested", idempotencyKey: key() });
  assert.equal(revision.task.taskId, firstIds.taskId);
  assert.notEqual(revision.attempt.attemptId, firstIds.attemptId);
  assert.equal(revision.attempt.parentAttemptId, firstIds.attemptId);
  assert.equal(revision.attempt.attemptNumber, 2);
  const second = await claudeLane.run(revision);
  const continuation = await claudeLane.publish(second, "completed");
  assert.equal(claudeStarts.length, 2);
  assert.deepEqual(idsOf(second.dispatch), { taskId: claudeStarts[1].taskId, attemptId: claudeStarts[1].attemptId });
  assert.equal(claudeStarts[1].cwd, claudeStarts[0].cwd);
  assert.equal(claudeStarts[1].dev, claudeStarts[0].dev);
  assert.equal(claudeStarts[1].ino, claudeStarts[0].ino);
  assert.equal(claudeStarts[1].resumed, first.acknowledgment.harnessSessionId);
  assert.equal(continuation.acknowledgment?.harnessSessionId, first.acknowledgment.harnessSessionId);
  assert.equal((await inspect(claudeLane.requester, idsOf(second.dispatch))).task.status, "awaiting_review");
  console.log("PASS script-triggered review: stable task and parent-linked Claude attempt 2, same cwd, account binding and protocol session");

  phase = "script-triggered live Codex STOP not demonstrated (an owned interrupt may race with completion)";
  const live = await stopLane.run(await delegate(stopLane.requester, stopLane.grant));
  const unconfirmed = await stopLane.stopped(live, false);
  await stopLane.publish(live, "failed");
  const evidence = await inspect(stopLane.requester, idsOf(live.dispatch));
  assert.equal(evidence.control.commandId, unconfirmed.commandId);
  assert.equal(evidence.control.state, "unconfirmed");
  assert.equal(evidence.task.status, "failed");
  console.log("PASS script-triggered live Codex STOP: interrupt sent, scope unconfirmed, no stopped result");
} catch {
  phaseError(phase);
  process.exitCode = 1;
} finally {
  const closed = await Promise.allSettled(adapters.map((adapter) => adapter.close()));
  try {
    assert.ok(closed.every((outcome) => outcome.status === "fulfilled"));
  } catch {
    phaseError("local journal cleanup failed");
    process.exitCode = 1;
  } finally {
    try { await fixture?.cleanup(); }
    catch { phaseError("loopback cleanup failed"); process.exitCode = 1; }
  }
}

function idsOf({ task, attempt }) {
  return { taskId: task.taskId, attemptId: attempt.attemptId };
}
