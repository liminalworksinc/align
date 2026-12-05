// Landing a checked change. Clean changes are written into the working tree with an undo entry. Anything else becomes
// a branch built with git plumbing and a temporary index. Neither path stages, commits on the current branch, moves
// HEAD or touches a file the change did not name.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { V3Db } from "./store.ts";
import { V3Refusal } from "./types.ts";

export interface FileChange {
  /** Repository-relative path with forward slashes. */
  readonly path: string;
  /** Content the snapshot held, or null when the change creates the file. */
  readonly before: Buffer | null;
  /** New content, or null when the change deletes the file. */
  readonly after: Buffer | null;
  /** Executable bit of the new file. */
  readonly exec: boolean;
}

export const UNDO_KEEP_MS = 7 * 24 * 60 * 60_000;
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** True for a path that is safe to join onto the repository root: relative, normalized and never inside `.git`. */
export function safeRepoPath(rel: string): boolean {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024 || rel.includes("\0") || rel.includes("\\")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split("/");
  // The comparison ignores case because the default macOS filesystem does.
  return parts.every(p => p !== "" && p !== "." && p !== ".." && p.toLowerCase() !== ".git");
}

type PathKind = { kind: "absent" } | { kind: "file"; size: number; mode: number } | { kind: "blocked" };
type DiskState = { kind: "absent" } | { kind: "file"; bytes: Buffer; mode: number } | { kind: "blocked" };

/** Stat-only check of a path and every ancestor below repoRoot. Never reads file bytes. */
function pathKind(repoRoot: string, rel: string): PathKind {
  const parts = rel.split("/");
  let dir = repoRoot;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return { kind: "absent" };
    if (!stat.isDirectory()) return { kind: "blocked" };
  }
  const full = path.join(dir, parts.at(-1)!);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return { kind: "absent" };
  if (!stat.isFile()) return { kind: "blocked" };
  return { kind: "file", size: stat.size, mode: stat.mode & 0o777 };
}

/** What is at a path right now. A symlink or non-directory anywhere on the way is "blocked": nothing is written through it. */
function diskState(repoRoot: string, rel: string): DiskState {
  const info = pathKind(repoRoot, rel);
  if (info.kind !== "file") return info;
  const full = path.join(repoRoot, ...rel.split("/"));
  return { kind: "file", bytes: fs.readFileSync(full), mode: info.mode };
}

/** True when a path is unsafe, or reaches its file through a symlink or something that is not a regular file. */
export function pathBlocked(repoRoot: string, rel: string): boolean {
  return !safeRepoPath(rel) || pathKind(repoRoot, rel).kind === "blocked";
}

/** Checks whether disk content matches `want`, short-circuiting on size mismatch without reading huge files. */
function matchesPath(repoRoot: string, rel: string, want: Buffer | null): { matched: boolean; mode: number | null } {
  if (!safeRepoPath(rel)) return { matched: false, mode: null };
  const info = pathKind(repoRoot, rel);
  if (want === null) return { matched: info.kind === "absent", mode: null };
  if (info.kind !== "file") return { matched: false, mode: null };
  if (info.size !== want.byteLength) return { matched: false, mode: info.mode };
  const full = path.join(repoRoot, ...rel.split("/"));
  return { matched: fs.readFileSync(full).equals(want), mode: info.mode };
}

/** Paths whose current content differs from what the snapshot held. An empty list means the change applies cleanly. */
export function conflictsWithWorkingTree(repoRoot: string, changes: readonly FileChange[]): string[] {
  return changes.filter(c => !matchesPath(repoRoot, c.path, c.before).matched).map(c => c.path);
}

/** An existing file keeps its permission bits; only the executable bits follow the change. */
function modeFor(mode: number | null, exec: boolean): number {
  if (mode === null) return exec ? 0o755 : 0o644;
  const base = mode & ~0o111;
  return exec ? base | ((base & 0o444) >> 2) : base;
}

function writeAtomic(full: string, bytes: Buffer, mode: number, exclusive = false): void {
  const tmp = path.join(path.dirname(full), `.${path.basename(full)}.align-${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx", mode });
    fs.chmodSync(tmp, mode);
    if (exclusive) {
      fs.linkSync(tmp, full);
      fs.unlinkSync(tmp);
    } else {
      fs.renameSync(tmp, full);
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function put(
  repoRoot: string, rel: string, bytes: Buffer | null, mode: number,
  options?: { createdDirs?: string[]; exclusive?: boolean },
): void {
  if (!safeRepoPath(rel)) throw new Error(`${rel} is not a safe repository path`);
  const parts = rel.split("/");
  // Walk top-down from repoRoot so a symlink at any ancestor (even above existing subdirectories) is caught.
  let dir = repoRoot;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      if (bytes === null) return;
      fs.mkdirSync(dir);
      options?.createdDirs?.push(path.relative(repoRoot, dir));
    } else if (!stat.isDirectory()) {
      throw new Error(`${path.relative(repoRoot, dir)} is not a folder`);
    }
  }
  const full = path.join(dir, parts.at(-1)!);
  if (bytes === null) {
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
    fs.unlinkSync(full);
    return;
  }
  const existing = fs.lstatSync(full, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`${rel} is not a regular file`);
  writeAtomic(full, bytes, mode, options?.exclusive === true);
}

interface UndoFile { path: string; before: string | null; after: string | null; beforeMode: number | null; index: number }
interface UndoRecord { files: UndoFile[]; createdDirs: string[] }

export interface ApplyResult { readonly undoId: string; readonly files: readonly string[] }

/**
 * Writes the change into the working tree. The caller has already confirmed there are no conflicts; this checks
 * again, file by file, immediately before writing. Either every file is written or none is.
 */
export function applyToWorkingTree(db: V3Db, home: string, input: {
  repoRoot: string; conversationId: string; changes: readonly FileChange[]; now: number;
}): ApplyResult {
  const { repoRoot, changes } = input;
  const checked = changes.map(c => matchesPath(repoRoot, c.path, c.before));
  const moved = changes.filter((_, i) => !checked[i]!.matched).map(c => c.path);
  if (moved.length) throw new V3Refusal("apply_failed", `These files changed while the request was running: ${moved.join(", ")}.`, "Ask again.");

  const undoId = `u_${randomBytes(12).toString("hex")}`;
  const dir = path.join(home, "undo", undoId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record: UndoRecord = { files: [], createdDirs: [] };
  changes.forEach((c, index) => {
    const mode = checked[index]!.mode;
    if (c.before) fs.writeFileSync(path.join(dir, `${index}.before`), c.before, { mode: 0o600 });
    record.files.push({
      path: c.path, index, before: c.before ? sha256(c.before) : null, after: c.after ? sha256(c.after) : null,
      beforeMode: mode,
    });
  });
  // The undo entry exists before the first write, so an interrupted apply can still be reversed.
  const insert = db.prepare(`INSERT INTO v3_undo (id, repo_root, conversation_id, created_at, files, reverse_blob, state) VALUES (?,?,?,?,?,?, 'applied')`);
  insert.run(undoId, repoRoot, input.conversationId, input.now, JSON.stringify(record), undoId);

  const written: number[] = [];
  let movedNow: string | null = null;
  try {
    changes.forEach((c, index) => {
      // Looked at again in the same instant it is replaced: a file saved since the first check is never overwritten,
      // and neither is anything reached through a link that appeared since.
      if (!matchesPath(repoRoot, c.path, c.before).matched) { movedNow = c.path; throw new Error("it changed"); }
      put(repoRoot, c.path, c.after, modeFor(checked[index]!.mode, c.exec), {
        createdDirs: record.createdDirs,
        exclusive: c.before === null,
      });
      written.push(index);
    });
  } catch (err) {
    const rollbackFailed: string[] = [];
    const unrestored: UndoFile[] = [];
    const restoredIndices = new Set<number>();
    for (const index of [...written].reverse()) {
      const c = changes[index]!;
      const beforeMode = checked[index]!.mode ?? 0o644;
      try {
        if (matchesPath(repoRoot, c.path, c.after).matched) {
          put(repoRoot, c.path, c.before, beforeMode, { exclusive: c.after === null });
          restoredIndices.add(index);
        } else if (matchesPath(repoRoot, c.path, c.before).matched) {
          restoredIndices.add(index);
        } else {
          rollbackFailed.push(c.path);
          unrestored.push(record.files[index]!);
        }
      } catch {
        rollbackFailed.push(c.path);
        unrestored.push(record.files[index]!);
      }
    }
    const remainingDirs: string[] = [];
    for (const rel of [...record.createdDirs].reverse()) {
      try { fs.rmdirSync(path.join(repoRoot, rel)); } catch {
        if (fs.lstatSync(path.join(repoRoot, rel), { throwIfNoEntry: false })) remainingDirs.unshift(rel);
      }
    }
    if (rollbackFailed.length === 0) {
      db.prepare("UPDATE v3_undo SET state = 'undone' WHERE id = ?").run(undoId);
      fs.rmSync(dir, { recursive: true, force: true });
      if (movedNow !== null) throw new V3Refusal("apply_failed", `This file changed while the change was being written: ${movedNow}. Your files were left as they were.`, "Ask again.");
      throw new V3Refusal("apply_failed", `The change could not be written (${(err as Error).message}). Your files were left as they were.`, "Check file permissions, then ask again.");
    }
    // Some written files could not be rolled back cleanly: keep the undo entry applied and preserve their backups.
    const keepIndices = new Set(unrestored.map(f => f.index));
    for (const file of record.files) {
      if (!keepIndices.has(file.index)) fs.rmSync(path.join(dir, `${file.index}.before`), { force: true });
    }
    const partial: UndoRecord = { files: unrestored, createdDirs: remainingDirs };
    db.prepare("UPDATE v3_undo SET files = ? WHERE id = ?").run(JSON.stringify(partial), undoId);
    const cause = movedNow !== null ? `${movedNow} changed while writing` : (err as Error).message;
    throw new V3Refusal("apply_failed",
      `The change could not be written (${cause}), and these files could not be restored automatically: ${rollbackFailed.join(", ")}.`,
      "Check those files or run align_undo once they are writable.");
  }
  db.prepare("UPDATE v3_undo SET files = ? WHERE id = ?").run(JSON.stringify(record), undoId);
  return { undoId, files: changes.map(c => c.path) };
}

export interface UndoResult {
  readonly restored: readonly string[];
  readonly not_restored: readonly { readonly path: string; readonly reason: string }[];
}

/** Reverses the most recent apply in this repository. A file is restored only while it still holds what Align wrote. */
export function undoLast(db: V3Db, home: string, repoRoot: string, now: number): UndoResult {
  expireUndo(db, home, now);
  const row = db.prepare(`SELECT id, files, state FROM v3_undo WHERE repo_root = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(repoRoot) as
    { id: string; files: string; state: string } | undefined;
  if (!row || row.state !== "applied") {
    throw new V3Refusal("nothing_to_undo", "There is no applied change to undo in this repository.", "Nothing was changed.");
  }
  const record = JSON.parse(row.files) as UndoRecord;
  const dir = path.join(home, "undo", row.id);
  const restored: string[] = [];
  const notRestored: { path: string; reason: string }[] = [];
  const remainingFiles: UndoFile[] = [];
  for (const file of record.files) {
    const state = safeRepoPath(file.path) ? diskState(repoRoot, file.path) : { kind: "blocked" } as DiskState;
    const current = state.kind === "file" ? sha256(state.bytes) : state.kind === "absent" ? null : "blocked";
    const modeMatches = file.before === null
      ? state.kind === "absent"
      : state.kind === "file" && (file.beforeMode === null || state.mode === file.beforeMode);
    if (current === file.before && modeMatches) {
      restored.push(file.path);
      fs.rmSync(path.join(dir, `${file.index}.before`), { force: true });
      continue;
    }
    if (current !== file.after) {
      notRestored.push({ path: file.path, reason: current === "blocked" ? "the path is no longer a regular file" : "it was edited after Align wrote it" });
      remainingFiles.push(file);
      continue;
    }
    try {
      const before = file.before === null ? null : fs.readFileSync(path.join(dir, `${file.index}.before`));
      if (before && sha256(before) !== file.before) throw new Error("the saved copy is damaged");
      // Re-verify right before writing so a concurrent edit or symlink swap is never overwritten.
      const recheck = safeRepoPath(file.path) ? diskState(repoRoot, file.path) : { kind: "blocked" } as DiskState;
      const recheckHash = recheck.kind === "file" ? sha256(recheck.bytes) : recheck.kind === "absent" ? null : "blocked";
      if (recheckHash !== file.after) {
        notRestored.push({ path: file.path, reason: recheckHash === "blocked" ? "the path is no longer a regular file" : "it was edited after Align wrote it" });
        remainingFiles.push(file);
        continue;
      }
      put(repoRoot, file.path, before, file.beforeMode ?? 0o644, { exclusive: file.after === null });
      restored.push(file.path);
      fs.rmSync(path.join(dir, `${file.index}.before`), { force: true });
    } catch (err) {
      notRestored.push({ path: file.path, reason: (err as Error).message });
      remainingFiles.push(file);
    }
  }
  // Remove directories this apply created, deepest first, only when they are empty again.
  const remainingDirs: string[] = [];
  for (const rel of [...record.createdDirs].reverse()) {
    try { fs.rmdirSync(path.join(repoRoot, rel)); } catch {
      if (fs.lstatSync(path.join(repoRoot, rel), { throwIfNoEntry: false })) remainingDirs.unshift(rel);
    }
  }
  if (notRestored.length === 0) {
    db.prepare("UPDATE v3_undo SET state = 'undone' WHERE id = ?").run(row.id);
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    const partial: UndoRecord = { files: remainingFiles, createdDirs: remainingDirs };
    db.prepare("UPDATE v3_undo SET files = ? WHERE id = ?").run(JSON.stringify(partial), row.id);
  }
  return { restored, not_restored: notRestored };
}

/** Drops undo entries older than seven days, with their saved copies. */
export function expireUndo(db: V3Db, home: string, now: number): number {
  const rows = db.prepare("SELECT id FROM v3_undo WHERE state = 'applied' AND created_at < ?").all(now - UNDO_KEEP_MS) as { id: string }[];
  for (const { id } of rows) {
    fs.rmSync(path.join(home, "undo", id), { recursive: true, force: true });
    db.prepare("UPDATE v3_undo SET state = 'expired' WHERE id = ?").run(id);
  }
  return rows.length;
}

// ---- Branch landing -------------------------------------------------------------------------------------------------

const STRIP_ENV = new Set(["ALIGN_OPENAI_API_KEY", "OPENAI_API_KEY"]);
const SAFE_GIT_FLAGS = Object.freeze([
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
]);

/** Environment for git plumbing: the person's own configuration and identity, none of the daemon's git overrides or API keys. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && !STRIP_ENV.has(key)) env[key] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...extra };
}

export function git(repoRoot: string, args: string[], env: NodeJS.ProcessEnv, input?: Buffer): string {
  return execFileSync("git", ["-C", repoRoot, ...SAFE_GIT_FLAGS, ...args],
    { env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/** A short branch-safe name from the request text, with a random suffix so repeats never collide. */
export function branchSlug(text: string): string {
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 6).join("-").slice(0, 40).replace(/-+$/, "");
  return `${words || "change"}-${randomBytes(2).toString("hex")}`;
}

export interface BranchInput {
  readonly repoRoot: string;
  readonly baseCommit: string;
  /** Uncommitted text changes the snapshot carried. They become their own commit under the change. Null removes a file. */
  readonly overlay: readonly { readonly path: string; readonly content: Buffer | null; readonly exec: boolean }[];
  readonly changes: readonly FileChange[];
  readonly slug: string;
  /** Commit subject. Names no tool or vendor. */
  readonly subject: string;
  readonly tmpDir: string;
}
export interface BranchResult { readonly branch: string; readonly commit: string; readonly parent: string }

/**
 * Builds `align/<slug>` from the base commit: the person's uncommitted work first when there was any, then the change.
 * The working tree, the index and HEAD are not touched. Objects and one new ref are the only things written.
 */
export function landAsBranch(input: BranchInput): BranchResult {
  const { repoRoot, baseCommit } = input;
  for (const item of [...input.overlay, ...input.changes]) {
    if (!safeRepoPath(item.path)) throw new V3Refusal("patch_out_of_scope", `The path ${item.path} cannot be written.`, "Ask again.");
  }
  fs.mkdirSync(input.tmpDir, { recursive: true, mode: 0o700 });
  const workDir = fs.mkdtempSync(path.join(input.tmpDir, "branch-"));
  const index = path.join(workDir, `index-${randomBytes(8).toString("hex")}`);
  const env = gitEnv({ GIT_INDEX_FILE: index });
  const branch = `align/${input.slug}`;
  try {
    try { git(repoRoot, ["var", "GIT_AUTHOR_IDENT"], env); } catch {
      throw new V3Refusal("no_git_identity", "Git has no name and email configured, so a branch cannot be created.",
        "Run `git config --global user.name` and `git config --global user.email`, then ask again.");
    }
    git(repoRoot, ["check-ref-format", "--branch", branch], env);
    git(repoRoot, ["read-tree", baseCommit], env);
    const stage = (rel: string, bytes: Buffer | null, exec: boolean) => {
      if (bytes === null) { git(repoRoot, ["update-index", "--force-remove", "--", rel], env); return; }
      const blob = git(repoRoot, ["hash-object", "-w", "--stdin"], env, bytes);
      git(repoRoot, ["update-index", "--add", "--cacheinfo", `${exec ? "100755" : "100644"},${blob},${rel}`], env);
    };
    let parent = baseCommit;
    if (input.overlay.length) {
      for (const file of input.overlay) stage(file.path, file.content, file.exec);
      const tree = git(repoRoot, ["write-tree"], env);
      parent = git(repoRoot, ["commit-tree", tree, "-p", baseCommit, "-m", "Uncommitted work at the time of the request"], env);
    }
    // Stage deletions before additions so case-only renames always remove the old path cleanly first.
    for (const change of input.changes) if (change.after === null) stage(change.path, null, false);
    for (const change of input.changes) if (change.after !== null) stage(change.path, change.after, change.exec);
    const tree = git(repoRoot, ["write-tree"], env);
    const commit = git(repoRoot, ["commit-tree", tree, "-p", parent, "-m", input.subject], env);
    try {
      // The zero old value makes this fail when the branch already exists, so nothing is ever overwritten.
      git(repoRoot, ["update-ref", `refs/heads/${branch}`, commit, "0".repeat(commit.length)], env);
    } catch {
      throw new V3Refusal("branch_exists", `The branch ${branch} already exists.`, "Ask again.");
    }
    return { branch, commit, parent };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    if (path.basename(input.tmpDir).startsWith("branch-")) {
      try { fs.rmdirSync(input.tmpDir); } catch { /* not empty or already gone */ }
    }
  }
}

/** Removes a branch this module just created, only while it still points at the commit it was created with. */
export function removeBranchIfUnchanged(repoRoot: string, result: BranchResult): boolean {
  try {
    git(repoRoot, ["update-ref", "-d", `refs/heads/${result.branch}`, result.commit], gitEnv());
    return true;
  } catch {
    return false;
  }
}
