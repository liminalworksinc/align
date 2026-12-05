// The relay's wire calls: each answer is checked for shape before anything acts on it, and nothing throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RelayClient } from "../../src/supervision/v3/relay-client.ts";
import type { RelayWire } from "../../src/supervision/v3/relay-client.ts";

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
