import { stmt } from "../db/open.ts";
// Deterministic span compactor (zero model calls). Consecutive exec events of one session fold into a work span until a
// boundary: a gap over 5 minutes, a branch or steering change, a read-to-write phase shift, a passing test after
// failures, or 40 events. Each span carries counters, a template summary, a waste flag, and the spend attributed to it.
import crypto from "node:crypto";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { DAY, HOUR, MIN } from "../time.ts";
import { expireActions } from "./actions.ts";
import { isPollingCommand } from "./commands.ts";
import { pruneFailovers } from "./failover.ts";
import { DEFERRED_DISPATCH_TTL_MS, SCOPE_MODE_RETENTION_MS, THRASH_NUDGE } from "./mc-thresholds.ts";
import { expireNotifications } from "./notify.ts";
import { pruneTokens } from "../remote/tokens.ts";

/**
 * Newest first for confirmations, as confirm.ts NEWEST_DECISION_ORDER orders them (kept equal there by a test; copied
 * so this module does not load the proof chain): the decision time inside the signed payload, then the plain columns.
 */
export const NEWEST_DECISION_ORDER =
  "CASE WHEN json_valid(decision_payload) THEN json_extract(decision_payload, '$.decided_at') END DESC, bound_at DESC, created_at DESC, confirmation_id DESC";

export const SPAN_GAP_MS = 5 * MIN;
export const SPAN_MAX_EVENTS = 40;
const FILES_EDITED_CAP = 50;

export type SpanKind = "exploration" | "editing" | "edit_test_loop" | "shell_task" | "mcp_task" | "spin_loop";
export type SpanStatus = "active" | "done" | "failing" | "stalled";
export type Basis = "metered" | "estimated" | "unpriced";

export interface SpanStats {
  reads: number;
  searches: number;
  edits: number;
  shells: number;
  shell_failed: number;
  tests: number;
  tests_failed: number;
  tests_passed: number;
  /** When the newest finished test run of this span ended, and whether it failed. Absent in spans recorded before 0.6.0. */
  last_test_at?: number;
  last_test_failed?: boolean;
  mcp: number;
  mcp_failed: number;
  git: number;
  spawns: number;
  denied: number;
  last_shell_failed: boolean;
  last_failed_prefix: string | null;
  unpriced_requests: number;
  /** Distinct edited files beyond the 50 kept in files_edited_json. */
  files_overflow: number;
  /** Shell commands that only wait (sleep, wait, a loop around sleep): isPollingCommand. */
  polls: number;
  /**
   * Most successful edits one file got with no passing check between them, as counted at an edit in this span. The count
   * runs on across the session's spans (edits_since_pass), so a run that crosses a span boundary is one run here, as the
   * audit's raw path counts it.
   */
  max_file_edits: number;
  /** The file that reached max_file_edits, once that is at least THRASH_NUDGE; null below it. */
  thrashed_file: string | null;
  /**
   * Successful edits per file since the session's last passing check (at most 50 files). Kept in stats_json on the open
   * span, and on the session's newest closed span until its next span opens and takes it over (createSpan); so at most
   * one span per session holds it, and a run of edits continues across a gap, the 40-event limit or any other boundary.
   */
  edits_since_pass?: Record<string, number>;
}

export interface SpanState {
  span_id: string;
  session_id: string;
  harness: string;
  workstream_id: string;
  repo_root: string | null;
  git_branch: string | null;
  steering_snapshot_id: string | null;
  started_at: number;
  ended_at: number;
  kind: SpanKind;
  status: SpanStatus;
  event_count: number;
  files_edited: string[];
  is_waste: number;
  waste_reason: string | null;
  stats: SpanStats;
}

/** The subset of a normalized exec event the compactor reads. */
export interface CompactorEvent {
  ts: number;
  session_id: string;
  harness: string;
  workstream_id: string;
  repo_root: string | null;
  git_branch: string | null;
  steering_snapshot_id: string | null;
  kind: string;
  target: string | null;
  status: string;
  cmd_prefix: string | null;
  is_test: boolean;
  /** A test, build, lint or type check that passed: it ends every file's run of edits. */
  ends_edits: boolean;
}

const emptyStats = (): SpanStats => ({
  reads: 0, searches: 0, edits: 0, shells: 0, shell_failed: 0, tests: 0, tests_failed: 0, tests_passed: 0,
  mcp: 0, mcp_failed: 0, git: 0, spawns: 0, denied: 0, last_shell_failed: false, last_failed_prefix: null, unpriced_requests: 0, files_overflow: 0,
  polls: 0, max_file_edits: 0, thrashed_file: null,
});

/** Files tracked in edits_since_pass; past this the file with the fewest edits is forgotten. */
const EDITS_SINCE_PASS_CAP = 50;

interface SpanRow {
  span_id: string; session_id: string; harness: string; workstream_id: string; repo_root: string | null; git_branch: string | null;
  steering_snapshot_id: string | null; started_at: number; ended_at: number; kind: SpanKind; status: SpanStatus; event_count: number;
  files_edited_json: string; stats_json: string; is_waste: number; waste_reason: string | null;
}

function fromRow(r: SpanRow): SpanState {
  return {
    span_id: r.span_id, session_id: r.session_id, harness: r.harness, workstream_id: r.workstream_id, repo_root: r.repo_root,
    git_branch: r.git_branch, steering_snapshot_id: r.steering_snapshot_id, started_at: r.started_at, ended_at: r.ended_at,
    kind: r.kind, status: r.status, event_count: r.event_count, files_edited: JSON.parse(r.files_edited_json) as string[],
    is_waste: r.is_waste, waste_reason: r.waste_reason, stats: { ...emptyStats(), ...(JSON.parse(r.stats_json) as Partial<SpanStats>) },
  };
}

export function classify(s: SpanState): SpanKind {
  const st = s.stats;
  if (s.is_waste) return "spin_loop";
  if (st.edits > 0 && st.tests > 0) return "edit_test_loop";
  if (st.edits > 0) return "editing";
  const explore = st.reads + st.searches;
  if (st.mcp > 0 && st.mcp >= st.shells && st.mcp >= explore) return "mcp_task";
  if (st.shells > 0 && st.shells > explore) return "shell_task";
  return "exploration";
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;

/** Deterministic template summary. Never model prose. */
export function summarize(s: SpanState): string {
  const st = s.stats;
  const parts: string[] = [];
  const nFiles = s.files_edited.length + st.files_overflow;
  if (nFiles) {
    const names = s.files_edited.slice(0, 3).map((f) => path.basename(f));
    const more = nFiles - names.length;
    parts.push(`edited ${plural(nFiles, "file")} (${names.join(", ")}${more > 0 ? ` +${more}` : ""})`);
  }
  if (st.reads) parts.push(`read ${plural(st.reads, "file")}`);
  if (st.searches) parts.push(plural(st.searches, "search", "searches"));
  if (st.shells) parts.push(`ran ${plural(st.shells, "command")}${st.shell_failed ? ` (${st.shell_failed} failed)` : ""}`);
  const open = st.tests - st.tests_passed - st.tests_failed;
  if (st.tests) parts.push(`${plural(st.tests, "test run")} (${st.tests_passed} passed, ${st.tests_failed} failed${open > 0 ? `, ${open} with no result` : ""})`);
  if (st.mcp) parts.push(`${plural(st.mcp, "MCP call")}${st.mcp_failed ? ` (${st.mcp_failed} failed)` : ""}`);
  if (st.git) parts.push(plural(st.git, "git op"));
  if (st.spawns) parts.push(plural(st.spawns, "subagent"));
  if (st.denied) parts.push(`${st.denied} denied`);
  let out = `${s.kind}: ${parts.length ? parts.join("; ") : `${plural(s.event_count, "event")}`} over ${fmtDuration(s.ended_at - s.started_at)}`;
  if (s.status === "failing" && st.last_failed_prefix) out += `; last failure: ${st.last_failed_prefix}`;
  if (s.is_waste && s.waste_reason) out += `; waste: ${s.waste_reason}`;
  return out;
}

function persist(db: Db, s: SpanState, isOpen: boolean, closeReason: string | null): void {
  s.kind = classify(s);
  s.status = isOpen ? (s.stats.last_shell_failed ? "failing" : s.status === "stalled" ? "stalled" : "active") : s.stats.last_shell_failed ? "failing" : "done";
  // A closed span keeps its per-file edit counts only when it has some: the session's next span takes them over.
  if (!isOpen && s.stats.edits_since_pass && !Object.keys(s.stats.edits_since_pass).length) delete s.stats.edits_since_pass;
  const st = s.stats;
  const maxEdits = st.max_file_edits ?? 0;
  stmt(db,
    `UPDATE exec_spans SET git_branch = ?, steering_snapshot_id = ?, ended_at = ?, duration_s = ?, kind = ?, status = ?, is_open = ?, close_reason = ?, event_count = ?,
       files_edited_json = ?, files_read_count = ?, commands_run = ?, commands_failed = ?, stats_json = ?, summary = ?,
       is_waste = ?, waste_reason = ?, poll_count = ?, max_file_edits = ?, thrashed_file = ?
     WHERE span_id = ?`,
  ).run(
    s.git_branch, s.steering_snapshot_id, s.ended_at, Math.round((s.ended_at - s.started_at) / 1000), s.kind, s.status, isOpen ? 1 : 0, closeReason, s.event_count,
    JSON.stringify(s.files_edited), st.reads, st.shells, st.shell_failed, JSON.stringify(st), summarize(s),
    s.is_waste, s.waste_reason, st.polls ?? 0, maxEdits, maxEdits >= THRASH_NUDGE ? (st.thrashed_file ?? null) : null, s.span_id,
  );
}

// A backfill can place thousands of closed spans after the open span's
// start. Look up the open row directly rather than scanning those timestamps.
const OPEN_SPAN = `FROM exec_spans INDEXED BY spans_session_open
  WHERE session_id = ? AND is_open = 1 ORDER BY started_at DESC, rowid DESC LIMIT 1`;

/** The session clock includes activity that does not create tool spans. */
export function hasLaterSpan(db: Db, session_id: string, ts: number): boolean {
  const row = stmt(db, `SELECT COALESCE(
    (SELECT ended_at ${OPEN_SPAN}),
    (SELECT ended_at FROM exec_spans WHERE session_id = ? AND close_reason IS NOT 'historical'
       ORDER BY started_at DESC, rowid DESC LIMIT 1)
  ) AS ended_at`).get(session_id, session_id) as { ended_at: number | null };
  return row.ended_at !== null && row.ended_at > ts;
}

export function openSpanFor(db: Db, session_id: string): SpanState | null {
  const r = stmt(db, `SELECT * ${OPEN_SPAN}`).get(session_id) as SpanRow | undefined;
  return r ? fromRow(r) : null;
}

export function closeSpan(db: Db, s: SpanState, reason: string): void {
  persist(db, s, false, reason);
}

/**
 * Take the per-file edit counts (edits_since_pass) off the session's newest closed span, for the span about to open: a
 * run of edits with no passing check goes on across span boundaries, as the audit's raw path counts it. The closed span's
 * stats_json is written back without them, so only one span per session ever holds them.
 */
function takeEditCarry(db: Db, session_id: string): Record<string, number> | undefined {
  const r = stmt(db, "SELECT span_id, stats_json FROM exec_spans WHERE session_id = ? AND is_open = 0 AND close_reason IS NOT 'historical' ORDER BY started_at DESC, rowid DESC LIMIT 1").get(session_id) as
    | { span_id: string; stats_json: string }
    | undefined;
  if (!r) return undefined;
  let stats: Partial<SpanStats>;
  try {
    stats = JSON.parse(r.stats_json) as Partial<SpanStats>;
  } catch {
    return undefined;
  }
  const carry = stats.edits_since_pass;
  if (!carry || typeof carry !== "object" || Array.isArray(carry)) return undefined;
  delete stats.edits_since_pass;
  stmt(db, "UPDATE exec_spans SET stats_json = ? WHERE span_id = ?").run(JSON.stringify(stats), r.span_id);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(carry)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return Object.keys(out).length ? out : undefined;
}

/** carry: the counts of the span just closed for this event (null: it had none); undefined: read the newest closed span. */
function createSpan(db: Db, ev: CompactorEvent, carry?: Record<string, number> | null): SpanState {
  const stats = emptyStats();
  const counts = carry === undefined ? takeEditCarry(db, ev.session_id) : (carry ?? undefined);
  if (counts) stats.edits_since_pass = counts;
  const s: SpanState = {
    span_id: `sp_${crypto.randomBytes(8).toString("hex")}`,
    session_id: ev.session_id, harness: ev.harness, workstream_id: ev.workstream_id, repo_root: ev.repo_root, git_branch: ev.git_branch,
    steering_snapshot_id: ev.steering_snapshot_id, started_at: ev.ts, ended_at: ev.ts, kind: "exploration", status: "active",
    event_count: 0, files_edited: [], is_waste: 0, waste_reason: null, stats,
  };
  stmt(db,
    `INSERT INTO exec_spans (span_id, session_id, harness, workstream_id, repo_root, git_branch, steering_snapshot_id, started_at, ended_at, kind, status, is_open)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,1)`,
  ).run(s.span_id, s.session_id, s.harness, s.workstream_id, s.repo_root, s.git_branch, s.steering_snapshot_id, s.started_at, s.ended_at, s.kind, s.status);
  return s;
}

/** Why the open span must close before this event joins, or null if it continues. */
export function boundaryBefore(s: SpanState, ev: CompactorEvent): string | null {
  if (ev.ts - s.ended_at > SPAN_GAP_MS) return "gap";
  if (s.event_count >= SPAN_MAX_EVENTS) return "max_events";
  if ((s.repo_root ?? null) !== (ev.repo_root ?? null)) return "repo_change";
  if (s.git_branch && ev.git_branch && s.git_branch !== ev.git_branch) return "branch_change";
  if (s.steering_snapshot_id && ev.steering_snapshot_id && s.steering_snapshot_id !== ev.steering_snapshot_id) return "steering_change";
  if (ev.kind === "file_edit" && s.stats.edits === 0 && s.stats.reads + s.stats.searches > 0) return "read_to_write";
  return null;
}

const TERMINAL = new Set(["ok", "error", "denied", "unconfirmed"]);

function accumulate(s: SpanState, ev: CompactorEvent): string | null {
  s.event_count++;
  s.ended_at = Math.max(s.ended_at, ev.ts);
  if (!s.git_branch && ev.git_branch) s.git_branch = ev.git_branch;
  if (!s.steering_snapshot_id && ev.steering_snapshot_id) s.steering_snapshot_id = ev.steering_snapshot_id;
  if (!TERMINAL.has(ev.status)) return null;
  const st = s.stats;
  if (ev.status === "denied") {
    st.denied++;
    return null;
  }
  const failed = ev.status === "error";
  switch (ev.kind) {
    case "file_read":
      st.reads++;
      break;
    case "search":
      st.searches++;
      break;
    case "file_edit":
      if (failed) break;
      st.edits++;
      if (ev.target && !s.files_edited.includes(ev.target)) {
        if (s.files_edited.length < FILES_EDITED_CAP) s.files_edited.push(ev.target);
        else st.files_overflow++;
      }
      if (ev.target) countEditSincePass(st, ev.target);
      break;
    case "shell":
    case "git": {
      if (ev.kind === "git") st.git++;
      // The stored command text (target, cut at 1 KB) shows a loop around sleep; cmd_prefix alone ("while true") does not.
      if (ev.kind === "shell" && isPollingCommand(ev.target ?? ev.cmd_prefix)) st.polls++;
      st.shells++;
      if (failed) {
        st.shell_failed++;
        st.last_failed_prefix = ev.cmd_prefix;
      }
      st.last_shell_failed = failed;
      if (ev.ends_edits) delete st.edits_since_pass;
      if (ev.is_test) {
        st.tests++;
        if ((failed || ev.status === "ok") && ev.ts >= (st.last_test_at ?? 0)) {
          st.last_test_at = ev.ts;
          st.last_test_failed = failed;
        }
        if (failed) st.tests_failed++;
        else if (ev.status === "ok") {
          st.tests_passed++;
          if (st.tests_failed > 0) return "tests_passed_after_failures";
        }
      }
      break;
    }
    case "mcp":
      st.mcp++;
      if (failed) st.mcp_failed++;
      break;
    case "subagent_spawn":
      st.spawns++;
      break;
  }
  return null;
}

/** One more successful edit of file since the last passing check; raises max_file_edits and names the thrashed file. */
function countEditSincePass(st: SpanStats, file: string): void {
  const counts = (st.edits_since_pass ??= {});
  // Own-property reads and defineProperty writes: a file named "__proto__" must count like any other.
  const get = (k: string): number => (Object.hasOwn(counts, k) ? Number(counts[k]) || 0 : 0);
  if (!Object.hasOwn(counts, file)) {
    const keys = Object.keys(counts);
    if (keys.length >= EDITS_SINCE_PASS_CAP) {
      // Forget the file with the fewest edits (the earliest one on a tie): a thrashing file is never the quiet one.
      let drop = keys[0];
      for (const k of keys) if (get(k) < get(drop)) drop = k;
      delete counts[drop];
    }
  }
  const n = get(file) + 1;
  Object.defineProperty(counts, file, { value: n, enumerable: true, writable: true, configurable: true });
  if (n > st.max_file_edits) {
    st.max_file_edits = n;
    if (n >= THRASH_NUDGE) st.thrashed_file = file;
  }
}

/**
 * Fold one event into its session's open span (opening or rotating spans at boundaries) and return the span id the
 * event belongs to.
 */
export function compactEvent(db: Db, ev: CompactorEvent, historical = false): string {
  // Late edits and test results cannot be replayed into the current counters
  // in arrival order. Record their own closed span without taking live carry.
  if (historical) {
    const past = createSpan(db, ev, null);
    accumulate(past, ev);
    delete past.stats.edits_since_pass;
    closeSpan(db, past, "historical");
    return past.span_id;
  }
  let s = openSpanFor(db, ev.session_id);
  // The per-file edit counts of a span closed here go straight to the span that replaces it (no write and read back).
  let carry: Record<string, number> | null | undefined;
  if (s) {
    const why = boundaryBefore(s, ev);
    if (why) {
      carry = s.stats.edits_since_pass && Object.keys(s.stats.edits_since_pass).length ? s.stats.edits_since_pass : null;
      delete s.stats.edits_since_pass;
      closeSpan(db, s, why);
      s = null;
    }
  }
  s ??= createSpan(db, ev, carry);
  const after = accumulate(s, ev);
  persist(db, s, !after, after);
  return s.span_id;
}

/** Flag a session's open span as waste (spin loop). The first reason wins. */
export function markWaste(db: Db, session_id: string, reason: string): string | null {
  const s = openSpanFor(db, session_id);
  if (!s) return null;
  if (!s.is_waste) {
    s.is_waste = 1;
    s.waste_reason = reason;
    persist(db, s, true, null);
  }
  return s.span_id;
}

/** The loop of a span is over: its spend is no waste, and its kind and summary say what the work was. */
export function clearWaste(db: Db, span_id: string): void {
  const r = stmt(db, "SELECT * FROM exec_spans WHERE span_id = ?").get(span_id) as (SpanRow & { is_open: number; close_reason: string | null }) | undefined;
  if (r?.is_waste) persist(db, { ...fromRow(r), is_waste: 0, waste_reason: null }, r.is_open === 1, r.close_reason);
}

function weaker(a: Basis | null, b: Basis): Basis {
  const rank: Record<Basis, number> = { metered: 0, estimated: 1, unpriced: 2 };
  return a == null || rank[b] > rank[a] ? b : a;
}

/**
 * Attach a priced request to the span that was running when it happened (the latest span of the session that started
 * at or before ts). A detached event covers its own timestamp only. Span pricing_basis is the weakest basis among its requests; with any unpriced request the span's
 * cost_micros is a lower bound and stats.unpriced_requests says how many are missing.
 */
export function attributeSpendToSpan(db: Db, session_id: string, ts: number, cost: number | null, basis: Basis): string | null {
  const r = stmt(db, "SELECT span_id, workstream_id, cost_micros, pricing_basis, stats_json FROM exec_spans WHERE session_id = ? AND started_at <= ? AND (close_reason IS NOT 'historical' OR started_at = ?) ORDER BY started_at DESC, rowid DESC LIMIT 1")
    .get(session_id, ts, ts) as { span_id: string; workstream_id: string; cost_micros: number | null; pricing_basis: Basis | null; stats_json: string } | undefined;
  if (!r) return null;
  const stats = { ...emptyStats(), ...(JSON.parse(r.stats_json) as Partial<SpanStats>) };
  if (basis === "unpriced") stats.unpriced_requests++;
  const total = (r.cost_micros ?? 0) + (cost ?? 0);
  const spike = spanSpike(db, r.workstream_id, r.span_id, total);
  stmt(db, "UPDATE exec_spans SET cost_micros = ?, pricing_basis = ?, stats_json = ?, spike_ratio = ?, spike_median_micros = ? WHERE span_id = ?").run(
    total, weaker(r.pricing_basis, basis), JSON.stringify(stats), spike?.ratio ?? null, spike?.median ?? null, r.span_id,
  );
  return r.span_id;
}

export const SPIKE_MULTIPLE = 3;
export const SPIKE_BASELINE_SPANS = 50;
const SPIKE_MIN_BASELINE = 5;

/** Compare a span's cost to the median of its workstream's last 50 other priced spans (needs at least 5). */
export function spanSpike(db: Db, workstream_id: string, span_id: string, cost: number): { ratio: number; median: number } | null {
  if (cost <= 0) return null;
  const rows = stmt(db, `SELECT cost_micros FROM exec_spans WHERE workstream_id = ? AND span_id <> ? AND cost_micros > 0 ORDER BY ended_at DESC LIMIT ${SPIKE_BASELINE_SPANS}`)
    .all(workstream_id, span_id) as { cost_micros: number }[];
  if (rows.length < SPIKE_MIN_BASELINE) return null;
  const xs = rows.map((x) => x.cost_micros).sort((a, b) => a - b);
  const m = xs.length >> 1;
  const median = xs.length % 2 ? xs[m] : Math.round((xs[m - 1] + xs[m]) / 2);
  return median > 0 && cost > SPIKE_MULTIPLE * median ? { ratio: Math.round((cost / median) * 10) / 10, median } : null;
}

/** Periodic maintenance: close idle spans, mark stalls, idle quiet sessions, expire mail. */
export function sweep(db: Db, now = Date.now()): { closed: number; stalled: number; idled: number; expired: number } {
  let closed = 0;
  const idle = stmt(db, "SELECT * FROM exec_spans WHERE is_open = 1 AND ended_at < ?").all(now - SPAN_GAP_MS) as unknown as SpanRow[];
  for (const r of idle) {
    // A span with a call still in flight is stalled, not finished.
    const inflight = stmt(db, "SELECT 1 FROM open_calls WHERE session_id = ? LIMIT 1").get(r.session_id);
    if (inflight) continue;
    closeSpan(db, fromRow(r), "idle");
    closed++;
  }
  const stalled = Number(
    stmt(db,
        `UPDATE exec_spans SET status = 'stalled' WHERE is_open = 1 AND status <> 'stalled'
         AND session_id IN (SELECT session_id FROM open_calls WHERE ts < ?)`,
      )
      .run(now - 10 * MIN).changes,
  );
  const idled = Number(stmt(db, "UPDATE sessions SET status = 'idle', idle_since = COALESCE(idle_since, ?) WHERE status = 'active' AND last_active_at < ?").run(now, now - 30 * MIN).changes);
  const expired = Number(
    stmt(db, "UPDATE mailbox_messages SET status = 'expired' WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?").run(now).changes,
  );
  pruneStale(db, now);
  pruneMissionControl(db, now);
  return { closed, stalled, idled, expired };
}

/**
 * Housekeeping that keeps attention items honest and small tables small:
 * - open tool calls that can no longer be in flight (the session ended; it went idle over 2 hours after the call; it
 *   moved on more than 5 minutes past a call over 2 hours old; or the call is over a day old) stop feeding stalls;
 * - per-tab brief watermarks unused for 7 days are dropped (the CLI and default keys stay);
 * - MCP client sessions unseen for 7 days are dropped (a client that comes back gets 404 and initializes again).
 */
export function pruneStale(db: Db, now = Date.now()): { open_calls: number; watermarks: number; mcp_clients: number } {
  const open_calls = Number(
    stmt(
      db,
      `DELETE FROM open_calls WHERE ts < ? OR session_id IN (SELECT session_id FROM sessions WHERE status = 'ended') OR EXISTS (
         SELECT 1 FROM sessions s WHERE s.session_id = open_calls.session_id AND open_calls.ts < ? AND (s.status = 'idle' OR s.last_active_at > open_calls.ts + ?))`,
    ).run(now - DAY, now - 2 * HOUR, 5 * MIN).changes,
  );
  const watermarks = Number(
    stmt(db, "DELETE FROM brief_watermarks WHERE last_brief_at < ? AND viewer_key NOT IN ('align-cli', 'default') AND viewer_key NOT LIKE 'align-cli|%' AND viewer_key NOT LIKE 'default|%'").run(now - 7 * DAY).changes,
  );
  const mcp_clients = Number(stmt(db, "DELETE FROM mcp_clients WHERE last_seen_at < ?").run(now - 7 * DAY).changes);
  return { open_calls, watermarks, mcp_clients };
}

/** Resources snapshots kept (24 hours at one per 15 minutes). */
export const RESOURCES_SNAPSHOTS_KEPT = 96;

/**
 * Housekeeping for the Mission Control tables, one DELETE per rule; returns what each rule removed (and, for
 * external_actions_expired and notifications_expired, how many rows it marked expired or failed). Kept apart from pruneStale so that function's
 * return shape stays as callers read it.
 * - audit_snapshots: 'resources' keeps the newest 96; 'day:*' rows go after 400 days; any other window after 30 days;
 * - scope_modes: rows that ended (inactive, ended, or past their own end time) more than 90 days ago;
 * - notifications: sent, suppressed or failed, created more than 30 days ago. PR 5: first, rows still queued 7 days after
 *   they were queued (NOTIFY_QUEUE_MAX_MS: a high row held by a call left on, a channel nothing drains) can never be
 *   delivered: notify.ts expireNotifications, the table's only writer (D13), marks them failed
 *   (`notifications_expired`, rows changed), so they are deleted with the other failed rows at 30 days;
 * - watches: finished (triggered, failed, cancelled, expired) with no activity for 30 days;
 * - human_confirmations: older than 30 days and named by no proof column (missions.mission_pass_proof_id,
 *   missions.verify_cmd_proof_id, scope_modes.proof_id, scope_modes.ended_proof_id,
 *   permanent_boundaries.removed_proof_id, external_actions.approval_proof_id). The mission-mode switch file names its
 *   proof from outside the ledger, so the newest cli_override confirmation bound to `mission_enable:` is kept too
 *   (NEWEST_DECISION_ORDER, as the readers pick it: the one the switch names; an older, superseded enable proof is
 *   pruned like any other). The Slack settings file names its setup proof from outside the ledger in the same way
 *   (remote/config.ts proof_id), and align-d stops using Slack when that proof is gone, so the newest cli_override
 *   confirmation bound to `remote_setup:` is kept as well. A mission's automatic failover switch is verified on read
 *   through its binding (engine/failover.ts autoFailoverConfirmed), so confirmations bound to
 *   `failover_auto_on:<mission id>` are kept while that mission's switch is on (`--auto off` revokes them).
 * - dispatches (PR 2): finished ones whose last change is more than 30 days old: delivered, linked, spawn_failed, and
 *   spawn_deferred (past DEFERRED_DISPATCH_TTL_MS by then); also queued ones whose mailbox message is no longer
 *   pending (it expired or was cancelled: a message lives at most 7 days, so such a dispatch can never be delivered).
 *   PR 4: spawning and spawned rows unchanged for 30 days are finished too. Their worker stopped counting as running
 *   after SPAWN_LIVE_MAX_MS (24 hours, engine/dispatch.ts), the exit of one that ran was recorded (spawn_pid cleared,
 *   an unlinked one moved to spawn_failed) by the process that started it, and one left 'spawning' never started.
 * - external_actions (PR 4): actions.ts expireActions, the only writer of that table (D13): rows older than 180 days
 *   are deleted (`external_actions`), and holds past PENDING_TTL_MS and unused approvals past APPROVED_TTL_MS become
 *   'expired' (`external_actions_expired`, rows changed, not removed). It runs before the human_confirmations rule, so
 *   a proof named only by a ledger row deleted here can go in the same sweep. blocked, denied and settled rows are
 *   never changed, only deleted at 180 days.
 * - remote_tokens (PR 5): remote/tokens.ts pruneTokens, the only writer of that table (D13): rows whose token expired
 *   more than 1 day ago. A token lives 5 minutes (REMOTE_TOKEN_TTL_MS), so a used or retired one has expired by then
 *   too, and no row of a token that could still be accepted is ever deleted. One day covers the life of anything a
 *   card asks about (a held send waits 24 hours). A button pressed on a card older than that finds no row and is
 *   answered as a button that is no longer valid; nothing is decided.
 * - failovers (PR 5): engine/failover.ts pruneFailovers, the only writer of that table (D13): rows whose last change
 *   (created or decided) is more than 90 days old.
 */
export function pruneMissionControl(db: Db, now = Date.now()): {
  audit_snapshots: number; scope_modes: number; notifications: number; watches: number; human_confirmations: number; dispatches: number;
  external_actions: number; external_actions_expired: number; notifications_expired: number; remote_tokens: number; failovers: number;
} {
  const changes = (sql: string, ...args: (number | string)[]): number => Number(stmt(db, sql).run(...args).changes);
  // 'day:' <= key < 'day;' is the index-friendly form of LIKE 'day:%' (';' sorts right after ':').
  const audit_snapshots =
    changes(
      `DELETE FROM audit_snapshots WHERE window_key = 'resources' AND snapshot_id NOT IN (
         SELECT snapshot_id FROM audit_snapshots WHERE window_key = 'resources' ORDER BY created_at DESC, snapshot_id DESC LIMIT ?)`,
      RESOURCES_SNAPSHOTS_KEPT,
    ) +
    changes("DELETE FROM audit_snapshots WHERE window_key >= 'day:' AND window_key < 'day;' AND created_at < ?", now - 400 * DAY) +
    changes(
      "DELETE FROM audit_snapshots WHERE window_key <> 'resources' AND NOT (window_key >= 'day:' AND window_key < 'day;') AND created_at < ?",
      now - 30 * DAY,
    );
  const scopeCut = now - SCOPE_MODE_RETENTION_MS;
  const scope_modes = changes(
    `DELETE FROM scope_modes WHERE ((active = 0 OR ended_at IS NOT NULL) AND COALESCE(ended_at, expires_at, created_at) < ?)
       OR (active = 1 AND ended_at IS NULL AND expires_at IS NOT NULL AND expires_at < ?)`,
    scopeCut, scopeCut,
  );
  const notifications_expired = expireNotifications(db, now);
  const notifications = changes("DELETE FROM notifications WHERE status IN ('sent','suppressed','failed') AND created_at < ?", now - 30 * DAY);
  const watches = changes(
    `DELETE FROM watches WHERE status IN ('triggered','failed','cancelled','expired')
       AND MAX(created_at, COALESCE(triggered_at, 0), COALESCE(last_checked_at, 0), CASE WHEN status = 'expired' THEN expires_at ELSE 0 END) < ?`,
    now - 30 * DAY,
  );
  const actions = expireActions(db, now);
  const human_confirmations = changes(
    `DELETE FROM human_confirmations WHERE MAX(created_at, COALESCE(bound_at, 0)) < ? AND confirmation_id NOT IN (
       SELECT mission_pass_proof_id FROM missions WHERE mission_pass_proof_id IS NOT NULL
       UNION SELECT verify_cmd_proof_id FROM missions WHERE verify_cmd_proof_id IS NOT NULL
       UNION SELECT proof_id FROM scope_modes WHERE proof_id IS NOT NULL
       UNION SELECT ended_proof_id FROM scope_modes WHERE ended_proof_id IS NOT NULL
       UNION SELECT removed_proof_id FROM permanent_boundaries WHERE removed_proof_id IS NOT NULL
       UNION SELECT approval_proof_id FROM external_actions WHERE approval_proof_id IS NOT NULL
       UNION SELECT confirmation_id FROM (
         SELECT confirmation_id FROM human_confirmations WHERE kind = 'cli_override' AND substr(bound_to, 1, 15) = 'mission_enable:'
         ORDER BY ${NEWEST_DECISION_ORDER} LIMIT 1)
       UNION SELECT confirmation_id FROM (
         SELECT confirmation_id FROM human_confirmations WHERE kind = 'cli_override' AND substr(bound_to, 1, 13) = 'remote_setup:'
         ORDER BY ${NEWEST_DECISION_ORDER} LIMIT 1)
       UNION SELECT h.confirmation_id FROM human_confirmations h JOIN missions m ON h.bound_to = 'failover_auto_on:' || m.mission_id
         WHERE h.kind = 'cli_override' AND m.auto_failover = 1)`,
    now - 30 * DAY,
  );
  const dispatchCut = now - 30 * DAY;
  const dispatches = changes(
    `DELETE FROM dispatches WHERE MAX(created_at, updated_at) < ? AND (
       state IN ('delivered','linked','spawn_failed','spawning','spawned')
       OR (state = 'spawn_deferred' AND created_at < ?)
       OR (state = 'queued' AND (message_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM mailbox_messages m WHERE m.message_id = dispatches.message_id AND m.status = 'pending'))))`,
    dispatchCut, now - DEFERRED_DISPATCH_TTL_MS,
  );
  const remote_tokens = pruneTokens(db, now - DAY);
  const failovers = pruneFailovers(db, now - 90 * DAY);
  return {
    audit_snapshots, scope_modes, notifications, watches, human_confirmations, dispatches,
    external_actions: actions.pruned, external_actions_expired: actions.expired, notifications_expired, remote_tokens, failovers,
  };
}
