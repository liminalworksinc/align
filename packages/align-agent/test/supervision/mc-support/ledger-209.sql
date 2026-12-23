-- A SYNTHETIC ledger written by the version of pull request 209 (its own code made the tables and rows; the folders were renamed).
BEGIN TRANSACTION;
CREATE TABLE agent_blocked (
  session_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL DEFAULT 'claude-code',
  workstream_id TEXT NOT NULL DEFAULT '',
  name TEXT,
  cwd TEXT,
  transcript_path TEXT,
  ask TEXT,
  ask_kind TEXT NOT NULL DEFAULT 'unstated' CHECK (ask_kind IN ('needs_input','question','limit','unstated')),
  first_seen_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE TABLE brief_watermarks (
  viewer_key TEXT PRIMARY KEY,
  last_brief_at INTEGER NOT NULL
);
CREATE TABLE classifier_calls (
  call_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  workstream_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','mint','relay')),
  outcome TEXT NOT NULL
);
CREATE TABLE classifier_cooldowns (
  workstream_id TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE collisions (
  repo_root TEXT NOT NULL,
  target TEXT NOT NULL,
  session_a TEXT NOT NULL,
  session_b TEXT NOT NULL,
  workstream_id TEXT,
  first_ts INTEGER NOT NULL,
  last_ts INTEGER NOT NULL,
  edits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (repo_root, target, session_a, session_b)
);
INSERT INTO "collisions" VALUES('/synthetic/one/synthetic-app','/synthetic/one/synthetic-app/src/a.ts','syn-1','syn-3','synthetic-app@main',1795168802000,1795168802000,2);
CREATE TABLE escalations (
  escalation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision_fork','permission_block','clarification')),
  question_text TEXT NOT NULL,
  options_json TEXT,
  context_span_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','dismissed')),
  answer_message_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE TABLE exec_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  subagent_id TEXT,
  harness TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  repo_root TEXT,
  git_branch TEXT,
  steering_snapshot_id TEXT,
  span_id TEXT,
  call_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('file_edit','file_read','shell','mcp','git','search','subagent_spawn','model_step','steer_delivered','control')),
  tool_name TEXT,
  target TEXT,
  args_redacted TEXT,
  status TEXT NOT NULL CHECK (status IN ('started','ok','error','denied','unconfirmed')),
  exit_code INTEGER,
  error_summary TEXT,
  duration_ms INTEGER,
  file_hash_before TEXT,
  file_hash_after TEXT,
  cmd_prefix TEXT,
  is_test INTEGER NOT NULL DEFAULT 0,
  is_verify INTEGER NOT NULL DEFAULT 0
);
INSERT INTO "exec_events" VALUES(1,1795168800000,'syn-1',NULL,'claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_6d540849e97c0ee1','c-syn-1-0','file_read',NULL,'/synthetic/one/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(2,1795168801000,'syn-1',NULL,'claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_6d540849e97c0ee1','c-syn-1-1','shell',NULL,'npm test',NULL,'ok',0,NULL,NULL,NULL,NULL,'npm test',1,1);
INSERT INTO "exec_events" VALUES(3,1795168802000,'syn-1',NULL,'claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_9862bbe8fc4573f6','c-syn-1-2','file_edit',NULL,'/synthetic/one/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(4,1795168803000,'syn-1',NULL,'claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_9862bbe8fc4573f6','c-syn-1-3','git',NULL,'git commit -m x',NULL,'ok',NULL,NULL,NULL,NULL,NULL,'git commit',0,0);
INSERT INTO "exec_events" VALUES(5,1795168804000,'syn-1',NULL,'claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_9862bbe8fc4573f6','c-syn-1-4','model_step',NULL,NULL,NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(6,1795168800000,'syn-2',NULL,'codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,'sp_a2f1e818dbf0744a','c-syn-2-0','file_read',NULL,'/synthetic/two/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(7,1795168801000,'syn-2',NULL,'codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,'sp_a2f1e818dbf0744a','c-syn-2-1','shell',NULL,'npm test',NULL,'ok',0,NULL,NULL,NULL,NULL,'npm test',1,1);
INSERT INTO "exec_events" VALUES(8,1795168802000,'syn-2',NULL,'codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,'sp_0d01dcb91427f530','c-syn-2-2','file_edit',NULL,'/synthetic/two/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(9,1795168803000,'syn-2',NULL,'codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,'sp_0d01dcb91427f530','c-syn-2-3','git',NULL,'git commit -m x',NULL,'ok',NULL,NULL,NULL,NULL,NULL,'git commit',0,0);
INSERT INTO "exec_events" VALUES(10,1795168804000,'syn-2',NULL,'codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,'sp_0d01dcb91427f530','c-syn-2-4','model_step',NULL,NULL,NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(11,1795168800000,'syn-3',NULL,'gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_db7ecf440ee0f53c','c-syn-3-0','file_read',NULL,'/synthetic/one/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(12,1795168801000,'syn-3',NULL,'gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_db7ecf440ee0f53c','c-syn-3-1','shell',NULL,'npm test',NULL,'ok',0,NULL,NULL,NULL,NULL,'npm test',1,1);
INSERT INTO "exec_events" VALUES(13,1795168802000,'syn-3',NULL,'gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_1d803b74e5f97f49','c-syn-3-2','file_edit',NULL,'/synthetic/one/synthetic-app/src/a.ts',NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
INSERT INTO "exec_events" VALUES(14,1795168803000,'syn-3',NULL,'gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_1d803b74e5f97f49','c-syn-3-3','git',NULL,'git commit -m x',NULL,'ok',NULL,NULL,NULL,NULL,NULL,'git commit',0,0);
INSERT INTO "exec_events" VALUES(15,1795168804000,'syn-3',NULL,'gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,'sp_1d803b74e5f97f49','c-syn-3-4','model_step',NULL,NULL,NULL,'ok',NULL,NULL,NULL,NULL,NULL,NULL,0,0);
CREATE TABLE exec_spans (
  span_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  repo_root TEXT,
  git_branch TEXT,
  steering_snapshot_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  duration_s INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('exploration','editing','edit_test_loop','shell_task','mcp_task','spin_loop')),
  status TEXT NOT NULL CHECK (status IN ('active','done','failing','stalled')),
  is_open INTEGER NOT NULL DEFAULT 1,
  close_reason TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  files_edited_json TEXT NOT NULL DEFAULT '[]',
  files_read_count INTEGER NOT NULL DEFAULT 0,
  commands_run INTEGER NOT NULL DEFAULT 0,
  commands_failed INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL DEFAULT '',
  is_waste INTEGER NOT NULL DEFAULT 0,
  waste_reason TEXT,
  cost_micros INTEGER,
  pricing_basis TEXT CHECK (pricing_basis IS NULL OR pricing_basis IN ('metered','estimated','unpriced')),
  -- Set when cost_micros exceeds 3x the median of the workstream's last 50 priced spans.
  spike_ratio REAL,
  spike_median_micros INTEGER
, outcome_tail TEXT, git_milestones_json TEXT, failure_onset_event_id INTEGER, milestone_at INTEGER);
INSERT INTO "exec_spans" VALUES('sp_6d540849e97c0ee1','syn-1','claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,1795168800000,1795168801000,1,'exploration','done',0,'read_to_write',2,'[]',1,1,0,'{"reads":1,"searches":0,"edits":0,"shells":1,"shell_failed":0,"tests":1,"tests_failed":0,"tests_passed":1,"mcp":0,"mcp_failed":0,"git":0,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','exploration: read 1 file; ran 1 command; 1 test run (1 passed, 0 failed) over 1s',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "exec_spans" VALUES('sp_9862bbe8fc4573f6','syn-1','claude-code','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,1795168802000,1795168804000,2,'editing','active',1,NULL,3,'["/synthetic/one/synthetic-app/src/a.ts"]',0,1,0,'{"reads":0,"searches":0,"edits":1,"shells":1,"shell_failed":0,"tests":0,"tests_failed":0,"tests_passed":0,"mcp":0,"mcp_failed":0,"git":1,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','editing: edited 1 file (a.ts); ran 1 command; 1 git op over 2s',0,NULL,52500,'estimated',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "exec_spans" VALUES('sp_a2f1e818dbf0744a','syn-2','codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,1795168800000,1795168801000,1,'exploration','done',0,'read_to_write',2,'[]',1,1,0,'{"reads":1,"searches":0,"edits":0,"shells":1,"shell_failed":0,"tests":1,"tests_failed":0,"tests_passed":1,"mcp":0,"mcp_failed":0,"git":0,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','exploration: read 1 file; ran 1 command; 1 test run (1 passed, 0 failed) over 1s',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "exec_spans" VALUES('sp_0d01dcb91427f530','syn-2','codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','main',NULL,1795168802000,1795168804000,2,'editing','active',1,NULL,3,'["/synthetic/two/synthetic-app/src/a.ts"]',0,1,0,'{"reads":0,"searches":0,"edits":1,"shells":1,"shell_failed":0,"tests":0,"tests_failed":0,"tests_passed":0,"mcp":0,"mcp_failed":0,"git":1,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','editing: edited 1 file (a.ts); ran 1 command; 1 git op over 2s',0,NULL,6250,'estimated',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "exec_spans" VALUES('sp_db7ecf440ee0f53c','syn-3','gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,1795168800000,1795168801000,1,'exploration','done',0,'read_to_write',2,'[]',1,1,0,'{"reads":1,"searches":0,"edits":0,"shells":1,"shell_failed":0,"tests":1,"tests_failed":0,"tests_passed":1,"mcp":0,"mcp_failed":0,"git":0,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','exploration: read 1 file; ran 1 command; 1 test run (1 passed, 0 failed) over 1s',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "exec_spans" VALUES('sp_1d803b74e5f97f49','syn-3','gemini','synthetic-app@main','/synthetic/one/synthetic-app','main',NULL,1795168802000,1795168804000,2,'editing','active',1,NULL,3,'["/synthetic/one/synthetic-app/src/a.ts"]',0,1,0,'{"reads":0,"searches":0,"edits":1,"shells":1,"shell_failed":0,"tests":0,"tests_failed":0,"tests_passed":0,"mcp":0,"mcp_failed":0,"git":1,"spawns":0,"denied":0,"last_shell_failed":false,"last_failed_prefix":null,"unpriced_requests":0,"files_overflow":0}','editing: edited 1 file (a.ts); ran 1 command; 1 git op over 2s',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
CREATE TABLE guardrail_hits (
  hit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  event_id INTEGER,
  guardrail_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  repo_root TEXT,
  enforcement TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('observed','blocked')),
  target TEXT
);
CREATE TABLE guardrails (
  guardrail_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('session','workstream','repo')),
  target_id TEXT NOT NULL,
  enforcement TEXT NOT NULL CHECK (enforcement IN ('observe','block')),
  rule_type TEXT NOT NULL CHECK (rule_type IN ('deny_git_push','deny_cmd_pattern','deny_path_glob','deny_harness_or_model','intent_note')),
  rule_spec_json TEXT NOT NULL DEFAULT '{}',
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
INSERT INTO "guardrails" VALUES('gr_82881ca093df','repo','/synthetic/one/synthetic-app','block','deny_git_push','{"branches":["main"]}',NULL,1,1797951391779);
CREATE TABLE latches (
  session_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE mailbox_messages (
  message_id TEXT PRIMARY KEY,
  from_session_id TEXT,
  to_session_id TEXT,
  to_workstream_id TEXT,
  reply_to_escalation_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('mid_turn_advisory','mid_turn_interrupt','stop_gate','next_turn')),
  priority TEXT NOT NULL DEFAULT 'normal',
  body TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  round_num INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','cancelled','expired')),
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  delivery_channel TEXT,
  expires_at INTEGER, delivery_state TEXT, delivery_note TEXT,
  CHECK (to_session_id IS NOT NULL OR to_workstream_id IS NOT NULL)
);
CREATE TABLE mcp_clients (
  mcp_session_id TEXT PRIMARY KEY,
  worker_session_id TEXT,
  client_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO "meta" VALUES('schema_version','13');
INSERT INTO "meta" VALUES('workstream_name:synthetic-app','[["synthetic-app",["/synthetic/one/synthetic-app/.git"]],["synthetic-app~53094e9b",["/synthetic/two/synthetic-app/.git"]]]');
CREATE TABLE open_calls (
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, call_id)
);
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  path_prefixes_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE rollup_edits (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  target TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, target)
) WITHOUT ROWID;
INSERT INTO "rollup_edits" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','/synthetic/one/synthetic-app/src/a.ts',1);
INSERT INTO "rollup_edits" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','/synthetic/one/synthetic-app/src/a.ts',1);
INSERT INTO "rollup_edits" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','/synthetic/two/synthetic-app/src/a.ts',1);
CREATE TABLE rollup_events (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, kind, status)
) WITHOUT ROWID;
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','file_edit','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','file_read','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','git','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','model_step','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','shell','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','file_edit','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','file_read','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','git','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','model_step','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','gemini','shell','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','file_edit','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','file_read','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','git','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','model_step','ok',1);
INSERT INTO "rollup_events" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','shell','ok',1);
CREATE TABLE rollup_spend (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  model TEXT NOT NULL, pricing_basis TEXT NOT NULL, requests INTEGER NOT NULL, micros INTEGER NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, model, pricing_basis)
) WITHOUT ROWID;
INSERT INTO "rollup_spend" VALUES(20777,'synthetic-app@main','/synthetic/one/synthetic-app','claude-code','claude-opus-4-1','estimated',1,52500,1000,500,0,0);
INSERT INTO "rollup_spend" VALUES(20777,'synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','codex','gpt-5','estimated',1,6250,1000,500,0,0);
CREATE TABLE session_steering_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  capture_tier TEXT NOT NULL CHECK (capture_tier IN ('proxy','otlp','manifest','native','watcher')),
  repo_root TEXT,
  git_branch TEXT,
  workstream_id TEXT NOT NULL,
  cwd TEXT,
  model TEXT,
  transcript_path TEXT,
  current_steering_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','waiting_for_input','paused','idle','ended')),
  started_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  latest_user_prompt TEXT,
  latest_user_prompt_at INTEGER
, session_goal TEXT, session_goal_at INTEGER, idle_since INTEGER, wake_url TEXT, last_assistant_summary TEXT, last_assistant_at INTEGER, recent_assistant_json TEXT, context_tokens INTEGER, context_tokens_at INTEGER, agent_busy_at INTEGER);
INSERT INTO "sessions" VALUES('syn-1','claude-code','native','/synthetic/one/synthetic-app','main','synthetic-app@main','/synthetic/one/synthetic-app',NULL,NULL,NULL,'active',1795168800000,1795168804000,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "sessions" VALUES('syn-2','codex','native','/synthetic/two/synthetic-app','main','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app',NULL,NULL,NULL,'active',1795168800000,1795168804000,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "sessions" VALUES('syn-3','gemini','native','/synthetic/one/synthetic-app','main','synthetic-app@main','/synthetic/one/synthetic-app',NULL,NULL,NULL,'active',1795168800000,1795168804000,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
CREATE TABLE spend_alerts (
  alert_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  workstream_id TEXT,
  repo_root TEXT,
  harness TEXT NOT NULL,
  sum_30m_micros INTEGER NOT NULL,
  threshold_micros INTEGER NOT NULL
);
CREATE TABLE spend_events (
  request_key TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  session_id TEXT,
  span_id TEXT,
  harness TEXT NOT NULL,
  workstream_id TEXT,
  repo_root TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  query_source TEXT NOT NULL CHECK (query_source IN ('main','subagent','auxiliary')),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  cache_write_unsplit INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER,
  pricing_basis TEXT NOT NULL CHECK (pricing_basis IN ('metered','estimated','unpriced')),
  unpriced_reason TEXT,
  price_table_version TEXT,
  source TEXT,
  retract_group TEXT,
  CHECK ((pricing_basis = 'unpriced') = (cost_micros IS NULL)),
  CHECK (pricing_basis <> 'unpriced' OR unpriced_reason IS NOT NULL)
);
INSERT INTO "spend_events" VALUES('rq-syn-1',1795168805000,'syn-1','sp_9862bbe8fc4573f6','claude-code','synthetic-app@main','/synthetic/one/synthetic-app','anthropic','claude-opus-4-1','main',1000,500,0,0,0,0,52500,'estimated',NULL,'align-local-prices-2026-12-21.1',NULL,NULL);
INSERT INTO "spend_events" VALUES('rq-syn-2',1795168805001,'syn-2','sp_0d01dcb91427f530','codex','synthetic-app~53094e9b@main','/synthetic/two/synthetic-app','openai','gpt-5','main',1000,500,0,0,0,0,6250,'estimated',NULL,'align-local-prices-2026-12-21.1',NULL,NULL);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('exec_events',15);
CREATE TABLE steering_blobs (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE steering_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  manifest_hash TEXT NOT NULL UNIQUE,
  harness TEXT NOT NULL,
  repo_root TEXT,
  sources_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE tail_files (
  path TEXT PRIMARY KEY,
  parser TEXT NOT NULL,
  ino INTEGER NOT NULL,
  size INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE workstream_projects (
  workstream_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  source TEXT NOT NULL CHECK (source IN ('cache','git_common_dir','repo_name','decision_api','supervisor','human')),
  confidence REAL,
  decided_at INTEGER NOT NULL
);
CREATE INDEX sessions_by_ws ON sessions(workstream_id, last_active_at);
CREATE INDEX sessions_by_status ON sessions(status, last_active_at);
CREATE INDEX sessions_by_last_active ON sessions(last_active_at);
CREATE INDEX ev_ts_cover ON exec_events(ts, workstream_id, kind, status);
CREATE INDEX ev_session ON exec_events(session_id, event_id);
CREATE INDEX ev_session_ts ON exec_events(session_id, ts);
CREATE INDEX ev_call ON exec_events(session_id, call_id);
CREATE INDEX ev_ws_kind_ts ON exec_events(workstream_id, kind, ts);
CREATE INDEX ev_ws_ts ON exec_events(workstream_id, ts);
CREATE INDEX ev_kind_ts_v9 ON exec_events(kind, ts, workstream_id);
CREATE INDEX ev_file_edit_ts ON exec_events(ts, workstream_id, target) WHERE kind = 'file_edit';
CREATE INDEX ev_repo_edit_target ON exec_events(repo_root, target, ts) WHERE kind = 'file_edit';
CREATE INDEX ev_session_edit_target ON exec_events(session_id, target, ts) WHERE kind = 'file_edit';
CREATE INDEX ev_session_test ON exec_events(session_id, is_test, ts);
CREATE INDEX ev_span ON exec_events(span_id);
CREATE INDEX ev_session_kind ON exec_events(session_id, kind, event_id);
CREATE INDEX open_calls_ts ON open_calls(ts);
CREATE INDEX spans_spike ON exec_spans(ended_at) WHERE spike_ratio IS NOT NULL;
CREATE INDEX spans_ended_cover ON exec_spans(ended_at, started_at, is_waste);
CREATE INDEX spans_session_open ON exec_spans(session_id, is_open);
CREATE INDEX spans_session_started ON exec_spans(session_id, started_at);
CREATE INDEX spans_ended ON exec_spans(ended_at);
CREATE INDEX spans_ws_ended ON exec_spans(workstream_id, ended_at);
CREATE INDEX spans_waste ON exec_spans(is_waste, ended_at);
CREATE INDEX spans_open_ended ON exec_spans(is_open, ended_at);
CREATE INDEX spend_ts ON spend_events(ts);
CREATE INDEX spend_session_ts ON spend_events(session_id, ts);
CREATE INDEX spend_span ON spend_events(span_id);
CREATE INDEX spend_ws_ts ON spend_events(workstream_id, ts);
CREATE INDEX spend_retract ON spend_events(retract_group) WHERE retract_group IS NOT NULL;
CREATE INDEX snapshots_created ON steering_snapshots(created_at);
CREATE INDEX steering_hist_session ON session_steering_history(session_id, seen_at);
CREATE INDEX steering_hist_seen ON session_steering_history(seen_at);
CREATE INDEX escalations_status ON escalations(status, created_at);
CREATE INDEX escalations_session ON escalations(session_id);
CREATE INDEX guardrails_active ON guardrails(active, scope, target_id);
CREATE INDEX guardrail_hits_ts ON guardrail_hits(ts);
CREATE INDEX mailbox_to_session ON mailbox_messages(to_session_id, status, created_at);
CREATE INDEX mailbox_to_ws ON mailbox_messages(to_workstream_id, status, created_at);
CREATE INDEX mailbox_status ON mailbox_messages(status, created_at);
CREATE INDEX collisions_last ON collisions(last_ts);
CREATE INDEX spend_alerts_ts ON spend_alerts(ts);
CREATE INDEX workstream_projects_project ON workstream_projects(project_id);
CREATE INDEX classifier_calls_ts ON classifier_calls(ts);
CREATE INDEX spans_milestone ON exec_spans(milestone_at) WHERE milestone_at IS NOT NULL;
CREATE INDEX sessions_idle_since ON sessions(idle_since) WHERE idle_since IS NOT NULL;
CREATE INDEX mailbox_delivered ON mailbox_messages(delivered_at) WHERE delivered_at IS NOT NULL;
CREATE INDEX ev_ws_verify ON exec_events(workstream_id, is_verify, ts);
CREATE INDEX spans_ws_cover ON exec_spans(workstream_id, ended_at, started_at, commands_run, commands_failed);
CREATE INDEX sessions_by_ws_prompt ON sessions(workstream_id, latest_user_prompt_at);
CREATE INDEX spans_ws_outcome ON exec_spans(workstream_id, ended_at) WHERE outcome_tail IS NOT NULL OR git_milestones_json IS NOT NULL;
CREATE INDEX spans_ws_milestone ON exec_spans(workstream_id, ended_at) WHERE git_milestones_json IS NOT NULL;
COMMIT;
