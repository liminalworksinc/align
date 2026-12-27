// Schema v14 (Mission Control): fresh databases, in-place upgrade from v13, every CHECK, and the read-only opener.
// All repos, missions, sessions, people and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasTable, openDb, openDbReadOnly, type Db } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { pruneMissionControl, pruneStale, sweep } from "../../src/supervision/engine/compactor.ts";
import { DEFERRED_PAGE_SQL, MODEL_CHECK_SQL, registerCallerFolder } from "../../src/supervision/engine/dispatch.ts";
import { MC_T0 as T0, missionIdFor, seedEvent, seedMission, seedPendingSend, seedSession } from "./mc-support/fixtures.ts";
import { tmpDir } from "./helpers.ts";

const NEW_TABLES = ["missions", "handoff_packets", "scope_modes", "permanent_boundaries", "external_actions", "lanes", "watches",
  "notifications", "fleet_state", "audit_snapshots", "human_confirmations", "dispatches", "remote_tokens", "failovers"];
const NEW_COLUMNS: [string, string][] = [
  ["exec_spans", "poll_count"], ["exec_spans", "max_file_edits"], ["exec_spans", "thrashed_file"], ["exec_events", "verify_tail"],
  ["sessions", "mission_id"], ["sessions", "compaction_count"], ["sessions", "pr_number"], ["sessions", "ticket_id"],
  ["sessions", "transcript_bytes"], ["sessions", "pause_origin"], ["sessions", "paused_by"], ["mailbox_messages", "origin"],
  ["sessions", "handoff_sha"], ["sessions", "handoff_at"], ["sessions", "handoff_retry_hash"], ["sessions", "proof_gate_retries"], ["sessions", "proof_gate_state"],
  ["sessions", "proof_gate_at"], ["mailbox_messages", "from_harness"], ["mailbox_messages", "from_cwd"],
  ["sessions", "missed_calls"], ["sessions", "missed_from"], ["sessions", "missed_to"], ["exec_events", "checkout"], ["exec_events", "check_dirs"],
];
const POST_MIGRATION_INDEXES = ["sessions_handoff_retry", "sessions_by_mission", "spans_thrash", "spans_ws_repo", "ev_control_err", "ev_ws_checkout", "ev_checkout", "mailbox_peer_rate"];

function tmpFile(): string {
  return path.join(tmpDir("align-mc-schema-"), ".align", "align.db");
}
const columns = (db: Db | DatabaseSync, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const version = (db: Db | DatabaseSync): string => (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
const indexes = (db: Db | DatabaseSync): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);
const masterText = (db: Db | DatabaseSync): string =>
  JSON.stringify(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name").all());
const sha = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Turn a freshly created v15 file into the shape a v13 build left: no v14/v15 tables, columns or indexes, version 13. */
function makeV13(file: string): void {
  const raw = new DatabaseSync(file);
  for (const i of POST_MIGRATION_INDEXES) raw.exec(`DROP INDEX ${i}`);
  for (const t of [...NEW_TABLES, "launches", "lane_ui_evidence"]) raw.exec(`DROP TABLE ${t}`);
  for (const [t, c] of NEW_COLUMNS) raw.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
  raw.exec("UPDATE meta SET value = '13' WHERE key = 'schema_version'");
  raw.close();
}

function insert(db: Db, table: string, row: Record<string, string | number | null>): void {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
}
const CHECK = /CHECK constraint failed/;

let ids = 0;
const id = (prefix: string): string => `${prefix}${(++ids).toString(16).padStart(16, "0")}`;

// A valid row for each new table; each case overrides one or two fields.
const valid = {
  scope_modes: (o: Record<string, string | number | null> = {}) => ({ mode_id: id("sm_"), scope: "mission", target_id: missionIdFor("slug:relay-refactor"), mode: "draft_only", set_by: "human_cli", created_at: T0, ...o }),
  lanes: (o: Record<string, string | number | null> = {}) => {
    const n = ++ids;
    return { lane_id: `ln_lane-${n}`, mission_id: missionIdFor("slug:relay-refactor"), repo_root: "/synthetic/relay-refactor", worktree_path: `/synthetic/relay-refactor.worktrees/lane-${n}`, git_branch: `lane/lane-${n}`, base_branch: "main", port_start: 4100, port_end: 4109, created_at: T0, updated_at: T0, ...o };
  },
  watches: (o: Record<string, string | number | null> = {}) => ({ watch_id: id("wt_"), kind: "pid", label: "synthetic build", target_json: '{"pid":4242}', created_by: "agent_mcp", created_at: T0, expires_at: T0 + 3_600_000, ...o }),
  handoff: (o: Record<string, string | number | null> = {}) => ({ packet_key: `ms:${id("ms_")}`, packet_sha256: "0".repeat(64), packet_json: "{}", packet_md: "", updated_at: T0, ...o }),
  confirmation: (o: Record<string, string | number | null> = {}) => ({ confirmation_id: id("hc_"), kind: "mission_pass", what: "{}", scope_sha256: "0".repeat(64), actor: "human_cli", method: "touch_id", decision_payload: "{}", decision_signature: "synthetic-signature", decided_at: T0, created_at: T0, ...o }),
  mailbox: (o: Record<string, string | number | null> = {}) => ({ message_id: id("msg_"), to_session_id: "ses_synthetic_1", mode: "next_turn", body: "Synthetic message.", body_sha256: "0".repeat(64), created_at: T0, ...o }),
  notification: (o: Record<string, string | number | null> = {}) => ({ notif_id: id("nt_"), dedupe_key: "synthetic", source_type: "attention", severity: "low", title: "Synthetic title", body: "Synthetic body.", channel: "terminal", created_at: T0, ...o }),
  dispatch: (o: Record<string, string | number | null> = {}) => ({ dispatch_id: id("dp_"), mission_id: missionIdFor("slug:relay-refactor"), harness: "codex", task_sha256: "0".repeat(64), task: "Synthetic task.", rung: "mailbox", state: "queued", created_at: T0, updated_at: T0, ...o }),
  token: (o: Record<string, string | number | null> = {}) => ({ token_hash: id("tok_"), transport: "slack", action_kind: "test", action_id: id("ea_"), payload_sha256: "0".repeat(64), allowed_json: "[]", expires_at: T0 + 300_000, created_at: T0, ...o }),
  failover: (o: Record<string, string | number | null> = {}) => ({ failover_id: id("fo_"), session_id: "ses_synthetic_1", from_harness: "claude-code", reason: "usage_limit", status: "prompted", created_at: T0, ...o }),
  boundary: (o: Record<string, string | number | null> = {}) => ({ boundary_id: id("pb_"), kind: "deny_destructive_shell", created_at: T0, ...o }),
  snapshot: (o: Record<string, string | number | null> = {}) => ({ snapshot_id: id("au_"), window_key: "resources", from_ts: T0, to_ts: T0, summary_json: "{}", created_at: T0, ...o }),
};
const approved = { status: "approved", approved_by: "human_cli", approval_proof_id: "hc_0000000000000001", approval_method: "touch_id", approved_at: T0 };

test("a fresh database has every v14 table, column and index, the fleet_state seed and version 15", () => {
  const file = tmpFile();
  const db = openDb(file);
  assert.equal(SCHEMA_VERSION, 15);
  assert.equal(NEW_TABLES.length, 14);
  assert.equal(NEW_COLUMNS.length, 25);
  for (const t of NEW_TABLES) assert.ok(hasTable(db, t), t);
  for (const [t, c] of NEW_COLUMNS) assert.ok(columns(db, t).includes(c), `${t}.${c}`);
  for (const i of POST_MIGRATION_INDEXES) assert.ok(indexes(db).includes(i), i);
  assert.deepEqual((db.prepare("SELECT id, on_a_call, updated_at FROM fleet_state").all() as object[]).map((r) => ({ ...r })), [{ id: 1, on_a_call: 0, updated_at: 0 }]);
  assert.equal((db.prepare("SELECT paused_by_call_json AS j FROM fleet_state").get() as { j: string }).j, "[]");
  assert.equal(version(db), "15");
  // New columns read back with their defaults on a row written without them.
  const s = seedSession(db, { session_id: "ses_defaults" });
  const row = db.prepare("SELECT mission_id, compaction_count, transcript_bytes, proof_gate_retries, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(s.session_id) as object;
  assert.deepEqual({ ...row }, { mission_id: null, compaction_count: 0, transcript_bytes: 0, proof_gate_retries: 0, pause_origin: null, paused_by: null });
  db.close();
  // Reopening seeds nothing twice.
  const again = openDb(file);
  assert.equal((again.prepare("SELECT COUNT(*) AS n FROM fleet_state").get() as { n: number }).n, 1);
  again.close();
});

test("the dispatch tick's deferred and model-check reads search partial indexes, never scan every past dispatch", () => {
  const file = tmpFile();
  const db = openDb(file);
  registerCallerFolder(db);
  const plan = (sql: string, params: number): string[] =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<number>(params).fill(0)) as { detail: string }[]).map((r) => r.detail);
  const deferred = plan(DEFERRED_PAGE_SQL, 5);
  assert.ok(deferred.some((d) => /^SEARCH d USING INDEX dispatches_deferred\b/.test(d)), deferred.join("\n"));
  assert.ok(!deferred.some((d) => /^SCAN d\b|TEMP B-TREE/.test(d)), deferred.join("\n"));
  const models = plan(MODEL_CHECK_SQL, 1);
  assert.ok(models.some((d) => /^SEARCH d USING INDEX dispatches_model_check\b/.test(d)), models.join("\n"));
  assert.ok(!models.some((d) => /^SCAN d\b|TEMP B-TREE/.test(d)), models.join("\n"));
  // The deferred-task rate limit (dispatch.ts) reads through the same index.
  const rate = plan("SELECT COUNT(*) AS n FROM dispatches WHERE state = 'spawn_deferred' AND created_at > ? AND from_session_id = ?", 2);
  assert.ok(rate.some((d) => d.includes("dispatches_deferred")), rate.join("\n"));
  db.close();
  // A v14 database made before these indexes gets them on its next open.
  const raw = new DatabaseSync(file);
  raw.exec("DROP INDEX dispatches_deferred; DROP INDEX dispatches_model_check;");
  raw.close();
  const again = openDb(file);
  for (const i of ["dispatches_deferred", "dispatches_model_check"]) assert.ok(indexes(again).includes(i), i);
  again.close();
});

test("a v14 ledger made before fleet_state.on_a_call_by gains the column on open, and a call already on is kept (additive, D12)", () => {
  const file = tmpFile();
  const raw0 = openDb(file);
  raw0.prepare("UPDATE fleet_state SET on_a_call = 1, on_a_call_since = 1700000000000 WHERE id = 1").run();
  raw0.close();
  const raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE fleet_state DROP COLUMN on_a_call_by");
  assert.ok(!columns(raw, "fleet_state").includes("on_a_call_by"));
  raw.close();
  const db = openDb(file);
  assert.ok(columns(db, "fleet_state").includes("on_a_call_by"));
  assert.equal(version(db), "15", "upgraded to schema version 15");
  const row = db.prepare("SELECT on_a_call, on_a_call_since, on_a_call_by FROM fleet_state WHERE id = 1").get() as object;
  assert.deepEqual({ ...row }, { on_a_call: 1, on_a_call_since: 1700000000000, on_a_call_by: null });
  db.close();
});

test("a v14 ledger made before dispatches.from_session_id gains the column on open, rows kept (additive, D12)", () => {
  const file = tmpFile();
  const first = openDb(file);
  insert(first, "dispatches", valid.dispatch({ dispatch_id: "dp_00000000000000a1", from_harness: "codex", from_cwd: "/synthetic/relay-refactor" }));
  first.close();
  const raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE dispatches DROP COLUMN from_session_id");
  assert.ok(!columns(raw, "dispatches").includes("from_session_id"));
  raw.close();
  const db = openDb(file);
  assert.ok(columns(db, "dispatches").includes("from_session_id"));
  assert.equal(version(db), "15", "upgraded to schema version 15");
  const row = db.prepare("SELECT dispatch_id, from_harness, from_session_id FROM dispatches").get() as object;
  assert.deepEqual({ ...row }, { dispatch_id: "dp_00000000000000a1", from_harness: "codex", from_session_id: null });
  db.close();
});

test("a v13 database upgrades in place: rows kept, v14 objects added, and a third open changes nothing", () => {
  const file = tmpFile();
  openDb(file).close();
  makeV13(file);
  const raw = new DatabaseSync(file);
  assert.ok(!columns(raw, "sessions").includes("mission_id"));
  assert.equal(version(raw), "13");
  raw.exec(`INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at)
    VALUES ('ses_v13', 'claude-code', 'native', '/synthetic/relay-refactor', 'main', 'relay-refactor@main', '/synthetic/relay-refactor', 'active', ${T0}, ${T0})`);
  raw.exec(`INSERT INTO exec_spans (span_id, session_id, harness, workstream_id, started_at, ended_at, kind, status, files_edited_json)
    VALUES ('span_v13', 'ses_v13', 'claude-code', 'relay-refactor@main', ${T0}, ${T0 + 60_000}, 'editing', 'done', '["/synthetic/relay-refactor/src/a.ts"]')`);
  raw.exec(`INSERT INTO mailbox_messages (message_id, to_session_id, mode, body, body_sha256, created_at)
    VALUES ('msg_v13', 'ses_v13', 'next_turn', 'Synthetic note from a v13 build.', '${"0".repeat(64)}', ${T0})`);
  raw.close();

  const db = openDb(file);
  for (const t of NEW_TABLES) assert.ok(hasTable(db, t), t);
  for (const [t, c] of NEW_COLUMNS) assert.ok(columns(db, t).includes(c), `${t}.${c}`);
  for (const i of POST_MIGRATION_INDEXES) assert.ok(indexes(db).includes(i), i);
  assert.equal(version(db), "15");
  assert.deepEqual({ ...(db.prepare("SELECT id, on_a_call, updated_at FROM fleet_state").get() as object) }, { id: 1, on_a_call: 0, updated_at: 0 });
  const s = db.prepare("SELECT session_id, workstream_id, started_at, mission_id, compaction_count, transcript_bytes, proof_gate_retries, pause_origin FROM sessions WHERE session_id = 'ses_v13'").get() as object;
  assert.deepEqual({ ...s }, { session_id: "ses_v13", workstream_id: "relay-refactor@main", started_at: T0, mission_id: null, compaction_count: 0, transcript_bytes: 0, proof_gate_retries: 0, pause_origin: null });
  const span = db.prepare("SELECT span_id, ended_at, files_edited_json, poll_count, max_file_edits, thrashed_file FROM exec_spans WHERE span_id = 'span_v13'").get() as object;
  assert.deepEqual({ ...span }, { span_id: "span_v13", ended_at: T0 + 60_000, files_edited_json: '["/synthetic/relay-refactor/src/a.ts"]', poll_count: 0, max_file_edits: 0, thrashed_file: null });
  const m = db.prepare("SELECT body, origin FROM mailbox_messages WHERE message_id = 'msg_v13'").get() as object;
  assert.deepEqual({ ...m }, { body: "Synthetic note from a v13 build.", origin: null });
  // The CHECKs added with ALTER TABLE hold on the upgraded file too.
  assert.throws(() => db.prepare("UPDATE sessions SET pause_origin = 'bogus' WHERE session_id = 'ses_v13'").run(), CHECK);
  assert.throws(() => db.prepare("UPDATE mailbox_messages SET origin = 'person' WHERE message_id = 'msg_v13'").run(), CHECK);
  const before = masterText(db);
  db.close();

  const third = openDb(file);
  assert.equal(masterText(third), before);
  assert.equal(version(third), "15");
  assert.equal((third.prepare("SELECT COUNT(*) AS n FROM fleet_state").get() as { n: number }).n, 1);
  third.close();
});

test("CHECK constraints reject what only a person, or nobody, may write", () => {
  const db = openDb(tmpFile());
  // scope_modes
  insert(db, "scope_modes", valid.scope_modes());
  assert.throws(() => insert(db, "scope_modes", valid.scope_modes({ set_by: "agent" })), CHECK);
  assert.throws(() => insert(db, "scope_modes", valid.scope_modes({ set_by: "agent_mcp" })), CHECK, "agent row without expires_at");
  insert(db, "scope_modes", valid.scope_modes({ set_by: "agent_mcp", expires_at: T0 + 3_600_000 }));
  assert.throws(() => insert(db, "scope_modes", valid.scope_modes({ mode: "unrestricted" })), CHECK, "unrestricted without proof");
  assert.throws(() => insert(db, "scope_modes", valid.scope_modes({ mode: "unrestricted", set_by: "agent_mcp", proof_id: "hc_1", expires_at: T0 + 1 })), CHECK, "unrestricted by an agent");
  assert.throws(() => insert(db, "scope_modes", valid.scope_modes({ set_via: "slack" })), CHECK, "set_via without human_remote");
  // external_actions
  seedPendingSend(db);
  assert.throws(() => seedPendingSend(db, { approved_by: "agent_mcp" }), CHECK);
  assert.throws(() => seedPendingSend(db, { approved_by: "human_cli", approved_via: "slack" }), CHECK, "approved_via with human_cli");
  assert.throws(() => seedPendingSend(db, { ...approved, approval_proof_id: null }), CHECK, "approved without proof");
  assert.throws(() => seedPendingSend(db, { ...approved, approved_at: null }), CHECK, "approved without a time");
  assert.throws(() => seedPendingSend(db, { channel: "fax" }), CHECK);
  assert.throws(() => seedPendingSend(db, { approval_method: "typed_phrase" }), CHECK);
  // lanes
  insert(db, "lanes", valid.lanes());
  assert.throws(() => insert(db, "lanes", valid.lanes({ port_start: 3000, port_end: 3200 })), CHECK, "range holding 3100");
  assert.throws(() => insert(db, "lanes", valid.lanes({ port_start: 3100, port_end: 3100 })), CHECK);
  assert.throws(() => insert(db, "lanes", valid.lanes({ port_start: 80, port_end: 90 })), CHECK, "privileged ports");
  assert.throws(() => insert(db, "lanes", valid.lanes({ port_start: 5000, port_end: 4999 })), CHECK, "end before start");
  // sessions (added columns)
  const s = seedSession(db);
  assert.throws(() => db.prepare("UPDATE sessions SET pause_origin = 'bogus' WHERE session_id = ?").run(s.session_id as string), CHECK);
  assert.throws(() => db.prepare("UPDATE sessions SET paused_by = 'agent' WHERE session_id = ?").run(s.session_id as string), CHECK);
  // watches
  assert.throws(() => insert(db, "watches", valid.watches({ kind: "cmd_exit", created_by: "agent_mcp" })), CHECK);
  insert(db, "watches", valid.watches({ kind: "cmd_exit", created_by: "human_cli" }));
  // handoff_packets: the JSON cap is in bytes, not characters
  insert(db, "handoff_packets", valid.handoff({ packet_json: "x".repeat(2400) }));
  assert.throws(() => insert(db, "handoff_packets", valid.handoff({ packet_json: "x".repeat(2401) })), CHECK);
  insert(db, "handoff_packets", valid.handoff({ packet_json: "\u00e9".repeat(1200) }));
  assert.throws(() => insert(db, "handoff_packets", valid.handoff({ packet_json: "\u00e9".repeat(1201) })), CHECK, "2,402 bytes in 1,201 characters");
  assert.throws(() => insert(db, "handoff_packets", valid.handoff({ packet_md: "y".repeat(2201) })), CHECK);
  // human_confirmations
  assert.throws(() => insert(db, "human_confirmations", valid.confirmation({ actor: "human_remote", method: "touch_id" })), CHECK);
  assert.throws(() => insert(db, "human_confirmations", valid.confirmation({ actor: "human_cli", method: "remote_token" })), CHECK);
  assert.throws(() => insert(db, "human_confirmations", valid.confirmation({ actor: "agent_mcp" })), CHECK);
  assert.throws(() => insert(db, "human_confirmations", valid.confirmation({ via: "slack" })), CHECK, "via without human_remote");
  // missions
  seedMission(db);
  assert.throws(() => seedMission(db, { title: "relay-refactor-2", verify_cmd: "npm test", verify_cmd_set_by: "human_cli" }), CHECK, "person verify_cmd without proof");
  assert.throws(() => seedMission(db, { title: "relay-refactor-3", mission_pass_until: T0 + 1, mission_pass_set_by: "human_cli" }), CHECK, "pass without proof");
  assert.throws(() => seedMission(db, { title: "relay-refactor-4", mission_pass_set_by: "agent_mcp" }), CHECK);
  assert.throws(() => seedMission(db, { title: "relay-refactor-5", status: "running" }), CHECK);
  // mailbox_messages (added column)
  assert.throws(() => insert(db, "mailbox_messages", valid.mailbox({ origin: "person" })), CHECK);
  // permanent_boundaries: deactivating needs a person and a proof
  assert.throws(() => insert(db, "permanent_boundaries", valid.boundary({ active: 0 })), CHECK);
  assert.throws(() => insert(db, "permanent_boundaries", valid.boundary({ active: 0, removed_at: T0, removed_by: "agent_mcp", removed_proof_id: "hc_1" })), CHECK);
  // fleet_state has one row only
  assert.throws(() => insert(db, "fleet_state", { id: 2, on_a_call: 0, updated_at: T0 }), CHECK);
  db.close();
});

test("CHECK constraints accept every status, channel, source and actor value", () => {
  const db = openDb(tmpFile());
  for (const [i, status] of ["active", "waiting_human", "stalled", "paused", "done", "archived"].entries()) seedMission(db, { title: `relay-refactor-${i}`, status });
  seedMission(db, { title: "relay-refactor-person-cmd", verify_cmd: "./scripts/check.sh", verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0000000000000001" });
  for (const by of ["agent_mcp", "agent_cli", "repo_file"]) seedMission(db, { title: `relay-refactor-${by}`, verify_cmd: "npm test", verify_cmd_set_by: by });
  for (const by of ["human_cli", "human_ui", "human_remote"]) seedMission(db, { title: `relay-refactor-pass-${by}`, mission_pass_until: T0 + 1, mission_pass_set_by: by, mission_pass_proof_id: "hc_1" });
  for (const via of ["slack", "teams", "telegram"]) seedMission(db, { title: `relay-refactor-via-${via}`, mission_pass_until: T0 + 1, mission_pass_set_by: "human_remote", mission_pass_via: via, mission_pass_proof_id: "hc_1" });

  const statuses = ["drafted", "pending_approval", "approved", "sent", "unconfirmed", "blocked", "failed", "denied", "expired"];
  for (const status of statuses) seedPendingSend(db, status === "approved" ? approved : { status });
  for (const via of ["slack", "teams", "telegram"]) seedPendingSend(db, { ...approved, approved_by: "human_remote", approved_via: via, approval_method: "remote_token" });
  for (const method of ["touch_id", "tty_ed25519", "remote_token"]) seedPendingSend(db, { ...approved, approval_method: method });
  const channels = ["email", "slack", "chat", "github_pr", "github_push", "gdrive", "linkedin", "buffer", "form", "cloud_vm", "package_registry", "deploy", "calendar", "issue_tracker", "other"];
  for (const channel of channels) seedPendingSend(db, { channel });
  assert.equal((db.prepare("SELECT COUNT(DISTINCT status) AS n FROM external_actions").get() as { n: number }).n, 9);

  for (const scope of ["session", "mission", "workstream", "repo"]) insert(db, "scope_modes", valid.scope_modes({ scope }));
  for (const mode of ["design_only", "draft_only", "gated"]) insert(db, "scope_modes", valid.scope_modes({ mode }));
  insert(db, "scope_modes", valid.scope_modes({ mode: "unrestricted", proof_id: "hc_1" }));
  for (const set_by of ["human_cli", "human_ui", "human_remote", "auto_policy"]) insert(db, "scope_modes", valid.scope_modes({ set_by }));
  for (const set_by of ["agent_mcp", "agent_cli"]) insert(db, "scope_modes", valid.scope_modes({ set_by, expires_at: T0 + 1 }));
  for (const ended_by of ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli"]) insert(db, "scope_modes", valid.scope_modes({ active: 0, ended_at: T0, ended_by }));

  const kinds = ["require_approval_external_send", "require_approval_public_push", "deny_outbound_terms", "deny_em_dash_external", "deny_secrets_and_local_paths", "deny_destructive_shell"];
  for (const kind of kinds) insert(db, "permanent_boundaries", valid.boundary({ kind }));
  for (const enforcement of ["block", "approve", "observe"]) insert(db, "permanent_boundaries", valid.boundary({ enforcement }));
  for (const created_by of ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_policy"]) insert(db, "permanent_boundaries", valid.boundary({ created_by }));
  insert(db, "permanent_boundaries", valid.boundary({ expires_at: T0 + 8 * 3_600_000 }));
  for (const removed_by of ["human_cli", "human_ui", "human_remote"]) insert(db, "permanent_boundaries", valid.boundary({ active: 0, removed_at: T0, removed_by, removed_proof_id: "hc_1" }));

  for (const status of ["active", "verified", "landed", "abandoned"]) insert(db, "lanes", valid.lanes({ status }));
  insert(db, "lanes", valid.lanes({ port_start: 3101, port_end: 3200 }));

  const watchKinds = ["pid", "file_mtime", "file_regex", "github_pr", "github_ci", "session_done", "session_idle", "cloud_vm_lease", "colab_lease"];
  for (const kind of watchKinds) insert(db, "watches", valid.watches({ kind }));
  for (const status of ["active", "triggered", "failed", "cancelled", "expired"]) insert(db, "watches", valid.watches({ status }));
  for (const created_by of ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_watcher"]) insert(db, "watches", valid.watches({ created_by }));

  const sources = ["attention", "watch", "circuit_breaker", "boundary_approval", "resource_guard", "daily_brief", "failover", "model_mismatch"];
  for (const source_type of sources) insert(db, "notifications", valid.notification({ source_type }));
  for (const severity of ["high", "medium", "low"]) insert(db, "notifications", valid.notification({ severity }));
  for (const channel of ["desktop", "slack", "teams", "telegram", "terminal", "webhook"]) insert(db, "notifications", valid.notification({ channel }));
  for (const status of ["queued", "sent", "suppressed", "failed"]) insert(db, "notifications", valid.notification({ status }));

  for (const kind of ["mission_pass", "mode_relax", "boundary_remove", "action_approve", "fleet_resume", "cli_override"]) insert(db, "human_confirmations", valid.confirmation({ kind }));
  for (const actor of ["human_cli", "human_ui"]) for (const method of ["touch_id", "tty_ed25519"]) insert(db, "human_confirmations", valid.confirmation({ actor, method }));
  for (const via of ["slack", "teams", "telegram"]) insert(db, "human_confirmations", valid.confirmation({ actor: "human_remote", method: "remote_token", via }));

  for (const rung of ["mailbox", "wake", "spawn", "deferred"]) insert(db, "dispatches", valid.dispatch({ rung }));
  for (const state of ["queued", "delivered", "spawning", "spawned", "spawn_failed", "spawn_deferred", "linked"]) insert(db, "dispatches", valid.dispatch({ state }));
  for (const requested_tier of ["frontier", "standard", "fast"]) insert(db, "dispatches", valid.dispatch({ requested_tier }));

  for (const transport of ["slack", "teams", "telegram"]) insert(db, "remote_tokens", valid.token({ transport }));
  for (const action_kind of ["external_action", "failover", "watch", "relax", "test"]) insert(db, "remote_tokens", valid.token({ action_kind }));

  for (const reason of ["usage_limit", "overload"]) insert(db, "failovers", valid.failover({ reason }));
  for (const status of ["prompted", "dispatched", "held", "failed", "no_target"]) insert(db, "failovers", valid.failover({ status }));
  for (const decided_by of ["human_cli", "human_remote", "auto"]) insert(db, "failovers", valid.failover({ decided_by }));
  for (const decided_via of ["slack", "teams", "telegram"]) insert(db, "failovers", valid.failover({ decided_via }));

  for (const window_key of ["resources", "7d", "day:2026-11-20"]) insert(db, "audit_snapshots", valid.snapshot({ window_key }));

  const s = seedSession(db);
  for (const origin of ["manual", "on_a_call", "breaker", "fleet_all"]) db.prepare("UPDATE sessions SET pause_origin = ? WHERE session_id = ?").run(origin, s.session_id as string);
  for (const by of ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_policy"]) db.prepare("UPDATE sessions SET paused_by = ? WHERE session_id = ?").run(by, s.session_id as string);
  insert(db, "mailbox_messages", valid.mailbox({ origin: "agent_peer", from_session_id: "ses_synthetic_2" }));
  assert.equal((db.prepare("SELECT pause_origin, paused_by FROM sessions WHERE session_id = ?").get(s.session_id as string) as { pause_origin: string }).pause_origin, "fleet_all");
  db.close();
});

test("a live lane owns its worktree path; a landed or abandoned lane frees it", () => {
  const db = openDb(tmpFile());
  const path1 = "/synthetic/relay-refactor.worktrees/shared";
  insert(db, "lanes", valid.lanes({ worktree_path: path1 }));
  assert.throws(() => insert(db, "lanes", valid.lanes({ worktree_path: path1 })), /UNIQUE constraint failed/);
  db.prepare("UPDATE lanes SET status = 'landed' WHERE worktree_path = ?").run(path1);
  insert(db, "lanes", valid.lanes({ worktree_path: path1 }));
  db.close();
});

test("openDbReadOnly returns null for a missing file, reads an older ledger without migrating, and never writes", () => {
  const file = tmpFile();
  assert.equal(openDbReadOnly(file), null);
  assert.ok(!fs.existsSync(file));

  openDb(file).close();
  makeV13(file);
  const bytes = sha(file);
  const db = openDbReadOnly(file);
  assert.ok(db);
  assert.equal(version(db), "13");
  assert.ok(hasTable(db, "sessions"));
  assert.ok(!hasTable(db, "missions"));
  assert.ok(!columns(db, "sessions").includes("mission_id"));
  assert.throws(() => db.prepare("UPDATE meta SET value = '14' WHERE key = 'schema_version'").run(), /readonly|read-only|query_only/i);
  db.close();
  assert.equal(sha(file), bytes);

  // A file some other program made is refused, as openDb refuses it.
  const foreign = tmpFile();
  fs.mkdirSync(path.dirname(foreign), { recursive: true });
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
  other.close();
  assert.throws(() => openDbReadOnly(foreign), /created by another program/);
});

test("hasTable is true only for a table that exists", () => {
  const db = openDb(tmpFile());
  assert.equal(hasTable(db, "missions"), true);
  assert.equal(hasTable(db, "sessions"), true);
  assert.equal(hasTable(db, "no_such_table"), false);
  assert.equal(hasTable(db, "missions_status"), false, "an index is not a table");
  db.close();
});

test("the shared seeders write raw rows into the v14 tables and columns", () => {
  const db = openDb(tmpFile());
  const m = seedMission(db);
  assert.equal(m.mission_id, missionIdFor("slug:relay-refactor"));
  assert.match(String(m.mission_id), /^ms_[a-f0-9]{16}$/);
  const s = seedSession(db, { mission_id: m.mission_id as string, pause_origin: "manual", paused_by: "human_cli" });
  const e = seedEvent(db, { session_id: s.session_id as string, status: "error", exit_code: 1, verify_tail: "1 failing test (synthetic)" });
  const ev = db.prepare("SELECT session_id, is_verify, status, verify_tail FROM exec_events WHERE event_id = ?").get(e) as object;
  assert.deepEqual({ ...ev }, { session_id: s.session_id, is_verify: 1, status: "error", verify_tail: "1 failing test (synthetic)" });
  const a = seedPendingSend(db, { mission_id: m.mission_id as string });
  const row = db.prepare("SELECT status, channel, recipient_or_target, approval_expires_at - ts AS ttl FROM external_actions WHERE action_id = ?").get(a.action_id as string) as object;
  assert.deepEqual({ ...row }, { status: "pending_approval", channel: "email", recipient_or_target: "person@example.test", ttl: 24 * 3_600_000 });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE mission_id = ?").get(m.mission_id as string) as { n: number }).n, 1);
  db.close();
});

const DAY = 86_400_000;
const has = (db: Db, table: string, key: string, value: string): boolean =>
  !!db.prepare(`SELECT 1 FROM ${table} WHERE ${key} = ?`).get(value);

test("pruneMissionControl: audit snapshots keep the newest 96 resources rows, day rows for 400 days, others for 30", () => {
  const db = openDb(tmpFile());
  const now = T0;
  for (let i = 0; i < 100; i++) insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: `au_res_${String(i).padStart(3, "0")}`, created_at: now - i * 15 * 60_000 }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_7d_old", window_key: "7d", created_at: now - 31 * DAY }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_7d_new", window_key: "7d", created_at: now - 29 * DAY }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_day_31", window_key: "day:2026-11-01", created_at: now - 31 * DAY }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_day_401", window_key: "day:2025-10-15", created_at: now - 401 * DAY }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_dayish", window_key: "days:2026-10-01", created_at: now - 31 * DAY }));

  const r = pruneMissionControl(db, now);
  assert.equal(r.audit_snapshots, 4 + 1 + 1 + 1);
  const kept = (db.prepare("SELECT snapshot_id FROM audit_snapshots WHERE window_key = 'resources' ORDER BY created_at DESC").all() as { snapshot_id: string }[]).map((x) => x.snapshot_id);
  assert.equal(kept.length, 96);
  assert.equal(kept[0], "au_res_000");
  assert.equal(kept[95], "au_res_095");
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_7d_old"), false, "a 31-day-old 7d window goes");
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_7d_new"), true);
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_day_31"), true, "a 31-day-old day row stays");
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_day_401"), false);
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_dayish"), false, "only day: keys get the long life");
  assert.equal(pruneMissionControl(db, now).audit_snapshots, 0, "a second run removes nothing");
  db.close();
});

test("pruneMissionControl: scope modes that ended over 90 days ago go; live and recent rows stay", () => {
  const db = openDb(tmpFile());
  const now = T0;
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_ended_old", active: 0, created_at: now - 120 * DAY, ended_at: now - 91 * DAY, ended_by: "human_cli" }));
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_ended_recent", active: 0, created_at: now - 120 * DAY, ended_at: now - 89 * DAY, ended_by: "human_cli" }));
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_inactive_old", active: 0, created_at: now - 100 * DAY }));
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_live_old", created_at: now - 400 * DAY }));
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_expired_old", set_by: "agent_mcp", created_at: now - 100 * DAY, expires_at: now - 91 * DAY }));
  insert(db, "scope_modes", valid.scope_modes({ mode_id: "sm_expired_recent", set_by: "agent_mcp", created_at: now - 100 * DAY, expires_at: now - 10 * DAY }));
  const r = pruneMissionControl(db, now);
  assert.equal(r.scope_modes, 3);
  for (const [id, kept] of [["sm_ended_old", false], ["sm_ended_recent", true], ["sm_inactive_old", false], ["sm_live_old", true], ["sm_expired_old", false], ["sm_expired_recent", true]] as const) {
    assert.equal(has(db, "scope_modes", "mode_id", id), kept, id);
  }
  db.close();
});

test("pruneMissionControl: finished notifications and watches go after 30 days; a row queued 7 days fails (PR 5); active watches stay", () => {
  const db = openDb(tmpFile());
  const now = T0;
  for (const status of ["sent", "suppressed", "failed", "queued"]) insert(db, "notifications", valid.notification({ notif_id: `nt_old_${status}`, status, created_at: now - 31 * DAY }));
  insert(db, "notifications", valid.notification({ notif_id: "nt_recent_sent", status: "sent", created_at: now - 29 * DAY }));
  insert(db, "notifications", valid.notification({ notif_id: "nt_queued_8d", status: "queued", created_at: now - 8 * DAY }));
  insert(db, "notifications", valid.notification({ notif_id: "nt_queued_6d", status: "queued", created_at: now - 6 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_triggered_old", status: "triggered", created_at: now - 40 * DAY, triggered_at: now - 31 * DAY, expires_at: now - 20 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_failed_old", status: "failed", created_at: now - 40 * DAY, last_checked_at: now - 35 * DAY, expires_at: now - 39 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_cancelled_checked", status: "cancelled", created_at: now - 40 * DAY, last_checked_at: now - 10 * DAY, expires_at: now - 39 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_expired_old", status: "expired", created_at: now - 40 * DAY, expires_at: now - 31 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_expired_recent", status: "expired", created_at: now - 40 * DAY, expires_at: now - 5 * DAY }));
  insert(db, "watches", valid.watches({ watch_id: "wt_active_old", status: "active", created_at: now - 90 * DAY, expires_at: now - 60 * DAY }));
  const r = pruneMissionControl(db, now);
  // A row still queued 7 days after it was queued can never go (a high row held by a call left on): it is marked failed,
  // and one queued more than 30 days ago is then deleted with the other finished rows.
  assert.equal(r.notifications_expired, 2);
  assert.equal(r.notifications, 4);
  for (const status of ["sent", "suppressed", "failed", "queued"]) assert.equal(has(db, "notifications", "notif_id", `nt_old_${status}`), false, status);
  assert.equal(has(db, "notifications", "notif_id", "nt_recent_sent"), true);
  const state = (id: string) => ({ ...(db.prepare("SELECT status, error FROM notifications WHERE notif_id = ?").get(id) as object) });
  assert.deepEqual(state("nt_queued_8d"), { status: "failed", error: "Not delivered within 7 days." });
  assert.deepEqual(state("nt_queued_6d"), { status: "queued", error: null }, "a row queued less than 7 days ago stays queued");
  assert.equal(pruneMissionControl(db, now).notifications_expired, 0, "a second run changes nothing");
  assert.equal(r.watches, 3);
  for (const [id, kept] of [["wt_triggered_old", false], ["wt_failed_old", false], ["wt_cancelled_checked", true], ["wt_expired_old", false], ["wt_expired_recent", true], ["wt_active_old", true]] as const) {
    assert.equal(has(db, "watches", "watch_id", id), kept, id);
  }
  db.close();
});

test("pruneMissionControl: old person proofs go unless a proof column still names them", () => {
  const db = openDb(tmpFile());
  const now = T0;
  const old = now - 31 * DAY;
  const proof = (id: string, created_at = old) => insert(db, "human_confirmations", valid.confirmation({ confirmation_id: id, created_at, decided_at: created_at }));
  for (const id of ["hc_unref", "hc_pass", "hc_verify", "hc_mode", "hc_mode_end", "hc_boundary", "hc_action", "hc_bound_recent"]) proof(id);
  proof("hc_recent", now - 29 * DAY);
  db.prepare("UPDATE human_confirmations SET bound_to = 'sm_synthetic', bound_at = ? WHERE confirmation_id = 'hc_bound_recent'").run(now - 2 * DAY);
  seedMission(db, { title: "relay-refactor-pass", mission_pass_until: now + DAY, mission_pass_set_by: "human_cli", mission_pass_proof_id: "hc_pass" });
  seedMission(db, { title: "relay-refactor-verify", verify_cmd: "./scripts/check.sh", verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_verify" });
  insert(db, "scope_modes", valid.scope_modes({ mode: "unrestricted", proof_id: "hc_mode", created_at: now - DAY }));
  insert(db, "scope_modes", valid.scope_modes({ active: 0, ended_at: now - DAY, ended_by: "human_cli", ended_proof_id: "hc_mode_end", created_at: now - 2 * DAY }));
  insert(db, "permanent_boundaries", valid.boundary({ active: 0, removed_at: now - DAY, removed_by: "human_cli", removed_proof_id: "hc_boundary" }));
  seedPendingSend(db, { ...approved, approval_proof_id: "hc_action" });

  const r = pruneMissionControl(db, now);
  assert.equal(r.human_confirmations, 1);
  assert.equal(has(db, "human_confirmations", "confirmation_id", "hc_unref"), false, "old and unreferenced");
  for (const id of ["hc_pass", "hc_verify", "hc_mode", "hc_mode_end", "hc_boundary", "hc_action"]) assert.equal(has(db, "human_confirmations", "confirmation_id", id), true, `${id} is still named by a proof column`);
  assert.equal(has(db, "human_confirmations", "confirmation_id", "hc_recent"), true, "younger than 30 days");
  assert.equal(has(db, "human_confirmations", "confirmation_id", "hc_bound_recent"), true, "spent on a row 2 days ago");
  db.close();
});

test("pruneMissionControl: remote tokens go 1 day after they expire, failovers 90 days after their last change", () => {
  const db = openDb(tmpFile());
  const now = T0;
  const MIN = 60_000;
  const token = (token_hash: string, expires_at: number, o: Record<string, string | number | null> = {}) =>
    insert(db, "remote_tokens", valid.token({ token_hash, expires_at, created_at: expires_at - 5 * MIN, ...o }));
  token("tok_live", now + 4 * MIN);
  token("tok_expired_1h", now - 60 * MIN);
  token("tok_expired_23h", now - DAY + MIN);
  token("tok_expired_at_1d", now - DAY);
  token("tok_expired_25h", now - DAY - 60 * MIN);
  token("tok_used_recent", now - 2 * MIN, { consumed_at: now - 3 * MIN, consumed_by: "U0000000001", decision: "approve" });
  token("tok_used_old", now - 2 * DAY, { consumed_at: now - 2 * DAY - MIN, consumed_by: "U0000000001", decision: "deny" });
  token("tok_retired_old", now - 3 * DAY, { consumed_at: now - 3 * DAY + 60 * MIN, decision: "retired" });
  const failover = (failover_id: string, created_at: number, o: Record<string, string | number | null> = {}) =>
    insert(db, "failovers", valid.failover({ failover_id, created_at, ...o }));
  failover("fo_prompted_old", now - 91 * DAY);
  failover("fo_prompted_89d", now - 89 * DAY);
  failover("fo_at_90d", now - 90 * DAY);
  failover("fo_dispatched_old", now - 120 * DAY, { status: "dispatched", to_harness: "codex", decided_by: "human_cli", decided_at: now - 100 * DAY });
  failover("fo_decided_recent", now - 91 * DAY, { status: "held", decided_by: "human_remote", decided_via: "slack", decided_at: now - 80 * DAY });
  failover("fo_recent", now - 60_000);

  const r = pruneMissionControl(db, now);
  assert.equal(r.remote_tokens, 3);
  for (const [hash, kept] of [
    ["tok_live", true], ["tok_expired_1h", true], ["tok_expired_23h", true], ["tok_expired_at_1d", true], ["tok_expired_25h", false],
    ["tok_used_recent", true], ["tok_used_old", false], ["tok_retired_old", false],
  ] as const) {
    assert.equal(has(db, "remote_tokens", "token_hash", hash), kept, hash);
  }
  assert.equal(r.failovers, 2);
  for (const [fid, kept] of [
    ["fo_prompted_old", false], ["fo_prompted_89d", true], ["fo_at_90d", true], ["fo_dispatched_old", false], ["fo_decided_recent", true], ["fo_recent", true],
  ] as const) {
    assert.equal(has(db, "failovers", "failover_id", fid), kept, fid);
  }
  const again = pruneMissionControl(db, now);
  assert.deepEqual([again.remote_tokens, again.failovers], [0, 0], "a second run removes nothing");
  db.close();
});

test("pruneStale keeps its return shape, and the 30-second sweep runs pruneMissionControl beside it", () => {
  const db = openDb(tmpFile());
  assert.deepEqual(Object.keys(pruneStale(db, T0)), ["open_calls", "watermarks", "mcp_clients"]);
  // PR 4 adds the external action ledger's counts (actions.ts expireActions) after the PR 1 and PR 2 rules; PR 5 the
  // queued notifications that expired (notify.ts expireNotifications), then the remote tokens and the failovers.
  assert.deepEqual(Object.keys(pruneMissionControl(db, T0)), [
    "audit_snapshots", "scope_modes", "notifications", "watches", "human_confirmations", "dispatches", "external_actions", "external_actions_expired",
    "notifications_expired", "remote_tokens", "failovers",
  ]);
  insert(db, "notifications", valid.notification({ notif_id: "nt_sweep", status: "sent", created_at: T0 - 31 * DAY }));
  insert(db, "audit_snapshots", valid.snapshot({ snapshot_id: "au_sweep", window_key: "24h", created_at: T0 - 31 * DAY }));
  assert.deepEqual(Object.keys(sweep(db, T0)), ["closed", "stalled", "idled", "expired"]);
  assert.equal(has(db, "notifications", "notif_id", "nt_sweep"), false);
  assert.equal(has(db, "audit_snapshots", "snapshot_id", "au_sweep"), false);
  db.close();
});
