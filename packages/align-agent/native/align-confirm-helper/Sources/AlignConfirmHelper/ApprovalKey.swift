import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

// The approval key. It is a P-256 signing key that lives in the Secure Enclave and needs the person present
// (Touch ID or the login password) for every signature. The key file holds an opaque reference that only this
// Mac's Secure Enclave can use. Nothing here opens a window of its own; the system raises the presence prompt.

enum ApprovalKeyFailure: Error {
    case missing
    case exists
    case unusable(String)
    case write(String)
}

struct ApprovalKeyIdentity {
    let publicKeyX963: Data
    let deviceID: String
}

private let maxKeyFileBytes = 8_192

/// A new Secure Enclave key that needs the person present for each use. Creating it does not prompt.
func createApprovalKey() throws -> SecureEnclave.P256.Signing.PrivateKey {
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                       [.privateKeyUsage, .userPresence], &error) else {
        error?.release()
        throw ApprovalKeyFailure.unusable("access_control")
    }
    return try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
}

private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    var offset = 0
    let bytes = [UInt8](data)
    while offset < bytes.count {
        let written = bytes[offset...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if written < 0 && errno == EINTR { continue }
        guard written > 0 else { return false }
        offset += written
    }
    return true
}

/// Verify the parent directory is a real directory owned by this user and closed to other users.
private func verifyPrivateParentDirectory(_ parent: String) -> Bool {
    var info = stat()
    guard lstat(parent, &info) == 0 else { return false }
    guard (info.st_mode & S_IFMT) == S_IFDIR else { return false }
    guard info.st_uid == getuid(), (info.st_mode & 0o077) == 0 else { return false }
    return true
}

private func randomHex(bytes count: Int) -> String? {
    var raw = [UInt8](repeating: 0, count: count)
    guard SecRandomCopyBytes(kSecRandomDefault, count, &raw) == errSecSuccess else { return nil }
    return raw.map { String(format: "%02x", $0) }.joined()
}

/// Write the key reference with mode 0600, creating the parent directory with mode 0700. Without `force` an
/// existing file is never replaced. With `force` the new file replaces the old one in a single rename.
func writeKeyFile(_ blob: Data, to path: String, force: Bool) throws {
    let parent = URL(fileURLWithPath: path).deletingLastPathComponent().path
    var parentInfo = stat()
    if lstat(parent, &parentInfo) != 0 {
        guard errno == ENOENT else { throw ApprovalKeyFailure.write("parent_directory") }
        do {
            try FileManager.default.createDirectory(atPath: parent, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        } catch {
            throw ApprovalKeyFailure.write("parent_directory")
        }
        guard chmod(parent, 0o700) == 0 else { throw ApprovalKeyFailure.write("parent_directory") }
    }
    guard verifyPrivateParentDirectory(parent) else {
        throw ApprovalKeyFailure.write("parent_directory")
    }

    let target: String
    if force {
        guard let suffix = randomHex(bytes: 12) else { throw ApprovalKeyFailure.write("random") }
        target = path + ".new.\(suffix)"
    } else {
        target = path
    }
    let fd = open(target, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else {
        if errno == EEXIST && !force { throw ApprovalKeyFailure.exists }
        throw ApprovalKeyFailure.write("open")
    }
    let stored = fchmod(fd, 0o600) == 0 && writeAll(fd, blob) && fsync(fd) == 0
    let closed = close(fd) == 0
    guard stored, closed else {
        unlink(target)
        throw ApprovalKeyFailure.write("write")
    }
    if force {
        guard rename(target, path) == 0 else {
            unlink(target)
            throw ApprovalKeyFailure.write("rename")
        }
    }
}

/// Read the key reference. Refuses anything that is not a small regular file owned by this user and closed to
/// other users, and never follows a symbolic link at the parent directory or final path component.
func readKeyFile(_ path: String) throws -> Data {
    let parent = URL(fileURLWithPath: path).deletingLastPathComponent().path
    var parentInfo = stat()
    if lstat(parent, &parentInfo) != 0 {
        if errno == ENOENT { throw ApprovalKeyFailure.missing }
        throw ApprovalKeyFailure.unusable("parent_directory")
    }
    guard (parentInfo.st_mode & S_IFMT) == S_IFDIR,
          parentInfo.st_uid == getuid(),
          (parentInfo.st_mode & 0o077) == 0 else {
        throw ApprovalKeyFailure.unusable("parent_directory")
    }
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else {
        if errno == ENOENT { throw ApprovalKeyFailure.missing }
        throw ApprovalKeyFailure.unusable("open")
    }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { throw ApprovalKeyFailure.unusable("not_a_file") }
    guard info.st_uid == getuid(), (info.st_mode & 0o077) == 0 else { throw ApprovalKeyFailure.unusable("permissions") }
    guard info.st_size > 0, info.st_size <= maxKeyFileBytes else { throw ApprovalKeyFailure.unusable("size") }
    guard let data = readUpTo(fd, limit: maxKeyFileBytes), data.count == Int(info.st_size) else {
        throw ApprovalKeyFailure.unusable("read")
    }
    return data
}

/// Read at most `limit` bytes. Nil on a read error or when the file holds more than `limit` bytes.
func readUpTo(_ fd: Int32, limit: Int) -> Data? {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65_536)
    while true {
        let count = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
        if count < 0 && errno == EINTR { continue }
        guard count >= 0 else { return nil }
        if count == 0 { return data }
        guard data.count + count <= limit else { return nil }
        data.append(contentsOf: buffer.prefix(count))
    }
}

/// Open the stored key. Opening never prompts. Pass a context to control the prompt a later signature raises.
func openApprovalKey(_ blob: Data, context: LAContext? = nil) throws -> SecureEnclave.P256.Signing.PrivateKey {
    do {
        return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context)
    } catch {
        throw ApprovalKeyFailure.unusable("secure_enclave")
    }
}

func approvalKeyIdentity(_ key: SecureEnclave.P256.Signing.PrivateKey) throws -> ApprovalKeyIdentity {
    let publicKey = key.publicKey.x963Representation
    guard let device = deviceID(forPublicKeyX963: publicKey) else { throw ApprovalKeyFailure.unusable("public_key") }
    return ApprovalKeyIdentity(publicKeyX963: publicKey, deviceID: device)
}

/// True when the error, or an error it wraps, says the person or the system dismissed the presence prompt.
func isPresenceCancellation(_ error: Error) -> Bool {
    var current: NSError? = error as NSError
    var depth = 0
    while let candidate = current, depth < 8 {
        if candidate.domain == LAErrorDomain {
            switch candidate.code {
            case LAError.userCancel.rawValue, LAError.systemCancel.rawValue, LAError.appCancel.rawValue,
                 LAError.authenticationFailed.rawValue, LAError.userFallback.rawValue:
                return true
            default:
                break
            }
        }
        if candidate.domain == NSOSStatusErrorDomain && candidate.code == Int(errSecUserCanceled) { return true }
        current = candidate.userInfo[NSUnderlyingErrorKey] as? NSError
        depth += 1
    }
    return false
}

/// A short description of an error for stderr: domains and codes only, never content.
func errorCodes(_ error: Error) -> String {
    var parts: [String] = []
    var current: NSError? = error as NSError
    while let candidate = current, parts.count < 8 {
        parts.append("\(candidate.domain) \(candidate.code)")
        current = candidate.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return parts.joined(separator: " <- ")
}

/// One attempt to confirm a decision with the person present. `abandon` may be called from any thread to
/// dismiss a prompt that is still showing, for example when the challenge expires.
final class PresenceConfirmation: @unchecked Sendable {
    enum Result {
        case signed(payload: String, signature: Data)
        case cancelled
        case failed(String)
    }

    private let lock = NSLock()
    private var context: LAContext?
    private var abandoned = false
    private let keyBlob: Data

    init(keyBlob: Data) {
        self.keyBlob = keyBlob
    }

    func abandon() {
        lock.lock()
        abandoned = true
        let active = context
        lock.unlock()
        active?.invalidate()
    }

    /// Sign the exact payload text. This call raises the system presence prompt and blocks until it is answered.
    func sign(payload: String, reason: String) -> Result {
        lock.lock()
        if abandoned {
            lock.unlock()
            return .cancelled
        }
        let prompt = LAContext()
        prompt.localizedReason = reason
        context = prompt
        lock.unlock()

        do {
            let key = try openApprovalKey(keyBlob, context: prompt)
            let signature = try key.signature(for: Data(payload.utf8))
            // Check the signature against the public half before reporting it, so a damaged key cannot report success.
            guard key.publicKey.isValidSignature(signature, for: Data(payload.utf8)) else { return .failed("signature_check") }
            return .signed(payload: payload, signature: signature.derRepresentation)
        } catch ApprovalKeyFailure.unusable(_) {
            return .failed("key_unusable")
        } catch {
            if isPresenceCancellation(error) { return .cancelled }
            lock.lock()
            let wasAbandoned = abandoned
            lock.unlock()
            if wasAbandoned { return .cancelled }
            writeDiagnostic("Signing failed: \(errorCodes(error))")
            return .failed("signing_failed")
        }
    }
}
