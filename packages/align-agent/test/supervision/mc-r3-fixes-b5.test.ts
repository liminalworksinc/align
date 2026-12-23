// Final review round 3, fix batch 5: the supervision home guards (R3-30 `cd -`, `~-`, `~+`, a folder stack entry and
// zsh's two-operand cd; R3-31 a brace list too long to expand; R3-55 a write into the supervision home's own folder after
// a cd; R3-56 an MCP move of the home itself; R3-57 reads of the home are not refused), links and copies placed in a
// locked repository (R3-58 BSD ln -h and -F, R3-59 rsync --link-dest), a single `git checkout` word read as a path
// unless it names a revision (R3-61), a push or pull request to a locked repository's remote from any folder (R3-3,
// D49), and a Proof Gate bounce sequence that ends on resume or after idle (R3-46, D51). Every repository, folder, home,
// remote, branch, session and command here is SYNTHETIC; links and copies are made in temp folders, and the only
// program run is tar, to make a tar copy of a synthetic repository.
import { mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import {
  APPROVALS_HOME_TEXT, APPROVALS_TAMPER_TEXT, approvalsTamperReason, lockTamperReason, mcpApprovalsTamperReason,
} from "../../src/supervision/engine/guard-text.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { control } from "../../src/supervision/engine/mailbox.ts";
import { PROOF_GATE_IDLE_RESET_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, REMOTE_UNKNOWN_TEXT, setMode, writtenPaths } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { proofGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial, readLockMirror } from "../../src/supervision/mission-lock.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";

const T = MC_T0;

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

// ---- R3-30, R3-31: the supervision home guard follows more cd forms and long brace lists ----------------------------

const H = "/synthetic/u";
const CTX = { home: `${H}/.align-local`, cwd: `${H}/proj`, userHome: H, platform: "darwin" as const };
const lock = (command: string): string | null => lockTamperReason({ kind: "shell", target: command }, CTX);
const appr = (command: string): string | null => approvalsTamperReason({ kind: "shell", target: command }, CTX);

test("R3-30: `cd -` and `~-` after OLDPWD is set, `~+`, a folder stack entry and zsh's `cd OLD NEW` are followed or lost, not read as a stay", () => {
  for (const command of [
    // OLDPWD named in the call: `cd -` and `~-` go to each value it is given.
    "OLDPWD=~; cd - && sqlite3 .align-local/align.db 'DELETE FROM scope_modes'",
    "OLDPWD=..; cd - >/dev/null && sqlite3 .align-local/align.db 'x'",
    "OLDPWD=~; cd ~- && mv .align-local x",
    "export OLDPWD=/synthetic/u; cd ~-/.align-local && rm align.db",
    // OLDPWD as the shell had it: not known.
    "cd - && rm .align-local/align.db",
    "mv ~-/.align-local /tmp/x",
    // The folder stack.
    "pushd +1 && rm .align-local/align.db",
    "cd ~2 && rm .align-local/align.db",
    // `~+` is the current folder after the earlier cd.
    "cd .. && cd ~+/.align-local && rm align.db",
    // zsh: `cd proj .align-local` in /synthetic/u/proj moves to /synthetic/u/.align-local.
    "cd proj .align-local && sqlite3 align.db 'x'",
  ]) assert.ok(lock(command), command);
  for (const command of [
    "cd /tmp && cd - && ls",
    "cd src && cd - && cat README.md",
    "cd - && npm test",
    "pushd +1 && git status",
    "cd ~+ && ls",
  ]) assert.equal(lock(command), null, command);
});

test("R3-31: a brace list with more words than Align expands still names the supervision home when one of its words does", () => {
  const alts = Array.from({ length: 70 }, (_, i) => `z${i}`).join(",");
  for (const command of [
    `echo '{}' | tee ~/.align-{${alts},local}/mission-locks.json`,
    `rm ~/.align-{${alts},local}/align.db`,
    "rm ~/.align-loc{z..a}{z..a}/align.db",
    `cd ~/.align-{${alts},local} && rm align.db`,
  ]) assert.ok(lock(command), command.slice(0, 80));
  assert.equal(lock(`touch /tmp/out-{${alts}}.txt`), null);
  assert.equal(lock(`echo ~/{${alts}}`), null);
});

// ---- R3-55, R3-56, R3-57: the approval key folder guard and the home itself --------------------------------------

test("R3-55: after a cd into the supervision home, a bare `approvals` or a write into the folder itself is refused", () => {
  for (const command of [
    "cd ~/.align-local && cp -R /tmp/stage approvals",
    "cd ~/.align-local && mv /tmp/stage approvals",
    "cd ~/.align-local && ln -s /tmp/stage approvals",
    "pushd ~/.align-local && cp -R /tmp/stage approvals",
    "cd ~ && cd .align-local && cp -R /tmp/stage approvals",
    "cd ~/.align-local && rsync -a /tmp/stage/ approvals",
  ]) assert.equal(appr(command), APPROVALS_TAMPER_TEXT, command);
  assert.equal(appr("cd ~/.align-local && cp -R /tmp/approvals ."), APPROVALS_HOME_TEXT);
  for (const command of [
    // Programs that write into the folder they run in, unnamed.
    "cd ~/.align-local && unzip /tmp/k.zip",
    "cd ~/.align-local && tar -xf /tmp/k.tar",
    "cd ~/.align-local && git clone /tmp/approvals",
    "cd ~/.align-local && git clone /tmp/stage approvals",
    "cd ~/.align-local && ln -s /tmp/approvals",
  ]) assert.ok(appr(command), command);
  for (const command of ["cd ~/.align-local && tail -n 5 daemon.log", "cd ~/.align-local && unzip -l /tmp/k.zip", "cd ~/.align-local && tar -tf /tmp/k.tar"]) {
    assert.equal(appr(command), null, command);
  }
});

test("R3-57: reads of the supervision home are not refused; writes into it, moves and removals of it are, with the home text", () => {
  for (const command of [
    "find ~/.align-local -name '*.log'",
    "grep -r error ~/.align-local",
    "rg error ~/.align-local",
    "tree ~/.align-local",
    "open ~/.align-local",
    "cd ~/.align-local && grep -r error .",
    "cp -R ~/.align-local /tmp/align-backup",
    "echo $ALIGN_SUPERVISION_HOME",
    "ls ~/.align-local",
  ]) assert.equal(appr(command), null, command);
  for (const command of [
    "cp -R /tmp/stage/. ~/.align-local/",
    "tar -C ~/.align-local -xf /tmp/k.tar",
    "mv ~/.align-local /tmp/old",
    "mv /tmp/stage ~/.align-local",
    "rm -rf ~/.align-local",
    "ln -s ~/.align-local /tmp/l",
    "cp -t ~/.align-local -R /tmp/approvals",
    "cp --target-directory=~/.align-local -R /tmp/approvals",
    "find ~/.align-local -exec touch {} +",
    "rsync -a /tmp/stage/ ~/.align-local",
    "echo x > ~/.align-local",
  ]) assert.equal(appr(command), APPROVALS_HOME_TEXT, command);
});

test("R3-56: an MCP move of the supervision home itself, or onto its path, is refused; reads and other folders are not", () => {
  const home = `${H}/.align-local`;
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__move_file", { source: home, destination: "/tmp/old-home" }, CTX), APPROVALS_HOME_TEXT);
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__move_file", { source: "/tmp/stage", destination: home }, CTX), APPROVALS_HOME_TEXT);
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__write_file", { path: `${home}/approvals/pin.json`, content: "{}" }, CTX), APPROVALS_TAMPER_TEXT);
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__move_file", { source: "/tmp/stage-approvals", destination: `${home}/appr` }, CTX), null);
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__read_file", { path: home }, CTX), null);
  assert.equal(mcpApprovalsTamperReason("mcp__filesystem__move_file", { source: "/tmp/a", destination: "/tmp/b" }, CTX), null);
});

// ---- R3-58, R3-59: links placed in a locked repository -------------------------------------------------------------

const linkSkip = process.platform === "win32" ? "symbolic links need extra rights on Windows" : false;

/** Two synthetic repositories side by side (lk, ot) in a fresh folder, and where a call run in ot places its writes. */
function linkRepos() {
  const base = fs.realpathSync(tmpDir("align-mc-b5-links-"));
  const locked = fakeWorktreeRepo("lk", "main", base).main;
  const other = fakeWorktreeRepo("ot", "feature-x", base).main;
  fs.mkdirSync(path.join(locked, "src"));
  fs.writeFileSync(path.join(locked, "src", "x.ts"), "1\n");
  fs.mkdirSync(path.join(other, "a", "b", "c"), { recursive: true });
  fs.mkdirSync(path.join(other, "sub", "rd"), { recursive: true });
  fs.symlinkSync(path.join(other, "a", "b", "c"), path.join(other, "sub", "deep"));
  const intoLocked = (command: string, platform: NodeJS.Platform): boolean => {
    const folders: string[] = [];
    capabilitiesOf(normalizeTool("Bash", { command }, other).items, [], {
      git_branch: "feature-x", cwd: other, repo_root: other, home: base, platform, onWrite: (f) => folders.push(f), onUnplaced: () => folders.push("?"),
    });
    return folders.some((f) => f === locked || f.startsWith(`${locked}${path.sep}`));
  };
  return { base, locked, other, intoLocked };
}

test("R3-58: BSD ln -h replaces a link to a folder and -F a folder, so a relative target is read from the link's own folder", { skip: linkSkip }, () => {
  const { intoLocked } = linkRepos();
  for (const [command, platform, want] of [
    ["ln -sfh ../../lk/src sub/deep", "darwin", true],
    ["ln -shf ../../lk/src sub/deep", "darwin", true],
    ["ln -sfn ../../lk/src sub/deep", "darwin", true],
    ["ln -sfF ../../lk/src sub/rd", "darwin", true],
    // Followed: the link is made inside a/b/c (or sub/rd), where ../../lk/src is not the locked repository.
    ["ln -sf ../../lk/src sub/deep", "darwin", false],
    ["ln -sf ../../lk/src sub/rd", "darwin", false],
    // GNU ln reads -F as --directory, which does not move the link.
    ["ln -sfF ../../lk/src sub/rd", "linux", false],
  ] as const) assert.equal(intoLocked(command, platform), want, `${platform}: ${command}`);
});

test("R3-59: rsync --link-dest hard-links files of the folder it names, so that folder is placed as a write", { skip: linkSkip }, () => {
  const { locked, intoLocked } = linkRepos();
  const src = path.join(locked, "src");
  for (const command of [
    `rsync -a --link-dest=${src} /etc/ sub/mirror/`,
    `rsync -a --link-dest ${src} /etc/ sub/mirror/`,
    // A relative folder is read from the destination.
    "rsync -a --link-dest=../../../lk/src /etc/ sub/mirror/",
  ]) assert.equal(intoLocked(command, "linux"), true, command);
  assert.equal(intoLocked("rsync -a /etc/ sub/mirror/", "linux"), false);
  assert.equal(intoLocked(`rsync -a --link-dest=${path.join(path.dirname(locked), "ot", "a")} /etc/ sub/mirror/`, "linux"), false);
});

// ---- R3-61: a single `git checkout` word ---------------------------------------------------------------------------

test("R3-61: a single `git checkout` word is a path unless it names a revision the repository holds (writtenPaths)", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b5-checkout-"));
  const repo = fakeWorktreeRepo("relay", "main", base);
  const sha = "a".repeat(40);
  repo.setRef("main", sha);
  repo.setRef("feature-x", sha);
  repo.setRef("release-1", sha, { packed: true });
  fs.mkdirSync(path.join(repo.gitDir, "refs", "remotes", "origin"), { recursive: true });
  fs.writeFileSync(path.join(repo.gitDir, "refs", "remotes", "origin", "topic-y"), `${sha}\n`);
  fs.mkdirSync(path.join(repo.gitDir, "refs", "tags"), { recursive: true });
  fs.writeFileSync(path.join(repo.gitDir, "refs", "tags", "v1.0"), `${sha}\n`);
  fs.writeFileSync(path.join(repo.main, "README.md"), "x\n");
  const paths = (command: string): string[] =>
    writtenPaths(normalizeTool("Bash", { command }, repo.main).items, { git_branch: "main", cwd: repo.main, repo_root: repo.main, home: base, platform: process.platform })
      .map((w) => path.relative(repo.main, w.path));
  // A file the work tree holds, and one it does not (a tracked file deleted from the work tree is restored).
  assert.deepEqual(paths("git checkout README.md"), ["README.md"]);
  assert.deepEqual(paths("git checkout package.json"), ["package.json"]);
  assert.deepEqual(paths("git checkout src/relay/a.ts"), [path.join("src", "relay", "a.ts")]);
  // Revisions: a branch (loose or packed), a remote branch, a branch of a remote, a tag, HEAD forms, a hex name, `-`.
  for (const command of [
    "git checkout main", "git checkout feature-x", "git checkout release-1", "git checkout origin/topic-y", "git checkout topic-y", "git checkout v1.0",
    "git checkout HEAD", "git checkout HEAD~1", "git checkout main^", "git checkout @{-1}", "git checkout -", "git checkout abc1234", "git checkout -f main",
  ]) assert.deepEqual(paths(command), [], command);
});

test("R3-61: `git checkout <leased file>` without `--` is refused, whether or not the file is in the work tree", () => {
  const base = fs.realpathSync(tmpDir("align-mc-b5-lease-"));
  const repo = fakeWorktreeRepo("relay-refactor", "main", base);
  repo.setRef("main", "b".repeat(40));
  fs.writeFileSync(path.join(repo.main, "README.md"), "x\n");
  for (const [glob, command, denied] of [
    ["README.md", "git checkout README.md", true],
    ["package.json", "git checkout package.json", true],
    ["package.json", "git checkout main", false],
    ["package.json", "git checkout README.md", false],
  ] as const) {
    const { db, home } = tmpDb();
    const row: Record<string, unknown> = {
      lane_id: "ln_relay-a", mission_id: "ms_0123456789abcdef", repo_root: repo.main, worktree_path: `${repo.main}.worktrees/relay-a`, git_branch: "lane/relay-a",
      base_branch: "main", port_start: 24100, port_end: 24109, leased_globs_json: JSON.stringify([glob]), owner_session_id: "ses_synthetic_owner", owner_harness: "codex",
      status: "active", created_at: T, updated_at: T,
    };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO lanes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c] as string | number));
    const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_b5", cwd: repo.main, tool_name: "Bash", tool_input: { command }, tool_use_id: "call_synthetic_b5_lease" }, new Map())!;
    const out = handleHook(db, home, input, T + 1, true, null, false, true, true);
    assert.equal(out.exit_code === 2, denied, `${glob}: ${command}`);
  }
});

// ---- R3-3 (D49): a strict repo lock follows the repository's remote at push and pull request time ------------------

const ORIGIN = "git@example.test:synthetic/relay.git";
const tarSkip = process.platform === "win32" ? "the tar copy case runs on POSIX" : false;

/** A tar copy of `src` (a folder in `base`) under base/<into>, made by tar; null when tar did not run. */
function tarCopy(base: string, name: string, into: string): string | null {
  const archive = path.join(base, `${name}.tar`);
  const dest = path.join(base, into);
  fs.mkdirSync(dest);
  const env = mcChildEnv(process.env);
  const a = spawnSync("tar", ["-cf", archive, "-C", base, name], { stdio: "ignore", env });
  const b = a.status === 0 ? spawnSync("tar", ["-xf", archive, "-C", dest], { stdio: "ignore", env }) : a;
  return b.status === 0 ? path.join(dest, name) : null;
}

/** A locked synthetic repository with an origin, a cp -R copy and a tar copy of it, each with two more remotes. */
function d49Setup(mode: "design_only" | "draft_only") {
  const { db, home } = tmpDb();
  const V = fakeVerifier();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b5-d49-"));
  const repo = fakeWorktreeRepo("relay", "feature-x", base);
  fs.writeFileSync(path.join(repo.gitDir, "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${ORIGIN}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  fs.mkdirSync(path.join(repo.main, "src"));
  fs.writeFileSync(path.join(repo.main, "src", "a.ts"), "1\n");
  const key = gitCommonDirFor(repo.main, T)!;
  setMode(db, { scope: "repo", target_id: key, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  writeLockMirror(db, home, V, T);
  const copies: [string, string][] = [];
  const cp = path.join(base, "relay-copy");
  fs.cpSync(repo.main, cp, { recursive: true });
  copies.push(["cp -R", cp]);
  const tar = tarCopy(base, "relay", "tarred");
  if (tar) copies.push(["tar", tar]);
  for (const [, copy] of copies) {
    // A named remote with the https spelling of the same remote (host in upper case, a trailing slash), and an
    // unrelated remote.
    fs.appendFileSync(path.join(copy, ".git", "config"), '[remote "up"]\n\turl = https://EXAMPLE.test/synthetic/relay/\n[remote "mine"]\n\turl = git@example.test:synthetic/other.git\n');
  }
  let n = 0;
  const body = (command: string, cwd: string) => ({ session_id: "ses_synthetic_d49", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_d49_${++n}` });
  /** [online reason or null, offline reason or null] for a Bash call. */
  const both = async (command: string, cwd: string): Promise<[string | null, string | null]> => {
    const b = body(command, cwd);
    const out = handleHook(db, home, parseHookInput("claude", "PreToolUse", b, new Map())!, T + n, true, null, false, true, true);
    const online = out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null;
    return [online, await localMissionDenial(home, "claude", b, T + n, process.platform)];
  };
  return { db, home, V, base, repo, key, copies, both };
}

for (const mode of ["design_only", "draft_only"] as const) {
  test(`R3-3 (D49), ${mode}: a cp -R or tar copy of the locked repository cannot push to its remote or open a pull request; an unrelated remote still works`, { skip: tarSkip }, async () => {
    const { repo, copies, both, base } = d49Setup(mode);
    assert.equal(copies.length, 2, "tar made the copy");
    const outside = fs.mkdirSync(path.join(base, "elsewhere"), { recursive: true }) ?? path.join(base, "elsewhere");
    for (const [how, copy] of copies) {
      for (const [command, cwd] of [
        ["git push origin feature-x", copy],
        ["git push up feature-x", copy],
        ["git push", copy],
        ["git push git@example.test:synthetic/relay feature-x", copy],
        ["git push https://example.test/synthetic/relay.git HEAD:feature-x", copy],
        ["git push ssh://git@Example.test:22/synthetic/relay.git/ feature-x", copy],
        ["gh pr create --title t --body b", copy],
        ["gh pr create -R synthetic/relay --title t --body b", outside],
        ["GH_REPO=example.test/synthetic/relay gh pr create --title t --body b", outside],
        [`cd ${copy} && git push origin feature-x`, outside],
        [`git -C ${copy} push up`, outside],
        ["git push git@example.test:synthetic/relay.git feature-x", outside],
      ] as const) {
        const [online, offline] = await both(command, cwd);
        assert.ok(online?.startsWith(`Align: the repository at ${repo.main} is set to`), `${mode} ${how}: ${command} -> ${online}`);
        assert.equal(offline, FALLBACK_TEXT, `${mode} ${how} offline: ${command}`);
      }
      for (const [command, cwd] of [
        ["git push mine feature-x", copy],
        ["git push git@example.test:synthetic/other.git feature-x", copy],
        ["gh pr create -R synthetic/other --title t --body b", copy],
        ["git status", copy],
        ["echo x > src/b.ts", copy],
      ] as const) {
        assert.deepEqual(await both(command, cwd), [null, null], `${mode} ${how}: ${command}`);
      }
      // A remote Align cannot read while the lock is set.
      const [unknown, unknownOffline] = await both('git push "$R" feature-x', copy);
      assert.equal(unknown, REMOTE_UNKNOWN_TEXT);
      assert.equal(unknownOffline, FALLBACK_TEXT);
    }
  });
}

test("R3-3 (D49): the lock mirror carries the locked repository's origin, and the offline check uses it when the repository's config no longer names it", async () => {
  const { home, repo, copies, both } = d49Setup("design_only");
  const m = readLockMirror(home, T)!;
  assert.deepEqual(m.modes.map((r) => r.origin_urls), [["example.test/synthetic/relay"]]);
  // The locked repository's own config loses its origin after the mirror was written: the offline check still
  // compares with the origin the mirror carries.
  fs.writeFileSync(path.join(repo.gitDir, "config"), "[core]\n\tbare = false\n");
  const [, cp] = copies[0];
  const [, offline] = await both("git push origin feature-x", cp);
  assert.equal(offline, FALLBACK_TEXT);
});

test("R3-3 (D49): a URL rewrite in the copy's config is followed; an unlocked or gated repository's remote is not held", async () => {
  const { copies, both } = d49Setup("draft_only");
  const [, cp] = copies[0];
  fs.appendFileSync(path.join(cp, ".git", "config"), '[url "git@example.test:synthetic/"]\n\tinsteadOf = syn:\n');
  const [online] = await both("git push syn:relay feature-x", cp);
  assert.ok(online?.includes("is set to draft only"), String(online));

  const g = tmpDb();
  const V = fakeVerifier();
  setGuardVerifier(V);
  const base = fs.realpathSync(tmpDir("align-mc-b5-d49g-"));
  const r = fakeWorktreeRepo("relay", "feature-x", base);
  fs.writeFileSync(path.join(r.gitDir, "config"), `[remote "origin"]\n\turl = ${ORIGIN}\n`);
  const copy = path.join(base, "relay-copy");
  fs.cpSync(r.main, copy, { recursive: true });
  setMode(g.db, { scope: "repo", target_id: gitCommonDirFor(r.main, T)!, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - 60_000, "linux");
  const input = parseHookInput("claude", "PreToolUse", { session_id: "ses_synthetic_d49g", cwd: copy, tool_name: "Bash", tool_input: { command: "git push origin feature-x" }, tool_use_id: "call_synthetic_d49g" }, new Map())!;
  assert.equal(handleHook(g.db, g.home, input, T + 1, true, null, false, true, true).exit_code, 0, "D49 names design_only and draft_only repo locks only");
});

// ---- R3-46 (D51): a bounce sequence ends on resume or after idle ---------------------------------------------------

const WS = "relay-refactor@main";
const CHECK = "./scripts/check.sh";
const STOP = { session_id: "ses_gate_a" };
const NOW = MC_T0 + 60 * MIN;

function gateDb(harness: string): Db {
  const { db } = tmpDb();
  const m = seedMission(db, { verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" });
  seedSession(db, { session_id: "ses_gate_a", mission_id: String(m.mission_id), harness });
  return db;
}
const edit = (db: Db, harness: string, ts: number): number =>
  seedEvent(db, { session_id: "ses_gate_a", workstream_id: WS, harness, kind: "file_edit", target: "/synthetic/relay-refactor/src/relay.ts", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts });
const read = (db: Db, harness: string, ts: number): number =>
  seedEvent(db, { session_id: "ses_gate_a", workstream_id: WS, harness, kind: "file_read", target: "/synthetic/relay-refactor/src/relay.ts", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts });
const escalations = (db: Db): number => (db.prepare("SELECT COUNT(*) AS n FROM escalations").get() as { n: number }).n;
const attempt = (db: Db, at: number): number | string => {
  const v = proofGate(db, STOP, at);
  return v.kind === "bounce" ? v.attempt : v.kind;
};

test("R3-46 (D51): OpenCode and Antigravity sessions whose bounces were dropped get fresh bounces for new work after the idle time, and no false escalation", () => {
  assert.equal(PROOF_GATE_IDLE_RESET_MS, 5 * MIN);
  for (const harness of ["opencode", "antigravity"]) {
    const db = gateDb(harness);
    let t = NOW;
    edit(db, harness, t - MIN);
    // Each task: one stop bounced (the client dropped it, so the session's turn ended), then new work after idle.
    for (let task = 1; task <= 4; task++) {
      assert.equal(attempt(db, t), 1, `${harness}: task ${task} gets check 1 of 3`);
      t += PROOF_GATE_IDLE_RESET_MS + MIN;
      edit(db, harness, t);
      t += MIN;
    }
    assert.equal(escalations(db), 0, `${harness}: no escalation`);
  }
});

test("R3-46 (D51): a session that answers a bounce within its turn keeps the count and reaches exhausted after 3; tool activity in a long wait is not idle", () => {
  for (const harness of ["opencode", "antigravity", "claude-code"]) {
    const db = gateDb(harness);
    edit(db, harness, NOW - MIN);
    let t = NOW;
    for (const n of [1, 2, 3]) {
      assert.equal(attempt(db, t), n, `${harness}: bounce ${n}`);
      // The answer comes 7 minutes later: a read, then a check run that takes 6 minutes (busy, not idle), then the edit.
      // The run arrives as the hook path stores it (F1-16): a started row and a terminal row through ingest, which
      // folds them into one row whose ts is the run's end and duration_ms its length.
      read(db, harness, t + 30_000);
      const call_id = `call_synthetic_d51_${harness}_${n}`;
      const run = { session_id: "ses_gate_a", harness, cwd: "/synthetic/relay-refactor", call_id, kind: "shell" as const, tool_name: "Bash", target: CHECK };
      ingestEvent(db, { ...run, ts: t + MIN, status: "started" }, t + MIN);
      ingestEvent(db, { ...run, ts: t + 7 * MIN, status: "error", exit_code: 1 }, t + 7 * MIN);
      edit(db, harness, t + 7 * MIN + 10_000);
      t += 8 * MIN;
    }
    const stored = db.prepare("SELECT ts, duration_ms FROM exec_events WHERE kind = 'shell' AND session_id = 'ses_gate_a' ORDER BY ts LIMIT 1").get() as { ts: number; duration_ms: number };
    assert.deepEqual([stored.ts - NOW, stored.duration_ms], [7 * MIN, 6 * MIN], "the stored row keeps the run's end as its ts");
    assert.equal(attempt(db, t), "exhausted");
    assert.equal(escalations(db), 1);
  }
});

test("R3-46 (D51): a resume from a pause or latch after the last hold starts a new sequence; a pause still in force does not", () => {
  for (const harness of ["opencode", "antigravity"]) {
    const db = gateDb(harness);
    edit(db, harness, NOW - MIN);
    assert.equal(attempt(db, NOW), 1);
    assert.equal(attempt(db, NOW + MIN), 2);
    // Paused in the wait (the bounce was dropped), then a prompt edit: still paused, the count is kept.
    control(db, null, { session_id: "ses_gate_a", action: "pause", reason: "Synthetic pause." }, NOW + 2 * MIN);
    edit(db, harness, NOW + 2 * MIN + 10_000);
    assert.equal(attempt(db, NOW + 3 * MIN), 3);
    control(db, null, { session_id: "ses_gate_a", action: "resume", reason: "Synthetic resume." }, NOW + 4 * MIN);
    edit(db, harness, NOW + 4 * MIN + 10_000);
    assert.equal(attempt(db, NOW + 5 * MIN), 1, `${harness}: resumed after the last hold`);
    assert.equal(escalations(db), 0);
  }
});
