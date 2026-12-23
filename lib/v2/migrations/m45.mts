// Schema migration 45 (specs/align/workspaces.md, "Rename and archive a team"): when an owner archived the team, else
// NULL. An archived team keeps its row, its members and its goals, so nothing that names it breaks and its goals stay
// readable to the people who read them; it is only left out of new choices.
export const MIGRATION_45 = `
  ALTER TABLE v2_pods ADD COLUMN archived_at TEXT;
`;
