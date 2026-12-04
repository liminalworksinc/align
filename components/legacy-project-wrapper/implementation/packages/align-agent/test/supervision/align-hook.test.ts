import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { evaluateManagedBudget, GATE_HOOK_BYTES, isGateWorkstreamId, runAlignGateHook, type BudgetSnapshot, type GatePolicy, type GateRecord } from "../../src/supervision/hooks/align-hook.ts";
import { classifyGateShell, GATE_SHELL_BYTES, GATE_SHELL_STAGES } from "../../src/supervision/hooks/gate-shell.ts";
import { inspectStagedGatePlugin } from "../../src/supervision/install/gate-doctor.ts";

const scope = { workstream_id: "ws_plan", budget_epoch: 1 };
const now = 200;
const snapshot: BudgetSnapshot = {
  ...scope, hard_budget_micros: 100, as_of: now,
  spend: { quality: "metered_only", metered_micros: 50, estimated_micros: 0, unpriced_requests: 0, evidence_through: 195 },
};
const budget = { mode: "enforce" as const, managedLaunchTools: ["launch_fixture"], scope, snapshot: null, now, maxAge: 10 };
const planning = { mode: "enforce" as const };
const input = (name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
  hookEventName: "PreToolUse", conversationId: "fixture-conversation", toolCall: { name, id: "fixture-call", args }, ...extra,
}));
function invocation(bytes: Uint8Array, policy?: GatePolicy) {
  const events: GateRecord[] = [];
  const output = runAlignGateHook(bytes, { resolvePolicy: () => policy, record: e => events.push(e) });
  return { output, events };
}
function onlyDenial(output: string) {
  const { decision, reason, ...other } = JSON.parse(output);
  assert.deepEqual({ decision, other }, { decision: "deny", other: {} });
  assert.equal(typeof reason, "string");
}

test("routine, non-pre-tool, no policy, and observer results have zero stdout", () => {
  const route = { routing: { mode: "observe" as const, nativeDelegationTools: ["delegate_fixture"] } };
  assert.deepEqual(invocation(input("delegate_fixture", {}, { policy: route })), { output: "", events: [] });
  assert.deepEqual(invocation(input("delegate_fixture", {}, { hookEventName: "PostToolUse" }), route), { output: "", events: [] });
  assert.deepEqual(invocation(input("view_file"), { planning }), { output: "", events: [] });
  assert.deepEqual(invocation(input("delegate_fixture"), route), {
    output: "", events: [{ gate: "routing", status: "would_deny", code: "native_delegation" }],
  });
});

test("routing, planning, budget, must-not run in order; observation cannot mask enforcement", () => {
  const tool = "launch_fixture";
  const routing = { mode: "enforce" as const, nativeDelegationTools: [tool] };
  const mustNot = { mode: "enforce" as const, rules: [{ tool }] };
  for (const [policy, expected] of [
    [{ routing, planning, budget, mustNot }, ["routing"]],
    [{ routing: { ...routing, mode: "observe" }, planning, budget, mustNot }, ["routing", "planning"]],
    [{ budget, mustNot }, ["budget"]],
    [{ budget: { ...budget, mode: "observe" }, mustNot }, ["budget", "must_not"]],
    [{ budget: { ...budget, snapshot }, mustNot }, ["must_not"]],
  ] satisfies [GatePolicy, string[]][]) {
    const { output, events } = invocation(input(tool), policy);
    onlyDenial(output);
    assert.deepEqual(events.map(e => "gate" in e ? e.gate : null), expected);
    assert.equal(events.at(-1)?.status, "denied");
    assert.ok(events.slice(0, -1).every(e => e.status === "would_deny"));
  }
  assert.deepEqual(invocation(input("delegate_fixture"), { routing }), { output: "", events: [] });
});

test("planning is conservative; confined artifact exception binds the exact call and path", () => {
  const policy = { planning: { ...planning, constrainedArtifactWrite: { toolCallId: "fixture-call", path: "artifacts/notes.md" } } };
  assert.equal(invocation(input("write_file", { Path: "artifacts/notes.md", Content: "draft" }), policy).output, "");
  assert.equal(invocation(input("run_command", { CommandLine: "cat README.md | head -n 5", IsDaemon: false }), policy).output, "");
  for (const bytes of [
    input("unknown_fixture_tool"),
    input("run_command", { CommandLine: "ls", IsDaemon: true }),
    input("run_command", { CommandLine: "ls", UnknownFixtureOption: true }),
    input("run_command", { CommandLine: "cat $FIXTURE_FILE" }),
    input("write_file", { Path: "artifacts/different.md", Content: "draft" }),
    input("write_file", { Path: "artifacts/notes.md", Content: "draft", Overwrite: true }),
    input("write_file", {}, { toolCall: { name: "write_file", id: "different-call", args: { Path: "artifacts/notes.md", Content: "draft" } } }),
  ]) {
    const { output, events } = invocation(bytes, policy);
    onlyDenial(output);
    assert.deepEqual(events, [{ gate: "planning", status: "denied", code: "planning_read_only" }]);
  }
});

// Identified read-only inspection corpus for benign documentation/config work.
// The cases are lexical inputs only; no command in the corpus is executed.
const readOnlyCorpus = [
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

test("bounded shell classifier recognizes all identified inspection corpus cases", () => {
  for (const command of readOnlyCorpus) {
    assert.equal(classifyGateShell(command).kind, "read_only", command);
    assert.equal(invocation(input("run_command", { CommandLine: command }), { planning }).output, "", command);
  }
  assert.equal(readOnlyCorpus.length, 38);
});

test("unknown, opaque, redirected and over-bound shell input is never proven read-only", () => {
  for (const command of [
    "unknown_fixture_reader README.md", "cat $FIXTURE_FILE", "cat *.md", "ls |", "ls &", "(ls)",
    "cat 'README.md", "cat README.md > scratch-notes.md", "cat < README.md", "ls --fixture-unknown",
    "git status --short", "git diff --stat", "git help status", "env cat README.md", "printf 'preview'", "",
  ]) assert.notEqual(classifyGateShell(command).kind, "read_only", command);
  assert.equal(classifyGateShell("cat '" + "é".repeat(9000) + "'").kind, "unavailable");
  const byteBound = "cat " + "a".repeat(GATE_SHELL_BYTES - 4);
  assert.equal(classifyGateShell(byteBound).kind, "read_only");
  assert.deepEqual(classifyGateShell(byteBound + "a"), { kind: "unavailable", reason: "size" });
  const stageBound = Array(GATE_SHELL_STAGES).fill("ls").join(" | ");
  assert.equal(classifyGateShell(stageBound).kind, "read_only");
  assert.deepEqual(classifyGateShell(stageBound + " | ls"), { kind: "unavailable", reason: "stages" });
});

test("metered budget refuses unknown, partial, stale, mismatched and malformed evidence", () => {
  assert.equal(evaluateManagedBudget(scope, snapshot, now, 10), "under_metered_threshold");
  const withSpend = (spend: Partial<BudgetSnapshot["spend"]>) => ({ ...snapshot, spend: { ...snapshot.spend, ...spend } });
  assert.equal(evaluateManagedBudget(scope, withSpend({ metered_micros: 100 }), now, 10), "budget_threshold_reached");
  assert.equal(evaluateManagedBudget(scope, withSpend({ metered_micros: 101 }), now, 10), "budget_threshold_reached");
  for (const item of [null, { ...snapshot, workstream_id: "ws_other" }, { ...snapshot, budget_epoch: 2 },
    { ...snapshot, as_of: now + 1 }, { ...snapshot, as_of: now - 11 }, { ...snapshot, hard_budget_micros: 0 },
    withSpend({ metered_micros: null }), withSpend({ metered_micros: 0.5 }), withSpend({ quality: "partial" }),
    withSpend({ quality: "unknown" }), withSpend({ estimated_micros: 1 }), withSpend({ unpriced_requests: 1 }),
    withSpend({ evidence_through: now + 1 }), withSpend({ evidence_through: now - 11 }), withSpend({ evidence_through: null }),
  ]) assert.equal(evaluateManagedBudget(scope, item, now, 10), "budget_unavailable");
  assert.equal(invocation(input("launch_fixture"), { budget: { ...budget, snapshot } }).output, "");
  assert.equal(invocation(input("view_file"), { budget }).output, "");
});

test("workstream scope is ASCII, noncoercing, and limited to the local 96-byte ID", () => {
  assert.equal(isGateWorkstreamId("ws_" + "a".repeat(93)), true);
  for (const id of ["ws_" + "a".repeat(94), "ws_é", "ws_", ["ws_plan"], null]) assert.equal(isGateWorkstreamId(id), false);
});

test("must-not compares exact literal argv and never discloses arguments or rule contents", () => {
  const mustNot = { mode: "enforce" as const, rules: [{ tool: "run_command", argvPrefix: ["cat", "fixture-notes.md"] }] };
  const { output, events } = invocation(input("run_command", { CommandLine: "pwd && cat 'fixture-notes.md'" }), { mustNot });
  onlyDenial(output);
  assert.deepEqual(events, [{ gate: "must_not", status: "denied", code: "deterministic_rule" }]);
  assert.doesNotMatch(output, /fixture-notes/);
  assert.equal(invocation(input("run_command", { CommandLine: "cat fixture-notes.md.old" }), { mustNot }).output, "");
});

test("unavailable argv cannot confirm a clean exact-prefix result or mask an exact-tool restriction", () => {
  const bytes = input("run_command", { CommandLine: "cat $FIXTURE_FILE" });
  const rule = { tool: "run_command", argvPrefix: ["cat", "notes.md"] };
  const mode = "enforce" as const;
  const degraded = { status: "degraded", code: "rule_input_unavailable" };
  assert.deepEqual(invocation(bytes, { mustNot: { mode, rules: [rule] } }), { output: "", events: [degraded] });
  const exact = invocation(bytes, { mustNot: { mode, rules: [rule, { tool: "run_command" }] } });
  onlyDenial(exact.output);
  assert.deepEqual(exact.events, [degraded, { gate: "must_not", status: "denied", code: "deterministic_rule" }]);
});

test("bad input and internal errors degrade with no context and static health codes", () => {
  for (const bytes of [Buffer.from("{"), Buffer.from([255]), Buffer.alloc(GATE_HOOK_BYTES + 1), input("view_file", {}, { conversationId: 1 })]) {
    assert.deepEqual(invocation(bytes), { output: "", events: [{ status: "degraded", code: "invalid_input" }] });
  }
  const events: GateRecord[] = [];
  assert.equal(runAlignGateHook(input("view_file"), {
    resolvePolicy: () => { throw new Error("fixture-private-diagnostic"); }, record: e => events.push(e),
  }), "");
  assert.deepEqual(events, [{ status: "degraded", code: "internal_error" }]);
  const faultRecords: GateRecord[] = [];
  onlyDenial(runAlignGateHook(input("fixture_tool"), {
    resolvePolicy: () => ({ planning, routing: { mode: "observe", nativeDelegationTools: ["fixture_tool"] } }),
    record: event => {
      faultRecords.push(event);
      if (event.status !== "degraded") throw new Error("fixture sink unavailable");
    },
  }));
  assert.deepEqual(faultRecords.map(r => r.status), ["would_deny", "degraded", "denied", "degraded"]);
});

test("staged plugin is disabled, partial or changed bundles fail doctor, and no output is injected", t => {
  const pkg = fileURLToPath(new URL("../../", import.meta.url));
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "align-preview-test-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  for (const name of ["dist", "plugins/align-gate-preview", "scripts/stage-gate-plugin.mjs", "package.json"]) {
    fs.cpSync(path.join(pkg, name), path.join(scratch, name), { recursive: true });
  }
  const label = "test";
  const root = path.join(scratch, "dist", "fixture-plugins", label, "align-gate-preview");
  const cmd = (verb: string) => spawnSync(process.execPath, ["scripts/stage-gate-plugin.mjs", verb, label], { cwd: scratch, encoding: "utf8" });
  const stage = cmd("stage");
  assert.equal(stage.status, 0, stage.stderr);
  assert.equal(cmd("stage").status, 1, "existing bundle must not be replaced");
  assert.deepEqual(inspectStagedGatePlugin(root).map(c => c.level), ["ok", "ok", "ok", "action"]);
  assert.equal(cmd("doctor").status, 0);
  const cli = (bytes: Buffer) => spawnSync(process.execPath, ["./runtime/supervision/hooks/gate-preview.js"], { cwd: root, encoding: "utf8", input: bytes });
  const empty = cli(input("run_command", { CommandLine: "ls docs" }));
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [0, "", ""]);
  const invalid = cli(Buffer.from("not hook JSON"));
  assert.deepEqual([invalid.status, invalid.stdout, invalid.stderr], [0, "", "align-gate-preview: invalid_input\n"]);
  fs.writeFileSync(path.join(root, "mcp_config.json"), "{}");
  assert.deepEqual(inspectStagedGatePlugin(root).map(c => c.level), ["ok", "fail", "ok", "action"]);
  fs.unlinkSync(path.join(root, "mcp_config.json"));
  fs.writeFileSync(path.join(root, "hooks.json"), "{}");
  assert.deepEqual(inspectStagedGatePlugin(root).map(c => c.level), ["ok", "fail", "ok", "action"]);
  assert.equal(cmd("doctor").status, 1);
});
