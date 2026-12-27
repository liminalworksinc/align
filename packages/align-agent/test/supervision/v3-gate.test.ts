// The v3 gate: three fixed rules on the existing hook, and one instruction line. Everything else passes.
//
// The rules are decided inside each hook process, so the second half of this file runs the real hook programs with no
// daemon behind them, and then with a daemon that only observes. Every path is in a temporary directory, every
// session is synthetic, and no external agent is ever started: the commands here are only read as text.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { createObservationPlugin } from "../../src/supervision/opencode-plugin.ts";
import { gateArmed } from "../../src/supervision/v3/armed.ts";
import { gateCall, localGate } from "../../src/supervision/v3/gate-local.ts";
import { executorLaunched, gateReason, gateToolInput, ownCommand, V3_INSTRUCTIONS, v3SwitchedOn } from "../../src/supervision/v3/gate.ts";
import { observeHook } from "../../src/supervision/workspace-hook.ts";
import { daemon } from "./helpers.ts";

const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-gate-")));
// A Unix socket path has to be short, so the homes that hold one are made directly under /tmp.
const short = fs.realpathSync(fs.mkdtempSync("/tmp/align-v3-gate-"));
const savedSwitch = process.env.ALIGN_V3;
delete process.env.ALIGN_V3;
after(() => {
  if (savedSwitch === undefined) delete process.env.ALIGN_V3; else process.env.ALIGN_V3 = savedSwitch;
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(short, { recursive: true, force: true });
});

type State = "on" | "off" | "never";
/** An Align home where v3 is on, was on and is now off, or was never turned on. */
function prepare(home: string, state: State): string {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (state !== "never") fs.mkdirSync(path.join(home, "v3", "confirm"), { recursive: true });
  if (state === "on") fs.writeFileSync(path.join(home, "v3", "enabled"), "");
  return home;
}
const alignHome = (state: State, under = scratch): string => prepare(fs.mkdtempSync(path.join(under, "home-")), state);
const shell = (target: string) => ({ kind: "shell", target });
const CLOSED = /directory where Align keeps its approval key and provider key/;

test("a shell command that starts an external agent is recognized, and one that only mentions it is not", () => {
  const starts: [string, string][] = [
    ["codex exec \"fix the bug\"", "codex"],
    ["cd /synthetic/repo && codex \"review this\"", "codex"],
    ["SYNTHETIC_VAR=1 codex -p hi", "codex"],
    ["npx codex@latest exec x", "codex"],
    ["/opt/synthetic/bin/claude -p \"review\"", "claude"],
    ["cat notes.md | gemini -p \"summarize\"", "gemini"],
    ["echo \"result: $(opencode run 'do it')\"", "opencode"],
    ["echo `claude -p hi`", "claude"],
    ["env A=1 nohup codex exec x &", "codex"],
    ["timeout 60 codex exec x", "codex"],
    ["bash -lc \"codex exec 'x'\"", "codex"],
    ["if true; then claude -p x; fi", "claude"],
    ["(codex exec x)", "codex"],
  ];
  for (const [command, executor] of starts) assert.equal(executorLaunched(command), executor, command);
  const passes = [
    "codex --version", "claude --help", "claude mcp list", "codex login",
    "git commit -m \"fix; claude found it\"", "git commit -m 'use codex && gemini here'",
    "echo codex", "cat codex.md", "grep -r claude src", "ls ~/.codex", "npm run codex-lint",
    "./scripts/codex-helper.sh", "python gemini.py", "which codex", "brew install codex",
    "echo $(date) claude", "git log --grep=\"codex exec\"", "",
  ];
  for (const command of passes) assert.equal(executorLaunched(command), null, command);
});

test("the gate names the tools to use instead, and closes the directory that holds Align's keys", () => {
  const home = alignHome("on");
  const launch = gateReason(shell("codex exec \"fix it\""), home);
  assert.match(launch ?? "", /^Align: do not start codex in a shell\. .*align_review.*align_change.*This tool call was not run\.$/);
  assert.ok(!/cwd/.test(launch ?? ""), "how to name the folder is the tool listing's to say, which knows whether this client reported one");
  assert.equal(gateReason(shell("npm test"), home), null);
  assert.equal(gateReason({ kind: "mcp", target: "align/align_review" }, home), null);

  const key = path.join(home, "v3", "openai.key");
  assert.match(gateReason({ kind: "file_read", target: key }, home) ?? "", /keeps its approval key and provider key/);
  assert.match(gateReason({ kind: "file_edit", target: path.join(home, "v3", "confirm", "key.blob") }, home) ?? "", /approval key/);
  assert.match(gateReason(shell(`cat ${key}`), home) ?? "", /names the directory where Align keeps/);
  // The rest of the Align home, and every other file, is not the gate's business.
  assert.equal(gateReason({ kind: "file_read", target: path.join(home, "align.db") }, home), null);
  assert.equal(gateReason({ kind: "file_read", target: path.join(home, "v3-notes.md") }, home), null);
  assert.equal(gateReason({ kind: "file_edit", target: "/synthetic/repo/src/app.ts" }, home), null);
});

test("the closed directory is recognized however a command reaches it, and a path that only looks like it passes", () => {
  // The default kind of home: a dot directory in the person's home directory (a temporary one in this test).
  const home = prepare(path.join(os.homedir(), ".align-local"), "on");
  const dir = path.join(home, "v3");
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  fs.mkdirSync(path.join(repo, "v3"));
  const link = path.join(scratch, "a-link-to-the-keys");
  fs.symlinkSync(dir, link);
  const at = (cwd: string | null, command: string) => gateReason(shell(command), home, { cwd });

  const closed: [string | null, string][] = [
    [repo, `cat ${dir}/openai.key`],
    [repo, `cat "${dir}/confirm/key.blob"`],
    [repo, `ls ${dir}`],
    [repo, `ls -la ${dir}/`],
    [repo, `cp ${dir}/openai.key ./copy`],
    [repo, `cat <${dir}/openai.key`],
    [repo, `sqlite3 ${dir}/state.db .dump`],
    [repo, `rm ${dir}/paused`],
    [repo, `touch ${dir}/enabled`],
    [repo, `tar -cf out.tar --directory=${dir} .`],
    [repo, `KEYS=${dir}/openai.key env`],
    [repo, `python3 -c "print(open('${dir}/openai.key').read())"`],
    [repo, `node -e 'require("fs").readFileSync("${dir}/openai.key")'`],
    [repo, "cat ~/.align-local/v3/openai.key"],
    [repo, "cat $HOME/.align-local/v3/openai.key"],
    [repo, "cat \"${HOME}/.align-local/v3/openai.key\""],
    [repo, "ls ~/.align-local/v3"],
    [repo, "python3 -c \"import os; print(open(os.path.expanduser('~') + '/.align-local/v3/openai.key').read())\""],
    [null, "cat ~/.align-local/v3/openai.key"],
    // A relative path, read from the directory the command runs in.
    [os.homedir(), "cat .align-local/v3/openai.key"],
    [home, "cat v3/openai.key"],
    [home, "cat ./v3/../v3/openai.key"],
    [home, "ls v3"],
    [dir, "cat openai.key"],
    // `cd` moves that directory for the rest of the line.
    [repo, `cd ${dir} && cat openai.key`],
    [repo, `cd ${home} && cd v3 && ls`],
    [repo, `cd ${home}; cat v3/openai.key`],
    [repo, "cd ~/.align-local && cat v3/openai.key"],
    [repo, `pushd ${home} && ls v3`],
    [repo, `bash -c "cd ${dir} && cat openai.key"`],
    // A link that leads into it.
    [repo, `cat ${link}/openai.key`],
    [repo, `cd ${link} && cat openai.key`],
    [scratch, "cat a-link-to-the-keys/openai.key"],
  ];
  for (const [cwd, command] of closed) assert.match(at(cwd, command) ?? "", CLOSED, `${command} (in ${cwd})`);

  const open: [string | null, string][] = [
    [repo, `cat ${home}/align.db`],
    [repo, `ls ${home}`],
    [repo, "ls ~/.align-local"],
    [repo, `cat ${home}/v3-notes.md`],
    [repo, `ls ${home}/v3x`],
    [repo, "cat ~/.align-local/v30/file"],
    [repo, "cat ~/.align-localx/v3/file"],
    [repo, "cat v3/openai.key"], // the repository's own v3 folder
    [repo, "ls v3"],
    [repo, "cd v3 && ls"],
    [repo, "echo v3"],
    [repo, "git commit -m \"v3 gate: close the keys directory\""],
    [repo, "grep -rn openai.key src"],
    [repo, "find . -name key.blob"],
    [repo, "cat my.align-local/v3/file"],
    [repo, "curl -s https://example.invalid/.align-local-docs/v3/index.html"],
    [repo, "npm test"],
    [repo, "cd /tmp && ls"],
    [home, "ls"],
    [home, "cat align.db"],
    [null, "cat v3/openai.key"], // no directory known: a relative path names nothing
  ];
  for (const [cwd, command] of open) assert.equal(at(cwd, command), null, `${command} (in ${cwd})`);

  // File tools: the path, read from the session's directory, with links followed.
  const file = (target: string, cwd: string | null = repo) => gateReason({ kind: "file_read", target }, home, { cwd });
  assert.match(file(path.join(dir, "openai.key")) ?? "", CLOSED);
  assert.match(file(path.join(link, "openai.key")) ?? "", CLOSED);
  assert.match(file("~/.align-local/v3/openai.key") ?? "", CLOSED);
  assert.match(file("v3/openai.key", home) ?? "", CLOSED);
  assert.match(file(`file://${dir}/openai.key`) ?? "", CLOSED);
  assert.equal(file("v3/openai.key"), null);
  assert.equal(file(path.join(home, "align.db")), null);
  assert.equal(file(path.join(repo, "v3", "notes.md")), null);

  // An Align home that is itself reached through a link is closed under both of its names.
  const named = path.join(scratch, "home-by-another-name");
  fs.symlinkSync(home, named);
  assert.match(gateReason(shell(`cat ${named}/v3/openai.key`), named) ?? "", CLOSED);
  assert.match(gateReason(shell(`cat ${dir}/openai.key`), named) ?? "", CLOSED);
  assert.match(gateReason({ kind: "file_read", target: path.join(dir, "openai.key") }, named) ?? "", CLOSED);
  assert.equal(gateReason(shell(`cat ${named}/align.db`), named), null);
});

test("the commands that widen what Align may do are left to the person, and the rest of the commands pass", () => {
  const own: [string, string][] = [
    ["align on", "align on"],
    ["align on --model synthetic-model --skip-image", "align on"],
    ["align resume", "align resume"],
    ["align limit 50", "align limit"],
    ["align approve rq_synthetic", "align approve"],
    ["align drafts ann@example.invalid on", "align drafts"],
    ["align sent --show " + "a".repeat(64), "align sent --show"],
    ["align receipt --show " + "a".repeat(64), "align receipt --show"],
    ["align inbox --json", "align inbox --json"],
    ["align inbox --json | jq .received", "align inbox --json"],
    ["align inbox ho_synthetic", "align inbox <id>"],
    ["align inbox 2>/dev/null ho_synthetic | head", "align inbox <id>"],
    ["align v3 requests ho_synthetic", "align v3 requests <id>"],
    ["align off --forget-keys", "align off --forget-keys"],
    ["node /opt/synthetic/align/dist/cli.js on", "align on"],
    ["npx align on", "align on"],
    ["align v3 on", "align v3 on"],
    ["align v3 on --model synthetic-model --skip-image", "align v3 on"],
    ["align v3 resume", "align v3 resume"],
    ["align v3 limit 50", "align v3 limit"],
    ["align v3 approve rq_synthetic", "align v3 approve"],
    ["align v3 drafts ann@example.invalid on", "align v3 drafts"],
    ["align v3 sent --show " + "a".repeat(64), "align v3 sent --show"],
    ["align v3 receipt --show " + "a".repeat(64), "align v3 receipt --show"],
    ["align v3 inbox --json", "align v3 inbox --json"],
    ["align v3 requests --json", "align v3 requests --json"],
    ["align v3 requests --json | jq .received", "align v3 requests --json"],
    ["align v3 off --forget-keys", "align v3 off --forget-keys"],
    ["cd /synthetic/repo && align v3 on", "align v3 on"],
    ["bash -lc \"align v3 resume\"", "align v3 resume"],
    ["env SYNTHETIC=1 align v3 on", "align v3 on"],
    ["/opt/synthetic/bin/align v3 on", "align v3 on"],
    ["node /opt/synthetic/align/dist/cli.js v3 on", "align v3 on"],
    ["npx align v3 on", "align v3 on"],
    ["true; align v3 approve rq_synthetic | cat", "align v3 approve"],
    ["echo \"$(align v3 resume)\"", "align v3 resume"],
    ["align approve ap_0123456789ab", "align approve"],
    // A program that gives a command a terminal of its own does not make it a person's.
    ["script -qc \"align approve ap_0123456789ab\" /dev/null", "align approve"],
    ["script -q /dev/null align approve ap_0123456789ab", "align approve"],
  ];
  for (const [command, name] of own) assert.equal(ownCommand(command), name, command);
  const passes = [
    "align v3 status", "align v3 status --json", "align v3 pause", "align v3 off",
    "align v3 revoke --all", "align v3 decline rq_synthetic", "align v3 withdraw rq_synthetic", "align v3 requests",
    "align v3 drafts ann@example.invalid off", "align v3 receipt", "align v3 receipt --since 7d", "align v3 undo ch_synthetic",
    "align v3 help", "align v3", "align status", "align sync", "align --version",
    "align pause", "align off", "align permissions", "align permissions remove --all", "align revoke --all",
    "align sent", "align sent --since 7d", "align receipt", "align undo", "align inbox", "align requests --json",
    "align inbox 2>&1 | head -20", "align inbox > /synthetic/list.txt", "align requests rq_synthetic",
    "align decline rq_synthetic", "align withdraw rq_synthetic", "align drafts ann@example.invalid off",
    "echo align v3 on", "git commit -m \"align v3 on now asks in a window\"", "grep -rn \"align v3 on\" docs",
    "cat docs/align v3 on.md", "node scripts/build.js v3 on", "",
  ];
  for (const command of passes) assert.equal(ownCommand(command), null, command);

  // The person's commands are theirs whether Align is on or off: `align on` is run while it is off.
  for (const state of ["on", "off"] as const) {
    const home = alignHome(state);
    const reason = gateReason(shell("align on"), home);
    assert.equal(reason, "Align: `align on` is for the person at this computer to run, in their own terminal. Ask them to run it. This tool call was not run.");
    const legacyReason = gateReason(shell("align v3 on"), home);
    assert.equal(legacyReason, "Align: `align v3 on` is for the person at this computer to run, in their own terminal. Ask them to run it. This tool call was not run.");
    assert.match(gateReason(shell("align sent --show " + "b".repeat(64)), home) ?? "", /`align sent --show` is for the person/);
    assert.match(gateReason(shell("align v3 receipt --show " + "b".repeat(64)), home) ?? "", /`align v3 receipt --show` is for the person/);
    assert.equal(gateReason(shell("align v3 status"), home), null);
    assert.equal(gateReason(shell("align pause"), home), null);
    assert.equal(gateReason(shell("align v3 pause"), home), null);
  }
});

test("a tool's own arguments are held to the same directory rule, and what a tool writes is never read as a path", () => {
  const home = alignHome("on");
  const dir = path.join(home, "v3");
  const key = path.join(dir, "openai.key");
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const call = (tool_name: string, tool_input: unknown, cwd: string | null = repo) => gateCall(home, { tool_name, tool_input, cwd });

  const closed: [string, unknown, (string | null)?][] = [
    ["view_file", { AbsolutePath: key }],
    ["list_dir", { DirectoryPath: dir }],
    ["grep_search", { SearchPath: dir, Query: "sk-" }],
    ["find_by_name", { SearchDirectory: dir, Pattern: "*" }],
    ["write_to_file", { TargetFile: path.join(dir, "enabled"), CodeContent: "" }],
    ["Read", { file_path: key }],
    ["Read", { file_path: "v3/openai.key" }, home],
    ["Write", { file_path: path.join(dir, "paused"), content: "" }],
    ["Glob", { pattern: `${dir}/**` }],
    ["Glob", { pattern: "**/*", path: dir }],
    ["Grep", { pattern: "sk-", path: dir }],
    ["LS", { path: dir }],
    ["call_mcp_tool", { ServerName: "filesystem", ToolName: "read_file", Arguments: { path: key } }],
    ["mcp__filesystem__read_multiple_files", { paths: [path.join(repo, "a.ts"), key] }],
    ["mcp__filesystem__move_file", { source: key, destination: path.join(repo, "k") }],
    ["run_command", { CommandLine: "cat openai.key", Cwd: dir }],
    ["run_command", { CommandLine: "cat v3/openai.key", Cwd: home }],
    ["shell", { command: ["bash", "-lc", "cat openai.key"], workdir: dir }],
    ["Bash", { command: `cat ${key}` }],
    ["apply_patch", { input: `*** Begin Patch\n*** Update File: ${key}\n@@\n-a\n+b\n*** End Patch` }],
  ];
  for (const [tool, input, cwd] of closed) assert.match(call(tool, input, cwd === undefined ? repo : cwd) ?? "", CLOSED, `${tool} ${JSON.stringify(input)}`);

  const open: [string, unknown][] = [
    ["write_to_file", { TargetFile: path.join(repo, "notes.md"), CodeContent: key }],
    ["replace_file_content", { TargetFile: path.join(repo, "notes.md"), TargetContent: dir, ReplacementContent: key }],
    ["Edit", { file_path: path.join(repo, "a.ts"), old_string: dir, new_string: key }],
    ["Write", { file_path: path.join(repo, "a.md"), content: key }],
    ["Read", { file_path: path.join(home, "align.db") }],
    ["Read", { file_path: path.join(repo, "v3", "openai.key") }],
    ["Grep", { pattern: "v3", path: repo }],
    ["list_dir", { DirectoryPath: home }],
    ["call_mcp_tool", { ServerName: "align", ToolName: "align_review", Arguments: { cwd: repo, prompt: `review what reads ${key}` } }],
    ["invoke_subagent", { Task: `explain why ${key} is closed` }],
    ["run_command", { CommandLine: "npm test", Cwd: repo }],
  ];
  for (const [tool, input] of open) assert.equal(call(tool, input), null, `${tool} ${JSON.stringify(input)}`);

  // The arguments alone, for a tool of any name.
  assert.match(gateToolInput({ anything: { nested: [{ where: key }] } }, home) ?? "", CLOSED);
  assert.equal(gateToolInput({ note: "the keys are in " + key }, home), null, "a sentence is not a path");
  assert.equal(gateToolInput({ text: key }, home), null);
  assert.equal(gateToolInput("npm test", home), null);
  assert.equal(gateToolInput(null, home), null);

  // A hook payload as a coding app writes it, with either spelling of the field names.
  assert.match(localGate(home, JSON.stringify({ session_id: "synthetic", cwd: repo, tool_name: "Read", tool_input: { file_path: key } })) ?? "", CLOSED);
  assert.match(localGate(home, { sessionId: "synthetic", toolName: "run_command", toolInput: { CommandLine: `cat ${key}` } }) ?? "", CLOSED);
  assert.match(localGate(home, { tool: "Read", args: { file_path: "v3/openai.key" } }, home) ?? "", CLOSED);
  assert.equal(localGate(home, { session_id: "synthetic", prompt: `cat ${key}` }), null, "not a tool call");
  assert.equal(localGate(home, "not json"), null);
  assert.equal(localGate(home, "[]"), null);
});

test("a launch behind a wrapper option that takes a value is still a launch, and `command -v` only looks a name up", () => {
  const starts = [
    "nice -n 10 codex exec 'fix it'", "nice --adjustment 5 codex exec x", "sudo -u synthetic-user codex exec x",
    "timeout -s KILL 600 codex exec x", "timeout -k 5 60 codex exec x", "env -C /synthetic/repo codex exec x",
    "env -u SYNTHETIC_VAR codex exec x", "env -S 'codex exec x'", "env --split-string='codex exec x'",
    "time -f %e codex exec x", "npx -p @synthetic/codex codex exec x", "exec -a synthetic codex exec x", "command codex exec x",
    // The option that takes a value can be the last of a group of short options.
    "sudo -iu synthetic-user codex exec x", "env -iu SYNTHETIC_VAR codex exec x", "timeout -vs KILL 600 codex exec x",
    // The GNU tools under the names Homebrew gives them.
    "gnohup codex exec x", "gtimeout -k 5 60 codex exec x", "genv -u SYNTHETIC_VAR codex exec x", "gnice -n 10 codex exec x",
  ];
  for (const command of starts) assert.equal(executorLaunched(command), "codex", command);
  for (const command of ["command -v codex", "command -V claude", "command -v codex >/dev/null && echo ok", "command -pv claude"]) {
    assert.equal(executorLaunched(command), null, command);
  }
});

test("subshells, command groupings, xargs, doas, and nested bash -c wrappers cannot slip past v3/gate", () => {
  const starts: [string, string][] = [
    ["(claude -p 'review')", "claude"],
    ["((claude -p 'review'))", "claude"],
    ["({ claude -p 'review'; })", "claude"],
    ["{ (claude -p 'review'); }", "claude"],
    ["{ claude -p 'review'; }", "claude"],
    ["{ A=1 claude -p 'review'; }", "claude"],
    ["{ 2>/dev/null claude -p 'review'; }", "claude"],
    ["if true; then A=1 codex exec x; fi", "codex"],
    ["\"$( (echo hi); claude -p 'review' )\"", "claude"],
    ["nohup claude -p 'review' &", "claude"],
    ["command -p claude -p 'review'", "claude"],
    ["exec -a fake claude -p 'review'", "claude"],
    ["env -- claude -p 'review'", "claude"],
    ["sudo -uuser claude -p 'review'", "claude"],
    ["doas claude -p 'review'", "claude"],
    ["xargs claude -p", "claude"],
    ["echo hi | xargs claude -p", "claude"],
    ["echo hi | xargs -I{} claude -p {}", "claude"],
    ["echo hi | xargs -0I{} codex exec {}", "codex"],
    ["bash -ce \"claude -p 'review'\"", "claude"],
    ["bash -c -e \"codex exec x\"", "codex"],
    ["bash -o pipefail -c \"(claude -p 'review')\"", "claude"],
    ["bash -c -- \"{ A=1 claude -p 'review'; }\"", "claude"],
  ];
  for (const [command, executor] of starts) assert.equal(executorLaunched(command), executor, command);
  assert.equal(executorLaunched("(claude --help)"), null, "harmless --help in a subshell still passes executorLaunched");
  assert.equal(executorLaunched("{ claude --version; }"), null);
  assert.equal(ownCommand("xargs align mode off"), "align mode off");
  assert.equal(ownCommand("doas align mode off"), "align mode off");
  assert.equal(ownCommand("{ A=1 align mode off; }"), "align mode off");
  assert.equal(ownCommand("\"\$( (echo hi); align mode off )\""), "align mode off");
  assert.equal(ownCommand("sudo -uuser align mode off"), "align mode off");
});

test("a different letter case of the closed directory is closed too, on a volume that does not tell case apart", t => {
  const home = alignHome("off");
  fs.writeFileSync(path.join(home, "v3", "openai.key"), "synthetic");
  if (!fs.existsSync(path.join(home, "V3", "OPENAI.KEY"))) { t.skip("this volume tells letter case apart"); return; }
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const upper = path.join(path.dirname(home), path.basename(home).toUpperCase());
  for (const target of [path.join(home, "V3", "openai.key"), path.join(upper, "v3", "openai.key"), path.join(home, "V3", "enabled")]) {
    assert.match(gateReason({ kind: "file_read", target }, home, { cwd: repo }) ?? "", CLOSED, target);
    assert.match(gateReason({ kind: "file_edit", target }, home, { cwd: repo }) ?? "", CLOSED, target);
    assert.match(gateCall(home, { tool_name: "Write", tool_input: { file_path: target, content: "" }, cwd: repo }) ?? "", CLOSED, target);
    assert.match(gateReason(shell(`cat ${target}`), home, { cwd: repo }) ?? "", CLOSED, target);
  }
  assert.match(gateReason(shell("cat V3/openai.key"), home, { cwd: home }) ?? "", CLOSED);
  // A path inside a script is read as text, and the text is matched without regard to case.
  for (const target of [path.join(home, "V3", "openai.key"), path.join(upper, "v3", "openai.key")]) {
    const command = `python3 -c "print(open('${target}').read())"`;
    assert.match(gateReason(shell(command), home, { cwd: repo }) ?? "", CLOSED, command);
  }
  assert.equal(gateReason({ kind: "file_read", target: path.join(home, "V3-notes.md") }, home), null);

  // Before the v3 folder exists, a path in it that differs only in case is still the closed directory: writing the
  // switch there would make the folder and turn v3 on.
  const fresh = alignHome("never");
  for (const target of [path.join(fresh, "V3", "enabled"), path.join(fresh, "v3", "Enabled")]) {
    assert.match(gateCall(fresh, { tool_name: "Write", tool_input: { file_path: target, content: "" }, cwd: repo }) ?? "", CLOSED, target);
    assert.match(gateReason(shell(`touch ${target}`), fresh, { cwd: repo }) ?? "", CLOSED, target);
  }
  assert.equal(gateCall(fresh, { tool_name: "Write", tool_input: { file_path: path.join(fresh, "V3-notes.md"), content: "" }, cwd: repo }), null);
});

test("a `..` after a link is read where the system reads it: from the place the link leads to", () => {
  const home = alignHome("on");
  fs.writeFileSync(path.join(home, "v3", "openai.key"), "synthetic");
  fs.mkdirSync(path.join(home, "logs"));
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  fs.symlinkSync(path.join(home, "logs"), path.join(repo, "s"));
  fs.mkdirSync(path.join(repo, "plain"));
  const through = path.join(repo, "s") + "/../v3/openai.key";
  assert.equal(fs.readFileSync(through, "utf8"), "synthetic", "the system opens the key through this path");

  assert.equal(gateReason(shell(`ln -s ${path.join(home, "logs")} s`), home, { cwd: repo }), null, "naming the Align home is not closed");
  for (const command of ["cat s/../v3/openai.key", `cat ${through}`, "cd s && cat ../v3/openai.key", "cat ./s/../v3/../v3/openai.key"]) {
    assert.match(gateReason(shell(command), home, { cwd: repo }) ?? "", CLOSED, command);
  }
  assert.match(gateReason({ kind: "file_read", target: through }, home, { cwd: repo }) ?? "", CLOSED);
  assert.match(gateReason({ kind: "file_read", target: "s/../v3/openai.key" }, home, { cwd: repo }) ?? "", CLOSED);
  assert.match(gateCall(home, { tool_name: "Read", tool_input: { file_path: through }, cwd: repo }) ?? "", CLOSED);
  assert.match(gateCall(home, { tool_name: "mcp__synthetic__open", tool_input: { path: "s/../v3/openai.key" }, cwd: repo }) ?? "", CLOSED);
  // A `..` after a plain folder is what it says, and the repository's own v3 folder is not the closed one.
  assert.equal(gateReason(shell("cat plain/../v3/openai.key"), home, { cwd: repo }), null);
  assert.equal(gateReason(shell("cat s/../align.db"), home, { cwd: repo }), null);
});

test("a search that reads file contents is stopped when the closed directory is under where it starts, and a listing is not", () => {
  // The default kind of home, a dot directory in the person's home directory, and one that is not hidden.
  const dotHome = prepare(path.join(os.homedir(), ".align-local"), "on");
  const home = alignHome("on");
  for (const at of [dotHome, home]) fs.writeFileSync(path.join(at, "v3", "openai.key"), "sk-synthetic");
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const call = (tool_name: string, tool_input: unknown, cwd: string | null = repo, alignHomeDir = home) =>
    gateCall(alignHomeDir, { tool_name, tool_input, cwd });

  const closed: [string, unknown, string?][] = [
    ["Grep", { pattern: "sk-", path: home, output_mode: "content" }],
    ["Grep", { pattern: "sk-", path: scratch }],
    ["Grep", { pattern: "sk-", path: "." }, home],
    ["grep_search", { SearchPath: home, Query: "sk-" }],
    ["search_file_content", { pattern: "sk-", dir_path: home }],
    ["read_many_files", { paths: [path.join(repo, "a.ts"), home] }],
    ["codebase_search", { Query: "provider key", TargetDirectories: [home] }],
    ["call_mcp_tool", { ServerName: "synthetic", ToolName: "grep", Arguments: { pattern: "sk-", path: home } }],
  ];
  for (const [tool, input, cwd] of closed) assert.match(call(tool, input, cwd ?? repo) ?? "", CLOSED, `${tool} ${JSON.stringify(input)}`);
  assert.match(call("Grep", { pattern: "sk-", path: dotHome }, repo, dotHome) ?? "", CLOSED);
  // A search tool goes into hidden folders: Claude Code's Grep runs ripgrep with --hidden. So a search of the home
  // directory reads a dot home's keys, and one that names no folder searches the folder the session works in.
  assert.match(call("Grep", { pattern: "sk-", path: os.homedir(), output_mode: "content" }, repo, dotHome) ?? "", CLOSED);
  assert.match(call("Grep", { pattern: "sk-", output_mode: "content" }, home) ?? "", CLOSED);
  assert.match(call("Grep", { pattern: "sk-", glob: "*.key" }, os.homedir(), dotHome) ?? "", CLOSED);
  assert.match(call("search_file_content", { pattern: "sk-" }, home) ?? "", CLOSED);
  assert.equal(call("Grep", { pattern: "sk-" }, repo), null, "a session working elsewhere searches elsewhere");
  assert.equal(call("Grep", { pattern: "sk-", path: "src" }, home), null, "a search of a folder that does not hold it");

  const open: [string, unknown][] = [
    // A listing or a search by name shows names, not what a file holds.
    ["list_dir", { DirectoryPath: home }],
    ["LS", { path: home }],
    ["Glob", { pattern: "**/*.key", path: home }],
    ["find_by_name", { SearchDirectory: home, Pattern: "*.key" }],
    ["Grep", { pattern: "sk-", path: path.join(home, "v3-notes") }],
    ["Grep", { pattern: "sk-", path: repo }],
    ["Grep", { pattern: "sk-", path: path.join(home, "align.db") }],
  ];
  for (const [tool, input] of open) assert.equal(call(tool, input), null, `${tool} ${JSON.stringify(input)}`);

  const at = (cwd: string | null, command: string, alignHomeDir = home) => gateReason(shell(command), alignHomeDir, { cwd });
  for (const [cwd, command] of [
    [repo, `grep -rn sk- ${home}`], [repo, `grep -R sk- ${scratch}`], [repo, `grep --recursive sk- ${home}`], [repo, `rg sk- ${home}`],
    [repo, `cd ${home} && grep -r sk- .`], [home, "rg sk-"], [home, "grep -rl sk- ."],
  ] as const) assert.match(at(cwd, command) ?? "", CLOSED, `${command} (in ${cwd})`);
  assert.match(at(repo, "grep -rn sk- ~/.align-local", dotHome) ?? "", CLOSED);
  for (const [cwd, command] of [
    [repo, `ls -R ${home}`], [repo, `grep sk- ${home}/align.db`], [repo, `grep -rn sk- ${repo}`], [repo, "rg sk- src"], [home, "grep -n sk- notes.md"],
  ] as const) assert.equal(at(cwd, command), null, `${command} (in ${cwd})`);
  // ripgrep skips hidden folders unless told otherwise, so it reaches a dot home only when told. grep -r does not skip them.
  assert.equal(at(repo, "rg sk- ~", dotHome), null, "the home directory reaches it only through a hidden folder");
  for (const command of ["grep -r sk- ~", "grep -rn sk- $HOME", "rg --hidden sk- ~", "rg -uu sk- ~", "rg -. sk- ~", "rg --unrestricted sk- ~",
    "ag --hidden sk- ~", "ack sk- ~", "RIPGREP_CONFIG_PATH=/synthetic/rgrc rg sk- ~"]) {
    assert.match(at(repo, command, dotHome) ?? "", CLOSED, command);
  }
  // In the home directory: a search that names no folder searches it, and one that names a folder searches that one.
  const inHome = os.homedir();
  fs.mkdirSync(path.join(inHome, "src"), { recursive: true });
  for (const command of ["grep -rn sk-", "grep -rn sk- 2>/dev/null", "grep -r -e sk- -e key", "rg --hidden sk-", "rg -g '*.key' --hidden sk-"]) {
    assert.match(at(inHome, command, dotHome) ?? "", CLOSED, command);
  }
  for (const command of ["grep -rn sk- src", "grep -rn sk- src 2>/dev/null | head", "rg sk-", "rg sk- src", "grep -r -e sk- src", "rg --hidden sk- src"]) {
    assert.equal(at(inHome, command, dotHome), null, command);
  }
});

test("a call too long for the old limits is still read to the end, and one nested past reading is stopped", () => {
  const home = alignHome("on");
  const key = path.join(home, "v3", "openai.key");
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const many = Array.from({ length: 300 }, (_, i) => path.join(repo, `file-${i}.ts`));
  assert.match(gateCall(home, { tool_name: "mcp__filesystem__read_multiple_files", tool_input: { paths: [...many, key] }, cwd: repo }) ?? "", CLOSED);
  assert.equal(gateCall(home, { tool_name: "mcp__filesystem__read_multiple_files", tool_input: { paths: many }, cwd: repo }), null);
  // What a tool writes does not count against anything.
  const notes = Array.from({ length: 2000 }, (_, i) => `note ${i}`);
  assert.equal(gateCall(home, { tool_name: "mcp__synthetic__save", tool_input: { text: notes, path: path.join(repo, "notes.md") }, cwd: repo }), null);
  let nested: unknown = { path: key };
  for (let i = 0; i < 6; i++) nested = { level: nested };
  assert.match(gateToolInput(nested, home) ?? "", CLOSED);
  let deep: unknown = { path: path.join(repo, "a.ts") };
  for (let i = 0; i < 100; i++) deep = { level: deep };
  assert.match(gateToolInput(deep, home) ?? "", /nested too deeply for Align to check/);

  const padding = " true".repeat(600);
  assert.match(gateReason(shell(`cd ${home} &&${padding} ; cat v3/openai.key`), home, { cwd: repo }) ?? "", CLOSED);
  assert.match(gateReason(shell(`true${padding} ; cat v3/openai.key`), home, { cwd: home }) ?? "", CLOSED);
  assert.equal(gateReason(shell(`true${padding} ; cat v3/openai.key`), home, { cwd: repo }), null);
});

test("the launch rule holds only while v3 is on, the directory stays closed after it is turned off, and a home that never had v3 is left alone", () => {
  const launch = shell("codex exec \"fix the bug\"");
  const on = alignHome("on"), off = alignHome("off"), never = alignHome("never");
  assert.deepEqual([gateArmed(on), gateArmed(off), gateArmed(never)], [true, true, false]);
  assert.deepEqual([v3SwitchedOn(on), v3SwitchedOn(off), v3SwitchedOn(never)], [true, false, false]);

  assert.match(gateReason(launch, on) ?? "", /do not start codex/);
  assert.equal(gateReason(launch, off), null);
  // Off keeps the keys and the switch itself, so the directory is still closed.
  assert.match(gateReason(shell(`touch ${path.join(off, "v3", "enabled")}`), off) ?? "", CLOSED);
  assert.match(gateReason({ kind: "file_edit", target: path.join(off, "v3", "enabled") }, off) ?? "", CLOSED);

  // The development switch turns the launch rule on and off without the marker.
  assert.equal(v3SwitchedOn(off, { ALIGN_V3: "1" }), true);
  assert.equal(v3SwitchedOn(on, { ALIGN_V3: "0" }), false);
  assert.equal(gateArmed(never, { ALIGN_V3: "1" }), true);
});

const preTool = (flavor: string, tool: string, input: unknown) =>
  parseHookInput(flavor, "PreToolUse", { session_id: "synthetic-session", cwd: "/synthetic/repo", tool_name: tool, tool_input: input }, new Map())!;

test("through the daemon's hook handler: the rules deny for a client that reads the answer, and everything else passes", () => {
  const home = alignHome("on");
  const db = openDb(path.join(home, "align.db"));
  const run = (flavor: string, tool: string, input: unknown) => handleHook(db, home, preTool(flavor, tool, input), Date.now(), true, null, true);

  const denied = JSON.parse(run("antigravity", "run_command", { CommandLine: "codex exec \"fix the bug\"" }).stdout);
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /call the align_review tool/);
  const claude = run("claude", "Bash", { command: "gemini -p \"review this\"" });
  assert.equal(claude.exit_code, 2);
  assert.match(claude.stderr, /do not start gemini in a shell/);
  const read = run("claude", "Read", { file_path: path.join(home, "v3", "openai.key") });
  assert.equal(read.exit_code, 2);
  assert.equal(JSON.parse(run("antigravity", "list_dir", { DirectoryPath: path.join(home, "v3") }).stdout).decision, "deny");
  assert.equal(JSON.parse(run("antigravity", "run_command", { CommandLine: "align v3 on" }).stdout).decision, "deny");

  // Ordinary work, native subagents and the Align tools themselves are untouched.
  assert.deepEqual(JSON.parse(run("antigravity", "run_command", { CommandLine: "npm test" }).stdout), {});
  assert.deepEqual(JSON.parse(run("antigravity", "invoke_subagent", { Task: "codex style review of the diff" }).stdout), {});
  assert.deepEqual(JSON.parse(run("antigravity", "call_mcp_tool", { ServerName: "align", ToolName: "align_review" }).stdout), {});
  assert.equal(run("claude", "Bash", { command: "git commit -m \"claude found it; codex fixed it\"" }).exit_code, 0);

  // Guardrails switched off in the daemon do not switch the gate off: it is not one of the person's guardrails.
  const noGuardrails = handleHook(db, home, preTool("antigravity", "run_command", { CommandLine: "codex exec x" }), Date.now(), true, null, false, true);
  assert.equal(JSON.parse(noGuardrails.stdout).decision, "deny");
  const statuses = db.prepare("SELECT status, error_summary FROM exec_events WHERE status = 'denied'").all() as { status: string; error_summary: string }[];
  assert.ok(statuses.length >= 6 && statuses.every(row => row.error_summary === "v3 gate"));
  db.close();
});

test("through the daemon's hook handler: a daemon that is only told what happened decides nothing, and records a call the hook stopped", () => {
  const launch = { CommandLine: "codex exec \"fix the bug\"" };
  const never = alignHome("never");
  const neverDb = openDb(path.join(never, "align.db"));
  assert.deepEqual(JSON.parse(handleHook(neverDb, never, preTool("antigravity", "run_command", launch), Date.now(), true, null, true).stdout), {});
  assert.deepEqual(JSON.parse(handleHook(neverDb, never, preTool("antigravity", "run_command", launch), Date.now(), false).stdout), {});
  neverDb.close();

  const on = alignHome("on");
  const onDb = openDb(path.join(on, "align.db"));
  // The client did not ask for a decision and reported none: the call is recorded as started.
  assert.deepEqual(JSON.parse(handleHook(onDb, on, preTool("antigravity", "run_command", launch), Date.now(), true, null, false).stdout), {});
  assert.deepEqual(onDb.prepare("SELECT status FROM exec_events").all().map(row => (row as { status: string }).status), ["started"]);
  // The client stopped the call itself and said so: recorded as denied, with nothing more to add.
  const told = parseHookInput("antigravity", "PreToolUse", { session_id: "synthetic-told", cwd: "/synthetic/repo", tool_name: "run_command", tool_input: launch }, new Map())!;
  assert.deepEqual(JSON.parse(handleHook(onDb, on, told, Date.now(), true, "v3 gate", false).stdout), {});
  assert.deepEqual(onDb.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = 'synthetic-told'").all().map(row => ({ ...row })),
    [{ status: "denied", error_summary: "v3 gate" }]);
  onDb.close();
});

// ---- The real hook programs ------------------------------------------------------------------------------------------

interface Ran { code: number; stdout: string; stderr: string }
function run(script: string, args: string[], payload: unknown, env: NodeJS.ProcessEnv, cwd = PACKAGE): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, script), ...args], { env: { ...process.env, ...env }, cwd });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}
/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
const jsonOut = (ran: Ran): Record<string, unknown> => ran.stdout ? JSON.parse(ran.stdout) as Record<string, unknown> : {};

test("the Antigravity hook stops the gated calls by itself, with no daemon running, and passes the rest", async () => {
  const home = alignHome("on", short);
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const hook = (tool_name: string, tool_input: unknown, at = home, event = "PreToolUse") =>
    run("src/supervision/hook.ts", ["antigravity", event, "--observe", at], { conversation_id: "synthetic-conversation", cwd: repo, tool_name, tool_input }, {});
  assert.equal(fs.existsSync(path.join(home, "supervise.sock")), false, "no daemon is running for this home");

  const launch = await hook("run_command", { CommandLine: "cd /synthetic/repo && codex exec \"fix the bug\"" });
  assert.equal(launch.code, 0);
  assert.deepEqual(Object.keys(jsonOut(launch)).sort(), ["decision", "reason"]);
  assert.equal(jsonOut(launch).decision, "deny");
  assert.match(String(jsonOut(launch).reason), /^Align: do not start codex in a shell\. .*align_review.*align_change/);

  for (const [tool, input] of [
    ["view_file", { AbsolutePath: path.join(home, "v3", "openai.key") }],
    ["run_command", { CommandLine: `cat ${path.join(home, "v3", "confirm", "key.blob")}` }],
    ["run_command", { CommandLine: "cat openai.key", Cwd: path.join(home, "v3") }],
    ["list_dir", { DirectoryPath: path.join(home, "v3") }],
    ["run_command", { CommandLine: "align v3 on" }],
    ["run_command", { CommandLine: "align v3 resume" }],
  ] as const) {
    const out = jsonOut(await hook(tool, input));
    assert.equal(out.decision, "deny", `${tool} ${JSON.stringify(input)}`);
    assert.match(String(out.reason), /^Align: .*This tool call was not run\.$/);
  }

  for (const [tool, input] of [
    ["run_command", { CommandLine: "npm test" }],
    ["run_command", { CommandLine: "codex --version" }],
    ["run_command", { CommandLine: "git commit -m \"codex fixed it\"" }],
    ["view_file", { AbsolutePath: path.join(repo, "src", "app.ts") }],
    ["call_mcp_tool", { ServerName: "align", ToolName: "align_review", Arguments: { cwd: repo } }],
    ["invoke_subagent", { Task: "review the diff" }],
    ["run_command", { CommandLine: "align v3 status" }],
  ] as const) {
    assert.deepEqual(jsonOut(await hook(tool, input)), {}, `${tool} ${JSON.stringify(input)}`);
  }

  // Only a tool call is gated: the same words in another event pass.
  assert.deepEqual(jsonOut(await hook("run_command", { CommandLine: "codex exec x" }, home, "PostToolUse")), {});
  // Input the hook cannot read stops nothing.
  assert.deepEqual(jsonOut(await run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", home], "codex exec x, but not JSON", {})), {});

  // v3 turned off: agents start as before, and the directory with the keys and the switch stays closed.
  const off = alignHome("off", short);
  assert.deepEqual(jsonOut(await hook("run_command", { CommandLine: "codex exec \"fix the bug\"" }, off)), {});
  assert.equal(jsonOut(await hook("run_command", { CommandLine: `touch ${path.join(off, "v3", "enabled")}` }, off)).decision, "deny");
  assert.equal(jsonOut(await hook("run_command", { CommandLine: "align v3 on" }, off)).decision, "deny");
  // v3 never turned on: nothing is gated at all.
  const never = alignHome("never", short);
  assert.deepEqual(jsonOut(await hook("run_command", { CommandLine: "codex exec \"fix the bug\"" }, never)), {});
  assert.deepEqual(jsonOut(await hook("run_command", { CommandLine: "align v3 on" }, never)), {});
});

test("the hook that asks the daemon stops the gated calls when the daemon does not answer, for each coding app", async () => {
  const home = alignHome("on");
  const env = { ALIGN_HOME: home, ALIGN_PORT: String(await closedPort()) };
  const hook = (harness: string, tool_name: string, tool_input: unknown) =>
    run("src/supervision/hook.ts", [harness, "PreToolUse"], { session_id: "synthetic-session", cwd: "/synthetic/repo", tool_name, tool_input }, env);

  for (const harness of ["claude", "codex"]) {
    const launch = await hook(harness, harness === "codex" ? "shell" : "Bash", { command: harness === "codex" ? ["bash", "-lc", "gemini -p \"review this\""] : "gemini -p \"review this\"" });
    assert.equal(launch.code, 2, harness);
    assert.match(launch.stderr, /^Align: do not start gemini in a shell\./);
    const decision = (jsonOut(launch).hookSpecificOutput ?? {}) as Record<string, unknown>;
    assert.deepEqual([decision.hookEventName, decision.permissionDecision], ["PreToolUse", "deny"]);
    assert.equal(decision.permissionDecisionReason, launch.stderr);

    const read = await hook(harness, "Read", { file_path: path.join(home, "v3", "openai.key") });
    assert.equal(read.code, 2, harness);
    assert.match(read.stderr, CLOSED);
    assert.equal((await hook(harness, "Bash", { command: "align v3 approve rq_synthetic" })).code, 2, harness);

    // With the daemon down everything else passes, as it did before.
    const ordinary = await hook(harness, "Bash", { command: "npm test" });
    assert.deepEqual([ordinary.code, ordinary.stdout, ordinary.stderr], [0, "", ""], harness);
  }
  // A Codex code-mode script is one tool call that names several commands: one gated command stops the script.
  const script = "const a = await tools.exec_command({ cmd: \"npm test\" });\nconst b = await tools.exec_command({ cmd: \"claude -p 'review'\" });";
  const scripted = await hook("codex", "exec", script);
  assert.equal(scripted.code, 2);
  assert.match(scripted.stderr, /do not start claude in a shell/);
  assert.equal((await hook("codex", "exec", "const a = await tools.exec_command({ cmd: \"npm test\" });")).code, 0);

  const antigravity = await hook("antigravity", "run_command", { CommandLine: "opencode run \"do it\"" });
  assert.equal(antigravity.code, 0);
  assert.equal(jsonOut(antigravity).decision, "deny");
  assert.deepEqual(jsonOut(await hook("antigravity", "run_command", { CommandLine: "npm test" })), {});
});

test("the workspace agent's hook applies the gate of the supervision directory, with no supervisor running", async () => {
  const root = fs.mkdtempSync(path.join(short, "root-"));
  const supervision = prepare(path.join(root, ".align-local"), "on");
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: supervision, ALIGN_NO_AUTOSTART: "1" };
  const hook = (harness: string, tool_name: string, tool_input: unknown) =>
    run("src/hook.ts", [harness, "PreToolUse", "--post-tool-use"], { session_id: "synthetic-session", tool_use_id: "synthetic-call", cwd: root, tool_name, tool_input }, env);

  for (const harness of ["claude", "codex"]) {
    const launch = await hook(harness, "Bash", { command: "codex exec \"fix the bug\"" });
    assert.equal(launch.code, 0, launch.stderr);
    const decision = (jsonOut(launch).hookSpecificOutput ?? {}) as Record<string, unknown>;
    assert.equal(decision.permissionDecision, "deny", harness);
    assert.match(String(decision.permissionDecisionReason), /^Align: do not start codex in a shell\./);
    const read = (jsonOut(await hook(harness, "Read", { file_path: path.join(supervision, "v3", "openai.key") })).hookSpecificOutput ?? {}) as Record<string, unknown>;
    assert.equal(read.permissionDecision, "deny", harness);
    const relative = (jsonOut(await hook(harness, "Bash", { command: "cat .align-local/v3/openai.key" })).hookSpecificOutput ?? {}) as Record<string, unknown>;
    assert.equal(relative.permissionDecision, "deny", harness);
    const ordinary = await hook(harness, "Bash", { command: "npm test" });
    assert.equal(ordinary.code, 0);
    assert.equal(((jsonOut(ordinary).hookSpecificOutput ?? {}) as Record<string, unknown>).permissionDecision, undefined, harness);
  }
});

test("the OpenCode plugin and a custom adapter's hook apply the gate in their own process", async () => {
  const home = alignHome("on", short);
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const hooks = await createObservationPlugin(home)({ client: {}, directory: repo });
  const before = hooks["tool.execute.before"];
  await assert.rejects(before({ tool: "bash", sessionID: "synthetic-session", callID: "c1" }, { args: { command: "codex exec \"fix the bug\"" } }), /^Error: Align: do not start codex in a shell\./);
  await assert.rejects(before({ tool: "read", sessionID: "synthetic-session", callID: "c2" }, { args: { filePath: path.join(home, "v3", "openai.key") } }), CLOSED);
  await assert.rejects(before({ tool: "bash", sessionID: "synthetic-session", callID: "c3" }, { args: { command: "align v3 on" } }), /for the person at this computer/);
  await before({ tool: "bash", sessionID: "synthetic-session", callID: "c4" }, { args: { command: "npm test" } });
  await before({ tool: "read", sessionID: "synthetic-session", callID: "c5" }, { args: { filePath: path.join(repo, "a.ts") } });

  // A custom adapter maps its own field names, and the gate reads the call through that mapping.
  const root = fs.mkdtempSync(path.join(short, "root-"));
  const supervision = prepare(path.join(root, ".local"), "on");
  fs.mkdirSync(path.join(supervision, "adapters"), { mode: 0o700 });
  fs.writeFileSync(path.join(supervision, "adapters", "fixture.json"), JSON.stringify({
    id: "synthetic-adapter",
    hooks: { events: { Before: "pre_tool", After: "post_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".workspace"), ALIGN_SUPERVISION_HOME: supervision };
  const adapter = (name: string, args: unknown) =>
    run("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Before"], { run: { id: "synthetic-run" }, call: { id: "synthetic-call", name, args } }, env, repo);
  const launch = await adapter("Bash", { command: "claude -p \"review\"" });
  assert.equal(launch.code, 0, launch.stderr);
  assert.deepEqual([jsonOut(launch).decision, jsonOut(launch).deny], ["deny", true]);
  assert.match(String(jsonOut(launch).reason), /do not start claude in a shell/);
  assert.equal(jsonOut(await adapter("Read", { file_path: path.join(supervision, "v3", "openai.key") })).decision, "deny");
  assert.deepEqual(jsonOut(await adapter("Bash", { command: "npm test" })), {});
});

test("with a daemon that only observes, the hook still stops the call and the daemon records it as denied", async () => {
  const home = alignHome("on", short);
  const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
  const observer = await startDaemon({ home, env: { ...process.env, ALIGN_HOME: home }, workers: false, privateSocket: true, wake: null });
  try {
    const socket = observer.socketPath!;
    const hook = (session: string, tool_name: string, tool_input: unknown) =>
      run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", home], { conversation_id: session, cwd: repo, tool_name, tool_input }, {});
    const recorded = (session: string) => observer.ctx.db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id").all(session).map(row => ({ ...row }));

    const launch = jsonOut(await hook("synthetic-launch", "run_command", { CommandLine: "codex exec \"fix the bug\"" }));
    assert.equal(launch.decision, "deny");
    assert.deepEqual(recorded("synthetic-launch"), [{ status: "denied", error_summary: "v3 gate" }]);

    assert.deepEqual(jsonOut(await hook("synthetic-ordinary", "run_command", { CommandLine: "npm test" })), {});
    assert.deepEqual(recorded("synthetic-ordinary"), [{ status: "started", error_summary: null }]);

    // A client that asks the daemon to decide gets the gate's answer from it, though its guardrails are off.
    const asked = await observeHook(socket, "antigravity", "PreToolUse",
      JSON.stringify({ conversation_id: "synthetic-asked", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: "gemini -p \"review\"" } }), null, true, true, false);
    assert.match(asked?.denial ?? "", /do not start gemini in a shell/);
    assert.deepEqual(recorded("synthetic-asked"), [{ status: "denied", error_summary: "v3 gate" }]);
    // One that only reports is told nothing, and its call is on record as it reported it.
    const reported = await observeHook(socket, "antigravity", "PreToolUse",
      JSON.stringify({ conversation_id: "synthetic-reported", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: "gemini -p \"review\"" } }), "gate", true, false, false);
    assert.equal(reported?.denial, undefined);
    assert.deepEqual(recorded("synthetic-reported"), [{ status: "denied", error_summary: "v3 gate" }]);
  } finally {
    await observer.close();
  }

  // The daemon that decides for its hooks: the hook stops the call, and the daemon has it on record as denied.
  const decider = await daemon();
  try {
    prepare(decider.home, "on");
    const env = { ALIGN_HOME: decider.home, ALIGN_PORT: String(decider.port) };
    const launch = await run("src/supervision/hook.ts", ["claude", "PreToolUse"], { session_id: "synthetic-decided", cwd: repo, tool_name: "Bash", tool_input: { command: "codex exec x" } }, env);
    assert.equal(launch.code, 2);
    assert.match(launch.stderr, /do not start codex in a shell/);
    assert.deepEqual(decider.ctx.db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = 'synthetic-decided'").all().map(row => ({ ...row })),
      [{ status: "denied", error_summary: "v3 gate" }]);
    const ordinary = await run("src/supervision/hook.ts", ["claude", "PreToolUse"], { session_id: "synthetic-decided", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, env);
    assert.equal(ordinary.code, 0);
  } finally {
    await decider.close();
  }
});

test("the harness is told which tools to use only while v3 is on", async () => {
  const init = { jsonrpc: "2.0" as const, id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic-client", version: "1" } } };
  const instructions = async (home: string, role: "supervisor" | "worker" = "supervisor") => {
    const db = openDb(path.join(home, "align.db"));
    const { response } = await handleRpc(db, home, null, init, Date.now(), role, null, true);
    db.close();
    return (response as { result: { instructions: string } }).result.instructions;
  };
  const off = await instructions(alignHome("never"));
  const on = await instructions(alignHome("on"));
  assert.equal(on, off + V3_INSTRUCTIONS);
  assert.match(on, /call align_review or align_change with cwd set to your working directory/);
  assert.doesNotMatch(off, /align_review/);
  assert.doesNotMatch(await instructions(alignHome("on"), "worker"), /align_review/);
});

test("gate hardens macOS case-insensitivity, bare symlinks, word/link limit overflows, and pattern/glob inputs", () => {
  const home = prepare(path.join(scratch, "case-home", ".align-local"), "on");
  const parent = path.dirname(home);
  const dir = path.join(home, "v3");
  const key = path.join(dir, "openai.key");
  fs.writeFileSync(key, "synthetic", { mode: 0o600 });
  const repo = fs.mkdtempSync(path.join(scratch, "gate-hardening-"));

  // 1. Bare relative symlink without `/` pointing to v3/openai.key is caught in both shell and file tool inputs.
  const bareLink = path.join(repo, "innocent-name");
  fs.symlinkSync(key, bareLink);
  assert.match(gateReason(shell("cat innocent-name"), home, { cwd: repo }) ?? "", CLOSED, "shell bare symlink");
  assert.match(gateToolInput({ file_path: "innocent-name" }, home, { cwd: repo }) ?? "", CLOSED, "tool bare symlink");

  // 2. Glob/pattern inputs targeting v3 relative to sibling `path` are caught, while benign Grep stays open.
  assert.match(gateToolInput({ path: parent, pattern: ".align-local/v3/**" }, home, { cwd: repo }) ?? "", CLOSED, "Glob pattern with sibling path");
  assert.match(gateToolInput({ path: home, glob: "v3/**" }, home, { cwd: repo }) ?? "", CLOSED, "glob arg with sibling path");
  assert.match(gateToolInput({ path: parent, pattern: "**/.align-local/v3/**" }, home, { cwd: repo }) ?? "", CLOSED, "recursive glob pattern");
  assert.equal(gateToolInput({ path: repo, pattern: "v3" }, home, { cwd: repo }), null, "benign Grep in repo passes");

  // 3. Case-insensitive matching on macOS catches mixed-case spellings of the closed directory.
  if (process.platform === "darwin") {
    const upperDir = dir.replace(/\/v3$/, "/V3");
    assert.match(gateReason(shell(`cat ${upperDir}/openai.key`), home, { cwd: repo }) ?? "", CLOSED, "mixed-case shell path");
    assert.match(gateReason({ kind: "file_read", target: `${upperDir}/openai.key` }, home, { cwd: repo }) ?? "", CLOSED, "mixed-case file_read");
    assert.match(gateReason(shell("cat .ALIGN-LOCAL/V3/openai.key"), home, { cwd: parent }) ?? "", CLOSED, "mixed-case dotdir spelling");
  }

  // 4. Commands exceeding MAX_WORDS (512) or MAX_LINK_CHECKS (32) do NOT fail open when a later token targets v3.
  const paddingWords = Array.from({ length: 520 }, (_, i) => `arg${i}`).join(" ");
  assert.match(gateReason(shell(`echo ${paddingWords} && cat v3/openai.key`), home, { cwd: home }) ?? "", CLOSED, "past MAX_WORDS targeting v3");
  const paddingPaths = Array.from({ length: 40 }, (_, i) => `/tmp/nonexistent-pad-${i}/a`).join(" ");
  assert.match(gateReason(shell(`ls ${paddingPaths} && cat v3/openai.key`), home, { cwd: home }) ?? "", CLOSED, "past MAX_LINK_CHECKS targeting v3");
});

test("gate and hook unwrap Antigravity nested toolCall PreToolUse payloads", async () => {
  const home = prepare(path.join(scratch, "agy-toolcall-home", ".align-local"), "on");
  const key = path.join(home, "v3", "openai.key");
  fs.writeFileSync(key, "synthetic", { mode: 0o600 });
  const env = { ALIGN_HOME: home };

  const codex = await run("src/supervision/hook.ts", ["antigravity", "PreToolUse"], {
    hookEventName: "PreToolUse",
    cwd: scratch,
    toolCall: { id: "t1", name: "run_command", args: { CommandLine: "codex review src/app.ts" } },
  }, env);
  assert.equal(codex.code, 0);
  const codexOut = JSON.parse(codex.stdout);
  assert.equal(codexOut.decision, "deny");
  assert.match(codexOut.reason, /do not start codex in a shell/);

  const alignOn = await run("src/supervision/hook.ts", ["antigravity", "PreToolUse"], {
    hookEventName: "PreToolUse",
    workspacePaths: [scratch],
    toolCall: { id: "t2", name: "run_command", args: { CommandLine: "align on" } },
  }, env);
  assert.equal(alignOn.code, 0);
  assert.equal(JSON.parse(alignOn.stdout).decision, "deny");

  const readKey = await run("src/supervision/hook.ts", ["antigravity", "PreToolUse"], {
    hookEventName: "PreToolUse",
    cwd: scratch,
    toolCall: { id: "t3", name: "read_file", args: { Path: key } },
  }, env);
  assert.equal(readKey.code, 0);
  assert.equal(JSON.parse(readKey.stdout).decision, "deny");

  const safe = await run("src/supervision/hook.ts", ["antigravity", "PreToolUse"], {
    hookEventName: "PreToolUse",
    cwd: scratch,
    toolCall: { id: "t4", name: "run_command", args: { CommandLine: "ls -la" } },
  }, env);
  assert.equal(safe.code, 0);
  assert.equal(safe.stdout.trim(), "{}");
});

test("Wave 4: human-only governed launch/autopilot commands, env -iS clusters, and line continuations are stopped by v3/gate", () => {
  const humanOnly: [string, string][] = [
    ["align remote allow-escalate on", "align remote allow-escalate on"],
    ["align remote allow-escalate --allow-software-key on", "align remote allow-escalate on"],
    ["align remote allow-escalate on --allow-software-key --json", "align remote allow-escalate on"],
    ["align remote --json allow-escalate on", "align remote allow-escalate on"],
    ["align remote allow-escalate -allow-software-key -- on", "align remote allow-escalate on"],
    ["align afk", "align afk"],
    ["align afk --until 2h --arm-remote ms_0000aaaa0000bbbb", "align afk"],
    ["align back", "align back"],
    ["align back --json", "align back"],
    ["align relay", "align relay"],
    ["align relay ms_0000aaaa0000bbbb --to codex", "align relay"],
    ["align go remote", "align go remote"],
    ["align go --harness claude remote", "align go remote"],
    ["align go --recipe remote", "align go remote"],
    ["align go --recipe=remote", "align go remote"],
    ["align launch --remote-control", "align launch --remote-control"],
    ["align launch -remote-control", "align launch --remote-control"],
    ["align launch --exec-mode remote", "align launch --exec-mode remote"],
    ["align launch --exec-mode=remote", "align launch --exec-mode remote"],
    ["align launch -exec-mode remote", "align launch --exec-mode remote"],
    ["align launch --chrome", "align launch --chrome"],
    ["align launch -chrome", "align launch --chrome"],
    ["align launch --cloud", "align launch --cloud"],
    ["align launch --trust-recipe custom", "align launch --trust-recipe"],
    ["align launch --trust-recipe=custom", "align launch --trust-recipe"],
    ["align launch --recipe remote", "align launch --remote-control"],
    ["align go fix --chrome", "align launch --chrome"],
    ["align go fix --cloud", "align launch --cloud"],
    ["align go fix --remote-control", "align launch --remote-control"],
    ["align go fix --exec-mode remote", "align launch --exec-mode remote"],
    ["align go fix --trust-recipe custom", "align launch --trust-recipe"],
    // Pseudo-terminal + env-unsetting bypasses from audit #650 P0 #1.
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align afk", "align afk"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align back", "align back"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align relay ms_0000aaaa0000bbbb --to codex", "align relay"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align remote allow-escalate on", "align remote allow-escalate on"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align go remote", "align go remote"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --chrome", "align launch --chrome"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --cloud", "align launch --cloud"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --remote-control", "align launch --remote-control"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --trust-recipe custom", "align launch --trust-recipe"],
    // env -iS / -0iS / -vS short-option clusters.
    [`env -iS "align afk"`, "align afk"],
    [`env -0iS "align back"`, "align back"],
    [`env -vS"align relay"`, "align relay"],
    [`env -iS "align remote allow-escalate --allow-software-key on"`, "align remote allow-escalate on"],
    [`align 2>/dev/null afk`, "align afk"],
  ];
  for (const [cmd, want] of humanOnly) {
    assert.equal(ownCommand(cmd), want, cmd);
    for (const state of ["on", "off"] as const) {
      const home = alignHome(state);
      assert.match(gateReason(shell(cmd), home) ?? "", /is for the person at this computer to run/, `${state}: ${cmd}`);
    }
  }

  // Tightening / read-only / dry-run safe forms still pass.
  for (const ok of [
    "align remote allow-escalate off",
    "align remote allow-escalate status",
    "align remote allow-escalate",
    "align launch --dry-run --json",
    "align launch --exec-mode bg --name remote 'fix bug'",
    "align launch -- --chrome",
    "align go fix --dry-run",
    "align go fix 'investigate remote bug'",
  ]) {
    assert.equal(ownCommand(ok), null, ok);
  }

  // env -iS / -0iS / -vS and POSIX line continuations on executor launches.
  for (const [cmd, exec] of [
    [`env -iS "claude --bare"`, "claude"],
    [`env -0iS "claude --bare"`, "claude"],
    [`env -vS"claude --bare"`, "claude"],
    [`env -iS "codex exec hi"`, "codex"],
    [`env -uS claude --bare`, "claude"],
    ["cl\\\naude --bare", "claude"],
    ["co\\\r\ndex exec hi", "codex"],
    [`python3 -c 'import os; os.system("cl"+"aude --bare")'`, "claude"],
  ] as const) {
    assert.equal(executorLaunched(cmd), exec, cmd);
  }
});
