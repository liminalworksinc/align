// Ported from align-agent src/spend/events.ts. `exec` events are new here: tool calls read from transcripts. They are
// the record of a session without native hooks, and fill in what the hooks of any other session did not deliver.
export type Harness = string;
import type { Counts, Fast } from "./prices.ts";

export type QuerySource = "main" | "subagent" | "auxiliary" | "unknown";
export type UsageSource = "transcript" | "rollout" | "manifest";

export interface UsageEvent {
  kind: "request";
  harness: Harness;
  provider: string;
  /** Provider request identity, namespaced: req_..., msg:..., uuid:..., resp_..., tc:... */
  provider_id: string;
  native_session_id: string;
  ts: string | null;
  model: string;
  query_source: QuerySource;
  /** null = counters were missing or invalid; the row is kept but unpriced. */
  counts: Counts | null;
  /** Provider's full input count when it differs from fresh input (OpenAI includes cached tokens). */
  total_input?: number;
  /** The speed it ran at when not the standard one, which has its own price: true is fast mode. */
  fast?: Fast;
  /** Asked for with US-only inference, which costs more (prices.ts usOnlyPrice). */
  us_only?: boolean;
  finalized: boolean;
  root_turn: string | null;
  source: UsageSource;
  /** Rows sharing a group can be retracted together (Codex token_count rows once token_usage_record appears). */
  retract_group?: string | null;
  harness_cost_usd_micros?: number | null;
}

export interface RootTurnEvent {
  kind: "root_turn";
  harness: Harness;
  native_session_id: string;
  root_turn: string;
  ts: string;
}

export interface SessionEvent {
  kind: "session";
  harness: Harness;
  native_session_id: string;
  cwd: string | null;
  ts: string | null;
  /** A subagent conversation's parent session: its folder is used when the subagent's own is unknown. */
  parent_session_id?: string | null;
  /** The model the session runs, when the transcript names it (Codex rollouts). */
  model?: string | null;
}

export interface GapEvent {
  kind: "gap";
  reason: string;
}

export interface RetractEvent {
  kind: "retract";
  group: string;
}

export interface ExecFromLog {
  kind: "exec";
  harness: Harness;
  native_session_id: string;
  ts: string | null;
  call_id: string;
  tool_name: string;
  tool_input?: unknown;
  /**
   * "started" for a tool call; "ok" / "error" for its result; "denied" when it never ran (the person or a hook refused
   * it); "unconfirmed" when the log never says.
   */
  status: "started" | "ok" | "error" | "denied" | "unconfirmed";
  exit_code?: number | null;
  error?: string | null;
  cwd?: string | null;
  /** The branch the log names for this line; absent when it names none. */
  git_branch?: string | null;
  /** The subagent that made the call, as the hooks name it. */
  subagent_id?: string | null;
  /** Tool output text (capped), for outcomes that need it (Codex code-mode scripts). */
  output_text?: string | null;
  /** The command went on in the background: this result came before it finished. */
  background?: boolean;
}

/** The main agent's turn ended: it finished, the person interrupted it, or the provider refused to go on. */
export interface TurnEndEvent {
  kind: "turn_end";
  harness: Harness;
  native_session_id: string;
  ts: string | null;
  /** The person stopped it. */
  interrupted?: boolean;
}

/** Text the user typed (wrappers are filtered later by cleanPrompt). */
export interface PromptEvent {
  kind: "prompt";
  harness: Harness;
  native_session_id: string;
  ts: string | null;
  text: string;
}

/** A finalized, substantive main-thread assistant reply (prose only: no thinking, no tool calls). */
export interface AssistantTextEvent {
  kind: "assistant_text";
  harness: Harness;
  native_session_id: string;
  ts: string | null;
  text: string;
  /** The turn's final reply (end_turn, final_answer, a step with no tool calls), not narration before a tool call. */
  final: boolean;
}

/** Replies shorter than this ("Done.", "Running the tests now") say nothing about where the work stands. */
export const MIN_ASSISTANT_CHARS = 20;

/**
 * The provider refused or failed a model call (spec 5.2.3): a usage limit was reached, or the service was overloaded.
 * It is not usage: nothing was billed, and no text of the transcript line is kept, only these fields. The tailer
 * stores it as a `control` event (tool_name "ProviderError"), which engine/detectors.ts quotaOrOverload reads.
 */
export interface ProviderErrorEvent {
  kind: "provider_error";
  harness: Harness;
  native_session_id: string;
  ts: string | null;
  /**
   * The provider's short error name, lower case, `[a-z_]{1,40}` ("rate_limit", "overloaded_error", "usage_limit"),
   * else "unknown". "connection_failed" (isConnectionCode) when the call never reached the provider.
   */
  code: string;
  /** The HTTP status of the failed call (100 to 599), when the log gives one. */
  http_status: number | null;
  /** True when a usage limit was reached (waiting a minute does not help); false for a transient failure. */
  quota: boolean;
  /** When the limit resets (ms since the epoch), when the log gives it. */
  resets_at: number | null;
  /** Identifies the failure within its session, so reading the same line twice stores one row. */
  ref: string;
}

/** The longest ProviderErrorEvent.ref kept (ids are far shorter). */
export const PROVIDER_REF_MAX = 80;

/** A provider error name as stored: lower case `[a-z_]{1,40}`, anything else "unknown". */
export function providerCode(v: unknown): string {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return /^[a-z_]{1,40}$/.test(s) ? s : "unknown";
}

/**
 * Whether a provider error code (providerCode) says the call never reached the provider: the connection failed, the
 * network is down, the name did not resolve. No other coding app cures that, so it is never counted as provider load.
 */
export function isConnectionCode(code: string): boolean {
  return /connection|network|offline|unreachable|dns|socket/.test(code);
}

/** A ref safe to store in a call id: word characters, ".", ":" and "-" only, at most PROVIDER_REF_MAX; else null. */
export function providerRef(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : "";
  return s.length > 0 && s.length <= PROVIDER_REF_MAX && /^[\w.:-]+$/.test(s) ? s : null;
}

/** The tool_name of the `control` event the tailer stores for a ProviderErrorEvent. */
export const PROVIDER_ERROR_TOOL = "ProviderError";

/**
 * The stored error text of a provider error: "<code> <http status or -> <quota or transient>", for example
 * "rate_limit 429 quota" or "overloaded_error 529 transient". Three plain words: nothing from the transcript line.
 */
export function providerErrorText(ev: Pick<ProviderErrorEvent, "code" | "http_status" | "quota">): string {
  return `${providerCode(ev.code)} ${ev.http_status ?? "-"} ${ev.quota ? "quota" : "transient"}`;
}

export type ParsedEvent = UsageEvent | RootTurnEvent | SessionEvent | GapEvent | RetractEvent | ExecFromLog | TurnEndEvent | PromptEvent | AssistantTextEvent | ProviderErrorEvent;

export function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function count(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000_000 ? n : NaN;
}
