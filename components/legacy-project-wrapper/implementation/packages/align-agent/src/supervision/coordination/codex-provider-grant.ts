import { createHash } from "node:crypto";

export interface CodexProviderDestination {
  readonly providerId: string;
  readonly accountId: string;
  /** Exact retention terms (or their immutable, versioned identifier). */
  readonly retention: string;
  readonly policyRevision: string;
  readonly workstreamId: string;
  readonly requestId: string;
  readonly round: number;
}

export interface CodexProviderGrantScope extends CodexProviderDestination {
  readonly inputSha256: string;
  readonly inputBytes: number;
}

export interface CodexProviderGrantReceipt {
  readonly status: "consumed";
  readonly grantId: string;
  readonly scope: CodexProviderGrantScope;
  /** Unix milliseconds. The expiry is exclusive. */
  readonly expiresAtMs: number;
}

/**
 * Trust boundary, not a data shape to expose to callers. An implementation must
 * authenticate the authoritative issuer for this workstream, consult its grant
 * state and current authority (including revocation and policy revision), and
 * atomically compare the exact scope and expiry and consume the unused grant.
 * Only the winning state transition may produce a receipt. Replays, stale or
 * mismatched grants, and unavailable authority must not produce one.
 *
 * There is no issuer, trust-root selection, or implementation in this module.
 * A caller's object, assertion, local process approval, or synthetic ledger is
 * not a grant authority.
 */
export interface CodexProviderGrantAuthority {
  consumeExact(grantId: string, scope: CodexProviderGrantScope): Promise<CodexProviderGrantReceipt | null>;
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:@+\-]{1,160}$/.test(value);

function matches(actual: CodexProviderGrantScope, expected: CodexProviderGrantScope): boolean {
  return actual.providerId === expected.providerId && actual.accountId === expected.accountId &&
    actual.retention === expected.retention && actual.policyRevision === expected.policyRevision &&
    actual.workstreamId === expected.workstreamId && actual.requestId === expected.requestId &&
    actual.round === expected.round && actual.inputSha256 === expected.inputSha256 && actual.inputBytes === expected.inputBytes;
}

/**
 * Disconnected verifier contract. Authority injection is for trusted composition
 * and offline fixtures, never per-request input. With no trusted authority the
 * verifier refuses every request. A true result only observes the authority's
 * one consume decision; it is not a reusable token, execution approval, or
 * permission to send different bytes. No provider transfer is implemented here.
 */
export function createCodexProviderGrantVerifier(authority?: CodexProviderGrantAuthority) {
  return async function verifyAndConsume(
    grantId: unknown,
    destination: CodexProviderDestination,
    exactInput: Uint8Array,
  ): Promise<boolean> {
    if (!authority || !identifier(grantId)) return false;
    try {
      const { providerId, accountId, retention, policyRevision, workstreamId, requestId, round } = destination;
      if (![providerId, accountId, policyRevision, workstreamId, requestId].every(identifier) ||
          typeof retention !== "string" || !retention.trim() || retention.length > 1024 ||
          !Number.isSafeInteger(round) || round < 1 || !(exactInput instanceof Uint8Array)) return false;
      // Hash an owned snapshot of the exact, already-redacted serialization.
      // Only its digest and byte count cross the authority interface.
      const bytes = Buffer.from(exactInput);
      const scope: CodexProviderGrantScope = Object.freeze({ providerId, accountId, retention, policyRevision,
        workstreamId, requestId, round, inputSha256: createHash("sha256").update(bytes).digest("hex"), inputBytes: bytes.length });
      const receipt = await authority.consumeExact(grantId, scope);
      return receipt?.status === "consumed" && receipt.grantId === grantId &&
        matches(receipt.scope, scope) && Number.isSafeInteger(receipt.expiresAtMs) && Date.now() < receipt.expiresAtMs;
    } catch {
      return false;
    }
  };
}
