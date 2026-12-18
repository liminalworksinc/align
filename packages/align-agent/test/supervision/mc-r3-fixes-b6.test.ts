// Final review round 3, fix batch 6: a mail reply by message id judged by the text boundaries on its body (R3-21); the
// Proof Gate's tree-change readers on a stored command cut at its size limit and after a heredoc Align could not place
// (R3-43), and on a commit message that names a git command in backticks (R3-22); the own-command readers on a leading
// redirection, a `${...}` with quotes of its own, node options, deno and bun run and the package runners (R3-48,
// R3-67); a lane landing under a lane-land hold (R3-45) and a non-literal session id in a budget resume (R3-63); and
// D50: steering through the supervisor channel from a strict session, and an agent's steer labeled as an agent's
// (R3-4). Every repository, folder, home, session, mission, message and command here is SYNTHETIC; nothing here runs
// a real coding app or reaches a network.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { MIN, tmpDb } from "./helpers.ts";
import { MC_T0, fakeVerifier, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary, checkBoundaries, liveBoundaries, type GuardInput, type GuardSession } from "../../src/supervision/engine/boundaries.ts";
import type { BoundaryConfig, BoundaryKind, Enforcement } from "../../src/supervision/engine/boundaries.ts";
import { scanHeredocs, substitutionTexts } from "../../src/supervision/engine/commands.ts";
import { cleanTarget } from "../../src/supervision/engine/ingest.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { evaluateGate } from "../../src/supervision/engine/verify-gate.ts";
import { missionOwnCommand, ownCommandText, setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound } from "../../src/supervision/engine/outbound.ts";
import { literalTarget, packageRunnerAt, runnerScriptAt, stateOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { executorLaunched, ownCommand, simpleCommands } from "../../src/supervision/v3/gate.ts";
import { handleHook, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import { clearCommonDirCache, clearRepoCache } from "../../src/supervision/workstream.ts";

const T = MC_T0;
const V = fakeVerifier();
const REPO = "/synthetic/relay-refactor";
const SESSION = "ses_synthetic_b6_lead";
const SESSION_ROW: GuardSession = { session_id: SESSION, mission_id: null, workstream_id: "relay-refactor@feature-x", repo_root: REPO, git_branch: "feature-x" };
const GH_TOKEN = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});
test.afterEach(() => setGuardVerifier(null));

function bashCall(command: string, o: { session: string; call: string; cwd?: string }): HookInput {
  return parseHookInput("claude", "PreToolUse", { session_id: o.session, cwd: o.cwd ?? REPO, tool_name: "Bash", tool_input: { command }, tool_use_id: o.call }, new Map())!;
}
const recorded = (db: Db, session: string) =>
  db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id").all(session).map((r) => ({ ...r }));

// ---- R3-21: a mail reply by message id ---------------------------------------------------------------------------------

function mcpInput(tool: string, args: Record<string, unknown>): GuardInput {
  return {
    harness: "claude-code", flavor: "claude", tool_name: `mcp__gmail__${tool}`, tool_input: args, cwd: REPO,
    items: normalizeTool(`mcp__gmail__${tool}`, args, REPO).items, session_id: SESSION, call_id: `call_synthetic_${tool}`,
  };
}

function judge(db: Db, tool: string, args: Record<string, unknown>) {
  const input = mcpInput(tool, args);
  const calls = classifyOutbound(input, "/synthetic/home");
  assert.equal(calls.length, 1, tool);
  return checkBoundaries(db, V, input, SESSION_ROW, liveBoundaries(db, V, T), calls, T);
}

test("R3-21: a mail reply by message id is judged on its body by the em dash, terms and secrets boundaries, not held as unread text", () => {
  const cases: [BoundaryKind, BoundaryConfig, string][] = [
    ["deny_em_dash_external", {}, "Thanks \u2014 sounds good."],
    ["deny_outbound_terms", { terms: ["projectzebra"] }, "Thanks, projectzebra ships today."],
    ["deny_secrets_and_local_paths", {}, `Thanks, the token is ${GH_TOKEN}.`],
  ];
  for (const [kind, config, bad] of cases) {
    for (const enforcement of ["block", "approve"] as Enforcement[]) {
      const { db } = tmpDb();
      addBoundary(db, kind, config, enforcement, "human_cli", T - MIN);
      const label = `${kind} ${enforcement}`;
      const clean = judge(db, "reply", { message_id: "18c0synthetic", body: "Thanks, sounds good." });
      assert.equal(clean.decision, "allow", `${label}: ${JSON.stringify(clean.hits)}`);
      assert.ok(!clean.hits.some((h) => /saved draft or message Align does not read/.test(h.what)), label);
      const all = judge(db, "reply_all", { message_id: "18c0synthetic", body: "Thanks, sounds good." });
      assert.equal(all.decision, "allow", label);
      assert.equal(judge(db, "send_message", { to: "lead@example.test", body: "Thanks, sounds good." }).decision, "allow", label);
      // The body is still read: an em dash, a term or a secret in it is refused or held as in any send.
      const held = judge(db, "reply", { message_id: "18c0synthetic", body: bad });
      assert.equal(held.decision, "deny", label);
      assert.ok(held.hits.some((h) => h.kind === kind && !/saved draft or message Align does not read/.test(h.what)), `${label}: ${JSON.stringify(held.hits)}`);
    }
  }
});

// ---- R3-45, R3-63: commands that ask for the key only in some states ------------------------------------------------------

function seedLane(db: Db, name: string, mission_id: string, repo_root: string): void {
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'main', 24100, 24109, '[]', 'verified', ?, ?)`).run(`ln_${name}`, mission_id, repo_root, `${repo_root}.worktrees/${name}`, `lane/${name}`, T - MIN, T - MIN);
}

test("R3-45: align lane land of a lane whose landing a lock holds is denied from an agent's shell, as the R2-43 commands are", () => {
  // The pure reading: the lane as written; no name and --all are "" (any live lane); --unverified is LOCK_OWN's.
  for (const [args, want] of [
    [["lane", "land", "relay-b"], { kind: "lane_land", id: "relay-b" }],
    [["lane", "land", "--allow-software-key", "relay-b"], { kind: "lane_land", id: "relay-b" }],
    [["lane", "land"], { kind: "lane_land", id: "" }],
    [["lane", "land", "--all"], { kind: "lane_land", id: "" }],
  ] as const) assert.deepEqual(stateOwnCommand(args), want, args.join(" "));
  for (const args of [["lane", "land", "relay-b", "--unverified"], ["lane", "list"], ["lane", "drop", "relay-b"], ["lane", "create", "relay-c"]]) {
    assert.equal(stateOwnCommand(args), null, args.join(" "));
  }
  setGuardVerifier(V);
  const { db, home } = tmpDb();
  const held = String(seedMission(db, { title: "relay-held" }).mission_id);
  const free = String(seedMission(db, { title: "relay-free" }).mission_id);
  seedLane(db, "relay-b", held, "/synthetic/relay-held");
  seedLane(db, "relay-free", free, "/synthetic/relay-free");
  setMode(db, { scope: "mission", target_id: held, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "Synthetic.", set_by: "human_cli" }, T - MIN, "linux");
  let n = 0;
  const run = (line: string) => {
    const session = `ses_synthetic_land_${++n}`;
    return { out: handleHook(db, home, bashCall(line, { session, call: `call_synthetic_land_${n}` }), T + n, true, null, false, true, true), session };
  };
  for (const line of [
    "align lane land relay-b",
    "script -q /dev/null env -u CLAUDECODE align lane land relay-b",
    "bash -lc 'align lane land relay-b'",
    'align lane land "$LANE"',
    // A folder change in the call: the lane of the folder it lands from is not known, so any held lane counts (F1-40).
    "cd /synthetic/relay-free.worktrees/relay-free && align lane land",
    "cd /synthetic/relay-free && align lane land --all",
  ]) {
    const { out, session } = run(line);
    assert.equal(out.exit_code, 2, line);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align lane land"), line);
    assert.deepEqual(recorded(db, session), [{ status: "denied", error_summary: "own command" }], line);
  }
  // A lane no lock holds lands from an agent's shell as before: it opens no approval window. With no name or --all, the
  // CLI lands only the lane of its folder or the lanes of its repository (lane-cli.ts landCommand), so a hold on a lane
  // elsewhere does not refuse it (F1-40); from a folder in no lane or repository it lands nothing.
  for (const line of ["align lane land relay-free", "align lane list", "align lane land", "align lane land --all"]) assert.equal(run(line).out.exit_code, 0, line);
});

test("R3-63: a budget resume whose session id is not literal counts as any session, as the failover and watch forms do", () => {
  for (const id of ["$S", "${S}", "`cat id`", "ses_*", "ses_[a]", "ses_\\x"]) assert.equal(literalTarget(id), false, id);
  for (const id of ["ses_synthetic_paid", "0f8e-uuid-like", "mcp-1"]) assert.equal(literalTarget(id), true, id);
  setGuardVerifier(V);
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T - MIN);
  seedSession(db, { session_id: "ses_synthetic_paid", status: "paused", pause_origin: "breaker" });
  let n = 0;
  const run = (line: string) => handleHook(db, home, bashCall(line, { session: `ses_synthetic_resume_${++n}`, call: `call_synthetic_resume_${n}` }), T + n, true, null, false, true, true);
  const json = (id: string) => `{\\"session_id\\":\\"${id}\\",\\"action\\":\\"resume\\",\\"reason\\":\\"go on\\"}`;
  for (const line of [
    `S=ses_synthetic_paid; script -q /dev/null align supervise control "${json("$S")}"`,
    `align supervise control "${json("${S}")}"`,
    `align supervise control '{"session_id":"ses_synthetic_*","action":"resume","reason":"go on"}'`,
    `align supervise control '{"session_id":"ses_synthetic_paid","action":"resume","reason":"go on"}'`,
  ]) {
    const out = run(line);
    assert.equal(out.exit_code, 2, line);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align supervise control"), line);
  }
  // A literal id of a session the breaker did not pause opens no window.
  assert.equal(run(`align supervise control '{"session_id":"ses_synthetic_nobody","action":"resume","reason":"go on"}'`).exit_code, 0);
});

// ---- R3-48, R3-67: the own-command readers ----------------------------------------------------------------------------------

test("R3-48: a leading redirection and a `${...}` with quotes of its own hide no own command from either reader", () => {
  const own: [string, string][] = [
    ["2>/dev/null align mode off", "align mode off"],
    [">/dev/null align mode off", "align mode off"],
    ["2> /dev/null align mode off", "align mode off"],
    ["2>/dev/null align mission pass --hours 24", "align mission pass"],
    ["</dev/null align fleet resume-all", "align fleet resume-all"],
    [">&2 align mode off", "align mode off"],
    ["2>&1 align mode off", "align mode off"],
    ["&>/dev/null align mode off", "align mode off"],
    ["FOO=1 2>/dev/null BAR=2 align mode off", "align mode off"],
    ["bash -lc '2>/dev/null align mode off'", "align mode off"],
    ["echo \"${x:-\"it's\"}\"; align mode off", "align mode off"],
    ["echo \"${x:-$(align mode off)}\"", "align mode off"],
    ["echo ${ align mode off; }", "align mode off"],
  ];
  for (const [cmd, label] of own) {
    assert.equal(missionOwnCommand(cmd), label, cmd);
    assert.equal(ownCommand(cmd), label, `v3 gate: ${cmd}`);
  }
  // The redirection stays with its command, and a quoted `>` before a pipe is a word, not a redirection.
  assert.deepEqual(simpleCommands("echo \"${x:-\"it's\"}\"; align mode off >&2 | cat"), [["echo", "${x:-\"it's\"}"], ["align", "mode", "off", ">&2"], ["cat"]]);
  assert.equal(ownCommand("echo \">\"|align mode off"), "align mode off");
  for (const cmd of ["2>/dev/null align mode draft-only", "echo \"${x:-\"align mode off\"}\"", "echo '${x}' align mode off"]) {
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.equal(ownCommand(cmd), null, `v3 gate: ${cmd}`);
  }
  // A path inside a `${...}` is not read as a program.
  assert.equal(executorLaunched("echo ${x:-/usr/bin/codex}"), null);
});

test("R3-67: node options, deno and bun run, tsx and the package runners start the align CLI as plainly as `node cli.js` does", () => {
  const forms = [
    "node --no-warnings dist/cli.js mode off", "node --import tsx src/cli.ts mode off", "node -r ts-node/register src/cli.ts mode off",
    "node --env-file=.env dist/cli.js mode off", "node --experimental-loader ts-node/esm -- src/cli.ts mode off",
    "deno run -A src/cli.ts mode off", "deno run --allow-read=. --config deno.json src/cli.ts mode off",
    "bun run src/cli.ts mode off", "bun src/cli.ts mode off", "tsx src/cli.ts mode off", "tsx watch src/cli.ts mode off",
    "npm exec -- align mode off", "npm exec align mode off", "npm x -y align mode off", "npm exec --package=@liminal/align-agent -- align mode off",
    "pnpm exec align mode off", "pnpm dlx align mode off", "pnpm dlx @liminal/align-agent mode off", "pnpm --dir /synthetic/app exec align mode off",
    "yarn dlx align mode off", "yarn exec align mode off", "yarn align mode off", "yarn --cwd /synthetic/app align mode off", "bun x align mode off",
  ];
  for (const cmd of forms) {
    assert.equal(missionOwnCommand(cmd), "align mode off", cmd);
    assert.equal(ownCommand(cmd), "align mode off", `v3 gate: ${cmd}`);
  }
  // Code given on the command line, another script first, and package commands that run no program stay unread.
  for (const cmd of ["node -e 'x' cli.js mode off", "node -p cli.js mode off", "node script.js cli.js mode off", "npm install align", "yarn add align",
    "npm run align mode off", "deno eval 'x' cli.ts mode off"]) {
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.equal(ownCommand(cmd), null, `v3 gate: ${cmd}`);
  }
  assert.equal(runnerScriptAt("node", ["--inspect", "dist/cli.js", "mode"]), 1);
  assert.equal(runnerScriptAt("python3", ["cli.js"]), -1);
  assert.equal(packageRunnerAt("npm", ["install", "align"]), -1);
  assert.equal(packageRunnerAt("pnpm", ["dlx"]), -1);
  // The v3 gate's executor rule reads a package runner too.
  assert.equal(executorLaunched("npm exec -- codex"), "codex");
  assert.equal(executorLaunched("pnpm dlx codex exec hi"), "codex");
});

test("R3-48, R3-67: with a lock live, the hook denies the redirected and runner forms as it denies `align mode off`", () => {
  setGuardVerifier(V);
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T - MIN);
  let n = 0;
  for (const line of ["2>/dev/null align mode off", "echo \"${x:-\"it's\"}\"; align mode off", "node --no-warnings dist/cli.js mode off", "npm exec -- align mode off"]) {
    const session = `ses_synthetic_reader_${++n}`;
    const out = handleHook(db, home, bashCall(line, { session, call: `call_synthetic_reader_${n}` }), T + n, true, null, false, true, true);
    assert.equal(out.exit_code, 2, line);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode off"), line);
    assert.deepEqual(recorded(db, session), [{ status: "denied", error_summary: "own command" }], line);
  }
});

// ---- R3-43, R3-22: the Proof Gate's tree-change readers -------------------------------------------------------------------

// A code edit at T, a passing run of the check at +5 min, and the command under test at +7 min, stored as ingest stores
// it (cleanTarget), each in a workstream of its own in one temp ledger.
const GATE_REPO = "/synthetic/relay-refactor";
const CHECK = "./scripts/check.sh";
let gateDb: Db | null = null;
let gateN = 0;
function gateAfter(command: string): string {
  gateDb ??= tmpDb().db;
  const ws = `relay-refactor-b6-${++gateN}@relay`;
  const row = { session_id: "ses_synthetic_b6_gate", workstream_id: ws, repo_root: GATE_REPO, status: "ok" };
  seedEvent(gateDb, { ...row, kind: "file_edit", target: `${GATE_REPO}/src/relay.ts`, exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: T });
  seedEvent(gateDb, { ...row, kind: "shell", target: CHECK, exit_code: 0, cmd_prefix: "check.sh", is_test: 1, is_verify: 1, ts: T + 5 * MIN, duration_ms: 30_000 });
  seedEvent(gateDb, { ...row, kind: command.trimStart().startsWith("git ") ? "git" : "shell", target: cleanTarget(command), exit_code: 0, cmd_prefix: null, is_test: 0, is_verify: 0, ts: T + 7 * MIN });
  const gate = { session_id: "ses_synthetic_b6_gate", workstream_id: ws, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code", repo_root: GATE_REPO };
  return evaluateGate(gateDb, gate, T + 60 * MIN).kind;
}

test("R3-43: a command stored cut at its size limit, and a write after a heredoc Align could not place, count as tree changes", () => {
  const changed = gateAfter("rm src/relay.ts");
  const kept = gateAfter("ls src");
  assert.notEqual(changed, kept, "control: a rm after the check is a change, an ls is not");
  // (a) Under the limit the rm is read; past it the part that was cut may hold one, so the row counts (fail closed).
  assert.equal(gateAfter(`echo ${"x".repeat(900)} ; rm src/relay.ts`), changed);
  assert.equal(gateAfter(`echo ${"x".repeat(1100)} ; rm src/relay.ts`), changed);
  assert.equal(gateAfter(`echo ${"x".repeat(1100)}`), changed, "what was cut cannot be read, so any cut row counts");
  assert.equal(gateAfter(`echo ${"x".repeat(900)}`), kept);
  // (b) After an opener Align could not place, the lines bash runs are read (bash 3.2 and 5.3 and zsh run the rm).
  const unsure = "cat <<$(x y)\nits\n$(x y)\nrm src/relay.ts\n";
  const eofParen = "echo $(cat <<EOF\nits\nEOF)\nrm src/relay.ts";
  assert.equal(scanHeredocs(unsure).unsure, true);
  assert.equal(scanHeredocs(eofParen).unsure, true);
  assert.equal(gateAfter(unsure), changed);
  assert.equal(gateAfter(eofParen), changed);
  // A heredoc Align placed keeps its body as data, and the commands after it are read as before.
  assert.equal(scanHeredocs("cat <<EOF\nits\nEOF\nrm src/relay.ts").unsure, false);
  assert.equal(gateAfter("cat <<EOF\nits\nEOF\nrm src/relay.ts"), changed);
  assert.equal(gateAfter("cat > notes.md <<'EOF'\nrm src/relay.ts\nEOF"), kept);
  // A heredoc with no terminator: its body runs to the end as data, and is not read as commands.
  assert.equal(scanHeredocs("cat > notes.md <<EOF\nrm src/relay.ts").unsure, false);
  assert.equal(gateAfter("cat > notes.md <<EOF\nrm src/relay.ts"), kept);
});

test("R3-22: a commit whose quoted-heredoc message names a git command in backticks is not a tree change", () => {
  const changed = gateAfter("git stash pop");
  const kept = gateAfter("git commit -qam 'Handle rebase conflicts in relay'");
  assert.notEqual(changed, kept, "control: a stash pop after the check is a change, a commit is not");
  for (const msg of ["Handle `git rebase` conflicts in relay", "Undo `git stash pop` in relay", "Note $(git stash pop) in relay"]) {
    assert.equal(gateAfter(`git commit -qam "$(cat <<'EOF'\n${msg}\nEOF\n)"`), kept, msg);
    assert.equal(gateAfter(`git commit -F - <<'EOF'\n${msg}\nEOF`), kept, msg);
  }
  assert.equal(gateAfter("gh pr create --title t --body \"$(cat <<'EOF'\nRun `git rebase main` first\nEOF\n)\""), kept);
  assert.deepEqual(substitutionTexts("git commit -F - <<'EOF'\nUndo `git stash pop`\nEOF", { quotedBodies: false }).texts, []);
  assert.deepEqual(substitutionTexts("git commit -F - <<'EOF'\nUndo `git stash pop`\nEOF").texts, ["git stash pop"], "the other readers still read it (fail closed)");
  // A body bash expands still runs its substitutions, and one outside the heredoc still counts.
  assert.equal(gateAfter("git commit -F - <<EOF\nUndo $(git stash pop)\nEOF"), changed);
  assert.equal(gateAfter("git commit -qam \"$(git stash pop)\""), changed);
});
