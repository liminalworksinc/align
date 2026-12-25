#!/usr/bin/env node
// Disposable schema 36 -> 37 -> 38 -> 39 -> 40 -> 41 -> 42 -> 43, then the local default (46), with a WAL-aware backup before each step and a cold restore from each.
// No server, account, or hosted volume. Each step is the production migrate() under an explicit ALIGN_SCHEMA_MAX.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, extname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MIGRATIONS } from "../lib/v2/migrations/index.mts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LIB = new URL("../lib/", import.meta.url).href;
const SOURCE = 36;
const MID_37 = 37;
const MID_38 = 38;
const MID_39 = 39;
const MID_40 = 40; // the hosted ceiling (fly.toml)
const MID_41 = 41;
const MID_42 = 42;
const TARGET = 43;
const LATEST = 46; // the local default
const RELAY_TABLES = ["v3_relay_requests", "v3_relay_sessions", "v3_standing_rules", "v3_transfer_grants"];
const LIVE_TABLES = ["v3_approval_key_requests", "v3_approval_keys", "v3_delivery_grants", "v3_handoffs", "v3_person_rules",
  "v3_relay_accounts", "v3_relay_decisions", "v3_relay_seq"];
const M39_TABLES = ["v3_handoff_invites"];
// Tables intentionally rebuilt/altered by migrations 39 and 40 (all other v2_* tables remain byte-for-byte identical).
const M39_ALTERED_LEGACY = new Set(["v2_sessions", "v2_workspaces"]);
// Migration 41 only adds this table, and migration 42 only adds this trigger on v2_events, so they are left out when
// comparing everything older.
const M42_TRIGGER = "v2_events_attribution_guard";
const SINCE_39 = new Set([...M39_ALTERED_LEGACY, "v2_stamps", M42_TRIGGER, "v2_directives", "v2_agent_questions"]);
// Migration 43 rebuilds v2_directives and adds v2_agent_questions (test-questions.mjs checks that every row survives).
// Migration 44 drops the send windows and turns sharing choices off.
const M44_REMOVED = new Set(["v2_model_send_windows"]);
const M44_CLEARED = new Set(["v2_device_result_consent", "v2_device_excerpt_consent", "v2_devices"]);
// Migration 45 adds a column to the teams; every team stays, and none is archived.
const M45_ALTERED = "v2_pods";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(LIB)) {
      const url = new URL(specifier, context.parentURL);
      if (!extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { dbFile, defaultSchemaMax, migrate, openDb } = await import("../lib/v2/db.ts");
const { CANONICAL_HARNESSES, HARNESSES, SCHEMA_VERSION, STABLE_SCHEMA_VERSION, eventActor, normalizeHarness, purgeWorkspace } = await import("../lib/v2/core.mts");
const { pseudonymise } = await import("../lib/v2/retention-core.mts");
const { isV3LiveRelayOn } = await import("../lib/v2/v3-relay-policy.mts");
hook.deregister();

function query(db, sql) {
  return db.prepare(sql).all().map(row => ({ ...row }));
}
function schemaVersion(db) {
  return db.prepare("PRAGMA user_version").get().user_version;
}
function verifyDb(db, version) {
  assert.equal(schemaVersion(db), version);
  assert.deepEqual(query(db, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(query(db, "PRAGMA foreign_key_check"), []);
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
}
function legacySchema(db, exclude = new Set()) {
  return query(db, "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE tbl_name NOT GLOB 'v3_*' ORDER BY name")
    .filter(row => !exclude.has(row.tbl_name) && !exclude.has(row.name));
}
function schemaOf(db, tables) {
  return query(db, `SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE tbl_name IN (${tables.map(t => `'${t}'`).join(",")}) ORDER BY name`);
}
function relayTables(db) {
  return query(db, "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'v3_*' ORDER BY name").map(row => row.name);
}
function snapshot(db, exclude = new Set()) {
  return legacySchema(db, exclude).filter(row => row.type === "table").map(({ name }) => {
    assert.match(name, /^[A-Za-z0-9_]+$/);
    const rows = query(db, `SELECT * FROM "${name}"`).map(row => JSON.stringify(row)).sort();
    return [name, rows];
  });
}
function closeAppDb() {
  const opened = globalThis.__alignV2Db;
  if (!opened) return;
  opened.domain.close();
  opened.auth.close();
  delete globalThis.__alignV2Db;
}

function seed36(db) {
  const migrations = MIGRATIONS;
  assert.equal(migrations.length, SCHEMA_VERSION);
  // Schema 36 fixture bootstrap only. The actual 36->37, 37->38, and 38->39 steps use migrate(), not this extraction.
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA foreign_keys=OFF;
    CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT);
    CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);
    CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT);`);
  migrations.slice(0, SOURCE).forEach(sql => db.exec(sql));
  db.exec(`PRAGMA user_version=${SOURCE}; PRAGMA foreign_keys=ON; BEGIN;
    INSERT INTO ba_user VALUES ('owner','Fixture Owner','owner@example.test'), ('peer','Fixture Peer','peer@example.test');
    INSERT INTO ba_passkey VALUES ('passkey_fixture');
    INSERT INTO ba_session VALUES ('session_fixture','2001-01-02','2001-01-01');
    INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_upgrade','Fixture workspace','owner','2001-01-01');
    INSERT INTO v2_members(ws_id,user_id,role,created_at) VALUES ('ws_upgrade','owner','owner','2001-01-01'), ('ws_upgrade','peer','member','2001-01-01');
    INSERT INTO v2_pods(id,ws_id,name,created_at) VALUES ('team_fixture','ws_upgrade','Fixture team','2001-01-01');
    INSERT INTO v2_devices(id,user_id,name,public_key,created_at) VALUES ('device_fixture','owner','Fixture device','fixture-key','2001-01-01');
    INSERT INTO v2_device_grants VALUES ('device_fixture','ws_upgrade');
    INSERT INTO v2_device_result_consent VALUES ('device_fixture','2001-01-01');
    INSERT INTO v2_device_excerpt_consent VALUES ('device_fixture',0,3);
    INSERT INTO v2_data_restrictions VALUES ('ws_upgrade',4);
    INSERT INTO v2_model_check_blocks VALUES ('ws_upgrade');
    INSERT INTO v2_oauth_grants(id,ws_id,user_id,client_id,client_name,redirect_host,created_at,refresh_hash,refresh_exp,kid)
      VALUES ('oauth_fixture','ws_upgrade','peer','client_fixture','Fixture app','localhost','2001-01-01','fixture-hash',978393600000,'fixture-kid');
    INSERT INTO v2_spend_rollups(ws_id,goal_id,day,model,basis,requests,input,output,cache_read,cache_write_5m,cache_write_1h,cache_write_unsplit,est_list_usd_micros,unpriced_requests)
      VALUES ('ws_upgrade','','2001-01-01','fixture','unknown',1,10,20,0,0,0,0,125,0);
    INSERT INTO v2_audit(ws_id,actor_id,action,object_id,at) VALUES ('ws_upgrade','owner','fixture.audit','device_fixture','2001-01-01');
    INSERT INTO v2_coord_workstreams VALUES ('workstream_fixture','ws_upgrade','owner','device_fixture','repo_fixture','abc123','docs_typo');
    INSERT INTO v2_coord_grants VALUES ('coord_grant_fixture','workstream_fixture','oauth_fixture','peer',15,1,2,NULL);
    INSERT INTO v2_coord_tasks VALUES ('task_fixture','coord_grant_fixture','attempt_fixture','queued',1,2);
    INSERT INTO v2_coord_attempts VALUES ('attempt_fixture','task_fixture',1,NULL,'queued',1);
    INSERT INTO v2_coord_receipts(id,attempt_id,stage,recorded_at) VALUES ('receipt_fixture','attempt_fixture','queued',1);
    COMMIT;`);
}

async function restore(from, dir, version) {
  process.env.ALIGN_DATA_DIR = dir;
  const file = dbFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const saved = new DatabaseSync(from, { readOnly: true });
  try {
    verifyDb(saved, version);
    await backup(saved, file);
  } finally { saved.close(); }
  return file;
}

test("populated v36 upgrades 36 -> 37 -> 38 -> 39 -> 40 -> 41 -> 42: additive, repeatable, and recoverable from a backup taken before each step", async () => {
  assert.equal(SCHEMA_VERSION, LATEST);
  assert.deepEqual(HARNESSES, CANONICAL_HARNESSES);
  assert.equal(normalizeHarness("claude"), "claude-code");
  assert.equal(normalizeHarness("agy"), "antigravity");
  assert.equal(normalizeHarness("gemini"), "gemini-cli");
  assert.equal(normalizeHarness("cursor"), "cursor");
  assert.equal(normalizeHarness("opencode"), "opencode");
  assert.equal(normalizeHarness("unknown"), null);
  assert.equal(globalThis.__alignV2Db, undefined);
  const dir = mkdtempSync(join(ROOT, ".migration-test-"));
  const env = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, HOSTED: process.env.HOSTED, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY,
    ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX, ALIGN_TEST_IDP: process.env.ALIGN_TEST_IDP };
  const backup36 = join(dir, "schema36-backup.sqlite");
  const backup37 = join(dir, "schema37-backup.sqlite");
  const backup38 = join(dir, "schema38-backup.sqlite");
  process.env.ALIGN_DATA_DIR = join(dir, "original");
  process.env.HOSTED = "1";
  process.env.ALIGN_V3_RELAY = "";
  delete process.env.ALIGN_TEST_IDP;
  delete process.env.ALIGN_SCHEMA_MAX;
  try {
    // Truth table across hosted and local defaults, explicit overrides, and fail-closed typos.
    assert.equal(STABLE_SCHEMA_VERSION, SOURCE);
    assert.equal(defaultSchemaMax({ HOSTED: "1" }), SOURCE);
    assert.equal(defaultSchemaMax({}), LATEST);
    assert.equal(defaultSchemaMax({ HOSTED: "" }), LATEST);
    assert.equal(isV3LiveRelayOn({ HOSTED: "1" }), false);
    assert.equal(isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "1" }), true);
    assert.equal(isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "true" }), false);
    assert.equal(isV3LiveRelayOn({}), true);
    assert.equal(isV3LiveRelayOn({ ALIGN_V3_RELAY: "0" }), false);
    assert.equal(isV3LiveRelayOn({ ALIGN_V3_RELAY: "true" }), false);
    assert.equal(isV3LiveRelayOn(), false);
    const original = dbFile();
    mkdirSync(dirname(original), { recursive: true, mode: 0o700 });
    const seed = new DatabaseSync(original);
    let beforeAll, schemaAll, beforeUnchanged, schemaUnchanged;
    try {
      seed36(seed);
      verifyDb(seed, SOURCE);
      assert.deepEqual(relayTables(seed), []);
      beforeAll = snapshot(seed);
      schemaAll = legacySchema(seed);
      beforeUnchanged = snapshot(seed, SINCE_39);
      schemaUnchanged = legacySchema(seed, SINCE_39);
      // Do not copy the .sqlite file while its uncheckpointed transactions are in the WAL.
      await backup(seed, backup36);
    } finally { seed.close(); }

    let relaySchema37;
    /** Start under a ceiling and check the result: nothing older changed unexpectedly, and only the expected tables were added. */
    function verifyUpgrade(max, version = max) {
      if (max === undefined) delete process.env.ALIGN_SCHEMA_MAX;
      else process.env.ALIGN_SCHEMA_MAX = String(max);
      migrate();
      const db = openDb().domain;
      verifyDb(db, version);
      if (version < MID_39) {
        assert.deepEqual(legacySchema(db), schemaAll);
        assert.deepEqual(snapshot(db), beforeAll);
      } else {
        assert.deepEqual(legacySchema(db, SINCE_39), schemaUnchanged);
        assert.deepEqual(snapshot(db, SINCE_39), beforeUnchanged);
        assert.equal(query(db, "SELECT name FROM sqlite_schema WHERE name='v2_stamps'").length, version >= MID_41 ? 1 : 0);
        assert.equal(query(db, `SELECT name FROM sqlite_schema WHERE type='trigger' AND name='${M42_TRIGGER}'`).length, version >= MID_42 ? 1 : 0);
        assert.equal(db.prepare("SELECT members_may_send_handoff_invites FROM v2_workspaces WHERE id='ws_upgrade'").get().members_may_send_handoff_invites, version < MID_40 ? 1 : 0);
      }
      const expected = version >= MID_39
        ? [...RELAY_TABLES, ...LIVE_TABLES, ...M39_TABLES].sort()
        : version >= MID_38
          ? [...RELAY_TABLES, ...LIVE_TABLES].sort()
          : version >= MID_37
            ? RELAY_TABLES
            : [];
      assert.deepEqual(relayTables(db), expected);
      for (const table of expected) {
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, table === "v3_relay_seq" ? 1 : 0, table);
      }
      if (version === MID_37) relaySchema37 ??= schemaOf(db, RELAY_TABLES);
      if (version === MID_38) assert.deepEqual(schemaOf(db, RELAY_TABLES), relaySchema37, "migration 38 leaves the schema 37 tables as they were");
      assert.equal(isV3LiveRelayOn(), false, "migrating does not enable the relay");
      return db;
    }

    // Hosted default startup stays on the stable schema (36) with relay off.
    verifyUpgrade(undefined, SOURCE);
    closeAppDb();
    // Stepping 36 -> 37 -> 38 -> 39 -> 40 -> 41 -> 42 -> 43 under explicit ALIGN_SCHEMA_MAX keeps relay off when ALIGN_V3_RELAY is unset (hosted) or "0" (local).
    const at37 = verifyUpgrade(MID_37);
    await backup(at37, backup37);
    closeAppDb();
    verifyUpgrade(MID_37); // startup with schema 37 is a no-op and preserves all rows after reopen
    closeAppDb();
    // Local mode with explicit ALIGN_V3_RELAY=0 also keeps relay off while stepping 37 -> 38 -> 39 -> 40 -> 41 -> 42 -> 43.
    process.env.HOSTED = "";
    process.env.ALIGN_V3_RELAY = "0";
    const at38 = verifyUpgrade(MID_38);
    await backup(at38, backup38);
    closeAppDb();
    verifyUpgrade(MID_38); // startup with schema 38 is a no-op
    closeAppDb();
    // 38 -> 39 -> 40 -> 41 -> 42 -> 43.
    verifyUpgrade(MID_39);
    closeAppDb();
    verifyUpgrade(MID_39); // startup with schema 39 is a no-op
    closeAppDb();
    verifyUpgrade(MID_40);
    closeAppDb();
    verifyUpgrade(MID_40); // startup with schema 40 is a no-op
    closeAppDb();
    verifyUpgrade(MID_41);
    closeAppDb();
    verifyUpgrade(MID_41); // startup with schema 41 is a no-op
    closeAppDb();
    verifyUpgrade(MID_42);
    closeAppDb();
    verifyUpgrade(MID_42); // startup with schema 42 is a no-op
    closeAppDb();
    verifyUpgrade(TARGET);
    closeAppDb();
    verifyUpgrade(TARGET); // startup with schema 43 is a no-op
    closeAppDb();
    // A lower ceiling refuses the newer file and leaves it as it is.
    process.env.ALIGN_SCHEMA_MAX = String(MID_38);
    assert.throws(() => migrate(), /database was not downgraded/);
    assert.equal(globalThis.__alignV2Db, undefined);
    const untouched = new DatabaseSync(original, { readOnly: true });
    try { verifyDb(untouched, TARGET); } finally { untouched.close(); }

    // Restore the backup taken before 39: schema 38 again, runs at 38, and can step 38 -> 43 again.
    const restored38 = await restore(backup38, join(dir, "restored38"), MID_38);
    const cold38 = new DatabaseSync(restored38, { readOnly: true });
    try {
      verifyDb(cold38, MID_38);
      assert.deepEqual(relayTables(cold38), [...RELAY_TABLES, ...LIVE_TABLES].sort());
      assert.deepEqual(legacySchema(cold38), schemaAll);
      assert.deepEqual(snapshot(cold38), beforeAll);
    } finally { cold38.close(); }
    verifyUpgrade(MID_38);
    closeAppDb();
    verifyUpgrade(TARGET);
    closeAppDb();

    // Restore the backup taken before 38: schema 37 again, runs at 37, and can step 37 -> 38 -> 43 again.
    const restored37 = await restore(backup37, join(dir, "restored37"), MID_37);
    const cold37 = new DatabaseSync(restored37, { readOnly: true });
    try {
      verifyDb(cold37, MID_37);
      assert.deepEqual(relayTables(cold37), RELAY_TABLES);
      assert.deepEqual(legacySchema(cold37), schemaAll);
      assert.deepEqual(snapshot(cold37), beforeAll);
    } finally { cold37.close(); }
    verifyUpgrade(MID_37);
    closeAppDb();
    verifyUpgrade(MID_38);
    closeAppDb();
    verifyUpgrade(TARGET);
    closeAppDb();

    // Restore the backup taken before 37: schema 36 again; local mode default (ALIGN_SCHEMA_MAX and ALIGN_V3_RELAY unset) upgrades 36 -> 46 directly.
    // Migration 44 turns off every choice an agent could have made for a person, and keeps everything else.
    const restored36 = await restore(backup36, join(dir, "restored36"), SOURCE);
    const cold36 = new DatabaseSync(restored36, { readOnly: true });
    try {
      verifyDb(cold36, SOURCE);
      assert.deepEqual(relayTables(cold36), []);
      assert.deepEqual(legacySchema(cold36), schemaAll);
      assert.deepEqual(snapshot(cold36), beforeAll);
    } finally { cold36.close(); }
    const chosen = new DatabaseSync(restored36);
    try {
      chosen.exec(`UPDATE v2_device_excerpt_consent SET enabled = 1;
        UPDATE v2_devices SET legacy_work_signals = 1;
        INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,title,started_at,state,created_at,updated_at,work_signals)
          VALUES ('ws_upgrade','sess_chosen','owner','device_fixture','codex','repo1','A person''s words','2001-01-01','shared','2001-01-01','2001-01-01',1);`);
      assert.deepEqual(query(chosen, "SELECT count(*) AS n FROM v2_device_result_consent"), [{ n: 1 }]);
    } finally { chosen.close(); }
    process.env.HOSTED = "";
    delete process.env.ALIGN_V3_RELAY;
    delete process.env.ALIGN_SCHEMA_MAX;
    assert.equal(isV3LiveRelayOn(), true);
    migrate();
    const localDefaultDb = openDb().domain;
    verifyDb(localDefaultDb, LATEST);
    const tables = rows => rows.filter(row => row.type !== "trigger" && !M44_REMOVED.has(row.tbl_name) && row.tbl_name !== M45_ALTERED);
    assert.deepEqual(tables(legacySchema(localDefaultDb, new Set([...SINCE_39, "v2_transfer_grants"]))), tables(schemaUnchanged));
    assert.deepEqual(snapshot(localDefaultDb, new Set([...SINCE_39, ...M44_CLEARED, "v2_transfer_grants", M45_ALTERED])),
      beforeUnchanged.filter(([name]) => !M44_REMOVED.has(name) && !M44_CLEARED.has(name) && name !== M45_ALTERED));
    assert.deepEqual(query(localDefaultDb, "SELECT * FROM v2_pods"), [{ ...JSON.parse(beforeAll.find(([name]) => name === M45_ALTERED)[1][0]), archived_at: null }]);
    assert.deepEqual(query(localDefaultDb, "SELECT id, launch_policy_json FROM v2_workspaces"), [{ id: "ws_upgrade", launch_policy_json: null }]);
    assert.deepEqual(query(localDefaultDb, "SELECT name FROM sqlite_schema WHERE name GLOB 'v2_decision_dispatch_*' OR name = 'v2_model_send_windows'"), []);
    assert.deepEqual(query(localDefaultDb, "SELECT * FROM v2_device_result_consent"), []);
    assert.deepEqual(query(localDefaultDb, "SELECT enabled, revision FROM v2_device_excerpt_consent"), [{ enabled: 0, revision: 4 }]);
    assert.deepEqual(query(localDefaultDb, "SELECT DISTINCT legacy_work_signals FROM v2_devices"), [{ legacy_work_signals: 0 }]);
    assert.deepEqual(query(localDefaultDb, "SELECT session_key, state, work_signals, title FROM v2_sessions"), [{ session_key: "sess_chosen", state: "shared", work_signals: 0, title: null }]);
    assert.deepEqual(relayTables(localDefaultDb), [...RELAY_TABLES, ...LIVE_TABLES, ...M39_TABLES].sort());
  } finally {
    closeAppDb();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 39 normalizes legacy harnesses, preserves triggers and FKs, enforces multi-alg approval CHECKs, and cascades v3_handoff_invites", async () => {
  const dir = mkdtempSync(join(ROOT, ".migration-39-data-"));
  const env = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, HOSTED: process.env.HOSTED, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY,
    ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX };
  process.env.ALIGN_DATA_DIR = dir;
  process.env.HOSTED = "";
  process.env.ALIGN_V3_RELAY = "0";
  try {
    const file = dbFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const seed = new DatabaseSync(file);
    const P256_PUB = "A".repeat(88);
    const ED25519_PUB = `ed25519:${"B".repeat(44)}`;
    assert.equal(ED25519_PUB.length, 52);
    const KEY_ID_1 = "1".repeat(32);
    const KEY_ID_2 = "2".repeat(32);
    const DIGEST = "a".repeat(64);
    try {
      seed36(seed);
    } finally { seed.close(); }

    // Migrate to 38 and populate schema 38 rows before upgrading to 39.
    process.env.ALIGN_SCHEMA_MAX = String(MID_38);
    migrate();
    const db38 = openDb().domain;
    verifyDb(db38, MID_38);
    db38.exec(`BEGIN;
      INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_other','Other workspace','owner','2001-01-01');
      INSERT INTO v2_devices(id,user_id,name,public_key,created_at) VALUES ('device_peer','peer','Peer device','peer-key','2001-01-01');
      INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at,work_signals)
        VALUES ('ws_upgrade','sess_cc','owner','device_fixture','claude-code','repo1','2001-01-01','shared','2001-01-01','2001-01-01',1),
               ('ws_upgrade','sess_cx','owner','device_fixture','codex','repo1','2001-01-01','shared','2001-01-01','2001-01-01',NULL);
      INSERT INTO v2_epochs(ws_id,session_key,epoch_id,starts_at,cause,authority,created_at)
        VALUES ('ws_upgrade','sess_cc','ep_1','2001-01-01','manual','none','2001-01-01');
      INSERT INTO v2_session_excerpts(id,ws_id,session_key,shared_by,text,purpose,created_at,expires_at)
        VALUES ('exc_1','ws_upgrade','sess_cc','owner','hi','review','2001-01-01','2001-01-02');
      INSERT INTO v3_relay_sessions(id,ws_id,owner_id,device_id,harness,opted_in,epoch,last_seen_at,created_at)
        VALUES ('rs_claude','ws_upgrade','owner','device_fixture','claude',1,1,100,100),
               ('rs_agy','ws_upgrade','owner','device_fixture','agy',1,1,100,100),
               ('rs_codex','ws_upgrade','owner','device_fixture','codex',1,1,100,100);
      INSERT INTO v3_relay_requests(id,ws_id,sender_id,recipient_id,oauth_grant_id,target_session_id,target_epoch,kind,status,
          payload_digest,payload_bytes,idempotency_key,task_id,round,policy_revision,created_at,expires_at)
        VALUES ('rr_1','ws_upgrade','peer','owner','oauth_fixture','rs_agy',1,'message','pending_consent','${DIGEST}',10,'ik_1','tk_1',1,1,100,200);
      INSERT INTO v3_approval_keys(device_id,user_id,key_id,public_key,registered_at)
        VALUES ('device_fixture','owner','${KEY_ID_1}','${P256_PUB}',1000);
      INSERT INTO v3_approval_key_requests(id,code_hash,device_id,user_id,key_id,public_key,created_at,expires_at)
        VALUES ('akr_1','hash_1','device_fixture','owner','${KEY_ID_1}','${P256_PUB}',1000,2000);
      INSERT INTO v3_person_rules(id,ws_id,owner_id,peer_id,direction,actions,draft_branch,source,device_id,key_id,statement_sha256,decision_payload,decision_signature,created_at)
        VALUES ('pr_dev','ws_upgrade','owner','peer','receive','["review"]',0,'device','device_fixture','${KEY_ID_1}','${DIGEST}','{}','sig',1000);
      INSERT INTO v3_person_rules(id,ws_id,owner_id,peer_id,direction,actions,draft_branch,source,created_at)
        VALUES ('pr_web','ws_upgrade','owner','peer','send','["review"]',0,'browser',1000);
      INSERT INTO v3_relay_decisions(key_id,challenge_id,user_id,used_for,used_at)
        VALUES ('${KEY_ID_1}','ch_1','owner','rule:pr_dev',1000);
      INSERT INTO v2_invites(id,ws_id,token_hash,email,role,created_by,created_at,expires_at)
        VALUES ('inv_1','ws_upgrade','tok_1','bob@example.test','member','owner','2001-01-01','2001-01-04'),
               ('inv_other','ws_other','tok_2','carol@example.test','member','owner','2001-01-01','2001-01-04');
      COMMIT;`);
    closeAppDb();

    // Upgrade 38 -> 39 via production migrate().
    process.env.ALIGN_SCHEMA_MAX = String(MID_39);
    migrate();
    const db = openDb().domain;
    verifyDb(db, MID_39);

    // 1. v2_sessions rows, indexes, dispatch triggers, 6 harnesses, and capability columns.
    const existingSessions = query(db, "SELECT session_key, harness, enforcement_tier, metering_fidelity, bypasses_pre_tool_json FROM v2_sessions ORDER BY session_key");
    assert.deepEqual(existingSessions, [
      { session_key: "sess_cc", harness: "claude-code", enforcement_tier: null, metering_fidelity: null, bypasses_pre_tool_json: null },
      { session_key: "sess_cx", harness: "codex", enforcement_tier: null, metering_fidelity: null, bypasses_pre_tool_json: null },
    ]);
    const sessionTriggers = query(db, "SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='v2_sessions' ORDER BY name").map(r => r.name);
    assert.deepEqual(sessionTriggers, ["v2_decision_dispatch_21", "v2_decision_dispatch_22", "v2_decision_dispatch_23"]);
    const sessionIndexes = query(db, "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='v2_sessions' AND sql IS NOT NULL ORDER BY name").map(r => r.name);
    assert.deepEqual(sessionIndexes, ["v2_sessions_device", "v2_sessions_user"]);
    // Confirm dispatch trigger on v2_sessions still enforces active dispatch windows.
    db.prepare("INSERT INTO v2_model_send_windows(ws_id,capability,until_ms,revision) VALUES ('ws_upgrade','excerpt',999999,'rev1')").run();
    assert.throws(() => db.prepare("DELETE FROM v2_sessions WHERE ws_id='ws_upgrade' AND session_key='sess_cx'").run(), /decision dispatch active/);
    db.prepare("DELETE FROM v2_model_send_windows WHERE ws_id='ws_upgrade' AND capability='excerpt'").run();
    // All 6 canonical harnesses + capability columns accepted; invalid values rejected.
    for (const h of CANONICAL_HARNESSES) {
      db.prepare(`INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at,enforcement_tier,metering_fidelity,bypasses_pre_tool_json)
        VALUES ('ws_upgrade',?,'owner','device_fixture',?,'repo1','2001-01-01','shared','2001-01-01','2001-01-01','hard_fail_closed','exact_tokens','[]')`)
        .run(`sess_h_${h}`, h);
    }
    assert.throws(() => db.prepare(`INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at)
      VALUES ('ws_upgrade','sess_bad_h','owner','device_fixture','claude','repo1','2001-01-01','shared','2001-01-01','2001-01-01')`).run(), /CHECK/);
    assert.throws(() => db.prepare(`INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at,enforcement_tier)
      VALUES ('ws_upgrade','sess_bad_t','owner','device_fixture','cursor','repo1','2001-01-01','shared','2001-01-01','2001-01-01','bogus')`).run(), /CHECK/);
    assert.throws(() => db.prepare(`INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at,metering_fidelity)
      VALUES ('ws_upgrade','sess_bad_m','owner','device_fixture','cursor','repo1','2001-01-01','shared','2001-01-01','2001-01-01','bogus')`).run(), /CHECK/);

    // 2. Legacy v3_relay_sessions harnesses normalized ('claude' -> 'claude-code', 'agy' -> 'antigravity').
    const relaySessions = query(db, "SELECT id, harness FROM v3_relay_sessions ORDER BY id");
    assert.deepEqual(relaySessions, [
      { id: "rs_agy", harness: "antigravity" },
      { id: "rs_claude", harness: "claude-code" },
      { id: "rs_codex", harness: "codex" },
    ]);
    assert.throws(() => db.prepare(`INSERT INTO v3_relay_sessions(id,ws_id,owner_id,device_id,harness,opted_in,epoch,last_seen_at,created_at)
      VALUES ('rs_bad','ws_upgrade','owner','device_peer','agy',1,1,100,100)`).run(), /CHECK/);
    db.prepare(`INSERT INTO v3_relay_sessions(id,ws_id,owner_id,device_id,harness,opted_in,epoch,last_seen_at,created_at)
      VALUES ('rs_cur','ws_upgrade','peer','device_peer','cursor',1,1,100,100),
             ('rs_gem','ws_upgrade','peer','device_peer','gemini-cli',1,1,100,100),
             ('rs_oc','ws_upgrade','peer','device_peer','opencode',1,1,100,100)`).run();

    // 3. Multi-algorithm non-conflated approval keys & backfilled assurance.
    const existingKey = db.prepare("SELECT device_id, key_alg, assurance FROM v3_approval_keys WHERE device_id='device_fixture'").get();
    assert.deepEqual({ ...existingKey }, { device_id: "device_fixture", key_alg: "ecdsa-p256", assurance: "touch-id" });
    const existingReq = db.prepare("SELECT id, key_alg, assurance FROM v3_approval_key_requests WHERE id='akr_1'").get();
    assert.deepEqual({ ...existingReq }, { id: "akr_1", key_alg: "ecdsa-p256", assurance: "touch-id" });
    assert.equal(db.prepare("SELECT approval_assurance FROM v3_person_rules WHERE id='pr_dev'").get().approval_assurance, "touch-id");
    assert.equal(db.prepare("SELECT approval_assurance FROM v3_person_rules WHERE id='pr_web'").get().approval_assurance, null);
    assert.equal(db.prepare("SELECT approval_assurance FROM v3_relay_decisions WHERE challenge_id='ch_1'").get().approval_assurance, "touch-id");
    // Valid ed25519 software-key accepted.
    db.prepare("INSERT INTO v3_approval_keys(device_id,user_id,key_id,public_key,key_alg,assurance,registered_at) VALUES ('device_peer','peer',?,?,'ed25519','software-key',2000)")
      .run(KEY_ID_2, ED25519_PUB);
    db.prepare("INSERT INTO v3_approval_key_requests(id,code_hash,device_id,user_id,key_id,public_key,key_alg,assurance,created_at,expires_at) VALUES ('akr_ed','hash_ed','device_peer','peer',?,?,'ed25519','software-key',2000,3000)")
      .run(KEY_ID_2, ED25519_PUB);
    // ed25519 claiming touch-id MUST be rejected by SQLite CHECK on both tables.
    assert.throws(() => db.prepare("UPDATE v3_approval_keys SET assurance='touch-id' WHERE device_id='device_peer'").run(), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO v3_approval_key_requests(id,code_hash,device_id,user_id,key_id,public_key,key_alg,assurance,created_at,expires_at) VALUES ('akr_forged','hash_f','device_peer','peer',?,?,'ed25519','touch-id',2000,3000)")
      .run(KEY_ID_2, ED25519_PUB), /CHECK/);
    // Key shape mismatch rejected.
    assert.throws(() => db.prepare("INSERT INTO v3_approval_key_requests(id,code_hash,device_id,user_id,key_id,public_key,key_alg,assurance,created_at,expires_at) VALUES ('akr_bad_len','hash_bl','device_peer','peer',?,?,'ed25519','software-key',2000,3000)")
      .run(KEY_ID_2, P256_PUB), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO v3_approval_key_requests(id,code_hash,device_id,user_id,key_id,public_key,key_alg,assurance,created_at,expires_at) VALUES ('akr_bad_p256','hash_bp','device_peer','peer',?,?,'ecdsa-p256','touch-id',2000,3000)")
      .run(KEY_ID_2, ED25519_PUB), /CHECK/);

    // 4. Zero-bytes-at-rest v3_handoff_invites + workspace policy + FK cascades.
    assert.equal(db.prepare("SELECT members_may_send_handoff_invites FROM v2_workspaces WHERE id='ws_upgrade'").get().members_may_send_handoff_invites, 1);
    db.prepare("UPDATE v2_workspaces SET members_may_send_handoff_invites = 0 WHERE id='ws_upgrade'").run();
    assert.throws(() => db.prepare("UPDATE v2_workspaces SET members_may_send_handoff_invites = 2 WHERE id='ws_upgrade'").run(), /CHECK/);
    // Cross-workspace invite reference rejected by composite FK.
    assert.throws(() => db.prepare(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES ('hi_cross','inv_other','ws_upgrade','owner','device_fixture','corr_cross','review','test',?,100,2000,1000)`).run(DIGEST), /FOREIGN KEY/);
    // Invalid action rejected.
    assert.throws(() => db.prepare(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES ('hi_bad_act','inv_1','ws_upgrade','owner','device_fixture','corr_bad','plan','test',?,100,2000,1000)`).run(DIGEST), /CHECK/);
    // Valid handoff invite inserted, then cascaded on v2_invites delete.
    db.prepare(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES ('hi_1','inv_1','ws_upgrade','owner','device_fixture','corr_1','change','add rate limit',?,4096,2000,1000)`).run(DIGEST);
    assert.equal(db.prepare("SELECT count(*) AS n FROM v3_handoff_invites WHERE id='hi_1'").get().n, 1);
    db.prepare("DELETE FROM v2_invites WHERE id='inv_1'").run();
    assert.equal(db.prepare("SELECT count(*) AS n FROM v3_handoff_invites WHERE id='hi_1'").get().n, 0);
    // Workspace delete also cascades v3_handoff_invites cleanly.
    db.prepare(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES ('hi_other','inv_other','ws_other','owner','device_fixture','corr_2','review','check diff',?,512,2000,1000)`).run(DIGEST);
    db.prepare("DELETE FROM v2_workspaces WHERE id='ws_other'").run();
    assert.equal(db.prepare("SELECT count(*) AS n FROM v3_handoff_invites WHERE id='hi_other'").get().n, 0);

    verifyDb(db, MID_39);
  } finally {
    closeAppDb();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 40 makes inviting outsiders an owner's choice in every workspace, and changes nothing else", () => {
  const db = new DatabaseSync(":memory:");
  try {
    seed36(db);
    for (const sql of MIGRATIONS.slice(SOURCE, MID_39)) db.exec(sql);
    db.exec("INSERT INTO v2_workspaces(id,name,created_by,created_at,members_may_send_handoff_invites) VALUES ('ws_off','Off','owner','2001-01-01',0)");
    const setting = () => query(db, "SELECT id, members_may_send_handoff_invites AS on_ FROM v2_workspaces ORDER BY id");
    const rest = () => query(db, "SELECT * FROM v2_workspaces ORDER BY id").map((r) => ({ ...r, members_may_send_handoff_invites: null }));
    assert.deepEqual(setting(), [{ id: "ws_off", on_: 0 }, { id: "ws_upgrade", on_: 1 }]);
    const before = rest();
    db.exec(MIGRATIONS[MID_40 - 1]);
    assert.deepEqual(setting(), [{ id: "ws_off", on_: 0 }, { id: "ws_upgrade", on_: 0 }]);
    assert.deepEqual(rest(), before);
    db.exec("INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_new','New','owner','2001-01-01')");
    assert.equal(setting().find((w) => w.id === "ws_new").on_, 0);
    assert.throws(() => db.exec("UPDATE v2_workspaces SET members_may_send_handoff_invites = 2"), /CHECK/);
    assert.deepEqual(query(db, "PRAGMA foreign_key_check"), []);
  } finally { db.close(); }
});

test("a schema 40 database with sessions and events upgrades to 42 with every row kept, and backups taken at 40 and 41 restore and upgrade again", async () => {
  const dir = mkdtempSync(join(ROOT, ".migration-42-data-"));
  const env = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, HOSTED: process.env.HOSTED, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY,
    ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX };
  process.env.ALIGN_DATA_DIR = join(dir, "original");
  process.env.HOSTED = "1";
  process.env.ALIGN_V3_RELAY = "0";
  const backup40 = join(dir, "schema40-backup.sqlite");
  const backup41 = join(dir, "schema41-backup.sqlite");
  const start = (max) => {
    process.env.ALIGN_SCHEMA_MAX = String(max);
    migrate();
    const db = openDb().domain;
    verifyDb(db, max);
    return db;
  };
  const NEWER = new Set(["v2_stamps", M42_TRIGGER]);
  const SHA = "a".repeat(40);
  const stamps = (db) => query(db, "SELECT session_key, commit_sha, goal_version, patch_key FROM v2_stamps");
  const kept = [{ session_key: "sess_1", commit_sha: SHA, goal_version: 2, patch_key: "keyed" }];
  try {
    const file = dbFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const seed = new DatabaseSync(file);
    try { seed36(seed); } finally { seed.close(); }
    const at40 = start(MID_40);
    // Events of every shape an older server left: with and without a person or a workspace, and of a purged workspace.
    at40.exec(`BEGIN;
      INSERT INTO v2_goals(id,ws_id,version,title,measures_json,anchors_json,status,owner_id,visibility,level,created_at,updated_at)
        VALUES ('g_1','ws_upgrade',2,'Fixture goal','[]','[]','active','owner','workspace','team','2001-01-01','2001-01-01');
      INSERT INTO v2_goal_versions(ws_id,goal_id,version,title,measures_json,anchors_json,status,content_hash,created_by,created_at)
        VALUES ('ws_upgrade','g_1',1,'Fixture goal','[]','[]','active','h1','owner','2001-01-01'), ('ws_upgrade','g_1',2,'Fixture goal','[]','[]','active','h2','owner','2001-01-01');
      INSERT INTO v2_sessions(ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at)
        VALUES ('ws_upgrade','sess_1','owner','device_fixture','claude-code','repo1','2001-01-01','shared','2001-01-01','2001-01-01');
      INSERT INTO v2_epochs(ws_id,session_key,epoch_id,goal_id,goal_version_at_start,starts_at,cause,authority,created_at)
        VALUES ('ws_upgrade','sess_1','ep_1','g_1',1,'2001-01-01','manual','own','2001-01-01');
      INSERT INTO v2_events(name,ws_id,actor,at) VALUES ('fixture_event','ws_upgrade','actor_a','2001-01-01'), ('fixture_event','ws_upgrade',NULL,'2001-01-01'),
        ('fixture_event',NULL,'actor_a','2001-01-01'), ('fixture_event',NULL,NULL,'2001-01-01'), ('fixture_event','wsx_${"a".repeat(24)}','actor_b','2001-01-01'),
        ('fixture_event','ws_already_gone','actor_b','2001-01-01');
      COMMIT;`);
    const rows40 = snapshot(at40);
    const schema40 = legacySchema(at40);
    assert.equal(rows40.find(([name]) => name === "v2_events")[1].length, 6);
    const same = (db) => {
      assert.deepEqual(snapshot(db, NEWER), rows40);
      assert.deepEqual(legacySchema(db, NEWER), schema40);
    };
    await backup(at40, backup40);
    closeAppDb();

    const at41 = start(MID_41);
    same(at41);
    assert.deepEqual(stamps(at41), []);
    at41.prepare("INSERT INTO v2_stamps(ws_id,session_key,commit_sha,epoch_id,goal_id,goal_version,patch_key,at,received_at) VALUES ('ws_upgrade','sess_1',?,'ep_1','g_1',2,'keyed','2001-01-01','2001-01-01')").run(SHA);
    await backup(at41, backup41);
    closeAppDb();

    const at42 = start(MID_42);
    same(at42);
    assert.deepEqual(stamps(at42), kept);
    // Rows from before the guard are under it too, and can still be forgotten.
    assert.throws(() => at42.exec("UPDATE v2_events SET actor = 'actor_z' WHERE actor = 'actor_b'"), /attribution is immutable/);
    assert.equal(Number(at42.prepare("UPDATE v2_events SET actor = NULL WHERE actor = 'actor_b'").run().changes), 2);
    closeAppDb();

    // A build or a ceiling that stops at 40 refuses the newer file and leaves it alone.
    process.env.ALIGN_SCHEMA_MAX = String(MID_40);
    // The error names the setting that every start needs once the schema step was taken, also with the setting left out.
    const missing = "Align database schema 42 is not supported by this startup (maximum 40); database was not downgraded. Set ALIGN_SCHEMA_MAX=42. Every start needs it from now on";
    assert.throws(() => migrate(), { message: missing });
    const hosted = process.env.HOSTED;
    process.env.HOSTED = "1";
    delete process.env.ALIGN_SCHEMA_MAX;
    assert.throws(() => migrate(), { message: missing.replace("maximum 40", `maximum ${STABLE_SCHEMA_VERSION}`) });
    if (hosted === undefined) delete process.env.HOSTED; else process.env.HOSTED = hosted;
    // Data from a newer build: no setting of this one helps, so it names none.
    const newer = new DatabaseSync(file);
    newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    process.env.ALIGN_SCHEMA_MAX = String(SCHEMA_VERSION);
    assert.throws(() => migrate(), { message: `Align database schema ${SCHEMA_VERSION + 1} is not supported by this startup (maximum ${SCHEMA_VERSION}); database was not downgraded. This build knows schemas up to ${SCHEMA_VERSION}. Start the build that wrote the data` });
    const put = new DatabaseSync(file);
    put.exec("PRAGMA user_version = 42");
    put.close();
    const untouched = new DatabaseSync(file, { readOnly: true });
    try { verifyDb(untouched, MID_42); } finally { untouched.close(); }

    await restore(backup40, join(dir, "restored40"), MID_40);
    same(start(MID_40));
    closeAppDb();
    const again = start(MID_42); // 40 -> 42 in one start
    same(again);
    assert.deepEqual(stamps(again), []);
    closeAppDb();
    await restore(backup41, join(dir, "restored41"), MID_41);
    const from41 = start(MID_42);
    same(from41);
    assert.deepEqual(stamps(from41), kept);
    // Deleting the session's shared history takes its stamp.
    from41.exec("DELETE FROM v2_sessions WHERE session_key = 'sess_1'");
    assert.deepEqual(stamps(from41), []);
    verifyDb(from41, MID_42);
  } finally {
    closeAppDb();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 42: an event keeps its workspace and actor, except when the server forgets a person or purges a workspace", () => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    run: (q, ...p) => Number(db.prepare(q).run(...p).changes),
    get: (q, ...p) => db.prepare(q).get(...p),
    all: (q, ...p) => db.prepare(q).all(...p),
  };
  const refused = /v2_events attribution is immutable/;
  const SECRET = "attribution-guard-test-data";
  try {
    seed36(db);
    for (const step of MIGRATIONS.slice(SOURCE, MID_41)) db.exec(step);
    db.exec("INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_other','Other','owner','2001-01-01')");
    const add = (ws, actor) => Number(db.prepare("INSERT INTO v2_events(name,ws_id,actor,at) VALUES ('fixture_event',?,?,'2001-01-01')").run(ws, actor).lastInsertRowid);
    // Before migration 42 nothing stops a rewrite.
    const early = add("ws_upgrade", "actor_a");
    db.prepare("UPDATE v2_events SET actor = 'actor_b' WHERE id = ?").run(early);
    db.exec(MIGRATIONS[MID_42 - 1]);

    const one = add("ws_upgrade", "actor_a");
    const event = (id) => ({ ...db.prepare("SELECT ws_id, actor, name FROM v2_events WHERE id = ?").get(id) });
    // A new actor, or moving an event to another real workspace, a missing one, or no workspace, is refused.
    assert.throws(() => db.prepare("UPDATE v2_events SET actor = 'actor_b' WHERE id = ?").run(one), refused);
    assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = 'ws_other' WHERE id = ?").run(one), refused);
    assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = 'ws_missing' WHERE id = ?").run(one), refused);
    assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = NULL WHERE id = ?").run(one), refused);
    // A wsx_ id must be 24 lowercase base32 characters and name no workspace.
    for (const bad of ["wsx_" + "a".repeat(23), "wsx_" + "a".repeat(25), "wsx_" + "A".repeat(24), "wsx_" + "1".repeat(24), "wsy_" + "a".repeat(24)]) {
      assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = ? WHERE id = ?").run(bad, one), refused, bad);
    }
    db.exec(`INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('wsx_${"b".repeat(24)}','Taken','owner','2001-01-01')`);
    assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = ? WHERE id = ?").run("wsx_" + "b".repeat(24), one), refused);
    // A refused statement changes nothing, even in rows the guard allows.
    const two = add("ws_upgrade", "actor_c");
    assert.throws(() => db.exec("UPDATE v2_events SET actor = 'actor_z' WHERE ws_id = 'ws_upgrade'"), refused);
    assert.deepEqual([event(one).actor, event(two).actor], ["actor_a", "actor_c"]);
    // An update that leaves attribution as it is passes; the other columns stay under migration 10's append-only guard.
    assert.equal(sql.run("UPDATE v2_events SET actor = actor, ws_id = ws_id WHERE id = ?", one), 1);
    assert.throws(() => db.prepare("UPDATE v2_events SET name = 'renamed' WHERE id = ?").run(one), /v2_events is append-only/);

    // Forgetting a person (lib/v2/retention-core.mts) clears the actor of their events in that workspace.
    const personal = add("ws_upgrade", eventActor(SECRET, "peer"));
    db.exec("INSERT INTO v2_former_members (ws_id, user_id, n, removed_at) VALUES ('ws_upgrade', 'peer', 1, '2001-01-02')");
    db.exec("DELETE FROM v2_members WHERE ws_id = 'ws_upgrade' AND user_id = 'peer'");
    pseudonymise(sql, "ws_upgrade", "peer", "2001-01-03", SECRET);
    assert.equal(event(personal).actor, null);
    // Once cleared, an actor can't be put back.
    assert.throws(() => db.prepare("UPDATE v2_events SET actor = 'actor_a' WHERE id = ?").run(personal), refused);

    // Purging a workspace (lib/v2/core.mts) keeps its events under one fresh wsx_ id, which then can't move again.
    assert.equal(purgeWorkspace(sql, "ws_upgrade"), true);
    const moved = [...new Set([one, two, personal].map((id) => event(id).ws_id))];
    assert.equal(moved.length, 1);
    assert.match(moved[0], /^wsx_[a-z2-7]{24}$/);
    assert.equal(event(one).actor, "actor_a");
    assert.throws(() => db.prepare("UPDATE v2_events SET ws_id = ? WHERE id = ?").run("wsx_" + "c".repeat(24), one), refused);
    assert.deepEqual(query(db, "PRAGMA foreign_key_check"), []);
  } finally { db.close(); }
});
