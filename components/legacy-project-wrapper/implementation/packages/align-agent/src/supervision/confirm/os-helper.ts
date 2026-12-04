import { createHash, KeyObject, verify as verifySignature } from "node:crypto";
import { prepareFixtureDecision } from "./fixture-statement.ts";
import type { ConfirmChallenge, ConfirmScope, FixtureActor, PolicyBinding } from "../types/harness-v3-contract.ts";

const previewDomain = "align-confirm-os-preview-fixture/v1\0";
const receiptDomain = "align-confirm-os-receipt-fixture/v1";
const maxFixtureTimeMs = 253_402_300_799_999; // Inclusive 9999-12-31 UTC; four-digit year parity.
const maxChallengeLifetimeMs = 120_000;
const maxConsumedChallenges = 1024;

export interface OsConfirmationPreview {
  readonly text: string;
  readonly statementDigest: string;
  /** Hash of the exact displayed fixture text, never a claim about source bytes or redaction. */
  readonly previewDigest: string;
}

export interface FixtureOsReceipt {
  readonly mode: "fixture_only";
  readonly challengeId: string;
  readonly nonce: string;
  readonly statementDigest: string;
  readonly previewDigest: string;
  readonly decision: "approve" | "cancel";
  readonly decidedAtMs: number;
  readonly signatureHex: string;
}

export interface CurrentFixtureOsContext {
  /** Independently resolved owner of the live review, lease, or held item. */
  readonly scopeOwner: FixtureActor;
  readonly scope: ConfirmScope;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
}

export interface FixtureOsVerifierOptions {
  readonly expectedIdentity: {
    readonly actor: FixtureActor;
    readonly verifierAudience: string;
    readonly publicKey: KeyObject;
  };
  /** Independent fixture state. Return null when missing, revoked, or no longer eligible. */
  readonly getCurrent: () => CurrentFixtureOsContext | null;
  readonly now: () => number;
}

export interface FixtureOsObservation {
  readonly kind: "fixture_approved" | "fixture_cancelled";
  readonly action: ConfirmScope["action"];
  readonly statementDigest: string;
}

/** Pure fixture formatting. No OS invocation, preview-content origin proof, or approval. */
export function prepareOsConfirmation(value: unknown): OsConfirmationPreview | null {
  try {
    const statement = prepareFixtureDecision(value);
    if (!statement) return null;
    // prepareFixtureDecision validated the exact fixture-only shape and derived display.
    const { issuedAtMs, expiresAtMs, scope } = value as ConfirmChallenge;
    const scopeDeadline = scope.action === "resume_held_receipt" ? scope.originalExpiresAtMs : scope.limits.expiresAtMs;
    if (scopeDeadline > maxFixtureTimeMs || expiresAtMs - issuedAtMs > maxChallengeLifetimeMs) return null;
    return Object.freeze({ ...statement,
      previewDigest: createHash("sha256").update(previewDomain).update(statement.text).digest("hex"),
    });
  } catch {
    return null;
  }
}

const label = (value: unknown): value is string => typeof value === "string" && value.length >= 1 &&
  value.length <= 160 && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._@+-]/.test(value);
const hex = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.length === length && !/[^0-9a-f]/.test(value);
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) &&
  value > 0 && value <= maxFixtureTimeMs;

function plainFields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length) return null;
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) return null;
    copy[key] = descriptor.value;
  }
  return copy;
}

function readActor(value: unknown): FixtureActor | null {
  const actor = plainFields(value, ["personId", "deviceId", "workspaceId"]);
  return actor && label(actor.personId) && label(actor.deviceId) && (actor.workspaceId === null || label(actor.workspaceId))
    ? { personId: actor.personId, deviceId: actor.deviceId, workspaceId: actor.workspaceId } : null;
}

function sameActor(left: FixtureActor, right: FixtureActor): boolean {
  return left.personId === right.personId && left.deviceId === right.deviceId && left.workspaceId === right.workspaceId;
}

function readReceipt(value: unknown): FixtureOsReceipt | null {
  const fields = plainFields(value, ["mode", "challengeId", "nonce", "statementDigest", "previewDigest",
    "decision", "decidedAtMs", "signatureHex"]);
  if (!fields || fields.mode !== "fixture_only" || !label(fields.challengeId) || !label(fields.nonce) ||
      !hex(fields.statementDigest, 64) || !hex(fields.previewDigest, 64) || !hex(fields.signatureHex, 128) ||
      (fields.decision !== "approve" && fields.decision !== "cancel") || !time(fields.decidedAtMs)) return null;
  return { mode: fields.mode, challengeId: fields.challengeId, nonce: fields.nonce, statementDigest: fields.statementDigest,
    previewDigest: fields.previewDigest, decision: fields.decision, decidedAtMs: fields.decidedAtMs,
    signatureHex: fields.signatureHex };
}

function receiptBytes(receipt: FixtureOsReceipt): Buffer {
  return Buffer.from([receiptDomain, receipt.mode, receipt.challengeId, receipt.nonce, receipt.statementDigest,
    receipt.previewDigest, receipt.decision, receipt.decidedAtMs].join("\0"), "utf8");
}

/**
 * Disposable verifier only. Its caller must supply an independently expected challenge,
 * identity, clock and current state. No decision signing, key discovery, or live trust.
 * Replay state is synchronous and local to this instance; there is no persistence or IPC.
 */
export function createFixtureOsReceiptVerifier({ expectedIdentity, getCurrent, now }: FixtureOsVerifierOptions): Readonly<{
  verify(expectedChallenge: unknown, receivedReceipt: unknown): FixtureOsObservation | null;
}> {
  const actor = readActor(expectedIdentity.actor);
  const { verifierAudience, publicKey } = expectedIdentity;
  const eligible = actor !== null && label(verifierAudience) && publicKey instanceof KeyObject &&
    publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519";
  const usedNonces = new Set<string>();
  const usedChallenges = new Set<string>();

  return Object.freeze({
    verify(expectedChallenge: unknown, receivedReceipt: unknown): FixtureOsObservation | null {
      try {
        if (!eligible) return null;
        const receipt = readReceipt(receivedReceipt);
        const preview = prepareOsConfirmation(expectedChallenge);
        if (!receipt || !preview) return null;
        const challenge: ConfirmChallenge = structuredClone(expectedChallenge as ConfirmChallenge);
        const { scope, challengeId, nonce, issuedAtMs, expiresAtMs } = challenge;
        if (!sameActor(actor, challenge.actor) || verifierAudience !== challenge.verifierAudience ||
            receipt.challengeId !== challengeId || receipt.nonce !== nonce ||
            receipt.statementDigest !== preview.statementDigest || receipt.previewDigest !== preview.previewDigest ||
            receipt.decidedAtMs < issuedAtMs || receipt.decidedAtMs >= expiresAtMs ||
            !verifySignature(null, receiptBytes(receipt), publicKey, Buffer.from(receipt.signatureHex, "hex"))) return null;

        // One synchronous, independent fixture snapshot. Include policy and the entire current
        // typed scope (including hidden fields such as the selected snapshot digest) in comparison.
        const current = getCurrent();
        const scopeOwner = current && readActor(current.scopeOwner);
        if (!current || !scopeOwner || !sameActor(actor, scopeOwner)) return null;
        const rechecked = prepareOsConfirmation({ ...challenge,
          scope: current.scope, policy: current.policy, consentSequence: current.consentSequence,
        });
        if (rechecked?.statementDigest !== preview.statementDigest) return null;

        const clock = now();
        if (!time(clock) || receipt.decidedAtMs > clock || clock >= expiresAtMs) return null;
        if (usedNonces.size >= maxConsumedChallenges || usedNonces.has(nonce) || usedChallenges.has(challengeId)) return null;
        usedNonces.add(nonce);
        usedChallenges.add(challengeId);
        return Object.freeze({ kind: receipt.decision === "approve" ? "fixture_approved" : "fixture_cancelled",
          action: scope.action, statementDigest: preview.statementDigest });
      } catch {
        return null;
      }
    },
  });
}
