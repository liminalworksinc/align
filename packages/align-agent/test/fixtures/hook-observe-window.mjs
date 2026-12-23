// Test-only preload for functional tests of the built hook client: `node --import <this file> dist/hook.js ...`.
//
// The hook client gives align-d 75 ms for each request (OBSERVATION_TIMEOUT_MS in src/supervision/workspace-hook.ts,
// used for the observation and for the steering acknowledgement) and then carries on without it, by design: a slow
// supervisor must never hold up the coding app. While the concurrent suite fills every core, a hook process can lose
// more than 75 ms to scheduling alone, so a test that checks what align-d delivered through the real client would fail
// now and then for a reason it does not test. This preload widens that window in the one child process it is loaded
// into, to ALIGN_TEST_HOOK_OBSERVE_MS (default 2000 ms). It throws if the constant is not found, so a change to the
// client cannot quietly turn the fixture off. Latency itself is measured on a quiet machine in test/serial and in
// test/supervision/perf, never through this fixture.
import { registerHooks } from "node:module";

const windowMs = Number(process.env.ALIGN_TEST_HOOK_OBSERVE_MS || 2000);
if (!Number.isSafeInteger(windowMs) || windowMs < 75) throw new Error("ALIGN_TEST_HOOK_OBSERVE_MS must be an integer of at least 75");
const DEFAULT_WINDOW = "const OBSERVATION_TIMEOUT_MS = 75;";

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/supervision/workspace-hook.js")) return loaded;
    const source = String(loaded.source);
    if (!source.includes(DEFAULT_WINDOW)) throw new Error(`hook-observe-window fixture: "${DEFAULT_WINDOW}" not found in ${url}`);
    return { ...loaded, source: source.replace(DEFAULT_WINDOW, `const OBSERVATION_TIMEOUT_MS = ${windowMs};`) };
  },
});
