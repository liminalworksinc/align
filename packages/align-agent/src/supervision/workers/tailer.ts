// Incremental JSONL transcript tailer. Reads only the bytes appended since the last pass (offset per file in
// tail_files), never past the last complete line, and restarts a file whose inode changed or that shrank.
//
// Claude Code requests repeat per content block and only the row with a stop_reason is final, so unfinalized rows are
// held in the file's state and billed from their last copy once the file has been idle 10 minutes. Tool calls found in
// transcripts become exec events only for sessions with no native hooks (hooks are the better record when present).
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { tx, stmt } from "../db/open.ts";
import { ingestEvent, recordAssistantSummary, recordContextTokens, recordPrompt, touchSession } from "../engine/ingest.ts";
import { rawCompleteSince } from "../engine/retention.ts";
import { codeModeOutcomes, isCodeModeScript, normalizeTool } from "../engine/normalize.ts";
import type { Manifest } from "../adapters/manifest.ts";
import { pick } from "../adapters/manifest.ts";
import { parseGeminiJsonlLine, type GeminiMeterState } from "../../adapters/gemini-cli.ts";
import { initAntigravityState, parseAntigravityLine } from "../spend/antigravity.ts";
import { initClaudeState, parseClaudeLine } from "../spend/claude.ts";
import { initCodexState, parseCodexLine } from "../spend/codex.ts";
import type { ParsedEvent, UsageEvent } from "../spend/events.ts";
import { providerForModel } from "../spend/provider.ts";
import { FAST_SOURCE, proxyGroup, recordSpend, retractSpend } from "../spend/record.ts";
import { DAY, MIN } from "../time.ts";
import { captureRepoRules, updateSessionSteering } from "../engine/steering.ts";
import type { TailerStats } from "./tailer-health.ts";

export interface TailerRoots {
  claudeDir: string;
  codexHome: string;
  geminiDir: string;
  cursorDir?: string;
  manifests: Map<string, Manifest>;
}

type ParserId = "claude" | "codex" | "antigravity" | "cursor" | "gemini-cli" | `manifest:${string}`;

interface CursorTailState {
  session_id: string;
  cwd: string | null;
  announced: boolean;
}

function parseCursorTranscriptLine(line: string, st: CursorTailState): ParsedEvent[] {
  if (!line.trim()) return [];
  let row: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    row = parsed as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const sid = str(row.conversation_id) ?? str(row.session_id) ?? str(row.sessionId) ?? st.session_id;
  st.session_id = sid;
  const cwd = str(row.cwd) ?? str(row.workspace_root);
  const rawTs = row.timestamp ?? row.ts ?? row.createdAt ?? row.created_at;
  const ts = typeof rawTs === "string" || typeof rawTs === "number" ? new Date(rawTs).toISOString() : null;
  if ((cwd && cwd !== st.cwd) || !st.announced) {
    if (cwd) st.cwd = cwd;
    st.announced = true;
    return [{ kind: "session", harness: "cursor", native_session_id: sid, cwd: st.cwd, ts }];
  }
  return [];
}

interface FileState {
  parser: ParserId;
  /** The file's modification time when read: the fallback time for a line without a timestamp. */
  mtime: number;
  ino: number;
  size: number;
  offset: number;
  state: any;
}

// One chunk is ingested in one transaction and the time budget is checked between chunks, so the chunk size bounds
// how long a single tailer step can hold the event loop.
const CHUNK = 512 * 1024;
const IDLE_FLUSH_MS = 10 * MIN;
const MAX_AGE_MS = 30 * DAY;
const MAX_PENDING = 500;
/** One pattern's file listing may take this long before the reader goes on without it. */
const SCAN_LIMIT_MS = 20_000;
/** A pattern whose listing never answered is tried again this often. */
const SCAN_RETRY_MS = 10 * MIN;
/** Unanswered listings allowed at once. Each can hold one of Node's four file system threads. */
const MAX_UNANSWERED = 3;

export interface TailerOptions {
  scanLimitMs?: number;
  scanRetryMs?: number;
  /** Lists the files of one pattern (tests replace it to simulate a file system that does not answer). */
  glob?: (pattern: string) => AsyncIterable<string>;
  log?: (line: string) => void;
}

export class Tailer {
  private db: Db;
  private roots: TailerRoots;
  private lastDiscover = 0;
  private known = new Map<string, ParserId>();
  private opts: Required<TailerOptions>;
  stats: TailerStats = { files: 0, lines: 0, requests: 0, exec: 0, gaps: 0, passes: 0, caught_up: false, complete_since: null, last_poll_at: Date.now(), stuck: [], failed_files: 0, last_error: null };
  /** Patterns whose listing passed the limit: when that began, the last try, and how many listings have not answered. */
  private stuck = new Map<string, { path: string; since: number; tried: number; open: number }>();
  private unanswered = 0;
  private failed = 0;
  private stopping = false;
  private halt!: () => void;
  private halted = new Promise<void>((r) => (this.halt = r));
  /** Last seen modification time per file; cycles walk files newest first. */
  private mtimes = new Map<string, number>();
  private order: string[] = [];
  /** This cycle has met a file it could not finish, so older files no longer extend complete_since. */
  private frontierBroken = false;
  private frontier: number | null = null;
  private cursor = 0;
  /** Any file in the current cycle still had unread data (a cycle can span several budgeted polls). */
  private cycleMore = false;
  /** Size, inode and pending-flush state per file after our last read, so unchanged files skip the database. */
  private seen = new Map<string, { size: number; ino: number; pending: boolean }>();
  /** True between polls while a cycle is unfinished. */
  midCycle = false;

  constructor(db: Db, roots: TailerRoots, opts: TailerOptions = {}) {
    this.db = db;
    this.roots = roots;
    this.opts = { scanLimitMs: SCAN_LIMIT_MS, scanRetryMs: SCAN_RETRY_MS, glob: (p) => fs.promises.glob(p), log: () => {}, ...opts };
  }

  /** End any wait for a file listing, so the service can close while a file system does not answer. */
  stop(): void {
    this.stopping = true;
    this.halt();
  }

  /** Transcript globs and the parser for each. */
  private patterns(): [string, ParserId][] {
    const { claudeDir, codexHome, geminiDir } = this.roots;
    const cursorDir = this.roots.cursorDir ?? path.join(path.dirname(geminiDir), ".cursor");
    const out: [string, ParserId][] = [
      [path.join(claudeDir, "projects", "*", "*.jsonl"), "claude"],
      // Subagent logs sit in the session's subagents folder, or deeper: a workflow's are in workflows/wf_<id>/. The
      // workflow's own journal.jsonl holds no requests.
      [path.join(claudeDir, "projects", "*", "*", "subagents", "**", "agent-*.jsonl"), "claude"],
      [path.join(codexHome, "sessions", "**", "rollout-*.jsonl"), "codex"],
      // Antigravity's app, command line and editor each keep their own conversations. Exact places only: these folders
      // also hold agents' scratch copies of whole projects, so a "**" search walks 100,000 folders every minute.
      ...["antigravity", "antigravity-cli", "antigravity-ide"].map((app): [string, ParserId] => [path.join(geminiDir, app, "brain", "*", ".system_generated", "logs", "transcript.jsonl"), "antigravity"]),
      [path.join(geminiDir, "antigravity", "brain", "*", "transcript.jsonl"), "antigravity"],
      [path.join(geminiDir, "antigravity", "*", "transcript.jsonl"), "antigravity"],
      [path.join(geminiDir, "tmp", "*", "chats", "*.jsonl"), "gemini-cli"],
      [path.join(cursorDir, "projects", "*", "agent-transcripts", "*.jsonl"), "cursor"],
    ];
    for (const m of this.roots.manifests.values()) for (const g of m.transcript?.globs ?? []) out.push([g, `manifest:${m.id}`]);
    return out;
  }

  private remember(f: string, parser: ParserId, mtimeMs: number, now: number): void {
    if (this.known.has(f) || now - mtimeMs > MAX_AGE_MS) return;
    this.known.set(f, parser);
    this.mtimes.set(f, mtimeMs);
  }

  discover(now = Date.now()): void {
    for (const [pattern, parser] of this.patterns()) {
      let files: string[] = [];
      try {
        files = fs.globSync(pattern);
      } catch {
        continue;
      }
      for (const f of files) {
        if (this.known.has(f)) continue;
        try {
          this.remember(f, parser, fs.statSync(f).mtimeMs, now);
        } catch {
          /* vanished */
        }
      }
    }
    this.lastDiscover = now;
    this.stats.files = this.known.size;
  }

  /**
   * discover() without blocking. A file system call can stay unanswered for good (a drive that went away, a stalled
   * network folder), so each pattern gets a time limit: past it the reader goes on with the files it knows and the other
   * patterns, says which folder is stuck, and tries it again later. A late answer is still used.
   */
  async discoverAsync(now = Date.now()): Promise<void> {
    for (const [pattern, parser] of this.patterns()) {
      if (this.stopping) break;
      const known = this.stuck.get(pattern);
      if (known && (this.unanswered >= MAX_UNANSWERED || (known.open > 0 && now - known.tried < this.opts.scanRetryMs))) continue;
      if (this.unanswered >= MAX_UNANSWERED) {
        this.markStuck(pattern, now, 0);
        continue;
      }
      let answered = false;
      let late = false;
      const scan = this.scan(pattern, parser, now).then(() => {
        answered = true;
        if (late) this.unanswered--;
        if (this.stuck.delete(pattern)) this.opts.log(`log folder answers again: ${pattern}`);
        this.publishStuck();
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([scan, this.halted, new Promise<void>((r) => (timer = setTimeout(r, this.opts.scanLimitMs)))]);
      clearTimeout(timer);
      if (answered || this.stopping) continue;
      late = true;
      this.unanswered++;
      this.markStuck(pattern, now, 1);
    }
    this.lastDiscover = now;
    this.stats.files = this.known.size;
  }

  private async scan(pattern: string, parser: ParserId, now: number): Promise<void> {
    let n = 0;
    try {
      for await (const f of this.opts.glob(pattern)) {
        if (++n % 200 === 0) await new Promise((r) => setImmediate(r));
        if (this.known.has(f)) continue;
        try {
          this.remember(f, parser, (await fs.promises.stat(f)).mtimeMs, now);
        } catch {
          /* vanished */
        }
      }
    } catch {
      /* unreadable root */
    }
  }

  private markStuck(pattern: string, now: number, open: number): void {
    const was = this.stuck.get(pattern);
    this.stuck.set(pattern, { path: was?.path ?? pattern.split(`${path.sep}*`)[0], since: was?.since ?? now, tried: now, open: (was?.open ?? 0) + open });
    if (!was) this.opts.log(`no answer listing ${pattern}; reading the other logs and trying again later`);
    this.publishStuck();
  }

  private publishStuck(): void {
    const byPath = new Map<string, number>();
    for (const s of this.stuck.values()) byPath.set(s.path, Math.min(s.since, byPath.get(s.path) ?? Infinity));
    this.stats.stuck = [...byPath].map(([p, since]) => ({ path: p, since }));
  }

  /**
   * poll() in slices of one file, yielding to the event loop between files, with discovery done asynchronously.
   * Returns whether unread data remains and the longest synchronous slice (what a waiting hook could have felt).
   */
  async pollAsync(now = Date.now(), budgetMs = 150): Promise<{ more: boolean; maxSliceMs: number }> {
    if (now - this.lastDiscover > MIN) await this.discoverAsync(now);
    const started = performance.now();
    let maxSliceMs = 0;
    let more = false;
    for (;;) {
      const t = performance.now();
      more = this.poll(now, Math.max(1, budgetMs - (t - started)), 1);
      maxSliceMs = Math.max(maxSliceMs, performance.now() - t);
      if (!this.midCycle || performance.now() - started >= budgetMs) break;
      await new Promise((r) => setImmediate(r));
    }
    this.stats.last_poll_at = Date.now();
    return { more, maxSliceMs };
  }

  /**
   * Read new bytes from known files, rediscovering at most once a minute. With a time budget the pass stops early and
   * resumes from the same file next call, so align-d keeps answering hooks during a large first catch-up. Returns true
   * while unread data remains.
   */
  poll(now = Date.now(), budgetMs = Infinity, maxFiles = Infinity): boolean {
    let files = 0;
    const started = performance.now();
    if (now - this.lastDiscover > MIN) this.discover(now);
    if (this.cursor === 0) {
      // A new cycle: newest files first, so recent windows are complete within seconds while history backfills.
      this.order = [...this.known.keys()].sort((a, b) => (this.mtimes.get(b) ?? 0) - (this.mtimes.get(a) ?? 0));
      this.frontierBroken = false;
      this.frontier = null;
    }
    const over = () => performance.now() - started > budgetMs;
    for (let i = this.cursor; i < this.order.length; i++) {
      const file = this.order[i];
      const parser = this.known.get(file);
      if (!parser) continue;
      let more = false;
      try {
        // Drain this file while the budget lasts before moving to an older one.
        do more = this.readFile(file, parser, now);
        while (more && !over());
      } catch (err) {
        // Retried next pass. A file that vanished has nothing left to read; any other failure leaves costs out.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          this.failed++;
          this.stats.last_error = (err as NodeJS.ErrnoException).code ?? (err as Error).message.slice(0, 200);
          this.frontierBroken = true;
        }
      }
      if (more) {
        this.cycleMore = true;
        this.frontierBroken = true;
      } else if (!this.frontierBroken) {
        this.frontier = this.mtimes.get(file) ?? this.frontier;
        // Publish progress as it improves (older is more complete); a later cycle never makes it look worse.
        if (this.frontier != null && (this.stats.complete_since == null || this.frontier < this.stats.complete_since)) this.stats.complete_since = this.frontier;
      }
      if ((over() || ++files >= maxFiles) && i + 1 < this.order.length) {
        this.cursor = i + 1;
        this.midCycle = true;
        return this.cycleMore;
      }
    }
    // The cycle over every known file is complete.
    const more = this.cycleMore;
    this.cursor = 0;
    this.cycleMore = false;
    this.midCycle = false;
    this.stats.passes++;
    this.stats.failed_files = this.failed;
    if (!this.failed) this.stats.last_error = null;
    const failed = this.failed;
    this.failed = 0;
    if (!more && !failed && !this.stuck.size) {
      this.stats.caught_up = true;
      this.stats.complete_since = this.frontier ?? this.stats.complete_since;
    }
    return more;
  }

  private load(file: string, parser: ParserId, ino: number): FileState {
    const r = stmt(this.db, "SELECT * FROM tail_files WHERE path = ?").get(file) as any;
    if (r && r.ino === ino && r.parser === parser) return { parser, mtime: 0, ino, size: r.size, offset: r.offset, state: JSON.parse(r.state_json) };
    return { parser, mtime: 0, ino, size: 0, offset: 0, state: this.initState(file, parser) };
  }

  private initState(file: string, parser: ParserId): any {
    if (parser === "claude") return { p: initClaudeState(file), pending: {} };
    if (parser === "codex") return { p: initCodexState(`codex:${file}`), pending: {} };
    if (parser === "antigravity") return { p: initAntigravityState(file), pending: {} };
    if (parser === "gemini-cli") {
      const p: GeminiMeterState = {
        session_id: path.basename(file).replace(/\.jsonl$/i, "") || "gemini-session",
        cwd: null,
        model: null,
        announced: false,
        seen_ids: [],
      };
      return { p, pending: {} };
    }
    if (parser === "cursor") {
      const p: CursorTailState = {
        session_id: path.basename(file).replace(/\.jsonl$/i, "") || "cursor-session",
        cwd: null,
        announced: false,
      };
      return { p, pending: {} };
    }
    return { p: {}, pending: {} };
  }

  /** Returns true when the file still has unread bytes after this call. */
  private readFile(file: string, parser: ParserId, now: number): boolean {
    const st = fs.statSync(file);
    this.mtimes.set(file, st.mtimeMs);
    const known = this.seen.get(file);
    // Fast path: nothing appended since our last read and no held rows waiting for the idle flush.
    if (known && known.ino === st.ino && known.size === st.size && !(known.pending && now - st.mtimeMs > IDLE_FLUSH_MS)) return false;
    let fsState = this.load(file, parser, st.ino);
    if (st.size < fsState.offset) fsState = { parser, mtime: 0, ino: st.ino, size: 0, offset: 0, state: this.initState(file, parser) };
    fsState.mtime = st.mtimeMs;
    const grew = st.size > fsState.offset;
    /** Bytes examined so far: read, or a trailing partial line that waits for the file to grow. */
    let examined = fsState.offset;
    const idle = now - st.mtimeMs > IDLE_FLUSH_MS;
    if (!grew && !(idle && Object.keys(fsState.state.pending ?? {}).length)) {
      this.seen.set(file, { size: st.size, ino: st.ino, pending: Object.keys(fsState.state.pending ?? {}).length > 0 });
      return false;
    }
    tx(this.db, () => {
      if (grew) {
        const len = Math.min(st.size - fsState.offset, CHUNK);
        examined = fsState.offset + len;
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(file, "r");
        try {
          fs.readSync(fd, buf, 0, len, fsState.offset);
        } finally {
          fs.closeSync(fd);
        }
        let lastNl = buf.lastIndexOf(0x0a);
        if (lastNl < 0 && len === CHUNK) {
          // One line longer than a whole chunk: skip it (counted as a gap) instead of stalling on it forever.
          const next = this.findNewline(file, fsState.offset + len, st.size);
          if (next >= 0) {
            this.stats.gaps++;
            fsState.offset = next + 1;
            examined = fsState.offset; // the rest after the skipped line is still unread
          } else examined = st.size; // the oversized line is still being written
          lastNl = -1;
        }
        if (lastNl >= 0) {
          const text = buf.subarray(0, lastNl + 1).toString("utf8");
          for (const line of text.split("\n")) {
            if (!line) continue;
            this.stats.lines++;
            for (const ev of this.parse(parser, line, fsState.state.p)) this.apply(ev, fsState, now);
          }
          fsState.offset += lastNl + 1;
        }
      }
      if (idle) this.flushPending(fsState, now);
      fsState.size = st.size;
      stmt(this.db,
          `INSERT INTO tail_files (path, parser, ino, size, offset, state_json, updated_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT DO UPDATE SET parser = excluded.parser, ino = excluded.ino, size = excluded.size, offset = excluded.offset, state_json = excluded.state_json, updated_at = excluded.updated_at`,
        )
        .run(file, parser, st.ino, st.size, fsState.offset, JSON.stringify(fsState.state), now);
    });
    // Only a fully examined file is cached as unchanged; anything left unread keeps the file on the slow path.
    const more = examined < st.size;
    if (more) this.seen.delete(file);
    else this.seen.set(file, { size: st.size, ino: st.ino, pending: Object.keys(fsState.state.pending ?? {}).length > 0 });
    return more;
  }

  private findNewline(file: string, from: number, size: number): number {
    const fd = fs.openSync(file, "r");
    try {
      const b = Buffer.alloc(1024 * 1024);
      for (let pos = from; pos < size; pos += b.length) {
        const n = fs.readSync(fd, b, 0, b.length, pos);
        const i = b.subarray(0, n).indexOf(0x0a);
        if (i >= 0) return pos + i;
        if (n === 0) break;
      }
      return -1;
    } finally {
      fs.closeSync(fd);
    }
  }

  private parse(parser: ParserId, line: string, p: any): ParsedEvent[] {
    if (parser === "claude") return parseClaudeLine(line, p);
    if (parser === "codex") return parseCodexLine(line, p);
    if (parser === "antigravity") return parseAntigravityLine(line, p);
    if (parser === "gemini-cli") return parseGeminiJsonlLine(line, p);
    if (parser === "cursor") return parseCursorTranscriptLine(line, p);
    const m = this.roots.manifests.get(parser.slice("manifest:".length));
    return m ? parseManifestLine(m, line) : [];
  }

  /**
   * The time an event happened: its own timestamp, else the last timestamp seen earlier in the same file, else the
   * file's modification time. Never the time Align happened to read it.
   */
  private when(ev: { ts?: string | null }, fsState: FileState): number {
    const t = ev.ts ? Date.parse(ev.ts) : NaN;
    if (Number.isFinite(t)) {
      fsState.state.last_ts = Math.max(fsState.state.last_ts ?? 0, t);
      return t;
    }
    return fsState.state.last_ts ?? fsState.mtime;
  }

  private apply(ev: ParsedEvent, fsState: FileState, now: number): void {
    if (ev.kind !== "gap" && ev.kind !== "retract") (ev as any).at = this.when(ev as any, fsState);
    switch (ev.kind) {
      case "session": {
        // A subagent with no folder of its own works in its parent's.
        const cwd = ev.cwd ?? (ev.parent_session_id ? ((this.db.prepare("SELECT cwd FROM sessions WHERE session_id = ?").get(ev.parent_session_id) as { cwd: string | null } | undefined)?.cwd ?? null) : null);
        touchSession(this.db, { session_id: ev.native_session_id, harness: ev.harness, capture_tier: ev.harness.startsWith("manifest") ? "manifest" : "watcher", cwd, kind: "control", status: "ok" }, (ev as any).at, now);
        this.captureRules(ev.native_session_id, (ev as any).at, now);
        return;
      }
      case "request": {
        if (!ev.finalized) {
          const pending = (fsState.state.pending ??= {});
          pending[ev.provider_id] = ev;
          const keys = Object.keys(pending);
          ev.ts = new Date((ev as any).at).toISOString(); // held rows keep the time they were seen at
          if (keys.length > MAX_PENDING) this.record(pending[keys[0]], now), delete pending[keys[0]];
          return;
        }
        if (fsState.state.pending) delete fsState.state.pending[ev.provider_id];
        this.record({ ...ev, ts: new Date((ev as any).at).toISOString() }, now);
        return;
      }
      case "retract":
        retractSpend(this.db, ev.group);
        return;
      case "gap":
        this.stats.gaps++;
        return;
      case "exec":
        this.exec({ ...ev, ts: new Date((ev as any).at).toISOString() }, now);
        return;
      case "root_turn":
        return;
      case "prompt": {
        const ts: number = (ev as any).at;
        this.ensureSession(ev.native_session_id, ev.harness, ts, now);
        recordPrompt(this.db, ev.native_session_id, ev.text, ts);
        return;
      }
      case "assistant_text": {
        const ts: number = (ev as any).at;
        this.ensureSession(ev.native_session_id, ev.harness, ts, now);
        recordAssistantSummary(this.db, ev.native_session_id, ev.text, ts, ev.final);
        return;
      }
    }
  }

  private flushPending(fsState: FileState, now: number): void {
    for (const ev of Object.values(fsState.state.pending ?? {}) as UsageEvent[]) this.record(ev, now);
    fsState.state.pending = {};
  }

  private record(ev: UsageEvent, now: number): void {
    const c = ev.counts;
    const ts = ev.ts ? Date.parse(ev.ts) : now;
    this.ensureSession(ev.native_session_id, ev.harness, ts, now);
    // The proxy may have recorded this request already: the log's row says more, and replaces that one.
    if (c && ev.harness === "claude-code") retractSpend(this.db, proxyGroup(ev.provider_id));
    recordSpend(this.db, {
      request_key: `${ev.harness}:${ev.provider_id}`,
      ts,
      session_id: ev.native_session_id,
      harness: ev.harness,
      provider: ev.provider,
      model: ev.model,
      query_source: ev.query_source === "unknown" ? "main" : ev.query_source,
      input_tokens: c?.input ?? 0,
      output_tokens: c?.output ?? 0,
      cache_read_tokens: c?.cache_read ?? 0,
      cache_write_5m: c?.cache_write_5m ?? 0,
      cache_write_1h: c?.cache_write_1h ?? 0,
      ...(c ? { cache_write_unsplit: c.cache_write_unsplit } : {}),
      total_input_for_long_context: ev.total_input,
      source: `${ev.harness}:${ev.source}${ev.fast ? FAST_SOURCE : ""}`,
      fast: ev.fast,
      retract_group: ev.retract_group ?? null,
      force_unpriced: c ? null : "invalid_counters",
    });
    // Context fill of the main thread: the whole prompt this request sent (fresh input, cache reads and writes).
    if (c && (ev.query_source === "main" || ev.query_source === "unknown") && ev.model !== "antigravity-checkpoint") {
      const ctx = ev.total_input ?? c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit;
      recordContextTokens(this.db, ev.native_session_id, ctx, ts);
    }
    this.stats.requests++;
  }

  /**
   * Repo rule files (AGENTS.md, CLAUDE.md, ...) for a session seen only through its transcript, once, when it sits in
   * a repository and was active in the last day. Hooked sessions capture their own; older history is not stamped with
   * today's rules.
   */
  private rulesTried = new Set<string>();
  private captureRules(session_id: string, ts: number, now: number): void {
    if (ts < now - DAY || this.rulesTried.has(session_id)) return;
    const s = stmt(this.db, "SELECT repo_root, cwd, capture_tier, current_steering_id FROM sessions WHERE session_id = ?").get(session_id) as
      | { repo_root: string | null; cwd: string | null; capture_tier: string; current_steering_id: string | null }
      | undefined;
    if (!s || s.current_steering_id || s.capture_tier === "native" || !s.repo_root) return;
    this.rulesTried.add(session_id);
    const rules = captureRepoRules(s.repo_root, s.cwd);
    if (rules.length) updateSessionSteering(this.db, session_id, { kind: "repo_rule", sources: rules }, now);
  }

  private ensureSession(session_id: string, harness: string, ts: number, now = Date.now()): void {
    const exists = stmt(this.db, "SELECT 1 FROM sessions WHERE session_id = ?").get(session_id);
    if (!exists) touchSession(this.db, { session_id, harness, capture_tier: "watcher", kind: "control", status: "ok" }, ts, now);
  }

  private exec(ev: Extract<ParsedEvent, { kind: "exec" }>, now: number): void {
    const s = stmt(this.db, "SELECT capture_tier, cwd FROM sessions WHERE session_id = ?").get(ev.native_session_id) as { capture_tier: string; cwd: string | null } | undefined;
    if (s?.capture_tier === "native") return; // hooks already record this session's tool calls
    // The call itself or its per-item ids "<call>#<n>": an exact match plus a range ('#' < '$'), both on ev_call.
    const seen = stmt(this.db, "SELECT status FROM exec_events WHERE session_id = ? AND (call_id = ? OR (call_id >= ? AND call_id < ?))")
      .all(ev.native_session_id, ev.call_id, `${ev.call_id}#`, `${ev.call_id}$`) as { status: string }[];
    if (ev.status === "started" ? seen.length > 0 : seen.some((x) => x.status !== "started")) return;
    const ts = ev.ts ? Date.parse(ev.ts) : now;
    // Raw rows before raw_complete_since may have expired, so a call that old cannot be deduped: a re-read (after an
    // upgrade) would insert it again and count it twice in the daily rollups, which already hold it.
    const rawFrom = rawCompleteSince(this.db);
    if (rawFrom != null && ts < rawFrom) return;
    const tool = normalizeTool(ev.tool_name, ev.tool_input, ev.cwd ?? s?.cwd, { expandCodeMode: true });
    const codeMode = isCodeModeScript(ev.tool_name, ev.tool_input);
    const outcomes = codeMode && ev.status !== "started" ? codeModeOutcomes(tool.items, ev.output_text ?? "") : null;
    tool.items.forEach((it, i) => {
      const o = outcomes?.[i];
      ingestEvent(this.db, {
        ts, session_id: ev.native_session_id, harness: ev.harness, capture_tier: "watcher", cwd: ev.cwd ?? undefined, call_id: tool.items.length > 1 ? `${ev.call_id}#${i}` : ev.call_id,
        kind: it.kind, tool_name: ev.tool_name, target: it.target, args: codeMode ? null : ev.tool_input, status: it.via === "shell" && ev.status !== "started" ? "unconfirmed" : o?.status ?? ev.status,
        exit_code: o ? o.exit_code : ev.exit_code ?? null, error: (o?.status ?? ev.status) === "error" ? ev.error ?? ev.output_text?.slice(0, 300) ?? null : null,
        output: ev.status !== "started" && (it.kind === "shell" || it.kind === "git" || it.kind === "mcp") ? ev.output_text ?? null : null,
      }, now);
    });
    this.captureRules(ev.native_session_id, ts, now);
    this.stats.exec++;
  }
}

/** Tier B transcript lines: dotted field paths from the manifest, optional equality match on other fields. */
export function parseManifestLine(m: Manifest, line: string): ParsedEvent[] {
  const t = m.transcript;
  if (!t || !line.trim()) return [];
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  for (const [k, v] of Object.entries(t.match ?? {})) if (pick(row, k) !== v) return [];
  const f = t.fields;
  const session = pick(row, f.session_id);
  const model = pick(row, f.model);
  if (typeof session !== "string" || typeof model !== "string") return [];
  const n = (k: string): number | null => {
    if (!f[k]) return 0;
    const v = pick(row, f[k]);
    return v == null ? 0 : Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null;
  };
  const counts = { input: n("input_tokens"), output: n("output_tokens"), cache_read: n("cache_read_tokens"), cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: n("cache_write_tokens") };
  const valid = Object.values(counts).every((x) => x !== null);
  const reqId = f.request_id ? pick(row, f.request_id) : null;
  const ts = f.ts ? pick(row, f.ts) : null;
  const tsIso = typeof ts === "string" || typeof ts === "number" ? new Date(ts).toISOString() : null;
  return [
    { kind: "session", harness: m.id, native_session_id: session, cwd: f.cwd ? ((pick(row, f.cwd) as string) ?? null) : null, ts: tsIso },
    {
      kind: "request", harness: m.id, provider: f.provider ? String(pick(row, f.provider) ?? providerForModel(model)) : providerForModel(model),
      provider_id: typeof reqId === "string" || typeof reqId === "number" ? String(reqId) : `${session}:${tsIso}:${counts.input}:${counts.output}`,
      native_session_id: session, ts: tsIso, model, query_source: "main", counts: valid ? (counts as any) : null, finalized: true, root_turn: null, source: "manifest",
    },
  ];
}
