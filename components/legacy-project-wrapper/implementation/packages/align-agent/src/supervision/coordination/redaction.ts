import { createHash } from "node:crypto";
import { types } from "node:util";
import type { RedactionResult } from "./types.ts";

// Conservative local prototype limits, not eligibility or release policy.
const MAX_DEPTH = 64;
const MAX_NODES = 16_384;
const MAX_TEXT_UNITS = 256 * 1024;
const MARKER = "[redacted]";

function unsupported(): never {
  throw new TypeError("unsupported_data");
}

/** Encode the supported in-memory JSON domain without invoking getters or toJSON. */
function canonical(value: unknown, transform = (text: string) => text): Uint8Array {
  let nodes = 0;
  let textUnits = 0;
  const ancestors = new Set<object>();
  function text(input: string): string {
    textUnits += input.length;
    if (textUnits > MAX_TEXT_UNITS || !input.isWellFormed()) unsupported();
    return transform(input);
  }
  function visit(input: unknown, depth: number): string {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) unsupported();
    if (input === null || typeof input === "boolean") return JSON.stringify(input);
    if (typeof input === "number" && Number.isFinite(input)) return JSON.stringify(input);
    if (typeof input === "string") return JSON.stringify(text(input));
    if (typeof input !== "object" || types.isProxy(input) || ancestors.has(input)) unsupported();
    ancestors.add(input);
    try {
      const prototype = Object.getPrototypeOf(input);
      const keys = Reflect.ownKeys(input);
      if (keys.length > MAX_NODES) unsupported();
      if (Array.isArray(input)) {
        if (prototype !== Array.prototype || keys.length !== input.length + 1) unsupported();
        const values: string[] = [];
        for (let index = 0; index < input.length; index++) {
          values.push(visit(dataProperty(input, String(index)), depth + 1));
        }
        return `[${values.join(",")}]`;
      }
      if (prototype !== Object.prototype && prototype !== null) unsupported();
      const entries = new Map<string, unknown>();
      for (const key of keys) {
        if (typeof key !== "string") unsupported();
        const redactedKey = text(key);
        // Replacing a secret in a name must not silently collapse properties.
        if (entries.has(redactedKey)) unsupported();
        entries.set(redactedKey, dataProperty(input, key));
      }
      // JCS sorts property names by raw UTF-16 code units, not by locale or UTF-8.
      const fields = [...entries.keys()].sort().map(key => `${JSON.stringify(key)}:${visit(entries.get(key), depth + 1)}`);
      return `{${fields.join(",")}}`;
    } finally {
      ancestors.delete(input);
    }
  }
  return new TextEncoder().encode(visit(value, 0));
}

function dataProperty(parent: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(parent, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) unsupported();
  return descriptor.value;
}

/** RFC 8785 bytes for already parsed, supported JSON values; this does not redact. */
export function canonicalJsonBytes(value: unknown): Uint8Array {
  return canonical(value);
}

const PATTERNS = [
  { pattern: /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/gu },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/gu },
  { pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu },
  { pattern: /\bBearer[ \t]+([A-Za-z0-9._~+/-]+=*)/giu, valueOnly: true },
  // A multiline quoted value is covered in full, including an unterminated value.
  { pattern: /^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*((?:"(?:[^"\\]|\\[\s\S])*(?:"[^\r\n]*|\\?(?![\s\S]))|'[^']*(?:'[^\r\n]*|(?![\s\S]))|[^"'\r\n][^\r\n]*))/gmu, valueOnly: true },
  { pattern: /(?<![\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-])[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)+/gu },
];
const ENTROPY_CANDIDATE = /[A-Za-z0-9+/=_-]{24,}/gu;

type Span = readonly [start: number, end: number];

function highEntropy(input: string): boolean {
  const frequencies = new Map<string, number>();
  for (const char of input) frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of frequencies.values()) {
    const ratio = count / input.length;
    entropy -= ratio * Math.log2(ratio);
  }
  return entropy >= 4;
}

function redactText(input: string, count: (removed: number) => void): string {
  const spans: Span[] = [];
  for (const { pattern, valueOnly } of PATTERNS) {
    for (const match of input.matchAll(pattern)) {
      // Bearer and assignment patterns keep the label; redact only the value.
      const end = match.index + match[0].length;
      spans.push([valueOnly ? end - match[1].length : match.index, end]);
    }
  }
  for (const match of input.matchAll(ENTROPY_CANDIDATE)) {
    if (highEntropy(match[0])) spans.push([match.index, match.index + match[0].length]);
  }
  spans.sort(([a], [b]) => a - b);
  const chunks: string[] = [];
  let cursor = 0;
  for (let index = 0; index < spans.length; index++) {
    let [start, end] = spans[index];
    // Overlapping patterns count as one redaction over the original span.
    while (index + 1 < spans.length && spans[index + 1][0] < end) {
      end = Math.max(end, spans[++index][1]);
    }
    count(codePoints(input.slice(start, end)));
    chunks.push(input.slice(cursor, start), MARKER);
    cursor = end;
  }
  chunks.push(input.slice(cursor));
  return chunks.join("");
}

function codePoints(input: string): number {
  let count = 0;
  for (const _ of input) count++;
  return count;
}

/** Pure local preparation, not proof of safe disclosure or authority to transfer. */
export function redactAndDigest(value: unknown): RedactionResult {
  let redactionCount = 0;
  let removed = 0;
  let original = 0;
  let canonicalBytes: Uint8Array;
  try {
    canonicalBytes = canonical(value, input => {
      original += codePoints(input);
      return redactText(input, covered => {
        redactionCount++;
        removed += covered;
      });
    });
  } catch {
    // Traversal may have ended early; no partial results, order-dependent counts or diagnostics.
    return { status: "refused", reason: "unsupported_data", redactionCount: 0 };
  }
  if (removed * 2 > original) return { status: "refused", reason: "mostly_redacted", redactionCount };
  return { status: "redacted", canonicalBytes, sha256: createHash("sha256").update(canonicalBytes).digest("hex"), redactionCount };
}
