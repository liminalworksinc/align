// Secrets are removed on this machine before anything on the live v3 path is hashed or sent. This builds on
// src/redact.ts: same marker, same kind names where they overlap, more detectors, and a per-detector count.
//
// Every scan is linear in the input length. Regular expressions start at a literal and carry no nested quantifier.
// The contextual detectors (assignments, URLs, emails, random-looking strings) are hand scans with bounded look
// around each anchor. src/redact.ts is not called from here because three of its patterns can backtrack
// quadratically on long runs of identifier characters.
import { REDACTED } from "../../redact.ts";
import type { RedactionReport } from "./types.ts";
import { MAX_PASSES } from "./redact/patterns.ts";
import { applySpans, buildReport, redactEverything, type Placed } from "./redact/normalize.ts";
import { scanAll } from "./redact/scanners.ts";

export { REDACTED };
export type { RedactionKind } from "./redact/patterns.ts";

/**
 * Remove secrets from text before it is hashed or sent. Pure, never throws, and idempotent: the result contains
 * nothing this function would redact, so a second call reports zero redactions.
 */
export function redactForEgress(input: string): RedactionReport {
  const original = typeof input === "string" ? input : String(input ?? "");
  try {
    let text = original;
    let redactedChars = 0;
    let placed: readonly Placed[] = [];
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const step = applySpans(text, scanAll(text), placed);
      if (!step.changed) {
        const kinds: Record<string, number> = {};
        for (const marker of placed) kinds[marker.kind] = (kinds[marker.kind] ?? 0) + 1;
        return buildReport(text, placed.length, redactedChars, original.length, kinds);
      }
      text = step.text;
      placed = step.placed;
      redactedChars += step.chars;
    }
    return redactEverything(original);
  } catch {
    return redactEverything(original);
  }
}

/** True when more than half of the original characters were redacted. */
export function mostlyRedacted(report: RedactionReport): boolean {
  return report.totalChars > 0 && report.redactedChars * 2 > report.totalChars;
}
