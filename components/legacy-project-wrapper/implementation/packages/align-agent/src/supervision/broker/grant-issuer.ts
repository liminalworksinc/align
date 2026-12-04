import { randomUUID, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { int, isFixtureId, mockDestination, readExact } from "../lease/local-lease.ts";
import type { EgressContext, ExactBytes, TurnBudget } from "../lease/local-lease.ts";
import { fields } from "../policy/fixture-fields.ts";

const ttlMs = 5_000;
const maxEnvelopeBytes = 8_192;
interface BaseClaim {
  readonly audience: string;
  readonly context: EgressContext;
}
export interface DispatchClaim extends BaseClaim {
  readonly kind: "dispatch"; readonly budget: TurnBudget;
}
export interface ResultClaim extends BaseClaim {
  readonly kind: "local_result"; readonly flight: string; readonly result: ExactBytes;
}
export type ExactClaim = DispatchClaim | ResultClaim;
export interface SignedExactGrant { readonly statement: string; readonly signature: string }

/** Positional encoding gives the verifier a single complete expected statement, not a subset check. */
function statement(claim: ExactClaim, id: string, issued: number, expires: number): string {
  const { context: c } = claim;
  return JSON.stringify(["fixture-exact-grant-v1", claim.kind, id, issued, expires, claim.audience, mockDestination,
    c.leaseId, c.leaseBinding, c.authorDecisionId, c.policyRevision, c.consentSequence, c.exact.sha256, c.exact.byteLength,
    claim.kind === "dispatch" ? [claim.budget.inputBytes, claim.budget.outputBytes, claim.budget.runtimeMs, claim.budget.resourceUnits]
      : [claim.flight, claim.result.sha256, claim.result.byteLength]]);
}

/**
 * Separate fixture issuer port. A caller labels neither itself nor its approval: the issuer-side
 * authorizer is injected by the trusted composition and independent of the broker's key verifier.
 * Do not expose this signer or authorizer to a harness. In-process fixture keys are not independent production trust.
 */
export function createExactGrantIssuer(kind: ExactClaim["kind"], privateKey: KeyObject,
  authorize: (claim: ExactClaim, now: number) => boolean) {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") throw new TypeError("Fixture Ed25519 private key required");
  return Object.freeze({ issue(claim: ExactClaim, now: number): SignedExactGrant | null {
    try {
      const frozen = Object.freeze({ ...claim, context: Object.freeze({ ...claim.context,
        exact: Object.freeze({ ...claim.context.exact }) }), ...(claim.kind === "dispatch"
        ? { budget: Object.freeze({ ...claim.budget }) } : { result: Object.freeze({ ...claim.result }) }) });
      if (frozen.kind !== kind || !int(now, 0, Number.MAX_SAFE_INTEGER - ttlMs) || !readExact(frozen.context.exact) ||
          (frozen.kind === "local_result" && (!isFixtureId(frozen.flight) || !readExact(frozen.result))) ||
          authorize(frozen, now) !== true) return null;
      const encoded = statement(frozen, `fixture-${randomUUID()}`, now, now + ttlMs);
      return Buffer.byteLength(encoded) <= maxEnvelopeBytes
        ? Object.freeze({ statement: encoded, signature: sign(null, Buffer.from(encoded), privateKey).toString("base64url") }) : null;
    } catch { return null; }
  } });
}

/** Verify exact claims; successful verification does not consume or authorize by itself. */
export function checkExactGrant(publicKey: KeyObject, token: unknown, expected: ExactClaim, now: number): string | null {
  try {
    const g = fields(token, "statement", "signature");
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" || !g || typeof g.statement !== "string" ||
        g.statement.length > maxEnvelopeBytes || Buffer.byteLength(g.statement) > maxEnvelopeBytes || typeof g.signature !== "string" ||
        !/^[A-Za-z0-9_-]{86}$/.test(g.signature)) return null;
    const parsed: unknown = JSON.parse(g.statement);
    if (!Array.isArray(parsed)) return null;
    const [, , id, issued, expires] = parsed;
    if (!isFixtureId(id) || !int(now) || !int(issued, 0, now) || !int(expires, now + 1, issued + ttlMs) ||
        g.statement !== statement(expected, id, issued, expires)) return null;
    const sig = Buffer.from(g.signature, "base64url");
    return sig.toString("base64url") === g.signature && verify(null, Buffer.from(g.statement), publicKey, sig) ? id : null;
  } catch { return null; }
}

/** Locate the candidate ID for reservation; it has no authority until signature and context verify in the transaction. */
export function candidateGrantId(token: unknown): string | null {
  try {
    const g = fields(token, "statement", "signature");
    if (!g || typeof g.statement !== "string" || g.statement.length > maxEnvelopeBytes) return null;
    const parsed: unknown = JSON.parse(g.statement);
    return Array.isArray(parsed) && isFixtureId(parsed[2]) ? parsed[2] : null;
  } catch { return null; }
}
