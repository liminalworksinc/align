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

/** The id a hook works out from the folder alone, without the ledger (engine/workstream-name.ts gives the ledger's). */
export const plainWorkstreamId = (id: string): string => id.replace(/~[0-9a-f]{8}(?=@)/, "");

/**
 * The name for a folder outside git: the name of nogitFolder's folder ("root" for the file system root).
 */
function nogitName(cwd: string | null | undefined): string {
  return path.basename(nogitFolder(cwd)) || "root";
}

/**
 * The folder a workstream outside git is named after: the folder itself, unless its name is a generic leaf (report,
 * logs, scripts, ...), in which case the nearest of up to two parents that is neither generic, an umbrella folder
 * (professional, research, ...), nor the home folder or above. Sessions in `notes/` and `notes/report/` share it; two
 * folders elsewhere with the same name share the workstream id but not this folder. Pure string work: resolveRepo has
 * already found no repository above this folder.
 */
export function nogitFolder(cwd: string | null | undefined): string {
  const dir = path.resolve(cwd || "unknown");
  const own = path.basename(dir) || "root";
  if (!GENERIC_LEAF.has(own.toLowerCase())) return dir;
  const home = os.homedir();
  let d = path.dirname(dir);
  for (let i = 0; i < 2 && d !== path.dirname(d); i++, d = path.dirname(d)) {
    if (d === home || !(d + "/").startsWith(home + "/") && home.startsWith(d)) break;
    const name = path.basename(d);
    if (UMBRELLA.has(name.toLowerCase())) break;
    if (!GENERIC_LEAF.has(name.toLowerCase())) return d;
  }
  return dir;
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

export function readHead(gitDir: string): { branch: string | null; head: string | null } {
  try {
    const raw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(raw);
    if (m) return { branch: m[1], head: null };
    return { branch: null, head: /^[0-9a-f]{40,64}$/.test(raw) ? raw : null };
  } catch {
    return { branch: null, head: null };
  }
}

/**
 * The common dir of a git directory: `<gitDir>/commondir` resolved against gitDir for a linked worktree, else gitDir
 * itself. Canonical (realpath), or null when that folder does not exist.
 */
function commonDirOf(gitDir: string): string | null {
  let common = gitDir;
  try {
    const rel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (rel) common = path.resolve(gitDir, rel);
  } catch {
    /* not a linked worktree */
  }
  try {
    return fs.realpathSync.native(common);
  } catch {
    return null;
  }
}

const COMMON_CACHE_MS = 10_000;
const commonCache = new Map<string, { at: number; dir: string | null }>();

/**
 * The canonical (realpath) git common dir of the repository holding `cwd`, shared by every worktree of that
 * repository: the `.git` folder of the main checkout, or a bare repository's folder. Reads files only (`.git`, a
 * `gitdir:` pointer file, `commondir`), never runs git. Walks up from `cwd` like resolveRepo. Cached 10 s per folder.
 * Repo-scoped locks key on this path (D35), so it must be the realpath.
 */
export function gitCommonDirFor(cwd: string | null | undefined, now = Date.now()): string | null {
  if (!cwd) return null;
  const abs = path.resolve(cwd);
  const hit = commonCache.get(abs);
  if (hit && Math.abs(now - hit.at) < COMMON_CACHE_MS) return hit.dir;
  let found: string | null = null;
  try {
    for (let dir = abs; ; ) {
      const gitDir = gitDirFor(dir);
      if (gitDir) {
        found = commonDirOf(gitDir);
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    found = null; // an unreadable .git pointer file
  }
  if (commonCache.size > 2000) commonCache.clear();
  commonCache.set(abs, { at: now, dir: found });
  return found;
}

/** Test seam (and for callers that just changed a repository on disk). */
export function clearCommonDirCache(): void {
  commonCache.clear();
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The commit HEAD names in the worktree at `repoRoot`, read from files only: a detached HEAD's sha, else the branch's
 * loose ref (the worktree's own git dir, then the common dir), else its line in the common dir's packed-refs. Never
 * reads objects, never runs git. Null when any step is missing or malformed.
 */
export function headSha(repoRoot: string): string | null {
  try {
    const gitDir = gitDirFor(repoRoot);
    if (!gitDir) return null;
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1] ?? null;
    if (!ref) return SHA.test(head) ? head : null;
    if (!/^refs\/[^\0\\]+$/.test(ref) || ref.split("/").some((p) => p === "" || p === "." || p === "..")) return null;
    const common = commonDirOf(gitDir) ?? gitDir;
    for (const d of [gitDir, common]) {
      try {
        const v = fs.readFileSync(path.join(d, ref), "utf8").trim();
        if (SHA.test(v)) return v;
      } catch {
        /* not loose: maybe packed */
      }
    }
    return packedRef(common, ref);
  } catch {
    return null;
  }
}

/** A ref's sha from `<commonDir>/packed-refs`, or null. */
function packedRef(commonDir: string, ref: string): string | null {
  let packed: string;
  try {
    packed = fs.readFileSync(path.join(commonDir, "packed-refs"), "utf8");
  } catch {
    return null;
  }
  for (const line of packed.split("\n")) {
    if (!line || line[0] === "#" || line[0] === "^") continue;
    const sp = line.indexOf(" ");
    if (sp > 0 && line.slice(sp + 1).trim() === ref) {
      const sha = line.slice(0, sp);
      return SHA.test(sha) ? sha : null;
    }
  }
  return null;
}

/**
 * The commit a branch points at, read from the repository's common dir (`commonDir`, from gitCommonDirFor): the loose
 * ref `refs/heads/<branch>`, else its line in packed-refs. Unlike headSha it does not depend on which branch any
 * checkout has out, so a mission keyed on a branch reads that branch's tip from every worktree. Null when the branch
 * name is not a plain ref name or the ref is missing or malformed. Files only, never git.
 */
export function branchSha(commonDir: string, branch: string): string | null {
  if (!commonDir || !branch || branch.length > 255 || /[\0\\\s]/.test(branch) || branch.startsWith("/") || branch.endsWith("/")) return null;
  if (branch.split("/").some((p) => p === "" || p === "." || p === ".." || p.endsWith(".lock"))) return null;
  const ref = `refs/heads/${branch}`;
  try {
    const v = fs.readFileSync(path.join(commonDir, ref), "utf8").trim();
    if (SHA.test(v)) return v;
  } catch {
    /* not loose: maybe packed */
  }
  return packedRef(commonDir, ref);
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
