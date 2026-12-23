// Transcript reader for align audit's delta and cold modes. It parses transcript files with the tailer's own parsers
// (workers/transcripts.ts) and keeps only what the audit counts: one usage row per request and the folder each session
// worked in. Prompts, assistant text and tool calls are dropped as they are parsed, so no transcript text reaches a
// result. Reading writes nothing anywhere.
//
// Two runners do the reading: inlineRunner() on the calling thread, and workerRunner(n) on n worker threads
// (workers/audit-worker.ts), files split by size. Both return the same merged result for the same files. The step after
// reading, settleScanRows, runs on the calling thread: it drops rows the ledger already holds (a primary key lookup),
// prices the rest with priceSpend and finds their repository with resolveRepo (file reads only, no subprocess).
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import type { Manifest } from "../adapters/manifest.ts";
import type { Db } from "../db/open.ts";
import { hasTable, stmt } from "../db/open.ts";
import type { ParsedEvent, UsageEvent } from "../spend/events.ts";
import type { Counts } from "../spend/prices.ts";
import { priceSpend, type PricingBasis } from "../spend/record.ts";
import { resolveRepo } from "../workstream.ts";
import { initParserState, openTranscriptLines, parseLineFor, zstdAvailable, type ParserId, type ParserState, type ZstdModule } from "../workers/transcripts.ts";
import { AUDIT_LINE_MAX_BYTES } from "./mc-thresholds.ts";

/** One transcript file to read. */
export interface ScanFile {
  path: string;
  parser: ParserId;
  /** Size when listed (compressed size for a .zst file). */
  size: number;
  mtimeMs: number;
  /** Where to start: the tailer's tail_files.offset for a partly read file (decompressed bytes for .zst), else 0. */
  fromOffset: number;
  /** The tailer's parser state at fromOffset (tail_files.state_json), or null for a fresh state. */
  state: ParserState | null;
  /** A ".zst" file (a finished Codex rollout). */
  compressed: boolean;
}

/** One usage row as the tailer would record it (before pricing). */
export interface ScanRow {
  /** "<harness>:<provider_id>", the tailer's spend_events key. */
  request_key: string;
  ts: number;
  session_id: string;
  harness: string;
  provider: string;
  model: string;
  query_source: "main" | "subagent" | "auxiliary";
  /** null when the transcript's counters were missing or invalid (the row stays unpriced). */
  counts: Counts | null;
  total_input?: number;
  /** What changes its price: fast mode, US-only inference. */
  fast?: UsageEvent["fast"];
  us_only?: boolean;
  /** Codex token_count rows that a later token_usage_record replaces. */
  retract_group: string | null;
  /** The folder the session was working in when this row was read, when the file named one. */
  cwd: string | null;
}

export type ScanSkipReason = "time_limit" | "zstd_unavailable" | "symlink" | "not_owner" | "not_file" | "unreadable";

/** A file not read, or not read to its end. Its parser state is left out. */
export interface ScanSkip extends ScanFile {
  reason: ScanSkipReason;
  /** The offset reached before stopping (fromOffset when nothing was read). */
  read_to: number;
}

export interface ScanResult {
  rows: ScanRow[];
  /** Session id -> the last folder the transcripts named for it (null when none). */
  sessions: Map<string, string | null>;
  /** Subagent session -> its parent session (a subagent with no folder of its own works in its parent's). */
  parents: Map<string, string>;
  /** Codex retract groups seen: their earlier rows (here or already in the ledger) were replaced. */
  retracted: string[];
  /** Files read to their end. */
  files_read: number;
  /** Bytes read on disk (a .zst file counts its compressed size once it is read to the end). */
  bytes_read: number;
  files_skipped: ScanSkip[];
  /** Lines skipped: over AUDIT_LINE_MAX_BYTES, malformed, or otherwise unusable. */
  gaps: number;
}

export interface ScanRunner {
  /**
   * Read the files (in the order given when it matters) until deadline (Date.now() milliseconds; Infinity for none).
   * onFile is called after each file with the count done so far.
   */
  run(files: readonly ScanFile[], deadline: number, manifests: Map<string, Manifest>, onFile?: (done: number, total: number) => void): Promise<ScanResult>;
}

export interface ScanOptions {
  /** The uid a file must belong to (POSIX). Default: process.getuid(); null skips the check (always on win32). */
  uid?: number | null;
  /** zlib stand-in for tests that act as a build with no zstd. */
  zlib?: ZstdModule;
}

/** Lines between deadline checks inside one file. */
const CHECK_EVERY = 256;

export function emptyScanResult(): ScanResult {
  return { rows: [], sessions: new Map(), parents: new Map(), retracted: [], files_read: 0, bytes_read: 0, files_skipped: [], gaps: 0 };
}

const defaultUid = (): number | null => (process.platform === "win32" || typeof process.getuid !== "function" ? null : process.getuid());

/** A parser that throws on one line costs that line (a gap), never the file. */
function parseSafely(parser: ParserId, line: string, p: unknown, manifests: Map<string, Manifest>): ParsedEvent[] {
  try {
    return parseLineFor(parser, line, p, manifests);
  } catch {
    return [{ kind: "gap", reason: "parser_error" }];
  }
}

/**
 * Read one transcript file from f.fromOffset with the tailer's rules: event times come from the line, else the last
 * time seen earlier in the file, else the file's modification time; a request the harness has not finished is held and
 * its last copy counts at the end of the file; a Codex retract drops the file's earlier token_count rows. Refuses a
 * symlink, anything but a regular file and (POSIX) a file another user owns. Stops at the deadline, between files or
 * every 256 lines, keeping what it read. Never throws for a bad file: the file is listed in files_skipped.
 */
export async function scanFile(f: ScanFile, deadline: number, manifests: Map<string, Manifest>, opts: ScanOptions = {}): Promise<ScanResult> {
  const out = emptyScanResult();
  const skip = (reason: ScanSkipReason, readTo: number): ScanResult => {
    out.files_skipped.push({ ...f, state: null, reason, read_to: readTo });
    return out;
  };
  if (Date.now() >= deadline) return skip("time_limit", f.fromOffset);
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(f.path);
  } catch {
    return skip("unreadable", f.fromOffset);
  }
  if (st.isSymbolicLink()) return skip("symlink", f.fromOffset);
  if (!st.isFile()) return skip("not_file", f.fromOffset);
  const uid = opts.uid === undefined ? defaultUid() : opts.uid;
  if (uid != null && st.uid !== uid) return skip("not_owner", f.fromOffset);
  if (f.compressed && !zstdAvailable(opts.zlib)) return skip("zstd_unavailable", f.fromOffset);

  let from = Math.max(0, Math.floor(f.fromOffset) || 0);
  let saved: ParserState | null = f.state ? (JSON.parse(JSON.stringify(f.state)) as ParserState) : null;
  // A plain file smaller than the stored offset was replaced: the tailer reads it again from the start, and so do we.
  if (!f.compressed && st.size < from) {
    from = 0;
    saved = null;
  }
  const ps: ParserState = saved ?? initParserState(f.path, f.parser);
  const pending = (ps.pending ??= {}) as Record<string, UsageEvent>;
  const mtime = st.mtimeMs;
  const cwdOf = new Map<string, string | null>();
  const rows = new Map<string, ScanRow>();
  const retracted = new Set<string>();

  const when = (ts: string | null | undefined): number => {
    const t = ts ? Date.parse(ts) : NaN;
    if (Number.isFinite(t)) {
      ps.last_ts = Math.max(ps.last_ts ?? 0, t);
      return t;
    }
    return ps.last_ts ?? mtime;
  };
  const record = (ev: UsageEvent, at: number): void => {
    const key = `${ev.harness}:${ev.provider_id}`;
    rows.delete(key);
    rows.set(key, {
      request_key: key,
      ts: at,
      session_id: ev.native_session_id,
      harness: ev.harness,
      provider: ev.provider,
      model: ev.model,
      query_source: ev.query_source === "unknown" ? "main" : ev.query_source,
      counts: ev.counts ?? null,
      ...(ev.total_input !== undefined ? { total_input: ev.total_input } : {}),
      ...(ev.fast ? { fast: ev.fast } : {}),
      ...(ev.us_only ? { us_only: true } : {}),
      retract_group: ev.retract_group ?? null,
      cwd: cwdOf.get(ev.native_session_id) ?? null,
    });
  };
  const handle = (ev: ParsedEvent): void => {
    if (ev.kind === "gap") {
      out.gaps++;
      return;
    }
    if (ev.kind === "retract") {
      retracted.add(ev.group);
      for (const [k, r] of rows) if (r.retract_group === ev.group) rows.delete(k);
      for (const [k, r] of Object.entries(pending)) if (r.retract_group === ev.group) delete pending[k];
      return;
    }
    const at = when(ev.ts);
    if (ev.kind === "session") {
      if (ev.cwd) cwdOf.set(ev.native_session_id, ev.cwd);
      else if (!cwdOf.has(ev.native_session_id)) cwdOf.set(ev.native_session_id, null);
      if (ev.parent_session_id) out.parents.set(ev.native_session_id, ev.parent_session_id);
      return;
    }
    if (ev.kind !== "request") return; // prompts, assistant text and tool calls are never kept
    if (!ev.finalized) {
      pending[ev.provider_id] = { ...ev, ts: new Date(at).toISOString() };
      return;
    }
    delete pending[ev.provider_id];
    record(ev, at);
  };

  let end = from;
  let lines = 0;
  let stopped: ScanSkipReason | null = null;
  try {
    for await (const l of openTranscriptLines(f.path, from, { zlib: opts.zlib, maxLine: AUDIT_LINE_MAX_BYTES })) {
      if (l.oversize) out.gaps++;
      else for (const ev of parseSafely(f.parser, l.line, ps.p, manifests)) handle(ev);
      end = l.end;
      if (++lines % CHECK_EVERY === 0 && Date.now() >= deadline) {
        stopped = "time_limit";
        break;
      }
    }
  } catch {
    stopped = "unreadable";
  }
  // Requests still held count with their last copy, as the tailer records them once the file goes idle.
  for (const ev of Object.values(pending)) {
    const t = ev.ts ? Date.parse(ev.ts) : NaN;
    record(ev, Number.isFinite(t) ? t : (ps.last_ts ?? mtime));
  }
  out.rows = [...rows.values()];
  out.sessions = cwdOf;
  out.retracted = [...retracted];
  if (f.compressed) {
    if (!stopped) out.bytes_read += st.size;
  } else out.bytes_read += Math.max(0, end - from);
  if (stopped) out.files_skipped.push({ ...f, state: null, reason: stopped, read_to: end });
  else out.files_read++;
  return out;
}

/**
 * Combine per-file results in order: the last row per request_key wins, a later folder for a session replaces an
 * earlier one (a known folder is never replaced by none), counts add up.
 */
export function mergeScanResults(results: readonly ScanResult[]): ScanResult {
  const out = emptyScanResult();
  const rows = new Map<string, ScanRow>();
  const retracted = new Set<string>();
  for (const r of results) {
    if (!r) continue;
    for (const row of r.rows) {
      rows.delete(row.request_key);
      rows.set(row.request_key, row);
    }
    for (const [sid, cwd] of r.sessions) if (cwd || !out.sessions.has(sid)) out.sessions.set(sid, cwd);
    for (const [sid, parent] of r.parents) out.parents.set(sid, parent);
    for (const g of r.retracted) retracted.add(g);
    out.files_read += r.files_read;
    out.bytes_read += r.bytes_read;
    out.files_skipped.push(...r.files_skipped);
    out.gaps += r.gaps;
  }
  out.rows = [...rows.values()];
  out.retracted = [...retracted];
  return out;
}

/** Reads the files one after another on the calling thread. */
export function inlineRunner(opts: ScanOptions = {}): ScanRunner {
  return {
    async run(files, deadline, manifests, onFile) {
      const results: ScanResult[] = [];
      for (const f of files) {
        results.push(await scanFile(f, deadline, manifests, opts));
        onFile?.(results.length, files.length);
      }
      return mergeScanResults(results);
    },
  };
}

/** Worker entry point; rewriteRelativeImportExtensions does not rewrite URL strings, so pick the extension here. */
export function auditWorkerUrl(): URL {
  return new URL(import.meta.url.endsWith(".ts") ? "../workers/audit-worker.ts" : "../workers/audit-worker.js", import.meta.url);
}

/** Message from the parent to an audit worker. */
export interface AuditWorkerRequest {
  files: { index: number; file: ScanFile }[];
  deadline: number;
  manifests: [string, Manifest][];
}

/** Messages from an audit worker: one per file, then done (or one error). */
export type AuditWorkerReply =
  | { type: "file"; index: number; result: ScanResult }
  | { type: "done" }
  | { type: "error"; message: string };

/** File indexes split into n groups of about equal total size (largest file first into the lightest group). */
export function splitBySize(files: readonly ScanFile[], n: number): number[][] {
  const groups = Array.from({ length: Math.max(1, n) }, () => ({ bytes: 0, items: [] as number[] }));
  const order = files.map((f, i) => i).sort((a, b) => files[b].size - files[a].size || a - b);
  for (const i of order) {
    let light = groups[0];
    for (const g of groups) if (g.bytes < light.bytes) light = g;
    light.items.push(i);
    light.bytes += Math.max(1, files[i].size);
  }
  return groups.map((g) => g.items.sort((a, b) => a - b)).filter((g) => g.length);
}

/**
 * Reads the files on up to `threads` worker threads, split by size. The result is merged in the input order, so it is
 * the same as inlineRunner's for the same files. A worker that fails or exits early rejects the run.
 */
export function workerRunner(threads: number, opts: { url?: URL } = {}): ScanRunner {
  return {
    async run(files, deadline, manifests, onFile) {
      if (!files.length) return emptyScanResult();
      const groups = splitBySize(files, Math.min(Math.max(1, Math.floor(threads) || 1), files.length));
      const results: ScanResult[] = new Array(files.length);
      const workers: Worker[] = [];
      let done = 0;
      try {
        await Promise.all(groups.map((group) => new Promise<void>((resolve, reject) => {
          const w = new Worker(opts.url ?? auditWorkerUrl());
          workers.push(w);
          let finished = false;
          w.on("message", (m: AuditWorkerReply) => {
            if (m.type === "file") {
              results[m.index] = m.result;
              onFile?.(++done, files.length);
            } else if (m.type === "done") {
              finished = true;
              resolve();
            } else {
              finished = true;
              reject(new Error(`audit worker failed: ${m.message}`));
            }
          });
          w.on("error", (err) => {
            finished = true;
            reject(err);
          });
          w.on("exit", (code) => {
            if (!finished) reject(new Error(`audit worker exited with code ${code} before it finished`));
          });
          const req: AuditWorkerRequest = { files: group.map((index) => ({ index, file: files[index] })), deadline, manifests: [...manifests] };
          w.postMessage(req);
        })));
      } finally {
        await Promise.all(workers.map((w) => w.terminate().catch(() => 0)));
      }
      return mergeScanResults(results);
    },
  };
}

/** A transcript row the ledger does not hold yet, priced and placed. */
export interface SettledRow extends ScanRow {
  cost_micros: number | null;
  pricing_basis: PricingBasis;
  unpriced_reason: string | null;
  repo_root: string | null;
  workstream_id: string | null;
}

/**
 * The scan's rows with from <= ts < to whose request_key is not in spend_events (a primary key lookup per row; with no
 * ledger every row is new), priced like the tailer prices them (priceSpend; missing counters stay unpriced with
 * invalid_counters) and placed: a session the ledger knows keeps its folder, repository and workstream; otherwise the
 * folder the transcript named (or its parent session's) goes through resolveRepo, which reads .git files only.
 * Reads the ledger only.
 */
export function settleScanRows(db: Db | null, scan: ScanResult, win: { from: number; to: number }, now = Date.now()): SettledRow[] {
  const settle = scanRowSettler(db, scan, win, now);
  const out: SettledRow[] = [];
  for (const r of scan.rows) {
    const s = settle(r);
    if (s) out.push(s);
  }
  return out;
}

/**
 * settleScanRows one row at a time, so a caller can yield to the event loop between rows: the returned function gives
 * the settled row, or null for a row outside the window or one the ledger already holds.
 */
export function scanRowSettler(db: Db | null, scan: ScanResult, win: { from: number; to: number }, now = Date.now()): (r: ScanRow) => SettledRow | null {
  const ledger = db && hasTable(db, "spend_events") ? db : null;
  const sessionsTable = db && hasTable(db, "sessions") ? db : null;
  const known = new Map<string, { cwd: string | null; repo_root: string | null; workstream_id: string | null } | null>();
  const ledgerSession = (sid: string) => {
    if (!sessionsTable) return null;
    if (!known.has(sid)) {
      const r = stmt(sessionsTable, "SELECT cwd, repo_root, workstream_id FROM sessions WHERE session_id = ?").get(sid) as
        | { cwd: string | null; repo_root: string | null; workstream_id: string | null }
        | undefined;
      known.set(sid, r ? { cwd: r.cwd, repo_root: r.repo_root, workstream_id: r.workstream_id } : null);
    }
    return known.get(sid) ?? null;
  };
  const folderOf = (sid: string, rowCwd: string | null): string | null => {
    if (rowCwd) return rowCwd;
    const own = scan.sessions.get(sid);
    if (own) return own;
    const parent = scan.parents.get(sid);
    if (parent) return scan.sessions.get(parent) ?? ledgerSession(parent)?.cwd ?? null;
    return null;
  };
  return (r: ScanRow): SettledRow | null => {
    if (!(r.ts >= win.from && r.ts < win.to)) return null;
    if (ledger && stmt(ledger, "SELECT 1 FROM spend_events WHERE request_key = ?").get(r.request_key)) return null;
    const c = r.counts;
    const priced = priceSpend({
      request_key: r.request_key,
      ts: r.ts,
      harness: r.harness,
      provider: r.provider,
      model: r.model,
      input_tokens: c?.input ?? 0,
      output_tokens: c?.output ?? 0,
      cache_read_tokens: c?.cache_read ?? 0,
      cache_write_5m: c?.cache_write_5m ?? 0,
      cache_write_1h: c?.cache_write_1h ?? 0,
      ...(c ? { cache_write_unsplit: c.cache_write_unsplit } : {}),
      total_input_for_long_context: r.total_input,
      fast: r.fast,
      us_only: r.us_only,
      force_unpriced: c ? null : "invalid_counters",
    });
    const sess = ledgerSession(r.session_id);
    let cwd: string | null;
    let repo_root: string | null;
    let workstream_id: string | null;
    if (sess) {
      cwd = sess.cwd ?? folderOf(r.session_id, r.cwd);
      repo_root = sess.repo_root;
      workstream_id = sess.workstream_id;
    } else {
      cwd = folderOf(r.session_id, r.cwd);
      const info = cwd ? resolveRepo(cwd, now) : null;
      repo_root = info?.repo_root ?? null;
      workstream_id = info ? info.workstream_id : null;
    }
    return { ...r, cwd, repo_root, workstream_id, cost_micros: priced.cost_micros, pricing_basis: priced.pricing_basis, unpriced_reason: priced.unpriced_reason };
  };
}
