import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectCompiledGateShim } from "../../src/supervision/install/gate-doctor.ts";
import { GATE_HOOK_BYTES, runAlignGateHook, type GatePolicy } from "../../src/supervision/hooks/align-hook.ts";

const pkg = fileURLToPath(new URL("../../", import.meta.url));
const binary = join(pkg, "dist/bin/align-gate-shim");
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
  const dir = mkdtempSync(join(tmpdir(), "align-gate-shim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, "policy.json");
  const run = (bytes: Buffer, path: string) => {
    const result = spawnSync(binary, [], { input: bytes, encoding: "utf8", env: { ALIGN_GATE_POLICY_FILE: path }, timeout: 2_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    return result;
  };
  const parity = (bytes: Buffer, policy: GatePolicy | undefined, label?: string) => {
    const expected = runAlignGateHook(bytes, { resolvePolicy: () => policy, record: () => {} });
    if (policy) writeFileSync(policyPath, JSON.stringify(policy), { mode: 0o600 });
    assert.equal(run(bytes, policy ? policyPath : "").stdout, expected, label);
  };
  const mode = "enforce" as const;
  const planning = { mode, constrainedArtifactWrite: { toolCallId: "fixture-call", path: "notes.md" } };
  const routing = { mode, nativeDelegationTools: ["delegate_fixture"] };
  const scope = { workstream_id: "ws_plan", budget_epoch: 1 };
  const budget = { mode, scope, now: 200, maxAge: 10, managedLaunchTools: ["launch_fixture"] };
  const snapshot = { ...scope, as_of: 200, hard_budget_micros: 100,
    spend: { quality: "metered_only" as const, metered_micros: 50, estimated_micros: 0, unpriced_requests: 0, evidence_through: 195 } };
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
  for (const s of [null, snapshot, { ...snapshot, spend: { ...snapshot.spend, metered_micros: 100 } }, { ...snapshot, as_of: 180 }, { ...snapshot, budget_epoch: 2 }]) {
    parity(input("launch_fixture"), { budget: { ...budget, snapshot: s } });
  }
  for (const command of ["pwd && cat 'fixture-notes.md'", "cat fixture-notes.md.old", "cat $FIXTURE_FILE"]) {
    parity(input("run_command", { CommandLine: command }), { mustNot });
    parity(input("run_command", { CommandLine: command }), { mustNot: { mode, rules: [...mustNot.rules, { tool: "run_command" }] } });
  }
  for (const malformed of [Buffer.from("{"), Buffer.from([255]), Buffer.alloc(GATE_HOOK_BYTES + 1), Buffer.from("null"), Buffer.from("{}")]) parity(malformed, { routing });
  parity(input("delegate_fixture"), undefined);
  assert.equal(run(input("delegate_fixture"), join(dir, "missing")).stdout, "");
  writeFileSync(policyPath, "malformed");
  assert.equal(run(input("delegate_fixture"), policyPath).stdout, "");
  const alias = join(dir, "alias");
  writeFileSync(policyPath, JSON.stringify({ routing }));
  symlinkSync(policyPath, alias);
  assert.equal(run(input("delegate_fixture"), alias).stdout, "");
});
