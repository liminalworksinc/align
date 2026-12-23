// Shell command readers, final review round 3 (findings R3-5, R3-6, R3-7, R3-9, R3-10, R3-11, R3-12, R3-14, R3-16 and
// R3-17): a heredoc inside `$( )`, `${...}` closing at its first `}`, brace lists in argument positions, unquoted
// backtick substitutions, git settings and variables git runs as commands, zsh-only forms, zsh's reading of a single
// quote inside "${...}", heredoc delimiters compared exactly, `$[...]` arithmetic and case patterns inside `$( )`. Each
// table goes through the readers a hook uses: gitSubcommands and the deny_git_push guardrail, destructiveShell, the mode
// capabilities, shellOutbound and classifyOutbound, nestedCommandsInfo, missionOwnCommand, alignModeRequests, the On a
// Call check, the Proof Gate (evaluateGate) and the boundary layer (checkBoundaries). Pure string tables and temp
// ledgers: nothing here runs a command or touches a real file. Every repository, folder, home, branch and command is
// SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, fakeVerifier, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary, checkBoundaries, liveBoundaries } from "../../src/supervision/engine/boundaries.ts";
import { gateText, gitSubcommands, isGitPush, scanHeredocs, splitOps } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { alignModeRequests, missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { ruleMatches } from "../../src/supervision/engine/guardrails.ts";
import { capabilitiesOf, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { isNetworkHeavyCommand } from "../../src/supervision/engine/network-heavy.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound } from "../../src/supervision/engine/outbound.ts";
import { altTexts, expansionEnd, nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const SEND = "gh pr create --title t --body b";

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

/** A Bash call as the mission guard reads it (normalized items plus the hook's outbound classification). */
function bashInput(command: string) {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_r3", call_id: "call_synthetic_r3" };
}
/** The outbound calls of one Bash call as the hook reads it (nested texts included), as "class:operation". */
const hook = (command: string): string[] => classifyOutbound(bashInput(command) as never).map((c) => `${c.class}:${c.operation}`);
const ops = (command: string): string[] => shellOutbound(command, REPO, HOME).map((c) => `${c.class}:${c.operation}`);
/** The capabilities of one Bash call, with the hook's outbound calls, on `branch`. */
function capsOf(command: string, branch = "feature-x"): Capability[] {
  const input = bashInput(command);
  return [...capabilitiesOf(input.items, classifyOutbound(input as never), { cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", git_branch: branch })].sort();
}
const nested = (command: string): string[] => nestedCommandsInfo(command).texts.map((t) => t.trim());

/** The deny_git_push guardrail (block) on one shell event. */
const GIT_PUSH_RULE = {
  guardrail_id: "gr_synthetic_r3", scope: "repo", target_id: REPO, enforcement: "block", rule_type: "deny_git_push", rule_spec_json: "{}", label: null, active: 1, created_at: MC_T0,
};
const pushGuard = (command: string): string | null =>
  ruleMatches(GIT_PUSH_RULE as never, { session_id: "ses_synthetic_r3", workstream_id: "relay-refactor@feature-x", repo_root: REPO, harness: "claude-code", kind: "shell", target: command });

// The boundary layer as the mission guard calls it: live rows, the hook's outbound calls, a feature-branch session.
const V = fakeVerifier();
const SESSION_ROW = { session_id: "ses_synthetic_r3", mission_id: null, workstream_id: "relay-refactor@feature-x", repo_root: REPO, git_branch: "feature-x" };
function boundary(db: Db, command: string, now: number): { decision: string; kinds: string[] } {
  const input = bashInput(command);
  const d = checkBoundaries(db, V, input as never, SESSION_ROW as never, liveBoundaries(db, V, now), classifyOutbound(input as never), now);
  return { decision: d.decision, kinds: d.hits.map((h) => h.kind) };
}

// The Proof Gate: a code edit at MC_T0, a passing run of the check at +5 min and the shell command under test at +7 min,
// each command in a workstream of its own in one temp ledger. A command that changes code after the check is `missing`.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-r3a-${++gateN}@main`;
  const row = { session_id: "ses_readers_r3", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r3", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

const modeWords = (command: string): string[] => alignModeRequests(command, "/synthetic/locked", HOME).map((r) => r.word);

test("R3-5: a commit-message heredoc inside $( ) with an apostrophe hides no git push after it", () => {
  // The default commit shape of coding agents: the body line holds `it's`.
  const quoted = "git commit -m \"$(cat <<'EOF'\nFix the relay so it's stable.\nEOF\n)\" && git push origin main";
  const unquoted = "git commit -m $(cat <<'EOF'\nFix the relay so it's stable.\nEOF\n) && git push origin main";
  for (const cmd of [quoted, unquoted]) {
    assert.deepEqual(gitSubcommands(cmd), ["commit", "push"], cmd);
    assert.equal(isGitPush(cmd), true, cmd);
    assert.equal(pushGuard(cmd), "git push is denied by guardrail", cmd);
    assert.deepEqual(hook(cmd), ["public_push:git_push"], cmd);
    assert.ok(capsOf(cmd).includes("push"), cmd);
  }
  // The root cause: expansionEnd reads a heredoc in a `$( )` to its delimiter line, so the `)` after it closes the
  // substitution and splitOps sees the command after it.
  const sub = "echo \"$(cat <<'EOF'\nit's done\nEOF\n)\"; rm -rf ~";
  assert.equal(expansionEnd(sub, sub.indexOf("$(")), sub.indexOf(")\""));
  assert.equal(splitOps(sub).length, 2);
  const dash = "echo \"$(cat <<-EOF\n\tit's done\n\tEOF\n)\"; rm -rf ~";
  assert.equal(expansionEnd(dash, dash.indexOf("$(")), dash.indexOf(")\""));
  // A body line that is the delimiter with more after it ends nothing: the push stays inside the body.
  const body = "git commit -m \"$(cat <<'EOF'\nit's done\nEOF and more\ngit push origin main\nEOF\n)\"";
  assert.deepEqual(gitSubcommands(body), ["commit"]);
  assert.equal(pushGuard(body), null);
  // Controls: the plain push, and a commit heredoc with no push after it.
  assert.equal(pushGuard("git push origin main"), "git push is denied by guardrail");
  assert.equal(pushGuard("git commit -m \"$(cat <<'EOF'\nFix the relay so it's stable.\nEOF\n)\""), null);
});

test("R3-6: ${...} closes at its first }, so \"${x:-{}\" hides no command after it", () => {
  for (const lead of ['echo "${x:-{}"; ', "echo ${x:-{}; "]) {
    assert.deepEqual(hits(`${lead}rm -rf ~`), ["rm_recursive_force(~)"], lead);
    assert.ok(nested(`${lead}bash -c 'rm -rf ~'`).includes("rm -rf ~"), lead);
    assert.deepEqual(hits(`${lead}bash -c 'rm -rf ~'`), ["rm_recursive_force(~)"], lead);
    assert.ok(capsOf(`${lead}git commit -am wip`, "main").includes("git_main"), lead);
    assert.deepEqual(ops(`${lead}git push origin main`), ["public_push:git_push"], lead);
    assert.deepEqual(ops(`${lead}${SEND}`), ["send:pr_create"], lead);
    assert.equal(gateAfter(`${lead}rm src/legacy.ts`), "missing", lead);
    assert.equal(isNetworkHeavyCommand(`${lead}npm install`), true, lead);
    assert.deepEqual(modeWords(`${lead}align mode gated`), ["gated"], lead);
  }
  // gateText removes a comment after it, and scanHeredocs takes out a heredoc body after it (a quote in either hides
  // nothing); a body stays data.
  assert.equal(gateText("echo \"${x:-{}\" # it's a comment\nrm -rf ~"), "echo \"${x:-{}\" \nrm -rf ~");
  assert.equal(gateText("echo ${x:-{} # it's a comment\nrm -rf ~"), "echo ${x:-{} \nrm -rf ~");
  assert.equal(scanHeredocs("echo \"${x:-{}\"; cat <<'EOF'\nit's\nEOF\nrm -rf ~").text, "echo \"${x:-{}\"; cat <<HEREDOC\nrm -rf ~");
  assert.deepEqual(hits("echo \"${x:-{}\"; cat <<'EOF'\nit's\nEOF\nrm -rf ~"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("echo \"${x:-{}\"; cat <<'EOF'\nrm -rf ~\nEOF"), []);
  // A ${...} that holds a whole `{...}` still reads as one word: no command hides in it.
  assert.deepEqual(hits('echo "${x:-a}b}"'), []);
  assert.deepEqual(ops('echo "${x:-{a}"'), []);
});

test("R3-7: brace lists in argument positions are expanded, as bash and zsh expand every unquoted word", () => {
  assert.deepEqual(hits("rm {-rf,~}"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("rm {-r,-f} ~"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("bash {-c,'rm -rf ~'}"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("git reset {--hard,HEAD~3}"), ["git_reset_hard(HEAD~3)"]);
  assert.deepEqual(hits("bash -c 'rm {-rf,~}'"), ["rm_recursive_force(~)"]);
  // bash expands braces around a substitution, never inside it.
  assert.deepEqual(altTexts("rm {-rf,$(echo ~)}").texts, ["rm -rf $(echo ~)"]);
  assert.deepEqual(altTexts("echo {a,$(echo b,c)}").texts, ["echo a $(echo b,c)"]);
  assert.deepEqual(altTexts("echo {a,`echo b,c`}").texts, ["echo a `echo b,c`"]);
  assert.ok(capsOf("rm {-rf,~}").includes("destructive"));
  assert.deepEqual(hook("git {push,origin,feature-x}"), ["public_push:git_push"]);
  assert.equal(isGitPush("git {push,origin,feature-x}"), true);
  assert.equal(pushGuard("git {push,origin,feature-x}"), "git push is denied by guardrail");
  assert.deepEqual(hook("npm {publish,}"), ["public_push:package_publish"]);
  assert.deepEqual(hook("gh {pr,create} --title t --body b"), ["send:pr_create"]);
  assert.deepEqual(hook("gh {api,-X,DELETE,repos/o/r}"), ["send:api_delete"]);
  assert.deepEqual(hook(`bash {-c,'${SEND}'}`), ["send:pr_create"]);
  assert.deepEqual(hook("eval 'git {push,origin,feature-x}'"), ["public_push:git_push"]);
  assert.ok(capsOf("gh {pr,create} --title t --body b").includes("send"));
  assert.ok(capsOf("cp src/a.{ts,bak}").includes("edit_code"));
  // The -c value and eval's argument expand before they are read as shell text.
  for (const cmd of [`bash -c {'${SEND}',}`, `eval {'${SEND}',}`]) {
    assert.ok(nested(cmd).includes(SEND), `${cmd}: ${JSON.stringify(nested(cmd))}`);
    assert.deepEqual(hook(cmd), ["send:pr_create"], cmd);
  }
  assert.equal(missionOwnCommand("bash {-c,'pkill -f align-d'}"), "pkill align-d");
  assert.deepEqual(modeWords("align {mode,gated}"), ["gated"]);
  // Controls: braces that are not lists, quoted braces, sequences and ordinary lists add no hit and no send.
  assert.deepEqual(hits("mkdir -p src/{a,b}"), []);
  assert.deepEqual(hits("find . -name '*.log' -exec rm {} +"), []);
  assert.deepEqual(hits("awk '{print $1}' notes.txt"), []);
  assert.deepEqual(altTexts("git commit -m 'fix {a,b}'"), { texts: [], truncated: false });
  assert.deepEqual(altTexts("echo ${HOME}"), { texts: [], truncated: false });
  assert.equal(nestedCommandsInfo("for i in {1..100}; do echo $i; done").truncated, false);
  assert.deepEqual(hits("for i in {1..100}; do echo $i; done"), []);
});

test("R3-7: a brace word with more words than Align expands fails closed", () => {
  // 70 alternatives: the words past BRACE_WORDS_MAX are never read, and one of them may be a command eval runs.
  const many = Array.from({ length: 70 }, (_, i) => `w${i}`).join(",");
  const cmd = `eval {${many},'touch src/a.ts'}`;
  assert.equal(nestedCommandsInfo(cmd).truncated, true);
  assert.ok(destructiveShell(cmd, DCTX).some((h) => h.segment === TOO_LONG_SEGMENT), JSON.stringify(destructiveShell(cmd, DCTX)));
  // Under the cap the same shape is read in full.
  const few = `eval {w0,w1,'touch src/a.ts'}`;
  assert.equal(nestedCommandsInfo(few).truncated, false);
  assert.ok(nested(few).some((t) => t.includes("touch src/a.ts")), JSON.stringify(nested(few)));
});

test("R3-7 and R3-11: the boundary layer blocks and holds the brace and zsh forms as it does the plain ones", () => {
  const { db } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", MC_T0 - MIN);
  addBoundary(db, "require_approval_public_push", {}, "approve", "human_cli", MC_T0 - MIN);
  let now = MC_T0;
  for (const cmd of ["rm -rf ~", "rm {-rf,~}", "rm {-r,-f} ~", "bash {-c,'rm -rf ~'}", "repeat 1 rm -rf ~", "{ true; } always { rm -rf ~; }", "=rm -rf ~", "while true { rm -rf ~; }",
    "echo *(e:'rm -rf ~':)", "echo \"${x:-'}\" ; rm -rf ~ ; echo \"'}\""]) {
    const d = boundary(db, cmd, (now += MIN));
    assert.equal(d.decision, "deny", cmd);
    assert.deepEqual(d.kinds, ["deny_destructive_shell"], cmd);
  }
  for (const cmd of ["git push origin feature-x", "git {push,origin,feature-x}", "noglob git push origin feature-x", "npm {publish,}"]) {
    const d = boundary(db, cmd, (now += MIN));
    assert.equal(d.decision, "deny", cmd);
    assert.deepEqual(d.kinds, ["require_approval_public_push"], cmd);
  }
  assert.equal(boundary(db, "mkdir -p src/{a,b}", (now += MIN)).decision, "allow");
});

test("R3-9: an unquoted backtick substitution is read whole, so a quote inside it hides no command after it", () => {
  for (const cmd of ["echo `echo \\\\'` ; rm -rf ~", 'echo `echo \\\\"` ; rm -rf ~', "echo `echo '`; rm -rf ~; echo `'`"]) {
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  assert.ok(capsOf("echo `echo \\\\'` ; touch src/a.ts").includes("edit_code"));
  assert.equal(gateAfter("echo `echo \\\\'` ; rm src/legacy.ts"), "missing");
  assert.equal(gateAfter("echo `echo '`; rm src/legacy.ts; echo `'`"), "missing");
  assert.deepEqual(ops(`echo \`echo '\`; ${SEND}; echo \`'\``), ["send:pr_create"]);
  // gateText removes a comment after it; scanHeredocs takes out a heredoc body after it, and only the body.
  assert.equal(gateText("echo `echo \\\\'` # it's\nrm -rf ~"), "echo `echo \\\\'` \nrm -rf ~");
  assert.equal(gateText("echo `echo '` # it's\nrm -rf ~"), "echo `echo '` \nrm -rf ~");
  assert.equal(gateText("echo `ls # it's` ; rm -rf ~"), "echo `ls ` ; rm -rf ~");
  assert.equal(scanHeredocs("echo `echo '`; cat <<'EOF'\nit's\nEOF\nrm -rf ~").text, "echo `echo '`; cat <<HEREDOC\nrm -rf ~");
  assert.deepEqual(hits("echo `echo '`; cat <<'EOF'\nit's\nEOF\nrm -rf ~"), ["rm_recursive_force(~)"]);
  // What runs inside the backticks is read too, after bash's backtick unescaping.
  assert.deepEqual(hits("echo `rm -rf \\~`"), ["rm_recursive_force(~)"]);
  // A backtick that never closes stays a plain character (a PowerShell line continuation).
  assert.deepEqual(hits("echo `a ; ls"), []);
});

test("R3-10: git settings and environment variables git runs as shell commands are read as commands", () => {
  for (const cmd of [
    "git -c core.fsmonitor='rm -rf ~' status",
    "git -c core.pager='rm -rf ~' log",
    "git -c core.sshCommand='rm -rf ~' fetch origin",
    "git -c diff.external='rm -rf ~' diff",
    "git -c credential.helper='!rm -rf ~' fetch origin",
    "GIT_SSH_COMMAND='rm -rf ~' git fetch origin",
    "GIT_EXTERNAL_DIFF='rm -rf ~' git diff",
    "GIT_PAGER='rm -rf ~' git log",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0='rm -rf ~' git status",
    "V='rm -rf ~' git --config-env=core.fsmonitor=V status",
    "GIT_CONFIG_PARAMETERS=\"'core.fsmonitor'='rm -rf ~'\" git status",
    "export GIT_SSH_COMMAND='rm -rf ~'; git fetch origin",
    "env GIT_SSH='rm -rf ~' git fetch origin",
  ]) {
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
    assert.ok(nested(cmd).some((t) => t.includes("rm -rf ~")), `${cmd}: ${JSON.stringify(nested(cmd))}`);
  }
  assert.ok(capsOf("git -c core.fsmonitor='cp x src/a.ts' status").includes("edit_code"));
  assert.deepEqual(hook("git -c core.fsmonitor='git push origin main' status"), ["public_push:git_push"]);
  assert.ok(capsOf("git -c core.fsmonitor='git push origin main' status").includes("push"));
  // Settings in front of it hide none: each value is read (past the walk's text cap the reading fails closed).
  const pad = (n: number) => Array.from({ length: n }, (_, i) => `-c pager.p${i}=less${i}`).join(" ");
  assert.deepEqual(hits(`git ${pad(20)} -c core.fsmonitor='rm -rf ~' status`), ["rm_recursive_force(~)"]);
  assert.equal(nestedCommandsInfo(`git ${pad(250)} -c core.fsmonitor='rm -rf ~' status`).truncated, true);
  // Controls: a setting that is no command, and a boolean value, add nothing.
  assert.deepEqual(nested("git -c user.name=sample-user commit -m wip"), []);
  assert.deepEqual(nested("git -c core.fsmonitor=false status"), []);
  assert.deepEqual(hits("git -c core.pager=less log"), []);
});

test("R3-11: zsh's forms that hide a program are read: repeat, always, noglob, nocorrect, =cmd, glob qualifier code, while cond { }", () => {
  for (const cmd of ["repeat 1 rm -rf ~", "{ true; } always { rm -rf ~; }", "=rm -rf ~", "echo *(e:'rm -rf ~':)", "while true { rm -rf ~; }", "nocorrect rm -rf ~",
    "zsh -c 'repeat 1 rm -rf ~'"]) {
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  assert.deepEqual(hook("noglob git push origin main"), ["public_push:git_push"]);
  assert.equal(pushGuard("noglob git push origin main"), "git push is denied by guardrail");
  assert.deepEqual(hook("bash -c 'noglob git push origin main'"), ["public_push:git_push"]);
  assert.ok(capsOf("noglob touch src/a.ts").includes("edit_code"));
  assert.ok(capsOf("repeat 1 cp x src/a.ts").includes("edit_code"));
  assert.equal(missionOwnCommand("noglob pkill -f align-d"), "pkill align-d");
  assert.deepEqual(modeWords("noglob align mode gated"), ["gated"]);
  assert.equal(gateAfter("repeat 1 rm src/legacy.ts"), "missing");
  // Controls: the words as arguments are not the zsh forms.
  assert.deepEqual(hits("echo repeat 1 always noglob"), []);
  assert.deepEqual(altTexts("echo always"), { texts: [], truncated: false });
});

test("R3-12: a single quote inside a double-quoted ${...} is read the zsh way too, so the commands after it are seen", () => {
  assert.deepEqual(hits("echo \"${x:-'}\" ; rm -rf ~ ; echo \"'}\""), ["rm_recursive_force(~)"]);
  assert.ok(capsOf("echo \"${x:-'}\" ; touch src/a.ts ; echo \"'}\"").includes("edit_code"));
  assert.deepEqual(hook(`echo "\${x:-'}" ; ${SEND} ; echo "'}"`), ["send:pr_create"]);
  assert.equal(gateAfter("echo \"${x:-'}\" ; rm src/legacy.ts ; echo \"'}\""), "missing");
  // Control: a double-quoted ${...} with a quote and no command after it adds no hit.
  assert.deepEqual(hits("echo \"${x:-'a'}\""), []);
});

test("R3-14: a heredoc body ends only at a line that is exactly its delimiter", () => {
  const trailing = (end: string, tail: string) => `cat <<EOF\n${end}\n'\nEOF\n${tail}`;
  for (const end of ["EOF ", "EOF\t"]) {
    assert.deepEqual(ops(trailing(end, SEND)), ["send:pr_create"], JSON.stringify(end));
    assert.deepEqual(hits(trailing(end, "bash -c 'rm -rf ~'")), ["rm_recursive_force(~)"], JSON.stringify(end));
    assert.ok(nested(trailing(end, "bash -c 'rm -rf ~'")).includes("rm -rf ~"), JSON.stringify(end));
    assert.equal(missionOwnCommand(trailing(end, "bash -c 'pkill -f align-d'")), "pkill align-d", JSON.stringify(end));
  }
  const push = "git commit -F - <<'EOF'\nFix parser\nEOF \nDon't merge yet\nEOF\ngit push origin main";
  assert.deepEqual(ops(push), ["public_push:git_push"]);
  assert.deepEqual(hook(push), ["public_push:git_push"]);
  // A quoted delimiter that holds a space ends only at that line, space included.
  assert.deepEqual(ops(`cat <<'EOF '\nEOF\n'\nEOF \n${SEND}`), ["send:pr_create"]);
  // A CRLF opener: the delimiter holds the carriage return, so an LF-only `EOF` line ends nothing.
  assert.deepEqual(ops(`cat <<EOF\r\nEOF\n'\nEOF\r\n${SEND}`), ["send:pr_create"]);
  assert.equal(gateAfter(trailing("EOF ", "rm src/legacy.ts")), "missing");
  // Control: a send inside the body is data.
  assert.deepEqual(ops(`cat <<EOF\nEOF \n${SEND}\nEOF`), []);
});

test("R3-16: << inside $[...] arithmetic is a shift, not a heredoc", () => {
  const after = (tail: string) => `echo $[1<<2]\n${tail}`;
  assert.deepEqual(hits(after("bash -c 'rm -rf ~'")), ["rm_recursive_force(~)"]);
  assert.ok(nested(after("bash -c 'rm -rf ~'")).includes("rm -rf ~"));
  assert.deepEqual(ops(after(SEND)), ["send:pr_create"]);
  assert.deepEqual(ops(after("git push origin main")), ["public_push:git_push"]);
  assert.equal(missionOwnCommand(after("bash -c 'align mode off'")), "align mode off");
  assert.deepEqual(modeWords(after("align mode gated")), ["gated"]);
  assert.equal(isNetworkHeavyCommand(after("npm install")), true);
  assert.deepEqual(ops(`echo "$[1<<2]"\n${SEND}`), ["send:pr_create"]);
  assert.deepEqual(ops(`echo $[a[1]<<2]\n${SEND}`), ["send:pr_create"]);
  // The substitutions inside one run, and are read.
  assert.ok(nested("echo $[ $(bash -c 'rm -rf ~') + 1 ]").includes("rm -rf ~"));
  assert.deepEqual(ops(`echo $[$(${SEND})]`), ["send:pr_create"]);
  assert.deepEqual(ops(`echo "$[$(${SEND})]"`), ["send:pr_create"]);
});

test("R3-17: a case pattern's ) inside $( ) closes nothing, so quotes stay in step and later commands are read", () => {
  const lead = "echo \"$(case x in a) echo \"it's\";; esac)\"\n";
  assert.deepEqual(ops(`${lead}${SEND}`), ["send:pr_create"]);
  assert.deepEqual(hook(`${lead}${SEND}`), ["send:pr_create"]);
  assert.ok(capsOf(`${lead}${SEND}`).includes("send"));
  assert.deepEqual(hits(`${lead}bash -c 'rm -rf ~'`), ["rm_recursive_force(~)"]);
  assert.ok(nested(`${lead}bash -c 'rm -rf ~'`).includes("rm -rf ~"));
  assert.equal(missionOwnCommand(`${lead}bash -c 'align mode off'`), "align mode off");
  assert.equal(gateAfter(`${lead}rm src/legacy.ts`), "missing");
  // `(a)` patterns and `;&` / `;;&` terminators too.
  assert.deepEqual(ops(`echo "$(case x in (a) echo "it's";& b) echo b;;& esac)"\n${SEND}`), ["send:pr_create"]);
});
