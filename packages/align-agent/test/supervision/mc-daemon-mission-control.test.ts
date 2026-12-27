// align-d with the Mission Control worker wired in (src/supervision/daemon.ts, PLAN PR 5 task 9): the worker starts
// only when it is given ports and a person turned Mission Control on, /health reports its counts and the state of the remote transport, the daemon's proof
// verifier also accepts this process's own remote proofs, close() ends the transports, and POST /remote/test is the
// one remote route. Slack is a fake (mc-support/fake-slack.ts). Every home, token, workspace, channel, user, key and
// held send in this file is SYNTHETIC (temporary folders under /tmp/align-mc-*); nothing connects to a host.
import "./mc-support/no-network.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonRemoteUrlRegistry, REMOTE_TEST_BUSY_TEXT, REMOTE_TEST_SPACING_MS, REMOTE_TEST_TOO_SOON_TEXT, startDaemon } from "../../src/supervision/daemon.ts";
import { getLaunch, recordLaunch } from "../../src/supervision/engine/launch.ts";
import { RemoteUrlRegistry } from "../../src/supervision/engine/remote-control.ts";
import { afkCommand, daemonPostJson } from "../../src/supervision/relay-afk-cli.ts";
import { openDbReadOnly } from "../../src/supervision/db/open.ts";
import { recordConfirmation, relaxWhat } from "../../src/supervision/engine/confirm.ts";
import { LOCK_MIRROR } from "../../src/supervision/engine/lock-mirror.ts";
import { guardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { passUntil, setMode } from "../../src/supervision/engine/modes.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../../src/supervision/engine/relax.ts";
import { writeSlackConfig, type SlackConfig } from "../../src/supervision/remote/config.ts";
import { slackFactory, slackTransport } from "../../src/supervision/remote/slack.ts";
import { TEST_RECEIVED_TEXT } from "../../src/supervision/remote/remote-text.ts";
import { consumeToken, newTokenKey, remoteProof } from "../../src/supervision/remote/tokens.ts";
import type { RemoteDecisionEvent, RemoteSet, RemoteTransportFactory } from "../../src/supervision/remote/transport.ts";
import { REMOTE_NOT_CONNECTED_TEXT, REMOTE_NOT_SET_UP_TEXT, REMOTE_TEST_POSTED_TEXT, type MissionControlHealth, type MissionControlPorts } from "../../src/supervision/workers/watchdog.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { enqueueNotification } from "../../src/supervision/engine/notify.ts";
import { missionCommand } from "../../src/supervision/mission-cli.ts";
import * as missionMode from "../../src/supervision/mission-mode.ts";
import { MISSION_OFF_TEXT, setMissionMode } from "../../src/supervision/mission-mode.ts";
import { addWatch } from "../../src/supervision/engine/watches.ts";
import { fakeCloud, fakeGithub, fakePorts } from "./mc-support/fake-ports.ts";
import { enableMissionAsPerson } from "./mc-support/mission-on.ts";
import { APP_TOKEN, APPROVER, BOT_TOKEN, CHANNEL, FIRST_TS, STRANGER, TEAM, fakeSlack, never, pressEnvelope, readCard, slackConfig, slackSummary, type FakeSlack } from "./mc-support/fake-slack.ts";
import { setUpSlackAsPerson } from "./mc-support/slack-setup.ts";
import { seedMission } from "./mc-support/fixtures.ts";

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };

interface Answer { status: number; body: any }

/** One request over the private socket, with the whole answer. */
function call(socketPath: string, method: string, p: string, headers: Record<string, string> = {}): Promise<Answer> {
  const data = method === "POST" ? "{}" : "";
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: p, headers: { ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** One GET over loopback TCP. */
function get(port: number, p: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: p }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
    }).on("error", reject);
  });
}

/** A temporary root under /tmp (the macOS sun_path limit), removed when the test ends. */
function tempRoot(t: { after(fn: () => unknown): void }): string {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A random source that never touches the system: call n of seed s gives the first bytes of sha256("synthetic:s:n"). */
function counterBytes(seed: number): (n: number) => Buffer {
  let calls = 0;
  return (n) => {
    calls += 1;
    return Buffer.from(createHash("sha256").update(`synthetic:${seed}:${calls}`).digest().subarray(0, n));
  };
}

/**
 * Slack set up for the supervision home `home` the way a person does it (the settings file names their approval, which
 * the align-d started next pins and accepts), and a remote factory over a fake Slack that reads that file and counts
 * how often align-d asked for the settings. Call it before startDaemon.
 */
async function slackPorts(home: string, slack: FakeSlack, over: Partial<MissionControlPorts> = {}): Promise<{ ports: MissionControlPorts; factoryCalls: () => number; cfg: SlackConfig }> {
  const cfg = await setUpSlackAsPerson(home);
  const read = slackFactory(slack.deps);
  let calls = 0;
  const remote: RemoteTransportFactory = (h) => {
    calls += 1;
    return read(h);
  };
  return { ports: fakePorts({ remote, ...over }), factoryCalls: () => calls, cfg };
}

const PRIVATE = { workers: false, privateSocket: true, wake: null, steering: true } as const;

test("with Mission Control ports, /health reports the worker and one Slack entry, and align-d's verifier accepts this boot's remote proofs", posixOnly, async (t) => {
  const root = tempRoot(t);
  const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, missionControl: fakePorts({ randomBytes: counterBytes(11) }), missionControlOn: () => true });
  const joined = d.ctx.verifier;
  try {
    assert.equal(guardVerifier(), joined, "the mission guard reads a retried send's approval with the same verifier");
    assert.notEqual(joined, d.ctx.lockWatch.verifier, "the lock watch keeps the pinned verifier alone");
    const health = (await call(d.socketPath!, "GET", "/health")).body;
    const mc = health.mission_control as MissionControlHealth;
    assert.ok(mc && typeof mc === "object");
    assert.equal(mc.watches_active, 0);
    assert.deepEqual(mc.remote, [{ kind: "slack", state: "off", last_connected_at: null, last_error: null, reconnects: 0 }]);
    assert.deepEqual([mc.github, mc.cloud, mc.desktop, mc.probes_in_flight], ["off", "off", false, 0]);
    assert.equal(d.ctx.missionControl!.health().remote[0].state, "off");

    // The key align-d made at this start, rebuilt here from the same synthetic bytes.
    const key = newTokenKey(counterBytes(11));
    const proofFor = (what: string, k = key) => remoteProof(k, { what, transport: "slack", actor_id: APPROVER, team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`, token_hash: "a".repeat(64), decided_at: Date.now() });
    const send = relaxWhat("action_approve", { action_id: "ea_0123456789ab", payload_sha256: "b".repeat(64) });
    const pass = relaxWhat("mission_pass", { mission_id: "ms_0123456789abcdef", until: Date.now() + 3_600_000 });
    assert.equal(d.ctx.verifier.covers(send, proofFor(send)), true);
    assert.equal(d.ctx.verifier.covers(pass, proofFor(pass)), true);
    assert.equal(d.ctx.verifier.covers(send, proofFor(pass)), false, "a proof stands only for what it names");
    assert.equal(d.ctx.verifier.covers(send, proofFor(send, newTokenKey(counterBytes(12)))), false, "another process's key proves nothing here");
    const removal = relaxWhat("boundary_remove", { boundary_id: "bd_synthetic_1" });
    assert.equal(d.ctx.verifier.covers(removal, proofFor(removal)), false, "a remote proof never removes a boundary");
    assert.ok(d.ctx.verifier.deviceId()?.includes(`remote:${key.id}`));
  } finally {
    await d.close();
  }
  assert.notEqual(guardVerifier(), joined, "close() takes the verifier of this process off the mission guard");
});

test("align-d's lock watch rewrites the lock mirror with align-d's verifier, so a Mission Pass granted from the remote stays listed", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const d = await startDaemon({ home, ...PRIVATE, missionControl: fakePorts({ randomBytes: counterBytes(11) }), missionControlOn: () => true });
  try {
    const db = d.ctx.db;
    const key = newTokenKey(counterBytes(11));
    const now = Date.now();
    const mission = String(seedMission(db, { created_at: now }).mission_id);
    setMode(db, { scope: "mission", target_id: mission, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now, "linux");
    // A press on a Mission Pass card, as remote/decisions.ts relaxWith records and spends it.
    const action: RelaxAction = { kind: "mission_pass", mission_id: mission, until: now + 3_600_000 };
    const req = relaxRequestFor(db, action, now);
    const proof = remoteProof(key, { what: req.what, transport: "slack", actor_id: APPROVER, team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`, token_hash: "a".repeat(64), decided_at: now });
    const confirmation_id = recordConfirmation(db, req, { method: proof.method, payload: proof.payload, signature: proof.signature, decided_at: now }, "human_remote", "slack", d.ctx.verifier, now);
    assert.equal(applyRelaxAction(db, home, d.ctx.verifier, action, { confirmation_id, actor: "human_remote", via: "slack" }, now).ok, true);
    assert.equal(passUntil(db, d.ctx.verifier, mission, now + 1_000), action.until);
    assert.equal(passUntil(db, d.ctx.lockWatch.verifier, mission, now + 1_000), null, "the pinned key alone does not accept it");
    const listed = (): string[] =>
      (JSON.parse(fs.readFileSync(path.join(home, LOCK_MIRROR), "utf8")) as { passes: { mission_id: string }[] }).passes.map((p) => p.mission_id);
    assert.deepEqual(listed(), [mission]);
    // A short lock ends, so the watch rewrites the mirror; the pass is still there.
    setMode(db, { scope: "session", target_id: "ses_synthetic_short", mode: "gated", allow_docs: false, protect_main: true, expires_at: now + 60_000, reason: null, set_by: "human_cli" }, now, "linux");
    d.ctx.lockWatch.reconcile(now + 1_000);
    const out = d.ctx.lockWatch.reconcile(now + 120_000);
    assert.equal(out.left.length, 1, "the short lock left, so the watch rewrote the mirror");
    assert.deepEqual(listed(), [mission], "the lock watch's rewrite still lists the pass");
  } finally {
    await d.close();
  }
});

test("without Mission Control ports nothing starts: /health says null, the verifier is the pinned one alone, and /remote/test does not exist", posixOnly, async (t) => {
  for (const missionControl of [undefined, false] as const) {
    const root = tempRoot(t);
    const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, ...(missionControl === undefined ? {} : { missionControl }) });
    try {
      const health = (await call(d.socketPath!, "GET", "/health")).body;
      assert.equal(health.ok, true);
      assert.equal(health.mission_control, null);
      assert.equal(d.ctx.missionControl, null);
      assert.equal(d.ctx.verifier, d.ctx.lockWatch.verifier, "no remote verifier is joined in");
      const key = newTokenKey(counterBytes(11));
      const send = relaxWhat("action_approve", { action_id: "ea_0123456789ab", payload_sha256: "b".repeat(64) });
      assert.equal(d.ctx.verifier.covers(send, remoteProof(key, { what: send, transport: "slack", actor_id: APPROVER, team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`, token_hash: "a".repeat(64), decided_at: Date.now() })), false);
      assert.equal((await call(d.socketPath!, "POST", "/remote/test")).status, 404);
      assert.equal(d.ctx.db.prepare("SELECT COUNT(*) AS n FROM remote_tokens").get()!.n, 0);
    } finally {
      await d.close();
    }
  }
});

test("a remote factory is asked once at start, its transport connects through align-d, and /health carries no token, id or path", posixOnly, async (t) => {
  const root = tempRoot(t);
  const slack = fakeSlack();
  const { ports, factoryCalls } = await slackPorts(path.join(root, "sup"), slack);
  const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, missionControl: ports, missionControlOn: () => true });
  try {
    assert.equal(factoryCalls(), 1);
    await slack.flush();
    assert.equal(slack.calls("apps.connections.open").length, 1);
    assert.equal((await call(d.socketPath!, "GET", "/health")).body.mission_control.remote[0].state, "connecting");
    slack.socket().hello();
    const res = await call(d.socketPath!, "GET", "/health");
    const remote = res.body.mission_control.remote;
    assert.deepEqual([remote.length, remote[0].kind, remote[0].state, remote[0].last_error, remote[0].reconnects], [1, "slack", "connected", null, 0]);
    const text = JSON.stringify(res.body.mission_control);
    for (const secret of [APP_TOKEN, BOT_TOKEN, "xapp-", "xoxb-", TEAM, CHANNEL, APPROVER, root, "ticket"]) assert.ok(!text.includes(secret), `${secret} in /health`);
    // First setup: the list of approvers went from nobody to one person, which is put in front of the person.
    const notices = d.ctx.db.prepare("SELECT title, channel, severity FROM notifications").all().map((r) => ({ ...r }));
    assert.deepEqual(notices, [{ title: "Slack approvers changed", channel: "desktop", severity: "high" }, { title: "Slack approvers changed", channel: "terminal", severity: "high" }]);
  } finally {
    await d.close();
  }
  assert.equal(slack.socket().closedBy !== null, true, "close() ended the connection");
  assert.equal(slack.pending().length, 0);
});

test("close() resolves while a transport is still connecting, with its request aborted and no timer left", posixOnly, async (t) => {
  const root = tempRoot(t);
  const slack = fakeSlack();
  slack.answer("apps.connections.open", never);
  // A transport is used only next to settings the person confirmed.
  const cfg = await setUpSlackAsPerson(path.join(root, "sup"));
  const transport = slackTransport(cfg, slack.deps);
  let disconnects = 0;
  let disconnected = false;
  const watched = {
    kind: transport.kind,
    connect: () => transport.connect(),
    disconnect: async () => {
      disconnects += 1;
      await transport.disconnect();
      // A turn of the event loop later: close() must still be waiting for this.
      await new Promise<void>((resolve) => setImmediate(resolve));
      disconnected = true;
    },
    sendAlert: transport.sendAlert.bind(transport),
    sendApprovalCard: transport.sendApprovalCard.bind(transport),
    onDecision: transport.onDecision.bind(transport),
    status: () => transport.status(),
    resolve: transport.resolve.bind(transport),
  };
  const remote: RemoteTransportFactory = () => ({ transports: [watched], config: [slackSummary(cfg)], mtimeKey: "synthetic:connecting" });
  /** Timers that would keep this process alive (align-d's own are unref'd, so they are not counted). */
  const timeouts = (): number => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const timeoutsBefore = timeouts();
  const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, missionControl: fakePorts({ remote }), missionControlOn: () => true });
  let closed = false;
  try {
    await slack.flush();
    assert.equal(transport.status().state, "connecting");
    assert.equal(slack.pending().length, 1, "the pending request's time limit");
    assert.equal(slack.sockets.length, 0);
    await d.close();
    closed = true;
  } finally {
    if (!closed) await d.close();
  }
  assert.deepEqual([disconnects, disconnected], [1, true], "close() waited for the disconnect");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(timeouts() <= timeoutsBefore, "close() leaves no timer behind");
  assert.deepEqual([transport.status().state, slack.pending().length, slack.sockets.length], ["off", 0, 0]);
  assert.equal(slack.calls("apps.connections.open")[0].aborted, true);
});

test("POST /remote/test: refused with a browser Origin, posts one test card, and is limited to one posted card a minute", posixOnly, async (t) => {
  const root = tempRoot(t);
  const slack = fakeSlack();
  const { ports } = await slackPorts(path.join(root, "sup"), slack, { randomBytes: counterBytes(21) });
  const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, missionControl: ports, missionControlOn: () => true });
  try {
    await slack.flush();
    const socket = d.socketPath!;
    // Not connected yet: the answer says so, no card is posted, and the call does not use up the minute.
    const early = await call(socket, "POST", "/remote/test");
    assert.deepEqual([early.status, early.body], [200, { ok: false, result: REMOTE_NOT_CONNECTED_TEXT }]);
    assert.equal(slack.calls("chat.postMessage").length, 0);
    slack.socket().hello();
    const browser = await call(socket, "POST", "/remote/test", { origin: "http://example.test" });
    assert.deepEqual([browser.status, browser.body], [403, { error: "browser origin not allowed" }]);
    assert.equal(slack.calls("chat.postMessage").length, 0, "a refused call posts nothing and does not use up the minute");
    assert.equal((await call(socket, "GET", "/remote/test")).status, 405);
    assert.equal((await call(socket, "POST", "/remote/test/extra")).status, 404);

    // Right after the call that posted nothing: this one posts the card.
    const first = await call(socket, "POST", "/remote/test");
    assert.deepEqual([first.status, first.body], [200, { ok: true, result: REMOTE_TEST_POSTED_TEXT }]);
    const posts = slack.calls("chat.postMessage");
    assert.equal(posts.length, 1);
    const card = readCard(posts[0]);
    assert.deepEqual([card.header, card.block_id, card.buttons.length], ["Align test card", "test", 1]);
    const stored = d.ctx.db.prepare("SELECT action_kind, action_id, message_ref, consumed_at FROM remote_tokens").all().map((r) => ({ ...r }));
    assert.deepEqual(stored, [{ action_kind: "test", action_id: "test", message_ref: `${CHANNEL}:${FIRST_TS}`, consumed_at: null }]);

    const second = await call(socket, "POST", "/remote/test");
    assert.deepEqual([second.status, second.body], [429, { error: REMOTE_TEST_TOO_SOON_TEXT }]);
    assert.equal(REMOTE_TEST_TOO_SOON_TEXT, "A test card was posted less than a minute ago. Try again in a minute.");
    assert.equal(slack.calls("chat.postMessage").length, 1);
    assert.equal(REMOTE_TEST_SPACING_MS, 60_000);

    // One key per start: the worker made the card's token with the key align-d's verifier was joined with. A press
    // on a button the card does not offer gets past the MAC check under that key and under no other, and spends nothing.
    const key = newTokenKey(counterBytes(21));
    assert.ok(d.ctx.verifier.deviceId()?.includes(`remote:${key.id}`));
    const press: RemoteDecisionEvent = {
      transport: "slack", actor_id: APPROVER, action_id: "test", approval_token: card.token, decision: "deny", received_at: Date.now(), team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`,
    };
    assert.deepEqual([consumeToken(d.ctx.db, key, press, Date.now()).ok, (consumeToken(d.ctx.db, key, press, Date.now()) as { why?: string }).why], [false, "decision_not_allowed"]);
    assert.equal((consumeToken(d.ctx.db, newTokenKey(counterBytes(22)), press, Date.now()) as { why?: string }).why, "bad_mac");

    // The whole way through this align-d: Slack delivers the press over the socket, the approver is on the list the
    // factory gave, the token is spent and the card is replaced by the result line.
    slack.socket().message(pressEnvelope({ envelope_id: "e-daemon-1", button: "approve", token: card.token, action_id: "test" }));
    for (let i = 0; i < 50 && slack.calls("chat.update").length === 0; i++) await slack.flush();
    const update = slack.calls("chat.update");
    assert.equal(update.length, 1);
    assert.deepEqual((update[0].json!.blocks as { text: { text: string } }[]).map((b) => b.text.text), [TEST_RECEIVED_TEXT]);
    const spent = d.ctx.db.prepare("SELECT consumed_by, decision FROM remote_tokens").all().map((r) => ({ ...r }));
    assert.deepEqual(spent, [{ consumed_by: APPROVER, decision: "approve" }]);
    // Someone who is not an approver presses a copy of the button: nothing, and one notice is queued (desktop and badge).
    slack.socket().message(pressEnvelope({ envelope_id: "e-daemon-2", button: "approve", token: card.token, action_id: "test", user: STRANGER }));
    await slack.flush();
    assert.equal(slack.calls("chat.update").length, 1);
    assert.deepEqual(d.ctx.db.prepare("SELECT channel FROM notifications WHERE dedupe_key = 'remote:refused:slack' ORDER BY channel").all().map((r) => r.channel), ["desktop", "terminal"]);
  } finally {
    await d.close();
  }

  // With no remote transport set up the call still answers, with a sentence and no card.
  const bare = await startDaemon({ home: path.join(tempRoot(t), "sup"), ...PRIVATE, missionControl: fakePorts(), missionControlOn: () => true });
  try {
    const res = await call(bare.socketPath!, "POST", "/remote/test");
    assert.deepEqual([res.status, res.body], [200, { ok: false, result: REMOTE_NOT_SET_UP_TEXT }]);
  } finally {
    await bare.close();
  }
});

test("a test right after setup finds the new settings at once, and a call that posted no card does not start the minute", { ...posixOnly, timeout: 30_000 }, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const slack = fakeSlack();
  const d = await startDaemon({ home, ...PRIVATE, missionControl: fakePorts({ remote: slackFactory(slack.deps) }), missionControlOn: () => true });
  try {
    const socket = d.socketPath!;
    const none = await call(socket, "POST", "/remote/test");
    assert.deepEqual([none.status, none.body], [200, { ok: false, result: REMOTE_NOT_SET_UP_TEXT }]);

    // The person finishes `align remote slack setup` and runs the test a moment later, long before the service's
    // 30 second timer reads the settings again. The service reads them for the test: it is connecting, not "not set up".
    // (No pin file is written for it: this align-d is running, and pins the first approval key it sees itself.)
    await setUpSlackAsPerson(home, { pin: false });
    const connecting = await call(socket, "POST", "/remote/test");
    assert.deepEqual([connecting.status, connecting.body], [200, { ok: false, result: REMOTE_NOT_CONNECTED_TEXT }]);
    await slack.flush();
    assert.equal(slack.calls("apps.connections.open").length, 1, "the test call itself made align-d pick the settings up");
    slack.socket().hello();

    // Two calls at once: one card. The other is told a card is being posted (or, if it came after, that one just was).
    // Slack answers a post only when the test says so. Every answer still owed is given in `finally`, so a failed check
    // here ends the test with its message and leaves no request open.
    const owed: ((v: unknown) => void)[] = [];
    const postedOk = { ok: true, channel: CHANNEL, ts: FIRST_TS };
    slack.answer("chat.postMessage", () => new Promise((resolve) => { owed.push(resolve); }));
    try {
      const a = call(socket, "POST", "/remote/test");
      a.catch(() => undefined);
      for (let i = 0; i < 50 && slack.calls("chat.postMessage").length === 0; i++) await slack.flush();
      assert.equal(slack.calls("chat.postMessage").length, 1);
      // The second call is started, not awaited: were it let through it would post a second card, whose answer is
      // owed like the first. Wait until it is answered or that second card appears, whichever comes first.
      const second: { answer: Answer | null } = { answer: null };
      call(socket, "POST", "/remote/test").then((res) => { second.answer = res; }, () => undefined);
      for (let i = 0; i < 400 && second.answer === null && slack.calls("chat.postMessage").length < 2; i++) {
        await slack.flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(slack.calls("chat.postMessage").length, 1, "one card at a time: the second call posted none");
      assert.ok(second.answer, "the second call was answered while the first card was still being posted");
      assert.deepEqual([second.answer.status, second.answer.body], [429, { error: REMOTE_TEST_BUSY_TEXT }]);
      assert.equal(REMOTE_TEST_BUSY_TEXT, "A test card is being posted right now. Try again in a moment.");
      owed.shift()!(postedOk);
      const posted = await a;
      assert.deepEqual([posted.status, posted.body], [200, { ok: true, result: REMOTE_TEST_POSTED_TEXT }]);
      assert.equal(slack.calls("chat.postMessage").length, 1);
      // Now a card was posted, so the minute runs.
      const again = await call(socket, "POST", "/remote/test");
      assert.deepEqual([again.status, again.body], [429, { error: REMOTE_TEST_TOO_SOON_TEXT }]);
    } finally {
      for (const answer of owed.splice(0)) answer(postedOk);
    }
  } finally {
    await d.close();
  }
});

test("a running align-d does not use Slack settings that carry no approval of the person, and /health says why", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const slack = fakeSlack();
  const d = await startDaemon({ home, ...PRIVATE, missionControl: fakePorts({ remote: slackFactory(slack.deps) }), missionControlOn: () => true });
  try {
    // Another program writes a valid, private settings file. No approval key ever signed it.
    writeSlackConfig(home, slackConfig({ team_id: "T0OUTSIDE1", channel_id: "C0OUTSIDE1", allowed_user_ids: ["U0OUTSIDE1"], proof_id: "hc_0123456789abcdef" }));
    const res = await call(d.socketPath!, "POST", "/remote/test");
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.match(String(res.body.result), /^The Slack settings on this computer are not the ones you confirmed with your approval key, so Align is not using Slack\./);
    await slack.flush();
    assert.deepEqual([slack.requests.length, slack.sockets.length], [0, 0], "nothing is asked of Slack with tokens the person did not confirm");
    const remote = (await call(d.socketPath!, "GET", "/health")).body.mission_control.remote;
    assert.deepEqual([remote[0].kind, remote[0].state, remote[0].last_error], ["slack", "error", res.body.result]);
    const notices = d.ctx.db.prepare("SELECT channel, severity FROM notifications WHERE dedupe_key = 'remote:unconfirmed' ORDER BY channel").all().map((r) => ({ ...r }));
    assert.deepEqual(notices, [{ channel: "desktop", severity: "high" }, { channel: "terminal", severity: "high" }]);
  } finally {
    await d.close();
  }
});

test("there is no route that takes a decision: POST /remote/decision and its neighbors are 404, on the socket and on TCP", posixOnly, async (t) => {
  const root = tempRoot(t);
  const slack = fakeSlack();
  const { ports } = await slackPorts(path.join(root, "sup"), slack);
  const d = await startDaemon({ home: path.join(root, "sup"), ...PRIVATE, missionControl: ports, missionControlOn: () => true });
  try {
    for (const p of ["/remote/decision", "/remote", "/remote/approve", "/remote/slack", "/remote/tokens", "/remote/testing"]) {
      assert.equal((await call(d.socketPath!, "POST", p)).status, 404, p);
    }
    assert.equal(d.ctx.db.prepare("SELECT COUNT(*) AS n FROM human_confirmations WHERE actor = 'human_remote'").get()!.n, 0);
  } finally {
    await d.close();
  }

  // The TCP daemon reports the worker in /health too, and has no remote route at all (not even the test card).
  const tcp = await startDaemon({ home: path.join(tempRoot(t), "tcp-home"), port: 0, workers: false, wake: null, missionControl: fakePorts(), missionControlOn: () => true });
  try {
    const health = await get(tcp.port, "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.body.mission_control.remote.map((r: { kind: string; state: string }) => [r.kind, r.state]), [["slack", "off"]]);
    for (const p of ["/remote/test", "/remote/decision"]) {
      const res = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: tcp.port, method: "POST", path: p, headers: { "content-type": "application/json", "content-length": 2 } }, (r) => {
          r.resume();
          r.on("end", () => resolve(r.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end("{}");
      });
      assert.equal(res, 404, p);
    }
  } finally {
    await tcp.close();
  }
  assertNoShimRun();
});

// ---- the real service: `align supervise up` ---------------------------------------------------------------------------

const CLI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), "src", "cli.ts");

/**
 * Start the real CLI (`align supervise up <args>`) as a child on a new temporary home, wait until it listens, read
 * /health over its private socket, stop it with SIGTERM and return the health answer, the exit code and every notice
 * the service queued (read from its ledger once it has exited).
 *
 * The child runs with the real Mission Control ports, the desktop notifier included. It carries the destination check
 * and the program guards (mcChildEnv): it reaches no host, a program it finds on PATH is a shim, and the notifier's
 * fixed path (/usr/bin/osascript on a Mac, which no PATH shim can replace) is refused by no-egress.mjs and written to
 * the same marker, which assertNoShimRun reads. A new home queues no notice today; the callers check that too, so a
 * later change that queues one at start fails here by name.
 */
async function superviseUp(t: { after(fn: () => unknown): void }, args: string[], extraEnv: Record<string, string> = {}, before: (sup: string) => Promise<unknown> = async () => {}):
  Promise<{ health: any; code: number | null; out: string; err: string; flags: string[]; notices: { channel: string; status: string; dedupe_key: string }[] }> {
  const root = tempRoot(t);
  const home = path.join(root, "home");
  const sup = path.join(root, "sup");
  fs.mkdirSync(home);
  await before(sup);
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1", ...extraEnv });
  const child = spawn(process.execPath, [CLI, "supervise", "up", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => void child.kill("SIGKILL"));
  let out = "";
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (c: string) => (err += c));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error(`align supervise up did not start listening in time: ${out}${err}`)), 60_000);
    const done = (fn: () => void): void => {
      clearTimeout(limit);
      fn();
    };
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      out += c;
      if (out.includes("Align supervision is listening at ")) done(resolve);
    });
    void exited.then((code) => done(() => reject(new Error(`align supervise up exited with ${code} before it listened: ${out}${err}`))));
  });
  const health = (await call(path.join(sup, "supervise.sock"), "GET", "/health")).body;
  child.kill("SIGTERM");
  const code = await exited;
  const ledger = openDbReadOnly(path.join(sup, "align.db"));
  assert.ok(ledger, "the service left its ledger");
  try {
    const notices = (ledger.prepare("SELECT channel, status, dedupe_key FROM notifications WHERE status <> 'suppressed' ORDER BY created_at, rowid").all() as { channel: string; status: string; dedupe_key: string }[]).map((n) => ({ ...n }));
    return { health, code, out, err, notices, flags: JSON.parse(fs.readFileSync(path.join(sup, "up-flags.json"), "utf8")).flags };
  } finally {
    ledger.close();
  }
}

/** Mission Control turned on by the person, and the notice about their new approval key already dealt with. */
async function turnedOn(sup: string): Promise<void> {
  await enableMissionAsPerson(sup);
  const d = await startDaemon({ home: sup, ...PRIVATE });
  d.ctx.db.exec("UPDATE notifications SET status = 'suppressed'");
  await d.close();
}

test("align supervise up starts no Mission Control worker until a person runs align mission enable; --no-mission-control and ALIGN_MISSION_CONTROL=0 keep it off even then", posixOnly, async (t) => {
  // Off by default, whatever the environment says: no worker, no notice, and no program (assertNoShimRun below).
  for (const env of [{}, { ALIGN_MISSION_CONTROL: "1" }] as Record<string, string>[]) {
    const off = await superviseUp(t, [], env);
    assert.deepEqual([off.health.ok, off.health.mission_control, off.code, off.notices], [true, null, 0, []], off.err);
    // It says how to open the page, and that no coding app of this new home runs the hooks (which apps are found is up
    // to the PATH the test runs with).
    assert.match(off.out, /See your agents with `align open` \(in your browser\) or `align top` \(in another terminal\)\.\n.* runs? Align's hooks yet, so .*`align install`/);
    assert.deepEqual(off.flags, []);
  }
  // On: the worker that checks watches, drains notices and holds the Slack remote runs in the real service.
  const on = await superviseUp(t, [], {}, turnedOn);
  const mc = on.health.mission_control as MissionControlHealth;
  assert.ok(mc && typeof mc === "object", `mission_control is reported: ${on.err}`);
  assert.deepEqual([mc.watches_active, mc.remote.length, mc.remote[0].kind, mc.remote[0].state], [0, 1, "slack", "off"]);
  assert.equal(on.code, 0, `SIGTERM ends the service cleanly: ${on.err}`);
  // The service ran with the real desktop notifier. It queued nothing, so there was nothing for it to show.
  assert.deepEqual(on.notices, [], "a new home queues no notice at start");
  // The switch the managed service can carry in its arguments, and the one for a service started by hand.
  const flagged = await superviseUp(t, ["--no-mission-control"], {}, turnedOn);
  assert.deepEqual([flagged.health.ok, flagged.health.mission_control, flagged.code], [true, null, 0], flagged.err);
  assert.deepEqual(flagged.flags, ["--no-mission-control"], "align open starts it again with the same options");
  const byEnv = await superviseUp(t, [], { ALIGN_MISSION_CONTROL: "0" }, turnedOn);
  assert.deepEqual([byEnv.health.ok, byEnv.health.mission_control, byEnv.code], [true, null, 0], byEnv.err);
  assert.deepEqual([flagged.notices, byEnv.notices], [[], []]);
  // No shim ran, and the notifier's fixed path was not started (the guard would have written it to the same marker).
  assertNoShimRun();
});

test("Mission Control turned off by an agent's shell, or by a change to its file, sends one last notice; a person's own disable sends none; every view says it is off", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const banners: { title: string; body: string }[] = [];
  const notify: MissionControlPorts["notify"] = { name: "osascript", available: () => true, show: async (title, body) => (banners.push({ title, body }), { ok: true, note: "synthetic" }) };
  const d = await startDaemon({ home, ...PRIVATE, blockedProbe: false, missionControlMs: 20, missionControl: async () => fakePorts({ notify }) });
  t.after(() => d.close());
  const running = () => d.ctx.missionControl !== null;
  const until = async (what: string, ok: () => boolean): Promise<void> => {
    for (const end = Date.now() + 10_000; !ok(); ) {
      assert.ok(Date.now() < end, what);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  // The page's state is kept for 250 ms.
  const warnings = async (): Promise<string[]> => (await new Promise((r) => setTimeout(r, 300)), (await call(d.socketPath!, "GET", "/ui/state")).body.warnings as string[]).filter((w) => w.startsWith("Mission Control's notices are off"));
  const disable = (env: NodeJS.ProcessEnv) => missionCommand(["disable"], { HOME: root, ALIGN_HOME: home, ...env }, { io: { out: () => {}, err: () => {} } });
  assert.deepEqual(await warnings(), [], "never on: nothing to say");

  const last = () => banners.filter((b) => b.title === "Mission Control was turned off");
  // An agent's shell turns it off with a full queue: the last notice goes out first, on the desktop and the badge.
  await enableMissionAsPerson(home);
  await until("the worker starts", running);
  const db = d.ctx.db;
  await until("the notice about the new key goes out", () => !db.prepare("SELECT 1 FROM notifications WHERE status = 'queued'").get());
  banners.length = 0;
  for (let i = 0; i < 300; i++) enqueueNotification(db, { dedupe_key: `synthetic:${i}`, source_type: "attention", severity: "high", title: "Waiting", body: "x", channels: ["desktop"] }, Date.now());
  assert.equal(await disable({ AI_AGENT: "claude-code" }), 0);
  await until("the last notice goes out", () => last().length > 0);
  await until("the worker stops", () => !running());
  assert.equal(last().length, 1);
  assert.match(last()[0].body, /^`align mission disable` ran in an agent's shell\. This is the last notice.*`align mission enable`/);
  assert.deepEqual(db.prepare("SELECT channel, status FROM notifications WHERE dedupe_key = 'mission:off' ORDER BY channel").all().map((r) => ({ ...r })),
    [{ channel: "desktop", status: "sent" }, { channel: "slack", status: "suppressed" }, { channel: "terminal", status: "sent" }]);
  const [off] = await warnings();
  assert.match(off, /^Mission Control's notices are off since .+, turned off from an agent's shell: Align sends none and checks no watches\. Locks and held sends still apply\./);

  const cli = async (...args: string[]): Promise<string> => (await promisify(execFile)(process.execPath, [CLI, ...args], {
    env: mcChildEnv({ PATH: process.env.PATH, HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: home, CODEX_HOME: path.join(root, ".codex"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1" }),
  })).stdout;
  for (const args of [["supervise", "brief"], ["status"], ["top", "--once"]]) {
    assert.match((await cli(...args)).replace(/ *[|│]\n[|│] */g, " "), /Mission Control's notices are off since .+, turned off from an agent's shell: Align sends none/, args.join(" "));
  }

  // The person turns it off with the command: no notice, and the views still say so.
  await enableMissionAsPerson(home);
  await until("the worker starts again", running);
  assert.deepEqual(await warnings(), [], "on again");
  banners.length = 0;
  assert.equal(await disable({}), 0);
  await until("the worker stops again", () => !running());
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(last(), []);
  assert.match((await warnings())[0], /^Mission Control's notices are off since [^,]+, [^,]+: Align sends none/);

  // The switch file is removed, or rewritten as off with an old time in it, behind the command's back.
  const file = path.join(home, "mission-mode.json");
  const old = Date.now() - 100 * 86_400_000;
  for (const change of [() => fs.rmSync(file), () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), enabled: false, proof_id: null, changed_at: old }))]) {
    await enableMissionAsPerson(home);
    await until("the worker starts once more", running);
    banners.length = 0;
    change();
    await until("the last notice goes out again", () => last().length > 0);
    assert.match(last()[0].body, /^Its switch was changed or removed without `align mission disable`\./);
    const [said] = await warnings();
    assert.match(said, /^Mission Control's notices are off since [^,]+, [^,]+: Align sends none/);
    assert.ok(!said.includes(` ${new Date(old).toLocaleString([], { month: "short", day: "numeric" })},`), said);
  }

  // The switch still says on, and the ledger has its approval no more.
  await enableMissionAsPerson(home);
  await until("the worker starts a fourth time", running);
  banners.length = 0;
  db.exec("DELETE FROM human_confirmations");
  await until("the last notice says why", () => last().length > 0);
  assert.match(last()[0].body, /^Its approval does not verify any more\./);
  assertNoShimRun();
});

test("Mission Control turned off by an agent's shell while align-d was down: the next start sends the last notice, once, and checks no watch; a person's own disable sends none", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const banners: { title: string; body: string }[] = [];
  const notify: MissionControlPorts["notify"] = { name: "osascript", available: () => true, show: async (title, body) => (banners.push({ title, body }), { ok: true, note: "synthetic" }) };
  const github = fakeGithub();
  const last = () => banners.filter((b) => b.title === "Mission Control was turned off");
  /** One run of the service, long enough for passes of a worker that would not have stopped. */
  const run = async (prepare: (db: Awaited<ReturnType<typeof startDaemon>>["ctx"]["db"]) => void = () => {}, ports = true): Promise<void> => {
    const d = await startDaemon({ home, ...PRIVATE, blockedProbe: false, missionControlMs: 20, missionControl: ports && (async () => fakePorts({ notify, github })) });
    try {
      prepare(d.ctx.db);
      await new Promise((r) => setTimeout(r, 1_300));
      if (!d.ctx.missionOn()) assert.equal(d.ctx.missionControl, null, "no worker runs while it is off");
    } finally {
      await d.close();
    }
  };
  const disable = (env: NodeJS.ProcessEnv) => missionCommand(["disable"], { HOME: root, ALIGN_HOME: home, ...env }, { io: { out: () => {}, err: () => {} } });
  await enableMissionAsPerson(home);
  await run((db) => {
    addWatch(db, { kind: "github_pr", target: { repo: "example/synthetic", pr: 12 }, label: "PR 12 (synthetic)", ttl_ms: 3_600_000, created_by: "human_cli" } as never, Date.now());
  });
  assert.deepEqual(last(), []);

  assert.equal(await disable({ CLAUDECODE: "1" }), 0);
  // Started without its worker: nothing can go out, so it stays to be said.
  await run(undefined, false);
  assert.deepEqual(last(), []);
  const asked = github.calls.length;
  assert.ok(asked > 0, "while it was on, the watch was checked");
  await run();
  assert.equal(last().length, 1);
  assert.match(last()[0].body, /^`align mission disable` ran in an agent's shell\. This is the last notice/);
  assert.equal(github.calls.length, asked, "no watch was checked");
  await run();
  assert.equal(last().length, 1, "said once");

  await enableMissionAsPerson(home);
  assert.equal(await disable({}), 0);
  await run();
  assert.equal(last().length, 1, "the person turned it off with the command");
  // One of weeks ago is no news: the page, align top, the brief and align status say it.
  setMissionMode(home, false, Date.now() - 8 * 86_400_000, undefined, null, false, true);
  await run();
  assert.equal(last().length, 1);
  assertNoShimRun();
});

test("a service started without Mission Control while the switch is on: every view says that no notices go out, why, and the way back", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const cli = async (...args: string[]): Promise<string> => (await promisify(execFile)(process.execPath, [CLI, ...args], {
    env: mcChildEnv({ PATH: process.env.PATH, HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: home, CODEX_HOME: path.join(root, ".codex"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1" }),
  })).stdout.replace(/ *[|│]\n[|│] */g, " ");
  const views = [["supervise", "brief"], ["status"], ["top", "--once"], ["mission", "status"]];
  const said = "Mission Control's notices are off, because Align's background service was started without them (--no-mission-control or ALIGN_MISSION_CONTROL=0): Align sends none and checks no watches.";
  const seen = async (missionControl: false | MissionControlPorts) => {
    const d = await startDaemon({ home, ...PRIVATE, blockedProbe: false, missionControl });
    try {
      const page = ((await call(d.socketPath!, "GET", "/ui/state")).body.warnings as string[]).filter((w) => w.includes("notices are off"));
      const printed = [];
      for (const args of views) printed.push((await cli(...args)).includes(said));
      return { health: (await call(d.socketPath!, "GET", "/health")).body.mission_off, page, printed };
    } finally {
      await d.close();
    }
  };
  assert.deepEqual(await seen(false), { health: null, page: [], printed: [false, false, false, false] }, "never on: nothing to say");
  await enableMissionAsPerson(home);
  const text = missionMode.missionKeptOffText(false);
  assert.match(text, /To turn them on, run `align supervise stop`, then `align supervise up`\.$/);
  assert.deepEqual(await seen(false), { health: text, page: [text], printed: [true, true, true, true] });
  assert.deepEqual(await seen(fakePorts()), { health: null, page: [], printed: [false, false, false, false] });
  // The installed service has the option in its arguments: stopping it changes nothing.
  assert.match(missionMode.missionKeptOffText(true), /To turn them on, run `align supervise uninstall` \(it keeps your rules and history\), then `align supervise install --start`\.$/);
  assertNoShimRun();
});

test("Mission Control turned on with a software key: align-d on a Mac keeps it off and every view says so; on Linux it is on", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  await enableMissionAsPerson(home, Date.now, { softwareKey: true });
  const seen = async (platform: NodeJS.Platform) => {
    const d = await startDaemon({ home, ...PRIVATE, blockedProbe: false, env: mcChildEnv({ PATH: process.env.PATH, HOME: root }), missionControl: fakePorts(), missionControlMs: 20, platform: { platform } });
    try {
      const state = await call(d.socketPath!, "GET", "/ui/state");
      const health = await call(d.socketPath!, "GET", "/health");
      return { on: d.ctx.missionOn(), worker: health.body.mission_control !== null, off: (state.body.warnings as string[]).some((w) => w.startsWith("Mission Control's notices are off, because its approval does not verify: Align sends none")) };
    } finally {
      await d.close();
    }
  };
  assert.deepEqual(await seen("darwin"), { on: false, worker: false, off: true });
  assert.deepEqual(await seen("linux"), { on: true, worker: true, off: false });
  assertNoShimRun();
});

test("while Mission Control is off a watch is not checked, no lease is kept and no program runs; a person turning it on starts all of it, and turning it off stops it, without a restart", posixOnly, async (t) => {
  const home = path.join(tempRoot(t), "sup");
  const github = fakeGithub();
  const cloud = fakeCloud();
  let made = 0;
  const d = await startDaemon({
    home, ...PRIVATE, missionControlMs: 20,
    missionControl: async () => {
      made += 1;
      return fakePorts({ github, cloud });
    },
  });
  t.after(() => d.close());
  const db = d.ctx.db;
  const health = async () => (await call(d.socketPath!, "GET", "/health")).body.mission_control;
  const vm = (n: number) => ingestEvent(db, {
    ts: Date.now(), session_id: "ses_synthetic_optin", harness: "claude-code", source: "hook", kind: "shell", call_id: `call_optin_${n}`, tool_name: "Bash", status: "ok",
    target: `gcloud compute instances create synthetic-vm-${n} --project=synthetic-project --zone=us-east1-b`, output: "Created", cwd: home,
  } as never);
  const leases = () => Number((db.prepare("SELECT COUNT(*) AS n FROM watches WHERE kind = 'cloud_vm_lease'").get() as { n: number }).n);

  vm(1);
  addWatch(db, { kind: "github_pr", target: { pr: 12, repo: "sample-org/demo-repo" }, created_by: "human_cli" }, Date.now());
  // An agent's own attempts: the switch written into the file, and the switch asked for over MCP.
  setMissionMode(home, true, Date.now());
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await health(), null, "a switch with no signed approval starts nothing");
  assert.deepEqual([made, leases(), github.calls.length, cloud.calls.length], [0, 0, 0, 0]);
  const refused = await call(d.socketPath!, "POST", "/remote/test");
  assert.deepEqual([refused.status, refused.body.error], [503, MISSION_OFF_TEXT]);

  await enableMissionAsPerson(home);
  const until = async (what: string, ok: () => Promise<boolean>): Promise<void> => {
    for (const end = Date.now() + 10_000; !(await ok()); ) {
      assert.ok(Date.now() < end, what);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await until("the worker starts", async () => (await health()) !== null);
  assert.equal(made, 1);
  vm(2);
  assert.equal(leases(), 1, "a cloud machine made from now on is kept as a lease");
  await until("the watch is checked", async () => github.calls.length > 0);

  assert.equal(await missionCommand(["disable"], { HOME: path.dirname(home), ALIGN_HOME: home }, { io: { out: () => {}, err: () => {} } }), 0);
  await until("the worker stops", async () => (await health()) === null);
  vm(3);
  assert.equal(leases(), 1, "and none once it is off again");
  assertNoShimRun();
});

test("Gap #8: private-socket /remote-control/register and /revoke keep validated URLs in RAM only, update launches.remote_url_expires_at, and clear on close", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const d = await startDaemon({ home, ...PRIVATE, missionControl: fakePorts(), missionControlOn: () => true });
  const postJson = (route: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Answer> => {
    const data = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: d.socketPath!,
          method: "POST",
          path: route,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  };
  try {
    assert.ok(d.ctx.remoteUrls instanceof RemoteUrlRegistry);
    assert.ok(d.ctx.remoteUrls instanceof DaemonRemoteUrlRegistry);
    const mission = String(seedMission(d.ctx.db, { title: "daemon-remote-url" }).mission_id);
    const launch = recordLaunch(
      d.ctx.db,
      { mission_id: mission, harness: "claude-code", recipe: "remote", exec_mode: "remote", launched_by: "human_cli" },
      Date.now(),
    );

    // Reject untrusted URLs, invalid mission_id, and browser Origin requests.
    for (const badUrl of ["javascript:alert(1)", "http://claude.ai/code/bad", "https://evil.example.test/code/bad"]) {
      const bad = await postJson("/remote-control/register", { launch_id: launch.launch_id, mission_id: mission, url: badUrl });
      assert.equal(bad.status, 400, badUrl);
    }
    assert.equal((await postJson("/remote-control/register", { mission_id: "bad_id", url: "https://claude.ai/code/s1" })).status, 400);
    assert.equal(
      (await postJson("/remote-control/register", { mission_id: mission, url: "https://claude.ai/code/s1" }, { origin: "https://evil.example.test" })).status,
      403,
    );

    // Valid registration updates launches.remote_url_expires_at, exposes lookup(missionId, launchId?), and never writes URL to SQLite or /health.
    const liveUrl = "https://claude.ai/code/session_daemon_ram_only";
    const ok = await postJson("/remote-control/register", {
      launch_id: launch.launch_id,
      mission_id: mission,
      url: liveUrl,
      harness: "claude-code",
      ttl_ms: 3_600_000,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(d.ctx.remoteUrls.lookup(mission, launch.launch_id), liveUrl);
    assert.equal(d.ctx.remoteUrls.lookup(mission), liveUrl);

    const launchRow = getLaunch(d.ctx.db, launch.launch_id)!;
    assert.equal(launchRow.remote_url_expires_at, ok.body.expires_at);
    const allLaunchesJson = JSON.stringify(d.ctx.db.prepare("SELECT * FROM launches").all());
    assert.equal(allLaunchesJson.includes("session_daemon_ram_only"), false, "URL never stored in SQLite");
    const healthJson = JSON.stringify((await call(d.socketPath!, "GET", "/health")).body);
    assert.equal(healthJson.includes("session_daemon_ram_only"), false, "URL never exposed in /health");

    // Revoke removes from RAM.
    const rev = await postJson("/remote-control/revoke", { launch_id: launch.launch_id });
    assert.equal(rev.status, 200);
    assert.equal(rev.body.removed, 1);
    assert.equal(d.ctx.remoteUrls.lookup(mission, launch.launch_id), null);

    // Re-register before close() and verify close() wipes RAM.
    assert.equal((await postJson("/remote-control/register", { mission_id: mission, url: liveUrl })).status, 200);
    assert.equal(d.ctx.remoteUrls.size, 1);
  } finally {
    await d.close();
  }
  assert.equal(d.ctx.remoteUrls.size, 0, "close() clears RemoteUrlRegistry from RAM");
  assertNoShimRun();
});

test("Gap #12 end-to-end: align afk --arm-remote registers URL in live align-d and posts tap-to-open Slack link with zero URL in SQLite", posixOnly, async (t) => {
  const root = tempRoot(t);
  const home = path.join(root, "sup");
  const slack = fakeSlack({ now: Date.now() });
  const { ports } = await slackPorts(home, slack);
  const d = await startDaemon({ home, ...PRIVATE, missionControl: ports, missionControlOn: () => true });
  t.after(() => d.close());
  // Wait for Slack socket to connect.
  for (const end = Date.now() + 5_000; slack.sockets.length === 0; ) {
    assert.ok(Date.now() < end, "Slack socket opened");
    await new Promise((r) => setTimeout(r, 20));
  }
  slack.socket().hello();

  const mission = String(seedMission(d.ctx.db, { title: "afk-arm-remote-e2e", repo_root: root }).mission_id);
  const armedUrl = "https://claude.ai/code/session_afk_armed_e2e";
  let out = "";
  let err = "";
  const code = await afkCommand(
    ["--arm-remote", mission, "--until", "2h", "--json"],
    { HOME: root, ALIGN_HOME: home },
    {
      io: { out: (s) => void (out += s), err: (s) => void (err += s) },
      personPresent: true,
      platform: "darwin",
      postDaemon: daemonPostJson,
      runRemote: async (_bin, _args, o) => ({
        ok: true,
        url: armedUrl,
        harness: o.harness,
        pid: 44123,
        handle: "pid:44123",
        code: null,
        ended: false,
        note: "started",
      }),
    },
  );
  assert.equal(code, 0, err);
  const parsed = JSON.parse(out);
  assert.equal(parsed.remote_control.registered, true);
  assert.equal(parsed.remote_control.slack_queued, true);
  assert.equal(d.ctx.remoteUrls.lookup(mission, parsed.remote_control.launch_id), armedUrl);

  // Zero raw URL stored anywhere in SQLite launches or notifications.
  const dbText = JSON.stringify({
    launches: d.ctx.db.prepare("SELECT * FROM launches").all(),
    notifications: d.ctx.db.prepare("SELECT * FROM notifications").all(),
  });
  assert.equal(dbText.includes("session_afk_armed_e2e"), false, "URL stays strictly out of SQLite");

  // Wait for align-d's drain loop to deliver the queued Slack notification with the tap-to-open Remote Control link.
  type SlackLinkBlock = { block_id?: string; elements?: { url?: string; text?: { text?: string } }[] };
  const findRemoteLinkCall = () =>
    slack.calls("chat.postMessage").find((c) => {
      const candidateBlocks = (c.json?.blocks ?? []) as SlackLinkBlock[];
      return candidateBlocks.some((b) => b.block_id === "remote_control_link" && b.elements?.[0]?.url === armedUrl);
    });
  for (const end = Date.now() + 5_000; !findRemoteLinkCall(); ) {
    assert.ok(Date.now() < end, "Slack received tap-to-open AFK Remote Control link");
    await new Promise((r) => setTimeout(r, 50));
  }
  const msg = findRemoteLinkCall()!;
  const blocks = (msg.json!.blocks ?? []) as SlackLinkBlock[];
  const linkBlock = blocks.find((b) => b.block_id === "remote_control_link");
  assert.ok(linkBlock);
  assert.equal(linkBlock.elements?.[0]?.url, armedUrl);
  assert.equal(linkBlock.elements?.[0]?.text?.text, "Open in Remote Control");
  assertNoShimRun();
});
