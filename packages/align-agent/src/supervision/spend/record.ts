// Spend rows are deduplicated per provider request (request_key) and priced honestly: a known model gets an
// `estimated` list price, a harness- or proxy-reported charge is `metered`, and anything else stays `unpriced` with
// its exact token counts and a reason. An unknown model is never recorded as $0.00.
import type { Db } from "../db/open.ts";
import { tx, stmt } from "../db/open.ts";
import { PRICE_TABLE_VERSION, priceRequest, speedOf, usOnlyPrice, type Counts, type Fast } from "./prices.ts";
import { attributeSpendToSpan } from "../engine/compactor.ts";
import { detectorConfig } from "../engine/detectors.ts";
import { bumpSpend } from "../engine/rollup.ts";

/** A row's source, ending with what changes its price, so that a later repricing uses the same price. */
export const pricedSource = (source: string, p: Pick<SpendInput, "fast" | "us_only">): string => `${source}${p.us_only ? ":us" : ""}${p.fast ? `:${p.fast === true ? "fast" : p.fast}` : ""}`;
/** The proxy's row for a Claude Code request, until the session log's row replaces it: the log names the session, its
 *  folder and whether a subagent made the request, which the proxy often can't see. */
export const proxyGroup = (requestId: string) => `proxy:claude-code:${requestId}`;

export type PricingBasis = "metered" | "estimated" | "unpriced";

export interface SpendInput {
  request_key: string;
  ts: number;
  session_id?: string | null;
  harness: string;
  workstream_id?: string | null;
  provider: string;
  model: string;
  query_source?: "main" | "subagent" | "auxiliary";
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
  cache_write_unsplit?: number;
  /** Provider total input for long-context checks when it differs from fresh input (OpenAI includes cached tokens). */
  total_input_for_long_context?: number;
  /** A charge the harness or provider reported directly, in micro-USD. Makes the row `metered`. */
  metered_cost_micros?: number | null;
  source?: string;
  /** The speed it ran at when not the standard one. */
  fast?: Fast;
  /** Asked for with US-only inference. */
  us_only?: boolean;
  /** Rows sharing a group can be retracted together (Codex token_count rows once token_usage_record appears). */
  retract_group?: string | null;
  /** The source's counters were missing or invalid: record the row unpriced with this reason, whatever the model. */
  force_unpriced?: string | null;
}

export interface SpendRecord {
  request_key: string;
  inserted: boolean;
  cost_micros: number | null;
  pricing_basis: PricingBasis;
  unpriced_reason: string | null;
  span_id: string | null;
}

export function priceSpend(s: SpendInput): { cost_micros: number | null; pricing_basis: PricingBasis; unpriced_reason: string | null; table_version?: string } {
  if (s.force_unpriced) return { cost_micros: null, pricing_basis: "unpriced", unpriced_reason: s.force_unpriced };
  if (s.metered_cost_micros != null && Number.isSafeInteger(s.metered_cost_micros) && s.metered_cost_micros >= 0) {
    return { cost_micros: s.metered_cost_micros, pricing_basis: "metered", unpriced_reason: null };
  }
  const counts: Counts = {
    input: s.input_tokens ?? 0,
    output: s.output_tokens ?? 0,
    cache_read: s.cache_read_tokens ?? 0,
    cache_write_5m: s.cache_write_5m ?? 0,
    cache_write_1h: s.cache_write_1h ?? 0,
    cache_write_unsplit: s.cache_write_unsplit ?? 0,
  };
  const r = priceRequest(s.model, counts, s.total_input_for_long_context, { at: s.ts, fast: s.fast });
  if (r.est_list_usd_micros == null) return { cost_micros: null, pricing_basis: "unpriced", unpriced_reason: r.unpriced ?? "unknown_model" };
  return { cost_micros: s.us_only ? usOnlyPrice(r.est_list_usd_micros) : r.est_list_usd_micros, pricing_basis: "estimated", unpriced_reason: null, table_version: r.table_version };
}

const nonNeg = (n: number | undefined) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0);

export function recordSpend(db: Db, s: SpendInput): SpendRecord {
  return tx(db, () => {
    const existing = stmt(db, "SELECT cost_micros, pricing_basis, unpriced_reason, span_id FROM spend_events WHERE request_key = ?").get(s.request_key) as
      | { cost_micros: number | null; pricing_basis: PricingBasis; unpriced_reason: string | null; span_id: string | null }
      | undefined;
    if (existing) return { request_key: s.request_key, inserted: false, ...existing };
    const priced = priceSpend(s);
    const sess = s.session_id
      ? (stmt(db, "SELECT workstream_id, repo_root FROM sessions WHERE session_id = ?").get(s.session_id) as { workstream_id: string; repo_root: string | null } | undefined)
      : undefined;
    const workstream = s.workstream_id ?? sess?.workstream_id ?? null;
    const repo_root = sess?.repo_root ?? null;
    const span_id = s.session_id ? attributeSpendToSpan(db, s.session_id, s.ts, priced.cost_micros, priced.pricing_basis) : null;
    stmt(db,
      `INSERT INTO spend_events (request_key, ts, session_id, span_id, harness, workstream_id, repo_root, provider, model, query_source,
        input_tokens, output_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, cache_write_unsplit,
        cost_micros, pricing_basis, unpriced_reason, price_table_version, source, retract_group)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      s.request_key, s.ts, s.session_id ?? null, span_id, s.harness, workstream, repo_root, s.provider, s.model, s.query_source ?? "main",
      nonNeg(s.input_tokens), nonNeg(s.output_tokens), nonNeg(s.cache_read_tokens), nonNeg(s.cache_write_5m), nonNeg(s.cache_write_1h),
      nonNeg(s.cache_write_unsplit), priced.cost_micros, priced.pricing_basis, priced.unpriced_reason,
      priced.pricing_basis === "estimated" ? (priced.table_version ?? PRICE_TABLE_VERSION) : null, s.source ?? null, s.retract_group ?? null,
    );
    bumpSpend(db, {
      ts: s.ts, workstream_id: workstream, repo_root, harness: s.harness, model: s.model, pricing_basis: priced.pricing_basis, cost_micros: priced.cost_micros,
      input: nonNeg(s.input_tokens), output: nonNeg(s.output_tokens), cache_read: nonNeg(s.cache_read_tokens),
      cache_write: nonNeg(s.cache_write_5m) + nonNeg(s.cache_write_1h) + nonNeg(s.cache_write_unsplit),
    });
    if (s.session_id && priced.cost_micros) {
      const cfg = detectorConfig();
      const sum = (
        stmt(db, "SELECT COALESCE(SUM(cost_micros), 0) AS m FROM spend_events WHERE session_id = ? AND ts > ? AND ts <= ?").get(s.session_id, s.ts - cfg.spend_spike_window_ms, s.ts) as { m: number }
      ).m;
      if (sum > cfg.spend_spike_micros) {
        stmt(db, "INSERT INTO spend_alerts (ts, session_id, workstream_id, repo_root, harness, sum_30m_micros, threshold_micros) VALUES (?,?,?,?,?,?,?)").run(
          s.ts, s.session_id, workstream, repo_root, s.harness, sum, cfg.spend_spike_micros,
        );
      }
    }
    return { request_key: s.request_key, inserted: true, cost_micros: priced.cost_micros, pricing_basis: priced.pricing_basis, unpriced_reason: priced.unpriced_reason, span_id };
  });
}

/** Remove every spend row in a retract group, reversing its rollup and span cost. Returns rows removed. */
export function retractSpend(db: Db, group: string): number {
  return tx(db, () => {
    const rows = stmt(db, "SELECT * FROM spend_events WHERE retract_group = ?").all(group) as any[];
    for (const r of rows) {
      bumpSpend(db, {
        ts: r.ts, workstream_id: r.workstream_id, repo_root: r.repo_root, harness: r.harness, model: r.model, pricing_basis: r.pricing_basis, cost_micros: r.cost_micros,
        input: r.input_tokens, output: r.output_tokens, cache_read: r.cache_read_tokens, cache_write: r.cache_write_5m + r.cache_write_1h + r.cache_write_unsplit,
      }, -1);
      if (r.span_id && r.cost_micros) stmt(db, "UPDATE exec_spans SET cost_micros = MAX(0, COALESCE(cost_micros, 0) - ?) WHERE span_id = ?").run(r.cost_micros, r.span_id);
    }
    return Number(stmt(db, "DELETE FROM spend_events WHERE retract_group = ?").run(group).changes);
  });
}

/** Recompute a span's cost, weakest basis and unpriced count from the spend rows attached to it. */
function recomputeSpan(db: Db, span_id: string): void {
  const rows = stmt(db, "SELECT pricing_basis AS b, cost_micros AS c FROM spend_events WHERE span_id = ?").all(span_id) as { b: PricingBasis; c: number | null }[];
  const rank: Record<PricingBasis, number> = { metered: 0, estimated: 1, unpriced: 2 };
  const basis = rows.reduce<PricingBasis | null>((w, r) => (w == null || rank[r.b] > rank[w] ? r.b : w), null);
  const span = stmt(db, "SELECT stats_json FROM exec_spans WHERE span_id = ?").get(span_id) as { stats_json: string } | undefined;
  if (!span) return;
  const stats = JSON.parse(span.stats_json);
  stats.unpriced_requests = rows.filter((r) => r.b === "unpriced").length;
  stmt(db, "UPDATE exec_spans SET cost_micros = ?, pricing_basis = ?, stats_json = ? WHERE span_id = ?").run(
    rows.length ? rows.reduce((t, r) => t + (r.c ?? 0), 0) : null, basis, JSON.stringify(stats), span_id,
  );
}

/**
 * Price rows recorded as unknown_model for models a price override now covers, keeping rollups and span costs in step.
 * Exact token counts were kept, so the estimate is the same one the row would have had at ingest. Returns rows priced.
 */
export function repriceUnknown(db: Db, models: string[]): number {
  if (!models.length) return 0;
  return tx(db, () => {
    const ph = models.map(() => "?").join(",");
    // Unknown models, and long-context rows a card's second tier now covers (exact counts were kept for both).
    const rows = stmt(db, `SELECT * FROM spend_events WHERE pricing_basis = 'unpriced' AND unpriced_reason IN ('unknown_model','long_context_unmodeled') AND model IN (${ph})`).all(...models) as any[];
    const spans = new Set<string>();
    let n = 0;
    for (const r of rows) {
      const p = priceSpend({
        request_key: r.request_key, ts: r.ts, harness: r.harness, provider: r.provider, model: r.model,
        input_tokens: r.input_tokens, output_tokens: r.output_tokens, cache_read_tokens: r.cache_read_tokens,
        cache_write_5m: r.cache_write_5m, cache_write_1h: r.cache_write_1h, cache_write_unsplit: r.cache_write_unsplit,
        fast: speedOf(String(r.source ?? "").split(":").at(-1)), us_only: /:us(:\w+)?$/.test(r.source ?? ""),
      });
      if (p.pricing_basis === "unpriced") {
        if (p.unpriced_reason !== r.unpriced_reason) stmt(db, "UPDATE spend_events SET unpriced_reason = ? WHERE request_key = ?").run(p.unpriced_reason, r.request_key);
        continue;
      }
      const roll = { ts: r.ts, workstream_id: r.workstream_id, repo_root: r.repo_root, harness: r.harness, model: r.model, input: r.input_tokens, output: r.output_tokens, cache_read: r.cache_read_tokens, cache_write: r.cache_write_5m + r.cache_write_1h + r.cache_write_unsplit };
      bumpSpend(db, { ...roll, pricing_basis: "unpriced", cost_micros: null }, -1);
      bumpSpend(db, { ...roll, pricing_basis: p.pricing_basis, cost_micros: p.cost_micros }, 1);
      stmt(db, "UPDATE spend_events SET cost_micros = ?, pricing_basis = ?, unpriced_reason = NULL, price_table_version = ? WHERE request_key = ?").run(p.cost_micros, p.pricing_basis, p.table_version ?? PRICE_TABLE_VERSION, r.request_key);
      if (r.span_id) spans.add(r.span_id);
      n++;
    }
    for (const s of spans) recomputeSpan(db, s);
    return n;
  });
}
