import Foundation

// One byte-exact JSON encoding for everything the approval helper reads, signs or prints. It matches
// src/supervision/v3/canonical.ts. Both sides are checked against vectors.json. No AppKit here.

/// A JSON value limited to what Align signs: null, booleans, safe integers, strings, arrays and objects.
/// An object keeps its members as an ordered list, not a dictionary, because Swift treats two strings that
/// differ only by Unicode normalization as the same dictionary key and JSON does not.
indirect enum JSONValue {
    case null
    case bool(Bool)
    case int(Int64)
    case string(String)
    case array([JSONValue])
    case object([JSONMember])
}

struct JSONMember {
    let key: String
    let value: JSONValue
}

enum JSONFailure: Error {
    case notUTF8
    case malformed
    case tooDeep
    case unsafeNumber
    case duplicateKey
}

let jsonMaxDepth = 64
let jsonMaxSafeInteger: Int64 = 9_007_199_254_740_991

extension JSONValue {
    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var intValue: Int64? {
        if case .int(let value) = self { return value }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    var objectMembers: [JSONMember]? {
        if case .object(let value) = self { return value }
        return nil
    }
}

/// True when both strings are the same sequence of UTF-16 code units. `==` on String is looser than that.
func sameCodeUnits(_ a: String, _ b: String) -> Bool {
    a.utf16.elementsEqual(b.utf16)
}

/// A JSON string literal with the same escaping as JavaScript's JSON.stringify: the quote, the backslash and
/// U+0000 to U+001F are escaped, everything else is written as it is.
func jsonQuoted(_ text: String) -> String {
    var out = "\""
    for scalar in text.unicodeScalars {
        switch scalar.value {
        case 0x22: out += "\\\""
        case 0x5C: out += "\\\\"
        case 0x08: out += "\\b"
        case 0x0C: out += "\\f"
        case 0x0A: out += "\\n"
        case 0x0D: out += "\\r"
        case 0x09: out += "\\t"
        case 0x00..<0x20:
            let digits = String(scalar.value, radix: 16)
            out += "\\u" + String(repeating: "0", count: 4 - digits.count) + digits
        default:
            out.unicodeScalars.append(scalar)
        }
    }
    out += "\""
    return out
}

/// Deterministic JSON: object keys sorted by UTF-16 code unit, no whitespace, arrays in order.
func canonicalJSON(_ value: JSONValue) throws -> String {
    var out = ""
    try writeCanonical(value, depth: 0, into: &out)
    return out
}

private func writeCanonical(_ value: JSONValue, depth: Int, into out: inout String) throws {
    guard depth <= jsonMaxDepth else { throw JSONFailure.tooDeep }
    switch value {
    case .null:
        out += "null"
    case .bool(let flag):
        out += flag ? "true" : "false"
    case .int(let number):
        guard number >= -jsonMaxSafeInteger, number <= jsonMaxSafeInteger else { throw JSONFailure.unsafeNumber }
        out += String(number)
    case .string(let text):
        out += jsonQuoted(text)
    case .array(let items):
        out += "["
        for (index, item) in items.enumerated() {
            if index > 0 { out += "," }
            try writeCanonical(item, depth: depth + 1, into: &out)
        }
        out += "]"
    case .object(let members):
        let sorted = members.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
        out += "{"
        for (index, member) in sorted.enumerated() {
            if index > 0 {
                guard !sameCodeUnits(sorted[index - 1].key, member.key) else { throw JSONFailure.duplicateKey }
                out += ","
            }
            out += jsonQuoted(member.key)
            out += ":"
            try writeCanonical(member.value, depth: depth + 1, into: &out)
        }
        out += "}"
    }
}

/// Parse JSON strictly. Rejects anything canonical JSON cannot carry: fractions, exponents, integers outside the
/// safe range, duplicate keys, unpaired surrogate escapes, invalid UTF-8, a byte order mark and trailing data.
func parseStrictJSON(_ data: Data) throws -> JSONValue {
    guard !data.starts(with: [0xEF, 0xBB, 0xBF]) else { throw JSONFailure.malformed }
    guard let text = String(data: data, encoding: .utf8) else { throw JSONFailure.notUTF8 }
    var parser = StrictJSONParser(scalars: Array(text.unicodeScalars))
    return try parser.parseDocument()
}

private struct StrictJSONParser {
    let scalars: [Unicode.Scalar]
    var index = 0

    init(scalars: [Unicode.Scalar]) {
        self.scalars = scalars
    }

    mutating func parseDocument() throws -> JSONValue {
        skipWhitespace()
        let value = try parseValue(depth: 0)
        skipWhitespace()
        guard index == scalars.count else { throw JSONFailure.malformed }
        return value
    }

    private var current: UInt32? { index < scalars.count ? scalars[index].value : nil }

    private mutating func skipWhitespace() {
        while let value = current, value == 0x20 || value == 0x09 || value == 0x0A || value == 0x0D { index += 1 }
    }

    private mutating func expect(_ literal: String) throws {
        for scalar in literal.unicodeScalars {
            guard current == scalar.value else { throw JSONFailure.malformed }
            index += 1
        }
    }

    private mutating func parseValue(depth: Int) throws -> JSONValue {
        guard depth <= jsonMaxDepth else { throw JSONFailure.tooDeep }
        guard let value = current else { throw JSONFailure.malformed }
        switch value {
        case 0x7B: return try parseObject(depth: depth)
        case 0x5B: return try parseArray(depth: depth)
        case 0x22: return .string(try parseString())
        case 0x74: try expect("true"); return .bool(true)
        case 0x66: try expect("false"); return .bool(false)
        case 0x6E: try expect("null"); return .null
        case 0x2D, 0x30...0x39: return .int(try parseInteger())
        default: throw JSONFailure.malformed
        }
    }

    private mutating func parseObject(depth: Int) throws -> JSONValue {
        index += 1 // {
        var members: [JSONMember] = []
        var seen = Set<[UInt16]>()
        skipWhitespace()
        if current == 0x7D { index += 1; return .object(members) }
        while true {
            skipWhitespace()
            guard current == 0x22 else { throw JSONFailure.malformed }
            let key = try parseString()
            guard seen.insert(Array(key.utf16)).inserted else { throw JSONFailure.duplicateKey }
            skipWhitespace()
            guard current == 0x3A else { throw JSONFailure.malformed }
            index += 1
            skipWhitespace()
            members.append(JSONMember(key: key, value: try parseValue(depth: depth + 1)))
            skipWhitespace()
            if current == 0x2C { index += 1; continue }
            guard current == 0x7D else { throw JSONFailure.malformed }
            index += 1
            return .object(members)
        }
    }

    private mutating func parseArray(depth: Int) throws -> JSONValue {
        index += 1 // [
        var items: [JSONValue] = []
        skipWhitespace()
        if current == 0x5D { index += 1; return .array(items) }
        while true {
            skipWhitespace()
            items.append(try parseValue(depth: depth + 1))
            skipWhitespace()
            if current == 0x2C { index += 1; continue }
            guard current == 0x5D else { throw JSONFailure.malformed }
            index += 1
            return .array(items)
        }
    }

    private mutating func parseInteger() throws -> Int64 {
        var negative = false
        if current == 0x2D { negative = true; index += 1 }
        guard let first = current, (0x30...0x39).contains(first) else { throw JSONFailure.malformed }
        var magnitude: Int64 = 0
        var digits = 0
        while let value = current, (0x30...0x39).contains(value) {
            digits += 1
            // A leading zero is only valid as the single digit 0. Sixteen digits cover every safe integer.
            guard digits <= 16, !(digits == 2 && first == 0x30) else {
                throw digits > 16 ? JSONFailure.unsafeNumber : JSONFailure.malformed
            }
            magnitude = magnitude * 10 + Int64(value - 0x30)
            index += 1
        }
        // Fractions and exponents are not integers in this encoding, even when their value is whole.
        if let next = current, next == 0x2E || next == 0x65 || next == 0x45 { throw JSONFailure.unsafeNumber }
        guard magnitude <= jsonMaxSafeInteger else { throw JSONFailure.unsafeNumber }
        return negative ? -magnitude : magnitude
    }

    private mutating func parseHex4() throws -> UInt32 {
        var unit: UInt32 = 0
        for _ in 0..<4 {
            guard let value = current else { throw JSONFailure.malformed }
            let digit: UInt32
            switch value {
            case 0x30...0x39: digit = value - 0x30
            case 0x41...0x46: digit = value - 0x41 + 10
            case 0x61...0x66: digit = value - 0x61 + 10
            default: throw JSONFailure.malformed
            }
            unit = unit * 16 + digit
            index += 1
        }
        return unit
    }

    private mutating func parseString() throws -> String {
        index += 1 // opening quote
        var out = String.UnicodeScalarView()
        while true {
            guard let value = current else { throw JSONFailure.malformed }
            index += 1
            if value == 0x22 { return String(out) }
            guard value >= 0x20 else { throw JSONFailure.malformed }
            if value != 0x5C {
                out.append(scalars[index - 1])
                continue
            }
            guard let escape = current else { throw JSONFailure.malformed }
            index += 1
            switch escape {
            case 0x22: out.append("\"")
            case 0x5C: out.append("\\")
            case 0x2F: out.append("/")
            case 0x62: out.append("\u{08}")
            case 0x66: out.append("\u{0C}")
            case 0x6E: out.append("\n")
            case 0x72: out.append("\r")
            case 0x74: out.append("\t")
            case 0x75:
                var code = try parseHex4()
                if (0xD800...0xDBFF).contains(code) {
                    // A high surrogate must be followed by an escaped low surrogate.
                    guard current == 0x5C else { throw JSONFailure.malformed }
                    index += 1
                    guard current == 0x75 else { throw JSONFailure.malformed }
                    index += 1
                    let low = try parseHex4()
                    guard (0xDC00...0xDFFF).contains(low) else { throw JSONFailure.malformed }
                    code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                }
                guard let scalar = Unicode.Scalar(code) else { throw JSONFailure.malformed }
                out.append(scalar)
            default:
                throw JSONFailure.malformed
            }
        }
    }
}
