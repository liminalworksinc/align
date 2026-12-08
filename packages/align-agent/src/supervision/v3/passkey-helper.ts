// Cross-OS WebAuthn UV browser passkey confirmation adapter.
// Reuses WebAuthn assertion semantics (UP+UV flags 0x05, rpIdHash, clientDataJSON type/challenge/origin, and
// cryptographic verification over authenticatorData || sha256(clientDataJSON)) using Node built-in crypto only.
//
// Strict non-conflation invariant: passkey approvals always sign v: 2 payloads with assurance: "passkey" and
// never claim "touch-id". Source code in challenge.detail is never transmitted to a remote browser ceremony.
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import type {
  Challenge, DecisionChoice, EnrollOutcome, HelperOutcome, HelperPort, SignedDecision, WindowTiming,
} from "./types.ts";

export const PASSKEY_HELPER_VERSION = "passkey-webauthn-1.0.0";

const ED25519_PREFIX = "ed25519:";
const ED25519_PUBLIC_KEY_CHARS = 52;
const ED25519_KEY_ID_DOMAIN = Buffer.from("align-ed25519-v1\0", "utf8");
const WEBAUTHN_FLAG_UP = 0x01;
const WEBAUTHN_FLAG_UV = 0x04;
const WEBAUTHN_FLAGS_UP_UV = WEBAUTHN_FLAG_UP | WEBAUTHN_FLAG_UV;
const UNSAFE_IN_STATEMENT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const DECISION_CHOICES: readonly DecisionChoice[] = ["always", "once"];

export interface WebAuthnAssertion {
  /** Base64url or standard base64 encoded authenticatorData (>= 37 bytes). */
  readonly authenticatorData: string;
  /** Base64url or standard base64 encoded UTF-8 clientDataJSON. */
  readonly clientDataJSON: string;
  /** Base64url or standard base64 encoded signature over authenticatorData || sha256(clientDataJSON). */
  readonly signature: string;
}

export interface PasskeyDecisionPayload {
  readonly v: 2;
  readonly assurance: "passkey";
  readonly kind: Challenge["kind"];
  readonly challenge_id: string;
  readonly nonce: string;
  readonly statement_sha256: string;
  readonly decision: DecisionChoice;
  readonly device_id: string;
  readonly policy_rev: number;
  readonly decided_at: number;
  readonly helper_version: string;
}

/** Metadata sent to a browser passkey ceremony. Notice `detail` (source code) is intentionally excluded. */
export interface PasskeyPromptMetadata {
  readonly id: string;
  readonly kind: Challenge["kind"];
  readonly statement: string;
  readonly statementSha256: string;
  readonly choices: readonly DecisionChoice[];
  readonly expiresAt: number;
}

export type PasskeyEnrollCeremonyResult =
  | {
    readonly status: "enrolled";
    readonly publicKey: string;
    readonly deviceId: string;
    readonly decision: SignedDecision;
    readonly assertion: WebAuthnAssertion;
    readonly window?: WindowTiming;
  }
  | { readonly status: "cancelled" | "timeout" | "unavailable"; readonly window?: WindowTiming };

export type PasskeyDecideCeremonyResult =
  | {
    readonly status: "decided";
    readonly choice: DecisionChoice;
    readonly decision: SignedDecision;
    readonly assertion: WebAuthnAssertion;
    readonly window?: WindowTiming;
  }
  | { readonly status: "cancelled" | "timeout" | "unavailable"; readonly window?: WindowTiming };

export interface PasskeyCeremonyPort {
  enroll(input: {
    readonly prompt: PasskeyPromptMetadata;
    readonly buildPayload: (deviceId: string, decidedAt: number) => {
      readonly payload: PasskeyDecisionPayload;
      readonly canonical: string;
      readonly challengeHash: Buffer;
    };
  }): Promise<PasskeyEnrollCeremonyResult>;

  decide(input: {
    readonly prompt: PasskeyPromptMetadata;
    readonly deviceId: string;
    readonly buildPayload: (choice: DecisionChoice, decidedAt: number) => {
      readonly payload: PasskeyDecisionPayload;
      readonly canonical: string;
      readonly challengeHash: Buffer;
    };
  }): Promise<PasskeyDecideCeremonyResult>;
}

export interface PasskeyHelperOptions {
  /** WebAuthn Relying Party ID (for example "app.align.dev" or "localhost"). */
  readonly rpId: string;
  /** Optional expected browser origin (for example "https://app.align.dev"). */
  readonly expectedOrigin?: string;
  /** Registered credential public key (88-char P-256 X9.63 or 52-char ed25519:<b64>) for decide(). */
  readonly credentialPublicKey?: () => string | null;
  /** Browser / server ceremony transport adapter. */
  readonly ceremony: PasskeyCeremonyPort;
  /** Clock function (defaults to Date.now). */
  readonly now?: () => number;
}

// ---- Key decoding & WebAuthn UV assertion verification ---------------------------------------------------------

function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function strictBase64(text: unknown, maxChars: number): Buffer | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxChars) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** Decode either base64url or standard base64 strictly (no whitespace or stray characters). */
function decodeWebAuthnBytes(encoded: unknown, maxChars: number): Buffer | null {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > maxChars) return null;
  if (/^[A-Za-z0-9_-]+$/.test(encoded)) {
    const bytes = Buffer.from(encoded, "base64url");
    return bytes.toString("base64url") === encoded ? bytes : null;
  }
  return strictBase64(encoded, maxChars);
}

type ParsedPasskey =
  | { readonly alg: "ecdsa-p256"; readonly key: KeyObject; readonly deviceId: string }
  | { readonly alg: "ed25519"; readonly key: KeyObject; readonly deviceId: string };

function parsePasskeyPublicKey(publicKey: unknown): ParsedPasskey | null {
  if (typeof publicKey !== "string") return null;
  if (publicKey.startsWith(ED25519_PREFIX) && publicKey.length === ED25519_PUBLIC_KEY_CHARS) {
    const raw = strictBase64(publicKey.slice(ED25519_PREFIX.length), 44);
    if (!raw || raw.length !== 32) return null;
    try {
      const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") } });
      const deviceId = sha256(Buffer.concat([ED25519_KEY_ID_DOMAIN, raw])).toString("hex").slice(0, 32);
      return { alg: "ed25519", key, deviceId };
    } catch {
      return null;
    }
  }
  const x963 = strictBase64(publicKey, 88);
  if (x963 && x963.length === 65 && x963[0] === 0x04) {
    try {
      const key = createPublicKey({
        format: "jwk",
        key: { kty: "EC", crv: "P-256", x: x963.subarray(1, 33).toString("base64url"), y: x963.subarray(33, 65).toString("base64url") },
      });
      const deviceId = sha256(x963).toString("hex").slice(0, 32);
      return { alg: "ecdsa-p256", key, deviceId };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Verify a WebAuthn assertion with User Verification required:
 * 1. authenticatorData >= 37 bytes, rpIdHash matches sha256(rpId), and UP+UV flags (0x05) are BOTH set.
 * 2. clientDataJSON parses as JSON with type === "webauthn.get", challenge === base64url(expectedChallengeHash),
 *    and matching origin when expectedOrigin is provided.
 * 3. Cryptographic signature over authenticatorData || sha256(clientDataJSON) verifies under credentialPublicKey.
 */
export function verifyWebAuthnAssertion(input: {
  readonly credentialPublicKey: string;
  readonly rpId: string;
  readonly expectedChallengeHash: Buffer;
  readonly expectedOrigin?: string;
  readonly assertion: WebAuthnAssertion;
}): boolean {
  try {
    if (typeof input.rpId !== "string" || input.rpId.length === 0) return false;
    if (!Buffer.isBuffer(input.expectedChallengeHash) || input.expectedChallengeHash.length !== 32) return false;
    const parsedKey = parsePasskeyPublicKey(input.credentialPublicKey);
    if (!parsedKey) return false;

    const authData = decodeWebAuthnBytes(input.assertion?.authenticatorData, 4096);
    const clientDataBytes = decodeWebAuthnBytes(input.assertion?.clientDataJSON, 8192);
    const signature = decodeWebAuthnBytes(input.assertion?.signature, 512);
    if (!authData || authData.length < 37 || !clientDataBytes || !signature) return false;

    // 1. Check rpIdHash and UP + UV flags (0x05).
    const expectedRpIdHash = sha256(Buffer.from(input.rpId, "utf8"));
    if (!timingSafeEqual(authData.subarray(0, 32), expectedRpIdHash)) return false;
    const flags = authData[32];
    if ((flags & WEBAUTHN_FLAGS_UP_UV) !== WEBAUTHN_FLAGS_UP_UV) return false;

    // 2. Check clientDataJSON type, challenge, and optional origin.
    const clientData = JSON.parse(clientDataBytes.toString("utf8")) as unknown;
    if (typeof clientData !== "object" || clientData === null || Array.isArray(clientData)) return false;
    const cd = clientData as Record<string, unknown>;
    if (cd.type !== "webauthn.get") return false;
    if (cd.challenge !== input.expectedChallengeHash.toString("base64url")) return false;
    if (input.expectedOrigin !== undefined && cd.origin !== input.expectedOrigin) return false;

    // 3. Verify signature over authenticatorData || sha256(clientDataJSON).
    const signedData = Buffer.concat([authData, sha256(clientDataBytes)]);
    if (parsedKey.alg === "ecdsa-p256") {
      return verify("sha256", signedData, { key: parsedKey.key, dsaEncoding: "der" }, signature);
    }
    return signature.length === 64 && verify(null, signedData, parsedKey.key, signature);
  } catch {
    return false;
  }
}

function challengeValid(challenge: Challenge): boolean {
  return typeof challenge === "object" && challenge !== null && challenge.v === 1 &&
    typeof challenge.id === "string" && challenge.id.length > 0 &&
    typeof challenge.nonce === "string" && challenge.nonce.length > 0 &&
    Number.isSafeInteger(challenge.issuedAt) && Number.isSafeInteger(challenge.expiresAt) &&
    Number.isSafeInteger(challenge.policyRev) && challenge.policyRev >= 0 &&
    typeof challenge.statement === "string" && challenge.statement.length > 0 &&
    challenge.statement.isWellFormed() && !UNSAFE_IN_STATEMENT.test(challenge.statement) &&
    sha256Hex(challenge.statement) === challenge.statementSha256 &&
    Array.isArray(challenge.choices) && challenge.choices.length > 0 &&
    challenge.choices.every(c => DECISION_CHOICES.includes(c));
}

function promptMetadataFor(challenge: Challenge): PasskeyPromptMetadata {
  return Object.freeze({
    id: challenge.id,
    kind: challenge.kind,
    statement: challenge.statement,
    statementSha256: challenge.statementSha256,
    choices: Object.freeze([...challenge.choices]),
    expiresAt: challenge.expiresAt,
  });
}

function buildPasskeyPayload(
  challenge: Challenge,
  deviceId: string,
  decision: DecisionChoice,
  decidedAt: number,
): { readonly payload: PasskeyDecisionPayload; readonly canonical: string; readonly challengeHash: Buffer } {
  const payload: PasskeyDecisionPayload = Object.freeze({
    v: 2,
    assurance: "passkey",
    kind: challenge.kind,
    challenge_id: challenge.id,
    nonce: challenge.nonce,
    statement_sha256: challenge.statementSha256,
    decision,
    device_id: deviceId,
    policy_rev: challenge.policyRev,
    decided_at: decidedAt,
    helper_version: PASSKEY_HELPER_VERSION,
  });
  const canonical = canonicalJson(payload);
  return { payload, canonical, challengeHash: sha256(Buffer.from(canonical, "utf8")) };
}

function verifyDecisionMatchesPasskey(
  parsedKey: ParsedPasskey,
  decision: SignedDecision,
  expectedChoice: DecisionChoice,
  challenge: Challenge,
): { readonly canonical: string; readonly challengeHash: Buffer } | null {
  try {
    if (typeof decision?.payload !== "string" || typeof decision?.signature !== "string") return null;
    const parsed = JSON.parse(decision.payload) as Record<string, unknown>;
    if (parsed.v !== 2 || parsed.assurance !== "passkey") return null;
    if (parsed.kind !== challenge.kind || parsed.challenge_id !== challenge.id || parsed.nonce !== challenge.nonce ||
        parsed.statement_sha256 !== challenge.statementSha256 || parsed.decision !== expectedChoice ||
        parsed.device_id !== parsedKey.deviceId || parsed.policy_rev !== challenge.policyRev) {
      return null;
    }
    if (canonicalJson(parsed) !== decision.payload) return null;
    const sigBytes = strictBase64(decision.signature, 256);
    if (!sigBytes) return null;
    const ok = parsedKey.alg === "ecdsa-p256"
      ? verify("sha256", Buffer.from(decision.payload, "utf8"), { key: parsedKey.key, dsaEncoding: "der" }, sigBytes)
      : sigBytes.length === 64 && verify(null, Buffer.from(decision.payload, "utf8"), parsedKey.key, sigBytes);
    if (!ok) return null;
    return { canonical: decision.payload, challengeHash: sha256(Buffer.from(decision.payload, "utf8")) };
  } catch {
    return null;
  }
}

/**
 * WebAuthn UV browser passkey HelperPort.
 * Verifies full WebAuthn UP+UV assertions on every enroll and decide call and guarantees assurance === "passkey".
 */
export function passkeyHelper(options: PasskeyHelperOptions): HelperPort {
  const now = options.now ?? Date.now;
  let enrolledPublicKey: string | null = null;

  function activePublicKey(): string | null {
    return options.credentialPublicKey?.() ?? enrolledPublicKey;
  }

  return Object.freeze({
    async enroll(challenge: Challenge): Promise<EnrollOutcome> {
      if (!challengeValid(challenge) || challenge.kind !== "enroll" || challenge.choices.length !== 1 || challenge.choices[0] !== "always") {
        return { status: "unavailable" };
      }
      if (challenge.expiresAt - now() <= 0) return { status: "timeout" };
      try {
        const result = await options.ceremony.enroll({
          prompt: promptMetadataFor(challenge),
          buildPayload: (deviceId, decidedAt) => buildPasskeyPayload(challenge, deviceId, "always", decidedAt),
        });
        if (result.status !== "enrolled") {
          return { status: result.status, ...(result.window ? { window: result.window } : {}) };
        }
        if (challenge.expiresAt - now() <= 0) {
          return { status: "timeout", ...(result.window ? { window: result.window } : {}) };
        }
        const parsedKey = parsePasskeyPublicKey(result.publicKey);
        if (!parsedKey || parsedKey.deviceId !== result.deviceId) return { status: "unavailable" };
        const verifiedDecision = verifyDecisionMatchesPasskey(parsedKey, result.decision, "always", challenge);
        if (!verifiedDecision) return { status: "unavailable" };
        const uvOk = verifyWebAuthnAssertion({
          credentialPublicKey: result.publicKey,
          rpId: options.rpId,
          expectedChallengeHash: verifiedDecision.challengeHash,
          expectedOrigin: options.expectedOrigin,
          assertion: result.assertion,
        });
        if (!uvOk) return { status: "unavailable" };
        enrolledPublicKey = result.publicKey;
        return {
          status: "enrolled",
          deviceId: parsedKey.deviceId,
          publicKeyX963: result.publicKey,
          decision: result.decision,
          ...(result.window ? { window: result.window } : {}),
        };
      } catch {
        return { status: "unavailable" };
      }
    },

    async decide(challenge: Challenge): Promise<HelperOutcome> {
      if (!challengeValid(challenge)) return { status: "unavailable" };
      if (challenge.expiresAt - now() <= 0) return { status: "timeout" };
      const pubKey = activePublicKey();
      const parsedKey = parsePasskeyPublicKey(pubKey);
      if (!pubKey || !parsedKey) return { status: "unavailable" };
      try {
        const result = await options.ceremony.decide({
          prompt: promptMetadataFor(challenge),
          deviceId: parsedKey.deviceId,
          buildPayload: (choice, decidedAt) => buildPasskeyPayload(challenge, parsedKey.deviceId, choice, decidedAt),
        });
        if (result.status !== "decided") {
          return { status: result.status, ...(result.window ? { window: result.window } : {}) };
        }
        if (challenge.expiresAt - now() <= 0) {
          return { status: "timeout", ...(result.window ? { window: result.window } : {}) };
        }
        if (!challenge.choices.includes(result.choice)) return { status: "unavailable" };
        const verifiedDecision = verifyDecisionMatchesPasskey(parsedKey, result.decision, result.choice, challenge);
        if (!verifiedDecision) return { status: "unavailable" };
        const uvOk = verifyWebAuthnAssertion({
          credentialPublicKey: pubKey,
          rpId: options.rpId,
          expectedChallengeHash: verifiedDecision.challengeHash,
          expectedOrigin: options.expectedOrigin,
          assertion: result.assertion,
        });
        if (!uvOk) return { status: "unavailable" };
        return {
          status: "decided",
          decision: result.decision,
          ...(result.window ? { window: result.window } : {}),
        };
      } catch {
        return { status: "unavailable" };
      }
    },
  });
}
