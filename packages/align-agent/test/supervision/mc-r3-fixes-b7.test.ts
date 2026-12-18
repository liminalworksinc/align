// Final review round 3, fix batch 7: PowerShell on Windows read by every checker (R3-41): Invoke-Expression and iex,
// the script blocks of ForEach-Object, Where-Object, Invoke-Command and Start-Job, and backtick escapes inside a word;
// and the PowerShell writers that name their file by a parameter, with `sc` read as Service Control when it runs a
// service verb (R3-60). The mode capabilities, destructiveShell, classifyOutbound, nestedCommands and the Proof Gate
// (evaluateGate) each read the same table. Pure string tables and a temp ledger: nothing here runs a command, and none
// of it was run on a Windows machine. Every repository, folder, home, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { capabilitiesOf, modeVerdict, type Capability, type ModeRow } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, type ToolCallView } from "../../src/supervision/engine/outbound.ts";
import { nestedCommands } from "../../src/supervision/engine/shell-unwrap.ts";
import { optionWrites, psWriterRun, scService } from "../../src/supervision/engine/tree-writers.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";

const WIN_REPO = "C:\\work\\relay";
const WIN_HOME = "C:\\Users\\dev";
const DCTX = { cwd: WIN_REPO, repo_root: WIN_REPO, home: WIN_HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, platform: "win32" } as DestructiveContext;
const STRICT = { mode: "design_only", allow_docs: 0, protect_main: 1 } as unknown as ModeRow;

/** A shell call from a Codex session on Windows, as the hook sees it. */
function view(command: string): ToolCallView {
  return { harness: "codex", flavor: "codex", tool_name: "shell", tool_input: { command }, cwd: WIN_REPO, items: normalizeTool("Bash", { command }, WIN_REPO).items };
}
/** What the mode guard reads one call as on win32: its outbound calls go in, as mission-guard.ts passes them. */
function winCaps(command: string, branch = "feature"): string[] {
  const v = view(command);
  return [...capabilitiesOf(v.items, classifyOutbound(v), { git_branch: branch, cwd: WIN_REPO, repo_root: WIN_REPO, home: WIN_HOME, platform: "win32" })].sort();
}
const pushes = (command: string): boolean => classifyOutbound(view(command)).some((c) => c.operation === "git_push");

// The Proof Gate: a code edit, a passing run of the check at +5 min and the command under test at +7 min, each in a
// workstream of its own.
const GATE_REPO = "C:\\work\\relay-refactor";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-b7-${++gateN}@main`;
  const row = { session_id: "ses_synthetic_b7_gate", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}\\src\\relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: "npm test", exit_code: 0, cmd_prefix: "npm test", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_synthetic_b7_gate", workstream_id: ws, mission_id: null, verify_cmd: "npm test", agent_id: null, harness: "codex", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

// ---- R3-41: Invoke-Expression, script blocks and backtick escapes ---------------------------------------------------------

test("R3-41: Invoke-Expression (iex) runs its string, given as a word, as -Command or on the pipeline: pushes, deletes and commits in it are read", () => {
  for (const command of [
    "iex 'git push origin main'", "Invoke-Expression 'git push origin main'", "IEX \"git push origin main\"", "iex -Command 'git push origin main'",
    "Invoke-Expression -C:'git push origin main'", "'git push origin main' | iex", "echo 'git push origin main' | Invoke-Expression",
  ]) {
    assert.ok(pushes(command), `outbound: ${command}`);
    assert.ok(winCaps(command).includes("push"), `caps: ${command}`);
  }
  for (const command of ["Invoke-Expression \"Remove-Item -Recurse -Force C:\\Users\\dev\"", "powershell -c \"iex 'Remove-Item -Recurse -Force C:\\Users\\dev'\""]) {
    assert.ok(destructiveShell(command, DCTX).length > 0, command);
    assert.ok(winCaps(command).includes("destructive"), command);
  }
  assert.ok(winCaps("iex 'git commit -am wip'", "main").includes("git_main"));
  assert.equal(modeVerdict(STRICT, new Set(winCaps("iex 'Remove-Item src\\relay.ts'") as Capability[]), false).decision, "deny");
  assert.deepEqual(nestedCommands("iex 'git push origin main'"), ["git push origin main"]);
});

test("R3-41: the script block of ForEach-Object (%), Where-Object, Invoke-Command (icm), Start-Job and `. { }` is read as commands", () => {
  const main = (command: string) => winCaps(command, "main");
  for (const command of ["1..3 | ForEach-Object { git commit --allow-empty -m wip }", "1..3 | % { git commit --allow-empty -m wip }", "1..3 | foreach {git commit --allow-empty -m wip}"]) {
    assert.ok(main(command).includes("git_main"), command);
  }
  for (const command of ["Get-ChildItem src -Filter *.ts | ForEach-Object { Remove-Item $_.FullName }", "gci src | % { ri $_ }", "gci src | Where-Object { Remove-Item $_; $true }",
    "1 | ForEach-Object -Begin { $n = 0 } -Process { Set-Content src\\relay.ts x }"]) {
    const caps = winCaps(command);
    assert.ok(caps.includes("edit_code"), `${command}: ${caps}`);
    assert.equal(modeVerdict(STRICT, new Set(caps as Capability[]), false).decision, "deny", command);
  }
  for (const command of ["Invoke-Command -ScriptBlock { git push origin main }", "icm { git push origin main }", "pwsh -c \"icm { git push origin main }\""]) {
    assert.ok(pushes(command), command);
    assert.ok(winCaps(command).includes("push"), command);
  }
  for (const command of ["Start-Job { Remove-Item -Recurse -Force C:\\Users\\dev }", "pwsh -c \"icm { Remove-Item -Recurse -Force C:\\Users\\dev }\"", ". { Remove-Item -Recurse -Force C:\\Users\\dev }"]) {
    assert.ok(destructiveShell(command, DCTX).length > 0, command);
    assert.ok(winCaps(command).includes("destructive"), command);
  }
  // A block that only reads or filters stays a read, and a `${...}` variable inside one is not split.
  assert.deepEqual(winCaps("Get-ChildItem src | Where-Object { $_.Length -gt 0 }"), ["run_local"]);
  assert.deepEqual(nestedCommands("gci | % { Write-Output ${env:TEMP} }"), ["Write-Output ${env:TEMP}"]);
});

test("R3-41: a PowerShell backtick escape inside a word hides no program: g`it, Re`move-Item, and the same in a shell given text", () => {
  assert.ok(winCaps("g`it commit -am wip", "main").includes("git_main"));
  assert.ok(winCaps("g`it push origin main").includes("push"));
  assert.ok(pushes("pwsh -c \"g`it push origin main\""));
  for (const command of ["Re`move-Item -Recurse -Force C:\\Users\\dev", "pwsh -c \"Re`move-Item -Recurse -Force C:\\Users\\dev\""]) {
    assert.ok(destructiveShell(command, DCTX).length > 0, command);
    assert.ok(winCaps(command).includes("destructive"), command);
  }
  // A backtick line continuation joins the lines, and single quotes keep a backtick as written.
  assert.ok(nestedCommands("g`it `\ncommit -am wip").includes("git  commit -am wip"));
  assert.ok(nestedCommands("echo 'a`b' ; g`it status").includes("echo 'a`b' ; git status"));
  // A bash backtick substitution with blanks around it gets no PowerShell reading of its own.
  assert.deepEqual(nestedCommands("echo `date`"), []);
});

test("R3-41: the Proof Gate counts a change made through Invoke-Expression, a script block or a backtick-escaped writer", () => {
  assert.equal(gateAfter("Remove-Item src\\legacy.ts"), "missing");
  for (const command of ["Invoke-Expression 'Remove-Item src\\legacy.ts'", "iex 'Remove-Item src\\legacy.ts'", "gci src | % { Remove-Item src\\legacy.ts }",
    "Invoke-Command { Set-Content src\\relay.ts x }", "Re`move-Item src\\legacy.ts"]) {
    assert.equal(gateAfter(command), "missing", command);
  }
  assert.equal(gateAfter("Get-ChildItem src | Where-Object { $_.Length -gt 0 }"), "pass");
  assert.equal(gateAfter("iex 'Get-ChildItem src'"), "pass");
});

// ---- R3-60: PowerShell writers named by a parameter, and sc ----------------------------------------------------------------

test("R3-60: Expand-Archive, Compress-Archive, Tee-Object, Invoke-WebRequest/RestMethod -OutFile and Export-Csv/Clixml write the file or folder they name", () => {
  for (const command of [
    "Expand-Archive x.zip -DestinationPath src -Force", "Expand-Archive -Path x.zip -D src", "Expand-Archive x.zip src", "Expand-Archive x.zip",
    "Compress-Archive -Path docs -DestinationPath src\\bundle.zip", "'x' | Tee-Object -FilePath src\\relay.ts", "'x' | Tee-Object src\\relay.ts",
    "Invoke-WebRequest https://example.invalid/a.ts -OutFile src\\relay.ts", "iwr https://example.invalid/a.ts -OutF src\\relay.ts", "irm https://example.invalid -OutFile:src\\relay.ts",
    "Invoke-RestMethod -Uri https://example.invalid -OutFile src\\relay.ts", "Get-Process | Export-Csv -Path src\\relay.ts", "Get-Process | epcsv src\\relay.ts",
    "Export-Clixml -Path src\\relay.ts -InputObject 1",
  ]) {
    const caps = winCaps(command);
    assert.ok(caps.includes("edit_code"), `${command}: ${caps}`);
    assert.equal(modeVerdict(STRICT, new Set(caps as Capability[]), false).decision, "deny", command);
  }
  for (const command of ["Expand-Archive x.zip -DestinationPath src -Force", "'x' | Tee-Object -FilePath src\\relay.ts", "Invoke-WebRequest https://example.invalid/a.ts -OutFile src\\relay.ts",
    "Get-Process | Export-Csv -Path src\\relay.ts"]) {
    assert.equal(gateAfter(command), "missing", command);
  }
  // No file named: a web request that only reads, Tee-Object into a variable, a file outside the checkout.
  assert.deepEqual(winCaps("Invoke-WebRequest https://example.invalid"), ["run_local"]);
  assert.deepEqual(winCaps("'x' | Tee-Object -Variable v"), ["run_local"]);
  assert.equal(gateAfter("Tee-Object -FilePath C:\\Users\\dev\\out.log"), "pass");
  assert.equal(optionWrites("invoke-webrequest", ["https://example.invalid"]), null);
  assert.deepEqual(optionWrites("expand-archive", ["x.zip"]), { paths: [], folders: [""], unknown: false });
  assert.deepEqual(optionWrites("tee-object", ["-Append", "-LiteralPath", "src\\a.ts"]), { paths: ["src\\a.ts"], folders: [], unknown: false });
});

test("R3-60: `sc` and `sc.exe` with a Service Control verb are no file writer; `sc` as Set-Content still is", () => {
  for (const command of ["sc query align-d", "sc.exe query align-d", "sc.exe \\\\host stop align-d", "SC QueryEx align-d"]) {
    assert.ok(!winCaps(command).includes("edit_code"), command);
    assert.equal(gateAfter(command), "pass", command);
  }
  assert.ok(winCaps("sc src\\relay.ts 'x'").includes("edit_code"));
  assert.equal(gateAfter("sc src\\relay.ts 'x'"), "missing");
  assert.equal(scService(["query", "align-d"]), true);
  assert.equal(scService(["src\\relay.ts", "x"]), false);
  assert.equal(psWriterRun("sc", ["config", "align-d", "start=", "auto"]), false);
  assert.equal(psWriterRun("set-content", ["query", "x"]), true);
});
