import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GATE_SHIM_PATH, inspectCompiledGateShim } from "../../src/supervision/install/gate-doctor.ts";
import { GATE_HOOK_BYTES, runAlignGateHook, type GatePolicy, type GateRecord } from "../../src/supervision/hooks/align-hook.ts";

import { GATE_FIXTURE_SNAPSHOT, makeGateFixtureDirectory, publishFixtureGateSnapshot } from "../../src/supervision/install/gate-install.ts";

const binding = { session: "fixture-conversation", call: "fixture-call", tool: "delegate_fixture", epoch: 3, workstream_id: "ws_plan" };
const fixtureEnv = (dir: string) => ({ ALIGN_GATE_FIXTURE_DIR: dir, ALIGN_GATE_EXPECTED_SESSION: binding.session,
  ALIGN_GATE_EXPECTED_CALL: binding.call, ALIGN_GATE_EXPECTED_EPOCH: String(binding.epoch), ALIGN_GATE_EXPECTED_WORKSTREAM: binding.workstream_id });
const pkg = fileURLToPath(new URL("../../", import.meta.url));
const binary = join(pkg, GATE_SHIM_PATH);
const required = process.env.ALIGN_GATE_SHIM_REQUIRED === "1";
const skip = !required && !existsSync(binary) && "run npm run build:gate-shim to check the optional native preview";
const input = (name: string, args: object = {}, hookEventName = "PreToolUse") => Buffer.from(JSON.stringify({
  hookEventName, conversationId: "fixture-conversation", toolCall: { name, id: "fixture-call", args },
}));

const readOnly = [
  "pwd", "pwd -P", "ls", "ls -la docs", "ls -a -- '-notes'", "ls -d examples",
  "cat README.md", "cat -n 'docs/Getting Started.md'", 'cat "docs/Team Notes.md"',
  "head -n 20 README.md", "tail -n 20 docs/examples.txt", "head -c 100 settings.json",
  "wc -l README.md", "wc -c ./settings.json", "basename ./docs/README.md", "dirname ./docs/README.md",
  "grep -n 'Example' docs/index.md", "grep -F 'a | b' README.md", 'grep -F "old > new" README.md', "rg --files docs",
  "rg -n -F 'mode' ./settings.json", "rg --no-heading --line-number 'option' docs", "rg -i -l examples docs",
  "git --no-optional-locks status --short --branch", "git ls-files --cached -- docs", "git log --no-ext-diff --no-textconv --oneline -4",
  "git rev-parse --show-toplevel", "git rev-parse --short HEAD", "git diff --no-ext-diff --no-textconv --stat",
  "git diff --no-textconv --no-ext-diff --cached -- docs", "cat README.md | head -n 5",
  "pwd && ls docs", "ls docs || pwd", "pwd; ls # directory list\ncat README.md", "ls\n\ncat README.md",
  "   cat ./docs/index.md\t |\t wc -l # line count", 'grep -F ">" README.md', "cat 'README.md' | wc -l",
];

test("native preview matches TypeScript stdout on bounded synthetic gate inputs", { skip }, t => {
  assert.equal(inspectCompiledGateShim(pkg).level, "ok");
  const dir = makeGateFixtureDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, GATE_FIXTURE_SNAPSHOT);
  const parity = (bytes: Buffer, policy: GatePolicy | undefined, label?: string) => {
    const records: GateRecord[] = [];
    const expected = runAlignGateHook(bytes, { resolvePolicy: () => policy, record: record => records.push(record) });
    let tool = binding.tool;
    try { tool = JSON.parse(bytes.toString("utf8"))?.toolCall?.name ?? tool; } catch { /* use the default for invalid events */ }
    if (policy) publishFixtureGateSnapshot(dir, { ...binding, tool }, policy, 60_000);
    try {
      const result = run(bytes, policy ? fixtureEnv(dir) : {});
      assert.deepEqual([result.stdout, result.stderr], [expected, records.flatMap(r => r.status === "degraded" ? [`align-gate-preview: ${r.code}\n`] : []).join("")], label);
    } finally { if (policy) unlinkSync(policyPath); }
  };
  const mode = "enforce" as const;
  const planning = { mode, constrainedArtifactWrite: { toolCallId: "fixture-call", path: "notes.md" } };
  const routing = { mode, nativeDelegationTools: ["delegate_fixture"] };
  const scope = { workstream_id: "ws_plan", budget_epoch: 1 };
  const now = Date.now();
  const budget = { mode, scope, now, maxAge: 60_000, managedLaunchTools: ["launch_fixture"] };
  const snapshot = { ...scope, as_of: now, hard_budget_micros: 100,
    spend: { quality: "metered_only" as const, metered_micros: 50, estimated_micros: 0, unpriced_requests: 0, evidence_through: now - 5 } };
  const mustNot = { mode, rules: [{ tool: "run_command", argvPrefix: ["cat", "fixture-notes.md"] }] };
  for (const command of [...readOnly, "cat 'café.md'", "cat $FIXTURE_FILE", "ls |", "cat < README.md", "git status", "ls --fixture-other", "cat *.md", "", "cat " + "a".repeat(16_380), "cat " + "a".repeat(16_381), Array(64).fill("ls").join(" | "), Array(65).fill("ls").join(" | ")]) {
    parity(input("run_command", { CommandLine: command }), { planning }, command.length < 200 ? command : "bounded shell input");
  }
  for (const bytes of [input("delegate_fixture"), input("view_file"), input("delegate_fixture", {}, "PostToolUse")]) {
    parity(bytes, { routing });
    parity(bytes, { routing: { ...routing, mode: "observe" }, planning });
  }
  for (const args of [{ Path: "notes.md", Content: "draft" }, { Path: "notes.md", Content: "draft", Overwrite: true }, { Path: "other.md", Content: "draft" }]) {
    parity(input("write_file", args), { planning });
  }
  for (const s of [null, snapshot, { ...snapshot, spend: { ...snapshot.spend, metered_micros: 100 } }, { ...snapshot, as_of: now - 60_001 }, { ...snapshot, budget_epoch: 2 }]) {
    parity(input("launch_fixture"), { budget: { ...budget, snapshot: s } });
  }
  for (const scope of [undefined, null, {}, { workstream_id: ["ws_plan"], budget_epoch: 1 }, { workstream_id: "ws_plan", budget_epoch: 0 }]) {
    for (const s of [null, snapshot]) {
      parity(input("launch_fixture"), { budget: { ...budget, scope, snapshot: s } } as GatePolicy, "invalid scope is a fault, not missing evidence");
    }
  }
  for (const command of ["pwd && cat 'fixture-notes.md'", "cat fixture-notes.md.old", "cat $FIXTURE_FILE"]) {
    parity(input("run_command", { CommandLine: command }), { mustNot });
    parity(input("run_command", { CommandLine: command }), { mustNot: { mode, rules: [...mustNot.rules, { tool: "run_command" }] } });
  }
  for (const malformed of [Buffer.from("{"), Buffer.from([255]), Buffer.alloc(GATE_HOOK_BYTES + 1), Buffer.from("null"), Buffer.from("{}")]) parity(malformed, { routing });
  parity(input("delegate_fixture"), undefined);
});

function run(bytes: Buffer, env: NodeJS.ProcessEnv) {
  const result = spawnSync(binary, [], { input: bytes, encoding: "utf8", env, timeout: 2_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  return result;
}

test("native resolver requires private current policy and independent call binding", { skip }, t => {
  const dir = makeGateFixtureDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = input(binding.tool);
  const env = fixtureEnv(dir);
  const policy: GatePolicy = { routing: { mode: "enforce", nativeDelegationTools: [binding.tool] } };
  function fault(overrides: NodeJS.ProcessEnv = {}, stdin = bytes) {
    const { stdout, stderr } = run(stdin, { ...env, ...overrides });
    assert.deepEqual([stdout, stderr], ["", "align-gate-preview: internal_error\n"]);
  }
  fault(); // No published snapshot.
  const file = publishFixtureGateSnapshot(dir, binding, policy, 60_000);
  assert.equal(JSON.parse(run(bytes, env).stdout).decision, "deny");
  fault({ ALIGN_GATE_EXPECTED_SESSION: "fixture-other" });
  fault({ ALIGN_GATE_EXPECTED_CALL: "fixture-other" });
  fault({ ALIGN_GATE_EXPECTED_EPOCH: "4" });
  fault({ ALIGN_GATE_EXPECTED_WORKSTREAM: "ws_other" });
  fault({}, input("view_file"));
  assert.equal(run(bytes, { ALIGN_GATE_POLICY_FILE: file }).stdout, ""); // Legacy arbitrary path ignored.
  unlinkSync(file);
  const past = Date.now() - 120_000;
  const expired = { version: 1, ...binding, issued_at: past, expires_at: past + 60_000, policy };
  writeFileSync(file, JSON.stringify(expired), { flag: "wx", mode: 0o400 });
  fault();
  unlinkSync(file);
  writeFileSync(file, "malformed", { flag: "wx", mode: 0o400 });
  fault();
  unlinkSync(file);
  writeFileSync(file, JSON.stringify(expired), { flag: "wx", mode: 0o600 });
  fault();
  unlinkSync(file);
  const alias = join(dir, "other.fixture.json");
  writeFileSync(alias, JSON.stringify(expired), { flag: "wx", mode: 0o400 });
  symlinkSync(alias, file);
  fault();
});
