// A button press on a phone, end to end (src/supervision/remote/decisions.ts with the worker in workers/watchdog.ts,
// PLAN PR 5 task 9): the card the drain posts for a held send, and what Approve, Deny, Pause, Switch and Hold do, with
// every refusal. Slack is a fake (mc-support/fake-slack.ts) and align-d's timers are a stand-in (fakeDaemon). Every
// send, recipient, subject, payload hash, session, mission, user, workspace, channel, token and key in this file is
// SYNTHETIC. The clock is injected; nothing connects anywhere, starts a program or waits on a wall clock.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { getAction, takeApproval, type ActionRow } from "../../src/supervision/engine/actions.ts";
import { anyVerifier, relaxWhat, type ProofVerifier } from "../../src/supervision/engine/confirm.ts";
import { clearDispatchMemory, dispatchTick, reapSpawned, SPAWN_LOCK_RENEW_MS } from "../../src/supervision/engine/dispatch.ts";
import { failoverNotice, failoverPayloadSha256, getFailover, openFailover, setFailoverTarget, type FailoverDispatch } from "../../src/supervision/engine/failover.ts";
import { steer, SteerError } from "../../src/supervision/engine/mailbox.ts";
import { REMOTE_TOKEN_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { LOCK_MIRROR, lockMirrorContent, lockMirrorText, writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { startLockWatch } from "../../src/supervision/engine/lock-watch.ts";
import { passUntil, setMode } from "../../src/supervision/engine/modes.ts";
import { enqueueNotification } from "../../src/supervision/engine/notify.ts";
import { handleDecision, type DecisionDeps } from "../../src/supervision/remote/decisions.ts";
import {
  APPROVED_NO_STEER_TEXT, APPROVED_TEXT, CHANGED_REFRESHED_TEXT, CHANGED_TEXT, DENIED_TEXT, EXPIRED_REFRESHED_TEXT, EXPIRED_TEXT, FAILOVER_HELD_TEXT, INVALID_BUTTON_TEXT, NOT_ON_CARD_TEXT, NOT_WAITING_TEXT,
  APPROVERS_CHANGED_TITLE, PASS_GRANTED_TEXT, PAUSED_SESSIONS_TEXT, PAUSED_TEXT, REFUSED_PRESS_TITLE, TEST_RECEIVED_TEXT, approvedSteerText, relaxActionId,
} from "../../src/supervision/remote/remote-text.ts";
import { slackTransport } from "../../src/supervision/remote/slack.ts";
import { bindMessage, getToken, mintToken, newTokenKey, remoteVerifier, tokenHash, type RemoteTokenRow, type TokenKey } from "../../src/supervision/remote/tokens.ts";
import type { RemoteDecisionEvent, RemoteTransportFactory } from "../../src/supervision/remote/transport.ts";
import {
  REMOTE_NOT_CONNECTED_TEXT, REMOTE_NOT_SET_UP_TEXT, REMOTE_TEST_POSTED_TEXT, newWatchdogState, startMissionControl,
  type MissionControl, type MissionControlCtx, type MissionControlPorts, type WatchdogState,
} from "../../src/supervision/workers/watchdog.ts";
import { fakeDaemon, fakeNotify, fakePorts, fakeWake, type FakeDaemon, type FakeNotify } from "./mc-support/fake-ports.ts";
import {
  APPROVER, CHANNEL, FIRST_TS, STRANGER, TEAM, confirmedSlackOnce, fakeSlack, pressEnvelope, readCard, slackConfig, slackSummary, type FakeSlack, type FakeSlackRequest,
} from "./mc-support/fake-slack.ts";
import { MC_T0, fakeVerifier, seedMission, seedPendingSend, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const T = MC_T0;
const SEC = 1_000;
const MIN = 60 * SEC;
const ACTION = "ea_0123456789ab";
const SESSION = "ses_synthetic_1";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const H = sha("synthetic payload one");
const H2 = sha("synthetic payload two");
const SECOND_TS = "1700000000.000101";
const REF = `${CHANNEL}:${FIRST_TS}`;

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
});

/** A random source that never touches the system: call n of seed s gives the first bytes of sha256("s:n"). */
function counterBytes(seed: number): (n: number) => Buffer {
  let calls = 0;
  return (n) => {
    calls += 1;
    return Buffer.from(createHash("sha256").update(`synthetic:${seed}:${calls}`).digest().subarray(0, n));
  };
}

interface Rig {
  db: Db;
  home: string;
  daemon: FakeDaemon;
  slack: FakeSlack;
  notify: FakeNotify;
  state: WatchdogState;
  mc: MissionControl;
  key: TokenKey;
  /** The verifier align-d would use: a synthetic person's device joined with this process's remote verifier. */
  verifier: ProofVerifier;
  pinned: ProofVerifier;
  clock: { now: number };
  /** One watchdog pass, then one drain, each to the end. */
  tick(): Promise<void>;
  /** Slack delivers a button press over the socket; resolves once align-d has dealt with it. */
  press(o: { button: string; token: string; action_id?: string; user?: string; ts?: string }): Promise<void>;
  /** The cards posted so far, as a reader of the channel sees them. */
  cards(): ReturnType<typeof readCard>[];
  updates(): FakeSlackRequest[];
  action(id?: string): ActionRow;
}

let envelopes = 0;

/** How many decisions made from Slack the ledger holds (the rig's own setup approval, actor human_cli, is not one). */
const REMOTE_DECISIONS = "SELECT COUNT(*) AS n FROM human_confirmations WHERE actor = 'human_remote'";

/**
 * align-d's Mission Control worker on a temporary ledger, connected to a fake Slack with one approver. `db` reuses a
 * ledger (a restart); `seed` 9 by default.
 */
async function rig(o: { db?: Db; home?: string; ctx?: Partial<MissionControlCtx>; ports?: Partial<MissionControlPorts>; seed?: number; connect?: boolean } = {}): Promise<Rig> {
  const made = o.db && o.home ? { db: o.db, home: o.home } : tmpDb();
  const { db, home } = made;
  const slack = fakeSlack({ now: T });
  const clock = { now: T + SEC };
  const seed = o.seed ?? 9;
  const key = newTokenKey(counterBytes(seed));
  const pinned = fakeVerifier();
  const verifier = anyVerifier(pinned, remoteVerifier(key));
  const notify = fakeNotify();
  const daemon = fakeDaemon(db, home, { now: () => clock.now, verifier: { current: verifier }, key, ...o.ctx });
  // The person set Slack up once for this ledger: the settings name their approval, which `pinned` accepts.
  const cfg = confirmedSlackOnce(db, slackConfig(), T);
  const remote: RemoteTransportFactory = () => ({ transports: [slackTransport(cfg, slack.deps)], config: [slackSummary(cfg)], mtimeKey: "synthetic:1" });
  const ports = fakePorts({ notify, remote, randomBytes: counterBytes(seed + 1000), ...o.ports });
  const state = newWatchdogState();
  const mc = startMissionControl(daemon.ctx, ports, state);
  await daemon.settle();
  if (o.connect !== false) slack.socket().hello();
  return {
    db, home, daemon, slack, notify, state, mc, key, verifier, pinned, clock,
    async tick() {
      daemon.tick("watchdog");
      await daemon.settle();
      daemon.tick("notify");
      await daemon.settle();
    },
    async press(p) {
      envelopes += 1;
      slack.socket().message(pressEnvelope({ envelope_id: `e${envelopes}`, button: p.button, token: p.token, action_id: p.action_id ?? ACTION, user: p.user, ts: p.ts }));
      await daemon.settle();
    },
    cards: () => slack.calls("chat.postMessage").map(readCard),
    updates: () => slack.calls("chat.update"),
    action: (id = ACTION) => getAction(db, id) as ActionRow,
  };
}

/** An email: its card masks the address and leaves the body out, so it has no Approve. */
const EMAIL = { channel: "email", operation: "send", recipient_or_target: "person@example.test", subject_or_summary: "Weekly update", preview: "Synthetic body text for a held send." };

/** The hold of these tests: a command whose card shows all of it, held for approval by a synthetic idle Codex session. */
function seedHold(db: Db, over: Record<string, string | number | null> = {}): void {
  if (!db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(SESSION)) seedSession(db, { session_id: SESSION, harness: "codex", status: "idle" });
  seedPendingSend(db, {
    action_id: ACTION, session_id: SESSION, harness: "codex", channel: "other", operation: "destructive_command", recipient_or_target: "this computer",
    subject_or_summary: "rm -rf build", preview: null, payload_sha256: H, ts: T,
    checks_json: JSON.stringify([{ check: "secrets", result: "pass" }, { check: "terms", result: "pass" }, { check: "em_dash", result: "pass" }]), ...over,
  });
}

const count = (db: Db, sql: string, ...args: (string | number)[]): number => Number((db.prepare(sql).get(...args) as { n: number }).n);
const row = <T>(db: Db, sql: string, ...args: (string | number)[]): T => ({ ...(db.prepare(sql).get(...args) as T) });
const updateText = (r: FakeSlackRequest): string => (r.json!.blocks as { text: { text: string } }[])[0].text.text;

/** A rig with the held send and its card posted. */
async function withCard(o: Parameters<typeof rig>[0] = {}): Promise<Rig & { token: string }> {
  const r = await rig(o);
  seedHold(r.db);
  await r.tick();
  assert.equal(r.cards().length, 1);
  return { ...r, token: r.cards()[0].token };
}

// ---- the card -------------------------------------------------------------------------------------------------------

test("the drain posts one card for a held send: masked recipient, generic checks, Deny and Pause, a token made at send time", async () => {
  const r = await rig();
  seedHold(r.db, EMAIL);
  await r.tick();
  const posts = r.slack.calls("chat.postMessage");
  assert.equal(posts.length, 1);
  const card = readCard(posts[0]);
  assert.equal(card.header, "Approval needed: Email send");
  assert.ok(card.section.includes("To: p***@example.test"));
  assert.ok(card.section.includes("Subject: Weekly update"));
  assert.ok(card.section.endsWith("Checks: No secrets found, No blocked terms found, No em dashes"));
  assert.ok(!posts[0].body.includes("person@example.test") && !posts[0].body.includes("Synthetic body text"), "neither the full address nor the body leaves the machine");
  assert.deepEqual(card.buttons.map((b) => b.id), ["deny", "pause"]);
  assert.ok(card.buttons.every((b) => b.value === card.token));
  assert.equal(card.block_id, ACTION);

  const a = r.action();
  assert.equal(a.status, "pending_approval");
  assert.equal(a.approval_token_hash, tokenHash(card.token));
  assert.equal(a.approval_expires_at, T + SEC + REMOTE_TOKEN_TTL_MS);
  assert.ok(a.approval_expires_at! <= r.clock.now + 5 * MIN);
  const stored = getToken(r.db, tokenHash(card.token))!;
  assert.deepEqual([stored.action_kind, stored.action_id, stored.payload_sha256, stored.allowed, stored.message_ref, stored.consumed_at],
    ["external_action", ACTION, H, ["deny", "pause"], REF, null]);

  const note = row<{ status: string; ref: string; title: string; body: string; card_json: string }>(r.db, "SELECT status, ref, title, body, card_json FROM notifications WHERE dedupe_key = ? AND channel = 'slack'", `ea:${ACTION}`);
  assert.deepEqual([note.status, note.ref], ["sent", REF]);
  assert.ok(!`${note.title}${note.body}${note.card_json}`.includes("example.test") && !note.card_json.includes(card.token), "the queued row carries no recipient and no token");
  assert.ok(!JSON.stringify(r.db.prepare("SELECT * FROM remote_tokens").all()).includes(card.token), "only the token's hash is stored");

  // Nothing more is posted for the same send, pass after pass.
  r.clock.now += 5 * SEC;
  await r.tick();
  r.clock.now += 5 * SEC;
  await r.tick();
  assert.equal(r.slack.calls("chat.postMessage").length, 1);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?", `ea:${ACTION}`), 1);
});

test("a card waits while Slack is not connected, is not posted for a send already decided, and a failed post is retried later a few times", async () => {
  // Not connected yet (no hello): the row stays queued and nothing is posted, because a press could not come back.
  const waiting = await rig({ connect: false });
  seedHold(waiting.db);
  await waiting.tick();
  assert.equal(waiting.slack.calls("chat.postMessage").length, 0);
  assert.equal(row<{ status: string }>(waiting.db, "SELECT status FROM notifications WHERE channel = 'slack'").status, "queued");
  assert.equal(waiting.state.drain.held, 1);
  waiting.slack.socket().hello();
  waiting.clock.now += SEC;
  await waiting.tick();
  assert.equal(waiting.slack.calls("chat.postMessage").length, 1);

  // Decided on the computer between the scan and the drain: no card.
  const decided = await rig();
  seedHold(decided.db);
  decided.daemon.tick("watchdog");
  await decided.daemon.settle();
  decided.db.prepare("UPDATE external_actions SET status = 'denied' WHERE action_id = ?").run(ACTION);
  decided.daemon.tick("notify");
  await decided.daemon.settle();
  assert.equal(decided.slack.calls("chat.postMessage").length, 0);
  assert.deepEqual(row<{ status: string; error: string }>(decided.db, "SELECT status, error FROM notifications WHERE channel = 'slack'"), { status: "suppressed", error: "acked" });

  // Slack refuses the post: the row fails with a fixed sentence, the token is retired, and the card is queued again
  // only after ten minutes, at most three more times.
  const failing = await rig();
  failing.slack.answer("chat.postMessage", { ok: false, error: "channel_not_found" });
  seedHold(failing.db);
  await failing.tick();
  assert.deepEqual(row<{ status: string; error: string }>(failing.db, "SELECT status, error FROM notifications WHERE channel = 'slack'"), { status: "failed", error: "Slack answered with an error (channel_not_found)." });
  assert.equal(count(failing.db, "SELECT COUNT(*) AS n FROM remote_tokens WHERE consumed_at IS NULL"), 0, "the token of a card that was never posted cannot be used");
  assert.equal(failing.action().approval_token_hash, null);
  for (let i = 0; i < 5; i++) {
    failing.clock.now += 5 * SEC;
    await failing.tick();
  }
  assert.equal(failing.slack.calls("chat.postMessage").length, 1, "not hammered every pass");
  for (let i = 0; i < 6; i++) {
    failing.clock.now += 11 * MIN;
    await failing.tick();
  }
  assert.equal(failing.slack.calls("chat.postMessage").length, 4, "the first try and three more");
  assert.equal(count(failing.db, "SELECT COUNT(*) AS n FROM notifications WHERE channel = 'slack' AND status = 'failed'"), 4);
});

// ---- approve --------------------------------------------------------------------------------------------------------

test("a tap on Approve records the person's remote decision, approves the send once, tells the session, and replaces the card", async () => {
  const wake = fakeWake({ now: () => T + 30 * SEC });
  const r = await withCard({ ctx: { wake: wake.deps, push: { waitMs: 2_000 } } });
  r.clock.now = T + 30 * SEC;
  await r.press({ button: "approve", token: r.token });

  const conf = row<{ confirmation_id: string; kind: string; what: string; actor: string; method: string; via: string; decided_at: number; bound_to: string }>(r.db, "SELECT * FROM human_confirmations WHERE actor = 'human_remote'");
  assert.deepEqual([conf.kind, conf.actor, conf.method, conf.via, conf.decided_at, conf.bound_to], ["action_approve", "human_remote", "remote_token", "slack", T + 30 * SEC, ACTION]);
  assert.equal(conf.what, relaxWhat("action_approve", { action_id: ACTION, payload_sha256: H }));
  const a = r.action();
  assert.deepEqual([a.status, a.approved_by, a.approval_method, a.approved_via, a.approval_proof_id, a.approved_at], ["approved", "human_remote", "remote_token", "slack", conf.confirmation_id, T + 30 * SEC]);

  // The card is replaced by one line, and the notice for the send is acknowledged.
  assert.equal(r.updates().length, 1);
  assert.deepEqual([r.updates()[0].json!.channel, r.updates()[0].json!.ts, updateText(r.updates()[0])], [CHANNEL, FIRST_TS, APPROVED_TEXT]);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE action_id = ? AND acked_at IS NULL", ACTION), 0);
  const spent = getToken(r.db, tokenHash(r.token))!;
  assert.deepEqual([spent.consumed_at, spent.consumed_by, spent.decision], [T + 30 * SEC, APPROVER, "approve"]);

  // The session that held the send is told to retry, and (active push is on) woken.
  const msg = row<{ to_session_id: string; body: string; mode: string }>(r.db, "SELECT to_session_id, body, mode FROM mailbox_messages");
  assert.deepEqual([msg.to_session_id, msg.mode], [SESSION, "next_turn"]);
  assert.equal(msg.body, approvedSteerText(ACTION));
  assert.equal(msg.body, "The send you were holding (ea_0123456789ab) was approved. Retry the same call now; it is allowed once.");
  assert.deepEqual(wake.runs.map((x) => [x.cmd, x.args[0], x.args[2]]), [["codex", "queue", SESSION]]);

  // The proof verifies through align-d's verifier: the retry is let through once, and only once.
  assert.equal(takeApproval(r.db, r.verifier, SESSION, H, "call_retry_1", T + 40 * SEC), ACTION);
  assert.equal(takeApproval(r.db, r.verifier, SESSION, H, "call_retry_2", T + 41 * SEC), null);

  // A replay of the same press changes nothing.
  const before = JSON.stringify([r.db.prepare("SELECT * FROM human_confirmations").all(), r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM remote_tokens").all()]);
  await r.press({ button: "approve", token: r.token });
  await r.press({ button: "deny", token: r.token });
  assert.equal(JSON.stringify([r.db.prepare("SELECT * FROM human_confirmations").all(), r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM remote_tokens").all()]), before);
  assert.equal(r.updates().length, 1, "the result line of the real decision is not overwritten");
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM mailbox_messages"), 1);
  assert.deepEqual(r.notify.shown.map((s) => s.title), [APPROVERS_CHANGED_TITLE], "the one notice is the first-setup one; a replay by the approver raises none");
});

test("Approve tells the session to retry even when it already got two steering messages in the last ten minutes", async () => {
  const r = await withCard();
  // Two messages inside ten minutes (two automatic fix requests, say): the session is at the round limit, so one more
  // ordinary message would be refused.
  const say = (message: string, at: number, force = false) => steer(r.db, { target: { session_id: SESSION }, mode: "next_turn", message, ...(force ? { force } : {}) }, at);
  say("Synthetic fix request one.", T + 5 * SEC);
  say("Synthetic fix request two.", T + 6 * SEC);
  assert.throws(() => say("Synthetic third message.", T + 7 * SEC), (err: unknown) => err instanceof SteerError && err.code === "round_limit");
  r.clock.now = T + 30 * SEC;
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "approved");
  // The person's approval is not an ordinary message: the session is told to retry, and the card says so.
  const msgs = r.db.prepare("SELECT body, mode, status FROM mailbox_messages WHERE to_session_id = ? ORDER BY created_at, rowid").all(SESSION).map((m) => ({ ...m }));
  assert.deepEqual(msgs.map((m) => m.body), ["Synthetic fix request one.", "Synthetic fix request two.", approvedSteerText(ACTION)]);
  assert.deepEqual([msgs[2].mode, msgs[2].status], ["next_turn", "pending"]);
  assert.equal(updateText(r.updates()[0]), APPROVED_TEXT);
  assert.notEqual(APPROVED_TEXT, APPROVED_NO_STEER_TEXT);
});

test("without active push the approved session reads its message at its next turn; a session that is gone gets none", async () => {
  const r = await withCard();
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "approved");
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM mailbox_messages WHERE to_session_id = ? AND status = 'pending'", SESSION), 1);
  assert.equal(updateText(r.updates()[0]), APPROVED_TEXT);

  const gone = await rig();
  seedSession(gone.db, { session_id: SESSION, harness: "codex", status: "ended" });
  seedHold(gone.db);
  await gone.tick();
  await gone.press({ button: "approve", token: gone.cards()[0].token });
  assert.equal(gone.action().status, "approved");
  assert.equal(count(gone.db, "SELECT COUNT(*) AS n FROM mailbox_messages"), 0);
  assert.equal(updateText(gone.updates()[0]), APPROVED_NO_STEER_TEXT);
});

test("after align-d restarts, an unused remote approval no longer verifies, and an old card gets a fresh one instead of approving", async () => {
  const first = await withCard();
  await first.press({ button: "approve", token: first.token });
  assert.equal(first.action().status, "approved");
  // A new process has a new key: the approval stored by the old one is not accepted for the retry.
  const restartedKey = newTokenKey(counterBytes(77));
  const restarted = anyVerifier(first.pinned, remoteVerifier(restartedKey));
  assert.equal(takeApproval(first.db, restarted, SESSION, H, "call_retry_1", T + 40 * SEC), null);
  assert.equal(first.action().status, "approved", "the row is left as it is; it simply does not count");
  assert.equal(takeApproval(first.db, first.verifier, SESSION, H, "call_retry_1", T + 41 * SEC), ACTION, "the process that approved it still accepts it");

  // A card posted before the restart, pressed after it: its token was made with the old key.
  const old = await withCard();
  await old.mc.close();
  const next = await rig({ db: old.db, home: old.home, seed: 501 });
  next.clock.now = T + 2 * MIN;
  await next.press({ button: "approve", token: old.token });
  assert.equal(next.action().status, "pending_approval", "nothing was approved");
  assert.equal(count(next.db, REMOTE_DECISIONS), 0);
  assert.equal(next.cards().length, 1, "a fresh card was posted by the new process");
  assert.equal(updateText(next.updates()[0]), EXPIRED_REFRESHED_TEXT);
  assert.equal(getToken(next.db, tokenHash(old.token))!.decision, "retired");
  // The fresh card approves.
  await next.press({ button: "approve", token: next.cards()[0].token });
  assert.equal(next.action().status, "approved");
  assert.equal(takeApproval(next.db, next.verifier, SESSION, H, "call_retry_3", T + 3 * MIN), ACTION);
});

// ---- refusals -------------------------------------------------------------------------------------------------------

test("a press by someone who is not an approver changes nothing, leaves the card alone, and raises one notice on the desktop and the terminal badge", async () => {
  const r = await withCard();
  const before = JSON.stringify([r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM remote_tokens").all()]);
  await r.press({ button: "approve", token: r.token, user: STRANGER });
  await r.press({ button: "deny", token: r.token, user: STRANGER });
  await r.press({ button: "pause", token: r.token, user: STRANGER });
  assert.equal(JSON.stringify([r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM remote_tokens").all()]), before);
  assert.equal(r.action().status, "pending_approval");
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  assert.equal(r.updates().length, 0, "someone who may not decide cannot take the card away either");
  const notices = r.db.prepare("SELECT title, severity, channel, body FROM notifications WHERE dedupe_key = 'remote:refused:slack' ORDER BY channel").all() as { title: string; severity: string; channel: string; body: string }[];
  // Three presses, one notice: a banner, and a row for the terminal badge, which the desktop's hourly limit and a
  // desktop that shows no banners do not take away.
  assert.deepEqual(notices.map((n) => [n.title, n.severity, n.channel]), [[REFUSED_PRESS_TITLE, "high", "desktop"], [REFUSED_PRESS_TITLE, "high", "terminal"]]);
  assert.equal(REFUSED_PRESS_TITLE, "A Slack button press was refused");
  assert.ok(notices.every((n) => !n.body.includes(STRANGER)), "the notice names nobody");
  r.clock.now += SEC;
  await r.tick();
  assert.deepEqual(r.notify.shown.map((s) => s.title), [APPROVERS_CHANGED_TITLE, REFUSED_PRESS_TITLE]);
  // The approver can still decide on the same card.
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "approved");
});

/** handleDecision's deps, by hand, for presses the Slack transport itself would never hand over. */
function directDeps(r: Rig, over: Partial<DecisionDeps> = {}): { deps: DecisionDeps; resolved: [string, string][]; refreshed: RemoteTokenRow[] } {
  const resolved: [string, string][] = [];
  const refreshed: RemoteTokenRow[] = [];
  return {
    resolved, refreshed,
    deps: {
      db: r.db, home: r.home, key: r.key, verifier: r.verifier,
      allowlist: (kind) => (kind === "slack" ? { team_id: TEAM, users: new Set([APPROVER]) } : null),
      dispatch: null, wake: null,
      resolve: async (ref, text) => { resolved.push([ref, text]); },
      refresh: async (row) => { refreshed.push(row); return false; },
      ...over,
    },
  };
}

const event = (token: string, over: Partial<RemoteDecisionEvent> = {}): RemoteDecisionEvent => ({
  transport: "slack", actor_id: APPROVER, action_id: ACTION, approval_token: token, decision: "approve", received_at: T, team_id: TEAM, message_ref: REF, ...over,
});

test("handleDecision refuses another workspace, a transport that is not set up, and a card align-d did not post", async () => {
  const r = await withCard();
  const d = directDeps(r);
  const untouched = (): void => {
    assert.equal(r.action().status, "pending_approval");
    assert.equal(getToken(r.db, tokenHash(r.token))!.consumed_at, null);
    assert.deepEqual(d.resolved, []);
  };
  const refused = { applied: false, result: INVALID_BUTTON_TEXT };
  assert.equal(INVALID_BUTTON_TEXT, "This button is no longer valid.");

  // The right user id from another workspace.
  assert.deepEqual(await handleDecision(event(r.token, { team_id: "T0OTHER001" }), d.deps, T + 5 * SEC), refused);
  assert.deepEqual(await handleDecision(event(r.token, { team_id: null }), d.deps, T + 5 * SEC), refused);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'remote:refused:slack' AND channel = 'desktop'"), 1);
  untouched();
  // A transport with no configuration: refused before the token is looked at.
  assert.deepEqual(await handleDecision(event(r.token, { transport: "telegram" }), d.deps, T + 5 * SEC), refused);
  untouched();
  // A real token on a message align-d did not post it as.
  assert.deepEqual(await handleDecision(event(r.token, { message_ref: `${CHANNEL}:1700000000.999999` }), d.deps, T + 5 * SEC), refused);
  untouched();
  // A token for this action that was never bound to any message.
  const loose = mintToken(r.db, r.key, { transport: "slack", action_kind: "external_action", action_id: ACTION, payload_sha256: H, allowed: ["approve"] }, T + 2 * SEC, counterBytes(4242));
  assert.deepEqual(await handleDecision(event(loose), d.deps, T + 5 * SEC), refused);
  // A button the card did not offer, a forged token, text that is no token.
  assert.deepEqual(await handleDecision(event(r.token, { decision: "failover" }), d.deps, T + 5 * SEC), refused);
  assert.deepEqual(await handleDecision(event(`${r.token.slice(0, -1)}${r.token.endsWith("A") ? "B" : "A"}`), d.deps, T + 5 * SEC), refused);
  assert.deepEqual(await handleDecision(event("not a token"), d.deps, T + 5 * SEC), refused);
  assert.deepEqual(await handleDecision(null as unknown as RemoteDecisionEvent, d.deps, T + 5 * SEC), refused);
  untouched();
  assert.deepEqual(d.refreshed, [], "none of these asks for a fresh card");
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  // The real press still works afterwards.
  assert.deepEqual(await handleDecision(event(r.token), d.deps, T + 6 * SEC), { applied: true, result: APPROVED_TEXT });
  assert.deepEqual(d.resolved, [[REF, APPROVED_TEXT]]);
});

test("when the held send changed after the card was posted, Approve approves nothing and a fresh card shows the new content", async () => {
  const r = await withCard();
  r.db.prepare("UPDATE external_actions SET payload_sha256 = ?, subject_or_summary = ? WHERE action_id = ?").run(H2, "rm -rf build dist", ACTION);
  r.clock.now = T + 20 * SEC;
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "pending_approval");
  assert.equal(r.action().approved_by, null);
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM mailbox_messages"), 0);
  assert.equal(updateText(r.updates()[0]), CHANGED_REFRESHED_TEXT);
  assert.equal(r.cards().length, 2);
  assert.ok(r.cards()[1].section.includes("What: rm -rf build dist"));
  assert.equal(getToken(r.db, tokenHash(r.cards()[1].token))!.payload_sha256, H2);
  // The old card's token is spent, so it cannot approve the new content either.
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "pending_approval");
  // The fresh card approves what it showed.
  await r.press({ button: "approve", token: r.cards()[1].token, ts: SECOND_TS });
  assert.equal(r.action().status, "approved");
  assert.equal(takeApproval(r.db, r.verifier, SESSION, H, "call_old", T + 30 * SEC), null, "not the content of the first card");
  assert.equal(takeApproval(r.db, r.verifier, SESSION, H2, "call_new", T + 31 * SEC), ACTION);
});

test("a card that leaves out any part of the send approves nothing: not its own buttons, and not an Approve an older card or a program made", async () => {
  const r = await rig();
  seedHold(r.db, EMAIL);
  await r.tick();
  const [card] = r.cards();
  assert.match(card.section, /Not on this card: the full address, the text\nNothing was sent\. To see all of it and approve it, run align approve-action ea_0123456789ab on your computer\. You can deny it here\./);
  await r.press({ button: "approve", token: card.token });
  assert.equal(r.action().status, "pending_approval");
  // A token that allows Approve, as a card posted by an earlier version of Align has.
  const older = mintToken(r.db, r.key, { transport: "slack", action_kind: "external_action", action_id: ACTION, payload_sha256: H, allowed: ["approve", "deny", "pause"] }, T + 2 * SEC, counterBytes(4243));
  bindMessage(r.db, older, `${CHANNEL}:${SECOND_TS}`);
  const d = directDeps(r);
  assert.deepEqual(await handleDecision(event(older, { message_ref: `${CHANNEL}:${SECOND_TS}` }), d.deps, T + 5 * SEC), { applied: false, result: NOT_ON_CARD_TEXT });
  assert.equal(r.action().status, "pending_approval");
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  await r.press({ button: "deny", token: card.token });
  assert.equal(r.action().status, "denied");
});

test("a tap one millisecond after the card expired approves nothing and posts a fresh card; a second tap on the old card does nothing", async () => {
  const r = await withCard();
  r.clock.now = T + SEC + REMOTE_TOKEN_TTL_MS + 1;
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.action().status, "pending_approval");
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  assert.equal(r.slack.calls("chat.postMessage").length, 2, "a fresh card");
  assert.deepEqual([r.updates().length, r.updates()[0].json!.ts, updateText(r.updates()[0])], [1, FIRST_TS, EXPIRED_REFRESHED_TEXT]);
  const fresh = r.cards()[1];
  assert.notEqual(fresh.token, r.token);
  assert.equal(r.action().approval_token_hash, tokenHash(fresh.token));
  assert.equal(r.action().approval_expires_at, r.clock.now + REMOTE_TOKEN_TTL_MS);
  await r.press({ button: "approve", token: r.token });
  assert.equal(r.slack.calls("chat.postMessage").length, 2, "one fresh card per expired card");
  assert.equal(r.updates().length, 1);
  await r.press({ button: "approve", token: fresh.token, ts: SECOND_TS });
  assert.equal(r.action().status, "approved");

  // At the last valid millisecond the card still approves.
  const edge = await withCard();
  edge.clock.now = T + SEC + REMOTE_TOKEN_TTL_MS;
  await edge.press({ button: "approve", token: edge.token });
  assert.equal(edge.action().status, "approved");
  // Expired, and the send was decided meanwhile: no fresh card, and the old one says so.
  const late = await withCard();
  late.db.prepare("UPDATE external_actions SET status = 'denied' WHERE action_id = ?").run(ACTION);
  late.clock.now = T + SEC + REMOTE_TOKEN_TTL_MS + 1;
  await late.press({ button: "approve", token: late.token });
  assert.equal(late.slack.calls("chat.postMessage").length, 1);
  assert.equal(updateText(late.updates()[0]), EXPIRED_TEXT);
  // Expired, pressed by a stranger: nothing at all.
  const strange = await withCard();
  strange.clock.now = T + SEC + REMOTE_TOKEN_TTL_MS + 1;
  await strange.press({ button: "approve", token: strange.token, user: STRANGER });
  assert.deepEqual([strange.slack.calls("chat.postMessage").length, strange.updates().length], [1, 0]);
});

// ---- deny, pause ----------------------------------------------------------------------------------------------------

test("Deny marks the send denied; Approve on a send already decided says it is no longer waiting", async () => {
  const r = await withCard();
  await r.press({ button: "deny", token: r.token });
  assert.equal(r.action().status, "denied");
  assert.equal(updateText(r.updates()[0]), DENIED_TEXT);
  assert.equal(count(r.db, REMOTE_DECISIONS), 0, "a denial tightens, so it needs no proof");
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM mailbox_messages"), 0);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE action_id = ? AND acked_at IS NULL", ACTION), 0);

  const decided = await withCard();
  decided.db.prepare("UPDATE external_actions SET status = 'denied' WHERE action_id = ?").run(ACTION);
  await decided.press({ button: "approve", token: decided.token });
  assert.equal(decided.action().status, "denied");
  assert.equal(updateText(decided.updates()[0]), NOT_WAITING_TEXT);
  assert.equal(count(decided.db, REMOTE_DECISIONS), 0);
});

test("Pause latches every live session of the mission and leaves the send held", async () => {
  const r = await rig();
  const mission = String(seedMission(r.db).mission_id);
  seedSession(r.db, { session_id: SESSION, harness: "codex", status: "idle", mission_id: mission });
  seedSession(r.db, { session_id: "ses_synthetic_2", harness: "claude-code", status: "active", mission_id: mission });
  seedSession(r.db, { session_id: "ses_synthetic_other", harness: "claude-code", status: "active", repo_root: "/synthetic/other-work" });
  seedHold(r.db, { mission_id: mission });
  await r.tick();
  assert.deepEqual(r.cards()[0].buttons.map((b) => b.label), ["Approve", "Deny", "Pause mission"]);
  await r.press({ button: "pause", token: r.cards()[0].token });
  const sessions = r.db.prepare("SELECT session_id, status, paused_by FROM sessions ORDER BY session_id").all() as { session_id: string; status: string; paused_by: string | null }[];
  assert.deepEqual(sessions.map((s) => [s.session_id, s.status, s.paused_by]), [[SESSION, "paused", "human_remote"], ["ses_synthetic_2", "paused", "human_remote"], ["ses_synthetic_other", "active", null]]);
  const latches = r.db.prepare("SELECT session_id, paused, reason FROM latches ORDER BY session_id").all() as { session_id: string; paused: number; reason: string }[];
  assert.deepEqual(latches.map((l) => [l.session_id, l.paused, l.reason]), [[SESSION, 1, "Paused from Slack"], ["ses_synthetic_2", 1, "Paused from Slack"]]);
  assert.equal(r.action().status, "pending_approval", "nothing was sent and nothing was approved");
  assert.equal(updateText(r.updates()[0]), PAUSED_TEXT);
  assert.match(PAUSED_TEXT, /the send is still held/);
  assert.match(PAUSED_TEXT, /align supervise control with action resume/);
  assert.equal(count(r.db, REMOTE_DECISIONS), 0);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE action_id = ? AND acked_at IS NOT NULL", ACTION), 0, "the send still waits, so its notices stay open");
  // The card is spent: it cannot approve afterwards. The person decides the send on their computer.
  await r.press({ button: "approve", token: r.cards()[0].token });
  assert.equal(r.action().status, "pending_approval");

  // With no mission, the one session that held the send is paused.
  const solo = await withCard();
  await solo.press({ button: "pause", token: solo.token });
  assert.deepEqual(row<{ status: string; paused_by: string }>(solo.db, "SELECT status, paused_by FROM sessions WHERE session_id = ?", SESSION), { status: "paused", paused_by: "human_remote" });

  // Pause on a card whose send was decided on the computer meanwhile: the sessions are paused, and the line does not
  // claim the send is still held.
  const decided = await withCard();
  decided.db.prepare("UPDATE external_actions SET status = 'denied' WHERE action_id = ?").run(ACTION);
  await decided.press({ button: "pause", token: decided.token });
  assert.equal(row<{ status: string }>(decided.db, "SELECT status FROM sessions WHERE session_id = ?", SESSION).status, "paused");
  assert.equal(updateText(decided.updates()[0]), PAUSED_SESSIONS_TEXT);
});

// ---- failover, Mission Pass, test -----------------------------------------------------------------------------------

/** A prompted failover of a synthetic mission from Claude Code to Codex, with its notice queued. */
function seedFailover(r: Rig): { id: string; mission: string } {
  const mission = String(seedMission(r.db).mission_id);
  seedSession(r.db, { session_id: "ses_synthetic_stopped", harness: "claude-code", status: "idle", mission_id: mission });
  const opened = openFailover(r.db, { session_id: "ses_synthetic_stopped", mission_id: mission, from_harness: "claude-code", reason: "usage_limit", detail: "" }, T);
  assert.ok(opened);
  const prompted = setFailoverTarget(r.db, opened.failover_id, "codex", T);
  enqueueNotification(r.db, failoverNotice(prompted, "relay-refactor", "codex"), T);
  return { id: opened.failover_id, mission };
}

test("a failover card: Hold keeps the mission where it is, Switch hands it over once, both recorded as the person's remote decision", async () => {
  const held = await rig();
  const one = seedFailover(held);
  await held.tick();
  const card = held.cards()[0];
  assert.equal(card.header, "Claude Code reached its usage limit");
  assert.deepEqual(card.buttons.map((b) => [b.id, b.label]), [["failover", "Switch to Codex"], ["deny", "Hold"]]);
  assert.equal(card.block_id, one.id);
  assert.equal(getToken(held.db, tokenHash(card.token))!.action_kind, "failover");
  await held.press({ button: "deny", token: card.token, action_id: one.id });
  const row1 = getFailover(held.db, one.id)!;
  assert.deepEqual([row1.status, row1.decided_by, row1.decided_via], ["held", "human_remote", "slack"]);
  assert.equal(updateText(held.updates()[0]), FAILOVER_HELD_TEXT);

  const calls: { mission_id: string; harness: string }[] = [];
  const dispatch: FailoverDispatch = async (_db, input) => {
    calls.push({ mission_id: input.mission_id, harness: input.harness });
    return { ok: true, note: "Handed to Codex (synthetic).", session_id: null };
  };
  const sw = await rig({ ports: { dispatch } });
  const two = seedFailover(sw);
  await sw.tick();
  const token = sw.cards()[0].token;
  await sw.press({ button: "failover", token, action_id: two.id });
  await sw.press({ button: "failover", token, action_id: two.id });
  const row2 = getFailover(sw.db, two.id)!;
  assert.deepEqual([row2.status, row2.to_harness, row2.decided_by, row2.decided_via], ["dispatched", "codex", "human_remote", "slack"]);
  assert.deepEqual(calls, [{ mission_id: two.mission, harness: "codex" }], "a double tap hands the task over once");
  assert.equal(updateText(sw.updates()[0]), "Handed to Codex (synthetic).");
  assert.equal(sw.updates().length, 1);

  // Decided on the computer first: the card says so and nothing is handed over.
  const late = await rig({ ports: { dispatch } });
  const three = seedFailover(late);
  await late.tick();
  late.db.prepare("UPDATE failovers SET status = 'held', decided_by = 'human_cli', decided_at = ? WHERE failover_id = ?").run(T + 2 * SEC, three.id);
  await late.press({ button: "failover", token: late.cards()[0].token, action_id: three.id });
  assert.equal(getFailover(late.db, three.id)!.decided_by, "human_cli");
  assert.equal(calls.length, 1);

  // The row was given another target after the card was posted. The card says "Switch to Codex"; a tap on it is not an
  // answer to what the row now asks, so nothing is handed over, the row stays open, and the card says what happened.
  const moved = await rig({ ports: { dispatch } });
  const five = seedFailover(moved);
  await moved.tick();
  assert.deepEqual(moved.cards()[0].buttons.map((b) => b.label), ["Switch to Codex", "Hold"]);
  assert.equal(setFailoverTarget(moved.db, five.id, "antigravity", T + 2 * SEC).to_harness, "antigravity");
  moved.clock.now = T + 3 * SEC;
  await moved.press({ button: "failover", token: moved.cards()[0].token, action_id: five.id });
  const row5 = getFailover(moved.db, five.id)!;
  assert.deepEqual([row5.status, row5.to_harness, row5.decided_by, row5.decided_via, row5.decided_at], ["prompted", "antigravity", null, null, null]);
  assert.equal(calls.length, 1, "nothing was handed to an app the card did not name");
  assert.equal(updateText(moved.updates()[0]), CHANGED_TEXT);
  assert.equal(CHANGED_TEXT, "What this card asked about changed after it was posted. Nothing was approved.");
  assert.equal(count(moved.db, REMOTE_DECISIONS), 0, "no decision of the person was recorded");

  // No failover card offers Pause today. A token that did allow it pauses the mission's sessions and decides nothing.
  const p = await rig();
  const four = seedFailover(p);
  const fo = getFailover(p.db, four.id)!;
  const pauseToken = mintToken(p.db, p.key, { transport: "slack", action_kind: "failover", action_id: four.id, payload_sha256: failoverPayloadSha256(fo, fo.to_harness), allowed: ["failover", "deny", "pause"] }, T + SEC, counterBytes(6));
  bindMessage(p.db, pauseToken, REF);
  const direct = directDeps(p);
  assert.deepEqual(await handleDecision(event(pauseToken, { action_id: four.id, decision: "pause" }), direct.deps, T + 2 * SEC), { applied: true, result: PAUSED_SESSIONS_TEXT });
  assert.deepEqual(row<{ status: string; paused_by: string }>(p.db, "SELECT status, paused_by FROM sessions WHERE session_id = 'ses_synthetic_stopped'"), { status: "paused", paused_by: "human_remote" });
  assert.equal(getFailover(p.db, four.id)!.status, "prompted", "the failover itself is not decided by a pause");
});

test("a Mission Pass card grants the pass through the relax path, as the person's remote decision", async () => {
  const r = await rig();
  const mission = String(seedMission(r.db).mission_id);
  const pass = { kind: "mission_pass" as const, mission_id: mission, until: T + 4 * 3_600_000 };
  enqueueNotification(r.db, {
    dedupe_key: `pass:${mission}`, source_type: "attention", severity: "high", title: "Mission Pass requested", body: "A synthetic request.", mission_id: mission, channels: ["slack"],
    card: { action_kind: "relax", action_id: relaxActionId(pass), payload_sha256: sha(relaxWhat("mission_pass", { mission_id: mission, until: pass.until })),
      buttons: [{ id: "approve", label: "Grant pass" }, { id: "deny", label: "Deny" }], checks: [] },
  }, T);
  await r.tick();
  const card = r.cards()[0];
  assert.deepEqual([card.header, card.buttons.map((b) => b.id)], ["Mission Pass requested", ["approve", "deny"]]);
  assert.equal(passUntil(r.db, r.verifier, mission, T + 10 * SEC), null);
  await r.press({ button: "approve", token: card.token, action_id: relaxActionId(pass) });
  const m = row<{ mission_pass_until: number; mission_pass_set_by: string; mission_pass_via: string }>(r.db, "SELECT mission_pass_until, mission_pass_set_by, mission_pass_via FROM missions WHERE mission_id = ?", mission);
  assert.deepEqual(m, { mission_pass_until: pass.until, mission_pass_set_by: "human_remote", mission_pass_via: "slack" });
  assert.equal(passUntil(r.db, r.verifier, mission, T + 10 * SEC), pass.until, "the pass reads as granted with align-d's verifier");
  assert.equal(passUntil(r.db, anyVerifier(r.pinned, remoteVerifier(newTokenKey(counterBytes(31)))), mission, T + 10 * SEC), null, "and stops counting when align-d restarts");
  assert.equal(updateText(r.updates()[0]), PASS_GRANTED_TEXT);
  const conf = row<{ kind: string; actor: string; method: string; via: string }>(r.db, "SELECT kind, actor, method, via FROM human_confirmations WHERE actor = 'human_remote'");
  assert.deepEqual(conf, { kind: "mission_pass", actor: "human_remote", method: "remote_token", via: "slack" });

  // A token whose payload hash is not the hash of the request its action id names grants nothing: the action id says
  // which mission and until when, and the hash must be of exactly that.
  const other = await rig();
  const mission2 = String(seedMission(other.db).mission_id);
  const pass2 = { kind: "mission_pass" as const, mission_id: mission2, until: T + 4 * 3_600_000 };
  const mismatched = mintToken(other.db, other.key, {
    transport: "slack", action_kind: "relax", action_id: relaxActionId(pass2), payload_sha256: sha("synthetic other request"), allowed: ["approve", "deny"],
  }, T + SEC, counterBytes(7));
  bindMessage(other.db, mismatched, REF);
  const direct = directDeps(other);
  const out = await handleDecision(event(mismatched, { action_id: relaxActionId(pass2), decision: "approve" }), direct.deps, T + 2 * SEC);
  assert.equal(out.applied, false);
  assert.notEqual(out.result, PASS_GRANTED_TEXT);
  assert.equal(passUntil(other.db, other.verifier, mission2, T + 10 * SEC), null);
  assert.deepEqual(row<{ mission_pass_until: number | null; mission_pass_set_by: string | null }>(other.db, "SELECT mission_pass_until, mission_pass_set_by FROM missions WHERE mission_id = ?", mission2),
    { mission_pass_until: null, mission_pass_set_by: null });
  assert.equal(count(other.db, REMOTE_DECISIONS), 0, "no decision of the person was recorded");
  // The same token with the right hash is granted, so the refusal above is the hash and nothing else.
  const matched = mintToken(other.db, other.key, {
    transport: "slack", action_kind: "relax", action_id: relaxActionId(pass2), payload_sha256: sha(relaxWhat("mission_pass", { mission_id: mission2, until: pass2.until })), allowed: ["approve", "deny"],
  }, T + SEC, counterBytes(8));
  bindMessage(other.db, matched, `${CHANNEL}:${SECOND_TS}`);
  assert.deepEqual(await handleDecision(event(matched, { action_id: relaxActionId(pass2), decision: "approve", message_ref: `${CHANNEL}:${SECOND_TS}` }), direct.deps, T + 3 * SEC), { applied: true, result: PASS_GRANTED_TEXT });
  assert.equal(count(other.db, REMOTE_DECISIONS), 1);
});

test("a Mission Pass granted from Slack stays in the lock mirror when the lock watch or the worker reap rewrites it", async () => {
  // align-d lists passes in the mirror with its joined verifier (the pinned key and this process's remote key). The
  // hooks read that mirror when align-d answers late, so a writer that used the pinned key alone would drop the pass
  // and refuse gated edits the live pass allows.
  const r = await rig();
  const mission = String(seedMission(r.db).mission_id);
  setMode(r.db, { scope: "mission", target_id: mission, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T, "linux");
  const pass = { kind: "mission_pass" as const, mission_id: mission, until: T + 4 * 3_600_000 };
  enqueueNotification(r.db, {
    dedupe_key: `pass:${mission}`, source_type: "attention", severity: "high", title: "Mission Pass requested", body: "A synthetic request.", mission_id: mission, channels: ["slack"],
    card: { action_kind: "relax", action_id: relaxActionId(pass), payload_sha256: sha(relaxWhat("mission_pass", { mission_id: mission, until: pass.until })),
      buttons: [{ id: "approve", label: "Grant pass" }, { id: "deny", label: "Deny" }], checks: [] },
  }, T);
  await r.tick();
  await r.press({ button: "approve", token: r.cards()[0].token, action_id: relaxActionId(pass) });
  const now = T + 10 * SEC;
  assert.equal(passUntil(r.db, r.verifier, mission, now), pass.until);
  assert.deepEqual(lockMirrorContent(r.db, r.pinned, now)?.passes ?? [], [], "the pinned key alone does not list a pass granted from Slack");
  const listed = (): string[] =>
    (JSON.parse(fs.readFileSync(path.join(r.home, LOCK_MIRROR), "utf8")) as { passes: { mission_id: string }[] }).passes.map((p) => p.mission_id);

  // The lock watch: started with the pinned key, as align-d starts it, then given align-d's verifier for the mirror.
  // A short session lock ends, so the watch rewrites the mirror.
  setMode(r.db, { scope: "session", target_id: "ses_synthetic_short", mode: "gated", allow_docs: false, protect_main: true, expires_at: now + MIN, reason: null, set_by: "human_cli" }, now, "linux");
  writeLockMirror(r.db, r.home, r.verifier, now);
  assert.deepEqual(listed(), [mission]);
  const watch = startLockWatch({ db: r.db, home: r.home, base: r.pinned, intervalMs: null, now: () => now, log: () => {} });
  try {
    watch.useMirrorVerifier(r.verifier);
    const out = watch.reconcile(now + 2 * MIN);
    assert.equal(out.left.length, 1, "the short lock ended, so the watch rewrote the mirror");
    assert.deepEqual(listed(), [mission], "the lock watch's rewrite still lists the pass");
  } finally {
    watch.stop();
  }

  // The reap: a worker still running whose draft-only lock is due is locked again, and the mirror is rewritten with
  // the verifier align-d passes, both at align-d's start (reapSpawned) and from the dispatch tick (deps.verifier).
  const worker = (pid: number, dispatch_id: string): string => {
    const id = String(seedSession(r.db, { harness: "claude-code", mission_id: mission, started_at: now, last_active_at: now + 2 * MIN }).session_id);
    setMode(r.db, { scope: "session", target_id: id, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: now + SPAWN_LOCK_RENEW_MS - MIN, reason: "Align started a Claude Code worker", set_by: "auto_policy" }, now, "linux");
    r.db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(dispatch_id, mission, "claude-code", "0".repeat(64), "Synthetic.", "spawn", "linked", id, null, pid, now, now);
    return id;
  };
  const renewed = (id: string): number => count(r.db, "SELECT COUNT(*) AS n FROM scope_modes WHERE scope = 'session' AND target_id = ? AND set_by = 'auto_policy'", id);
  const alive = (pid: number): boolean => pid === 7301 || pid === 7302;
  const first = worker(7301, "dp_0a1b2c3d00000077");
  writeLockMirror(r.db, r.home, r.pinned, now);
  assert.deepEqual(listed(), [], "a mirror written with the pinned key alone");
  assert.equal(reapSpawned(r.db, r.home, now + 3 * MIN, () => {}, alive, r.verifier), 0);
  assert.equal(renewed(first), 2, "the worker's lock was renewed");
  assert.deepEqual(listed(), [mission], "the reap's rewrite lists the pass");
  const second = worker(7302, "dp_0a1b2c3d00000078");
  writeLockMirror(r.db, r.home, r.pinned, now);
  assert.deepEqual(listed(), []);
  await dispatchTick(r.db, { wake: null, deliver: false, supervisionHome: r.home, reap: alive, verifier: r.verifier, log: () => {} }, now + 4 * MIN);
  assert.equal(renewed(second), 2, "the tick's reap renewed the second worker's lock");
  assert.deepEqual(listed(), [mission], "the tick's rewrite lists the pass");
});

test("R2-47: the lock watch puts a Slack-granted pass back in the mirror after another process's mirror write drops it", async () => {
  // The CLI writes the mirror with its own verifier, which cannot verify a pass granted from Slack. A CLI command that
  // changes no lock row (a pass for another mission, a lane command, align deny-action) commits to the ledger; one that
  // finds its boundary already set writes the mirror alone. The watch repairs both.
  const r = await rig();
  const a = String(seedMission(r.db).mission_id);
  setMode(r.db, { scope: "mission", target_id: a, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T, "linux");
  const pass = { kind: "mission_pass" as const, mission_id: a, until: T + 4 * 3_600_000 };
  enqueueNotification(r.db, {
    dedupe_key: `pass:${a}`, source_type: "attention", severity: "high", title: "Mission Pass requested", body: "A synthetic request.", mission_id: a, channels: ["slack"],
    card: { action_kind: "relax", action_id: relaxActionId(pass), payload_sha256: sha(relaxWhat("mission_pass", { mission_id: a, until: pass.until })),
      buttons: [{ id: "approve", label: "Grant pass" }, { id: "deny", label: "Deny" }], checks: [] },
  }, T);
  await r.tick();
  await r.press({ button: "approve", token: r.cards()[0].token, action_id: relaxActionId(pass) });
  const now = T + 10 * SEC;
  assert.equal(passUntil(r.db, r.verifier, a, now), pass.until);
  const file = path.join(r.home, LOCK_MIRROR);
  const listed = (): string[] => (JSON.parse(fs.readFileSync(file, "utf8")) as { passes: { mission_id: string }[] }).passes.map((p) => p.mission_id);
  writeLockMirror(r.db, r.home, r.verifier, now);
  assert.deepEqual(listed(), [a]);
  const watch = startLockWatch({ db: r.db, home: r.home, base: r.pinned, intervalMs: null, now: () => now, log: () => {} });
  const other = openDb(path.join(r.home, "align.db"));
  try {
    watch.useMirrorVerifier(r.verifier);
    // (1) A second connection commits a change that is no lock row, then writes the mirror with the pinned key alone.
    const b = String(seedMission(other, { title: "relay-docs" }).mission_id);
    other.prepare("UPDATE missions SET updated_at = ? WHERE mission_id = ?").run(now, b);
    writeLockMirror(other, r.home, r.pinned, now);
    assert.deepEqual(listed(), [], "the other writer dropped the pass");
    const out = watch.reconcile(now + SEC);
    assert.deepEqual([out.read, out.left.length, out.joined, out.restored.length], [true, 0, 0, 0], "no lock row changed");
    assert.deepEqual(listed(), [a], "the watch put the pass back");
    // Nothing changed since: the next reconcile leaves the file alone.
    const ino = fs.statSync(file).ino;
    watch.reconcile(now + 2 * SEC);
    assert.equal(fs.statSync(file).ino, ino, "an unchanged mirror is not rewritten");
    // (2) Another process rewrites the file alone (nothing committed): the watch sees the file change.
    fs.writeFileSync(`${file}.synthetic-tmp`, lockMirrorText(lockMirrorContent(r.db, r.pinned, now)!), { mode: 0o600 });
    fs.renameSync(`${file}.synthetic-tmp`, file);
    assert.deepEqual(listed(), []);
    const out2 = watch.reconcile(now + 3 * SEC);
    assert.equal(out2.read, false, "the ledger did not change");
    assert.deepEqual(listed(), [a], "the watch put the pass back after a mirror-only write");
  } finally {
    other.close();
    watch.stop();
  }
});

test("the test card: posted on request, and its button changes nothing but the card", async () => {
  const r = await rig();
  assert.deepEqual(await r.mc.remoteTest(T + 2 * SEC), { ok: true, result: REMOTE_TEST_POSTED_TEXT });
  const card = r.cards()[0];
  assert.deepEqual([card.header, card.block_id, card.buttons.map((b) => b.id)], ["Align test card", "test", ["approve"]]);
  const before = JSON.stringify([r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM human_confirmations").all(), r.db.prepare("SELECT * FROM sessions").all()]);
  await r.press({ button: "approve", token: card.token, action_id: "test" });
  assert.equal(updateText(r.updates()[0]), TEST_RECEIVED_TEXT);
  assert.equal(TEST_RECEIVED_TEXT, "Received from your phone.");
  assert.equal(JSON.stringify([r.db.prepare("SELECT * FROM external_actions").all(), r.db.prepare("SELECT * FROM human_confirmations").all(), r.db.prepare("SELECT * FROM sessions").all()]), before);
  assert.equal(count(r.db, "SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key <> 'remote:approvers'"), 0);

  // Not connected, and not set up: a sentence, no card.
  const waiting = await rig({ connect: false });
  assert.deepEqual(await waiting.mc.remoteTest(T + 2 * SEC), { ok: false, result: REMOTE_NOT_CONNECTED_TEXT });
  const none = await rig({ ports: { remote: null }, connect: false });
  assert.deepEqual(await none.mc.remoteTest(T + 2 * SEC), { ok: false, result: REMOTE_NOT_SET_UP_TEXT });
  assert.deepEqual([waiting.slack.calls("chat.postMessage").length, none.slack.requests.length], [0, 0]);
});

test("a token bound by hand to a message proves nothing about who may press it: the allowlist is checked first", async () => {
  const r = await rig();
  seedHold(r.db);
  const token = mintToken(r.db, r.key, { transport: "slack", action_kind: "external_action", action_id: ACTION, payload_sha256: H, allowed: ["approve", "deny", "pause"] }, T + SEC, counterBytes(5));
  bindMessage(r.db, token, REF);
  const d = directDeps(r, { allowlist: () => ({ team_id: TEAM, users: new Set<string>() }) });
  assert.deepEqual(await handleDecision(event(token), d.deps, T + 2 * SEC), { applied: false, result: INVALID_BUTTON_TEXT }, "an empty list of approvers: alerts only");
  assert.equal(getToken(r.db, tokenHash(token))!.consumed_at, null);
  assert.equal(r.action().status, "pending_approval");
  assertNoShimRun();
});
