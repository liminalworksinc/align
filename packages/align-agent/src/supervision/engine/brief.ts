import { stmt } from "../db/open.ts";
// align_brief: a bounded supervisor briefing over any window. Every list is capped, so the JSON stays within a few
// thousand tokens whether the window holds fifty events or fifty thousand. Counts come from the exec log, never from
// agent prose.
import type { Db } from "../db/open.ts";
import { iso, resolveWindow, type ResolvedWindow, type WindowSpec } from "../time.ts";
import { envelopeResult, untrusted } from "../untrusted.ts";
import { allAttention, BLOCKED_FRESH_MS, blockedFilterSql, detectorConfig, limitedSessions, QUIET_QUESTION_MS, quietQuestion, type Attention } from "./detectors.ts";
import { filterSql, GROUP_COL, resolveCwd, type Filter, type GroupBy } from "./filter.ts";
import { splitWindow } from "./rollup.ts";
import { unclassified } from "./projects.ts";
import { tx } from "../db/open.ts";
import { checkOutcomeTail, statusFields, verificationFor, type Where } from "./status.ts";
import { rawCompleteSince } from "./retention.ts";

type Q = [string, unknown[]];

/**
 * Run a windowed aggregate as raw queries over the partial-day edges plus one rollup query over whole days. Callers
 * merge the returned rows. A session filter forces raw rows (rollups are not per session).
 */
export function windowRows(db: Db, win: ResolvedWindow, f: Filter | undefined, raw: (from: number, to: number) => Q, rollup: (d0: number, d1: number) => Q, expiring = true): any[] {
  // Spend rows never expire, so only execution-event reads round an old edge out to the whole day.
  const parts = splitWindow(win, !!f?.session_id, expiring ? rawCompleteSince(db) : null);
  const rows: any[] = [];
  for (const [a, b] of parts.raw) {
    const [sql, args] = raw(a, b);
    rows.push(...(stmt(db, sql).all(...(args as never[])) as any[]));
  }
  if (parts.days) {
    const [sql, args] = rollup(parts.days[0], parts.days[1]);
    rows.push(...(stmt(db, sql).all(...(args as never[])) as any[]));
  }
  return rows;
}

/** Sum numeric fields of rows that share the same key fields. */
export function merge(rows: any[], keys: string[], sums: string[]): any[] {
  const m = new Map<string, any>();
  for (const r of rows) {
    const k = keys.map((x) => String(r[x])).join("\u0000");
    const cur = m.get(k);
    if (!cur) m.set(k, { ...r });
    else for (const x of sums) cur[x] = (cur[x] ?? 0) + (r[x] ?? 0);
  }
  return [...m.values()];
}

export type BriefSection = "summary" | "attention" | "workstreams" | "steering_changes" | "pending_deliveries" | "since_last_brief";
const ALL_SECTIONS: BriefSection[] = ["summary", "since_last_brief", "attention", "workstreams", "steering_changes", "pending_deliveries"];

export interface BriefInput {
  /** Who is reading (MCP client name, "cli"); keys the since_last_brief watermark. Defaults to "default". */
  viewer?: string;
  window?: WindowSpec;
  group_by?: GroupBy;
  filter?: Filter;
  include?: BriefSection[];
}

/** ~3K tokens at ~4 chars per token. */
export const BRIEF_MAX_CHARS = 12_000;

export const LIMITS = { attention: 12, attention_per_type: 4, waiting_for_input: 8, spend_spike: 2, promote_to_asset: 2, groups: 12, top_files: 5, recent_spans: 3, models: 4, unpriced_models: 3, steering_changes: 8, deliveries: 8, guardrails: 4, snapshots: 3 };

const usd = (micros: number | null | undefined): number => Math.round((micros ?? 0) / 100) / 10_000;

interface SpendAgg {
  metered_usd: number;
  estimated_usd: number;
  requests: number;
  unpriced_requests: number;
  unpriced_tokens: { input: number; output: number; cache_read: number; cache_write: number };
  /** The models behind unpriced_requests, most requests first. */
  unpriced_models?: { model: string; requests: number }[];
  checkpoint_requests?: number;
  checkpoint_tokens?: { input: number; output: number; cache_read: number };
}

/** Antigravity checkpoint rows get their own bucket in the spend summary. */
export const BASIS = "CASE WHEN model = 'antigravity-checkpoint' THEN 'checkpoint' ELSE pricing_basis END";

function summarySection(db: Db, win: ResolvedWindow, f: Filter | undefined, now: number) {
  const w = filterSql(f);
  const sess = stmt(db,
      `SELECT COUNT(*) AS total, SUM(status IN ('active','waiting_for_input','paused')) AS live, SUM(status = 'waiting_for_input' AND last_active_at >= ?) AS waiting, SUM(status = 'paused') AS paused
       FROM sessions WHERE last_active_at >= ? AND started_at < ?${w.sql}`,
    )
    .get(now - QUIET_QUESTION_MS, win.from, win.to, ...w.args) as any;
  // Questions too old to count as waiting are counted here instead, whatever the window.
  const quiet = quietQuestion(now);
  const unanswered = (stmt(db, `SELECT COUNT(*) AS n FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND ${quiet.sql}${w.sql}`).get(...quiet.args, ...w.args) as { n: number }).n;
  // Blocked Claude Code sessions (agent_blocked) wait on a person whatever the window: a job blocked for a week has
  // logged nothing in the last 2 hours. Counted apart from the window's sessions: waiting_for_input takes those that ask
  // something of the person; blocked_limited (a usage or rate limit) and blocked_unstated are reported beside it.
  const wb = blockedFilterSql(f);
  const blocked = stmt(db,
      `SELECT COUNT(*) AS n, SUM(b.ask_kind IN ('needs_input','question')) AS asking, SUM(b.ask_kind = 'limit') AS limited,
         json_group_array(b.session_id) FILTER (WHERE b.ask_kind = 'limit') AS limited_ids FROM agent_blocked b WHERE b.seen_at >= ?
         AND NOT EXISTS (SELECT 1 FROM escalations e WHERE e.session_id = b.session_id AND e.status = 'open' AND e.kind <> 'owner_question')${wb.sql}`,
    )
    .get(now - BLOCKED_FRESH_MS, ...wb.args) as { n: number; asking: number | null; limited: number | null; limited_ids: string };
  // Held by a limit: what `claude agents` reports, and the sessions whose own log says so.
  const limited = new Set([...(JSON.parse(blocked.limited_ids) as string[]), ...limitedSessions(db, now, f).map((h) => h.session_id)]);
  const byHarness = stmt(db, `SELECT harness, COUNT(*) AS n FROM sessions WHERE last_active_at >= ? AND started_at < ?${w.sql} GROUP BY harness ORDER BY n DESC LIMIT 8`)
    .all(win.from, win.to, ...w.args) as any[];
  const events = windowRows(
    db, win, f,
    (a, b) => [`SELECT COUNT(*) AS n FROM exec_events WHERE ts >= ? AND ts < ?${w.sql}`, [a, b, ...w.args]],
    (d0, d1) => [`SELECT COALESCE(SUM(n), 0) AS n FROM rollup_events WHERE day >= ? AND day < ?${w.sql}`, [d0, d1, ...w.args]],
  ).reduce((t, r) => t + (r.n ?? 0), 0);
  // Count from the covering (ended_at, started_at, is_waste) index; waste sums read only the few waste rows.
  const spanCount = stmt(db, `SELECT COUNT(*) AS n FROM exec_spans WHERE ended_at >= ? AND started_at < ?${w.sql}`).get(win.from, win.to, ...w.args) as any;
  const wasteRow = stmt(db, `SELECT COUNT(*) AS waste, SUM(cost_micros) AS waste_micros, SUM(pricing_basis = 'unpriced') AS waste_unpriced FROM exec_spans WHERE is_waste = 1 AND ended_at >= ? AND started_at < ?${w.sql}`)
    .get(win.from, win.to, ...w.args) as any;
  const spans = { n: spanCount.n, ...wasteRow };
  const spendRows = merge(
    windowRows(
      db, win, f,
      (a, b) => [
        `SELECT ${BASIS} AS pricing_basis, COUNT(*) AS n, SUM(cost_micros) AS micros, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
                SUM(cache_read_tokens) AS cache_read, SUM(cache_write_5m + cache_write_1h + cache_write_unsplit) AS cache_write
         FROM spend_events WHERE ts >= ? AND ts < ?${w.sql} GROUP BY 1`,
        [a, b, ...w.args],
      ],
      (d0, d1) => [
        `SELECT ${BASIS} AS pricing_basis, SUM(requests) AS n, SUM(micros) AS micros, SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write
         FROM rollup_spend WHERE day >= ? AND day < ?${w.sql} GROUP BY 1`,
        [d0, d1, ...w.args],
      ],
      false,
    ),
    ["pricing_basis"],
    ["n", "micros", "input", "output", "cache_read", "cache_write"],
  );
  const spend: SpendAgg = { metered_usd: 0, estimated_usd: 0, requests: 0, unpriced_requests: 0, unpriced_tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };
  for (const r of spendRows) {
    if (r.pricing_basis === "checkpoint") {
      // Antigravity context checkpoints: real requests with exact tokens but no model name, so no price. Reported
      // apart from unpriced_requests (they are expected, not a gap in the price table), never as $0.
      spend.checkpoint_requests = r.n;
      spend.checkpoint_tokens = { input: r.input ?? 0, output: r.output ?? 0, cache_read: r.cache_read ?? 0 };
      continue;
    }
    spend.requests += r.n;
    if (r.pricing_basis === "metered") spend.metered_usd = usd(r.micros);
    else if (r.pricing_basis === "estimated") spend.estimated_usd = usd(r.micros);
    else {
      spend.unpriced_requests = r.n;
      spend.unpriced_tokens = { input: r.input ?? 0, output: r.output ?? 0, cache_read: r.cache_read ?? 0, cache_write: r.cache_write ?? 0 };
    }
  }
  if (spend.unpriced_requests) {
    const models = merge(
      windowRows(
        db, win, f,
        (a, b) => [`SELECT model, COUNT(*) AS n FROM spend_events WHERE ts >= ? AND ts < ? AND pricing_basis = 'unpriced' AND model <> 'antigravity-checkpoint'${w.sql} GROUP BY 1`, [a, b, ...w.args]],
        (d0, d1) => [`SELECT model, SUM(requests) AS n FROM rollup_spend WHERE day >= ? AND day < ? AND pricing_basis = 'unpriced' AND model <> 'antigravity-checkpoint'${w.sql} GROUP BY 1`, [d0, d1, ...w.args]],
        false,
      ),
      ["model"],
      ["n"],
    ).filter((r) => r.n > 0);
    spend.unpriced_models = models.sort((a, b) => b.n - a.n).slice(0, LIMITS.unpriced_models).map((r) => ({ model: r.model, requests: r.n }));
  }
  return {
    sessions: { total: sess.total ?? 0, live: sess.live ?? 0, waiting_for_input: (sess.waiting ?? 0) + (blocked.asking ?? 0), blocked: blocked.n ?? 0, blocked_limited: limited.size, blocked_unstated: (blocked.n ?? 0) - (blocked.asking ?? 0) - (blocked.limited ?? 0), paused: sess.paused ?? 0, ...(unanswered ? { unanswered_quiet: unanswered } : {}), by_harness: Object.fromEntries(byHarness.map((r) => [r.harness, r.n])) },
    exec_events: events,
    exec_spans: spans.n ?? 0,
    spend,
    waste_usd: usd(spans.waste_micros),
    waste_spans: spans.waste ?? 0,
    ...(spans.waste_unpriced ? { waste_unpriced_spans: spans.waste_unpriced, waste_note: "some waste spans include unpriced requests; waste_usd is a lower bound" } : {}),
  };
}

/** Maps a grouping-column value to its group id. Projects come from workstream_projects ("unclassified" when unbound). */
function grouper(db: Db, groupBy: GroupBy): { col: string; toGroup: (k: string | null) => string; label: (id: string) => string | null } {
  if (groupBy !== "project") return { col: GROUP_COL[groupBy], toGroup: (k) => k ?? "(none)", label: () => null };
  const bound = new Map((stmt(db, "SELECT workstream_id, project_id FROM workstream_projects").all() as { workstream_id: string; project_id: string }[]).map((r) => [r.workstream_id, r.project_id]));
  const labels = new Map((stmt(db, "SELECT project_id, label FROM projects").all() as { project_id: string; label: string }[]).map((r) => [r.project_id, r.label]));
  return { col: "workstream_id", toGroup: (k) => (k && bound.get(k)) || UNCLASSIFIED, label: (id) => labels.get(id) ?? null };
}

export const UNCLASSIFIED = "unclassified";

/** Prompt fill at which a worker should compact soon (ALIGN_COMPACT_WARN_TOKENS overrides). */
export const COMPACT_RECOMMENDED_TOKENS = 500_000;
const compactAt = () => Number(process.env.ALIGN_COMPACT_WARN_TOKENS) || COMPACT_RECOMMENDED_TOKENS;

/**
 * What a group's workers last said and how full their context is. Detail: up to 3 most recent sessions, each with its
 * latest substantive reply and prompt fill. Compact: the latest reply in the group (240 chars) and the fullest context.
 */
function workerOutput(db: Db, where: Where, win: ResolvedWindow, f: Filter | undefined, detail: boolean, now: number): Record<string, unknown> {
  const w = filterSql(f);
  const rows = stmt(
    db,
    `SELECT session_id, harness, status, model, last_active_at, context_tokens, last_assistant_summary, last_assistant_at FROM sessions
     WHERE ${where.sql} AND last_active_at >= ?${w.sql} ORDER BY last_active_at DESC LIMIT 3`,
  ).all(...where.args, win.from, ...w.args) as any[];
  if (!rows.length) return {};
  const warn = compactAt();
  if (detail) {
    return {
      sessions_detail: rows.map((r) => ({
        session_id: r.session_id,
        harness: r.harness,
        status: r.status,
        model: r.model,
        last_active_at: iso(r.last_active_at),
        ...(r.context_tokens != null ? { context_tokens: r.context_tokens, compact_recommended: r.context_tokens >= warn } : {}),
        ...(r.last_assistant_summary ? { last_assistant_summary: untrusted("assistant_output", r.last_assistant_summary), last_assistant_at: iso(r.last_assistant_at) } : {}),
      })),
    };
  }
  const said = rows.filter((r) => r.last_assistant_summary).sort((a, b) => b.last_assistant_at - a.last_assistant_at)[0];
  const live = rows.filter((r) => r.context_tokens != null && r.status !== "ended" && now - r.last_active_at < 7 * 86_400_000);
  const maxCtx = live.length ? Math.max(...live.map((r) => r.context_tokens)) : null;
  return {
    ...(said ? { latest_output: untrusted("assistant_output", clipText(said.last_assistant_summary, 240)) } : {}),
    ...(maxCtx != null ? { max_context_tokens: maxCtx, ...(maxCtx >= warn ? { compact_recommended: true } : {}) } : {}),
  };
}

const clipText = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n - 3).trimEnd() + "...");

function groupsSection(db: Db, win: ResolvedWindow, f: Filter | undefined, groupBy: GroupBy, now: number) {
  const { col, toGroup, label } = grouper(db, groupBy);
  const w = filterSql(f);
  const rcol = `NULLIF(${col}, '')`;
  const work = merge(
    windowRows(
      db, win, f,
      (a, b) => [`SELECT ${col} AS g, kind, status, COUNT(*) AS n FROM exec_events WHERE ts >= ? AND ts < ?${w.sql} GROUP BY 1, 2, 3`, [a, b, ...w.args]],
      (d0, d1) => [`SELECT ${rcol} AS g, kind, status, SUM(n) AS n FROM rollup_events WHERE day >= ? AND day < ?${w.sql} GROUP BY 1, 2, 3`, [d0, d1, ...w.args]],
    ),
    ["g", "kind", "status"],
    ["n"],
  );
  type G = { id: string; events: number; work: Record<string, number>; members: Set<string | null> };
  const blank = (): Record<string, number> => ({ file_edits: 0, file_reads: 0, shell: 0, shell_failed: 0, git: 0, mcp: 0, search: 0, subagent_spawn: 0, denied: 0 });
  const groups = new Map<string, G>();
  for (const r of work) {
    const id = toGroup(r.g ?? null);
    const g: G = groups.get(id) ?? { id, events: 0, work: blank(), members: new Set() };
    g.members.add(r.g ?? null);
    g.events += r.n;
    if (r.status === "denied") g.work.denied += r.n;
    else if (r.status !== "started") {
      const key = ({ file_edit: "file_edits", file_read: "file_reads", shell: "shell", git: "git", mcp: "mcp", search: "search", subagent_spawn: "subagent_spawn" } as Record<string, string>)[r.kind];
      if (key) g.work[key] += r.n;
      if ((r.kind === "shell" || r.kind === "git") && r.status === "error") g.work.shell_failed += r.n;
    }
    groups.set(id, g);
  }
  // A session that lived only while align-d was off has no event, just a count of its lost calls: its line says so.
  const lost = stmt(db, `SELECT ${col} AS g, SUM(missed_calls) AS n FROM sessions WHERE missed_calls > 0 AND missed_to >= ? AND missed_from < ?${w.sql} GROUP BY 1`).all(win.from, win.to, ...w.args) as { g: string | null; n: number }[];
  for (const r of lost) {
    const id = toGroup(r.g);
    if (!groups.has(id)) groups.set(id, { id, events: r.n, work: blank(), members: new Set() });
    groups.get(id)!.members.add(r.g);
  }
  const ranked = [...groups.values()].sort((a, b) => b.events - a.events);
  const top = ranked.slice(0, LIMITS.groups);
  if (!top.length) return { groups: [], more: 0 };
  // A scoped brief (or one with three groups or fewer) shows each group's latest sessions in full; a wide one shows
  // one line of output and the fullest context per group.
  const detail = !!(f?.project_id || f?.session_id || f?.workstream_id || f?.repo_root || f?.cwd) || ranked.length <= 3;
  // Column values behind the top groups (a project spans several workstreams).
  const keys = [...new Set(top.flatMap((g) => [...g.members]).filter((k): k is string => k != null))];
  const inList = `(${keys.map(() => "?").join(",") || "NULL"})`;
  const groupOf = (r: any) => toGroup(r.g ?? null);

  const files = merge(
    windowRows(
      db, win, f,
      (a, b) => [
        `SELECT ${col} AS g, target, COUNT(*) AS n FROM exec_events
         WHERE kind = 'file_edit' AND status IN ('ok','unconfirmed') AND ts >= ? AND ts < ? AND ${col} IN ${inList}${w.sql} GROUP BY 1, 2`,
        [a, b, ...keys, ...w.args],
      ],
      (d0, d1) => [`SELECT ${rcol} AS g, target, SUM(n) AS n FROM rollup_edits WHERE day >= ? AND day < ? AND ${col} IN ${inList}${w.sql} GROUP BY 1, 2`, [d0, d1, ...keys, ...w.args]],
    ).map((r) => ({ ...r, g: groupOf(r) })),
    ["g", "target"],
    ["n"],
  );
  const spend = merge(
    windowRows(
      db, win, f,
      (a, b) => [
        `SELECT ${col} AS g, harness, model, pricing_basis, COUNT(*) AS n, SUM(cost_micros) AS micros FROM spend_events
         WHERE ts >= ? AND ts < ? AND ${col} IN ${inList}${w.sql} GROUP BY 1, 2, 3, 4`,
        [a, b, ...keys, ...w.args],
      ],
      (d0, d1) => [
        `SELECT ${rcol} AS g, harness, model, pricing_basis, SUM(requests) AS n, SUM(micros) AS micros FROM rollup_spend
         WHERE day >= ? AND day < ? AND ${col} IN ${inList}${w.sql} GROUP BY 1, 2, 3, 4`,
        [d0, d1, ...keys, ...w.args],
      ],
      false,
    ).map((r) => ({ ...r, g: groupOf(r) })),
    ["g", "harness", "model", "pricing_basis"],
    ["n", "micros"],
  );
  const sessions = merge(
    (stmt(db, `SELECT ${col} AS g, COUNT(*) AS n, SUM(status IN ('active','waiting_for_input','paused')) AS live FROM sessions
       WHERE last_active_at >= ? AND started_at < ? AND ${col} IN ${inList}${w.sql} GROUP BY 1`).all(win.from, win.to, ...keys, ...w.args) as any[]).map((r) => ({ ...r, g: groupOf(r) })),
    ["g"],
    ["n", "live"],
  );

  const out = top.map((g) => {
    const members = [...g.members];
    // The filter that selects this group's rows in any table carrying the grouping column.
    const where: Where =
      groupBy === "project"
        ? { sql: `${col} IN (${members.map(() => "?").join(",") || "NULL"})`, args: members.filter((m): m is string => m != null) }
        : g.id === "(none)" ? { sql: `${col} IS NULL`, args: [] } : { sql: `${col} = ?`, args: [g.id] };
    if (col === "workstream_id") where.workstreams = where.args as string[];
    const topFiles = files.filter((r) => r.g === g.id).sort((a, b) => b.n - a.n).slice(0, LIMITS.top_files).map((r) => ({ path: r.target, edits: r.n }));
    const byHarness: Record<string, { usd: number; requests: number; unpriced: number }> = {};
    const byModel = new Map<string, { usd: number; requests: number; unpriced: number }>();
    let checkpoints = 0;
    for (const r of spend.filter((r) => r.g === g.id)) {
      // Antigravity checkpoints are expected unpriced requests: counted apart, as in the summary, not as "unpriced".
      if (r.model === "antigravity-checkpoint") {
        checkpoints += r.n;
        continue;
      }
      const h = (byHarness[r.harness] ??= { usd: 0, requests: 0, unpriced: 0 });
      const m = byModel.get(r.model) ?? { usd: 0, requests: 0, unpriced: 0 };
      for (const t of [h, m]) {
        t.requests += r.n;
        if (r.pricing_basis === "unpriced") t.unpriced += r.n;
        else t.usd = Math.round((t.usd + (r.micros ?? 0) / 1e6) * 10_000) / 10_000;
      }
      byModel.set(r.model, m);
    }
    const sess = sessions.find((r) => r.g === g.id);
    const distinctFiles = files.filter((r) => r.g === g.id).length;
    const spans = stmt(
      db,
      `SELECT span_id, session_id, kind, status, summary, ended_at, is_waste, cost_micros, pricing_basis, outcome_tail, git_milestones_json, failure_onset_event_id
       FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?${w.sql} ORDER BY ended_at DESC LIMIT ${LIMITS.recent_spans}`,
    ).all(...where.args, win.from, win.to, ...w.args) as any[];
    const projectLabel = label(g.id);
    return {
      id: g.id,
      ...(projectLabel ? { label: projectLabel } : {}),
      ...(groupBy === "project" ? { workstreams: members.filter((m) => m != null).slice(0, 6) } : {}),
      ...statusFields(db, where, win, now, distinctFiles, sess?.live ?? 0),
      sessions: { total: sess?.n ?? 0, live: sess?.live ?? 0 },
      actual_work: g.work,
      top_edited_files: topFiles,
      recent_spans: spans.map((r) => ({
        span_id: r.span_id,
        session_id: r.session_id,
        kind: r.kind,
        status: r.status,
        ended_at: iso(r.ended_at),
        summary: untrusted("span_summary", r.summary),
        ...(r.outcome_tail ? { outcome_tail: untrusted("exec_log", r.outcome_tail) } : {}),
        ...(r.git_milestones_json
          ? { git_milestones: (JSON.parse(r.git_milestones_json) as any[]).map((m) => ({ sha: String(m.sha).slice(0, 12), subject: untrusted("exec_log", m.subject), stat: m.stat })) }
          : {}),
        ...((r.status === "failing" || r.is_waste) && r.failure_onset_event_id ? { failure_onset_event_id: r.failure_onset_event_id } : {}),
        ...(r.is_waste ? { waste: true } : {}),
        ...(r.pricing_basis ? { cost_usd: usd(r.cost_micros), pricing_basis: r.pricing_basis } : {}),
      })),
      spend: {
        by_harness: byHarness,
        by_model: Object.fromEntries([...byModel.entries()].sort((a, b) => b[1].usd - a[1].usd || b[1].requests - a[1].requests).slice(0, LIMITS.models)),
        ...(checkpoints ? { checkpoint_requests: checkpoints } : {}),
      },
      ...workerOutput(db, where, win, f, detail, now),
      steering_snapshots: (stmt(
        db,
        `SELECT current_steering_id AS id, COUNT(*) AS n FROM sessions WHERE ${where.sql} AND current_steering_id IS NOT NULL
           AND status IN ('active','waiting_for_input','paused','idle') AND last_active_at >= ? GROUP BY 1 ORDER BY n DESC LIMIT ${LIMITS.snapshots}`,
      ).all(...where.args, win.from) as any[]).map((r) => ({ snapshot_id: r.id, sessions: r.n })),
      guardrails: stmt(
        db,
        `SELECT guardrail_id, scope, enforcement, rule_type, label FROM guardrails WHERE active = 1 AND (
           (scope = 'workstream' AND target_id IN (SELECT DISTINCT workstream_id FROM sessions WHERE ${where.sql} AND last_active_at >= ?)) OR
           (scope = 'repo' AND target_id IN (SELECT DISTINCT repo_root FROM sessions WHERE ${where.sql} AND last_active_at >= ? AND repo_root IS NOT NULL)) OR
           (scope = 'session' AND target_id IN (SELECT session_id FROM sessions WHERE ${where.sql} AND last_active_at >= ?)))
         ORDER BY created_at DESC LIMIT ${LIMITS.guardrails}`,
      ).all(...where.args, win.from, ...where.args, win.from, ...where.args, win.from),
    };
  });
  return { groups: out, more: Math.max(0, ranked.length - top.length) };
}

function steeringChanges(db: Db, win: ResolvedWindow, f: Filter | undefined) {
  const w = filterSql(f, "s");
  const rows = stmt(db,
      `SELECT h.session_id, h.snapshot_id, h.seen_at, s.workstream_id, s.harness FROM session_steering_history h JOIN sessions s USING (session_id)
       WHERE h.seen_at >= ? AND h.seen_at < ?${w.sql} ORDER BY h.seen_at DESC LIMIT ${LIMITS.steering_changes}`,
    )
    .all(win.from, win.to, ...w.args) as any[];
  return rows.map((r) => ({ session_id: r.session_id, workstream_id: r.workstream_id, harness: r.harness, snapshot_id: r.snapshot_id, seen_at: iso(r.seen_at) }));
}

function pendingDeliveries(db: Db, f: Filter | undefined) {
  const where: string[] = ["status = 'pending'"];
  const args: string[] = [];
  if (f?.session_id) (where.push("to_session_id = ?"), args.push(f.session_id));
  if (f?.workstream_id) (where.push("(to_workstream_id = ? OR to_session_id IN (SELECT session_id FROM sessions WHERE workstream_id = ?))"), args.push(f.workstream_id, f.workstream_id));
  for (const k of ["project_id", "harness", "repo_root", "cwd"] as const) {
    if (!f?.[k]) continue;
    const w = filterSql({ [k]: f[k] });
    where.push(`(to_session_id IN (SELECT session_id FROM sessions WHERE 1 = 1${w.sql}) OR to_workstream_id IN (SELECT workstream_id FROM sessions WHERE 1 = 1${w.sql}))`);
    args.push(...w.args, ...w.args);
  }
  const rows = stmt(db, `SELECT message_id, to_session_id, to_workstream_id, mode, priority, round_num, created_at, expires_at, body, origin FROM mailbox_messages WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${LIMITS.deliveries}`)
    .all(...args) as any[];
  return rows.map((r) => ({
    message_id: r.message_id,
    to_session_id: r.to_session_id,
    to_workstream_id: r.to_workstream_id,
    mode: r.mode,
    priority: r.priority,
    round: r.round_num,
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
    // A message one agent session wrote for another (D36) is agent text: it reaches the model only inside an envelope.
    ...(r.origin === "agent_peer"
      ? { from_agent_session: true, body_preview: untrusted("agent session", String(r.body).slice(0, 120)) }
      : { body_preview: String(r.body).slice(0, 120) }),
  }));
}

type Trim = { label: string; apply: (o: any) => boolean };

/**
 * Trim steps, least informative first. Every active project stays listed until all of its detail and the side lists
 * are gone: losing a project from the overview is worse than losing its recent spans.
 */
const TRIMS: Trim[] = [
  // Lossless first: empty lists and zero counts say nothing.
  { label: "empty_fields<=0", apply: (o) => omitEmpty(o.workstreams) },
  { label: "steering_changes<=0", apply: (o) => capTop(o, "steering_changes", 0) },
  { label: "recent_spans<=1", apply: (o) => cap(o.workstreams, "recent_spans", 1) },
  { label: "top_edited_files<=3", apply: (o) => cap(o.workstreams, "top_edited_files", 3) },
  { label: "goal_and_pivot<=140", apply: (o) => shortenIntents(o.workstreams, 140) },
  { label: "attention<=10", apply: (o) => capTop(o, "attention", 10) },
  { label: "pending_deliveries<=3", apply: (o) => capTop(o, "pending_deliveries", 3) },
  { label: "recent_spans<=0", apply: (o) => cap(o.workstreams, "recent_spans", 0) },
  { label: "top_edited_files<=0", apply: (o) => cap(o.workstreams, "top_edited_files", 0) },
  // Repeats: the narrative already states the deciding check; latest_pivot is the current intent; per-model spend is
  // in align_spend. All go before any worker's latest output or any project.
  { label: "verification<=0", apply: (o) => dropField(o.workstreams, "verification") },
  { label: "activity<=0", apply: (o) => dropField(o.workstreams, "activity") },
  { label: "spend<=totals", apply: (o) => spendTotals(o.workstreams) },
  { label: "session_goal<=0", apply: (o) => dropField(o.workstreams, "session_goal") },
  { label: "pivot_meta<=0", apply: (o) => dropField(o.workstreams, "intent_session") && (dropField(o.workstreams, "pivot_at"), true) },
  { label: "steering_snapshots<=0", apply: (o) => dropField(o.workstreams, "steering_snapshots") },
  { label: "attention<=6", apply: (o) => capTop(o, "attention", 6) },
  { label: "latest_output<=120", apply: (o) => shortenField(o.workstreams, "latest_output", 120) },
  { label: "sessions_detail_summary<=250", apply: (o) => shortenDetail(o.workstreams, 250) },
  // The narrative already counts files edited, commands and failures, and states the verification: the per-kind counts
  // and the projection go before any worker's latest output.
  { label: "actual_work<=0", apply: (o) => dropField(o.workstreams, "actual_work") },
  { label: "projection<=0", apply: (o) => dropField(o.workstreams, "projection") },
  // Then the quietest projects, keeping the latest output of the busiest eight.
  { label: "workstreams<=10", apply: (o) => capTop(o, "workstreams", 10) },
  { label: "workstreams<=8", apply: (o) => capTop(o, "workstreams", 8) },
  { label: "latest_output<=0", apply: (o) => dropField(o.workstreams, "latest_output") },
  { label: "sessions_detail_summary<=0", apply: (o) => shortenDetail(o.workstreams, 0) },
  { label: "workstreams<=6", apply: (o) => capTop(o, "workstreams", 6) },
  { label: "workstreams<=4", apply: (o) => capTop(o, "workstreams", 4) },
  { label: "workstreams<=2", apply: (o) => capTop(o, "workstreams", 2) },
];

/** Cut the text inside an <untrusted-text> envelope to n characters; null when it already fits. */
function shortenEnvelope(v: unknown, n: number): string | null {
  const m = typeof v === "string" ? /^(<untrusted-text[^>]*>)([\s\S]*)(<\/untrusted-text>)$/.exec(v) : null;
  return m && m[2].length > n ? m[1] + m[2].slice(0, Math.max(0, n - 3)).trimEnd() + "..." + m[3] : null;
}

/** Cut the text inside session_goal / latest_pivot envelopes to n characters. */
function shortenIntents(list: any[] | undefined, n: number): boolean {
  let changed = false;
  for (const x of list ?? []) for (const k of ["session_goal", "latest_pivot"]) changed = shortenField([x], k, n) || changed;
  return changed;
}

function shortenField(list: any[] | undefined, k: string, n: number): boolean {
  let changed = false;
  for (const x of list ?? []) {
    const v = shortenEnvelope(x[k], n);
    if (v != null) (x[k] = v), (changed = true);
  }
  return changed;
}

const EMPTY_LISTS = ["top_edited_files", "recent_spans", "guardrails", "steering_snapshots"];

/** Drop empty lists, zero counts in actual_work, and a label that only repeats the id, from each group. */
function omitEmpty(list: any[] | undefined): boolean {
  let changed = false;
  for (const x of list ?? []) {
    if (x.label != null && (x.label === x.id || x.label === untrusted("label", String(x.id)))) delete x.label, (changed = true);
    for (const k of EMPTY_LISTS) if (Array.isArray(x[k]) && !x[k].length) delete x[k], (changed = true);
    for (const [k, v] of Object.entries(x.actual_work ?? {})) if (v === 0) delete x.actual_work[k], (changed = true);
  }
  return changed;
}

/** Collapse each group's spend to its totals: { usd, requests, unpriced?, checkpoint_requests? }. */
function spendTotals(list: any[] | undefined): boolean {
  let changed = false;
  for (const x of list ?? []) {
    const h = x.spend?.by_harness;
    if (!h) continue;
    const t = Object.values(h as Record<string, { usd: number; requests: number; unpriced: number }>).reduce(
      (a, v) => ({ usd: Math.round((a.usd + v.usd) * 10_000) / 10_000, requests: a.requests + v.requests, unpriced: a.unpriced + v.unpriced }),
      { usd: 0, requests: 0, unpriced: 0 },
    );
    x.spend = { usd: t.usd, requests: t.requests, ...(t.unpriced ? { unpriced: t.unpriced } : {}), ...(x.spend.checkpoint_requests ? { checkpoint_requests: x.spend.checkpoint_requests } : {}) };
    changed = true;
  }
  return changed;
}

function dropField(list: any[] | undefined, k: string): boolean {
  let changed = false;
  for (const x of list ?? []) if (k in x) delete x[k], (changed = true);
  return changed;
}

/** Shorten each session's last_assistant_summary to n characters (0 removes it). */
function shortenDetail(list: any[] | undefined, n: number): boolean {
  let changed = false;
  for (const x of list ?? []) {
    for (const s of x.sessions_detail ?? []) {
      if (!s.last_assistant_summary) continue;
      if (n === 0) delete s.last_assistant_summary, delete s.last_assistant_at, (changed = true);
      else changed = shortenField([s], "last_assistant_summary", n) || changed;
    }
  }
  return changed;
}

/** Keep the first n items of a per-group list; at 0 the field goes (an empty list says nothing). */
function cap(list: any[] | undefined, field: string, n: number): boolean {
  let changed = false;
  for (const x of list ?? []) {
    if (Array.isArray(x[field]) && (x[field].length > n || (n === 0 && field in x))) {
      if (n === 0) delete x[field];
      else x[field] = x[field].slice(0, n);
      changed = true;
    }
  }
  return changed;
}

function capTop(o: any, field: string, n: number): boolean {
  if (!Array.isArray(o[field]) || o[field].length <= n) return false;
  const more = `${field}_more`;
  if (field === "attention") {
    const m = (o.attention_more ??= {});
    for (const a of o.attention.slice(n)) m[a.type] = (m[a.type] ?? 0) + 1;
    o.attention = o.attention.slice(0, n);
    return true;
  }
  o[more] = (o[more] ?? 0) + o[field].length - n;
  o[field] = o[field].slice(0, n);
  return true;
}

/** Apply trim steps in order until the JSON fits the budget. Deterministic for the same data. */
export function fitBudget(o: Record<string, unknown>, maxChars = BRIEF_MAX_CHARS): Record<string, unknown> {
  const trimmed: string[] = [];
  // The trimmed_to_fit list itself counts toward the budget.
  const size = () => JSON.stringify(o).length + (trimmed.length ? JSON.stringify(trimmed).length + 20 : 0);
  for (const t of TRIMS) {
    if (size() <= maxChars) break;
    if (t.apply(o)) trimmed.push(t.label);
  }
  if (trimmed.length) o.trimmed_to_fit = trimmed;
  return o;
}

/**
 * What changed since this viewer's previous brief: commits that landed, spans that turned passing or failing, sessions
 * that went idle, and steering messages delivered. Advances the watermark atomically; null on the first call or when
 * nothing changed.
 */
export function sinceLastBrief(db: Db, viewer: string, now: number, f?: Filter) {
  // A scoped brief keeps its own watermark, so a project-only view never hides changes from the all-projects view.
  const scope = f && Object.keys(f).some((k) => (f as any)[k]) ? `${viewer}|${JSON.stringify(Object.entries(f).filter(([, v]) => v).sort())}` : viewer;
  const w = filterSql(f);
  const ws = filterSql(f, "s");
  const inScope = w.sql ? ` AND to_session_id IN (SELECT session_id FROM sessions s WHERE 1 = 1${ws.sql})` : "";
  viewer = scope;
  return tx(db, () => {
    const row = stmt(db, "SELECT last_brief_at FROM brief_watermarks WHERE viewer_key = ?").get(viewer) as { last_brief_at: number } | undefined;
    stmt(db, "INSERT INTO brief_watermarks (viewer_key, last_brief_at) VALUES (?,?) ON CONFLICT DO UPDATE SET last_brief_at = excluded.last_brief_at").run(viewer, now);
    if (!row) return null;
    const since = row.last_brief_at;
    const commits: unknown[] = [];
    for (const r of stmt(db, `SELECT workstream_id, git_milestones_json FROM exec_spans WHERE milestone_at > ? AND milestone_at <= ?${w.sql} ORDER BY milestone_at DESC LIMIT 10`).all(since, now, ...w.args) as any[]) {
      for (const m of (JSON.parse(r.git_milestones_json ?? "[]") as any[]).reverse()) {
        if (m.at > since && commits.length < 5) commits.push({ workstream_id: r.workstream_id, sha: String(m.sha).slice(0, 12), subject: untrusted("exec_log", m.subject) });
      }
    }
    // A recovery is historical evidence. Only call it passing while the
    // scoped workstream still has a successful check after its latest edit.
    const recoveries = stmt(db, `SELECT workstream_id, MAX(ended_at) AS recovered_at FROM exec_spans
      WHERE ended_at > ? AND ended_at <= ? AND close_reason = 'tests_passed_after_failures'${w.sql}
      GROUP BY workstream_id ORDER BY recovered_at DESC, workstream_id LIMIT 5`).all(since, now, ...w.args) as {
        workstream_id: string; recovered_at: number;
      }[];
    const passing = recoveries.flatMap(({ workstream_id, recovered_at }) => {
      const where = { sql: `workstream_id = ?${w.sql}`, args: [workstream_id, ...w.args] };
      // The viewer window includes now. Verification uses an exclusive end.
      const window = { from: recovered_at, to: now + 1, label: "since recovery" };
      const { state, last_check } = verificationFor(db, where, window, now);
      if (!last_check?.span_id || last_check.status !== "ok") return [];
      // With no code edits since recovery the window is idle even after a pass.
      if (state !== "idle" && state !== "check_passed") return [];
      const tail = checkOutcomeTail(db, last_check.span_id);
      return [{ workstream_id, span_id: last_check.span_id, ...(tail ? { outcome_tail: untrusted("exec_log", tail) } : {}) }];
    });
    const failing = (stmt(db, `SELECT workstream_id, span_id, failure_onset_event_id, outcome_tail FROM exec_spans WHERE ended_at > ? AND ended_at <= ? AND status = 'failing'${w.sql} ORDER BY ended_at DESC LIMIT 5`).all(since, now, ...w.args) as any[])
      .map((r) => ({ workstream_id: r.workstream_id, span_id: r.span_id, failure_onset_event_id: r.failure_onset_event_id, ...(r.outcome_tail ? { outcome_tail: untrusted("exec_log", r.outcome_tail) } : {}) }));
    const idle = (stmt(db, `SELECT session_id, workstream_id FROM sessions WHERE idle_since > ? AND idle_since <= ? AND status NOT IN ('paused','waiting_for_input')${w.sql} ORDER BY idle_since DESC LIMIT 5`).all(since, now, ...w.args) as any[]).map((r) => ({ ...r }));
    const delivered = (stmt(db, `SELECT message_id, to_session_id, mode, delivery_channel, delivery_state FROM mailbox_messages WHERE delivered_at > ? AND delivered_at <= ?${inScope} ORDER BY delivered_at DESC LIMIT 5`).all(since, now, ...(inScope ? ws.args : [])) as any[]).map((r) => ({ ...r }));
    if (!commits.length && !passing.length && !failing.length && !idle.length && !delivered.length) return null;
    return {
      since: iso(since),
      ...(commits.length ? { commits } : {}),
      ...(passing.length ? { now_passing: passing } : {}),
      ...(failing.length ? { now_failing: failing } : {}),
      ...(idle.length ? { went_idle: idle } : {}),
      ...(delivered.length ? { steers_delivered: delivered } : {}),
    };
  });
}

export function brief(db: Db, input: BriefInput = {}, now = Date.now()): Record<string, unknown> {
  const win = resolveWindow(input.window ?? "24h", now);
  const include = new Set(input.include?.length ? input.include : ALL_SECTIONS);
  const groupBy: GroupBy = input.group_by ?? "project";
  if (!GROUP_COL[groupBy]) throw new Error(`invalid group_by "${groupBy}"`);
  // A folder resolves to its project (or workstream) so a workspace-scoped caller needs no project_id.
  const f = resolveCwd(db, input.filter, now);
  const out: Record<string, unknown> = {
    window: { label: win.label, from: iso(win.from), to: iso(win.to) },
    generated_at: iso(now),
    ...(input.filter?.cwd ? { resolved_filter: f } : {}),
  };
  // Raw rows older than the retention window are gone; say how the window was answered there.
  const rawFrom = rawCompleteSince(db);
  if (rawFrom != null && win.from < rawFrom) {
    out.coverage = f?.session_id
      ? { raw_complete_since: iso(rawFrom), note: "session-filtered counts before raw_complete_since are incomplete (raw events expired; daily rollups are not per session)" }
      : { raw_complete_since: iso(rawFrom), note: "execution counts before raw_complete_since come from daily rollups, rounded out to whole UTC days; spend is exact" };
  }
  if (include.has("summary")) out.summary = summarySection(db, win, f, now);
  if (include.has("since_last_brief")) {
    const delta = sinceLastBrief(db, input.viewer ?? "default", now, f);
    if (delta) out.since_last_brief = delta;
  }
  if (include.has("attention")) {
    const items: Attention[] = allAttention(db, win, f, now, detectorConfig());
    // At most 4 of any one type (8 for what waits on the person), so a burst of spin loops cannot hide a waiting
    // worker or a collision. Waiting items come first and fill at most 8 of the 12 places.
    const perType = new Map<string, number>();
    const picked: Attention[] = [];
    const more: Record<string, number> = {};
    for (const a of items) {
      const n = perType.get(a.type) ?? 0;
      // What waits on the person leads the brief and gets more room: someone running many background jobs has many asks.
      const cap = a.type === "waiting_for_input" ? LIMITS.waiting_for_input : a.type === "spend_spike" ? LIMITS.spend_spike : a.type === "promote_to_asset" ? LIMITS.promote_to_asset : LIMITS.attention_per_type;
      if (n < cap && picked.length < LIMITS.attention) {
        picked.push(a);
        perType.set(a.type, n + 1);
      } else more[a.type] = (more[a.type] ?? 0) + 1;
    }
    out.attention = picked;
    if (Object.keys(more).length) out.attention_more = more;
  }
  if (include.has("workstreams")) {
    const g = groupsSection(db, win, f, groupBy, now);
    out.group_by = groupBy;
    out.workstreams = g.groups;
    if (g.more) out.workstreams_more = g.more;
    // Recently active workstreams no project claims yet (classify with align_project when no key is configured).
    if (!f?.project_id || f.project_id === UNCLASSIFIED) {
      const pending = unclassified(db, now, 5);
      if (pending.length) out.unclassified_workstreams = pending.map((u) => u.workstream_id);
    }
  }
  if (include.has("steering_changes")) out.steering_changes = steeringChanges(db, win, f);
  if (include.has("pending_deliveries")) out.pending_deliveries = pendingDeliveries(db, f);
  // Before the budget, so the envelopes count toward it.
  return fitBudget(envelopeResult(out));
}
