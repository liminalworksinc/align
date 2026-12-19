import Foundation

// The challenge the approval window shows, and the checks it must pass before anything is displayed.
// Field names match the TypeScript `Challenge` type in src/supervision/v3/types.ts. No AppKit here.

enum ApprovalKind: String, CaseIterable {
    case enroll
    case repoRule = "repo_rule"
    case personRule = "person_rule"
    case raiseLimit = "raise_limit"
    case scope
    case resume
    /// Mission Control: loosen one Align safety setting (a lock, a boundary, a held send, a Mission Pass).
    case relax
}

enum ApprovalChoice: String, CaseIterable {
    case always
    case once
}

struct ApprovalChallenge {
    let id: String
    let nonce: String
    let kind: ApprovalKind
    let issuedAt: Int64
    let expiresAt: Int64
    let policyRev: Int64
    let statement: String
    let statementSha256: String
    let detail: String?
    /// The offered choices without repeats, `always` first.
    let choices: [ApprovalChoice]
}

/// Why a challenge was refused. The reason is a fixed code and never contains challenge text.
struct ChallengeRejection: Error {
    let reason: String
}

let maxChallengeBytes = 2 * 1024 * 1024
private let challengeFields: Set<String> = [
    "v", "id", "nonce", "kind", "issuedAt", "expiresAt", "policyRev", "statement", "statementSha256", "detail", "choices",
]

/// Characters that could make the visible statement differ from its bytes: control characters other than a line
/// feed, the Unicode line and paragraph separators, and the bidirectional embedding, override and isolate controls.
func isUnsafeStatementScalar(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x0A: return false
    case 0x00...0x1F, 0x7F...0x9F: return true
    case 0x2028, 0x2029: return true
    case 0x202A...0x202E, 0x2066...0x2069: return true
    default: return false
    }
}

/// Characters unsafe in exact content detail: the same bidi and control scalars as a statement, allowing line feed
/// and horizontal tab.
func isUnsafeDetailScalar(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x09, 0x0A: return false
    default: return isUnsafeStatementScalar(scalar)
    }
}

private func isLowerHex(_ text: String, length: Int) -> Bool {
    text.utf8.count == length && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

/// A short identifier: 1 to 128 printable ASCII characters with no spaces.
private func isIdentifier(_ text: String) -> Bool {
    (1...128).contains(text.utf8.count) && text.utf8.allSatisfy { (0x21...0x7E).contains($0) }
}

/// Validate a challenge file. `nowMs` is the current time in epoch milliseconds.
func parseApprovalChallenge(_ data: Data, nowMs: Int64) throws -> ApprovalChallenge {
    guard data.count <= maxChallengeBytes else { throw ChallengeRejection(reason: "too_large") }
    let root: JSONValue
    do { root = try parseStrictJSON(data) } catch { throw ChallengeRejection(reason: "not_json") }
    guard let members = root.objectMembers else { throw ChallengeRejection(reason: "not_an_object") }

    // Field names are ASCII, so a plain dictionary is safe once unknown names are refused.
    var fields: [String: JSONValue] = [:]
    for member in members {
        guard let name = challengeFields.first(where: { sameCodeUnits($0, member.key) }) else {
            throw ChallengeRejection(reason: "unknown_field")
        }
        fields[name] = member.value
    }

    guard fields["v"]?.intValue == 1 else { throw ChallengeRejection(reason: "bad_v") }
    guard let id = fields["id"]?.stringValue, isIdentifier(id) else { throw ChallengeRejection(reason: "bad_id") }
    guard let nonce = fields["nonce"]?.stringValue, isIdentifier(nonce) else { throw ChallengeRejection(reason: "bad_nonce") }
    guard let kindName = fields["kind"]?.stringValue,
          let kind = ApprovalKind.allCases.first(where: { sameCodeUnits($0.rawValue, kindName) }) else {
        throw ChallengeRejection(reason: "bad_kind")
    }
    guard let issuedAt = fields["issuedAt"]?.intValue, issuedAt >= 0 else { throw ChallengeRejection(reason: "bad_issued_at") }
    guard let expiresAt = fields["expiresAt"]?.intValue, expiresAt > issuedAt else {
        throw ChallengeRejection(reason: "bad_expires_at")
    }
    guard let policyRev = fields["policyRev"]?.intValue, policyRev >= 0 else { throw ChallengeRejection(reason: "bad_policy_rev") }
    guard let statement = fields["statement"]?.stringValue, !statement.isEmpty else {
        throw ChallengeRejection(reason: "bad_statement")
    }
    guard let statementSha256 = fields["statementSha256"]?.stringValue, isLowerHex(statementSha256, length: 64) else {
        throw ChallengeRejection(reason: "bad_statement_sha256")
    }
    var detail: String?
    if let value = fields["detail"] {
        guard let text = value.stringValue else { throw ChallengeRejection(reason: "bad_detail") }
        detail = text
    }
    guard let rawChoices = fields["choices"]?.arrayValue, !rawChoices.isEmpty else {
        throw ChallengeRejection(reason: "bad_choices")
    }
    var offered = Set<ApprovalChoice>()
    for raw in rawChoices {
        guard let name = raw.stringValue,
              let choice = ApprovalChoice.allCases.first(where: { sameCodeUnits($0.rawValue, name) }),
              offered.insert(choice).inserted else {
            throw ChallengeRejection(reason: "bad_choices")
        }
    }

    guard sameCodeUnits(sha256(Data(statement.utf8)), statementSha256) else {
        throw ChallengeRejection(reason: "statement_hash_mismatch")
    }
    guard !statement.unicodeScalars.contains(where: isUnsafeStatementScalar) else {
        throw ChallengeRejection(reason: "statement_unsafe_text")
    }
    if let detail = detail, detail.unicodeScalars.contains(where: isUnsafeDetailScalar) {
        throw ChallengeRejection(reason: "detail_unsafe_text")
    }
    guard nowMs < expiresAt else { throw ChallengeRejection(reason: "expired") }

    return ApprovalChallenge(id: id, nonce: nonce, kind: kind, issuedAt: issuedAt, expiresAt: expiresAt,
        policyRev: policyRev, statement: statement, statementSha256: statementSha256, detail: detail,
        choices: ApprovalChoice.allCases.filter { offered.contains($0) })
}
