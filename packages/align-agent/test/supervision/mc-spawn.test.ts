// The dispatch spawn rung (PR 4 task 7, D38, B9): align_delegate with no live session starts a Claude Code or Codex
// worker only with the person's opt-in (align mission enable --allow-spawn, whose proof verifies), only with active push
// on, only in a lane worktree (a free lane of the mission, else a new dl-<8 hex> lane), under a workstream draft_only
// lock, within the caps; anything else is deferred with a reason. Also the real spawn seam (platform/spawn.ts) with
// injected platforms and a fake child, and the exit handler (spawn_failed, "worker could not edit files").
// The one end-to-end case starts a fake `claude`: a node script written by this file and put first on PATH through
// mcChildEnv. It writes worker.txt in its working folder and records its stdin, argv and environment in the temp
// folder; it never reaches a network or a real harness. Real git runs in a temp repository with no user or system
// configuration. Every repo, mission, session, task, folder and command in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import {
  clearDispatchMemory, delegate, dispatchTick, editDenied, reapSpawned, spawnArgs, spawnCapReason, spawnEnv, spawnExited, SPAWN_LOCK_MS, SPAWN_NEEDS_PUSH_TEXT, SPAWN_ORPHAN_MS,
  SPAWN_REAP_EVERY_MS, WORKER_NO_EDIT_TEXT,
  type SpawnDeps, type SpawnLaunchOptions,
} from "../../src/supervision/engine/dispatch.ts";
import { PEER_HEADER } from "../../src/supervision/engine/mailbox.ts";
import { SPAWN_MAX_LIVE_PER_MISSION, SPAWN_MAX_PER_DAY } from "../../src/supervision/engine/mc-thresholds.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { claimLaneOwner, nodeGit, type LaneDeps } from "../../src/supervision/engine/lanes.ts";
import type { WakeDeps } from "../../src/supervision/engine/wake.ts";
import { clearMissionModeCache, missionModeFile, readMissionMode } from "../../src/supervision/mission-mode.ts";
import { launchDetached, realSpawnDeps, resolveHarness, resolveSystemdRun, runsInUserUnit, WIN32_SCRIPT_REFUSAL, workerArgv, type SpawnFs, type UnitProbe } from "../../src/supervision/platform/spawn.ts";
import { clearCommonDirCache, clearRepoCache, workstreamId } from "../../src/supervision/workstream.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { homeProofVerifier, setMode } from "../../src/supervision/engine/modes.ts";
import { lockMirrorPath } from "../../src/supervision/engine/lock-mirror.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { assertNoShimRun, clearShimRuns, mcChildEnv } from "./mc-support/no-network.ts";
import { fakeVerifier, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { enableMissionAsPerson } from "./mc-support/mission-on.ts";
import { tmpDir } from "./helpers.ts";

// Real git in this file reads no user or system configuration (nodeGit reads process.env at each call).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const posixOnly = { skip: process.platform === "win32" ? "the end-to-end case runs a POSIX node script as `claude`" : false };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
  clearMissionModeCache();
});

const rows = (db: Db, sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as any[];
const one = (db: Db, sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as any;

/** WakeDeps that records and starts nothing: the spawn rung needs active push on, never a wake call. */
function mockWake(): { deps: WakeDeps; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      env: {},
      run: async (cmd) => (calls.push(cmd), { code: 1, stdout: "", stderr: "" }),
      start: async (cmd) => (calls.push(cmd), { ok: false, note: "synthetic" }),
      post: async () => ({ status: 500 }),
    },
  };
}

/** A temp repository with one commit on main (real git, no configuration read). */
async function gitRepo(parent: string): Promise<string> {
  const repo = path.join(parent, "relay-refactor");
  fs.mkdirSync(repo);
  const git = async (args: string[]) => {
    const r = await nodeGit.run(args, repo);
    assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.name", "Synthetic Tester"]);
  await git(["config", "user.email", "tester@example.test"]);
  await git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "README.md"), "synthetic repository\n");
  await git(["add", "README.md"]);
  await git(["commit", "-q", "-m", "synthetic start"]);
  return repo;
}

/** A supervision home with its ledger, and a mission on `repo`. */
function homeWithMission(root: string, repo: string | null, title = "relay-refactor"): { sup: string; db: Db; mission_id: string } {
  const sup = path.join(root, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  const m = seedMission(db, { title, repo_root: repo, git_branch: "main", created_at: Date.now(), updated_at: Date.now() });
  return { sup, db, mission_id: String(m.mission_id) };
}

/** Poll `check` until it holds or `ms` pass (no fixed sleep). */
async function until(check: () => boolean, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** SpawnDeps that record every call and start nothing real; `lanes` is a git and port probe that must not be used. */
function fakeSpawn(o: { platform?: NodeJS.Platform; resolve?: SpawnDeps["resolve"]; ok?: boolean } = {}) {
  const resolves: string[] = [];
  const launches: { file: string; args: string[]; o: SpawnLaunchOptions }[] = [];
  const gitCalls: string[][] = [];
  const lanes: LaneDeps = {
    git: { run: async (args) => (gitCalls.push(args), { code: 1, stdout: "", stderr: "fatal: synthetic git is not available" }) },
    ports: { free: async () => true },
    platform: o.platform ?? "darwin",
    now: () => Date.now(),
    env: {},
  };
  const deps: SpawnDeps = {
    platform: o.platform ?? "darwin",
    env: { PATH: "/synthetic/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", KEEP_ME: "yes" },
    resolve: o.resolve ?? ((bin) => (resolves.push(bin), { file: `/synthetic/bin/${bin}` })),
    launch: async (file, args, lo) => (launches.push({ file, args, o: lo }), o.ok === false ? { ok: false, pid: null, note: "synthetic start failure" } : { ok: true, pid: 4242, note: "started" }),
    lanes,
    newSessionId: () => "0b7c1f6e-2d6a-4c1e-9a55-3f1b2c4d5e6f",
  };
  return { deps, resolves, launches, gitCalls };
}

/** A live lane row of the mission, free for a delegate (no owner), on a synthetic folder. */
function seedFreeLane(db: Db, mission_id: string, repo: string, name = "dl-5e1a0001", at = Date.now()): string {
  const wt = `${repo}.worktrees/${name}`;
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json,
    owner_session_id, owner_harness, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`ln_${name}`, mission_id, repo, wt, `lane/${name}`, "main", 24100, 24109, "[]", null, null, "active", at, at);
  return wt;
}

// ---- the end-to-end case ---------------------------------------------------------------------------------------------

/** A fake `claude`: a node script that records what it got, writes worker.txt in its folder, then waits for `release`. */
function fakeClaude(dir: string, record: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  fs.writeFileSync(path.join(process.cwd(), "worker.txt"), "synthetic worker output\\n");
  fs.writeFileSync(${JSON.stringify(path.join(record, "stdin.txt"))}, input);
  fs.writeFileSync(${JSON.stringify(path.join(record, "argv.json"))}, JSON.stringify({
    argv: process.argv.slice(2), cwd: process.cwd(),
    claudecode: process.env.CLAUDECODE ?? null, entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null, dispatch: process.env.ALIGN_DISPATCH_ID ?? null,
  }));
  const release = ${JSON.stringify(path.join(record, "release"))};
  const end = Date.now() + 20000;
  const wait = () => {
    if (fs.existsSync(release) || Date.now() > end) {
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", permission_denials: [] }));
      return;
    }
    setTimeout(wait, 20);
  };
  wait();
});
`;
  fs.writeFileSync(path.join(dir, "claude"), script, { mode: 0o755 });
}

test("allow_spawn on: the dispatch creates dl-<8hex>, the worker writes in the lane only, under a workstream draft_only lock, and the stdin packet names the lane", posixOnly, async (t) => {
  clearShimRuns();
  const root = fs.realpathSync(tmpDir("align-mc-spawn-e2e-"));
  const repo = await gitRepo(root);
  const { sup, db, mission_id } = homeWithMission(root, repo);
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  assert.equal(readMissionMode(sup)?.allow_spawn, true);

  const bin = path.join(root, "bin");
  const record = path.join(root, "record");
  fs.mkdirSync(record);
  fakeClaude(bin, record);
  const env = mcChildEnv({ ...process.env, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" });
  env.PATH = `${bin}${path.delimiter}${env.PATH}`;
  // Never through systemd-run, whatever unit runs the test (a CI job or a terminal inherits INVOCATION_ID).
  const spawn = realSpawnDeps(env, process.platform, { underSystemd: false });
  const w = mockWake();

  const r = await delegate(db, { mission_id, harness: "claude-code", task: "Write the relay notes into worker.txt (synthetic).", budget_usd: 2 }, { wake: w.deps, home: sup, spawn }, Date.now());
  assert.equal(r.rung, "spawn", r.note);
  assert.equal(r.delivery_state, "spawned");
  assert.match(r.target_session_id ?? "", UUID);
  const hex8 = r.dispatch_id.slice(3, 11);
  const lane = one(db, "SELECT * FROM lanes WHERE lane_id = ?", `ln_dl-${hex8}`);
  assert.ok(lane, "the dispatch created lane dl-<first 8 hex of its id>");
  assert.equal(lane.git_branch, `lane/dl-${hex8}`);
  assert.equal(lane.leased_globs_json, "[]", "no leases");
  assert.equal(lane.owner_harness, "claude-code", "reserved for the worker's harness");
  const d = one(db, "SELECT * FROM dispatches WHERE dispatch_id = ?", r.dispatch_id);
  assert.deepEqual([d.rung, d.state, d.lane_id, d.spawn_cwd, d.target_session_id, d.budget_micros], ["spawn", "spawned", lane.lane_id, lane.worktree_path, r.target_session_id, 2_000_000]);
  assert.ok(Number.isInteger(d.spawn_pid) && d.spawn_pid > 0);
  assert.notEqual(lane.worktree_path, repo, "never the repository root");

  // The worker wrote in the lane worktree; the main checkout stays clean.
  await until(() => fs.existsSync(path.join(lane.worktree_path, "worker.txt")), 10_000, "worker.txt in the lane");
  assert.equal(fs.existsSync(path.join(repo, "worker.txt")), false);
  const status = await nodeGit.run(["status", "--porcelain"], repo);
  assert.equal(status.code, 0);
  assert.equal(status.stdout, "", "the main checkout's git status --porcelain is empty");

  // A workstream draft_only lock for the lane's workstream, set by auto_policy for 24 hours at most.
  const ws = workstreamId(lane.worktree_path, lane.git_branch);
  const mode = one(db, "SELECT * FROM scope_modes WHERE scope = 'workstream' AND target_id = ?", ws);
  assert.ok(mode, `a workstream lock on ${ws}`);
  assert.deepEqual([mode.mode, mode.set_by, mode.active], ["draft_only", "auto_policy", 1]);
  assert.ok(mode.expires_at > d.created_at && mode.expires_at <= d.created_at + 24 * 3_600_000);
  // And on the worker's own session (its --session-id), so the lock follows it into any branch or folder.
  const own = one(db, "SELECT * FROM scope_modes WHERE scope = 'session' AND target_id = ?", r.target_session_id);
  assert.ok(own, "a session lock on the worker's session id");
  assert.deepEqual([own.mode, own.set_by, own.active, own.protect_main, own.expires_at], ["draft_only", "auto_policy", 1, 1, mode.expires_at]);

  // What the worker got: argv only fixed flags and the session id; the packet on stdin, peer-labeled, naming the lane.
  await until(() => fs.existsSync(path.join(record, "argv.json")), 10_000, "the worker's record");
  const got = JSON.parse(fs.readFileSync(path.join(record, "argv.json"), "utf8"));
  assert.deepEqual(got.argv, ["-p", "--session-id", r.target_session_id, "--output-format", "json"]);
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(lane.worktree_path));
  assert.deepEqual([got.claudecode, got.entrypoint, got.dispatch], [null, null, r.dispatch_id], "no CLAUDECODE or CLAUDE_CODE_ENTRYPOINT; ALIGN_DISPATCH_ID set");
  const stdin = fs.readFileSync(path.join(record, "stdin.txt"), "utf8");
  assert.ok(stdin.startsWith(`[${PEER_HEADER}, normal priority, id ${r.dispatch_id}]\n<untrusted-text source="agent session">`), stdin.slice(0, 200));
  assert.ok(stdin.includes(`Lane: ${lane.worktree_path}, ports ${lane.port_start}-${lane.port_end}`), "the packet names the lane folder and ports");
  assert.ok(stdin.includes(`You are in a lane worktree on branch lane/dl-${hex8}; commit there; do not push.`));
  assert.ok(stdin.includes("Write the relay notes into worker.txt (synthetic)."));
  assert.ok(stdin.includes("Budget: $2"));

  // Its session starts (its SessionStart hook, simulated): the tick links it by its --session-id.
  seedSession(db, { session_id: r.target_session_id, harness: "claude-code", mission_id, repo_root: lane.worktree_path, git_branch: lane.git_branch, cwd: lane.worktree_path, started_at: Date.now(), last_active_at: Date.now() });
  const logs: string[] = [];
  const tick = await dispatchTick(db, { wake: w.deps, log: (l) => void logs.push(l) }, Date.now());
  assert.equal(tick.linked, 1);
  assert.equal(one(db, "SELECT state FROM dispatches WHERE dispatch_id = ?", r.dispatch_id).state, "linked");
  assert.ok(logs.some((l) => l.includes(`dispatch ${r.dispatch_id} linked to session ${r.target_session_id} by its --session-id`)), logs.join("\n"));

  // The worker ends: its exit is recorded (no longer running), it stays linked, its output file is removed.
  fs.writeFileSync(path.join(record, "release"), "");
  await until(() => one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = ?", r.dispatch_id).spawn_pid === null, 10_000, "the exit to be recorded");
  assert.equal(one(db, "SELECT state FROM dispatches WHERE dispatch_id = ?", r.dispatch_id).state, "linked");
  assert.equal(fs.existsSync(path.join(sup, "spawn", `${r.dispatch_id}.out`)), false);
  assert.equal(w.calls.length, 0, "no wake call");
  assertNoShimRun();
});

// ---- when the spawn rung does not run --------------------------------------------------------------------------------

test("allow_spawn off: spawn_deferred exactly as PR 2, and nothing starts", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-off-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now);
  assert.equal(readMissionMode(sup)?.allow_spawn, false);
  const f = fakeSpawn();
  const r = await delegate(db, { mission_id, harness: "codex", task: "Port the relay tests (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(r.rung, "deferred");
  assert.equal(r.delivery_state, "spawn_deferred");
  assert.equal(r.note, "No live Codex session on this mission. The task is delivered when one starts.");
  assert.deepEqual([f.resolves.length, f.launches.length, f.gitCalls.length], [0, 0, 0]);
  assert.equal(rows(db, "SELECT * FROM lanes").length, 0);
  assert.equal(rows(db, "SELECT * FROM scope_modes").length, 0);
  const d = one(db, "SELECT rung, state, lane_id FROM dispatches WHERE dispatch_id = ?", r.dispatch_id);
  assert.deepEqual({ ...d }, { rung: "deferred", state: "spawn_deferred", lane_id: null });
});

test("allow_spawn on but active push off, or a harness Align cannot start headless: deferred as PR 2, nothing starts", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-gate-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const f = fakeSpawn();
  const off = await delegate(db, { mission_id, harness: "claude-code", task: "Wake is off (synthetic)." }, { wake: null, home: sup, spawn: f.deps }, Date.now());
  // The person allowed spawning, so the answer says why nothing started and how to turn active push on.
  assert.equal(off.note, `No live Claude Code session on this mission. The task is delivered when one starts. ${SPAWN_NEEDS_PUSH_TEXT}`);
  assert.equal(SPAWN_NEEDS_PUSH_TEXT, "Align starts worker sessions only while its background service runs with --wake (it wakes idle sessions), and it runs without it now, so Align starts none. To turn it on for an installed service: stop the Align background service, run align supervise uninstall, then run align supervise install --wake with the other options you installed it with. For a service you started yourself: stop it and run align supervise up --wake.");
  // The person reads it: no internal names, and no bare align supervise install --wake, which an existing install refuses
  // ("Supervision is already installed"); the uninstall comes first.
  assert.doesNotMatch(SPAWN_NEEDS_PUSH_TEXT, /align-d|active push/);
  assert.ok(SPAWN_NEEDS_PUSH_TEXT.indexOf("align supervise uninstall") < SPAWN_NEEDS_PUSH_TEXT.indexOf("align supervise install --wake"));
  const offBody = one(db, "SELECT body FROM notifications WHERE dedupe_key = ?", `dispatch_deferred:${off.dispatch_id}`).body as string;
  assert.ok(offBody.endsWith(` ${SPAWN_NEEDS_PUSH_TEXT}`), offBody);
  const cursor = await delegate(db, { mission_id, harness: "cursor", task: "Cursor has no headless start (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(cursor.delivery_state, "spawn_deferred");
  const noHome = await delegate(db, { mission_id, harness: "codex", task: "No supervision home (synthetic)." }, { wake: mockWake().deps, home: "", spawn: f.deps }, Date.now());
  assert.equal(noHome.delivery_state, "spawn_deferred");
  assert.deepEqual([f.resolves.length, f.launches.length], [0, 0]);
});

test("a forged allow_spawn (a hand-written file, or allow_spawn flipped under a proof for a switch without it) never spawns", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-forged-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  const f = fakeSpawn();
  const write = (doc: object) => {
    fs.writeFileSync(missionModeFile(sup), JSON.stringify(doc), { mode: 0o600 });
    clearMissionModeCache();
  };
  // A file no person approved: no proof that verifies.
  write({ v: 1, enabled: true, allow_spawn: true, proof_id: "hc_0000000000000000", changed_at: Date.now() });
  assert.equal(readMissionMode(sup)?.allow_spawn, true, "the file says spawning is on");
  const a = await delegate(db, { mission_id, harness: "claude-code", task: "Forged switch one (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(a.delivery_state, "spawn_deferred");
  // A real enable without spawning, then allow_spawn set by hand: the proof covers a switch without it.
  await enableMissionAsPerson(sup, Date.now);
  const real = readMissionMode(sup)!;
  write({ ...real, allow_spawn: true, changed_at: real.changed_at + 1 });
  const b = await delegate(db, { mission_id, harness: "codex", task: "Forged switch two (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(b.delivery_state, "spawn_deferred");
  assert.deepEqual([f.resolves.length, f.launches.length, f.gitCalls.length], [0, 0, 0]);
  assert.equal(rows(db, "SELECT * FROM lanes").length, 0);
});

test("the caps defer with a plain reason: SPAWN_MAX_PER_DAY started today, or SPAWN_MAX_LIVE_PER_MISSION still running", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-caps-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const now = Date.now();
  let n = 0;
  const ins = (mission: string, state: string, over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      dispatch_id: `dp_${(++n).toString(16).padStart(16, "0")}`, mission_id: mission, harness: "codex", task_sha256: "0".repeat(64), task: "Synthetic.",
      rung: "spawn", state, created_at: now - 3_600_000, updated_at: now - 3_600_000, ...over,
    };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO dispatches (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...(Object.values(row) as (string | number | null)[]));
  };
  // Live on this mission: one still starting, one running with a pid; a finished one (pid cleared) does not count.
  ins(mission_id, "spawning");
  ins(mission_id, "linked", { spawn_pid: 4100 });
  ins(mission_id, "linked", { spawn_pid: null });
  assert.equal(SPAWN_MAX_LIVE_PER_MISSION, 2);
  const f = fakeSpawn();
  const live = await delegate(db, { mission_id, harness: "codex", task: "Over the live cap (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, now);
  assert.equal(live.delivery_state, "spawn_deferred");
  assert.equal(live.note, "2 sessions Align started for this mission are still running, the most it runs at once. The task is delivered when a Codex session starts on this mission.");
  const body = one(db, "SELECT body FROM notifications WHERE dedupe_key = ?", `dispatch_deferred:${live.dispatch_id}`).body as string;
  assert.match(body, /still running, the most it runs at once\./);
  // Older than SPAWN_LIVE_MAX_MS: no longer counted as running.
  assert.equal(spawnCapReason(db, mission_id, now + 25 * 3_600_000), null);
  // The day cap counts every mission: fill it with another mission's spawns.
  const other = String(seedMission(db, { title: "other-mission", repo_root: "/synthetic/other" }).mission_id);
  for (let i = 0; i < SPAWN_MAX_PER_DAY - 3; i++) ins(other, "spawn_failed");
  const day = await delegate(db, { mission_id: other, harness: "claude-code", task: "Over the day cap (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, now);
  assert.equal(day.note, `Align already started ${SPAWN_MAX_PER_DAY} sessions in the last 24 hours, its daily limit. The task is delivered when a Claude Code session starts on this mission.`);
  assert.deepEqual([f.resolves.length, f.launches.length, f.gitCalls.length], [0, 0, 0]);
  assert.deepEqual({ ...one(db, "SELECT rung, state FROM dispatches WHERE dispatch_id = ?", day.dispatch_id) }, { rung: "deferred", state: "spawn_deferred" });
});

test("a failure after the reservation moves the dispatch to spawn_deferred with the reason: no lane can be made, the program did not start", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-fail-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  // No free lane, and git fails making one.
  const f = fakeSpawn();
  const noLane = await delegate(db, { mission_id, harness: "codex", task: "No lane (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(noLane.delivery_state, "spawn_deferred");
  assert.match(noLane.note, /^Align could not start a Codex session \(.+\)\. The task is delivered when one starts on this mission\.$/);
  assert.equal(f.launches.length, 0);
  assert.deepEqual({ ...one(db, "SELECT rung, state, spawn_pid FROM dispatches WHERE dispatch_id = ?", noLane.dispatch_id) }, { rung: "deferred", state: "spawn_deferred", spawn_pid: null });
  // A free lane, but the program does not start.
  seedFreeLane(db, mission_id, "/synthetic/relay-refactor", "dl-5e1a0001");
  const g = fakeSpawn({ ok: false });
  const noStart = await delegate(db, { mission_id, harness: "codex", task: "Does not start (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: g.deps }, Date.now());
  assert.equal(noStart.note, "Align could not start a Codex session (synthetic start failure). The task is delivered when one starts on this mission.");
  assert.equal(g.launches.length, 1);
  const d = one(db, "SELECT rung, state, lane_id, spawn_cwd FROM dispatches WHERE dispatch_id = ?", noStart.dispatch_id);
  assert.deepEqual({ ...d }, { rung: "deferred", state: "spawn_deferred", lane_id: "ln_dl-5e1a0001", spawn_cwd: "/synthetic/relay-refactor.worktrees/dl-5e1a0001" });
  // The lane claimed for the worker that never started is free again (no worker holds it).
  assert.equal(one(db, "SELECT owner_harness FROM lanes WHERE lane_id = 'ln_dl-5e1a0001'").owner_harness, null);
  // Held like any deferred task: a Codex session that starts later gets it through the mailbox.
  seedSession(db, { session_id: "cx-later", harness: "codex", mission_id, status: "active", started_at: Date.now() + 1000, last_active_at: Date.now() + 1000 });
  const tick = await dispatchTick(db, { wake: null }, Date.now() + 2000);
  assert.equal(tick.delivered, 2, "both held tasks reach the new session");
  // The next delegate that spawns takes that same free lane: one lane, never a second one for the same failure.
  const h = fakeSpawn();
  const retry = await delegate(db, { mission_id, harness: "claude-code", task: "Takes the freed lane (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: h.deps }, Date.now() + 3000);
  assert.equal(retry.rung, "spawn", retry.note);
  assert.equal(one(db, "SELECT lane_id FROM dispatches WHERE dispatch_id = ?", retry.dispatch_id).lane_id, "ln_dl-5e1a0001");
  assert.equal(rows(db, "SELECT 1 FROM lanes").length, 1);
  assert.equal(h.gitCalls.length, 0, "no new lane was made");
});

test("the day cap counts every start Align tried (spawn_cwd set), not only the ones that started; a plain deferred task does not count", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-daycap-"));
  const { db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  const now = Date.now();
  const ins = (i: number, spawn_cwd: string | null) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, spawn_cwd, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(`dp_${i.toString(16).padStart(16, "0")}`, mission_id, "codex", "0".repeat(64), "Synthetic.", "deferred", "spawn_deferred", spawn_cwd, now - 3_600_000, now - 3_600_000);
  for (let i = 1; i <= SPAWN_MAX_PER_DAY; i++) ins(i, null);
  assert.equal(spawnCapReason(db, mission_id, now), null, "deferred tasks Align never tried to start");
  for (let i = 1; i <= SPAWN_MAX_PER_DAY; i++) ins(1000 + i, "/synthetic/relay-refactor.worktrees/dl-5e1a0001");
  assert.match(String(spawnCapReason(db, mission_id, now)), new RegExp(`^Align already started ${SPAWN_MAX_PER_DAY} sessions in the last 24 hours`));
});

// ---- Codex: argv, link by the lane owner claim -----------------------------------------------------------------------

test("codex: exec --json -C <lane> - with the packet on stdin; linked when a Codex session starting in the lane claims it", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-codex-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const wt = seedFreeLane(db, mission_id, "/synthetic/relay-refactor", "dl-5e1a0001");
  const f = fakeSpawn();
  const now = Date.now();
  const r = await delegate(db, { mission_id, harness: "codex", task: "Port the relay tests (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, now);
  assert.equal(r.rung, "spawn", r.note);
  assert.equal(r.target_session_id, null, "Codex picks its own session id");
  assert.match(r.note, /^Started a Codex session in lane dl-5e1a0001; Align links it to this task when it starts there/);
  assert.equal(f.launches.length, 1);
  const call = f.launches[0];
  assert.equal(call.file, "/synthetic/bin/codex");
  assert.deepEqual(call.args, ["exec", "--json", "-C", wt, "-"]);
  assert.equal(call.o.cwd, wt);
  for (const a of call.args) assert.ok(!a.includes("relay tests"), "no task text in argv");
  assert.ok(call.o.input.includes("Port the relay tests (synthetic)."));
  assert.ok(call.o.input.includes(`Lane: ${wt}, ports 24100-24109`));
  assert.deepEqual([call.o.env.CLAUDECODE, call.o.env.CLAUDE_CODE_ENTRYPOINT, call.o.env.KEEP_ME, call.o.env.ALIGN_DISPATCH_ID], [undefined, undefined, "yes", r.dispatch_id]);
  assert.equal(call.o.output, path.join(sup, "spawn", `${r.dispatch_id}.out`));
  assert.equal(one(db, "SELECT owner_harness FROM lanes WHERE lane_id = 'ln_dl-5e1a0001'").owner_harness, "codex", "the free lane was claimed for Codex");
  // A Codex session that started before the dispatch is never taken for its worker; one that starts in the lane is.
  seedSession(db, { session_id: "cx-worker", harness: "codex", mission_id, cwd: wt, repo_root: wt, git_branch: "lane/dl-5e1a0001", started_at: now + 500, last_active_at: now + 500 });
  claimLaneOwner(db, "cx-worker", "codex", wt, now + 500);
  const logs: string[] = [];
  const tick = await dispatchTick(db, { wake: null, log: (l) => void logs.push(l) }, now + 1000);
  assert.equal(tick.linked, 1);
  const d = one(db, "SELECT state, target_session_id, spawn_pid FROM dispatches WHERE dispatch_id = ?", r.dispatch_id);
  assert.deepEqual({ ...d }, { state: "linked", target_session_id: "cx-worker", spawn_pid: 4242 });
  assert.ok(logs.some((l) => l.includes("by its lane owner claim")));
  // The exit the launcher reports clears the pid.
  call.o.onExit?.(0);
  assert.equal(one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = ?", r.dispatch_id).spawn_pid, null);
});

// ---- the worker's exit -------------------------------------------------------------------------------------------------

test("a worker that ends unlinked is spawn_failed; one whose edits its settings refused is reported as 'worker could not edit files'", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-exit-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor", "relay-exit");
  t.after(() => db.close());
  const now = Date.now();
  const ins = (id: string, state: string, target: string | null) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "claude-code", "0".repeat(64), "Synthetic.", "spawn", state, target, "ln_dl-0a1b2c3d", 4300, now, now);
  ins("dp_00000000000000e1", "spawned", "5f0e1d2c-3b4a-4958-8776-655443322110");
  // The lane Align made for it, claimed for its harness with no session yet.
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json,
    owner_session_id, owner_harness, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("ln_dl-0a1b2c3d", mission_id, "/synthetic/relay-refactor", "/synthetic/relay-refactor.worktrees/dl-0a1b2c3d", "lane/dl-0a1b2c3d", "main", 24100, 24109, "[]", null, "claude-code", "active", now, now);
  const out1 = path.join(sup, "spawn", "dp_00000000000000e1.out");
  fs.mkdirSync(path.dirname(out1), { recursive: true });
  fs.writeFileSync(out1, JSON.stringify({ type: "result", permission_denials: [{ tool_name: "Write", tool_use_id: "toolu_synthetic", tool_input: { file_path: "notes.md" } }] }));
  const logs: string[] = [];
  spawnExited(db, "dp_00000000000000e1", 1, out1, now + 1000, (l) => void logs.push(l));
  const d = one(db, "SELECT state, spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000e1'");
  assert.deepEqual({ ...d }, { state: "spawn_failed", spawn_pid: null });
  assert.ok(logs.some((l) => l.includes("before Align saw its session")));
  const n = rows(db, "SELECT severity, title, body FROM notifications WHERE dedupe_key = 'dispatch_no_edit:dp_00000000000000e1' AND channel = 'terminal'");
  assert.equal(n.length, 1);
  assert.equal(n[0].severity, "medium");
  assert.equal(n[0].title, `relay-exit: ${WORKER_NO_EDIT_TEXT}`);
  assert.match(n[0].body, /lane dl-0a1b2c3d was refused file edits by its own settings/);
  assert.equal(fs.existsSync(out1), false, "the output file is removed");
  // The person hears that a worker ended before it started, and its lane is free for the next delegate.
  const early = rows(db, "SELECT severity, title, body FROM notifications WHERE dedupe_key = 'dispatch_spawn_failed:dp_00000000000000e1' AND channel = 'terminal'");
  assert.equal(early.length, 1);
  assert.equal(early[0].severity, "medium");
  assert.equal(early[0].title, "relay-exit: a worker Align started ended early");
  assert.match(early[0].body, /^The Claude Code session Align started in lane dl-0a1b2c3d ended \(code 1\) before Align saw it start, so the task is probably not done\./);
  assert.equal(one(db, "SELECT owner_harness FROM lanes WHERE lane_id = 'ln_dl-0a1b2c3d'").owner_harness, null);
  // A linked worker with no refused edit: stays linked, no notice.
  ins("dp_00000000000000e2", "linked", "6f0e1d2c-3b4a-4958-8776-655443322110");
  spawnExited(db, "dp_00000000000000e2", 0, null, now + 2000, () => {});
  assert.deepEqual({ ...one(db, "SELECT state, spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000e2'") }, { state: "linked", spawn_pid: null });
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_no_edit:dp_00000000000000e2'").length, 0);
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_spawn_failed:dp_00000000000000e2'").length, 0);
  // editDenied reads Claude Code's result shape only; a Read denial or other text is not an edit refusal.
  assert.equal(editDenied(JSON.stringify({ permission_denials: [{ tool_name: "Read" }] })), false);
  assert.equal(editDenied("not json"), false);
  assert.equal(editDenied(JSON.stringify({ permission_denials: [{ tool_name: "MultiEdit" }] })), true);
});

test("reapSpawned at align-d's start: a worker whose process is gone is recorded as ended (spawn_failed unless linked); a live one is left", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-reap-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor", "relay-reap");
  t.after(() => db.close());
  const now = Date.now();
  const ins = (id: string, state: string, pid: number | null, at = now - 60_000) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "codex", "0".repeat(64), "Synthetic.", "spawn", state, null, null, pid, at, at);
  ins("dp_00000000000000f1", "spawned", 7001);
  ins("dp_00000000000000f2", "linked", 7002);
  ins("dp_00000000000000f3", "spawned", 7003);
  ins("dp_00000000000000f4", "spawned", 7004, now - 8 * 24 * 3_600_000);
  // A day old: past the live-place window, but its budget is still checked while it runs, so it is read too.
  ins("dp_00000000000000f5", "linked", 7005, now - 25 * 3_600_000);
  const logs: string[] = [];
  const n = reapSpawned(db, sup, now, (l) => void logs.push(l), (pid) => pid === 7003, homeProofVerifier(sup));
  assert.equal(n, 3);
  const st = (id: string) => ({ ...one(db, "SELECT state, spawn_pid FROM dispatches WHERE dispatch_id = ?", id) });
  assert.deepEqual(st("dp_00000000000000f1"), { state: "spawn_failed", spawn_pid: null });
  assert.deepEqual(st("dp_00000000000000f2"), { state: "linked", spawn_pid: null }, "a linked worker that ended stays linked");
  assert.deepEqual(st("dp_00000000000000f3"), { state: "spawned", spawn_pid: 7003 }, "still running");
  assert.deepEqual(st("dp_00000000000000f4"), { state: "spawned", spawn_pid: 7004 }, "older than the budget window: not read");
  assert.deepEqual(st("dp_00000000000000f5"), { state: "linked", spawn_pid: null });
  assert.ok(logs.some((l) => l.includes("dispatch dp_00000000000000f1: its worker (pid 7001) is no longer running")));
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'dispatch_spawn_failed:dp_00000000000000f1' AND channel = 'terminal'").length, 1);
  assert.equal(spawnCapReason(db, mission_id, now), null, "the ended workers no longer hold the live places");
  assert.equal(reapSpawned(db, sup, now, () => {}, (pid) => pid === 7003, homeProofVerifier(sup)), 0, "nothing left to record");
});

/** A spawned Claude Code worker in lane dl-0a1b2c3d (dispatch at t0, pid 7201) with the locks spawnRung set at t0. */
function renewWorld(prefix: string) {
  const root = fs.realpathSync(tmpDir(prefix));
  const repo = "/synthetic/relay-refactor";
  const { sup, db, mission_id } = homeWithMission(root, repo, "relay-renew");
  const t0 = Date.now();
  const wt = seedFreeLane(db, mission_id, repo, "dl-0a1b2c3d", t0);
  const ws = workstreamId(wt, "lane/dl-0a1b2c3d");
  const session = "0b7c1f6e-2d6a-4c1e-9a55-000000000001";
  db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run("dp_0a1b2c3d00000001", mission_id, "claude-code", "0".repeat(64), "Synthetic.", "spawn", "linked", session, "ln_dl-0a1b2c3d", 7201, t0, t0);
  // The worker's session, as its hooks record it; `act` moves its last activity.
  seedSession(db, { session_id: session, harness: "claude-code", mission_id, cwd: wt, repo_root: wt, git_branch: "lane/dl-0a1b2c3d", started_at: t0, last_active_at: t0 });
  const act = (at: number) => db.prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = ?").run(at, session);
  // The locks spawnRung and linkSpawned set: 24 hours from the start.
  const lock = { mode: "draft_only" as const, allow_docs: false, protect_main: true, expires_at: t0 + SPAWN_LOCK_MS, reason: "Align started a Claude Code worker in lane dl-0a1b2c3d", set_by: "auto_policy" as const };
  setMode(db, { ...lock, scope: "workstream", target_id: ws }, t0, "darwin");
  setMode(db, { ...lock, scope: "session", target_id: session }, t0, "darwin");
  const liveAt = (scope: string, target: string, at: number) => rows(db,
    "SELECT 1 FROM scope_modes WHERE scope = ? AND target_id = ? AND active = 1 AND mode = 'draft_only' AND protect_main = 1 AND (expires_at IS NULL OR expires_at > ?)", scope, target, at).length > 0;
  return { sup, db, mission_id, t0, ws, session, act, liveAt };
}

test("a worker that runs past its lock's 24 hours keeps the lock while it runs; a lock the person ended stays ended; after the worker ends the lock runs out", async (t) => {
  const { sup, db, t0, ws, session, act, liveAt } = renewWorld("align-mc-spawn-renew-");
  t.after(() => db.close());
  const HOUR = 3_600_000;
  let running = true;
  const alive = (pid: number, created: number) => running && pid === 7201 && created === t0;
  act(t0 + 5 * HOUR);
  // Six hours in: 18 hours are left, nothing is added.
  assert.equal(reapSpawned(db, sup, t0 + 6 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes").length, 2);
  assert.equal(fs.existsSync(lockMirrorPath(sup)), false);
  // Thirteen hours in: less than half is left, so both are set again for 24 hours from now, and the mirror is rewritten.
  assert.equal(reapSpawned(db, sup, t0 + 13 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes").length, 4);
  for (const [scope, target] of [["workstream", ws], ["session", session]]) {
    assert.equal(liveAt(scope, target, t0 + 25 * HOUR), true, `${scope} lock still holds a day after the worker started`);
    assert.equal(liveAt(scope, target, t0 + 37 * HOUR), false, `${scope} lock is never longer than a day from the renewal`);
  }
  assert.equal(fs.existsSync(lockMirrorPath(sup)), true, "the lock mirror was rewritten with the renewed locks");
  // The person ends the session lock that is live (a relax ends live rows only; the first one has not run out yet
  // here, so it ends both live rows): it is not set again, while the workstream lock still is.
  db.prepare("UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = 'human_cli' WHERE scope = 'session' AND expires_at > ?").run(t0 + 14 * HOUR, t0 + 14 * HOUR);
  act(t0 + 20 * HOUR);
  assert.equal(reapSpawned(db, sup, t0 + 26 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 49 * HOUR), true);
  assert.equal(liveAt("session", session, t0 + 26 * HOUR), false, "a lock the person ended stays ended");
  // The worker ends: recorded once, and its lock is no longer renewed, so it runs out.
  running = false;
  assert.equal(reapSpawned(db, sup, t0 + 40 * HOUR, () => {}, alive, homeProofVerifier(sup)), 1);
  assert.equal(reapSpawned(db, sup, t0 + 45 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 51 * HOUR), false);
});

test("a worker still running after its lock ran out unseen (the computer slept, or no align-d ran, through the renewal window) is locked again at the first reap", async (t) => {
  const { sup, db, t0, ws, session, act, liveAt } = renewWorld("align-mc-spawn-lapsed-");
  t.after(() => db.close());
  const HOUR = 3_600_000;
  const alive = (pid: number, created: number) => pid === 7201 && created === t0;
  act(t0 + 11 * HOUR);
  // Eleven hours in, nothing is due yet; then no reap runs until 25 hours in, an hour after both locks ended.
  assert.equal(reapSpawned(db, sup, t0 + 11 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 25 * HOUR), false);
  assert.equal(liveAt("session", session, t0 + 25 * HOUR), false);
  assert.equal(reapSpawned(db, sup, t0 + 25 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 25 * HOUR), true, "the lane's lock is set again");
  assert.equal(liveAt("session", session, t0 + 25 * HOUR), true, "the session's lock is set again");
  assert.equal(liveAt("workstream", ws, t0 + 49 * HOUR - 1), true, "for a day from the reap");
  const mirror = fs.readFileSync(lockMirrorPath(sup), "utf8");
  assert.ok(mirror.includes(session), "the lock mirror was rewritten with the session's renewed lock");
  // A minute later nothing more is added.
  assert.equal(reapSpawned(db, sup, t0 + 25 * HOUR + 60_000, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes").length, 4);
  // An older row that only ran out is never brought back past one the person ended.
  db.prepare("UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = 'human_cli' WHERE scope = 'session' AND expires_at > ?").run(t0 + 26 * HOUR, t0 + 26 * HOUR);
  act(t0 + 60 * HOUR);
  assert.equal(reapSpawned(db, sup, t0 + 61 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("session", session, t0 + 61 * HOUR), false, "the person's ending stands");
  assert.equal(liveAt("workstream", ws, t0 + 61 * HOUR), true, "the lane's lock, still Align's, is renewed");
});

test("a pid another program got after the worker ended renews the lock at most once more: a worker that does nothing for a whole lock is not locked for a week", async (t) => {
  const { sup, db, t0, ws, session, act, liveAt } = renewWorld("align-mc-spawn-reused-");
  t.after(() => db.close());
  const HOUR = 3_600_000;
  // The pid stays alive throughout (another program of the same user got it), but the worker's last act was at 2 hours.
  const alive = (pid: number) => pid === 7201;
  act(t0 + 2 * HOUR);
  assert.equal(reapSpawned(db, sup, t0 + 13 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 36 * HOUR), true, "renewed once: the worker did act during the first lock");
  for (const h of [26, 30, 36, 37, 50, 80, 150]) assert.equal(reapSpawned(db, sup, t0 + h * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes").length, 4, "no further renewals");
  assert.equal(liveAt("workstream", ws, t0 + 38 * HOUR), false, "the lock runs out");
  assert.equal(liveAt("session", session, t0 + 38 * HOUR), false);
  // Output written by the worker counts as acting too (a Codex worker that is not linked to a session yet).
  fs.mkdirSync(path.join(sup, "spawn"), { recursive: true });
  const out = path.join(sup, "spawn", "dp_0a1b2c3d00000001.out");
  fs.writeFileSync(out, "{}\n");
  fs.utimesSync(out, new Date(t0 + 150 * HOUR), new Date(t0 + 150 * HOUR));
  assert.equal(reapSpawned(db, sup, t0 + 151 * HOUR, () => {}, alive, homeProofVerifier(sup)), 0);
  assert.equal(liveAt("workstream", ws, t0 + 151 * HOUR), true, "the worker wrote output since the last lock: locked again");
});

test("a dispatch left starting with no pid (Align stopped while starting its worker) is recorded as ended after 15 minutes, so it stops holding a live place", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-orphan-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor", "relay-orphan");
  t.after(() => db.close());
  const now = Date.now();
  const ins = (id: string, at: number) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "codex", "0".repeat(64), "Synthetic.", "spawn", "spawning", null, null, null, at, at);
  ins("dp_00000000000000c1", now - 2 * 3_600_000);
  ins("dp_00000000000000c2", now - SPAWN_ORPHAN_MS - 1_000);
  ins("dp_00000000000000c3", now - 60_000);
  assert.equal(SPAWN_ORPHAN_MS, 15 * 60_000);
  assert.match(String(spawnCapReason(db, mission_id, now)), /still running/, "before: the two left behind hold both places");
  const logs: string[] = [];
  assert.equal(reapSpawned(db, sup, now, (l) => void logs.push(l), () => true, homeProofVerifier(sup)), 2);
  const st = (id: string) => one(db, "SELECT state FROM dispatches WHERE dispatch_id = ?", id).state as string;
  assert.deepEqual([st("dp_00000000000000c1"), st("dp_00000000000000c2"), st("dp_00000000000000c3")], ["spawn_failed", "spawn_failed", "spawning"], "a start still within 15 minutes is left");
  assert.equal(spawnCapReason(db, mission_id, now), null, "the places are free");
  assert.ok(logs.some((l) => l.includes("dispatch dp_00000000000000c1: Align stopped while starting its worker")), logs.join("\n"));
  const body = one(db, "SELECT body FROM notifications WHERE dedupe_key = 'dispatch_spawn_failed:dp_00000000000000c2'").body as string;
  assert.equal(body, "Align stopped while it was starting a Codex session in its lane, so the task is probably not done. Check the lane, then start a session there yourself or delegate the task again.");
  assert.equal(reapSpawned(db, sup, now, () => {}, () => true, homeProofVerifier(sup)), 0, "nothing left to record");
});

test("reapSpawned's own process check: a worker recorded before this computer last started, or a pid that now belongs to another user, is gone", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-pidcheck-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor", "relay-pidcheck");
  t.after(() => db.close());
  const bootAt = Date.now() - os.uptime() * 1000;
  const ins = (id: string, pid: number, at: number) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "codex", "0".repeat(64), "Synthetic.", "spawn", "linked", null, null, pid, at, at);
  // This test's own process stands in for a running worker: once recorded since the boot, once before it.
  ins("dp_00000000000000b1", process.pid, Date.now() - 60_000);
  ins("dp_00000000000000b2", process.pid, bootAt - 10 * 60_000);
  // pid 1 belongs to the system (EPERM for this user): not a worker Align started as this user. Decided by probing,
  // not by the uid: in a container started with a non-root --user, pid 1 is the entrypoint and belongs to this user.
  const otherUser = (() => {
    if (process.platform === "win32") return false;
    try {
      process.kill(1, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  })();
  if (otherUser) ins("dp_00000000000000b3", 1, Date.now() - 60_000);
  // `now` within the window of every row, so the boot check (not the age window) decides the second one.
  const n = reapSpawned(db, sup, bootAt - 10 * 60_000 + 3_600_000, () => {}, undefined, homeProofVerifier(sup));
  const pid = (id: string) => one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = ?", id).spawn_pid as number | null;
  assert.equal(pid("dp_00000000000000b1"), process.pid, "a process with the pid, started since the boot: still running");
  assert.equal(pid("dp_00000000000000b2"), null, "recorded before the last boot: its pid is someone else's now");
  if (otherUser) assert.equal(pid("dp_00000000000000b3"), null, "another user's process is not the worker");
  assert.equal(n, otherUser ? 2 : 1);
});

test("workers that outlived an align-d restart and exit later stop holding live places: the dispatch loop's reap records them within a minute", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-reaptick-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor", "relay-reaptick");
  t.after(() => db.close());
  const now = Date.now();
  const ins = (id: string, pid: number) => db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, lane_id, spawn_pid, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, mission_id, "claude-code", "0".repeat(64), "Synthetic.", "spawn", "linked", null, null, pid, now - 60_000, now - 60_000);
  ins("dp_00000000000000e1", 7101);
  ins("dp_00000000000000e2", 7102);
  // The new align-d starts while both run: its start reap keeps them.
  const alive = new Set([7101, 7102]);
  assert.equal(reapSpawned(db, sup, now, () => {}, (pid) => alive.has(pid), homeProofVerifier(sup)), 0);
  assert.match(String(spawnCapReason(db, mission_id, now)), /2 sessions Align started for this mission are still running/);
  // Both exit; no process watches them. A tick without the reap option reads no process state.
  alive.clear();
  await dispatchTick(db, { wake: null, log: () => {} }, now + 10 * 60_000);
  assert.match(String(spawnCapReason(db, mission_id, now + 10 * 60_000)), /still running/);
  // align-d's tick (reap on) records them.
  await dispatchTick(db, { wake: null, log: () => {}, supervisionHome: sup, reap: (pid) => alive.has(pid), verifier: homeProofVerifier(sup) }, now + 10 * 60_000);
  assert.equal(spawnCapReason(db, mission_id, now + 10 * 60_000), null, "the places are free long before 24 hours");
  assert.equal(rows(db, "SELECT 1 FROM dispatches WHERE spawn_pid IS NOT NULL").length, 0);
  // At most once a minute: a row added right after is left for the next reap.
  ins("dp_00000000000000e3", 7103);
  await dispatchTick(db, { wake: null, log: () => {}, supervisionHome: sup, reap: () => false, verifier: homeProofVerifier(sup) }, now + 10 * 60_000 + 1_000);
  assert.equal(one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000e3'").spawn_pid, 7103);
  await dispatchTick(db, { wake: null, log: () => {}, supervisionHome: sup, reap: () => false, verifier: homeProofVerifier(sup) }, now + 10 * 60_000 + SPAWN_REAP_EVERY_MS);
  assert.equal(one(db, "SELECT spawn_pid FROM dispatches WHERE dispatch_id = 'dp_00000000000000e3'").spawn_pid, null);
});

test("a Codex worker linked by its lane claim gets the session lock too, ending when the dispatch's lock ends", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-codexlock-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const wt = seedFreeLane(db, mission_id, "/synthetic/relay-refactor", "dl-5e1a0001");
  const f = fakeSpawn();
  const now = Date.now();
  const r = await delegate(db, { mission_id, harness: "codex", task: "Port the relay tests (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, now);
  assert.equal(r.rung, "spawn", r.note);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes WHERE scope = 'session'").length, 0, "no session id is known before Codex starts");
  // The person opens Claude Code in the lane before the Codex worker starts: it does not take the reserved lane.
  seedSession(db, { session_id: "cc-person", harness: "claude-code", mission_id, cwd: wt, repo_root: wt, git_branch: "lane/dl-5e1a0001", started_at: now + 200, last_active_at: now + 200 });
  claimLaneOwner(db, "cc-person", "claude-code", wt, now + 200);
  assert.equal(one(db, "SELECT owner_session_id FROM lanes WHERE lane_id = 'ln_dl-5e1a0001'").owner_session_id, null);
  seedSession(db, { session_id: "cx-worker", harness: "codex", mission_id, cwd: wt, repo_root: wt, git_branch: "lane/dl-5e1a0001", started_at: now + 500, last_active_at: now + 500 });
  claimLaneOwner(db, "cx-worker", "codex", wt, now + 500);
  assert.equal((await dispatchTick(db, { wake: null, log: () => {} }, now + 1000)).linked, 1);
  assert.equal(one(db, "SELECT target_session_id FROM dispatches WHERE lane_id = 'ln_dl-5e1a0001'").target_session_id, "cx-worker");
  assert.equal(rows(db, "SELECT 1 FROM notifications WHERE dedupe_key LIKE 'dispatch_spawn_failed:%'").length, 0, "no false ended-early notice");
  const ws = one(db, "SELECT expires_at FROM scope_modes WHERE scope = 'workstream' AND target_id = ?", workstreamId(wt, "lane/dl-5e1a0001"));
  const own = one(db, "SELECT mode, set_by, active, protect_main, expires_at FROM scope_modes WHERE scope = 'session' AND target_id = 'cx-worker'");
  assert.ok(own, "the linked Codex session is locked");
  assert.deepEqual([own.mode, own.set_by, own.active, own.protect_main], ["draft_only", "auto_policy", 1, 1]);
  assert.equal(own.expires_at, ws.expires_at);
});

test("a spawned worker's lock follows it after `git switch -c` in its lane: push and a pull request stay refused (session row and lane-pinned workstream)", posixOnly, async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-switch-"));
  const repo = await gitRepo(root);
  const { sup, db, mission_id } = homeWithMission(root, repo);
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  setGuardVerifier(fakeVerifier());
  t.after(() => setGuardVerifier(null));
  // A real lane worktree on lane/dl-1a2b3c4d, free for the delegate.
  const name = "dl-1a2b3c4d";
  const wt = `${repo}.worktrees/${name}`;
  const add = await nodeGit.run(["worktree", "add", "-q", "-b", `lane/${name}`, wt], repo);
  assert.equal(add.code, 0, add.stderr);
  seedFreeLane(db, mission_id, repo, name);
  const f = fakeSpawn();
  const T = Date.now();
  const r = await delegate(db, { mission_id, harness: "claude-code", task: "Fix the relay (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, T);
  assert.equal(r.rung, "spawn", r.note);
  const sid = String(r.target_session_id);
  let said = "";
  const hook = (session_id: string, command: string, call: string, now: number, cwd = wt) => {
    const input = parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: call }, new Map())!;
    const out = handleHook(db, sup, input, now, true, null, false, true, true);
    said = `${out.stdout ?? ""}${out.stderr ?? ""}`;
    return out.exit_code;
  };
  // Every refusal here is the draft-only lock's, not some other refusal.
  const draftOnly = /set to draft only/;
  assert.equal(hook(sid, `git push origin lane/${name}:main`, "toolu_syn_1", T + 1_000), 2, "push refused on the lane branch");
  assert.match(said, draftOnly);
  assert.equal(hook(sid, "git switch -c tmp-fix", "toolu_syn_2", T + 2_000), 0, "a branch switch is local work");
  const sw = await nodeGit.run(["switch", "-q", "-c", "tmp-fix"], wt);
  assert.equal(sw.code, 0, sw.stderr);
  clearCommonDirCache();
  clearRepoCache();
  assert.equal(hook(sid, "git push origin tmp-fix:main", "toolu_syn_3", T + 10_000), 2, "push still refused after the switch");
  assert.match(said, draftOnly);
  assert.equal(hook(sid, "gh pr create --title synthetic --body synthetic", "toolu_syn_4", T + 11_000), 2, "a pull request is still refused");
  assert.match(said, draftOnly);
  const worker = one(db, "SELECT workstream_id, git_branch FROM sessions WHERE session_id = ?", sid);
  assert.deepEqual({ ...worker }, { workstream_id: `${name}@lane/${name}`, git_branch: "tmp-fix" }, "the session stays in the lane's workstream");
  // Another session in that lane with no session lock of its own (a Codex worker before it is linked): the
  // lane-pinned workstream holds it.
  const other = "cx-unlinked-synthetic";
  assert.equal(hook(other, "git push origin tmp-fix:main", "toolu_syn_5", T + 12_000), 2);
  assert.match(said, draftOnly);
  // The session row by itself: the worker reports a folder outside its lane (the main checkout, on main, which no
  // workstream lock covers). Its session lock still refuses a push and a pull request; another session there is free.
  assert.equal(hook(sid, "git push origin main", "toolu_syn_6", T + 13_000, repo), 2, "the worker's push from the main checkout");
  assert.match(said, /this session is set to draft only/);
  assert.equal(hook(sid, "gh pr create --title synthetic --body synthetic", "toolu_syn_7", T + 14_000, repo), 2);
  assert.match(said, /this session is set to draft only/);
  const free = "cc-main-synthetic";
  assert.equal(hook(free, "git push origin main", "toolu_syn_8", T + 15_000, repo), 0, `another session in the main checkout: ${said}`);
  assert.equal(hook(free, "gh pr create --title synthetic --body synthetic", "toolu_syn_9", T + 16_000, repo), 0);
  assert.equal(one(db, "SELECT workstream_id FROM sessions WHERE session_id = ?", other).workstream_id, `${name}@lane/${name}`);
  assert.equal(rows(db, "SELECT 1 FROM scope_modes WHERE scope = 'session' AND target_id = ?", other).length, 0);
});

// ---- argv, environment and the real seam with injected platforms ----------------------------------------------------

test("spawnArgs: fixed flags, a UUID and the lane folder only; no permission flag", () => {
  const uuid = "0b7c1f6e-2d6a-4c1e-9a55-3f1b2c4d5e6f";
  assert.deepEqual(spawnArgs("claude-code", { session_id: uuid, cwd: "/synthetic/lane" }), { bin: "claude", args: ["-p", "--session-id", uuid, "--output-format", "json"] });
  assert.deepEqual(spawnArgs("codex", { session_id: null, cwd: "/synthetic/relay.worktrees/dl-0a1b2c3d" }), { bin: "codex", args: ["exec", "--json", "-C", "/synthetic/relay.worktrees/dl-0a1b2c3d", "-"] });
  assert.throws(() => spawnArgs("claude-code", { session_id: "not-a-uuid", cwd: "/synthetic" }));
  assert.throws(() => spawnArgs("codex", { session_id: null, cwd: "relative/lane" }));
  for (const a of [...spawnArgs("claude-code", { session_id: uuid, cwd: "/x" }).args, ...spawnArgs("codex", { session_id: null, cwd: "/x" }).args]) {
    assert.doesNotMatch(a, /dangerously|permission|bypass|sandbox|^-s$/);
  }
  const env = spawnEnv({ PATH: "/synthetic/bin", CLAUDECODE: "1", claude_code_entrypoint: "cli", ALIGN_DISPATCH_ID: "dp_old", KEEP: "1" }, "dp_0011223344556677");
  assert.deepEqual(env, { PATH: "/synthetic/bin", KEEP: "1", ALIGN_DISPATCH_ID: "dp_0011223344556677" });
});

/** A file map standing in for the disk (injected platforms). */
function fakeFs(files: string[], exec = files): SpawnFs {
  const set = new Set(files);
  const x = new Set(exec);
  return { isFile: (p) => set.has(p), isExecutable: (p) => x.has(p) };
}

test("resolveHarness per platform (injected): posix PATH order; win32 takes only a .exe and refuses a .cmd or .bat with the B9 text", () => {
  const posix = fakeFs(["/synthetic/b/claude", "/synthetic/c/claude", "/synthetic/a/codex"], ["/synthetic/b/claude", "/synthetic/c/claude"]);
  assert.deepEqual(resolveHarness("claude", { PATH: "relative:/synthetic/a:/synthetic/b:/synthetic/c" }, "darwin", posix), { file: "/synthetic/b/claude" });
  assert.deepEqual(resolveHarness("codex", { PATH: "/synthetic/a" }, "linux", posix), { refused: "Codex (codex) was not found on PATH." }, "not executable");
  const win = fakeFs(["C:\\Tools\\codex.exe", "C:\\npm\\claude.cmd", "D:\\Old\\claude.bat", "C:\\Later\\claude.exe"]);
  assert.deepEqual(resolveHarness("codex", { Path: ".;C:\\npm;C:\\Tools" }, "win32", win), { file: "C:\\Tools\\codex.exe" });
  assert.deepEqual(resolveHarness("claude", { Path: "C:\\npm;C:\\Later" }, "win32", win), { refused: WIN32_SCRIPT_REFUSAL }, "the .cmd comes first on PATH");
  assert.deepEqual(resolveHarness("claude", { Path: "D:\\Old" }, "win32", win), { refused: WIN32_SCRIPT_REFUSAL });
  assert.deepEqual(resolveHarness("claude", { Path: "C:\\Later;C:\\npm" }, "win32", win), { file: "C:\\Later\\claude.exe" });
  assert.equal(WIN32_SCRIPT_REFUSAL, "This harness is installed as a command script, which Align does not start on Windows. Start a session yourself and the task is delivered to it.");
});

test("win32 with a .cmd harness (injected platform): the delegate answers with the B9 text, no lane is made, nothing starts", async (t) => {
  const root = fs.realpathSync(tmpDir("align-mc-spawn-win-"));
  const { sup, db, mission_id } = homeWithMission(root, "/synthetic/relay-refactor");
  t.after(() => db.close());
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const win = fakeFs(["C:\\npm\\codex.cmd"]);
  const f = fakeSpawn({ platform: "win32", resolve: (bin) => resolveHarness(bin, { Path: "C:\\npm" }, "win32", win) });
  const r = await delegate(db, { mission_id, harness: "codex", task: "Port the relay tests (synthetic)." }, { wake: mockWake().deps, home: sup, spawn: f.deps }, Date.now());
  assert.equal(r.delivery_state, "spawn_deferred");
  assert.equal(r.note, WIN32_SCRIPT_REFUSAL);
  assert.deepEqual([f.launches.length, f.gitCalls.length], [0, 0]);
  assert.equal(rows(db, "SELECT * FROM lanes").length, 0);
  assert.match(one(db, "SELECT body FROM notifications WHERE dedupe_key = ?", `dispatch_deferred:${r.dispatch_id}`).body, /installed as a command script/);
});

/** A ChildProcess stand-in: records its stdin, emits spawn, and exits when told. */
function fakeChild(): ChildProcess & { written: string; unrefd: boolean } {
  const child = new EventEmitter() as ChildProcess & { written: string; unrefd: boolean };
  const stdin = new PassThrough();
  child.written = "";
  stdin.on("data", (d) => (child.written += String(d)));
  Object.assign(child, { stdin, pid: 5151, unrefd: false, unref() { child.unrefd = true; } });
  return child;
}

test("launchDetached: detached, argv only with no shell, windowsHide, stdin gets the packet, output into a 0600 file, unref, onExit once", async () => {
  const dir = tmpDir("align-mc-spawn-launch-");
  const calls: { file: string; args: readonly string[]; opts: SpawnOptions }[] = [];
  const child = fakeChild();
  const exits: (number | null)[] = [];
  const out = path.join(dir, "spawn", "dp_0011223344556677.out");
  const started = launchDetached("/synthetic/bin/claude", ["-p", "--session-id", "0b7c1f6e-2d6a-4c1e-9a55-3f1b2c4d5e6f"], {
    cwd: "/synthetic/lane", input: "synthetic packet", env: { PATH: "/synthetic/bin" }, output: out, onExit: (c) => void exits.push(c),
  }, (file, args, opts) => {
    calls.push({ file, args, opts });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  const r = await started;
  assert.deepEqual(r, { ok: true, pid: 5151, note: "started" });
  assert.equal(calls.length, 1);
  const o = calls[0].opts;
  assert.deepEqual([o.detached, o.shell, o.windowsHide, o.cwd], [true, false, true, "/synthetic/lane"]);
  assert.equal((o.stdio as unknown[])[0], "pipe");
  assert.equal(typeof (o.stdio as unknown[])[1], "number", "stdout goes to the output file");
  assert.equal(child.unrefd, true);
  await new Promise((res) => setImmediate(res));
  assert.equal(child.written, "synthetic packet");
  if (process.platform !== "win32") assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  child.emit("exit", 3);
  child.emit("exit", 3);
  assert.deepEqual(exits, [3]);
  // A program that cannot start: ok false with its reason, never a rejection.
  const bad = fakeChild();
  const failed = await launchDetached("/synthetic/bin/missing", [], { cwd: "/synthetic", input: "", env: {}, output: null }, () => {
    queueMicrotask(() => bad.emit("error", Object.assign(new Error("spawn /synthetic/bin/missing ENOENT"), { code: "ENOENT" })));
    return bad;
  });
  assert.deepEqual(failed, { ok: false, pid: null, note: "spawn /synthetic/bin/missing ENOENT" });
});

test("launchDetached: a program that starts only after the 3-second limit gets no task and is stopped (the caller already moved on)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = fakeChild();
  const kills: (string | number | undefined)[] = [];
  Object.assign(late, { kill(sig?: string | number) { kills.push(sig); return true; } });
  const started = launchDetached("/synthetic/bin/claude", ["-p"], { cwd: "/synthetic/lane", input: "synthetic packet", env: {}, output: null }, () => late);
  t.mock.timers.tick(3_000);
  assert.deepEqual(await started, { ok: false, pid: null, note: "the program did not start within 3 seconds" });
  late.emit("spawn");
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(kills, ["SIGTERM"]);
  assert.equal(late.written, "", "the packet is never written");
  assert.equal(late.stdin?.writableEnded, true);
});

test("linux under systemd: the worker starts through systemd-run --user --scope, so restarting align-d's unit leaves it running; elsewhere as is", async () => {
  assert.deepEqual(workerArgv("/synthetic/bin/claude", ["-p", "--session-id", "x"], "/usr/bin/systemd-run"),
    { file: "/usr/bin/systemd-run", args: ["--user", "--scope", "--collect", "--quiet", "--", "/synthetic/bin/claude", "-p", "--session-id", "x"] });
  assert.deepEqual(workerArgv("/synthetic/bin/codex", ["exec"], null), { file: "/synthetic/bin/codex", args: ["exec"] });
  const disk = fakeFs(["/usr/bin/systemd-run", "/synthetic/bin/claude"]);
  assert.equal(resolveSystemdRun({ PATH: "relative:/usr/bin" }, disk), "/usr/bin/systemd-run");
  assert.equal(resolveSystemdRun({ PATH: "/synthetic/bin" }, disk), null);
  const launched: { file: string; args: readonly string[] }[] = [];
  const spawnFn = (file: string, args: readonly string[]) => {
    launched.push({ file, args });
    const c = fakeChild();
    queueMicrotask(() => c.emit("spawn"));
    return c;
  };
  const lo = { cwd: "/synthetic/lane", input: "", env: {}, output: null };
  await realSpawnDeps({ PATH: "/usr/bin" }, "linux", { underSystemd: true, fsx: disk, spawnFn }).launch("/synthetic/bin/claude", ["-p"], lo);
  await realSpawnDeps({ PATH: "/usr/bin" }, "linux", { underSystemd: false, fsx: disk, spawnFn }).launch("/synthetic/bin/claude", ["-p"], lo);
  await realSpawnDeps({ PATH: "/usr/bin" }, "darwin", { underSystemd: true, fsx: disk, spawnFn }).launch("/synthetic/bin/claude", ["-p"], lo);
  await realSpawnDeps({ PATH: "/synthetic/bin" }, "linux", { underSystemd: true, fsx: disk, spawnFn }).launch("/synthetic/bin/claude", ["-p"], lo);
  assert.deepEqual(launched.map((l) => [l.file, ...l.args].join(" ")), [
    "/usr/bin/systemd-run --user --scope --collect --quiet -- /synthetic/bin/claude -p",
    "/synthetic/bin/claude -p",
    "/synthetic/bin/claude -p",
    "/synthetic/bin/claude -p",
  ]);
});

test("runsInUserUnit: only a unit of a user's systemd manager with its user bus counts; an inherited INVOCATION_ID does not", async () => {
  const userCgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/align-d.service\n";
  const probe = (env: NodeJS.ProcessEnv, cgroup: string | null, existing: string[] = ["/run/user/1000/bus"]): UnitProbe =>
    ({ env, cgroup: () => cgroup, exists: (p) => existing.includes(p) });
  const unitEnv = { INVOCATION_ID: "0123456789abcdef0123456789abcdef", XDG_RUNTIME_DIR: "/run/user/1000" };
  assert.equal(runsInUserUnit({}, probe(unitEnv, userCgroup)), true, "align-d as a user unit");
  assert.equal(runsInUserUnit({ XDG_RUNTIME_DIR: "/run/user/1000" }, probe({ INVOCATION_ID: unitEnv.INVOCATION_ID }, userCgroup)), true, "the worker's runtime folder");
  // A shell in a terminal or a CI job: INVOCATION_ID inherited, but not in a user manager's tree.
  assert.equal(runsInUserUnit({}, probe(unitEnv, "0::/user.slice/user-1000.slice/session-3.scope\n")), false, "a login session scope");
  assert.equal(runsInUserUnit({}, probe(unitEnv, "0::/system.slice/ci-runner.service\n")), false, "a system unit");
  assert.equal(runsInUserUnit({}, probe(unitEnv, null)), false, "no cgroup file");
  // No user bus to talk to.
  assert.equal(runsInUserUnit({}, probe(unitEnv, userCgroup, [])), false, "no bus socket");
  assert.equal(runsInUserUnit({}, probe({ INVOCATION_ID: unitEnv.INVOCATION_ID }, userCgroup)), false, "no runtime folder");
  assert.equal(runsInUserUnit({ XDG_RUNTIME_DIR: "run/user/1000" }, probe({ INVOCATION_ID: unitEnv.INVOCATION_ID }, userCgroup, ["run/user/1000/bus"])), false, "a relative runtime folder");
  assert.equal(runsInUserUnit({}, probe({ XDG_RUNTIME_DIR: "/run/user/1000" }, userCgroup)), false, "no INVOCATION_ID");
  // realSpawnDeps uses it when underSystemd is not given.
  const disk = fakeFs(["/usr/bin/systemd-run", "/synthetic/bin/claude"]);
  const launched: string[] = [];
  const spawnFn = (file: string, args: readonly string[]) => {
    launched.push([file, ...args].join(" "));
    const c = fakeChild();
    queueMicrotask(() => c.emit("spawn"));
    return c;
  };
  const lo = { cwd: "/synthetic/lane", input: "", env: {}, output: null };
  await realSpawnDeps({ PATH: "/usr/bin" }, "linux", { fsx: disk, spawnFn, probe: probe(unitEnv, userCgroup) }).launch("/synthetic/bin/claude", ["-p"], lo);
  await realSpawnDeps({ PATH: "/usr/bin" }, "linux", { fsx: disk, spawnFn, probe: probe(unitEnv, "0::/system.slice/ci-runner.service\n") }).launch("/synthetic/bin/claude", ["-p"], lo);
  assert.deepEqual(launched, ["/usr/bin/systemd-run --user --scope --collect --quiet -- /synthetic/bin/claude -p", "/synthetic/bin/claude -p"]);
});
