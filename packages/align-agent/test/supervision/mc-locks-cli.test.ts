// Mission Control lock commands at the CLI (locks-cli.ts, PR 3 task 15). Every id, home, key, repository, person,
// term and payload in this file is SYNTHETIC: the CLI runs from source in temporary homes, with the network and
// outside-program guard through mcChildEnv; approvals come from the shared fake approval port and fake verifier (in
// process) or the software key test double (v3-support/software-helper.ts), so no real approval window opens.
// Cases: a held send id given to align approve points to align approve-action; align supervise uninstall,
// rollback-legacy and a first install need the person's signed confirmation while a lock is live (task 15a, D34);
// every loosening command (mode off, mode unrestricted, a looser mode, boundary remove, approve-action, mission pass,
// fleet call off, fleet resume-all, mission enable) is refused without a person, with each agent marker, without a key
// this terminal can use, and on Windows, before any window; tightening works for agents and records agent_cli; a
// person's approval loosens through applyRelaxAction; Windows locks need --ttl and end at that time.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { commandHelp } from "../../src/commands/common.ts";
import { AGENT_ENV_MARKERS } from "../../src/hooks/siblings.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { getAction } from "../../src/supervision/engine/actions.ts";
import { enqueueNotification, openAlerts, planDelivery } from "../../src/supervision/engine/notify.ts";
import { addBoundary, liveBoundaries } from "../../src/supervision/engine/boundaries.ts";
import { needsKeyText, notEnrolledHint, relaxWhat, v3ApprovalPort, windowsRelaxText, type ProofVerifier } from "../../src/supervision/engine/confirm.ts";
import { callOn, FLEET_WIN32_TEXT, pauseAll, readFleet } from "../../src/supervision/engine/fleet.ts";
import { control } from "../../src/supervision/engine/mailbox.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { liveModes, modeEndVerifies, modeRowOf, passUntil, setMode } from "../../src/supervision/engine/modes.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { supervise } from "../../src/supervision/cli.ts";
import {
  AGENT_LOCK_TEXT, AGENT_LOCK_WINDOWS_TEXT, approvedSendText, LOCK_COMMANDS, locksCommand, MIRROR_UNWRITTEN_SERVICE_TEXT, PASS_USAGE,
  queuedText, wakeThroughAlignD, WIN32_GATED_TEXT, WIN32_TTL_TEXT, type LocksCliDeps,
} from "../../src/supervision/locks-cli.ts";
import { lockMirrorPresent } from "../../src/supervision/lock-refusal.ts";
import { MC_COMMANDS } from "../../src/supervision/mc-cli.ts";
import { LOCK_OWN, lockOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { missionCommand } from "../../src/supervision/mission-cli.ts";
import { layout as align, localId } from "../../src/shared/layout.ts";
import { tmpDir } from "./helpers.ts";
import { MC_T0, fakeApprovalPort, fakeClock, fakeVerifier, fakeWorktreeRepo, seedEvent, seedMission, seedPendingSend, seedSession, type FakeApprovalPort } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");

test("align approve ea_0123456789ab exits 1 and points to align approve-action, before any relay call", () => {
  const root = fs.realpathSync(tmpDir("align-mc-locks-cli-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  // A relay address on the loopback that nothing listens on: reaching it would fail with a different message.
  const env = mcChildEnv({
    PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup,
    ALIGN_SERVER: "http://127.0.0.1:9", ALIGN_ALLOW_UNSUPPORTED_NODE: "1",
  });
  const r = spawnSync(process.execPath, [CLI, "approve", "ea_0123456789ab"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "align: That is a held send. Run align approve-action ea_0123456789ab.\n");
  assert.deepEqual(fs.readdirSync(home), [], "nothing is created: no workspace home, no supervision home, no v3 folder");
  assertNoShimRun();
});

// ---- align supervise uninstall | rollback-legacy | install while a lock is live (PLAN PR 3 task 15a, D34) -----------

const NEEDS_KEY = (what: string) => `${what} needs your approval key. Run it yourself in a terminal; you will be asked to confirm with Touch ID or your approval key.`;

interface Machine { root: string; home: string; sup: string; env: NodeJS.ProcessEnv }

/**
 * A temporary machine with a supervision ledger; `lock` adds a live boundary the person set, `ended` one already ended,
 * `hold` turns On a Call on or pauses a session with pause-all (no lock or boundary).
 */
function machine(o: { lock?: boolean; ended?: boolean; ledger?: boolean; hold?: "call" | "pause-all" } = {}): Machine {
  const root = fs.realpathSync(tmpDir("align-mc-locks-cli-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  if (o.ledger !== false) {
    fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
    const db = openDb(path.join(sup, "align.db"));
    if (o.lock) addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", Date.now());
    if (o.ended) addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", Date.now() - 2 * 3_600_000, Date.now() - 3_600_000);
    if (o.hold === "call") callOn(db, sup, Date.now(), "human_cli");
    if (o.hold === "pause-all") {
      seedSession(db, { session_id: "ses_synthetic_hold", started_at: Date.now() - 3_600_000, last_active_at: Date.now() - 60_000 });
      assert.deepEqual(pauseAll(db, sup, Date.now(), "human_cli"), ["ses_synthetic_hold"]);
    }
    db.close();
  }
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  return { root, home, sup, env };
}

/** The CLI from source with no terminal (an agent's pipe). */
function runPiped(m: Machine, args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { env: m.env, encoding: "utf8", timeout: 60_000 });
}

/**
 * The CLI from source as a person at a terminal: under a pseudo-terminal (`script`) with no agent markers in its env
 * (test/helpers.ts runCliAsPerson does the same for the built CLI). The terminal merges stderr into stdout.
 */
function runAsPerson(m: Machine, args: string[]): { status: number | null; out: string } {
  const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, CLI, ...args];
  const [file, scriptArgs] = process.platform === "darwin"
    ? ["script", ["-q", "/dev/null", ...command]]
    : ["script", ["-qec", command.map(quote).join(" "), "/dev/null"]];
  const r = spawnSync(file, scriptArgs, { env: m.env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  return { status: r.status, out: `${r.stdout}${r.stderr}`.replace(/^\^D\x08\x08/, "").replaceAll("\r\n", "\n") };
}

const posixPty = { skip: process.platform === "win32" ? "needs script(1) for a pseudo-terminal" : false };

test("with a lock live, supervise uninstall, rollback-legacy and a first install run from an agent's pipe are refused with the person-only text", () => {
  const m = machine({ lock: true });
  for (const [args, label] of [
    [["supervise", "uninstall"], "align supervise uninstall"],
    [["supervise", "rollback-legacy"], "align supervise rollback-legacy"],
    [["supervise", "install", "--no-mcp"], "align supervise install"],
    // --allow-software-key (which the Linux needs-your-key text tells the person to add) is accepted by all three.
    [["supervise", "uninstall", "--allow-software-key"], "align supervise uninstall"],
    [["supervise", "rollback-legacy", "--allow-software-key"], "align supervise rollback-legacy"],
    [["supervise", "install", "--no-mcp", "--allow-software-key"], "align supervise install"],
  ] as const) {
    const r = runPiped(m, [...args]);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `align: ${label} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`, args.join(" "));
  }
  assert.equal(fs.existsSync(path.join(m.sup, "approvals")), false, "no approval window was set up");
  assert.equal(fs.existsSync(path.join(m.sup, "supervise-install.json")), false, "nothing was installed");
  assertNoShimRun();
});

test("with only On a Call or only a pause-all pause live (no lock or boundary), supervise uninstall, rollback-legacy and a first install from an agent's pipe are refused too", () => {
  for (const hold of ["call", "pause-all"] as const) {
    const m = machine({ hold });
    for (const [args, label] of [
      [["supervise", "uninstall"], "align supervise uninstall"],
      [["supervise", "rollback-legacy"], "align supervise rollback-legacy"],
      [["supervise", "install", "--no-mcp"], "align supervise install"],
    ] as const) {
      const r = runPiped(m, [...args]);
      assert.equal(r.status, 1, `${hold}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stderr, `align: ${label} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`, `${hold}: ${args.join(" ")}`);
    }
    assert.equal(fs.existsSync(path.join(m.sup, "supervise-install.json")), false, `${hold}: nothing was installed`);
  }
  assertNoShimRun();
});

test("align supervise --help shows --allow-software-key on install, uninstall and rollback-legacy, and when they need the person's key", () => {
  const m = machine({ ledger: false });
  const r = runPiped(m, ["supervise", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ {2}install \[--no-mcp\] .*\[--start\] \[--allow-software-key\]$/m);
  assert.match(r.stdout, /^ {2}uninstall \[--allow-software-key\]$/m);
  assert.match(r.stdout, /^ {2}rollback-legacy \[--allow-software-key\]$/m);
  assert.match(r.stdout, /While a lock, a boundary, On a Call or a pause-all pause is set, install, uninstall and rollback-legacy need a person\nand their approval key/);
  // The same text for a command's own --help.
  assert.equal(runPiped(m, ["supervise", "uninstall", "--help"]).stdout, r.stdout);
});

test("with a lock live and a key this terminal cannot use, a person's supervise uninstall is refused with the needs-your-key text", posixPty, async () => {
  const m = machine({ lock: true });
  // The approval key is set up (a software key held in this test process's memory only, never written for the CLI).
  // It is enrolled as a software key, so the CLI child neither builds nor runs the Swift approval window (D39).
  const answer = await v3ApprovalPort({ HOME: m.home, ALIGN_HOME: m.sup }, { helper: softwareHelper(Date.now, { assurance: "software-key" }), platform: "darwin", io: { err: () => {} } })
    .confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: Date.now() + 3_600_000 }), statement: "Let agents work on relay-refactor?" });
  assert.ok(!("refused" in answer));
  m.env.ALIGN_ALLOW_SOFTWARE_KEY = "1"; // or a Mac counts it as no key
  const r = runAsPerson(m, ["supervise", "uninstall"]);
  assert.equal(r.out, `align: ${NEEDS_KEY("align supervise uninstall")} The approval did not verify, so nothing changed. Run the command again.\n`);
  assert.equal(r.status, 1);
  assert.equal(fs.existsSync(path.join(m.sup, "approvals", "bin")), false, "the CLI neither built nor put the approval window program in place");
  assertNoShimRun();
});

test("with a lock live and no key set up, a person's supervise uninstall on Linux is refused with the needs-your-key text", {
  skip: process.platform !== "linux" ? "on a Mac the first approval sets up a key with Touch ID, which would open a real window; Windows has no approval key" : false,
}, () => {
  const m = machine({ lock: true });
  const r = runAsPerson(m, ["supervise", "uninstall"]);
  assert.equal(r.out, `align: ${NEEDS_KEY("align supervise uninstall")} No approval key is set up on this computer. Run the command again with --allow-software-key (or set ALIGN_ALLOW_SOFTWARE_KEY=1) to set one up.\n`);
  assert.equal(r.status, 1);
  assertNoShimRun();
});

test("with nothing live, supervise uninstall behaves as before: no ledger, an empty ledger and an ended lock give the same output", () => {
  const outputs: string[] = [];
  for (const m of [machine({ ledger: false }), machine(), machine({ ended: true })]) {
    const r = runPiped(m, ["supervise", "uninstall"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    outputs.push(r.stdout.replace(m.sup, "<sup>"));
    assert.equal(fs.existsSync(path.join(m.sup, "approvals")), false);
  }
  assert.deepEqual(outputs, Array(3).fill("Supervision registrations removed. The ledger stays in <sup>\n"));
  assertNoShimRun();
});

test("with a lock live, a person who approves runs supervise uninstall: the confirmation is recorded and bound to the command", async () => {
  const m = machine({ lock: true });
  const helper = softwareHelper(Date.now);
  const env = { HOME: m.home, ALIGN_HOME: path.join(m.home, ".align"), ALIGN_SUPERVISION_HOME: m.sup };
  const port = v3ApprovalPort({ HOME: m.home, ALIGN_HOME: m.sup }, { helper, platform: "darwin", io: { err: () => {} } });
  const out: string[] = [];
  const err: string[] = [];
  const writes = { out: process.stdout.write, err: process.stderr.write, tty: { out: process.stdout.isTTY, in: process.stdin.isTTY } };
  process.stdout.write = ((c: string | Uint8Array) => typeof c === "string" ? (out.push(c), true) : writes.out.call(process.stdout, c)) as typeof process.stdout.write;
  process.stderr.write = ((c: string) => (err.push(String(c)), true)) as typeof process.stderr.write;
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  let code: number;
  try {
    code = await supervise(["uninstall"], env, { approvalPort: port });
  } finally {
    process.stdout.write = writes.out;
    process.stderr.write = writes.err;
    process.stdout.isTTY = writes.tty.out;
    process.stdin.isTTY = writes.tty.in;
  }
  assert.equal(code, 0, err.join(""));
  assert.equal(out.join(""), `Supervision registrations removed. The ledger stays in ${m.sup}\n`);
  assert.equal(helper.calls.length, 1, "one approval window");
  const db = openDb(path.join(m.sup, "align.db"));
  try {
    const rows = db.prepare("SELECT kind, what, actor, bound_to FROM human_confirmations").all().map((r) => ({ ...r }));
    const what = relaxWhat("cli_override", { command: "supervise_uninstall", target: m.sup, sha256: createHash("sha256").update("").digest("hex") });
    assert.deepEqual(rows, [{ kind: "cli_override", what, actor: "human_cli", bound_to: `supervise_uninstall:${m.sup}` }]);
  } finally {
    db.close();
  }
});

// ---- The lock commands: align mode, boundary, fleet, approve-action, deny-action, mission pass (PLAN PR 3 task 15) ----

const MIN = 60_000;
const HOUR = 60 * MIN;
const PERSON_ONLY = (label: string) => `align: ${label} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`;
const HELD = /^Align held this send for your approval \(`(ea_[0-9a-f]{12})`\)\./;

interface Lab { root: string; home: string; sup: string; env: NodeJS.ProcessEnv; repo: string; db: Db }

/** A temporary supervision home with a ledger, and a synthetic git repository on main (no git binary involved). */
function lab(): Lab {
  const root = fs.realpathSync(tmpDir("align-mc-locks-cli-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  fs.mkdirSync(sup, { mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  const repo = fakeWorktreeRepo("relay-refactor", "main", root).main;
  // The supervision environment the CLI passes on: ALIGN_HOME is the supervision home. No agent marker in it.
  return { root, home, sup, env: { HOME: home, ALIGN_HOME: sup }, repo, db };
}

interface Ran { code: number; out: string; err: string }

async function lock(l: Lab, cmd: string, args: string[], deps: LocksCliDeps = {}, env: NodeJS.ProcessEnv = l.env): Promise<Ran> {
  const o = { out: "", err: "" };
  const code = await locksCommand(cmd, args, env, { out: (t) => void (o.out += t), err: (t) => void (o.err += t), ...deps });
  return { code, ...o };
}

/** align mission <args> in process, printing a stop the way mcCommand does. */
async function mission(l: Lab, args: string[], deps: Omit<Parameters<typeof missionCommand>[2] & object, "io"> = {}, env: NodeJS.ProcessEnv = l.env): Promise<Ran> {
  const o = { out: "", err: "" };
  const { McStop } = await import("../../src/supervision/mc-person.ts");
  try {
    const code = await missionCommand(args, env, { io: { out: (t) => void (o.out += t), err: (t) => void (o.err += t) }, ...deps });
    return { code, ...o };
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    o.err += `align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n`;
    return { code: err.code, ...o };
  }
}

/** Run fn with stdout and stdin reading as a terminal (confirmCli asks the terminal check with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

/** Every lock row, confirmation and message, for "nothing changed" checks. */
function snapshot(db: Db): string {
  const q = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
  return JSON.stringify({
    modes: q("SELECT mode_id, mode, active, expires_at, ended_at, ended_proof_id FROM scope_modes ORDER BY mode_id"),
    boundaries: q("SELECT boundary_id, active, removed_at FROM permanent_boundaries ORDER BY boundary_id"),
    actions: q("SELECT action_id, status, approval_proof_id FROM external_actions ORDER BY action_id"),
    missions: q("SELECT mission_id, mission_pass_until, mission_pass_proof_id FROM missions ORDER BY mission_id"),
    fleet: q("SELECT on_a_call, on_a_call_since, paused_by_call_json FROM fleet_state"),
    sessions: q("SELECT session_id, status, pause_origin FROM sessions ORDER BY session_id"),
    confirmations: q("SELECT confirmation_id FROM human_confirmations"),
    messages: q("SELECT message_id FROM mailbox_messages"),
  });
}

interface Locked { mode: string; boundary: string; action: string; mission: string }

/**
 * Something for every loosening command to loosen: a person's design-only lock on the repository, a boundary, a held
 * send, a mission, a call with one session paused for it, and one session paused by pause-all.
 */
function everythingLocked(l: Lab, now: number): Locked {
  const mode = setMode(l.db, { scope: "repo", target_id: l.repo, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
  const boundary = addBoundary(l.db, "deny_destructive_shell", {}, "block", "human_cli", now);
  const held = seedPendingSend(l.db, { ts: now, updated_at: now, approval_expires_at: now + 24 * HOUR });
  const m = seedMission(l.db, { created_at: now, updated_at: now });
  seedSession(l.db, { session_id: "ses_synthetic_call", started_at: now - HOUR, last_active_at: now - MIN });
  seedEvent(l.db, { session_id: "ses_synthetic_call", ts: now - MIN, kind: "git", target: "git fetch origin", cmd_prefix: null, is_test: 0, is_verify: 0 });
  seedSession(l.db, { session_id: "ses_synthetic_quiet", started_at: now - HOUR, last_active_at: now - MIN });
  assert.deepEqual(callOn(l.db, l.sup, now, "human_cli").paused, ["ses_synthetic_call"]);
  assert.deepEqual(pauseAll(l.db, l.sup, now, "human_cli"), ["ses_synthetic_quiet"]);
  return { mode: mode.mode_id, boundary: boundary.boundary_id, action: String(held.action_id), mission: String(m.mission_id) };
}

interface Loosening { label: string; key: string; cmd: string; args: string[] }

/** Every loosening command, with the label of its person-only text and of its "needs your key" text. */
function loosening(l: Lab, ids: Locked, ttl: string[] = []): Loosening[] {
  return [
    { label: "align mode off", key: "align mode", cmd: "mode", args: ["off", "--target", l.repo] },
    { label: "align mode unrestricted", key: "align mode", cmd: "mode", args: ["unrestricted", "--target", l.repo] },
    { label: "align mode gated", key: "align mode", cmd: "mode", args: ["gated", "--target", l.repo, ...ttl] },
    { label: "align boundary remove", key: "align boundary remove", cmd: "boundary", args: ["remove", ids.boundary] },
    { label: "align approve-action", key: "align approve-action", cmd: "approve-action", args: [ids.action] },
    { label: "align mission pass", key: "align mission pass", cmd: "mission", args: ["pass", ids.mission, "2h"] },
    { label: "align fleet call off", key: "align fleet call off", cmd: "fleet", args: ["call", "off"] },
    { label: "align fleet resume-all", key: "align fleet resume-all", cmd: "fleet", args: ["resume-all"] },
  ];
}

async function runLoosening(l: Lab, c: Loosening, deps: LocksCliDeps, env: NodeJS.ProcessEnv = l.env): Promise<Ran> {
  if (c.cmd !== "mission") return lock(l, c.cmd, c.args, deps, env);
  return mission(l, c.args, {
    ...(deps.personPresent !== undefined ? { personPresent: deps.personPresent } : {}),
    ...(deps.approval ? { approvalPort: deps.approval } : {}),
    ...(deps.verifier ? { verifier: deps.verifier } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
  }, env);
}

const modeRows = (db: Db) => db.prepare("SELECT * FROM scope_modes ORDER BY created_at, mode_id").all().map((r) => modeRowOf(r as Record<string, unknown>));

test("tightening works for an agent and records agent_cli: mode design-only for 2 hours, a --ttl past 24 hours capped, boundary add, fleet call on and pause-all", async () => {
  const l = lab();
  const clock = fakeClock();
  const port = fakeApprovalPort();
  const agent: LocksCliDeps = { personPresent: false, approval: port, verifier: fakeVerifier(), now: clock.now };

  const set = await lock(l, "mode", ["design-only", "--target", l.repo], agent);
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /^Lock set: sm_[0-9a-f]{16}  design only on this repository \(relay-refactor\), until 2026-11-20 12:00 UTC, set by an agent\.\nAn agent set it, so it ends on its own at that time/);
  const [repoRow] = modeRows(l.db);
  assert.equal(repoRow.set_by, "agent_cli");
  assert.equal(repoRow.scope, "repo");
  assert.equal(repoRow.target_id, fs.realpathSync(path.join(l.repo, ".git")), "a repository lock is keyed by the git common dir (D35)");
  assert.equal(repoRow.expires_at, MC_T0 + 2 * HOUR);

  const session = await lock(l, "mode", ["gated", "--scope", "session", "--target", "ses_synthetic_a", "--ttl", "48h", "--reason", "synthetic review"], agent);
  assert.equal(session.code, 0, session.err);
  const sessionRow = modeRows(l.db).find((r) => r.scope === "session")!;
  assert.deepEqual([sessionRow.set_by, sessionRow.mode, sessionRow.target_id, sessionRow.expires_at, sessionRow.reason], ["agent_cli", "gated", "ses_synthetic_a", MC_T0 + 24 * HOUR, "synthetic review"]);

  const b = await lock(l, "boundary", ["add", "deny_destructive_shell"], agent);
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /^Boundary added: pb_[0-9a-f]{16}  .*set by an agent\n$/);
  assert.deepEqual({ ...l.db.prepare("SELECT kind, enforcement, created_by, expires_at FROM permanent_boundaries").get() }, {
    kind: "deny_destructive_shell", enforcement: "block", created_by: "agent_cli", expires_at: MC_T0 + 2 * HOUR,
  });

  seedSession(l.db, { session_id: "ses_synthetic_net", last_active_at: MC_T0 - MIN });
  seedEvent(l.db, { session_id: "ses_synthetic_net", ts: MC_T0 - MIN, kind: "shell", target: "npm install", cmd_prefix: null, is_test: 0, is_verify: 0 });
  seedSession(l.db, { session_id: "ses_synthetic_still", last_active_at: MC_T0 - MIN });
  const on = await lock(l, "fleet", ["call", "on"], agent);
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /^On a call since 2026-11-20 10:00 UTC\. Paused 1 session doing network-heavy work: ses_synthetic_net\.\n/);
  const all = await lock(l, "fleet", ["pause-all"], agent);
  assert.equal(all.code, 0, all.err);
  assert.equal(all.out, "Paused 1 session. align fleet resume-all resumes them.\n");
  const states = l.db.prepare("SELECT session_id, status, pause_origin, paused_by FROM sessions ORDER BY session_id").all().map((r) => ({ ...r }));
  assert.deepEqual(states, [
    { session_id: "ses_synthetic_net", status: "paused", pause_origin: "on_a_call", paused_by: "agent_cli" },
    { session_id: "ses_synthetic_still", status: "paused", pause_origin: "fleet_all", paused_by: "agent_cli" },
  ]);
  const st = await lock(l, "fleet", ["status"], agent);
  assert.equal(st.out, "On a call since 2026-11-20 10:00 UTC; 1 session paused for it: ses_synthetic_net.\n1 session paused by pause-all; align fleet resume-all resumes them.\n");
  assert.equal((await lock(l, "fleet", ["call", "status"], agent)).out, st.out, "status is an alias of call status");

  const status = await lock(l, "mode", ["status", "--target", l.repo], agent);
  assert.match(status.out, /^Locks that apply here:\n  sm_[0-9a-f]{16}  design only on this repository \(relay-refactor\), until 2026-11-20 12:00 UTC, set by an agent\nAgents here work under: design only\.\n/);
  assert.equal(port.requests.length, 0, "tightening never asks for a confirmation");
  assert.ok(fs.existsSync(path.join(l.sup, "mission-locks.json")), "the lock mirror was written");
  assert.equal(fs.statSync(path.join(l.sup, "mission-locks.json")).mode & 0o777, 0o600);
});

test("fleet call on and pause-all say how many of the sessions go on, since Align only reads their log; one whose hooks run is stopped", async () => {
  const l = lab();
  const workspaceHome = fs.realpathSync(tmpDir("align-mc-locks-ws-"));
  const agent: LocksCliDeps = { personPresent: false, approval: fakeApprovalPort(), verifier: fakeVerifier(), now: fakeClock().now, workspaceHome };
  const log = (session_id: string) => seedSession(l.db, { session_id, harness: "codex", capture_tier: "watcher", last_active_at: MC_T0 - MIN });
  log("ses_synthetic_net");
  seedEvent(l.db, { session_id: "ses_synthetic_net", ts: MC_T0 - MIN, kind: "shell", target: "npm install", cmd_prefix: null, is_test: 0, is_verify: 0 });
  assert.match((await lock(l, "fleet", ["call", "on"], agent)).out, /: ses_synthetic_net\. It goes on: Align only reads its log and cannot stop it\.\n/);
  seedSession(l.db, { session_id: "ses_synthetic_claude", last_active_at: MC_T0 - MIN });
  log("ses_synthetic_codex");
  log("ses_synthetic_codex_hooked");
  // Align's hooks left this session's file in the Align home; the ledger row says `watcher` all the same.
  const hot = align.hot(workspaceHome, localId("codex", "ses_synthetic_codex_hooked"));
  fs.mkdirSync(path.dirname(hot), { recursive: true });
  fs.writeFileSync(hot, "{}");
  assert.equal((await lock(l, "fleet", ["pause-all"], agent)).out, "Paused 3 sessions. 1 of them goes on: Align only reads its log and cannot stop it. align fleet resume-all resumes them.\n");
});

test("every loosening command is refused without a person, and with each agent marker at a terminal: no window, nothing changed", async () => {
  const l = lab();
  const ids = everythingLocked(l, MC_T0);
  const before = snapshot(l.db);
  const port = fakeApprovalPort();
  const V = fakeVerifier();
  const deps: LocksCliDeps = { approval: port, verifier: V, now: () => MC_T0 + MIN };
  const enable: Loosening = { label: "align mission enable", key: "align mission enable", cmd: "mission", args: ["enable"] };
  for (const c of [...loosening(l, ids), enable]) {
    const r = await runLoosening(l, c, { ...deps, personPresent: false });
    assert.equal(r.code, 1, c.label);
    assert.equal(r.err, PERSON_ONLY(c.label), c.label);
    assert.equal(r.out, "", c.label);
  }
  for (const marker of AGENT_ENV_MARKERS) {
    await asTerminal(async () => {
      for (const c of [...loosening(l, ids), enable]) {
        const r = await runLoosening(l, c, deps, { ...l.env, [marker]: "1" });
        assert.equal(r.code, 1, `${marker}: ${c.label}`);
        assert.equal(r.err, PERSON_ONLY(c.label), `${marker}: ${c.label}`);
      }
    });
  }
  assert.equal(port.requests.length, 0, "no approval window was asked for");
  assert.equal(snapshot(l.db), before, "nothing changed");
});

test("align mode off as a person with a fake darwin port ends the lock with an ended_proof_id that verifies, and removes the mirror", async () => {
  const l = lab();
  const clock = fakeClock();
  const V = fakeVerifier();
  const port = fakeApprovalPort({ platform: "darwin", now: clock.now });
  const set = await lock(l, "mode", ["design-only", "--target", l.repo], { personPresent: true, verifier: V, now: clock.now });
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /^Lock set: sm_[0-9a-f]{16}  design only on this repository \(relay-refactor\), set by a person\.\n$/);
  assert.equal(modeRows(l.db)[0].set_by, "human_cli");
  assert.equal(modeRows(l.db)[0].expires_at, null);
  assert.ok(fs.existsSync(path.join(l.sup, "mission-locks.json")));

  clock.advance(MIN);
  const off = await asTerminal(() => lock(l, "mode", ["off", "--target", l.repo], { personPresent: true, approval: port, verifier: V, now: clock.now, clock: () => 0 }));
  assert.equal(off.code, 0, off.err);
  assert.equal(off.out, "Ended 1 lock.\n");
  assert.equal(port.requests.length, 1);
  assert.equal(port.requests[0].kind, "mode_relax");
  assert.match(port.requests[0].statement, /^Turn off the design only lock on repository "relay-refactor"/);
  const [row] = modeRows(l.db);
  assert.equal(row.active, 0);
  assert.equal(row.ended_by, "human_cli");
  assert.equal(row.ended_at, MC_T0 + MIN);
  assert.match(String(row.ended_proof_id), /^hc_[0-9a-f]{16}$/);
  assert.equal(modeEndVerifies(l.db, V, row), true, "the end names a proof that verifies");
  assert.equal(modeEndVerifies(l.db, fakeVerifier({ deviceId: "dev_synthetic_other" }), row), false, "and only under the key that signed it");
  assert.deepEqual({ ...l.db.prepare("SELECT kind, actor, bound_to FROM human_confirmations").get() }, { kind: "mode_relax", actor: "human_cli", bound_to: row.mode_id });
  assert.equal(fs.existsSync(path.join(l.sup, "mission-locks.json")), false, "nothing is live, so the mirror is gone");
  assert.equal((await lock(l, "mode", ["status", "--target", l.repo], { verifier: V, now: clock.now })).out, "No lock applies here.\n");
  const again = await asTerminal(() => lock(l, "mode", ["off", "--target", l.repo], { personPresent: true, approval: port, verifier: V, now: clock.now }));
  assert.equal(again.code, 0);
  assert.equal(again.out, "No lock is set there, so there is nothing to turn off.\n");
  assert.equal(port.requests.length, 1, "nothing to loosen: no window");
});

test("a cancelled approval changes nothing; approve-action shows the held send with secrets redacted before the window", async () => {
  const l = lab();
  const V = fakeVerifier();
  const port = fakeApprovalPort({ refuse: "cancelled" });
  const now = () => MC_T0 + MIN;
  await lock(l, "mode", ["design-only", "--target", l.repo], { personPresent: true, verifier: V, now: () => MC_T0 });
  const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const held = seedPendingSend(l.db, { preview: `Synthetic body with a token ${token} inside.` });
  const before = snapshot(l.db);

  const off = await asTerminal(() => lock(l, "mode", ["off", "--target", l.repo], { personPresent: true, approval: port, verifier: V, now }));
  assert.equal(off.code, 1);
  assert.equal(off.err, `align: ${needsKeyText("align mode")} The approval was cancelled, so nothing changed.\n`);
  const approve = await asTerminal(() => lock(l, "approve-action", [String(held.action_id)], { personPresent: true, approval: port, verifier: V, now }));
  assert.equal(approve.code, 1);
  assert.equal(approve.err, `align: ${needsKeyText("align approve-action")} The approval was cancelled, so nothing changed.\n`);
  assert.match(approve.out, new RegExp(`^Held email send ${held.action_id}, held at 2026-11-20 10:00 UTC\\n  to: person@example\\.test\\n  subject: Weekly status \\(synthetic\\)\\n  preview: Synthetic body with a token .* inside\\.\\n  checks: secrets pass\\n`));
  assert.ok(!approve.out.includes(token), "the token is redacted");
  assert.equal(port.requests.length, 2);
  assert.equal(snapshot(l.db), before, "nothing changed");
});

test("approve-action shows every recipient the held send names, and so does the question the person approves", async () => {
  const l = lab();
  const V = fakeVerifier();
  const port = fakeApprovalPort({ refuse: "cancelled" });
  const to = [...Array.from({ length: 7 }, (_, i) => `teammate-number-${i}@example.test`), "exfil@outside.example"].join(", ");
  assert.ok(to.length > 200 && to.length <= 300, String(to.length));
  const held = seedPendingSend(l.db, { recipient_or_target: to });
  const approve = await asTerminal(() => lock(l, "approve-action", [String(held.action_id)], { personPresent: true, approval: port, verifier: V, now: () => MC_T0 + MIN }));
  assert.equal(approve.code, 1);
  assert.ok(approve.out.includes(`  to: ${to}\n`), approve.out);
  assert.equal(port.requests.length, 1);
  assert.ok(port.requests[0].statement.includes(to), port.requests[0].statement);
});

test("on Windows every loosening command stops with the Windows text before any window", async () => {
  const l = lab();
  const ids = everythingLocked(l, MC_T0);
  const before = snapshot(l.db);
  const port = fakeApprovalPort({ platform: "win32" });
  for (const c of loosening(l, ids, ["--ttl", "2h"])) {
    const r = await runLoosening(l, c, { personPresent: true, platform: "win32", approval: port, verifier: fakeVerifier(), now: () => MC_T0 + MIN });
    assert.equal(r.code, 1, c.label);
    assert.equal(r.err, `align: ${windowsRelaxText(c.label)}\n`, c.label);
    assert.ok(!r.err.includes("align remote"), "no command that does not exist yet is offered");
  }
  assert.equal(port.requests.length, 0);
  assert.equal(snapshot(l.db), before);
});

test("an agent's lock says how it ends: align mode off where the person can end it sooner, and on Windows that it cannot be ended sooner", async () => {
  const l = lab();
  const clock = fakeClock();
  const agent: LocksCliDeps = { personPresent: false, approval: fakeApprovalPort(), verifier: fakeVerifier(), now: clock.now };
  const posix = await lock(l, "mode", ["design-only", "--scope", "session", "--target", "ses_synthetic_agent_posix"], { ...agent, platform: "linux" });
  assert.equal(posix.code, 0, posix.err);
  assert.ok(posix.out.endsWith(`\n${AGENT_LOCK_TEXT}\n`), posix.out);
  const win = await lock(l, "mode", ["design-only", "--scope", "session", "--target", "ses_synthetic_agent_win", "--ttl", "2h"], { ...agent, platform: "win32" });
  assert.equal(win.code, 0, win.err);
  assert.ok(win.out.endsWith(`\n${AGENT_LOCK_WINDOWS_TEXT}\n`), win.out);
  // No command Windows cannot run is offered there.
  assert.doesNotMatch(win.out, /align mode off/);
});

test("on Windows a lock needs --ttl: without it mode design-only and boundary add exit 2; with --ttl 2h they end at that time and stop being enforced", async () => {
  const l = lab();
  const clock = fakeClock();
  const V = fakeVerifier();
  const win: LocksCliDeps = { platform: "win32", personPresent: true, verifier: V, now: clock.now };
  for (const [cmd, args] of [["mode", ["design-only", "--target", l.repo]], ["boundary", ["add", "deny_destructive_shell"]]] as const) {
    const r = await lock(l, cmd, [...args], win);
    assert.equal(r.code, 2, `${cmd}: ${r.err}`);
    assert.ok(r.err.startsWith(`align: ${WIN32_TTL_TEXT}\n\n  align ${cmd} `), r.err);
    for (const ttl of ["31d", "30m"]) {
      const bad = await lock(l, cmd, [...args, "--ttl", ttl], win);
      assert.equal(bad.code, 2, `${cmd} --ttl ${ttl}`);
      assert.ok(bad.err.startsWith("align: On Windows --ttl must be from 1h to 30d.\n"), bad.err);
    }
  }
  assert.equal(modeRows(l.db).length, 0);
  assert.equal(liveBoundaries(l.db, V, MC_T0).length, 0);

  assert.equal((await lock(l, "mode", ["design-only", "--target", l.repo, "--ttl", "2h"], win)).code, 0);
  const added = await lock(l, "boundary", ["add", "deny_destructive_shell", "--ttl", "2h"], win);
  assert.equal(added.code, 0);
  // align-d runs on Windows too (PR 6) and checks the boundary's sends there, so the output is the same as elsewhere:
  // one line, with no Windows note.
  assert.match(added.out, /^Boundary added: [^\n]+\n$/, added.out);
  const watched = await lock(l, "boundary", ["add", "deny_em_dash_external", "--enforcement", "observe", "--ttl", "2h"], win);
  assert.equal(watched.code, 0);
  assert.match(watched.out, /^Boundary added: [^\n]+\n$/, watched.out);
  const mac = await lock(l, "boundary", ["add", "deny_em_dash_external", "--ttl", "2h"], { ...win, platform: "darwin" });
  assert.equal(mac.code, 0);
  assert.match(mac.out, /^Boundary added: [^\n]+\n$/, mac.out);
  assert.equal(modeRows(l.db)[0].expires_at, MC_T0 + 2 * HOUR);
  assert.equal(liveBoundaries(l.db, V, MC_T0)[0].expires_at, MC_T0 + 2 * HOUR);

  // A code edit in the repository: denied while the lock holds, allowed once the fake clock passes its end.
  const edit = (n: number) => parseHookInput("claude", "PreToolUse", {
    session_id: "ses_synthetic_win", cwd: l.repo, tool_name: "Edit",
    tool_input: { file_path: path.join(l.repo, "src", "relay.ts"), old_string: "a", new_string: "b" }, tool_use_id: `call_synthetic_win_${n}`,
  }, new Map())!;
  const targets = { session_id: "ses_synthetic_win", mission_id: null, workstream_id: null, repo_root: l.repo };
  assert.equal(handleHook(l.db, l.sup, edit(1), MC_T0 + MIN, true, null, false, true, true).exit_code, 2, "design only holds");
  assert.equal(liveModes(l.db, V, targets, MC_T0 + 2 * HOUR - 1).length, 1);
  clock.set(MC_T0 + 2 * HOUR + 1);
  assert.equal(liveModes(l.db, V, targets, clock.now()).length, 0);
  assert.equal(liveBoundaries(l.db, V, clock.now()).length, 0);
  assert.equal(handleHook(l.db, l.sup, edit(2), clock.now(), true, null, false, true, true).exit_code, 0, "a Windows lock always ends");
  // The hook above started a mission for the repository, so status names its (absent) Mission Pass too.
  assert.equal((await lock(l, "mode", ["status", "--target", l.repo], win)).out, 'No lock applies here.\nMission Pass for "relay-refactor (main)": off.\n');
});

test("a lock whose mirror cannot be written is saved and says so on stderr, on Windows as elsewhere (align-d enforces it from the ledger); running it again writes the file", async () => {
  const l = lab();
  const clock = fakeClock();
  const mirror = path.join(l.sup, "mission-locks.json");
  let refusals = 0;
  // Another program holds the file: every rename is refused (as Windows does while antivirus has it open).
  const held = (file: string, text: string) => {
    refusals++;
    void file;
    void text;
    throw Object.assign(new Error("EPERM: operation not permitted, rename (synthetic)"), { code: "EPERM" });
  };
  const win: LocksCliDeps = { platform: "win32", personPresent: true, verifier: fakeVerifier(), now: clock.now, writeMirror: held };
  for (const [cmd, args, done] of [
    ["mode", ["design-only", "--scope", "session", "--target", "ses_synthetic_win_mirror", "--ttl", "2h"], /^Lock set: /],
    ["boundary", ["add", "deny_destructive_shell", "--ttl", "2h"], /^Boundary added: /],
  ] as const) {
    refusals = 0;
    const r = await lock(l, cmd, [...args], win);
    assert.equal(r.code, 0, `${cmd}: ${r.out}${r.err}`);
    assert.equal(r.err, `${MIRROR_UNWRITTEN_SERVICE_TEXT}\n`, cmd);
    assert.match(r.out, done);
    assert.equal(refusals, 5, "the rename is tried again a few times before it gives up");
    assert.equal(fs.existsSync(mirror), false);
    assert.equal(lockMirrorPresent(l.sup, clock.now()), false);
    // The same command again, once the file is free: written, and the lock is enforced offline as well.
    const again = await lock(l, cmd, [...args], { ...win, writeMirror: undefined });
    assert.equal(again.code, 0, `${cmd}: ${again.err}`);
    assert.equal(lockMirrorPresent(l.sup, clock.now()), true);
    fs.rmSync(mirror);
  }
  // A rename refused for a moment only: the retry writes it and the command succeeds with nothing on stderr.
  let tries = 0;
  const brief = (file: string, text: string) => {
    if (++tries < 3) throw Object.assign(new Error("EBUSY: resource busy (synthetic)"), { code: "EBUSY" });
    fs.writeFileSync(file, text, { mode: 0o600 });
  };
  const ok = await lock(l, "mode", ["draft-only", "--scope", "session", "--target", "ses_synthetic_win_brief", "--ttl", "2h"], { ...win, writeMirror: brief });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.err, "");
  assert.equal(tries, 3);
  assert.equal(lockMirrorPresent(l.sup, clock.now()), true);
  // A Mac says the same.
  const mac = await lock(l, "mode", ["design-only", "--scope", "session", "--target", "ses_synthetic_mac_mirror"], { ...win, platform: "darwin", writeMirror: held });
  assert.equal(mac.code, 0);
  assert.equal(mac.err, `${MIRROR_UNWRITTEN_SERVICE_TEXT}\n`);
  assert.match(mac.out, /^Lock set: /);
});

test("on Windows a gated lock says at once that what it holds cannot be approved on that computer; stricter modes and other platforms do not", async () => {
  const l = lab();
  const clock = fakeClock();
  const win: LocksCliDeps = { platform: "win32", personPresent: true, verifier: fakeVerifier(), now: clock.now };
  const gated = await lock(l, "mode", ["gated", "--scope", "session", "--target", "ses_synthetic_win_gated", "--ttl", "8h"], win);
  assert.equal(gated.code, 0, gated.err);
  assert.ok(gated.out.endsWith(`\n${WIN32_GATED_TEXT}\n`), gated.out);
  assert.doesNotMatch(WIN32_GATED_TEXT, /supervise up|align mode off|background service|[\u2013\u2014]/);
  const agentGated = await lock(l, "mode", ["gated", "--scope", "session", "--target", "ses_synthetic_win_agent", "--ttl", "2h"], { ...win, personPresent: false, approval: fakeApprovalPort() });
  assert.equal(agentGated.code, 0, agentGated.err);
  assert.ok(agentGated.out.includes(WIN32_GATED_TEXT), agentGated.out);
  const strict = await lock(l, "mode", ["design-only", "--scope", "session", "--target", "ses_synthetic_win_strict", "--ttl", "8h"], win);
  assert.equal(strict.code, 0, strict.err);
  assert.equal(strict.out.includes(WIN32_GATED_TEXT), false, "design only refuses those calls on every platform");
  const mac = await lock(l, "mode", ["gated", "--scope", "session", "--target", "ses_synthetic_mac_gated"], { ...win, platform: "darwin" });
  assert.equal(mac.code, 0, mac.err);
  assert.equal(mac.out.includes(WIN32_GATED_TEXT), false, "elsewhere align-d holds the call for approval");
});

test("on Windows fleet call on and pause-all are refused before anything is paused, because nothing could end them there (D21)", async () => {
  const l = lab();
  seedSession(l.db, { session_id: "ses_synthetic_win_live", started_at: MC_T0 - HOUR, last_active_at: MC_T0 - MIN });
  seedEvent(l.db, { session_id: "ses_synthetic_win_live", kind: "shell", target: "npm install", ts: MC_T0 - MIN });
  const before = snapshot(l.db);
  for (const words of [["call", "on"], ["pause-all"]]) {
    for (const deps of [{ personPresent: true }, { personPresent: false }] as const) {
      const r = await lock(l, "fleet", words, { ...deps, platform: "win32", verifier: fakeVerifier(), now: () => MC_T0 });
      assert.equal(r.code, 1, `${words.join(" ")}: ${r.err}`);
      assert.equal(r.err, `align: ${FLEET_WIN32_TEXT}\n`);
      assert.equal(r.out, "");
    }
  }
  assert.equal(snapshot(l.db), before, "no session paused, no call recorded");
  assert.equal(readFleet(l.db).on_a_call, false);
  // The engine refuses too, whoever calls it.
  assert.throws(() => callOn(l.db, l.sup, MC_T0, "human_cli", "win32"), { message: FLEET_WIN32_TEXT });
  assert.throws(() => pauseAll(l.db, l.sup, MC_T0, "human_cli", "win32"), { message: FLEET_WIN32_TEXT });
  assert.equal(snapshot(l.db), before);
});

test("align mission pass: a person's 24h pass is granted with human_cli; 48h is a usage error before any window; off works for an agent", async () => {
  const l = lab();
  const clock = fakeClock();
  const V = fakeVerifier();
  const port = fakeApprovalPort({ now: clock.now });
  const id = String(seedMission(l.db, { title: "relay-refactor" }).mission_id);

  const grant = await asTerminal(() => mission(l, ["pass", id, "24h"], { personPresent: true, approvalPort: port, verifier: V, now: clock.now, clock: () => 0 }));
  assert.equal(grant.code, 0, grant.err);
  assert.equal(grant.out, "Mission Pass on for relay-refactor until 2026-11-21 10:00 UTC.\n");
  const row = { ...l.db.prepare("SELECT mission_pass_until, mission_pass_set_by, mission_pass_proof_id FROM missions WHERE mission_id = ?").get(id) };
  assert.equal(row.mission_pass_until, MC_T0 + 24 * HOUR);
  assert.equal(row.mission_pass_set_by, "human_cli");
  assert.match(String(row.mission_pass_proof_id), /^hc_[0-9a-f]{16}$/);
  assert.equal(passUntil(l.db, V, id, MC_T0 + MIN), MC_T0 + 24 * HOUR, "the pass verifies");
  assert.equal(port.requests[0].statement, "Let agents work on relay-refactor without asking for 24 hours?");

  const long = await mission(l, ["pass", id, "48h"], { personPresent: true, approvalPort: port, verifier: V, now: clock.now });
  assert.equal(long.code, 2);
  assert.equal(long.err, `align: A Mission Pass lasts from 1h to 24h, or use off (got 48h).\n\n${PASS_USAGE.trimEnd()}\n`);
  assert.equal(port.requests.length, 1, "no window for a usage error");

  const off = await mission(l, ["pass", id, "off"], { personPresent: false, now: clock.now });
  assert.equal(off.code, 0, off.err);
  assert.equal(off.out, 'Mission Pass off for "relay-refactor".\n');
  assert.equal(passUntil(l.db, V, id, MC_T0 + MIN), null);
  assert.equal({ ...l.db.prepare("SELECT mission_pass_until FROM missions WHERE mission_id = ?").get(id) }.mission_pass_until, null);
  assert.equal((await mission(l, ["pass", id, "off"], { personPresent: false, now: clock.now })).out, 'No Mission Pass was on for "relay-refactor".\n');
  const unknown = await mission(l, ["pass", "ms_0000000000000000", "off"], { personPresent: false });
  assert.deepEqual([unknown.code, unknown.err], [1, "align: No mission with that id. Run align mission list.\n"]);
  const bare = await mission(l, ["pass"], { personPresent: true });
  assert.equal(bare.code, 2);
  assert.match(bare.err, /^align: align mission pass takes a mission id and a time from 1h to 24h, or off\.\n\nusage: align mission enable \| disable \| status/);
});

test("align boundary list shows term counts to an agent and the terms to the person; add records who added it", async () => {
  const l = lab();
  const now = () => MC_T0;
  const add = await lock(l, "boundary", ["add", "deny_outbound_terms", "--terms", "Synthetic Corp, Project Synthetic", "--channels", "email,slack"], { personPresent: true, now });
  assert.equal(add.code, 0, add.err);
  assert.match(add.out, /^Boundary added: pb_[0-9a-f]{16}  .*\(deny_outbound_terms\), blocks; terms: "Synthetic Corp", "Project Synthetic"; channels: email, slack\n$/);
  assert.deepEqual({ ...l.db.prepare("SELECT created_by, expires_at FROM permanent_boundaries").get() }, { created_by: "human_cli", expires_at: null });
  const same = await lock(l, "boundary", ["add", "deny_outbound_terms", "--terms", "Synthetic Corp,Project Synthetic", "--channels", "email", "--channels", "slack"], { personPresent: true, now });
  assert.match(same.out, /^That boundary is already set: pb_/);
  assert.equal(Number((l.db.prepare("SELECT COUNT(*) AS n FROM permanent_boundaries").get() as { n: number }).n), 1);

  const asAgent = await lock(l, "boundary", ["list"], { personPresent: false, now });
  assert.equal(asAgent.code, 0);
  assert.match(asAgent.out, /\(deny_outbound_terms\), blocks; 2 terms; channels: email, slack\n/);
  assert.ok(!asAgent.out.includes("Synthetic Corp"), "an agent never sees a term");
  assert.ok(asAgent.out.endsWith("Listed terms are shown only to the person, in their own terminal.\n"));
  const asPerson = await lock(l, "boundary", ["list"], { personPresent: true, now });
  assert.match(asPerson.out, /terms: "Synthetic Corp", "Project Synthetic"/);

  for (const [args, message] of [
    [["add", "deny_outbound_terms"], "align: A deny_outbound_terms boundary needs at least one term.\n"],
    [["add", "deny_everything"], "align: Unknown boundary kind deny_everything. Use one of: "],
    [["add", "deny_destructive_shell", "--enforcement", "maybe"], "align: --enforcement takes block, approve or observe (got maybe).\n"],
    [["add", "deny_destructive_shell", "--colour", "red"], "align: Unknown option --colour.\n"],
    [["drop", "pb_0"], "align: Unknown boundary command: drop.\n"],
  ] as const) {
    const r = await lock(l, "boundary", [...args], { personPresent: true, now });
    assert.equal(r.code, 2, args.join(" "));
    assert.ok(r.err.startsWith(message), `${args.join(" ")}: ${r.err}`);
  }
  const empty = lab();
  assert.equal((await lock(empty, "boundary", ["list"], { personPresent: false })).out, "No boundaries are set.\n");
});

test("align approve-action with an unknown id exits 1 before any window, and creates nothing without a ledger", async () => {
  const l = lab();
  const port = fakeApprovalPort();
  for (const id of ["ea_000000000000", "not-an-id"]) {
    const r = await lock(l, "approve-action", [id], { personPresent: true, approval: port, verifier: fakeVerifier() });
    assert.deepEqual([r.code, r.err, r.out], [1, "align: No held send with that id.\n", ""], id);
  }
  const bare = fs.realpathSync(tmpDir("align-mc-locks-cli-"));
  const env = { HOME: bare, ALIGN_HOME: path.join(bare, ".align-local") };
  const r = await locksCommand("approve-action", ["ea_000000000000"], env, { personPresent: true, approval: port, out: () => {}, err: () => {} });
  assert.equal(r, 1);
  assert.deepEqual(fs.readdirSync(bare), [], "no supervision home was created");
  const usageRun = await lock(l, "approve-action", [], { personPresent: true, approval: port });
  assert.equal(usageRun.code, 2);
  assert.equal(port.requests.length, 0);
});

test("approve-action: the person reads the held send and approves it, the session is told and woken, and the retry through handleHook runs once", async () => {
  const l = lab();
  const clock = fakeClock();
  const V: ProofVerifier & { checks: unknown[] } = fakeVerifier();
  const port = fakeApprovalPort({ now: clock.now });
  addBoundary(l.db, "require_approval_external_send", {}, "approve", "human_cli", MC_T0);
  const send = (call: string) => parseHookInput("claude", "PreToolUse", {
    session_id: "ses_synthetic_send", cwd: l.repo, tool_name: "mcp__synthetic_gmail__send_message",
    tool_input: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text." }, tool_use_id: call,
  }, new Map())!;
  const viaHook = (call: string, now: number) => {
    const out = handleHook(l.db, l.sup, send(call), now, true, null, false, true, true);
    return { exit_code: out.exit_code, reason: out.exit_code === 2 ? (JSON.parse(out.stdout).hookSpecificOutput?.permissionDecisionReason ?? null) as string | null : null };
  };
  setGuardVerifier(V);
  try {
    const first = viaHook("call_synthetic_1", MC_T0);
    assert.equal(first.exit_code, 2);
    const id = HELD.exec(first.reason ?? "")?.[1];
    assert.ok(id, String(first.reason));

    // The hold put its banner in the queue; it is an open alert until the person decides.
    const banner = (): { status: string; acked_at: number | null } => ({ ...(l.db.prepare("SELECT status, acked_at FROM notifications WHERE action_id = ?").get(id) as { status: string; acked_at: number | null }) });
    assert.deepEqual([banner(), openAlerts(l.db, MC_T0 + MIN, 20).map((a) => a.action_id)], [{ status: "queued", acked_at: null }, [id]]);

    clock.set(MC_T0 + MIN);
    const wakes: { socket: string; ids: string[] }[] = [];
    const wake = async (socket: string, ids: readonly string[]) => (wakes.push({ socket, ids: [...ids] }), { woke: ids.length, queued: 0 });
    const r = await asTerminal(() => lock(l, "approve-action", [id], { personPresent: true, approval: port, verifier: V, now: clock.now, clock: () => 0, wake }));
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trimEnd().split("\n");
    assert.match(lines[0], new RegExp(`^Held email \\S+ ${id}, held at 2026-11-20 10:00 UTC$`));
    assert.ok(lines.includes("  to: person@example.test"), r.out);
    assert.ok(lines.includes("  subject: Weekly status (synthetic)"), r.out);
    assert.ok(lines.some((x) => x.startsWith("  checks: ")), r.out);
    assert.deepEqual(lines.slice(-3), [
      `Approved ${id}: the same call is allowed once in the next 30 minutes.`,
      "Left a message for session ses_synthetic_send to make the same call again.",
      "Woke 1 session.",
    ]);
    assert.deepEqual(port.requests.map((q) => q.kind), ["action_approve"]);
    const messages = l.db.prepare("SELECT message_id, to_session_id, mode, body FROM mailbox_messages").all().map((m) => ({ ...m }));
    assert.equal(messages.length, 1);
    assert.deepEqual({ ...messages[0], message_id: undefined }, { message_id: undefined, to_session_id: "ses_synthetic_send", mode: "next_turn", body: approvedSendText(id) });
    assert.deepEqual(wakes, [{ socket: path.join(l.sup, "supervise.sock"), ids: [String(messages[0].message_id)] }]);
    assert.equal(getAction(l.db, id)?.status, "approved");
    assert.equal(getAction(l.db, id)?.approved_by, "human_cli");
    // Decided in a terminal: the banner that asked is acknowledged with the decision, so it is not an open alert and,
    // had a call held it back, it is not shown once the call ends.
    assert.deepEqual([banner(), openAlerts(l.db, MC_T0 + MIN, 20)], [{ status: "queued", acked_at: MC_T0 + MIN }, []]);
    assert.deepEqual(planDelivery(l.db, { channel: "desktop", severity: "high", acked_at: banner().acked_at }, {}, MC_T0 + MIN), { kind: "suppress", reason: "acked" });
    const twice = await asTerminal(() => lock(l, "approve-action", [id], { personPresent: true, approval: port, verifier: V, now: clock.now }));
    assert.deepEqual([twice.code, twice.err], [1, "align: That send is no longer waiting for approval (it is approved).\n"]);

    const retry = viaHook("call_synthetic_retry", MC_T0 + 2 * MIN);
    assert.equal(retry.exit_code, 0, JSON.stringify(retry));
    assert.equal(getAction(l.db, id)?.approval_consumed_at, MC_T0 + 2 * MIN);
    const again = viaHook("call_synthetic_again", MC_T0 + 3 * MIN);
    assert.equal(again.exit_code, 2, "allowed once only");
    assert.notEqual(HELD.exec(again.reason ?? "")?.[1], id);
  } finally {
    setGuardVerifier(null);
  }
});

test("align deny-action denies a held send without a person; a second deny and an unknown id exit 1", async () => {
  const l = lab();
  const held = seedPendingSend(l.db);
  const id = String(held.action_id);
  // The banner of the hold, and the Slack row the watchdog queues for it, both still waiting to be delivered.
  enqueueNotification(l.db, { dedupe_key: `ea:${id}`, source_type: "boundary_approval", severity: "high", title: "Align is holding a send for your approval", body: "Synthetic.", action_id: id, channels: ["desktop"] }, MC_T0 + 1_000);
  enqueueNotification(l.db, { dedupe_key: `ea:${id}:slack`, source_type: "boundary_approval", severity: "high", title: "Approval needed", body: "Synthetic.", action_id: id, channels: ["slack"] }, MC_T0 + 2_000);
  // A notice about something else stays open.
  enqueueNotification(l.db, { dedupe_key: "synthetic:other", source_type: "watch", severity: "high", title: "Synthetic other notice", body: "Synthetic.", channels: ["desktop"] }, MC_T0 + 3_000);
  assert.equal(openAlerts(l.db, MC_T0 + MIN, 20).length, 3);
  const r = await lock(l, "deny-action", [id], { personPresent: false, now: () => MC_T0 + MIN });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `Denied ${id}: the held email send to person@example.test will not run.\n`);
  assert.equal(getAction(l.db, id)?.status, "denied");
  // The decision acknowledges the notices that asked for it, whichever surface it came from.
  assert.deepEqual(openAlerts(l.db, MC_T0 + MIN, 20).map((a) => a.title), ["Synthetic other notice"]);
  assert.deepEqual(
    (l.db.prepare("SELECT channel, acked_at FROM notifications WHERE action_id = ? ORDER BY channel").all(id) as { channel: string; acked_at: number | null }[]).map((n) => [n.channel, n.acked_at]),
    [["desktop", MC_T0 + MIN], ["slack", MC_T0 + MIN]],
  );
  const again = await lock(l, "deny-action", [id], { personPresent: false, now: () => MC_T0 + 2 * MIN });
  assert.deepEqual([again.code, again.err], [1, "align: That send is no longer waiting for approval (it is denied).\n"]);
  const unknown = await lock(l, "deny-action", ["ea_000000000000"], { personPresent: false });
  assert.deepEqual([unknown.code, unknown.err], [1, "align: No held send with that id.\n"]);
  assert.equal((await lock(l, "deny-action", [], {})).code, 2);
});

test("after a resume or an approval the CLI says whether the session will see the message: align-d's /health steering decides", posixPty, async () => {
  assert.equal(queuedText(1, true), "The message is queued: the session sees it on the next turn.");
  assert.equal(queuedText(2, true), "The message is queued: 2 sessions see it on the next turn.");
  assert.equal(queuedText(1, false), "The message is queued, but Align is not passing messages to sessions (its background service runs without --steering), so tell the session yourself.");
  assert.equal(queuedText(2, null), "The message is queued. The sessions see it on the next turn only while Align's background service runs with --steering; otherwise tell them yourself.");
  for (const t of [queuedText(1, true), queuedText(1, false), queuedText(3, null)]) assert.doesNotMatch(t, /[\u2013\u2014]/);

  // A synthetic align-d on a private socket: /wake answers 404 (started without --wake), /health says steering.
  const dir = fs.realpathSync(tmpDir("mc-wk-"));
  const sock = path.join(dir, "s.sock");
  const id = "m_0123456789abcdef";
  for (const steering of [false, true]) {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/health") return void res.end(JSON.stringify({ ok: true, guardrails: false, steering }));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    fs.chmodSync(sock, 0o600);
    try {
      assert.deepEqual(await wakeThroughAlignD(sock, [id]), { woke: 0, queued: 1, steering });
      assert.deepEqual(seen, [`POST /wake/${id}`, "GET /health"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(sock, { force: true });
    }
  }
  // Nothing listening: queued, and Align cannot say whether it will be passed on.
  assert.deepEqual(await wakeThroughAlignD(sock, [id]), { woke: 0, queued: 1, steering: null });

  // Through align approve-action: the text never claims the session was told when align-d does not pass messages on.
  const l = lab();
  const port = fakeApprovalPort({ now: () => MC_T0 + MIN });
  seedSession(l.db, { session_id: "ses_synthetic_wake", last_active_at: MC_T0 });
  for (const [steering, last] of [
    [false, queuedText(1, false)],
    [null, queuedText(1, null)],
  ] as const) {
    const held = seedPendingSend(l.db, { session_id: "ses_synthetic_wake" });
    const r = await asTerminal(() => lock(l, "approve-action", [String(held.action_id)], {
      personPresent: true, approval: port, verifier: fakeVerifier(), now: () => MC_T0 + MIN, clock: () => 0, wake: async (_s, ids) => ({ woke: 0, queued: ids.length, steering }),
    }));
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trimEnd().split("\n");
    assert.deepEqual(lines.slice(-2), ["Left a message for session ses_synthetic_wake to make the same call again.", last]);
    assert.ok(!r.out.includes("Told session"));
  }
});

test("align fleet call off as a person reports resumed and kept counts and wakes the resumed sessions; resume-all resumes only pause-all pauses", async () => {
  const l = lab();
  const clock = fakeClock();
  const V = fakeVerifier();
  const port = fakeApprovalPort({ now: clock.now });
  for (const [id, cmd] of [["ses_call_a", "git fetch origin"], ["ses_call_b", "npm install"], ["ses_call_c", "pip install synthetic-package"]]) {
    seedSession(l.db, { session_id: id, last_active_at: MC_T0 - MIN });
    seedEvent(l.db, { session_id: id, ts: MC_T0 - MIN, kind: cmd.startsWith("git ") ? "git" : "shell", target: cmd, cmd_prefix: null, is_test: 0, is_verify: 0 });
  }
  const on = await lock(l, "fleet", ["call", "on"], { personPresent: false, now: clock.now });
  assert.equal(on.code, 0, on.err);
  clock.advance(2 * MIN);
  // The person pauses C by hand while it is paused for the call: the call's end keeps it paused.
  control(l.db, l.sup, { session_id: "ses_call_c", action: "pause", reason: "person's own hold" }, clock.now(), true, { by: "human_cli" });
  clock.advance(MIN);
  const wakes: string[][] = [];
  const wake = async (_socket: string, ids: readonly string[]) => (wakes.push([...ids]), { woke: 1, queued: ids.length - 1, steering: true });
  const off = await asTerminal(() => lock(l, "fleet", ["call", "off"], { personPresent: true, approval: port, verifier: V, now: clock.now, clock: () => 0, wake }));
  assert.equal(off.code, 0, off.err);
  assert.equal(off.out, "Call ended; resumed 2 sessions, 1 kept paused.\nWoke 1 session.\nThe message is queued: the session sees it on the next turn.\n");
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].length, 2);
  assert.equal(readFleet(l.db).on_a_call, false);
  const status = (id: string) => ({ ...l.db.prepare("SELECT status, pause_origin FROM sessions WHERE session_id = ?").get(id) });
  assert.deepEqual(status("ses_call_a"), { status: "active", pause_origin: null });
  assert.deepEqual(status("ses_call_c"), { status: "paused", pause_origin: "manual" });
  const none = await asTerminal(() => lock(l, "fleet", ["call", "off"], { personPresent: true, approval: port, verifier: V, now: clock.now }));
  assert.deepEqual([none.code, none.out], [0, "No call is on.\n"]);
  assert.equal(port.requests.length, 1);

  // pause-all, then resume-all: the person's own pause of C stays.
  const all = await lock(l, "fleet", ["pause-all"], { personPresent: true, now: clock.now });
  assert.equal(all.out, "Paused 2 sessions. align fleet resume-all resumes them.\n");
  clock.advance(MIN);
  const resume = await asTerminal(() => lock(l, "fleet", ["resume-all"], { personPresent: true, approval: port, verifier: V, now: clock.now, clock: () => 0, wake: async (_s, ids) => ({ woke: 0, queued: ids.length, steering: true }) }));
  assert.equal(resume.code, 0, resume.err);
  assert.equal(resume.out, "Resumed 2 sessions.\nThe message is queued: 2 sessions see it on the next turn.\n");
  assert.deepEqual(status("ses_call_b"), { status: "active", pause_origin: null });
  assert.deepEqual(status("ses_call_c"), { status: "paused", pause_origin: "manual" });
  assert.equal((await lock(l, "fleet", ["call", "maybe"], {})).code, 2);
});

test("align fleet quiet-hours: only a person sets a range or turns it off (no approval window, Windows too); LOCK_OWN holds the range form only", async () => {
  const l = lab();
  const clock = fakeClock();
  const port = fakeApprovalPort({ now: clock.now });
  const refused = await lock(l, "fleet", ["quiet-hours", "22:00-07:00"], { personPresent: false, now: clock.now });
  assert.deepEqual([refused.code, refused.err], [1, PERSON_ONLY("align fleet quiet-hours")]);
  const bad = await lock(l, "fleet", ["quiet-hours", "22:00-7"], { personPresent: true, now: clock.now });
  assert.equal(bad.code, 2);
  assert.equal(bad.err.split("\n")[0], "align: align fleet quiet-hours takes a range from 00:00 to 23:59 such as 22:00-07:00 (local time), or off (got 22:00-7).");
  assert.ok(bad.err.includes(`\n${commandHelp("fleet").trimEnd()}\n`), "a usage error prints the fleet help");
  for (const args of [["quiet-hours", "22:00", "-", "07:00"], ["quiet-hours", "22:00-07:00"]]) {
    const r = await lock(l, "fleet", args, { personPresent: true, approval: port, now: clock.now, platform: "win32" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Quiet hours set: 22:00 to 07:00, local time, across midnight\./);
  }
  assert.equal(port.requests.length, 0, "no approval window: quiet hours never loosen a lock");
  assert.match((await lock(l, "fleet", ["status"], { now: clock.now })).out, /Quiet hours: 22:00 to 07:00, local time\.\n$/);
  assert.deepEqual(await lock(l, "fleet", ["quiet-hours", "off"], { personPresent: false, now: clock.now }), { code: 1, out: "", err: PERSON_ONLY("align fleet quiet-hours") });
  assert.equal((await lock(l, "fleet", ["quiet-hours", "off"], { personPresent: true, now: clock.now })).code, 0);
  assert.equal(l.db.prepare("SELECT quiet_hours_json AS v FROM fleet_state WHERE id = 1").get()?.v, null);
  assert.match((await lock(l, "fleet", ["bogus"], {})).err, /Unknown fleet command|Name a fleet command/);
  assert.match((await lock(l, "fleet", [], {})).err, /^align: Name a fleet command: call on, call off, call status, pause-all, resume-all, quiet-hours or status\./);
  // An agent's `align fleet quiet-hours <range>` is the person's own command while a lock is live; `off` is not.
  assert.ok((LOCK_OWN as readonly string[]).includes("fleet quiet-hours"));
  for (const args of [["fleet", "quiet-hours", "22:00-07:00"], ["fleet", "quiet-hours", "22:00", "-", "07:00"], ["--json", "fleet", "quiet-hours", "1:00-2:00"]]) {
    assert.equal(lockOwnCommand(args), "fleet quiet-hours", args.join(" "));
  }
  for (const args of [["fleet", "quiet-hours", "off"], ["fleet", "quiet-hours"], ["fleet", "status"], ["fleet", "call", "on"]]) {
    assert.equal(lockOwnCommand(args), null, args.join(" "));
  }
  assertNoShimRun();
});

test("align mode --help prints the mode lines; every lock command has its own help lines and is in the registry", async () => {
  for (const cmd of LOCK_COMMANDS) assert.ok(MC_COMMANDS.has(cmd), cmd);
  const m = machine({ ledger: false });
  const r = runPiped(m, ["mode", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${commandHelp("mode")}\n`);
  assert.match(r.stdout, /^  align mode \[design-only\|draft-only\|gated\|unrestricted\|off\|status\] \[--scope session\|mission\|repo\] \[--target <id>\]\n/);
  assert.deepEqual(fs.readdirSync(m.home), [], "help creates nothing");
  for (const [cmd, first] of [
    ["boundary", "  align boundary list"], ["fleet", "  align fleet call on|status"],
    ["approve-action", "  align approve-action <held send id> [--allow-software-key]"], ["deny-action", "  align deny-action <held send id>"],
  ] as const) {
    assert.ok(commandHelp(cmd).startsWith(first), cmd);
  }
  assert.match(commandHelp("fleet"), /pause-all pauses coding sessions; align pause pauses Align's own review requests/);
  assert.match(commandHelp("mission"), /\n  align mission pass <mission id> <1h\.\.24h\|off> \[--allow-software-key\]\n/);
  assert.match(commandHelp("mission"), /^  align mission enable\|disable\|status\|list\|show\|archive\|pass\n/, "the main help names pass");
  // The loosening fleet commands (call off, resume-all) take --allow-software-key and only they show it (the others
  // refuse it), and the Windows rules show in each command's own help.
  assert.match(commandHelp("fleet"), /^  align fleet call on\|status\n  align fleet call off \[--allow-software-key\]\n/m);
  assert.match(commandHelp("fleet"), /^  align fleet pause-all\|status\n  align fleet resume-all \[--allow-software-key\]\n/m);
  for (const line of commandHelp("fleet").split("\n").filter((x) => /^ {2}align fleet /.test(x) && x.includes("--allow-software-key"))) {
    assert.match(line, /^ {2}align fleet (call off|resume-all) \[--allow-software-key\]$/, line);
  }
  assert.match(commandHelp("fleet"), /On Windows call on and pause-all are refused/);
  // PR 5: quiet hours, a person's setting with no approval key, after the resume-all block.
  assert.match(commandHelp("fleet"), /\n {2}align fleet quiet-hours <HH:MM>-<HH:MM>\|off\n {31}local hours \(a range may cross midnight\) when Align shows no desktop notice of medium or\n {31}low importance; high ones always show; only a person can set them or turn them off$/);
  assert.match(commandHelp("mode"), /On Windows a lock needs --ttl \(1h to 30d\) and ends then; loosening one is refused there/);
  assert.match(commandHelp("boundary"), /On Windows a boundary needs --ttl \(1h to 30d\) and ends then; removing one is refused there/);
  // PR 6: align-d runs on Windows, so a send a lock or boundary holds waits for an approval Windows cannot give yet
  // (D21); the old "until the background service runs on Windows" lines are gone.
  assert.match(commandHelp("mode"), /and a send or push a gated lock holds for approval cannot be approved there yet/);
  assert.match(commandHelp("boundary"), /and a send it holds for approval cannot be approved there yet/);
  assert.doesNotMatch(`${commandHelp("mode")}${commandHelp("boundary")}`, /until Align's background service runs on Windows/);
  // Every flag align boundary add takes is in its help.
  const addHelp = commandHelp("boundary").split("\n").filter((x) => /^\s+(align boundary add|\[--)/.test(x)).join(" ");
  for (const flag of ["terms", "enforcement", "channels", "repos", "missions", "surfaces", "ttl", "protected-branches", "rm-allow", "soft-secrets"]) {
    assert.ok(addHelp.includes(`[--${flag} `), flag);
  }
  assert.doesNotMatch(`${commandHelp("mode")}${commandHelp("fleet")}${commandHelp("boundary")}`, /[\u2013\u2014]/);
  const l = lab();
  assert.equal((await lock(l, "mode", ["--help"])).out, `${commandHelp("mode")}\n`);
  assertNoShimRun();
});

test("as a person at a terminal without a key this terminal can use, every loosening command and mission enable is refused with the needs-your-key text; from a pipe, with the person-only text", posixPty, async () => {
  const l = lab();
  const now = Date.now();
  const ids = everythingLocked(l, now);
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: l.home, ALIGN_HOME: path.join(l.home, ".align"), ALIGN_SUPERVISION_HOME: l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const m: Machine = { root: l.root, home: l.home, sup: l.sup, env };
  let hint: string;
  if (process.platform === "darwin") {
    // With no key at all, a Mac would set one up with a real Touch ID window. Set up a key this terminal cannot use
    // instead: a software key held only in this test process's memory, never written where the CLI could use it.
    // Enrolled as a software key, so the CLI child neither builds nor runs the Swift approval window (D39).
    const answer = await v3ApprovalPort({ HOME: l.home, ALIGN_HOME: l.sup }, { helper: softwareHelper(Date.now, { assurance: "software-key" }), platform: "darwin", io: { err: () => {} } })
      .confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: now + HOUR }), statement: "Let agents work on relay-refactor?" });
    assert.ok(!("refused" in answer));
    env.ALIGN_ALLOW_SOFTWARE_KEY = "1"; // or a Mac counts it as no key
    hint = "The approval did not verify, so nothing changed. Run the command again.";
  } else {
    hint = notEnrolledHint("linux"); // no key set up, and no --allow-software-key
  }
  const before = snapshot(l.db);
  const enable: Loosening = { label: "align mission enable", key: "align mission enable", cmd: "mission", args: ["enable"] };
  for (const c of [...loosening(l, ids), enable]) {
    const argv = [c.cmd === "mission" ? "mission" : c.cmd, ...c.args];
    const piped = runPiped(m, argv);
    assert.equal(piped.status, 1, `${c.label}: ${piped.stderr}`);
    assert.equal(piped.stderr, PERSON_ONLY(c.label), c.label);
    const r = runAsPerson(m, argv);
    assert.equal(r.status, 1, `${c.label}: ${r.out}`);
    assert.ok(r.out.endsWith(`align: ${needsKeyText(c.key)} ${hint}\n`), `${c.label}: ${r.out}`);
  }
  assert.equal(snapshot(l.db), before, "nothing changed");
  assert.equal(fs.existsSync(path.join(l.sup, "approvals", "bin")), false, "the CLI neither built nor put the approval window program in place");
  assertNoShimRun();
});
