// Workspace watcher: keeps live sessions' branch (and so workstream) current, and captures repo steering files for
// sessions that have no snapshot yet (Tier A sessions seen only through the proxy, OTLP or MCP).
import type { Db } from "../db/open.ts";
import { captureRepoRules, updateSessionSteering } from "../engine/steering.ts";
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
    if (info.repo_root && (info.git_branch !== r.git_branch || info.workstream_id !== r.workstream_id)) {
      db.prepare("UPDATE sessions SET repo_root = ?, git_branch = ?, workstream_id = ? WHERE session_id = ?").run(info.repo_root, info.git_branch, info.workstream_id, r.session_id);
      branch_changes++;
    }
    if (!r.current_steering_id) {
      const rules = captureRepoRules(info.repo_root ?? r.repo_root, r.cwd, extraRuleFiles);
      if (rules.length && updateSessionSteering(db, r.session_id, { kind: "repo_rule", sources: rules }, now).changed) snapshots++;
    }
  }
  return { branch_changes, snapshots };
}
