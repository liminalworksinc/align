import { withImmediateTransaction } from "../db/immediate.ts";
import type { Db } from "../db/open.ts";
import { LOCAL_V3_LIMITS } from "./local-v3.ts";
import { fixtureInteger, LOCAL_V3_CUMULATIVE_SOURCE, requireLocalV3Owner } from "./local-v3-evidence.ts";
import type { LocalV3TraceScope } from "./local-v3-trace.ts";

export interface LocalV3CumulativeScope extends LocalV3TraceScope {
  /** Trusted fixture handle for a zero-start thread (not a raw provider ID, arbitrary text or a secret). */
  readonly fixture_thread_id: string;
  readonly thread_started_at: number;
}

export interface LocalV3CumulativeReading {
  readonly observed_at: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  /** Null is token-only evidence. Never put quota counters or list-price estimates here. */
  readonly metered_micros: number | null;
}

const field = (n: number) => String(n).padStart(16, "0");

/**
 * Only for independent, zero-start synthetic fixture meter observations. Request keys hold the numeric high-water
 * marks so exact replay and regressions survive reopening the isolated database, without a second ledger/table.
 * The caller must hold a separate migrated fixture database for the entire fixture lifetime, with no retention
 * process attached. After discarding that database, start a new zero-start fixture thread; this is not a general
 * transcript importer and cannot reconstruct a retained or deleted counter anchor.
 */
export function recordLocalV3CumulativeUsage(db: Db, scope: LocalV3CumulativeScope, sample: LocalV3CumulativeReading) {
  const { maxMicros, maxEpoch } = LOCAL_V3_LIMITS;
  fixtureInteger(scope.epoch, 1, maxEpoch);
  if (typeof scope.fixture_thread_id !== "string" || scope.fixture_thread_id.length > 68 ||
      /^thr_[A-Za-z0-9_-]{1,64}$/.exec(scope.fixture_thread_id)?.[0] !== scope.fixture_thread_id) {
    throw new TypeError("Invalid synthetic fixture thread handle");
  }
  const { observed_at: at, input_tokens: input, output_tokens: output, metered_micros: cost } = sample;
  fixtureInteger(scope.thread_started_at);
  fixtureInteger(at, scope.thread_started_at);
  fixtureInteger(input); fixtureInteger(output);
  if (cost !== null) fixtureInteger(cost, 0, maxMicros);
  return withImmediateTransaction(db, () => {
    const w = requireLocalV3Owner(db, scope);
    const binding = db.prepare(`SELECT s.session_id,s.started_at FROM local_v3_session_bindings b
      JOIN sessions s ON s.session_id=b.ledger_session_id WHERE b.workstream_id=? AND b.session_id=? AND b.epoch=?`)
      .get(w.workstream_id, scope.session_id, scope.epoch);
    if (!binding) throw new Error("Fixture meter binding unavailable");
    fixtureInteger(scope.thread_started_at, Math.max(w.created_at, Number(binding.started_at)));
    // Validate the current fixture epoch above, but do not reset metering if the same thread survives an epoch.
    const prefix = `lv3:${w.workstream_id}:${scope.session_id}:${scope.fixture_thread_id}:`;
    const last = db.prepare(`SELECT request_key,ts FROM spend_events WHERE request_key>=? AND request_key<?
      AND session_id=? AND source=? ORDER BY request_key DESC LIMIT 1`).get(prefix, prefix + "~", binding.session_id, LOCAL_V3_CUMULATIVE_SOURCE);
    let prevInput = 0, prevOutput = 0, prevCost = 0;
    if (last) {
      const [inputField, outputField, costField, beganAt] = (last.request_key as string).slice(prefix.length).split(":");
      if (beganAt !== field(scope.thread_started_at) || (costField === "unknown") !== (cost === null)) {
        throw new Error("Fixture meter anchor changed");
      }
      prevInput = Number(inputField); prevOutput = Number(outputField); prevCost = Number(costField === "unknown" ? 0 : costField);
      fixtureInteger(prevInput); fixtureInteger(prevOutput); fixtureInteger(prevCost, 0, maxMicros);
      if (at < Number(last.ts) || input < prevInput || output < prevOutput || (cost !== null && cost < prevCost)) {
        return { status: "regression" as const };
      }
    }
    if (last && input === prevInput && output === prevOutput && (cost === null || cost === prevCost)) return { status: "repeat" as const };
    const deltaCost = cost === null ? null : cost - prevCost;
    const key = `${prefix}${field(input)}:${field(output)}:${cost === null ? "unknown" : field(cost)}:${field(scope.thread_started_at)}`;
    // Use the existing request ledger, not the legacy rollup/alert emitter. Database isolation is mandatory:
    // legacy readers may scan all rows on a connection irrespective of this source tag.
    db.prepare(`INSERT INTO spend_events(request_key,ts,session_id,harness,provider,model,query_source,
      input_tokens,output_tokens,cost_micros,pricing_basis,unpriced_reason,source) VALUES(?,?,?,'fixture','fixture','fixture','main',?,?,?,?,?,?)`)
      .run(key, at, binding.session_id, input - prevInput, output - prevOutput, deltaCost,
        deltaCost === null ? "unpriced" : "metered", deltaCost === null ? "fixture_token_only" : null, LOCAL_V3_CUMULATIVE_SOURCE);
    return { status: "recorded" as const };
  });
}
