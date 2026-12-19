// TEST DOUBLE. Not the approval helper and never used outside tests.
//
// It stands in for the Swift helper (native/align-confirm-helper) behind the HelperPort interface. The real helper
// keeps its key in the Secure Enclave and signs only after a person approves a window and confirms with Touch ID or
// their password. That includes the window that creates the key. This double holds a throwaway software P-256 key
// in memory and answers from a script, with no person involved. A decision it signs proves nothing about a person.
//
// What it shares with the real helper is the wire format: the decision payload fields, canonical JSON, an ECDSA
// P-256 signature over SHA-256 in DER, base64 output, and the device id derived from the public key.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "../../../src/supervision/v3/canonical.ts";
import { enroll } from "../../../src/supervision/v3/rules.ts";
import type { Enrollment } from "../../../src/supervision/v3/rules.ts";
import type { V3Db } from "../../../src/supervision/v3/store.ts";
import type { DecisionPayloadV2 } from "../../../src/supervision/v3/helper.ts";
import type { Challenge, DecisionChoice, DecisionPayload, EnrollOutcome, HelperOutcome, HelperPort, V3Config } from "../../../src/supervision/v3/types.ts";

export type ScriptedOutcome = "always" | "once" | "cancel" | "timeout" | "unavailable";
export type ScriptedEnrollment = "approve" | "cancel" | "timeout" | "unavailable";

export interface SoftwareHelper extends HelperPort {
  /** Every decision window shown, in order. One entry is one window. The enrollment window is in `enrollments`. */
  readonly calls: Challenge[];
  /** Every enrollment window shown, in order. */
  readonly enrollments: Challenge[];
  readonly publicKeyX963: string;
  readonly deviceId: string;
  /**
   * Queue the next outcomes. With an empty queue it answers `always` when offered, otherwise `once`. A scripted
   * `always` or `once` is signed even when the challenge did not offer it, so tests can check that it is refused.
   */
  script(...outcomes: ScriptedOutcome[]): void;
  /** Queue the next answers to the enrollment window. With an empty queue it is approved. */
  scriptEnroll(...outcomes: ScriptedEnrollment[]): void;
}

/** Enroll through the real path and fail the test when it does not end in an approval key. */
export async function mustEnroll(db: V3Db, cfg: V3Config, helper: HelperPort): Promise<Enrollment> {
  const made = await enroll(db, cfg, helper);
  if (typeof made === "string") throw new Error(`test setup: enrollment was refused (${made})`);
  return made;
}

export const SOFTWARE_HELPER_VERSION = "software-test-double";

/**
 * `assurance: "software-key"` enrolls the key as a software key (decision payload v2 naming it), the kind the align CLI
 * uses through a terminal prompt. A CLI child process then never sets up or runs the Swift approval window program
 * (confirm.ts skips installHelper for a software key), so a test that runs the CLI cannot start a swift build, codesign
 * or a real approval window (D39). The default stays a touch-id enrollment (payload v1), as the real helper signs.
 */
export function softwareHelper(now: () => number, opts: { readonly assurance?: "software-key" } = {}): SoftwareHelper {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const publicKeyX963 = x963.toString("base64");
  const deviceId = createHash("sha256").update(x963).digest("hex").slice(0, 32);
  const calls: Challenge[] = [];
  const enrollments: Challenge[] = [];
  const queue: ScriptedOutcome[] = [];
  const enrollQueue: ScriptedEnrollment[] = [];
  const statementMatches = (challenge: Challenge): boolean =>
    createHash("sha256").update(challenge.statement, "utf8").digest("hex") === challenge.statementSha256;

  function signDecision(challenge: Challenge, decision: DecisionChoice): HelperOutcome & { status: "decided" } {
    const base: Omit<DecisionPayload, "v"> = {
      kind: challenge.kind, challenge_id: challenge.id, nonce: challenge.nonce,
      statement_sha256: challenge.statementSha256, decision, device_id: deviceId, policy_rev: challenge.policyRev,
      decided_at: now(), helper_version: SOFTWARE_HELPER_VERSION,
    };
    const payload: DecisionPayload | DecisionPayloadV2 = opts.assurance ? { v: 2, ...base, assurance: opts.assurance } : { v: 1, ...base };
    const text = canonicalJson(payload);
    const signature = sign("sha256", Buffer.from(text, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64");
    return { status: "decided", decision: { payload: text, signature } };
  }

  return {
    ...(opts.assurance ? { assurance: opts.assurance } : {}),
    calls,
    enrollments,
    publicKeyX963,
    deviceId,
    script(...outcomes: ScriptedOutcome[]): void { queue.push(...outcomes); },
    scriptEnroll(...outcomes: ScriptedEnrollment[]): void { enrollQueue.push(...outcomes); },
    async enroll(challenge: Challenge): Promise<EnrollOutcome> {
      enrollments.push(challenge);
      const next = enrollQueue.shift() ?? "approve";
      if (next === "cancel") return { status: "cancelled" };
      if (next === "timeout" || next === "unavailable") return { status: next };
      // Like the real helper: only an enroll challenge with the one choice, with a matching statement, in time.
      if (challenge.kind !== "enroll" || challenge.choices.length !== 1 || challenge.choices[0] !== "always" || !statementMatches(challenge)) {
        return { status: "unavailable" };
      }
      if (now() >= challenge.expiresAt) return { status: "timeout" };
      return { status: "enrolled", deviceId, publicKeyX963, decision: signDecision(challenge, "always").decision };
    },
    async decide(challenge: Challenge): Promise<HelperOutcome> {
      calls.push(challenge);
      const next = queue.shift() ?? (challenge.choices.includes("always") ? "always" : "once");
      if (next === "cancel") return { status: "cancelled" };
      if (next === "timeout" || next === "unavailable") return { status: next };
      // Like the real helper, refuse a statement that does not match its hash and a challenge that has run out.
      if (!statementMatches(challenge)) return { status: "unavailable" };
      if (now() >= challenge.expiresAt) return { status: "timeout" };
      return signDecision(challenge, next);
    },
  };
}
