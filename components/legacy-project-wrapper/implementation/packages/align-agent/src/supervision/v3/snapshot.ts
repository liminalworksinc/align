// The exact working state of a checkout as an immutable git tree, built without touching the person's index, working
// tree, HEAD, refs or object store. A temporary index holds the state and a private object directory holds every new
// blob and tree. The repository's own objects are only read, as an alternate, and never by a command that writes
// objects: git marks an object it is asked to write again by updating that file's time, wherever the object lives.
import { isUtf8 } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REDACTED, mostlyRedacted, redactForEgress } from "./redact.ts";
import { V3Refusal } from "./types.ts";
import type { ExclusionReason, LeftOutReason, RedactionReport, Selection, Snapshot, SnapshotFile } from "./types.ts";
import { wordMatcher, wordsInBytes } from "./words.ts";

export interface SnapshotOptions {
  readonly cacheDir: string;
  readonly paths?: readonly string[];
  /** The caller goes on to selectForBudget, so what is read to work the snapshot out is held for it. */
  readonly forSelection?: boolean;
}

/**
 * Remove the cached objects of repositories nobody has asked about for `olderThanMs`, and index folders a crash left
 * behind. The cache only saves a rebuild, so removing it loses nothing. Returns folders removed. Never throws.
 */
export function pruneSnapshotCache(cacheDir: string, olderThanMs: number, now: number): number {
  let removed = 0;
  const MAX_DEPTH = 4;
  const newest = (dir: string, depth = 0): number => {
    let at = fs.lstatSync(dir).mtimeMs;
    if (depth >= MAX_DEPTH) return at;
    for (const name of fs.readdirSync(dir)) {
      const child = path.join(dir, name);
      try {
        const stat = fs.lstatSync(child);
        at = Math.max(at, stat.mtimeMs);
        if (stat.isDirectory()) at = Math.max(at, newest(child, depth + 1));
      } catch { /* gone meanwhile */ }
    }
    return at;
  };
  const sweep = (parent: string, wanted: (name: string) => boolean, age: number): void => {
    let names: string[];
    try { names = fs.readdirSync(parent); } catch { return; }
    for (const name of names) {
      if (!wanted(name)) continue;
      const dir = path.join(parent, name);
      try {
        if (!fs.lstatSync(dir).isDirectory() || now - newest(dir) < age) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch { /* looked at again on the next sweep */ }
    }
  };
  if (typeof cacheDir !== "string" || !path.isAbsolute(cacheDir) ||
      !Number.isSafeInteger(olderThanMs) || olderThanMs <= 0 ||
      !Number.isSafeInteger(now) || now < 0) return 0;
  sweep(path.join(cacheDir, "objects"), () => true, olderThanMs);
  // A snapshot takes seconds. An index folder a day old belongs to a run that never finished.
  sweep(cacheDir, name => name.startsWith("index-"), Math.min(olderThanMs, 24 * 60 * 60_000));
  return removed;
}

/** Blobs above this size are left out as too_large. */
export const MAX_FILE_BYTES = 256 * 1024;
const SNIFF_BYTES = 8 * 1024;
const MAX_GIT_OUTPUT = 1024 * 1024 * 1024;
const BATCH_BYTES = 32 * 1024 * 1024;
const BATCH_FILES = 2000;
const SCORE_BYTES = 64 * 1024 * 1024;
/** Up to this much content read for ranking is held until the files to send are chosen. */
const KEEP_READ_BYTES = 16 * 1024 * 1024;
const DIFF_HEADING = "## Changes since the last commit";
const FILES_HEADING = "## Files";

// ---- git -------------------------------------------------------------------------------------------------------

// Settings a repository or a person may have turned on that would write under .git or run a program: the file
// system monitor, hooks, a split index. They are forced off for every command here.
const GIT_FLAGS = Object.freeze([
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
  "-c", "core.untrackedCache=false", "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false",
]);
const INHERITED_GIT_VARS = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_INDEX_VERSION",
  "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF",
  "ALIGN_OPENAI_API_KEY", "OPENAI_API_KEY",
]);

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of INHERITED_GIT_VARS) delete env[name];
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_CONFIG_KEY_") || name.startsWith("GIT_CONFIG_VALUE_")) delete env[name];
  }
  // GIT_NO_LAZY_FETCH keeps a partial clone from going to the network for an object it does not have.
  return {
    ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C",
    ...extra,
  };
}

/**
 * The git program to start. The one found on the PATH is often a small launcher that looks for the real program every
 * time it runs (on a Mac, the one in /usr/bin), which adds a few milliseconds to each of the commands a request needs.
 * git is asked once where its programs are and the one there is started directly. It is asked again when the PATH
 * changes, and anything unexpected leaves the one on the PATH in use.
 */
let gitFound: { readonly searched: string | undefined; readonly program: string } | null = null;
function gitProgram(): string {
  const searched = process.env.PATH;
  if (gitFound !== null && gitFound.searched === searched) return gitFound.program;
  let program = "git";
  try {
    const dir = execFileSync("git", ["--exec-path"], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    const candidate = path.join(dir, "git");
    if (path.isAbsolute(candidate) && fs.statSync(candidate).isFile()) program = fs.realpathSync(candidate);
  } catch { /* the one on the PATH */ }
  gitFound = { searched, program };
  return program;
}

/** Overrides that neutralize any configured git clean/smudge/process filters before `git add`. */
function disableFilterFlags(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const res = spawnSync(gitProgram(), [...GIT_FLAGS, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"],
    { cwd, env, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) return [];
  const seen = new Set<string>();
  const flags: string[] = [];
  for (const item of nulList(res.stdout)) {
    const text = item.toString("utf8");
    const nl = text.indexOf("\n");
    const key = nl === -1 ? text : text.slice(0, nl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    flags.push("-c", key.toLowerCase().endsWith(".required") ? `${key}=false` : `${key}=`);
  }
  return flags;
}

interface GitFailure { readonly status: number | null; readonly stderr: string }

function failure(error: unknown): GitFailure {
  const e = error as { status?: number | null; stderr?: Buffer | string; message?: string };
  const stderr = e.stderr ? e.stderr.toString().trim() : String(e.message ?? error);
  return { status: typeof e.status === "number" ? e.status : null, stderr };
}

function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: Buffer): Buffer {
  try {
    return execFileSync(gitProgram(), [...GIT_FLAGS, ...args], { cwd, env, input, maxBuffer: MAX_GIT_OUTPUT, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    const { stderr } = failure(error);
    throw new Error(`git ${args[0]} failed: ${stderr.split("\n")[0] || "no message"}`);
  }
}

/** Exit status of a command whose answer is its status, such as `diff-index --quiet`. */
function gitStatus(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): number {
  try {
    execFileSync(gitProgram(), [...GIT_FLAGS, ...args], { cwd, env, maxBuffer: MAX_GIT_OUTPUT, stdio: ["pipe", "pipe", "pipe"] });
    return 0;
  } catch (error) {
    const { status, stderr } = failure(error);
    if (status === null) throw new Error(`git ${args[0]} failed: ${stderr.split("\n")[0] || "no message"}`);
    return status;
  }
}

const line = (out: Buffer): string => out.toString("utf8").replace(/\r?\n$/, "");

/** GIT_ALTERNATE_OBJECT_DIRECTORIES is colon separated. git reads an entry in double quotes as a C-style string. */
function alternateEntry(dir: string): string {
  return /[:"\n\\]/.test(dir) ? `"${dir.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"` : dir;
}

interface Layout { readonly gitDir: string; readonly commonDir: string; readonly index: string; readonly objects: string }

/** Where the checkout keeps its git directory, index and objects. A linked worktree has its own first and third. */
function layoutOf(top: string): Layout {
  const rows = line(git(top, gitEnv(), [
    "rev-parse", "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--git-path", "objects",
  ])).split("\n");
  if (rows.length !== 4) throw new Error("git rev-parse did not describe the repository layout.");
  return { gitDir: rows[0], commonDir: path.resolve(top, rows[1]), index: path.resolve(top, rows[2]), objects: path.resolve(top, rows[3]) };
}

/** For commands that read objects: the private directory first, then the repository's own as an alternate. */
function objectEnvFor(repoObjects: string, objectDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return gitEnv({ GIT_OBJECT_DIRECTORY: objectDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(repoObjects), ...extra });
}

/** For commands that write objects: the private directory alone, so nothing in the repository is found or marked. */
function writeEnvFor(objectDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return gitEnv({ GIT_OBJECT_DIRECTORY: objectDir, ...extra });
}

const snapshotEnvs = new WeakMap<Snapshot, NodeJS.ProcessEnv>();
/** Paths that differ from the last commit, as found while the snapshot was built. */
const snapshotChanges = new WeakMap<Snapshot, ReadonlySet<string>>();
/**
 * Every path the snapshot's tree leaves out, whatever its `excluded` list still mentions. A file of the last commit
 * that the tree leaves out is not a file the person deleted, and a diff must never show it as one.
 */
const snapshotAbsent = new WeakMap<Snapshot, ReadonlySet<string>>();
/**
 * The paths with a name on the deny list that differ from the last commit, which is where a deleted one is found: it
 * is in no list of the snapshot, and its text is in the last commit. Kept whole when a snapshot is narrowed.
 */
const snapshotHeld = new WeakMap<Snapshot, readonly string[]>();
/**
 * Content that was read to work a snapshot out, by content id, held for the choice of files that follows so a first
 * request reads the repository once and not twice. It is handed over once and let go.
 */
const snapshotContent = new WeakMap<Snapshot, Map<string, Buffer>>();
function snapshotEnv(snapshot: Snapshot): NodeJS.ProcessEnv {
  let env = snapshotEnvs.get(snapshot);
  if (!env) {
    env = objectEnvFor(layoutOf(snapshot.repoRoot).objects, snapshot.objectDir);
    snapshotEnvs.set(snapshot, env);
  }
  return env;
}

interface IndexEntry { readonly mode: string; readonly blob: string; readonly raw: Buffer; readonly path: string; readonly validName: boolean }

interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly status: string;
  readonly path: string;
}

const ALL_ZERO_SHA = /^0+$/;

/** Parse `git diff-index --raw --no-renames -z` or `git diff-tree -r --raw --no-renames -z`. */
function parseRawDiff(out: Buffer): RawDiffEntry[] {
  const entries: RawDiffEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const metaEnd = out.indexOf(0, at);
    if (metaEnd === -1) break;
    const pathEnd = out.indexOf(0, metaEnd + 1);
    const stop = pathEnd === -1 ? out.length : pathEnd;
    const meta = out.toString("latin1", at, metaEnd);
    if (meta.startsWith(":")) {
      const parts = meta.slice(1).split(" ");
      if (parts.length >= 5) {
        const rel = out.subarray(metaEnd + 1, stop).toString("utf8");
        entries.push({ oldMode: parts[0], newMode: parts[1], oldSha: parts[2], newSha: parts[3], status: parts[4], path: rel });
      }
    }
    at = stop + 1;
  }
  return entries;
}

/** Parse `git ls-files -s -z`. Paths stay as bytes too, so an entry with an odd name can still be removed exactly. */
function parseIndex(out: Buffer): IndexEntry[] {
  const entries: IndexEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(0, at);
    const stop = end === -1 ? out.length : end;
    const tab = out.indexOf(9, at);
    if (tab !== -1 && tab < stop) {
      const meta = out.toString("latin1", at, tab).split(" ");
      const raw = Buffer.from(out.subarray(tab + 1, stop));
      entries.push({ mode: meta[0], blob: meta[1], raw, path: raw.toString("utf8"), validName: isUtf8(raw) });
    }
    at = stop + 1;
  }
  return entries;
}

function nulList(out: Buffer): Buffer[] {
  const items: Buffer[] = [];
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(0, at);
    const stop = end === -1 ? out.length : end;
    if (stop > at) items.push(Buffer.from(out.subarray(at, stop)));
    at = stop + 1;
  }
  return items;
}

function nulJoin(items: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [];
  const nul = Buffer.from([0]);
  for (const item of items) parts.push(item, nul);
  return Buffer.concat(parts);
}

/** Sizes of blobs by id, in one `cat-file --batch-check`. */
function blobSizes(cwd: string, env: NodeJS.ProcessEnv, ids: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  if (ids.length === 0) return sizes;
  const out = git(cwd, env, ["cat-file", "--batch-check"], Buffer.from(ids.join("\n") + "\n")).toString("latin1");
  for (const row of out.split("\n")) {
    const [id, type, size] = row.split(" ");
    if (!id) continue;
    if (type !== "blob") throw new Error(`Snapshot object ${id} is not a readable blob.`);
    sizes.set(id, Number(size));
  }
  return sizes;
}

/** Contents of blobs, read in bounded batches through one `cat-file --batch` each. `sized` is [id, bytes] pairs. */
function eachBlob(
  cwd: string, env: NodeJS.ProcessEnv, sized: readonly (readonly [string, number])[], visit: (id: string, bytes: Buffer) => void,
): void {
  let from = 0;
  while (from < sized.length) {
    let to = from;
    let total = 0;
    while (to < sized.length && to - from < BATCH_FILES && (to === from || total + sized[to][1] <= BATCH_BYTES)) {
      total += sized[to][1];
      to++;
    }
    const ids = sized.slice(from, to).map(([id]) => id);
    const out = git(cwd, env, ["cat-file", "--batch"], Buffer.from(ids.join("\n") + "\n"));
    let at = 0;
    for (const id of ids) {
      const newline = out.indexOf(10, at);
      const header = newline === -1 ? [] : out.toString("latin1", at, newline).split(" ");
      if (header[1] !== "blob") throw new Error(`Snapshot object ${id} is missing from the object directory.`);
      const size = Number(header[2]);
      visit(id, out.subarray(newline + 1, newline + 1 + size));
      at = newline + 1 + size + 1;
    }
    from = to;
  }
}

// ---- Exclusions ------------------------------------------------------------------------------------------------

const DENY_ALLOWED = new Set([".env.example", ".env.sample"]);
const DENY_NAMES = new Set([".env", ".npmrc", ".netrc", ".pypirc"]);
const DENY_SUFFIXES = Object.freeze([".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".tfstate", ".tfvars", ".tfvars.json"]);
const DENY_PREFIXES = Object.freeze(["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const DENY_DIRECTORIES = new Set([".aws", ".ssh", ".gnupg"]);

/** True when a repository-relative path names a file that usually holds credentials. Never sent, never snapshotted. */
export function isDenyListed(relPath: string): boolean {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length - 1; i++) if (DENY_DIRECTORIES.has(parts[i].toLowerCase())) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (DENY_ALLOWED.has(base)) return false;
  if (DENY_NAMES.has(base) || base.startsWith(".env.")) return true;
  if (DENY_SUFFIXES.some((suffix) => base.endsWith(suffix)) || base.includes(".tfstate.")) return true;
  if (DENY_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  return base.startsWith("credentials") && base.endsWith(".json");
}

/** The snapshot's test for content that is not text: a NUL byte in the first 8 KB, or bytes that are not UTF-8. */
export function isBinary(bytes: Uint8Array): boolean {
  const head = bytes.length > SNIFF_BYTES ? bytes.subarray(0, SNIFF_BYTES) : bytes;
  return head.includes(0) || !isUtf8(bytes);
}

// ---- Building --------------------------------------------------------------------------------------------------

/**
 * Fill the temporary index and return the tracked paths whose files differ from it. It starts as a copy of the
 * checkout's own index, so unchanged files are not read again and files outside a sparse checkout stay in the tree.
 * It starts from HEAD instead when the index cannot be used, and when the snapshot is limited to some paths: every
 * other path must then show the last commit, not what happens to be staged.
 */
function seedIndex(
  top: string, layout: Layout, read: NodeJS.ProcessEnv, indexFile: string, paths: readonly string[] | null, filterFlags: readonly string[],
): Buffer[] {
  const stale = (): Buffer[] =>
    nulList(git(top, read, [...filterFlags, "diff-files", "--name-only", "-z", "--ignore-submodules=all", "--", ...(paths ?? [])]));
  if (paths === null) {
    try {
      // A split index keeps most entries in a shared file that git touches on every read.
      if (fs.readdirSync(layout.gitDir).some((name) => name.startsWith("sharedindex."))) throw new Error("split index");
      const stat = fs.statSync(layout.index);
      fs.copyFileSync(layout.index, indexFile);
      // git reads again any file changed in the same second its index was written, and judges that by the index
      // file's own time. The copy gets the original's time rounded down, so the check errs toward reading.
      const seconds = Math.floor(stat.mtimeMs / 1000);
      fs.utimesSync(indexFile, seconds, seconds);
      return stale();
    } catch {
      fs.rmSync(indexFile, { force: true });
    }
  }
  git(top, read, ["read-tree", "HEAD"]);
  return stale();
}

/**
 * Copy the staged versions of changed files into the private directory. `git add` looks at the staged version to
 * decide whether to convert line endings, and it runs without sight of the repository's objects.
 */
function copyStagedBlobs(top: string, read: NodeJS.ProcessEnv, write: NodeJS.ProcessEnv, stale: readonly Buffer[]): void {
  if (stale.length === 0) return;
  const names = new Set(stale.map((raw) => raw.toString("latin1")));
  const ids = [...new Set(parseIndex(git(top, read, ["ls-files", "-s", "-z"]))
    .filter((entry) => entry.mode.startsWith("100") && names.has(entry.raw.toString("latin1"))).map((entry) => entry.blob))];
  try {
    const sizes = blobSizes(top, read, ids);
    const wanted = ids.filter((id) => (sizes.get(id) ?? 0) <= MAX_FILE_BYTES);
    for (let from = 0; from < wanted.length;) {
      let to = from;
      let total = 0;
      while (to < wanted.length && to - from < BATCH_FILES && (to === from || total + (sizes.get(wanted[to]) ?? 0) <= BATCH_BYTES)) {
        total += sizes.get(wanted[to]) ?? 0;
        to++;
      }
      const pack = git(top, read, ["pack-objects", "--stdout", "-q"], Buffer.from(wanted.slice(from, to).join("\n") + "\n"));
      git(top, write, ["unpack-objects", "-q"], pack);
      from = to;
    }
  } catch {
    // Only the line-ending rule reads these. Without them a changed file is still captured.
  }
}

/**
 * Copy the directories of the last commit (its trees, no file content) into the private directory as one pack, once
 * for each private directory. The command that writes the snapshot's tree cannot see the repository's objects, so
 * without this every directory of the repository counts as new the first time and is written as a file of its own,
 * which is most of a first request's time in a repository with many folders. With them there, only the directories
 * that hold a change are written. A failure here costs that time and nothing else.
 */
function seedTrees(top: string, read: NodeJS.ProcessEnv, write: NodeJS.ProcessEnv, objectDir: string, baseCommit: string): void {
  const marker = path.join(objectDir, "align-trees-copied");
  if (fs.existsSync(marker)) return;
  try {
    const pack = git(top, read, ["pack-objects", "--stdout", "-q", "--revs", "--filter=blob:none"], Buffer.from(`${baseCommit}^{tree}\n`));
    git(top, write, ["index-pack", "--stdin"], pack);
  } catch { /* each directory is written by itself, as before */ }
  try { fs.writeFileSync(marker, `${baseCommit}\n`, { mode: 0o600 }); } catch { /* tried again by the next request */ }
}

// ---- What was worked out for a tree before ---------------------------------------------------------------------
//
// Which files of a tree are sent and which are left out depends on the tree alone: each file's size, the test for
// binary content, and the deny list. Working that out reads every file once, which is most of a snapshot's cost in a
// large repository. So the answer is kept beside the repository's cached objects, under a digest of the tree's full
// listing (every path with its mode and content id, which names a tree as its id does) as it stood before anything
// was left out. The next request on unchanged files reads the answer back. A request after an edit reads only the
// files whose content no kept answer has seen.

/** How many snapshots were worked out and how many read back, and how many files were read to work them out. */
export const snapshotCounts = { classified: 0, reused: 0, filesRead: 0 };

/** The most answers kept for one repository. Each is a list of its files, so a few is plenty for a repeat request. */
const KEPT_PER_REPO = 4;
/** Changes whenever the rules below change, so an answer worked out under other rules is never read back. */
const RULES_ID = (): string => createHash("sha256")
  .update(JSON.stringify([3, MAX_FILE_BYTES, SNIFF_BYTES, [...DENY_ALLOWED], [...DENY_NAMES], DENY_SUFFIXES, DENY_PREFIXES, [...DENY_DIRECTORIES]])).digest("hex");
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FILE_MODE = /^100(?:644|755)$/;
const REASONS: ReadonlySet<string> = new Set<ExclusionReason>(["deny_list", "symlink", "submodule", "binary", "too_large"]);

/** Why a content id is left out whatever its path: it was read and found binary, or it is too large to read. */
type ContentReason = "binary" | "too_large";
interface Kept {
  readonly treeId: string; readonly files: SnapshotFile[]; readonly excluded: { path: string; reason: ExclusionReason }[];
  /** Content ids that were looked at and are left out for what they hold. */
  readonly seen: (readonly [string, ContentReason])[];
}

/**
 * The name an answer is kept under: the listing of the tree before anything was left out, the untracked files that
 * were too large to take into it, and the rules.
 */
function keptName(listing: Buffer, leftOutEarly: ReadonlyMap<string, ExclusionReason>): string {
  const hash = createHash("sha256").update(RULES_ID()).update("\0").update(listing);
  for (const [name, reason] of [...leftOutEarly].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(`\0${name}\0${reason}`);
  return `${hash.digest("hex")}.json`;
}

/**
 * Read an answer back, or null when there is none that can be used. With `top` and `env`, the tree it names must
 * still be there: without them only what it says about content ids is wanted.
 */
function readKept(file: string, tree?: { readonly top: string; readonly env: NodeJS.ProcessEnv }): Kept | null {
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as { rules?: unknown; treeId?: unknown; files?: unknown; excluded?: unknown; seen?: unknown };
    if (kept.rules !== RULES_ID() || typeof kept.treeId !== "string" || !OBJECT_ID.test(kept.treeId) || !Array.isArray(kept.files) ||
      !Array.isArray(kept.excluded) || !Array.isArray(kept.seen)) return null;
    const files: SnapshotFile[] = [];
    for (const row of kept.files as unknown[]) {
      if (!Array.isArray(row) || row.length !== 4) return null;
      const [name, blob, bytes, mode] = row as unknown[];
      if (typeof name !== "string" || name === "" || typeof blob !== "string" || !OBJECT_ID.test(blob) || typeof mode !== "string" || !FILE_MODE.test(mode) ||
        typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_FILE_BYTES || isDenyListed(name)) return null;
      files.push(Object.freeze({ path: name, blob, bytes, mode }));
    }
    const excluded: { path: string; reason: ExclusionReason }[] = [];
    for (const row of kept.excluded as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2) return null;
      const [name, reason] = row as unknown[];
      if (typeof name !== "string" || typeof reason !== "string" || !REASONS.has(reason)) return null;
      excluded.push(Object.freeze({ path: name, reason: reason as ExclusionReason }));
    }
    const seen: (readonly [string, ContentReason])[] = [];
    for (const row of kept.seen as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2) return null;
      const [blob, reason] = row as unknown[];
      if (typeof blob !== "string" || !OBJECT_ID.test(blob) || (reason !== "binary" && reason !== "too_large")) return null;
      seen.push([blob, reason]);
    }
    if (tree && gitStatus(tree.top, tree.env, ["cat-file", "-e", `${kept.treeId}^{tree}`]) !== 0) return null;
    return { treeId: kept.treeId, files, excluded, seen };
  } catch {
    return null;
  }
}

/**
 * What the kept answers of this repository say about content ids: the size of one that is sent as text, or why one is
 * left out. A content id names its bytes, so what was found once holds wherever those bytes turn up again.
 */
function knownContent(dir: string): Map<string, number | ContentReason> {
  const known = new Map<string, number | ContentReason>();
  let names: string[];
  try { names = fs.readdirSync(dir).filter(name => name.endsWith(".json")); } catch { return known; }
  for (const name of names) {
    const kept = readKept(path.join(dir, name));
    if (!kept) continue;
    for (const file of kept.files) known.set(file.blob, file.bytes);
    for (const [blob, reason] of kept.seen) known.set(blob, reason);
  }
  return known;
}

/** Keep an answer, and drop the oldest ones over the number kept. A failure here only costs the next request time. */
function writeKept(dir: string, name: string, kept: Kept): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const body = JSON.stringify({
      rules: RULES_ID(),
      treeId: kept.treeId,
      files: kept.files.map(file => [file.path, file.blob, file.bytes, file.mode]),
      excluded: kept.excluded.map(item => [item.path, item.reason]),
      seen: kept.seen,
    });
    const partial = path.join(dir, `.${name}.${process.pid}.partial`);
    fs.writeFileSync(partial, body, { mode: 0o600 });
    fs.renameSync(partial, path.join(dir, name));
    const others = fs.readdirSync(dir).filter(other => other !== name)
      .map(other => ({ other, at: fs.statSync(path.join(dir, other)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const { other } of others.slice(KEPT_PER_REPO - 1)) fs.rmSync(path.join(dir, other), { force: true });
  } catch { /* the next request works it out again */ }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function byPath<T extends { readonly path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * Which repository holds `dir`: its top folder, its identity and its current commit. The identity is the same from any
 * folder or worktree of the repository. Throws `not_a_repo` or `no_commits`. Reads only.
 */
export function repoIdentity(repoRoot: string): { readonly top: string; readonly repoId: string; readonly baseCommit: string } {
  const { top, repoId, baseCommit } = identify(repoRoot);
  return { top, repoId, baseCommit };
}

/**
 * Where the checkout is, its last commit and its layout, from one git process. Null when that did not give all of
 * them, and then each is asked for by itself so the refusal says which one is missing.
 */
function locate(repoRoot: string): { readonly top: string; readonly baseCommit: string; readonly layout: Layout } | null {
  try {
    const rows = line(git(repoRoot, gitEnv(), [
      "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--git-path", "objects", "HEAD^{commit}",
    ])).split("\n");
    if (rows.length !== 6 || !rows[0] || !path.isAbsolute(rows[0]) || !/^[0-9a-f]{40,64}$/.test(rows[5])) return null;
    // git names these three from the folder it ran in.
    const from = path.resolve(repoRoot);
    return {
      top: rows[0], baseCommit: rows[5],
      layout: { gitDir: rows[1], commonDir: path.resolve(from, rows[2]), index: path.resolve(from, rows[3]), objects: path.resolve(from, rows[4]) },
    };
  } catch {
    return null;
  }
}

function identify(repoRoot: string): { readonly top: string; readonly repoId: string; readonly baseCommit: string; readonly layout: Layout } {
  const plain = gitEnv();
  const located = locate(repoRoot);
  let top: string;
  let baseCommit: string;
  let layout: Layout;
  if (located) ({ top, baseCommit, layout } = located);
  else {
    try {
      top = line(git(repoRoot, plain, ["rev-parse", "--show-toplevel"]));
    } catch {
      top = "";
    }
    if (!top) {
      throw new V3Refusal("not_a_repo", `Nothing was captured because ${repoRoot} is not inside a git work tree.`,
        "Run this from a folder that is a git checkout.");
    }
    try {
      baseCommit = line(git(top, plain, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
    } catch {
      baseCommit = "";
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
      throw new V3Refusal("no_commits", `Nothing was captured because the repository at ${top} has no commits yet.`,
        "Make a first commit, then try again.");
    }
    layout = layoutOf(top);
  }
  const commonDir = fs.realpathSync(layout.commonDir);
  // The first commit behind a given commit never changes, and finding it walks the whole history, so it is asked for
  // once for each last commit.
  const known = `${commonDir}\0${baseCommit}`;
  let rootCommit = rootCommits.get(known);
  if (rootCommit === undefined) {
    const roots = line(git(top, plain, ["rev-list", "--max-parents=0", "HEAD"])).split("\n");
    rootCommit = roots[roots.length - 1];
    if (rootCommits.size >= 256) rootCommits.delete(rootCommits.keys().next().value as string);
    rootCommits.set(known, rootCommit);
  }
  const repoId = createHash("sha256").update(`${rootCommit}\0${commonDir}`).digest("hex");

  return { top, repoId, baseCommit, layout };
}
const rootCommits = new Map<string, string>();

export function buildSnapshot(repoRoot: string, options: SnapshotOptions): Snapshot {
  const { top, repoId, baseCommit, layout } = identify(repoRoot);

  // The cache must sit outside the checkout, or `git add -A` below would pick up its own temporary files.
  if (isInside(top, path.resolve(options.cacheDir))) throw new Error("The snapshot cache directory must be outside the repository.");
  fs.mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
  const cacheDir = fs.realpathSync(options.cacheDir);
  if (isInside(top, cacheDir)) throw new Error("The snapshot cache directory must be outside the repository.");
  const objectDir = path.join(cacheDir, "objects", repoId);
  for (const dir of [objectDir, path.join(objectDir, "info"), path.join(objectDir, "pack")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if ((fs.statSync(objectDir).mode & 0o777) !== 0o700) fs.chmodSync(objectDir, 0o700);
  // The sweep of old caches goes by this folder's time: a request counts as use even when it writes nothing new.
  try { const now = new Date(); fs.utimesSync(objectDir, now, now); } catch { /* the sweep only removes what can be built again */ }
  const keptDir = path.join(objectDir, "align-kept");

  const scratch = fs.mkdtempSync(path.join(cacheDir, "index-"));
  try {
    const indexFile = path.join(scratch, "index");
    const env = objectEnvFor(layout.objects, objectDir, { GIT_INDEX_FILE: indexFile });
    const write = writeEnvFor(objectDir, { GIT_INDEX_FILE: indexFile });
    const filterFlags = disableFilterFlags(top, env);
    const limited = options.paths && options.paths.length > 0 ? [...options.paths] : null;
    const stale = seedIndex(top, layout, env, indexFile, limited, filterFlags);
    // A file that usually holds credentials is never read into the cache: not the version that is staged and not the
    // file in the folder. It is left out by its name, as it would be after being read.
    const guarded = (raw: Buffer): boolean => isDenyListed(raw.toString("utf8"));
    copyStagedBlobs(top, env, write, stale.filter((raw) => !guarded(raw)));
    const paths = limited ?? ["."];
    const pathspecs = paths.map((p) => Buffer.from(p));

    const excluded = new Map<string, ExclusionReason>();
    const skipped: Buffer[] = [];
    const skip = (raw: Buffer): void => { skipped.push(Buffer.concat([Buffer.from(":(exclude,literal,top)"), raw])); };
    // A tracked one that was edited keeps the version the index has until it is left out further down. One that was
    // deleted has nothing to read, and `git add` drops its entry like any other.
    const present = (raw: Buffer): boolean => {
      try { fs.lstatSync(Buffer.concat([Buffer.from(`${top}/`), raw])); return true; } catch { return false; }
    };
    for (const raw of stale) if (guarded(raw) && present(raw)) skip(raw);
    // Untracked files over the size limit are left out before `git add`, so a stray large file is never copied
    // into the cache. The outcome is the same as excluding it afterwards.
    const untracked = nulList(git(top, env, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...paths]));
    for (const raw of untracked) {
      if (raw[raw.length - 1] === 47) continue;
      const relative = raw.toString("utf8");
      if (isDenyListed(relative)) {
        skip(raw);
        excluded.set(relative, "deny_list");
        continue;
      }
      if (!isUtf8(raw)) continue;
      let stat: fs.Stats;
      try { stat = fs.lstatSync(path.join(top, relative)); } catch { continue; }
      if (!stat.isFile() || stat.size <= MAX_FILE_BYTES) continue;
      skip(raw);
      excluded.set(relative, "too_large");
    }
    git(top, write, [...filterFlags, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], nulJoin([...pathspecs, ...skipped]));
    // Every path whose content or mode differs from the last commit, before anything is left out.
    const rawChanges = parseRawDiff(git(top, env, [...filterFlags, "diff-index", "--cached", "--raw", "--no-renames", "-z", "HEAD", "--"]));
    const differing = new Set(rawChanges.map((entry) => entry.path));
    const dirty = skipped.length > 0 || differing.size > 0;

    // Inspect HEAD-side entries in `differing` so deleted or replaced symlinks, submodules, oversized, or binary
    // files never leak their old contents in a deletion/replacement diff.
    const known = knownContent(keptDir);
    const headHeld = new Set<string>();
    const headToCheck: RawDiffEntry[] = [];
    for (const entry of rawChanges) {
      if (isDenyListed(entry.path) || entry.oldMode === "120000" || entry.oldMode === "160000") {
        headHeld.add(entry.path);
      } else if ((entry.oldMode === "100644" || entry.oldMode === "100755") && !ALL_ZERO_SHA.test(entry.oldSha)) {
        const was = known.get(entry.oldSha);
        if (typeof was === "string") headHeld.add(entry.path);
        else if (was === undefined) headToCheck.push(entry);
      }
    }
    if (headToCheck.length > 0) {
      const oldIds = [...new Set(headToCheck.map((entry) => entry.oldSha))];
      const oldSizes = blobSizes(top, env, oldIds);
      const badOld = new Set<string>();
      const oldToRead: (readonly [string, number])[] = [];
      for (const id of oldIds) {
        const sz = oldSizes.get(id) ?? 0;
        if (sz > MAX_FILE_BYTES) badOld.add(id);
        else oldToRead.push([id, sz]);
      }
      eachBlob(top, env, oldToRead, (id, bytes) => {
        if (isBinary(bytes)) badOld.add(id);
      });
      for (const entry of headToCheck) {
        if (badOld.has(entry.oldSha)) headHeld.add(entry.path);
      }
    }

    // The same tree as an earlier request: which of its files are sent was worked out then.
    const listing = git(top, env, ["ls-files", "-s", "-z"]);
    const keptFile = path.join(keptDir, keptName(listing, excluded));
    const readEnv = objectEnvFor(layout.objects, objectDir);
    const content = new Map<string, Buffer>();
    const done = (snapshot: Snapshot): Snapshot => {
      snapshotEnvs.set(snapshot, readEnv);
      snapshotChanges.set(snapshot, differing);
      snapshotAbsent.set(snapshot, new Set(snapshot.excluded.map((entry) => entry.path)));
      snapshotHeld.set(snapshot, [...headHeld]);
      if (content.size > 0) snapshotContent.set(snapshot, content);
      return snapshot;
    };
    const kept = readKept(keptFile, { top, env });
    if (kept) {
      snapshotCounts.reused++;
      try { const now = new Date(); fs.utimesSync(keptFile, now, now); } catch { /* only the order they are dropped in */ }
      return done(Object.freeze({
        repoRoot: top, repoId, baseCommit, treeId: kept.treeId, dirty, objectDir,
        files: Object.freeze(kept.files), excluded: Object.freeze(kept.excluded),
      }));
    }
    snapshotCounts.classified++;

    const entries = parseIndex(listing);
    const candidates: IndexEntry[] = [];
    const remove: Buffer[] = [];
    const exclude = (entry: IndexEntry, reason: ExclusionReason): void => {
      excluded.set(entry.path, reason);
      remove.push(entry.raw);
    };
    for (const entry of entries) {
      if (isDenyListed(entry.path)) exclude(entry, "deny_list");
      else if (entry.mode === "120000") exclude(entry, "symlink");
      else if (entry.mode === "160000") exclude(entry, "submodule");
      else if (!entry.validName) exclude(entry, "binary"); // A name that is not UTF-8 cannot be shown or sent as text.
      else candidates.push(entry);
    }
    // Only content no kept answer has seen is sized and read. What was found for a content id before still holds.
    const unseen = [...new Set(candidates.map((entry) => entry.blob))].filter((id) => !known.has(id));
    const sizes = blobSizes(top, env, unseen);
    const toRead = unseen.filter((id) => (sizes.get(id) ?? 0) <= MAX_FILE_BYTES).map((id) => [id, sizes.get(id) ?? 0] as const);
    const binary = new Set<string>();
    const hold = options.forSelection === true && toRead.reduce((total, [, bytes]) => total + bytes, 0) <= KEEP_READ_BYTES;
    eachBlob(top, env, toRead, (id, bytes) => {
      if (isBinary(bytes)) binary.add(id);
      else if (hold) content.set(id, bytes);
    });
    snapshotCounts.filesRead += toRead.length;
    const files: SnapshotFile[] = [];
    const seen = new Map<string, ContentReason>();
    for (const entry of candidates) {
      const was = known.get(entry.blob);
      const reason: ContentReason | null = typeof was === "string" ? was
        : was === undefined && (sizes.get(entry.blob) ?? 0) > MAX_FILE_BYTES ? "too_large"
        : was === undefined && binary.has(entry.blob) ? "binary" : null;
      if (reason) {
        exclude(entry, reason);
        seen.set(entry.blob, reason);
      } else files.push(Object.freeze({ path: entry.path, blob: entry.blob, bytes: typeof was === "number" ? was : sizes.get(entry.blob) ?? 0, mode: entry.mode }));
    }
    if (remove.length > 0) git(top, write, [...filterFlags, "update-index", "--force-remove", "-z", "--stdin"], nulJoin(remove));
    seedTrees(top, env, write, objectDir, baseCommit);
    // Blobs of unchanged files live only in the repository, which this command cannot see.
    const treeId = line(git(top, write, [...filterFlags, "write-tree", "--missing-ok"]));

    files.sort(byPath);
    const leftOut = [...excluded].map(([p, reason]) => Object.freeze({ path: p, reason })).sort(byPath);
    writeKept(keptDir, path.basename(keptFile), { treeId, files, excluded: leftOut, seen: [...seen] });
    return done(Object.freeze({
      repoRoot: top, repoId, baseCommit, treeId, dirty, objectDir,
      files: Object.freeze(files), excluded: Object.freeze(leftOut),
    }));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// ---- Reading ---------------------------------------------------------------------------------------------------

/** Raw bytes of an included file, read through the snapshot's object directory. Null when the path is not included. */
export function readSnapshotFile(snapshot: Snapshot, filePath: string): Buffer | null {
  const file = snapshot.files.find((candidate) => candidate.path === filePath);
  if (!file) return null;
  return git(snapshot.repoRoot, snapshotEnv(snapshot), ["cat-file", "blob", file.blob]);
}

/** Raw bytes of every included file, read in bounded batches. Files that share content are visited once each. */
export function eachSnapshotFile(snapshot: Snapshot, visit: (file: SnapshotFile, bytes: Buffer) => void): void {
  const byBlob = new Map<string, SnapshotFile[]>();
  for (const file of snapshot.files) {
    const list = byBlob.get(file.blob) ?? [];
    list.push(file);
    byBlob.set(file.blob, list);
  }
  const sized = [...byBlob].map(([blob, files]) => [blob, files[0].bytes] as const);
  eachBlob(snapshot.repoRoot, snapshotEnv(snapshot), sized, (id, bytes) => {
    for (const file of byBlob.get(id) ?? []) visit(file, bytes);
  });
}

/** One diff command names at most this many paths, in at most this many bytes. More paths take more commands. */
const DIFF_PATHS = 256;
const DIFF_PATH_BYTES = 32 * 1024;
const DIFF_FLAGS = Object.freeze(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"]);

/**
 * The same snapshot with its lists limited to the paths `keep` accepts, for a request about named paths. The tree is
 * the same one. So what the shorter lists no longer say is still remembered: which files the tree leaves out, so none
 * of them is taken for a file the person deleted, and which of the kept paths differ from the last commit.
 */
export function narrowSnapshot(snapshot: Snapshot, keep: (filePath: string) => boolean): Snapshot {
  const narrowed: Snapshot = Object.freeze({
    ...snapshot,
    files: Object.freeze(snapshot.files.filter((file) => keep(file.path))),
    excluded: Object.freeze(snapshot.excluded.filter((entry) => keep(entry.path))),
  });
  const env = snapshotEnvs.get(snapshot);
  const changes = snapshotChanges.get(snapshot);
  const absent = snapshotAbsent.get(snapshot);
  const held = snapshotHeld.get(snapshot);
  if (env) snapshotEnvs.set(narrowed, env);
  if (changes) snapshotChanges.set(narrowed, new Set([...changes].filter(keep)));
  if (absent) snapshotAbsent.set(narrowed, absent);
  if (held) snapshotHeld.set(narrowed, held);
  return narrowed;
}

/**
 * The paths a diff against the last commit may show: those that differ from it, without the files the tree leaves out
 * and without any name on the deny list. A file that usually holds credentials and was deleted or renamed is in the
 * last commit and not in the tree, and its old text must not come back as removed lines.
 *
 * git matches a path it is given against everything under a folder of that name as well. Where a folder of the last
 * commit is a file now, naming the file would show what the folder held. So a path is not named when anything held
 * back lies under it. Such a file is still sent as a file, and only its lines in the diff are missing.
 *
 * Null for a snapshot this module did not build or narrow. Only those know what their tree leaves out, and without
 * that every such file of the last commit would be shown as deleted, text and all.
 */
function diffPaths(snapshot: Snapshot): string[] | null {
  const changes = snapshotChanges.get(snapshot);
  const absent = snapshotAbsent.get(snapshot);
  const held = snapshotHeld.get(snapshot);
  if (!changes || !absent || !held) return null;
  const heldSet = new Set(held);
  const shown = new Set<string>();
  for (const changed of changes) if (!absent.has(changed) && !heldSet.has(changed) && !isDenyListed(changed)) shown.add(changed);
  if (shown.size === 0) return [];
  const notItsFolders = (heldBack: string): void => {
    for (let cut = heldBack.lastIndexOf("/"); cut > 0; cut = heldBack.lastIndexOf("/", cut - 1)) shown.delete(heldBack.slice(0, cut));
  };
  for (const heldBack of held) notItsFolders(heldBack);
  for (const heldBack of absent) notItsFolders(heldBack);
  return [...shown].sort();
}

/**
 * The diff of the snapshot against the last commit, asked for by path. It stops once it holds more than `maxBytes`:
 * the caller drops a diff that large whole. Paths in one command are compared with each other for renames.
 */
function rawDiffForPaths(snapshot: Snapshot, paths: readonly string[], maxBytes = Number.POSITIVE_INFINITY): Buffer {
  if (paths.length === 0) return Buffer.alloc(0);
  const env = snapshotEnv(snapshot);
  const parts: Buffer[] = [];
  let total = 0;
  for (let from = 0; from < paths.length && total <= maxBytes;) {
    let to = from;
    let bytes = 0;
    while (to < paths.length && to - from < DIFF_PATHS && (to === from || bytes + Buffer.byteLength(paths[to]) <= DIFF_PATH_BYTES)) {
      bytes += Buffer.byteLength(paths[to]);
      to++;
    }
    // A literal path from the top of the repository: no character in a file's name is read as a pattern.
    const part = git(snapshot.repoRoot, env, [
      ...DIFF_FLAGS, snapshot.baseCommit, snapshot.treeId, "--", ...paths.slice(from, to).map((changed) => `:(top,literal)${changed}`),
    ]);
    parts.push(part);
    total += part.length;
    from = to;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/**
 * Redacts full HEAD and snapshot blobs of changed files before diffing so `--unified=3` context can never slice
 * multiline secrets or PEM blocks, and drops `mostlyRedacted` files from the diff altogether. When no changed blob
 * requires redaction, falls back directly to the fast tree-to-tree diff path.
 */
function redactedDiff(snapshot: Snapshot, maxBytes = Number.POSITIVE_INFINITY): { readonly text: string; readonly redactions: number } | null {
  const allowed = diffPaths(snapshot);
  if (allowed === null || allowed.length === 0) return null;
  const env = snapshotEnv(snapshot);
  const allowedSet = new Set(allowed);
  const diffEntries: RawDiffEntry[] = [];
  for (let from = 0; from < allowed.length;) {
    let to = from;
    let bytes = 0;
    while (to < allowed.length && to - from < DIFF_PATHS && (to === from || bytes + Buffer.byteLength(allowed[to]) <= DIFF_PATH_BYTES)) {
      bytes += Buffer.byteLength(allowed[to]);
      to++;
    }
    const out = git(snapshot.repoRoot, env, [
      "diff-tree", "-r", "--raw", "--no-renames", "-z", snapshot.baseCommit, snapshot.treeId, "--",
      ...allowed.slice(from, to).map((changed) => `:(top,literal)${changed}`),
    ]);
    for (const entry of parseRawDiff(out)) {
      if (allowedSet.has(entry.path)) diffEntries.push(entry);
    }
    from = to;
  }
  if (diffEntries.length === 0) return null;

  const blobIds = new Set<string>();
  for (const entry of diffEntries) {
    if (!ALL_ZERO_SHA.test(entry.oldSha) && (entry.oldMode === "100644" || entry.oldMode === "100755")) blobIds.add(entry.oldSha);
    if (!ALL_ZERO_SHA.test(entry.newSha) && (entry.newMode === "100644" || entry.newMode === "100755")) blobIds.add(entry.newSha);
  }
  const sizes = blobSizes(snapshot.repoRoot, env, [...blobIds]);
  const toRead: (readonly [string, number])[] = [];
  const dropBlob = new Set<string>();
  for (const id of blobIds) {
    const sz = sizes.get(id) ?? 0;
    if (sz > MAX_FILE_BYTES) dropBlob.add(id);
    else toRead.push([id, sz]);
  }
  const redactedBlobs = new Map<string, { readonly count: number; readonly bytes: Buffer }>();
  eachBlob(snapshot.repoRoot, env, toRead, (id, bytes) => {
    if (isBinary(bytes)) { dropBlob.add(id); return; }
    const rep = redactForEgress(bytes.toString("utf8"));
    if (mostlyRedacted(rep)) { dropBlob.add(id); return; }
    if (rep.count > 0) redactedBlobs.set(id, { count: rep.count, bytes: Buffer.from(rep.text, "utf8") });
  });

  const kept: RawDiffEntry[] = [];
  let anyRedacted = false;
  let blobRedactionBudget = 0;
  for (const entry of diffEntries) {
    const oldPresent = !ALL_ZERO_SHA.test(entry.oldSha);
    const newPresent = !ALL_ZERO_SHA.test(entry.newSha);
    if ((oldPresent && dropBlob.has(entry.oldSha)) || (newPresent && dropBlob.has(entry.newSha))) continue;
    if ((oldPresent && entry.oldMode !== "100644" && entry.oldMode !== "100755") ||
        (newPresent && entry.newMode !== "100644" && entry.newMode !== "100755")) continue;
    kept.push(entry);
    const oldRed = oldPresent ? redactedBlobs.get(entry.oldSha) : undefined;
    const newRed = newPresent ? redactedBlobs.get(entry.newSha) : undefined;
    if (oldRed || newRed) {
      anyRedacted = true;
      blobRedactionBudget += (oldRed?.count ?? 0) + (newRed?.count ?? 0);
    }
  }
  if (kept.length === 0) return null;

  if (!anyRedacted) {
    const keptPaths = kept.map((entry) => entry.path).sort();
    const raw = rawDiffForPaths(snapshot, keptPaths, maxBytes);
    if (raw.length === 0 || raw.length > maxBytes) return null;
    const finalReport = redactForEgress(raw.toString("utf8"));
    return { text: finalReport.text, redactions: finalReport.count };
  }

  // At least one changed blob had secrets redacted: diff the pre-redacted trees in a temporary object directory.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-diff-"));
  try {
    const scratchObj = path.join(scratch, "objects");
    for (const dir of [scratchObj, path.join(scratchObj, "info"), path.join(scratchObj, "pack")]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const scratchWrite = writeEnvFor(scratchObj);
    const remapped = new Map<string, string>();
    for (const [origId, red] of redactedBlobs) {
      const needed = kept.some((entry) => entry.oldSha === origId || entry.newSha === origId);
      if (!needed) continue;
      remapped.set(origId, line(git(snapshot.repoRoot, scratchWrite, ["hash-object", "-w", "--stdin"], red.bytes)));
    }
    const buildTree = (indexName: string, side: "old" | "new"): string => {
      const idx = path.join(scratch, indexName);
      const idxEnv = writeEnvFor(scratchObj, { GIT_INDEX_FILE: idx });
      const rows: Buffer[] = [];
      for (const entry of kept) {
        const mode = side === "old" ? entry.oldMode : entry.newMode;
        const origSha = side === "old" ? entry.oldSha : entry.newSha;
        if (ALL_ZERO_SHA.test(origSha)) continue;
        const sha = remapped.get(origSha) ?? origSha;
        rows.push(Buffer.from(`${mode} ${sha}\t${entry.path}\0`, "utf8"));
      }
      if (rows.length > 0) git(snapshot.repoRoot, idxEnv, ["update-index", "-z", "--index-info"], Buffer.concat(rows));
      return line(git(snapshot.repoRoot, idxEnv, ["write-tree", "--missing-ok"]));
    };
    const oldTree = buildTree("old.index", "old");
    const newTree = buildTree("new.index", "new");
    const repoAlt = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const alt = repoAlt ? `${alternateEntry(snapshot.objectDir)}${path.delimiter}${repoAlt}` : alternateEntry(snapshot.objectDir);
    const diffEnv = gitEnv({ GIT_OBJECT_DIRECTORY: scratchObj, GIT_ALTERNATE_OBJECT_DIRECTORIES: alt });
    const diffBuf = git(snapshot.repoRoot, diffEnv, [...DIFF_FLAGS, oldTree, newTree]);
    if (diffBuf.length === 0 || diffBuf.length > maxBytes) return null;
    const finalReport = redactForEgress(diffBuf.toString("utf8"));
    const markersInDiff = finalReport.text.split(REDACTED).length - 1;
    const preRedactions = Math.min(blobRedactionBudget, markersInDiff);
    return { text: finalReport.text, redactions: preRedactions + finalReport.count };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Redacted unified diff of the snapshot against its base commit, limited to included files. Null when identical, and
 * for a snapshot that was not built or narrowed here.
 */
export function snapshotDiff(snapshot: Snapshot): string | null {
  return redactedDiff(snapshot)?.text ?? null;
}

// ---- Materializing ---------------------------------------------------------------------------------------------

/** Write the snapshot's files into an empty directory, preserving modes. Used later to seed a private working copy. */
export function materializeSnapshot(snapshot: Snapshot, destDir: string): void {
  const stat = fs.lstatSync(destDir);
  if (!stat.isDirectory()) throw new Error("The destination must be an existing directory, not a link or a file.");
  if (fs.readdirSync(destDir).length > 0) throw new Error("The destination directory must be empty.");
  const root = fs.realpathSync(destDir);
  const targets = new Map<string, { target: string; mode: number }[]>();
  for (const file of snapshot.files) {
    const parts = file.path.split("/");
    if (path.isAbsolute(file.path) || file.path.includes("\0") || parts.some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`Refusing to write ${JSON.stringify(file.path)}: it would leave the destination.`);
    }
    const target = path.join(root, ...parts);
    if (!isInside(root, target) || target === root) throw new Error(`Refusing to write ${JSON.stringify(file.path)}: it would leave the destination.`);
    const list = targets.get(file.blob) ?? [];
    list.push({ target, mode: file.mode === "100755" ? 0o755 : 0o644 });
    targets.set(file.blob, list);
  }
  const made = new Set<string>([root]);
  const ensureDirectory = (dir: string): void => {
    if (made.has(dir)) return;
    ensureDirectory(path.dirname(dir));
    try { fs.mkdirSync(dir, { mode: 0o755 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // The directory was empty when we started, so anything that is not a plain directory here was put in our way.
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Refusing to write through ${dir}: it is not a directory.`);
    made.add(dir);
  };
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const sized = [...new Map(snapshot.files.map((file) => [file.blob, file.bytes] as const))];
  eachBlob(snapshot.repoRoot, snapshotEnv(snapshot), sized, (id, bytes) => {
    for (const { target, mode } of targets.get(id) ?? []) {
      ensureDirectory(path.dirname(target));
      const fd = fs.openSync(target, flags, mode);
      try {
        fs.writeSync(fd, bytes);
        fs.fchmodSync(fd, mode);
      } finally {
        fs.closeSync(fd);
      }
    }
  });
}

// ---- Selecting for a size budget -------------------------------------------------------------------------------

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const endLine = (text: string): string => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
const diffSection = (diff: string): string => `${DIFF_HEADING}\n${endLine(diff)}`;
const fileSection = (filePath: string, text: string): string => `=== ${filePath} ===\n${endLine(text)}`;

/** The text block sent to the model: the diff section when present, then each included file under a header line. */
export function renderSelection(selection: Selection): string {
  const sections: string[] = [];
  if (selection.diff !== null) sections.push(diffSection(selection.diff));
  if (selection.included.length > 0) {
    sections.push(`${FILES_HEADING}\n${selection.included.map((file) => fileSection(file.path, file.text)).join("")}`);
  }
  return sections.join("\n");
}

const NAME_CHAR = /[A-Za-z0-9_-]/;

/** True when `needle` appears in the prompt as a whole name, not as part of a longer one. */
function mentioned(prompt: string, needle: string): boolean {
  for (let at = prompt.indexOf(needle); at !== -1; at = prompt.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : prompt[at - 1];
    const after = prompt[at + needle.length] ?? "";
    if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) return true;
  }
  return false;
}

function promptWords(prompt: string): Set<string> {
  const words = new Set<string>();
  for (const word of prompt.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    words.add(word);
    if (words.size >= 256) break;
  }
  return words;
}

/** Distinct prompt words found in the path or in the text. */
function wordScore(words: ReadonlySet<string>, filePath: string, inText: ReadonlySet<string> | undefined): number {
  const lowerPath = filePath.toLowerCase();
  let score = inText ? inText.size : 0;
  for (const word of words) if (!inText?.has(word) && lowerPath.includes(word)) score++;
  return score;
}

interface Ranked { readonly file: SnapshotFile; readonly tier: number; readonly score: number }

/** After this many files in a row did not fit in the allowance for unasked files, the rest are left out unread. */
const CONTEXT_MISSES = 8;

/**
 * What one request carries, in order: the diff, files named in the prompt, changed files, then the rest by how many
 * prompt words they hold. Everything is limited by `limitBytes`. Files nobody named or changed are also limited by
 * `contextBytes`, so a small change in a large repository does not send the whole budget every time.
 */
export function selectForBudget(snapshot: Snapshot, prompt: string, limitBytes: number, contextBytes = Number.POSITIVE_INFINITY): Selection {
  const limit = Number.isFinite(limitBytes) ? Math.max(0, Math.floor(limitBytes)) : 0;
  const contextLimit = Number.isNaN(contextBytes) ? 0 : Math.max(0, Math.floor(contextBytes));
  const env = snapshotEnv(snapshot);
  const leftOut: { path: string; reason: LeftOutReason }[] = snapshot.excluded.map((entry) => ({ path: entry.path, reason: entry.reason }));
  let used = 0;
  let redactions = 0;

  // The diff goes first and whole. One that cannot fit is dropped, never cut. A raw diff several times the budget
  // is dropped without scanning it: redaction would have to remove most of it for it to fit.
  let diff: string | null = null;
  const largest = limit * 4 + 1024 * 1024;
  const diffResult = redactedDiff(snapshot, largest);
  if (diffResult && utf8Bytes(diffSection(diffResult.text)) <= limit) {
    diff = diffResult.text;
    used = utf8Bytes(diffSection(diff));
    redactions += diffResult.redactions;
  }

  // Which files changed since the last commit. The snapshot found that out when it was built. One that was put
  // together from another (its files narrowed to some paths) asks git.
  const changed: ReadonlySet<string> = snapshotChanges.get(snapshot) ??
    new Set(nulList(git(snapshot.repoRoot, env, ["diff", "--name-only", "--no-renames", "-z", snapshot.baseCommit, snapshot.treeId]))
      .map((raw) => raw.toString("utf8")));
  const lowerPrompt = prompt.toLowerCase();
  const words = promptWords(prompt);
  const scores = new Map<string, number>();
  // What was read while the snapshot was worked out is used here and not read again.
  const read = snapshotContent.get(snapshot) ?? new Map<string, Buffer>();
  snapshotContent.delete(snapshot);
  if (words.size > 0) {
    // Contents are searched for prompt words up to a fixed total, smallest files first. Past that, a file is ranked
    // by its path alone.
    const sized: (readonly [string, number])[] = [];
    let total = 0;
    for (const pair of [...new Map(snapshot.files.map((file) => [file.blob, file.bytes] as const))].sort((a, b) => a[1] - b[1])) {
      if (total + pair[1] > SCORE_BYTES) break;
      total += pair[1];
      sized.push(pair);
    }
    const inText = new Map<string, Set<string>>();
    const matcher = wordMatcher(words);
    // In a repository small enough, what is read here to rank the files is kept, so a file that is sent is read once.
    const keep = total <= KEEP_READ_BYTES;
    const unread: (readonly [string, number])[] = [];
    for (const pair of sized) {
      const had = read.get(pair[0]);
      if (had) inText.set(pair[0], wordsInBytes(matcher, had));
      else unread.push(pair);
    }
    eachBlob(snapshot.repoRoot, env, unread, (id, bytes) => {
      inText.set(id, wordsInBytes(matcher, bytes));
      if (keep) read.set(id, bytes);
    });
    for (const file of snapshot.files) scores.set(file.path, wordScore(words, file.path, inText.get(file.blob)));
  }
  const ranked: Ranked[] = snapshot.files.map((file) => {
    const lowerPath = file.path.toLowerCase();
    const base = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
    const named = mentioned(lowerPrompt, lowerPath) ? 0
      : (base.includes(".") || base.length >= 5) && mentioned(lowerPrompt, base) ? 1 : -1;
    return { file, tier: named >= 0 ? named : changed.has(file.path) ? 2 : 3, score: scores.get(file.path) ?? 0 };
  });
  ranked.sort((a, b) => a.tier - b.tier || b.score - a.score || a.file.bytes - b.file.bytes || byPath(a.file, b.file));

  const included: { path: string; text: string; redactions: number }[] = [];
  let contextUsed = 0;
  let contextMisses = 0;
  const unasked = (entry: Ranked): boolean => entry.tier === 3;
  const missedContext = (file: SnapshotFile): void => { leftOut.push({ path: file.path, reason: "not_selected" }); contextMisses++; };
  // A file that is not mostly redacted keeps at least a sixth of its bytes, so one more than six times the space
  // left cannot fit and is not read.
  const cannotFit = (entry: Ranked): LeftOutReason | null => {
    if (entry.file.bytes > 6 * (limit - used)) return "over_budget";
    if (unasked(entry) && (contextMisses >= CONTEXT_MISSES || entry.file.bytes > 6 * (contextLimit - contextUsed))) return "not_selected";
    return null;
  };
  const leaveOut = (entry: Ranked, reason: LeftOutReason): void => {
    if (reason === "not_selected") missedContext(entry.file);
    else leftOut.push({ path: entry.file.path, reason });
  };
  const consider = (entry: Ranked, bytes: Buffer): void => {
    const { file } = entry;
    const report = redactForEgress(bytes.toString("utf8"));
    if (mostlyRedacted(report)) { leftOut.push({ path: file.path, reason: "mostly_redacted" }); return; }
    const heading = included.length === 0 ? utf8Bytes(`${FILES_HEADING}\n`) + (diff === null ? 0 : 1) : 0;
    // The file's name is sent too, so it is redacted like the text: a name that holds a token or an address loses that part.
    const shown = redactForEgress(file.path);
    const cost = heading + utf8Bytes(fileSection(shown.text, report.text));
    if (used + cost > limit) { leftOut.push({ path: file.path, reason: "over_budget" }); return; }
    if (unasked(entry)) {
      if (contextUsed + cost > contextLimit) { missedContext(file); return; }
      contextUsed += cost;
      contextMisses = 0;
    }
    included.push({ path: shown.text, text: report.text, redactions: report.count + shown.count });
    used += cost;
    redactions += report.count + shown.count;
  };
  // Files are read in small batches, in rank order. A batch of unasked files is no larger than about twice the room
  // left for them, so a large repository is not read to fill a small allowance.
  let next = 0;
  while (next < ranked.length) {
    const batch: Ranked[] = [];
    let batchBytes = 0;
    let unaskedBytes = 0;
    while (next < ranked.length && batch.length < 64 && batchBytes < 4 * 1024 * 1024) {
      const entry = ranked[next];
      const reason = cannotFit(entry);
      if (reason === null && unasked(entry) && batch.length > 0 && unaskedBytes + entry.file.bytes > 2 * (contextLimit - contextUsed) + 64 * 1024) break;
      next++;
      if (reason !== null) { leaveOut(entry, reason); continue; }
      batch.push(entry);
      batchBytes += entry.file.bytes;
      if (unasked(entry)) unaskedBytes += entry.file.bytes;
    }
    if (batch.length === 0) continue;
    const contents = new Map<string, Buffer>();
    const unread: (readonly [string, number])[] = [];
    for (const [id, bytes] of new Map(batch.map((entry) => [entry.file.blob, entry.file.bytes] as const))) {
      const had = read.get(id);
      if (had) contents.set(id, had);
      else unread.push([id, bytes]);
    }
    eachBlob(snapshot.repoRoot, env, unread, (id, bytes) => { contents.set(id, Buffer.from(bytes)); });
    for (const entry of batch) {
      const reason = cannotFit(entry);
      if (reason !== null) leaveOut(entry, reason);
      else consider(entry, contents.get(entry.file.blob) ?? Buffer.alloc(0));
    }
  }

  const selection = { included: Object.freeze(included), diff, leftOut: Object.freeze(leftOut.sort(byPath)), redactions, bytes: 0 };
  selection.bytes = utf8Bytes(renderSelection(selection));
  return Object.freeze(selection);
}
