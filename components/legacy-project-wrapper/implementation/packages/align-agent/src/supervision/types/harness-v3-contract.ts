/**
 * Fixture-only rehearsal shapes for the proposed harness-native v3 amendment.
 * Not a wire format, persisted schema, verifier, production credential, or
 * authorization to run anything. Import as types only; no runtime exports.
 * Fixtures use generated IDs, digests and proof bytes. A typed value is not
 * evidence that any boundary checked it. Times use integer Unix milliseconds.
 */

export interface FixtureActor {
  readonly personId: string;
  readonly deviceId: string;
  /** Null is a verified local-only scope, not a workspace wildcard. */
  readonly workspaceId: string | null;
}

export interface ExactFixtureBytes {
  /** Lowercase hex SHA-256 of the frozen canonical representation. */
  readonly sha256: string;
  readonly byteLength: number;
}

export interface FixtureProvider {
  readonly providerId: string;
  /** Fixture identity only; never use this as a URL or account credential. */
  readonly endpointId: string;
  readonly accountId: string;
  readonly retentionRevision: string;
}

export interface ReviewBinding {
  readonly actor: FixtureActor;
  readonly originHarnessId: string;
  readonly originSessionId: string;
  readonly originEpochId: string;
  readonly executorId: string;
  readonly targetThreadId: string;
  readonly targetEpochId: string;
  readonly workstreamId: string;
  readonly attemptId: string;
  readonly parentAttemptId: string | null;
  readonly repositoryId: string;
  readonly worktreeId: string;
  readonly checkoutRevision: string;
  readonly snapshotId: string;
  readonly snapshotBytes: ExactFixtureBytes;
  readonly purposeId: string;
}

export interface ReviewLimits {
  readonly expiresAtMs: number;
  readonly maxTurns: number;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly maxRuntimeMs: number;
  readonly maxResourceUnits: number;
}

export interface PolicyBinding {
  readonly workspaceId: FixtureActor["workspaceId"];
  readonly revision: number;
  readonly policyDigest: string;
}

/** Activated fixture policy; editable settings are only proposals. */
export interface PolicyRevision extends PolicyBinding {
  readonly activatedAtMs: number;
  readonly issuerId: string;
  readonly fixtureProof: string;
}

export type ConfirmScope =
  | {
      readonly action: "review_lease";
      readonly binding: ReviewBinding;
      readonly capability: "read_only_no_tools";
      readonly limits: ReviewLimits;
      /** Disclosed destination; this challenge alone does not permit egress. */
      readonly proposedProvider: FixtureProvider | null;
    }
  | {
      readonly action: "review_egress";
      readonly binding: ReviewBinding;
      readonly leaseId: string;
      readonly provider: FixtureProvider;
      readonly inputClassId: string;
      readonly limits: ReviewLimits;
    }
  | {
      /** Models a fresh applicable human decision, not OS consent for another owner. */
      readonly action: "resume_held_receipt";
      readonly requestId: string;
      readonly targetSessionId: string;
      readonly targetEpochId: string;
      readonly holdRevision: number;
      readonly originalExpiresAtMs: number;
    };

export interface ConfirmChallenge {
  readonly mode: "fixture_only";
  readonly challengeId: string;
  readonly nonce: string;
  readonly verifierAudience: string;
  readonly actor: FixtureActor;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly scope: ConfirmScope;
  /** Exact visible text in the fixture prompt; inert, never instruction input. */
  readonly display: {
    readonly from: string;
    readonly to: string;
    readonly scope: string;
    readonly whatHappensNext: string;
    readonly limits: string;
    readonly destinationAndRetention: string;
  };
}

export interface ConfirmAttestation {
  readonly mode: "fixture_only";
  readonly challengeId: string;
  readonly nonce: string;
  readonly verifierAudience: string;
  /** Digest of the entire versioned fixture decision statement, including display. */
  readonly statementDigest: string;
  readonly actor: FixtureActor;
  readonly decision: "approve" | "cancel";
  readonly decidedAtMs: number;
  readonly signerId: string;
  readonly fixtureProof: string;
}

export type ReviewLeaseState = "prepared" | "active" | "finished" | "expired" | "exhausted" | "revoked" | "invalidated";

/** Local orchestration only; never interchangeable with a provider grant. */
export interface ReviewLease {
  readonly mode: "fixture_only";
  readonly leaseId: string;
  readonly binding: ReviewBinding;
  readonly capability: "read_only_no_tools";
  readonly limits: ReviewLimits;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly state: ReviewLeaseState;
  /** Null while prepared. References a verified approval, not the proof bytes. */
  readonly approvalId: string | null;
  readonly usage: {
    readonly turnsAttempted: number;
    readonly inputBytes: number;
    readonly outputBytes: number;
    readonly runtimeMs: number;
    readonly resourceUnits: number;
  };
}

export interface ProviderGrant {
  readonly mode: "fixture_only";
  readonly grantId: string;
  readonly issuerId: string;
  /** Independent egress decision reference; never the lease approval. */
  readonly egressDecisionId: string;
  readonly leaseId: string;
  readonly binding: ReviewBinding;
  readonly round: number;
  readonly input: ExactFixtureBytes;
  readonly destination: FixtureProvider;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly state: "issued" | "consumed" | "void";
}

export type UndeliveredPhase = "pending" | "accepted_awaiting_payload" | "queued";

export interface HeldReceipt {
  readonly requestId: string;
  readonly phase: UndeliveredPhase;
  readonly targetSessionId: string;
  readonly targetEpochId: string;
  readonly holdRevision: number;
  readonly originalExpiresAtMs: number;
}

export interface PauseState {
  readonly mode: "fixture_only";
  readonly personId: string;
  readonly workspaceId: string;
  readonly localPaused: boolean;
  /** Reconciliation required for unknown shared state; never assume unpaused. */
  readonly shared: { readonly status: "unknown" } | {
    readonly status: "paused" | "resumed";
    readonly revision: number;
  };
  /** Resume preserves holds; reconfirmation applies to one live held item. */
  readonly held: readonly HeldReceipt[];
}

export type ReceiptStatus =
  | "staged" | "dispatch_authorized" | "not_sent" | "sent" | "dispatch_unknown"
  | "accepted" | "held" | "queued" | "claimed" | "delivered"
  | "result_used" | "result_discarded" | "withdrawn" | "expired";

/** Content-free event projection, not proof, a payload locator, or authority. */
export interface ReceiptRecord {
  readonly mode: "fixture_only";
  readonly receiptId: string;
  readonly actor: FixtureActor;
  readonly route: "local" | "provider" | "cloud_return" | "relay";
  readonly originLabel: string;
  readonly destinationLabel: string;
  readonly provider: FixtureProvider | null;
  readonly status: ReceiptStatus;
  readonly observedAtMs: number;
  readonly receiptRuleId: string | null;
  readonly accounting: "not_applicable" | "recorded" | "partial" | "unknown";
}
