// Schema migrations 16 to 30.
export const MIGRATIONS_16_30: readonly string[] = [
  // E2E-AGENT B4/G2: a revoked device (logout, removal on the web, signing out everywhere, refresh-token reuse) can't
  // receive a stop, a resume or a release any more, so its sessions end with it: state 'stopped' and ended_reason
  // 'device_signed_out' (lib/v2/devices.ts endDeviceSessions). The Sessions tab says so and refuses stop and resume;
  // the same person's re-paired machine may share such a session again (lib/v2/sessions.ts putSession).
  `
  ALTER TABLE v2_sessions ADD COLUMN ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason = 'device_signed_out');
  `,
  // E2E-AGENT cycle 2: removing a member (or their leaving) ends their live sessions in that workspace the way a
  // revoked device ends its own, with ended_reason 'member_removed' (lib/v2/lifecycle.ts onMemberRemoved): nothing can
  // deliver a stop, a resume or a release to them any more. v2_sessions is rebuilt to widen the CHECK.
  `
  CREATE TABLE v2_sessions_new (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL,
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex')),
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
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_sessions_new SELECT ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at, governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at, ended_reason FROM v2_sessions;
  DROP TABLE v2_sessions;
  ALTER TABLE v2_sessions_new RENAME TO v2_sessions;
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);
  CREATE INDEX v2_sessions_user ON v2_sessions(ws_id, user_id);
  `,
  // E2E-WEB cycle 3 (C3-1): a request target that expired because its session ended (lib/v2/sessions.ts endSessions)
  // keeps why, so the request reads "expired: its sessions ended" and the row "ended: device signed out" or "ended: left
  // the workspace" (never "the goal closed"), even after the session is shared again. NULL: withdrawn or goal closed.
  `
  ALTER TABLE v2_request_targets ADD COLUMN ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('device_signed_out','member_removed'));
  `,
  // E2E-AGENT cycle 5 (section 5): a session whose shared history was deleted leaves a marker, so a device of the account
  // that shared it, asking to delete it again (queued while it was deleted on the web, say), hears 410 history_deleted
  // and stops asking. Only a hash of the person and the session key is kept: no row names the session or the person.
  `
  CREATE TABLE v2_deleted_sessions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, key_hash)
  );
  `,
  // E2E-WEB cycle 7 (W4): a device's name is decided when its pairing is approved (the person is known then), so the
  // approval page names the device as it is stored ("<name> (2)" included); the token poll uses it unless `replaces`
  // frees the plain name. Approved names waiting for their poll are held, so two approvals at once never get one name.
  `
  ALTER TABLE v2_device_requests ADD COLUMN approved_name TEXT;
  `,
  // E2E-AGENT cycle 11 C11-5: the live device of this person a device's pairing replaces on the same machine (the token
  // poll's `replaces`), so two `align login`s approved at the same moment on one machine, whose polls both name the
  // device it was signed in as, are told apart from other machines and both keep that machine's name.
  `
  ALTER TABLE v2_devices ADD COLUMN replaces TEXT;
  `,
  // PORT4-002 (main #56, "Show when a connected agent received the approved plan"): which launched goal versions Align
  // sent each connected app, and when it first sent each (lib/oauth/grants.ts noteGoalsSent, from the same four goal
  // reads that set last_read_at). The decision value card names the apps Align sent the version a launch made. It is
  // what Align served, never what the app did with it. Rows go with their grant (disconnect, leaving, a new sign-in,
  // workspace deletion) and their goal.
  `
  CREATE TABLE v2_oauth_goal_sends (
    grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (grant_id, goal_id, version),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_oauth_goal_sends_goal ON v2_oauth_goal_sends(ws_id, goal_id, version);
  `,
  // A refresh retried after its answer was lost (LIM-2441 H7a): the signed `ts` of the request that rotated a refresh
  // token, so a retry must be signed later (a replay of the captured request is not), and when an access token was
  // first used, so a pair already in use is never replaced.
  `
  ALTER TABLE v2_device_tokens ADD COLUMN rotated_ts TEXT;
  ALTER TABLE v2_device_tokens ADD COLUMN used_at TEXT;
  `,
  // Monthly team budgets and immutable request decisions. Amounts are estimated list-price microdollars.
  `
  CREATE TABLE v2_team_budgets (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    amount_usd_micros INTEGER NOT NULL CHECK (amount_usd_micros BETWEEN 0 AND 1000000000000),
    allowance_usd_micros INTEGER CHECK (allowance_usd_micros BETWEEN 0 AND 1000000000000),
    allowance_ceiling_usd_micros INTEGER CHECK (allowance_ceiling_usd_micros BETWEEN 0 AND 1000000000000),
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_team_budget_history (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('set','changed','removed')),
    amount_usd_micros INTEGER,
    allowance_usd_micros INTEGER,
    allowance_ceiling_usd_micros INTEGER,
    actor_id TEXT NOT NULL,
    at TEXT NOT NULL,
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_team_budget_history_team ON v2_team_budget_history(ws_id, pod_id, month, at);
  CREATE TABLE v2_budget_requests (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    filed_from TEXT NOT NULL CHECK (filed_from IN ('browser','terminal')),
    state TEXT NOT NULL CHECK (state IN ('waiting','granted','declined','withdrawn')),
    revision INTEGER NOT NULL DEFAULT 1,
    amount_usd_micros INTEGER NOT NULL CHECK (amount_usd_micros BETWEEN 1 AND 1000000000000),
    reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
    goal_id TEXT,
    approved_usd_micros INTEGER,
    authority TEXT CHECK (authority IN ('allowance','approver')),
    expires_at TEXT,
    requested_session_count INTEGER NOT NULL DEFAULT 0 CHECK (requested_session_count BETWEEN 0 AND 50),
    second_look INTEGER NOT NULL DEFAULT 0 CHECK (second_look IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE INDEX v2_budget_requests_team ON v2_budget_requests(ws_id, pod_id, month, updated_at);
  CREATE INDEX v2_budget_requests_requester_created ON v2_budget_requests(ws_id, requester_id, created_at);
  CREATE INDEX v2_budget_requests_created ON v2_budget_requests(ws_id, created_at);
  CREATE INDEX v2_budget_requests_goal ON v2_budget_requests(ws_id, goal_id);
  CREATE TABLE v2_budget_request_decisions (
    ws_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    round INTEGER NOT NULL CHECK (round IN (1,2)),
    decision TEXT NOT NULL CHECK (decision IN ('granted','declined')),
    actor_id TEXT NOT NULL,
    amount_usd_micros INTEGER,
    expires_at TEXT,
    note TEXT CHECK (note IS NULL OR length(note) <= 1000),
    at TEXT NOT NULL,
    PRIMARY KEY (request_id, round),
    FOREIGN KEY (ws_id, request_id) REFERENCES v2_budget_requests(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_budget_request_sessions (
    ws_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    PRIMARY KEY (request_id, session_key),
    FOREIGN KEY (ws_id, request_id) REFERENCES v2_budget_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_budget_request_sessions_session ON v2_budget_request_sessions(ws_id, session_key);
  CREATE UNIQUE INDEX v2_pod_members_workspace_person ON v2_pod_members(ws_id, pod_id, user_id);
  CREATE TABLE v2_spend_home_teams (
    ws_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    PRIMARY KEY (ws_id, user_id),
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, pod_id, user_id) REFERENCES v2_pod_members(ws_id, pod_id, user_id) ON DELETE CASCADE
  );
  ALTER TABLE v2_epochs ADD COLUMN spend_team_id TEXT;
  CREATE TABLE v2_team_no_goal_rollups (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    pod_id TEXT NOT NULL,
    day TEXT NOT NULL,
    basis TEXT NOT NULL,
    requests INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write_5m INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    cache_write_unsplit INTEGER NOT NULL,
    est_list_usd_micros INTEGER NOT NULL,
    unpriced_requests INTEGER NOT NULL,
    PRIMARY KEY (ws_id, pod_id, day, basis)
  );
  ALTER TABLE v2_spend_rollups ADD COLUMN team_attributed_requests INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE v2_spend_rollups ADD COLUMN team_attributed_unpriced_requests INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX v2_budget_requests_home ON v2_budget_requests(ws_id, month, requester_id, updated_at);
  `,
  // Filing source for terminal budget requests. Existing records make no claim about an unknown device.
  `
  ALTER TABLE v2_budget_requests ADD COLUMN source_device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL;
  ALTER TABLE v2_budget_requests ADD COLUMN source_device_name TEXT;
  CREATE INDEX v2_budget_requests_source_device ON v2_budget_requests(source_device_id);
  `,
  // First observed budget crossings are information for Home, never decisions or product events.
  `
  CREATE TABLE v2_budget_crossings (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    threshold INTEGER NOT NULL CHECK (threshold IN (80,100)),
    observed_at TEXT NOT NULL,
    as_of TEXT NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month, threshold),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );

  CREATE TABLE v2_budget_stamps (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision)
    SELECT ws_id, pod_id, month, COUNT(*) FROM v2_team_budget_history GROUP BY ws_id, pod_id, month;
  CREATE INDEX v2_budget_stamps_month ON v2_budget_stamps(ws_id, month, pod_id, revision);
  CREATE INDEX v2_budget_requests_expiry ON v2_budget_requests(ws_id, pod_id, month, state, expires_at);
  CREATE TRIGGER v2_budget_stamp_history AFTER INSERT ON v2_team_budget_history BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_grant_insert AFTER INSERT ON v2_budget_requests WHEN NEW.state = 'granted' BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_grant_update AFTER UPDATE ON v2_budget_requests WHEN NEW.state = 'granted' OR OLD.state = 'granted' BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_crossing AFTER INSERT ON v2_budget_crossings BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  `,
  `
  ALTER TABLE v2_epochs ADD COLUMN origin TEXT CHECK (origin IN (
    'hand', 'folder_rule', 'anchor_hint', 'alignment', 'switch_request', 'past_import', 'suggested_agent', 'suggested_model'
  ));
  `,
  // Migration 28: launch expectations, outcome history, and readings kept outside goal content.
  `
  CREATE TABLE v2_expectations (
    change_request_id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    measure_id TEXT NOT NULL,
    measure_text TEXT NOT NULL,
    expected TEXT NOT NULL,
    due_on TEXT NOT NULL,
    evidence TEXT,
    assignee_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (ws_id, change_request_id),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_change_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (goal_id, goal_version) REFERENCES v2_goal_versions(goal_id, version) ON DELETE CASCADE
  );
  CREATE INDEX v2_expectations_due ON v2_expectations(ws_id, assignee_id, due_on);
  CREATE TABLE v2_outcome_reports (
    ws_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    answer INTEGER NOT NULL CHECK (answer IN (1, 2)),
    outcome TEXT NOT NULL CHECK (outcome IN ('met', 'not_met', 'cant_tell')),
    note TEXT,
    evidence_url TEXT,
    reported_by TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    PRIMARY KEY (change_request_id, answer),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_expectations(ws_id, change_request_id) ON DELETE CASCADE
  );
  CREATE TABLE v2_measure_readings (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    measure_id TEXT NOT NULL,
    value_text TEXT NOT NULL,
    value_num REAL,
    source TEXT NOT NULL CHECK (source = 'self'),
    observed_at TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_measure_readings_history
    ON v2_measure_readings(ws_id, goal_id, measure_id, observed_at DESC, recorded_at DESC);
  CREATE UNIQUE INDEX v2_events_once_expectations_readings ON v2_events(name, ws_id)
    WHERE ws_id IS NOT NULL AND name IN ('first_expectation', 'first_reading');
  `,
  // Migration 29: index the items each revision changes. Backfilled in the same migration transaction below.
  `
  CREATE TABLE v2_change_request_elements (
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('limit','dependency','measure','field')),
    element_key TEXT NOT NULL,
    change TEXT NOT NULL CHECK (change IN ('added','removed','changed')),
    PRIMARY KEY (change_request_id, revision, kind, element_key),
    FOREIGN KEY (change_request_id, revision) REFERENCES v2_change_request_revisions(change_request_id, revision) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_change_request_elements_lookup ON v2_change_request_elements(ws_id, goal_id, kind, element_key);
  CREATE UNIQUE INDEX v2_events_once_precedent ON v2_events(ws_id)
    WHERE ws_id IS NOT NULL AND name = 'first_precedent_shown';
  `,
  // Migration 30: keep existing readings and add automated source detail, command run IDs and CI credentials.
  `
  CREATE TABLE v2_measure_readings_next (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    measure_id TEXT NOT NULL,
    value_text TEXT,
    value_num REAL,
    source TEXT NOT NULL CHECK (source IN ('self', 'ci', 'command')),
    source_ref TEXT,
    goal_version INTEGER,
    command_run_id TEXT,
    stale_after TEXT,
    observed_at TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  INSERT INTO v2_measure_readings_next
    (id, ws_id, goal_id, measure_id, value_text, value_num, source, observed_at, recorded_by, recorded_at)
    SELECT id, ws_id, goal_id, measure_id, value_text, value_num, source, observed_at, recorded_by, recorded_at
    FROM v2_measure_readings ORDER BY rowid;
  DROP TABLE v2_measure_readings;
  ALTER TABLE v2_measure_readings_next RENAME TO v2_measure_readings;
  CREATE INDEX v2_measure_readings_history
    ON v2_measure_readings(ws_id, goal_id, measure_id, observed_at DESC, recorded_at DESC);
  CREATE UNIQUE INDEX v2_measure_readings_ci_run
    ON v2_measure_readings(ws_id, goal_id, measure_id, source_ref) WHERE source = 'ci';
  CREATE UNIQUE INDEX v2_measure_readings_command_run
    ON v2_measure_readings(ws_id, goal_id, measure_id, goal_version, command_run_id) WHERE source = 'command';
  CREATE TABLE v2_reading_credentials (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX v2_reading_credentials_ws ON v2_reading_credentials(ws_id, created_at);
  `,
];
