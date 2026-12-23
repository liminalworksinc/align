// The ten Align MCP tools. Every argument object is validated against its schema before the handler runs. Text that
// came from agent logs, files or prompts is returned inside <untrusted-text> envelopes.
import type { Db } from "../db/open.ts";
import { brief } from "../engine/brief.ts";
import { fileCollisions, detectorConfig } from "../engine/detectors.ts";
import { filterSql, projectSql, resolveCwd, type Filter } from "../engine/filter.ts";
import { refreshBlockRecord } from "../engine/block-record.ts";
import { addGuardrail, checkGuardrails, listGuardrails, removeGuardrail, type AddGuardrailInput, type GuardrailRow } from "../engine/guardrails.ts";
import { ingestEvent, touchSession, KINDS } from "../engine/ingest.ts";
import { control, drain, formatMessages, guardrailContext, latchFor, openEscalation, peerLabels, steer, type MessageRow, type Mode, type SteerInput } from "../engine/mailbox.ts";
import { partialFields } from "../engine/status.ts";
import { diffBlobs, snapshotDrift } from "../engine/steering.ts";
import { iso, resolveWindow, WINDOW_PATTERN, type WindowSpec } from "../time.ts";
import { autoClassify, warmCommonRoots, bind, createProject, listProjects, merge, renameProject, setAutoClassify, unclassified } from "../engine/projects.ts";
import { pushWithin, type Receipt, type WakeDeps } from "../engine/wake.ts";
import { rawCompleteSince } from "../engine/retention.ts";
import { envelopeResult, untrusted } from "../untrusted.ts";
import { NO_PRICE_HELP } from "../spend/overrides.ts";
import { guardrailsOff, GUARDRAILS_OFF } from "../engine/block-record.ts";
import type { Schema } from "./validate.ts";
import { steerSessions, type PushChecks } from "../engine/dispatch.ts";
import type { Actor } from "../engine/confirm.ts";
import { packetHome } from "../engine/handoff.ts";
import { configuredGuardVerifier } from "../engine/mission-guard.ts";
import { dbProofVerifier, homeProofVerifier } from "../engine/modes.ts";

/** Why local log reading is behind or stopped for a window that starts at `fromMs`, or null when it is current. */
export type IngestNote = (fromMs: number, now: number) => string | null;

export interface ToolCtx {
  db: Db;
  home: string | null;
  mcp_session_id: string | null;
  now: number;
  /** Active push transports; null means queue only (hooks deliver). */
  wake?: WakeDeps | null;
  /** A person's command on this computer, run on the ledger itself instead of through an MCP client. */
  localTerminal?: boolean;
  ingestNote?: IngestNote | null;
  /**
   * The folder the calling session works in, when its MCP client was started there and said so (the stdio program
   * does). Null for a client that speaks to the daemon directly.
   */
  session_cwd?: string | null;
  /**
   * align-d's checks before it pushes a peer message (its /wake gate and offer reservations), so the mission tools'
   * pushes stop where the /wake route stops. Absent outside align-d (the CLI and tests queue or pass their own).
   */
  pushChecks?: PushChecks | null;
  /**
   * Who is calling, for the columns that record it (sessions.paused_by, B3) and for align_steer (D50: only a person's
   * steer keeps the supervisor label and every option). Only in-process callers that know set it (align supervise
   * control and steer pass human_cli or agent_cli); a request over MCP cannot, and unset reads as agent_mcp.
   */
  actor?: Actor;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Schema;
  handler: (ctx: ToolCtx, args: any) => unknown | Promise<unknown>;
}

export const WINDOW: Schema = {
  anyOf: [
    { type: "string", pattern: WINDOW_PATTERN, maxLength: 8 },
    { type: "object", properties: { from: { type: "string", minLength: 1 }, to: { type: "string", minLength: 1 } }, required: ["from", "to"], additionalProperties: false },
  ],
};
export const ID: Schema = { type: "string", minLength: 1, maxLength: 512 };
export const FILTER: Schema = {
  type: "object",
  properties: { project_id: ID, session_id: ID, workstream_id: ID, harness: ID, repo_root: ID, cwd: { type: "string", minLength: 1, maxLength: 4096 } },
  additionalProperties: false,
};
const RULE_TYPES = ["deny_git_push", "deny_cmd_pattern", "deny_path_glob", "deny_harness_or_model", "intent_note"];
const GUARDRAIL_SPEC: Schema = {
  type: "object",
  properties: {
    rule_type: { type: "string", enum: RULE_TYPES },
    rule_spec: { type: "object" },
    enforcement: { type: "string", enum: ["observe", "block"] },
    label: { type: "string", maxLength: 200 },
    scope: { type: "string", enum: ["session", "workstream", "repo"] },
    target_id: ID,
  },
  required: ["rule_type"],
  additionalProperties: false,
};

/** So that a reader never takes "no activity" or $0 for a fact while the logs are not all read. */
function ingestNote(ctx: ToolCtx, fromMs: number): { ingest_note?: string } {
  const note = ctx.ingestNote?.(fromMs, ctx.now);
  return note ? { ingest_note: note } : {};
}

const usd = (m: number | null | undefined) => Math.round((m ?? 0) / 100) / 10_000;

export const EXEC_LOG_BUDGET = 12_000;
const FIELD_MAX = 300;
const clip = (v: string) => (v.length > FIELD_MAX ? v.slice(0, FIELD_MAX - 3) + "..." : v);

function eventRow(r: any) {
  return {
    event_id: r.event_id,
    ts: iso(r.ts),
    session_id: r.session_id,
    ...(r.subagent_id ? { subagent_id: r.subagent_id } : {}),
    harness: r.harness,
    workstream_id: r.workstream_id,
    span_id: r.span_id,
    kind: r.kind,
    tool_name: r.tool_name,
    target: r.target == null ? null : untrusted("exec_log", clip(r.target)),
    status: r.status,
    ...(r.exit_code != null ? { exit_code: r.exit_code } : {}),
    ...(r.error_summary ? { error_summary: untrusted("exec_log", clip(r.error_summary)) } : {}),
    ...(r.args_redacted ? { args: untrusted("exec_log", clip(r.args_redacted)) } : {}),
    ...(r.duration_ms != null ? { duration_ms: r.duration_ms } : {}),
    ...(r.file_hash_before || r.file_hash_after ? { file_hash_before: r.file_hash_before?.slice(0, 16) ?? null, file_hash_after: r.file_hash_after?.slice(0, 16) ?? null } : {}),
  };
}

function spanRow(r: any) {
  return {
    span_id: r.span_id, session_id: r.session_id, harness: r.harness, workstream_id: r.workstream_id, kind: r.kind, status: r.status,
    started_at: iso(r.started_at), ended_at: iso(r.ended_at), duration_s: r.duration_s, event_count: r.event_count,
    files_edited: (JSON.parse(r.files_edited_json) as string[]).slice(0, 20).map((f) => untrusted("exec_log", f)), commands_run: r.commands_run, commands_failed: r.commands_failed,
    summary: untrusted("span_summary", r.summary), is_waste: !!r.is_waste, waste_reason: r.waste_reason, cost_usd: r.pricing_basis ? usd(r.cost_micros) : null, pricing_basis: r.pricing_basis,
  };
}

/** The session this MCP client checked in as (align_checkin), or null. */
export function workerSession(ctx: ToolCtx): string | null {
  if (!ctx.mcp_session_id) return null;
  return (ctx.db.prepare("SELECT worker_session_id FROM mcp_clients WHERE mcp_session_id = ?").get(ctx.mcp_session_id) as any)?.worker_session_id ?? null;
}

// ---- Tools ------------------------------------------------------------------------------------------------------

const alignBrief: Tool = {
  name: "align_brief",
  description:
    "Bounded supervisor briefing over a time window (about 1.5-3K tokens even for 30 days): summary counts and spend by pricing basis, attention items (open worker questions, guardrail violations, spin loops, file collisions, steering drift, stalls, spend spikes), per-workstream actual work from execution logs, steering changes and pending deliveries.",
  inputSchema: {
    type: "object",
    properties: {
      window: WINDOW,
      group_by: { type: "string", enum: ["project", "workstream", "repo", "harness"] },
      filter: FILTER,
      include: { type: "array", items: { type: "string", enum: ["summary", "since_last_brief", "attention", "workstreams", "steering_changes", "pending_deliveries"] }, maxItems: 6 },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const window = (a.window ?? "2h") as WindowSpec;
    return { ...brief(ctx.db, { ...a, window, viewer: viewerKey(ctx) }, ctx.now), ...ingestNote(ctx, resolveWindow(window, ctx.now).from) };
  },
};

const alignExecLog: Tool = {
  name: "align_exec_log",
  description: "Page through the normalized execution log (tool calls, file edits and reads, shell commands with exit codes, git ops, MCP calls, subagent spawns). Filter by span, session, workstream, file, kind, status or window. Newest first; pass the returned next_cursor to continue.",
  inputSchema: {
    type: "object",
    properties: {
      span_id: ID, session_id: ID, workstream_id: ID, project_id: ID, file_path: ID,
      kind: { type: "string", enum: [...KINDS] },
      status: { type: "string", enum: ["started", "ok", "error", "denied", "unconfirmed"] },
      window: WINDOW,
      limit: { type: "integer", minimum: 1, maximum: 100 },
      cursor: { type: "integer", minimum: 1 },
      include_messages: { type: "boolean" },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, v: unknown) => (where.push(sql), args.push(v));
    if (a.span_id) add("span_id = ?", a.span_id);
    if (a.session_id) add("session_id = ?", a.session_id);
    if (a.workstream_id) add("workstream_id = ?", a.workstream_id);
    if (a.project_id) {
      const ps = projectSql(a.project_id);
      where.push(ps.sql);
      args.push(...ps.args);
    }
    if (a.file_path) add("target = ?", a.file_path);
    if (a.kind) add("kind = ?", a.kind);
    if (a.status) add("status = ?", a.status);
    if (a.window) {
      const w = resolveWindow(a.window as WindowSpec, ctx.now);
      add("ts >= ?", w.from);
      add("ts < ?", w.to);
    }
    if (a.cursor) add("event_id < ?", a.cursor);
    const limit = a.limit ?? 25;
    const fetched = ctx.db.prepare(`SELECT * FROM exec_events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY event_id DESC LIMIT ?`).all(...(args as never[]), limit + 1) as any[];
    const more = fetched.length > limit;
    const page = fetched.slice(0, limit);
    const span = a.span_id ? (ctx.db.prepare("SELECT * FROM exec_spans WHERE span_id = ?").get(a.span_id) as any) : null;
    const onsets = new Set((ctx.db.prepare(`SELECT DISTINCT failure_onset_event_id AS id FROM exec_spans WHERE failure_onset_event_id IS NOT NULL AND span_id IN (${[...new Set(page.map((r) => r.span_id))].map(() => "?").join(",") || "NULL"})`).all(...new Set(page.map((r) => r.span_id))) as any[]).map((r) => r.id));
    const rows = page.map((r) => ({ row: envelopeResult(eventRow(r)), priority: r.status === "error" || r.status === "denied" || onsets.has(r.event_id) }));
    const head = { ...(span ? { span: spanRow(span) } : {}), next_cursor: more ? page[page.length - 1].event_id : null };
    // Total budget: drop the oldest ordinary rows first, then the oldest failures, until the response fits.
    let omitted = 0;
    const size = () => JSON.stringify({ ...head, events: rows.map((x) => x.row) }).length;
    while (rows.length && size() > EXEC_LOG_BUDGET) {
      let i = rows.map((x) => x.priority).lastIndexOf(false);
      if (i < 0) i = rows.length - 1;
      rows.splice(i, 1);
      omitted++;
    }
    // The worker's own recent replies (what it concluded), counted inside the same budget.
    let messages: { ts: string | null; text: string }[] = [];
    // Scoped to one session, its worker's recent replies come by default (what it concluded, ~1.5 KB at most).
    if (a.include_messages ?? !!a.session_id) {
      const sid = a.session_id ?? latestSession(ctx, a);
      const raw = sid ? (ctx.db.prepare("SELECT recent_assistant_json FROM sessions WHERE session_id = ?").get(sid) as { recent_assistant_json: string | null } | undefined)?.recent_assistant_json : null;
      messages = (raw ? (JSON.parse(raw) as { ts: number; text: string }[]) : []).map((x) => ({ ts: iso(x.ts), text: untrusted("assistant_output", x.text) }));
      if (sid && !a.session_id) (head as any).messages_session_id = sid;
    }
    const msgSize = messages.length ? JSON.stringify(messages).length + 32 : 0;
    while (rows.length && size() + msgSize > EXEC_LOG_BUDGET) {
      let i = rows.map((x) => x.priority).lastIndexOf(false);
      if (i < 0) i = rows.length - 1;
      rows.splice(i, 1);
      omitted++;
    }
    // Raw rows past the retention window are gone: say so when this query reaches back that far.
    const rawFrom = rawCompleteSince(ctx.db);
    const reachesBack = rawFrom != null && (a.window ? resolveWindow(a.window as WindowSpec, ctx.now).from < rawFrom : !more || (page.length > 0 && page[page.length - 1].ts < rawFrom));
    const coverage = reachesBack ? { retention: { raw_complete_since: iso(rawFrom), degraded: true, note: "older raw events expire by kind (align supervise retention status shows the windows); spans and daily rollups keep the history" } } : {};
    // A session Align did not record whole says so, or its first row would read as its first step.
    const ids = [...new Set([...(a.session_id ? [a.session_id as string] : []), ...page.map((r) => r.session_id as string)])];
    const late = ids.length
      ? (ctx.db.prepare(`SELECT session_id, recorded_from, missed_calls, missed_from, missed_to FROM sessions WHERE (recorded_from IS NOT NULL OR missed_calls > 0) AND session_id IN (${ids.map(() => "?").join(",")}) ORDER BY COALESCE(recorded_from, missed_to) DESC LIMIT 5`).all(...ids) as { session_id: string; recorded_from: number | null; missed_calls: number; missed_from: number | null; missed_to: number | null }[])
      : [];
    const partial = late.length
      ? { partial_record: { sessions: late.map((s) => ({ session_id: s.session_id, ...partialFields({ sessions: 1, of: 1, from: s.recorded_from, missed: s.missed_calls ? { calls: s.missed_calls, from: s.missed_from!, to: s.missed_to! } : null }) })) } }
      : {};
    return { ...head, events: rows.map((x) => x.row), ...(messages.length ? { recent_assistant_messages: messages } : {}), ...(omitted ? { omitted_for_budget: omitted } : {}), ...coverage, ...partial };
  },
};

const alignSteering: Tool = {
  name: "align_steering",
  description: "System-prompt and rule-file provenance: the steering snapshot a session ran under (wire system prompt, repo rule files, Align injections), its history, drift against files on disk, snapshots created in a window, or a line diff of two content hashes.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: ID,
      snapshot_id: ID,
      window: WINDOW,
      diff: { type: "array", items: { type: "string", minLength: 8, maxLength: 64 }, minItems: 2, maxItems: 2 },
      include_content: { type: "boolean" },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const db = ctx.db;
    const blob = (sha: string) => (db.prepare("SELECT content FROM steering_blobs WHERE sha256 = ? OR sha256 LIKE ? || '%' LIMIT 1").get(sha, sha) as any)?.content as string | undefined;
    const snapshot = (id: string) => {
      const s = db.prepare("SELECT * FROM steering_snapshots WHERE snapshot_id = ?").get(id) as any;
      if (!s) return null;
      const sources = JSON.parse(s.sources_json) as any[];
      return {
        snapshot_id: s.snapshot_id, harness: s.harness, repo_root: s.repo_root, created_at: iso(s.created_at),
        sources: sources.map((x) => ({ ...x, ...(a.include_content ? { content: untrusted(`steering:${x.label}`, (blob(x.sha256) ?? "").slice(0, 20_000)) } : {}) })),
        drift: snapshotDrift(s.sources_json),
      };
    };
    const out: Record<string, unknown> = {};
    if (a.diff) {
      const [x, y] = a.diff as string[];
      const A = blob(x);
      const B = blob(y);
      if (A == null || B == null) throw new Error(`unknown content hash: ${A == null ? x : y}`);
      out.diff = untrusted("steering_diff", diffBlobs(A, B).join("\n"));
    }
    if (a.snapshot_id) out.snapshot = snapshot(a.snapshot_id);
    if (a.session_id) {
      const s = db.prepare("SELECT session_id, harness, current_steering_id FROM sessions WHERE session_id = ?").get(a.session_id) as any;
      if (!s) throw new Error(`no session "${a.session_id}"`);
      out.session = {
        session_id: s.session_id,
        current: s.current_steering_id ? snapshot(s.current_steering_id) : null,
        history: (db.prepare("SELECT snapshot_id, seen_at FROM session_steering_history WHERE session_id = ? ORDER BY seen_at DESC LIMIT 20").all(a.session_id) as any[]).map((h) => ({ snapshot_id: h.snapshot_id, seen_at: iso(h.seen_at) })),
      };
    }
    if (a.window || (!a.diff && !a.snapshot_id && !a.session_id)) {
      const w = resolveWindow((a.window ?? "24h") as WindowSpec, ctx.now);
      out.window = { from: iso(w.from), to: iso(w.to) };
      out.snapshots = (db.prepare("SELECT snapshot_id, harness, repo_root, created_at, sources_json FROM steering_snapshots WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 30").all(w.from, w.to) as any[]).map((s) => ({
        snapshot_id: s.snapshot_id, harness: s.harness, repo_root: s.repo_root, created_at: iso(s.created_at),
        sources: (JSON.parse(s.sources_json) as any[]).map((x) => ({ kind: x.kind, label: x.label, sha256: x.sha256.slice(0, 16), bytes: x.bytes })),
      }));
      out.changes = (db.prepare("SELECT session_id, snapshot_id, seen_at FROM session_steering_history WHERE seen_at >= ? AND seen_at < ? ORDER BY seen_at DESC LIMIT 30").all(w.from, w.to) as any[]).map((h) => ({ ...h, seen_at: iso(h.seen_at) }));
    }
    return out;
  },
};

const alignSpend: Tool = {
  name: "align_spend",
  description: "Spend over a window grouped by workstream, session, harness, model or day. Every figure carries its pricing basis: metered (reported by the provider or harness), estimated (list price from exact tokens), or unpriced (exact tokens kept, never shown as $0).",
  inputSchema: {
    type: "object",
    properties: { window: WINDOW, group_by: { type: "string", enum: ["project", "workstream", "session", "harness", "model", "day"] }, filter: FILTER },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    a = { ...a, window: a.window ?? "24h", group_by: a.group_by ?? "project" };
    const w = resolveWindow(a.window as WindowSpec, ctx.now);
    const f = filterSql(resolveCwd(ctx.db, a.filter as Filter, ctx.now));
    const col = {
      project: "COALESCE((SELECT project_id FROM workstream_projects wp WHERE wp.workstream_id = spend_events.workstream_id), 'unclassified')",
      workstream: "workstream_id", session: "session_id", harness: "harness", model: "model", day: "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')",
    }[a.group_by as string]!;
    const rows = ctx.db
      .prepare(
        `SELECT ${col} AS k, pricing_basis AS b, COUNT(*) AS n, SUM(cost_micros) AS micros, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
                SUM(cache_read_tokens) AS cache_read, SUM(cache_write_5m + cache_write_1h + cache_write_unsplit) AS cache_write,
                GROUP_CONCAT(DISTINCT unpriced_reason) AS reasons
         FROM spend_events WHERE ts >= ? AND ts < ?${f.sql} GROUP BY 1, 2`,
      )
      .all(w.from, w.to, ...f.args) as any[];
    const groups = new Map<string, any>();
    const total = { requests: 0, metered_usd: 0, estimated_usd: 0, unpriced_requests: 0 };
    for (const r of rows) {
      const key = r.k ?? "(none)";
      const g = groups.get(key) ?? { key, requests: 0, metered_usd: 0, estimated_usd: 0, unpriced_requests: 0, unpriced_reasons: [] as string[], tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };
      g.requests += r.n;
      total.requests += r.n;
      for (const t of ["input", "output", "cache_read", "cache_write"]) g.tokens[t] += r[t] ?? 0;
      if (r.b === "metered") (g.metered_usd = usd(r.micros)), (total.metered_usd += r.micros ?? 0);
      else if (r.b === "estimated") (g.estimated_usd = usd(r.micros)), (total.estimated_usd += r.micros ?? 0);
      else {
        g.unpriced_requests += r.n;
        total.unpriced_requests += r.n;
        for (const x of String(r.reasons ?? "").split(",").filter(Boolean)) if (!g.unpriced_reasons.includes(x)) g.unpriced_reasons.push(x);
      }
      groups.set(key, g);
    }
    const list = [...groups.values()].sort((x, y) => y.metered_usd + y.estimated_usd - (x.metered_usd + x.estimated_usd) || y.requests - x.requests);
    for (const g of list) if (!g.unpriced_reasons.length) delete g.unpriced_reasons;
    // Which models the unpriced requests used, so a person can see what to price. Checkpoint lines carry no model name.
    const unpriced = total.unpriced_requests
      ? (ctx.db
          .prepare(
            `SELECT model, unpriced_reason AS reason, COUNT(*) AS requests FROM spend_events
             WHERE pricing_basis = 'unpriced' AND model <> 'antigravity-checkpoint' AND ts >= ? AND ts < ?${f.sql} GROUP BY 1, 2 ORDER BY requests DESC, model LIMIT 10`,
          )
          .all(w.from, w.to, ...f.args) as { model: string; reason: string; requests: number }[])
      : [];
    return {
      window: { from: iso(w.from), to: iso(w.to) },
      group_by: a.group_by,
      totals: { ...total, metered_usd: usd(total.metered_usd), estimated_usd: usd(total.estimated_usd) },
      groups: list.slice(0, 50),
      ...(list.length > 50 ? { groups_more: list.length - 50 } : {}),
      ...(unpriced.length ? { unpriced_models: unpriced } : {}),
      note: "estimated = list price from exact token counts; unpriced rows keep exact tokens and are excluded from dollar totals",
      ...(unpriced.some((u) => u.reason === "unknown_model") ? { price_note: NO_PRICE_HELP } : {}),
      ...ingestNote(ctx, w.from),
    };
  },
};

const alignCollisions: Tool = {
  name: "align_collisions",
  description: "Files edited by two or more sessions within 30 minutes of each other, from the execution log. Includes whether each session is still live.",
  inputSchema: { type: "object", properties: { window: WINDOW, repo: ID }, additionalProperties: false },
  handler: (ctx, a) => {
    const w = resolveWindow((a.window ?? "7d") as WindowSpec, ctx.now);
    const items = fileCollisions(ctx.db, w, a.repo ? { repo_root: a.repo } : undefined, { ...detectorConfig(), per_detector_limit: 50 }, false);
    const live = new Set((ctx.db.prepare("SELECT session_id FROM sessions WHERE status IN ('active','waiting_for_input','paused','idle')").all() as any[]).map((r) => r.session_id));
    return { window: { from: iso(w.from), to: iso(w.to) }, collisions: items.map((c) => ({ ...c, live_sessions: (c.sessions ?? []).filter((s) => live.has(s)) })) };
  },
};

/** Callers align_steer treats as the person (D50): only in-process callers set these; a request over MCP never does. */
const PERSON_ACTORS: ReadonlySet<string> = new Set<Actor>(["human_cli", "human_ui", "human_remote"]);

/** What align_steer replies when it sent an agent's message (D50). */
export const AGENT_STEER_NOTE = "Sent as a message from another agent session, not from the person, and the receiving session sees it labeled that way. " +
  "Interrupts, stop gates, guardrails, force and answers to a session's questions stay with the person.";

const alignSteer: Tool = {
  name: "align_steer",
  description:
    "Send a steering message to a worker session (or every live session in a workstream). Modes: mid_turn_advisory (context at the next tool call), mid_turn_interrupt (the next tool call is refused with your message), stop_gate (delivered when the worker tries to stop; it keeps working), next_turn (at the next prompt). Optionally answers an open escalation and attaches guardrails. At most 2 rounds per session per 10 minutes unless force is true. " +
    "Sent from an agent session (over MCP, or from a shell without a person at it), the message goes as a message from another agent session: an interrupt is sent as mid_turn_advisory, a stop gate as next_turn, and guardrails, force and the escalation answer are left out.",
  inputSchema: {
    type: "object",
    properties: {
      target: { oneOf: [ID, { type: "object", properties: { session_id: ID }, required: ["session_id"], additionalProperties: false }, { type: "object", properties: { workstream_id: ID }, required: ["workstream_id"], additionalProperties: false }] },
      mode: { type: "string", enum: ["mid_turn_advisory", "mid_turn_interrupt", "stop_gate", "next_turn"] },
      message: { type: "string", minLength: 1, maxLength: 8000 },
      priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      ttl_minutes: { type: "integer", minimum: 1, maximum: 10080 },
      reply_to_escalation_id: ID,
      guardrails: { type: "array", items: GUARDRAIL_SPEC, maxItems: 10 },
      force: { type: "boolean" },
    },
    required: ["target", "mode", "message"],
    additionalProperties: false,
  },
  handler: async (ctx, a) => {
    // A bare id: a known session, else a workstream id ("name@branch"), else a session (unknown_session if absent).
    if (typeof a.target === "string") {
      const known = ctx.db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(a.target);
      a = { ...a, target: !known && a.target.includes("@") ? { workstream_id: a.target } : { session_id: a.target } };
    }
    // The person's own steer (align supervise steer at a terminal that passed the person check) keeps every option and
    // the supervisor label. Any other caller is an agent (D50).
    if (ctx.actor !== undefined && PERSON_ACTORS.has(ctx.actor)) {
      return steerReceipts(ctx, steer(ctx.db, { ...(a as SteerInput), from_session_id: workerSession(ctx) ?? undefined }, ctx.now));
    }
    return agentSteer(ctx, a as SteerInput);
  },
};

/**
 * Says so when nothing enforces the rules just added or listed. Only for the terminal commands: a service that offers
 * these tools over MCP is one that enforces the rules itself.
 */
function enforcement(ctx: ToolCtx, rules: { rule_type: string; enforcement: string; active: number }[]): { enforced?: false; enforcement_note?: string } {
  if (!rules.some((g) => g.active && (g.enforcement === "block" || g.rule_type === "intent_note")) || !ctx.localTerminal || !guardrailsOff(ctx.home)) return {};
  return { enforced: false, enforcement_note: GUARDRAILS_OFF };
}

/**
 * align_steer from an agent (D50): any MCP caller, and `align supervise steer` from a shell that did not pass the person
 * check. The message is stored and delivered as a message from another agent session (engine/dispatch.ts
 * steerSessions: scrubbed, at most PEER_STEER_MAX_CHARS, rate limited per sender, origin 'agent_peer', shown under the
 * peer header), as the mission steer sends it: mid_turn_interrupt goes as mid_turn_advisory, stop_gate as next_turn,
 * and guardrails, force and reply_to_escalation_id are left out; the reply lists what was removed. When the MCP session
 * is bound to a sender (workerSession), a sender under a session- or workstream-scoped strict lock is refused
 * (refuseStrictSender, `strict_mode`).
 */
async function agentSteer(ctx: ToolCtx, a: SteerInput) {
  const removed: string[] = [];
  let mode: Mode = a.mode;
  if (mode === "mid_turn_interrupt") {
    mode = "mid_turn_advisory";
    removed.push("mid_turn_interrupt (sent as mid_turn_advisory)");
  } else if (mode === "stop_gate") {
    mode = "next_turn";
    removed.push("stop_gate (sent as next_turn)");
  }
  if (Array.isArray(a.guardrails) && a.guardrails.length) removed.push("guardrails");
  if (a.force) removed.push("force");
  if (a.reply_to_escalation_id) removed.push("reply_to_escalation_id");
  const session = workerSession(ctx);
  const verifier = configuredGuardVerifier() ?? (ctx.home ? homeProofVerifier(ctx.home) : dbProofVerifier(ctx.db));
  const r = await steerSessions(ctx.db, { target: a.target, mode, message: a.message, priority: a.priority, ttl_minutes: a.ttl_minutes }, {
    wake: ctx.wake ?? null, gate: ctx.pushChecks?.gate ?? null, delivery: ctx.pushChecks?.delivery ?? null,
    caller: session || ctx.session_cwd ? { session_id: session, harness: null, cwd: ctx.session_cwd ?? null } : undefined,
    home: packetHome(), verifier,
  }, ctx.now);
  return { ...(await steerReceipts(ctx, r)), sent_as: "agent_message", note: AGENT_STEER_NOTE, ...(removed.length ? { removed } : {}) };
}

/** What a steer stored: its messages, any guardrails it attached, the escalation it answered, and receipts if made. */
export interface SteerOutcome {
  messages: MessageRow[];
  guardrails: GuardrailRow[];
  escalation_resolved: string | null;
  /** Delivery receipts already made, one per message in order (the mission steer makes its own); else made here. */
  receipts?: Receipt[];
}

/**
 * The align_steer reply for stored messages (the default tool and the mission variant). Without receipts, each message
 * takes the delivery ladder here: busy targets get it at their next hook; idle ones are woken through their harness's
 * transport when active push is on.
 */
export async function steerReceipts(ctx: ToolCtx, r: SteerOutcome) {
  if (r.guardrails.length && ctx.home) refreshBlockRecord(ctx.db, ctx.home);
  const receipts = r.receipts ?? await Promise.all(
    r.messages.map((m) => {
      if (ctx.wake) return pushWithin(ctx.db, m, ctx.wake, ctx.now);
      const st = m.to_session_id ? (ctx.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(m.to_session_id) as { status: string } | undefined)?.status : null;
      const state = st && st !== "idle" ? "queued_for_busy_turn" : "queued_target_idle";
      ctx.db.prepare("UPDATE mailbox_messages SET delivery_state = ? WHERE message_id = ?").run(state, m.message_id);
      return { message_id: m.message_id, to_session_id: m.to_session_id, delivery_state: state, delivery_channel: null,
        note: ctx.localTerminal ? "waiting for a compatible local hook" : "active push is off (ALIGN_WAKE=1 enables it)" };
    }),
  );
  return {
    messages: r.messages.map((m, i) => ({
      message_id: m.message_id, to_session_id: m.to_session_id, to_workstream_id: m.to_workstream_id, mode: m.mode, round: m.round_num, expires_at: iso(m.expires_at),
      delivery_state: receipts[i].delivery_state, delivery_channel: receipts[i].delivery_channel, ...(receipts[i].note ? { delivery_note: receipts[i].note } : {}),
    })),
    guardrails: r.guardrails.map((g) => ({ guardrail_id: g.guardrail_id, scope: g.scope, target_id: g.target_id, rule_type: g.rule_type, enforcement: g.enforcement })),
    ...enforcement(ctx, r.guardrails),
    escalation_resolved: r.escalation_resolved,
  };
}

const alignGuardrail: Tool = {
  name: "align_guardrail",
  description: "Add, list, remove or test guardrails. Scope: session, workstream or repo. Enforcement: observe (flag) or block (the worker's tool call is refused). Rule types: deny_git_push {remotes?, branches?}, deny_cmd_pattern {pattern, match: substring|prefix|regex}, deny_path_glob {globs, ops?: [edit|read]}, deny_harness_or_model {harnesses?, models?}, intent_note {note}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "list", "remove", "check"] },
      scope: { type: "string", enum: ["session", "workstream", "repo"] },
      target_id: ID,
      enforcement: { type: "string", enum: ["observe", "block"] },
      rule_type: { type: "string", enum: RULE_TYPES },
      rule_spec: { type: "object" },
      label: { type: "string", maxLength: 200 },
      guardrail_id: ID,
      include_inactive: { type: "boolean" },
      event: {
        type: "object",
        properties: { session_id: ID, workstream_id: ID, repo_root: ID, harness: ID, model: ID, kind: { type: "string", enum: [...KINDS] }, tool_name: ID, target: { type: "string", maxLength: 4096 } },
        required: ["kind"],
        additionalProperties: false,
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    switch (a.action) {
      case "add": {
        if (!a.scope || !a.target_id || !a.rule_type) throw new Error("add needs scope, target_id and rule_type");
        const g = addGuardrail(ctx.db, a as AddGuardrailInput, ctx.now);
        if (ctx.home) refreshBlockRecord(ctx.db, ctx.home);
        return { added: { ...g, rule_spec: JSON.parse(g.rule_spec_json), rule_spec_json: undefined }, ...enforcement(ctx, [g]) };
      }
      case "list": {
        const rows = listGuardrails(ctx.db, a);
        return { ...enforcement(ctx, rows), guardrails: rows.map((g) => ({ ...g, rule_spec: JSON.parse(g.rule_spec_json), rule_spec_json: undefined, active: !!g.active, created_at: iso(g.created_at) })) };
      }
      case "remove": {
        if (!a.guardrail_id) throw new Error("remove needs guardrail_id");
        const removed = removeGuardrail(ctx.db, a.guardrail_id);
        if (ctx.home) refreshBlockRecord(ctx.db, ctx.home);
        return { removed };
      }
      case "check": {
        if (!a.event) throw new Error("check needs event");
        const e = a.event;
        const s = e.session_id ? (ctx.db.prepare("SELECT workstream_id, repo_root, harness, model FROM sessions WHERE session_id = ?").get(e.session_id) as any) : null;
        return checkGuardrails(ctx.db, {
          session_id: e.session_id ?? "", workstream_id: e.workstream_id ?? s?.workstream_id ?? "", repo_root: e.repo_root ?? s?.repo_root ?? null,
          harness: e.harness ?? s?.harness ?? "", model: e.model ?? s?.model ?? null, kind: e.kind, tool_name: e.tool_name ?? null, target: e.target ?? null,
        });
      }
    }
    throw new Error(`unknown action ${a.action}`);
  },
};

const alignControl: Tool = {
  name: "align_control",
  description: "Pause a worker session (every tool call and prompt is refused until resumed; enforced even if Align background service is unreachable), resume it, or cancel its pending steering messages.",
  inputSchema: {
    type: "object",
    properties: { session_id: ID, action: { type: "string", enum: ["pause", "resume", "cancel_pending_steer"] }, reason: { type: "string", minLength: 1, maxLength: 1000 } },
    required: ["session_id", "action", "reason"],
    additionalProperties: false,
  },
  handler: (ctx, a) => control(ctx.db, ctx.home, a, ctx.now, ctx.localTerminal, { by: ctx.actor ?? "agent_mcp" }),
};

const CHECKIN_STATUS: Record<string, string> = { working: "active", waiting_for_input: "waiting_for_input", blocked: "waiting_for_input", done: "idle" };

function ensureWorker(ctx: ToolCtx, a: any): { session_id: string; workstream_id: string } {
  const id = a.session_id ?? workerSession(ctx) ?? (ctx.mcp_session_id ? `mcp-${ctx.mcp_session_id}` : null);
  if (!id) throw new Error("session_id is required (no MCP session to derive one from)");
  const s = touchSession(ctx.db, { session_id: id, harness: a.harness ?? "mcp-worker", capture_tier: "watcher", cwd: a.cwd ?? null, kind: "control", status: "ok" }, ctx.now);
  if (ctx.mcp_session_id) ctx.db.prepare("UPDATE mcp_clients SET worker_session_id = ?, last_seen_at = ? WHERE mcp_session_id = ?").run(id, ctx.now, ctx.mcp_session_id);
  return { session_id: id, workstream_id: a.workstream_id ?? s.workstream_id };
}

const alignCheckin: Tool = {
  name: "align_checkin",
  description: "For worker agents: report in and receive any pending supervisor messages plus the guardrails that apply to you. Call it at the start of work, between steps, and before finishing. Pass cwd on the first call so your work is grouped with its repository.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: ID,
      workstream_id: ID,
      status: { type: "string", enum: ["working", "waiting_for_input", "blocked", "done"] },
      summary: { type: "string", maxLength: 2000 },
      cwd: { type: "string", minLength: 1, maxLength: 4096 },
      harness: { type: "string", minLength: 1, maxLength: 64 },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const w = ensureWorker(ctx, a);
    if (a.status && !latchFor(ctx.db, w.session_id).paused) ctx.db.prepare("UPDATE sessions SET status = ? WHERE session_id = ?").run(CHECKIN_STATUS[a.status], w.session_id);
    if (a.summary) {
      // A self-report, stored as such: it never feeds work counts, which come from the execution log only.
      ingestEvent(ctx.db, { ts: ctx.now, session_id: w.session_id, harness: a.harness ?? "mcp-worker", kind: "control", tool_name: "align_checkin", target: "self_report", args: { summary: a.summary }, status: "ok" }, ctx.now);
    }
    const msgs = drain(ctx.db, w.session_id, ["mid_turn_interrupt", "mid_turn_advisory", "next_turn", "stop_gate"] as Mode[], "mcp:align_checkin", ctx.now);
    const latch = latchFor(ctx.db, w.session_id);
    const g = guardrailContext(ctx.db, w.session_id);
    // A message another agent session sent (D36) comes with its peer header and envelope, never as a bare instruction.
    const label = peerLabels(ctx.db);
    const text = (m: MessageRow): string => (m.origin === "agent_peer" ? formatMessages([m], label) : m.body);
    return {
      session_id: w.session_id,
      workstream_id: w.workstream_id,
      paused: latch.paused,
      ...(latch.paused ? { pause_reason: latch.reason, instruction: "The supervisor paused you. Stop working and call align_checkin again later." } : {}),
      pending_steering: msgs.map((m) => ({ message_id: m.message_id, mode: m.mode, priority: m.priority, ...(m.origin ? { origin: m.origin } : {}), reply_to_escalation_id: m.reply_to_escalation_id, message: text(m) })),
      guardrails: g.rules.map((r) => ({ guardrail_id: r.guardrail_id, rule_type: r.rule_type, enforcement: r.enforcement, label: r.label, rule_spec: JSON.parse(r.rule_spec_json) })),
    };
  },
};

const alignAsk: Tool = {
  name: "align_ask",
  description: "For worker agents: escalate a question to the supervisor (a decision fork, a blocked permission, or a clarification). Returns an escalation id; the answer arrives through align_checkin.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: ID,
      workstream_id: ID,
      question: { type: "string", minLength: 1, maxLength: 4000 },
      options: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 12 },
      kind: { type: "string", enum: ["decision_fork", "permission_block", "clarification"] },
      cwd: { type: "string", minLength: 1, maxLength: 4096 },
    },
    required: ["question"],
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const w = ensureWorker(ctx, a);
    const h = (ctx.db.prepare("SELECT harness FROM sessions WHERE session_id = ?").get(w.session_id) as any).harness;
    const kind = a.kind ?? ((a.options?.length ?? 0) > 1 ? "decision_fork" : "clarification");
    const id = openEscalation(ctx.db, { session_id: w.session_id, harness: h, workstream_id: w.workstream_id, kind, question: a.question, options: a.options ?? [] }, ctx.now);
    return { escalation_id: id, session_id: w.session_id, status: "open", next: "Continue with work that does not depend on the answer, then call align_checkin to receive it." };
  },
};

const alignProject: Tool = {
  name: "align_project",
  description: "Project enum: list, assign a workstream, create, merge or rename projects, or toggle auto classification.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "assign", "create", "merge", "rename", "auto"] },
      project_id: { type: "string", minLength: 1, maxLength: 48 },
      enabled: { type: "boolean" },
      workstream_id: ID,
      session_id: ID,
      label: { type: "string", minLength: 1, maxLength: 80 },
      description: { type: "string", minLength: 1, maxLength: 200 },
      path_prefix: { type: "string", minLength: 1, maxLength: 1024 },
      path_prefixes: { type: "array", items: { type: "string", minLength: 1, maxLength: 1024 }, maxItems: 20 },
      workstream_ids: { type: "array", items: ID, maxItems: 50 },
      from_project_id: ID,
      into_project_id: ID,
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: async (ctx, a) => {
    // assign by session: the workstream that session is in now.
    if (a.session_id && !a.workstream_id) {
      const s = ctx.db.prepare("SELECT workstream_id FROM sessions WHERE session_id = ?").get(a.session_id) as { workstream_id: string } | undefined;
      if (!s) throw new Error(`no session "${a.session_id}"`);
      a = { ...a, workstream_id: s.workstream_id };
    }
    // Resolve repository roots first (asynchronously), so bindings learn the shared root of every worktree.
    const wsIds = [a.workstream_id, ...(a.workstream_ids ?? [])].filter(Boolean);
    if (wsIds.length) await warmCommonRoots(ctx.db, wsIds);
    // The align CLI is a person at a terminal; any other MCP client is a supervising agent.
    const source = ctx.localTerminal || viewerKey(ctx) === "align-cli" ? ("human" as const) : ("supervisor" as const);
    switch (a.action) {
      case "list":
        return { projects: listProjects(ctx.db, ctx.now), unclassified_workstreams: unclassified(ctx.db, ctx.now, 20).map((u) => u.workstream_id), auto: autoClassify(ctx.db) };
      case "rename": {
        if (!a.project_id) throw new Error("rename needs project_id");
        const p = renameProject(ctx.db, a.project_id, { label: a.label, description: a.description }, ctx.now);
        return { renamed: { project_id: p.project_id, label: p.label, description: p.description } };
      }
      case "auto":
        if (typeof a.enabled !== "boolean") throw new Error("auto needs enabled: true or false");
        setAutoClassify(ctx.db, a.enabled);
        return {
          auto: a.enabled,
          note: a.enabled
            ? "Newly seen workstreams that match no project go to the OpenAI classifier once (30 calls/day cap); existing bindings are kept."
            : "Projects are grouped by repository name only; no external calls.",
        };
      case "assign":
        if (!a.workstream_id || !a.project_id) throw new Error("assign needs workstream_id (or session_id) and project_id");
        bind(ctx.db, a.workstream_id, a.project_id, source, 1, ctx.now, a.path_prefix);
        return { assigned: { workstream_id: a.workstream_id, project_id: a.project_id, ...(a.session_id ? { session_id: a.session_id } : {}) } };
      case "create": {
        if (!a.label || !a.description) throw new Error("create needs label and description");
        const p = createProject(ctx.db, { project_id: a.project_id, label: a.label, description: a.description, path_prefixes: [...(a.path_prefixes ?? []), ...(a.path_prefix ? [a.path_prefix] : [])], workstream_ids: a.workstream_ids }, source, ctx.now);
        return { created: { project_id: p.project_id, label: p.label, description: p.description, path_prefixes: JSON.parse(p.path_prefixes_json) } };
      }
      case "merge":
        if (!a.from_project_id || !a.into_project_id) throw new Error("merge needs from_project_id and into_project_id");
        return { merged: { from: a.from_project_id, into: a.into_project_id, ...merge(ctx.db, a.from_project_id, a.into_project_id, ctx.now) } };
    }
    throw new Error(`unknown action ${a.action}`);
  },
};

/**
 * The brief watermark key. Each MCP connection (one orchestrator tab) keeps its own: "<client>:<session id prefix>",
 * so two tabs of the same client never advance each other's "since last brief". The align CLI opens a new connection
 * per command, so it keeps one shared key; callers without an MCP session use "default".
 */
export function viewerKey(ctx: ToolCtx): string {
  if (!ctx.mcp_session_id) return "default";
  const r = ctx.db.prepare("SELECT client_name FROM mcp_clients WHERE mcp_session_id = ?").get(ctx.mcp_session_id) as { client_name: string | null } | undefined;
  const name = r?.client_name || "default";
  return name === "align-cli" ? name : `${name}:${ctx.mcp_session_id.slice(0, 12)}`;
}

/** The most recently active session matching an exec_log query's workstream or project. */
function latestSession(ctx: ToolCtx, a: any): string | null {
  if (a.workstream_id) return (ctx.db.prepare("SELECT session_id FROM sessions WHERE workstream_id = ? ORDER BY last_active_at DESC LIMIT 1").get(a.workstream_id) as any)?.session_id ?? null;
  if (a.project_id) {
    const ps = projectSql(a.project_id);
    return (ctx.db.prepare(`SELECT session_id FROM sessions WHERE ${ps.sql} ORDER BY last_active_at DESC LIMIT 1`).get(...(ps.args as never[])) as any)?.session_id ?? null;
  }
  return null;
}

export const TOOLS: Tool[] = [alignBrief, alignExecLog, alignSteering, alignSpend, alignCollisions, alignSteer, alignGuardrail, alignControl, alignProject, alignCheckin, alignAsk];
export const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

/** Pending messages for a checked-in worker, appended to any tool result it gets (Tier A delivery). */
export function pendingFooter(ctx: ToolCtx): { message_id: string; mode: string; text: string }[] | null {
  const ws = workerSession(ctx);
  if (!ws) return null;
  const msgs = drain(ctx.db, ws, ["mid_turn_interrupt", "mid_turn_advisory", "next_turn", "stop_gate"], "mcp:_pending_steer", ctx.now);
  return msgs.length ? msgs.map((m) => ({ message_id: m.message_id, mode: m.mode, text: formatMessages([m], peerLabels(ctx.db)) })) : null;
}
