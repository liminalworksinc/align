// packages/align-connect: what a failed token refresh does to the stored sign-in (specs/align/mcp.md "Local stdio connector").
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { test } from "node:test";
import { PKG } from "./helpers.ts";

type Answer = { status: number; body: unknown } | "drop";

/** Align's token endpoint and MCP endpoint, and align-connect running against them with an expired stored sign-in. */
async function connected(answers: { refresh: Answer }) {
  const seen = { refreshed: 0, registered: 0, used: [] as string[] };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (req.url === "/oauth/token") {
      seen.refreshed++;
      seen.used.push(new URLSearchParams(body).get("refresh_token") ?? "");
      if (answers.refresh === "drop") return req.socket.destroy();
      return send(answers.refresh.status, answers.refresh.body);
    }
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) return send(200, { resource: `${base}/api/mcp`, authorization_servers: [base] });
    if (req.url?.startsWith("/.well-known/oauth-authorization-server"))
      return send(200, { issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register` });
    if (req.url === "/oauth/register") {
      seen.registered++;
      return send(200, { client_id: "new-client" });
    }
    if (req.headers.authorization !== "Bearer fresh") return send(401, {});
    return send(200, { jsonrpc: "2.0", id: JSON.parse(body).id, result: { ok: true } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-connect-"));
  const file = path.join(home, "connect", `127.0.0.1_${port}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored = { client_id: "c1", token_endpoint: `http://127.0.0.1:${port}/oauth/token`, resource: `http://127.0.0.1:${port}/api/mcp`, access_token: "old", refresh_token: "r1", expires_at: 1 };
  fs.writeFileSync(file, JSON.stringify(stored));
  const child = spawn(process.execPath, [path.join(PKG, "..", "align-connect", "align-connect.mjs"), `http://127.0.0.1:${port}`], {
    env: { PATH: process.env.PATH, HOME: home, ALIGN_HOME: home, ALIGN_CONNECT_NO_BROWSER: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    seen, file, stored,
    err: () => err,
    send: () => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "ping" })}\n`),
    async ask() {
      this.send();
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer in 3 s; stderr: ${err}`)), 3000).unref());
      return JSON.parse((await Promise.race([lines.next(), late])).value) as { result?: unknown; error?: { code: number; message: string } };
    },
    async stop() {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill();
      await gone;
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

for (const [what, answer] of [
  ["no connection", "drop"],
  ["a 503", { status: 503, body: { error: "unavailable" } }],
  ["a 502 page that says invalid_grant", { status: 502, body: { error: "invalid_grant" } }],
  ["a 429", { status: 429, body: { error: "slow_down" } }],
] as [string, Answer][]) {
  test(`a refresh that fails with ${what} keeps the sign-in, opens no sign-in page, and the next request works`, { timeout: 15_000 }, async () => {
    const answers = { refresh: answer };
    const c = await connected(answers);
    try {
      const failed = await c.ask();
      assert.equal(failed.error?.code, -32603);
      assert.match(failed.error!.message, /^Align is not reachable: /);
      assert.deepEqual(JSON.parse(fs.readFileSync(c.file, "utf8")), c.stored);
      assert.equal(c.seen.registered, 0);
      answers.refresh = { status: 200, body: { access_token: "fresh", refresh_token: "r2", expires_in: 3600 } };
      assert.deepEqual((await c.ask()).result, { ok: true });
      assert.equal(JSON.parse(fs.readFileSync(c.file, "utf8")).refresh_token, "r2");
    } finally {
      await c.stop();
    }
  });
}

test("a refresh refused as invalid_grant clears the sign-in and asks the person again", { timeout: 15_000 }, async () => {
  const c = await connected({ refresh: { status: 400, body: { error: "invalid_grant", error_description: "This sign-in has ended." } } });
  try {
    c.send();
    while (!c.err().includes("sign in here:")) await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.seen.registered, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(c.file, "utf8")), {});
  } finally {
    await c.stop();
  }
});

test("tokens another app on this computer refreshed meanwhile are used, not the spent ones", { timeout: 15_000 }, async () => {
  const c = await connected({ refresh: { status: 400, body: { error: "invalid_grant" } } });
  try {
    while (!c.err().includes("relaying to")) await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(c.file, JSON.stringify({ ...c.stored, access_token: "fresh", refresh_token: "r2", expires_at: Date.now() + 3_600_000 }));
    assert.deepEqual((await c.ask()).result, { ok: true });
    assert.deepEqual(c.seen.used, []);
  } finally {
    await c.stop();
  }
});

test("an app that lost the race to refresh uses the sign-in the other one saved", { timeout: 15_000 }, async () => {
  const answers: { refresh: Answer } = { refresh: "drop" };
  const c = await connected(answers);
  try {
    Object.defineProperty(answers, "refresh", { get: () => {
      fs.writeFileSync(c.file, JSON.stringify({ ...c.stored, access_token: "fresh", refresh_token: "r2", expires_at: Date.now() + 3_600_000 }));
      return { status: 400, body: { error: "invalid_grant" } };
    } });
    assert.deepEqual((await c.ask()).result, { ok: true });
    assert.equal(JSON.parse(fs.readFileSync(c.file, "utf8")).refresh_token, "r2");
    assert.equal(c.seen.registered, 0);
  } finally {
    await c.stop();
  }
});
