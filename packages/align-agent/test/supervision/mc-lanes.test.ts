// Lane broker (engine/lanes.ts): lane names and folders, port blocks, the lease check on the hook path and its denial
// text, lane lookup by path, owner claims, the delegate claim, dropping a lane, and the real git and port adapters.
// Lanes rows are inserted straight into a temp v14 ledger; times are injected values. The git cases run real git in a
// temp repository with GIT_CONFIG_GLOBAL=/dev/null and GIT_CONFIG_NOSYSTEM=1 (git is not one of the shimmed outside
// programs). All repos, missions, sessions, people, folders and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeExec, seedMission } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import {
  LANE_NAME, PORT_POOL, RESERVED_PORTS, allocatePorts, claimLaneForDelegate, claimLaneOwner, dropLane, gitRunnerOn, laneForPath,
  laneId, leaseConflict, leaseDenial, leaseGlobProblem, listLanes, nodeGit, nodePorts, worktreeFor,
  type GitRunner, type LaneDeps, type LaneRow, type PortProbe,
} from "../../src/supervision/engine/lanes.ts";
import { realExec } from "../../src/supervision/platform/exec.ts";

// Real git in this file reads no user or system configuration (nodeGit reads process.env at each call).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const REPO = "/synthetic/relay-refactor";
const WT_A = `${REPO}.worktrees/relay-a`;
const WT_B = `${REPO}.worktrees/ui-b`;
const posixOnly = { skip: process.platform === "win32" ? "the real git cases use POSIX paths and /dev/null" : false };

let order = 0;

/** A lanes row inserted as is. Default: an active lane "relay-a" of /synthetic/relay-refactor leasing nothing. */
function seedLane(db: Db, over: Partial<LaneRow> & { name?: string; globs?: string[] } = {}): LaneRow {
  const name = over.name ?? "relay-a";
  const at = over.created_at ?? MC_T0 + ++order;
  const repo = over.repo_root ?? REPO;
  const row: LaneRow = {
    lane_id: over.lane_id ?? `ln_${name}`,
    mission_id: over.mission_id ?? "ms_0123456789abcdef",
    repo_root: repo,
    worktree_path: over.worktree_path ?? `${repo}.worktrees/${name}`,
    git_branch: over.git_branch ?? `lane/${name}`,
    base_branch: over.base_branch ?? "main",
    port_start: over.port_start ?? 24100,
    port_end: over.port_end ?? 24109,
    leased_globs_json: over.leased_globs_json ?? JSON.stringify(over.globs ?? []),
    owner_session_id: over.owner_session_id ?? null,
    owner_harness: over.owner_harness ?? null,
    status: over.status ?? "active",
    created_at: at,
    updated_at: over.updated_at ?? at,
  };
  const cols = Object.keys(row) as (keyof LaneRow)[];
  db.prepare(`INSERT INTO lanes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  return row;
}

const rowOf = (db: Db, lane_id: string): LaneRow | undefined => db.prepare("SELECT * FROM lanes WHERE lane_id = ?").get(lane_id) as LaneRow | undefined;
const totalChanges = (db: Db): number => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);

/** A port probe that answers from a set of busy ports and records every port it was asked about. */
function fakeProbe(busy: Iterable<number> = []): PortProbe & { asked: number[] } {
  const taken = new Set(busy);
  const asked: number[] = [];
  return {
    asked,
    async free(port) {
      asked.push(port);
      return !taken.has(port);
    },
  };
}

interface GitCall { args: string[]; cwd: string }
/** A GitRunner that runs nothing: `answer` gives the result per call (default code 0), every call is recorded. */
function fakeGit(answer: (c: GitCall) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })): GitRunner & { calls: GitCall[] } {
  const calls: GitCall[] = [];
  return {
    calls,
    async run(args, cwd) {
      const c = { args: [...args], cwd };
      calls.push(c);
      const r = answer(c);
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
}

function deps(over: Partial<LaneDeps> = {}): LaneDeps {
  return { git: fakeGit(), ports: fakeProbe(), platform: "linux", now: () => MC_T0, env: {}, ...over };
}

// ---------------------------------------------------------------------------------------------------------------------
// Names and folders

test("LANE_NAME and laneId accept lowercase names up to 40 characters and refuse everything else", () => {
  const good = ["a", "0", "relay-a", "ui-b", "dl-0123abcd", "9lives", "a-", "a".repeat(40)];
  const bad = ["", "-a", "Relay", "relay_a", "relay.a", "a".repeat(41), "../x", "a/b", "a\\b", "a b", " a", "a\n", "\u00fc", "ln_x"];
  for (const name of good) {
    assert.equal(LANE_NAME.test(name), true, name);
    assert.equal(laneId(name), `ln_${name}`);
  }
  for (const name of bad) {
    assert.equal(LANE_NAME.test(name), false, JSON.stringify(name));
    assert.throws(() => laneId(name), /lowercase letters, digits and hyphens/, JSON.stringify(name));
  }
});

test("worktreeFor puts the lane beside the repository in <basename>.worktrees/<name>", () => {
  assert.equal(worktreeFor(REPO, "relay-a"), WT_A);
  assert.equal(worktreeFor(`${REPO}/`, "ui-b"), WT_B);
  assert.equal(worktreeFor("/synthetic/nested/../relay-refactor", "relay-a"), WT_A);
  assert.equal(worktreeFor("C:\\synthetic\\relay-refactor", "relay-a"), "C:\\synthetic\\relay-refactor.worktrees\\relay-a");
  assert.equal(worktreeFor("C:/synthetic/relay-refactor", "relay-a"), "C:\\synthetic\\relay-refactor.worktrees\\relay-a");
  assert.equal(worktreeFor("\\\\fileserver\\share\\relay-refactor", "relay-a"), "\\\\fileserver\\share\\relay-refactor.worktrees\\relay-a");
  for (const root of ["synthetic/relay-refactor", "", "/", "C:\\", "/synthetic/x\0y"]) {
    assert.throws(() => worktreeFor(root, "relay-a"), JSON.stringify(root));
  }
  for (const name of ["../escape", "Relay", "", "a/b"]) assert.throws(() => worktreeFor(REPO, name), /lane name/, name);
});

// ---------------------------------------------------------------------------------------------------------------------
// Ports

test("allocatePorts gives the first block of 10 from the pool when nothing is taken", async () => {
  const { db } = tmpDb();
  const ports = fakeProbe();
  assert.deepEqual(await allocatePorts(db, deps({ ports })), { start: PORT_POOL.start, end: PORT_POOL.start + 9 });
  assert.deepEqual(ports.asked, Array.from({ length: 10 }, (_, i) => 24100 + i));
  assert.deepEqual(PORT_POOL, { start: 24100, end: 24999, block: 10 });
  assert.deepEqual(RESERVED_PORTS, [3100]);
});

test("allocatePorts skips blocks held by live lanes and a block with one busy port, and ignores finished lanes", async () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a", port_start: 24100, port_end: 24109 });
  seedLane(db, { name: "ui-b", port_start: 24110, port_end: 24119, status: "verified" });
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", port_start: 24130, port_end: 24139, status: "landed" });
  seedLane(db, { name: "gone-d", lane_id: "ln_gone-d.mf00002", port_start: 24140, port_end: 24149, status: "abandoned" });
  const ports = fakeProbe([24123]);
  assert.deepEqual(await allocatePorts(db, deps({ ports })), { start: 24130, end: 24139 });
  assert.ok(!ports.asked.some((p) => p >= 24100 && p <= 24119), "blocks of live lanes are not probed");
  assert.deepEqual(ports.asked.filter((p) => p < 24130), Array.from({ length: 10 }, (_, i) => 24120 + i), "a block's ports are probed together");

  // A live lane holding an odd range (a person's own --ports) blocks every pool block it touches.
  seedLane(db, { name: "odd-e", port_start: 24135, port_end: 24144 });
  assert.deepEqual(await allocatePorts(db, deps({ ports: fakeProbe([24123]) })), { start: 24150, end: 24159 });
});

test("allocatePorts never hands out or probes a block containing 3100, even with ALIGN_LANE_PORTS=3095-3105", async () => {
  const { db } = tmpDb();
  const narrow = fakeProbe();
  await assert.rejects(allocatePorts(db, deps({ ports: narrow, env: { ALIGN_LANE_PORTS: "3095-3105" } })), /No free block of 10 ports in 3095-3105/);
  assert.equal(narrow.asked.includes(3100), false);

  const wider = fakeProbe();
  const got = await allocatePorts(db, deps({ ports: wider, env: { ALIGN_LANE_PORTS: "3095-3125" } }));
  assert.deepEqual(got, { start: 3105, end: 3114 });
  assert.equal(wider.asked.includes(3100), false);
  assert.ok(!(3100 >= got.start && 3100 <= got.end));

  assert.deepEqual(await allocatePorts(db, deps({ env: { ALIGN_LANE_PORTS: " 3090 - 3099 " } })), { start: 3090, end: 3099 });
  assert.deepEqual(await allocatePorts(db, deps({ env: { ALIGN_LANE_PORTS: "3101-3110" } })), { start: 3101, end: 3110 });
});

test("allocatePorts refuses an ALIGN_LANE_PORTS value that is not a usable range", async () => {
  const { db } = tmpDb();
  for (const v of ["80-90", "abc", "24999-24100", "24100-70000", "24100", "24100-24199-24299", "-24100", "1023-1100"]) {
    await assert.rejects(allocatePorts(db, deps({ env: { ALIGN_LANE_PORTS: v } })), /ALIGN_LANE_PORTS must be a port range/, v);
  }
  // Empty means "not set".
  assert.deepEqual(await allocatePorts(db, deps({ env: { ALIGN_LANE_PORTS: "  " } })), { start: 24100, end: 24109 });
});

test("allocatePorts with an asked-for range checks bounds, 3100, live lanes and busy ports", async () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a", port_start: 24100, port_end: 24109 });
  const ports = fakeProbe([24205]);
  await assert.rejects(allocatePorts(db, deps({ ports }), { start: 3095, end: 3104 }), /include port 3100, which Align never gives to a lane/);
  assert.deepEqual(ports.asked, [], "a range with a reserved port is refused before any probe");
  await assert.rejects(allocatePorts(db, deps({ ports }), { start: 24105, end: 24114 }), /overlap lane ln_relay-a \(ports 24100-24109\)/);
  await assert.rejects(allocatePorts(db, deps({ ports }), { start: 24200, end: 24209 }), /Port 24205 is in use/);
  for (const bad of [{ start: 80, end: 90 }, { start: 24110, end: 24100 }, { start: 24100.5, end: 24110 }, { start: 65530, end: 65536 }, { start: Number.NaN, end: 24110 }]) {
    await assert.rejects(allocatePorts(db, deps({ ports }), bad), /whole numbers from 1024 to 65535/, JSON.stringify(bad));
  }
  await assert.rejects(allocatePorts(db, deps({ ports }), { start: 25000, end: 25100 }), /at most 100 ports/);
  assert.deepEqual(await allocatePorts(db, deps({ ports }), { start: 24300, end: 24300 }), { start: 24300, end: 24300 });
  assert.deepEqual(await allocatePorts(db, deps({ ports }), { start: 24210, end: 24219 }), { start: 24210, end: 24219 });
});

test("allocatePorts probes the ten ports of a block at the same time, not one after another", async () => {
  const { db } = tmpDb();
  let inFlight = 0;
  let most = 0;
  const asked: number[] = [];
  const ports: PortProbe = {
    free(port) {
      asked.push(port);
      inFlight++;
      most = Math.max(most, inFlight);
      return Promise.resolve().then(() => {
        inFlight--;
        return port !== 24103 && port !== 24104;
      });
    },
  };
  assert.deepEqual(await allocatePorts(db, deps({ ports })), { start: 24110, end: 24119 });
  assert.equal(most, 10, "a whole block is asked before any answer comes back");
  assert.equal(asked.length, 20);
  // An asked-for range is probed the same way and names its lowest busy port.
  most = 0;
  await assert.rejects(allocatePorts(db, deps({ ports }), { start: 24100, end: 24129 }), /^Error: Port 24103 is in use by another program\.$/);
  assert.equal(most, 10);
});

test("a probe that throws counts as busy", async () => {
  const { db } = tmpDb();
  const ports: PortProbe = { async free(p) { if (p === 24100) throw new Error("synthetic probe failure"); return true; } };
  assert.deepEqual(await allocatePorts(db, deps({ ports })), { start: 24110, end: 24119 });
});

test("every block allocatePorts returns passes the lanes CHECK on insert", async () => {
  const { db } = tmpDb();
  const envs = [{}, { ALIGN_LANE_PORTS: "1024-1033" }, { ALIGN_LANE_PORTS: "65526-65535" }, { ALIGN_LANE_PORTS: "3090-3099" }, { ALIGN_LANE_PORTS: "3095-3125" }];
  let k = 0;
  for (const env of envs) {
    const got = await allocatePorts(db, deps({ env }));
    assert.ok(RESERVED_PORTS.every((p) => p < got.start || p > got.end));
    seedLane(db, { name: `blk-${k++}`, port_start: got.start, port_end: got.end });
  }
  // The CHECK is real: a block holding 3100 cannot be stored.
  assert.throws(() => seedLane(db, { name: "bad-3100", port_start: 3095, port_end: 3104 }), /CHECK constraint failed/);
  // And each live lane now holds its block, so the same pool moves on.
  assert.deepEqual(await allocatePorts(db, deps({ env: { ALIGN_LANE_PORTS: "3095-3125" } })), { start: 3115, end: 3124 });
});

// ---------------------------------------------------------------------------------------------------------------------
// Leases

/** relay-a leases src/relay/** (worker: Codex), ui-b leases src/ui/** (worker: Claude Code). */
function leasedRepo(): Db {
  const { db } = tmpDb();
  seedMission(db);
  seedLane(db, { name: "relay-a", globs: ["src/relay/**"], owner_session_id: "ses_relay", owner_harness: "codex" });
  seedLane(db, { name: "ui-b", globs: ["src/ui/**", "docs/ui.md"], owner_session_id: "ses_ui", owner_harness: "claude-code", port_start: 24110, port_end: 24119 });
  return db;
}

test("ui-b editing a file relay-a leases gets the exact denial naming ln_relay-a and its worker", () => {
  const db = leasedRepo();
  const c = leaseConflict(db, { cwd: WT_B, target: "src/relay/x.ts", session_id: "ses_ui" }, "linux");
  assert.ok(c);
  assert.equal(c.lane.lane_id, "ln_relay-a");
  assert.equal(c.rel, "src/relay/x.ts");
  assert.equal(leaseDenial(c), "File `src/relay/x.ts` is leased by lane `ln_relay-a` (Codex). Work on your leased files or request handoff.");
  // The same file named by its absolute path in ui-b's folder.
  assert.equal(leaseConflict(db, { cwd: WT_B, target: `${WT_B}/src/relay/deep/y.ts`, session_id: "ses_ui" }, "linux")?.lane.lane_id, "ln_relay-a");
  // And relay-a editing ui-b's leased file names ui-b and Claude Code.
  const back = leaseConflict(db, { cwd: WT_A, target: "docs/ui.md", session_id: "ses_relay" }, "linux");
  assert.equal(back && leaseDenial(back), "File `docs/ui.md` is leased by lane `ln_ui-b` (Claude Code). Work on your leased files or request handoff.");
});

test("a lane editing its own leased files and anyone editing unleased files is allowed", () => {
  const db = leasedRepo();
  assert.equal(leaseConflict(db, { cwd: WT_A, target: "src/relay/x.ts", session_id: "ses_relay" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: `${WT_A}/src`, target: "relay/x.ts", session_id: "ses_relay" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: WT_A, target: `${WT_A}/src/relay/x.ts`, session_id: "ses_other" }, "linux"), null, "any session working in the lane folder");
  assert.equal(leaseConflict(db, { cwd: WT_B, target: "README.md", session_id: "ses_ui" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: REPO, target: "src/core/z.ts", session_id: "ses_main" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: WT_B, target: "src/relayed/x.ts", session_id: "ses_ui" }, "linux"), null, "a glob is not a text prefix");
  // Outside every lane folder and repository: nothing to check.
  assert.equal(leaseConflict(db, { cwd: "/synthetic/elsewhere", target: "src/relay/x.ts", session_id: "s" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: "/synthetic/relay-refactor-old", target: "src/relay/x.ts", session_id: "s" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: `${REPO}.worktrees/relay-ab`, target: "src/relay/x.ts", session_id: "s" }, "linux"), null, "relay-ab is not inside relay-a");
  // A relative target with no working folder cannot be placed.
  assert.equal(leaseConflict(db, { cwd: null, target: "src/relay/x.ts", session_id: "s" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: WT_B, target: "", session_id: "s" }, "linux"), null);
  // The folder itself is not a file of the lease.
  assert.equal(leaseConflict(db, { cwd: REPO, target: REPO, session_id: "s" }, "linux"), null);
});

test("the main worktree is denied a leased file", () => {
  const db = leasedRepo();
  const c = leaseConflict(db, { cwd: REPO, target: "src/relay/x.ts", session_id: "ses_main" }, "linux");
  assert.equal(c && leaseDenial(c), "File `src/relay/x.ts` is leased by lane `ln_relay-a` (Codex). Work on your leased files or request handoff.");
  assert.equal(leaseConflict(db, { cwd: "/synthetic", target: "relay-refactor/src/ui/a.tsx", session_id: "ses_main" }, "linux")?.lane.lane_id, "ln_ui-b");
  // A session that owns relay-a but works in the main checkout is still kept off relay-a's files there.
  assert.equal(leaseConflict(db, { cwd: REPO, target: "src/relay/x.ts", session_id: "ses_relay" }, "linux")?.lane.lane_id, "ln_relay-a");
});

test("another lane's worker cannot edit leased files inside the leasing lane's own folder; the owner can from anywhere", () => {
  const db = leasedRepo();
  assert.equal(leaseConflict(db, { cwd: WT_B, target: `${WT_A}/src/relay/x.ts`, session_id: "ses_ui" }, "linux")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: WT_B, target: "../relay-a/src/relay/x.ts", session_id: "ses_ui" }, "linux")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: REPO, target: `${WT_A}/src/relay/x.ts`, session_id: "ses_relay" }, "linux"), null, "the owner session");
  assert.equal(leaseConflict(db, { cwd: null, target: `${WT_A}/src/relay/x.ts`, session_id: "ses_relay" }, "linux"), null, "the owner session with no cwd");
  // Unleased files in another lane's folder are not a lease matter.
  assert.equal(leaseConflict(db, { cwd: WT_B, target: `${WT_A}/README.md`, session_id: "ses_ui" }, "linux"), null);
});

test("a lane with no worker yet is named as such, and dot files fall under a ** lease", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a", globs: ["src/relay/**", "config/*.json"] });
  const c = leaseConflict(db, { cwd: REPO, target: "src/relay/x.ts", session_id: "s" }, "linux");
  assert.equal(c && leaseDenial(c), "File `src/relay/x.ts` is leased by lane `ln_relay-a` (no worker yet). Work on your leased files or request handoff.");
  assert.equal(leaseConflict(db, { cwd: REPO, target: "src/relay/.env", session_id: "s" }, "linux")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: REPO, target: "src/relay/.cache/a.ts", session_id: "s" }, "linux")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: REPO, target: "config/app.json", session_id: "s" }, "linux")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: REPO, target: "config/deep/app.json", session_id: "s" }, "linux"), null, "* stays inside one folder");
  assert.equal(leaseConflict(db, { cwd: REPO, target: ".github/workflows/ci.yml", session_id: "s" }, "linux"), null);
});

test("a lease on a dot folder covers the dot files inside it", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a", globs: [".github/**", "src/.config/**", "**/.env.local"], owner_harness: "codex" });
  const deny = (target: string) => {
    const c = leaseConflict(db, { cwd: REPO, target, session_id: "ses_main" }, "linux");
    return c && leaseDenial(c);
  };
  for (const target of [".github/.keep", ".github/workflows/.cache/x.yml", ".github/workflows/ci.yml", "src/.config/.env", "src/.config/a/.b/c", "pkg/web/.env.local", ".env.local"]) {
    assert.equal(deny(target), `File \`${target}\` is leased by lane \`ln_relay-a\` (Codex). Work on your leased files or request handoff.`, target);
  }
  for (const target of [".gitignore", ".githubx/.keep", "src/config/.env", "src/.configx/.env", "pkg/web/.env"]) assert.equal(deny(target), null, target);
  // darwin folds case on both sides, marks included.
  assert.equal(leaseConflict(db, { cwd: REPO, target: ".GitHub/.Keep", session_id: "s" }, "darwin")?.lane.lane_id, "ln_relay-a");
});

test("lease denial labels: every harness, aliases, and an unknown harness kept plain", () => {
  const lane = (owner_harness: string | null): LaneRow => ({
    lane_id: "ln_relay-a", mission_id: "ms_0123456789abcdef", repo_root: REPO, worktree_path: WT_A, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: "[]", owner_session_id: null, owner_harness, status: "active", created_at: MC_T0, updated_at: MC_T0,
  });
  const label = (h: string | null) => /\(([^)]*)\)\. Work/.exec(leaseDenial({ lane: lane(h), rel: "src/relay/x.ts" }))?.[1];
  const expected: [string | null, string][] = [
    ["claude-code", "Claude Code"], ["claude", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["cursor", "Cursor"],
    ["gemini-cli", "Gemini CLI"], ["gemini", "Gemini CLI"], ["opencode", "OpenCode"], [null, "no worker yet"], ["", "no worker yet"],
    ["synthetic-harness", "synthetic-harness"], ["(`)", "another worker"],
  ];
  for (const [h, want] of expected) assert.equal(label(h), want, String(h));
  // A path with a line break stays on one line.
  assert.equal(leaseDenial({ lane: lane("codex"), rel: "src/relay/a\nb.ts" }), "File `src/relay/a?b.ts` is leased by lane `ln_relay-a` (Codex). Work on your leased files or request handoff.");
  assert.doesNotMatch(leaseDenial({ lane: lane("codex"), rel: "x" }), /[\u2013\u2014]/);
});

test("darwin folds letter case on both sides; linux does not", () => {
  const db = leasedRepo();
  const hit = leaseConflict(db, { cwd: WT_B, target: "SRC/Relay/X.ts", session_id: "ses_ui" }, "darwin");
  assert.equal(hit?.lane.lane_id, "ln_relay-a");
  assert.equal(hit?.rel, "SRC/Relay/X.ts", "the denial shows the path as written");
  assert.equal(leaseConflict(db, { cwd: "/Synthetic/Relay-Refactor.worktrees/UI-B", target: "src/relay/x.ts", session_id: "ses_ui" }, "darwin")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: "/SYNTHETIC/RELAY-REFACTOR.worktrees/RELAY-A", target: "src/relay/x.ts", session_id: "ses_other" }, "darwin"), null, "own lane under another case");
  assert.equal(leaseConflict(db, { cwd: WT_B, target: "SRC/Relay/X.ts", session_id: "ses_ui" }, "linux"), null);
  assert.equal(leaseConflict(db, { cwd: "/Synthetic/Relay-Refactor.worktrees/UI-B", target: "src/relay/x.ts", session_id: "ses_ui" }, "linux"), null);
});

test("win32: backslash and forward-slash paths, drive letters and case all match", () => {
  const { db } = tmpDb();
  const root = "C:\\synthetic\\relay-refactor";
  seedLane(db, { name: "relay-a", repo_root: root, worktree_path: `${root}.worktrees\\relay-a`, globs: ["src/relay/**"], owner_harness: "cursor" });
  seedLane(db, { name: "ui-b", repo_root: root, worktree_path: `${root}.worktrees\\ui-b`, globs: ["src\\ui\\**"], port_start: 24110, port_end: 24119 });
  const fromB = leaseConflict(db, { cwd: `${root}.worktrees\\ui-b`, target: "src\\relay\\x.ts", session_id: "s" }, "win32");
  assert.equal(fromB && leaseDenial(fromB), "File `src/relay/x.ts` is leased by lane `ln_relay-a` (Cursor). Work on your leased files or request handoff.");
  assert.equal(leaseConflict(db, { cwd: root, target: "c:\\SYNTHETIC\\relay-refactor\\src\\Relay\\x.ts", session_id: "s" }, "win32")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: root, target: "C:/synthetic/relay-refactor/src/relay/x.ts", session_id: "s" }, "win32")?.lane.lane_id, "ln_relay-a");
  assert.equal(leaseConflict(db, { cwd: root, target: "\\synthetic\\relay-refactor\\src\\relay\\x.ts", session_id: "s" }, "win32")?.lane.lane_id, "ln_relay-a", "a path with no drive is on the cwd's drive");
  assert.equal(leaseConflict(db, { cwd: root, target: "src/ui/a.tsx", session_id: "s" }, "win32")?.lane.lane_id, "ln_ui-b", "a backslash glob is read with / separators");
  assert.equal(leaseConflict(db, { cwd: `${root}.worktrees\\relay-a`, target: "src\\relay\\x.ts", session_id: "s" }, "win32"), null, "own lane");
  assert.equal(leaseConflict(db, { cwd: "D:\\synthetic\\relay-refactor", target: "src\\relay\\x.ts", session_id: "s" }, "win32"), null, "another drive");
  // Read with POSIX rules, Windows paths are not absolute and nothing matches.
  assert.equal(leaseConflict(db, { cwd: `${root}.worktrees\\ui-b`, target: "src\\relay\\x.ts", session_id: "s" }, "linux"), null);
});

test("win32: drive-relative, extended-length, device, UNC and Git Bash paths are placed where Windows writes them", () => {
  const { db } = tmpDb();
  const root = "C:\\synthetic\\relay-refactor";
  seedLane(db, { name: "relay-a", repo_root: root, worktree_path: `${root}.worktrees\\relay-a`, globs: ["src/relay/**"], owner_harness: "cursor" });
  seedLane(db, { name: "ui-b", repo_root: root, worktree_path: `${root}.worktrees\\ui-b`, port_start: 24110, port_end: 24119 });
  const unc = "\\\\server\\share\\relay-refactor";
  seedLane(db, { name: "unc-c", repo_root: unc, worktree_path: `${unc}.worktrees\\unc-c`, globs: ["src/relay/**"], port_start: 24120, port_end: 24129 });
  const leaser = (cwd: string, target: string): string | null => leaseConflict(db, { cwd, target, session_id: "s" }, "win32")?.lane.lane_id ?? null;
  const fromB = `${root}.worktrees\\ui-b`;
  for (const target of [
    "C:src\\relay\\x.ts", "c:src/relay/x.ts",
    "\\\\?\\C:\\synthetic\\relay-refactor\\src\\relay\\x.ts", "//?/C:/synthetic/relay-refactor/src/relay/x.ts", "\\\\.\\C:\\synthetic\\relay-refactor\\src\\relay\\x.ts",
    "/c/synthetic/relay-refactor/src/relay/x.ts", "/cygdrive/c/synthetic/relay-refactor/src/relay/x.ts",
  ]) {
    assert.equal(leaser(root, target), "ln_relay-a", `main worktree: ${target}`);
  }
  assert.equal(leaser(fromB, "C:src\\relay\\x.ts"), "ln_relay-a", "drive-relative from ui-b is ui-b's own src/relay/x.ts, still leased");
  assert.equal(leaser(fromB, "/c/synthetic/relay-refactor.worktrees/ui-b/src/relay/x.ts"), "ln_relay-a");
  assert.equal(leaser(root, "D:src\\relay\\x.ts"), null, "another drive's working folder is unknown, so the path cannot be placed");
  assert.equal(leaser(root, "\\\\?\\UNC\\server\\share\\relay-refactor\\src\\relay\\x.ts"), "ln_unc-c");
  assert.equal(leaser(`${root}.worktrees\\relay-a`, "/c/synthetic/relay-refactor.worktrees/relay-a/src/relay/x.ts"), null, "own lane, written the Git Bash way");
  assert.equal(laneForPath(db, "\\\\?\\C:\\synthetic\\relay-refactor.worktrees\\relay-a\\src\\x.ts", "win32")?.lane_id, "ln_relay-a");
  // On linux and darwin these are plain relative or absolute names, read as written.
  assert.equal(leaseConflict(db, { cwd: "/synthetic/relay-refactor", target: "/c/synthetic/relay-refactor/src/relay/x.ts", session_id: "s" }, "linux"), null);
});

test("landed and abandoned lanes hold no lease, and lanes of another repository do not count", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", globs: ["src/old/**"], status: "landed" });
  seedLane(db, { name: "gone-d", lane_id: "ln_gone-d.mf00002", globs: ["src/gone/**"], status: "abandoned" });
  seedLane(db, { name: "other-e", repo_root: "/synthetic/other-repo", globs: ["src/relay/**"] });
  seedLane(db, { name: "ver-f", globs: ["src/verified/**"], status: "verified" });
  for (const target of ["src/old/a.ts", "src/gone/a.ts", "src/relay/x.ts"]) {
    assert.equal(leaseConflict(db, { cwd: REPO, target, session_id: "s" }, "linux"), null, target);
  }
  assert.equal(leaseConflict(db, { cwd: "/synthetic/other-repo", target: "src/relay/x.ts", session_id: "s" }, "linux")?.lane.lane_id, "ln_other-e");
  assert.equal(leaseConflict(db, { cwd: REPO, target: "src/verified/a.ts", session_id: "s" }, "linux")?.lane.lane_id, "ln_ver-f", "a verified lane still holds its lease");
});

test("a lane whose globs change is read again, and the check writes nothing", () => {
  const db = leasedRepo();
  const ask = (target: string) => leaseConflict(db, { cwd: WT_B, target, session_id: "ses_ui" }, "linux")?.lane.lane_id ?? null;
  const before = totalChanges(db);
  assert.equal(ask("src/relay/x.ts"), "ln_relay-a");
  assert.equal(ask("src/relay/x.ts"), "ln_relay-a");
  assert.equal(totalChanges(db), before, "the hook path writes nothing");

  db.prepare("UPDATE lanes SET leased_globs_json = ?, updated_at = updated_at + 1 WHERE lane_id = 'ln_relay-a'").run(JSON.stringify(["src/relay/core/**"]));
  assert.equal(ask("src/relay/x.ts"), null);
  assert.equal(ask("src/relay/core/a.ts"), "ln_relay-a");
  // A change that did not move updated_at is still seen (the stored text is compared too).
  db.prepare("UPDATE lanes SET leased_globs_json = ? WHERE lane_id = 'ln_relay-a'").run(JSON.stringify(["src/relay/**"]));
  assert.equal(ask("src/relay/x.ts"), "ln_relay-a");
  // A broken value holds no lease.
  db.prepare("UPDATE lanes SET leased_globs_json = 'not json', updated_at = updated_at + 1 WHERE lane_id = 'ln_relay-a'").run();
  assert.equal(ask("src/relay/x.ts"), null);
});

test("identical lane ids and times in two ledgers give each ledger its own leases", () => {
  const one = tmpDb().db;
  const two = tmpDb().db;
  seedLane(one, { name: "relay-a", globs: ["src/relay/**"], created_at: MC_T0, updated_at: MC_T0 });
  seedLane(two, { name: "relay-a", globs: ["src/ui/**"], created_at: MC_T0, updated_at: MC_T0 });
  const ask = (db: Db, target: string) => leaseConflict(db, { cwd: REPO, target, session_id: "s" }, "linux")?.lane.lane_id ?? null;
  assert.equal(ask(one, "src/relay/x.ts"), "ln_relay-a");
  assert.equal(ask(two, "src/relay/x.ts"), null);
  assert.equal(ask(two, "src/ui/x.ts"), "ln_relay-a");
  assert.equal(ask(one, "src/ui/x.ts"), null);
});

// ---------------------------------------------------------------------------------------------------------------------
// Lookup, owners, delegate

test("laneForPath finds the live lane whose folder holds a path", () => {
  const db = leasedRepo();
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", status: "landed" });
  assert.equal(laneForPath(db, `${WT_A}/src/relay/x.ts`, "linux")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(db, WT_A, "linux")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(db, `${WT_A}/`, "linux")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(db, `${WT_B}/src/../README.md`, "linux")?.lane_id, "ln_ui-b");
  assert.equal(laneForPath(db, `${REPO}/src/relay/x.ts`, "linux"), null, "the main worktree is no lane");
  assert.equal(laneForPath(db, `${REPO}.worktrees/relay-ab/x.ts`, "linux"), null);
  assert.equal(laneForPath(db, `${REPO}.worktrees/old-c/x.ts`, "linux"), null, "a landed lane");
  assert.equal(laneForPath(db, "src/relay/x.ts", "linux"), null, "a relative path");
  assert.equal(laneForPath(db, "", "linux"), null);
  assert.equal(laneForPath(db, "/Synthetic/Relay-Refactor.worktrees/Relay-A/x.ts", "darwin")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(db, "/Synthetic/Relay-Refactor.worktrees/Relay-A/x.ts", "linux"), null);
  // Nested folders: the deepest lane wins.
  seedLane(db, { name: "inner-g", worktree_path: `${WT_A}/vendor/inner`, port_start: 24120, port_end: 24129 });
  assert.equal(laneForPath(db, `${WT_A}/vendor/inner/a.ts`, "linux")?.lane_id, "ln_inner-g");

  const { db: win } = tmpDb();
  seedLane(win, { name: "relay-a", repo_root: "C:\\synthetic\\relay-refactor", worktree_path: "C:\\synthetic\\relay-refactor.worktrees\\relay-a" });
  assert.equal(laneForPath(win, "c:/SYNTHETIC/relay-refactor.worktrees/relay-a/src/x.ts", "win32")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(win, "C:\\synthetic\\relay-refactor.worktrees\\relay-a\\src\\x.ts", "win32")?.lane_id, "ln_relay-a");
  assert.equal(laneForPath(win, "C:\\synthetic\\relay-refactor\\src\\x.ts", "win32"), null);
});

test("listLanes filters by repository and live status, oldest first", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a" });
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", status: "landed" });
  seedLane(db, { name: "ui-b", status: "verified" });
  seedLane(db, { name: "other-e", repo_root: "/synthetic/other-repo" });
  assert.deepEqual(listLanes(db, {}).map((l) => l.lane_id), ["ln_relay-a", "ln_old-c.mf00001", "ln_ui-b", "ln_other-e"]);
  assert.deepEqual(listLanes(db, { live_only: true }).map((l) => l.lane_id), ["ln_relay-a", "ln_ui-b", "ln_other-e"]);
  assert.deepEqual(listLanes(db, { repo_root: REPO, live_only: true }).map((l) => l.lane_id), ["ln_relay-a", "ln_ui-b"]);
  assert.deepEqual(listLanes(db, { repo_root: "/synthetic/none" }), []);
  const row = listLanes(db, { repo_root: "/synthetic/other-repo" })[0];
  assert.equal(row.worktree_path, "/synthetic/other-repo.worktrees/other-e");
  assert.equal(typeof row.port_start, "number");
});

test("claimLaneOwner sets the owner of the lane a session starts in, once", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a" });
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", status: "abandoned" });
  claimLaneOwner(db, "ses_one", "claude-code", `${WT_A}/src`, MC_T0 + 5);
  let row = rowOf(db, "ln_relay-a");
  assert.equal(row?.owner_session_id, "ses_one");
  assert.equal(row?.owner_harness, "claude-code");
  assert.equal(row?.updated_at, MC_T0 + 5);
  claimLaneOwner(db, "ses_two", "codex", WT_A, MC_T0 + 9);
  row = rowOf(db, "ln_relay-a");
  assert.equal(row?.owner_session_id, "ses_one", "the first owner stays");
  assert.equal(row?.owner_harness, "claude-code");
  assert.equal(row?.updated_at, MC_T0 + 5);
  const before = totalChanges(db);
  claimLaneOwner(db, "ses_three", "codex", null, MC_T0 + 9);
  claimLaneOwner(db, "ses_three", "codex", REPO, MC_T0 + 9);
  claimLaneOwner(db, "ses_three", "codex", `${REPO}.worktrees/old-c`, MC_T0 + 9);
  claimLaneOwner(db, "", "codex", WT_A, MC_T0 + 9);
  assert.equal(totalChanges(db), before, "no lane, a finished lane or no session: nothing written");
  assert.equal(rowOf(db, "ln_old-c.mf00001")?.owner_session_id, null);
});

test("claimLaneOwner gives a lane reserved for a delegate to the session that starts there", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "dl-0123abcd", owner_harness: "codex" });
  claimLaneOwner(db, "ses_worker", "codex", `${REPO}.worktrees/dl-0123abcd`, MC_T0 + 1);
  assert.equal(rowOf(db, "ln_dl-0123abcd")?.owner_session_id, "ses_worker");
  assert.equal(rowOf(db, "ln_dl-0123abcd")?.owner_harness, "codex");
});

test("claimLaneOwner: a session of another harness in a reserved lane becomes its owner and its harness replaces the reserved one", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "dl-0123abcd", owner_harness: "codex" });
  claimLaneOwner(db, "ses_other", "claude-code", `${REPO}.worktrees/dl-0123abcd/src`, MC_T0 + 3);
  const row = rowOf(db, "ln_dl-0123abcd");
  assert.equal(row?.owner_session_id, "ses_other");
  assert.equal(row?.owner_harness, "claude-code");
  assert.equal(row?.updated_at, MC_T0 + 3);
  // A session whose harness is not known keeps the stored harness.
  seedLane(db, { name: "dl-4567cdef", owner_harness: "codex" });
  claimLaneOwner(db, "ses_unknown", "", `${REPO}.worktrees/dl-4567cdef`, MC_T0 + 4);
  assert.equal(rowOf(db, "ln_dl-4567cdef")?.owner_session_id, "ses_unknown");
  assert.equal(rowOf(db, "ln_dl-4567cdef")?.owner_harness, "codex");
  seedLane(db, { name: "plain-e" });
  claimLaneOwner(db, "ses_plain", "", `${REPO}.worktrees/plain-e`, MC_T0 + 5);
  assert.equal(rowOf(db, "ln_plain-e")?.owner_harness, null);
});

test("claimLaneForDelegate takes one free active lane of the mission per call, then returns null", () => {
  const { db } = tmpDb();
  const mission = String(seedMission(db).mission_id);
  const other = String(seedMission(db, { title: "ui-refresh" }).mission_id);
  seedLane(db, { name: "free-a", mission_id: mission });
  seedLane(db, { name: "owned-b", mission_id: mission, owner_session_id: "ses_b", owner_harness: "claude-code" });
  seedLane(db, { name: "verified-c", mission_id: mission, status: "verified" });
  seedLane(db, { name: "reserved-d", mission_id: mission, owner_harness: "codex" });
  seedLane(db, { name: "landed-e", lane_id: "ln_landed-e.mf00001", mission_id: mission, status: "landed" });
  seedLane(db, { name: "free-f", mission_id: mission });
  seedLane(db, { name: "other-g", mission_id: other });

  const first = claimLaneForDelegate(db, mission, "codex", MC_T0 + 100);
  assert.equal(first?.lane_id, "ln_free-a");
  assert.equal(first?.owner_harness, "codex");
  assert.equal(first?.owner_session_id, null);
  assert.equal(first?.updated_at, MC_T0 + 100);
  assert.equal(rowOf(db, "ln_free-a")?.owner_harness, "codex");
  assert.equal(claimLaneForDelegate(db, mission, "claude-code", MC_T0 + 101)?.lane_id, "ln_free-f");
  assert.equal(claimLaneForDelegate(db, mission, "codex", MC_T0 + 102), null);
  assert.equal(rowOf(db, "ln_verified-c")?.owner_harness, null, "a verified lane is never handed out");
  assert.equal(claimLaneForDelegate(db, other, "codex", MC_T0 + 103)?.lane_id, "ln_other-g");
  assert.equal(claimLaneForDelegate(db, "ms_ffffffffffffffff", "codex", MC_T0), null);
  assert.equal(claimLaneForDelegate(db, "", "codex", MC_T0), null);
  assert.equal(claimLaneForDelegate(db, mission, "", MC_T0), null);
});

// ---------------------------------------------------------------------------------------------------------------------
// Drop (fake git)

/** A real folder for the lane, so dropLane takes the remove path. */
function laneOnDisk(db: Db, over: Partial<LaneRow> & { name?: string } = {}): LaneRow {
  const repo = path.join(tmpDir("align-mc-lanes-"), "relay-refactor");
  const name = over.name ?? "relay-a";
  const wt = worktreeFor(repo, name);
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  return seedLane(db, { name, repo_root: repo, worktree_path: wt, ...over });
}

test("dropLane removes the worktree without --force, keeps the branch, and retires the id so the name is free", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db, { owner_session_id: "ses_relay", owner_harness: "codex" });
  const git = fakeGit();
  assert.deepEqual(await dropLane(db, deps({ git, now: () => MC_T0 + 42 }), lane, { force: false }), { ok: true });
  assert.deepEqual(git.calls, [{ args: ["worktree", "remove", lane.worktree_path], cwd: lane.repo_root }]);
  assert.ok(!git.calls.some((c) => c.args.includes("branch")), "the branch is kept");
  assert.equal(rowOf(db, "ln_relay-a"), undefined);
  const retired = `ln_relay-a.${(MC_T0 + 42).toString(36)}`;
  const row = rowOf(db, retired);
  assert.equal(row?.status, "abandoned");
  assert.equal(row?.updated_at, MC_T0 + 42);
  assert.equal(row?.owner_session_id, "ses_relay");
  assert.match(retired, /^ln_relay-a\.[0-9a-z]+$/);
  // ln_relay-a, its folder and its ports can be used again.
  seedLane(db, { name: "relay-a", repo_root: lane.repo_root, worktree_path: lane.worktree_path });
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  assert.equal(leaseConflict(db, { cwd: lane.repo_root, target: "x", session_id: "s" }, "linux"), null);
});

test("dropLane passes --force only when asked", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db);
  const git = fakeGit();
  assert.deepEqual(await dropLane(db, deps({ git }), lane, { force: true }), { ok: true });
  assert.deepEqual(git.calls.map((c) => c.args), [["worktree", "remove", "--force", lane.worktree_path]]);
});

test("dropLane removes only its own record when the lane folder is already gone (never git worktree prune), even if that fails", async () => {
  const { db } = tmpDb();
  seedLane(db, { name: "relay-a", repo_root: "/synthetic/relay-refactor" });
  const git = fakeGit();
  assert.deepEqual(await dropLane(db, deps({ git, now: () => MC_T0 + 7 }), rowOf(db, "ln_relay-a") as LaneRow, { force: true }), { ok: true });
  assert.deepEqual(git.calls, [{ args: ["worktree", "remove", WT_A], cwd: "/synthetic/relay-refactor" }], "this lane's record only, no --force needed");
  assert.equal(rowOf(db, `ln_relay-a.${(MC_T0 + 7).toString(36)}`)?.status, "abandoned");

  // git had already forgotten the folder: nothing to report.
  seedLane(db, { name: "ui-b" });
  const forgotten = fakeGit(() => ({ code: 128, stderr: `fatal: '${WT_B}' is not a working tree\n` }));
  assert.deepEqual(await dropLane(db, deps({ git: forgotten }), rowOf(db, "ln_ui-b") as LaneRow, { force: false }), { ok: true });

  // git kept its record (a locked worktree): the lane is dropped and a note says how to remove the record.
  seedLane(db, { name: "relay-c" });
  const wtC = `${REPO}.worktrees/relay-c`;
  const locked = fakeGit(() => ({ code: 128, stderr: "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first\n" }));
  const kept = await dropLane(db, deps({ git: locked }), rowOf(db, "ln_relay-c") as LaneRow, { force: false });
  assert.deepEqual(kept, {
    ok: true,
    note: `The lane folder ${wtC} was already gone, but git still lists it (cannot remove a locked working tree;). To remove that record, run git -C ${REPO} worktree remove --force --force ${wtC}.`,
  });

  // git could not run in the repository folder: still dropped, with a plain note and no exec.ts wording.
  seedLane(db, { name: "relay-d" });
  const failing = fakeGit(() => ({ code: 126, stderr: "exec: git: working folder /synthetic/relay-refactor is not a folder" }));
  const gone = await dropLane(db, deps({ git: failing }), rowOf(db, "ln_relay-d") as LaneRow, { force: false });
  assert.ok(gone.ok && gone.note && /could not be opened/.test(gone.note) && !/exec:/.test(gone.note));
  assert.equal(listLanes(db, { live_only: true }).length, 0);
  for (const g of [git, forgotten, locked, failing]) assert.ok(!g.calls.some((c) => c.args.includes("prune")), "never prune");
});

test("dropLane reports git's refusal plainly and leaves the lane live", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db);
  const git = fakeGit(() => ({ code: 128, stderr: `fatal: '${lane.worktree_path}' contains modified or untracked files, use --force to delete it\n` }));
  const r = await dropLane(db, deps({ git }), lane, { force: false });
  assert.equal(r.ok, false);
  assert.ok(!r.ok);
  assert.match(r.reason, /^git could not remove the lane folder .+: '.+' contains modified or untracked files, use --force to delete it$/);
  assert.equal(r.next, "align lane drop relay-a --force (this deletes changes in the lane folder that were not committed)");
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");

  const forced = await dropLane(db, deps({ git }), lane, { force: true });
  assert.ok(!forced.ok);
  assert.match(forced.next, /^Close any program using .+, then run align lane drop relay-a --force again\.$/);

  const throwing: GitRunner = { async run() { throw new Error("synthetic spawn failure"); } };
  const thrown = await dropLane(db, deps({ git: throwing }), lane, { force: false });
  assert.ok(!thrown.ok);
  assert.match(thrown.reason, /synthetic spawn failure/);
  assert.equal(thrown.next, `Check the lane folder with git -C ${lane.repo_root} worktree list, then run align lane drop relay-a again.`);
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  for (const text of [r.reason, r.next, forced.reason, forced.next]) assert.doesNotMatch(text, /[\u2013\u2014]/);
});

test("dropLane offers --force only for changes not committed; other refusals get a step that can work", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db);
  const wt = lane.worktree_path;
  const repo = lane.repo_root;
  const result = async (code: number, stderr: string, force = false, platform: NodeJS.Platform = "linux") => {
    const r = await dropLane(db, deps({ git: fakeGit(() => ({ code, stderr })), platform }), lane, { force });
    assert.ok(!r.ok);
    return r;
  };
  const nextFor = async (code: number, stderr: string, force = false, platform: NodeJS.Platform = "linux") => (await result(code, stderr, force, platform)).next;
  const deleteIt = `Check that nothing in ${wt} is still needed, delete that folder yourself (if that is refused, make its files writable first: chmod -R u+w ${wt}), then run align lane drop relay-a again.`;
  const deleteItWin = `Check that nothing in ${wt} is still needed, delete that folder yourself (close any program using it first), then run align lane drop relay-a again.`;
  assert.equal(await nextFor(128, `fatal: cannot remove a locked working tree, lock reason: synthetic\nuse 'remove -f -f' to override or 'unlock' to unlock first\n`),
    `Run git -C ${repo} worktree unlock ${wt}, then run align lane drop relay-a again.`);
  // A delete that failed partway: git has already let go of the folder, so removing again can never work.
  assert.equal(await nextFor(255, `error: failed to delete '${wt}': Permission denied\n`), deleteIt);
  assert.equal(await nextFor(255, `error: failed to delete '${wt}': Permission denied\n`, false, "win32"), deleteItWin);
  assert.equal(await nextFor(255, `error: failed to delete '${wt}': Directory not empty\n`, true), deleteIt, "no --force needed once the folder is gone");
  assert.equal(await nextFor(128, `fatal: '${wt}' is not a working tree\n`), deleteIt);
  assert.equal(await nextFor(128, `fatal: validation failed, cannot remove working tree: '${wt}/.git' does not exist\n`), deleteIt);
  const notTracked = await result(128, `fatal: '${wt}' is not a working tree\n`);
  assert.equal(notTracked.reason, `git no longer tracks the lane folder ${wt} (an earlier removal may have stopped partway), but the folder is still there.`);
  // Stopped by the 30 s limit while deleting.
  const slow = await result(124, "git did not finish within 30 s and was stopped.\n");
  assert.equal(slow.reason, `git did not finish removing the lane folder ${wt} within 30 s and was stopped; the folder may be partly deleted.`);
  assert.equal(slow.next, deleteIt);
  // Permission problems outside a delete: a read-only file on linux and darwin, a program holding a file on win32.
  assert.equal(await nextFor(128, "fatal: unable to open: Permission denied\n"), `Make the files in ${wt} writable (chmod -R u+w ${wt}), then run align lane drop relay-a again.`);
  assert.equal(await nextFor(128, "fatal: unable to open: Permission denied\n", false, "darwin"), `Make the files in ${wt} writable (chmod -R u+w ${wt}), then run align lane drop relay-a again.`);
  assert.equal(await nextFor(128, "fatal: unable to open: Access is denied\n", false, "win32"), `Close any program using ${wt}, then run align lane drop relay-a again.`);
  assert.equal(await nextFor(128, "fatal: unable to open: Resource busy\n"), `Close any program using ${wt}, then run align lane drop relay-a again.`);
  // git missing or not started: plain reasons, never exec.ts's own "exec: git: ENOENT" line.
  const missing = await result(127, "exec: git: ENOENT (program not found)\n");
  assert.equal(missing.reason, `git was not found on this computer, so the lane folder ${wt} was not removed.`);
  assert.equal(missing.next, "Install git, or put it on PATH, then run align lane drop relay-a again.");
  const stuck = await result(126, "exec: git: EACCES (program could not be started)\n");
  assert.equal(stuck.reason, `Align could not start git in ${repo}, so the lane folder ${wt} was not removed.`);
  assert.equal(stuck.next, `Check that ${repo} is a folder you can open, then run align lane drop relay-a again.`);
  for (const r of [missing, stuck]) assert.doesNotMatch(`${r.reason} ${r.next}`, /exec:|ENOENT|EACCES/);
  for (const stderr of ["Permission denied", "is not a working tree", "locked working tree"]) assert.doesNotMatch(await nextFor(128, stderr), /--force/, stderr);
  // Submodules checked out in the lane: git removes such a worktree only with --force, which deletes them too.
  const sub = "fatal: working trees containing submodules cannot be moved or removed\n";
  assert.equal(await nextFor(128, sub), "align lane drop relay-a --force (this also deletes the submodule folders checked out in the lane, with any changes in them that were not committed or pushed)");
  assert.equal(await nextFor(128, sub, true), deleteIt, "with --force already given, the step is to delete the folder");
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
});

test("dropLane quotes folder paths with spaces in the commands it suggests, for the platform's shell", async () => {
  const { db } = tmpDb();
  const repo = path.join(tmpDir("align-mc-lanes-"), "relay refactor");
  const wt = worktreeFor(repo, "relay-a");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  const lane = seedLane(db, { name: "relay-a", repo_root: repo, worktree_path: wt });
  const locked = fakeGit(() => ({ code: 128, stderr: "fatal: cannot remove a locked working tree, lock reason: synthetic\n" }));
  const posix = await dropLane(db, deps({ git: locked }), lane, { force: false });
  assert.ok(!posix.ok);
  assert.equal(posix.next, `Run git -C '${repo}' worktree unlock '${wt}', then run align lane drop relay-a again.`);
  const win = await dropLane(db, deps({ git: locked, platform: "win32" }), lane, { force: false });
  assert.ok(!win.ok);
  assert.equal(win.next, `Run git -C '${repo}' worktree unlock '${wt}' in PowerShell, then run align lane drop relay-a again.`);
  const partly = await dropLane(db, deps({ git: fakeGit(() => ({ code: 255, stderr: `error: failed to delete '${wt}': Permission denied\n` })) }), lane, { force: false });
  assert.ok(!partly.ok);
  assert.match(partly.next, new RegExp(`chmod -R u\\+w '${wt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'\\)`));
  const quote = await dropLane(db, deps({ git: fakeGit(() => ({ code: 1, stderr: "synthetic\n" })) }), { ...lane }, { force: false });
  assert.ok(!quote.ok);
  assert.equal(quote.next, `Check the lane folder with git -C '${repo}' worktree list, then run align lane drop relay-a again.`);
});

test("dropLane quotes win32 paths for PowerShell: a comma, a dollar sign and a single quote stay literal", async () => {
  const { db } = tmpDb();
  const parent = tmpDir("align-mc-lanes-");
  const locked = fakeGit(() => ({ code: 128, stderr: "fatal: cannot remove a locked working tree, lock reason: synthetic\n" }));
  const cases: [string, string][] = [
    ["relay,refactor", "'"],
    ["relay$env:SYNTHETIC", "'"],
    ["relay's refactor", "''"],
  ];
  for (const [i, [base, quote]] of cases.entries()) {
    const repo = path.join(parent, `${i}`, base);
    const wt = worktreeFor(repo, "relay-a");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    const lane = seedLane(db, { name: `relay-${i}`, lane_id: `ln_relay-${i}`, repo_root: repo, worktree_path: wt });
    const r = await dropLane(db, deps({ git: locked, platform: "win32" }), lane, { force: false });
    assert.ok(!r.ok);
    const ps = (p: string) => `'${p.replace(/'/g, "''")}'`;
    assert.equal(r.next, `Run git -C ${ps(repo)} worktree unlock ${ps(wt)} in PowerShell, then run align lane drop relay-${i} again.`, base);
    assert.ok(r.next.includes(quote));
    assert.doesNotMatch(r.next, /"/, "never double quotes, where $ and ` expand");
  }
  // A plain path is given as it is, with no PowerShell note.
  const repo = path.join(parent, "plain", "relay-refactor");
  const wt = worktreeFor(repo, "plain-a");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  const plain = seedLane(db, { name: "plain-a", repo_root: repo, worktree_path: wt });
  const r = await dropLane(db, deps({ git: locked, platform: "win32" }), plain, { force: false });
  assert.ok(!r.ok);
  assert.equal(r.next, `Run git -C ${repo} worktree unlock ${wt}, then run align lane drop plain-a again.`);
});

test("dropLane gives the whole path in a command it suggests, and no command for a path with a control character", async () => {
  const { db } = tmpDb();
  const parent = tmpDir("align-mc-lanes-");
  const longRepo = path.join(parent, "x".repeat(150), "y".repeat(150), "relay-refactor");
  const wt = worktreeFor(longRepo, "relay-a");
  fs.mkdirSync(longRepo, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  const lane = seedLane(db, { name: "relay-a", repo_root: longRepo, worktree_path: wt });
  const locked = fakeGit(() => ({ code: 128, stderr: "fatal: cannot remove a locked working tree, lock reason: synthetic\n" }));
  const r = await dropLane(db, deps({ git: locked }), lane, { force: false });
  assert.ok(!r.ok);
  assert.equal(r.next, `Run git -C ${longRepo} worktree unlock ${wt}, then run align lane drop relay-a again.`, "a long path is never cut inside a command");
  const odd = path.join(parent, "relay\nrefactor");
  const oddWt = worktreeFor(odd, "ui-b");
  fs.mkdirSync(odd, { recursive: true });
  fs.mkdirSync(oddWt, { recursive: true });
  const oddLane = seedLane(db, { name: "ui-b", repo_root: odd, worktree_path: oddWt });
  const o = await dropLane(db, deps({ git: locked }), oddLane, { force: false });
  assert.ok(!o.ok);
  assert.doesNotMatch(o.next, /\n/, "the step stays on one line");
  assert.doesNotMatch(o.next, /git -C/, "no command that would break over lines");
  assert.match(o.next, /^Unlock the lane folder .+ with git worktree unlock, run in .+, then run align lane drop ui-b again\.$/);
  const perm = await dropLane(db, deps({ git: fakeGit(() => ({ code: 128, stderr: "fatal: unable to open: Permission denied\n" })) }), oddLane, { force: false });
  assert.ok(!perm.ok);
  assert.match(perm.next, /^Make the files in .+ writable, then run align lane drop ui-b again\.$/);
});

test("dropLane refuses, before running git, a lane whose repository folder is gone while its own folder is still there", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db);
  fs.rmSync(lane.repo_root, { recursive: true, force: true });
  const git = fakeGit();
  for (const force of [false, true]) {
    assert.deepEqual(await dropLane(db, deps({ git }), lane, { force }), {
      ok: false,
      reason: `The repository folder ${lane.repo_root} is gone or was moved, so git cannot remove this lane's folder.`,
      next: `Move the repository back, or delete ${lane.worktree_path} yourself, then run align lane drop relay-a again.`,
    });
  }
  assert.equal(git.calls.length, 0);
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  // After the person deletes the lane folder, the same drop goes through (the prune is best effort).
  fs.rmSync(lane.worktree_path, { recursive: true, force: true });
  assert.deepEqual(await dropLane(db, deps({ git, now: () => MC_T0 + 9 }), lane, { force: false }), { ok: true });
  assert.equal(rowOf(db, `ln_relay-a.${(MC_T0 + 9).toString(36)}`)?.status, "abandoned");
});

test("dropLane reports a lane that changed while git ran, and leaves the other change in place", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db);
  const racing = fakeGit(() => {
    db.prepare("UPDATE lanes SET lane_id = 'ln_relay-a.syn0001', status = 'abandoned', updated_at = ? WHERE lane_id = 'ln_relay-a'").run(MC_T0 + 50);
    return { code: 0 };
  });
  assert.deepEqual(await dropLane(db, deps({ git: racing, now: () => MC_T0 + 60 }), lane, { force: false }),
    { ok: false, reason: "Lane ln_relay-a changed while it was being dropped.", next: "align lane list --all" });
  assert.equal(rowOf(db, "ln_relay-a.syn0001")?.updated_at, MC_T0 + 50);
  assert.equal(listLanes(db, {}).length, 1);
});

test("dropLane refuses a lane that is not live and reads the row again instead of trusting the object", async () => {
  const { db } = tmpDb();
  seedLane(db, { name: "old-c", lane_id: "ln_old-c.mf00001", status: "landed" });
  const git = fakeGit();
  const r = await dropLane(db, deps({ git }), rowOf(db, "ln_old-c.mf00001") as LaneRow, { force: true });
  assert.deepEqual(r, { ok: false, reason: "Lane ln_old-c.mf00001 was already landed, so there is nothing to drop.", next: "align lane list --all" });
  seedLane(db, { name: "gone-d", lane_id: "ln_gone-d.mf00002", status: "abandoned" });
  assert.deepEqual(await dropLane(db, deps({ git }), rowOf(db, "ln_gone-d.mf00002") as LaneRow, { force: false }),
    { ok: false, reason: "Lane ln_gone-d.mf00002 was already dropped, so there is nothing to drop.", next: "align lane list --all" });
  const missing = await dropLane(db, deps({ git }), { ...(rowOf(db, "ln_old-c.mf00001") as LaneRow), lane_id: "ln_nope" }, { force: false });
  assert.deepEqual(missing, { ok: false, reason: "Lane ln_nope was not found; it may have been dropped already, so there is nothing to drop.", next: "align lane list --all" });
  assert.equal(git.calls.length, 0);

  // A stale object with another folder: the stored folder is the one removed.
  const lane = laneOnDisk(db, { name: "ui-b" });
  assert.deepEqual(await dropLane(db, deps({ git }), { ...lane, worktree_path: "/synthetic/somewhere-else" }, { force: false }), { ok: true });
  assert.deepEqual(git.calls.map((c) => c.args), [["worktree", "remove", lane.worktree_path]]);
});

test("dropping the same name twice in one millisecond still gives two retired ids of the same form", async () => {
  const { db } = tmpDb();
  const now = () => MC_T0;
  seedLane(db, { name: "relay-a" });
  assert.deepEqual(await dropLane(db, deps({ now }), rowOf(db, "ln_relay-a") as LaneRow, { force: false }), { ok: true });
  seedLane(db, { name: "relay-a" });
  assert.deepEqual(await dropLane(db, deps({ now }), rowOf(db, "ln_relay-a") as LaneRow, { force: false }), { ok: true });
  const ids = listLanes(db, {}).map((l) => l.lane_id).sort();
  assert.deepEqual(ids, [`ln_relay-a.${MC_T0.toString(36)}`, `ln_relay-a.${(MC_T0 + 1).toString(36)}`].sort());
});

// ---------------------------------------------------------------------------------------------------------------------
// Real adapters

function listenOn(host: string, port = 0): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(null));
    s.listen({ port, host }, () => resolve(s));
  });
}
const closeServer = (s: net.Server): Promise<void> => new Promise((resolve) => s.close(() => resolve()));
const portOf = (s: net.Server): number => (s.address() as net.AddressInfo).port;

test("nodePorts: a port this test listens on is busy, and free again after close", async () => {
  const server = await listenOn("127.0.0.1");
  assert.ok(server);
  const port = portOf(server);
  assert.notEqual(port, 3100);
  assert.equal(await nodePorts.free(port), false);
  await closeServer(server);
  assert.equal(await nodePorts.free(port), true);
});

test("nodePorts: a listener on ::1 only also makes the port busy (when this machine has ::1)", async (t) => {
  const server = await listenOn("::1");
  if (!server) {
    t.skip("no IPv6 loopback here");
    return;
  }
  const port = portOf(server);
  assert.equal(await nodePorts.free(port), false);
  await closeServer(server);
});

test("nodePorts: a port that accepts a connection is busy even when both listens work (a program on 0.0.0.0, which macOS and Windows allow beside a 127.0.0.1 listen)", async () => {
  // A program that accepts every connection stands in for one listening on every address.
  const accepting = net.createServer((c) => c.destroy());
  await new Promise<void>((resolve) => accepting.listen({ port: 0, host: "127.0.0.1" }, () => resolve()));
  const target = portOf(accepting);
  const spare = await listenOn("127.0.0.1");
  assert.ok(spare);
  const port = portOf(spare);
  await closeServer(spare);
  assert.notEqual(port, 3100);
  const realConnect = net.connect;
  let redirected = 0;
  (net as { connect: unknown }).connect = (opts: net.NetConnectOpts, ...rest: unknown[]) => {
    redirected++;
    return (realConnect as (...a: unknown[]) => net.Socket)({ ...(opts as object), port: target, host: "127.0.0.1" }, ...rest);
  };
  try {
    assert.equal(await nodePorts.free(port), false, "listening on the port works, but something accepts connections there");
    assert.ok(redirected > 0, "the connect step ran");
  } finally {
    (net as { connect: unknown }).connect = realConnect;
    await closeServer(accepting);
  }
  assert.equal(await nodePorts.free(port), true, "with nothing accepting, the same port is free");
});

test("nodePorts never probes port 3100 or a value that is not a port", async () => {
  const realCreate = net.createServer;
  const realConnect = net.connect;
  let touched = 0;
  (net as { createServer: unknown }).createServer = (...args: unknown[]) => {
    touched++;
    return (realCreate as (...a: unknown[]) => net.Server)(...args);
  };
  (net as { connect: unknown }).connect = (...args: unknown[]) => {
    touched++;
    return (realConnect as (...a: unknown[]) => net.Socket)(...args);
  };
  try {
    for (const p of [3100, 0, -1, 65536, 1.5, Number.NaN]) assert.equal(await nodePorts.free(p), false, String(p));
    assert.equal(touched, 0);
    // The spy does see a real probe: a closed port this test just held is probed through it.
    const held = await listenOn("127.0.0.1");
    assert.ok(held);
    const port = portOf(held);
    await closeServer(held);
    assert.notEqual(port, 3100);
    await nodePorts.free(port);
    assert.ok(touched > 0, "the spied functions are the ones nodePorts calls");
  } finally {
    (net as { createServer: unknown }).createServer = realCreate;
    (net as { connect: unknown }).connect = realConnect;
  }
});

/** A temp repository with one commit on main. Folder names are synthetic; the path is resolved (macOS /private). */
async function gitRepo(): Promise<string> {
  const parent = fs.realpathSync(tmpDir("align-mc-lanes-git-"));
  const repo = path.join(parent, "relay-refactor");
  fs.mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.name", "Synthetic Tester"], repo);
  await git(["config", "user.email", "tester@example.test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "synthetic repository\n");
  await git(["add", "README.md"], repo);
  await git(["commit", "-q", "-m", "synthetic start"], repo);
  return repo;
}

async function git(args: string[], cwd: string): Promise<string> {
  const r = await nodeGit.run(args, cwd);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

async function addLane(db: Db, repo: string, name: string): Promise<LaneRow> {
  const wt = worktreeFor(repo, name);
  await git(["worktree", "add", "-q", "-b", `lane/${name}`, wt, "main"], repo);
  return seedLane(db, { name, repo_root: repo, worktree_path: wt });
}

test("the git runner sets LC_ALL=C and no prompt, drops git location variables, and gives an exit status to every end", async () => {
  const exec = fakeExec(({ args }) => {
    const sub = args[args.length - 1];
    if (sub === "slow") return { code: null, timedOut: true, stderr: "partial" };
    if (sub === "loud") return { code: null, overflow: true };
    if (sub === "killed") return { code: null };
    return { code: 0, stdout: "ok\n" };
  });
  const outside = { PATH: "/synthetic/bin", LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LC_MESSAGES: "fr_FR.UTF-8", LANGUAGE: "de", GIT_DIR: "/synthetic/other/.git", Git_Work_Tree: "/synthetic/other" };
  const runner = gitRunnerOn(exec, () => outside);
  assert.deepEqual(await runner.run(["status"], "/synthetic/relay-refactor"), { code: 0, stdout: "ok\n", stderr: "" });
  const call = exec.calls[0];
  assert.equal(call.file, "git");
  assert.equal(call.opts.cwd, "/synthetic/relay-refactor");
  assert.equal(call.opts.env.LC_ALL, "C", "git's messages are the English ones dropLane reads");
  assert.equal(call.opts.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(call.opts.env.GIT_DIR, undefined);
  assert.equal(call.opts.env.Git_Work_Tree, undefined);
  assert.equal(call.opts.env.PATH, "/synthetic/bin");
  assert.equal(outside.LC_ALL, "de_DE.UTF-8", "the caller's environment is not changed");
  const slow = await runner.run(["slow"], "/synthetic/relay-refactor");
  assert.deepEqual(slow, { code: 124, stdout: "", stderr: "partial\ngit did not finish within 30 s and was stopped.\n" });
  assert.equal((await runner.run(["loud"], "/synthetic/relay-refactor")).code, 125);
  assert.match((await runner.run(["killed"], "/synthetic/relay-refactor")).stderr, /^git was ended by a signal\.\n$/);
});

test("the git runner turns off programs a repository's configuration can name, and keeps program and secret variables from git", async () => {
  const exec = fakeExec(() => ({ code: 0, stdout: "" }));
  const outside: NodeJS.ProcessEnv = {
    PATH: "/synthetic/bin", HOME: "/synthetic/home", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='/synthetic/x.sh'", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/synthetic/hooks",
    GIT_SSH_COMMAND: "/synthetic/ssh", GIT_EXTERNAL_DIFF: "/synthetic/diff", GIT_EXEC_PATH: "/synthetic/libexec", GIT_PAGER: "/synthetic/pager",
    OPENAI_API_KEY: "synthetic-not-a-key", ALIGN_ANTHROPIC_API_KEY: "synthetic-not-a-key", GITHUB_TOKEN: "synthetic-not-a-token",
    AWS_SECRET_ACCESS_KEY: "synthetic-not-a-key", DB_PASSWORD: "synthetic", SSH_AUTH_SOCK: "/synthetic/agent.sock",
  };
  await gitRunnerOn(exec, () => outside).run(["worktree", "remove", "/synthetic/relay-refactor.worktrees/relay-a"], "/synthetic/relay-refactor");
  const call = exec.calls[0];
  assert.deepEqual(call.args, [
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
    "-c", "core.untrackedCache=false", "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "worktree", "remove", "/synthetic/relay-refactor.worktrees/relay-a",
  ]);
  for (const k of ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_EXEC_PATH", "GIT_PAGER", "OPENAI_API_KEY", "ALIGN_ANTHROPIC_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD"]) {
    assert.equal(call.opts.env[k], undefined, k);
  }
  for (const k of ["PATH", "HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "SSH_AUTH_SOCK"]) assert.equal(call.opts.env[k], outside[k], k);
});

test("nodeGit runs real git with an argument vector and ignores git location variables from outside", posixOnly, async () => {
  const repo = await gitRepo();
  assert.equal((await git(["rev-parse", "--show-toplevel"], repo)).trim(), repo);
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(tmpDir("align-mc-lanes-elsewhere-"), ".git");
  try {
    assert.equal((await git(["rev-parse", "--show-toplevel"], repo)).trim(), repo, "GIT_DIR from the caller does not redirect git");
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
  // Shell text is one literal argument: git reads it as a (missing) revision name.
  const odd = await nodeGit.run(["rev-parse", "--verify", "--quiet", "main; echo hacked"], repo);
  assert.notEqual(odd.code, 0);
  assert.doesNotMatch(odd.stdout, /hacked/);
  const failed = await nodeGit.run(["rev-parse", "--verify", "refs/heads/no-such-branch"], repo);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /fatal/);
  const nowhere = await nodeGit.run(["status"], path.join(repo, "no-such-folder"));
  assert.equal(nowhere.code, 126);
  assert.match(nowhere.stderr, /working folder/);
});

test("dropLane on real git: the worktree goes, the branch stays, the row is abandoned", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const lane = await addLane(db, repo, "relay-a");
  assert.ok(fs.existsSync(path.join(lane.worktree_path, "README.md")));
  const now = () => MC_T0 + 1000;
  assert.deepEqual(await dropLane(db, { git: nodeGit, ports: fakeProbe(), platform: process.platform, now }, lane, { force: false }), { ok: true });
  assert.equal(fs.existsSync(lane.worktree_path), false);
  assert.match(await git(["branch", "--list", "lane/relay-a"], repo), /lane\/relay-a/);
  assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], repo), /relay-a/);
  assert.equal(rowOf(db, `ln_relay-a.${(MC_T0 + 1000).toString(36)}`)?.status, "abandoned");
  // The folder can be used again. The kept branch still holds lane/relay-a, so a new lane of that name cannot create it
  // again (createLane, PR 4, decides what to do then); this repository shows both facts.
  const again = await nodeGit.run(["worktree", "add", "-q", "-b", "lane/relay-a", worktreeFor(repo, "relay-a"), "main"], repo);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /already exists/);
  await git(["worktree", "add", "-q", "-b", "lane/relay-a-2", worktreeFor(repo, "relay-a"), "main"], repo);
});

test("dropLane on real git: a lane folder with uncommitted work needs force", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const lane = await addLane(db, repo, "ui-b");
  fs.writeFileSync(path.join(lane.worktree_path, "draft.txt"), "synthetic uncommitted work\n");
  const d: LaneDeps = { git: nodeGit, ports: fakeProbe(), platform: process.platform, now: () => MC_T0 + 2000 };
  const refused = await dropLane(db, d, lane, { force: false });
  assert.ok(!refused.ok);
  assert.match(refused.reason, /modified or untracked files/);
  assert.equal(refused.next, "align lane drop ui-b --force (this deletes changes in the lane folder that were not committed)");
  assert.ok(fs.existsSync(lane.worktree_path));
  assert.equal(rowOf(db, "ln_ui-b")?.status, "active");
  assert.deepEqual(await dropLane(db, d, lane, { force: true }), { ok: true });
  assert.equal(fs.existsSync(lane.worktree_path), false);
  assert.match(await git(["branch", "--list", "lane/ui-b"], repo), /lane\/ui-b/);
});

test("dropLane on real git: a delete that stops partway gets a step that works, never the same refusal again", posixOnly, async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root can delete a read-only folder");
    return;
  }
  const { db } = tmpDb();
  const repo = await gitRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "build/\n");
  await git(["add", ".gitignore"], repo);
  await git(["commit", "-q", "-m", "synthetic ignore"], repo);
  const lane = await addLane(db, repo, "relay-a");
  const ro = path.join(lane.worktree_path, "build", "ro");
  fs.mkdirSync(ro, { recursive: true });
  fs.writeFileSync(path.join(ro, "out.txt"), "synthetic build output\n");
  fs.chmodSync(ro, 0o555);
  try {
    const d: LaneDeps = { git: nodeGit, ports: fakeProbe(), platform: process.platform, now: () => MC_T0 + 4000 };
    const first = await dropLane(db, d, lane, { force: false });
    assert.ok(!first.ok);
    assert.match(first.reason, /failed to delete .*Permission denied/);
    assert.match(first.next, /^Check that nothing in .+ is still needed, delete that folder yourself \(if that is refused, make its files writable first: chmod -R u\+w .+\), then run align lane drop relay-a again\.$/);
    assert.ok(fs.existsSync(lane.worktree_path), "the folder is still there");
    assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], repo), /relay-a/, "git already let go of it");
    const second = await dropLane(db, d, lane, { force: false });
    assert.ok(!second.ok);
    assert.match(second.reason, /^git no longer tracks the lane folder /);
    assert.equal(second.next, first.next, "the same step that can work");
    assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
    // Following the step finishes the drop through the prune path.
    fs.chmodSync(ro, 0o755);
    fs.rmSync(lane.worktree_path, { recursive: true, force: true });
    assert.deepEqual(await dropLane(db, d, lane, { force: false }), { ok: true });
    assert.equal(rowOf(db, `ln_relay-a.${(MC_T0 + 4000).toString(36)}`)?.status, "abandoned");
  } finally {
    if (fs.existsSync(ro)) fs.chmodSync(ro, 0o755);
  }
});

test("dropLane on real git: a lane folder removed by hand leaves git's list, and other missing worktrees stay listed", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const lane = await addLane(db, repo, "dl-0123abcd");
  // Another worktree whose folder is missing right now (a drive not mounted): a lane drop must not touch its record.
  const other = worktreeFor(repo, "elsewhere");
  await git(["worktree", "add", "-q", "-b", "synthetic/elsewhere", other, "main"], repo);
  fs.rmSync(other, { recursive: true, force: true });
  fs.rmSync(lane.worktree_path, { recursive: true, force: true });
  assert.match(await git(["worktree", "list", "--porcelain"], repo), /dl-0123abcd/);
  assert.deepEqual(await dropLane(db, { git: nodeGit, ports: fakeProbe(), platform: process.platform, now: () => MC_T0 + 3000 }, lane, { force: false }), { ok: true });
  assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], repo), /dl-0123abcd/);
  assert.match(await git(["worktree", "list", "--porcelain"], repo), /elsewhere/, "the other missing worktree is still listed");
  assert.match(await git(["branch", "--list", "lane/dl-0123abcd"], repo), /lane\/dl-0123abcd/);
  assert.equal(rowOf(db, `ln_dl-0123abcd.${(MC_T0 + 3000).toString(36)}`)?.status, "abandoned");
});

test("nodeGit on real git: a file-system monitor and hooks named in the repository's configuration never run", posixOnly, async () => {
  const repo = await gitRepo();
  const marks = fs.realpathSync(tmpDir("align-mc-lanes-marks-"));
  const tools = fs.realpathSync(tmpDir("align-mc-lanes-tools-"));
  const hooks = path.join(tools, "hooks");
  fs.mkdirSync(hooks);
  const script = (file: string, mark: string): void => {
    fs.writeFileSync(file, `#!/bin/sh\necho ran >> '${path.join(marks, mark)}'\nexit 1\n`);
    fs.chmodSync(file, 0o755);
  };
  script(path.join(tools, "fsmonitor.sh"), "fsmonitor");
  script(path.join(hooks, "post-checkout"), "post-checkout");
  // What an agent working in the repository could write into its shared .git/config.
  await git(["config", "core.fsmonitor", path.join(tools, "fsmonitor.sh")], repo);
  await git(["config", "core.hooksPath", hooks], repo);
  const ran = (mark: string): boolean => fs.existsSync(path.join(marks, mark));
  // Control: git run plainly (no Align settings) starts both programs, so the marks prove what runs.
  const plain = realExec(process.env);
  const opts = { timeoutMs: 30_000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, cwd: repo };
  await plain("git", ["worktree", "add", "-q", "-b", "synthetic/control", worktreeFor(repo, "control"), "main"], opts);
  await plain("git", ["status", "--porcelain"], { ...opts, cwd: worktreeFor(repo, "control") });
  assert.ok(ran("post-checkout"), "the control run starts the hook");
  assert.ok(ran("fsmonitor"), "the control run starts the monitor");
  fs.rmSync(marks, { recursive: true, force: true });
  fs.mkdirSync(marks);
  // Through nodeGit: worktree add (post-checkout), status and worktree remove (both read the monitor) start neither.
  const { db } = tmpDb();
  const lane = await addLane(db, repo, "relay-a");
  await git(["status", "--porcelain"], lane.worktree_path);
  assert.deepEqual(await dropLane(db, { git: nodeGit, ports: fakeProbe(), platform: process.platform, now: () => MC_T0 + 5000 }, lane, { force: false }), { ok: true });
  assert.equal(fs.existsSync(lane.worktree_path), false);
  assert.equal(ran("post-checkout"), false, "no hook ran");
  assert.equal(ran("fsmonitor"), false, "no monitor ran");
});

test("dropLane on real git: a lane holding a checked-out submodule is offered --force, which removes it", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const subRepo = path.join(path.dirname(repo), "relay-sub");
  fs.mkdirSync(subRepo);
  await git(["init", "-q", "-b", "main"], subRepo);
  await git(["config", "user.name", "Synthetic Tester"], subRepo);
  await git(["config", "user.email", "tester@example.test"], subRepo);
  await git(["config", "commit.gpgsign", "false"], subRepo);
  fs.writeFileSync(path.join(subRepo, "sub.txt"), "synthetic submodule\n");
  await git(["add", "sub.txt"], subRepo);
  await git(["commit", "-q", "-m", "synthetic sub"], subRepo);
  // A local folder only (protocol.file.allow for this one command); nothing leaves the machine.
  await git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", subRepo, "vendor/sub"], repo);
  await git(["commit", "-q", "-m", "synthetic add submodule"], repo);
  const lane = await addLane(db, repo, "relay-a");
  await git(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"], lane.worktree_path);
  assert.ok(fs.existsSync(path.join(lane.worktree_path, "vendor", "sub", "sub.txt")));
  const d: LaneDeps = { git: nodeGit, ports: fakeProbe(), platform: process.platform, now: () => MC_T0 + 6000 };
  const refused = await dropLane(db, d, lane, { force: false });
  assert.ok(!refused.ok);
  assert.match(refused.reason, /containing submodules/);
  assert.equal(refused.next, "align lane drop relay-a --force (this also deletes the submodule folders checked out in the lane, with any changes in them that were not committed or pushed)");
  assert.deepEqual(await dropLane(db, d, lane, { force: true }), { ok: true }, "the step offered works");
  assert.equal(fs.existsSync(lane.worktree_path), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// Lease globs that could stall a hook

test("leaseGlobProblem refuses globs that are not repository-relative or that could take long to match, in plain words", () => {
  for (const g of ["src/relay/**", "docs/ui.md", ".github/**", "src/{a,b}/{c,d}/**", "src/{0..60}/*.ts", "src/*relay*.ts", "**/*.test.ts", "{a,b,c,d}{e,f,g,h}{i,j,k,l}/**"]) {
    assert.equal(leaseGlobProblem(g), null, g);
  }
  const cases: [string, RegExp][] = [
    ["", /empty/],
    ["   ", /empty/],
    ["x".repeat(201), /longer than 200/],
    ["src/a\nb", /control character/],
    ["/synthetic/relay-refactor/src/**", /relative to the repository root/],
    ["C:/synthetic/**", /relative to the repository root/],
    ["~/synthetic/**", /relative to the repository root/],
    ["src/../../etc/**", /\.\. part/],
    ["src/{1..20000}/**", /expand to more than 64/],
    ["src/{a..z}{a..z}/**", /expand to more than 64/],
    ["{a,b,c,d,e}{f,g,h,i}{j,k,l,m}/**", /expand to more than 64/],
    ["src/+(a|aa)*(a|aa)+(a|aa)c/**", /extended pattern/],
    ["src/!(relay)/**", /extended pattern/],
    ["src/@(a|b)/**", /extended pattern/],
    ["src/*a*a*a*b/**", /more than 2 \*/],
    ["**/a/**/b/**/c/**/d/**/e", /more than 4 \*\* parts/],
  ];
  for (const [g, why] of cases) {
    const got = leaseGlobProblem(g);
    assert.match(got ?? "", why, g.slice(0, 40));
    assert.ok(got && !/[\u2013\u2014]/.test(got), "plain text");
  }
});

test("a stored glob that could stall a hook is read as its folder plus ** (errs toward denying), quickly", () => {
  for (const glob of ["src/{1..20000}/**", "src/+(a|aa)*(a|aa)+(a|aa)c/**", "src/*a*a*a*b/**", `src/${"x".repeat(1200)}`]) {
    const { db } = tmpDb();
    seedLane(db, { name: "relay-a", globs: [glob], owner_session_id: "ses_relay", owner_harness: "codex" });
    const ask = (target: string) => leaseConflict(db, { cwd: REPO, target, session_id: "ses_ui" }, "linux")?.lane.lane_id ?? null;
    const t0 = performance.now();
    // A file the glob itself would never match is denied: the lease was read as src/**, not compiled as written.
    assert.equal(ask(`src/zzz-${"a".repeat(60)}c.ts`), "ln_relay-a", glob.slice(0, 40));
    assert.equal(ask("src/5/relay.ts"), "ln_relay-a");
    assert.equal(ask("docs/readme.md"), null, "outside the folder stays free");
    assert.ok(performance.now() - t0 < 2000, "no stall");
  }
});

test("a path outside a glob's literal folder is refused before the glob is compiled", () => {
  const { db } = tmpDb();
  // 40 lanes of 5 globs, as in the PR 4 bench; a file outside every folder never reaches matchesGlob.
  for (let i = 0; i < 40; i++) {
    seedLane(db, { name: `lane-${i}`, globs: [`pkg${i}/src/**`, `pkg${i}/test/**`, `pkg${i}/{a,b}/*.ts`, `pkg${i}/docs/*.md`, `pkg${i}/.config/**`], port_start: 24100 + i * 10, port_end: 24109 + i * 10 });
  }
  const ask = (target: string) => leaseConflict(db, { cwd: REPO, target, session_id: "ses_free" }, "linux")?.lane.lane_id ?? null;
  assert.equal(ask("pkg7/src/relay.ts"), "ln_lane-7");
  assert.equal(ask("pkg39/.config/.env"), "ln_lane-39", "dot files under a leased dot folder");
  assert.equal(ask("pkg12/b/x.ts"), "ln_lane-12");
  assert.equal(ask("other/src/relay.ts"), null);
  // matchesGlob reads "src//x" and "src/./x" as "src/x"; such a glob gets no prefix, so it still matches.
  const odd = tmpDb().db;
  seedLane(odd, { name: "relay-a", globs: ["src//relay/**"] });
  seedLane(odd, { name: "ui-b", globs: ["lib/./ui/**"], port_start: 24110, port_end: 24119 });
  const askOdd = (target: string) => leaseConflict(odd, { cwd: REPO, target, session_id: "ses_free" }, "linux")?.lane.lane_id ?? null;
  assert.equal(askOdd("src/relay/x.ts"), "ln_relay-a");
  assert.equal(askOdd("lib/ui/x.ts"), "ln_ui-b");
});
