import { createHash, randomBytes } from "node:crypto";
import { FixtureReviewLease, type FixtureTurnBudget } from "../lease/fixture-review.ts";
import { fields, fixtureId, positive, uint } from "../policy/fixture-fields.ts";
import { FixturePolicyRevisions } from "../policy/fixture-revisions.ts";
import { canonicalizeFixedFixture } from "../redaction/fixed-fixture.ts";
import type { ExactFixtureBytes, ReviewLease } from "../types/harness-v3-contract.ts";
import { fixtureEgressStatement, fixtureGrantFresh, fixtureProofValid, fixtureReturnStatement,
  readEgressGrant, readReturnGrant, readExactBytes, same, type FixtureDispatchPreview, type FixtureIssuer,
  type FixtureReturnPreview } from "./fixture-grants.ts";

/** Symbolic IDs are not configuration, routes, URLs, or credentials. There is no transport port. */
export const FIXTURE_DESTINATION = Object.freeze({ providerId: "fx-codex-fake", endpointId: "fx-in-process",
  accountId: "fx-generated-account", retentionRevision: "fx-terms-v1" });
const RESULT = "fixture review: blue square";
const NO_TOOLS = Object.freeze({ localDispatch: "blocked", wholeScope: "unverified" } as const);
const executorLeases = new WeakSet<FixtureReviewLease>();
type Scenario = "success" | "dispatch_unknown" | "tool_request";
type FixedBytes = Extract<ReturnType<typeof canonicalizeFixedFixture>, { status: "canonical" }>;

interface Pending {
  readonly preview: FixtureReturnPreview;
  readonly result: string;
  readonly observedAtMs: number;
  readonly startedAtMs: number;
}

export type FixtureDispatchOutcome =
  | Readonly<{ status: "not_sent" }>
  | Readonly<{ status: "dispatch_unknown"; round: number }>
  | Readonly<{ status: "result_discarded"; dispatch: "sent"; round: number }>
  | Readonly<{ status: "awaiting_return"; dispatch: "sent"; preview: FixtureReturnPreview }>;
export type FixtureResultOutcome =
  | Readonly<{ status: "result_discarded" }>
  | Readonly<{ status: "result_used"; result: string }>;
export interface FixtureBrokerReceipt {
  readonly status: "sent" | "dispatch_unknown" | "result_used" | "result_discarded";
  readonly round: number;
}

const notSent = Object.freeze({ status: "not_sent" } as const);
const discarded = Object.freeze({ status: "result_discarded" } as const);
const exact = (value: Buffer): ExactFixtureBytes => Object.freeze({ byteLength: value.byteLength,
  sha256: createHash("sha256").update(value).digest("hex") });

function readBudget(value: unknown): FixtureTurnBudget | null {
  const o = fields(value, "inputBytes", "outputBytes", "runtimeMs", "resourceUnits");
  return o && positive(o.inputBytes) && positive(o.outputBytes) && positive(o.runtimeMs) && positive(o.resourceUnits)
    ? Object.freeze({ inputBytes: o.inputBytes, outputBytes: o.outputBytes, runtimeMs: o.runtimeMs, resourceUnits: o.resourceUnits }) : null;
}

function readIssuer(value: FixtureIssuer): FixtureIssuer {
  const { issuerId, publicKey } = value;
  if (!fixtureId(issuerId) || publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Fixture review requires an explicit Ed25519 public verifier");
  }
  return Object.freeze({ issuerId, publicKey });
}

function fakeProvider(request: Buffer, approved: ExactFixtureBytes, scenario: Scenario):
  { status: "ok"; result: string } | { status: "tool_request" } {
  // This is the complete endpoint boundary. No callback, network, process, interpreter or tool exists here.
  if (!same(exact(request), approved) || scenario === "dispatch_unknown") throw new Error("Unconfirmed fixture dispatch");
  if (scenario === "tool_request") return { status: "tool_request" };
  return { status: "ok", result: RESULT };
}

/**
 * Explicitly constructed rehearsal only. Trust comes from test-owned public keys, policy and observations;
 * this is not native Codex, containment, durable replay protection, an allowlist for live data, or an
 * independently deployed issuer/verifier. Never put this in the default runtime/capability catalog.
 */
export class FixtureReviewExecutor {
  readonly #lease: FixtureReviewLease;
  readonly #policies: FixturePolicyRevisions;
  readonly #clock: () => number;
  readonly #egress: FixtureIssuer;
  readonly #returns: FixtureIssuer;
  readonly #scenario: Scenario;
  readonly #audience = `fx-broker-${randomBytes(16).toString("hex")}`;
  #busy = false;
  #halted = false;
  #pending: Pending | null = null;
  readonly #usedIds = new Set<string>(); // At most four per bounded round; one executor per in-memory lease.
  readonly #receipts: FixtureBrokerReceipt[] = [];

  constructor(deps: { readonly mode: "fixture_only"; readonly lease: FixtureReviewLease;
    readonly policies: FixturePolicyRevisions; readonly nowMs: () => number;
    readonly egressIssuer: FixtureIssuer; readonly returnIssuer: FixtureIssuer; readonly scenario?: Scenario }) {
    if (deps.mode !== "fixture_only" || !(deps.lease instanceof FixtureReviewLease) ||
        !(deps.policies instanceof FixturePolicyRevisions) || executorLeases.has(deps.lease) ||
        typeof deps.nowMs !== "function") throw new TypeError("Expected explicit, unused fixture review setup");
    const egress = readIssuer(deps.egressIssuer), returns = readIssuer(deps.returnIssuer);
    if (egress.issuerId === returns.issuerId || egress.publicKey.equals(returns.publicKey)) {
      throw new TypeError("Result use and dispatch require independent fixture authorities");
    }
    const scenario = deps.scenario ?? "success";
    if (scenario !== "success" && scenario !== "dispatch_unknown" && scenario !== "tool_request") {
      throw new TypeError("Only the closed in-process scenarios are supported");
    }
    this.#lease = deps.lease;
    this.#policies = deps.policies;
    this.#clock = deps.nowMs;
    this.#egress = egress;
    this.#returns = returns;
    this.#scenario = scenario;
    executorLeases.add(deps.lease);
  }

  get receipts(): readonly FixtureBrokerReceipt[] { return Object.freeze([...this.#receipts]); }

  #record(status: FixtureBrokerReceipt["status"], round: number): void {
    this.#receipts.push(Object.freeze({ status, round }));
  }

  #now(): number | null {
    try {
      const now = this.#clock();
      if (uint(now)) return now;
    } catch { /* No clock evidence. */ }
    this.#lease.invalidate();
    return null;
  }

  #active(nowMs: number): ReviewLease | null {
    if (this.#halted || !this.#lease.resume(nowMs) || this.#halted) return null;
    const lease = this.#lease.state, current = this.#policies.current;
    if (lease?.state !== "active" || !lease.approvalId || !current || current.revision.activatedAtMs > nowMs ||
        !same(current.rules.proposedProvider, FIXTURE_DESTINATION)) return null;
    const { workspaceId, revision, policyDigest } = current.revision;
    return same(lease.policy, { workspaceId, revision, policyDigest }) ? lease : null;
  }

  #prepare(source: unknown, requested: unknown, nowMs: number):
    { preview: FixtureDispatchPreview; input: FixedBytes } | null {
    const data = fields(source, "format", "instruction", "snapshot", "question"), budget = readBudget(requested);
    if (!data || !budget || typeof data.snapshot !== "string") return null;
    const input = canonicalizeFixedFixture(data);
    const lease = this.#active(nowMs);
    if (input.status !== "canonical" || !lease || !same(exact(Buffer.from(data.snapshot, "utf8")), readExactBytes(lease.binding.snapshotBytes)) ||
        budget.inputBytes !== input.exactBytes.byteLength || budget.inputBytes < lease.binding.snapshotBytes.byteLength) return null;
    const { limits: cap, usage } = lease;
    if (usage.turnsAttempted >= cap.maxTurns || budget.inputBytes > cap.maxInputBytes - usage.inputBytes ||
        budget.outputBytes > cap.maxOutputBytes - usage.outputBytes || budget.runtimeMs > cap.maxRuntimeMs - usage.runtimeMs ||
        budget.runtimeMs > cap.expiresAtMs - nowMs || budget.resourceUnits > cap.maxResourceUnits - usage.resourceUnits) return null;
    return { input, preview: Object.freeze({ audience: this.#audience, leaseId: lease.leaseId, binding: lease.binding, round: usage.turnsAttempted + 1,
      input: input.exactBytes, destination: FIXTURE_DESTINATION, policy: lease.policy, consentSequence: lease.consentSequence, budget }) };
  }

  /** To the fixture issuer only. No source bytes or usable authorization are returned. */
  preview(source: unknown, budget: unknown): FixtureDispatchPreview | null {
    if (this.#busy || this.#halted || this.#pending) return null;
    this.#busy = true;
    try {
      const now = this.#now();
      return now === null ? null : this.#prepare(source, budget, now)?.preview ?? null;
    } finally { this.#busy = false; }
  }

  execute(value: unknown): FixtureDispatchOutcome {
    if (this.#busy || this.#halted || this.#pending) return notSent;
    this.#busy = true;
    try {
      const command = fields(value, "source", "budget", "grant", "proof"), now = this.#now();
      if (!command || now === null) return notSent;
      const prepared = this.#prepare(command.source, command.budget, now), grant = readEgressGrant(command.grant);
      if (!prepared || !grant) return notSent;
      const { preview, input } = prepared;
      const lease = this.#lease.state!;
      if (grant.leaseId !== preview.leaseId || !same(grant.binding, preview.binding) || grant.round !== preview.round ||
          !same(grant.destination, preview.destination) || !same(grant.input, preview.input) || !same(grant.policy, preview.policy) ||
          grant.consentSequence !== preview.consentSequence || grant.egressDecisionId === lease.approvalId ||
          grant.egressDecisionId === grant.grantId || this.#usedIds.has(grant.grantId) || this.#usedIds.has(grant.egressDecisionId) ||
          !fixtureGrantFresh(grant, now, this.#policies.current!.revision.activatedAtMs, lease.limits.expiresAtMs)) return notSent;
      const statement = fixtureEgressStatement(grant, preview);
      if (!fixtureProofValid(this.#egress, grant.issuerId, statement, command.proof)) return notSent;
      const bytes = Buffer.from(input.canonicalUtf8, "utf8");
      // Keep this nonce private until an actual response is observed, so a deterministic result
      // cannot be preauthorized. Obtain entropy before the dispatch edge, never after a possible send.
      let dispatchDigest: string;
      try { dispatchDigest = createHash("sha256").update(statement).update(randomBytes(16)).digest("hex"); }
      catch { return notSent; }
      const startedAtMs = this.#now();
      if (startedAtMs === null || startedAtMs < now || !this.#active(startedAtMs) ||
          !fixtureGrantFresh(grant, startedAtMs, this.#policies.current!.revision.activatedAtMs, lease.limits.expiresAtMs) ||
          !same(exact(bytes), grant.input) || this.#lease.beginTurn(preview.budget, startedAtMs) !== preview.round || this.#halted) return notSent;
      // Consume before the sole simulated dispatch boundary; neither decision nor grant can be reused.
      this.#usedIds.add(grant.grantId);
      this.#usedIds.add(grant.egressDecisionId);
      let response: ReturnType<typeof fakeProvider>;
      try {
        response = fakeProvider(bytes, grant.input, this.#scenario);
      } catch {
        this.#record("dispatch_unknown", preview.round);
        this.#lease.settleTurn(preview.round, { status: "unknown" }, startedAtMs);
        this.#lease.invalidate();
        return Object.freeze({ status: "dispatch_unknown", round: preview.round });
      }
      this.#record("sent", preview.round);
      const observedAtMs = this.#now();
      const output = response.status === "ok" ? exact(Buffer.from(response.result, "utf8")) : null;
      if (!output || response.status !== "ok" || output.byteLength > preview.budget.outputBytes ||
          observedAtMs === null || !this.#active(observedAtMs)) {
        this.#record("result_discarded", preview.round);
        // An unexpected tool request is terminal. Do not even expose its data to the issuer.
        this.#lease.invalidate();
        return Object.freeze({ status: "result_discarded", dispatch: "sent", round: preview.round });
      }
      const returnPreview: FixtureReturnPreview = Object.freeze({ ...preview, route: "local_same_origin", dispatchDigest,
        output, egressDecisionId: grant.egressDecisionId });
      this.#pending = { preview: returnPreview, result: response.result, observedAtMs, startedAtMs };
      return Object.freeze({ status: "awaiting_return", dispatch: "sent", preview: returnPreview });
    } finally { this.#busy = false; }
  }

  /** One resolution attempt consumes the pending result, even on denial. The only sink is local same origin. */
  useResult(value: unknown, proof: unknown): FixtureResultOutcome {
    if (this.#busy || this.#halted || !this.#pending) return discarded;
    this.#busy = true;
    const pending = this.#pending;
    this.#pending = null;
    const { preview } = pending;
    try {
      const grant = readReturnGrant(value), now = this.#now();
      const lease = now === null ? null : this.#active(now);
      if (lease && now !== null && grant && grant.dispatchDigest === preview.dispatchDigest && same(grant.output, preview.output) &&
          same(exact(Buffer.from(pending.result, "utf8")), grant.output) && grant.grantId !== grant.resultDecisionId &&
          !this.#usedIds.has(grant.grantId) && !this.#usedIds.has(grant.resultDecisionId) && grant.resultDecisionId !== lease.approvalId &&
          fixtureGrantFresh(grant, now, pending.observedAtMs, lease.limits.expiresAtMs) &&
          fixtureProofValid(this.#returns, grant.issuerId, fixtureReturnStatement(grant), proof)) {
        this.#usedIds.add(grant.grantId);
        this.#usedIds.add(grant.resultDecisionId);
        if (this.#lease.settleTurn(preview.round, { status: "completed", measured: { inputBytes: preview.budget.inputBytes,
          outputBytes: preview.output.byteLength, runtimeMs: now - pending.startedAtMs, resourceUnits: 1 } }, now) && !this.#halted) {
          this.#record("result_used", preview.round);
          return Object.freeze({ status: "result_used", result: pending.result });
        }
      }
      if (now !== null) this.#lease.settleTurn(preview.round, { status: "failed" }, now);
      this.#record("result_discarded", preview.round);
      return discarded;
    } finally { this.#busy = false; }
  }

  stop(): typeof NO_TOOLS {
    this.#halted = true;
    if (this.#pending) this.#record("result_discarded", this.#pending.preview.round);
    this.#pending = null;
    this.#lease.revoke();
    return NO_TOOLS;
  }
}
