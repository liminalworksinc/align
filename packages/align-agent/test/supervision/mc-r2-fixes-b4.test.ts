// Final review round 2, fix batch 4: links into a locked repository (R2-22 `link` and a write through a hard link,
// R2-23 a relative `ln -s` made in the same call), the approval key folder guard read without its literal prefilter
// (R2-37), writes into a temp folder itself (R2-38), the On a Call check after a quoted assignment (R2-45), a mail reply
// by message id (R2-49), Windows lines read the cmd.exe and PowerShell way and their file writers (R2-15), pwsh
// -CommandWithArgs and cmd.exe carets (R2-25), file leases on a root file or a glob that starts with a pattern (R2-21),
// and the Proof Gate reading eval and trap texts (R2-30). Every repository, folder, home, branch, address and command is
// SYNTHETIC; the link cases make real links in a temp folder, and nothing here runs a command.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { holdRefusal } from "../../src/supervision/engine/actions.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { APPROVALS_HOME_TEXT, APPROVALS_TAMPER_TEXT, approvalsTamperReason, lockTamperReason } from "../../src/supervision/engine/guard-text.ts";
import type { LaneRow } from "../../src/supervision/engine/lanes.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, modeVerdict, setMode, UNPLACED_WRITE_TEXT, type Capability, type ModeRow } from "../../src/supervision/engine/modes.ts";
import { isNetworkHeavyCall, isNetworkHeavyCommand } from "../../src/supervision/engine/network-heavy.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound, type ToolCallView } from "../../src/supervision/engine/outbound.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, isDenyOutput, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const T = MC_T0;

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

// ---- R2-22 and R2-23: links into a locked repository -----------------------------------------------------------------

// The links live in /tmp (a temp folder as written) and lead into a repository outside every temp folder, as in the R1-20
// cases of mc-cross-repo.
const linkSkip = process.platform === "win32" ? "symbolic links need extra rights on Windows"
  : /^\/(private\/)?tmp(\/|$)/.test(fs.realpathSync(tmpDir("align-mc-b4-probe-"))) ? "the test repositories are in /tmp on this system" : false;

/** A Claude Code PreToolUse call through handleHook with the mission guard on: the exit code and the reason. */
function hook(db: Db, home: string, n: number, session_id: string, cwd: string, tool_name: string, tool_input: Record<string, unknown>) {
  const input = parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name, tool_input, tool_use_id: `call_synthetic_b4_${n}` }, new Map())!;
  const out = handleHook(db, home, input, T + n, true, null, false, true, true);
  return { code: out.exit_code, reason: out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null };
}

test("R2-22, R2-23: `link`, a write through a hard link made after the lock, and a relative `ln -s` made in the same call carry no write into a locked repository, online and offline", { skip: linkSkip }, async () => {
  const { db, home } = tmpDb();
  const V = fakeVerifier();
  setGuardVerifier(V);
  const tl = fs.mkdtempSync("/tmp/align-mc-b4-links-");
  try {
    const base = fs.realpathSync(tmpDir("align-mc-b4-link-"));
    const locked = fakeWorktreeRepo("b4-locked", "main", base).main;
    const other = fakeWorktreeRepo("b4-other", "feature-x", base).main;
    const src = path.join(locked, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "x.ts"), "export const x = 1;\n");
    fs.mkdirSync(path.join(other, "sub"));
    fs.mkdirSync(path.join(other, "notes"));
    fs.writeFileSync(path.join(other, "notes", "a.txt"), "synthetic\n");
    // A hard link someone made after the lock was set (the `link` itself is refused below).
    fs.linkSync(path.join(src, "x.ts"), path.join(tl, "h-after"));
    setMode(db, { scope: "repo", target_id: gitCommonDirFor(locked, T)!, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic design review.", set_by: "human_cli" }, T - 60_000, "linux");
    writeLockMirror(db, home, V, T);
    let n = 0;
    const lockedName = path.basename(locked);
    const refused: [string, Record<string, unknown>][] = [
      // `link` (and Homebrew's glink) makes a second name for a file of the locked repository: a write there.
      ["Bash", { command: `link ${path.join(src, "x.ts")} ${path.join(tl, "h9")}` }],
      ["Bash", { command: `glink ${path.join(src, "x.ts")} ${path.join(tl, "h10")}` }],
      // A write through a hard link whose other name Align cannot see may be any repository's file.
      ["Bash", { command: `echo synthetic > ${path.join(tl, "h-after")}` }],
      ["Bash", { command: `touch ${path.join(tl, "h-after")}` }],
      ["Write", { file_path: path.join(tl, "h-after"), content: "synthetic" }],
      // A relative symbolic target is read from the link's folder: ../../<locked>/src from <other>/sub is the locked src.
      ["Bash", { command: `ln -s ../../${lockedName}/src sub/lnk && echo synthetic > sub/lnk/z.ts` }],
      ["Bash", { command: `ln -s ../../${lockedName}/src/x.ts sub/f && echo synthetic > sub/f` }],
      ["Bash", { command: `ln -sf ../../${lockedName}/src sub/` }],
      ["Bash", { command: `ln -s -t sub ../../${lockedName}/src` }],
    ];
    for (const [tool, input] of refused) {
      const out = hook(db, home, ++n, "ses_synthetic_b4_other", other, tool, input);
      assert.equal(out.code, 2, `${tool} ${JSON.stringify(input)}`);
      assert.ok(/is set to design only/.test(out.reason!) || out.reason === UNPLACED_WRITE_TEXT, `${tool} ${JSON.stringify(input)}: ${out.reason}`);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_b4_offline", cwd: other, tool_name: tool, tool_input: input }, T + ++n), FALLBACK_TEXT, `${tool} ${JSON.stringify(input)}`);
    }
    // A write through a hard link is refused with the text that says why.
    assert.equal(hook(db, home, ++n, "ses_synthetic_b4_other", other, "Bash", { command: `echo synthetic > ${path.join(tl, "h-after")}` }).reason, UNPLACED_WRITE_TEXT);
    // Links that stay out of the locked repository, plain temp files, and a relative link inside the caller's own
    // repository still run.
    for (const command of [
      `ln -s ../notes sub/lnk-notes && echo synthetic > sub/lnk-notes/b.txt`,
      `link ${path.join(other, "notes", "a.txt")} ${path.join(tl, "h-own")}`,
      `echo synthetic > ${path.join(tl, "plain.txt")}`,
      `ln -sr ../notes/a.txt sub/rel-a`,
    ]) {
      assert.equal(hook(db, home, ++n, "ses_synthetic_b4_other", other, "Bash", { command }).code, 0, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_b4_offline", cwd: other, tool_name: "Bash", tool_input: { command } }, T + ++n), null, command);
    }
  } finally {
    setGuardVerifier(null);
    fs.rmSync(tl, { recursive: true, force: true });
  }
});

// ---- R2-37: the approval key folder guard ----------------------------------------------------------------------------

test("R2-37: approvalsTamperReason reads glob, brace and cd spellings of the approval key folder and copies into the supervision home, without the literal word", () => {
  const ctx = { home: "/synthetic/home/.align-local", cwd: "/synthetic/home/work/relay", userHome: "/synthetic/home", platform: "darwin" as const };
  const denied = [
    "cp /tmp/k.json ~/.align-local/appr*/key.json",
    "mkdir -p ~/.align-local/appr{ovals,x} && cp /tmp/k.json ~/.align-local/apprx/key.json",
    "cd ~/.align-local/appr* && rm pin.json",
    "cd ~/.align-local && cp /tmp/k.json appr?vals/key.json",
    "cp -R /tmp/stage/. ~/.align-local/",
    "tar -C ~/.align-local -xf /tmp/k.tar",
    "cd ~ && cd .align-local && rm -rf appr*",
    // A relative cd found through CDPATH lands in the approval key folder itself (followCd follows to that folder).
    "export CDPATH=~/.align-local; cd approvals && rm pin.json",
    "cp /tmp/k.json ~/.align-local/approvals/key.json",
  ];
  // A write into the supervision home itself is refused with the home text (R3-57).
  const homeItself = new Set(["cp -R /tmp/stage/. ~/.align-local/", "tar -C ~/.align-local -xf /tmp/k.tar"]);
  for (const cmd of denied) {
    assert.equal(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), homeItself.has(cmd) ? APPROVALS_HOME_TEXT : APPROVALS_TAMPER_TEXT, cmd);
    assert.notEqual(lockTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
  }
  // Reading Align's own log or listing its folder while nothing is locked still runs; so does ordinary work.
  for (const cmd of ["cd ~/.align-local && tail -n 5 daemon.log", "cat ~/.align-local/daemon.log", "ls ~/.align-local", "npm test -- --grep 'relay*'", "git status && git diff --stat"]) {
    assert.equal(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
  }
});

// ---- R2-38: writes into a temp folder itself -------------------------------------------------------------------------

test("R2-38: a copy, move, touch or extraction into /tmp or /var/folders itself is a temp write under design_only; taking the temp folder away is not", { skip: process.platform === "win32" ? "POSIX temp folders" : false }, () => {
  const REPO = "/synthetic/home/relay-refactor";
  const caps = (command: string): ReadonlySet<Capability> => capabilitiesOf(normalizeTool("Bash", { command }, REPO).items, [], { git_branch: "feature", cwd: REPO, repo_root: REPO, home: "/synthetic/home", platform: process.platform });
  const row = { mode: "design_only", allow_docs: 0, protect_main: 1 } as unknown as ModeRow;
  for (const command of ["cp /tmp/a.log /tmp", "cp /tmp/a.log /tmp/", "mv /tmp/a.log /tmp", "tar -xf /tmp/a.tar -C /tmp", "unzip /tmp/a.zip -d /tmp", "touch /tmp", "cd /tmp && tar -xf a.tar", "cp /tmp/a.log /private/tmp", "cp /tmp/a.log /var/folders", "cp /tmp/a.log /tmp/b.log"]) {
    const c = caps(command);
    assert.equal(c.has("edit_code"), false, `${command}: ${[...c]}`);
    assert.equal(modeVerdict(row, c, false).decision, "allow", command);
  }
  assert.equal(caps("rm -r /tmp").has("edit_code"), true, "removing the temp folder itself takes every repository under it");
  assert.equal(caps(`cp /tmp/a.log ${REPO}/src`).has("edit_code"), true);
});

// ---- R2-45: the On a Call check after a quoted assignment --------------------------------------------------------------

test("R2-45: a network-heavy command after an assignment whose quoted value holds spaces is still heavy", () => {
  for (const cmd of [
    `NODE_OPTIONS="--max-old-space-size=4096 --trace-warnings" npm install`,
    `FOO='a b' git clone https://example.invalid/x.git`,
    `FOO='a b' git fetch origin`,
    `FOO='a b' docker pull node`,
    `FOO='a b' curl -O https://example.invalid/big.bin`,
    `GIT_SSH_COMMAND='ssh -i ~/.ssh/deploy_key' git push origin main`,
  ]) {
    assert.equal(isNetworkHeavyCommand(cmd), true, cmd);
    assert.equal(isNetworkHeavyCall([{ kind: "shell", target: cmd }]), true, cmd);
  }
  assert.equal(isNetworkHeavyCommand(`FOO='a b' npm test`), false);
});

// ---- R2-49: a mail reply by message id ---------------------------------------------------------------------------------

test("R2-49: a mail reply that names the message it answers shows who it reaches as not read (R3-21: its body is not unread text)", () => {
  const view = (tool_name: string, tool_input: Record<string, unknown>): ToolCallView =>
    ({ harness: "claude-code", flavor: "claude", tool_name, tool_input, cwd: "/synthetic/relay", items: normalizeTool(tool_name, tool_input, "/synthetic/relay").items });
  const one = (tool: string, input: Record<string, unknown>) => {
    const calls = classifyOutbound(view(tool, input), "/synthetic/home");
    assert.equal(calls.length, 1, tool);
    return calls[0];
  };
  const all = one("mcp__gmail__reply", { message_id: "18c0synthetic", body: "Approved, go ahead.", reply_all: true });
  assert.equal(all.class, "send");
  assert.deepEqual((all.args as { unread_recipients?: string[] }).unread_recipients, ["who the reply reaches (the original message)"]);
  assert.equal((all.args as { unread?: string[] }).unread, undefined, "the body is in the call and was read");
  assert.match(all.recipient_or_target, /^everyone on message 18c0synthetic \(reply all; Align did not read who that is\)$/);
  assert.equal(holdRefusal(all), null, "the reply can still be held for the person");
  const sender = one("mcp__gmail__reply", { message_id: "18c0synthetic", body: "Thanks." });
  assert.match(sender.recipient_or_target, /^the sender of message 18c0synthetic/);
  assert.deepEqual((sender.args as { unread_recipients?: string[] }).unread_recipients, ["who the reply reaches (the original message)"]);
  assert.equal((sender.args as { unread?: string[] }).unread, undefined);
  const named = one("mcp__outlook__reply_all", { reply_to_message_id: "AAMk-synthetic", to: "lead@example.test", body: "See below." });
  assert.match(named.recipient_or_target, /^lead@example\.test and everyone on message AAMk-synthetic/);
  // A send that names its recipients and only threads by id is unchanged; a forward keeps its own note.
  const plain = one("mcp__gmail__send_message", { to: "lead@example.test", body: "Hello.", thread_id: "t-synthetic" });
  assert.equal(plain.recipient_or_target, "lead@example.test");
  assert.equal((plain.args as { unread?: string[] }).unread, undefined);
  assert.deepEqual((one("mcp__gmail__forward", { message_id: "18c0synthetic", to: "lead@example.test" }).args as { unread?: string[] }).unread, ["the message it forwards"]);
});

// ---- R2-15 and R2-25: Windows lines -------------------------------------------------------------------------------------

const WIN_REPO = "C:\\work\\relay";
function winCaps(command: string, branch: string): string[] {
  const items = normalizeTool("Bash", { command }, WIN_REPO).items;
  return [...capabilitiesOf(items, [], { git_branch: branch, cwd: WIN_REPO, repo_root: WIN_REPO, home: "C:\\Users\\dev", platform: "win32" })].sort();
}

test("R2-15: a Windows line is read the cmd.exe and PowerShell way, so a quoted path that ends in a backslash hides no commit, and their file writers need edit_code", () => {
  const strict = { mode: "design_only", allow_docs: 0, protect_main: 1 } as unknown as ModeRow;
  for (const command of [
    `Get-ChildItem "C:\\work\\relay\\" ; git commit -am wip`,
    `dir "C:\\work\\" ; git commit -am wip`,
    `dir "C:\\work\\" & git commit -am wip`,
    `cd C:\\work\\relay\\\ngit commit -am wip`,
  ]) {
    const caps = winCaps(command, "main");
    assert.ok(caps.includes("git_local") && caps.includes("git_main"), `${JSON.stringify(command)}: ${caps}`);
    assert.equal(modeVerdict(strict, new Set(caps as Capability[]), false).decision, "deny", JSON.stringify(command));
  }
  for (const command of [
    "Remove-Item src\\relay.ts", "Set-Content -Path src\\relay.ts -Value x", "Copy-Item notes.txt src\\relay.ts", "del src\\relay.ts", "copy notes.txt src\\relay.ts",
    "Out-File -FilePath src\\relay.ts", `powershell -Command "Remove-Item src\\relay.ts"`, "Move-Item src\\a.ts src\\b.ts", "ren src\\a.ts b.ts",
  ]) {
    const caps = winCaps(command, "feature");
    assert.ok(caps.includes("edit_code"), `${command}: ${caps}`);
    assert.equal(modeVerdict(strict, new Set(caps as Capability[]), false).decision, "deny", command);
  }
  assert.deepEqual(winCaps("Get-ChildItem src", "feature"), ["run_local"]);
  assert.deepEqual(winCaps("git status", "feature"), ["read"]);
  // Off Windows a short alias is another program's name (Ruby's `ri`): only the full cmdlet name is a writer there.
  const posix = (command: string) => [...capabilitiesOf(normalizeTool("Bash", { command }, "/synthetic/relay").items, [], { git_branch: "feature", cwd: "/synthetic/relay", repo_root: "/synthetic/relay", platform: "linux" })];
  assert.deepEqual(posix("ri Array"), ["run_local"]);
  assert.ok(posix("Remove-Item src/relay.ts").includes("edit_code"));
});

test("R2-25: pwsh -CommandWithArgs and -cwa, and cmd.exe caret escapes, are read for destructive commands, pushes and writes", () => {
  const dctx: DestructiveContext = { cwd: WIN_REPO, repo_root: WIN_REPO, home: "C:\\Users\\dev", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, platform: "win32" } as DestructiveContext;
  for (const command of [
    `pwsh -cwa "Remove-Item -Recurse -Force C:\\Users\\dev"`,
    `pwsh -CommandWithArgs "Remove-Item -Recurse -Force C:\\Users\\dev"`,
    `pwsh -commandwith "Remove-Item -Recurse -Force C:\\Users\\dev"`,
    `cmd /c r^d /s /q C:\\Users\\dev`,
  ]) {
    assert.ok(destructiveShell(command, dctx).length > 0, command);
    assert.ok(winCaps(command, "feature").includes("destructive"), command);
  }
  const view = (command: string): ToolCallView => ({ harness: "codex", flavor: "codex", tool_name: "Bash", tool_input: { command }, cwd: "/synthetic/relay", items: normalizeTool("Bash", { command }, "/synthetic/relay").items });
  for (const command of [`pwsh -CommandWithArgs "git push origin main"`, `pwsh -cwa "git push origin main"`, `cmd /c g^it pu^sh origin main`]) {
    assert.ok(classifyOutbound(view(command), "/synthetic/home").some((c) => c.operation === "git_push"), command);
    assert.ok(winCaps(command, "feature").includes("push"), command);
  }
  // A caret inside double quotes is a plain character to cmd.exe, and a lone switch is no command.
  assert.deepEqual(winCaps(`cmd /c echo "a^b"`, "feature"), ["run_local"]);
});

// ---- R2-21: leases on a root file or a glob that starts with a pattern --------------------------------------------------

const LREPO = "/synthetic/relay-refactor";
/** Built at run time, so no line of this file spells out the forced clean it names. */
const CLEAN_FORCE = ["git", "clean", "-" + "fd"].join(" ");
let laneOrder = 0;
function seedLane(db: Db, globs: string[]): void {
  const at = MC_T0 + ++laneOrder;
  const row: LaneRow = {
    lane_id: "ln_relay-a", mission_id: "ms_0123456789abcdef", repo_root: LREPO, worktree_path: `${LREPO}.worktrees/relay-a`, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: JSON.stringify(globs), owner_session_id: "ses_synthetic_lane_owner", owner_harness: "codex", status: "active",
    created_at: at, updated_at: at,
  };
  const cols = Object.keys(row) as (keyof LaneRow)[];
  db.prepare(`INSERT INTO lanes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
}

test("R2-21: a lease on a root file, or on a glob, holds only what it can cover: branch switches, index-only git forms, dry runs and deletes elsewhere run", () => {
  for (const globs of [["package.json"], ["src/relay/**", "README.md"], ["*.json"]]) {
    const { db, home } = tmpDb();
    seedLane(db, globs);
    let n = 0;
    const call = (command: string) =>
      handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b4_lease", cwd: LREPO, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_b4_l_${++n}` }, new Map())!, MC_T0 + n, true, null, false, true, true);
    for (const command of [
      "git checkout feature-x", "git checkout main", "git checkout -", "git clean -n", "git clean -nd src", "rm -rf node_modules", "rm -rf build", "rm -rf dist",
      "git restore --staged src/a.ts", "git rm -r --cached src/ui", "mv src/ui src/web", "npx prettier --write src/ui", "rm src/a.ts",
    ]) {
      const out = call(command);
      assert.equal(isDenyOutput("claude", out), false, `${JSON.stringify(globs)} ${command}: ${out.stdout}`);
    }
    // What the lease covers is still held: the leased file itself, and the repository root as a whole. Forms that touch
    // only the index, or only say what they would do, leave the leased file's contents alone and run.
    const leased = globs.includes("package.json") || globs.includes("*.json") ? "package.json" : "README.md";
    for (const command of [`rm ${leased}`, CLEAN_FORCE, "rm -rf ./*", `git checkout -- ${leased}`, `git restore --staged --worktree ${leased}`, `git restore ${leased}`, `git rm ${leased}`]) {
      assert.equal(isDenyOutput("claude", call(command)), true, `${JSON.stringify(globs)} ${command}`);
    }
    for (const command of [`git restore --staged ${leased}`, `git restore -S ${leased}`, `git rm --cached ${leased}`, `git rm -n ${leased}`, `git mv --dry-run ${leased} other.txt`]) {
      assert.equal(isDenyOutput("claude", call(command)), false, `${JSON.stringify(globs)} ${command}`);
    }
  }
  // A glob that starts with a pattern and reaches into folders may match under any folder that goes as a whole, so a
  // real delete of a folder stays refused; a branch switch, a dry run and an index-only form name no file and run.
  const { db, home } = tmpDb();
  seedLane(db, ["**/*.md"]);
  let n = 0;
  const call = (command: string) =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b4_lease", cwd: LREPO, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_b4_md_${++n}` }, new Map())!, MC_T0 + n, true, null, false, true, true);
  for (const command of ["rm -rf docs", CLEAN_FORCE, "git rm -r docs", "git checkout -- docs"]) assert.equal(isDenyOutput("claude", call(command)), true, command);
  for (const command of ["git checkout main", "git checkout feature-x", "git checkout -", "git clean -n", "git rm -r --cached docs", "git restore --staged docs", "git rm -r -n docs"]) {
    assert.equal(isDenyOutput("claude", call(command)), false, command);
  }
});

// ---- R2-30: the Proof Gate reads eval and trap texts ---------------------------------------------------------------------

const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
/** A code edit at T, a passing run of the check at +5 min and the command under test at +7 min, in a workstream of its own. */
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-b4-${++gateN}@main`;
  const row = { session_id: "ses_synthetic_b4_gate", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_synthetic_b4_gate", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

test("R2-30, R2-15: the Proof Gate counts a change made by eval or trap text, by a Windows writer, and after a quoted path that ends in a backslash", () => {
  assert.equal(gateAfter("rm src/legacy.ts"), "missing");
  for (const command of [
    "eval 'rm src/legacy.ts'", "eval rm src/legacy.ts", "builtin eval 'rm src/legacy.ts'", "command eval 'rm src/legacy.ts'", "trap 'rm src/legacy.ts' EXIT",
    "if true; then trap 'rm src/legacy.ts' EXIT; fi", "source /dev/stdin <<< 'rm src/legacy.ts'",
    `dir "C:\\work\\" ; rm src/legacy.ts`, `dir "C:\\work\\" & rm src/legacy.ts`, "Remove-Item src\\legacy.ts",
  ]) {
    assert.equal(gateAfter(command), "missing", command);
  }
  assert.equal(gateAfter("eval 'echo synthetic'"), "pass");
  assert.equal(gateAfter("trap 'echo done' EXIT"), "pass");
});
