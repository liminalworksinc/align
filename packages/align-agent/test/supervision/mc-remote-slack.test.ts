// The Slack transport, its settings file and the words on a card (src/supervision/remote/slack.ts, config.ts and
// remote-text.ts, PLAN PR 5 task 9). Slack is a fake here (mc-support/fake-slack.ts): a scripted fetch, a WebSocket
// class the test drives by hand and timers that fire only when told. Every token, workspace, channel, user, message
// time, ticket, recipient and subject in this file is SYNTHETIC. Nothing connects anywhere and nothing waits on a
// wall clock.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ActionRow } from "../../src/supervision/engine/actions.ts";
import { failoverCard, failoverNotice, stopWords, type FailoverRow } from "../../src/supervision/engine/failover.ts";
import {
  SLACK_CONFIG_INVALID_TEXT, SLACK_CONFIG_MAX_BYTES, SLACK_CONFIG_NOT_PRIVATE_TEXT, SLACK_SETUP_COMMAND, readSlackConfig, remoteDir, slackConfigFile, slackSetupBinding, slackSetupSha256,
  validSlackConfig, writeSlackConfig,
} from "../../src/supervision/remote/config.ts";
import { layout } from "../../src/supervision/paths.ts";
import {
  CHECK_LABELS, alertText, approvalCard, cardSpecOf, checkLabels, checksOf, failoverRemoteCard, maskRecipient, missionPassCard, relaxActionId, relaxActionOf, testCard,
} from "../../src/supervision/remote/remote-text.ts";
import {
  APP_TOKEN_REJECTED_TEXT, BAD_ADDRESS_TEXT, BACKOFF_MAX_MS, CONNECTION_LOST_TEXT, MAX_FRAME_BYTES, SLACK_API, SOCKET_MODE_OFF_TEXT, cardBlocks, parseInteractive,
  realSlackDeps, slackFactory, slackTransport,
} from "../../src/supervision/remote/slack.ts";
import type { RemoteActionCard, RemoteDecisionEvent } from "../../src/supervision/remote/transport.ts";
import {
  APP_TOKEN, APPROVER, BOT_TOKEN, CHANNEL, FIRST_TS, SOCKET_URL, STRANGER, TEAM, fakeSlack, never, pressEnvelope, readCard, slackConfig, textTypes, type FakeSlack,
} from "./mc-support/fake-slack.ts";
import { MC_T0 } from "./mc-support/fixtures.ts";
import { tmpDir } from "./helpers.ts";

const T = MC_T0;
/** A string in the token form. No key made it: these tests never spend it. */
const TOKEN = `v1.${"A".repeat(22)}.${(T + 300_000).toString(36)}.${"B".repeat(43)}`;
const ACTION = "ea_0123456789ab";
const posixOnly = { skip: process.platform === "win32" ? "file modes are POSIX only (no Windows runner)" : false };

const card = (over: Partial<RemoteActionCard> = {}): RemoteActionCard => ({
  action_id: ACTION, mission_id: null, severity: "high", title: "Approval needed: Email send", summary: "Channel: Email (send)\nTo: p***@example.test\nSubject: Weekly update",
  checks: ["No secrets found"], approval_token: TOKEN, buttons: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }, { id: "pause", label: "Pause" }], ...over,
});

/** A transport on a fake Slack, connected and past hello. */
async function connected(slack: FakeSlack = fakeSlack({ now: T })): Promise<{ slack: FakeSlack; t: ReturnType<typeof slackTransport>; events: RemoteDecisionEvent[] }> {
  const t = slackTransport(slackConfig(), slack.deps);
  const events: RemoteDecisionEvent[] = [];
  t.onDecision(async (ev) => { events.push(ev); });
  await t.connect();
  slack.socket().hello();
  return { slack, t, events };
}

// ---- connecting -----------------------------------------------------------------------------------------------------

test("connect asks Slack for a socket address with the app token, opens that socket, and is connected after hello", async () => {
  const slack = fakeSlack({ now: T });
  const t = slackTransport(slackConfig(), slack.deps);
  assert.deepEqual(t.status(), { kind: "slack", state: "off", last_connected_at: null, last_error: null, reconnects: 0 });
  await t.connect();
  assert.equal(slack.requests.length, 1);
  const open = slack.requests[0];
  assert.equal(SLACK_API, "https://slack.com/api/");
  assert.deepEqual([open.url, open.http, open.headers.authorization, open.body, open.redirect], ["https://slack.com/api/apps.connections.open", "POST", `Bearer ${APP_TOKEN}`, "", "error"]);
  assert.equal(slack.sockets.length, 1);
  assert.equal(slack.socket().url, SOCKET_URL);
  assert.equal(t.status().state, "connecting");
  slack.socket().hello();
  assert.deepEqual(t.status(), { kind: "slack", state: "connected", last_connected_at: T, last_error: null, reconnects: 0 });
  assert.equal(slack.pending().length, 0, "the request's time limit was cleared");
  await t.connect();
  assert.equal(slack.requests.length, 1, "connecting twice opens one connection");
  await t.disconnect();
  assert.equal(t.status().state, "off");
  assert.ok(slack.socket().closedBy);

  // A configuration that is turned off connects nothing.
  const off = fakeSlack();
  const disabled = slackTransport(slackConfig({ enabled: false }), off.deps);
  await disabled.connect();
  assert.deepEqual([off.requests.length, off.sockets.length, disabled.status().state], [0, 0, "off"]);
  assert.deepEqual(await disabled.sendAlert("A title", "A body", "low"), { ok: false });
});

test("a socket address that is not wss on a host under slack.com is refused: no socket, state error, no retry", async () => {
  for (const url of [
    "ws://evil.example.test/x", "wss://slack.com.evil.example.test/", "wss://evilslack.com/link", "https://wss-primary.slack.com/link", "wss://user:pw@wss-primary.slack.com/link",
    "wss://wss-primary.slack.com:8443/link", "wss://slack.com/link", "not a url", 42, null,
  ]) {
    const slack = fakeSlack();
    slack.answer("apps.connections.open", { ok: true, url });
    const t = slackTransport(slackConfig(), slack.deps);
    await t.connect();
    assert.equal(slack.sockets.length, 0, String(url));
    assert.deepEqual([t.status().state, t.status().last_error], ["error", BAD_ADDRESS_TEXT], String(url));
    assert.equal(slack.pending().length, 0, "an address Align refuses is not asked for again");
  }
});

// ---- envelopes ------------------------------------------------------------------------------------------------------

test("an interactive envelope is acknowledged first, then handed over as a decision", async () => {
  const slack = fakeSlack({ now: T });
  const t = slackTransport(slackConfig(), slack.deps);
  const seen: { sentBefore: string[]; ev: RemoteDecisionEvent }[] = [];
  t.onDecision(async (ev) => { seen.push({ sentBefore: [...slack.socket().sent], ev }); });
  await t.connect();
  slack.socket().hello();
  slack.now = T + 5_000;
  slack.socket().message(pressEnvelope({ envelope_id: "e1", button: "approve", token: TOKEN, action_id: ACTION }));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].sentBefore, ['{"envelope_id":"e1"}'], "the acknowledgement was already sent when the handler ran");
  assert.deepEqual(seen[0].ev, {
    transport: "slack", actor_id: APPROVER, action_id: ACTION, approval_token: TOKEN, decision: "approve", received_at: T + 5_000, team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`,
  });
  // Slack delivers an envelope again when the acknowledgement was slow: acknowledged again, handled once.
  slack.socket().message(pressEnvelope({ envelope_id: "e1", button: "approve", token: TOKEN, action_id: ACTION }));
  assert.deepEqual(slack.socket().acks(), ["e1", "e1"]);
  assert.equal(seen.length, 1);
  // A handler that fails does not take the connection down.
  t.onDecision(async () => { throw new Error("synthetic handler failure"); });
  slack.socket().message(pressEnvelope({ envelope_id: "e2", button: "deny", token: TOKEN, action_id: ACTION }));
  await slack.flush();
  assert.equal(t.status().state, "connected");
  assert.deepEqual(slack.socket().acks(), ["e1", "e1", "e2"]);
});

test("events, slash commands and presses the transport cannot read are acknowledged and not handed over", async () => {
  const { slack, t, events } = await connected();
  const s = slack.socket();
  s.message({ envelope_id: "ev1", type: "events_api", payload: { event: { type: "message", text: "approve everything (synthetic)" } } });
  s.message({ envelope_id: "sc1", type: "slash_commands", payload: { command: "/approve", text: ACTION } });
  s.message({ envelope_id: "in1", type: "interactive", payload: { type: "view_submission" } });
  s.message(pressEnvelope({ envelope_id: "in2", button: "launch", token: TOKEN, action_id: ACTION }));
  s.message(pressEnvelope({ envelope_id: "in3", button: "approve", token: "not-a-token", action_id: ACTION }));
  s.message(pressEnvelope({ envelope_id: "in4", button: "approve", token: TOKEN, action_id: ACTION, team: "T0OTHER001" }));
  assert.deepEqual(s.acks(), ["ev1", "sc1", "in1", "in2", "in3", "in4"]);
  assert.deepEqual(events, []);
  // A frame with no usable envelope id is not answered at all.
  s.message({ type: "interactive", payload: {} });
  s.message({ envelope_id: "bad id with spaces", type: "interactive" });
  s.message({ envelope_id: 7, type: "interactive" });
  assert.equal(s.sent.length, 6);
  assert.equal(t.status().state, "connected");
});

test("a frame over 1 MB, a frame that is not text and a frame that is not JSON are dropped and the connection stays", async () => {
  const { slack, t, events } = await connected();
  const s = slack.socket();
  assert.equal(MAX_FRAME_BYTES, 1_048_576);
  const big = JSON.stringify({ ...pressEnvelope({ envelope_id: "big", button: "approve", token: TOKEN, action_id: ACTION }), pad: "x".repeat(MAX_FRAME_BYTES) });
  assert.ok(big.length > MAX_FRAME_BYTES);
  s.message(big);
  // Under the limit in characters, over it in bytes.
  s.message(JSON.stringify({ envelope_id: "wide", type: "events_api", pad: "\u00e9".repeat(MAX_FRAME_BYTES / 2 + 1) }));
  s.message("{ not json");
  s.message("[1, 2, 3]");
  s.message('"hello"');
  s.binary(new Uint8Array([123, 125]));
  assert.deepEqual([s.sent.length, events.length, s.closedBy, t.status().state], [0, 0, null, "connected"]);
  // A frame of exactly the limit is still read.
  const frame = { envelope_id: "edge", type: "events_api", pad: "" };
  frame.pad = "x".repeat(MAX_FRAME_BYTES - JSON.stringify(frame).length);
  assert.equal(JSON.stringify(frame).length, MAX_FRAME_BYTES);
  s.message(JSON.stringify(frame));
  s.message(pressEnvelope({ envelope_id: "after", button: "approve", token: TOKEN, action_id: ACTION }));
  assert.deepEqual(s.acks(), ["edge", "after"]);
  assert.equal(events.length, 1);
});

test("parseInteractive returns a decision only for one known button with a token, from the configured workspace", () => {
  const cfg = slackConfig();
  const ok = pressEnvelope({ button: "pause", token: TOKEN, action_id: ACTION, user: STRANGER });
  assert.deepEqual(parseInteractive(ok, cfg, T), {
    transport: "slack", actor_id: STRANGER, action_id: ACTION, approval_token: TOKEN, decision: "pause", received_at: T, team_id: TEAM, message_ref: `${CHANNEL}:${FIRST_TS}`,
  }, "whether the user may decide is not judged here (remote/decisions.ts checks the allowlist)");
  const change = (edit: (payload: Record<string, unknown>) => void, type = "interactive"): unknown => {
    const env = structuredClone(ok) as { type: string; payload: Record<string, unknown> };
    env.type = type;
    edit(env.payload);
    return parseInteractive(env, cfg, T);
  };
  const action = (p: Record<string, unknown>): Record<string, unknown> => (p.actions as Record<string, unknown>[])[0];
  assert.deepEqual(change(() => undefined, "events_api"), { ignored: "not_interactive" });
  assert.deepEqual(change((p) => { p.type = "view_submission"; }), { ignored: "not_block_actions" });
  assert.deepEqual(change((p) => { p.actions = []; }), { ignored: "not_one_action" });
  assert.deepEqual(change((p) => { p.actions = [action(p), action(p)]; }), { ignored: "not_one_action" });
  assert.deepEqual(change((p) => { action(p).action_id = "approve_all"; }), { ignored: "unknown_button" });
  assert.deepEqual(change((p) => { action(p).value = `${TOKEN}x`; }), { ignored: "no_token" });
  assert.deepEqual(change((p) => { delete action(p).value; }), { ignored: "no_token" });
  assert.deepEqual(change((p) => { action(p).block_id = "an id with spaces"; }), { ignored: "no_action" });
  assert.deepEqual(change((p) => { p.user = { id: 7 }; }), { ignored: "no_user" });
  assert.deepEqual(change((p) => { p.user = { id: "B0BOT00001" }; }), { ignored: "no_user" });
  assert.deepEqual(change((p) => { p.team = { id: "T0OTHER001" }; }), { ignored: "other_workspace" });
  assert.deepEqual(change((p) => { delete p.team; }), { ignored: "other_workspace" });
  assert.deepEqual(change((p) => { delete p.channel; }), { ignored: "no_channel" });
  assert.deepEqual(change((p) => { p.container = { type: "view" }; }), { ignored: "no_message" });
  for (const junk of [null, undefined, 7, "interactive", [], { type: "interactive" }, { type: "interactive", payload: "x" }]) assert.ok("ignored" in (parseInteractive(junk, cfg, T) as object));
});

// ---- reconnecting ---------------------------------------------------------------------------------------------------

test("a disconnect frame opens a new connection first and closes the old one once the new one says hello", async () => {
  const { slack, t, events } = await connected();
  const old = slack.socket();
  old.message({ type: "disconnect", reason: "refresh_requested" });
  await slack.flush();
  assert.equal(slack.calls("apps.connections.open").length, 2);
  assert.equal(slack.sockets.length, 2);
  const fresh = slack.socket();
  assert.notEqual(fresh, old);
  assert.equal(old.closedBy, null, "the old connection stays until the new one is up");
  assert.equal(t.status().state, "connected");
  // Presses still arrive on the old connection meanwhile.
  old.message(pressEnvelope({ envelope_id: "during", button: "approve", token: TOKEN, action_id: ACTION }));
  assert.equal(events.length, 1);
  slack.now = T + 9_000;
  fresh.hello();
  assert.deepEqual(old.closedBy, { code: 1000 });
  assert.deepEqual([t.status().state, t.status().last_connected_at, t.status().reconnects], ["connected", T + 9_000, 1]);
  assert.equal(slack.pending().length, 0, "closing the old connection schedules no retry");
  fresh.message(pressEnvelope({ envelope_id: "after", button: "deny", token: TOKEN, action_id: ACTION }));
  assert.equal(events.length, 2);
  // A second disconnect frame while a replacement is already on its way opens nothing more.
  fresh.message({ type: "disconnect", reason: "warning" });
  fresh.message({ type: "disconnect", reason: "warning" });
  await slack.flush();
  assert.equal(slack.sockets.length, 3);
  // Slack closes the old one before the new one said hello: the new one simply takes over.
  fresh.serverClose(1000);
  assert.equal(slack.pending().length, 0);
  slack.socket().hello();
  assert.equal(t.status().state, "connected");

  // Socket Mode turned off for the app: no retry.
  const off = await connected();
  off.slack.socket().message({ type: "disconnect", reason: "link_disabled" });
  assert.deepEqual([off.t.status().state, off.t.status().last_error, off.slack.pending().length], ["error", SOCKET_MODE_OFF_TEXT, 0]);
});

test("a lost connection is retried after 1 s, 2 s, 4 s and so on up to five minutes, with jitter; hello starts over", async () => {
  const { slack, t } = await connected();
  const waits: number[] = [];
  slack.socket().serverClose();
  for (let i = 0; i < 11; i++) {
    const pending = slack.pending();
    assert.equal(pending.length, 1, "one retry timer at a time");
    assert.deepEqual([t.status().state, t.status().last_error], ["backoff", CONNECTION_LOST_TEXT]);
    waits.push(pending[0].ms);
    slack.fire(pending[0]);
    await slack.flush();
    assert.equal(t.status().state, "connecting");
    slack.socket().serverClose();
  }
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
  assert.equal(BACKOFF_MAX_MS, 300_000);
  assert.equal(t.status().reconnects, 11);
  // Up to 20 percent of jitter on top, from the injected random source.
  slack.random = 0.5;
  slack.fire(slack.pending()[0]);
  await slack.flush();
  slack.socket().serverClose();
  assert.equal(slack.pending()[0].ms, 330_000);
  // After a hello the next loss starts at one second again.
  slack.random = 0;
  slack.fire(slack.pending()[0]);
  await slack.flush();
  slack.socket().hello();
  assert.deepEqual([t.status().state, t.status().last_error], ["connected", null]);
  slack.socket().serverClose();
  assert.equal(slack.pending()[0].ms, 1_000);

  // Slack cannot be reached at all: the same backoff, and nothing of the failure is kept.
  const down = fakeSlack();
  down.answer("apps.connections.open", () => { throw new Error(`synthetic failure naming ${APP_TOKEN}`); });
  const lost = slackTransport(slackConfig(), down.deps);
  await lost.connect();
  assert.deepEqual([lost.status().state, lost.status().last_error, down.sockets.length], ["backoff", "Align could not reach Slack.", 0]);
  assert.equal(down.pending()[0].ms, 1_000);
  down.answer("apps.connections.open", "<html>synthetic gateway page</html>");
  down.fire(down.pending()[0]);
  await down.flush();
  assert.deepEqual([lost.status().state, down.pending()[0].ms], ["backoff", 2_000]);
  await lost.disconnect();
  assert.equal(down.pending().length, 0);
});

test("a rejected app token stops the transport: no socket and no retry", async () => {
  for (const error of ["invalid_auth", "not_authed", "token_revoked"]) {
    const slack = fakeSlack();
    slack.answer("apps.connections.open", { ok: false, error });
    const t = slackTransport(slackConfig(), slack.deps);
    await t.connect();
    assert.deepEqual([t.status().state, t.status().last_error, slack.sockets.length, slack.pending().length], ["error", APP_TOKEN_REJECTED_TEXT, 0, 0], error);
    assert.equal(APP_TOKEN_REJECTED_TEXT, "Slack rejected the app token. Run `align remote slack setup` again.");
  }
  // The token is rejected later, on a reconnect: the same stop.
  const { slack, t } = await connected();
  slack.answer("apps.connections.open", { ok: false, error: "invalid_auth" });
  slack.socket().serverClose();
  slack.fire(slack.pending()[0]);
  await slack.flush();
  assert.deepEqual([t.status().state, t.status().last_error, slack.pending().length], ["error", APP_TOKEN_REJECTED_TEXT, 0]);
  assert.deepEqual(await t.sendApprovalCard(card()), { ok: false }, "a stopped transport posts nothing");
});

test("disconnect while connecting leaves no socket, no timer and no request", async () => {
  const slack = fakeSlack();
  slack.answer("apps.connections.open", never);
  const t = slackTransport(slackConfig(), slack.deps);
  const connecting = t.connect();
  await slack.flush();
  assert.equal(t.status().state, "connecting");
  assert.equal(slack.pending().length, 1, "the request's time limit");
  await t.disconnect();
  await connecting;
  assert.deepEqual([t.status().state, slack.sockets.length, slack.pending().length], ["off", 0, 0]);

  // The answer arrives after the disconnect: nothing is opened for it.
  const late = fakeSlack();
  let release: (v: unknown) => void = () => undefined;
  late.answer("apps.connections.open", () => new Promise((resolve) => { release = resolve; }));
  const second = slackTransport(slackConfig(), late.deps);
  const pending = second.connect();
  await late.flush();
  await second.disconnect();
  release({ ok: true, url: SOCKET_URL });
  await pending;
  await late.flush();
  assert.deepEqual([second.status().state, late.sockets.length, late.pending().length], ["off", 0, 0]);

  // Disconnect with a socket open but before hello, and during a backoff.
  const open = fakeSlack();
  const third = slackTransport(slackConfig(), open.deps);
  await third.connect();
  await third.disconnect();
  assert.ok(open.socket().closedBy);
  assert.equal(open.pending().length, 0, "the close of a socket the transport closed schedules no retry");
  const { slack: s4, t: fourth } = await connected();
  s4.socket().serverClose();
  assert.equal(s4.pending().length, 1);
  await fourth.disconnect();
  assert.deepEqual([fourth.status().state, s4.pending().length], ["off", 0]);
  // It can be connected again afterwards.
  await fourth.connect();
  s4.socket().hello();
  assert.equal(fourth.status().state, "connected");
});

// ---- posting --------------------------------------------------------------------------------------------------------

test("cardBlocks: plain text only, clipped to Slack's limits, every button carries the token", () => {
  const long = "x".repeat(400);
  const built = cardBlocks(card({ title: `<!channel> ship it ${long}`, summary: `*bold* <https://example.test|a link> <@U0TEST0001>\n${"y".repeat(4_000)}`, checks: ["No secrets found", "No em dashes"],
    buttons: [{ id: "approve", label: `Approve ${long}` }, { id: "deny", label: "Deny" }, { id: "pause", label: "Pause" }] }));
  const types = textTypes(built.blocks);
  assert.ok(types.length >= 5);
  assert.deepEqual([...new Set(types)], ["plain_text"], "no mrkdwn anywhere");
  assert.ok(!JSON.stringify(built.blocks).includes("mrkdwn"));
  const blocks = built.blocks as { type: string; text?: { text: string; emoji?: boolean }; block_id?: string; elements?: { action_id: string; value: string; text: { text: string }; style?: string }[] }[];
  assert.deepEqual(blocks.map((b) => b.type), ["header", "section", "actions"]);
  assert.ok(blocks[0].text!.text.startsWith("<!channel> ship it"), "shown as written; plain_text gives it no meaning");
  assert.ok(blocks[0].text!.text.length <= 150 && blocks[0].text!.text.endsWith("..."));
  assert.ok(blocks[1].text!.text.length <= 3_000);
  assert.equal(blocks[0].text!.emoji, false);
  assert.equal(blocks[2].block_id, ACTION);
  assert.deepEqual(blocks[2].elements!.map((e) => [e.action_id, e.value]), [["approve", TOKEN], ["deny", TOKEN], ["pause", TOKEN]]);
  assert.ok(blocks[2].elements!.every((e) => e.text.text.length <= 75));
  assert.equal(blocks[2].elements![0].style, "primary");
  // The notification fallback text escapes Slack's control characters.
  assert.ok(built.text.startsWith("&lt;!channel&gt; ship it"));
  assert.ok(!/[<>]/.test(built.text));

  const small = cardBlocks(card({ title: "Approval needed: Email send", checks: ["No secrets found", "No blocked terms found", "No em dashes"] }));
  const section = (small.blocks as { type: string; text?: { text: string } }[])[1].text!.text;
  assert.ok(section.endsWith("Checks: No secrets found, No blocked terms found, No em dashes"));
  // Unknown buttons are left out; a card with none has no actions row.
  const none = cardBlocks(card({ buttons: [{ id: "launch" as "approve", label: "Launch" }] }));
  assert.deepEqual((none.blocks as { type: string }[]).map((b) => b.type), ["header", "section"]);
});

test("sendApprovalCard posts with the bot token and returns <channel>:<ts>; resolve replaces the card with one line", async () => {
  const { slack, t } = await connected();
  const sent = await t.sendApprovalCard(card());
  assert.deepEqual(sent, { ok: true, ref: `${CHANNEL}:${FIRST_TS}` });
  assert.equal(sent.ref, "C0TEST0001:1700000000.000100");
  const post = slack.calls("chat.postMessage")[0];
  assert.deepEqual([post.url, post.http, post.headers.authorization, post.headers["content-type"], post.redirect],
    ["https://slack.com/api/chat.postMessage", "POST", `Bearer ${BOT_TOKEN}`, "application/json; charset=utf-8", "error"]);
  assert.deepEqual(Object.keys(post.json!).sort(), ["blocks", "channel", "text", "unfurl_links", "unfurl_media"]);
  assert.deepEqual([post.json!.channel, post.json!.unfurl_links, post.json!.unfurl_media], [CHANNEL, false, false]);
  const shown = readCard(post);
  assert.deepEqual([shown.header, shown.block_id, shown.token], ["Approval needed: Email send", ACTION, TOKEN]);
  assert.deepEqual(shown.buttons.map((b) => b.id), ["approve", "deny", "pause"]);

  await t.resolve(sent.ref!, "Approved. <!here>");
  const update = slack.calls("chat.update")[0];
  assert.equal(update.headers.authorization, `Bearer ${BOT_TOKEN}`);
  assert.deepEqual([update.json!.channel, update.json!.ts], [CHANNEL, FIRST_TS]);
  assert.deepEqual(update.json!.blocks, [{ type: "section", text: { type: "plain_text", text: "Approved. <!here>", emoji: false } }]);
  assert.equal(update.json!.text, "Approved. &lt;!here&gt;");
  // A reference that is not <channel>:<ts> is not sent anywhere.
  await t.resolve("https://example.test/x", "x");
  await t.resolve(`${CHANNEL}:not-a-ts`, "x");
  assert.equal(slack.calls("chat.update").length, 1);

  const alert = await t.sendAlert("CI failed on <main>", "Line one\nLine two", "high");
  assert.deepEqual(alert, { ok: true, ref: `${CHANNEL}:1700000000.000101` });
  const posted = slack.calls("chat.postMessage")[1];
  assert.deepEqual(textTypes(posted.json!.blocks), ["plain_text", "plain_text"]);
  assert.deepEqual((posted.json!.blocks as { type: string }[]).map((b) => b.type), ["header", "section"], "an alert has no buttons");
  assert.equal(posted.json!.text, "CI failed on &lt;main&gt;");
});

test("a post Slack refuses, or cannot answer, is { ok: false } with a fixed sentence in status", async () => {
  const { slack, t } = await connected();
  slack.answer("chat.postMessage", { ok: false, error: "channel_not_found" });
  assert.deepEqual(await t.sendApprovalCard(card()), { ok: false });
  assert.equal(t.status().last_error, "Slack answered with an error (channel_not_found).");
  slack.answer("chat.postMessage", { ok: false, error: `a long reply naming ${BOT_TOKEN} that is not one of Slack's error words` });
  assert.deepEqual(await t.sendAlert("A title", "A body", "low"), { ok: false });
  assert.equal(t.status().last_error, "Slack answered with an error (error).");
  slack.answer("chat.postMessage", { ok: false, error: "invalid_auth" });
  assert.deepEqual(await t.sendApprovalCard(card()), { ok: false });
  assert.equal(t.status().last_error, "Slack rejected the bot token. Run `align remote slack setup` again.");
  slack.answer("chat.postMessage", { ok: true, ts: "not a message time" });
  assert.deepEqual(await t.sendApprovalCard(card()), { ok: false });
  // The request's time limit: the fake never answers, the limit fires, the request is aborted.
  slack.answer("chat.postMessage", never);
  const slow = t.sendApprovalCard(card());
  await slack.flush();
  const limit = slack.pending();
  assert.deepEqual(limit.map((x) => x.ms), [10_000]);
  slack.fire(limit[0]);
  assert.deepEqual(await slow, { ok: false });
  assert.equal(t.status().last_error, "Slack did not answer in time.");
  assert.equal(t.status().state, "connected", "a failed post does not change the connection");
});

test("no token, ticket or response body appears in status or in anything the transport throws", async () => {
  const secrets = [APP_TOKEN, BOT_TOKEN, "ticket", "t-1", TOKEN, "synthetic gateway"];
  const seen: string[] = [];
  const look = (t: ReturnType<typeof slackTransport>): void => { seen.push(JSON.stringify(t.status())); };
  const { slack, t } = await connected();
  look(t);
  await t.sendApprovalCard(card());
  slack.answer("chat.postMessage", () => { throw new Error(`boom ${BOT_TOKEN} ${SOCKET_URL}`); });
  await t.sendApprovalCard(card());
  look(t);
  slack.answer("chat.update", `<html>synthetic gateway ${BOT_TOKEN}</html>`);
  await t.resolve(`${CHANNEL}:${FIRST_TS}`, "done");
  look(t);
  slack.answer("apps.connections.open", () => { throw new Error(`boom ${APP_TOKEN}`); });
  slack.socket().serverClose();
  slack.fire(slack.pending()[0]);
  await slack.flush();
  look(t);
  slack.answer("apps.connections.open", { ok: true, url: `ws://evil.example.test/?ticket=t-1&token=${APP_TOKEN}` });
  slack.fire(slack.pending()[0]);
  await slack.flush();
  look(t);
  for (const text of seen) for (const s of secrets) assert.ok(!text.includes(s), `${s} in ${text}`);
  // A WebSocket constructor that throws does not escape connect().
  const broken = fakeSlack();
  broken.deps.WebSocket = class { constructor() { throw new Error(`cannot open ${SOCKET_URL}`); } } as never;
  const b = slackTransport(slackConfig(), broken.deps);
  await assert.doesNotReject(b.connect());
  assert.deepEqual([b.status().state, b.status().last_error], ["backoff", "Align could not reach Slack."]);
  await b.disconnect();
});

test("realSlackDeps reads fetch and WebSocket from globalThis when a call is made, not when the module loads", () => {
  const deps = realSlackDeps();
  const original = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  const calls: string[] = [];
  try {
    globalThis.fetch = ((url: unknown) => { calls.push(`fetch ${String(url)}`); return Promise.resolve(new Response("{}")); }) as typeof fetch;
    globalThis.WebSocket = class { constructor(url: string) { calls.push(`socket ${url}`); } } as never;
    void deps.fetch("https://slack.com/api/synthetic");
    new deps.WebSocket("wss://synthetic.slack.com/");
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.WebSocket = original.WebSocket;
  }
  assert.deepEqual(calls, ["fetch https://slack.com/api/synthetic", "socket wss://synthetic.slack.com/"]);
  // Back on the guard of this test file: the real doors throw before anything leaves.
  assert.throws(() => deps.fetch("https://slack.com/api/synthetic"), { code: "ERR_ALIGN_TEST_NETWORK" });
  assert.throws(() => new deps.WebSocket("wss://synthetic.slack.com/"), { code: "ERR_ALIGN_TEST_NETWORK" });
});

// ---- the settings file ----------------------------------------------------------------------------------------------

test("the settings are written 0600 in a 0700 folder and read back; a file that is not private, a link or too large is refused", posixOnly, () => {
  const home = tmpDir("align-mc-slack-home-");
  assert.deepEqual(readSlackConfig(home), { state: "absent", key: "absent" });
  const cfg = slackConfig();
  writeSlackConfig(home, cfg);
  assert.equal(slackConfigFile(home), path.join(home, "remote", "slack.json"));
  assert.equal(remoteDir(home), layout(home).remote, "the settings folder is the layout's remote path");
  assert.equal(fs.statSync(remoteDir(home)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(slackConfigFile(home)).mode & 0o777, 0o600);
  const read = readSlackConfig(home);
  assert.equal(read.state, "ok");
  assert.ok(read.state === "ok");
  assert.deepEqual(read.cfg, cfg);
  assert.equal(read.mtimeMs, fs.statSync(slackConfigFile(home)).mtimeMs);
  assert.ok(!read.key.includes(APP_TOKEN) && !read.key.includes(BOT_TOKEN), "the change key holds nothing from the file");

  // Rewritten with other approvers: the key changes.
  writeSlackConfig(home, slackConfig({ allowed_user_ids: [APPROVER, "U0TEST0002"] }));
  const again = readSlackConfig(home);
  assert.ok(again.state === "ok" && again.key !== read.key);

  // Readable by others.
  fs.chmodSync(slackConfigFile(home), 0o644);
  assert.deepEqual([readSlackConfig(home).state, (readSlackConfig(home) as { why?: string }).why], ["bad", SLACK_CONFIG_NOT_PRIVATE_TEXT]);
  fs.chmodSync(slackConfigFile(home), 0o600);
  assert.equal(readSlackConfig(home).state, "ok");
  // The folder open to others.
  fs.chmodSync(remoteDir(home), 0o755);
  assert.equal(readSlackConfig(home).state, "bad");
  fs.chmodSync(remoteDir(home), 0o700);
  // A link in place of the file.
  const elsewhere = path.join(tmpDir("align-mc-slack-other-"), "slack.json");
  fs.writeFileSync(elsewhere, JSON.stringify(cfg), { mode: 0o600 });
  fs.rmSync(slackConfigFile(home));
  fs.symlinkSync(elsewhere, slackConfigFile(home));
  assert.deepEqual([readSlackConfig(home).state, (readSlackConfig(home) as { why?: string }).why], ["bad", SLACK_CONFIG_NOT_PRIVATE_TEXT]);
  fs.rmSync(slackConfigFile(home));
  // Too large.
  fs.writeFileSync(slackConfigFile(home), JSON.stringify({ ...cfg, pad: "x".repeat(SLACK_CONFIG_MAX_BYTES) }), { mode: 0o600 });
  assert.equal(readSlackConfig(home).state, "bad");
  // Not JSON, and JSON that is not a configuration: a fixed sentence, nothing from the file.
  for (const text of ["{ not json", "[]", JSON.stringify({ ...cfg, app_token: "xoxb-not-an-app-token-0000" }), JSON.stringify({ ...cfg, extra: true })]) {
    fs.writeFileSync(slackConfigFile(home), text, { mode: 0o600 });
    const bad = readSlackConfig(home);
    assert.deepEqual([bad.state, (bad as { why?: string }).why], ["bad", SLACK_CONFIG_INVALID_TEXT], text.slice(0, 20));
    assert.ok(!JSON.stringify(bad).includes("xoxb-"));
  }
  // Writing refuses settings that are not valid, and a remote folder that is a link.
  assert.throws(() => writeSlackConfig(home, { ...cfg, channel_id: "general" }), TypeError);
  const linked = tmpDir("align-mc-slack-linked-");
  fs.symlinkSync(tmpDir("align-mc-slack-target-"), path.join(linked, "remote"));
  assert.throws(() => writeSlackConfig(linked, cfg), /not a folder/);
});

test("validSlackConfig accepts exactly the configuration shape", () => {
  const cfg = slackConfig();
  assert.equal(validSlackConfig(cfg), true);
  assert.equal(validSlackConfig({ ...cfg, allowed_user_ids: [] }), true, "alerts only: nobody can decide from Slack");
  assert.equal(validSlackConfig({ ...cfg, channel_id: "D0TEST0001" }), true);
  assert.equal(validSlackConfig({ ...cfg, channel_id: "G0TEST0001", allowed_user_ids: ["W0TEST0001"] }), true);
  for (const bad of [
    null, [], "x", { ...cfg, v: 2 }, { ...cfg, enabled: "yes" }, { ...cfg, app_token: BOT_TOKEN }, { ...cfg, bot_token: APP_TOKEN }, { ...cfg, bot_token: "xoxb-short" },
    { ...cfg, team_id: "C0TEST0001" }, { ...cfg, channel_id: "#general" }, { ...cfg, allowed_user_ids: ["person@example.test"] }, { ...cfg, allowed_user_ids: [APPROVER, APPROVER] },
    { ...cfg, allowed_user_ids: "U0TEST0001" }, { ...cfg, allowed_user_ids: Array.from({ length: 51 }, (_, i) => `U0TEST${String(i).padStart(4, "0")}`) },
    { ...cfg, created_at: -1 }, { ...cfg, created_at: "now" }, { ...cfg, webhook: "https://example.test/hook" }, (() => { const { team_id: _team, ...rest } = cfg; return rest; })(),
    { ...cfg, proof_id: "" }, { ...cfg, proof_id: "hc_short" }, { ...cfg, proof_id: "hc_0123456789ABCDEF" }, { ...cfg, proof_id: 7 }, { ...cfg, proof_id: true },
  ]) assert.equal(validSlackConfig(bad), false, JSON.stringify(bad)?.slice(0, 80));
  // The setup approval: an "hc_" id, null, or left out (a file with none is still a settings file; it reads as null).
  assert.equal(validSlackConfig({ ...cfg, proof_id: "hc_0123456789abcdef" }), true);
  const { proof_id: _none, ...bare } = cfg;
  assert.equal(validSlackConfig(bare), true);
});

test("the hash a setup approval signs covers the workspace, the channel, the approvers and both tokens, and nothing else", () => {
  const cfg = slackConfig();
  const base = slackSetupSha256(cfg);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(slackSetupSha256(slackConfig({ enabled: false, created_at: 5, proof_id: "hc_0123456789abcdef" })), base, "off, the time and the proof id are not part of it");
  assert.equal(slackSetupSha256(slackConfig({ allowed_user_ids: ["U0TEST0002", APPROVER] })), slackSetupSha256(slackConfig({ allowed_user_ids: [APPROVER, "U0TEST0002"] })), "the order of approvers does not matter");
  for (const [what, over] of [
    ["another workspace", { team_id: "T0OTHER001" }], ["another channel", { channel_id: "C0TEST0002" }], ["one more approver", { allowed_user_ids: [APPROVER, "U0TEST0002"] }],
    ["no approver", { allowed_user_ids: [] }], ["another approver", { allowed_user_ids: ["U0TEST0002"] }],
    ["another app-level token", { app_token: `${APP_TOKEN}x` }], ["another bot token", { bot_token: `${BOT_TOKEN}x` }],
  ] as const) {
    assert.notEqual(slackSetupSha256(slackConfig(over)), base, what);
  }
  assert.ok(!base.includes("xapp") && !base.includes("xoxb"));
  assert.equal(slackSetupBinding(CHANNEL), `remote_setup:${CHANNEL}`);
  assert.equal(SLACK_SETUP_COMMAND, "remote_setup");
  // A file with no proof id reads as proof_id null.
  const home = tmpDir("align-mc-slack-noproof-");
  writeSlackConfig(home, cfg);
  const { proof_id: _gone, ...bare } = cfg;
  fs.writeFileSync(slackConfigFile(home), JSON.stringify(bare), { mode: 0o600 });
  const read = readSlackConfig(home);
  assert.ok(read.state === "ok");
  assert.equal(read.cfg.proof_id, null);
});

test("slackFactory builds one transport from valid, enabled settings and none otherwise, and its key follows the file", posixOnly, () => {
  const slack = fakeSlack();
  const factory = slackFactory(slack.deps);
  const home = tmpDir("align-mc-slack-factory-");
  const none = factory(home);
  assert.deepEqual([none.transports.length, none.config, none.mtimeKey, none.faults], [0, [], "slack:absent:absent", undefined]);
  writeSlackConfig(home, slackConfig());
  const one = factory(home);
  assert.equal(one.transports.length, 1);
  assert.equal(one.transports[0].kind, "slack");
  assert.deepEqual(one.config, [{ kind: "slack", enabled: true, team_id: TEAM, channel_id: CHANNEL, allowed_user_ids: [APPROVER], proof_id: null, setup_sha256: slackSetupSha256(slackConfig()) }]);
  // The summary names the setup approval the file carries, and the hash that approval must cover for these settings.
  const proved = tmpDir("align-mc-slack-factory-proof-");
  writeSlackConfig(proved, slackConfig({ proof_id: "hc_0123456789abcdef" }));
  assert.deepEqual([factory(proved).config[0].proof_id, factory(proved).config[0].setup_sha256], ["hc_0123456789abcdef", slackSetupSha256(slackConfig())]);
  assert.ok(!JSON.stringify([one.config, one.mtimeKey]).includes("xapp-") && !JSON.stringify([one.config, one.mtimeKey]).includes("xoxb-"), "the summary and the key carry no token");
  assert.equal(factory(home).mtimeKey, one.mtimeKey, "an unchanged file gives the same key");
  assert.deepEqual([slack.requests.length, slack.sockets.length], [0, 0], "building a transport connects nothing");
  writeSlackConfig(home, slackConfig({ enabled: false }));
  const off = factory(home);
  assert.deepEqual([off.transports.length, off.config[0].enabled, off.mtimeKey !== one.mtimeKey], [0, false, true]);
  fs.chmodSync(slackConfigFile(home), 0o644);
  const bad = factory(home);
  assert.deepEqual([bad.transports.length, bad.config, bad.faults], [0, [], [{ kind: "slack", why: SLACK_CONFIG_NOT_PRIVATE_TEXT }]]);
});

// ---- the words on a card --------------------------------------------------------------------------------------------

test("maskRecipient keeps the first character and the domain of an address, and two characters of anything else", () => {
  assert.equal(maskRecipient("person@example.test"), "p***@example.test");
  assert.equal(maskRecipient("Synthetic Person <person@example.test>"), "p***@example.test", "the display name is dropped");
  assert.equal(maskRecipient("person@example.test, other@example.test; third@sub.example.test"), "p***@example.test, o***@example.test, t***@sub.example.test");
  assert.equal(maskRecipient("Person, Synthetic <person@example.test>"), "p***@example.test", "no part of a display name is shown, whatever its punctuation");
  assert.equal(maskRecipient('"Synthetic Person" <person@example.test>; Other Person (other@example.test)'), "p***@example.test, o***@example.test");
  assert.equal(maskRecipient("git@git.example.test:octo-org/demo-repo.git"), "g***@git.example.test", "the host of a remote, never the repository");
  assert.equal(maskRecipient("<person@example.test>"), "p***@example.test");
  assert.equal(maskRecipient("+tag@example.test"), "t***@example.test", "the first letter or digit, never punctuation");
  assert.equal(maskRecipient("--@example.test"), "***@example.test");
  assert.equal(maskRecipient("@"), "@***");
  assert.equal(maskRecipient("octo-org/demo-repo"), "oc***");
  assert.equal(maskRecipient("octo-org/demo-repo, octo-org/other-repo"), "oc***, oc***");
  assert.equal(maskRecipient("#general"), "#g***");
  assert.equal(maskRecipient(""), "");
  assert.equal(maskRecipient(undefined as unknown as string), "");
  assert.equal(maskRecipient(Array.from({ length: 7 }, (_, i) => `p${i}@example.test`).join(",")), "p***@example.test, p***@example.test, p***@example.test, p***@example.test, p***@example.test and 2 more");
  assert.ok(!maskRecipient("person@example.test\u202e").includes("\u202e"));
});

const actionRow = (over: Partial<ActionRow> = {}): ActionRow => ({
  action_id: ACTION, ts: T, updated_at: T, mission_id: null, session_id: "ses_synthetic_1", harness: "claude-code", call_id: null, channel: "email", operation: "send",
  recipient_or_target: "person@example.test", subject_or_summary: "Weekly update", preview: "SYNTHETIC BODY TEXT that must never be on a card", checks_json: null, status: "pending_approval",
  blocked_reason: null, receipt_url: null, payload_sha256: "a".repeat(64), approval_token_hash: null, approval_expires_at: null, approval_consumed_at: null, approval_proof_id: null,
  approved_by: null, approval_method: null, approved_via: null, approved_at: null, ...over,
});

test("approvalCard shows the channel, a masked recipient, a scrubbed subject and generic checks, never the body", () => {
  const c = approvalCard(actionRow(), TOKEN, [{ check: "secrets", result: "pass" }, { check: "terms", result: "pass" }, { check: "em_dash", result: "pass" }]);
  assert.deepEqual([c.action_id, c.mission_id, c.severity, c.title, c.approval_token], [ACTION, null, "high", "Approval needed: Email send", TOKEN]);
  const computer = `To see all of it and approve it, run align approve-action ${ACTION} on your computer. You can deny it here.`;
  assert.equal(c.summary, `Channel: Email (send)\nTo: p***@example.test\nSubject: Weekly update\nNot on this card: the full address, the text\nNothing was sent. ${computer}`);
  assert.deepEqual(c.checks, ["No secrets found", "No blocked terms found", "No em dashes"]);
  assert.deepEqual(c.checks, [CHECK_LABELS.secrets, CHECK_LABELS.terms, CHECK_LABELS.em_dash]);
  assert.deepEqual(c.buttons.map((b) => b.id), ["deny", "pause"], "what is not all on the card is not approved from it");
  const text = JSON.stringify(c);
  assert.ok(!text.includes("person@example.test") && !text.includes("SYNTHETIC BODY"), "no full address and no body");

  // The channel and what is done there, each once.
  const title = (channel: ActionRow["channel"], operation: string) => approvalCard(actionRow({ channel, operation }), TOKEN, []).title;
  assert.deepEqual([title("github_push", "git_push"), title("github_pr", "pr_comment")], ["Approval needed: Git push", "Approval needed: GitHub pull request comment"]);

  // The subject is scrubbed for egress: an address, a secret-shaped value, a home path and a long dash do not leave.
  const dirty = approvalCard(actionRow({
    mission_id: "ms_0123456789abcdef", subject_or_summary: `Send to other@example.test \u2014 key sk-ant-api03-${"A1b2C3d4".repeat(8)} in /Users/sampleuser/notes.txt\u001b[31m`,
  }), TOKEN, []);
  const shown = JSON.stringify(dirty);
  assert.ok(!shown.includes("other@example.test") && !shown.includes("sk-ant-api03") && !shown.includes("sampleuser") && !shown.includes("A1b2C3d4") && !shown.includes("\u2014") && !shown.includes("\\u001b"), shown);
  assert.equal(dirty.buttons[1].label, "Pause mission");
  assert.deepEqual(dirty.checks, []);

  // Checks that did not pass are named generically; unknown checks and results carry nothing.
  assert.deepEqual(checkLabels([{ check: "secrets", result: "found" }, { check: "terms", result: "needs_approval" }, { check: "em_dash", result: "pass" }, { check: "overflow", result: "too_large" },
    { check: "scope_mode", result: "needs_approval" }, { check: "synthetic_unknown", result: "pass" }, { check: "secrets", result: "found" }]),
  ["Possible secret found", "Blocked term found", "No em dashes", "Too large to check in full", "Outside the current mode"]);
  assert.deepEqual(checksOf('[{"check":"secrets","result":"pass"},{"check":1},"x"]'), [{ check: "secrets", result: "pass" }]);
  assert.deepEqual([checksOf(null), checksOf("{"), checksOf('{"check":"secrets"}')], [[], [], []]);

  // A held command is named as what it is, without a recipient line.
  const local = approvalCard(actionRow({ channel: "other", operation: "destructive_command", recipient_or_target: "this computer", subject_or_summary: "rm -rf build (synthetic)", preview: null }), TOKEN, []);
  assert.equal(local.title, "Approval needed: A command on your computer");
  assert.equal(local.summary, "Held: A command on your computer\nWhat: rm -rf build (synthetic)\nNothing was run. Approve lets the agent run exactly this once.");
  assert.deepEqual(local.buttons.map((b) => b.id), ["approve", "deny", "pause"], "all of it is on the card");
  // A command that was cut, scrubbed or stored short, and an edit with its text, are not.
  const of = (over: Partial<ActionRow>) => approvalCard(actionRow({ channel: "other", operation: "destructive_command", recipient_or_target: "this computer", preview: null, ...over }), TOKEN, []);
  for (const over of [{ subject_or_summary: `rm -rf ${"a ".repeat(120)}` }, { subject_or_summary: "rm -rf a b..." }, { subject_or_summary: "rm -rf /Users/sampleuser/x" }, { subject_or_summary: null },
    { operation: "docs_edit", subject_or_summary: "README.md", preview: "New text" }]) {
    const cut = of(over);
    assert.deepEqual(cut.buttons.map((b) => b.id), ["deny", "pause"], JSON.stringify(over));
    assert.match(cut.summary, /\nNot on this card: the (?:whole )?text\nNothing was run\. To see all of it and approve it, run align approve-action /);
  }
  // Another channel and a target that is not an address.
  const pr = approvalCard(actionRow({ channel: "github_pr", operation: "create_pr", recipient_or_target: "octo-org/demo-repo", subject_or_summary: null }), TOKEN, []);
  assert.equal(pr.summary, `Channel: GitHub pull request (create pr)\nTo: oc***\nNot on this card: the full address, the text\nNothing was sent. ${computer}`);
});

test("the failover, test and Mission Pass cards, the card stored on a notification, and an alert's text", () => {
  const fo: FailoverRow = {
    failover_id: "fo_0123456789abcdef", mission_id: "ms_0123456789abcdef", session_id: "ses_synthetic_1", from_harness: "claude-code", to_harness: "codex", reason: "usage_limit",
    status: "prompted", decided_by: null, decided_via: null, note: null, created_at: T, decided_at: null,
  };
  const f = failoverRemoteCard(fo, "relay-refactor (synthetic)", "codex", TOKEN);
  assert.deepEqual([f.action_id, f.mission_id, f.title], ["fo_0123456789abcdef", "ms_0123456789abcdef", "Claude Code reached its usage limit"]);
  assert.deepEqual(f.buttons, [{ id: "failover", label: "Switch to Codex" }, { id: "deny", label: "Hold" }]);
  assert.ok(f.summary.startsWith("Mission: relay-refactor (synthetic)\nCodex is available."));
  // One stop has one headline: the Slack card and the desktop notice of the same row start with the same sentence, for
  // every reason. "overload" covers rate limit errors and every 5xx answer, so neither says the provider "is overloaded".
  for (const [reason, from, words] of [["usage_limit", "claude-code", "Claude Code reached its usage limit"], ["overload", "codex", "Codex keeps failing with provider errors"]] as const) {
    const row: FailoverRow = { ...fo, reason, from_harness: from, to_harness: "gemini-cli" };
    const card = failoverRemoteCard(row, "relay-refactor (synthetic)", "gemini-cli", TOKEN);
    const notice = failoverCard(row, "relay-refactor (synthetic)", "gemini-cli");
    assert.deepEqual([card.title, notice.title], [words, words], reason);
    assert.equal(card.title, `${from === "codex" ? "Codex" : "Claude Code"} ${stopWords(reason)}`);
    // The notice of what happened afterwards starts with it too.
    assert.ok(failoverNotice({ ...row, status: "held", decided_by: "human_cli", decided_at: T }, null).title.startsWith(`${card.title}. `), reason);
  }
  assert.doesNotMatch(stopWords("overload"), /overloaded/);

  const t = testCard(TOKEN);
  assert.deepEqual([t.action_id, t.approval_token, t.buttons.length, t.buttons[0].id], ["test", TOKEN, 1, "approve"]);

  const pass = { kind: "mission_pass" as const, mission_id: "ms_0123456789abcdef", until: T + 4 * 3_600_000 };
  assert.equal(relaxActionId(pass), `mission_pass:ms_0123456789abcdef:${T + 4 * 3_600_000}`);
  assert.deepEqual(relaxActionOf(relaxActionId(pass)), pass);
  for (const bad of ["mission_pass:ms_0123456789abcdef", "mission_pass:ms_nothex:1", `boundary_remove:bd_1:${T}`, `mission_pass:ms_0123456789abcdef:${T}x`, ""]) assert.equal(relaxActionOf(bad), null, bad);
  const p = missionPassCard(pass, "relay-refactor (synthetic)", TOKEN, T);
  assert.deepEqual([p.action_id, p.title, p.buttons.map((b) => b.id)], [relaxActionId(pass), "Mission Pass requested", ["approve", "deny"]]);
  assert.ok(p.summary.includes("about 4 hours") && p.summary.includes("Sends to other people are still held one by one."));

  const spec = { action_kind: "external_action", action_id: ACTION, payload_sha256: "a".repeat(64), buttons: [{ id: "approve", label: "Approve" }, { id: "launch", label: "Launch" }], checks: ["x", 1] };
  assert.deepEqual(cardSpecOf({ card_json: JSON.stringify(spec) }), { ...spec, buttons: [{ id: "approve", label: "Approve" }], checks: ["x"] });
  for (const bad of [null, "", "{", "[]", JSON.stringify({ ...spec, action_kind: "delete" }), JSON.stringify({ ...spec, action_id: "" })]) assert.equal(cardSpecOf({ card_json: bad }), null);

  const a = alertText("CI failed for person@example.test \u2014 again", "Line one\nReply to other@example.test");
  assert.ok(!JSON.stringify(a).includes("@example.test") && !a.title.includes("\u2014"));
  assert.ok(a.body.includes("\n"), "an alert's body keeps its lines");
});

// ---- module rules ---------------------------------------------------------------------------------------------------

test("src/supervision/remote starts no program, reads fetch and WebSocket only through its deps, and writes no dashes", () => {
  const dir = fileURLToPath(new URL("../../src/supervision/remote/", import.meta.url));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
  assert.deepEqual(files, ["config.ts", "decisions.ts", "remote-text.ts", "slack.ts", "tokens.ts", "transport.ts"]);
  const banned = ["child", "process"].join("_");
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(!src.includes(banned), `${f}: no subprocess module`);
    assert.ok(!/[\u2014\u2013]/.test(src), `${f}: no dashes`);
    assert.ok(!/node:https?|node:net|node:tls|node:dgram/.test(src), `${f}: no connection of its own`);
    assert.ok(!/tx\([^)]*async/.test(src), `${f}: no await inside a transaction`);
    assert.ok(!/console\.|process\.std(out|err)/.test(src), `${f}: nothing is logged`);
    const code = src.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    if (f !== "slack.ts") assert.ok(!/\bfetch\(|\bWebSocket\b/.test(code), `${f}: only the transport talks to Slack`);
  }
  const slack = fs.readFileSync(path.join(dir, "slack.ts"), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
  // The only uses of the globals are inside realSlackDeps, behind `globalThis.`, so they are looked up per call.
  assert.deepEqual([...slack.matchAll(/(?<![.\w])fetch\(/g)].length, 0, "every fetch goes through deps.fetch or globalThis.fetch");
  assert.deepEqual([...slack.matchAll(/new (?!deps\.|globalThis\.)\w*WebSocket\(/g)].length, 0);
  assertNoShimRun();
});
