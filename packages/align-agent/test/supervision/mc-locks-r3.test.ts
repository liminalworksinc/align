// Round 3 final review, batch 4: the person's locks against code run in the current shell by eval, source or `.` and
// shells a wrapper moves (R3-33), git's --git-dir/--work-tree and GIT_DIR/GIT_WORK_TREE (R3-34), brace lists (R3-35),
// find -exec, xargs, perl -i, ruby -i and package managers (R3-36), a recursive copy with a glob source (R3-37), a
// one-operand `ln -s` and a cd into a link (R3-38), git files named in other letters, edited in place or written as a
// folder (R3-39), the branch moves of switch --force-, worktree add -B, filter-branch, filter-repo and `git branch
// --mov` (R3-40), repositories kept in a temp folder (R3-42), and the missing-folder refusal (R3-20). Every session,
// repository, folder and command here is SYNTHETIC (ses_synthetic_* sessions, temporary folders); the hook processes
// started here get a temporary HOME, and nothing reaches a host.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell } from "../../src/supervision/engine/destructive.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { shellOutbound } from "../../src/supervision/engine/outbound.ts";
import { sourcedText } from "../../src/supervision/engine/shell-unwrap.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { HOME_GONE_TEXT, LOCK_SEEN_FILE, MIRROR_FILE, notedHomeGone, noteLockSeen } from "../../src/supervision/lock-refusal.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { supervisionHomeNote } from "../../src/supervision/v3/armed.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir, tmpRepoDir } from "./helpers.ts";

const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const T = MC_T0;
const V = fakeVerifier();
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
/** Whether file names ignore case on this machine (git refs in other letters are the same files). */
const FOLDS = process.platform === "darwin" || process.platform === "win32";

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

type Mode = "design_only" | "draft_only";

/**
 * A repository `locked` (branch main) and a sibling `other` (feature-x) the session runs in, under `base` (a fresh
 * temporary folder unless given); the lock (protect_main) is on `locked`, or on `other` itself with `lockOther`.
 */
function twoRepos(mode: Mode, opts: { lockOther?: boolean; base?: string } = {}) {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = opts.base ?? fs.realpathSync(tmpRepoDir("align-mc-r3b4-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.mkdirSync(path.join(A, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  fs.writeFileSync(path.join(B, "evil.ts"), "1\n");
  fs.mkdirSync(path.join(B, "src"), { recursive: true });
  fs.writeFileSync(path.join(B, "src", "a.ts"), "1\n");
  fs.mkdirSync(path.join(B, "sub", "locked", "src"), { recursive: true });
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(opts.lockOther ? B : A, T)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  writeLockMirror(db, home, V, T);
  let n = 0;
  /** [online denied, offline denied] for a Bash call from B. */
  const check = async (command: string): Promise<[boolean, boolean]> => {
    const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_r3b4", cwd: B, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_r3b4_${++n}` }, new Map())!;
    const out = handleHook(db, home, input, T + n, true, null, false, true, true);
    const off = await localMissionDenial(home, "claude", { session_id: "ses_synthetic_r3b4_off", cwd: B, tool_name: "Bash", tool_input: { command } }, T + ++n);
    return [out.exit_code === 2, off !== null];
  };
  return { base, A, B, check };
}

async function expectAll(check: (c: string) => Promise<[boolean, boolean]>, commands: readonly string[], denied: boolean): Promise<void> {
  for (const c of commands) assert.deepEqual(await check(c), [denied, denied], `${denied ? "denied" : "allowed"}: ${c}`);
}

// ---- R3-33: eval, source and `.` run in this shell; a wrapper's folder reaches the shell it starts -------------------

test("R3-33: a cd run by eval, by source or `.` of stdin or a static <(...), and the folder env -C or sudo -D gives a shell, place what follows in the locked repository", posixOnly, async () => {
  const draft = twoRepos("draft_only");
  try {
    await expectAll(draft.check, [
      `eval cd ${draft.A} && rm -rf src`,
      `eval cd ${draft.A}; rm -rf src`,
      `eval 'cd ${draft.A}' && rm -rf src`,
      `eval cd ${draft.A} && find . -delete`,
      `env -C ${draft.A} sh -c 'rm -rf src'`,
      `sudo -D ${draft.A} sh -c 'rm -rf src'`,
      `source /dev/stdin <<< 'cd ${draft.A}'; rm -rf src`,
      `source /dev/stdin <<< 'cd ${draft.A}'; git push origin main`,
      `. <(echo cd ${draft.A}); git push origin main`,
      `. <(echo cd ${draft.A}); git commit -am wip`,
      // A sourced text Align cannot read leaves the folder unknown.
      "source /dev/stdin; rm -rf src",
      `eval cd ${draft.A} && git push origin main`,
      `env -C ${draft.A} git push origin main`,
      `sudo -D ${draft.A} rm -rf src`,
    ], true);
    await expectAll(draft.check, ["rm -rf build", `env -C ${draft.A} true; rm -rf src`, "source ./env.sh; rm -rf build", "eval echo hi && rm -rf build"], false);
  } finally {
    setGuardVerifier(null);
  }
  const design = twoRepos("design_only");
  try {
    await expectAll(design.check, [`source <(echo cd ${design.A}); touch src/n.ts`, `. /dev/stdin <<< 'cd ${design.A}'; touch src/n.ts`, `eval cd ${design.A} && rm -rf src`], true);
    await expectAll(design.check, ["touch src/n.ts", `. <(echo cd ${design.B}); touch src/n.ts`], false);
  } finally {
    setGuardVerifier(null);
  }
});

test("R3-33: the destructive reader places hits after eval, source and a moved shell in the folder they run in", () => {
  const ctx = { cwd: "/synthetic/other", repo_root: "/synthetic/other", home: "/synthetic/home", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, branch: "feature-x" };
  const at = (command: string) => destructiveShell(command, ctx).map((h) => [h.rule, h.cwd]);
  assert.deepEqual(at("env -C /synthetic/locked sh -c 'rm -rf src'"), [["rm_recursive_force", "/synthetic/locked"]]);
  assert.deepEqual(at("eval cd /synthetic/locked && rm -rf src"), [["rm_recursive_force", "/synthetic/locked"]]);
  assert.deepEqual(at("source /dev/stdin <<< 'cd /synthetic/locked'; rm -rf src"), [["rm_recursive_force", "/synthetic/locked"]]);
  assert.deepEqual(at(". <(echo cd /synthetic/locked); rm -rf src"), [["rm_recursive_force", "/synthetic/locked"]]);
  // Read from two folders, or from a folder Align cannot read: no one folder.
  assert.deepEqual(at("env -C /synthetic/locked sh -c 'rm -rf src'; sh -c 'rm -rf src'"), [["rm_recursive_force", null]]);
  assert.deepEqual(at("source /dev/stdin; rm -rf src"), [["rm_recursive_force", null]]);
  assert.deepEqual(at("source ./env.sh; rm -rf src"), [["rm_recursive_force", "/synthetic/other"]]);
  // The outbound reader binds a push after a sourced cd to that folder, or to none when the text cannot be read.
  const pushAt = (command: string) => (shellOutbound(command, "/synthetic/other")[0]?.args as { cwd?: string | null }).cwd;
  assert.equal(pushAt("source /dev/stdin <<< 'cd /synthetic/locked'; git push origin feature-x"), "/synthetic/locked");
  assert.equal(pushAt(". <(echo cd /synthetic/locked); git push origin feature-x"), "/synthetic/locked");
  assert.equal(pushAt("source /dev/stdin; git push origin feature-x"), null);
  assert.equal(pushAt("source ./env.sh; git push origin feature-x"), "/synthetic/other");
  assert.equal(sourcedText("source /dev/stdin <<< 'cd /x'"), "cd /x");
  assert.equal(sourcedText(". <(curl -s https://example.invalid/x)"), null);
  assert.equal(sourcedText("source ./env.sh"), undefined);
});

// ---- R3-34: --git-dir, --work-tree, GIT_DIR and GIT_WORK_TREE ----------------------------------------------------------

test("R3-34: git pointed at a locked repository by --git-dir, --work-tree, GIT_DIR or GIT_WORK_TREE is placed there", posixOnly, async () => {
  const draft = twoRepos("draft_only");
  const { A, B } = draft;
  try {
    await expectAll(draft.check, [
      `git --work-tree=${A} clean -fdx`,
      `GIT_DIR=${A}/.git GIT_WORK_TREE=${A} git clean -fdx`,
      `git --git-dir=${A}/.git --work-tree=${A} clean -fdx`,
      `git --git-dir=${A}/.git --work-tree=${A} checkout -f main`,
      `export GIT_WORK_TREE=${A}; git clean -fdx`,
      `git -C ${A} clean -fdx`,
      `git --git-dir=${A}/.git commit -am x`,
    ], true);
    await expectAll(draft.check, ["git clean -fdx", `GIT_DIR=${B}/.git git commit -am x`, `git --work-tree=${A} status`], false);
  } finally {
    setGuardVerifier(null);
  }
  const design = twoRepos("design_only");
  try {
    const L = design.A;
    await expectAll(design.check, [
      `GIT_DIR=${L}/.git GIT_WORK_TREE=${L} git checkout -- src`,
      `export GIT_DIR=${L}/.git GIT_WORK_TREE=${L}; git checkout -- src`,
      `GIT_DIR=${L}/.git; GIT_WORK_TREE=${L}; export GIT_DIR GIT_WORK_TREE; git stash`,
      `git --git-dir=${L}/.git --work-tree=${L} stash`,
      `git --git-dir=${L}/.git --work-tree=${L} rm -r src`,
      `git --work-tree=${L} checkout HEAD -- src`,
      `GIT_WORK_TREE=${L} git checkout HEAD -- src`,
      `eval export GIT_DIR=${L}/.git GIT_WORK_TREE=${L}; git stash`,
      // A repository Align cannot read: unplaced, so held while a lock is set elsewhere.
      "GIT_DIR=$X git stash",
    ], true);
    await expectAll(design.check, ["git stash", `git --git-dir=${design.B}/.git --work-tree=${design.B} stash`, `git --git-dir=${L}/.git log`], false);
  } finally {
    setGuardVerifier(null);
  }
});

test("R3-34: the destructive reader places git's file rules at the work tree and its ref rules at the git dir's repository", () => {
  const ctx = { cwd: "/synthetic/other", repo_root: "/synthetic/other", home: "/synthetic/home", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, branch: "feature-x" };
  const at = (command: string) => destructiveShell(command, ctx).map((h) => [h.rule, h.cwd]);
  assert.deepEqual(at("git --work-tree=/synthetic/locked clean -fdx"), [["git_clean_force", "/synthetic/locked"]]);
  assert.deepEqual(at("GIT_DIR=/synthetic/locked/.git GIT_WORK_TREE=/synthetic/locked git clean -fdx"), [["git_clean_force", "/synthetic/locked"]]);
  assert.deepEqual(at("git --git-dir=/synthetic/locked/.git branch -D main"), [["git_branch_delete_protected", "/synthetic/locked"]]);
  assert.deepEqual(at("export GIT_WORK_TREE=/synthetic/locked; git clean -fdx"), [["git_clean_force", null]]);
  assert.deepEqual(at("git clean -fdx"), [["git_clean_force", "/synthetic/other"]]);
});

// ---- R3-35: brace lists --------------------------------------------------------------------------------------------------

test("R3-35: a brace list whose forms name a locked repository's files is expanded and each form placed", posixOnly, async () => {
  const { A, B, check } = twoRepos("design_only");
  try {
    await expectAll(check, [
      `printf evil | tee {${A}/src/x.ts,/dev/null}`,
      `sed -i '' s/1/2/ {${A}/src/x.ts,evil.ts}`,
      `touch {${A},.}/src/n.ts`,
      `cp evil.ts {${A}/src/x.ts,}`,
      `echo evil > {${A}/src/x.ts,}`,
      `printf evil | tee {${A},${B}}/src/x.ts`,
      `rm {${A}/src.ts,nothing}`,
      `for f in {${A}/src/x.ts,y}; do echo evil > $f; done`,
      `cd src && tee {${A}/src/x.ts,y}`,
      `tee ${A}/src/{x,y}.ts`,
    ], true);
    await expectAll(check, ["touch {a,b}.ts", "printf x | tee {a,b}.ts", `touch {${B},.}/src/n.ts`, "echo hi > {/dev/null,x.log}"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-36: find -exec, xargs, perl -i, ruby -i, package managers ------------------------------------------------------

test("R3-36: writes through find -exec, xargs, parallel, perl -i, ruby -i or a package manager into a locked repository are placed there", posixOnly, async () => {
  const { A, check } = twoRepos("design_only");
  try {
    await expectAll(check, [
      `find ${A} -name x.ts -exec sed -i '' s/1/2/ {} +`,
      `find ${A} -name x.ts -exec cp evil.ts {} ';'`,
      `find ${A} -name x.ts | xargs sed -i '' s/1/2/`,
      `grep -rl 1 ${A}/src | xargs sed -i '' s/1/2/`,
      `echo ${A}/src/x.ts | xargs rm`,
      `parallel sed -i s/1/2/ ::: ${A}/src/x.ts`,
      `parallel -j 4 sed -i s/1/2/ ::: ${A}/src/x.ts`,
      // Names from a producer Align cannot read: unplaced.
      "cat list | xargs sed -i '' s/1/2/",
      `perl -pi -e s/1/2/ ${A}/src/x.ts`,
      `perl -i.bak -pe s/1/2/ ${A}/src/x.ts`,
      `ruby -i -pe x ${A}/src/x.ts`,
      `cd ${A} && npm install`,
      `npm --prefix ${A} run format`,
      `pnpm -C ${A} add lodash`,
      `yarn --cwd ${A} format`,
      `npx --prefix ${A} prettier --write .`,
      `go -C ${A} get example.com/x`,
      `cd ${A} && npm run format`,
      `cd ${A} && npx prettier --write src`,
    ], true);
    await expectAll(check, [
      "find . -name x.ts -exec sed -i '' s/1/2/ {} +",
      `find ${A} -name x.ts -exec cat {} +`,
      `find ${A} -name x.ts | xargs grep 1`,
      "grep -rl 1 src | xargs sed -i '' s/1/2/",
      "perl -pi -e s/1/2/ src/a.ts",
      `perl -ne print ${A}/src/x.ts`,
      "npm install",
      `npm --prefix ${A} ls`,
      `pnpm -C ${A} list`,
    ], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-37: a recursive copy with a glob source -------------------------------------------------------------------------

test("R3-37: a recursive copy whose source is a glob or brace list writes anything under the destination", posixOnly, async () => {
  const { base, check } = twoRepos("design_only");
  try {
    await expectAll(check, [`cp -R sub/* ${base}/`, `rsync -a sub/* ${base}/`, `cp -R sub/{locked,x} ${base}/`, `cp -R sub/ ${base}/`, `cp -R sub/locked ${base}/`], true);
    await expectAll(check, ["cp -R sub/* build/", "cp -R sub/* /tmp/"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-38: one-operand ln -s and a cd into a link -----------------------------------------------------------------------

test("R3-38: `ln -s <repo>` with no destination, and a cd or git -C into a link made earlier in the call, reach the linked repository", posixOnly, async () => {
  const { A, check } = twoRepos("draft_only");
  try {
    await expectAll(check, [
      `ln -s ${A} && git -C locked push origin main`,
      "ln -s ../locked && git -C locked push origin main",
      "ln -s ../locked && cd locked && git commit -am x",
      "ln -s ../locked locked && cd locked && git commit -am x",
      "ln -s ../locked lk && cd lk/src && git commit -am x",
      `ln -s ${A} locked && git -C locked push origin main`,
    ], true);
    await expectAll(check, ["ln -s ../locked && touch notes.md", "ln -s ../locked lk && cd lk && git status", "ln -s src/a.ts && git commit -am x"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-39: git files in other letters, edited in place, or written as a folder ----------------------------------------

test("R3-39: main's ref named in other letters (where names ignore case), edited by perl or ruby -i, or written as a folder needs git_main", posixOnly, async () => {
  // The session runs in its own locked repository on feature-x; main has no loose ref (as after `git pack-refs`).
  const { check } = twoRepos("draft_only", { lockOther: true });
  try {
    const cased = [
      "git rev-parse feature-x > .git/refs/heads/MAIN",
      "git rev-parse feature-x > .GIT/refs/heads/main",
      "git rev-parse feature-x > .git/refs/HEADS/main",
      "git rev-parse feature-x > .git/refs/heads/Main",
      "cp .git/refs/heads/feature-x .Git/refs/heads/main",
    ];
    await expectAll(check, cased, FOLDS);
    await expectAll(check, [
      "perl -pi -e 's/.*/abc/' .git/refs/heads/main",
      "ruby -i -pe x .git/HEAD",
      "rsync -a /tmp/refs/ .git/refs/",
      "tar -xf refs.tar -C .git",
      "unzip -o refs.zip -d .git",
      "sed -i '' s/a/b/ .git/refs/heads/main",
    ], true);
    await expectAll(check, ["git rev-parse feature-x > .git/refs/heads/topic", "perl -pi -e 's/a/b/' .git/config", "tar -xf refs.tar -C .git/hooks", "echo x > .git/refs/heads/feature-x"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-40: switch --force-, worktree add -B, filter-branch, filter-repo, branch --mov ---------------------------------

test("R3-40: git switch --force-, filter-branch and filter-repo move main; git branch --mov and --cop write", posixOnly, async () => {
  const draft = twoRepos("draft_only", { lockOther: true });
  try {
    await expectAll(draft.check, [
      "git switch --force- main feature-x",
      "git switch --force-c main feature-x",
      "git filter-branch -f --msg-filter cat -- main",
      "git filter-branch --index-filter 'git rm --cached x' -- --all",
      "git filter-repo --path secret --invert-paths",
      "git branch --forc main HEAD",
    ], true);
    await expectAll(draft.check, ["git switch --force-create topic feature-x", "git filter-branch -f --msg-filter cat -- feature-x"], false);
  } finally {
    setGuardVerifier(null);
  }
  const design = twoRepos("design_only", { lockOther: true });
  try {
    await expectAll(design.check, ["git branch --mov topic topic2", "git branch --cop topic topic3"], true);
    // Ambiguous prefixes git itself refuses, and listing.
    await expectAll(design.check, ["git branch --for", "git branch --co", "git branch --list"], false);
  } finally {
    setGuardVerifier(null);
  }
});

test("R3-40: capabilitiesOf rates worktree add -B main as git_main", async () => {
  const { capabilitiesOf } = await import("../../src/supervision/engine/mode-rules.ts");
  const { normalizeTool } = await import("../../src/supervision/engine/normalize.ts");
  const REPO = "/synthetic/home/relay-refactor";
  const caps = (command: string) => capabilitiesOf(normalizeTool("Bash", { command }, REPO).items, [], { git_branch: "feature-x", cwd: REPO, repo_root: REPO, home: "/synthetic/home", platform: "linux" });
  assert.equal(caps("git worktree add --force -B main /synthetic/wt feature-x").has("git_main"), true);
  assert.equal(caps("git worktree add -b main /synthetic/wt").has("git_main"), true);
  assert.equal(caps("git worktree add /synthetic/wt feature-x").has("git_main"), false);
});

// ---- R3-42: repositories kept in a temp folder ---------------------------------------------------------------------------

test("R3-42: a locked repository kept under /tmp is held, from inside it and from a sibling, and a tree write at the temp folder reaches it", posixOnly, async (t) => {
  const own = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-r3b4-"));
  t.after(() => fs.rmSync(own, { recursive: true, force: true }));
  const inside = twoRepos("design_only", { lockOther: true, base: own });
  try {
    await expectAll(inside.check, ["rm src/a.ts", "mv src/a.ts src/b.ts", "npx prettier --write src/a.ts", "echo x > evil.ts"], true);
  } finally {
    setGuardVerifier(null);
  }
  const sib = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-r3b4-"));
  t.after(() => fs.rmSync(sib, { recursive: true, force: true }));
  const sibling = twoRepos("design_only", { base: sib });
  try {
    await expectAll(sibling.check, [
      `echo x > ${sibling.A}/src/x.ts`,
      `tar -xf /tmp/a.tar -C ${sibling.base}`,
      "tar -xf /tmp/a.tar -C /tmp",
      "find /tmp -name '*.ts' -delete",
      "rsync -a --delete /tmp/empty/ /tmp/",
      "unzip -o a.zip -d /tmp",
      `rm -rf ${sibling.base}/*`,
    ], true);
    await expectAll(sibling.check, ["echo x > /tmp/x.log", "cp a.log /tmp", "rm -rf /tmp/align-mc-r3b4-none-synthetic", "touch src/n.ts"], false);
  } finally {
    setGuardVerifier(null);
  }
});

// ---- R3-20: the missing supervision folder -----------------------------------------------------------------------------

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function runHook(payload: unknown, env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, "src", "hook.ts"), "claude", "PreToolUse", "--post-tool-use"], { env: mcChildEnv({ ...process.env, ...env }), cwd: PACKAGE });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("R3-20: a missing noted supervision folder refuses calls only after the hook saw a lock live in it, and the text names `align on`", () => {
  const root = fs.realpathSync(tmpDir("align-mc-r3b4-gone-"));
  const alignHome = path.join(root, ".align");
  fs.mkdirSync(alignHome);
  const note = supervisionHomeNote(alignHome);
  fs.writeFileSync(note, `${path.join(root, "align-trial")}\n`);
  assert.equal(notedHomeGone(note), false, "a trial folder deleted with no lock seen refuses nothing");
  noteLockSeen(alignHome, true);
  assert.equal(fs.existsSync(path.join(alignHome, LOCK_SEEN_FILE)), true);
  assert.equal(notedHomeGone(note), true);
  noteLockSeen(alignHome, false);
  assert.equal(notedHomeGone(note), false);
  assert.match(HOME_GONE_TEXT, /`align on`/);
  assert.doesNotMatch(HOME_GONE_TEXT, /supervise up/);
});

test("R3-20: src/hook.ts marks a lock seen in the noted folder, clears the mark when none is live, and lets calls run after a lockless folder is deleted", posixOnly, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const alignHome = path.join(root, ".align");
  const sup = path.join(root, "align-trial");
  const repo = path.join(root, "relay-refactor");
  fs.mkdirSync(alignHome, { recursive: true });
  fs.mkdirSync(path.join(sup, "v3"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(repo);
  fs.writeFileSync(supervisionHomeNote(alignHome), `${sup}\n`);
  const env = { HOME: root, ALIGN_HOME: alignHome, ALIGN_SUPERVISION_HOME: "", ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
  let n = 0;
  const call = () => runHook({ session_id: "ses_synthetic_seen", tool_use_id: `call_synthetic_seen_${++n}`, cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, env);
  const marker = path.join(alignHome, LOCK_SEEN_FILE);
  // A mirror whose lock is live: the hook marks it (whatever the offline check then says about this call).
  fs.writeFileSync(path.join(sup, MIRROR_FILE), `{"live_until":${Date.now() + 3_600_000},"locks":[]}`, { mode: 0o600 });
  const locked = await call();
  assert.equal(locked.code, 0, locked.stderr);
  assert.equal(fs.existsSync(marker), true, "a live lock in the noted folder is marked");
  // The lock ends: the mark goes.
  fs.rmSync(path.join(sup, MIRROR_FILE));
  const free = await call();
  assert.equal(free.code, 0, free.stderr);
  assert.equal(fs.existsSync(marker), false, "no live lock, no mark");
  // The trial folder is deleted later: calls still run.
  fs.rmSync(sup, { recursive: true, force: true });
  const after = await call();
  assert.equal(after.code, 0, after.stderr);
  assert.equal(after.stdout ? JSON.parse(after.stdout).hookSpecificOutput?.permissionDecision : undefined, undefined, after.stdout);
});
