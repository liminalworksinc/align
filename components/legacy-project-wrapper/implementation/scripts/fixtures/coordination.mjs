// Test-only loopback OAuth and paired-device fixtures. No production callers or external identities.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

export async function createCoordinationFixture({ production = false } = {}) {
  // A dev server writes into the checkout and holds its lock, so it needs a worktree of its own. A production start
  // only reads the build that is already there, as the other gate steps do, so it also runs in a plain clone.
  if (!production) {
    assert.notEqual(git("rev-parse", "--absolute-git-dir"), git("rev-parse", "--path-format=absolute", "--git-common-dir"), "Run in an isolated Git worktree");
  }
  const data = mkdtempSync(path.join(tmpdir(), "align-coordination-"));
  const portServer = createServer().listen(0, "127.0.0.1");
  await once(portServer, "listening");
  const { port } = portServer.address();
  await new Promise((resolve) => portServer.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const resource = `${origin}/api/mcp`;
  const redirect = `http://127.0.0.1:${port}/fixture-oauth-callback`;
  const mode = production ? "start" : "dev";
  const env = {
    PATH: process.env.PATH, HOME: data, TMPDIR: data, NEXT_TELEMETRY_DISABLED: "1",
    ALIGN_DATA_DIR: data, ALIGN_TEST_IDP: "1", ALIGN_SECRET: randomBytes(48).toString("hex"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  };
  let server, exit, logs, rpcId = 0;
  // `extra` adds or overrides environment for one start, for example ALIGN_SCHEMA_MAX.
  async function start(enabled = false, { relay = false, env: extra = {} } = {}) {
    logs = "";
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", mode, "-H", "127.0.0.1", "-p", String(port)], {
      detached: true, env: { ...env, ALIGN_PILOT1_COORDINATION: enabled ? "1" : "", ALIGN_V3_RELAY: relay ? "1" : "", ...extra }, stdio: ["ignore", "pipe", "pipe"],
    });
    exit = once(server, "exit");
    for (const s of [server.stdout, server.stderr]) s.on("data", (c) => { logs = (logs + c).slice(-12000); });
    for (let i = 0; i < 200; i++) {
      if (server.exitCode !== null) break;
      try { if ((await fetch(`${origin}/api/v2/auth/get-session`, { signal: AbortSignal.timeout(1000) })).ok) return; }
      catch { /* wait for the isolated server to finish starting */ }
      await delay(200);
    }
    throw new Error(`Fixture server did not start: ${logs}`);
  }
  async function stop() {
    if (!server) return;
    if (server.exitCode === null && server.signalCode === null) {
      try { process.kill(-server.pid, "SIGTERM"); } catch (e) { if (e.code !== "ESRCH") throw e; }
      await exit;
    }
    server = undefined;
  }
  async function request(method, route, body, { cookie, token, site = Boolean(cookie), headers = {} } = {}) {
    const form = body instanceof URLSearchParams;
    const r = await fetch(origin + route, { redirect: "manual", method, signal: AbortSignal.timeout(60_000), headers: {
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers,
      ...(cookie ? { cookie } : {}), ...(site ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    const text = await r.text();
    const jsonText = text.startsWith("event:") ? text.split("\n").find((s) => s.startsWith("data:"))?.slice(5) : text;
    let json;
    try { json = JSON.parse(jsonText); } catch { /* error pages may not be JSON */ }
    return { status: r.status, headers: r.headers, json, text };
  }
  const post = (route, body, auth) => request("POST", route, body, auth);
  function expect(r, status) {
    assert.equal(r.status, status, `${r.status} ${r.json?.error ?? r.text.slice(0, 300)}`);
    return r.json;
  }
  async function signup(name) {
    const email = `${name}@example.com`;
    const r = await post("/api/v2/auth/sign-up/email", { name, email, password: `Fixture-${name}-long-password` }, { site: true });
    const { user } = expect(r, 200);
    const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.includes(".session_token="));
    assert.ok(cookie);
    return { cookie, id: user.id, email };
  }
  async function pair(who, workspaceId) {
    const { publicKey } = generateKeyPairSync("ed25519");
    const { user_code, device_code } = expect(await post("/api/v2/device/authorize", { device_name: "Fixture adapter", public_key: publicKey.export({ format: "jwk" }).x }), 200);
    expect(await post("/api/v2/device/approve", { user_code, workspace_ids: [workspaceId] }, who), 200);
    const t = expect(await post("/api/v2/device/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code }), 200);
    return { token: t.access_token, adapterId: t.device_id };
  }
  async function connect(who, workspaceId, { scope } = {}) {
    const { client_id } = expect(await post("/oauth/register", { client_name: "Fixture OAuth app", redirect_uris: [redirect] }), 201);
    const v = randomBytes(32).toString("base64url");
    const params = { response_type: "code", client_id, redirect_uri: redirect, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(v).digest("base64url"), state: "fixture", resource, ...(scope ? { scope } : {}) };
    const ap = expect(await post("/api/oauth/approve", { params, decision: "approve", workspace_id: workspaceId }, who), 200);
    const code = new URL(ap.redirect).searchParams.get("code");
    const t = expect(await post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code,
      redirect_uri: redirect, client_id, code_verifier: v, resource })), 200);
    // The test inspects only the grant ID of its own real credential; it never mints an identity or patches auth state.
    const { gid } = JSON.parse(Buffer.from(t.access_token.split(".")[1], "base64url"));
    return { token: t.access_token, oauthGrantId: gid };
  }
  const rest = (name, body, options) => post(`/api/v2/coordination/${name}`, body, options);
  async function rpc(auth, method, params = {}) {
    const r = await post("/api/mcp", { jsonrpc: "2.0", id: ++rpcId, method, params }, { ...auth, headers: { accept: "application/json,text/event-stream" } });
    return expect(r, 200);
  }
  const list = async (auth) => (await rpc(auth, "tools/list")).result.tools.map((t) => t.name);
  const call = (auth, name, args) => rpc(auth, "tools/call", { name: `align_coordination_${name}`, arguments: args });
  async function callOk(auth, name, args) {
    const envelope = await call(auth, name, args);
    assert.ok(envelope.result?.structuredContent && !envelope.result.isError, JSON.stringify(envelope));
    return envelope.result.structuredContent;
  }
  async function callDenied(auth, name, args, reason) {
    const envelope = await call(auth, name, args);
    assert.ok(envelope.error || envelope.result?.isError, JSON.stringify(envelope));
    if (reason) assert.equal(envelope.result?.structuredContent?.error, reason, JSON.stringify(envelope));
  }
  const key = () => randomBytes(18).toString("base64url");

  async function cleanup() {
    try { await stop(); }
    finally { rmSync(data, { recursive: true, force: true }); }
  }
  return { data, origin, start, stop, request, post, expect, signup, pair, connect, rest, rpc, list, callOk, callDenied, key, cleanup, logs: () => logs };
}
