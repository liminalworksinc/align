// Schema migration 42: a product event's attribution can't be rewritten. Migration 10's v2_events_append_only already
// refuses changes to id, name, at and props; this covers the two columns it left open. Once recorded, an event keeps
// its workspace and its actor. The only changes allowed are the two the server makes when it forgets someone or something:
//   - actor to NULL (lib/v2/account.ts account deletion, lib/v2/retention-core.mts pseudonymisation);
//   - ws_id from a workspace that still exists to a fresh, unused `wsx_` id of 24 base32 characters
//     (purgeWorkspace in lib/v2/core.mts, which moves the events before it deletes the workspace).
// Anything else (a new actor, moving events to another real workspace, a malformed id) aborts the statement.
export const MIGRATION_42 = `
  CREATE TRIGGER v2_events_attribution_guard
  BEFORE UPDATE OF actor, ws_id ON v2_events
  FOR EACH ROW
  WHEN
    (NEW.actor IS NOT OLD.actor AND NEW.actor IS NOT NULL)
    OR NOT (
      NEW.ws_id IS OLD.ws_id
      OR (
        EXISTS (SELECT 1 FROM v2_workspaces WHERE id = OLD.ws_id)
        AND NEW.ws_id IS NOT NULL
        AND typeof(NEW.ws_id) = 'text'
        AND length(CAST(NEW.ws_id AS BLOB)) = 28
        AND substr(NEW.ws_id, 1, 4) = 'wsx_'
        AND substr(NEW.ws_id, 5) NOT GLOB '*[^a-z2-7]*'
        AND NOT EXISTS (SELECT 1 FROM v2_workspaces WHERE id = NEW.ws_id)
      )
    )
  BEGIN
    SELECT RAISE(ABORT, 'v2_events attribution is immutable');
  END;
`;
