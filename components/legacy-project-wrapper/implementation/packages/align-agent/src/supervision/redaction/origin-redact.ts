import { createHash } from "node:crypto";
import { mockDestination, reviewClass } from "../lease/local-lease.ts";
import type { ExactBytes } from "../lease/local-lease.ts";
import { fields } from "../policy/fixture-fields.ts";

const maxSourceBytes = 8_192;
const retained = new Set(["fixture", "review", "compare", "example", "sample", "shape", "color", "blue", "green",
  "square", "circle", "text", "only", "café", "🟦"]);
const token = /\[fixture-private:[a-z0-9-]{1,48}\]|[a-zé]+|🟦|[.? \n]/uy;
const madeHere = new WeakSet<object>();

export interface OriginPreview {
  /** Immutable exact request shown only to the local authority-facing fixture. */
  readonly bodyUtf8: string;
  readonly exact: ExactBytes;
  readonly snapshotDigest: string;
}
export type OriginRedaction = Readonly<{ status: "ready"; preview: OriginPreview }> |
  Readonly<{ status: "refused"; reason: "unsupported_or_uncertain" | "mostly_redacted" }>;
const unsupported = Object.freeze({ status: "refused", reason: "unsupported_or_uncertain" } as const);
const mostly = Object.freeze({ status: "refused", reason: "mostly_redacted" } as const);
export function exactUtf8(text: string | Buffer): ExactBytes {
  return Object.freeze({ sha256: createHash("sha256").update(text).digest("hex"), byteLength: Buffer.byteLength(text) });
}
export function isOriginPreview(v: unknown): v is OriginPreview {
  return typeof v === "object" && v !== null && madeHere.has(v);
}

/** Closed synthetic corpus, NOT a real-content secret detector. Does not read files or disclose anything. */
export function redactAtOrigin(value: unknown): OriginRedaction {
  const source = fields(value, "format", "snapshot", "question");
  if (!source || source.format !== reviewClass) return unsupported;
  const { snapshot, question } = source;
  if (typeof snapshot !== "string" || typeof question !== "string" || !snapshot || !question ||
      snapshot.length + question.length > maxSourceBytes || !snapshot.isWellFormed() || !question.isWellFormed() ||
      Buffer.byteLength(snapshot) + Buffer.byteLength(question) > maxSourceBytes) return unsupported;
  let privateUnits = 0, publicUnits = 0;
  const redacted: string[] = [];
  for (const text of [snapshot, question]) {
    let offset = 0, words = 0;
    const parts: string[] = [];
    while (offset < text.length) {
      token.lastIndex = offset;
      const t = token.exec(text)?.[0];
      if (!t) return unsupported;
      offset += t.length;
      if (t.startsWith("[")) {
        parts.push("[redacted]");
        privateUnits += t.length;
      } else if (retained.has(t)) {
        parts.push(t);
        publicUnits += [...t].length;
        words++;
      } else if (".? \n".includes(t)) parts.push(t);
      else return unsupported;
    }
    if (!words) return privateUnits > 0 ? mostly : unsupported;
    redacted.push(parts.join(""));
  }
  // Padding, placeholders, and JSON framing never make an otherwise mostly-redacted request eligible.
  if (privateUnits > publicUnits) return mostly;
  const bodyUtf8 = JSON.stringify({ model: mockDestination.model, store: false, stream: false, tools: [],
    input: [{ role: "user", content: [{ type: "input_text", text: redacted[0] }, { type: "input_text", text: redacted[1] }] }] });
  // A binding to the original snapshot stays on origin; the wire body/digest are post-redaction only.
  const preview = Object.freeze({ bodyUtf8, exact: exactUtf8(bodyUtf8), snapshotDigest: exactUtf8(snapshot).sha256 });
  madeHere.add(preview);
  return Object.freeze({ status: "ready", preview });
}
