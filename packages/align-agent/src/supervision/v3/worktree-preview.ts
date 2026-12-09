// Isolated temporary git worktree verification and preview for Tier 1 (Zero-Docker Instant Mode, patch_worktree).
// Materializes only changed files from a draft branch with hooks, symlinks, fsmonitor, and LFS filters disabled,
// computes git-native diff statistics and checks, and ALWAYS prunes the temporary worktree in a finally block.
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
 * Materialize and verify a draft branch inside a temporary isolated git worktree under `<home>/worktrees/`.
 * Uses `--detach --no-checkout` and checks out only the changed non-deleted files for O(changed files) speed.
 * Guarantees cleanup (`worktree remove --force`, `rmSync`, and `worktree prune`) in `finally` on both success and error.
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

  try {
    runWorktreeGit(repoRoot, ["worktree", "add", "--detach", "--no-checkout", worktreeDir, branch.commit], filterFlags);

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
    try { runWorktreeGit(repoRoot, ["worktree", "remove", "--force", worktreeDir], filterFlags); } catch { /* cleaned below */ }
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* already gone */ }
    try { runWorktreeGit(repoRoot, ["worktree", "prune"], filterFlags); } catch { /* best-effort prune */ }
  }
}

/**
 * Remove stale temporary worktrees under `<home>/worktrees/` older than `maxAgeMs`,
 * and prune the corresponding git worktree admin metadata when discoverable. Never throws.
 */
export function pruneStaleWorktrees(home: string, maxAgeMs = WORKTREE_STALE_MS, now = Date.now()): number {
  const worktreesRoot = path.join(home, "worktrees");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(worktreesRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  const reposToPrune = new Set<string>();
  let removed = 0;

  for (const entry of entries) {
    if (!entry.name.startsWith("wt_")) continue;
    const full = path.join(worktreesRoot, entry.name);
    try {
      const st = fs.lstatSync(full);
      if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
      // Discover parent repository from the worktree's .git pointer before deleting so we can prune `.git/worktrees/`.
      try {
        const gitFile = fs.readFileSync(path.join(full, ".git"), "utf8").trim();
        const match = /^gitdir:\s*(.+)$/.exec(gitFile);
        if (match) {
          const adminDir = path.resolve(full, match[1]!.trim());
          // adminDir is <repo>/.git/worktrees/<name> -> common git dir is ../..
          const gitDir = path.resolve(adminDir, "..", "..");
          if (fs.existsSync(gitDir)) reposToPrune.add(gitDir);
        }
      } catch { /* no .git pointer */ }
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
    } catch { /* ignore */ }
  }

  for (const gitDir of reposToPrune) {
    try {
      execFileSync("git", ["--git-dir", gitDir, ...SAFE_WORKTREE_GIT_FLAGS, "worktree", "prune"], {
        env: worktreeGitEnv(),
        stdio: "ignore",
      });
    } catch { /* best-effort */ }
  }
  return removed;
}
