// Only this test module can create a disposable proof. There is no runtime
// entry point, privileged operation, persistent key, or production verifier.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { prepareFixtureDecision } from "../../src/supervision/confirm/fixture-statement.ts";
import type {
  ConfirmAttestation, ConfirmChallenge, FixtureActor, PolicyBinding,
} from "../../src/supervision/types/harness-v3-contract.ts";

interface FixtureDecisionContext {
  readonly expected: ConfirmChallenge;
  readonly actor: FixtureActor;
  readonly policy: PolicyBinding;
  readonly consentSequence: number;
  readonly verifierAudience: string;
  readonly nowMs: number;
}

interface FixtureApprovalObservation {
  readonly status: "fixture_approved";
  readonly challengeId: string;
}

type Unsigned = Omit<ConfirmAttestation, "fixtureProof">;
const attestationFields = {
  mode: true, challengeId: true, nonce: true, verifierAudience: true, statementDigest: true,
  actor: true, decision: true, decidedAtMs: true, signerId: true, fixtureProof: true,
} satisfies Record<keyof ConfirmAttestation, true>;

function readPlainAttestation(value: unknown): ConfirmAttestation | null {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Object.keys(attestationFields);
  if (Reflect.ownKeys(descriptors).length !== keys.length || !keys.every(key => {
    const field = descriptors[key];
    return field?.enumerable === true && "value" in field;
  })) return null;
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value])) as unknown as ConfirmAttestation;
}

export function createFixtureConfirmationAuthority() {
  const key = randomBytes(32);
  const signerId = `fixture-signer-${randomBytes(16).toString("hex")}`;
  const consumedIds = new Set<string>();
  const consumedNonces = new Set<string>();

  function proof(a: Unsigned): Buffer {
    // Explicit field order; the statement digest binds the exact challenge separately.
    return createHmac("sha256", key).update("align-confirm-test-attestation/v1\0").update(JSON.stringify([
      a.mode, a.challengeId, a.nonce, a.verifierAudience, a.statementDigest,
      a.actor.personId, a.actor.deviceId, a.actor.workspaceId, a.decision, a.decidedAtMs, a.signerId,
    ])).digest();
  }

  return {
    decide(challenge: ConfirmChallenge, decision: ConfirmAttestation["decision"], decidedAtMs: number): ConfirmAttestation {
      const statement = prepareFixtureDecision(challenge);
      if (!statement || !Number.isSafeInteger(decidedAtMs) || (decision !== "approve" && decision !== "cancel")) {
        throw new TypeError("Invalid fixture decision");
      }
      const { mode, challengeId, nonce, verifierAudience, actor } = challenge;
      const unsigned = { mode, challengeId, nonce, verifierAudience, actor: Object.freeze({ ...actor }),
        statementDigest: statement.statementDigest, decision, decidedAtMs, signerId };
      return Object.freeze({ ...unsigned, fixtureProof: proof(unsigned).toString("hex") });
    },

    consume(candidate: unknown, context: FixtureDecisionContext): FixtureApprovalObservation | null {
      const a = readPlainAttestation(candidate);
      if (!a) return null;
      const { expected, actor, policy, consentSequence, verifierAudience, nowMs } = context;
      const statement = prepareFixtureDecision(expected);
      if (!statement || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(a.decidedAtMs) ||
          a.decidedAtMs < expected.issuedAtMs || a.decidedAtMs > nowMs || nowMs >= expected.expiresAtMs ||
          a.mode !== "fixture_only" || (a.decision !== "approve" && a.decision !== "cancel") || a.signerId !== signerId ||
          a.statementDigest !== statement.statementDigest || a.challengeId !== expected.challengeId || a.nonce !== expected.nonce ||
          a.verifierAudience !== verifierAudience || expected.verifierAudience !== verifierAudience ||
          !isDeepStrictEqual(a.actor, expected.actor) || !isDeepStrictEqual(expected.actor, actor) ||
          !isDeepStrictEqual(expected.policy, policy) || expected.consentSequence !== consentSequence ||
          typeof a.fixtureProof !== "string" || !/^[0-9a-f]{64}$(?![\s\S])/.test(a.fixtureProof) ||
          consumedIds.has(a.challengeId) || consumedNonces.has(a.nonce) ||
          !timingSafeEqual(proof(a), Buffer.from(a.fixtureProof, "hex"))) return null;

      // Synchronous, within this instance only. A cancellation closes the
      // fixture challenge but produces no approval observation.
      consumedIds.add(a.challengeId);
      consumedNonces.add(a.nonce);
      return a.decision === "approve" ? Object.freeze({ status: "fixture_approved", challengeId: a.challengeId }) : null;
    },
  };
}
