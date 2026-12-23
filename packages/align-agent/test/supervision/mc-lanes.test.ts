// Lane broker (engine/lanes.ts): lane names and folders, port blocks, the lease check on the hook path and its denial
// text, lane lookup by path, owner claims, the delegate claim, creating, landing and dropping a lane, and the real git
// and port adapters; the lease step of the mission guard (engine/mission-guard.ts) through handleHook, lane sessions
// filed under the lane's mission (engine/missions.ts), and the strict-mode refusal of align lane create
// (engine/modes.ts laneCreateRefusal).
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
import { MC_T0, fakeApprovalPort, fakeExec, fakeVerifier, fakeWorktreeRepo, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import type { Manifest } from "../../src/supervision/adapters/manifest.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { recordConfirmation, relaxWhat, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import {
  LANE_NAME, LEASE_GLOBS_MAX, LaneRefusal, PORT_POOL, RESERVED_PORTS, allocatePorts, claimLaneForDelegate, claimLaneOwner, createLane, dropLane, gitRunnerOn,
  laneForPath, laneId, landLane, laneTip, leaseConflict, leaseDenial, leaseGlobProblem, listLanes, markVerified, nodeGit, nodePorts, releaseDelegateLane, worktreeFor,
  type CreateLaneInput, type GitRunner, type LaneDeps, type LaneRow, type PortProbe,
} from "../../src/supervision/engine/lanes.ts";
import { GUARD_LAYER_LABELS, setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { getMission, missionForFolder } from "../../src/supervision/engine/missions.ts";
import { LANE_CALLER_RECENT_MS, laneCreateCommand, laneCreateRefusal, laneCreateText, setMode, type ModeRow } from "../../src/supervision/engine/modes.ts";
import { laneEvidence, setVerifyCmd, verifyCmdSha256 } from "../../src/supervision/engine/verify-gate.ts";
import { isVerifyCommand } from "../../src/supervision/engine/commands.ts";
import { handleHook, isDenyOutput, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import { realExec } from "../../src/supervision/platform/exec.ts";
import { workstreamId } from "../../src/supervision/workstream.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { clearDispatchMemory, delegate, relinkRetiredLane, workPacket, type SpawnDeps, type SpawnLaunchOptions } from "../../src/supervision/engine/dispatch.ts";
import type { WakeDeps } from "../../src/supervision/engine/wake.ts";
import { laneCommand } from "../../src/supervision/lane-cli.ts";
import { clearMissionModeCache } from "../../src/supervision/mission-mode.ts";
import { enableMissionAsPerson } from "./mc-support/mission-on.ts";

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

test("claimLaneOwner: a session of another harness, or of an unknown one, never takes a lane reserved for a delegate's worker; once the reservation is released it can", () => {
  const { db } = tmpDb();
  seedLane(db, { name: "dl-0123abcd", owner_harness: "codex" });
  const seeded = rowOf(db, "ln_dl-0123abcd");
  // The person opens Claude Code in the lane before the Codex worker starts: the reservation holds.
  claimLaneOwner(db, "ses_other", "claude-code", `${REPO}.worktrees/dl-0123abcd/src`, MC_T0 + 3);
  claimLaneOwner(db, "ses_unknown", "", `${REPO}.worktrees/dl-0123abcd`, MC_T0 + 4);
  let row = rowOf(db, "ln_dl-0123abcd");
  assert.equal(row?.owner_session_id, null);
  assert.equal(row?.owner_harness, "codex");
  assert.equal(row?.updated_at, seeded?.updated_at, "nothing written");
  // The Codex worker's own session start claims it.
  claimLaneOwner(db, "cx-worker", "codex", `${REPO}.worktrees/dl-0123abcd`, MC_T0 + 5);
  row = rowOf(db, "ln_dl-0123abcd");
  assert.equal(row?.owner_session_id, "cx-worker");
  assert.equal(row?.owner_harness, "codex");
  assert.equal(row?.updated_at, MC_T0 + 5);
  // A reservation released (the worker ended before its session was seen) leaves the lane free for any session.
  seedLane(db, { name: "dl-4567cdef", owner_harness: "codex" });
  assert.equal(releaseDelegateLane(db, "ln_dl-4567cdef", "codex", MC_T0 + 6), true);
  claimLaneOwner(db, "ses_other", "claude-code", `${REPO}.worktrees/dl-4567cdef`, MC_T0 + 7);
  assert.equal(rowOf(db, "ln_dl-4567cdef")?.owner_session_id, "ses_other");
  assert.equal(rowOf(db, "ln_dl-4567cdef")?.owner_harness, "claude-code");
  // A lane nobody reserved: a session whose harness is not known takes it and the harness stays unknown.
  seedLane(db, { name: "plain-e" });
  claimLaneOwner(db, "ses_plain", "", `${REPO}.worktrees/plain-e`, MC_T0 + 5);
  assert.equal(rowOf(db, "ln_plain-e")?.owner_session_id, "ses_plain");
  assert.equal(rowOf(db, "ln_plain-e")?.owner_harness, null);
});

test("claimLaneForDelegate takes one free active dl- lane of the mission per call, never a lane the person made, then returns null", () => {
  const { db } = tmpDb();
  const mission = String(seedMission(db).mission_id);
  const other = String(seedMission(db, { title: "ui-refresh" }).mission_id);
  // The person's own lane, made first (align lane create): free in the ledger, but never handed to a delegate.
  seedLane(db, { name: "feature-x", mission_id: mission, created_at: MC_T0 - 1 });
  seedLane(db, { name: "dl-0000000a", mission_id: mission });
  seedLane(db, { name: "dl-0000000b", mission_id: mission, owner_session_id: "ses_b", owner_harness: "claude-code" });
  seedLane(db, { name: "dl-0000000c", mission_id: mission, status: "verified" });
  seedLane(db, { name: "dl-0000000d", mission_id: mission, owner_harness: "codex" });
  seedLane(db, { name: "dl-0000000e", lane_id: "ln_dl-0000000e.mf00001", mission_id: mission, status: "landed" });
  seedLane(db, { name: "dl-0000000f", mission_id: mission });
  seedLane(db, { name: "dl-00000001", mission_id: other });

  const first = claimLaneForDelegate(db, mission, "codex", MC_T0 + 100);
  assert.equal(first?.lane_id, "ln_dl-0000000a");
  assert.equal(first?.owner_harness, "codex");
  assert.equal(first?.owner_session_id, null);
  assert.equal(first?.updated_at, MC_T0 + 100);
  assert.equal(rowOf(db, "ln_dl-0000000a")?.owner_harness, "codex");
  assert.equal(claimLaneForDelegate(db, mission, "claude-code", MC_T0 + 101)?.lane_id, "ln_dl-0000000f");
  assert.equal(claimLaneForDelegate(db, mission, "codex", MC_T0 + 102), null);
  assert.equal(rowOf(db, "ln_dl-0000000c")?.owner_harness, null, "a verified lane is never handed out");
  assert.equal(rowOf(db, "ln_feature-x")?.owner_harness, null, "the person's lane is never handed out");
  assert.equal(claimLaneForDelegate(db, other, "codex", MC_T0 + 103)?.lane_id, "ln_dl-00000001");
  assert.equal(claimLaneForDelegate(db, "ms_ffffffffffffffff", "codex", MC_T0), null);
  assert.equal(claimLaneForDelegate(db, "", "codex", MC_T0), null);
  assert.equal(claimLaneForDelegate(db, mission, "", MC_T0), null);
  // By id: only that lane, only while it is a free dl- lane of the mission.
  seedLane(db, { name: "dl-00000002", mission_id: mission, created_at: MC_T0 + 200 });
  seedLane(db, { name: "dl-00000003", mission_id: mission, created_at: MC_T0 + 201 });
  assert.equal(claimLaneForDelegate(db, mission, "codex", MC_T0 + 202, "ln_dl-00000003")?.lane_id, "ln_dl-00000003", "the named lane, not the older free one");
  assert.equal(rowOf(db, "ln_dl-00000002")?.owner_harness, null);
  assert.equal(claimLaneForDelegate(db, mission, "codex", MC_T0 + 203, "ln_dl-00000003"), null, "already reserved");
  assert.equal(claimLaneForDelegate(db, mission, "codex", MC_T0 + 203, "ln_feature-x"), null, "not a delegate lane");
  assert.equal(claimLaneForDelegate(db, other, "codex", MC_T0 + 203, "ln_dl-00000002"), null, "another mission's");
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
  // again (createLane refuses with the commands to rename or delete it; see "createLane on real git: a branch kept by
  // a drop"); this repository shows both facts.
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
    ["src/{relay", /\{ without its matching \}/],
    ["ui}/**", /\{ without its matching \}/],
    ["src/{a,{b,c}/**", /\{ without its matching \}/],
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

// ---------------------------------------------------------------------------------------------------------------------
// markVerified (PR 4, D37)

test("markVerified marks the active lanes of a workstream verified only when the evidence answers verified", () => {
  const { db } = tmpDb();
  const minute = 60_000;
  const a = seedLane(db, { name: "relay-a" });
  const b = seedLane(db, { name: "ui-b", port_start: 24110, port_end: 24119 });
  // A landed lane of another repository with the same name and branch has the same workstream id: never touched.
  const landed = seedLane(db, { name: "relay-a", lane_id: "ln_relay-a.mf3k2x", repo_root: "/synthetic/other-repo", status: "landed", port_start: 24120, port_end: 24129 });
  const ws = "relay-a@lane/relay-a";
  const asked: string[] = [];
  for (const answer of ["checked_by_agent_command", "unverified", "failing", "VERIFIED", ""]) {
    asked.length = 0;
    assert.deepEqual(markVerified(db, ws, MC_T0 + minute, (l) => (asked.push(l.lane_id), answer)), [], answer);
    assert.deepEqual(asked, [a.lane_id], "only the active lane of that workstream is asked");
    assert.equal(rowOf(db, a.lane_id)?.status, "active", answer);
  }
  const marked = markVerified(db, ws, MC_T0 + 5 * minute, () => "verified");
  assert.deepEqual(marked.map((l) => [l.lane_id, l.status, l.updated_at]), [[a.lane_id, "verified", MC_T0 + 5 * minute]]);
  assert.equal(rowOf(db, a.lane_id)?.status, "verified");
  assert.equal(rowOf(db, b.lane_id)?.status, "active", "a lane of another workstream");
  assert.equal(rowOf(db, landed.lane_id)?.status, "landed");
  // A verified lane is not asked again, and a lane whose evidence is asked for another workstream is not marked.
  asked.length = 0;
  assert.deepEqual(markVerified(db, ws, MC_T0 + 6 * minute, (l) => (asked.push(l.lane_id), "verified")), []);
  assert.deepEqual(asked, []);
  assert.deepEqual(markVerified(db, "relay-refactor@main", MC_T0 + 6 * minute, () => "verified"), [], "the main worktree is no lane");
  // updated_at never moves back for a clock behind the row.
  const later = markVerified(db, "ui-b@lane/ui-b", b.updated_at - minute, () => "verified");
  assert.deepEqual(later.map((l) => [l.lane_id, l.status, l.updated_at]), [[b.lane_id, "verified", b.updated_at]]);
  assert.deepEqual(markVerified(db, "", MC_T0, () => "verified"), []);
  assert.deepEqual(markVerified(db, ws, MC_T0, null as never), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Create and land on real git (PR 4 task 6)

const MIN_MS = 60_000;
const LAND_NOW = MC_T0 + 60 * MIN_MS;
const CHECK = "./scripts/check.sh";

/** LaneDeps on real git: nodeGit, a probe that finds every port free, this machine's platform, no ALIGN_LANE_PORTS. */
function realDeps(now = LAND_NOW, runner: GitRunner = nodeGit): LaneDeps {
  return { git: runner, ports: fakeProbe(), platform: process.platform, now: () => now, env: {} };
}

/** A mission row for the lanes of `repo` (a synthetic title of its own, so its id is its own). */
function laneMission(db: Db, repo: string): string {
  return String(seedMission(db, { title: `relay-refactor-${++order}`, repo_root: repo, git_branch: "main" }).mission_id);
}

/** Commit `file` holding `text` in the folder `wt` (a lane worktree or the main checkout); the new commit. */
async function commitFile(wt: string, file: string, text: string, msg = "synthetic change"): Promise<string> {
  fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
  fs.writeFileSync(path.join(wt, file), text);
  await git(["add", file], wt);
  await git(["commit", "-q", "-m", msg], wt);
  return (await git(["rev-parse", "HEAD"], wt)).trim();
}

const branches = async (repo: string): Promise<string[]> => (await git(["branch", "--list", "--format=%(refname:short)"], repo)).split("\n").filter(Boolean).sort();
const rev = async (repo: string, ref: string): Promise<string> => (await git(["rev-parse", ref], repo)).trim();
/** A path as lanes.ts writes it into a command for POSIX shells (shellWord). */
const sq = (p: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);

/** The refusal createLane throws for `o`. */
async function refusal(db: Db, d: LaneDeps, o: CreateLaneInput): Promise<LaneRefusal> {
  try {
    await createLane(db, d, o);
  } catch (err) {
    assert.ok(err instanceof LaneRefusal, String(err));
    return err;
  }
  return assert.fail("createLane did not refuse");
}

/** A code edit in the lane's workstream (the session that works there), a minute after the lane was made unless `ts` says when. */
function laneEdit(db: Db, lane: LaneRow, ts = lane.created_at + MIN_MS): void {
  seedEvent(db, {
    session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(lane.worktree_path, lane.git_branch), repo_root: lane.worktree_path, git_branch: lane.git_branch,
    kind: "file_edit", target: path.join(lane.worktree_path, "src", "relay", "a.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts,
  });
}

/** A run of `cmd` in the lane's workstream that took 30 s and ended at `ts` (ok unless `status`; default five minutes after the lane was made). */
function laneCheck(db: Db, lane: LaneRow, cmd: string, status = "ok", ts = lane.created_at + 5 * MIN_MS): void {
  seedEvent(db, {
    session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(lane.worktree_path, lane.git_branch), repo_root: lane.worktree_path, git_branch: lane.git_branch,
    kind: "shell", target: cmd, status, exit_code: null, cmd_prefix: null, is_test: 1, is_verify: 1, ts, duration_ms: 30_000,
  });
}

/** The person's signed choice of `cmd` as the mission's check command (fake approval port, fake verifier). */
async function personCheck(db: Db, mission_id: string, cmd: string): Promise<void> {
  const req: RelaxRequest = {
    kind: "cli_override",
    what: relaxWhat("cli_override", { command: "verify_cmd_set", target: mission_id, sha256: verifyCmdSha256(cmd) }),
    statement: "Use this check command for the mission? (synthetic)",
  };
  const proof = await fakeApprovalPort({ now: () => MC_T0 }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0);
  assert.deepEqual(setVerifyCmd(db, mission_id, cmd, "human_cli", hc, MC_T0), { ok: true });
}

test("createLane on real git: two lanes get their own worktrees on lane/<name> from main, with ports and leases, made from any folder of the repository", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  await commitFile(repo, "src/relay/a.ts", "export const a = 1;\n");
  await commitFile(repo, "src/ui/b.ts", "export const b = 1;\n");
  const mission_id = laneMission(db, repo);
  const a = await createLane(db, realDeps(), { name: "relay-a", cwd: path.join(repo, "src"), mission_id, leases: ["./src/relay/**", "src/relay/**", " docs/relay.md "] });
  assert.deepEqual({ ...a }, {
    lane_id: "ln_relay-a", mission_id, repo_root: repo, worktree_path: worktreeFor(repo, "relay-a"), git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: JSON.stringify(["src/relay/**", "docs/relay.md"]), owner_session_id: null, owner_harness: null,
    status: "active", created_at: LAND_NOW, updated_at: LAND_NOW,
  });
  assert.equal((await git(["rev-parse", "--abbrev-ref", "HEAD"], a.worktree_path)).trim(), "lane/relay-a");
  assert.equal(await rev(a.worktree_path, "HEAD"), await rev(repo, "main"));
  // From inside the first lane's worktree: the second lane is still made from the main checkout (D35).
  const b = await createLane(db, realDeps(LAND_NOW + 1), { name: "ui-b", cwd: a.worktree_path, mission_id, leases: ["src/ui/**"] });
  assert.deepEqual([b.repo_root, b.worktree_path, b.port_start, b.port_end], [repo, worktreeFor(repo, "ui-b"), 24110, 24119]);
  assert.equal((await git(["rev-parse", "--abbrev-ref", "HEAD"], b.worktree_path)).trim(), "lane/ui-b");
  assert.deepEqual(await branches(repo), ["lane/relay-a", "lane/ui-b", "main"]);
  assert.deepEqual(listLanes(db).map((l) => l.lane_id), ["ln_relay-a", "ln_ui-b"]);
  // Another local branch as the base.
  await git(["branch", "synthetic/base", "main"], repo);
  const c = await createLane(db, realDeps(LAND_NOW + 2), { name: "docs-c", cwd: repo, mission_id, base: "synthetic/base" });
  assert.deepEqual([c.base_branch, c.leased_globs_json], ["synthetic/base", "[]"]);
  assert.equal((await git(["rev-parse", "--abbrev-ref", "HEAD"], c.worktree_path)).trim(), "lane/docs-c");
});

test("createLane on real git refuses a bad name, a live name, a missing mission, bad or overlapping leases, a bad base, a used folder and a folder outside git, and makes nothing", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  await commitFile(repo, "src/relay/a.ts", "export const a = 1;\n");
  const mission_id = laneMission(db, repo);
  await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  // A lane leasing a file nobody has committed yet.
  await createLane(db, realDeps(LAND_NOW + 1), { name: "cfg-c", cwd: repo, mission_id, leases: ["config/app.json"] });
  const before = await branches(repo);
  fs.mkdirSync(worktreeFor(repo, "used-d"));
  const cases: [CreateLaneInput, RegExp][] = [
    [{ name: "Relay_B", cwd: repo, mission_id }, /^A lane name uses lowercase letters, digits and hyphens/],
    [{ name: "relay-a", cwd: repo, mission_id }, /^Lane ln_relay-a already exists \(active\), so another lane cannot use the name relay-a\.$/],
    [{ name: "relay-b", cwd: repo, mission_id: "ms_ffffffffffffffff" }, /^Mission ms_ffffffffffffffff was not found/],
    [{ name: "relay-b", cwd: repo, mission_id, leases: ["/etc/**"] }, /The pattern was `\/etc\/\*\*`\.$/],
    [{ name: "relay-b", cwd: repo, mission_id, leases: Array.from({ length: LEASE_GLOBS_MAX + 1 }, (_, i) => `docs/${i}.md`) }, /^A lane can lease at most 32 patterns \(33 were given\)\.$/],
    // A tracked file both cover, a new file both name, and a wider glob over another lane's file that is not tracked yet.
    [{ name: "relay-b", cwd: repo, mission_id, leases: ["docs/**", "src/**/*.ts"] }, /^The lease `src\/\*\*\/\*\.ts` overlaps lane ln_relay-a's leases: both cover `src\/relay\/a\.ts`\. Two lanes never lease the same file\.$/],
    [{ name: "relay-b", cwd: repo, mission_id, leases: ["src/relay/new.ts"] }, /^The lease `src\/relay\/new\.ts` overlaps lane ln_relay-a's leases: both cover `src\/relay\/new\.ts`/],
    [{ name: "relay-b", cwd: repo, mission_id, leases: ["config/*.json"] }, /^The lease `config\/\*\.json` overlaps lane ln_cfg-c's leases: both cover `config\/app\.json`/],
    [{ name: "relay-b", cwd: repo, mission_id, base: "--orphan" }, /^`--orphan` is not a branch name Align can start a lane from\. The name goes into commands you may paste into a shell/],
    [{ name: "relay-b", cwd: repo, mission_id, base: "no-such-branch" }, /^There is no local branch no-such-branch with a commit/],
    [{ name: "used-d", cwd: repo, mission_id }, /used-d already exists, so the lane cannot be made there\.$/],
    [{ name: "relay-b", cwd: tmpDir("align-mc-lanes-nogit-"), mission_id }, /is not inside a git repository, so there is nothing to make a lane of\.$/],
  ];
  for (const [o, re] of cases) {
    const r = await refusal(db, realDeps(LAND_NOW + 2), o);
    assert.match(r.message, re, `${o.name} ${JSON.stringify(o.leases ?? o.base ?? "")}`);
  }
  const overlap = await refusal(db, realDeps(LAND_NOW + 2), { name: "relay-b", cwd: repo, mission_id, leases: ["src/**"] });
  assert.equal(overlap.next, "Lease files lane ln_relay-a does not, or land or drop that lane first.");
  // A detached main checkout has no branch to start from unless one is named.
  await git(["switch", "-q", "--detach", "main"], repo);
  assert.match((await refusal(db, realDeps(LAND_NOW + 3), { name: "relay-b", cwd: repo, mission_id })).message, /is not on a branch \(its HEAD is detached\)/);
  await git(["switch", "-q", "main"], repo);
  assert.deepEqual(await branches(repo), before, "no branch was made");
  assert.equal(fs.existsSync(worktreeFor(repo, "relay-b")), false, "no folder was made");
  assert.deepEqual(listLanes(db).map((l) => l.lane_id).sort(), ["ln_cfg-c", "ln_relay-a"], "no row was made");
  // A lease no live lane holds is fine.
  const ok = await createLane(db, realDeps(LAND_NOW + 4), { name: "relay-b", cwd: repo, mission_id, leases: ["docs/**", "src/ui/**"] });
  assert.equal(ok.status, "active");
});

test("createLane on real git: the lease sample uses the paths git listed before its output limit, and refuses when git cannot list them", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  await commitFile(repo, "src/relay/a.ts", "export const a = 1;\n");
  const mission_id = laneMission(db, repo);
  await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  const listing = (answer: { code: number; stdout: string; stderr: string }): GitRunner => ({
    async run(args, cwd) {
      return args[0] === "ls-files" ? answer : nodeGit.run(args, cwd);
    },
  });
  // Stopped at the output limit: the complete entries count, the cut-off last one does not.
  const cut = listing({ code: 125, stdout: "README.md\0src/relay/a.ts\0src/ui/b", stderr: "git printed more than 64 MB and was stopped.\n" });
  const r = await refusal(db, realDeps(LAND_NOW + 1, cut), { name: "ui-b", cwd: repo, mission_id, leases: ["src/**"] });
  assert.match(r.message, /^The lease `src\/\*\*` overlaps lane ln_relay-a's leases: both cover `src\/relay\/a\.ts`/);
  const partial = listing({ code: 125, stdout: "README.md\0src/ui/b", stderr: "git printed more than 64 MB and was stopped.\n" });
  assert.equal((await createLane(db, realDeps(LAND_NOW + 2, partial), { name: "ui-b", cwd: repo, mission_id, leases: ["src/ui/**"] })).status, "active");
  // git could not list the files at all: the leases cannot be compared, so nothing is made.
  const broken = listing({ code: 128, stdout: "", stderr: "fatal: synthetic index error\n" });
  const refused = await refusal(db, realDeps(LAND_NOW + 3, broken), { name: "docs-c", cwd: repo, mission_id, leases: ["docs/**"] });
  assert.equal(refused.message, "Align could not list the repository's files to compare the new leases with lane ln_relay-a's: synthetic index error");
  assert.equal(fs.existsSync(worktreeFor(repo, "docs-c")), false);
  // Without leases, or with no other leasing lane, no list is read.
  assert.equal((await createLane(db, realDeps(LAND_NOW + 4, broken), { name: "docs-c", cwd: repo, mission_id })).status, "active");
});

test("createLane on real git: a branch kept by a drop refuses the name with the git commands to rename or delete it, and Align deletes no branch", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  const a = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  await commitFile(a.worktree_path, "src/relay/a.ts", "work kept on the branch\n");
  const kept = await rev(repo, "lane/relay-a");
  assert.deepEqual(await dropLane(db, realDeps(LAND_NOW + 1), a, { force: false }), { ok: true });
  const r = await refusal(db, realDeps(LAND_NOW + 2), { name: "relay-a", cwd: repo, mission_id });
  assert.equal(r.message, `A branch named lane/relay-a already exists in ${repo} (a dropped lane keeps its branch), so a new lane cannot be named relay-a. Align does not rename or delete branches on its own.`);
  assert.equal(r.next, `Choose another lane name, or rename the old branch with git -C ${sq(repo)} branch -m lane/relay-a lane/relay-a-old, or delete it with git -C ${sq(repo)} branch -D lane/relay-a if its work is no longer needed, then run align lane create relay-a again.`);
  assert.equal(await rev(repo, "lane/relay-a"), kept, "the kept branch is untouched");
  assert.equal(fs.existsSync(a.worktree_path), false, "no folder was made");
  assert.equal(rowOf(db, "ln_relay-a"), undefined);
  // The step offered works, and the old work is still on the renamed branch.
  await git(["branch", "-m", "lane/relay-a", "lane/relay-a-old"], repo);
  const again = await createLane(db, realDeps(LAND_NOW + 3), { name: "relay-a", cwd: repo, mission_id });
  assert.equal(again.lane_id, "ln_relay-a");
  assert.equal(await rev(repo, "lane/relay-a-old"), kept);
  assert.equal(await rev(repo, "lane/relay-a"), await rev(repo, "main"));

  // A branch made between createLane's check and git's worktree add gets the same refusal from git's own answer.
  const sneaky: GitRunner = {
    async run(args, cwd) {
      if (args[0] === "worktree" && args[1] === "add") await git(["branch", "lane/ui-b", "main"], repo);
      return nodeGit.run(args, cwd);
    },
  };
  const raced = await refusal(db, realDeps(LAND_NOW + 4, sneaky), { name: "ui-b", cwd: repo, mission_id });
  assert.match(raced.message, /^A branch named lane\/ui-b already exists/);
  assert.match(await git(["branch", "--list", "lane/ui-b"], repo), /lane\/ui-b/, "that branch is not Align's to delete");
  assert.equal(fs.existsSync(worktreeFor(repo, "ui-b")), false);
});

test("createLane on real git: when the row cannot be recorded, the worktree and the branch it just made are removed again", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  // Another command records a lane of the same name while git makes the folder.
  const racing: GitRunner = {
    async run(args, cwd) {
      const r = await nodeGit.run(args, cwd);
      if (args[0] === "worktree" && args[1] === "add") seedLane(db, { name: "relay-a", repo_root: "/synthetic/elsewhere", worktree_path: "/synthetic/elsewhere.worktrees/relay-a", port_start: 24500, port_end: 24509 });
      return r;
    },
  };
  const r = await refusal(db, realDeps(LAND_NOW, racing), { name: "relay-a", cwd: repo, mission_id });
  assert.equal(r.message, "Lane ln_relay-a was created by another command at the same time.");
  assert.equal(fs.existsSync(worktreeFor(repo, "relay-a")), false, "the folder is gone");
  assert.deepEqual(await branches(repo), ["main"], "the branch it made is gone");
  assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], repo), /relay-a/);
  assert.equal(rowOf(db, "ln_relay-a")?.repo_root, "/synthetic/elsewhere", "the other command's row is untouched");
});

test("createLane on real git: ports or leases another lane took while git made the folder refuse the lane, and what git made is removed", posixOnly, async () => {
  // Ports: another command gives lane ui-z the same block while git runs.
  {
    const { db } = tmpDb();
    const repo = await gitRepo();
    const mission_id = laneMission(db, repo);
    const racing: GitRunner = {
      async run(args, cwd) {
        const r = await nodeGit.run(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") seedLane(db, { name: "ui-z", repo_root: "/synthetic/elsewhere", worktree_path: "/synthetic/elsewhere.worktrees/ui-z", port_start: 24100, port_end: 24109 });
        return r;
      },
    };
    const r = await refusal(db, realDeps(LAND_NOW, racing), { name: "relay-a", cwd: repo, mission_id });
    assert.equal(r.message, "Ports 24100-24109 were given to lane ln_ui-z while this lane was being made.");
    assert.equal(r.next, "Run align lane create again.");
    assert.equal(rowOf(db, "ln_relay-a"), undefined);
    assert.equal(fs.existsSync(worktreeFor(repo, "relay-a")), false, "the folder is gone");
    assert.deepEqual(await branches(repo), ["main"], "the branch it made is gone");
  }
  // Leases: no lane leased anything in this repository when the lane was checked, and lane ui-y took leases meanwhile.
  {
    const { db } = tmpDb();
    const repo = await gitRepo();
    const mission_id = laneMission(db, repo);
    const racing: GitRunner = {
      async run(args, cwd) {
        const r = await nodeGit.run(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") {
          seedLane(db, { name: "ui-y", repo_root: repo, worktree_path: worktreeFor(repo, "ui-y"), port_start: 24500, port_end: 24509, globs: ["docs/**"] });
        }
        return r;
      },
    };
    const r = await refusal(db, realDeps(LAND_NOW, racing), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
    assert.equal(r.message, "Lane ln_ui-y took leases in this repository while this lane was being made.");
    assert.equal(r.next, "Run align lane create again.");
    assert.equal(rowOf(db, "ln_relay-a"), undefined);
    assert.equal(fs.existsSync(worktreeFor(repo, "relay-a")), false);
    assert.deepEqual(await branches(repo), ["main"]);
    // With no leases asked for, a lane that took leases meanwhile does not matter.
    const { db: db2 } = tmpDb();
    const repo2 = await gitRepo();
    const m2 = laneMission(db2, repo2);
    const racing2: GitRunner = {
      async run(args, cwd) {
        const out = await nodeGit.run(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") seedLane(db2, { name: "ui-y", repo_root: repo2, worktree_path: worktreeFor(repo2, "ui-y"), port_start: 24500, port_end: 24509, globs: ["docs/**"] });
        return out;
      },
    };
    const made = await createLane(db2, realDeps(LAND_NOW, racing2), { name: "relay-a", cwd: repo2, mission_id: m2 });
    assert.equal(made.lane_id, "ln_relay-a");
  }
});

test("landLane on real git: a verified lane fast-forwards its base; its folder and branch go, the row is landed under a retired id, and the name is free", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  await personCheck(db, mission_id, CHECK);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  const head = await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  laneEdit(db, lane);
  laneCheck(db, lane, CHECK);
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: false, verifier: fakeVerifier() }), { ok: true });
  assert.equal(await rev(repo, "main"), head, "main is the lane's commit");
  assert.equal(await rev(repo, "HEAD"), head, "and the main checkout is on it");
  assert.equal(fs.readFileSync(path.join(repo, "src", "relay", "a.ts"), "utf8"), "export const a = 2;\n");
  assert.equal(fs.existsSync(lane.worktree_path), false);
  assert.deepEqual(await branches(repo), ["main"]);
  assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], repo), /relay-a/);
  assert.equal(rowOf(db, "ln_relay-a"), undefined);
  assert.equal(rowOf(db, `ln_relay-a.${LAND_NOW.toString(36)}`)?.status, "landed");
  // Nothing is left to land under that id.
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: true }), {
    ok: false, reason: "Lane ln_relay-a was not found; it may have been landed or dropped already, so there is nothing to land.", next: "align lane list --all",
  });
  // The name, the folder and the ports are free again.
  const again = await createLane(db, realDeps(LAND_NOW + 1), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  assert.deepEqual([again.worktree_path, again.port_start, again.base_branch], [worktreeFor(repo, "relay-a"), 24100, "main"]);
  assert.equal(await rev(again.worktree_path, "HEAD"), head);
});

test("landLane on real git refuses a lane whose evidence is not verified, says why, and changes nothing; --unverified lands without it", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  const head = await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  const start = await rev(repo, "main");
  const land = () => landLane(db, realDeps(), lane, { allowUnverified: false, verifier: fakeVerifier() });
  const anyway = "land it anyway with align lane land relay-a --unverified (this asks for your approval key)";
  assert.deepEqual(await land(), {
    ok: false, reason: "Lane ln_relay-a's mission has no check command, so Align cannot tell whether its work passes.", next: `Set one with align mission check ${mission_id} "<command>", for example "npm test", and land the lane once that command passed there, or ${anyway}.`,
  });
  // An agent's command that passed in the lane.
  assert.deepEqual(setVerifyCmd(db, mission_id, "npm test", "agent_mcp", null, MC_T0), { ok: true });
  laneEdit(db, lane);
  laneCheck(db, lane, "npm test");
  assert.deepEqual(await land(), {
    ok: false, reason: "`npm test` passed in lane ln_relay-a, but an agent chose that check command, so the lane was not landed.", next: `Set the mission's check command yourself with align mission check ${mission_id} "<command>", or ${anyway}.`,
  });
  // The person's command, not run since the edit.
  await personCheck(db, mission_id, CHECK);
  assert.deepEqual(await land(), {
    ok: false, reason: "No run of `./scripts/check.sh` passed in lane ln_relay-a after its last edit, so the lane was not landed.",
    next: `Run \`./scripts/check.sh\` in the lane, then run align lane land relay-a again, or ${anyway}.`,
  });
  laneCheck(db, lane, CHECK, "error", lane.created_at + 6 * MIN_MS);
  assert.deepEqual(await land(), {
    ok: false, reason: "The newest run of `./scripts/check.sh` in lane ln_relay-a failed, so the lane was not landed.",
    next: "Fix it in the lane and run `./scripts/check.sh` there until it passes, then run align lane land relay-a again.",
  });
  // A verifier that proves nothing reads the person's command as an agent's.
  laneCheck(db, lane, CHECK, "ok", lane.created_at + 7 * MIN_MS);
  const noKey = await landLane(db, realDeps(), lane, { allowUnverified: false, verifier: { covers: () => false, deviceId: () => null } });
  assert.ok(!noKey.ok);
  assert.match(noKey.reason, /an agent chose that check command/);
  // Nothing moved.
  assert.equal(await rev(repo, "main"), start);
  assert.ok(fs.existsSync(lane.worktree_path));
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  // With the passing run and the person's proof, it lands.
  assert.deepEqual(await land(), { ok: true });
  assert.equal(await rev(repo, "main"), head);
  // --unverified (the CLI asks for the person's key first) lands a lane with no evidence at all.
  const b = await createLane(db, realDeps(LAND_NOW + 1), { name: "ui-b", cwd: repo, mission_id });
  const bHead = await commitFile(b.worktree_path, "src/ui/b.ts", "export const b = 1;\n");
  assert.deepEqual(await landLane(db, realDeps(LAND_NOW + 2), b, { allowUnverified: true }), { ok: true });
  assert.equal(await rev(repo, "main"), bHead);
  assert.equal(rowOf(db, `ln_ui-b.${(LAND_NOW + 2).toString(36)}`)?.status, "landed");
});

test("landLane on real git: a check command from the repository file verifies a lane only when the base branch's .align/verify.json names it", posixOnly, async () => {
  const { db } = tmpDb();
  // The lane adds the file itself: the base branch has none, so the lane's own value proves nothing.
  const repoA = await gitRepo();
  const missionA = laneMission(db, repoA);
  const a = await createLane(db, realDeps(), { name: "relay-a", cwd: repoA, mission_id: missionA });
  await commitFile(a.worktree_path, ".align/verify.json", JSON.stringify({ verify: "npm test" }));
  assert.deepEqual(setVerifyCmd(db, missionA, "npm test", "repo_file", null, MC_T0), { ok: true });
  laneEdit(db, a);
  laneCheck(db, a, "npm test");
  const refused = await landLane(db, realDeps(), a, { allowUnverified: false, verifier: fakeVerifier() });
  assert.deepEqual(refused, {
    ok: false,
    reason: "`npm test` passed in lane ln_relay-a, but the check command came from the repository file and does not match the one in .align/verify.json on main, so the lane was not landed.",
    next: `Set the mission's check command yourself with align mission check ${missionA} "<command>", or land it anyway with align lane land relay-a --unverified (this asks for your approval key).`,
  });
  // The base branch holds the same command: verified.
  const repoB = path.join(path.dirname(repoA), "relay-refactor-b");
  fs.mkdirSync(repoB);
  await git(["init", "-q", "-b", "main"], repoB);
  await git(["config", "user.name", "Synthetic Tester"], repoB);
  await git(["config", "user.email", "tester@example.test"], repoB);
  await git(["config", "commit.gpgsign", "false"], repoB);
  await commitFile(repoB, ".align/verify.json", `${JSON.stringify({ verify: " npm test " })}\n`);
  const missionB = laneMission(db, repoB);
  assert.deepEqual(setVerifyCmd(db, missionB, "npm test", "repo_file", null, MC_T0), { ok: true });
  const b = await createLane(db, realDeps(), { name: "relay-b", cwd: repoB, mission_id: missionB });
  const head = await commitFile(b.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  laneEdit(db, b);
  laneCheck(db, b, "npm test");
  assert.deepEqual(await landLane(db, realDeps(), b, { allowUnverified: false, verifier: fakeVerifier() }), { ok: true });
  assert.equal(await rev(repoB, "main"), head);
});

test("a base branch git allows but a shell reads specially is refused at create, and a stored one is quoted in every step Align tells the person to paste", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  // git accepts each of these names as a branch; Align refuses to start a lane from any of them.
  for (const bad of ["main;touch${IFS}pwned|sh", "main;sh<pwn", "x$(id)", "main;{touch,pwned}", "main&&id", "rel`id`", "main'x", "main\u202ex"]) {
    const made = await nodeGit.run(["branch", bad], repo);
    if (made.code !== 0) continue; // a name this git build refuses itself
    await assert.rejects(createLane(db, realDeps(), { name: "relay-b", cwd: repo, mission_id, base: bad }), (err: unknown) => {
      assert.ok(err instanceof LaneRefusal, bad);
      assert.match(err.message, /is not a branch name Align can start a lane from\. The name goes into commands you may paste into a shell, so it can hold no space and none of/, bad);
      return true;
    });
    assert.equal(listLanes(db).length, 0, bad);
  }
  // Ordinary names still work, a slash, dots, a plus and non-ASCII letters among them.
  await git(["branch", "release/1.2+hotfix"], repo);
  const ok = await createLane(db, realDeps(), { name: "relay-c", cwd: repo, mission_id, base: "release/1.2+hotfix" });
  assert.equal(ok.base_branch, "release/1.2+hotfix");
  // A row stored before the rule (or by hand) with such a base: the switch and rebase steps quote it.
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  const weird = "main;touch${IFS}pwned|sh";
  assert.equal((await nodeGit.run(["rev-parse", "--verify", "--quiet", `refs/heads/${weird}`], repo)).code, 0, "the branch exists");
  db.prepare("UPDATE lanes SET base_branch = ? WHERE lane_id = 'ln_relay-a'").run(weird);
  const res = await landLane(db, realDeps(), lane, { allowUnverified: true });
  assert.ok(!res.ok);
  assert.equal(res.next, `Switch it with git -C ${sq(repo)} switch 'main;touch\${IFS}pwned|sh', then run align lane land relay-a again.`);
  // Pasting that step runs no second command (the quoted name is one word for git).
  const pasted = await realExec(process.env)("/bin/sh", ["-c", res.next.replace(/^Switch it with /, "").replace(/, then run .*$/, "")], { timeoutMs: 30_000, maxBuffer: 1 << 20, env: process.env, cwd: repo });
  assert.equal(fs.existsSync(path.join(repo, "pwned")), false, `nothing was run: ${pasted.stderr}`);
  await git(["switch", "-q", "main"], repo);
  // The rebase step after the base moved on.
  await git(["switch", "-q", weird], repo);
  await commitFile(repo, "README.md", "synthetic repository, moved on\n");
  const moved = await landLane(db, realDeps(), lane, { allowUnverified: true });
  assert.ok(!moved.ok);
  assert.equal(moved.next, `Rebase the lane yourself with git -C ${sq(lane.worktree_path)} rebase 'main;touch\${IFS}pwned|sh', check it again, then run align lane land relay-a again.`);
  assert.equal(fs.existsSync(path.join(repo, "pwned")), false);
});

test("landLane with a tip lands exactly that commit, and refuses when the lane's branch moved after the person approved it", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  const reviewed = await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  const tip = await laneTip(realDeps(), lane);
  assert.deepEqual(tip, { sha: reviewed, ahead: 1 });
  // The lane's agent commits once more while the window is open.
  const extra = await commitFile(lane.worktree_path, "src/relay/b.ts", "export const b = 1;\n");
  const main0 = await rev(repo, "main");
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: true, tip: tip!.sha }), {
    ok: false, reason: `lane/relay-a moved to commit ${extra.slice(0, 12)} after you approved landing commit ${reviewed.slice(0, 12)}, so the lane was not landed.`,
    next: "Look at what changed in the lane, then run align lane land relay-a again.",
  });
  assert.equal(await rev(repo, "main"), main0, "nothing landed");
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  // A tip that could not be read before the window: refused at the same step.
  const unread = await landLane(db, realDeps(), lane, { allowUnverified: true, tip: null });
  assert.ok(!unread.ok && /could not read which commit lane\/relay-a was on before your approval/.test(unread.reason));
  assert.equal(await rev(repo, "main"), main0);
  // The tip as it is now: exactly it lands.
  const now = await laneTip(realDeps(), lane);
  assert.deepEqual(now, { sha: extra, ahead: 2 });
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: true, tip: now!.sha }), { ok: true });
  assert.equal(await rev(repo, "main"), extra);
  // No branch, no repository: no tip.
  assert.equal(await laneTip(realDeps(), { repo_root: repo, git_branch: "lane/relay-a", base_branch: "main" }), null, "the branch was removed when it landed");
  assert.equal(await laneTip(realDeps(), { repo_root: "/synthetic/nowhere", git_branch: "lane/relay-a", base_branch: "main" }), null);
});

test("landLane on real git refuses uncommitted changes, a main checkout off the base branch, and a base that moved on (with the rebase command); it never rebases", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  const wt = lane.worktree_path;
  await commitFile(wt, "src/relay/a.ts", "export const a = 2;\n");
  const land = () => landLane(db, realDeps(), lane, { allowUnverified: true });
  fs.writeFileSync(path.join(wt, "notes.txt"), "not committed\n");
  assert.deepEqual(await land(), {
    ok: false, reason: "Lane ln_relay-a has 1 file with changes that are not committed, so it was not landed.", next: `Commit them in ${wt} (or remove them), then run align lane land relay-a again.`,
  });
  fs.rmSync(path.join(wt, "notes.txt"));
  // The lane folder switched off its branch.
  await git(["switch", "-q", "--detach"], wt);
  assert.deepEqual(await land(), {
    ok: false, reason: `The lane folder ${wt} is on no branch (a detached HEAD), not on its branch lane/relay-a, so the lane was not landed.`,
    next: `Switch it back with git -C ${sq(wt)} switch lane/relay-a, then run align lane land relay-a again.`,
  });
  await git(["switch", "-q", "lane/relay-a"], wt);
  // The main checkout on another branch.
  await git(["switch", "-q", "-c", "synthetic/other"], repo);
  assert.deepEqual(await land(), {
    ok: false, reason: `The main checkout ${repo} is on synthetic/other, not on main, the branch lane ln_relay-a started from, so it was not landed.`,
    next: `Switch it with git -C ${sq(repo)} switch main, then run align lane land relay-a again.`,
  });
  await git(["switch", "-q", "main"], repo);
  // main moved on: no fast-forward, and nothing is rebased.
  const moved = await commitFile(repo, "README.md", "synthetic repository, moved on\n");
  const laneHead = await rev(repo, "lane/relay-a");
  assert.deepEqual(await land(), {
    ok: false, reason: "main moved on since lane ln_relay-a started, so the lane cannot land as a fast-forward. Align never rebases on its own.",
    next: `Rebase the lane yourself with git -C ${sq(wt)} rebase main, check it again, then run align lane land relay-a again.`,
  });
  assert.equal(await rev(repo, "main"), moved);
  assert.equal(await rev(repo, "lane/relay-a"), laneHead, "the lane was not rebased");
  assert.ok(fs.existsSync(wt));
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  // The step offered works.
  await git(["rebase", "-q", "main"], wt);
  const rebased = await rev(wt, "HEAD");
  assert.deepEqual(await land(), { ok: true });
  assert.equal(await rev(repo, "main"), rebased);
  assert.match(fs.readFileSync(path.join(repo, "README.md"), "utf8"), /moved on/);
  assert.equal(fs.readFileSync(path.join(repo, "src", "relay", "a.ts"), "utf8"), "export const a = 2;\n");
});

test("laneEvidence: a tree-changing git command in the lane after the passing check makes the lane unverified again; commits and reads do not", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const mission_id = laneMission(db, repo);
  const lane: LaneRow = {
    lane_id: "ln_relay-a", mission_id, repo_root: repo, worktree_path: `${repo}.worktrees/relay-a`, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: "[]", owner_session_id: null, owner_harness: null, status: "active", created_at: LAND_NOW, updated_at: LAND_NOW,
  };
  return (async () => {
    await personCheck(db, mission_id, CHECK);
    laneEdit(db, lane);
    laneCheck(db, lane, CHECK);
    const evidence = () => laneEvidence(db, lane, fakeVerifier(), { now: LAND_NOW + 60 * MIN_MS });
    assert.equal(evidence(), "verified");
    let ts = lane.created_at + 10 * MIN_MS;
    const gitRow = (command: string, status = "ok") => seedEvent(db, {
      session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(lane.worktree_path, lane.git_branch), repo_root: lane.worktree_path, git_branch: lane.git_branch,
      kind: "git", target: command, status, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: ++ts,
    });
    // Recording and reading the tree changes nothing.
    for (const c of ["git commit -am wip", "git status", "git log --oneline", "git diff", "git add -A", "git push origin lane/relay-a"]) gitRow(c);
    assert.equal(evidence(), "verified");
    // Each of these changes the files after the check ran: unverified until the check passes again.
    for (const c of ["git rebase main", "git merge main", "git pull --rebase", "git cherry-pick deadbeef", "git reset --hard HEAD~1", "git checkout --theirs src/relay.ts",
      "git stash pop", "git am fix.patch", "git apply fix.patch", "git restore --source=main src/relay.ts", "git -C sub revert HEAD", "git merge other"]) {
      const status = c === "git merge other" ? "error" : "ok";
      gitRow(c, status);
      assert.equal(evidence(), "unverified", c);
      laneCheck(db, lane, CHECK, "ok", ++ts + 30_000);
      ts += 30_000;
      assert.equal(evidence(), "verified", `${c}, then the check again`);
    }
    // A denied one never ran.
    gitRow("git rebase main", "denied");
    assert.equal(evidence(), "verified");
    // Shell commands that write files over the lane's (the ingest path records redirections, tee and sed -i as edits).
    // Each row carries the is_verify value ingest writes for it: every test, build or lint run is marked, a fixer and
    // a compound line with a build or test step included.
    const shellRow = (command: string) => seedEvent(db, {
      session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(lane.worktree_path, lane.git_branch), repo_root: lane.worktree_path, git_branch: lane.git_branch,
      kind: "shell", target: command, status: "ok", exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: isVerifyCommand(command) ? 1 : 0, ts: ++ts,
    });
    // Reads, report-only formatter runs, writes outside the lane folder, writes to files that are not code (notes,
    // docs, logs) and deletions in build output or caches change none of its code.
    for (const c of ["ls src", "cat src/relay.ts", "npm run lint", "perl -ne 'print' src/relay.ts", "npx prettier --check src", "npx eslint src", "cargo fmt --check",
      "black --check src", "rm /tmp/relay-synthetic.log", "cp src/relay.ts /tmp/relay-copy.ts", "tar -czf /tmp/relay.tgz src", "mkdir -p build",
      "npm run format:check", "pnpm fmt-check", "ruff check .", "npx biome check .", "rm -rf dist", "rm -rf node_modules/.cache", "rm -f coverage/lcov.info",
      "rm -rf dist/* && npm run build", "touch NOTES.md", "mv README.md docs/README.md", "rm -f *.log", `touch ${lane.worktree_path}/docs/relay-notes.md`,
      "unzip -o /tmp/relay-docs.zip -d /tmp/relay-docs"]) shellRow(c);
    assert.equal(evidence(), "verified");
    for (const c of ["cp /synthetic/elsewhere/relay.ts src/relay.ts", "mv src/a.ts src/b.ts", "patch -p1 < fix.diff", "perl -pi -e 's/a/b/' src/relay.ts",
      "cd src && rsync -a /synthetic/elsewhere/ ./", "sudo install -m 644 relay.ts src/", "ditto /synthetic/elsewhere src/relay",
      // Deleting, touching, truncating, linking and unpacking files in the lane.
      "rm src/legacy.ts", "rm -rf src/relay/old", "rmdir src/empty", "touch src/relay.ts", "truncate -s 0 src/relay.ts", "ln -sf other.ts src/relay.ts",
      "unlink src/relay.ts", `rm ${lane.worktree_path}/src/relay.ts`, "tar -xzf vendor.tgz", "tar xf vendor.tar", "unzip -o gen.zip", "unzip -o /tmp/relay-gen.zip",
      "find src -name '*.orig' -delete", "xargs rm < stale.txt",
      // One path outside the lane does not excuse another inside it.
      "rm /tmp/relay-synthetic.log src/legacy.ts", "touch /tmp/relay.stamp src/relay.ts", "mv src/legacy.ts /tmp/",
      // Paths that cannot be judged, a code file in an output folder written (not deleted), the whole folder, .env.
      "rm -rf $OUT", "rm -rf src/*", "rm -rf ../relay-refactor.worktrees/relay-a/src", "cp /synthetic/elsewhere/index.js dist/index.js", "rm -rf .",
      "cp .env.example .env", "rm -rf src/build",
      // Formatters, fixers and generators that rewrite files in place, test, build and lint runs among them.
      "npx prettier --write src", "pnpm exec eslint --fix src", "npx eslint --fix src", "black src", "python -m isort src", "gofmt -w .", "cargo fmt", "ruff format src",
      "ruff check --fix", "ruff check --fix .", "npx biome check --write .", "cargo clippy --fix", "clang-format -i src/relay.c", "npm run format", "pnpm lint:fix",
      "yarn codegen", "go generate ./...",
      // A compound line whose other step is a build or test run.
      "rm -rf src/legacy && npm run build", "cp /tmp/other.ts src/relay.ts && npm test"]) {
      shellRow(c);
      assert.equal(evidence(), "unverified", c);
      laneCheck(db, lane, CHECK, "ok", ++ts + 30_000);
      ts += 30_000;
      assert.equal(evidence(), "verified", `${c}, then the check again`);
    }
    // A line that copies a file into the lane before the check is not a run of the check, so the copy is a change.
    laneCheck(db, lane, `cp .env.example .env && ${CHECK}`, "ok", ++ts + 30_000);
    ts += 30_000;
    assert.equal(evidence(), "unverified");
    laneCheck(db, lane, CHECK, "ok", ++ts + 30_000);
    ts += 30_000;
    assert.equal(evidence(), "verified");
    // More commands after the check than the scan reads: a change further back cannot be ruled out, so the lane is unverified.
    for (let i = 0; i < 200; i++) gitRow("git status");
    assert.equal(evidence(), "unverified", "fails closed past the scan limit");
  })();
});

test("laneEvidence: only runs filed under the lane's own worktree count; a same-named folder on lane/<name> elsewhere, or a copy of the lane, never verifies it", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const mission_id = laneMission(db, repo);
  const lane: LaneRow = {
    lane_id: "ln_relay-a", mission_id, repo_root: repo, worktree_path: `${repo}.worktrees/relay-a`, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: "[]", owner_session_id: null, owner_harness: null, status: "active", created_at: LAND_NOW, updated_at: LAND_NOW,
  };
  const ws = workstreamId(lane.worktree_path, lane.git_branch);
  return (async () => {
    await personCheck(db, mission_id, CHECK);
    laneEdit(db, lane);
    laneCheck(db, lane, CHECK, "error");
    const evidence = () => laneEvidence(db, lane, fakeVerifier(), { now: LAND_NOW + 60 * MIN_MS });
    assert.equal(evidence(), "failing");
    // The same session moves to another folder named relay-a on a branch named lane/relay-a and runs the check there:
    // the row has the lane's workstream id but another repository folder.
    for (const elsewhere of ["/synthetic/elsewhere/relay-a", "/synthetic/scratch/relay-a"]) {
      assert.equal(workstreamId(elsewhere, "lane/relay-a"), ws);
      seedEvent(db, {
        session_id: "ses_synthetic_lane_w", workstream_id: ws, repo_root: elsewhere, git_branch: "lane/relay-a",
        kind: "shell", target: CHECK, status: "ok", exit_code: 0, cmd_prefix: null, is_test: 1, is_verify: 1, ts: lane.created_at + 10 * MIN_MS, duration_ms: 30_000,
      });
      assert.equal(evidence(), "failing", elsewhere);
    }
    // A passing run in the lane itself verifies it.
    laneCheck(db, lane, CHECK, "ok", lane.created_at + 12 * MIN_MS);
    assert.equal(evidence(), "verified");
  })();
});

test("laneEvidence: a run filed under the lane folder's realpath twin (a hook cwd under /var for a lane stored under /private/var) still counts", () => {
  const { db } = tmpDb();
  const given = tmpDir("align-lane-twin-");
  const wt = path.join(given, "relay-refactor.worktrees", "relay-a");
  fs.mkdirSync(wt, { recursive: true });
  const real = fs.realpathSync.native(wt);
  const mission_id = laneMission(db, path.join(given, "relay-refactor"));
  // The lane stores the realpath (createLane resolves it); the hook's cwd gave the other form.
  const lane: LaneRow = {
    lane_id: "ln_relay-a", mission_id, repo_root: path.join(given, "relay-refactor"), worktree_path: real, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: "[]", owner_session_id: null, owner_harness: null, status: "active", created_at: LAND_NOW, updated_at: LAND_NOW,
  };
  return (async () => {
    await personCheck(db, mission_id, CHECK);
    seedEvent(db, {
      session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(real, "lane/relay-a"), repo_root: wt, git_branch: "lane/relay-a",
      kind: "shell", target: CHECK, status: "ok", exit_code: 0, cmd_prefix: null, is_test: 1, is_verify: 1, ts: lane.created_at + 5 * MIN_MS, duration_ms: 30_000,
    });
    assert.equal(laneEvidence(db, lane, fakeVerifier(), { now: LAND_NOW + 60 * MIN_MS }), "verified");
  })();
});

test("laneEvidence: a code edit to a lane file made from outside the lane's workstream after the passing check makes the lane unverified until the check passes again", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const mission_id = laneMission(db, repo);
  const lane: LaneRow = {
    lane_id: "ln_relay-a", mission_id, repo_root: repo, worktree_path: `${repo}.worktrees/relay-a`, git_branch: "lane/relay-a", base_branch: "main",
    port_start: 24100, port_end: 24109, leased_globs_json: "[]", owner_session_id: null, owner_harness: null, status: "active", created_at: LAND_NOW, updated_at: LAND_NOW,
  };
  return (async () => {
    await personCheck(db, mission_id, CHECK);
    laneEdit(db, lane);
    laneCheck(db, lane, CHECK);
    const evidence = () => laneEvidence(db, lane, fakeVerifier(), { now: LAND_NOW + 60 * MIN_MS });
    assert.equal(evidence(), "verified");
    const outside = (target: string, ts: number, status = "ok") => seedEvent(db, {
      session_id: "ses_synthetic_main", workstream_id: "relay-refactor@main", repo_root: repo, git_branch: "main",
      kind: "file_edit", target, status, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts,
    });
    // Edits that do not touch the lane's code: a main-checkout file, a file in a folder whose name only starts like the
    // lane's, a docs file in the lane, a denied edit, and an outside edit before the check started.
    outside(`${repo}/src/relay.ts`, lane.created_at + 10 * MIN_MS);
    outside(`${repo}.worktrees/relay-ab/src/relay.ts`, lane.created_at + 10 * MIN_MS);
    outside(`${lane.worktree_path}/README.md`, lane.created_at + 10 * MIN_MS);
    outside(`${lane.worktree_path}/src/relay.ts`, lane.created_at + 10 * MIN_MS, "denied");
    outside(`${lane.worktree_path}/src/early.ts`, lane.created_at + 2 * MIN_MS);
    assert.equal(evidence(), "verified");
    // The main checkout's session edits a lane file by its absolute path after the check passed.
    outside(`${lane.worktree_path}/src/relay.ts`, lane.created_at + 11 * MIN_MS);
    assert.equal(evidence(), "unverified");
    // The check passes again in the lane after that edit.
    laneCheck(db, lane, CHECK, "ok", lane.created_at + 20 * MIN_MS);
    assert.equal(evidence(), "verified");
  })();
});

test("landLane on real git refuses a verified lane whose branch was rebased after the check passed (no row: a terminal Align does not watch), until the check passes again", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  await personCheck(db, mission_id, CHECK);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id });
  await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  // The check passed on this tree. Real git stamps its history with the real clock, so the run is placed in real time.
  const passedAt = Date.now() - 10 * 60_000;
  laneEdit(db, lane, passedAt - 5 * 60_000);
  laneCheck(db, lane, CHECK, "ok", passedAt);
  assert.equal(laneEvidence(db, lane, fakeVerifier(), { now: Date.now() }), "verified");
  // main moved on; the lane is rebased onto it outside any agent (no exec_events row), bringing in work no check ran on.
  const start = await rev(repo, "main");
  await commitFile(repo, "src/relay/b.ts", "export const b = 1;\n", "synthetic main change");
  await git(["rebase", "-q", "main"], lane.worktree_path);
  const rebased = await rev(lane.worktree_path, "HEAD");
  const land = () => landLane(db, realDeps(), lane, { allowUnverified: false, verifier: fakeVerifier() });
  const refused = await land();
  assert.ok(!refused.ok);
  assert.match(refused.reason, /^The branch lane\/relay-a changed after `\.\/scripts\/check\.sh` last passed in lane ln_relay-a \(git: rebase.* refs\/heads\/lane\/relay-a.*\), so the check says nothing about the tree that would land, and the lane was not landed\.$/);
  assert.equal(refused.next, "Run `./scripts/check.sh` in the lane again, then run align lane land relay-a again, or land it anyway with align lane land relay-a --unverified (this asks for your approval key).");
  assert.notEqual(await rev(repo, "main"), rebased, "nothing landed");
  assert.notEqual(await rev(repo, "main"), start, "main kept its own commit");
  assert.equal(rowOf(db, "ln_relay-a")?.status, "active");
  // The check passes again after the rebase: it lands. (That a plain commit or an amend after the check does not count
  // is shown by the reflog table test below.)
  laneCheck(db, lane, CHECK, "ok", Date.now() + 2_000 + 30_000);
  assert.deepEqual(await landLane(db, realDeps(Date.now() + 60_000), lane, { allowUnverified: false, verifier: fakeVerifier() }), { ok: true });
  assert.equal(await rev(repo, "main"), rebased);
});

test("landLane reads the lane branch's history: each rewrite kind after the check refuses, so do an unreadable history, an unnamed entry and one in the check's own second; commits and amends land", async () => {
  // A fake git answers `git log -g` with the entries of each case; the main checkout is on main and every other step
  // succeeds, so a case with no rewrite lands. The check started at PASS + 500 ms (laneCheck runs last 30 s), half way
  // through a second: git keeps whole seconds, so an entry stamped with that second may be after it.
  const repo = fs.realpathSync(tmpDir("align-mc-lanes-reflog-"));
  const PASS = 1_800_000_000_000;
  const sec = (ms: number) => Math.floor(ms / 1000);
  const entry = (n: number, at: number, subject: string) => `refs/heads/lane/x@{${sec(at)}}\t${subject}`;
  const before = entry(9, PASS - 60_000, "commit: before the check");
  const cases: { name: string; log: { code: number; stdout?: string; stderr?: string }; refuse: RegExp | null }[] = [
    ...["rebase (finish): refs/heads/lane/x onto 1234abcd", "rebase finished: refs/heads/lane/x onto 1234abcd", "rebase -i (finish): returning to refs/heads/lane/x",
      "merge main: Fast-forward", "pull --rebase: checkout 1234abcd", "pull: Fast-forward", "reset: moving to HEAD~1", "cherry-pick: synthetic fix", "revert: Revert synthetic",
      "am: synthetic patch", "commit (merge): Merge branch 'main'", "commit (cherry-pick): synthetic fix", "branch: Reset to main"].map((subject) => ({
      name: subject, log: { code: 0, stdout: [entry(0, PASS + 120_000, subject), before].join("\n") }, refuse: new RegExp(`\\(git: ${subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 30)}`),
    })),
    { name: "git cannot read the history", log: { code: 128, stderr: "fatal: ambiguous argument 'refs/heads/lane/x'" }, refuse: /\(git could not read the branch's history: / },
    { name: "an entry with no subject", log: { code: 0, stdout: [entry(0, PASS + 120_000, ""), before].join("\n") }, refuse: /\(an unnamed change\)/ },
    { name: "a rewrite in the same whole second as the check's start", log: { code: 0, stdout: [entry(0, PASS, "reset: moving to HEAD~1"), before].join("\n") }, refuse: /\(git: reset: moving to HEAD~1\)/ },
    { name: "a rewrite in the second before the check's start", log: { code: 0, stdout: [entry(0, PASS - 1_000, "reset: moving to HEAD~1")].join("\n") }, refuse: null },
    { name: "commits and amends after the check", log: { code: 0, stdout: [entry(0, PASS + 300_000, "commit (amend): synthetic"), entry(1, PASS + 200_000, "commit: synthetic"), before].join("\n") }, refuse: null },
  ];
  let i = 0;
  for (const c of cases) {
    const { db } = tmpDb();
    const mission_id = laneMission(db, repo);
    await personCheck(db, mission_id, CHECK);
    const name = `rl-${++i}`;
    const lane = seedLane(db, { name, mission_id, repo_root: repo, created_at: PASS - 10 * 60_000, git_branch: "lane/x" });
    laneEdit(db, lane, PASS - 5 * 60_000);
    laneCheck(db, lane, CHECK, "ok", PASS + 30_500);
    assert.equal(laneEvidence(db, lane, fakeVerifier(), { now: PASS + 60 * 60_000 }), "verified", c.name);
    const git = fakeGit((call) => {
      if (call.args.includes("log") && call.args.includes("-g")) return c.log;
      if (call.args.join(" ") === "rev-parse --abbrev-ref HEAD") return { code: 0, stdout: "main\n" };
      return { code: 0 };
    });
    const res = await landLane(db, deps({ git, now: () => PASS + 60 * 60_000 }), lane, { allowUnverified: false, verifier: fakeVerifier() });
    assert.ok(git.calls.some((call) => call.args.includes("-g")), `${c.name}: the history was read`);
    if (c.refuse === null) {
      assert.deepEqual(res, { ok: true }, c.name);
    } else {
      assert.ok(!res.ok, c.name);
      assert.match(res.reason, /^The branch lane\/x changed after `\.\/scripts\/check\.sh` last passed in lane /, c.name);
      assert.match(res.reason, c.refuse, c.name);
      assert.ok(!git.calls.some((call) => call.args.includes("merge")), `${c.name}: nothing merged`);
    }
  }
});

test("createLane and landLane on real git run no repository hook (core.hooksPath=/dev/null); plain git runs them for the same steps", posixOnly, async () => {
  const repo = await gitRepo();
  const marks = fs.realpathSync(tmpDir("align-mc-lanes-marks-"));
  const hooks = path.join(fs.realpathSync(tmpDir("align-mc-lanes-hooks-")), "hooks");
  fs.mkdirSync(hooks);
  for (const name of ["post-checkout", "post-merge", "reference-transaction", "post-commit"]) {
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ran >> '${path.join(marks, name)}'\nexit 0\n`);
    fs.chmodSync(path.join(hooks, name), 0o755);
  }
  // What an agent working in the repository could write into its shared .git/config.
  await git(["config", "core.hooksPath", hooks], repo);
  const ran = (): string[] => fs.readdirSync(marks).sort();
  // Control: the same steps through plain git start every hook.
  const plainExec = realExec(process.env);
  const plain = async (args: string[], cwd: string): Promise<void> => {
    const r = await plainExec("git", args, { timeoutMs: 30_000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, cwd });
    assert.equal(r.code, 0, `plain git ${args.join(" ")}: ${r.stderr}`);
  };
  const c1 = path.join(path.dirname(repo), "control-1");
  const c2 = path.join(path.dirname(repo), "control-2");
  await plain(["worktree", "add", "-q", "-b", "synthetic/control-1", c1, "main"], repo);
  fs.writeFileSync(path.join(c1, "c.txt"), "control\n");
  await plain(["add", "c.txt"], c1);
  await plain(["commit", "-q", "-m", "synthetic control"], c1);
  await plain(["worktree", "add", "-q", "-b", "synthetic/control-2", c2, "main"], repo);
  await plain(["merge", "-q", "--ff-only", "synthetic/control-1"], c2);
  assert.deepEqual(ran(), ["post-checkout", "post-commit", "post-merge", "reference-transaction"], "the control run starts every hook");
  fs.rmSync(marks, { recursive: true, force: true });
  fs.mkdirSync(marks);
  // Through createLane, a commit through nodeGit, and landLane (worktree add, merge --ff-only, worktree remove, branch -d).
  const { db } = tmpDb();
  const mission_id = laneMission(db, repo);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  const head = await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: true }), { ok: true });
  assert.equal(await rev(repo, "main"), head);
  assert.deepEqual(ran(), [], "no hook ran");
});

// ---------------------------------------------------------------------------------------------------------------------
// The lease step of the mission guard, through handleHook (B4.3 step 8)

const LEASE_MANIFEST: Manifest = {
  id: "synthetic-adapter", file: "/synthetic/adapters/synthetic.json", detect: [], steering_files: [],
  hooks: { events: { Before: "pre_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id", cwd: "dir" } },
};
const leaseManifests = new Map([[LEASE_MANIFEST.id, LEASE_MANIFEST]]);

/** The reason in a deny output of `flavor` (hooks/handler.ts denyOutput). */
function denyReason(flavor: string, out: { stdout: string }): string {
  const parsed = JSON.parse(out.stdout) as Record<string, any>;
  if (flavor === "claude" || flavor === "codex") return String(parsed.hookSpecificOutput.permissionDecisionReason);
  if (flavor === "cursor") return String(parsed.agent_message);
  return String(parsed.reason);
}

test("handleHook: an edit of another lane's leased file is refused in every flavor's own deny shape with the B7 text, recorded as denied, with no lock live; enforceMission false lets it run", () => {
  const { db, home } = tmpDb();
  seedLane(db, { name: "relay-a", globs: ["src/relay/**"], owner_session_id: "ses_synthetic_lane_owner", owner_harness: "codex" });
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM scope_modes").get() as { n: number }).n), 0, "no mode");
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM permanent_boundaries").get() as { n: number }).n), 0, "no boundary");
  const file = `${REPO}/src/relay/a.ts`;
  const B7 = "File `src/relay/a.ts` is leased by lane `ln_relay-a` (Codex). Work on your leased files or request handoff.";
  const patch = "*** Begin Patch\n*** Update File: src/relay/a.ts\n@@\n-a\n+b\n*** End Patch\n";
  const edits: [string, string, Record<string, unknown>][] = [
    ["claude", "PreToolUse", { session_id: "ses_synthetic_l_claude", cwd: REPO, tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" }, tool_use_id: "call_l_1" }],
    ["claude", "PreToolUse", { session_id: "ses_synthetic_l_claude", cwd: REPO, tool_name: "Write", tool_input: { file_path: file, content: "b" }, tool_use_id: "call_l_2" }],
    ["codex", "PreToolUse", { session_id: "ses_synthetic_l_codex", cwd: REPO, tool_name: "apply_patch", tool_input: { input: patch }, tool_use_id: "call_l_3" }],
    ["gemini", "BeforeTool", { session_id: "ses_synthetic_l_gemini", cwd: REPO, tool_name: "write_file", tool_input: { file_path: file, content: "b" } }],
    ["antigravity", "PreToolUse", { conversation_id: "ses_synthetic_l_ag", cwd: REPO, tool_name: "write_to_file", tool_input: { TargetFile: JSON.stringify(file), CodeContent: "\"b\"" } }],
    ["opencode", "PreToolUse", { sessionID: "ses_synthetic_l_oc", directory: REPO, tool: "edit", args: { filePath: file, oldString: "a", newString: "b" }, callID: "call_l_4" }],
    ["cursor", "preToolUse", { conversation_id: "ses_synthetic_l_cursor", cwd: REPO, tool_name: "edit_file", tool_input: { target_file: file, code_edit: "b" }, generation_id: "gen_l_1" }],
    ["synthetic-adapter", "Before", { run: { id: "ses_synthetic_l_manifest" }, dir: REPO, call: { id: "call_l_5", name: "Edit", args: { file_path: file } } }],
  ];
  const flavors = new Set<string>();
  let n = 0;
  for (const [harness, event, body] of edits) {
    const input = parseHookInput(harness, event, body, leaseManifests) as HookInput;
    assert.ok(input, harness);
    flavors.add(input.flavor);
    const out = handleHook(db, home, input, MC_T0 + ++n, true, null, false, true, true);
    const what = `${harness} ${String(input.tool_name)}`;
    assert.equal(isDenyOutput(input.flavor, out), true, `${what}: ${out.stdout}`);
    assert.equal(denyReason(input.flavor, out), B7, what);
    const row = db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id DESC LIMIT 1").get(input.session_id) as { status: string; error_summary: string | null };
    assert.deepEqual({ ...row }, { status: "denied", error_summary: GUARD_LAYER_LABELS.lease }, what);
    // The same call from a client that only reports (enforceMission false) runs.
    const off = handleHook(db, home, { ...input, call_id: `${input.call_id ?? "c"}-off` }, MC_T0 + ++n, true, null, false, false, false);
    assert.equal(isDenyOutput(input.flavor, off), false, `${what}: enforceMission false`);
  }
  assert.deepEqual([...flavors].sort(), ["antigravity", "claude", "codex", "cursor", "gemini-cli", "manifest", "opencode"]);

  const call = (session_id: string, cwd: string, tool_name: string, tool_input: Record<string, unknown>) =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name, tool_input, tool_use_id: `call_l_${++n}` }, new Map())!, MC_T0 + n, true, null, false, true, true);
  // A file a shell command writes is checked too; a read, a file outside the lease and a plain command run.
  const shell = call("ses_synthetic_l_claude", REPO, "Bash", { command: "echo synthetic > src/relay/b.ts" });
  assert.equal(denyReason("claude", shell), "File `src/relay/b.ts` is leased by lane `ln_relay-a` (Codex). Work on your leased files or request handoff.");
  assert.equal(call("ses_synthetic_l_claude", REPO, "Read", { file_path: file }).exit_code, 0);
  assert.equal(call("ses_synthetic_l_claude", REPO, "Edit", { file_path: `${REPO}/src/ui/b.ts`, old_string: "a", new_string: "b" }).exit_code, 0);
  assert.equal(call("ses_synthetic_l_claude", REPO, "Bash", { command: "npm test" }).exit_code, 0);
  // Inside the lane's own worktree its lease is free; the lane's owner editing the leased file from the main checkout
  // gets the same B7 text (the work belongs in the lane).
  assert.equal(call("ses_synthetic_l_in_lane", WT_A, "Edit", { file_path: `${WT_A}/src/relay/a.ts`, old_string: "a", new_string: "b" }).exit_code, 0);
  assert.equal(denyReason("claude", call("ses_synthetic_lane_owner", REPO, "Edit", { file_path: file, old_string: "a", new_string: "b" })), B7);
  // Another lane of the repository is refused the leased file in its own worktree.
  seedLane(db, { name: "ui-b", port_start: 24110, port_end: 24119 });
  assert.equal(denyReason("claude", call("ses_synthetic_l_in_b", WT_B, "Edit", { file_path: `${WT_B}/src/relay/a.ts`, old_string: "a", new_string: "b" })), B7);
});

test("handleHook: a shell or git command that deletes, moves, copies onto, touches, patches or restores another lane's leased file is refused with the B7 text (R1-27)", () => {
  const { db, home } = tmpDb();
  seedLane(db, { name: "relay-a", globs: ["src/relay/**"], owner_session_id: "ses_synthetic_lane_owner", owner_harness: "codex" });
  seedLane(db, { name: "ui-b", port_start: 24110, port_end: 24119 });
  let n = 0;
  const call = (session_id: string, cwd: string, command: string) =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_l27_${++n}` }, new Map())!, MC_T0 + n, true, null, false, true, true);
  const B7 = /^File `[^`]*` is leased by lane `ln_relay-a` \(Codex\)\. Work on your leased files or request handoff\.$/;
  const refused = [
    "rm src/relay/a.ts", "rm -f src/relay/a.ts src/ui/b.ts", "unlink src/relay/a.ts", "mv src/a.ts src/relay/x.ts", "mv src/relay/a.ts src/other.ts", "cp template.ts src/relay/a.ts",
    "cp /tmp/x.ts src/relay/a.ts", "cp template.ts src/relay/", "touch src/relay/x.ts", "truncate -s 0 src/relay/a.ts", "patch src/relay/x.ts < p.diff",
    "git rm src/relay/a.ts", "git rm -r src/relay", "git mv src/relay/a.ts src/other.ts", "git checkout -- src/relay/a.ts", "git checkout HEAD~1 src/relay/a.ts",
    "git restore src/relay/a.ts", "git restore --source HEAD~2 src/relay", "git clean -fd src", "rm -rf src/relay", "rm -rf src", "rm src/relay/*.ts",
    "find src/relay -name '*.ts' -delete", "npx prettier --write src/relay", `rm -rf ${REPO}`,
  ];
  for (const [sid, cwd] of [["ses_synthetic_l27_main", REPO], ["ses_synthetic_l27_ui", WT_B]] as const) {
    for (const command of refused) {
      const out = call(sid, cwd, command);
      assert.equal(isDenyOutput("claude", out), true, `${command} from ${cwd}: ${out.stdout}`);
      assert.match(denyReason("claude", out), B7, `${command} from ${cwd}`);
    }
  }
  // What the lease does not cover: files outside it, reads and copies of a leased file, a branch switch, a delete of
  // files that match no lease, and the lane's own worktree.
  for (const command of ["rm src/ui/a.ts", "git rm src/ui/a.ts", "cp src/relay/a.ts /tmp/copy.ts", "git checkout main", "rm *.log", "rm -rf build", "git status", "ls src/relay", "touch src/ui/x.ts"]) {
    const out = call("ses_synthetic_l27_main", REPO, command);
    assert.equal(isDenyOutput("claude", out), false, `${command}: ${out.stdout}`);
  }
  for (const command of ["rm src/relay/a.ts", "git checkout -- src/relay/a.ts", "rm -rf src/relay"]) {
    assert.equal(isDenyOutput("claude", call("ses_synthetic_l27_in_a", WT_A, command)), false, `${command} in the lane's own worktree`);
  }
});

test("checkMission: a fault in the lease step gives back the approval an earlier step took and follows the failure rule", async () => {
  const { db, home } = tmpDb();
  const { checkMission, resetGuardLogForTests } = await import("../../src/supervision/engine/mission-guard.ts");
  const { normalizeTool } = await import("../../src/supervision/engine/normalize.ts");
  const { addBoundary } = await import("../../src/supervision/engine/boundaries.ts");
  const { approveActionRow, getAction } = await import("../../src/supervision/engine/actions.ts");
  setGuardVerifier(fakeVerifier());
  seedLane(db, { name: "relay-a", globs: ["src/relay/**"], owner_harness: "claude-code" });
  const session = { session_id: "ses_synthetic_lease_guard", mission_id: null, workstream_id: "relay-refactor@main", repo_root: null, git_branch: null };
  const view = (tool_name: string, tool_input: Record<string, unknown>) => ({
    harness: "claude-code", flavor: "claude", tool_name, tool_input, cwd: REPO, items: normalizeTool(tool_name, tool_input, REPO).items, session_id: session.session_id, call_id: null,
  }) as never;
  const B7 = "File `src/relay/a.ts` is leased by lane `ln_relay-a` (Claude Code). Work on your leased files or request handoff.";
  // A send whose answer is written into the leased file cannot be held (send-seal.ts), so no approval is taken for it.
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", MC_T0);
  const both = view("Bash", { command: "curl -X POST https://hooks.example.test/relay -d synthetic > src/relay/a.ts" });
  const refused = checkMission(db, home, fakeVerifier(), both, session, MC_T0);
  assert.deepEqual([refused.layer, refused.action_id], ["boundary", null]);
  assert.match(refused.reason ?? "", /^Align did not hold this send for approval/);
  const send = view("Bash", { command: "curl -X POST https://hooks.example.test/relay -d synthetic" });
  const held = checkMission(db, home, fakeVerifier(), send, session, MC_T0);
  assert.equal(held.layer, "boundary");
  const id = String(held.action_id);
  const row = getAction(db, id) as { payload_sha256: string };
  const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: row.payload_sha256 }), statement: "Approve the held call? (synthetic)" };
  const proof = await fakeApprovalPort({ now: () => MC_T0 }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0);
  assert.ok(approveActionRow(db, id, row.payload_sha256, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0).ok);
  const consumed = () => (db.prepare("SELECT approval_consumed_at AS at FROM external_actions WHERE action_id = ?").get(id) as { at: number | null }).at;

  // A fault in the lease step on plain local work logs once and lets the call run.
  const edit = view("Edit", { file_path: `${REPO}/src/relay/a.ts` });
  assert.deepEqual(checkMission(db, home, fakeVerifier(), edit, session, MC_T0 + 2_000), { decision: "deny", reason: B7, layer: "lease", action_id: null });
  resetGuardLogForTests();
  const lines: string[] = [];
  const fault = { log: (l: string) => lines.push(l), probe: (st: string) => { if (st === "leases") throw new Error("synthetic fault"); } };
  assert.equal(checkMission(db, home, fakeVerifier(), edit, session, MC_T0 + 3_000, fault).decision, "allow");
  assert.deepEqual(lines, ["Align: the mission guard could not check a call and let it run (synthetic fault).\n"]);
  // The same fault on the approved send denies it (the call was recognized as a send) after its approval was taken.
  const sendFault = checkMission(db, home, fakeVerifier(), send, session, MC_T0 + 4_000, fault);
  assert.equal(sendFault.decision, "deny");
  assert.equal(sendFault.layer, "error");
  assert.equal(consumed(), null, "given back");
  assert.equal(checkMission(db, home, fakeVerifier(), send, session, MC_T0 + 5_000).decision, "allow");
  assert.equal(consumed(), MC_T0 + 5_000, "spent by the retry that runs");
  setGuardVerifier(null);
});

// ---------------------------------------------------------------------------------------------------------------------
// Lane sessions on the lane's mission, and align lane create under a strict mode (PR 4 task 7a)

test("a session in a lane worktree is filed under the lane's mission, so a mission-scoped design_only lock denies an Edit there", posixOnly, async () => {
  const { db, home } = tmpDb();
  const repo = await gitRepo();
  const start = (session_id: string, cwd: string, t: number) =>
    handleHook(db, home, parseHookInput("claude", "SessionStart", { session_id, cwd, source: "startup" }, new Map())!, t, true);
  const missionOf = (session_id: string): string | null =>
    (db.prepare("SELECT mission_id FROM sessions WHERE session_id = ?").get(session_id) as { mission_id: string | null } | undefined)?.mission_id ?? null;
  start("ses_synthetic_main", repo, LAND_NOW);
  const mission_id = missionOf("ses_synthetic_main");
  assert.match(String(mission_id), /^ms_[0-9a-f]{16}$/);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id: String(mission_id) });
  // Control: a plain worktree on another branch is a mission of its own.
  const plainWt = path.join(path.dirname(repo), "relay-refactor-plain");
  await git(["worktree", "add", "-q", "-b", "synthetic/plain", plainWt, "main"], repo);
  start("ses_synthetic_in_lane", lane.worktree_path, LAND_NOW + 1);
  start("ses_synthetic_plain", plainWt, LAND_NOW + 2);
  assert.equal(missionOf("ses_synthetic_in_lane"), mission_id, "the lane's session works on the delegating mission");
  assert.notEqual(missionOf("ses_synthetic_plain"), mission_id);
  assert.equal(missionForFolder(db, lane.worktree_path, LAND_NOW)?.mission_id, mission_id, "align handoff <lane folder> finds the same mission");
  assert.equal(missionForFolder(db, path.join(lane.worktree_path, "src"), LAND_NOW)?.mission_id, mission_id);
  assert.equal(getMission(db, String(mission_id))?.mission_id, mission_id);
  // The person's design_only on the mission holds in the lane.
  setMode(db, { scope: "mission", target_id: String(mission_id), mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic design week.", set_by: "human_cli" }, LAND_NOW + 3, "linux");
  const edit = (session_id: string, cwd: string, t: number) =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", {
      session_id, cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, "src", "relay.ts"), old_string: "a", new_string: "b" }, tool_use_id: `call_synthetic_${t}`,
    }, new Map())!, t, true, null, false, true, true);
  const inLane = edit("ses_synthetic_in_lane", lane.worktree_path, LAND_NOW + 4);
  assert.equal(inLane.exit_code, 2);
  assert.match(String(JSON.parse(inLane.stdout).hookSpecificOutput.permissionDecisionReason), /design.only/i);
  assert.equal(edit("ses_synthetic_plain", plainWt, LAND_NOW + 5).exit_code, 0, "a worktree that is no lane is on its own mission, which no lock names");
  // Once the lane is dropped, its folder no longer maps to a lane.
  assert.deepEqual(await dropLane(db, realDeps(LAND_NOW + 6), lane, { force: true }), { ok: true });
  assert.equal(laneForPath(db, lane.worktree_path, process.platform), null);
});

test("laneCreateRefusal: a session under a session or workstream design_only or draft_only may not create a lane; when Align cannot name the caller it reads every session that may be it", () => {
  const { db, home } = tmpDb();
  const T = LAND_NOW;
  const HOUR = 60 * MIN_MS;
  const repo = fakeWorktreeRepo("relay-lanes-strict", "main");
  const linked = repo.linked("feature-x");
  const elsewhere = fakeWorktreeRepo("unrelated-notes", "main");
  const mission_id = String(seedMission(db, { title: "relay-lanes-strict", repo_root: repo.main }).mission_id);
  const ses = (session_id: string, cwd: string, branch = "main", last = T - 30_000) =>
    seedSession(db, { session_id, mission_id, repo_root: cwd, git_branch: branch, workstream_id: `${path.basename(cwd)}@${branch}`, cwd, started_at: T - HOUR, last_active_at: last });
  ses("ses_synthetic_strict", repo.main);
  ses("ses_synthetic_free", repo.main);
  ses("ses_synthetic_linked", linked, "feature-x");
  ses("ses_synthetic_elsewhere", elsewhere.main);
  const person = (scope: ModeRow["scope"], target_id: string, mode: "design_only" | "draft_only") =>
    setMode(db, { scope, target_id, mode, allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic review week.", set_by: "human_cli" }, T - HOUR, "linux");
  person("session", "ses_synthetic_strict", "design_only");
  const V = fakeVerifier();
  const named = laneCreateText("design_only", true);
  assert.equal(named, "This session is limited to design only by a lock that does not cover other sessions, so it cannot hand work to them. A lane is a new folder for other sessions to work in, so no lane was created. End that lock first; only the person can.");
  assert.equal(laneCreateText("draft_only", false), "Align could not tell which session is running align lane create, and one that may be is limited to draft only by a lock that does not cover other sessions, so no lane was created. End that lock first; only the person can.");
  // A named session is checked alone.
  assert.deepEqual(laneCreateRefusal(db, { session_id: "ses_synthetic_strict", cwd: repo.main }, T, V), { mode: "design_only", session_id: "ses_synthetic_strict", named: true, text: named });
  assert.equal(laneCreateRefusal(db, { session_id: "ses_synthetic_free", cwd: repo.main }, T, V), null);
  // No name (or one the ledger does not have): every recent session in, above or below the folder, or in any
  // worktree of the same repository, is read (fail closed).
  const unnamed = { mode: "design_only", session_id: "ses_synthetic_strict", named: false, text: laneCreateText("design_only", false) };
  assert.deepEqual(laneCreateRefusal(db, { cwd: repo.main }, T, V), unnamed);
  assert.deepEqual(laneCreateRefusal(db, { session_id: "ses_synthetic_unknown", cwd: repo.main }, T, V), unnamed);
  assert.deepEqual(laneCreateRefusal(db, { cwd: path.join(repo.main, "src", "relay") }, T, V), unnamed, "a subfolder");
  assert.deepEqual(laneCreateRefusal(db, { cwd: linked }, T, V), unnamed, "another worktree of the same repository");
  assert.deepEqual(laneCreateRefusal(db, {}, T, V), unnamed, "no folder: every recent session");
  assert.equal(laneCreateRefusal(db, { cwd: elsewhere.main }, T, V), null, "an unrelated folder");
  assert.equal(laneCreateRefusal(db, { cwd: repo.main }, T + LANE_CALLER_RECENT_MS, V), null, "sessions quiet for longer are not taken for the caller");
  // A workstream lock refuses too; a mission lock does not (it covers the lane's sessions, which are filed under it).
  person("workstream", "relay-lanes-strict@main", "draft_only");
  assert.equal(laneCreateRefusal(db, { session_id: "ses_synthetic_free", cwd: repo.main }, T, V)?.mode, "draft_only");
  const other = tmpDb();
  const m2 = String(seedMission(other.db, { title: "relay-lanes-mission", repo_root: repo.main }).mission_id);
  seedSession(other.db, { session_id: "ses_synthetic_m", mission_id: m2, repo_root: repo.main, cwd: repo.main, started_at: T - HOUR, last_active_at: T - 30_000 });
  setMode(other.db, { scope: "mission", target_id: m2, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T - HOUR, "linux");
  assert.equal(laneCreateRefusal(other.db, { session_id: "ses_synthetic_m", cwd: repo.main }, T, V), null);
  assert.equal(laneCreateRefusal(other.db, { cwd: repo.main }, T, V), null);

  // At hook time the guard knows the session: the command is refused for the strict session and runs for the others.
  const bash = (session_id: string, command: string, t: number) =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id, cwd: linked, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_${t}` }, new Map())!, t, true, null, false, true, true);
  const refused = bash("ses_synthetic_strict", "cd ../relay && align lane create relay-b --leases 'src/relay/**'", T + 1);
  assert.equal(refused.exit_code, 2);
  assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecisionReason, named);
  assert.equal(bash("ses_synthetic_strict", "align lane list", T + 2).exit_code, 0);
  assert.equal(bash("ses_synthetic_linked", "align lane create relay-b", T + 3).exit_code, 0);
  for (const cmd of ["align lane create relay-b", "npx align lane create relay-b", "node /synthetic/align/cli.ts lane create x", "ALIGN_X=1 align lane create x", "echo ok; align lane  create\tx"]) {
    assert.equal(laneCreateCommand(cmd), true, cmd);
  }
  for (const cmd of ["align lane list", "align lane created", "malign lane create x", "align lanes create x", "git worktree list"]) assert.equal(laneCreateCommand(cmd), false, cmd);
});

// ---------------------------------------------------------------------------------------------------------------------
// PR 4 task 7: the lanes of the dispatch spawn rung, the work packet's lane lines, and the retired-lane relink

/** A dispatches row on `lane_id` (state linked, rung spawn), inserted as is. */
function laneDispatch(db: Db, dispatch_id: string, mission_id: string, lane_id: string): void {
  db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, lane_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(dispatch_id, mission_id, "codex", "0".repeat(64), "Synthetic task.", "spawn", "linked", lane_id, MC_T0, MC_T0);
}
const laneOfDispatch = (db: Db, id: string): string | null => (db.prepare("SELECT lane_id FROM dispatches WHERE dispatch_id = ?").get(id) as { lane_id: string | null }).lane_id;

test("delegate auto lane (spawn rung): no free lane makes dl-<8hex> from the mission's repository with no leases, reserved for the worker's harness; a lane the person made is never taken, and a freed dl- lane is taken first; the packet names the lane's folder and ports", posixOnly, async (t) => {
  clearDispatchMemory();
  clearMissionModeCache();
  const root = fs.realpathSync(tmpDir("align-mc-lanes-spawn-"));
  const sup = path.join(root, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  t.after(() => db.close());
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  await enableMissionAsPerson(sup, Date.now, { allowSpawn: true });
  const launches: { file: string; args: string[]; o: SpawnLaunchOptions }[] = [];
  const spawn: SpawnDeps = {
    platform: process.platform, env: {}, resolve: (bin) => ({ file: `/synthetic/bin/${bin}` }),
    launch: async (file, args, o) => (launches.push({ file, args, o }), { ok: true, pid: 4242, note: "started" }),
    lanes: realDeps(Date.now()),
  };
  const wake: WakeDeps = { env: {}, run: async () => ({ code: 1, stdout: "", stderr: "" }), start: async () => ({ ok: false, note: "synthetic" }), post: async () => ({ status: 500 }) };
  const first = await delegate(db, { mission_id, harness: "codex", task: "Split the relay module (synthetic)." }, { wake, home: sup, spawn }, Date.now());
  assert.equal(first.rung, "spawn", first.note);
  const name = `dl-${first.dispatch_id.slice(3, 11)}`;
  const made = rowOf(db, `ln_${name}`)!;
  assert.ok(made, "the dispatch made its own lane");
  assert.deepEqual([made.mission_id, made.repo_root, made.worktree_path, made.git_branch, made.leased_globs_json, made.owner_harness, made.owner_session_id],
    [mission_id, repo, worktreeFor(repo, name), `lane/${name}`, "[]", "codex", null]);
  assert.ok(fs.existsSync(made.worktree_path));
  assert.equal((db.prepare("SELECT lane_id FROM dispatches WHERE dispatch_id = ?").get(first.dispatch_id) as { lane_id: string }).lane_id, made.lane_id);
  assert.ok(launches[0].o.input.includes(`Lane: ${made.worktree_path}, ports ${made.port_start}-${made.port_end}`));
  assert.ok(launches[0].o.input.includes(`You are in a lane worktree on branch lane/${name}; commit there; do not push.`));
  assert.equal(launches[0].o.cwd, made.worktree_path);
  // The worker's session starts in its lane (and owns it), then the worker ends (its launcher reports the exit), and a
  // person makes a lane for the mission for their own work: the next task makes another dl- lane and leaves the
  // person's lane alone (D38: never beside the person's work).
  const at = Date.now() + 500;
  seedSession(db, { session_id: "cx-dl-worker", harness: "codex", mission_id, cwd: made.worktree_path, repo_root: made.worktree_path, git_branch: made.git_branch, started_at: at, last_active_at: at });
  claimLaneOwner(db, "cx-dl-worker", "codex", made.worktree_path, at);
  launches[0].o.onExit?.(0);
  assert.equal(rowOf(db, made.lane_id)?.owner_session_id, "cx-dl-worker", "the linked worker's lane stays its own");
  db.prepare("UPDATE sessions SET status = 'ended' WHERE session_id = 'cx-dl-worker'").run();
  const personal = await createLane(db, realDeps(Date.now()), { name: "relay-a", cwd: repo, mission_id });
  const second = await delegate(db, { mission_id, harness: "claude-code", task: "Write the relay docs (synthetic)." }, { wake, home: sup, spawn }, Date.now());
  assert.equal(second.rung, "spawn", second.note);
  assert.equal(launches.length, 2);
  const name2 = `dl-${second.dispatch_id.slice(3, 11)}`;
  const made2 = rowOf(db, `ln_${name2}`)!;
  assert.ok(made2, "a new dl- lane");
  assert.equal(launches[1].o.cwd, made2.worktree_path);
  assert.notEqual(launches[1].o.cwd, personal.worktree_path);
  assert.equal(rowOf(db, "ln_relay-a")?.owner_harness, null, "the person's lane is not reserved for the worker");
  assert.equal(rowOf(db, made2.lane_id)?.owner_harness, "claude-code");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM lanes WHERE lane_id LIKE 'ln_dl-%'").get() as { n: number }).n, 2);
  assert.ok(launches[1].o.input.includes(`Lane: ${made2.worktree_path}, ports ${made2.port_start}-${made2.port_end}`));
  // A worker that ended before its session was seen frees its dl- lane, and the next task takes that one.
  launches[1].o.onExit?.(1);
  const third = await delegate(db, { mission_id, harness: "codex", task: "Tidy the relay tests (synthetic)." }, { wake, home: sup, spawn }, Date.now());
  assert.equal(third.rung, "spawn", third.note);
  assert.equal(launches[2].o.cwd, made2.worktree_path, "the freed dl- lane is reused");
  assert.equal(rowOf(db, "ln_relay-a")?.owner_harness, null);
});

test("workPacket with a lane: the Lane line (home shown as ~) and the branch line come first in the tail and are kept when the packet is cut", () => {
  const { db } = tmpDb();
  const mission_id = String(seedMission(db, { title: "relay-packet", repo_root: "/synthetic/home/code/relay" }).mission_id);
  const lane = { worktree_path: "/synthetic/home/code/relay.worktrees/dl-0a1b2c3d", git_branch: "lane/dl-0a1b2c3d", port_start: 24110, port_end: 24119 };
  const p = workPacket(db, { mission_id, harness: "codex", task: "Split the relay module (synthetic).", verify_cmd: "npm test" }, MC_T0, "/synthetic/home", lane);
  assert.ok(p.includes("Lane: ~/code/relay.worktrees/dl-0a1b2c3d, ports 24110-24119\n\nYou are in a lane worktree on branch lane/dl-0a1b2c3d; commit there; do not push.\n\nDefinition of done: run npm test yourself"), p);
  assert.ok(!p.includes("/synthetic/home/"), "the home folder is masked");
  const long = workPacket(db, { mission_id, harness: "codex", task: "x".repeat(7_000) }, MC_T0, "/synthetic/home", lane);
  assert.ok(long.length <= 7_600);
  assert.ok(long.includes("Lane: ~/code/relay.worktrees/dl-0a1b2c3d, ports 24110-24119"));
  assert.ok(long.endsWith("You are in a lane worktree on branch lane/dl-0a1b2c3d; commit there; do not push."));
  // Without a lane the packet has no lane lines.
  assert.ok(!workPacket(db, { mission_id, harness: "codex", task: "No lane (synthetic)." }, MC_T0, "/synthetic/home").includes("Lane:"));
});

test("retired-lane relink: dropLane runs onRetired in its retiring transaction, so a dispatch follows the retired id and a new lane of that name is never named by it; a hook that throws rolls the drop back", async () => {
  const { db } = tmpDb();
  const lane = laneOnDisk(db, { name: "relay-a" });
  laneDispatch(db, "dp_00000000000000a1", lane.mission_id, "ln_relay-a");
  laneDispatch(db, "dp_00000000000000a2", lane.mission_id, "ln_relay-a");
  laneDispatch(db, "dp_00000000000000a3", lane.mission_id, "ln_other");
  const seen: [string, string, number][] = [];
  const r = await dropLane(db, deps({ git: fakeGit(), now: () => MC_T0 + 42 }), lane, {
    force: false, onRetired: (d, oldId, newId, now) => (seen.push([oldId, newId, now]), assert.equal(d.isTransaction, true, "inside the transaction"), relinkRetiredLane(d, oldId, newId, now)),
  });
  assert.deepEqual(r, { ok: true });
  const retired = `ln_relay-a.${(MC_T0 + 42).toString(36)}`;
  assert.deepEqual(seen, [["ln_relay-a", retired, MC_T0 + 42]]);
  assert.deepEqual([laneOfDispatch(db, "dp_00000000000000a1"), laneOfDispatch(db, "dp_00000000000000a2"), laneOfDispatch(db, "dp_00000000000000a3")], [retired, retired, "ln_other"]);
  // A new lane of the same name: no old dispatch names it.
  seedLane(db, { name: "relay-a", worktree_path: lane.worktree_path });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM dispatches WHERE lane_id = 'ln_relay-a'").get() as { n: number }).n, 0);
  // A hook that throws: the retirement is rolled back with it.
  const b = laneOnDisk(db, { name: "ui-b" });
  laneDispatch(db, "dp_00000000000000b1", b.mission_id, "ln_ui-b");
  await assert.rejects(dropLane(db, deps({ git: fakeGit() }), b, { force: false, onRetired: () => { throw new Error("synthetic hook failure"); } }), /synthetic hook failure/);
  assert.equal(rowOf(db, "ln_ui-b")?.status, "active");
  assert.equal(laneOfDispatch(db, "dp_00000000000000b1"), "ln_ui-b");
  // relinkRetiredLane alone: nothing for an unknown id or the same id.
  assert.equal(relinkRetiredLane(db, "ln_none", "ln_none.x", MC_T0), 0);
  assert.equal(relinkRetiredLane(db, "ln_ui-b", "ln_ui-b", MC_T0), 0);
});

test("retired-lane relink on real git: landLane moves the lane's dispatches to its landed id; align lane drop (lane-cli) passes the relink too", posixOnly, async () => {
  const { db } = tmpDb();
  const repo = await gitRepo();
  const mission_id = laneMission(db, repo);
  await personCheck(db, mission_id, CHECK);
  const lane = await createLane(db, realDeps(), { name: "relay-a", cwd: repo, mission_id, leases: ["src/relay/**"] });
  await commitFile(lane.worktree_path, "src/relay/a.ts", "export const a = 3;\n");
  laneEdit(db, lane);
  laneCheck(db, lane, CHECK);
  laneDispatch(db, "dp_00000000000000c1", mission_id, lane.lane_id);
  assert.deepEqual(await landLane(db, realDeps(), lane, { allowUnverified: false, verifier: fakeVerifier(), onRetired: relinkRetiredLane }), { ok: true });
  assert.equal(laneOfDispatch(db, "dp_00000000000000c1"), `ln_relay-a.${LAND_NOW.toString(36)}`);

  // The CLI: align lane drop on a ledger in a supervision home.
  const root = fs.realpathSync(tmpDir("align-mc-lanes-cli-drop-"));
  const sup = path.join(root, "home", ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const cdb = openDb(path.join(sup, "align.db"));
  try {
    const repo2 = path.join(root, "code", "relay-refactor");
    fs.mkdirSync(repo2, { recursive: true });
    const m2 = String(seedMission(cdb, { title: "relay-cli-drop", repo_root: repo2 }).mission_id);
    const dropped = seedLane(cdb, { name: "ui-b", repo_root: repo2, worktree_path: worktreeFor(repo2, "ui-b"), mission_id: m2 });
    laneDispatch(cdb, "dp_00000000000000c2", m2, dropped.lane_id);
    const out = { out: "", err: "" };
    const code = await laneCommand(["drop", "ui-b"], { HOME: path.join(root, "home"), ALIGN_HOME: sup }, {
      out: (s: string) => void (out.out += s), err: (s: string) => void (out.err += s), now: () => LAND_NOW, clock: () => LAND_NOW, ports: fakeProbe(), platform: "linux",
      personPresent: false, verifier: fakeVerifier(), git: fakeGit(), cwd: root,
    });
    assert.equal(code, 0, out.err);
    assert.equal(laneOfDispatch(cdb, "dp_00000000000000c2"), `ln_ui-b.${LAND_NOW.toString(36)}`);
  } finally {
    cdb.close();
  }
});
