import { stmt } from "../db/open.ts";
// Deterministic attention detectors. Each returns bounded rows; nothing here calls a model.
import type { Db } from "../db/open.ts";
import { DAY, HOUR, iso, MIN, type ResolvedWindow } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import { isConnectionCode, PROVIDER_ERROR_TOOL } from "../spend/events.ts";
import { CWD_SESSIONS, cwdArgs, filterSql, normalizeDir, type Filter } from "./filter.ts";
import { snapshotDrift } from "./steering.ts";
import { stallText } from "./status.ts";

export type Severity = "high" | "medium" | "low";
export type AttentionType =
  | "waiting_for_input"
  | "guardrail_violation"
  | "spin_loop"
  | "file_collision"
  | "steering_drift"
  | "stalled_session"
  | "spend_spike"
  | "promote_to_asset"
  | "quota_or_overload";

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

/** Sessions caught in a loop, one item each: the newest looping span, with the events and spend of all of them. */
export function spinLoops(db: Db, win: ResolvedWindow, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const w = filterSql(f);
  const rows = stmt(db,
      `SELECT span_id, session_id, workstream_id, started_at, ended_at, waste_reason, cost_micros, pricing_basis, event_count
       FROM exec_spans WHERE is_waste = 1 AND ended_at >= ? AND started_at < ?${w.sql} ORDER BY ended_at DESC LIMIT 1000`,
    )
    .all(win.from, win.to, ...w.args) as any[];
  const bySession = new Map<string, any>();
  for (const r of rows) {
    const s = bySession.get(r.session_id);
    if (!s) bySession.set(r.session_id, { ...r, spans: 1 });
    else {
      s.spans++;
      s.event_count += r.event_count;
      if (r.cost_micros != null) s.cost_micros = (s.cost_micros ?? 0) + r.cost_micros;
      if (r.pricing_basis === "unpriced") s.pricing_basis = "unpriced";
    }
  }
  return [...bySession.values()].slice(0, cfg.per_detector_limit).map((r) => ({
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
      ...(r.spans > 1 ? { spans: r.spans } : {}),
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

export interface Stall { session_id: string | null; workstream_id: string | null; mission_id: string | null; cwd: string | null; since: string; reason: string; text: string }

/** A stall as `--json` prints it, or null. */
export const stallJson = (s: Stall | undefined): { session_id: string | null; since: string; reason: string } | null =>
  s ? { session_id: s.session_id, since: s.since, reason: s.reason } : null;

/** Every stall the brief would report at `now` (stalledSessions, without its short limit), with where the session works. */
export function stallsNow(db: Db, now: number): Stall[] {
  return stalledSessions(db, now, undefined, { ...detectorConfig(), per_detector_limit: 1000 }).map((a) => {
    const s = a.session_id
      ? stmt(db, "SELECT workstream_id, mission_id, cwd FROM sessions WHERE session_id = ?").get(a.session_id) as { workstream_id: string; mission_id: string | null; cwd: string | null } | undefined
      : undefined;
    return {
      session_id: a.session_id ?? null, workstream_id: s?.workstream_id ?? a.workstream_id ?? null, mission_id: s?.mission_id ?? null, cwd: s?.cwd ?? null,
      since: a.ts ?? iso(now)!, reason: String(a.detail.reason), text: stallText(a.detail),
    };
  });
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

// ---- provider usage limits and overloads (spec 5.2.3, PLAN PR 5 task 6) ------------------------------------------------
//
// The rows read here are `control` events with status `error`: "ProviderError" rows the transcript tailer stores for a
// usage limit or a failed model call (workers/tailer.ts providerError, error text "<code> <http status or -> <quota or
// transient>"), and "StopFailure" rows Claude Code's hook stores when a turn ends on an API error (hooks/handler.ts,
// error text = the hook's short error name). Both are read through the partial index ev_control_err. That index holds
// every `control` event with status `error`, and `control` is also the kind of each tool call Align does not classify
// (normalize.ts: update_plan, view_image, Skill and others), so a failed one of those is in the index too. Every
// reader here therefore tells the two apart by tool_name, in SQL (`tool_name IN PROVIDER_ERROR_TOOLS`, as failover.ts
// erroredHarnesses does) before any LIMIT applies, so failed tool calls can never crowd a real provider error out of
// a capped read, and again in JS (classifyProviderError, providerUnavailable). A ledger with no control errors
// answers from an empty index range.

/** How far back the detector looks for failures (PLAN PR 5 task 6: 10 minutes). */
export const QUOTA_WINDOW_MS = 10 * MIN;
/**
 * Separate failures needed before the detector fires. One usage-limit failure is enough: waiting does not cure a usage
 * limit, the provider states when it resets, and Codex reports a limit once per reset time, so a rule of 2 could never
 * fire for it. Overloads and plain rate-limit errors need 2 failures (of either kind) in the window, because one 502 is
 * often gone on the next try.
 */
export const USAGE_LIMIT_MIN_FAILURES = 1;
export const OVERLOAD_MIN_FAILURES = 2;
/** Rows of one session this close to the first row of a failure are that same failure (its hook row and its transcript row). */
export const QUOTA_COLLAPSE_MS = 30_000;
/** At most this many sessions are checked per pass, newest failure first, and this many rows read per session. */
export const QUOTA_SESSIONS_MAX = 50;
const QUOTA_ROWS_MAX = 200;
/** A row stamped slightly ahead of the clock (a transcript's own time) still counts. */
const QUOTA_AHEAD_MS = MIN;
const STOP_FAILURE_TOOL = "StopFailure";

export type ProviderFailure = "usage_limit" | "overload";

/**
 * Errors another harness would not cure, or that are the person's to fix: sign-in, billing, a bad request, and a
 * connection that failed (the machine is offline: every coding app on it is). Never counted.
 */
const NOT_PROVIDER_LOAD = /authentication|unauthori[sz]ed|oauth|billing|credit balance|invalid[_ ]request|permission|not[_ ]found|max_output_tokens|request_too_large|connection|network|offline|unreachable/;
const USAGE_LIMIT_WORDS = /usage[_ ]limit|quota|limit reached|out of usage/;
const OVERLOAD_WORDS = /overloaded|server[_ ]error|rate[_ ]limit|too many requests/;
/**
 * The codes of a transcript row (ProviderError) that say overload with no HTTP status beside them. "server_error" is
 * not one of them: with a 5xx status it counts by the status, and with none it is what a transcript writes for a call
 * that never got an answer (a failed connection), which is not the provider's load.
 */
const OVERLOAD_CODES = /overloaded|rate[_ ]limit|too[_ ]many[_ ]requests/;
const OVERLOAD_STATUS: ReadonlySet<number> = new Set([429, 500, 502, 503, 504, 529]);
const NOT_LOAD_STATUS: ReadonlySet<number> = new Set([400, 401, 402, 403, 404, 413]);

/**
 * What a stored control error says about the provider: a usage limit, an overload (429, 502, 529, "overloaded", and
 * the other 5xx answers, which the StopFailure hook reports under one name, "server_error"), or null for everything
 * else. Authentication, billing, invalid-request and failed-connection errors are never counted, whatever else the
 * text says. A transcript row (ProviderError) is an overload by its HTTP status or by a code that names one
 * (OVERLOAD_CODES); a bare "server_error" with no status is not enough.
 */
export function classifyProviderError(tool_name: string | null | undefined, error: string | null | undefined): ProviderFailure | null {
  const text = typeof error === "string" ? error.trim().toLowerCase() : "";
  if (!text) return null;
  if (tool_name === PROVIDER_ERROR_TOOL) {
    const m = /^([a-z_]{1,40}) (\d{3}|-) (quota|transient)$/.exec(text);
    if (!m) return null;
    const status = m[2] === "-" ? null : Number(m[2]);
    if (NOT_PROVIDER_LOAD.test(m[1]) || (status !== null && NOT_LOAD_STATUS.has(status))) return null;
    if (m[3] === "quota" || USAGE_LIMIT_WORDS.test(m[1])) return "usage_limit";
    return (status !== null && OVERLOAD_STATUS.has(status)) || OVERLOAD_CODES.test(m[1]) ? "overload" : null;
  }
  if (tool_name !== STOP_FAILURE_TOOL) return null;
  if (NOT_PROVIDER_LOAD.test(text)) return null;
  if (USAGE_LIMIT_WORDS.test(text)) return "usage_limit";
  return OVERLOAD_WORDS.test(text) || /\b(?:429|500|502|503|504|529)\b/.test(text) ? "overload" : null;
}

/** The tool names of the rows that report a provider error (the only control errors failover and this detector read). */
export const PROVIDER_ERROR_TOOLS: readonly string[] = Object.freeze([PROVIDER_ERROR_TOOL, STOP_FAILURE_TOOL]);
const CANNOT_SIGN_IN = /authentication|unauthori[sz]ed|oauth|billing|credit balance/;
const CANNOT_SIGN_IN_STATUS: ReadonlySet<number> = new Set([401, 402, 403]);

/**
 * Whether a stored control error says its harness is no place to send work right now: a usage limit or an overload
 * (classifyProviderError), or a sign-in or billing error (a harness that cannot sign in cannot take a mission). False
 * for every other row: a failed tool call that only shares the `control` kind, a bad request, a reply cut at the
 * output limit. Failover reads this to pass a harness over (failover.ts pickTarget).
 */
export function providerUnavailable(tool_name: string | null | undefined, error: string | null | undefined): boolean {
  if (tool_name !== PROVIDER_ERROR_TOOL && tool_name !== STOP_FAILURE_TOOL) return false;
  if (classifyProviderError(tool_name, error) !== null) return true;
  const text = typeof error === "string" ? error.trim().toLowerCase() : "";
  if (!text) return false;
  if (tool_name === PROVIDER_ERROR_TOOL) {
    const m = /^([a-z_]{1,40}) (\d{3}|-) (quota|transient)$/.exec(text);
    return !!m && (CANNOT_SIGN_IN.test(m[1]) || (m[2] !== "-" && CANNOT_SIGN_IN_STATUS.has(Number(m[2]))));
  }
  return CANNOT_SIGN_IN.test(text);
}

/** Whether a transcript row (ProviderError) says the call failed because the connection did (events.ts isConnectionCode). */
function connectionFailure(tool_name: string | null, error: string | null): boolean {
  if (tool_name !== PROVIDER_ERROR_TOOL || typeof error !== "string") return false;
  const m = /^([a-z_]{1,40}) (\d{3}|-) (quota|transient)$/.exec(error.trim().toLowerCase());
  return !!m && isConnectionCode(m[1]);
}

/** The reset time a ProviderError row carries in its args (`{"resets_at": <ms>}`), or null. */
function resetsAtOf(args: string | null): number | null {
  if (!args || !args.includes("resets_at")) return null;
  try {
    const v = (JSON.parse(args) as { resets_at?: unknown } | null)?.resets_at;
    return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/** `AND tool_name IN (?, ?)` over PROVIDER_ERROR_TOOLS: a failed tool call that only shares the `control` kind is never read. */
const PROVIDER_TOOL_SQL = ` AND tool_name IN (${PROVIDER_ERROR_TOOLS.map(() => "?").join(", ")})`;

/**
 * The sessions that have a provider error row (ProviderError or StopFailure) in the last QUOTA_WINDOW_MS, newest
 * first, at most `limit`: the ones worth asking quotaOrOverload about (the watchdog pass and allAttention both start
 * here). One read of ev_control_err. Failed tool calls of other names are left out before the limit, so 50 sessions
 * with a failing update_plan cannot push a usage-limited session off the list.
 */
export function quotaCandidateSessions(db: Db, now: number, f?: Filter, limit = QUOTA_SESSIONS_MAX): string[] {
  if (!Number.isFinite(now)) return [];
  const w = filterSql(f);
  const rows = stmt(db,
    `SELECT session_id, MAX(ts) AS last FROM exec_events INDEXED BY ev_control_err
      WHERE kind = 'control' AND status = 'error' AND ts >= ? AND ts <= ?${PROVIDER_TOOL_SQL}${w.sql}
      GROUP BY session_id ORDER BY last DESC, session_id LIMIT ?`,
  ).all(now - QUOTA_WINDOW_MS, now + QUOTA_AHEAD_MS, ...PROVIDER_ERROR_TOOLS, ...w.args, Math.max(1, Math.min(Math.trunc(limit) || QUOTA_SESSIONS_MAX, 500))) as { session_id: string }[];
  return rows.map((r) => r.session_id);
}

/**
 * A session whose provider refuses it (spec 5.2.3): in the last 10 minutes, one usage-limit failure
 * (USAGE_LIMIT_MIN_FAILURES), or at least 2 separate failures of any kind (OVERLOAD_MIN_FAILURES). Rows less than QUOTA_COLLAPSE_MS after the first
 * row of a failure are that failure seen again (the StopFailure hook and the transcript line of one refused call), so
 * they count once. A failure whose transcript row says the connection failed (the machine was offline) is not counted,
 * and neither is the hook row of that failure. Returns one high item, or null. `detail.reason` is "usage_limit" when
 * any failure in the window was one, else "overload"; `detail.resets_at` is the newest reset time the log gave (ISO),
 * else null.
 */
export function quotaOrOverload(db: Db, session_id: string, now: number): Attention | null {
  if (typeof session_id !== "string" || !session_id || !Number.isFinite(now)) return null;
  const rows = stmt(db,
    `SELECT ts, tool_name, error_summary, args_redacted, harness, workstream_id FROM exec_events INDEXED BY ev_control_err
      WHERE kind = 'control' AND status = 'error' AND ts >= ? AND ts <= ? AND session_id = ?${PROVIDER_TOOL_SQL} ORDER BY ts, event_id LIMIT ?`,
  ).all(now - QUOTA_WINDOW_MS, now + QUOTA_AHEAD_MS, session_id, ...PROVIDER_ERROR_TOOLS, QUOTA_ROWS_MAX) as {
    ts: number; tool_name: string | null; error_summary: string | null; args_redacted: string | null; harness: string; workstream_id: string | null;
  }[];
  const failures: { at: number; last: number; reason: ProviderFailure }[] = [];
  let resets: number | null = null;
  let harness: string | null = null;
  let workstream: string | null = null;
  // The transcript says which failures were a failed connection. The hook reports the same failure under a general
  // name ("server_error"), so the hook row of such a failure (within the collapse window, whichever was stored
  // first) is not counted either.
  const offline = rows.filter((r) => connectionFailure(r.tool_name, r.error_summary)).map((r) => r.ts);
  for (const r of rows) {
    const reason = classifyProviderError(r.tool_name, r.error_summary);
    if (!reason) continue;
    if (r.tool_name === STOP_FAILURE_TOOL && offline.some((at) => Math.abs(r.ts - at) < QUOTA_COLLAPSE_MS)) continue;
    harness = r.harness;
    workstream = r.workstream_id;
    if (reason === "usage_limit") resets = resetsAtOf(r.args_redacted) ?? resets;
    const cur = failures[failures.length - 1];
    if (cur && r.ts - cur.at < QUOTA_COLLAPSE_MS) {
      cur.last = r.ts;
      if (reason === "usage_limit") cur.reason = reason;
    } else failures.push({ at: r.ts, last: r.ts, reason });
  }
  const usage = failures.filter((x) => x.reason === "usage_limit").length;
  if (usage < USAGE_LIMIT_MIN_FAILURES && failures.length < OVERLOAD_MIN_FAILURES) return null;
  return {
    type: "quota_or_overload",
    severity: "high",
    ts: iso(failures[failures.length - 1].last),
    session_id,
    ...(workstream ? { workstream_id: workstream } : {}),
    detail: { harness, reason: usage > 0 ? "usage_limit" : "overload", resets_at: resets === null ? null : iso(resets), failures: failures.length },
  };
}

/** How far back a limit can still hold (a weekly one resets within seven days). */
const LIMIT_LOOKBACK_MS = 8 * DAY;
/** A limit whose reset time no log gave is taken to hold this long, the length of the usual window. */
const LIMIT_UNKNOWN_MS = 5 * HOUR;

export interface LimitHold {
  session_id: string;
  /** When the provider last refused the session. */
  at: number;
  resets_at: number | null;
}

/**
 * Sessions a usage limit holds now, newest first: the limit has not reset, and the session made no call and got no
 * answer from its model since it was refused.
 */
export function limitedSessions(db: Db, now: number, f?: Filter): LimitHold[] {
  const w = filterSql(f);
  const rows = stmt(db,
    `SELECT session_id, ts, tool_name, error_summary, args_redacted FROM exec_events INDEXED BY ev_control_err
      WHERE kind = 'control' AND status = 'error' AND ts >= ? AND ts <= ?${PROVIDER_TOOL_SQL}${w.sql} ORDER BY ts DESC LIMIT 1000`,
  ).all(now - LIMIT_LOOKBACK_MS, now + QUOTA_AHEAD_MS, ...PROVIDER_ERROR_TOOLS, ...w.args) as { session_id: string; ts: number; tool_name: string | null; error_summary: string | null; args_redacted: string | null }[];
  const held = new Map<string, LimitHold>();
  for (const r of rows) {
    if (classifyProviderError(r.tool_name, r.error_summary) !== "usage_limit") continue;
    const h = held.get(r.session_id) ?? { session_id: r.session_id, at: r.ts, resets_at: null };
    // The hook and the log line of one refusal are two rows, and only the log line has the time.
    if (h.at - r.ts < QUOTA_COLLAPSE_MS) h.resets_at ??= resetsAtOf(r.args_redacted);
    held.set(r.session_id, h);
  }
  return [...held.values()].filter((h) => now < (h.resets_at ?? h.at + LIMIT_UNKNOWN_MS) && !workedSince(db, h.session_id, h.at));
}

/** A subagent's call or answer may have been on its way when the session was refused, so it counts only a moment later. */
function workedSince(db: Db, session_id: string, at: number): boolean {
  const args = [session_id, at, at + QUOTA_COLLAPSE_MS];
  return stmt(db, "SELECT 1 FROM spend_events WHERE session_id = ? AND ts > ? AND (query_source = 'main' OR ts > ?) LIMIT 1").get(...args) !== undefined
    || stmt(db, "SELECT 1 FROM exec_events INDEXED BY ev_session_ts WHERE session_id = ? AND ts > ? AND (subagent_id IS NULL OR ts > ?) AND kind NOT IN ('control','steer_delivered') LIMIT 1").get(...args) !== undefined;
}

/**
 * quotaOrOverload for every candidate session (quotaCandidateSessions), within the filter. A usage limit stays listed,
 * at medium severity after the first minutes, until the session works again or the limit resets.
 */
export function quotaOrOverloadItems(db: Db, now: number, f: Filter | undefined, cfg: DetectorConfig): Attention[] {
  const held = limitedSessions(db, now, f);
  const out: Attention[] = [];
  for (const id of quotaCandidateSessions(db, now, f)) {
    const item = quotaOrOverload(db, id, now);
    if (item && (item.detail.reason !== "usage_limit" || held.some((h) => h.session_id === id))) out.push(item);
  }
  for (const h of held) {
    const item = out.some((o) => o.session_id === h.session_id) ? null : quotaOrOverload(db, h.session_id, h.at);
    if (item) out.push({ ...item, severity: "medium" });
  }
  return out.slice(0, cfg.per_detector_limit);
}

export function allAttention(db: Db, win: ResolvedWindow, f: Filter | undefined, now: number, cfg = detectorConfig()): Attention[] {
  const refused = quotaOrOverloadItems(db, now, f, cfg);
  // A job that `claude agents` calls held by a limit is one item: the one that knows when the limit resets.
  const limited = new Set(refused.filter((a) => a.detail.reason === "usage_limit").map((a) => a.session_id));
  const items = [
    ...waitingForInput(db, f, cfg, now),
    ...blockedSessions(db, now, f, cfg).filter((a) => a.detail.kind !== "blocked_limit" || !limited.has(a.session_id)),
    ...guardrailViolations(db, win, f, cfg),
    ...spinLoops(db, win, f, cfg),
    ...fileCollisions(db, win, f, cfg),
    ...steeringDrift(db, win, f, cfg),
    ...stalledSessions(db, now, f, cfg),
    ...spendSpikes(db, win, f, cfg),
    ...(f?.session_id ? [] : promoteToAsset(db, now, cfg, f)),
    // Last, so a ledger with no control errors gives the same list in the same order as before.
    ...refused,
  ];
  return items.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (b.ts ?? "").localeCompare(a.ts ?? ""));
}
