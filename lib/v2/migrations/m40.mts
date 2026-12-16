// Schema migration 40 (PRAGMA user_version 40).
// Inviting people from outside a workspace is for its owners unless an owner allows members. The setting becomes off in
// every workspace and off by default in new ones; SQLite changes a column's default only by making the column again.
export const MIGRATION_40 = `
  ALTER TABLE v2_workspaces DROP COLUMN members_may_send_handoff_invites;
  ALTER TABLE v2_workspaces ADD COLUMN members_may_send_handoff_invites INTEGER NOT NULL DEFAULT 0 CHECK (members_may_send_handoff_invites IN (0,1));
`;
