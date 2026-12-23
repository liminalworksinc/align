// Shared host-side change validation used by both Tier 1 (patch_worktree) and Tier 2 (sealed_container).
// Everything returned by a virtual workspace or sealed container is treated as untrusted data and checked on the host
// before any file is staged on a draft branch or applied to the working tree.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { refuse } from "./ask.ts";
import { gitEnv, pathBlocked, safeRepoPath } from "./land.ts";
import type { FileChange } from "./land.ts";
import { REDACTED, redactForEgress } from "./redact.ts";
import { RunnerError } from "./runner.ts";
import type { Frame } from "./runner.ts";
import { isBinary, isDenyListed } from "./snapshot.ts";
import type { LeftOut, Snapshot } from "./types.ts";

export const GET_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_CHANGED_FILE_BYTES = 1024 * 1024;

/** Folders hook managers run scripts from by default: husky, plain git setups, and lefthook's script folders. */
export const HOOK_DIRECTORIES = [".husky", ".githooks", ".lefthook", ".lefthook-local"];
/**
 * Files that hook managers read on every run to decide which commands git runs (pre-commit, lefthook, husky 4,
 * simple-git-hooks). Changing one is the same as writing a hook.
 */
const HOOK_SETTINGS_FILES = new Set([
  ".gitattributes", ".envrc",
  ".pre-commit-config.yaml", ".pre-commit-config.yml",
  ...["lefthook", ".lefthook", "lefthook-local", ".lefthook-local"].flatMap(name => ["yml", "yaml", "json", "toml"].map(ext => `${name}.${ext}`)),
  ...[".huskyrc", ".huskyrc.json", ".huskyrc.yaml", ".huskyrc.yml", ".huskyrc.js", ".huskyrc.cjs", "husky.config.js", "husky.config.cjs"],
  ...["simple-git-hooks", ".simple-git-hooks"].flatMap(name => ["json", "js", "cjs", "mjs"].map(ext => `${name}.${ext}`)),
]);
/** package.json keys hook managers run commands from: husky 4, simple-git-hooks, pre-commit, yorkie. ghooks reads config.ghooks. */
const PACKAGE_HOOK_KEYS = ["husky", "simple-git-hooks", "pre-commit", "precommit", "gitHooks"];
/** Every hook git runs by name. A top-level file with one of these names is a hook when the hooks folder is the repository itself. */
const GIT_HOOK_NAMES = new Set(["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg",
  "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive",
  "post-update", "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate", "fsmonitor-watchman",
  "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit", "post-index-change"]);

const HOOK_SETTINGS = "settings for a tool that runs git hooks";
/**
 * Files a coding app reads from the repository it is opened in to decide what to run: hooks, tool servers it starts,
 * plugins it loads, and commands, agents and skills, which may carry a hook or a shell line. Writing one is the same
 * as writing a git hook: the next session in this repository runs it, outside any container. Matched on the folded
 * path, at any depth, because an app may be opened in a folder below the top one.
 */
const APP_SETTINGS = [
  // Claude Code, and the tool server file several apps read.
  /(?:^|\/)\.claude\/(?:settings[^/]*\.json|(?:hooks|commands|agents|skills|plugins)\/.+)$/,
  /(?:^|\/)\.claude-plugin\/.+$/,
  /(?:^|\/)\.?mcp(?:[._-]config)?\.json$/,
  // Cursor.
  /(?:^|\/)\.cursor\/(?:[^/]+\.json|(?:hooks|commands|agents|skills|plugins)\/.+)$/,
  // Gemini.
  /(?:^|\/)\.gemini\/(?:[^/]+\.json|config\/.+|(?:hooks|commands|agents|skills|extensions|policies)\/.+)$/,
  /(?:^|\/)gemini-extension\.json$/,
  // Codex.
  /(?:^|\/)\.codex\/(?:[^/]+\.(?:toml|json)|(?:hooks|agents|skills|rules|prompts|plugins)\/.+)$/,
  // OpenCode.
  /(?:^|\/)(?:\.opencode\/.+|opencode\.jsonc?)$/,
  // Antigravity and the shared agent folders.
  /(?:^|\/)(?:\.antigravity\/.+|\.agents?\/(?:[^/]+\.(?:json|toml)|(?:hooks|workflows|commands|agents|skills|plugins)\/.+))$/,
  // Editors and other agents with the same kind of file.
  /(?:^|\/)\.windsurf\/(?:[^/]+\.json|(?:hooks|workflows)\/.+)$/,
  /(?:^|\/)\.kiro\/(?:hooks|settings)\/.+$/,
  /(?:^|\/)\.zed\/(?:tasks|settings|debug)\.json$/,
  /(?:^|\/)\.github\/hooks\/.+$/,
];
const RUNS_COMMANDS = "settings that make a coding app run commands";
const PLACEHOLDER = `it contains the ${REDACTED} placeholder, which is not a real value`;

export interface SeededFile {
  readonly path: string;
  /** The file as it is in the snapshot. */
  readonly raw: Buffer;
  /** The file as the workspace sees it: the same bytes, or the redacted text. */
  readonly seed: Buffer;
  readonly seedSha256: string;
  readonly exec: boolean;
  readonly redactions: number;
}

export interface Dropped {
  readonly path: string;
  readonly reason: string;
}

export interface Seed {
  readonly files: Map<string, SeededFile>;
  /** Every snapshot file's raw bytes, including the ones kept out of the workspace. */
  readonly raw: Map<string, { readonly bytes: Buffer; readonly exec: boolean; readonly blob: string }>;
  readonly leftOut: readonly LeftOut[];
  readonly redactions: number;
  readonly bytes: number;
}

export interface CheckedChanges {
  readonly changes: FileChange[];
  readonly dropped: Dropped[];
  readonly ignored: number;
}

/** Minimal workspace session contract implemented by both VirtualWorkspace (Tier 1) and RunnerSession (Tier 2). */
export interface WorkspaceSession {
  request(op: string, payload: Frame, timeoutMs: number): Promise<Frame>;
}

interface Candidate {
  readonly path: string;
  readonly kind: "added" | "modified" | "deleted";
  readonly exec: boolean;
  readonly size: number;
}

export const countMarkers = (text: string): number => text.split(REDACTED).length - 1;

/** Resolves the deepest existing ancestor via realpathSync and re-appends any nonexistent tail segments. */
function realOr(target: string): string {
  let cur = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Folders inside the repository whose files git may run. `core.hooksPath` counts however it is written: relative to
 * the working tree, absolute, or starting with `~`, from the repository's own configuration or the person's. `.`
 * stands for the repository's top folder.
 */
export function hookDirectories(repoRoot: string): string[] {
  const dirs = [...HOOK_DIRECTORIES];
  try {
    // --path expands a leading ~ the way git does when it looks for the hooks.
    // Do not pass -c core.hooksPath=/dev/null here because we are reading the repo's configured value.
    const out = spawnSync("git", ["-C", repoRoot, "-c", "core.fsmonitor=false", "config", "--path", "--get", "core.hooksPath"],
      { env: gitEnv(), encoding: "utf8", maxBuffer: 1024 * 1024 });
    const configured = out.status === 0 ? out.stdout.trim() : "";
    if (configured) {
      const rel = path.relative(realOr(repoRoot), realOr(path.resolve(repoRoot, configured))).split(path.sep).join("/");
      if (rel === "") dirs.push(".");
      else if (!rel.startsWith("../") && rel !== ".." && !path.isAbsolute(rel)) dirs.push(rel);
    }
  } catch { /* not set */ }
  return dirs;
}

/**
 * A name as the file system may match it. The default macOS disk ignores case with Unicode's rules, so `.huſky` (long
 * s) opens `.husky` although toLowerCase keeps them apart. This folds at least as much as the disk does: compatibility
 * forms, accents and case, on both sides of every comparison. Folding too much only leaves a look-alike file out.
 */
export const fold = (name: string): string => name.normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase();

const under = (dir: string, rel: string): boolean => dir === "." ? !rel.includes("/") && GIT_HOOK_NAMES.has(fold(rel))
  : fold(rel) === fold(dir) || fold(rel).startsWith(`${fold(dir)}/`);

export const isHookSettings = (rel: string): boolean => {
  const folded = fold(rel);
  const base = folded.slice(folded.lastIndexOf("/") + 1);
  if (HOOK_SETTINGS_FILES.has(base)) return true;
  return folded === ".vscode/tasks.json" || folded.endsWith("/.vscode/tasks.json");
};

/** True for a file that tells a coding app which commands to run. See APP_SETTINGS. */
export const isAppSettings = (rel: string): boolean => {
  const folded = fold(rel);
  return APP_SETTINGS.some(pattern => pattern.test(folded));
};

/**
 * The hook settings a package.json holds, as comparable text, or "" when it holds none. A missing file, or one that
 * does not parse, holds none: no tool can read it. So adding or deleting a package.json without hook keys is ordinary.
 */
function packageHooks(bytes: Buffer | null): string {
  if (bytes === null) return "";
  try {
    const pkg: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof pkg !== "object" || pkg === null) return "";
    const record = pkg as Record<string, unknown>;
    const config = record.config as Record<string, unknown> | undefined;
    const values = [...PACKAGE_HOOK_KEYS.map(key => record[key]), typeof config === "object" && config !== null ? config.ghooks : undefined];
    return values.every(v => v === undefined) ? "" : JSON.stringify(values);
  } catch { return ""; }
}

export const changesPackageHooks = (rel: string, before: Buffer | null, after: Buffer | null): boolean =>
  fold(rel.slice(rel.lastIndexOf("/") + 1)) === "package.json" && packageHooks(before) !== packageHooks(after);

/** Paths git would ignore in this repository. Generated files such as caches and build output are not part of a change. */
export function ignoredPaths(repoRoot: string, paths: readonly string[]): Set<string> {
  if (paths.length === 0) return new Set();
  const out = spawnSync("git", ["-C", repoRoot, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
    { env: gitEnv(), input: Buffer.from(paths.join("\0") + "\0"), maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0 && out.status !== 1) throw new Error("git check-ignore failed");
  return new Set(out.stdout.toString("utf8").split("\0").filter(Boolean));
}

/** Three-way merge that carries the model's edits onto the real file. Null when an edit touches a removed secret. */
export function mergeOntoReal(tmpDir: string, real: Buffer, seed: Buffer, edited: Buffer): Buffer | null {
  const dir = fs.mkdtempSync(path.join(tmpDir, "merge-"));
  try {
    const [ours, base, theirs] = ["real", "seed", "edited"].map(name => path.join(dir, name));
    fs.writeFileSync(ours, real, { mode: 0o600 });
    fs.writeFileSync(base, seed, { mode: 0o600 });
    fs.writeFileSync(theirs, edited, { mode: 0o600 });
    const out = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "merge-file", "-p", "--", ours, base, theirs],
      { env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
    return out.status === 0 ? out.stdout : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One side of a file as the diff shows it. Secrets are removed with the whole file in view: a hunk shows only a few
 * lines, and a piece of a key without its BEGIN line, or in a hunk header, is not recognizable as one on its own.
 */
function shownSide(bytes: Buffer): Buffer {
  const r = redactForEgress(bytes.toString("utf8"));
  return r.count === 0 ? bytes : Buffer.from(r.text, "utf8");
}

/** A unified diff of the checked changes, built from already-redacted before/after content so secrets are never sliced. `wasExec` is the old executable bit. */
export function renderDiff(tmpDir: string, changes: readonly FileChange[], wasExec: (rel: string) => boolean): string {
  if (changes.length === 0) return "";
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(tmpDir, "diff-"));
  try {
    for (const change of changes) {
      for (const [side, bytes, exec] of [["a", change.before, wasExec(change.path)], ["b", change.after, change.exec]] as const) {
        if (bytes === null) continue;
        const file = path.join(dir, side, ...change.path.split("/"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, shownSide(bytes), { mode: exec ? 0o755 : 0o644 });
      }
    }
    for (const side of ["a", "b"]) fs.mkdirSync(path.join(dir, side), { recursive: true });
    const out = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
      "diff", "--no-index", "--no-color", "--no-ext-diff", "--src-prefix=", "--dst-prefix=", "a", "b"],
      { cwd: dir, env: gitEnv(), maxBuffer: 256 * 1024 * 1024 });
    return out.stdout.toString("utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function existsExactCase(repoRoot: string, rel: string): boolean {
  const parts = rel.split("/");
  let dir = repoRoot;
  for (const part of parts) {
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return false; }
    if (!entries.includes(part)) return false;
    dir = path.join(dir, part);
  }
  return true;
}

export function hasCaseOnlyRename(changes: readonly FileChange[]): boolean {
  const seen = new Set<string>();
  for (const c of changes) {
    const lower = c.path.toLowerCase();
    if (seen.has(lower)) return true;
    seen.add(lower);
  }
  return false;
}

/**
 * A rename that only changes case, or a file that became a folder or the reverse, arrives as a deletion plus an
 * addition at a related path. When the addition is not written, the deletion does not land alone either, or it would
 * remove the person's file with nothing in its place. `notWritten` is every path the workspace has that will not land.
 */
export function withoutLoneDeletions(changes: readonly FileChange[], notWritten: readonly string[], dropped: Dropped[]): FileChange[] {
  const related = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  return changes.filter(c => {
    if (c.after !== null) return true;
    const partner = notWritten.find(p => related(fold(p), fold(c.path)));
    if (partner) dropped.push({ path: c.path, reason: `deleting it goes with adding ${partner}, which was left out` });
    return !partner;
  });
}

export interface ValidateChangesInput {
  readonly home: string;
  readonly snapshot: Snapshot;
  readonly seed: Seed;
  readonly manifestFiles: readonly unknown[];
  readonly fetchBatch: (paths: readonly string[]) => Promise<Map<string, Buffer>>;
}

/**
 * Shared host-side validator for proposed changes from both Tier 1 (VirtualWorkspace) and Tier 2 (RunnerSession).
 * Rejects .git paths, hooks, hook settings, coding-app settings that run commands, package.json hooks, submodules, deny-listed files, symlinks, files >1 MB,
 * binary files, [redacted] leakage, unshared existing paths, macOS case collisions, and lone deletions.
 */
export async function validateChanges(input: ValidateChangesInput): Promise<CheckedChanges> {
  const { home, snapshot, seed, manifestFiles, fetchBatch } = input;
  const dropped: Dropped[] = [];
  const candidates: Candidate[] = [];
  const present = new Set<string>();
  const rawEntries: Frame[] = [];

  for (const rawEntry of manifestFiles) {
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      throw new RunnerError("the workspace returned a malformed manifest entry");
    }
    const entry = rawEntry as Frame;
    rawEntries.push(entry);
    const rel = entry.path;
    if (typeof rel !== "string") continue;
    if (present.has(rel)) continue;
    present.add(rel);
    const seeded = seed.files.get(rel);
    if (entry.type !== "file") { dropped.push({ path: rel, reason: "a link or special file, which Align never writes" }); continue; }
    const exec = entry.exec === true;
    const size = typeof entry.size === "number" ? entry.size : Number.MAX_SAFE_INTEGER;
    if (!seeded) candidates.push({ path: rel, kind: "added", exec, size });
    else if (entry.sha256 !== seeded.seedSha256 || exec !== seeded.exec) candidates.push({ path: rel, kind: "modified", exec, size });
  }
  for (const seeded of seed.files.values()) {
    if (!present.has(seeded.path)) candidates.push({ path: seeded.path, kind: "deleted", exec: seeded.exec, size: 0 });
  }

  const repoRoot = snapshot.repoRoot;
  const hooks = hookDirectories(repoRoot);
  const submodules = snapshot.excluded.filter(e => e.reason === "submodule").map(e => e.path);
  const safe = candidates.filter(c => {
    const reason = !safeRepoPath(c.path) || c.path.split("/").some(part => fold(part) === ".git") ? "inside .git or not a plain repository path"
      : hooks.some(dir => under(dir, c.path)) ? "a git hook"
      : isHookSettings(c.path) ? HOOK_SETTINGS
      : isAppSettings(c.path) ? RUNS_COMMANDS
      : fold(c.path) === ".gitmodules" || submodules.some(dir => under(dir, c.path)) ? "part of a submodule"
      : isDenyListed(c.path) ? "a file that holds secrets by convention"
      : pathBlocked(repoRoot, c.path) ? "reached through a link that may leave the repository"
      : c.kind !== "deleted" && c.size > MAX_CHANGED_FILE_BYTES ? "larger than 1 MB"
      : null;
    if (reason) dropped.push({ path: c.path, reason });
    return reason === null;
  });
  const ignored = ignoredPaths(repoRoot, safe.filter(c => c.kind === "added").map(c => c.path));
  const wanted = safe.filter(c => !(c.kind === "added" && ignored.has(c.path)));

  // Fetch the new contents in bounded frames.
  const contents = new Map<string, Buffer>();
  const fetchable = wanted.filter(c => c.kind !== "deleted");
  for (let from = 0; from < fetchable.length;) {
    let to = from;
    let size = 0;
    while (to < fetchable.length && (to === from || size + fetchable[to]!.size <= GET_FRAME_BYTES) && to - from < 500) {
      size += fetchable[to++]!.size;
    }
    const batch = await fetchBatch(fetchable.slice(from, to).map(c => c.path));
    for (const [rel, data] of batch) contents.set(rel, data);
    from = to;
  }

  // Track every existing repository path (shared, mostly_redacted, or excluded) by lowercase name for macOS case safety.
  const existingByLower = new Map<string, Set<string>>();
  const recordExisting = (rel: string): void => {
    const lower = rel.toLowerCase();
    const set = existingByLower.get(lower) ?? new Set<string>();
    set.add(rel);
    existingByLower.set(lower, set);
  };
  for (const rel of seed.raw.keys()) recordExisting(rel);
  for (const entry of snapshot.excluded) recordExisting(entry.path);
  const deletedPaths = new Set(wanted.filter(c => c.kind === "deleted").map(c => c.path));

  const tmpDir = path.join(home, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const rawChanges: FileChange[] = [];
  for (const c of wanted) {
    const seeded = seed.files.get(c.path);
    if (c.kind === "deleted") {
      if (changesPackageHooks(c.path, seeded!.raw, null)) { dropped.push({ path: c.path, reason: HOOK_SETTINGS }); continue; }
      rawChanges.push({ path: c.path, before: seeded!.raw, after: null, exec: false });
      continue;
    }
    const edited = contents.get(c.path);
    if (!edited) { dropped.push({ path: c.path, reason: "could not be read back from the container" }); continue; }
    if (edited.byteLength > MAX_CHANGED_FILE_BYTES) { dropped.push({ path: c.path, reason: "larger than 1 MB" }); continue; }
    if (isBinary(edited)) { dropped.push({ path: c.path, reason: "a binary file" }); continue; }
    if (c.kind === "added") {
      const lower = c.path.toLowerCase();
      const existing = existingByLower.get(lower);
      const nonDeletedExisting = existing ? [...existing].filter(p => !deletedPaths.has(p)) : [];
      if (nonDeletedExisting.length > 0) {
        const exactSame = existing!.has(c.path);
        dropped.push({
          path: c.path,
          reason: exactSame
            ? "it exists in the repository but was not part of what was shared"
            : "collides with an existing repository path differing only in letter case",
        });
        continue;
      }
      const isCaseOnlyRenameTarget = existing !== undefined && existing.size === 1 && nonDeletedExisting.length === 0 && !existsExactCase(repoRoot, c.path);
      // A path that exists on disk but was kept out of the workspace was never seen by the model. It is not overwritten.
      if (!isCaseOnlyRenameTarget && fs.lstatSync(path.join(repoRoot, ...c.path.split("/")), { throwIfNoEntry: false })) {
        dropped.push({ path: c.path, reason: "it exists in the repository but was not part of what was shared" });
        continue;
      }
      // The model only ever saw [redacted] where a secret was. Copied anywhere, it would land as the literal text.
      if (countMarkers(edited.toString("utf8")) > 0) { dropped.push({ path: c.path, reason: PLACEHOLDER }); continue; }
      if (changesPackageHooks(c.path, null, edited)) { dropped.push({ path: c.path, reason: HOOK_SETTINGS }); continue; }
      rawChanges.push({ path: c.path, before: null, after: edited, exec: c.exec });
      continue;
    }
    let after: Buffer | null = edited;
    if (seeded!.redactions > 0) {
      after = edited.equals(seeded!.seed) ? seeded!.raw : mergeOntoReal(tmpDir, seeded!.raw, seeded!.seed, edited);
      if (after === null) { dropped.push({ path: c.path, reason: "the edit touched a line where a secret had been removed" }); continue; }
    }
    if (after.equals(seeded!.raw) && c.exec === seeded!.exec) continue;
    // Counted against the real file, which may hold the text legitimately; a clean merge keeps a copied placeholder.
    if (countMarkers(after.toString("utf8")) > countMarkers(seeded!.raw.toString("utf8"))) { dropped.push({ path: c.path, reason: PLACEHOLDER }); continue; }
    if (changesPackageHooks(c.path, seeded!.raw, after)) { dropped.push({ path: c.path, reason: HOOK_SETTINGS }); continue; }
    rawChanges.push({ path: c.path, before: seeded!.raw, after, exec: c.exec });
  }

  // Drop macOS case-insensitive filename collisions across changes (while preserving clean 1-delete + 1-add case-only renames).
  const byLower = new Map<string, FileChange[]>();
  for (const ch of rawChanges) {
    const lower = ch.path.toLowerCase();
    const list = byLower.get(lower) ?? [];
    list.push(ch);
    byLower.set(lower, list);
  }
  const changes: FileChange[] = [];
  for (const [lower, group] of byLower) {
    if (group.length === 1) { changes.push(group[0]!); continue; }
    const deletes = group.filter(ch => ch.after === null);
    const adds = group.filter(ch => ch.before === null);
    const existing = existingByLower.get(lower);
    const cleanRename = group.length === 2 && deletes.length === 1 && adds.length === 1 &&
      (!existing || (existing.size === 1 && existing.has(deletes[0]!.path)));
    if (cleanRename) {
      changes.push(...group);
    } else {
      for (const ch of group) dropped.push({ path: ch.path, reason: "collides with another path differing only in letter case" });
    }
  }
  // On a disk that ignores case the addition half of a rename or type replacement is often left out above. Links and
  // special files the workspace made never became candidates, and a file replaced by a folder holding only a link is one.
  const writing = new Set(changes.map(c => c.path));
  const notWritten = [
    ...candidates.filter(c => c.kind === "added" && !writing.has(c.path)).map(c => c.path),
    ...rawEntries.filter(e => typeof e.path === "string" && e.type !== "file").map(e => e.path as string),
  ];
  const kept = withoutLoneDeletions(changes, notWritten, dropped);
  kept.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { changes: kept, dropped, ignored: ignored.size };
}

/** Collect manifest + changed file bytes from either a VirtualWorkspace or RunnerSession and validate on the host. */
export async function collectAndValidateChanges(
  home: string,
  session: WorkspaceSession,
  snapshot: Snapshot,
  seed: Seed,
): Promise<CheckedChanges> {
  const listing = await session.request("manifest", {}, 120_000);
  if (listing.ok !== true || !Array.isArray(listing.files) || listing.truncated) {
    refuse("patch_out_of_scope", "The change created more files than Align can check.", "Ask again with a smaller change.");
  }
  return validateChanges({
    home,
    snapshot,
    seed,
    manifestFiles: listing.files as unknown[],
    fetchBatch: async (paths) => {
      const answer = await session.request("get", { paths }, 120_000);
      if (answer.ok !== true || !Array.isArray(answer.files)) {
        throw new RunnerError(`the container could not return the changed files: ${String(answer.error)}`);
      }
      const out = new Map<string, Buffer>();
      for (const rawFile of answer.files as unknown[]) {
        if (typeof rawFile !== "object" || rawFile === null || Array.isArray(rawFile)) {
          throw new RunnerError("the container returned a malformed file entry");
        }
        const file = rawFile as Record<string, unknown>;
        if (typeof file.path !== "string" || typeof file.data !== "string") {
          throw new RunnerError("the container returned a malformed file entry");
        }
        out.set(file.path, Buffer.from(file.data, "base64"));
      }
      return out;
    },
  });
}
