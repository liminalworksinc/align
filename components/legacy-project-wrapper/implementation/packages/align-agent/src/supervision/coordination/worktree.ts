import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync,
  writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import type { OwnerCheckoutPolicy } from "./types.ts";
import path from "node:path";

export interface OwnerRepository {
  readonly repoId: string;
  /** Set by the local owner, never accepted in a dispatch. */
  readonly root: string;
  readonly baseSha: string;
  readonly checkoutPolicy?: OwnerCheckoutPolicy;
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
    env: { GIT_AUTHOR_NAME: "Align Fixture", GIT_AUTHOR_EMAIL: "fixture@localhost", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "Align Fixture", GIT_COMMITTER_EMAIL: "fixture@localhost", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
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

const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Read only a bounded regular owner-local file; do not follow a final link or open a FIFO. */
export function readOwnerFile(file: string, limit: number, privateMode = true): Buffer {
  const fd = openSync(file, FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) ||
        (stat.mode & (privateMode ? 0o077 : 0o022)) || stat.size > limit) throw new Error("Invalid owner-local file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const got = readSync(fd, bytes, length, bytes.length - length, null);
      if (got === 0) break;
      length += got;
    }
    if (length > limit) throw new Error("Owner-local file exceeds size limit");
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

export const GENERATED_FIXTURE_README = "# Align pilot fixture\n\nThis is a generated benign sample.\n";
const AUTHOR = "Align Fixture <fixture@localhost> 946684800 +0000";
const FIXED_FILES = [".git", "README.md"];
function object(kind: string, body: string | Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${kind} ${Buffer.byteLength(body)}\0`), Buffer.from(body)]);
}
function oid(bytes: Buffer): string { return createHash("sha1").update(bytes).digest("hex"); }
const FIXED_BLOB = object("blob", GENERATED_FIXTURE_README);
const FIXED_TREE = object("tree", Buffer.concat([Buffer.from("100644 README.md\0"), Buffer.from(oid(FIXED_BLOB), "hex")]));
const FIXED_COMMIT = object("commit", `tree ${oid(FIXED_TREE)}\nauthor ${AUTHOR}\ncommitter ${AUTHOR}\n\nGenerated Align pilot fixture\n`);
const FIXED_SHA = oid(FIXED_COMMIT);

/** Generate a standalone owner-local fixture; it is never cloned from a workload repository. */
function initializeGenerated(root: string, detached = false): void {
  git(root, "init", "--template=", "--object-format=sha1", "--initial-branch=fixture");
  writeFileSync(path.join(root, "README.md"), GENERATED_FIXTURE_README, { flag: "wx", mode: 0o600 });
  git(root, "add", "--", "README.md");
  git(root, "-c", "commit.gpgsign=false", "commit", "-m", "Generated Align pilot fixture");
  if (detached) git(root, "update-ref", "--no-deref", "HEAD", FIXED_SHA);
  verifyGenerated(root, detached);
}
function verifyGenerated(root: string, detached = false): void {
  const read = (file: string, limit: number) => {
    if (realpathSync(file) !== file) throw new Error("Generated fixture contains a linked path");
    return readOwnerFile(file, limit, false);
  };
  const dotgit = path.join(root, ".git");
  if (root !== privateDirectory(root) || readdirSync(root).sort().join("\0") !== FIXED_FILES.join("\0") ||
      !read(path.join(root, "README.md"), 256).equals(Buffer.from(GENERATED_FIXTURE_README)) ||
      read(path.join(dotgit, "HEAD"), 128).toString() !== (detached ? FIXED_SHA + "\n" : "ref: refs/heads/fixture\n") ||
      read(path.join(dotgit, "refs", "heads", "fixture"), 128).toString() !== FIXED_SHA + "\n") {
    throw new Error("Generated fixture does not match the approved snapshot");
  }
  const expectedEntries = new Set([
    ".git", "README.md", ".git/COMMIT_EDITMSG", ".git/HEAD", ".git/config", ".git/index", ".git/logs", ".git/logs/HEAD",
    ".git/logs/refs", ".git/logs/refs/heads", ".git/logs/refs/heads/fixture", ".git/objects", ".git/objects/info", ".git/objects/pack",
    ".git/refs", ".git/refs/heads", ".git/refs/heads/fixture", ".git/refs/tags",
  ]);
  const config = read(path.join(dotgit, "config"), 512).toString();
  if (!/^\[core\]\n\trepositoryformatversion = 0\n\tfilemode = (true|false)\n\tbare = false\n\tlogallrefupdates = true\n(?:\tignorecase = true\n)?(?:\tprecomposeunicode = true\n)?$/.test(config)) {
    throw new Error("Generated fixture Git config changed");
  }
  for (const item of [FIXED_COMMIT, FIXED_TREE, FIXED_BLOB]) {
    const sha = oid(item);
    const prefix = `.git/objects/${sha.slice(0, 2)}`;
    expectedEntries.add(prefix);
    expectedEntries.add(`${prefix}/${sha.slice(2)}`);
    const data = read(path.join(root, prefix, sha.slice(2)), 1024);
    if (!inflateSync(data, { maxOutputLength: 1024 }).equals(item)) throw new Error("Generated fixture object mismatch");
  }
  const verifyDirectory = (parent: string) => {
    for (const name of readdirSync(path.join(root, parent))) {
      const entry = path.join(parent, name);
      if (!expectedEntries.delete(entry)) throw new Error("Generated fixture has unchecked Git metadata");
      const file = path.join(root, entry);
      const st = lstatSync(file);
      if (realpathSync(file) !== file || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1)) || (st.mode & 0o022) ||
          (process.getuid && st.uid !== process.getuid())) throw new Error("Generated fixture metadata changed");
      if (st.isDirectory()) verifyDirectory(entry);
    }
  };
  verifyDirectory("");
  if (expectedEntries.size !== 0) throw new Error("Generated fixture metadata missing");
}

export function createGeneratedFixtureRepository(root: string, repoId: string): OwnerRepository {
  if (!path.isAbsolute(root) || realpathSync(path.dirname(root)) !== path.dirname(root)) throw new Error("Fixture needs a canonical parent path");
  mkdirSync(root, { mode: 0o700 });
  initializeGenerated(root);
  return { repoId, root, baseSha: FIXED_SHA, checkoutPolicy: "generated_fixture_checkout" };
}

export interface ScratchIdentity {
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly repositoryDevice: string;
  readonly repositoryInode: string;
  readonly worktreeDevice: string;
  readonly worktreeInode: string;
  readonly fingerprint: string;
}

/** Verify the independently initialized checkout without running Git in it or reading instructions. */
function scratchFingerprint(root: string): string {
  const digest = createHash("sha256");
  let entries = 0;
  const walk = (sub: string) => {
    for (const name of readdirSync(path.join(root, sub)).sort()) {
      const rel = path.join(sub, name);
      const file = path.join(root, rel);
      const st = lstatSync(file);
      if (++entries > 64 || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o022)) throw new Error("Invalid generated checkout");
      digest.update(JSON.stringify([rel, st.mode]));
      if (st.isDirectory()) walk(rel);
      else {
        if (!st.isFile()) throw new Error("Invalid generated checkout entry");
        digest.update(createHash("sha256").update(readOwnerFile(file, 8192, false)).digest());
      }
    }
  };
  walk("");
  return digest.digest("hex");
}

export function generatedScratch(binding: OwnerRepository, repoId: string, baseSha: string, state: string,
  previous?: ScratchIdentity): ScratchIdentity {
  const bridge = privateDirectory(state);
  const root = binding.root;
  if (binding.checkoutPolicy !== "generated_fixture_checkout" || binding.repoId !== repoId || binding.baseSha !== baseSha ||
      baseSha !== FIXED_SHA || !path.isAbsolute(root) || contains(root, bridge) || contains(bridge, root)) {
    throw new Error("No approved generated fixture checkout");
  }
  verifyGenerated(root); // Never use the source repository as Git cwd or trust any source config.
  const source = lstatSync(root, { bigint: true });
  const scratchRoot = privateDirectory(path.join(bridge, "worktrees"), true);
  const dir = previous?.worktreePath ?? mkdtempSync(path.join(scratchRoot, "task-"));
  if (path.dirname(dir) !== scratchRoot || privateDirectory(dir) !== dir) throw new Error("Invalid task scratch path");
  if (!previous) initializeGenerated(dir, true);
  else verifyGenerated(dir, true);
  const stat = lstatSync(dir, { bigint: true });
  const identity = { repositoryRoot: root, worktreePath: dir, repositoryDevice: String(source.dev), repositoryInode: String(source.ino),
    worktreeDevice: String(stat.dev), worktreeInode: String(stat.ino), fingerprint: scratchFingerprint(dir) };
  if (previous && Object.entries(identity).some(([k, v]) => previous[k as keyof ScratchIdentity] !== v)) {
    throw new Error("Owned task scratch identity changed");
  }
  return identity;
}

/** Driver preflight for benign local composition; does not run Git or trust repo metadata. */
export function verifyGeneratedFixtureCwd(dir: string): boolean {
  try {
    const head = readOwnerFile(path.join(privateDirectory(dir), ".git", "HEAD"), 128, false).toString();
    verifyGenerated(dir, head === FIXED_SHA + "\n");
    return true;
  } catch { return false; }
}
