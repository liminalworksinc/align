// Follow-up review round 1, fix batch 2 (findings F1-17, F1-18, F1-20, F1-21, F1-22, F1-23, F1-63, F1-66 and F1-67):
// where a push or a pull request reaches under D49 (every config file git reads, include files, continued lines, no
// silent cap on a remote's URLs; variables the line exported and `-c` after a global option; a local path by absolute
// path or file URL; git send-pack and http-push; a push with no remote named), `git -C ~-` placed in the current
// repository, copies into the supervision home through `-Rt`, an abbreviated `--target-directory` or a reader's output,
// MCP reads of the supervision home, and GNU ln's abbreviated --no-target-directory. Each table goes through the readers
// a hook uses; the end-to-end cases call handleHook (online) and localMissionDenial (offline) on temporary repositories
// and ledgers. Nothing here runs a command or reaches a host. Every repository, folder, home, remote, branch and command
// is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo } from "./mc-support/fixtures.ts";
import { APPROVALS_HOME_TEXT, APPROVALS_TAMPER_TEXT, approvalsTamperReason, mcpApprovalsTamperReason } from "../../src/supervision/engine/guard-text.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { capabilitiesOf, REMOTE_UNKNOWN_TEXT, remoteReach } from "../../src/supervision/engine/mode-rules.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { shellOutbound, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const T = MC_T0;
const V = fakeVerifier();
const posixOnly = { skip: process.platform === "win32" ? "POSIX paths and shells" : false };
const ORIGIN = "git@example.test:synthetic/relay.git";
const KEY = "example.test/synthetic/relay";

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

type Mode = "design_only" | "draft_only";

/**
 * A repo lock on `relay` (origin ORIGIN, branch feature-x, protect_main), an unrelated repository `other` the session
 * runs in, and a cp -R copy of relay. `both` gives [online refusal text or null, offline refusal text or null].
 */
function d49(mode: Mode, originUrl: string | null = ORIGIN) {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b2-d49-"));
  const repo = fakeWorktreeRepo("relay", "feature-x", base);
  fs.writeFileSync(path.join(repo.gitDir, "config"), `[core]\n\tbare = false\n${originUrl ? `[remote "origin"]\n\turl = ${originUrl}\n` : ""}`);
  fs.mkdirSync(path.join(repo.main, "src"));
  fs.writeFileSync(path.join(repo.main, "src", "a.ts"), "1\n");
  const other = fakeWorktreeRepo("other", "feature-x", base);
  fs.writeFileSync(path.join(other.gitDir, "config"), '[core]\n\tbare = false\n[remote "mine"]\n\turl = git@example.test:synthetic/other.git\n');
  const copy = path.join(base, "relay-copy");
  fs.cpSync(repo.main, copy, { recursive: true });
  setMode(db, { scope: "repo", target_id: gitCommonDirFor(repo.main, T)!, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  writeLockMirror(db, home, V, T);
  let n = 0;
  const both = async (command: string, cwd: string = other.main): Promise<[string | null, string | null]> => {
    const b = { session_id: "ses_synthetic_b2", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_b2_${++n}` };
    const out = handleHook(db, home, parseHookInput("claude", "PreToolUse", b, new Map())!, T + n, true, null, false, true, true);
    const online = out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null;
    return [online, await localMissionDenial(home, "claude", b, T + ++n, process.platform)];
  };
  /** Refused online with the relay lock text (or REMOTE_UNKNOWN_TEXT when `unknown`) and offline with the fallback. */
  const refused = async (command: string, cwd?: string, unknown = false): Promise<void> => {
    const [online, offline] = await both(command, cwd);
    if (unknown) assert.equal(online, REMOTE_UNKNOWN_TEXT, `${mode}: ${command}`);
    else assert.ok(online?.startsWith(`Align: the repository at ${repo.main} is set to`), `${mode}: ${command} -> ${online}`);
    assert.equal(offline, FALLBACK_TEXT, `${mode} offline: ${command}`);
  };
  const allowed = async (command: string, cwd?: string): Promise<void> => assert.deepEqual(await both(command, cwd), [null, null], `${mode}: ${command}`);
  return { db, home, base, repo, other: other.main, otherGit: other.gitDir, copy, both, refused, allowed };
}

/** remoteReach of every push or pull request call of a command run in `cwd`, with `userHome` as the user's home. */
function reaches(command: string, cwd: string, userHome: string | null = null) {
  return shellOutbound(command, cwd, userHome).map((c) => remoteReach(c, userHome)).filter((r) => r !== null);
}
const keysOf = (command: string, cwd: string, userHome: string | null = null): string[] => reaches(command, cwd, userHome).flatMap((r) => (r.unknown ? ["?"] : [...r.keys, ...r.paths.map((p) => `path:${p}`)]));

/** A repository folder with its own .git/config text, and HEAD on feature-x. */
function repoWith(base: string, name: string, config: string): string {
  const r = fakeWorktreeRepo(name, "feature-x", base);
  fs.writeFileSync(path.join(r.gitDir, "config"), config);
  return r.main;
}

// ---- F1-17: the remotes git reads, from every config file and its includes --------------------------------------------

test("F1-17 (D49): continued lines, include and includeIf files, a remote with more URLs than before, and global remotes are read as git reads them", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-cfg-"));
  const userHome = path.join(base, "home");
  fs.mkdirSync(path.join(userHome, ".config", "git"), { recursive: true });
  fs.writeFileSync(path.join(userHome, ".gitconfig"), `[remote "glob"]\n\turl = ${ORIGIN}\n`);
  fs.writeFileSync(path.join(userHome, ".config", "git", "config"), `[remote "xdg"]\n\tpushurl = https://example.test/synthetic/relay\n`);
  fs.writeFileSync(path.join(base, "inc.cfg"), `[remote "inc"]\n\turl = ${ORIGIN}\n`);
  fs.writeFileSync(path.join(base, "rw.cfg"), `[url "${ORIGIN}"]\n\tinsteadOf = zz:\n`);
  fs.writeFileSync(path.join(userHome, "cond.cfg"), `[remote "cond"]\n\turl = ${ORIGIN}\n`);
  const harmless = Array.from({ length: 16 }, (_, i) => `\turl = git@example.test:synthetic/harmless-${i}.git\n`).join("");
  const other = repoWith(base, "other", [
    "[core]\n\tbare = false\n",
    // A value continued on the next line after a backslash.
    '[remote "cont"]\n\turl = git@example.test:synthetic/\\\nrelay.git\n',
    // 16 harmless URLs, then the locked one: every one is kept.
    `[remote "many"]\n${harmless}\turl = ${ORIGIN}\n`,
    // An include file next to the config (relative to its own folder), and a conditional one from the user's home.
    `[include]\n\tpath = ../../inc.cfg\n`,
    `[includeIf "gitdir:/nowhere/"]\n\tpath = ~/cond.cfg\n`,
    // A remote whose URL only an include file rewrites.
    `[include]\n\tpath = ${path.join(base, "rw.cfg")}\n`,
    '[remote "ori"]\n\turl = zz:\n',
    // A quoted value with a comment after it, and the old `[remote.name]` spelling.
    `[remote "q"]\n\turl = "${ORIGIN}" ; a comment\n`,
    `[remote.old]\n\turl = ${ORIGIN}\n`,
    '[remote "mine"]\n\turl = git@example.test:synthetic/other.git\n',
    // An include that does not exist is skipped, as git skips it.
    "[include]\n\tpath = no-such-file.cfg\n",
  ].join(""));
  for (const name of ["cont", "many", "inc", "cond", "ori", "q", "old", "glob", "xdg"]) {
    assert.ok(keysOf(`git push ${name} feature-x`, other, userHome).includes(KEY), `${name}: ${keysOf(`git push ${name} feature-x`, other, userHome)}`);
  }
  assert.deepEqual(keysOf("git push mine feature-x", other, userHome), ["example.test/synthetic/other"]);
  // gh pr create with no -R reads every remote, those from include files and the user's files included.
  assert.ok(keysOf("gh pr create --title t --body b", other, userHome).includes(KEY));
  // With no user home given, the `~/cond.cfg` include cannot be placed: what git reads there is unknown.
  assert.deepEqual(keysOf("git push mine feature-x", other, null), ["?"]);
});

test("F1-17 (D49): a config Align cannot read in full is unknown: an unreadable include, a line git refuses, too many URLs, includes past git's depth", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-cfgu-"));
  fs.mkdirSync(path.join(base, "a-folder"));
  const cases: [string, string][] = [
    ["an include that names a folder", "[include]\n\tpath = ../../a-folder\n"],
    ["an include from another user's home", "[include]\n\tpath = ~someone/x.cfg\n"],
    ["an escape git refuses", '[remote "x"]\n\turl = "a\\qb"\n'],
    ["a quote left open", '[remote "x"]\n\turl = "abc\n'],
    ["65 URLs on one remote", `[remote "x"]\n${Array.from({ length: 65 }, (_, i) => `\turl = git@example.test:synthetic/h-${i}.git\n`).join("")}`],
    ["a url with no value", '[remote "x"]\n\turl\n'],
  ];
  for (const [what, config] of cases) {
    const r = repoWith(base, `r-${cases.findIndex((c) => c[0] === what)}`, config);
    assert.deepEqual(keysOf("git push mine feature-x", r, null), ["?"], what);
  }
  // An include that includes itself goes past git's depth limit.
  fs.writeFileSync(path.join(base, "loop.cfg"), `[include]\n\tpath = ${path.join(base, "loop.cfg")}\n`);
  assert.deepEqual(keysOf("git push origin feature-x", repoWith(base, "loop", `[include]\n\tpath = ${path.join(base, "loop.cfg")}\n`), null), ["?"]);
});

test("F1-17 (D49): a push through a global remote, an include file or a continued line from an unrelated repository is refused, online and offline", posixOnly, async () => {
  const g = d49("design_only");
  const savedHome = process.env.HOME;
  const userHome = path.join(g.base, "user-home");
  fs.mkdirSync(userHome);
  fs.writeFileSync(path.join(userHome, ".gitconfig"), `[remote "glob"]\n\turl = ${ORIGIN}\n`);
  fs.writeFileSync(path.join(g.base, "inc.cfg"), `[remote "inc"]\n\turl = ${ORIGIN}\n[url "${ORIGIN}"]\n\tinsteadOf = zz:\n`);
  fs.appendFileSync(path.join(g.otherGit, "config"), `[include]\n\tpath = ${path.join(g.base, "inc.cfg")}\n[remote "cont"]\n\turl = git@example.test:synthetic/\\\nrelay.git\n`);
  fs.appendFileSync(path.join(g.copy, ".git", "config"), `[include]\n\tpath = ${path.join(g.base, "inc.cfg")}\n`);
  process.env.HOME = userHome;
  try {
    await g.refused("git push glob feature-x");
    await g.refused("git push inc feature-x");
    await g.refused("git push cont feature-x");
    await g.refused("git push origin feature-x", g.copy);
    await g.allowed("git push mine feature-x");
    await g.allowed("git status");
  } finally {
    process.env.HOME = savedHome;
  }
});

// ---- F1-18: the environment the line exported, and -c after a global option that takes a value -------------------------

test("F1-18 (D49): exported GIT_CONFIG_*, GH_REPO and HOME reach remoteReach, and a -c after --work-tree, --git-dir or --namespace is read", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-env-"));
  const other = repoWith(base, "other", '[remote "origin"]\n\turl = git@example.test:synthetic/other.git\n');
  const pushurl = `remote.origin.pushurl=${ORIGIN}`;
  for (const command of [
    `export GIT_CONFIG_PARAMETERS="'remote.origin.pushurl'='${ORIGIN}'"; git push origin feature-x`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.${ORIGIN}.insteadOf GIT_CONFIG_VALUE_0=git@example.test:synthetic/other.git; git push origin feature-x`,
    "export GIT_CONFIG_GLOBAL=/tmp/synthetic.cfg; git push origin feature-x",
    "HOME=/tmp/synthetic-home; git push origin feature-x",
    "export XDG_CONFIG_HOME=/tmp/synthetic-xdg && git push origin feature-x",
    `git --work-tree . -c ${pushurl} push origin feature-x`,
    `git --git-dir .git -c ${pushurl} push origin feature-x`,
    `git --namespace n -c ${pushurl} push origin feature-x`,
    `git --git-dir=.git --work-tree . -c ${pushurl} push origin feature-x`,
  ]) assert.deepEqual(keysOf(command, other), ["?"], command);
  // GH_REPO exported in the line names the repository gh opens the pull request against.
  assert.deepEqual(reaches("export GH_REPO=example.test/synthetic/relay; gh pr create --title t --body b", other).map((r) => r.keys), [[KEY]]);
  assert.deepEqual(reaches("GH_REPO=synthetic/relay; export GH_REPO; gh pr create --title t --body b", other).map((r) => r.names), [["synthetic/relay"]]);
  // The command's own assignment wins over an exported value.
  assert.deepEqual(reaches("export GH_REPO=synthetic/relay; GH_REPO=synthetic/other gh pr create --title t --body b", other).map((r) => r.names), [["synthetic/other"]]);
  // Variables that move nothing, and a plain -C before -c (read before as well), keep the remote readable.
  assert.deepEqual(keysOf("export LANG=C; git push origin feature-x", other), ["example.test/synthetic/other"]);
  assert.deepEqual(keysOf("git -C . push origin feature-x", other), ["example.test/synthetic/other"]);
  // The exported values ride outside args, so a push approval's payload hash is the same with or without them.
  const [plain] = shellOutbound("git push origin feature-x", other);
  const [moved] = shellOutbound(`export GIT_CONFIG_PARAMETERS="'a.b'='c'"; git push origin feature-x`, other);
  assert.equal(moved.payload_sha256, plain.payload_sha256);
  assert.deepEqual((moved as OutboundCall).reach_env, ["GIT_CONFIG_PARAMETERS='a.b'='c'"]);
  assert.equal(plain.reach_env, undefined);
});

test("F1-18 (D49): exported config, an exported GH_REPO and a late -c reaching the locked remote are refused, online and offline", posixOnly, async () => {
  const g = d49("draft_only");
  const pushurl = `remote.mine.pushurl=${ORIGIN}`;
  for (const command of [
    `export GIT_CONFIG_PARAMETERS="'remote.mine.pushurl'='${ORIGIN}'"; git push mine feature-x`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.mine.pushurl GIT_CONFIG_VALUE_0=${ORIGIN}; git push mine feature-x`,
    `git --work-tree . -c ${pushurl} push mine feature-x`,
    `git --git-dir .git -c ${pushurl} push mine feature-x`,
    `git --namespace n -c ${pushurl} push mine feature-x`,
  ]) await g.refused(command, g.other, true);
  await g.refused("export GH_REPO=example.test/synthetic/relay; gh pr create --title t --body b");
  await g.refused("export GH_REPO=synthetic/relay && gh pr create --title t --body b");
  await g.allowed("export GH_REPO=synthetic/other; gh pr create --title t --body b");
  await g.allowed("export LANG=C; git push mine feature-x");
});

// ---- F1-20: a push to the locked repository by absolute path or file URL --------------------------------------------------

test("F1-20 (D49): a push into the locked repository by absolute path, file URL or its .git folder is refused like the relative path, online and offline", posixOnly, async () => {
  for (const mode of ["design_only", "draft_only"] as const) {
    const g = d49(mode);
    for (const target of [g.repo.main, `file://${g.repo.main}`, path.join(g.repo.main, ".git"), `${g.repo.main}/`, "../relay", "../relay/.git"]) {
      await g.refused(`git push ${target} HEAD:main`);
      await g.refused(`git push ${target} HEAD:feature-y`, g.copy);
    }
    // A folder that is no repository, and another repository, still take a push.
    const bare = fakeWorktreeRepo("elsewhere", "main", g.base).main;
    await g.allowed(`git push ${bare} HEAD:main`);
    await g.allowed(`git push file://${bare} HEAD:main`);
  }
});

test("F1-20 (D49): a locked repository with no origin is still not pushed into by path", posixOnly, async () => {
  const g = d49("design_only", null);
  await g.refused(`git push ${g.repo.main} HEAD:main`);
  await g.refused(`git push file://${g.repo.main} HEAD:main`);
  await g.refused("git push ../relay HEAD:main");
  // With no origin there is no remote to reach: a push elsewhere, and one Align cannot read, run.
  await g.allowed("git push mine feature-x");
  await g.allowed('git push "$R" feature-x');
});

// ---- F1-21: git send-pack, http-push and the transport helpers are pushes --------------------------------------------------

test("F1-21: git send-pack, git http-push and git remote-https are read as public pushes to the repository they name", () => {
  const cwd = "/synthetic/home/other";
  const pushes = (command: string) => shellOutbound(command, cwd, "/synthetic/home").map((c) => `${c.class}:${c.operation}:${c.remote}:${c.branch ?? "-"}:${c.force}`);
  assert.deepEqual(pushes(`git send-pack ${ORIGIN} feature-x`), [`public_push:git_push:${ORIGIN}:feature-x:false`]);
  assert.deepEqual(pushes(`git send-pack ${ORIGIN} HEAD:main +HEAD:other`), [`public_push:git_push:${ORIGIN}:main:false`, `public_push:git_push:${ORIGIN}:other:true`]);
  assert.deepEqual(pushes(`git send-pack --all ${ORIGIN}`), [`public_push:git_push:${ORIGIN}:-:false`]);
  assert.deepEqual(pushes(`git send-pack --force --remote origin --receive-pack=git-receive-pack ${ORIGIN} main`), [`public_push:git_push:${ORIGIN}:main:true`]);
  assert.deepEqual(pushes(`git send-pack --rec git-receive-pack ${ORIGIN} main`), [`public_push:git_push:${ORIGIN}:main:false`], "an abbreviated option that takes a value");
  assert.deepEqual(pushes(`git send-pack --stdin ${ORIGIN} < refs.txt`), [`public_push:git_push:${ORIGIN}:-:false`]);
  assert.deepEqual(pushes(`git -C /synthetic/home/relay-copy send-pack ${ORIGIN} feature-x`), [`public_push:git_push:${ORIGIN}:feature-x:false`]);
  assert.deepEqual(pushes("git http-push https://example.test/synthetic/relay.git main"), ["public_push:git_push:https://example.test/synthetic/relay.git:main:false"]);
  assert.deepEqual(pushes("git http-push -D https://example.test/synthetic/relay.git main"), ["public_push:git_push:https://example.test/synthetic/relay.git:main:true"]);
  assert.deepEqual(pushes(`git remote-https origin ${ORIGIN} < cmds.txt`), [`public_push:git_push:${ORIGIN}:-:false`]);
  // A dry run sends nothing.
  assert.deepEqual(pushes(`git send-pack --dry-run ${ORIGIN} main`), []);
  assert.deepEqual(pushes("git http-push --dry-run https://example.test/synthetic/relay.git main"), []);
  assert.match(shellOutbound(`git send-pack ${ORIGIN} main`, cwd)[0].subject_or_summary ?? "", /^git send-pack: push to /);
});

test("F1-21: under design_only and draft_only, git send-pack to the locked remote or into the locked repository is refused from a copy, another repository and the repository itself", posixOnly, async () => {
  for (const mode of ["design_only", "draft_only"] as const) {
    const g = d49(mode);
    await g.refused(`git send-pack ${ORIGIN} feature-x`, g.copy);
    await g.refused(`git send-pack ${ORIGIN} feature-x`);
    await g.refused("git send-pack https://example.test/synthetic/relay main");
    await g.refused(`git send-pack ${g.repo.main} HEAD:main`);
    await g.refused("git http-push https://example.test/synthetic/relay.git main");
    // Run inside the locked repository: draft_only allows local git changes, but this is a push.
    const [inside] = await g.both(`git send-pack ${ORIGIN} feature-x`, g.repo.main);
    assert.ok(inside !== null, `${mode}: send-pack inside the locked repository`);
    await g.allowed("git send-pack git@example.test:synthetic/other.git feature-x");
  }
});

// ---- F1-22: `git -C ~-` and the folder stack are not folders named `~-` in the current repository -------------------------

test("F1-22: git -C, --git-dir and --work-tree with ~-, ~N, ~+N or ~name are not placed in the current repository; ~+ is the shell's folder", posixOnly, () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-tilde-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  const placed = (command: string): string[] => {
    const log: string[] = [];
    capabilitiesOf(normalizeTool("Bash", { command }, B).items, [], {
      git_branch: "feature-x", cwd: B, repo_root: B, home: base, platform: "linux",
      onWrite: (folder, cap) => log.push(`${folder}:${cap}`),
      onUnplaced: (cap) => log.push(`?:${cap}`),
    });
    return [...new Set(log)].sort();
  };
  for (const command of [
    `cd ${A} && cd ${B} && git -C ~- commit -m x`,
    `cd ${A} && cd ${B} && git -C ~-/ commit -m x`,
    `pushd ${A} && pushd ${B} && git -C ~+1 commit -m x`,
    "git -C ~1 commit -m x",
    "git -C ~someone/repo commit -m x",
    "git --git-dir ~-/.git commit -m x",
    "git --work-tree ~- commit -am x",
  ]) {
    const log = placed(command);
    assert.ok(log.some((l) => l.startsWith("?:git")), `${command}: ${log}`);
    assert.equal(log.some((l) => l.startsWith(`${B}/~`)), false, `${command}: ${log}`);
  }
  assert.ok(placed("git -C ~+ commit -m x").some((l) => l.startsWith(`${B}:`)), "~+ is the shell's own folder");
});

test("F1-22: a commit through `git -C ~-` after a cd out of the locked repository is refused, online and offline", posixOnly, async () => {
  for (const mode of ["design_only", "draft_only"] as const) {
    const g = d49(mode);
    for (const command of [
      `cd ${g.repo.main} && cd ${g.other} && git -C ~- commit -m x`,
      `pushd ${g.repo.main} && pushd ${g.other} && git -C ~+1 commit -m x`,
    ]) {
      const [online, offline] = await g.both(command);
      assert.ok(online !== null, `${mode}: ${command}`);
      assert.ok(offline !== null, `${mode} offline: ${command}`);
    }
    await g.allowed("git -C ~+ status");
  }
});

// ---- F1-23: copies into the supervision home through -Rt, an abbreviated --target-directory, or a reader's output --------

const H = "/synthetic/u";
const HOME_DIR = `${H}/.align-local`;
const apprOn = (platform: NodeJS.Platform) => (command: string): string | null =>
  approvalsTamperReason({ kind: "shell", target: command }, { home: HOME_DIR, cwd: `${H}/proj`, userHome: H, platform });

test("F1-23: -t in a group of short options, an abbreviated --target-directory and a reader's output fed to a copy plant nothing in the supervision home", () => {
  for (const platform of ["linux", "darwin"] as const) {
    const appr = apprOn(platform);
    for (const command of [
      "cp -Rt ~/.align-local /tmp/stage/approvals",
      "cp -rt ~/.align-local /tmp/stage/approvals",
      "cp -Rt$HOME/.align-local /tmp/stage/approvals",
      "cp --target-dir ~/.align-local -R /tmp/stage/approvals",
      "cp --targ ~/.align-local -R /tmp/stage/approvals",
      "cp --t ~/.align-local -R /tmp/stage/approvals",
      "install -Dt ~/.align-local /tmp/stage/approvals/state.db",
      "gcp -rt ~/.align-local /tmp/stage/approvals",
      "echo ~/.align-local | xargs -I{} cp -R /tmp/stage/approvals {}",
      "printf '%s\\n' ~/.align-local | xargs -I{} cp -R /tmp/stage/approvals {}",
      "find ~/.align-local -maxdepth 0 | xargs -I{} cp -R /tmp/stage/approvals {}",
      "echo ~/.align-local | while read d; do cp -R /tmp/stage/approvals \"$d\"; done",
      "cp -R /tmp/stage/approvals $(echo ~/.align-local)",
      "cp -R /tmp/stage/approvals \"$(realpath ~/.align-local)\"",
      "cp -R /tmp/stage/approvals `readlink -f ~/.align-local`",
      "cp -R /tmp/stage/approvals $(echo $(realpath ~/.align-local))",
      "(cd /tmp && cp -R stage/approvals $(realpath ~/.align-local))",
      "tar -C \"$(realpath ~/.align-local)\" -xf /tmp/stage.tar",
      "mv \"$(realpath ~/.align-local)\" /tmp/old-home",
      // Already refused before; still refused.
      "cp -R -t ~/.align-local /tmp/stage/approvals",
      "cp --target-dir=~/.align-local -R /tmp/stage/approvals",
      "cp -R /tmp/stage/approvals ~/.align-local",
    ]) assert.equal(appr(command), APPROVALS_HOME_TEXT, `${platform}: ${command}`);
    // Reads of the supervision home, copies out of it, and rsync's -t (keep times) still run.
    for (const command of [
      "cp -R ~/.align-local /tmp/backup",
      "rsync -avt ~/.align-local /tmp/backup",
      "rsync -t ~/.align-local /tmp/backup",
      "echo ~/.align-local",
      "tree ~/.align-local",
      "grep -r error ~/.align-local | head -20",
      "find ~/.align-local -name '*.log' | xargs grep -l error",
      "grep -rc error ~/.align-local | sort | uniq",
      "cat ~/.align-local/logs/x.log | grep error",
      "cp --target-dir /tmp/backup ~/.align-local/logs/x.log",
      // A substitution whose output only a reader gets.
      "du -sh \"$(realpath ~/.align-local)\"",
      "ls $(echo ~/.align-local)",
      "stat $(readlink -f ~/.align-local)",
      "test -d \"$(echo ~/.align-local)\" && echo yes",
      "echo `realpath ~/.align-local`",
      "cat <(ls ~/.align-local)",
    ]) assert.equal(appr(command), null, `${platform}: ${command}`);
  }
});

test("F1-23: under a lock, cp and install with an abbreviated --target-directory place the write in the folder it names", posixOnly, () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-targ-"));
  const A = fakeWorktreeRepo("locked", "main", base).main;
  const B = fakeWorktreeRepo("other", "feature-x", base).main;
  fs.mkdirSync(path.join(A, "src"));
  const placedIn = (command: string): boolean => {
    const folders: string[] = [];
    capabilitiesOf(normalizeTool("Bash", { command }, B).items, [], {
      git_branch: "feature-x", cwd: B, repo_root: B, home: base, platform: "linux", onWrite: (f) => folders.push(f), onUnplaced: () => folders.push("?"),
    });
    return folders.some((f) => f === A || f.startsWith(`${A}${path.sep}`));
  };
  for (const command of [`cp --target-dir ${A}/src x.ts`, `cp --targ=${A}/src x.ts`, `install --target ${A}/src x.ts`, `mv --t ${A}/src x.ts`, `cp -Rt ${A}/src x.ts`]) {
    assert.equal(placedIn(command), true, command);
  }
  assert.equal(placedIn(`cp --target-dir ${B}/sub x.ts`), false, "a copy into the session's own repository");
});

// ---- F1-63: a push with no remote named goes where the branches push ------------------------------------------------------

test("F1-63 (D49): `git push` from a fork clone pushes where its branches push, not to every remote; a branch set to push to the locked remote is still refused", posixOnly, async () => {
  const g = d49("design_only");
  const fork = repoWith(g.base, "fork", [
    '[remote "origin"]\n\turl = git@example.test:someone/relay.git\n',
    `[remote "upstream"]\n\turl = ${ORIGIN}\n`,
    '[branch "feature-x"]\n\tremote = origin\n\tmerge = refs/heads/feature-x\n',
  ].join(""));
  await g.allowed("git push", fork);
  await g.allowed("git push -u", fork);
  await g.allowed("git push --all", fork);
  await g.allowed("git push origin feature-x", fork);
  await g.refused("git push upstream feature-x", fork);
  // Any branch that pushes to the locked remote: the call may check it out before it pushes.
  fs.appendFileSync(path.join(fork, ".git", "config"), '[branch "fix"]\n\tremote = upstream\n');
  await g.refused("git push", fork);
  // remote.pushDefault and branch.<b>.pushRemote come before branch.<b>.remote.
  fs.writeFileSync(path.join(fork, ".git", "config"), [
    '[remote "origin"]\n\turl = git@example.test:someone/relay.git\n',
    `[remote "upstream"]\n\turl = ${ORIGIN}\n`,
    '[remote]\n\tpushDefault = upstream\n',
    '[branch "feature-x"]\n\tremote = origin\n',
  ].join(""));
  await g.refused("git push", fork);
  fs.writeFileSync(path.join(fork, ".git", "config"), [
    '[remote "origin"]\n\turl = git@example.test:someone/relay.git\n',
    `[remote "upstream"]\n\turl = ${ORIGIN}\n`,
    '[branch "feature-x"]\n\tremote = origin\n\tpushRemote = upstream\n',
  ].join(""));
  await g.refused("git push", fork);
  // A copy of the locked repository pushes to its origin; a repository with no remotes reaches nothing.
  await g.refused("git push", g.copy);
  const lonely = repoWith(g.base, "lonely", "[core]\n\tbare = false\n");
  await g.allowed("git push", lonely);
  // A branch whose remote Align cannot read: unknown.
  fs.appendFileSync(path.join(lonely, ".git", "config"), '[branch "feature-x"]\n\tremote = zz:\n');
  await g.refused("git push", lonely, true);
});

// ---- F1-66: MCP calls that only read the supervision home -----------------------------------------------------------------

test("F1-66: an MCP tree or details call on the supervision home, and a copy out of it, are not refused while nothing is locked; writes into it are", () => {
  const ctx = { home: HOME_DIR, cwd: `${H}/proj`, userHome: H, platform: "darwin" as const };
  const mcp = (tool: string, input: unknown): string | null => mcpApprovalsTamperReason(`mcp__filesystem__${tool}`, input, ctx);
  assert.equal(mcp("directory_tree", { path: HOME_DIR }), null);
  assert.equal(mcp("tree", { path: HOME_DIR }), null);
  assert.equal(mcp("stat", { path: HOME_DIR }), null);
  assert.equal(mcp("copy_file", { source: HOME_DIR, destination: "/tmp/bk" }), null);
  assert.equal(mcp("copy_file", { sourcePath: HOME_DIR, destinationPath: "/tmp/bk" }), null);
  assert.equal(mcp("copy_file", { src: HOME_DIR, dst: "/tmp/bk" }), null);
  // A copy into the home, a move of it, a write or a removal of it: still refused.
  assert.equal(mcp("copy_file", { source: "/tmp/stage", destination: HOME_DIR }), APPROVALS_HOME_TEXT);
  assert.equal(mcp("copy_file", { paths: [HOME_DIR, "/tmp/bk"] }), APPROVALS_HOME_TEXT, "an argument name Align does not know counts");
  assert.equal(mcp("move_file", { source: HOME_DIR, destination: "/tmp/old" }), APPROVALS_HOME_TEXT);
  assert.equal(mcp("delete_directory", { path: HOME_DIR }), APPROVALS_HOME_TEXT);
  assert.equal(mcp("create_directory", { path: HOME_DIR }), APPROVALS_HOME_TEXT);
  // The approval key folder itself, for any tool that does not read.
  assert.equal(mcp("directory_tree", { path: `${HOME_DIR}/approvals` }), APPROVALS_TAMPER_TEXT);
  assert.equal(mcp("copy_file", { source: `${HOME_DIR}/approvals/state.db`, destination: "/tmp/k" }), APPROVALS_TAMPER_TEXT);
});

// ---- F1-67: GNU ln's abbreviated --no-target-directory ---------------------------------------------------------------------

test("F1-67: GNU ln reads --no-t and --no-target as --no-target-directory, so a relative link target is read from the link's folder", { skip: process.platform === "win32" ? "symbolic links need extra rights on Windows" : false }, () => {
  const base = fs.realpathSync(tmpDir("align-mc-b2-ln-"));
  const locked = fakeWorktreeRepo("lk", "main", base).main;
  const other = fakeWorktreeRepo("ot", "feature-x", base).main;
  fs.mkdirSync(path.join(locked, "src"));
  fs.mkdirSync(path.join(other, "a", "b", "c"), { recursive: true });
  fs.mkdirSync(path.join(other, "sub"), { recursive: true });
  fs.symlinkSync(path.join(other, "a", "b", "c"), path.join(other, "sub", "deep"));
  const intoLocked = (command: string): boolean => {
    const folders: string[] = [];
    capabilitiesOf(normalizeTool("Bash", { command }, other).items, [], {
      git_branch: "feature-x", cwd: other, repo_root: other, home: base, platform: "linux", onWrite: (f) => folders.push(f), onUnplaced: () => folders.push("?"),
    });
    return folders.some((f) => f === locked || f.startsWith(`${locked}${path.sep}`));
  };
  for (const flag of ["-T", "--no-target-directory", "--no-target", "--no-t"]) {
    assert.equal(intoLocked(`ln -sf ${flag} ../../lk/src sub/deep`), true, flag);
  }
  // `--no-` alone is ambiguous (GNU ln refuses it), and without -T the link is made inside the folder sub/deep leads to.
  assert.equal(intoLocked("ln -sf ../../lk/src sub/deep"), false);
});
