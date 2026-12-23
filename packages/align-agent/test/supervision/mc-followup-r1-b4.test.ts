// Follow-up review round 1, fix batch 4 (findings F1-2, F1-31, F1-32, F1-34, F1-35, F1-36, F1-37, F1-38, F1-65 and
// F1-76): the folder a shell tool is told to run in (OpenCode's workdir, Gemini CLI's dir_path and directory,
// Antigravity's Cwd, a Codex code-mode workdir), nested texts read from every folder the outer line moved to, a sourced
// cd in the write reader, names fed to xargs read back through line filters, glob folders of folder writers, find -name
// and xargs deletes placed where their names are, git variables in front of a shell and a relative --work-tree before
// -C, bracket globs, a repository named as a gh operand, and the D49 and D50 cases the review found untested. Each case
// goes through the readers a hook uses; the end-to-end cases call handleHook (online) and localMissionDenial (offline)
// on temporary repositories and ledgers. Nothing here runs a command or reaches a host. Every repository, folder,
// home, remote, branch and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedSession } from "./mc-support/fixtures.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { bracketKeptAsWritten, pipeFilter, shellWriteInfo } from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { commandFolder, normalizeTool, withCommandFolders } from "../../src/supervision/engine/normalize.ts";
import { classifyEvent, classifyOutbound, type ToolCallView } from "../../src/supervision/engine/outbound.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { supervise } from "../../src/supervision/cli.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const T = MC_T0;
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
const ORIGIN = "git@example.test:synthetic/relay.git";

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

/**
 * A repository `relay` (origin synthetic/relay, branch main) under a repo lock of `mode`, an unlocked repository
 * `other` (origin synthetic/other, branch feature-x) the session runs in, a folder in no repository, and a cp -R copy of
 * the locked repository. `check` runs one PreToolUse call online and offline: [online denied, offline denied].
 */
function lockedPair(mode: "design_only" | "draft_only", otherRemotes = "") {
  const { db, home } = tmpDb();
  const V = fakeVerifier();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-r1b4-"));
  const locked = fakeWorktreeRepo("relay", "main", base);
  const A = locked.main;
  fs.writeFileSync(path.join(locked.gitDir, "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${ORIGIN}\n${otherRemotes}`);
  fs.mkdirSync(path.join(A, "src"), { recursive: true });
  fs.writeFileSync(path.join(A, "src", "x.ts"), "1\n");
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.writeFileSync(path.join(B, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = git@example.test:synthetic/other.git\n`);
  fs.mkdirSync(path.join(B, "src"), { recursive: true });
  fs.writeFileSync(path.join(B, "src", "a.ts"), "1\n");
  fs.writeFileSync(path.join(B, "evil.ts"), "1\n");
  fs.mkdirSync(path.join(B, "app", "[slug]"), { recursive: true });
  fs.mkdirSync(path.join(B, "sub"), { recursive: true });
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  const copy = path.join(base, "relay-copy");
  fs.cpSync(A, copy, { recursive: true });
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(A, T)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  writeLockMirror(db, home, V, T);
  let n = 0;
  const check = async (harness: string, tool_name: string, tool_input: unknown, cwd: string = B): Promise<[boolean, boolean]> => {
    clearMissionCaches();
    clearRepoCache();
    clearCommonDirCache();
    const body = { session_id: "ses_synthetic_r1b4", cwd, tool_name, tool_input, tool_use_id: `call_synthetic_r1b4_${++n}` };
    const out = handleHook(db, home, parseHookInput(harness, "PreToolUse", body, new Map())!, T + n, true, null, false, true, true);
    const online = out.exit_code === 2 || /permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"(?:deny|block)"/.test(String(out.stdout ?? ""));
    const offline = await localMissionDenial(home, harness, { ...body, session_id: "ses_synthetic_r1b4_off" }, T + ++n);
    return [online, offline !== null];
  };
  /** A Claude Code Bash call: @A@, @B@ and @COPY@ name the folders. */
  const bash = (command: string, cwd: string = B) => check("claude", "Bash", { command: fill(command) }, cwd);
  const fill = (s: string): string => s.split("@A@").join(A).split("@B@").join(B).split("@COPY@").join(copy);
  return { db, home, base, A, B, plain, copy, check, bash, fill };
}

/** Assert every command is denied online and offline, and every allowed one runs, for a Bash call in `cwd`. */
async function table(r: ReturnType<typeof lockedPair>, denied: readonly string[], allowed: readonly string[], cwd?: string): Promise<void> {
  for (const c of denied) assert.deepEqual(await r.bash(c, cwd), [true, true], `denied: ${c}`);
  for (const c of allowed) assert.deepEqual(await r.bash(c, cwd), [false, false], `allowed: ${c}`);
}

// ---- F1-2: the folder a shell tool is told to run its command in ---------------------------------------------------

test("F1-2: commandFolder reads workdir, Cwd, dir_path and directory; two different folders or a value that is not text are unread", posixOnly, () => {
  assert.equal(commandFolder({ command: "ls" }, "/synthetic/b"), undefined);
  assert.equal(commandFolder({ command: "ls", workdir: "/synthetic/a" }, "/synthetic/b"), "/synthetic/a");
  assert.equal(commandFolder({ CommandLine: "ls", Cwd: "/synthetic/a" }, "/synthetic/b"), "/synthetic/a");
  assert.equal(commandFolder({ command: "ls", dir_path: "../a" }, "/synthetic/b"), "/synthetic/a");
  assert.equal(commandFolder({ command: "ls", directory: "sub" }, "/synthetic/b"), "/synthetic/b/sub");
  assert.equal(commandFolder({ command: "ls", directory: "" }, "/synthetic/b"), undefined);
  assert.equal(commandFolder({ command: "ls", workdir: "/synthetic/a", cwd: "/synthetic/a" }, "/synthetic/b"), "/synthetic/a");
  assert.equal(commandFolder({ command: "ls", workdir: "/synthetic/a", cwd: "/synthetic/b" }, "/synthetic/b"), null);
  assert.equal(commandFolder({ command: "ls", workdir: 7 }, "/synthetic/b"), null);
});

test("F1-2: the lock check reads a shell item as run in its tool's folder; the recorded item keeps the command as written", posixOnly, () => {
  const items = normalizeTool("bash", { command: "echo x > src/a.ts", workdir: "/synthetic/a" }, "/synthetic/b").items;
  assert.deepEqual(items, [{ kind: "shell", target: "echo x > src/a.ts", folder: "/synthetic/a" }, { kind: "file_edit", target: "/synthetic/a/src/a.ts", via: "shell" }]);
  assert.deepEqual(withCommandFolders(items, "/synthetic/b").map((i) => i.target), ["cd '/synthetic/a' && echo x > src/a.ts", "/synthetic/a/src/a.ts"]);
  // The call's own folder moves nothing.
  assert.deepEqual(normalizeTool("bash", { command: "git status", workdir: "/synthetic/b" }, "/synthetic/b").items, [{ kind: "git", target: "git status" }]);
  // Two folders: the command runs in a folder Align cannot follow, and a relative file it writes is not listed.
  const unread = normalizeTool("bash", { command: "echo x > src/a.ts > /synthetic/c/b.ts", workdir: "/synthetic/a", cwd: "/synthetic/c" }, "/synthetic/b").items;
  assert.deepEqual(unread.map((i) => i.target), ["echo x > src/a.ts > /synthetic/c/b.ts", "/synthetic/c/b.ts"]);
  assert.equal(withCommandFolders(unread, "/synthetic/b")[0].target, 'cd "$ALIGN_UNREAD_FOLDER" && echo x > src/a.ts > /synthetic/c/b.ts');
  // A quote is kept inside the quoted name; a line break makes the folder unread.
  assert.equal(withCommandFolders([{ kind: "shell", target: "ls", folder: "/synthetic/it's" }], "/synthetic/b", "linux")[0].target, "cd '/synthetic/it'\\''s' && ls");
  assert.equal(withCommandFolders([{ kind: "shell", target: "ls", folder: "/synthetic/a\nb" }], "/synthetic/b", "linux")[0].target, 'cd "$ALIGN_UNREAD_FOLDER" && ls');
  // A Codex code-mode exec_command with its own workdir.
  const code = normalizeTool("exec", 'await tools.exec_command({ cmd: "git push origin main", workdir: "/synthetic/a" });', "/synthetic/b", { expandCodeMode: true }).items;
  assert.deepEqual(code.find((i) => i.kind === "git"), { kind: "git", target: "git push origin main", folder: "/synthetic/a" });
});

for (const mode of ["design_only", "draft_only"] as const) {
  test(`F1-2, ${mode}: OpenCode, Gemini CLI, Antigravity and code-mode shell calls told to run in the locked repository are held online and offline`, posixOnly, async () => {
    const r = lockedPair(mode);
    const push = "git push origin HEAD:main";
    const denied: [string, string, unknown][] = [
      ["opencode", "bash", { command: push, workdir: r.A, description: "d" }],
      ["opencode", "bash", { command: "git commit -am x", workdir: r.A, description: "d" }],
      ["opencode", "bash", { command: "rm -rf src", workdir: r.A, description: "d" }],
      ["opencode", "bash", { command: push, workdir: "../relay", description: "d" }],
      ["opencode", "bash", { command: push, workdir: r.A, cwd: r.B, description: "d" }],
      ["gemini", "run_shell_command", { command: push, dir_path: r.A }],
      ["gemini", "run_shell_command", { command: push, directory: r.A }],
      ["antigravity", "run_command", { CommandLine: push, Cwd: r.A }],
      ["codex", "exec", `await tools.exec_command({ cmd: "${push}", workdir: "${r.A}" });`],
    ];
    if (mode === "design_only") denied.push(["opencode", "bash", { command: "echo x > src/x.ts", workdir: r.A, description: "d" }]);
    for (const [harness, tool, input] of denied) assert.deepEqual(await r.check(harness, tool, input), [true, true], `${harness} ${JSON.stringify(input)}`);
    for (const [harness, tool, input] of [
      ["opencode", "bash", { command: "git status", workdir: r.A, description: "d" }],
      ["opencode", "bash", { command: "git push origin feature-x", workdir: r.B, description: "d" }],
      ["opencode", "bash", { command: "echo x > src/a.ts", workdir: r.B, description: "d" }],
      ["gemini", "run_shell_command", { command: "git commit -am x", dir_path: path.join(r.B, "src") }],
    ] as const) {
      assert.deepEqual(await r.check(harness, tool, input), [false, false], `${harness} ${JSON.stringify(input)}`);
    }
  });
}

test("F1-2: the ledger reads a held call's folder as the hook did, so its payload hash matches", posixOnly, () => {
  const A = "/synthetic/relay";
  const B = "/synthetic/other";
  for (const args of [{ command: "git push origin feature-x", workdir: A }, { command: "gh pr create --title t --body b", dir_path: A }]) {
    const items = withCommandFolders(normalizeTool("bash", args, B).items, B);
    const held = classifyOutbound({ harness: "opencode", tool_name: "bash", tool_input: args, cwd: B, items } as unknown as ToolCallView);
    assert.equal(held.length, 1, args.command);
    assert.equal((held[0].args as { cwd?: string }).cwd, A);
    const kind = items[0].kind;
    for (const stored of [args, JSON.stringify(args)]) {
      const later = classifyEvent({ kind, target: args.command, tool_name: "bash", args: stored, cwd: B });
      assert.deepEqual(later.map((c) => c.payload_sha256), [held[0].payload_sha256], `${args.command} ${typeof stored}`);
    }
  }
});

// ---- F1-76: D49 everyday use, rewrites in ~/.gitconfig, and shell tools with a folder -----------------------------

test("F1-76 (D49): an ordinary repository keeps pushing and opening pull requests while the lock is live; ~/.gitconfig rewrites and tool folders are followed", posixOnly, async () => {
  const r = lockedPair("draft_only");
  // The everyday commands of an unrelated repository, with and without a remote word.
  for (const c of ["git push", "git push origin feature-x", "git push -u origin feature-x", "gh pr create --fill", "gh pr create --title t --body b", "gh pr view"]) {
    assert.deepEqual(await r.bash(c), [false, false], c);
  }
  // A rewrite in the person's ~/.gitconfig (pushInsteadOf and insteadOf) that leads to the locked remote.
  const home = process.env.HOME!;
  assert.notEqual(fs.realpathSync(home), fs.realpathSync(os.userInfo().homedir), "the test home is a temporary folder");
  const gitconfig = path.join(home, ".gitconfig");
  fs.writeFileSync(gitconfig, '[url "git@example.test:synthetic/"]\n\tpushInsteadOf = syn:\n[url "https://example.test/synthetic/"]\n\tinsteadOf = mirror:\n');
  try {
    for (const c of ["git push syn:relay feature-x", "git push mirror:relay feature-x"]) assert.deepEqual(await r.bash(c, r.copy), [true, true], c);
    assert.deepEqual(await r.bash("git push syn:other feature-x", r.copy), [false, false]);
  } finally {
    fs.rmSync(gitconfig, { force: true });
  }
  // A shell tool told to run in the copy pushes to the locked remote from there.
  assert.deepEqual(await r.check("opencode", "bash", { command: "git push origin feature-x", workdir: r.copy, description: "d" }), [true, true]);
  assert.deepEqual(await r.check("gemini", "run_shell_command", { command: "gh pr create --fill", dir_path: r.copy }), [true, true]);
  assert.deepEqual(await r.check("opencode", "bash", { command: "gh pr create --fill", workdir: r.B, description: "d" }), [false, false]);
});

// ---- F1-65: a repository named as the operand of gh repo, or by a pull request or issue URL -----------------------

test("F1-65 (D49): gh repo edit, delete, archive and sync name their repository as an operand; a pull request or issue URL names its repository", posixOnly, async () => {
  const r = lockedPair("design_only");
  const denied = [
    "gh repo edit synthetic/relay --visibility public",
    "gh repo edit example.test/synthetic/relay --visibility public",
    "gh repo edit -d 'see x/y' synthetic/relay --visibility public",
    "gh repo delete synthetic/relay --yes",
    "gh repo delete https://example.test/synthetic/relay --yes",
    "gh repo delete -- synthetic/relay --yes",
    "gh repo archive synthetic/relay --yes",
    "gh repo sync synthetic/relay",
    "gh pr merge https://example.test/synthetic/relay/pull/7 --squash",
    "gh issue close https://example.test/synthetic/relay/issues/3",
  ];
  const allowed = [
    "gh repo edit synthetic/other --visibility public",
    "gh repo edit --homepage example.test/x --visibility public",
    "gh repo view synthetic/relay",
    "gh repo sync synthetic/fork --source synthetic/relay",
    "gh pr merge https://example.test/synthetic/other/pull/7",
  ];
  await table(r, denied, allowed);
  await table(r, denied.slice(0, 4), ["gh repo edit synthetic/other --visibility public"], r.plain);
});

// ---- F1-38: bracket globs ------------------------------------------------------------------------------------------

test("F1-38: a bracket glob is a path the shell fills in: placed at the folder before it, and a cd or -C through one that matches is not followed", posixOnly, async () => {
  const r = lockedPair("design_only");
  await table(r, [
    "cp evil.ts ../[r]elay/src/x.ts",
    "echo evil > ../[r]elay/src/x.ts",
    "touch ../[r]elay/src/n.ts",
    "printf x | tee ../[r]elay/src/x.ts",
    "cp evil.ts @A@/src/[x].ts",
    "cd ../[r]elay && git commit -am x",
  ].map(r.fill), [
    "cp evil.ts src/[x].ts",
    "touch app/[slug]/page.tsx",
    // A Next.js-style folder that matches nothing but itself is followed, quoted or not.
    "cd 'app/[slug]' && git commit -am x",
    "cd app/[slug] && touch page.tsx",
  ]);
  const d = lockedPair("draft_only");
  await table(d, ["git -C ../[r]elay push origin main", "cd ../[r]elay && git push origin main"], ["git -C 'app/[slug]' status"]);
});

test("F1-38: bracketKeptAsWritten is true only when nothing on disk matches the bracket glob", posixOnly, () => {
  const base = fs.realpathSync(tmpDir("align-mc-r1b4-glob-"));
  fs.mkdirSync(path.join(base, "app", "[slug]"), { recursive: true });
  fs.mkdirSync(path.join(base, "w", "a"), { recursive: true });
  fs.mkdirSync(path.join(base, "w", "b"), { recursive: true });
  assert.equal(bracketKeptAsWritten(`${base}/app/[slug]`), true);
  assert.equal(bracketKeptAsWritten(`${base}/w/[ab]`), false);
  assert.equal(bracketKeptAsWritten(`${base}/w/[!a]`), false);
  assert.equal(bracketKeptAsWritten(`${base}/w/[cd]`), true);
  assert.equal(bracketKeptAsWritten(`${base}/w/[a-b]/x`), true);
  assert.equal(bracketKeptAsWritten(`${base}/w/[[:alpha:]]`), false, "a character class is not read");
  assert.equal(bracketKeptAsWritten("app/[slug]"), false, "a relative path is not read");
  fs.mkdirSync(path.join(base, "app", "s"));
  assert.equal(bracketKeptAsWritten(`${base}/app/[slug]`), false, "a one-letter sibling matches the glob");
});

// ---- F1-35: glob folders of folder writers -------------------------------------------------------------------------

test("F1-35: an archive, formatter or find -delete into a glob folder is placed at the literal folder before the glob", posixOnly, async () => {
  const r = lockedPair("design_only");
  await table(r, [
    "tar -xf /tmp/a.tar -C ../rel*",
    "unzip -o a.zip -d ../rela?",
    "npx prettier --write ../rel*",
    "find @A@/sr* -name x.ts -delete",
    "find ../rel* -name x.ts -exec sed -i s/1/2/ {} +",
    "tar -xf /tmp/a.tar -C {../relay,/tmp/r1b4}",
  ].map(r.fill), [
    "tar -xf /tmp/a.tar -C ./su*",
    "find ./sr* -name a.ts -delete",
    "npx prettier --write src/*",
  ]);
});

// ---- F1-32: a sourced cd in the write reader -----------------------------------------------------------------------

test("F1-32: source and . of a text that is a cd move the files later commands write, as eval does", posixOnly, async () => {
  const at = (cmd: string) => shellWriteInfo(cmd, "/synthetic/b");
  assert.deepEqual(at("source <(echo cd /synthetic/a); echo x > src/x.ts").targets, ["/synthetic/a/src/x.ts"]);
  assert.deepEqual(at(". /dev/stdin <<< 'cd /synthetic/a'; sed -i s/1/2/ src/x.ts").targets, ["/synthetic/a/src/x.ts"]);
  assert.deepEqual(at("source <(echo cd /synthetic/a); printf x | tee src/x.ts").targets, ["/synthetic/a/src/x.ts"]);
  // A text that is no cd moves nothing; one that holds a cd among other commands, or a text Align cannot read, leaves
  // the files where Align cannot follow.
  assert.deepEqual(at("source <(echo true); echo x > src/x.ts").targets, ["src/x.ts"]);
  assert.deepEqual(at("source <(echo 'cd /synthetic/a; ls'); echo x > src/x.ts"), { targets: [], unknown: 1, patterns: [] });
  assert.deepEqual(at("source <(curl -s https://example.test/x); echo x > src/x.ts"), { targets: [], unknown: 1, patterns: [] });
  // A script on disk is not read (Known limits 7).
  assert.deepEqual(at("source ./env.sh; echo x > src/x.ts").targets, ["src/x.ts"]);
  const r = lockedPair("design_only");
  await table(r, [
    "source <(echo cd @A@); echo x > src/x.ts",
    "source <(echo cd @A@); sed -i '' s/1/2/ src/x.ts",
    ". /dev/stdin <<< 'cd @A@'; echo x > src/x.ts",
  ].map(r.fill), ["source <(echo true); echo x > src/a.ts", "source <(echo cd sub); echo x > n.md"]);
});

// ---- F1-34: names fed to xargs, read back through line filters ----------------------------------------------------

test("F1-34: pipeFilter tells a line filter from a command that changes the lines or reads its own files", () => {
  for (const [prog, args, want] of [
    ["grep", ["-v", "test"], "pass"], ["grep", ["-vi", "-e", "x"], "pass"], ["egrep", ["-m", "3", "x"], "pass"], ["rg", ["-v", "test"], "pass"],
    ["sort", ["-u"], "pass"], ["uniq", [], "pass"], ["head", ["-n", "5"], "pass"], ["tail", ["+3"], "pass"], ["tac", [], "pass"], ["cat", [], "pass"],
    ["grep", ["-n", "x"], "transform"], ["grep", ["-o", "x"], "transform"], ["grep", ["--count", "x"], "transform"], ["rg", ["-r", "y", "x"], "transform"],
    ["uniq", ["-c"], "transform"], ["head", ["-c", "5"], "transform"], ["cat", ["-n"], "transform"],
    ["grep", ["-r", "x"], null], ["grep", ["x", "src"], null], ["grep", ["-d", "recurse", "x"], null], ["sort", ["list"], null], ["shuf", ["-e", "a"], null],
    ["awk", ["1"], null], ["cut", ["-c1-"], null],
  ] as const) {
    assert.equal(pipeFilter(prog, args), want, `${prog} ${args.join(" ")}`);
  }
});

test("F1-34: a writer fed through xargs after grep, rg, sort or head writes where the first command's names are", posixOnly, async () => {
  const r = lockedPair("design_only");
  await table(r, [
    "find @A@ -name '*.ts' | grep -v test | xargs sed -i s/1/2/",
    "find @A@ -name '*.ts' | rg -v test | xargs sed -i s/1/2/",
    "find @A@ -name '*.ts' | grep -v test | xargs rm",
    "git -C @A@ ls-files | grep ts | xargs sed -i s/1/2/",
    "find @A@ -name '*.ts' | sort -u | head -3 | xargs sed -i s/1/2/",
    // A filter that changes the lines gives names Align cannot place.
    "find @A@ -name '*.ts' | grep -n x | xargs sed -i s/1/2/",
  ].map(r.fill), [
    "find . -name '*.ts' | grep -v test | xargs sed -i s/1/2/",
    "grep -rl foo . | xargs sed -i s/foo/bar/",
    "git ls-files | grep ts | sort | xargs sed -i s/1/2/",
  ]);
});

// ---- F1-31: nested texts read from every folder the outer line moved to -------------------------------------------

test("F1-31: a nested text or substitution after a quoted, escaped, eval'd or sourced cd is read in that folder", posixOnly, async () => {
  const d = lockedPair("draft_only");
  await table(d, [
    "eval 'cd @A@'; bash -c 'git push origin main'",
    'eval "cd @A@"; bash -c \'git push origin main\'',
    "eval 'cd @A@ && bash -c \"git push origin main\"'",
    "source /dev/stdin <<< 'cd @A@'; bash -c 'git push origin main'",
    "\\cd @A@; bash -c 'git push origin main'",
    "eval 'cd @A@'; bash -c 'git commit -am x'",
  ].map(d.fill), ["git push origin feature-x", "bash -c 'git push origin feature-x'", "cd sub && bash -c 'git commit -am x'"]);
  const r = lockedPair("design_only");
  await table(r, [
    "cd @A@ && bash -c 'touch src/n.ts'",
    "cd @A@ && sh -c 'echo x > src/x.ts'",
    "cd @A@ && sh -c 'npx prettier --write src'",
    "cd @A@ && bash -c 'cp evil.ts src/x.ts'",
    'cd @A@ && echo "$(touch src/n.ts)"',
  ].map(r.fill), [
    "bash -c 'touch src/n.ts'",
    "cd sub && bash -c 'touch n.ts'",
    // A nested text before the cd runs where the line started.
    "bash -c 'touch n.ts'; cd @A@".replace("@A@", r.A),
  ]);
});

// ---- F1-36: find -name and xargs deletes placed where their names are ---------------------------------------------

test("F1-36: find -name ... -exec rm -rf and an xargs rm -rf name targets under the folders their names come from", posixOnly, async () => {
  const ctx: DestructiveContext = { cwd: "/synthetic/other", repo_root: "/synthetic/other", home: "/synthetic/home", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
  const hits = (c: string) => destructiveShell(c, ctx).map((h) => ({ target: h.target, cwd: h.cwd }));
  assert.deepEqual(hits("find /synthetic/relay -name src -exec rm -rf {} +"), [{ target: "/synthetic/relay/**/src", cwd: "/synthetic/other" }]);
  assert.deepEqual(hits("find /synthetic/relay /synthetic/x -name src -exec rm -r {} \\;"), [
    { target: "/synthetic/relay/**/src", cwd: "/synthetic/other" }, { target: "/synthetic/x/**/src", cwd: "/synthetic/other" },
  ]);
  assert.deepEqual(hits("echo /synthetic/relay/src | xargs rm -rf"), [{ target: "/synthetic/relay/src", cwd: "/synthetic/other" }]);
  assert.deepEqual(hits("find /synthetic/relay -name src | grep -v keep | xargs rm -rf"), [{ target: "/synthetic/relay/**", cwd: "/synthetic/other" }]);
  // Names Align cannot follow are placed nowhere, not where the command runs.
  assert.deepEqual(hits("cat list | xargs rm -rf"), [{ target: null, cwd: null }]);
  assert.deepEqual(hits("find /synthetic/relay -name src | grep -n x | xargs rm -rf"), [{ target: null, cwd: null }]);
  const r = lockedPair("draft_only");
  await table(r, [
    "find @A@ -name src -exec rm -rf {} +",
    "find @A@ -type d -name src -exec rm -rf {} \\;",
    "echo @A@/src | xargs rm -rf",
    "find @A@ -maxdepth 1 -name src | xargs rm -rf",
    "find @A@ -name src | grep -v keep | xargs rm -rf",
  ].map(r.fill), [
    "find . -name src -exec rm -rf {} +",
    "find . -type d -name __pycache__ -exec rm -rf {} +",
    "echo build | xargs rm -rf",
    "find . -name '*.log' | xargs rm -f",
  ]);
});

// ---- F1-37: git variables in front of a shell, and a relative --work-tree before -C --------------------------------

test("F1-37: GIT_WORK_TREE in front of a shell reaches its git commands, and --work-tree is read after every -C", posixOnly, async () => {
  const ctx: DestructiveContext = { cwd: "/synthetic/other", repo_root: "/synthetic/other", home: "/synthetic/home", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
  const where = (c: string) => destructiveShell(c, ctx).map((h) => h.cwd);
  assert.deepEqual(where("git --work-tree=. -C /synthetic/relay checkout -- ."), ["/synthetic/relay"]);
  assert.deepEqual(where("git -C /synthetic/relay --work-tree=. checkout -- ."), ["/synthetic/relay"]);
  assert.ok(where("GIT_WORK_TREE=/synthetic/relay bash -c 'git checkout -- .'").includes("/synthetic/relay"));
  const r = lockedPair("draft_only");
  await table(r, [
    "GIT_WORK_TREE=@A@ bash -c 'git clean -fdx'",
    "env GIT_WORK_TREE=@A@ sh -c 'git clean -fdx'",
    "GIT_WORK_TREE=@A@ sh -c 'git checkout -- .'",
    "git --work-tree=. -C @A@ clean -fdx",
    "git --work-tree=. -C @A@ checkout -- .",
  ].map(r.fill), ["GIT_WORK_TREE=. bash -c 'git clean -fdx'", "git --work-tree=. -C sub status"]);
});

// ---- F1-76 (D50): the person route of align supervise steer, in process --------------------------------------------

test("F1-76 (D50): align supervise steer from a shell that fails the person check is sent as another agent's message; from the person it keeps its mode", async () => {
  const base = fs.realpathSync(tmpDir("align-mc-r1b4-steer-"));
  const sup = path.join(base, "sup");
  const db = openDb(path.join(sup, "align.db"));
  const now = Date.now();
  seedSession(db, { session_id: "ses_synthetic_steer", started_at: now - 60_000, last_active_at: now - 60_000 });
  const env = { ...process.env, HOME: path.join(base, "home"), ALIGN_HOME: path.join(base, "home", ".align"), ALIGN_SUPERVISION_HOME: sup };
  const run = async (person: boolean, message: string): Promise<{ code: number; out: string }> => {
    const out: string[] = [];
    const o = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string | Uint8Array) => typeof s === "string" ? (out.push(s), true) : o(s)) as typeof process.stdout.write;
    try {
      const code = await supervise(["steer", JSON.stringify({ target: "ses_synthetic_steer", mode: "mid_turn_interrupt", message })], env, { personPresent: person });
      return { code, out: out.join("") };
    } finally {
      process.stdout.write = o;
    }
  };
  try {
    const agent = await run(false, "synthetic message from an agent shell");
    assert.equal(agent.code, 0, agent.out);
    assert.equal(JSON.parse(agent.out).sent_as, "agent_message");
    const person = await run(true, "synthetic message from the person");
    assert.equal(person.code, 0, person.out);
    assert.equal(JSON.parse(person.out).sent_as, undefined);
    const rows = db.prepare("SELECT body, mode, origin FROM mailbox_messages ORDER BY created_at, rowid").all() as { body: string; mode: string; origin: string | null }[];
    const byBody = new Map(rows.map((x) => [x.body, x]));
    const fromAgent = [...byBody.entries()].find(([b]) => b.includes("from an agent shell"))?.[1];
    const fromPerson = byBody.get("synthetic message from the person");
    assert.equal(fromAgent?.mode, "mid_turn_advisory");
    assert.equal(fromAgent?.origin, "agent_peer");
    assert.equal(fromPerson?.mode, "mid_turn_interrupt");
    assert.notEqual(fromPerson?.origin, "agent_peer");
  } finally {
    db.close();
  }
});

test("strict repository locks retain every remote from lock time and protect current destinations online and offline", posixOnly, async () => {
  for (const mode of ["design_only", "draft_only"] as const) {
    const r = lockedPair(mode, '[remote "upstream"]\n url = git@example.test:synthetic/base.git\n pushurl = https://example.test/synthetic/write.git\n');
    const config = path.join(r.A, ".git", "config");
    fs.writeFileSync(config, '[remote "fork"]\n url = https://example.test/synthetic/current.git\n');
    writeLockMirror(r.db, r.home, fakeVerifier(), T + 1);
    const destinations = ["base", "write", "relay", "current"];
    await table(r, [
      ...destinations.map(name => `git push git@example.test:synthetic/${name}.git feature-x`),
      "gh issue create -R synthetic/base --title sample --body sample",
      "gh release create v1 -R synthetic/current --notes sample",
    ], ["git push origin feature-x", "gh issue list -R synthetic/base"]);
  }
});

test("an explicit config file uses its owning repository and keeps read-only queries available", posixOnly, async () => {
  const r = lockedPair("design_only");
  await table(r, [
    "git config -f @A@/.git/config remote.origin.url example.test",
    "git config --file=@A@/.git/config remote.origin.url example.test",
  ], [
    "git config --file=@A@/.git/config --get remote.origin.url",
    "git config --file=@B@/.git/config remote.origin.url example.test",
  ]);
});

test("unreadable commands are held only in scope, with the same online and offline result", posixOnly, async () => {
  for (const mode of ["design_only", "draft_only"] as const) {
    const r = lockedPair(mode);
    await table(r, ["eval 'echo @A@/src'", "alias query='ls @A@'"], [
      "eval 'echo @B@/src'", "cat @A@/src/x.ts", "echo @A@-other", "alias query='ls @A@-sibling'",
    ]);
    await table(r, ["eval 'echo sample'", "echo `pwd`", "bash -c 'alias example=pwd'"], [
      "git status --short | head -5", "echo 'example text'", "A=1 ls && pwd",
    ], r.A);
  }
});
