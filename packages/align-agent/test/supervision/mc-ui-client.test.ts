// The Mission Control client (ui/client.ts) against local test servers only: one on a Unix socket under /tmp (the
// macOS socket path limit rules out the longer OS temp folder) and one on 127.0.0.1 port 0. Every route, reply and
// payload in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { PIPE_PREFIX, ensureIpcSalt, ipcEndpoint, listenIpc } from "../../src/supervision/platform/ipc.ts";
import { uiClient } from "../../src/supervision/ui/client.ts";

const posixOnly = { skip: process.platform === "win32" ? "Unix sockets are POSIX only (no Windows runner)" : false };

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
const seen: Seen[] = [];
const hanging: http.ServerResponse[] = [];

function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (c: string) => (body += c));
  req.on("end", () => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    const json = (status: number, value: unknown) => {
      const text = JSON.stringify(value);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    switch (req.url) {
      case "/ui/state": return json(200, { v: 1, missions: [{ title: "relay-refactor" }] });
      case "/ui/missing": return json(404, { error: "not found" });
      case "/ui/busy": return json(409, { error: "busy" });
      case "/ui/confirm-needed": return json(409, { error: "person_confirmation_needed", command: "align fleet call off", argv: ["fleet", "call", "off"] });
      case "/ui/accepted": return json(202, { pending: "cf_0123456789abcdef" });
      case "/ui/limited": return json(429, { error: "cooldown" });
      case "/ui/echo": return json(200, { ok: true });
      case "/ui/text":
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end("synthetic plain text, not JSON");
      case "/ui/empty":
        res.writeHead(204);
        return void res.end();
      case "/ui/big-streamed": {
        // No content-length: the reply arrives in chunks and crosses 64 KB part way.
        res.writeHead(200, { "content-type": "application/json" });
        res.write("[");
        for (let i = 0; i < 80; i++) res.write(JSON.stringify("x".repeat(1000)) + ",");
        return void res.end("0]");
      }
      case "/ui/big-declared": {
        const text = JSON.stringify({ blob: "y".repeat(70 * 1024) });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        return void res.end(text);
      }
      case "/ui/at-cap": {
        // Exactly 64 KB is allowed. No content-length: the reply is chunked.
        const text = JSON.stringify("z".repeat(64 * 1024 - 2));
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(text);
      }
      case "/ui/at-cap-declared": {
        // Exactly 64 KB with content-length set, as align-d's sendJson always replies.
        const text = JSON.stringify("z".repeat(64 * 1024 - 2));
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        return void res.end(text);
      }
      case "/ui/stall": {
        // Headers and the first byte of a short body arrive, then nothing more.
        res.writeHead(200, { "content-type": "application/json", "content-length": 100 });
        res.write("{");
        hanging.push(res);
        return;
      }
      case "/ui/over-cap-streamed": {
        // One byte over 64 KB, chunked (no content-length), in two writes.
        const text = "z".repeat(64 * 1024 + 1);
        res.writeHead(200, { "content-type": "application/json" });
        res.write(text.slice(0, 40_000));
        return void res.end(text.slice(40_000));
      }
      case "/ui/over-cap-declared": {
        const text = "z".repeat(64 * 1024 + 1);
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        return void res.end(text);
      }
      case "/ui/declared-hold": {
        // Declares 70 KB, sends one byte and holds the reply open: only the declared length can reject this early.
        res.writeHead(200, { "content-type": "application/json", "content-length": 70 * 1024 });
        res.write("{");
        hanging.push(res);
        return;
      }
      case "/ui/hang":
        hanging.push(res);
        return;
      case "/ui/cut": {
        // Destroyed in the same tick as the first write: nothing reaches the client, not even the status line.
        res.writeHead(200, { "content-type": "application/json", "content-length": 1000 });
        res.write("{\"partial\":");
        return void res.socket?.destroy();
      }
      case "/ui/cut-mid": {
        // The status line, headers and part of the body reach the client; then the connection closes.
        res.writeHead(200, { "content-type": "application/json", "content-length": 1000 });
        res.flushHeaders();
        return void res.write("{\"partial\":", () => setImmediate(() => res.socket?.destroy()));
      }
      default: return json(500, { error: "unexpected route in a test" });
    }
  });
}

let dir = "";
let sockPath = "";
let port = 0;
const servers: http.Server[] = [];

before(async () => {
  const unix = http.createServer(handler);
  const tcp = http.createServer(handler);
  servers.push(unix, tcp);
  // The socket folder is made only where Unix sockets are used: on Windows /tmp is <drive>:\tmp, which usually does
  // not exist, and a failing hook here would fail the tests below that are meant to run on any host.
  if (process.platform !== "win32") {
    dir = fs.mkdtempSync("/tmp/align-mc-");
    sockPath = path.join(dir, "ui.sock");
    await new Promise<void>((resolve) => unix.listen(sockPath, resolve));
    // align-d leaves its socket 0600; the client refuses any other (see the private endpoint test below).
    fs.chmodSync(sockPath, 0o600);
  }
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  port = (tcp.address() as { port: number }).port;
});

after(async () => {
  for (const res of hanging) res.destroy();
  for (const s of servers) {
    s.closeAllConnections();
    if (s.listening) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const endpoints = (): [string, string | number][] => [
  ...(process.platform === "win32" ? [] : [["unix socket", sockPath] as [string, string]]),
  ["loopback port", port],
];

test("get resolves every status with its parsed body", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    const client = uiClient(endpoint);
    assert.deepEqual(await client.get("/ui/state"), { status: 200, json: { v: 1, missions: [{ title: "relay-refactor" }] } }, name);
    assert.deepEqual(await client.get("/ui/missing"), { status: 404, json: { error: "not found" } }, name);
    assert.deepEqual(await client.get("/ui/accepted"), { status: 202, json: { pending: "cf_0123456789abcdef" } }, name);
    assert.deepEqual(await client.get("/ui/limited"), { status: 429, json: { error: "cooldown" } }, name);
    const at = await client.get("/ui/at-cap");
    assert.equal(at.status, 200);
    assert.equal((at.json as string).length, 64 * 1024 - 2);
  }
});

test("post sends JSON with content-type and content-length and no Origin; 409 bodies are data", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    seen.length = 0;
    const client = uiClient(endpoint);
    assert.deepEqual(await client.post("/ui/busy", { on: true }), { status: 409, json: { error: "busy" } }, name);
    const needed = await client.post("/ui/confirm-needed", { on: false });
    assert.equal(needed.status, 409);
    assert.deepEqual(needed.json.argv, ["fleet", "call", "off"]);
    const body = { mode: "design_only", note: "relay-refactor é" };
    assert.equal((await client.post("/ui/echo", body)).status, 200);
    const last = seen.at(-1)!;
    assert.equal(last.method, "POST");
    assert.equal(last.headers["content-type"], "application/json");
    assert.equal(Number(last.headers["content-length"]), Buffer.byteLength(JSON.stringify(body)));
    assert.deepEqual(JSON.parse(last.body), body);
    assert.equal(await client.post("/ui/echo", undefined).then((r) => r.status), 200);
    assert.equal(seen.at(-1)!.body, "{}", "an absent body is sent as an empty object");
    await client.get("/ui/echo");
    assert.equal(seen.at(-1)!.method, "GET");
    assert.equal(seen.at(-1)!.headers["content-type"], undefined);
    for (const s of seen) assert.equal(s.headers.origin, undefined, `${name}: no Origin header on ${s.method} ${s.url}`);
  }
});

test("a reply that is not JSON, or is empty, gives json null", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    const client = uiClient(endpoint);
    assert.deepEqual(await client.get("/ui/text"), { status: 200, json: null }, name);
    assert.deepEqual(await client.get("/ui/empty"), { status: 204, json: null }, name);
  }
});

test("a reply over 64 KB rejects, streamed or declared, and the client keeps working", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    const client = uiClient(endpoint);
    await assert.rejects(client.get("/ui/big-streamed"), { code: "ERR_UI_REPLY_TOO_LARGE" }, name);
    await assert.rejects(client.get("/ui/big-declared"), { code: "ERR_UI_REPLY_TOO_LARGE" }, name);
    assert.equal((await client.get("/ui/state")).status, 200, name);
  }
});

test("64 KB plus one byte rejects, streamed or declared; exactly 64 KB resolves, streamed or declared", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    const client = uiClient(endpoint);
    await assert.rejects(client.get("/ui/over-cap-streamed"), { code: "ERR_UI_REPLY_TOO_LARGE" }, `${name} streamed`);
    await assert.rejects(client.get("/ui/over-cap-declared"), { code: "ERR_UI_REPLY_TOO_LARGE" }, `${name} declared`);
    for (const route of ["/ui/at-cap", "/ui/at-cap-declared"]) {
      const at = await client.get(route);
      assert.equal(at.status, 200, `${name} ${route}`);
      assert.equal((at.json as string).length, 64 * 1024 - 2, `${name} ${route}`);
    }
  }
});

test("a declared length over 64 KB rejects as soon as the headers arrive, before the body or the time limit", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    // The body never finishes, so only the content-length check can give this code; the byte count never gets there
    // and the time limit would give ETIMEDOUT.
    await assert.rejects(uiClient(endpoint, 1000).get("/ui/declared-hold"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ERR_UI_REPLY_TOO_LARGE", name);
      return true;
    });
  }
});

test("a service that never answers rejects after timeoutMs", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    const client = uiClient(endpoint, 50);
    await assert.rejects(client.get("/ui/hang"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ETIMEDOUT", name);
      assert.match(err.message, /did not answer within 50 ms/);
      return true;
    });
  }
});

// The test-level timeout turns a client that never settles into a failure instead of a run that never ends.
test("a reply whose body stalls after the headers still rejects at timeoutMs", { ...posixOnly, timeout: 10_000 }, async () => {
  for (const [name, endpoint] of endpoints()) {
    await assert.rejects(uiClient(endpoint, 50).get("/ui/stall"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ETIMEDOUT", name);
      assert.match(err.message, /did not answer within 50 ms/);
      return true;
    });
  }
});

test("the time limit is 2 s by default and for a limit that is not a positive number, and is held at the longest timer", posixOnly, async (t) => {
  const MAX_TIMER_MS = 2_147_483_647;
  const timers = t.mock.method(globalThis, "setTimeout");
  /** The delays setTimeout was given while one request ran; the request must succeed. */
  const delaysFor = async (client: ReturnType<typeof uiClient>): Promise<unknown[]> => {
    const before = timers.mock.callCount();
    assert.equal((await client.get("/ui/state")).status, 200);
    return timers.mock.calls.slice(before).map((c) => c.arguments[1]);
  };
  for (const [name, endpoint] of endpoints()) {
    assert.ok((await delaysFor(uiClient(endpoint))).includes(2_000), `${name}: default`);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const delays = await delaysFor(uiClient(endpoint, bad));
      assert.ok(delays.includes(2_000), `${name}: ${bad} falls back to 2 s (got ${JSON.stringify(delays)})`);
      assert.ok(!delays.includes(bad), `${name}: ${bad} is never used as the delay`);
    }
    // Node runs a timer over 2^31-1 ms after 1 ms instead, which would reject a healthy request at once.
    const delays = await delaysFor(uiClient(endpoint, 3e9));
    assert.ok(delays.includes(MAX_TIMER_MS), `${name}: 3e9 is held at ${MAX_TIMER_MS}`);
    assert.ok(!delays.includes(3e9), name);
  }
});

test("a connection closed before any reply rejects with ECONNRESET, not the time limit", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    await assert.rejects(uiClient(endpoint, 1000).get("/ui/cut"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ECONNRESET", name);
      return true;
    });
  }
});

test("a reply cut off part way through the body rejects with ECONNRESET, not the time limit", posixOnly, async () => {
  for (const [name, endpoint] of endpoints()) {
    await assert.rejects(uiClient(endpoint, 1000).get("/ui/cut-mid"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ECONNRESET", name);
      // The reply had started, so this comes from the response, never from the request ("socket hang up"), and the
      // caller gets plain words instead of Node's "aborted"; Node's error is kept as the cause.
      assert.equal(err.message, "The Align background service closed the connection before it finished replying.", name);
      assert.equal((err.cause as NodeJS.ErrnoException | undefined)?.code, "ECONNRESET", name);
      return true;
    });
  }
});

test("a socket other users can open and a missing socket are refused before any request", posixOnly, async (t) => {
  const loose = path.join(dir, "loose.sock");
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(loose, resolve));
  fs.chmodSync(loose, 0o666);
  const requests = t.mock.method(http, "request");
  const before = seen.length;
  for (const endpoint of [loose, path.join(dir, "missing.sock")]) {
    await assert.rejects(uiClient(endpoint).post("/ui/fleet/call", { on: false }), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ENOENT", endpoint);
      assert.match(err.message, /^The Align background service is not running: there is no private Align endpoint at /);
      return true;
    });
  }
  assert.equal(requests.mock.callCount(), 0, "no connection was made");
  assert.equal(seen.length, before, "the loose socket's server saw nothing");
  fs.chmodSync(loose, 0o600);
  assert.equal((await uiClient(loose).get("/ui/state")).status, 200, "the same socket at 0600 is used");
  assert.equal(requests.mock.callCount(), 1);
});

test("a missing socket rejects with ENOENT and a closed port with ECONNREFUSED", posixOnly, async () => {
  await assert.rejects(uiClient(path.join(dir, "missing.sock")).get("/ui/state"), { code: "ENOENT" });
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const freePort = (closed.address() as { port: number }).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  await assert.rejects(uiClient(freePort).post("/ui/fleet/call", { on: true }), { code: "ECONNREFUSED" });
});

test("a 0600 socket left by a crashed service is connected to and its ECONNREFUSED is passed on", posixOnly, async (t) => {
  // The common case after align-d stops uncleanly: the socket file is still there and private, so it passes the
  // private endpoint check, and only the connection says nothing is listening. Callers show ENOENT and ECONNREFUSED
  // alike as "not running", so the real code must come through, not a generic one.
  const stale = path.join(dir, "stale.sock");
  const side = stale + ".aside";
  const s = net.createServer((c) => c.end());
  await new Promise<void>((resolve) => s.listen(stale, resolve));
  // libuv removes the socket path on close, so the file is moved aside first and moved back afterwards.
  fs.renameSync(stale, side);
  await new Promise<void>((resolve) => s.close(() => resolve()));
  fs.renameSync(side, stale);
  fs.chmodSync(stale, 0o600);
  assert.ok(fs.lstatSync(stale).isSocket());
  const requests = t.mock.method(http, "request");
  await assert.rejects(uiClient(stale).get("/ui/state"), (err: NodeJS.ErrnoException) => {
    assert.equal(err.code, "ECONNREFUSED");
    assert.doesNotMatch(err.message, /no private Align endpoint/, "the connection was tried, not refused by the check");
    return true;
  });
  assert.equal(requests.mock.callCount(), 1, "one connection attempt");
});

test("on Windows only Align's exact pipe shape reaches a request; every other name is refused first with ENOENT", async (t) => {
  // uiClient takes no platform, so the host platform is set to win32 for this case: the client's own check must then
  // take the Windows branch. http.request is replaced, so nothing connects; a request that gets through fails the way
  // a connection to a missing pipe does.
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", real));
  const connectError = Object.assign(new Error("synthetic connect ENOENT"), { code: "ENOENT" });
  const requests = t.mock.method(http, "request", () => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.end = () => queueMicrotask(() => req.emit("error", connectError));
    req.destroy = () => {};
    return req;
  });
  const before = seen.length;
  const refused = [
    PIPE_PREFIX + "unset",
    "\\\\server\\pipe\\align-supervise-0123456789abcdef",
    "\\\\?\\pipe\\align-supervise-0123456789abcdef",
    PIPE_PREFIX + "0123456789ABCDEF",
    PIPE_PREFIX + "0123456789abcdef0",
    "\\\\.\\pipe\\other",
    "C:\\Users\\sampleuser\\.align-local\\supervise.sock",
    // A real private socket on this host passes on POSIX; under win32 rules it is not a pipe name.
    ...(sockPath ? [sockPath] : []),
  ];
  for (const endpoint of refused) {
    await assert.rejects(uiClient(endpoint).get("/ui/state"), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ENOENT", endpoint);
      assert.match(err.message, /^The Align background service is not running: there is no private Align endpoint at /, endpoint);
      return true;
    });
  }
  assert.equal(requests.mock.callCount(), 0, "no refused name reaches a request");
  const pipe = PIPE_PREFIX + "0123456789abcdef";
  await assert.rejects(uiClient(pipe).get("/ui/state"), (err) => err === connectError);
  assert.equal(requests.mock.callCount(), 1, "the exact shape is tried once");
  assert.equal((requests.mock.calls[0].arguments[0] as http.RequestOptions).socketPath, pipe);
  assert.equal(seen.length, before, "no test server saw anything");
});

test("on Windows the pipe's holder must pass the D40 proof: align-d behind listenIpc answers; a squatter gets only the nonce and the client says not running", posixOnly, async (t) => {
  // The pipe name is redirected to a Unix socket under /tmp (net.createConnection and the server's listen are the only
  // calls replaced), and the host platform is set to win32 so the client takes its Windows branch.
  const home = fs.mkdtempSync("/tmp/align-mc-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  ensureIpcSalt(home, { secureFile: () => {} });
  const pipe = ipcEndpoint(home, "win32");
  const alignSock = path.join(home, "a.sock");
  const squatSock = path.join(home, "s.sock");
  let target = alignSock;
  const realConnect = net.createConnection;
  t.mock.method(net, "createConnection", ((p: unknown, ...rest: unknown[]) => (realConnect as (...a: unknown[]) => net.Socket).call(net, p === pipe ? target : p, ...rest)) as typeof net.createConnection);
  const alignD = http.createServer(handler);
  servers.push(alignD);
  (alignD as unknown as { listen: (p: string, cb: () => void) => void }).listen = (_p, cb) => {
    net.Server.prototype.listen.call(alignD, alignSock, cb);
  };
  await listenIpc(alignD, pipe, "win32");
  const got: Buffer[] = [];
  const squatter = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (d: Buffer) => {
      got.push(d);
      if (Buffer.concat(got).length >= 32) sock.write(crypto.randomBytes(32));
    });
  });
  await new Promise<void>((resolve) => squatter.listen(squatSock, resolve));
  t.after(() => new Promise<void>((resolve) => squatter.close(() => resolve())));

  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  try {
    assert.deepEqual(await uiClient(pipe).get("/ui/state"), { status: 200, json: { v: 1, missions: [{ title: "relay-refactor" }] } });
    assert.deepEqual(await uiClient(pipe).post("/ui/echo", { synthetic: true }), { status: 200, json: { ok: true } });
    target = squatSock;
    const before = seen.length;
    await assert.rejects(uiClient(pipe).post("/ui/echo", { secret: "synthetic-secret" }), (err: NodeJS.ErrnoException & { proof?: string }) => {
      assert.equal(err.code, "ECONNREFUSED");
      assert.equal(err.proof, "wrong");
      return true;
    });
    assert.equal(Buffer.concat(got).length, 32, "the squatter received the nonce and nothing else");
    assert.doesNotMatch(Buffer.concat(got).toString("latin1"), /synthetic-secret|POST/);
    assert.equal(seen.length, before);
  } finally {
    Object.defineProperty(process, "platform", real);
  }
});

test("a path that does not start with / or a body that is not JSON rejects without a request", async () => {
  const before = seen.length;
  const client = uiClient(port);
  await assert.rejects(client.get("ui/state"), TypeError);
  await assert.rejects(client.post("/ui/echo", () => "synthetic"), /cannot be sent as JSON/);
  await assert.rejects(client.post("/ui/echo", { n: 1n }), TypeError);
  assert.equal(seen.length, before);
});
