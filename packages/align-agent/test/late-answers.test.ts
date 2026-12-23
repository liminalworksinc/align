// Several processes read the server side by side (a hook's pass, a read of the plan, a command), so an answer can arrive
// after the answer to a later request: it is dropped instead of putting an older state back (goals.ts storeAnswer). The
// same for a refresh whose process was paused while another one took over (api.ts refreshIfNeeded).
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, describe, test } from "node:test";
import { loadCredentials, loadPendingRevokes, refreshIfNeeded, resetServerTrouble, revokePending, saveCredentials, serverTrouble } from "../src/api.ts";
import type { Ctx } from "../src/context.ts";
import { loadFeed, loadMe, refreshFeed, refreshMe, storeAnswer } from "../src/goals.ts";
import { renderHot } from "../src/hot.ts";
import { readJson } from "../src/shared/fsx.ts";
import { layout } from "../src/shared/layout.ts";
import type { HotState } from "../src/shared/types.ts";
import { FakeServer } from "./fake-server.ts";
import { ctxFor, makeEnv, runCli, SHARE_GOAL, shareSession, waitFor, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

/** A signed-in machine, seen by two processes at once (two contexts on one home). */
async function world(): Promise<{ fake: FakeServer; t: TestEnv; a: Ctx; b: Ctx }> {
  const fake = new FakeServer();
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10" });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  const [a, b] = [ctxFor(t), ctxFor(t)];
  cleanups.push(() => a.db.close());
  cleanups.push(() => b.db.close());
  return { fake, t, a, b };
}

/** The next answer to `path` is worked out at once and arrives only after `open()`. */
function lateAnswer(fake: FakeServer, path: string): { open: () => void; worked: Promise<number> } {
  let open = () => {};
  let worked = (_: number) => {};
  const gate = new Promise<void>((r) => (open = r));
  const done = new Promise<number>((r) => (worked = r));
  let left = 1;
  fake.beforeReply = async (_method, p, status) => {
    if (p !== path || left-- <= 0) return;
    // Which request is the later one is told by the millisecond it was made in.
    await new Promise((r) => setTimeout(r, 3));
    worked(status);
    await gate;
  };
  return { open, worked: done };
}

const version = (t: TestEnv) => loadFeed(t.home, "ws_acme")?.goals.find((g) => g.id === "g_ship")?.version;

describe("an answer that arrives after the answer to a later request", () => {
  test("goals: a version that already got here stays, whether the older answer is a full one or says nothing changed", async () => {
    const { fake, t, a, b } = await world();
    const path = "/api/v2/workspaces/ws_acme/goals";
    fs.rmSync(layout.feed(t.home, "ws_acme"), { force: true });
    for (const kind of ["full", "unchanged"] as const) {
      if (kind === "unchanged") await refreshFeed(a, "ws_acme");
      const before = version(t);
      const late = lateAnswer(fake, path);
      const slow = refreshFeed(a, "ws_acme");
      assert.equal(await late.worked, kind === "full" ? 200 : 304);
      const next = fake.bumpGoal("ws_acme", "g_ship", { title: `Ship, ${kind}` }).version;
      assert.notEqual(next, before);
      assert.equal((await refreshFeed(b, "ws_acme")).changed, true);
      assert.equal(version(t), next, `${kind}: the later request brought the new version`);
      late.open();
      const r = await slow;
      assert.equal(version(t), next, `${kind}: the older answer did not put the earlier version back`);
      assert.deepEqual([r.changed, r.feed?.goals.find((g) => g.id === "g_ship")?.version], [false, next], "and its reader gets what is on the machine");
    }
  });

  test("goals: a session shared from the goals as they were before that answer gets the new version from the next read, though nothing changed since", async () => {
    const { fake, t, a } = await world();
    await refreshFeed(a, "ws_acme");
    const first = version(t)!;
    const next = fake.bumpGoal("ws_acme", "g_ship", { title: "Ship to EU customers" }).version;
    await refreshFeed(a, "ws_acme");
    // Another process had read the goals before that, and makes its share only now, with a goal to move to waiting too.
    const lid = shareSession(a, "claude-code", "late-share", { ...SHARE_GOAL, version: first });
    a.db.prepare("UPDATE shares SET workspace_id='ws_acme' WHERE local_id=?").run(lid);
    a.db.prepare("INSERT INTO pending_bindings(local_id, id, goal_id, goal_json, cause, directive_id, origin, created_at) VALUES(?,'pb_1','g_ship',?,'manual',NULL,NULL,?)").run(lid, JSON.stringify({ ...SHARE_GOAL, version: first }), new Date().toISOString());
    const hot = () => readJson<HotState>(layout.hot(t.home, lid));
    assert.equal(hot()?.goal?.version, first);
    const read = await refreshFeed(a, "ws_acme");
    assert.equal(read.changed, false);
    assert.equal(fake.log.at(-1)?.status, 304);
    assert.deepEqual([hot()?.goal?.version, hot()?.goal?.title, hot()?.pending_binding?.goal?.version], [next, "Ship to EU customers", next]);
  });

  test("workspaces: a session just shared in a workspace this machine was given meanwhile is not ended by an older list without it", async () => {
    const { fake, t, a, b } = await world();
    const late = lateAnswer(fake, "/api/v2/me");
    const slow = refreshMe(a);
    assert.equal(await late.worked, 200);
    fake.workspaces = [...fake.workspaces, { id: "ws_1", name: "Second", role: "member", teams: [] }];
    await refreshMe(b);
    const lid = shareSession(b, "claude-code", "just-shared");
    late.open();
    assert.deepEqual((await slow).workspaces.map((w) => w.id), ["ws_acme", "ws_1"]);
    assert.deepEqual(loadMe(t.home)?.workspaces.map((w) => w.id), ["ws_acme", "ws_1"]);
    assert.equal((b.db.prepare("SELECT state FROM shares WHERE local_id=?").get(lid) as { state: string }).state, "shared");
  });

  test("workspaces: an answer that arrives after this machine signed out does not say it is signed in", async () => {
    const { fake, t, a } = await world();
    const late = lateAnswer(fake, "/api/v2/me");
    const slow = refreshMe(a);
    await late.worked;
    const c = loadCredentials(t.home)!;
    saveCredentials(t.home, { ...c, access_token: null, refresh_token: null, signed_out: true });
    fs.writeFileSync(layout.me(t.home), JSON.stringify({ ...loadMe(t.home), signed_out: true }));
    late.open();
    await assert.rejects(slow, /pairing changed/);
    assert.equal(loadMe(t.home)?.signed_out, true);
  });

  test("a time ahead of the clock (the clock was set back) does not keep later answers out", async () => {
    const { t, a } = await world();
    const file = `${t.home}/probe.json`;
    fs.writeFileSync(file, JSON.stringify({ n: 1, asked_at: Date.now() + 3_600_000 }));
    assert.equal(storeAnswer<{ n: number; asked_at?: number }>(a, file, Date.now(), () => ({ n: 2 })).stored, true);
    assert.equal(readJson<{ n: number }>(file)?.n, 2);
  });
});

describe("an answer that says it worked and lacks what was asked for", () => {
  /** What stands in for the next answers to `path`: without its list, with the real ETag; or cut off half way. */
  const spoil = (fake: FakeServer, path: string, how: "no list" | "cut off") => {
    if (how === "cut off") [fake.loseAnswers, fake.lostAs] = [(_m, p) => p === path, "half"];
    else fake.beforeReply = async (_m, p, _s, body) => void (p === path && (delete body.goals, delete body.workspaces));
    return () => ([fake.loseAnswers, fake.beforeReply] = [null, undefined]);
  };

  test("goals: the ones on this machine stay, and the next read brings the new version", async () => {
    const { fake, t, a } = await world();
    for (const how of ["no list", "cut off"] as const) {
      await refreshFeed(a, "ws_acme");
      const before = loadFeed(t.home, "ws_acme");
      const next = fake.bumpGoal("ws_acme", "g_ship", { title: `Ship, ${how}` }).version;
      const heal = spoil(fake, "/api/v2/workspaces/ws_acme/goals", how);
      resetServerTrouble();
      await assert.rejects(refreshFeed(a, "ws_acme"), /answer about the workspace's goals could not be read/, how);
      if (how === "cut off") assert.match(serverTrouble() ?? "", /^the answer of the Align server at \S+ could not be read$/, "and `align sync` says so");
      assert.deepEqual(loadFeed(t.home, "ws_acme"), before, how);
      heal();
      await refreshFeed(a, "ws_acme");
      assert.equal(version(t), next, how);
    }
  });

  test("workspaces: none is taken for lost, and no share ends", async () => {
    const { fake, t, a } = await world();
    fake.workspaces = [...fake.workspaces, { id: "ws_1", name: "Second", role: "member", teams: [] }];
    const before = await refreshMe(a);
    const lid = shareSession(a, "claude-code", "kept");
    for (const how of ["no list", "cut off"] as const) {
      const heal = spoil(fake, "/api/v2/me", how);
      await assert.rejects(refreshMe(a), /answer about your workspaces could not be read/, how);
      heal();
    }
    assert.deepEqual(loadMe(t.home), before);
    assert.equal((a.db.prepare("SELECT state FROM shares WHERE local_id=?").get(lid) as { state: string }).state, "shared");
  });
});

test("a changed goal: only the sessions it concerns get their file written again; one unchanged for an hour does too, since its time says it is in use", async () => {
  const { fake, t, a } = await world();
  await refreshFeed(a, "ws_acme");
  const goals = loadFeed(t.home, "ws_acme")!.goals;
  const file = (id: string) => {
    const g = goals.find((x) => x.id === id)!;
    const lid = shareSession(a, "claude-code", `on-${id}`, { ...SHARE_GOAL, id, title: g.title, version: g.version });
    a.db.prepare("UPDATE shares SET workspace_id='ws_acme' WHERE local_id=?").run(lid);
    renderHot(a, lid);
    return layout.hot(t.home, lid);
  };
  const [ship, perf] = [file("g_ship"), file("g_perf")];
  const written = (f: string) => fs.statSync(f).ino;
  const change = async (title: string) => {
    const before = [ship, perf].map(written);
    const v = fake.bumpGoal("ws_acme", "g_ship", { title }).version;
    await refreshFeed(a, "ws_acme");
    assert.equal(readJson<HotState>(ship)?.goal?.version, v);
    return [ship, perf].map((f, i) => written(f) !== before[i]);
  };
  assert.deepEqual(await change("Ship to EU customers"), [true, false]);
  fs.writeFileSync(perf, JSON.stringify({ ...readJson<HotState>(perf), updated_at: new Date(Date.now() - 3_700_000).toISOString() }));
  assert.deepEqual(await change("Ship to all customers"), [true, true]);
  assert.ok(Date.now() - Date.parse(readJson<HotState>(perf)!.updated_at) < 60_000);
});

describe("a refresh paused while another process took its lock over (a laptop asleep)", () => {
  /** What the other process saved: a newer pair. */
  const takeOver = (t: TestEnv) => {
    const c = loadCredentials(t.home)!;
    saveCredentials(t.home, { ...c, access_token: "alnd_other", access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), refresh_token: "alnr_other" });
  };

  test("its answer does not replace the newer tokens, and a refusal does not sign the machine out", async () => {
    for (const refused of [false, true]) {
      const { fake, t, a } = await world();
      let open = () => {};
      fake.holdRefresh = { phase: refused ? "request" : "answer", release: new Promise<void>((r) => (open = r)) };
      const slow = refreshIfNeeded(a, true);
      await waitFor(() => fake.log.some((l) => l.path === "/api/v2/device/refresh"));
      takeOver(t);
      if (refused) for (const d of fake.devices.values()) d.revoked = true;
      open();
      assert.equal((await slow).refresh_token, "alnr_other", "it goes on with the tokens on disk");
      const now = loadCredentials(t.home)!;
      assert.deepEqual([now.refresh_token, !!now.signed_out], ["alnr_other", false]);
    }
  });

  test("with no answer it does not send the old token again: the server would take that for a copy", async () => {
    const { fake, t, a } = await world();
    let open = () => {};
    fake.holdCalls = { match: (_m, p) => p === "/api/v2/device/refresh", release: new Promise<void>((r) => (open = r)), left: 1, drop: true };
    const slow = refreshIfNeeded(a, true);
    await waitFor(() => fake.log.some((l) => l.path === "/api/v2/device/refresh"));
    takeOver(t);
    open();
    assert.equal((await slow).refresh_token, "alnr_other");
    assert.equal(fake.log.filter((l) => l.path === "/api/v2/device/refresh").length, 1);
    assert.ok([...fake.devices.values()].every((d) => !d.revoked));
  });
});

test("a refresh whose answers were all lost: nothing signs the machine out, a later one renews its sign-in, and the token it replaced is then no use to anyone", async () => {
  const { fake, t, a } = await world();
  const old = loadCredentials(t.home)!.refresh_token;
  fake.loseAnswers = (_m, p) => p === "/api/v2/device/refresh";
  for (let pass = 0; pass < 2; pass++) await assert.rejects(refreshIfNeeded(a, true), (e: Error) => e.constructor.name === "NetworkError");
  assert.ok(fake.refreshes >= 4, "the server renewed it each time and its answers never arrived");
  assert.deepEqual([loadCredentials(t.home)!.refresh_token, !!loadCredentials(t.home)!.signed_out], [old, false]);
  fake.loseAnswers = null;
  const now = await refreshIfNeeded(a, true);
  assert.notEqual(now.refresh_token, old);
  await refreshMe(a);
  assert.ok([...fake.devices.values()].every((d) => !d.revoked));
  saveCredentials(t.home, { ...now, refresh_token: old });
  await assert.rejects(refreshIfNeeded(a, true), /signed out|revoked|refresh/i);
  assert.equal(loadCredentials(t.home)!.signed_out, true, "a copy of the old token, once the new one is in use");
});

test("signed out while the server was out of reach: the device is revoked later, and an answer lost on the way there does not count as done", async () => {
  for (const lostAs of ["nothing", "half", "502"] as const) {
    const { fake, t, a } = await world();
    fake.setOffline(true);
    assert.equal((await runCli(t, ["logout"])).code, 0);
    fake.setOffline(false);
    const [left] = loadPendingRevokes(t.home);
    // Its access token has run out meanwhile, so the revoke needs a new one first.
    fs.writeFileSync(layout.pendingRevoke(t.home), JSON.stringify({ v: 2, devices: [{ ...left, access_token: null }] }));
    Object.assign(fake, { lostAs, loseAnswers: (_m: string, p: string) => p === "/api/v2/device/refresh" });
    assert.equal((await revokePending(a)).pending.length, 1, lostAs);
    assert.deepEqual([[...fake.devices.values()].map((d) => d.revoked), loadPendingRevokes(t.home).length], [[false], 1], "still paired there, so still to do here");
    fake.loseAnswers = null;
    assert.equal((await revokePending(a)).revoked.length, 1, lostAs);
    assert.deepEqual([[...fake.devices.values()].map((d) => d.revoked), loadPendingRevokes(t.home).length], [[true], 0]);
  }
});
