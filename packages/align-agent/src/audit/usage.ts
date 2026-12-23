// What the sessions used, at list price, for the block that opens `align audit`. It is worked out the way
// `align audit --spend` does it: the same parsers, the same price table, and each request once however often the logs
// repeat it. So the same days give the same figure in both. Of a request, only its token counts, model, time and
// session id are kept.

import { BLOAT_TOKENS } from "../supervision/engine/mc-thresholds.ts";
import { claudeRequest, initClaudeState } from "../supervision/spend/claude.ts";
import { initCodexState, parseCodexLine } from "../supervision/spend/codex.ts";
import type { ParsedEvent, UsageEvent } from "../supervision/spend/events.ts";
import { priceRequest, usOnlyPrice } from "../supervision/spend/prices.ts";

type Tool = "claude" | "codex";
type Row = Record<string, unknown>;

/** The requests read so far, by the tool and the provider's id for each. `written`: when the log it is from was last
 *  written. */
export type Requests = Map<string, { tool: Tool; at: number; event: UsageEvent; written: number }>;

export interface UsageLog {
  /** Take one line of the log: its text, and the object in it when the reader has parsed it already. */
  line(text: string, row?: Row): void;
  /** The session the log's requests belong to, by the tool's own id: for a subagent's log, its parent's. */
  session(): string | null;
}

/** Whether a Codex line records what was said or done, which is most of a log and holds no usage. The parser picks what
 *  it needs from the others. A line that was not parsed is told by its first characters, where Codex writes the type. */
const codexContent = (text: string, row?: Row) => (row ? row.type === "response_item" : /^\{[^{]*?"type":\s*"response_item"/.test(text.slice(0, 400)));

/** Reads the requests in one log into `into`. A resumed session can copy an earlier one's requests into its own log:
 *  they count once, for the log that was last written first, as in `--spend`. */
export function usageLog(tool: Tool, path: string, written: number, into: Requests): UsageLog {
  let last = NaN;
  let replaceable: string[] = []; // Codex's running counts, which its own records of the same requests replace
  const keep = (ev: ParsedEvent | null) => {
    if (ev?.kind === "retract") { for (const key of replaceable) into.delete(key); replaceable = []; return; }
    if (ev?.kind !== "request") return;
    const t = Date.parse(ev.ts ?? "");
    if (Number.isFinite(t)) last = t;
    const key = `${tool}:${ev.provider_id}`;
    const had = into.get(key);
    if (had && (had.event.finalized !== ev.finalized ? had.event.finalized : had.written < written)) return;
    into.set(key, { tool, at: last, event: ev, written });
    if (ev.retract_group) replaceable.push(key);
  };
  if (tool === "codex") {
    const state = initCodexState(path);
    return { session: () => state.native, line: (text, row) => { if (!codexContent(text, row)) for (const ev of parseCodexLine(text, state)) keep(ev); } };
  }
  const state = initClaudeState(path);
  return {
    session: () => state.session_id,
    line(text, row) {
      if (!row) {
        if (!text.includes('"usage"')) return;
        try { row = JSON.parse(text) as Row; } catch { return; }
        if (!row || typeof row !== "object") return;
      }
      if (!state.subagent && typeof row.sessionId === "string" && row.sessionId) state.session_id = row.sessionId;
      if (row.type === "assistant" && row.isApiErrorMessage !== true && state.session_id) keep(claudeRequest(row, state.session_id, state.subagent, null));
    },
  };
}

export interface Spend {
  requests: number;
  /** Sessions with a request in the days shown, and those of them the person typed in. */
  sessions: number;
  typedSessions: number;
  usd: number;
  typedUsd: number;
  byTool: Record<Tool, { requests: number; usd: number }>;
  /** Requests that each sent more than BLOAT_TOKENS of context, and what they cost. */
  large: { requests: number; usd: number };
  /** Requests with no list price. `autoReview`: every one of them is Codex's own review, which has none. */
  unpriced: { requests: number; autoReview: boolean };
}

/** What the requests that `shown` accepts cost at list price. Null when there is none. `typed` holds the sessions the
 *  person typed in, as `<tool>:<the tool's own session id>`. */
export function spendOf(requests: Requests, shown: (at: number, session: string) => boolean, typed: ReadonlySet<string>): Spend | null {
  const micros = { claude: 0, codex: 0, typed: 0, large: 0 };
  const sessions = new Set<string>();
  const out = { claude: 0, codex: 0, large: 0, unpriced: 0, autoReview: 0 };
  for (const { tool, at, event } of requests.values()) {
    const session = `${tool}:${event.native_session_id}`;
    if (!shown(at, session)) continue;
    out[tool]++;
    sessions.add(session);
    const c = event.counts;
    const price = c ? priceRequest(event.model, c, event.total_input, { at, fast: event.fast }) : null;
    const list = price?.est_list_usd_micros ?? 0;
    const cost = event.us_only ? usOnlyPrice(list) : list;
    if (price?.est_list_usd_micros == null) { out.unpriced++; if (price?.unpriced === "auto_review_unpriced") out.autoReview++; }
    micros[tool] += cost;
    if (typed.has(session)) micros.typed += cost;
    if (c && c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h + c.cache_write_unsplit > BLOAT_TOKENS) { out.large++; micros.large += cost; }
  }
  if (!sessions.size) return null;
  const usd = (n: number) => n / 1e6;
  return {
    requests: out.claude + out.codex,
    sessions: sessions.size,
    typedSessions: [...sessions].filter((s) => typed.has(s)).length,
    usd: usd(micros.claude + micros.codex),
    typedUsd: usd(micros.typed),
    byTool: { claude: { requests: out.claude, usd: usd(micros.claude) }, codex: { requests: out.codex, usd: usd(micros.codex) } },
    large: { requests: out.large, usd: usd(micros.large) },
    unpriced: { requests: out.unpriced, autoReview: out.unpriced > 0 && out.unpriced === out.autoReview },
  };
}
