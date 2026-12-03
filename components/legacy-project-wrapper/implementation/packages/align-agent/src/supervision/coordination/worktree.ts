import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import path from "node:path";

export interface OwnerRepository {
  readonly repoId: string;
  /** Set by the local owner, never accepted in a dispatch. */
  readonly root: string;
  readonly baseSha: string;
}

const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Do not chmod, accept symlinks to, or reuse a directory someone else can write. */
export function privateDirectory(dir: string, create = false): string {
  if (!path.isAbsolute(dir)) throw new Error("Bridge state needs an absolute path");
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077)) {
    throw new Error("Bridge state needs a private owner directory");
  }
  return realpathSync(dir);
}

function git(repo: string, ...args: string[]): string {
  // No inherited Git dir, filters, credential helpers, hooks, lazy fetch, or checkout.
  const bin = process.platform === "darwin" || process.platform === "linux" ? "/usr/bin/git" : null;
  if (!bin) throw new Error("Pilot fixture preparation is supported on macOS and Linux only");
  return execFileSync(bin, ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "protocol.allow=never", ...args], {
    encoding: "utf8", timeout: 5_000, maxBuffer: 32_768, stdio: ["ignore", "pipe", "pipe"],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
  }).trimEnd();
}

/** Verify a detached, empty scratch worktree. No repository file or program is checked out or run. */
export function provisionWorktree(binding: OwnerRepository, repoId: string, baseSha: string, state: string): string {
  if (repoId !== binding.repoId || !FULL_SHA.test(baseSha) || baseSha !== binding.baseSha || !path.isAbsolute(binding.root)) {
    throw new Error("Dispatch does not match the owner-approved repository and base commit");
  }
  const root = realpathSync(binding.root);
  const bridge = privateDirectory(state);
  if (contains(root, bridge) || contains(bridge, root) || realpathSync(git(root, "rev-parse", "--show-toplevel")) !== root) {
    throw new Error("Bridge scratch must be separate from the owner-approved Git repository root");
  }
  if (git(root, "rev-parse", "--verify", `${baseSha}^{commit}`) !== baseSha) {
    throw new Error("Owner-approved SHA is not a local commit");
  }
  const dir = mkdtempSync(path.join(privateDirectory(path.join(bridge, "worktrees"), true), "attempt-"));
  git(root, "worktree", "add", "--detach", "--no-checkout", "--", dir, baseSha);
  if (realpathSync(dir) !== dir || git(dir, "rev-parse", "--verify", "HEAD") !== baseSha ||
      realpathSync(git(dir, "rev-parse", "--show-toplevel")) !== dir || git(dir, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD") {
    throw new Error("Worktree identity could not be verified");
  }
  // Scratch is retained for local inspection, including on failure; do not force-remove it or any original checkout.
  return dir;
}
