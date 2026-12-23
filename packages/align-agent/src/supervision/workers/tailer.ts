// Incremental JSONL transcript tailer. Reads only the bytes appended since the last pass (offset per file in
// tail_files), never past the last complete line, and restarts a file whose inode changed or that shrank.
//
// Claude Code requests repeat per content block and only the row with a stop_reason is final, so unfinalized rows are
// held in the file's state and billed from their last copy once the file has been idle 10 minutes. Tool calls found in
// transcripts become exec events for sessions with no native hooks. For a hooked session the hooks are the better
// record, and the transcript fills in the calls they did not deliver (the service was off, or no answer came in time),
// matched by call id so that no call is stored twice.
// A provider error line (a usage limit, an overload) becomes one `control` event for every session, hooked or not.
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { tx, stmt } from "../db/open.ts";
import { cleanTarget, type EventKind, ingestEvent, markIdle, recordAssistantSummary, recordContextTokens, recordPrompt, touchSession } from "../engine/ingest.ts";
import { markPacketsChanged } from "../engine/handoff.ts";
import { answerPermissionPrompts, openEscalation, resolveOpenEscalations } from "../engine/mailbox.ts";
import { missionsOf } from "../engine/missed.ts";
import { rawCompleteSince } from "../engine/retention.ts";
import { codeModeOutcomes, isCodeModeScript, normalizeTool } from "../engine/normalize.ts";
import { PROVIDER_ERROR_TOOL, providerErrorText, type ParsedEvent, type UsageEvent } from "../spend/events.ts";
import { pricedSource, proxyGroup, recordSpend, retractSpend } from "../spend/record.ts";
import { DAY, MIN } from "../time.ts";
import { captureRepoRules, updateSessionSteering } from "../engine/steering.ts";
import { resetGate, shellResponseBackgrounded } from "../engine/verify-gate.ts";
import type { TailerStats } from "./tailer-health.ts";
import { breakerSafely, checkContextBloat } from "../engine/breakers.ts";
import { BLOAT_TRANSCRIPT_BYTES } from "../engine/mc-thresholds.ts";
import { initParserState, parseLineFor, transcriptPatterns, type ParserId, type ParserState, type TranscriptRoots } from "./transcripts.ts";

export type TailerRoots = TranscriptRoots;
export { parseManifestLine } from "./transcripts.ts";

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
/**
 * How long a hooked session's log line waits for the hook of the same call. Both are written within moments, and the
 * hook's row says more (what a file held before and after).
 */
export const HOOK_GRACE_MS = 5_000;
/** How many chunks of its first session's log a fork has read before its own copy of it is judged (copied). */
const FORK_CHUNKS = 32;
/** Lines one file may hold back for their hooks. Past this the oldest is taken at once. */
const MAX_HELD = 200;
/** A log line held back for its hook, and when it happened. */
interface HeldLine { at: number; ev: Extract<ParsedEvent, { kind: "exec" | "turn_end" }> }

/** Rollouts discoverRecent found stay "hot" (re-read every tick) this long. */
export const RECENT_HOT_MS = 10 * MIN;
/** An unchanged day folder is listed again on every 5th tick anyway (coarse folder mtimes, same-millisecond writes). */
export const RECENT_RELIST_EVERY = 5;
/**
 * One discoverRecent tick reads at most this many rollouts and stops starting reads after this many milliseconds (one
 * read is at most one 512 KiB chunk). Files left over are read first on the next tick, 2 s later, so a burst of new
 * Codex threads (align-d starting after a busy hour) never holds the event loop in one synchronous tick.
 */
export const RECENT_MAX_READS = 8;
export const RECENT_BUDGET_MS = 20;
/** sessions.transcript_bytes is written at most this often per file. */
export const TRANSCRIPT_BYTES_EVERY_MS = MIN;
const ROLLOUT = /^rollout-.*\.jsonl$/;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * The Codex day folders (`sessions/YYYY/MM/DD`, relative) a new rollout can land in at `now`, without repeats: local
 * today, local yesterday (a session started before midnight), UTC today, then local tomorrow, UTC tomorrow and UTC
 * yesterday. Codex names day folders by the local date of its own process, which need not be align-d's: align-d runs
 * as a service in the system time zone (launchd, systemd, Task Scheduler), and a shell may set another TZ, up to 14
 * hours ahead of UTC or 12 behind. Each folder costs one stat a tick.
 */
export function recentCodexDayFolders(now: number): string[] {
  const t = new Date(now);
  const y = t.getFullYear();
  const m = t.getMonth();
  const d = t.getDate();
  // Noon, so a DST change never moves a local day to another one.
  const local = (offset: number): Date => new Date(y, m, d + offset, 12);
  const utc = (offset: number): Date => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + offset, 12));
  const fromLocal = (x: Date): string => path.join(String(x.getFullYear()), pad2(x.getMonth() + 1), pad2(x.getDate()));
  const fromUtc = (x: Date): string => path.join(String(x.getUTCFullYear()), pad2(x.getUTCMonth() + 1), pad2(x.getUTCDate()));
  const out = [fromLocal(local(0)), fromLocal(local(-1)), fromUtc(utc(0)), fromLocal(local(1)), fromUtc(utc(1)), fromUtc(utc(-1))];
  return [...new Set(out)];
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
  /** Size, inode, pending-flush state and next due time per file after our last read, so unchanged files skip the database. */
  private seen = new Map<string, { size: number; ino: number; pending: boolean; due: number | null }>();
  /** When the current cycle began: every known log is read at least up to here once it ends. */
  private cycleAt = 0;
  /** Every known log was read at least up to this time. */
  readTo = 0;
  /** Sessions a tool call was read for since the last file was done: a handoff built meanwhile did not know it. */
  private filled = new Set<string>();
  /** True between polls while a cycle is unfinished. */
  midCycle = false;
  /** discoverRecent: per day folder, its mtime when last listed and the ticks since. */
  private dayFolders = new Map<string, { mtimeMs: number; skipped: number }>();
  /** discoverRecent: rollouts found in the last 10 minutes and when, re-read every tick. */
  private hot = new Map<string, number>();
  /** The session each transcript file belongs to (from its session events), for transcript_bytes. */
  private fileSession = new Map<string, string>();
  /** The size last written to transcript_bytes per file, and when. */
  private bytesWritten = new Map<string, { at: number; size: number }>();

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
    return transcriptPatterns(this.roots);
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
   * Fast Codex discovery (align-d calls it every 2 s): finds new rollouts in the recent day folders and reads each
   * once at once, so a fresh Codex thread has its session row before its first tool call instead of waiting for the
   * once-a-minute rediscovery and the next cycle. Cheap when nothing changed: one stat per day folder (3 or 4), a
   * listing only when a folder's mtime moved or on every 5th tick, and one stat per hot file. Reads are bounded per tick
   * (RECENT_MAX_READS, RECENT_BUDGET_MS; at least one read always runs): a new file past the bound is kept hot and read
   * first on a later tick, and the hot files take turns. `deferred` counts the files left for later.
   */
  discoverRecent(now = Date.now(), opts: { maxReads?: number; budgetMs?: number } = {}): { found: number; read: number; deferred: number; ms: number } {
    const started = performance.now();
    const maxReads = opts.maxReads ?? RECENT_MAX_READS;
    const budgetMs = opts.budgetMs ?? RECENT_BUDGET_MS;
    let found = 0;
    let read = 0;
    let deferred = 0;
    const canRead = (): boolean => read === 0 || (read < maxReads && performance.now() - started < budgetMs);
    const base = path.join(this.roots.codexHome, "sessions");
    const fresh = new Set<string>();
    /** New files past this tick's read bound. */
    const held = new Set<string>();
    const wanted = new Set<string>();
    for (const rel of recentCodexDayFolders(now)) {
      const dir = path.join(base, rel);
      wanted.add(dir);
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(dir).mtimeMs;
      } catch {
        this.dayFolders.delete(dir);
        continue;
      }
      const prev = this.dayFolders.get(dir);
      if (prev && prev.mtimeMs === mtimeMs && prev.skipped < RECENT_RELIST_EVERY - 1) {
        prev.skipped++;
        continue;
      }
      this.dayFolders.set(dir, { mtimeMs, skipped: 0 });
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!ROLLOUT.test(name)) continue;
        const f = path.join(dir, name);
        if (this.known.has(f)) continue;
        try {
          this.remember(f, "codex", fs.statSync(f).mtimeMs, now);
        } catch {
          continue; // vanished
        }
        if (!this.known.has(f)) continue; // too old to tail
        found++;
        if (!canRead()) {
          held.add(f);
          continue;
        }
        fresh.add(f);
        this.hot.set(f, now);
        try {
          this.readFile(f, "codex", now);
          read++;
        } catch {
          /* unreadable now: poll() retries it */
        }
      }
    }
    for (const dir of this.dayFolders.keys()) if (!wanted.has(dir)) this.dayFolders.delete(dir);
    if (held.size) {
      // Hot and first in line, so a later tick reads them before the files already read.
      this.hot = new Map([...[...held].map((f): [string, number] => [f, now]), ...[...this.hot].filter(([f]) => !held.has(f))]);
      deferred += held.size;
    }
    const turn: [string, number][] = [];
    for (const [f, at] of this.hot) {
      if (now - at > RECENT_HOT_MS || !this.known.has(f)) {
        this.hot.delete(f);
        continue;
      }
      if (fresh.has(f) || held.has(f)) continue;
      if (!canRead()) {
        deferred++;
        continue;
      }
      try {
        this.readFile(f, "codex", now); // one stat when nothing was appended
        read++;
        turn.push([f, at]);
      } catch {
        this.hot.delete(f); // vanished
      }
    }
    // The files read this tick go to the back of the line, so with more hot files than one tick reads they take turns.
    for (const [f, at] of turn) {
      this.hot.delete(f);
      this.hot.set(f, at);
    }
    this.stats.files = this.known.size;
    return { found, read, deferred, ms: performance.now() - started };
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
      for (const s of stmt(this.db, "SELECT transcript_path FROM sessions WHERE last_active_at >= ? AND transcript_path IS NOT NULL").all(this.lastDiscover) as { transcript_path: string }[]) this.addNamed(s.transcript_path, now);
      // A new cycle: newest files first, so recent windows are complete within seconds while history backfills.
      this.order = [...this.known.keys()].sort((a, b) => (this.mtimes.get(b) ?? 0) - (this.mtimes.get(a) ?? 0));
      this.frontierBroken = false;
      this.frontier = null;
      this.cycleAt = now;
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
    if (!more && !failed) this.noteWhole((this.readTo = this.cycleAt));
    if (!more && !failed && !this.stuck.size) {
      this.stats.caught_up = true;
      this.stats.complete_since = this.frontier ?? this.stats.complete_since;
    }
    return more;
  }

  /** A log its session's hooks named, which may be younger than the last discovery. Only where that would have found it. */
  private addNamed(file: string, now: number): void {
    if (this.known.has(file) || !file.endsWith(".jsonl")) return;
    const parser = file.startsWith(path.join(this.roots.claudeDir, "projects") + path.sep) ? "claude" : file.startsWith(path.join(this.roots.codexHome, "sessions") + path.sep) ? "codex" : null;
    try {
      if (parser) this.remember(file, parser, fs.statSync(file).mtimeMs, now);
    } catch {
      /* not written yet */
    }
  }

  private load(file: string, parser: ParserId, ino: number): FileState {
    const r = stmt(this.db, "SELECT * FROM tail_files WHERE path = ?").get(file) as any;
    if (r && r.ino === ino && r.parser === parser) return { parser, mtime: 0, ino, size: r.size, offset: r.offset, state: JSON.parse(r.state_json) };
    return { parser, mtime: 0, ino, size: 0, offset: 0, state: this.initState(file, parser) };
  }

  private initState(file: string, parser: ParserId): ParserState {
    return initParserState(file, parser);
  }

  /**
   * Read what a session's own log holds now, before its stop is judged: a check whose hook was lost is then in the
   * record. The turn is over, so no line waits for its hook. At most one chunk; a longer rest (true) is left to poll().
   */
  catchUp(session_id: string, now = Date.now()): boolean {
    const s = stmt(this.db, "SELECT transcript_path FROM sessions WHERE session_id = ?").get(session_id) as { transcript_path: string | null } | undefined;
    const file = s?.transcript_path;
    if (!file) return false;
    this.addNamed(file, now);
    try {
      const parser = this.known.get(file);
      return (parser === "claude" || parser === "codex") && this.readFile(file, parser, now, true);
    } catch {
      return false; // unreadable now: poll() tries again and reports it
    }
  }

  /**
   * Returns true when the file still has unread bytes after this call. `settled`: every hook of what was read has come
   * or never will, so no line is held back for one.
   */
  private readFile(file: string, parser: ParserId, now: number, settled = false): boolean {
    const st = fs.statSync(file);
    this.mtimes.set(file, st.mtimeMs);
    const known = this.seen.get(file);
    // Fast path: nothing appended since our last read, no held rows waiting for the idle flush, no held line due.
    if (known && known.ino === st.ino && known.size === st.size && !(known.pending && now - st.mtimeMs > IDLE_FLUSH_MS) && !(known.due !== null && (settled || now >= known.due))) {
      this.noteBytes(file, st.size, now); // a size held back by the once-a-minute limit is written when due
      return false;
    }
    let fsState = this.load(file, parser, st.ino);
    if (st.size < fsState.offset) fsState = { parser, mtime: 0, ino: st.ino, size: 0, offset: 0, state: this.initState(file, parser) };
    fsState.mtime = st.mtimeMs;
    const grew = st.size > fsState.offset;
    /** Bytes examined so far: read, or a trailing partial line that waits for the file to grow. */
    let examined = fsState.offset;
    const idle = now - st.mtimeMs > IDLE_FLUSH_MS;
    const remember = (): void => {
      this.seen.set(file, { size: st.size, ino: st.ino, pending: Object.keys(fsState.state.pending ?? {}).length > 0, due: heldDue(fsState) });
    };
    if (!grew && !(idle && Object.keys(fsState.state.pending ?? {}).length) && !(heldDue(fsState) !== null && (settled || now >= heldDue(fsState)!))) {
      remember();
      this.noteBytes(file, st.size, now, fsState);
      return false;
    }
    tx(this.db, () => {
      this.takeHeld(fsState, now, settled);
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
            for (const ev of this.parse(parser, line, fsState.state.p)) this.apply(ev, fsState, now, file, settled);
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
      this.noteBytes(file, st.size, now, fsState);
      if (this.filled.size) markPacketsChanged(this.db, missionsOf(this.db, this.filled));
      this.filled.clear();
    });
    // Only a fully examined file is cached as unchanged; anything left unread keeps the file on the slow path.
    const more = examined < st.size;
    if (!more) this.noteFilled(file, st.mtimeMs, parser);
    if (more) this.seen.delete(file);
    else remember();
    return more;
  }

  /**
   * Store the transcript's size on its session (sessions.transcript_bytes; this tailer is the column's only writer),
   * at most once a minute per file. The session comes from the file's session events, or after a restart from the
   * parser state saved with the file (Codex main threads and Claude main transcripts). Subagent files have none.
   */
  private noteBytes(file: string, size: number, now: number, fsState?: FileState): void {
    let session_id = this.fileSession.get(file);
    if (!session_id && fsState) {
      session_id = sessionOfState(fsState.parser, fsState.state?.p) ?? undefined;
      if (session_id) this.fileSession.set(file, session_id);
    }
    if (!session_id) return;
    const last = this.bytesWritten.get(file);
    if (last && (last.size === size || now - last.at < TRANSCRIPT_BYTES_EVERY_MS)) return;
    // A size at or past the bloat threshold reads the stored size first, so the crossing is seen once (breakers.ts).
    const before = size >= BLOAT_TRANSCRIPT_BYTES
      ? (stmt(this.db, "SELECT transcript_bytes FROM sessions WHERE session_id = ?").get(session_id) as { transcript_bytes: number | null } | undefined)
      : undefined;
    const changed = Number(stmt(this.db, "UPDATE sessions SET transcript_bytes = ? WHERE session_id = ?").run(size, session_id).changes) > 0;
    // With no session row yet, size -1 makes the next try (at most a minute later) write the real size.
    this.bytesWritten.set(file, { at: now, size: changed ? size : -1 });
    if (changed && before) {
      const ts = this.mtimes.get(file) ?? now;
      breakerSafely(this.db, () => checkContextBloat(this.db, session_id, { tokens: null, bytes: before.transcript_bytes ?? null }, { tokens: null, bytes: size }, ts, now));
    }
  }

  /**
   * A main transcript read to its end holds every call its session made before the hooks began (exec() above took them),
   * so the session's record is whole again. Only for the apps whose transcripts list tool calls.
   */
  private noteFilled(file: string, mtimeMs: number, parser: ParserId): void {
    if (parser !== "claude" && parser !== "codex") return;
    const session_id = this.fileSession.get(file);
    if (session_id) this.whole(session_id, Math.ceil(mtimeMs));
  }

  /**
   * The same for a log nothing was added to since the hooks began (a resumed session waiting for its person): every
   * known log was read to its end at `at`, and an app writes its log within moments of what happened.
   */
  private noteWhole(at: number): void {
    const partial = stmt(this.db, "SELECT session_id FROM sessions WHERE recorded_from <= ?").all(at - HOOK_GRACE_MS) as { session_id: string }[];
    if (!partial.length) return;
    const read = new Set<string>();
    for (const [file, id] of this.fileSession) if (this.known.get(file) === "claude" || this.known.get(file) === "codex") read.add(id);
    for (const { session_id } of partial) if (read.has(session_id)) this.whole(session_id, at);
  }

  /** Whether the session's log is its record (its hooks do not say how a call ended), and is one of those read here. */
  readsAll(session_id: string): boolean {
    if ((stmt(this.db, "SELECT capture_tier FROM sessions WHERE session_id = ?").get(session_id) as { capture_tier: string } | undefined)?.capture_tier !== "watcher") return false;
    for (const [file, id] of this.fileSession) if (id === session_id && ["claude", "codex"].includes(this.known.get(file)!)) return true;
    return false;
  }

  /** The session's log was read past the moment the hooks took over: nothing before it is missing now. */
  private whole(session_id: string, to: number): void {
    const r = stmt(this.db, "UPDATE sessions SET recorded_from = NULL WHERE session_id = ? AND recorded_from <= ?").run(session_id, to);
    if (Number(r.changes)) markPacketsChanged(this.db, missionsOf(this.db, [session_id]));
  }

  private hold(fsState: FileState, line: HeldLine, now: number): void {
    const held: HeldLine[] = (fsState.state.held ??= []);
    held.push(line);
    if (held.length > MAX_HELD) this.late(held.shift()!, now, fsState);
  }

  /** Take in the held lines whose hooks have had their time, oldest first. A hook that came meanwhile has the call. */
  private takeHeld(fsState: FileState, now: number, settled: boolean): void {
    const held = (fsState.state.held ?? []) as HeldLine[];
    while (held.length && (settled || now - held[0].at >= HOOK_GRACE_MS)) this.late(held.shift()!, now, fsState);
  }

  private late(line: HeldLine, now: number, fsState: FileState): void {
    if (line.ev.kind === "exec") this.exec(line.ev, now, fsState, true);
    else this.turnEnd(line.ev, now, null);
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
    return parseLineFor(parser, line, p, this.roots.manifests);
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

  private apply(ev: ParsedEvent, fsState: FileState, now: number, file: string, settled: boolean): void {
    if (ev.kind !== "gap" && ev.kind !== "retract") (ev as any).at = this.when(ev as any, fsState);
    switch (ev.kind) {
      case "session": {
        // A subagent with no folder of its own works in its parent's.
        const cwd = ev.cwd ?? (ev.parent_session_id ? ((this.db.prepare("SELECT cwd FROM sessions WHERE session_id = ?").get(ev.parent_session_id) as { cwd: string | null } | undefined)?.cwd ?? null) : null);
        touchSession(this.db, {
          session_id: ev.native_session_id, harness: ev.harness, capture_tier: ev.harness.startsWith("manifest") ? "manifest" : "watcher", cwd,
          kind: "control", status: "ok", transcript_path: file, model: ev.model ?? null,
        }, (ev as any).at, now);
        this.fileSession.set(file, ev.native_session_id);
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
        this.exec({ ...ev, ts: new Date((ev as any).at).toISOString() }, now, fsState, settled);
        return;
      case "turn_end":
        this.turnEnd({ ...ev, ts: new Date((ev as any).at).toISOString() }, now, settled ? null : fsState);
        return;
      case "root_turn":
        return;
      case "prompt": {
        const ts: number = (ev as any).at;
        this.ensureSession(ev.native_session_id, ev.harness, ts, now);
        if (recordPrompt(this.db, ev.native_session_id, ev.text, ts)) this.prompted(ev.native_session_id, ev.harness, ts, now);
        return;
      }
      case "assistant_text": {
        const ts: number = (ev as any).at;
        this.ensureSession(ev.native_session_id, ev.harness, ts, now);
        recordAssistantSummary(this.db, ev.native_session_id, ev.text, ts, ev.final);
        return;
      }
      case "provider_error":
        this.providerError(ev, (ev as any).at, now, fsState);
        // Claude Code writes this line when it gives up on the turn, as its StopFailure hook says.
        if (ev.harness === "claude-code" && !fsState.state.p?.subagent) this.turnEnd({ kind: "turn_end", harness: ev.harness, native_session_id: ev.native_session_id, ts: new Date((ev as any).at).toISOString() }, now, settled ? null : fsState);
        return;
    }
  }

  /**
   * A model call the provider refused or failed (spec 5.2.3), stored as one `control` event: tool_name
   * "ProviderError", target "turn", status "error", error "<code> <http status or -> <quota or transient>", call id
   * "perr:<ref>", and the reset time (when the log gave one) in args. engine/detectors.ts quotaOrOverload reads these
   * rows. Reading the same line again stores nothing (the call id is already there). Unlike exec(), a session
   * captured through hooks gets the row too: no hook reports a Codex usage limit, and Claude Code's StopFailure hook
   * carries no reset time. The detector counts a hook row and a transcript row of one failure once.
   *
   * The row is a report, not activity (ExecEventInput.report): the line is usually read seconds after the Stop hook
   * marked the session idle, and the session that just stopped on its limit must not read as working again.
   */
  private providerError(ev: Extract<ParsedEvent, { kind: "provider_error" }>, ts: number, now: number, fsState: FileState): void {
    const call_id = `perr:${ev.ref}`;
    if (stmt(this.db, "SELECT 1 FROM exec_events WHERE session_id = ? AND call_id = ? LIMIT 1").get(ev.native_session_id, call_id)) return;
    // As in exec(): a row older than the raw history kept may have expired, so it cannot be told from a new one.
    const rawFrom = rawCompleteSince(this.db);
    if (rawFrom != null && ts < rawFrom) return;
    if (this.copied(fsState, ev.native_session_id, { id: call_id, kind: "control", target: "turn" }, ts, now)) return;
    ingestEvent(this.db, {
      ts, session_id: ev.native_session_id, harness: ev.harness, capture_tier: "watcher", call_id,
      kind: "control", tool_name: PROVIDER_ERROR_TOOL, target: "turn", status: "error",
      error: providerErrorText(ev), args: ev.resets_at == null ? null : { resets_at: ev.resets_at }, report: true,
    }, now);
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
      source: pricedSource(`${ev.harness}:${ev.source}`, ev),
      fast: ev.fast,
      us_only: ev.us_only,
      retract_group: ev.retract_group ?? null,
      force_unpriced: c ? null : "invalid_counters",
    });
    // Context fill of the main thread: the whole prompt this request sent (fresh input, cache reads and writes).
    if (c && (ev.query_source === "main" || ev.query_source === "unknown") && ev.model !== "antigravity-checkpoint") {
      const ctx = ev.total_input ?? c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit;
      recordContextTokens(this.db, ev.native_session_id, ctx, ts, now);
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

  /**
   * The person wrote to the agent. When the session did nothing since, no prompt hook was heard: the session is at work
   * again, its next stop is a new one, and what it had asked before is settled (hooks/handler.ts "prompt").
   */
  private prompted(session_id: string, harness: string, ts: number, now: number): void {
    const s = stmt(this.db, "SELECT last_active_at, proof_gate_at FROM sessions WHERE session_id = ?").get(session_id) as { last_active_at: number; proof_gate_at: number | null } | undefined;
    if (!s || s.last_active_at >= ts) return;
    touchSession(this.db, { session_id, harness, capture_tier: "watcher", kind: "control", status: "ok" }, ts, now);
    if (s.proof_gate_at !== null && s.proof_gate_at < ts) resetGate(this.db, session_id);
    resolveOpenEscalations(this.db, session_id, "dismissed", ts);
  }

  /** The turn ended and no stop hook said so: the session waits at its prompt since then (hooks/handler.ts "stop"). */
  private turnEnd(ev: Extract<ParsedEvent, { kind: "turn_end" }>, now: number, fsState: FileState | null): void {
    const ts = ev.ts ? Date.parse(ev.ts) : now;
    const s = stmt(this.db, "SELECT status, last_active_at FROM sessions WHERE session_id = ?").get(ev.native_session_id) as { status: string; last_active_at: number } | undefined;
    if (!s || s.status !== "active" || s.last_active_at > ts) return;
    if (fsState && now - ts < HOOK_GRACE_MS) this.hold(fsState, { at: Math.min(ts, now), ev }, now);
    else markIdle(this.db, ev.native_session_id, ts, ev.interrupted);
  }

  /**
   * One tool call or its result. For a session read only from its log (every Codex session: its hooks say nothing of
   * how a call ended) this is the record. For a hooked one it is the call the hooks did not deliver: one with no row
   * under its id, or a result whose call was seen to start. A line young enough for its hook to be on the way is held
   * back (HOOK_GRACE_MS) unless `settled`.
   */
  private exec(ev: Extract<ParsedEvent, { kind: "exec" }>, now: number, fsState: FileState, settled: boolean): void {
    const s = stmt(this.db, "SELECT capture_tier, status, cwd, recorded_from FROM sessions WHERE session_id = ?").get(ev.native_session_id) as { capture_tier: string; status: string; cwd: string | null; recorded_from: number | null } | undefined;
    const ts = ev.ts ? Date.parse(ev.ts) : now;
    const hooked = s?.capture_tier === "native";
    // Made before the hooks began (sessions.recorded_from): history, whatever the session does now.
    const before = hooked && s.recorded_from != null && ts < s.recorded_from;
    // Only Claude Code gives a call one id in its hooks and its log. Another app's lost calls are counted (engine/missed.ts).
    if (hooked && !before && ev.harness !== "claude-code") return;
    const done = ev.status !== "started";
    // The usual case for a hooked session: the hook's row is there, under this very id.
    if (stmt(this.db, "SELECT 1 FROM exec_events WHERE session_id = ? AND call_id = ? AND (? OR status <> 'started') LIMIT 1").get(ev.native_session_id, ev.call_id, done ? 0 : 1)) return;
    // The call itself or its per-item ids "<call>#<n>", in one range of ev_call ('#' < '$'). Two conditions joined by
    // OR, or an ORDER BY, make SQLite walk every event of the session while the store has no statistics.
    const rows = (stmt(this.db, "SELECT event_id, call_id, status, kind, target, tool_name, subagent_id, repo_root, git_branch FROM exec_events WHERE session_id = ? AND call_id >= ? AND call_id < ?")
      .all(ev.native_session_id, ev.call_id, `${ev.call_id}$`) as unknown as StoredCall[])
      .filter((r) => r.call_id === ev.call_id || r.call_id.startsWith(`${ev.call_id}#`)).sort((a, b) => a.event_id - b.event_id);
    if (done ? rows.some((x) => x.status !== "started") : rows.length > 0) return;
    if (hooked && !before && !settled && now - ts < HOOK_GRACE_MS) return this.hold(fsState, { at: Math.min(ts, now), ev }, now);
    // Raw rows before raw_complete_since may have expired, so a call that old cannot be deduped: a re-read (after an
    // upgrade) would insert it again and count it twice in the daily rollups, which already hold it.
    const rawFrom = rawCompleteSince(this.db);
    if (rawFrom != null && ts < rawFrom) return;
    const tool = normalizeTool(ev.tool_name, ev.tool_input, ev.cwd ?? s?.cwd, { expandCodeMode: true });
    const codeMode = isCodeModeScript(ev.tool_name, ev.tool_input);
    const outcomes = codeMode && done ? codeModeOutcomes(tool.items, ev.output_text ?? "") : null;
    // A call that went on in the background returned before it finished, so its result proves nothing yet.
    const running = ev.status === "ok" && (ev.background === true || shellResponseBackgrounded(ev.output_text));
    // Codex can leave the exit status out. A script's text is then only about its command when it ran one.
    const alone = ev.harness === "codex" && done && tool.items.filter((it) => it.kind === "shell" || it.kind === "git").length === 1;
    const parts = tool.items.map((it, i) => ({ it, o: outcomes?.[i], id: tool.items.length > 1 ? `${ev.call_id}#${i}` : ev.call_id }));
    if (!rows.length && this.copied(fsState, ev.native_session_id, { ...parts[0].it, id: parts[0].id }, ts, now)) return;
    // A call seen to start is finished under the identity it started with: an app can name one tool two ways (hook and
    // log), and the checkout may be on another branch by now. Anything else would leave the call running for good.
    const open = rows.map((row) => ({ row, part: parts.find((p) => p.id === row.call_id) }));
    const calls = open.length ? open.map(({ row, part }) => ({ id: row.call_id, it: part?.it, o: part?.o, row })) : parts.map((p) => ({ ...p, row: null }));
    for (const { id, it, o, row } of calls) {
      const kind = row?.kind ?? it!.kind;
      const target = row && cleanTarget(it?.target) !== row.target ? row.target : it!.target;
      if (hooked && !before && !row && this.hookHas(ev.native_session_id, kind, target, ts)) continue;
      const shell = kind === "shell" || kind === "git";
      const status = it?.via === "shell" && done && ev.status !== "denied" ? "unconfirmed" : running && shell ? "unconfirmed" : o?.status ?? ev.status;
      ingestEvent(this.db, {
        ts, session_id: ev.native_session_id, harness: ev.harness, capture_tier: "watcher", cwd: ev.cwd ?? undefined, folder: it?.folder, call_id: id,
        kind, tool_name: row?.tool_name ?? ev.tool_name, target, args: codeMode ? null : ev.tool_input, status,
        exit_code: o ? o.exit_code : ev.exit_code ?? null, exit_unknown: alone && (o ?? ev).exit_code == null, error: status === "error" || status === "denied" ? ev.error ?? ev.output_text?.slice(0, 300) ?? null : null,
        output: done && (shell || kind === "mcp") ? ev.output_text ?? null : null,
        ...(row ? { repo_root: row.repo_root, git_branch: row.git_branch, subagent_id: row.subagent_id } : { subagent_id: ev.subagent_id, ...(hooked ? { git_branch: ev.git_branch } : {}) }),
        ...(before ? { report: true } : {}),
      }, now);
    }
    if (hooked && !before && !done && tool.escalation) {
      const w = stmt(this.db, "SELECT workstream_id FROM sessions WHERE session_id = ?").get(ev.native_session_id) as { workstream_id: string };
      openEscalation(this.db, { id: `esc_${ev.call_id}`, session_id: ev.native_session_id, harness: ev.harness, workstream_id: w.workstream_id, kind: tool.escalation.options.length > 1 ? "decision_fork" : "clarification", question: tool.escalation.question, options: tool.escalation.options }, ts);
    } else if (done && s?.status === "waiting_for_input") {
      // The question was answered, or the permission given: the call went on.
      if (tool.escalation) resolveOpenEscalations(this.db, ev.native_session_id, "answered", ts, `esc_${ev.call_id}`);
      answerPermissionPrompts(this.db, ev.native_session_id, { call_id: ev.call_id, tool_name: ev.tool_name }, ts);
    }
    this.captureRules(ev.native_session_id, ts, now);
    this.stats.exec++;
    this.filled.add(ev.native_session_id);
  }

  /** Whether a hook recorded this call without an id: an app version whose hooks send none. */
  private hookHas(session_id: string, kind: string, target: string | null, ts: number): boolean {
    return !!stmt(this.db, "SELECT 1 FROM exec_events INDEXED BY ev_session_ts WHERE session_id = ? AND ts >= ? AND ts <= ? AND kind = ? AND target IS ? AND call_id IS NULL LIMIT 1")
      .get(session_id, ts - HOOK_GRACE_MS, ts + HOOK_GRACE_MS, kind, cleanTarget(target));
  }

  /**
   * Whether a call is the copy of another session's: the log of a forked Claude Code session begins with the one it was
   * made from, every call under its first id. The first call the record lacks decides, then each one after it, up to the
   * first no other session made. The other's own log is read before, so a call its hooks lost counts for it.
   */
  private copied(fsState: FileState, session_id: string, call: { id: string; kind: string; target: string | null }, ts: number, now: number): boolean {
    const st = fsState.state as { copy_of?: string | null };
    if (fsState.parser !== "claude" || st.copy_of === null) return false;
    const has = "EXISTS (SELECT 1 FROM exec_events INDEXED BY ev_call WHERE session_id = s.session_id AND call_id = ? AND kind = ? AND target IS ?)";
    const args = [call.id, call.kind, cleanTarget(call.target)];
    if (st.copy_of && stmt(this.db, `SELECT 1 FROM sessions s WHERE session_id = ? AND ${has}`).get(st.copy_of, ...args)) return true;
    const other = stmt(this.db, `SELECT session_id FROM sessions s WHERE last_active_at >= ? AND session_id <> ? AND ${has} LIMIT 1`).get(ts, session_id, ...args) as { session_id: string } | undefined;
    st.copy_of = other?.session_id ?? null;
    if (other && !this.forking) {
      this.forking = true;
      for (let i = 0; i < FORK_CHUNKS && this.catchUp(other.session_id, now); i++);
      this.forking = false;
    }
    return other !== undefined;
  }
  private forking = false;
}

/** A stored row of one tool call: enough to tell whether the call is known, and to finish it as it started. */
interface StoredCall {
  event_id: number; call_id: string; status: string; kind: EventKind; target: string | null; tool_name: string | null; subagent_id: string | null; repo_root: string | null; git_branch: string | null;
}

/** When the oldest held line of a file has waited long enough, or null when none is held. */
function heldDue(fsState: FileState): number | null {
  const held = fsState.state.held as HeldLine[] | undefined;
  return held?.length ? held[0].at + HOOK_GRACE_MS : null;
}

/** The session a transcript file belongs to, from its saved parser state: main threads only, never a subagent's file. */
function sessionOfState(parser: ParserId, p: any): string | null {
  if (!p || typeof p !== "object") return null;
  if (parser === "codex") return p.query_source === "main" && typeof p.native === "string" && p.native ? p.native : null;
  if (parser === "claude") return !p.subagent && typeof p.session_id === "string" && p.session_id ? p.session_id : null;
  return null;
}
