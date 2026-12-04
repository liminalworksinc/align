import { createLiveCodexOrchestratorDriver } from "./drivers/codex-live.ts";

/** Explicit trusted fixture selection only. No stock turn selector or runtime auto-discovery. */
export function selectLocalV3Codex<T>(fixture: T, selection?: {
  mode: "synthetic_codex";
  options: Parameters<typeof createLiveCodexOrchestratorDriver>[0];
}) {
  return selection?.mode === "synthetic_codex"
    ? { mode: "synthetic_codex" as const, driver: createLiveCodexOrchestratorDriver(selection.options) }
    : { mode: "fixture" as const, driver: fixture };
}
