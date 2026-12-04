import type {
  ConfirmAttestation, ConfirmChallenge, FixtureProvider, PolicyBinding, ReceiptRecord, ReceiptStatus,
  ReviewBinding, ReviewLease, ReviewLeaseState,
} from "../types/harness-v3-contract.ts";
import { actor, counters, fields, fixtureId, limits, policyBinding, positive, provider, reviewBinding, uint } from "../policy/fixture-fields.ts";
import { FixturePolicyRevisions } from "../policy/fixture-revisions.ts";

type ReviewScope = Extract<ConfirmChallenge["scope"], { action: "review_lease" }>;
type Terminal = Exclude<ReviewLeaseState, "prepared" | "active">;
type Accounting = ReceiptRecord["accounting"];
const capability = "read_only_no_tools" as const;
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const MAX_DECISION_TTL_MS = 300_000;
const MAX_RECEIPTS = 34; // One prepared event, one settled outcome per bounded turn, one expiry event.

export interface FixtureReviewObservation {
  readonly binding: ReviewBinding;
  readonly capability: typeof capability;
  readonly proposedProvider: FixtureProvider | null;
  readonly consentSequence: number;
}

export type ConsumeFixtureReviewDecision = (attestation: ConfirmAttestation, context: {
  readonly expected: ConfirmChallenge;
  readonly actor: ReviewBinding["actor"];
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly verifierAudience: string;
  readonly nowMs: number;
}) => { readonly status: "fixture_approved"; readonly challengeId: string } | null;

/** Reservation is charged at admission, including on failed/unknown outcomes; there are no refunds. */
export interface FixtureTurnBudget {
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly runtimeMs: number;
  readonly resourceUnits: number;
}

export type FixtureTurnOutcome =
  | { readonly status: "completed"; readonly measured: FixtureTurnBudget }
  | { readonly status: "failed" | "unknown" };

function readBudget(value: unknown): FixtureTurnBudget | null {
  const b = fields(value, "inputBytes", "outputBytes", "runtimeMs", "resourceUnits");
  if (!b || !uint(b.inputBytes) || !uint(b.outputBytes) || !uint(b.runtimeMs) || !uint(b.resourceUnits)) return null;
  return Object.freeze(b) as FixtureTurnBudget;
}

function readObservation(value: unknown): FixtureReviewObservation | null {
  const o = fields(value, "binding", "capability", "proposedProvider", "consentSequence");
  if (!o || o.capability !== capability || !uint(o.consentSequence)) return null;
  const binding = reviewBinding(o.binding);
  const destination = o.proposedProvider === null ? null : provider(o.proposedProvider);
  if (!binding || (o.proposedProvider !== null && !destination)) return null;
  return Object.freeze({ binding, capability, proposedProvider: destination, consentSequence: o.consentSequence });
}

function readChallenge(value: unknown): (ConfirmChallenge & { readonly scope: ReviewScope }) | null {
  const c = fields(value, "mode", "challengeId", "nonce", "verifierAudience", "actor", "policy", "consentSequence",
    "issuedAtMs", "expiresAtMs", "scope", "display");
  if (!c || c.mode !== "fixture_only" || !fixtureId(c.challengeId) || typeof c.nonce !== "string" ||
      !/^[a-zA-Z0-9_-]{8,128}$(?![\s\S])/.test(c.nonce) || !fixtureId(c.verifierAudience) || !uint(c.consentSequence) ||
      !uint(c.issuedAtMs) || !positive(c.expiresAtMs) || c.expiresAtMs <= c.issuedAtMs ||
      c.expiresAtMs - c.issuedAtMs > MAX_DECISION_TTL_MS) return null;
  const scope = fields(c.scope, "action", "binding", "capability", "limits", "proposedProvider");
  const a = actor(c.actor), policy = policyBinding(c.policy);
  const d = fields(c.display, "from", "to", "scope", "whatHappensNext", "limits", "destinationAndRetention");
  if (!a || !policy || !scope || scope.action !== "review_lease" || scope.capability !== capability || !d ||
      !Object.values(d).every(s => typeof s === "string" && s.length > 0 && s.length <= 512 && s.isWellFormed())) return null;
  const b = reviewBinding(scope.binding), l = limits(scope.limits);
  const p = scope.proposedProvider === null ? null : provider(scope.proposedProvider);
  if (!b || !l || (scope.proposedProvider !== null && !p) || !equal(a, b.actor) || a.workspaceId !== policy.workspaceId ||
      c.expiresAtMs > l.expiresAtMs || b.snapshotBytes.byteLength > l.maxInputBytes) return null;
  return Object.freeze({ mode: "fixture_only", challengeId: c.challengeId, nonce: c.nonce,
    verifierAudience: c.verifierAudience, actor: a, policy, consentSequence: c.consentSequence,
    issuedAtMs: c.issuedAtMs, expiresAtMs: c.expiresAtMs,
    scope: Object.freeze({ action: "review_lease", binding: b, capability, limits: l, proposedProvider: p }),
    display: Object.freeze({ ...d }) as ConfirmChallenge["display"] });
}

/**
 * An explicitly constructed, single-attempt in-memory rehearsal. Observation and human decision
 * verification are injected test boundaries, not claims about a host, process, checkout or person.
 * No APIs launch, dispatch, read a checkout, return content, restore state, or mint any grants.
 */
export class FixtureReviewLease {
  readonly #policies: FixturePolicyRevisions;
  readonly #observe: () => FixtureReviewObservation | null;
  readonly #consume: ConsumeFixtureReviewDecision;
  readonly #audience: string;
  #challenge: ReturnType<typeof readChallenge> = null;
  #lease: ReviewLease | null = null;
  #lastTime = 0;
  #flight: { readonly round: number; readonly reservation: FixtureTurnBudget; readonly startedAtMs: number } | null = null;
  #receipts: ReceiptRecord[] = [];
  #activationInProgress = false;

  constructor(deps: { readonly policies: FixturePolicyRevisions; readonly observe: () => FixtureReviewObservation | null;
    readonly consume: ConsumeFixtureReviewDecision; readonly verifierAudience: string }) {
    if (!fixtureId(deps.verifierAudience)) throw new TypeError("Expected explicit fixture verifier audience");
    this.#policies = deps.policies;
    this.#observe = deps.observe;
    this.#consume = deps.consume;
    this.#audience = deps.verifierAudience;
  }

  get state(): ReviewLease | null { return this.#lease; }
  get receipts(): readonly ReceiptRecord[] { return Object.freeze([...this.#receipts]); }

  #record(status: ReceiptStatus, accounting: Accounting): void {
    if (!this.#lease || this.#receipts.length >= MAX_RECEIPTS) return;
    this.#receipts.push(Object.freeze({ mode: "fixture_only", receiptId: `fx-receipt-${this.#receipts.length + 1}`,
      actor: this.#lease.binding.actor, route: "local", originLabel: "fixture-origin", destinationLabel: "fixture-review",
      provider: null, status, observedAtMs: this.#lastTime, receiptRuleId: null, accounting }));
  }

  #end(state: Terminal): void {
    if (!this.#lease || !["prepared", "active"].includes(this.#lease.state)) return;
    this.#lease = Object.freeze({ ...this.#lease, state });
    if (this.#flight) this.#record("result_discarded", "unknown");
    this.#flight = null;
    this.#challenge = null;
    if (state === "expired") this.#record("expired", "not_applicable");
  }

  #time(nowMs: number): boolean {
    if (!uint(nowMs) || nowMs < this.#lastTime) return false;
    this.#lastTime = nowMs;
    return true;
  }

  #observed(): FixtureReviewObservation | null {
    try { return readObservation(this.#observe()); } catch { return null; }
  }

  #matches(challenge: ConfirmChallenge & { readonly scope: ReviewScope }, nowMs: number): boolean {
    const observed = this.#observed();
    const current = this.#policies.current;
    if (!observed || !current || current.revision.activatedAtMs > nowMs) return false;
    const { revision, policyDigest, workspaceId } = current.revision;
    return equal(challenge.policy, { workspaceId, revision, policyDigest }) &&
      equal(challenge.scope.binding, observed.binding) && observed.consentSequence === challenge.consentSequence &&
      equal(challenge.scope.proposedProvider, observed.proposedProvider) &&
      equal(challenge.scope.proposedProvider, current.rules.proposedProvider);
  }

  prepare(leaseId: string, value: unknown, nowMs: number): ReviewLease | null {
    if (this.#lease || !fixtureId(leaseId) || !this.#time(nowMs)) return null;
    const c = readChallenge(value);
    if (!c || c.verifierAudience !== this.#audience || c.issuedAtMs > nowMs || c.expiresAtMs <= nowMs ||
        !this.#matches(c, nowMs)) return null;
    const current = this.#policies.current!;
    if (c.issuedAtMs < current.revision.activatedAtMs || c.scope.limits.expiresAtMs - c.issuedAtMs > current.rules.ceiling.maxLeaseTtlMs ||
        counters.some(key => c.scope.limits[key] > current.rules.ceiling[key])) return null;
    this.#challenge = c;
    this.#lease = Object.freeze({ mode: "fixture_only", leaseId, binding: c.scope.binding, capability,
      limits: c.scope.limits, policy: c.policy, consentSequence: c.consentSequence, state: "prepared", approvalId: null,
      usage: Object.freeze({ turnsAttempted: 0, inputBytes: 0, outputBytes: 0, runtimeMs: 0, resourceUnits: 0 }) });
    this.#record("staged", "not_applicable");
    return this.#lease;
  }

  #check(state: "prepared" | "active", nowMs: number): boolean {
    if (this.#lease?.state !== state || !this.#challenge) return false;
    if (!this.#time(nowMs)) { this.#end("invalidated"); return false; }
    if (nowMs >= this.#lease.limits.expiresAtMs || (state === "prepared" && nowMs >= this.#challenge.expiresAtMs)) {
      this.#end("expired");
      return false;
    }
    if ((this.#flight && nowMs - this.#flight.startedAtMs > this.#flight.reservation.runtimeMs) ||
        !this.#matches(this.#challenge, nowMs)) { this.#end("invalidated"); return false; }
    return this.#lease.state === state;
  }

  activate(attestation: ConfirmAttestation, nowMs: number): boolean {
    if (this.#activationInProgress || !this.#check("prepared", nowMs)) return false;
    const c = this.#challenge!;
    this.#activationInProgress = true;
    try {
      const decision = this.#consume(attestation, { expected: c, actor: c.actor, policy: c.policy,
        consentSequence: c.consentSequence, verifierAudience: this.#audience, nowMs });
      if (decision?.status !== "fixture_approved" || decision.challengeId !== c.challengeId ||
          !this.#check("prepared", nowMs)) return false;
      this.#lease = Object.freeze({ ...this.#lease!, state: "active", approvalId: c.challengeId });
      return true;
    } catch {
      this.#end("invalidated");
      return false;
    } finally { this.#activationInProgress = false; }
  }

  resume(nowMs: number): boolean { return this.#check("active", nowMs); }

  beginTurn(budget: unknown, nowMs: number): number | null {
    if (!this.#check("active", nowMs) || this.#flight) return null;
    const reservation = readBudget(budget);
    const { usage, limits, binding } = this.#lease!;
    if (!reservation || reservation.inputBytes < binding.snapshotBytes.byteLength ||
        !positive(reservation.outputBytes) || !positive(reservation.runtimeMs) || !positive(reservation.resourceUnits)) return null;
    if (usage.turnsAttempted >= limits.maxTurns || reservation.inputBytes > limits.maxInputBytes - usage.inputBytes ||
        reservation.outputBytes > limits.maxOutputBytes - usage.outputBytes || reservation.runtimeMs > limits.maxRuntimeMs - usage.runtimeMs ||
        reservation.resourceUnits > limits.maxResourceUnits - usage.resourceUnits || reservation.runtimeMs > limits.expiresAtMs - nowMs) return null;
    const round = usage.turnsAttempted + 1;
    this.#flight = { round, reservation, startedAtMs: nowMs };
    this.#lease = Object.freeze({ ...this.#lease!, usage: Object.freeze({ turnsAttempted: round,
      inputBytes: usage.inputBytes + reservation.inputBytes, outputBytes: usage.outputBytes + reservation.outputBytes,
      runtimeMs: usage.runtimeMs + reservation.runtimeMs, resourceUnits: usage.resourceUnits + reservation.resourceUnits }) });
    return round;
  }

  settleTurn(round: number, outcome: FixtureTurnOutcome, nowMs: number): boolean {
    if (!this.#check("active", nowMs) || !this.#flight || round !== this.#flight.round) return false;
    const o = fields(outcome, "status", "measured");
    const measured = o?.status === "completed" ? readBudget(o.measured) : null;
    const valid = measured && measured.inputBytes === this.#flight.reservation.inputBytes &&
      measured.outputBytes <= this.#flight.reservation.outputBytes && measured.runtimeMs <= this.#flight.reservation.runtimeMs &&
      measured.resourceUnits <= this.#flight.reservation.resourceUnits;
    const failed = fields(outcome, "status")?.status === "failed";
    this.#flight = null;
    this.#record(valid ? "result_used" : "result_discarded", valid ? "recorded" : failed ? "partial" : "unknown");
    if (!valid && !failed) this.#end("invalidated");
    else {
      const { usage, limits, binding } = this.#lease!;
      if (usage.turnsAttempted === limits.maxTurns || limits.maxInputBytes - usage.inputBytes < binding.snapshotBytes.byteLength ||
          usage.outputBytes === limits.maxOutputBytes || usage.runtimeMs === limits.maxRuntimeMs ||
          usage.resourceUnits === limits.maxResourceUnits) this.#end("exhausted");
    }
    return !!valid;
  }

  finish(nowMs: number): void { if (this.#check("active", nowMs)) this.#end("finished"); }
  revoke(): void { this.#end("revoked"); }
  invalidate(): void { this.#end("invalidated"); }
}
