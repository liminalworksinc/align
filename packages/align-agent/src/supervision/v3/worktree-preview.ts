// Isolated temporary git worktree verification and preview for Tier 1 (Zero-Docker Instant Mode, patch_worktree).
// Materializes only changed files from a draft branch with hooks, symlinks, fsmonitor, and LFS filters disabled,
// computes git-native diff statistics and checks, and ALWAYS removes the temporary worktree in a finally block.
// Only this worktree and git's record of it are removed. `git worktree prune` is never run: it would also remove the
// records of the person's own worktrees whose folders are missing at that moment, such as those on an unplugged drive,
// and with each record its staged files and detached commits.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv, safeRepoPath } from "./land.ts";
import type { BranchResult, FileChange } from "./land.ts";
import { disableFilterFlags } from "./snapshot/git.ts";

/**
 * Hardened git configuration flags for temporary worktree operations:
 * - core.hooksPath=/dev/null prevents any repo or global hook from running
 * - core.fsmonitor=false disables background fsmonitor daemons
 * - core.symlinks=false prevents git from materializing symlinks on checkout
 * - filter.lfs.* cleared + GIT_LFS_SKIP_SMUDGE=1 disables LFS smudge/clean/process filters
 * - gc.auto=0 and maintenance.auto=false prevent background maintenance jobs
 */
export const SAFE_WORKTREE_GIT_FLAGS = Object.freeze([
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.symlinks=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.process=",
  "-c", "filter.lfs.clean=",
  "-c", "filter.lfs.required=false",
]);

export const WORKTREE_STALE_MS = 60 * 60_000;
const CHECKOUT_BATCH_SIZE = 200;

export interface WorktreePreviewInput {
  readonly repoRoot: string;
  readonly home: string;
  readonly branch: BranchResult;
  readonly changes: readonly FileChange[];
  /** Optional test-only hook invoked while the isolated worktree is mounted (before finally cleanup). */
  readonly onMounted?: (worktreeDir: string) => void;
}

export interface WorktreePreviewResult {
  readonly verified: boolean;
  readonly stat: string;
  readonly warnings: string;
  readonly checkedOut: number;
}

function worktreeGitEnv(): NodeJS.ProcessEnv {
  return gitEnv({ GIT_LFS_SKIP_SMUDGE: "1" });
}

function runWorktreeGit(cwd: string, args: readonly string[], extraFlags: readonly string[] = []): string {
  return execFileSync("git", ["-C", cwd, ...SAFE_WORKTREE_GIT_FLAGS, ...extraFlags, ...args], {
    env: worktreeGitEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Git's record of the worktree at `worktreeDir` (`<repo>/.git/worktrees/<name>`), or null. Both pointers have to agree:
 * the worktree's `.git` file names the record, and the record's `gitdir` file names this worktree back. A record that
 * names any other folder is never returned.
 */
function ownRecord(worktreeDir: string): string | null {
  try {
    const pointer = /^gitdir:\s*(.+)$/.exec(fs.readFileSync(path.join(worktreeDir, ".git"), "utf8").trim());
    if (!pointer) return null;
    const record = path.resolve(worktreeDir, pointer[1]!.trim());
    if (path.basename(path.dirname(record)) !== "worktrees" || !fs.lstatSync(record).isDirectory()) return null;
    const back = path.resolve(record, fs.readFileSync(path.join(record, "gitdir"), "utf8").trim());
    // Git writes the resolved path. Only the parent is resolved here, so a link in place of the folder does not match.
    const own = path.join(fs.realpathSync(path.dirname(worktreeDir)), path.basename(worktreeDir), ".git");
    return back === own || back === path.join(worktreeDir, ".git") ? record : null;
  } catch {
    return null;
  }
}

/** Remove one record that `ownRecord` returned, and the folder of records when that leaves it empty, as git does. */
function removeRecord(record: string): void {
  fs.rmSync(record, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(record)); } catch { /* It holds other records. */ }
}

/**
 * Materialize and verify a draft branch inside a temporary isolated git worktree under `<home>/worktrees/`.
 * Uses `--detach --no-checkout` and checks out only the changed non-deleted files for O(changed files) speed.
 * Guarantees cleanup of that worktree and its record, and of nothing else, in `finally` on both success and error.
 */
export function previewDraftBranch(input: WorktreePreviewInput): WorktreePreviewResult {
  const { repoRoot, home, branch, changes, onMounted } = input;
  const worktreesRoot = path.join(home, "worktrees");
  fs.mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
  if ((fs.statSync(worktreesRoot).mode & 0o777) !== 0o700) {
    fs.chmodSync(worktreesRoot, 0o700);
  }

  const worktreeDir = path.join(worktreesRoot, `wt_${randomBytes(8).toString("hex")}`);
  const checkoutPaths = changes
    .filter(c => c.after !== null && safeRepoPath(c.path))
    .map(c => c.path);
  const filterFlags = disableFilterFlags(repoRoot, worktreeGitEnv());
  let record: string | null = null;

  try {
    runWorktreeGit(repoRoot, ["worktree", "add", "--detach", "--no-checkout", worktreeDir, branch.commit], filterFlags);
    record = ownRecord(worktreeDir);

    if (checkoutPaths.length > 0) {
      for (let i = 0; i < checkoutPaths.length; i += CHECKOUT_BATCH_SIZE) {
        const batch = checkoutPaths.slice(i, i + CHECKOUT_BATCH_SIZE);
        runWorktreeGit(worktreeDir, ["checkout", "--force", branch.commit, "--", ...batch], filterFlags);
      }
      // Verify every checked-out path materialized as a regular non-symlink file inside the isolated worktree.
      for (const rel of checkoutPaths) {
        const full = path.join(worktreeDir, ...rel.split("/"));
        const st = fs.lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) {
          throw new Error(`checked-out preview path is not a regular file: ${rel}`);
        }
      }
    }

    const stat = runWorktreeGit(worktreeDir, ["diff", "--stat", "--no-color", branch.parent, branch.commit], filterFlags);
    const check = spawnSync(
      "git",
      ["-C", worktreeDir, ...SAFE_WORKTREE_GIT_FLAGS, ...filterFlags, "diff", "--check", "--no-color", branch.parent, branch.commit],
      { env: worktreeGitEnv(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const warnings = check.status === 2 ? (check.stdout ?? "").trim() : "";

    onMounted?.(worktreeDir);
    return { verified: true, stat, warnings, checkedOut: checkoutPaths.length };
  } finally {
    record ??= ownRecord(worktreeDir);
    try { runWorktreeGit(repoRoot, ["worktree", "remove", "--force", worktreeDir], filterFlags); } catch { /* cleaned below */ }
    try { if (record) removeRecord(record); } catch { /* git drops a record of a missing folder on its own later */ }
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

/**
 * Remove stale temporary worktrees under `<home>/worktrees/` older than `maxAgeMs`, each with git's record of it when
 * that can be found. No other worktree's record is touched. Never throws.
 */
export function pruneStaleWorktrees(home: string, maxAgeMs = WORKTREE_STALE_MS, now = Date.now()): number {
  const worktreesRoot = path.join(home, "worktrees");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(worktreesRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;

  for (const entry of entries) {
    if (!entry.name.startsWith("wt_")) continue;
    const full = path.join(worktreesRoot, entry.name);
    try {
      const st = fs.lstatSync(full);
      if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
      // The record goes first: once the folder is gone, nothing says which repository holds the record.
      const record = ownRecord(full);
      if (record) removeRecord(record);
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
    } catch { /* ignore */ }
  }
  return removed;
}
