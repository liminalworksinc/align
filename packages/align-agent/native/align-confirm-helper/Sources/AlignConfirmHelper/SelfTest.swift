import CryptoKit
import Foundation

// --self-test: checks of the pure logic. It opens no window, reads no key file and never touches the Secure
// Enclave. The two signature checks use a throwaway software key and a fixed public test vector.

private struct SelfTestRun {
    var passed = 0
    var failed = 0

    mutating func check(_ name: String, _ body: () throws -> Bool) {
        let ok = (try? body()) ?? false
        if ok { passed += 1 } else { failed += 1 }
        print("\(ok ? "ok  " : "FAIL") \(name)")
    }
}

private let testIssuedAt: Int64 = 1_796_400_000_000
private let testExpiresAt: Int64 = 1_796_400_120_000
private let testNow: Int64 = 1_796_400_001_000
private let testStatement = "Repository: example (/Users/me/example)\nCodex may review and edit this repository."

// Decision signed by Node (crypto.sign "sha256", DER) with a throwaway software key. Public test data only.
private let nodePublicKey = "BELPkYhotF+mfa0jfHJIHMbc3hYUIg7oHP8fR+5y6O6tlvd/BqgCo2gTCKUbIBntyvr9qOGQVuKgi5YmrQwHurM="
private let nodeDeviceID = "bc709273cefbcbf998cfc705c6079310"
private let nodeStatementHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
private let nodePayload = "{\"challenge_id\":\"ch_000102030405060708090a0b0c0d0e0f\",\"decided_at\":1796400000000," +
    "\"decision\":\"always\",\"device_id\":\"bc709273cefbcbf998cfc705c6079310\",\"helper_version\":\"1.0.0\"," +
    "\"kind\":\"repo_rule\",\"nonce\":\"f0e0d0c0b0a090807060504030201000\",\"policy_rev\":7," +
    "\"statement_sha256\":\"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\",\"v\":1}"
private let nodeSignature = "MEUCIE8+hmeQseDxQkP+DnDs1iHHlUl5LTIlpflQZLX+9vyuAiEAraA+d23WReGl2ErF2zvzCfjZ3X9qql4ymmf2FPCT7kc="

// The P-256 base point in uncompressed form. A fixed public value, not a key anyone uses.
private let basePointHex = "046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296" +
    "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"

private enum HexError: Error { case invalid }

private func fromHex(_ value: String) throws -> Data {
    let bytes = Array(value.utf8)
    guard bytes.count.isMultiple(of: 2) else { throw HexError.invalid }
    var result = Data()
    for index in stride(from: 0, to: bytes.count, by: 2) {
        guard let byte = UInt8(String(decoding: bytes[index...index + 1], as: UTF8.self), radix: 16) else {
            throw HexError.invalid
        }
        result.append(byte)
    }
    return result
}

private func sampleFields(statement: String = testStatement) -> [JSONMember] {
    [
        JSONMember(key: "v", value: .int(1)),
        JSONMember(key: "id", value: .string("ch_000102030405060708090a0b0c0d0e0f")),
        JSONMember(key: "nonce", value: .string("f0e0d0c0b0a090807060504030201000")),
        JSONMember(key: "kind", value: .string("repo_rule")),
        JSONMember(key: "issuedAt", value: .int(testIssuedAt)),
        JSONMember(key: "expiresAt", value: .int(testExpiresAt)),
        JSONMember(key: "policyRev", value: .int(7)),
        JSONMember(key: "statement", value: .string(statement)),
        JSONMember(key: "statementSha256", value: .string(sha256(Data(statement.utf8)))),
        JSONMember(key: "choices", value: .array([.string("always"), .string("once")])),
    ]
}

/// The sample challenge with some fields replaced, removed (nil) or added.
private func sampleChallengeData(_ changes: [String: JSONValue?] = [:], statement: String = testStatement) throws -> Data {
    var members = sampleFields(statement: statement).filter { changes[$0.key] == nil }
    for (key, value) in changes {
        if let value = value { members.append(JSONMember(key: key, value: value)) }
    }
    return Data(try canonicalJSON(.object(members)).utf8)
}

private func rejection(_ data: Data, now: Int64 = testNow) -> String? {
    do {
        _ = try parseApprovalChallenge(data, nowMs: now)
        return nil
    } catch let refused as ChallengeRejection {
        return refused.reason
    } catch {
        return "unexpected_error"
    }
}

private func strictFails(_ text: String) -> Bool {
    (try? parseStrictJSON(Data(text.utf8))) == nil
}

private func checkCanonical(_ run: inout SelfTestRun, vectorsPath: String?) {
    var vectors: [JSONValue] = []
    run.check("canonical: vector file loads (--vectors <file>)") {
        guard let path = vectorsPath, let data = FileManager.default.contents(atPath: path),
              let list = try parseStrictJSON(data).arrayValue, !list.isEmpty else { return false }
        vectors = list
        return true
    }
    for (index, vector) in vectors.enumerated() {
        run.check("canonical: vector \(index + 1) of \(vectors.count)") {
            guard let members = vector.objectMembers, members.count == 2,
                  let value = members.first(where: { $0.key == "value" })?.value,
                  let expected = members.first(where: { $0.key == "canonical" })?.value.stringValue else { return false }
            let written = try canonicalJSON(value)
            // The canonical text must also read back to the same canonical text.
            let again = try canonicalJSON(try parseStrictJSON(Data(written.utf8)))
            return sameCodeUnits(written, expected) && sameCodeUnits(again, expected)
        }
    }
    run.check("canonical: keys that differ only by Unicode normalization stay separate") {
        let value = try parseStrictJSON(Data("{\"\\u00e9\":1,\"e\\u0301\":2}".utf8))
        let written = try canonicalJSON(value)
        return value.objectMembers?.count == 2 && sameCodeUnits(written, "{\"e\u{301}\":2,\"\u{e9}\":1}")
    }
    run.check("canonical: whitespace is dropped and negative zero is written as 0") {
        try canonicalJSON(try parseStrictJSON(Data(" { \"b\" : [ 1 , -0 ] ,\n\t\"a\" : null } ".utf8))) == "{\"a\":null,\"b\":[1,0]}"
    }
    let refused: [(String, String)] = [
        ("a fraction", "1.0"), ("an exponent", "1e3"), ("an integer above the safe range", "9007199254740992"),
        ("an integer below the safe range", "-9007199254740992"), ("a leading zero", "01"), ("a bare minus", "-"),
        ("a plus sign", "+1"), ("a repeated key", "{\"a\":1,\"a\":2}"), ("a lone high surrogate", "\"\\ud800\""),
        ("a lone low surrogate", "\"\\udc00\""), ("a trailing comma in an array", "[1,]"),
        ("a trailing comma in an object", "{\"a\":1,}"), ("trailing data", "[1] x"), ("empty input", ""),
        ("a raw control character in a string", "\"a\tb\""), ("single quotes", "'a'"), ("NaN", "NaN"),
        ("a cut-off literal", "tru"), ("an unknown escape", "\"\\x41\""), ("an unterminated string", "\"abc"),
        ("nesting deeper than the limit", String(repeating: "[", count: 70) + String(repeating: "]", count: 70)),
    ]
    for (name, text) in refused {
        run.check("canonical: refuses \(name)") { strictFails(text) }
    }
    run.check("canonical: refuses invalid UTF-8") { (try? parseStrictJSON(Data([0x22, 0xFF, 0x22]))) == nil }
    run.check("canonical: refuses a byte order mark") { (try? parseStrictJSON(Data([0xEF, 0xBB, 0xBF, 0x31]))) == nil }
    run.check("canonical: will not write an integer outside the safe range") {
        (try? canonicalJSON(.int(jsonMaxSafeInteger + 1))) == nil && (try? canonicalJSON(.int(-jsonMaxSafeInteger - 1))) == nil
    }
    run.check("canonical: will not write an object with a repeated key") {
        (try? canonicalJSON(.object([JSONMember(key: "a", value: .null), JSONMember(key: "a", value: .null)]))) == nil
    }
    run.check("result line: members keep their order and strings are escaped") {
        resultLine([("status", .string("decided")), ("payload", .string("{\"a\":1}"))]) ==
            "{\"status\":\"decided\",\"payload\":\"{\\\"a\\\":1}\"}"
    }
    run.check("result line: says when the window was shown and when this program became active") {
        resultLine([("status", .string("cancelled"))] +
            timingMembers(WindowTiming(shownAtMs: 1_764_000_000_123, activeAtMs: 1_764_000_000_150))) ==
            "{\"status\":\"cancelled\",\"shown_at\":1764000000123,\"active_at\":1764000000150}"
    }
    run.check("result line: a window that was shown without this program becoming active says only when it was shown") {
        resultLine([("status", .string("timeout"))] + timingMembers(WindowTiming(shownAtMs: 1_764_000_000_123, activeAtMs: nil))) ==
            "{\"status\":\"timeout\",\"shown_at\":1764000000123}"
    }
    run.check("result line: nothing is said about a window that was never shown") {
        timingMembers(WindowTiming()).isEmpty && timingMembers(WindowTiming(shownAtMs: nil, activeAtMs: 5)).isEmpty
    }
}

private func checkChallenge(_ run: inout SelfTestRun) {
    run.check("challenge: accepts a valid challenge") {
        let challenge = try parseApprovalChallenge(try sampleChallengeData(), nowMs: testNow)
        return challenge.id == "ch_000102030405060708090a0b0c0d0e0f" && challenge.nonce == "f0e0d0c0b0a090807060504030201000" &&
            challenge.kind == .repoRule && challenge.issuedAt == testIssuedAt && challenge.expiresAt == testExpiresAt &&
            challenge.policyRev == 7 && sameCodeUnits(challenge.statement, testStatement) && challenge.detail == nil &&
            challenge.choices == [.always, .once]
    }
    for kind in ApprovalKind.allCases {
        run.check("challenge: accepts kind \(kind.rawValue)") {
            try parseApprovalChallenge(try sampleChallengeData(["kind": .string(kind.rawValue)]), nowMs: testNow).kind == kind
        }
    }
    run.check("challenge: accepts detail, including tabs and long lines") {
        let detail = "diff --git a/x b/x\n\t+ added\n" + String(repeating: "x", count: 5_000)
        let challenge = try parseApprovalChallenge(try sampleChallengeData(["detail": .string(detail)]), nowMs: testNow)
        return challenge.detail.map { sameCodeUnits($0, detail) } ?? false
    }
    let unsafeDetail: [(String, String)] = [
        ("a right-to-left override", "diff \u{202E}txt.file"), ("a carriage return", "line one\r\nline two"),
        ("a NUL", "a\u{0}b"), ("a line separator", "a\u{2028}b"), ("an isolate control", "a\u{2066}b"),
        ("a C1 control", "a\u{85}b"),
    ]
    for (name, text) in unsafeDetail {
        run.check("challenge: refuses detail with \(name)") {
            rejection(try sampleChallengeData(["detail": .string(text)])) == "detail_unsafe_text"
        }
    }
    run.check("challenge: offered choices are kept without regard to their order") {
        let onlyOnce = try parseApprovalChallenge(try sampleChallengeData(["choices": .array([.string("once")])]), nowMs: testNow)
        let onlyAlways = try parseApprovalChallenge(try sampleChallengeData(["choices": .array([.string("always")])]), nowMs: testNow)
        let swapped = try parseApprovalChallenge(
            try sampleChallengeData(["choices": .array([.string("once"), .string("always")])]), nowMs: testNow)
        return onlyOnce.choices == [.once] && onlyAlways.choices == [.always] && swapped.choices == [.always, .once]
    }
    run.check("challenge: accepts the last millisecond before expiry") {
        rejection(try sampleChallengeData(), now: testExpiresAt - 1) == nil
    }
    run.check("challenge: a statement in a right-to-left script is accepted") {
        rejection(try sampleChallengeData(statement: "Repository: \u{5e9}\u{5dc}\u{5d5}\u{5dd} \u{645}\u{631}\u{62d}\u{628}\u{627}")) == nil
    }

    let required: [(String, String)] = [
        ("v", "bad_v"), ("id", "bad_id"), ("nonce", "bad_nonce"), ("kind", "bad_kind"), ("issuedAt", "bad_issued_at"),
        ("expiresAt", "bad_expires_at"), ("policyRev", "bad_policy_rev"), ("statement", "bad_statement"),
        ("statementSha256", "bad_statement_sha256"), ("choices", "bad_choices"),
    ]
    for (field, reason) in required {
        run.check("challenge: refuses a missing \(field)") { rejection(try sampleChallengeData([field: nil])) == reason }
    }
    let mistyped: [(String, String, JSONValue, String)] = [
        ("v as a string", "v", .string("1"), "bad_v"), ("v other than 1", "v", .int(2), "bad_v"),
        ("id as a number", "id", .int(5), "bad_id"), ("an empty id", "id", .string(""), "bad_id"),
        ("an id with a space", "id", .string("ch 1"), "bad_id"), ("nonce as null", "nonce", .null, "bad_nonce"),
        ("an unknown kind", "kind", .string("other"), "bad_kind"), ("kind in another case", "kind", .string("Repo_Rule"), "bad_kind"),
        ("issuedAt as a string", "issuedAt", .string("1796400000000"), "bad_issued_at"),
        ("a negative issuedAt", "issuedAt", .int(-1), "bad_issued_at"),
        ("expiresAt equal to issuedAt", "expiresAt", .int(testIssuedAt), "bad_expires_at"),
        ("expiresAt as a boolean", "expiresAt", .bool(true), "bad_expires_at"),
        ("a negative policyRev", "policyRev", .int(-1), "bad_policy_rev"),
        ("policyRev as a string", "policyRev", .string("7"), "bad_policy_rev"),
        ("statement as a number", "statement", .int(1), "bad_statement"),
        ("an empty statement", "statement", .string(""), "bad_statement"),
        ("an upper-case hash", "statementSha256", .string(String(repeating: "A", count: 64)), "bad_statement_sha256"),
        ("a short hash", "statementSha256", .string("abc123"), "bad_statement_sha256"),
        ("detail as a number", "detail", .int(1), "bad_detail"), ("detail as null", "detail", .null, "bad_detail"),
        ("no choices", "choices", .array([]), "bad_choices"), ("an unknown choice", "choices", .array([.string("maybe")]), "bad_choices"),
        ("a repeated choice", "choices", .array([.string("once"), .string("once")]), "bad_choices"),
        ("choices as a string", "choices", .string("always"), "bad_choices"),
        ("an unknown field", "extra", .int(1), "unknown_field"),
    ]
    for (name, field, value, reason) in mistyped {
        run.check("challenge: refuses \(name)") { rejection(try sampleChallengeData([field: value])) == reason }
    }
    run.check("challenge: refuses a statement that does not match its hash") {
        rejection(try sampleChallengeData(["statementSha256": .string(sha256(Data("something else".utf8)))])) == "statement_hash_mismatch"
    }
    run.check("challenge: refuses a statement edited after hashing") {
        rejection(try sampleChallengeData(["statement": .string(testStatement + " And everything else.")])) == "statement_hash_mismatch"
    }
    let unsafe: [(String, String)] = [
        ("a right-to-left override", "Send to \u{202E}elif.txt"), ("a carriage return", "line one\r\nline two"),
        ("a tab", "a\tb"), ("a NUL", "a\u{0}b"), ("a line separator", "a\u{2028}b"), ("an isolate control", "a\u{2066}b"),
        ("a C1 control", "a\u{85}b"),
    ]
    for (name, text) in unsafe {
        run.check("challenge: refuses a statement with \(name)") {
            rejection(try sampleChallengeData(statement: text)) == "statement_unsafe_text"
        }
    }
    run.check("challenge: refuses at the moment of expiry") { rejection(try sampleChallengeData(), now: testExpiresAt) == "expired" }
    run.check("challenge: refuses after expiry") { rejection(try sampleChallengeData(), now: testExpiresAt + 1) == "expired" }
    run.check("challenge: refuses a file larger than 2 MB") {
        rejection(Data(repeating: 0x20, count: maxChallengeBytes + 1)) == "too_large"
    }
    run.check("challenge: refuses text that is not JSON") { rejection(Data("status: ok".utf8)) == "not_json" }
    run.check("challenge: refuses JSON that is not an object") { rejection(Data("[1,2,3]".utf8)) == "not_an_object" }
    run.check("challenge: refuses a repeated field") {
        let text = String(decoding: try sampleChallengeData(), as: UTF8.self)
        return rejection(Data(("{\"v\":1," + text.dropFirst()).utf8)) == "not_json"
    }
}

private func checkPayload(_ run: inout SelfTestRun) {
    func challenge(_ choices: [String] = ["always", "once"]) throws -> ApprovalChallenge {
        try parseApprovalChallenge(try sampleChallengeData(["choices": .array(choices.map { .string($0) })], statement: "abc"),
                                   nowMs: testNow)
    }
    func expected(_ decision: String) -> String {
        "{\"challenge_id\":\"ch_000102030405060708090a0b0c0d0e0f\",\"decided_at\":1796400000000,\"decision\":\"\(decision)\"," +
            "\"device_id\":\"\(nodeDeviceID)\",\"helper_version\":\"1.0.0\",\"kind\":\"repo_rule\"," +
            "\"nonce\":\"f0e0d0c0b0a090807060504030201000\",\"policy_rev\":7,\"statement_sha256\":\"\(nodeStatementHash)\",\"v\":1}"
    }
    for choice in ApprovalChoice.allCases {
        run.check("payload: built for the choice \(choice.rawValue)") {
            let text = signedDecisionText(challenge: try challenge(), choice: choice, deviceID: nodeDeviceID,
                                          decidedAtMs: testIssuedAt, helperVersion: "1.0.0")
            return text.map { sameCodeUnits($0, expected(choice.rawValue)) } ?? false
        }
    }
    run.check("payload: has exactly the ten decision fields") {
        let value = decisionPayload(challenge: try challenge(), choice: .once, deviceID: nodeDeviceID, decidedAtMs: testNow)
        let names = Set((value.objectMembers ?? []).map(\.key))
        return names == ["v", "kind", "challenge_id", "nonce", "statement_sha256", "decision", "device_id", "policy_rev",
                         "decided_at", "helper_version"] && value.objectMembers?.count == 10
    }
    run.check("payload: carries this helper's version by default") {
        let text = signedDecisionText(challenge: try challenge(), choice: .always, deviceID: nodeDeviceID, decidedAtMs: testNow)
        return text?.contains("\"helper_version\":\"\(approvalHelperVersion)\"") ?? false
    }
    run.check("payload: refuses a choice the challenge did not offer") {
        let onlyOnce = try challenge(["once"])
        let onlyAlways = try challenge(["always"])
        return signedDecisionText(challenge: onlyOnce, choice: .always, deviceID: nodeDeviceID, decidedAtMs: testNow) == nil &&
            signedDecisionText(challenge: onlyAlways, choice: .once, deviceID: nodeDeviceID, decidedAtMs: testNow) == nil
    }
    run.check("payload: matches the text a Node verifier signed, byte for byte") {
        sameCodeUnits(expected("always"), nodePayload)
    }
    run.check("signature: a Node signature over the payload verifies here (SHA-256, DER)") {
        guard let keyData = Data(base64Encoded: nodePublicKey), let signatureData = Data(base64Encoded: nodeSignature) else { return false }
        let key = try P256.Signing.PublicKey(x963Representation: keyData)
        let signature = try P256.Signing.ECDSASignature(derRepresentation: signatureData)
        return key.isValidSignature(signature, for: Data(nodePayload.utf8)) &&
            !key.isValidSignature(signature, for: Data((nodePayload + " ").utf8))
    }
    run.check("signature: a software key round trip through DER verifies") {
        let key = P256.Signing.PrivateKey()
        let message = Data(nodePayload.utf8)
        let der = try key.signature(for: message).derRepresentation
        let parsed = try P256.Signing.ECDSASignature(derRepresentation: der)
        return key.publicKey.x963Representation.count == 65 && key.publicKey.isValidSignature(parsed, for: message)
    }
}

private func checkDeviceID(_ run: inout SelfTestRun) {
    run.check("device id: first 32 hex of SHA-256 over a fixed public key") {
        deviceID(forPublicKeyX963: try fromHex(basePointHex)) == "698bea63dc44a344663ff1429aea1084"
    }
    run.check("device id: matches the id Node derives for its test key") {
        Data(base64Encoded: nodePublicKey).flatMap { deviceID(forPublicKeyX963: $0) } == nodeDeviceID
    }
    run.check("device id: refuses a key of the wrong length or form") {
        let point = try fromHex(basePointHex)
        var compressed = point
        compressed[0] = 0x02
        return deviceID(forPublicKeyX963: point.dropLast()) == nil && deviceID(forPublicKeyX963: point + Data([0])) == nil &&
            deviceID(forPublicKeyX963: compressed) == nil && deviceID(forPublicKeyX963: Data()) == nil
    }
}

private func checkLabels(_ run: inout SelfTestRun) {
    let titles: [(ApprovalKind, String, String)] = [
        (.repoRule, "Allow Align in this repository?", "Always for this repo"),
        (.personRule, "Allow requests with this person?", "Always"),
        (.raiseLimit, "Raise the spending limit?", "Raise limit"),
        (.scope, "Allow changes outside the usual files?", "Allow"),
        (.enroll, "Use this Mac to approve Align requests?", "Use this Mac"),
        (.resume, "Allow Align requests again?", "Resume"),
        (.relax, "Loosen an Align safety setting?", "Allow"),
    ]
    run.check("labels: every kind of decision has its own words") {
        Set(titles.map { $0.0.rawValue }) == Set(ApprovalKind.allCases.map(\.rawValue)) && titles.count == ApprovalKind.allCases.count &&
            Set(titles.map { $0.1 }).count == titles.count
    }
    for (kind, title, always) in titles {
        run.check("labels: \(kind.rawValue) with both choices") {
            approvalWindowModel(kind: kind, choices: [.always, .once], hasDetail: false) == ApprovalWindowModel(
                title: title,
                buttons: [ApprovalButtonModel(role: .approve(.always), title: always, isDefault: false),
                          ApprovalButtonModel(role: .approve(.once), title: "Allow once", isDefault: false),
                          ApprovalButtonModel(role: .cancel, title: "Cancel", isDefault: false)],
                detailButtonTitle: nil, hideDetailButtonTitle: nil,
                footer: "Align will ask for your password or Touch ID to confirm.",
                waitingFooter: "Waiting for your password or Touch ID.")
        }
        run.check("labels: \(kind.rawValue) with only the standing choice") {
            approvalWindowModel(kind: kind, choices: [.always], hasDetail: false).buttons ==
                [ApprovalButtonModel(role: .approve(.always), title: always, isDefault: false),
                 ApprovalButtonModel(role: .cancel, title: "Cancel", isDefault: false)]
        }
        run.check("labels: \(kind.rawValue) with only Allow once") {
            approvalWindowModel(kind: kind, choices: [.once], hasDetail: false).buttons ==
                [ApprovalButtonModel(role: .approve(.once), title: "Allow once", isDefault: false),
                 ApprovalButtonModel(role: .cancel, title: "Cancel", isDefault: false)]
        }
        run.check("labels: \(kind.rawValue) names the action in the system prompt") {
            ApprovalChoice.allCases.allSatisfy { choice in
                let reason = approvalReason(kind: kind, choice: choice)
                return !reason.isEmpty && !reason.hasSuffix(".") && reason.first?.isLowercase == true
            }
        }
    }
    run.check("labels: relax asks to loosen an Align safety setting, for either choice") {
        ApprovalKind(rawValue: "relax") == .relax &&
            approvalReason(kind: .relax, choice: .always) == "loosen an Align safety setting" &&
            approvalReason(kind: .relax, choice: .once) == "loosen an Align safety setting" &&
            approvalWindowModel(kind: .relax, choices: [.always], hasDetail: false).title == "Loosen an Align safety setting?"
    }
    run.check("labels: the exact content control appears only when there is detail") {
        let with = approvalWindowModel(kind: .repoRule, choices: [.always], hasDetail: true)
        let without = approvalWindowModel(kind: .repoRule, choices: [.always], hasDetail: false)
        return with.detailButtonTitle == "View exact content" && with.hideDetailButtonTitle == "Hide exact content" &&
            without.detailButtonTitle == nil && without.hideDetailButtonTitle == nil
    }
    run.check("labels: permanent always and Cancel never answer the Return key") {
        ApprovalKind.allCases.allSatisfy { kind in
            [[ApprovalChoice.always, .once], [.always], [.once]].allSatisfy { choices in
                let buttons = approvalWindowModel(kind: kind, choices: choices, hasDetail: true).buttons
                return buttons.allSatisfy { !$0.isDefault } && buttons.last?.role == .cancel
            }
        }
    }
}

private func checkArguments(_ run: inout SelfTestRun) {
    run.check("arguments: each mode parses its options") {
        parseApprovalArguments(["--enroll", "--key", "/k", "--challenge", "/c"]) ==
            ApprovalArguments(mode: "--enroll", options: ["--key": "/k", "--challenge": "/c"]) &&
            parseApprovalArguments(["--enroll", "--force", "--challenge", "/c", "--key", "/k"]) ==
                ApprovalArguments(mode: "--enroll", options: ["--key": "/k", "--challenge": "/c"], force: true) &&
            parseApprovalArguments(["--public-key", "--key", "/k"]) == ApprovalArguments(mode: "--public-key", options: ["--key": "/k"]) &&
            parseApprovalArguments(["--decide", "--key", "/k", "--challenge", "/c"]) ==
                ApprovalArguments(mode: "--decide", options: ["--key": "/k", "--challenge": "/c"]) &&
            parseApprovalArguments(["--self-test", "--vectors", "/v"]) == ApprovalArguments(mode: "--self-test", options: ["--vectors": "/v"]) &&
            parseApprovalArguments(["--self-test"]) == ApprovalArguments(mode: "--self-test")
    }
    let refused: [(String, [String])] = [
        ("no arguments", []), ("an unknown mode", ["--approve"]), ("a missing key path", ["--enroll"]),
        ("a key option with no value", ["--enroll", "--key"]), ("an empty key path", ["--public-key", "--key", ""]),
        ("a repeated option", ["--decide", "--key", "/a", "--key", "/b", "--challenge", "/c"]),
        ("a missing challenge", ["--decide", "--key", "/k"]), ("--force outside enroll", ["--decide", "--force", "--key", "/k", "--challenge", "/c"]),
        ("a repeated --force", ["--enroll", "--key", "/k", "--challenge", "/c", "--force", "--force"]),
        ("an enrollment with no challenge to show", ["--enroll", "--key", "/k"]),
        ("an enrollment with no challenge to show, forced", ["--enroll", "--key", "/k", "--force"]),
        ("an unknown option", ["--decide", "--key", "/k", "--challenge", "/c", "--auto-approve"]),
        ("a stray value", ["--public-key", "--key", "/k", "extra"]),
    ]
    for (name, arguments) in refused {
        run.check("arguments: refuses \(name)") { parseApprovalArguments(arguments) == nil }
    }
}

private func checkBundleIdentity(_ run: inout SelfTestRun) {
    run.check("bundle: embedded Info.plist names Align for system prompts") {
        let info = Bundle.main.infoDictionary
        return (info?["CFBundleDisplayName"] as? String) == "Align" &&
            (info?["CFBundleName"] as? String) == "Align" &&
            Bundle.main.bundleIdentifier == "io.theliminalspace.align.confirm" &&
            (info?["LSUIElement"] as? Bool) == true
    }
}

func runSelfTest(vectorsPath: String?) -> Int32 {
    var run = SelfTestRun()
    checkCanonical(&run, vectorsPath: vectorsPath)
    checkChallenge(&run)
    checkPayload(&run)
    checkDeviceID(&run)
    checkLabels(&run)
    checkArguments(&run)
    checkBundleIdentity(&run)
    print("self-test: \(run.passed) passed, \(run.failed) failed")
    return run.failed == 0 ? exitOK : exitRefused
}
