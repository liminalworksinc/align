// The exact working state of a checkout as an immutable git tree, built without touching the person's index, working
// tree, HEAD, refs or object store. A temporary index holds the state and a private object directory holds every new
// blob and tree. The repository's own objects are only read, as an alternate, and never by a command that writes
// objects: git marks an object it is asked to write again by updating that file's time, wherever the object lives.
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import type { ExclusionReason, Snapshot, SnapshotFile } from "./types.ts";
import {
  ALL_ZERO_SHA, KEEP_READ_BYTES, MAX_FILE_BYTES, blobSizes, byPath, copyStagedBlobs, disableFilterFlags, eachBlob,
  forgetLateArrivals, git, identify, isBinary, isDenyListed, isInside, keptName, knownContent, line, nulJoin, nulList,
  objectEnvFor, parseIndex, parseRawDiff, readKept, seedIndex, seedTrees, snapshotAbsent, snapshotChanges,
  snapshotContent, snapshotCounts, snapshotEnvs, snapshotHeld, writeEnvFor, writeKept,
  type ContentReason, type IndexEntry, type RawDiffEntry,
} from "./snapshot/git.ts";

export {
  MAX_FILE_BYTES, eachSnapshotFile, isBinary, isDenyListed, materializeSnapshot, narrowSnapshot, pruneSnapshotCache,
  readSnapshotFile, repoIdentity, setGitTimeoutForTests, snapshotCounts,
} from "./snapshot/git.ts";
export { snapshotDiff } from "./snapshot/diff.ts";
export { renderSelection, selectForBudget } from "./snapshot/budget.ts";

export interface SnapshotOptions {
  readonly cacheDir: string;
  readonly paths?: readonly string[];
  /** The caller goes on to selectForBudget, so what is read to work the snapshot out is held for it. */
  readonly forSelection?: boolean;
  /** Take the files as the last commit has them, and nothing that is not committed. */
  readonly committed?: boolean;
}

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
    if (options.committed) git(top, env, ["read-tree", baseCommit]);
    const stale = options.committed ? [] : seedIndex(top, layout, env, indexFile, limited, filterFlags);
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
    // Files over the size limit are left out before `git add`, so a large file is never copied into the cache: the
    // cache keeps every version it is given until the repository goes unused. The outcome is the same as excluding
    // it afterwards.
    const tooLarge = (raw: Buffer): boolean => {
      if (!isUtf8(raw)) return false;
      try {
        const stat = fs.lstatSync(path.join(top, raw.toString("utf8")));
        return stat.isFile() && stat.size > MAX_FILE_BYTES;
      } catch { return false; }
    };
    // A tracked one also loses the entry the index has for it, or the older version staged there would be taken.
    const dropped: Buffer[] = [];
    for (const raw of stale) {
      if (guarded(raw)) {
        if (present(raw)) skip(raw);
      } else if (tooLarge(raw)) {
        skip(raw);
        dropped.push(raw);
        excluded.set(raw.toString("utf8"), "too_large");
      }
    }
    if (dropped.length > 0) git(top, write, [...filterFlags, "update-index", "--force-remove", "-z", "--stdin"], nulJoin(dropped));
    const untracked = options.committed ? [] : nulList(git(top, env, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...paths]));
    for (const raw of untracked) {
      if (raw[raw.length - 1] === 47) continue;
      const relative = raw.toString("utf8");
      if (isDenyListed(relative)) {
        skip(raw);
        excluded.set(relative, "deny_list");
      } else if (tooLarge(raw)) {
        skip(raw);
        excluded.set(relative, "too_large");
      }
    }
    if (!options.committed) git(top, write, [...filterFlags, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], nulJoin([...pathspecs, ...skipped]));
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
    forgetLateArrivals(objectDir, listing, [...differing].filter(isDenyListed));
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
