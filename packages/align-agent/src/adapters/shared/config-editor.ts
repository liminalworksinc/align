// Shared atomic config editor for all HarnessAdapters (cold path only).
// Guarantees:
// 1. Idempotent no-op: byte-identical merges write nothing and create no spurious backup.
// 2. Timestamped `.align-backup-<ISO>` backups before modifying existing files.
// 3. JSONC safety: commented/non-strict JSON files are left untouched with a clear warning.
// 4. Non-clobbering of third-party hooks and foreign `mcpServers.align` entries.
// 5. Byte-for-byte restore or surgical removal on uninstall, plus empty file/dir cleanup.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../../shared/fsx.ts";
import type { BuiltinHarnessId, FileEditRecord } from "../types.ts";

export const ALIGN_TOML_BEGIN = "# >>> align (managed by `align install`; `align uninstall` removes this block) >>>";
export const ALIGN_TOML_END = "# <<< align <<<";

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256File(file: string): string | null {
  try {
    return sha256Buffer(fs.readFileSync(file));
  } catch {
    return null;
  }
}

export function backupsOf(file: string): string[] {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.align-backup-`;
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Check whether a hook command string belongs to this Align home. */
export function isAlignHookCommand(cmd: unknown, hookMarker: string): boolean {
  return typeof cmd === "string" && cmd.includes(hookMarker);
}

/** Remove Align's handlers from a matcher-group hooks map (Claude, Codex, Antigravity, Gemini CLI). */
export function stripMatcherGroupHooks(hooks: Record<string, unknown> | undefined, hookMarker: string): number {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 0;
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const g of groups) {
      if (!g || typeof g !== "object" || !Array.isArray((g as Record<string, unknown>).hooks)) {
        kept.push(g);
        continue;
      }
      const handlers = (g as { hooks: unknown[] }).hooks;
      const rest = handlers.filter((h) => {
        const cmd = h && typeof h === "object" ? (h as Record<string, unknown>).command : null;
        return !isAlignHookCommand(cmd, hookMarker);
      });
      removed += handlers.length - rest.length;
      if (rest.length === handlers.length) kept.push(g);
      else if (rest.length) kept.push({ ...(g as object), hooks: rest });
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}

/** Remove Align's handlers from a flat command-array hooks map (Cursor hooks.json). */
export function stripFlatCommandHooks(hooks: Record<string, unknown> | undefined, hookMarker: string): number {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 0;
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((entry) => {
      const cmd = entry && typeof entry === "object" ? (entry as Record<string, unknown>).command : null;
      if (isAlignHookCommand(cmd, hookMarker)) {
        removed++;
        return false;
      }
      return true;
    });
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}

/** Check whether an existing mcpServers.align entry belongs to Align (safe to update) vs a third party (must not clobber). */
export function isAlignMcpEntry(entry: unknown, alignHome: string, remoteMcpUrl: string | null): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const o = entry as Record<string, unknown>;
  const urls = [o.url, o.httpUrl, o.serverUrl].filter((u): u is string => typeof u === "string");
  for (const u of urls) {
    if (remoteMcpUrl && u === remoteMcpUrl) return true;
    if (/\/api\/mcp\/?$/.test(u)) return true;
  }
  const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === "string") : [];
  const cmd = typeof o.command === "string" ? o.command : "";
  const joined = [cmd, ...args].join(" ");
  if (joined.includes(path.join(alignHome, "bin", "current"))) return true;
  if (joined.includes("align-connect") || joined.includes("mcp-stdio.js")) return true;
  return false;
}

/** JSON with keys sorted and empty `hooks` omitted, for semantic equivalence checks against pre-Align backups. */
function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as Record<string, unknown>)
              .sort()
              .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
          )
        : v;
  const top = { ...(value as Record<string, unknown>) };
  if (top.hooks && typeof top.hooks === "object" && !Array.isArray(top.hooks) && !Object.keys(top.hooks).length) {
    delete top.hooks;
  }
  return JSON.stringify(norm(top));
}

function isLikelyJsonc(text: string): boolean {
  return /(^|[\s,{[])\/\/|\/\*|,\s*[}\]]/m.test(text);
}

function getNested(obj: Record<string, unknown>, keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function deleteNested(obj: Record<string, unknown>, keys: string[]): boolean {
  if (!keys.length) return false;
  const parent = keys.length > 1 ? getNested(obj, keys.slice(0, -1)) : obj;
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return false;
  const last = keys[keys.length - 1];
  if (!(last in (parent as Record<string, unknown>))) return false;
  delete (parent as Record<string, unknown>)[last];
  return true;
}

export interface JsonEditResult {
  readonly status: "written" | "unchanged" | "jsonc_skipped";
  readonly edit: FileEditRecord | null;
  readonly warning?: string;
}

export interface JsonEditOptions {
  readonly file: string;
  readonly harness: BuiltinHarnessId;
  readonly dryRun: boolean;
  readonly hookStyle?: "matcher_groups" | "flat_commands";
  readonly stripHooksOnUninstall?: boolean;
  readonly keys?: string[][];
  readonly createdParents?: string[][];
  readonly mutate: (doc: Record<string, unknown>, existed: boolean) => boolean | void;
}

export class ConfigEditor {
  private readonly hookMarker: string;
  readonly cleanedBackups: string[] = [];

  constructor(alignHome: string) {
    this.hookMarker = path.join(alignHome, "bin", "current", "hook.js");
  }

  private removeBackups(backups: string[]): void {
    for (const b of backups) {
      fs.rmSync(b, { force: true });
      if (!this.cleanedBackups.includes(b)) this.cleanedBackups.push(b);
    }
  }

  get marker(): string {
    return this.hookMarker;
  }

  /** Create a timestamped backup of an existing file (preserving mode). */
  backup(file: string, dryRun: boolean): string | null {
    if (!fs.existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let dest = `${file}.align-backup-${stamp}`;
    let n = 1;
    while (fs.existsSync(dest)) dest = `${file}.align-backup-${stamp}-${n++}`;
    if (!dryRun) {
      fs.copyFileSync(file, dest);
      try {
        fs.chmodSync(dest, fs.statSync(file).mode & 0o777);
      } catch {
        /* preserve best effort */
      }
    }
    return dest;
  }

  /** Safely read, mutate, backup, and atomically write a JSON config file. */
  editJson(opts: JsonEditOptions): JsonEditResult {
    const existed = fs.existsSync(opts.file);
    let origText = "";
    let doc: Record<string, unknown> = {};
    if (existed) {
      origText = fs.readFileSync(opts.file, "utf8");
      if (origText.trim()) {
        try {
          const parsed = JSON.parse(origText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`${opts.file} is not a JSON object`);
          }
          doc = parsed as Record<string, unknown>;
        } catch (e) {
          if (isLikelyJsonc(origText)) {
            return {
              status: "jsonc_skipped",
              edit: null,
              warning: `Skipped ${opts.file} because it contains JSONC comments or trailing commas; leaving it untouched.`,
            };
          }
          throw e;
        }
      }
    }

    const beforeParents: string[][] = [];
    for (const p of opts.createdParents ?? []) {
      if (getNested(doc, p) === undefined) beforeParents.push(p);
    }

    const keep = opts.mutate(doc, existed);
    if (keep === false) {
      return { status: "unchanged", edit: null };
    }
    const nextText = jsonText(doc);
    if (existed && origText === nextText) {
      return {
        status: "unchanged",
        edit: {
          path: opts.file,
          harness: opts.harness,
          kind: "json",
          existed,
          backup: null,
          written_sha256: sha256Buffer(nextText),
          ...(opts.keys ? { keys: opts.keys } : {}),
          ...(beforeParents.length ? { created_parents: beforeParents } : {}),
          ...(opts.stripHooksOnUninstall ? { strip_hooks: true } : {}),
          ...(opts.hookStyle ? { hook_style: opts.hookStyle } : {}),
        },
      };
    }

    const backupPath = existed ? this.backup(opts.file, opts.dryRun) : null;
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(opts.file), { recursive: true });
      const mode = existed ? fs.statSync(opts.file).mode & 0o777 : 0o600;
      writeFileAtomic(opts.file, nextText, mode);
    }

    return {
      status: "written",
      edit: {
        path: opts.file,
        harness: opts.harness,
        kind: "json",
        existed,
        backup: backupPath,
        written_sha256: sha256Buffer(nextText),
        ...(opts.keys ? { keys: opts.keys } : {}),
        ...(beforeParents.length ? { created_parents: beforeParents } : {}),
        ...(opts.stripHooksOnUninstall ? { strip_hooks: true } : {}),
        ...(opts.hookStyle ? { hook_style: opts.hookStyle } : {}),
      },
    };
  }

  /** Write a standalone managed file (e.g. OpenCode plugin) idempotently with backup if replacing. */
  writeManagedFile(opts: {
    file: string;
    harness: BuiltinHarnessId;
    content: string;
    dryRun: boolean;
    mode?: number;
  }): { status: "written" | "unchanged"; edit: FileEditRecord } {
    const existed = fs.existsSync(opts.file);
    const orig = existed ? fs.readFileSync(opts.file, "utf8") : null;
    if (existed && orig === opts.content) {
      return {
        status: "unchanged",
        edit: {
          path: opts.file,
          harness: opts.harness,
          kind: "file",
          existed,
          backup: null,
          written_sha256: sha256Buffer(opts.content),
        },
      };
    }
    const backupPath = existed ? this.backup(opts.file, opts.dryRun) : null;
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(opts.file), { recursive: true });
      writeFileAtomic(opts.file, opts.content, opts.mode ?? 0o600);
    }
    return {
      status: "written",
      edit: {
        path: opts.file,
        harness: opts.harness,
        kind: "file",
        existed,
        backup: backupPath,
        written_sha256: sha256Buffer(opts.content),
      },
    };
  }

  /** Safely revert a JSON config file: byte-for-byte backup restore when unchanged, or surgical strip preserving user edits. */
  revertJson(opts: {
    file: string;
    hookStyle?: "matcher_groups" | "flat_commands";
    stripHooks?: boolean;
    keys?: readonly string[][];
    createdParents?: readonly string[][];
    createdByUs?: boolean;
    writtenSha256?: string | null;
    preferredBackup?: string | null;
    emptyKeys?: readonly string[];
  }): { removedHooks: number; removedKeys: number; deleted: boolean; restoredBytes: boolean; backupsCleaned: string[] } {
    const backups = backupsOf(opts.file);
    if (!fs.existsSync(opts.file)) {
      this.removeBackups(backups);
      return { removedHooks: 0, removedKeys: 0, deleted: false, restoredBytes: false, backupsCleaned: backups };
    }

    // Fast path: if file still matches written_sha256 and a pre-Align backup exists, restore byte-for-byte.
    const currentSha = sha256File(opts.file);
    const exactBackup = opts.preferredBackup && fs.existsSync(opts.preferredBackup) ? opts.preferredBackup : null;
    if (exactBackup && opts.writtenSha256 && currentSha === opts.writtenSha256) {
      const mode = fs.statSync(opts.file).mode & 0o777;
      writeFileAtomic(opts.file, fs.readFileSync(exactBackup), mode);
      this.removeBackups(backups);
      return { removedHooks: 1, removedKeys: 0, deleted: false, restoredBytes: true, backupsCleaned: backups };
    }

    const text = fs.readFileSync(opts.file, "utf8");
    let doc: Record<string, unknown>;
    try {
      const parsed = text.trim() ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { removedHooks: 0, removedKeys: 0, deleted: false, restoredBytes: false, backupsCleaned: [] };
      }
      doc = parsed as Record<string, unknown>;
    } catch {
      return { removedHooks: 0, removedKeys: 0, deleted: false, restoredBytes: false, backupsCleaned: [] };
    }

    let removedHooks = 0;
    if (opts.stripHooks !== false && doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)) {
      const hooksObj = doc.hooks as Record<string, unknown>;
      removedHooks =
        opts.hookStyle === "flat_commands"
          ? stripFlatCommandHooks(hooksObj, this.hookMarker)
          : stripMatcherGroupHooks(hooksObj, this.hookMarker);
      if (!Object.keys(hooksObj).length) delete doc.hooks;
    }

    let removedKeys = 0;
    for (const keyPath of opts.keys ?? []) {
      if (deleteNested(doc, [...keyPath])) removedKeys++;
    }
    for (const parentPath of [...(opts.createdParents ?? [])].reverse()) {
      const v = getNested(doc, [...parentPath]);
      if (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) {
        deleteNested(doc, [...parentPath]);
      }
    }

    if (!removedHooks && !removedKeys) {
      this.removeBackups(backups);
      return { removedHooks: 0, removedKeys: 0, deleted: false, restoredBytes: false, backupsCleaned: backups };
    }

    const allowedEmptyKeys = new Set(["hooks", ...(opts.emptyKeys ?? [])]);
    const isEmpty = Object.keys(doc).every((k) => {
      if (!allowedEmptyKeys.has(k)) return false;
      const v = doc[k];
      return v === undefined || (typeof v === "object" && v !== null && !Object.keys(v).length) || k === "version";
    });

    if (opts.createdByUs && isEmpty) {
      fs.rmSync(opts.file, { force: true });
      this.removeBackups(backups);
      return { removedHooks, removedKeys, deleted: true, restoredBytes: false, backupsCleaned: backups };
    }

    // Check if any pre-Align backup semantically matches the cleaned doc -> restore its exact bytes.
    const want = canonicalJson(doc);
    let restoredBytes = false;
    for (const b of backups) {
      try {
        const bt = fs.readFileSync(b, "utf8");
        const bv = bt.trim() ? (JSON.parse(bt) as Record<string, unknown>) : {};
        if (!bv || typeof bv !== "object" || Array.isArray(bv)) continue;
        const bh = bv.hooks as Record<string, unknown> | undefined;
        const hasOurs =
          opts.hookStyle === "flat_commands"
            ? stripFlatCommandHooks(bh, this.hookMarker)
            : stripMatcherGroupHooks(bh, this.hookMarker);
        if (hasOurs) continue;
        if (canonicalJson(bv) === want) {
          writeFileAtomic(opts.file, fs.readFileSync(b), fs.statSync(opts.file).mode & 0o777);
          restoredBytes = true;
          break;
        }
      } catch {
        /* ignore unreadable backup */
      }
    }
    if (!restoredBytes) {
      writeFileAtomic(opts.file, jsonText(doc), fs.statSync(opts.file).mode & 0o777);
    }
    this.removeBackups(backups);
    return { removedHooks, removedKeys, deleted: false, restoredBytes, backupsCleaned: backups };
  }

  /** Remove Align's managed TOML block (if present) without disturbing other config.toml keys. */
  stripTomlBlock(file: string): boolean {
    if (!fs.existsSync(file)) return false;
    const text = fs.readFileSync(file, "utf8");
    const begin = text.indexOf(ALIGN_TOML_BEGIN);
    if (begin < 0) return false;
    const end = text.indexOf(ALIGN_TOML_END, begin);
    if (end < 0) return false;
    const before = text.slice(0, begin).replace(/\n+$/, "");
    const after = text.slice(end + ALIGN_TOML_END.length).replace(/^\n+/, "");
    const next = [before, after].filter(Boolean).join("\n\n") + (before || after ? "\n" : "");
    writeFileAtomic(file, next, fs.statSync(file).mode & 0o777);
    return true;
  }
}

/** Check whether an executable binary exists on PATH (cold path only). */
export function binaryOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && (st.mode & 0o111) !== 0) return full;
    } catch {
      /* not in this dir */
    }
  }
  return null;
}

/** Recursively walk a directory collecting matching files modified at or after minMtimeMs. */
export function walkFiles(
  dir: string,
  match: (file: string) => boolean,
  minMtimeMs: number,
  maxDepth = 6,
): { file: string; mtimeMs: number }[] {
  const out: { file: string; mtimeMs: number }[] = [];
  const visit = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) visit(p, depth + 1);
      else if (e.isFile() && match(p)) {
        try {
          const st = fs.statSync(p);
          if (st.mtimeMs >= minMtimeMs) out.push({ file: p, mtimeMs: st.mtimeMs });
        } catch {
          /* vanished */
        }
      }
    }
  };
  visit(dir, 0);
  return out;
}
