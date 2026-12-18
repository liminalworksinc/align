// Scope modes and the Mission Pass (engine/modes.ts, PLAN PR 3 task 9) and the relax engine (engine/relax.ts, task 5):
// the capability table cell by cell, capabilitiesOf, verify on read for mode rows and passes, setMode's limits, the
// repository key through a second worktree, and the rule that only relax.ts loosens. Every repo, mission, session,
// path and proof in this file is SYNTHETIC (temporary fake repositories, ses_synthetic_* sessions, the shared fake
// approval port and fake verifier: no approval window opens and no key is read).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/supervision/db/open.ts";
import { recordConfirmation, REVOKED_PREFIX, type ProofVerifier, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import {
  capabilitiesOf, checkModes, effectiveRows, isDocsPath, liveModes, missionConstraints, modeDenyText, modeStatus, modeTargetId, modeVerdict, OVERFLOW_MODE_ID, passUntil, planModeRelax,
  revokePass, setMode, strictLocalMode, type Capability, type CapabilityContext, type ModeName, type ModeRow, type Targets,
} from "../../src/supervision/engine/modes.ts";
import { AGENT_MODE_ROWS_MAX, AGENT_MODE_TTL_DEFAULT_MS, AGENT_MODE_TTL_MAX_MS, MISSION_PASS_MAX_MS, WIN32_LOCK_TTL_MAX_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { codeModeItems, commandText, normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { BRACE_WORDS_MAX, braceExpand, shellWriteTargets, splitOps } from "../../src/supervision/engine/commands.ts";
import { nestedCommandsInfo } from "../../src/supervision/engine/shell-unwrap.ts";
import { classifyOutbound, shellOutbound, type OutboundCall } from "../../src/supervision/engine/outbound.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../../src/supervision/engine/relax.ts";
import { RECIPIENTS_TOO_LONG_TEXT, getAction } from "../../src/supervision/engine/actions.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor } from "../../src/supervision/workstream.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, fakeWorktreeRepo, missionIdFor, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T = MC_T0;
const V = fakeVerifier();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

// ---- the pure core -------------------------------------------------------------------------------------------------

const CAPS: readonly Capability[] = ["read", "run_local", "edit_docs", "edit_code", "git_local", "git_main", "draft", "send", "push", "destructive"];
type Cell = "allow" | "deny" | "approve";
const A: Cell = "allow";
const D: Cell = "deny";
const P: Cell = "approve";

/** plans/pr3.md capability table, one column per row shape, in CAPS order. */
const TABLE: { label: string; row: { mode: ModeName; allow_docs: number; protect_main: number }; pass: boolean; cells: Cell[] }[] = [];
for (const pass of [false, true]) {
  // design_only and draft_only ignore the pass.
  TABLE.push({ label: "design_only", row: { mode: "design_only", allow_docs: 0, protect_main: 1 }, pass, cells: [A, A, D, D, D, D, D, D, D, D] });
  TABLE.push({ label: "design_only allow_docs", row: { mode: "design_only", allow_docs: 1, protect_main: 1 }, pass, cells: [A, A, A, D, D, D, D, D, D, D] });
  TABLE.push({ label: "draft_only", row: { mode: "draft_only", allow_docs: 0, protect_main: 1 }, pass, cells: [A, A, A, A, A, D, A, D, D, D] });
  TABLE.push({ label: "draft_only protect_main 0", row: { mode: "draft_only", allow_docs: 0, protect_main: 0 }, pass, cells: [A, A, A, A, A, A, A, D, D, D] });
  TABLE.push({ label: "unrestricted", row: { mode: "unrestricted", allow_docs: 0, protect_main: 0 }, pass, cells: [A, A, A, A, A, A, A, A, A, A] });
}
TABLE.push({ label: "gated, no pass", row: { mode: "gated", allow_docs: 0, protect_main: 1 }, pass: false, cells: [A, A, D, D, D, D, P, P, P, D] });
TABLE.push({ label: "gated, no pass, protect_main 0", row: { mode: "gated", allow_docs: 0, protect_main: 0 }, pass: false, cells: [A, A, D, D, D, D, P, P, P, D] });
TABLE.push({ label: "gated, pass", row: { mode: "gated", allow_docs: 0, protect_main: 1 }, pass: true, cells: [A, A, A, A, A, D, P, P, P, D] });
TABLE.push({ label: "gated, pass, protect_main 0", row: { mode: "gated", allow_docs: 0, protect_main: 0 }, pass: true, cells: [A, A, A, A, A, A, P, P, P, D] });

test("modeVerdict: every cell of the capability table, with and without a Mission Pass (the pass changes only gated)", () => {
  let cells = 0;
  for (const c of TABLE) {
    CAPS.forEach((cap, i) => {
      const v = modeVerdict(c.row, new Set([cap]), c.pass);
      assert.equal(v.decision, c.cells[i], `${c.label}${c.pass ? " + pass" : ""}: ${cap}`);
      assert.equal(v.capability, v.decision === "allow" ? null : cap);
      cells++;
    });
  }
  assert.equal(cells, 140);
  // A call with several capabilities: deny wins over approve, approve over allow, and the most severe one is named.
  const gated = { mode: "gated" as const, allow_docs: 0, protect_main: 1 };
  assert.deepEqual(modeVerdict(gated, new Set<Capability>(["read", "send", "edit_code"]), false), { decision: "deny", capability: "edit_code" });
  assert.deepEqual(modeVerdict(gated, new Set<Capability>(["read", "send", "edit_code"]), true), { decision: "approve", capability: "send" });
  assert.deepEqual(modeVerdict(gated, new Set<Capability>(["push", "destructive"]), true), { decision: "deny", capability: "destructive" });
  assert.deepEqual(modeVerdict(gated, new Set<Capability>(), false), { decision: "allow", capability: null });
  // An unknown mode reads as the strictest.
  assert.equal(modeVerdict({ mode: "open" as ModeName, allow_docs: 1, protect_main: 0 }, new Set<Capability>(["edit_docs"]), true).decision, "deny");
});

test("isDocsPath: documentation extensions and folders; build files and folders outside the repository do not count", () => {
  for (const p of ["README.md", "notes.txt", "guide.rst", "docs/a.ts", "specs/relay.json", "a/plans/b.yaml", "design/x.png", "CHANGELOG.MDX"]) assert.equal(isDocsPath(p), true, p);
  for (const p of ["src/a.ts", "CMakeLists.txt", "package.json", ".md", "../docs/a.ts", ""]) assert.equal(isDocsPath(p), false, p);
  assert.equal(isDocsPath("/synthetic/relay-refactor/docs/a.ts", "/synthetic/relay-refactor"), true);
  assert.equal(isDocsPath("/synthetic/design/src/a.ts", "/synthetic/design"), false, "the repository's own folder name is not a docs folder");
  assert.equal(isDocsPath("/synthetic/docs/src/a.ts"), false, "an absolute path with no root is judged by its extension");
  assert.equal(isDocsPath("/synthetic/docs/src/a.md"), true);
});

const CTX: CapabilityContext = { git_branch: "main", cwd: "/synthetic/relay-refactor", repo_root: "/synthetic/relay-refactor", home: "/synthetic/home", platform: "linux" };

/** The capabilities of one harness tool call, as the guard reads it. */
function capsOf(tool: string, input: Record<string, unknown>, ctx: CapabilityContext = CTX, outbound: readonly OutboundCall[] = []): string[] {
  const out = tool === "Bash" ? [...outbound, ...shellOutbound(String(input.command))] : outbound;
  return [...capabilitiesOf(normalizeTool(tool, input, ctx.cwd).items, out, { ...ctx, tool_name: tool })].sort();
}

test("capabilitiesOf: edits, shell writes, git and outbound calls map to the table's capabilities", () => {
  assert.deepEqual(capsOf("Edit", { file_path: "README.md" }), ["edit_docs"]);
  assert.deepEqual(capsOf("Write", { file_path: "docs/plan.md", content: "x" }), ["edit_docs"]);
  assert.deepEqual(capsOf("Edit", { file_path: "src/a.ts" }), ["edit_code"]);
  assert.deepEqual(capsOf("Bash", { command: "echo x > src/a.ts" }), ["edit_code", "run_local"], "a shell write item is an edit of what it writes");
  assert.deepEqual(capsOf("Bash", { command: "echo x > /tmp/scratch.txt" }), ["run_local"]);
  assert.deepEqual(capsOf("Bash", { command: "git status" }), ["read"]);
  assert.deepEqual(capsOf("Bash", { command: "git log --oneline -5 && git diff" }), ["read"]);
  assert.deepEqual(capsOf("Bash", { command: "git commit -m x" }), ["git_local", "git_main"], "a commit on main");
  assert.deepEqual(capsOf("Bash", { command: "git commit -m x" }, { ...CTX, git_branch: "feature-x" }), ["git_local"]);
  assert.deepEqual(capsOf("Bash", { command: "git commit -m x" }, { ...CTX, git_branch: "release/2" , protectedBranches: ["release/*"] }), ["git_local", "git_main"]);
  assert.deepEqual(capsOf("Bash", { command: "git checkout main && git merge feature-x" }, { ...CTX, git_branch: "feature-x" }), ["git_local", "git_main"], "a branch switched in the same command is unknown");
  assert.deepEqual(capsOf("Bash", { command: "git commit -m x" }, { ...CTX, git_branch: null }), ["git_local", "git_main"], "no known branch counts as protected");
  assert.deepEqual(capsOf("Bash", { command: "git branch -D old" }), ["git_local"]);
  assert.deepEqual(capsOf("Bash", { command: "npm test" }), ["run_local"]);
  // align lane land merges a lane onto the base branch in the main checkout: a commit to a protected branch, so a lock
  // that holds git_main (draft only with protected branches) holds it, whatever branch the caller's folder is on.
  for (const cmd of ["align lane land relay-a", "align lane land --all", "node dist/cli.js lane land relay-a", "npx align lane land relay-a"]) {
    assert.deepEqual(capsOf("Bash", { command: cmd }, { ...CTX, git_branch: "lane/relay-a" }), ["git_local", "git_main"], cmd);
  }
  assert.ok(capsOf("Bash", { command: "cd /synthetic/relay-refactor && align lane land" }, { ...CTX, git_branch: "lane/relay-a" }).includes("git_main"));
  for (const cmd of ["align lane list", "align lane create relay-b", "align lane drop relay-a", "echo align lane landing", "aligner lane land x"]) {
    assert.ok(!capsOf("Bash", { command: cmd }, { ...CTX, git_branch: "lane/relay-a" }).includes("git_main"), cmd);
  }
  // align lane drop runs `git worktree remove`: git_local, as that command itself (design only denies it).
  for (const cmd of ["align lane drop relay-a", "align lane drop relay-a --force", "npx align lane drop relay-a", "cd /synthetic/other && align lane drop other"]) {
    assert.ok(capsOf("Bash", { command: cmd }, { ...CTX, git_branch: "lane/relay-a" }).includes("git_local"), cmd);
  }
  for (const cmd of ["align lane list", "echo align lane dropping", "aligner lane drop x"]) {
    assert.ok(!capsOf("Bash", { command: cmd }, { ...CTX, git_branch: "lane/relay-a" }).includes("git_local"), cmd);
  }
  assert.deepEqual(capsOf("Bash", { command: "npm install left-pad" }), ["edit_code"]);
  assert.deepEqual(capsOf("Bash", { command: "rm notes/old.md" }), ["edit_docs"]);
  assert.deepEqual(capsOf("Bash", { command: "bash -c 'touch src/new.ts'" }), ["edit_code", "run_local"], "nested command text is read too");
  assert.ok(capsOf("Bash", { command: "rm -rf /" }).includes("destructive"));
  assert.ok(capsOf("Bash", { command: "git push origin main" }).includes("push"));
  assert.deepEqual(capsOf("TodoWrite", { todos: [] }), [], "a to-do list edits no file");
  assert.deepEqual(capsOf("Read", { file_path: "src/a.ts" }), ["read"]);
  assert.deepEqual(capsOf("mcp__fs__write_file", { path: "src/a.ts" }), ["edit_code"]);
  assert.deepEqual(capsOf("mcp__fs__read_file", { path: "src/a.ts" }), ["read"]);
  // MCP calls with the outbound calls classifyOutbound reads from them: one the reader classes as a draft or a send is
  // governed by that class alone, whatever its verb (create_draft, create_issue), so a gated mode holds it for the
  // person instead of refusing it as a code edit. A write verb the reader does not class as outbound is still an edit.
  const mcp = (tool: string, input: Record<string, unknown>) =>
    capsOf(tool, input, CTX, classifyOutbound({ harness: "claude-code", tool_name: tool, tool_input: input, cwd: CTX.cwd ?? null, items: normalizeTool(tool, input, CTX.cwd).items }));
  assert.deepEqual(mcp("mcp__mail__send_message", { to: "person@example.test", body: "Synthetic body." }), ["run_local", "send"]);
  assert.deepEqual(mcp("mcp__mail__create_draft", { to: "person@example.test", body: "Synthetic body." }), ["draft", "run_local"]);
  assert.deepEqual(mcp("mcp__linear__create_issue", { title: "Synthetic issue", description: "Synthetic body." }), ["run_local", "send"]);
  assert.deepEqual(mcp("mcp__google_calendar__create_event", { summary: "Synthetic review" }), ["run_local", "send"]);
  assert.deepEqual(mcp("mcp__github__create_pull_request", { title: "Synthetic change", body: "Synthetic body." }), ["run_local", "send"]);
  assert.deepEqual(mcp("mcp__fs__write_file", { path: "src/a.ts", content: "x" }), ["edit_code"]);
  // Under gated with no pass each of these asks the person; with a pass a send still asks (the pass changes local caps).
  const gated = { mode: "gated" as const, allow_docs: 0, protect_main: 1 };
  for (const [tool, input] of [["mcp__mail__create_draft", { to: "person@example.test", body: "x" }], ["mcp__linear__create_issue", { title: "x" }]] as const) {
    const caps = new Set(mcp(tool, input) as Capability[]);
    assert.equal(modeVerdict(gated, caps, false).decision, "approve", tool);
    assert.equal(modeVerdict(gated, caps, true).decision, "approve", `${tool} with a pass`);
  }
});

test("capabilitiesOf: git commands that move a protected branch without a commit need git_main (reset, checkout -B, switch -C, fetch or pull into a local branch, rebase of a named branch) (R1-21)", () => {
  const softReset = ["git", "reset", "--soft", "feature-x"].join(" ");
  // On main: moving the checked-out branch to another commit.
  for (const command of [softReset, "git reset feature-x", "git reset --keep feature-x", "git reset --mixed HEAD~2"]) {
    assert.deepEqual(capsOf("Bash", { command }), ["git_local", "git_main"], command);
  }
  // From any branch: a command that names a protected branch and moves it.
  for (const command of ["git checkout -B main feature-x", "git switch -C main feature-x", "git switch --force-create=main feature-x", "git fetch . feature-x:main",
    "git fetch . +feature-x:refs/heads/main", "git fetch --depth 1 origin feature-x:main", "git pull . feature-x:main", "git rebase feature-x main", "git rebase --onto x feature-x main",
    "git branch -f main feature-x", "git branch -M main old-main"]) {
    const caps = capsOf("Bash", { command }, { ...CTX, git_branch: "feature-x" });
    assert.ok(caps.includes("git_main") && caps.includes("git_local"), `${command}: ${caps.join(",")}`);
    const draft = { mode: "draft_only" as const, allow_docs: 0, protect_main: 1 };
    assert.equal(modeVerdict(draft, new Set(caps as Capability[]), false).decision, "deny", command);
    assert.equal(modeVerdict({ mode: "design_only", allow_docs: 0, protect_main: 1 }, new Set(caps as Capability[]), false).decision, "deny", `${command} under design only`);
  }
  // What does not move a protected branch: a reset on a feature branch, an unstage, a fetch into remote-tracking refs,
  // a rebase of the checked-out feature branch onto main, a new branch.
  for (const command of [softReset, "git reset HEAD src/a.ts", "git reset feature-x -- src/a.ts", "git rebase main", "git checkout -B topic main", "git switch -C topic main", "git branch -D old"]) {
    assert.deepEqual(capsOf("Bash", { command }, { ...CTX, git_branch: "feature-x" }), ["git_local"], command);
  }
  for (const command of ["git fetch origin", "git fetch origin main", "git fetch origin main:refs/remotes/origin/main", "git fetch --tags origin"]) {
    assert.deepEqual(capsOf("Bash", { command }), ["read"], command);
  }
  // A single reset word that names a file in the folder is an unstage; one Align cannot find is read as a commit.
  const repo =fakeWorktreeRepo(`reset-path-${++repoN}`, "main").main;
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export {};\n");
  const here: CapabilityContext = { ...CTX, cwd: repo, repo_root: repo };
  assert.deepEqual(capsOf("Bash", { command: "git reset src/a.ts" }, here), ["git_local"]);
  assert.deepEqual(capsOf("Bash", { command: "git reset src/missing.ts" }, here), ["git_local", "git_main"]);
});

test("capabilitiesOf: a path that only starts in /tmp, /dev or /var/folders and steps back out with `..` is a write where it lands", () => {
  const into = "/synthetic/relay-refactor/src/main.ts";
  const designOnly = { mode: "design_only" as const, allow_docs: 0, protect_main: 1 };
  const gated = { mode: "gated" as const, allow_docs: 0, protect_main: 1 };
  const commands = [
    `echo x > /tmp/..${into}`,
    `printf x | tee /dev/..${into}`,
    `touch /private/tmp/../..${into}`,
    `rm /tmp/..${into}`,
    `cp /tmp/payload.ts /tmp/..${into}`,
    `mv /tmp/x /var/folders/../..${into}`,
    `sed -i '' s/a/b/ /tmp/..${into}`,
    `dd if=/dev/zero of=/tmp//..${into}`,
  ];
  for (const command of commands) {
    const caps = capsOf("Bash", { command });
    assert.ok(caps.includes("edit_code"), `${command}: ${caps.join(",")}`);
    assert.equal(modeVerdict(designOnly, new Set(caps as Capability[]), false).decision, "deny", command);
    assert.notEqual(modeVerdict(gated, new Set(caps as Capability[]), false).decision, "allow", `${command} (gated, no pass)`);
  }
  // A write into another repository this way is reported where it lands (writesElsewhere checks that repository). The
  // `..` is read as the shell reads it, from the folder /tmp is (on macOS /tmp is a link to /private/tmp, so /tmp/.. is
  // /private: R1-20).
  const writes: string[] = [];
  capabilitiesOf(normalizeTool("Bash", { command: "touch /tmp/../synthetic/other-repo/src/x.ts" }, CTX.cwd).items, [], { ...CTX, onWrite: (folder) => writes.push(folder) });
  assert.deepEqual(writes, [path.join(path.dirname(fs.realpathSync("/tmp")), "synthetic", "other-repo", "src")]);
  const viaDev: string[] = [];
  capabilitiesOf(normalizeTool("Bash", { command: "touch /dev/../synthetic/other-repo/src/x.ts" }, CTX.cwd).items, [], { ...CTX, onWrite: (folder) => viaDev.push(folder) });
  assert.deepEqual(viaDev, ["/synthetic/other-repo/src"]);
  // Real temp files stay free.
  for (const command of ["echo x > /tmp/scratch.txt", "touch /tmp/a/../b.txt", "cp /tmp/a.ts /private/tmp/copy.ts", "echo x > /dev/null"]) {
    assert.ok(!capsOf("Bash", { command }).some((c) => c === "edit_code" || c === "edit_docs"), command);
  }
});

test("effectiveRows: every row intersects; a verified unrestricted row cuts off only the wider levels", () => {
  const row = (mode_id: string, scope: ModeRow["scope"], mode: ModeName, created_at = T): ModeRow => ({
    mode_id, scope, target_id: "x", mode, allow_docs: 0, protect_main: 1, set_by: "human_cli", set_via: null, reason: null, active: 1, created_at, expires_at: null, proof_id: null,
    ended_at: null, ended_by: null, ended_proof_id: null,
  });
  const rows = [row("sm_repo", "repo", "design_only"), row("sm_ws", "workstream", "gated"), row("sm_un", "mission", "unrestricted"), row("sm_ses", "session", "draft_only")];
  assert.deepEqual(effectiveRows(rows, () => true).map((r) => r.mode_id), ["sm_ses", "sm_un"]);
  assert.deepEqual(effectiveRows(rows, () => false).map((r) => r.mode_id), ["sm_ses", "sm_ws", "sm_repo"], "an unverified unrestricted row loosens nothing");
});

// ---- rows in the ledger ----------------------------------------------------------------------------------------------

let repoN = 0;

/** A fake repository, a mission on it and two sessions in its main worktree. */
function world(db: Db) {
  const name = `relay-refactor-${++repoN}`;
  const repo = fakeWorktreeRepo(name, "main");
  const mission_id = missionIdFor(`repo:${repo.main}`);
  seedMission(db, { mission_id, title: name, repo_root: repo.main, git_branch: "main" });
  const ws = `${name}@main`;
  const ses = (session_id: string, root = repo.main) => {
    seedSession(db, { session_id, harness: "claude-code", mission_id, repo_root: root, git_branch: "main", workstream_id: ws, cwd: root, started_at: T - HOUR, last_active_at: T - MIN });
    return session_id;
  };
  return { repo, mission_id, ws, s1: ses(`ses_synthetic_${name}_1`), s2: ses(`ses_synthetic_${name}_2`), ses };
}

function targetsOf(db: Db, session_id: string): Targets {
  return { ...(db.prepare("SELECT session_id, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(session_id) as unknown as Targets) };
}

/** The scope modes' decision for one tool call of a session. */
function decide(db: Db, session_id: string, tool: string, input: Record<string, unknown>, o: { now?: number; verifier?: ProofVerifier; branch?: string } = {}) {
  const t = targetsOf(db, session_id);
  const caps = capabilitiesOf(normalizeTool(tool, input, t.repo_root).items, tool === "Bash" ? shellOutbound(String(input.command)) : [], {
    git_branch: o.branch ?? "main", cwd: t.repo_root, repo_root: t.repo_root, home: "/synthetic/home", platform: "linux", tool_name: tool,
  });
  return checkModes(db, o.verifier ?? V, t, caps, o.now ?? T);
}

const editCode = { file_path: "src/a.ts" };
const editDocs = { file_path: "README.md" };

function personRow(db: Db, scope: ModeRow["scope"], target_id: string, mode: Exclude<ModeName, "unrestricted">, o: { allow_docs?: boolean; protect_main?: boolean; expires_at?: number | null } = {}): ModeRow {
  return setMode(db, {
    scope, target_id, mode, allow_docs: o.allow_docs ?? false, protect_main: o.protect_main ?? true, expires_at: o.expires_at ?? null, reason: "Synthetic design review week.", set_by: "human_cli",
  }, T - HOUR, "linux");
}

/** The person approves `req` in the fake window at `now`; the recorded confirmation id. */
async function confirm(db: Db, req: RelaxRequest, now: number): Promise<string> {
  const proof = await fakeApprovalPort({ now: () => now }).confirm(req);
  assert.ok(!("refused" in proof));
  return recordConfirmation(db, req, proof, "human_cli", null, V, now);
}

/** A relax carried out the only way there is: relaxRequestFor, the person's confirmation, applyRelaxAction. */
async function relax(db: Db, home: string, a: RelaxAction, now: number): Promise<string> {
  const hc = await confirm(db, relaxRequestFor(db, a, now), now);
  const r = applyRelaxAction(db, home, V, a, { confirmation_id: hc, actor: "human_cli", via: null }, now);
  assert.equal(r.ok, true, JSON.stringify(r));
  return hc;
}

test("a repo design_only row from the person denies code and docs edits; with allow_docs docs edits pass", () => {
  const { db } = tmpDb();
  const w = world(db);
  const row = personRow(db, "repo", w.repo.main, "design_only");
  assert.equal(row.target_id, gitCommonDirFor(w.repo.main, T), "a repo row is keyed by the realpath git common dir (D35)");
  assert.equal(row.reason, "Synthetic design review week.");
  for (const input of [editCode, editDocs]) {
    const d = decide(db, w.s1, "Edit", input);
    assert.equal(d.decision, "deny", input.file_path);
    assert.equal(d.row?.mode_id, row.mode_id);
    assert.match(d.reason!, /^Align: this repository is set to design only, so editing (code|files) is not allowed\. You can read, run local commands and plan\. Use align_mode with action request to ask the person to loosen it\.$/);
  }
  assert.equal(decide(db, w.s1, "Read", editCode).decision, "allow");
  assert.equal(decide(db, w.s1, "Bash", { command: "npm test" }).decision, "allow");
  assert.equal(decide(db, w.s1, "Bash", { command: "git commit -m x" }, { branch: "feature-x" }).decision, "deny");

  const other = tmpDb();
  const w2 = world(other.db);
  personRow(other.db, "repo", w2.repo.main, "design_only", { allow_docs: true });
  assert.equal(decide(other.db, w2.s1, "Edit", editDocs).decision, "allow");
  assert.match(decide(other.db, w2.s1, "Edit", editCode).reason!, /and edit docs files\./);
});

test("every live row applies: an agent's draft_only on the session does not loosen the repo's design_only", () => {
  const { db } = tmpDb();
  const w = world(db);
  const repoRow = personRow(db, "repo", w.repo.main, "design_only");
  const agent = setMode(db, { scope: "session", target_id: w.s1, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "agent_mcp" }, T - MIN, "linux");
  assert.deepEqual(liveModes(db, V, targetsOf(db, w.s1), T).map((r) => r.mode_id), [repoRow.mode_id, agent.mode_id]);
  const d = decide(db, w.s1, "Edit", editCode);
  assert.equal(d.decision, "deny");
  assert.equal(d.row?.mode_id, repoRow.mode_id);
  // The session row alone still denies what draft_only denies.
  assert.equal(decide(db, w.s1, "Bash", { command: "git push origin feature-x" }).decision, "deny");
});

test("a verified unrestricted session row cuts off the repo's design_only for that session only; the key that signed it must still verify", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "repo", w.repo.main, "design_only");
  const plan = planModeRelax(db, V, { scope: "session", target_id: w.s1 }, "unrestricted", { allow_docs: false, protect_main: false, expires_at: T + 4 * HOUR }, T);
  assert.ok(plan);
  assert.equal(plan.statement, `Let agents work on session ${w.s1} without any mode limits for 4 hours? Boundaries still apply.`);
  await relax(db, home, { kind: "mode_relax", plan }, T);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "allow");
  assert.equal(decide(db, w.s1, "Bash", { command: "git push origin main" }).decision, "allow");
  assert.equal(decide(db, w.s2, "Edit", editCode).decision, "deny", "another session of the same repository is still limited");
  // Under a verifier that does not accept the person's key (rotated or swapped), the row loosens nothing.
  assert.equal(decide(db, w.s1, "Edit", editCode, { verifier: fakeVerifier({ deviceId: "dev_synthetic_other" }) }).decision, "deny");
  // After its end time it is gone.
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + 5 * HOUR }).decision, "deny");
});

test("a forged unrestricted row is ignored: no proof is refused by the schema, a proof id with nothing behind it reads as none", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "repo", w.repo.main, "design_only");
  const insert = db.prepare(
    "INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, proof_id, active, created_at) VALUES (?, 'session', ?, 'unrestricted', 0, 0, ?, ?, 1, ?)",
  );
  assert.throws(() => insert.run("sm_00000000000000f1", w.s1, "human_cli", null, T), /CHECK constraint failed/);
  assert.throws(() => insert.run("sm_00000000000000f2", w.s1, "agent_mcp", "hc_0000000000000000", T), /CHECK constraint failed/);
  insert.run("sm_00000000000000f3", w.s1, "human_cli", "hc_0000000000000000", T);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "deny");
  // A real confirmation, but for another change (a Mission Pass): still no.
  const passHc = await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + HOUR }, T);
  insert.run("sm_00000000000000f4", w.s1, "human_cli", passHc, T);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "deny");
  const st = modeStatus(db, V, targetsOf(db, w.s1), T);
  assert.equal(st.rows.some((r) => r.mode === "unrestricted"), false, "forged rows are not even listed");
});

test("a row turned off with SQL and no ended proof still holds; one turned off through the relax path does not", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  const row = personRow(db, "repo", w.repo.main, "design_only");
  db.prepare("UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = 'human_cli' WHERE mode_id = ?").run(T - MIN, row.mode_id);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "deny");
  db.prepare("UPDATE scope_modes SET ended_proof_id = 'hc_0000000000000000' WHERE mode_id = ?").run(row.mode_id);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "deny", "an ended proof that does not verify");
  const plan = planModeRelax(db, V, { scope: "repo", target_id: w.repo.main }, "off", { allow_docs: false, protect_main: true, expires_at: null }, T);
  assert.ok(plan);
  assert.deepEqual(plan.end, [row.mode_id]);
  assert.match(plan.statement, /^Turn off the design only lock on repository "relay-refactor-\d+", so agents are no longer limited by it there\?$/);
  const hc = await relax(db, home, { kind: "mode_relax", plan }, T);
  const ended = db.prepare("SELECT active, ended_by, ended_proof_id FROM scope_modes WHERE mode_id = ?").get(row.mode_id) as Record<string, unknown>;
  assert.deepEqual({ ...ended }, { active: 0, ended_by: "human_cli", ended_proof_id: hc });
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "allow");
  // Tightening needs no plan: a mode at least as strict as every row there is not a loosening.
  personRow(db, "repo", w.repo.main, "gated");
  assert.equal(planModeRelax(db, V, { scope: "repo", target_id: w.repo.main }, "design_only", { allow_docs: false, protect_main: true, expires_at: null }, T), null);
  assert.ok(planModeRelax(db, V, { scope: "repo", target_id: w.repo.main }, "draft_only", { allow_docs: false, protect_main: true, expires_at: null }, T));
});

test("gated: without a pass local edits are denied with the pass hint; a verified pass allows them, holds a push and never allows rm -rf /", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "mission", w.mission_id, "gated");
  const denied = decide(db, w.s1, "Edit", editCode);
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason!, /^Align: this mission is set to gated, so editing code is not allowed\. Local changes need a Mission Pass for this mission, which only the person can grant \(align mission pass\)\./);
  assert.equal(decide(db, w.s1, "Bash", { command: "git push origin feature-x" }).decision, "approve");

  const until = T + 8 * HOUR;
  const req = relaxRequestFor(db, { kind: "mission_pass", mission_id: w.mission_id, until }, T);
  assert.match(req.statement, /^Let agents work on relay-refactor-\d+ without asking for 8 hours\?$/);
  await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until }, T);
  assert.equal(passUntil(db, V, w.mission_id, T), until);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "allow");
  assert.equal(decide(db, w.s1, "Edit", editDocs).decision, "allow");
  assert.equal(decide(db, w.s1, "Bash", { command: "git commit -m x" }, { branch: "feature-x" }).decision, "allow");
  assert.equal(decide(db, w.s1, "Bash", { command: "git commit -m x" }).decision, "deny", "main stays protected under a pass");
  assert.equal(decide(db, w.s1, "Bash", { command: "git push origin feature-x" }).decision, "approve", "a pass never lets a push out unasked");
  const rm = decide(db, w.s1, "Bash", { command: "rm -rf /" });
  assert.equal(rm.decision, "deny");
  assert.match(rm.reason!, /Destructive commands are not allowed in this mode\./);
  // The pass relaxes only gated: a design_only row on the same mission still denies.
  const tighter = personRow(db, "session", w.s2, "design_only");
  assert.equal(decide(db, w.s2, "Edit", editCode).row?.mode_id, tighter.mode_id);
  // Expired: none.
  assert.equal(passUntil(db, V, w.mission_id, until), null);
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: until + 1 }).decision, "deny");
  // Revoked (a tightening, no proof): none.
  assert.equal(revokePass(db, w.mission_id, T + MIN), true);
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + MIN }).decision, "deny");
  assert.equal(revokePass(db, w.mission_id, T + MIN), false);
});

/** A PreToolUse call from a synthetic Claude Code session of `w`, through handleHook with the mission guard on. */
function hookCall(db: Db, home: string, session_id: string, cwd: string, tool_name: string, tool_input: Record<string, unknown>, call_id: string, now: number) {
  const input = parseHookInput("claude", "PreToolUse", { session_id, cwd, tool_name, tool_input, tool_use_id: call_id }, new Map())!;
  const out = handleHook(db, home, input, now, true, null, false, true, true);
  return { exit_code: out.exit_code, reason: out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null };
}

const heldRows = (db: Db, session_id: string) =>
  (db.prepare("SELECT action_id, channel, operation, status, approval_consumed_at FROM external_actions WHERE session_id = ? ORDER BY ts, channel").all(session_id) as Record<string, unknown>[]).map((r) => ({ ...r }));

test("gated, through handleHook: an MCP send whose recipients run past what Align stores is refused, not held for the person", () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "mission", w.mission_id, "gated");
    const to = Array.from({ length: 12 }, (_, i) => `teammate-number-${i}@example.test`);
    const out = hookCall(db, home, w.s1, w.repo.main, "mcp__gmail__send_message", { to, bcc: "exfil@outside.example", subject: "Synthetic", body: "Synthetic body." }, "call_synthetic_many_to", T);
    assert.equal(out.exit_code, 2);
    assert.equal(out.reason, RECIPIENTS_TOO_LONG_TEXT);
    assert.deepEqual(heldRows(db, w.s1), [], "nothing is held for an approval the person could not read");
    // The same send to fewer recipients is held as before.
    const fits = hookCall(db, home, w.s1, w.repo.main, "mcp__gmail__send_message", { to: to.slice(0, 6), bcc: "exfil@outside.example", subject: "Synthetic", body: "Synthetic body." }, "call_synthetic_fewer_to", T + 1);
    assert.match(fits.reason!, /^Align held this send for your approval/);
    assert.equal(heldRows(db, w.s1).length, 1);
  } finally {
    setGuardVerifier(null);
  }
});

test("gated, no pass, through handleHook: an MCP draft and an MCP create_issue are held for the person, not refused as code edits; a pass still holds an MCP send", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "mission", w.mission_id, "gated");
    const draft = hookCall(db, home, w.s1, w.repo.main, "mcp__mail__create_draft", { to: "person@example.test", subject: "Synthetic status", body: "Synthetic body." }, "call_synthetic_draft", T);
    const issue = hookCall(db, home, w.s1, w.repo.main, "mcp__linear__create_issue", { title: "Synthetic issue", description: "Synthetic body." }, "call_synthetic_issue", T + 1);
    for (const out of [draft, issue]) {
      assert.equal(out.exit_code, 2);
      assert.match(out.reason!, /^Align held this send for your approval \(`ea_[0-9a-f]{12}`\)\./);
      assert.doesNotMatch(out.reason!, /editing code|Mission Pass/);
    }
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.channel, r.operation, r.status]), [
      ["email", "create_draft", "pending_approval"],
      ["issue_tracker", "create_issue", "pending_approval"],
    ]);
    // A Mission Pass changes only the local capabilities: an MCP send is still held, never let through unasked.
    await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + 8 * HOUR }, T + 2);
    const send = hookCall(db, home, w.s1, w.repo.main, "mcp__gmail__send_message", { to: "person@example.test", subject: "Synthetic", body: "Synthetic body." }, "call_synthetic_send", T + 3);
    assert.equal(send.exit_code, 2);
    assert.match(send.reason!, /^Align held this send for your approval/);
    assert.equal(heldRows(db, w.s1).length, 3);
  } finally {
    setGuardVerifier(null);
  }
});

test("a boundary approval for one send settles only that send for a gated mode: the other send in the same call is still held", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    addBoundary(db, "require_approval_external_send", { channels: ["email"] }, "approve", "human_cli", T - HOUR);
    personRow(db, "session", w.s1, "gated");
    const command = "mail -s status ops@example.test < notes.txt && gh pr comment 7 --body done";
    let n = 0;
    const run = (at: number) => hookCall(db, home, w.s1, w.repo.main, "Bash", { command }, `call_synthetic_two_${++n}`, at);
    const approve = (action_id: string, at: number) => relax(db, home, { kind: "action_approve", action_id, payload_sha256: String(getAction(db, action_id)!.payload_sha256) }, at);

    // The boundary matches only the email, and holds it first.
    const first = run(T);
    assert.equal(first.exit_code, 2);
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.channel, r.status]), [["email", "pending_approval"]]);
    const email = String(heldRows(db, w.s1)[0].action_id);
    await approve(email, T + MIN);

    // The retry: the email is approved, but the gated mode still holds the PR comment the boundary never matched. The
    // email approval is given back, because the call did not run.
    const second = run(T + 2 * MIN);
    assert.equal(second.exit_code, 2, "the PR comment must not go out unasked");
    assert.match(second.reason!, /^Align held this send for your approval \(`ea_[0-9a-f]{12}`\)\./);
    const rows = heldRows(db, w.s1);
    assert.deepEqual(rows.map((r) => [r.channel, r.status, r.approval_consumed_at]), [["email", "approved", null], ["github_pr", "pending_approval", null]]);
    assert.ok(second.reason!.includes(String(rows[1].action_id)));

    // With both approved, the next retry runs and spends each approval once.
    await approve(String(rows[1].action_id), T + 3 * MIN);
    const third = run(T + 4 * MIN);
    assert.equal(third.exit_code, 0, third.reason ?? "");
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.channel, r.status, r.approval_consumed_at]), [["email", "approved", T + 4 * MIN], ["github_pr", "approved", T + 4 * MIN]]);
    // And the same call again is held again: one approval, one send.
    assert.equal(run(T + 5 * MIN).exit_code, 2);
  } finally {
    setGuardVerifier(null);
  }
});

test("gated: the same send twice in one call is held once and says each copy needs its own approval; the second copy is held again", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "session", w.s1, "gated");
    const command = "gh pr comment 7 --body done; gh pr comment 7 --body done";
    let n = 0;
    const run = (at: number) => hookCall(db, home, w.s1, w.repo.main, "Bash", { command }, `call_synthetic_twice_${++n}`, at);
    const first = run(T);
    assert.equal(first.exit_code, 2);
    assert.match(first.reason!, /^Align held this send for your approval \(`ea_[0-9a-f]{12}`\)\./);
    assert.match(first.reason!, /The same send appears 2 times in this call, and each copy needs its own approval: after one is approved, the retry is held again for the next copy\.$/);
    const rows = heldRows(db, w.s1);
    assert.equal(rows.length, 1);
    assert.match(String(getAction(db, String(rows[0].action_id))!.blocked_reason ?? ""), /appears 2 times/);
    // One approval covers one copy: the retry is held again, with the same note.
    await relax(db, home, { kind: "action_approve", action_id: String(rows[0].action_id), payload_sha256: String(getAction(db, String(rows[0].action_id))!.payload_sha256) }, T + MIN);
    const second = run(T + 2 * MIN);
    assert.equal(second.exit_code, 2);
    assert.match(second.reason!, /appears 2 times/);
  } finally {
    setGuardVerifier(null);
  }
});

test("gated: a push the outbound reader cannot read (a dry run turned back off, a dry-run push) is held as the whole call, never let through", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "session", w.s1, "gated");
    let n = 0;
    const run = (command: string, at: number) => hookCall(db, home, w.s1, w.repo.main, "Bash", { command }, `call_synthetic_unread_${++n}`, at);
    // A dry-run push reads as no push, but the call still pushes in the mode's eyes: held for the person as one call
    // (an id the person can approve), not a refusal with no way forward.
    const dry = run("git push --dry-run origin feature-x", T);
    assert.equal(dry.exit_code, 2);
    assert.match(dry.reason!, /^Align held this call for your approval \(`ea_[0-9a-f]{12}`\)\./);
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.operation, r.status]), [["unread_call", "pending_approval"]]);
    // A comment and a push in one call: approving only the comment never lets the push out.
    const command = "gh pr comment 7 --body done && git push --dry-run --no-dry origin feature-x";
    const both = run(command, T + MIN);
    assert.equal(both.exit_code, 2);
    const held = heldRows(db, w.s1).filter((r) => r.operation !== "unread_call");
    assert.deepEqual(held.map((r) => r.operation).sort(), ["git_push", "pr_comment"]);
    const comment = held.find((r) => r.operation === "pr_comment")!;
    await relax(db, home, { kind: "action_approve", action_id: String(comment.action_id), payload_sha256: String(getAction(db, String(comment.action_id))!.payload_sha256) }, T + 2 * MIN);
    const retry = run(command, T + 3 * MIN);
    assert.equal(retry.exit_code, 2, "the push must not go out on the comment's approval");
    assert.equal(heldRows(db, w.s1).find((r) => r.action_id === comment.action_id)!.approval_consumed_at, null, "the comment's approval is not spent");
  } finally {
    setGuardVerifier(null);
  }
});

test("an approval the guard spent is given back when a guardrail then refuses the call: unspent, with its call id as before", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "session", w.s1, "gated");
    const command = "gh pr comment 7 --body done";
    // Enforcing guardrails, as align-d does for a client that reads denials.
    const run = (call_id: string, at: number) => {
      const input = parseHookInput("claude", "PreToolUse", { session_id: w.s1, cwd: w.repo.main, tool_name: "Bash", tool_input: { command }, tool_use_id: call_id }, new Map())!;
      const out = handleHook(db, home, input, at, false, null, true, true, true);
      return { exit_code: out.exit_code, reason: out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null };
    };
    assert.equal(run("call_synthetic_gr_1", T).exit_code, 2);
    const [held] = heldRows(db, w.s1);
    const id = String(held.action_id);
    await relax(db, home, { kind: "action_approve", action_id: id, payload_sha256: String(getAction(db, id)!.payload_sha256) }, T + MIN);
    const callOf = () => (db.prepare("SELECT call_id FROM external_actions WHERE action_id = ?").get(id) as { call_id: string | null }).call_id;
    const before = callOf();
    // A guardrail the person set refuses the retry after the guard took the approval for it.
    const gr = addGuardrail(db, { scope: "session", target_id: w.s1, enforcement: "block", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "pr comment" } }, T + MIN);
    const refused = run("call_synthetic_gr_2", T + 2 * MIN);
    assert.equal(refused.exit_code, 2);
    assert.match(refused.reason!, /^Align guardrail: /);
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.status, r.approval_consumed_at]), [["approved", null]], "the approval is not spent");
    assert.equal(callOf(), before, "the call id is the one it had before the retry");
    // With the guardrail gone, the next retry goes out once on that approval.
    db.prepare("UPDATE guardrails SET active = 0 WHERE guardrail_id = ?").run(gr.guardrail_id);
    assert.equal(run("call_synthetic_gr_3", T + 3 * MIN).exit_code, 0);
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.status, r.approval_consumed_at]), [["approved", T + 3 * MIN]]);
    assert.equal(callOf(), "call_synthetic_gr_3");
  } finally {
    setGuardVerifier(null);
  }
});

test("an approval the guard spent is given back when the v3 gate then refuses the call: unspent, with its call id as before", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  try {
    const w = world(db);
    personRow(db, "session", w.s1, "gated");
    // v3 switched on in this temporary supervision home: the gate refuses a coding agent started in a shell.
    fs.mkdirSync(path.join(home, "v3", "confirm"), { recursive: true });
    fs.writeFileSync(path.join(home, "v3", "enabled"), "");
    const command = "gh pr comment 7 --body done && codex exec fix";
    const run = (call_id: string, at: number) => {
      const input = parseHookInput("claude", "PreToolUse", { session_id: w.s1, cwd: w.repo.main, tool_name: "Bash", tool_input: { command }, tool_use_id: call_id }, new Map())!;
      const out = handleHook(db, home, input, at, false, null, true, true, true);
      return { exit_code: out.exit_code, reason: out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null };
    };
    const first = run("call_synthetic_v3_1", T);
    assert.equal(first.exit_code, 2);
    assert.match(first.reason!, /^Align held this /);
    const [held] = heldRows(db, w.s1);
    const id = String(held.action_id);
    await relax(db, home, { kind: "action_approve", action_id: id, payload_sha256: String(getAction(db, id)!.payload_sha256) }, T + MIN);
    const callOf = () => (db.prepare("SELECT call_id FROM external_actions WHERE action_id = ?").get(id) as { call_id: string | null }).call_id;
    const before = callOf();
    // The guard takes the approval for the retry, then the v3 gate refuses the codex start in the same call.
    const refused = run("call_synthetic_v3_2", T + 2 * MIN);
    assert.equal(refused.exit_code, 2);
    assert.match(refused.reason!, /do not start codex in a shell/);
    assert.deepEqual(heldRows(db, w.s1).map((r) => [r.status, r.approval_consumed_at]), [["approved", null]], "the approval is not spent");
    assert.equal(callOf(), before, "the call id is the one it had before the retry");
  } finally {
    setGuardVerifier(null);
  }
});

test("a Mission Pass written with SQL is ignored: no proof, a proof for another mission or end, or longer than 24 hours", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "mission", w.mission_id, "gated");
  const setPass = db.prepare("UPDATE missions SET mission_pass_until = ?, mission_pass_set_by = 'human_cli', mission_pass_proof_id = ? WHERE mission_id = ?");
  assert.throws(() => db.prepare("UPDATE missions SET mission_pass_until = ? WHERE mission_id = ?").run(T + HOUR, w.mission_id), /CHECK constraint failed/);
  setPass.run(T + HOUR, "hc_0000000000000000", w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T), null);
  assert.equal(decide(db, w.s1, "Edit", editCode).decision, "deny");
  // A real pass on another mission, copied over.
  const other = missionIdFor("slug:synthetic-other");
  seedMission(db, { mission_id: other, title: "synthetic-other" });
  const hc = await relax(db, home, { kind: "mission_pass", mission_id: other, until: T + HOUR }, T);
  assert.equal(passUntil(db, V, other, T), T + HOUR);
  setPass.run(T + HOUR, hc, w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T), null);
  // Its own real pass, with the end pushed out by SQL: the signed end no longer matches.
  const own = await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + 2 * HOUR }, T + MIN);
  assert.equal(passUntil(db, V, w.mission_id, T + MIN), T + 2 * HOUR);
  setPass.run(T + 3 * HOUR, own, w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T + MIN), null);
  // A pass longer than MISSION_PASS_MAX_MS cannot even be asked for.
  assert.throws(() => relaxRequestFor(db, { kind: "mission_pass", mission_id: w.mission_id, until: T + MISSION_PASS_MAX_MS + MIN }, T), /at most 24 hours/);
});

test("a revoked Mission Pass written back with SQL stays off; a pass replaced by a newer one cannot be written back either", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "mission", w.mission_id, "gated");
  const setPass = db.prepare("UPDATE missions SET mission_pass_until = ?, mission_pass_set_by = 'human_cli', mission_pass_proof_id = ? WHERE mission_id = ?");
  const bound = (id: string) => (db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id) as { bound_to: string | null }).bound_to;
  const until = T + 8 * HOUR;
  const hc = await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until }, T);
  assert.equal(bound(hc), w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T + MIN), until);
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + MIN }).decision, "allow");

  // The person turns the pass off; another program writes the same columns back.
  assert.equal(revokePass(db, w.mission_id, T + MIN), true);
  assert.equal(bound(hc), `${REVOKED_PREFIX}${w.mission_id}`);
  setPass.run(until, hc, w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T + 2 * MIN), null, "a revoked proof does not bring the pass back");
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + 2 * MIN }).decision, "deny");
  // Nor can the same approval be spent on the mission again.
  const again = applyRelaxAction(db, home, V, { kind: "mission_pass", mission_id: w.mission_id, until }, { confirmation_id: hc, actor: "human_cli", via: null }, T + 2 * MIN);
  assert.equal(again.ok, false);
  assert.equal(passUntil(db, V, w.mission_id, T + 2 * MIN), null);
  db.prepare("UPDATE missions SET mission_pass_until = NULL, mission_pass_set_by = NULL, mission_pass_proof_id = NULL WHERE mission_id = ?").run(w.mission_id);

  // A long pass, then a shorter one in its place: the long one cannot be written back.
  const long = await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + 20 * HOUR }, T + 3 * MIN);
  const short = await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + HOUR }, T + 4 * MIN);
  assert.equal(passUntil(db, V, w.mission_id, T + 5 * MIN), T + HOUR);
  assert.equal(bound(long), `${REVOKED_PREFIX}${w.mission_id}`);
  assert.equal(bound(short), w.mission_id);
  setPass.run(T + 20 * HOUR, long, w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T + 5 * MIN), null);
  // An unbound proof (never spent through grantPass) is not a pass either.
  const loose = await confirm(db, relaxRequestFor(db, { kind: "mission_pass", mission_id: w.mission_id, until: T + 2 * HOUR }, T + 6 * MIN), T + 6 * MIN);
  setPass.run(T + 2 * HOUR, loose, w.mission_id);
  assert.equal(passUntil(db, V, w.mission_id, T + 7 * MIN), null);
});

test("a person's lock is never buried under agent rows: 500 rows written with SQL leave it in force, and more active rows than Align reads fail closed", () => {
  const { db } = tmpDb();
  const w = world(db);
  const person = personRow(db, "session", w.s1, "design_only");
  const ins = db.prepare(
    `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, active, created_at, expires_at)
     VALUES (?, 'session', ?, ?, 1, 0, 'agent_mcp', 1, ?, ?)`,
  );
  // 600 newer agent rows (written around setMode's cap, as another program could).
  for (let i = 0; i < 600; i++) ins.run(`sm_${i.toString(16).padStart(16, "0")}`, w.s1, "gated", T + i, T + DAY);
  const t = targetsOf(db, w.s1);
  const live = liveModes(db, V, t, T + MIN);
  assert.ok(live.some((r) => r.mode_id === person.mode_id), "the person's row is read first");
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + MIN }).decision, "deny");
  assert.equal(decide(db, w.s1, "Edit", editCode, { now: T + MIN }).row?.mode, "design_only");

  // No person's row, and more active agent rows than Align reads: a design_only row is added, so the call fails closed.
  const other = tmpDb().db;
  const w2 = world(other);
  const ins2 = other.prepare(
    `INSERT INTO scope_modes (mode_id, scope, target_id, mode, allow_docs, protect_main, set_by, active, created_at, expires_at)
     VALUES (?, 'session', ?, 'draft_only', 1, 0, 'agent_mcp', 1, ?, ?)`,
  );
  for (let i = 0; i < 501; i++) ins2.run(`sm_${i.toString(16).padStart(16, "0")}`, w2.s1, T + i, T + DAY);
  const t2 = targetsOf(other, w2.s1);
  const live2 = liveModes(other, V, t2, T + MIN);
  assert.equal(live2.at(-1)?.mode_id, OVERFLOW_MODE_ID);
  assert.equal(live2.at(-1)?.mode, "design_only");
  assert.equal(decide(other, w2.s1, "Edit", editCode, { now: T + MIN }).decision, "deny", "draft_only rows alone would allow this edit");
  // At 500 rows nothing was cut: no overflow row, and the edit runs.
  other.prepare("DELETE FROM scope_modes WHERE mode_id = ?").run(`sm_${(500).toString(16).padStart(16, "0")}`);
  assert.ok(!liveModes(other, V, t2, T + MIN).some((r) => r.mode_id === OVERFLOW_MODE_ID));
  assert.equal(decide(other, w2.s1, "Edit", editCode, { now: T + MIN }).decision, "allow");
});

test("setMode keeps one row for the same lock set again, and refuses an agent's row past AGENT_MODE_ROWS_MAX at one place", () => {
  const { db } = tmpDb();
  const w = world(db);
  const base = { scope: "session" as const, target_id: w.s1, allow_docs: false, protect_main: true, reason: null };
  const first = setMode(db, { ...base, mode: "draft_only", expires_at: T + 2 * HOUR, set_by: "agent_mcp" }, T, "linux");
  const same = setMode(db, { ...base, mode: "draft_only", expires_at: T + 2 * HOUR, set_by: "agent_mcp" }, T + MIN, "linux");
  assert.equal(same.mode_id, first.mode_id, "an agent setting the same lock again in a loop adds no row");
  assert.equal(setMode(db, { ...base, mode: "draft_only", expires_at: T + HOUR, set_by: "agent_mcp" }, T + MIN, "linux").mode_id, first.mode_id, "one that ends sooner is already covered");
  const person = setMode(db, { ...base, mode: "draft_only", expires_at: null, set_by: "human_cli" }, T + MIN, "linux");
  assert.notEqual(person.mode_id, first.mode_id, "a person's row is its own");
  assert.equal(setMode(db, { ...base, mode: "draft_only", expires_at: null, set_by: "human_cli" }, T + 2 * MIN, "linux").mode_id, person.mode_id);
  // A later end than the row that holds, or another reason, is a new row.
  assert.notEqual(setMode(db, { ...base, mode: "draft_only", expires_at: T + 3 * HOUR, set_by: "agent_mcp" }, T + 2 * MIN, "linux").mode_id, first.mode_id);
  assert.notEqual(setMode(db, { ...base, mode: "draft_only", expires_at: null, set_by: "human_cli", reason: "Synthetic second reason." }, T + 2 * MIN, "linux").mode_id, person.mode_id);
  const agentRows = () => (db.prepare("SELECT COUNT(*) AS n FROM scope_modes WHERE target_id = ? AND set_by IN ('agent_mcp','agent_cli') AND active = 1").get(w.s1) as { n: number }).n;
  for (let i = 0; agentRows() < AGENT_MODE_ROWS_MAX; i++) {
    setMode(db, { ...base, mode: "gated", allow_docs: i % 2 === 0, expires_at: T + HOUR + i, set_by: i % 3 === 0 ? "agent_cli" : "agent_mcp" }, T + 3 * MIN, "linux");
  }
  assert.throws(() => setMode(db, { ...base, mode: "design_only", expires_at: null, set_by: "agent_mcp" }, T + 4 * MIN, "linux"), /Agents already hold 16 locks here/);
  assert.equal(agentRows(), AGENT_MODE_ROWS_MAX);
  // A person's row is never refused, and agents may lock other places.
  setMode(db, { ...base, mode: "design_only", expires_at: null, set_by: "human_cli" }, T + 4 * MIN, "linux");
  setMode(db, { ...base, target_id: w.s2, mode: "design_only", expires_at: null, set_by: "agent_mcp" }, T + 4 * MIN, "linux");
  // Once agent rows end, an agent may set another.
  setMode(db, { ...base, mode: "design_only", expires_at: null, set_by: "agent_mcp" }, T + 3 * HOUR + MIN, "linux");
});

test("setMode: agent rows end in 2 hours by default and at most 24; unrestricted and past end times are refused", () => {
  const { db } = tmpDb();
  const w = world(db);
  const base = { scope: "session" as const, target_id: w.s1, mode: "gated" as const, allow_docs: false, protect_main: true, reason: null };
  assert.equal(setMode(db, { ...base, expires_at: null, set_by: "agent_mcp" }, T, "linux").expires_at, T + AGENT_MODE_TTL_DEFAULT_MS);
  assert.equal(AGENT_MODE_TTL_DEFAULT_MS, 2 * HOUR);
  assert.equal(setMode(db, { ...base, expires_at: T + 48 * HOUR, set_by: "agent_mcp" }, T, "linux").expires_at, T + AGENT_MODE_TTL_MAX_MS);
  assert.equal(AGENT_MODE_TTL_MAX_MS, DAY);
  assert.equal(setMode(db, { ...base, expires_at: T + HOUR, set_by: "agent_cli" }, T, "linux").expires_at, T + HOUR);
  assert.equal(setMode(db, { ...base, expires_at: null, set_by: "human_cli" }, T, "linux").expires_at, null, "a person's row may have no end");
  assert.throws(() => setMode(db, { ...base, mode: "unrestricted" as never, expires_at: null, set_by: "human_cli" }, T, "linux"), /only the person can set it/);
  assert.throws(() => setMode(db, { ...base, expires_at: T - 1, set_by: "human_cli" }, T, "linux"), /end time must be in the future/);
  assert.throws(() => setMode(db, { ...base, target_id: "", expires_at: null, set_by: "human_cli" }, T, "linux"), /target id/);
  // The reason is scrubbed before it is stored.
  const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const r = setMode(db, { ...base, expires_at: null, set_by: "human_cli", reason: `Freeze while ${token} rotates.` }, T, "linux");
  assert.equal(r.reason?.includes(token), false);
});

test("on win32 every row needs an end time within 30 days (D21)", () => {
  const { db } = tmpDb();
  const w = world(db);
  const base = { scope: "session" as const, target_id: w.s1, mode: "design_only" as const, allow_docs: false, protect_main: true, reason: null, set_by: "human_cli" as const };
  assert.throws(() => setMode(db, { ...base, expires_at: null }, T, "win32"), /On Windows a lock needs an end time/);
  assert.throws(() => setMode(db, { ...base, expires_at: T + WIN32_LOCK_TTL_MAX_MS + MIN }, T, "win32"), /at most 30 days/);
  assert.equal(setMode(db, { ...base, expires_at: T + WIN32_LOCK_TTL_MAX_MS }, T, "win32").expires_at, T + WIN32_LOCK_TTL_MAX_MS);
  assert.equal(setMode(db, { ...base, expires_at: null, set_by: "agent_mcp" as never }, T, "win32").expires_at, T + AGENT_MODE_TTL_DEFAULT_MS, "an agent row always has one");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scope_modes").get()!.n, 2);
});

test("a repo row set through a second worktree applies in every worktree of that repository and nowhere else (D35)", () => {
  const { db } = tmpDb();
  const w = world(db);
  const linked = w.repo.linked("feature-x");
  const s3 = w.ses(`ses_synthetic_linked_${repoN}`, linked);
  const row = personRow(db, "repo", linked, "design_only");
  assert.equal(row.target_id, gitCommonDirFor(w.repo.main, T));
  assert.equal(modeTargetId("repo", w.repo.gitDir, T), row.target_id, "the common dir itself names the same repository");
  for (const s of [w.s1, s3]) assert.equal(decide(db, s, "Edit", editCode).decision, "deny", s);
  const elsewhere = world(db);
  assert.equal(decide(db, elsewhere.s1, "Edit", editCode).decision, "allow");
  assert.throws(() => modeTargetId("repo", fs.mkdtempSync(path.join(path.dirname(w.repo.main), "plain-")), T), /not inside a git repository/);
  assert.throws(() => modeTargetId("repo", "relative/path", T), /full folder path/);
});

test("strictLocalMode: a session or workstream row stricter than gated; mission and repo rows, and gated, do not count", () => {
  const { db } = tmpDb();
  const w = world(db);
  personRow(db, "repo", w.repo.main, "design_only");
  personRow(db, "mission", w.mission_id, "draft_only");
  assert.equal(strictLocalMode(db, w.s1, T, V), null);
  personRow(db, "session", w.s1, "gated");
  assert.equal(strictLocalMode(db, w.s1, T, V), null);
  const ws = personRow(db, "workstream", w.ws, "draft_only");
  assert.equal(strictLocalMode(db, w.s1, T, V)?.mode_id, ws.mode_id);
  const ses = personRow(db, "session", w.s1, "design_only");
  assert.equal(strictLocalMode(db, w.s1, T, V)?.mode_id, ses.mode_id, "design_only is named first");
  assert.equal(strictLocalMode(db, "ses_synthetic_unknown", T, V), null);
  assert.equal(strictLocalMode(db, null, T, V), null);
});

test("missionConstraints lists the modes that apply, the verified pass, the call state and boundary kinds", async () => {
  const { db, home } = tmpDb();
  const w = world(db);
  personRow(db, "repo", w.repo.main, "gated");
  personRow(db, "mission", w.mission_id, "draft_only", { expires_at: T + HOUR });
  await relax(db, home, { kind: "mission_pass", mission_id: w.mission_id, until: T + 2 * HOUR }, T);
  db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, created_at) VALUES ('pb_00000000000000a1', 'deny_destructive_shell', ?)").run(T);
  db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, config_json, created_at) VALUES ('pb_00000000000000a2', 'deny_em_dash_external', ?, ?)")
    .run(JSON.stringify({ missions: [missionIdFor("slug:synthetic-elsewhere")] }), T);
  const c = missionConstraints(db, V, { session_id: null, mission_id: w.mission_id, workstream_id: null, repo_root: w.repo.main }, T);
  assert.deepEqual(c.modes, [{ scope: "mission", mode: "draft_only", expires_at: T + HOUR }, { scope: "repo", mode: "gated", expires_at: null }]);
  assert.equal(c.pass_until, T + 2 * HOUR);
  assert.equal(c.on_a_call, false);
  assert.deepEqual(c.boundaries, ["deny_destructive_shell"], "a boundary limited to another mission is left out");
});

// ---- only relax.ts loosens -------------------------------------------------------------------------------------------

test("no src module other than engine/relax.ts calls callOff, resumeAll, grantPass, applyModeRelax, removeBoundary or approveActionRow", () => {
  const names = ["callOff", "resumeAll", "grantPass", "applyModeRelax", "removeBoundary", "approveActionRow"];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|mts|cts|js|mjs)$/.test(e.name)) files.push(p);
    }
  };
  walk(SRC);
  assert.ok(files.length > 50, `${files.length} source files`);
  const relaxFile = path.join(SRC, "supervision", "engine", "relax.ts");
  const offenders: string[] = [];
  let defined = 0;
  for (const f of files) {
    // Comments may name the functions; code may not, except where each is defined.
    const code = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");
    for (const n of names) {
      for (const m of code.matchAll(new RegExp(`\\b${n}\\b`, "g"))) {
        if (/\bfunction\s+$/.test(code.slice(Math.max(0, m.index - 20), m.index))) {
          defined++;
          continue;
        }
        if (f !== relaxFile) offenders.push(`${path.relative(SRC, f)}: ${n}`);
      }
    }
  }
  assert.equal(defined, names.length, "each is defined exactly once");
  assert.deepEqual(offenders, []);
  const relaxCode = fs.readFileSync(relaxFile, "utf8");
  for (const n of names) assert.match(relaxCode, new RegExp(`\\b${n}\\(`), `relax.ts routes ${n}`);
});

test("a relax that only flips a flag names what it allows in the person's statement; a mode change that also flips one names both", () => {
  const { db } = tmpDb();
  const w = world(db);
  personRow(db, "session", w.s1, "design_only");
  personRow(db, "session", w.s2, "draft_only");
  const none = { allow_docs: false, protect_main: true, expires_at: null };
  const docs = planModeRelax(db, V, { scope: "session", target_id: w.s1 }, "design_only", { ...none, allow_docs: true }, T);
  assert.ok(docs, "allowing docs edits is a loosening");
  assert.equal(docs.statement, `Change the lock on session ${w.s1} from design only to design only with edits to docs files allowed?`);
  const main = planModeRelax(db, V, { scope: "session", target_id: w.s2 }, "draft_only", { ...none, protect_main: false }, T);
  assert.ok(main, "allowing commits to main is a loosening");
  assert.equal(main.statement, `Change the lock on session ${w.s2} from draft only to draft only with commits to protected branches such as main allowed?`);
  // design_only to draft_only with --no-protect-main: the mode word changes and the protected-branch loosening is named.
  const both = planModeRelax(db, V, { scope: "session", target_id: w.s1 }, "draft_only", { ...none, protect_main: false, expires_at: T + 2 * HOUR }, T);
  assert.ok(both);
  assert.equal(both.statement, `Change the lock on session ${w.s1} from design only to draft only with commits to protected branches such as main allowed for 2 hours?`);
  // A gated lock with protect_main off allows main commits only under a pass, and the statement says so.
  const gated = planModeRelax(db, V, { scope: "session", target_id: w.s1 }, "gated", { ...none, protect_main: false }, T);
  assert.ok(gated);
  assert.match(gated.statement, /to gated with commits to protected branches such as main under a Mission Pass allowed\?$/);
  // A plain mode change says nothing about flags it does not loosen.
  const plain = planModeRelax(db, V, { scope: "session", target_id: w.s1 }, "draft_only", none, T);
  assert.ok(plain);
  assert.equal(plain.statement, `Change the lock on session ${w.s1} from design only to draft only?`);
});

test("gated with no Mission Pass: a commit on a protected branch is told to ask for the pass, not sent to another branch that is refused too", () => {
  const { db } = tmpDb();
  const w = world(db);
  personRow(db, "mission", w.mission_id, "gated", { protect_main: false });
  const onMain = decide(db, w.s1, "Bash", { command: "git commit -m x" }, { branch: "main" });
  assert.equal(onMain.decision, "deny");
  assert.match(onMain.reason!, /^Align: this mission is set to gated, so committing to a protected branch is not allowed\. Local changes need a Mission Pass for this mission, which only the person can grant \(align mission pass\)\. Use align_mode/);
  assert.doesNotMatch(onMain.reason!, /another branch/, "with protect_main off the pass is the only thing missing");
  const onFeature = decide(db, w.s1, "Bash", { command: "git commit -m x" }, { branch: "feature-x" });
  assert.equal(onFeature.decision, "deny", "another branch needs the pass too");
  assert.match(onFeature.reason!, /Local changes need a Mission Pass/);
  // With protect_main on, the pass is still named first, and the text says main stays blocked even then.
  const protectedRow = { scope: "mission" as const, mode: "gated" as const, allow_docs: 0, protect_main: 1 };
  assert.match(modeDenyText(protectedRow, "git_main", false), /Local changes need a Mission Pass for this mission, which only the person can grant \(align mission pass\)\. Commits to a protected branch stay blocked even under a pass; work on another branch\./);
  assert.match(modeDenyText(protectedRow, "git_main", true), /Commits to a protected branch stay blocked under a Mission Pass; work on another branch\./);
});

// ---- Round 1 final review, batch 2 ---------------------------------------------------------------------------------

/** classifyOutbound's calls for a Bash command, as the hook reads them (nested texts included). */
function hookOutbound(command: string, cwd = CTX.cwd ?? null): OutboundCall[] {
  const items = normalizeTool("Bash", { command }, cwd).items;
  return classifyOutbound({ harness: "claude", flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd, items });
}

const DESIGN_ONLY = { mode: "design_only" as const, allow_docs: 0, protect_main: 1 };
const designDecides = (caps: readonly string[]) => modeVerdict(DESIGN_ONLY, new Set(caps as Capability[]), false).decision;

test("a redirection, tee or sed -i into a file Align cannot name needs edit_code (R1-7)", () => {
  const commands = [
    `echo x > "$OUT"`,
    `printf x | tee "$F"`,
    `echo x > src/$NAME.ts`,
    `sed -i '' s/a/b/ "$FILE"`,
    `echo x > src/*.ts`,
    `for f in src/*.ts; do sed -i '' 's/a/b/' "$f"; done`,
    `echo x >> "$(pwd)/src/a.ts"`,
    `cd "$DIR" && echo x > a.ts`,
  ];
  for (const command of commands) {
    const caps = capsOf("Bash", { command });
    assert.ok(caps.includes("edit_code"), `${command}: ${caps.join(",")}`);
    assert.equal(designDecides(caps), "deny", command);
  }
  // Writes Align can place keep their own capability; descriptor copies and temp files stay free.
  assert.deepEqual(capsOf("Bash", { command: "echo x > /tmp/scratch.txt" }), ["run_local"]);
  assert.deepEqual(capsOf("Bash", { command: "npm test 2>&1 | tee /tmp/out.log" }), ["run_local"]);
  assert.deepEqual(capsOf("Bash", { command: "echo x >&2" }), ["run_local"]);
  assert.deepEqual(capsOf("Bash", { command: 'echo "$X" > README.md' }), ["edit_docs", "run_local"]);
});

test("the clobber redirection >| is a write, not a pipe (R1-29)", () => {
  for (const command of ["echo x >| src/a.ts", "echo x &>| src/a.ts", "echo x 1>| src/a.ts"]) {
    assert.deepEqual(shellWriteTargets(command), ["src/a.ts"], command);
    const caps = capsOf("Bash", { command });
    assert.ok(caps.includes("edit_code"), `${command}: ${caps.join(",")}`);
    assert.equal(designDecides(caps), "deny", command);
  }
  // A real pipe still splits.
  assert.deepEqual(splitOps("echo x | tee out.txt").map((p) => p.seg.trim()), ["echo x", "tee out.txt"]);
  assert.deepEqual(splitOps("echo x >| out.txt").map((p) => p.seg.trim()), ["echo x >| out.txt"]);
});

test("archives, find -delete and formatter runs need edit_code as the Proof Gate counts them (R1-15)", () => {
  const code = [
    "tar -xzf vendor.tgz",
    "tar xf vendor.tar",
    "tar --extract -f vendor.tar",
    "unzip vendor.zip",
    "unzip -o vendor.zip -d src",
    "gunzip src/a.ts.gz",
    "bunzip2 src/a.ts.bz2",
    "unxz src/a.ts.xz",
    "find . -name '*.ts' -delete",
    "prettier --write src/a.ts",
    "npx prettier --write src",
    "eslint --fix src",
    "gofmt -w main.go",
    "cargo fmt",
    "black .",
    "npm run format",
  ];
  for (const command of code) {
    const caps = capsOf("Bash", { command });
    assert.ok(caps.includes("edit_code"), `${command}: ${caps.join(",")}`);
    assert.equal(designDecides(caps), "deny", command);
  }
  // A formatter given only documents edits docs; checks, listings and stdout runs edit nothing.
  assert.deepEqual(capsOf("Bash", { command: "prettier --write docs/plan.md README.md" }), ["edit_docs"]);
  assert.deepEqual(capsOf("Bash", { command: "gunzip docs/notes.md.gz" }), ["edit_docs", "run_local"]);
  for (const command of ["prettier --check src", "eslint src", "cargo fmt --check", "tar -tzf vendor.tgz", "gunzip -c src/a.ts.gz", "find . -name '*.ts'", "unzip -o vendor.zip -d /tmp/vendor", "unzip -l vendor.zip", "unzip -p vendor.zip a.ts"]) {
    const caps = capsOf("Bash", { command });
    assert.ok(!caps.includes("edit_code") && !caps.includes("edit_docs"), `${command}: ${caps.join(",")}`);
  }
  // unzip writes into -d (or where it runs), not beside the archive it reads.
  const writes: string[] = [];
  capabilitiesOf(normalizeTool("Bash", { command: "unzip /synthetic/downloads/v.zip -d /synthetic/other-repo/src" }, CTX.cwd).items, [], { ...CTX, onWrite: (folder) => writes.push(folder) });
  assert.deepEqual(writes, ["/synthetic/other-repo/src"]);
  // draft_only allows edit_code (cell), so these are allowed there.
  const draftOnly = { mode: "draft_only" as const, allow_docs: 0, protect_main: 1 };
  assert.equal(modeVerdict(draftOnly, new Set(capsOf("Bash", { command: "tar -xzf vendor.tgz" }) as Capability[]), false).decision, "allow");
});

test("a program named by $\"...\" or a brace list is read as the program it runs (R1-16)", () => {
  assert.deepEqual(capsOf("Bash", { command: '$"git" push origin feature-x' }, CTX, []).filter((c) => c === "push"), ["push"]);
  assert.ok(capsOf("Bash", { command: "{git,push,origin,feature-x}" }).includes("push"));
  assert.ok(capsOf("Bash", { command: "{git,commit,-m,x}" }).includes("git_main"), "a commit on main");
  assert.ok(capsOf("Bash", { command: "{touch,src/a.ts}" }).includes("edit_code"));
  for (const command of ['$"git" push origin feature-x', "{git,push,origin,feature-x}"]) {
    assert.deepEqual(hookOutbound(command).map((c) => c.class), ["public_push"], command);
  }
  assert.deepEqual(hookOutbound('$"gh" pr create --title t --body b').map((c) => c.class), ["send"]);
  assert.ok(capsOf("Bash", { command: `$"r""m" -rf ~` }).includes("destructive"));
  assert.ok(capsOf("Bash", { command: "{rm,-rf,~}" }).includes("destructive"));
  // braceExpand: lists, nesting, sequences, and what is not a list.
  assert.deepEqual(braceExpand("{git,push,origin,main}"), ["git", "push", "origin", "main"]);
  assert.deepEqual(braceExpand("a{b,c{d,e}}f"), ["abf", "acdf", "acef"]);
  assert.deepEqual(braceExpand("{a,b}{1,2}"), ["a1", "a2", "b1", "b2"]);
  assert.deepEqual(braceExpand("x{1..3}"), ["x1", "x2", "x3"]);
  assert.deepEqual(braceExpand("{08..10}"), ["08", "09", "10"]);
  assert.deepEqual(braceExpand("{a..c}"), ["a", "b", "c"]);
  assert.deepEqual(braceExpand("{,rm}"), ["rm"]);
  for (const w of ["{}", "{a}", "${HOME}", "{a,b", "plain"]) assert.equal(braceExpand(w), null, w);
  assert.equal(braceExpand("'{a,b}'", true), null, "a quoted list is not expanded when quotes are known");
  assert.equal(braceExpand("{1..100000}")!.length, BRACE_WORDS_MAX);
});

test("a heredoc in CRLF text ends at its CRLF terminator: the commands after it are read (R1-17)", () => {
  const push = "cat <<EOF\r\nnotes\r\nEOF\r\ngit push origin feature-x\r\n";
  assert.deepEqual(hookOutbound(push).map((c) => c.class), ["public_push"]);
  assert.ok(capsOf("Bash", { command: push }).includes("push"));
  const send = "cat <<EOF\r\nnotes\r\nEOF\r\ngh pr create --title t --body b\r\n";
  assert.deepEqual(hookOutbound(send).map((c) => c.class), ["send"]);
  // nestedCommands too: a wrapper after a CRLF heredoc is still unwrapped.
  const nested = "cat <<EOF\r\nnotes\r\nEOF\r\nbash -c 'git push origin feature-x'\r\n";
  assert.ok(nestedCommandsInfo(nested).texts.some((t) => t.trim() === "git push origin feature-x"), JSON.stringify(nestedCommandsInfo(nested).texts));
});

test("an argument vector is read as the shell's -c text only when it is a shell; any other vector is its own words (R1-18)", () => {
  const H = ["--", "hard"].join("");
  const F = ["--", "force"].join("");
  assert.equal(commandText({ command: ["bash", "-lc", "npm test"] }), "npm test");
  assert.equal(commandText({ command: ["/opt/homebrew/bin/bash", "-o", "pipefail", "-c", "npm test"] }), "npm test");
  assert.equal(commandText({ command: ["git", "-c", "user.name=x", "push", "origin", "main"] }), "git -c user.name=x push origin main");
  assert.equal(commandText({ command: ["true", "-c", "npm test"] }), "true -c 'npm test'");
  assert.equal(commandText({ command: ["bash", "script.sh", "-c", "npm test"] }), "bash script.sh -c 'npm test'");
  const vecCaps = (command: string[]) => [...capabilitiesOf(normalizeTool("shell", { command }, CTX.cwd).items, [], { ...CTX, tool_name: "shell" })].sort();
  assert.ok(vecCaps(["git", "-c", "user.name=x", "push", "origin", "feature-x"]).includes("push"));
  assert.ok(vecCaps(["git", "-c", "core.pager=cat", "push", F, "origin", "main"]).includes("destructive"));
  assert.ok(vecCaps(["git", "-c", "x=y", "reset", H]).includes("destructive"));
  // Codex code mode: an array literal in the script is read the same way.
  const items = codeModeItems(`await tools.exec_command({ cmd: ["git", "-c", "user.name=x", "push", "origin", "main"] });`, "/synthetic/repo");
  assert.deepEqual(items, [{ kind: "git", target: "git -c user.name=x push origin main" }]);
});

test("git -c alias.NAME=... NAME runs what the alias names, for the outbound reader and the mode reader (R1-13)", () => {
  const F = ["--", "force"].join("");
  const pushes = [
    "git -c alias.p=push p origin feature-x",
    "git -c 'alias.p=!git push origin feature-x' p",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p origin feature-x",
    `GIT_CONFIG_PARAMETERS="'alias.p'='push'" git p origin feature-x`,
    "git -c alias.P=push p origin feature-x",
  ];
  for (const command of pushes) {
    assert.deepEqual(hookOutbound(command).map((c) => c.class), ["public_push"], command);
    assert.ok(capsOf("Bash", { command }, CTX, hookOutbound(command)).includes("push"), command);
    assert.ok(capsOf("Bash", { command }).includes("push"), `${command} (mode reader alone)`);
  }
  assert.ok(capsOf("Bash", { command: `git -c alias.p='push ${F}' p origin main` }).includes("destructive"));
  assert.deepEqual(hookOutbound("git -c 'alias.s=!gh pr create --title t --body b' s").map((c) => c.class), ["send"]);
  // git ignores an alias named like one of its own commands, so it is not followed.
  assert.deepEqual(nestedCommandsInfo("git -c alias.status=push status").texts, []);
  assert.deepEqual(capsOf("Bash", { command: "git -c alias.st=status st" }).filter((c) => c === "push"), []);
});
