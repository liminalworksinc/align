// Shell syntax the gate readers must read the way the shell does (final review round 1, findings R1-1 to R1-6, R1-10
// to R1-12 and R1-14; round 2, R2-1 to R2-4, R2-8 to R2-12 and R2-14): reserved words before a command (`if`, `then`, `do`, `{`, `!`, `function f`, `coproc`), a
// background `&`, quotes inside a program word (`c''p`, `$'git'`), an escaped program (`\sed`), command substitutions,
// `#` comments (a quote in one used to hide the next lines), line continuations, ANSI-C quotes, `builtin cd`, GIT_DIR
// exported on its own, `trap`, GNU rm long-option prefixes, and heredoc delimiters Align cannot read. Each table goes
// through the reader a hook uses: the mode capabilities, escapeCommand, the Proof Gate (evaluateGate), shellOutbound and
// classifyOutbound, destructiveShell, ownCommand and the On a Call check. Pure string tables and a temp ledger: nothing
// here runs a command or touches a real file. Every repository, folder, home, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { scanHeredocs, shellWriteTargets, substitutionTexts } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { capabilitiesOf, escapeCommand, type Capability, type EscapeContext } from "../../src/supervision/engine/mode-rules.ts";
import { isNetworkHeavyCommand } from "../../src/supervision/engine/network-heavy.ts";
import { argvText, codeModeItems, normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound, type ToolCallView } from "../../src/supervision/engine/outbound.ts";
import { nestedCommands, nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { ownCommand } from "../../src/supervision/v3/gate.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const OTHER = "/synthetic/home/other-repo";
/** Built at run time, so no line of this file spells out the command it names. */
const RESET_HARD = ["git", "reset", "--" + "hard"].join(" ");

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

/** The capabilities of one Bash call on the protected branch, and where Align placed its writes (`?` for nowhere). */
function capsOf(command: string, branch = "main"): { caps: Capability[]; log: string[] } {
  const log: string[] = [];
  const caps = capabilitiesOf(normalizeTool("Bash", { command }, REPO).items, [], {
    git_branch: branch, cwd: REPO, repo_root: REPO, home: HOME, platform: "linux",
    onWrite: (folder, cap) => log.push(`${folder}:${cap}`),
    onUnplaced: (cap) => log.push(`?:${cap}`),
  });
  return { caps: [...caps].sort(), log: [...new Set(log)].sort() };
}

const ESCAPE: EscapeContext = { mode: "design_only", cwd: REPO, repo_root: REPO, common_dir: `${REPO}/.git`, worktree_roots: [], origin_url: null, platform: "linux" };

/** A Bash call as the hook sees it. */
function view(command: string): ToolCallView {
  const tool_input = { command };
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input, cwd: REPO, items: normalizeTool("Bash", tool_input, REPO).items };
}

// The Proof Gate: a code edit at MC_T0, a passing run of the check at +5 min, and the shell command under test at +7 min,
// each command in a workstream of its own in one temp ledger.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-${++gateN}@main`;
  const row = { session_id: "ses_syntax_a", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_syntax_a", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

test("R1-1: the mode reader sees a commit or an edit behind reserved words, a background &, quotes or a backslash in the program word, and substitutions", () => {
  for (const cmd of [
    "if true; then git commit -am wip; fi",
    "if false; then :; elif true; then git commit -am wip; fi",
    "if false; then :; else git commit -am wip; fi",
    "while true; do git commit -am wip; break; done",
    "until git commit -am wip; do sleep 1; done",
    "for i in 1; do git commit -am wip; done",
    "{ git commit -am wip; }",
    "! git commit -am wip",
    "function save { git commit -am wip; }; save",
    "coproc git commit -am wip",
    "sleep 1 & git commit -am wip",
    "true&git commit -am wip",
    "g''it commit -am wip",
    "\"git\" commit -am wip",
    "$'git' commit -am wip",
    "\\git commit -am wip",
    "builtin command git commit -am wip",
    "echo \"$(git commit -am wip)\"",
    "echo `git commit -am wip`",
    "x=$(echo $(git commit -am wip))",
  ]) {
    assert.ok(capsOf(cmd).caps.includes("git_main"), cmd);
  }
  for (const cmd of [
    "if true; then cp notes.txt src/relay.ts; fi",
    "for f in a; do touch src/new.ts; done",
    "true & touch src/new.ts",
    "c''p notes.txt src/relay.ts",
    "\\sed -i '' s/a/b/ src/relay.ts",
    "{ \\sed -i s/a/b/ src/relay.ts; }",
    "if true; then tee src/relay.ts < notes.txt; fi",
    "echo \"$(touch src/new.ts)\"",
    "echo `rm src/legacy.ts`",
  ]) {
    assert.ok(capsOf(cmd, "feature").caps.includes("edit_code"), cmd);
  }
  // Reads stay reads.
  for (const cmd of ["if true; then ls src; fi", "true & cat src/relay.ts", "echo \"$(git status)\"", "{ g''it log; }"]) {
    const { caps } = capsOf(cmd, "feature");
    assert.ok(!caps.includes("edit_code") && !caps.includes("git_local"), `${cmd}: ${caps.join(",")}`);
  }
});

test("R1-1: escapeCommand sees a worktree add or clone behind reserved words, a background &, quotes in the program word and substitutions", () => {
  for (const cmd of [
    "if true; then git worktree add ../escape; fi",
    "true & git worktree add ../escape",
    "g''it worktree add ../escape",
    "$'git' worktree add ../escape",
    "echo \"$(git worktree add ../escape)\"",
    "echo `git worktree add ../escape`",
    "function go { git worktree add ../escape; }; go",
  ]) {
    assert.ok(escapeCommand(cmd, ESCAPE), cmd);
  }
  assert.equal(escapeCommand("if true; then git status; fi", ESCAPE), null);
});

test("R1-1: the Proof Gate counts a tree write behind reserved words, a background &, quotes or a backslash in the program word, and substitutions", () => {
  for (const cmd of [
    "if true; then rm src/legacy.ts; fi",
    "{ rm src/legacy.ts; }",
    "! rm src/legacy.ts",
    "true & rm src/legacy.ts",
    "r''m src/legacy.ts",
    "\\rm src/legacy.ts",
    "$'rm' src/legacy.ts",
    "echo \"$(rm src/legacy.ts)\"",
    "echo `rm src/legacy.ts`",
  ]) {
    assert.equal(gateAfter(cmd), "missing", cmd);
  }
  for (const cmd of ["if true; then ls src; fi", "true & cat src/relay.ts", "echo \"$(date)\""]) assert.equal(gateAfter(cmd), "pass", cmd);
});

test("R1-2: shellOutbound finds a send or push after if, elif, while, until, coproc and inside function NAME { }", () => {
  for (const cmd of [
    "if gh pr create --title t --body b; then echo ok; fi",
    "if false; then :; elif gh pr create --title t --body b; then :; fi",
    "while ! gh pr create --title t --body b; do sleep 5; done",
    "until gh pr create --title t --body b; do sleep 5; done",
    "coproc gh pr create --title t --body b",
    "function ship { gh pr create --title t --body b; }; ship",
    "function ship() { gh pr create --title t --body b; }",
  ]) {
    assert.deepEqual(shellOutbound(cmd, REPO).map((c) => c.operation), ["pr_create"], cmd);
  }
  for (const cmd of ["until git push origin feature-x; do sleep 5; done", "coproc git push origin feature-x", "function ship { git push origin feature-x; }"]) {
    assert.deepEqual(shellOutbound(cmd, REPO).map((c) => c.operation), ["git_push"], cmd);
  }
});

test("R1-3: a # comment ends at the line's end, so a quote in it hides nothing after it", () => {
  for (const [cmd, ...want] of [
    ["# it's a cleanup step\nrm -rf ~", "rm_recursive_force(~)"],
    ["echo start # don't stop\nrm -rf ~", "rm_recursive_force(~)"],
    ["ls # \"quoted\nrm -rf ~", "rm_recursive_force(~)"],
    ["true;# it's\nrm -rf ~", "rm_recursive_force(~)"],
    ["echo `echo a # it's` ; rm -rf ~", "rm_recursive_force(~)"],
    [`# it's old\n${RESET_HARD} HEAD~3`, "git_reset_hard(HEAD~3)"],
    // Fail-closed before: the comment's words were read as rm targets.
    ["rm -rf node_modules # clean install"],
    ["rm -rf dist # it's rebuilt"],
    // A # inside a word, quotes or an expansion starts no comment.
    ["echo a#b; rm -rf ~", "rm_recursive_force(~)"],
    ["echo '#'; rm -rf ~", "rm_recursive_force(~)"],
    ["echo ${#x}; rm -rf ~", "rm_recursive_force(~)"],
  ] as const) {
    assert.deepEqual(hits(cmd), [...want], cmd);
  }
  assert.ok(capsOf("# it's a checkpoint\ngit commit -am wip").caps.includes("git_main"));
  assert.ok(capsOf("# don't keep\nrm src/legacy.ts", "feature").caps.includes("edit_code"));
  assert.ok(escapeCommand("# it's fine\ngit worktree add ../escape", ESCAPE));
  assert.equal(gateAfter("# it's old\nrm src/legacy.ts"), "missing");
  assert.equal(gateAfter("ls src # it's only a read"), "pass");
  assert.equal(ownCommand("# don't\nalign mode off"), "align mode off");
  assert.equal(ownCommand("ls # it's\nalign fleet resume-all"), "align fleet resume-all");
  assert.equal(ownCommand("echo $(true)#x; align mode off"), "align mode off", "a # glued to a substitution starts no comment");
  assert.equal(isNetworkHeavyCommand("# it's big\nnpm install"), true);
});

test("R1-4: a backslash-newline joins the lines and an ANSI-C quote holds its escaped quote", () => {
  for (const [cmd, ...want] of [
    ["r\\\nm -rf ~", "rm_recursive_force(~)"],
    ["rm -r\\\nf ~", "rm_recursive_force(~)"],
    ["rm \\\n  -rf \\\n  ~", "rm_recursive_force(~)"],
    ["echo $'\\''; rm -rf ~", "rm_recursive_force(~)"],
    ["echo $'it\\'s'; rm -rf ~", "rm_recursive_force(~)"],
    ["rm -rf \\\n  node_modules \\\n  dist"],
  ] as const) {
    assert.deepEqual(hits(cmd), [...want], cmd);
  }
  assert.ok(capsOf("git \\\n  commit -am wip").caps.includes("git_main"));
  assert.ok(capsOf("gi\\\nt commit -am wip").caps.includes("git_main"));
  assert.ok(capsOf("echo $'\\''; git commit -am wip").caps.includes("git_main"));
  assert.equal(gateAfter("r\\\nm src/legacy.ts"), "missing");
  assert.equal(gateAfter("echo $'\\''; rm src/legacy.ts"), "missing");
  assert.equal(ownCommand("echo $'\\''; align mode off"), "align mode off");
});

test("R1-5: a heredoc delimiter with a substitution or expansion in it is unsure, so the lines after it are read as commands", () => {
  for (const cmd of [
    "cat <<$(x y)\n$(x y)\nrm -rf ~\n$",
    "cat <<$((1+2))\n$((1+2))\nrm -rf ~\n$",
    "cat <<${a;b}\n${a;b}\nrm -rf ~\n${a",
    "cat <<`x y`\n`x y`\nrm -rf ~\n`x",
  ]) {
    assert.equal(scanHeredocs(cmd, true).open, true, cmd);
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  assert.ok(capsOf("cat <<$(x y)\n$(x y)\ngit commit -am wip\n$").caps.includes("git_main"));
});

test("R1-6: rm inside a function NAME { } body is destructive", () => {
  for (const cmd of ["function f { rm -rf ~; }; f", "function f\n{\n  rm -rf ~\n}", "function f() { rm -rf ~; }", "function f { rm -rf ~; } && f"]) {
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  assert.deepEqual(hits(`function f { ${RESET_HARD} HEAD~3; }`), ["git_reset_hard(HEAD~3)"]);
});

test("R1-10: builtin cd moves the folder, and GIT_DIR exported on its own makes the write unplaced", () => {
  assert.ok(capsOf(`builtin cd ${OTHER} && git commit -am x`, "feature").log.includes(`${OTHER}:git_main`));
  assert.ok(capsOf(`builtin cd ${OTHER} && touch src/new.ts`, "feature").log.includes(`${OTHER}/src:edit_code`));
  // GIT_DIR naming a folder that is no repository (OTHER does not exist): the commit and the index write are unplaced;
  // with no work tree named, file changes land in the folder git runs in (R3-34).
  for (const cmd of [
    `declare -x GIT_DIR=${OTHER}/.git; git commit -am x`,
    `typeset -x GIT_DIR=${OTHER}/.git; git commit -am x`,
    `GIT_DIR=${OTHER}/.git; export GIT_DIR; git commit -am x`,
    `set -a; GIT_DIR=${OTHER}/.git; git commit -am x`,
    `readonly GIT_DIR=${OTHER}/.git; git commit -am x`,
  ]) {
    assert.deepEqual(capsOf(cmd, "feature").log, [`${REPO}:git_local`, "?:git_local", "?:git_main"], cmd);
  }
  // GIT_WORK_TREE alone: the commit is in the repository found from the folder git runs in, on a branch Align does not
  // take as known, and the work tree is placed where it is named (R3-34).
  assert.deepEqual(capsOf(`export GIT_WORK_TREE=${OTHER}; git commit -am x`, "feature").log, [`${OTHER}:git_local`, `${REPO}:git_local`, `${REPO}:git_main`]);
  assert.deepEqual(capsOf(`declare -x GIT_DIR=${OTHER}/.git; git push origin feature-x`, "feature").log, ["?:push"]);
  // The outbound reader follows builtin cd the same way: the push binds the folder it runs in.
  const [push] = shellOutbound(`builtin cd ${OTHER} && git push origin feature-x`, REPO);
  assert.equal((push.args as { cwd?: string }).cwd, OTHER);
  assert.equal(push.recipient_or_target, `origin feature-x in ${OTHER}`);
});

test("R1-11: a case inside $( ) is followed, so a command bash runs after the bodies is read", () => {
  // bash 5 reads B's body (moved out of the substitution) before A's: `rm` runs. A case pattern's `)` used to close the
  // substitution early, so Align read A first and took `rm` for B's body. The pattern's `)` closes nothing now.
  const cmd = "cat <<A $(case x in x) cat <<B;; esac)\nB\nA\nrm -rf ~\nB";
  // zsh, sh and bash 3.2 give B (opened in a substitution that closed on its line) no lines, so the shells read the
  // text differently: the readers that fail closed see it as open and read each line (R3-19).
  const scan = scanHeredocs(cmd, true);
  assert.equal(scan.open, true);
  assert.ok(scan.text.includes("\nrm -rf ~\n"), scan.text);
  assert.deepEqual(scanHeredocs(cmd, false), { text: "cat <<HEREDOC $(case x in x) cat <<HEREDOC;; esac)\nrm -rf ~\nB", bodies: ["", ""], open: false, expands: [true, true], unread: false, unsure: true });
  assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"]);
  assert.ok(capsOf("cat <<A $(case x in x) cat <<B;; esac)\nB\nA\ngit commit -am wip\nB").caps.includes("git_main"));
});

test("R1-12: the action of trap is read as shell text", () => {
  assert.deepEqual(nestedCommands("trap 'rm -rf ~' EXIT"), ["rm -rf ~"]);
  assert.deepEqual(nestedCommands("trap -- 'rm -rf ~' EXIT INT"), ["rm -rf ~"]);
  for (const cmd of ["trap -p EXIT", "trap -l", "trap - EXIT", "trap '' INT"]) assert.deepEqual(nestedCommands(cmd), [], cmd);
  assert.deepEqual(hits("trap 'rm -rf ~' EXIT"), ["rm_recursive_force(~)"]);
  assert.ok(capsOf("trap 'git commit -am x' EXIT").caps.includes("git_main"));
  assert.deepEqual(classifyOutbound(view("trap 'gh pr create --title t --body b' EXIT")).map((c) => c.operation), ["pr_create"]);
});

test("R1-14: GNU rm long-option prefixes count as the full option", () => {
  for (const [cmd, ...want] of [
    ["rm --rec ~", "rm_recursive_force(~)"],
    ["rm --recu --forc ~/work", "rm_recursive_force(~/work)"],
    ["rm --r -f /", "rm_recursive_force(/)"],
    ["rm --recursive --force ~", "rm_recursive_force(~)"],
    ["rm --rec --inter=never ~", "rm_recursive_force(~)"],
    ["find . -name src -exec rm --rec {} +", "rm_recursive_force(./**/src)"],
    ["find . -name src -exec rm --recu --forc {} \\;", "rm_recursive_force(./**/src)"],
    // Prefixes of other options stay what they are.
    ["rm --rec -i ~"],
    ["rm --verb notes.txt"],
  ] as const) {
    assert.deepEqual(hits(cmd), [...want], cmd);
  }
});

// ---- Round 2 final review, batch 1 ---------------------------------------------------------------------------------

/** The operations the outbound ledger reads in a Bash call (shellOutbound, the hook's reader). */
const sends = (cmd: string): string[] => shellOutbound(cmd, REPO).map((c) => c.operation);
/** True when the unwrap reader finds `rm -rf ~` among the nested texts (what bash -c runs). */
const nestedRm = (cmd: string): boolean => nestedCommandsInfo(cmd).texts.some((t) => t.trim() === "rm -rf ~");
const GH = "gh pr create --title t --body b";

test("R2-1: a case inside $( ) is followed (patterns, the word case as an argument), so a later quote opens nothing", () => {
  // The word `case` as grep's argument used to make every heredoc after it unsure, and the apostrophe in a quoted
  // body then opened a quote that hid the commands after the body.
  const grep = "n=$(grep -c case src/relay.ts)\ncat <<'EOF' > notes.md\nIt's counted\nEOF\n";
  assert.equal(scanHeredocs(`${grep}npm test`, true).open, false);
  assert.ok(capsOf(`${grep}git commit -am wip`).caps.includes("git_main"));
  assert.deepEqual(hits(`${grep}rm -rf ~`), ["rm_recursive_force(~)"]);
  assert.equal(gateAfter(`${grep}rm src/legacy.ts`), "missing");
  // A case with a `(pattern)` and one with a bare `pattern)` both close at their own `)`.
  for (const sub of ["$(case \"$X\" in (a) echo one;; esac)", "$(case a in a) echo two;; esac)", "$(case a in a|b) echo it;& c) :;;& esac)"]) {
    const cmd = `mode=${sub}\ncat <<'EOF' > notes.md\nIt's fine\nEOF\nrm -rf ~`;
    assert.equal(scanHeredocs(cmd, true).open, false, cmd);
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  // A heredoc inside a case arm is read where bash reads it: its body is data, the line after it runs.
  const arm = "x=$(case y in y) cat <<EOF\nrm -rf ~\nEOF\n;; esac)\ngit commit -am wip";
  assert.equal(scanHeredocs(arm, true).open, false);
  assert.ok(capsOf(arm).caps.includes("git_main"));
  assert.deepEqual(hits(arm), []);
});

test("R2-8: arithmetic << is a shift, not a heredoc: the lines after it are read", () => {
  // `$[...]` is bash's old arithmetic form (R3-16).
  for (const lead of ["echo $((1<<2))", "n=$((1<<4))", "echo \"$((1<<2))\"", "for ((i=0;i<1<<1;i++)); do :; done", "echo ${x:-a<<b}", "echo ${a[1<<2]}", "echo $[1<<2]", "echo \"$[1<<2]\""]) {
    assert.ok(nestedRm(`${lead}\nbash -c 'rm -rf ~'`), lead);
    assert.deepEqual(hits(`${lead}\nbash -c 'rm -rf ~'`), ["rm_recursive_force(~)"], lead);
    assert.deepEqual(sends(`${lead}\n${GH}`), ["pr_create"], lead);
    assert.deepEqual(classifyOutbound(view(`${lead}\n${GH}`)).map((c) => c.operation), ["pr_create"], lead);
  }
  // `((` and `$((` that bash reads as nested subshells still have their commands read (fail closed).
  assert.ok(nestedRm("((bash -c 'rm -rf ~'); echo x)"));
  assert.ok(nestedRm("echo $((bash -c 'rm -rf ~') )"));
  // A real heredoc after the arithmetic is still a heredoc: its body is data.
  assert.deepEqual(sends(`echo $((1<<2)); cat <<EOF\n${GH}\nEOF`), []);
});

test("R2-9: a $'...' or $\"...\" heredoc delimiter is read, so the commands after the body are read", () => {
  for (const delim of ["$'EOF'", "$\"EOF\""]) {
    assert.deepEqual(sends(`cat <<${delim}\nbody\nEOF\n${GH}`), ["pr_create"], delim);
    assert.ok(nestedRm(`cat <<${delim}\nbody\nEOF\nbash -c 'rm -rf ~'`), delim);
    assert.deepEqual(hits(`cat <<${delim}\nbody\nEOF\nrm -rf ~`), ["rm_recursive_force(~)"], delim);
    assert.ok(capsOf(`cat <<${delim}\nbody\nEOF\ngit commit -am wip`).caps.includes("git_main"), delim);
    // The body itself stays data.
    assert.deepEqual(sends(`cat <<${delim}\n${GH}\nEOF`), [], delim);
  }
});

test("R2-10: a substitution in the body of an unquoted heredoc runs, and a quote in the body is an ordinary character", () => {
  for (const pre of ["", "don't\n", "'"]) {
    const rm = `cat <<EOF\n${pre}$(rm -rf ~)\nEOF`;
    assert.deepEqual(hits(rm), ["rm_recursive_force(~)"], rm);
    assert.ok(capsOf(rm, "feature").caps.includes("destructive"), rm);
    assert.deepEqual(sends(`cat <<EOF\n${pre}$(${GH})\nEOF`), ["pr_create"], pre);
    assert.ok(nestedRm(`cat <<EOF\n${pre}$(bash -c 'rm -rf ~')\nEOF`), pre);
    assert.ok(capsOf(`cat <<EOF\n${pre}\`git commit -am x\`\nEOF`).caps.includes("git_main"), pre);
  }
  // A quoted delimiter expands nothing: the body is data for the outbound and unwrap readers. (The destructive reader
  // also reads substitutions in the text as written, bodies included: broader than bash, so it fails closed.)
  for (const delim of ["'EOF'", "\\EOF", "\"EOF\""]) {
    assert.deepEqual(sends(`cat <<${delim}\n$(${GH})\nEOF`), [], delim);
    assert.ok(!nestedRm(`cat <<${delim}\n$(bash -c 'rm -rf ~')\nEOF`), delim);
  }
  // An escaped $ in an expanding body is literal.
  assert.deepEqual(hits("cat <<EOF\n\\$(rm -rf ~)\nEOF"), []);
  // An expanding body past the bodies Align keeps (16) is not read: when it holds a substitution, the readers that
  // keep bodies fail closed. Plain bodies past the cap, and quoted ones, change nothing.
  const many = (last: string) => `${"cat <<A\nx\nA\n".repeat(16)}${last}`;
  assert.deepEqual(hits(many("cat <<A\n$(touch notes.txt)\nA")), ["rm_recursive_force(null)"]);
  assert.equal(substitutionTexts(many("cat <<A\n$(touch notes.txt)\nA")).truncated, true);
  assert.equal(scanHeredocs(many("cat <<A\n$(touch notes.txt)\nA")).unread, true);
  for (const last of ["cat <<A\nplain\nA", "cat <<'A'\n$(touch notes.txt)\nA"]) {
    assert.deepEqual(hits(many(last)), [], last);
    assert.equal(substitutionTexts(many(last)).truncated, false, last);
  }
});

test("R2-11: a substitution or ${...} inside double quotes keeps its own quotes, so the command after it is read", () => {
  // `${...}` ends at its first `}`: `{` inside one is an ordinary character (R3-6).
  for (const word of ["\"$(echo \"it's\")\"", "\"${x:-\"it's\"}\"", "\"`echo \"it's\"`\"", "\"${x:-{}\"", "${x:-{}"]) {
    for (const op of ["; ", " & ", " && "]) {
      assert.deepEqual(hits(`echo ${word}${op}rm -rf ~`), ["rm_recursive_force(~)"], `${word}${op}`);
      assert.ok(capsOf(`echo ${word}${op}git commit -am x`).caps.includes("git_main"), `${word}${op}`);
      assert.deepEqual(sends(`echo ${word}${op}${GH}`), ["pr_create"], `${word}${op}`);
      assert.deepEqual(sends(`echo ${word}${op}git push origin feature-x`), ["git_push"], `${word}${op}`);
      assert.ok(nestedRm(`echo ${word}${op}bash -c 'rm -rf ~'`), `${word}${op}`);
    }
  }
  // A substitution inside ${...} runs too.
  assert.deepEqual(sends(`echo "\${x:-$(${GH})}"`), ["pr_create"]);
  assert.deepEqual(sends(`echo \${x:-$(${GH})}`), ["pr_create"]);
  assert.ok(nestedRm("echo \"${x:-$(bash -c 'rm -rf ~')}\""));
  assert.deepEqual(hits("echo \"${x:-$(rm -rf ~)}\""), ["rm_recursive_force(~)"]);
  // A substitution that is an argument, after a ${...} with quotes inside it, is still read by the mode reader.
  assert.ok(capsOf("echo \"${x:-\"it's\"}\" $(git commit -am x)").caps.includes("git_main"));
  for (const sub of ["$(git commit -am x)", "`git commit -am x`"]) assert.deepEqual(substitutionTexts(`echo "\${x:-"it's"}" ${sub}`).texts, ["git commit -am x"], sub);
  assert.deepEqual(hits("echo \"${x:-\"it's\"}\" $(rm -rf ~)"), ["rm_recursive_force(~)"]);
});

test("R2-2: a redirection before the program does not hide it", () => {
  for (const lead of ["2>/dev/null", ">/dev/null", "2> /dev/null", "&>/dev/null", "<notes.txt"]) {
    assert.ok(capsOf(`${lead} git commit -am wip`).caps.includes("git_main"), lead);
    assert.ok(capsOf(`${lead} cp a.ts src/b.ts`, "feature").caps.includes("edit_code"), lead);
    assert.match(escapeCommand(`${lead} git worktree add ../esc`, ESCAPE) ?? "", /new git worktree is not allowed/, lead);
    assert.equal(gateAfter(`${lead} rm src/legacy.ts`), "missing", lead);
  }
});

test("R2-3: a # after a carriage return is part of a word, not a comment", () => {
  for (const pre of ["true\r# ; ", "echo a\r#x; "]) {
    assert.deepEqual(hits(`${pre}rm -rf ~`), ["rm_recursive_force(~)"], JSON.stringify(pre));
    assert.ok(capsOf(`${pre}git commit -am msg`).caps.includes("git_main"), JSON.stringify(pre));
    assert.deepEqual(sends(`${pre}git push origin feature-x`), ["git_push"], JSON.stringify(pre));
    assert.ok(nestedRm(`${pre}bash -c 'rm -rf ~'`), JSON.stringify(pre));
    assert.equal(ownCommand(`${pre}align mode off`), "align mode off", JSON.stringify(pre));
  }
  // A # after a space or a tab is still a comment.
  for (const pre of ["true # ; ", "true\t# ; "]) assert.deepEqual(hits(`${pre}rm -rf ~`), [], JSON.stringify(pre));
});

test("R2-4: options after a shell's -c, and --, are not the command", () => {
  const H = ["--", "hard"].join("");
  for (const argv of [["bash", "-c", "--", "rm -rf ~"], ["bash", "-c", "-e", "rm -rf ~"], ["sh", "-c", "+e", "rm -rf ~"], ["bash", "-c", "-o", "pipefail", "rm -rf ~"], ["bash", "-lc", "-x", "--", "rm -rf ~"]]) {
    assert.equal(argvText(argv), "rm -rf ~", JSON.stringify(argv));
    assert.ok([...capabilitiesOf(normalizeTool("shell", { command: argv }, REPO).items, [], { git_branch: "feature", cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", tool_name: "shell" })].includes("destructive"), JSON.stringify(argv));
  }
  assert.equal(argvText(["bash", "-c", "-e", `git reset ${H}`]), `git reset ${H}`);
  assert.deepEqual(codeModeItems(`await tools.exec_command({ cmd: ["bash", "-c", "--", "git push origin main"] });`, REPO), [{ kind: "git", target: "git push origin main" }]);
  // A vector with no command word is read as its own words.
  assert.equal(argvText(["bash", "-c", "-e"]), "bash -c -e");
  assert.equal(argvText(["bash", "-c"]), "bash -c");
});

test("R2-12: the mode reader counts a write on any file descriptor and a >& into a file", () => {
  for (const cmd of [
    "printf 'export const x = 1;' 2>src/a.ts 1>&2",
    "printf 'x' >&src/a.ts",
    "echo x 1>&src/a.ts",
    "echo x >& src/a.ts",
    ": 2>src/a.ts",
    "echo x 2>>src/a.ts 1>&2",
    "exec 3>src/a.ts; echo evil >&3",
  ]) {
    const { caps } = capsOf(cmd, "feature");
    assert.ok(caps.includes("edit_code"), `${cmd}: ${caps.join(",")}`);
  }
  // Descriptor copies, closes and /dev/null stay free.
  for (const cmd of ["echo x 2>&1", "echo x 2>/dev/null", "echo x >&2", "echo x 2>&-", "npm test 2>&1 | tee /tmp/out.log"]) {
    assert.deepEqual(capsOf(cmd, "feature").caps, ["run_local"], cmd);
  }  // The file_edit items a Bash call records (what the Proof Gate counts) name a `>&` file and another descriptor's file
  // too; stderr capture into a log stays out of them, as before.
  for (const [cmd, want] of [["printf x >&src/a.ts", ["src/a.ts"]], ["echo x 1>&src/a.ts", ["src/a.ts"]], ["echo x >& src/a.ts", ["src/a.ts"]], ["exec 3>src/a.ts; echo evil >&3", ["src/a.ts"]], ["cmd 2> err.log", []], ["cmd 2>&1 >&2 2>&-", []],
    // R3-49: a `2>` into a code file (bash truncates it) or one stdout then follows (`2>f 1>&2`) writes the file; stderr
    // into a log, or into a name with no extension and nothing after it, stays out.
    ["printf 'export const x = 1;' 2>src/a.ts 1>&2", ["src/a.ts"]], ["printf x 2>src/a.ts", ["src/a.ts"]], ["printf x 2> \"src/a.ts\"", ["src/a.ts"]],
    ["echo x 2>>src/a.ts >&2", ["src/a.ts"]], ["echo x 2>errors 1>& 2", ["errors"]], ["npm test 2>errors", []], ["npm test 2> build/err.txt", []],
    ["npm test 1>&2 2>errors", []]] as const) {
    assert.deepEqual(shellWriteTargets(cmd), [...want], cmd);
  }
  const items = normalizeTool("Bash", { command: "printf x >&src/a.ts" }, REPO).items;
  assert.deepEqual(items.filter((it) => it.kind === "file_edit").map((it) => it.target), [`${REPO}/src/a.ts`]);
  // The file_edit row the Proof Gate counts, for the shape R2-12 named.
  const stderrItems = normalizeTool("Bash", { command: "printf 'export const x = 1;' 2>src/a.ts 1>&2" }, REPO).items;
  assert.deepEqual(stderrItems.filter((it) => it.kind === "file_edit").map((it) => it.target), [`${REPO}/src/a.ts`]);
});

test("R2-14: GNU g-prefixed coreutils (Homebrew) are read as the tools they are", () => {
  for (const cmd of ["grm src/a.ts", "gcp a.ts src/b.ts", "gmv a.ts src/b.ts", "gtouch src/a.ts", "gshred src/a.ts", "gtruncate -s0 src/a.ts", "/opt/homebrew/bin/gcp a.ts src/b.ts"]) {
    assert.ok(capsOf(cmd, "feature").caps.includes("edit_code"), cmd);
  }
  assert.deepEqual(hits("grm -rf ~"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("/opt/homebrew/bin/grm -rf ~"), ["rm_recursive_force(~)"]);
  assert.ok(capsOf("grm -rf ~", "feature").caps.includes("destructive"));
  assert.equal(gateAfter("grm src/legacy.ts"), "missing");
  assert.equal(gateAfter("gcp notes.txt src/relay.ts"), "missing");
  // A g-word that is not a GNU tool stays itself.
  assert.deepEqual(capsOf("grep -r x src", "feature").caps, ["run_local"]);
});
