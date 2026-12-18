import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { acknowledgeSteering, OBSERVATION_TIMEOUT_MS } from "../../src/supervision/workspace-hook.ts";

const cases = [
  ["disconnect", 2],
  ["incomplete", 2],
  ["truncated 404", 1],
  ["timeout", 1],
  [503, 2],
  [404, 1],
  [200, 1],
] as const;

for (const [outcome, expectedRequests] of cases) {
  test(`acknowledgment after ${outcome} shares a single deadline and retry key`, {
    skip: process.platform === "win32", timeout: 5000,
  }, async (t) => {
    // Exercise a real private socket without racing the scheduler on a busy host.
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const dir = fs.mkdtempSync("/tmp/align-ack-");
    const socket = path.join(dir, "test.sock");
    const keys: unknown[] = [];
    const server = http.createServer((req, res) => {
      keys.push(req.headers["x-align-retry-key"]);
      const reply = keys.length === 1 ? outcome : 200;
      if (reply === "timeout") return deadline.abort();
      if (reply === "disconnect") return req.socket.destroy();
      if (reply === "incomplete" || reply === "truncated 404") {
        res.writeHead(reply === "incomplete" ? 200 : 404, { "Content-Length": 10 });
        return res.write("x", () => req.socket.destroy());
      }
      res.writeHead(reply).end();
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.listen(socket);
    await once(server, "listening");
    fs.chmodSync(socket, 0o600);
    await acknowledgeSteering(socket, "00000000-0000-4000-a000-000000000001");
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[OBSERVATION_TIMEOUT_MS]]);
    assert.equal(keys.length, expectedRequests);
    assert.equal(new Set(keys).size, 1);
    assert.match(String(keys[0]), /^[a-f0-9-]{36}$/);
  });
}
