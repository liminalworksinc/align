/** Pilot 1 is default-off and limited to owner-approved, built-in maintenance fixtures.
 * These types describe records, not authorization or runtime validation of untrusted input.
 * All timestamps are Unix milliseconds. IDs are opaque, except the owner-bound commit SHA.
 */
export const FIXTURE_KINDS = ["docs_typo", "unit_test", "wait_for_stop"] as const;
export type FixtureKind = (typeof FIXTURE_KINDS)[number];

export const WORKSTREAM_SCOPES = ["discover", "delegate", "review", "stop"] as const;
export type WorkstreamScope = (typeof WORKSTREAM_SCOPES)[number];

/** Owner-issued lifecycle authority only; NOT a LIM-2529 transfer authorization. */
export interface WorkstreamGrant {
  readonly grantId: string;
  readonly workstreamId: string;
  readonly ownerPrincipal: string;
  readonly granteePrincipal: string;
  readonly oauthGrantId: string;
  readonly adapterId: string;
  readonly repoId: string;
  readonly scopes: readonly WorkstreamScope[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
}

export type TaskStatus = "queued" | "running" | "awaiting_review" | "accepted" | "aborted" | "failed" | "stopped";
export interface Task {
  readonly taskId: string;
  readonly workstreamId: string;
  readonly grantId: string;
  readonly requesterPrincipal: string;
  readonly ownerPrincipal: string;
  readonly adapterId: string;
  readonly repoId: string;
  readonly baseSha: string;
  readonly fixtureKind: FixtureKind;
  readonly activeAttemptId: string;
  readonly status: TaskStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type AttemptResultStatus = "completed" | "failed" | "stopped";
export type AttemptStatus = "queued" | "running" | AttemptResultStatus;
/** Identity and authority derive from the parent Task. Idempotency is actor- and operation-scoped. */
export interface Attempt {
  readonly taskId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly parentAttemptId?: string;
  readonly idempotencyKey: string;
  readonly status: AttemptStatus;
  readonly createdAt: number;
}

export const DELIVERY_STAGES = ["queued", "dispatched", "delivered", "acknowledged", "rejected"] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];
export interface DeliveryReceipt {
  readonly receiptId: string;
  readonly taskId: string;
  readonly attemptId: string;
  /** Control-plane assigned monotonic sequence; local observations do not allocate it. */
  readonly deliverySeq: number;
  /** Target binding, not proof this adapter has seen the attempt. */
  readonly adapterId: string;
  readonly stage: DeliveryStage;
  readonly recordedAt: number;
}

export type StopScope = "owned_fixture_child" | "owned_process_scope";
export type StopUnconfirmedReason = "not_owned" | "identity_lost" | "scope_unknown" | "timeout" | "interrupt_failed" | "observation_failed";
/** Summary of a local OS observation, not a wire PID, process group, path, or global stop claim. */
export type StopScopeEvidence =
  | { readonly status: "confirmed"; readonly scope: StopScope; readonly observedAt: number }
  | { readonly status: "unconfirmed"; readonly reason: StopUnconfirmedReason; readonly observedAt: number };

interface ControlIdentity {
  readonly commandId: string;
  readonly taskId: string;
  /** Expected active attempt; never retarget to a later attempt automatically. */
  readonly attemptId: string;
  readonly issuerPrincipal: string;
  readonly adapterId: string;
  readonly verb: "stop";
  readonly idempotencyKey: string;
  readonly requestedAt: number;
}

export type ControlProgress =
  | { readonly state: "requested" | "dispatched" | "interrupt_sent"; readonly recordedAt: number }
  // Reaping one child is not by itself proof that the whole owned scope stopped.
  | { readonly state: "process_reaped"; readonly recordedAt: number }
  | { readonly state: "confirmed"; readonly recordedAt: number; readonly evidence: Extract<StopScopeEvidence, { status: "confirmed" }> }
  | { readonly state: "unconfirmed"; readonly recordedAt: number; readonly evidence: Extract<StopScopeEvidence, { status: "unconfirmed" }> };
export type ControlCommand = ControlIdentity & ControlProgress;
export type ControlState = ControlProgress["state"];

/** Project local results onto this exact status-only shape before crossing any trust boundary. */
export type AttemptResult = { readonly taskId: string; readonly attemptId: string } & (
  | { readonly status: "completed" | "failed" }
  | { readonly status: "stopped"; readonly stopCommandId: string }
);

/** A local ledger reference only. It does not opt in to sharing, even by digest. */
export interface ArtifactRef {
  readonly artifactId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly kind: "patch" | "test_report" | "plan" | "log";
  readonly visibility: "owner_only";
  readonly sha256: string;
  readonly byteSize: number;
}

export type ReviewVerdict = "accepted" | "changes_requested" | "aborted";
export interface ReviewDecision {
  readonly reviewId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly reviewerPrincipal: string;
  readonly verdict: ReviewVerdict;
  readonly idempotencyKey: string;
  readonly createdAt: number;
}

export type HarnessKind = "fixture" | "agy_acp" | "claude_agent_sdk" | "codex_app_server";
/** Local only; a requested model, UI label, or provider default is not attestation. */
export type ModelProvenance =
  | { readonly kind: "unknown" }
  | { readonly kind: "attested"; readonly source: "harness_protocol"; readonly modelId: string; readonly providerId?: string };

export interface HarnessAcknowledgement {
  readonly harnessSessionId?: string;
  readonly model: ModelProvenance;
}

/** A protocol terminal event is not OS stop confirmation. */
export interface HarnessResult {
  readonly status: "completed" | "failed" | "interrupted";
  readonly model?: ModelProvenance;
  readonly artifacts?: readonly ArtifactRef[];
}

/** Owner-local only. Omission is no-checkout; never accept this choice from a dispatch. */
export type OwnerCheckoutPolicy = "no_checkout" | "generated_fixture_checkout";

/** Local preparation only. Never serialize this object as coordination metadata. */
export type RedactionResult =
  | {
      readonly status: "redacted";
      /** Exact canonical UTF-8 bytes; treat the buffer as immutable and never reserialize it. */
      readonly canonicalBytes: Uint8Array;
      readonly sha256: string;
      readonly redactionCount: number;
    }
  | {
      readonly status: "refused";
      readonly reason: "mostly_redacted" | "unsupported_data";
      readonly redactionCount: number;
    };

export interface HarnessStartContext {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly worktreePath: string;
  readonly signal: AbortSignal;
  /** Local-only, reconstructed from the exact verified completed parent in the owned journal. */
  readonly resumeSessionId?: string;
}
export interface HarnessHandle {
  /** Positive turn acceptance/start evidence; just launching a worker must not resolve this. */
  readonly acknowledged: Promise<HarnessAcknowledgement>;
  readonly result: Promise<HarnessResult>;
  interrupt(): Promise<"sent" | "unsupported" | "failed">;
}
/** Local dependency injection only; no wire launch command or caller-selected driver. */
export interface HarnessDriver {
  readonly kind: HarnessKind;
  start(context: HarnessStartContext): Promise<HarnessHandle>;
}

// Separate opt-in local contract; Pilot 1 wire types above are unchanged.
export * from "./local-v3.ts";
