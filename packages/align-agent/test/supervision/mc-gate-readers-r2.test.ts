// Gate readers, final review round 2 (findings R2-7, R2-16, R2-17, R2-24, R2-26, R2-27, R2-29, R2-31, R2-32 and
// R2-33): heredoc terminators joined by a backslash-newline, delimiters that hold a form feed, a vertical tab or a
// carriage return, a program named by a brace list, a quote in a heredoc body before an own command, gh and git writes
// outside the fixed tables, writers that name their file through an option or edit in place, a quote in a body Align
// could not place, shell syntax before an own command or a network-heavy one, an exported GIT_DIR, and GNU rm long-option
// prefixes for the lease check. Each table goes through the reader a hook uses: the mode capabilities, the Proof Gate
// (evaluateGate), shellOutbound and classifyOutbound, nestedCommandsInfo, destructiveShell, ownCommand,
// missionOwnCommand, lockTamperReason, writtenPaths and the On a Call check. Pure string tables and a temp ledger:
// nothing here runs a command or touches a real file. Every repository, folder, home, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { scanHeredocs, shellWriteTargets, substitutionTexts } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { lockTamperReason, missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { capabilitiesOf, writtenPaths, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { isNetworkHeavyCommand } from "../../src/supervision/engine/network-heavy.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import { nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { optionWrites } from "../../src/supervision/engine/tree-writers.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { ownCommand } from "../../src/supervision/v3/gate.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const OTHER = "/synthetic/home/other-repo";
const SEND = "gh pr create --title t --body b";

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

const CAP_CTX = { cwd: REPO, repo_root: REPO, home: HOME, platform: "linux" as const };
/** The capabilities of one Bash call on a feature branch. */
const capsOf = (command: string, branch = "feature"): Capability[] =>
  [...capabilitiesOf(normalizeTool("Bash", { command }, REPO).items, [], { ...CAP_CTX, git_branch: branch })].sort();

/** The outbound calls of one Bash call as the hook reads it (nested texts included). */
function hookOutbound(command: string): OutboundCall[] {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return classifyOutbound({ harness: "claude", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items });
}
const ops = (command: string): string[] => shellOutbound(command, REPO, HOME).map((c) => `${c.class}:${c.operation}`);
const nested = (command: string): string[] => nestedCommandsInfo(command).texts.map((t) => t.trim());

// The Proof Gate: a code edit at MC_T0, a passing run of the check at +5 min, and the shell command under test at +7 min,
// each command in a workstream of its own in one temp ledger.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-r2b-${++gateN}@main`;
  const row = { session_id: "ses_readers_r2", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r2", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

test("R2-7: an unquoted heredoc terminator split by a backslash-newline ends the body, so the commands after it are read", () => {
  // bash removes a backslash-newline from a body line before it compares the line with the delimiter: `EO\` + `F` is EOF.
  const after = (tail: string) => `cat <<EOF\nhello\nEO\\\nF\n${tail}\nEOF`;
  assert.deepEqual(hits(after("rm -rf ~")), ["rm_recursive_force(~)"]);
  assert.ok(capsOf(after("echo x > src/a.ts")).includes("edit_code"));
  assert.ok(capsOf(after("git commit -am wip"), "main").includes("git_main"));
  assert.deepEqual(ops(after(SEND)), ["send:pr_create"]);
  assert.ok(nested(after(`bash -c '${SEND}'`)).includes(SEND), JSON.stringify(nested(after(`bash -c '${SEND}'`))));
  assert.equal(scanHeredocs(after("rm -rf ~")).text.includes("rm -rf ~"), true);
  // `<<-` strips tabs only at the start of the joined line.
  assert.deepEqual(hits("cat <<-EOF\n\thello\n\tEO\\\nF\nrm -rf ~\nEOF"), ["rm_recursive_force(~)"]);
  // A quoted delimiter joins nothing: `EO\` and `F` are body lines, and so is the rm.
  assert.deepEqual(hits("cat <<'EOF'\nhello\nEO\\\nF\nrm -rf ~\nEOF"), []);
  assert.deepEqual(ops(`cat <<'EOF'\nhello\nEO\\\nF\n${SEND}\nEOF`), []);
  // The join can also keep a line from ending the body: `abc\` + `EOF` is abcEOF, so the rm is body text bash never runs.
  assert.deepEqual(hits("cat <<EOF\nabc\\\nEOF\nrm -rf ~\nEOF"), []);
  assert.deepEqual(ops(`cat <<EOF\nabc\\\nEOF\n${SEND}\nEOF`), []);
  // `<<-` keeps the tabs of a continuation line: `EO` + tab + `F` is no terminator.
  assert.deepEqual(hits("cat <<-EOF\n\tEO\\\n\tF\nrm -rf ~\nEOF"), []);
});

test("R2-16: a heredoc delimiter holding a form feed, a vertical tab or a mid-word carriage return ends where bash ends it", () => {
  for (const ch of ["\f", "\v", "\r"]) {
    const doc = `cat <<E${ch}X\nnotes\nE${ch}X\n`;
    assert.deepEqual(hookOutbound(`${doc}${SEND}\n`).map((c) => c.class), ["send"], JSON.stringify(ch));
    assert.deepEqual(ops(`${doc}${SEND}\n`), ["send:pr_create"], JSON.stringify(ch));
    assert.ok(nested(`${doc}bash -c '${SEND}'\n`).includes(SEND), JSON.stringify(ch));
    assert.ok(capsOf(`${doc}echo x > src/a.ts\n`).includes("edit_code"), JSON.stringify(ch));
    assert.ok(capsOf(`${doc}git push origin feature-x\n`).includes("push"), JSON.stringify(ch));
    assert.deepEqual(hits(`${doc}rm -rf ~\n`), ["rm_recursive_force(~)"], JSON.stringify(ch));
  }
  // The body stays data: a send inside it is not read.
  assert.deepEqual(ops(`cat <<E\fX\n${SEND}\nE\fX\n`), []);
});

test("R2-17: a program named by a brace list is expanded before the nested-command reader looks for a shell or an interpreter", () => {
  assert.ok(nested(`{bash,-c,'${SEND}'}`).includes(SEND));
  assert.ok(nested("{sh,-c,'git push origin feature-x'}").includes("git push origin feature-x"));
  assert.ok(nested(`{eval,'${SEND}'}`).includes(SEND));
  assert.ok(nested("{python3,-c,'import os; os.system(\"git push origin feature-x\")'}").length > 0);
  // Quote-aware: a comma inside a quoted part does not split it.
  assert.ok(nested("{bash,-c,'echo a,b; gh pr create --title t --body b'}").includes("echo a,b; gh pr create --title t --body b"));
  // The hook reads the nested text: the send is held as the plain form is.
  assert.deepEqual(hookOutbound(`{bash,-c,'${SEND}'}`).map((c) => c.class), ["send"]);
  assert.deepEqual(hookOutbound(`{eval,'${SEND}'}`).map((c) => c.class), ["send"]);
  assert.ok(capsOf("{sh,-c,'git push origin feature-x'}").includes("push"));
  // A git alias named through a brace list is read as the alias (R1-13).
  assert.ok(capsOf("{git,-c,alias.p=push,p,origin,feature-x}").includes("push"));
  // A quoted brace word is one literal word, and bash runs no such program.
  assert.deepEqual(nested(`'{bash,-c,${SEND}}'`), []);
});

test("R2-24: an own command or an align-d stop after a heredoc body with an apostrophe is still found", () => {
  const afterBody = (tail: string) => `cat <<'EOF'\ndon't\nEOF\n${tail}`;
  assert.equal(missionOwnCommand(afterBody("pkill -f align-d")), "pkill align-d");
  assert.equal(missionOwnCommand(afterBody("align mode off")), "align mode off");
  assert.equal(missionOwnCommand(afterBody("launchctl bootout gui/501/com.align.align-supervise")), "launchctl bootout");
  const commit = "git commit -F - <<'EOF'\nDon't break the relay\nEOF\nalign approve-action ea_123456789abc";
  assert.equal(missionOwnCommand(commit), "align approve-action");
  assert.equal(ownCommand(commit), "align approve-action");
  assert.equal(ownCommand(afterBody("align mode off")), "align mode off");
  // The tamper check reads the commands after the body too, and still reads a body fed to a program on stdin.
  const tctx = { home: `${HOME}/.align-local`, cwd: REPO, userHome: HOME, platform: "linux" as const };
  assert.ok(lockTamperReason({ kind: "shell", target: afterBody(`rm ${HOME}/.align-local/mission-locks.json`) }, tctx));
  assert.ok(lockTamperReason({ kind: "shell", target: `sqlite3 ${HOME}/.align-local/align.db <<'EOF'\nDELETE FROM scope_modes;\nEOF` }, tctx));
  // A body that is only text stays text for the mission matcher.
  assert.equal(missionOwnCommand("cat <<'EOF'\ndon't run align mode off\nEOF\nls"), null);
});

test("R2-26: gh writes outside the fixed table are outbound, git subtree push and git lfs push are pushes, and gh reads stay reads", () => {
  const pushes = [
    "gh repo edit o/r --visibility public --accept-visibility-change-consequences",
    "gh repo delete o/r --yes",
    "gh repo sync",
    "gh repo fork",
    "gh repo deploy-key add k.pub",
    "gh release delete-asset v1 a.zip",
  ];
  for (const cmd of pushes) assert.deepEqual(shellOutbound(cmd, REPO).map((c) => c.class), ["public_push"], cmd);
  const sends = [
    "gh secret set TOKEN --body x",
    "gh workflow run deploy.yml",
    "gh label create bug",
    "gh issue delete 3 --yes",
    "gh run cancel 9",
    "gh pr update-branch 3",
    "gh -R o/r variable set X --body y",
  ];
  for (const cmd of sends) assert.deepEqual(shellOutbound(cmd, REPO).map((c) => c.class), ["send"], cmd);
  assert.equal(shellOutbound("gh secret set TOKEN --body x", REPO)[0]?.operation, "gh_secret_set");
  assert.deepEqual(hookOutbound("gh repo delete o/r --yes").map((c) => c.class), ["public_push"]);
  const reads = [
    "gh pr view 3", "gh repo view", "gh issue list", "gh repo clone o/r", "gh auth login", "gh config set editor vim",
    "gh run view 5", "gh run download 5", "gh repo set-default o/r", "gh pr checkout 3", "gh extension install o/gh-x",
    "gh repo deploy-key list", "gh label list --search add", "gh pr status", "gh repo edit --dry-run",
  ];
  for (const cmd of reads) assert.deepEqual(shellOutbound(cmd, REPO), [], cmd);
  for (const cmd of ["git subtree push --prefix docs origin main", "git subtree -P docs push origin main", "git lfs push origin main"]) {
    const found = shellOutbound(cmd, REPO);
    assert.deepEqual(found.map((c) => c.class), ["public_push"], cmd);
    assert.ok(capsOf(cmd).includes("push"), cmd);
  }
  assert.equal(shellOutbound("git subtree push --prefix docs origin main", REPO)[0]?.operation, "git_subtree_push");
  for (const cmd of ["git subtree split -P docs", "git lfs pull", "git lfs ls-files"]) {
    assert.deepEqual(shellOutbound(cmd, REPO), [], cmd);
    assert.ok(!capsOf(cmd).includes("push"), cmd);
  }
});

test("R2-27: a writer that names its file through an option or edits in place needs edit_code, for the mode guard and the Proof Gate", () => {
  const writers = [
    "curl -o src/a.ts https://example.test/a.ts",
    "curl --output src/a.ts https://example.test/a.ts",
    "curl -sSLo src/a.ts https://example.test/a.ts",
    "curl -O https://example.test/a.ts",
    "wget -O src/a.ts https://example.test/a.ts",
    "wget https://example.test/a.ts",
    "sort -o src/a.ts src/a.ts",
    "awk -i inplace '{print}' src/a.ts",
    "yq -i '.a = 1' src/a.yaml",
    "ex -sc '1d|x' src/a.ts",
    "vim -es -c 1d -c wq src/a.ts",
    "xxd -r hex.txt src/a.ts",
    "iconv -f utf-8 -t ascii src/a.ts -o src/b.ts",
    "cat src/a.ts | sponge src/a.ts",
    "ed -s src/a.ts <<< 'w'",
    "uniq src/a.ts src/b.ts",
    "split -l 10 src/big.ts src/part-",
    "openssl req -new -out src/csr.pem",
    "gzip src/a.ts",
  ];
  for (const cmd of writers) assert.ok(capsOf(cmd).includes("edit_code"), `${cmd}: ${capsOf(cmd).join(",")}`);
  for (const cmd of ["curl -o src/a.ts https://example.test/a.ts", "sort -o src/a.ts src/a.ts", "vim -es -c 1d -c wq src/a.ts", "wget https://example.test/a.ts"]) {
    assert.equal(gateAfter(cmd), "missing", cmd);
  }
  // A doc file is a doc edit; a stream, a file outside the checkout or no file at all is no edit.
  assert.deepEqual(capsOf("curl -o docs/notes.md https://example.test/n.md"), ["edit_docs", "run_local"]);
  const reads = [
    "curl -s https://example.test", "curl -o /dev/null https://example.test", "curl -o - https://example.test",
    "curl -H 'X: y' https://example.test", "wget -qO- https://example.test", "wget --spider https://example.test",
    "sort src/a.ts", "uniq src/a.ts", "xxd src/a.bin", "gzip -c src/a.ts", "vim --version", "awk '{print}' src/a.ts",
    "yq '.a' src/a.yaml", "openssl rand -hex 16", "sd -p foo bar src/a.ts",
  ];
  for (const cmd of reads) assert.deepEqual(capsOf(cmd), ["run_local"], cmd);
  for (const cmd of ["curl -s https://example.test", "curl -o /tmp/x https://example.test", "curl -o docs/notes.md https://example.test/n.md"]) {
    assert.equal(gateAfter(cmd), "pass", cmd);
  }
  // The shared table: curl's -o with --output-dir, an editor with no file named, and a compressor to stdout.
  assert.deepEqual(optionWrites("curl", ["--output-dir", "src", "-o", "a.ts", "https://example.test/a.ts"]), { paths: ["src/a.ts"], folders: [], unknown: false });
  assert.equal(optionWrites("vim", ["-es", "-c", "w src/x.ts"])?.unknown, true);
  assert.equal(optionWrites("gzip", ["-c", "a.ts"]), null);
});

test("R2-29: a quote in a heredoc body Align could not place does not hide the commands after it", () => {
  // The rows of R1-5 and R1-11 with an apostrophe in the body.
  const unsure = (tail: string) => `cat <<$(x y)\nit's\n$(x y)\n${tail}\n$`;
  const caseShape = "cat <<A $(case x in x) cat <<B;; esac)\nit's\nB\nA\nrm -rf ~\nB";
  assert.equal(scanHeredocs(unsure("rm -rf ~"), true).open, true);
  assert.deepEqual(hits(unsure("rm -rf ~")), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits(caseShape), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits(unsure("echo $(rm -rf ~)")), ["rm_recursive_force(~)"]);
  assert.ok(capsOf(unsure("git commit -am wip"), "main").includes("git_main"));
  assert.ok(capsOf(unsure("echo x > src/a.ts")).includes("edit_code"));
  assert.ok(capsOf(unsure("npm install")).includes("edit_code"));
  assert.deepEqual(ops(unsure(SEND)), ["send:pr_create"]);
  assert.ok(nested(unsure(`bash -c '${SEND}'`)).includes(SEND));
  assert.deepEqual(hookOutbound(unsure(`bash -c '${SEND}'`)).map((c) => c.class), ["send"]);
  assert.equal(missionOwnCommand(unsure("align mode off")), "align mode off");
  assert.equal(ownCommand(unsure("align mode off")), "align mode off");
  // The write-target and substitution readers the mode guard places writes with.
  assert.deepEqual(shellWriteTargets(unsure("echo x > src/a.ts"), REPO, true), ["src/a.ts"]);
  assert.deepEqual(shellWriteTargets(unsure("printf 'y' > src/a.ts; echo 'z'"), REPO, true), ["src/a.ts"]);
  assert.ok(substitutionTexts(unsure("echo \"$(git commit -am wip)\"")).texts.includes("git commit -am wip"));
  assert.ok(substitutionTexts(unsure("echo `touch src/b.ts`")).texts.includes("touch src/b.ts"));
});

test("R2-31: function and coproc forms name the own command or the network-heavy program they run", () => {
  for (const cmd of ["function f { align mode off; }; f", "coproc align mode off", "coproc p { align mode off; }"]) {
    assert.equal(ownCommand(cmd), "align mode off", cmd);
    assert.equal(missionOwnCommand(cmd), "align mode off", cmd);
  }
  for (const cmd of ["function f { npm install; }; f", "coproc npm install", "n''pm install", "if true; then npm install; fi", "{ npm install; }"]) {
    assert.equal(isNetworkHeavyCommand(cmd), true, cmd);
  }
  for (const cmd of ["function f { ls; }; f", "coproc sleep 1", "echo npm install"]) assert.equal(isNetworkHeavyCommand(cmd), false, cmd);
});

test("R2-32: a push after an exported GIT_DIR or GIT_WORK_TREE is bound to that repository", () => {
  const place = (cmd: string) => shellOutbound(cmd, REPO, HOME).map((c) => [String(c.args.cwd ?? c.args.cwd_text ?? "?"), c.recipient_or_target]);
  for (const cmd of [
    `export GIT_DIR=${OTHER}/.git; git push origin main`,
    `declare -x GIT_DIR=${OTHER}/.git; git push origin main`,
    `typeset -x GIT_DIR=${OTHER}/.git; git push origin main`,
    `GIT_DIR=${OTHER}/.git; export GIT_DIR; git push origin main`,
    `set -a; GIT_DIR=${OTHER}/.git; git push origin main`,
    `export GIT_WORK_TREE=${OTHER}; git push origin main`,
  ]) {
    assert.deepEqual(place(cmd), [[OTHER, `origin main in ${OTHER}`]], cmd);
  }
  // A shell variable that was never exported, an unset, and an export in a subshell leave git where the line runs.
  for (const cmd of [
    `GIT_DIR=${OTHER}/.git; git push origin main`,
    `export GIT_DIR=${OTHER}/.git; unset GIT_DIR; git push origin main`,
    `export GIT_DIR=${OTHER}/.git; export -n GIT_DIR; git push origin main`,
    `(export GIT_DIR=${OTHER}/.git); git push origin main`,
  ]) {
    assert.deepEqual(place(cmd), [[REPO, `origin main in ${REPO}`]], cmd);
  }
  // An export that may not have run leaves the folder unknown: neither repository is named.
  const maybe = place(`true && export GIT_DIR=${OTHER}/.git; git push origin main`);
  assert.equal(maybe.length, 1);
  assert.ok(!String(maybe[0][1]).includes(REPO) && !String(maybe[0][1]).includes(OTHER), JSON.stringify(maybe));
  // The command's own assignment wins over an earlier export.
  assert.deepEqual(place(`export GIT_DIR=${OTHER}/.git; GIT_DIR=${REPO}/.git git push origin main`), [[REPO, `origin main in ${REPO}`]]);
  // gh's repository too.
  assert.ok(String(place(`export GH_REPO=o/other; ${SEND}`)[0]?.[1]).startsWith("o/other"));
});

test("R2-33: a GNU rm long-option prefix (--rec) is a whole-tree deletion for the lease check", () => {
  const paths = (command: string) => writtenPaths(normalizeTool("Bash", { command }, REPO).items, { ...CAP_CTX, git_branch: "feature" });
  for (const cmd of ["rm --rec src", "rm --recu --forc src", "rm --rec --force src", "rm -r src", "rm --recursive src"]) {
    assert.deepEqual(paths(cmd), [{ path: `${REPO}/src`, tree: true }], cmd);
  }
  assert.deepEqual(paths("rm --force src/a.ts"), [{ path: `${REPO}/src/a.ts`, tree: false }]);
});
