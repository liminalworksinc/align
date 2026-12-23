import { stmt } from "../db/open.ts";
// Deterministic attention detectors. Each returns bounded rows; nothing here calls a model.
import type { Db } from "../db/open.ts";
import { iso, MIN, type ResolvedWindow } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import { CWD_SESSIONS, cwdArgs, filterSql, normalizeDir, type Filter } from "./filter.ts";
import { snapshotDrift } from "./steering.ts";

export type Severity = "high" | "medium" | "low";
export type AttentionType =
  | "waiting_for_input"
  | "guardrail_violation"
  | "spin_loop"
  | "file_collision"
  | "steering_drift"
  | "stalled_session"
  | "spend_spike"
  | "promote_to_asset";

export interface Attention {
  type: AttentionType;
  severity: Severity;
  ts: string | null;
  session_id?: string;
  sessions?: string[];
  workstream_id?: string;
  detail: Record<string, unknown>;
}

export interface DetectorConfig {
  spend_spike_micros: number;
  spend_spike_window_ms: number;
  collision_window_ms: number;
  stall_ms: number;
  per_detector_limit: number;
}

export function detectorConfig(env: NodeJS.ProcessEnv = process.env): DetectorConfig {
  const usd = Number(env.ALIGN_SPEND_SPIKE_USD);
  return {
    // $25 in 30 minutes: a busy Opus session routinely spends $5-10 in that time, which is not news.
    spend_spike_micros: Math.round((Number.isFinite(usd) && usd > 0 ? usd : 25) * 1_000_000),
    spend_spike_window_ms: 30 * MIN,
    collision_window_ms: 30 * MIN,
    stall_ms: 10 * MIN,
    per_detector_limit: 20,
  };
}

const LIVE = "('active','waiting_for_input','paused','idle')";

/** 72 hours: a question asked before a weekend is still current after it. */
export const QUIET_QUESTION_MS = 72 * 60 * MIN;

/**
 * Whether an open escalation is quiet: asked over 72 hours ago, by a session that has done nothing since, and not
 * reported blocked by the last `claude agents` probes. Age never closes a question, because no event tells a session
 * that ended from one still waiting. A quiet one stays listed, at low severity and after all current ones, and is
 * counted apart from what waits on the person.
 */
export function quietQuestion(now: number): { sql: string; args: number[] } {
  return {
    sql: `(escalations.created_at < ? AND NOT EXISTS (SELECT 1 FROM sessions qs WHERE qs.session_id = escalations.session_id AND qs.last_active_at >= ?)
      AND NOT EXISTS (SELECT 1 FROM agent_blocked qb WHERE qb.session_id = escalations.session_id AND qb.seen_at >= ?))`,
    args: [now - QUIET_QUESTION_MS, now - QUIET_QUESTION_MS, now - BLOCKED_FRESH_MS],
  };
}

export function waitingForInput(db: Db, f: Filter | undefined, cfg: DetectorConfig, now = Date.now()): Attention[] {
  const w = filterSql(f, "", ["repo_root"]);
  const quiet = quietQuestion(now);
  const rows = stmt(db, `SELECT *, ${quiet.sql} AS quiet, (SELECT last_active_at FROM sessions s WHERE s.session_id = escalations.session_id) AS last_active_at
      FROM escalations WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?)${w.sql} ORDER BY kind = 'owner_question', quiet, created_at DESC LIMIT ?`)
    .all(...quiet.args, now, ...w.args, cfg.per_detector_limit) as any[];
  return rows.map((r) => (r.kind === "owner_question" ? {
    // Nothing here waits on the person at this computer: the goal's owner answers it in the workspace.
    type: "waiting_for_input",
    severity: "low",
    ts: iso(r.created_at),
    session_id: r.session_id,
    workstream_id: r.workstream_id,
    detail: {
      escalation_id: r.escalation_id,
      kind: r.kind,
      harness: r.harness,
      question: untrusted(`escalation:${r.escalation_id}`, String(r.question_text).slice(0, 600)),
      options: [],
      question_id: r.question_id,
      expires_at: iso(r.expires_at),
      hint: "asked of the goal's owner, who answers in the workspace; the session goes on meanwhile",
    },
  } : {
    type: "waiting_for_input",
    severity: r.quiet ? "low" : "high",
    ts: iso(r.created_at),
    session_id: r.session_id,
    workstream_id: r.workstream_id,
    detail: {
      escalation_id: r.escalation_id,
      kind: r.kind,
      harness: r.harness,
      question: untrusted(`escalation:${r.escalation_id}`, String(r.question_text).slice(0, 600)),
      options: r.options_json ? (JSON.parse(r.options_json) as unknown[]).slice(0, 6) : [],
      ...(r.quiet
        ? { quiet_days: Math.floor((now - Math.max(r.created_at, r.last_active_at ?? 0)) / 86_400_000), hint: "never answered, and the session has been silent since; it may have ended. Open the session to answer it" }
        : {}),
    },
  }));
}

/** agent_blocked rows the last probes confirmed (see probeBlockedSessions); older rows are not reported. */
export const BLOCKED_FRESH_MS = 10 * MIN;

/**
 * Claude Code sessions that `claude agents` reports as blocked and that have no open escalation of their own. One that
 * states what it needs of the person is high. One held by a usage or rate limit, or that states nothing, is low and
 * says so, so neither poses as a decision.
 */
/**
 * A filter over agent_blocked (alias b). The table carries session_id, harness and workstream_id itself; a folder or
 * repository filter also matches the folder `claude agents` reported for the session (b.cwd), because a blocked
 * session the ledger never saw has no sessions row to resolve through.
 */
export function blockedFilterSql(f: Filter | undefined): { sql: string; args: string[] } {
  const { cwd, repo_root, ...rest } = f ?? {};
  const base = filterSql(rest, "b");
  const under = "b.cwd = ? OR substr(b.cwd, 1, length(?) + 1) = ? || '/'";
  let sql = base.sql;
  const args = [...base.args];
  if (typeof repo_root === "string" && repo_root) {
    sql += ` AND (b.session_id IN (SELECT session_id FROM sessions WHERE repo_root = ?) OR ${under})`;
    args.push(repo_root, repo_root, repo_root, repo_root);
  }
  if (typeof cwd === "string" && cwd) {
    const dir = normalizeDir(cwd);
    sql += ` AND (b.session_id IN (${CWD_SESSIONS}) OR ${under})`;
    args.push(...cwdArgs(dir), dir, dir, dir);
  }
  return { sql, args };
}

export function blockedSessions(db: Db, now: number, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = blockedFilterSql(f);
  const rows = stmt(db,
      `SELECT b.* FROM agent_blocked b WHERE b.seen_at >= ?
         AND NOT EXISTS (SELECT 1 FROM escalations e WHERE e.session_id = b.session_id AND e.status = 'open' AND e.kind <> 'owner_question')${w.sql}
       ORDER BY (b.ask_kind NOT IN ('needs_input','question')), (b.ask_kind = 'unstated'), b.first_seen_at DESC LIMIT ?`,
    )
    .all(now - BLOCKED_FRESH_MS, ...w.args, cfg.per_detector_limit) as any[];
  return rows.map((r) => {
    const asks = r.ask && (r.ask_kind === "needs_input" || r.ask_kind === "question");
    return {
      type: "waiting_for_input" as const,
      severity: asks ? ("high" as const) : ("low" as const),
      ts: iso(r.first_seen_at),
      session_id: r.session_id,
      ...(r.workstream_id ? { workstream_id: r.workstream_id } : {}),
      detail: {
        kind: `blocked_${asks ? r.ask_kind : r.ask_kind === "limit" ? "limit" : "unstated"}`,
        harness: r.harness,
        source: "claude agents",
        ...(r.name ? { name: untrusted("session_name", String(r.name)) } : {}),
        question: asks ? untrusted(`blocked:${r.session_id}`, String(r.ask)) : null,
        ...(asks ? {} : r.ask_kind === "limit" && r.ask
          ? { reason: untrusted(`blocked:${r.session_id}`, String(r.ask)), hint: "held by a usage or rate limit, not by a decision" }
          : { hint: "blocked, reason not stated; open the session to see" }),
        options: [],
      },
    };
  });
}

export function guardrailViolations(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = filterSql(f, "h", ["harness"]);
  const rows = stmt(db,
      `SELECT h.guardrail_id, h.session_id, h.workstream_id, h.enforcement, g.rule_type, g.label,
              COUNT(*) AS hits, SUM(h.decision = 'blocked') AS blocked, MAX(h.ts) AS last_ts,
              (SELECT target FROM guardrail_hits h2 WHERE h2.guardrail_id = h.guardrail_id AND h2.session_id = h.session_id ORDER BY h2.ts DESC LIMIT 1) AS last_target
       FROM guardrail_hits h JOIN guardrails g USING (guardrail_id)
       WHERE h.ts >= ? AND h.ts < ?${w.sql}
       GROUP BY h.guardrail_id, h.session_id ORDER BY last_ts DESC LIMIT ?`,
    )
    .all(win.from, win.to, ...w.args, cfg.per_detector_limit) as any[];
  return rows.map((r) => ({
    type: "guardrail_violation",
    severity: "high",
    ts: iso(r.last_ts),
    session_id: r.session_id,
    workstream_id: r.workstream_id,
    detail: {
      guardrail_id: r.guardrail_id,
      rule_type: r.rule_type,
      label: r.label,
      enforcement: r.enforcement,
      hits: r.hits,
      blocked: r.blocked,
      last_target: r.last_target ? untrusted("exec_log", r.last_target) : null,
    },
  }));
}

export function spinLoops(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = filterSql(f);
  const rows = stmt(db,
      `SELECT span_id, session_id, workstream_id, started_at, ended_at, waste_reason, cost_micros, pricing_basis, event_count
       FROM exec_spans WHERE is_waste = 1 AND ended_at >= ? AND started_at < ?${w.sql} ORDER BY ended_at DESC LIMIT ?`,
    )
    .all(win.from, win.to, ...w.args, cfg.per_detector_limit) as any[];
  return rows.map((r) => ({
    type: "spin_loop",
    severity: "high",
    ts: iso(r.ended_at),
    session_id: r.session_id,
    workstream_id: r.workstream_id,
    detail: {
      span_id: r.span_id,
      reason: untrusted("exec_log", r.waste_reason ?? ""),
      events: r.event_count,
      cost_usd: r.cost_micros == null ? null : r.cost_micros / 1e6,
      pricing_basis: r.pricing_basis,
    },
  }));
}

/** Session filter clause for tables that reference sessions by id in `cols` (e.g. both sides of a collision). */
function sessionScoped(f: Filter | undefined, cols: string[]): { sql: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  if (f?.session_id) {
    parts.push(`(${cols.map((c) => `${c} = ?`).join(" OR ")})`);
    args.push(...cols.map(() => f.session_id as string));
  }
  for (const k of ["workstream_id", "harness", "repo_root"] as const) {
    const v = f?.[k];
    if (!v) continue;
    parts.push(`(${cols.map((c) => `${c} IN (SELECT session_id FROM sessions WHERE ${k} = ?)`).join(" OR ")})`);
    args.push(...cols.map(() => v));
  }
  return { sql: parts.length ? " AND " + parts.join(" AND ") : "", args };
}

export function fileCollisions(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig, liveOnly = true): Attention[] {
  // Pairs are recorded at ingest (rollup.detectCollision); here we only read the ones active in the window.
  const w = sessionScoped(f, ["c.session_a", "c.session_b"]);
  const live = liveOnly
    ? ` AND EXISTS (SELECT 1 FROM sessions sa WHERE sa.session_id = c.session_a AND sa.status IN ${LIVE})
        AND EXISTS (SELECT 1 FROM sessions sb WHERE sb.session_id = c.session_b AND sb.status IN ${LIVE})`
    : "";
  const rows = stmt(db,
      `SELECT c.repo_root, c.target, c.session_a, c.session_b, c.workstream_id, c.last_ts, c.edits FROM collisions c
       WHERE c.last_ts >= ? AND c.first_ts < ?${live}${w.sql} ORDER BY c.last_ts DESC LIMIT 500`,
    )
    .all(win.from, win.to, ...w.args) as any[];
  const byFile = new Map<string, { repo_root: string; target: string; sessions: Set<string>; workstreams: Set<string>; last: number; edits: number }>();
  for (const r of rows) {
    const key = `${r.repo_root}\u0000${r.target}`;
    const cur = byFile.get(key) ?? { repo_root: r.repo_root, target: r.target, sessions: new Set(), workstreams: new Set(), last: 0, edits: 0 };
    cur.sessions.add(r.session_a).add(r.session_b);
    if (r.workstream_id) cur.workstreams.add(r.workstream_id);
    cur.last = Math.max(cur.last, r.last_ts);
    cur.edits += r.edits;
    byFile.set(key, cur);
  }
  return [...byFile.values()]
    .sort((a, b) => b.last - a.last)
    .slice(0, cfg.per_detector_limit)
    .map((c) => ({
      type: "file_collision" as const,
      severity: "high" as const,
      ts: iso(c.last),
      sessions: [...c.sessions].sort(),
      workstream_id: [...c.workstreams][0],
      detail: { repo_root: c.repo_root, file: untrusted("exec_log", c.target), edits: c.edits, ...(c.workstreams.size > 1 ? { workstreams: [...c.workstreams] } : {}) },
    }));
}

export function steeringDrift(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = filterSql(f, "s");
  const rows = stmt(db,
      `SELECT s.session_id, s.workstream_id, s.current_steering_id, s.last_active_at, ss.sources_json
       FROM sessions s JOIN steering_snapshots ss ON ss.snapshot_id = s.current_steering_id
       WHERE s.status IN ('active','waiting_for_input','paused') AND s.last_active_at >= ?${w.sql}
       ORDER BY s.last_active_at DESC LIMIT 200`,
    )
    .all(win.from, ...w.args) as any[];
  const bySnapshot = new Map<string, ReturnType<typeof snapshotDrift>>();
  const out: Attention[] = [];
  for (const r of rows) {
    let drift = bySnapshot.get(r.current_steering_id);
    if (!drift) bySnapshot.set(r.current_steering_id, (drift = snapshotDrift(r.sources_json)));
    if (!drift.length) continue;
    out.push({
      type: "steering_drift",
      severity: "medium",
      ts: iso(r.last_active_at),
      session_id: r.session_id,
      workstream_id: r.workstream_id,
      detail: {
        snapshot_id: r.current_steering_id,
        changed: drift.slice(0, 5).map((d) => ({ label: d.label, path: d.path, snapshot_sha256: d.snapshot_sha256.slice(0, 12), disk_sha256: d.disk_sha256?.slice(0, 12) ?? "missing" })),
      },
    });
    if (out.length >= cfg.per_detector_limit) break;
  }
  return out;
}

export function stalledSessions(db: Db, now: number, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = filterSql(f, "s");
  const calls = stmt(db,
      `SELECT g.*, (SELECT tool_name FROM exec_events e WHERE e.event_id = g.first_event) AS tool_name FROM (
         SELECT o.session_id, s.workstream_id, MIN(o.ts) AS since, COUNT(*) AS n, MIN(o.event_id) AS first_event
         FROM open_calls o JOIN sessions s USING (session_id)
         WHERE o.ts < ? AND s.status IN ('active','waiting_for_input')${w.sql}
         GROUP BY o.session_id ORDER BY since LIMIT ?) g`,
    )
    .all(now - cfg.stall_ms, ...w.args, cfg.per_detector_limit) as any[];
  const out: Attention[] = calls.map((r) => ({
    type: "stalled_session",
    severity: "medium",
    ts: iso(r.since),
    session_id: r.session_id,
    workstream_id: r.workstream_id,
    detail: { reason: "tool_call_open", open_calls: r.n, oldest_tool: r.tool_name, minutes: Math.round((now - r.since) / MIN) },
  }));
  // Busy by `claude agents` (probed by align-d in the last 5 minutes) but silent for 15 minutes, with no open call:
  // a turn wedged mid-tool, e.g. after an auto-compact while a background job hangs.
  const busy = stmt(db,
      `SELECT s.session_id, s.workstream_id, s.last_active_at FROM sessions s
       WHERE s.agent_busy_at >= ? AND s.last_active_at < ? AND s.status IN ('active','waiting_for_input')
         AND NOT EXISTS (SELECT 1 FROM open_calls o WHERE o.session_id = s.session_id)${w.sql}
       ORDER BY s.last_active_at LIMIT ?`,
    )
    .all(now - 5 * MIN, now - 15 * MIN, ...w.args, cfg.per_detector_limit) as any[];
  for (const r of busy) {
    out.push({
      type: "stalled_session",
      severity: "medium",
      ts: iso(r.last_active_at),
      session_id: r.session_id,
      workstream_id: r.workstream_id,
      detail: { reason: "busy_without_events", minutes: Math.round((now - r.last_active_at) / MIN), hint: "claude agents reports it busy; check the session, mid_turn_interrupt cannot reach a turn that makes no tool calls" },
    });
  }
  const mail = stmt(db,
      `SELECT m.message_id, m.to_session_id, m.to_workstream_id, m.created_at FROM mailbox_messages m
       WHERE m.status = 'pending' AND m.mode = 'mid_turn_interrupt' AND m.created_at < ? ORDER BY m.created_at LIMIT ?`,
    )
    .all(now - cfg.stall_ms, cfg.per_detector_limit) as any[];
  for (const m of mail) {
    if (f?.session_id && m.to_session_id !== f.session_id) continue;
    if (f?.workstream_id && m.to_workstream_id && m.to_workstream_id !== f.workstream_id) continue;
    out.push({
      type: "stalled_session",
      severity: "medium",
      ts: iso(m.created_at),
      session_id: m.to_session_id ?? undefined,
      workstream_id: m.to_workstream_id ?? undefined,
      detail: { reason: "interrupt_undelivered", message_id: m.message_id, minutes: Math.round((now - m.created_at) / MIN) },
    });
  }
  return out.slice(0, cfg.per_detector_limit);
}

export function spendSpikes(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  // Both signals are computed at write time: spend_alerts when a request lands (trailing 30m session sum over the
  // threshold), spike_ratio when spend attaches to a span (over 3x the workstream's recent median span cost).
  const w = filterSql(f);
  const sessions = stmt(db,
      `SELECT session_id, workstream_id, MAX(sum_30m_micros) AS peak, MAX(ts) AS last_ts, MAX(threshold_micros) AS threshold FROM spend_alerts
       WHERE ts >= ? AND ts < ?${w.sql} GROUP BY session_id ORDER BY peak DESC LIMIT ?`,
    )
    .all(win.from, win.to, ...w.args, cfg.per_detector_limit) as any[];
  const out: Attention[] = sessions.map((r) => ({
    type: "spend_spike",
    severity: "medium",
    ts: iso(r.last_ts),
    session_id: r.session_id,
    workstream_id: r.workstream_id ?? undefined,
    detail: { reason: "session_30m_over_threshold", peak_30m_usd: r.peak / 1e6, threshold_usd: r.threshold / 1e6 },
  }));
  const spans = stmt(db,
      `SELECT span_id, session_id, workstream_id, cost_micros, spike_ratio, spike_median_micros, ended_at FROM exec_spans
       WHERE spike_ratio IS NOT NULL AND ended_at >= ? AND started_at < ?${w.sql} ORDER BY cost_micros DESC LIMIT ?`,
    )
    .all(win.from, win.to, ...w.args, cfg.per_detector_limit) as any[];
  for (const s of spans) {
    out.push({
      type: "spend_spike",
      severity: "medium",
      ts: iso(s.ended_at),
      session_id: s.session_id,
      workstream_id: s.workstream_id,
      detail: { reason: "span_over_3x_workstream_median", span_id: s.span_id, cost_usd: s.cost_micros / 1e6, median_usd: s.spike_median_micros / 1e6, ratio: s.spike_ratio },
    });
  }
  return out.slice(0, cfg.per_detector_limit);
}

const SEV: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Four or more steering messages delivered to the same project (or unclassified workstream) within 7 days, or two or
 * more mid-turn corrections (advisory or interrupt), not as answers to a worker's question, suggest a recurring
 * correction worth making permanent (a guardrail or AGENTS.md rule). Planned hand-offs (next_turn, stop_gate) alone
 * need twice as many: a run of distinct next-step specs is not a repeated correction.
 */
export function promoteToAsset(db: Db, now: number, cfg: DetectorConfig, f?: Filter): Attention[] {
  const w = filterSql(f, "s");
  const rows = stmt(
    db,
    `SELECT COALESCE(wp.project_id, s.workstream_id) AS k, wp.project_id AS project_id, s.workstream_id AS workstream_id, COUNT(*) AS n, MAX(m.delivered_at) AS last
     FROM mailbox_messages m JOIN sessions s ON s.session_id = m.to_session_id LEFT JOIN workstream_projects wp ON wp.workstream_id = s.workstream_id
     WHERE m.status = 'delivered' AND m.delivered_at >= ? AND m.reply_to_escalation_id IS NULL${w.sql}
     GROUP BY 1 HAVING COUNT(*) >= 4 OR SUM(m.mode IN ('mid_turn_advisory','mid_turn_interrupt')) >= 2 ORDER BY last DESC LIMIT ?`,
  ).all(now - 7 * 86_400_000, ...w.args, cfg.per_detector_limit) as any[];
  return rows.map((r) => ({
    type: "promote_to_asset" as const,
    severity: "low" as const,
    ts: iso(r.last),
    workstream_id: r.workstream_id,
    detail: { ...(r.project_id ? { project_id: r.project_id } : {}), steers_7d: r.n, hint: "recurring steering: consider a guardrail or a rule in AGENTS.md" },
  }));
}

export function allAttention(db: Db, win: ResolvedWindow, f: Filter | undefined, now: number, cfg = detectorConfig()): Attention[] {
  const items = [
    ...waitingForInput(db, f, cfg, now),
    ...blockedSessions(db, now, f, cfg),
    ...guardrailViolations(db, win, f, cfg),
    ...spinLoops(db, win, f, cfg),
    ...fileCollisions(db, win, f, cfg),
    ...steeringDrift(db, win, f, cfg),
    ...stalledSessions(db, now, f, cfg),
    ...spendSpikes(db, win, f, cfg),
    ...(f?.session_id ? [] : promoteToAsset(db, now, cfg, f)),
  ];
  return items.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (b.ts ?? "").localeCompare(a.ts ?? ""));
}
