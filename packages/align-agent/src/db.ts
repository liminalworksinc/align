import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { layout } from "./shared/layout.ts";

export const LEGACY_OUTBOX_KINDS = ["put_session", "post_epoch", "receipt", "stop_sharing", "delete_session"];
export const LEGACY_OUTBOX_SQL = LEGACY_OUTBOX_KINDS.map((kind) => `'${kind}'`).join(", ");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  local_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  native_id TEXT NOT NULL,
  cwd TEXT,
  started_at TEXT,
  last_active TEXT,
  api_key_env INTEGER NOT NULL DEFAULT 0,
  cloud_env INTEGER NOT NULL DEFAULT 0,
  hooked INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  last_source TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS root_turns (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  local_id TEXT NOT NULL,
  root_turn TEXT NOT NULL,
  ts TEXT NOT NULL,
  UNIQUE(local_id, root_turn)
);
CREATE TABLE IF NOT EXISTS epochs (
  epoch_id TEXT PRIMARY KEY,
  local_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  goal_id TEXT,
  starts_at TEXT NOT NULL,
  root_turn TEXT,
  cause TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  goal_version_at_start INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS epochs_by_session ON epochs(local_id, starts_at);
CREATE TABLE IF NOT EXISTS requests (
  request_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  local_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  ts TEXT,
  model TEXT NOT NULL,
  query_source TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  cache_write_unsplit INTEGER NOT NULL DEFAULT 0,
  counts_valid INTEGER NOT NULL DEFAULT 1,
  basis TEXT NOT NULL,
  est_list_usd_micros INTEGER,
  unpriced TEXT,
  price_table_version TEXT NOT NULL,
  source TEXT NOT NULL,
  root_turn TEXT,
  epoch_id TEXT,
  finalized INTEGER NOT NULL DEFAULT 1,
  harness_cost_usd_micros INTEGER,
  uploaded INTEGER NOT NULL DEFAULT 0,
  conflict INTEGER NOT NULL DEFAULT 0,
  retract_group TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_by_session ON requests(local_id, uploaded);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  dev INTEGER NOT NULL,
  ino INTEGER NOT NULL,
  size INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  prefix_len INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  state_json TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  rewrites INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sharing_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS directives (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  json TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS directive_sessions (
  directive_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY(directive_id, local_id)
);
CREATE TABLE IF NOT EXISTS shares (
  local_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  session_key TEXT NOT NULL,
  goal_id TEXT,
  state TEXT NOT NULL,
  alias TEXT,
  from_mode TEXT NOT NULL,
  suspended_at TEXT,
  stopped_at TEXT,
  created_at TEXT NOT NULL,
  accepted INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  conflicts INTEGER NOT NULL DEFAULT 0,
  goal_json TEXT,
  binding_epoch TEXT,
  binding_goal TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS pending_bindings (
  local_id TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  goal_id TEXT,
  goal_json TEXT,
  cause TEXT NOT NULL,
  directive_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  local_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS latches (
  local_id TEXT PRIMARY KEY,
  stopped INTEGER NOT NULL,
  directive_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL
);
-- REQ-002: requests sent to a session (one row per request and session) and goal holds on a session.
CREATE TABLE IF NOT EXISTS goal_requests (
  request_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  directive_id TEXT NOT NULL,
  type TEXT NOT NULL,
  json TEXT NOT NULL,
  state TEXT NOT NULL,
  answered_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(request_id, local_id)
);
CREATE TABLE IF NOT EXISTS holds (
  local_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  held INTEGER NOT NULL,
  json TEXT NOT NULL,
  directive_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY(local_id, goal_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS shares_by_key ON shares(session_key);
CREATE TABLE IF NOT EXISTS repo_aliases (
  workspace_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  alias TEXT NOT NULL,
  PRIMARY KEY(workspace_id, repo_root)
);
-- LIM-2510: one row per commit a shared, goal-bound session made. uploaded: 0 waiting, 1 sent, 2 the server refused it.
CREATE TABLE IF NOT EXISTS stamps (
  local_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  patch_id TEXT,
  epoch_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  goal_version INTEGER,
  model TEXT,
  at TEXT NOT NULL,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_id, commit_sha)
);
CREATE INDEX IF NOT EXISTS stamps_by_commit ON stamps(commit_sha);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS analysis_jobs (
  local_id TEXT NOT NULL,
  root TEXT NOT NULL,
  input TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_id, root)
);
CREATE TABLE IF NOT EXISTS analysis_results (
  local_id TEXT NOT NULL,
  root TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (local_id, root)
);
CREATE TABLE IF NOT EXISTS analysis_feedback (
  local_id TEXT NOT NULL,
  root TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('wrong','missed')),
  finding TEXT NOT NULL,
  version INTEGER,
  at TEXT NOT NULL,
  digest TEXT,
  PRIMARY KEY (local_id, root, kind, finding)
);
CREATE TABLE IF NOT EXISTS analysis_projection (local_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS analysis_copies (
  local_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  session_key TEXT NOT NULL,
  device TEXT NOT NULL,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_id, workspace, session_key, id)
);
CREATE TABLE IF NOT EXISTS analysis_decision_jobs (
  local_id TEXT NOT NULL,
  root TEXT NOT NULL,
  input TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  device TEXT NOT NULL,
  PRIMARY KEY (local_id, root)
);
CREATE TABLE IF NOT EXISTS goal_binding_history (
  local_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  person TEXT NOT NULL,
  folder TEXT NOT NULL,
  repo TEXT,
  branch TEXT,
  goal TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (local_id, workspace, person)
);
CREATE TABLE IF NOT EXISTS goal_suggestions (
  local_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('initial','move')),
  workspace TEXT NOT NULL,
  root TEXT NOT NULL,
  candidates TEXT NOT NULL,
  origin TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (local_id, stage)
);
CREATE TABLE IF NOT EXISTS goal_suggestion_feedback (
  local_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  reply TEXT NOT NULL,
  chosen TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (local_id, stage)
);
CREATE TABLE IF NOT EXISTS goal_suggestion_streaks (
  local_id TEXT PRIMARY KEY,
  binding TEXT NOT NULL,
  goal TEXT NOT NULL,
  root TEXT NOT NULL,
  count INTEGER NOT NULL
);
-- Questions this machine sent to a goal's owner (src/questions.ts): ids and a time. A question's state is kept in one
-- place, the local supervisor's ledger; "closed" only says this machine has nothing left to do about it.
CREATE TABLE IF NOT EXISTS owner_questions (
  id TEXT PRIMARY KEY,
  local_id TEXT NOT NULL,
  epoch_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  limit_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS owner_questions_by_session ON owner_questions(local_id, closed);
-- Until when nothing more is asked about a limit in one epoch ('' = any limit of its goal; NULL = for the whole epoch).
CREATE TABLE IF NOT EXISTS question_waits (
  epoch_id TEXT NOT NULL,
  limit_id TEXT NOT NULL,
  until INTEGER,
  PRIMARY KEY (epoch_id, limit_id)
);
CREATE TABLE IF NOT EXISTS gaps (reason TEXT PRIMARY KEY, n INTEGER NOT NULL);
-- Sessions whose files (src/hot.ts) are not written yet for what these rows say now. The change itself notes them, in its
-- own transaction, and writing the files clears them, so a stop or a resume whose process ended in between (a crash, a
-- kill, a power cut) is not lost: the next pass writes them (renderDue).
CREATE TABLE IF NOT EXISTS render_due (local_id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS latches_added AFTER INSERT ON latches BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS latches_changed AFTER UPDATE ON latches BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS latches_gone AFTER DELETE ON latches BEGIN INSERT OR IGNORE INTO render_due VALUES (OLD.local_id); END;
CREATE TRIGGER IF NOT EXISTS holds_added AFTER INSERT ON holds BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS holds_changed AFTER UPDATE ON holds BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS holds_gone AFTER DELETE ON holds BEGIN INSERT OR IGNORE INTO render_due VALUES (OLD.local_id); END;
CREATE TRIGGER IF NOT EXISTS shares_added AFTER INSERT ON shares BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS shares_changed AFTER UPDATE OF state, goal_id, goal_json, binding_epoch, binding_goal ON shares BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS shares_gone AFTER DELETE ON shares BEGIN INSERT OR IGNORE INTO render_due VALUES (OLD.local_id); END;
CREATE TRIGGER IF NOT EXISTS bindings_added AFTER INSERT ON pending_bindings BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS bindings_changed AFTER UPDATE ON pending_bindings BEGIN INSERT OR IGNORE INTO render_due VALUES (NEW.local_id); END;
CREATE TRIGGER IF NOT EXISTS bindings_gone AFTER DELETE ON pending_bindings BEGIN INSERT OR IGNORE INTO render_due VALUES (OLD.local_id); END;
`;

export type Db = DatabaseSync;

/**
 * node:sqlite, loaded on first use rather than by a static import, so an unsupported Node gets the CLI's own message
 * (src/node-version.ts) instead of a module error, and without the "SQLite is an experimental feature" warning Node
 * prints on loading it (the only warning silenced).
 */
function sqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (type === "ExperimentalWarning" && /SQLite/i.test(typeof warning === "string" ? warning : warning.message)) return;
    return (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
}

export function openDb(alignHome: string): Db {
  const file = layout.db(alignHome);
  const db = new (sqlite().DatabaseSync)(file, { timeout: 5000 });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF;");
  db.exec(SCHEMA);
  addColumns(db);
  // The previous sync loop claimed every kind from its outbox, including kinds it did not know.
  const previous = `kind NOT IN (${LEGACY_OUTBOX_SQL})`;
  if (db.prepare(`SELECT 1 FROM outbox WHERE ${previous} LIMIT 1`).get()) {
    tx(db, () => {
      db.exec(`INSERT INTO sharing_outbox(local_id, kind, payload, attempts, next_at, last_error, created_at)
        SELECT local_id, kind, payload, attempts, next_at, last_error, created_at FROM outbox WHERE ${previous} ORDER BY id;
        DELETE FROM outbox WHERE ${previous};`);
    });
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
  return db;
}

/** Columns added after a table was first created (CREATE TABLE IF NOT EXISTS leaves an existing table as it is). */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  // The offset of the server's clock that the epoch's start was sent with: its usage rows go up on the same one (C3-5).
  ["epochs", "wire_offset", "INTEGER"],
  // When the share the epoch belongs to ended (stopped, signed out, access lost): usage after it stays here (C5-1).
  ["epochs", "ends_at", "TEXT"],
  // What happened to a share (`ShareFacts`), for a notice worded when it is shown, from the state then (cycle 11).
  ["notices", "facts", "TEXT"],
  ["epochs", "origin", "TEXT"],
  ["root_turns", "first_hook_at", "TEXT"],
  ["pending_bindings", "origin", "TEXT"],
  ["analysis_copies", "server", "TEXT"],
  // The goal's limits when the epoch opened: only one unchanged since may be asked about (src/questions.ts).
  ["epochs", "limits", "TEXT"],
  // The speed a request ran at when not the standard one, for a price it gets later. Not in `source`, which goes up.
  ["requests", "speed", "TEXT"],
];

function addColumns(db: Db): void {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export function kvGet(db: Db, key: string): string | null {
  const r = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  return r ? r.value : null;
}

export function kvSet(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}

export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function bumpGap(db: Db, reason: string, n = 1): void {
  db.prepare("INSERT INTO gaps(reason,n) VALUES(?,?) ON CONFLICT(reason) DO UPDATE SET n=n+excluded.n").run(reason, n);
}

export const nowIso = (): string => new Date().toISOString();
