import { LOCAL_V3_LIMITS, parseLocalV3Workstream, type LocalV3Workstream } from "./local-v3.ts";
import type { Db } from "../db/open.ts";

/** Trusted fixture caller scope, not fields accepted from a model. */
export interface LocalV3EvidenceScope {
  readonly workstream_id: string;
  readonly owner_id: string;
}

export function fixtureInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError("Invalid fixture evidence integer");
  }
}

/** Keep scope authorization and projection on the same SQLite snapshot, including across connections. */
export function withLocalV3EvidenceSnapshot<T>(db: Db, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec("BEGIN");
  try {
    const result = read();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function requireLocalV3Owner(db: Db, scope: LocalV3EvidenceScope): LocalV3Workstream {
  const row = db.prepare(`SELECT workstream_id, owner_id, repo_id, base_sha, fixture_kind, policy_version,
    budget_epoch, soft_budget_micros, hard_budget_micros, created_at, updated_at
    FROM local_v3_workstreams WHERE workstream_id=? AND owner_id=?`).get(scope.workstream_id, scope.owner_id);
  if (!row) throw new Error("Fixture workstream unavailable");
  return parseLocalV3Workstream(row);
}

export type LocalV3MeterSnapshot = Readonly<{
  // Null means no observed quantity of that basis (not zero or proof of completeness).
  metered_micros: number | null;
  estimated_micros: number | null;
  priced_micros: number | null;
  priced_requests: number;
  unpriced_requests: number;
  measured_input_tokens: number | null;
  measured_output_tokens: number | null;
  evidence_through: number | null;
  quality: "metered_only" | "partial" | "unknown";
}>;

export const LOCAL_V3_CUMULATIVE_SOURCE = "local_v3_fixture_cumulative";

const MAX_FIXTURE_SPEND_ROWS = 50_000;
const MAX_FIXTURE_SESSIONS = 256;

function add(sum: number | null, value: number, maximum: number): number {
  const result = (sum ?? 0) + value;
  fixtureInteger(result, 0, maximum);
  return result;
}

/** Summarize priced evidence and measured tokens without reading request keys, models, labels, or payloads. */
export function readLocalV3Spend(db: Db, scope: LocalV3EvidenceScope, now: number): LocalV3MeterSnapshot {
  return withLocalV3EvidenceSnapshot(db, () => summarizeLocalV3Spend(db, requireLocalV3Owner(db, scope), now));
}

/** Internal: caller must resolve the workstream and keep this query in that same SQLite snapshot. */
export function summarizeLocalV3Spend(db: Db, workstream: LocalV3Workstream, now: number): LocalV3MeterSnapshot {
  fixtureInteger(now, workstream.created_at);
  const { maxMicros } = LOCAL_V3_LIMITS;
  const rows = db.prepare(`WITH fixture_bindings AS (
    SELECT session_id, ledger_session_id FROM local_v3_session_bindings WHERE workstream_id=? LIMIT ?
  ) SELECT b.session_id, s.session_id IS NOT NULL AS has_ledger, e.ts, e.cost_micros, e.pricing_basis,
    e.input_tokens, e.output_tokens, e.source=? AS explicit_counters, e.unpriced_reason='invalid_counters' AS invalid_counters
    FROM fixture_bindings b LEFT JOIN sessions s ON s.session_id=b.ledger_session_id
    LEFT JOIN spend_events e ON e.session_id=s.session_id AND e.ts BETWEEN max(?,s.started_at) AND ? LIMIT ?`);
  let metered: number | null = null, estimated: number | null = null;
  let priced = 0, unpriced = 0;
  let input: number | null = null, output: number | null = null, tokensUnknown = false;
  const latest = new Map<string, number | null>();
  for (const row of rows.iterate(workstream.workstream_id, MAX_FIXTURE_SESSIONS + 1,
    LOCAL_V3_CUMULATIVE_SOURCE, workstream.created_at, now, MAX_FIXTURE_SPEND_ROWS + MAX_FIXTURE_SESSIONS + 1)) {
    const sessionId = row.session_id as string;
    if (!latest.has(sessionId)) latest.set(sessionId, null);
    if (latest.size > MAX_FIXTURE_SESSIONS || (priced + unpriced >= MAX_FIXTURE_SPEND_ROWS && row.ts !== null)) {
      throw new Error("Fixture evidence limit exceeded");
    }
    if (!row.has_ledger || row.ts === null) continue;
    fixtureInteger(row.ts, workstream.created_at, now);
    latest.set(sessionId, Math.max(latest.get(sessionId) ?? 0, row.ts));
    if (row.pricing_basis === "unpriced" && row.cost_micros === null) unpriced++;
    else {
      fixtureInteger(row.cost_micros, 0, maxMicros);
      if (row.pricing_basis === "metered") metered = add(metered, row.cost_micros, maxMicros);
      else if (row.pricing_basis === "estimated") estimated = add(estimated, row.cost_micros, maxMicros);
      else throw new Error("Invalid fixture pricing evidence");
      priced++;
    }
    // Legacy ledger defaults can look like zeros even when usage counters were absent.
    if (row.invalid_counters || (!row.explicit_counters && row.input_tokens === 0 && row.output_tokens === 0)) tokensUnknown = true;
    else {
      fixtureInteger(row.input_tokens);
      fixtureInteger(row.output_tokens);
      input = add(input, row.input_tokens, Number.MAX_SAFE_INTEGER);
      output = add(output, row.output_tokens, Number.MAX_SAFE_INTEGER);
    }
  }
  const observations = [...latest.values()];
  const evidenceThrough = observations.length > 0 && observations.every((v): v is number => v !== null)
    ? Math.min(...observations) : null;
  const pricedMicros = metered === null && estimated === null ? null : add(metered, estimated ?? 0, maxMicros);
  return {
    metered_micros: metered, estimated_micros: estimated, priced_micros: pricedMicros,
    priced_requests: priced, unpriced_requests: unpriced,
    measured_input_tokens: tokensUnknown ? null : input, measured_output_tokens: tokensUnknown ? null : output,
    evidence_through: evidenceThrough,
    quality: metered === null && estimated === null ? "unknown"
      : evidenceThrough !== null && metered !== null && estimated === null && unpriced === 0 ? "metered_only" : "partial",
  };
}

/** Standalone fixture counter, not cost evidence and never written to the spend ledger. */
export function localV3QuotaReading(unit: "requests" | "tokens", used: number, limit: number, observedAt: number) {
  if (unit !== "requests" && unit !== "tokens") throw new TypeError("Invalid fixture quota unit");
  fixtureInteger(used); fixtureInteger(limit, 1); fixtureInteger(observedAt);
  return { kind: "subscription_quota" as const, unit, used, limit, observed_at: observedAt };
}
