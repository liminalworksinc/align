import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { grantLocalV3Budget, ackLocalV3Alert, observeLocalV3Budget, readLocalV3Budget } from "../../src/supervision/coordination/local-v3-budget.ts";
import { recordLocalV3CumulativeUsage } from "../../src/supervision/coordination/local-v3-cumulative.ts";
import { localV3QuotaReading } from "../../src/supervision/coordination/local-v3-evidence.ts";
import { inspectLocalV3Scrub, LOCAL_V3_SCRUB_BYTES } from "../../src/supervision/coordination/local-v3-scrub.ts";
import { readLocalV3Trace } from "../../src/supervision/coordination/local-v3-trace.ts";
import { LOCAL_V3_LIMITS } from "../../src/supervision/coordination/local-v3.ts";
import { migrateLocalV3 } from "../../src/supervision/db/local-v3.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";

const scope = { workstream_id: "ws_owned", owner_id: "owner-a", session_id: "sess_owned", epoch: 1 };
const operator = { kind: "fixture_operator", owner_id: scope.owner_id } as const;
const topUp = { action: "grant_budget", target_id: scope.workstream_id, budget_epoch: 1, amount_micros: 800, idempotency_key: "fixture-budget" };
const secret = "sk-testfake_12345678901234567890";

function fixture(t: TestContext, includeForeign = false) {
  // Temp storage is caller controlled; scoped runs use an ignored directory in the worktree as TMPDIR.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? ".", "local-v3-test-"));
  const file = path.join(dir, "fixture.db");
  const db = openDb(file);
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  migrateLocalV3(db);
  const ws = db.prepare(`INSERT INTO local_v3_workstreams VALUES (?,?,'fixture-repo',?,'docs_typo',1,1,700,1000,100,100)`);
  ws.run(scope.workstream_id, scope.owner_id, "a".repeat(40));
  const sess = db.prepare(`INSERT INTO sessions(session_id,harness,capture_tier,workstream_id,started_at,last_active_at)
    VALUES (?,'fixture','native','same-legacy-label',80,100)`);
  const bind = db.prepare(`INSERT INTO local_v3_session_bindings VALUES (?,?,?,'executor',1,'executing','verified',100)`);
  sess.run("ledger-bound");
  bind.run(scope.session_id, scope.workstream_id, "ledger-bound");
  if (includeForeign) {
    ws.run("ws_other", "owner-b", "a".repeat(40));
    sess.run("ledger-other"); sess.run("ledger-unbound");
    bind.run("sess_other", "ws_other", "ledger-other");
  }
  return { db, file };
}

function rows(db: Db, table: "spend_events" | "spend_alerts" | "local_v3_budget_topups") {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
}

function spend(db: Db, key: string, cost: number | null, basis = "metered", at = 101, session = "ledger-bound") {
  return db.prepare(`INSERT OR IGNORE INTO spend_events (request_key, ts,session_id,workstream_id,harness,provider,model,query_source,
    input_tokens,output_tokens,cost_micros,pricing_basis,unpriced_reason) VALUES (?,?,?,'same-legacy-label','fixture','fixture',?,'main',2,3,?,?,?)`)
    .run(key, at, session, secret, cost, basis, cost === null ? "unknown_model" : null);
}

function event(db: Db, session: string, ts: number, span: string | null = null) {
  return Number(db.prepare(`INSERT INTO exec_events (ts,session_id,harness,workstream_id,span_id,kind,status,target,args_redacted,error_summary,file_hash_after)
    VALUES (?,?,'fixture','same-legacy-label',?,'file_edit','ok',?,?,?,?)`).run(ts, session, span, ...Array<string>(4).fill(secret)).lastInsertRowid);
}

test("trace is explicitly bound, limited to fixture time and epoch, and strips all raw payload columns", t => {
  const { db } = fixture(t, true);
  event(db, "ledger-bound", 99); event(db, "ledger-bound", 150);
  event(db, "ledger-unbound", 103); event(db, "ledger-other", 103);
  db.prepare(`INSERT INTO exec_spans(span_id,session_id,harness,workstream_id,started_at,ended_at,kind,status,summary)
    VALUES (?,'ledger-bound','fixture','same-legacy-label',100,110,'editing','done',?)`).run(secret, secret);
  const first = event(db, "ledger-bound", 103, secret);
  const second = event(db, "ledger-bound", 110, "old-span");
  const firstPage = readLocalV3Trace(db, scope, 110, 0, 1);
  assert.deepEqual(firstPage, { status: "available", next_after_event_id: first, events: [{
    event_id: first, ts: 103, kind: "file_edit", status: "ok", span: { started_at: 100, ended_at: 110, kind: "editing", status: "done" },
  }] });
  assert.deepEqual(readLocalV3Trace(db, scope, 110, first, 1), { status: "available", next_after_event_id: null,
    events: [{ event_id: second, ts: 110, kind: "file_edit", status: "ok", span: null }] });
  assert.equal(readLocalV3Trace(db, { ...scope, epoch: 2 }, 110).status, "missing_binding");
  assert.throws(() => readLocalV3Trace(db, { ...scope, owner_id: "owner-b" }, 110), /unavailable/);
  assert.throws(() => readLocalV3Trace(db, scope, 110, 0, 65), /integer/);
  db.prepare(`DELETE FROM exec_events WHERE event_id=?`).run(first);
  assert.deepEqual(readLocalV3Trace(db, scope, 110).events.map(row => row.event_id), [second]);
});

test("budget attribution separates unknown, measured, estimated and unpriced evidence; no quota conversion", t => {
  const { db } = fixture(t, true);
  const initial = readLocalV3Budget(db, scope, 100);
  assert.deepEqual(initial.spend, { metered_micros: null, estimated_micros: null, priced_micros: null, priced_requests: 0,
    unpriced_requests: 0, measured_input_tokens: null, measured_output_tokens: null, evidence_through: null, quality: "unknown" });
  spend(db, "prior", 1000, "metered", 99); spend(db, "future", 1000, "metered", 200);
  spend(db, "external", 1000, "metered", 103, "ledger-other"); spend(db, "unbound", 1000, "metered", 103, "ledger-unbound");
  spend(db, "bad-pricing", null, "unpriced", 105);
  const unknown = readLocalV3Budget(db, scope, 110).spend;
  assert.equal(unknown.priced_micros, null);
  assert.equal(unknown.unpriced_requests, 1);
  assert.equal(unknown.measured_input_tokens, 2);
  assert.equal(observeLocalV3Budget(db, scope, 110).opened.length, 0);
  spend(db, "metered", 0, "metered", 105); // an observed zero is distinct from missing
  spend(db, "estimated", 600, "estimated", 106);
  assert.equal(spend(db, "estimated", 900, "estimated", 109).changes, 0);
  const priced = readLocalV3Budget(db, scope, 110).spend;
  assert.deepEqual(priced, { metered_micros: 0, estimated_micros: 600, priced_micros: 600, priced_requests: 2,
    unpriced_requests: 1, measured_input_tokens: 6, measured_output_tokens: 9, evidence_through: 106, quality: "partial" });
  assert.equal(JSON.stringify(priced).includes(secret), false);
  assert.deepEqual(localV3QuotaReading("requests", 7, 10, 106), { kind: "subscription_quota", unit: "requests", used: 7, limit: 10, observed_at: 106 });
  assert.deepEqual(readLocalV3Budget(db, scope, 110).spend, priced);
});

test("metered scope requires evidence for every fixture binding and does not recover missing ledger rows", t => {
  const { db, file } = fixture(t);
  spend(db, "current", 500);
  assert.equal(readLocalV3Budget(db, scope, 110).spend.quality, "metered_only");
  db.prepare(`INSERT INTO local_v3_session_bindings VALUES ('sess_unbound',?,NULL,'orchestrator',1,'idle','unknown',100)`).run(scope.workstream_id);
  assert.equal(readLocalV3Budget(db, scope, 110).spend.quality, "partial");
  assert.equal(readLocalV3Budget(db, scope, 110).spend.evidence_through, null);
  // Simulate retention from a legacy connection with foreign keys disabled.
  const legacy = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  try { legacy.exec(`DELETE FROM sessions WHERE session_id='ledger-bound'`); } finally { legacy.close(); }
  assert.equal(readLocalV3Budget(db, scope, 110).spend.quality, "unknown");
  assert.equal(readLocalV3Trace(db, scope, 110).status, "missing_binding");
});

test("cumulative fixture meter isolates threads, skips regressive/repeated samples, and survives connection reopen", t => {
  const { db, file } = fixture(t);
  const thread = { ...scope, fixture_thread_id: "thr_owned", thread_started_at: 100 };
  const sample = { observed_at: 102, input_tokens: 4, output_tokens: 7, metered_micros: 100 };
  assert.equal(recordLocalV3CumulativeUsage(db, thread, sample).status, "recorded");
  assert.equal(recordLocalV3CumulativeUsage(db, thread, { ...sample, observed_at: 103 }).status, "repeat");
  assert.equal(recordLocalV3CumulativeUsage(db, thread, { ...sample, input_tokens: 3, metered_micros: 200 }).status, "regression");
  assert.equal(recordLocalV3CumulativeUsage(db, thread, { ...sample, observed_at: 104, output_tokens: 9, metered_micros: 650 }).status, "recorded");
  assert.equal(recordLocalV3CumulativeUsage(db, thread, { ...sample, observed_at: 103, input_tokens: 7, output_tokens: 11, metered_micros: 700 }).status, "regression");
  assert.throws(() => recordLocalV3CumulativeUsage(db, thread, { ...sample, metered_micros: null }), /anchor changed/);
  assert.throws(() => recordLocalV3CumulativeUsage(db, { ...thread, epoch: 2 }, sample), /binding unavailable/);
  assert.equal(recordLocalV3CumulativeUsage(db, { ...thread, fixture_thread_id: "thr_second" }, { ...sample, metered_micros: null }).status, "recorded");
  assert.equal(readLocalV3Budget(db, scope, 105).spend.metered_micros, 650);
  assert.equal(readLocalV3Budget(db, scope, 105).spend.unpriced_requests, 1);
  assert.equal(readLocalV3Budget(db, scope, 105).spend.measured_output_tokens, 16);
  assert.equal(rows(db, "spend_events"), 3);
  assert.equal(rows(db, "spend_alerts"), 0);
  const reopened = openDb(file);
  try {
    migrateLocalV3(reopened);
    assert.equal(recordLocalV3CumulativeUsage(reopened, thread, { ...sample, observed_at: 105, output_tokens: 9, metered_micros: 650 }).status, "repeat");
    assert.equal(rows(reopened, "spend_events"), 3);
  } finally { reopened.close(); }
});

test("a known zero persists as measured, and a session epoch change does not reset a surviving thread", t => {
  const { db } = fixture(t);
  const thread = { ...scope, fixture_thread_id: "thr_zero", thread_started_at: 100 };
  const zero = { observed_at: 100, input_tokens: 0, output_tokens: 0, metered_micros: 0 };
  assert.equal(recordLocalV3CumulativeUsage(db, thread, zero).status, "recorded");
  assert.equal(readLocalV3Budget(db, scope, 100).spend.measured_input_tokens, 0);
  db.prepare(`UPDATE local_v3_session_bindings SET epoch=2 WHERE session_id=?`).run(scope.session_id);
  assert.equal(recordLocalV3CumulativeUsage(db, { ...thread, epoch: 2 }, { ...zero, observed_at: 101 }).status, "repeat");
  assert.equal(recordLocalV3CumulativeUsage(db, { ...thread, epoch: 2 }, { ...zero, observed_at: 102, metered_micros: 9 }).status, "recorded");
  assert.equal(recordLocalV3CumulativeUsage(db, { ...thread, epoch: 2 }, { ...zero, observed_at: 103, metered_micros: 11 }).status, "recorded");
  assert.equal(readLocalV3Budget(db, scope, 103).spend.metered_micros, 11);
});

test("threshold episodes notify once, advance only for distinct priced rows, and grant resolves prior epoch", t => {
  const { db } = fixture(t);
  spend(db, "threshold", 800);
  const observed = observeLocalV3Budget(db, scope, 102);
  assert.deepEqual(observed.opened.map(a => a.kind), ["budget_50", "budget_80", "budget_soft"]);
  const episode = observed.opened[0];
  assert.equal(episode.occurrence_count, 1);
  assert.equal(spend(db, "threshold", 850, "metered", 103).changes, 0);
  spend(db, "unpriced-at-threshold", null, "unpriced", 103);
  assert.deepEqual(observeLocalV3Budget(db, scope, 104).episodes, observed.episodes);
  const ack = { action: "ack_alert", target_id: episode.episode_id, idempotency_key: "ack-1" };
  assert.equal(ackLocalV3Alert(db, operator, ack, 105).acknowledged_at, 105);
  assert.equal(ackLocalV3Alert(db, operator, ack, 107).acknowledged_at, 105);
  assert.throws(() => ackLocalV3Alert(db, { ...operator, owner_id: "owner-b" }, ack, 107), /unavailable/);
  spend(db, "new-priced", 200, "metered", 106);
  const next = observeLocalV3Budget(db, scope, 106);
  assert.deepEqual(next.opened.map(a => a.kind), ["budget_100"]);
  const updated = next.episodes.find(episode => episode.kind === "budget_50")!;
  assert.equal(updated.episode_id, episode.episode_id);
  assert.equal(updated.state, "acknowledged");
  assert.equal(updated.last_seen_at, 106);
  assert.equal(updated.occurrence_count, 2);
  assert.equal(observeLocalV3Budget(db, scope, 107).opened.length, 0);
  const receipt = grantLocalV3Budget(db, operator, topUp, 108);
  assert.deepEqual({ ...receipt }, { workstream_id: scope.workstream_id, from_epoch: 1, budget_epoch: 2,
    amount_micros: 800, previous_hard_micros: 1000, new_hard_micros: 1800, created_at: 108 });
  assert.deepEqual(grantLocalV3Budget(db, operator, topUp, 110), receipt);
  assert.throws(() => grantLocalV3Budget(db, operator, { ...topUp, amount_micros: 9 }, 110), /conflict/);
  assert.throws(() => grantLocalV3Budget(db, operator, { ...topUp, idempotency_key: "rival" }, 110), /stale/);
  const resolved = db.prepare(`SELECT state,resolved_at FROM local_v3_alert_episodes WHERE budget_epoch=1`).all();
  assert.equal(resolved.length, 4);
  assert.ok(resolved.every(row => row.state === "resolved" && row.resolved_at === 108));
  assert.throws(() => ackLocalV3Alert(db, operator, { ...ack, target_id: next.opened[0].episode_id }, 110), /unavailable/);
  const epochTwo = observeLocalV3Budget(db, scope, 110);
  assert.deepEqual(epochTwo.opened.map(a => a.kind), ["budget_50", "budget_soft"]);
  assert.ok(epochTwo.opened.every(a => !next.episodes.some(previous => a.episode_id === previous.episode_id)));
  assert.equal(rows(db, "spend_alerts"), 0);
  assert.equal(rows(db, "local_v3_budget_topups"), 1);
});

test("top-up is independent-operator-only, rolls back a failing epoch write, and survives two connections", t => {
  const { db, file } = fixture(t, true);
  assert.throws(() => grantLocalV3Budget(db, { kind: "model", owner_id: scope.owner_id } as never, topUp, 105), /operator/);
  assert.throws(() => grantLocalV3Budget(db, { ...operator, owner_id: "owner-b" }, topUp, 105), /unavailable/);
  assert.throws(() => grantLocalV3Budget(db, operator, { ...topUp, amount_micros: LOCAL_V3_LIMITS.maxMicros }, 105), /integer/);
  spend(db, "alert", 501);
  observeLocalV3Budget(db, scope, 105);
  db.exec(`CREATE TEMP TRIGGER fixture_fail BEFORE UPDATE ON local_v3_alert_episodes
    WHEN NEW.state='resolved' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;`);
  assert.throws(() => grantLocalV3Budget(db, operator, topUp, 106), /synthetic failure/);
  assert.equal(readLocalV3Budget(db, scope, 106).budget_epoch, 1);
  assert.equal(rows(db, "local_v3_budget_topups"), 0);
  db.exec(`DROP TRIGGER fixture_fail`);
  const rival = openDb(file);
  try {
    migrateLocalV3(rival);
    rival.exec(`PRAGMA busy_timeout=0`);
    db.exec(`BEGIN IMMEDIATE`);
    try {
      assert.throws(() => grantLocalV3Budget(rival, operator, topUp, 106), /locked/);
      assert.equal(rival.isTransaction, false);
    } finally { db.exec(`ROLLBACK`); }
    const receipt = grantLocalV3Budget(db, operator, topUp, 106);
    assert.deepEqual(grantLocalV3Budget(rival, operator, topUp, 107), receipt);
    assert.throws(() => grantLocalV3Budget(rival, operator, { ...topUp, idempotency_key: "concurrent" }, 107), /stale/);
    assert.equal(db.prepare(`SELECT policy_version FROM local_v3_workstreams WHERE workstream_id=?`).get(scope.workstream_id)?.policy_version, 2);
    const separate = grantLocalV3Budget(rival, { ...operator, owner_id: "owner-b" }, { ...topUp, target_id: "ws_other" }, 107);
    assert.notEqual(separate.workstream_id, receipt.workstream_id);
  } finally { rival.close(); }
});

test("fixture load with thousands of distinct requests and repeated polls opens only four episodes", t => {
  const { db } = fixture(t);
  db.exec(`BEGIN`);
  for (let i = 0; i < 2500; i++) spend(db, `req_${i}`, 1);
  db.exec(`COMMIT`);
  const result = observeLocalV3Budget(db, scope, 200);
  assert.equal(result.opened.length, 4);
  assert.equal(result.budget.spend.priced_micros, 2500);
  for (let i = 201; i < 233; i++) {
    const replay = observeLocalV3Budget(db, scope, i);
    assert.equal(replay.opened.length, 0);
    assert.deepEqual(replay.episodes, result.episodes);
  }
  assert.equal(rows(db, "spend_alerts"), 0);
});

test("offline scrub refuses decode and traversal overruns and emits no raw or digest material", () => {
  const encoder = new TextEncoder();
  const result = inspectLocalV3Scrub(encoder.encode(JSON.stringify({
    authorization: { nested: "synthetic-credential" }, label: "normal fixture", tool: secret,
  })), "json");
  assert.deepEqual(result, { status: "inspected", flagged_fields: 2 });
  assert.deepEqual(inspectLocalV3Scrub(encoder.encode(`\"${secret}\"`), "text"), { status: "inspected", flagged_fields: 1 });
  for (const bytes of [new Uint8Array(LOCAL_V3_SCRUB_BYTES + 1), new Uint8Array([0xc0, 0x80]), encoder.encode("{"),
    encoder.encode("[".repeat(25) + "0" + "]".repeat(25)), encoder.encode(JSON.stringify(Array(1025).fill(3))),
    encoder.encode('"\\ud800"')]) assert.deepEqual(inspectLocalV3Scrub(bytes, "json"), { status: "refused" });
});

test("out-of-domain spend rolls back an observation rather than clipping to a misleading amount", t => {
  const { db } = fixture(t);
  spend(db, "largest", LOCAL_V3_LIMITS.maxMicros);
  spend(db, "cannot-fit", 1);
  assert.throws(() => observeLocalV3Budget(db, scope, 105), /Invalid fixture evidence integer/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM local_v3_alert_episodes`).get()?.n, 0);
});
