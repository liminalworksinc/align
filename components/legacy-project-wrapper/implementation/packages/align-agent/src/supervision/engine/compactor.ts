import { stmt } from "../db/open.ts";
// Deterministic span compactor (zero model calls). Consecutive exec events of one session fold into a work span until a
// boundary: a gap over 5 minutes, a branch or steering change, a read-to-write phase shift, a passing test after
// failures, or 40 events. Each span carries counters, a template summary, a waste flag, and the spend attributed to it.
import crypto from "node:crypto";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { DAY, HOUR, MIN } from "../time.ts";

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
}

const emptyStats = (): SpanStats => ({
  reads: 0, searches: 0, edits: 0, shells: 0, shell_failed: 0, tests: 0, tests_failed: 0, tests_passed: 0,
  mcp: 0, mcp_failed: 0, git: 0, spawns: 0, denied: 0, last_shell_failed: false, last_failed_prefix: null, unpriced_requests: 0, files_overflow: 0,
});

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
  if (st.tests) parts.push(`${plural(st.tests, "test run")} (${st.tests_passed} passed, ${st.tests_failed} failed)`);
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
  stmt(db,
    `UPDATE exec_spans SET git_branch = ?, steering_snapshot_id = ?, ended_at = ?, duration_s = ?, kind = ?, status = ?, is_open = ?, close_reason = ?, event_count = ?,
       files_edited_json = ?, files_read_count = ?, commands_run = ?, commands_failed = ?, stats_json = ?, summary = ?,
       is_waste = ?, waste_reason = ?
     WHERE span_id = ?`,
  ).run(
    s.git_branch, s.steering_snapshot_id, s.ended_at, Math.round((s.ended_at - s.started_at) / 1000), s.kind, s.status, isOpen ? 1 : 0, closeReason, s.event_count,
    JSON.stringify(s.files_edited), s.stats.reads, s.stats.shells, s.stats.shell_failed, JSON.stringify(s.stats), summarize(s),
    s.is_waste, s.waste_reason, s.span_id,
  );
}

export function openSpanFor(db: Db, session_id: string): SpanState | null {
  const r = stmt(db, "SELECT * FROM exec_spans WHERE session_id = ? AND is_open = 1 ORDER BY started_at DESC LIMIT 1").get(session_id) as SpanRow | undefined;
  return r ? fromRow(r) : null;
}

export function closeSpan(db: Db, s: SpanState, reason: string): void {
  persist(db, s, false, reason);
}

function createSpan(db: Db, ev: CompactorEvent): SpanState {
  const s: SpanState = {
    span_id: `sp_${crypto.randomBytes(8).toString("hex")}`,
    session_id: ev.session_id, harness: ev.harness, workstream_id: ev.workstream_id, repo_root: ev.repo_root, git_branch: ev.git_branch,
    steering_snapshot_id: ev.steering_snapshot_id, started_at: ev.ts, ended_at: ev.ts, kind: "exploration", status: "active",
    event_count: 0, files_edited: [], is_waste: 0, waste_reason: null, stats: emptyStats(),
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
      break;
    case "shell":
    case "git": {
      if (ev.kind === "git") st.git++;
      st.shells++;
      if (failed) {
        st.shell_failed++;
        st.last_failed_prefix = ev.cmd_prefix;
      }
      st.last_shell_failed = failed;
      if (ev.is_test) {
        st.tests++;
        if (failed) st.tests_failed++;
        else {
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

/**
 * Fold one event into its session's open span (opening or rotating spans at boundaries) and return the span id the
 * event belongs to.
 */
export function compactEvent(db: Db, ev: CompactorEvent): string {
  let s = openSpanFor(db, ev.session_id);
  if (s) {
    const why = boundaryBefore(s, ev);
    if (why) {
      closeSpan(db, s, why);
      s = null;
    }
  }
  s ??= createSpan(db, ev);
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

function weaker(a: Basis | null, b: Basis): Basis {
  const rank: Record<Basis, number> = { metered: 0, estimated: 1, unpriced: 2 };
  return a == null || rank[b] > rank[a] ? b : a;
}

/**
 * Attach a priced request to the span that was running when it happened (the latest span of the session that started
 * at or before ts). Span pricing_basis is the weakest basis among its requests; with any unpriced request the span's
 * cost_micros is a lower bound and stats.unpriced_requests says how many are missing.
 */
export function attributeSpendToSpan(db: Db, session_id: string, ts: number, cost: number | null, basis: Basis): string | null {
  const r = stmt(db, "SELECT span_id, workstream_id, cost_micros, pricing_basis, stats_json FROM exec_spans WHERE session_id = ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1")
    .get(session_id, ts) as { span_id: string; workstream_id: string; cost_micros: number | null; pricing_basis: Basis | null; stats_json: string } | undefined;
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
