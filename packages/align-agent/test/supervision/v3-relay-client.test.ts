// The relay's wire calls: each answer is checked for shape before anything acts on it, and nothing throws.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { DeviceChanged, SignedOut } from "../../src/api.ts";
import { RelayClient, RelayPausedError, wireFor } from "../../src/supervision/v3/relay-client.ts";
import type { RelayWire } from "../../src/supervision/v3/relay-client.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-relay-client-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const DIGEST = "a".repeat(64);
const item = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "ho_1", workspace_id: "ws_team", role: "recipient", state: "deliverable", held: false, held_by_you: false,
  person: { id: "u_ann", label: "Ann Lee (ann@example.invalid)" }, action: "message", summary: "Hello", digest: DIGEST, bytes: 5,
  reply_to: null, created_at: 1, expires_at: 2, seq: 3, draft_branch: false, ...more,
});

/** A wire that answers from a queue and records what was asked. */
function scripted(answers: ({ status: number; json: unknown } | Error)[]): { wire: RelayWire; asked: { method: string; path: string; body: unknown; timeoutMs?: number }[] } {
  const asked: { method: string; path: string; body: unknown; timeoutMs?: number }[] = [];
  return {
    asked,
    wire: {
      call: async (method, path, body, timeoutMs) => {
        asked.push({ method, path, body, timeoutMs });
        const next = answers.shift();
        if (next === undefined) throw new Error("test setup: no answer queued");
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
}

test("each call uses its route, and a well formed answer comes back typed", async () => {
  const s = scripted([
    { status: 200, json: { cursor: 3, requests: [item()] } },
    { status: 200, json: { ...item({ state: "claimed" }), payload: "hello" } },
    { status: 200, json: item({ role: "sender", state: "accepted", correlation_id: "rq_1", grant_id: "dgrant_1", draft_branch: undefined }) },
    { status: 200, json: { registered: false, key_id: "k".repeat(32), code: "BCDF-GHJK", verify_path: "/app/approval-key?code=BCDF-GHJK", expires_at: 9 } },
    { status: 200, json: { id: "prule_1", revoked: true } },
  ]);
  const client = new RelayClient(s.wire);

  const polled = await client.poll(0, 99);
  assert.ok(polled.ok);
  assert.equal(polled.value.cursor, 3);
  assert.equal(polled.value.requests[0].state, "deliverable");
  assert.equal(s.asked[0].path, "/api/v2/v3/relay/poll?cursor=0&wait=25", "the wait is capped at what the server allows");
  assert.equal(s.asked[0].timeoutMs, 35_000, "the call outlives the server's wait");

  const claimed = await client.claim("ws_team", "ho_1");
  assert.ok(claimed.ok);
  assert.equal(claimed.value.payload, "hello");
  assert.deepEqual([s.asked[1].method, s.asked[1].path, s.asked[1].body], ["POST", "/api/v2/v3/relay/requests/ho_1/claim", { workspace_id: "ws_team" }]);

  const proposed = await client.propose({ workspace_id: "ws_team", correlation_id: "rq_1", recipient_id: "u_bo", action: "message", expires_at: 2,
    digest: DIGEST, bytes: 5, summary: "Hello" });
  assert.ok(proposed.ok);
  assert.equal(proposed.value.grant_id, "dgrant_1");
  assert.ok(!("payload" in (s.asked[2].body as object)), "a proposal has no field for the bytes");

  const key = await client.requestApprovalKey("unused");
  assert.ok(key.ok);
  assert.equal(key.value.verify_path, "/app/approval-key?code=BCDF-GHJK");
  const revoked = await client.revokeRule("ws_team", "prule_1");
  assert.ok(revoked.ok);
  assert.deepEqual([s.asked[4].method, s.asked[4].body], ["DELETE", { workspace_id: "ws_team", id: "prule_1" }]);
});

test("a refusal, an unreachable server and a malformed answer are all answers, never exceptions", async () => {
  const s = scripted([
    { status: 403, json: { error: "relay_send_not_approved", message: "Approve sending to this person on your computer or in the browser first." } },
    new Error("socket closed"),
    { status: 502, json: null },
    { status: 200, json: { cursor: 1, requests: [item({ digest: "not a digest" })] } },
    { status: 200, json: { cursor: 1, requests: [item({ state: "delivered" })] } },
    { status: 200, json: { ...item({ state: "claimed" }) } },
    { status: 200, json: { registered: false, key_id: "k".repeat(32), code: "BCDF-GHJK", verify_path: "https://elsewhere.invalid/steal", expires_at: 9 } },
    { status: 200, json: { cursor: 1, requests: [item({ summary: "x".repeat(201) })] } },
  ]);
  const client = new RelayClient(s.wire);
  const proposal = { workspace_id: "ws_team", correlation_id: "rq_1", recipient_id: "u_bo", action: "message" as const, expires_at: 2, digest: DIGEST, bytes: 5, summary: "Hello" };

  assert.deepEqual(await client.propose(proposal), { ok: false, status: 403, code: "relay_send_not_approved",
    message: "Approve sending to this person on your computer or in the browser first." });
  assert.deepEqual(await client.propose(proposal), { ok: false, status: 0, code: "unreachable", message: "The Align server could not be reached." });
  assert.deepEqual(await client.poll(0), { ok: false, status: 502, code: "refused", message: "The Align server refused the request." });
  for (const what of ["a digest that is not one", "a state that does not exist"]) {
    const answer = await client.poll(0);
    assert.equal(answer.ok, false, what);
    assert.equal(!answer.ok && answer.code, "bad_answer", what);
  }
  const claim = await client.claim("ws_team", "ho_1");
  assert.equal(!claim.ok && claim.code, "bad_answer", "a claim without the bytes");
  const key = await client.requestApprovalKey("unused");
  assert.equal(!key.ok && key.code, "bad_answer", "a confirmation link that leaves the server's own page");
  const long = await client.poll(0);
  assert.equal(!long.ok && long.code, "bad_answer", "a summary over the limit");
});

test("RelayClient distinguishes paused, DeviceChanged, and SignedOut from generic network failures", async () => {
  const s = scripted([
    new RelayPausedError(),
    new DeviceChanged("pairing replaced"),
    new SignedOut("revoked"),
    new Error("ECONNRESET"),
  ]);
  const client = new RelayClient(s.wire);

  const paused = await client.poll(0);
  assert.deepEqual(paused, { ok: false, status: 0, code: "paused", message: "Align is paused." });
  const changed = await client.poll(0);
  assert.deepEqual(changed, { ok: false, status: 401, code: "device_changed", message: "This computer's Align pairing changed." });
  const signedOut = await client.poll(0);
  assert.deepEqual(signedOut, { ok: false, status: 401, code: "signed_out", message: "This computer is signed out of Align." });
  const net = await client.poll(0);
  assert.deepEqual(net, { ok: false, status: 0, code: "unreachable", message: "The Align server could not be reached." });
});

test("wireFor blocks 401 token-refresh retries when paused, allows pause holds, and refuses redirects", async (t) => {
  let paused = false;
  let refreshCount = 0;
  const seenPaths: string[] = [];
  let mode: "refresh-then-pause" | "redirect" | "ok" = "refresh-then-pause";
  const srv = http.createServer((req, res) => {
    seenPaths.push(`${req.method} ${req.url}`);
    if (req.url === "/api/v2/device/refresh") {
      refreshCount++;
      // Simulate Align pausing while the token refresh is in flight.
      if (mode === "refresh-then-pause") paused = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "alnd_new_token_12345678901234567890", expires_in: 3600, refresh_token: "alnr_new_refresh_12345678901234567890" }));
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: "https://evil.example/steal" });
      res.end();
      return;
    }
    if (mode === "refresh-then-pause" && req.url?.startsWith("/api/v2/v3/relay/poll")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ workspace_id: "ws_team", opted_in: true, held: true }));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => srv.close(() => resolve())));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const home = fs.mkdtempSync(path.join(scratch, "home-"));
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(home, "device_key"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({
    server_url: origin,
    device_id: "dv_one",
    access_token: "alnd_old_token_12345678901234567890",
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    refresh_token: "alnr_old_refresh_12345678901234567890",
    user: { id: "u_ann", name: "Ann", email: "ann@example.invalid" },
  }), { mode: 0o600 });

  const wire = wireFor({ home, log: () => {}, boundDevice: "dv_one" }, { pairedOrigin: origin, paused: () => paused });
  const client = new RelayClient(wire);

  // 1. Poll gets 401 -> refresh runs -> Align pauses during refresh -> dispatch guard blocks the retry!
  const polled = await client.poll(0);
  assert.deepEqual(polled, { ok: false, status: 0, code: "paused", message: "Align is paused." });
  assert.equal(refreshCount, 1);
  assert.equal(seenPaths.filter(p => p.includes("/relay/poll")).length, 1, "retry was never sent after pause");

  // 2. While paused, sending { held: true } is still permitted so syncPause holds in-flight requests on the server.
  mode = "ok";
  const held = await client.setAccount("ws_team", { held: true });
  assert.deepEqual(held, { ok: true, value: { opted_in: true, held: true } });

  // 3. Unpaused, redirects are rejected rather than followed.
  paused = false;
  mode = "redirect";
  const redirected = await client.poll(0);
  assert.equal(redirected.ok, false);
  assert.equal(!redirected.ok && redirected.code, "unreachable");

  // 4. If credentials switch to a different device, boundDevice raises DeviceChanged -> code: "device_changed".
  mode = "ok";
  fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({
    server_url: origin,
    device_id: "dv_other",
    access_token: "alnd_other_token_12345678901234567890",
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    refresh_token: "alnr_other_refresh_12345678901234567890",
    user: { id: "u_ann", name: "Ann", email: "ann@example.invalid" },
  }), { mode: 0o600 });
  const switched = await client.poll(0);
  assert.equal(!switched.ok && switched.code, "device_changed");
});
