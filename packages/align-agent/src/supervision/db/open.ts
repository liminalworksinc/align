import { DatabaseSync, type StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ensureHome, lockFile } from "../paths.ts";
import { ledgerFaultOf, ledgerFaultText, noteLedgerFault } from "./ledger-fault.ts";
import { ADDED_COLUMNS, POST_MIGRATION, SCHEMA, SCHEMA_VERSION } from "./schema.ts";
import { commandPrefix, isTestCommand, isVerifyCommand } from "../engine/commands.ts";
import { isCodeFile } from "../engine/codefiles.ts";
import { rebuildRollups } from "../engine/rollup.ts";
import { isBroadPrefix } from "../engine/prefixes.ts";
import { scheduleFoldBackfill } from "../engine/maintenance.ts";
import { cleanPrompt } from "../engine/ingest.ts";

export type Db = DatabaseSync;

/**
 * Open (creating if needed) the Align database in WAL mode. The file is pre-created at 0600 so it is never readable by
 * other users, even for an instant; SQLite creates -wal and -shm with the main file's permissions, and they are
 * re-checked after the first write anyway.
 */
export function openDb(file: string): Db {
  const dir = path.dirname(file);
  ensureHome(dir);
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "a", 0o600));
  lockFile(file);
  return openChecked(file, false);
}

function initializeWritable(db: Db, file: string): void {
  // Free pages go back to the file system in small background steps (see vacuumSlice). The mode can only be chosen
  // before the first table exists; an existing database is converted by a full rewrite (v12, align compact).
  if (!(db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get())) db.exec("PRAGMA auto_vacuum=INCREMENTAL;");
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA temp_store=MEMORY;");
  db.exec(SCHEMA);
  migrate(db);
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  // Keep planner statistics current: without them a cold first brief over 100k+ events can take 5x longer.
  // Bounded ANALYZE: optimize on a multi-GB database would otherwise scan whole indexes and stall align-d for seconds.
  db.exec("PRAGMA analysis_limit=400; PRAGMA optimize=0x10002;");
  for (const suffix of ["-wal", "-shm"]) lockFile(file + suffix);
}

/**
 * Open an existing Align database for reading only, or return null when the file does not exist. It never creates the
 * file, never runs the schema or a migration and never writes, so a reader (align audit, align top --offline) leaves
 * the ledger as it found it and also works on an older schema: check hasTable and PRAGMA table_info before touching
 * newer tables or columns.
 */
export function openDbReadOnly(file: string): Db | null {
  if (!fs.existsSync(file)) return null;
  return openChecked(file, true);
}

/** The caller owns the connection only after initialization succeeds. */
function openChecked(file: string, readOnly: boolean): Db {
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  try {
    assertOwnDatabase(db, file);
    if (readOnly) db.exec("PRAGMA query_only=1;");
    else initializeWritable(db, file);
    return db;
  } catch (error) {
    try {
      if (db.isOpen) db.close();
    } catch {
      // Preserve the ownership or migration error that prevented opening.
    }
    const fault = ledgerFaultOf(error);
    if (fault === "damaged" || (fault && !readOnly)) throw Object.assign(new Error(ledgerFaultText(fault, file), { cause: error }), { errcode: (error as { errcode?: number }).errcode });
    throw error;
  }
}

/** Whether the database has a table with this name. */
export function hasTable(db: Db, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Refuse a database some other program (or an earlier, incompatible Align such as align-agent) created at this path:
 * CREATE TABLE IF NOT EXISTS would silently keep its tables and the indexes would fail or, worse, mix data.
 */
export function assertOwnDatabase(db: Db, file: string): void {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  if (!tables.length) return;
  const ours = tables.includes("meta") && (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined);
  if (!ours) {
    db.close();
    throw new Error(`${file} was created by another program (tables: ${tables.slice(0, 5).join(", ")}${tables.length > 5 ? ", ..." : ""}); Align will not modify it. Move it aside or set ALIGN_HOME to another folder.`);
  }
}

/** Add any columns an older database lacks, then the indexes over them, and record the schema version. */
export function migrate(db: Db): void {
  for (const c of ADDED_COLUMNS) {
    const cols = (db.prepare(`PRAGMA table_info(${c.table})`).all() as { name: string }[]).map((r) => r.name);
    if (!cols.includes(c.column)) db.exec(c.ddl);
  }
  admitOwnerQuestions(db); // v14: before the indexes, one of which is over a column it adds
  admitCliGuardBoundaries(db); // v15: widen permanent_boundaries.kind CHECK for CLI guard kinds
  db.exec(POST_MIGRATION);
  const stored = Number((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value ?? SCHEMA_VERSION);
  if (stored < 4) reclassifyCommands(db); // v3, v4: command classification rules changed
  if (stored < 5) clearNonCodeSpins(db); // v5: .jsonl and other data/doc files no longer count as untested code
  if (stored < 6) retailAntigravity(db); // v6: Antigravity parsing fixed; re-derive its transcript rows
  if (stored < 7) rereadRecentTranscripts(db); // v7: session goals (first genuine prompt) for recent sessions
  if (stored < 8) widenProjectSources(db); // v8: 'repo_name' bindings (default $0 grouping by repository)
  if (stored < 9) v9Hygiene(db); // v9: slim indexes, stale open calls, broad project prefixes, parser false positives
  if (stored < 9) rereadRecentTranscripts(db, 3); // v9: workers' latest replies and context fill for current sessions
  if (stored < 10) resetBroadFolderProjects(db); // v10: prefixes learned through a "/" or home project
  if (stored < 11) scheduleFoldBackfill(db); // v11: one row per tool call; align-d folds stored pairs in the background
  if (stored < 13) v13Reread(db); // v13: relayed messages out of user intent; Codex replies (the pre-filter missed them)
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version' AND CAST(value AS INTEGER) < ?").run(String(SCHEMA_VERSION), SCHEMA_VERSION);
  // After the schema version is recorded, so an interrupted VACUUM never repeats the data cleanup.
  if (stored < 9) compactIfLarge(db);
  if (stored < 12) enableIncrementalVacuum(db); // v12: freed space is returned in the background
}

/** SQLite's auto_vacuum setting: 0 none, 1 full, 2 incremental. */
export const autoVacuumMode = (db: Db): number => (db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;

/** v12: switch an existing database to incremental vacuum. That takes one full rewrite (VACUUM). */
function enableIncrementalVacuum(db: Db): void {
  if (autoVacuumMode(db) === 2) return;
  const t0 = performance.now();
  const mb = Math.round(((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count * (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size) / 1e6);
  if (mb >= 50) process.stderr.write(`align: rewriting the database once so freed space can be returned in the background (${mb} MB); this can take a minute\n`);
  compactDb(db);
  if (mb >= 50) process.stderr.write(`align: done in ${Math.round((performance.now() - t0) / 1000)} s\n`);
}

/**
 * v10: a project created for a broad folder ("Repository at /" or "Repository at ~") matched every folder through its
 * broad prefix, and each binding taught it that folder's root as a new prefix. Stripping the broad prefix (v9) left
 * those learned roots, which kept pulling unrelated repositories in. Clear such a project's prefixes and its
 * prefix-matched ("cache") bindings; bindings a person, supervisor or the folder-name default made stay.
 */
function resetBroadFolderProjects(db: Db): void {
  const ids = (db.prepare("SELECT project_id FROM projects WHERE description IN ('Repository at /', 'Repository at ~')").all() as { project_id: string }[]).map((r) => r.project_id);
  for (const id of ids) {
    db.prepare("UPDATE projects SET path_prefixes_json = '[]' WHERE project_id = ?").run(id);
    db.prepare("DELETE FROM workstream_projects WHERE project_id = ? AND source = 'cache'").run(id);
  }
}

/** Databases above this size are rewritten (VACUUM) once after the v9 index change, to return the freed space. */
export const VACUUM_ABOVE_BYTES = 250_000_000;

function compactIfLarge(db: Db): void {
  const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
  const size = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
  const free = (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
  if (pages * size <= VACUUM_ABOVE_BYTES || free * size < 50_000_000) return;
  const t0 = performance.now();
  process.stderr.write(`align: compacting the database once after the v9 index change (${Math.round((pages * size) / 1e6)} MB, ${Math.round((free * size) / 1e6)} MB free); this can take a minute\n`);
  compactDb(db);
  process.stderr.write(`align: compacted in ${Math.round((performance.now() - t0) / 1000)} s\n`);
}

/**
 * Checkpoint the WAL and rewrite the database without free pages (`align compact`), switching it to incremental vacuum
 * on the way. Returns the size before and after.
 */
export function compactDb(db: Db): { before_bytes: number; after_bytes: number } {
  const bytes = () => {
    const p = db.prepare("PRAGMA page_count").get() as { page_count: number };
    const z = db.prepare("PRAGMA page_size").get() as { page_size: number };
    return p.page_count * z.page_size;
  };
  const before_bytes = bytes();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.exec("PRAGMA auto_vacuum=INCREMENTAL;");
  db.exec("VACUUM;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  return { before_bytes, after_bytes: bytes() };
}

/**
 * v9 data hygiene, once:
 * - drop the three full-table indexes over exec_events.target (replaced by partial file_edit indexes in SCHEMA);
 * - delete open tool calls that cannot still be running (over a day old, or of sessions now idle or ended);
 * - strip "/", the home folder and OS roots from project prefixes, and unbind the workstreams such a prefix caught;
 * - clear outcome tails that were test source lines, and spin-loop flags and phantom edits from redirects the shell
 *   parser misread inside quoted scripts (targets such as ".../1e12:");
 * - re-flag custom test harnesses (python tests/x.py, gauntlet.sh, shasum -c) as verification runs.
 */
function v9Hygiene(db: Db): void {
  db.exec("DROP INDEX IF EXISTS ev_kind_ts; DROP INDEX IF EXISTS ev_repo_target; DROP INDEX IF EXISTS ev_session_target;");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM open_calls WHERE ts < ? OR session_id IN (SELECT session_id FROM sessions WHERE status IN ('idle','ended'))").run(Date.now() - 86_400_000);
    for (const p of db.prepare("SELECT project_id, path_prefixes_json FROM projects").all() as { project_id: string; path_prefixes_json: string }[]) {
      const cur = JSON.parse(p.path_prefixes_json) as string[];
      const keep = cur.filter((x) => !isBroadPrefix(x));
      if (keep.length === cur.length) continue;
      db.prepare("UPDATE projects SET path_prefixes_json = ? WHERE project_id = ?").run(JSON.stringify(keep), p.project_id);
      // Prefix-matched ("cache") bindings of a project left with no prefix came through the broad one.
      if (!keep.length) db.prepare("DELETE FROM workstream_projects WHERE project_id = ? AND source = 'cache'").run(p.project_id);
    }
    db.prepare("DELETE FROM workstream_projects WHERE project_id = 'root-nogit' AND source = 'cache' AND workstream_id <> 'root@nogit'").run();
    const tails = db.prepare("SELECT span_id, outcome_tail FROM exec_spans WHERE outcome_tail IS NOT NULL").all() as { span_id: string; outcome_tail: string }[];
    const clearTail = db.prepare("UPDATE exec_spans SET outcome_tail = NULL WHERE span_id = ?");
    for (const t of tails) if (/^\s*(test|it|describe)\s*\(/.test(t.outcome_tail)) clearTail.run(t.span_id);
    db.prepare("UPDATE exec_spans SET is_waste = 0, waste_reason = NULL WHERE waste_reason LIKE '%/1e12:%'").run();
    // Phantom edits: no real file name ends in ":" (a quoted script's "if v > 1e12:" read as a redirect).
    const phantom = db.prepare("SELECT event_id, ts, workstream_id, repo_root, harness, status, target FROM exec_events WHERE kind = 'file_edit' AND target GLOB '*:'").all() as any[];
    for (const e of phantom) {
      const day = Math.floor(e.ts / 86_400_000);
      db.prepare("UPDATE rollup_events SET n = n - 1 WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND kind = 'file_edit' AND status = ?").run(day, e.workstream_id, e.repo_root ?? "", e.harness, e.status);
      db.prepare("UPDATE rollup_edits SET n = n - 1 WHERE day = ? AND workstream_id = ? AND repo_root = ? AND harness = ? AND target = ?").run(day, e.workstream_id, e.repo_root ?? "", e.harness, e.target);
      db.prepare("DELETE FROM exec_events WHERE event_id = ?").run(e.event_id);
    }
    if (phantom.length) {
      db.prepare("DELETE FROM rollup_events WHERE n <= 0").run();
      db.prepare("DELETE FROM rollup_edits WHERE n <= 0").run();
      db.prepare("DELETE FROM collisions WHERE target GLOB '*:'").run();
    }
    const cands = db.prepare(
      "SELECT event_id, target FROM exec_events WHERE kind IN ('shell','git') AND is_verify = 0 AND (target LIKE '%.py%' OR target LIKE '%.sh%' OR target LIKE '%sum %')",
    ).all() as { event_id: number; target: string }[];
    const flag = db.prepare("UPDATE exec_events SET is_test = ?, is_verify = 1 WHERE event_id = ?");
    for (const r of cands) if (isVerifyCommand(r.target)) flag.run(isTestCommand(r.target) ? 1 : 0, r.event_id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

const STMT_CACHE = new WeakMap<Db, Map<string, StatementSync>>();

/** A prepared statement cached per connection: hot paths run the same SQL per event, and compiling it each time dominated. */
export function stmt(db: Db, sql: string): StatementSync {
  let m = STMT_CACHE.get(db);
  if (!m) STMT_CACHE.set(db, (m = new Map()));
  let st = m.get(sql);
  if (!st) {
    if (m.size > 1000) m.clear();
    st = db.prepare(sql);
    m.set(sql, st);
  }
  return st;
}

const LACKS = new WeakMap<Db, Map<string, RegExp | null>>();

/** stmt for readers: in a store that a newer align-d has not opened yet (openDbReadOnly), a column it lacks reads as null. */
export function readStmt(db: Db, table: "exec_events" | "sessions", sql: string): StatementSync {
  let m = LACKS.get(db);
  if (!m) LACKS.set(db, (m = new Map()));
  let lacks = m.get(table);
  if (lacks === undefined) {
    const has = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    const names = ADDED_COLUMNS.filter((c) => c.table === table && !has.has(c.column)).map((c) => c.column);
    m.set(table, (lacks = names.length ? new RegExp(`(?<!AS )\\b(${names.join("|")})\\b`, "g") : null));
  }
  return stmt(db, lacks ? sql.replace(lacks, "NULL") : sql);
}

/** v3: test/verify flags and command prefixes ignore heredoc bodies; recompute them for stored shell events. */
function reclassifyCommands(db: Db): void {
  const rows = db.prepare("SELECT event_id, target FROM exec_events WHERE kind IN ('shell','git') AND target IS NOT NULL").all() as { event_id: number; target: string }[];
  const upd = db.prepare("UPDATE exec_events SET is_test = ?, is_verify = ?, cmd_prefix = ? WHERE event_id = ?");
  db.exec("BEGIN");
  try {
    for (const r of rows) upd.run(isTestCommand(r.target) ? 1 : 0, isVerifyCommand(r.target) ? 1 : 0, commandPrefix(r.target), r.event_id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v5: edit-without-test spin loops on files that are not code, and prompts that were shell output, are cleared. */
function clearNonCodeSpins(db: Db): void {
  const spans = db.prepare("SELECT span_id, waste_reason, stats_json FROM exec_spans WHERE is_waste = 1 AND waste_reason LIKE '% edits to % within 15m%'").all() as { span_id: string; waste_reason: string; stats_json: string }[];
  const upd = db.prepare("UPDATE exec_spans SET is_waste = 0, waste_reason = NULL, kind = ? WHERE span_id = ?");
  for (const s of spans) {
    const file = /^\d+ edits to (.+) within 15m/.exec(s.waste_reason)?.[1];
    if (!file || isCodeFile(file)) continue;
    const st = JSON.parse(s.stats_json) as { tests?: number; edits?: number };
    upd.run(st.tests ? "edit_test_loop" : st.edits ? "editing" : "exploration", s.span_id);
  }
  db.prepare("UPDATE sessions SET latest_user_prompt = NULL, latest_user_prompt_at = NULL WHERE latest_user_prompt LIKE '<bash-%'").run();
}

/**
 * v6: Antigravity transcript rows were derived with a wrong conversation id, undecoded arguments and workstreams guessed
 * from ~/.gemini scratch paths. Drop the transcript-derived Antigravity rows (hook-captured rows stay), rebuild the
 * rollups, and let the tailer read those transcripts again from the start.
 */
function retailAntigravity(db: Db): void {
  const ids = (db.prepare("SELECT session_id FROM sessions WHERE harness = 'antigravity' AND capture_tier = 'watcher'").all() as { session_id: string }[]).map((r) => r.session_id);
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      for (const t of ["exec_events", "spend_events", "exec_spans", "open_calls", "session_steering_history", "spend_alerts", "guardrail_hits"]) db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(id);
      db.prepare("DELETE FROM collisions WHERE session_a = ? OR session_b = ?").run(id, id);
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(id);
    }
    db.prepare("DELETE FROM tail_files WHERE parser = 'antigravity'").run();
    if (ids.length) rebuildRollups(db);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v14: `owner_question` in the kind constraint, which SQLite can only change by a rebuild, and its two columns. */
function admitOwnerQuestions(db: Db): void {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'escalations'").get() as { sql: string } | undefined)?.sql ?? "";
  if (sql.includes("'owner_question'")) return;
  const columns = "escalation_id, session_id, harness, workstream_id, kind, question_text, options_json, context_span_id, status, answer_message_id, created_at, resolved_at";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE escalations_v14 (
      escalation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      harness TEXT NOT NULL,
      workstream_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('decision_fork','permission_block','clarification','owner_question')),
      question_text TEXT NOT NULL,
      options_json TEXT,
      context_span_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','dismissed')),
      answer_message_id TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      question_id TEXT,
      expires_at INTEGER
    );
    INSERT INTO escalations_v14 (${columns}) SELECT ${columns} FROM escalations ORDER BY rowid;
    DROP TABLE escalations;
    ALTER TABLE escalations_v14 RENAME TO escalations;
    CREATE INDEX IF NOT EXISTS escalations_status ON escalations(status, created_at);
    CREATE INDEX IF NOT EXISTS escalations_session ON escalations(session_id);`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v15: widen permanent_boundaries.kind CHECK to include the 4 CLI guard kinds while preserving all rows. */
function admitCliGuardBoundaries(db: Db): void {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'permanent_boundaries'").get() as { sql: string } | undefined)?.sql ?? "";
  if (
    !sql ||
    (sql.includes("'cli_hook_bypass'") &&
      sql.includes("'cli_permission_escalation'") &&
      sql.includes("'cli_cloud_escape'") &&
      sql.includes("'cli_capability_escalation'"))
  ) {
    return;
  }
  const columns = "boundary_id, kind, config_json, enforcement, active, created_by, created_at, expires_at, removed_at, removed_by, removed_proof_id";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE permanent_boundaries_v15 (
      boundary_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('require_approval_external_send','require_approval_public_push','deny_outbound_terms',
        'deny_em_dash_external','deny_secrets_and_local_paths','deny_destructive_shell',
        'cli_hook_bypass','cli_permission_escalation','cli_cloud_escape','cli_capability_escalation')),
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
    INSERT INTO permanent_boundaries_v15 (${columns}) SELECT ${columns} FROM permanent_boundaries ORDER BY rowid;
    DROP TABLE permanent_boundaries;
    ALTER TABLE permanent_boundaries_v15 RENAME TO permanent_boundaries;
    CREATE INDEX IF NOT EXISTS boundaries_active ON permanent_boundaries(active, kind);`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v8: SQLite cannot alter a CHECK constraint, so rebuild the (small) bindings table with the wider source list. */
function widenProjectSources(db: Db): void {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'workstream_projects'").get() as { sql: string } | undefined)?.sql ?? "";
  if (sql.includes("'repo_name'")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE workstream_projects_v8 (
      workstream_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id),
      source TEXT NOT NULL CHECK (source IN ('cache','git_common_dir','repo_name','decision_api','supervisor','human')),
      confidence REAL,
      decided_at INTEGER NOT NULL
    );
    INSERT INTO workstream_projects_v8 SELECT workstream_id, project_id, source, confidence, decided_at FROM workstream_projects;
    DROP TABLE workstream_projects;
    ALTER TABLE workstream_projects_v8 RENAME TO workstream_projects;
    CREATE INDEX IF NOT EXISTS workstream_projects_project ON workstream_projects(project_id);`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * v7: a session's goal is its first genuine prompt, which was never stored before. Re-read transcripts modified in the
 * last 7 days from the start; exec events and spend rows dedupe, so this only fills in goals (and newer pivots).
 * v9 reuses it (3 days) to fill in each current session's latest reply and context fill.
 */
function rereadRecentTranscripts(db: Db, days = 7): void {
  const rows = db.prepare("SELECT path FROM tail_files").all() as { path: string }[];
  const cutoff = Date.now() - days * 86_400_000;
  const del = db.prepare("DELETE FROM tail_files WHERE path = ?");
  for (const r of rows) {
    try {
      if (fs.statSync(r.path).mtimeMs >= cutoff) del.run(r.path);
    } catch {
      /* file gone: nothing to re-read */
    }
  }
}

/**
 * v13: prompts stored before relayed and handed-back messages were filtered (`<agent-message>`, "Another Claude
 * session sent a message", "Stop hook feedback:", continuation summaries) are cleaned or cleared, and those sessions'
 * transcripts re-read so the real latest prompt comes back. Codex rollouts from the last 3 days are re-read too: their
 * assistant replies were skipped by the line pre-filter. Events and spend dedupe, so only these fields change.
 */
function v13Reread(db: Db): void {
  const rows = db.prepare("SELECT session_id, transcript_path, latest_user_prompt, session_goal FROM sessions WHERE latest_user_prompt IS NOT NULL OR session_goal IS NOT NULL").all() as {
    session_id: string; transcript_path: string | null; latest_user_prompt: string | null; session_goal: string | null;
  }[];
  const reread = new Set<string>();
  const setPivot = db.prepare("UPDATE sessions SET latest_user_prompt = ?, latest_user_prompt_at = CASE WHEN ? IS NULL THEN NULL ELSE latest_user_prompt_at END WHERE session_id = ?");
  const setGoal = db.prepare("UPDATE sessions SET session_goal = ?, session_goal_at = CASE WHEN ? IS NULL THEN NULL ELSE session_goal_at END WHERE session_id = ?");
  for (const r of rows) {
    let changed = false;
    if (r.latest_user_prompt != null) {
      const c = cleanPrompt(r.latest_user_prompt);
      if (c !== r.latest_user_prompt) (setPivot.run(c, c, r.session_id), (changed = true));
    }
    if (r.session_goal != null) {
      const c = cleanPrompt(r.session_goal);
      if (c !== r.session_goal) (setGoal.run(c, c, r.session_id), (changed = true));
    }
    if (changed && r.transcript_path) reread.add(r.transcript_path);
  }
  const del = db.prepare("DELETE FROM tail_files WHERE path = ?");
  const cutoff = Date.now() - 3 * 86_400_000;
  for (const t of db.prepare("SELECT path FROM tail_files").all() as { path: string }[]) {
    if (reread.has(t.path)) {
      del.run(t.path);
      continue;
    }
    if (!path.basename(t.path).startsWith("rollout-")) continue;
    try {
      if (fs.statSync(t.path).mtimeMs >= cutoff) del.run(t.path);
    } catch {
      /* file gone */
    }
  }
}

export function journalMode(db: Db): string {
  return String((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode);
}

/** Run fn inside a write transaction (BEGIN IMMEDIATE), rolling back on throw. Nested calls join the outer one. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    noteLedgerFault(db, err);
    // After a full disk or a disk error SQLite has already rolled back, and a second one would hide the error.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}
