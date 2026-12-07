// Live synthetic allow + fail-closed deny probe runner for `align doctor` and adapter verification.
// Spawns the real compiled hook.js against an isolated temporary ALIGN_HOME so real user state is never touched.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../../shared/fsx.ts";
import { layout, localId } from "../../shared/layout.ts";
import type { BuiltinHarnessId, DoctorCheck } from "../types.ts";

export interface SyntheticProbeSpec {
  readonly harness: BuiltinHarnessId;
  readonly preToolEvent: string;
  readonly sessionId: string;
  readonly payload: Record<string, unknown>;
  readonly assertAllow: (stdout: string, exitCode: number) => string | null;
  readonly assertDeny: (stdout: string, stderr: string, exitCode: number) => string | null;
}

export interface SyntheticProbeResult {
  readonly allowOk: boolean;
  readonly denyOk: boolean;
  readonly allowMs: number;
  readonly denyMs: number;
  readonly detail: string;
}

function runOne(
  nodePath: string,
  hookJs: string,
  harness: BuiltinHarnessId,
  event: string,
  payload: Record<string, unknown>,
  alignHome: string,
  supervisionHome: string,
): { stdout: string; stderr: string; exitCode: number; ms: number } {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(nodePath, [hookJs, harness, event], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 5_000,
    env: {
      ...process.env,
      ALIGN_HOME: alignHome,
      ALIGN_SUPERVISION_HOME: supervisionHome,
      ALIGN_NO_AUTOSTART: "1",
      ALIGN_NO_SYNC: "1",
    },
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    exitCode: r.status ?? -1,
    ms,
  };
}

/** Run live allow + fail-closed deny synthetic probes against an isolated temp ALIGN_HOME. */
export function runSyntheticHookProbe(
  nodePath: string,
  hookJs: string,
  spec: SyntheticProbeSpec,
): SyntheticProbeResult {
  if (!fs.existsSync(hookJs)) {
    return { allowOk: false, denyOk: false, allowMs: 0, denyMs: 0, detail: `hook runtime missing at ${hookJs}` };
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `align-probe-${spec.harness}-`));
  const probeHome = path.join(tmpRoot, "align");
  const probeSup = path.join(tmpRoot, "sup");
  try {
    fs.mkdirSync(probeHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(probeSup, { recursive: true, mode: 0o700 });

    // 1. Allow probe (no latch)
    const allow = runOne(nodePath, hookJs, spec.harness, spec.preToolEvent, spec.payload, probeHome, probeSup);
    const allowErr = spec.assertAllow(allow.stdout, allow.exitCode);

    // 2. Fail-closed deny probe (drop synthetic stop latch for this exact session)
    const lid = localId(spec.harness, spec.sessionId);
    writeJsonAtomic(layout.latch(probeHome, lid), {
      v: 1,
      stopped: true,
      directive_id: "dir_probe_synthetic",
      seq: 1,
      at: new Date().toISOString(),
    });
    const deny = runOne(nodePath, hookJs, spec.harness, spec.preToolEvent, spec.payload, probeHome, probeSup);
    const denyErr = spec.assertDeny(deny.stdout, deny.stderr, deny.exitCode);

    const allowOk = allowErr === null;
    const denyOk = denyErr === null;
    const detail = allowOk && denyOk
      ? `allow ${allow.ms.toFixed(0)} ms, fail-closed deny ${deny.ms.toFixed(0)} ms`
      : [allowErr ? `allow failed: ${allowErr}` : null, denyErr ? `deny failed: ${denyErr}` : null].filter(Boolean).join("; ");

    return { allowOk, denyOk, allowMs: allow.ms, denyMs: deny.ms, detail };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export function probeToDoctorCheck(harness: BuiltinHarnessId, res: SyntheticProbeResult): DoctorCheck {
  if (res.allowOk && res.denyOk) {
    const level = res.allowMs > 150 || res.denyMs > 150 ? "warn" : "ok";
    return { level, name: `${harness} probe`, detail: res.detail };
  }
  return { level: "fail", name: `${harness} probe`, detail: res.detail };
}
