// Shared atomic config editor for all HarnessAdapters (cold path only).
// Guarantees:
// 1. Idempotent no-op: byte-identical merges write nothing and create no spurious backup.
// 2. Timestamped `.align-backup-<ISO>` backups before modifying existing files.
// 3. JSONC safety: commented or invalid JSON files are left untouched with a clear warning.
// 4. Non-clobbering of third-party hooks and foreign `mcpServers.align` entries.
// 5. Uninstall takes out Align's own entries and nothing else. A backup gives the file its old bytes back only when it
//    says the same as what is left, and is deleted only when everything of the user's in it is still in the file.
// 6. A config file that is a symbolic link stays one: its target is written.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../../shared/fsx.ts";
import type { BuiltinHarnessId, FileEditRecord } from "../types.ts";

export const ALIGN_TOML_BEGIN = "# >>> align (managed by `align install`; `align uninstall` removes this block) >>>";
export const ALIGN_TOML_END = "# <<< align <<<";

export function jsonText(value: unknown, indent: string | number = 2): string {
  return JSON.stringify(value, null, indent) + "\n";
}

/** The indentation a JSON text uses. */
function indentOf(text: string): string | number {
  return /^\s*\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? 2;
}

/** The file a path stands for: the end of its symbolic links, which may not exist. Writing or deleting that file leaves
 *  the link itself (a dotfiles repository's, say) in place. */
export function linkTarget(file: string): string {
  let cur = file;
  for (let i = 0; i < 40; i++) {
    let to: string;
    try {
      to = fs.readlinkSync(cur);
    } catch {
      return cur;
    }
    cur = path.resolve(fs.realpathSync(path.dirname(cur)), to);
  }
  throw new Error(`${file}: too many symbolic links`);
}

/** Replace a user's config file, through its symbolic link if it is one, keeping the file's mode. */
function writeConfig(file: string, data: string | Buffer, createMode = 0o600): void {
  const target = linkTarget(file);
  writeFileAtomic(target, data, fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : createMode);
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
    if (kept.length || !groups.length) hooks[event] = kept;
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
    if (kept.length || !entries.length) hooks[event] = kept;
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

/** JSON with keys sorted and hooks that name no handler omitted, to compare what is left of a file with a backup. */
function canonicalJson(value: Record<string, unknown>): string {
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
  const top = { ...value };
  if (isObject(top.hooks)) {
    const hooks = Object.fromEntries(Object.entries(top.hooks).filter(([, v]) => !(Array.isArray(v) && !v.length)));
    if (Object.keys(hooks).length) top.hooks = hooks;
    else delete top.hooks;
  }
  return JSON.stringify(norm(top));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Every setting in `part` is also in `whole`, at the same place. Lists need the same items, in any order. Elsewhere a
 *  setting that now has another plain value (a counter the app keeps, a changed preference) is still there. */
function covered(part: unknown, whole: unknown, exact = false): boolean {
  if (Array.isArray(part)) return part.every((p) => Array.isArray(whole) && whole.some((w) => covered(p, w, true)));
  if (isObject(part)) return Object.keys(part).every((k) => covered(part[k], isObject(whole) ? whole[k] : undefined, exact));
  return part === whole || (!exact && whole !== undefined && !isObject(whole) && !Array.isArray(whole));
}

function parseObject(text: string): Record<string, unknown> {
  const parsed: unknown = text.trim() ? JSON.parse(text) : {};
  if (!isObject(parsed)) throw new Error("not a JSON object");
  return parsed;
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

function setNested(obj: Record<string, unknown>, keys: string[], value: unknown): void {
  const parent = keys.length > 1 ? getNested(obj, keys.slice(0, -1)) : obj;
  if (isObject(parent)) parent[keys[keys.length - 1]] = value;
}

export interface JsonEditResult {
  readonly status: "written" | "unchanged" | "jsonc_skipped" | "invalid_skipped";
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
  private readonly alignHome: string;
  private readonly hookMarker: string;
  readonly cleanedBackups: string[] = [];
  /** Files uninstall could not take Align's entries out of, with why. */
  readonly notReverted: { file: string; why: string }[] = [];
  /** Backups uninstall left because they hold something of the user's that their file no longer has. */
  readonly keptBackups: { backup: string; file: string }[] = [];

  constructor(alignHome: string) {
    this.alignHome = alignHome;
    this.hookMarker = path.join(alignHome, "bin", "current", "hook.js");
  }

  /** What a config holds besides Align's entries. */
  private withoutAlign(doc: Record<string, unknown>, keys: readonly string[][]): Record<string, unknown> {
    const rest = structuredClone(doc);
    if (isObject(rest.hooks)) {
      stripFlatCommandHooks(rest.hooks, this.hookMarker);
      stripMatcherGroupHooks(rest.hooks, this.hookMarker);
    }
    for (const k of keys) if (isAlignMcpEntry(getNested(rest, k), this.alignHome, null)) deleteNested(rest, k);
    // Cursor's file format number, which Align's install adds.
    if (rest.version === 1) delete rest.version;
    return rest;
  }

  /** Delete the backups Align made of `file`, except one with something of the user's that is not in `file` now. */
  cleanBackups(file: string, keys: readonly string[][] = []): string[] {
    const cleaned: string[] = [];
    let now: Record<string, unknown> = {};
    try {
      now = parseObject(fs.readFileSync(file, "utf8"));
    } catch {
      /* missing or unreadable: it covers nothing */
    }
    for (const b of backupsOf(file)) {
      let safe = false;
      try {
        const text = fs.readFileSync(b, "utf8");
        // An older copy of a file that is Align's own (the OpenCode plugin) holds nothing of the user's.
        safe = text.includes("align-local-managed") || covered(this.withoutAlign(parseObject(text), keys), now);
      } catch {
        /* a copy that can't be read is left */
      }
      if (safe) {
        fs.rmSync(b, { force: true });
        cleaned.push(b);
        if (!this.cleanedBackups.includes(b)) this.cleanedBackups.push(b);
      } else if (!this.keptBackups.some((k) => k.backup === b)) this.keptBackups.push({ backup: b, file });
    }
    return cleaned;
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
          return {
            status: "invalid_skipped",
            edit: null,
            warning: `Skipped ${opts.file} because it is not a valid JSON object (${(e as Error).message}); leaving it untouched. Fix it and run \`align install\` again.`,
          };
        }
      }
    }

    const before = JSON.stringify(doc);
    const beforeParents: string[][] = [];
    for (const p of opts.createdParents ?? []) {
      if (getNested(doc, p) === undefined) beforeParents.push(p);
    }

    const keep = opts.mutate(doc, existed);
    if (keep === false) {
      return { status: "unchanged", edit: null };
    }
    // The same settings in the user's own layout are left as they are.
    const same = existed && !!origText.trim() && JSON.stringify(doc) === before;
    const nextText = same ? origText : jsonText(doc, indentOf(origText));
    if (same) {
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
      writeConfig(opts.file, nextText);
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

  /** Take Align's own entries out of a JSON config file. When what is left says the same as a backup made before Align's
   *  entries went in, the file gets that backup's bytes back; otherwise it is written with the user's edits kept. */
  revertJson(opts: {
    file: string;
    hookStyle?: "matcher_groups" | "flat_commands";
    stripHooks?: boolean;
    keys?: readonly string[][];
    createdParents?: readonly string[][];
    createdByUs?: boolean;
    /** The copy from before Align's first install: what it had under `keys` is put back. */
    preferredBackup?: string | null;
    emptyKeys?: readonly string[];
  }): { removedHooks: number; removedKeys: number; deleted: boolean; restoredBytes: boolean; backupsCleaned: string[] } {
    const nothing = { removedHooks: 0, removedKeys: 0, deleted: false, restoredBytes: false };
    const keys = opts.keys ?? [];
    if (!fs.existsSync(opts.file)) return { ...nothing, backupsCleaned: this.cleanBackups(opts.file, keys) };

    const text = fs.readFileSync(opts.file, "utf8");
    let doc: Record<string, unknown>;
    try {
      doc = parseObject(text);
    } catch (e) {
      const ours = (opts.stripHooks !== false && text.includes(this.hookMarker)) || keys.some((k) => text.includes(JSON.stringify(k[k.length - 1])));
      if (ours) this.notReverted.push({ file: opts.file, why: (e as Error).message });
      return { ...nothing, backupsCleaned: [] };
    }

    let removedHooks = 0;
    if (opts.stripHooks !== false && isObject(doc.hooks)) {
      removedHooks =
        opts.hookStyle === "flat_commands"
          ? stripFlatCommandHooks(doc.hooks, this.hookMarker)
          : stripMatcherGroupHooks(doc.hooks, this.hookMarker);
      if (removedHooks && !Object.keys(doc.hooks).length) delete doc.hooks;
    }

    let original: Record<string, unknown> | null = null;
    if (keys.length && opts.preferredBackup && !opts.createdByUs) {
      try {
        original = parseObject(fs.readFileSync(opts.preferredBackup, "utf8"));
      } catch {
        /* gone: Align's entry is removed */
      }
    }
    let removedKeys = 0;
    for (const k of keys) {
      const cur = getNested(doc, k);
      if (!isAlignMcpEntry(cur, this.alignHome, null)) continue; // The user put their own there.
      const was = original ? getNested(original, k) : undefined;
      if (was !== undefined && !JSON.stringify(was).includes(path.join(this.alignHome, "bin", "current"))) {
        if (JSON.stringify(was) === JSON.stringify(cur)) continue;
        setNested(doc, k, was);
      } else deleteNested(doc, k);
      removedKeys++;
    }
    if (!removedHooks && !removedKeys) return { ...nothing, backupsCleaned: this.cleanBackups(opts.file, keys) };

    for (const parentPath of [...(opts.createdParents ?? [])].reverse()) {
      const v = getNested(doc, [...parentPath]);
      if (isObject(v) && !Object.keys(v).length) deleteNested(doc, [...parentPath]);
    }

    const allowedEmptyKeys = new Set(["hooks", ...(opts.emptyKeys ?? [])]);
    const isEmpty = Object.keys(doc).every((k) => {
      if (!allowedEmptyKeys.has(k)) return false;
      const v = doc[k];
      return (isObject(v) && !Object.keys(v).length) || (k === "version" && v === 1);
    });
    if (opts.createdByUs && isEmpty) {
      fs.rmSync(linkTarget(opts.file), { force: true });
      return { removedHooks, removedKeys, deleted: true, restoredBytes: false, backupsCleaned: this.cleanBackups(opts.file, keys) };
    }

    let next: string | Buffer = jsonText(doc, indentOf(text));
    let restoredBytes = false;
    for (const b of backupsOf(opts.file).reverse()) {
      try {
        const bytes = fs.readFileSync(b);
        const was = parseObject(bytes.toString("utf8"));
        // Align's install added the version number to a file without one.
        const left = opts.emptyKeys?.includes("version") && was.version === undefined && doc.version === 1 ? { ...doc, version: undefined } : doc;
        if (bytes.includes(this.hookMarker) || canonicalJson(was) !== canonicalJson(left)) continue;
        next = bytes;
        restoredBytes = true;
        break;
      } catch {
        /* ignore unreadable backup */
      }
    }
    writeConfig(opts.file, next);
    return { removedHooks, removedKeys, deleted: false, restoredBytes, backupsCleaned: this.cleanBackups(opts.file, keys) };
  }

  /** Remove Align's managed TOML blocks (if present), and the blank line written before each, from config.toml. */
  stripTomlBlock(file: string): boolean {
    if (!fs.existsSync(file)) return false;
    let text = fs.readFileSync(file, "utf8");
    let removed = false;
    for (let begin = text.indexOf(ALIGN_TOML_BEGIN); begin >= 0; begin = text.indexOf(ALIGN_TOML_BEGIN)) {
      const end = text.indexOf(ALIGN_TOML_END, begin);
      if (end < 0) {
        this.notReverted.push({ file, why: `the line "${ALIGN_TOML_END}" that ends Align's block is missing` });
        break;
      }
      text = text.slice(0, begin).replace(/\n\n$/, "\n") + text.slice(end + ALIGN_TOML_END.length).replace(/^\n/, "");
      removed = true;
    }
    if (removed) writeConfig(file, text === "\n" ? "" : text);
    return removed;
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
