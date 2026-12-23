// Workspace watcher: keeps live sessions' branch (and so workstream and mission) current, and captures repo steering
// files for sessions that have no snapshot yet (Tier A sessions seen only through the proxy, OTLP or MCP).
import type { Db } from "../db/open.ts";
import { stmt } from "../db/open.ts";
import { reopenArchived, resolveMission } from "../engine/missions.ts";
import { captureRepoRules, updateSessionSteering } from "../engine/steering.ts";
import { ledgerWorkstreamId } from "../engine/workstream-name.ts";
import { clearRepoCache, resolveRepo } from "../workstream.ts";

export function watchOnce(db: Db, extraRuleFiles: string[] = [], now = Date.now()): { branch_changes: number; snapshots: number } {
  clearRepoCache();
  let branch_changes = 0;
  let snapshots = 0;
  const rows = db
    .prepare("SELECT session_id, cwd, repo_root, git_branch, workstream_id, current_steering_id FROM sessions WHERE status IN ('active','waiting_for_input','paused') AND cwd IS NOT NULL LIMIT 500")
    .all() as any[];
  for (const r of rows) {
    const info = resolveRepo(r.cwd, now);
    const workstream_id = info.repo_root ? ledgerWorkstreamId(db, info.repo_root, info.git_branch) : r.workstream_id;
    if (info.repo_root && (info.git_branch !== r.git_branch || workstream_id !== r.workstream_id)) {
      // Another branch is another mission (missions key on the git common dir and the branch).
      const mission_id = resolveMission(db, { repo_root: info.repo_root, git_branch: info.git_branch, cwd: r.cwd }, now);
      stmt(db, "UPDATE sessions SET repo_root = ?, git_branch = ?, workstream_id = ?, mission_id = ? WHERE session_id = ?").run(info.repo_root, info.git_branch, workstream_id, mission_id, r.session_id);
      reopenArchived(db, mission_id, now); // a live session moved onto it
      branch_changes++;
    }
    if (!r.current_steering_id) {
      const rules = captureRepoRules(info.repo_root ?? r.repo_root, r.cwd, extraRuleFiles);
      if (rules.length && updateSessionSteering(db, r.session_id, { kind: "repo_rule", sources: rules }, now).changed) snapshots++;
    }
  }
  return { branch_changes, snapshots };
}
