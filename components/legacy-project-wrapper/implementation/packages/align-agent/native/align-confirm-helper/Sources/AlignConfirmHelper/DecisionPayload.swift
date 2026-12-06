import CryptoKit
import Foundation

// The signed decision. Field names match the TypeScript `DecisionPayload` type in src/supervision/v3/types.ts.
// No AppKit and no key handling here.

func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// Reported in every decision and by --enroll. Change it when the window, the payload or the signing changes.
let approvalHelperVersion = "1.1.0"

/// The device id is the first 32 hex characters of SHA-256 over the 65-byte uncompressed P-256 public key.
func deviceID(forPublicKeyX963 publicKey: Data) -> String? {
    guard publicKey.count == 65, publicKey.first == 0x04 else { return nil }
    return String(sha256(publicKey).prefix(32))
}

/// The object a person's decision signs. Every value comes from the validated challenge except the choice,
/// the device id, the time and the helper version.
func decisionPayload(challenge: ApprovalChallenge, choice: ApprovalChoice, deviceID: String, decidedAtMs: Int64,
                     helperVersion: String = approvalHelperVersion) -> JSONValue {
    .object([
        JSONMember(key: "v", value: .int(1)),
        JSONMember(key: "kind", value: .string(challenge.kind.rawValue)),
        JSONMember(key: "challenge_id", value: .string(challenge.id)),
        JSONMember(key: "nonce", value: .string(challenge.nonce)),
        JSONMember(key: "statement_sha256", value: .string(challenge.statementSha256)),
        JSONMember(key: "decision", value: .string(choice.rawValue)),
        JSONMember(key: "device_id", value: .string(deviceID)),
        JSONMember(key: "policy_rev", value: .int(challenge.policyRev)),
        JSONMember(key: "decided_at", value: .int(decidedAtMs)),
        JSONMember(key: "helper_version", value: .string(helperVersion)),
    ])
}

/// The exact text that is signed: canonical JSON of the decision payload. Nil when the choice was not offered.
func signedDecisionText(challenge: ApprovalChallenge, choice: ApprovalChoice, deviceID: String, decidedAtMs: Int64,
                        helperVersion: String = approvalHelperVersion) -> String? {
    guard challenge.choices.contains(choice) else { return nil }
    return try? canonicalJSON(decisionPayload(challenge: challenge, choice: choice, deviceID: deviceID,
        decidedAtMs: decidedAtMs, helperVersion: helperVersion))
}
