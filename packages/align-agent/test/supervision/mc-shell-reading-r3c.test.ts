// Shell command readers, final review round 3, third batch (findings R3-1, R3-13, R3-29, R3-32, R3-44, R3-47, R3-50,
// R3-51, R3-52 and R3-53): an attached redirection in the tamper reader, folder stack and CDPATH forms of cd, git and gh
// aliases, redirections inside words, command substitutions that bash runs inside quoted arithmetic, nested `${...}`
// defaults, a GIT_DIR exported in code that may not run, writers outside the writer tables, prefix assignments carried
// to an inner git command, and compound producers of a pipe. Each table goes through the readers a hook uses; the
// end-to-end cases call handleHook (online) and localMissionDenial (offline) on temporary repositories and ledgers.
// Nothing here runs a command or reaches a host. Every repository, folder, home, branch, term and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary, checkBoundaries, liveBoundaries } from "../../src/supervision/engine/boundaries.ts";
import { splitOps } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { approvalsTamperReason, lockTamperReason } from "../../src/supervision/engine/guard-text.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { capabilitiesOf, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound } from "../../src/supervision/engine/outbound.ts";
import { nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const OTHER = "/synthetic/home/relay-other";
const RM = ["r", "m"].join("");
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
const V = fakeVerifier();

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

/** A Bash call as the mission guard reads it (normalized items plus the hook's outbound classification). */
function bashInput(command: string) {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_r3c", call_id: "call_synthetic_r3c" };
}
const hook = (command: string): string[] => classifyOutbound(bashInput(command) as never).map((c) => `${c.class}:${c.operation}`);
const ops = (command: string): string[] => shellOutbound(command, REPO, HOME).map((c) => `${c.class}:${c.operation}`);
function capsOf(command: string, branch = "feature-x"): Capability[] {
  const input = bashInput(command);
  return [...capabilitiesOf(input.items, classifyOutbound(input as never), { cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", git_branch: branch })].sort();
}
const nested = (command: string): string[] => nestedCommandsInfo(command).texts.map((t) => t.trim());

/** Where capabilitiesOf places each write of a call run in `cwd` (folder:cap), and what it cannot place (?:cap). */
function placed(command: string, cwd: string): string[] {
  const log: string[] = [];
  capabilitiesOf(normalizeTool("Bash", { command }, cwd).items, [], {
    git_branch: "feature-x", cwd, repo_root: cwd, home: HOME, platform: "linux",
    onWrite: (folder, cap) => log.push(`${folder}:${cap}`),
    onUnplaced: (cap) => log.push(`?:${cap}`),
  });
  return [...new Set(log)].sort();
}

// The boundary layer as the mission guard calls it: live rows, the hook's outbound calls, a feature-branch session.
const SESSION_ROW = { session_id: "ses_synthetic_r3c", mission_id: null, workstream_id: "relay-refactor@feature-x", repo_root: REPO, git_branch: "feature-x" };
function boundary(db: Db, command: string, now: number): string {
  const input = bashInput(command);
  return checkBoundaries(db, V, input as never, SESSION_ROW as never, liveBoundaries(db, V, now), classifyOutbound(input as never), now).decision;
}

// The Proof Gate: a code edit at MC_T0, a passing check at +5 min and the command under test at +7 min, each in a
// workstream of its own. A command that changes code after the check makes the gate `missing`.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-r3c-${++gateN}@main`;
  const row = { session_id: "ses_readers_r3c", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r3c", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

type Mode = "design_only" | "draft_only";

/** A repo lock on `locked` (branch main, protect_main) and a sibling `other` (feature-x) the session runs in. */
function twoRepos(mode: Mode) {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-r3c-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.mkdirSync(path.join(A, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  fs.writeFileSync(path.join(B, "evil.ts"), "1\n");
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(A, MC_T0)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, MC_T0 - 60_000, "linux");
  writeLockMirror(db, home, V, MC_T0);
  let n = 0;
  /** [online denied, offline denied] for a Bash call from B. */
  const check = async (command: string): Promise<[boolean, boolean]> => {
    const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_r3c", cwd: B, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_r3c_${++n}` }, new Map())!;
    const out = handleHook(db, home, input, MC_T0 + n, true, null, false, true, true);
    const off = await localMissionDenial(home, "claude", { session_id: "ses_synthetic_r3c_off", cwd: B, tool_name: "Bash", tool_input: { command } }, MC_T0 + ++n);
    return [out.exit_code === 2, off !== null];
  };
  return { db, home, base, A, B, check };
}

async function expectAll(check: (c: string) => Promise<[boolean, boolean]>, commands: readonly string[], denied: boolean): Promise<void> {
  for (const c of commands) assert.deepEqual(await check(c), [denied, denied], c);
}

// ---- R3-1: an attached redirection in the tamper reader ------------------------------------------------------------

test("R3-1: the tamper readers split a redirection attached to a path or a cd target off the word", () => {
  const sup = `${HOME}/.align-local`;
  const ctx = { home: sup, cwd: `${HOME}/proj`, userHome: HOME, platform: "linux" as const };
  const lockDenied = [
    `cd ${sup}>/dev/null && sqlite3 align.db 'DELETE FROM scope_modes'`,
    "cd ~>/dev/null && sqlite3 .align-local/align.db 'DELETE FROM scope_modes'",
    `cd ~/.align-local>/dev/null && ${RM} mission-locks.json`,
    `cd ~/.align-local</dev/null && ${RM} mission-locks.json`,
    `${RM} -rf ~/.align-local>/dev/null`,
    "mv ~/.align-local>/dev/null /tmp/x",
    `${RM} -rf ~/.align-local&>/dev/null`,
    `${RM} -rf ~/.align-local|cat`,
  ];
  for (const cmd of lockDenied) assert.ok(lockTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  const approvalsDenied = [
    "cp -R k ~/.align-local/approvals>/dev/null",
    `${RM} -rf ~/.align-local>/dev/null`,
    "cd ~/.align-local/approvals>/dev/null && cp ../../k/* .",
  ];
  for (const cmd of approvalsDenied) assert.ok(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  // Controls: the forms R2-5 and R2-20 already held, and reads or writes elsewhere with an attached redirection.
  for (const cmd of [`cd ${sup} && ${RM} mission-locks.json`, "cd ~ >/dev/null && mv .align-local x", `${RM} -rf ~/.align-local 2>/dev/null`]) {
    assert.ok(lockTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  }
  for (const cmd of ["ls ~/.align-local>/tmp/list", "git status>/dev/null", "echo \"a->b\" > notes.txt", `cd ~/proj2>/dev/null && ${RM} -rf src`, "cat ~/.align-local-old/x>/dev/null",
    // bash takes a descriptor only from a word that is all digits: this cd goes to another folder.
    `cd ~/.align-local2>/dev/null && ${RM} mission-locks.json`]) {
    assert.equal(lockTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
  }
});

test("R3-1: a draft_only lock on A holds a cd into the supervision home with an attached redirection, online and offline", posixOnly, async () => {
  const { home, check } = twoRepos("draft_only");
  try {
    await expectAll(check, [
      `cd ${home}>/dev/null && sqlite3 align.db 'DELETE FROM scope_modes'`,
      `cd ${home}>/dev/null && ${RM} mission-locks.json`,
      `${RM} -rf ${home}>/dev/null`,
    ], true);
    await expectAll(check, ["ls>/dev/null", "git status>/dev/null"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-13, R3-32: cd forms Align cannot follow, and redirections inside words --------------------------------------

test("R3-13: popd, pushd +N, cd ~- and cd -, and a CDPATH name leave the folder unknown, so a commit after them is unplaced", () => {
  const A = "/synthetic/r/relay-a";
  const B = "/synthetic/r/relay-b";
  for (const cmd of [
    `cd ${B}; cd ${A}; cd ~-; git commit -m x`,
    `cd ${B}; cd ${A}; cd -; git commit -m x`,
    `popd && git commit -m x`,
    `pushd ${B} && pushd +1 && git commit -m x`,
    `pushd ${B} && pushd +1 && popd && git commit -m x`,
    `CDPATH=/synthetic/r cd relay-b && git commit -m x`,
    `export CDPATH=/synthetic/r; cd relay-b && git commit -m x`,
    `cd ~synthuser && git commit -m x`,
  ]) {
    assert.ok(placed(cmd, A).includes("?:git_main"), cmd);
    assert.ok(!placed(cmd, A).includes(`${A}:git_main`), cmd);
  }
  // Followed as before: a plain cd, `pushd -n` (the folder stays), and a CDPATH line with a ./ name. A popd goes back to
  // the folder a pushd of the same line saved (F1-28): B here, never A.
  assert.ok(placed(`cd ${B} && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(placed(`pushd ${B} && pushd ${A} && popd && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(!placed(`pushd ${B} && pushd ${A} && popd && git commit -m x`, A).includes(`${A}:git_main`));
  assert.deepEqual(placed(`pushd -n ${B} && git commit -m x`, A), [`${A}:git_local`]);
  assert.ok(placed(`CDPATH=/synthetic/r cd ./sub && git commit -m x`, A).includes(`${A}/sub:git_main`));
  // The destructive reader agrees: a deletion after such a cd has no known folder.
  assert.deepEqual(destructiveShell(`pushd ${B} && pushd +1 && ${RM} -rf src`, { ...DCTX, cwd: A, repo_root: A }).map((h) => h.rule), ["rm_recursive_force"]);
});

test("R3-32: a redirection before or attached to a cd target, chdir and a two-operand cd are read as the shell reads them", () => {
  const A = "/synthetic/r/relay-a";
  const B = "/synthetic/r/relay-b";
  assert.ok(placed(`cd 2>/dev/null ${B} && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(placed(`cd ${B}>/dev/null && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(placed(`pushd ${B}>/dev/null && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(placed(`chdir ${B} && git commit -m x`, A).includes(`${B}:git_main`));
  assert.ok(placed(`git -C ${B}>/dev/null commit -m x`, A).includes(`${B}:git_main`));
  // zsh's `cd OLD NEW` substitutes in the folder: unknown.
  assert.ok(placed(`cd relay-a relay-b && git commit -m x`, A).includes("?:git_main"));
  // A writer's path with an attached redirection is the path without it.
  assert.ok(placed(`touch ${B}/src/n.ts>/dev/null`, A).includes(`${B}/src:edit_code`));
  assert.ok(placed(`cp evil.ts ${B}/src/x.ts>/dev/null`, A).includes(`${B}/src:edit_code`));
  assert.ok(placed(`sed -i s/1/2/ ${B}/src/x.ts>/dev/null`, A).includes(`${B}/src:edit_code`));
  assert.ok(placed(`cd 2>/dev/null ${B} && echo x > src/y.ts`, A).includes(`${B}/src:edit_code`));
});

test("R3-13, R3-32: a lock on A holds writes and commits that reach A through these cd forms, online and offline", posixOnly, async () => {
  const design = twoRepos("design_only");
  try {
    const { A, check } = design;
    await expectAll(check, [
      `cd 2>/dev/null ${A} && touch src/n.ts`,
      `cd ${A}>/dev/null && touch src/n.ts`,
      `pushd ${A}>/dev/null && touch src/n.ts`,
      `chdir ${A} && touch src/n.ts`,
      `cp evil.ts ${A}/src/x.ts>/dev/null`,
      `touch ${A}/src/n.ts>/dev/null`,
      `sed -i s/1/2/ ${A}/src/x.ts>/dev/null`,
      `git -C ${A}>/dev/null stash`,
    ], true);
    await expectAll(check, ["touch notes.ts>/dev/null", `cd 2>/dev/null ${design.B} && touch n.ts`], false);
  } finally {
    setGuardVerifier(null);
  }
  const draft = twoRepos("draft_only");
  try {
    const { A, B, check } = draft;
    await expectAll(check, [
      `cd ${A}>/dev/null && git commit -am wip`,
      `chdir ${A} && git commit -am wip`,
      `cd ${A}; cd ${B}; cd ~-; git commit -am wip`,
      `pushd ${A} && pushd ${B} && popd && git commit -am wip`,
      `CDPATH=${path.dirname(A)} cd locked && git commit -am wip`,
      `cd other locked && git commit -am wip`,
    ], true);
    await expectAll(check, [`git commit -am wip`, `pushd -n ${A} && git commit -am wip`], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-29, R3-52: git and gh aliases ------------------------------------------------------------------------------

test("R3-29: a git word that is no git command and a gh word that is no gh command are held as a possible push or send", () => {
  for (const cmd of ["git config alias.p push; git p origin feature-x", "git p origin feature-x", "hub pull-request"]) {
    assert.ok(ops(cmd).includes("public_push:git_alias_or_program"), cmd);
    assert.ok(capsOf(cmd).includes("push"), cmd);
  }
  for (const cmd of ["gh alias set pc 'pr create --title t --body b'; gh pc", "gh pc", "gh -R synth/relay pc", "gh co 12", "gh ext exec synth-ext", "gh extension exec synth-ext"]) {
    assert.ok(ops(cmd).includes("send:gh_alias_or_extension"), cmd);
    assert.ok(capsOf(cmd).includes("send"), cmd);
  }
  // Known commands stay as they were, and an inline alias to a command that only reads is read through.
  for (const cmd of ["git status", "git --version", "gh pr view 12", "gh extension list", "gh help", "git -c alias.p=status p"]) assert.deepEqual(ops(cmd), [], cmd);
  assert.ok(hook("git -c alias.p=push p origin feature-x").includes("public_push:git_push"));
  // The approval boundaries hold them.
  const { db } = tmpDb();
  addBoundary(db, "require_approval_public_push", {}, "approve", "human_cli", MC_T0);
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", MC_T0);
  let now = MC_T0 + MIN;
  for (const cmd of ["git config alias.p push; git p origin feature-x", "gh pc"]) assert.notEqual(boundary(db, cmd, (now += MIN)), "allow", cmd);
  assert.equal(boundary(db, "git status", (now += MIN)), "allow");
});

test("R3-52: a prefix assignment on a shell host or eval, and one in a group or an if body, reach the inner git command", () => {
  for (const cmd of [
    "GIT_CONFIG_PARAMETERS=\"'alias.p=push'\" bash -c 'git p origin feature-x'",
    "P=push bash -c 'git --config-env=alias.p=P p origin feature-x'",
    "P=push eval 'git --config-env=alias.p=P p origin feature-x'",
    "{ P=push; }; git --config-env=alias.p=P p origin feature-x",
    "if true; then P=push; fi; git --config-env=alias.p=P p origin feature-x",
  ]) {
    assert.ok(hook(cmd).includes("public_push:git_push"), cmd);
    assert.ok(capsOf(cmd).includes("push"), cmd);
  }
  // A prefix assignment lasts for its own command only.
  assert.ok(!hook("P=push bash -c 'true'; git --config-env=alias.p=P p").includes("public_push:git_push"));
  assert.ok(!hook("P=status bash -c 'true'; git --config-env=alias.p=P p").includes("public_push:git_push"));
});

// ---- R3-50: a GIT_DIR exported in code that may not run -----------------------------------------------------------

test("R3-50: a GIT_DIR exported in an if branch, a function body or a loop leaves the push's repository unknown", () => {
  for (const cmd of [
    `if false; then export GIT_DIR=${OTHER}/.git; fi; git push origin main`,
    `f() { export GIT_DIR=${OTHER}/.git; }; git push origin main`,
    `function f { export GIT_DIR=${OTHER}/.git; }; git push origin main`,
    `while false; do export GIT_DIR=${OTHER}/.git; done; git push origin main`,
  ]) {
    const [call] = shellOutbound(cmd, REPO, HOME);
    assert.equal(call.operation, "git_push", cmd);
    assert.ok(!call.recipient_or_target?.includes(OTHER), cmd);
    assert.equal((call.args as { cwd?: unknown }).cwd, null, cmd);
  }
  const [branch] = shellOutbound(`if true; then cd ${OTHER}; fi; git push origin main`, REPO, HOME);
  assert.equal((branch.args as { cwd_text?: unknown }).cwd_text, `${REPO} or ${OTHER}`);
  // Still bound: an export that runs, one in a `{ }` group, and a push inside the branch that ran the cd.
  for (const cmd of [`export GIT_DIR=${OTHER}/.git; git push origin main`, `{ export GIT_DIR=${OTHER}/.git; }; git push origin main`, `if cd ${OTHER}; then git push origin main; fi`]) {
    assert.equal(shellOutbound(cmd, REPO, HOME)[0].recipient_or_target, `origin main in ${OTHER}`, cmd);
  }
});

// ---- R3-44, R3-47: arithmetic and nested defaults -----------------------------------------------------------------

test("R3-44: a command substitution in quoted arithmetic is read as a command", () => {
  for (const cmd of [
    `let 'a[$(${RM} -rf ~)]'`,
    `let 'x=$(${RM} -rf ~)'`,
    `[[ 'a[$(${RM} -rf ~)]' -eq 1 ]]`,
    `[[ -v 'a[$(${RM} -rf ~)]' ]]`,
    `declare -i x='a[$(${RM} -rf ~)]'`,
    `printf -v 'a[$(${RM} -rf ~)]' x`,
    `read 'a[\`${RM} -rf ~\`]' <<< x`,
    `(( 'a[$(${RM} -rf ~)]' ))`,
    `for (( i='$(${RM} -rf ~)'; i<1; i++ )); do :; done`,
    `a['$(${RM} -rf ~)']=1`,
    `declare 'a[$(${RM} -rf ~)]=1'`,
    `test -v 'a[$(${RM} -rf ~)]'`,
  ]) {
    assert.ok(nested(cmd).includes(`${RM} -rf ~`), cmd);
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
    assert.ok(capsOf(cmd).includes("destructive"), cmd);
  }
  assert.ok(hook("let 'a[$(git push origin main)]'").includes("public_push:git_push"));
  assert.equal(gateAfter(`let 'a[$(${RM} src/legacy.ts)]'`), "missing");
  assert.ok(lockTamperReason({ kind: "shell", target: `let 'a[$(${RM} ~/.align-local/mission-locks.json)]'` }, { home: `${HOME}/.align-local`, cwd: REPO, userHome: HOME, platform: "linux" }));
  // Quoted text that bash does not evaluate as arithmetic stays text.
  for (const cmd of [`echo 'a[$(${RM} -rf ~)]'`, `declare x='$(${RM} -rf ~)'`, `x='$(${RM} -rf ~)'`, "(( x = 1 + 2 ))", `printf 'a[$(${RM} -rf ~)]'`,
    `[[ $x == 'a[$(${RM} -rf ~)]' ]]`, `declare 'a[1]=$(${RM} -rf ~)'`, `a[1]='$(${RM} -rf ~)'`]) {
    assert.deepEqual(nested(cmd), [], cmd);
    assert.deepEqual(hits(cmd), [], cmd);
  }
});

test("R3-47: nested ${...} defaults with no substitution in them are not too deep to read", () => {
  for (const cmd of ['echo "${A:-${B:-${C:-${D:-${E:-x}}}}}"', 'echo "${A:-${B:-${C:-${D:-${E:-${F:-x}}}}}}"']) {
    assert.deepEqual(hits(cmd), [], cmd);
    assert.ok(!capsOf(cmd).includes("destructive"), cmd);
  }
  // A substitution inside them still runs, and is still read.
  assert.deepEqual(hits(`echo "\${x:-$(${RM} -rf ~)}"`), ["rm_recursive_force(~)"]);
  assert.deepEqual(hits(`echo "\${x:-\${ ${RM} -rf ~; }}"`), ["rm_recursive_force(~)"]);
  assert.equal(hits(`echo "\${A:-\${B:-\${C:-\${D:-\${E:-$(${RM} -rf ~)}}}}}"`).length, 1);
});

// ---- R3-51: writers outside the tables ----------------------------------------------------------------------------

test("R3-51: programs that fetch, copy, extract or rewrite into a file named on the line count as writes", () => {
  const writers = [
    "scp synth-host:/x src/a.ts",
    "sftp synth-host:/x src/a.ts",
    "aws s3 cp s3://synth-bucket/a.ts src/a.ts",
    "aws --profile synth s3 sync s3://synth-bucket/ src/",
    "gsutil -m cp gs://synth-bucket/a.ts src/a.ts",
    "gcloud storage cp gs://synth-bucket/a.ts src/a.ts",
    "docker cp synthbox:/a.ts src/a.ts",
    "kubectl cp synthpod:/a.ts src/a.ts",
    "gh release download v1 -O src/a.ts",
    "gh run download 5 -D src",
    "tar -cf src/a.ts docs",
    "zip src/a.ts docs/x",
    "script -q src/a.ts true",
    "unzstd src/a.ts.zst",
    "7z x src/a.7z",
    "bsdtar -xf a.tar",
    "unar a.rar",
    "pax -r -f a.pax",
    "cpio -i",
    "shuf -o src/a.ts in.txt",
    "gpg -o src/a.ts -d x.gpg",
    "mkfifo src/p",
    "fastmod a b",
    "comby -i a b .ts",
    "ast-grep -p a -r b -U",
  ];
  for (const cmd of writers) {
    assert.ok(capsOf(cmd).includes("edit_code"), cmd);
    assert.equal(gateAfter(cmd), "missing", cmd);
  }
  // Uploads, listings and runs that write to stdout write nothing here.
  for (const cmd of ["scp src/a.ts synth-host:/x", "aws s3 cp src/a.ts s3://synth-bucket/a.ts", "aws s3 ls s3://synth-bucket", "kubectl cp src/a.ts ns/synthpod:/a.ts",
    "gh release view v1", "tar -tf a.tar", "tar -cf - docs", "gpg -d x.gpg", "7z l a.7z", "shuf in.txt", "comby a b .ts", "ast-grep -p a"]) {
    assert.deepEqual(capsOf(cmd), /^(?:scp|aws s3 cp)/.test(cmd) ? ["run_local", "send"] : ["run_local"], cmd);
    assert.equal(gateAfter(cmd), "pass", cmd);
  }
});

test("R3-51: a design_only lock on A holds these writes into A, online and offline", posixOnly, async () => {
  const { A, check } = twoRepos("design_only");
  try {
    await expectAll(check, [
      `scp synth-host:/x ${A}/src/a.ts`,
      `aws s3 cp s3://synth-bucket/a.ts ${A}/src/a.ts`,
      `docker cp synthbox:/a.ts ${A}/src/a.ts`,
      `gh release download v1 -O ${A}/src/a.ts`,
      `shuf -o ${A}/src/a.ts in.txt`,
      `7z x evil.7z -o${A}`,
      `cd ${A} && fastmod a b`,
    ], true);
    await expectAll(check, ["scp synth-host:/x notes.ts", `scp ${A}/src/x.ts synth-host:/x`], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-53: compound producers of a pipe --------------------------------------------------------------------------

test("R3-53: what the commands of a group, a subshell, an if or a loop write together is read by the command after the pipe", () => {
  for (const cmd of [
    "{ echo 'DROP'; echo 'TABLE users;'; } | sqlite3 app.db",
    "{ printf 'DR'; printf 'OP TABLE users;'; } | sqlite3 app.db",
    "{ echo -n 'DR'; echo 'OP TABLE users;'; } | sqlite3 app.db",
    "( echo 'DROP'; echo 'TABLE users;' ) | sqlite3 app.db",
    "( printf 'DR'; printf 'OP TABLE users;' ) | sqlite3 app.db",
    "if true; then echo 'DROP TABLE users;'; fi | sqlite3 app.db",
    "for x in 1; do echo 'DROP TABLE users;'; done | sqlite3 app.db",
    "while true; do echo 'DROP TABLE users;'; done | sqlite3 app.db",
  ]) assert.deepEqual(hits(cmd), ["sqlite_drop_table(app.db)"], cmd);
  for (const cmd of [`(printf '${RM} -rf '; printf '~') | sh`, `( echo '${RM} -rf ~' ) | sh`, `if true; then echo '${RM} -rf ~'; fi | sh`, `for x in 1; do printf '${RM} -rf '; printf '~'; done | bash`]) {
    assert.ok(nested(cmd).includes(`${RM} -rf ~`), cmd);
    assert.deepEqual(hits(cmd), ["rm_recursive_force(~)"], cmd);
  }
  // Statements that drop nothing, and a producer before a `;` rather than the pipe.
  for (const cmd of ["{ echo 'SELECT 1'; echo 'FROM t;'; } | sqlite3 app.db", "( echo 'SELECT 1;' ) | sqlite3 app.db", "echo 'DROP'; echo 'TABLE t;' | sqlite3 app.db"]) {
    assert.deepEqual(hits(cmd), [], cmd);
  }
  assert.deepEqual(nested("(echo a); echo b | sh"), ["b"]);
  // splitOps marks the parentheses around a segment for the destructive reader.
  assert.deepEqual(splitOps("( echo a; echo b ) | sqlite3 x").map((p) => [p.seg, p.open ?? 0, p.close ?? 0]), [["echo a", 1, 0], ["echo b", 0, 1], ["sqlite3 x", 0, 0]]);
});
