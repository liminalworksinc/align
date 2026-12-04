// Production build, loopback only, with disposable identities and fixed synthetic bytes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";

const scope = "coordination:relay";
const baseline = ["align_list_goals", "align_get_goal", "align_list_change_requests", "align_get_decision_record",
  "align_get_directives", "align_get_limits", "align_get_asks", "align_get_goal_activity", "align_get_brief"];
const tools = ["align_sessions", "align_send", "align_dispatch_plan", "align_handback", "align_poll", "align_inbox", "align_control"];
const payloads = { message: '{"fixture":"hello"}', plan: '{"fixture":"docs_review"}' };
function content(kind) {
  const payload = payloads[kind];
  return { payload, digest: createHash("sha256").update(payload).digest("hex"), bytes: Buffer.byteLength(payload) };
}

test("v3 relay rehearsal", { timeout: 120_000 }, async (t) => {
  const fixture = await createCoordinationFixture({ production: true });
  const { start, stop, request, post, expect, signup, pair, connect, rpc, list, key } = fixture;
  t.after(fixture.cleanup);
  let alice, bob, charlie, ws, A, B, otherB, outsider, plain, author, otherApp, recipient, foreignApp, targetA, targetB;
  const url = "/api/v2/v3";
  const get = (route, auth) => request("GET", route, undefined, auth);
  const write = (route, body, auth) => post(`${url}${route}`, { workspace_id: ws, ...body }, auth);
  const register = async (device, opted_in = true) => expect(await write("/sessions", { action: "register", harness: "codex", opted_in }, device), 200);
  const call = (app, name, args) => rpc(app, "tools/call", { name: `align_${name}`, arguments: args });
  async function tool(app, name, args) {
    const { result, error } = await call(app, name, args);
    assert.ok(result?.structuredContent && !result.isError && !error, JSON.stringify(result ?? error));
    return result.structuredContent;
  }
  async function rejected(app, name, args, code) {
    const { result, error } = await call(app, name, args);
    assert.ok(result?.isError || error, "Expected tool to refuse");
    if (code) assert.equal(result?.structuredContent?.error, code);
  }
  const propose = (target_id, kind = "message", extra = {}) => {
    const { digest, bytes } = content(kind);
    return tool(author, kind === "message" ? "send" : "dispatch_plan", { target_id, digest, bytes, idempotency_key: key(), ...extra });
  };
  const decide = (r, user, decision) => write(`/consent/${r.id}`, { decision, digest: content(r.kind).digest }, user);
  const redeem = (r, device, override = {}, grant = r.grant_id) => write(`/grants/${grant}/redeem`, { request_id: r.id, ...content(r.kind), ...override }, device);
  const transition = (r, device, action) => write("/sessions", { id: r.id, action }, device);
  const dbRead = (query, ...args) => {
    const db = new DatabaseSync(path.join(fixture.data, "v2", "align.sqlite"), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  const row = (r) => dbRead("SELECT status,payload_json FROM v3_relay_requests WHERE id=?", r.id)[0];
  const grantRow = (r) => dbRead("SELECT id,rule_id,consumed_at,voided_at FROM v3_transfer_grants WHERE request_id=?", r.id)[0];
  function state(r, status, payload = null) {
    assert.deepEqual({ ...row(r) }, { status, payload_json: payload });
  }
  const on = (app, id) => tool(app, "poll", { id });
  async function finish(r, device, fixtureName) {
    const delivery = expect(await transition(r, device, "claim"), 200);
    assert.equal(delivery.status, "delivered");
    assert.equal(delivery.fixture, fixtureName);
    assert.equal(expect(await transition(r, device, "acknowledge"), 200).status, "acknowledged");
    assert.equal(expect(await transition(r, device, "handback"), 200).status, "completed");
    assert.equal((await tool(author, "handback", { id: r.id })).status, "completed");
  }

  await t.test("schema 37, default-off routes and catalogs, and hosted policy refusal", async () => {
    await start();
    assert.equal(dbRead("PRAGMA user_version")[0].user_version, 37);
    assert.deepEqual(dbRead("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'v3_*' ORDER BY name").map(r => r.name),
      ["v3_relay_requests", "v3_relay_sessions", "v3_standing_rules", "v3_transfer_grants"]);
    alice = await signup("alice"); bob = await signup("bob"); charlie = await signup("charlie");
    ws = expect(await post("/api/v2/workspaces", { name: "Relay rehearsal" }, alice), 201).id;
    const invite = expect(await post(`/api/v2/workspaces/${ws}/invites`, { email: bob.email, role: "owner" }, alice), 201);
    expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, bob), 200);
    const foreign = expect(await post("/api/v2/workspaces", { name: "Unrelated rehearsal" }, charlie), 201).id;
    A = await pair(alice, ws); B = await pair(bob, ws); otherB = await pair(bob, ws); outsider = await pair(charlie, foreign);
    plain = await connect(alice, ws);
    for (const auth of [A, plain]) assert.deepEqual((await list(auth)).sort(), [...baseline].sort());
    const meta = expect(await get("/.well-known/oauth-protected-resource/api/mcp"), 200);
    assert.ok(!meta.scopes_supported.includes(scope));
    expect(await get(`${url}/consent?workspace_id=${ws}`, alice), 404);
    expect(await get(`${url}/sessions?workspace_id=${ws}`, A), 404);
    expect(await write("/standing-rules", {}, alice), 404);
    expect(await write("/grants/grant_disabled/redeem", {}, A), 404);
    expect(await get(`/app/consent?workspace_id=${ws}`, alice), 404);
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { isV3RelayEnabled } from './lib/v2/v3-relay-policy.mts';
      process.env.ALIGN_V3_RELAY = '1';
      assert.equal(isV3RelayEnabled(), false);
      process.env.ALIGN_TEST_IDP = '1'; process.env.HOSTED = '1';
      assert.equal(isV3RelayEnabled(), false);
      delete process.env.HOSTED;
      assert.equal(isV3RelayEnabled(), true);
    `], { env: {} });
    await stop();
    await start(false, { relay: true });
    foreignApp = await connect(charlie, foreign, { scope });
  });

  await t.test("runtime consent page, exact relay catalog and owner-private sessions", async () => {
    const page = await get(`/app/consent?workspace_id=${ws}`, alice);
    expect(page, 200);
    assert.match(page.text, /Consent inbox/);
    expect(await get("/app/consent?workspace_id=bad", alice), 404);
    const meta = expect(await get("/.well-known/oauth-protected-resource/api/mcp"), 200);
    assert.ok(meta.scopes_supported.includes(scope));
    author = await connect(alice, ws, { scope });
    otherApp = await connect(alice, ws, { scope });
    recipient = await connect(bob, ws, { scope });
    for (const auth of [A, plain]) assert.deepEqual((await list(auth)).sort(), [...baseline].sort());
    assert.deepEqual((await list(author)).sort(), [...baseline, ...tools].sort());
    assert.deepEqual(await tool(author, "inbox", { action: "list" }), { requests: [], consent_in_browser: true });
    targetA = await register(A); targetB = await register(B);
    assert.deepEqual((await tool(author, "sessions", {})).sessions.map(s => s.id), [targetA.id]);
    assert.deepEqual((await tool(recipient, "sessions", {})).sessions.map(s => s.id), [targetB.id]);
  });

  await t.test("same owner still needs author consent and separate exact one-time redemption", async () => {
    const { digest, bytes } = content("message");
    const input = { target_id: targetA.id, digest, bytes, idempotency_key: key() };
    await rejected(author, "send", { ...input, payload: "not accepted" });
    await rejected(author, "send", { ...input, bytes: bytes + 1 }, "bad_request");
    const first = await tool(author, "send", input);
    assert.deepEqual(await tool(author, "send", input), first);
    await rejected(author, "send", { ...input, target_id: targetB.id }, "relay_conflict");
    state(first, "pending_consent"); assert.equal(grantRow(first), undefined);
    assert.equal(expect(await redeem(first, A, {}, "grant_unissued"), 409).error, "grant_void");
    const held = expect(await decide(first, alice, "allow_author"), 200);
    state(first, "accepted_awaiting_payload");
    assert.equal(grantRow(first).consumed_at, null);
    assert.equal((await on(author, first.id)).grant_id, held.grant_id);
    assert.equal(expect(await decide(first, alice, "allow_author"), 200).grant_id, held.grant_id);
    await rejected(otherApp, "poll", { id: first.id }, "not_found");
    expect(await transition(first, A, "claim"), 409);
    for (const override of [{ payload: "arbitrary fixture text" }, { digest: "0".repeat(64) }, { bytes: bytes + 1 }]) {
      expect(await redeem(held, A, override), 400);
      state(first, "accepted_awaiting_payload"); assert.equal(grantRow(first).consumed_at, null);
    }
    assert.equal(expect(await redeem(held, A, {}, "grant_wrong"), 409).error, "grant_void");
    const replies = await Promise.all([redeem(held, A), redeem(held, A)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    assert.equal(replies.find(r => r.status === 409).json.error, "grant_void");
    state(first, "queued", payloads.message); assert.ok(grantRow(first).consumed_at);
    assert.equal((await on(author, first.id)).grant_id, undefined);
    await finish(first, A, "hello");
  });

  await t.test("cross-owner deny and accept, exact-device handback, and review round", async () => {
    const denied = await propose(targetB.id, "plan");
    state(denied, "pending_consent");
    await rejected(recipient, "poll", { id: denied.id }, "not_found");
    await rejected(foreignApp, "poll", { id: denied.id }, "not_found");
    expect(await decide(denied, charlie, "accept"), 404);
    expect(await decide(denied, alice, "accept"), 404);
    expect(await decide(denied, bob, "allow_author"), 404);
    expect(await transition(denied, outsider, "claim"), 404);
    expect(await transition(denied, recipient, "claim"), 401);
    assert.equal(expect(await decide(denied, bob, "deny"), 200).status, "denied");
    state(denied, "denied"); assert.equal(grantRow(denied), undefined);
    const first = await propose(targetB.id, "plan");
    const inbox = expect(await get(`${url}/consent?workspace_id=${ws}`, bob), 200);
    assert.equal(inbox.requests.find(r => r.id === first.id).digest, content("plan").digest);
    assert.equal(expect(await decide(first, bob, "accept"), 200).status, "pending_consent");
    state(first, "pending_consent"); assert.equal(grantRow(first), undefined);
    const held = expect(await decide(first, alice, "allow_author"), 200);
    state(first, "accepted_awaiting_payload");
    expect(await redeem(held, B), 404);
    expect(await redeem(held, outsider), 404);
    expect(await redeem(held, recipient), 401);
    expect(await redeem(held, A), 200);
    expect(await transition(first, otherB, "claim"), 404);
    expect(await transition(first, A, "claim"), 404);
    await finish(first, B, "docs_review");
    const round = await propose(targetB.id, "plan", { parent_request_id: first.id });
    assert.equal(round.task_id, first.task_id); assert.equal(round.round, 2);
    await rejected(author, "dispatch_plan", { target_id: targetB.id, digest: content("plan").digest, bytes: content("plan").bytes,
      idempotency_key: key(), parent_request_id: first.id }, "relay_conflict");
    const old = await propose(targetB.id, "plan");
    expect(await decide(old, alice, "allow_author"), 200);
    const accepted = expect(await decide(old, bob, "accept"), 200);
    assert.equal(accepted.status, "accepted_awaiting_payload"); assert.equal(accepted.grant_id, undefined);
    const grant = (await on(author, old.id)).grant_id;
    expect(await decide(old, bob, "deny"), 200);
    assert.ok(grantRow(old).voided_at);
    expect(await redeem(old, A, {}, grant), 409);
  });

  await t.test("standing rules cover receipt only; revoke or epoch change blocks delivery", async () => {
    const add = async () => expect(await write("/standing-rules", { sender_id: alice.id, kind: "message", max_payload_bytes: 64 }, bob), 200);
    const revoke = (id) => request("DELETE", `${url}/standing-rules`, { workspace_id: ws, id }, bob);
    let rule = await add();
    let first = await propose(targetB.id);
    state(first, "pending_consent"); assert.equal(grantRow(first), undefined);
    let held = expect(await decide(first, alice, "allow_author"), 200);
    assert.equal(grantRow(first).rule_id, rule.id); state(first, "accepted_awaiting_payload");
    expect(await revoke(rule.id), 200);
    state(first, "cancelled"); assert.ok(grantRow(first).voided_at);
    expect(await redeem(held, A), 409);
    const afterRevoke = await propose(targetB.id);
    assert.equal(expect(await decide(afterRevoke, alice, "allow_author"), 200).status, "pending_consent");
    assert.equal(grantRow(afterRevoke), undefined);
    rule = await add(); first = await propose(targetB.id);
    held = expect(await decide(first, alice, "allow_author"), 200);
    expect(await redeem(held, A), 200);
    state(first, "queued", payloads.message);
    expect(await revoke(rule.id), 200);
    state(first, "cancelled"); assert.ok(grantRow(first).voided_at);
    expect(await transition(first, B, "claim"), 409);
    const stale = await propose(targetB.id);
    expect(await decide(stale, bob, "accept"), 200);
    const staleGrant = expect(await decide(stale, alice, "allow_author"), 200);
    await register(B, false);
    expect(await redeem(staleGrant, A), 404);
    const fresh = await register(B);
    assert.equal(fresh.id, targetB.id); assert.ok(fresh.epoch > targetB.epoch);
    await rejected(author, "poll", { id: stale.id }, "not_found");
    expect(await redeem(staleGrant, A), 404);
    expect(await transition(stale, B, "claim"), 404);
    state(stale, "accepted_awaiting_payload"); assert.equal(grantRow(stale).consumed_at, null);
  });

  await t.test("browser writes require cookie, same origin and recorded identity", async () => {
    const r = await propose(targetB.id, "plan");
    const rule = expect(await write("/standing-rules", { sender_id: alice.id, kind: "plan", max_payload_bytes: 64 }, bob), 200);
    const cases = [
      ["POST", `/consent/${r.id}`, { decision: "accept", digest: content("plan").digest }],
      ["POST", "/standing-rules", { sender_id: alice.id, kind: "plan", max_payload_bytes: 64 }],
      ["DELETE", "/standing-rules", { id: rule.id }],
    ];
    for (const [method, route, fields] of cases) {
      const submit = auth => request(method, `${url}${route}`, { workspace_id: ws, ...fields }, auth);
      assert.equal(expect(await submit({ ...bob, site: false }), 403).error, "browser_required");
      assert.equal(expect(await submit({ ...bob, site: false, headers: { origin: "https://example.invalid" } }), 403).error, "cross_site");
      for (const auth of [{ ...B, site: true }, { ...bob, ...B }]) {
        assert.equal(expect(await submit(auth), 403).error, "bearer_not_allowed");
      }
      expect(await submit(charlie), 404);
    }
    expect(await request("DELETE", `${url}/standing-rules`, { workspace_id: ws, id: rule.id }, alice), 404);
    state(r, "pending_consent"); assert.equal(grantRow(r), undefined);
  });
});
