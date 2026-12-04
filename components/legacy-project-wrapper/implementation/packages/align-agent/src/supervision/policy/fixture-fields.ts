import type {
  FixtureActor, FixtureProvider, PolicyBinding, ReviewBinding, ReviewLimits,
} from "../types/harness-v3-contract.ts";

/** Data-only object with exactly the named fields, copied in the given order. */
export function fields<K extends string>(value: unknown, ...keys: K[]): Record<K, unknown> | null {
  try {
    if (typeof value !== "object" || value === null ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).length !== keys.length) return null;
    const copy = Object.create(null) as Record<K, unknown>;
    for (const key of keys) {
      if (!Object.hasOwn(descriptors, key) || !descriptors[key].enumerable ||
          !Object.hasOwn(descriptors[key], "value")) return null;
      copy[key] = descriptors[key].value;
    }
    return copy;
  } catch {
    return null;
  }
}

export const fixtureId = (value: unknown): value is string =>
  typeof value === "string" && /^fx-[a-z0-9][a-z0-9-]{0,47}$(?![\s\S])/.test(value);
export const workspace = (value: unknown): value is FixtureActor["workspaceId"] =>
  value === null || fixtureId(value);
export const sha256 = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
export const uint = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
export const positive = (value: unknown): value is number => uint(value) && value > 0;

export function actor(value: unknown): FixtureActor | null {
  const o = fields(value, "personId", "deviceId", "workspaceId");
  if (!o || !fixtureId(o.personId) || !fixtureId(o.deviceId) || !workspace(o.workspaceId)) return null;
  return Object.freeze({ personId: o.personId, deviceId: o.deviceId, workspaceId: o.workspaceId });
}

export function provider(value: unknown): FixtureProvider | null {
  const o = fields(value, "providerId", "endpointId", "accountId", "retentionRevision");
  if (!o || !fixtureId(o.providerId) || !fixtureId(o.endpointId) ||
      !fixtureId(o.accountId) || !fixtureId(o.retentionRevision)) return null;
  return Object.freeze({ providerId: o.providerId, endpointId: o.endpointId,
    accountId: o.accountId, retentionRevision: o.retentionRevision });
}

export function policyBinding(value: unknown): PolicyBinding | null {
  const o = fields(value, "workspaceId", "revision", "policyDigest");
  if (!o || !workspace(o.workspaceId) || !positive(o.revision) || !sha256(o.policyDigest)) return null;
  return Object.freeze({ workspaceId: o.workspaceId, revision: o.revision, policyDigest: o.policyDigest });
}

export function reviewBinding(value: unknown): ReviewBinding | null {
  const o = fields(value, "actor", "originHarnessId", "originSessionId", "originEpochId", "executorId",
    "targetThreadId", "targetEpochId", "workstreamId", "attemptId", "parentAttemptId", "repositoryId",
    "worktreeId", "checkoutRevision", "snapshotId", "snapshotBytes", "purposeId");
  if (!o) return null;
  const a = actor(o.actor);
  const bytes = fields(o.snapshotBytes, "sha256", "byteLength");
  if (!a || !bytes || !sha256(bytes.sha256) || !positive(bytes.byteLength) ||
      !fixtureId(o.originHarnessId) || !fixtureId(o.originSessionId) || !fixtureId(o.originEpochId) ||
      !fixtureId(o.executorId) || !fixtureId(o.targetThreadId) || !fixtureId(o.targetEpochId) ||
      !fixtureId(o.workstreamId) || !fixtureId(o.attemptId) ||
      (o.parentAttemptId !== null && (!fixtureId(o.parentAttemptId) || o.parentAttemptId === o.attemptId)) ||
      !fixtureId(o.repositoryId) || !fixtureId(o.worktreeId) || !sha256(o.checkoutRevision) ||
      !fixtureId(o.snapshotId) || !fixtureId(o.purposeId)) return null;
  return Object.freeze({ actor: a, originHarnessId: o.originHarnessId, originSessionId: o.originSessionId,
    originEpochId: o.originEpochId, executorId: o.executorId, targetThreadId: o.targetThreadId,
    targetEpochId: o.targetEpochId, workstreamId: o.workstreamId, attemptId: o.attemptId,
    parentAttemptId: o.parentAttemptId, repositoryId: o.repositoryId, worktreeId: o.worktreeId,
    checkoutRevision: o.checkoutRevision, snapshotId: o.snapshotId,
    snapshotBytes: Object.freeze({ sha256: bytes.sha256, byteLength: bytes.byteLength }), purposeId: o.purposeId });
}

/** Hard rehearsal bounds, not recommended deployment limits. */
export const ceilings = Object.freeze({
  maxLeaseTtlMs: 3_600_000,
  maxTurns: 32,
  maxInputBytes: 65_536,
  maxOutputBytes: 65_536,
  maxRuntimeMs: 3_600_000,
  maxResourceUnits: 1_000_000,
});
export const counters = ["maxTurns", "maxInputBytes", "maxOutputBytes", "maxRuntimeMs", "maxResourceUnits"] as const;

export function limits(value: unknown): ReviewLimits | null {
  const o = fields(value, "expiresAtMs", ...counters);
  if (!o || !positive(o.expiresAtMs) || !counters.every(key => positive(o[key]) && o[key] <= ceilings[key])) return null;
  return Object.freeze({ ...o }) as ReviewLimits;
}
