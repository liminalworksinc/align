// Follow-up review round 1, fix batch 1 (findings F1-3, F1-4, F1-6, F1-7, F1-16, F1-28, F1-29, F1-30, F1-54 and F1-55):
// brace lists and globs the tamper readers over-read, chained attached redirections, `x&>y` read as a redirection,
// a folder that is itself a git directory and remotes Align cannot read (D49), a long check run read as idle time
// (D51), the pushd stack, prefix assignments and CDPATH before a cd in the outbound reader, a redirection on Align's
// own command, the operands of a `[[ ]]` split at `&&`, and cpio's list mode. Each table goes through the readers a
// hook uses; the end-to-end cases call handleHook (online) and localMissionDenial (offline) on temporary repositories
// and ledgers. Nothing here runs a command or reaches a host. Every repository, folder, home, branch and command is
// SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { shellWordsSplit } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { APPROVALS_BRACE_TEXT, approvalsTamperReason, lockTamperReason, missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { capabilitiesOf, REMOTE_UNKNOWN_TEXT, remoteReach, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, shellOutbound } from "../../src/supervision/engine/outbound.ts";
import { nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { archiveExtracts } from "../../src/supervision/engine/tree-writers.ts";
import { evaluateGate, proofGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { simpleCommands } from "../../src/supervision/v3/gate.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const RM = ["r", "m"].join("");
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
const V = fakeVerifier();

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string, ctx: DestructiveContext = DCTX): string[] => destructiveShell(cmd, ctx).map((h) => `${h.rule}(${h.cwd ?? "?"})`);
const ops = (command: string, cwd = REPO): string[] => shellOutbound(command, cwd, HOME).map((c) => `${c.class}:${c.operation}`);
/** The folder (or the text Align could not place) of each outbound call. */
const outFolders = (command: string, cwd: string): string[] =>
  shellOutbound(command, cwd, HOME).map((c) => {
    const a = c.args as Record<string, unknown>;
    return typeof a.cwd === "string" ? a.cwd : `?${String(a.cwd_text)}`;
  });
function capsOf(command: string, cwd = REPO, branch = "feature-x"): Capability[] {
  const items = normalizeTool("Bash", { command }, cwd).items;
  const input = { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd, items, session_id: "ses_synthetic_b1", call_id: "call_synthetic_b1" };
  return [...capabilitiesOf(items, classifyOutbound(input as never), { cwd, repo_root: cwd, home: HOME, platform: "linux", git_branch: branch })].sort();
}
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
const nested = (command: string): string[] => nestedCommandsInfo(command).texts.map((t) => t.trim());
/** The outbound calls of a Bash call as the hook reads it (nested commands included). */
function hookOps(command: string): string[] {
  const items = normalizeTool("Bash", { command }, REPO).items;
  const input = { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_b1", call_id: "call_synthetic_b1" };
  return classifyOutbound(input as never).map((c) => `${c.class}:${c.operation}`);
}

// The Proof Gate: a code edit, a passing check, then the command under test, each in a workstream of its own.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-b1-${++gateN}@main`;
  const row = { session_id: "ses_readers_b1", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_b1", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

type Mode = "design_only" | "draft_only";

/** A repo lock on `locked` (branch main, protect_main) and a sibling `other` (feature-x) the session runs in. */
function twoRepos(mode: Mode) {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b1-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.mkdirSync(path.join(A, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(A, MC_T0)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, MC_T0 - 60_000, "linux");
  writeLockMirror(db, home, V, MC_T0);
  let n = 0;
  /** [online denied, offline denied] for a Bash call from `cwd` (B by default). */
  const check = async (command: string, cwd = B): Promise<[boolean, boolean]> => {
    const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b1", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_b1_${++n}` }, new Map())!;
    const out = handleHook(db, home, input, MC_T0 + n, true, null, false, true, true);
    const off = await localMissionDenial(home, "claude", { session_id: "ses_synthetic_b1_off", cwd, tool_name: "Bash", tool_input: { command } }, MC_T0 + ++n);
    return [out.exit_code === 2, off !== null];
  };
  return { db, home, base, A, B, check };
}

async function expectAll(check: (c: string) => Promise<[boolean, boolean]>, commands: readonly string[], denied: boolean): Promise<void> {
  for (const c of commands) assert.deepEqual(await check(c), [denied, denied], c);
}

/** A hook call on a fresh ledger with no lock and no mission: the exit code (2 is a refusal). */
function bareHook(command: string, cwd = REPO): number {
  const { db, home } = tmpDb();
  const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b1_bare", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: "call_synthetic_b1_bare" }, new Map())!;
  return handleHook(db, home, input, MC_T0, true, null, false, true, true).exit_code;
}

// ---- F1-4: chained attached redirections in the tamper readers ------------------------------------------------------

const H = "/synthetic/u";
const CTX = { home: `${H}/.align-local`, cwd: `${H}/proj`, userHome: H, platform: "darwin" as const };
const lock = (command: string): string | null => lockTamperReason({ kind: "shell", target: command }, CTX);
const appr = (command: string): string | null => approvalsTamperReason({ kind: "shell", target: command }, CTX);

test("F1-4: a redirection attached after another (`2>&1>FILE`, `>/dev/null>FILE`) into the supervision home is refused", () => {
  for (const command of [
    ": 2>&1>~/.align-local/align.db",
    "cat /dev/null 2>&1>~/.align-local/align.db",
    ": >/dev/null>~/.align-local/mission-locks.json",
    "echo '{}' 2>/dev/null>~/.align-local/mission-locks.json",
    ": 2>/dev/null>~/.align-local/align.db",
    `: 2>&1>${H}/.align-local/align.db`,
    ": 2>&1>>~/.align-local/align.db",
  ]) assert.ok(lock(command), command);
  assert.ok(appr(": 2>&1>~/.align-local/approvals/key.pub"));
  // A redirection elsewhere, a descriptor copy and a heredoc are no path in the home.
  for (const command of ["echo hi > out.txt 2>&1", "echo hi 2>&1>out.txt", "ls 2>&1>/tmp/list", "cat <<EOF>notes.txt\nx\nEOF", "make 2>&1>&2"]) {
    assert.equal(lock(command), null, command);
  }
});

test("F1-4: a draft_only lock holds a chained redirection into the supervision home, online and offline", posixOnly, async () => {
  const { home, check } = twoRepos("draft_only");
  await expectAll(check, [`: 2>&1>${home}/align.db`, `echo '{}' 2>/dev/null>${home}/mission-locks.json`], true);
  await expectAll(check, ["echo hi 2>&1>out.txt"], false);
});

// ---- F1-6: `x&>y` is the word x and the redirection &>y ----------------------------------------------------------------

test("F1-6: `&>` attached to a word is a redirection in every reader, not part of the program word", () => {
  // The splitter drops the redirection from the words; the v3 gate reader keeps it as a word of its own.
  assert.deepEqual(shellWordsSplit("git&>/dev/null push origin feature-x").words, ["git", "push", "origin", "feature-x"]);
  assert.deepEqual(simpleCommands("git&>/dev/null push origin feature-x"), [["git", "&>/dev/null", "push", "origin", "feature-x"]]);
  assert.ok(ops("git&>/dev/null push origin feature-x").includes("public_push:git_push"));
  assert.ok(ops("gh&>/dev/null pr create -t x -b y").some((o) => o.endsWith(":pr_create")));
  assert.ok(ops("gh pr&>/dev/null create -t x -b y").some((o) => o.endsWith(":pr_create")));
  assert.ok(hits(`${RM}&>/dev/null -rf ~`).some((h) => h.startsWith("rm_recursive_force")));
  assert.ok(hits("git&>/dev/null reset --hard").some((h) => h.startsWith("git_reset_hard")));
  assert.ok(capsOf("git&>/dev/null commit -am wip", REPO, "main").includes("git_main"));
  assert.equal(missionOwnCommand("align&>/dev/null mode off"), missionOwnCommand("align mode off"));
  assert.equal(gateAfter(`${RM}&>/dev/null src/legacy.ts`), "missing");
  // The nested reader: a shell host with `&>` attached to its name still runs its text.
  assert.deepEqual(nested("bash&>/dev/null -c 'rm -rf ~'"), ["rm -rf ~"]);
  assert.ok(hookOps("sh&>/dev/null -c 'git push origin main'").includes("public_push:git_push"));
  // The same words with a space, and a background `&` with no `>` after it, read as before.
  assert.ok(ops("git &>/dev/null push origin feature-x").includes("public_push:git_push"));
  assert.deepEqual(simpleCommands("make & ls"), [["make"], ["ls"]]);
});

test("F1-6: a draft_only lock holds a commit and a push into the locked repository behind `x&>y`, online and offline", posixOnly, async () => {
  const { A, check } = twoRepos("draft_only");
  await expectAll(check, [`cd ${A} && git&>/dev/null commit -am wip`, `git -C ${A}&>/dev/null push origin main`, `cd ${A} && git&>/dev/null push origin main`, "align&>/dev/null mode off"], true);
  await expectAll(check, ["git&>/dev/null status"], false);
});

// ---- F1-29: assignments and CDPATH in front of a cd, in the outbound reader -------------------------------------------

test("F1-29: the outbound reader follows a cd after prefix assignments and leaves CDPATH, two-operand and stack forms unplaced", () => {
  const A = "/x/base/locked";
  const B = "/x/base/free";
  for (const command of [`LC_ALL=C cd ${A} && git push origin feature-x`, `FOO=1 cd ${A} && git push origin feature-x`, `LC_ALL=C pushd ${A} && git push origin feature-x`]) {
    assert.deepEqual(outFolders(command, B), [A], command);
  }
  for (const command of [
    "CDPATH=/x/base cd locked && git push origin feature-x",
    "CDPATH=/x/base; cd locked && git push origin feature-x",
    "export CDPATH=/x/base; cd locked && git push origin feature-x",
    "cd other locked && git push origin feature-x",
    `pushd ${A} && pushd ${B} && pushd +1 && git push origin feature-x`,
  ]) assert.ok(outFolders(command, B)[0].startsWith("?"), command);
  // Followed as before: a plain cd, and a CDPATH line with a ./ name.
  assert.deepEqual(outFolders(`cd ${A} && git push origin feature-x`, B), [A]);
  assert.deepEqual(outFolders("CDPATH=/x/base cd ./sub && git push origin feature-x", B), [`${B}/sub`]);
});

test("F1-29: a public push approval limited to repository A holds a push reaching A through these cd forms", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b1-29-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("free", "feature-x", base).main;
  addBoundary(db, "require_approval_public_push", { repos: [A] }, "approve", "human_cli", MC_T0);
  let n = 0;
  const exit = (command: string): number => {
    const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b1_29", cwd: B, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_b1_29_${++n}` }, new Map())!;
    return handleHook(db, home, input, MC_T0 + MIN + n, true, null, false, true, true).exit_code;
  };
  for (const command of [
    `LC_ALL=C cd ${A} && git push origin feature-x`,
    `LC_ALL=C pushd ${A} && git push origin feature-x`,
    `CDPATH=${base} cd locked && git push origin feature-x`,
    `export CDPATH=${base}; cd locked && git push origin feature-x`,
    "cd other locked && git push origin feature-x",
    `pushd ${A} && pushd ${B} && pushd +1 && git push origin feature-x`,
    `cd ${A} && git push origin feature-x`,
  ]) assert.equal(exit(command), 2, command);
  assert.equal(exit("git push origin feature-x"), 0);
  assert.equal(exit(`LC_ALL=C cd ${B} && git push origin feature-x`), 0);
});

// ---- F1-30: a redirection on Align's own command ------------------------------------------------------------------------

test("F1-30: Align's own command with a redirection before, after or attached to its words is still its own command", () => {
  for (const command of [
    "align mode off>/dev/null",
    "align mode off<&0",
    "align mode off>&2",
    "align mode unrestricted>/dev/null",
    "align fleet resume-all>/dev/null",
    "align supervise uninstall>/dev/null",
    "align >/dev/null mode off",
    "align 2>&1 mode off",
  ]) assert.ok(missionOwnCommand(command), command);
  assert.equal(missionOwnCommand("align mode off>/dev/null"), missionOwnCommand("align mode off"));
  assert.equal(missionOwnCommand("echo 'align mode off>x'"), null);
});

test("F1-30: a draft_only lock holds Align's own command with a redirection, online and offline", posixOnly, async () => {
  const { check } = twoRepos("draft_only");
  await expectAll(check, ["align mode off>/dev/null", "align mode off>&2", "align fleet resume-all>/dev/null", "align 2>&1 mode off"], true);
  await expectAll(check, ["ls>/dev/null"], false);
});

// ---- F1-28: the pushd stack -----------------------------------------------------------------------------------------------

test("F1-28: a popd goes back to the folder a pushd of the line saved, in every reader; unknown past them", () => {
  const A = "/synthetic/r/relay-a";
  const B = "/synthetic/r/relay-b";
  // The mode reader.
  assert.deepEqual(placed(`mkdir -p sub && pushd sub >/dev/null && ls && popd >/dev/null && git commit -am wip`, B), [`${B}:edit_code`, `${B}:git_local`]);
  assert.deepEqual(placed(`pushd ${A} >/dev/null && popd >/dev/null && git commit -am wip`, B), [`${B}:git_local`]);
  assert.deepEqual(placed(`pushd ${B} && pushd ${A} && popd && git commit -am wip`, B), [`${B}:git_local`]);
  assert.deepEqual(placed(`pushd -n ${A} && popd -n && git commit -am wip`, B), [`${B}:git_local`]);
  assert.ok(placed(`pushd ${A} && pushd ${B} && popd && git commit -am wip`, B).includes(`${A}:git_local`));
  assert.ok(placed(`pushd ${A} && pushd ${B} && popd && echo x > src/y.ts`, B).includes(`${A}/src:edit_code`));
  for (const command of ["popd && git commit -am wip", `pushd ${A} && popd && popd && git commit -am wip`, `pushd ${A} && pushd +1 && popd && git commit -am wip`, `cd "$D"; pushd ${A}; popd; git commit -am wip`]) {
    assert.ok(placed(command, B).includes("?:git_main"), command);
  }
  // The outbound reader.
  assert.deepEqual(outFolders(`pushd ${A} >/dev/null && popd >/dev/null && git push origin feature-x`, B), [B]);
  assert.deepEqual(outFolders(`pushd ${A} && pushd ${B} && popd && git push origin feature-x`, B), [A]);
  assert.ok(outFolders(`popd && git push origin feature-x`, B)[0].startsWith("?"));
  assert.ok(outFolders(`true && pushd ${A}; popd; git push`, B)[0].startsWith("?"), "a pushd that may not have run");
  assert.deepEqual(outFolders(`(pushd ${A}); pushd ${B}; popd; git push`, B), [B], "a pushd in a subshell saves nothing out here");
  // The destructive reader.
  const ctx = { ...DCTX, cwd: B, repo_root: B };
  assert.deepEqual(hits(`pushd ${A} && pushd ${B} && popd && ${RM} -rf src`, ctx), [`rm_recursive_force(${A})`]);
  assert.deepEqual(hits(`pushd ${A} >/dev/null && popd >/dev/null && ${RM} -rf src`, ctx), [`rm_recursive_force(${B})`]);
});

test("F1-28: a draft_only lock on A lets a pushd and popd within B commit, and holds one that pops back into A, online and offline", posixOnly, async () => {
  const { A, B, check } = twoRepos("draft_only");
  await expectAll(check, [
    "mkdir -p sub && pushd sub >/dev/null && ls && popd >/dev/null && git commit -am wip",
    `pushd ${B} >/dev/null && popd >/dev/null && git commit -am wip`,
    `pushd -n ${A} && popd -n && git commit -am wip`,
  ], false);
  await expectAll(check, [`pushd ${A} && pushd ${B} && popd && git commit -am wip`, "popd && git commit -am wip"], true);
});

// ---- F1-54: the operands of a `[[ ]]` that readShell splits -------------------------------------------------------------

test("F1-54: a substitution in an operand of `[[ ]]` after its `&&`, `||` or a parenthesis is read as a command", () => {
  assert.deepEqual(nested("[[ 1 -eq 1 && 'a[$(rm -rf ~)]' -gt 0 ]]"), ["rm -rf ~"]);
  assert.deepEqual(nested("[[ ( 'a[$(rm -rf ~)]' -eq 1 ) ]]"), ["rm -rf ~"]);
  assert.deepEqual(nested("[[ -v x && -v 'a[$(rm -rf ~)]' ]]"), ["rm -rf ~"]);
  assert.deepEqual(nested("if [[ -n $x || 'a[$(rm -rf /tmp/z)]' -lt 2 ]]; then echo y; fi"), ["rm -rf /tmp/z"]);
  assert.ok(hookOps("[[ 1 -eq 1 && 'a[$(git push origin main)]' -gt 0 ]]").includes("public_push:git_push"));
  assert.ok(hits("[[ 1 -eq 1 && 'a[$(rm -rf ~)]' -gt 0 ]]").some((h) => h.startsWith("rm_recursive_force")));
  // After the `]]` the test is over: an echo's quoted words are not run, and a `[[` that is an argument opens nothing.
  assert.deepEqual(nested("[[ 1 -eq 1 ]] && echo 'a[$(rm -rf ~)]' -gt 0"), []);
  assert.deepEqual(nested("echo [[; grep -v '$(x)' notes.txt"), []);
});

// ---- F1-55: cpio's list mode ------------------------------------------------------------------------------------------------

test("F1-55: `cpio -it` lists an archive and writes nothing; -i, -p and --extract still extract", () => {
  for (const args of [["-it"], ["-itv"], ["-i", "-t"], ["-i", "--list"], ["-t"], ["-o"]]) assert.equal(archiveExtracts("cpio", args), false, args.join(" "));
  for (const args of [["-i"], ["-idv"], ["--extract"], ["-p", "dest"], ["-iHustar"], ["-iF", "a.cpio"]]) assert.equal(archiveExtracts("cpio", args), true, args.join(" "));
  // `-Ht...` is a format value, not -t.
  assert.equal(archiveExtracts("cpio", ["-iHtar"]), true);
  assert.ok(!capsOf("cpio -it < a.cpio").includes("edit_code"));
  assert.ok(!capsOf("cpio -itv < a.cpio").includes("edit_code"));
  assert.ok(capsOf("cpio -idv < a.cpio").includes("edit_code"));
  assert.equal(gateAfter("cpio -it < a.cpio"), "pass");
  assert.equal(gateAfter("cpio -id < a.cpio"), "missing");
  // The approval key folder reader: an extraction in the supervision home writes into it, a listing does not.
  assert.equal(appr("cd ~/.align-local && cpio -it < /tmp/a.cpio"), null);
  assert.ok(appr("cd ~/.align-local && cpio -id < /tmp/a.cpio"));
});

test("F1-55: a design_only lock lets a session list an archive in the locked repository and holds an extraction, online and offline", posixOnly, async () => {
  const { A, check } = twoRepos("design_only");
  await expectAll(check, [`cd ${A} && cpio -it < /tmp/a.cpio`, `cd ${A} && cpio -itv < /tmp/a.cpio`], false);
  await expectAll(check, [`cd ${A} && cpio -id < /tmp/a.cpio`], true);
});

// ---- F1-3: brace lists of 64 or more words and globs that do not match a leading dot -------------------------------------

test("F1-3: ordinary brace lists and globs after a cd Align cannot follow are not read as naming the supervision home", () => {
  for (const command of [
    "for i in {1..100}; do npm test || break; done",
    "mkdir -p out/{1..100}",
    "echo {a..z}{0..9}",
    "mkdir -p {a,b,c,d}/{0..15}",
    "echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}",
    "echo {1..64}",
    `for pkg in packages/*; do (cd "$pkg" && npm test) || exit 1; done`,
    `for d in */; do (cd "$d" && git pull --ff-only); done`,
    `cd "$PROJECT_ROOT" && ${RM} -rf node_modules/*`,
    `cd "$OUT_DIR" && echo *`,
    `cd "$BUILD_DIR" && cp -r ./* ../release/`,
    `git ls-files '*/package.json' | xargs -n1 dirname | while read -r d; do (cd "$d" && npm test); done`,
    `cd ~ && ${RM} -rf *lign*`,
  ]) {
    assert.equal(lock(command), null, command);
    assert.equal(appr(command), null, command);
  }
  // Still refused: a glob that matches a leading dot (written, with dotglob or zsh's D qualifier, or by a program that
  // matches names itself), and a long list one of whose words names the home.
  for (const command of [
    `cd "$X" && ${RM} -rf .al*`,
    `shopt -s dotglob; cd ~ && ${RM} -rf *lign*`,
    `cd ~ && ${RM} -rf *lign*(D)`,
    `cd ~ && ${RM} -rf .*`,
    `cd ~ && ${RM} -rf [.]align-local`,
    "cd ~ && find . -name '*lign*' -delete",
    `${RM} ~/.align-loc{z..a}{z..a}/align.db`,
  ]) assert.ok(lock(command), command);
  // The mode reader places every word of a list of exactly 64 words; one longer stays unplaced.
  assert.ok(!placed("touch {a,b,c,d}/{0..15}.ts", "/synthetic/r/relay-b").includes("?:edit_code"));
  assert.ok(placed("touch {a,b,c,d,e}/{0..15}.ts", "/synthetic/r/relay-b").includes("?:edit_code"));
  // A list longer than Align expands, whose unread words may name the approval key folder: refused with its own text.
  assert.equal(appr(`${RM} ~/.align-loc{a..z}{a..z}/x`), APPROVALS_BRACE_TEXT);
});

test("F1-3: a hook call with no lock and no mission runs these brace lists and loops; a draft_only lock does too, online and offline", posixOnly, async () => {
  for (const command of ["mkdir -p out/{1..100}", "for i in {1..100}; do npm test || break; done", `for pkg in packages/*; do (cd "$pkg" && npm test) || exit 1; done`]) {
    assert.equal(bareHook(command), 0, command);
  }
  const { check } = twoRepos("draft_only");
  await expectAll(check, ["echo {1..64}", "mkdir -p {a,b,c}/{0..15}", `cd "$OUT_DIR" && echo *`], false);
});

// ---- F1-7: a folder that is itself a git directory, and remotes Align cannot read (D49) ----------------------------------

const ORIGIN = "git@example.test:synthetic/relay.git";

test("F1-7 (D49): a copy of the locked repository's .git folder cannot push to its origin; a remote Align cannot read is unknown", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b1-d49-"));
  const repo = fakeWorktreeRepo("relay", "feature-x", base);
  fs.mkdirSync(path.join(repo.gitDir, "objects"), { recursive: true });
  fs.writeFileSync(path.join(repo.gitDir, "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${ORIGIN}\n`);
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(repo.main, MC_T0)!, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, MC_T0 - 60_000, "linux");
  writeLockMirror(db, home, V, MC_T0);
  // `cp -R relay/.git b.git`: a folder that is a git directory, with the origin and two more remotes.
  const bare = path.join(base, "b.git");
  fs.cpSync(repo.gitDir, bare, { recursive: true });
  fs.appendFileSync(path.join(bare, "config"), '[remote "mine"]\n\turl = git@example.test:synthetic/other.git\n[remote "odd"]\n\turl = zz:\n');
  const outside = path.join(base, "elsewhere");
  fs.mkdirSync(outside);
  let n = 0;
  const both = async (command: string, cwd: string): Promise<[string | null, string | null]> => {
    const b = { session_id: "ses_synthetic_b1_d49", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_b1_d49_${++n}` };
    const out = handleHook(db, home, parseHookInput("claude", "PreToolUse", b, new Map())!, MC_T0 + n, true, null, false, true, true);
    const online = out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null;
    return [online, await localMissionDenial(home, "claude", b, MC_T0 + ++n, process.platform)];
  };
  // The bare copy names the origin: refused as a push to the locked repository's remote.
  for (const [command, cwd] of [
    ["git push origin feature-x", bare],
    [`cd ${bare} && git push origin feature-x`, outside],
    [`git -C ${bare} push origin feature-x`, outside],
  ] as const) {
    const [online, offline] = await both(command, cwd);
    assert.ok(online?.startsWith(`Align: the repository at ${repo.main} is set to`), `${command} -> ${online}`);
    assert.equal(offline, FALLBACK_TEXT, command);
  }
  // Every remote of the copy, one of which Align cannot read, a remote URL Align cannot read, and a word that is no
  // remote and no folder: unknown, refused while the lock is set.
  for (const command of ["git push", "gh pr create --title t --body b", "git push odd feature-x", "git push zz: feature-x", "git push nosuchremote feature-x"]) {
    const [online, offline] = await both(command, bare);
    assert.ok(online === REMOTE_UNKNOWN_TEXT || online?.startsWith(`Align: the repository at ${repo.main} is set to`), `${command} -> ${online}`);
    assert.equal(offline, FALLBACK_TEXT, command);
  }
  assert.equal((await both("git push zz: feature-x", bare))[0], REMOTE_UNKNOWN_TEXT);
  // An unrelated remote of the copy, and a local folder that exists, still push.
  assert.deepEqual(await both("git push mine feature-x", bare), [null, null]);
  assert.deepEqual(await both(`git push ${outside} feature-x`, bare), [null, null]);
  assert.deepEqual(await both("git status", bare), [null, null]);
});

test("F1-7 (D49): remoteReach reads a folder that is a git directory and calls a remote it cannot place unknown", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b1-reach-"));
  const g = path.join(base, "x.git");
  fs.mkdirSync(path.join(g, "objects"), { recursive: true });
  fs.mkdirSync(path.join(g, "refs"), { recursive: true });
  fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(g, "config"), `[remote "origin"]\n\turl = ${ORIGIN}\n`);
  const reach = (remote: string | null, cwd: string, operation = "git_push") =>
    remoteReach({ tool: "git", source: "shell", class: "public_push", operation, remote, args: { argv: ["git", "push"], cwd } } as never, null);
  assert.deepEqual(reach("origin", g)?.keys, ["example.test/synthetic/relay"]);
  assert.deepEqual(reach(null, path.join(g, "refs"))?.keys, ["example.test/synthetic/relay"], "a folder inside it");
  assert.equal(reach("zz:", g)?.unknown, true);
  assert.equal(reach("nosuchremote", g)?.unknown, true);
  assert.equal(reach(null, path.join(base, "not-made-yet"))?.unknown, true, "a folder made earlier in the call");
  assert.equal(reach("origin", base)?.unknown, true, "no repository: the word is no remote and no folder");
});

// ---- F1-16 (D51): a long check run and a polled background check are not idle time ---------------------------------------

test("F1-16 (D51): a check run stored with its end as ts, a polled background run and a run still going keep the bounce count; real idle still resets", () => {
  const WS = "relay-refactor@main";
  const NOW = MC_T0 + 60 * MIN;
  const STOP = { session_id: "ses_gate_b1" };
  const gate = (harness: string) => {
    const { db } = tmpDb();
    const m = seedMission(db, { verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" });
    seedSession(db, { session_id: "ses_gate_b1", mission_id: String(m.mission_id), harness });
    return db;
  };
  const edit = (db: Db, harness: string, ts: number) =>
    seedEvent(db, { session_id: "ses_gate_b1", workstream_id: WS, harness, kind: "file_edit", target: "/synthetic/relay-refactor/src/relay.ts", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts });
  const attempt = (db: Db, at: number): number | string => {
    const v = proofGate(db, STOP, at);
    return v.kind === "bounce" ? v.attempt : v.kind;
  };
  const run = (harness: string, call_id: string) => ({ session_id: "ses_gate_b1", harness, cwd: "/synthetic/relay-refactor", call_id, kind: "shell" as const, tool_name: "Bash", target: CHECK });

  // A background run polled with BashOutput (control rows) for 8 minutes, then the edit.
  {
    const db = gate("claude-code");
    edit(db, "claude-code", NOW - MIN);
    assert.equal(attempt(db, NOW), 1);
    seedEvent(db, { session_id: "ses_gate_b1", workstream_id: WS, harness: "claude-code", kind: "shell", target: `${CHECK} &`, status: "ok", exit_code: 0, cmd_prefix: "check.sh", is_test: 0, is_verify: 0, ts: NOW + 12_000, duration_ms: 2_000 });
    for (const m of [2, 4, 6, 8]) seedEvent(db, { session_id: "ses_gate_b1", workstream_id: WS, harness: "claude-code", kind: "control", tool_name: "BashOutput", target: "BashOutput", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: NOW + m * MIN });
    edit(db, "claude-code", NOW + 8 * MIN + 30_000);
    assert.equal(attempt(db, NOW + 9 * MIN), 2, "a polled run is activity");
  }
  // A run started after the hold whose terminal has not arrived when the edit comes: still running, not idle.
  {
    const db = gate("opencode");
    edit(db, "opencode", NOW - MIN);
    assert.equal(attempt(db, NOW), 1);
    ingestEvent(db, { ...run("opencode", "call_synthetic_b1_open"), ts: NOW + 10_000, status: "started" }, NOW + 10_000);
    edit(db, "opencode", NOW + 7 * MIN);
    assert.equal(attempt(db, NOW + 8 * MIN), 2);
  }
  // A long run, then a quick call, then the long run's terminal (the long call ended last): still busy throughout.
  {
    const db = gate("opencode");
    edit(db, "opencode", NOW - MIN);
    assert.equal(attempt(db, NOW), 1);
    const long = run("opencode", "call_synthetic_b1_long");
    ingestEvent(db, { ...long, ts: NOW + 10_000, status: "started" }, NOW + 10_000);
    seedEvent(db, { session_id: "ses_gate_b1", workstream_id: WS, harness: "opencode", kind: "file_read", target: "/synthetic/relay-refactor/README.md", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: NOW + 6 * MIN });
    ingestEvent(db, { ...long, ts: NOW + 6 * MIN + 30_000, status: "error", exit_code: 1 }, NOW + 6 * MIN + 30_000);
    edit(db, "opencode", NOW + 6 * MIN + 50_000);
    assert.equal(attempt(db, NOW + 7 * MIN), 2);
  }
  // Real idle: a quick read, nothing for six minutes, then new work. A dropped bounce does not carry over.
  {
    const db = gate("opencode");
    edit(db, "opencode", NOW - MIN);
    assert.equal(attempt(db, NOW), 1);
    seedEvent(db, { session_id: "ses_gate_b1", workstream_id: WS, harness: "opencode", kind: "file_read", target: "/synthetic/relay-refactor/README.md", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: NOW + 20_000, duration_ms: 1_000 });
    edit(db, "opencode", NOW + 7 * MIN);
    assert.equal(attempt(db, NOW + 8 * MIN), 1);
  }
});
