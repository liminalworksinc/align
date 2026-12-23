// align audit: where agent spend went, what it bought, what was wasted, and what to change. Read-only: it reads the
// local ledger (opened read-only by the caller) and, in delta and cold modes, transcript files; it writes nothing,
// starts no subprocess and makes no network call.
//
// Modes: "hot" reads the ledger only (MCP align_audit); "hot+delta" adds transcript data the background service has
// not recorded yet, newest file first, until a deadline (default 12 s after the start); "cold" reads every transcript
// in the window from its start, compressed Codex rollouts included when this Node build can open them, with no
// deadline. Rows already in the ledger are never counted twice (request_key lookup).
//
// Every threshold comes from mc-thresholds.ts. A v13 ledger works: v14 tables and columns are checked before use.
//
// With a mission (input.mission, align audit --mission), every spend, waste and shipped figure counts only the
// sessions whose sessions.mission_id is that mission: ledger queries take a `session_id IN (that mission's sessions)`
// clause, spend comes from raw spend_events (the daily rollups have no session), and transcript rows read during the
// audit count only when their session is one of the mission's. Focus targets are left out (they are shares of all
// spend), and disk space and temp folder burn still cover the whole machine.
//
// With a list of sessions (input.sessions: repoSessionIds, the sessions of the repository `align audit --pr-receipt`
// or `--rubric` runs in) every figure is limited the same way. renderAuditReceipt and renderAuditRubric (PLAN PR 6 task
// 4) show only the limited figures (spend, where, models, shipped, savings and waste), never the machine-wide ones, and
// the CLI runs them through humanVoice and finalCheck before anything is printed or posted. A transcript request of a
// session the ledger never recorded is said to be left out (coverage.unplaced_requests, the receipt's "Not counted"
// line) only when its folder could be the scope's (unplacedScope): requests of other repositories are not mentioned.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { hasTable, stmt } from "../db/open.ts";
import type { PlatformAdapter } from "../platform/os.ts";
import { priceRequest, priceRow, type Counts } from "../spend/prices.ts";
import { loadPriceOverrides } from "../spend/overrides.ts";
import { displayModel, downgradeFor, loadTierOverrides, modelTier, type Tier } from "../spend/tiers.ts";
import { DAY, MIN, resolveWindow, type ResolvedWindow, type WindowSpec } from "../time.ts";
import { transcriptPatterns, zstdAvailable, type ParserId, type ParserState, type TranscriptRoots } from "../workers/transcripts.ts";
import { focusKey, foldDashes, readFocusTargets, safeLabel, targetMatches, type FocusKey, type FocusTarget } from "./attribution.ts";
import { inlineRunner, scanRowSettler, type ScanFile, type ScanResult, type ScanRunner, type SettledRow } from "./audit-scan.ts";
import { BASIS, merge, windowRows } from "./brief.ts";
import { isPollingCommand, looksOnly } from "./commands.ts";
import { harnessLabel, plainAgentText } from "./human-voice.ts";
import { noMention, noMentionCell } from "./updates.ts";
import {
  BLOAT_TOKENS, BLOAT_TRANSCRIPT_BYTES, EXPLORATION_FRONTIER_USD, POLL_ALERT, TEMP_BURN_USD_PER_DAY, THRASH_ALERT,
} from "./mc-thresholds.ts";
import { MISSION_ID, repoMissionKey } from "./missions.ts";
import { gitCommonDirFor } from "../workstream.ts";
import { cacheRoots, latestResourcesSnapshot, scanCachesOn, TEMP_BURN_WINDOW_MS, TempBurnTally, type CacheScan, type ResourcesSnapshot } from "./resources.ts";
import { loadPolicy, rawCompleteSince, type RetentionPolicy } from "./retention.ts";

export { EXPLORATION_FRONTIER_USD, POLL_ALERT, THRASH_ALERT } from "./mc-thresholds.ts";

/** Largest align_audit result (bytes of JSON) handed to a model. */
export const AUDIT_MCP_MAX_BYTES = 6000;
/** A Codex transcript above this size counts as context bloat (spec 5.3 breaker threshold). */
export const CONTEXT_BLOAT_BYTES = BLOAT_TRANSCRIPT_BYTES;
/** Default time the delta read may take, from the start of the audit. */
export const AUDIT_DELTA_BUDGET_MS = 12_000;
/** Age up to which a stored resources snapshot is used instead of a new cache scan. */
export const AUDIT_RESOURCES_MAX_AGE_MS = 60 * MIN;
/** Time budget of the cache scan the audit runs itself (only when the disk is low and no recent snapshot exists). */
export const AUDIT_CACHE_SCAN_BUDGET_MS = 1_500;
/** Context bloat requests that cost more than this make the leak high. */
export const BLOAT_HIGH_USD = 50;
/** Free space inside the ledger at which align supervise compact is suggested. */
export const LEDGER_FREE_SUGGEST_BYTES = 256 * 1024 * 1024;
/** The commands (after "align ") an audit action may name: each exists in this build. */
export const AUDIT_ACTION_VERBS = ["audit", "clean --preview", "supervise retention status", "supervise compact", "limit"] as const;
/** The words that mark every savings estimate. */
export const SAVINGS_BASIS = "at list prices, same token counts";

export interface AuditInput {
  window?: WindowSpec;
  cold?: boolean;
  now?: number;
  /** Delta read budget from the start of the audit (default 12,000 ms). Ignored when deadline is set and in cold mode. */
  budgetMs?: number;
  /** Absolute time (Date.now() milliseconds) the transcript read stops at; wins over budgetMs, also in cold mode. */
  deadline?: number;
  /** Yield to the event loop between day slices and steps (align-d's MCP handler sets it). */
  sliceYield?: boolean;
  /** Called with (0, files) when the transcript read starts and after each file is read (cold progress output). */
  progress?: (done: number, total: number) => void;
  /**
   * Called when the audit moves on to adding up the results, after the transcript read (or after the file listing when
   * there is nothing to read), so a progress line can say what is running.
   */
  stage?: (stage: AuditStage) => void;
  /**
   * Count only this mission's sessions (an "ms_" id). The ledger must have missions (auditMissionOf finds the row);
   * runAudit throws when it has none.
   */
  mission?: string;
  /**
   * Count only these sessions, by id (align audit --pr-receipt and --rubric inside a repository: repoSessionIds). Every
   * figure is limited the way a mission audit's is, and focus targets are left out. Ignored when `mission` is given.
   * An empty list counts nothing from the ledger or from transcripts.
   */
  sessions?: readonly string[];
  /**
   * The git common dir (realpath, workstream.ts gitCommonDirFor) of the repository a `sessions` audit is about (align
   * audit --pr-receipt and --rubric inside a repository). Used only to decide which transcript rows of sessions the
   * ledger never recorded count as left out of this audit (coverage.unplaced_requests): see unplacedScope.
   */
  repo?: string;
}

/** What the audit is doing: reading the ledger and listing files, reading transcripts, or adding up the results. */
export type AuditStage = "ledger" | "transcripts" | "totals";

export interface AuditDeps {
  /** The ledger, opened read-only by the caller; null when there is none (cold reads transcripts only). */
  db: Db | null;
  /** The ledger file (its size and the size of its write-ahead log decide the compact suggestion). */
  dbFile: string;
  /** The operator's prices.json: price and tier overrides are loaded from it (read only). "" keeps what is loaded. */
  pricesFile: string;
  roots: TranscriptRoots;
  platform: PlatformAdapter;
  /** Transcript reader (default inlineRunner()). */
  runner?: ScanRunner;
  /** Read transcript data the ledger does not hold yet (delta mode). Cold mode reads transcripts either way. */
  readTranscripts: boolean;
  /**
   * A resources snapshot the caller already has, for its cache findings. When given (even null) the audit runs no cache
   * scan of its own; when left out it uses the newest stored snapshot up to 60 minutes old, else scans caches for 1.5 s
   * if the disk is low. Temp burn is always read from the ledger itself when it has the tables (the snapshot's list is
   * used only for a ledger without them).
   */
  resources?: ResourcesSnapshot | null;
  /** The home folder whose disk is reported (default the platform's home folder). */
  home?: string;
  /**
   * The operator's retention.json (read only; a missing file means the default windows). With it, polling and repeated
   * edits are read from raw events back to where each kind of event is still complete (sleep and wait commands that ran
   * ok for routine_days, edits and test runs for forensic_days); without it, raw events are read only from
   * raw_complete_since, the shortest window. An unreadable file counts as not given.
   */
  retentionFile?: string;
}

export interface FocusRow {
  key: string;
  label: string;
  temp: boolean;
  usd: number;
  share_pct: number;
  sessions: number;
  target_pct: number | null;
  drift_pct: number | null;
}

export interface ModelRow {
  harness: string;
  model: string;
  display: string;
  tier: Tier | null;
  requests: number;
  priced_usd: number | null;
  tokens: number;
  note: string | null;
}

export type LeakKind = "temp_automation_frontier" | "frontier_exploration" | "context_bloat" | "polling" | "file_thrash" | "usage_not_reported";

export interface Leak {
  id: string;
  severity: "high" | "medium" | "low";
  kind: LeakKind;
  text: string;
  est_savings_usd: number | null;
  count: number;
  evidence: Record<string, number | string>;
}

export interface RepoOutcome {
  label: string;
  commits: number;
  files_edited: number;
  tests_passed: number;
  tests_failed: number;
  /** Test runs that ended without a result Align could read. One that is still running, or whose end was lost, is not counted. */
  tests_no_result: number;
  /** The newest finished test run passed. Nothing about edits made after it, or what it covered. False without a run; null when what is recorded can't tell. */
  last_tests_passed: boolean | null;
  last_activity: string;
}

/** The mission an audit was limited to. */
export interface AuditMission {
  id: string;
  title: string;
  /** Sessions the ledger holds for this mission, at any time. */
  sessions: number;
}

export interface AuditReport {
  version: 1;
  window: { key: string; from: string; to: string };
  /** Present only when the audit was limited to one mission (align audit --mission). */
  mission?: AuditMission;
  mode: "hot" | "hot+delta" | "cold";
  coverage: {
    harnesses: string[];
    raw_complete_since: string | null;
    files_read: number;
    bytes_read: number;
    files_unread: number;
    bytes_unread: number;
    compressed_unread: number;
    /**
     * Present only in an audit limited to a mission or to listed sessions, when transcript requests in the window
     * belong to sessions the ledger has not recorded, so they could not be placed and are left out of every figure.
     * Only a request whose folder could belong to the scope counts (unplacedScope): one with no folder, or one in the
     * repository (or a folder) of the scope. Requests of other repositories are not this audit's and are not counted,
     * so a receipt neither overstates what it leaves out nor shows how much work happened elsewhere.
     * The receipt and the rubric say so (receiptUnplaced); a note says so too.
     */
    unplaced_requests?: number;
    /** Present only when this computer has no ledger, so every figure comes from the transcripts read. */
    no_ledger?: true;
    /** Present only when there is no ledger and no transcript of the window either: the folders looked in. */
    looked_in?: string[];
    notes: string[];
    elapsed_ms: number;
  };
  totals: { priced_usd: number; sessions: number; output_tokens: number; unpriced_requests: number; unpriced_tokens: number; usage_not_reported_steps: number };
  focus: FocusRow[];
  leaks: Leak[];
  /**
   * The savings behind the leaks' estimates with each request counted once: two leaks can price the same request (a temp
   * folder session's exploration stretch), so this can be less than the sum of est_savings_usd. Null when no leak has an
   * estimate.
   */
  recoverable_usd: number | null;
  shipped: RepoOutcome[];
  models: ModelRow[];
  resources: ResourcesSnapshot | null;
  actions: { command: string; why: string }[];
}

// ---- helpers ---------------------------------------------------------------------------------------------------------

const CHECKPOINT = "antigravity-checkpoint";
const PROMPT_SQL = "(e.input_tokens + e.cache_read_tokens + e.cache_write_5m + e.cache_write_1h + e.cache_write_unsplit)";
const TOKENS_SQL = "(input_tokens + output_tokens + cache_read_tokens + cache_write_5m + cache_write_1h + cache_write_unsplit)";
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

const num = (v: unknown): number => {
  const n = typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const cents = (micros: number): number => Math.round(micros / 1e4) / 100;
const microUsd = (micros: number): number => Math.round(micros) / 1e6;
const pct2 = (x: number): number => Math.round(x * 100) / 100;
const shortHash = (s: string): string => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const promptOf = (c: Counts): number => c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit;
const tokensOf = (c: Counts): number => promptOf(c) + c.output;
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const yieldTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * Slice length for the raw exec_events scans. align-d answers hooks on the same thread as the MCP audit, so no single
 * query may run long: an hour of commands and edits is a few thousand rows at most, where a week can be a hundred
 * thousand.
 */
export const AUDIT_EVENT_SLICE_MS = 60 * MIN;
/** Slice length for the exec_spans scans (a day of stretches is a few hundred rows). */
export const AUDIT_SPAN_SLICE_MS = DAY;
/** Per-row loops (one query or a pricing pass per row) yield after this many rows. */
const ROWS_PER_YIELD = 25;
/** The savings estimate prices each row twice; it yields after this many rows. */
const PRICED_ROWS_PER_YIELD = 500;

/** [from, to) cut at multiples of step (UTC aligned), oldest first; empty when to <= from. */
function* slicesOf(from: number, to: number, step: number): Generator<[number, number]> {
  for (let s = Math.floor(from / step) * step; s < to; s += step) {
    const a = Math.max(from, s);
    const b = Math.min(to, s + step);
    if (b > a) yield [a, b];
  }
}

/**
 * Most spend_events rows one spend slice may group. The slice query groups every row of its time range before it
 * returns the first one, so the time it holds align-d's thread grows with the rows in the range (about 1 ms per 1,000
 * rows on a fast machine); a busy day of parallel agents can hold tens of thousands.
 */
export const AUDIT_SPEND_SLICE_ROWS = 5_000;
/** Shortest spend slice: a range this short is grouped in one query however many rows it holds. */
const AUDIT_SPEND_SLICE_MIN_MS = MIN;

/**
 * The spend pass's time slices over [from, to), oldest first: one UTC day each, where a day with more than maxRows
 * rows is cut in halves by time, again and again, until each piece holds at most maxRows rows or is one minute long.
 * A range with no rows gives no slice. The counts read the spend_ts index only. Every slice lies inside one UTC day.
 */
export function* spendSlices(db: Db, from: number, to: number, maxRows = AUDIT_SPEND_SLICE_ROWS): Generator<[number, number]> {
  const count = (a: number, b: number): number => num((stmt(db, "SELECT COUNT(*) AS n FROM spend_events WHERE ts >= ? AND ts < ?").get(a, b) as { n: unknown }).n);
  function* split(a: number, b: number, n: number): Generator<[number, number]> {
    if (!n) return;
    if (n <= maxRows || b - a <= AUDIT_SPEND_SLICE_MIN_MS) {
      yield [a, b];
      return;
    }
    const mid = a + Math.floor((b - a) / 2);
    yield* split(a, mid, count(a, mid));
    yield* split(mid, b, count(mid, b));
  }
  for (const [a, b] of slicesOf(from, to, DAY)) yield* split(a, b, count(a, b));
}

/** What this ledger has: v14 objects are checked before use, so a v13 ledger opened read-only still audits. */
interface Caps {
  spend: boolean;
  sessions: boolean;
  rollupSpend: boolean;
  spans: boolean;
  spanCols: Set<string>;
  events: boolean;
  tail: boolean;
  projects: boolean;
}

function columnsOf(db: Db, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  } catch {
    return new Set();
  }
}

/**
 * A mission's row for an audit, or null when the ledger has no such mission. A ledger from before missions (no missions
 * table, or no sessions.mission_id column) has none, so this never touches a table or column the ledger lacks.
 */
export function auditMissionOf(db: Db, mission_id: string): AuditMission | null {
  if (!MISSION_ID.test(mission_id) || !hasTable(db, "missions") || !hasTable(db, "sessions") || !columnsOf(db, "sessions").has("mission_id")) return null;
  const m = stmt(db, "SELECT mission_id, title FROM missions WHERE mission_id = ?").get(mission_id) as { mission_id: string; title: string } | undefined;
  if (!m) return null;
  const n = stmt(db, "SELECT COUNT(*) AS n FROM sessions WHERE mission_id = ?").get(mission_id) as { n: unknown };
  return { id: m.mission_id, title: String(m.title), sessions: num(n.n) };
}

function ledgerCaps(db: Db): Caps {
  const spans = hasTable(db, "exec_spans");
  return {
    spend: hasTable(db, "spend_events"),
    sessions: hasTable(db, "sessions"),
    rollupSpend: hasTable(db, "rollup_spend"),
    spans,
    spanCols: spans ? columnsOf(db, "exec_spans") : new Set(),
    events: hasTable(db, "exec_events"),
    tail: hasTable(db, "tail_files"),
    projects: hasTable(db, "projects") && hasTable(db, "workstream_projects"),
  };
}

/** One group of spend rows: one session, model and place, on one UTC day (or one transcript row). */
interface SpendGroup {
  session_id: string | null;
  harness: string;
  model: string;
  cwd: string | null;
  repo_root: string | null;
  workstream_id: string | null;
  day: number;
  /** Priced cost; 0 when every row is unpriced. */
  micros: number;
  requests: number;
  not_reported: number;
  bloat_requests: number;
  bloat_micros: number;
}

interface FocusAgg { fk: FocusKey; micros: number; sessions: Set<string> }
/** What one frontier model did in a temp folder. */
interface TempModel { micros: number; days: Set<number>; sessions: Set<string> }
interface TempAgg { fk: FocusKey; micros: number; days: Set<number>; models: Map<string, TempModel>; members: Map<string, { session_id: string | null; model: string; repo_root: string | null }> }
interface BloatAgg { fk: FocusKey; requests: number; micros: number; sessions: Set<string> }
interface ModelAgg { harness: string; model: string; requests: number; priced_requests: number; micros: number; tokens: number; not_reported: number }

/** Everything the report sums, fed by ledger queries and by transcript rows the ledger does not hold. */
class Tally {
  readonly focus = new Map<string, FocusAgg>();
  readonly temp = new Map<string, TempAgg>();
  readonly bloat = new Map<string, BloatAgg>();
  readonly models = new Map<string, ModelAgg>();
  readonly sessions = new Set<string>();
  readonly harnesses = new Set<string>();
  priced_micros = 0;
  output_tokens = 0;
  unpriced_requests = 0;
  unpriced_tokens = 0;
  not_reported = 0;
  private readonly keys = new Map<string, FocusKey>();
  private readonly tiers = new Map<string, Tier | null>();

  private readonly pa: PlatformAdapter;
  private readonly projectOf: (ws: string | null) => string | null;

  constructor(pa: PlatformAdapter, projectOf: (ws: string | null) => string | null) {
    this.pa = pa;
    this.projectOf = projectOf;
  }

  tier(model: string): Tier | null {
    if (!this.tiers.has(model)) this.tiers.set(model, modelTier(model));
    return this.tiers.get(model) ?? null;
  }

  key(cwd: string | null, repo_root: string | null, workstream_id: string | null): FocusKey {
    const project_name = this.projectOf(workstream_id);
    const k = `${cwd ?? ""}\u0000${repo_root ?? ""}\u0000${workstream_id ?? ""}\u0000${project_name ?? ""}`;
    let fk = this.keys.get(k);
    if (!fk) this.keys.set(k, (fk = focusKey({ cwd, repo_root, workstream_id, project_name }, this.pa)));
    return fk;
  }

  model(harness: string, model: string): ModelAgg {
    const k = `${harness}\u0000${model}`;
    let m = this.models.get(k);
    if (!m) this.models.set(k, (m = { harness, model, requests: 0, priced_requests: 0, micros: 0, tokens: 0, not_reported: 0 }));
    this.harnesses.add(harness);
    return m;
  }

  /** Focus, temp folder, bloat and usage-not-reported sums for one group (sign -1 takes a group back out). */
  group(g: SpendGroup, sign = 1): void {
    const fk = this.key(g.cwd, g.repo_root, g.workstream_id);
    if (sign > 0 && g.session_id) this.sessions.add(g.session_id);
    let f = this.focus.get(fk.key);
    if (!f) this.focus.set(fk.key, (f = { fk, micros: 0, sessions: new Set() }));
    f.micros += sign * g.micros;
    if (sign > 0 && g.session_id) f.sessions.add(g.session_id);
    this.not_reported += sign * g.not_reported;
    if (g.not_reported) this.model(g.harness, g.model).not_reported += sign * g.not_reported;
    if (g.bloat_requests) {
      let b = this.bloat.get(fk.key);
      if (!b) this.bloat.set(fk.key, (b = { fk, requests: 0, micros: 0, sessions: new Set() }));
      b.requests += sign * g.bloat_requests;
      b.micros += sign * g.bloat_micros;
      if (sign > 0 && g.session_id) b.sessions.add(g.session_id);
    }
    if (fk.temp && g.micros > 0 && this.tier(g.model) === "frontier") {
      let t = this.temp.get(fk.key);
      if (!t) this.temp.set(fk.key, (t = { fk, micros: 0, days: new Set(), models: new Map(), members: new Map() }));
      let m = t.models.get(g.model);
      if (!m) t.models.set(g.model, (m = { micros: 0, days: new Set(), sessions: new Set() }));
      t.micros += sign * g.micros;
      m.micros += sign * g.micros;
      if (sign > 0) {
        t.days.add(g.day);
        m.days.add(g.day);
        if (g.session_id) m.sessions.add(g.session_id);
        t.members.set(`${g.session_id ?? ""}\u0000${g.model}\u0000${g.session_id ? "" : (g.repo_root ?? "")}`, { session_id: g.session_id, model: g.model, repo_root: g.repo_root });
      }
    }
  }

  /** Totals and model rows for one transcript row (or a ledger row taken back out with sign -1). */
  row(r: { harness: string; model: string; cost_micros: number | null; counts: Counts | null }, sign = 1): void {
    const tokens = r.counts ? tokensOf(r.counts) : 0;
    const m = this.model(r.harness, r.model);
    m.requests += sign;
    m.tokens += sign * tokens;
    this.output_tokens += sign * (r.counts?.output ?? 0);
    if (r.cost_micros != null) {
      m.priced_requests += sign;
      m.micros += sign * r.cost_micros;
      this.priced_micros += sign * r.cost_micros;
    } else if (r.model !== CHECKPOINT) {
      this.unpriced_requests += sign;
      this.unpriced_tokens += sign * tokens;
    }
  }
}

/** A row's priced cost in a lower tier of the same family, for the same token counts. */
interface PricedRow { model: string; counts: Counts }

/** Savings at list prices if each frontier row had run on downgradeFor(model), added up one row at a time. */
class DowngradeSavings {
  private saved = 0;
  private any = false;
  private readonly targets = new Map<string, number>();

  add(r: PricedRow): void {
    if (modelTier(r.model) !== "frontier") return;
    const down = downgradeFor(r.model);
    if (!down) return;
    const a = priceRequest(r.model, r.counts).est_list_usd_micros;
    const b = priceRequest(down, r.counts).est_list_usd_micros;
    if (a == null || b == null) return;
    this.any = true;
    this.saved += a - b;
    this.targets.set(down, (this.targets.get(down) ?? 0) + a);
  }

  /** Null when no row has a priced downgrade. */
  result(): { micros: number; to: string } | null {
    if (!this.any) return null;
    const to = [...this.targets].sort((x, y) => y[1] - x[1] || cmpStr(x[0], y[0]))[0][0];
    return { micros: Math.max(0, this.saved), to };
  }
}

const countsFrom = (r: { input_tokens: unknown; output_tokens: unknown; cache_read_tokens: unknown; cache_write_5m: unknown; cache_write_1h: unknown; cache_write_unsplit: unknown }): Counts => ({
  input: num(r.input_tokens),
  output: num(r.output_tokens),
  cache_read: num(r.cache_read_tokens),
  cache_write_5m: num(r.cache_write_5m),
  cache_write_1h: num(r.cache_write_1h),
  cache_write_unsplit: num(r.cache_write_unsplit),
});

const COUNT_COLS = "input_tokens, output_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, cache_write_unsplit";

/** A file path as a person reads it: relative to its repository when inside it, else its last two names. */
function fileLabel(file: string, repoRoot: string | null, pa: PlatformAdapter): string {
  const p = pa.pathApi;
  if (repoRoot) {
    const rel = p.relative(repoRoot, file);
    if (rel && !rel.startsWith("..") && !p.isAbsolute(rel)) return safeLabel(rel.split(p.sep).join("/"));
  }
  return safeLabel(file.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || file);
}

function money(usd: number): string {
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/**
 * Transcript sizes in the megabytes the Codex rule is set in (BLOAT_TRANSCRIPT_BYTES is 50 * 1024 * 1024 bytes), so the
 * threshold reads "50 MB" as the rule states it: whole numbers without a decimal, others to one decimal.
 */
const MB_1024 = 1024 * 1024;
const transcriptMb = (bytes: number): number => Math.round((bytes / MB_1024) * 10) / 10;
const transcriptSizeText = (bytes: number): string => `${transcriptMb(bytes).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB`;

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// ---- coverage walk ---------------------------------------------------------------------------------------------------

interface WalkFile {
  path: string;
  parser: ParserId;
  size: number;
  mtimeMs: number;
  compressed: boolean;
  /** done: the background service read all of it; partial/pending: it read some (or holds rows); unread: never. */
  status: "done" | "partial" | "pending" | "unread";
  offset: number;
  state: ParserState | null;
}

/** Files stat'ed between yields while the walk lists transcripts (when the caller asked for yields). */
const WALK_FILES_PER_YIELD = 500;

type TailRow = { path: string; parser: string; ino: number; size: number; offset: number; state_json: string };

/**
 * Transcript files modified inside the window (stat only), each with how far the background service read it.
 *
 * The background service reads Codex rollouts under sessions/ only. Codex later moves a finished rollout into
 * archived_sessions/ (a rename, which keeps the file name and, on one disk, the inode) and may compress it to .zst, so a
 * Codex file whose own path has no tail_files row is matched by file name (rollout names hold a timestamp and a unique
 * id): the same inode resumes from that row; a copy to another disk counts as read when the row read at least its size;
 * a compressed one counts as read when any row has its name. Without this every archived rollout would be read again
 * and reported as not read.
 *
 * With yields asked for (sliceYield), folders are listed with the asynchronous glob and the event loop gets a turn
 * every WALK_FILES_PER_YIELD files, so align-d's hooks and the CLI's progress line are not held while a large tree is
 * listed.
 */
async function walkTranscripts(db: Db | null, caps: Caps | null, roots: TranscriptRoots, win: ResolvedWindow, yieldNow: () => Promise<void>, yielding: boolean): Promise<WalkFile[]> {
  const out: WalkFile[] = [];
  const seen = new Set<string>();
  const tail = db && caps?.tail ? db : null;
  const lookup = (p: string): TailRow | undefined =>
    tail ? (stmt(tail, "SELECT path, parser, ino, size, offset, state_json FROM tail_files WHERE path = ?").get(p) as TailRow | undefined) : undefined;
  let codexNames: Map<string, Omit<TailRow, "state_json">[]> | null = null;
  const codexNamed = (name: string): Omit<TailRow, "state_json">[] => {
    if (!tail) return [];
    if (!codexNames) {
      codexNames = new Map();
      for (const r of stmt(tail, "SELECT path, parser, ino, size, offset FROM tail_files WHERE parser = 'codex'").all() as Omit<TailRow, "state_json">[]) {
        const k = path.basename(r.path);
        const list = codexNames.get(k);
        if (list) list.push(r);
        else codexNames.set(k, [r]);
      }
    }
    return codexNames.get(name) ?? [];
  };
  let statted = 0;
  for (const [pattern, parser] of transcriptPatterns(roots, { audit: true })) {
    let list: string[] = [];
    try {
      if (yielding) for await (const f of fs.promises.glob(pattern)) list.push(f);
      else list = fs.globSync(pattern);
    } catch {
      continue;
    }
    for (const file of list) {
      if (seen.has(file)) continue;
      seen.add(file);
      if (yielding && ++statted % WALK_FILES_PER_YIELD === 0) await yieldNow();
      let st: fs.Stats;
      try {
        st = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      if (st.mtimeMs < win.from) continue;
      const compressed = /\.zst$/i.test(file);
      const w: WalkFile = { path: file, parser, size: st.size, mtimeMs: st.mtimeMs, compressed, status: "unread", offset: 0, state: null };
      if (compressed) {
        // A finished Codex rollout: the background service read it as plain .jsonl before it was compressed, here or
        // under sessions/ before Codex archived it.
        const plainPath = file.replace(/\.zst$/i, "");
        if (lookup(plainPath) || lookup(file) || (parser === "codex" && codexNamed(path.basename(plainPath)).length)) w.status = "done";
      } else {
        let row = lookup(file);
        if (!row && parser === "codex") {
          const named = codexNamed(path.basename(file));
          const same = named.find((r) => Number(r.ino) === Number(st.ino));
          if (same) row = lookup(same.path);
          else if (named.some((r) => Number(r.offset) >= st.size)) w.status = "done";
        }
        if (row && Number(row.ino) === Number(st.ino) && row.parser === parser && st.size >= Number(row.offset)) {
          let state: ParserState | null = null;
          try {
            state = JSON.parse(row.state_json) as ParserState;
          } catch {
            state = null;
          }
          const held = !!state && !!state.pending && Object.keys(state.pending).length > 0;
          w.offset = Number(row.offset);
          w.state = state;
          w.status = w.offset < st.size ? "partial" : held ? "pending" : "done";
          if (!state && w.status !== "done") {
            w.status = "unread";
            w.offset = 0;
          }
        }
      }
      out.push(w);
    }
    await yieldNow();
  }
  return out;
}

// ---- the audit -------------------------------------------------------------------------------------------------------

/**
 * Build the audit report. Read-only: the ledger is only queried, transcripts are only read, nothing is written.
 * Throws only for an invalid window (resolveWindow's message).
 */
export async function runAudit(input: AuditInput, deps: AuditDeps): Promise<AuditReport> {
  const started = performance.now();
  const startedWall = Date.now();
  const now = input.now ?? startedWall;
  const win = resolveWindow(input.window ?? "7d", now);
  const mode: AuditReport["mode"] = input.cold ? "cold" : deps.readTranscripts ? "hot+delta" : "hot";
  const yieldNow = input.sliceYield ? yieldTurn : async () => {};
  const notes: string[] = [];
  if (deps.pricesFile) {
    // A price file that cannot be read leaves the prices already loaded (the built-in list prices in a fresh process).
    try {
      loadPriceOverrides(null, deps.pricesFile);
    } catch {
      notes.push("The operator price file could not be read; list prices are used.");
    }
    loadTierOverrides(deps.pricesFile);
  }
  const pa = deps.platform;
  const db = deps.db;
  const caps = db ? ledgerCaps(db) : null;

  // A mission audit, or one limited to a list of sessions (a repository's): every ledger query below gets
  // `inMission(<session column>)` with mArgs as its last parameters. A session list goes to SQLite as one JSON array.
  const mission = input.mission != null ? (db ? auditMissionOf(db, input.mission) : null) : null;
  if (input.mission != null && !mission) throw new Error(`No mission ${input.mission} in this Align ledger.`);
  const scopeIds = !mission && input.sessions ? [...new Set(input.sessions.filter((s) => typeof s === "string" && s))].sort(cmpStr) : null;
  const scoped = !!mission || scopeIds !== null;
  const mArgs: string[] = mission ? [mission.id] : scopeIds ? [JSON.stringify(scopeIds)] : [];
  const inMission = (col: string): string =>
    mission ? ` AND ${col} IN (SELECT session_id FROM sessions WHERE mission_id = ?)` : scopeIds ? ` AND ${col} IN (SELECT value FROM json_each(?))` : "";
  // The mission's (or the listed) sessions and their transcript file names, for transcript rows and files read during
  // the audit.
  const missionSessions = new Set<string>();
  const missionTranscripts = new Set<string>();
  if (db && mission) {
    for (const r of stmt(db, "SELECT session_id, transcript_path FROM sessions WHERE mission_id = ?").all(mission.id) as { session_id: string; transcript_path: string | null }[]) {
      missionSessions.add(r.session_id);
      if (r.transcript_path) missionTranscripts.add(path.basename(r.transcript_path));
    }
  } else if (scopeIds) {
    for (const id of scopeIds) missionSessions.add(id);
    if (db && hasTable(db, "sessions") && columnsOf(db, "sessions").has("transcript_path")) {
      for (const r of stmt(db, "SELECT transcript_path FROM sessions WHERE session_id IN (SELECT value FROM json_each(?)) AND transcript_path IS NOT NULL").all(mArgs[0]) as { transcript_path: string }[]) {
        missionTranscripts.add(path.basename(r.transcript_path));
      }
    }
  }

  const projects = new Map<string, string>();
  if (db && caps?.projects) {
    for (const r of db.prepare("SELECT wp.workstream_id AS w, p.label AS label FROM workstream_projects wp JOIN projects p ON p.project_id = wp.project_id").all() as { w: string; label: string }[]) {
      projects.set(r.w, r.label);
    }
  }
  const tally = new Tally(pa, (ws) => (ws ? (projects.get(ws) ?? null) : null));
  const rawFrom = db ? rawCompleteSince(db) : null;

  // 1. Ledger spend: totals and per-model rows from daily rollups plus raw edges; focus, temp folders, bloat and
  //    usage-not-reported from spend_events joined to sessions, one UTC day (a busy day in smaller pieces) per query.
  input.stage?.("ledger");
  if (db && caps?.spend) {
    const rawQ = (a: number, b: number): [string, unknown[]] => [
      `SELECT harness, model, ${BASIS} AS basis, COUNT(*) AS n, SUM(cost_micros) AS micros, SUM(output_tokens) AS output, SUM(${TOKENS_SQL}) AS tokens
       FROM spend_events WHERE ts >= ? AND ts < ?${inMission("session_id")} GROUP BY 1, 2, 3`,
      [a, b, ...mArgs],
    ];
    const missionRows = async (): Promise<any[]> => {
      // Daily rollups have no session, so a mission's totals come from raw spend rows (they never expire), in the
      // spend pass's bounded slices with a yield after each.
      const out: any[] = [];
      for (const [a, b] of spendSlices(db, win.from, win.to)) {
        const [sql, args] = rawQ(a, b);
        out.push(...(stmt(db, sql).all(...(args as never[])) as any[]));
        await yieldNow();
      }
      return out;
    };
    const rows = scoped
      ? await missionRows()
      : caps.rollupSpend
      ? windowRows(db, win, undefined, rawQ, (d0, d1) => [
          `SELECT harness, model, ${BASIS} AS basis, SUM(requests) AS n, SUM(micros) AS micros, SUM(output) AS output, SUM(input + output + cache_read + cache_write) AS tokens
           FROM rollup_spend WHERE day >= ? AND day < ? GROUP BY 1, 2, 3`,
          [d0, d1],
        ], false)
      : (() => {
          const [sql, args] = rawQ(win.from, win.to);
          return stmt(db, sql).all(...(args as never[])) as any[];
        })();
    for (const r of merge(rows, ["harness", "model", "basis"], ["n", "micros", "output", "tokens"])) {
      const m = tally.model(String(r.harness), String(r.model));
      const n = num(r.n);
      m.requests += n;
      m.tokens += num(r.tokens);
      tally.output_tokens += num(r.output);
      if (r.basis === "metered" || r.basis === "estimated") {
        m.priced_requests += n;
        m.micros += num(r.micros);
        tally.priced_micros += num(r.micros);
      } else if (r.basis === "unpriced") {
        tally.unpriced_requests += n;
        tally.unpriced_tokens += num(r.tokens);
      }
    }
    await yieldNow();

    const join = caps.sessions;
    const sliceSql = `
      SELECT e.session_id AS session_id, e.harness AS harness, e.model AS model, ${join ? "s.cwd" : "NULL"} AS cwd,
             ${join ? "COALESCE(e.repo_root, s.repo_root)" : "e.repo_root"} AS repo_root,
             ${join ? "COALESCE(e.workstream_id, s.workstream_id)" : "e.workstream_id"} AS workstream_id,
             SUM(e.cost_micros) AS micros, COUNT(*) AS requests,
             SUM(CASE WHEN e.harness = 'antigravity' AND e.unpriced_reason = 'invalid_counters' AND e.input_tokens + e.output_tokens = 0 THEN 1 ELSE 0 END) AS not_reported,
             SUM(CASE WHEN ${PROMPT_SQL} > ${BLOAT_TOKENS} THEN 1 ELSE 0 END) AS bloat_requests,
             SUM(CASE WHEN ${PROMPT_SQL} > ${BLOAT_TOKENS} THEN COALESCE(e.cost_micros, 0) ELSE 0 END) AS bloat_micros
      FROM spend_events e ${join ? "LEFT JOIN sessions s ON s.session_id = e.session_id" : ""}
      WHERE e.ts >= ? AND e.ts < ?${inMission("e.session_id")}
      GROUP BY 1, 2, 3, 4, 5, 6`;
    // One UTC day per query, and a busy day in smaller pieces (spendSlices), with a yield after each.
    for (const [a, b] of spendSlices(db, win.from, win.to)) {
      const day = Math.floor(a / DAY);
      for (const r of stmt(db, sliceSql).all(a, b, ...mArgs) as Record<string, unknown>[]) {
        tally.group({
          session_id: (r.session_id as string | null) ?? null,
          harness: String(r.harness),
          model: String(r.model),
          cwd: (r.cwd as string | null) ?? null,
          repo_root: (r.repo_root as string | null) ?? null,
          workstream_id: (r.workstream_id as string | null) ?? null,
          day,
          micros: num(r.micros),
          requests: num(r.requests),
          not_reported: num(r.not_reported),
          bloat_requests: num(r.bloat_requests),
          bloat_micros: num(r.bloat_micros),
        });
      }
      await yieldNow();
    }
  }

  // 2. Transcript files: what the background service has not recorded (delta), or everything (cold).
  const walk = mode === "hot" && !(db && caps?.tail) ? [] : await walkTranscripts(db, caps, deps.roots, win, yieldNow, !!input.sliceYield);
  const zstd = zstdAvailable();
  let toScan: ScanFile[] = [];
  const compressedUnread: WalkFile[] = [];
  const unreadHot: WalkFile[] = [];
  for (const w of walk) {
    if (mode === "cold") {
      if (w.compressed && !zstd) compressedUnread.push(w);
      else toScan.push({ path: w.path, parser: w.parser, size: w.size, mtimeMs: w.mtimeMs, fromOffset: 0, state: null, compressed: w.compressed });
      continue;
    }
    if (w.status === "done") continue;
    if (w.compressed) {
      compressedUnread.push(w);
      continue;
    }
    if (mode === "hot") {
      if (w.status !== "pending") unreadHot.push(w);
      continue;
    }
    toScan.push({ path: w.path, parser: w.parser, size: w.size, mtimeMs: w.mtimeMs, fromOffset: w.offset, state: w.state, compressed: false });
  }
  toScan = toScan.sort((x, y) => y.mtimeMs - x.mtimeMs || cmpStr(x.path, y.path));
  let scan: ScanResult | null = null;
  const settled: SettledRow[] = [];
  /** Mission audits: transcript rows read here whose session the ledger does not know (left out). */
  let unplaced = 0;
  const retracted = new Set<string>();
  if (toScan.length) {
    input.stage?.("transcripts");
    input.progress?.(0, toScan.length);
    const deadline = input.deadline ?? (mode === "cold" ? Infinity : startedWall + (input.budgetMs ?? AUDIT_DELTA_BUDGET_MS));
    scan = await (deps.runner ?? inlineRunner()).run(toScan, deadline, deps.roots.manifests, input.progress);
    input.stage?.("totals");
    // A cold read can return hundreds of thousands of rows: each is looked up in the ledger, priced and placed, with a
    // yield every PRICED_ROWS_PER_YIELD rows.
    const settle = scanRowSettler(db && caps?.spend ? db : null, scan, win, now);
    let settledCount = 0;
    // A mission audit (or one limited to listed sessions) keeps only rows of those sessions; a row whose session the
    // ledger does not know yet cannot be placed in any mission, and the coverage notes say how many were left out.
    const known = new Map<string, boolean>();
    const knownSession = (sid: string): boolean => {
      let k = known.get(sid);
      if (k === undefined) known.set(sid, (k = !!(db && caps?.sessions && stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(sid))));
      return k;
    };
    // Built on the first unrecorded row only: it reads the scope's folders and their git files.
    let mayBelong: ((row: { cwd: string | null; repo_root: string | null }) => boolean) | null = null;
    const belongs = (row: SettledRow): boolean => (mayBelong ??= unplacedScope(db, mission ? { mission: mission.id } : { sessions: mArgs[0] ?? "[]" }, input.repo))(row);
    for (const r of scan.rows) {
      const s = settle(r);
      if (s && scoped && !(s.session_id && missionSessions.has(s.session_id))) {
        if ((!s.session_id || !knownSession(s.session_id)) && belongs(s)) unplaced++;
      } else if (s) settled.push(s);
      if (++settledCount % PRICED_ROWS_PER_YIELD === 0) await yieldNow();
    }
    for (const g of scan.retracted) retracted.add(g);
    settledCount = 0;
    for (const r of settled) {
      if (++settledCount % PRICED_ROWS_PER_YIELD === 0) await yieldNow();
      tally.row(r);
      const c = r.counts;
      tally.group({
        session_id: r.session_id,
        harness: r.harness,
        model: r.model,
        cwd: r.cwd,
        repo_root: r.repo_root,
        workstream_id: r.workstream_id,
        day: Math.floor(r.ts / DAY),
        micros: r.cost_micros ?? 0,
        requests: 1,
        not_reported: r.harness === "antigravity" && r.unpriced_reason === "invalid_counters" && (c?.input ?? 0) + (c?.output ?? 0) === 0 ? 1 : 0,
        bloat_requests: c && promptOf(c) > BLOAT_TOKENS ? 1 : 0,
        bloat_micros: c && promptOf(c) > BLOAT_TOKENS ? (r.cost_micros ?? 0) : 0,
      });
    }
    // Codex token_count rows the ledger still holds but a later token_usage_record replaced: take them back out.
    if (db && caps?.spend && retracted.size) {
      const join = caps.sessions;
      const q = `SELECT e.session_id AS session_id, e.harness AS harness, e.model AS model, e.ts AS ts, e.cost_micros AS cost_micros, e.unpriced_reason AS unpriced_reason,
                        ${join ? "s.cwd" : "NULL"} AS cwd, ${join ? "COALESCE(e.repo_root, s.repo_root)" : "e.repo_root"} AS repo_root,
                        ${join ? "COALESCE(e.workstream_id, s.workstream_id)" : "e.workstream_id"} AS workstream_id,
                        e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_5m, e.cache_write_1h, e.cache_write_unsplit
                 FROM spend_events e ${join ? "LEFT JOIN sessions s ON s.session_id = e.session_id" : ""}
                 WHERE e.retract_group = ? AND e.ts >= ? AND e.ts < ?${inMission("e.session_id")}`;
      for (const g of retracted) {
        for (const r of stmt(db, q).all(g, win.from, win.to, ...mArgs) as Record<string, unknown>[]) {
          const c = countsFrom(r as never);
          const cost = r.cost_micros == null ? null : num(r.cost_micros);
          tally.row({ harness: String(r.harness), model: String(r.model), cost_micros: cost, counts: c }, -1);
          tally.group({
            session_id: (r.session_id as string | null) ?? null, harness: String(r.harness), model: String(r.model),
            cwd: (r.cwd as string | null) ?? null, repo_root: (r.repo_root as string | null) ?? null, workstream_id: (r.workstream_id as string | null) ?? null,
            day: Math.floor(num(r.ts) / DAY), micros: cost ?? 0, requests: 1,
            not_reported: r.harness === "antigravity" && r.unpriced_reason === "invalid_counters" && c.input + c.output === 0 ? 1 : 0,
            bloat_requests: promptOf(c) > BLOAT_TOKENS ? 1 : 0, bloat_micros: promptOf(c) > BLOAT_TOKENS ? (cost ?? 0) : 0,
          }, -1);
        }
      }
    }
  } else input.stage?.("totals");
  await yieldNow();

  // 3. Coverage.
  const skipped = scan?.files_skipped ?? [];
  const timeLimited = skipped.filter((s) => s.reason === "time_limit");
  const refused = skipped.filter((s) => s.reason === "symlink" || s.reason === "not_owner" || s.reason === "not_file");
  const unreadable = skipped.filter((s) => s.reason === "unreadable");
  const zstdSkipped = skipped.filter((s) => s.reason === "zstd_unavailable");
  const unreadBytes = (s: { size: number; compressed: boolean; read_to?: number; fromOffset?: number }): number =>
    s.compressed ? s.size : Math.max(0, s.size - (s.read_to ?? s.fromOffset ?? 0));
  const compressedCount = compressedUnread.length + zstdSkipped.length;
  const files_unread = unreadHot.length + compressedUnread.length + skipped.length;
  const bytes_unread =
    unreadHot.reduce((n, w) => n + Math.max(0, w.size - w.offset), 0) +
    compressedUnread.reduce((n, w) => n + w.size, 0) +
    skipped.reduce((n, s) => n + unreadBytes(s), 0);
  // The note on how far back polling and repeated edits are counted goes here; 5d writes it once it knows.
  const rawNoteAt = notes.length;
  if (unreadHot.length) {
    notes.push(`${plural(unreadHot.length, "transcript file")} (${sizeText(unreadHot.reduce((n, w) => n + Math.max(0, w.size - w.offset), 0))}) hold data the background service has not recorded yet; align audit --spend on the command line reads them.`);
  }
  if (timeLimited.length) {
    notes.push(`${plural(timeLimited.length, "transcript file")} (${sizeText(timeLimited.reduce((n, s) => n + unreadBytes(s), 0))}) not read within the time limit; align audit --cold reads every file.`);
  }
  if (compressedCount) {
    const bytes = compressedUnread.reduce((n, w) => n + w.size, 0) + zstdSkipped.reduce((n, s) => n + s.size, 0);
    notes.push(
      mode === "cold"
        ? `${plural(compressedCount, "compressed Codex transcript")} (${sizeText(bytes)}) not read: this Node build cannot open .zst files.`
        : `${plural(compressedCount, "compressed Codex transcript")} (${sizeText(bytes)}) not read; align audit --cold reads them.`,
    );
  }
  if (refused.length) notes.push(`${plural(refused.length, "transcript file")} skipped: symbolic links, or files that belong to another user.`);
  if (unreadable.length) notes.push(`${plural(unreadable.length, "transcript file")} could not be read.`);
  if (scan?.gaps) notes.push(`${plural(scan.gaps, "transcript line")} skipped: longer than 32 MB or not readable. Spend in them is not counted.`);
  if (unplaced) notes.push(`${plural(unplaced, "request")} read from transcripts belong to sessions the Align ledger has not recorded yet, so they cannot be placed in ${mission ? "this mission" : "the sessions this audit counts"} and are not counted.`);

  // 4. Focus rows against the person's targets.
  // Targets are shares of all spend, so a mission audit or one limited to listed sessions (a part of it) compares none.
  const targets: FocusTarget[] = db && !scoped ? readFocusTargets(db) : [];
  // A target names a key as the text prints it, with dashes folded (foldDashes), so a key copied from the text matches.
  const targetFor = (fk: FocusKey): number | null => targets.find((t) => targetMatches(t.match, fk))?.share ?? null;
  const focusTotal = [...tally.focus.values()].reduce((n, f) => n + Math.max(0, f.micros), 0);
  const focus: FocusRow[] = [];
  const matched = new Set<string>();
  for (const f of tally.focus.values()) {
    const target = targetFor(f.fk);
    if (f.micros <= 0 && target == null) continue;
    if (target != null) for (const t of targets) if (targetMatches(t.match, f.fk)) matched.add(t.match);
    const share = pct2(focusTotal > 0 ? (Math.max(0, f.micros) / focusTotal) * 100 : 0);
    focus.push({
      key: f.fk.key, label: f.fk.label, temp: f.fk.temp, usd: cents(Math.max(0, f.micros)), share_pct: share, sessions: f.sessions.size,
      target_pct: target, drift_pct: target == null ? null : pct2(share - target),
    });
  }
  for (const t of targets) {
    if (matched.has(t.match)) continue;
    focus.push({ key: t.match, label: safeLabel(t.match), temp: false, usd: 0, share_pct: 0, sessions: 0, target_pct: t.share, drift_pct: pct2(-t.share) });
  }
  focus.sort((a, b) => b.usd - a.usd || b.share_pct - a.share_pct || cmpStr(a.key, b.key));

  // 5. Leaks.
  const leaks: Leak[] = [];
  const leak = (kind: LeakKind, key: string, l: Omit<Leak, "id" | "kind">): void => {
    leaks.push({ id: `${kind}:${shortHash(`${kind}\u0000${key}`)}`, kind, ...l });
  };
  const savingsSentence = (s: { micros: number; to: string } | null): string =>
    s ? ` Running it on ${displayModel(s.to)} would have cost about ${money(cents(s.micros))} less (${SAVINGS_BASIS}).` : " No cheaper priced model in the same family is known, so no saving is estimated.";
  const settledFor = (pred: (r: SettledRow) => boolean): (PricedRow & { key: string })[] =>
    settled.filter((r) => r.counts && r.cost_micros != null && pred(r)).map((r) => ({ key: r.request_key, model: r.model, counts: r.counts! }));
  // The recoverable total prices each request once. The rules overlap: a temp folder session that only reads code runs
  // in exploration stretches, so its requests are in both the temp folder saving (5a) and the exploration saving (5b).
  // Each leak keeps its own full estimate; the total counts a request (by its request key) only the first time.
  const recoverable = new DowngradeSavings();
  const recoverableKeys = new Set<string>();
  const addRecoverable = (key: string, r: PricedRow): void => {
    if (recoverableKeys.has(key)) return;
    recoverableKeys.add(key);
    recoverable.add(r);
  };

  // 5a. Temp folder automation on frontier models. The folder's whole spend decides whether it is reported. Each line is
  // about one model, with that model's own cost, days and sessions, because the saving is worked out for that model.
  for (const t of tally.temp.values()) {
    if (t.micros <= 0 || !t.days.size) continue;
    const perDay = t.micros / t.days.size;
    if (perDay <= TEMP_BURN_USD_PER_DAY * 1e6) continue;
    const savings = new Map<string, DowngradeSavings>();
    const save = (key: string, row: PricedRow): void => {
      let s = savings.get(row.model);
      if (!s) savings.set(row.model, (s = new DowngradeSavings()));
      s.add(row);
      addRecoverable(key, row);
    };
    let priced = 0;
    if (db && caps?.spend) {
      let members = 0;
      for (const m of t.members.values()) {
        if (++members % ROWS_PER_YIELD === 0) await yieldNow();
        const ledgerRows = (m.session_id
          ? stmt(db, `SELECT request_key, model, retract_group, ${COUNT_COLS} FROM spend_events WHERE session_id = ? AND model = ? AND ts >= ? AND ts < ? AND cost_micros IS NOT NULL`).all(m.session_id, m.model, win.from, win.to)
          : stmt(db, `SELECT request_key, model, retract_group, ${COUNT_COLS} FROM spend_events WHERE session_id IS NULL AND model = ? AND repo_root IS ? AND ts >= ? AND ts < ? AND cost_micros IS NOT NULL`).all(m.model, m.repo_root, win.from, win.to)) as Record<string, unknown>[];
        for (const r of ledgerRows) {
          if (r.retract_group && retracted.has(String(r.retract_group))) continue;
          save(String(r.request_key), { model: String(r.model), counts: countsFrom(r as never) });
          if (++priced % PRICED_ROWS_PER_YIELD === 0) await yieldNow();
        }
      }
    }
    for (const r of settledFor((r) => t.members.has(`${r.session_id ?? ""}\u0000${r.model}\u0000${r.session_id ? "" : (r.repo_root ?? "")}`))) {
      save(r.key, r);
    }
    const models = [...t.models].filter(([, m]) => m.micros > 0).sort((a, b) => b[1].micros - a[1].micros || cmpStr(a[0], b[0]));
    // Without a cheaper model to compare with, one line, for the model that cost most.
    const saving = models.filter(([model]) => savings.get(model)?.result());
    for (const [model, m] of saving.length ? saving : models.slice(0, 1)) {
      const s = savings.get(model)?.result() ?? null;
      const modelPerDay = cents(m.micros / m.days.size);
      leak("temp_automation_frontier", `${t.fk.key}\u0000${model}`, {
        severity: "high",
        text: `${t.fk.label} (a temp folder) ran ${displayModel(model)}, a frontier model, for ${money(cents(m.micros))} over ${plural(m.days.size, "active day")} (about ${money(modelPerDay)} a day) in ${plural(m.sessions.size, "session")}.${savingsSentence(s)}`,
        est_savings_usd: s ? cents(s.micros) : null,
        count: m.sessions.size,
        evidence: { label: t.fk.label, usd: cents(m.micros), active_days: m.days.size, usd_per_day: modelPerDay, model: displayModel(model), sessions: m.sessions.size, ...(s ? { cheaper_model: displayModel(s.to) } : {}) },
      });
    }
  }
  await yieldNow();

  // Session places for the exec-log rules.
  const sessionPlace = new Map<string, FocusKey>();
  const placeOf = (sid: string, fallbackRepo: string | null = null, fallbackWs: string | null = null): FocusKey => {
    let fk = sessionPlace.get(sid);
    if (fk) return fk;
    const s = db && caps?.sessions ? (stmt(db, "SELECT cwd, repo_root, workstream_id FROM sessions WHERE session_id = ?").get(sid) as { cwd: string | null; repo_root: string | null; workstream_id: string | null } | undefined) : undefined;
    fk = tally.key(s?.cwd ?? null, s?.repo_root ?? fallbackRepo, s?.workstream_id ?? fallbackWs);
    sessionPlace.set(sid, fk);
    return fk;
  };

  // 5b. Exploration stretches on frontier models, one line per folder and model. Read one day of stretches per query,
  // two small queries per stretch.
  if (db && caps?.spans && caps.spend) {
    const groups = new Map<string, { fk: FocusKey; model: string; spans: number; micros: number; savings: DowngradeSavings }>();
    const spanQ = `SELECT span_id, session_id, repo_root, workstream_id, cost_micros FROM exec_spans WHERE kind = 'exploration' AND cost_micros > ? AND ended_at >= ? AND ended_at < ? AND started_at < ?${inMission("session_id")}`;
    let seen = 0;
    for (const [a, b] of [...slicesOf(win.from, win.to, AUDIT_SPAN_SLICE_MS), [win.to, Number.MAX_SAFE_INTEGER] as [number, number]]) {
      const spans = stmt(db, spanQ).all(EXPLORATION_FRONTIER_USD * 1e6, a, b, win.to, ...mArgs) as { span_id: string; session_id: string; repo_root: string | null; workstream_id: string; cost_micros: number }[];
      for (const sp of spans) {
        if (++seen % ROWS_PER_YIELD === 0) await yieldNow();
        const dom = stmt(db, "SELECT model, SUM(cost_micros) AS m FROM spend_events WHERE span_id = ? AND cost_micros IS NOT NULL GROUP BY model ORDER BY m DESC, model LIMIT 1").get(sp.span_id) as { model: string; m: number } | undefined;
        if (!dom || tally.tier(dom.model) !== "frontier") continue;
        const fk = placeOf(sp.session_id, sp.repo_root, sp.workstream_id);
        const gk = `${fk.key}\u0000${dom.model}`;
        let g = groups.get(gk);
        if (!g) groups.set(gk, (g = { fk, model: dom.model, spans: 0, micros: 0, savings: new DowngradeSavings() }));
        g.spans++;
        g.micros += num(sp.cost_micros);
        for (const r of stmt(db, `SELECT request_key, model, ${COUNT_COLS} FROM spend_events WHERE span_id = ? AND model = ? AND cost_micros IS NOT NULL`).all(sp.span_id, dom.model) as Record<string, unknown>[]) {
          const row = { model: String(r.model), counts: countsFrom(r as never) };
          g.savings.add(row);
          addRecoverable(String(r.request_key), row);
        }
      }
      await yieldNow();
    }
    for (const [key, g] of groups) {
      const s = g.savings.result();
      leak("frontier_exploration", key, {
        severity: "medium",
        text: `${g.fk.label}: ${plural(g.spans, "exploration stretch", "exploration stretches")} (reading and searching, no edits) cost more than ${money(EXPLORATION_FRONTIER_USD)} each on ${displayModel(g.model)}, ${money(cents(g.micros))} in total.${savingsSentence(s)}`,
        est_savings_usd: s ? cents(s.micros) : null,
        count: g.spans,
        evidence: { label: g.fk.label, usd: cents(g.micros), stretches: g.spans, model: displayModel(g.model) },
      });
    }
  }
  await yieldNow();

  // 5c. Context bloat: prompts over 500,000 tokens, and Codex transcripts over 50 MB.
  for (const b of tally.bloat.values()) {
    if (b.requests <= 0) continue;
    leak("context_bloat", b.fk.key, {
      severity: b.micros > BLOAT_HIGH_USD * 1e6 ? "high" : "medium",
      text: `${b.fk.label}: ${plural(b.requests, "request")} sent more than ${BLOAT_TOKENS.toLocaleString("en-US")} prompt tokens${b.requests === 1 ? "" : " each"}, ${money(cents(b.micros))} spent while the context was that large. A fresh session or an earlier compaction keeps prompts smaller.`,
      est_savings_usd: null,
      count: b.requests,
      evidence: { label: b.fk.label, usd: cents(b.micros), requests: b.requests, sessions: b.sessions.size },
    });
  }
  {
    // One transcript per rollout file name: the ledger keeps the sessions/ path the background service read, and the
    // walk may find the same rollout again under archived_sessions/ after Codex moved it there.
    const big = new Map<string, number>();
    const bump = (p: string, size: number) => {
      const k = path.basename(p);
      big.set(k, Math.max(big.get(k) ?? 0, size));
    };
    // A mission audit (or one limited to listed sessions) counts only those sessions' own transcripts (by file name:
    // Codex may have moved one).
    const ofMission = (p: string): boolean => !scoped || missionTranscripts.has(path.basename(p));
    if (db && caps?.tail) {
      for (const r of stmt(db, "SELECT path, size FROM tail_files WHERE parser = 'codex' AND size > ? AND updated_at >= ?").all(BLOAT_TRANSCRIPT_BYTES, win.from) as { path: string; size: number }[]) {
        if (ofMission(r.path)) bump(r.path, num(r.size));
      }
    }
    for (const w of walk) if (w.parser === "codex" && !w.compressed && w.size > BLOAT_TRANSCRIPT_BYTES && ofMission(w.path)) bump(w.path, w.size);
    if (big.size) {
      const largest = Math.max(...big.values());
      leak("context_bloat", "codex-transcripts", {
        severity: "medium",
        text: `${plural(big.size, "Codex transcript")} grew past ${transcriptSizeText(BLOAT_TRANSCRIPT_BYTES)} (largest ${transcriptSizeText(largest)}). A long session resends its history with every request.`,
        est_savings_usd: null,
        count: big.size,
        evidence: { label: "Codex transcripts", transcripts: big.size, largest_mb: transcriptMb(largest) },
      });
    }
  }

  // 5d. Polling and repeated edits: raw exec_events where they are complete, per-stretch columns before that. Raw
  //     events are read one hour per query and stretches one day per query, with a yield after each.
  //
  //     Retention keeps each kind of raw event for its own window (retention.ts): raw_complete_since is where the
  //     shortest one starts, sleep and wait commands that ran ok are complete routine_days back from the same retention
  //     run, and edits and test runs forensic_days back. With the policy known, each rule reads raw events back to its
  //     own start; stretches cover only the days before it. Stretches closed before this version of Align carry no
  //     polling or edit counts (the columns default to 0), so the coverage note says when the window holds any.
  const policy = deps.retentionFile ? loadPolicy(deps.retentionFile) : null;
  const known: RetentionPolicy | null = policy && !policy.error ? policy.policy : null;
  const rawFor = (days: (p: RetentionPolicy) => number): number =>
    rawFrom == null ? win.from : Math.max(win.from, known ? rawFrom - (days(known) - known.light_days) * DAY : rawFrom);
  const pollStart = rawFor((p) => p.routine_days);
  const editStart = rawFor((p) => p.forensic_days);
  const spanCounts = !!caps?.spans && caps.spanCols.has("poll_count") && caps.spanCols.has("max_file_edits") && caps.spanCols.has("thrashed_file");
  if (db && caps?.events) {
    const polls = new Map<string, number>();
    const pollQ = `SELECT session_id, target FROM exec_events WHERE ts >= ? AND ts < ? AND kind = 'shell' AND status IN ('ok','error','unconfirmed')
                     AND (target LIKE '%sleep%' OR target LIKE '%wait%')${inMission("session_id")}`;
    for (const [a, b] of slicesOf(pollStart, win.to, AUDIT_EVENT_SLICE_MS)) {
      for (const r of stmt(db, pollQ).all(a, b, ...mArgs) as { session_id: string; target: string | null }[]) {
        if (isPollingCommand(r.target)) polls.set(r.session_id, (polls.get(r.session_id) ?? 0) + 1);
      }
      await yieldNow();
    }
    if (spanCounts && pollStart > win.from) {
      for (const [a, b] of slicesOf(win.from, pollStart, AUDIT_SPAN_SLICE_MS)) {
        for (const r of stmt(db, `SELECT session_id, SUM(poll_count) AS n FROM exec_spans WHERE ended_at >= ? AND ended_at < ? AND poll_count > 0${inMission("session_id")} GROUP BY session_id`).all(a, b, ...mArgs) as { session_id: string; n: number }[]) {
          polls.set(r.session_id, (polls.get(r.session_id) ?? 0) + num(r.n));
        }
        await yieldNow();
      }
    }
    const pollGroups = new Map<string, { fk: FocusKey; calls: number; sessions: number }>();
    for (const [sid, n] of polls) {
      if (n < POLL_ALERT) continue;
      const fk = placeOf(sid);
      let g = pollGroups.get(fk.key);
      if (!g) pollGroups.set(fk.key, (g = { fk, calls: 0, sessions: 0 }));
      g.calls += n;
      g.sessions++;
    }
    for (const g of pollGroups.values()) {
      leak("polling", g.fk.key, {
        severity: "medium",
        text: `${g.fk.label}: ${plural(g.calls, "sleep or wait command")} in ${plural(g.sessions, "session")} that polled at least ${POLL_ALERT} times. A session waiting in a loop stays open and keeps spending; a single wait on the result is cheaper.`,
        est_savings_usd: null,
        count: g.calls,
        evidence: { label: g.fk.label, calls: g.calls, sessions: g.sessions },
      });
    }
    await yieldNow();

    // Runs of edits to one file with no passing check between them (a passing check ends every run in the session). Each
    // session keeps its own counts across slices, so a run that crosses an hour boundary is still one run.
    const runs = new Map<string, { file: string; repo_root: string | null; session_id: string; edits: number; sessions: Set<string> }>();
    const editQ = `SELECT session_id, repo_root, kind, target FROM exec_events
                     WHERE ts >= ? AND ts < ? AND ((kind = 'file_edit' AND target IS NOT NULL AND status IN ('ok','unconfirmed')) OR (is_verify = 1 AND status = 'ok'))${inMission("session_id")}
                     ORDER BY ts, event_id`;
    const bySession = new Map<string, Map<string, number>>();
    for (const [a, b] of slicesOf(editStart, win.to, AUDIT_EVENT_SLICE_MS)) {
      for (const r of stmt(db, editQ).all(a, b, ...mArgs) as { session_id: string; repo_root: string | null; kind: string; target: string | null }[]) {
        if (r.kind === "file_edit" && r.target) {
          let counts = bySession.get(r.session_id);
          if (!counts) bySession.set(r.session_id, (counts = new Map()));
          const n = (counts.get(r.target) ?? 0) + 1;
          counts.set(r.target, n);
          const k = `${r.repo_root ?? ""}\u0000${r.target}`;
          let run = runs.get(k);
          if (!run) runs.set(k, (run = { file: r.target, repo_root: r.repo_root, session_id: r.session_id, edits: 0, sessions: new Set() }));
          if (n > run.edits) {
            run.edits = n;
            run.session_id = r.session_id;
          }
          if (n >= THRASH_ALERT) run.sessions.add(r.session_id);
        } else if (!looksOnly(r.target)) bySession.delete(r.session_id);
      }
      await yieldNow();
    }
    if (spanCounts && editStart > win.from) {
      for (const [a, b] of slicesOf(win.from, editStart, AUDIT_SPAN_SLICE_MS)) {
        for (const r of stmt(db, `SELECT session_id, repo_root, thrashed_file, max_file_edits FROM exec_spans WHERE ended_at >= ? AND ended_at < ? AND max_file_edits >= ? AND thrashed_file IS NOT NULL${inMission("session_id")}`)
          .all(a, b, THRASH_ALERT, ...mArgs) as { session_id: string; repo_root: string | null; thrashed_file: string; max_file_edits: number }[]) {
          const k = `${r.repo_root ?? ""}\u0000${r.thrashed_file}`;
          let run = runs.get(k);
          if (!run) runs.set(k, (run = { file: r.thrashed_file, repo_root: r.repo_root, session_id: r.session_id, edits: 0, sessions: new Set() }));
          if (num(r.max_file_edits) > run.edits) {
            run.edits = num(r.max_file_edits);
            run.session_id = r.session_id;
          }
          run.sessions.add(r.session_id);
        }
        await yieldNow();
      }
    }
    for (const [k, run] of runs) {
      if (run.edits < THRASH_ALERT) continue;
      const fk = placeOf(run.session_id, run.repo_root);
      const file = fileLabel(run.file, run.repo_root, pa);
      leak("file_thrash", k, {
        severity: "medium",
        text: `${file} in ${fk.label} was edited ${run.edits} times in a row with no passing check in between. Running a test or type check between edits shows whether a change worked.`,
        est_savings_usd: null,
        count: run.edits,
        evidence: { file, label: fk.label, edits: run.edits, sessions: Math.max(1, run.sessions.size) },
      });
    }
  }
  if (db && (pollStart > win.from || editStart > win.from)) {
    // A stretch closed before this version of Align has no "polls" entry in its stats and zero in every counter.
    let uncounted = false;
    if (spanCounts) {
      const legacyQ = `SELECT 1 FROM exec_spans WHERE ended_at >= ? AND ended_at < ? AND poll_count = 0 AND max_file_edits = 0
                         AND stats_json NOT LIKE '%"polls":%'${inMission("session_id")} LIMIT 1`;
      for (const [a, b] of slicesOf(win.from, Math.max(pollStart, editStart), AUDIT_SPAN_SLICE_MS)) {
        uncounted = !!stmt(db, legacyQ).get(a, b, ...mArgs);
        await yieldNow();
        if (uncounted) break;
      }
    }
    // editStart is never later than pollStart (forensic_days >= routine_days), so polling is always among the rules
    // whose raw events start inside the window.
    const both = editStart > win.from;
    const detail = pollStart === editStart
      ? `Commands and file edits are kept in detail from ${isoDay(pollStart)} on`
      : both
        ? `Sleep and wait commands are kept in detail from ${isoDay(pollStart)} on, file edits and test runs from ${isoDay(editStart)} on`
        : `Sleep and wait commands are kept in detail from ${isoDay(pollStart)} on`;
    const what = both ? "polling and repeated edits" : "polling";
    const before = !spanCounts
      ? `${what} before that ${both ? "are" : "is"} not counted.`
      : uncounted
        ? `${what} before that come${both ? "" : "s"} from per-stretch totals, but stretches recorded before this version of Align have none, so some of those days are not counted.`
        : `${what} before that come${both ? "" : "s"} from per-stretch totals.`;
    notes.splice(rawNoteAt, 0, `${detail}; ${before}`);
  }
  await yieldNow();

  // 5e. Antigravity steps with no usage reported.
  if (tally.not_reported > 0) {
    const models = [...tally.models.values()].filter((m) => m.not_reported > 0).sort((a, b) => b.not_reported - a.not_reported || cmpStr(a.model, b.model));
    const names = models.slice(0, 3).map((m) => displayModel(m.model));
    leak("usage_not_reported", "antigravity", {
      severity: "low",
      text: `Antigravity did not report token usage for ${plural(tally.not_reported, "step")} (${names.join(", ")}${models.length > 3 ? ", and others" : ""}). Their cost is unknown and is not in the totals.`,
      est_savings_usd: null,
      count: tally.not_reported,
      evidence: { steps: tally.not_reported, models: models.length },
    });
  }
  leaks.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (b.est_savings_usd ?? -1) - (a.est_savings_usd ?? -1) || b.count - a.count || cmpStr(a.id, b.id));
  // Null when no leak has an estimate; else every priced row behind an estimate, each counted once.
  const recoverable_usd = leaks.some((l) => l.est_savings_usd != null) ? cents(recoverable.result()?.micros ?? 0) : null;

  // 6. Shipped and tested, per place, from the exec log's stretches (commit subjects are never read out). One day of
  //    stretches per query, oldest first, so the last test result per place is the newest one.
  const shipped: RepoOutcome[] = [];
  if (db && caps?.spans) {
    const ms = caps.spanCols.has("git_milestones_json") ? "p.git_milestones_json" : "NULL";
    const join = caps.sessions;
    const shippedQ = `SELECT p.session_id AS session_id, p.repo_root AS repo_root, p.workstream_id AS workstream_id, ${join ? "s.cwd" : "NULL"} AS cwd,
                             p.ended_at AS ended_at, p.status AS status, p.files_edited_json AS files, p.stats_json AS stats, ${ms} AS milestones
                      FROM exec_spans p ${join ? "LEFT JOIN sessions s ON s.session_id = p.session_id" : ""}
                      WHERE p.ended_at >= ? AND p.ended_at < ? AND p.started_at < ?${inMission("p.session_id")} ORDER BY p.ended_at, p.span_id`;
    const slices = [...slicesOf(win.from, win.to, AUDIT_SPAN_SLICE_MS), [win.to, Number.MAX_SAFE_INTEGER] as [number, number]];
    const groups = new Map<string, { fk: FocusKey; shas: Set<string>; files: Set<string>; passed: number; failed: number; open: number; last: number; lastTestAt: number; lastTestOk: boolean | null }>();
    const parse = <T>(v: unknown, d: T): T => {
      if (typeof v !== "string" || !v) return d;
      try {
        return JSON.parse(v) as T;
      } catch {
        return d;
      }
    };
    for (const [a, b] of slices) {
      for (const r of stmt(db, shippedQ).all(a, b, win.to, ...mArgs) as Record<string, unknown>[]) {
        const fk = tally.key((r.cwd as string | null) ?? null, (r.repo_root as string | null) ?? null, (r.workstream_id as string | null) ?? null);
        let g = groups.get(fk.key);
        if (!g) groups.set(fk.key, (g = { fk, shas: new Set(), files: new Set(), passed: 0, failed: 0, open: 0, last: 0, lastTestAt: 0, lastTestOk: null }));
        const milestones = parse<unknown[]>(r.milestones, []);
        if (Array.isArray(milestones)) for (const m of milestones) if (m && typeof (m as { sha?: unknown }).sha === "string") g.shas.add((m as { sha: string }).sha);
        const files = parse<unknown[]>(r.files, []);
        if (Array.isArray(files)) for (const f of files) if (typeof f === "string") g.files.add(f);
        const st = parse<Record<string, unknown>>(r.stats, {});
        const passed = num(st?.tests_passed);
        const failed = num(st?.tests_failed);
        g.passed += passed;
        g.failed += failed;
        g.open += Math.max(0, num(st?.tests) - passed - failed);
        const testAt = typeof st?.last_test_at === "number" ? st.last_test_at : num(r.ended_at);
        if (passed + failed > 0 && testAt >= g.lastTestAt) {
          g.lastTestAt = testAt;
          // A span from before the last run was kept says it by its counts alone, unless it had runs of both kinds. Its own
          // status is about the last command, whatever that was.
          g.lastTestOk = typeof st?.last_test_failed === "boolean" ? !st.last_test_failed : passed && failed ? null : passed > 0;
        }
        g.last = Math.max(g.last, num(r.ended_at));
      }
      await yieldNow();
    }
    for (const g of groups.values()) {
      if (!g.shas.size && !g.files.size && !(g.passed + g.failed)) continue;
      shipped.push({
        label: g.fk.label, commits: g.shas.size, files_edited: g.files.size, tests_passed: g.passed, tests_failed: g.failed, tests_no_result: g.open,
        last_tests_passed: g.passed + g.failed ? g.lastTestOk : false, last_activity: new Date(g.last).toISOString(),
      });
    }
    shipped.sort((a, b) => b.commits - a.commits || b.files_edited - a.files_edited || cmpStr(a.label, b.label));
  }
  await yieldNow();

  // 7. Models.
  const models: ModelRow[] = [...tally.models.values()]
    .filter((m) => m.requests > 0)
    .map((m) => {
      const unpriced = m.requests - m.priced_requests;
      let note: string | null = null;
      if (m.not_reported > 0 && m.harness === "antigravity") note = "usage not reported by Antigravity";
      else if (m.model === CHECKPOINT) note = "not priced: no model is named";
      else if (unpriced > 0 && m.priced_requests === 0) note = m.model && priceRow(m.model) ? "not priced: the model has a list price, but the logs do not show enough to use it here" : "no price for this model";
      else if (unpriced > 0) note = `${plural(unpriced, "request")} not priced`;
      return {
        harness: m.harness, model: m.model, display: displayModel(m.model), tier: tally.tier(m.model), requests: m.requests,
        priced_usd: m.priced_requests > 0 ? cents(m.micros) : null, tokens: m.tokens, note,
      };
    })
    .sort((a, b) => (b.priced_usd ?? -1) - (a.priced_usd ?? -1) || b.requests - a.requests || cmpStr(a.harness, b.harness) || cmpStr(a.model, b.model));

  // 8. Resources: disk and temp burn live; caches from a recent snapshot, else a short scan only when the disk is low.
  const disk = pa.diskStatus(deps.home);
  let snapshot: ResourcesSnapshot | null = null;
  let caches: CacheScan | null = null;
  if (deps.resources !== undefined) {
    snapshot = deps.resources;
    caches = snapshot?.caches ?? null;
  } else {
    snapshot = db ? latestResourcesSnapshot(db, AUDIT_RESOURCES_MAX_AGE_MS, now) : null;
    caches = snapshot?.caches ?? null;
    if (!caches && disk?.low && db && caps?.sessions) {
      caches = await scanCachesOn(pa, cacheRoots(db, now), { budgetMs: AUDIT_CACHE_SCAN_BUDGET_MS, home: deps.home ?? pa.homeDir() });
    }
  }
  // Temp burn is read here whenever the ledger allows, so it classifies models with the tiers this audit loaded, as the
  // temp folder leak does. A stored snapshot can predate a tier change in prices.json. The 24 hours are read in the
  // spend pass's bounded slices with a yield after each: on a busy day one query over them held the thread for about
  // 30 ms. The slices are [a, b) and the temp burn range is (now - 24 h, now], so each is shifted down by 1 ms.
  let temp_burn = snapshot?.temp_burn ?? [];
  if (db && caps?.spend && caps.sessions) {
    const burn = new TempBurnTally(db, pa);
    for (const [a, b] of spendSlices(db, now - TEMP_BURN_WINDOW_MS + 1, now + 1)) {
      burn.add(a - 1, b - 1);
      await yieldNow();
    }
    temp_burn = burn.result();
  }
  const resources: ResourcesSnapshot = { version: 1, at: now, disk, caches, temp_burn };

  // 9. Actions: only commands that exist in this build.
  const actions: { command: string; why: string }[] = [];
  // A mission audit's own commands keep its mission.
  const missionFlag = mission ? ` --mission ${mission.id}` : "";
  const windowFlag = `${missionFlag}${/^\d{1,6}[mhd]$/.test(win.label) ? ` --window ${win.label}` : ""}`;
  if (mode === "hot" && unreadHot.length) {
    actions.push({ command: `align audit${windowFlag || " --spend"}`, why: "Add the transcript data the background service has not recorded yet, newest first, within about 12 seconds." });
  }
  if (mode !== "cold" && (compressedCount > 0 || skipped.length > 0)) {
    actions.push({ command: `align audit --cold${windowFlag}`, why: "Read every transcript in this window, including compressed Codex rollouts, with no time limit. It can take a few minutes." });
  }
  if (leaks.length) {
    // Read the way this report was, so the two compare: --cold stays, and with no ledger the default reads transcripts.
    actions.push({ command: `align audit${mode === "cold" && db ? " --cold" : ""}${missionFlag} --window 24h`, why: "Run it a day after you change a model or an automation, to see whether the spend moved." });
  }
  if (disk?.low && db) {
    actions.push({ command: "align clean --preview", why: "Free disk space is low. It lists build caches that can be regenerated, with their sizes, and deletes nothing." });
  }
  if (db && rawFrom != null && rawFrom > win.from) {
    actions.push({ command: "align supervise retention status", why: `Detailed command history starts ${isoDay(rawFrom)}. It shows how long each kind of record is kept.` });
  }
  if (db) {
    let free = 0;
    try {
      const pragma = (n: string): number => num(Object.values(db.prepare(`PRAGMA ${n}`).get() as Record<string, unknown>)[0]);
      free = pragma("freelist_count") * pragma("page_size");
    } catch {
      free = 0;
    }
    let wal = 0;
    try {
      wal = fs.statSync(`${deps.dbFile}-wal`).size;
    } catch {
      wal = 0;
    }
    if (free + wal >= LEDGER_FREE_SUGGEST_BYTES) {
      actions.push({ command: "align supervise compact", why: `About ${sizeText(free + wal)} of the Align ledger is free space or write-ahead log. Compacting returns it to the disk.` });
    }
  }

  return {
    version: 1,
    window: { key: win.label, from: new Date(win.from).toISOString(), to: new Date(win.to).toISOString() },
    ...(mission ? { mission } : {}),
    mode,
    coverage: {
      harnesses: [...tally.harnesses].sort(cmpStr),
      raw_complete_since: rawFrom != null ? new Date(rawFrom).toISOString() : null,
      files_read: scan?.files_read ?? 0,
      bytes_read: scan?.bytes_read ?? 0,
      files_unread,
      bytes_unread,
      compressed_unread: compressedCount,
      ...(unplaced ? { unplaced_requests: unplaced } : {}),
      ...(db ? {} : { no_ledger: true as const, ...(walk.some((w) => w.parser !== "cursor") ? {} : { looked_in: lookedIn(deps.roots, deps.home ?? pa.homeDir()) }) }),
      notes,
      elapsed_ms: Math.round(performance.now() - started),
    },
    totals: {
      priced_usd: microUsd(tally.priced_micros),
      sessions: tally.sessions.size,
      output_tokens: tally.output_tokens,
      unpriced_requests: tally.unpriced_requests,
      unpriced_tokens: tally.unpriced_tokens,
      usage_not_reported_steps: tally.not_reported,
    },
    focus,
    leaks,
    recoverable_usd,
    shipped,
    models,
    resources,
    actions,
  };
}

// ---- text ------------------------------------------------------------------------------------------------------------

/**
 * Labels come from folder, file and model names, and some (a stored snapshot, a model name) were written by agents:
 * control and invisible format characters go (a terminal escape never reaches the screen), and dashes that read as
 * punctuation become hyphens (foldDashes), so the text stays plain. Focus targets match in the same folded form.
 */
const plain = (s: string): string => foldDashes(String(s ?? "").replace(/\p{Cc}+/gu, " ").replace(/\p{Cf}+/gu, ""));

const MODE_TEXT: Record<AuditReport["mode"], string> = {
  hot: "the Align ledger only",
  "hot+delta": "the Align ledger plus transcript data it has not recorded yet",
  cold: "every transcript in the window, plus the Align ledger",
};

/** The folders the coding apps whose spend can be read keep their transcripts in, with ~ for the home folder. */
function lookedIn(roots: TranscriptRoots, home: string): string[] {
  return [path.join(roots.claudeDir, "projects"), path.join(roots.codexHome, "sessions"), roots.geminiDir]
    .map((p) => (p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p));
}

/** The audit as plain English for a terminal. */
export function renderAuditText(r: AuditReport): string {
  const out: string[] = [];
  const when = (s: string): string => `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
  out.push("align audit: read-only local scan. Nothing leaves this machine.");
  const { no_ledger: noLedger, files_read: files, bytes_read: bytes, elapsed_ms: ms } = r.coverage;
  const source = !noLedger ? MODE_TEXT[r.mode] : files ? `${plural(files, "session log")} (${sizeText(bytes)})` : null;
  out.push(`Window: ${r.window.key} (${when(r.window.from)} to ${when(r.window.to)}).${source ? ` Read from ${source}, in ${(ms / 1000).toFixed(1)} s.` : ""}`);
  if (r.mission) {
    out.push(`Mission: ${plain(r.mission.title)} (${r.mission.id}), ${plural(r.mission.sessions, "session")} on record. Spend, waste and shipped work count only this mission's sessions; disk space and temp folder burn cover the whole machine.`);
  }
  if (r.coverage.looked_in) {
    out.push(`No session logs of this window were found, so there is no spend to show. Looked for Claude Code, Codex, Gemini CLI and Antigravity logs in ${r.coverage.looked_in.map(plain).join(", ")}. Cursor keeps no token counts in its logs, so its spend cannot be read.`);
    return `${out.join("\n")}\n`;
  }
  const t = r.totals;
  const noUsage = t.usage_not_reported_steps;
  const any = t.sessions || t.priced_usd || t.unpriced_requests || noUsage;
  const spend = [any ? `Spend: ${money(t.priced_usd)} priced across ${plural(t.sessions, "session")}` : "Spend: no token use was found in this window"];
  if (t.unpriced_requests) {
    const part = noUsage && noUsage <= t.unpriced_requests ? `, ${noUsage.toLocaleString("en-US")} of them Antigravity steps with no usage reported` : "";
    spend.push(`${plural(t.unpriced_requests, "request")} not priced (${t.unpriced_tokens.toLocaleString("en-US")} tokens${part})`);
  }
  if (noUsage && !(t.unpriced_requests && noUsage <= t.unpriced_requests)) spend.push(`${plural(noUsage, "Antigravity step")} with no usage reported`);
  out.push(`${spend.join("; ")}.${t.priced_usd ? " Fees for web search are not included." : ""}`);
  if (files && !noLedger) out.push(`Read ${plural(files, "transcript file")} (${sizeText(bytes)}) during this audit.`);
  // align audit reads the logs themselves, so the two totals for the same days can differ.
  if (t.priced_usd && !noLedger && !r.mission) out.push(`Note: the Align ledger keeps the price each request had when it was recorded${r.mode === "cold" ? "" : ", and leaves out log lines over 512 KiB"}, so align audit, which reads the logs again, can show another total for the same days.`);
  for (const n of r.coverage.notes) out.push(`Note: ${plain(n)}`);

  out.push("", "FOCUS");
  if (!r.focus.length) out.push("  No priced spend in this window.");
  const width = Math.min(40, Math.max(12, ...r.focus.map((f) => plain(f.label).length)));
  for (const f of r.focus) {
    let line = `  ${plain(f.label).padEnd(width)}  ${money(f.usd).padStart(11)}  ${`${f.share_pct.toFixed(1)}%`.padStart(6)}  ${plural(f.sessions, "session")}`;
    if (f.temp) line += ", temp folder";
    if (f.target_pct != null && f.drift_pct != null) {
      const d = Math.abs(f.drift_pct).toFixed(1);
      line += `; target ${f.target_pct}%, ${f.drift_pct > 0 ? `${d} points over` : f.drift_pct < 0 ? `${d} points under` : "on target"}`;
    }
    out.push(line);
  }
  // Targets are shares of all spend: a mission audit compares none, so it does not suggest adding one either.
  if (!r.mission && !noLedger && !r.focus.some((f) => f.target_pct != null)) out.push("  No focus targets set. align focus set <focus key> <percent> adds one.");

  out.push("", "SAVINGS AND WASTE");
  if (!r.leaks.length) out.push("  Nothing found in this window.");
  for (const l of r.leaks) out.push(`  ${l.severity.toUpperCase().padEnd(6)} ${plain(l.text)}`);
  if (r.recoverable_usd != null) out.push(`  Recoverable: about ${money(r.recoverable_usd)} (${SAVINGS_BASIS}).`);
  if (r.models.length) {
    out.push("  By model:");
    for (const m of r.models.slice(0, 12)) {
      const price = m.priced_usd != null ? money(m.priced_usd) : "not priced";
      // The stored harness is agent-writable (an OTLP service.name, a ledger row): its label keeps letters, digits and dashes only.
      out.push(`    ${plain(m.display)} on ${harnessLabel(m.harness)}${m.tier ? `, ${m.tier} tier` : ""}: ${plural(m.requests, "request")}, ${price}${m.note ? `; ${m.note}` : ""}`);
    }
    if (r.models.length > 12) out.push(`    and ${plural(r.models.length - 12, "more model")} (--json lists them all)`);
  }

  out.push("", "SHIPPED AND TESTED");
  if (noLedger) out.push("  Not known without the Align background service, which records edits, commits and test runs.");
  else if (!r.shipped.length) out.push("  No edits, commits or test runs recorded in this window.");
  for (const s of r.shipped) {
    out.push(`  ${plain(s.label)}: ${plural(s.commits, "commit")}, ${plural(s.files_edited, "file")} edited, ${testsLine(s)}`);
  }

  out.push("", "RESOURCES");
  const res = r.resources;
  if (!res?.disk) out.push("  Disk: free space could not be read.");
  else out.push(`  Disk: ${sizeText(res.disk.free_bytes)} free of ${sizeText(res.disk.total_bytes)} (${res.disk.free_pct.toFixed(1)}%)${res.disk.low ? ", low" : ""}.`);
  if (res?.caches) {
    const c = res.caches;
    const top = c.findings.slice(0, 3).map((f) => `${plain(f.label)} ${sizeText(f.bytes)}`).join(", ");
    const folders = c.findings.length + (c.omitted_findings ?? 0);
    if (!folders) out.push(`  Build caches: none found in the repositories used in the last 30 days${c.partial ? " (the scan stopped early)" : ""}.`);
    else out.push(`  Build caches: ${c.partial ? "at least " : ""}${sizeText(c.total_bytes)} in ${plural(folders, "folder")}${top ? `; largest: ${top}` : ""}.`);
  } else if (res?.disk?.low && !noLedger) out.push("  Build caches: not scanned yet.");
  for (const b of res?.temp_burn ?? []) out.push(`  Last 24 hours: ${plain(b.label)} spent ${money(b.usd_24h)} on ${displayModel(b.model)} from a temp folder.`);

  out.push("", "ACTIONS");
  if (!r.actions.length) out.push("  Nothing to run.");
  for (const a of r.actions) out.push(`  ${a.command}`, `      ${plain(a.why)}`);
  return `${out.join("\n")}\n`;
}

// ---- receipts for a pull request or a review (align audit --pr-receipt, --rubric) ---------------------------------

/** First line of an audit receipt on a pull request (B7). Distinct from align update's and the v3 share card's. */
export const AUDIT_RECEIPT_MARKER = "<!-- align-audit:v1 -->";
/** The last line of every audit receipt. */
export const AUDIT_RECEIPT_FOOTER = "Generated locally by Align from recorded agent sessions and spend. No source code or prompts are included.";
/** Rows of each list a receipt shows before "and N more". */
export const AUDIT_RECEIPT_ROWS_MAX = 10;

/** What a receipt is about, as a person names it: the repository's folder name, or the mission's title. */
export interface AuditReceiptOptions {
  readonly title: string;
  /** The first line (default AUDIT_RECEIPT_MARKER). */
  readonly marker?: string;
  /** What the record behind it lacks (align-d is off), in one clause. */
  readonly missing?: string;
}

/**
 * A folder, model or leak text for a receipt read by other people: made inert (plainAgentText: controls, Markdown
 * links and images, HTML, emoji), dashes folded, clipped, and no `@name` or `owner/repo#n` GitHub would act on
 * (updates.ts noMention: a folder or model name such as "@acme-synthetic" would notify that account from the posted
 * comment). The caller still runs humanVoice and finalCheck over the whole receipt before it is printed or posted.
 */
const inert = (s: string, max: number): string => noMention(plainAgentText(plain(s), max));
/** A table cell: inert, and a pipe cannot end the cell. */
const cell = (s: string, max: number): string => noMentionCell(plainAgentText(plain(s), max));
/**
 * A place as a receipt names it: its last folder name only ("code/relay" is "relay", "temp/relay-ci" is "relay-ci"), so
 * the folders above the repository on this machine never reach a pull request.
 */
const placeName = (label: string): string => label.split(/[\\/]/).filter(Boolean).pop() ?? label;
/**
 * A finding's text with every place label shortened by placeName, longest label first: the leak's own place
 * (evidence.label; a session with no priced spend has no focus row, yet its leak names its folder), the focus rows'
 * and the shipped rows'.
 */
function receiptLeakText(r: AuditReport, l: Leak): string {
  const labels = new Set<string>();
  if (typeof l.evidence?.label === "string") labels.add(l.evidence.label);
  for (const f of r.focus) labels.add(f.label);
  for (const s of r.shipped ?? []) labels.add(s.label);
  let t = l.text;
  for (const label of [...labels].filter((x) => /[\\/]/.test(x)).sort((a, b) => b.length - a.length || cmpStr(a, b))) {
    t = t.split(label).join(placeName(label));
  }
  return t;
}
const utcText = (s: string): string => `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;

/** The spend sentence both receipts open with. */
function receiptSpend(r: AuditReport): string {
  const t = r.totals;
  const parts = [`${money(t.priced_usd)} priced across ${plural(t.sessions, "session")}`];
  if (t.unpriced_requests) parts.push(`${plural(t.unpriced_requests, "request")} Align could not price`);
  if (t.usage_not_reported_steps) parts.push(`${plural(t.usage_not_reported_steps, "Antigravity step")} with no usage reported`);
  return `${parts.join("; ")}.`;
}

/**
 * The sentence that says how many transcript requests a limited audit left out because the ledger does not know their
 * sessions, or null when none were. Both receipts carry it, so a receipt never reads as complete when it is not.
 */
export function receiptUnplaced(r: AuditReport): string | null {
  const n = r.coverage.unplaced_requests ?? 0;
  if (!n) return null;
  return `${plural(n, "request")} read from transcripts could not be matched to this ${r.mission ? "mission" : "repository"}'s sessions (the Align ledger has not recorded them), so the figures here leave ${n === 1 ? "it" : "them"} out.`;
}

/** The test runs of one place: how many passed and failed, then how the newest ended, when known. A pass is not proof of the work. */
function testsLine(s: RepoOutcome): string {
  const open = s.tests_no_result;
  if (!(s.tests_passed + s.tests_failed)) return open ? `${plural(open, "test run")} with no result` : "no finished test run";
  const last = s.last_tests_passed == null ? "" : `; the last ${open ? "one with a result" : "run"} ${s.last_tests_passed ? "passed" : "failed"}`;
  return `tests ${s.tests_passed} passed, ${s.tests_failed} failed${open ? `, ${open} with no result` : ""}${last}`;
}

/** One shipped row as a sentence. */
function shippedLine(s: RepoOutcome): string {
  return `${inert(placeName(s.label), 80)}: ${plural(s.commits, "commit")}, ${plural(s.files_edited, "file")} edited, ${testsLine(s)}`;
}

/**
 * The audit as a sticky pull request comment (Markdown): the marker first, spend, where it went, models, shipped and
 * tested, savings and waste folded in a details block, and the footer last. Machine-wide figures (disk, build caches,
 * temp folder burn, actions) are never in it: the caller limits the audit to one repository's or one mission's
 * sessions (AuditInput.sessions or .mission), and only those sessions' figures are shown. Deterministic for a report.
 */
export function renderAuditReceipt(r: AuditReport, o: AuditReceiptOptions): string {
  const out: string[] = [o.marker ?? AUDIT_RECEIPT_MARKER, `## Align audit: ${inert(o.title, 80) || "this repository"}`];
  out.push(`Window: ${r.window.key} (${utcText(r.window.from)} to ${utcText(r.window.to)}). Counts only the agent sessions of this ${r.mission ? "mission" : "repository"}.`);
  if (o.missing) out.push("", `${inert(o.missing, 400)}.`);
  out.push("", `**Agent spend:** ${receiptSpend(r)}`);
  const unplaced = receiptUnplaced(r);
  if (unplaced) out.push("", `**Not counted:** ${unplaced}`);
  const focus = r.focus.filter((f) => f.usd > 0 || f.sessions > 0);
  if (focus.length) {
    out.push("", "| Where | Spend | Share | Sessions |", "| --- | --- | --- | --- |");
    for (const f of focus.slice(0, AUDIT_RECEIPT_ROWS_MAX)) {
      out.push(`| ${cell(placeName(f.label), 60)}${f.temp ? " (temp folder)" : ""} | ${money(f.usd)} | ${f.share_pct.toFixed(1)}% | ${f.sessions} |`);
    }
    if (focus.length > AUDIT_RECEIPT_ROWS_MAX) out.push(`| and ${plural(focus.length - AUDIT_RECEIPT_ROWS_MAX, "more place")} | | | |`);
  }
  if (r.models.length) {
    out.push("", "**Models**");
    for (const m of r.models.slice(0, AUDIT_RECEIPT_ROWS_MAX)) {
      const price = m.priced_usd != null ? money(m.priced_usd) : "not priced";
      out.push(`- ${inert(m.display, 80)} on ${harnessLabel(m.harness)}: ${plural(m.requests, "request")}, ${price}`);
    }
    if (r.models.length > AUDIT_RECEIPT_ROWS_MAX) out.push(`- and ${plural(r.models.length - AUDIT_RECEIPT_ROWS_MAX, "more model")}`);
  }
  out.push("", "**Shipped and tested**");
  if (!r.shipped.length) out.push("- No edits, commits or test runs recorded in this window.");
  for (const s of r.shipped.slice(0, AUDIT_RECEIPT_ROWS_MAX)) out.push(`- ${shippedLine(s)}`);
  if (r.shipped.length > AUDIT_RECEIPT_ROWS_MAX) out.push(`- and ${plural(r.shipped.length - AUDIT_RECEIPT_ROWS_MAX, "more place")}`);
  out.push("", `<details><summary>Savings and waste (${r.leaks.length})</summary>`, "");
  if (!r.leaks.length) out.push("- Nothing found in this window.");
  for (const l of r.leaks.slice(0, AUDIT_RECEIPT_ROWS_MAX)) out.push(`- ${l.severity.toUpperCase()}: ${inert(receiptLeakText(r, l), 400)}`);
  if (r.leaks.length > AUDIT_RECEIPT_ROWS_MAX) out.push(`- and ${plural(r.leaks.length - AUDIT_RECEIPT_ROWS_MAX, "more finding")}`);
  if (r.recoverable_usd != null) out.push(`- Recoverable: about ${money(r.recoverable_usd)} (${SAVINGS_BASIS}).`);
  out.push("", "</details>", "", AUDIT_RECEIPT_FOOTER);
  return `${out.join("\n")}\n`;
}

/**
 * The audit as a review with the three sections of align update --for jira (Source-Verified, Agent-Reported (not
 * checked by Align), Unresolved), in Markdown. An audit reads tool results and spend only, never what an agent said,
 * so the agent section says so. Limited to the caller's sessions, like renderAuditReceipt.
 */
export function renderAuditRubric(r: AuditReport, o: Omit<AuditReceiptOptions, "marker">): string {
  const out: string[] = [`## Security and Ops Review: ${inert(o.title, 80) || "this repository"}`];
  out.push(`Window: ${r.window.key} (${utcText(r.window.from)} to ${utcText(r.window.to)}). Counts only the agent sessions of this ${r.mission ? "mission" : "repository"}.`);
  if (o.missing) out.push("", `${inert(o.missing, 400)}.`);
  out.push("", "### Source-Verified", `- Agent spend: ${receiptSpend(r)}`);
  for (const s of r.shipped.slice(0, AUDIT_RECEIPT_ROWS_MAX)) out.push(`- ${shippedLine(s)}`);
  for (const m of r.models.slice(0, 5)) out.push(`- ${inert(m.display, 80)} on ${harnessLabel(m.harness)}: ${plural(m.requests, "request")}`);
  out.push("", "### Agent-Reported (not checked by Align)", "- None. This audit reads recorded tool results and spend, not what agents said.");
  out.push("", "### Unresolved");
  const open: string[] = [];
  for (const l of r.leaks.slice(0, AUDIT_RECEIPT_ROWS_MAX)) open.push(`- ${l.severity.toUpperCase()}: ${inert(receiptLeakText(r, l), 400)}`);
  for (const s of r.shipped) {
    if (open.length >= 2 * AUDIT_RECEIPT_ROWS_MAX) break;
    if (s.last_tests_passed === false && s.files_edited > 0) open.push(`- ${inert(placeName(s.label), 80)}: files were edited and no passing test checked the latest of them.`);
  }
  if (r.totals.unpriced_requests) open.push(`- ${plural(r.totals.unpriced_requests, "request")} could not be priced, so the spend above is incomplete.`);
  const unplaced = receiptUnplaced(r);
  if (unplaced) open.push(`- ${unplaced}`);
  out.push(...(open.length ? open : ["- Nothing found in this window."]));
  return `${out.join("\n")}\n`;
}

// ---- the sessions of one repository -------------------------------------------------------------------------------

/** Whether child is folder itself or inside it (plain path comparison; case-folded on win32). */
function folderHolds(folder: string, child: string): boolean {
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(fold(path.resolve(folder)), fold(path.resolve(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** p with its deepest existing folder replaced by that folder's real path (links resolved), so a removed folder still compares. */
function realOrNearest(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  for (let dir = abs; ; ) {
    try {
      return path.join(fs.realpathSync.native(dir), ...rest.reverse());
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      rest.push(path.basename(dir));
      dir = parent;
    }
  }
}

/**
 * For a limited audit: whether a transcript row of a session the ledger never recorded could belong to the scope, so
 * that leaving it out is worth saying (coverage.unplaced_requests). The scope's places are the git common dirs
 * (gitCommonDirFor, realpath) of `repo` and of every folder the scope's sessions (and the mission row) name, and those
 * folders themselves, plus for each common dir its main checkout and the managed `<parent>/<name>.worktrees` folder
 * (lanes). A row with no folder may belong (it cannot be placed anywhere). A row whose folder resolves to a common dir
 * belongs only when that dir is one of the scope's. A row whose folder resolves to none (a removed worktree, a folder
 * outside git) belongs only when it lies inside one of the scope's folders. Reads git files only, never runs git.
 * scope: the mission id, or the listed session ids as one JSON array; null (no ledger) uses `repo` alone.
 */
export function unplacedScope(db: Db | null, scope: { mission: string } | { sessions: string } | null, repo?: string): (row: { cwd: string | null; repo_root: string | null }) => boolean {
  const dirs = new Set<string>();
  const folders = new Set<string>();
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const addDir = (dir: string | null): void => {
    if (!dir) return;
    dirs.add(fold(dir));
    if (path.basename(dir) === ".git") {
      const main = path.dirname(dir);
      folders.add(main);
      folders.add(path.join(path.dirname(main), `${path.basename(main)}.worktrees`));
    }
  };
  const addFolder = (folder: unknown): void => {
    if (typeof folder !== "string" || !folder) return;
    folders.add(folder);
    folders.add(realOrNearest(folder));
    try {
      addDir(gitCommonDirFor(folder));
    } catch {
      /* an unreadable .git: the folder itself still counts */
    }
  };
  if (typeof repo === "string" && repo) addDir(repo);
  if (db && scope && hasTable(db, "sessions")) {
    const cols = columnsOf(db, "sessions");
    const pick = ["cwd", "repo_root"].filter((c) => cols.has(c));
    if (pick.length) {
      const rows = "mission" in scope
        ? cols.has("mission_id") ? stmt(db, `SELECT ${pick.join(", ")} FROM sessions WHERE mission_id = ?`).all(scope.mission) : []
        : stmt(db, `SELECT ${pick.join(", ")} FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))`).all(scope.sessions);
      for (const r of rows as Record<string, unknown>[]) for (const c of pick) addFolder(r[c]);
    }
    if ("mission" in scope && hasTable(db, "missions") && columnsOf(db, "missions").has("repo_root")) {
      addFolder((stmt(db, "SELECT repo_root FROM missions WHERE mission_id = ?").get(scope.mission) as { repo_root?: unknown } | undefined)?.repo_root);
    }
  }
  const common = new Map<string, string | null>();
  return (row) => {
    const folder = row.repo_root ?? row.cwd;
    if (!folder) return true;
    let dir = common.get(folder);
    if (dir === undefined) {
      try {
        dir = gitCommonDirFor(folder);
      } catch {
        dir = null;
      }
      common.set(folder, dir);
    }
    if (dir) return dirs.has(fold(dir));
    const real = realOrNearest(folder);
    for (const f of folders) if (folderHolds(f, folder) || folderHolds(f, real)) return true;
    return false;
  };
}

/** Distinct repository folders compared per repository audit, newest first; older ones are not matched. */
export const REPO_ROOTS_MAX = 5_000;

/**
 * The ids of one repository's sessions, sorted: every session whose repository folder (sessions.repo_root) has this git
 * common dir (realpath, workstream.ts gitCommonDirFor: the main checkout and all its worktrees), and every session filed
 * under one of the repository's missions (key `git:<common dir>@<branch>`), so the sessions of a removed worktree still
 * count. Reads git files only and never runs git. `commonDirOf` replaces gitCommonDirFor (tests). Empty when the ledger
 * has no sessions table.
 */
export function repoSessionIds(db: Db, commonDir: string, opts: { commonDirOf?: (folder: string) => string | null; platform?: NodeJS.Platform } = {}): string[] {
  if (typeof commonDir !== "string" || !commonDir || !hasTable(db, "sessions")) return [];
  const cols = columnsOf(db, "sessions");
  if (!cols.has("repo_root")) return [];
  const platform = opts.platform ?? process.platform;
  const of = opts.commonDirOf ?? ((folder: string) => gitCommonDirFor(folder));
  const want = platform === "win32" ? commonDir.toLowerCase() : commonDir;
  const same = (d: string | null): boolean => d !== null && (platform === "win32" ? d.toLowerCase() : d) === want;
  const order = cols.has("last_active_at") ? "MAX(last_active_at) DESC, repo_root" : "repo_root";
  const roots = (stmt(db, `SELECT repo_root FROM sessions WHERE repo_root IS NOT NULL GROUP BY repo_root ORDER BY ${order} LIMIT ${REPO_ROOTS_MAX}`).all() as { repo_root: string }[])
    .map((r) => r.repo_root)
    .filter((root) => {
      try {
        return same(of(root));
      } catch {
        return false;
      }
    });
  const missions: string[] = [];
  if (cols.has("mission_id") && cols.has("git_branch")) {
    for (const r of stmt(db, "SELECT DISTINCT git_branch FROM sessions WHERE mission_id IS NOT NULL").all() as { git_branch: string | null }[]) {
      missions.push(repoMissionKey(commonDir, "", r.git_branch, platform).mission_id);
    }
  }
  const sql = `SELECT session_id FROM sessions WHERE repo_root IN (SELECT value FROM json_each(?))${missions.length ? " OR mission_id IN (SELECT value FROM json_each(?))" : ""} ORDER BY session_id`;
  const args = missions.length ? [JSON.stringify(roots), JSON.stringify(missions)] : [JSON.stringify(roots)];
  return (stmt(db, sql).all(...args) as { session_id: string }[]).map((r) => r.session_id);
}

// ---- fit for MCP -----------------------------------------------------------------------------------------------------

type Fitted = AuditReport & { trimmed_to_fit?: string[] };

/**
 * The report cut to at most maxBytes of JSON for a model: the longest lists (models, leaks, focus, shipped, cache
 * findings, temp burn, notes, actions) keep their first entries, which are the largest or most severe. A report that
 * already fits is returned as is. trimmed_to_fit says what was cut ("models: kept 12 of 200").
 */
export function fitAudit(r: AuditReport, maxBytes = AUDIT_MCP_MAX_BYTES): Fitted {
  const size = (x: unknown): number => Buffer.byteLength(JSON.stringify(x));
  if (size(r) <= maxBytes) return r;
  const out = structuredClone(r) as Fitted;
  const lists: { name: string; get: () => unknown[] | undefined; set: (v: unknown[]) => void }[] = [
    { name: "models", get: () => out.models, set: (v) => (out.models = v as ModelRow[]) },
    { name: "leaks", get: () => out.leaks, set: (v) => (out.leaks = v as Leak[]) },
    { name: "focus", get: () => out.focus, set: (v) => (out.focus = v as FocusRow[]) },
    { name: "shipped", get: () => out.shipped, set: (v) => (out.shipped = v as RepoOutcome[]) },
    { name: "resources.caches.findings", get: () => out.resources?.caches?.findings, set: (v) => out.resources?.caches && (out.resources.caches.findings = v as CacheScan["findings"]) },
    { name: "resources.temp_burn", get: () => out.resources?.temp_burn, set: (v) => out.resources && (out.resources.temp_burn = v as ResourcesSnapshot["temp_burn"]) },
    { name: "coverage.notes", get: () => out.coverage.notes, set: (v) => (out.coverage.notes = v as string[]) },
    { name: "coverage.harnesses", get: () => out.coverage.harnesses, set: (v) => (out.coverage.harnesses = v as string[]) },
    { name: "actions", get: () => out.actions, set: (v) => (out.actions = v as AuditReport["actions"]) },
  ];
  const original = new Map(lists.map((l) => [l.name, l.get()?.length ?? 0]));
  const record = (): void => {
    out.trimmed_to_fit = lists
      .filter((l) => (l.get()?.length ?? 0) < (original.get(l.name) ?? 0))
      .map((l) => `${l.name}: kept ${l.get()?.length ?? 0} of ${original.get(l.name)}`);
  };
  out.trimmed_to_fit = ["models: kept 0 of 0"]; // reserve room for the note while cutting
  while (size(out) > maxBytes) {
    let best: (typeof lists)[number] | null = null;
    let bestBytes = 0;
    for (const l of lists) {
      const v = l.get();
      if (!v?.length) continue;
      const b = size(v);
      if (b > bestBytes) {
        best = l;
        bestBytes = b;
      }
    }
    if (!best) break;
    const v = best.get()!;
    best.set(v.slice(0, Math.floor(v.length / 2)));
    record();
  }
  record();
  if (!out.trimmed_to_fit?.length) out.trimmed_to_fit = ["nothing could be cut"];
  return out;
}
