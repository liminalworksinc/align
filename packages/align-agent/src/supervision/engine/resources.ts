// Resources guard (spec 5.6 items 1 and 2): frontier-model spend coming from temp folders in the last day, free disk
// space, and, only when the disk is low, the regenerable cache folders in recently used repositories. align-d writes
// one snapshot every RESOURCES_INTERVAL_MS (window_key 'resources' in audit_snapshots); align audit, align clean
// --preview and the MCP audit read the newest one. Nothing here deletes anything or runs a program: the cache scan
// uses lstat and opendir only, never follows a symlink and never leaves the folder it scans.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { hasTable, stmt } from "../db/open.ts";
import type { DiskStatus, PlatformAdapter } from "../platform/os.ts";
import { modelTier } from "../spend/tiers.ts";
import { DAY } from "../time.ts";
import { focusKey, safeLabel } from "./attribution.ts";
import { TEMP_BURN_USD_PER_DAY } from "./mc-thresholds.ts";

export type CacheKind = ".next" | "dist" | "target" | "__pycache__" | "node_modules/.cache";

export interface CacheFinding {
  /** "<repo folder name>/<path inside it>", safe to print (safeLabel). */
  label: string;
  /** Absolute path of the cache folder. */
  path: string;
  /** The scanned folder it was found in. */
  root: string;
  kind: CacheKind;
  /** Sum of the sizes of the regular files inside (at least, when the scan was partial). */
  bytes: number;
  files: number;
  /** A .git entry exists in the folder holding the cache or in one of its parents, so git may track some of it. */
  in_git_worktree: boolean;
  /** The nearest folder above the cache that holds a .git entry, or null. */
  git_root: string | null;
}

export interface CacheScan {
  /** Sum of every finding's bytes, including findings left out of a stored snapshot. */
  total_bytes: number;
  /** Largest first. */
  findings: CacheFinding[];
  /** A budget (entries, time) or a stop request ended the scan with work left: sizes are "at least". */
  partial: boolean;
  /** Roots that existed as real folders and were scanned. */
  scanned_roots: number;
  /** Folder entries examined. */
  entries: number;
  /** Folders that could not be opened (permissions, vanished). */
  unreadable: number;
  elapsed_ms: number;
  /** Findings dropped from a stored snapshot to keep it small (smallest first), and their bytes. */
  omitted_findings?: number;
  omitted_bytes?: number;
}

export interface TempBurn {
  /** The temp group, for example "temp/verifier", safe to print (safeLabel). */
  label: string;
  /** The model (as the ledger names it) with the most spend in the group. */
  model: string;
  tier: "frontier";
  /** Frontier-model spend in the last 24 hours, in US dollars, not rounded. */
  usd_24h: number;
  /** Distinct sessions that spent it. */
  sessions: number;
}

export interface ResourcesSnapshot {
  version: 1;
  at: number;
  disk: DiskStatus | null;
  /** Null unless the disk was low when the snapshot was taken. */
  caches: CacheScan | null;
  temp_burn: TempBurn[];
}

/** The parts of fs.Stats the scan reads. */
export interface ScanStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number | bigint;
  dev?: number | bigint;
  ino?: number | bigint;
  nlink?: number | bigint;
}

/** The parts of fs.Dirent the scan reads. Types come from the directory listing, so a symlink is never followed. */
export interface ScanDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ScanCachesOptions {
  /** Stop after this long (default CACHE_SCAN_BUDGET_MS). */
  budgetMs?: number;
  /** Stop after examining this many folder entries (default CACHE_SCAN_MAX_ENTRIES). */
  maxEntries?: number;
  /** Default fs.promises.lstat. */
  lstat?: (p: string) => Promise<ScanStat>;
  /** Default fs.promises.opendir. Iterating to the end, or stopping early, closes the folder. */
  opendir?: (p: string) => Promise<AsyncIterable<ScanDirent>>;
  /** Stops the scan early (partial: true), for example when align-d shuts down. */
  signal?: AbortSignal;
  /** Milliseconds clock for the time budget (default performance.now). */
  clock?: () => number;
  /** Path rules for joining and comparing (default node:path for this OS). */
  pathApi?: typeof path.posix | typeof path.win32;
  /**
   * Comparison key for roots (PlatformAdapter.pathKey). On darwin and win32 two spellings that differ only in case, such
   * as C:\code\repo-a and c:\code\repo-a, name one folder, so the key folds case there. Default: the resolved path.
   */
  pathKey?: (p: string) => string;
  /**
   * The person's home folder. It and every folder above it are never scanned as a root, nor is a file system root ("/",
   * "C:\\"). A home folder that is itself a git repository (dotfiles kept in ~/.git) gives every session started in a
   * folder under home that is not a repository a repo_root of home; scanning that root would walk Documents, Library or
   * AppData and report application data as build caches, and would swallow every repository inside home. Dropping it
   * keeps those repositories' own roots. Default: no home check (file system roots are still dropped).
   */
  home?: string;
}

export interface ResourcesOptions extends Omit<ScanCachesOptions, "budgetMs" | "pathApi" | "pathKey" | "home"> {
  /** The home folder whose disk is checked (default the platform adapter's home). */
  home?: string;
  /** Time budget of the cache scan (default CACHE_SCAN_BUDGET_MS). */
  scanBudgetMs?: number;
  /** Scan these folders instead of the repositories used in the last 30 days. */
  roots?: string[];
}

export const CACHE_SCAN_BUDGET_MS = 2_000;
export const CACHE_SCAN_MAX_ENTRIES = 200_000;
/** Repositories scanned for caches: used in the last CACHE_ROOT_ACTIVE_MS, at most CACHE_ROOT_MAX of them. */
export const CACHE_ROOT_ACTIVE_MS = 30 * DAY;
export const CACHE_ROOT_MAX = 50;
/** Findings kept in a stored snapshot (largest first); the rest are counted in omitted_findings. */
export const SNAPSHOT_MAX_FINDINGS = 200;
/** The temp burn window. */
export const TEMP_BURN_WINDOW_MS = DAY;
export const RESOURCES_WINDOW_KEY = "resources";

const YIELD_EVERY = 200;
const CACHE_DIRS: ReadonlyMap<string, CacheKind> = new Map([[".next", ".next"], ["dist", "dist"], ["target", "target"], ["__pycache__", "__pycache__"]]);

/** tempBurn's query, parameters (from, to]: exported so a test can check its plan uses the spend_ts index. */
export const TEMP_BURN_SQL = `
    SELECT s.model AS model, s.session_id AS session_id, ses.cwd AS cwd, COALESCE(s.repo_root, ses.repo_root) AS repo_root,
           s.workstream_id AS workstream_id, SUM(s.cost_micros) AS micros
    FROM spend_events s LEFT JOIN sessions ses ON ses.session_id = s.session_id
    WHERE s.ts > ? AND s.ts <= ? AND s.cost_micros > 0
    GROUP BY s.model, s.session_id, ses.cwd, COALESCE(s.repo_root, ses.repo_root), s.workstream_id`;

type TempBurnRow = { model: string; session_id: string | null; cwd: string | null; repo_root: string | null; workstream_id: string | null; micros: number | bigint };

/**
 * Sums for tempBurn, fed one range of spend rows at a time: TEMP_BURN_SQL over (from, to]. The audit feeds it the 24
 * hours in bounded slices with a yield between them (align-d answers hooks on the same thread), and the resources job
 * in one range. Sums add across ranges, so the result does not depend on how the 24 hours were cut.
 */
export class TempBurnTally {
  private readonly tiers = new Map<string, boolean>();
  private readonly groups = new Map<string, { label: string; micros: number; models: Map<string, number>; sessions: Set<string> }>();
  private readonly db: Db;
  private readonly pa: PlatformAdapter;
  constructor(db: Db, pa: PlatformAdapter) {
    this.db = db;
    this.pa = pa;
  }

  /** Add the spend rows with from < ts <= to. */
  add(from: number, to: number): void {
    for (const r of stmt(this.db, TEMP_BURN_SQL).all(from, to) as TempBurnRow[]) {
      let frontier = this.tiers.get(r.model);
      if (frontier === undefined) this.tiers.set(r.model, (frontier = modelTier(r.model) === "frontier"));
      if (!frontier) continue;
      const fk = focusKey({ cwd: r.cwd, repo_root: r.repo_root, workstream_id: r.workstream_id, project_name: null }, this.pa);
      if (!fk.temp) continue;
      const micros = Number(r.micros);
      let g = this.groups.get(fk.key);
      if (!g) this.groups.set(fk.key, (g = { label: fk.label, micros: 0, models: new Map(), sessions: new Set() }));
      g.micros += micros;
      g.models.set(r.model, (g.models.get(r.model) ?? 0) + micros);
      if (r.session_id) g.sessions.add(r.session_id);
    }
  }

  result(): TempBurn[] {
    const limit = TEMP_BURN_USD_PER_DAY * 1e6;
    const out: TempBurn[] = [];
    for (const g of this.groups.values()) {
      if (g.micros <= limit) continue;
      const [model] = [...g.models].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0];
      out.push({ label: g.label, model, tier: "frontier", usd_24h: g.micros / 1e6, sessions: g.sessions.size });
    }
    return out.sort((a, b) => b.usd_24h - a.usd_24h || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  }
}

/**
 * Frontier-tier spend (modelTier) in the 24 hours up to now, per temp folder group (focusKey's temp key, which is
 * tempGroup), for groups above TEMP_BURN_USD_PER_DAY. A row's folder is its session's cwd, else the row's repository.
 * Reads the indexed spend_events.ts range and joins sessions by key. Largest first. Unpriced rows add nothing. One query
 * over the whole 24 hours; the audit cuts the range with TempBurnTally instead.
 */
export function tempBurn(db: Db, now: number, pa: PlatformAdapter): TempBurn[] {
  const t = new TempBurnTally(db, pa);
  t.add(now - TEMP_BURN_WINDOW_MS, now);
  return t.result();
}

/**
 * Regenerable cache folders under each root: .next, dist, target and __pycache__ anywhere, and .cache directly inside
 * any node_modules (nothing else inside node_modules is looked at). Folders are walked breadth first, .git is skipped,
 * a cache folder is sized and not descended into further, and nothing is followed through a symlink: entry types come
 * from the directory listing and sizes from lstat. A root inside another root is scanned once, as part of the outer
 * one. The scan stops at budgetMs or maxEntries (then partial is true and sizes are "at least") and yields to the event
 * loop every 200 entries. Mission folders are not cache findings.
 */
export async function scanCaches(roots: readonly string[], opts: ScanCachesOptions = {}): Promise<CacheScan> {
  const lstat = opts.lstat ?? ((p: string) => fs.promises.lstat(p));
  const opendir = opts.opendir ?? ((p: string) => fs.promises.opendir(p));
  const clock = opts.clock ?? (() => performance.now());
  const api = opts.pathApi ?? path;
  const budgetMs = opts.budgetMs ?? CACHE_SCAN_BUDGET_MS;
  const maxEntries = opts.maxEntries ?? CACHE_SCAN_MAX_ENTRIES;
  const started = clock();
  let entries = 0;
  let partial = false;
  let unreadable = 0;
  let scanned = 0;
  const findings: CacheFinding[] = [];
  const linked = new Set<string>();

  const stopped = (): boolean => {
    if (!partial && (opts.signal?.aborted || entries >= maxEntries || clock() - started >= budgetMs)) partial = true;
    return partial;
  };
  const counted = async (): Promise<void> => {
    if (++entries % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
  };
  /** The entry's type from the listing; an unknown type (some file systems) is asked of lstat. */
  const kindOf = async (full: string, d: ScanDirent): Promise<"dir" | "file" | "other"> => {
    if (d.isDirectory()) return "dir";
    if (d.isFile()) return "file";
    if (d.isSymbolicLink()) return "other";
    try {
      const st = await lstat(full);
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
    } catch {
      return "other";
    }
  };

  /** A folder's entries; a folder that cannot be opened or read to the end counts as unreadable. Stopping early closes it. */
  const listing = async function* (dir: string): AsyncGenerator<ScanDirent> {
    let it: AsyncIterable<ScanDirent>;
    try {
      it = await opendir(dir);
    } catch {
      unreadable++;
      return;
    }
    try {
      for await (const d of it) yield d;
    } catch {
      unreadable++;
    }
  };

  const gitRoots = new Map<string, string | null>();
  /** Nearest folder at or above dir holding a .git entry (folder, file or link), cached per folder. */
  const gitRootOf = async (dir: string): Promise<string | null> => {
    const chain: string[] = [];
    let cur = dir;
    let found: string | null = null;
    for (;;) {
      const known = gitRoots.get(cur);
      if (known !== undefined) {
        found = known;
        break;
      }
      chain.push(cur);
      try {
        await lstat(api.join(cur, ".git"));
        found = cur;
        break;
      } catch {
        /* no .git here */
      }
      const up = api.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    for (const c of chain) gitRoots.set(c, found);
    return found;
  };

  /** Size one cache folder depth first; returns its bytes and file count so far. */
  const size = async (dir: string): Promise<{ bytes: number; files: number }> => {
    let bytes = 0;
    let files = 0;
    const stack = [dir];
    while (stack.length && !stopped()) {
      const cur = stack.pop()!;
      for await (const d of listing(cur)) {
        if (stopped()) break;
        await counted();
        const full = api.join(cur, d.name);
        const kind = await kindOf(full, d);
        if (kind === "dir") stack.push(full);
        else if (kind === "file") {
          try {
            const st = await lstat(full);
            if (!st.isFile()) continue;
            // A file with several hard links counts once.
            if (st.nlink !== undefined && Number(st.nlink) > 1 && st.ino !== undefined) {
              const id = `${st.dev ?? 0}:${st.ino}`;
              if (linked.has(id)) continue;
              linked.add(id);
            }
            bytes += Number(st.size);
            files++;
          } catch {
            /* vanished */
          }
        }
      }
    }
    return { bytes, files };
  };

  const record = async (root: string, full: string, kind: CacheKind): Promise<void> => {
    const { bytes, files } = await size(full);
    const git = await gitRootOf(api.dirname(full));
    const rel = api.relative(root, full).split(api.sep).join("/");
    findings.push({ label: safeLabel(`${api.basename(root) || root}/${rel}`), path: full, root, kind, bytes, files, in_git_worktree: git !== null, git_root: git });
  };

  // Absolute roots only, each folder once (compared by key, so case-only spellings of one folder are one root), and none
  // inside another. The first spelling of a folder is the one scanned and printed.
  const keyOf = opts.pathKey ?? ((p: string) => p);
  const homeKey = opts.home && api.isAbsolute(opts.home) ? keyOf(api.resolve(opts.home)) : null;
  /** A file system root, the home folder, or a folder that holds the home folder. */
  const tooBroad = (r: string): boolean => {
    if (r === api.parse(r).root) return true;
    if (homeKey === null) return false;
    const k = keyOf(r);
    return k === homeKey || homeKey.startsWith(k.endsWith(api.sep) ? k : k + api.sep);
  };
  const resolved = roots.filter((r) => typeof r === "string" && api.isAbsolute(r)).map((r) => api.resolve(r)).filter((r) => !tooBroad(r));
  const byKey = new Map<string, string>();
  for (const r of resolved) {
    const k = keyOf(r);
    if (!byKey.has(k)) byKey.set(k, r);
  }
  const kept: { key: string; root: string }[] = [];
  for (const [key, root] of [...byKey].sort((a, b) => a[0].length - b[0].length)) {
    if (!kept.some((o) => key === o.key || key.startsWith(o.key.endsWith(api.sep) ? o.key : o.key + api.sep))) kept.push({ key, root });
  }
  // Keep the caller's order (most recently used first) among the roots that remain.
  const order = [...byKey.keys()];
  const list = kept.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)).map((k) => k.root);

  for (const root of list) {
    if (stopped()) break;
    try {
      // lstat: a root that is itself a symlink is not followed.
      if (!(await lstat(root)).isDirectory()) continue;
    } catch {
      continue;
    }
    scanned++;
    const queue = [root];
    for (let qi = 0; qi < queue.length && !stopped(); qi++) {
      const dir = queue[qi];
      for await (const d of listing(dir)) {
        if (stopped()) break;
        await counted();
        const full = api.join(dir, d.name);
        if (d.name === ".git" || (await kindOf(full, d)) !== "dir") continue;
        const kind = CACHE_DIRS.get(d.name);
        if (kind) {
          await record(root, full, kind);
          continue;
        }
        if (d.name === "node_modules") {
          const cache = api.join(full, ".cache");
          let isDir = false;
          try {
            isDir = (await lstat(cache)).isDirectory();
          } catch {
            /* no cache folder */
          }
          if (isDir) await record(root, cache, "node_modules/.cache");
          continue;
        }
        queue.push(full);
      }
    }
  }
  findings.sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    total_bytes: findings.reduce((n, f) => n + f.bytes, 0),
    findings,
    partial,
    scanned_roots: scanned,
    entries,
    unreadable,
    elapsed_ms: Math.round(clock() - started),
  };
}

/**
 * scanCaches with this platform's rules: roots compared by pa.pathKey (case-only spellings of one folder are one root
 * on darwin and win32), and the home folder (opts.home, default pa.homeDir()) and every folder above it never a root.
 * Every cache scan in Align (the align-d resources job, align audit, align clean --preview) goes through here.
 */
export function scanCachesOn(pa: PlatformAdapter, roots: readonly string[], opts: Omit<ScanCachesOptions, "pathApi" | "pathKey"> = {}): Promise<CacheScan> {
  return scanCaches(roots, { ...opts, pathApi: pa.pathApi, pathKey: pa.pathKey, home: opts.home ?? pa.homeDir() });
}

/** Repositories used in the last 30 days, most recent first, at most CACHE_ROOT_MAX. */
export function cacheRoots(db: Db, now: number): string[] {
  const rows = stmt(db, `
    SELECT repo_root, MAX(last_active_at) AS at FROM sessions
    WHERE last_active_at >= ? AND repo_root IS NOT NULL AND repo_root <> ''
    GROUP BY repo_root ORDER BY at DESC, repo_root LIMIT ?`)
    .all(now - CACHE_ROOT_ACTIVE_MS, CACHE_ROOT_MAX) as { repo_root: string }[];
  return rows.map((r) => r.repo_root);
}

/**
 * One resources check: temp burn, then disk status, then (only when the disk is low) a bounded cache scan over the
 * repositories used in the last 30 days. Reads only; writeResourcesSnapshot stores the result.
 */
export async function resourcesSnapshot(db: Db, now: number, pa: PlatformAdapter, opts: ResourcesOptions = {}): Promise<ResourcesSnapshot> {
  const temp_burn = tempBurn(db, now, pa);
  const disk = pa.diskStatus(opts.home);
  let caches: CacheScan | null = null;
  if (disk?.low) {
    const { roots: given, scanBudgetMs, home, ...scan } = opts;
    caches = await scanCachesOn(pa, given ?? cacheRoots(db, now), { ...scan, budgetMs: scanBudgetMs ?? CACHE_SCAN_BUDGET_MS, home: home ?? pa.homeDir() });
  }
  return { version: 1, at: now, disk, caches, temp_burn };
}

/** The scan as stored: the SNAPSHOT_MAX_FINDINGS largest findings, the rest counted. */
function trimmed(c: CacheScan): CacheScan {
  if (c.findings.length <= SNAPSHOT_MAX_FINDINGS) return c;
  const rest = c.findings.slice(SNAPSHOT_MAX_FINDINGS);
  return {
    ...c,
    findings: c.findings.slice(0, SNAPSHOT_MAX_FINDINGS),
    omitted_findings: (c.omitted_findings ?? 0) + rest.length,
    omitted_bytes: (c.omitted_bytes ?? 0) + rest.reduce((n, f) => n + f.bytes, 0),
  };
}

/** Store one snapshot: an audit_snapshots row with window_key 'resources'. Returns its id ('au_' + 16 hex). */
export function writeResourcesSnapshot(db: Db, snap: ResourcesSnapshot): string {
  const id = `au_${crypto.randomBytes(8).toString("hex")}`;
  const stored: ResourcesSnapshot = { ...snap, caches: snap.caches ? trimmed(snap.caches) : null };
  stmt(db, "INSERT INTO audit_snapshots (snapshot_id, window_key, from_ts, to_ts, summary_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, RESOURCES_WINDOW_KEY, snap.at - TEMP_BURN_WINDOW_MS, snap.at, JSON.stringify(stored), snap.at);
  return id;
}

// ---- reading a stored snapshot back --------------------------------------------------------------------------------
//
// A snapshot row is JSON in align.db, which any program running as the person can write. Its text reaches a terminal
// (align audit, align clean --preview) and a model (align_audit), so it is rebuilt field by field: known keys only,
// numbers finite and not negative, booleans real booleans, kinds from the fixed list, labels through safeLabel again,
// and paths, roots and model names with no control or invisible format characters (an entry that has them is dropped,
// because a cleaned path would name a different folder).

type Json = Record<string, unknown>;
const CACHE_KINDS: ReadonlySet<string> = new Set<CacheKind>([".next", "dist", "target", "__pycache__", "node_modules/.cache"]);
const objectOf = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const cleanText = (v: unknown, max = 4096): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\p{Cc}\p{Cf}]/u.test(v) ? v : null;

function diskFrom(v: unknown): DiskStatus | null {
  const d = objectOf(v);
  if (!d) return null;
  const root = cleanText(d.root);
  const total = count(d.total_bytes);
  const free = count(d.free_bytes);
  const pct = count(d.free_pct);
  if (root === null || total === null || free === null || pct === null || pct > 100 || typeof d.low !== "boolean") return null;
  return { root, total_bytes: total, free_bytes: free, free_pct: pct, low: d.low };
}

function findingFrom(v: unknown): CacheFinding | null {
  const f = objectOf(v);
  if (!f || typeof f.kind !== "string" || !CACHE_KINDS.has(f.kind) || typeof f.label !== "string" || typeof f.in_git_worktree !== "boolean") return null;
  const p = cleanText(f.path);
  const root = cleanText(f.root);
  const git_root = f.git_root === null ? null : cleanText(f.git_root);
  const bytes = count(f.bytes);
  const files = count(f.files);
  if (p === null || root === null || (f.git_root !== null && git_root === null) || bytes === null || files === null) return null;
  return { label: safeLabel(f.label), path: p, root, kind: f.kind as CacheKind, bytes, files, in_git_worktree: f.in_git_worktree, git_root };
}

function cachesFrom(v: unknown): CacheScan | null {
  const c = objectOf(v);
  if (!c || !Array.isArray(c.findings) || typeof c.partial !== "boolean") return null;
  const total = count(c.total_bytes);
  const nums = [c.scanned_roots, c.entries, c.unreadable, c.elapsed_ms].map(count);
  if (total === null || nums.some((n) => n === null)) return null;
  const [scanned_roots, entries, unreadable, elapsed_ms] = nums as number[];
  const out: CacheScan = {
    total_bytes: total, findings: c.findings.map(findingFrom).filter((f): f is CacheFinding => f !== null), partial: c.partial,
    scanned_roots, entries, unreadable, elapsed_ms,
  };
  const omitted = count(c.omitted_findings);
  const omittedBytes = count(c.omitted_bytes);
  if (omitted !== null) out.omitted_findings = omitted;
  if (omittedBytes !== null) out.omitted_bytes = omittedBytes;
  return out;
}

function burnFrom(v: unknown): TempBurn | null {
  const b = objectOf(v);
  if (!b || typeof b.label !== "string" || b.tier !== "frontier") return null;
  const model = cleanText(b.model, 200);
  const usd = count(b.usd_24h);
  const sessions = count(b.sessions);
  if (model === null || usd === null || sessions === null) return null;
  return { label: safeLabel(b.label), model, tier: "frontier", usd_24h: usd, sessions };
}

/** A stored snapshot rebuilt from its JSON (see above), or null when it is not a version 1 snapshot. */
export function resourcesSnapshotFrom(raw: unknown): ResourcesSnapshot | null {
  const s = objectOf(raw);
  if (!s || s.version !== 1 || typeof s.at !== "number" || !Number.isFinite(s.at) || !Array.isArray(s.temp_burn)) return null;
  return {
    version: 1,
    at: s.at,
    disk: diskFrom(s.disk),
    caches: s.caches == null ? null : cachesFrom(s.caches),
    temp_burn: s.temp_burn.map(burnFrom).filter((b): b is TempBurn => b !== null),
  };
}

/**
 * The newest stored resources snapshot, rebuilt by resourcesSnapshotFrom, or null when there is none, it is older than
 * maxAgeMs (when given), its JSON is not a version 1 snapshot, or the ledger has no audit_snapshots table (a v13 ledger
 * opened read-only).
 */
export function latestResourcesSnapshot(db: Db, maxAgeMs?: number, now: number = Date.now()): ResourcesSnapshot | null {
  try {
    if (!hasTable(db, "audit_snapshots")) return null;
    const row = db.prepare("SELECT summary_json, created_at FROM audit_snapshots WHERE window_key = ? ORDER BY created_at DESC LIMIT 1")
      .get(RESOURCES_WINDOW_KEY) as { summary_json: string; created_at: number } | undefined;
    if (!row) return null;
    if (maxAgeMs !== undefined && now - Number(row.created_at) > maxAgeMs) return null;
    return resourcesSnapshotFrom(JSON.parse(row.summary_json));
  } catch {
    return null;
  }
}
