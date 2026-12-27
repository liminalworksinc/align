// Passive UI Evidence Verification (Schema 15, sole writer of `lane_ui_evidence`).
//
// Preserves invariant D2: align-d NEVER runs dev servers, tests, or browser automation itself. It ONLY inspects
// PostToolUse payloads produced by the agent's own `chrome-devtools` MCP tool calls:
//   - `list_console_messages` -> extracts `console_errors` count and optional route
//   - `list_network_requests` -> extracts `network_5xx` count and optional route
//   - `take_screenshot`       -> validates local image file exists, verifies PNG/JPEG/WebP magic bytes, enforces
//                                <= 5 MiB size cap, copies safely to `<home>/evidence/<lane_id>.<ext>` (mode 0600)
//                                with strict path containment and symlink refusal.
//
// Whenever a code `file_edit` occurs in that lane, `lane_ui_evidence.stale` flips to 1 automatically.
// All formatting stays strictly honest: reports observed counts, route, and time after last edit, or flags stale
// evidence; NEVER claims "UI verified bug-free".
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { hasTable, stmt, tx } from "../db/open.ts";
import { ensureHome, lockFile } from "../paths.ts";
import { scrubPrefix } from "../scrub.ts";
import { codeFileSql, isCodeFile } from "./codefiles.ts";
import { assertSafeLaneId, isSafeLaneId } from "./devtools.ts";
import { laneForPath } from "./lanes.ts";
import { mcpCall } from "./normalize.ts";
import { outputText } from "./outcomes.ts";
import { stripUnsafeText } from "./text-checks.ts";

/** Maximum screenshot file size accepted for evidence copy and serving: 5 MiB. */
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
/** Maximum length of a stored sanitized UI route path. */
export const MAX_ROUTE_CHARS = 160;
/** Supported screenshot extensions (strictly raster PNG/JPEG/WebP; SVG is never accepted). */
export const EVIDENCE_EXTENSIONS = ["png", "jpg", "webp"] as const;
export type EvidenceExt = (typeof EVIDENCE_EXTENSIONS)[number];
export type EvidenceMime = "image/png" | "image/jpeg" | "image/webp";

export interface ImageMagic {
  readonly mime: EvidenceMime;
  readonly ext: EvidenceExt;
}

export interface LaneUiEvidenceRow {
  lane_id: string;
  mission_id: string | null;
  route: string | null;
  console_errors: number;
  network_5xx: number;
  screenshot_path: string | null;
  observed_at: number;
  stale: 0 | 1;
}

export type DevtoolsToolKind = "list_console_messages" | "list_network_requests" | "take_screenshot";

export interface ParsedConsoleEvidence {
  readonly console_errors: number;
  readonly route: string | null;
}

export interface ParsedNetworkEvidence {
  readonly network_5xx: number;
  readonly route: string | null;
}

export interface ParsedScreenshotEvidence {
  readonly file_path: string | null;
  readonly inline_bytes: Buffer | null;
  readonly route: string | null;
}

export interface UiEvidenceVerdict {
  readonly lane_id: string;
  readonly mission_id: string | null;
  readonly route: string | null;
  readonly console_errors: number;
  readonly network_5xx: number;
  readonly has_screenshot: boolean;
  readonly observed_at: number;
  readonly stale: boolean;
  readonly status: "stale" | "issues_observed" | "clean_observed";
  readonly summary: string;
}

const DEVTOOLS_SERVER_RE = /^chrome[-_]?devtools(?:[-_]?mcp)?$/i;
const DEVTOOLS_TOOLS: ReadonlySet<string> = new Set<DevtoolsToolKind>([
  "list_console_messages",
  "list_network_requests",
  "take_screenshot",
]);
const DEVTOOLS_QUICK_RE = /chrome[-_]?devtools|list_console_messages|list_network_requests|take_screenshot|call_mcp_tool/i;

const TABLE_CACHE = new WeakMap<Db, { evidence: boolean; launches: boolean }>();

function tableFlags(db: Db): { evidence: boolean; launches: boolean } {
  let cached = TABLE_CACHE.get(db);
  if (!cached) {
    cached = {
      evidence: hasTable(db, "lane_ui_evidence"),
      launches: hasTable(db, "launches"),
    };
    TABLE_CACHE.set(db, cached);
  }
  return cached;
}

/** Fast O(1) pre-filter for the hook hot path so non-devtools tool calls do zero SQL or I/O. */
export function isDevtoolsToolName(toolName: string | null | undefined): boolean {
  return typeof toolName === "string" && toolName.length > 0 && DEVTOOLS_QUICK_RE.test(toolName);
}

/** Resolve whether a tool call targets one of the observed `chrome-devtools` MCP tools. */
export function matchDevtoolsTool(
  toolName: string | null | undefined,
  toolInput: unknown,
): { kind: DevtoolsToolKind; args: unknown } | null {
  if (!isDevtoolsToolName(toolName)) return null;
  const call = mcpCall(toolName, toolInput);
  if (call) {
    const tool = call.tool.toLowerCase();
    if (!DEVTOOLS_TOOLS.has(tool)) return null;
    if (call.server && !DEVTOOLS_SERVER_RE.test(call.server)) return null;
    return { kind: tool as DevtoolsToolKind, args: call.args };
  }
  // Support direct normalized target form `chrome-devtools/list_console_messages` from exec_events.
  const slash = /^([^/]+)\/([^/]+)$/.exec(String(toolName ?? "").trim());
  if (slash && DEVTOOLS_SERVER_RE.test(slash[1]) && DEVTOOLS_TOOLS.has(slash[2].toLowerCase())) {
    return { kind: slash[2].toLowerCase() as DevtoolsToolKind, args: toolInput };
  }
  return null;
}

// ---- Magic-byte validation & safe evidence storage ------------------------------------------------------------------

/**
 * Inspect image magic bytes strictly. Only PNG, JPEG, and WebP are accepted.
 * SVG, HTML, scripts, and arbitrary binary blobs are rejected.
 */
export function sniffImageMagic(buf: Buffer): ImageMagic | null {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  // WebP: "RIFF" <4 bytes> "WEBP"
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

function isContained(parentReal: string, childReal: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string): string => (platform === "win32" || platform === "darwin" ? p.toLowerCase() : p);
  const base = norm(parentReal);
  const target = norm(childReal);
  const sep = base.endsWith(path.sep) ? "" : path.sep;
  return target.startsWith(`${base}${sep}`);
}

/** Read a bounded local regular file without following a final symlink. Returns null if invalid, missing, or > maxBytes. */
function readRegularBounded(filePath: string, maxBytes: number): Buffer | null {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return null;
  let fd: number | null = null;
  try {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!lst || !lst.isFile() || lst.isSymbolicLink() || lst.size <= 0 || lst.size > maxBytes) return null;
    const c = fs.constants;
    const flags = c.O_RDONLY | (process.platform === "win32" ? 0 : (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    fd = fs.openSync(filePath, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size <= 0 || fst.size > maxBytes || fst.ino !== lst.ino || fst.dev !== lst.dev) return null;
    const buf = Buffer.allocUnsafe(fst.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset <= 0 || offset > maxBytes) return null;
    return buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
    }
  }
}

function ensureEvidenceDir(home: string, platform: NodeJS.Platform): string | null {
  if (typeof home !== "string" || !home.trim() || home.includes("\0")) return null;
  const homeDir = path.resolve(home);
  const homeSt = fs.lstatSync(homeDir, { throwIfNoEntry: false });
  if (homeSt && (!homeSt.isDirectory() || homeSt.isSymbolicLink())) return null;
  ensureHome(homeDir, platform);
  const homeReal = fs.realpathSync(homeDir);
  const evidenceDir = path.join(homeReal, "evidence");
  const evSt = fs.lstatSync(evidenceDir, { throwIfNoEntry: false });
  if (evSt && (!evSt.isDirectory() || evSt.isSymbolicLink())) return null;
  ensureHome(evidenceDir, platform);
  const evidenceReal = fs.realpathSync(evidenceDir);
  if (!isContained(homeReal, evidenceReal, platform)) return null;
  return evidenceReal;
}

/**
 * Safely copy a validated screenshot (PNG, JPEG, or WebP, <= 5 MiB) into `<home>/evidence/<lane_id>.<ext>` (mode 0600)
 * with strict realpath containment and symlink checks. Removes stale extensions for the same lane_id.
 */
export function saveLaneScreenshotBytes(
  home: string,
  laneId: string,
  bytes: Buffer,
  platform: NodeJS.Platform = process.platform,
): { path: string; mime: EvidenceMime; ext: EvidenceExt } | null {
  if (!isSafeLaneId(laneId)) return null;
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_SCREENSHOT_BYTES) return null;
  const magic = sniffImageMagic(bytes);
  if (!magic) return null;

  const evidenceReal = ensureEvidenceDir(home, platform);
  if (!evidenceReal) return null;

  const dest = path.join(evidenceReal, `${laneId}.${magic.ext}`);
  if (path.dirname(dest) !== evidenceReal) return null;

  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) return null;

  const tmp = path.join(evidenceReal, `.${laneId}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
    lockFile(tmp, platform);
    fs.renameSync(tmp, dest);
    lockFile(dest, platform);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* cleaned up */
    }
    return null;
  }

  const destReal = fs.realpathSync(dest);
  if (!isContained(evidenceReal, destReal, platform)) {
    try {
      fs.unlinkSync(dest);
    } catch {
      /* best effort */
    }
    return null;
  }

  // Clean up any older extension for the same lane so GET /ui/evidence/<lane_id> serves the newest image unambiguously.
  for (const otherExt of EVIDENCE_EXTENSIONS) {
    if (otherExt === magic.ext) continue;
    const old = path.join(evidenceReal, `${laneId}.${otherExt}`);
    try {
      const st = fs.lstatSync(old, { throwIfNoEntry: false });
      if (st && st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(old);
    } catch {
      /* ignore */
    }
  }

  return { path: destReal, mime: magic.mime, ext: magic.ext };
}

export interface CopyLaneScreenshotOptions {
  /** Base working directory for resolving relative source paths. */
  cwd?: string | null;
  /** Target platform for case-sensitivity and file permission locking. */
  platform?: NodeJS.Platform;
  /** Explicit allowlist of root directories that `sourcePath` must resolve inside. */
  allowedRoots?: readonly string[];
  /** Lane worktree path included in default allowed roots when `allowedRoots` is omitted. */
  worktreePath?: string | null;
  /** Mission repository root included in default allowed roots when `allowedRoots` is omitted. */
  repoRoot?: string | null;
}

/**
 * Default allowed source directories for lane screenshots when `allowedRoots` is omitted:
 * the lane's worktree path, mission repo root, `os.tmpdir()` (plus `/tmp` on macOS), and `<home>/runtime/<lane_id>/`.
 */
export function defaultScreenshotAllowedRoots(
  home: string,
  laneId: string,
  opts: { worktreePath?: string | null; repoRoot?: string | null; platform?: NodeJS.Platform } = {},
): string[] {
  const roots: string[] = [];
  const add = (p: string | null | undefined) => {
    if (typeof p === "string" && p.trim() && !p.includes("\0")) roots.push(path.resolve(p));
  };
  add(opts.worktreePath);
  add(opts.repoRoot);
  add(os.tmpdir());
  if ((opts.platform ?? process.platform) === "darwin") add("/tmp");
  if (typeof home === "string" && home.trim() && !home.includes("\0") && isSafeLaneId(laneId)) {
    add(path.join(path.resolve(home), "runtime", laneId));
  }
  return [...new Set(roots)];
}

/**
 * Resolve `sourcePath` without following a final symlink and verify its canonical realpath stays strictly inside
 * at least one existing directory in `allowedRoots`. Returns the verified canonical file path, or null on refusal.
 */
function resolveConfinedScreenshotSource(
  resolved: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform,
): string | null {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return null;
  const lst = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!lst || !lst.isFile() || lst.isSymbolicLink()) return null;
  let sourceReal: string;
  try {
    sourceReal = fs.realpathSync(resolved);
  } catch {
    return null;
  }
  for (const rawRoot of allowedRoots) {
    if (typeof rawRoot !== "string" || !rawRoot.trim() || rawRoot.includes("\0")) continue;
    let rootReal: string;
    try {
      const rst = fs.statSync(rawRoot);
      if (!rst.isDirectory()) continue;
      rootReal = fs.realpathSync(rawRoot);
    } catch {
      continue;
    }
    if (isContained(rootReal, sourceReal, platform)) {
      return sourceReal;
    }
  }
  return null;
}

/**
 * Validate a local screenshot file (regular file, not symlink, confined to allowed roots, <= 5 MiB, PNG/JPEG/WebP
 * magic bytes) and copy it safely to `<home>/evidence/<lane_id>.<ext>` with mode 0600.
 */
export function copyLaneScreenshot(
  home: string,
  laneId: string,
  sourcePath: string,
  opts: CopyLaneScreenshotOptions = {},
): { path: string; mime: EvidenceMime; ext: EvidenceExt } | null {
  assertSafeLaneId(laneId);
  if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.includes("\0")) return null;
  const platform = opts.platform ?? process.platform;
  const trimmed = sourcePath.trim().replace(/^file:\/\//, "");
  const resolved = path.isAbsolute(trimmed) ? trimmed : opts.cwd ? path.resolve(opts.cwd, trimmed) : path.resolve(trimmed);
  const allowedRoots =
    opts.allowedRoots !== undefined
      ? opts.allowedRoots
      : defaultScreenshotAllowedRoots(home, laneId, {
          worktreePath: opts.worktreePath,
          repoRoot: opts.repoRoot,
          platform,
        });
  const confined = resolveConfinedScreenshotSource(resolved, allowedRoots, platform);
  if (!confined) return null;
  const bytes = readRegularBounded(confined, MAX_SCREENSHOT_BYTES);
  if (!bytes) return null;
  return saveLaneScreenshotBytes(home, laneId, bytes, platform);
}

/**
 * Read a lane's stored screenshot from `<home>/evidence/<lane_id>.(png|jpg|webp)` with strict `lane_id` validation,
 * symlink refusal, realpath containment inside `<home>/evidence/`, size cap, and magic-byte Content-Type sniffing.
 */
export function readLaneEvidenceImage(
  home: string,
  laneId: string,
  opts: { platform?: NodeJS.Platform; preferredPath?: string | null } = {},
): { bytes: Buffer; mime: EvidenceMime; ext: EvidenceExt } | null {
  if (!isSafeLaneId(laneId) || typeof home !== "string" || !home.trim() || home.includes("\0")) return null;
  const platform = opts.platform ?? process.platform;
  const evidenceDir = path.join(path.resolve(home), "evidence");
  const dirStat = fs.lstatSync(evidenceDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;

  let evidenceReal: string;
  try {
    evidenceReal = fs.realpathSync(evidenceDir);
  } catch {
    return null;
  }

  // Order extensions with preferredPath's extension first if it matches `<laneId>.<ext>`.
  const order: EvidenceExt[] = [...EVIDENCE_EXTENSIONS];
  if (typeof opts.preferredPath === "string" && opts.preferredPath) {
    const base = path.basename(opts.preferredPath);
    for (const ext of EVIDENCE_EXTENSIONS) {
      if (base === `${laneId}.${ext}`) {
        const idx = order.indexOf(ext);
        if (idx > 0) {
          order.splice(idx, 1);
          order.unshift(ext);
        }
        break;
      }
    }
  }

  for (const ext of order) {
    const candidate = path.join(evidenceReal, `${laneId}.${ext}`);
    if (path.dirname(candidate) !== evidenceReal) continue;
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!st) continue;
    // Refuse symlinks or non-regular files immediately (never fall through to another extension for a tampered entry).
    if (st.isSymbolicLink() || !st.isFile()) return null;
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    if (!isContained(evidenceReal, realCandidate, platform) || path.basename(realCandidate) !== `${laneId}.${ext}`) {
      return null;
    }
    const bytes = readRegularBounded(realCandidate, MAX_SCREENSHOT_BYTES);
    if (!bytes) return null;
    const magic = sniffImageMagic(bytes);
    if (!magic) return null;
    return { bytes, mime: magic.mime, ext: magic.ext };
  }

  return null;
}

// ---- Payload parsers for chrome-devtools PostToolUse ----------------------------------------------------------------

/** Extract a safe pathname-only route (e.g. `/app/inbox`) from a URL or path string; drops host, query, and hash. */
export function sanitizeRoute(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripUnsafeText(raw, false).trim();
  if (!cleaned) return null;
  let pathname: string | null = null;
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      pathname = new URL(cleaned).pathname;
    } catch {
      return null;
    }
  } else if (cleaned.startsWith("/")) {
    pathname = cleaned.split(/[?#\s]/)[0] ?? null;
  }
  if (!pathname || !pathname.startsWith("/")) return null;
  // Drop machine-local filesystem paths accidentally passed as a route (e.g. home, tmp, var, opt roots).
  if (/^\/(?:Users|home|private|tmp|var|etc|opt|usr|Applications)\//i.test(pathname)) return null;
  const safe = scrubPrefix(pathname.replace(/\/{2,}/g, "/"), MAX_ROUTE_CHARS * 2).trim();
  if (!safe.startsWith("/")) return null;
  return safe.length <= MAX_ROUTE_CHARS ? safe : safe.slice(0, MAX_ROUTE_CHARS);
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Try to parse structured JSON payloads from an MCP response (direct object/array or JSON inside content[].text). */
function structuredPayload(resp: unknown): unknown {
  if (resp == null) return null;
  if (typeof resp === "string") {
    const trimmed = resp.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (Array.isArray(resp)) {
    // MCP content block array: [{ type: "text", text: "..." }, ...]
    const isContentBlocks = resp.every((x) => {
      const o = asObj(x);
      return o !== null && typeof o.type === "string" && (o.type === "text" || o.type === "image" || o.type === "resource");
    });
    if (isContentBlocks && resp.length > 0) {
      for (const block of resp) {
        const o = asObj(block);
        if (o?.type === "text" && typeof o.text === "string") {
          const parsed = structuredPayload(o.text);
          if (parsed !== null) return parsed;
        }
      }
      return null;
    }
    return resp;
  }
  const obj = asObj(resp);
  if (!obj) return null;
  if (Array.isArray(obj.content)) {
    const fromBlocks = structuredPayload(obj.content);
    if (fromBlocks !== null) return fromBlocks;
  }
  if (typeof obj.output === "string") {
    const fromOut = structuredPayload(obj.output);
    if (fromOut !== null) return fromOut;
  }
  if (typeof obj.result === "string") {
    const fromRes = structuredPayload(obj.result);
    if (fromRes !== null) return fromRes;
  }
  return obj;
}

function extractRouteFromObj(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  for (const key of ["route", "pageUrl", "page_url", "url", "href", "pathname"]) {
    const r = sanitizeRoute(obj[key]);
    if (r) return r;
  }
  return null;
}

function extractRouteFromText(text: string): string | null {
  if (!text) return null;
  const urlMatch = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(\/[^\s"'<>)\]}?#]*)/i.exec(text);
  if (urlMatch) {
    const r = sanitizeRoute(urlMatch[1]);
    if (r) return r;
  }
  const routeMatch = /\b(?:route|page|url)\s*[:=]\s*["']?(https?:\/\/[^\s"'<>)\]}]+|\/[^\s"'<>)\]}?#]+)/i.exec(text);
  if (routeMatch) {
    const r = sanitizeRoute(routeMatch[1]);
    if (r) return r;
  }
  return null;
}

function extractRoute(toolInput: unknown, toolResponse: unknown, text: string): string | null {
  const fromInput = extractRouteFromObj(asObj(toolInput));
  if (fromInput) return fromInput;
  const struct = structuredPayload(toolResponse);
  const fromRespObj = extractRouteFromObj(asObj(struct));
  if (fromRespObj) return fromRespObj;
  if (Array.isArray(struct)) {
    for (const item of struct) {
      const r = extractRouteFromObj(asObj(item));
      if (r) return r;
    }
  } else if (asObj(struct)) {
    const s = asObj(struct)!;
    for (const listKey of ["requests", "network_requests", "messages", "console_messages", "items"]) {
      const list = s[listKey];
      if (Array.isArray(list)) {
        for (const item of list) {
          const r = extractRouteFromObj(asObj(item));
          if (r) return r;
        }
      }
    }
  }
  return extractRouteFromText(text);
}

/** Parse a `chrome-devtools` `list_console_messages` PostToolUse payload. */
export function parseConsoleMessagesPayload(toolInput: unknown, toolResponse: unknown): ParsedConsoleEvidence {
  const text = outputText(toolResponse);
  const route = extractRoute(toolInput, toolResponse, text);
  const struct = structuredPayload(toolResponse);

  const countList = (items: unknown[]): number => {
    let errors = 0;
    for (const entry of items) {
      const o = asObj(entry);
      if (!o) continue;
      const lvl = String(o.level ?? o.type ?? o.severity ?? "").toLowerCase().trim();
      if (lvl === "error" || lvl === "exception" || lvl === "uncaught" || lvl === "pageerror" || o.isError === true) {
        errors++;
      }
    }
    return errors;
  };

  if (Array.isArray(struct)) {
    return { console_errors: countList(struct), route };
  }
  const obj = asObj(struct);
  if (obj) {
    if (typeof obj.console_errors === "number" && Number.isInteger(obj.console_errors) && obj.console_errors >= 0) {
      return { console_errors: obj.console_errors, route };
    }
    for (const key of ["messages", "console_messages", "items", "entries"]) {
      if (Array.isArray(obj[key])) {
        return { console_errors: countList(obj[key] as unknown[]), route };
      }
    }
  }

  // Fallback: text format from chrome-devtools-mcp (e.g. `msgid=1 [error] ...`, `[ERROR] ...`, `error: ...`).
  if (!text || /\bno console messages\b|<no console messages>|\bshowing 0 of 0\b/i.test(text)) {
    return { console_errors: 0, route };
  }
  let errors = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:msgid=\d+\s+)?\[(?:error|exception|pageerror)\]/i.test(line)) {
      errors++;
    } else if (/^(?:console\.)?error\s*:/i.test(line)) {
      errors++;
    } else if (/^level\s*[:=]\s*(?:error|exception)\b/i.test(line)) {
      errors++;
    }
  }
  return { console_errors: errors, route };
}

function isStatus5xx(val: unknown): boolean {
  if (typeof val === "number" && Number.isInteger(val)) return val >= 500 && val <= 599;
  if (typeof val === "string") {
    const m = /^\s*(5\d\d)\b/.exec(val);
    return m !== null;
  }
  return false;
}

/** Parse a `chrome-devtools` `list_network_requests` PostToolUse payload. */
export function parseNetworkRequestsPayload(toolInput: unknown, toolResponse: unknown): ParsedNetworkEvidence {
  const text = outputText(toolResponse);
  const route = extractRoute(toolInput, toolResponse, text);
  const struct = structuredPayload(toolResponse);

  const countList = (items: unknown[]): number => {
    let n = 0;
    for (const entry of items) {
      const o = asObj(entry);
      if (!o) continue;
      if (
        isStatus5xx(o.status) ||
        isStatus5xx(o.statusCode) ||
        isStatus5xx(o.status_code) ||
        isStatus5xx(o.responseStatus) ||
        isStatus5xx(asObj(o.response)?.status)
      ) {
        n++;
      }
    }
    return n;
  };

  if (Array.isArray(struct)) {
    return { network_5xx: countList(struct), route };
  }
  const obj = asObj(struct);
  if (obj) {
    if (typeof obj.network_5xx === "number" && Number.isInteger(obj.network_5xx) && obj.network_5xx >= 0) {
      return { network_5xx: obj.network_5xx, route };
    }
    for (const key of ["requests", "network_requests", "items", "entries"]) {
      if (Array.isArray(obj[key])) {
        return { network_5xx: countList(obj[key] as unknown[]), route };
      }
    }
  }

  // Fallback: text format from chrome-devtools-mcp (e.g. `reqid=1 GET http://127.0.0.1:24100/api [500]`, `[failed - 503]`, `status=502`).
  if (!text || /\bno network requests\b|<no network requests>|\bshowing 0 of 0\b/i.test(text)) {
    return { network_5xx: 0, route };
  }
  let n = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /\[(?:[^\]]*\b)?5\d\d(?:\s+[^\]]*)?\]/.test(line) ||
      /\bstatus(?:_code|Code)?\s*[:=]\s*5\d\d\b/i.test(line) ||
      /\bHTTP(?:\/[\d.]+)?\s+5\d\d\b/i.test(line) ||
      /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+5\d\d(?:\b|$)/.test(line) ||
      /->\s*5\d\d\b/.test(line)
    ) {
      n++;
    }
  }
  return { network_5xx: n, route };
}

function findInlineImageBytes(resp: unknown): Buffer | null {
  const blocks = Array.isArray(resp) ? resp : Array.isArray(asObj(resp)?.content) ? (asObj(resp)!.content as unknown[]) : [];
  for (const b of blocks) {
    const o = asObj(b);
    if (!o || o.type !== "image" || typeof o.data !== "string" || !o.data.trim()) continue;
    // Bound base64 length before decoding so an oversized payload is rejected cheaply.
    const maxB64 = Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 16;
    if (o.data.length > maxB64) return null;
    try {
      const buf = Buffer.from(o.data, "base64");
      if (buf.length > 0 && buf.length <= MAX_SCREENSHOT_BYTES && sniffImageMagic(buf)) return buf;
    } catch {
      return null;
    }
  }
  return null;
}

/** Parse a `chrome-devtools` `take_screenshot` PostToolUse payload for a local image path (or inline image block). */
export function parseScreenshotPayload(toolInput: unknown, toolResponse: unknown): ParsedScreenshotEvidence {
  const text = outputText(toolResponse);
  const route = extractRoute(toolInput, toolResponse, text);
  const inputObj = asObj(toolInput);
  const respObj = asObj(structuredPayload(toolResponse)) ?? asObj(toolResponse);

  const pickPath = (obj: Record<string, unknown> | null): string | null => {
    if (!obj) return null;
    for (const k of ["filePath", "file_path", "path", "outputPath", "output_path", "screenshot_path", "saved_to", "filename"]) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  };

  let file_path = pickPath(respObj) ?? pickPath(inputObj);
  if (!file_path && text) {
    const m = /(?:saved(?:\s+screenshot)?\s+to|screenshot(?:\s+saved)?\s*(?:at|to|:))\s*["']?([^\s"'\r\n]+?\.(?:png|jpe?g|webp))["']?/i.exec(text);
    if (m) file_path = m[1];
  }

  const inline_bytes = file_path ? null : findInlineImageBytes(toolResponse);
  return { file_path, inline_bytes, route };
}

// ---- Ledger CRUD (sole writer of `lane_ui_evidence`) ----------------------------------------------------------------

function toRow(r: Record<string, unknown> | undefined): LaneUiEvidenceRow | null {
  if (!r) return null;
  return {
    lane_id: String(r.lane_id),
    mission_id: r.mission_id == null ? null : String(r.mission_id),
    route: r.route == null ? null : String(r.route),
    console_errors: Math.max(0, Number(r.console_errors) || 0),
    network_5xx: Math.max(0, Number(r.network_5xx) || 0),
    screenshot_path: r.screenshot_path == null ? null : String(r.screenshot_path),
    observed_at: Number(r.observed_at) || 0,
    stale: Number(r.stale) === 1 ? 1 : 0,
  };
}

/** Read one lane's UI evidence row (null if missing or on a v14 read-only ledger lacking the table). */
export function getLaneUiEvidence(db: Db, laneId: string): LaneUiEvidenceRow | null {
  if (!isSafeLaneId(laneId) || !tableFlags(db).evidence) return null;
  const r = stmt(
    db,
    "SELECT lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale FROM lane_ui_evidence WHERE lane_id = ?",
  ).get(laneId) as Record<string, unknown> | undefined;
  return toRow(r);
}

/** List UI evidence rows for a mission, newest observed first (empty array on v14 read-only ledgers). */
export function listMissionUiEvidence(db: Db, missionId: string, limit = 8): LaneUiEvidenceRow[] {
  if (typeof missionId !== "string" || !missionId || !tableFlags(db).evidence) return [];
  const cap = Math.max(1, Math.min(50, Math.floor(limit)));
  const rows = stmt(
    db,
    "SELECT lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale FROM lane_ui_evidence WHERE mission_id = ? ORDER BY observed_at DESC, lane_id ASC LIMIT ?",
  ).all(missionId, cap) as Record<string, unknown>[];
  return rows.map((r) => toRow(r)!).filter(Boolean);
}

export interface RecordLaneUiEvidencePatch {
  readonly lane_id: string;
  readonly mission_id?: string | null;
  readonly route?: string | null;
  readonly console_errors?: number;
  readonly network_5xx?: number;
  readonly screenshot_path?: string | null;
  readonly observed_at: number;
}

/**
 * Sole writer for inserting/updating a `lane_ui_evidence` row.
 * When the existing row was marked stale (files edited since last UI check), starting a fresh post-edit check resets
 * `stale = 0` and clears pre-edit fields not observed by this call so old pre-edit screenshots or counts are never
 * misrepresented as fresh post-edit evidence. Within a fresh post-edit cycle, console, network, and screenshot checks
 * merge cleanly in any order.
 */
export function upsertLaneUiEvidence(db: Db, patch: RecordLaneUiEvidencePatch): LaneUiEvidenceRow | null {
  if (!tableFlags(db).evidence || !isSafeLaneId(patch.lane_id)) return null;
  const observedAt = Math.floor(patch.observed_at);
  return tx(db, () => {
    const existing = getLaneUiEvidence(db, patch.lane_id);
    // Do not let an older out-of-order observation overwrite a newer one.
    if (existing && observedAt < existing.observed_at) return existing;

    const resetFromStale = existing !== null && existing.stale === 1;
    const mission_id = patch.mission_id ?? existing?.mission_id ?? null;
    const route = patch.route ?? (resetFromStale ? null : existing?.route ?? null);
    const console_errors =
      patch.console_errors !== undefined
        ? Math.max(0, Math.floor(patch.console_errors))
        : resetFromStale
          ? 0
          : (existing?.console_errors ?? 0);
    const network_5xx =
      patch.network_5xx !== undefined
        ? Math.max(0, Math.floor(patch.network_5xx))
        : resetFromStale
          ? 0
          : (existing?.network_5xx ?? 0);
    const screenshot_path =
      patch.screenshot_path !== undefined
        ? patch.screenshot_path
        : resetFromStale
          ? null
          : (existing?.screenshot_path ?? null);

    stmt(
      db,
      `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(lane_id) DO UPDATE SET
         mission_id = excluded.mission_id,
         route = excluded.route,
         console_errors = excluded.console_errors,
         network_5xx = excluded.network_5xx,
         screenshot_path = excluded.screenshot_path,
         observed_at = excluded.observed_at,
         stale = 0`,
    ).run(patch.lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observedAt);

    return {
      lane_id: patch.lane_id,
      mission_id,
      route,
      console_errors,
      network_5xx,
      screenshot_path,
      observed_at: observedAt,
      stale: 0,
    };
  });
}

/** Mark one lane's UI evidence as stale (`stale = 1`). Returns true if a fresh row was flipped. */
export function markLaneUiEvidenceStale(db: Db, laneId: string): boolean {
  if (!tableFlags(db).evidence || !isSafeLaneId(laneId)) return false;
  return Number(stmt(db, "UPDATE lane_ui_evidence SET stale = 1 WHERE lane_id = ? AND stale = 0").run(laneId).changes) > 0;
}

/**
 * Sole writer of `lane_ui_evidence.lane_id` when a lane leaves the live set (`landLane`/`dropLane` `onRetired` hook).
 * Moves the row to the retired id so a later lane reusing `ln_<name>` starts clean.
 */
export function relinkRetiredLaneUiEvidence(db: Db, old_lane_id: string, retired_lane_id: string): number {
  if (!old_lane_id || !retired_lane_id || old_lane_id === retired_lane_id) return 0;
  if (!tableFlags(db).evidence) return 0;
  return Number(stmt(db, "UPDATE lane_ui_evidence SET lane_id = ? WHERE lane_id = ?").run(retired_lane_id, old_lane_id).changes);
}

// ---- Lane resolution for passive hook / ingest wiring ---------------------------------------------------------------

function missionRepoRoot(db: Db, missionId: string | null): string | null {
  if (!missionId || !hasTable(db, "missions")) return null;
  const row = stmt(db, "SELECT repo_root FROM missions WHERE mission_id = ?").get(missionId) as { repo_root: string | null } | undefined;
  return typeof row?.repo_root === "string" && row.repo_root ? row.repo_root : null;
}

function lanePathsById(db: Db, laneId: string): { worktree_path: string | null; repo_root: string | null } {
  if (!isSafeLaneId(laneId) || !hasTable(db, "lanes")) return { worktree_path: null, repo_root: null };
  const row = stmt(db, "SELECT worktree_path, repo_root FROM lanes WHERE lane_id = ?").get(laneId) as
    | { worktree_path: string | null; repo_root: string | null }
    | undefined;
  return {
    worktree_path: typeof row?.worktree_path === "string" && row.worktree_path ? row.worktree_path : null,
    repo_root: typeof row?.repo_root === "string" && row.repo_root ? row.repo_root : null,
  };
}

function resolveLaneForSession(
  db: Db,
  ctx: { session_id: string; mission_id?: string | null; cwd?: string | null; repo_root?: string | null; target?: string | null },
): { lane_id: string; mission_id: string | null; worktree_path: string | null; repo_root: string | null } | null {
  // 1. Target path inside a live lane worktree (most specific for file edits).
  if (ctx.target && path.isAbsolute(ctx.target)) {
    const byTarget = laneForPath(db, ctx.target, process.platform);
    if (byTarget) {
      return {
        lane_id: byTarget.lane_id,
        mission_id: byTarget.mission_id,
        worktree_path: byTarget.worktree_path,
        repo_root: byTarget.repo_root || missionRepoRoot(db, byTarget.mission_id),
      };
    }
  }
  // 2. Session cwd or repo_root inside a live lane worktree.
  for (const p of [ctx.cwd, ctx.repo_root]) {
    if (typeof p === "string" && p) {
      const byPath = laneForPath(db, p, process.platform);
      if (byPath) {
        return {
          lane_id: byPath.lane_id,
          mission_id: byPath.mission_id,
          worktree_path: byPath.worktree_path,
          repo_root: byPath.repo_root || missionRepoRoot(db, byPath.mission_id),
        };
      }
    }
  }
  // 3. Live lane owned by this session.
  const owned = stmt(
    db,
    "SELECT lane_id, mission_id, worktree_path, repo_root FROM lanes WHERE owner_session_id = ? AND status IN ('active','verified') ORDER BY updated_at DESC LIMIT 1",
  ).get(ctx.session_id) as { lane_id: string; mission_id: string; worktree_path: string | null; repo_root: string | null } | undefined;
  if (owned) {
    return {
      lane_id: owned.lane_id,
      mission_id: owned.mission_id,
      worktree_path: owned.worktree_path ?? null,
      repo_root: owned.repo_root || missionRepoRoot(db, owned.mission_id),
    };
  }

  // 4. Launch row linking this session to a lane.
  if (tableFlags(db).launches) {
    const launched = stmt(
      db,
      "SELECT lane_id, mission_id FROM launches WHERE session_id = ? AND lane_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    ).get(ctx.session_id) as { lane_id: string; mission_id: string | null } | undefined;
    if (launched && isSafeLaneId(launched.lane_id)) {
      const paths = lanePathsById(db, launched.lane_id);
      return {
        lane_id: launched.lane_id,
        mission_id: launched.mission_id,
        worktree_path: paths.worktree_path,
        repo_root: paths.repo_root || missionRepoRoot(db, launched.mission_id),
      };
    }
  }
  return null;
}

/**
 * Passive PostToolUse capture for `chrome-devtools` MCP calls.
 * Never runs any browser, dev server, or test command (D2).
 */
export function captureDevtoolsPostToolUse(
  db: Db,
  home: string | null,
  input: {
    session_id: string;
    mission_id?: string | null;
    cwd?: string | null;
    repo_root?: string | null;
    tool_name: string | null | undefined;
    tool_input: unknown;
    tool_response: unknown;
  },
  now = Date.now(),
): LaneUiEvidenceRow | null {
  if (!tableFlags(db).evidence) return null;
  const matched = matchDevtoolsTool(input.tool_name, input.tool_input);
  if (!matched) return null;

  const lane = resolveLaneForSession(db, {
    session_id: input.session_id,
    mission_id: input.mission_id,
    cwd: input.cwd,
    repo_root: input.repo_root,
  });
  if (!lane || !isSafeLaneId(lane.lane_id)) return null;

  const mission_id = lane.mission_id ?? input.mission_id ?? null;

  switch (matched.kind) {
    case "list_console_messages": {
      const parsed = parseConsoleMessagesPayload(matched.args, input.tool_response);
      return upsertLaneUiEvidence(db, {
        lane_id: lane.lane_id,
        mission_id,
        route: parsed.route,
        console_errors: parsed.console_errors,
        observed_at: now,
      });
    }
    case "list_network_requests": {
      const parsed = parseNetworkRequestsPayload(matched.args, input.tool_response);
      return upsertLaneUiEvidence(db, {
        lane_id: lane.lane_id,
        mission_id,
        route: parsed.route,
        network_5xx: parsed.network_5xx,
        observed_at: now,
      });
    }
    case "take_screenshot": {
      const parsed = parseScreenshotPayload(matched.args, input.tool_response);
      let savedPath: string | null = null;
      if (home) {
        if (parsed.file_path) {
          const copied = copyLaneScreenshot(home, lane.lane_id, parsed.file_path, {
            cwd: input.cwd ?? lane.worktree_path ?? input.repo_root,
            worktreePath: lane.worktree_path,
            repoRoot: lane.repo_root ?? input.repo_root,
          });
          savedPath = copied?.path ?? null;
        } else if (parsed.inline_bytes) {
          const saved = saveLaneScreenshotBytes(home, lane.lane_id, parsed.inline_bytes);
          savedPath = saved?.path ?? null;
        }
      }
      if (!savedPath && !parsed.route) return null;
      return upsertLaneUiEvidence(db, {
        lane_id: lane.lane_id,
        mission_id,
        route: parsed.route,
        ...(savedPath !== null ? { screenshot_path: savedPath } : {}),
        observed_at: now,
      });
    }
  }
}

/**
 * Mark `lane_ui_evidence.stale = 1` whenever a code `file_edit` occurs in that lane.
 * Fast path: returns immediately for non-code files or ledgers without `lane_ui_evidence`.
 */
export function markUiEvidenceStaleForEdit(
  db: Db,
  ev: { session_id: string; cwd?: string | null; repo_root?: string | null; target: string | null },
): boolean {
  if (!tableFlags(db).evidence) return false;
  if (!ev.target || !isCodeFile(ev.target)) return false;
  const lane = resolveLaneForSession(db, {
    session_id: ev.session_id,
    cwd: ev.cwd,
    repo_root: ev.repo_root,
    target: ev.target,
  });
  if (!lane) return false;
  return markLaneUiEvidenceStale(db, lane.lane_id);
}

/** Check whether any code edit occurred in a lane after `observed_at` (defense-in-depth staleness check). */
export function hasCodeEditAfterEvidence(db: Db, ev: LaneUiEvidenceRow): boolean {
  if (ev.stale === 1) return true;
  if (!hasTable(db, "lanes")) return false;
  const lane = stmt(db, "SELECT worktree_path FROM lanes WHERE lane_id = ?").get(ev.lane_id) as { worktree_path: string } | undefined;
  if (!lane?.worktree_path) return false;
  const forms = new Set<string>();
  const add = (p: string | null) => {
    if (!p) return;
    const t = p.replace(/[\\/]+$/, "");
    if (!t) return;
    forms.add(t);
    if (/^\/private\/(var|tmp|etc)(\/|$)/.test(t)) forms.add(t.slice("/private".length));
    else if (/^\/(var|tmp|etc)(\/|$)/.test(t)) forms.add(`/private${t}`);
  };
  add(lane.worktree_path);
  try {
    add(fs.realpathSync.native(lane.worktree_path));
  } catch {
    /* synthetic or removed worktree */
  }
  const sql = `SELECT 1 FROM exec_events WHERE kind = 'file_edit' AND ts > ? AND status IN ('ok','unconfirmed') AND target >= ? AND target < ? AND ${codeFileSql()} LIMIT 1`;
  for (const wt of forms) {
    const win = /^[A-Za-z]:[\\/]/.test(wt) || wt.startsWith("\\\\");
    const prefixes = win ? [`${wt.replace(/\//g, "\\")}\\`, `${wt.replace(/\\/g, "/")}/`] : [`${wt}/`];
    for (const prefix of prefixes) {
      const sep = prefix.charCodeAt(prefix.length - 1);
      const end = prefix.slice(0, -1) + String.fromCharCode(sep + 1);
      if (stmt(db, sql).get(ev.observed_at, prefix, end) !== undefined) return true;
    }
  }
  return false;
}

// ---- Honest UI evidence formatting ----------------------------------------------------------------------------------

function clockHhMm(ms: number, utc: boolean): string {
  const d = new Date(ms);
  const h = utc ? d.getUTCHours() : d.getHours();
  const m = utc ? d.getUTCMinutes() : d.getMinutes();
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function countLabel(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Honest summary of passive UI evidence. Never claims "UI verified bug-free".
 * Examples:
 *   - Fresh: "0 console errors, 0 5xx responses observed on /app at 14:32 after last edit"
 *   - Stale: "stale: files edited since last UI check (last: 0 console errors, 0 5xx responses on /app at 14:32)"
 */
export function formatUiEvidenceSummary(
  ev: Pick<LaneUiEvidenceRow, "route" | "console_errors" | "network_5xx" | "observed_at" | "stale">,
  opts: { utc?: boolean } = {},
): string {
  const consolePart = countLabel(Math.max(0, Math.floor(ev.console_errors)), "console error", "console errors");
  const netPart = `${Math.max(0, Math.floor(ev.network_5xx))} 5xx ${ev.network_5xx === 1 ? "response" : "responses"}`;
  const route = ev.route ? sanitizeRoute(ev.route) : null;
  const routePart = route ? ` on ${route}` : "";
  const hhmm = clockHhMm(ev.observed_at, opts.utc === true);
  if (ev.stale === 1) {
    return `stale: files edited since last UI check (last: ${consolePart}, ${netPart}${routePart} at ${hhmm})`;
  }
  return `${consolePart}, ${netPart} observed${routePart} at ${hhmm} after last edit`;
}

/**
 * Concise honest PR receipt line for fresh UI evidence (never includes screenshot file paths or uploads).
 * Returns null if evidence is stale.
 */
export function formatPrUiCheckLine(
  ev: Pick<LaneUiEvidenceRow, "route" | "console_errors" | "network_5xx" | "stale">,
): string | null {
  if (ev.stale === 1) return null;
  const consolePart = countLabel(Math.max(0, Math.floor(ev.console_errors)), "console error", "console errors");
  const netPart = `${Math.max(0, Math.floor(ev.network_5xx))} 5xx ${ev.network_5xx === 1 ? "response" : "responses"}`;
  const route = ev.route ? sanitizeRoute(ev.route) : null;
  const routePart = route ? ` on ${route}` : "";
  return `UI check: ${consolePart}, ${netPart} observed${routePart} after last edit`;
}

/**
 * Evaluate passive UI evidence for a lane or mission (read-only).
 * Never executes tests, dev servers, or browser automation (D2).
 */
export function evaluateUiEvidence(
  db: Db,
  ref: { lane_id?: string | null; mission_id?: string | null },
  opts: { utc?: boolean } = {},
): UiEvidenceVerdict | null {
  if (!tableFlags(db).evidence) return null;
  let row: LaneUiEvidenceRow | null = null;
  if (ref.lane_id) row = getLaneUiEvidence(db, ref.lane_id);
  else if (ref.mission_id) row = listMissionUiEvidence(db, ref.mission_id, 1)[0] ?? null;
  if (!row) return null;

  const stale = row.stale === 1 || hasCodeEditAfterEvidence(db, row);
  const effective: LaneUiEvidenceRow = stale ? { ...row, stale: 1 } : row;
  const status: UiEvidenceVerdict["status"] = stale
    ? "stale"
    : effective.console_errors > 0 || effective.network_5xx > 0
      ? "issues_observed"
      : "clean_observed";
  return {
    lane_id: effective.lane_id,
    mission_id: effective.mission_id,
    route: effective.route,
    console_errors: effective.console_errors,
    network_5xx: effective.network_5xx,
    has_screenshot: typeof effective.screenshot_path === "string" && effective.screenshot_path.length > 0,
    observed_at: effective.observed_at,
    stale,
    status,
    summary: formatUiEvidenceSummary(effective, opts),
  };
}

/** Return the newest fresh UI evidence row for a mission inside `[from, to)`, or null. */
export function latestFreshMissionUiEvidence(
  db: Db,
  missionId: string,
  window: { from: number; to: number },
): LaneUiEvidenceRow | null {
  const rows = listMissionUiEvidence(db, missionId, 10);
  for (const row of rows) {
    if (row.stale === 1) continue;
    if (row.observed_at < window.from || row.observed_at >= window.to) continue;
    if (hasCodeEditAfterEvidence(db, row)) continue;
    return row;
  }
  return null;
}
