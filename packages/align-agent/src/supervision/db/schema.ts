// Schema for <ALIGN_HOME>/align.db. Every time column is integer epoch milliseconds (UTC).
export const SCHEMA_VERSION = 15;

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
  -- owner_question (v14): a question to the goal's owner in the workspace. Only the workspace's answer resolves it.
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

-- v14: Mission Control. Times are epoch ms. Actor names: human_cli, human_ui, human_remote (a person, proven);
-- agent_mcp, agent_cli (an agent, through MCP or a shell); auto_policy, auto_watcher, repo_file (Align itself).

CREATE TABLE IF NOT EXISTS missions (
  mission_id TEXT PRIMARY KEY,                       -- 'ms_' + 16 hex of sha256(resolution key); writers use INSERT OR IGNORE
  title TEXT NOT NULL,
  repo_root TEXT,
  git_branch TEXT,
  project_id TEXT,
  ticket_id TEXT,
  pr_number INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','waiting_human','stalled','paused','done','archived')),
  preferred_orchestrator TEXT,
  preferred_executor TEXT,
  failover_ladder_json TEXT NOT NULL DEFAULT '["claude-code","codex","antigravity"]',
  auto_failover INTEGER NOT NULL DEFAULT 0 CHECK (auto_failover IN (0,1)),
  budget_cap_micros INTEGER,                         -- no writer yet (D27)
  mission_pass_until INTEGER,
  mission_pass_set_by TEXT CHECK (mission_pass_set_by IS NULL OR mission_pass_set_by IN ('human_cli','human_ui','human_remote')),
  mission_pass_via TEXT,
  mission_pass_proof_id TEXT,                        -- human_confirmations.confirmation_id
  verify_cmd TEXT,
  verify_cmd_set_by TEXT CHECK (verify_cmd_set_by IS NULL OR verify_cmd_set_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','repo_file')),
  verify_cmd_proof_id TEXT,                          -- human_confirmations.confirmation_id (cli_override 'verify_cmd_set'); D37
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (mission_pass_via IS NULL OR (mission_pass_set_by = 'human_remote' AND mission_pass_via IN ('slack','teams','telegram'))),
  CHECK (mission_pass_until IS NULL OR (mission_pass_set_by IS NOT NULL AND mission_pass_proof_id IS NOT NULL)),
  CHECK (verify_cmd_set_by IS NULL OR verify_cmd_set_by NOT IN ('human_cli','human_ui','human_remote') OR verify_cmd_proof_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS missions_repo_branch ON missions(repo_root, git_branch);
CREATE INDEX IF NOT EXISTS missions_status ON missions(status, updated_at);

CREATE TABLE IF NOT EXISTS handoff_packets (
  packet_key TEXT PRIMARY KEY,                       -- 'ms:<mission_id>' (the only form written)
  mission_id TEXT,
  workstream_id TEXT,                                -- newest session's workstream; nullable because a mission can span workstreams
  repo_root TEXT,
  git_branch TEXT,
  packet_version INTEGER NOT NULL DEFAULT 1,
  packet_sha256 TEXT NOT NULL,
  packet_json TEXT NOT NULL CHECK (length(CAST(packet_json AS BLOB)) <= 2400),
  packet_md TEXT NOT NULL CHECK (length(packet_md) <= 2200),
  dirty INTEGER NOT NULL DEFAULT 0,
  verified_at INTEGER,                               -- set by markSourceVerified (PR 4)
  verify_event_id INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS handoff_dirty ON handoff_packets(dirty, updated_at) WHERE dirty = 1;
CREATE INDEX IF NOT EXISTS handoff_mission ON handoff_packets(mission_id);

CREATE TABLE IF NOT EXISTS scope_modes (
  remote_keys_json TEXT,                             -- normalized remote keys captured at lock time
  mode_id TEXT PRIMARY KEY,                          -- 'sm_' + 16 hex
  scope TEXT NOT NULL CHECK (scope IN ('session','mission','workstream','repo')),
  target_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('design_only','draft_only','gated','unrestricted')),
  allow_docs INTEGER NOT NULL DEFAULT 0,
  protect_main INTEGER NOT NULL DEFAULT 1,
  set_by TEXT NOT NULL CHECK (set_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','auto_policy')),
  set_via TEXT,
  proof_id TEXT,                                     -- required for a row that loosens (unrestricted, or replacing a stricter human row)
  reason TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  ended_at INTEGER,
  ended_by TEXT CHECK (ended_by IS NULL OR ended_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli')),
  ended_proof_id TEXT,                               -- required when ending the row loosens; verified on read
  CHECK (set_via IS NULL OR (set_by = 'human_remote' AND set_via IN ('slack','teams','telegram'))),
  CHECK (mode <> 'unrestricted' OR (set_by IN ('human_cli','human_ui','human_remote') AND proof_id IS NOT NULL)),
  CHECK (set_by NOT IN ('agent_mcp','agent_cli') OR expires_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS scope_modes_lookup ON scope_modes(active, scope, target_id);

CREATE TABLE IF NOT EXISTS permanent_boundaries (
  boundary_id TEXT PRIMARY KEY,                      -- 'pb_' + 16 hex
  kind TEXT NOT NULL CHECK (kind IN ('require_approval_external_send','require_approval_public_push','deny_outbound_terms',
    'deny_em_dash_external','deny_secrets_and_local_paths','deny_destructive_shell',
    'cli_hook_bypass','cli_permission_escalation','cli_cloud_escape','cli_capability_escalation')),
  config_json TEXT NOT NULL DEFAULT '{}',            -- terms, channels, repos, missions, surfaces; terms are operator config (D7)
  enforcement TEXT NOT NULL DEFAULT 'block' CHECK (enforcement IN ('block','approve','observe')),
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'human_cli' CHECK (created_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','auto_policy')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,                                -- NULL = permanent; required for rows created on win32 (D21)
  removed_at INTEGER,
  removed_by TEXT CHECK (removed_by IS NULL OR removed_by IN ('human_cli','human_ui','human_remote')),
  removed_proof_id TEXT,
  CHECK (active = 1 OR (removed_at IS NOT NULL AND removed_by IS NOT NULL AND removed_proof_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS boundaries_active ON permanent_boundaries(active, kind);

CREATE TABLE IF NOT EXISTS external_actions (
  action_id TEXT PRIMARY KEY,                        -- 'ea_' + 12 hex
  ts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  mission_id TEXT,
  session_id TEXT NOT NULL,                          -- 'align-cli' for rows the CLI records itself (PR 6 --post-pr)
  harness TEXT NOT NULL,
  call_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('email','slack','chat','github_pr','github_push','gdrive','linkedin','buffer','form',
    'cloud_vm','package_registry','deploy','calendar','issue_tracker','other')),
  operation TEXT NOT NULL,
  recipient_or_target TEXT NOT NULL,                 -- scrubbed, <= 300 chars
  subject_or_summary TEXT,                           -- scrubbed, <= 200 chars
  preview TEXT,                                      -- scrubbed, <= 300 chars
  checks_json TEXT,                                  -- [{ "check": "secrets", "result": "pass" }, ...], labels only
  status TEXT NOT NULL CHECK (status IN ('drafted','pending_approval','approved','sent','unconfirmed','blocked','failed','denied','expired')),
  blocked_reason TEXT,
  receipt_url TEXT,                                  -- https URL or channel-tagged id; never file: or a local path
  payload_sha256 TEXT,
  approval_token_hash TEXT,                          -- sha256 of the newest remote token (PR 5)
  approval_expires_at INTEGER,
  approval_consumed_at INTEGER,
  approval_proof_id TEXT,                            -- human_confirmations.confirmation_id
  approved_by TEXT CHECK (approved_by IS NULL OR approved_by IN ('human_cli','human_ui','human_remote')),
  approval_method TEXT CHECK (approval_method IS NULL OR approval_method IN ('touch_id','tty_ed25519','remote_token')),
  approved_via TEXT,
  approved_at INTEGER,
  CHECK (approved_via IS NULL OR (approved_by = 'human_remote' AND approved_via IN ('slack','teams','telegram'))),
  CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND approval_proof_id IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ext_actions_mission ON external_actions(mission_id, ts);
CREATE INDEX IF NOT EXISTS ext_actions_status ON external_actions(status, ts);
CREATE INDEX IF NOT EXISTS ext_actions_hold ON external_actions(session_id, payload_sha256, status);
CREATE INDEX IF NOT EXISTS ext_actions_call ON external_actions(session_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ext_actions_ts ON external_actions(ts);

CREATE TABLE IF NOT EXISTS lanes (
  lane_id TEXT PRIMARY KEY,                          -- 'ln_<name>'; retired as 'ln_<name>.<ts36>'
  mission_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  git_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  port_start INTEGER NOT NULL,
  port_end INTEGER NOT NULL,
  leased_globs_json TEXT NOT NULL DEFAULT '[]',
  owner_session_id TEXT,
  owner_harness TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','verified','landed','abandoned')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (port_start >= 1024 AND port_end <= 65535 AND port_end >= port_start AND NOT (3100 BETWEEN port_start AND port_end))
);
CREATE UNIQUE INDEX IF NOT EXISTS lanes_worktree_live ON lanes(worktree_path) WHERE status IN ('active','verified');
CREATE INDEX IF NOT EXISTS lanes_repo_active ON lanes(repo_root, status) WHERE status IN ('active','verified');

CREATE TABLE IF NOT EXISTS watches (
  watch_id TEXT PRIMARY KEY,                         -- 'wt_' + 16 hex
  mission_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('pid','file_mtime','file_regex','cmd_exit','github_pr','github_ci','session_done','session_idle','cloud_vm_lease','colab_lease')),
  label TEXT NOT NULL,
  target_json TEXT NOT NULL,
  repo_root TEXT,
  workstream_id TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','auto_watcher')),
  created_session_id TEXT,
  poll_interval_ms INTEGER NOT NULL DEFAULT 15000,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','triggered','failed','cancelled','expired')),
  last_state_hash TEXT,
  last_state_summary TEXT,
  last_checked_at INTEGER,
  trigger_reason TEXT,
  auto_heal INTEGER NOT NULL DEFAULT 0,
  heal_attempts INTEGER NOT NULL DEFAULT 0,
  heal_sha TEXT,
  heal_sha_attempts INTEGER NOT NULL DEFAULT 0,
  notify_channels_json TEXT NOT NULL DEFAULT '["desktop","terminal"]',
  wake_target_mission_id TEXT,
  wake_target_session_id TEXT,
  created_at INTEGER NOT NULL,
  triggered_at INTEGER,
  expires_at INTEGER NOT NULL,
  CHECK (kind <> 'cmd_exit' OR created_by = 'human_cli')   -- spec 7; PR 5 refuses cmd_exit for everyone for now
);
CREATE INDEX IF NOT EXISTS watches_active ON watches(status, last_checked_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS watches_kind ON watches(kind, status);

CREATE TABLE IF NOT EXISTS notifications (
  notif_id TEXT PRIMARY KEY,                         -- 'nt_' + 16 hex
  dedupe_key TEXT NOT NULL,
  mission_id TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('attention','watch','circuit_breaker','boundary_approval','resource_guard','daily_brief','failover','model_mismatch')),
  severity TEXT NOT NULL CHECK (severity IN ('high','medium','low')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  action_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('desktop','slack','teams','telegram','terminal','webhook')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','suppressed','failed')),
  card_json TEXT,                                    -- CardSpec, never a token
  ref TEXT,                                          -- transport message ref
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  acked_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS notifications_dedupe ON notifications(dedupe_key, created_at);
CREATE INDEX IF NOT EXISTS notifications_queue ON notifications(status, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS notifications_open ON notifications(created_at) WHERE acked_at IS NULL;

CREATE TABLE IF NOT EXISTS fleet_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  on_a_call INTEGER NOT NULL DEFAULT 0,
  on_a_call_since INTEGER,
  on_a_call_by TEXT,                                 -- who turned the call on (an actor); only a person's call holds alerts (PR 5 fixes, D12)
  paused_by_call_json TEXT NOT NULL DEFAULT '[]',
  quiet_hours_json TEXT,
  focus_targets_json TEXT,                           -- [{ "match": "<focus key>", "share": 0..100 }]; written by align focus (PR 1), read by audit
  afk_since_ts INTEGER,                              -- v15: AFK autopilot latch start time
  afk_remote_mission_id TEXT,                        -- v15: optional flagship mission armed for Remote Control while AFK
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO fleet_state (id, on_a_call, updated_at) VALUES (1, 0, 0);

CREATE TABLE IF NOT EXISTS audit_snapshots (
  snapshot_id TEXT PRIMARY KEY,                      -- 'au_' + 16 hex
  window_key TEXT NOT NULL,                          -- 'resources' | '<N>[mhd]' | 'day:YYYY-MM-DD'
  from_ts INTEGER NOT NULL,
  to_ts INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_snapshots_window ON audit_snapshots(window_key, created_at);

CREATE TABLE IF NOT EXISTS human_confirmations (
  confirmation_id TEXT PRIMARY KEY,                  -- 'hc_' + 16 hex
  kind TEXT NOT NULL CHECK (kind IN ('mission_pass','mode_relax','boundary_remove','action_approve','fleet_resume','cli_override')),
  what TEXT NOT NULL,                                -- canonical JSON the signature covers
  scope_sha256 TEXT NOT NULL,                        -- sha256(what)
  actor TEXT NOT NULL CHECK (actor IN ('human_cli','human_ui','human_remote')),
  method TEXT NOT NULL CHECK (method IN ('touch_id','tty_ed25519','remote_token')),
  via TEXT,
  decision_payload TEXT NOT NULL,
  decision_signature TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  bound_to TEXT,                                     -- the row this proof was spent on (single use)
  bound_at INTEGER,
  CHECK (via IS NULL OR (actor = 'human_remote' AND via IN ('slack','teams','telegram'))),
  CHECK ((actor = 'human_remote') = (method = 'remote_token'))
);
CREATE INDEX IF NOT EXISTS human_confirmations_scope ON human_confirmations(scope_sha256, created_at);

CREATE TABLE IF NOT EXISTS dispatches (
  dispatch_id TEXT PRIMARY KEY,                      -- 'dp_' + 16 hex
  mission_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  task_sha256 TEXT NOT NULL,
  task TEXT NOT NULL,                                -- scrubbed, <= 8000 chars
  verify_cmd TEXT,                                   -- text for the worker; align-d never runs it
  budget_micros INTEGER,
  requested_tier TEXT CHECK (requested_tier IS NULL OR requested_tier IN ('frontier','standard','fast')),
  requested_model TEXT,
  from_harness TEXT,
  from_cwd TEXT,
  from_session_id TEXT,                              -- the caller's own session when Align could tell (PR 2)
  rung TEXT NOT NULL CHECK (rung IN ('mailbox','wake','spawn','deferred')),
  state TEXT NOT NULL CHECK (state IN ('queued','delivered','spawning','spawned','spawn_failed','spawn_deferred','linked')),
  message_id TEXT,
  target_session_id TEXT,
  spawn_cwd TEXT,
  spawn_pid INTEGER,
  lane_id TEXT,                                      -- PR 4
  observed_model TEXT,
  mismatch INTEGER NOT NULL DEFAULT 0,
  budget_tripped_at INTEGER,                         -- D27: set once when linked spend crosses budget_micros (PR 4)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS dispatches_mission ON dispatches(mission_id, created_at);
CREATE INDEX IF NOT EXISTS dispatches_open ON dispatches(state, created_at) WHERE state IN ('queued','spawning','spawned');
-- The dispatch tick reads these every 2 s (engine/dispatch.ts deliverDeferred, checkModels): only the rows still
-- waiting, never the whole table of past dispatches.
CREATE INDEX IF NOT EXISTS dispatches_deferred ON dispatches(created_at, dispatch_id) WHERE state = 'spawn_deferred';
CREATE INDEX IF NOT EXISTS dispatches_model_check ON dispatches(created_at)
  WHERE observed_model IS NULL AND (requested_model IS NOT NULL OR requested_tier IS NOT NULL);
-- The budget check (engine/dispatch.ts BUDGET_CHECK_SQL) pages through only the dispatches whose budget is still open.
CREATE INDEX IF NOT EXISTS dispatches_budget ON dispatches(created_at, dispatch_id)
  WHERE budget_micros IS NOT NULL AND budget_tripped_at IS NULL AND target_session_id IS NOT NULL AND state IN ('delivered','spawned','linked');

CREATE TABLE IF NOT EXISTS remote_tokens (
  token_hash TEXT PRIMARY KEY,                       -- sha256 hex of the token; the token itself is never stored
  transport TEXT NOT NULL CHECK (transport IN ('slack','teams','telegram')),
  action_kind TEXT NOT NULL CHECK (action_kind IN ('external_action','failover','watch','relax','test')),
  action_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  allowed_json TEXT NOT NULL,
  message_ref TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by TEXT,
  decision TEXT
);
CREATE INDEX IF NOT EXISTS remote_tokens_action ON remote_tokens(action_kind, action_id, created_at);

CREATE TABLE IF NOT EXISTS failovers (
  failover_id TEXT PRIMARY KEY,                      -- 'fo_' + 16 hex
  mission_id TEXT,
  session_id TEXT NOT NULL,
  from_harness TEXT NOT NULL,
  to_harness TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('usage_limit','overload')),
  status TEXT NOT NULL CHECK (status IN ('prompted','dispatched','held','failed','no_target')),
  decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN ('human_cli','human_remote','auto')),
  decided_via TEXT CHECK (decided_via IS NULL OR decided_via IN ('slack','teams','telegram')),
  note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS failovers_open ON failovers(from_harness, status, created_at);

-- v15: Governed launches and passive lane UI verification evidence.
CREATE TABLE IF NOT EXISTS launches (
  launch_id TEXT PRIMARY KEY,
  mission_id TEXT,
  lane_id TEXT,
  session_id TEXT,
  harness TEXT NOT NULL,
  recipe TEXT,
  exec_mode TEXT NOT NULL CHECK (exec_mode IN ('interactive','bg','tmux','remote','headless')),
  bg_handle TEXT,
  remote_url_expires_at INTEGER,
  launched_by TEXT NOT NULL CHECK (launched_by IN ('human_cli','human_ui')),
  policy_digest TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS launches_mission ON launches(mission_id, created_at);
CREATE INDEX IF NOT EXISTS launches_session ON launches(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS launches_created ON launches(created_at);

CREATE TABLE IF NOT EXISTS lane_ui_evidence (
  lane_id TEXT PRIMARY KEY,
  mission_id TEXT,
  route TEXT,
  console_errors INTEGER NOT NULL DEFAULT 0,
  network_5xx INTEGER NOT NULL DEFAULT 0,
  screenshot_path TEXT,
  observed_at INTEGER NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0,1))
);
CREATE INDEX IF NOT EXISTS lane_ui_evidence_mission ON lane_ui_evidence(mission_id, observed_at);
`;

/** Columns added after v1, applied with ALTER TABLE when an older database is opened (idempotent). */
export const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "scope_modes", column: "remote_keys_json", ddl: "ALTER TABLE scope_modes ADD COLUMN remote_keys_json TEXT" },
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
  // v14: Mission Control
  { table: "exec_spans", column: "poll_count", ddl: "ALTER TABLE exec_spans ADD COLUMN poll_count INTEGER NOT NULL DEFAULT 0" },
  { table: "exec_spans", column: "max_file_edits", ddl: "ALTER TABLE exec_spans ADD COLUMN max_file_edits INTEGER NOT NULL DEFAULT 0" },
  { table: "exec_spans", column: "thrashed_file", ddl: "ALTER TABLE exec_spans ADD COLUMN thrashed_file TEXT" },
  { table: "exec_events", column: "verify_tail", ddl: "ALTER TABLE exec_events ADD COLUMN verify_tail TEXT" },
  { table: "sessions", column: "mission_id", ddl: "ALTER TABLE sessions ADD COLUMN mission_id TEXT" },
  { table: "sessions", column: "compaction_count", ddl: "ALTER TABLE sessions ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "pr_number", ddl: "ALTER TABLE sessions ADD COLUMN pr_number INTEGER" },
  { table: "sessions", column: "ticket_id", ddl: "ALTER TABLE sessions ADD COLUMN ticket_id TEXT" },
  { table: "sessions", column: "transcript_bytes", ddl: "ALTER TABLE sessions ADD COLUMN transcript_bytes INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "pause_origin", ddl: "ALTER TABLE sessions ADD COLUMN pause_origin TEXT CHECK (pause_origin IS NULL OR pause_origin IN ('manual','on_a_call','breaker','fleet_all'))" },
  { table: "sessions", column: "paused_by", ddl: "ALTER TABLE sessions ADD COLUMN paused_by TEXT CHECK (paused_by IS NULL OR paused_by IN ('human_cli','human_ui','human_remote','agent_mcp','agent_cli','auto_policy'))" },
  { table: "mailbox_messages", column: "origin", ddl: "ALTER TABLE mailbox_messages ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin IN ('agent_peer','workspace'))" },
  { table: "sessions", column: "handoff_sha", ddl: "ALTER TABLE sessions ADD COLUMN handoff_sha TEXT" },
  { table: "sessions", column: "handoff_retry_hash", ddl: "ALTER TABLE sessions ADD COLUMN handoff_retry_hash TEXT" },
  { table: "sessions", column: "handoff_at", ddl: "ALTER TABLE sessions ADD COLUMN handoff_at INTEGER" },
  { table: "sessions", column: "proof_gate_retries", ddl: "ALTER TABLE sessions ADD COLUMN proof_gate_retries INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "proof_gate_state", ddl: "ALTER TABLE sessions ADD COLUMN proof_gate_state TEXT" },
  { table: "sessions", column: "proof_gate_at", ddl: "ALTER TABLE sessions ADD COLUMN proof_gate_at INTEGER" },
  // The time the hooks took over a session that was already under way, until its transcript has filled in what came
  // before (hooks/handler.ts, workers/tailer.ts). Null: recorded from its start, as far as Align can tell.
  { table: "sessions", column: "recorded_from", ddl: "ALTER TABLE sessions ADD COLUMN recorded_from INTEGER" },
  // Tool calls the hooks could not hand over and no log filled in (engine/missed.ts): how many, and from when to when.
  { table: "sessions", column: "missed_calls", ddl: "ALTER TABLE sessions ADD COLUMN missed_calls INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "missed_from", ddl: "ALTER TABLE sessions ADD COLUMN missed_from INTEGER" },
  { table: "sessions", column: "missed_to", ddl: "ALTER TABLE sessions ADD COLUMN missed_to INTEGER" },
  // The checkout an edit or a check worked in, when that is not the session's own, and the folders of the checks of its line (engine/places.ts).
  { table: "exec_events", column: "checkout", ddl: "ALTER TABLE exec_events ADD COLUMN checkout TEXT" },
  { table: "exec_events", column: "check_dirs", ddl: "ALTER TABLE exec_events ADD COLUMN check_dirs TEXT" },
  // v14, added by PR 2 (D12, additive): a v14 ledger made before it gets the column too.
  { table: "dispatches", column: "from_session_id", ddl: "ALTER TABLE dispatches ADD COLUMN from_session_id TEXT" },
  // v14, added by PR 2 (D12, additive): the harness and folder of an agent peer message's sender, so senders Align could
  // not tell by session are rate limited apart by these (engine/dispatch.ts peerMessagesSent), like their dispatches.
  { table: "mailbox_messages", column: "from_harness", ddl: "ALTER TABLE mailbox_messages ADD COLUMN from_harness TEXT" },
  { table: "mailbox_messages", column: "from_cwd", ddl: "ALTER TABLE mailbox_messages ADD COLUMN from_cwd TEXT" },
  // v14, added by the PR 5 fixes (D12, additive): who turned On a Call on. Notices are held only during a call a
  // person turned on (engine/fleet.ts callHoldsAlerts); a call an agent's shell started pauses sessions and nothing else.
  { table: "fleet_state", column: "on_a_call_by", ddl: "ALTER TABLE fleet_state ADD COLUMN on_a_call_by TEXT" },
  // v14: the workspace directive a goal owner's answer came in (origin 'workspace').
  { table: "mailbox_messages", column: "directive_id", ddl: "ALTER TABLE mailbox_messages ADD COLUMN directive_id TEXT" },
  // v15: AFK autopilot metadata on fleet_state.
  { table: "fleet_state", column: "afk_since_ts", ddl: "ALTER TABLE fleet_state ADD COLUMN afk_since_ts INTEGER" },
  { table: "fleet_state", column: "afk_remote_mission_id", ddl: "ALTER TABLE fleet_state ADD COLUMN afk_remote_mission_id TEXT" },
];

/** Indexes over added columns; created after the migration so older databases get them too. */
export const POST_MIGRATION = `
CREATE UNIQUE INDEX IF NOT EXISTS sessions_handoff_retry ON sessions(handoff_retry_hash) WHERE handoff_retry_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_milestone ON exec_spans(milestone_at) WHERE milestone_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_idle_since ON sessions(idle_since) WHERE idle_since IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_recorded_from ON sessions(recorded_from) WHERE recorded_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS mailbox_delivered ON mailbox_messages(delivered_at) WHERE delivered_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS mailbox_directive ON mailbox_messages(directive_id) WHERE directive_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS escalations_question ON escalations(question_id) WHERE question_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ev_ws_verify ON exec_events(workstream_id, is_verify, ts);
CREATE INDEX IF NOT EXISTS ev_ws_checkout ON exec_events(workstream_id, ts) WHERE checkout IS NOT NULL;
CREATE INDEX IF NOT EXISTS ev_checkout ON exec_events(checkout, ts) WHERE checkout IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_ws_cover ON exec_spans(workstream_id, ended_at, started_at, commands_run, commands_failed);
CREATE INDEX IF NOT EXISTS spans_ws_repo ON exec_spans(workstream_id, repo_root, ended_at);
CREATE INDEX IF NOT EXISTS sessions_by_ws_prompt ON sessions(workstream_id, latest_user_prompt_at);
CREATE INDEX IF NOT EXISTS spans_ws_outcome ON exec_spans(workstream_id, ended_at) WHERE outcome_tail IS NOT NULL OR git_milestones_json IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_ws_milestone ON exec_spans(workstream_id, ended_at) WHERE git_milestones_json IS NOT NULL;
-- v14: Mission Control. Indexes over v14 columns live here, never in SCHEMA, which runs before migrate() adds them.
CREATE INDEX IF NOT EXISTS sessions_by_mission ON sessions(mission_id, last_active_at) WHERE mission_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS spans_thrash ON exec_spans(ended_at) WHERE max_file_edits >= 4 OR poll_count >= 5;
CREATE INDEX IF NOT EXISTS ev_control_err ON exec_events(ts) WHERE kind = 'control' AND status = 'error';
CREATE INDEX IF NOT EXISTS mailbox_peer_rate ON mailbox_messages(from_session_id, created_at) WHERE origin = 'agent_peer';
`;
