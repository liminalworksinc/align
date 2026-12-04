export type CodexConfinementPreflight = Readonly<{
  status: "unavailable";
  reason: "deprecated-macos-backend" | "no-supported-backend";
}>;

/**
 * Disconnected preflight only. macOS documents sandbox-exec as deprecated; the
 * presence of that binary (or a successful launch of a benign stub) would not
 * establish a supported network or process-tree boundary for Codex. No other
 * backend has been evaluated. This check does not launch anything or confer
 * execution authority.
 */
export function preflightCodexConfinement(platform = process.platform): CodexConfinementPreflight {
  return { status: "unavailable", reason: platform === "darwin" ? "deprecated-macos-backend" : "no-supported-backend" };
}
