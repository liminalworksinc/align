// Shell command readers, final review round 3, second batch (findings R3-8, R3-15, R3-18, R3-19, R3-23, R3-24, R3-25,
// R3-26, R3-27 and R3-28): bash 5.3's `${ cmd; }`, heredocs of a substitution that closed before its line break, a
// backtick inside double quotes, `((` and `$((` that are not arithmetic, a shell's option forms before its command
// text, GNU g-prefixed tools, a heredoc body line that ends a `$( )`, and gh writes outside the detailed table. Each
// table goes through the readers a hook uses: gitSubcommands and the deny_git_push guardrail, destructiveShell, the mode
// capabilities, shellOutbound and classifyOutbound, nestedCommandsInfo, missionOwnCommand, argvText, the Proof Gate
// (evaluateGate) and the boundary layer (checkBoundaries). Pure string tables and temp ledgers: nothing here runs a
// command or touches a real file. Every repository, folder, home, branch, term and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, fakeVerifier, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary, checkBoundaries, liveBoundaries } from "../../src/supervision/engine/boundaries.ts";
import { gitSubcommands, isGitPush, scanHeredocs, substitutionTexts } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { ruleMatches } from "../../src/supervision/engine/guardrails.ts";
import { capabilitiesOf, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { argvText, codeModeItems, normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound } from "../../src/supervision/engine/outbound.ts";
import { expansionEnd, nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const SEND = "gh pr create --title t --body b";

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

/** A Bash call as the mission guard reads it (normalized items plus the hook's outbound classification). */
function bashInput(command: string) {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_r3b", call_id: "call_synthetic_r3b" };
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
  guardrail_id: "gr_synthetic_r3b", scope: "repo", target_id: REPO, enforcement: "block", rule_type: "deny_git_push", rule_spec_json: "{}", label: null, active: 1, created_at: MC_T0,
};
const pushGuard = (command: string): string | null =>
  ruleMatches(GIT_PUSH_RULE as never, { session_id: "ses_synthetic_r3b", workstream_id: "relay-refactor@feature-x", repo_root: REPO, harness: "claude-code", kind: "shell", target: command });

// The boundary layer as the mission guard calls it: live rows, the hook's outbound calls, a feature-branch session.
const V = fakeVerifier();
const SESSION_ROW = { session_id: "ses_synthetic_r3b", mission_id: null, workstream_id: "relay-refactor@feature-x", repo_root: REPO, git_branch: "feature-x" };
function boundary(db: Db, command: string, now: number): { decision: string; kinds: string[]; recipients: string[] } {
  const input = bashInput(command);
  const calls = classifyOutbound(input as never);
  const d = checkBoundaries(db, V, input as never, SESSION_ROW as never, liveBoundaries(db, V, now), calls, now);
  return { decision: d.decision, kinds: d.hits.map((h) => h.kind), recipients: calls.map((c) => c.recipient_or_target ?? "") };
}

// The Proof Gate: a code edit at MC_T0, a passing run of the check at +5 min and the shell command under test at +7 min,
// each command in a workstream of its own in one temp ledger. A command that changes code after the check is `missing`.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-r3b-${++gateN}@main`;
  const row = { session_id: "ses_readers_r3b", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r3b", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

test("R3-18: a backtick substitution inside double quotes is read after bash's unescaping by the outbound reader", () => {
  // In double quotes bash turns `\"` into `"` inside a backtick substitution, so the inner text is `gh pr create ...
  // "t"`. Read raw, the backslash-quote pair left the gh command unreadable.
  const gh = 'echo "`gh pr create --title \\"t\\" --body \\"b\\"`"';
  assert.deepEqual(ops(gh), ["send:pr_create"]);
  assert.deepEqual(hook(gh), ["send:pr_create"]);
  assert.ok(capsOf(gh).includes("send"), gh);
  const push = 'echo "`git push \\"origin\\" \\"main\\"`"';
  assert.deepEqual(ops(push), ["public_push:git_push"]);
  // The finding's shape: an unquoted backtick whose text holds `\"` (bash keeps the backslash there), so the quote
  // opens no string over the gh command.
  assert.deepEqual(ops("echo `echo \\\"; gh pr create --title t --body b; echo \\\"`"), ["send:pr_create"]);
  assert.deepEqual(ops("echo `echo \\\"; git push origin feature-x; echo \\\"`"), ["public_push:git_push"]);
  // Controls: the unquoted form and a backtick of a read.
  assert.deepEqual(ops("echo `gh pr create --title t --body b`"), ["send:pr_create"]);
  assert.deepEqual(ops('echo "`gh pr view 1`"'), []);
});

test("R3-19 and R3-15: the heredoc of a substitution that closed before its line break is read first, by every reader", () => {
  // bash 5.3 reads the body of `<<A` (opened in `$( )`, which closed on the first line) at the outer line break, before
  // the outer `<<B`: body A is `x`, body B is the line after it. Read in opening order, the command line after B's
  // body was taken for a body line and the bash -c on it was missed.
  const rm = "cat $(cat <<A) <<B\nx\nA\ny\nB\nbash -c 'rm -rf ~'";
  assert.ok(nested(rm).includes("rm -rf ~"), JSON.stringify(nested(rm)));
  assert.ok(hits(rm).includes("rm_recursive_force(~)"), JSON.stringify(hits(rm)));
  const gh = `cat $(cat <<A) <<B\nx\nA\ny\nB\nbash -c '${SEND}'`;
  assert.deepEqual(hook(gh), ["send:pr_create"]);
  const own = "cat $(cat <<A) <<B\nx\nA\ny\nB\nbash -c 'align mode off'";
  assert.equal(missionOwnCommand(own), "align mode off");
  // The finding's shape: a `$( )` that spans a line break on the heredoc's opening line runs its commands.
  for (const inner of ["bash -c 'rm -rf ~'", "rm -rf ~"]) {
    const cmd = `cat <<EOF $(echo a\n${inner})\nbody\nEOF`;
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
  }
  assert.deepEqual(hook(`cat <<EOF $(echo a\nbash -c '${SEND}')\nbody\nEOF`), ["send:pr_create"]);
  assert.equal(missionOwnCommand("cat <<EOF $(echo a\nbash -c 'align mode off')\nbody\nEOF"), "align mode off");
  // R3-15, the finding's shape: the quoted heredoc of `x=$( )` is read first, so `don't` opens no string.
  assert.deepEqual(ops(`x=$(cat <<'EOF')\ndon't\nEOF\n${SEND}`), ["send:pr_create"]);
  assert.deepEqual(hook(`x=$(cat <<'EOF')\ndon't\nEOF\n${SEND}`), ["send:pr_create"]);
  // R3-15: the outbound lexer reads the same order (its own heredoc queue), so the gh command after the bodies is a
  // send.
  const lex = `cat $(cat <<A) <<B\nx\nA\ny\nB\n${SEND}`;
  assert.deepEqual(ops(lex), ["send:pr_create"]);
  // The body a send reads: bash 5 gives `draft-a` to A and `body-b` to B, so the pull request body is `body-b`. zsh and
  // bash 3.2 give A no lines, so the line-by-line reading adds the same send with its body unread (a boundary holds it).
  const body = shellOutbound("gh pr create --title t --body-file - $(true <<A) <<B\ndraft-a\nA\nbody-b\nB", REPO, HOME);
  assert.ok(body.some((c) => JSON.stringify(c.texts) === JSON.stringify(["t", "body-b"])), JSON.stringify(body.map((c) => c.texts)));
  assert.ok(body.some((c) => ((c.args as { unread?: string[] }).unread ?? []).length > 0), JSON.stringify(body.map((c) => c.args)));
  // zsh and bash 3.2 give such a heredoc no lines of the outer text, so the reading is not certain: readers that
  // fail closed on an open heredoc see it as open.
  assert.equal(scanHeredocs(lex, true).open, true);
  // zsh's reading of a moved heredoc: `B` reads to the lone `B` line, so the bash -c between runs in no shell that
  // reads it the bash 5.3 way; the line-by-line reading still finds it.
  const zsh = "cat <<A $(cat <<B)\nA\nbash -c 'rm -rf ~'\nB\nA";
  assert.ok(nested(zsh).includes("rm -rf ~"), JSON.stringify(nested(zsh)));
  // Controls: plain heredocs read in order hide nothing and add nothing.
  assert.deepEqual(hits("cat <<A <<B\nrm -rf ~\nA\ny\nB"), []);
  assert.deepEqual(ops("cat <<A\ngh pr create --title t --body b\nA"), []);
  assert.equal(scanHeredocs("cat <<A\nx\nA\necho done", true).open, false);
});

test("R3-23 and R3-25: (( and $(( are arithmetic only when bash finds their )), otherwise a subshell runs", () => {
  // `((echo a); rm -rf ~)`: the `)` matching the second `(` is not followed by `)`, so bash runs two nested subshells.
  for (const cmd of ["((echo a); rm -rf ~)", "((echo a) ; bash -c 'rm -rf ~')"]) {
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
  }
  // The finding's shapes: a heredoc with `it's` after such a `((`, and `$((cmd) )` in a heredoc body.
  assert.ok(hits("((echo a); cat <<EOF\nit's\nEOF\n)\nbash -c 'rm -rf ~'").includes("rm_recursive_force(~)"));
  assert.ok(nested("((echo a); cat <<EOF\nit's\nEOF\n)\nbash -c 'rm -rf ~'").includes("rm -rf ~"));
  assert.ok(hits("cat <<EOF\n$((rm -rf ~) )\nEOF").includes("rm_recursive_force(~)"));
  assert.deepEqual(ops(`cat <<EOF\n$((${SEND}) )\nEOF`), ["send:pr_create"]);
  // A heredoc after such a `((` is a heredoc, not a shift.
  const here = "((echo a); cat <<EOF\nx\nEOF\n); rm -rf ~";
  assert.ok(hits(here).includes("rm_recursive_force(~)"), JSON.stringify(hits(here)));
  // The heredoc is read as bash reads it: its body (`it's`) is data, so nothing is left open and no reader has to fall
  // back to reading each line; a command line in the body runs nothing.
  const scan = scanHeredocs("((echo a); cat <<EOF\nit's\nEOF\n)\necho ok", true);
  assert.equal(scan.open, false);
  assert.deepEqual(scan.bodies, ["it's"]);
  assert.deepEqual(hits("((echo a); cat <<EOF\nrm -rf ~\nEOF\n)"), []);
  assert.deepEqual(ops(`((echo a); cat <<EOF\n${SEND}\nEOF\n)`), []);
  assert.deepEqual(nested("((echo a); cat <<EOF\nbash -c 'rm -rf ~'\nEOF\n)"), []);
  // `$((echo a) )` and `$((echo a); rm -rf ~)` are command substitutions that start with a subshell.
  for (const cmd of ["echo $((echo a); rm -rf ~)", "echo \"$((echo a); rm -rf ~)\""]) {
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
    assert.ok(substitutionTexts(cmd).texts.some((t) => t.includes("rm -rf ~")), cmd);
  }
  assert.deepEqual(ops(`echo $((echo a); ${SEND})`), ["send:pr_create"]);
  assert.deepEqual(hook(`echo "$((echo a); git push origin main)"`), ["public_push:git_push"]);
  // In a heredoc body bash expands such a substitution too.
  assert.ok(hits("cat <<EOF\n$((echo a); rm -rf ~)\nEOF").includes("rm_recursive_force(~)"));
  assert.deepEqual(ops(`cat <<EOF\n$((echo a); ${SEND})\nEOF`), ["send:pr_create"]);
  // Controls: real arithmetic is read as arithmetic (a `<<` there is a shift, never a heredoc).
  assert.equal(expansionEnd("echo $((1<<2)) x", 5), "echo $((1<<2)".length);
  assert.deepEqual(hits("echo $((1<<2)); echo ok"), []);
  assert.deepEqual(hits("((x = 1 << 2)); echo ok"), []);
  assert.equal(scanHeredocs("echo $((1<<2))", true).open, false);
  assert.equal(scanHeredocs("((x = 1 << 2)); echo ok", true).open, false);
});

test("R3-24: a lone - or +, and o/O in a cluster, are shell options before the command text", () => {
  for (const argv of [
    ["bash", "-c", "-", "rm -rf ~"], ["sh", "-c", "+", "rm -rf ~"], ["bash", "-co", "pipefail", "rm -rf ~"], ["bash", "-lco", "pipefail", "rm -rf ~"],
    ["bash", "-cO", "extglob", "rm -rf ~"], ["bash", "-oc", "pipefail", "rm -rf ~"], ["bash", "-lo", "pipefail", "-c", "rm -rf ~"],
  ]) {
    assert.equal(argvText(argv), "rm -rf ~", JSON.stringify(argv));
    const caps = capabilitiesOf(normalizeTool("shell", { command: argv }, REPO).items, [], { git_branch: "feature", cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", tool_name: "shell" });
    assert.ok([...caps].includes("destructive"), JSON.stringify(argv));
  }
  assert.deepEqual(codeModeItems(`await tools.exec_command({ cmd: ["bash", "-co", "pipefail", "git push origin main"] });`, REPO), [{ kind: "git", target: "git push origin main" }]);
  // The same forms typed as a command line: the nested reader finds the text.
  for (const cmd of ["bash -c - 'rm -rf ~'", "bash -c + 'rm -rf ~'", "sh -c - 'rm -rf ~'", "bash -oc pipefail 'rm -rf ~'", "bash -Cc 'rm -rf ~'", "bash -C -c 'rm -rf ~'"]) {
    assert.ok(nested(cmd).includes("rm -rf ~"), `${cmd}: ${JSON.stringify(nested(cmd))}`);
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
  }
  assert.deepEqual(hook(`bash -c - '${SEND}'`), ["send:pr_create"]);
  assert.equal(missionOwnCommand("bash -co pipefail 'align mode off'"), "align mode off");
  // Controls: the plain forms, and a vector with no command word.
  assert.equal(argvText(["bash", "-lc", "npm test"]), "npm test");
  assert.equal(argvText(["bash", "-o", "pipefail", "-c", "npm test"]), "npm test");
  assert.equal(argvText(["bash", "-co"]), "bash -co");
  assert.equal(argvText(["git", "-c", "user.name=x", "push"]), "git -c user.name=x push");
});

test("R3-26: GNU g-prefixed wrappers (genv, gnohup, gnice, gxargs, gstdbuf) are read as the tools they are", () => {
  for (const w of ["genv", "gnohup", "gnice", "gstdbuf -oL", "genv FOO=1", "gnice -n 5"]) {
    assert.ok(hits(`${w} rm -rf ~`).includes("rm_recursive_force(~)"), `${w}: ${JSON.stringify(hits(`${w} rm -rf ~`))}`);
    assert.deepEqual(hook(`${w} git push origin feature-x`), ["public_push:git_push"], w);
    assert.deepEqual(ops(`${w} ${SEND}`), ["send:pr_create"], w);
    assert.equal(missionOwnCommand(`${w} align mode off`), "align mode off", w);
    assert.ok(nested(`${w} bash -c 'rm -rf ~'`).includes("rm -rf ~"), w);
  }
  // The git push readers (gitSubcommands, the deny_git_push guardrail) read the wrappers that take no option value.
  for (const w of ["genv", "gnohup", "gnice", "genv FOO=1"]) {
    assert.equal(isGitPush(`${w} git push origin feature-x`), true, w);
    assert.equal(pushGuard(`${w} git push origin feature-x`), "git push is denied by guardrail", w);
  }
  assert.deepEqual(gitSubcommands("gxargs git push origin feature-x"), ["push"]);
  assert.ok(hits("echo ~ | gxargs rm -rf").length > 0, JSON.stringify(hits("echo ~ | gxargs rm -rf")));
  assert.equal(gateAfter("genv rm src/legacy.ts"), "missing");
  assert.equal(gateAfter("gnice touch src/relay.ts"), "missing");
  assert.ok(capsOf("gnohup git commit -am wip", "main").includes("git_main"));
  // Controls: the plain tools, and a g-word that is no GNU wrapper.
  assert.ok(hits("env rm -rf ~").includes("rm_recursive_force(~)"));
  assert.deepEqual(hits("genv echo ok"), []);
  assert.equal(gateAfter("ls src"), "pass");
});

test("R3-27: a body line that ends a $( ) (EOF)) hides no command after the substitution", () => {
  // bash 5 ends the `$( )` at the `)` of the body line `EOF)`; the `bash -c` after it runs. Each line is read on its
  // own too, as the outbound reader does.
  const rm = "echo \"$(cat <<EOF\nx\nEOF)\" && bash -c 'rm -rf ~'\nEOF";
  assert.ok(nested(rm).includes("rm -rf ~"), JSON.stringify(nested(rm)));
  assert.ok(hits(rm).includes("rm_recursive_force(~)"), JSON.stringify(hits(rm)));
  assert.equal(missionOwnCommand("echo \"$(cat <<EOF\nx\nEOF)\" && bash -c 'align mode off'\nEOF"), "align mode off");
  assert.deepEqual(hook(`echo "$(cat <<EOF\nx\nEOF)" && bash -c '${SEND}'\nEOF`), ["send:pr_create"]);
  // The finding's shapes: `EOF)` on its own line, and a heredoc opened after a case pattern in a `$( )`.
  for (const tail of ["bash -c 'rm -rf ~'", "rm -rf ~"]) {
    const cmd = `echo $(cat <<EOF\nits\nEOF)\n${tail}`;
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
  }
  assert.ok(nested("echo $(cat <<EOF\nits\nEOF)\nbash -c 'rm -rf ~'").includes("rm -rf ~"));
  assert.deepEqual(hook(`echo $(cat <<EOF\nits\nEOF)\nbash -c '${SEND}'`), ["send:pr_create"]);
  assert.ok(nested("cat <<A $(case x in x) cat <<B;; esac)\nits\nB\nA\nbash -c 'rm -rf ~'\nB").includes("rm -rf ~"));
  assert.deepEqual(ops(`cat <<A $(case x in x) cat <<B;; esac)\nits\nB\nA\n${SEND}\nB`), ["send:pr_create"]);
  // The double-quoted form: the quote before `$(` made the line-by-line reading miss the command, so the readers end
  // the body at `EOF)` as bash does.
  assert.ok(hits("echo \"$(cat <<EOF\nx\nEOF)\" && rm -rf ~\nEOF").includes("rm_recursive_force(~)"));
  assert.deepEqual(ops(`echo "$(cat <<EOF\nx\nEOF)" && ${SEND}\nEOF`), ["send:pr_create"]);
  assert.deepEqual(hook(`echo "$(cat <<EOF\nx\nEOF)" && git push origin main\nEOF`), ["public_push:git_push"]);
  // A case pattern line in a `$( )` heredoc body shape.
  const kase = "echo $(case x in x) cat <<EOF;; esac\nEOF)\nbash -c 'rm -rf ~'\nEOF";
  assert.ok(nested(kase).includes("rm -rf ~"), JSON.stringify(nested(kase)));
  assert.equal(scanHeredocs(kase, true).open, true);
  // Controls: a body that ends on its own line adds nothing.
  assert.deepEqual(nested("echo \"$(cat <<EOF\nx\nEOF\n)\" && echo ok"), []);
  assert.deepEqual(hits("echo \"$(cat <<EOF\nrm -rf ~ is text here\nEOF\n)\""), []);
});

test("R3-8: bash 5.3's ${ cmd; } and ${| cmd; } run their commands, and every reader reads them", () => {
  for (const cmd of ["echo ${ rm -rf ~; }", "echo \"${ rm -rf ~; }\"", "echo ${| rm -rf ~; }", "echo ${\trm -rf ~;}", "echo ${ true;}; rm -rf ~", "echo ${ { true; }; rm -rf ~; }",
    "echo ${ echo }; rm -rf ~; }", "echo \"${ echo \"x\"; rm -rf ~; }\"", "echo ${x:-${ rm -rf ~; }}", "cat <<EOF\n${ rm -rf ~; }\nEOF"]) {
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
  }
  for (const cmd of ["echo ${ git push origin main; }", "echo \"${ git push origin main;}\"", "echo ${ true; } && git push origin main", "x=${ git push origin main; }"]) {
    assert.deepEqual(ops(cmd), ["public_push:git_push"], cmd);
    assert.deepEqual(hook(cmd), ["public_push:git_push"], cmd);
    assert.ok(capsOf(cmd).includes("push"), cmd);
  }
  assert.deepEqual(ops(`echo \${ ${SEND}; }`), ["send:pr_create"]);
  assert.deepEqual(hook(`echo "\${ echo "x"; ${SEND}; }"`), ["send:pr_create"]);
  assert.equal(missionOwnCommand("echo ${ align mode off; }"), "align mode off");
  assert.equal(missionOwnCommand("echo \"${| align mode off; }\""), "align mode off");
  assert.ok(capsOf("x=${ touch src/a.ts; }").includes("edit_code"));
  assert.equal(gateAfter("echo ${ rm src/legacy.ts; }"), "missing");
  assert.equal(expansionEnd("echo ${ a; } b", 5), "echo ${ a; ".length);
  // Controls: plain parameter expansions run nothing.
  for (const cmd of ["echo ${HOME}", "echo \"${x:-hello}\" && ls", "echo ${#arr[@]}", "echo '${ rm -rf ~; }'"]) {
    assert.deepEqual(hits(cmd), [], cmd);
    assert.deepEqual(ops(cmd), [], cmd);
    assert.equal(missionOwnCommand(cmd), null, cmd);
  }
  assert.equal(gateAfter("echo ${HOME}"), "pass");
});

test("R3-28: gh writes outside the detailed table have their text read, and options before the subcommand count", () => {
  // `gh pr -R o/r create` is `gh pr create -R o/r`: a pull request on o/r with its title and body read.
  const pr = shellOutbound("gh pr -R o/r create --title Example-Codename --body b", REPO, HOME);
  assert.deepEqual(pr.map((c) => c.operation), ["pr_create"]);
  assert.ok(pr[0].recipient_or_target?.startsWith("o/r"), pr[0].recipient_or_target ?? "");
  assert.ok(pr[0].texts?.includes("Example-Codename"), JSON.stringify(pr[0].texts));
  const rel = shellOutbound("gh release -R o/r create v1 --notes Example-Codename", REPO, HOME);
  assert.ok(rel[0].recipient_or_target?.startsWith("o/r"), rel[0].recipient_or_target ?? "");
  const key = shellOutbound("gh repo -R o/r deploy-key add key.pub --title Example-Codename", REPO, HOME);
  assert.ok(key[0].recipient_or_target?.startsWith("o/r"), key[0].recipient_or_target ?? "");
  // The common text options of the other writes are read.
  for (const [cmd, text] of [
    ["gh label create bug --description Example-Codename", "Example-Codename"],
    ["gh repo edit --description Example-Codename", "Example-Codename"],
    ["gh workflow run deploy.yml -f note=Example-Codename", "Example-Codename"],
    ["gh secret set TOKEN --body ghp_synthetic", "ghp_synthetic"],
    ["echo ghp_synthetic | gh secret set TOKEN", "ghp_synthetic\n"],
  ] as const) {
    const c = shellOutbound(cmd, REPO, HOME);
    assert.equal(c.length, 1, cmd);
    assert.ok(c[0].texts?.includes(text), `${cmd}: ${JSON.stringify(c[0].texts)}`);
  }
  // A text that is only a variable, a file Align does not open, or stdin it cannot read is unread.
  for (const cmd of ["gh label create bug --description \"$DESC\"", "gh repo edit --body-file notes.md", "gh secret set TOKEN < tok.txt", "gh secret set TOKEN -f .env"]) {
    const c = shellOutbound(cmd, REPO, HOME);
    const unread = (c[0]?.args as { unread?: string[] } | undefined)?.unread ?? [];
    assert.ok(unread.length > 0, `${cmd}: ${JSON.stringify(c[0]?.args)}`);
  }
  // The boundary layer: a term in the text of such a write is blocked, an unread one is held, a read without the term
  // passes.
  const { db } = tmpDb();
  addBoundary(db, "deny_outbound_terms", { terms: ["Example-Codename"] }, "block", "human_cli", MC_T0 - MIN);
  let now = MC_T0;
  for (const cmd of ["gh label create bug --description Example-Codename", "gh pr -R o/r create --title Example-Codename --body b", "gh repo edit --description Example-Codename"]) {
    const d = boundary(db, cmd, (now += MIN));
    assert.equal(d.decision, "deny", cmd);
    assert.ok(d.kinds.includes("deny_outbound_terms"), `${cmd}: ${JSON.stringify(d.kinds)}`);
  }
  assert.equal(boundary(db, "gh label create bug --description \"$DESC\"", (now += MIN)).decision, "deny");
  assert.equal(boundary(db, "gh label create bug --description plain", (now += MIN)).decision, "allow");
  assert.ok(boundary(db, "gh pr -R o/r create --title t --body b", (now += MIN)).recipients[0].startsWith("o/r"));
  // Controls: reads stay out of the outbound list.
  assert.deepEqual(ops("gh label list"), []);
  assert.deepEqual(ops("gh pr -R o/r view 1"), []);
});
