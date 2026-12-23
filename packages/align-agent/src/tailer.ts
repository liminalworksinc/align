// Incremental transcript/rollout tailer across all metered HarnessAdapters.
// Reads each JSONL file from its saved byte offset (detecting rewrites and truncation via inode, size, and
// prefix hash), and supports snapshot-diff JSON files (e.g. Gemini CLI legacy whole-session .json chats).
// Harnesses with `partial_unmetered` fidelity (Cursor) never emit synthetic usage rows.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ADAPTERS, ALL_ADAPTERS, resolveHarnessPaths } from "./adapters/registry.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { applyEvents, repriceRequests } from "./ledger.ts";
import type { Harness } from "./shared/types.ts";
import type { ParsedEvent } from "./spend/events.ts";

const PREFIX_MAX = 64 * 1024;
const CHUNK_MAX = 16 * 1024 * 1024;

interface FileRow {
  path: string;
  harness: Harness;
  dev: number;
  ino: number;
  size: number;
  offset: number;
  prefix_len: number;
  prefix_hash: string;
  state_json: string;
  mtime_ms: number;
  rewrites: number;
}

function hashPrefix(fd: number, len: number): string {
  const buf = Buffer.alloc(len);
  const n = len ? fs.readSync(fd, buf, 0, len, 0) : 0;
  return crypto.createHash("sha256").update(buf.subarray(0, n)).digest("hex");
}

/** The first newline at or after `from`, or -1. */
function findNewline(fd: number, from: number, size: number): number {
  const b = Buffer.alloc(1024 * 1024);
  for (let pos = from; pos < size; ) {
    const n = fs.readSync(fd, b, 0, b.length, pos);
    if (n === 0) break;
    const i = b.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return pos + i;
    pos += n;
  }
  return -1;
}

export function discover(ctx: Ctx): { file: string; harness: Harness; format?: "jsonl" | "json_snapshot" | "sqlite_readonly" }[] {
  const minMtime = Date.now() - ctx.config.tail_days * 86_400_000;
  const hPaths = resolveHarnessPaths(ctx.paths, ctx.env);
  const found: { file: string; harness: Harness; format?: "jsonl" | "json_snapshot" | "sqlite_readonly" }[] = [];
  for (const adapter of ALL_ADAPTERS) {
    if (!adapter.createMeterParser && !adapter.parseSnapshotFile) continue;
    for (const src of adapter.discoverTranscripts(hPaths, minMtime)) {
      found.push({ file: src.file, harness: src.harness, format: src.format });
    }
  }
  return found;
}

export interface TailResult {
  files: number;
  bytes: number;
  rewrites: number;
  events: number;
}

/** Tail one file (JSONL incremental or whole-file JSON snapshot). Exposed for tests. */
export function tailFile(ctx: Ctx, file: string, harness: Harness): { bytes: number; rewrite: boolean; events: ParsedEvent[] } {
  const adapter = ADAPTERS[harness];
  if (!adapter) return { bytes: 0, rewrite: false, events: [] };

  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { bytes: 0, rewrite: false, events: [] };
  }
  const row = ctx.db.prepare("SELECT * FROM files WHERE path=?").get(file) as unknown as FileRow | undefined;
  // Cheap skip for the common case: same inode, same size, same mtime.
  if (row && row.ino === st.ino && row.dev === st.dev && row.size === st.size && row.offset === st.size && row.mtime_ms === Math.floor(st.mtimeMs)) {
    return { bytes: 0, rewrite: false, events: [] };
  }

  // Whole-session JSON snapshot files (e.g. Gemini CLI legacy .json chats).
  if (file.endsWith(".json") && adapter.parseSnapshotFile) {
    const prevState = row ? JSON.parse(row.state_json) : null;
    const { events, nextState } = adapter.parseSnapshotFile(file, prevState);
    const bytes = Math.max(0, st.size - (row?.offset ?? 0));
    const rewrite = !!row && (st.ino !== row.ino || st.dev !== row.dev || st.size < row.size);
    tx(ctx.db, () => {
      applyEvents(ctx, events);
      ctx.db
        .prepare(
          `INSERT INTO files(path, harness, dev, ino, size, offset, prefix_len, prefix_hash, state_json, mtime_ms, rewrites) VALUES(?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(path) DO UPDATE SET dev=excluded.dev, ino=excluded.ino, size=excluded.size, offset=excluded.offset, prefix_len=excluded.prefix_len,
             prefix_hash=excluded.prefix_hash, state_json=excluded.state_json, mtime_ms=excluded.mtime_ms, rewrites=files.rewrites+excluded.rewrites`,
        )
        .run(file, harness, st.dev, st.ino, st.size, st.size, 0, "", JSON.stringify(nextState), Math.floor(st.mtimeMs), rewrite ? 1 : 0);
    });
    return { bytes, rewrite, events };
  }

  if (!adapter.createMeterParser) return { bytes: 0, rewrite: false, events: [] };
  const parser = adapter.createMeterParser(file);

  const fd = fs.openSync(file, "r");
  try {
    let offset = row ? row.offset : 0;
    let state: unknown = row ? JSON.parse(row.state_json) : parser.initState();
    let rewrite = false;
    if (row) {
      const prefixLen = Math.min(row.prefix_len, st.size);
      if (st.ino !== row.ino || st.dev !== row.dev || st.size < row.offset || prefixLen < row.prefix_len || hashPrefix(fd, prefixLen) !== row.prefix_hash) {
        rewrite = true;
        offset = 0;
        state = parser.initState();
      }
    }
    if (!rewrite && row && st.size === row.offset) return { bytes: 0, rewrite: false, events: [] };
    const len = Math.min(st.size - offset, CHUNK_MAX);
    const buf = Buffer.alloc(len);
    const n = len > 0 ? fs.readSync(fd, buf, 0, len, offset) : 0;
    // One line longer than a whole read: skip it and count a gap, or metering of this file would stop here for good.
    let skipped = 0;
    if (n === CHUNK_MAX && !buf.includes(0x0a)) {
      const next = findNewline(fd, offset + n, st.size);
      if (next < 0) return { bytes: 0, rewrite, events: [] }; // still being written
      skipped = next + 1 - offset;
    }
    const text = skipped ? Buffer.alloc(0) : buf.subarray(0, n);
    const events: ParsedEvent[] = skipped ? [{ kind: "gap", reason: "oversized_line" }] : [];
    let consumed = skipped;
    let start = 0;
    for (;;) {
      const nl = text.indexOf(0x0a, start);
      if (nl < 0) break;
      const line = text.subarray(start, nl).toString("utf8");
      events.push(...parser.parseLine(line, state));
      start = nl + 1;
      consumed = start;
    }
    // A complete JSON object without a trailing newline (writer finished or paused) is read but not consumed.
    if (!skipped && start < text.length && offset + n === st.size) {
      const tail = text.subarray(start).toString("utf8");
      try {
        JSON.parse(tail);
        const scratch = JSON.parse(JSON.stringify(state));
        events.push(...parser.parseLine(tail, scratch));
      } catch {
        /* partial line: wait for the rest */
      }
    }
    const newOffset = offset + consumed;
    const prefixLen = Math.min(newOffset, PREFIX_MAX);
    const prefixHash = hashPrefix(fd, prefixLen);
    tx(ctx.db, () => {
      applyEvents(ctx, events);
      ctx.db
        .prepare(
          `INSERT INTO files(path, harness, dev, ino, size, offset, prefix_len, prefix_hash, state_json, mtime_ms, rewrites) VALUES(?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(path) DO UPDATE SET dev=excluded.dev, ino=excluded.ino, size=excluded.size, offset=excluded.offset, prefix_len=excluded.prefix_len,
             prefix_hash=excluded.prefix_hash, state_json=excluded.state_json, mtime_ms=excluded.mtime_ms, rewrites=files.rewrites+excluded.rewrites`,
        )
        .run(file, harness, st.dev, st.ino, st.size, newOffset, prefixLen, prefixHash, JSON.stringify(state), Math.floor(st.mtimeMs), rewrite ? 1 : 0);
    });
    return { bytes: consumed, rewrite, events };
  } finally {
    fs.closeSync(fd);
  }
}

/** One pass over all files; with budgetMs, keep passing until caught up or the budget runs out. */
export function tailAll(ctx: Ctx, budgetMs = 0): TailResult {
  repriceRequests(ctx);
  const res = tailPass(ctx);
  const until = Date.now() + budgetMs;
  let last = res.bytes;
  while (budgetMs > 0 && last > 0 && Date.now() < until) {
    const r = tailPass(ctx);
    res.bytes += r.bytes;
    res.events += r.events;
    res.rewrites += r.rewrites;
    last = r.bytes;
  }
  return res;
}

function tailPass(ctx: Ctx): TailResult {
  const res: TailResult = { files: 0, bytes: 0, rewrites: 0, events: 0 };
  for (const { file, harness } of discover(ctx)) {
    try {
      const r = tailFile(ctx, file, harness);
      res.files++;
      res.bytes += r.bytes;
      res.events += r.events.length;
      if (r.rewrite) res.rewrites++;
    } catch (e) {
      ctx.log(`tail ${path.basename(file)} failed: ${(e as Error).message}`);
    }
  }
  return res;
}
