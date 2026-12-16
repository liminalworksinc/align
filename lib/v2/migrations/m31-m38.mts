// Schema migrations 31 to 38.
export const MIGRATIONS_31_38: readonly string[] = [
  // Migration 31: goal-list reviews, legacy workspace type and monthly aggregate releases.
  `
  ALTER TABLE v2_workspaces ADD COLUMN is_sample INTEGER CHECK (is_sample IN (0,1));
  UPDATE v2_workspaces SET is_sample = (
    SELECT CASE json_extract(props, '$.kind') WHEN 'sample' THEN 1 WHEN 'blank' THEN 0 END
    FROM v2_events WHERE name = 'workspace_created' AND ws_id = v2_workspaces.id
  );
  CREATE TABLE v2_goal_review_releases (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    period_end TEXT NOT NULL,
    usage_hash TEXT,
    PRIMARY KEY (ws_id, period_end)
  );
  CREATE TABLE v2_goal_list_reviews (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    period_end TEXT NOT NULL,
    reviewed_at TEXT,
    deferred_until TEXT,
    PRIMARY KEY (ws_id, user_id),
    CHECK ((reviewed_at IS NULL) <> (deferred_until IS NULL))
  );
  CREATE TABLE v2_goal_list_snoozes (
    ws_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    until_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, user_id, goal_id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  `,
  // Migration 32: explicit sharing choices and short-lived private findings.
  `
  ALTER TABLE v2_sessions ADD COLUMN work_signals INTEGER CHECK (work_signals IN (0, 1));
  ALTER TABLE v2_sessions ADD COLUMN analysis_deleted_at TEXT;
  ALTER TABLE v2_devices ADD COLUMN legacy_work_signals INTEGER NOT NULL DEFAULT 0 CHECK (legacy_work_signals IN (0, 1));
  UPDATE v2_devices SET legacy_work_signals = 1;
  CREATE TABLE v2_data_restrictions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    tier INTEGER NOT NULL CHECK (tier BETWEEN 1 AND 4),
    PRIMARY KEY (ws_id, tier)
  );
  CREATE TABLE v2_device_result_consent (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    enabled_at TEXT NOT NULL
  );
  CREATE TABLE v2_analysis_findings (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    limit_id TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('wording','example','tool','file','git')),
    digest TEXT NOT NULL,
    turn_started_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, device_id, id),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_analysis_expiry ON v2_analysis_findings(turn_started_at);
  CREATE INDEX v2_analysis_receipt_expiry ON v2_analysis_findings(received_at);
  `,
  // Migration 33: workspace decision service and confirmed local suggestion provenance.
  `
  CREATE TABLE v2_workspace_decision_services (
    ws_id TEXT PRIMARY KEY REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    revision TEXT NOT NULL
  );
  CREATE TABLE v2_epochs_next (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    goal_id TEXT,
    goal_version_at_start INTEGER,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    root_turn TEXT,
    cause TEXT NOT NULL,
    authority TEXT NOT NULL CHECK (authority IN ('none','own','pod','alignment')),
    alignment_id TEXT,
    created_at TEXT NOT NULL,
    spend_team_id TEXT,
    origin TEXT CHECK (origin IN (
      'hand', 'folder_rule', 'anchor_hint', 'alignment', 'switch_request', 'past_import',
      'suggested_agent', 'suggested_model', 'suggested_rule'
    )),
    PRIMARY KEY (ws_id, session_key, epoch_id),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_epochs_next (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, ends_at,
      root_turn, cause, authority, alignment_id, created_at, spend_team_id, origin)
    SELECT ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, ends_at,
      root_turn, cause, authority, alignment_id, created_at, spend_team_id,
      CASE WHEN goal_id IS NULL AND origin IN ('suggested_agent', 'suggested_model', 'suggested_rule')
        THEN NULL ELSE origin END FROM v2_epochs;
  DROP TABLE v2_epochs;
  ALTER TABLE v2_epochs_next RENAME TO v2_epochs;
  CREATE UNIQUE INDEX v2_epochs_open ON v2_epochs(ws_id, session_key) WHERE ends_at IS NULL;
  `,
  // Migration 34: deliberate excerpts and the evidence label for model checks.
  `
  CREATE TABLE v2_device_excerpt_consent (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0)
  );
  CREATE TABLE v2_model_send_windows (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('suggestion', 'limit_check')),
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (ws_id, capability)
  );
  CREATE TABLE v2_model_check_blocks (
    ws_id TEXT PRIMARY KEY REFERENCES v2_workspaces(id) ON DELETE CASCADE
  );
  CREATE TABLE v2_excerpt_share_ids (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_share_workspace ON v2_excerpt_share_ids(ws_id);
  CREATE TABLE v2_excerpt_storage_cleanup (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation BLOB NOT NULL
  );
  CREATE TABLE v2_session_excerpts (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    shared_by TEXT NOT NULL,
    text TEXT NOT NULL,
    purpose TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, shared_by) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_expiry ON v2_session_excerpts(expires_at);
  CREATE INDEX v2_excerpt_session ON v2_session_excerpts(ws_id, session_key);
  CREATE INDEX v2_excerpt_sharer ON v2_session_excerpts(ws_id, shared_by);
  CREATE TABLE v2_excerpt_readers (
    ws_id TEXT NOT NULL,
    excerpt_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (ws_id, excerpt_id, user_id),
    FOREIGN KEY (ws_id, excerpt_id) REFERENCES v2_session_excerpts(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_reader ON v2_excerpt_readers(ws_id, user_id);
  CREATE TRIGGER v2_excerpt_storage_deleted AFTER DELETE ON v2_session_excerpts
  BEGIN
    INSERT INTO v2_excerpt_storage_cleanup VALUES (1, randomblob(16))
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation;
  END;

  ALTER TABLE v2_analysis_findings RENAME TO v2_analysis_findings_previous;
  CREATE TABLE v2_analysis_findings (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    limit_id TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('wording','example','tool','file','git','model')),
    digest TEXT NOT NULL,
    turn_started_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, device_id, id),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE
  );
  INSERT INTO v2_analysis_findings
    (ws_id, session_key, epoch_id, device_id, id, goal_version, limit_id, evidence, digest, turn_started_at, received_at)
    SELECT ws_id, session_key, epoch_id, device_id, id, goal_version, limit_id, evidence, digest, turn_started_at, received_at
    FROM v2_analysis_findings_previous;
  DROP TABLE v2_analysis_findings_previous;
  CREATE INDEX v2_analysis_expiry ON v2_analysis_findings(turn_started_at);
  CREATE INDEX v2_analysis_receipt_expiry ON v2_analysis_findings(received_at);
  `,
  // Migration 35: a short dispatch boundary and a separate answer revision.
  `
  DROP TABLE v2_model_send_windows;
  CREATE TABLE v2_model_send_windows (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('suggestion', 'limit_check', 'excerpt') OR capability IN ('work_signals', 'derived_results')),
    until_ms INTEGER NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (ws_id, capability)
  );
  ${[
    ["v2_data_restrictions", "INSERT", "NEW.ws_id", "(NEW.tier = 1 AND w.capability = 'work_signals') OR (NEW.tier = 2 AND w.capability = 'derived_results') OR (NEW.tier = 3 AND w.capability = 'suggestion') OR (NEW.tier = 4 AND w.capability = 'excerpt')"],
    ["v2_data_restrictions", "DELETE", "OLD.ws_id", "(OLD.tier = 1 AND w.capability = 'work_signals') OR (OLD.tier = 2 AND w.capability = 'derived_results') OR (OLD.tier = 3 AND w.capability = 'suggestion') OR (OLD.tier = 4 AND w.capability = 'excerpt')"],
    ["v2_model_check_blocks", "INSERT", "NEW.ws_id", "w.capability = 'limit_check'"],
    ["v2_model_check_blocks", "DELETE", "OLD.ws_id", "w.capability = 'limit_check'"],
    ["v2_workspace_decision_services", "INSERT", "NEW.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspace_decision_services", "UPDATE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspace_decision_services", "DELETE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_pod_members", "INSERT", "NEW.ws_id", "1"],
    ["v2_pod_members", "UPDATE OF role", "OLD.ws_id", "NEW.role IS NOT OLD.role"],
    ["v2_pod_members", "DELETE", "OLD.ws_id", "1"],
    ["v2_members", "UPDATE OF role", "OLD.ws_id", "NEW.role IS NOT OLD.role"],
    ["v2_members", "DELETE", "OLD.ws_id", "1"],
    ["v2_device_grants", "DELETE", "OLD.ws_id", "1"],
    ["v2_devices", "UPDATE OF revoked_at", "w.ws_id",
      "NEW.revoked_at IS NOT OLD.revoked_at AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.id AND ws_id = w.ws_id)"],
    ["v2_device_excerpt_consent", "UPDATE OF revision", "w.ws_id",
      "NEW.revision IS NOT OLD.revision AND w.capability = 'excerpt' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_device_excerpt_consent", "DELETE", "w.ws_id",
      "w.capability = 'excerpt' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_device_result_consent", "DELETE", "w.ws_id",
      "w.capability = 'derived_results' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_goals", "INSERT", "NEW.ws_id", "w.capability = 'suggestion'"],
    ["v2_goals", "UPDATE OF status, title, visibility, owner_id, pod_id", "OLD.ws_id",
      "w.capability <> 'excerpt' AND (NEW.status IS NOT OLD.status OR NEW.title IS NOT OLD.title OR NEW.visibility IS NOT OLD.visibility OR NEW.owner_id IS NOT OLD.owner_id OR NEW.pod_id IS NOT OLD.pod_id)"],
    ["v2_goals", "DELETE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspaces", "UPDATE OF deleted_at", "OLD.id", "NEW.deleted_at IS NOT OLD.deleted_at"],
    ["v2_sessions", "UPDATE OF state, device_id, analysis_deleted_at", "OLD.ws_id",
      "w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results') AND (NEW.state IS NOT OLD.state OR NEW.device_id IS NOT OLD.device_id OR NEW.analysis_deleted_at IS NOT OLD.analysis_deleted_at)"],
    ["v2_sessions", "UPDATE OF work_signals", "OLD.ws_id",
      "w.capability = 'work_signals' AND NEW.work_signals IS NOT OLD.work_signals AND NEW.work_signals = 0"],
    ["v2_sessions", "DELETE", "OLD.ws_id", "w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results')"],
  ].map(([table, action, workspace, predicate], i) => `
    CREATE TRIGGER v2_decision_dispatch_${i} BEFORE ${action} ON ${table}
    BEGIN
      SELECT RAISE(ABORT, 'decision dispatch active')
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = ${workspace}
          AND (${predicate}) AND w.until_ms > 0);
      UPDATE v2_model_send_windows SET revision = lower(hex(randomblob(16)))
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = v2_model_send_windows.ws_id
          AND w.capability = v2_model_send_windows.capability AND w.ws_id = ${workspace} AND (${predicate}));
    END;
  `).join("\n")}
  `,
  // 36: Pilot 1 lifecycle metadata only. No content, artifacts or execution inputs are stored here.
  `
  CREATE TABLE v2_coord_workstreams (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    adapter_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    fixture_kind TEXT NOT NULL CHECK (fixture_kind IN ('docs_typo','unit_test','wait_for_stop'))
  );
  CREATE TABLE v2_coord_grants (
    id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL REFERENCES v2_coord_workstreams(id) ON DELETE CASCADE,
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    grantee_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    scope_mask INTEGER NOT NULL CHECK (scope_mask BETWEEN 1 AND 15),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    CHECK (expires_at > created_at)
  );
  CREATE INDEX v2_coord_grants_oauth ON v2_coord_grants(oauth_grant_id, expires_at);
  CREATE TABLE v2_coord_tasks (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES v2_coord_grants(id) ON DELETE CASCADE,
    active_attempt_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','awaiting_review','accepted','aborted','failed','stopped')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (id, active_attempt_id) REFERENCES v2_coord_attempts(task_id, id) DEFERRABLE INITIALLY DEFERRED
  );
  CREATE INDEX v2_coord_tasks_grant ON v2_coord_tasks(grant_id, expires_at);
  CREATE TABLE v2_coord_attempts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES v2_coord_tasks(id) ON DELETE CASCADE,
    number INTEGER NOT NULL CHECK (number > 0),
    parent_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','stopped')),
    created_at INTEGER NOT NULL,
    UNIQUE (task_id, id), UNIQUE (task_id, number),
    FOREIGN KEY (task_id, parent_id) REFERENCES v2_coord_attempts(task_id, id)
  );
  CREATE TABLE v2_coord_receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    attempt_id TEXT NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('queued','dispatched','delivered','acknowledged','rejected')),
    recorded_at INTEGER NOT NULL,
    UNIQUE (attempt_id, stage)
  );
  CREATE TABLE v2_coord_controls (
    id TEXT PRIMARY KEY,
    attempt_id TEXT UNIQUE NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    issuer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    requested_at INTEGER NOT NULL
  );
  CREATE TABLE v2_coord_control_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL REFERENCES v2_coord_controls(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('requested','dispatched','interrupt_sent','process_reaped','confirmed','unconfirmed')),
    recorded_at INTEGER NOT NULL,
    observed_at INTEGER,
    evidence TEXT,
    UNIQUE (command_id, state)
  );
  CREATE TABLE v2_coord_reviews (
    id TEXT PRIMARY KEY,
    attempt_id TEXT UNIQUE NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    reviewer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    verdict TEXT NOT NULL CHECK (verdict IN ('accepted','changes_requested','aborted')),
    idempotency_key TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
  );
  CREATE TABLE v2_coord_requests (
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES v2_coord_tasks(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL,
    PRIMARY KEY (oauth_grant_id, actor_id, operation, idempotency_key),
    FOREIGN KEY (task_id, attempt_id) REFERENCES v2_coord_attempts(task_id, id) ON DELETE CASCADE
  );
  `,
  // 37: additive v3 relay rehearsal schema. The runtime is independently gated.
  // Keep this applied SQL immutable. The app checks cross-row participant, session, grant and lineage coherence;
  // persistent relational backstops and expiry indexes require a separately reviewed, forward-only migration.
  `
  CREATE TABLE v3_relay_sessions (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (harness IN ('agy','codex','claude')),
    opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)), epoch INTEGER NOT NULL CHECK (epoch > 0),
    last_seen_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(ws_id,id), UNIQUE(ws_id,device_id,harness)
  ) STRICT;
  CREATE TABLE v3_relay_requests (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    target_session_id TEXT NOT NULL, target_epoch INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message','plan')),
    status TEXT NOT NULL CHECK (status IN ('pending_consent','accepted_awaiting_payload','denied','queued','delivered','acknowledged','completed','cancelled')),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 4096), payload_json TEXT,
    idempotency_key TEXT NOT NULL, task_id TEXT NOT NULL, round INTEGER NOT NULL CHECK (round BETWEEN 1 AND 100),
    parent_request_id TEXT REFERENCES v3_relay_requests(id) ON DELETE CASCADE,
    policy_revision INTEGER NOT NULL, author_authorized_at INTEGER, recipient_accepted_at INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT,
    FOREIGN KEY(ws_id,target_session_id) REFERENCES v3_relay_sessions(ws_id,id) ON DELETE CASCADE,
    UNIQUE(ws_id,sender_id,kind,idempotency_key), UNIQUE(ws_id,task_id,round),
    CHECK ((status IN ('queued','delivered','acknowledged','completed')) = (payload_json IS NOT NULL))
  ) STRICT;
  CREATE INDEX v3_relay_inbox ON v3_relay_requests(ws_id,recipient_id,status,expires_at);
  CREATE TABLE v3_standing_rules (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('message','plan')),
    max_payload_bytes INTEGER NOT NULL CHECK (max_payload_bytes BETWEEN 1 AND 4096),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
  ) STRICT;
  CREATE TABLE v3_transfer_grants (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES v3_relay_requests(id) ON DELETE CASCADE,
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64), policy_revision INTEGER NOT NULL,
    rule_id TEXT REFERENCES v3_standing_rules(id) ON DELETE CASCADE,
    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, voided_at INTEGER
  ) STRICT;
  `,
  // 38: the live relay between two people's computers. New tables only: migration 37 and its rehearsal tables are
  // untouched. The triggers are the database's own backstops (a grant is consumed at most once, a handoff moves only
  // forward, its identity never changes, bytes exist only while it waits to be claimed). No trigger is on a
  // membership, device, rule or account table, so none can block a policy or membership change.
  `
  CREATE TABLE v3_approval_keys (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL CHECK (length(public_key) = 88),
    registered_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE v3_approval_key_requests (
    id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL CHECK (length(public_key) = 88),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER
  ) STRICT;
  CREATE INDEX v3_approval_key_requests_device ON v3_approval_key_requests(device_id, expires_at);
  CREATE TABLE v3_relay_accounts (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)),
    held INTEGER NOT NULL CHECK (held IN (0,1)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ws_id, user_id)
  ) STRICT;
  CREATE TABLE v3_person_rules (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('send','receive')),
    actions TEXT NOT NULL,
    draft_branch INTEGER NOT NULL CHECK (draft_branch IN (0,1)),
    source TEXT NOT NULL CHECK (source IN ('browser','device')),
    device_id TEXT, key_id TEXT, statement_sha256 TEXT, decision_payload TEXT, decision_signature TEXT,
    created_at INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT,
    CHECK (owner_id <> peer_id),
    CHECK ((source = 'device') = (device_id IS NOT NULL AND key_id IS NOT NULL AND statement_sha256 IS NOT NULL
      AND decision_payload IS NOT NULL AND decision_signature IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX v3_person_rules_live ON v3_person_rules(ws_id, owner_id, peer_id, direction) WHERE revoked_at IS NULL;
  CREATE TABLE v3_relay_decisions (
    key_id TEXT NOT NULL, challenge_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    used_for TEXT NOT NULL, used_at INTEGER NOT NULL,
    PRIMARY KEY (key_id, challenge_id)
  ) STRICT;
  CREATE INDEX v3_relay_decisions_age ON v3_relay_decisions(used_at);
  CREATE TABLE v3_relay_seq (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL) STRICT;
  INSERT INTO v3_relay_seq(id, n) VALUES (1, 0);
  CREATE TABLE v3_handoffs (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    sender_device_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('message','review','change')),
    summary TEXT NOT NULL CHECK (length(summary) <= 200),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 262144),
    reply_to TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending_consent','accepted','deliverable','claimed','denied','withdrawn','expired')),
    payload TEXT,
    held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0,1)),
    held_sender INTEGER NOT NULL DEFAULT 0 CHECK (held_sender IN (0,1)),
    held_recipient INTEGER NOT NULL DEFAULT 0 CHECK (held_recipient IN (0,1)),
    sender_authority TEXT NOT NULL CHECK (sender_authority IN ('rule','once')), sender_rule_id TEXT,
    recipient_authority TEXT CHECK (recipient_authority IN ('rule','browser','device')), recipient_rule_id TEXT,
    draft_branch INTEGER NOT NULL DEFAULT 0 CHECK (draft_branch IN (0,1)),
    seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    decided_at INTEGER, decided_by TEXT, claimed_at INTEGER,
    UNIQUE (ws_id, sender_id, correlation_id),
    CHECK (sender_id <> recipient_id),
    CHECK (expires_at > created_at AND expires_at - created_at <= 259200000),
    CHECK (held = (held_sender | held_recipient)),
    CHECK (state IN ('pending_consent','denied','withdrawn','expired') OR recipient_authority IS NOT NULL),
    CHECK ((state = 'deliverable') = (payload IS NOT NULL)),
    CHECK (payload IS NULL OR length(CAST(payload AS BLOB)) = payload_bytes)
  ) STRICT;
  CREATE INDEX v3_handoffs_sender ON v3_handoffs(sender_id, seq);
  CREATE INDEX v3_handoffs_recipient ON v3_handoffs(recipient_id, seq);
  CREATE INDEX v3_handoffs_expiry ON v3_handoffs(expires_at);
  CREATE TABLE v3_delivery_grants (
    id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES v3_handoffs(id) ON DELETE CASCADE,
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 262144),
    sender_revision INTEGER NOT NULL, recipient_revision INTEGER NOT NULL,
    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, voided_at INTEGER,
    CHECK (expires_at > issued_at)
  ) STRICT;
  CREATE TRIGGER v3_handoffs_start BEFORE INSERT ON v3_handoffs
  WHEN NEW.state <> 'pending_consent' OR NEW.payload IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff starts as pending_consent with no bytes'); END;
  CREATE TRIGGER v3_handoffs_fixed BEFORE UPDATE ON v3_handoffs
  WHEN NEW.id IS NOT OLD.id OR NEW.ws_id IS NOT OLD.ws_id OR NEW.sender_id IS NOT OLD.sender_id
    OR NEW.recipient_id IS NOT OLD.recipient_id OR NEW.sender_device_id IS NOT OLD.sender_device_id
    OR NEW.correlation_id IS NOT OLD.correlation_id OR NEW.action IS NOT OLD.action OR NEW.summary IS NOT OLD.summary
    OR NEW.payload_digest IS NOT OLD.payload_digest OR NEW.payload_bytes IS NOT OLD.payload_bytes
    OR NEW.reply_to IS NOT OLD.reply_to OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
  BEGIN SELECT RAISE(ABORT, 'v3 relay: the people, workspace, digest, size, lineage and deadline of a handoff never change'); END;
  CREATE TRIGGER v3_handoffs_state BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state IS NOT OLD.state AND NOT (
    (OLD.state = 'pending_consent' AND NEW.state IN ('accepted','denied','withdrawn','expired')) OR
    (OLD.state = 'accepted' AND NEW.state IN ('deliverable','denied','withdrawn','expired')) OR
    (OLD.state = 'deliverable' AND NEW.state IN ('claimed','denied','withdrawn','expired')))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff moves only pending_consent, accepted, deliverable, claimed, or to a final state'); END;
  CREATE TRIGGER v3_handoffs_accept BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'accepted' AND OLD.state IS NOT 'accepted' AND NOT EXISTS (
    SELECT 1 FROM v3_delivery_grants g WHERE g.handoff_id = NEW.id AND g.consumed_at IS NULL AND g.voided_at IS NULL
      AND g.payload_digest = NEW.payload_digest AND g.payload_bytes = NEW.payload_bytes)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff is accepted only with an unused delivery grant for its bytes'); END;
  CREATE TRIGGER v3_handoffs_deliver BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'deliverable' AND OLD.state IS NOT 'deliverable' AND (NEW.held = 1 OR NOT EXISTS (
    SELECT 1 FROM v3_delivery_grants g WHERE g.handoff_id = NEW.id AND g.consumed_at IS NOT NULL AND g.voided_at IS NULL
      AND g.payload_digest = NEW.payload_digest AND g.payload_bytes = NEW.payload_bytes))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: bytes are stored only against a consumed delivery grant, and never for a held handoff'); END;
  CREATE TRIGGER v3_handoffs_claim BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'claimed' AND OLD.state IS NOT 'claimed' AND (NEW.held = 1 OR NEW.claimed_at IS NULL)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff is claimed with a time, and never while it is held'); END;
  CREATE TRIGGER v3_delivery_grants_once BEFORE UPDATE ON v3_delivery_grants
  WHEN (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS NOT OLD.consumed_at)
    OR (OLD.voided_at IS NOT NULL AND NEW.voided_at IS NOT OLD.voided_at)
    OR (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL AND (OLD.voided_at IS NOT NULL
      OR NEW.consumed_at < OLD.issued_at OR NEW.consumed_at >= OLD.expires_at))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a delivery grant is consumed at most once, and never after it is void or expired'); END;
  CREATE TRIGGER v3_delivery_grants_fixed BEFORE UPDATE ON v3_delivery_grants
  WHEN NEW.id IS NOT OLD.id OR NEW.handoff_id IS NOT OLD.handoff_id OR NEW.payload_digest IS NOT OLD.payload_digest
    OR NEW.payload_bytes IS NOT OLD.payload_bytes OR NEW.sender_revision IS NOT OLD.sender_revision
    OR NEW.recipient_revision IS NOT OLD.recipient_revision OR NEW.issued_at IS NOT OLD.issued_at
    OR NEW.expires_at IS NOT OLD.expires_at
  BEGIN SELECT RAISE(ABORT, 'v3 relay: what a delivery grant covers never changes'); END;
  CREATE TRIGGER v3_delivery_grants_match BEFORE INSERT ON v3_delivery_grants
  WHEN NEW.consumed_at IS NOT NULL OR NEW.voided_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM v3_handoffs h WHERE h.id = NEW.handoff_id AND h.state = 'pending_consent' AND h.held = 0
      AND h.payload_digest = NEW.payload_digest AND h.payload_bytes = NEW.payload_bytes AND h.expires_at = NEW.expires_at)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a delivery grant is issued unused, for a waiting handoff and its exact bytes'); END;
  `,
];
