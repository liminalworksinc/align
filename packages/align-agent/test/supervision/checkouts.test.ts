// Which checkout a check or an edit belongs to: `cd ../other && npm test` ran in the other one, and so did an edit by
// absolute path; a link to a checkout is that checkout; a package's own tests are no run of the whole suite; and a
// checkout that is gone keeps nobody waiting. The folders are made for the test; sessions, commands and outputs are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fakeRepo, MIN, put, T0, tmpDb, tmpDir } from "./helpers.ts";
import { statusFields, verificationFor, type Where } from "../../src/supervision/engine/status.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { plain } from "../../src/supervision/brief-cli.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import type { ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import { missionIdFor, seedMission } from "./mc-support/fixtures.ts";

const real = (p: string): string => fs.realpathSync.native(p);
const PASS = "Tests: 212 passed";
const FAIL = "Tests: 3 failed, 209 passed";

/** One session that sits in `cwd`, its events a minute apart. */
function session(db: Db, cwd: string, session_id = "s", from = T0) {
  let at = from;
  const event = (e: Partial<ExecEventInput>) => put(db, { at: (at += MIN), session_id, repo_root: null, git_branch: null, cwd, ...e });
  const s = {
    now: () => at + MIN,
    edit: (file: string, more: Partial<ExecEventInput> = {}) => (event({ kind: "file_edit", target: file, ...more }), s),
    run: (cmd: string, exit = 0, more: Partial<ExecEventInput> = {}) => (event({ kind: "shell", target: cmd, status: exit ? "error" : "ok", exit_code: exit, output: exit ? FAIL : PASS, ...more }), s),
    /** The state, the check that decides it and the checkout it is about. */
    read: (where: Where = { sql: "session_id = ?", args: [session_id] }, hours = 24, now = at + MIN) => {
      const v = verificationFor(db, where, { label: `${hours}h`, from: now - hours * 60 * MIN, to: now + 1 }, now);
      return [v.state, v.last_check?.command ?? null, v.checkouts?.branch ?? null];
    },
    line: (now = at + MIN) => plain(statusFields(db, { sql: "session_id = ?", args: [session_id] }, { label: "24h", from: now - 1440 * MIN, to: now + 1 }, now, 1, 1).narrative),
  };
  return s;
}

/** Two checkouts next to each other: the session's own on main, and pay-fix. */
function pair() {
  const own = real(fakeRepo("pay", "main"));
  const other = path.join(path.dirname(own), "pay-fix");
  fs.mkdirSync(path.join(other, ".git"), { recursive: true });
  fs.writeFileSync(path.join(other, ".git", "HEAD"), "ref: refs/heads/pay-fix\n");
  return { own, other, db: tmpDb().db };
}

test("a check run in another checkout with cd is shown there, whichever way the folder is written", () => {
  for (const cd of [(o: string) => `cd ${o}`, () => "cd ../pay-fix", (o: string) => `pushd ${o}`]) {
    const failed = pair();
    const f = session(failed.db, failed.own).edit(path.join(failed.other, "src/a.ts")).run(`${cd(failed.other)} && npm test`, 1);
    assert.deepEqual(f.read(), ["failing", "npm test", "pay-fix"], "a failing test is never left out");
    assert.match(f.line(), /^Failing: .*; npm test failed \(exit 1\) 1m ago in pay-fix; latest check output/);
    // The same session's work in its own checkout is judged by itself.
    f.edit(path.join(failed.own, "src/b.ts")).run("npm test");
    assert.deepEqual(f.read(), ["failing", "npm test", "pay-fix"], "a pass in the session's own checkout says nothing about the other");

    const passed = pair();
    const p = session(passed.db, passed.own).edit(path.join(passed.other, "src/a.ts")).run(`${cd(passed.other)} && npm test`);
    assert.deepEqual(p.read(), ["check_passed", "npm test", "pay-fix"], "the edit by absolute path was made there too");
    assert.match(p.line(), /^Check passed: .*; npm test passed 1m ago, after the last edit in pay-fix/);
  }
});

test("work in the session's own checkout is not checked by a run elsewhere, and the line says where that run was", () => {
  const { db, own, other } = pair();
  const s = session(db, own).edit(path.join(own, "src/a.ts")).run(`cd ${other} && npm test`);
  assert.deepEqual(s.read(), ["unverified", null, "main"]);
  assert.match(s.line(), /^Unverified: 1 not checked, 1 with no edits, .*; no test, build or type check after the edits in main; npm test passed 1m ago in pay-fix\.?/);
  s.run(`npm test && cd ${other} && npm test`);
  assert.deepEqual(s.read().slice(0, 2), ["check_passed", "npm test"], "one line can check both");
});

test("a link to a checkout, or its real path, is the same checkout, for the state and for the stop gate", () => {
  const { db, own } = pair();
  const link = path.join(tmpDir("align-link-"), "pay-link");
  fs.symlinkSync(own, link);
  for (const [i, [cwd, cd]] of [[own, link], [link, own]].entries()) {
    const id = `linked-${i}`;
    const s = session(db, cwd, id, T0 + i * 60 * MIN).edit(path.join(cwd, "src/a.ts")).run(`cd ${cd} && npm test`, 1);
    assert.deepEqual(s.read(), ["failing", "npm test", null], `${cwd} then cd ${cd}`);
    s.edit(path.join(cd, "src/a.ts")).run(`cd ${cd} && npm test`);
    assert.deepEqual(s.read(), ["check_passed", "npm test", null]);
    const { workstream_id } = db.prepare("SELECT workstream_id FROM sessions WHERE session_id = ?").get(id) as { workstream_id: string };
    assert.equal(evaluateGate(db, { session_id: id, workstream_id, mission_id: null, verify_cmd: "npm test", harness: "synthetic-test" }, s.now()).kind, "pass");
  }
});

test("a package's own tests, run from its folder, do not answer for the whole suite", () => {
  const { db, own } = pair();
  const web = path.join(own, "packages", "web");
  fs.mkdirSync(web, { recursive: true });
  // The agent moved into the folder in an earlier call, or the app was told the folder of this one.
  for (const [i, where] of [{ cwd: web }, { folder: web }].entries()) {
    const s = session(db, own, `p${i}`, T0 + i * 60 * MIN).edit(path.join(own, "src/a.ts")).run("npm test", 1).run("npm test", 0, where);
    assert.deepEqual(s.read(), ["failing", "npm test", null]);
    assert.match(s.line(), /; npm test failed \(exit 1\) 2m ago; npm test in packages\/web passed 1m ago/);
    assert.deepEqual(s.run("npm test").read(), ["check_passed", "npm test", null], "the whole suite does");
    // Once over, the line's own cd is where the shell is.
    assert.equal(s.run("npm test", 1, { cwd: own }).run("cd packages/web && npm test", 0, { cwd: web }).read()[0], "failing");
  }
});

test("a submodule belongs to the checkout that holds it; a repository or worktree inside another does not", () => {
  const { db, own } = pair();
  const lib = path.join(own, "vendor", "lib"), tree = path.join(own, ".worktrees", "tax");
  for (const [dir, git, branch] of [[lib, "modules/lib", "main"], [tree, "worktrees/tax", "tax"]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(own, ".git", git), { recursive: true });
    fs.writeFileSync(path.join(own, ".git", git, "HEAD"), `ref: refs/heads/${branch}\n`);
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(own, ".git", git)}\n`);
  }
  const s = session(db, own).edit(path.join(lib, "a.ts")).run("npm test");
  assert.deepEqual(s.read(), ["check_passed", "npm test", null]);
  assert.deepEqual(s.edit(path.join(tree, "a.ts")).run("npm test").read(), ["unverified", null, "tax"]);
  assert.equal(s.run("cd .worktrees/tax && npm test").read()[0], "check_passed");
});

test("a run in a folder outside every repository is shown, and decides nothing about the checkout", () => {
  const { db, own } = pair();
  const scratch = real(tmpDir("scratch-"));
  const s = session(db, own).edit(path.join(own, "src/a.ts")).run(`cd ${scratch} && npm test`, 1);
  assert.deepEqual(s.read(), ["unverified", null, null]);
  assert.match(s.line(), /; no test, build or type check after the edits; npm test in scratch-\S+ failed \(exit 1\) 1m ago/);
  s.run("npm test");
  assert.deepEqual(s.read(), ["check_passed", "npm test", null]);
  assert.match(s.line(), /; npm test in scratch-\S+ failed \(exit 1\) 2m ago/, "the project's own tests are no answer for it");
  s.edit(path.join(own, "src/a.ts")).run(`cd ${scratch} && npm test`);
  assert.deepEqual(s.read(), ["unverified", "npm test", null], "nor does its pass check the project");
  assert.match(s.line(), /; npm test in scratch-\S+ passed 1m ago/);
  fs.rmSync(scratch, { recursive: true });
  assert.doesNotMatch(s.line(s.now() + MIN), /scratch/);
  // Outside git there is no checkout to tell it from: the session's folder and that one are one piece of work.
  const loose = real(tmpDir("loose-")), other = real(tmpDir("scratch-"));
  assert.equal(session(db, loose, "loose").edit(path.join(loose, "a.ts")).run(`cd ${other} && npm test`, 1).run("npm test").read()[0], "failing");
});

test("a folder Align cannot follow counts for the session's own checkout", () => {
  const { db, own } = pair();
  assert.equal(session(db, own, "u").edit(path.join(own, "src/a.ts")).run('cd "$OUT" && npm test', 1).read()[0], "failing");
  assert.equal(session(db, own, "v").edit(path.join(own, "src/a.ts")).run('cd "$OUT" && npm test').read()[0], "check_passed");
});

test("a project's line counts what sessions elsewhere did in its checkout", () => {
  const { db, own, other } = pair();
  session(db, other, "sits").edit(path.join(other, "src/a.ts")).run("npm test");
  const s = session(db, own, "reaches", T0 + 5 * MIN).run(`cd ${other} && npm test`, 1);
  const { workstream_id } = db.prepare("SELECT workstream_id FROM sessions WHERE session_id = 'sits'").get() as { workstream_id: string };
  const branch: Where = { sql: "workstream_id = ?", args: [workstream_id], workstreams: [workstream_id] };
  assert.deepEqual(s.read(branch), ["failing", "npm test", null]);
  assert.deepEqual(s.read({ sql: "1 = 1", args: [] }), ["failing", "npm test", null]);
});

test("a checkout that was removed, and a lane that landed or was dropped, keep nothing failing", () => {
  const { db, own, other } = pair();
  const all: Where = { sql: "1 = 1", args: [] };
  session(db, other, "lane").edit(path.join(other, "src/a.ts")).run("npm test", 1);
  const s = session(db, own, "main", T0 + 5 * MIN).edit(path.join(own, "src/a.ts")).run("npm test");
  assert.equal(s.read(all)[0], "failing");
  const lane = db.prepare("INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, status, created_at, updated_at) VALUES (?, 'ms', ?, ?, 'pay-fix', 'main', 4300, 4309, ?, ?, ?)");
  for (const status of ["landed", "abandoned"]) {
    lane.run(`ln_pay-fix.${status}`, own, other, status, T0, T0 + 4 * MIN);
    assert.deepEqual(s.read(all), ["check_passed", "npm test", null], status);
    db.exec("DELETE FROM lanes");
  }
  lane.run("ln_pay-fix.old", own, other, "landed", T0 - 60 * MIN, T0 - 50 * MIN);
  assert.equal(s.read(all)[0], "failing", "a lane before this work ended says nothing about it");
  fs.rmSync(other, { recursive: true });
  const later = s.now() + MIN;
  assert.deepEqual(s.read(all, 24, later), ["check_passed", "npm test", null]);
  const only = plain(statusFields(db, { sql: "session_id = 'lane'", args: [] }, { label: "24h", from: T0, to: later + 1 }, later, 1, 1).narrative);
  assert.match(only, /^Idle: .*; the checkout it worked in landed or was removed; last check there: npm test failed \(exit 1\)/);
});

test("the state is the same whatever window is asked for", () => {
  const { db, own } = pair();
  const s = session(db, own).edit(path.join(own, "src/a.ts")).run("npm test", 1);
  const now = T0 + 130 * MIN;
  session(db, own, "s", T0 + 120 * MIN).run("npm run build");
  for (const hours of [1, 24, 168]) assert.deepEqual(s.read(undefined, hours, now), ["failing", "npm test", null], `${hours} h`);
});

test("the command a person chose decides alone; what else failed is shown beside it", () => {
  const { db, own, other } = pair();
  const s = session(db, own).edit(path.join(own, "src/a.ts"));
  const id = missionIdFor("checkouts:chosen");
  seedMission(db, { mission_id: id, title: "relay-refactor", repo_root: own, verify_cmd: "npm test", verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "cf_synthetic", updated_at: T0 });
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = 's'").run(id);
  s.run("npm test").run("npm run lint", 1);
  assert.deepEqual(s.read(), ["check_passed", "npm test", null]);
  assert.match(s.line(), /^Check passed: .*; npm test passed 2m ago, after the last edit; npm run lint failed \(exit 1\) 1m ago; /);
  assert.doesNotMatch(s.line(), /not count/);
  s.edit(path.join(own, "src/a.ts")).run("npm run lint", 1);
  assert.match(s.line(), /^Unverified: .*; npm test, this mission's check command, has not passed since the last edit 2m ago; npm run lint failed \(exit 1\) 1m ago/);
  s.run("npm test", 1);
  assert.deepEqual(s.read(), ["failing", "npm test", null]);
  assert.equal(s.run("npm test").run(`cd ${other} && npm test`, 1).read()[2], "pay-fix", "in another checkout it decides for that one");
});
