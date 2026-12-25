// Schema migration 46: optional workspace launch policy JSON (nullable; NULL means unset/default so existing
// workspaces are unaffected and servers pinned to ALIGN_SCHEMA_MAX < 46 degrade gracefully).
export const MIGRATION_46 = `
  ALTER TABLE v2_workspaces ADD COLUMN launch_policy_json TEXT;
`;
