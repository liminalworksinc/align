import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalV3StopController, observeDelegatedCgroupEmpty } from "../../src/supervision/coordination/local-v3-stop.ts";
import { ownedFixtureDriver, trackOwnedLiveExit } from "../../src/supervision/coordination/reaper.ts";
import type { HarnessHandle, Task } from "../../src/supervision/coordination/types.ts";

const handle = (interrupt: HarnessHandle["interrupt"] = async () => "sent"): HarnessHandle => ({
  acknowledged: Promise.resolve({ model: { kind: "unknown" } }),
  result: Promise.resolve({ status: "interrupted" }), interrupt,
});

test("owned STOP separates protocol interruption, process exit and scope containment", async () => {
  const owner = createLocalV3StopController();
  const protocolOnly = await owner.own(handle(), () => true).stop(500);
  assert.equal(protocolOnly.protocol, "sent");
  assert.equal(protocolOnly.exit_observed, false);
  assert.equal(protocolOnly.containment.status, "unconfirmed");
  const child = handle();
  trackOwnedLiveExit(child, Promise.resolve(true));
  const reaped = await owner.own(child, () => true).stop(500);
  assert.equal(reaped.protocol, "sent");
  assert.equal(reaped.exit_observed, true);
  assert.equal(reaped.containment.status, "unconfirmed");
});

test("known fixed no-descendant fixture may confirm only its exact owned child", async () => {
  const abort = new AbortController();
  const child = await ownedFixtureDriver.start({ task: { fixtureKind: "wait_for_stop" } as Task,
    worktreePath: process.cwd(), signal: abort.signal } as Parameters<typeof ownedFixtureDriver.start>[0]);
  try {
    await child.acknowledged;
    const observed = await createLocalV3StopController().own(child, () => !abort.signal.aborted).stop(1000);
    assert.equal(observed.protocol, "sent");
    assert.equal(observed.exit_observed, true);
    assert.equal(observed.containment.status, "confirmed");
    if (observed.containment.status === "confirmed") assert.equal(observed.containment.scope, "owned_fixture_child");
  } finally { abort.abort(); await child.result; }
});

test("STOP never calls interrupt for stale owner, never confirms revived identity, and bounds missing reply", async () => {
  let current = true;
  let interrupts = 0;
  const child = handle(async () => { interrupts++; current = false; return "sent"; });
  const owner = createLocalV3StopController();
  const stop = owner.own(child, () => current).stop;
  assert.throws(() => owner.own(child, () => true), /owned STOP scope/);
  current = false;
  assert.equal((await stop(500)).protocol, "not_attempted");
  assert.equal(interrupts, 0);
  current = true;
  const changed = await stop(500);
  assert.equal(changed.protocol, "sent");
  assert.equal(changed.exit_observed, false);
  if (changed.containment.status !== "unconfirmed") assert.fail("confirmed stale ownership");
  assert.equal(changed.containment.reason, "identity_lost");
  const timed = await owner.own(handle(() => new Promise(() => {})), () => true).stop(25);
  assert.equal(timed.protocol, "timeout");
  assert.equal(timed.containment.status, "unconfirmed");
});

test("Linux cgroup algorithm requires owned v2 evidence and verified empty state after kill", async () => {
  let reads = 0;
  let killed = 0;
  const evidence = await observeDelegatedCgroupEmpty({
    readOwnedEvents: () => `populated ${++reads < 3 ? 1 : 0}\nfrozen 0\n`,
    killIfStillOwned: () => { killed++; return true; },
  }, () => true, 500);
  assert.deepEqual(evidence, { empty: true });
  assert.equal(killed, 1);
  assert.equal(reads, 3);
  assert.deepEqual(await observeDelegatedCgroupEmpty({ readOwnedEvents: () => "populated 0\n",
    killIfStillOwned: () => assert.fail("already empty") }, () => true, 500), { empty: true });
  assert.deepEqual(await observeDelegatedCgroupEmpty({ readOwnedEvents: () => "populated 1\n",
    killIfStillOwned: () => true }, () => true, 30), { empty: false, reason: "timeout" });
});

test("Linux cgroup algorithm will not signal a replaced scope or certify malformed events", async () => {
  for (const raw of [null, "frozen 0\n", "populated 0\npopulated 1\n", "populated 0", "populated 4\n", "x".repeat(300)]) {
    assert.deepEqual(await observeDelegatedCgroupEmpty({ readOwnedEvents: () => raw,
      killIfStillOwned: () => assert.fail("unverified scope") }, () => true, 500),
    { empty: false, reason: raw === null ? "identity_lost" : "observation_failed" });
  }
  let current = true;
  assert.deepEqual(await observeDelegatedCgroupEmpty({ readOwnedEvents: () => { current = false; return "populated 1\n"; },
    killIfStillOwned: () => assert.fail("lost scope") }, () => current, 500), { empty: false, reason: "identity_lost" });
  assert.deepEqual(await observeDelegatedCgroupEmpty({ readOwnedEvents: () => "populated 1\n",
    killIfStillOwned: () => false }, () => true, 500), { empty: false, reason: "observation_failed" });
  if (process.platform !== "linux") {
    assert.throws(() => createLocalV3StopController().own(handle(), () => true,
      { readOwnedEvents: () => assert.fail("non-Linux read"), killIfStillOwned: () => assert.fail("non-Linux kill") }), /owned STOP scope/);
  }
});
