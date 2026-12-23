#!/usr/bin/env node
// The live relay between two people's computers, against a production build on loopback with disposable identities.
// Run after `next build`. The approval key here is a throwaway software key: it stands in for the helper on a Mac and
// proves nothing about a person. What it shares with the real helper is the signed format.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";
import { approvalKeyId, canonicalJson, challengeIdFor, personRuleStatement, personSubject, relayItem, ruleScope, sha256Hex } from "../lib/v2/v3-approval.mts";

const ALL = ["change", "message", "review"];
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function approver() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64");
  const keyId = approvalKeyId(x963);
  // What the helper signs: the statement the window showed, and a challenge id that commits to a fresh nonce, to the
  // rule the statement describes (`shown.subject`, `shown.binding`) and to the one request the window was about (`item`).
  return { publicKey: x963, keyId, sign(shown, decision, item = null, over = {}) {
    const nonce = randomBytes(16).toString("hex");
    const payload = canonicalJson({ v: 1, kind: "person_rule",
      challenge_id: challengeIdFor(nonce, sha256Hex(ruleScope("person", shown.subject, shown.binding)), item === null ? null : sha256Hex(item)), nonce,
      statement_sha256: sha256Hex(shown.statement), decision, device_id: keyId, policy_rev: 1, decided_at: Date.now(), helper_version: "software-test-double", ...over });
    return { payload, signature: sign("sha256", Buffer.from(payload, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64") };
  } };
}

test("v3 live relay", { timeout: 420_000 }, async (t) => {
  const fixture = await createCoordinationFixture({ production: true });
  const { start, stop, request, post, expect, signup, pair, key } = fixture;
  t.after(fixture.cleanup);
  const url = "/api/v2/v3/relay";
  const refusals = [];
  async function call(method, route, body, auth) {
    const r = await request(method, `${url}${route}`, body, auth);
    if (r.status >= 400 && r.status !== 404) refusals.push({ route, status: r.status, code: r.json?.error, message: r.json?.message });
    return r;
  }
  const get = (route, auth) => call("GET", route, undefined, auth);
  const send = (route, body, auth) => call("POST", route, body, auth);
  /** A refusal with this status and code. */
  async function refused(response, status, code) {
    const r = await response;
    assert.equal(r.status, status, `${r.status} ${r.json?.error ?? r.text.slice(0, 200)}`);
    if (code) assert.equal(r.json?.error, code);
    return r.json;
  }
  const ok = async (response) => expect(await response, 200);
  const db = () => new DatabaseSync(path.join(fixture.data, "v2", "align.sqlite"));
  function read(query, ...args) {
    const d = db();
    try { return d.prepare(query).all(...args).map((r) => ({ ...r })); } finally { d.close(); }
  }
  const handoffRow = (id) => read("SELECT state, payload, held, held_sender, held_recipient, expires_at, recipient_authority, draft_branch FROM v3_handoffs WHERE id=?", id)[0];
  const holds = (id) => { const r = handoffRow(id); return [r.held, r.held_sender, r.held_recipient]; };
  const grantRow = (id) => read("SELECT id, consumed_at, voided_at FROM v3_delivery_grants WHERE handoff_id=?", id)[0];
  const count = (table) => read(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;
  const sessionToken = (cookie) => decodeURIComponent(/session_token=([^;]+)/.exec(cookie)?.[1] ?? "").split(".")[0];
  /** Move when a browser session signed in (the auth library's createdAt), in the column's own format. */
  function signedInAt(who, ms) {
    const d = db();
    try {
      const row = d.prepare("SELECT createdAt FROM ba_session WHERE token = ?").get(sessionToken(who.cookie));
      assert.ok(row, "no such session");
      d.prepare("UPDATE ba_session SET createdAt = ? WHERE token = ?").run(typeof row.createdAt === "number" ? ms : new Date(ms).toISOString(), sessionToken(who.cookie));
    } finally { d.close(); }
  }
  const stale = (who) => signedInAt(who, Date.now() - 16 * 60_000);
  const fresh = (who) => signedInAt(who, Date.now());

  let ann, bo, cy, dee, ws, A, B, C, outsider, keyA, keyB, keyC, people, wsLabel;
  /** What an approval window shows about one person, and the rule it describes: the statement, its binding and its subject. */
  const shown = (person, direction, actions, draftBranch = false) => ({
    ...personRuleStatement({ person: people[person.id], workspace: wsLabel, direction, actions, draftBranch }),
    subject: personSubject(ws, person.id, direction),
  });
  /** One request as a one-time approval names it: to send it (by the sender's own id), to accept it or to release it. */
  const sendItem = (p) => relayItem({ purpose: "send", id: p.correlation_id, action: p.action, digest: p.digest, bytes: p.bytes });
  const itemFor = (purpose, h) => relayItem({ purpose, id: h.id, action: h.action, digest: h.digest, bytes: h.bytes });
  const body = (text) => ({ payload: text, digest: sha(text), bytes: Buffer.byteLength(text) });
  let serial = 0;
  function proposal(to, text, over = {}) {
    const { digest, bytes } = body(text);
    return { workspace_id: ws, correlation_id: key(), recipient_id: to.id, action: "message", expires_at: Date.now() + 3_600_000, digest, bytes,
      summary: `Request ${++serial}`, ...over };
  }
  const propose = (device, to, text, over) => send("/requests", proposal(to, text, over), device);
  /** A proposal with its sender's one-time approval for exactly that request, as their computer makes it. */
  function approved(approval, to, text, over = {}, window = {}) {
    const p = proposal(to, text, over);
    return { ...p, signed: approval.sign(shown(to, "send", window.actions ?? [p.action]), window.choice ?? "once", sendItem(p)) };
  }
  const proposeOnce = (device, approval, to, text, over, window) => send("/requests", approved(approval, to, text, over, window), device);
  const decide = (auth, id, decision, signed) => send(`/requests/${id}`, { workspace_id: ws, decision, ...(signed ? { signed } : {}) }, auth);
  const upload = (device, h, text, over = {}) => send(`/requests/${h.id}/upload`, { workspace_id: ws, grant_id: h.grant_id, ...body(text), ...over }, device);
  const claim = (device, id) => send(`/requests/${id}/claim`, { workspace_id: ws }, device);
  const rule = (auth, person, direction, extra = {}) =>
    send("/rules", { workspace_id: ws, person_id: person.id, direction, actions: ALL, draft_branch: false, ...extra }, auth);
  const unrule = (auth, id) => call("DELETE", "/rules", { workspace_id: ws, id }, auth);
  const account = (auth, change) => send("/account", { workspace_id: ws, ...change }, auth);
  async function poll(device, cursor = 0, wait = 0) {
    const all = [];
    for (;;) {
      const page = await ok(get(`/poll?cursor=${cursor}&wait=${wait}`, device));
      all.push(...page.requests);
      if (page.requests.length < 50) return { cursor: page.cursor, requests: all };
      cursor = page.cursor;
    }
  }
  const seen = async (device, id) => (await poll(device)).requests.filter((r) => r.id === id).at(-1);
  async function registerKey(device, who, approval) {
    const asked = await ok(send("/approval-key", { public_key: approval.publicKey }, device));
    if (asked.registered) return asked;
    await ok(send("/approval-key/confirm", { code: asked.code }, who));
    return asked;
  }

  await t.test("below schema 38 the relay answers 503, switched off or mistyped it answers 404, and local defaults turn it on at schema 38", async () => {
    await start(false, { relay: true, env: { ALIGN_SCHEMA_MAX: "36" } });
    assert.equal(read("PRAGMA user_version")[0].user_version, 36);
    ann = await signup("ann"); bo = await signup("bo"); cy = await signup("cy"); dee = await signup("dee");
    ws = expect(await post("/api/v2/workspaces", { name: "Relay" }, ann), 201).id;
    for (const who of [bo, cy]) {
      const invite = expect(await post(`/api/v2/workspaces/${ws}/invites`, { email: who.email, role: "member" }, ann), 201);
      expect(await post(`/api/v2/invites/${invite.token}/accept`, {}, who), 200);
    }
    const elsewhere = expect(await post("/api/v2/workspaces", { name: "Elsewhere" }, dee), 201).id;
    A = await pair(ann, ws); B = await pair(bo, ws); C = await pair(cy, ws); outsider = await pair(dee, elsewhere);
    const unavailable = await refused(get(`/directory?workspace_id=${ws}`, A), 503, "relay_schema_unavailable");
    assert.equal(unavailable.message, "Requests between people are not available on this server yet.");
    await refused(propose(A, bo, "hello"), 503, "relay_schema_unavailable");
    await refused(get(`/requests?workspace_id=${ws}`, ann), 503, "relay_schema_unavailable");
    await refused(send("/approval-key/confirm", { code: "BCDF-GHJK" }, ann), 503, "relay_schema_unavailable");
    await refused(get("/poll?cursor=0", A), 503, "relay_schema_unavailable");
    assert.deepEqual(read("SELECT name FROM sqlite_master WHERE name IN ('v3_handoffs','v3_person_rules','v3_approval_keys')"), []);
    await stop();

    // Local mode without ALIGN_SCHEMA_MAX migrates to 45 by default; explicit ALIGN_V3_RELAY=0 turns the relay off.
    await start(false, { relay: false });
    assert.equal(read("PRAGMA user_version")[0].user_version, 45);
    for (const r of [get(`/directory?workspace_id=${ws}`, A), propose(A, bo, "hello"), get(`/requests?workspace_id=${ws}`, ann), get("/poll?cursor=0", A),
      send("/approval-key", { public_key: approver().publicKey }, A), rule(ann, bo, "send"), decide(ann, "ho_none", "accept"), account(A, { opted_in: true }),
      send("/rules", { nonsense: true }, ann), request("GET", `/app/relay?workspace_id=${ws}`, undefined, ann),
      request("GET", "/app/approval-key?code=BCDF-GHJK", undefined, ann)]) assert.equal((await r).status, 404);
    await stop();

    // A non-empty typo (ALIGN_V3_RELAY=true) fails closed to 404 even in local mode.
    await start(false, { relay: "default", env: { ALIGN_V3_RELAY: "true" } });
    assert.equal((await get(`/directory?workspace_id=${ws}`, A)).status, 404);
    assert.equal((await request("GET", `/app/relay?workspace_id=${ws}`, undefined, ann)).status, 404);
    await stop();

    // Local mode defaults: neither ALIGN_V3_RELAY nor ALIGN_SCHEMA_MAX set, and no test identity provider.
    await start(false, { relay: "default", env: { ALIGN_TEST_IDP: "" } });
    assert.equal(read("PRAGMA user_version")[0].user_version, 45);
    const directory = await ok(get(`/directory?workspace_id=${ws}`, A));
    assert.deepEqual(directory.account, { opted_in: false, held: false });
    assert.deepEqual(directory.approval_key, { registered: false, key_id: null });
    assert.deepEqual(directory.people.map((p) => p.email).sort(), [bo.email, cy.email]);
    assert.equal(directory.people.every((p) => p.takes_requests === false), true);
    wsLabel = directory.workspace.label;
    assert.equal(wsLabel, `Relay [${ws}]`);
    people = { [ann.id]: `ann (${ann.email})`, ...Object.fromEntries(directory.people.map((p) => [p.id, p.label])) };
    assert.equal(people[bo.id], `bo (${bo.email})`);
    // Another workspace's device sees nothing here, and a browser cannot use a device route.
    await refused(get(`/directory?workspace_id=${ws}`, outsider), 404);
    assert.notEqual((await get(`/directory?workspace_id=${ws}`, ann)).status, 200);
    for (const page of [`/app/relay?workspace_id=${ws}`, "/app/approval-key?code=BCDF-GHJK"]) {
      const res = await request("GET", page, undefined, ann);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store", `${page} Cache-Control`);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer", `${page} Referrer-Policy`);
      assert.equal(res.headers.get("x-frame-options"), "DENY", `${page} X-Frame-Options`);
      assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'", `${page} CSP`);
    }
    assert.equal((await request("GET", `/app/inbox?workspace_id=${ws}`, undefined, ann)).status, 200);
    assert.equal((await request("GET", "/app/relay?workspace_id=nope", undefined, ann)).status, 404);
  });

  await t.test("an approval key is registered only from a browser signed in recently", async () => {
    keyA = approver(); keyB = approver(); keyC = approver();
    await refused(send("/approval-key", { public_key: "AAAA" }, A), 400, "bad_request");
    await refused(send("/approval-key", { public_key: keyA.publicKey }, ann), 403, "browser_not_allowed");
    const asked = await ok(send("/approval-key", { public_key: keyA.publicKey }, A));
    assert.equal(asked.registered, false);
    assert.equal(asked.key_id, keyA.keyId);
    assert.match(asked.code, /^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/);
    assert.equal(asked.verify_path, `/app/approval-key?code=${asked.code}`);
    // The code is stored hashed.
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_approval_key_requests WHERE code_hash=?", asked.code)[0].n, 0);
    // A device token cannot confirm, with or without a browser's Origin header.
    await refused(send("/approval-key/confirm", { code: asked.code }, A), 403, "browser_required");
    assert.notEqual((await send("/approval-key/confirm", { code: asked.code }, { ...A, site: true })).status, 200);
    // Someone else's browser does not find the code.
    await refused(send("/approval-key/confirm", { code: asked.code }, bo), 404);
    await refused(get(`/approval-key/confirm?code=${asked.code}`, bo), 404);
    // An old sign-in is not enough.
    stale(ann);
    await refused(send("/approval-key/confirm", { code: asked.code }, ann), 403, "reauth_required");
    assert.equal(count("v3_approval_keys"), 0);
    fresh(ann);
    // The page says what kind of key it is before the person confirms it: this one is Touch ID on their Mac.
    assert.deepEqual(await ok(get(`/approval-key/confirm?code=${asked.code.toLowerCase().replace("-", " ")}`, ann)),
      { device_name: "Fixture adapter", key_id: keyA.keyId, key_alg: "ecdsa-p256", assurance: "touch-id", replaces: null, expires_at: asked.expires_at });
    assert.deepEqual(await ok(send("/approval-key/confirm", { code: asked.code }, ann)), { device_id: A.adapterId, key_id: keyA.keyId, registered: true });
    await refused(send("/approval-key/confirm", { code: asked.code }, ann), 404);
    assert.deepEqual(await ok(send("/approval-key", { public_key: keyA.publicKey }, A)), { registered: true, key_id: keyA.keyId });
    assert.deepEqual((await ok(get(`/directory?workspace_id=${ws}`, A))).approval_key, { registered: true, key_id: keyA.keyId });
    await registerKey(B, bo, keyB);
    await registerKey(C, cy, keyC);
    assert.equal(count("v3_approval_keys"), 3);
  });

  await t.test("nothing is stored before the sender's approval, and a device token cannot make a rule", async () => {
    await refused(propose(A, bo, "hello"), 403, "relay_off");
    assert.deepEqual(await ok(account(A, { opted_in: true })), { workspace_id: ws, opted_in: true, held: false });
    await refused(propose(A, bo, "hello"), 409, "relay_unavailable");
    await ok(account(bo, { opted_in: true }));
    await ok(account(cy, { opted_in: true }));
    assert.equal((await ok(get(`/directory?workspace_id=${ws}`, A))).people.every((p) => p.takes_requests), true);
    await refused(propose(A, bo, "hello"), 403, "relay_send_not_approved");
    await refused(propose(A, ann, "hello"), 404);
    await refused(propose(A, dee, "hello"), 404);
    await refused(propose(outsider, bo, "hello"), 404);
    await refused(send("/requests", { ...proposal(bo, "hello"), payload: "hello" }, A), 400, "bad_request");
    await refused(propose(A, bo, "hello", { summary: "x".repeat(201) }), 400, "bad_request");
    await refused(propose(A, bo, "hello", { summary: "two\nlines" }), 400, "bad_request");
    await refused(propose(A, bo, "hello", { bytes: 256 * 1024 + 1 }), 400, "bad_request");
    assert.equal(count("v3_handoffs"), 0);

    // A device token alone makes no rule. Neither does a decision for a different statement, choice, or key.
    await refused(rule(A, bo, "send"), 403, "relay_needs_person");
    const sendAll = shown(bo, "send", ALL);
    await refused(rule(A, bo, "send", { signed: keyA.sign(shown(cy, "send", ALL), "always") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "once") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyB.sign(sendAll, "always") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", null, { decided_at: Date.now() - 16 * 60_000 }) }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", null, { kind: "repo_rule" }) }), 403, "decision_invalid");
    await refused(rule(outsider, bo, "send", { signed: approver().sign(sendAll, "always") }), 404);
    await refused(rule(A, bo, "send", { draft_branch: true, signed: keyA.sign(shown(bo, "send", ALL, true), "always") }), 400, "bad_request");
    // The words alone are not enough. The signed challenge id commits to the rule the window described and to the one
    // request it was about, so a decision made for another person, other terms or another request does not fit, even
    // when the statement text is the right one.
    await refused(rule(A, bo, "send", { signed: keyA.sign({ ...sendAll, subject: personSubject(ws, cy.id, "send") }, "always") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign({ ...sendAll, subject: personSubject(ws, bo.id, "receive") }, "always") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign({ ...sendAll, binding: shown(bo, "send", ["message"]).binding }, "always") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", null, { challenge_id: `ch_${randomBytes(32).toString("hex")}` }) }), 403, "decision_invalid");
    const drafted = proposal(bo, "the draft the window was about");
    const aboutDraft = sendItem(drafted);
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", aboutDraft) }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", aboutDraft), item_sha256: sha("another request") }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always"), item_sha256: sha256Hex(aboutDraft) }), 403, "decision_invalid");
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always", aboutDraft), item_sha256: "not-a-hash" }), 400, "bad_request");
    // "Allow once" in that window is for that request, and never makes a standing rule.
    await refused(rule(A, bo, "send", { signed: keyA.sign(sendAll, "once", aboutDraft), item_sha256: sha256Hex(aboutDraft) }), 403, "decision_invalid");
    assert.equal(count("v3_person_rules"), 0);
    assert.equal(count("v3_relay_decisions"), 0, "a refused decision is not used up");
    // "Always" in a window about one request makes the rule when the computer says which request it was.
    const signed = keyA.sign(sendAll, "always", aboutDraft);
    const made = await ok(rule(A, bo, "send", { signed, item_sha256: sha256Hex(aboutDraft) }));
    assert.deepEqual({ person_id: made.person_id, direction: made.direction, actions: made.actions, draft_branch: made.draft_branch, source: made.source },
      { person_id: bo.id, direction: "send", actions: ALL, draft_branch: false, source: "device" });
    // The same signed decision is good once.
    await refused(rule(A, bo, "send", { signed, item_sha256: sha256Hex(aboutDraft) }), 409, "decision_used");
    // And it is not a one-time approval to send that request, or any other.
    await ok(unrule(A, made.id));
    await refused(send("/requests", { ...drafted, signed }, A), 403, "decision_invalid");
    const remade = await ok(rule(A, bo, "send", { signed: keyA.sign(sendAll, "always") }));
    assert.equal(remade.source, "device");
    // From the browser: a recent sign-in, or nothing.
    stale(bo);
    await refused(rule(bo, ann, "receive", { draft_branch: true }), 403, "reauth_required");
    fresh(bo);
    const receiving = await ok(rule(bo, ann, "receive", { draft_branch: true }));
    assert.equal(receiving.source, "browser");
    assert.deepEqual((await ok(get(`/rules?workspace_id=${ws}`, B))).rules.map((r) => r.id), [receiving.id]);
    assert.deepEqual((await ok(get(`/rules?workspace_id=${ws}`, ann))).rules.map((r) => r.id), [remade.id]);
  });

  let first;
  await t.test("with both rules a request is accepted at once, uploaded once and claimed once", async () => {
    const text = "Please rename the flag.\n";
    const start = (await poll(B)).cursor;
    const input = proposal(bo, text, { action: "change" });
    first = await ok(send("/requests", input, A));
    assert.equal(first.state, "accepted");
    assert.equal(first.role, "sender");
    assert.match(first.grant_id, /^dgrant_/);
    assert.deepEqual(await ok(send("/requests", input, A)), first);
    await refused(send("/requests", { ...input, digest: sha("other") }, A), 409, "relay_conflict");
    assert.deepEqual({ ...handoffRow(first.id), expires_at: 0 },
      { state: "accepted", payload: null, held: 0, held_sender: 0, held_recipient: 0, expires_at: 0, recipient_authority: "rule", draft_branch: 1 });
    const arrived = (await poll(B, start)).requests;
    assert.equal(arrived.length, 1);
    assert.deepEqual({ id: arrived[0].id, role: arrived[0].role, state: arrived[0].state, draft: arrived[0].draft_branch, person: arrived[0].person.label, grant: arrived[0].grant_id },
      { id: first.id, role: "recipient", state: "accepted", draft: true, person: people[ann.id], grant: undefined });
    assert.equal(arrived[0].summary, input.summary);

    // Only the sender's own device uploads, and only the exact bytes the grant covers.
    await refused(upload(B, first, text), 404);
    await refused(upload(A, first, `${text} `), 400, "bad_request");
    await refused(upload(A, first, text, { digest: sha("x") }), 400, "bad_request");
    await refused(upload(A, first, text, { grant_id: "dgrant_other" }), 409, "grant_void");
    await refused(claim(B, first.id), 409, "relay_conflict");
    assert.equal(handoffRow(first.id).payload, null);
    assert.equal(grantRow(first.id).consumed_at, null);

    // The recipient's computer is already waiting. It hears within a second of the upload.
    const cursor = (await poll(B)).cursor;
    const waiting = get(`/poll?cursor=${cursor}&wait=20`, B);
    await delay(400);
    const sentAt = Date.now();
    assert.equal((await ok(upload(A, first, text))).state, "deliverable");
    const heard = await ok(waiting);
    assert.ok(Date.now() - sentAt < 2000, `the waiting poll took ${Date.now() - sentAt} ms`);
    assert.deepEqual(heard.requests.map((r) => [r.id, r.state]), [[first.id, "deliverable"]]);
    assert.equal(handoffRow(first.id).payload, text);
    assert.ok(grantRow(first.id).consumed_at);
    await refused(upload(A, first, text), 409, "grant_void");
    await refused(claim(A, first.id), 404);
    await refused(claim(C, first.id), 404);
    const delivered = await ok(claim(B, first.id));
    assert.equal(delivered.payload, text);
    assert.equal(delivered.state, "claimed");
    assert.equal(delivered.draft_branch, true);
    assert.equal(delivered.digest, sha(text));
    // Handed over once, then gone from the server.
    assert.deepEqual({ ...handoffRow(first.id), expires_at: 0 },
      { state: "claimed", payload: null, held: 0, held_sender: 0, held_recipient: 0, expires_at: 0, recipient_authority: "rule", draft_branch: 1 });
    await refused(claim(B, first.id), 409, "relay_conflict");
    assert.equal((await seen(A, first.id)).state, "claimed");
    // With nothing new, a poll waits and comes back empty.
    const idle = Date.now();
    const quiet = await ok(get(`/poll?cursor=${(await poll(B)).cursor}&wait=1`, B));
    assert.deepEqual(quiet.requests, []);
    assert.ok(Date.now() - idle >= 900);
  });

  await t.test("a device token cannot accept: only the person can, in a recent browser or by signing", async () => {
    const receiving = (await ok(get(`/rules?workspace_id=${ws}`, bo))).rules[0];
    assert.deepEqual(await ok(unrule(B, receiving.id)), { id: receiving.id, revoked: true });
    const h = await ok(propose(A, bo, "one"));
    assert.equal(h.state, "pending_consent");
    assert.equal(h.grant_id, undefined);
    assert.equal(grantRow(h.id), undefined);
    await refused(upload(A, { ...h, grant_id: "dgrant_none" }, "one"), 409, "grant_void");
    await refused(decide(B, h.id, "accept"), 403, "relay_needs_person");
    const toAccept = itemFor("accept", h);
    await refused(decide(A, h.id, "accept", keyA.sign(shown(bo, "send", ["message"]), "once", toAccept)), 404);
    await refused(decide(C, h.id, "accept", keyC.sign(shown(ann, "receive", ["message"]), "once", toAccept)), 404);
    await refused(decide(B, h.id, "accept", keyB.sign(shown(ann, "receive", ["review"]), "once", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign(shown(ann, "receive", ["message", "review"]), "once", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign(shown(ann, "receive", ALL, true), "once", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign(shown(ann, "send", ["message"]), "once", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign(shown(ann, "receive", ["message"]), "always", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyA.sign(shown(ann, "receive", ["message"]), "once", toAccept)), 403, "decision_invalid");
    // The right words from the right person, signed about something else: no request, another request, another
    // purpose, other bytes, another size, another kind, or the sender's own id for it.
    const receiving1 = shown(ann, "receive", ["message"]);
    const elsewhere = [null, itemFor("accept", { ...h, id: "ho_another" }), itemFor("release", h), itemFor("accept", { ...h, digest: sha("other bytes") }),
      itemFor("accept", { ...h, bytes: h.bytes + 1 }), itemFor("accept", { ...h, action: "review" }), relayItem({ purpose: "send", id: h.id, action: h.action, digest: h.digest, bytes: h.bytes })];
    for (const item of elsewhere) await refused(decide(B, h.id, "accept", keyB.sign(receiving1, "once", item)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign({ ...receiving1, subject: personSubject(ws, cy.id, "receive") }, "once", toAccept)), 403, "decision_invalid");
    await refused(decide(B, h.id, "accept", keyB.sign(receiving1, "once", toAccept, { challenge_id: `ch_${randomBytes(32).toString("hex")}` })), 403, "decision_invalid");
    stale(bo);
    await refused(decide(bo, h.id, "accept"), 403, "reauth_required");
    fresh(bo);
    assert.equal(handoffRow(h.id).state, "pending_consent");
    const once = keyB.sign(receiving1, "once", toAccept);
    const accepted = await ok(decide(B, h.id, "accept", once));
    assert.equal(accepted.state, "accepted");
    assert.equal(accepted.grant_id, undefined, "the grant goes to the sender only");
    assert.equal(handoffRow(h.id).recipient_authority, "device");
    const ready = await seen(A, h.id);
    assert.match(ready.grant_id, /^dgrant_/);
    // One signature answers the one request it was signed about.
    const other = await ok(propose(A, bo, "two"));
    await refused(decide(B, other.id, "accept", once), 403, "decision_invalid");
    assert.equal(handoffRow(other.id).state, "pending_consent");
    assert.equal((await ok(decide(bo, other.id, "accept"))).state, "accepted");
    assert.equal(handoffRow(other.id).recipient_authority, "browser");
    // The window on the person's computer may name every kind of request: "allow once" there answers this one.
    const wide = await ok(propose(A, bo, "wide"));
    assert.equal((await ok(decide(B, wide.id, "accept", keyB.sign(shown(ann, "receive", ALL), "once", itemFor("accept", wide))))).state, "accepted");
    assert.equal((await ok(decide(B, wide.id, "deny"))).state, "denied");
    await ok(upload(A, ready, "one"));
    assert.equal((await ok(claim(B, h.id))).payload, "one");
    // Either side can stop a request from a device: the sender withdraws, the recipient denies.
    await refused(decide(B, other.id, "withdraw"), 404);
    assert.equal((await ok(decide(A, other.id, "withdraw"))).state, "withdrawn");
    assert.ok(grantRow(other.id).voided_at);
    await refused(upload(A, await seen(A, other.id), "two", { grant_id: grantRow(other.id).id }), 409, "grant_void");
    const third = await ok(propose(A, bo, "three"));
    await refused(decide(A, third.id, "deny"), 404);
    assert.equal((await ok(decide(B, third.id, "deny"))).state, "denied");
    await refused(decide(bo, third.id, "accept"), 409, "relay_conflict");
  });

  await t.test("without a send rule each request needs the sender's one-time approval", async () => {
    const sending = (await ok(get(`/rules?workspace_id=${ws}`, A))).rules[0];
    await ok(unrule(ann, sending.id));
    await refused(propose(A, bo, "four"), 403, "relay_send_not_approved");
    await refused(proposeOnce(A, keyA, bo, "four", {}, { actions: ["review"] }), 403, "decision_invalid");
    await refused(proposeOnce(A, keyA, bo, "four", {}, { actions: ALL, choice: "always" }), 403, "decision_invalid");
    const wide = await ok(proposeOnce(A, keyA, bo, "wide send", {}, { actions: ALL }));
    assert.equal((await ok(decide(A, wide.id, "withdraw"))).state, "withdrawn");
    const before = count("v3_handoffs");
    const four = proposal(bo, "four");
    // Signed about no request, about another person, or for accepting: not an approval to send this.
    await refused(send("/requests", { ...four, signed: keyA.sign(shown(bo, "send", ["message"]), "once") }, A), 403, "decision_invalid");
    await refused(send("/requests", { ...four, signed: keyA.sign(shown(cy, "send", ["message"]), "once", sendItem(four)) }, A), 403, "decision_invalid");
    await refused(send("/requests", { ...four, signed: keyA.sign(shown(bo, "send", ["message"]), "once", relayItem({ ...JSON.parse(sendItem(four)), purpose: "accept" })) }, A),
      403, "decision_invalid");
    // The approval is for this person, this kind, these bytes and this request id. Whoever holds the computer's token
    // and the signed decision cannot spend it on a request its author never saw.
    const once = keyA.sign(shown(bo, "send", ["message"]), "once", sendItem(four));
    const five = body("five");
    for (const other of [{ correlation_id: key() }, { digest: five.digest }, { bytes: four.bytes + 1 }, { action: "review" }, { recipient_id: cy.id },
      { correlation_id: key(), digest: five.digest, bytes: five.bytes }]) {
      await refused(send("/requests", { ...four, ...other, signed: once }, A), 403, "decision_invalid");
    }
    assert.equal(count("v3_handoffs"), before);
    const h = await ok(send("/requests", { ...four, signed: once }, A));
    assert.equal(h.state, "pending_consent");
    // Asking again with the same request id is the same request, not a second one.
    assert.equal((await ok(send("/requests", { ...four, signed: once }, A))).id, h.id);
    await refused(send("/requests", { ...proposal(bo, "five"), signed: once }, A), 403, "decision_invalid");
    assert.equal(count("v3_handoffs"), before + 1);
    await ok(decide(bo, h.id, "accept"));
    await ok(upload(A, await seen(A, h.id), "four"));
    assert.equal((await ok(claim(B, h.id))).payload, "four");
  });

  let held;
  await t.test("a pause holds what is in flight, and each held request needs its own release", async () => {
    await ok(rule(ann, bo, "send"));
    const standing = await ok(rule(B, ann, "receive", { signed: keyB.sign(shown(ann, "receive", ALL), "always") }));
    assert.equal(standing.source, "device");
    held = await ok(propose(A, bo, "six"));
    assert.equal(held.state, "accepted");
    const deadline = handoffRow(held.id).expires_at;
    assert.deepEqual(await ok(account(B, { held: true })), { workspace_id: ws, opted_in: true, held: true });
    assert.deepEqual({ ...handoffRow(held.id) },
      { state: "accepted", payload: null, held: 1, held_sender: 0, held_recipient: 1, expires_at: deadline, recipient_authority: "rule", draft_branch: 0 });
    const paused = await seen(A, held.id);
    assert.equal(paused.held, true);
    assert.equal(paused.held_by_you, false);
    assert.equal(paused.grant_id, undefined);
    await refused(upload(A, held, "six"), 409, "relay_held");
    assert.equal(handoffRow(held.id).payload, null);
    // A request that arrives during the pause is held too, rule or no rule.
    const during = await ok(propose(A, bo, "seven"));
    assert.equal(during.state, "pending_consent");
    assert.equal(during.held, true);
    // Resuming releases nothing.
    assert.equal((await ok(account(B, { held: false }))).held, false);
    await refused(upload(A, held, "six"), 409, "relay_held");
    assert.equal(handoffRow(held.id).held, 1);
    // Release needs the person whose pause held it.
    await refused(decide(B, held.id, "release"), 403, "relay_needs_person");
    await refused(decide(ann, held.id, "release"), 409, "relay_conflict");
    const receiving1 = shown(ann, "receive", ["message"]);
    await refused(decide(B, held.id, "release", keyB.sign(receiving1, "always", itemFor("release", held))), 403, "decision_invalid");
    // A release is signed about this request and about releasing it: not about accepting it, another request, or nothing.
    for (const item of [null, itemFor("accept", held), itemFor("release", during), itemFor("release", { ...held, digest: sha("other bytes") })]) {
      await refused(decide(B, held.id, "release", keyB.sign(receiving1, "once", item)), 403, "decision_invalid");
    }
    assert.deepEqual(holds(held.id), [1, 0, 1]);
    const release = keyB.sign(receiving1, "once", itemFor("release", held));
    const released = await ok(decide(B, held.id, "release", release));
    assert.equal(released.held, false);
    assert.deepEqual(holds(held.id), [0, 0, 0]);
    // The same release does not lift the hold on another request, and is used up for this one: a second pause needs
    // a second decision.
    await refused(decide(B, during.id, "release", release), 403, "decision_invalid");
    await ok(account(B, { held: true }));
    await ok(account(B, { held: false }));
    assert.deepEqual(holds(held.id), [1, 0, 1]);
    await refused(decide(B, held.id, "release", release), 409, "decision_used");
    assert.deepEqual(holds(held.id), [1, 0, 1]);
    await ok(decide(B, held.id, "release", keyB.sign(receiving1, "once", itemFor("release", held))));
    assert.equal(handoffRow(held.id).expires_at, deadline, "a hold does not move the deadline");
    assert.equal(handoffRow(during.id).held, 1, "one release is for one request");
    await ok(upload(A, await seen(A, held.id), "six"));
    // Held while waiting to be claimed: the bytes stay on the server, undelivered, until the release.
    await ok(account(bo, { held: true }));
    await refused(claim(B, held.id), 409, "relay_held");
    await ok(account(bo, { held: false }));
    await refused(claim(B, held.id), 409, "relay_held");
    assert.equal(handoffRow(held.id).payload, "six");
    stale(bo);
    await refused(decide(bo, held.id, "release"), 403, "reauth_required");
    fresh(bo);
    await ok(decide(bo, held.id, "release"));
    assert.equal((await ok(claim(B, held.id))).payload, "six");
    // The recipient's release of a request still waiting for them is their answer to it.
    const answered = await ok(decide(bo, during.id, "release"));
    assert.equal(answered.state, "accepted");
    await ok(upload(A, await seen(A, during.id), "seven"));
    assert.equal((await ok(claim(B, during.id))).payload, "seven");
    // The sender's pause stops their own sending and uploading.
    const mine = await ok(propose(A, bo, "eight"));
    await ok(account(A, { held: true }));
    await refused(propose(A, bo, "nine"), 409, "relay_held");
    await refused(upload(A, mine, "eight"), 409, "relay_held");
    await ok(account(A, { held: false }));
    await refused(decide(B, mine.id, "release", keyB.sign(shown(ann, "receive", ["message"]), "once", itemFor("release", mine))), 409, "relay_conflict");
    await ok(decide(A, mine.id, "release", keyA.sign(shown(bo, "send", ["message"]), "once", itemFor("release", mine))));
    await ok(upload(A, await seen(A, mine.id), "eight"));
    assert.equal((await ok(claim(B, mine.id))).payload, "eight");
  });

  await t.test("each person's pause is its own hold, released only by that person", async () => {
    const h = await ok(propose(A, bo, "held twice"));
    assert.equal(h.state, "accepted");
    const deadline = handoffRow(h.id).expires_at;
    await ok(account(B, { held: true }));
    assert.deepEqual(holds(h.id), [1, 0, 1]);
    // The second pause is recorded as well. It is not dropped because the request was already held.
    await ok(account(A, { held: true }));
    assert.deepEqual(holds(h.id), [1, 1, 1]);
    for (const [device, mineToo] of [[A, true], [B, true]]) {
      const view = await seen(device, h.id);
      assert.deepEqual([view.held, view.held_by_you, view.grant_id], [true, mineToo, undefined]);
    }
    await ok(account(A, { held: false }));
    await ok(account(B, { held: false }));
    assert.deepEqual(holds(h.id), [1, 1, 1], "resuming releases nothing");
    // Bo releases his hold. Ann's still stands, so nothing moves.
    const afterBo = await ok(decide(B, h.id, "release", keyB.sign(shown(ann, "receive", ["message"]), "once", itemFor("release", h))));
    assert.deepEqual([afterBo.held, afterBo.held_by_you], [true, false]);
    assert.deepEqual(holds(h.id), [1, 1, 0]);
    assert.deepEqual([(await seen(A, h.id)).held, (await seen(A, h.id)).held_by_you], [true, true]);
    await refused(upload(A, h, "held twice"), 409, "relay_held");
    // He cannot release hers: not from his computer with a fresh decision, and not from his browser.
    await refused(decide(B, h.id, "release", keyB.sign(shown(ann, "receive", ["message"]), "once", itemFor("release", h))), 409, "relay_conflict");
    await refused(decide(bo, h.id, "release"), 409, "relay_conflict");
    assert.deepEqual(holds(h.id), [1, 1, 0]);
    // Ann releases hers, from her browser. Now it moves, with its first deadline.
    const afterAnn = await ok(decide(ann, h.id, "release"));
    assert.deepEqual([afterAnn.held, afterAnn.held_by_you], [false, false]);
    assert.deepEqual(holds(h.id), [0, 0, 0]);
    assert.equal(handoffRow(h.id).expires_at, deadline);
    await ok(upload(A, await seen(A, h.id), "held twice"));
    assert.equal((await ok(claim(B, h.id))).payload, "held twice");
  });

  await t.test("a reply is a request the other way, tied to what it answers", async () => {
    await refused(propose(B, ann, "done", { reply_to: first.id }), 403, "relay_send_not_approved");
    await refused(proposeOnce(B, keyB, ann, "done", { reply_to: "ho_missing" }), 404);
    await refused(propose(A, bo, "done", { reply_to: first.id }), 404, undefined);
    await refused(proposeOnce(B, keyB, cy, "done", { reply_to: first.id }), 404);
    const reply = await ok(proposeOnce(B, keyB, ann, "done", { reply_to: first.id }));
    assert.equal(reply.reply_to, first.id);
    assert.equal(reply.state, "pending_consent");
    const arrived = await seen(A, reply.id);
    assert.deepEqual({ role: arrived.role, reply_to: arrived.reply_to, person: arrived.person.label }, { role: "recipient", reply_to: first.id, person: people[bo.id] });
    await ok(decide(A, reply.id, "accept", keyA.sign(shown(bo, "receive", ["message"]), "once", itemFor("accept", reply))));
    await ok(upload(B, await seen(B, reply.id), "done"));
    assert.equal((await ok(claim(A, reply.id))).payload, "done");
  });

  await t.test("revoking a rule or replacing a key stops what leaned on it", async () => {
    const h = await ok(propose(A, bo, "ten"));
    assert.equal(h.state, "accepted");
    const sending = (await ok(get(`/rules?workspace_id=${ws}`, A))).rules[0];
    await ok(unrule(A, sending.id));
    assert.equal(handoffRow(h.id).state, "withdrawn");
    assert.ok(grantRow(h.id).voided_at);
    await refused(upload(A, h, "ten"), 409, "grant_void");
    await refused(unrule(A, sending.id), 404);
    await ok(rule(ann, bo, "send"));
    const next = await ok(propose(A, bo, "eleven"));
    assert.equal(next.state, "accepted");
    // A new key for bo's computer ends the rule the old key signed, and what it had accepted.
    const replacement = approver();
    const asked = await ok(send("/approval-key", { public_key: replacement.publicKey }, B));
    assert.equal((await ok(get(`/approval-key/confirm?code=${asked.code}`, bo))).replaces, keyB.keyId);
    await ok(send("/approval-key/confirm", { code: asked.code }, bo));
    assert.deepEqual((await ok(get(`/rules?workspace_id=${ws}`, B))).rules, []);
    assert.equal(handoffRow(next.id).state, "denied");
    await refused(upload(A, next, "eleven"), 409, "grant_void");
    await refused(rule(B, ann, "receive", { signed: keyB.sign(shown(ann, "receive", ALL), "always") }), 403, "decision_invalid");
    keyB = replacement;
    const again = await ok(rule(B, ann, "receive", { signed: keyB.sign(shown(ann, "receive", ALL), "always") }));
    // A rule made after a request arrived answers it.
    await ok(unrule(B, again.id));
    const waiting = await ok(propose(A, bo, "twelve"));
    assert.equal(waiting.state, "pending_consent");
    const made = await ok(rule(bo, ann, "receive"));
    assert.deepEqual(made.accepted, [waiting.id]);
    await ok(upload(A, await seen(A, waiting.id), "twelve"));
    assert.equal((await ok(claim(B, waiting.id))).payload, "twelve");
    // Turning requests off ends everything of yours in flight.
    const open = await ok(propose(A, bo, "thirteen"));
    assert.equal((await ok(account(B, { opted_in: false }))).opted_in, false);
    assert.equal(handoffRow(open.id).state, "denied");
    await refused(upload(A, open, "thirteen"), 409, "grant_void");
    await refused(propose(A, bo, "fourteen"), 409, "relay_unavailable");
  });

  await t.test("a member removed between acceptance and upload: nothing is stored", async () => {
    const h = await ok(proposeOnce(A, keyA, cy, "for cy"));
    await ok(decide(C, h.id, "accept", keyC.sign(shown(ann, "receive", ["message"]), "once", itemFor("accept", h))));
    const ready = await seen(A, h.id);
    assert.match(ready.grant_id, /^dgrant_/);
    const queued = await ok(proposeOnce(A, keyA, cy, "queued"));
    await ok(decide(cy, queued.id, "accept"));
    await ok(upload(A, await seen(A, queued.id), "queued"));
    assert.equal(handoffRow(queued.id).payload, "queued");
    assert.equal((await request("DELETE", `/api/v2/workspaces/${ws}/members/${cy.id}`, undefined, ann)).status, 204);
    const after = await upload(A, ready, "for cy");
    assert.ok([404, 409].includes(after.status), String(after.status));
    assert.deepEqual({ state: handoffRow(h.id).state, payload: handoffRow(h.id).payload }, { state: "denied", payload: null });
    assert.ok(grantRow(h.id).voided_at);
    assert.equal(grantRow(h.id).consumed_at, null);
    // What was already uploaded for them is deleted, and their device can take nothing.
    assert.deepEqual({ state: handoffRow(queued.id).state, payload: handoffRow(queued.id).payload }, { state: "denied", payload: null });
    await refused(claim(C, queued.id), 404);
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_handoffs WHERE payload IS NOT NULL")[0].n, 0);
    assert.equal((await ok(get(`/directory?workspace_id=${ws}`, A))).people.some((p) => p.id === cy.id), false);
  });

  await t.test("deep fixes: dual-pause guard, draft_branch narrowing, unrelated revoke isolation, browser emergency stop, 72h open quota, poll abort, device revoke cascade, and confirm rate limit", async () => {
    await ok(account(ann, { opted_in: true, held: false }));
    await ok(account(bo, { opted_in: true, held: false }));
    // Re-invite cy temporarily so we can test unrelated rule revoke isolation.
    const reinvite = expect(await post(`/api/v2/workspaces/${ws}/invites`, { email: cy.email, role: "member" }, ann), 201);
    expect(await post(`/api/v2/invites/${reinvite.token}/accept`, {}, cy), 200);
    await ok(account(cy, { opted_in: true, held: false }));

    // 1. draft_branch narrowing on rule replacement & liveRule check on claim.
    await ok(rule(ann, bo, "send"));
    await ok(rule(bo, ann, "receive", { draft_branch: true }));
    const ch = await ok(propose(A, bo, "draft narrowing patch", { action: "change" }));
    assert.equal(ch.state, "accepted");
    assert.equal(handoffRow(ch.id).draft_branch, 1);
    await ok(rule(bo, ann, "receive", { draft_branch: false }));
    assert.equal(handoffRow(ch.id).draft_branch, 0, "replacing receive rule with draft_branch=false immediately clears in-flight draft_branch");
    await ok(upload(A, ch, "draft narrowing patch"));
    const claimedCh = await ok(claim(B, ch.id));
    assert.equal(claimedCh.draft_branch, false, "claim returns narrowed draft_branch=false");

    // 2. Unrelated rule revoke must NOT bump workspace revision or wedge other accepted handoffs.
    const cySendRule = await ok(rule(ann, cy, "send"));
    const boOpen = await ok(propose(A, bo, "unwedged payload"));
    assert.equal(boOpen.state, "accepted");
    const revBefore = read("SELECT revision FROM v3_relay_accounts WHERE ws_id=? AND user_id=?", ws, ann.id)[0].revision;
    await ok(unrule(ann, cySendRule.id));
    assert.equal(read("SELECT revision FROM v3_relay_accounts WHERE ws_id=? AND user_id=?", ws, ann.id)[0].revision, revBefore, "unrelated revoke did not bump revision");
    assert.equal((await ok(upload(A, boOpen, "unwedged payload"))).state, "deliverable");
    assert.equal((await ok(claim(B, boOpen.id))).payload, "unwedged payload");

    // 3. Dual-pause release guard: releasing while caller's own account is paused returns 409 relay_held and does NOT burn signed decision.
    const dual = await ok(propose(A, bo, "dual pause check"));
    await ok(account(B, { held: true }));
    await ok(account(A, { held: true }));
    const boRelSig = keyB.sign(shown(ann, "receive", ["message"]), "once", itemFor("release", dual));
    const decCountBefore = count("v3_relay_decisions");
    await refused(decide(B, dual.id, "release", boRelSig), 409, "relay_held");
    assert.equal(count("v3_relay_decisions"), decCountBefore, "signed release was not consumed while paused");
    assert.deepEqual(holds(dual.id), [1, 1, 1]);
    await ok(account(B, { held: false }));
    const boRelOk = await ok(decide(B, dual.id, "release", boRelSig));
    assert.deepEqual([boRelOk.held, boRelOk.held_by_you], [true, false]);
    assert.deepEqual(holds(dual.id), [1, 1, 0]);
    await ok(account(A, { held: false }));

    // 4. Browser emergency stop (deny/withdraw) works with a stale (>15 min) browser session, while accept/release still require recent sign-in.
    stale(ann);
    await refused(decide(ann, dual.id, "release"), 403, "reauth_required");
    assert.equal((await ok(decide(ann, dual.id, "withdraw"))).state, "withdrawn", "stale browser session can still withdraw");
    fresh(ann);

    const stopMe = await ok(propose(A, bo, "stale browser deny"));
    stale(bo);
    assert.equal((await ok(decide(bo, stopMe.id, "deny"))).state, "denied", "stale browser session can still deny");
    fresh(bo);

    // 5. Open quota counts >24h old open unexpired rows (within 72h).
    const nowMs = Date.now();
    const d = db();
    try {
      for (let i = 0; i < 32; i++) {
        d.prepare(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
          state,sender_authority,seq,created_at,expires_at) VALUES(?,?,?,?,?,?, 'message','aged open',?,5,'pending_consent','once',?,?,?)`)
          .run(`ho_aged_${i}`, ws, ann.id, bo.id, A.adapterId, `aged_corr_${i}`, sha("hello"), 900_000 + i, nowMs - 30 * 3_600_000, nowMs + 40 * 3_600_000);
      }
    } finally { d.close(); }
    await refused(propose(A, bo, "33rd over 72h open cap"), 409, "relay_conflict");
    const d2 = db();
    try { d2.exec("DELETE FROM v3_handoffs WHERE id LIKE 'ho_aged_%'"); } finally { d2.close(); }

    // 6. Disconnecting / aborting a long poll stops immediately instead of holding for 25s.
    const pollCursor = (await poll(B)).cursor;
    const ac = new AbortController();
    const abortStart = Date.now();
    const timer = setTimeout(() => ac.abort(), 150);
    try {
      await assert.rejects(
        () => fetch(`${fixture.origin}${url}/poll?cursor=${pollCursor}&wait=25`, {
          headers: { authorization: `Bearer ${B.token}` },
          signal: ac.signal,
        }),
        (err) => err.name === "AbortError",
      );
    } finally { clearTimeout(timer); }
    assert.ok(Date.now() - abortStart < 2000, "aborted long poll exited promptly");

    // 7. Device revocation cascade: revoking a paired device deletes its approval key, expires pending key requests,
    //    revokes its device-signed rules, closes its open handoffs (nulling payload & voiding grants), and bumps revision.
    const A2 = await pair(ann, ws);
    const keyA2 = approver();
    await registerKey(A2, ann, keyA2);
    const pendingKeyAsk = await ok(send("/approval-key", { public_key: approver().publicKey }, A2));
    assert.equal(pendingKeyAsk.registered, false);
    const a2Rule = await ok(rule(A2, bo, "send", { signed: keyA2.sign(shown(bo, "send", ALL), "always") }));
    const a2Handoff = await ok(propose(A2, bo, "from A2 before revoke"));
    assert.equal(a2Handoff.state, "accepted");
    await ok(upload(A2, a2Handoff, "from A2 before revoke"));
    assert.equal(handoffRow(a2Handoff.id).payload, "from A2 before revoke");
    const annRevBeforeRevoke = read("SELECT revision FROM v3_relay_accounts WHERE ws_id=? AND user_id=?", ws, ann.id)[0].revision;

    assert.equal((await request("DELETE", `/api/v2/devices/${A2.adapterId}`, undefined, ann)).status, 204);
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_approval_keys WHERE device_id=?", A2.adapterId)[0].n, 0, "approval key deleted");
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_approval_key_requests WHERE device_id=? AND decided_at IS NULL", A2.adapterId)[0].n, 0, "pending key request expired");
    assert.ok(read("SELECT revoked_at FROM v3_person_rules WHERE id=?", a2Rule.id)[0].revoked_at, "device rule revoked");
    assert.deepEqual({ state: handoffRow(a2Handoff.id).state, payload: handoffRow(a2Handoff.id).payload }, { state: "withdrawn", payload: null }, "open handoff closed and payload cleared");
    assert.ok(grantRow(a2Handoff.id).voided_at, "delivery grant voided");
    assert.ok(read("SELECT revision FROM v3_relay_accounts WHERE ws_id=? AND user_id=?", ws, ann.id)[0].revision > annRevBeforeRevoke, "account revision bumped");
    // Restore browser send rule for ann -> bo for the final test.
    await ok(rule(ann, bo, "send"));

    // 8. Rate limiting on GET/POST /api/v2/v3/relay/approval-key/confirm (20 per 10 min per user).
    fresh(dee);
    for (let i = 0; i < 20; i++) await refused(get("/approval-key/confirm?code=BCDF-GHJK", dee), 404);
    await refused(get("/approval-key/confirm?code=BCDF-GHJK", dee), 429, "rate_limited");
    for (let i = 0; i < 20; i++) await refused(send("/approval-key/confirm", { code: "BCDF-GHJK" }, dee), 404);
    await refused(send("/approval-key/confirm", { code: "BCDF-GHJK" }, dee), 429, "rate_limited");
  });

  await t.test("the browser page lists what is waiting, and every refusal is a plain sentence", async () => {
    await ok(account(bo, { opted_in: true }));
    const h = await ok(propose(A, bo, "last"));
    const inbox = await ok(get(`/requests?workspace_id=${ws}`, bo));
    assert.deepEqual(inbox.account, { opted_in: true, held: false });
    assert.deepEqual(inbox.requests.map((r) => [r.id, r.role, r.state]), [[h.id, "recipient", "accepted"]]);
    assert.equal(JSON.stringify(inbox).includes("dgrant_"), false, "a browser never sees a delivery grant");
    assert.deepEqual(inbox.computers, [{ name: "Fixture adapter", key_id: keyB.keyId, key_alg: "ecdsa-p256", assurance: "touch-id" }]);
    await refused(get(`/requests?workspace_id=${ws}`, dee), 404);
    await refused(get(`/requests?workspace_id=${ws}`, B), 403, "bearer_not_allowed");
    assert.ok(refusals.length > 20);
    // The two refusals of the wrong kind of credential come from the shared sign-in layer, in its own wording.
    const own = refusals.filter((r) => !["browser_not_allowed", "bearer_not_allowed"].includes(r.code));
    assert.ok(new Set(own.map((r) => r.code)).size >= 12, [...new Set(own.map((r) => r.code))].join());
    for (const r of own) {
      assert.match(String(r.message), /^[A-Z].*\.$/s, `${r.status} ${r.route}: ${r.message}`);
      assert.doesNotMatch(r.message, /reload and try again|[\u2014\u2013]/i);
    }
    assert.doesNotMatch(fixture.logs(), /v3 relay: |SQLITE|Server error|\u2a2f/, fixture.logs());
  });
});
