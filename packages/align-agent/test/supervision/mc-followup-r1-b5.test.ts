// Follow-up review round 1, fix batch 5 (findings F1-9, F1-10, F1-33, F1-39, F1-56, F1-57, F1-58, F1-59, F1-60 and
// F1-61): zsh's short if/while/until forms and glob qualifier code, sourced texts the line splitters do not see, a
// recursive copy into .git/refs, what an xargs reads when nothing pipes into it, the refusal of a commit whose branch
// Align cannot tell, perl and ruby option values that hold an `i`, writers fed names by xargs and fd, a brace word past
// the alternate reading's limit, and `git branch <name>`. Each case goes through the readers a hook uses; the
// end-to-end cases call handleHook (online) and localMissionDenial (offline) on temporary repositories and ledgers.
// Nothing here runs a command or reaches a host. Every repository, folder, home, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpRepoDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { gateReadings, shellWriteInfo } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { branchUnsureText, capabilitiesOf, type Capability } from "../../src/supervision/engine/mode-rules.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound } from "../../src/supervision/engine/outbound.ts";
import { altTexts, sourcedTexts } from "../../src/supervision/engine/shell-unwrap.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const T = MC_T0;
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay";

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
/** The destructive hits of one command, as "rule(target@cwd)". */
const hits = (cmd: string, ctx: DestructiveContext = DCTX): string[] => destructiveShell(cmd, ctx).map((h) => `${h.rule}(${h.target ?? "null"}@${h.cwd ?? "null"})`);
function bashInput(command: string) {
  const items = normalizeTool("Bash", { command }, REPO).items;
  return { harness: "claude-code", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: REPO, items, session_id: "ses_synthetic_r1b5", call_id: "call_synthetic_r1b5" };
}
/** The outbound classes of one Bash call as the hook reads it. */
const hook = (command: string): string[] => classifyOutbound(bashInput(command) as never).map((c) => c.class);
/** The capabilities of one Bash call on `branch`, with the hook's outbound calls. */
function capsOf(command: string, branch = "feature-x"): Capability[] {
  const input = bashInput(command);
  return [...capabilitiesOf(input.items, classifyOutbound(input as never), { cwd: REPO, repo_root: REPO, home: HOME, platform: "linux", git_branch: branch })].sort();
}

/**
 * The capabilities of one shell command run in `cwd` on branch feature-x, with the folders its writes are placed in
 * ("cap@folder", relative to `base`) and the capabilities it writes somewhere Align cannot place.
 */
function placed(command: string, cwd: string, base: string): { caps: Capability[]; writes: string[]; unplaced: Capability[] } {
  const writes = new Set<string>();
  const unplaced = new Set<Capability>();
  const caps = capabilitiesOf([{ kind: "shell", target: command }], [], {
    cwd, repo_root: cwd, git_branch: "feature-x", home: HOME, platform: "linux", protectedBranches: DEFAULT_PROTECTED_BRANCHES,
    onWrite: (folder, cap) => writes.add(`${cap}@${path.relative(base, folder) || "."}`),
    onUnplaced: (cap) => unplaced.add(cap),
  });
  return { caps: [...caps].sort(), writes: [...writes].sort(), unplaced: [...unplaced].sort() };
}

/** Two folders A and B (with src/) under a temporary base, for `placed`. */
function folders() {
  const base = fs.realpathSync(tmpRepoDir("align-mc-r1b5-units-"));
  const A = path.join(base, "A");
  const B = path.join(base, "B");
  for (const d of [A, B]) fs.mkdirSync(path.join(d, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  return { base, A, B, fill: (s: string) => s.split("@A@").join(A).split("@B@").join(B) };
}

const GATE_REPO = "/synthetic/relay";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
/** The Proof Gate's answer after a verify run and then `command`: "missing" when the command changed the tree after it. */
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-r1b5-${++gateN}@main`;
  const row = { session_id: "ses_readers_r1b5", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: null, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: "shell", target: command, exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 7 * MIN });
  const gate = { session_id: "ses_readers_r1b5", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, MC_T0 + 60 * MIN).kind;
}

/**
 * A repository `relay` (A, branch main) and a repository `other` (B, branch feature-x) the session runs in, with a repo
 * lock of `mode` on A (`on: "A"`) or on B (`on: "B"`). `bash` runs one Claude Code Bash call in B online and offline:
 * [online denied, offline denied, the online refusal text].
 */
function locked(on: "A" | "B", mode: "design_only" | "draft_only") {
  const { db, home } = tmpDb();
  const V = fakeVerifier();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpRepoDir("align-mc-r1b5-"));
  const A = fakeWorktreeRepo("relay", "main", base).main;
  fs.mkdirSync(path.join(A, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.mkdirSync(path.join(B, "src"), { recursive: true });
  fs.writeFileSync(path.join(B, "src", "a.ts"), "1\n");
  fs.writeFileSync(path.join(B, ".git", "refs", "heads", "feature-x"), `${"0".repeat(40)}\n`);
  fs.writeFileSync(path.join(B, ".git", "refs", "heads", "main"), `${"1".repeat(40)}\n`);
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(on === "A" ? A : B, T)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  writeLockMirror(db, home, V, T);
  let n = 0;
  const fill = (s: string): string => s.split("@A@").join(A).split("@B@").join(B);
  const bash = async (raw: string): Promise<[boolean, boolean, string]> => {
    clearMissionCaches();
    clearRepoCache();
    clearCommonDirCache();
    const body = { session_id: "ses_synthetic_r1b5", cwd: B, tool_name: "Bash", tool_input: { command: fill(raw) }, tool_use_id: `call_synthetic_r1b5_${++n}` };
    const out = handleHook(db, home, parseHookInput("claude", "PreToolUse", body, new Map())!, T + n, true, null, false, true, true);
    const text = `${String(out.stderr ?? "")}${String(out.stdout ?? "")}`;
    const online = out.exit_code === 2 || /permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"(?:deny|block)"/.test(String(out.stdout ?? ""));
    const offline = await localMissionDenial(home, "claude", { ...body, session_id: "ses_synthetic_r1b5_off" }, T + ++n);
    return [online, offline !== null, text];
  };
  return { A, B, base, bash, fill };
}

/** Assert every command in `denied` is refused online and offline, and every one in `allowed` runs. */
async function table(r: ReturnType<typeof locked>, denied: readonly string[], allowed: readonly string[]): Promise<void> {
  for (const c of denied) assert.deepEqual((await r.bash(c)).slice(0, 2), [true, true], `denied: ${c}`);
  for (const c of allowed) assert.deepEqual((await r.bash(c)).slice(0, 2), [false, false], `allowed: ${c}`);
}

// ---- F1-39: a recursive copy into .git/refs, and a pattern under .git/refs ------------------------------------------

test("F1-39: cp -R or rsync of a heads folder into .git/refs, and a copy to a pattern under .git/refs, need git_main under draft only", posixOnly, async () => {
  const own = locked("B", "draft_only");
  await table(
    own,
    [
      "cp -R /tmp/heads .git/refs/",
      "cp -R /tmp/heads .git/refs",
      "cp -r /tmp/heads .git/refs/",
      "rsync -a /tmp/heads .git/refs/",
      "cp /tmp/main .git/refs/head?/main",
      "cp /tmp/main .git/refs/heads/mai?",
    ],
    ["cp -R /tmp/src src/", "git commit -am wip", "touch src/n.ts"],
  );
  // A lock on another repository: the same copies into its git directory are refused, its source files are not.
  const other = locked("A", "draft_only");
  await table(other, ["cp -R /tmp/heads @A@/.git/refs/", "cp /tmp/main @A@/.git/refs/heads/mai?"], ["cp -R /tmp/src @A@/src/", "cp -R /tmp/heads .git/refs/"]);
});

// ---- F1-9: zsh's short if, while and until ----------------------------------------------------------------------------

test("F1-9: zsh's short `if [[ c ]] cmd` (and while, until, elif, `then` on the same line) hides no command from any reader", () => {
  assert.deepEqual(hits("if [[ -d x ]] rm -rf ~"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("if [[ -e x ]] then rm -rf ~; fi"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("if [[ -e x ]] && [[ -d y ]] rm -rf ~"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("if [[ x && y ]] rm -rf ~"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("if true; then :; elif [[ -e x ]] rm -rf ~; fi"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hook("while [[ -n x ]] git push origin main"), ["public_push"]);
  assert.ok(capsOf("while [[ -n x ]] git push origin main").includes("push"));
  assert.deepEqual(hook("until [[ -z x ]] gh pr create --title t --body b"), ["send"]);
  assert.equal(missionOwnCommand("if [[ -e x ]] align mode off"), "align mode off");
  assert.equal(gateAfter("if [[ -e x ]] rm src/legacy.ts"), "missing");
  // Controls: the long forms and a plain test read as before, with no other reading.
  for (const c of ["if [[ -e x ]]; then echo ok; fi", "[[ -e x ]] && echo ok", "if [[ \"]]\" == x ]]; then echo ok; fi"]) {
    assert.deepEqual(altTexts(c).texts, [], c);
    assert.deepEqual(hits(c), [], c);
  }
  assert.equal(gateAfter("if [[ -e x ]]; then echo ok; fi"), "pass");
});

// ---- F1-10: a glob qualifier's code -----------------------------------------------------------------------------------

test("F1-10: a glob qualifier's e:...: code is read to its closing delimiter, parentheses in it and all", () => {
  assert.deepEqual(hits("ls *(e:'reply=(x); rm -rf ~':)"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("ls *(oe:'REPLY=(x); rm -rf ~':)"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hits("ls *(e['reply=(x); rm -rf ~'])"), ["rm_recursive_force(~@/synthetic/home/relay)"]);
  assert.deepEqual(hook("ls *(e:'reply=(x) && git push origin main':)"), ["public_push"]);
  assert.deepEqual(hook("print -l *(N.e:'true || (true); gh pr create --title t --body b':)"), ["send"]);
  assert.equal(gateAfter("ls *(e:'reply=(x); rm src/legacy.ts':)"), "missing");
  // Controls: qualifiers with no code, and a word with parentheses that is no qualifier.
  for (const c of ["ls *(.)", "ls *(N)", "ls x(y) z"]) assert.deepEqual(altTexts(c).texts, [], c);
});

// ---- F1-33: sourced texts the line splitters do not see -----------------------------------------------------------------

test("F1-33: a source command inside backticks, a quoted $( ), a funsub or a heredoc body takes no entry of the sourced list", () => {
  const a = "/synthetic/a";
  const x = "/synthetic/x";
  assert.deepEqual(sourcedTexts(`echo \`. <(echo cd ${x})\`; . <(echo cd ${a})`), [`cd ${a}\n`]);
  assert.deepEqual(sourcedTexts(`echo "$(. <(echo cd ${x}))"; . <(echo cd ${a})`), [`cd ${a}\n`]);
  assert.deepEqual(sourcedTexts(`echo "\${v:-$(. <(echo cd ${x}))}"; . <(echo cd ${a})`), [`cd ${a}\n`]);
  assert.deepEqual(sourcedTexts(`echo \${ . <(echo cd ${x}); }; . <(echo cd ${a})`), [`cd ${a}\n`]);
  assert.deepEqual(sourcedTexts(`cat <<E\n$(. <(echo cd ${x}))\nE\n. <(echo cd ${a})`), [`cd ${a}\n`]);
  // An unquoted $( ) is split by the line readers: its source command keeps its entry.
  assert.deepEqual(sourcedTexts(`v=$(. <(echo cd ${x})); . <(echo cd ${a})`), [`cd ${x}\n`, `cd ${a}\n`]);
  // The readers that follow the folder place the commands after the outer source where it moved.
  for (const lead of [`echo \`. <(echo cd ${x})\`; `, `echo "$(. <(echo cd ${x}))"; `]) {
    assert.deepEqual(hits(`${lead}. <(echo cd ${a}); rm -rf src`), [`rm_recursive_force(src@${a})`], lead);
    assert.deepEqual(shellWriteInfo(`${lead}. <(echo cd ${a}); echo x > src/a.ts`, REPO, false, true).targets, [`${a}/src/a.ts`], lead);
  }
});

test("F1-33: a reader that counts a different number of source commands than the list reads none of them", posixOnly, () => {
  // `timeout .` and `torsocks .`: one reader takes the `.` for a source command and another does not.
  const a = "/synthetic/a";
  const x = "/synthetic/x";
  assert.deepEqual(hits(`timeout . <(echo cd ${x}); . <(echo cd ${a}); rm -rf src`), ["rm_recursive_force(src@null)"]);
  const w = shellWriteInfo(`torsocks . <(echo cd ${x}); . <(echo cd ${a}); echo x > src/a.ts`, REPO, false, true);
  assert.deepEqual([w.targets, w.unknown], [[], 1]);
  const f = folders();
  const commit = placed(f.fill("torsocks . <(echo cd @B@); . <(echo cd @A@); git commit -m x"), f.B, f.base);
  assert.ok(commit.caps.includes("git_main"), JSON.stringify(commit));
  assert.deepEqual(commit.unplaced, ["git_main"]);
});

test("F1-33: a backtick source before the real one does not move the commands after it under a lock", posixOnly, async () => {
  // D52 supersedes the old allow case when the backtick itself names A. The
  // placement tests above still verify that a substitution does not move its caller.
  for (const mode of ["design_only", "draft_only"] as const) {
    const pair = locked("A", mode);
    const write = mode === "design_only" ? "touch src/n.ts" : "git commit -m x";
    await table(pair, [
      "echo `. <(echo cd @B@)`; . <(echo cd @A@); " + write,
      'echo "$(. <(echo cd @B@))"; . <(echo cd @A@); ' + write,
      "echo `. <(echo cd @A@)`; . <(echo cd @B@); " + write,
    ], [
      ". <(echo cd @B@); " + write,
      "echo `. <(echo cd @B@)`; . <(echo cd @B@); " + write,
    ]);
  }
});

// ---- F1-56: what an xargs reads -----------------------------------------------------------------------------------------

test("F1-56: an xargs reads the command before it only through a pipe; a here-string gives its names, a file or other input is unplaced", posixOnly, () => {
  const f = folders();
  const at = (c: string) => placed(f.fill(c), f.B, f.base);
  assert.deepEqual(at("find @A@/src -name x.ts | xargs sed -i s/a/b/").writes, ["edit_code@A/src"]);
  assert.deepEqual(at("find @A@/src -name x.ts | grep x | xargs sed -i s/a/b/").writes, ["edit_code@A/src"]);
  // After `;` or `&&` the xargs reads the shell's own input: unplaced.
  for (const c of ["find /tmp -name x.ts ; xargs sed -i s/a/b/", "find /tmp -name x.ts && xargs sed -i s/a/b/"]) {
    assert.deepEqual([at(c).writes, at(c).unplaced], [[], ["edit_code"]], c);
  }
  // A filter after `;` reads the shell's input too, not the find before it.
  assert.deepEqual(at("find @A@/src -name x.ts ; sort | xargs sed -i s/a/b/").writes, []);
  // A here-string names the files, whatever is piped in; a file or a redirection is unplaced.
  assert.deepEqual(at("xargs sed -i s/a/b/ <<< @A@/src/x.ts").writes, ["edit_code@A/src"]);
  assert.deepEqual(at("find /tmp -name x.ts | xargs sed -i s/a/b/ <<< @A@/src/x.ts").writes, ["edit_code@A/src"]);
  // With -I the names go where {} is. (The `{}` operand is also read as a file in the folder the command runs in.)
  assert.ok(at("xargs -I{} sed -i s/a/b/ {} <<< @A@/src/x.ts").writes.includes("edit_code@A/src"));
  // A here-string holding a variable or a substitution names files Align cannot read: unplaced.
  for (const c of ["xargs sed -i s/a/b/ <<< $LIST", "xargs sed -i s/a/b/ <<< \"$(cat list.txt)\""]) {
    assert.deepEqual([at(c).writes, at(c).unplaced], [[], ["edit_code"]], c);
  }
  for (const c of [
    "find /tmp | xargs sed -i s/a/b/ < list.txt",
    "find /tmp | xargs -a list.txt sed -i s/a/b/",
    "find /tmp | xargs --arg-file=list.txt sed -i s/a/b/",
    "find /tmp | xargs --arg-file list.txt sed -i s/a/b/",
  ]) {
    assert.deepEqual([at(c).writes, at(c).unplaced], [[], ["edit_code"]], c);
  }
  // The pipe joins every reading carries.
  assert.deepEqual(gateReadings("a | b; c && d |& e")[0].piped, [false, true, false, false, true]);
});

test("F1-56: under a lock on another repository, an xargs fed from elsewhere is refused and one fed from a temp folder runs", posixOnly, async () => {
  const r = locked("A", "design_only");
  await table(
    r,
    [
      "find /tmp -name x.ts | xargs sed -i s/a/b/ <<< @A@/src/x.ts",
      "find /tmp -name x.ts ; xargs sed -i s/a/b/",
      "find /tmp -name x.ts | xargs -a list.txt sed -i s/a/b/",
      "find /tmp -name x.ts | xargs sed -i s/a/b/ < list.txt",
    ],
    ["find /tmp -name x.ts | xargs sed -i s/a/b/", "find @A@/src | xargs grep -n x"],
  );
});

// ---- F1-57: the refusal of a commit whose branch Align cannot tell ------------------------------------------------------

test("F1-57: a commit refused because Align cannot tell its folder or branch says so; one on a known protected branch does not", posixOnly, async () => {
  const r = locked("B", "draft_only");
  const unsure = await r.bash("source <(fnm env) && git commit -m x");
  assert.deepEqual(unsure.slice(0, 2), [true, true]);
  assert.match(unsure[2], /so committing to a protected branch is not allowed\. Align cannot tell which folder or branch a commit in this command runs in/);
  const unread = await r.bash("cd \"$D\" && git commit -m x");
  assert.match(unread[2], /Align cannot tell which folder or branch/);
  const sure = await r.bash("git -C @A@ commit -m x");
  assert.deepEqual(sure.slice(0, 2), [true, true]);
  assert.match(sure[2], /so committing to a protected branch is not allowed\. Edits and commits on another branch are allowed\./);
  assert.doesNotMatch(sure[2], /cannot tell/);
  assert.deepEqual((await r.bash("git commit -m x")).slice(0, 2), [false, false]);
  // The sentence follows the first one and keeps the rest.
  assert.equal(
    branchUnsureText("Align: this session is set to draft only, so committing to a protected branch is not allowed. Edits and commits on another branch are allowed. Ask."),
    "Align: this session is set to draft only, so committing to a protected branch is not allowed. Align cannot tell which folder or branch a commit in this command runs in (after a cd, source or eval it cannot follow, a checkout earlier in the line, or --git-dir), so it reads it as a protected branch; run the commit as a command of its own. Edits and commits on another branch are allowed. Ask.",
  );
});

// ---- F1-58: perl and ruby option values that hold an `i` -----------------------------------------------------------------

test("F1-58: perl -Mstrict, -MList::Util, -Mlib, -Ci and ruby -rtime edit nothing in place; -pi, -i.bak and -pie do", () => {
  for (const c of [
    "perl -Mstrict -ne print src/relay.ts",
    "perl -MList::Util=sum -ne print src/relay.ts",
    "perl -Mlib=. -ne print src/relay.ts",
    "perl -Ci -ne print src/relay.ts",
    "ruby -rtime -ne print src/relay.ts",
    "find src -name relay.ts -exec perl -Mstrict -ne print {} +",
  ]) {
    assert.ok(!capsOf(c).includes("edit_code"), c);
    assert.equal(gateAfter(c), "pass", c);
  }
  // A letter whose value is only the rest of its cluster (-d, -C, -F) does not take the next word: the -i after it counts.
  for (const c of [
    "perl -pi -e s/a/b/ src/relay.ts",
    "perl -i.bak -pe s/a/b/ src/relay.ts",
    "perl -pie s/a/b/ src/relay.ts",
    "perl -Mstrict -i -pe s/a/b/ src/relay.ts",
    "perl -M strict -i -pe s/a/b/ src/relay.ts",
    "perl -d -i -pe s/a/b/ src/relay.ts",
    "perl -C -pi -e s/a/b/ src/relay.ts",
    "ruby -i -pe 1 src/relay.ts",
    "ruby -W -i -pe 1 src/relay.ts",
  ]) {
    assert.ok(capsOf(c).includes("edit_code"), c);
    assert.equal(gateAfter(c), "missing", c);
  }
});

test("F1-58: under design only on another repository, perl -Mstrict reading its file runs and perl -pi editing it is refused", posixOnly, async () => {
  const r = locked("A", "design_only");
  await table(
    r,
    ["perl -pi -e s/a/b/ @A@/src/x.ts", "find @A@/src -name x.ts | xargs perl -pi -e s/a/b/"],
    ["perl -Mstrict -ne print @A@/src/x.ts", "ruby -rtime -ne print @A@/src/x.ts", "find @A@/src -name x.ts | xargs perl -MList::Util=sum -ne print"],
  );
});

// ---- F1-59: writers fed names by xargs and fd ------------------------------------------------------------------------------

test("F1-59: awk -i inplace, sponge and yq -i fed by xargs, fd -x/-X writers, and xargs long options with a value are writes", posixOnly, () => {
  const f = folders();
  const at = (c: string) => placed(f.fill(c), f.B, f.base);
  for (const c of [
    "find @A@/src | xargs awk -i inplace 1",
    "find @A@/src | xargs sponge",
    "find @A@/src | xargs yq -i .a=1",
    "find @A@/src | xargs --max-args 1 sed -i s/a/b/",
    "find @A@/src | xargs --max-a 1 sed -i s/a/b/",
    "find @A@/src | xargs --max-procs 2 --delimiter , sed -i s/a/b/",
    "find @A@/src | xargs -J % sed -i s/a/b/ %",
    "fd x.ts @A@/src -x sed -i s/a/b/",
    "fd x.ts @A@/src -X sed -i s/a/b/ {}",
    "fd -e ts x @A@/src --exec-batch perl -pi -e s/a/b/",
    "fd x.ts --search-path @A@/src --exec sed -i s/a/b/ {/}",
  ]) {
    assert.deepEqual(at(c).writes, ["edit_code@A/src"], c);
  }
  // Controls: readers, and an fd with no command.
  for (const c of ["fd x.ts @A@/src -x cat", "fd x.ts @A@/src", "find @A@/src | xargs --max-args 1 cat", "find @A@/src | xargs awk 1"]) {
    assert.ok(!at(c).caps.includes("edit_code"), c);
  }
});

test("F1-59: under design only on another repository, an fd -x or xargs --max-args writer into it is refused", posixOnly, async () => {
  const r = locked("A", "design_only");
  await table(
    r,
    ["fd x.ts @A@/src -x sed -i s/a/b/", "find @A@/src -name x.ts | xargs --max-args 1 sed -i s/a/b/", "find @A@/src -name x.ts | xargs awk -i inplace 1"],
    ["fd x.ts @A@/src -x cat", "find @A@/src -name x.ts | xargs --max-args 1 cat"],
  );
});

// ---- F1-60: a brace word past the alternate reading's limit ------------------------------------------------------------------

test("F1-60: a brace list the alternate reading does not reach is still expanded where its write is placed", posixOnly, () => {
  const f = folders();
  // More brace words than the alternate reading expands (ALT_BRACE_WORDS_MAX): only pathCaps' own expansion places
  // the touch in A/src.
  const lead = Array.from({ length: 300 }, (_, k) => `w{${k},y}`).join(" ");
  const many = placed(f.fill(`echo ${lead}; touch {@A@/src/x.ts,/tmp/y}`), f.B, f.base);
  assert.ok(many.writes.includes("edit_code@A/src"), JSON.stringify(many.writes));
  assert.ok(!many.writes.includes("edit_code@B"), JSON.stringify(many.writes));
  assert.deepEqual(placed(f.fill("touch {@A@/src/x.ts,/tmp/y}"), f.B, f.base).writes, ["edit_code@A/src"]);
});

// ---- F1-61: git branch <name> ---------------------------------------------------------------------------------------------------

test("F1-61: git branch <name> creates a branch (git_local); listing forms only read", () => {
  for (const c of ["git branch topic", "git branch --track topic origin/main", "git branch topic main", "git branch -- topic"]) {
    assert.deepEqual(capsOf(c), ["git_local"], c);
  }
  for (const c of [
    "git branch",
    "git branch --list",
    "git branch --list 'feature*'",
    "git branch -l 'feature*'",
    "git branch -a",
    "git branch -r",
    "git branch -vv",
    "git branch --show-current",
    "git branch --contains HEAD",
    "git branch --merged main",
    "git branch --points-at=HEAD",
    "git branch --sort=-committerdate",
    "git branch --format '%(refname)'",
  ]) {
    assert.deepEqual(capsOf(c), ["read"], c);
  }
});

test("F1-61: under design only, git branch <name> is refused and listing branches runs", posixOnly, async () => {
  const r = locked("B", "design_only");
  await table(r, ["git branch topic", "git branch --track topic origin/main"], ["git branch", "git branch --list", "git branch -a", "git branch --show-current"]);
});
