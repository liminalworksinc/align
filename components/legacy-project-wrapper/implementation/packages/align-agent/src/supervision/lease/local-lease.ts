import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Mock contract only. No runtime, OS helper, policy loader, or credential is provisioned here. */
export const mockDestination = Object.freeze({ provider: "openai-responses-loopback", account: "fixture-account",
  model: "fixture-review-model", retention: "fixture-no-store", terms: "fixture-terms-v1" } as const);
export const reviewClass = "fixture-review-text-v1" as const;
export const reviewMode = "read-only-no-tools" as const;

export interface ExactBytes { readonly sha256: string; readonly byteLength: number }
export interface TurnBudget {
  readonly inputBytes: number; readonly outputBytes: number; readonly runtimeMs: number; readonly resourceUnits: number;
}
export interface LeaseLimits extends TurnBudget { readonly turns: number; readonly expiresAtMs: number }
export interface ReviewScope {
  readonly owner: string; readonly device: string;
  readonly originHarness: string; readonly originSession: string; readonly originEpoch: string;
  readonly executorHarness: string; readonly executorThread: string; readonly executorEpoch: string;
  readonly workstream: string; readonly purpose: string; readonly attempt: string; readonly lineage: string;
  readonly checkout: string; readonly revision: string; readonly snapshotDigest: string;
  readonly inputClass: typeof reviewClass; readonly mode: typeof reviewMode;
}
export interface CurrentReviewAuthority {
  // Returned only by the trusted fixture observation port, never provided per harness call.
  readonly scope: ReviewScope; readonly policyRevision: number; readonly consentSequence: number;
  readonly originOwner: string; readonly executorOwner: string; readonly verifiedDevice: string;
  readonly localReviewAllowed: boolean; readonly authorEgressAllowed: boolean; readonly localResultAllowed: boolean;
  readonly ceiling: LeaseLimits;
  readonly destination: typeof mockDestination;
}
export interface LocalLeasePorts {
  readonly now: () => number;
  readonly observe: () => CurrentReviewAuthority | null;
  readonly verifyDecision: (expected: LocalDecision, receipt: unknown, nowMs: number) => boolean;
}
export type LeaseState = "prepared" | "active" | "ended" | "expired" | "exhausted" | "invalidated";
export type SendState = "no_send" | "sent" | "unknown";
export type BrokerPhase = "idle" | "dispatching" | "no_send" | "sent" | "unknown" | "awaiting_local_result" | "local_result_redeemed";
export interface LocalDecision {
  readonly kind: "review_lease" | "author_egress"; readonly challengeId: string; readonly leaseId: string;
  readonly leaseBinding: string; readonly expiresAtMs: number;
  readonly preview: ExactBytes | null;
}
export interface EgressContext {
  readonly leaseId: string; readonly leaseBinding: string; readonly authorDecisionId: string;
  readonly policyRevision: number; readonly consentSequence: number; readonly exact: ExactBytes;
}
interface LeaseRow {
  id: string; lifetime: string; binding: string; policy: number; consent: number;
  limits: string; state: LeaseState; last_ms: number; review_id: string; review_deadline: number;
  author_id: string | null; author_deadline: number | null; preview: string | null; exact: string | null;
  turns: number; input_bytes: number; output_bytes: number; runtime_ms: number; resource_units: number;
  phase: BrokerPhase; send: SendState; flight: string | null; flight_deadline: number | null;
}

const keys = ["owner", "device", "originHarness", "originSession", "originEpoch", "executorHarness", "executorThread",
  "executorEpoch", "workstream", "purpose", "attempt", "lineage", "checkout", "revision"] as const;
const budgets = ["inputBytes", "outputBytes", "runtimeMs", "resourceUnits"] as const;
const caps = [16_384, 16_384, 120_000, 64] as const;
const challengeMs = 30_000;
export const isDigest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$(?![\s\S])/.test(v);
export const isFixtureId = (v: unknown): v is string => typeof v === "string" && /^fixture-[a-z0-9-]{1,72}$(?![\s\S])/.test(v);
export const int = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const id = () => `fixture-${randomUUID()}`;
export function readExact(v: ExactBytes): ExactBytes | null {
  return v && isDigest(v.sha256) && int(v.byteLength, 1, caps[0])
    ? { sha256: v.sha256, byteLength: v.byteLength } : null;
}
function readBudget(v: TurnBudget): TurnBudget | null {
  return v && budgets.every((k, i) => int(v[k], 1, caps[i]))
    ? { inputBytes: v.inputBytes, outputBytes: v.outputBytes, runtimeMs: v.runtimeMs, resourceUnits: v.resourceUnits } : null;
}
function readLimits(v: LeaseLimits): LeaseLimits | null {
  const b = readBudget(v);
  return b && int(v.turns, 1, 8) && int(v.expiresAtMs, 1) ? { ...b, turns: v.turns, expiresAtMs: v.expiresAtMs } : null;
}
function bind(scope: ReviewScope): string | null {
  if (!scope || !keys.every(k => isFixtureId(scope[k])) || !isDigest(scope.snapshotDigest) ||
      scope.inputClass !== reviewClass || scope.mode !== reviewMode) return null;
  // Positional order is fixed; untrusted labels don't establish identity (observe must match).
  return JSON.stringify([...keys.map(k => scope[k]), scope.snapshotDigest, reviewClass, reviewMode]);
}
function currentBinding(o: CurrentReviewAuthority): string | null {
  const bound = bind(o.scope);
  return bound && o.scope.owner === o.originOwner && o.scope.owner === o.executorOwner &&
    o.scope.device === o.verifiedDevice ? bound : null;
}
function within(a: LeaseLimits, b: LeaseLimits): boolean {
  return a.expiresAtMs <= b.expiresAtMs && a.turns <= b.turns && budgets.every(k => a[k] <= b[k]);
}
function destinationMatches(d: typeof mockDestination): boolean {
  return !!d && (Object.keys(mockDestination) as (keyof typeof mockDestination)[]).every(k => d[k] === mockDestination[k]);
}

/**
 * Local disposable DB with atomic reservation + consumption; raw inputs/results are never stored.
 * Only the trusted mock composition receives this object. No persisted lease resumes in a new lifetime.
 * End bars later authorizations; it is not proof of runtime STOP or teardown.
 */
export class LocalReviewLeases {
  #db: DatabaseSync;
  #ports: LocalLeasePorts;
  #lifetime = id();
  #unconfirmedEnds = new Set<string>();

  constructor(db: DatabaseSync, ports: LocalLeasePorts) {
    this.#db = db;
    this.#ports = Object.freeze({ ...ports });
    db.exec(`CREATE TABLE IF NOT EXISTS local_fixture_lease (
      id TEXT PRIMARY KEY, lifetime TEXT NOT NULL, binding TEXT NOT NULL, policy INTEGER NOT NULL, consent INTEGER NOT NULL,
      limits TEXT NOT NULL, state TEXT NOT NULL, last_ms INTEGER NOT NULL, review_id TEXT NOT NULL, review_deadline INTEGER NOT NULL,
      author_id TEXT, author_deadline INTEGER, preview TEXT, exact TEXT, turns INTEGER NOT NULL DEFAULT 0,
      input_bytes INTEGER NOT NULL DEFAULT 0, output_bytes INTEGER NOT NULL DEFAULT 0, runtime_ms INTEGER NOT NULL DEFAULT 0,
      resource_units INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'idle', send TEXT NOT NULL DEFAULT 'no_send',
      flight TEXT, flight_deadline INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS local_fixture_consumed (id TEXT PRIMARY KEY, kind TEXT NOT NULL, lease_id TEXT NOT NULL) STRICT;`);
  }

  #tx<T>(work: () => T, denied: T): T {
    try { this.#db.exec("BEGIN IMMEDIATE"); } catch { return denied; }
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch {
      try { if (this.#db.isTransaction) this.#db.exec("ROLLBACK"); } catch { /* No authorization on database failure. */ }
      return denied;
    }
  }
  #row(leaseId: string): LeaseRow | undefined {
    return this.#db.prepare("SELECT * FROM local_fixture_lease WHERE id = ?").get(leaseId) as LeaseRow | undefined;
  }
  #owned(leaseId: string): LeaseRow | undefined {
    const row = this.#row(leaseId);
    return row?.lifetime === this.#lifetime ? row : undefined;
  }
  #clock(): number { try { return this.#ports.now(); } catch { return NaN; } }
  #observation(): CurrentReviewAuthority | null { try { return this.#ports.observe(); } catch { return null; } }
  #check(row: LeaseRow, state: LeaseState, egress = false, result = false): number | null {
    if (row.state !== state || this.#unconfirmedEnds.has(row.id)) return null;
    const o = this.#observation();
    const now = this.#clock();
    const limits = JSON.parse(row.limits) as LeaseLimits;
    const ceiling = o && readLimits(o.ceiling);
    if (!int(now, row.last_ms) || !o || !ceiling || o.localReviewAllowed !== true ||
        (egress && o.authorEgressAllowed !== true) || (result && o.localResultAllowed !== true) ||
        currentBinding(o) !== row.binding || !destinationMatches(o.destination) || o.policyRevision !== row.policy ||
        o.consentSequence !== row.consent || !within(limits, ceiling)) {
      this.#close(row.id, "invalidated");
      return null;
    }
    this.#db.prepare("UPDATE local_fixture_lease SET last_ms = ? WHERE id = ?").run(now, row.id);
    if (now >= limits.expiresAtMs || (state === "prepared" && now >= row.review_deadline)) {
      this.#close(row.id, "expired");
      return null;
    }
    return now;
  }
  #close(leaseId: string, state: LeaseState): void {
    // A dispatch reserved but not conclusively settled cannot be reused, even across restarts.
    this.#db.prepare(`UPDATE local_fixture_lease SET state = ?,
      send = CASE WHEN phase = 'dispatching' THEN 'unknown' ELSE send END,
      phase = CASE WHEN phase = 'dispatching' THEN 'unknown' WHEN phase = 'awaiting_local_result' THEN 'sent' ELSE phase END,
      flight = CASE WHEN phase = 'dispatching' THEN flight ELSE NULL END,
      flight_deadline = NULL WHERE id = ? AND state IN ('prepared', 'active')`).run(state, leaseId);
  }
  #recordUse(useId: string, kind: string, leaseId: string): boolean {
    return this.#db.prepare("INSERT INTO local_fixture_consumed VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(useId, kind, leaseId).changes === 1;
  }
  #decision(row: LeaseRow, kind: LocalDecision["kind"]): LocalDecision {
    const isReview = kind === "review_lease";
    return Object.freeze({ kind, challengeId: isReview ? row.review_id : row.author_id!, leaseId: row.id,
      leaseBinding: JSON.stringify([row.binding, row.policy, row.consent, row.limits, mockDestination]),
      expiresAtMs: isReview ? row.review_deadline : row.author_deadline!,
      preview: isReview ? null : Object.freeze(JSON.parse(row.preview!) as ExactBytes) });
  }
  #decisionMatches(decision: LocalDecision, receipt: unknown, now: number): boolean {
    return now < decision.expiresAtMs && this.#ports.verifyDecision(decision, receipt, now) === true;
  }

  prepare(scope: ReviewScope, requested: LeaseLimits): LocalDecision | null {
    return this.#tx(() => {
      const o = this.#observation();
      const now = this.#clock();
      const limits = readLimits(requested);
      const bound = bind(scope);
      const ceiling = o && readLimits(o.ceiling);
      if (!o || o.localReviewAllowed !== true || !ceiling || !bound || currentBinding(o) !== bound || !limits ||
          !int(now, 0, Number.MAX_SAFE_INTEGER - 120_000) || !int(o.policyRevision, 1) || !int(o.consentSequence, 1) ||
          !destinationMatches(o.destination) || !within(limits, ceiling) || !int(limits.expiresAtMs, now + 1, now + 120_000)) return null;
      const leaseId = id();
      this.#db.prepare(`INSERT INTO local_fixture_lease (id, lifetime, binding, policy, consent, limits, state, last_ms,
        review_id, review_deadline) VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?)`)
        .run(leaseId, this.#lifetime, bound, o.policyRevision, o.consentSequence, JSON.stringify(limits), now,
          id(), Math.min(limits.expiresAtMs, now + challengeMs));
      return this.#decision(this.#owned(leaseId)!, "review_lease");
    }, null);
  }

  activate(leaseId: string, receipt: unknown): boolean {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      const now = row && this.#check(row, "prepared");
      if (!row || now == null) return false;
      const d = this.#decision(row, "review_lease");
      if (!this.#decisionMatches(d, receipt, now) || this.#check(this.#owned(leaseId)!, "prepared") === null ||
          !this.#recordUse(d.challengeId, d.kind, leaseId)) return false;
      this.#db.prepare("UPDATE local_fixture_lease SET state = 'active' WHERE id = ?").run(leaseId);
      return true;
    }, false);
  }

  resume(leaseId: string): boolean {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      return !!row && this.#check(row, "active") !== null && row.flight === null;
    }, false);
  }

  end(leaseId: string): boolean {
    if (!isFixtureId(leaseId)) return false;
    // Failed persistence cannot permit another turn in this lifetime. Do not claim End was recorded.
    this.#unconfirmedEnds.add(leaseId);
    const recorded = this.#tx(() => {
      if (!this.#owned(leaseId)) return false;
      this.#close(leaseId, "ended");
      return true;
    }, null);
    if (recorded !== null) this.#unconfirmedEnds.delete(leaseId);
    return recorded === true;
  }

  /** Privileged origin-side stage; this does not authorize or send. */
  prepareEgress(leaseId: string, exact: ExactBytes, snapshotDigest: string): LocalDecision | null {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      const now = row && this.#check(row, "active", true);
      const preview = readExact(exact);
      if (!row || now == null || !preview || row.flight !== null || row.exact !== null ||
          JSON.parse(row.binding)[keys.length] !== snapshotDigest) return null;
      this.#db.prepare("UPDATE local_fixture_lease SET author_id = ?, author_deadline = ?, preview = ? WHERE id = ?")
        .run(id(), Math.min(now + challengeMs, (JSON.parse(row.limits) as LeaseLimits).expiresAtMs), JSON.stringify(preview), leaseId);
      return this.#decision(this.#owned(leaseId)!, "author_egress");
    }, null);
  }

  authorizeEgress(leaseId: string, receipt: unknown): boolean {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      const now = row && this.#check(row, "active", true);
      if (!row || now == null || !row.author_id || !row.preview || row.exact !== null) return false;
      const d = this.#decision(row, "author_egress");
      const fresh = this.#decisionMatches(d, receipt, now) ? this.#check(row, "active", true) : null;
      if (fresh === null || fresh >= d.expiresAtMs || !this.#recordUse(d.challengeId, d.kind, leaseId)) return false;
      this.#db.prepare("UPDATE local_fixture_lease SET exact = preview WHERE id = ?").run(leaseId);
      return true;
    }, false);
  }

  #context(row: LeaseRow): EgressContext | null {
    return row.author_id && row.exact ? Object.freeze({ leaseId: row.id, leaseBinding: this.#decision(row, "author_egress").leaseBinding,
      authorDecisionId: row.author_id, policyRevision: row.policy, consentSequence: row.consent,
      exact: Object.freeze(JSON.parse(row.exact) as ExactBytes) }) : null;
  }

  /** Origin/issuer seam, not published as status or to a harness. */
  egressContext(leaseId: string): EgressContext | null {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      return row && this.#check(row, "active", true) !== null ? this.#context(row) : null;
    }, null);
  }

  reserve(leaseId: string, flight: string, exact: ExactBytes, snapshotDigest: string, budget: TurnBudget,
    verify: (context: EgressContext, now: number) => boolean): boolean {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      const now = row && this.#check(row, "active", true);
      const context = row && this.#context(row);
      const b = readBudget(budget);
      if (!row || now == null || row.flight || !context || !b || !isFixtureId(flight) ||
          JSON.parse(row.binding)[keys.length] !== snapshotDigest || JSON.stringify(readExact(exact)) !== row.exact ||
          b.inputBytes !== exact.byteLength || !verify(context, now)) return false;
      const limits = JSON.parse(row.limits) as LeaseLimits;
      if (row.turns >= limits.turns || row.input_bytes + b.inputBytes > limits.inputBytes ||
          row.output_bytes + b.outputBytes > limits.outputBytes || row.runtime_ms + b.runtimeMs > limits.runtimeMs ||
          row.resource_units + b.resourceUnits > limits.resourceUnits || now + b.runtimeMs > limits.expiresAtMs) return false;
      if (!this.#recordUse(flight, "dispatch", leaseId)) return false;
      this.#db.prepare(`UPDATE local_fixture_lease SET phase = 'dispatching', send = 'unknown', flight = ?, flight_deadline = ?,
        turns = turns + 1, input_bytes = input_bytes + ?, output_bytes = output_bytes + ?, runtime_ms = runtime_ms + ?,
        resource_units = resource_units + ? WHERE id = ?`).run(flight, now + b.runtimeMs, b.inputBytes,
          b.outputBytes, b.runtimeMs, b.resourceUnits, leaseId);
      return true;
    }, false);
  }

  mayDispatch(leaseId: string, flight: string, verify: (context: EgressContext, now: number) => boolean): number | null {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      const now = row && this.#check(row, "active", true);
      const context = row && this.#context(row);
      return row && now != null && row.phase === "dispatching" && row.flight === flight && row.flight_deadline! > now &&
        context && verify(context, now) ? row.flight_deadline! - now : null;
    }, null);
  }

  settle(leaseId: string, flight: string, send: SendState, hasResult: boolean): number | null {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      if (!row || (row.phase !== "dispatching" && row.phase !== "unknown") || row.flight !== flight) return null;
      const now = this.#check(row, "active", true, hasResult);
      // End is not STOP. Correlate the actual response/no-send even if End already made the outcome unknown.
      // An unknown terminal flight cannot keep or redeem result content.
      const keep = row.phase === "dispatching" && send === "sent" && hasResult && now !== null && now < row.flight_deadline!;
      this.#db.prepare(`UPDATE local_fixture_lease SET send = ?, phase = ?, flight = ?, flight_deadline = ? WHERE id = ?`)
        .run(send, keep ? "awaiting_local_result" : send, keep ? flight : null, keep ? row.flight_deadline : null, leaseId);
      if (send === "unknown") this.#close(leaseId, "invalidated");
      else if (!keep) this.#finishTurn(row);
      return keep ? row.flight_deadline! - now : null;
    }, null);
  }

  #finishTurn(row: LeaseRow): void {
    const limits = JSON.parse(row.limits) as LeaseLimits;
    if (row.turns >= limits.turns || row.input_bytes >= limits.inputBytes || row.output_bytes >= limits.outputBytes ||
        row.runtime_ms >= limits.runtimeMs || row.resource_units >= limits.resourceUnits) this.#close(row.id, "exhausted");
  }

  /** Result metadata also requires fresh authority for this particular live flight. */
  localResultContext(leaseId: string, flight: string): EgressContext | null {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      if (!row || row.phase !== "awaiting_local_result" || row.flight !== flight) return null;
      const now = this.#check(row, "active", true, true);
      return now !== null && now < row.flight_deadline! ? this.#context(row) : null;
    }, null);
  }

  redeem(leaseId: string, flight: string, redemptionId: string,
    verify: (context: EgressContext, now: number) => boolean): boolean {
    return this.#tx(() => {
      const row = this.#owned(leaseId);
      if (!row || row.phase !== "awaiting_local_result" || row.flight !== flight) return false;
      const now = this.#check(row, "active", true, true);
      const context = this.#context(row);
      if (now === null || now >= row.flight_deadline! || !context || !isFixtureId(redemptionId) || !verify(context, now) ||
          !this.#recordUse(redemptionId, "local_result", leaseId)) {
        this.#db.prepare("UPDATE local_fixture_lease SET phase = 'sent', flight = NULL, flight_deadline = NULL WHERE id = ?").run(leaseId);
        this.#finishTurn(row);
        return false;
      }
      this.#db.prepare("UPDATE local_fixture_lease SET phase = 'local_result_redeemed', flight = NULL, flight_deadline = NULL WHERE id = ?").run(leaseId);
      this.#finishTurn(row);
      return true;
    }, false);
  }

  discard(leaseId: string, flight: string): void {
    this.#tx(() => {
      const row = this.#owned(leaseId);
      if (row && row.phase === "awaiting_local_result" && row.flight === flight) {
        this.#db.prepare("UPDATE local_fixture_lease SET phase = 'sent', flight = NULL, flight_deadline = NULL WHERE id = ?").run(leaseId);
        this.#finishTurn(row);
      }
    }, undefined);
  }

  /** Nonmutating last-confirmed status only; it is not a fresh authorization check. */
  status(leaseId: string): Readonly<{ state: LeaseState; phase: BrokerPhase; send: SendState; turns: number }> | null {
    try {
      const row = this.#row(leaseId);
      if (!row) return null;
      const prior = row.lifetime !== this.#lifetime;
      return Object.freeze({ state: prior && (row.state === "active" || row.state === "prepared") ? "invalidated" : row.state,
        phase: prior && row.phase === "dispatching" ? "unknown" : prior && row.phase === "awaiting_local_result" ? "sent" : row.phase,
        send: prior && row.phase === "dispatching" ? "unknown" : row.send, turns: row.turns });
    } catch { return null; }
  }
}
