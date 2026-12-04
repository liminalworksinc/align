import CoreFoundation
import CryptoKit
import Foundation

let fixtureMode = "fixture_only"
let maxFixtureTime: Int64 = 253_402_300_799_999
let maxChallengeLifetime: Int64 = 120_000
let maxSafeInteger: Int64 = 9_007_199_254_740_991
typealias Object = [String: Any]
enum Rejected: Error { case input }

func object(_ value: Any?, _ fields: String) throws -> Object {
    guard let value = value as? Object, Set(value.keys) == Set(fields.split(separator: " ").map(String.init)) else {
        throw Rejected.input
    }
    return value
}

func string(_ value: Any?) throws -> String {
    guard let value = value as? String else { throw Rejected.input }
    return value
}

func label(_ value: Any?) throws -> String {
    let value = try string(value)
    func alphanumeric(_ byte: UInt8) -> Bool {
        (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
    }
    guard let first = value.utf8.first, alphanumeric(first), value.utf8.count <= 160,
          value.utf8.allSatisfy({ alphanumeric($0) || [46, 95, 64, 43, 45].contains($0) }) else { throw Rejected.input }
    return value
}

func nullableLabel(_ value: Any?) throws -> String? {
    if value is NSNull { return nil }
    return try label(value)
}

func integer(_ value: Any?, _ minimum: Int64 = 1, _ maximum: Int64 = maxSafeInteger) throws -> Int64 {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          let value = Int64(number.stringValue), (minimum...maximum).contains(value) else { throw Rejected.input }
    return value
}

func hex(_ value: Any?, _ length: Int) throws -> String {
    let value = try string(value)
    guard value.utf8.count == length,
          value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { throw Rejected.input }
    return value
}

func fromHex(_ value: String) throws -> Data {
    let bytes = Array(value.utf8)
    guard bytes.count.isMultiple(of: 2) else { throw Rejected.input }
    var result = Data()
    for index in stride(from: 0, to: bytes.count, by: 2) {
        guard let byte = UInt8(String(decoding: bytes[index...index + 1], as: UTF8.self), radix: 16) else {
            throw Rejected.input
        }
        result.append(byte)
    }
    return result
}

func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// Private test protocol: only fixed shapes, ASCII keys, strings, null and nonnegative
// safe integers. Canonical round-trip at the boundary rejects duplicate keys, encodings,
// numbers outside the client model, arrays, booleans and ambiguous whitespace.
func canonical(_ value: Any, depth: Int = 0) throws -> String {
    guard depth <= 12 else { throw Rejected.input }
    if let map = value as? Object {
        return try "{" + map.keys.sorted().map { key in
            guard let entry = map[key] else { throw Rejected.input }
            return try canonical(key, depth: depth + 1) + ":" + canonical(entry, depth: depth + 1)
        }.joined(separator: ",") + "}"
    }
    if value is NSNull { return "null" }
    if let value = value as? String {
        let options: JSONSerialization.WritingOptions = [.fragmentsAllowed, .withoutEscapingSlashes]
        return String(decoding: try JSONSerialization.data(withJSONObject: value, options: options), as: UTF8.self)
    }
    return try String(integer(value, 0))
}

struct Actor: Equatable {
    let person: String
    let device: String
    let workspace: String?

    init(_ value: Any?) throws {
        let o = try object(value, "personId deviceId workspaceId")
        person = try label(o["personId"])
        device = try label(o["deviceId"])
        workspace = try nullableLabel(o["workspaceId"])
    }

    var description: String { "\(person) on \(device) (\(workspace ?? "no workspace"))" }
}

func providerDescription(_ value: Any?) throws -> String {
    let o = try object(value, "providerId endpointId accountId retentionRevision")
    return try "Provider \(label(o["providerId"])), endpoint \(label(o["endpointId"])), account \(label(o["accountId"])); retention terms \(label(o["retentionRevision"]))."
}

func iso(_ ms: Int64) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
    return formatter.string(from: Date(timeIntervalSince1970: Double(ms / 1_000))) + String(format: ".%03dZ", Int(ms % 1_000))
}

struct Preview {
    let text: String
    let statementDigest: String
    let previewDigest: String
    let challengeID: String
    let nonce: String
    let issuedAt: Int64
    let expiresAt: Int64

    var output: [String: String] { ["text": text, "statementDigest": statementDigest, "previewDigest": previewDigest] }
}

let displayKeys = ["from", "to", "scope", "limits", "destinationAndRetention", "whatHappensNext"]
let displayHeadings = ["From", "To", "Scope", "Limits", "Destination and retention", "What happens next"]

func prepare(_ data: Any?) throws -> Preview {
    let challenge = try object(data, "mode challengeId nonce verifierAudience actor policy consentSequence issuedAtMs expiresAtMs scope display")
    guard try string(challenge["mode"]) == fixtureMode else { throw Rejected.input }
    let challengeID = try label(challenge["challengeId"])
    let nonce = try label(challenge["nonce"])
    _ = try label(challenge["verifierAudience"])
    let actor = try Actor(challenge["actor"])
    let policy = try object(challenge["policy"], "workspaceId revision policyDigest")
    let consent = try integer(challenge["consentSequence"], 0)
    let revision = try integer(policy["revision"])
    _ = try hex(policy["policyDigest"], 64)
    let issuedAt = try integer(challenge["issuedAtMs"], 1, maxFixtureTime)
    let expiry = try integer(challenge["expiresAtMs"], 1, maxFixtureTime)
    guard try actor.workspace == nullableLabel(policy["workspaceId"]),
          expiry > issuedAt, expiry - issuedAt <= maxChallengeLifetime else { throw Rejected.input }

    let deadline = "Decide before \(iso(expiry))."
    let policyText = "Policy revision \(revision); consent sequence \(consent)."
    let display = try derivedDisplay(challenge["scope"], actor, expiry, deadline, policyText)
    let received = try object(challenge["display"], displayKeys.joined(separator: " "))
    for (key, expected) in zip(displayKeys, display) {
        // Compare exact UTF-8, not Unicode canonical equivalence.
        guard try Array(string(received[key]).utf8) == Array(expected.utf8) else { throw Rejected.input }
    }
    let text = (["Synthetic confirmation rehearsal — nothing runs or is sent."] +
        zip(displayHeadings, display).map { "\($0): \($1)" } +
        ["Cancel leaves authority unchanged."]).joined(separator: "\n")
    let statement = try canonical(["challenge": challenge, "text": text] as Object)
    return Preview(text: text, statementDigest: sha256(Data(("align-confirm-fixture/v1\0" + statement).utf8)),
        previewDigest: sha256(Data(("align-confirm-os-preview-fixture/v1\0" + text).utf8)), challengeID: challengeID,
        nonce: nonce, issuedAt: issuedAt, expiresAt: expiry)
}

private func derivedDisplay(_ raw: Any?, _ actor: Actor, _ expiry: Int64, _ deadline: String, _ policy: String) throws -> [String] {
    let action = try string((raw as? Object)?["action"])
    if action == "resume_held_receipt" {
        let s = try object(raw, "action requestId targetSessionId targetEpochId holdRevision originalExpiresAtMs")
        let original = try integer(s["originalExpiresAtMs"], 1, maxFixtureTime)
        guard actor.workspace != nil, expiry <= original else { throw Rejected.input }
        return try [actor.description,
            "Held receipt target session \(label(s["targetSessionId"])), epoch \(label(s["targetEpochId"])).",
            "Reconfirm held request \(label(s["requestId"])), hold revision \(integer(s["holdRevision"])). \(policy)",
            "Original deadline remains \(iso(original)). \(deadline)",
            "No disclosure in this decision. Delivery destination and retention need separate current checks.",
            "Reconfirmation does not deliver, authorize execution, or release the hold by itself."]
    }

    let lease = action == "review_lease"
    guard lease || action == "review_egress" else { throw Rejected.input }
    let s = try object(raw, lease ? "action binding capability limits proposedProvider" : "action binding leaseId provider inputClassId limits")
    let b = try object(s["binding"], "actor originHarnessId originSessionId originEpochId executorId targetThreadId targetEpochId workstreamId attemptId parentAttemptId repositoryId worktreeId checkoutRevision snapshotId snapshotBytes purposeId")
    let l = try object(s["limits"], "expiresAtMs maxTurns maxInputBytes maxOutputBytes maxRuntimeMs maxResourceUnits")
    let snapshot = try object(b["snapshotBytes"], "sha256 byteLength")
    let scopeExpiry = try integer(l["expiresAtMs"], 1, maxFixtureTime)
    guard try Actor(b["actor"]) == actor, expiry <= scopeExpiry else { throw Rejected.input }
    _ = try hex(snapshot["sha256"], 64)
    let parent = try nullableLabel(b["parentAttemptId"]) ?? "none"
    let from = try "\(actor.description); \(label(b["originHarnessId"])), session \(label(b["originSessionId"])), epoch \(label(b["originEpochId"]))."
    let to = try "Local \(label(b["executorId"])), thread \(label(b["targetThreadId"])), epoch \(label(b["targetEpochId"]))."
    let review = try "Repository \(label(b["repositoryId"])), worktree \(label(b["worktreeId"])), revision \(label(b["checkoutRevision"])); " +
        "snapshot \(label(b["snapshotId"])) (\(integer(snapshot["byteLength"])) bytes); purpose \(label(b["purposeId"])); " +
        "workstream \(label(b["workstreamId"])), attempt \(label(b["attemptId"])) (parent \(parent)). " +
        "Read-only review: no tools, writes, shell, tests, or further delegation. \(policy)"
    let limits = try "Up to \(integer(l["maxTurns"])) requests, \(integer(l["maxInputBytes"])) input bytes, \(integer(l["maxOutputBytes"])) output bytes, " +
        "\(integer(l["maxRuntimeMs"])) ms runtime and \(integer(l["maxResourceUnits"])) local resource units; review expires \(iso(scopeExpiry)). \(deadline)"
    if lease {
        guard try string(s["capability"]) == "read_only_no_tools" else { throw Rejected.input }
        let destination = try s["proposedProvider"] is NSNull ? "Local only; no provider destination or provider retention applies." :
            "Proposed separately: \(providerDescription(s["proposedProvider"])) This decision does not permit sending there."
        return [from, to, review, limits, destination,
            "This models local review only. Provider egress and any cloud result return need separate authority."]
    }
    let egress = try "\(review) Separate egress decision for lease \(label(s["leaseId"])), input class \(label(s["inputClassId"]))."
    return try [from, to, egress, limits, providerDescription(s["provider"]),
        "Each outbound request still needs a fresh exact-byte grant from an independent issuer. Cloud result return is separate."]
}

/// Format/signature conformance only. A supplied public key proves no identity;
/// the native executable cannot independently resolve state or consume nonces.
func checkReceipt(_ raw: Any) throws -> Bool {
    let envelope = try object(raw, "challenge receipt publicKeyHex")
    let challenge = try prepare(envelope["challenge"])
    let r = try object(envelope["receipt"], "mode challengeId nonce statementDigest previewDigest decision decidedAtMs signatureHex")
    let key = try Curve25519.Signing.PublicKey(rawRepresentation: fromHex(hex(envelope["publicKeyHex"], 64)))
    let decision = try string(r["decision"])
    let decidedAt = try integer(r["decidedAtMs"], 1, maxFixtureTime)
    guard try string(r["mode"]) == fixtureMode, try label(r["challengeId"]) == challenge.challengeID,
          try label(r["nonce"]) == challenge.nonce, try hex(r["statementDigest"], 64) == challenge.statementDigest,
          try hex(r["previewDigest"], 64) == challenge.previewDigest,
          decision == "approve" || decision == "cancel", decidedAt >= challenge.issuedAt, decidedAt < challenge.expiresAt else { return false }
    let message = ["align-confirm-os-receipt-fixture/v1", fixtureMode, challenge.challengeID, challenge.nonce,
        challenge.statementDigest, challenge.previewDigest, decision, String(decidedAt)].joined(separator: "\0")
    return try key.isValidSignature(fromHex(hex(r["signatureHex"], 128)), for: Data(message.utf8))
}
