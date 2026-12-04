import { createHash } from "node:crypto";
import type {
  ConfirmChallenge, ConfirmScope, ExactFixtureBytes, FixtureActor, FixtureProvider,
  PolicyBinding, ReviewBinding, ReviewLimits,
} from "../types/harness-v3-contract.ts";

export type FixtureChallengeInput = Omit<ConfirmChallenge, "display">;
type Display = ConfirmChallenge["display"];
type Check = (value: unknown) => boolean;

function shape<T extends object>(value: unknown, fields: Record<keyof T, Check>): value is T {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(fields) as (keyof T & string)[];
  return Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable === true && "value" in field && fields[key](field.value);
  });
}

// The rehearsal takes only synthetic, single-line identifier labels, never excerpts,
// URLs, credentials, paths, or arbitrary prose supplied by a harness.
const id: Check = value => typeof value === "string" && value.length >= 1 && value.length <= 160 &&
  /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._@+-]/.test(value);
const nullableId: Check = value => value === null || id(value);
const sha256: Check = value => typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
const whole: Check = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const positive: Check = value => whole(value) && (value as number) > 0;
const time: Check = value => positive(value) && (value as number) <= 8_640_000_000_000_000;
const fixtureMode: Check = value => value === "fixture_only";
const text: Check = value => typeof value === "string";

const actor = (value: unknown): value is FixtureActor => shape<FixtureActor>(value, {
  personId: id, deviceId: id, workspaceId: nullableId,
});
const policy = (value: unknown): value is PolicyBinding => shape<PolicyBinding>(value, {
  workspaceId: nullableId, revision: positive, policyDigest: sha256,
});
const bytes = (value: unknown): value is ExactFixtureBytes => shape<ExactFixtureBytes>(value, {
  sha256, byteLength: positive,
});
const binding = (value: unknown): value is ReviewBinding => shape<ReviewBinding>(value, {
  actor, originHarnessId: id, originSessionId: id, originEpochId: id, executorId: id,
  targetThreadId: id, targetEpochId: id, workstreamId: id, attemptId: id, parentAttemptId: nullableId,
  repositoryId: id, worktreeId: id, checkoutRevision: id, snapshotId: id, snapshotBytes: bytes, purposeId: id,
});
const limits = (value: unknown): value is ReviewLimits => shape<ReviewLimits>(value, {
  expiresAtMs: time, maxTurns: positive, maxInputBytes: positive, maxOutputBytes: positive,
  maxRuntimeMs: positive, maxResourceUnits: positive,
});
const provider = (value: unknown): value is FixtureProvider => shape<FixtureProvider>(value, {
  providerId: id, endpointId: id, accountId: id, retentionRevision: id,
});
const scope = (value: unknown): value is ConfirmScope =>
  shape<Extract<ConfirmScope, { action: "review_lease" }>>(value, {
    action: action => action === "review_lease", binding, capability: cap => cap === "read_only_no_tools",
    limits, proposedProvider: item => item === null || provider(item),
  }) || shape<Extract<ConfirmScope, { action: "review_egress" }>>(value, {
    action: action => action === "review_egress", binding, leaseId: id, provider, inputClassId: id, limits,
  }) || shape<Extract<ConfirmScope, { action: "resume_held_receipt" }>>(value, {
    action: action => action === "resume_held_receipt", requestId: id, targetSessionId: id,
    targetEpochId: id, holdRevision: positive, originalExpiresAtMs: time,
  });

const inputChecks = {
  mode: fixtureMode, challengeId: id, nonce: id, verifierAudience: id, actor, policy, consentSequence: whole,
  issuedAtMs: time, expiresAtMs: time, scope,
};
const displayChecks: Record<keyof Display, Check> = {
  from: text, to: text, scope: text, limits: text, destinationAndRetention: text, whatHappensNext: text,
};

function sameActor(left: FixtureActor, right: FixtureActor): boolean {
  return left.personId === right.personId && left.deviceId === right.deviceId && left.workspaceId === right.workspaceId;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function describeProvider(value: FixtureProvider): string {
  return `Provider ${value.providerId}, endpoint ${value.endpointId}, account ${value.accountId}; retention terms ${value.retentionRevision}.`;
}

/** Builds an inert display from a bounded fixture scope, not from caller-supplied wording. */
export function createFixtureDecisionDisplay(input: FixtureChallengeInput): Readonly<Display> {
  if (!shape<FixtureChallengeInput>(input, inputChecks) || input.issuedAtMs >= input.expiresAtMs ||
      input.actor.workspaceId !== input.policy.workspaceId) throw new TypeError("Invalid fixture challenge");

  const { actor, policy, scope } = input;
  const decisionDeadline = `Decide before ${iso(input.expiresAtMs)}.`;
  const person = `${actor.personId} on ${actor.deviceId} (${actor.workspaceId ?? "no workspace"})`;
  const policyText = `Policy revision ${policy.revision}; consent sequence ${input.consentSequence}.`;

  if (scope.action === "resume_held_receipt") {
    if (actor.workspaceId === null || input.expiresAtMs > scope.originalExpiresAtMs) {
      throw new TypeError("Invalid fixture receipt deadline or workspace");
    }
    return Object.freeze({
      from: person,
      to: `Held receipt target session ${scope.targetSessionId}, epoch ${scope.targetEpochId}.`,
      scope: `Reconfirm held request ${scope.requestId}, hold revision ${scope.holdRevision}. ${policyText}`,
      limits: `Original deadline remains ${iso(scope.originalExpiresAtMs)}. ${decisionDeadline}`,
      destinationAndRetention: "No disclosure in this decision. Delivery destination and retention need separate current checks.",
      whatHappensNext: "Reconfirmation does not deliver, authorize execution, or release the hold by itself.",
    });
  }

  const b = scope.binding;
  if (!sameActor(actor, b.actor) || input.expiresAtMs > scope.limits.expiresAtMs) {
    throw new TypeError("Invalid fixture review deadline or actor");
  }
  const l = scope.limits;
  const review = `Repository ${b.repositoryId}, worktree ${b.worktreeId}, revision ${b.checkoutRevision}; ` +
    `snapshot ${b.snapshotId} (${b.snapshotBytes.byteLength} bytes); purpose ${b.purposeId}; ` +
    `workstream ${b.workstreamId}, attempt ${b.attemptId} (parent ${b.parentAttemptId ?? "none"}). ` +
    `Read-only review: no tools, writes, shell, tests, or further delegation. ${policyText}`;
  const ceilings = `Up to ${l.maxTurns} requests, ${l.maxInputBytes} input bytes, ${l.maxOutputBytes} output bytes, ` +
    `${l.maxRuntimeMs} ms runtime and ${l.maxResourceUnits} local resource units; review expires ${iso(l.expiresAtMs)}. ${decisionDeadline}`;
  const from = `${person}; ${b.originHarnessId}, session ${b.originSessionId}, epoch ${b.originEpochId}.`;
  const to = `Local ${b.executorId}, thread ${b.targetThreadId}, epoch ${b.targetEpochId}.`;

  if (scope.action === "review_lease") {
    return Object.freeze({
      from, to, scope: review, limits: ceilings,
      destinationAndRetention: scope.proposedProvider === null ? "Local only; no provider destination or provider retention applies." :
        `Proposed separately: ${describeProvider(scope.proposedProvider)} This decision does not permit sending there.`,
      whatHappensNext: "This models local review only. Provider egress and any cloud result return need separate authority.",
    });
  }

  return Object.freeze({
    from, to, scope: `${review} Separate egress decision for lease ${scope.leaseId}, input class ${scope.inputClassId}.`,
    limits: ceilings, destinationAndRetention: describeProvider(scope.provider),
    whatHappensNext: "Each outbound request still needs a fresh exact-byte grant from an independent issuer. Cloud result return is separate.",
  });
}

// Known validated JSON data only. Stable across object insertion order; not a wire format.
function orderedJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${orderedJson(object[key])}`).join(",")}}`;
}

/** Returns the same text that the fixture binds, or refuses inconsistent challenges. No approval is produced. */
export function prepareFixtureDecision(value: unknown): Readonly<{ text: string; statementDigest: string }> | null {
  if (!shape<ConfirmChallenge>(value, {
    ...inputChecks, display: item => shape<Display>(item, displayChecks),
  })) return null;
  const { display: received, ...input } = value;
  let display: Display;
  try {
    display = createFixtureDecisionDisplay(input);
  } catch {
    return null;
  }
  if ((Object.keys(displayChecks) as (keyof Display)[]).some(key => received[key] !== display[key])) return null;

  const text = [
    "Synthetic confirmation rehearsal — nothing runs or is sent.",
    `From: ${display.from}`,
    `To: ${display.to}`,
    `Scope: ${display.scope}`,
    `Limits: ${display.limits}`,
    `Destination and retention: ${display.destinationAndRetention}`,
    `What happens next: ${display.whatHappensNext}`,
    "Cancel leaves authority unchanged.",
  ].join("\n");
  const statementDigest = createHash("sha256").update("align-confirm-fixture/v1\0")
    .update(orderedJson({ challenge: value, text })).digest("hex");
  return Object.freeze({ text, statementDigest });
}
