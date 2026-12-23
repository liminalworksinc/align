#!/usr/bin/env node
// Requests between two people with nothing stubbed between their computers: each person signs in with the real
// `align login`, each computer runs the agent's own relay client over HTTP, and the server is a production build on
// loopback with disposable identities and a disposable database.
//
// What stands in for a person: the approval key on each computer is the agent tests' software double, which answers
// its windows from a script. It proves the signed format end to end and nothing about a person at a Mac. No model is
// called and nothing leaves loopback.
//
// Run after `next build`:  node --test scripts/test-v3-live-relay-agents.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";

const AGENT = path.resolve("packages/align-agent");
// A synthetic value in the shape of a real secret, assembled at run time so no scanner mistakes this file for a leak.
const PLANTED_TOKEN = "ghp_" + "Zq3LmT8vXc1Rb7Nw5Kd9Py2Hs6Jf4Ga0UeWi";

test("requests between two people: real sign-in, the agent's own client, a production server", { timeout: 420_000 }, async (t) => {
  const fixture = await createCoordinationFixture({ production: true });
  const { start, post, request, expect, signup } = fixture;
  t.after(fixture.cleanup);
  const scratch = mkdtempSync(path.join(os.tmpdir(), "align-relay-agents-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const { makeStack, stopStacks, storedBlobs } = await import(`${AGENT}/test/supervision/v3-support/stack.ts`);
  const host = await import(`${AGENT}/src/supervision/v3/relay-host.ts`);
  const relay = await import(`${AGENT}/src/supervision/v3/relay.ts`);
  const runtime = await import(`${AGENT}/src/supervision/v3/runtime.ts`);
  const { listTransfers } = await import(`${AGENT}/src/supervision/v3/receipts.ts`);
  t.after(stopStacks);
  const pollers = [];
  t.after(async () => { for (const p of pollers) { p.stop(); await p.done; } });

  function read(query, ...args) {
    const d = new DatabaseSync(path.join(fixture.data, "v2", "align.sqlite"));
    try { return d.prepare(query).all(...args).map((r) => ({ ...r })); } finally { d.close(); }
  }
  const handoffs = () => read("SELECT id, state, payload, held, payload_bytes AS bytes, payload_digest AS digest FROM v3_handoffs ORDER BY seq");
  const account = (who) => read("SELECT opted_in, held FROM v3_relay_accounts WHERE user_id = ?", who.id)[0];

  await start(false, { relay: true, env: { ALIGN_SCHEMA_MAX: "40" } });
  assert.equal(read("PRAGMA user_version")[0].user_version, 40);
  const annUser = await signup("ann"), boUser = await signup("bo");
  const ws = expect(await post("/api/v2/workspaces", { name: "Relay" }, annUser), 201).id;
  const invite = expect(await post(`/api/v2/workspaces/${ws}/invites`, { email: boUser.email, role: "member" }, annUser), 201);
  expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, boUser), 200);

  /** `align login` in a home of its own, approved by its person in a browser session, as a person would. */
  async function signIn(who, name) {
    const home = mkdtempSync(path.join(scratch, "person-"));
    const alignHome = path.join(home, ".align");
    const env = { PATH: process.env.PATH, HOME: home, ALIGN_HOME: alignHome, ALIGN_SERVER: fixture.origin, ALIGN_NO_BROWSER: "1", ALIGN_NO_AUTOSTART: "1" };
    const login = spawn(process.execPath, [path.join(AGENT, "src/cli.ts"), "login", "--name", name], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    login.stdout.on("data", (d) => { out += d; });
    login.stderr.on("data", (d) => { err += d; });
    const done = new Promise((resolve) => login.on("close", resolve));
    let code = "";
    for (let i = 0; i < 300 && !code; i++) {
      code = /enter the code (\S+)/.exec(out)?.[1] ?? "";
      if (!code) await delay(100);
    }
    assert.ok(code, `align login printed no code: ${out} ${err}`);
    expect(await post("/api/v2/device/approve", { user_code: code, workspace_ids: [ws] }, who), 200);
    assert.equal(await done, 0, `${out} ${err}`);
    for (const file of ["credentials.json", "me.json", "device_key"]) assert.ok(existsSync(path.join(alignHome, file)), `${file} after sign-in`);
    return alignHome;
  }

  /** One person's computer: signed in, with a v3 runtime of its own and the relay client on the real wire. */
  async function computer(who, name) {
    const workspaceHome = await signIn(who, name);
    const s = await makeStack(scratch);
    const link = { workspaceHome };
    host.writeRelayLink(s.home, link);
    assert.deepEqual(host.pairing(workspaceHome).workspaces, [{ id: ws, name: "Relay" }]);
    const client = host.openPairedRelay(s.rt, link);
    assert.ok(client, "a signed-in computer has a relay");

    // What `align v3 on` does. The approval key is new to the account, so its owner confirms it in a browser.
    const asked = await relay.turnOn(client);
    assert.equal(asked.registered, false);
    const page = new URL(asked.url);
    assert.equal(page.origin, fixture.origin);
    assert.equal((await request("GET", page.pathname + page.search, undefined, who)).status, 200, "the confirmation page renders for its owner");
    expect(await post("/api/v2/v3/relay/approval-key/confirm", { code: asked.code }, who), 200);
    assert.deepEqual(await relay.ensureApprovalKey(client), { registered: true });
    assert.deepEqual(account(who), { opted_in: 1, held: 0 });
    assert.equal(s.helper.calls.length, 0, "turning requests on shows no person window");
    // No credential of the pairing was copied next to the approval key.
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(s.home, "relay.json"), "utf8"))), ["workspaceHome"]);
    return { s, relay: client, who, workspaceHome };
  }

  const ann = await computer(annUser, "Ann's Mac");
  const bo = await computer(boUser, "Bo's Mac");
  const ANN = { harness: "antigravity", session: "ann-1" };
  const BO = { harness: "claude-code", session: "bo-1" };
  const windows = (side) => side.s.helper.calls.length;

  await t.test("the first request: one window each, and the bytes reach the server only after both said yes", async () => {
    const sent = await relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message",
      body: `Can you look at the retry loop in sync.ts?\nThe token is ${PLANTED_TOKEN}.`, summary: "Retry loop question" });
    assert.equal(sent.first_use, true);
    assert.equal(sent.state, "pending_consent");
    assert.equal(sent.secrets_removed, 1);
    assert.equal(windows(ann), 1);
    assert.match(ann.s.helper.calls[0].statement, new RegExp(`^You may send requests to bo \\(${boUser.email.replace(".", "\\.")}\\) in the workspace Relay \\[${ws}\\]\\.`));
    let rows = handoffs();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].state, rows[0].payload], ["pending_consent", null], "the server holds a proposal with no text");
    assert.equal(listTransfers(ann.s.rt.db).length, 0, "nothing has left Ann's computer yet");

    // Bo's computer hears of it and shows Bo one window. The software double answers Always.
    assert.equal((await relay.pollOnce(bo.relay)).asked, 1);
    assert.equal(windows(bo), 1);
    assert.match(bo.s.helper.calls[0].statement, new RegExp(`^ann \\(${annUser.email.replace(".", "\\.")}\\) may send requests to this Mac from the workspace Relay \\[${ws}\\]\\.`));
    assert.equal(handoffs()[0].state, "accepted");
    assert.equal(handoffs()[0].payload, null, "accepted is not delivered: still no text on the server");

    // Ann's computer uploads the exact redacted bytes under the delivery grant.
    assert.equal((await relay.pollOnce(ann.relay)).uploaded, 1);
    rows = handoffs();
    assert.equal(rows[0].state, "deliverable");
    assert.ok(rows[0].payload.includes("[redacted]") && !rows[0].payload.includes(PLANTED_TOKEN), "the secret was removed before upload");
    assert.equal(Buffer.byteLength(rows[0].payload), rows[0].bytes);

    // Bo's computer takes it once, and the server keeps no copy.
    assert.equal((await relay.pollOnce(bo.relay)).claimed, 1);
    assert.deepEqual([handoffs()[0].state, handoffs()[0].payload], ["claimed", null]);
    const [given] = relay.pendingForSession(bo.relay, BO);
    assert.match(given.untrusted, /^<untrusted-text source="request from ann \([^)]+\)">Can you look at the retry loop in sync\.ts\?/);
    assert.equal(relay.pendingForSession(bo.relay, BO).length, 0, "a request is given to a session once");
    for (const text of [given.text, ...storedBlobs(ann.s.home), ...storedBlobs(bo.s.home), JSON.stringify(read("SELECT * FROM v3_handoffs"))]) {
      assert.ok(!text.includes(PLANTED_TOKEN), "the planted secret is nowhere");
    }
    assert.deepEqual(listTransfers(ann.s.rt.db).map((x) => [x.direction, x.outcome, x.redactions]), [["to_relay", "sent", 1]]);
    assert.equal(listTransfers(ann.s.rt.db)[0].sha256, rows[0].digest, "the record on Ann's computer names the bytes the server took");
    await relay.pollOnce(ann.relay);
    assert.match(relay.outbox(ann.relay)[0].note, /Delivered to their computer/);
  });

  await t.test("after both rules exist a request arrives within 10 seconds with no window, and a reply comes back", async (t) => {
    pollers.push(relay.startPoller(ann.relay, { waitSeconds: 2, idleMs: 100 }), relay.startPoller(bo.relay, { waitSeconds: 2, idleMs: 100 }));
    t.after(async () => { for (const p of pollers.splice(0)) { p.stop(); await p.done; } });
    const before = windows(ann) + windows(bo);
    const started = performance.now();
    const sent = await relay.send(ann.relay, { ...ANN, to: boUser.email, action: "review", body: "Please review the backoff change on my branch." });
    assert.equal(sent.first_use, false);
    let given = [];
    while (given.length === 0 && performance.now() - started < 10_000) {
      given = relay.pendingForSession(bo.relay, BO);
      if (given.length === 0) await delay(25);
    }
    const seconds = (performance.now() - started) / 1000;
    assert.equal(given.length, 1, "the request reached the other computer within 10 seconds");
    console.log(`# request visible on the other computer after ${seconds.toFixed(2)} s over real HTTP`);
    assert.match(given[0].text, /Please review the backoff change on my branch\./);
    assert.equal(windows(ann) + windows(bo), before, "zero windows on either side");

    // A reply is a request going the other way. Bo has not sent to Ann before, so each side gets its one window.
    const reply = await relay.send(bo.relay, { ...BO, replyTo: given[0].entry.request_id, action: "message", body: "Reviewed. The backoff cap looks right." });
    assert.equal(reply.first_use, true);
    let answer = [];
    const replied = performance.now();
    while (answer.length === 0 && performance.now() - replied < 15_000) {
      answer = relay.pendingForSession(ann.relay, ANN);
      if (answer.length === 0) await delay(25);
    }
    assert.equal(answer.length, 1, "the reply reached Ann's computer");
    assert.match(answer[0].text, /Reviewed\. The backoff cap looks right\./);
    assert.deepEqual([windows(ann), windows(bo)], [2, 2], "one window per person and direction, ever");
    assert.equal(handoffs().every((row) => row.payload === null), true, "the server holds no delivered text");
  });

  await t.test("pause holds this person's requests on the server, and resume lets new ones through", async () => {
    runtime.pause(ann.s.rt.cfg, { ...process.env, ALIGN_HOME: path.dirname(ann.s.home) });
    await relay.syncPause(ann.relay);
    assert.equal(account(annUser).held, 1);
    const count = handoffs().length;
    await assert.rejects(relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message", body: "While paused." }), (err) => err.code === "paused");
    assert.equal(handoffs().length, count, "nothing was proposed while paused");
    // The command asks the person in a window first (the agent's own tests cover that). This ends the pause it names.
    assert.equal(runtime.resume(ann.s.rt.cfg, runtime.pausedSince(ann.s.rt.cfg)), true);
    await relay.syncPause(ann.relay);
    assert.equal(account(annUser).held, 0);
    const sent = await relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message", body: "After resume." });
    assert.equal(sent.first_use, false);
    await relay.pollOnce(bo.relay);
    assert.match(relay.pendingForSession(bo.relay, BO)[0].text, /After resume\./);
  });

  await t.test("Allow once and a release are each signed about one request, and the server checks that request", async () => {
    // Both people forget each other, so every request needs a decision again.
    assert.equal(await relay.revokePerson(ann.relay, { workspace: ws, person: boUser.id }), 2);
    assert.equal(await relay.revokePerson(bo.relay, { workspace: ws, person: annUser.id }), 2);
    const standing = () => read("SELECT COUNT(*) AS n FROM v3_person_rules WHERE revoked_at IS NULL")[0].n;
    assert.equal(standing(), 0);
    const usedFor = () => read("SELECT used_for FROM v3_relay_decisions ORDER BY rowid").map((r) => r.used_for.split(":")[0]);
    const before = usedFor().length;
    const [annWindows, boWindows] = [windows(ann), windows(bo)];

    // Allow once to send. The signature names this request: the person, the kind, the bytes and the request id.
    ann.s.helper.script("once");
    const one = await relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message", body: "Once, for this one." });
    assert.equal(one.state, "pending_consent");
    assert.equal(windows(ann), annWindows + 1);
    // Bo was asked about Ann a moment ago, so no window appears by itself. He answers this request from his inbox.
    await relay.pollOnce(bo.relay);
    const waiting = relay.inbox(bo.relay).find((e) => e.state === "waiting");
    assert.ok(waiting, "the request waits for Bo");
    bo.s.helper.script("once");
    assert.equal((await relay.approve(bo.relay, waiting.request_id)).state, "accepted");
    assert.equal(windows(bo), boWindows + 1);
    await relay.pollOnce(ann.relay);
    await relay.pollOnce(bo.relay);
    assert.match(relay.pendingForSession(bo.relay, BO).at(-1).text, /Once, for this one\./);
    assert.equal(standing(), 0, "no standing rule came from Allow once");

    // A request held by Bo's pause is released by a decision signed about that request, and about releasing it.
    ann.s.helper.script("once");
    const two = await relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message", body: "Held, then released." });
    assert.equal(two.state, "pending_consent");
    runtime.pause(bo.s.rt.cfg, { ...process.env, ALIGN_HOME: path.dirname(bo.s.home) });
    await relay.syncPause(bo.relay);
    assert.equal(runtime.resume(bo.s.rt.cfg, runtime.pausedSince(bo.s.rt.cfg)), true);
    await relay.syncPause(bo.relay);
    await relay.pollOnce(bo.relay);
    const row = handoffs().at(-1);
    assert.deepEqual([row.state, row.held], ["pending_consent", 1], "resuming released nothing");
    const held = relay.inbox(bo.relay).find((e) => e.held);
    assert.ok(held, "Bo's inbox shows the held request");
    const released = await relay.approve(bo.relay, held.request_id);
    assert.equal(released.held, false);
    assert.deepEqual([...bo.s.helper.calls.at(-1).choices], ["once"]);
    assert.deepEqual([handoffs().at(-1).state, handoffs().at(-1).held], ["accepted", 0], "Bo's release of a waiting request is his answer to it");
    await relay.pollOnce(ann.relay);
    await relay.pollOnce(bo.relay);
    assert.match(relay.pendingForSession(bo.relay, BO).at(-1).text, /Held, then released\./);

    // The server used four decisions, each for the purpose and the request it was signed about.
    assert.deepEqual(usedFor().slice(before), ["send", "accept", "send", "release"]);
    assert.equal(standing(), 0);
  });

  await t.test("a person removed from the workspace receives nothing more, and turning requests off tells the server", async () => {
    assert.equal((await request("DELETE", `/api/v2/workspaces/${ws}/members/${boUser.id}`, undefined, annUser)).status, 204);
    const count = handoffs().length;
    await assert.rejects(relay.send(ann.relay, { ...ANN, to: boUser.email, action: "message", body: "After removal." }),
      (err) => typeof err.code === "string" && typeof err.next === "string");
    assert.equal(handoffs().length, count, "no request was created for a person who left");
    const taken = await relay.pollOnce(bo.relay).catch(() => ({ claimed: 0 }));
    assert.equal(taken.claimed, 0);

    await relay.turnOff(ann.relay);
    assert.equal(account(annUser).opted_in, 0);
  });

  await t.test("align ask: an outsider's yes uploads only what the sender approved in the window", async () => {
    const { cmdAsk } = await import(`${AGENT}/src/commands/ask.ts`);
    const cyUser = await signup("cy");
    const repo = mkdtempSync(path.join(scratch, "repo-"));
    writeFileSync(path.join(repo, "sync.ts"), `export const retries = 3;\nexport const token = "${PLANTED_TOKEN}";\n`);
    const ctx = { home: ann.workspaceHome, log: () => {} };
    const argv = [cyUser.email, "--workspace", ws, "--files", "sync.ts", "--cwd", repo, "Check the retry count"];
    const ask = () => cmdAsk(ctx, argv, { relay: ann.relay, writeOut: () => {} });
    const count = () => read("SELECT COUNT(*) AS n FROM v3_handoff_invites")[0].n;
    const blobs = storedBlobs(ann.s.home).length;

    ann.s.helper.script("cancel");
    const before = windows(ann);
    await assert.rejects(ask());
    assert.equal(windows(ann), before + 1);
    assert.equal(count(), 0, "no invite without the sender's yes");
    assert.equal(storedBlobs(ann.s.home).length, blobs, "and nothing kept to upload");

    const made = await ask();
    const shown = ann.s.helper.calls.at(-1);
    assert.deepEqual([...shown.choices], ["once"], "each invite is its own decision");
    assert.equal(shown.statement, `You may send requests to ${cyUser.email}, by invite link (accepting adds them to the workspace) in the workspace Relay [${ws}].\n` +
      "Kinds of request: review.\nA request may not create a draft branch.");
    assert.match(shown.detail, /Files in it \(1\): sync\.ts\./);
    assert.ok(shown.detail.includes("retries = 3") && !shown.detail.includes(PLANTED_TOKEN), "with the exact text that leaves");
    assert.equal(count(), 1);

    expect(await post(`/api/v2/v3/relay/handoff-invites/${made.token}`, { decision: "accept" }, cyUser), 200);
    assert.equal((await relay.pollOnce(ann.relay)).uploaded, 1);
    const row = handoffs().at(-1);
    assert.equal(row.state, "deliverable");
    assert.ok(row.payload.includes("retries = 3") && !row.payload.includes(PLANTED_TOKEN));
    assert.equal(windows(ann), before + 2, "the upload went out under that one approval");

    // A queued request with no approval of its own is withdrawn instead of uploaded.
    const dee = await signup("dee");
    argv[0] = dee.email;
    const old = await ask();
    ann.s.rt.db.prepare("UPDATE v3_relay_out SET rule_id = 'browser' WHERE id = ?").run(old.correlation_id);
    expect(await post(`/api/v2/v3/relay/handoff-invites/${old.token}`, { decision: "accept" }, dee), 200);
    assert.equal((await relay.pollOnce(ann.relay)).uploaded, 0);
    assert.deepEqual([handoffs().at(-1).state, handoffs().at(-1).payload], ["withdrawn", null]);
  });
});
