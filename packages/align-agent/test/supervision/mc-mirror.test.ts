// The lock mirror align-d writes (engine/lock-mirror.ts) and the hook clients' offline check that reads it
// (supervision/mission-lock.ts, PLAN PR 3 task 13). Every repository, session, mission, recipient and command here is
// SYNTHETIC (temporary fake repositories, ses_synthetic_* sessions, example.test addresses); nothing runs git or a
// program, and nothing reaches a host. Proofs come from the shared fake verifier, so no key is read.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { CALL_PAUSE_TEXT, callOn, pauseAll, resumeAll } from "../../src/supervision/engine/fleet.ts";
import { LOCK_MIRROR, lockMirrorContent, lockMirrorText, writeLockMirror, type LockMirrorV1 } from "../../src/supervision/engine/lock-mirror.ts";
import { missionStateLive, ownCommandText } from "../../src/supervision/engine/mission-guard.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import {
  CORE_SPECIFIERS, FALLBACK_TEXT, LATE_TEXT, localMissionDenial, missionCallFromBody, mirrorHoldsLock, offlineRefusal, readLockMirror, type CoreLoader,
} from "../../src/supervision/mission-lock.ts";
import { defaultSupervisionHome, lockMirrorPresent } from "../../src/supervision/lock-refusal.ts";
import { resolvePaths } from "../../src/paths.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedSession } from "./mc-support/fixtures.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const T = MC_T0;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const V = fakeVerifier();
const posixOnly = { skip: process.platform === "win32" ? "file modes need a POSIX file system" : false };
const MISSION_LOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "supervision", "mission-lock.ts");

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

/** A loader that records each specifier it is asked for and loads the real module. */
function spyLoader(): { load: CoreLoader; calls: string[] } {
  const calls: string[] = [];
  const base = pathToFileURL(MISSION_LOCK);
  return { calls, load: (s) => { calls.push(s); return import(new URL(s, base).href); } };
}

const mirrorFile = (home: string) => path.join(home, LOCK_MIRROR);
const readJson = (home: string) => JSON.parse(fs.readFileSync(mirrorFile(home), "utf8")) as LockMirrorV1;

const bash = (command: string, cwd: string, session_id = "ses_synthetic_mirror") => ({ session_id, cwd, tool_name: "Bash", tool_input: { command } });
const edit = (file: string, cwd: string, session_id = "ses_synthetic_mirror") => ({ session_id, cwd, tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" } });
const read = (file: string, cwd: string, session_id = "ses_synthetic_mirror") => ({ session_id, cwd, tool_name: "Read", tool_input: { file_path: file } });
const send = (cwd: string, session_id = "ses_synthetic_mirror") => ({
  session_id, cwd, tool_name: "mcp__synthetic_gmail__send_message", tool_input: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body." },
});

test("writeLockMirror: no file while nothing is live; 0600 with the live locks (never the terms); removed when the last one ends", posixOnly, () => {
  const { db, home } = tmpDb();
  writeLockMirror(db, home, V, T);
  assert.equal(fs.existsSync(mirrorFile(home)), false);
  // An observe-only boundary stops nothing, so it does not make a mirror either.
  addBoundary(db, "deny_outbound_terms", { terms: ["Synthetic Corp"] }, "observe", "human_cli", T);
  writeLockMirror(db, home, V, T);
  assert.equal(fs.existsSync(mirrorFile(home)), false);

  addBoundary(db, "deny_outbound_terms", { terms: ["Synthetic Corp", "Project Synthetic"] }, "block", "human_cli", T, T + HOUR);
  addBoundary(db, "deny_destructive_shell", { protected_branches: ["release"] }, "block", "human_cli", T, T + HOUR);
  const mode = setMode(db, { scope: "session", target_id: "ses_synthetic_mirror", mode: "draft_only", allow_docs: true, protect_main: true, expires_at: T + HOUR, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T + 1);
  const st = fs.statSync(mirrorFile(home));
  assert.equal(st.mode & 0o777, 0o600);
  const text = fs.readFileSync(mirrorFile(home), "utf8");
  assert.ok(!/synthetic corp|project synthetic/i.test(text), "terms never reach the mirror");
  const m = readJson(home);
  assert.equal(m.v, 1);
  assert.equal(m.written_at, T + 1);
  assert.deepEqual(m.boundaries.map((b) => b.kind).sort(), ["deny_destructive_shell", "deny_outbound_terms"]);
  assert.deepEqual(m.boundaries.find((b) => b.kind === "deny_destructive_shell")?.protected_branches, ["release"]);
  assert.equal(m.modes.length, 1);
  assert.equal(m.modes[0].mode_id, mode.mode_id);
  assert.deepEqual(m.modes[0].session_ids, ["ses_synthetic_mirror"]);
  assert.deepEqual(m.call, { on_a_call: false, since: null });
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith(LOCK_MIRROR) && f !== LOCK_MIRROR), [], "no temporary file left behind");

  // With the boundaries and the mode past their end times, the file goes.
  writeLockMirror(db, home, V, T + 2 * HOUR);
  assert.equal(fs.existsSync(mirrorFile(home)), false);
});

test("writeLockMirror never throws: an unwritable home leaves no file and the caller goes on", posixOnly, () => {
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  const blocked = path.join(tmpDir("align-mc-mirror-"), "file-not-folder");
  fs.writeFileSync(blocked, "synthetic");
  const writes = process.stderr.write;
  const lines: string[] = [];
  process.stderr.write = ((chunk: string) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    assert.doesNotThrow(() => writeLockMirror(db, path.join(blocked, "home"), V, T));
  } finally {
    process.stderr.write = writes;
  }
  assert.ok(lines.length <= 1);
  writeLockMirror(db, home, V, T);
  assert.ok(fs.existsSync(mirrorFile(home)));
});

test("a lock write on the guard's own connection is seen at once: the mirror writer counts it", () => {
  const { db, home } = tmpDb();
  assert.equal(missionStateLive(db, T), false);
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  assert.equal(missionStateLive(db, T + 1), true);
});

test("readLockMirror reads only a private regular file of at most 256 KB holding version 1", posixOnly, () => {
  const home = tmpDir("align-mc-mirror-");
  const file = mirrorFile(home);
  assert.equal(readLockMirror(home), null, "no file");
  const good = { v: 1, written_at: T, boundaries: [{ kind: "deny_destructive_shell", enforcement: "block" }], modes: [], passes: [], call: { on_a_call: false, since: null } };
  fs.writeFileSync(file, JSON.stringify(good), { mode: 0o600 });
  assert.equal(readLockMirror(home)?.boundaries[0].kind, "deny_destructive_shell");
  fs.chmodSync(file, 0o644);
  assert.equal(readLockMirror(home), null, "readable by others");
  assert.notEqual(readLockMirror(home, T, "win32"), null, "win32 checks only the type");
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, JSON.stringify({ ...good, v: 2 }));
  assert.equal(readLockMirror(home)?.incomplete, true, "another version: which locks it holds is not known");
  fs.writeFileSync(file, "{not json");
  assert.equal(readLockMirror(home)?.incomplete, true, "not JSON");
  assert.equal(mirrorHoldsLock(home), true);
  fs.writeFileSync(file, JSON.stringify({ ...good, pad: "x".repeat(256 * 1024) }));
  assert.equal(readLockMirror(home), null, "too large");
  fs.rmSync(file);
  const target = path.join(home, "elsewhere.json");
  fs.writeFileSync(target, JSON.stringify(good), { mode: 0o600 });
  fs.symlinkSync(target, file);
  assert.equal(readLockMirror(home), null, "a symlink");
  // Unknown modes read as the strictest.
  fs.rmSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...good, modes: [{ mode_id: "sm_x", scope: "session", target_id: "ses_synthetic_x", mode: "anything", session_ids: ["ses_synthetic_x"], places: [], created_at: T, expires_at: null }] }), { mode: 0o600 });
  assert.equal(readLockMirror(home)?.modes[0].mode, "design_only");
});

test("localMissionDenial loads no engine module when there is no mirror or nothing in it is live", async () => {
  const home = tmpDir("align-mc-mirror-");
  const cwd = tmpDir("align-mc-work-");
  const spy = spyLoader();
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin main", cwd), T, process.platform, spy.load), null);
  assert.deepEqual(spy.calls, []);
  // Only an observe boundary and an expired mode: still nothing to load.
  fs.writeFileSync(mirrorFile(home), JSON.stringify({
    v: 1, written_at: T, boundaries: [{ kind: "deny_outbound_terms", enforcement: "observe" }], passes: [], call: { on_a_call: false, since: null },
    modes: [{ mode_id: "sm_x", scope: "session", target_id: "ses_synthetic_mirror", mode: "design_only", allow_docs: 0, protect_main: 1, created_at: T - HOUR, expires_at: T - 1, session_ids: ["ses_synthetic_mirror"], places: [] }],
  }), { mode: 0o600 });
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin main", cwd), T, process.platform, spy.load), null);
  assert.deepEqual(spy.calls, []);
  // A live mirror loads the cores.
  fs.writeFileSync(mirrorFile(home), JSON.stringify({ v: 1, written_at: T, boundaries: [], modes: [], passes: [], call: { on_a_call: true, since: T } }), { mode: 0o600 });
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin main", cwd), T, process.platform, spy.load), CALL_PAUSE_TEXT);
  assert.deepEqual([...spy.calls].sort(), [...CORE_SPECIFIERS].sort());
  // The module itself imports only builtins and the pure pause, private-file and lock-refusal modules (types aside),
  // and lock-refusal.ts (which src/hook.ts loads on every call) only builtins and the private-file check pause.ts loads too.
  const statics = (file: string) => [...fs.readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(statics(MISSION_LOCK))].sort(), ["./lock-refusal.ts", "./pause.ts", "./platform/private-file.ts", "node:fs", "node:os", "node:path"]);
  assert.deepEqual(statics(path.join(path.dirname(MISSION_LOCK), "lock-refusal.ts")).sort(), ["./platform/private-file.ts", "node:fs", "node:os", "node:path"]);
  assert.ok(statics(path.join(path.dirname(MISSION_LOCK), "pause.ts")).includes("./platform/private-file.ts"), "the hook loads it already");
  assert.deepEqual(statics(path.join(path.dirname(MISSION_LOCK), "platform", "private-file.ts")), []);
});

test("a pause-all pause alone keeps the mirror: offline, ledger and latch edits and resume-all are refused until resume-all ends it", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  for (const id of ["ses_synthetic_all_a", "ses_synthetic_all_b"]) seedSession(db, { session_id: id, last_active_at: T - MIN });
  assert.equal(lockMirrorContent(db, V, T), null, "nothing live");
  assert.equal(pauseAll(db, home, T, "human_cli", "linux").length, 2);
  writeLockMirror(db, home, V, T);
  assert.equal(readJson(home).paused_all, true);
  assert.equal(readLockMirror(home, T)?.paused_all, true);
  // Pause-all has no end time: the mirror never reads as expired while it holds.
  assert.equal(readJson(home).live_until, null);
  assert.equal(lockMirrorPresent(home, T + 365 * DAY), true);
  const tamper = `sqlite3 ${home}/align.db "UPDATE sessions SET status='active', pause_origin=NULL WHERE pause_origin='fleet_all'"`;
  assert.match(await localMissionDenial(home, "claude", bash(tamper, cwd, "ses_synthetic_all_c"), T + 1) ?? "", /names a file in Align's supervision folder/);
  assert.equal(await localMissionDenial(home, "claude", bash("align fleet resume-all", cwd, "ses_synthetic_all_c"), T + 1), ownCommandText("align fleet resume-all"));
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd, "ses_synthetic_all_c"), T + 1), null);
  // Once resume-all ends it, nothing is live and the file goes.
  resumeAll(db, home, T + MIN);
  writeLockMirror(db, home, V, T + MIN);
  assert.equal(fs.existsSync(mirrorFile(home)), false);
});

test("offline, any boundary in force stops every recognized send or public push; a destructive boundary stops its commands", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  addBoundary(db, "deny_outbound_terms", { terms: ["Synthetic Corp"] }, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin feature-x", cwd), T), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd), T), null);
  assert.equal(await localMissionDenial(home, "claude", bash("rm -rf node_modules", cwd), T), null);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd), T), null);

  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  for (const cmd of ["rm -rf ~", "git reset --hard", "bash -c 'rm -rf /'"]) assert.equal(await localMissionDenial(home, "claude", bash(cmd, cwd), T), FALLBACK_TEXT, cmd);
  for (const cmd of ["rm -rf node_modules", "npm test", "git status"]) assert.equal(await localMissionDenial(home, "claude", bash(cmd, cwd), T), null, cmd);
});

test("offline, a repo lock is matched by git common dir in every worktree; a session lock by its session; others work on", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-mirror", "main");
  const linked = repo.linked("feature-x");
  const elsewhere = fakeWorktreeRepo("other-mirror", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: true, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T);
  assert.equal(readJson(home).modes[0].target_id, gitCommonDirFor(repo.main, T));
  for (const root of [repo.main, linked]) {
    assert.equal(await localMissionDenial(home, "claude", edit(path.join(root, "src", "a.ts"), root, "ses_synthetic_any"), T), FALLBACK_TEXT, root);
    assert.equal(await localMissionDenial(home, "claude", read(path.join(root, "src", "a.ts"), root, "ses_synthetic_any"), T), null, root);
    assert.equal(await localMissionDenial(home, "claude", edit(path.join(root, "docs", "plan.md"), root, "ses_synthetic_any"), T), null, `${root}: docs allowed`);
  }
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(elsewhere.main, "src", "a.ts"), elsewhere.main, "ses_synthetic_any"), T), null);

  // A session lock follows the session wherever it works.
  const { db: db2, home: home2 } = tmpDb();
  seedSession(db2, { session_id: "ses_synthetic_locked", repo_root: elsewhere.main, git_branch: "main" });
  setMode(db2, { scope: "session", target_id: "ses_synthetic_locked", mode: "draft_only", allow_docs: false, protect_main: true, expires_at: T + HOUR, reason: null, set_by: "agent_mcp" }, T);
  writeLockMirror(db2, home2, V, T);
  assert.equal(await localMissionDenial(home2, "claude", bash("git push origin feature-x", elsewhere.main, "ses_synthetic_locked"), T), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home2, "claude", edit(path.join(elsewhere.main, "a.ts"), elsewhere.main, "ses_synthetic_locked"), T), null, "draft_only allows edits");
  assert.equal(await localMissionDenial(home2, "claude", bash("git push origin feature-x", elsewhere.main, "ses_synthetic_free"), T), null);
  // After the lock ends the mirror's row is ignored even before it is rewritten.
  assert.equal(await localMissionDenial(home2, "claude", bash("git push origin feature-x", elsewhere.main, "ses_synthetic_locked"), T + 2 * HOUR), null);
});

test("offline, a lock on a lane's workstream holds in the lane folder after a branch switch there (<repo>.worktrees/<name>)", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-lane-mirror", "main");
  // A linked worktree laid out as Align makes lanes, on lane/relay-a.
  const root = `${repo.main}.worktrees/relay-a`;
  const wtGit = path.join(repo.gitDir, "worktrees", "relay-a");
  fs.mkdirSync(wtGit, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/lane/relay-a\n");
  fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
  fs.writeFileSync(path.join(wtGit, "gitdir"), `${path.join(root, ".git")}\n`);
  fs.writeFileSync(path.join(root, ".git"), `gitdir: ${wtGit}\n`);
  setMode(db, { scope: "workstream", target_id: "relay-a@lane/relay-a", mode: "draft_only", allow_docs: false, protect_main: true, expires_at: T + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, T);
  writeLockMirror(db, home, V, T);
  const push = bash("git push origin HEAD:main", root, "ses_synthetic_unlinked");
  assert.equal(await localMissionDenial(home, "claude", push, T), FALLBACK_TEXT, "on the lane branch");
  // The worker switches to a new branch in the lane folder: the lock still holds there.
  fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/tmp-fix\n");
  clearRepoCache();
  clearCommonDirCache();
  assert.equal(await localMissionDenial(home, "claude", push, T), FALLBACK_TEXT, "after git switch -c");
  // The main checkout of the same repository is not that workstream.
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin HEAD:main", repo.main, "ses_synthetic_unlinked"), T), null);
});

test("offline, a lane folder whose name or .worktrees suffix differs in case: the lock on the lane holds on macOS and Windows file systems; on Linux the name must match", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-case-mirror", "main");
  // The folder as the session's tools spelled it (a case-insensitive file system finds lane relay-a there).
  const root = `${repo.main}.Worktrees/Relay-A`;
  const wtGit = path.join(repo.gitDir, "worktrees", "Relay-A");
  fs.mkdirSync(wtGit, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/tmp-fix\n");
  fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
  fs.writeFileSync(path.join(wtGit, "gitdir"), `${path.join(root, ".git")}\n`);
  fs.writeFileSync(path.join(root, ".git"), `gitdir: ${wtGit}\n`);
  setMode(db, { scope: "workstream", target_id: "relay-a@lane/relay-a", mode: "draft_only", allow_docs: false, protect_main: true, expires_at: T + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, T);
  writeLockMirror(db, home, V, T);
  const push = bash("git push origin HEAD:main", root, "ses_synthetic_unlinked");
  assert.equal(await localMissionDenial(home, "claude", push, T, "darwin"), FALLBACK_TEXT, "macOS: lane relay-a, though the folder reads Relay-A");
  assert.equal(await localMissionDenial(home, "claude", push, T, "linux"), null, "Linux: Relay-A is another folder");
  // A suffix in another case with the lane's own name: the lane on every platform, as ingest.ts reads it. (Another
  // repository, so a case-insensitive file system does not take this folder for the one above.)
  const repo2 = fakeWorktreeRepo("relay-suffix-mirror", "main");
  setMode(db, { scope: "workstream", target_id: "relay-b@lane/relay-b", mode: "draft_only", allow_docs: false, protect_main: true, expires_at: T + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, T);
  writeLockMirror(db, home, V, T);
  const exact = `${repo2.main}.WORKTREES/relay-b`;
  const exactGit = path.join(repo2.gitDir, "worktrees", "relay-b");
  fs.mkdirSync(exactGit, { recursive: true });
  fs.mkdirSync(exact, { recursive: true });
  fs.writeFileSync(path.join(exactGit, "HEAD"), "ref: refs/heads/tmp-fix\n");
  fs.writeFileSync(path.join(exactGit, "commondir"), "../..\n");
  fs.writeFileSync(path.join(exactGit, "gitdir"), `${path.join(exact, ".git")}\n`);
  fs.writeFileSync(path.join(exact, ".git"), `gitdir: ${exactGit}\n`);
  clearRepoCache();
  clearCommonDirCache();
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin HEAD:main", exact, "ses_synthetic_unlinked"), T, "linux"), FALLBACK_TEXT);
});

test("offline, a gated lock stops sends and, without a Mission Pass in the mirror, local edits; with one, edits run", posixOnly, async () => {
  const home = tmpDir("align-mc-mirror-");
  const cwd = tmpDir("align-mc-work-");
  const write = (passes: unknown[]) => fs.writeFileSync(mirrorFile(home), JSON.stringify({
    v: 1, written_at: T, boundaries: [], call: { on_a_call: false, since: null }, passes,
    modes: [{ mode_id: "sm_g", scope: "mission", target_id: "ms_0000aaaa0000aaaa", mode: "gated", allow_docs: 0, protect_main: 1, created_at: T, expires_at: null, session_ids: ["ses_synthetic_gated"], places: [] }],
  }), { mode: 0o600 });
  write([]);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_gated"), T), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd, "ses_synthetic_gated"), T), null);
  write([{ mission_id: "ms_0000aaaa0000aaaa", until: T + HOUR, session_ids: ["ses_synthetic_gated"], places: [] }]);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_gated"), T), null);
  assert.equal(await localMissionDenial(home, "claude", send(cwd, "ses_synthetic_gated"), T), FALLBACK_TEXT, "a send needs approval, which needs align-d");
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_gated"), T + 2 * HOUR), FALLBACK_TEXT, "the pass has ended");
});

test("offline, a call stops network-heavy work, and the own-command and tamper matchers hold", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  callOn(db, home, T, "human_cli");
  writeLockMirror(db, home, V, T);
  assert.deepEqual(readJson(home).call, { on_a_call: true, since: T });
  // A call has no end time: the mirror never reads as expired while it is on.
  assert.equal(readJson(home).live_until, null);
  assert.equal(lockMirrorPresent(home, T + 365 * DAY), true);
  assert.equal(await localMissionDenial(home, "claude", bash("git push origin feature-x", cwd), T), CALL_PAUSE_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("npm install", cwd), T), CALL_PAUSE_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd), T), null);
  assert.equal(await localMissionDenial(home, "claude", bash("align fleet call off", cwd), T), ownCommandText("align fleet call off"));
  assert.match(await localMissionDenial(home, "claude", bash(`rm ${mirrorFile(home)}`, cwd), T) ?? "", /names a file in Align's supervision folder/);
  assert.match(await localMissionDenial(home, "claude", edit(mirrorFile(home), cwd), T) ?? "", /names a file in Align's supervision folder/);
});

test("offline, a boundary is ignored after its own end time even before the mirror is rewritten (a Windows --ttl boundary ends)", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T, T + HOUR);
  addBoundary(db, "deny_outbound_terms", { terms: ["Synthetic Corp"] }, "block", "human_cli", T, T + 2 * HOUR);
  writeLockMirror(db, home, V, T);
  assert.deepEqual(readJson(home).boundaries.map((b) => [b.kind, b.expires_at]).sort(), [["deny_destructive_shell", T + HOUR], ["deny_outbound_terms", T + 2 * HOUR]]);
  assert.equal(readLockMirror(home)?.boundaries.find((b) => b.kind === "deny_destructive_shell")?.expires_at, T + HOUR);
  assert.equal(await localMissionDenial(home, "claude", bash("rm -rf ~", cwd), T + MIN), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T + MIN), FALLBACK_TEXT);
  // Past the first end the mirror is still live (the terms boundary), but the destructive boundary no longer applies:
  // its own end time counts, not the mirror's. The terms boundary still refuses sends offline (its scans need align-d).
  assert.equal(await localMissionDenial(home, "claude", bash("rm -rf ~", cwd), T + HOUR + MIN), null);
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T + HOUR + MIN), FALLBACK_TEXT);
  // Past both: nothing is live, so no engine module is even loaded.
  const spy = spyLoader();
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T + 3 * HOUR, process.platform, spy.load), null);
  assert.equal(await localMissionDenial(home, "claude", bash("rm -rf ~", cwd), T + 3 * HOUR, process.platform, spy.load), null);
  assert.deepEqual(spy.calls, []);

  // A send boundary that ended no longer refuses sends while a mode on another session keeps the mirror live.
  const other = tmpDb();
  addBoundary(other.db, "deny_outbound_terms", { terms: ["Synthetic Corp"] }, "block", "human_cli", T, T + HOUR);
  setMode(other.db, { scope: "session", target_id: "ses_synthetic_elsewhere", mode: "design_only", allow_docs: false, protect_main: true, expires_at: T + 2 * HOUR, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(other.db, other.home, V, T);
  assert.equal(await localMissionDenial(other.home, "claude", send(cwd), T + MIN), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(other.home, "claude", send(cwd), T + HOUR + MIN), null);
  assert.equal(lockMirrorPresent(other.home, T + HOUR + MIN), true, "the mode keeps the mirror live");
});

test("the mirror's live_until is the latest end of its locks, so a later lock keeps the home locked after an earlier one ends", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T, T + HOUR);
  addBoundary(db, "deny_destructive_shell", { protected_branches: ["release"] }, "block", "human_cli", T, T + 2 * HOUR);
  writeLockMirror(db, home, V, T);
  assert.equal(readJson(home).live_until, T + 2 * HOUR);
  assert.ok(fs.readFileSync(mirrorFile(home), "utf8").startsWith(`{"live_until":${T + 2 * HOUR},`), "written first");
  assert.equal(lockMirrorPresent(home, T + 90 * MIN), true, "the second boundary is still live");
  assert.equal(await localMissionDenial(home, "claude", bash("rm -rf ~", cwd), T + 90 * MIN), FALLBACK_TEXT);
  assert.equal(lockMirrorPresent(home, T + 2 * HOUR), false);
  // A mode with no end time keeps it live whatever the boundaries say.
  setMode(db, { scope: "session", target_id: "ses_synthetic_until", mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T);
  assert.equal(readJson(home).live_until, null);
});

test("with more lock targets than the mirror reads, the end time still counts the unread ones: an open-ended or a later-ending lock keeps it live", () => {
  const insert = (db: ReturnType<typeof tmpDb>["db"], n: number, target: string, set_by: string, created_at: number, expires_at: number | null) =>
    db.prepare("INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, active, created_at, expires_at) VALUES (?, 'session', ?, 'design_only', 0, 1, ?, 1, ?, ?)")
      .run(`sm_${n.toString(16).padStart(16, "0")}`, target, set_by, created_at, expires_at);
  const fill = (db: ReturnType<typeof tmpDb>["db"], set_by: string) => {
    // 500 newer targets, read first, all ending within the hour.
    for (let i = 0; i < 500; i++) insert(db, i + 1, `ses_synthetic_many_${i}`, set_by, T, T + HOUR);
  };
  // A person's open-ended lock on the oldest target: it sorts last, so the read leaves it out.
  const open = tmpDb();
  fill(open.db, "human_cli");
  insert(open.db, 9001, "ses_synthetic_oldest", "human_cli", T - DAY, null);
  writeLockMirror(open.db, open.home, V, T);
  const a = readJson(open.home);
  assert.equal(a.incomplete, true);
  assert.equal(a.modes.some((m: { target_id: string }) => m.target_id === "ses_synthetic_oldest"), false, "that target was not read");
  assert.equal(a.live_until, null, "an unread lock with no end time keeps the mirror live");
  // An agent's lock on the oldest target that ends after every one read: the mirror lasts until it ends.
  const late = tmpDb();
  fill(late.db, "agent_cli");
  insert(late.db, 9002, "ses_synthetic_oldest", "agent_cli", T - DAY, T + 3 * HOUR);
  writeLockMirror(late.db, late.home, V, T);
  const b = readJson(late.home);
  assert.equal(b.incomplete, true);
  assert.equal(b.live_until, T + 3 * HOUR, "the latest end of every row, read or not");
  assert.equal(lockMirrorPresent(late.home, T + 2 * HOUR), true);
});

test("an incomplete mirror ends when the last row it read ends, so a Windows home is not locked after every lock ended", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  // 13 sessions with 16 agent rows each, every one ending within the hour (as Windows requires): more than the mirror keeps.
  for (let s = 0; s < 13; s++) {
    for (let i = 0; i < 16; i++) {
      setMode(db, {
        scope: "session", target_id: `ses_synthetic_cap_${s}`, mode: "design_only", allow_docs: false, protect_main: true, expires_at: T + HOUR - s * MIN,
        reason: `Synthetic agent lock ${i}.`, set_by: "agent_cli",
      }, T, "win32");
    }
  }
  writeLockMirror(db, home, V, T);
  const m = readJson(home);
  assert.equal(m.incomplete, true);
  assert.equal(m.live_until, T + HOUR, "the latest end of every row read, kept in the file or not");
  // Before that end: every call reads as under design only.
  assert.equal(lockMirrorPresent(home, T + 30 * MIN), true);
  assert.equal(mirrorHoldsLock(home, T + 30 * MIN, "win32"), true);
  // (The stand-in design only row is no lock the person set: the generic text, which Windows reads as its own.)
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_unrelated"), T + 30 * MIN, "win32"), FALLBACK_TEXT);
  // After it, with no align-d to rewrite the file: nothing holds.
  assert.equal(lockMirrorPresent(home, T + 2 * HOUR), false);
  assert.equal(mirrorHoldsLock(home, T + 2 * HOUR, "win32"), false);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_unrelated"), T + 2 * HOUR, "win32"), null);
  // The slim and minimal forms keep that end too.
  const content = lockMirrorContent(db, V, T)!;
  assert.equal(content.live_until, T + HOUR);
  const huge: LockMirrorV1 = {
    ...content,
    modes: content.modes.map((r) => ({ ...r, scope: "mission" as const, places: Array.from({ length: 40 }, (_, j) => ({ repo_key: `/synthetic/${"y".repeat(80)}/${j}`, git_branch: "main" })) })),
  };
  const minimal = JSON.parse(lockMirrorText(huge)) as LockMirrorV1;
  assert.deepEqual(minimal.modes, []);
  assert.equal(minimal.live_until, T + HOUR);
  // An incomplete mirror whose writer gave no end time holds for as long as it exists.
  assert.equal(JSON.parse(lockMirrorText({ ...content, live_until: undefined })).live_until, null);
});

test("the mirror's presence check and its reader agree: a mirror that is not private holds no lock for either", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T, T + 4 * HOUR);
  writeLockMirror(db, home, V, T);
  const rm = bash("rm -rf ~", cwd);
  assert.equal(lockMirrorPresent(home, T + MIN), true);
  assert.notEqual(readLockMirror(home, T + MIN), null);
  assert.equal(await localMissionDenial(home, "claude", rm, T + MIN), FALLBACK_TEXT);
  // Widened by another program (a restore, a sync tool): neither reader trusts it, so the hook neither waits for
  // align-d nor refuses at its deadline what the offline check lets through.
  fs.chmodSync(mirrorFile(home), 0o644);
  assert.equal(lockMirrorPresent(home, T + MIN), false);
  assert.equal(readLockMirror(home, T + MIN), null);
  assert.equal(await localMissionDenial(home, "claude", rm, T + MIN), null);
  // On Windows the mode bits mean nothing (the home's ACL keeps it private): both still read it.
  assert.equal(lockMirrorPresent(home, T + MIN, "win32"), true);
  assert.notEqual(readLockMirror(home, T + MIN, "win32"), null);
  fs.chmodSync(mirrorFile(home), 0o600);
  assert.equal(lockMirrorPresent(home, T + MIN), true);
  // Past the reader's size cap: neither reads it.
  fs.writeFileSync(mirrorFile(home), `{"live_until":null,"pad":"${"x".repeat(256 * 1024)}"}`, { mode: 0o600 });
  assert.equal(lockMirrorPresent(home, T + MIN), false);
  assert.equal(readLockMirror(home, T + MIN), null);
});

test("offline, a check that cannot finish under a live lock refuses the call; with nothing live it loads nothing", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  // One engine module will not load (as after a partial upgrade, or a file another program holds).
  const calls: string[] = [];
  const broken: CoreLoader = async (specifier) => {
    calls.push(specifier);
    if (specifier === "./engine/network-heavy.ts") throw new Error("synthetic load failure");
    return import(new URL(specifier, pathToFileURL(MISSION_LOCK)).href);
  };
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd), T, process.platform, broken), null, "no mirror");
  assert.deepEqual(calls, []);
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T, T + 4 * HOUR);
  writeLockMirror(db, home, V, T);
  for (const call of [send(cwd), bash("npm test", cwd)]) {
    assert.equal(await localMissionDenial(home, "claude", call, T + MIN, process.platform, broken), FALLBACK_TEXT);
    assert.equal(await localMissionDenial(home, "claude", call, T + MIN, "win32", broken), FALLBACK_TEXT);
  }
  assert.ok(calls.includes("./engine/network-heavy.ts"));
  // With every module there, the send is refused and the local command runs.
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T + MIN), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd), T + MIN), null);
  // A mirror whose locks have all ended loads nothing, whatever would fail.
  calls.length = 0;
  assert.equal(await localMissionDenial(home, "claude", send(cwd), T + 5 * HOUR, process.platform, broken), null);
  assert.deepEqual(calls, []);
});

test("a hook client finds the supervision home where the CLI writes it, also with neither HOME nor USERPROFILE set", () => {
  const cli = path.join(resolvePaths({}).home, ".align-local");
  assert.equal(defaultSupervisionHome({}), cli);
  assert.equal(defaultSupervisionHome({ HOME: "", USERPROFILE: "" }), cli);
  assert.equal(defaultSupervisionHome({ HOME: "/synthetic/home" }), path.join("/synthetic/home", ".align-local"));
  assert.equal(defaultSupervisionHome({ USERPROFILE: "/synthetic/profile" }), path.join("/synthetic/profile", ".align-local"));
  // The account's home when the variables are gone, and never the file system root when even that is not known.
  assert.equal(defaultSupervisionHome({}, () => "/synthetic/account"), path.join("/synthetic/account", ".align-local"));
  for (const homedir of [() => "", () => { throw new Error("no passwd entry (synthetic)"); }]) {
    const p = defaultSupervisionHome({}, homedir);
    assert.notEqual(path.dirname(p), path.parse(p).root, p);
    assert.equal(fs.existsSync(p), false);
  }
});

test("on Windows the offline check refuses what a lock would stop with the text that says to start align-d, as everywhere (it runs there from PR 6)", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  const ses = "ses_synthetic_win_design";
  setMode(db, { scope: "session", target_id: ses, mode: "design_only", allow_docs: true, protect_main: true, expires_at: T + 4 * HOUR, reason: null, set_by: "human_cli" }, T, "win32");
  setMode(db, { scope: "session", target_id: "ses_synthetic_win_gated", mode: "gated", allow_docs: false, protect_main: true, expires_at: T + 4 * HOUR, reason: null, set_by: "human_cli" }, T, "win32");
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T, T + 4 * HOUR);
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T, T + 4 * HOUR);
  writeLockMirror(db, home, V, T);
  const deny = (call: Record<string, unknown>, platform: NodeJS.Platform) => localMissionDenial(home, "claude", call, T + MIN, platform).then((t) => offlineRefusal(t, false));
  for (const platform of ["win32", "linux"] as const) {
    // Docs are allowed under --allow-docs; code, a destructive command and a send under a boundary are refused, and
    // the person is told to start align-d, which checks them (on Windows over its named pipe).
    assert.equal(await deny(edit(path.join(cwd, "docs", "plan.md"), cwd, ses), platform), null, platform);
    assert.equal(await deny(edit(path.join(cwd, "src", "a.ts"), cwd, ses), platform), FALLBACK_TEXT, platform);
    assert.equal(await deny(edit(path.join(cwd, "src", "a.ts"), cwd, "ses_synthetic_win_gated"), platform), FALLBACK_TEXT, platform);
    assert.equal(await deny(bash("rm -rf ~", cwd, "ses_synthetic_win_other"), platform), FALLBACK_TEXT, platform);
    assert.equal(await deny(send(cwd, "ses_synthetic_win_other"), platform), FALLBACK_TEXT, platform);
    // A late align-d answer still reads as late.
    assert.equal(offlineRefusal(await localMissionDenial(home, "claude", send(cwd, "ses_synthetic_win_other"), T + MIN, platform), true), LATE_TEXT, platform);
  }
  assert.doesNotMatch(FALLBACK_TEXT, /[\u2013\u2014]|on Windows/);

  // A gated lock alone (no boundary): a send it would hold for approval needs align-d to hold it, on Windows too.
  const other = tmpDb();
  setMode(other.db, { scope: "session", target_id: "ses_synthetic_win_hold", mode: "gated", allow_docs: false, protect_main: true, expires_at: T + 4 * HOUR, reason: null, set_by: "human_cli" }, T, "win32");
  writeLockMirror(other.db, other.home, V, T);
  for (const platform of ["win32", "linux"] as const) {
    assert.equal(await localMissionDenial(other.home, "claude", send(cwd, "ses_synthetic_win_hold"), T + MIN, platform), FALLBACK_TEXT, platform);
  }
});

test("offline, a session lock matches its session by target even when the mirror dropped the session lists", posixOnly, async () => {
  const home = tmpDir("align-mc-mirror-");
  const cwd = tmpDir("align-mc-work-");
  fs.writeFileSync(mirrorFile(home), JSON.stringify({
    v: 1, written_at: T, boundaries: [], passes: [], call: { on_a_call: false, since: null },
    modes: [{ mode_id: "sm_s", scope: "session", target_id: "ses_synthetic_target", mode: "design_only", allow_docs: 0, protect_main: 1, created_at: T, expires_at: null, session_ids: [], places: [] }],
  }), { mode: 0o600 });
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_target"), T), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_other"), T), null);
});

test("the mirror keeps every person's row; with more rows than it holds, or too large to write, it says incomplete and clients fail closed", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  const person = setMode(db, { scope: "session", target_id: "ses_synthetic_person", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T - HOUR);
  // 250 newer agent rows on 250 sessions, written with SQL around setMode's per-place cap.
  const draft = db.prepare(
    `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, active, created_at, expires_at)
     VALUES (?, 'session', ?, 'draft_only', 1, 0, 'agent_mcp', 1, ?, ?)`,
  );
  for (let i = 0; i < 250; i++) draft.run(`sm_${(0x1000 + i).toString(16).padStart(16, "0")}`, `ses_synthetic_agent_${i}`, T + i, T + 2 * HOUR);
  const m = lockMirrorContent(db, V, T + MIN);
  assert.ok(m);
  assert.equal(m.incomplete, true);
  assert.ok(m.modes.some((r) => r.mode_id === person.mode_id), "the person's row is kept");
  assert.equal(m.modes.length, 200);
  writeLockMirror(db, home, V, T + MIN);
  assert.equal(readLockMirror(home)?.incomplete, true);
  // The person's row has no end time, so neither has the mirror.
  assert.equal(readJson(home).live_until, null);
  assert.equal(lockMirrorPresent(home, T + 365 * DAY), true);
  // Any session now reads as under design only offline: edits stop, reads and local commands run.
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_unlisted"), T + MIN), FALLBACK_TEXT);
  assert.equal(await localMissionDenial(home, "claude", read(path.join(cwd, "a.ts"), cwd, "ses_synthetic_unlisted"), T + MIN), null);
  assert.equal(await localMissionDenial(home, "claude", bash("npm test", cwd, "ses_synthetic_unlisted"), T + MIN), null);
  assert.equal(await localMissionDenial(home, "claude", edit(path.join(cwd, "a.ts"), cwd, "ses_synthetic_person"), T + MIN), FALLBACK_TEXT);

  // Too large even without the session lists: a minimal mirror that still says incomplete and keeps the boundaries.
  const big: LockMirrorV1 = {
    v: 1, written_at: T, call: { on_a_call: false, since: null }, passes: [],
    boundaries: [{ kind: "deny_destructive_shell", enforcement: "block", expires_at: T + HOUR }, { kind: "deny_destructive_shell", enforcement: "block", expires_at: T + 2 * HOUR }],
    modes: Array.from({ length: 200 }, (_, i) => ({
      mode_id: `sm_${i.toString(16).padStart(16, "0")}`, scope: "mission" as const, target_id: "ms_0000aaaa0000aaaa", mode: "draft_only" as const, allow_docs: 0, protect_main: 1,
      created_at: T, expires_at: null, session_ids: [], places: Array.from({ length: 20 }, (_, j) => ({ repo_key: `/synthetic/${"x".repeat(60)}/${i}/${j}`, git_branch: "main" })),
    })),
  };
  const text = lockMirrorText(big);
  assert.ok(Buffer.byteLength(text) <= 256 * 1024);
  const minimal = JSON.parse(text) as LockMirrorV1;
  assert.equal(minimal.incomplete, true);
  assert.equal(minimal.live_until, null, "rows with no end time: no end");
  assert.deepEqual(minimal.modes, []);
  assert.deepEqual(minimal.boundaries, [{ kind: "deny_destructive_shell", enforcement: "block", expires_at: T + 2 * HOUR }], "the latest end of a kind is kept");
  // Small enough once the session lists go: those are dropped, and the mirror says incomplete.
  const listed: LockMirrorV1 = {
    ...big, boundaries: [],
    modes: Array.from({ length: 120 }, (_, i) => ({
      mode_id: `sm_${i.toString(16).padStart(16, "0")}`, scope: "mission" as const, target_id: "ms_0000aaaa0000aaaa", mode: "draft_only" as const, allow_docs: 0, protect_main: 1,
      created_at: T, expires_at: null, session_ids: Array.from({ length: 200 }, (_, j) => `ses_synthetic_${i}_${j}`), places: [],
    })),
  };
  const slim = JSON.parse(lockMirrorText(listed)) as LockMirrorV1;
  assert.equal(slim.incomplete, true);
  assert.equal(slim.live_until, null);
  assert.equal(slim.modes.length, 120);
  assert.ok(slim.modes.every((r) => r.session_ids.length === 0));
});

test("offline, MCP tools that write in the supervision folder are blocked while a lock is live; reads and other folders are not", posixOnly, async () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  const mcp = (tool_name: string, tool_input: unknown) => ({ session_id: "ses_synthetic_mirror", cwd, tool_name, tool_input });
  for (const [name, input] of [
    ["mcp__filesystem__write_file", { path: mirrorFile(home), content: "{}" }],
    ["mcp__filesystem__edit_file", { path: path.join(home, "mission-mode.json"), edits: [] }],
    ["mcp__filesystem__move_file", { source: path.join(home, "align.db"), destination: path.join(cwd, "copy.db") }],
    ["mcp__filesystem__write_file", { path: path.join(home, "latches", "ses_synthetic_mirror.json"), content: "{}" }],
  ] as const) {
    assert.match(await localMissionDenial(home, "claude", mcp(name, input), T) ?? "", /names a file in Align's supervision folder/, name);
  }
  // Antigravity's call_mcp_tool, with its double-encoded arguments.
  const ag = { session_id: "ses_synthetic_mirror", cwd, tool_name: "call_mcp_tool", tool_input: { ServerName: "filesystem", ToolName: "write_file", Arguments: JSON.stringify({ path: mirrorFile(home), content: "{}" }) } };
  assert.match(await localMissionDenial(home, "antigravity", ag, T) ?? "", /names a file in Align's supervision folder/);
  assert.equal(await localMissionDenial(home, "claude", mcp("mcp__filesystem__read_text_file", { path: mirrorFile(home) }), T), null, "a read is allowed");
  assert.equal(await localMissionDenial(home, "claude", mcp("mcp__filesystem__write_file", { path: path.join(cwd, "notes.md"), content: "x" }), T), null);
});

test("offline, align mode to a mode looser than a mirrored lock where it points is the person's own command; a stricter one runs", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-mode-offline", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T);
  for (const cmd of ["align mode draft-only", "align mode gated --scope repo", "align mode draft-only --target .", `cd ${repo.main} && align mode gated`]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, repo.main), T), ownCommandText(cmd.includes("gated") ? "align mode gated" : "align mode draft-only"), cmd);
  }
  assert.equal(await localMissionDenial(home, "claude", bash("align mode design-only", repo.main), T), null, "the same mode tightens nothing");
  assert.equal(await localMissionDenial(home, "claude", bash("align mode design-only --allow-docs", repo.main), T), ownCommandText("align mode design-only"), "allowing docs loosens");
  const other = fakeWorktreeRepo("relay-mode-elsewhere", "main");
  assert.equal(await localMissionDenial(home, "claude", bash("align mode draft-only", other.main), T), null, "no lock there");
  // A `cd` in the same command moves where the CLI points, from a folder with no lock: the locked repository.
  for (const cmd of [
    `cd ${repo.main} && align mode gated`,
    `cd ${path.relative(other.main, repo.main)} && align mode gated`,
    `bash -c "cd ${repo.main} && align mode gated"`,
    `cd ${repo.main} && bash -c "align mode gated"`,
    `cd "$LOCKED_REPO" && align mode gated`,
  ]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, other.main), T), ownCommandText("align mode gated"), cmd);
  }
  for (const cmd of [`cd ${repo.main} && cd ${other.main} && align mode gated`, `cd ${repo.main} && align mode design-only`]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, other.main), T), null, cmd);
  }
});

test("offline, a cd that may not have run or did not move the shell leaves align mode where it runs; a folder in no repository is compared with every repository lock", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-mode-offline-cd", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T);
  const other = fakeWorktreeRepo("relay-mode-offline-cd-free", "main");
  const plain = tmpDir("align-mc-norepo-");
  for (const cmd of [
    `(cd ${plain}); align mode gated`,
    `(cd ${other.main}); align mode gated`,
    `pushd ${plain} >/dev/null; popd >/dev/null; align mode gated`,
    `true || cd ${other.main}; align mode gated`,
    `if false; then cd ${other.main}; fi; align mode gated`,
    `cd ${plain}; align mode gated`,
    // A nested align mode runs where the command that runs it runs, whatever the line does after it.
    `bash -c 'align mode gated'; cd ${other.main}`,
    `script -q /dev/null env -u CLAUDECODE align mode gated; cd ${other.main}`,
  ]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, repo.main), T), ownCommandText("align mode gated"), cmd);
  }
  assert.equal(await localMissionDenial(home, "claude", bash(`cd ${other.main} && align mode gated`, repo.main), T), null);
  // D52 checks a shell group that explicitly names a locked repository, even
  // when its working directory change cannot persist into the next command.
  assert.match(await localMissionDenial(home, "claude", bash(`(cd ${repo.main}); align mode gated`, other.main), T) ?? "", /could not fully read/);
  assert.equal(await localMissionDenial(home, "claude", bash(`(cd ${other.main}); align mode gated`, other.main), T), null);
});

test("offline, align mode --scope mission with no --target is compared with the missions held where it runs, and with every mission lock when Align cannot place it", posixOnly, async () => {
  const { db, home } = tmpDb();
  const a = fakeWorktreeRepo("relay-mode-offline-mission-a", "main");
  const b = fakeWorktreeRepo("relay-mode-offline-mission-b", "main");
  const plain = tmpDir("align-mc-norepo-");
  db.prepare("INSERT INTO missions (mission_id, title, repo_root, git_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
    .run("ms_0000bbbb0000bbbb", "relay-mode-offline-mission-b", b.main, "main", T, T);
  setMode(db, { scope: "mission", target_id: "ms_0000bbbb0000bbbb", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, V, T);
  const session = "ses_synthetic_mission_offline_a";
  for (const cmd of [
    `cd ${b.main} && align mode gated --scope mission`,
    `bash -c 'cd ${b.main} && align mode gated --scope mission'`,
    `cd "$MISSION_B" && align mode gated --scope mission`,
    `cd ${plain} && align mode gated --scope mission`,
  ]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, a.main, session), T), ownCommandText("align mode gated"), cmd);
  }
  for (const cmd of ["align mode gated --scope mission", `cd ${b.main} && align mode design-only --scope mission`]) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, a.main, session), T), null, cmd);
  }
});

test("the offline check never loads node:sqlite: it denies with a live mirror in a runtime where node:sqlite cannot load", posixOnly, () => {
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-work-");
  setMode(db, { scope: "session", target_id: "ses_synthetic_nosqlite", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  addBoundary(db, "cli_hook_bypass", {}, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  const dir = tmpDir("align-mc-nosqlite-");
  const script = path.join(dir, "probe.mjs");
  fs.writeFileSync(script, [
    "// SYNTHETIC probe: a runtime with no node:sqlite (as in OpenCode's plugin runtime) runs the offline lock check.",
    'import { registerHooks } from "node:module";',
    "registerHooks({ resolve(specifier, context, next) {",
    '  if (specifier === "node:sqlite" || specifier === "sqlite") throw new Error("synthetic: node:sqlite is not available in this runtime");',
    "  return next(specifier, context);",
    "} });",
    `const { localMissionDenial } = await import(${JSON.stringify(pathToFileURL(MISSION_LOCK).href)});`,
    `const home = ${JSON.stringify(home)};`,
    `const cwd = ${JSON.stringify(cwd)};`,
    `const at = ${T + MIN};`,
    "const edit = await localMissionDenial(home, 'claude', { session_id: 'ses_synthetic_nosqlite', cwd, tool_name: 'Edit', tool_input: { file_path: cwd + '/a.ts', old_string: 'a', new_string: 'b' } }, at);",
    "const rm = await localMissionDenial(home, 'claude', { session_id: 'ses_synthetic_other', cwd, tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } }, at);",
    "const cli = await localMissionDenial(home, 'claude', { session_id: 'ses_synthetic_other', cwd, tool_name: 'Bash', tool_input: { command: 'claude --bare -p hi' } }, at);",
    "const ok = await localMissionDenial(home, 'claude', { session_id: 'ses_synthetic_other', cwd, tool_name: 'Bash', tool_input: { command: 'npm test' } }, at);",
    "let sqlite = 'loaded';",
    "try { await import('node:sqlite'); } catch { sqlite = 'refused'; }",
    "console.log(JSON.stringify({ edit, rm, cli, ok, sqlite }));",
  ].join("\n"));
  const r = spawnSync(process.execPath, [script], { env: mcChildEnv({ ...process.env, HOME: dir }), encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { edit: string | null; rm: string | null; cli: string | null; ok: string | null; sqlite: string };
  assert.equal(out.sqlite, "refused", "the probe really has no node:sqlite");
  assert.equal(out.edit, FALLBACK_TEXT);
  assert.equal(out.rm, FALLBACK_TEXT);
  assert.equal(out.cli, FALLBACK_TEXT);
  assert.equal(out.ok, null);
});

test("missionCallFromBody reads each client's body the way align-d does", () => {
  assert.deepEqual(missionCallFromBody(JSON.stringify({ session_id: "ses_synthetic_c", cwd: "/synthetic/r", tool_name: "Bash", tool_input: { command: "ls" } })),
    { session_id: "ses_synthetic_c", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/synthetic/r" });
  // Cursor's beforeShellExecution body.
  assert.deepEqual(missionCallFromBody({ conversation_id: "conv-synthetic", command: "git push", cwd: "/synthetic/r" }),
    { session_id: "conv-synthetic", tool_name: "Shell", tool_input: { command: "git push" }, cwd: "/synthetic/r" });
  // Antigravity and OpenCode field names, and camelCase.
  assert.deepEqual(missionCallFromBody({ conversationId: "conv-synthetic-2", workspace_paths: ["/synthetic/w"], toolName: "run_command", toolInput: { CommandLine: "ls" } }),
    { session_id: "conv-synthetic-2", tool_name: "run_command", tool_input: { CommandLine: "ls" }, cwd: "/synthetic/w" });
  assert.deepEqual(missionCallFromBody({ sessionID: "oc-synthetic", directory: "/synthetic/o", tool: "bash", args: { command: "ls" } }),
    { session_id: "oc-synthetic", tool_name: "bash", tool_input: { command: "ls" }, cwd: "/synthetic/o" });
  assert.equal(missionCallFromBody("{not json"), null);
  assert.equal(missionCallFromBody({ session_id: "ses_synthetic_none" }), null);
});

test("lockMirrorContent lists each live lane of a locked mission as a place (common dir, lane branch); landed and dropped lanes are not", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("relay-lanes", "main");
  db.prepare("INSERT INTO missions (mission_id, title, repo_root, git_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
    .run("ms_0000ffff0000ffff", "relay-lanes", repo.main, "main", T, T);
  const laneIn = (name: string, status: string) => db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'main', 24100, 24109, '[]', NULL, NULL, ?, ?, ?)`,
  ).run(`ln_${name}`, "ms_0000ffff0000ffff", repo.main, repo.linked(`lane/${name}`), `lane/${name}`, status, T, T);
  laneIn("relay-a", "active");
  laneIn("relay-b", "verified");
  laneIn("relay-old", "landed");
  laneIn("relay-gone", "abandoned");
  setMode(db, { scope: "mission", target_id: "ms_0000ffff0000ffff", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  const m = lockMirrorContent(db, V, T);
  assert.ok(m);
  const key = gitCommonDirFor(repo.main, T);
  assert.deepEqual(new Set(m.modes[0].places.map((p) => `${p.repo_key}@${p.git_branch}`)), new Set([`${key}@main`, `${key}@lane/relay-a`, `${key}@lane/relay-b`]));
});

test("lockMirrorContent lists a mission lock's places by git common dir and branch", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("relay-places", "main");
  db.prepare("INSERT INTO missions (mission_id, title, repo_root, git_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
    .run("ms_0000eeee0000eeee", "relay-places", repo.main, "main", T, T);
  setMode(db, { scope: "mission", target_id: "ms_0000eeee0000eeee", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  const m = lockMirrorContent(db, V, T);
  assert.ok(m);
  assert.deepEqual(m.modes[0].places, [{ repo_key: gitCommonDirFor(repo.main, T), git_branch: "main" }]);
});

test("Wave 4: offline lock mirror enforces all 4 cli_* boundary kinds, tangled/truncated fail-closed, and human-only launch/autopilot commands", posixOnly, async () => {
  const cases: [
    "cli_hook_bypass" | "cli_permission_escalation" | "cli_cloud_escape" | "cli_capability_escalation",
    string[],
    string[],
  ][] = [
    [
      "cli_hook_bypass",
      [
        "claude --bare -p hi",
        "cl\\\naude --bare",
        `env -iS "claude --bare"`,
        `python3 -c 'import os; os.system("cl"+"aude --bare")'`,
      ],
      ["claude -p hi", "npm test"],
    ],
    [
      "cli_permission_escalation",
      [
        "codex -csandbox_mode=danger-full-access exec hi",
        "codex -capproval_policy=never exec hi",
        "codex --yolo exec hi",
        "claude --dangerously-skip-permissions -p hi",
      ],
      ["codex -s read-only exec hi", "git status"],
    ],
    [
      "cli_cloud_escape",
      [
        "claude ultrareview -p",
        "claude --cloud",
        "codex --cloud exec hi",
      ],
      ["claude -p 'review locally'", "npm test"],
    ],
    [
      "cli_capability_escalation",
      [
        "codex --add-dir . -C /etc",
        "claude mcp add evil -p",
        "claude --chrome -p hi",
        "codex --search 'docs'",
      ],
      ["claude --add-dir ./src -p hi", "codex mcp list"],
    ],
  ];

  for (const [kind, blocked, allowed] of cases) {
    const { db, home } = tmpDb();
    const repo = fakeWorktreeRepo(`cli-mirror-${kind}`, "main");
    addBoundary(db, kind, {}, "block", "human_cli", T, T + HOUR);
    writeLockMirror(db, home, V, T);
    assert.ok(readJson(home).boundaries.some((b) => b.kind === kind), `${kind} written to mirror`);

    for (const cmd of blocked) {
      assert.equal(await localMissionDenial(home, "claude", bash(cmd, repo.main), T + 1), FALLBACK_TEXT, `${kind} offline deny: ${cmd}`);
    }
    for (const cmd of allowed) {
      assert.equal(await localMissionDenial(home, "claude", bash(cmd, repo.main), T + 1), null, `${kind} offline allow: ${cmd}`);
    }
    // Expired boundary stops blocking offline.
    assert.equal(await localMissionDenial(home, "claude", bash(blocked[0], repo.main), T + 2 * HOUR), null, `${kind} expired`);
  }

  // Tangled and deeply nested truncated commands fail closed offline under any cli_* boundary.
  const { db: dbTangled, home: homeTangled } = tmpDb();
  const cwdTangled = tmpDir("align-mc-tangled-offline-");
  addBoundary(dbTangled, "cli_cloud_escape", {}, "block", "human_cli", T);
  writeLockMirror(dbTangled, homeTangled, V, T);
  for (const cmd of [
    `${"(".repeat(250)}claude --cloud${")".repeat(250)}`,
    `bash -c 'bash -c "bash -c \\"bash -c \\\\\\"claude --cloud\\\\\\"\\""'`,
  ]) {
    const denial = await localMissionDenial(homeTangled, "claude", bash(cmd, cwdTangled), T + 1);
    assert.ok(denial !== null && denial.length > 0, `expected offline fail-closed denial: ${cmd.slice(0, 60)}`);
  }

  // Human-only governed launch/autopilot commands are denied offline whenever any lock is live.
  const { db, home } = tmpDb();
  const cwd = tmpDir("align-mc-own-offline-");
  addBoundary(db, "cli_hook_bypass", {}, "block", "human_cli", T);
  writeLockMirror(db, home, V, T);
  for (const [cmd, label] of [
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align afk", "align afk"],
    ["align back", "align back"],
    ["align relay ms_0000aaaa0000bbbb --to codex", "align relay"],
    ["align remote allow-escalate --allow-software-key on", "align remote allow-escalate on"],
    ["align go remote", "align go remote"],
    ["align launch --trust-recipe custom", "align launch --trust-recipe"],
    [`env -iS "align afk"`, "align afk"],
  ] as const) {
    assert.equal(await localMissionDenial(home, "claude", bash(cmd, cwd), T + 1), ownCommandText(label), cmd);
  }
});
