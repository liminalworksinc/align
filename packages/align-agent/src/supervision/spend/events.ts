// Ported from align-agent src/spend/events.ts. `exec` events are new here: tool calls read from transcripts, used
// only for sessions without native hooks.
export type Harness = string;
import type { Counts } from "./prices.ts";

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
  /** "started" for a tool call; "ok" / "error" for its result; "unconfirmed" when the log never says. */
  status: "started" | "ok" | "error" | "unconfirmed";
  exit_code?: number | null;
  error?: string | null;
  cwd?: string | null;
  /** Tool output text (capped), for outcomes that need it (Codex code-mode scripts). */
  output_text?: string | null;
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

export type ParsedEvent = UsageEvent | RootTurnEvent | SessionEvent | GapEvent | RetractEvent | ExecFromLog | PromptEvent | AssistantTextEvent;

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
