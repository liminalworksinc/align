#!/usr/bin/env node
// Disposable schema 36 → 37 and cold restore from a pre-upgrade SQLite backup. No server, account, or hosted volume.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, extname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LIB = new URL("../lib/", import.meta.url).href;
const SOURCE = 36;
const TARGET = 37;
const RELAY_TABLES = ["v3_relay_requests", "v3_relay_sessions", "v3_standing_rules", "v3_transfer_grants"];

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
const { dbFile, migrate, openDb } = await import("../lib/v2/db.ts");
const { SCHEMA_VERSION } = await import("../lib/v2/core.mts");
const { isV3RelayEnabled } = await import("../lib/v2/v3-relay-policy.mts");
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
  const source = readFileSync(join(ROOT, "lib/v2/db.ts"), "utf8");
  const literals = /const MIGRATIONS: string\[\] = (\[[\s\S]*?\n\]);/.exec(source);
  assert.ok(literals, "expected migration literals from the retained runner");
  const migrations = runInNewContext(literals[1]);
  assert.equal(migrations.length, SCHEMA_VERSION);
  // Schema 36 fixture bootstrap only. The actual 36→37 step uses migrate(), not this extraction.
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

test("populated v36 upgrade is additive, repeatable, and recoverable from a WAL-aware backup", async () => {
  assert.equal(SCHEMA_VERSION, TARGET);
  assert.equal(globalThis.__alignV2Db, undefined);
  const dir = mkdtempSync(join(ROOT, ".migration-test-"));
  const env = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, HOSTED: process.env.HOSTED, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY };
  const previousVersionBackup = join(dir, "schema36-backup.sqlite");
  process.env.ALIGN_DATA_DIR = join(dir, "original");
  process.env.HOSTED = "";
  process.env.ALIGN_V3_RELAY = "";
  try {
    assert.equal(isV3RelayEnabled(), false);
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
      await backup(seed, previousVersionBackup);
    } finally { seed.close(); }

    function verifyUpgrade() {
      migrate();
      const db = openDb().domain;
      verifyDb(db, TARGET);
      assert.deepEqual(legacySchema(db), schema);
      assert.deepEqual(snapshot(db), before);
      assert.deepEqual(relayTables(db), RELAY_TABLES);
      for (const table of RELAY_TABLES) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      assert.equal(isV3RelayEnabled(), false, "migrating does not enable the relay");
    }
    verifyUpgrade();
    closeAppDb();
    verifyUpgrade(); // startup with schema 37 is a no-op and preserves all rows after reopen
    closeAppDb();

    process.env.ALIGN_DATA_DIR = join(dir, "restored");
    const restoredFile = dbFile();
    mkdirSync(dirname(restoredFile), { recursive: true, mode: 0o700 });
    const saved = new DatabaseSync(previousVersionBackup, { readOnly: true });
    try {
      verifyDb(saved, SOURCE);
      await backup(saved, restoredFile);
    } finally { saved.close(); }
    const restored = new DatabaseSync(restoredFile, { readOnly: true });
    try {
      verifyDb(restored, SOURCE);
      assert.deepEqual(relayTables(restored), []);
      assert.deepEqual(legacySchema(restored), schema);
      assert.deepEqual(snapshot(restored), before);
    } finally { restored.close(); }
    verifyUpgrade(); // recovered database can take the production migration again
  } finally {
    closeAppDb();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
