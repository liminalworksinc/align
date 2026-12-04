import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { GATE_SHIM_PATH } from "../../../src/supervision/install/gate-doctor.ts";
import { makeGateFixtureDirectory, publishFixtureGateSnapshot } from "../../../src/supervision/install/gate-install.ts";
import { fileURLToPath } from "node:url";
import { runAlignGateHook, type GateDependencies } from "../../../src/supervision/hooks/align-hook.ts";

const iterations = 1_000;
const input = Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", conversationId: "fixture-benchmark",
  toolCall: { id: "call-bench", name: "run_command", args: { CommandLine: "cat README.md | head -n 5" } } }));
const deps: GateDependencies = {
  resolvePolicy: () => ({
    routing: { mode: "enforce", nativeDelegationTools: ["delegate_fixture"] },
    planning: { mode: "enforce" },
    budget: { mode: "enforce", managedLaunchTools: ["launch_fixture"], scope: { workstream_id: "ws_bench", budget_epoch: 1 }, snapshot: null, now: 1, maxAge: 1 },
    mustNot: { mode: "enforce", rules: [{ tool: "run_command", argvPrefix: ["cat", "fixture-private.md"] }] },
  }), record: () => assert.fail("unexpected fixture finding"),
};
const denyInput = Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", conversationId: "fixture-benchmark",
  toolCall: { id: "call-deny", name: "delegate_fixture", args: {} } }));
const denyOutput = runAlignGateHook(denyInput, { ...deps, record: () => {} });
const percentile = (times: number[], percent: number) => times[Math.ceil(times.length * percent) - 1];
function check(times: number[], label: string) {
  times.sort((a, b) => a - b);
  const p95 = percentile(times, 0.95);
  const p99 = percentile(times, 0.99);
  console.log(`${label}: ${times.length} invocations, p95=${p95.toFixed(3)} ms, p99=${p99.toFixed(3)} ms`);
  assert.ok(p95 < 35 && p99 < 50, `budget exceeded (${p95}, ${p99} ms)`);
}

test("1,000 four-gate in-process fixture invocations", () => {
  const times = Array.from({ length: iterations }, () => {
    const start = performance.now();
    const output = runAlignGateHook(input, deps);
    const ms = performance.now() - start;
    assert.equal(output, "");
    return ms;
  });
  check(times, "checked core");
});

test("1,000 cold process invocations through the built plugin preview entrypoint", {
  skip: process.env.ALIGN_GATE_COLD_BENCH !== "1" && "set ALIGN_GATE_COLD_BENCH=1 to check the disabled preview's cold-start target",
}, () => {
  const cli = fileURLToPath(new URL("../../../dist/supervision/hooks/gate-preview.js", import.meta.url));
  const times = Array.from({ length: iterations }, () => {
    const start = performance.now();
    const result = spawnSync(process.execPath, [cli], { input, encoding: "utf8", timeout: 1_000 });
    const ms = performance.now() - start;
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
    return ms;
  });
  check(times, "cold preview (no policy resolver)");
});

test("1,000 cold compiled preview calls with a private four-gate snapshot", {
  skip: process.env.ALIGN_GATE_SHIM_COLD_BENCH !== "1" && "set ALIGN_GATE_SHIM_COLD_BENCH=1 after building the native preview",
}, t => {
  const cli = join(fileURLToPath(new URL("../../../", import.meta.url)), GATE_SHIM_PATH);
  const envForCall = (call: string, tool: string) => {
    const dir = makeGateFixtureDirectory();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binding = { session: "fixture-benchmark", call, tool, epoch: 1, workstream_id: "ws_bench" };
    publishFixtureGateSnapshot(dir, binding, deps.resolvePolicy({ conversationId: binding.session, toolCallId: call, tool })!, 60_000);
    return { ALIGN_GATE_FIXTURE_DIR: dir, ALIGN_GATE_EXPECTED_SESSION: binding.session, ALIGN_GATE_EXPECTED_CALL: call,
      ALIGN_GATE_EXPECTED_EPOCH: String(binding.epoch), ALIGN_GATE_EXPECTED_WORKSTREAM: binding.workstream_id };
  };
  const regularEnv = envForCall("call-bench", "run_command");
  const denyEnv = envForCall("call-deny", "delegate_fixture");
  const times = Array.from({ length: iterations }, (_, i) => {
    // Exercise both the normal read-only path and a covered deny-only decision.
    const denied = i % 10 === 0;
    const bytes = denied ? denyInput : input;
    const start = performance.now();
    const result = spawnSync(cli, [], { input: bytes, env: denied ? denyEnv : regularEnv, encoding: "utf8", timeout: 1_000 });
    const ms = performance.now() - start;
    assert.ifError(result.error);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, denied ? denyOutput : "", ""]);
    return ms;
  });
  check(times, "cold compiled preview (four gates configured)");
});
