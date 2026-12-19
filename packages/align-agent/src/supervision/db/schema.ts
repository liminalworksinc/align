// Schema for <ALIGN_HOME>/align.db. Every time column is integer epoch milliseconds (UTC).
export const SCHEMA_VERSION = 13;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sessions (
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
);
CREATE INDEX IF NOT EXISTS sessions_by_ws ON sessions(workstream_id, last_active_at);
CREATE INDEX IF NOT EXISTS sessions_by_status ON sessions(status, last_active_at);
CREATE INDEX IF NOT EXISTS sessions_by_last_active ON sessions(last_active_at);

CREATE TABLE IF NOT EXISTS exec_events (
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
CREATE INDEX IF NOT EXISTS ev_ts_cover ON exec_events(ts, workstream_id, kind, status);
CREATE INDEX IF NOT EXISTS ev_session ON exec_events(session_id, event_id);
CREATE INDEX IF NOT EXISTS ev_session_ts ON exec_events(session_id, ts);
CREATE INDEX IF NOT EXISTS ev_call ON exec_events(session_id, call_id);
CREATE INDEX IF NOT EXISTS ev_ws_kind_ts ON exec_events(workstream_id, kind, ts);
CREATE INDEX IF NOT EXISTS ev_ws_ts ON exec_events(workstream_id, ts);
-- v9: target (up to 1 KB of shell text) is indexed only for file edits, the one kind queried by path; three full-table
-- indexes over it were half the database.
CREATE INDEX IF NOT EXISTS ev_kind_ts_v9 ON exec_events(kind, ts, workstream_id);
CREATE INDEX IF NOT EXISTS ev_file_edit_ts ON exec_events(ts, workstream_id, target) WHERE kind = 'file_edit';
CREATE INDEX IF NOT EXISTS ev_repo_edit_target ON exec_events(repo_root, target, ts) WHERE kind = 'file_edit';
CREATE INDEX IF NOT EXISTS ev_session_edit_target ON exec_events(session_id, target, ts) WHERE kind = 'file_edit';
CREATE INDEX IF NOT EXISTS ev_session_test ON exec_events(session_id, is_test, ts);
CREATE INDEX IF NOT EXISTS ev_span ON exec_events(span_id);
CREATE INDEX IF NOT EXISTS ev_session_kind ON exec_events(session_id, kind, event_id);

-- Tool calls seen as 'started' that have not yet reported a terminal status (drives stalled_session).
CREATE TABLE IF NOT EXISTS open_calls (
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, call_id)
);
CREATE INDEX IF NOT EXISTS open_calls_ts ON open_calls(ts);

CREATE TABLE IF NOT EXISTS exec_spans (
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
);
CREATE INDEX IF NOT EXISTS spans_spike ON exec_spans(ended_at) WHERE spike_ratio IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_ended_cover ON exec_spans(ended_at, started_at, is_waste);
CREATE INDEX IF NOT EXISTS spans_session_open ON exec_spans(session_id, is_open);
CREATE INDEX IF NOT EXISTS spans_session_started ON exec_spans(session_id, started_at);
CREATE INDEX IF NOT EXISTS spans_ended ON exec_spans(ended_at);
CREATE INDEX IF NOT EXISTS spans_ws_ended ON exec_spans(workstream_id, ended_at);
CREATE INDEX IF NOT EXISTS spans_waste ON exec_spans(is_waste, ended_at);
CREATE INDEX IF NOT EXISTS spans_open_ended ON exec_spans(is_open, ended_at);

CREATE TABLE IF NOT EXISTS spend_events (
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
CREATE INDEX IF NOT EXISTS spend_ts ON spend_events(ts);
CREATE INDEX IF NOT EXISTS spend_session_ts ON spend_events(session_id, ts);
CREATE INDEX IF NOT EXISTS spend_span ON spend_events(span_id);
CREATE INDEX IF NOT EXISTS spend_ws_ts ON spend_events(workstream_id, ts);
CREATE INDEX IF NOT EXISTS spend_retract ON spend_events(retract_group) WHERE retract_group IS NOT NULL;

CREATE TABLE IF NOT EXISTS steering_blobs (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS steering_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  manifest_hash TEXT NOT NULL UNIQUE,
  harness TEXT NOT NULL,
  repo_root TEXT,
  sources_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshots_created ON steering_snapshots(created_at);
CREATE TABLE IF NOT EXISTS session_steering_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS steering_hist_session ON session_steering_history(session_id, seen_at);
CREATE INDEX IF NOT EXISTS steering_hist_seen ON session_steering_history(seen_at);

CREATE TABLE IF NOT EXISTS escalations (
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
CREATE INDEX IF NOT EXISTS escalations_status ON escalations(status, created_at);
CREATE INDEX IF NOT EXISTS escalations_session ON escalations(session_id);

-- Claude Code sessions that 'claude agents' reports as blocked, replaced on every probe by align-d. A blocked
-- background job asks in plain text at the end of its turn, which opens no escalation; this is how the brief sees it.
-- ask is what the session says it needs (scrubbed, bounded): Claude Code's own job record first, else the closing
-- ask of its last reply; for a usage or rate limit it is the limit notice. NULL when neither states one.
CREATE TABLE IF NOT EXISTS agent_blocked (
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

CREATE TABLE IF NOT EXISTS guardrails (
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
CREATE INDEX IF NOT EXISTS guardrails_active ON guardrails(active, scope, target_id);

-- One row per exec event that matched an active guardrail (drives the guardrail_violation attention item).
CREATE TABLE IF NOT EXISTS guardrail_hits (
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
CREATE INDEX IF NOT EXISTS guardrail_hits_ts ON guardrail_hits(ts);

CREATE TABLE IF NOT EXISTS mailbox_messages (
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
  expires_at INTEGER,
  CHECK (to_session_id IS NOT NULL OR to_workstream_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mailbox_to_session ON mailbox_messages(to_session_id, status, created_at);
CREATE INDEX IF NOT EXISTS mailbox_to_ws ON mailbox_messages(to_workstream_id, status, created_at);
CREATE INDEX IF NOT EXISTS mailbox_status ON mailbox_messages(status, created_at);

-- Daily rollups maintained at ingest, so window queries read whole days without scanning raw rows. repo_root and
-- workstream_id use '' for "none" because they are part of the primary key.
CREATE TABLE IF NOT EXISTS rollup_events (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, kind, status)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rollup_edits (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  target TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rollup_spend (
  day INTEGER NOT NULL, workstream_id TEXT NOT NULL, repo_root TEXT NOT NULL, harness TEXT NOT NULL,
  model TEXT NOT NULL, pricing_basis TEXT NOT NULL, requests INTEGER NOT NULL, micros INTEGER NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  PRIMARY KEY (day, workstream_id, repo_root, harness, model, pricing_basis)
) WITHOUT ROWID;

-- Pairs of sessions that edited the same repo file within 30 minutes of each other (session_a < session_b).
CREATE TABLE IF NOT EXISTS collisions (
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
CREATE INDEX IF NOT EXISTS collisions_last ON collisions(last_ts);

-- A session's trailing 30-minute priced spend crossed the configured threshold when this request landed.
CREATE TABLE IF NOT EXISTS spend_alerts (
  alert_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  workstream_id TEXT,
  repo_root TEXT,
  harness TEXT NOT NULL,
  sum_30m_micros INTEGER NOT NULL,
  threshold_micros INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS spend_alerts_ts ON spend_alerts(ts);

-- Incremental transcript tailer state: one row per file, with the byte offset read so far.
CREATE TABLE IF NOT EXISTS tail_files (
  path TEXT PRIMARY KEY,
  parser TEXT NOT NULL,
  ino INTEGER NOT NULL,
  size INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

-- MCP client sessions (Mcp-Session-Id) and the worker session they checked in as, for the _pending_steer footer.
CREATE TABLE IF NOT EXISTS mcp_clients (
  mcp_session_id TEXT PRIMARY KEY,
  worker_session_id TEXT,
  client_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- "Since last glance": the last time each viewer (MCP client name, CLI, or "default") read a brief.
CREATE TABLE IF NOT EXISTS brief_watermarks (
  viewer_key TEXT PRIMARY KEY,
  last_brief_at INTEGER NOT NULL
);

-- The evolving project enum and the workstreams bound to it.
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  path_prefixes_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workstream_projects (
  workstream_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  source TEXT NOT NULL CHECK (source IN ('cache','git_common_dir','repo_name','decision_api','supervisor','human')),
  confidence REAL,
  decided_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workstream_projects_project ON workstream_projects(project_id);

-- Classifier envelope: every external call (for the daily cap) and per-workstream cooldowns.
CREATE TABLE IF NOT EXISTS classifier_calls (
  call_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  workstream_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','mint','relay')),
  outcome TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS classifier_calls_ts ON classifier_calls(ts);
CREATE TABLE IF NOT EXISTS classifier_cooldowns (
  workstream_id TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS latches (
  session_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
`;

/** Columns added after v1, applied with ALTER TABLE when an older database is opened (idempotent). */
export const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  // v7: Level 2/3 outcomes on spans
  { table: "exec_spans", column: "outcome_tail", ddl: "ALTER TABLE exec_spans ADD COLUMN outcome_tail TEXT" },
  { table: "exec_spans", column: "git_milestones_json", ddl: "ALTER TABLE exec_spans ADD COLUMN git_milestones_json TEXT" },
  { table: "exec_spans", column: "failure_onset_event_id", ddl: "ALTER TABLE exec_spans ADD COLUMN failure_onset_event_id INTEGER" },
  { table: "exec_spans", column: "milestone_at", ddl: "ALTER TABLE exec_spans ADD COLUMN milestone_at INTEGER" },
  // v7: dual intent, idle transitions, wake transport
  { table: "sessions", column: "session_goal", ddl: "ALTER TABLE sessions ADD COLUMN session_goal TEXT" },
  { table: "sessions", column: "session_goal_at", ddl: "ALTER TABLE sessions ADD COLUMN session_goal_at INTEGER" },
  { table: "sessions", column: "idle_since", ddl: "ALTER TABLE sessions ADD COLUMN idle_since INTEGER" },
  { table: "sessions", column: "wake_url", ddl: "ALTER TABLE sessions ADD COLUMN wake_url TEXT" },
  // v7: honest delivery receipts
  { table: "mailbox_messages", column: "delivery_state", ddl: "ALTER TABLE mailbox_messages ADD COLUMN delivery_state TEXT" },
  { table: "mailbox_messages", column: "delivery_note", ddl: "ALTER TABLE mailbox_messages ADD COLUMN delivery_note TEXT" },
  { table: "sessions", column: "latest_user_prompt", ddl: "ALTER TABLE sessions ADD COLUMN latest_user_prompt TEXT" },
  { table: "sessions", column: "latest_user_prompt_at", ddl: "ALTER TABLE sessions ADD COLUMN latest_user_prompt_at INTEGER" },
  { table: "exec_events", column: "is_verify", ddl: "ALTER TABLE exec_events ADD COLUMN is_verify INTEGER NOT NULL DEFAULT 0" },
  // v9: what the worker last said (scrubbed, bounded) and how full its context window is
  { table: "sessions", column: "last_assistant_summary", ddl: "ALTER TABLE sessions ADD COLUMN last_assistant_summary TEXT" },
  { table: "sessions", column: "last_assistant_at", ddl: "ALTER TABLE sessions ADD COLUMN last_assistant_at INTEGER" },
  { table: "sessions", column: "recent_assistant_json", ddl: "ALTER TABLE sessions ADD COLUMN recent_assistant_json TEXT" },
  { table: "sessions", column: "context_tokens", ddl: "ALTER TABLE sessions ADD COLUMN context_tokens INTEGER" },
  { table: "sessions", column: "context_tokens_at", ddl: "ALTER TABLE sessions ADD COLUMN context_tokens_at INTEGER" },
  // v13: when `claude agents` last reported the session busy (align-d probes quiet live sessions)
  { table: "sessions", column: "agent_busy_at", ddl: "ALTER TABLE sessions ADD COLUMN agent_busy_at INTEGER" },
];

/** Indexes over added columns; created after the migration so older databases get them too. */
export const POST_MIGRATION = `
CREATE INDEX IF NOT EXISTS spans_milestone ON exec_spans(milestone_at) WHERE milestone_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_idle_since ON sessions(idle_since) WHERE idle_since IS NOT NULL;
CREATE INDEX IF NOT EXISTS mailbox_delivered ON mailbox_messages(delivered_at) WHERE delivered_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ev_ws_verify ON exec_events(workstream_id, is_verify, ts);
CREATE INDEX IF NOT EXISTS spans_ws_cover ON exec_spans(workstream_id, ended_at, started_at, commands_run, commands_failed);
CREATE INDEX IF NOT EXISTS sessions_by_ws_prompt ON sessions(workstream_id, latest_user_prompt_at);
CREATE INDEX IF NOT EXISTS spans_ws_outcome ON exec_spans(workstream_id, ended_at) WHERE outcome_tail IS NOT NULL OR git_milestones_json IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_ws_milestone ON exec_spans(workstream_id, ended_at) WHERE git_milestones_json IS NOT NULL;
`;
