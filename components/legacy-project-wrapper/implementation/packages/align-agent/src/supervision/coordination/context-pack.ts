import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import {
  LOCAL_V3_LIMITS, parseLocalV3ContextPack,
  type LocalV3ContextPack,
} from "./local-v3.ts";

export const LOCAL_V3_CONTEXT_TOKEN_LIMIT = 6_000;
const MAX_FIXTURE_FILE_BYTES = 16_384;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class LocalV3ContextError extends Error {
  readonly code: "refused" | "stale" | "limit";
  constructor(code: LocalV3ContextError["code"]) {
    super(`Local fixture context ${code}`);
    this.code = code;
  }
}
function fail(code: LocalV3ContextError["code"]): never {
  throw new LocalV3ContextError(code);
}

export type LocalV3ScratchWorkspace = Readonly<{ root: string }>;
const scratch = new WeakMap<LocalV3ScratchWorkspace, {
  identity: fs.Stats; files: ReadonlySet<string>; uid: number; base: string;
}>();

function sameNode(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function fixturePath(value: string): boolean {
  return typeof value === "string" && value.length <= 240 && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.exec(value)?.[0] === value &&
    value.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".") &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

/** Trusted setup only: register an already populated, private, disposable synthetic fixture checkout.
 * The coordinator must not grant models this constructor or out-of-process access to the scratch root. */
export function openLocalV3ScratchWorkspace(root: string, files: readonly string[]): LocalV3ScratchWorkspace {
  try {
    if (!path.isAbsolute(root) || !files.length || files.length > LOCAL_V3_LIMITS.maxFileReceipts ||
        files.some((file) => !fixturePath(file)) || new Set(files.map((file) => file.toLowerCase())).size !== files.length ||
        process.getuid === undefined) return fail("refused");
    const normalized = path.resolve(root);
    // Reject aliases below the canonical parent; callers may canonicalize OS-managed temp prefixes first.
    if (fs.realpathSync(normalized) !== normalized) return fail("refused");
    const identity = fs.lstatSync(normalized);
    const uid = process.getuid();
    if (!identity.isDirectory() || identity.uid !== uid || (identity.mode & 0o077) !== 0) return fail("refused");
    const workspace = Object.freeze({ root: normalized });
    const binding = { identity, files: new Set(files), uid, base: "" };
    scratch.set(workspace, binding);
    binding.base = readLocalV3FixtureHead(workspace);
    return workspace;
  } catch {
    return fail("refused");
  }
}

function safeNode(workspace: LocalV3ScratchWorkspace, relative: string, metadata = false): {
  absolute: string; stat: fs.Stats;
} {
  try {
    const bound = scratch.get(workspace);
    if (!bound || (!metadata && (!fixturePath(relative) || !bound.files.has(relative)))) return fail("refused");
    const root = fs.lstatSync(workspace.root);
    if (!root.isDirectory() || !sameNode(root, bound.identity) || root.uid !== bound.uid || (root.mode & 0o077) !== 0 ||
        fs.realpathSync(workspace.root) !== workspace.root) return fail("refused");
    const parts = relative.split("/");
    let absolute = workspace.root;
    let stat = root;
    for (let index = 0; index < parts.length; index++) {
      absolute = path.join(absolute, parts[index]);
      stat = fs.lstatSync(absolute);
      const leaf = index + 1 === parts.length;
      if (stat.uid !== bound.uid || stat.dev !== root.dev || (stat.mode & 0o022) !== 0 ||
          (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return fail("refused");
    }
    if (fs.realpathSync(absolute) !== absolute) return fail("refused");
    return { absolute, stat };
  } catch (error) {
    return fail((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "stale" : "refused");
  }
}

function useFile<T>(workspace: LocalV3ScratchWorkspace, relative: string, metadata: boolean,
  update: boolean, access: (fd: number, size: number) => T): T {
  const resolved = safeNode(workspace, relative, metadata);
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolved.absolute, (update ? fs.constants.O_RDWR : fs.constants.O_RDONLY) |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const handle = fs.fstatSync(fd);
    if (!sameNode(resolved.stat, handle) || !sameNode(safeNode(workspace, relative, metadata).stat, handle) ||
        !handle.isFile() || handle.nlink !== 1 || handle.size > MAX_FIXTURE_FILE_BYTES) return fail("refused");
    return access(fd, handle.size);
  } catch (error) {
    return fail(error instanceof LocalV3ContextError ? error.code : "refused");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readFile(workspace: LocalV3ScratchWorkspace, relative: string, metadata = false): string {
  return useFile(workspace, relative, metadata, false, (fd, size) => {
    const bytes = Buffer.alloc(size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== size) return fail("stale");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  });
}

export function readLocalV3FixtureFile(workspace: LocalV3ScratchWorkspace, relative: string): string {
  return readFile(workspace, relative);
}

/** Fixed fixture runner only; update one pre-authorized file, never create or delete paths. */
export function replaceLocalV3FixtureFile(
  workspace: LocalV3ScratchWorkspace, relative: string, before: string, after: string,
): void {
  const expected = Buffer.from(before, "utf8");
  const next = Buffer.from(after, "utf8");
  if (expected.length > MAX_FIXTURE_FILE_BYTES || next.length > MAX_FIXTURE_FILE_BYTES) return fail("refused");
  useFile(workspace, relative, false, true, (fd, size) => {
    const actual = Buffer.alloc(size + 1);
    if (expected.length !== size || fs.readSync(fd, actual, 0, actual.length, 0) !== size ||
        !actual.subarray(0, size).equals(expected)) return fail("stale");
    if (fs.writeSync(fd, next, 0, next.length, 0) !== next.length) return fail("refused");
    fs.ftruncateSync(fd, next.length);
  });
}

/** No command runner or arbitrary Git metadata resolution. Detached HEAD or a loose local branch only. */
export function readLocalV3FixtureHead(workspace: LocalV3ScratchWorkspace): string {
  const raw = readFile(workspace, ".git/HEAD", true);
  const ref = /^ref: (refs\/heads\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)\n?$/.exec(raw);
  const head = (ref ? readFile(workspace, `.git/${ref[1]}`, true) : raw).replace(/\n$/, "");
  if (!SHA.test(head) || head.trim() !== head) return fail("refused");
  return head;
}

/** Establish base identity at trusted workspace setup, and recheck current HEAD at each use. */
export function assertLocalV3FixtureRevision(workspace: LocalV3ScratchWorkspace, base: string, head: string): void {
  const bound = scratch.get(workspace);
  if (!bound) return fail("refused");
  if (bound.base !== base || readLocalV3FixtureHead(workspace) !== head) return fail("stale");
}

type PackScope = Omit<LocalV3ContextPack, "files" | "diff_stat">;
export type LocalV3ContextScope = PackScope & { readonly source_epoch: number };
export type LocalV3ContextRound = LocalV3ContextScope & {
  /** Trusted fixture round bookkeeping; not inferred from unscoped ledger timestamps. */
  readonly event_ids: readonly number[];
  readonly after_event_id: number;
  readonly from: number;
  readonly through: number;
  /** Independently measured local counts, never from an agent handback. */
  readonly diff_stat: LocalV3ContextPack["diff_stat"];
};

/** Bounded filesystem evidence for the Codex mock only, not a sandbox or a Git commit/index audit. */
export function inventoryLocalV3CodexFixture(workspace: LocalV3ScratchWorkspace): ReadonlyMap<string, { text: string; mode: number }> {
  const bound = scratch.get(workspace);
  if (!bound) return fail("refused");
  const temp = fs.realpathSync(tmpdir());
  const relative = path.relative(temp, workspace.root);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return fail("refused");
  for (let parent = path.dirname(workspace.root); ; parent = path.dirname(parent)) {
    if (fs.lstatSync(path.join(parent, ".git"), { throwIfNoEntry: false })) return fail("refused");
    if (parent === path.dirname(parent)) break;
  }
  // Recheck registered root/.git identity constraints via the fixed metadata reader.
  readLocalV3FixtureHead(workspace);
  const dirs = new Set<string>();
  for (const file of bound.files) {
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) dirs.add(dir);
  }
  if (dirs.size + bound.files.size > 256) return fail("limit");
  const observed = new Map<string, { text: string; mode: number }>();
  let visited = 0;
  function walk(directory: string): void {
    const dir = fs.opendirSync(path.join(workspace.root, directory));
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++visited > 257) return fail("limit");
        if (!directory && entry.name === ".git") continue;
        const child = directory ? `${directory}/${entry.name}` : entry.name;
        if (dirs.has(child)) {
          const stat = fs.lstatSync(path.join(workspace.root, child));
          if (!stat.isDirectory() || stat.uid !== bound!.uid || stat.dev !== bound!.identity.dev || (stat.mode & 0o022)) return fail("refused");
          walk(child);
        } else if (bound!.files.has(child)) {
          const mode = safeNode(workspace, child).stat.mode & 0o7777;
          const text = readLocalV3FixtureFile(workspace, child);
          if (text.includes("\0") || text.split("\n", 513).length > 512) return fail("limit");
          observed.set(child, { text, mode });
        } else {
          // Git status/ignore settings and provider events do not decide whether a path is expected.
          return fail("refused");
        }
      }
    } finally { dir.closeSync(); }
  }
  walk("");
  if (observed.size !== bound.files.size) return fail("stale");
  return observed;
}

export type LocalV3FixtureDiff = Readonly<{ files: number; additions: number; deletions: number }>;

export function diffLocalV3CodexFixture(
  before: ReturnType<typeof inventoryLocalV3CodexFixture>, after: ReturnType<typeof inventoryLocalV3CodexFixture>,
): LocalV3FixtureDiff {
  if (before.size !== after.size) return fail("stale");
  let files = 0, additions = 0, deletions = 0;
  let comparisons = 0;
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const [file, old] of before) {
    const next = after.get(file);
    if (!next || next.mode !== old.mode) return fail("refused");
    if (old.text === next.text) continue;
    const a = lines(old.text), b = lines(next.text);
    comparisons += a.length * b.length;
    if (comparisons > 2_000_000) return fail("limit");
    const row = new Uint16Array(b.length + 1);
    for (const line of a) {
      let previous = 0;
      for (let j = 1; j <= b.length; j++) {
        const diagonal = previous;
        previous = row[j];
        row[j] = line === b[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      }
    }
    files++; additions += b.length - row[b.length]; deletions += a.length - row[b.length];
  }
  return Object.freeze({ files, additions, deletions });
}

/** Explicitly requested, ephemeral round delta; no automatic injection, content, hashes or command fields.
 * `current` is independently resolved at invocation from the authorized fixture—not from the request.
 * The held in-memory connection and round IDs must be populated by trusted synthetic fixture setup.
 * The frozen pack does not carry the source epoch, so it must not be cached or reused as freshness evidence. */
export function compileLocalV3ContextPack(input: {
  readonly db: DatabaseSync;
  readonly workspace: LocalV3ScratchWorkspace;
  readonly request: LocalV3ContextScope;
  readonly current: LocalV3ContextRound;
}): LocalV3ContextPack {
  const { db, workspace, request, current } = input;
  const { workstream_id, task_id, dispatch_request_id, round, source_session_id, target_session_id,
    source_epoch, target_epoch, base_sha, head_sha, event_ids, after_event_id, from, through, diff_stat } = current;
  // Do not read any table from a persistent/attached profile database, even if its scope strings match.
  let databases;
  try { databases = db.prepare("PRAGMA database_list").all(); } catch { return fail("refused"); }
  if (databases.length !== 1 || databases[0]?.name !== "main" || databases[0]?.file !== "" ||
      !scratch.has(workspace)) return fail("refused");
  if (!Number.isSafeInteger(source_epoch) || source_epoch < 1 || source_epoch > LOCAL_V3_LIMITS.maxEpoch ||
      !Number.isSafeInteger(after_event_id) || after_event_id < 0 || !Number.isSafeInteger(from) || from < 0 ||
      !Number.isSafeInteger(through) || through < from || !Array.isArray(event_ids)) return fail("refused");
  if (event_ids.length > LOCAL_V3_LIMITS.maxFileReceipts) return fail("limit");
  const scope = { workstream_id, task_id, dispatch_request_id, round, source_session_id, target_session_id,
    target_epoch, base_sha, head_sha };
  const expected = Object.entries({ ...scope, source_epoch });
  if (!request || typeof request !== "object" ||
      (Object.getPrototypeOf(request) !== Object.prototype && Object.getPrototypeOf(request) !== null) ||
      Reflect.ownKeys(request).length !== expected.length) return fail("refused");
  for (const [key, value] of expected) {
    const field = Object.getOwnPropertyDescriptor(request, key);
    if (!field || !field.enumerable || !("value" in field)) return fail("refused");
    if (field.value !== value) return fail("stale");
  }
  let seed: LocalV3ContextPack;
  try { seed = parseLocalV3ContextPack({ ...scope, files: [], diff_stat }); }
  catch { return fail("refused"); }
  assertLocalV3FixtureRevision(workspace, seed.base_sha, seed.head_sha);
  // Reject ambiguous, out-of-round or replayed IDs; numbers never substitute for receipt verification.
  if (new Set(event_ids).size !== event_ids.length || event_ids.some((id) => !Number.isSafeInteger(id) || id <= after_event_id)) {
    return fail("stale");
  }
  const files: LocalV3ContextPack["files"][number][] = [];
  if (event_ids.length) {
    let find;
    try {
      find = db.prepare(`SELECT ts, session_id, workstream_id, repo_root, kind, status,
        CASE WHEN length(CAST(target AS BLOB)) <= ? THEN target END AS target FROM main.exec_events WHERE event_id = ?`);
    } catch { return fail("refused"); }
    for (const id of [...event_ids].sort((a, b) => a - b)) {
      let row;
      try { row = find.get(Buffer.byteLength(workspace.root, "utf8") + 241, id); } catch { return fail("refused"); }
      if (!row || row.session_id !== seed.source_session_id || row.workstream_id !== seed.workstream_id ||
          row.repo_root !== workspace.root || typeof row.ts !== "number" || !Number.isSafeInteger(row.ts) ||
          row.ts < from || row.ts > through) return fail("stale");
      if (typeof row.target !== "string" || row.status !== "ok" ||
          (row.kind !== "file_read" && row.kind !== "file_edit")) return fail("refused");
      // Legacy producers normally record absolute targets. Normalize only an exact canonical prefix.
      const prefix = workspace.root + path.sep;
      const relative = row.target.startsWith(prefix) ? row.target.slice(prefix.length) : row.target;
      safeNode(workspace, relative);
      files.push({ path: relative, event_id: id, op: row.kind === "file_edit" ? "edit" : "read" });
    }
  }
  assertLocalV3FixtureRevision(workspace, seed.base_sha, seed.head_sha);
  const pack = { ...seed, files };
  const bytes = Buffer.byteLength(JSON.stringify(pack), "utf8");
  // Count one token per UTF-8 byte including JSON structure, not an optimistic bytes/token ratio.
  if (bytes > LOCAL_V3_LIMITS.packBytes || bytes > LOCAL_V3_CONTEXT_TOKEN_LIMIT) return fail("limit");
  const validated = parseLocalV3ContextPack(pack);
  for (const file of validated.files) Object.freeze(file);
  Object.freeze(validated.files);
  Object.freeze(validated.diff_stat);
  return Object.freeze(validated);
}
