// Ported from align-agent src/spend/claude.ts, plus tool_use/tool_result extraction (workers/tailer.ts exec).
// Claude Code transcript parser (~/.claude/projects/<proj>/<session>.jsonl and <session>/subagents/**/agent-*.jsonl).
// Ported rules from liminal-desktop session_reader.rs:
// - One line per content block repeats the message usage, so a request is keyed by requestId (else message.id) and
//   the finalized row (non-empty stop_reason) wins; unfinalized rows are kept locally but never uploaded.
// - Subagent transcripts fold into the parent session; they never add root turns.
// - Cache writes keep their 5m/1h tier; an untyped cache-write total is kept as cache_write_unsplit (priced as unpriced).
import path from "node:path";
import type { Counts } from "./prices.ts";
import { count, isConnectionCode, isoOrNull, MIN_ASSISTANT_CHARS, providerCode, providerRef, type GapEvent, type ParsedEvent, type ProviderErrorEvent, type UsageEvent } from "./events.ts";

export interface ClaudeFileState {
  session_id: string | null;
  prompt_id: string | null;
  subagent: boolean;
  /** The subagent whose log this is, from its file name (agent-<id>.jsonl), which is the id its hooks send. */
  agent_id?: string | null;
  cwd: string | null;
  /** Other working folders later lines named (at most 8), so a session that left its folder is known to have. */
  other_cwds?: string[];
  /** Tool calls seen but not yet answered, so a tool_result knows its tool. */
  tools?: Record<string, { name: string; input: unknown }>;
}

export function initClaudeState(file: string): ClaudeFileState {
  const parts = file.split(path.sep);
  const i = parts.lastIndexOf("subagents");
  if (i > 0) return { session_id: parts[i - 1], prompt_id: null, subagent: true, agent_id: /^agent-([\w-]+)\.jsonl$/.exec(parts[parts.length - 1])?.[1] ?? null, cwd: null };
  return { session_id: path.basename(file, ".jsonl"), prompt_id: null, subagent: false, cwd: null };
}

/** Usage counters from a transcript `message.usage`. null = invalid (unpriced). */
export function claudeCounts(u: unknown): Counts | null {
  if (!u || typeof u !== "object") return null;
  const usage = u as Record<string, unknown>;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === null || output === null || Number.isNaN(input) || Number.isNaN(output)) return null;
  const cacheRead = count(usage.cache_read_input_tokens) ?? 0;
  const total = count(usage.cache_creation_input_tokens);
  let w5 = 0;
  let w1 = 0;
  let unsplit = 0;
  const cc = usage.cache_creation;
  if (cc && typeof cc === "object") {
    const d = cc as Record<string, unknown>;
    w5 = count(d.ephemeral_5m_input_tokens) ?? 0;
    w1 = count(d.ephemeral_1h_input_tokens) ?? 0;
    if (total !== null) {
      if (Number.isNaN(total)) return null;
      if (w5 + w1 > total) return null;
      unsplit = total - (w5 + w1);
    }
  } else if (total !== null) {
    unsplit = total;
  }
  const c: Counts = { input, output, cache_read: cacheRead, cache_write_5m: w5, cache_write_1h: w1, cache_write_unsplit: unsplit };
  return Object.values(c).every((n) => Number.isSafeInteger(n) && n >= 0) ? c : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

export function parseClaudeLine(line: string, st: ClaudeFileState): ParsedEvent[] {
  if (!line.trim()) return [];
  // Only usage rows and prompt rows matter once the session's cwd is known.
  if ((st.cwd || st.subagent) && !line.includes('"usage"') && !line.includes('"promptId"') && !line.includes('"tool_use') && !line.includes('"tool_result"') && !line.includes('"type":"user"') && !line.includes('"isApiErrorMessage"')) return [];
  let row: Record<string, unknown>;
  try {
    const v = JSON.parse(line);
    if (!v || typeof v !== "object") return [{ kind: "gap", reason: "malformed_line" }];
    row = v as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const out: ParsedEvent[] = [];
  if (!st.subagent) {
    const sid = str(row.sessionId);
    if (sid) st.session_id = sid;
    const cwd = str(row.cwd);
    if (cwd && !st.cwd) {
      st.cwd = cwd;
      if (st.session_id) out.push({ kind: "session", harness: "claude-code", native_session_id: st.session_id, cwd, ts: isoOrNull(row.timestamp) });
    } else if (cwd && cwd !== st.cwd && !(st.other_cwds || []).includes(cwd) && (st.other_cwds || []).length < 8) {
      st.other_cwds = [...(st.other_cwds || []), cwd];
      if (st.session_id) out.push({ kind: "session", harness: "claude-code", native_session_id: st.session_id, cwd, ts: isoOrNull(row.timestamp) });
    }
  }
  const session = st.session_id;
  if (!session) return out;
  const type = row.type;
  const main = !st.subagent && row.isSidechain !== true;
  // A model call the provider refused or failed (a usage limit, an overload, a sign-in problem): one provider_error and
  // nothing else from the line. Its message is text Claude Code wrote itself (model "<synthetic>"), not a reply.
  if (type === "assistant" && row.isApiErrorMessage === true) {
    const err = claudeProviderError(row, session);
    if (err) out.push(err);
    return out;
  }
  // Only real conversation lines carry tool calls. Other line types (e.g. "api-request-blob") replay earlier messages
  // with no timestamp of their own and must not be read as new activity.
  if (type === "assistant" || type === "user") out.push(...claudeTools(row, session, st));
  if (type === "user") {
    if (!st.subagent && row.isSidechain !== true && row.isMeta !== true && row.isCompactSummary !== true) {
      const m = row.message && typeof row.message === "object" ? (row.message as Record<string, unknown>) : null;
      const c = m?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? (c as any[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "";
      // No hook reports an interrupted turn: this line is the only sign that the agent stopped.
      if (/^\s*\[Request interrupted by user/.test(text)) out.push(turnEnd(row, session, true));
      else if (text.trim()) out.push({ kind: "prompt", harness: "claude-code", native_session_id: session, ts: isoOrNull(row.timestamp), text });
    }
    const pid = str(row.promptId);
    if (pid && !st.subagent && pid !== st.prompt_id && row.isSidechain !== true) {
      st.prompt_id = pid;
      const ts = isoOrNull(row.timestamp);
      if (ts) out.push({ kind: "root_turn", harness: "claude-code", native_session_id: session, root_turn: pid, ts });
    }
    return out;
  }
  if (type !== "assistant") return out;
  const m = row.message && typeof row.message === "object" ? (row.message as Record<string, unknown>) : null;
  if (m && main && m.stop_reason === "end_turn") out.push(turnEnd(row, session));
  // What the main agent said: its text blocks (thinking and tool calls are not prose for the user).
  if (m && main && Array.isArray(m.content)) {
    const text = (m.content as any[]).filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim()).map((b) => b.text.trim()).join("\n\n");
    if (text.length >= MIN_ASSISTANT_CHARS && str(m.model) !== "<synthetic>") out.push({ kind: "assistant_text", harness: "claude-code", native_session_id: session, ts: isoOrNull(row.timestamp), text, final: m.stop_reason === "end_turn" });
  }
  const request = claudeRequest(row, session, st.subagent, st.prompt_id);
  if (request) out.push(request);
  return out;
}

/** The request an assistant line holds the usage of. Null when it holds none, a gap when nothing in it names the request. */
export function claudeRequest(row: Record<string, unknown>, session: string, subagentLog: boolean, rootTurn: string | null): UsageEvent | GapEvent | null {
  const m = row.message && typeof row.message === "object" ? (row.message as Record<string, unknown>) : null;
  if (!m || !m.usage) return null;
  const model = str(m.model);
  if (!model || model === "<synthetic>") return null;
  const reqId = str(row.requestId) || str(row.request_id);
  const msgId = str(m.id);
  const uuid = str(row.uuid);
  const providerId = reqId ? reqId : msgId ? `msg:${msgId}` : uuid ? `uuid:${uuid}` : null;
  if (!providerId) return { kind: "gap", reason: "unkeyed_request" };
  const subagent = subagentLog || row.isSidechain === true;
  return {
    kind: "request",
    harness: "claude-code",
    provider: "anthropic",
    provider_id: providerId,
    native_session_id: session,
    ts: isoOrNull(row.timestamp),
    model,
    query_source: subagent ? "subagent" : "main",
    counts: claudeCounts(m.usage),
    ...((m.usage as Record<string, unknown>).speed === "fast" ? { fast: true } : {}),
    ...((m.usage as Record<string, unknown>).inference_geo === "us" ? { us_only: true } : {}),
    finalized: typeof m.stop_reason === "string" && m.stop_reason.length > 0,
    root_turn: subagent ? str(row.promptId) : rootTurn,
    source: "transcript",
  };
}

const turnEnd = (row: Record<string, unknown>, session: string, interrupted = false): ParsedEvent => ({ kind: "turn_end", harness: "claude-code", native_session_id: session, ts: isoOrNull(row.timestamp), interrupted });

/**
 * The result text of a call that never ran: the person refused it, permission was missing, or a hook denied it. Claude
 * Code marks these as errors, as it does a command that ran and failed, whose text begins with its exit code.
 */
const NEVER_RAN = /^(?:The user doesn't want to (?:proceed with this tool use|take this action)|\[Request interrupted by user for tool use\]|Permission to use \S+ |Permission for this (?:action|command|tool)\b|Claude requested permissions? to |This command requires approval|(?:Hook )?PreToolUse:\S+ (?:hook error|denied)|Align(?: guardrail)?: )/;

/** A reset time in ms since the epoch from a log value in seconds (or already in ms); null when it is neither. */
export function resetMs(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) return null;
  if (v < 100_000_000_000) return v * 1000;
  return v < 100_000_000_000_000 ? v : null;
}

/**
 * The provider_error of an API error line (`"isApiErrorMessage": true`). Only these fields are read: `error` (the
 * short name), `apiError` (a second short name, kept only when it says the call never reached the provider),
 * `apiErrorStatus`, `quotaLimits.status` and `quotaLimits.resetsAt` (seconds), and `uuid` or `requestId` as the ref.
 * A line with no id and no timestamp cannot be told from a second reading of itself, so it gives nothing.
 *
 * A call that failed because the connection failed (the machine was offline) is written with error "server_error",
 * apiError "connection_failed" and no status. Its code is stored as "connection_failed": the provider did not refuse
 * anything, and engine/detectors.ts never counts that code as an overload.
 */
function claudeProviderError(row: Record<string, unknown>, session: string): ProviderErrorEvent | null {
  const ts = isoOrNull(row.timestamp);
  const ref = providerRef(row.uuid) ?? providerRef(row.requestId) ?? providerRef(row.request_id) ?? (ts ? `t:${Date.parse(ts)}` : null);
  if (!ref) return null;
  const status = row.apiErrorStatus;
  const limits = row.quotaLimits && typeof row.quotaLimits === "object" ? (row.quotaLimits as Record<string, unknown>) : null;
  const detail = providerCode(row.apiError);
  return {
    kind: "provider_error",
    harness: "claude-code",
    native_session_id: session,
    ts,
    code: isConnectionCode(detail) ? detail : providerCode(row.error),
    http_status: typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    quota: limits?.status === "rejected",
    resets_at: resetMs(limits?.resetsAt) ?? resetMs(row.resetsAt),
    ref,
  };
}

/** tool_use blocks (assistant) and tool_result blocks (user) as exec events keyed by the tool_use id. */
function claudeTools(row: Record<string, unknown>, session: string, st: ClaudeFileState): ParsedEvent[] {
  const m = row.message && typeof row.message === "object" ? (row.message as Record<string, unknown>) : null;
  const content = m && Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [];
  const out: ParsedEvent[] = [];
  // Where the call was made: the line's own folder and branch, since a session can move between checkouts.
  const branch = str(row.gitBranch);
  const at = {
    kind: "exec" as const, harness: "claude-code", native_session_id: session, ts: isoOrNull(row.timestamp), cwd: str(row.cwd) ?? st.cwd,
    ...(branch && branch !== "HEAD" ? { git_branch: branch } : {}), ...(st.agent_id ? { subagent_id: st.agent_id } : {}),
  };
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
      st.tools = { ...(st.tools ?? {}), [b.id]: { name: b.name, input: b.input } };
      const keys = Object.keys(st.tools);
      if (keys.length > 200) delete st.tools[keys[0]];
      out.push({ ...at, call_id: b.id, tool_name: b.name, tool_input: b.input, status: "started" });
    } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
      const call = st.tools?.[b.tool_use_id];
      if (!call) continue;
      const text = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as any[]).map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n") : "";
      const code = /Exit code (\d+)/.exec(text);
      const failed = b.is_error === true;
      const result = (row.toolUseResult && typeof row.toolUseResult === "object" ? row.toolUseResult : {}) as Record<string, unknown>;
      const refused = failed && (row.toolUseResult === "User rejected tool use" || NEVER_RAN.test(text));
      out.push({
        ...at, call_id: b.tool_use_id, tool_name: call.name, tool_input: call.input,
        status: refused ? "denied" : failed ? "error" : "ok", exit_code: code ? Number(code[1]) : null, error: failed ? text.slice(0, 500) : null,
        ...(result.backgroundTaskId || result.backgroundedByUser === true ? { background: true } : {}),
        output_text: text.length > 16_384 ? text.slice(-16_384) : text,
      });
      delete st.tools![b.tool_use_id];
    }
  }
  return out;
}
