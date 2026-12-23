// Ported from align-agent src/spend/codex.ts, plus function_call / custom_tool_call extraction (workers/tailer.ts exec).
// Codex rollout parser ($CODEX_HOME/sessions/**/rollout-*.jsonl).
// Rule: if a rollout has token_usage_record lines, count only those, deduped by payload.response_id. Otherwise use the
// legacy event_msg token_count path: last_token_usage per response, total_token_usage to drop repeats, and reject a
// cumulative regression. Threads with session_meta.parent_thread_id (subagent, guardian_review) fold into the root
// session (session_meta.session_id). codex-auto-review (guardian) stays unpriced.
import { speedOf, type Counts, type Fast } from "./prices.ts";
import { count, isoOrNull, MIN_ASSISTANT_CHARS, type ParsedEvent, type ProviderErrorEvent, type QuerySource } from "./events.ts";

interface Totals {
  input: number;
  cached: number;
  cache_write: number;
  output: number;
}

export interface CodexFileState {
  native: string | null;
  thread: string | null;
  query_source: QuerySource;
  auto_review: boolean;
  model: string | null;
  root_turn: string | null;
  has_tur: boolean;
  emitted_tc: boolean;
  prev_total: Totals | null;
  group: string;
  /** The speed this thread asks for (thread_settings_applied). */
  fast?: Fast;
  /** The session's folder from session_meta, and other folders later turns named (at most 8). */
  cwd?: string | null;
  other_cwds?: string[];
  tools?: Record<string, { name: string; input: unknown }>;
  /**
   * The reset time (ms; 0 when the log gave none) of the usage limit this file last reported as reached, so the
   * snapshots that repeat it give no second provider_error.
   */
  limit_reported_resets_at?: number | null;
}

export function initCodexState(group: string): CodexFileState {
  return { native: null, thread: null, query_source: "main", auto_review: false, model: null, root_turn: null, has_tur: false, emitted_tc: false, prev_total: null, group };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function totals(u: unknown): Totals | null {
  if (!u || typeof u !== "object") return null;
  const r = u as Record<string, unknown>;
  const t = {
    input: count(r.input_tokens ?? r.prompt_tokens),
    cached: count(r.cached_input_tokens ?? r.cache_read_input_tokens ?? r.cached_tokens) ?? 0,
    cache_write: count(r.cache_write_input_tokens) ?? 0,
    output: count(r.output_tokens ?? r.completion_tokens),
  };
  if (t.input === null || t.output === null) return null;
  return Object.values(t).every((n) => Number.isSafeInteger(n)) ? (t as Totals) : null;
}

/** OpenAI input_tokens include cached (and cache-write) tokens; split into fresh vs cached. */
export function codexCounts(t: Totals | null): Counts | null {
  if (!t) return null;
  const fresh = t.input - t.cached - t.cache_write;
  if (fresh < 0) return null;
  return { input: fresh, output: t.output, cache_read: t.cached, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: t.cache_write };
}

function classify(meta: Record<string, unknown>): { qs: QuerySource; autoReview: boolean } {
  const src = meta.source;
  const threadSource = str(meta.thread_source);
  const sub = src && typeof src === "object" ? (src as Record<string, unknown>).subagent : null;
  const guardian =
    threadSource === "guardian_review" || (sub && typeof sub === "object" && (sub as Record<string, unknown>).other === "guardian");
  if (guardian) return { qs: "auxiliary", autoReview: true };
  if (threadSource === "subagent" || (sub && typeof sub === "object") || str(meta.parent_thread_id)) return { qs: "subagent", autoReview: false };
  return { qs: "main", autoReview: false };
}

const RECORDS = new Set(["session_meta", "turn_context", "token_usage_record"]);
const EVENT_MSGS = new Set(["token_count", "task_started", "user_message", "thread_settings_applied", "raw_response_completed", "task_complete", "turn_aborted"]);
const RESPONSE_ITEMS = new Set(["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"]);
/**
 * Assistant replies are response_item "message" lines; most message bytes are developer and user context, skipped.
 * Real rollouts put "status" and "id" between the payload type and its role, so the role is matched anywhere in the head.
 */
const ASSISTANT_MESSAGE = /"role"\s*:\s*"assistant"/;
/** What the person typed, in a paginated log: other completed items (command output, edits) are skipped. */
const USER_ITEM = /"item"\s*:\s*\{\s*"type"\s*:\s*"UserMessage"/;

/** The output of a call that never ran: the person refused it, or a hook denied it. */
const NEVER_RAN = /^(?:(?:exec command |patch )?rejected by user\b|(?:Command|Tool call) blocked by PreToolUse hook\b)/i;

/** Cheap pre-filter: the record type (and payload type) appear within the first few hundred bytes of a rollout line. */
export function interestingCodexLine(line: string): boolean {
  const head = line.length > 400 ? line.slice(0, 400) : line;
  const rec = /^\{[^{]*?"type":"(\w+)"/.exec(head)?.[1];
  if (!rec) return INTERESTING.some((k) => line.includes(k)); // unfamiliar layout: fall back to scanning
  if (RECORDS.has(rec)) return true;
  if (rec !== "event_msg" && rec !== "response_item") return false;
  const sub = /"payload":\{"type":"(\w+)"/.exec(head)?.[1];
  if (!sub) return INTERESTING.some((k) => line.includes(k));
  if (rec === "response_item" && sub === "message") return ASSISTANT_MESSAGE.test(head);
  if (sub === "item_completed") return USER_ITEM.test(head);
  return rec === "event_msg" ? EVENT_MSGS.has(sub) : RESPONSE_ITEMS.has(sub);
}

const INTERESTING = ["session_meta", "turn_context", "token_usage_record", "token_count", "task_started", "function_call", "custom_tool_call", "user_message", "item_completed", "thread_settings_applied", "raw_response_completed", "task_complete", "turn_aborted"];

export function parseCodexLine(line: string, st: CodexFileState): ParsedEvent[] {
  if (!line.trim()) return [];
  // Most rollout bytes are assistant messages and reasoning; decide from the record type in the line's first bytes
  // instead of scanning (or parsing) lines that can be megabytes long.
  if (!interestingCodexLine(line)) return [];
  let rec: Record<string, unknown>;
  try {
    const v = JSON.parse(line);
    if (!v || typeof v !== "object") return [{ kind: "gap", reason: "malformed_line" }];
    rec = v as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const payload = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : {};
  const ts = isoOrNull(rec.timestamp);
  const out: ParsedEvent[] = [];
  switch (rec.type) {
    case "session_meta": {
      st.thread = str(payload.id);
      // session_id names the root session for subagent threads; a few child threads repeat their own id there, in
      // which case the parent thread is the fold target.
      const sessionId = str(payload.session_id);
      const parent = str(payload.parent_thread_id);
      st.native = sessionId && (sessionId !== st.thread || !parent) ? sessionId : parent || sessionId || st.thread;
      const c = classify(payload);
      st.query_source = c.qs;
      st.auto_review = c.autoReview;
      if (str(payload.model)) st.model = str(payload.model);
      if (st.native && c.qs === "main") out.push({ kind: "session", harness: "codex", native_session_id: st.native, cwd: str(payload.cwd), ts, model: st.model });
      st.cwd = str(payload.cwd);
      return out;
    }
    case "turn_context": {
      const prevModel = st.model;
      if (str(payload.model)) st.model = str(payload.model);
      const cwd = str(payload.cwd);
      if (cwd && st.native && st.query_source === "main" && st.cwd && cwd !== st.cwd && !(st.other_cwds || []).includes(cwd) && (st.other_cwds || []).length < 8) {
        st.other_cwds = [...(st.other_cwds || []), cwd];
        out.push({ kind: "session", harness: "codex", native_session_id: st.native, cwd, ts, model: st.model });
      } else if (st.model && st.model !== prevModel && st.native && st.query_source === "main") {
        // Rollouts name the model in turn_context, not session_meta: tell the session row (cwd null keeps its folder).
        out.push({ kind: "session", harness: "codex", native_session_id: st.native, cwd: null, ts, model: st.model });
      }
      st.root_turn = str(payload.root_turn_id) || str(payload.turn_id) || st.root_turn;
      return out;
    }
    case "token_usage_record": {
      if (!st.native) return [{ kind: "gap", reason: "no_session_meta" }];
      if (!st.has_tur) {
        st.has_tur = true;
        if (st.emitted_tc) out.push({ kind: "retract", group: st.group });
      }
      const responseId = str(payload.response_id);
      if (!responseId) return [...out, { kind: "gap", reason: "unkeyed_request" }];
      const t = totals(payload.usage);
      out.push(usage(st, `resp:${responseId}`, ts, t, str(payload.root_turn_id) || st.root_turn, null, str(payload.model)));
      return out;
    }
    case "event_msg": {
      const kind = payload.type;
      if (kind === "task_started") {
        const turn = str(payload.turn_id);
        const root = str(payload.root_turn_id) || turn;
        if (root) st.root_turn = root;
        if (st.native && st.query_source === "main" && turn && root === turn && ts) {
          out.push({ kind: "root_turn", harness: "codex", native_session_id: st.native, root_turn: turn, ts });
        }
        return out;
      }
      if (kind === "user_message" || kind === "item_completed") {
        // The older log has the prompt as an event, the paginated one as a completed item.
        const item = payload.item as { type?: unknown; content?: { type?: unknown; text?: unknown }[] } | undefined;
        const text = kind === "user_message" ? payload.message
          : item?.type === "UserMessage" && Array.isArray(item.content) ? item.content.flatMap((c) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n") : null;
        if (st.native && st.query_source === "main" && typeof text === "string" && text) out.push({ kind: "prompt", harness: "codex", native_session_id: st.native, ts, text });
        return out;
      }
      if (kind === "thread_settings_applied") {
        // The speed asked for from here on. A history copied from another thread keeps that thread's id.
        const owner = str(payload.thread_id);
        if (!owner || owner === st.thread) st.fast = speedOf((payload.thread_settings as Record<string, unknown> | undefined)?.service_tier);
        return out;
      }
      if (kind === "raw_response_completed") {
        // The usage of an automatic approval review, in the log of the session that asked for it. A review with a log of
        // its own has the same response id there, so it counts once.
        const id = str(payload.response_id);
        if (st.native && payload.guardian && id) out.push(usage({ ...st, query_source: "auxiliary", auto_review: true, fast: undefined }, `resp:${id}`, ts, totals(payload.token_usage), st.root_turn, null, null));
        return out;
      }
      if (kind === "task_complete" || kind === "turn_aborted") {
        if (st.native && st.query_source === "main") out.push({ kind: "turn_end", harness: "codex", native_session_id: st.native, ts, interrupted: kind === "turn_aborted" });
        return out;
      }
      if (kind !== "token_count" || !st.native) return out;
      const info = payload.info && typeof payload.info === "object" ? (payload.info as Record<string, unknown>) : null;
      // The rate limit snapshot rides on every token_count line, with or without usage in it: read it first.
      const limit = codexLimitReached(payload.rate_limits ?? info?.rate_limits, st, ts);
      if (limit) out.push(limit);
      if (st.has_tur || !info) return out;
      const total = totals(info.total_token_usage);
      const last = totals(info.last_token_usage);
      let counted: Totals | null = last;
      if (total) {
        const prev = st.prev_total;
        if (prev && total.input === prev.input && total.output === prev.output && total.cached === prev.cached && total.cache_write === prev.cache_write) {
          return out; // repeated snapshot of the same response
        }
        if (prev && (total.input < prev.input || total.output < prev.output || total.cached < prev.cached || total.cache_write < prev.cache_write)) {
          st.prev_total = total;
          return [{ kind: "gap", reason: "cumulative_regression" }];
        }
        if (!counted) {
          counted = prev
            ? { input: total.input - prev.input, cached: total.cached - prev.cached, cache_write: total.cache_write - prev.cache_write, output: total.output - prev.output }
            : total;
        }
        st.prev_total = total;
      }
      if (!counted) return out;
      if (counted.input === 0 && counted.output === 0) return out;
      const key = total
        ? `tc:${st.thread}:${total.input}:${total.cached}:${total.output}`
        : `tc:${st.thread}:${ts}:${counted.input}:${counted.cached}:${counted.output}`;
      st.emitted_tc = true;
      out.push(usage(st, key, ts, counted, st.root_turn, st.group, null));
      return out;
    }
    case "response_item": {
      if (!st.native || st.query_source !== "main") return out;
      const t = payload.type;
      if (t === "message") {
        if (payload.role !== "assistant" || !Array.isArray(payload.content)) return out;
        const text = (payload.content as any[]).filter((b) => b?.type === "output_text" && typeof b.text === "string").map((b) => b.text.trim()).filter(Boolean).join("\n\n");
        if (text.length >= MIN_ASSISTANT_CHARS) out.push({ kind: "assistant_text", harness: "codex", native_session_id: st.native, ts, text, final: payload.phase !== "commentary" });
        return out;
      }
      const callId = str(payload.call_id);
      if (!callId) return out;
      if (t === "function_call" || t === "custom_tool_call") {
        const name = str(payload.name) ?? "unknown";
        let input: unknown = payload.input ?? payload.arguments;
        if (typeof input === "string" && t === "function_call") {
          try {
            input = JSON.parse(input);
          } catch {
            /* keep the string */
          }
        }
        st.tools = { ...(st.tools ?? {}), [callId]: { name, input } };
        const keys = Object.keys(st.tools);
        if (keys.length > 200) delete st.tools[keys[0]];
        out.push({ kind: "exec", harness: "codex", native_session_id: st.native, ts, call_id: callId, tool_name: name, tool_input: input, status: "started", cwd: st.cwd ?? null });
      } else if (t === "function_call_output" || t === "custom_tool_call_output") {
        const call = st.tools?.[callId];
        if (!call) return out;
        // Outputs are a string, a JSON string, or (code mode) an array of {type, text} content items.
        const o = payload.output;
        const raw = typeof o === "string" ? o : Array.isArray(o) ? o.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n") : JSON.stringify(o ?? "");
        const m = /\\?"exit_code\\?"\s*:\s*(-?\d+)|Exit code:\s*(-?\d+)|Process exited with code (-?\d+)/.exec(raw);
        const code = m ? Number(m[1] ?? m[2] ?? m[3]) : null;
        out.push({
          kind: "exec", harness: "codex", native_session_id: st.native, ts, call_id: callId, tool_name: call.name, tool_input: call.input,
          status: code == null ? (NEVER_RAN.test(raw) ? "denied" : "unconfirmed") : code === 0 ? "ok" : "error", exit_code: code, error: code ? raw.slice(0, 500) : null, cwd: st.cwd ?? null,
          // Head for exit-code markers across a script, tail for the outcome summary.
          output_text: raw.length > 64_000 ? raw.slice(0, 48_000) + "\n" + raw.slice(-16_000) : raw,
        });
        delete st.tools![callId];
      }
      return out;
    }
    default:
      return out;
  }
}

/** A rate limit window's numbers: how much of it is used (percent) and when it resets (ms), each null when absent. */
function limitWindow(v: unknown): { used: number | null; resets_at: number | null } | null {
  if (!v || typeof v !== "object") return null;
  const w = v as Record<string, unknown>;
  const used = typeof w.used_percent === "number" && Number.isFinite(w.used_percent) ? w.used_percent : null;
  const r = w.resets_at;
  // Rollouts give the reset time in seconds since the epoch.
  const resets_at = typeof r === "number" && Number.isSafeInteger(r) && r > 0 && r < 100_000_000_000 ? r * 1000 : null;
  return { used, resets_at };
}

/**
 * The provider_error of a `rate_limits` snapshot that says a usage limit was reached: `rate_limit_reached_type` is a
 * non-empty string, or a window is used 100 percent or more. One per reset time per file (st.limit_reported_resets_at):
 * every later token_count line repeats the snapshot. The reset time is the reached window's (the one the type names,
 * else the later one of the windows at 100 percent, else whichever window gives one). Only numbers are read.
 */
function codexLimitReached(v: unknown, st: CodexFileState, ts: string | null): ProviderErrorEvent | null {
  if (!v || typeof v !== "object" || !st.native) return null;
  const rl = v as Record<string, unknown>;
  const primary = limitWindow(rl.primary);
  const secondary = limitWindow(rl.secondary);
  const reachedType = typeof rl.rate_limit_reached_type === "string" ? rl.rate_limit_reached_type.trim().toLowerCase() : "";
  const full = [primary, secondary].filter((w): w is { used: number | null; resets_at: number | null } => !!w && w.used !== null && w.used >= 100);
  if (!reachedType && !full.length) return null;
  const named = reachedType.includes("secondary") ? secondary : reachedType.includes("primary") ? primary : null;
  const resets = named?.resets_at
    ?? (full.length ? Math.max(0, ...full.map((w) => w.resets_at ?? 0)) || null : null)
    ?? primary?.resets_at ?? secondary?.resets_at ?? null;
  const key = resets ?? 0;
  if (st.limit_reported_resets_at === key) return null;
  st.limit_reported_resets_at = key;
  return { kind: "provider_error", harness: "codex", native_session_id: st.native, ts, code: "usage_limit", http_status: null, quota: true, resets_at: resets, ref: `rl:${key}` };
}

function usage(
  st: CodexFileState,
  providerId: string,
  ts: string | null,
  t: Totals | null,
  rootTurn: string | null,
  group: string | null,
  modelOverride: string | null,
): ParsedEvent {
  const model = modelOverride || st.model || (st.auto_review ? "codex-auto-review" : "unknown");
  return {
    kind: "request",
    harness: "codex",
    provider: "openai",
    provider_id: providerId,
    native_session_id: st.native as string,
    ts,
    model: st.auto_review ? "codex-auto-review" : model,
    query_source: st.query_source,
    counts: codexCounts(t),
    total_input: t ? t.input : undefined,
    ...(st.fast ? { fast: st.fast } : {}),
    finalized: true,
    root_turn: rootTurn,
    source: "rollout",
    retract_group: group,
  };
}
