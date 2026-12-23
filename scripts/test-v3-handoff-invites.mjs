#!/usr/bin/env node
// End-to-end verification of shareable links for a person (/app/h/<token>):
// create -> metadata GET -> atomic accept -> v3_handoffs + v3_delivery_grants materialization ->
// live relay upload & claim, taking a link back, what the sender hears of a decline, expired/duplicate refusals,
// workspace policy enforcement,
// and zero code bytes stored in v3_handoff_invites.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  approvalKeyId, canonicalJson, challengeIdFor, inviteeLabel, inviteePerson, personRuleStatement, personSubject, relayItem, ruleScope, sha256Hex,
} from "../lib/v2/v3-approval.mts";
import { AGENT_RELEASE } from "../lib/paste-lines.ts";
import { createCoordinationFixture } from "./fixtures/coordination.mjs";

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** A software approval key. `approve` signs one invite the way the window on the sender's computer does. */
function approver() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64");
  const keyId = approvalKeyId(x963);
  return {
    publicKey: x963,
    approve(body, decision = "once", decidedAt = Date.now()) {
      const { statement, binding } = personRuleStatement({
        person: inviteeLabel(body.recipient_email), workspace: `Acme Eng [${body.workspace_id}]`, direction: "send", actions: [body.action], draftBranch: false,
      });
      const item = relayItem({ purpose: "send", id: body.correlation_id, action: body.action, digest: body.payload_digest, bytes: body.payload_bytes });
      const nonce = randomBytes(16).toString("hex");
      const scope = ruleScope("person", personSubject(body.workspace_id, inviteePerson(body.recipient_email), "send"), binding);
      const payload = canonicalJson({ v: 1, kind: "person_rule", challenge_id: challengeIdFor(nonce, sha256Hex(scope), sha256Hex(item)), nonce,
        statement_sha256: sha256Hex(statement), decision, device_id: keyId, policy_rev: 1, decided_at: decidedAt, helper_version: "software-test-double" });
      return { payload, signature: sign("sha256", Buffer.from(payload, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64") };
    },
  };
}

test("v3 shareable handoff invites (/app/h/<token>)", { timeout: 300_000 }, async (t) => {
  const fixture = await createCoordinationFixture({ production: true });
  const { start, stop, request, post, expect, signup, pair, key } = fixture;
  t.after(fixture.cleanup);

  const db = () => new DatabaseSync(path.join(fixture.data, "v2", "align.sqlite"));
  function read(query, ...args) {
    const d = db();
    try {
      return d.prepare(query).all(...args).map((r) => ({ ...r }));
    } finally {
      d.close();
    }
  }
  function execSql(query, ...args) {
    const d = db();
    try {
      return d.prepare(query).run(...args);
    } finally {
      d.close();
    }
  }
  const aliceKey = approver(), bobKey = approver();
  async function registerKey(device, who, approval) {
    setSignedInAt(who, Date.now());
    const asked = expect(await post("/api/v2/v3/relay/approval-key", { public_key: approval.publicKey }, device), 200);
    if (!asked.registered) expect(await post("/api/v2/v3/relay/approval-key/confirm", { code: asked.code }, who), 200);
  }
  /** Make an invite from a computer, with its owner's approval. */
  function invite(device, approval, body) {
    const wanted = { workspace_id: ws, correlation_id: key(), ...body };
    return post("/api/v2/v3/relay/handoff-invites", { ...wanted, signed: approval.approve(wanted) }, device);
  }

  const sessionToken = (cookie) => decodeURIComponent(/session_token=([^;]+)/.exec(cookie)?.[1] ?? "").split(".")[0];
  function setSignedInAt(who, ms) {
    const d = db();
    try {
      const row = d.prepare("SELECT createdAt FROM ba_session WHERE token = ?").get(sessionToken(who.cookie));
      assert.ok(row, "no session row found");
      d.prepare("UPDATE ba_session SET createdAt = ? WHERE token = ?").run(
        typeof row.createdAt === "number" ? ms : new Date(ms).toISOString(),
        sessionToken(who.cookie),
      );
    } finally {
      d.close();
    }
  }

  let alice, bob, carol, dave, eve, viewer, ws, deviceAlice, deviceBob;

  await t.test("fails closed with 503 below schema 39 and 404 when relay is off", async () => {
    await start(false, { relay: true, env: { ALIGN_SCHEMA_MAX: "38" } });
    assert.equal(read("PRAGMA user_version")[0].user_version, 38);
    alice = await signup("alice");
    bob = await signup("bob");
    carol = await signup("carol");
    dave = await signup("dave");
    eve = await signup("eve");
    viewer = await signup("viewer");
    ws = expect(await post("/api/v2/workspaces", { name: "Acme Eng" }, alice), 201).id;
    deviceAlice = await pair(alice, ws);

    const payloadText = "diff --git a/auth.ts b/auth.ts\n+rateLimit();\n";
    const r503 = await post(
      "/api/v2/v3/relay/handoff-invites",
      {
        workspace_id: ws,
        recipient_email: bob.email,
        action: "change",
        summary: "Add rate limit",
        payload_digest: sha(payloadText),
        payload_bytes: Buffer.byteLength(payloadText),
      },
      deviceAlice,
    );
    assert.equal(r503.status, 503);
    assert.equal(r503.json?.error, "relay_schema_unavailable");
    await stop();

    await start(false, { relay: false });
    assert.equal(read("PRAGMA user_version")[0].user_version, 45);
    const r404Api = await request("GET", `/api/v2/v3/relay/handoff-invites/${"A".repeat(43)}`);
    assert.equal(r404Api.status, 404);
    const r404Page = await request("GET", `/app/h/${"A".repeat(43)}`);
    assert.equal(r404Page.status, 404);
    await stop();
  });

  await t.test("create -> metadata GET -> atomic accept -> upload & claim, with zero bytes at rest", async () => {
    await start(false, { relay: true });
    assert.equal(read("PRAGMA user_version")[0].user_version, 45);

    const codePayload = "diff --git a/src/auth.ts b/src/auth.ts\n+export const rateLimit = 60;\n";
    const digest = sha(codePayload);
    const bytes = Buffer.byteLength(codePayload);

    // Server strictly rejects any code/payload bytes in handoff-invite creation.
    const rejectedBytes = await post(
      "/api/v2/v3/relay/handoff-invites",
      {
        workspace_id: ws,
        recipient_email: bob.email,
        action: "change",
        summary: "Add rate limit",
        payload_digest: digest,
        payload_bytes: bytes,
        payload: codePayload,
      },
      deviceAlice,
    );
    assert.equal(rejectedBytes.status, 400);

    // Expiry > 72h is rejected fail-closed.
    const rejectedExpiry = await post(
      "/api/v2/v3/relay/handoff-invites",
      {
        workspace_id: ws,
        recipient_email: bob.email,
        action: "change",
        summary: "Add rate limit",
        payload_digest: digest,
        payload_bytes: bytes,
        expires_at: Date.now() + 73 * 3_600_000,
      },
      deviceAlice,
    );
    assert.equal(rejectedExpiry.status, 400);

    // Bare device token requires active relay opt-in (no silent auto-enroll).
    const notOptedIn = await post(
      "/api/v2/v3/relay/handoff-invites",
      {
        workspace_id: ws,
        recipient_email: bob.email,
        action: "change",
        summary: "Requires opt-in",
        payload_digest: digest,
        payload_bytes: bytes,
      },
      deviceAlice,
    );
    assert.equal(notOptedIn.status, 403);
    assert.equal(notOptedIn.json?.error, "relay_off");

    // Opt Alice into the live relay first.
    expect(await post("/api/v2/v3/relay/account", { workspace_id: ws, opted_in: true }, alice), 200);

    // An invite needs the sender's signed approval.
    const invites = () => read("SELECT (SELECT COUNT(*) FROM v3_handoff_invites) AS h, (SELECT COUNT(*) FROM v2_invites) AS i")[0];
    const none = invites();
    const corrId = key();
    const wanted = {
      workspace_id: ws,
      recipient_email: bob.email,
      action: "change",
      summary: "Add rate limit to /auth",
      payload_digest: digest,
      payload_bytes: bytes,
      correlation_id: corrId,
    };
    const create = (body, auth = deviceAlice) => post("/api/v2/v3/relay/handoff-invites", body, auth);
    async function refused(body, code) {
      const r = await create(body);
      assert.ok(r.status === 403 || r.status === 409, `${r.status} ${r.text}`);
      assert.equal(r.json?.error, code);
      assert.deepEqual(invites(), none, "a refused invite leaves nothing behind");
      return r.json;
    }
    const bare = await refused(wanted, "relay_send_not_approved");
    assert.match(bare.message, /approve this invite on their computer/);

    const strangerKey = approver();
    await refused({ ...wanted, signed: aliceKey.approve(wanted) }, "approval_key_required");
    await registerKey(deviceAlice, alice, aliceKey);
    const fromBrowser = await create({ ...wanted, signed: aliceKey.approve(wanted) }, alice);
    assert.ok([401, 403].includes(fromBrowser.status), "a browser session makes no invite");
    assert.deepEqual(invites(), none);

    // The approval is good for what the window showed and nothing else.
    const signed = aliceKey.approve(wanted);
    await refused({ ...wanted, correlation_id: undefined, signed }, "relay_send_not_approved");
    for (const changed of [
      { recipient_email: carol.email }, { action: "review" }, { payload_digest: sha("other") }, { payload_bytes: bytes + 1 }, { correlation_id: key() },
    ]) await refused({ ...wanted, ...changed, signed }, "decision_invalid");
    await refused({ ...wanted, signed: strangerKey.approve(wanted) }, "decision_invalid");
    await refused({ ...wanted, signed: aliceKey.approve(wanted, "always") }, "decision_invalid");
    await refused({ ...wanted, signed: aliceKey.approve({ ...wanted, workspace_id: "ws_other" }) }, "decision_invalid");
    await refused({ ...wanted, signed: aliceKey.approve(wanted, "once", Date.now() - 24 * 3_600_000) }, "decision_invalid");

    // Create valid metadata-only handoff invite via paired device, with the sender's approval.
    const createRes = await create({ ...wanted, signed });
    const created = expect(createRes, 201);
    assert.equal(createRes.headers.get("cache-control"), "no-store");
    assert.equal(created.path, `/app/h/${created.token}`);
    assert.equal(created.payload_digest, digest);
    assert.equal(created.payload_bytes, bytes);
    assert.equal(created.action, "change");
    assert.equal(read("SELECT used_for FROM v3_relay_decisions")[0].used_for, `invite:${created.id}`);
    const replayed = await create({ ...wanted, signed });
    assert.equal(replayed.json?.error, "relay_conflict", "one request id makes one invite");

    // Standard /api/v2/invites/<token> routes refuse handoff-invite tokens so /app/invite/[token] cannot bypass consent.
    assert.equal((await request("GET", `/api/v2/invites/${created.token}`, undefined, bob)).status, 404);
    assert.equal((await post(`/api/v2/invites/${created.token}/accept`, {}, bob)).status, 404);

    // Verify zero code bytes stored anywhere in v3_handoff_invites.
    const tableCols = read("PRAGMA table_info(v3_handoff_invites)").map((c) => c.name);
    assert.equal(tableCols.includes("payload"), false);
    assert.equal(tableCols.includes("body"), false);
    assert.equal(tableCols.includes("code"), false);
    const inviteMetaRow = read("SELECT * FROM v3_handoff_invites WHERE id = ?", created.id)[0];
    assert.ok(inviteMetaRow);
    assert.equal(JSON.stringify(inviteMetaRow).includes("rateLimit"), false);
    assert.equal(inviteMetaRow.payload_digest, digest);
    assert.equal(inviteMetaRow.payload_bytes, bytes);

    // Public metadata GET returns sanitized preview and NEVER leaks emails or code.
    const previewRes = await request("GET", `/api/v2/v3/relay/handoff-invites/${created.token}`);
    const preview = expect(previewRes, 200);
    assert.equal(previewRes.headers.get("cache-control"), "no-store");
    assert.equal(preview.workspace_name, "Acme Eng");
    assert.equal(preview.sender_name, "alice");
    assert.equal(preview.action, "change");
    assert.equal(preview.summary, "Add rate limit to /auth");
    assert.equal(preview.payload_bytes, bytes);
    assert.equal(preview.payload_digest_prefix, digest.slice(0, 12));
    assert.equal(preview.state, "pending");
    assert.equal("email_matches" in preview, false);
    assert.equal("member" in preview, false);
    const previewJson = JSON.stringify(preview);
    assert.equal(previewJson.includes(alice.email), false, "preview must never leak sender email");
    assert.equal(previewJson.includes(bob.email), false, "preview must never leak recipient email");
    assert.equal(previewJson.includes("rateLimit"), false, "preview must never contain code");

    // Public /app/h/<token> page responds 200 with strict security headers.
    const pageRes = await request("GET", created.path);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get("x-frame-options"), "DENY");
    assert.equal(pageRes.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(pageRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(pageRes.headers.get("cache-control"), "no-store");

    // Signed-in wrong recipient sees email_matches: false and is refused with 403 email_mismatch.
    const wrongPreview = expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${created.token}`, undefined, carol), 200);
    assert.equal(wrongPreview.email_matches, false);
    assert.equal("member" in wrongPreview, false, "nobody else learns whether the invited person is in the workspace");
    assert.equal(JSON.stringify(wrongPreview).includes(bob.email), false);
    const wrongAccept = await post(`/api/v2/v3/relay/handoff-invites/${created.token}`, { decision: "accept" }, carol);
    assert.equal(wrongAccept.status, 403);
    assert.equal(wrongAccept.json?.error, "email_mismatch");

    // Stale sign-in (>15m) is refused with 403 reauth_required before mutating any state.
    setSignedInAt(bob, Date.now() - 16 * 60_000);
    const staleAccept = await post(`/api/v2/v3/relay/handoff-invites/${created.token}`, { decision: "accept" }, bob);
    assert.equal(staleAccept.status, 403);
    assert.equal(staleAccept.json?.error, "reauth_required");
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, bob.id)[0].n, 0);
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_handoffs WHERE ws_id = ?", ws)[0].n, 0);

    // Bob signs in recently and accepts atomically (default draft_branch=true for `change`).
    setSignedInAt(bob, Date.now());
    const bobPreview = expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${created.token}`, undefined, bob), 200);
    assert.equal(bobPreview.email_matches, true);
    assert.equal(bobPreview.member, false);

    const accepted = expect(
      await post(`/api/v2/v3/relay/handoff-invites/${created.token}`, { decision: "accept" }, bob),
      200,
    );
    assert.equal(accepted.decision, "accept");
    assert.equal(accepted.workspace_id, ws);
    assert.equal(accepted.state, "accepted");
    assert.equal(accepted.action, "change");
    assert.equal(accepted.draft_branch, true);
    assert.equal(accepted.payload_digest, digest);
    assert.equal(accepted.payload_bytes, bytes);
    assert.match(accepted.handoff_id, /^ho_/);
    assert.match(accepted.grant_id, /^dgrant_/);
    // What the page needs for the next step: this made Bob join, he has no computer yet, and whom to name in a command.
    assert.deepEqual([accepted.joined, accepted.computer, accepted.sender_email], [true, "none", alice.email]);

    // Inspect SQLite tables to verify atomic materialization.
    const invRow = read("SELECT accepted_at, accepted_by FROM v2_invites WHERE id = ?", created.invite_id)[0];
    assert.ok(invRow.accepted_at);
    assert.equal(invRow.accepted_by, bob.id);

    const memRow = read("SELECT role FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, bob.id)[0];
    assert.equal(memRow.role, "member");

    const accRow = read("SELECT opted_in, held FROM v3_relay_accounts WHERE ws_id = ? AND user_id = ?", ws, bob.id)[0];
    assert.equal(accRow.opted_in, 1);
    assert.equal(accRow.held, 0);

    const handoffRow = read(
      "SELECT state, payload, draft_branch, payload_digest, payload_bytes, recipient_authority, sender_device_id FROM v3_handoffs WHERE id = ?",
      accepted.handoff_id,
    )[0];
    assert.equal(handoffRow.state, "accepted");
    assert.equal(handoffRow.payload, null);
    assert.equal(handoffRow.draft_branch, 1);
    assert.equal(handoffRow.payload_digest, digest);
    assert.equal(handoffRow.payload_bytes, bytes);
    assert.equal(handoffRow.recipient_authority, "browser");
    assert.equal(handoffRow.sender_device_id, deviceAlice.adapterId);

    const grantRow = read(
      "SELECT id, handoff_id, payload_digest, payload_bytes, consumed_at, voided_at FROM v3_delivery_grants WHERE id = ?",
      accepted.grant_id,
    )[0];
    assert.equal(grantRow.handoff_id, accepted.handoff_id);
    assert.equal(grantRow.payload_digest, digest);
    assert.equal(grantRow.payload_bytes, bytes);
    assert.equal(grantRow.consumed_at, null);
    assert.equal(grantRow.voided_at, null);

    // Duplicate accept is refused fail-closed, and GET reports state='accepted'.
    const dupRes = await post(`/api/v2/v3/relay/handoff-invites/${created.token}`, { decision: "accept" }, bob);
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json?.error, "invite_used");
    const usedPreview = expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${created.token}`), 200);
    assert.equal(usedPreview.state, "accepted");

    // End-to-end relay check: Alice's device sees the materialized grant in /poll, uploads exact bytes, Bob claims.
    const pollPage = expect(await request("GET", "/api/v2/v3/relay/poll?cursor=0&wait=0", undefined, deviceAlice), 200);
    const seen = pollPage.requests.find((r) => r.id === accepted.handoff_id);
    assert.ok(seen, "Alice's device must observe materialized handoff in /poll");
    assert.equal(seen.state, "accepted");
    assert.equal(seen.grant_id, accepted.grant_id);
    assert.equal(seen.correlation_id, corrId);

    // Tampered bytes fail closed against the SHA-256-bound grant.
    const tampered = await post(
      `/api/v2/v3/relay/requests/${accepted.handoff_id}/upload`,
      { workspace_id: ws, grant_id: accepted.grant_id, digest, bytes, payload: "X".repeat(bytes) },
      deviceAlice,
    );
    assert.equal(tampered.status, 400);

    // Exact bytes upload succeeds and consumes the grant.
    const uploaded = expect(
      await post(
        `/api/v2/v3/relay/requests/${accepted.handoff_id}/upload`,
        { workspace_id: ws, grant_id: accepted.grant_id, digest, bytes, payload: codePayload },
        deviceAlice,
      ),
      200,
    );
    assert.equal(uploaded.state, "deliverable");

    // Bob pairs a device and claims the exact bytes (server wipes payload on claim).
    deviceBob = await pair(bob, ws);
    const claimed = expect(
      await post(`/api/v2/v3/relay/requests/${accepted.handoff_id}/claim`, { workspace_id: ws }, deviceBob),
      200,
    );
    assert.equal(claimed.state, "claimed");
    assert.equal(claimed.draft_branch, true);
    assert.equal(claimed.payload, codePayload);
    assert.equal(read("SELECT payload FROM v3_handoffs WHERE id = ?", accepted.handoff_id)[0].payload, null);
  });

  await t.test("the sender lists and takes back their own links, from a computer and from a browser", async () => {
    const text = "a question";
    const body = { recipient_email: carol.email, action: "message", summary: "Quick question", payload_digest: sha(text), payload_bytes: Buffer.byteLength(text) };
    const route = "/api/v2/v3/relay/handoff-invites";
    const links = async (auth) => expect(await request("GET", `${route}?workspace_id=${ws}`, undefined, auth), 200).links;
    const end = (id, auth) => request("DELETE", route, { workspace_id: ws, id }, auth);
    const one = expect(await invite(deviceAlice, aliceKey, body), 201);
    const two = expect(await invite(deviceAlice, aliceKey, body), 201);
    const listed = await links(deviceAlice);
    assert.deepEqual(listed.map((l) => l.id).sort(), [one.id, two.id].sort());
    assert.equal(listed[0].email, carol.email);
    assert.equal(JSON.stringify(listed).includes(one.token), false, "the link itself is only on the computer that made it");
    assert.deepEqual(await links(alice), listed);
    assert.deepEqual(expect(await request("GET", `/api/v2/v3/relay/requests?workspace_id=${ws}`, undefined, alice), 200).links, listed);
    assert.deepEqual(await links(bob), []);

    // Nobody but the person who made it, and no other site in their browser.
    assert.equal((await end(one.id, bob)).status, 404);
    assert.equal((await end(one.id, deviceBob)).status, 404);
    assert.equal((await end(one.id, { cookie: alice.cookie, site: false, headers: { origin: "https://elsewhere.example" } })).status, 403);
    assert.equal((await end(one.id, {})).status, 401);

    assert.deepEqual(expect(await end(one.id, deviceAlice), 200), { id: one.id, state: "withdrawn" });
    assert.deepEqual(expect(await end(two.id, alice), 200), { id: two.id, state: "withdrawn" });
    assert.deepEqual(await links(deviceAlice), []);
    for (const l of [one, two]) {
      assert.equal((await request("GET", `${route}/${l.token}`)).status, 404);
      assert.equal((await post(`${route}/${l.token}`, { decision: "accept" }, carol)).status, 404);
      assert.equal((await end(l.id, deviceAlice)).status, 404);
    }
  });

  await t.test("the pages say what happened, what the server holds, and what is left to do (Chrome)", async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    try {
      const text = "please rename the flag";
      const body = { summary: "Rename the flag", payload_digest: sha(text), payload_bytes: Buffer.byteLength(text) };
      const link = async (who, action) => expect(await invite(deviceAlice, aliceKey, { ...body, recipient_email: who.email, action }), 201);
      async function open(who, route) {
        const page = await (await browser.createBrowserContext()).newPage();
        const at = who.cookie.indexOf("=");
        await page.setCookie({ name: who.cookie.slice(0, at), value: who.cookie.slice(at + 1), url: fixture.origin });
        await page.goto(fixture.origin + route, { waitUntil: "domcontentloaded" });
        return page;
      }
      const shown = (page) => page.evaluate(() => document.body.innerText);
      async function says(page, ...words) {
        for (const w of words) {
          await page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 20_000 }, w)
            .catch(async () => assert.fail(`the page does not say "${w}":\n${await shown(page)}`));
        }
        return shown(page);
      }
      const press = async (page, label) => {
        const button = await page.waitForFunction((l) => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === l && !b.disabled), { timeout: 20_000 }, label);
        await button.click();
      };
      const missing = (page) => page.evaluate(() => document.querySelector("[data-connect-computer]")?.getAttribute("data-connect-computer") ?? "ready");
      const toPaste = (page) => page.$$eval("[data-connect-computer] code", (all) => all.map((c) => c.textContent));
      // The commands that the release named on the page does not have are marked.
      const later = AGENT_RELEASE.version === "0.5.0" ? " (in versions after 0.5.0)" : "";

      // Someone new, with no computer: what the server holds before and after, then how to connect a computer.
      const frank = await signup("frank"), grace = await signup("grace");
      const first = await open(frank, (await link(frank, "change")).path);
      const before = await says(first, "alice sent you an edit request in Acme Eng.", "Waiting for your answer", "What this page shows is on the Align server, and anyone who has the link can read it.",
        "The full text, with any files, is still on alice's computer.", "72 hours at most");
      assert.doesNotMatch(before, /zero|consent|isolated/i);
      await press(first, "Accept and join workspace");
      const joined = await says(first, "You joined Acme Eng", "The Align server keeps it until your computer collects it", "Accepted",
        "Your computer collects it while Align is on and ~/.local/bin/align supervise up is running there.", `prints the text${later}.`, `~/.local/bin/align drafts alice@example.com on there${later}.`);
      assert.doesNotMatch(joined, /Waiting for|zero|grant/i);
      assert.equal(await missing(first), "none");
      const lines = await toPaste(first);
      assert.ok(lines.some((l) => l.endsWith(` && align login --server '${fixture.origin}'`)), lines.join("\n"));
      assert.deepEqual(lines.slice(-2), ["~/.local/bin/align on", "~/.local/bin/align supervise up"]);

      // "Copied" is said when it was copied, and not by a browser that has no clipboard here or refuses.
      const clipboard = (page, write) => page.evaluate((body) => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: body && { writeText: new Function("text", body) } });
      }, write);
      const copy = (page) => page.evaluate(() => [...document.querySelectorAll("[data-connect-computer] li:last-child button")].at(-1).click());
      for (const [write, said] of [[null, "Not copied"], ["return Promise.reject(new Error('refused'))", "Not copied"], ["window.copied = text; return Promise.resolve()", "Copied"]]) {
        await first.goto(`${fixture.origin}/app/inbox?workspace_id=${ws}`, { waitUntil: "domcontentloaded" });
        await says(first, "Requests are delivered to your computer, and none is connected yet.");
        await clipboard(first, write);
        await copy(first);
        await says(first, said);
      }
      assert.equal(await first.evaluate(() => window.copied), "~/.local/bin/align supervise up");
      const inbox = await open(frank, `/app/inbox?workspace_id=${ws}`);
      await says(inbox, "Requests are delivered to your computer, and none is connected yet.", "72 hours at most");

      // A member with a computer that never ran `align on`, and then with one that did.
      const toMember = await open(bob, (await link(bob, "message")).path);
      await press(toMember, "Accept");
      assert.doesNotMatch(await says(toMember, "You accepted this in Acme Eng"), /You joined/);
      assert.equal(await missing(toMember), "turn_on");
      assert.deepEqual((await toPaste(toMember)).filter((l) => l.startsWith("align")), ["align on", "align supervise up"]);
      await registerKey(deviceBob, bob, bobKey);
      const again = await open(bob, (await link(bob, "message")).path);
      await press(again, "Accept");
      await says(again, "You accepted this in Acme Eng", "Your computer collects it while Align is on and align supervise up is running there.", "align inbox lists it");
      assert.equal(await missing(again), "ready");

      // Someone whose only computer is connected to another workspace.
      const heidi = await signup("heidi");
      await pair(heidi, expect(await post("/api/v2/workspaces", { name: "Elsewhere" }, heidi), 201).id);
      const elsewhere = await open(heidi, (await link(heidi, "message")).path);
      await press(elsewhere, "Accept and join workspace");
      await says(elsewhere, "Your computer is not connected to this workspace yet.");
      assert.deepEqual(await toPaste(elsewhere), ["align on", "align supervise up"]);

      // A decline says so. A link that was taken back or ran out meanwhile says that, whichever button is pressed.
      const no = await open(grace, (await link(grace, "review")).path);
      await press(no, "Decline");
      assert.doesNotMatch(await says(no, "You declined. Nothing was sent to you, and you did not join the workspace.", "Declined"), /Waiting for/);
      for (const label of ["Decline", "Accept and join workspace"]) {
        const taken = await link(grace, "review");
        const late = await open(grace, taken.path);
        await says(late, "Waiting for your answer");
        expect(await request("DELETE", "/api/v2/v3/relay/handoff-invites", { workspace_id: ws, id: taken.id }, deviceAlice), 200);
        await press(late, label);
        assert.doesNotMatch(await says(late, "This handoff link is not valid."), /You declined|Waiting for your answer|Decline|Accept/, label);
      }
      const over = await link(grace, "review");
      const tooLate = await open(grace, over.path);
      await says(tooLate, "Waiting for your answer");
      execSql("UPDATE v3_handoff_invites SET created_at = ?, expires_at = ? WHERE id = ?", Date.now() - 3_600_000, Date.now() - 1_000, over.id);
      await press(tooLate, "Accept and join workspace");
      assert.doesNotMatch(await says(tooLate, "This handoff invite has expired. Ask your teammate to send a fresh link."), /Waiting for your answer|Decline/);

      // The sender sees a link nobody has answered, and takes it back.
      await link(grace, "message");
      const sender = await open(alice, `/app/inbox?workspace_id=${ws}`);
      await says(sender, "Message, sent as a link", grace.email, "Not answered yet");
      await press(sender, "Withdraw");
      await says(sender, "Withdrawn. The link no longer works.");

      // Drafts allowed in the browser: the page says that this computer still has to agree.
      expect(await post("/api/v2/v3/relay/rules", { workspace_id: ws, person_id: alice.id, direction: "receive", actions: ["change"], draft_branch: true }, bob), 200);
      const rules = await open(bob, `/app/inbox?workspace_id=${ws}`);
      await says(rules, "No draft is made until you approve that on your computer too.", `align drafts alice@example.com on there${later}.`);
    } finally {
      await browser.close();
    }
  });

  await t.test("handles decline, expiry, viewer refusal, and members_may_send_handoff_invites policy fail-closed", async () => {
    const text = "review this change please";
    const digest = sha(text);
    const bytes = Buffer.byteLength(text);

    await registerKey(deviceBob, bob, bobKey);

    // 1. Decline ends the invite without joining the workspace, and the sender hears of it.
    const forCarol = expect(
      await invite(deviceAlice, aliceKey, {
          recipient_email: carol.email,
          action: "review",
          summary: "Check middleware",
          payload_digest: digest,
          payload_bytes: bytes,
        }),
      201,
    );
    const declined = expect(
      await post(`/api/v2/v3/relay/handoff-invites/${forCarol.token}`, { decision: "decline" }, carol),
      200,
    );
    assert.equal(declined.decision, "decline");
    assert.equal(declined.state, "declined");
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, carol.id)[0].n, 0);
    assert.equal((await request("GET", `/api/v2/v3/relay/handoff-invites/${forCarol.token}`)).status, 404);
    const heard = expect(await request("GET", "/api/v2/v3/relay/poll?cursor=0&wait=0", undefined, deviceAlice), 200).requests
      .find((r) => r.correlation_id === forCarol.correlation_id);
    assert.deepEqual([heard?.state, heard?.role, heard?.person.email], ["denied", "sender", carol.email]);

    // An approval is spent even after its invite is gone, and a declined request cannot be sent again under its id.
    for (const [end, code] of [
      [(spent) => post(`/api/v2/v3/relay/handoff-invites/${spent.token}`, { decision: "decline" }, carol), "relay_conflict"],
      [(spent) => request("DELETE", "/api/v2/v3/relay/handoff-invites", { workspace_id: ws, id: spent.id }, deviceAlice), "decision_used"],
    ]) {
      const once = { workspace_id: ws, correlation_id: key(), recipient_email: carol.email, action: "review", summary: "Once",
        payload_digest: digest, payload_bytes: bytes };
      const onceBody = { ...once, signed: aliceKey.approve(once) };
      expect(await end(expect(await post("/api/v2/v3/relay/handoff-invites", onceBody, deviceAlice), 201)), 200);
      const again = await post("/api/v2/v3/relay/handoff-invites", onceBody, deviceAlice);
      assert.deepEqual([again.status, again.json?.error], [409, code]);
    }

    // An invite with no approval on record cannot be accepted, and a request from one cannot be uploaded.
    const forget = (id) => execSql("DELETE FROM v3_relay_decisions WHERE used_for = ?", `invite:${id}`);
    const want = { recipient_email: carol.email, action: "review", summary: "No record", payload_digest: digest, payload_bytes: bytes };
    const unproven = expect(await invite(deviceAlice, aliceKey, want), 201);
    forget(unproven.id);
    assert.equal(expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${unproven.token}`), 200).state, "revoked");
    const noAccept = await post(`/api/v2/v3/relay/handoff-invites/${unproven.token}`, { decision: "accept" }, carol);
    assert.deepEqual([noAccept.status, noAccept.json?.error], [409, "invite_revoked"]);
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, carol.id)[0].n, 0);
    const toBob = expect(await invite(deviceAlice, aliceKey, { ...want, recipient_email: bob.email }), 201);
    const taken = expect(await post(`/api/v2/v3/relay/handoff-invites/${toBob.token}`, { decision: "accept" }, bob), 200);
    forget(toBob.id);
    const noUpload = await post(`/api/v2/v3/relay/requests/${taken.handoff_id}/upload`,
      { workspace_id: ws, grant_id: taken.grant_id, digest, bytes, payload: text }, deviceAlice);
    assert.ok(noUpload.status >= 400 && noUpload.status < 500, `${noUpload.status}`);
    assert.equal(read("SELECT payload FROM v3_handoffs WHERE id = ?", taken.handoff_id)[0].payload, null);

    // 2. Expired invite fails closed on accept and shows expired on GET.
    const forDave = expect(
      await invite(deviceAlice, aliceKey, {
          recipient_email: dave.email,
          action: "message",
          summary: "Quick question",
          payload_digest: digest,
          payload_bytes: bytes,
        }),
      201,
    );
    const past = Date.now() - 10_000;
    execSql("UPDATE v3_handoff_invites SET created_at = ?, expires_at = ? WHERE id = ?", past - 60_000, past, forDave.id);
    execSql("UPDATE v2_invites SET expires_at = ? WHERE id = ?", new Date(past).toISOString(), forDave.invite_id);

    const expPreview = expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${forDave.token}`), 200);
    assert.equal(expPreview.state, "expired");
    const expAccept = await post(`/api/v2/v3/relay/handoff-invites/${forDave.token}`, { decision: "accept" }, dave);
    assert.equal(expAccept.status, 409);
    assert.equal(expAccept.json?.error, "invite_expired");
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, dave.id)[0].n, 0);

    // 3. Viewer cannot send handoff invites (404).
    const vInv = expect(await post(`/api/v2/workspaces/${ws}/invites`, { email: viewer.email, role: "viewer" }, alice), 201);
    expect(await post(`/api/v2/invites/${vInv.token}/accept`, {}, viewer), 200);
    const deviceViewer = await pair(viewer, ws);
    const viewerAttempt = await invite(deviceViewer, aliceKey, {
        recipient_email: eve.email,
        action: "review",
        summary: "Viewer attempt",
        payload_digest: digest,
        payload_bytes: bytes,
      });
    assert.equal(viewerAttempt.status, 404);

    // 4. Only owners invite people from outside, unless an owner lets members do it too.
    const detailBefore = expect(await request("GET", `/api/v2/workspaces/${ws}`, undefined, alice), 200);
    assert.equal(detailBefore.workspace.members_may_send_handoff_invites, false);
    const fromBob = { action: "review", summary: "Review API routes", payload_digest: digest, payload_bytes: bytes };
    const joined = (who) => read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, who.id)[0].n;
    const refused = await invite(deviceBob, bobKey, { ...fromBob, recipient_email: eve.email });
    assert.deepEqual([refused.status, refused.json?.error], [403, "handoff_invites_disabled"]);
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_invites WHERE ws_id = ? AND email = ?", ws, eve.email)[0].n, 0);

    // Someone already in the workspace is not an outsider: a member's request reaches them either way.
    const toAlice = expect(await invite(deviceBob, bobKey, { ...fromBob, recipient_email: alice.email }), 201);
    assert.equal(expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${toAlice.token}`), 200).state, "pending");
    expect(await post(`/api/v2/v3/relay/handoff-invites/${toAlice.token}`, { decision: "accept" }, alice), 200);

    // Letting members invite needs a sign-in from the last 15 minutes; without one nothing in the request is saved.
    const state = () => read("SELECT name, members_may_send_handoff_invites AS on_ FROM v2_workspaces WHERE id = ?", ws)[0];
    const before = state();
    setSignedInAt(alice, Date.now() - 16 * 60_000);
    for (const body of [{ members_may_send_handoff_invites: true }, { name: "Renamed too", members_may_send_handoff_invites: true }]) {
      const stale = await request("PATCH", `/api/v2/workspaces/${ws}`, body, alice);
      assert.deepEqual([stale.status, stale.json?.error], [403, "reauth_required"]);
      assert.match(stale.json.message, /^Sign in again to let members invite people from outside\./);
    }
    setSignedInAt(alice, Date.now());
    // An owner's device token cannot change it, and a member is told it is for owners whatever the age of their sign-in.
    const byDevice = await request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: true }, deviceAlice);
    assert.ok([401, 403].includes(byDevice.status), byDevice.text);
    setSignedInAt(bob, Date.now() - 16 * 60_000);
    const byMember = await request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: true }, bob);
    assert.deepEqual([byMember.status, byMember.json?.error], [403, "owner_only"]);
    setSignedInAt(bob, Date.now());
    assert.deepEqual(state(), before);

    expect(await request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: true }, alice), 200);
    const bobInvite = expect(await invite(deviceBob, bobKey, { ...fromBob, recipient_email: eve.email }), 201);
    assert.equal(expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${bobInvite.token}`), 200).state, "pending");

    // On schema 39 the setting is not read, so a member's invite is refused even though it is on. An owner's is not.
    execSql("PRAGMA user_version = 39");
    const at39 = await invite(deviceBob, bobKey, { ...fromBob, recipient_email: dave.email });
    assert.deepEqual([at39.status, at39.json?.error], [403, "handoff_invites_disabled"]);
    assert.equal(expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${bobInvite.token}`), 200).state, "revoked");
    expect(await invite(deviceAlice, aliceKey, { ...fromBob, recipient_email: dave.email }), 201);
    execSql("PRAGMA user_version = 45");

    // Non-owner cannot toggle members_may_send_handoff_invites (403); owner updates via PATCH /api/v2/workspaces/:ws.
    const memberToggle = await request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: false }, bob);
    assert.equal(memberToggle.status, 403);
    // Turning it off needs no recent sign-in.
    setSignedInAt(alice, Date.now() - 16 * 60_000);
    const patchedOff = expect(await request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: false }, alice), 200);
    assert.equal(patchedOff.members_may_send_handoff_invites, false);
    setSignedInAt(alice, Date.now());
    const detailAfter = expect(await request("GET", `/api/v2/workspaces/${ws}`, undefined, alice), 200);
    assert.equal(detailAfter.workspace.members_may_send_handoff_invites, false);

    const blockedCreate = await invite(deviceBob, bobKey, {
        recipient_email: dave.email,
        action: "review",
        summary: "Should be blocked",
        payload_digest: digest,
        payload_bytes: bytes,
      });
    assert.equal(blockedCreate.status, 403);
    assert.equal(blockedCreate.json?.error, "handoff_invites_disabled");

    const revokedPreview = expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${bobInvite.token}`), 200);
    assert.equal(revokedPreview.state, "revoked");
    const blockedAccept = await post(`/api/v2/v3/relay/handoff-invites/${bobInvite.token}`, { decision: "accept" }, eve);
    assert.equal(blockedAccept.status, 403);
    assert.equal(blockedAccept.json?.error, "handoff_invites_disabled");
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", ws, eve.id)[0].n, 0);

    // A waiting invite works again if an owner lets members invite, until it runs out.
    const setting = (on) => request("PATCH", `/api/v2/workspaces/${ws}`, { members_may_send_handoff_invites: on }, alice);
    expect(await setting(true), 200);
    assert.equal(expect(await request("GET", `/api/v2/v3/relay/handoff-invites/${bobInvite.token}`), 200).state, "pending");
    expect(await setting(false), 200);
    assert.equal(joined(eve), 0);

    const ownerStillAllowed = expect(
      await invite(deviceAlice, aliceKey, {
          recipient_email: eve.email,
          action: "review",
          summary: "Owner invite works",
          payload_digest: digest,
          payload_bytes: bytes,
        }),
      201,
    );
    assert.equal(ownerStillAllowed.action, "review");

    // Replacing the key ends what the old one approved: the waiting invite and the accepted request.
    const open = expect(await invite(deviceAlice, aliceKey, { ...want, recipient_email: bob.email }), 201);
    const opened = expect(await post(`/api/v2/v3/relay/handoff-invites/${open.token}`, { decision: "accept" }, bob), 200);
    await registerKey(deviceAlice, alice, approver());
    assert.equal((await request("GET", `/api/v2/v3/relay/handoff-invites/${ownerStillAllowed.token}`)).status, 404);
    assert.equal(read("SELECT state FROM v3_handoffs WHERE id = ?", opened.handoff_id)[0].state, "withdrawn");

    // 5. Demoting a member to viewer deletes their pending v3_handoff_invites and paired v2_invites rows.
    setSignedInAt(alice, Date.now());
    expect(await request("POST", `/api/v2/workspaces/${ws}/members/${bob.id}`, { role: "viewer" }, alice), 200);
    assert.equal(read("SELECT COUNT(*) AS n FROM v3_handoff_invites WHERE id = ?", bobInvite.id)[0].n, 0);
    assert.equal(read("SELECT COUNT(*) AS n FROM v2_invites WHERE id = ?", bobInvite.invite_id)[0].n, 0);
  });
});
