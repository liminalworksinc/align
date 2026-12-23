#!/usr/bin/env node
// Operator argument tests against test data in a disposable database. No server or installed packages.
// Usage: node scripts/test-admin.mjs   (from the repository root)
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION, STABLE_SCHEMA_VERSION } from "../lib/v2/core.mts";
import { MIGRATIONS as migrations } from "../lib/v2/migrations/index.mts";
import { runRetention } from "../lib/v2/retention-core.mts";

const ROOT = process.cwd();
const NOW = "2026-11-13T12:00:00.000Z";
const OLD = "2026-09-01T12:00:00.000Z";
const WS = "ws_test_due_for_purge";
const testDir = mkdtempSync(path.join(tmpdir(), "align-admin-test-"));
// Use the application's domain migrations. The referenced account tables are test fixtures.
if (migrations.length !== SCHEMA_VERSION) throw new Error("Test migrations do not match the operator schema version");

// migrateFixture runs ordinary startup, which stops at the stable schema; the newer migration is rehearsal-only.
const MIGRATED = STABLE_SCHEMA_VERSION;

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${String(detail).slice(0, 600)}`}`);
}

function fixture(name, fn) {
  const dir = path.join(testDir, name);
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const d = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    d.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations) d.exec(sql);
    d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; PRAGMA foreign_keys = ON;`);
    d.prepare("INSERT INTO ba_user (id) VALUES (?)").run("test_owner");
    for (const [id, deleted] of [[WS, OLD], ["ws_test_live", null]]) {
      d.prepare("INSERT INTO v2_workspaces (id, name, created_by, created_at, deleted_at) VALUES (?, 'Test data workspace', 'test_owner', ?, ?)").run(id, OLD, deleted);
      d.prepare("INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES (?, 'test_owner', 'owner', ?)").run(id, OLD);
      d.prepare("INSERT INTO v2_audit (ws_id, actor_id, action, object_id, at) VALUES (?, 'test_owner', 'test.data', ?, ?)").run(id, id, OLD);
      d.prepare("INSERT INTO v2_events (name, ws_id, at) VALUES ('workspace_created', ?, ?)").run(id, OLD);
    }
    check(`${name}: test data has no broken foreign keys`, d.prepare("PRAGMA foreign_key_check").all().length === 0);
    fn(dir, d);
  } finally {
    d.close();
  }
}

function snapshot(d) {
  return JSON.stringify(d.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map(({ name }) =>
    [name, d.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

function admin(args, dir, { script = "align-admin.mjs", preload } = {}) {
  const r = spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), `scripts/${script}`, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: process.env.PATH, ALIGN_DATA_DIR: dir, ALIGN_SECRET: "test-data-only-admin-secret", ALIGN_TEST_IDP: "1", ALIGN_TEST_NOW: NOW },
  });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "", error: r.error };
}

// The runtime image copies the operator script and a fixed list of modules. Every relative import reachable from the
// script must be in that list, or the script fails on the hosted machine with a module-not-found error.
function testImageCarriesOperatorImports() {
  const dockerfile = readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
  const copied = new Set();
  for (const line of dockerfile.split("\n")) {
    const m = /^COPY\s+(?!--from)(.+?)\s+(\S+)\s*$/.exec(line);
    if (!m) continue;
    for (const src of m[1].split(/\s+/)) if (/^(scripts|lib)\//.test(src)) copied.add(path.normalize(src));
  }
  const missing = new Set();
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!copied.has(file)) missing.add(file);
    const text = readFileSync(path.join(ROOT, file), "utf8");
    // Type-only imports are erased at run time and need no file.
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/gm)) {
      walk(path.normalize(path.join(path.dirname(file), m[1])));
    }
  };
  walk(path.normalize("scripts/align-admin.mjs"));
  check("image: every module the operator script imports is copied by the Dockerfile", missing.size === 0, [...missing].join(", "));
  check("image: the import walk found the operator script's modules", seen.size >= 4, [...seen].join(", "));
}

// Hosted startup stops at STABLE_SCHEMA_VERSION, so the operator script must accept that schema and SCHEMA_VERSION, and
// refuse anything outside that range without touching the database.
function testSupportedSchemaRange() {
  for (const [version, accepted] of [[STABLE_SCHEMA_VERSION - 1, false], [STABLE_SCHEMA_VERSION, true], [SCHEMA_VERSION + 1, false]]) {
    const dir = path.join(testDir, `schema-${version}`);
    mkdirSync(path.join(dir, "v2"), { recursive: true });
    const d = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
    let before;
    try {
      d.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
      for (const sql of migrations.slice(0, Math.min(version, migrations.length))) d.exec(sql);
      d.exec(`PRAGMA user_version = ${version}; PRAGMA foreign_keys = ON;`);
      before = snapshot(d);
    } finally {
      d.close();
    }
    const r = admin(["retention", "run"], dir);
    const after = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
    try {
      if (accepted) {
        check(`schema ${version}: the operator script runs retention`, r.status === 0, `${r.status} ${r.err}`);
        check(`schema ${version}: the schema version is left unchanged`, after.prepare("PRAGMA user_version").get().user_version === version);
      } else {
        check(`schema ${version}: the operator script refuses`, r.status !== 0 && r.err.includes(`schema ${version}`) &&
          r.err.includes(`${STABLE_SCHEMA_VERSION} through ${SCHEMA_VERSION}`), `${r.status} ${r.err}`);
        check(`schema ${version}: a refused database is unchanged`, snapshot(after) === before &&
          after.prepare("PRAGMA user_version").get().user_version === version);
      }
    } finally {
      after.close();
    }
  }
}

function migrateFixture(dir, shift = 0) {
  const upgrade = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import path from "node:path";
    import { registerHooks } from "node:module";
    const shifted = process.argv[1] === "1";
    registerHooks({
      resolve(specifier, context, nextResolve) {
        return nextResolve(specifier.startsWith(".") && !path.extname(specifier) ? specifier + ".ts" : specifier, context);
      },
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        if (shifted && url.endsWith("/lib/v2/migrations/index.mts")) {
          return { ...result, source: String(result.source).replace("export const MIGRATIONS: string[] = [", '$& "SELECT 1",') };
        }
        if (shifted && url.endsWith("/lib/v2/core.mts")) {
          return { ...result, source: String(result.source).replace(/export const SCHEMA_VERSION = (\\d+)/,
            (_, version) => "export const SCHEMA_VERSION = " + (Number(version) + 1)) };
        }
        return result;
      },
    });
    const { migrate } = await import("./lib/v2/db.ts");
    migrate();
  `, String(shift)], { cwd: ROOT, env: { ...process.env, ALIGN_DATA_DIR: dir, ALIGN_SCHEMA_MAX: String(MIGRATED) }, encoding: "utf8" });
  if (upgrade.status !== 0) throw new Error(upgrade.error?.message ?? upgrade.stderr);
  return upgrade;
}

function testReadingUpgrade() {
  const dir = path.join(testDir, "schema 29 to 34");
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const d = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    d.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, 29)) d.exec(sql);
    d.exec(`
      INSERT INTO ba_user (id) VALUES ('u_reader');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_read', 'Reading test data', 'u_reader', '${OLD}');
      INSERT INTO v2_goals (id, ws_id, owner_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at)
        VALUES ('g_read', 'ws_read', 'u_reader', 'workspace', 1, 'Old goal', '[]', '{}', 'active', '${OLD}', '${OLD}');
      INSERT INTO v2_measure_readings (id, ws_id, goal_id, measure_id, value_text, value_num, source, observed_at, recorded_by, recorded_at)
        VALUES ('mr_one', 'ws_read', 'g_read', 'm_one', '1', 1, 'self', '${OLD}', 'u_reader', '${OLD}'),
               ('mr_later', 'ws_read', 'g_read', 'm_one', '2', 2, 'self', '${OLD}', 'u_reader', '${OLD}');
      PRAGMA user_version = 29;
    `);
    migrateFixture(dir);
    d.exec("PRAGMA foreign_keys = ON;");
    const rows = d.prepare("SELECT id, value_num, source, source_ref, goal_version FROM v2_measure_readings ORDER BY rowid DESC").all();
    const version = d.prepare("PRAGMA user_version").get().user_version;
    check("LIM-2524: a schema 29 database upgrades through 30 to 35", version === MIGRATED, version);
    check("LIM-2524: migration 30 preserves legacy reading order and keeps unknown source details and version",
      rows.map((r) => r.id).join() === "mr_later,mr_one" && rows[0].value_num === 2 &&
      rows.every((r) => r.source === "self" && r.source_ref === null && r.goal_version === null) &&
      d.prepare("PRAGMA foreign_key_check").all().length === 0, JSON.stringify(rows));
    d.exec("DELETE FROM v2_workspaces WHERE id = 'ws_read';");
    check("LIM-2524: upgraded reading rows still follow workspace deletion",
      d.prepare("SELECT COUNT(*) AS n FROM v2_measure_readings").get().n === 0);
  } finally {
    d.close();
  }
}

function testDataBoundaryUpgrade() {
  const dir = path.join(testDir, "schema 31 data boundary upgrade");
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, 31)) db.exec(sql);
    db.exec(`
      INSERT INTO ba_user (id) VALUES ('u_review');
      INSERT INTO v2_workspaces (id, name, created_by, created_at, is_sample)
        VALUES ('ws_review', 'Upgraded workspace', 'u_review', '${OLD}', 0);
      INSERT INTO v2_devices (id, user_id, name, public_key, created_at)
        VALUES ('d_old', 'u_review', 'Existing machine', 'test-key', '${OLD}');
      INSERT INTO v2_goal_list_reviews (ws_id, user_id, period_end, reviewed_at)
        VALUES ('ws_review', 'u_review', '2026-09-01', '${OLD}');
      INSERT INTO v2_reading_credentials (id, ws_id, token_hash, label, created_at, created_by)
        VALUES ('rc_old', 'ws_review', 'test-hash', 'Release job', '${OLD}', 'u_review');
      PRAGMA user_version = 31;
    `);
    migrateFixture(dir);
    db.exec("PRAGMA foreign_keys = ON;");
    check("LIM-2526: a schema 31 upgrade keeps review and credential records with clean foreign keys",
      db.prepare("PRAGMA user_version").get().user_version === MIGRATED &&
      db.prepare("SELECT reviewed_at FROM v2_goal_list_reviews WHERE ws_id = 'ws_review'").get()?.reviewed_at === OLD &&
      db.prepare("SELECT token_hash FROM v2_reading_credentials WHERE id = 'rc_old'").get()?.token_hash === "test-hash" &&
      db.prepare("PRAGMA foreign_key_check").all().length === 0);
    db.exec(`
      INSERT INTO v2_devices (id, user_id, name, public_key, created_at)
        VALUES ('d_new', 'u_review', 'New machine', 'new-test-key', '${NOW}');
    `);
    check("LIM-2526: migration 32 preserves legacy work-signal compatibility and grants no optional uploads",
      db.prepare("SELECT legacy_work_signals FROM v2_devices ORDER BY id").all().map((row) => row.legacy_work_signals).join() === "0,1" &&
      db.prepare("SELECT COUNT(*) AS n FROM v2_device_result_consent").get().n === 0 &&
      db.prepare("SELECT COUNT(*) AS n FROM v2_data_restrictions").get().n === 0);
    db.exec("INSERT INTO v2_data_restrictions (ws_id, tier) VALUES ('ws_review', 1), ('ws_review', 2)");
    migrateFixture(dir);
    check("LIM-2526: opening the upgraded database again keeps both sharing restrictions",
      db.prepare("SELECT tier FROM v2_data_restrictions WHERE ws_id = 'ws_review' ORDER BY tier").all().map((row) => row.tier).join() === "1,2" &&
      db.prepare("PRAGMA foreign_key_check").all().length === 0);
  } finally {
    db.close();
  }
}

function testExcerptUpgrade() {
  const dir = path.join(testDir, "excerpt-upgrade");
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const legacy = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    const excerptMigration = migrations.findIndex((sql) => /\bCREATE TABLE v2_session_excerpts\b/.test(sql));
    legacy.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, excerptMigration)) legacy.exec(sql);
    legacy.exec(`
      INSERT INTO ba_user VALUES ('u_old');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_old', 'Old workspace', 'u_old', '${OLD}');
      INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES ('ws_old', 'u_old', 'owner', '${OLD}');
      INSERT INTO v2_devices (id,user_id,name,public_key,created_at) VALUES ('dev_old','u_old','Laptop','key','${OLD}');
      INSERT INTO v2_device_grants VALUES ('dev_old', 'ws_old');
      INSERT INTO v2_device_result_consent VALUES ('dev_old', '${OLD}');
      INSERT INTO v2_data_restrictions VALUES ('ws_old', 3), ('ws_old', 4);
      INSERT INTO v2_workspace_decision_services VALUES ('ws_old', 'https://decision.example.test/', 'old-revision');
      INSERT INTO v2_sessions (ws_id,session_key,user_id,device_id,harness,repo_key,started_at,state,created_at,updated_at,work_signals)
        VALUES ('ws_old','session_old','u_old','dev_old','claude-code','repo_old','${OLD}','shared','${OLD}','${OLD}',1);
      INSERT INTO v2_epochs (ws_id,session_key,epoch_id,starts_at,cause,authority,created_at)
        VALUES ('ws_old','session_old','ep_old','${OLD}','manual','none','${OLD}');
      INSERT INTO v2_analysis_findings
        (ws_id,session_key,epoch_id,device_id,id,goal_version,limit_id,evidence,digest,turn_started_at,received_at)
        VALUES ('ws_old','session_old','ep_old','dev_old','finding_old',1,'lim_old','file','digest_old','${OLD}','${NOW}');
      PRAGMA user_version = ${excerptMigration};
      PRAGMA foreign_keys = ON;
    `);
    const preserve = ["v2_analysis_findings", "v2_data_restrictions", "v2_device_result_consent", "v2_sessions", "v2_epochs", "v2_workspace_decision_services"];
    const records = () => JSON.stringify(preserve.map((name) => legacy.prepare(`SELECT * FROM ${name}`).all()));
    const before = records();
    const upgrade = migrateFixture(dir);
    check("LIM-2528: populated schema 33 upgrades through 34 to 35 without losing existing findings and choices",
      excerptMigration === 33 && upgrade.status === 0 && records() === before
        && legacy.prepare("PRAGMA user_version").get().user_version === MIGRATED
        && legacy.prepare("PRAGMA foreign_key_check").all().length === 0
        && legacy.prepare("PRAGMA integrity_check").get().integrity_check === "ok", upgrade.stderr);
    legacy.exec("UPDATE v2_analysis_findings SET evidence = 'model' WHERE id = 'finding_old'");
    const findingIndexes = legacy.prepare("PRAGMA index_list(v2_analysis_findings)").all();
    check("LIM-2528: migration 34 allows model evidence and keeps both finding retention indexes",
      legacy.prepare("SELECT evidence FROM v2_analysis_findings WHERE id = 'finding_old'").get()?.evidence === "model" &&
      ["v2_analysis_expiry", "v2_analysis_receipt_expiry"].every((name) => findingIndexes.some((index) => index.name === name)));
    check("LIM-2528: upgraded excerpt tables and permission state start empty",
      ["v2_device_excerpt_consent", "v2_session_excerpts", "v2_excerpt_readers", "v2_excerpt_share_ids", "v2_model_send_windows", "v2_model_check_blocks", "v2_excerpt_storage_cleanup"]
        .every((name) => legacy.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name)
          && !legacy.prepare(`SELECT 1 FROM ${name}`).get()));
  } finally {
    legacy.close();
  }
}

function testDecisionDispatchUpgrade() {
  const dir = path.join(testDir, "decision-dispatch");
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const legacy = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    const dispatchMigration = migrations.findIndex((sql) => /capability IN \('suggestion', 'limit_check', 'excerpt'\)/.test(sql));
    legacy.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, dispatchMigration)) legacy.exec(sql);
    legacy.exec(`
      INSERT INTO ba_user VALUES ('u_old');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_old', 'Old workspace', 'u_old', '${OLD}');
      INSERT INTO v2_members (ws_id, user_id, role, created_at) VALUES ('ws_old', 'u_old', 'owner', '${OLD}');
      INSERT INTO v2_devices (id,user_id,name,public_key,created_at) VALUES ('dev_old','u_old','Laptop','key','${OLD}');
      INSERT INTO v2_device_excerpt_consent VALUES ('dev_old', 1, 4);
      INSERT INTO v2_data_restrictions VALUES ('ws_old', 3);
      INSERT INTO v2_model_check_blocks VALUES ('ws_old');
      INSERT INTO v2_workspace_decision_services VALUES ('ws_old', 'https://decision.example.test/', 'old-revision');
      INSERT INTO v2_model_send_windows VALUES ('ws_old', 'suggestion', ${Date.now() + 60_000});
      PRAGMA user_version = ${dispatchMigration};
      PRAGMA foreign_keys = ON;
    `);
    const preserve = ["v2_device_excerpt_consent", "v2_data_restrictions", "v2_model_check_blocks", "v2_workspace_decision_services"];
    const choices = () => JSON.stringify(preserve.map((table) => legacy.prepare(`SELECT * FROM ${table}`).all()));
    const before = choices();
    migrateFixture(dir);
    check("LIM-2527: schema 35 expires earlier dispatch windows and preserves sharing choices",
      dispatchMigration === 34 && choices() === before && !legacy.prepare("SELECT 1 FROM v2_model_send_windows").get()
      && legacy.prepare("PRAGMA user_version").get().user_version === MIGRATED
      && legacy.prepare("PRAGMA foreign_key_check").all().length === 0
      && legacy.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
  } finally {
    legacy.close();
  }
}

function testChangeElementUpgrade(name, shift) {
  const legacyDir = path.join(testDir, name);
  mkdirSync(path.join(legacyDir, "v2"), { recursive: true });
  const legacy = new DatabaseSync(path.join(legacyDir, "v2/align.sqlite"));
  try {
    const elementMigration = migrations.findIndex((sql) => /\bv2_change_request_elements_lookup\b/.test(sql));
    if (elementMigration < 0) throw new Error("Missing change request element migration");
    legacy.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, elementMigration)) legacy.exec(sql);
    legacy.exec(`
      INSERT INTO ba_user (id) VALUES ('u_old');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_old', 'Old workspace', 'u_old', '${OLD}');
      INSERT INTO v2_goals (id, ws_id, owner_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at)
        VALUES ('g_old', 'ws_old', 'u_old', 'workspace', 1, 'Old title', '[]', '{}', 'active', '${OLD}', '${OLD}');
      INSERT INTO v2_goal_versions (ws_id, goal_id, version, title, measures_json, anchors_json, status, content_hash, created_by, created_at)
        VALUES ('ws_old', 'g_old', 1, 'Old title', '[{"id":"m_before","text":"Measure","target":null}]', '{}', 'active', 'old', 'u_old', '${OLD}');
      INSERT INTO v2_change_requests (id, ws_id, goal_id, requester_id, state, revision, base_version, changes_json, reason, created_at, updated_at)
        VALUES ('cr_old', 'ws_old', 'g_old', 'u_old', 'rejected', 2, 1, '{"title":"New title"}', 'New work', '${OLD}', '${OLD}');
      INSERT INTO v2_change_request_revisions (ws_id, change_request_id, revision, base_version, changes_json, author_id, created_at)
        VALUES
          ('ws_old', 'cr_old', 1, 1, '{"measures":[{"id":"m_after","text":"Measure","target":null}],"target_share":15}', 'u_old', '${OLD}'),
          ('ws_old', 'cr_old', 2, 1, '{"title":"New title"}', 'u_old', '${OLD}'),
          ('ws_old', 'cr_old', 3, 2, '{"status":"dropped"}', 'u_old', '${OLD}');
      PRAGMA user_version = ${elementMigration + shift};
    `);
    // Prepend an inert migration to simulate an earlier branch landing first.
    const upgrade = migrateFixture(legacyDir, shift);
    legacy.exec("PRAGMA foreign_keys = ON;");
    const version = legacy.prepare("PRAGMA user_version").get().user_version;
    const keys = legacy.prepare("SELECT ws_id, goal_id, revision, kind, element_key, change FROM v2_change_request_elements ORDER BY revision, element_key").all();
    check(`LIM-2522 (${name}): backfills each revision, counts one missing base and keeps both sides of a measure replacement`,
      elementMigration === 28 && version === MIGRATED &&
        upgrade.stderr.includes(`migration ${elementMigration + 1 + shift} skipped 1 change request revision with missing base versions`) &&
        keys.map((k) => Object.values(k).join(":")).join(",") ===
        "ws_old:g_old:1:measure:m_after:added,ws_old:g_old:1:measure:m_before:removed,ws_old:g_old:2:field:title:changed" &&
        legacy.prepare("PRAGMA foreign_key_check").all().length === 0, JSON.stringify({ version, keys, stderr: upgrade.stderr }));
    legacy.exec("DELETE FROM v2_change_request_revisions WHERE revision = 1");
    check(`LIM-2522 (${name}): removing a revision removes its indexed keys`,
      legacy.prepare("SELECT revision FROM v2_change_request_elements").all().map((r) => r.revision).join() === "2");
    const insertEvent = legacy.prepare("INSERT INTO v2_events (name, ws_id, at) VALUES ('first_precedent_shown', 'ws_old', ?) ON CONFLICT DO NOTHING");
    check(`LIM-2522 (${name}): the database enforces one first precedent event per workspace`,
      insertEvent.run(OLD).changes === 1 && insertEvent.run(NOW).changes === 0);
    check(`LIM-2525 (${name}): review migration follows the prior migration even when shifted and starts existing workspaces with empty review state`,
      legacy.prepare("SELECT is_sample FROM v2_workspaces WHERE id = 'ws_old'").get().is_sample === null &&
      legacy.prepare("SELECT COUNT(*) AS n FROM v2_goal_list_reviews").get().n === 0 &&
      legacy.prepare("SELECT COUNT(*) AS n FROM v2_goal_list_snoozes").get().n === 0);
  } finally {
    legacy.close();
  }
}

function testSuggestionOriginUpgrade() {
  const dir = path.join(testDir, "schema 32 to 33");
  mkdirSync(path.join(dir, "v2"), { recursive: true });
  const d = new DatabaseSync(path.join(dir, "v2/align.sqlite"));
  try {
    d.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, 32)) d.exec(sql);
    d.exec(`
      INSERT INTO ba_user VALUES ('owner');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws', 'Test workspace', 'owner', '${OLD}');
      INSERT INTO v2_devices (id, user_id, name, public_key, created_at) VALUES ('dv', 'owner', 'Test device', '{}', '${OLD}');
      INSERT INTO v2_sessions (ws_id, session_key, user_id, device_id, harness, repo_key, started_at, state, created_at, updated_at)
        VALUES ('ws', 'ss', 'owner', 'dv', 'codex', 'repo', '${OLD}', 'shared', '${OLD}', '${OLD}');
      INSERT INTO v2_epochs (ws_id, session_key, epoch_id, starts_at, cause, authority, created_at, origin)
        VALUES ('ws', 'ss', 'ep', '${OLD}', 'manual', 'none', '${OLD}', 'hand');
      INSERT INTO v2_epochs (ws_id, session_key, epoch_id, starts_at, ends_at, cause, authority, created_at, origin)
        VALUES ('ws', 'ss', 'ep_missing_goal', '${OLD}', '${OLD}', 'manual', 'none', '${OLD}', 'suggested_agent');
      UPDATE v2_epochs SET spend_team_id = 'pod_captured';
      INSERT INTO v2_usage (ws_id, session_key, request_key, epoch_id, ts, model, query_source,
        input, output, cache_read, cache_write_5m, cache_write_1h, cache_write_unsplit, basis, source, received_at)
        VALUES ('ws', 'ss', 'req', 'ep', '${OLD}', 'test-model', 'conversation', 10, 2, 0, 0, 0, 0, 'unknown', 'test', '${OLD}');
      INSERT INTO v2_analysis_findings (ws_id, session_key, epoch_id, device_id, id, goal_version, limit_id, evidence, digest, turn_started_at, received_at)
        VALUES ('ws', 'ss', 'ep', 'dv', 'test-finding', 1, 'test-limit', 'wording', 'test-digest', '${OLD}', '${NOW}');
      INSERT INTO v2_data_restrictions (ws_id, tier) VALUES ('ws', 1), ('ws', 2);
      INSERT INTO v2_device_result_consent (device_id, enabled_at) VALUES ('dv', '${NOW}');
      INSERT INTO v2_goal_list_reviews (ws_id, user_id, period_end, reviewed_at) VALUES ('ws', 'owner', '${OLD}', '${NOW}');
      INSERT INTO v2_events (name, ws_id, at) VALUES ('workspace_created', 'ws', '${OLD}');
      PRAGMA user_version = 32;
    `);
    const preserved = () => JSON.stringify([
      ...["v2_epochs", "v2_usage", "v2_analysis_findings"].map(
        (table) => d.prepare(`SELECT * FROM ${table} WHERE epoch_id = 'ep'`).all(),
      ),
      d.prepare("SELECT * FROM v2_goal_list_reviews").all(),
      d.prepare("SELECT * FROM v2_events").all(),
      d.prepare("SELECT * FROM v2_data_restrictions ORDER BY tier").all(),
      d.prepare("SELECT * FROM v2_device_result_consent").all(),
    ]);
    const before = preserved();
    migrateFixture(dir);
    d.exec("PRAGMA foreign_keys = ON");
    const after = preserved();
    const update = d.prepare("UPDATE v2_epochs SET origin=? WHERE epoch_id='ep'");
    update.run("suggested_rule");
    let refused = false;
    try {
      update.run("unknown_suggestion");
    } catch {
      refused = true;
    }
    check("LIM-2527: migration 33 preserves spending period origins, captured teams, dependent rows, reviews, events and sharing choices",
      d.prepare("PRAGMA user_version").get().user_version === MIGRATED && before === after && refused && d.prepare("PRAGMA foreign_key_check").all().length === 0 &&
      d.prepare("SELECT origin FROM v2_epochs WHERE epoch_id='ep'").get().origin === "suggested_rule");
    check("LIM-2527: upgrade clears suggestion origins on unallocated epochs and starts with no configured service",
      d.prepare("SELECT origin FROM v2_epochs WHERE epoch_id='ep_missing_goal'").get().origin === null &&
      !d.prepare("SELECT 1 FROM v2_workspace_decision_services").get());
    d.exec("DELETE FROM v2_epochs WHERE epoch_id='ep'");
    check("LIM-2527: rebuilt epochs retain cascading deletion of usage and findings",
      !d.prepare("SELECT 1 FROM v2_usage").get() && !d.prepare("SELECT 1 FROM v2_analysis_findings").get());
    d.exec("INSERT INTO v2_workspace_decision_services VALUES ('ws', 'https://decision.example.test/', 'test-revision')");
    d.exec("DELETE FROM v2_workspaces WHERE id='ws'");
    check("LIM-2527: purging the workspace cascades to the decision service setting",
      !d.prepare("SELECT 1 FROM v2_workspace_decision_services").get());
  } finally {
    d.close();
  }
}

try {
  testImageCarriesOperatorImports();
  testSupportedSchemaRange();
  testReadingUpgrade();
  testDataBoundaryUpgrade();
  testChangeElementUpgrade("schema 28 to 29", 0);
  testChangeElementUpgrade("shifted migration", 1);
  const reviewDir = path.join(testDir, "schema 30 to 31");
  mkdirSync(path.join(reviewDir, "v2"), { recursive: true });
  const reviewUpgrade = new DatabaseSync(path.join(reviewDir, "v2/align.sqlite"));
  try {
    reviewUpgrade.exec("PRAGMA foreign_keys = OFF; CREATE TABLE ba_user (id TEXT PRIMARY KEY); CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);");
    for (const sql of migrations.slice(0, 30)) reviewUpgrade.exec(sql);
    reviewUpgrade.exec(`
      INSERT INTO ba_user (id) VALUES ('u_old');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES ('ws_renamed', 'Renamed space', 'u_old', '${OLD}');
      INSERT INTO v2_events (name, ws_id, at, props) VALUES ('workspace_created', 'ws_renamed', '${OLD}', '{"kind":"sample"}');
      INSERT INTO v2_workspaces (id, name, created_by, created_at) VALUES
        ('ws_expired_sample', 'Renamed older space', 'u_old', '2025-06-01T12:00:00.000Z'), ('ws_blank', 'Sample workspace', 'u_old', '${OLD}');
      INSERT INTO v2_events (name, ws_id, at, props) VALUES
        ('workspace_created', 'ws_expired_sample', '2025-06-01T12:00:00.000Z', '{"kind":"sample"}'),
        ('workspace_created', 'ws_blank', '${OLD}', '{"kind":"blank"}');
      INSERT INTO v2_goals (id, ws_id, owner_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at)
        VALUES ('g_sample', 'ws_expired_sample', 'u_old', 'workspace', 1, 'Sample fixture goal', '[]', '{}', 'active', '${OLD}', '${OLD}');
      INSERT INTO v2_measure_readings (id, ws_id, goal_id, measure_id, value_text, source, source_ref, goal_version, stale_after, observed_at, recorded_by, recorded_at)
        VALUES ('mr_ci', 'ws_expired_sample', 'g_sample', 'm_sample', '9007199254740993', 'ci', '{"run":"7"}', 1, '${NOW}', '${OLD}', 'u_old', '${OLD}'),
               ('mr_command', 'ws_expired_sample', 'g_sample', 'm_sample', NULL, 'command', '{"exit_status":7}', 1, NULL, '${OLD}', 'u_old', '${OLD}');
      PRAGMA user_version = 30;
    `);
    const legacyDb = {
      all: (sql, ...args) => reviewUpgrade.prepare(sql).all(...args),
      get: (sql, ...args) => reviewUpgrade.prepare(sql).get(...args),
      run: (sql, ...args) => Number(reviewUpgrade.prepare(sql).run(...args).changes),
    };
    await runRetention(legacyDb, (fn) => fn(), new Date(NOW), { secret: "test-data-only-admin-secret" });
    check("LIM-2525: schema 30 retention expires the older sample's creation event",
      !legacyDb.get("SELECT 1 FROM v2_events WHERE ws_id = 'ws_expired_sample'"));
    migrateFixture(reviewDir);
    check("LIM-2525 (schema 30 to 31): backfill preserves a renamed sample's exclusion from the review",
      reviewUpgrade.prepare("SELECT name, is_sample FROM v2_workspaces WHERE id = 'ws_renamed'").get().is_sample === 1);
    check("LIM-2525 (schema 30 to 31): unknown legacy type is ineligible, a recorded blank stays eligible, and sample goals survive",
      legacyDb.get("SELECT is_sample FROM v2_workspaces WHERE id = 'ws_expired_sample'").is_sample === null &&
      legacyDb.get("SELECT is_sample FROM v2_workspaces WHERE id = 'ws_blank'").is_sample === 0 &&
      legacyDb.get("SELECT title FROM v2_goals WHERE id = 'g_sample'").title === "Sample fixture goal");
    const ci = legacyDb.get("SELECT value_text, source, source_ref, stale_after FROM v2_measure_readings WHERE id = 'mr_ci'");
    const command = legacyDb.get("SELECT value_text, source, source_ref FROM v2_measure_readings WHERE id = 'mr_command'");
    check("LIM-2525 (schema 30 to 31): upgrade keeps automated readings with clean foreign keys",
      legacyDb.get("PRAGMA user_version").user_version === MIGRATED &&
      ci?.value_text === "9007199254740993" && ci.source === "ci" && JSON.parse(ci.source_ref).run === "7" && ci.stale_after === NOW &&
      command?.value_text === null && command.source === "command" && JSON.parse(command.source_ref).exit_status === 7 &&
      legacyDb.all("PRAGMA foreign_key_check").length === 0);
  } finally {
    reviewUpgrade.close();
  }
  testSuggestionOriginUpgrade();
  testExcerptUpgrade();
  testDecisionDispatchUpgrade();
  for (const [name, args] of [
    ["retention typo", ["retention", "run", "--dryrun", "true"]],
    ["purge dry-run", ["workspaces", "delete", WS, "--purge", "--yes", "--dry-run"]],
  ]) fixture(name, (dir, d) => {
    const before = snapshot(d);
    const r = admin(args, dir);
    const unchanged = before === snapshot(d);
    const workspacePresent = !!d.prepare("SELECT id FROM v2_workspaces WHERE id = ?").get(WS);
    check(`${args.join(" ")}: exit 2, usage, every table unchanged`, r.status === 2 && /Usage:/.test(r.err) && unchanged,
      `status=${r.status}, unchanged=${unchanged}, workspace_present=${workspacePresent}, stdout=${r.out}, stderr=${r.err}`);
  });

  fixture("argument contracts", (dir, d) => {
    const preload = path.join(testDir, "refuse-database.mjs");
    writeFileSync(preload, `// Test data: fail if argument validation loads the database module.
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "node:sqlite") throw new Error("Database loaded before argument validation");
  return nextResolve(specifier, context);
} });
`);
    const contracts = [
      { args: ["codes", "create"], values: ["email", "days", "count"], switches: [] },
      { args: ["codes", "import"], values: ["file", "used", "days"], switches: [] },
      { args: ["codes", "list"], values: [], switches: [] },
      { args: ["codes", "revoke", "test_code"], values: [], switches: [] },
      { args: ["requests", "list"], values: ["status"], switches: [] },
      { args: ["requests", "approve", "test_request"], values: ["days"], switches: ["print"] },
      { args: ["requests", "decline", "test_request"], values: [], switches: [] },
      { args: ["workspaces", "list"], values: [], switches: [] },
      { args: ["workspaces", "delete", WS], values: [], switches: ["purge", "yes"] },
      { args: ["retention", "run"], values: [], switches: ["dry-run"] },
      { args: ["backup", "copy.sqlite"], values: [], switches: [] },
      { args: ["report"], values: ["since"], switches: ["json"] },
      { args: ["events", "record", "loi_sent"], values: ["workspace", "note-ref"], switches: [] },
      { args: ["events", "record", "loi_signed"], values: ["workspace", "note-ref"], switches: ["verified-original"] },
    ];
    const switches = ["print", "yes", "purge", "dry-run", "json", "verified-original"];
    const values = ["email", "days", "count", "file", "used", "status", "since", "workspace", "note-ref"];
    const before = snapshot(d);
    for (const c of contracts) {
      const invalid = [
        [...c.args, "--dryrun", "true"],
        [...c.args, "--unknown"],
        [...c.args, "--unknown", "test-data"],
        [...c.args, "--constructor", "test-data"],
        [...c.args, "--__proto__", "test-data"],
        [...c.args, "extra"],
        [...c.args, "extra", "--help"],
        ...c.values.flatMap((k) => [[...c.args, `--${k}`], [...c.args, `--${k}`, "--help"]]),
        ...c.switches.map((k) => [...c.args, `--${k}`, "true"]),
        ...switches.filter((k) => !c.switches.includes(k)).map((k) => [...c.args, `--${k}`]),
        ...values.filter((k) => !c.values.includes(k)).map((k) => [...c.args, `--${k}`, "test-data"]),
      ];
      if (c.args.length === 3) invalid.push(c.args.slice(0, 2));
      if (c.args[0] === "workspaces" && c.args[1] === "delete") invalid.push([...c.args, "--purge", "--yes", "--dry-run"]);
      const rejected = invalid.map((args) => ({ args, ...admin(args, dir, { preload }) }));
      const bad = rejected.filter((r) => {
        const message = c.args[2] === "loi_sent" && r.args.includes("--verified-original")
          ? "--verified-original is only for loi_signed"
          : "Usage:";
        return r.status !== 2 || !r.err.includes(message) || /Database loaded before argument validation/.test(r.err);
      });
      check(`${c.args.join(" ")}: ${invalid.length} invalid argument lists exit 2 before loading the database`, bad.length === 0, JSON.stringify(bad));
      const help = admin([...c.args, ...c.values.flatMap((k) => [`--${k}`, "test-data"]), ...c.switches.map((k) => `--${k}`), "--help"], dir, { preload });
      check(`${c.args.join(" ")}: supported options and help exit 0 before loading the database`, help.status === 0 && /Usage:/.test(help.err), `${help.status} ${help.err}`);
    }
    for (const [args, message] of [
      [["events", "record", "loi_sent", "--workspace", "ws_test_live", "--verified-original"], "--verified-original is only for loi_signed"],
      [["events", "record", "unknown_event", "--workspace", "ws_test_live"], "events record takes loi_sent or loi_signed: every other event is recorded by the app itself"],
    ]) {
      for (const help of [[], ["--help"]]) {
        const invocation = [...args, ...help];
        const r = admin(invocation, dir, { preload });
        check(`${invocation.join(" ")}: exit 2 with the existing error before loading the database`,
          r.status === 2 && r.err.split("\n")[0] === message && !/Database loaded before argument validation/.test(r.err), `${r.status} ${r.err}`);
      }
    }
    for (const args of [[], ["unknown", "command"], ["retention"], ["retention", "unknown"], ["codes", "constructor"]]) {
      const r = admin(args, dir, { preload });
      check(`${JSON.stringify(args)}: invalid command exits 2 with usage before loading the database`, r.status === 2 && /Usage:/.test(r.err), `${r.status} ${r.err}`);
    }
    for (const args of [["--help"], ["codes", "--help"], ["requests", "--help"], ["workspaces", "--help"], ["retention", "--help"], ["backup", "--help"], ["events", "--help"], ["events", "record", "--help"]]) {
      const r = admin(args, dir, { preload });
      check(`${args.join(" ")}: help exits 0 without a database`, r.status === 0 && /Usage:/.test(r.err), `${r.status} ${r.err}`);
    }
    const typo = admin(["--dryrun", "true"], dir, { script: "retention.mjs", preload });
    check("retention.mjs: typo exits 2 before loading the database", typo.status === 2 && /usage:/.test(typo.err), `${typo.status} ${typo.err}`);
    check("invalid arguments and help leave every table unchanged", snapshot(d) === before);
  });

  fixture("backup", (dir, d) => {
    // As the running server has it: a write-ahead log that is not in the main file yet.
    d.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    d.prepare("INSERT INTO v2_audit (ws_id, actor_id, action, object_id, at) VALUES ('ws_test_live', 'test_owner', 'test.latest', 'latest', ?)").run(NOW);
    const [file, one] = [path.join(testDir, "copy one.sqlite"), path.join(testDir, "main-file-only.sqlite")];
    const before = snapshot(d);
    const read = (f) => {
      const c = new DatabaseSync(f, { readOnly: true });
      try {
        return [snapshot(c), c.prepare("PRAGMA user_version").get().user_version, c.prepare("PRAGMA integrity_check").get().integrity_check];
      } finally {
        c.close();
      }
    };
    const r = admin(["backup", file], dir);
    check("backup: exits 0 and says where the copy is and that it is private", r.status === 0 && r.out.includes(file) && /keep it private/.test(r.out), `${r.status} ${r.out} ${r.err}`);
    check("backup: the copy has every row of the running database, and its schema version", existsSync(file) && JSON.stringify(read(file)) === JSON.stringify([before, SCHEMA_VERSION, "ok"]));
    copyFileSync(path.join(dir, "v2/align.sqlite"), one);
    check("backup: copying the main file alone, as the guides must not say, loses the latest rows", read(one)[0] !== before);
    check("backup: only its owner can read the copy", (statSync(file).mode & 0o777) === 0o600, (statSync(file).mode & 0o777).toString(8));
    check("backup: the running database is unchanged", snapshot(d) === before);

    const kept = path.join(testDir, "kept.txt");
    const link = path.join(testDir, "link.sqlite");
    writeFileSync(kept, "keep me");
    symlinkSync(path.join(testDir, "elsewhere.sqlite"), link);
    for (const [what, to] of [["a file that is there", kept], ["an earlier backup", file], ["a link", link]]) {
      const again = admin(["backup", to], dir);
      check(`backup: refuses ${what}`, again.status === 1 && /already there. A backup never writes over a file/.test(again.err), `${again.status} ${again.err}`);
    }
    check("backup: what was there is as it was", readFileSync(kept, "utf8") === "keep me" && read(file)[0] === before && !existsSync(path.join(testDir, "elsewhere.sqlite")));
    const nowhere = admin(["backup", path.join(testDir, "no-folder/copy.sqlite")], dir);
    check("backup: a folder that is not there is named", nowhere.status === 1 && /Can't make .*no-folder.*ENOENT/.test(nowhere.err), `${nowhere.status} ${nowhere.err}`);

    // The process is killed when the copy is written and not yet safe on the disk (Ctrl-C, a dropped connection).
    const cutOff = path.join(testDir, "cut off.sqlite");
    const preload = path.join(testDir, "kill-backup.mjs");
    writeFileSync(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
fs.fsyncSync = () => process.kill(process.pid, "SIGKILL");
syncBuiltinESMExports();
`);
    const killed = admin(["backup", cutOff], dir, { preload });
    check("backup: one that is cut off leaves nothing under the backup's name", killed.status === null && !existsSync(cutOff) && existsSync(`${cutOff}.part`), `${killed.status} ${killed.err}`);
    writeFileSync(`${cutOff}.part-journal`, "left over");
    const next = admin(["backup", cutOff], dir);
    check("backup: the next one says which file is in the way", next.status === 1 && next.err.includes(`${cutOff}.part is already there: another backup is running, or one was cut off. If none is running, delete that file.`) && !existsSync(cutOff), `${next.status} ${next.err}`);
    rmSync(`${cutOff}.part`);
    const redone = admin(["backup", cutOff], dir);
    check("backup: without that file it works again, and leaves only the backup", redone.status === 0 && read(cutOff)[0] === before && !readdirSync(testDir).some((f) => f.startsWith("cut off.sqlite.")), `${redone.status} ${redone.err}`);

    for (const args of [["backup"], ["backup", file, "another"], ["backup", file, "--yes"]]) {
      const bad = admin(args, dir);
      check(`${args.map((a) => path.basename(a)).join(" ")}: exits 2`, bad.status === 2, `${bad.status} ${bad.err}`);
    }
  });

  fixture("backup of a damaged database", (dir, d) => {
    d.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const page = d.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'v2_audit'").get().rootpage;
    const size = d.prepare("PRAGMA page_size").get().page_size;
    const fd = openSync(path.join(dir, "v2/align.sqlite"), "r+");
    writeSync(fd, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
    closeSync(fd);
    const file = path.join(testDir, "unfinished.sqlite");
    const r = admin(["backup", file], dir);
    check("backup: one that fails says so and leaves no file", r.status === 1 && /The backup failed, and its unfinished file was removed: .*malformed/.test(r.err) && !readdirSync(testDir).some((f) => f.startsWith("unfinished")), `${r.status} ${r.err}`);
  });

  fixture("valid commands", (dir, d) => {
    for (const script of ["align-admin.mjs", "retention.mjs"]) {
      const before = snapshot(d);
      const r = admin(script === "retention.mjs" ? ["--dry-run"] : ["retention", "run", "--dry-run"], dir, { script });
      const counts = JSON.parse(r.out.trim().split("\n").at(-1) || "null");
      check(`${script}: dry run exits 0, counts one purge, rolls back every table`, r.status === 0 && counts?.dry_run === true && counts.workspaces_purged === 1 && snapshot(d) === before, `${r.status} ${r.err} ${r.out}`);
    }
    for (const args of [
      ["codes", "create", "--email", "test-data@example.test", "--days", "3", "--count", "1"],
      ["codes", "list"],
      ["requests", "list", "--status", "pending"],
      ["workspaces", "list"],
      ["report", "--since", "2026-01-01", "--json"],
      ["report"],
      ["events", "record", "loi_sent", "--workspace", "ws_test_live", "--note-ref", "test-data"],
      ["events", "record", "loi_signed", "--workspace", "ws_test_live", "--verified-original"],
    ]) {
      const r = admin(args, dir);
      check(`${args.join(" ")}: exits 0`, r.status === 0, `${r.status} ${r.err}`);
    }
    const r = admin(["retention", "run"], dir);
    check("retention run: real run exits 0 and purges the due workspace", r.status === 0 && !d.prepare("SELECT id FROM v2_workspaces WHERE id = ?").get(WS), `${r.status} ${r.err}`);
    const alias = admin([], dir, { script: "retention.mjs" });
    check("retention.mjs: real run exits 0 after the due workspace was purged", alias.status === 0 && /"dry_run":false,"workspaces_purged":0/.test(alias.out), `${alias.status} ${alias.err} ${alias.out}`);
  });
} finally {
  rmSync(testDir, { recursive: true, force: true });
}

console.log(`test-admin: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
