import CryptoKit
import Darwin
import Foundation

// Command-line entry for the approval modes: --enroll, --public-key, --decide and --self-test.
// Each mode prints exactly one JSON line on stdout (the self-test prints plain lines instead). Diagnostics go to
// stderr and never contain statement or detail text.

let approvalModeNames: Set<String> = ["--enroll", "--public-key", "--decide", "--self-test"]

let exitOK: Int32 = 0
let exitRefused: Int32 = 1
let exitInvalid: Int32 = 2
let exitUnavailable: Int32 = 3

struct ApprovalArguments: Equatable {
    let mode: String
    var options: [String: String] = [:]
    var force = false
}

/// Parse the arguments of an approval mode. Nil when an option is unknown, repeated, missing its value or not
/// allowed for the mode, or when a required option is absent.
func parseApprovalArguments(_ arguments: [String]) -> ApprovalArguments? {
    guard let mode = arguments.first, approvalModeNames.contains(mode) else { return nil }
    let allowed: Set<String>
    let required: Set<String>
    switch mode {
    case "--enroll": allowed = ["--key", "--challenge", "--force"]; required = ["--key", "--challenge"]
    case "--public-key": allowed = ["--key"]; required = ["--key"]
    case "--decide": allowed = ["--challenge", "--key"]; required = ["--challenge", "--key"]
    default: allowed = ["--vectors"]; required = []
    }
    var parsed = ApprovalArguments(mode: mode)
    var index = 1
    while index < arguments.count {
        let name = arguments[index]
        guard allowed.contains(name) else { return nil }
        if name == "--force" {
            guard !parsed.force else { return nil }
            parsed.force = true
            index += 1
            continue
        }
        guard index + 1 < arguments.count, parsed.options[name] == nil, !arguments[index + 1].isEmpty else { return nil }
        parsed.options[name] = arguments[index + 1]
        index += 2
    }
    guard required.allSatisfy({ parsed.options[$0] != nil }) else { return nil }
    return parsed
}

func writeDiagnostic(_ text: String) {
    FileHandle.standardError.write(Data((text + "\n").utf8))
}

/// One JSON object on one line, members in the given order.
func resultLine(_ members: [(String, JSONValue)]) -> String {
    let body = members.map { jsonQuoted($0.0) + ":" + ((try? canonicalJSON($0.1)) ?? "null") }.joined(separator: ",")
    return "{" + body + "}"
}

private func emit(_ members: [(String, JSONValue)]) {
    FileHandle.standardOutput.write(Data((resultLine(members) + "\n").utf8))
}

private func emitStatus(_ status: String, reason: String? = nil, timing: WindowTiming = WindowTiming()) {
    var members: [(String, JSONValue)] = [("status", .string(status))]
    if let reason = reason { members.append(("reason", .string(reason))) }
    emit(members + timingMembers(timing))
}

/// What the result line says about the window: when it was put in front, and when this program became the active
/// one if it did. Empty when no window was shown.
func timingMembers(_ timing: WindowTiming) -> [(String, JSONValue)] {
    guard let shown = timing.shownAtMs else { return [] }
    var members: [(String, JSONValue)] = [("shown_at", .int(shown))]
    if let active = timing.activeAtMs { members.append(("active_at", .int(active))) }
    return members
}

func currentTimeMs() -> Int64 {
    Int64((Date().timeIntervalSince1970 * 1000).rounded(.down))
}

/// Read the challenge file. Refuses anything that is not a regular file of at most 2 MB.
func readChallengeFile(_ path: String) throws -> Data {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw ChallengeRejection(reason: "unreadable") }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { throw ChallengeRejection(reason: "unreadable") }
    guard info.st_size <= maxChallengeBytes else { throw ChallengeRejection(reason: "too_large") }
    guard let data = readUpTo(fd, limit: maxChallengeBytes) else { throw ChallengeRejection(reason: "too_large") }
    return data
}

/// Read and validate the challenge file. Prints the refusal and returns nil when it cannot be shown.
private func loadChallenge(_ challengePath: String) -> ApprovalChallenge? {
    do {
        return try parseApprovalChallenge(try readChallengeFile(challengePath), nowMs: currentTimeMs())
    } catch let rejection as ChallengeRejection {
        writeDiagnostic("The challenge was refused: \(rejection.reason).")
        emitStatus("invalid", reason: rejection.reason)
    } catch {
        writeDiagnostic("The challenge was refused.")
        emitStatus("invalid", reason: "unreadable")
    }
    return nil
}

/// Create the approval key with the person present. The window is shown first. Approving it makes the new key sign
/// its own enrollment, which raises the Touch ID or password prompt. The key file is written only after that
/// signature exists, so a window that is cancelled, runs out or is never seen changes nothing on disk.
private func runEnroll(challengePath: String, keyPath: String, force: Bool) -> Int32 {
    guard let challenge = loadChallenge(challengePath) else { return exitInvalid }
    guard challenge.kind == .enroll, challenge.choices == [.always] else {
        writeDiagnostic("Enrollment takes an enroll challenge that offers the one choice.")
        emitStatus("invalid", reason: "bad_kind")
        return exitInvalid
    }
    var existing = stat()
    if !force && lstat(keyPath, &existing) == 0 {
        writeDiagnostic("A key file already exists at that path. Pass --force to replace it.")
        emitStatus("error", reason: "key_exists")
        return exitRefused
    }
    guard SecureEnclave.isAvailable else {
        writeDiagnostic("This Mac has no Secure Enclave, so an approval key cannot be created.")
        emitStatus("unavailable", reason: "no_secure_enclave")
        return exitUnavailable
    }
    let key: SecureEnclave.P256.Signing.PrivateKey
    let identity: ApprovalKeyIdentity
    do {
        key = try createApprovalKey()
        identity = try approvalKeyIdentity(key)
    } catch {
        writeDiagnostic("The Secure Enclave could not create a key: \(errorCodes(error))")
        emitStatus("unavailable", reason: "key_create_failed")
        return exitUnavailable
    }
    let blob = key.dataRepresentation
    let confirmation = PresenceConfirmation(keyBlob: blob)
    let deviceID = identity.deviceID
    let model = approvalWindowModel(kind: challenge.kind, choices: challenge.choices, hasDetail: challenge.detail != nil)
    let (outcome, timing) = MainActor.assumeIsolated {
        runApprovalWindow(challenge: challenge, model: model, nowMs: currentTimeMs, confirm: { choice in
            guard let payload = signedDecisionText(challenge: challenge, choice: choice, deviceID: deviceID,
                                                   decidedAtMs: currentTimeMs()) else { return .failed("payload") }
            return confirmation.sign(payload: payload, reason: approvalReason(kind: challenge.kind, choice: choice))
        }, abandonConfirm: { confirmation.abandon() })
    }
    switch outcome {
    case .decided(let payload, let signature):
        do {
            try writeKeyFile(blob, to: keyPath, force: force)
        } catch ApprovalKeyFailure.exists {
            writeDiagnostic("A key file already exists at that path. Pass --force to replace it.")
            emitStatus("error", reason: "key_exists")
            return exitRefused
        } catch {
            writeDiagnostic("The key file could not be written.")
            emitStatus("error", reason: "key_write_failed")
            return exitRefused
        }
        emit([("status", .string("enrolled")), ("device_id", .string(identity.deviceID)),
              ("public_key_x963", .string(identity.publicKeyX963.base64EncodedString())),
              ("payload", .string(payload)), ("signature", .string(signature.base64EncodedString())),
              ("helper_version", .string(approvalHelperVersion))] + timingMembers(timing))
        return exitOK
    case .cancelled:
        emitStatus("cancelled", timing: timing)
        return exitOK
    case .timeout:
        emitStatus("timeout", timing: timing)
        return exitOK
    case .unavailable(let reason):
        writeDiagnostic("The enrollment could not be signed: \(reason).")
        emitStatus("unavailable", reason: reason, timing: timing)
        return exitUnavailable
    }
}

/// Load the key reference and its public half. Prints the refusal and returns nil when that is not possible.
private func loadKey(_ keyPath: String) -> (blob: Data, identity: ApprovalKeyIdentity)? {
    do {
        let blob = try readKeyFile(keyPath)
        return (blob, try approvalKeyIdentity(try openApprovalKey(blob)))
    } catch ApprovalKeyFailure.missing {
        writeDiagnostic("There is no approval key at that path. Run --enroll first.")
        emitStatus("unavailable", reason: "no_key")
    } catch ApprovalKeyFailure.unusable(let why) {
        writeDiagnostic("The approval key cannot be used (\(why)).")
        emitStatus("unavailable", reason: "key_unusable")
    } catch {
        writeDiagnostic("The approval key cannot be used.")
        emitStatus("unavailable", reason: "key_unusable")
    }
    return nil
}

private func runPublicKey(keyPath: String) -> Int32 {
    guard let loaded = loadKey(keyPath) else { return exitUnavailable }
    emit([("status", .string("ok")), ("device_id", .string(loaded.identity.deviceID)),
          ("public_key_x963", .string(loaded.identity.publicKeyX963.base64EncodedString()))])
    return exitOK
}

private func runDecide(challengePath: String, keyPath: String) -> Int32 {
    guard let challenge = loadChallenge(challengePath) else { return exitInvalid }
    // An enrollment is signed by the key it creates, in --enroll. A key already in use never signs one.
    guard challenge.kind != .enroll else {
        writeDiagnostic("An enroll challenge is answered by --enroll.")
        emitStatus("invalid", reason: "bad_kind")
        return exitInvalid
    }
    // The key is checked before any window opens, so a Mac that cannot sign never asks a person to decide.
    guard let loaded = loadKey(keyPath) else { return exitUnavailable }

    let confirmation = PresenceConfirmation(keyBlob: loaded.blob)
    let deviceID = loaded.identity.deviceID
    let model = approvalWindowModel(kind: challenge.kind, choices: challenge.choices, hasDetail: challenge.detail != nil)
    let (outcome, timing) = MainActor.assumeIsolated {
        runApprovalWindow(challenge: challenge, model: model, nowMs: currentTimeMs, confirm: { choice in
            guard let payload = signedDecisionText(challenge: challenge, choice: choice, deviceID: deviceID,
                                                   decidedAtMs: currentTimeMs()) else { return .failed("payload") }
            return confirmation.sign(payload: payload, reason: approvalReason(kind: challenge.kind, choice: choice))
        }, abandonConfirm: { confirmation.abandon() })
    }
    switch outcome {
    case .decided(let payload, let signature):
        emit([("status", .string("decided")), ("payload", .string(payload)),
              ("signature", .string(signature.base64EncodedString()))] + timingMembers(timing))
        return exitOK
    case .cancelled:
        emitStatus("cancelled", timing: timing)
        return exitOK
    case .timeout:
        emitStatus("timeout", timing: timing)
        return exitOK
    case .unavailable(let reason):
        writeDiagnostic("The decision could not be signed: \(reason).")
        emitStatus("unavailable", reason: reason, timing: timing)
        return exitUnavailable
    }
}

/// Run an approval mode and return its exit status.
func runApprovalMode(_ arguments: [String]) -> Int32 {
    guard let parsed = parseApprovalArguments(arguments) else {
        writeDiagnostic("Usage: align-confirm-helper --enroll --challenge <file> --key <path> [--force] | --public-key --key <path> | " +
            "--decide --challenge <file> --key <path> | --self-test --vectors <file>")
        if arguments.first != "--self-test" { emitStatus("invalid", reason: "usage") }
        return exitInvalid
    }
    switch parsed.mode {
    case "--enroll":
        return runEnroll(challengePath: parsed.options["--challenge"] ?? "", keyPath: parsed.options["--key"] ?? "", force: parsed.force)
    case "--public-key": return runPublicKey(keyPath: parsed.options["--key"] ?? "")
    case "--decide": return runDecide(challengePath: parsed.options["--challenge"] ?? "", keyPath: parsed.options["--key"] ?? "")
    default: return runSelfTest(vectorsPath: parsed.options["--vectors"])
    }
}

/// Called first by main.swift. Returns without doing anything unless the first argument names an approval mode.
func runApprovalModeIfRequested(_ arguments: [String]) {
    guard let first = arguments.first, approvalModeNames.contains(first) else { return }
    exit(runApprovalMode(arguments))
}
