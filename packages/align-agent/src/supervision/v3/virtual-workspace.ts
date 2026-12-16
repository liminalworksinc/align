// In-memory redacted workspace for Tier 1 (Zero-Docker Instant Mode, patch_worktree).
// Exposes ONLY list_dir, read_file, apply_patch (edit/write/delete/unified_diff), manifest, and get.
// NEVER touches the host filesystem and NEVER executes shell commands.
import { createHash } from "node:crypto";
import type { Frame } from "./runner.ts";

const MAX_PATH_LENGTH = 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WORKSPACE_BYTES = 96 * 1024 * 1024;
const MAX_WORKSPACE_FILES = 50_000;
const MAX_GET_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_DIR_ENTRIES = 400;

export interface VirtualSeedFile {
  readonly seed: Buffer;
  readonly exec: boolean;
}

interface VirtualEntry {
  content: Buffer;
  exec: boolean;
}

interface ParsedHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly { readonly tag: " " | "-" | "+"; readonly text: string }[];
  readonly oldNoTrailingNewline: boolean;
  readonly newNoTrailingNewline: boolean;
}

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Normalize a relative path inside the virtual workspace.
 * Rejects absolute paths, drive prefixes, NUL bytes, backslashes, and any "." or ".." segment.
 */
export function normalizeWorkspacePath(raw: unknown, options: { readonly allowRoot?: boolean } = {}): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PATH_LENGTH || raw.includes("\0")) {
    throw new Error("bad path");
  }
  if (raw.includes("\\")) throw new Error("path must be relative to the repository root");
  if (options.allowRoot && (raw === "." || raw === "./")) return "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new Error("path must be relative to the repository root");
  }
  const stripped = raw.replace(/\/+$/, "");
  if (options.allowRoot && (stripped === "" || stripped === ".")) return "";
  const parts = stripped.split("/");
  if (parts.some(p => p === "" || p === "." || p === "..")) {
    throw new Error("path must be relative to the repository root");
  }
  return parts.join("/");
}

/**
 * Parse a unified diff strictly. Requires explicit @@ hunk headers and exact line counts.
 * Never performs fuzzy matching so edits cannot silently land on the wrong lines.
 */
function parseUnifiedDiff(diff: string): ParsedHunk[] {
  const rawLines = diff.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty element produced by a final newline in the diff text.
  if (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();
  const hunks: ParsedHunk[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i]!;
    if (line.startsWith("diff --git ") || line.startsWith("index ") ||
        line.startsWith("--- ") || line.startsWith("+++ ") ||
        line.startsWith("new file mode ") || line.startsWith("deleted file mode ") ||
        line.startsWith("old mode ") || line.startsWith("new mode ")) {
      i++;
      continue;
    }
    if (!line.startsWith("@@ ")) {
      throw new Error(`unexpected line outside hunk at line ${i + 1}`);
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
    if (!header) throw new Error(`malformed hunk header at line ${i + 1}`);
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const newStart = Number(header[3]);
    const newCount = header[4] === undefined ? 1 : Number(header[4]);
    if (!Number.isSafeInteger(oldStart) || !Number.isSafeInteger(oldCount) ||
        !Number.isSafeInteger(newStart) || !Number.isSafeInteger(newCount)) {
      throw new Error(`invalid hunk range at line ${i + 1}`);
    }
    i++;

    const lines: { tag: " " | "-" | "+"; text: string }[] = [];
    let seenOld = 0;
    let seenNew = 0;
    let oldNoTrailingNewline = false;
    let newNoTrailingNewline = false;
    let lastTag: " " | "-" | "+" | null = null;

    while (i < rawLines.length && !rawLines[i]!.startsWith("@@ ")) {
      const hunkLine = rawLines[i]!;
      if (hunkLine.startsWith("\\ No newline at end of file")) {
        if (lastTag === "-") oldNoTrailingNewline = true;
        else if (lastTag === "+") newNoTrailingNewline = true;
        else if (lastTag === " ") {
          oldNoTrailingNewline = true;
          newNoTrailingNewline = true;
        } else {
          throw new Error(`misplaced no-newline marker at line ${i + 1}`);
        }
        i++;
        continue;
      }
      if (seenOld === oldCount && seenNew === newCount && hunkLine === "") {
        i++;
        continue;
      }
      const tag = hunkLine[0];
      if (tag !== " " && tag !== "-" && tag !== "+") {
        throw new Error(`malformed hunk line at line ${i + 1}`);
      }
      const text = hunkLine.slice(1);
      lines.push({ tag, text });
      lastTag = tag;
      if (tag === " ") {
        seenOld++;
        seenNew++;
      } else if (tag === "-") {
        seenOld++;
      } else {
        seenNew++;
      }
      i++;
    }

    if (seenOld !== oldCount || seenNew !== newCount) {
      throw new Error(
        `hunk ${hunks.length + 1} line count mismatch (expected -${oldCount},+${newCount}, got -${seenOld},+${seenNew})`,
      );
    }
    hunks.push({ oldStart, oldCount, newStart, newCount, lines, oldNoTrailingNewline, newNoTrailingNewline });
  }

  if (hunks.length === 0) throw new Error("unified_diff requires at least one @@ hunk");
  return hunks;
}

/** Apply parsed unified diff hunks strictly with exact line-number and context verification. */
export function applyUnifiedDiff(original: string | null, diff: string): string {
  if (typeof diff !== "string" || diff.trim().length === 0) {
    throw new Error("diff is required for unified_diff");
  }
  const hunks = parseUnifiedDiff(diff);

  let trailingNewline = original !== null ? original.endsWith("\n") : true;
  let lines: string[];
  if (original === null || original.length === 0) {
    lines = [];
    trailingNewline = false;
  } else {
    const raw = original.split("\n");
    if (trailingNewline) raw.pop();
    lines = raw;
  }

  let prevOldEnd = 0;
  let delta = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    if (hunk.oldCount === 0 && hunk.oldStart === 0) {
      if (original !== null && original.length > 0) {
        throw new Error(`hunk ${hIdx + 1}: cannot create over non-empty file with -0,0`);
      }
      const added = hunk.lines.filter(l => l.tag === "+").map(l => l.text);
      lines = added;
      trailingNewline = added.length > 0 && !hunk.newNoTrailingNewline;
      delta += added.length;
      continue;
    }

    if (hunk.oldStart < 1) {
      throw new Error(`hunk ${hIdx + 1}: invalid start line ${hunk.oldStart}`);
    }
    if (hIdx > 0 && hunk.oldStart <= prevOldEnd) {
      throw new Error(`hunk ${hIdx + 1}: hunks must be in ascending order and non-overlapping`);
    }

    const startIndex = hunk.oldStart - 1 + delta;
    if (startIndex < 0 || startIndex + hunk.oldCount > lines.length) {
      throw new Error(`hunk ${hIdx + 1}: target range exceeds file length (${lines.length} lines)`);
    }

    const replacement: string[] = [];
    let cursor = startIndex;
    for (const entry of hunk.lines) {
      if (entry.tag === " " || entry.tag === "-") {
        const actual = lines[cursor];
        if (actual !== entry.text) {
          throw new Error(
            `hunk ${hIdx + 1}: line ${cursor - delta + 1} did not match expected context. Read the file again and copy lines exactly.`,
          );
        }
        cursor++;
        if (entry.tag === " ") replacement.push(entry.text);
      } else {
        replacement.push(entry.text);
      }
    }

    lines.splice(startIndex, hunk.oldCount, ...replacement);
    const touchesEnd = startIndex + replacement.length === lines.length;
    if (touchesEnd) {
      if (hunk.newNoTrailingNewline) trailingNewline = false;
      else if (hunk.oldNoTrailingNewline && replacement.length > 0) trailingNewline = true;
      else if (replacement.length > 0 && !trailingNewline && hunk.oldCount === 0) trailingNewline = true;
    }
    prevOldEnd = hunk.oldStart + hunk.oldCount - 1;
    delta += replacement.length - hunk.oldCount;
  }

  if (lines.length === 0) return "";
  return trailingNewline ? `${lines.join("\n")}\n` : lines.join("\n");
}

/**
 * Tier 1 in-memory workspace session.
 * Mirrors RunnerSession.request() for non-executing workspace operations so change.ts and
 * validateChanges() share a single host-side validation pipeline across Tier 1 and Tier 2.
 */
export class VirtualWorkspace {
  readonly #files = new Map<string, VirtualEntry>();
  #totalBytes = 0;

  constructor(seedFiles?: ReadonlyMap<string, VirtualSeedFile>) {
    if (seedFiles) {
      for (const [rel, file] of seedFiles) {
        const copy = Buffer.from(file.seed);
        this.#files.set(rel, { content: copy, exec: file.exec });
        this.#totalBytes += copy.byteLength;
      }
    }
  }

  /** Number of files currently held in memory. */
  get fileCount(): number {
    return this.#files.size;
  }

  /** Total UTF-8 bytes held in memory. */
  get totalBytes(): number {
    return this.#totalBytes;
  }

  #hasDirectoryPrefix(dir: string): boolean {
    if (dir === "") return true;
    const prefix = `${dir}/`;
    for (const rel of this.#files.keys()) {
      if (rel.startsWith(prefix)) return true;
    }
    return false;
  }

  #assertNoPathTypeConflict(rel: string): void {
    // Cannot create a file where a directory already exists.
    if (this.#hasDirectoryPrefix(rel)) {
      throw new Error(`cannot write file over existing directory: ${rel}`);
    }
    // Cannot create a file beneath an existing file path.
    const parts = rel.split("/");
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]!}` : parts[i]!;
      if (this.#files.has(prefix)) {
        throw new Error(`parent path is a file, not a directory: ${prefix}`);
      }
    }
  }

  #setFile(rel: string, content: Buffer, exec: boolean): void {
    if (content.byteLength > MAX_WRITE_FILE_BYTES) {
      throw new Error("file is too large to write");
    }
    const existing = this.#files.get(rel);
    if (!existing) {
      this.#assertNoPathTypeConflict(rel);
      if (this.#files.size >= MAX_WORKSPACE_FILES) {
        throw new Error("workspace file limit reached");
      }
    }
    const nextTotal = this.#totalBytes - (existing?.content.byteLength ?? 0) + content.byteLength;
    if (nextTotal > MAX_WORKSPACE_BYTES) {
      throw new Error("workspace memory limit reached");
    }
    this.#files.set(rel, { content, exec });
    this.#totalBytes = nextTotal;
  }

  listDir(rawPath: unknown = "."): Frame {
    const dir = normalizeWorkspacePath(rawPath ?? ".", { allowRoot: true });
    if (dir !== "" && this.#files.has(dir)) {
      throw new Error(`not a directory: ${dir}`);
    }
    const prefix = dir === "" ? "" : `${dir}/`;
    const dirs = new Set<string>();
    const files = new Map<string, number>();
    let matched = dir === "";

    for (const [rel, entry] of this.#files) {
      if (!rel.startsWith(prefix)) continue;
      matched = true;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        dirs.add(rest.slice(0, slash));
      } else {
        files.set(rest, entry.content.byteLength);
      }
    }

    if (!matched) throw new Error(`no such directory: ${dir}`);

    const entries: { name: string; type: "dir" | "file"; size?: number }[] = [];
    for (const name of dirs) entries.push({ name, type: "dir" });
    for (const [name, size] of files) entries.push({ name, type: "file", size });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const clipped = entries.slice(0, MAX_DIR_ENTRIES);
    return { ok: true, entries: clipped, truncated: entries.length > clipped.length };
  }

  readFile(req: Frame): Frame {
    const rel = normalizeWorkspacePath(req.path);
    const entry = this.#files.get(rel);
    if (!entry) {
      if (this.#hasDirectoryPrefix(rel)) throw new Error("not a file");
      throw new Error(`no such file: ${rel}`);
    }
    if (entry.content.byteLength > MAX_READ_FILE_BYTES) {
      throw new Error("file is too large to read");
    }
    if (entry.content.includes(0)) throw new Error("binary file");

    const lines = entry.content.toString("utf8").split("\n");
    const start = Math.max(1, Number(req.start_line) || 1);
    const max = Math.min(2000, Math.max(1, Number(req.max_lines) || 400));
    const picked: string[] = [];
    let bytes = 0;
    let next = start;

    for (; next <= lines.length && picked.length < max; next++) {
      const line = lines[next - 1]!;
      bytes += Buffer.byteLength(line, "utf8") + 1;
      if (bytes > MAX_READ_BYTES) break;
      picked.push(line);
    }

    if (picked.length === 0 && next <= lines.length) {
      const lineBuf = Buffer.from(lines[next - 1]!, "utf8");
      let end = MAX_READ_BYTES;
      while (end > 0 && (lineBuf[end]! & 0xc0) === 0x80) end--;
      const text = `${lineBuf.subarray(0, end).toString("utf8")}\n[line ${next} is longer than 64 KB and was cut here]`;
      next++;
      return {
        ok: true, text, start_line: start, total_lines: lines.length,
        truncated: next <= lines.length, next_line: next <= lines.length ? next : null,
      };
    }

    return {
      ok: true, text: picked.join("\n"), start_line: start, total_lines: lines.length,
      truncated: next <= lines.length, next_line: next <= lines.length ? next : null,
    };
  }

  applyPatch(req: Frame): Frame {
    const rel = normalizeWorkspacePath(req.path);
    const action = req.action;

    if (action === "delete") {
      const existing = this.#files.get(rel);
      if (!existing) throw new Error(`no such file: ${rel}`);
      this.#files.delete(rel);
      this.#totalBytes -= existing.content.byteLength;
      return { ok: true, message: "deleted" };
    }

    if (action === "write") {
      if (typeof req.content !== "string") throw new Error("content is required for write");
      const existing = this.#files.get(rel);
      this.#setFile(rel, Buffer.from(req.content, "utf8"), existing?.exec ?? false);
      return { ok: true, message: existing ? "replaced" : "created" };
    }

    if (action === "edit") {
      const edits = req.edits as { old: string; new: string }[];
      if (!Array.isArray(edits) || edits.length === 0) throw new Error("edits are required for edit");
      const existing = this.#files.get(rel);
      if (!existing) throw new Error(`no such file: ${rel}`);
      if (existing.content.includes(0)) throw new Error("binary file");
      let text = existing.content.toString("utf8");
      edits.forEach((edit, i) => {
        if (!edit || typeof edit.old !== "string" || typeof edit.new !== "string" || edit.old.length === 0) {
          throw new Error(`edit ${i + 1}: old and new are required`);
        }
        const count = text.split(edit.old).length - 1;
        if (count !== 1) {
          throw new Error(
            `edit ${i + 1}: old text matches ${count} places, it must match exactly one. ` +
            (count === 0 ? "Read the file again and copy the text exactly." : "Include more surrounding lines."),
          );
        }
        text = text.replace(edit.old, () => edit.new);
      });
      this.#setFile(rel, Buffer.from(text, "utf8"), existing.exec);
      return { ok: true, message: `applied ${edits.length} edit${edits.length === 1 ? "" : "s"}` };
    }

    if (action === "unified_diff") {
      if (typeof req.diff !== "string" || req.diff.trim().length === 0) {
        throw new Error("diff is required for unified_diff");
      }
      const existing = this.#files.get(rel);
      if (existing && existing.content.includes(0)) throw new Error("binary file");
      const original = existing ? existing.content.toString("utf8") : null;
      const updated = applyUnifiedDiff(original, req.diff);
      const hunks = parseUnifiedDiff(req.diff).length;
      this.#setFile(rel, Buffer.from(updated, "utf8"), existing?.exec ?? false);
      return { ok: true, message: `applied ${hunks} ${hunks === 1 ? "hunk" : "hunks"}` };
    }

    throw new Error("action must be write, edit, delete or unified_diff");
  }

  manifest(): Frame {
    const files: Frame[] = [];
    for (const [rel, entry] of this.#files) {
      files.push({
        path: rel,
        type: "file",
        size: entry.content.byteLength,
        exec: entry.exec,
        sha256: sha256Hex(entry.content),
      });
    }
    return { ok: true, files, truncated: false };
  }

  get(req: Frame): Frame {
    const paths = req.paths;
    if (!Array.isArray(paths)) throw new Error("paths required");
    const files: Frame[] = [];
    let bytes = 0;
    for (const rawRel of paths) {
      const rel = normalizeWorkspacePath(rawRel);
      const entry = this.#files.get(rel);
      if (!entry) throw new Error(`no such file: ${rel}`);
      bytes += entry.content.byteLength;
      if (bytes > MAX_GET_FRAME_BYTES) throw new Error("too much data for one frame");
      files.push({ path: rel, data: entry.content.toString("base64") });
    }
    return { ok: true, files };
  }

  /**
   * Request dispatcher compatible with RunnerSession.request().
   * Deliberately refuses "run" and any unknown op fail-closed.
   */
  async request(op: string, payload: Frame, _timeoutMs: number): Promise<Frame> {
    try {
      switch (op) {
        case "list_dir": return this.listDir(payload.path);
        case "read_file": return this.readFile(payload);
        case "apply_patch": return this.applyPatch(payload);
        case "manifest": return this.manifest();
        case "get": return this.get(payload);
        case "run":
          return { ok: false, error: "run is not available in Tier 1 patch-only mode" };
        default:
          return { ok: false, error: `unknown op: ${op}` };
      }
    } catch (err) {
      return { ok: false, error: String((err as Error).message).slice(0, 2000) };
    }
  }
}
