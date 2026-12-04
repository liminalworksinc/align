import { createHash } from "node:crypto";
import type { ExactFixtureBytes } from "../types/harness-v3-contract.ts";
import { fields } from "../policy/fixture-fields.ts";

const MAX_BYTES = 8_192;
const PLACEHOLDER = "[redacted]";
// This closed corpus is deliberately not a secret detector. Unknown text never passes.
const publicTokens = new Set(["fixture", "review", "compare", "example", "sample", "shape", "color",
  "blue", "green", "square", "circle", "text", "only", "café", "🟦", ".", "?", " ", "\n"]);
const privateToken = /^\[fixture-private:[a-z0-9-]{1,48}\]$/;
const tokenize = /\[fixture-private:[a-z0-9-]{1,48}\]|[a-zé]+|🟦|[.? \n]/uy;

export type FixtureCanonicalization =
  | Readonly<{ status: "refused"; reason: "unsupported_or_uncertain" | "mostly_redacted" }>
  | Readonly<{ status: "canonical"; canonicalUtf8: string; exactBytes: ExactFixtureBytes; redactionCount: number }>;

const unsupported = Object.freeze({ status: "refused", reason: "unsupported_or_uncertain" } as const);
const mostlyRedacted = Object.freeze({ status: "refused", reason: "mostly_redacted" } as const);

/**
 * Rehearse redaction on three fixed, source-labeled fixture fields only. Nothing reads a source or
 * sends anything. Counts use Unicode code points of original text; JSON syntax and replacement
 * characters do not dilute the threshold. The successful immutable string is the exact UTF-8 input.
 */
export function canonicalizeFixedFixture(value: unknown): FixtureCanonicalization {
  const input = fields(value, "format", "instruction", "snapshot", "question");
  if (!input || input.format !== "fixed_fixture_text_v1") return unsupported;
  let characters = 0, removed = 0, redactionCount = 0, inputBytes = 0;
  const output: string[] = [];
  for (const field of [input.instruction, input.snapshot, input.question]) {
    if (typeof field !== "string" || field.length === 0 || field.length > MAX_BYTES || !field.isWellFormed()) return unsupported;
    inputBytes += Buffer.byteLength(field, "utf8");
    if (inputBytes > MAX_BYTES) return unsupported;
    characters += [...field].length;
    let offset = 0;
    const parts: string[] = [];
    while (offset < field.length) {
      tokenize.lastIndex = offset;
      const token = tokenize.exec(field)?.[0];
      if (!token) return unsupported;
      offset += token.length;
      if (privateToken.test(token)) {
        removed += token.length; // Fixture markers are ASCII.
        redactionCount++;
        parts.push(PLACEHOLDER);
      } else if (publicTokens.has(token)) {
        parts.push(token);
      } else {
        return unsupported;
      }
    }
    output.push(parts.join(""));
  }
  if (removed * 2 > characters) return mostlyRedacted;
  const canonicalUtf8 = JSON.stringify({ format: "fixed_fixture_text_v1", instruction: output[0],
    snapshot: output[1], question: output[2] });
  const byteLength = Buffer.byteLength(canonicalUtf8, "utf8");
  if (byteLength > MAX_BYTES) return unsupported;
  const exactBytes = Object.freeze({ byteLength, sha256: createHash("sha256").update(canonicalUtf8, "utf8").digest("hex") });
  return Object.freeze({ status: "canonical", canonicalUtf8, exactBytes, redactionCount });
}
