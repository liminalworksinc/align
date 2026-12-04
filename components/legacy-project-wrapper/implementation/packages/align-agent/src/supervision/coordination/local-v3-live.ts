import { createLiveCodexOrchestratorDriver } from "./drivers/codex-live.ts";

/** Explicit trusted caller selection only. No live harness changes or runtime auto-discovery. */
export function selectLocalV3Codex<T>(fixture: T, selection?: {
  mode: "live_codex";
  options: Parameters<typeof createLiveCodexOrchestratorDriver>[0];
}) {
  return selection?.mode === "live_codex"
    ? { mode: "live_codex" as const, driver: createLiveCodexOrchestratorDriver(selection.options) }
    : { mode: "fixture" as const, driver: fixture };
}
