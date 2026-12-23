// Schema migration 43 (PRAGMA user_version 43).
// An agent's question to the goal's owner (LIM-2505, lib/v2/questions.ts; specs/align/directives.md). A question is ids,
// fixed words, counts and times: no column here holds text from a session, a path or a digest. It is keyed by workspace
// and id, and goes with its session, its goal or its workspace.
//   - v2_agent_questions: one row per question, with the answer its owner gave. At most one is open per session.
//   - v2_workspaces.agent_questions: whether agents may ask goal owners here. Off until an owner turns it on.
//   - v2_directives is rebuilt for its wider kind check (answer) and gains answer_json {question_id, action, goal,
//     limit_id, by, at}. Rows, seq and the AUTOINCREMENT counter are kept: devices hold a cursor into it.
// The migration runner has foreign keys off and checks them at the end, so the rebuild leaves the rows that reference
// v2_directives as they are.
export const MIGRATION_43 = `
  ALTER TABLE v2_workspaces ADD COLUMN agent_questions INTEGER NOT NULL DEFAULT 0 CHECK (agent_questions IN (0,1));

  CREATE TABLE v2_directives_new (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('goal_version','binding_changed','binding_suspended','stop','resume','request','hold','release','answer')),
    goal_id TEXT,
    goal_json TEXT,
    binding_json TEXT,
    created_at TEXT NOT NULL,
    request_json TEXT,
    hold_json TEXT,
    answer_json TEXT CHECK (answer_json IS NULL OR kind = 'answer'),
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  INSERT INTO v2_directives_new (seq, id, ws_id, kind, goal_id, goal_json, binding_json, created_at, request_json, hold_json)
    SELECT seq, id, ws_id, kind, goal_id, goal_json, binding_json, created_at, request_json, hold_json FROM v2_directives;
  DELETE FROM sqlite_sequence WHERE name = 'v2_directives_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'v2_directives_new', seq FROM sqlite_sequence WHERE name = 'v2_directives';
  DROP TABLE v2_directives;
  ALTER TABLE v2_directives_new RENAME TO v2_directives;

  CREATE TABLE v2_agent_questions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL CHECK (length(id) = 27 AND substr(id, 1, 3) = 'aq_'),
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    device_id TEXT,
    asker_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    limit_id TEXT NOT NULL,
    limit_type TEXT NOT NULL CHECK (limit_type IN ('must','must_not','out_of_scope')),
    evidence TEXT NOT NULL CHECK (evidence IN ('tool','git','file','model','example','wording')),
    reason TEXT NOT NULL CHECK (reason IN ('crossed','after_answer')),
    first_at TEXT NOT NULL,
    last_at TEXT NOT NULL,
    turns INTEGER NOT NULL CHECK (turns BETWEEN 1 AND 99),
    findings INTEGER NOT NULL CHECK (findings BETWEEN 1 AND 99),
    files INTEGER CHECK (files IS NULL OR files BETWEEN 0 AND 99),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','deferred','answered','dismissed','expired','superseded','withdrawn')),
    closed_reason TEXT CHECK (closed_reason IS NULL OR closed_reason IN ('timed_out','limit_removed','goal_closed','epoch_ended','owner_left','asker_withdrew')),
    closed_at TEXT,
    owner_seen_at TEXT,
    answer_action TEXT CHECK (answer_action IS NULL OR answer_action IN ('continue','steer','switch_goal','defer','dismiss')),
    answered_by TEXT,
    answered_at TEXT,
    answered_at_version INTEGER,
    answer_directive_id TEXT,
    answer_request_id TEXT,
    PRIMARY KEY (ws_id, id),
    CHECK ((state IN ('open','deferred')) = (closed_at IS NULL)),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE UNIQUE INDEX v2_agent_questions_waiting ON v2_agent_questions (ws_id, session_key) WHERE state IN ('open','deferred');
  CREATE INDEX v2_agent_questions_session ON v2_agent_questions (ws_id, session_key, goal_id, limit_id, created_at);
  CREATE INDEX v2_agent_questions_goal ON v2_agent_questions (ws_id, goal_id, state);
  CREATE INDEX v2_agent_questions_asker ON v2_agent_questions (ws_id, asker_id, goal_id, created_at);
`;
