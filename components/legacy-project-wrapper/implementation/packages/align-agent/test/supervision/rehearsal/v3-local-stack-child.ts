import { LOCAL_REVIEW_FIXTURE_SCOPE, type LocalReviewStatusPorts } from "../../../src/supervision/harness/local-review-session.ts";
import { serveV3HarnessStdio } from "../../../src/supervision/mcp/v3-harness-tools.ts";

// Test-only child. The private parent sends metadata snapshots, never authority or commands.
// There is no path from a JSON-RPC handler to the parent, helper, signer, database or mock.
if (!process.connected || !process.send || process.argv.length !== 2) {
  throw new Error("This fixture requires the test parent's IPC channel");
}

type Snapshot = { [K in keyof LocalReviewStatusPorts]: ReturnType<LocalReviewStatusPorts[K]> };
let current: { reviewId: string; status: Snapshot } | undefined;
process.on("message", (message: NonNullable<typeof current>) => {
  current = message;
  process.send!({ received: true });
});
function reader<K extends keyof Snapshot>(source: K): LocalReviewStatusPorts[K] {
  return ((binding: Parameters<LocalReviewStatusPorts[K]>[0]) =>
    binding.scope === LOCAL_REVIEW_FIXTURE_SCOPE && current?.reviewId === binding.reviewId
      ? current.status[source] : null) as LocalReviewStatusPorts[K];
}
const syntheticStatusPorts: LocalReviewStatusPorts = {
  verifier: reader("verifier"), lease: reader("lease"), issuer: reader("issuer"),
  broker: reader("broker"), relay: reader("relay"),
};
const exit = await serveV3HarnessStdio(process.stdin, process.stdout, { optIn: true, syntheticStatusPorts });
if (process.connected) process.disconnect?.();
if (exit !== "eof") process.exitCode = 1;
