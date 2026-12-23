// Folder share rules: "every session started under this folder is shared to this workspace and goal".
// Local only: the folder path never leaves the machine (the server sees the keyed repo hash, as for any share).
// Hook-safe: node:fs and node:path only.
import { invalidatePastOffer } from "./goal-suggestions.ts";
import fs from "node:fs";
import path from "node:path";
import { gitInfo } from "./anchors.ts";
import { oneWriter, readJson, writeJsonAtomic } from "./fsx.ts";

export interface FolderRule {
  dir: string; // realpath
  workspace_id: string;
  workspace_name: string;
  goal_id: string | null;
  goal_title: string | null;
  /** Share work signals (repo-relative paths, commit subjects, task labels) with people who can read the goal. */
  signals?: boolean;
  /** The git worktrees of a repository in this folder count as this folder, wherever they are. Not in a rule made before
   *  `align share --dir` said so. */
  worktrees?: boolean;
  created_at: string;
}

interface RulesFile {
  v: 1;
  rules: FolderRule[];
}

export const rulesPath = (home: string): string => path.join(home, "rules.json");

export function realDir(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

export function readRules(home: string): FolderRule[] {
  const f = readJson<RulesFile>(rulesPath(home));
  return f && Array.isArray(f.rules) ? f.rules : [];
}

function writeRules(home: string, rules: FolderRule[]): void {
  writeJsonAtomic(rulesPath(home), { v: 1, rules } satisfies RulesFile);
  invalidatePastOffer(home);
}

/** Add or replace the rule for `dir`. Returns the stored rule. */
export function setRule(home: string, rule: Omit<FolderRule, "dir" | "created_at" | "worktrees"> & { dir: string }): FolderRule {
  const dir = realDir(rule.dir);
  const stored: FolderRule = { ...rule, dir, worktrees: true, created_at: new Date().toISOString() };
  oneWriter(rulesPath(home), () => writeRules(home, [...readRules(home).filter((r) => r.dir !== dir), stored]));
  return stored;
}

/** Remove the rule that governs `dir` (`matchRule`). Returns the removed rule. */
export function removeRule(home: string, dir: string): FolderRule | null {
  return oneWriter(rulesPath(home), () => {
    const rules = readRules(home);
    const hit = matchRule(rules, dir);
    if (hit) writeRules(home, rules.filter((r) => r.dir !== hit.dir));
    return hit;
  });
}

/** `at` is this folder or lies below it (both real paths). */
const under = (dir: string, at: string): boolean => at === dir || at.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** The most specific rule whose folder is `at` or an ancestor of it. */
function nearest(rules: FolderRule[], at: string): FolderRule | null {
  let best: FolderRule | null = null;
  for (const r of rules) if (under(r.dir, at) && (!best || r.dir.length > best.dir.length)) best = r;
  return best;
}

/** The rule that covers `cwd`: the nearest folder above it, else the one its repository is in when `cwd` is in a git
 *  worktree somewhere else. */
export function matchRule(rules: FolderRule[], cwd: string | null): FolderRule | null {
  if (!cwd || !rules.length) return null;
  return nearest(rules, realDir(cwd)) ?? worktreeRule(rules.filter((r) => r.worktrees), cwd);
}

function worktreeRule(rules: FolderRule[], cwd: string): FolderRule | null {
  const repo = rules.length ? gitInfo(realDir(cwd))?.worktreeOf : null;
  return repo ? nearest(rules, repo) : null;
}

/** What a new folder rule covers, for its preview. */
export const FOLDER_SHARE_SCOPE =
  "A git worktree of a repository in this folder counts as this folder, wherever it is on this computer.";

/** `cwd` is covered as a git worktree of a repository in the rule's folder, not as a folder below it. */
export const byWorktree = (rule: FolderRule, cwd: string | null): boolean => !!cwd && !under(rule.dir, realDir(cwd));

/** The older rule that covers the repository `cwd` is a git worktree of, but not `cwd`: a session here stays private. */
export function ruleWithoutWorktree(rules: FolderRule[], cwd: string | null): FolderRule | null {
  return cwd && !matchRule(rules, cwd) ? worktreeRule(rules, cwd) : null;
}
