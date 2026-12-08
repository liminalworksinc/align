// Schema migration 39:
// 1. Widen v2_sessions and v3_relay_sessions to 6 canonical harnesses and add honest capability columns on v2_sessions.
// 2. Widen v3_approval_keys and v3_approval_key_requests for multi-algorithm, non-conflated approval assurance, and
//    record approval_assurance on v3_person_rules and v3_relay_decisions.
// 3. Add zero-bytes-at-rest shareable handoff invites (v3_handoff_invites) and workspace invite policy.
export const MIGRATION_39 = `
  -- Part 1: 6-harness sessions + honest capability metadata on v2_sessions (preserving indexes, FKs, and dispatch triggers).
  CREATE TABLE v2_sessions_next (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL,
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex','antigravity','cursor','gemini-cli','opencode')),
    repo_key TEXT NOT NULL,
    repo_alias TEXT,
    title TEXT,
    started_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('shared','suspended','stopped')),
    stopped_at TEXT,
    governing_goal_id TEXT,
    governing_alignment_id TEXT,
    agent_stopped INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('device_signed_out','member_removed')),
    work_signals INTEGER CHECK (work_signals IN (0, 1)),
    analysis_deleted_at TEXT,
    enforcement_tier TEXT CHECK (enforcement_tier IS NULL OR enforcement_tier IN ('hard_fail_closed','advisory_hooks','mcp_read_only')),
    metering_fidelity TEXT CHECK (metering_fidelity IS NULL OR metering_fidelity IN ('exact_tokens','plugin_reported','partial_unmetered','none')),
    bypasses_pre_tool_json TEXT,
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_sessions_next (
    ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at,
    governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at, ended_reason,
    work_signals, analysis_deleted_at
  )
    SELECT ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at,
      governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at, ended_reason,
      work_signals, analysis_deleted_at
    FROM v2_sessions;
  DROP TABLE v2_sessions;
  ALTER TABLE v2_sessions_next RENAME TO v2_sessions;
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);
  CREATE INDEX v2_sessions_user ON v2_sessions(ws_id, user_id);
  CREATE TRIGGER v2_decision_dispatch_21 BEFORE UPDATE OF state, device_id, analysis_deleted_at ON v2_sessions
    BEGIN
      SELECT RAISE(ABORT, 'decision dispatch active')
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = OLD.ws_id
          AND (w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results') AND (NEW.state IS NOT OLD.state OR NEW.device_id IS NOT OLD.device_id OR NEW.analysis_deleted_at IS NOT OLD.analysis_deleted_at)) AND w.until_ms > 0);
      UPDATE v2_model_send_windows SET revision = lower(hex(randomblob(16)))
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = v2_model_send_windows.ws_id
          AND w.capability = v2_model_send_windows.capability AND w.ws_id = OLD.ws_id AND (w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results') AND (NEW.state IS NOT OLD.state OR NEW.device_id IS NOT OLD.device_id OR NEW.analysis_deleted_at IS NOT OLD.analysis_deleted_at)));
    END;
  CREATE TRIGGER v2_decision_dispatch_22 BEFORE UPDATE OF work_signals ON v2_sessions
    BEGIN
      SELECT RAISE(ABORT, 'decision dispatch active')
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = OLD.ws_id
          AND (w.capability = 'work_signals' AND NEW.work_signals IS NOT OLD.work_signals AND NEW.work_signals = 0) AND w.until_ms > 0);
      UPDATE v2_model_send_windows SET revision = lower(hex(randomblob(16)))
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = v2_model_send_windows.ws_id
          AND w.capability = v2_model_send_windows.capability AND w.ws_id = OLD.ws_id AND (w.capability = 'work_signals' AND NEW.work_signals IS NOT OLD.work_signals AND NEW.work_signals = 0));
    END;
  CREATE TRIGGER v2_decision_dispatch_23 BEFORE DELETE ON v2_sessions
    BEGIN
      SELECT RAISE(ABORT, 'decision dispatch active')
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = OLD.ws_id
          AND (w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results')) AND w.until_ms > 0);
      UPDATE v2_model_send_windows SET revision = lower(hex(randomblob(16)))
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = v2_model_send_windows.ws_id
          AND w.capability = v2_model_send_windows.capability AND w.ws_id = OLD.ws_id AND (w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results')));
    END;

  CREATE TABLE v3_relay_sessions_next (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex','antigravity','cursor','gemini-cli','opencode')),
    opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)),
    epoch INTEGER NOT NULL CHECK (epoch > 0),
    last_seen_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(ws_id, id),
    UNIQUE(ws_id, device_id, harness)
  ) STRICT;
  INSERT INTO v3_relay_sessions_next (id, ws_id, owner_id, device_id, harness, opted_in, epoch, last_seen_at, created_at)
    SELECT id, ws_id, owner_id, device_id,
      CASE harness WHEN 'claude' THEN 'claude-code' WHEN 'agy' THEN 'antigravity' ELSE harness END,
      opted_in, epoch, last_seen_at, created_at
    FROM v3_relay_sessions;
  DROP TABLE v3_relay_sessions;
  ALTER TABLE v3_relay_sessions_next RENAME TO v3_relay_sessions;

  -- Part 2: multi-algorithm, non-conflated approval keys and assurance provenance.
  CREATE TABLE v3_approval_keys_next (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL,
    key_alg TEXT NOT NULL DEFAULT 'ecdsa-p256' CHECK (key_alg IN ('ecdsa-p256','ed25519')),
    assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id','passkey','software-key')),
    registered_at INTEGER NOT NULL,
    CHECK ((key_alg = 'ecdsa-p256' AND length(public_key) = 88)
        OR (key_alg = 'ed25519' AND public_key LIKE 'ed25519:%' AND length(public_key) = 52)),
    CHECK (NOT (assurance = 'touch-id' AND key_alg <> 'ecdsa-p256'))
  ) STRICT;
  INSERT INTO v3_approval_keys_next (device_id, user_id, key_id, public_key, key_alg, assurance, registered_at)
    SELECT device_id, user_id, key_id, public_key, 'ecdsa-p256', 'touch-id', registered_at
    FROM v3_approval_keys;
  DROP TABLE v3_approval_keys;
  ALTER TABLE v3_approval_keys_next RENAME TO v3_approval_keys;

  CREATE TABLE v3_approval_key_requests_next (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL,
    key_alg TEXT NOT NULL DEFAULT 'ecdsa-p256' CHECK (key_alg IN ('ecdsa-p256','ed25519')),
    assurance TEXT NOT NULL DEFAULT 'touch-id' CHECK (assurance IN ('touch-id','passkey','software-key')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    CHECK ((key_alg = 'ecdsa-p256' AND length(public_key) = 88)
        OR (key_alg = 'ed25519' AND public_key LIKE 'ed25519:%' AND length(public_key) = 52)),
    CHECK (NOT (assurance = 'touch-id' AND key_alg <> 'ecdsa-p256'))
  ) STRICT;
  INSERT INTO v3_approval_key_requests_next (id, code_hash, device_id, user_id, key_id, public_key, key_alg, assurance, created_at, expires_at, decided_at)
    SELECT id, code_hash, device_id, user_id, key_id, public_key, 'ecdsa-p256', 'touch-id', created_at, expires_at, decided_at
    FROM v3_approval_key_requests;
  DROP TABLE v3_approval_key_requests;
  ALTER TABLE v3_approval_key_requests_next RENAME TO v3_approval_key_requests;
  CREATE INDEX v3_approval_key_requests_device ON v3_approval_key_requests(device_id, expires_at);

  ALTER TABLE v3_person_rules ADD COLUMN approval_assurance TEXT CHECK (approval_assurance IS NULL OR approval_assurance IN ('touch-id','passkey','software-key'));
  UPDATE v3_person_rules SET approval_assurance = 'touch-id' WHERE source = 'device' AND approval_assurance IS NULL;
  ALTER TABLE v3_relay_decisions ADD COLUMN approval_assurance TEXT CHECK (approval_assurance IS NULL OR approval_assurance IN ('touch-id','passkey','software-key'));
  UPDATE v3_relay_decisions SET approval_assurance = 'touch-id' WHERE approval_assurance IS NULL;

  -- Part 3: zero-bytes-at-rest shareable handoff invites and workspace invite policy.
  CREATE TABLE v3_handoff_invites (
    id TEXT PRIMARY KEY,
    invite_id TEXT NOT NULL UNIQUE REFERENCES v2_invites(id) ON DELETE CASCADE,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    sender_device_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('review','change','message')),
    summary TEXT NOT NULL CHECK (length(summary) <= 200),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 262144),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (expires_at > created_at AND expires_at - created_at <= 259200000),
    UNIQUE (ws_id, sender_id, correlation_id),
    FOREIGN KEY (ws_id, invite_id) REFERENCES v2_invites(ws_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX v3_handoff_invites_ws ON v3_handoff_invites(ws_id, expires_at);
  CREATE INDEX v3_handoff_invites_sender ON v3_handoff_invites(ws_id, sender_id, created_at);
  CREATE INDEX v3_handoff_invites_expiry ON v3_handoff_invites(expires_at);

  ALTER TABLE v2_workspaces ADD COLUMN members_may_send_handoff_invites INTEGER NOT NULL DEFAULT 1 CHECK (members_may_send_handoff_invites IN (0,1));
`;
