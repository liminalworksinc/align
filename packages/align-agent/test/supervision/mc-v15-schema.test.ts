// Schema v15 (Governed Launch & Ecosystem): fresh databases, in-place upgrades from v13 and v14,
// permanent_boundaries kind CHECK widening with row preservation, launches and lane_ui_evidence CHECKs,
// fleet_state additive AFK columns, and read-only opening of v14 databases.
// Every repo, mission, session, lane and payload in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasTable, openDb, openDbReadOnly, type Db } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { MC_T0 as T0, missionIdFor } from "./mc-support/fixtures.ts";
import { tmpDir } from "./helpers.ts";

const CHECK = /CHECK constraint failed/;
const CLI_GUARD_KINDS = [
  "cli_hook_bypass",
  "cli_permission_escalation",
  "cli_cloud_escape",
  "cli_capability_escalation",
] as const;

const EXISTING_BOUNDARY_KINDS = [
  "require_approval_external_send",
  "require_approval_public_push",
  "deny_outbound_terms",
  "deny_em_dash_external",
  "deny_secrets_and_local_paths",
  "deny_destructive_shell",
] as const;

function tmpFile(): string {
  return path.join(tmpDir("align-mc-v15-"), ".align", "align.db");
}

const columns = (db: Db | DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const version = (db: Db | DatabaseSync): string =>
  (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
const indexes = (db: Db | DatabaseSync): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);
const masterText = (db: Db | DatabaseSync): string =>
  JSON.stringify(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name").all());
const sha = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Downgrade a fresh v15 database file to the exact schema shape of v14 (no v15 tables/columns, narrow permanent_boundaries CHECK). */
function makeV14(file: string): void {
  const raw = new DatabaseSync(file);
  raw.exec("DROP TABLE launches; DROP TABLE lane_ui_evidence;");
  raw.exec("ALTER TABLE fleet_state DROP COLUMN afk_since_ts; ALTER TABLE fleet_state DROP COLUMN afk_remote_mission_id;");
  raw.exec(`
    CREATE TABLE permanent_boundaries_v14 (
      boundary_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('require_approval_external_send','require_approval_public_push','deny_outbound_terms',
        'deny_em_dash_external','deny_secrets_and_local_paths','deny_destructive_shell')),
      config_json TEXT NOT NULL DEFAULT '{}',
      enforcement TEXT NOT NULL DEFAULT 'block' CHECK (enforcement IN ('block','approve','observe')),
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT 'human_cli' CHECK (created_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','auto_policy')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      removed_at INTEGER,
      removed_by TEXT CHECK (removed_by IS NULL OR removed_by IN ('human_cli','human_ui','human_remote')),
      removed_proof_id TEXT,
      CHECK (active = 1 OR (removed_at IS NOT NULL AND removed_by IS NOT NULL AND removed_proof_id IS NOT NULL))
    );
    INSERT INTO permanent_boundaries_v14 SELECT * FROM permanent_boundaries;
    DROP TABLE permanent_boundaries;
    ALTER TABLE permanent_boundaries_v14 RENAME TO permanent_boundaries;
    CREATE INDEX IF NOT EXISTS boundaries_active ON permanent_boundaries(active, kind);
    UPDATE meta SET value = '14' WHERE key = 'schema_version';
  `);
  raw.close();
}

test("fresh v15 database has launches, lane_ui_evidence, fleet_state AFK columns, widened permanent_boundaries and version 15", () => {
  const file = tmpFile();
  const db = openDb(file);
  assert.equal(SCHEMA_VERSION, 15);
  assert.equal(version(db), "15");
  assert.ok(hasTable(db, "launches"));
  assert.ok(hasTable(db, "lane_ui_evidence"));

  assert.deepEqual(columns(db, "launches"), [
    "launch_id",
    "mission_id",
    "lane_id",
    "session_id",
    "harness",
    "recipe",
    "exec_mode",
    "bg_handle",
    "remote_url_expires_at",
    "launched_by",
    "policy_digest",
    "created_at",
    "ended_at",
  ]);
  assert.deepEqual(columns(db, "lane_ui_evidence"), [
    "lane_id",
    "mission_id",
    "route",
    "console_errors",
    "network_5xx",
    "screenshot_path",
    "observed_at",
    "stale",
  ]);
  for (const col of ["afk_since_ts", "afk_remote_mission_id"]) {
    assert.ok(columns(db, "fleet_state").includes(col), `fleet_state.${col}`);
  }
  for (const idx of ["launches_mission", "launches_session", "launches_created", "lane_ui_evidence_mission", "boundaries_active"]) {
    assert.ok(indexes(db).includes(idx), idx);
  }

  const fleet = db.prepare("SELECT id, on_a_call, afk_since_ts, afk_remote_mission_id FROM fleet_state WHERE id = 1").get() as object;
  assert.deepEqual({ ...fleet }, { id: 1, on_a_call: 0, afk_since_ts: null, afk_remote_mission_id: null });
  db.close();
});

test("v15 CHECK constraints on launches, lane_ui_evidence, and permanent_boundaries", () => {
  const db = openDb(tmpFile());
  const mid = missionIdFor("slug:launch-check");

  // launches: all 5 exec_modes and both human launched_by values
  let n = 0;
  const insertLaunch = (over: Record<string, string | number | null> = {}) => {
    const row = {
      launch_id: `lnch_${String(++n).padStart(16, "0")}`,
      mission_id: mid,
      lane_id: "ln_fix-a",
      session_id: "0b7c1f6e-2d6a-4c1e-9a55-3f1b2c4d5e6f",
      harness: "claude-code",
      recipe: "fix",
      exec_mode: "bg",
      bg_handle: "pid:4242",
      remote_url_expires_at: null,
      launched_by: "human_cli",
      policy_digest: "0123456789abcdef",
      created_at: T0,
      ended_at: null,
      ...over,
    };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO launches (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c as keyof typeof row]));
  };

  for (const exec_mode of ["interactive", "bg", "tmux", "remote", "headless"]) insertLaunch({ exec_mode });
  for (const launched_by of ["human_cli", "human_ui"]) insertLaunch({ launched_by });
  assert.throws(() => insertLaunch({ exec_mode: "cloud" }), CHECK);
  assert.throws(() => insertLaunch({ launched_by: "agent_mcp" }), CHECK);
  assert.throws(() => insertLaunch({ launched_by: "agent_cli" }), CHECK);
  assert.throws(() => insertLaunch({ launched_by: "human_remote" }), CHECK);
  assert.throws(() => insertLaunch({ launched_by: "auto_policy" }), CHECK);

  // lane_ui_evidence: defaults and stale CHECK
  db.prepare("INSERT INTO lane_ui_evidence (lane_id, mission_id, route, observed_at) VALUES ('ln_ui-1', ?, '/dashboard', ?)").run(mid, T0);
  const ev = db.prepare("SELECT lane_id, console_errors, network_5xx, stale FROM lane_ui_evidence WHERE lane_id = 'ln_ui-1'").get() as object;
  assert.deepEqual({ ...ev }, { lane_id: "ln_ui-1", console_errors: 0, network_5xx: 0, stale: 0 });
  db.prepare("UPDATE lane_ui_evidence SET stale = 1, console_errors = 2, network_5xx = 1 WHERE lane_id = 'ln_ui-1'").run();
  assert.throws(() => db.prepare("UPDATE lane_ui_evidence SET stale = 2 WHERE lane_id = 'ln_ui-1'").run(), CHECK);
  assert.throws(() => db.prepare("UPDATE lane_ui_evidence SET stale = -1 WHERE lane_id = 'ln_ui-1'").run(), CHECK);

  // permanent_boundaries: all 10 kinds accepted, unknown kind rejected
  for (const kind of [...EXISTING_BOUNDARY_KINDS, ...CLI_GUARD_KINDS]) {
    db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES (?, ?, ?)").run(`pb_${String(++n).padStart(16, "0")}`, kind, T0);
  }
  assert.throws(
    () => db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES ('pb_ffffffffffffffff', 'cli_bogus', ?)").run(T0),
    CHECK,
  );
  db.close();
});

test("v14 -> v15 in-place upgrade preserves every permanent_boundaries row, widens kind CHECK, adds v15 tables/columns, and is idempotent", () => {
  const file = tmpFile();
  openDb(file).close();
  makeV14(file);

  // Seed a genuine v14 database with existing active & removed boundaries and fleet_state data.
  const raw = new DatabaseSync(file);
  assert.equal(version(raw), "14");
  assert.ok(!hasTable(raw, "launches"));
  assert.ok(!hasTable(raw, "lane_ui_evidence"));
  assert.ok(!columns(raw, "fleet_state").includes("afk_since_ts"));
  raw.prepare(
    `INSERT INTO permanent_boundaries (boundary_id, kind, config_json, enforcement, active, created_by, created_at, expires_at, removed_at, removed_by, removed_proof_id)
     VALUES ('pb_0000000000000001', 'deny_destructive_shell', '{"rm_allow":["dist"]}', 'block', 1, 'human_cli', ?, NULL, NULL, NULL, NULL)`,
  ).run(T0);
  raw.prepare(
    `INSERT INTO permanent_boundaries (boundary_id, kind, config_json, enforcement, active, created_by, created_at, expires_at, removed_at, removed_by, removed_proof_id)
     VALUES ('pb_0000000000000002', 'deny_outbound_terms', '{"terms":["SyntheticTerm"]}', 'approve', 0, 'human_ui', ?, ?, ?, 'human_cli', 'hc_00000000000000aa')`,
  ).run(T0, T0 + 3_600_000, T0 + 1_000);
  raw.prepare("UPDATE fleet_state SET on_a_call = 1, on_a_call_since = ?, on_a_call_by = 'human_cli', focus_targets_json = '[{\"match\":\"app\",\"share\":60}]' WHERE id = 1").run(T0);

  // Before upgrade: the old v14 CHECK rejects the new CLI guard kinds.
  assert.throws(
    () => raw.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES ('pb_0000000000000003', 'cli_hook_bypass', ?)").run(T0),
    CHECK,
  );
  raw.close();

  // Upgrade in place via openDb.
  const db = openDb(file);
  assert.equal(version(db), "15");
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  assert.ok(hasTable(db, "launches"));
  assert.ok(hasTable(db, "lane_ui_evidence"));
  assert.ok(columns(db, "fleet_state").includes("afk_since_ts"));
  assert.ok(columns(db, "fleet_state").includes("afk_remote_mission_id"));
  assert.ok(indexes(db).includes("boundaries_active"));

  // Existing permanent_boundaries rows are preserved identically.
  const rows = db.prepare("SELECT * FROM permanent_boundaries ORDER BY boundary_id").all() as Record<string, unknown>[];
  assert.equal(rows.length, 2);
  assert.deepEqual({ ...rows[0] }, {
    boundary_id: "pb_0000000000000001",
    kind: "deny_destructive_shell",
    config_json: '{"rm_allow":["dist"]}',
    enforcement: "block",
    active: 1,
    created_by: "human_cli",
    created_at: T0,
    expires_at: null,
    removed_at: null,
    removed_by: null,
    removed_proof_id: null,
  });
  assert.deepEqual({ ...rows[1] }, {
    boundary_id: "pb_0000000000000002",
    kind: "deny_outbound_terms",
    config_json: '{"terms":["SyntheticTerm"]}',
    enforcement: "approve",
    active: 0,
    created_by: "human_ui",
    created_at: T0,
    expires_at: T0 + 3_600_000,
    removed_at: T0 + 1_000,
    removed_by: "human_cli",
    removed_proof_id: "hc_00000000000000aa",
  });

  // Existing fleet_state row is preserved and new AFK columns work.
  const fleet = db.prepare("SELECT on_a_call, on_a_call_since, on_a_call_by, focus_targets_json, afk_since_ts, afk_remote_mission_id FROM fleet_state WHERE id = 1").get() as object;
  assert.deepEqual({ ...fleet }, {
    on_a_call: 1,
    on_a_call_since: T0,
    on_a_call_by: "human_cli",
    focus_targets_json: '[{"match":"app","share":60}]',
    afk_since_ts: null,
    afk_remote_mission_id: null,
  });
  db.prepare("UPDATE fleet_state SET afk_since_ts = ?, afk_remote_mission_id = ? WHERE id = 1").run(T0 + 5_000, missionIdFor("slug:afk"));
  const fleetAfter = db.prepare("SELECT afk_since_ts, afk_remote_mission_id FROM fleet_state WHERE id = 1").get() as object;
  assert.deepEqual({ ...fleetAfter }, { afk_since_ts: T0 + 5_000, afk_remote_mission_id: missionIdFor("slug:afk") });

  // Widened permanent_boundaries CHECK accepts all 4 new CLI guard kinds and rejects unknown ones.
  for (const [i, kind] of CLI_GUARD_KINDS.entries()) {
    db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES (?, ?, ?)").run(`pb_000000000000010${i}`, kind, T0);
  }
  assert.throws(
    () => db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES ('pb_0000000000000199', 'unknown_kind', ?)").run(T0),
    CHECK,
  );

  const schemaSnapshot = masterText(db);
  db.close();

  // Reopening is idempotent.
  const again = openDb(file);
  assert.equal(version(again), "15");
  assert.equal(masterText(again), schemaSnapshot);
  assert.equal((again.prepare("SELECT COUNT(*) AS n FROM permanent_boundaries").get() as { n: number }).n, 6);
  again.close();
});

test("v13 -> v15 in-place upgrade from historical ledger fixture preserves rows and reaches v15 cleanly", () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = new DatabaseSync(file);
  old.exec(fs.readFileSync(path.join(import.meta.dirname, "mc-support", "ledger-0.5.0.sql"), "utf8"));
  assert.equal(version(old), "13");
  const sessionCountBefore = (old.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
  old.close();

  const db = openDb(file);
  assert.equal(version(db), "15");
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, sessionCountBefore);
  assert.ok(hasTable(db, "launches"));
  assert.ok(hasTable(db, "lane_ui_evidence"));
  assert.ok(columns(db, "fleet_state").includes("afk_since_ts"));
  assert.ok(columns(db, "fleet_state").includes("afk_remote_mission_id"));
  for (const [i, kind] of CLI_GUARD_KINDS.entries()) {
    db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES (?, ?, ?)").run(`pb_000000000000020${i}`, kind, T0);
  }
  db.close();
});

test("openDbReadOnly on a v14 database succeeds without migrating or writing a single byte", () => {
  const file = tmpFile();
  openDb(file).close();
  makeV14(file);
  const digestBefore = sha(file);

  const db = openDbReadOnly(file);
  assert.ok(db);
  assert.equal(version(db), "14");
  assert.equal(hasTable(db, "missions"), true);
  assert.equal(hasTable(db, "launches"), false);
  assert.equal(hasTable(db, "lane_ui_evidence"), false);
  assert.equal(columns(db, "fleet_state").includes("afk_since_ts"), false);
  assert.throws(() => db.prepare("UPDATE meta SET value = '15' WHERE key = 'schema_version'").run(), /readonly|read-only|query_only/i);
  db.close();

  assert.equal(sha(file), digestBefore, "v14 file bytes are untouched");
});
