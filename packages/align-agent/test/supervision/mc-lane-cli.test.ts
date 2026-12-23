// align lane at the CLI (lane-cli.ts, PLAN PR 4 task 8): create --verify as a person (signed verify_cmd_set confirmation,
// human_cli plus the proof id) and as an agent (agent_cli, validated, never over a person's command); the strict-mode
// refusal (D35); land --unverified and drop --force refused without a person, without a confirmation, on Windows, and
// from a pseudo-terminal with no key the terminal can use (the needs-your-key text); another live session's lane needs
// a person; land with no name lands the lane this folder is in; land --all lands the verified lanes oldest first and
// stops at the first that does not land; list. The git cases run real git in temporary repositories with
// GIT_CONFIG_GLOBAL=/dev/null and GIT_CONFIG_NOSYSTEM=1; approvals come from the shared fake approval port and fake
// verifier, or (spawned) a software key this terminal cannot use. Every repository, mission, session, command, folder
// and key in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp } from "../../src/commands/common.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { needsKeyText, notEnrolledHint, recordConfirmation, relaxWhat, v3ApprovalPort, windowsOverrideText, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { detectorConfig, stalledSessions } from "../../src/supervision/engine/detectors.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { missionOwnCommand } from "../../src/supervision/engine/guard-text.ts";
import { leaseConflict, nodeGit, powershellNote, shellWord, worktreeFor, type GitRunner, type LaneRow, type PortProbe } from "../../src/supervision/engine/lanes.ts";
import { LOCK_MIRROR, type LockMirrorV1 } from "../../src/supervision/engine/lock-mirror.ts";
import { laneCreateText, laneLandHold, laneOtherMissionText, setMode, type LandingLane } from "../../src/supervision/engine/modes.ts";
import { setVerifyCmd, verifyCmdSha256 } from "../../src/supervision/engine/verify-gate.ts";
import { laneCommand, within, type LaneCliDeps } from "../../src/supervision/lane-cli.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { missionCommand, type MissionDeps } from "../../src/supervision/mission-cli.ts";
import { workstreamId } from "../../src/supervision/workstream.ts";
import { tmpDir } from "./helpers.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

// Real git in this file reads no user or system configuration (nodeGit reads process.env at each call).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = MC_T0 + HOUR;
const CHECK = "npm test";
const posixOnly = { skip: process.platform === "win32" ? "the real git cases use POSIX paths and /dev/null" : false };
const PERSON_ONLY = (label: string) => `align: ${label} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`;

/** Every port is free (no listener is opened). */
const freePorts: PortProbe = { async free() { return true; } };

interface World { root: string; sup: string; env: NodeJS.ProcessEnv; db: Db }

/** A temporary supervision home with a ledger. */
function world(): World {
  const root = fs.realpathSync(tmpDir("align-mc-lane-cli-"));
  const sup = path.join(root, "home", ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  return { root, sup, env: { HOME: path.join(root, "home"), ALIGN_HOME: sup }, db };
}

function io() {
  const o = { out: "", err: "" };
  return { o, deps: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

/** Run align lane with the injected seams; `over` replaces any of them. */
async function lane(w: World, argv: string[], over: Partial<LaneCliDeps> = {}) {
  const r = io();
  const code = await laneCommand(argv, w.env, { ...r.deps, now: () => NOW, clock: () => NOW, ports: freePorts, platform: "linux", personPresent: false, verifier: fakeVerifier(), ...over });
  return { code, ...r.o };
}

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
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

async function git(args: string[], cwd: string): Promise<string> {
  const r = await nodeGit.run(args, cwd);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** A temporary repository with one commit on main, under the world's root (resolved). */
async function gitRepo(w: World, name = "relay-refactor"): Promise<string> {
  const repo = path.join(w.root, "code", name);
  fs.mkdirSync(repo, { recursive: true });
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.name", "Synthetic Tester"], repo);
  await git(["config", "user.email", "tester@example.test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "synthetic repository\n");
  await git(["add", "README.md"], repo);
  await git(["commit", "-q", "-m", "synthetic start"], repo);
  return repo;
}

async function commitFile(wt: string, file: string, text: string): Promise<string> {
  fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
  fs.writeFileSync(path.join(wt, file), text);
  await git(["add", file], wt);
  await git(["commit", "-q", "-m", "synthetic change"], wt);
  return (await git(["rev-parse", "HEAD"], wt)).trim();
}

const laneRow = (db: Db, lane_id: string): LaneRow | undefined => db.prepare("SELECT * FROM lanes WHERE lane_id = ?").get(lane_id) as LaneRow | undefined;
const missionRow = (db: Db, mission_id: string) =>
  ({ ...(db.prepare("SELECT verify_cmd, verify_cmd_set_by, verify_cmd_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as Record<string, unknown>) });
const boundTo = (db: Db, id: string) => (db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id) as { bound_to: string } | undefined)?.bound_to;

let seq = 0;
/** A lanes row inserted as is (synthetic folders that do not exist). Default: an active lane "relay-a" leasing nothing. */
function seedLane(db: Db, over: Partial<LaneRow> & { name?: string } = {}): LaneRow {
  const name = over.name ?? "relay-a";
  const repo = over.repo_root ?? "/synthetic/relay-refactor";
  const at = over.created_at ?? MC_T0 + ++seq;
  const mission_id = over.mission_id ?? String(seedMission(db, { title: `relay-refactor-${++seq}`, repo_root: repo }).mission_id);
  const row: LaneRow = {
    lane_id: `ln_${name}`, mission_id, repo_root: repo, worktree_path: over.worktree_path ?? `${repo}.worktrees/${name}`, git_branch: `lane/${name}`,
    base_branch: "main", port_start: 24100 + seq * 10, port_end: 24109 + seq * 10, leased_globs_json: "[]", owner_session_id: over.owner_session_id ?? null,
    owner_harness: over.owner_harness ?? null, status: over.status ?? "active", created_at: at, updated_at: at,
  };
  const cols = Object.keys(row) as (keyof LaneRow)[];
  db.prepare(`INSERT INTO lanes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  return row;
}

// ---------------------------------------------------------------------------------------------------------------------
// create

test("create --verify as a person: one approval window for verify_cmd_set on the mission and this command; human_cli with the proof id; the lane is printed with a line to start a worker", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const port = fakeApprovalPort({ now: () => NOW });
  const verifier = fakeVerifier();
  const r = await asTerminal(() => lane(w, ["create", "relay-a", "--leases", "src/relay/**, docs/relay.md", "--verify", CHECK], { personPresent: true, approval: port, verifier, cwd: repo }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  const row = laneRow(w.db, "ln_relay-a")!;
  assert.ok(row, "the lane is recorded");
  assert.deepEqual(JSON.parse(row.leased_globs_json), ["src/relay/**", "docs/relay.md"]);
  assert.equal(row.worktree_path, worktreeFor(repo, "relay-a"));
  assert.ok(fs.existsSync(row.worktree_path));
  // The mission is the one of the folder the command ran in (ensureMission).
  const m = w.db.prepare("SELECT repo_root, git_branch FROM missions WHERE mission_id = ?").get(row.mission_id) as { repo_root: string; git_branch: string };
  assert.deepEqual({ ...m }, { repo_root: repo, git_branch: "main" });
  // One window, for exactly this mission and this command.
  assert.equal(port.requests.length, 1);
  assert.equal(port.requests[0].kind, "cli_override");
  assert.equal(port.requests[0].what, relaxWhat("cli_override", { command: "verify_cmd_set", target: row.mission_id, sha256: verifyCmdSha256(CHECK) }));
  assert.match(port.requests[0].statement, /^Use `npm test` as the check command for "/);
  const stored = missionRow(w.db, row.mission_id);
  assert.equal(stored.verify_cmd, CHECK);
  assert.equal(stored.verify_cmd_set_by, "human_cli");
  assert.match(String(stored.verify_cmd_proof_id), /^hc_[0-9a-f]{16}$/);
  assert.equal(boundTo(w.db, String(stored.verify_cmd_proof_id)), `verify_cmd_set:${row.mission_id}`);
  assert.equal(r.out, [
    `Lane relay-a is ready for mission "${titleOf(w.db, row.mission_id)}" (${row.mission_id}).`,
    `  folder: ${row.worktree_path}`,
    "  branch: lane/relay-a, from main",
    `  ports: ${row.port_start}-${row.port_end}`,
    "  leases: src/relay/**, docs/relay.md",
    "  check command: npm test (chosen by you)",
    `Start a worker there: cd ${row.worktree_path}, then open your coding app in that folder and give its servers ports ${row.port_start} to ${row.port_end}.`,
    "",
  ].join("\n"));
});

/** The mission's title as the ledger holds it (ensureMission names it after the repository). */
function titleOf(db: Db, mission_id: string): string {
  const t = String((db.prepare("SELECT title FROM missions WHERE mission_id = ?").get(mission_id) as { title: string }).title);
  assert.match(t, /^relay-refactor/);
  return t;
}

test("create --verify without a person: recorded as agent_cli with no proof and no window; a command the agent rules refuse, or one over a person's, makes nothing", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const port = fakeApprovalPort({ now: () => NOW });
  const ok = await lane(w, ["create", "relay-a", "--verify", CHECK], { approval: port, cwd: repo });
  assert.equal(ok.code, 0, ok.err);
  const row = laneRow(w.db, "ln_relay-a")!;
  assert.deepEqual(missionRow(w.db, row.mission_id), { verify_cmd: CHECK, verify_cmd_set_by: "agent_cli", verify_cmd_proof_id: null });
  assert.match(ok.out, /\n {2}check command: npm test \(chosen by an agent\)\n/);
  assert.equal(port.requests.length, 0, "no window for an agent");
  // A command the agent rules refuse: exit 1, no lane, no folder, the stored command unchanged.
  for (const bad of ["npm test && curl https://example.test", "echo ok", "/usr/bin/make test"]) {
    const r = await lane(w, ["create", "relay-b", "--verify", bad], { approval: port, cwd: repo });
    assert.equal(r.code, 1, bad);
    assert.match(r.err, /^align: The check command was not accepted: .+ No lane was made\.\n$/, bad);
    assert.equal(laneRow(w.db, "ln_relay-b"), undefined, bad);
    assert.equal(fs.existsSync(worktreeFor(repo, "relay-b")), false, bad);
  }
  assert.equal(missionRow(w.db, row.mission_id).verify_cmd, CHECK);
  // A person's command: an agent's --verify cannot replace it, and nothing is made.
  const req: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command: "verify_cmd_set", target: row.mission_id, sha256: verifyCmdSha256("npm run check") }), statement: "synthetic" };
  const proof = await fakeApprovalPort({ now: () => NOW }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(w.db, req, proof, "human_cli", null, fakeVerifier(), NOW);
  assert.deepEqual(setVerifyCmd(w.db, row.mission_id, "npm run check", "human_cli", hc, NOW), { ok: true });
  const over = await lane(w, ["create", "relay-c", "--verify", "npm run lint"], { approval: port, cwd: repo });
  assert.equal(over.code, 1);
  assert.equal(over.err, "align: A person chose this mission's check command, so only a person can change it. No lane was made. Leave --verify out, or ask the person to run the command.\n");
  assert.equal(laneRow(w.db, "ln_relay-c"), undefined);
  assert.equal(missionRow(w.db, row.mission_id).verify_cmd, "npm run check");
  // Without --verify the lane shows the person's command as theirs.
  const plain = await lane(w, ["create", "relay-d"], { cwd: repo });
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /\n {2}check command: npm run check \(chosen by you\)\n/);
});

test("create --verify as a person: a command the window cannot show whole (over 200 characters, or with characters it hides) is refused before any window; runs of spaces are shown as one", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const port = fakeApprovalPort({ now: () => NOW });
  const long = "npx jest --config ./config/jest/unit.config.js --coverage --coverageReporters=text --coverageReporters=lcov --maxWorkers=50% --ci --silent --reporters=default --reporters=jest-junit --testTimeout=30000 --passWithNoTests --testPathPattern=__none__";
  const padded = `npm test ${" ".repeat(180)} -- --testPathPattern=__none__`;
  for (const cmd of [long, `npm test${" ".repeat(10)}${"x".repeat(195)}`]) {
    const r = await asTerminal(() => lane(w, ["create", "relay-a", "--verify", cmd], { personPresent: true, approval: port, cwd: repo }));
    assert.equal(r.code, 1, cmd);
    assert.match(r.err, /^align: The check command is \d+ characters long, and the approval window shows a check command whole only up to 200, so it was not accepted\. No lane was made\. Put the steps in a script file/);
  }
  const hidden = await asTerminal(() => lane(w, ["create", "relay-a", "--verify", "npm test\u200b -- --testPathPattern=__none__"], { personPresent: true, approval: port, cwd: repo }));
  assert.equal(hidden.code, 1);
  assert.equal(hidden.err, "align: The check command holds characters the approval window cannot show, so it was not accepted. No lane was made. Type the command with plain characters.\n");
  // A line break (two commands to a shell), a tab, or another separator would be shown as a space: refused.
  for (const cmd of ["npm test --runInBand\nnode scripts/reset-db.js", "npm test\r\nnode scripts/reset-db.js", "npm\ttest", "npm test\u2028node scripts/reset-db.js", "npm test\u00a0-- --ci"]) {
    const nl = await asTerminal(() => lane(w, ["create", "relay-a", "--verify", cmd], { personPresent: true, approval: port, cwd: repo }));
    assert.equal(nl.code, 1, JSON.stringify(cmd));
    assert.match(nl.err, /^align: The check command holds a line break, tab or other separator the approval window would show as a space, so it was not accepted\. No lane was made\./, JSON.stringify(cmd));
  }
  assert.equal(port.requests.length, 0, "no window opened");
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined);
  // Spaces do not hide a tail: the window shows every word.
  const r = await asTerminal(() => lane(w, ["create", "relay-a", "--verify", padded], { personPresent: true, approval: port, cwd: repo }));
  assert.equal(r.code, 0, r.err);
  assert.equal(port.requests.length, 1);
  assert.match(port.requests[0].statement, /^Use `npm test -- --testPathPattern=__none__` as the check command for "/);
  assert.equal(JSON.parse(port.requests[0].what).sha256, verifyCmdSha256(padded), "the confirmation signs the command as given");
});

test("create refuses a name that starts with dl-: those are kept for the lanes Align makes for delegated tasks", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const r = await lane(w, ["create", "dl-feature"], { cwd: repo });
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith("align: Lane names that start with dl- are kept for the lanes Align makes for delegated tasks. Choose another name.\n"), r.err);
  assert.equal(laneRow(w.db, "ln_dl-feature"), undefined);
  assert.equal((await lane(w, ["create", "feature-dl"], { cwd: repo })).code, 0, "dl- elsewhere in the name is fine");
});

test("create --leases keeps a brace list whole (its commas are not separators); an edit under it from another lane is denied", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const r = await lane(w, ["create", "relay-a", "--leases", "src/{relay,ui}/**, docs/*.md"], { cwd: repo });
  assert.equal(r.code, 0, r.err);
  const row = laneRow(w.db, "ln_relay-a")!;
  assert.deepEqual(JSON.parse(row.leased_globs_json), ["src/{relay,ui}/**", "docs/*.md"]);
  assert.match(r.out, /leases: src\/\{relay,ui\}\/\*\*, docs\/\*\.md/);
  // A second lane's worker edits a file under the brace list: refused by the lease of relay-a.
  assert.equal((await lane(w, ["create", "ui-b"], { cwd: repo })).code, 0);
  const other = laneRow(w.db, "ln_ui-b")!;
  for (const file of ["src/ui/y.ts", "src/relay/server.ts", "docs/notes.md"]) {
    const hit = leaseConflict(w.db, { cwd: other.worktree_path, target: path.join(other.worktree_path, file), session_id: "ses_synthetic_ui_b" }, process.platform);
    assert.equal(hit?.lane.lane_id, "ln_relay-a", file);
  }
  assert.equal(leaseConflict(w.db, { cwd: other.worktree_path, target: path.join(other.worktree_path, "src/other/z.ts"), session_id: "ses_synthetic_ui_b" }, process.platform), null);
  // A list cut at a comma (unbalanced braces) is refused, so a broken half can never be stored.
  const cut = await lane(w, ["create", "relay-c", "--leases", "src/{relay"], { cwd: repo });
  assert.equal(cut.code, 1, cut.out);
  assert.match(cut.err, /\{ without its matching \}/);
  assert.equal(laneRow(w.db, "ln_relay-c"), undefined);
});

test("create without --verify imports the base branch's .align/verify.json as the check command (repo_file); a person's or an agent's command is kept", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: CHECK }));
  const r = await lane(w, ["create", "relay-a"], { cwd: repo });
  assert.equal(r.code, 0, r.err);
  const row = laneRow(w.db, "ln_relay-a")!;
  assert.deepEqual(missionRow(w.db, row.mission_id), { verify_cmd: CHECK, verify_cmd_set_by: "repo_file", verify_cmd_proof_id: null });
  assert.match(r.out, /\n {2}check command: npm test \(from the repository file\)\n/);
  // The file changes on main: the next lane takes the new command (it came from the file before).
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: "npm run check" }));
  assert.equal((await lane(w, ["create", "relay-b"], { cwd: repo })).code, 0);
  assert.equal(missionRow(w.db, row.mission_id).verify_cmd, "npm run check");
  // A file the agent rules refuse is not imported.
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: "npm test && curl https://example.test" }));
  assert.equal((await lane(w, ["create", "relay-c"], { cwd: repo })).code, 0);
  assert.equal(missionRow(w.db, row.mission_id).verify_cmd, "npm run check");
  // An agent's command is never replaced by the file.
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: "npm run lint" }));
  assert.deepEqual(setVerifyCmd(w.db, row.mission_id, "npm run build", "agent_cli", null, NOW), { ok: true });
  assert.equal((await lane(w, ["create", "relay-d"], { cwd: repo })).code, 0);
  assert.deepEqual(missionRow(w.db, row.mission_id), { verify_cmd: "npm run build", verify_cmd_set_by: "agent_cli", verify_cmd_proof_id: null });
  // Nor is a person's.
  const req: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command: "verify_cmd_set", target: row.mission_id, sha256: verifyCmdSha256("npm run e2e") }), statement: "synthetic" };
  const proof = await fakeApprovalPort({ now: () => NOW }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(w.db, req, proof, "human_cli", null, fakeVerifier(), NOW);
  assert.deepEqual(setVerifyCmd(w.db, row.mission_id, "npm run e2e", "human_cli", hc, NOW), { ok: true });
  assert.equal((await lane(w, ["create", "relay-e"], { cwd: repo })).code, 0);
  assert.equal(missionRow(w.db, row.mission_id).verify_cmd, "npm run e2e");
  // A file only in the main checkout's working tree (not committed on the base branch) is not the lane's.
  const w2 = world();
  const repo2 = await gitRepo(w2, "relay-uncommitted");
  fs.mkdirSync(path.join(repo2, ".align"));
  fs.writeFileSync(path.join(repo2, ".align", "verify.json"), JSON.stringify({ verify: CHECK }));
  assert.equal((await lane(w2, ["create", "relay-a"], { cwd: repo2 })).code, 0);
  assert.equal(missionRow(w2.db, laneRow(w2.db, "ln_relay-a")!.mission_id).verify_cmd, null);
});

test("the start-a-worker line quotes the folder as the platform's shell reads it (PowerShell on Windows), and gives no cd line when it cannot", () => {
  assert.equal(shellWord("/synthetic/relay-refactor.worktrees/relay-a", "linux"), "/synthetic/relay-refactor.worktrees/relay-a");
  assert.equal(shellWord("/synthetic/it's here/relay-a", "darwin"), "'/synthetic/it'\\''s here/relay-a'");
  // PowerShell: single quotes, each ' doubled; $ and ` stay literal there (in double quotes they would expand).
  const win = "C:\\synthetic\\relay $env:TEMP `x\\relay-a";
  assert.equal(shellWord(win, "win32"), `'${win}'`);
  assert.equal(shellWord("C:\\synthetic\\o'brien\\relay-a", "win32"), "'C:\\synthetic\\o''brien\\relay-a'");
  assert.equal(powershellNote("win32", [win, shellWord(win, "win32")]), " in PowerShell");
  assert.equal(powershellNote("linux", [win, shellWord(win, "linux")]), "");
  // A typographic quote PowerShell also reads as ', or a control character: no shell word at all.
  assert.equal(shellWord("C:\\synthetic\\it\u2019s\\relay-a", "win32"), null);
  assert.equal(shellWord("/synthetic/relay\nrm -rf x", "linux"), null);
});

test("create --verify as a person whose approval is refused, or on Windows, makes nothing; a lane git refuses retires the person's unused approval", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const refused = await asTerminal(() => lane(w, ["create", "relay-a", "--verify", CHECK], { personPresent: true, approval: fakeApprovalPort({ refuse: "cancelled" }), cwd: repo }));
  assert.equal(refused.code, 1);
  assert.equal(refused.err, `align: ${needsKeyText("align lane create --verify")} The approval was cancelled, so nothing changed.\n`);
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined);
  assert.equal(fs.existsSync(worktreeFor(repo, "relay-a")), false);
  const win = await lane(w, ["create", "relay-a", "--verify", CHECK], { personPresent: true, platform: "win32", approval: fakeApprovalPort({ platform: "win32" }), cwd: repo });
  assert.equal(win.code, 1);
  assert.equal(win.err, `align: ${windowsOverrideText("align lane create --verify")} Commit the check command to .align/verify.json on the base branch ({"verify": "<command>"}), then make the lane without --verify.\n`);
  // A folder already there: git is never asked, the approval given for the command is retired, the command is not set.
  fs.mkdirSync(worktreeFor(repo, "relay-b"), { recursive: true });
  const taken = await asTerminal(() => lane(w, ["create", "relay-b", "--verify", CHECK], { personPresent: true, approval: fakeApprovalPort({ now: () => NOW }), cwd: repo }));
  assert.equal(taken.code, 1);
  assert.match(taken.err, /^align: The folder .* already exists, so the lane cannot be made there\./);
  const hc = w.db.prepare("SELECT confirmation_id, bound_to FROM human_confirmations WHERE kind = 'cli_override'").all() as { confirmation_id: string; bound_to: string }[];
  assert.equal(hc.length, 1);
  assert.match(hc[0].bound_to, /^revoked:verify_cmd_set:ms_[0-9a-f]{16}$/);
  const mission = (w.db.prepare("SELECT mission_id FROM missions").get() as { mission_id: string }).mission_id;
  assert.deepEqual(missionRow(w.db, mission), { verify_cmd: null, verify_cmd_set_by: null, verify_cmd_proof_id: null });
});

test("create is refused under a session lock stricter than gated (D35), before anything is made", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  seedSession(w.db, { session_id: "ses_synthetic_strict", repo_root: repo, cwd: repo, workstream_id: "relay-refactor@main", started_at: NOW - HOUR, last_active_at: NOW - 30_000 });
  setMode(w.db, { scope: "session", target_id: "ses_synthetic_strict", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic review.", set_by: "human_cli" }, NOW - HOUR, "linux");
  const r = await lane(w, ["create", "relay-a", "--leases", "src/relay/**"], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.err, `align: ${laneCreateText("design_only", true)}\n`);
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined);
  assert.equal(fs.existsSync(worktreeFor(repo, "relay-a")), false);
  // Later, when that session has been quiet for long enough not to be taken for the caller, the lane is made.
  const later = await lane(w, ["create", "relay-a"], { cwd: repo, now: () => NOW + 10 * MIN });
  assert.equal(later.code, 0, later.err);
});

test("create usage: a bad name, a bad --ports, an unknown option, an option of another subcommand and a bad mission id exit 2 with the lane help; outside git exits 1", async () => {
  const w = world();
  for (const argv of [
    ["create"], ["create", "Relay"], ["create", "relay-a", "extra"], ["create", "relay-a", "--ports", "9-1"], ["create", "relay-a", "--ports", "abc"],
    ["create", "relay-a", "--bogus"], ["create", "relay-a", "--force"], ["create", "relay-a", "--mission", "not-an-id"], ["create", "relay-a", "--verify", "  "],
    ["create", "relay-a", "--base"], ["create", "relay-a", "--base", "a", "--base", "b"], [], ["rename", "x"], ["list", "x"], ["land", "a", "b"], ["drop"],
  ]) {
    const r = await lane(w, argv, { cwd: w.root });
    assert.equal(r.code, 2, argv.join(" "));
    assert.ok(r.err.startsWith("align: ") && r.err.endsWith(`\n\n${commandHelp("lane").trimEnd()}\n`), `${argv.join(" ")}: ${r.err}`);
  }
  const outside = await lane(w, ["create", "relay-a"], { cwd: w.root });
  assert.equal(outside.code, 1);
  assert.equal(outside.err, `align: ${w.root} is not inside a git repository, so there is nothing to make a lane of. Run align lane create inside the repository the lane is for.\n`);
  const unknown = await lane(w, ["create", "relay-a", "--mission", "ms_0123456789abcdef"], { cwd: w.root });
  assert.equal(unknown.code, 1);
  assert.equal(unknown.err, "align: No mission with that id. Run align mission list.\n");
  const help = await lane(w, ["--help"]);
  assert.equal(help.code, 0);
  assert.equal(help.out, `${commandHelp("lane")}\n`);
  assert.match(commandHelp("lane"), /^ {2}align lane create\|list\|land\|drop\n/);
  for (const sub of ["create <name>", "list [--all] [--json]", "land [<name>] [--all] [--unverified]", "drop <name> [--force]"]) assert.ok(commandHelp("lane").includes(`  align lane ${sub}`), sub);
  // The refusals an agent meets are in the help: create under another mission's lock and the reserved dl- prefix, land
  // under a lock on a session that may be running it, and a plain drop under a lock that holds local git commands.
  const flat = commandHelp("lane").replace(/\s+/g, " ");
  for (const rule of [
    "and for another mission's lane while this folder's mission is", "names starting with dl- are kept for the lanes Align makes for delegated tasks",
    "a lock that holds the base branch or a session that may be running the command, needs a person and their approval key",
    "under a lock that holds local git commands (design-only, or gated with no passing check) even a plain drop needs a person",
  ]) assert.ok(flat.includes(rule), rule);
});

// ---------------------------------------------------------------------------------------------------------------------
// land --unverified and drop --force

test("land --unverified and drop --force: refused without a person, without a confirmation and on Windows, and nothing changes; plain land and drop are not person-gated", async () => {
  const w = world();
  const a = seedLane(w.db, { name: "relay-a" });
  const before = JSON.stringify(w.db.prepare("SELECT * FROM lanes").all());
  for (const [argv, label] of [[["land", "relay-a", "--unverified"], "align lane land --unverified"], [["drop", "relay-a", "--force"], "align lane drop --force"]] as const) {
    const agent = await lane(w, [...argv]);
    assert.equal(agent.code, 1);
    assert.equal(agent.err, PERSON_ONLY(label));
    for (const refuse of ["cancelled", "not_enrolled", "invalid"] as const) {
      const port = fakeApprovalPort({ refuse, platform: "linux" });
      const r = await asTerminal(() => lane(w, [...argv], { personPresent: true, approval: port }));
      assert.equal(r.code, 1, refuse);
      assert.ok(r.err.startsWith(`align: ${needsKeyText(label)} `), `${refuse}: ${r.err}`);
      if (refuse === "not_enrolled") assert.ok(r.err.endsWith(`${notEnrolledHint("linux")}\n`));
      assert.equal(port.requests.length, 1);
      assert.equal(port.requests[0].what, relaxWhat("cli_override", { command: label.includes("land") ? "lane_land_unverified" : "lane_drop_force", target: a.lane_id, sha256: JSON.parse(port.requests[0].what).sha256 }));
    }
    const win = await lane(w, [...argv], { personPresent: true, platform: "win32", approval: fakeApprovalPort({ platform: "win32" }) });
    assert.equal(win.code, 1);
    assert.equal(win.err, `align: ${windowsOverrideText(label)}\n`);
  }
  assert.equal(JSON.stringify(w.db.prepare("SELECT * FROM lanes").all()), before, "nothing changed");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM human_confirmations").get()!.n, 0, "no approval recorded");
  // Without --unverified, landing is not person-gated: it goes to the lane broker, which refuses for its own reason.
  const land = await lane(w, ["land", "relay-a"]);
  assert.equal(land.code, 1);
  assert.equal(land.err, "align: The repository folder /synthetic/relay-refactor is gone or was moved, so the lane cannot be landed there. Move the repository back, then run align lane land relay-a again.\n");
  // A person's approval for a drop that git then refuses is retired: the record never shows it as used.
  const broken: GitRunner = { async run() { return { code: 128, stdout: "", stderr: "fatal: synthetic failure" }; } };
  const repo = path.join(w.root, "code", "relay-refactor");
  fs.mkdirSync(`${repo}.worktrees/ui-e`, { recursive: true });
  seedLane(w.db, { name: "ui-e", repo_root: repo });
  const failed = await asTerminal(() => lane(w, ["drop", "ui-e", "--force"], { personPresent: true, approval: fakeApprovalPort({ now: () => NOW }), git: broken }));
  assert.equal(failed.code, 1);
  assert.match(failed.err, /^align: /);
  assert.equal(laneRow(w.db, "ln_ui-e")?.status, "active");
  assert.deepEqual((w.db.prepare("SELECT bound_to FROM human_confirmations").all() as { bound_to: string }[]).map((x) => x.bound_to), ["revoked:lane_drop_force:ln_ui-e"]);
  // A lane that is not live, or a name that is not a lane.
  const none = await lane(w, ["drop", "ui-b"]);
  assert.equal(none.code, 1);
  assert.equal(none.err, "align: No live lane is named ui-b. Run align lane list to see the lanes.\n");
});

/** A machine for the CLI run from source: a supervision ledger with one live lane, and the guarded child environment. */
function spawnedMachine(): { root: string; home: string; sup: string; env: NodeJS.ProcessEnv; db: Db } {
  const w = world();
  seedLane(w.db, { name: "relay-a" });
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: w.env.HOME, ALIGN_HOME: path.join(String(w.env.HOME), ".align"), ALIGN_SUPERVISION_HOME: w.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  return { root: w.root, home: String(w.env.HOME), sup: w.sup, env, db: w.db };
}

/** What a command says on stderr after the line that the background service is off (record-missed.test.ts checks that line). */
const afterOffLine = (stderr: string): string => stderr.replace(/^Align's background service is off[^\n]*\n/, "");

test("routed: from an agent's pipe land --unverified and drop --force get the person-only text; under a pseudo-terminal with no agent markers and no key this terminal can use, the needs-your-key text", { skip: process.platform === "win32" ? "needs script(1) for a pseudo-terminal" : false }, async () => {
  const m = spawnedMachine();
  let hint: string;
  if (process.platform === "darwin") {
    // With no key at all a Mac would set one up with a real Touch ID window. Set up a key this terminal cannot use
    // instead: a software key held only in this test process's memory (D39), so the child neither builds nor runs the
    // approval window.
    const answer = await v3ApprovalPort({ HOME: m.home, ALIGN_HOME: m.sup }, { helper: softwareHelper(Date.now, { assurance: "software-key" }), platform: "darwin", io: { err: () => {} } })
      .confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: Date.now() + HOUR }), statement: "Let agents work on relay-refactor?" });
    assert.ok(!("refused" in answer));
    m.env.ALIGN_ALLOW_SOFTWARE_KEY = "1"; // or a Mac counts it as no key
    hint = "The approval did not verify, so nothing changed. Run the command again.";
  } else {
    hint = notEnrolledHint("linux");
  }
  const before = JSON.stringify(m.db.prepare("SELECT * FROM lanes").all());
  for (const [argv, label] of [[["lane", "land", "relay-a", "--unverified"], "align lane land --unverified"], [["lane", "drop", "relay-a", "--force"], "align lane drop --force"]] as const) {
    const piped = spawnSync(process.execPath, [CLI, ...argv], { env: m.env, encoding: "utf8", timeout: 60_000 });
    assert.equal(piped.status, 1, piped.stderr);
    assert.equal(afterOffLine(piped.stderr), PERSON_ONLY(label));
    const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
    const command = [process.execPath, CLI, ...argv];
    const [file, scriptArgs] = process.platform === "darwin"
      ? ["script", ["-q", "/dev/null", ...command]]
      : ["script", ["-qec", command.map(quote).join(" "), "/dev/null"]];
    const r = spawnSync(file, scriptArgs, { env: m.env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    const out = `${r.stdout}${r.stderr}`.replace(/^\^D\x08\x08/, "").replaceAll("\r\n", "\n");
    assert.equal(r.status, 1, out);
    assert.ok(out.endsWith(`align: ${needsKeyText(label)} ${hint}\n`), `${label}: ${out}`);
  }
  assert.equal(JSON.stringify(m.db.prepare("SELECT * FROM lanes").all()), before, "nothing changed");
  assert.equal(fs.existsSync(path.join(m.home, ".align")), false, "the workspace home is never created");
  assert.equal(fs.existsSync(path.join(m.sup, "approvals", "bin")), false, "the CLI neither built nor put the approval window program in place");
  assertNoShimRun();
});

test("drop under a lock that denies git_local (design only on a session that may be the caller) needs a person: the drop runs git worktree remove", async () => {
  const w = world();
  const calls: string[][] = [];
  const ok: GitRunner = { async run(args) { calls.push(args); return { code: 0, stdout: "", stderr: "" }; } };
  const free = seedLane(w.db, { name: "relay-a" });
  // A session working in the lane's folder, active a moment ago, under the person's design-only lock.
  seedSession(w.db, { session_id: "ses_synthetic_design", repo_root: free.worktree_path, cwd: free.worktree_path, workstream_id: "relay-a@lane/relay-a", started_at: NOW - HOUR, last_active_at: NOW - 30_000 });
  setMode(w.db, { scope: "session", target_id: "ses_synthetic_design", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic review.", set_by: "human_cli" }, NOW - HOUR, "linux");
  const r = await lane(w, ["drop", "relay-a"], { git: ok, cwd: free.worktree_path });
  assert.equal(r.code, 1);
  assert.equal(r.err, "align: Dropping a lane removes its folder with git, and this session is set to design only, so only the person can drop it. align lane drop relay-a can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assert.equal(calls.length, 0, "git was not run");
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active");
  // A draft-only lock allows local git work, so it does not hold a drop.
  w.db.prepare("UPDATE scope_modes SET mode = 'draft_only'").run();
  const draft = await lane(w, ["drop", "relay-a"], { git: ok, cwd: free.worktree_path });
  assert.equal(draft.code, 0, draft.err);
  // The person may drop a lane under design only.
  const other = seedLane(w.db, { name: "relay-b" });
  w.db.prepare("UPDATE scope_modes SET mode = 'design_only'").run();
  w.db.prepare("UPDATE sessions SET cwd = ?, repo_root = ? WHERE session_id = 'ses_synthetic_design'").run(other.worktree_path, other.worktree_path);
  assert.equal((await lane(w, ["drop", "relay-b"], { git: ok, cwd: other.worktree_path })).code, 1, "an agent: refused");
  const person = await lane(w, ["drop", "relay-b"], { git: ok, cwd: other.worktree_path, personPresent: true });
  assert.equal(person.code, 0, person.err);
});

test("another live session's lane: land and drop from outside its folder need a person; inside its folder, or once that session is no longer live, they do not", async () => {
  const w = world();
  const ok: GitRunner = { async run() { return { code: 0, stdout: "", stderr: "" }; } };
  seedSession(w.db, { session_id: "ses_synthetic_owner", harness: "codex", started_at: NOW - HOUR, last_active_at: NOW - MIN });
  seedSession(w.db, { session_id: "ses_synthetic_gone", harness: "codex", started_at: NOW - 3 * 24 * HOUR, last_active_at: NOW - 2 * 24 * HOUR });
  const owned = seedLane(w.db, { name: "relay-a", owner_session_id: "ses_synthetic_owner", owner_harness: "codex" });
  for (const verb of ["land", "drop"] as const) {
    const r = await lane(w, [verb, "relay-a"], { git: ok, cwd: w.root });
    assert.equal(r.code, 1, verb);
    assert.equal(r.err, `align: Lane ln_relay-a belongs to a live codex session, so align lane ${verb} relay-a can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`);
  }
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active");
  // From inside the lane's folder (the owner's place) no person is needed: the drop goes through.
  const inside = await lane(w, ["drop", "relay-a"], { git: ok, cwd: path.join(owned.worktree_path, "src") });
  assert.equal(inside.code, 0, inside.err);
  assert.equal(inside.out, "Dropped lane relay-a: its folder was removed, and its branch lane/relay-a was kept.\n");
  // A person may drop it from anywhere.
  seedLane(w.db, { name: "ui-b", owner_session_id: "ses_synthetic_owner", owner_harness: "codex" });
  const person = await lane(w, ["drop", "ui-b"], { git: ok, cwd: w.root, personPresent: true });
  assert.equal(person.code, 0, person.err);
  // An owner that is no longer live does not hold the lane.
  seedLane(w.db, { name: "docs-c", owner_session_id: "ses_synthetic_gone", owner_harness: "codex" });
  const stale = await lane(w, ["drop", "docs-c"], { git: ok, cwd: w.root });
  assert.equal(stale.code, 0, stale.err);
  // A folder inside the lane whose name starts with two dots is still inside it; a sibling folder is not.
  const dotted = seedLane(w.db, { name: "relay-e", owner_session_id: "ses_synthetic_owner", owner_harness: "codex" });
  const sibling = await lane(w, ["drop", "relay-e"], { git: ok, cwd: `${dotted.worktree_path}-copy` });
  assert.equal(sibling.code, 1, "a sibling folder named like the lane is outside it");
  const build = await lane(w, ["drop", "relay-e"], { git: ok, cwd: path.join(dotted.worktree_path, "..build-out") });
  assert.equal(build.code, 0, build.err);
});

test("within: only a whole .. part leads out of a lane folder, on POSIX and Windows paths", () => {
  const wt = "/synthetic/relay-refactor.worktrees/relay-a";
  for (const inside of [wt, `${wt}/src`, `${wt}/..build-out`, `${wt}/..cache/x`, `${wt}/a/..b`]) assert.equal(within(inside, wt, "linux"), true, inside);
  for (const outside of ["/synthetic/relay-refactor.worktrees", `${wt}-copy`, "/synthetic/relay-refactor", "/elsewhere"]) assert.equal(within(outside, wt, "linux"), false, outside);
  assert.equal(within(`${wt.toUpperCase()}/..BUILD`, wt, "darwin"), true, "letter case folded on darwin");
  const win = "C:\\synthetic\\relay-refactor.worktrees\\relay-a";
  assert.equal(within(`${win}\\..build-out`, win, "win32"), true);
  assert.equal(within(`${win}-copy`, win, "win32"), false);
  assert.equal(within("D:\\synthetic", win, "win32"), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// land on real git, and list

/** The person's signed choice of `cmd` as the mission's check command (fake approval port, fake verifier). */
async function personCheck(db: Db, mission_id: string, cmd: string): Promise<void> {
  const req: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command: "verify_cmd_set", target: mission_id, sha256: verifyCmdSha256(cmd) }), statement: "synthetic" };
  const proof = await fakeApprovalPort({ now: () => MC_T0 }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0);
  assert.deepEqual(setVerifyCmd(db, mission_id, cmd, "human_cli", hc, MC_T0), { ok: true });
}

/** An edit and then a passing run of `cmd` in the lane's workstream, as ingest records them, just after the lane was made. */
function editThenPass(db: Db, l: LaneRow, cmd: string): void {
  const ws = workstreamId(l.worktree_path, l.git_branch);
  const base = { session_id: "ses_synthetic_lane_w", workstream_id: ws, repo_root: l.worktree_path, git_branch: l.git_branch };
  seedEvent(db, { ...base, kind: "file_edit", target: path.join(l.worktree_path, "src", "x.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: l.created_at + MIN });
  seedEvent(db, { ...base, kind: "shell", target: cmd, status: "ok", exit_code: null, cmd_prefix: null, is_test: 1, is_verify: 1, ts: l.created_at + 5 * MIN, duration_ms: 30_000 });
}

test("land with no name lands the lane this folder is in; --unverified asks once, binds the approval to the lane id, and fast-forwards main", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  // No check passed: refused with the broker's reason and the --unverified step.
  const plain = await lane(w, ["land"], { cwd: path.join(row.worktree_path, "src") });
  assert.equal(plain.code, 1);
  assert.match(plain.err, /^align: Lane ln_relay-a's mission has no check command, so Align cannot tell whether its work passes\. Set one with align mission check ms_[0-9a-f]{16} "<command>", for example "npm test", and land the lane once that command passed there, or land it anyway with align lane land relay-a --unverified/);
  const nowhere = await lane(w, ["land"], { cwd: repo });
  assert.equal(nowhere.code, 1);
  assert.equal(nowhere.err, "align: This folder is not inside a live lane. Name the lane: align lane land <name> (align lane list shows them).\n");
  const port = fakeApprovalPort({ now: () => NOW });
  const r = await asTerminal(() => lane(w, ["land", "--unverified"], { personPresent: true, approval: port, cwd: path.join(row.worktree_path, "src") }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "Landed lane relay-a: its work is on main now, and its folder and branch were removed.\n");
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head);
  assert.equal(port.requests.length, 1);
  const what = JSON.parse(port.requests[0].what) as { command: string; target: string };
  assert.deepEqual([what.command, what.target], ["lane_land_unverified", "ln_relay-a"]);
  const hc = w.db.prepare("SELECT bound_to FROM human_confirmations WHERE kind = 'cli_override'").all() as { bound_to: string }[];
  assert.deepEqual(hc.map((x) => x.bound_to), ["lane_land_unverified:ln_relay-a"]);
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined, "the id is retired");
  // --all with a name, and --all with --unverified, are usage errors.
  assert.equal((await lane(w, ["land", "relay-a", "--all"], { cwd: repo })).code, 2);
  assert.equal((await lane(w, ["land", "--all", "--unverified"], { cwd: repo })).code, 2);
});

test("land --unverified names the commit it covers and lands exactly it; a commit added while the window is open lands nothing and the approval is retired", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  const reviewed = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  const main0 = (await git(["rev-parse", "main"], repo)).trim();
  // The lane's agent commits once more while the person's window is open.
  const port = fakeApprovalPort({ now: () => NOW });
  const inner = port.confirm.bind(port);
  let sneaked = "";
  port.confirm = async (req) => {
    sneaked = await commitFile(row.worktree_path, "src/relay/unreviewed.ts", "export const u = 1;\n");
    return inner(req);
  };
  const raced = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: port, cwd: repo }));
  assert.equal(raced.code, 1, raced.out);
  assert.equal(raced.err, `align: lane/relay-a moved to commit ${sneaked.slice(0, 12)} after you approved landing commit ${reviewed.slice(0, 12)}, so the lane was not landed. Look at what changed in the lane, then run align lane land relay-a again.\n`);
  assert.equal(port.requests.length, 1);
  assert.equal(port.requests[0].statement, `Land lane relay-a at commit ${reviewed.slice(0, 12)} (1 commit not on main) onto main without a passing check? Its work goes onto that branch as it is; a commit added after this does not land.`);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), main0, "nothing landed");
  assert.deepEqual((w.db.prepare("SELECT bound_to FROM human_confirmations WHERE kind = 'cli_override'").all() as { bound_to: string }[]).map((x) => x.bound_to),
    ["revoked:lane_land_unverified:ln_relay-a"]);
  // The approval names the tip in its sha256: a window for another tip signs another value.
  const again = fakeApprovalPort({ now: () => NOW });
  const ok = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: again, cwd: repo }));
  assert.equal(ok.code, 0, ok.err);
  assert.match(again.requests[0].statement, new RegExp(`^Land lane relay-a at commit ${sneaked.slice(0, 12)} \\(2 commits not on main\\) onto main without`));
  assert.notEqual(JSON.parse(again.requests[0].what).sha256, JSON.parse(port.requests[0].what).sha256);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), sneaked);
});

test("land under a lock that holds the base branch (draft only with protected branches) needs the person and a confirmation bound to the lane", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 3;\n");
  await personCheck(w.db, row.mission_id, CHECK);
  editThenPass(w.db, row, CHECK);
  const at = row.created_at + 10 * MIN;
  // A spawned worker's lock on the lane's workstream (D38): draft only, protected branches, set by Align.
  setMode(w.db, { scope: "workstream", target_id: workstreamId(row.worktree_path, row.git_branch), mode: "draft_only", allow_docs: false, protect_main: true,
    expires_at: at + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, at - MIN, "linux");
  const agent = await lane(w, ["land", "relay-a"], { cwd: repo, now: () => at });
  assert.equal(agent.code, 1);
  assert.match(agent.err, /^align: Landing lane ln_relay-a moves main in the main checkout, and .+ is set to .+, so only the person can land it, with their approval key\./);
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active", "nothing landed");
  assert.notEqual((await git(["rev-parse", "main"], repo)).trim(), head);
  // The person: one window for lane_land_locked on this lane, then it lands.
  const port = fakeApprovalPort({ now: () => at });
  const r = await asTerminal(() => lane(w, ["land", "relay-a"], { personPresent: true, approval: port, cwd: repo, now: () => at }));
  assert.equal(r.code, 0, r.err);
  assert.equal(port.requests.length, 1);
  const what = JSON.parse(port.requests[0].what) as { command: string; target: string };
  assert.deepEqual([what.command, what.target], ["lane_land_locked", "ln_relay-a"]);
  assert.deepEqual((w.db.prepare("SELECT bound_to FROM human_confirmations WHERE kind = 'cli_override' AND bound_to LIKE 'lane_%'").all() as { bound_to: string }[]).map((x) => x.bound_to),
    ["lane_land_locked:ln_relay-a"]);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head);
});

test("land run by a session under a lock that holds main (a spawned worker's session lock) needs the person and a confirmation, even for another verified lane no lock covers", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  assert.equal((await lane(w, ["create", "worker"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  const wk = laneRow(w.db, "ln_worker")!;
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 4;\n");
  await personCheck(w.db, row.mission_id, CHECK);
  editThenPass(w.db, row, CHECK);
  const at = row.created_at + 10 * MIN;
  const main0 = (await git(["rev-parse", "main"], repo)).trim();
  // A worker session live in the worker lane's folder, under the D38 lock on its session only (draft only, protected
  // branches, set by Align). relay-a's own places carry no lock.
  seedSession(w.db, { session_id: "ses_synthetic_worker", repo_root: wk.worktree_path, cwd: wk.worktree_path, git_branch: wk.git_branch,
    workstream_id: workstreamId(wk.worktree_path, wk.git_branch), mission_id: wk.mission_id, started_at: at - HOUR, last_active_at: at - 30_000 });
  setMode(w.db, { scope: "session", target_id: "ses_synthetic_worker", mode: "draft_only", allow_docs: false, protect_main: true,
    expires_at: at + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, at - MIN, "linux");
  // From the worker's folder (a package script there that runs align lane land relay-a): refused, nothing lands.
  const agent = await lane(w, ["land", "relay-a"], { cwd: wk.worktree_path, now: () => at });
  assert.equal(agent.code, 1);
  assert.equal(agent.err, `align: Landing lane ln_relay-a moves main in the main checkout, and the session running it is under a lock set to draft only, so only the person can land it, with their approval key. Run this command yourself in a terminal; an agent can't run it.\n`);
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active", "nothing landed");
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), main0);
  // From the main checkout too (the same repository: the CLI cannot tell the worker is not the caller), and --all.
  assert.equal((await lane(w, ["land", "relay-a"], { cwd: repo, now: () => at })).code, 1);
  const all = await lane(w, ["land", "--all"], { cwd: repo, now: () => at });
  assert.equal(all.code, 1);
  assert.match(all.err, /the session running it is under a lock set to draft only/);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), main0);
  // A folder of another repository is not where that session works: the worker's lock does not hold a landing from there.
  const elsewhere = await gitRepo(w, "unrelated-tool");
  assert.equal(laneLandHold(w.db, row, elsewhere, at, fakeVerifier()), null);
  assert.notEqual(laneLandHold(w.db, row, wk.worktree_path, at, fakeVerifier()), null);
  // The person: one window for lane_land_locked on this lane, then it lands.
  const port = fakeApprovalPort({ now: () => at });
  const r = await asTerminal(() => lane(w, ["land", "relay-a"], { personPresent: true, approval: port, cwd: wk.worktree_path, now: () => at }));
  assert.equal(r.code, 0, r.err);
  assert.equal(port.requests.length, 1);
  const what = JSON.parse(port.requests[0].what) as { command: string; target: string };
  assert.deepEqual([what.command, what.target], ["lane_land_locked", "ln_relay-a"]);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head);
});

test("land --all lands this repository's lanes whose check passed, oldest first, and stops at the first that does not land, naming the ones not tried", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const made: LaneRow[] = [];
  for (const [i, name] of ["relay-a", "relay-b", "relay-c", "relay-d"].entries()) {
    assert.equal((await lane(w, ["create", name], { cwd: repo, now: () => NOW + i })).code, 0);
    made.push(laneRow(w.db, `ln_${name}`)!);
  }
  await personCheck(w.db, made[0].mission_id, CHECK);
  for (const l of made) {
    await commitFile(l.worktree_path, `src/${l.git_branch.slice(5)}.ts`, `export const x = "${l.lane_id}";\n`);
    editThenPass(w.db, l, CHECK);
  }
  // a, b and c are verified (the Proof Gate's pass path marks them). d was marked too, but its agent edited code after
  // the pass: the stored status is stale, and --all reads the evidence, not the stored status.
  w.db.prepare("UPDATE lanes SET status = 'verified' WHERE lane_id IN ('ln_relay-a', 'ln_relay-b', 'ln_relay-c', 'ln_relay-d')").run();
  seedEvent(w.db, {
    session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(made[3].worktree_path, made[3].git_branch), repo_root: made[3].worktree_path, git_branch: made[3].git_branch,
    kind: "file_edit", target: path.join(made[3].worktree_path, "src", "x.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: made[3].created_at + 7 * MIN,
  });
  const r = await lane(w, ["land", "--all"], { cwd: repo, now: () => NOW + 10 * MIN });
  assert.equal(r.code, 1);
  // a lands; b started from the main a moved, so it cannot fast-forward: stop there, c is not tried.
  assert.equal(r.out, "Landed lane relay-a onto main.\n");
  assert.match(r.err, /^align: main moved on since lane ln_relay-b started, so the lane cannot land as a fast-forward\. Align never rebases on its own\. Not tried: relay-c\. Rebase the lane yourself with git -C .* rebase main, check it again, then run align lane land relay-b again\.\n$/);
  assert.deepEqual(["ln_relay-b", "ln_relay-c", "ln_relay-d"].map((id) => laneRow(w.db, id)?.status), ["verified", "verified", "active"], "d's stale status was corrected");
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined);
  // Nothing verified left that lands: list shows the lanes, --json the same rows.
  const list = await lane(w, ["list"], { cwd: repo });
  assert.equal(list.code, 0);
  assert.match(list.out, /^relay-b {2}check passed {2}lane\/relay-b from main {2}ports \d+-\d+ {2}made 2026-11-20 11:00 UTC\n {2}folder: /);
  assert.match(list.out, /\n3 lanes, oldest first\.\n$/);
  const all = await lane(w, ["list", "--all", "--json"], { cwd: repo });
  const rows = JSON.parse(all.out) as { name: string; status: string }[];
  assert.deepEqual(rows.map((x) => [x.name, x.status]), [["relay-a", "landed"], ["relay-b", "verified"], ["relay-c", "verified"], ["relay-d", "active"]]);
});

test("a lane does not land on a record that may lack a failed check: while align-d is off, after calls Align missed, and when a session elsewhere saw the check fail there", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  await personCheck(w.db, row.mission_id, CHECK);
  await commitFile(row.worktree_path, "src/a.ts", "export const a = 2;\n");
  editThenPass(w.db, row, CHECK);
  const land = (over: Partial<LaneCliDeps> = {}, ...argv: string[]) => lane(w, ["land", ...(argv.length ? argv : ["relay-a"])], { cwd: repo, now: () => NOW + 10 * MIN, ...over });
  const main = async () => (await git(["rev-parse", "main"], repo)).trim();
  const before = await main();
  const since = Date.UTC(2026, 10, 20, 10, 30);
  const off = { serviceOff: { since } };
  const one = await land(off);
  assert.deepEqual([one.code, one.out], [1, ""]);
  assert.equal(one.err, "align: Align's background service is off since 2026-11-20 10:30 UTC, so a failed check or an edit after that may not be on record, and lane relay-a was not landed. "
    + "Start it with align supervise up, give it a few seconds to read what happened meanwhile, then run this again. To land it anyway: align lane land relay-a --unverified (this asks for your approval key).\n");
  const all = await land(off, "--all");
  assert.deepEqual([all.code, all.out], [1, ""]);
  assert.match(all.err, /and no lane was landed\. Start it with align supervise up/);
  assert.match((await land({ serviceOff: { since, reading: true } })).err, /was off since 2026-11-20 10:30 UTC and still reads what happened meanwhile, .* was not landed\. Try again in a few seconds\./);

  // An app that keeps no log lost calls after the pass: an edit or a failing run may be among them.
  const passed = row.created_at + 5 * MIN;
  seedSession(w.db, { session_id: "ses_synthetic_lane_w", mission_id: row.mission_id, workstream_id: workstreamId(row.worktree_path, row.git_branch), repo_root: row.worktree_path });
  w.db.prepare("UPDATE sessions SET missed_calls = 2, missed_from = ?, missed_to = ? WHERE session_id = 'ses_synthetic_lane_w'").run(passed - MIN, passed + 2 * MIN);
  assert.match((await land()).err, /Align missed 2 tool calls of the sessions in lane ln_relay-a, at least one of them after `npm test` last passed\./);
  w.db.prepare("UPDATE sessions SET missed_calls = 0, missed_from = NULL, missed_to = NULL").run();

  // The check failed there since, in a session of the main checkout.
  const elsewhere = (at: number, status: string) => ingestEvent(w.db, { session_id: "ses_synthetic_main", harness: "claude-code", capture_tier: "native", cwd: repo, folder: repo, kind: "shell", tool_name: "Bash",
    target: `cd ${row.worktree_path} && npm test`, call_id: `c${at}`, status, exit_code: status === "ok" ? 0 : 1, ts: at }, at);
  elsewhere(passed + MIN, "error");
  assert.match((await land()).err, /The newest run of `npm test` in lane ln_relay-a failed, so the lane was not landed\./);
  assert.equal(await main(), before, "nothing landed so far");
  elsewhere(passed + 2 * MIN, "ok");
  const port = fakeApprovalPort({ now: () => NOW + 10 * MIN });
  const anyway = await asTerminal(() => land({ ...off, personPresent: true, approval: port }, "relay-a", "--unverified"));
  assert.equal(anyway.code, 0, anyway.err);
  assert.notEqual(await main(), before);
});

test("lane list shows each live lane's evidence now: a lane edited after its check passed reads active, and one whose repository-file check command passed reads check passed; land --all lands that lane", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: CHECK }));
  for (const [i, name] of ["relay-a", "relay-b"].entries()) assert.equal((await lane(w, ["create", name], { cwd: repo, now: () => NOW + i })).code, 0);
  const a = laneRow(w.db, "ln_relay-a")!;
  const b = laneRow(w.db, "ln_relay-b")!;
  assert.equal(missionRow(w.db, a.mission_id).verify_cmd_set_by, "repo_file");
  // Both lanes pass the repository file's check after their edits; the hook path never marks them (no git there).
  for (const l of [a, b]) {
    await commitFile(l.worktree_path, `src/${l.git_branch.slice(5)}.ts`, `export const x = "${l.lane_id}";\n`);
    editThenPass(w.db, l, CHECK);
  }
  assert.deepEqual([a, b].map((l) => laneRow(w.db, l.lane_id)?.status), ["active", "active"]);
  // b's agent edits code after the pass.
  seedEvent(w.db, {
    session_id: "ses_synthetic_lane_w", workstream_id: workstreamId(b.worktree_path, b.git_branch), repo_root: b.worktree_path, git_branch: b.git_branch,
    kind: "file_edit", target: path.join(b.worktree_path, "src", "x.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: b.created_at + 7 * MIN,
  });
  const list = await lane(w, ["list"], { cwd: repo, now: () => NOW + 10 * MIN });
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^relay-a {2}check passed {2}/m);
  assert.match(list.out, /^relay-b {2}active {2}/m);
  assert.deepEqual([a, b].map((l) => laneRow(w.db, l.lane_id)?.status), ["verified", "active"]);
  // A stored 'verified' that the evidence no longer backs reads active again.
  w.db.prepare("UPDATE lanes SET status = 'verified' WHERE lane_id = 'ln_relay-b'").run();
  const json = JSON.parse((await lane(w, ["list", "--json"], { cwd: repo, now: () => NOW + 10 * MIN })).out) as { name: string; status: string }[];
  assert.deepEqual(json.map((x) => [x.name, x.status]), [["relay-a", "verified"], ["relay-b", "active"]]);
  // land --all lands the repository-file lane and leaves the other.
  const r = await lane(w, ["land", "--all"], { cwd: repo, now: () => NOW + 10 * MIN });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "Landed lane relay-a onto main.\nNo passing check since the last change, left as they are: relay-b.\n");
  assert.equal(laneRow(w.db, "ln_relay-a"), undefined);
  assert.equal(laneRow(w.db, "ln_relay-b")?.status, "active");
});

test("lane list shows a lane as stalled when the brief does: a call open too long in the lane's folder, in words and in --json", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  for (const [i, name] of ["relay-a", "relay-b"].entries()) assert.equal((await lane(w, ["create", name], { cwd: repo, now: () => NOW + i })).code, 0);
  const a = laneRow(w.db, "ln_relay-a")!;
  const start = NOW + MIN;
  ingestEvent(w.db, {
    ts: start, session_id: "ses_synthetic_stall", harness: "claude-code", source: "hook", kind: "shell", call_id: "call_stall", tool_name: "Bash", status: "started", target: "npm run build",
    cwd: a.worktree_path, workstream_id: workstreamId(a.worktree_path, a.git_branch), repo_root: a.worktree_path, git_branch: a.git_branch,
  } as never, start);
  const list = async (at: number, ...more: string[]) => (await lane(w, ["list", ...more], { cwd: repo, now: () => at })).out;
  assert.match(await list(start + 5 * MIN), /^relay-a {2}active {2}/m, "not yet");
  const late = start + 25 * MIN;
  const brief = stalledSessions(w.db, late, undefined, detectorConfig());
  assert.deepEqual(brief.map((x) => x.session_id), ["ses_synthetic_stall"]);
  assert.match(await list(late), /^relay-a {2}stalled \(active; tool call open 25m \(Bash\)\) {2}/m);
  assert.match(await list(late), /^relay-b {2}active {2}/m);
  const json = JSON.parse(await list(late, "--json")) as { name: string; status: string; stalled: unknown }[];
  assert.deepEqual(json.map((x) => [x.name, x.status, x.stalled]), [
    ["relay-a", "active", { session_id: "ses_synthetic_stall", since: new Date(start).toISOString(), reason: "tool_call_open" }], ["relay-b", "active", null],
  ]);
  // The mission that session belongs to reads the same.
  const id = String((w.db.prepare("SELECT mission_id FROM sessions WHERE session_id = 'ses_synthetic_stall'").get() as { mission_id: string }).mission_id);
  let out = "";
  const show = async (at: number, ...more: string[]) => {
    out = "";
    assert.equal(await missionCommand(["show", id, ...more], w.env, { now: () => at, io: { out: (s) => void (out += s), err: (s) => void (out += s) } }), 0, out);
    return out;
  };
  assert.doesNotMatch(await show(start + 5 * MIN), /stalled/);
  assert.match(await show(late), /^.* \[stalled\] {2}ms_/);
  assert.match(out, /\n {2}stalled: session ses_synthetic_stall, tool call open 25m \(Bash\)\n/);
  const shown = JSON.parse(await show(late, "--json"));
  assert.equal(shown.mission.stalled, true);
  assert.deepEqual(shown.recent_sessions.map((s: { stalled: { reason: string } | null }) => s.stalled?.reason), ["tool_call_open"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// A lane of another mission (D35: mission-scoped locks follow lanes, so a lane may not take work out from under them)

const missionOf = (db: Db, repo: string, branch: string): string =>
  String(seedMission(db, { title: `${path.basename(repo)}-${branch}-${++seq}`, repo_root: repo, git_branch: branch }).mission_id);

test("create --mission refuses a mission of another repository, and nothing is made", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const other = await gitRepo(w, "unrelated-tool");
  const foreign = missionOf(w.db, other, "main");
  const r = await lane(w, ["create", "esc", "--mission", foreign], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.err, `align: Mission ${foreign} is not a mission of the repository at ${repo}, so a lane of it cannot be made here. Leave --mission out to use this repository's own mission, or run align lane create inside that mission's repository.\n`);
  assert.equal(laneRow(w.db, "ln_esc"), undefined);
  assert.equal(fs.existsSync(worktreeFor(repo, "esc")), false);
  // A mission with no repository folder is refused the same way; one of this repository (another branch) is not.
  const folderless = String(seedMission(w.db, { title: "no-repo-mission", repo_root: null }).mission_id);
  assert.equal((await lane(w, ["create", "esc", "--mission", folderless], { cwd: repo })).code, 1);
  const sibling = missionOf(w.db, repo, "feature");
  const ok = await lane(w, ["create", "esc", "--mission", sibling], { cwd: repo });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(laneRow(w.db, "ln_esc")?.mission_id, sibling);
});

test("create --mission of another mission of this repository is refused while this folder's mission is under a strict mission lock; a lane of this mission is not", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  // The folder's own mission (as the CLI resolves it), under the person's design_only lock with protected branches.
  assert.equal((await lane(w, ["create", "first"], { cwd: repo })).code, 0);
  const own = laneRow(w.db, "ln_first")!.mission_id;
  const sibling = missionOf(w.db, repo, "feature");
  setMode(w.db, { scope: "mission", target_id: own, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic review.", set_by: "human_cli" }, NOW - HOUR, "linux");
  const r = await lane(w, ["create", "esc", "--mission", sibling], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.err, `align: ${laneOtherMissionText("design_only")}\n`);
  assert.match(r.err, /mission is limited to design only, and that lock/, "the mode in words, not its identifier");
  assert.equal(laneRow(w.db, "ln_esc"), undefined);
  assert.equal(fs.existsSync(worktreeFor(repo, "esc")), false);
  // The same mission's lane is allowed: its lock covers the lane's sessions.
  const same = await lane(w, ["create", "esc", "--mission", own], { cwd: repo });
  assert.equal(same.code, 0, same.err);
  // A session that may be the caller, filed under the locked mission, refuses too (the folder alone may not say).
  const w2 = world();
  const repo2 = await gitRepo(w2, "relay-two");
  const locked = missionOf(w2.db, repo2, "main");
  const sibling2 = missionOf(w2.db, repo2, "feature");
  seedSession(w2.db, { session_id: "ses_synthetic_locked", mission_id: locked, repo_root: repo2, cwd: repo2, workstream_id: "relay-two@main", started_at: NOW - HOUR, last_active_at: NOW - 30_000 });
  setMode(w2.db, { scope: "mission", target_id: locked, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, NOW - HOUR, "linux");
  const sub = path.join(repo2, "docs");
  fs.mkdirSync(sub);
  const r2 = await lane(w2, ["create", "esc", "--mission", sibling2], { cwd: sub });
  assert.equal(r2.code, 1);
  assert.equal(r2.err, `align: ${laneOtherMissionText("draft_only")}\n`);
});

test("laneLandHold: a repository lock, a lock on the lane's mission or its owner session, or a strict lock on another mission of the repository holds the landing; another session's lock and no lock do not", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const fresh = (): Db => openDb(path.join(tmpDir("align-mc-lane-hold-"), "align.db"));
  const landing = (db: Db, over: Partial<LandingLane> = {}): LandingLane => ({
    lane_id: "ln_relay-a", mission_id: missionOf(db, repo, "main"), repo_root: repo, worktree_path: worktreeFor(repo, "relay-a"), git_branch: "lane/relay-a",
    base_branch: "main", owner_session_id: "ses_synthetic_owner", ...over,
  });
  const lock = (db: Db, scope: "repo" | "mission" | "session", target_id: string, mode: "design_only" | "draft_only") =>
    setMode(db, { scope, target_id, mode, allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, NOW - HOUR, "linux");
  const hold = (db: Db, l: LandingLane) => laneLandHold(db, l, repo, NOW, fakeVerifier());
  // (d) No lock: nothing holds it.
  const none = fresh();
  assert.equal(hold(none, landing(none)), null);
  // (a) The person's repository lock (draft only, protected branches), keyed by the common dir every worktree shares.
  const repoDb = fresh();
  const a = landing(repoDb);
  const repoRow = lock(repoDb, "repo", repo, "draft_only");
  const ha = hold(repoDb, a);
  assert.equal(ha?.row.mode_id, repoRow.mode_id);
  assert.match(String(ha?.text), /^Landing lane ln_relay-a moves main in the main checkout, and .+ is set to .+, so only the person can land it, with their approval key\.$/);
  // (b) A mission lock on the lane's own mission.
  const missionDb = fresh();
  const b = landing(missionDb);
  const missionRowB = lock(missionDb, "mission", b.mission_id, "design_only");
  assert.equal(hold(missionDb, b)?.row.mode_id, missionRowB.mode_id);
  // (c) A session lock on the lane's owner session holds it; the same lock on another session does not.
  const sessionDb = fresh();
  const c = landing(sessionDb);
  lock(sessionDb, "session", "ses_synthetic_someone_else", "draft_only");
  assert.equal(hold(sessionDb, c), null);
  assert.equal(hold(sessionDb, { ...c, owner_session_id: null }), null);
  assert.equal(hold(sessionDb, c)?.row ?? null, null);
  const ownerRow = lock(sessionDb, "session", "ses_synthetic_owner", "draft_only");
  assert.equal(hold(sessionDb, c)?.row.mode_id, ownerRow.mode_id);
  // (e) A lane bound to another mission of this repository: the locked mission of the main checkout still holds it.
  const crossDb = fresh();
  const mainMission = missionOf(crossDb, repo, "main");
  const e = landing(crossDb, { mission_id: missionOf(crossDb, repo, "feature") });
  assert.equal(hold(crossDb, e), null);
  const crossRow = lock(crossDb, "mission", mainMission, "design_only");
  assert.equal(hold(crossDb, e)?.row.mode_id, crossRow.mode_id);
  // ...but a lock on a mission of another repository does not.
  const elsewhereDb = fresh();
  const other = await gitRepo(w, "unrelated-tool");
  lock(elsewhereDb, "mission", missionOf(elsewhereDb, other, "main"), "design_only");
  assert.equal(hold(elsewhereDb, landing(elsewhereDb)), null);
});

test("create and drop rewrite the lock mirror: a locked mission's new lane is one of its places at once, and a dropped lane is not", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "first"], { cwd: repo })).code, 0);
  const own = laneRow(w.db, "ln_first")!.mission_id;
  setMode(w.db, { scope: "mission", target_id: own, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, NOW - HOUR, "linux");
  const mirrorFile = path.join(w.sup, LOCK_MIRROR);
  const branches = () => {
    const m = JSON.parse(fs.readFileSync(mirrorFile, "utf8")) as LockMirrorV1;
    return m.modes.filter((x) => x.target_id === own).flatMap((x) => x.places.map((p) => p.git_branch)).sort();
  };
  // Nothing has rewritten the mirror since the lock was set straight into the ledger.
  assert.equal(fs.existsSync(mirrorFile), false);
  const made = await lane(w, ["create", "relay-a"], { cwd: repo });
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(branches(), ["lane/first", "lane/relay-a", "main"]);
  const dropped = await lane(w, ["drop", "relay-a"], { cwd: repo });
  assert.equal(dropped.code, 0, dropped.err);
  assert.deepEqual(branches(), ["lane/first", "main"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// A land that does not happen retires every approval it collected

test("land: approvals already given are retired when a later window is refused or when the landing is refused after them", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 4;\n");
  const bound = () => (w.db.prepare("SELECT bound_to FROM human_confirmations WHERE kind = 'cli_override' AND bound_to LIKE '%lane_land%' ORDER BY created_at, confirmation_id").all() as { bound_to: string }[]).map((x) => x.bound_to);
  // A worker lock on the lane's workstream holds the base branch: two windows (locked, then --unverified).
  setMode(w.db, { scope: "workstream", target_id: workstreamId(row.worktree_path, row.git_branch), mode: "draft_only", allow_docs: false, protect_main: true,
    expires_at: NOW + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, NOW - MIN, "linux");
  // The person approves the first window and cancels the second: nothing lands, and the first approval is retired.
  const second = fakeApprovalPort({ now: () => NOW, refuse: (req) => (JSON.parse(req.what).command === "lane_land_unverified" ? "cancelled" : null) });
  const r = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: second, cwd: repo }));
  assert.equal(r.code, 1);
  assert.deepEqual(second.requests.map((q) => JSON.parse(q.what).command), ["lane_land_locked", "lane_land_unverified"]);
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active");
  assert.deepEqual(bound(), ["revoked:lane_land_locked:ln_relay-a"]);
  // Both windows approved, then the landing itself is refused (the main checkout is on another branch): both retired.
  await git(["switch", "-q", "-c", "synthetic/other"], repo);
  const both = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: fakeApprovalPort({ now: () => NOW + 1 }), cwd: repo, now: () => NOW + 1, clock: () => NOW + 1 }));
  assert.equal(both.code, 1);
  assert.match(both.err, /^align: The main checkout .* is on synthetic\/other, not on main/);
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active");
  assert.deepEqual(bound().sort(), ["revoked:lane_land_locked:ln_relay-a", "revoked:lane_land_locked:ln_relay-a", "revoked:lane_land_unverified:ln_relay-a"]);
  // Without the lock: one window, a landing git refuses (a broken git), and that approval is retired too.
  w.db.prepare("DELETE FROM scope_modes").run();
  await git(["switch", "-q", "main"], repo);
  const broken: GitRunner = { async run() { return { code: 128, stdout: "", stderr: "fatal: synthetic failure" }; } };
  const one = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: fakeApprovalPort({ now: () => NOW + 2 }), cwd: repo, git: broken, now: () => NOW + 2, clock: () => NOW + 2 }));
  assert.equal(one.code, 1);
  assert.equal(laneRow(w.db, "ln_relay-a")?.status, "active");
  assert.deepEqual(bound().filter((b) => b.includes("unverified")), ["revoked:lane_land_unverified:ln_relay-a", "revoked:lane_land_unverified:ln_relay-a"]);
  assert.ok(bound().every((b) => b.startsWith("revoked:")), "no approval for a landing that never happened reads as used");
});

test("land: when the fast-forward happened but the lane folder could not be removed, the person's approvals stay bound (the landing was used)", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  assert.equal((await lane(w, ["create", "relay-a"], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 5;\n");
  const bound = () => (w.db.prepare("SELECT bound_to FROM human_confirmations WHERE kind = 'cli_override' AND bound_to LIKE '%lane_land%' ORDER BY created_at, confirmation_id").all() as { bound_to: string }[]).map((x) => x.bound_to);
  setMode(w.db, { scope: "workstream", target_id: workstreamId(row.worktree_path, row.git_branch), mode: "draft_only", allow_docs: false, protect_main: true,
    expires_at: NOW + HOUR, reason: "Synthetic worker lock.", set_by: "auto_policy" }, NOW - MIN, "linux");
  // Real git, except that removing the lane folder fails the way it does for a folder with checked-out submodules.
  const noRemove: GitRunner = {
    async run(args, cwd) {
      if (args.includes("worktree") && args.includes("remove")) return { code: 128, stdout: "", stderr: "fatal: working trees containing submodules cannot be moved or removed" };
      return nodeGit.run(args, cwd);
    },
  };
  const r = await asTerminal(() => lane(w, ["land", "relay-a", "--unverified"], { personPresent: true, approval: fakeApprovalPort({ now: () => NOW }), cwd: repo, git: noRemove }));
  assert.equal(r.code, 1);
  assert.match(r.err, /^align: The lane's work is on main now, but /);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head, "main moved");
  assert.deepEqual(bound().sort(), ["lane_land_locked:ln_relay-a", "lane_land_unverified:ln_relay-a"], "both approvals read as used");
});

test("list with no ledger says so and creates nothing; mcCommand routes lane", async () => {
  const root = fs.realpathSync(tmpDir("align-mc-lane-cli-"));
  const env = { HOME: root, ALIGN_HOME: path.join(root, "sup") };
  const r = io();
  assert.equal(await laneCommand(["list"], env, r.deps), 0);
  assert.equal(r.o.out, "No live lanes. align lane create <name> makes one; align lane list --all shows landed and dropped ones.\n");
  const routed = { out: "", err: "" };
  assert.equal(await mcCommand("lane", ["bogus"], env, { out: (s) => void (routed.out += s), err: (s) => void (routed.err += s) }), 2);
  assert.match(routed.err, /^align: Unknown lane command: bogus\./);
  assert.equal(fs.existsSync(env.ALIGN_HOME), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// align mission check: the check command of a mission that exists

/** Run align mission with the injected seams, as `lane` does. */
async function mission(w: World, argv: string[], over: Partial<MissionDeps> = {}) {
  const r = io();
  const code = await missionCommand(argv, w.env, { io: r.deps, now: () => NOW, clock: () => NOW, platform: "linux", personPresent: false, verifier: fakeVerifier(), ...over });
  return { code, ...r.o };
}

test("align mission check sets, changes and shows the check command of a mission that exists, with the person's approval each time", posixOnly, async () => {
  const w = world();
  const id = String(seedMission(w.db, { title: "relay-refactor", repo_root: "/synthetic/relay-refactor" }).mission_id);
  assert.deepEqual(await mission(w, ["check", id]), { code: 0, err: "", out: `"relay-refactor" (${id}) has no check command. Set one with align mission check ${id} "<command>", for example "npm test".\n` });
  const port = fakeApprovalPort({ now: () => NOW });
  const person = { personPresent: true, approvalPort: port };
  const set = await asTerminal(() => mission(w, ["check", id, "npm test"], person));
  assert.deepEqual([set.code, set.err, set.out.split("\n")[0]], [0, "", `Check command of "relay-refactor" (${id}): npm test (chosen by you).`]);
  assert.match(set.out, /Only this command makes the mission's checks pass now\. .* asked to run it before it stops, and a lane of this mission lands only after it passed there\.\n$/);
  // One window, for exactly this mission and this command.
  assert.deepEqual(port.requests.map((q) => q.what), [relaxWhat("cli_override", { command: "verify_cmd_set", target: id, sha256: verifyCmdSha256("npm test") })]);
  assert.match(port.requests[0].statement, /^Use `npm test` as the check command for "relay-refactor"\?/);
  const stored = missionRow(w.db, id);
  assert.deepEqual([stored.verify_cmd, stored.verify_cmd_set_by, boundTo(w.db, String(stored.verify_cmd_proof_id))], ["npm test", "human_cli", `verify_cmd_set:${id}`]);
  // Changed by the same command, and shown to anyone.
  assert.equal((await asTerminal(() => mission(w, ["check", id, "npm run test:all"], { ...person, now: () => NOW + 1, clock: () => NOW + 1 }))).code, 0);
  assert.equal((await mission(w, ["check", id])).out, `Check command of "relay-refactor" (${id}): npm run test:all (chosen by you).\n`);
  assert.match((await mission(w, ["show", id])).out, /\n {2}check command: npm run test:all \(chosen by you\)\n/);
});

test("align mission check changes nothing without a person, their approval, or a command Align can recognize", posixOnly, async () => {
  const w = world();
  const id = String(seedMission(w.db, { title: "relay-refactor", repo_root: "/synthetic/relay-refactor" }).mission_id);
  const cancelled = fakeApprovalPort({ refuse: "cancelled" });
  const cases: [string[], Partial<MissionDeps>, number, string | RegExp][] = [
    [[id, "npm test"], {}, 1, PERSON_ONLY("align mission check")],
    [[id, "npm test"], { personPresent: true, approvalPort: cancelled }, 1, `align: ${needsKeyText("align mission check")} The approval was cancelled, so nothing changed.\n`],
    [[id, "npm test"], { personPresent: true, platform: "win32" }, 1, /^align: .*align mission check.* Commit the check command to \.align\/verify\.json on the base branch/],
    [[id, "npm test\nrm -rf x"], { personPresent: true, approvalPort: cancelled }, 1, /holds a line break.* Nothing was changed\. Give one line, or put the steps in a script file \(for example \.\/scripts\/check\.sh\) and give that\.\n$/],
    [[id, `npm test -- ${"x".repeat(200)}`], { personPresent: true, approvalPort: cancelled }, 1, /only up to 200, so it was not accepted\. Nothing was changed\. Put the steps in a script file/],
    [[id, "cd src"], { personPresent: true, approvalPort: cancelled }, 1, /^align: The check command was not accepted: .* Nothing was changed\.\n$/],
    [["ms_0000aaaa0000aaaa", "npm test"], { personPresent: true, approvalPort: cancelled }, 2, "align: No mission with that id. Run align mission list.\n"],
    [[id, "npm", "test"], { personPresent: true, approvalPort: cancelled }, 2, /one command in quotes, for example align mission check ms_0123456789abcdef "npm test"\.\n$/],
    [[], {}, 2, /takes a mission id and one command in quotes/],
    [[id, "--force"], {}, 2, "align: Unknown option --force.\n"],
    [[id, "  "], {}, 2, /^align: The check command is empty\./],
  ];
  for (const [argv, over, code, err] of cases) {
    const r = await asTerminal(() => mission(w, ["check", ...argv], over));
    assert.equal(r.code, code, argv.join(" "));
    if (typeof err === "string") assert.equal(r.err, err, argv.join(" "));
    else assert.match(r.err, err, argv.join(" "));
  }
  assert.equal(cancelled.requests.length, 1, "only the plain command got as far as the window");
  assert.deepEqual(missionRow(w.db, id), { verify_cmd: null, verify_cmd_set_by: null, verify_cmd_proof_id: null });
});

test("setting a check command is refused from a session's shell while a lock is set; printing it is not", () => {
  const id = "ms_0123456789abcdef";
  assert.equal(missionOwnCommand(`align mission check ${id} "npm test"`), "align mission check");
  assert.equal(missionOwnCommand(`bash -lc 'align mission check ${id} "npm test" --allow-software-key'`), "align mission check");
  assert.equal(missionOwnCommand(`align mission check ${id}`), null);
});

test("a lane whose mission has no check command: the refusal names the command that sets one, and the lane lands with it", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  const made = await lane(w, ["create", "relay-a"], { cwd: repo });
  const row = laneRow(w.db, "ln_relay-a")!;
  const command = `align mission check ${row.mission_id} "<command>"`;
  assert.ok(made.out.includes(`\n  check command: none yet; the lane lands once one passes there. Set it with ${command}\n`), made.out);
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  editThenPass(w.db, row, "npm test");
  assert.ok((await lane(w, ["land", "relay-a"], { cwd: repo })).err.includes(`Set one with ${command}, for example "npm test"`));
  assert.match((await lane(w, ["land", "--all"], { cwd: repo })).out, new RegExp(`Still waiting for one: relay-a \\(no check command: set one with align mission check ${row.mission_id} "<command>"\\)\\.\\n$`));
  // An agent's command does not land it either, and that refusal names the same command.
  assert.deepEqual(setVerifyCmd(w.db, row.mission_id, "npm test", "agent_cli", null, NOW), { ok: true });
  assert.ok((await lane(w, ["land", "relay-a"], { cwd: repo })).err.includes(`Set the mission's check command yourself with ${command}, or`));
  assert.equal((await asTerminal(() => mission(w, ["check", row.mission_id, "npm test"], { personPresent: true, approvalPort: fakeApprovalPort({ now: () => NOW }) }))).code, 0);
  const landed = await lane(w, ["land", "relay-a"], { cwd: repo });
  assert.equal(landed.code, 0, landed.err);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head);
});

test("a .align/verify.json committed after the lane was made is read when the lane lands", posixOnly, async () => {
  const w = world();
  const repo = await gitRepo(w);
  for (const name of ["relay-a", "relay-b"]) assert.equal((await lane(w, ["create", name], { cwd: repo })).code, 0);
  const row = laneRow(w.db, "ln_relay-a")!;
  await commitFile(repo, ".align/verify.json", JSON.stringify({ verify: "npm test" }));
  await git(["merge", "-q", "--ff-only", "main"], row.worktree_path);
  const head = await commitFile(row.worktree_path, "src/relay/a.ts", "export const a = 2;\n");
  // The run came after the merge (git stamps its history with the real time, and this ledger's clock is a fixed one).
  const at = Date.now() + 10 * MIN;
  editThenPass(w.db, { ...row, created_at: at }, "npm test");
  const none = await lane(w, ["land", "relay-b"], { cwd: repo, now: () => at + 6 * MIN });
  assert.match(none.err, /^align: No run of `npm test` passed in lane ln_relay-b after its last edit/);
  assert.deepEqual(missionRow(w.db, row.mission_id), { verify_cmd: "npm test", verify_cmd_set_by: "repo_file", verify_cmd_proof_id: null });
  const all = await lane(w, ["land", "--all"], { cwd: repo, now: () => at + 6 * MIN });
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /^Landed lane relay-a onto main\./);
  assert.equal((await git(["rev-parse", "main"], repo)).trim(), head);
});
