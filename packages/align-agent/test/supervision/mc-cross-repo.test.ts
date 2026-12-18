// Repo and mission locks follow the repository a call writes into, not only where the calling session stands
// (engine/mission-guard.ts elsewhereDenial, mission-lock.ts decide, mode-rules.ts writesElsewhere): a session in another
// repository, in a parent folder, or one that moved away, cannot edit a locked repository by its path, by a shell
// command that writes there, or by a git command run there; the offline check refuses the same calls. Every repository,
// mission, session and file in this file is SYNTHETIC (temporary fake repositories, ses_synthetic_* sessions). Nothing
// runs git.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../src/supervision/db/open.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { clearMissionCaches, repoMissionKey } from "../../src/supervision/engine/missions.ts";
import { TOO_MANY_WRITE_FOLDERS_TEXT, setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, setMode, UNPLACED_WRITE_TEXT, writesElsewhere, type Capability, type ModeName, type ScopeLevel } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedMission } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const T = MC_T0;
const V = fakeVerifier();
const posixOnly = { skip: process.platform === "win32" ? "the shell commands here are POSIX shell" : false };

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

/** Two fake repositories side by side under one parent folder, A locked by the person. */
function twoRepos(name: string) {
  const base = fs.realpathSync(tmpDir("align-mc-xrepo-"));
  const a = fakeWorktreeRepo(`${name}-a`, "main", base);
  const b = fakeWorktreeRepo(`${name}-b`, "feature-x", base);
  fs.writeFileSync(path.join(a.main, "src.ts"), "export const x = 1;\n");
  return { base, a: a.main, b: b.main };
}

function lock(db: Db, scope: ScopeLevel, target_id: string, mode: Exclude<ModeName, "unrestricted">): void {
  setMode(db, { scope, target_id, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic design review.", set_by: "human_cli" }, T - 60_000, "linux");
}

/** A Claude Code PreToolUse call through handleHook with the mission guard on: the exit code and the reason. */
function hook(db: Db, home: string, n: number, session_id: string, cwd: string, tool_name: string, tool_input: Record<string, unknown>) {
  const input = parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name, tool_input, tool_use_id: `call_synthetic_xrepo_${n}` }, new Map())!;
  const out = handleHook(db, home, input, T + n, true, null, false, true, true);
  return { code: out.exit_code, reason: out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null };
}

test("a repo design_only lock holds for writes into the repository from a session in another repository, a parent folder, or one that moved away", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const { base, a, b } = twoRepos("relay");
    lock(db, "repo", gitCommonDirFor(a, T)!, "design_only");
    writeLockMirror(db, home, V, T);
    const file = path.join(a, "src.ts");
    const REFUSED = new RegExp(`^Align: the repository at ${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is set to design only, so (editing code|changing the git repository|committing to a protected branch) is not allowed\\.`);
    let n = 0;
    const denied: [string, string, string, Record<string, unknown>][] = [
      ["ses_synthetic_xrepo_b", b, "Edit", { file_path: file, old_string: "1", new_string: "2" }],
      ["ses_synthetic_xrepo_b", b, "Write", { file_path: path.join(a, "new.ts"), content: "export {};\n" }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `sed -i '' s/1/2/ ${file}` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `echo synthetic > ${path.join(a, "notes.ts")}` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `cd ${a} && touch src2.ts` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `cd ../${path.basename(a)} && cp ${path.join(b, "x.ts")} y.ts` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `git -C ${a} commit -m "synthetic"` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `cd ${a} && git commit -m "synthetic"` }],
      ["ses_synthetic_xrepo_b", b, "Bash", { command: `bash -c 'touch ${path.join(a, "z.ts")}'` }],
      ["ses_synthetic_xrepo_parent", base, "Edit", { file_path: file, old_string: "1", new_string: "2" }],
    ];
    for (const [sid, cwd, tool, input] of denied) {
      const out = hook(db, home, ++n, sid, cwd, tool, input);
      assert.equal(out.code, 2, `${tool} ${JSON.stringify(input)} from ${cwd}`);
      assert.match(out.reason!, REFUSED, `${tool} ${JSON.stringify(input)}`);
    }
    // A session that worked in A and then moved to B is held the same way when it edits A by path.
    assert.equal(hook(db, home, ++n, "ses_synthetic_xrepo_moved", a, "Read", { file_path: file }).code, 0);
    const moved = hook(db, home, ++n, "ses_synthetic_xrepo_moved", b, "Edit", { file_path: file, old_string: "1", new_string: "2" });
    assert.equal(moved.code, 2);
    assert.match(moved.reason!, REFUSED);
    // What A's lock does not cover: reads of A, writes in B, and writes outside every repository.
    const allowed: [string, Record<string, unknown>][] = [
      ["Read", { file_path: file }],
      ["Bash", { command: `cat ${file} && grep -n x ${file}` }],
      ["Edit", { file_path: path.join(b, "src.ts"), old_string: "1", new_string: "2" }],
      ["Bash", { command: `cp ${file} ${path.join(b, "copy.ts")}` }],
      ["Bash", { command: `git -C ${b} commit -m "synthetic"` }],
      ["Write", { file_path: path.join(base, "outside.txt"), content: "synthetic" }],
    ];
    for (const [tool, input] of allowed) {
      assert.equal(hook(db, home, ++n, "ses_synthetic_xrepo_b", b, tool, input).code, 0, `${tool} ${JSON.stringify(input)}`);
    }
    // Offline (align-d not running), the mirror refuses the same writes and lets the same reads through.
    for (const [, cwd, tool, input] of denied) {
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xrepo_offline", cwd, tool_name: tool, tool_input: input }, T + ++n), FALLBACK_TEXT, `${tool} ${JSON.stringify(input)}`);
    }
    for (const [tool, input] of allowed) {
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xrepo_offline", cwd: b, tool_name: tool, tool_input: input }, T + ++n), null, `${tool} ${JSON.stringify(input)}`);
    }
  } finally {
    setGuardVerifier(null);
  }
});

test("a mission lock holds for writes into its repository from another repository; a draft_only lock there still allows edits, not a commit on an unknown branch", posixOnly, () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const { a, b } = twoRepos("mission");
    // The mission Align keys to A's main branch (missions.ts missionKeyFor).
    const mission_id = repoMissionKey(gitCommonDirFor(a, T)!, a, "main").mission_id;
    seedMission(db, { mission_id, title: "synthetic-mission-a", repo_root: a, git_branch: "main" });
    lock(db, "mission", mission_id, "design_only");
    writeLockMirror(db, home, V, T);
    const out = hook(db, home, 1, "ses_synthetic_xrepo_mb", b, "Edit", { file_path: path.join(a, "src.ts"), old_string: "1", new_string: "2" });
    assert.equal(out.code, 2);
    assert.match(out.reason!, /^Align: the mission of the repository at .* is set to design only, so editing code is not allowed\./);

    const other = tmpDb();
    const r = twoRepos("draft");
    lock(other.db, "repo", gitCommonDirFor(r.a, T)!, "draft_only");
    assert.equal(hook(other.db, other.home, 2, "ses_synthetic_xrepo_db", r.b, "Edit", { file_path: path.join(r.a, "src.ts"), old_string: "1", new_string: "2" }).code, 0, "draft only allows edits");
    const commit = hook(other.db, other.home, 3, "ses_synthetic_xrepo_db", r.b, "Bash", { command: `git -C ${r.a} commit -m "synthetic"` });
    assert.equal(commit.code, 2, "A has main checked out, so the commit lands on a protected branch");
    assert.match(commit.reason!, /^Align: the repository at .* is set to draft only, so committing to a protected branch is not allowed\./);
  } finally {
    setGuardVerifier(null);
  }
});

test("writesElsewhere places each write once by repository, skips the caller's own and folders outside any; too many folders fail closed", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const { base, a, b } = twoRepos("places");
    const keyA = gitCommonDirFor(a, T)!;
    const writes: { folder: string; cap: Capability }[] = [];
    capabilitiesOf(normalizeTool("Bash", { command: `touch ${path.join(a, "x.ts")} ${path.join(a, "docs", "y.md")} ${path.join(b, "z.ts")} ${path.join(base, "w.ts")}` }, b).items, [], {
      git_branch: "feature-x", cwd: b, repo_root: b, home: "/synthetic/home", platform: "linux", onWrite: (folder, cap) => writes.push({ folder, cap }),
    });
    const read = writesElsewhere(writes, gitCommonDirFor(b, T), T);
    assert.equal(read.truncated, false);
    assert.deepEqual(read.places.map((p) => [p.key, [...p.caps].sort()]), [[keyA, ["edit_code", "edit_docs"]]]);
    // More folders than Align places at once, while a repository lock is set: refused online and offline.
    lock(db, "repo", keyA, "design_only");
    writeLockMirror(db, home, V, T);
    const many = Array.from({ length: 70 }, (_, i) => path.join(b, `dir${i}`, "f.ts")).join(" ");
    const out = hook(db, home, 1, "ses_synthetic_xrepo_many", b, "Bash", { command: `touch ${many}` });
    assert.equal(out.code, 2);
    assert.equal(out.reason, TOO_MANY_WRITE_FOLDERS_TEXT);
    assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xrepo_many", cwd: b, tool_name: "Bash", tool_input: { command: `touch ${many}` } }, T + 2), FALLBACK_TEXT);
  } finally {
    setGuardVerifier(null);
  }
});

test("a commit after a cd or pushd is judged on the branch checked out where it lands: a sibling worktree on main is protected, a subfolder of the feature worktree is not", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const base = fs.realpathSync(tmpDir("align-mc-xrepo-cd-"));
    const repo = fakeWorktreeRepo("synthrepo", "main", base);
    const feature = repo.linked("feature-x");
    lock(db, "repo", gitCommonDirFor(repo.main, T)!, "draft_only");
    writeLockMirror(db, home, V, T);
    const REFUSED = /^Align: this repository is set to draft only, so committing to a protected branch is not allowed\./;
    const denied = [
      `cd ${repo.main} && git commit -m "synthetic"`,
      `cd ../${path.basename(repo.main)} && git commit -am "synthetic"`,
      `pushd ${repo.main} && git commit -am "synthetic"`,
      `cd ${repo.main}; git merge feature-x`,
      `cd "$SYNTHETIC_DIR" && git commit -m "synthetic"`,
      `bash -c 'cd ${repo.main} && git commit -m synthetic'`,
      `GIT_DIR=${repo.gitDir} git commit -m "synthetic"`,
      `git -C ${repo.main} commit -m "synthetic"`,
    ];
    let n = 0;
    for (const command of denied) {
      const out = hook(db, home, ++n, "ses_synthetic_cd_feature", feature, "Bash", { command });
      assert.equal(out.code, 2, command);
      assert.match(out.reason!, REFUSED, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_cd_offline", cwd: feature, tool_name: "Bash", tool_input: { command } }, T + ++n), FALLBACK_TEXT, command);
    }
    // The feature branch itself, and a folder inside the feature worktree, stay allowed under draft only.
    const allowed = [
      `git commit -m "synthetic"`,
      `cd src && git commit -m "synthetic"`,
      `cd ${feature} && git commit -m "synthetic"`,
      `git -C ${path.join(feature, "src")} commit -m "synthetic"`,
    ];
    for (const command of allowed) {
      assert.equal(hook(db, home, ++n, "ses_synthetic_cd_feature", feature, "Bash", { command }).code, 0, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_cd_offline", cwd: feature, tool_name: "Bash", tool_input: { command } }, T + ++n), null, command);
    }
    // A session standing on main that moves to the feature worktree is still judged on main too: a `cd` that fails
    // (`cd x; git commit`) or runs in a subshell leaves the commit on main.
    for (const command of [`cd ${feature}/missing; git commit -m "synthetic"`, `(cd ${feature}); git commit -m "synthetic"`]) {
      const out = hook(db, home, ++n, "ses_synthetic_cd_main", repo.main, "Bash", { command });
      assert.equal(out.code, 2, command);
    }
  } finally {
    setGuardVerifier(null);
  }
});

test("a session-scoped draft_only lock with protect_main holds for a commit made after a cd into another repository on main", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const { a, b } = twoRepos("sescd");
    lock(db, "session", "ses_synthetic_sescd", "draft_only");
    writeLockMirror(db, home, V, T);
    for (const command of [`cd ${a} && git commit -m "synthetic"`, `cd ${a}/src; git commit -am "synthetic"`]) {
      const out = hook(db, home, 1, "ses_synthetic_sescd", b, "Bash", { command });
      assert.equal(out.code, 2, command);
      assert.match(out.reason!, /^Align: this session is set to draft only, so committing to a protected branch is not allowed\./, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_sescd", cwd: b, tool_name: "Bash", tool_input: { command } }, T + 2), FALLBACK_TEXT, command);
    }
    // In B itself the branch is feature-x: allowed.
    assert.equal(hook(db, home, 3, "ses_synthetic_sescd", b, "Bash", { command: `git commit -m "synthetic"` }).code, 0);
  } finally {
    setGuardVerifier(null);
  }
});

const FORCE = ["--", "force"].join("");

test("destructive commands and pushes run in a locked repository from another one are checked against that repository's lock", posixOnly, async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const { a, b } = twoRepos("xdestroy");
    lock(db, "repo", gitCommonDirFor(a, T)!, "draft_only");
    writeLockMirror(db, home, V, T);
    const REFUSED = new RegExp(`^Align: the repository at ${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is set to draft only, so (a destructive command|pushing or publishing outside this computer) is not allowed\\.`);
    const denied = [
      `rm -rf ${path.join(a, "src")}`,
      `git -C ${a} reset --hard HEAD~3`,
      `cd ${a} && git clean -fdx`,
      `git -C ${a} push origin main`,
      `cd ${a} && git push ${FORCE} origin main`,
      `cd ../${path.basename(a)} && git push origin feature-x`,
      `cd ${a} && npm publish`,
    ];
    let n = 0;
    for (const command of denied) {
      const out = hook(db, home, ++n, "ses_synthetic_xdestroy", b, "Bash", { command });
      assert.equal(out.code, 2, command);
      assert.match(out.reason!, REFUSED, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xdestroy_offline", cwd: b, tool_name: "Bash", tool_input: { command } }, T + ++n), FALLBACK_TEXT, command);
    }
    // Where Align cannot tell which repository a push, commit or destructive command runs in, a lock that would refuse
    // it there refuses it.
    const unplaced = [
      `cd "$SYNTHETIC_DIR" && git push origin main`,
      `git --git-dir=/synthetic/elsewhere/.git push origin main`,
      `GIT_DIR=/synthetic/elsewhere/.git git commit -m "synthetic"`,
      `cd "$SYNTHETIC_DIR" && git reset --hard HEAD~1`,
    ];
    for (const command of unplaced) {
      const out = hook(db, home, ++n, "ses_synthetic_xdestroy", b, "Bash", { command });
      assert.equal(out.code, 2, command);
      assert.equal(out.reason, UNPLACED_WRITE_TEXT, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xdestroy_offline", cwd: b, tool_name: "Bash", tool_input: { command } }, T + ++n), FALLBACK_TEXT, command);
    }
    // Draft only still allows edits in A, and B has no lock of its own.
    const allowed = [`touch ${path.join(a, "notes.ts")}`, `git push origin feature-x`, `git -C ${b} reset --hard HEAD~1`, `cd "$SYNTHETIC_DIR" && ls`];
    for (const command of allowed) {
      assert.equal(hook(db, home, ++n, "ses_synthetic_xdestroy", b, "Bash", { command }).code, 0, command);
      assert.equal(await localMissionDenial(home, "claude", { session_id: "ses_synthetic_xdestroy_offline", cwd: b, tool_name: "Bash", tool_input: { command } }, T + ++n), null, command);
    }
  } finally {
    setGuardVerifier(null);
  }
});

test("capabilitiesOf reports where pushes, destructive commands and moved commits land, and when it cannot tell", () => {
  const run = (command: string) => {
    const log: string[] = [];
    const caps = capabilitiesOf(normalizeTool("Bash", { command }, "/synthetic/r/wt-feature").items, [], {
      git_branch: "feature", cwd: "/synthetic/r/wt-feature", repo_root: "/synthetic/r/wt-feature", home: "/synthetic/home", platform: "linux",
      onWrite: (folder, cap) => log.push(`${folder}:${cap}`),
      onUnplaced: (cap) => log.push(`?:${cap}`),
    });
    return { caps: [...caps].sort(), log: [...new Set(log)].sort() };
  };
  // The folder a moved commit lands in is not a checkout Align can read here: its branch is unknown, so protected.
  assert.deepEqual(run("cd ../wt-main && git commit -m x").caps, ["git_local", "git_main", "run_local"]);
  assert.ok(run("cd ../wt-main && git commit -m x").log.includes("/synthetic/r/wt-main:git_main"));
  assert.deepEqual(run(`cd "$X" && git commit -m y`).log, ["?:git_main"]);
  assert.deepEqual(run("rm -rf /synthetic/r/B/src").log, ["/synthetic/r/B/src:destructive", "/synthetic/r/B:edit_code"]);
  assert.deepEqual(run("git -C /synthetic/r/B reset --hard HEAD~3").log, ["/synthetic/r/B:destructive", "/synthetic/r/B:git_local"]);
  assert.deepEqual(run("git -C /synthetic/r/B push origin main").log, ["/synthetic/r/B:push"]);
  assert.deepEqual(run(`cd "$X" && git push origin main`).log, ["?:push"]);
});
