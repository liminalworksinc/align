#!/usr/bin/env node
// Production build, local Mode H only. Mirrors the isolated hosted edge and HTTPS mail double in test-v2.mjs.
// Run from the implementation directory after `node node_modules/next/dist/bin/next build`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Next reads these even in a sanitized process environment; don't load local credentials or provider settings.
for (const file of [".env", ".env.local", ".env.production", ".env.production.local"]) {
  assert.ok(!existsSync(file), `Run in a clean checkout without ${file}`);
}

const LOOPBACK = "127.0.0.1";
const HOST = "align.test";
const origin = `https://${HOST}`;
const resource = `${origin}/api/mcp`;
const email = "owner@example.test";
const key = () => randomBytes(18).toString("base64url");
const root = mkdtempSync(path.join(tmpdir(), "align-hosted-coordination-"));
const cert = path.join(root, "mail.pem");
const privateKey = path.join(root, "mail.key");
const mailKey = key();
let server, mail, port, otp, logs = "", rpcId = 0, groups = 0;
const pass = (message) => { ++groups; console.log(`PASS ${message}`); };
const env = {
  PATH: process.env.PATH, HOME: root, TMPDIR: root, NEXT_TELEMETRY_DISABLED: "1",
  HOSTED: "1", ALIGN_HOSTS: HOST, ALIGN_PUBLIC_ORIGIN: origin, ALIGN_FIRST_OWNER_EMAIL: email,
  ALIGN_CREATION: "open", ALIGN_DATA_DIR: path.join(root, "data"), ALIGN_EMAIL_FROM: "Align <sign-in@align.test>",
  ALIGN_EMAIL_API_KEY: mailKey, ALIGN_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  NODE_EXTRA_CA_CERTS: cert,
};

// Test-only edge transport; its destination is always the fresh local listener this script starts.
// No supplied URL, real platform headers/identity, redirects or outward network requests.
function request(method, route, body, auth = {}, headers = {}) {
  assert.ok(route.startsWith("/") && !route.startsWith("//"));
  const form = body instanceof URLSearchParams;
  const data = body === undefined ? undefined : form ? body.toString() : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: LOOPBACK, port, method, path: route, agent: false,
      signal: AbortSignal.timeout(15_000), headers: Object.fromEntries(Object.entries({
        host: HOST, "x-forwarded-proto": "https", "fly-client-ip": "198.51.100.7",
        ...(data === undefined ? {} : { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", "content-length": Buffer.byteLength(data) }),
        ...(auth.cookie ? { cookie: auth.cookie, origin } : {}), ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
        ...headers,
      }).filter(([, value]) => value !== undefined)),
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        const encoded = text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data:"))?.slice(5) : text;
        let json;
        try { json = JSON.parse(encoded); } catch { /* not all refusals carry JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}
const post = (route, body, auth, headers) => request("POST", route, body, auth, headers);
const rest = (action, body, auth, headers) => post(`/api/v2/coordination/${action}`, body, auth, headers);
function expect(response, status, code) {
  assert.equal(response.status, status, `expected HTTP ${status}, got ${response.status} (${response.json?.error ?? "no error code"})`);
  if (code) assert.equal(response.json?.error, code);
  return response.json;
}
async function rpc(auth, method, params = {}) {
  return expect(await post("/api/mcp", { jsonrpc: "2.0", id: ++rpcId, method, params }, auth, { accept: "application/json,text/event-stream" }), 200);
}
const call = (auth, tool, args) => rpc(auth, "tools/call", { name: `align_coordination_${tool}`, arguments: args });
async function callOk(auth, tool, args) {
  const response = await call(auth, tool, args);
  assert.ok(response.result?.structuredContent && !response.result.isError, `${tool}: ${JSON.stringify(response)}`);
  return response.result.structuredContent;
}
async function callDenied(auth, tool, args, code) {
  const response = await call(auth, tool, args);
  assert.ok(response.error || response.result?.isError, `${tool} unexpectedly succeeded`);
  if (code) assert.equal(response.result?.structuredContent?.error, code, `${tool} should deny the exact binding`);
}
async function pilotTools(auth) {
  const response = await rpc(auth, "tools/list");
  return response.result.tools.map((t) => t.name).filter((name) => name.startsWith("align_coordination_"));
}

async function stop() {
  if (!server) return;
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
  }
  server = undefined;
}
async function start(overrides = {}, refused) {
  assert.equal(server, undefined);
  const probe = http.createServer().listen(0, LOOPBACK);
  await once(probe, "listening");
  port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((err) => err ? reject(err) : resolve()));
  logs = "";
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", LOOPBACK, "-p", String(port)], {
    env: { ...env, ...overrides }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(server, "exit");
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { logs = (logs + chunk).slice(-10_000); });
  if (refused) {
    const [code] = await Promise.race([exited, delay(15_000, [], { ref: false })]);
    assert.notEqual(code, undefined, "hosted Test-IDP startup did not stop");
    assert.equal(code, 1);
    assert.ok(logs.includes("ALIGN_TEST_IDP is not allowed when hosted"), "hosted startup did not name Test-IDP refusal");
    await stop();
    return;
  }
  for (let i = 0; i < 120 && server.exitCode === null; ++i) {
    try {
      if ((await request("GET", "/api/v2/health")).status === 200) return;
    } catch (err) {
      if (err.code !== "ECONNREFUSED" && err.code !== "ECONNRESET") throw err;
    }
    await delay(100);
  }
  throw new Error("Isolated hosted app did not start (build first)");
}

async function signIn() {
  const sameOrigin = { origin };
  expect(await post("/api/v2/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, {}, sameOrigin), 200);
  assert.match(otp ?? "", /^\d{6}$/);
  const signedIn = await post("/api/v2/auth/sign-in/email-otp", { email, otp }, {}, sameOrigin);
  expect(signedIn, 200);
  const cookie = signedIn.headers["set-cookie"]?.map((v) => v.split(";", 1)[0]).find((v) => v.startsWith("__Secure-align_v2.session_token="));
  assert.ok(cookie, "Mode H produced a real secure session cookie");
  return { cookie };
}
async function pair(owner, workspaces) {
  const { publicKey } = generateKeyPairSync("ed25519");
  const { user_code, device_code } = expect(await post("/api/v2/device/authorize", {
    device_name: "Hosted fixture adapter", public_key: publicKey.export({ format: "jwk" }).x,
  }), 200);
  expect(await post("/api/v2/device/approve", { user_code, workspace_ids: workspaces }, owner), 200);
  const response = expect(await post("/api/v2/device/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code }), 200);
  return { token: response.access_token, adapterId: response.device_id };
}
async function connect(owner, workspace) {
  const redirect = "http://127.0.0.1:1/fixture-oauth-callback"; // The test parses the returned URI, never follows it.
  const { client_id } = expect(await post("/oauth/register", { client_name: "Hosted fixture app", redirect_uris: [redirect] }), 201);
  const verifier = randomBytes(32).toString("base64url");
  const params = { response_type: "code", client_id, redirect_uri: redirect, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), resource, state: key() };
  const result = expect(await post("/api/oauth/approve", { params, decision: "approve", workspace_id: workspace }, owner), 200);
  const callback = new URL(result.redirect);
  assert.equal(callback.searchParams.get("state"), params.state);
  const code = callback.searchParams.get("code");
  assert.ok(code, "OAuth consent did not issue a code");
  const tokens = expect(await post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code,
    redirect_uri: redirect, client_id, code_verifier: verifier, resource })), 200);
  // Read the OAuth grant ID from the signed credential issued by this fixture's own server, never mint credentials.
  const { gid } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url"));
  return { token: tokens.access_token, oauthGrantId: gid };
}

try {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", privateKey, "-out", cert,
    "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
  mail = https.createServer({ key: readFileSync(privateKey), cert: readFileSync(cert) }, async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/emails" || req.headers.authorization !== `Bearer ${mailKey}`) {
        res.writeHead(403).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(message.to, email);
      otp = /code is (\d{6})/.exec(message.text)?.[1];
      res.writeHead(200, { "content-type": "application/json" }).end('{"id":"fixture-mail"}');
    } catch { res.writeHead(400).end(); }
  }).listen(0, LOOPBACK);
  await once(mail, "listening");
  env.ALIGN_EMAIL_API_URL = `https://${LOOPBACK}:${mail.address().port}/emails`;

  // This process must refuse to start; no Test-IDP session or identity is used below.
  await start({ ALIGN_TEST_IDP: "1" }, true);
  await start({ ALIGN_PILOT1_COORDINATION: "1" });
  const owner = await signIn();
  const wA = expect(await post("/api/v2/workspaces", { name: "Allowed fixture workspace" }, owner), 201).id;
  const wB = expect(await post("/api/v2/workspaces", { name: "Second fixture workspace" }, owner), 201).id;
  assert.notEqual(wA, wB);
  const device = await pair(owner, [wA, wB]);
  const appA = await connect(owner, wA), appB = await connect(owner, wB);
  const registration = (workspaceId) => ({ workspaceId, adapterId: device.adapterId, repoId: `repo_${"a".repeat(32)}`,
    baseSha: "a".repeat(40), fixtureKind: "wait_for_stop" });
  expect(await rest("register", registration(wA), owner), 404, "not_found");
  assert.deepEqual(await pilotTools(appA), []);
  await callDenied(appA, "discover", {});
  pass("Mode H refuses Test-IDP; flag without an allowlist exposes no coordination");

  await stop();
  await start({ ALIGN_PILOT1_HOSTED_WORKSPACES: wA });
  expect(await rest("register", registration(wA), owner), 404, "not_found");
  assert.deepEqual(await pilotTools(appA), []);
  await callDenied(appA, "discover", {});
  await stop();
  await start({ ALIGN_PILOT1_COORDINATION: "1", ALIGN_PILOT1_HOSTED_WORKSPACES: `${wA},*` });
  expect(await rest("register", registration(wA), owner), 404, "not_found");
  assert.deepEqual(await pilotTools(appA), []);
  await callDenied(appA, "discover", {});
  pass("Allowlist without the flag and malformed lists both fail closed");

  const hosted = { ALIGN_PILOT1_COORDINATION: "1", ALIGN_PILOT1_HOSTED_WORKSPACES: `${wA}, ${wB}` };
  await stop();
  await start(hosted);
  const noEdge = await rest("register", registration(wA), owner, { "fly-client-ip": undefined });
  assert.equal(noEdge.status, 403);
  expect(await rest("register", registration(wA), owner, { origin: "https://other.test" }), 403, "cross_site");
  expect(await rest("register", registration(wA), owner, { origin: undefined }), 403, "browser_required");
  expect(await rest("register", registration(wA), device, { origin }), 403, "bearer_not_allowed");
  expect(await rest("register", registration(wA), {}, { origin }), 401, "unauthorized");
  expect(await rest("export", {}, owner), 404, "not_found");
  const grantBody = (workstreamId, app) => ({ workstreamId, oauthGrantId: app.oauthGrantId,
    scopes: ["discover", "delegate", "review", "stop"], ttlSeconds: 900 });
  async function prepare(ws, app) {
    const { workstreamId } = expect(await rest("register", registration(ws), owner), 200);
    expect(await rest("grant", grantBody(workstreamId, ws === wA ? appB : appA), owner), 404, "not_found");
    const { grantId } = expect(await rest("grant", grantBody(workstreamId, app), owner), 200);
    assert.equal((await pilotTools(app)).length, 5);
    assert.deepEqual((await callOk(app, "discover", {})).grants.map((g) => g.grantId), [grantId]);
    const { task, attempt } = await callOk(app, "delegate", { grantId, idempotencyKey: key() });
    const ids = { taskId: task.taskId, attemptId: attempt.attemptId };
    const poll = { workstreamId };
    const d = expect(await rest("poll", poll, device), 200).dispatch;
    assert.equal(d.task.taskId, task.taskId);
    const receipt = { ...ids, deliverySeq: d.receipt.deliverySeq };
    expect(await rest("poll", poll, owner), 403, "browser_not_allowed");
    expect(await rest("poll", poll, app), 401, "invalid_token");
    expect(await rest("receipt", { ...receipt, stage: "delivered" }, device), 200);
    expect(await rest("receipt", { ...receipt, stage: "acknowledged" }, device), 200);
    expect(await rest("result", { ...ids, status: "completed", artifact: "not a metadata field" }, device), 400);
    const { command } = await callOk(app, "stop", { ...ids, idempotencyKey: key() });
    assert.equal(expect(await rest("poll", poll, device), 200).control.state, "dispatched");
    return { ids, receipt, poll, grantId, workstreamId, commandId: command.commandId };
  }
  const a = await prepare(wA, appA), b = await prepare(wB, appB);
  assert.deepEqual(await pilotTools(device), []);
  await callDenied(device, "discover", {});
  pass("Real browser session, OAuth PKCE and paired device authorize only the closed hosted metadata surface");

  await stop();
  await start({ ALIGN_PILOT1_HOSTED_WORKSPACES: wA });
  // Existing live grants do not override the global gate.
  assert.deepEqual(await pilotTools(appA), []);
  await callDenied(appA, "inspect", { taskId: a.ids.taskId });
  expect(await rest("poll", a.poll, device), 404, "not_found");
  pass("Global flag off hides previously authorized grants and tasks");

  await stop();
  await start({ ...hosted, ALIGN_PILOT1_HOSTED_WORKSPACES: wA });
  assert.equal((await pilotTools(appA)).length, 5);
  assert.deepEqual(await pilotTools(appB), []);
  const calls = (fixture) => ({ discover: {}, delegate: { grantId: fixture.grantId, idempotencyKey: key() },
    inspect: { taskId: fixture.ids.taskId }, review: { ...fixture.ids, verdict: "accepted", idempotencyKey: key() },
    stop: { ...fixture.ids, idempotencyKey: key() } });
  for (const [tool, args] of Object.entries(calls(b))) {
    await callDenied(appB, tool, args);
    if (tool !== "discover") await callDenied(appA, tool, args, "not_found");
  }
  expect(await rest("register", registration(wB), owner), 404, "not_found");
  expect(await rest("grant", grantBody(b.workstreamId, appB), owner), 404, "not_found");
  expect(await rest("revoke", { grantId: b.grantId }, owner), 404, "not_found");
  const reports = (fixture) => ({ poll: fixture.poll, receipt: { ...fixture.receipt, stage: "delivered" },
    result: { ...fixture.ids, status: "completed" }, "control-progress": { ...fixture.ids, commandId: fixture.commandId,
      state: "unconfirmed", reason: "scope_unknown" } });
  for (const [action, body] of Object.entries(reports(b))) expect(await rest(action, body, device), 404, "not_found");
  const allowedReports = reports(a);
  for (const action of ["poll", "receipt", "control-progress", "result"]) {
    expect(await rest(action, allowedReports[action], device), 200);
  }
  assert.equal((await callOk(appA, "inspect", { taskId: a.ids.taskId })).task.status, "awaiting_review");
  await callOk(appA, "review", { ...a.ids, verdict: "accepted", idempotencyKey: key() });
  expect(await rest("revoke", { grantId: a.grantId }, owner), 200);
  assert.deepEqual(await pilotTools(appA), []);
  await callDenied(appA, "discover", {});
  pass("Restart to A-only fences existing B owner, paired-device and MCP list/call paths while A completes and revokes");
  console.log(`test-coordination-hosted: ${groups} groups passed (local production build, simulated hosted edge; no actual deployment)`);
} catch (err) {
  // Never print OTPs, cookies, tokens, or the mail body.
  console.error(err.message);
  if (logs && /did not start/.test(err.message)) console.error(logs);
  process.exitCode = 1;
} finally {
  await stop();
  if (mail?.listening) await new Promise((resolve) => mail.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
