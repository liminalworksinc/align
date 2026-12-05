#!/usr/bin/env node
// Run with Node 24+ and OpenSSL after a fresh production Next build. Every service binds loopback;
// "hosted" below means HOSTED=1 in a child, never a real host, volume, or provider.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const next = join(app, "node_modules/next/dist/bin/next");
assert.ok(existsSync(next) && existsSync(join(app, ".next/BUILD_ID")), "Run with a fresh production Next build");
// Next loads these from disk even when the subprocess has no inherited credentials.
for (const file of [".env", ".env.local", ".env.production", ".env.production.local"]) {
  assert.ok(!readdirSync(app).includes(file), `Run in a clean build directory without ${file}`);
}

const loopback = "127.0.0.1";
const host = "align.test";
const origin = `https://${host}`;
const email = "owner@example.test";
const mailKey = "not-a-real-mail-key";
const root = mkdtempSync(join(tmpdir(), "align-v3-startup-"));
const dbFile = (dir) => join(dir, "v2", "align.sqlite");
const baseEnv = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: root, TMPDIR: root, NEXT_TELEMETRY_DISABLED: "1", NODE_ENV: "production" };
const hostedEnv = {
  HOSTED: "1", ALIGN_HOSTS: host, ALIGN_PUBLIC_ORIGIN: origin, ALIGN_CREATION: "open", ALIGN_FIRST_OWNER_EMAIL: email,
  ALIGN_SECRET: "disposable-align-startup-fixture-secret-01",
  BETTER_AUTH_SECRET: "disposable-better-auth-startup-fixture-secret-02",
  ALIGN_EMAIL_FROM: "Align <sign-in@align.test>", ALIGN_EMAIL_API_KEY: mailKey, ALIGN_V3_RELAY: "1",
};
let server, mail, otp;

function request(path, { method = "GET", body, cookie } = {}) {
  assert.match(path, /^\/(?!\/)/);
  const { port, hosted } = server;
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: loopback, port, path, method, agent: false, signal: AbortSignal.timeout(10_000),
      headers: {
        ...(hosted ? { host, "x-forwarded-proto": "https", "fly-client-ip": "198.51.100.7", origin } : {}),
        ...(cookie ? { cookie } : {}),
        ...(data === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }),
      },
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch { /* Not all responses carry JSON. */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(data);
  });
}

function expect(response, status) {
  assert.equal(response.status, status, `expected HTTP ${status}; got ${response.status} (${response.json?.error ?? "no error code"})`);
  return response.json;
}

async function start(dir, env = {}, refusal) {
  assert.equal(server, undefined);
  // Port 0 lets the kernel allocate the actual Next listener (no bind/release race).
  const child = spawn(process.execPath, [next, "start", "-H", loopback, "-p", "0"], {
    cwd: app, env: { ...baseEnv, ALIGN_DATA_DIR: dir, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  // Wait for close, not exit, so a fast startup refusal has finished writing its diagnostic.
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => resolve({ error }));
  });
  const running = server = { child, closed, hosted: env.HOSTED === "1", logs: "" };
  const listening = new Promise((resolve) => {
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
      running.logs = (running.logs + chunk).slice(-12_000);
      const match = /Local:\s+http:\/\/127\.0\.0\.1:(\d+)\b/.exec(running.logs);
      if (match) resolve({ port: Number(match[1]) });
    });
  });
  const timeout = delay(20_000, {}, { ref: false });
  if (refusal) {
    const result = await Promise.race([closed, timeout]);
    assert.equal(result.code, 1, `expected startup refusal: ${refusal}\n${running.logs}`);
    assert.ok(running.logs.includes(refusal), `startup refused for the wrong reason:\n${running.logs}`);
    server = undefined;
    return;
  }
  const result = await Promise.race([listening, closed, timeout]);
  assert.ok(result.port > 0, `Next did not report a loopback listener: ${result.error ?? result.code ?? "timed out"}\n${running.logs}`);
  running.port = result.port;
  assert.deepEqual(expect(await request("/api/v2/health"), 200), { ok: true });
}

async function stop() {
  if (!server) return;
  const { child, closed } = server;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    if (!await Promise.race([closed, delay(5_000, null, { ref: false })])) child.kill("SIGKILL");
  }
  await closed;
  server = undefined;
}

function inspect(dir, version, expectedWorkspace) {
  const db = new DatabaseSync(dbFile(dir), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, version);
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check), ["ok"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const relay = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'v3_*' ORDER BY name").all().map(row => row.name);
    if (version === 36) assert.deepEqual(relay, []);
    else assert.ok(relay.includes("v3_relay_requests"), "the donor must actually contain the relay migration");
    if (expectedWorkspace) {
      assert.deepEqual({ ...db.prepare("SELECT id, name FROM v2_workspaces WHERE id = ?").get(expectedWorkspace.id) }, expectedWorkspace);
    }
  } finally { db.close(); }
}

async function copyDb(from, to) {
  mkdirSync(dirname(dbFile(to)), { recursive: true, mode: 0o700 });
  const source = new DatabaseSync(dbFile(from), { readOnly: true });
  // The SQLite backup API reads the WAL, unlike a plain copy of the main file.
  try { await backup(source, dbFile(to)); } finally { source.close(); }
}

function fingerprint(dir) {
  return ["", "-wal", "-shm", "-journal"].map((suffix) => {
    const file = dbFile(dir) + suffix;
    return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
  });
}

async function refuseDonor(dir, version, workspace) {
  // Normalize the stopped fixture to rollback-journal mode. A write or premature WAL switch now changes the fingerprint.
  const db = new DatabaseSync(dbFile(dir));
  try { db.exec("PRAGMA journal_mode = DELETE"); } finally { db.close(); }
  inspect(dir, version, workspace);
  const before = fingerprint(dir);
  assert.deepEqual(before.slice(1), [null, null, null]);
  await start(dir, hostedEnv, `Align database schema ${version} is not supported by this startup (maximum 36); database was not downgraded`);
  assert.deepEqual(fingerprint(dir), before, `hosted refusal modified the schema-${version} SQLite file or sidecars`);
  inspect(dir, version, workspace);
}

async function verifyHosted(cookie, workspace) {
  const { workspace: actual, role } = expect(await request(`/api/v2/workspaces/${workspace.id}`, { cookie }), 200);
  assert.deepEqual({ id: actual.id, name: actual.name }, workspace);
  assert.equal(role, "owner");
  assert.equal(expect(await request(`/api/v2/v3/sessions?workspace_id=${workspace.id}`, { cookie }), 404).error, "not_found");
}

try {
  const cert = join(root, "mail.pem");
  const key = join(root, "mail.key");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { env: baseEnv, stdio: "pipe" });
  mail = https.createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/fixture-mail");
      assert.equal(req.headers.authorization, `Bearer ${mailKey}`);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(message.to, email);
      otp = /code is (\d{6})/.exec(message.text)?.[1];
      assert.ok(otp);
      res.writeHead(200, { "content-type": "application/json" }).end('{"id":"fixture-mail"}');
    } catch { res.writeHead(400).end(); }
  }).listen(0, loopback);
  await once(mail, "listening");
  hostedEnv.ALIGN_EMAIL_API_URL = `https://${loopback}:${mail.address().port}/fixture-mail`;
  hostedEnv.NODE_EXTRA_CA_CERTS = cert;

  const original = join(root, "hosted");
  // Do not weaken the incumbent hosted configuration refusal to reach the schema guard.
  await start(original, { ...hostedEnv, ALIGN_TEST_IDP: "1" }, "ALIGN_TEST_IDP is not allowed when hosted");
  assert.ok(!existsSync(dbFile(original)), "hosted Test-IDP refusal must not open a fresh DB");
  console.log("PASS hosted rejects Test IDP even with relay flag, without opening SQLite");

  await start(original, hostedEnv);
  inspect(original, 36);
  expect(await request("/api/v2/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" } }), 200);
  assert.match(otp ?? "", /^\d{6}$/);
  const signedIn = await request("/api/v2/auth/sign-in/email-otp", { method: "POST", body: { email, otp } });
  expect(signedIn, 200);
  const cookie = signedIn.headers["set-cookie"]?.map(value => value.split(";", 1)[0])
    .find(value => value.startsWith("__Secure-align_v2.session_token="));
  assert.ok(cookie, "the loopback hosted app issued its own secure session cookie");
  const name = "Schema 36 fixture workspace";
  const { id } = expect(await request("/api/v2/workspaces", { method: "POST", body: { name }, cookie }), 201);
  const savedWorkspace = { id, name };
  await verifyHosted(cookie, savedWorkspace);
  inspect(original, 36, savedWorkspace);
  console.log("PASS fresh hosted with relay flag serves legacy data at schema 36 and keeps v3 off");

  const restored = join(root, "cold-restore");
  await copyDb(original, restored); // Take the snapshot while the source server still owns the DB.
  const laterWorkspace = { id, name: "Name written after backup" };
  expect(await request(`/api/v2/workspaces/${id}`, { method: "PATCH", body: { name: laterWorkspace.name }, cookie }), 200);
  await stop();
  await start(original, hostedEnv);
  await verifyHosted(cookie, laterWorkspace);
  inspect(original, 36, laterWorkspace);
  await stop();
  console.log("PASS populated hosted restart preserves schema 36, data, session, and v3 off");

  await start(restored, hostedEnv);
  await verifyHosted(cookie, savedWorkspace);
  inspect(restored, 36, savedWorkspace);
  await stop();
  console.log("PASS cold start from SQLite backup serves the schema-36 snapshot, not the later write");

  const local = join(root, "local-default");
  await start(local);
  inspect(local, 36);
  assert.equal(expect(await request("/api/v2/v3/sessions"), 404).error, "not_found");
  await stop();
  console.log("PASS default local stays at schema 36 with relay off");

  const donor = join(root, "local-disposable");
  await copyDb(restored, donor);
  await start(donor, { ALIGN_TEST_IDP: "1" });
  inspect(donor, 37, savedWorkspace);
  assert.equal(expect(await request("/api/v2/v3/sessions"), 404).error, "not_found");
  await stop();
  await refuseDonor(donor, 37, savedWorkspace);
  console.log("PASS explicit local startup reaches schema 37 without enabling relay; hosted refuses the donor unchanged");

  const future = join(root, "future-disposable");
  await copyDb(donor, future);
  const db = new DatabaseSync(dbFile(future));
  // One past the newest schema this build knows (lib/v2/core.mts SCHEMA_VERSION is 38).
  try { db.exec("PRAGMA user_version = 39"); } finally { db.close(); }
  await refuseDonor(future, 39, savedWorkspace);
  console.log("PASS hosted refuses future schema 39 unchanged");
} catch (error) {
  if (server?.logs) console.error(server.logs);
  throw error;
} finally {
  try { await stop(); }
  finally {
    if (mail?.listening) await new Promise(resolve => mail.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}
