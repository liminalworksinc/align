// Pre-redacted unified diff generation between a snapshot and its base commit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REDACTED, mostlyRedacted, redactForEgress } from "../redact.ts";
import type { RedactionReport, Snapshot } from "../types.ts";
import {
  ALL_ZERO_SHA, KEEP_READ_BYTES, MAX_FILE_BYTES, alternateEntry, blobSizes, eachBlob, git, gitEnv, isBinary,
  isDenyListed, line, parseRawDiff, snapshotAbsent, snapshotChanges, snapshotEnv, snapshotHeld, writeEnvFor,
  type RawDiffEntry,
} from "./git.ts";

/** One diff command names at most this many paths, in at most this many bytes. More paths take more commands. */
const DIFF_PATHS = 256;
const DIFF_PATH_BYTES = 32 * 1024;
const DIFF_FLAGS = Object.freeze(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"]);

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

export interface RedactedDiffOptions {
  readonly maxBytes?: number;
  readonly maxJudgeBytes?: number;
  readonly read?: Map<string, Buffer>;
  readonly reports?: Map<string, RedactionReport>;
  readonly secretHeavy?: Set<string>;
}

/**
 * Redacts full HEAD and snapshot blobs of changed files before diffing so `--unified=3` context can never slice
 * multiline secrets or PEM blocks, and drops `mostlyRedacted` files from the diff altogether. When no changed blob
 * requires redaction, falls back directly to the fast tree-to-tree diff path.
 */
export function redactedDiff(snapshot: Snapshot, options: RedactedDiffOptions = {}): { readonly text: string; readonly redactions: number } | null {
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const maxJudgeBytes = options.maxJudgeBytes ?? Number.POSITIVE_INFINITY;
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
  const primaryBlobIds = new Set<string>();
  for (const entry of diffEntries) {
    const oldPresent = !ALL_ZERO_SHA.test(entry.oldSha) && (entry.oldMode === "100644" || entry.oldMode === "100755");
    const newPresent = !ALL_ZERO_SHA.test(entry.newSha) && (entry.newMode === "100644" || entry.newMode === "100755");
    if (oldPresent) blobIds.add(entry.oldSha);
    if (newPresent) {
      blobIds.add(entry.newSha);
      primaryBlobIds.add(entry.newSha);
    } else if (oldPresent) {
      primaryBlobIds.add(entry.oldSha);
    }
  }
  const sizes = blobSizes(snapshot.repoRoot, env, [...blobIds]);
  let primaryBytes = 0;
  for (const id of primaryBlobIds) {
    const sz = sizes.get(id) ?? 0;
    if (sz <= MAX_FILE_BYTES) primaryBytes += sz;
  }
  const toRead: (readonly [string, number])[] = [];
  const dropBlob = new Set<string>();
  let totalReadBytes = 0;
  for (const id of blobIds) {
    const sz = sizes.get(id) ?? 0;
    if (sz > MAX_FILE_BYTES) dropBlob.add(id);
    else {
      totalReadBytes += sz;
      toRead.push([id, sz]);
    }
  }
  // Only so much changed-file text is judged for secrets. Past that, drop the diff whole rather than send it unjudged.
  if (primaryBytes > maxJudgeBytes || totalReadBytes > maxJudgeBytes * 2) return null;

  const redactedBlobs = new Map<string, { readonly count: number; readonly bytes: Buffer }>();
  const mostlyRedactedBlobs = new Set<string>();
  let reportBytes = 0;
  const judge = (id: string, bytes: Buffer): void => {
    if (isBinary(bytes)) { dropBlob.add(id); return; }
    const rep = redactForEgress(bytes.toString("utf8"));
    if (options.reports && reportBytes + bytes.length <= KEEP_READ_BYTES) {
      options.reports.set(id, rep);
      reportBytes += bytes.length;
      if (options.read && !options.read.has(id)) options.read.set(id, Buffer.from(bytes));
    }
    if (mostlyRedacted(rep)) {
      dropBlob.add(id);
      mostlyRedactedBlobs.add(id);
      return;
    }
    if (rep.count > 0) redactedBlobs.set(id, { count: rep.count, bytes: Buffer.from(rep.text, "utf8") });
  };
  const unread: (readonly [string, number])[] = [];
  for (const pair of toRead) {
    const had = options.read?.get(pair[0]);
    if (had) judge(pair[0], had);
    else unread.push(pair);
  }
  eachBlob(snapshot.repoRoot, env, unread, (id, bytes) => { judge(id, bytes); });
  if (options.secretHeavy) {
    for (const file of snapshot.files) if (mostlyRedactedBlobs.has(file.blob)) options.secretHeavy.add(file.path);
  }

  const preliminaryKept: RawDiffEntry[] = [];
  const droppedPaths = new Set<string>();
  for (const entry of diffEntries) {
    const oldPresent = !ALL_ZERO_SHA.test(entry.oldSha);
    const newPresent = !ALL_ZERO_SHA.test(entry.newSha);
    if ((oldPresent && dropBlob.has(entry.oldSha)) || (newPresent && dropBlob.has(entry.newSha))) {
      droppedPaths.add(entry.path);
      continue;
    }
    if ((oldPresent && entry.oldMode !== "100644" && entry.oldMode !== "100755") ||
        (newPresent && entry.newMode !== "100644" && entry.newMode !== "100755")) {
      droppedPaths.add(entry.path);
      continue;
    }
    preliminaryKept.push(entry);
  }
  // A path that was a file and became a folder holding a dropped file (or vice versa) must not be named in a
  // tree-to-tree diff, because git matches a pathspec against everything under a folder of the same name.
  const blockedFolders = new Set<string>();
  for (const heldBack of droppedPaths) {
    for (let cut = heldBack.lastIndexOf("/"); cut > 0; cut = heldBack.lastIndexOf("/", cut - 1)) {
      blockedFolders.add(heldBack.slice(0, cut));
    }
  }
  const kept = blockedFolders.size === 0 ? preliminaryKept : preliminaryKept.filter((entry) => !blockedFolders.has(entry.path));
  if (kept.length === 0) return null;

  let anyRedacted = false;
  let blobRedactionBudget = 0;
  for (const entry of kept) {
    const oldPresent = !ALL_ZERO_SHA.test(entry.oldSha);
    const newPresent = !ALL_ZERO_SHA.test(entry.newSha);
    const oldRed = oldPresent ? redactedBlobs.get(entry.oldSha) : undefined;
    const newRed = newPresent ? redactedBlobs.get(entry.newSha) : undefined;
    if (oldRed || newRed) {
      anyRedacted = true;
      blobRedactionBudget += (oldRed?.count ?? 0) + (newRed?.count ?? 0);
    }
  }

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
