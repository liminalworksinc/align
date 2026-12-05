import CryptoKit
import Darwin
import Foundation

private let maxInputBytes = 16_384
private let readDeadlineNanoseconds: UInt64 = 3_000_000_000

private func readFixture() throws -> Any {
    guard isatty(STDIN_FILENO) == 0 else { throw Rejected.input }
    let deadline = DispatchTime.now().uptimeNanoseconds + readDeadlineNanoseconds
    var input = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
        let now = DispatchTime.now().uptimeNanoseconds
        guard now < deadline else { throw Rejected.input }
        var source = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        let status = poll(&source, 1, Int32((deadline - now + 999_999) / 1_000_000))
        if status < 0 && errno == EINTR { continue }
        guard status > 0, (source.revents & Int16(POLLIN | POLLHUP)) != 0 else { throw Rejected.input }
        let count = buffer.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
        if count < 0 && errno == EINTR { continue }
        guard count >= 0, input.count + count <= maxInputBytes else { throw Rejected.input }
        if count == 0 { break }
        input.append(contentsOf: buffer.prefix(count))
    }
    // Bound JSON nesting before handing even a malformed byte stream to Foundation.
    var inString = false
    var escaped = false
    var depth = 0
    for byte in input {
        if inString {
            if escaped { escaped = false }
            else if byte == 0x5c { escaped = true }
            else if byte == 0x22 { inString = false }
        } else {
            switch byte {
            case 0x22: inString = true
            case 0x7b, 0x5b: depth += 1
            case 0x7d, 0x5d: depth -= 1
            default: break
            }
            guard (0...12).contains(depth) else { throw Rejected.input }
        }
    }
    guard !inString, depth == 0, input.first == 0x7b, input.last == 0x7d else { throw Rejected.input }
    let parsed = try JSONSerialization.jsonObject(with: input)
    guard try Data(canonical(parsed).utf8) == input else { throw Rejected.input }
    return parsed
}

private func emit(_ output: [String: Any]) throws {
    var json = try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys, .withoutEscapingSlashes])
    json.append(0x0a)
    try FileHandle.standardOutput.write(contentsOf: json)
}

private func selfCheck() throws {
    // RFC 8032 test vector 1 public material only. No private key or sign operation.
    let key = try fromHex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    let signature = try fromHex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
    let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: key)
    guard publicKey.isValidSignature(signature, for: Data()),
          !publicKey.isValidSignature(signature, for: Data([0])),
          sha256(Data("abc".utf8)) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" else {
        throw Rejected.input
    }
    try emit(["mode": fixtureMode, "selfCheck": "pass", "authority": "none"])
}

// The approval modes (--enroll, --public-key, --decide, --self-test) live in ApprovalModes.swift and exit on
// their own. The rehearsal modes below are unchanged.
runApprovalModeIfRequested(Array(CommandLine.arguments.dropFirst()))

do {
    switch Array(CommandLine.arguments.dropFirst()) {
    case ["--self-check"]:
        try selfCheck()
    case ["--format-challenge"]:
        try emit(prepare(readFixture()).output)
    case ["--verify-receipt"]:
        let matches = try checkReceipt(readFixture())
        try emit(["mode": fixtureMode, "signatureMatchesStatement": matches, "authority": "none"])
        if !matches { exit(1) }
    case ["--preview"]:
        let preview = try prepare(readFixture())
        try MainActor.assumeIsolated { try showPreview(preview) }
        // Never emit a receipt, signature, or affirmative decision, even under automation.
        try emit(["mode": fixtureMode, "status": "preview_closed", "authority": "none"])
    default:
        try FileHandle.standardError.write(contentsOf: Data("Usage: align-confirm-helper --self-check|--format-challenge|--verify-receipt|--preview\n".utf8))
        try FileHandle.standardError.write(contentsOf: Data("Approval modes: --enroll, --public-key, --decide, --self-test. See README.md.\n".utf8))
        exit(2)
    }
} catch {
    // Refusals do not log supplied content, identifiers, digests, or key material.
    try? FileHandle.standardError.write(contentsOf: Data("Confirmation fixture unavailable or rejected.\n".utf8))
    exit(1)
}
