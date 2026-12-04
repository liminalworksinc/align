// Repository-staged plugin preview. There is deliberately no live policy resolver,
// DB, harness state, daemon or network access in the packaged process.
import { GATE_HOOK_BYTES, runAlignGateHook, type GateRecord } from "./align-hook.ts";

const report = (event: GateRecord) => {
  if (event.status === "degraded") process.stderr.write(`align-gate-preview: ${event.code}\n`);
};

try {
  const buffers: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += (chunk as Buffer).length;
    if (length > GATE_HOOK_BYTES) {
      report({ status: "degraded", code: "invalid_input" });
      break;
    }
    buffers.push(chunk as Buffer);
  }
  if (length <= GATE_HOOK_BYTES) {
    runAlignGateHook(Buffer.concat(buffers, length), { resolvePolicy: () => undefined, record: report });
  }
} catch {
  try { report({ status: "degraded", code: "internal_error" }); } catch { /* no hook context */ }
}
