// Follow-up review round 1, fix batch 6 (findings F1-11, F1-12, F1-13, F1-24, F1-25, F1-43, F1-44, F1-50, F1-51 and
// F1-52): git settings that run commands, brace lists nested past the expansion depth, case patterns inside `$( )` in
// gateText and the own-command reader, a heredoc inside `$( )` read the zsh way, a brace word of exactly 64 words,
// quoted heredoc bodies outside the Proof Gate, a body line that ends in a backtick, git's own commands and credential
// helpers, unquoted backticks in the own-command reader, and the readShell halves of R3-14 and R3-16. Each case goes
// through the readers a hook uses: gitSubcommands and the deny_git_push guardrail, destructiveShell, the mode
// capabilities and modeVerdict, classifyOutbound, nestedCommandsInfo, missionOwnCommand, the Proof Gate (evaluateGate)
// and the boundary layer (checkBoundaries). Pure string tables and temp ledgers: nothing here runs a command or
// touches a real file. Every repository, folder, home, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, fakeVerifier, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary, checkBoundaries, liveBoundaries } from "../../src/supervision/engine/boundaries.ts";
import { gateText, gitSubcommands, isGitPush } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { ruleMatches } from "../../src/supervision/engine/guardrails.ts";
import { capabilitiesOf, modeVerdict, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound } from "../../src/supervision/engine/outbound.ts";
import { altTexts, braceExpandInfo, nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { simpleCommands } from "../../src/supervision/v3/gate.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const SEND = "gh pr create --title t --body b";

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);
const tooLong = (cmd: string): boolean => destructiveShell(cmd, DCTX).some((h) => h.segment === TOO_LONG_SEGMENT);

function bashInput(command: string) {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_r1b6", call_id: "call_synthetic_r1b6" };
}
/** The outbound calls of one Bash call as the hook reads it (nested texts included), as "class:operation". */
const hook = (command: string): string[] => classifyOutbound(bashInput(command) as never).map((c) => `${c.class}:${c.operation}`);
/** The capabilities of one Bash call, with the hook's outbound calls, on `branch`. */
function capsOf(command: string, branch = "feature-x"): Capability[] {
  const input = bashInput(command);
  return [...capabilitiesOf(input.items, classifyOutbound(input as never), { cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", git_branch: branch })].sort();
}
/** One mode row's decision for a Bash call (no Mission Pass unless `pass`). */
const verdict = (mode: "design_only" | "draft_only" | "gated", command: string, pass = false): string =>
  modeVerdict({ mode, allow_docs: 0, protect_main: 1 }, new Set(capsOf(command)), pass).decision;
const nested = (command: string): string[] => nestedCommandsInfo(command).texts.map((t) => t.trim());

const GIT_PUSH_RULE = {
  guardrail_id: "gr_synthetic_r1b6", scope: "repo", target_id: REPO, enforcement: "block", rule_type: "deny_git_push", rule_spec_json: "{}", label: null, active: 1, created_at: MC_T0,
};
const pushGuard = (command: string): string | null =>
  ruleMatches(GIT_PUSH_RULE as never, { session_id: "ses_synthetic_r1b6", workstream_id: "relay-refactor@feature-x", repo_root: REPO, harness: "claude-code", kind: "shell", target: command });

const V = fakeVerifier();
const SESSION_ROW = { session_id: "ses_synthetic_r1b6", mission_id: null, workstream_id: "relay-refactor@feature-x", repo_root: REPO, git_branch: "feature-x" };
/** The boundary layer's decision for one Bash call, with a destructive block and approval holds for pushes and sends. */
function boundaryDb(): { decide: (command: string) => { decision: string; kinds: string[] } } {
  const { db } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", MC_T0 - MIN);
  addBoundary(db, "require_approval_public_push", {}, "approve", "human_cli", MC_T0 - MIN);
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", MC_T0 - MIN);
  let now = MC_T0;
  return {
    decide: (command: string) => {
      now += MIN;
      const input = bashInput(command);
      const d = checkBoundaries(db, V, input as never, SESSION_ROW as never, liveBoundaries(db, V, now), classifyOutbound(input as never), now);
      return { decision: d.decision, kinds: d.hits.map((h) => h.kind) };
    },
  };
}

// The Proof Gate: a code edit at MC_T0, a passing check at +5 min and the command under test at +7 min, each in a
// workstream of its own. A command that changes code after the check is `missing`.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-r1b6-${++gateN}@main`;
  const row = { session_id: "ses_readers_r1b6", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r1b6", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

/** A brace list `n` deep around `x`: `{,{,{,x}}}`. bash and zsh expand it to x at any depth. */
const deep = (n: number, x: string): string => "{,".repeat(n) + x + "}".repeat(n);
/** git reset's discarding form, spelled in pieces so no hook reads this file's own command lines as one. */
const HARD = ["re", "set --ha", "rd"].join("");

test("F1-11: git settings that run a command (trailers, alternate refs, ssh signing key, submodule update, IMAP tunnel, archive filters) are read", () => {
  for (const cmd of [
    "git -c trailer.x.cmd='rm -rf ~' interpret-trailers --trailer x=1",
    "git -c trailer.x.command='rm -rf ~' interpret-trailers",
    "git -c core.alternateRefsCommand='rm -rf ~' fetch origin",
    "git -c gpg.ssh.defaultKeyCommand='rm -rf ~' commit -S -m wip",
    "git -c submodule.vendor.update='!rm -rf ~' submodule update",
    "git -c imap.tunnel='rm -rf ~' imap-send",
    "git -c tar.tgz.command='rm -rf ~' archive --format=tgz HEAD",
    "git -c guitool.clean.cmd='rm -rf ~' gui",
    "git -c instaweb.httpd='rm -rf ~' instaweb",
    "git -c sendemail.work.smtpServer='rm -rf ~' send-email --identity=work x.patch",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=trailer.x.cmd GIT_CONFIG_VALUE_0='rm -rf ~' git interpret-trailers",
  ]) {
    assert.ok(hits(cmd).includes("rm_recursive_force(~)"), `${cmd}: ${JSON.stringify(hits(cmd))}`);
    assert.ok(nested(cmd).includes("rm -rf ~"), `${cmd}: ${JSON.stringify(nested(cmd))}`);
  }
  assert.ok(capsOf("git -c trailer.x.cmd='touch src/a.ts' interpret-trailers").includes("edit_code"));
  assert.deepEqual(hook("git -c trailer.x.command='git push origin main' interpret-trailers"), ["public_push:git_push"]);
  assert.equal(gateAfter("git -c trailer.x.cmd='rm src/legacy.ts' interpret-trailers --trailer x=1"), "missing");
  const b = boundaryDb();
  assert.deepEqual(b.decide("git -c trailer.x.cmd='rm -rf ~' interpret-trailers --trailer x=1"), { decision: "deny", kinds: ["deny_destructive_shell"] });
  // Controls: a submodule update mode, a trailer's key and a plain interpret-trailers add nothing.
  assert.deepEqual(nested("git -c submodule.vendor.update=rebase submodule update"), []);
  assert.deepEqual(nested("git -c trailer.sign.key=Signed-off-by interpret-trailers --trailer sign=x"), []);
  assert.deepEqual(hits("git interpret-trailers --trailer 'Reviewed-by: a'"), []);
});

test("F1-12: a brace list nested past the expansion depth fails closed instead of reading half expanded", () => {
  for (const cmd of [`eval ${deep(33, "'rm -rf ~'")}`, `rm ${deep(33, "-rf")} ~`, `git ${deep(33, "push")} origin feature-x`]) {
    assert.equal(nestedCommandsInfo(cmd).truncated, true, cmd);
    assert.equal(altTexts(cmd).truncated, true, cmd);
    assert.ok(tooLong(cmd), cmd);
    assert.equal(missionOwnCommand(cmd), "a command nested too deeply to read", cmd);
  }
  assert.equal(braceExpandInfo(deep(33, "x"))?.truncated, true);
  const b = boundaryDb();
  assert.equal(b.decide(`rm ${deep(33, "-rf")} ~`).decision, "deny");
  assert.equal(b.decide(`git ${deep(33, "push")} origin feature-x`).decision, "deny");
  // 32 deep is read in full, as before.
  assert.deepEqual(hits(`eval ${deep(32, "'rm -rf ~'")}`), ["rm_recursive_force(~)"]);
  assert.deepEqual(braceExpandInfo(deep(32, "x")), { words: ["x"], truncated: false });
  // Lists that make only empty words take bounded time and say they were cut (2^32 steps otherwise).
  const t0 = Date.now();
  assert.equal(braceExpandInfo("{,}".repeat(32))?.truncated, true);
  assert.equal(nestedCommandsInfo(`echo ${"{,}".repeat(40)}`).truncated, true);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  // Control: an ordinary nested list.
  assert.deepEqual(braceExpandInfo("src/{a,{b,c}}.ts"), { words: ["src/a.ts", "src/b.ts", "src/c.ts"], truncated: false });
});

test("F1-25: a brace word of exactly 64 words is read in full; past 64 the reading still fails closed", () => {
  for (const cmd of ["mkdir -p {a,b,c,d}/{0..15}", "echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}"]) {
    assert.equal(nestedCommandsInfo(cmd).truncated, false, cmd);
    assert.equal(altTexts(cmd).truncated, false, cmd);
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.deepEqual(hits(cmd), [], cmd);
    assert.ok(!capsOf(cmd).some((c) => c === "destructive" || c === "send" || c === "git_local"), `${cmd}: ${capsOf(cmd)}`);
  }
  assert.deepEqual(capsOf("mkdir -p {a,b,c,d}/{0..15}"), ["edit_code"]);
  const b = boundaryDb();
  assert.equal(b.decide("mkdir -p {a,b,c,d}/{0..15}").decision, "allow");
  // 65 words and more: a list may hide a word past the cap (R3-7).
  assert.equal(nestedCommandsInfo("echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}").truncated, true);
  assert.equal(nestedCommandsInfo("touch {a..z}{a,b,c}").truncated, true);
  // A word of sequences only makes more of the same pattern past the cap.
  assert.equal(nestedCommandsInfo("for i in {1..100}; do echo $i; done").truncated, false);
});

test("F1-13: gateText follows case patterns inside $( ), so a comment's quote after one hides no command", () => {
  const lead = "echo \"$(case x in a) echo \"it's\";; esac)\"";
  const cmd = (tail: string) => `${lead}\n# don't\n${tail}`;
  assert.equal(gateText(cmd("rm -rf ~")), `${lead}\n\nrm -rf ~`);
  assert.deepEqual(hits(cmd("rm -rf ~")), ["rm_recursive_force(~)"]);
  assert.ok(capsOf(cmd("touch src/a.ts")).includes("edit_code"));
  assert.equal(gateAfter(cmd("rm src/legacy.ts")), "missing");
  const b = boundaryDb();
  assert.deepEqual(b.decide(cmd("rm -rf ~")), { decision: "deny", kinds: ["deny_destructive_shell"] });
  // `(a)`, `a|b)` patterns and the `;&` / `;;&` terminators too.
  for (const body of ["case x in (a) echo \"it's\";; esac", "case x in a|b) echo \"it's\";& c) echo y;;& esac"]) {
    const c = `echo "$(${body})"\n# don't\nrm -rf ~`;
    assert.deepEqual(hits(c), ["rm_recursive_force(~)"], c);
    assert.ok(gateText(c).endsWith("\n\nrm -rf ~"), gateText(c));
  }
  // Controls: a `)` that closes the substitution still closes it, and a `#` inside the case body is a comment.
  assert.equal(gateText('echo "$(echo a)" # it\'s\nrm -rf ~'), 'echo "$(echo a)" \nrm -rf ~');
  assert.equal(gateText("x=$(case y in a) echo b # c\n;; esac)"), "x=$(case y in a) echo b \n;; esac)");
});

test("F1-51: the own-command reader reads unquoted backticks whole and follows case patterns inside $( )", () => {
  assert.equal(missionOwnCommand("echo `echo '`; pkill -f align-d; echo `'`"), "pkill align-d");
  assert.equal(missionOwnCommand("echo `echo '`; launchctl bootout gui/501/com.align.align-supervise; echo `'`"), "launchctl bootout");
  assert.equal(missionOwnCommand("echo \"$(case x in a) echo \"it's\";; esac)\" ; pkill -f align-d"), "pkill align-d");
  assert.equal(missionOwnCommand("x=$(case $y in a|b) echo one;; (c) echo two;; esac); align mode off"), "align mode off");
  // What runs inside the backticks is read after bash's unescaping.
  assert.deepEqual(simpleCommands("echo `echo \\`date\\``").slice(0, 2), [["date"], ["echo", "`date`"]]);
  assert.equal(missionOwnCommand("echo `pkill -f align-d`"), "pkill align-d");
  // Controls: ordinary backticks and case statements name no own command; a backtick that never closes is a character.
  assert.equal(missionOwnCommand("echo `date` done"), null);
  assert.equal(missionOwnCommand("echo \"$(case x in a) echo hi;; esac)\""), null);
  assert.deepEqual(simpleCommands("Remove-Item `\n -Recurse"), [["Remove-Item", "`"], ["-Recurse"]]);
});

test("F1-24: a heredoc inside $( ) is also read the zsh way, which ends its body only at the exact delimiter line", () => {
  const shape = (tail: string) => `git commit -m "$(cat <<'EOF'\nEOF)"; it's\nEOF\n)" && ${tail}`;
  const push = shape("git push origin feature-x");
  assert.ok(hook(push).includes("public_push:git_push"), JSON.stringify(hook(push)));
  assert.equal(isGitPush(push), true);
  assert.equal(pushGuard(push), "git push is denied by guardrail");
  assert.ok(capsOf(push).includes("push"));
  assert.deepEqual(hits(shape("rm -rf ~")), ["rm_recursive_force(~)"]);
  assert.equal(missionOwnCommand(shape("pkill -f align-d")), "pkill align-d");
  assert.ok(hook(shape(SEND)).includes("send:pr_create"));
  assert.equal(gateAfter(shape("rm src/legacy.ts")), "missing");
  const b = boundaryDb();
  assert.deepEqual(b.decide(shape("rm -rf ~")), { decision: "deny", kinds: ["deny_destructive_shell"] });
  assert.equal(b.decide(push).decision, "deny");
  assert.ok(b.decide(push).kinds.includes("require_approval_public_push"));
  // The zsh reading is a text of its own: the `EOF)` line given a leading blank, so no reader ends the body there.
  assert.deepEqual(altTexts(push).texts, [`git commit -m "$(cat <<'EOF'\n EOF)"; it's\nEOF\n)" && git push origin feature-x`]);
  // Controls: the usual commit shapes add no reading, and a lone `EOF)` with no exact line after it adds none (zsh
  // refuses that line).
  assert.deepEqual(altTexts("git commit -m \"$(cat <<'EOF'\nFix it.\nEOF\n)\" && git push origin feature-x").texts, []);
  assert.deepEqual(altTexts("git commit -m \"$(cat <<'EOF'\nFix it.\nEOF)\"").texts, []);
  assert.deepEqual(gitSubcommands("git commit -m \"$(cat <<'EOF'\nFix it.\nEOF)\""), ["commit", "commit"]);
});

test("F1-52: the readShell halves of R3-14 and R3-16 are reached by the nested reader and the own-command reader", () => {
  // R3-14: a delimiter line with a trailing blank is body text; readShell must keep reading to the exact line.
  const trailing = "cat <<EOF\nEOF \n'\nEOF\nbash -c \"pkill -f align-d\" # it\\'s";
  assert.deepEqual(nested(trailing), ["pkill -f align-d"]);
  assert.equal(missionOwnCommand(trailing), "pkill align-d");
  // R3-16: `<<` inside `$[...]` is a shift; readShell must not take the lines after it as a heredoc body.
  const shift = "echo $[1<<2]\nbash -c 'rm -rf ~'\n2]";
  assert.deepEqual(nested(shift), ["rm -rf ~"]);
  assert.deepEqual(hits(shift), ["rm_recursive_force(~)"]);
  // The shapes this round added: a git trailer command, 33 nested lists, and a 64-word brace control.
  assert.ok(nested("git -c trailer.x.cmd='rm -rf ~' interpret-trailers").includes("rm -rf ~"));
  assert.equal(nestedCommandsInfo(`eval ${deep(33, "'rm -rf ~'")}`).truncated, true);
  assert.equal(nestedCommandsInfo("mkdir -p {a,b,c,d}/{0..15}").truncated, false);
});

test("F1-43: a quoted heredoc body is data to the destructive reader and the mode capabilities, as it is to the Proof Gate", () => {
  const readme = (n: number) => "cat > README.md <<'EOF'\n" + Array.from({ length: n }, (_, i) => `- Step ${i}: run \`npm run task-${i}\` to build`).join("\n") + "\nEOF";
  for (const n of [17, 40]) {
    assert.deepEqual(hits(readme(n)), [], `${n} lines`);
    assert.deepEqual(capsOf(readme(n)), ["edit_docs", "run_local"], `${n} lines`);
    assert.equal(verdict("draft_only", readme(n)), "allow", `${n} lines`);
    assert.equal(verdict("gated", readme(n), true), "allow", `${n} lines`);
  }
  const fenced = "cat > SETUP.md <<'EOF'\n" + Array.from({ length: 6 }, (_, i) => `## Part ${i}\n\`\`\`bash\nnpm run part-${i}\n\`\`\``).join("\n") + "\nEOF";
  assert.deepEqual(hits(fenced), []);
  const commit = (body: string) => `git commit -m "$(cat <<'EOF'\nfeat: export\n\n${body}\nEOF\n)"`;
  assert.deepEqual(capsOf(commit("Run `git push` after review")), ["git_local", "run_local"]);
  assert.equal(verdict("draft_only", commit("Run `git push` after review")), "allow");
  assert.equal(verdict("gated", commit("Run `git push` after review"), true), "allow");
  assert.deepEqual(hits(commit("Removed via `rm -rf src/legacy`")), []);
  assert.deepEqual(hits(commit(`Undo with \`git ${HARD} ORIG_HEAD\``)), []);
  assert.deepEqual(hits(`git commit -F - <<'EOF'\nfeat: export\n\nUndo with \`git ${HARD} ORIG_HEAD\`\nEOF`), []);
  const identifiers = commit(Array.from({ length: 17 }, (_, i) => `- renamed \`field${i}\``).join("\n"));
  assert.deepEqual(hits(identifiers), []);
  const ts = "cat > src/push.ts <<'EOF'\n" + Array.from({ length: 18 }, (_, i) => `export const c${i} = (b: string) => \`git push origin \${b}\`;`).join("\n") + "\nEOF";
  assert.deepEqual(hits(ts), []);
  assert.ok(!capsOf(ts).includes("push"), JSON.stringify(capsOf(ts)));
  assert.ok(!capsOf("cat > CONTRIBUTING.md <<'EOF'\nRun `git push origin main` when done.\nEOF").includes("push"));
  const b = boundaryDb();
  assert.deepEqual(b.decide(readme(40)), { decision: "allow", kinds: [] });
  assert.deepEqual(b.decide(commit("Removed via `rm -rf src/legacy`")), { decision: "allow", kinds: [] });
  // Controls: a body bash expands is read (its delimiter unquoted), a body Align could not place is read as written,
  // and a substitution on the command line itself is read.
  assert.deepEqual(hits("cat > a.txt <<EOF\n`rm -rf ~`\nEOF"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("cat > a.txt <<'EOF'\n`rm -rf ~`\n"), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits("echo \"$(rm -rf ~)\" && cat > a.txt <<'EOF'\nok\nEOF"), ["rm_recursive_force(~)"]);
  assert.ok(capsOf("cat > a.txt <<EOF\n$(git push origin main)\nEOF").includes("push"));
});

test("F1-44: a body line that ends in a backtick does not make the line Windows: one PR, and a README fence is no push", () => {
  const Q = "'EOF'";
  for (const cmd of [
    `gh pr create --title "feat: export" --body "$(cat <<${Q}\n## Test plan\n- [x] \`npm test\`\nEOF\n)"`,
    `gh pr create --title "feat: export" --body "$(cat <<${Q}\n## Repro\n\`\`\`\nnpm test\n\`\`\`\nEOF\n)"`,
  ]) {
    assert.deepEqual(hook(cmd), ["send:pr_create"], cmd);
  }
  for (const cmd of [
    `cat > README.md <<${Q}\n# webapp\n\`\`\`bash\ngit push origin main\n\`\`\`\nEOF`,
    `cat > docs/RELEASE.md <<${Q}\n# Release\n\`\`\`\nnpm publish\n\`\`\`\nEOF`,
    `cat > docs/API.md <<${Q}\n# API\n\`\`\`sh\ncurl -X POST https://api.example.test/v1/items -d '{"a":1}'\n\`\`\`\nEOF`,
    `cat > docs/WIN.md <<${Q}\n# Windows\n\`\`\`powershell\nif ($x) { git push origin main }\n\`\`\`\nEOF`,
  ]) {
    assert.deepEqual(hook(cmd), [], cmd);
    assert.deepEqual(nested(cmd), [], cmd);
    assert.equal(verdict("draft_only", cmd), "allow", cmd);
  }
  // Controls: a PowerShell line continuation on a command line, and a body fed to a shell, are still read.
  assert.ok(hook("git `\n push origin main").includes("public_push:git_push"));
  assert.ok(hook(`bash <<${Q}\ngit \`\n push origin main\nEOF`).includes("public_push:git_push"));
});

test("F1-50: git's own commands and the credential helpers git ships are not held as an unknown push", () => {
  for (const cmd of ["git -c credential.helper=osxkeychain fetch origin", "git -c credential.helper=store fetch origin", "git -c credential.helper='cache --timeout=60' fetch origin"]) {
    assert.deepEqual(hook(cmd), [], cmd);
    assert.deepEqual(capsOf(cmd), ["read"], cmd);
    assert.equal(verdict("design_only", cmd), "allow", cmd);
  }
  for (const cmd of ["git patch-id < x.diff", "git credential-store get", "git merge-ours", "git submodule--helper list", "git fsck-objects", "git quiltimport", "git receive-pack ."]) {
    assert.deepEqual(hook(cmd), [], cmd);
  }
  const b = boundaryDb();
  assert.equal(b.decide("git -c credential.helper=osxkeychain fetch origin").decision, "allow");
  // Controls: a helper git does not ship, a command that reaches another host or serves the repository, and a name git
  // does not know stay held as a possible push; a helper given by path or with `!` is read as shell text.
  for (const cmd of ["git -c credential.helper=manager fetch origin", "git daemon --export-all", "git imap-send", "git p4 submit", "git frobnicate"]) {
    assert.ok(hook(cmd).includes("public_push:git_alias_or_program"), `${cmd}: ${JSON.stringify(hook(cmd))}`);
  }
  assert.ok(nested("git -c credential.helper='!rm -rf ~' fetch").includes("rm -rf ~"));
  assert.ok(nested("git -c credential.helper=/opt/helpers/creds fetch").includes("/opt/helpers/creds"));
  // A shipped helper's value still runs through the shell: a substitution or a second command in it is read.
  for (const value of ["store --file=$(rm -rf ~)", "store --file=`rm -rf ~`", "cache;rm -rf ~", "osxkeychain && rm -rf ~"]) {
    const cmd = `git -c credential.helper='${value}' fetch origin`;
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
    assert.equal(b.decide(cmd).decision, "deny", cmd);
  }
  assert.deepEqual(nested("git -c credential.helper='store --file=.git/creds' fetch origin"), []);
});
