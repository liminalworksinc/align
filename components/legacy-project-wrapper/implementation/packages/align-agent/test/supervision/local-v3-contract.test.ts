import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  LOCAL_V3_LIMITS, canTransitionLocalV3Request, localV3IntentDigest, parseLocalV3AlertEpisode,
  parseLocalV3ContextPack, parseLocalV3DispatchPlan, parseLocalV3Handback, parseLocalV3Request,
  parseLocalV3Session, parseLocalV3StandingRulePrototype, parseLocalV3ToolInput, parseLocalV3Workstream,
} from "../../src/supervision/coordination/types.ts";
import { withImmediateTransaction } from "../../src/supervision/db/immediate.ts";
import { LOCAL_V3_SCHEMA_KEY, migrateLocalV3 } from "../../src/supervision/db/local-v3.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { LOCAL_V3_TOOL_NAMES, localV3ToolsListResult } from "../../src/supervision/mcp/local-v3-listed.ts";

const plan = {
  workstream_id: "ws_fixture", goal: "Document the compatibility alias",
  steps: [{ id: "alias", action: "Clarify that the former name still works", files: ["docs/usage.md"] }],
  verify: [{ check: "docs_assertion", expect: "pass" }], replan_if: ["compatibility_conflict"], idempotency_key: "plan-1",
};
const workstream = {
  workstream_id: "ws_fixture", owner_id: "owner-1", repo_id: "repo-fixture", base_sha: "a".repeat(40),
  fixture_kind: "docs_typo", policy_version: 1, budget_epoch: 1,
  soft_budget_micros: 5_000_000, hard_budget_micros: 10_000_000, created_at: 100, updated_at: 100,
};
const session = { session_id: "sess_executor", workstream_id: "ws_fixture", role: "executor", epoch: 1, phase: "idle", hook_health: "unknown", last_heartbeat_at: 101 };
const request = {
  request_id: "req_plan", workstream_id: "ws_fixture", sender_id: "owner-1", target_session_id: "sess_executor",
  target_epoch: 1, kind: "dispatch_plan", state: "queued", idempotency_key: "plan-1", intent_digest: localV3IntentDigest("align_dispatch_plan", plan),
  task_id: "task_demo", round: 1, created_at: 102, updated_at: 102, expires_at: 1000,
};
const handback = { task_id: "task_demo", parent_request_id: "req_plan", round: 1, epoch: 1, status: "plan_review",
  completed_steps: [], decision_needed: "compatibility_conflict", verification: "not_run", idempotency_key: "review-1" };
const alert = { episode_id: "ep_half", workstream_id: "ws_fixture", kind: "budget_50", budget_epoch: 1, state: "open", occurrence_count: 1, first_seen_at: 103, last_seen_at: 103 };

function fixtureDb(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-local-v3-"));
  const file = path.join(dir, "align.db");
  const db = openDb(file);
  // Close explicitly in tests that need to reopen, and otherwise release the connection in cleanup.
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, file };
}

test("plan and handback are strictly bounded, data-only fixture input", () => {
  assert.deepEqual(parseLocalV3DispatchPlan(plan), plan);
  assert.deepEqual(parseLocalV3DispatchPlan({ ...plan, task_id: "task_demo", parent_request_id: "req_decision" }).task_id, "task_demo");
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, task_id: "task_demo" }), /parent/);
  for (const files of [["../usage.md"], ["/docs/a.md"], ["docs/.git/hooks"], ["docs/../../usage.md"], ["docs\\usage.md"], ["docs/usage.md\n"]]) {
    assert.throws(() => parseLocalV3DispatchPlan({ ...plan, steps: [{ ...plan.steps[0], files }] }), /path|text/);
  }
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, verify: [{ cmd: "fixture", expect: "pass" }] }), /unknown field/);
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, steps: [plan.steps[0], plan.steps[0]] }), /distinct/);
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, goal: "é".repeat(501) }), /UTF-8/);
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, goal: "\ud800" }), /valid text/);
  assert.throws(() => parseLocalV3DispatchPlan({ ...plan, steps: Array.from({ length: 25 }, (_, n) => ({ ...plan.steps[0], id: `id-${n}`, action: "x".repeat(1000) })) }), /exceeds/);
  assert.deepEqual(parseLocalV3Handback(handback), handback);
  assert.throws(() => parseLocalV3Handback({ ...handback, status: "completed" }), /inconsistent/);
  assert.throws(() => parseLocalV3Handback({ ...handback, output: "synthetic raw result" }), /unknown field/);
  const { decision_needed: _decision, ...verified } = handback;
  assert.doesNotThrow(() => parseLocalV3Handback({ ...verified, status: "completed", completed_steps: ["alias"], verification: "passed" }));
});

test("types preserve metadata separation; standing-rule shape has no route to execution", () => {
  assert.deepEqual(parseLocalV3Workstream(workstream), workstream);
  assert.throws(() => parseLocalV3Workstream({ ...workstream, soft_budget_micros: 0.1 }), /integer/);
  assert.deepEqual(parseLocalV3Session(session), session);
  assert.throws(() => parseLocalV3Session({ ...session, session_id: "sess_executor\n" }), /valid text/);
  assert.throws(() => parseLocalV3Session({ ...session, external_session_id: "synthetic-provider-thread" }), /unknown/);
  assert.deepEqual(parseLocalV3Request(request), request);
  assert.throws(() => parseLocalV3Request({ ...request, state: "pending_consent" }), /enum/);
  assert.throws(() => parseLocalV3Request({ ...request, state: "completed", updated_at: 1000 }), /timestamps/);
  assert.equal(canTransitionLocalV3Request("queued", "delivered"), true);
  assert.equal(canTransitionLocalV3Request("queued", "completed"), false);
  assert.equal(canTransitionLocalV3Request("rejected", "queued"), false);
  const rule = { rule_id: "rule_fixture", workstream_id: "ws_fixture", owner_id: "owner-1", sender_id: "owner-2", allowed_kinds: ["message"], max_budget_micros: 4, created_at: 100, expires_at: 200 };
  assert.deepEqual(parseLocalV3StandingRulePrototype(rule), rule);
  assert.throws(() => parseLocalV3StandingRulePrototype({ ...rule, sender_id: "*" }), /valid text/);
  assert.throws(() => parseLocalV3StandingRulePrototype({ ...rule, digest: "a".repeat(64) }), /unknown/);
  assert.throws(() => parseLocalV3ToolInput("align_inbox", { action: "accept", request_id: "req_plan" }), /unknown/);
  assert.throws(() => parseLocalV3ToolInput("align_sessions", { scope: "team" }), /enum/);
  const send = { target_id: "sess_executor", kind: "task", body: "Update fixture documentation", idempotency_key: "send-1" };
  assert.throws(() => parseLocalV3ToolInput("align_send", { ...send, wait_sec: 21 }), /integer/);
  assert.throws(() => parseLocalV3ToolInput("align_send", { ...send, sender_id: "owner-1" }), /unknown/);
  assert.throws(() => parseLocalV3ToolInput("align_control", { action: "grant_budget", target_id: "ws_fixture", budget_epoch: 1, amount_micros: 1.5, idempotency_key: "topup-1" }), /integer/);
  assert.throws(() => parseLocalV3ToolInput("align_control", { action: "stop", target_id: "sess_executor", idempotency_key: "stop-1" }), /epoch/);
  assert.equal(localV3IntentDigest("align_send", send), localV3IntentDigest("align_send", { wait_sec: 20, ...send, idempotency_key: "send-2" }));
  assert.notEqual(localV3IntentDigest("align_send", send), localV3IntentDigest("align_send", { ...send, body: "Update fixture configuration" }));
  assert.throws(() => parseLocalV3ToolInput("align_sessions", Object.defineProperty({}, "workstream_id", { enumerable: true, get() { assert.fail("getter invoked"); } })), /JSON value/);
});

test("context pack carries references, not content; alert episodes validate lifecycle", () => {
  const pack = { workstream_id: "ws_fixture", task_id: "task_demo", dispatch_request_id: "req_plan", round: 1,
    source_session_id: "sess_planner", target_session_id: "sess_executor", target_epoch: 1, base_sha: "a".repeat(40),
    head_sha: "a".repeat(40), files: [{ path: "docs/usage.md", event_id: 1, op: "read" }], diff_stat: { files: 0, additions: 0, deletions: 0 } };
  assert.deepEqual(parseLocalV3ContextPack(pack), pack);
  assert.throws(() => parseLocalV3ContextPack({ ...pack, files: [...pack.files, ...pack.files] }), /distinct/);
  assert.throws(() => parseLocalV3ContextPack({ ...pack, files: [{ ...pack.files[0], contents: "fixture contents" }] }), /unknown/);
  assert.throws(() => parseLocalV3ContextPack({ ...pack, workstream_id: `ws_${"a".repeat(93)}`, task_id: `task_${"a".repeat(91)}`, dispatch_request_id: `req_${"a".repeat(92)}`, source_session_id: `sess_${"a".repeat(91)}`, target_session_id: `sess_${"b".repeat(91)}`, files: Array.from({ length: 64 }, (_, n) => ({ path: `${"a".repeat(237)}.md`, op: "delete", sha256: "a".repeat(64), event_id: Number.MAX_SAFE_INTEGER - n })) }), /exceeds/);
  assert.deepEqual(parseLocalV3AlertEpisode(alert), alert);
  assert.throws(() => parseLocalV3AlertEpisode({ ...alert, state: "resolved" }), /inconsistent/);
  assert.throws(() => parseLocalV3AlertEpisode({ ...alert, state: "resolved", resolved_at: 103, acknowledged_at: 104 }), /inconsistent/);
});

test("separate proposed seven-tool result fits cap; actual default is unchanged and does not invoke v3 tools", async (t) => {
  const { db } = fixtureDb(t);
  const prior = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  migrateLocalV3(db);
  const after = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(after, prior);
  const { result: legacy } = after.response as { result: { tools: { name: string }[] } };
  assert.equal(legacy.tools.length, 9);
  assert.equal(Buffer.byteLength(JSON.stringify(legacy)), 4399);
  assert.deepEqual(LOCAL_V3_TOOL_NAMES, ["align_sessions", "align_send", "align_dispatch_plan", "align_handback", "align_poll", "align_inbox", "align_control"]);
  // align_control shares a name, but neither its proposed shape nor the other six are added to the default catalog.
  assert.deepEqual(legacy.tools.filter((entry) => (LOCAL_V3_TOOL_NAMES as readonly string[]).includes(entry.name)).map((entry) => entry.name), ["align_control"]);
  const proposed = localV3ToolsListResult();
  assert.equal(proposed.tools.length, 7);
  assert.ok(Buffer.byteLength(JSON.stringify(proposed)) <= LOCAL_V3_LIMITS.toolsListBytes);
  for (const tool of proposed.tools) {
    assert.equal(tool.outputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  proposed.tools.pop();
  assert.equal(localV3ToolsListResult().tools.length, 7);
  const denied = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "align_dispatch_plan", arguments: plan } });
  assert.equal((denied.response as { result: { isError: boolean } }).result.isError, true);
});

test("v3 migration is explicit, additive, atomic and preserves the legacy ledger", (t) => {
  const { db, file } = fixtureDb(t);
  const v = (k: string) => db.prepare("SELECT value FROM meta WHERE key=?").get(k)?.value;
  const table = (name: string) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)?.name;
  assert.equal(v(LOCAL_V3_SCHEMA_KEY), undefined);
  assert.equal(table("local_v3_requests"), undefined);
  db.exec(`INSERT INTO sessions (session_id,harness,capture_tier,workstream_id,started_at,last_active_at)
    VALUES ('legacy-session','synthetic','native','fixture@main',50,100);
    INSERT INTO spend_events (request_key,ts,session_id,harness,provider,model,query_source,pricing_basis,cost_micros)
    VALUES ('synthetic-ledger-row',100,'legacy-session','synthetic','synthetic','fixture','main','metered',7);
    CREATE TABLE local_v3_requests (conflict TEXT);`);
  assert.throws(() => migrateLocalV3(db), /already exists/);
  assert.equal(table("local_v3_workstreams"), undefined, "earlier DDL rolls back on failure");
  assert.equal(v(LOCAL_V3_SCHEMA_KEY), undefined);
  db.exec("DROP TABLE local_v3_requests");
  migrateLocalV3(db);
  migrateLocalV3(db);
  assert.equal(v("schema_version"), "13");
  assert.equal(v(LOCAL_V3_SCHEMA_KEY), "1");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(db.prepare("SELECT cost_micros FROM spend_events WHERE request_key='synthetic-ledger-row'").get()?.cost_micros, 7);
  assert.equal(table("usage_ledger"), undefined);
  assert.equal(table("trace_events"), undefined);
  assert.equal(table("consent_standing_rules"), undefined);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'local_v3_%' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tables, ["local_v3_alert_episodes", "local_v3_budget_topups", "local_v3_requests", "local_v3_session_bindings", "local_v3_workstreams"]);
  db.close();
  const reopened = openDb(file);
  try {
    assert.equal(reopened.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value, "13");
    assert.equal(reopened.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 0, "legacy connection configuration unchanged");
    assert.equal(reopened.prepare("SELECT COUNT(*) AS n FROM spend_events").get()?.n, 1);
    migrateLocalV3(reopened);
    assert.equal(reopened.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    reopened.prepare("UPDATE meta SET value='999' WHERE key=?").run(LOCAL_V3_SCHEMA_KEY);
    assert.throws(() => migrateLocalV3(reopened), /Unsupported local v3 schema/);
    reopened.prepare("UPDATE meta SET value='999' WHERE key='schema_version'").run();
    assert.throws(() => migrateLocalV3(reopened), /requires supervision schema 13/);
  } finally { reopened.close(); }
});

// Bind parsed values by field name instead of letting user input select a table or SQL identifier.
function insert(db: DatabaseSync, table: string, row: Record<string, string | number | null>) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(row));
}

test("v3 constraints enforce physical replay keys, budget-epoch dedup and same-workstream references", (t) => {
  const { db } = fixtureDb(t);
  migrateLocalV3(db);
  withImmediateTransaction(db, () => {
    insert(db, "local_v3_workstreams", parseLocalV3Workstream(workstream));
    insert(db, "local_v3_workstreams", parseLocalV3Workstream({ ...workstream, workstream_id: "ws_other" }));
    insert(db, "local_v3_session_bindings", parseLocalV3Session(session));
    insert(db, "local_v3_requests", parseLocalV3Request(request));
    insert(db, "local_v3_alert_episodes", parseLocalV3AlertEpisode(alert));
  });
  assert.throws(() => insert(db, "local_v3_requests", { ...request, request_id: "req_other", task_id: "task_other" }), /UNIQUE/);
  assert.throws(() => insert(db, "local_v3_requests", { ...request, request_id: "req_other", idempotency_key: "plan-2" }), /UNIQUE/);
  assert.throws(() => insert(db, "local_v3_requests", { ...request, request_id: "req_other", workstream_id: "ws_other" }), /FOREIGN KEY/);
  assert.throws(() => insert(db, "local_v3_alert_episodes", { ...alert, episode_id: "ep_repeat" }), /UNIQUE/);
  insert(db, "local_v3_alert_episodes", { ...alert, episode_id: "ep_new_epoch", budget_epoch: 2 });
  const topup = { workstream_id: "ws_fixture", owner_id: "owner-1", idempotency_key: "topup-1", from_epoch: 1,
    amount_micros: 10, previous_hard_micros: 10_000_000, new_hard_micros: 10_000_010, created_at: 105 };
  insert(db, "local_v3_budget_topups", topup);
  assert.throws(() => insert(db, "local_v3_budget_topups", { ...topup, idempotency_key: "topup-2" }), /UNIQUE/);
  assert.throws(() => insert(db, "local_v3_budget_topups", { ...topup, from_epoch: 2 }), /UNIQUE/);
});

test("BEGIN IMMEDIATE reserves the writer before reads and rolls back failures", (t) => {
  const { db, file } = fixtureDb(t);
  const peer = new DatabaseSync(file, { timeout: 0 });
  try {
    withImmediateTransaction(db, () => {
      assert.equal(db.isTransaction, true);
      assert.throws(() => peer.exec("BEGIN IMMEDIATE"), /locked|busy/);
      assert.throws(() => withImmediateTransaction(db, () => assert.fail("nested callback")), /independent/);
      db.exec("INSERT INTO meta VALUES ('committed','1')");
    });
    assert.equal(peer.prepare("SELECT value FROM meta WHERE key='committed'").get()?.value, "1");
    assert.throws(() => withImmediateTransaction(db, () => {
      db.exec("INSERT INTO meta VALUES ('rolled_back','1')");
      throw new Error("fixture rollback");
    }), /fixture rollback/);
    assert.equal(peer.prepare("SELECT value FROM meta WHERE key='rolled_back'").get(), undefined);
    assert.throws(() => withImmediateTransaction(db, async () => {
      db.exec("INSERT INTO meta VALUES ('async_rolled_back','1')");
      throw new Error("fixture async rollback");
    }), /synchronous/);
    assert.equal(peer.prepare("SELECT value FROM meta WHERE key='async_rolled_back'").get(), undefined);
    assert.equal(db.isTransaction, false);
    withImmediateTransaction(peer, () => peer.exec("DELETE FROM meta WHERE key='committed'"));
  } finally { peer.close(); }
});
