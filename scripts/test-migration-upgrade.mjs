#!/usr/bin/env node
// Disposable schema 36 → 37 → 38, with a WAL-aware backup before each step and a cold restore from each. No server,
// account, or hosted volume. Each step is the production migrate() under an explicit ALIGN_SCHEMA_MAX.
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
const MID = 37;
const TARGET = 38;
const RELAY_TABLES = ["v3_relay_requests", "v3_relay_sessions", "v3_standing_rules", "v3_transfer_grants"];
const LIVE_TABLES = ["v3_approval_key_requests", "v3_approval_keys", "v3_delivery_grants", "v3_handoffs", "v3_person_rules",
  "v3_relay_accounts", "v3_relay_decisions", "v3_relay_seq"];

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
const { SCHEMA_VERSION, STABLE_SCHEMA_VERSION } = await import("../lib/v2/core.mts");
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
function legacySchema(db) {
  return query(db, "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE tbl_name NOT GLOB 'v3_*' ORDER BY name");
}
function schemaOf(db, tables) {
  return query(db, `SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE tbl_name IN (${tables.map(t => `'${t}'`).join(",")}) ORDER BY name`);
}
function relayTables(db) {
  return query(db, "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'v3_*' ORDER BY name").map(row => row.name);
}
function snapshot(db) {
  return legacySchema(db).filter(row => row.type === "table").map(({ name }) => {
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
  // Schema 36 fixture bootstrap only. The actual 36→37 and 37→38 steps use migrate(), not this extraction.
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

test("populated v36 upgrades to 37 and then 38: additive, repeatable, and recoverable from a backup taken before each step", async () => {
  assert.equal(SCHEMA_VERSION, TARGET);
  assert.equal(globalThis.__alignV2Db, undefined);
  const dir = mkdtempSync(join(ROOT, ".migration-test-"));
  const env = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, HOSTED: process.env.HOSTED, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY,
    ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX, ALIGN_TEST_IDP: process.env.ALIGN_TEST_IDP };
  const backup36 = join(dir, "schema36-backup.sqlite");
  const backup37 = join(dir, "schema37-backup.sqlite");
  process.env.ALIGN_DATA_DIR = join(dir, "original");
  process.env.HOSTED = "1";
  process.env.ALIGN_V3_RELAY = "";
  delete process.env.ALIGN_TEST_IDP;
  delete process.env.ALIGN_SCHEMA_MAX;
  try {
    // Truth table across hosted and local defaults, explicit overrides, and fail-closed typos.
    assert.equal(STABLE_SCHEMA_VERSION, SOURCE);
    assert.equal(defaultSchemaMax({ HOSTED: "1" }), SOURCE);
    assert.equal(defaultSchemaMax({}), TARGET);
    assert.equal(defaultSchemaMax({ HOSTED: "" }), TARGET);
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
    let before, schema;
    try {
      seed36(seed);
      verifyDb(seed, SOURCE);
      assert.deepEqual(relayTables(seed), []);
      before = snapshot(seed);
      schema = legacySchema(seed);
      // Do not copy the .sqlite file while its uncheckpointed transactions are in the WAL.
      await backup(seed, backup36);
    } finally { seed.close(); }

    let relaySchema;
    /** Start under a ceiling and check the result: nothing older changed, and only the expected tables were added. */
    function verifyUpgrade(max, version = max) {
      if (max === undefined) delete process.env.ALIGN_SCHEMA_MAX;
      else process.env.ALIGN_SCHEMA_MAX = String(max);
      migrate();
      const db = openDb().domain;
      verifyDb(db, version);
      assert.deepEqual(legacySchema(db), schema);
      assert.deepEqual(snapshot(db), before);
      const expected = version >= TARGET ? [...RELAY_TABLES, ...LIVE_TABLES].sort() : version >= MID ? RELAY_TABLES : [];
      assert.deepEqual(relayTables(db), expected);
      for (const table of expected) {
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, table === "v3_relay_seq" ? 1 : 0, table);
      }
      if (version === MID) relaySchema ??= schemaOf(db, RELAY_TABLES);
      if (version >= TARGET) assert.deepEqual(schemaOf(db, RELAY_TABLES), relaySchema, "migration 38 leaves the schema 37 tables as they were");
      assert.equal(isV3LiveRelayOn(), false, "migrating does not enable the relay");
      return db;
    }

    // Hosted default startup stays on the stable schema (36) with relay off.
    verifyUpgrade(undefined, SOURCE);
    closeAppDb();
    // Stepping 36 -> 37 -> 38 under explicit ALIGN_SCHEMA_MAX keeps relay off when ALIGN_V3_RELAY is unset (hosted) or "0" (local).
    const at37 = verifyUpgrade(MID);
    await backup(at37, backup37);
    closeAppDb();
    verifyUpgrade(MID); // startup with schema 37 is a no-op and preserves all rows after reopen
    closeAppDb();
    // Local mode with explicit ALIGN_V3_RELAY=0 also keeps relay off while stepping to 38.
    process.env.HOSTED = "";
    process.env.ALIGN_V3_RELAY = "0";
    // 37 → 38.
    verifyUpgrade(TARGET);
    closeAppDb();
    verifyUpgrade(TARGET); // and so is startup with schema 38
    closeAppDb();
    // A lower ceiling refuses the newer file and leaves it as it is.
    process.env.ALIGN_SCHEMA_MAX = String(MID);
    assert.throws(() => migrate(), /database was not downgraded/);
    assert.equal(globalThis.__alignV2Db, undefined);
    const untouched = new DatabaseSync(original, { readOnly: true });
    try { verifyDb(untouched, TARGET); } finally { untouched.close(); }

    // Restore the backup taken before 38: the file is schema 37 again, runs at 37, and can take the step again.
    const restored37 = await restore(backup37, join(dir, "restored37"), MID);
    const cold37 = new DatabaseSync(restored37, { readOnly: true });
    try {
      verifyDb(cold37, MID);
      assert.deepEqual(relayTables(cold37), RELAY_TABLES);
      assert.deepEqual(legacySchema(cold37), schema);
      assert.deepEqual(snapshot(cold37), before);
    } finally { cold37.close(); }
    verifyUpgrade(MID);
    closeAppDb();
    verifyUpgrade(TARGET);
    closeAppDb();

    // Restore the backup taken before 37: schema 36 again; local mode default (ALIGN_SCHEMA_MAX and ALIGN_V3_RELAY unset) upgrades 36 -> 38 directly.
    const restored36 = await restore(backup36, join(dir, "restored36"), SOURCE);
    const cold36 = new DatabaseSync(restored36, { readOnly: true });
    try {
      verifyDb(cold36, SOURCE);
      assert.deepEqual(relayTables(cold36), []);
      assert.deepEqual(legacySchema(cold36), schema);
      assert.deepEqual(snapshot(cold36), before);
    } finally { cold36.close(); }
    process.env.HOSTED = "";
    delete process.env.ALIGN_V3_RELAY;
    delete process.env.ALIGN_SCHEMA_MAX;
    assert.equal(isV3LiveRelayOn(), true);
    migrate();
    const localDefaultDb = openDb().domain;
    verifyDb(localDefaultDb, TARGET);
    assert.deepEqual(legacySchema(localDefaultDb), schema);
    assert.deepEqual(snapshot(localDefaultDb), before);
    assert.deepEqual(relayTables(localDefaultDb), [...RELAY_TABLES, ...LIVE_TABLES].sort());
    assert.deepEqual(schemaOf(localDefaultDb, RELAY_TABLES), relaySchema);
  } finally {
    closeAppDb();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
