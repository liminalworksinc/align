import { verify, type KeyObject } from "node:crypto";
import { fields, fixtureId, policyBinding, positive, provider, reviewBinding, sha256, uint } from "../policy/fixture-fields.ts";
import type { FixtureTurnBudget } from "../lease/fixture-review.ts";
import type { ExactFixtureBytes, FixtureProvider, PolicyBinding, ProviderGrant, ReviewBinding } from "../types/harness-v3-contract.ts";

export interface FixtureDispatchPreview {
  /** Ephemeral executor audience; never a persisted or deployable identity. */
  readonly audience: string;
  readonly leaseId: string;
  readonly binding: ReviewBinding;
  readonly round: number;
  readonly input: ExactFixtureBytes;
  readonly destination: FixtureProvider;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly budget: FixtureTurnBudget;
}

export interface FixtureReturnPreview extends FixtureDispatchPreview {
  readonly route: "local_same_origin";
  readonly dispatchDigest: string;
  readonly egressDecisionId: string;
  readonly output: ExactFixtureBytes;
}

export interface FixtureReturnGrant {
  readonly mode: "fixture_only";
  readonly grantId: string;
  readonly issuerId: string;
  readonly resultDecisionId: string;
  readonly route: "local_same_origin";
  readonly dispatchDigest: string;
  readonly output: ExactFixtureBytes;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface FixtureIssuer {
  readonly issuerId: string;
  readonly publicKey: KeyObject;
}

const MAX_GRANT_TTL_MS = 60_000;
export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function readExactBytes(value: unknown): ExactFixtureBytes | null {
  const o = fields(value, "byteLength", "sha256");
  return o && positive(o.byteLength) && sha256(o.sha256)
    ? Object.freeze({ byteLength: o.byteLength, sha256: o.sha256 }) : null;
}

export function readEgressGrant(value: unknown): ProviderGrant | null {
  const o = fields(value, "mode", "grantId", "issuerId", "egressDecisionId", "leaseId", "binding", "round",
    "input", "destination", "policy", "consentSequence", "issuedAtMs", "expiresAtMs", "state");
  if (!o || o.mode !== "fixture_only" || o.state !== "issued" || !fixtureId(o.grantId) ||
      !fixtureId(o.issuerId) || !fixtureId(o.egressDecisionId) || !fixtureId(o.leaseId) || !positive(o.round) ||
      !uint(o.issuedAtMs) || !positive(o.expiresAtMs) || !uint(o.consentSequence)) return null;
  const binding = reviewBinding(o.binding), input = readExactBytes(o.input), destination = provider(o.destination), policy = policyBinding(o.policy);
  if (!binding || !input || !destination || !policy) return null;
  return Object.freeze({ mode: "fixture_only", grantId: o.grantId, issuerId: o.issuerId,
    egressDecisionId: o.egressDecisionId, leaseId: o.leaseId, binding, round: o.round, input, destination, policy,
    consentSequence: o.consentSequence, issuedAtMs: o.issuedAtMs, expiresAtMs: o.expiresAtMs, state: "issued" });
}

export function readReturnGrant(value: unknown): FixtureReturnGrant | null {
  const o = fields(value, "mode", "grantId", "issuerId", "resultDecisionId", "route", "dispatchDigest", "output",
    "issuedAtMs", "expiresAtMs");
  if (!o || o.mode !== "fixture_only" || o.route !== "local_same_origin" || !fixtureId(o.grantId) ||
      !fixtureId(o.issuerId) || !fixtureId(o.resultDecisionId) || !sha256(o.dispatchDigest) ||
      !uint(o.issuedAtMs) || !positive(o.expiresAtMs)) return null;
  const output = readExactBytes(o.output);
  if (!output) return null;
  return Object.freeze({ mode: "fixture_only", route: "local_same_origin", grantId: o.grantId, issuerId: o.issuerId,
    resultDecisionId: o.resultDecisionId, dispatchDigest: o.dispatchDigest, output,
    issuedAtMs: o.issuedAtMs, expiresAtMs: o.expiresAtMs });
}

/** Fixture issuer signs normalized data, the executor audience and requested reservation. */
export function fixtureEgressStatement(value: ProviderGrant, context: Pick<FixtureDispatchPreview, "audience" | "budget">): Buffer {
  const grant = readEgressGrant(value);
  if (!grant || !fixtureId(context.audience)) throw new TypeError("Expected an issued fixture provider grant and audience");
  const { budget } = context;
  return Buffer.from(JSON.stringify(["align.fixture.bounded-egress.v1", context.audience, grant,
    budget.inputBytes, budget.outputBytes, budget.runtimeMs, budget.resourceUnits]), "utf8");
}

export function fixtureReturnStatement(value: FixtureReturnGrant): Buffer {
  const grant = readReturnGrant(value);
  if (!grant) throw new TypeError("Expected a local fixture return grant");
  return Buffer.from(JSON.stringify(["align.fixture.local-return.v1", grant]), "utf8");
}

export function fixtureProofValid(issuer: FixtureIssuer, issuerId: string, bytes: Buffer, proof: unknown): boolean {
  return issuerId === issuer.issuerId && typeof proof === "string" && proof.length === 128 &&
    /^[0-9a-f]{128}$/.test(proof) && verify(null, bytes, issuer.publicKey, Buffer.from(proof, "hex"));
}

export function fixtureGrantFresh(grant: { issuedAtMs: number; expiresAtMs: number }, nowMs: number,
  notBeforeMs: number, notAfterMs: number): boolean {
  return grant.issuedAtMs >= notBeforeMs && grant.issuedAtMs <= nowMs && nowMs < grant.expiresAtMs &&
    grant.expiresAtMs <= notAfterMs && grant.expiresAtMs - grant.issuedAtMs <= MAX_GRANT_TTL_MS;
}
