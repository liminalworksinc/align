// Workstreams group work automatically: `<repo_basename>@<git_branch>`, or `<dir_basename>@nogit` outside a repository.
// Git state is read straight from .git/HEAD (no child process) so it stays cheap enough for the hook path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RepoInfo {
  repo_root: string | null;
  git_branch: string | null;
  head: string | null;
  workstream_id: string;
}

const CACHE_MS = 2000;
const cache = new Map<string, { at: number; info: RepoInfo }>();

/** Leaf folders that say nothing about the work (report/, logs/, scripts/): name the workstream after a parent. */
const GENERIC_LEAF = new Set([
  "report", "reports", "logs", "log", "results", "output", "outputs", "out", "scratch", "tmp", "temp", "docs", "scripts", "tests", "test", "game", "agent-dev", "src", "data", "notebooks",
  "submissions", "submission", "evidence", "proposal", "working-submission", "fixtures", "experiments",
]);
/** Folders that hold many unrelated projects: never a workstream name of their own. */
const UMBRELLA = new Set(["academic", "professional", "omscs", "research", "experiments", "liminal", "projects", "code", "work", "dev", "repos", "documents", "desktop", "downloads"]);

export function workstreamId(repoRoot: string | null, branch: string | null, cwd?: string | null): string {
  if (repoRoot) return `${path.basename(repoRoot)}@${branch ?? "detached"}`;
  return `${nogitName(cwd)}@nogit`;
}

/**
 * The name for a folder outside git: its own name, unless that is a generic leaf (report, logs, scripts, ...), in which
 * case the nearest of up to two parents that is neither generic, an umbrella folder (professional, research, ...),
 * nor the home folder or above. Pure string work: resolveRepo has already found no repository above this folder.
 */
function nogitName(cwd: string | null | undefined): string {
  const dir = path.resolve(cwd || "unknown");
  const own = path.basename(dir) || "root";
  if (!GENERIC_LEAF.has(own.toLowerCase())) return own;
  const home = os.homedir();
  let d = path.dirname(dir);
  for (let i = 0; i < 2 && d !== path.dirname(d); i++, d = path.dirname(d)) {
    if (d === home || !(d + "/").startsWith(home + "/") && home.startsWith(d)) break;
    const name = path.basename(d);
    if (UMBRELLA.has(name.toLowerCase())) break;
    if (!GENERIC_LEAF.has(name.toLowerCase())) return name;
  }
  return own;
}

/**
 * Outside git, a session that moves from its folder into a subfolder keeps its folder: `cd evidence` inside one piece
 * of work is not a new workstream. Not when the folder is home, the file system root, or an umbrella folder (a session
 * started in ~/research that moves into ~/research/x is working on x).
 */
export function anchoredNogitCwd(anchor: string | null | undefined, cwd: string): string {
  if (!anchor) return cwd;
  const a = path.resolve(anchor);
  const c = path.resolve(cwd);
  if (a === c || !c.startsWith(a + path.sep)) return cwd;
  if (a === path.dirname(a) || a === os.homedir() || UMBRELLA.has(path.basename(a).toLowerCase()) || os.homedir().startsWith(a + path.sep)) return cwd;
  return a;
}

/** Resolve the git directory for a worktree root: `.git` may be a directory or a `gitdir:` pointer file. */
export function gitDirFor(root: string): string | null {
  const dotgit = path.join(root, ".git");
  let st: fs.Stats;
  try {
    st = fs.statSync(dotgit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotgit;
  if (st.isFile()) {
    const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"));
    if (m) return path.resolve(root, m[1].trim());
  }
  return null;
}

function readHead(gitDir: string): { branch: string | null; head: string | null } {
  try {
    const raw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(raw);
    if (m) return { branch: m[1], head: null };
    return { branch: null, head: /^[0-9a-f]{40,64}$/.test(raw) ? raw : null };
  } catch {
    return { branch: null, head: null };
  }
}

export function resolveRepo(cwd: string | null | undefined, now = Date.now()): RepoInfo {
  if (!cwd) return { repo_root: null, git_branch: null, head: null, workstream_id: workstreamId(null, null, null) };
  const abs = path.resolve(cwd);
  const hit = cache.get(abs);
  if (hit && now - hit.at < CACHE_MS) return hit.info;
  let dir = abs;
  let info: RepoInfo | null = null;
  for (;;) {
    const gitDir = gitDirFor(dir);
    if (gitDir) {
      const { branch, head } = readHead(gitDir);
      info = { repo_root: dir, git_branch: branch, head, workstream_id: workstreamId(dir, branch) };
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  info ??= { repo_root: null, git_branch: null, head: null, workstream_id: workstreamId(null, null, abs) };
  cache.set(abs, { at: now, info });
  return info;
}

export function clearRepoCache(): void {
  cache.clear();
}
