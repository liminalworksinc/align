// Follow-up review round 1, fix batch 7 (findings F1-14, F1-40, F1-46, F1-49, F1-70, F1-71 and F1-77): find with a
// negated test, read-only git subcommands under design_only, the refusal for a command with too many nested texts, the
// D50 and lane create readers on shell words, a lane landing that names no lane, node options in front of Align's own
// CLI, and a stored command cut at its size limit. Each case goes through the readers a hook uses: destructiveShell,
// the mode capabilities and modeVerdict, missionOwnCommand, supervisorSteerCommand and laneCreateCommand, the tamper
// readers, handleHook and the offline lock check, and the Proof Gate. Pure string tables, fake repositories and temp
// ledgers: nothing here runs a command, and every repository, folder, home, session, mission and command is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, fakeVerifier, fakeWorktreeRepo, seedEvent, seedMission } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import {
  approvalsTamperReason, lockTamperReason, missionOwnCommand, ownCommandText, TOO_MANY_OWN, TOO_MANY_OWN_TEXT, TOO_NESTED_OWN, TOO_NESTED_OWN_TEXT,
} from "../../src/supervision/engine/guard-text.ts";
import { cleanTarget } from "../../src/supervision/engine/ingest.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, laneCreateCommand, modeVerdict, setMode, strictSteerText, supervisorSteerCommand, type ModeName } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { runnerScriptAt } from "../../src/supervision/engine/own-args.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { redactArgs } from "../../src/supervision/scrub.ts";
import { clearCommonDirCache, clearRepoCache } from "../../src/supervision/workstream.ts";

const T = MC_T0;
const V = fakeVerifier();
const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
/** The align CLI of this tree, which the tamper readers' exemption names as Align's own (guard-text.ts ownScript). */
const OWN_CLI = JSON.stringify(path.resolve(import.meta.dirname, "../../src/cli.ts")); // quoted: a checkout folder may hold a space

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

let n = 0;
function bash(db: Db, home: string, command: string, session: string, cwd = REPO) {
  const input = parseHookInput("claude", "PreToolUse", { session_id: session, cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call_synthetic_b7_${++n}` }, new Map())!;
  const out = handleHook(db, home, input, T + n, true, null, false, true, true);
  return out.exit_code === 2 ? (JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason as string) : null;
}

// ---- F1-46: find with a negated test ------------------------------------------------------------------------------------

const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const hits = (cmd: string): string[] => destructiveShell(cmd, DCTX).map((h) => `${h.rule}(${h.target ?? "null"})`);

test("F1-46: a find narrowed by a name test and an exclusion (-not -path, ! -path) is not a delete of the whole tree", () => {
  for (const cmd of [
    "find . -name '*.pyc' -not -path './.venv/*' -delete",
    "find . -name '*.pyc' ! -path './.venv/*' -delete",
    "find . -type d -name __pycache__ -not -path './.venv/*' -exec rm -rf {} +",
    "find . -name '*.log' -not -path './node_modules/*' | xargs rm -f",
    "find . -name '*.pyc' -not \\( -path './.venv/*' -o -path './build/*' \\) -delete",
    "find . -not -path './.git/*' -name '*.orig' -delete",
  ]) assert.deepEqual(hits(cmd), [], cmd);
  // A test under the negation narrows nothing: what is left is every other file, so these still empty the tree.
  for (const cmd of [
    "find . -not -name '*.pyc' -delete",
    "find . ! -name keep -delete",
    "find . -not \\( -name a -o -name b \\) -delete",
    "find . ! \\( -name a -name b \\) -delete",
    "find . ! ! -name x -delete",
    "find . -not -empty -delete",
    "find . -type d -not -name node_modules -exec rm -rf {} +",
    // An -o branch still widens the find, negation or not.
    "find . -name '*.pyc' -o -name '*.pyo' -delete",
    "find . -delete",
  ]) assert.deepEqual(hits(cmd), ["find_delete_root(.)"], cmd);
});

// ---- F1-49: read-only git subcommands -----------------------------------------------------------------------------------

function capsOf(command: string): Set<string> {
  return new Set(capabilitiesOf(normalizeTool("Bash", { command }, REPO).items, [], { cwd: REPO, repo_root: REPO, home: HOME, git_branch: "feature-x", tool_name: "Bash" }));
}
const verdict = (mode: ModeName, command: string) =>
  modeVerdict({ mode, allow_docs: false, protect_main: true }, capsOf(command) as Parameters<typeof modeVerdict>[1], false).decision;

test("F1-49: design_only and gated with no pass let read-only git subcommands run; the writing forms stay refused", () => {
  const reads = [
    "git reflog -n 20", "git reflog main", "git reflog show -n 20", "git config user.email", "git config --global user.email", "git config -f x.cfg user.email",
    "git config --show-origin --type bool core.bare", "git submodule status", "git submodule", "git submodule --quiet summary", "git show-branch",
    "git range-diff main...HEAD", "git fsck", "git verify-pack -v x.idx", "git notes show", "git notes list", "git notes", "git notes --ref review show",
    "git notes --ref=review list", "git bisect log", "git bisect view",
  ];
  for (const cmd of reads) {
    assert.deepEqual([...capsOf(cmd)], ["read"], cmd);
    assert.equal(verdict("design_only", cmd), "allow", cmd);
    assert.equal(verdict("gated", cmd), "allow", cmd);
  }
  const writes = [
    "git reflog expire --all", "git reflog delete HEAD@{1}", "git reflog drop main", "git reflog -n 5 expire", "git config user.email x@example.test",
    "git config --unset user.email", "git config --add a.b c", "git config -e", "git config set user.email x", "git config --remove-section x",
    "git config --comment note user.email", "git submodule update --init", "git submodule foreach 'git clean -fd'", "git fsck --lost-found",
    "git fsck --lost", "git notes add -m x", "git notes remove", "git bisect start", "git bisect good",
  ];
  for (const cmd of writes) {
    assert.ok(capsOf(cmd).has("git_local"), cmd);
    assert.equal(verdict("design_only", cmd), "deny", cmd);
  }
});

// ---- F1-77: too many nested texts ---------------------------------------------------------------------------------------

test("F1-77: a script with more inline scripts than Align reads is refused for the count, not as too deeply wrapped", () => {
  const lines = (k: number, line: (i: number) => string) => Array.from({ length: k }, (_, i) => line(i)).join("\n");
  assert.equal(missionOwnCommand(lines(200, (i) => `node -e "console.log(${i})"`)), null);
  for (const cmd of [lines(201, (i) => `node -e "console.log(${i})"`), lines(201, (i) => `python3 -c "print(${i})"`)]) {
    assert.equal(missionOwnCommand(cmd), TOO_MANY_OWN, cmd.slice(0, 40));
  }
  assert.equal(ownCommandText(TOO_MANY_OWN), TOO_MANY_OWN_TEXT);
  assert.match(TOO_MANY_OWN_TEXT, /more inline scripts and nested commands than Align reads in one call/);
  assert.match(TOO_MANY_OWN_TEXT, /Split it into smaller calls\.$/);
  assert.doesNotMatch(TOO_MANY_OWN_TEXT, /wrapped in more shells/);
  // Depth still gets the depth text.
  const wrap = (c: string, d: number): string => (d === 0 ? c : wrap(`bash -c ${JSON.stringify(c)}`, d - 1));
  assert.equal(missionOwnCommand(wrap("ls", 5)), TOO_NESTED_OWN);
  assert.equal(ownCommandText(TOO_NESTED_OWN), TOO_NESTED_OWN_TEXT);
  // Through the hook, under a lock, the agent is told to split the call.
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T - MIN);
  assert.equal(bash(db, home, lines(201, (i) => `node -e "console.log(${i})"`), "ses_synthetic_b7_many"), TOO_MANY_OWN_TEXT);
});

// ---- F1-14: the D50 and lane create readers on shell words ---------------------------------------------------------------

test("F1-14: align supervise steer|wake and align lane create are read from shell words: quoting runs them, a mention in another program's words does not", () => {
  const steers: [string, "steer" | "wake"][] = [
    [`align supervise steer '{}'`, "steer"],
    [`align supervise "steer" '{}'`, "steer"],
    [`align supervise st''eer '{}'`, "steer"],
    [`align supervise \\steer '{}'`, "steer"],
    [`align "supervise" steer '{}'`, "steer"],
    ["align supervise \\\nsteer '{}'", "steer"],
    ["align supervise 'wake' m_0123456789abcdef", "wake"],
    ["align.cmd supervise steer x", "steer"],
    ["align.exe supervise steer x", "steer"],
    ["npx @scope/align-agent@0.3.0 supervise steer x", "steer"],
    ["./dist/cli.js supervise wake m_0123456789abcdef", "wake"],
    ["align --json supervise steer x", "steer"],
    [`echo "$(align supervise steer x)"`, "steer"],
    [`eval "align supervise wake m_0123456789abcdef"`, "wake"],
  ];
  for (const [cmd, sub] of steers) assert.equal(supervisorSteerCommand(cmd), sub, cmd);
  const mentions = [
    `grep -rn "align supervise steer" README.md`, "rg 'align supervise wake' docs/", `git log --grep "align supervise wake"`,
    `git commit -m "docs: explain align supervise steer"`, `echo "run align supervise steer" >> notes.md`,
    "git commit -F - <<'EOF'\nDocument align supervise steer and align lane create\nEOF", "align supervise brief", "align supervise steering-status",
  ];
  for (const cmd of mentions) {
    assert.equal(supervisorSteerCommand(cmd), null, cmd);
    assert.equal(laneCreateCommand(cmd), false, cmd);
  }
  for (const cmd of [`align "lane" create x`, "align la''ne create x", "align.cmd lane create x"]) assert.equal(laneCreateCommand(cmd), true, cmd);
  assert.equal(laneCreateCommand("grep -rn 'align lane create' docs/"), false);

  // Under a session-scoped design_only lock: the quoted forms are refused online and offline, the mentions run.
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-refactor-b7-steer", "main");
  const sid = "ses_synthetic_b7_steer";
  setGuardVerifier(V);
  setMode(db, { scope: "session", target_id: sid, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T - MIN, "linux");
  writeLockMirror(db, home, V, T);
  const offline = (command: string) => localMissionDenial(home, "claude", { session_id: sid, cwd: repo.main, tool_name: "Bash", tool_input: { command } }, T + 1);
  return (async () => {
    for (const [cmd, sub] of steers.slice(0, 7)) {
      assert.equal(bash(db, home, cmd, sid, repo.main), strictSteerText("design_only", sub), cmd);
      assert.equal(await offline(cmd), strictSteerText("design_only", sub), `offline: ${cmd}`);
    }
    for (const cmd of [`grep -rn "align supervise steer" README.md`, "rg 'align supervise wake' docs/", "grep -rn 'align lane create' docs/"]) {
      assert.equal(bash(db, home, cmd, sid, repo.main), null, cmd);
      assert.equal(await offline(cmd), null, `offline: ${cmd}`);
    }
  })();
});

// ---- F1-40: a lane landing that names no lane ----------------------------------------------------------------------------

function seedLane(db: Db, name: string, mission_id: string, repo_root: string, created_at = T - MIN): void {
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'main', 24100, 24109, '[]', 'verified', ?, ?)`).run(`ln_${name}`, mission_id, repo_root, `${repo_root}.worktrees/${name}`, `lane/${name}`, created_at, created_at);
}

test("F1-40: align lane land with no name or --all is judged on the lanes the CLI would land, not on every lane in the ledger", () => {
  setGuardVerifier(V);
  const { db, home } = tmpDb();
  const base = tmpDir("align-b7-land-");
  const heldRepo = fakeWorktreeRepo("relay-held", "main", base);
  const freeRepo = fakeWorktreeRepo("relay-free", "main", base);
  const heldRoot = fs.realpathSync(heldRepo.main);
  const freeRoot = fs.realpathSync(freeRepo.main);
  const held = String(seedMission(db, { title: "relay-held" }).mission_id);
  const free = String(seedMission(db, { title: "relay-free" }).mission_id);
  seedLane(db, "relay-b", held, heldRoot);
  seedLane(db, "relay-free", free, freeRoot);
  setMode(db, { scope: "mission", target_id: held, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - MIN, "linux");
  const HELD = ownCommandText("align lane land");
  let k = 0;
  const run = (line: string, cwd: string) => bash(db, home, line, `ses_synthetic_b7_land_${++k}`, cwd);
  // No name: the lane of the folder it runs in. A session in the free lane lands it; one in the held lane is refused.
  assert.equal(run("align lane land", `${freeRoot}.worktrees/relay-free`), null);
  assert.equal(run("align lane land", `${freeRoot}.worktrees/relay-free/src`), null);
  assert.equal(run("align lane land", `${heldRoot}.worktrees/relay-b`), HELD);
  // --all: the lanes of the repository it runs in.
  assert.equal(run("align lane land --all", freeRoot), null);
  assert.equal(run("align lane land --all", heldRoot), HELD);
  // A folder change in the call, or a target that is not literal: any held lane counts (fail closed).
  assert.equal(run(`cd ${heldRoot}.worktrees/relay-b && align lane land`, `${freeRoot}.worktrees/relay-free`), HELD);
  assert.equal(run(`env -C ${heldRoot} align lane land --all`, freeRoot), HELD);
  assert.equal(run('align lane land "$LANE"', freeRoot), HELD);
  assert.equal(run("align lane land relay-free", heldRoot), null, "a named free lane lands from anywhere");
  // Past the read cap the landing counts as held, so a held lane after the oldest 50 is never missed.
  for (let i = 0; i < 55; i++) seedLane(db, `relay-free-${i}`, free, freeRoot, T - 2 * MIN);
  assert.equal(run("align lane land --all", freeRoot), HELD, "56 lanes in one repository: more than Align reads");
  assert.equal(run('align lane land "$LANE"', freeRoot), HELD);
});

// ---- F1-70: node options in front of Align's own CLI ----------------------------------------------------------------------

test("F1-70: options before Align's own CLI (runner options, wrapper options, NODE_OPTIONS) are read by the tamper readers", () => {
  const home = tmpDir("align-b7-tamper-");
  const sup = path.join(home, ".align-local");
  fs.mkdirSync(path.join(home, "repo"), { recursive: true });
  fs.mkdirSync(sup, { recursive: true });
  const ctx = { home: sup, cwd: path.join(home, "repo"), userHome: home, platform: process.platform };
  const db = `${sup}/align.db`;
  const named = [
    `node --cpu-prof --cpu-prof-dir=${sup} --cpu-prof-name=align.db ${OWN_CLI} mission status`,
    `node --redirect-warnings=${db} ${OWN_CLI} mission status`,
    `node --heap-prof --heap-prof-dir ${sup} ${OWN_CLI} mission status`,
    `node --no-warnings /tmp/x.mjs ${OWN_CLI} ${db}`,
    `NODE_OPTIONS=--redirect-warnings=${db} node ${OWN_CLI} mission status`,
    `NODE_OPTIONS=--redirect-warnings=${db} align mission status`,
    `time -o ${db} ls`,
  ];
  for (const cmd of named) assert.ok(lockTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  assert.ok(approvalsTamperReason({ kind: "shell", target: `node --cpu-prof-dir=${sup}/approvals ${OWN_CLI} mission status` }, ctx));
  // The CLI's own arguments stay exempt, and so do the program word, the script and the CLI's home assignment.
  for (const cmd of [
    `node ${OWN_CLI} mission status`, `node --no-warnings ${OWN_CLI} mission status`, `node --import tsx ${OWN_CLI} mission status`,
    `ALIGN_SUPERVISION_HOME=${sup} node ${OWN_CLI} mission status`, `align supervise status --home ${sup}`, `ls -la ${sup}`, `du -sh ${sup}`,
  ]) {
    assert.equal(lockTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
    assert.equal(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
  }
  // The strict runner reading: a word after an unknown option may be the script node runs.
  assert.equal(runnerScriptAt("node", ["--no-warnings", "/tmp/x.mjs", "cli.js"]), 2);
  assert.equal(runnerScriptAt("node", ["--no-warnings", "/tmp/x.mjs", "cli.js"], true), -1);
  assert.equal(runnerScriptAt("node", ["--no-warnings", "cli.js"], true), 1);
  assert.equal(runnerScriptAt("node", ["--import", "tsx", "cli.ts"], true), 2);
});

test("F1-70: through the hook and the offline check, node writing a profile over align.db before Align's CLI is refused", async () => {
  setGuardVerifier(V);
  const { db, home } = tmpDb();
  const sid = "ses_synthetic_b7_prof";
  setMode(db, { scope: "session", target_id: sid, mode: "gated", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T - MIN, "linux");
  writeLockMirror(db, home, V, T);
  const cmd = `node --cpu-prof --cpu-prof-dir=${home} --cpu-prof-name=align.db ${OWN_CLI} mission status`;
  assert.match(bash(db, home, cmd, sid) ?? "", /names a file in Align's supervision folder/);
  assert.match((await localMissionDenial(home, "claude", { session_id: sid, cwd: REPO, tool_name: "Bash", tool_input: { command: cmd } }, T + 1)) ?? "", /supervision folder/);
  assert.equal(bash(db, home, `node ${OWN_CLI} mission status`, sid), null);
});

// ---- F1-71: a stored command cut at its size limit ------------------------------------------------------------------------

let gateDb: Db | null = null;
let gateN = 0;
/** A code edit at T, a passing check at +5 min, and `command` at +7 min stored as ingest stores it (target and arguments). */
function gateAfter(command: string, args: unknown = { command, description: "Synthetic." }): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-b7-${++gateN}@relay`;
  const row = { session_id: "ses_synthetic_b7_gate", workstream_id: ws, repo_root: REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: T });
  seedEvent(gateDb, { ...row, kind: "shell", target: "./scripts/check.sh", exit_code: 0, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: T + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, {
    ...row, kind: command.startsWith("git ") ? "git" : "shell", target: cleanTarget(command), args_redacted: redactArgs(args), exit_code: 0, cmd_prefix: null,
    is_test: 0, is_verify: 0, ts: T + 7 * MIN,
  });
  const gate = { session_id: "ses_synthetic_b7_gate", workstream_id: ws, mission_id: null, verify_cmd: "./scripts/check.sh", agent_id: null, harness: "claude-code", repo_root: REPO };
  return evaluateGate(gateDb, gate, T + 60 * MIN).kind;
}

test("F1-71: a commit message or pull request body of 1 to 2 KB after a passing check is read whole and does not hold the stop", () => {
  const changed = gateAfter("rm src/relay.ts");
  const kept = gateAfter("ls src");
  assert.notEqual(changed, kept, "control: a rm after the check is a change, an ls is not");
  const body = (lines: number) => Array.from({ length: lines }, (_, i) => `Line ${i} of the message explains the relay change in some detail.`).join("\n");
  const commit = `git commit -F - <<'EOF'\n${body(20)}\nEOF`;
  const pr = `gh pr create --title "Relay" --body-file - <<'EOF'\n${body(20)}\nEOF`;
  for (const cmd of [commit, pr]) {
    assert.ok(Buffer.byteLength(cmd) > 1100 && cleanTarget(cmd).endsWith("...[truncated]"), "stored cut");
    assert.equal(gateAfter(cmd), kept, cmd.slice(0, 30));
  }
  // The whole command is read, so a write after the cut still counts.
  assert.equal(gateAfter(`${commit}\nrm src/relay.ts`), changed);
  assert.equal(gateAfter(`echo ${"x".repeat(1100)} ; rm src/relay.ts`), changed);
  assert.equal(gateAfter(`echo ${"x".repeat(1100)}`), kept);
  // When the arguments cannot show it, the cut row counts as a change (fail closed, R3-43): no arguments, arguments cut
  // too (past 2 KB), a scrubber replacement in them, or a command that is not the stored one.
  assert.equal(gateAfter(commit, null), changed);
  const long = `git commit -F - <<'EOF'\n${body(40)}\nEOF`;
  assert.ok(Buffer.byteLength(long) > 2100);
  assert.equal(gateAfter(long), changed);
  assert.equal(gateAfter(commit, { command: commit.replace("Line 3 of", "Line 3 token=[REDACTED] of") }), changed);
  assert.equal(gateAfter(commit, { command: `true; ${commit}` }), changed);
});
