// Schema migration 40: stamps (LIM-2510, docs/v2/WIRE.md). Which goal version a shared session had in
// context when it made a commit, as reported by the device that shares it. Rows live and go with their session's shared
// history. `patch_key` is a keyed hash under a key for the workspace; the patch id a device sends is never stored.
export const MIGRATION_40 = `
  CREATE TABLE v2_stamps (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    commit_sha TEXT NOT NULL CHECK (length(commit_sha) IN (40, 64)),
    epoch_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER,
    repo_id TEXT NOT NULL,
    patch_key TEXT,
    model TEXT,
    at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, commit_sha),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE INDEX v2_stamps_commit ON v2_stamps(ws_id, commit_sha);
  CREATE INDEX v2_stamps_patch ON v2_stamps(ws_id, patch_key) WHERE patch_key IS NOT NULL;
`;
