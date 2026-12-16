// Local state for the live v3 path. A separate SQLite file under <ALIGN_HOME>/v3, opened only when v3 is on, so
// nothing is written while it is off. Lanes add their own data-access functions in their own modules.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type V3Db = DatabaseSync;
export const V3_SCHEMA_VERSION = 3;

const ddl = `
CREATE TABLE v3_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE v3_enrollment (
  device_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, enrolled_at INTEGER NOT NULL, revoked_at INTEGER,
  key_alg TEXT NOT NULL DEFAULT 'ecdsa-p256' CHECK (key_alg IN ('ecdsa-p256', 'ed25519')),
  assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id', 'passkey', 'software-key'))
) STRICT;
CREATE TABLE v3_challenges (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, nonce TEXT NOT NULL, statement_sha256 TEXT NOT NULL,
  policy_rev INTEGER NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER
) STRICT;
CREATE TABLE v3_rules (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('repo','person')), subject TEXT NOT NULL,
  binding TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('always','once')),
  statement_sha256 TEXT NOT NULL, decision_payload TEXT NOT NULL, decision_signature TEXT NOT NULL,
  device_id TEXT NOT NULL, policy_rev INTEGER NOT NULL, created_at INTEGER NOT NULL,
  used_at INTEGER, revoked_at INTEGER, revoke_reason TEXT, item TEXT,
  assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id', 'passkey', 'software-key'))
) STRICT;
CREATE INDEX v3_rules_live ON v3_rules(kind, subject) WHERE revoked_at IS NULL;
CREATE TABLE v3_conversations (
  id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, repo_id TEXT NOT NULL, harness TEXT NOT NULL, session TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review','change')), opened_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL, turns INTEGER NOT NULL DEFAULT 0, max_turns INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','closed')), close_reason TEXT, history TEXT NOT NULL DEFAULT '[]'
) STRICT;
CREATE INDEX v3_conversations_open ON v3_conversations(harness, session, repo_id, kind) WHERE state = 'open';
CREATE TABLE v3_grants (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('dispatch','return','relay')),
  sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL, statement TEXT NOT NULL, signature TEXT NOT NULL,
  rule_id TEXT NOT NULL, conversation_id TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('issued','consumed','voided')), consumed_at INTEGER
) STRICT;
CREATE TABLE v3_transfers (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, grant_id TEXT NOT NULL, rule_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, turn INTEGER NOT NULL, step INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('to_provider','to_harness','to_relay','from_relay')),
  destination TEXT NOT NULL, account TEXT, model TEXT, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
  redactions INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL CHECK (outcome IN ('sent','unknown','refused','discarded')),
  input_tokens INTEGER, output_tokens INTEGER, cost_micros INTEGER,
  execution_tier TEXT, approval_assurance TEXT
) STRICT;
CREATE INDEX v3_transfers_conv ON v3_transfers(conversation_id, id);
CREATE TABLE v3_spend (
  id TEXT PRIMARY KEY, day TEXT NOT NULL, conversation_id TEXT NOT NULL, reserved_micros INTEGER NOT NULL,
  settled_micros INTEGER, state TEXT NOT NULL CHECK (state IN ('reserved','settled','kept')), ts INTEGER NOT NULL
) STRICT;
CREATE INDEX v3_spend_day ON v3_spend(day);
CREATE TABLE v3_day_limits (
  day TEXT PRIMARY KEY, daily_micros INTEGER NOT NULL, rule_id TEXT, decision_payload TEXT, decision_signature TEXT
) STRICT;
CREATE TABLE v3_undo (
  id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, conversation_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  files TEXT NOT NULL, reverse_blob TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('applied','undone','expired'))
) STRICT;
CREATE TABLE v3_outbox (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, recipient TEXT NOT NULL, action TEXT NOT NULL, summary TEXT NOT NULL,
  sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL, reply_to TEXT, remote_id TEXT, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE v3_inbox (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, sender TEXT NOT NULL, action TEXT NOT NULL, summary TEXT NOT NULL,
  sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL, reply_to TEXT, received_at INTEGER NOT NULL,
  surfaced_at INTEGER, state TEXT NOT NULL
) STRICT;
`;

const upgradeFrom1 = `
ALTER TABLE v3_rules ADD COLUMN item TEXT;
ALTER TABLE v3_day_limits ADD COLUMN decision_payload TEXT;
ALTER TABLE v3_day_limits ADD COLUMN decision_signature TEXT;
`;

const upgradeFrom2Steps: ReadonlyArray<readonly [string, string, string]> = [
  ["v3_enrollment", "key_alg", "ALTER TABLE v3_enrollment ADD COLUMN key_alg TEXT NOT NULL DEFAULT 'ecdsa-p256' CHECK (key_alg IN ('ecdsa-p256', 'ed25519'))"],
  ["v3_enrollment", "assurance", "ALTER TABLE v3_enrollment ADD COLUMN assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id', 'passkey', 'software-key'))"],
  ["v3_rules", "assurance", "ALTER TABLE v3_rules ADD COLUMN assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id', 'passkey', 'software-key'))"],
  ["v3_transfers", "execution_tier", "ALTER TABLE v3_transfers ADD COLUMN execution_tier TEXT"],
  ["v3_transfers", "approval_assurance", "ALTER TABLE v3_transfers ADD COLUMN approval_assurance TEXT"],
];

function tableHasColumn(db: V3Db, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some(c => c.name === column);
}

/** Open (creating if needed) <home>/state.db with mode 0600 in a 0700 directory. */
export function openV3Store(home: string): V3Db {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((fs.statSync(home).mode & 0o777) !== 0o700) fs.chmodSync(home, 0o700);
  const file = path.join(home, "state.db");
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "a", 0o600));
  if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA temp_store=MEMORY;");
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v3_meta'").get();
  if (!has) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(ddl);
      db.prepare("INSERT INTO v3_meta(key, value) VALUES ('schema', ?), ('policy_rev', '1')").run(String(V3_SCHEMA_VERSION));
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } else {
    let row = db.prepare("SELECT value FROM v3_meta WHERE key='schema'").get() as { value: string } | undefined;
    if (row?.value === "1") {
      // Schema 2 added what a decision is signed for. Rules and limit raises made under schema 1 carry no such
      // binding, so they stop verifying and the person is asked again. Nothing else changes.
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(upgradeFrom1);
        db.exec("UPDATE v3_meta SET value = '2' WHERE key = 'schema'");
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      row = { value: "2" };
    }
    if (row?.value === "2") {
      // Schema 3 adds multi-algorithm/assurance columns (defaulting existing macOS rows to ecdsa-p256 / touch-id)
      // and optional execution_tier / approval_assurance metadata on transfers.
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [table, column, sql] of upgradeFrom2Steps) {
          if (!tableHasColumn(db, table, column)) db.exec(sql);
        }
        db.exec("UPDATE v3_meta SET value = '3' WHERE key = 'schema'");
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      row = { value: "3" };
    }
    if (row?.value !== String(V3_SCHEMA_VERSION)) throw new Error(`Unsupported v3 state schema ${row?.value ?? "none"}`);
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.chmodSync(file + suffix, 0o600); } catch { /* The side files appear on first write. */ }
  }
  return db;
}

/** Short synchronous write transaction. Returns `denied` when the database is busy or the work throws. */
export function v3Tx<T>(db: V3Db, work: () => T, denied: T): T {
  try { db.exec("BEGIN IMMEDIATE"); } catch { return denied; }
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch { /* No authority on database failure. */ }
    return denied;
  }
}

export function policyRev(db: V3Db): number {
  return Number((db.prepare("SELECT value FROM v3_meta WHERE key='policy_rev'").get() as { value: string }).value);
}

/** Any change that could alter whether a transfer is allowed bumps this. Outstanding grants bind the old value. */
export function bumpPolicyRev(db: V3Db): number {
  db.prepare("UPDATE v3_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key='policy_rev'").run();
  return policyRev(db);
}

/** Content blobs (exact redacted bytes of every transfer) live under <home>/blobs/<sha256>, mode 0600. */
export function putBlob(home: string, sha256: string, bytes: Buffer): void {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid blob hash");
  const dir = path.join(home, "blobs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, sha256);
  if (fs.existsSync(file)) return;
  const tmp = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}
export function getBlob(home: string, sha256: string): Buffer | null {
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  try { return fs.readFileSync(path.join(home, "blobs", sha256)); } catch { return null; }
}

// ---- Relay -----------------------------------------------------------------------------------------------------
// Added for requests between people (relay.ts). Nothing above this line was changed. These tables sit beside
// v3_outbox, v3_inbox and v3_rules and hold what those rows need for the relay: which signed rule let a request move,
// the names the person saw when they approved it, and what the server calls each rule.

const relayDdl = `
CREATE TABLE IF NOT EXISTS v3_relay_out (
  id TEXT PRIMARY KEY, rule_id TEXT, harness TEXT NOT NULL, session TEXT NOT NULL,
  recipient_label TEXT NOT NULL, workspace_label TEXT NOT NULL, redactions INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  grant_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, transfer_id INTEGER, held INTEGER NOT NULL DEFAULT 0, note TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS v3_relay_in (
  id TEXT PRIMARY KEY, rule_id TEXT, sender_label TEXT NOT NULL, workspace_label TEXT NOT NULL,
  draft_branch INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, asked_at INTEGER, drafted_at INTEGER,
  held INTEGER NOT NULL DEFAULT 0, note TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS v3_relay_rules (
  rule_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, person TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('send','receive')), person_label TEXT NOT NULL, workspace_label TEXT NOT NULL,
  remote_id TEXT, registered_at INTEGER, revoke_pending INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS v3_relay_rules_person ON v3_relay_rules(workspace, person, direction);
`;

/** Create the relay's local tables when they are missing. Safe to call on every start. */
export function ensureRelayTables(db: V3Db): void {
  db.exec(relayDdl);
}

/** One value in v3_meta, or null. */
export function relayMeta(db: V3Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM v3_meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

/** Set (value) or remove (null) one value in v3_meta. */
export function setRelayMeta(db: V3Db, key: string, value: string | null): void {
  if (value === null) db.prepare("DELETE FROM v3_meta WHERE key = ?").run(key);
  else db.prepare("INSERT INTO v3_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}
