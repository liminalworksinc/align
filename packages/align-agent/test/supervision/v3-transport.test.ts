// Every connection in this file stays on numeric loopback. The key is a fake and the certificate is made at test time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { keyFingerprint, OPENAI_HOST, OPENAI_PATH } from "../../src/supervision/v3/config.ts";
import { httpsTransport, mockTransport } from "../../src/supervision/v3/transport.ts";
import type { HttpsTransportOptions } from "../../src/supervision/v3/transport.ts";
import type { Transport, WireFacts } from "../../src/supervision/v3/types.ts";

const TEST_KEY = "test-key-123";
const SERVERNAME = "align-test.local";
const LOOPBACK = "127.0.0.1";
const NO_SEND = { send: "no_send", status: null, body: null };
const UNKNOWN = { send: "unknown", status: null, body: null };
const sentWithoutBody = (status: number) => ({ send: "sent", status, body: null });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-transport-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Cert { readonly key: Buffer; readonly cert: Buffer }
function makeCert(name: string, commonName: string): Cert | null {
  const keyFile = path.join(tmp, `${name}.key.pem`);
  const certFile = path.join(tmp, `${name}.cert.pem`);
  const run = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${commonName}`,
    "-addext", `subjectAltName=DNS:${commonName}`, "-keyout", keyFile, "-out", certFile],
    { env: { PATH: process.env.PATH ?? "", HOME: tmp }, stdio: "ignore", timeout: 30_000 });
  if (run.error || run.status !== 0) return null;
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}
const serverCert = makeCert("server", SERVERNAME);
const foreignCert = serverCert && makeCert("foreign", SERVERNAME);
const skip = serverCert && foreignCert ? false
  : "openssl is not on the PATH (or could not make a certificate), so the local TLS server tests cannot run";

interface Seen { readonly method: string; readonly url: string; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }
interface LocalServer {
  port: number;
  /** TCP connections accepted. */
  connections: number;
  /** Requests whose headers arrived. */
  started: number;
  /** Requests whose body arrived in full. */
  readonly requests: Seen[];
}
type Respond = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void;

async function startServer(t: TestContext, respond: Respond, cert: Cert = serverCert!): Promise<LocalServer> {
  const state: LocalServer = { port: 0, connections: 0, started: 0, requests: [] };
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    state.started++;
    const chunks: Buffer[] = [];
    req.on("error", () => { /* The client went away. */ });
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      state.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: { ...req.headers }, body });
      respond(req, res, body);
    });
  });
  server.on("connection", () => { state.connections++; });
  server.on("tlsClientError", () => { /* Expected when the client rejects the certificate. */ });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => { server.removeListener("error", reject); resolve(); });
  });
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  state.port = (server.address() as net.AddressInfo).port;
  return state;
}

function local(server: { readonly port: number }, over: Partial<HttpsTransportOptions> = {}): Transport {
  return httpsTransport({
    readKey: () => TEST_KEY,
    testEndpoint: { host: LOOPBACK, port: server.port, ca: serverCert!.cert, servername: SERVERNAME },
    ...over,
  });
}
const requestBody = Buffer.from(JSON.stringify({ model: "m", input: "exact bytes café 🟦" }), "utf8");
const replyBody = Buffer.from(JSON.stringify({ object: "response", note: "réponse" }), "utf8");
const allow = () => true;
/** A gate that counts how often the transport asked. */
function countingGate(answer: () => boolean = allow) {
  const gate = { calls: 0, check: (): boolean => { gate.calls++; return answer(); } };
  return gate;
}
const send = (transport: Transport, beforeWrite: () => boolean = allow, timeoutMs = 5_000, body: Buffer = requestBody) =>
  transport.post(body, { timeoutMs, beforeWrite });
const settle = (ms = 60) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const json = (res: http.ServerResponse, status: number, body: Buffer | string) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
};
const replyOk: Respond = (_req, res) => json(res, 200, replyBody);

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => { server.listen(0, LOOPBACK, () => resolve()); });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => { server.close(() => resolve()); });
  return port;
}

test("the production transport is pinned to the fixed host and path, and sends nothing without a key", async () => {
  const gate = countingGate();
  const transport = httpsTransport({ readKey: () => null });
  assert.equal(transport.host, OPENAI_HOST);
  assert.equal(transport.path, OPENAI_PATH);
  assert.equal(transport.host, "api.openai.com");
  assert.equal(transport.path, "/v1/responses");
  assert.deepEqual(await send(transport, gate.check, 1_000), NO_SEND);
  assert.equal(gate.calls, 0);
});

test("the production transport names the key it would send with, by fingerprint and only when it could send", () => {
  let key: string | null = "first-key-aaa";
  const transport = httpsTransport({ readKey: () => key });
  assert.equal(transport.keyId!(), keyFingerprint("first-key-aaa"));
  assert.match(transport.keyId!()!, /^[a-f0-9]{12}$/);
  // The key is read each time, so a replaced key is named from the next call on.
  key = "second-key-bbb";
  assert.equal(transport.keyId!(), keyFingerprint("second-key-bbb"));
  // Whatever a send would treat as no key has no name either.
  for (const unusable of [null, "", "has a space", "line\nbreak", "x".repeat(513)]) {
    key = unusable;
    assert.equal(transport.keyId!(), null, JSON.stringify(unusable));
  }
  assert.equal(httpsTransport({ readKey: () => { throw new Error("unreadable"); } }).keyId!(), null);
  // The in-process transport holds no key, so it leaves the name out.
  assert.equal(mockTransport(() => ({ kind: "never_connect" })).keyId, undefined);
});

describe("httpsTransport against a local TLS server", { skip }, () => {
  test("posts the exact bytes with the fixed headers and returns the response", async t => {
    const server = await startServer(t, replyOk);
    const transport = local(server);
    assert.equal(transport.host, LOOPBACK);
    assert.equal(transport.path, OPENAI_PATH);
    let connectionsAtGate = -1;
    let startedAtGate = -1;
    const gate = countingGate(() => {
      connectionsAtGate = server.connections;
      startedAtGate = server.started;
      return true;
    });
    assert.deepEqual(await send(transport, gate.check), { send: "sent", status: 200, body: replyBody });
    assert.equal(gate.calls, 1);
    assert.equal(connectionsAtGate, 1, "the gate runs after the connection exists");
    assert.equal(startedAtGate, 0, "nothing reached the server before the gate");
    assert.equal(server.requests.length, 1);
    const seen = server.requests[0];
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/v1/responses");
    assert.ok(seen.body.equals(requestBody), "the server received the exact request bytes");
    assert.equal(seen.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.deepEqual(seen.headers, {
      host: `${LOOPBACK}:${server.port}`, "content-type": "application/json", "content-length": String(requestBody.byteLength),
      authorization: `Bearer ${TEST_KEY}`, connection: "close", "user-agent": "align-local",
    });
    for (const name of Object.keys(seen.headers)) assert.doesNotMatch(name, /proxy|forwarded|via/i);
    await settle();
    assert.equal(server.connections, 1, "one connection, never reused or retried");
  });

  test("a gate that does not return true means the server sees no request", async t => {
    const answers: Array<[string, () => boolean]> = [
      ["returns false", () => false],
      ["throws", () => { throw new Error("gate failed"); }],
      ["returns a truthy value that is not true", () => 1 as unknown as boolean],
    ];
    for (const [label, answer] of answers) {
      const server = await startServer(t, replyOk);
      const gate = countingGate(answer);
      assert.deepEqual(await send(local(server), gate.check), NO_SEND, label);
      assert.equal(gate.calls, 1, label);
      await settle();
      assert.equal(server.connections, 1, label);
      assert.equal(server.started, 0, `${label}: no request line or header reached the server`);
      assert.equal(server.requests.length, 0, `${label}: no request body reached the server`);
    }
  });

  test("a missing or unusable key means no connection at all", async t => {
    const server = await startServer(t, replyOk);
    const readers: Array<[string, () => string | null]> = [
      ["null", () => null],
      ["empty", () => ""],
      ["throws", () => { throw new Error("no key"); }],
      ["header injection", () => "abc\r\nx-extra: 1"],
      ["inner space", () => "abc def"],
    ];
    for (const [label, readKey] of readers) {
      const gate = countingGate();
      assert.deepEqual(await send(local(server, { readKey }), gate.check, 2_000), NO_SEND, label);
      assert.equal(gate.calls, 0, label);
    }
    await settle();
    assert.equal(server.connections, 0);
  });

  test("the key is read once per send and nothing is sent for a bad timeout or body", async t => {
    const server = await startServer(t, replyOk);
    let reads = 0;
    const transport = local(server, { readKey: () => { reads++; return TEST_KEY; } });
    assert.equal((await send(transport)).send, "sent");
    assert.equal(reads, 1);
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(await send(transport, allow, timeoutMs), NO_SEND);
    }
    assert.deepEqual(await send(transport, allow, 1_000, "text" as unknown as Buffer), NO_SEND);
    await settle();
    assert.equal(server.connections, 1);
  });

  test("the gate is told which key the request is about to be sent with", async t => {
    const server = await startServer(t, replyOk);
    // Two sends, with the key replaced in between. Each gate sees the fingerprint of the key in that request's header.
    const keys = ["first-key-aaa", "second-key-bbb"];
    let reads = 0;
    const transport = local(server, { readKey: () => keys[reads++] });
    const seen: (WireFacts | undefined)[] = [];
    const watch = (wire?: WireFacts): boolean => { seen.push(wire); return true; };
    assert.equal((await transport.post(requestBody, { timeoutMs: 5_000, beforeWrite: watch })).send, "sent");
    assert.equal((await transport.post(requestBody, { timeoutMs: 5_000, beforeWrite: watch })).send, "sent");
    assert.deepEqual(seen, [{ keyId: keyFingerprint(keys[0]) }, { keyId: keyFingerprint(keys[1]) }]);
    assert.deepEqual(server.requests.map(r => r.headers.authorization), keys.map(k => `Bearer ${k}`));
    // Asked outside a send, the transport gives the same name for the same key.
    const steady = local(server, { readKey: () => keys[0] });
    assert.equal(steady.keyId!(), seen[0]!.keyId);
    // A fingerprint is 12 hex characters of a hash. It holds no part of the key.
    for (const [i, wire] of seen.entries()) {
      assert.match(wire!.keyId, /^[a-f0-9]{12}$/);
      assert.equal(keys[i].includes(wire!.keyId) || wire!.keyId.includes(keys[i].slice(0, 6)), false);
    }
    assert.notEqual(seen[0]!.keyId, seen[1]!.keyId);

    // A gate that refuses the key it is shown means the server sees no request.
    const refused = local(server, { readKey: () => "third-key-ccc" });
    const before = server.started;
    assert.deepEqual(await refused.post(requestBody, { timeoutMs: 5_000, beforeWrite: wire => wire?.keyId === keyFingerprint(keys[0]) }), NO_SEND);
    await settle();
    assert.equal(server.started, before);
  });

  test("a redirect is reported and never followed", async t => {
    const statuses = [307, 302];
    const server = await startServer(t, (_req, res) => {
      const headers = { location: "/v1/responses", "content-type": "application/json" };
      res.writeHead(statuses[server.requests.length - 1], headers);
      res.end(replyBody);
    });
    for (const status of statuses) assert.deepEqual(await send(local(server)), sentWithoutBody(status));
    await settle();
    assert.equal(server.requests.length, 2, "one request per send, no follow-up request");
    assert.equal(server.connections, 2);
  });

  test("an error status is returned with its body", async t => {
    const errorBody = JSON.stringify({ error: { type: "invalid_request_error" } });
    const server = await startServer(t, (_req, res) => json(res, 401, errorBody));
    assert.deepEqual(await send(local(server)), { send: "sent", status: 401, body: Buffer.from(errorBody) });
  });

  test("a server that takes the body and drops the connection gives unknown", async t => {
    const server = await startServer(t, req => { req.socket.destroy(); });
    assert.deepEqual(await send(local(server)), UNKNOWN);
    assert.equal(server.requests.length, 1);
    assert.ok(server.requests[0].body.equals(requestBody));
    await settle();
    assert.equal(server.connections, 1, "an uncertain send is not retried");
  });

  test("a server that never answers gives unknown after the timeout", async t => {
    const server = await startServer(t, () => { /* Hold the request open. */ });
    const started = Date.now();
    const result = await send(local(server), allow, 400);
    const elapsed = Date.now() - started;
    assert.deepEqual(result, UNKNOWN);
    assert.ok(elapsed >= 350 && elapsed < 5_000, `resolved after ${elapsed} ms`);
    await settle();
    assert.equal(server.requests.length, 1);
    assert.equal(server.connections, 1);
  });

  test("a timeout or failure before the body is written gives no_send", async t => {
    // A listener that accepts the connection and never speaks TLS.
    const held: net.Socket[] = [];
    const silent = net.createServer(socket => { held.push(socket); socket.on("error", () => { /* Client gave up. */ }); });
    await new Promise<void>(resolve => { silent.listen(0, LOOPBACK, () => resolve()); });
    t.after(() => new Promise<void>(resolve => { for (const socket of held) socket.destroy(); silent.close(() => resolve()); }));
    const gate = countingGate();
    const silentPort = (silent.address() as net.AddressInfo).port;
    assert.deepEqual(await send(local({ port: silentPort }), gate.check, 300), NO_SEND);
    assert.equal(held.length, 1, "the connection was made and then abandoned");
    assert.deepEqual(await send(local({ port: await closedPort() }), gate.check, 2_000), NO_SEND);
    assert.equal(gate.calls, 0);
  });

  test("connecting has its own short deadline, and the answer may take the rest of the wait", async t => {
    const held: net.Socket[] = [];
    const silent = net.createServer(socket => { held.push(socket); socket.on("error", () => { /* Client gave up. */ }); });
    await new Promise<void>(resolve => { silent.listen(0, LOOPBACK, () => resolve()); });
    t.after(() => new Promise<void>(resolve => { for (const socket of held) socket.destroy(); silent.close(() => resolve()); }));
    const silentPort = (silent.address() as net.AddressInfo).port;
    const gate = countingGate();
    const started = Date.now();
    assert.deepEqual(await send(local({ port: silentPort }, { connectTimeoutMs: 300 }), gate.check, 10_000), NO_SEND);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250 && elapsed < 3_000, `gave up connecting after ${elapsed} ms`);
    assert.equal(gate.calls, 0);

    // A slow answer is still an answer: the connect deadline ends once the body is written.
    const server = await startServer(t, (_req, res) => { setTimeout(() => json(res, 200, replyBody), 900); });
    const result = await send(local(server, { connectTimeoutMs: 300 }), allow, 5_000);
    assert.equal(result.send, "sent");
    assert.ok(result.body?.equals(replyBody));
  });

  test("a connection that is slow to open is waited for, not dropped for the next address", async t => {
    // One name with two addresses: the local server, then one where nothing listens. Node gives each address a short
    // time and drops the attempt it was waiting on. Here that time is 10 ms, and the process is busy for 80 ms just
    // after the first attempt starts, as on a loaded machine or a slow network. A transport that relied on Node's time
    // would drop the good address, fail on the other and send nothing.
    const server = await startServer(t, replyOk);
    const lookup = dns.lookup;
    const attemptMs = net.getDefaultAutoSelectFamilyAttemptTimeout();
    const trying = net.getDefaultAutoSelectFamily();
    t.after(() => {
      dns.lookup = lookup;
      net.setDefaultAutoSelectFamilyAttemptTimeout(attemptMs);
      net.setDefaultAutoSelectFamily(trying);
    });
    // Trying each address in turn is Node's default. It is set here so a machine that turned it off runs the same test.
    net.setDefaultAutoSelectFamily(true);
    net.setDefaultAutoSelectFamilyAttemptTimeout(10);
    let lookups = 0;
    type Answer = (err: Error | null, addresses: { address: string; family: number }[]) => void;
    dns.lookup = ((_name: string, _options: unknown, callback: Answer) => {
      lookups++;
      process.nextTick(() => {
        callback(null, [{ address: LOOPBACK, family: 4 }, { address: "::1", family: 6 }]);
        const until = Date.now() + 80;
        while (Date.now() < until) { /* Busy. */ }
      });
    }) as unknown as typeof dns.lookup;
    const testEndpoint = { host: "align-test.invalid", port: server.port, ca: serverCert!.cert, servername: SERVERNAME };
    const gate = countingGate();
    const result = await send(local(server, { testEndpoint }), gate.check);
    assert.equal(lookups, 1, "the name was looked up through the replaced lookup");
    assert.equal(result.send, "sent");
    assert.ok(result.body?.equals(replyBody));
    assert.equal(gate.calls, 1);
    assert.equal(server.connections, 1);
  });

  test("an untrusted certificate gives no_send before the gate runs", async t => {
    const server = await startServer(t, replyOk);
    const endpoint = { host: LOOPBACK, port: server.port, ca: serverCert!.cert, servername: SERVERNAME };
    const cases: Array<[string, HttpsTransportOptions["testEndpoint"]]> = [
      ["no CA supplied, so only the default trust store applies", { ...endpoint, ca: "" }],
      ["a CA that did not sign the server certificate", { ...endpoint, ca: foreignCert!.cert }],
      ["a server name the certificate does not cover", { ...endpoint, servername: "other-test.local" }],
    ];
    for (const [label, testEndpoint] of cases) {
      const gate = countingGate();
      assert.deepEqual(await send(local(server, { testEndpoint }), gate.check), NO_SEND, label);
      assert.equal(gate.calls, 0, label);
    }
    await settle();
    assert.equal(server.started, 0);
    // Control: the same server is reachable when the certificate is trusted for the right name.
    assert.equal((await send(local(server))).send, "sent");
  });

  test("certificate checks stay on when the environment tries to turn them off", async t => {
    const server = await startServer(t, replyOk);
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // Node prints a warning about this setting. That is expected here.
    t.after(() => {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    });
    const testEndpoint = { host: LOOPBACK, port: server.port, ca: foreignCert!.cert, servername: SERVERNAME };
    assert.deepEqual(await send(local(server, { testEndpoint })), NO_SEND);
    await settle();
    assert.equal(server.started, 0);
  });

  test("a response over the cap is reported without its body", async t => {
    const big = Buffer.alloc(8 * 1024, 0x61);
    const exact = Buffer.alloc(1024, 0x62);
    const server = await startServer(t, (_req, res) => {
      const which = server.requests.length;
      if (which === 1) { json(res, 200, big); return; } // Declared length over the cap.
      if (which === 2) { // Streamed in pieces with no declared length.
        res.writeHead(200, { "content-type": "application/json" });
        res.write(big.subarray(0, 4096));
        res.end(big.subarray(4096));
        return;
      }
      json(res, 200, exact);
    });
    const transport = local(server, { maxResponseBytes: 1024 });
    assert.deepEqual(await send(transport), sentWithoutBody(200));
    assert.deepEqual(await send(transport), sentWithoutBody(200));
    assert.deepEqual(await send(transport), { send: "sent", status: 200, body: exact });
  });

  test("a response cut off mid-body is reported without a body", async t => {
    const server = await startServer(t, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write("{\"object\":", () => { res.socket?.destroy(); });
    });
    assert.deepEqual(await send(local(server)), sentWithoutBody(200));
  });

  test("proxy settings in the environment are ignored and the request goes direct", async t => {
    const server = await startServer(t, replyOk);
    const dead = `http://${LOOPBACK}:${await closedPort()}`;
    const names = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
    const saved = names.map(name => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = dead;
    // Also point the process-wide agent at the dead proxy, as NODE_USE_ENV_PROXY=1 would.
    const restoreGlobal = typeof http.setGlobalProxyFromEnv === "function"
      ? http.setGlobalProxyFromEnv({ HTTPS_PROXY: dead, HTTP_PROXY: dead }) : () => { /* Not available. */ };
    t.after(() => {
      restoreGlobal();
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    assert.deepEqual(await send(local(server)), { send: "sent", status: 200, body: replyBody });
    assert.equal(server.requests.length, 1);
    assert.ok(server.requests[0].body.equals(requestBody));
    assert.equal(server.requests[0].headers.host, `${LOOPBACK}:${server.port}`);
    for (const name of Object.keys(server.requests[0].headers)) assert.doesNotMatch(name, /proxy|forwarded|via/i);
  });
});

describe("mockTransport", () => {
  const one = Buffer.from("one");

  test("defaults to the fixed destination and accepts another target", () => {
    const fixed = mockTransport(() => ({ kind: "never_connect" }));
    assert.equal(fixed.host, OPENAI_HOST);
    assert.equal(fixed.path, OPENAI_PATH);
    const other = mockTransport(() => ({ kind: "never_connect" }), { host: "example.invalid", path: "/other" });
    assert.equal(other.host, "example.invalid");
    assert.equal(other.path, "/other");
  });

  test("a response records the body only after the gate passed", async () => {
    const seen: Array<[string, number]> = [];
    const transport = mockTransport((body, attempt) => {
      seen.push([body.toString("utf8"), attempt]);
      if (attempt === 1) return { kind: "response", status: 200, body: "first" };
      return { kind: "response", status: 500, body: Buffer.from("second") };
    });
    let sentAtGate = -1;
    const gate = countingGate(() => { sentAtGate = transport.sent.length; return true; });
    assert.deepEqual(await send(transport, gate.check, 1_000, one), { send: "sent", status: 200, body: Buffer.from("first") });
    assert.equal(sentAtGate, 0);
    assert.equal(gate.calls, 1);
    const second = await send(transport, allow, 1_000, Buffer.from("two"));
    assert.deepEqual(second, { send: "sent", status: 500, body: Buffer.from("second") });
    assert.deepEqual(seen, [["one", 1], ["two", 2]]);
    assert.deepEqual(transport.sent, [one, Buffer.from("two")]);
    assert.equal(transport.attempts, 2);
  });

  test("a redirect has no body", async () => {
    const transport = mockTransport(() => ({ kind: "response", status: 307, body: "moved" }));
    assert.deepEqual(await send(transport, allow, 1_000, one), sentWithoutBody(307));
    assert.equal(transport.sent.length, 1);
  });

  test("never_connect skips the gate and records nothing", async () => {
    const gate = countingGate();
    const transport = mockTransport(() => ({ kind: "never_connect" }));
    assert.deepEqual(await send(transport, gate.check, 1_000, one), NO_SEND);
    assert.equal(gate.calls, 0);
    assert.equal(transport.sent.length, 0);
    assert.equal(transport.attempts, 1);
  });

  test("disconnect_before_response runs the gate, records the body and gives unknown", async () => {
    const gate = countingGate();
    const transport = mockTransport(() => ({ kind: "disconnect_before_response" }));
    assert.deepEqual(await send(transport, gate.check, 1_000, one), UNKNOWN);
    assert.equal(gate.calls, 1);
    assert.deepEqual(transport.sent, [one]);
  });

  test("the gate hears a key fingerprint only from a transport that was given one", async () => {
    const seen: (WireFacts | undefined)[] = [];
    const watch = (wire?: WireFacts): boolean => { seen.push(wire); return true; };
    const reply = () => ({ kind: "response" as const, status: 200, body: "ok" });
    await mockTransport(reply).post(one, { timeoutMs: 1_000, beforeWrite: watch });
    await mockTransport(reply, { host: OPENAI_HOST, path: OPENAI_PATH, keyId: () => "abc123abc123" }).post(one, { timeoutMs: 1_000, beforeWrite: watch });
    assert.deepEqual(seen, [undefined, { keyId: "abc123abc123" }]);
  });

  test("a gate that does not return true records nothing", async () => {
    const transport = mockTransport(() => ({ kind: "response", status: 200, body: "unused" }));
    assert.deepEqual(await send(transport, () => false, 1_000, one), NO_SEND);
    assert.deepEqual(await send(transport, () => { throw new Error("gate failed"); }, 1_000, one), NO_SEND);
    assert.equal(transport.sent.length, 0);
    assert.equal(transport.attempts, 2);
  });
});
