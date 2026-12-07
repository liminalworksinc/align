// One byte-exact JSON encoding for everything that is signed, hashed or compared as a string. The approval helper
// implements the same rules in Swift (native/align-confirm-helper/Sources/AlignConfirmHelper/CanonicalJSON.swift).
// Both sides are checked against native/align-confirm-helper/vectors.json.

const MAX_DEPTH = 64;

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit, no whitespace, arrays in order. Accepts null, booleans,
 * safe integers, strings, arrays and plain objects only; throws TypeError on anything else.
 */
export function canonicalJson(value: unknown): string {
  return write(value, 0);
}

function write(value: unknown, depth: number): string {
  if (depth > MAX_DEPTH) throw new TypeError("canonicalJson: the value is nested too deeply");
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  // JSON.stringify escapes the quote, the backslash, U+0000 to U+001F and lone surrogates, and nothing else.
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonicalJson: numbers must be safe integers");
    return String(value); // Negative zero is written as 0.
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    // An index loop, so a hole in a sparse array is read as undefined and rejected.
    for (let i = 0; i < value.length; i++) items.push(write(value[i], depth + 1));
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalJson: only plain objects are accepted");
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("canonicalJson: symbol keys are not accepted");
    const record = value as Record<string, unknown>;
    // The default sort compares strings by UTF-16 code unit.
    const members = Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${write(record[key], depth + 1)}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`canonicalJson: a value of type ${typeof value} is not accepted`);
}
