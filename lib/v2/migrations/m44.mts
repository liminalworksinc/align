// Schema migration 44 (LIM-2529, specs/align/transfer-authorization.md):
// 1. Single-use transfer grants. A write above metadata uses one up in its own transaction.
// 2. Migration 35's send windows and blocking triggers go. A policy change now voids unused grants and never waits.
// 3. Every choice an agent could have switched on for a person goes back to off. A person turns it on again in the
//    browser (spec, "Existing testers re-approval").
const VOIDS: [table: string, action: string, workspace: string, when?: string, only?: string][] = [
  ["v2_data_restrictions", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_data_restrictions", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_model_check_blocks", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_model_check_blocks", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_workspace_decision_services", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_workspace_decision_services", "UPDATE", "ws_id = OLD.ws_id"],
  ["v2_workspace_decision_services", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_pod_members", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_pod_members", "UPDATE OF role", "ws_id = OLD.ws_id", "NEW.role IS NOT OLD.role"],
  ["v2_pod_members", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_members", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_members", "UPDATE OF role", "ws_id = OLD.ws_id", "NEW.role IS NOT OLD.role"],
  ["v2_members", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_device_grants", "INSERT", "ws_id = NEW.ws_id"],
  ["v2_device_grants", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_devices", "UPDATE OF revoked_at", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = OLD.id)", "NEW.revoked_at IS NOT OLD.revoked_at"],
  ["v2_device_excerpt_consent", "INSERT", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = NEW.device_id)"],
  ["v2_device_excerpt_consent", "UPDATE", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = OLD.device_id)"],
  ["v2_device_excerpt_consent", "DELETE", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = OLD.device_id)"],
  ["v2_device_result_consent", "INSERT", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = NEW.device_id)"],
  ["v2_device_result_consent", "UPDATE", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = OLD.device_id)"],
  ["v2_device_result_consent", "DELETE", "ws_id IN (SELECT ws_id FROM v2_device_grants WHERE device_id = OLD.device_id)"],
  // A new goal changes only which goals a suggestion may name.
  ["v2_goals", "INSERT", "ws_id = NEW.ws_id", undefined, "capability = 'suggestion'"],
  ["v2_goals", "UPDATE OF status, title, visibility, owner_id, pod_id", "ws_id = OLD.ws_id",
    "NEW.status IS NOT OLD.status OR NEW.title IS NOT OLD.title OR NEW.visibility IS NOT OLD.visibility OR NEW.owner_id IS NOT OLD.owner_id OR NEW.pod_id IS NOT OLD.pod_id"],
  ["v2_goals", "DELETE", "ws_id = OLD.ws_id"],
  ["v2_workspaces", "UPDATE OF deleted_at", "ws_id = OLD.id", "NEW.deleted_at IS NOT OLD.deleted_at"],
  ["v2_sessions", "UPDATE OF state, device_id, analysis_deleted_at, work_signals", "ws_id = OLD.ws_id",
    "NEW.state IS NOT OLD.state OR NEW.device_id IS NOT OLD.device_id OR NEW.analysis_deleted_at IS NOT OLD.analysis_deleted_at OR NEW.work_signals IS NOT OLD.work_signals"],
  ["v2_sessions", "DELETE", "ws_id = OLD.ws_id"],
];

export const MIGRATION_44 = `
  ${Array.from({ length: 24 }, (_, i) => `DROP TRIGGER IF EXISTS v2_decision_dispatch_${i};`).join("\n  ")}
  DROP TABLE v2_model_send_windows;

  CREATE TABLE v2_transfer_grants (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    session_key TEXT,
    epoch_id TEXT,
    capability TEXT NOT NULL CHECK (capability IN ('activity_names','finding','model_check','suggestion','excerpt')),
    digest TEXT,
    recipient TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'issued' CHECK (state IN ('issued','consumed','void')),
    issued_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    result_json TEXT,
    CHECK (digest IS NOT NULL OR capability IN ('model_check','suggestion'))
  );
  CREATE INDEX v2_transfer_grants_ws ON v2_transfer_grants(ws_id, state);
  CREATE INDEX v2_transfer_grants_device ON v2_transfer_grants(device_id, ws_id, issued_ms);

  DELETE FROM v2_device_result_consent;
  UPDATE v2_device_excerpt_consent SET enabled = 0, revision = revision + 1 WHERE enabled = 1;
  UPDATE v2_devices SET legacy_work_signals = 0;
  UPDATE v2_sessions SET work_signals = 0 WHERE work_signals = 1;
  -- A session title is a person's words. No release covers it, so none is kept.
  UPDATE v2_sessions SET title = NULL WHERE title IS NOT NULL;

  ${VOIDS.map(([table, action, workspace, when, only], i) => `
  CREATE TRIGGER v2_transfer_void_${i} AFTER ${action} ON ${table}${when ? ` WHEN ${when}` : ""}
    BEGIN
      UPDATE v2_transfer_grants SET state = 'void' WHERE state = 'issued' AND ${workspace}${only ? ` AND ${only}` : ""};
    END;`).join("")}

  -- A deleted finding leaves nothing behind: the used grant that stored it goes with it, however it was deleted.
  CREATE TRIGGER v2_transfer_forget_finding AFTER DELETE ON v2_analysis_findings
    BEGIN
      DELETE FROM v2_transfer_grants WHERE capability = 'finding' AND state = 'consumed' AND ws_id = OLD.ws_id
        AND session_key = OLD.session_key AND device_id = OLD.device_id AND json_extract(result_json, '$.id') = OLD.id;
    END;
  -- A session that stops (by its person, a revoked device, a removal or an account deletion) keeps no used finding grant.
  CREATE TRIGGER v2_transfer_forget_stopped AFTER UPDATE OF state ON v2_sessions WHEN NEW.state = 'stopped'
    BEGIN
      DELETE FROM v2_transfer_grants WHERE capability = 'finding' AND state = 'consumed' AND ws_id = NEW.ws_id AND session_key = NEW.session_key;
    END;
  -- Deleting a session's history leaves no row that names it.
  CREATE TRIGGER v2_transfer_forget_session AFTER DELETE ON v2_sessions
    BEGIN
      DELETE FROM v2_transfer_grants WHERE ws_id = OLD.ws_id AND session_key = OLD.session_key;
    END;
`;
