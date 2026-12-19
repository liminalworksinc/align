// Shared filter/grouping helpers. exec_events, exec_spans, spend_events and sessions all carry session_id, harness,
// workstream_id and repo_root, so one builder serves every query.
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";

export interface Filter {
  /** A project from align_project ("unclassified" selects workstreams no project claims yet). */
  project_id?: string;
  session_id?: string;
  workstream_id?: string;
  harness?: string;
  repo_root?: string;
  /** A folder: sessions working in it or below it, or in the repository that contains it (see resolveCwd). */
  cwd?: string;
}

/** Sessions whose folder or repository is `dir` or below it, or whose repository contains `dir`. */
export const CWD_SESSIONS = `SELECT session_id FROM sessions WHERE cwd = ? OR substr(cwd, 1, length(?) + 1) = ? || '/' OR repo_root = ?
  OR substr(repo_root, 1, length(?) + 1) = ? || '/' OR (repo_root IS NOT NULL AND substr(?, 1, length(repo_root) + 1) = repo_root || '/')`;
export const cwdArgs = (d: string) => [d, d, d, d, d, d, d];

export function normalizeDir(dir: string): string {
  const d = dir === "~" ? os.homedir() : dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir;
  return path.resolve(d);
}

/**
 * filter.cwd to the narrowest stored filter that covers it: the one project every matching workstream belongs to (so
 * the brief shows that project whole, including its other folders), else the one unclassified workstream, else the
 * sessions under the folder. Recent sessions (7 days) decide when there are any. Other filter fields are kept.
 */
export function resolveCwd(db: Db, f: Filter | undefined, now = Date.now()): Filter | undefined {
  if (!f?.cwd) return f;
  const dir = normalizeDir(f.cwd);
  const { cwd: _drop, ...rest } = f;
  const rows = db
    .prepare(`SELECT s.workstream_id, wp.project_id, s.last_active_at FROM sessions s LEFT JOIN workstream_projects wp USING (workstream_id) WHERE s.session_id IN (${CWD_SESSIONS})`)
    .all(...cwdArgs(dir)) as { workstream_id: string; project_id: string | null; last_active_at: number }[];
  const recent = rows.filter((r) => r.last_active_at >= now - 7 * 86_400_000);
  const use = recent.length ? recent : rows;
  const projects = new Set(use.map((r) => r.project_id));
  if (use.length && projects.size === 1 && use[0].project_id && !rest.project_id) return { ...rest, project_id: use[0].project_id };
  const ws = new Set(use.map((r) => r.workstream_id));
  if (use.length && ws.size === 1 && !rest.workstream_id) return { ...rest, workstream_id: use[0].workstream_id };
  return { ...rest, cwd: dir };
}

export type GroupBy = "project" | "workstream" | "repo" | "harness";
/** Grouping columns; "project" groups workstreams through workstream_projects (see brief.ts grouper). */
export const GROUP_COL: Record<GroupBy, string> = { project: "workstream_id", workstream: "workstream_id", repo: "repo_root", harness: "harness" };

/**
 * Tables without a repo_root column (escalations, guardrail_hits) pass `viaSession` for it; tables without harness
 * (guardrail_hits) do the same, so both filters resolve through the sessions table.
 */
export function filterSql(f: Filter | undefined, alias = "", viaSession: ("repo_root" | "harness")[] = []): { sql: string; args: string[] } {
  const p = alias ? `${alias}.` : "";
  const parts: string[] = [];
  const args: string[] = [];
  for (const k of ["session_id", "workstream_id", "harness", "repo_root"] as const) {
    const v = f?.[k];
    if (typeof v === "string" && v) {
      parts.push(k !== "session_id" && k !== "workstream_id" && viaSession.includes(k) ? `${p}session_id IN (SELECT session_id FROM sessions WHERE ${k} = ?)` : `${p}${k} = ?`);
      args.push(v);
    }
  }
  if (typeof f?.cwd === "string" && f.cwd) {
    parts.push(`${p}session_id IN (${CWD_SESSIONS})`);
    args.push(...cwdArgs(normalizeDir(f.cwd)));
  }
  if (typeof f?.project_id === "string" && f.project_id) {
    const sql = projectSql(f.project_id, `${p}workstream_id`);
    parts.push(sql.sql);
    args.push(...sql.args);
  }
  return { sql: parts.length ? " AND " + parts.join(" AND ") : "", args };
}

/** Rows whose workstream belongs to a project. Every table Align filters carries workstream_id. */
export function projectSql(project_id: string, col = "workstream_id"): { sql: string; args: string[] } {
  return project_id === "unclassified"
    ? { sql: `${col} NOT IN (SELECT workstream_id FROM workstream_projects)`, args: [] }
    : { sql: `${col} IN (SELECT workstream_id FROM workstream_projects WHERE project_id = ?)`, args: [project_id] };
}
