// Schema migration 40 (PRAGMA user_version 40).
// Only owners invite people from outside a workspace, unless an owner allows members. The setting for that is off in
// every workspace until an owner turns it on. SQLite sets a column's default only when it makes the column.
export const MIGRATION_40 = `
  ALTER TABLE v2_workspaces DROP COLUMN members_may_send_handoff_invites;
  ALTER TABLE v2_workspaces ADD COLUMN members_may_send_handoff_invites INTEGER NOT NULL DEFAULT 0 CHECK (members_may_send_handoff_invites IN (0,1));
`;
