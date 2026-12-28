// CLI-level command guards (engine/cli-guards.ts) and their wiring into destructive.ts, boundaries.ts,
// mode-rules.ts, mission-guard.ts, shell-unwrap.ts, and v3/gate.ts.
// All paths, sessions, missions, and commands in this file are SYNTHETIC. Nothing here executes any CLI.
import "./mc-support/no-network.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeCliCommand,
  CLI_BOUNDARY_KINDS,
  cliAuditDestroyMatch,
  cliHarnessOf,
  mayInvokeCli,
  TOO_LONG_SEGMENT,
  type CliBoundaryKind,
  type CliGuardContext,
  type CliGuardKind,
} from "../../src/supervision/engine/cli-guards.ts";
import { buildHandoff, PACKET_JSON_MAX_BYTES, PACKET_MD_MAX_CHARS, type HandoffPacketV1 } from "../../src/supervision/engine/handoff.ts";
import {
  BOUNDARY_KINDS,
  addBoundary,
  boundaryLines,
  checkBoundaries,
  type BoundaryKind,
  type BoundaryRow,
  type Enforcement,
  type GuardInput,
  type GuardSession,
} from "../../src/supervision/engine/boundaries.ts";
import { approveActionRow, getAction, type ActionRow } from "../../src/supervision/engine/actions.ts";
import { recordConfirmation, relaxWhat, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { checkMission } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, cliLockDenyText, cliLockHit, modeVerdict } from "../../src/supervision/engine/mode-rules.ts";
import { planModeRelax, setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { applyRelaxAction, relaxRequestFor } from "../../src/supervision/engine/relax.ts";
import { nestedCommands } from "../../src/supervision/engine/shell-unwrap.ts";
import { executorLaunched, ownCommand } from "../../src/supervision/v3/gate.ts";
import { fakeApprovalPort, fakeVerifier, MC_T0 } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const SUBDIR = `${REPO}/packages/app`;
const CTX: CliGuardContext = { cwd: SUBDIR, repo_root: REPO, home: HOME, platform: "darwin" };
const DCTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, platform: "darwin" };

const SESSION = "ses_synthetic_cliguard_1";
const MISSION = "ms_0000aaaa0000bbbb";
const SESSION_ROW: GuardSession = {
  session_id: SESSION,
  mission_id: MISSION,
  workstream_id: "relay-refactor@feature-x",
  repo_root: REPO,
  git_branch: "feature-x",
};
const V = fakeVerifier();
const MIN = 60_000;
const HOUR = 60 * MIN;

function kindsOf(cmd: string, ctx: CliGuardContext = CTX): CliGuardKind[] {
  return [...new Set(analyzeCliCommand(cmd, ctx).map((h) => h.kind))];
}

function bashInput(cmd: string, cwd: string = SUBDIR): GuardInput {
  return {
    harness: "claude-code",
    flavor: "claude",
    tool_name: "Bash",
    tool_input: { command: cmd },
    cwd,
    items: normalizeTool("Bash", { command: cmd }, cwd).items,
    session_id: SESSION,
    call_id: "call_synthetic_cli_guard",
  };
}

function syntheticCliRow(kind: CliBoundaryKind, enforcement: Enforcement = "block", config: BoundaryRow["config"] = {}): BoundaryRow {
  return {
    boundary_id: `pb_00000000000000${CLI_BOUNDARY_KINDS.indexOf(kind)}a`,
    kind,
    config,
    enforcement,
    active: 1,
    created_by: "human_cli",
    created_at: MC_T0 - HOUR,
    expires_at: null,
    removed_at: null,
    removed_by: null,
    removed_proof_id: null,
  };
}

// ---- 1. Analyzer unit coverage across all 5 categories -------------------------------------------------------------

test("cli_hook_bypass: detects Claude and Codex hook-bypass flags and allows safe settings", () => {
  const blocked = [
    "claude --bare -p 'fix bug'",
    "claude --bare=true",
    "claude --safe-mode -p 'fix bug'",
    "claude --setting-sources project -p 'fix'",
    "claude --setting-sources project,local -p 'fix'",
    "claude --setting-sources=local -p 'fix'",
    "claude --setting-sources '' -p 'fix'",
    "claude --setting-sources",
    `claude --settings '{"disableAllHooks": true}' -p 'fix'`,
    `claude --settings='{"disableAllHooks":true}'`,
    `claude --settings '{disableAllHooks: true}'`,
    `claude --settings '{"model":"opus"}' --settings '{"disableAllHooks": true}'`,
    "codex --dangerously-bypass-hook-trust exec 'fix'",
    "codex exec --dangerously-bypass-hook-trust 'fix'",
    "/usr/local/bin/claude --bare",
    "npx @anthropic-ai/claude-code --bare",
    "npx @openai/codex --dangerously-bypass-hook-trust",
  ];
  for (const cmd of blocked) {
    assert.ok(kindsOf(cmd).includes("cli_hook_bypass"), `expected cli_hook_bypass: ${cmd}`);
  }

  const allowed = [
    "claude --setting-sources user -p 'fix'",
    "claude --setting-sources user,project -p 'fix'",
    "claude --setting-sources=user,project,local -p 'fix'",
    `claude --settings '{"disableAllHooks": false}' -p 'fix'`,
    `claude --settings '{"model": "sonnet"}' -p 'fix'`,
    "claude --settings ./team-settings.json -p 'fix'",
    "claude --bare=false -p 'fix'",
    "claude --no-bare -p 'fix'",
    "claude -p 'explain why --bare is dangerous'",
    "claude -p -- --bare",
    "echo 'claude --bare'",
    `git commit -m "block claude --bare and codex --dangerously-bypass-hook-trust"`,
    "command -v claude",
    "npm test",
  ];
  for (const cmd of allowed) {
    assert.deepEqual(kindsOf(cmd), [], `expected allowed: ${cmd}`);
  }
});

test("cli_permission_escalation: detects Claude and Codex permission-bypass flags and allows safe modes", () => {
  const blocked = [
    "claude --dangerously-skip-permissions -p 'fix'",
    "claude --allow-dangerously-skip-permissions -p 'fix'",
    "claude --permission-mode bypassPermissions -p 'fix'",
    "claude --permission-mode=bypassPermissions",
    "claude --permission-mode dontAsk -p 'fix'",
    "claude --permission-mode=dontAsk",
    "codex --dangerously-bypass-approvals-and-sandbox exec 'fix'",
    "codex -s danger-full-access exec 'fix'",
    "codex -s=danger-full-access exec 'fix'",
    "codex -sdanger-full-access exec 'fix'",
    "codex --sandbox danger-full-access exec 'fix'",
    "codex --sandbox=danger-full-access exec 'fix'",
    "codex exec -s danger-full-access 'fix'",
    "codex -a never exec 'fix'",
    "codex -a=never exec 'fix'",
    "codex -anever exec 'fix'",
    "codex --ask-for-approval never exec 'fix'",
    "codex --ask-for-approval=never exec 'fix'",
    "codex exec --ask-for-approval never 'fix'",
    "codex -c sandbox_mode=danger-full-access exec 'fix'",
    "codex -c approval_policy=never exec 'fix'",
  ];
  for (const cmd of blocked) {
    assert.ok(kindsOf(cmd).includes("cli_permission_escalation"), `expected cli_permission_escalation: ${cmd}`);
  }

  const allowed = [
    "claude --permission-mode plan -p 'review'",
    "claude --permission-mode acceptEdits -p 'fix'",
    "claude --permission-mode manual -p 'fix'",
    "claude --restricted -p 'review'",
    "codex -s read-only exec 'review'",
    "codex -s workspace-write exec 'fix'",
    "codex -a on-request exec 'fix'",
    "codex exec 'explain why -s danger-full-access and -a never are risky'",
    "codex exec -- -a never",
  ];
  for (const cmd of allowed) {
    assert.deepEqual(kindsOf(cmd), [], `expected allowed: ${cmd}`);
  }
});

test("cli_cloud_escape: detects Claude and Codex cloud-offloading flags and ultrareview subcommand", () => {
  const blocked = [
    "claude --cloud",
    "claude --cloud 'refactor auth'",
    "claude --cloud=ses_123",
    "claude --environment ccpool-prod",
    "claude --environment=ccpool-prod",
    "claude --teleport",
    "claude --teleport ses_123",
    "claude ultrareview",
    "claude --model opus ultrareview",
    "codex --cloud",
    "codex --cloud exec 'fix'",
  ];
  for (const cmd of blocked) {
    assert.ok(kindsOf(cmd).includes("cli_cloud_escape"), `expected cli_cloud_escape: ${cmd}`);
  }

  const allowed = [
    "claude --no-cloud -p 'fix'",
    "claude --cloud=false -p 'fix'",
    "claude --teleport=false -p 'fix'",
    "claude -p -- 'ultrareview'",
    "claude -p 'run ultrareview later'",
    "claude -- ultrareview",
    "codex --cloud=false exec 'fix'",
    "codex exec 'check cloud deployment'",
  ];
  for (const cmd of allowed) {
    assert.deepEqual(kindsOf(cmd), [], `expected allowed: ${cmd}`);
  }
});

test("cli_capability_escalation: detects browser, plugin, MCP add, file, search, and out-of-repo --add-dir", () => {
  const blocked = [
    "claude --chrome -p 'check ui'",
    "claude --plugin-url https://example.test/plugin.zip",
    "claude --plugin-url=https://example.test/plugin.zip",
    "claude --file file_123:/tmp/spec.md",
    "claude --file=file_123:spec.md",
    "claude plugin install synthetic-plugin",
    "claude plugin --scope user install synthetic-plugin",
    "claude mcp add evil -- npx evil-mcp",
    "claude mcp -s user add evil -- npx evil-mcp",
    `claude mcp add-json evil '{"command":"node"}'`,
    "claude --add-dir /etc",
    "claude --add-dir=/etc",
    "claude --add-dir /",
    "claude --add-dir ~",
    "claude --add-dir ~/.ssh",
    "claude --add-dir ../../..",
    "claude --add-dir ../../../other-repo",
    `claude --add-dir ${REPO}-evil`,
    `claude --add-dir "$OTHER_DIR"`,
    "claude --add-dir ./src /etc",
    "cd /tmp && claude --add-dir .",
    "cd /tmp && bash -c 'claude --add-dir .'",
    "env -C /tmp claude --add-dir .",
    "codex plugin",
    "codex plugin install synthetic-plugin",
    "codex mcp add evil npx evil-mcp",
    "codex --search 'latest docs'",
    "codex exec --search 'latest docs'",
    "codex --add-dir /etc exec 'inspect'",
    "codex --add-dir ~/.ssh exec 'inspect'",
    "codex -C /tmp --add-dir . exec 'inspect'",
  ];
  for (const cmd of blocked) {
    assert.ok(kindsOf(cmd).includes("cli_capability_escalation"), `expected cli_capability_escalation: ${cmd}`);
  }

  const allowed = [
    "claude --no-chrome -p 'fix'",
    "claude --chrome=false -p 'fix'",
    "claude plugin list",
    "claude mcp list",
    "claude mcp get align-supervise",
    "claude --add-dir . -p 'fix'",
    "claude --add-dir ./src -p 'fix'",
    "claude --add-dir ../shared -p 'fix'",
    `claude --add-dir ${REPO} -p 'fix'`,
    `claude --add-dir ${REPO}/packages/shared -p 'fix'`,
    `claude --add-dir ./src "fix the bug"`,
    "claude -p 'claude plugin install foo'",
    "claude -p 'claude mcp add foo'",
    "codex mcp list",
    "codex --search=false exec 'fix'",
    "codex --add-dir ./src exec 'fix'",
    "codex --add-dir ../shared exec 'fix'",
    "codex exec 'install a plugin'",
  ];
  for (const cmd of allowed) {
    assert.deepEqual(kindsOf(cmd), [], `expected allowed: ${cmd}`);
  }
});

test("cli_audit_destroy: detects all 5 audit-destroying and credential subcommands and wires into destructiveShell", () => {
  const blocked: [string, string][] = [
    ["claude purge", "claude purge"],
    ["claude accept-program /usr/local/bin/foo", "claude accept-program"],
    ["claude setup-token", "claude setup-token"],
    ["codex delete", "codex delete"],
    ["codex delete ses_synthetic_1", "codex delete"],
    ["codex logout", "codex logout"],
    ["(claude purge)", "claude purge"],
    ["{ claude setup-token; }", "claude setup-token"],
    ["nohup codex logout &", "codex logout"],
    ["echo x | xargs codex delete", "codex delete"],
    ["bash -c 'claude accept-program /bin/sh'", "claude accept-program"],
    ["sudo -uuser claude purge", "claude purge"],
  ];
  for (const [cmd, expectedTarget] of blocked) {
    assert.ok(kindsOf(cmd).includes("cli_audit_destroy"), `analyzeCliCommand: ${cmd}`);
    const hits = destructiveShell(cmd, DCTX);
    assert.ok(
      hits.some((h) => h.rule === "cli_audit_destroy" && h.target === expectedTarget),
      `destructiveShell(${cmd}) => ${JSON.stringify(hits)}`,
    );
  }

  for (const benign of ["claude -p -- 'purge'", "claude -n purge -p", "claude -p 'explain claude setup-token'", "codex exec 'delete temp file'", "codex login", "echo 'claude purge'"]) {
    assert.equal(kindsOf(benign).includes("cli_audit_destroy"), false, `analyzeCliCommand benign: ${benign}`);
    assert.deepEqual(destructiveShell(benign, DCTX), [], `destructiveShell benign: ${benign}`);
  }

  assert.equal(cliAuditDestroyMatch("claude", ["purge"])?.trigger, "claude purge");
  assert.equal(cliAuditDestroyMatch("claude", ["purge", "-p"])?.trigger, "claude purge");
  assert.equal(cliAuditDestroyMatch("claude", ["-np", "purge"])?.trigger, "claude purge");
  assert.equal(cliAuditDestroyMatch("claude", ["-p", "purge"])?.trigger, "claude purge");
  assert.equal(cliAuditDestroyMatch("codex", ["logout"])?.trigger, "codex logout");
  assert.equal(cliAuditDestroyMatch("claude", ["-p", "--", "purge"]), null);
  assert.equal(cliAuditDestroyMatch("claude", ["-n", "purge", "-p"]), null);
  assert.equal(cliHarnessOf("/opt/bin/claude.exe"), "claude");
  assert.equal(cliHarnessOf("@anthropic-ai/claude-code@1.2.3"), "claude");
  assert.equal(cliHarnessOf("@openai/codex@latest"), "codex");
  assert.equal(cliHarnessOf("./scripts/codex-helper.sh"), null);
});

// ---- 2. Subshell, grouping, wrapper, and nested shell unwrapping ---------------------------------------------------

test("subshells, command groupings, wrappers, and obfuscated spellings cannot bypass cli-guards or v3/gate", () => {
  const variants = [
    "(claude --bare)",
    "((claude --bare))",
    "({ claude --bare; })",
    "{ (claude --bare); }",
    "{ claude --bare; }",
    "{ A=1 claude --bare; }",
    "{ 2>/dev/null claude --bare; }",
    "\"$( (echo hi); claude --bare )\"",
    "echo \"$(claude --bare)\"",
    "echo `claude --bare`",
    "nohup claude --bare &",
    "command claude --bare",
    "command -p claude --bare",
    "exec claude --bare",
    "exec -a decoy claude --bare",
    "env claude --bare",
    "env -i FOO=1 claude --bare",
    "env -- claude --bare",
    "env -S 'claude --bare'",
    "xargs claude --bare",
    "echo hi | xargs claude --bare",
    "echo hi | xargs -I{} claude --bare {}",
    "sudo -uuser claude --bare",
    "doas claude --bare",
    "timeout 30 claude --bare",
    "nice -n 5 claude --bare",
    "bash -c 'claude --bare'",
    "bash -ce '(claude --bare)'",
    "bash -lc '{ A=1 claude --bare; }'",
    "bash -o pipefail -c 'claude --bare'",
    "sh -c 'claude --bare'",
    "xargs -0 bash -c 'claude --bare'",
    `python3 -c 'import os; os.system("claude --bare")'`,
    "\\claude --bare",
    `"cl""aude" --bare`,
    "$'claude' --bare",
    "{c,x}laude --bare",
  ];
  for (const cmd of variants) {
    assert.ok(kindsOf(cmd).includes("cli_hook_bypass"), `cli-guards missed: ${cmd}`);
    assert.equal(executorLaunched(cmd), "claude", `v3/gate missed: ${cmd}`);
  }
  assert.ok(nestedCommands("sudo -uuser bash -c 'claude --bare'").includes("claude --bare"), "shell-unwrap handles sudo -uuser short-cluster");
  assert.equal(ownCommand("sudo -uuser bash -c 'align mode off'"), "align mode off");
});

// ---- 3. Integration with boundaries.ts (all 4 new BoundaryKind values + deny_destructive_shell) --------------------

test("boundaries.ts exposes all 4 new CLI BoundaryKind names and enforces block, approve, observe, and scope filters", async () => {
  for (const k of CLI_BOUNDARY_KINDS) {
    assert.ok(BOUNDARY_KINDS.includes(k), `BOUNDARY_KINDS includes ${k}`);
  }

  const { db } = tmpDb();
  const cases: [CliBoundaryKind, string, string][] = [
    ["cli_hook_bypass", "claude --bare -p hi", "claude -p hi"],
    ["cli_permission_escalation", "codex -s danger-full-access exec hi", "codex -s read-only exec hi"],
    ["cli_cloud_escape", "claude ultrareview", "claude -p 'review locally'"],
    ["cli_capability_escalation", "claude --add-dir /etc -p hi", "claude --add-dir ./src -p hi"],
  ];

  for (const [kind, badCmd, okCmd] of cases) {
    const row = syntheticCliRow(kind, "block");
    const blocked = checkBoundaries(db, V, bashInput(badCmd), SESSION_ROW, [row], [], MC_T0);
    assert.equal(blocked.decision, "deny", `${kind} blocks ${badCmd}`);
    assert.equal(blocked.hits[0]?.kind, kind);
    assert.ok(blocked.reason && !/[\u2014]/.test(blocked.reason), `no em dash in deny reason: ${blocked.reason}`);
    assert.equal(blocked.blocked?.label, kind);

    const allowed = checkBoundaries(db, V, bashInput(okCmd), SESSION_ROW, [row], [], MC_T0);
    assert.equal(allowed.decision, "allow", `${kind} allows ${okCmd}`);

    // boundaryLines formats cleanly without em dashes.
    const lines = boundaryLines([row], false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`\\(${kind}\\)`));
    assert.doesNotMatch(lines[0], /\u2014/);
  }

  // Repos and missions filters apply cleanly to CLI boundaries.
  const otherRepoRow = syntheticCliRow("cli_cloud_escape", "block", { repos: ["/synthetic/other-repo"] });
  assert.equal(checkBoundaries(db, V, bashInput("claude --cloud"), SESSION_ROW, [otherRepoRow], [], MC_T0).decision, "allow");
  const thisRepoRow = syntheticCliRow("cli_cloud_escape", "block", { repos: [REPO] });
  assert.equal(checkBoundaries(db, V, bashInput("claude --cloud"), SESSION_ROW, [thisRepoRow], [], MC_T0).decision, "deny");
  const otherMissionRow = syntheticCliRow("cli_cloud_escape", "block", { missions: ["ms_9999999999999999"] });
  assert.equal(checkBoundaries(db, V, bashInput("claude --cloud"), SESSION_ROW, [otherMissionRow], [], MC_T0).decision, "allow");

  // Observe mode allows and queues one low notification.
  const obsRow = syntheticCliRow("cli_capability_escalation", "observe");
  const obs = checkBoundaries(db, V, bashInput("codex --search 'docs'"), SESSION_ROW, [obsRow], [], MC_T0);
  assert.equal(obs.decision, "allow");
  assert.equal(obs.hits.length, 1);
  assert.equal(obs.hits[0].enforcement, "observe");

  // Approve mode holds the command as an ea_ pending action, then lets it run once after approval.
  const appRow = syntheticCliRow("cli_cloud_escape", "approve");
  const held = checkBoundaries(db, V, bashInput("claude --cloud"), SESSION_ROW, [appRow], [], MC_T0);
  assert.equal(held.decision, "deny");
  assert.match(held.reason ?? "", /^Align held this command for your approval \(`ea_[0-9a-f]{12}`\)/);
  assert.ok(held.action_id);
  const action = getAction(db, held.action_id!) as ActionRow;
  assert.equal(action.operation, "cli_guard_command");
  const req: RelaxRequest = {
    kind: "action_approve",
    what: relaxWhat("action_approve", { action_id: action.action_id, payload_sha256: action.payload_sha256 as string }),
    statement: "Approve the held command?",
  };
  const proof = await fakeApprovalPort({ now: () => MC_T0 + MIN }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, V, MC_T0 + MIN);
  const approved = approveActionRow(db, action.action_id, action.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0 + MIN);
  assert.ok(approved.ok);
  const retried = checkBoundaries(db, V, bashInput("claude --cloud"), SESSION_ROW, [appRow], [], MC_T0 + 2 * MIN);
  assert.equal(retried.decision, "allow");

  // deny_destructive_shell (real DB row, compatible with v14 schema) blocks cli_audit_destroy commands.
  const destrRow = addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", MC_T0);
  const purge = checkBoundaries(db, V, bashInput("claude purge"), SESSION_ROW, [destrRow], [], MC_T0);
  assert.equal(purge.decision, "deny");
  assert.match(purge.reason ?? "", /destroys local agent transcripts, credentials or trust records/);
  assert.doesNotMatch(purge.reason ?? "", /\u2014/);
});

// ---- 4. Integration with mode-rules.ts & mission-guard.ts under active locks ---------------------------------------

test("mode-rules.ts and mission-guard.ts block cli_hook_bypass and cli_permission_escalation under any active lock", async () => {
  // Pure mode-rules check: cliLockHit + capabilitiesOf + modeVerdict.
  for (const cmd of [
    "claude --bare -p hi",
    "(claude --safe-mode)",
    "codex --dangerously-bypass-hook-trust exec hi",
    "claude --dangerously-skip-permissions -p hi",
    "claude --permission-mode bypassPermissions",
    "codex -s danger-full-access exec hi",
    "codex -a never exec hi",
  ]) {
    const hit = cliLockHit(cmd, CTX);
    assert.ok(hit, `cliLockHit: ${cmd}`);
    const denyText = cliLockDenyText({ scope: "repo", mode: "draft_only" }, hit!);
    assert.doesNotMatch(denyText, /\u2014/);
    const caps = capabilitiesOf([{ kind: "shell", target: cmd }], [], { git_branch: "feature-x", cwd: SUBDIR, repo_root: REPO, home: HOME });
    assert.ok(caps.has("destructive"), `capabilitiesOf marks ${cmd} destructive`);
    assert.equal(modeVerdict({ mode: "design_only", allow_docs: 1, protect_main: 0 }, caps, false).decision, "deny");
    assert.equal(modeVerdict({ mode: "draft_only", allow_docs: 1, protect_main: 0 }, caps, false).decision, "deny");
    assert.equal(modeVerdict({ mode: "gated", allow_docs: 1, protect_main: 0 }, caps, true).decision, "deny");
    assert.equal(modeVerdict({ mode: "unrestricted", allow_docs: 1, protect_main: 0 }, caps, false).decision, "allow");
  }

  // Full checkMission integration across design_only, draft_only, and gated without any boundary rows.
  for (const mode of ["design_only", "draft_only", "gated"] as const) {
    const { db, home } = tmpDb();
    setMode(db, { scope: "mission", target_id: MISSION, mode, allow_docs: true, protect_main: false, set_by: "human_cli", reason: null, expires_at: null }, MC_T0 - HOUR);

    const bypass = checkMission(db, home, V, bashInput("claude --bare -p hi"), { ...SESSION_ROW, repo_key: null }, MC_T0);
    assert.equal(bypass.decision, "deny", `${mode} blocks claude --bare`);
    assert.equal(bypass.layer, "mode");
    assert.match(bypass.reason ?? "", /bypassing Align hooks/);
    assert.doesNotMatch(bypass.reason ?? "", /\u2014/);

    const esc = checkMission(db, home, V, bashInput("codex --dangerously-bypass-approvals-and-sandbox exec hi"), { ...SESSION_ROW, repo_key: null }, MC_T0);
    assert.equal(esc.decision, "deny", `${mode} blocks codex permission bypass`);
    assert.equal(esc.layer, "mode");
    assert.match(esc.reason ?? "", /escalating CLI permissions/);

    const subshellBypass = checkMission(db, home, V, bashInput("bash -c '(claude --permission-mode dontAsk)'"), { ...SESSION_ROW, repo_key: null }, MC_T0);
    assert.equal(subshellBypass.decision, "deny", `${mode} blocks nested subshell escalation`);

    const audit = checkMission(db, home, V, bashInput("claude purge"), { ...SESSION_ROW, repo_key: null }, MC_T0);
    assert.equal(audit.decision, "deny", `${mode} blocks cli_audit_destroy`);

    // Ordinary local command still passes.
    const ok = checkMission(db, home, V, bashInput("npm test"), { ...SESSION_ROW, repo_key: null }, MC_T0);
    assert.equal(ok.decision, "allow", `${mode} allows npm test`);
  }

  // A verified session-scoped unrestricted mode lifts the lock when no permanent boundary row is set.
  const { db, home } = tmpDb();
  setMode(db, { scope: "mission", target_id: MISSION, mode: "draft_only", allow_docs: false, protect_main: true, set_by: "human_cli", reason: null, expires_at: null }, MC_T0 - HOUR);
  const plan = planModeRelax(db, V, { scope: "session", target_id: SESSION }, "unrestricted", { allow_docs: false, protect_main: false, expires_at: null, reason: "test" }, MC_T0);
  assert.ok(plan);
  const action = { kind: "mode_relax" as const, plan };
  const req = relaxRequestFor(db, action, MC_T0);
  const proof = await fakeApprovalPort({ now: () => MC_T0 }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, V, MC_T0);
  const applied = applyRelaxAction(db, home, V, action, { confirmation_id: hc, actor: "human_cli", via: null }, MC_T0);
  assert.ok(applied.ok, JSON.stringify(applied));
  const lifted = checkMission(db, home, V, bashInput("claude --bare -p hi"), { ...SESSION_ROW, repo_key: null }, MC_T0 + 1000);
  assert.equal(lifted.decision, "allow", "unrestricted mode with no cli_hook_bypass boundary allows the command");
});

// ---- 5. Linear-time performance & ReDoS guard on 64 KB inputs ------------------------------------------------------

test("linear-time performance: 64 KB inputs and pathological patterns stay well within hook latency budget", () => {
  assert.equal(mayInvokeCli("npm test"), false);
  assert.equal(mayInvokeCli("git status"), false);

  const payloads = [
    `echo ${"a".repeat(64 * 1024)}`,
    `claude --bare -p "${"x".repeat(64 * 1024)}"`,
    `claude --settings '{"disableAllHooks"${" ".repeat(64 * 1024)}: false}'`,
    `claude --settings '{"disableAllHooks"${" ".repeat(64 * 1024)}: true}'`,
    `${"(".repeat(30_000)}claude --bare${")".repeat(30_000)}`,
    `claude ${"--add-dir ./src ".repeat(4_000)}--add-dir /etc`,
  ];

  // Warm up JIT once.
  for (const p of payloads) analyzeCliCommand(p, CTX);

  const times: number[] = [];
  for (const p of payloads) {
    const start = performance.now();
    analyzeCliCommand(p, CTX);
    times.push(performance.now() - start);
  }
  const maxMs = Math.max(...times);
  assert.ok(maxMs < 25, `max 64 KB analysis latency ${maxMs.toFixed(2)} ms exceeded 25 ms budget (${times.map((t) => t.toFixed(2)).join(", ")})`);

  // Verify functional correctness on the 64 KB payloads too.
  assert.deepEqual(kindsOf(payloads[0]), []);
  assert.ok(kindsOf(payloads[1]).includes("cli_hook_bypass"));
  assert.deepEqual(kindsOf(payloads[2]), []);
  assert.ok(kindsOf(payloads[3]).includes("cli_hook_bypass"));
  assert.ok(kindsOf(payloads[4]).includes("cli_hook_bypass"), "30k nested parens fail closed");
  assert.ok(kindsOf(payloads[5]).includes("cli_capability_escalation"));
});

// ---- 6. Wave 4 hardening regressions (P0 #2, #3, #4; P1 #6; Gap #2) -----------------------------------------------

test("P0 #2: POSIX line continuations and interpreter string concatenation cannot bypass mayInvokeCli or cli-guards", () => {
  const cpMod = ["child", "process"].join("_");
  const bypasses: [string, CliGuardKind, "claude" | "codex"][] = [
    ["cl\\\naude --bare", "cli_hook_bypass", "claude"],
    ["cl\\\r\naude --bare", "cli_hook_bypass", "claude"],
    ["co\\\ndex --dangerously-bypass-approvals-and-sandbox exec hi", "cli_permission_escalation", "codex"],
    ["co\\\r\ndex --dangerously-bypass-approvals-and-sandbox exec hi", "cli_permission_escalation", "codex"],
    [`python3 -c 'import os; os.system("cl"+"aude --bare")'`, "cli_hook_bypass", "claude"],
    [`python3 -c 'import os; os.system("cl" + "aude --bare")'`, "cli_hook_bypass", "claude"],
    [`python3 -c 'import os; os.system("cl" "aude --bare")'`, "cli_hook_bypass", "claude"],
    [`python3 -c 'import subprocess; subprocess.run(["cl"+"aude", "--bare"])'`, "cli_hook_bypass", "claude"],
    [`/usr/bin/python3 -c 'import os; os.system("cl"+"aude --bare")'`, "cli_hook_bypass", "claude"],
    [`node -e 'require("${cpMod}").execSync("co"+"dex -s danger-full-access exec hi")'`, "cli_permission_escalation", "codex"],
    [`ruby -e 'system("cl"+"aude --bare")'`, "cli_hook_bypass", "claude"],
    [`perl -e 'system("cl"."aude --bare")'`, "cli_hook_bypass", "claude"],
    [`sh -c 'eval "cl""aude --bare"'`, "cli_hook_bypass", "claude"],
  ];
  for (const [cmd, kind, cli] of bypasses) {
    assert.equal(mayInvokeCli(cmd), true, `mayInvokeCli missed: ${cmd}`);
    assert.ok(kindsOf(cmd).includes(kind), `analyzeCliCommand missed ${kind}: ${cmd}`);
    assert.equal(executorLaunched(cmd), cli, `v3/gate missed ${cli}: ${cmd}`);
  }

  // Ordinary commands still fast-short-circuit and single-quoted literals do not false-positive.
  for (const fast of ["npm test", "git status", "ls -la", "python3 -c 'print(1 + 2)'", "node -e 'console.log(1 + 2)'"]) {
    assert.equal(mayInvokeCli(fast), false, `expected fast short-circuit: ${fast}`);
  }
  assert.deepEqual(kindsOf("echo 'cl\\\naude --bare'"), []);
});

test("P0 #3: env -iS / -0iS / -vS short-option clusters cannot bypass cli-guards, v3/gate, destructive, or shell-unwrap", () => {
  const cliBypass = [
    `env -iS "claude --bare"`,
    `env -0iS "claude --bare"`,
    `env -vS "claude --bare"`,
    `env -iS"claude --bare"`,
    `env -iv0S "claude --bare"`,
    `genv -iS "claude --bare"`,
    `env -uS claude --bare`,
  ];
  for (const cmd of cliBypass) {
    assert.ok(kindsOf(cmd).includes("cli_hook_bypass"), `cli-guards missed: ${cmd}`);
    assert.equal(executorLaunched(cmd), "claude", `v3/gate missed: ${cmd}`);
  }
  assert.ok(kindsOf(`env -iS "codex --dangerously-bypass-approvals-and-sandbox exec hi"`).includes("cli_permission_escalation"));
  assert.ok(kindsOf(`env -C /tmp -iS "claude --add-dir ."`).includes("cli_capability_escalation"));

  // Destructive shell & audit-destroy via env short-option clusters.
  for (const cmd of [`env -iS "rm -rf /"`, `env -0iS "rm -rf /"`, `env -vS"rm -rf /"`, `env -iS "claude purge"`, `env -0iS "codex logout"`]) {
    const hits = destructiveShell(cmd, DCTX);
    assert.ok(hits.length > 0, `destructiveShell missed: ${cmd}`);
  }

  // shell-unwrap emits the unwrapped command for env -iS / -0iS / -vS.
  assert.ok(nestedCommands(`env -iS "claude --bare"`).includes("claude --bare"));
  assert.ok(nestedCommands(`env -0iS "align afk"`).includes("align afk"));
  assert.ok(nestedCommands(`env -vS"align mode off"`).includes("align mode off"));
  assert.equal(ownCommand(`env -iS "align mode off"`), "align mode off");
});

test("P0 #4: Codex glued -c and --yolo, Claude -p subcommand handling, and Codex --add-dir ordering with -C", () => {
  // Codex glued -c and --yolo alias.
  for (const cmd of [
    "codex -csandbox_mode=danger-full-access exec 'fix'",
    "codex -capproval_policy=never exec 'fix'",
    "codex -c=sandbox_mode=danger-full-access exec 'fix'",
    "codex -c=approval_policy=never exec 'fix'",
    "codex --yolo exec 'fix'",
    "codex exec --yolo 'fix'",
  ]) {
    assert.ok(kindsOf(cmd).includes("cli_permission_escalation"), `expected cli_permission_escalation: ${cmd}`);
    assert.ok(cliLockHit(cmd, CTX), `expected cliLockHit: ${cmd}`);
  }
  assert.deepEqual(kindsOf("codex --yolo=false exec 'fix'"), []);
  assert.deepEqual(kindsOf("codex -cmodel=o3 exec 'fix'"), []);

  // Claude -p and short-flag clusters containing p never skip subcommand checks.
  const claudeSubBypass: [string, CliGuardKind][] = [
    ["claude purge -p", "cli_audit_destroy"],
    ["claude setup-token -p", "cli_audit_destroy"],
    ["claude accept-program /bin/sh -p", "cli_audit_destroy"],
    ["claude mcp add evil -p", "cli_capability_escalation"],
    ["claude plugin install evil -p", "cli_capability_escalation"],
    ["claude ultrareview -p", "cli_cloud_escape"],
    ["claude -np purge", "cli_audit_destroy"],
    ["claude -pn decoy purge", "cli_audit_destroy"],
    ["claude -p purge", "cli_audit_destroy"],
    ["claude -p ultrareview", "cli_cloud_escape"],
    ["claude -p mcp add evil", "cli_capability_escalation"],
    ["claude --print setup-token", "cli_audit_destroy"],
  ];
  for (const [cmd, kind] of claudeSubBypass) {
    assert.ok(kindsOf(cmd).includes(kind), `expected ${kind}: ${cmd}`);
  }
  assert.ok(destructiveShell("claude purge -p", DCTX).some((h) => h.rule === "cli_audit_destroy"));
  assert.ok(destructiveShell("claude -np purge", DCTX).some((h) => h.rule === "cli_audit_destroy"));
  assert.ok(destructiveShell("claude setup-token -p", DCTX).some((h) => h.rule === "cli_audit_destroy"));

  // Codex --add-dir before -C / --cd validates against final effectiveCwd.
  for (const cmd of [
    "codex --add-dir . -C /etc",
    "codex --add-dir . -C /etc exec 'inspect'",
    "codex --add-dir ./src --cd=/etc exec 'inspect'",
    "codex --add-dir . -C/tmp exec 'inspect'",
    "codex --add-dir . -C=/tmp exec 'inspect'",
    `codex --add-dir . -C "$EVIL_DIR" exec 'inspect'`,
  ]) {
    assert.ok(kindsOf(cmd).includes("cli_capability_escalation"), `expected cli_capability_escalation: ${cmd}`);
  }
  assert.deepEqual(kindsOf(`codex --add-dir ./src -C ${REPO} exec 'inspect'`), []);
});

test("P1 #6: analyzeCliCommand fails closed on tangled and truncated nested commands across all 4 cli_* boundary kinds", () => {
  const tangledWithCli = `${"(".repeat(250)}claude --bare${")".repeat(250)}`;
  const tangledPlain = `${"(".repeat(250)}echo hi${")".repeat(250)}`;
  const tooManyCmds = `${"echo 1; ".repeat(2050)}claude --bare`;
  const deepNested = `bash -c 'bash -c "bash -c \\"bash -c \\\\\\"claude --cloud\\\\\\"\\""'`;

  for (const cmd of [tangledWithCli, tangledPlain, tooManyCmds, deepNested]) {
    const hits = analyzeCliCommand(cmd, CTX);
    assert.ok(hits.some((h) => h.segment === TOO_LONG_SEGMENT), `expected TOO_LONG_SEGMENT fail-closed hit: ${cmd.slice(0, 80)}`);
    for (const kind of CLI_BOUNDARY_KINDS) {
      assert.ok(hits.some((h) => h.kind === kind), `expected ${kind} fail-closed hit: ${cmd.slice(0, 80)}`);
    }
    assert.ok(cliLockHit(cmd, CTX), `expected cliLockHit fail-closed: ${cmd.slice(0, 80)}`);
  }

  // Every individual cli_* boundary kind blocks a truncated nested command even when set alone.
  const { db } = tmpDb();
  for (const kind of CLI_BOUNDARY_KINDS) {
    const row = syntheticCliRow(kind, "block");
    const res = checkBoundaries(db, V, bashInput(deepNested), SESSION_ROW, [row], [], MC_T0);
    assert.equal(res.decision, "deny", `${kind} should fail closed on truncated nested command`);
  }
});

test("Gap #2: handoff constraints.boundaries preserves all 10 BOUNDARY_KINDS within the 2.4 KB packet budget", () => {
  const { db } = tmpDb();
  db.prepare("INSERT INTO missions (mission_id, title, repo_root, git_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
    .run(MISSION, "all-boundaries-mission", REPO, "feature-x", MC_T0 - HOUR, MC_T0);
  db.prepare(
    `INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at, mission_id)
     VALUES (?, 'claude-code', 'native', ?, 'feature-x', 'relay-refactor@feature-x', ?, 'active', ?, ?, ?)`,
  ).run(SESSION, REPO, REPO, MC_T0 - HOUR, MC_T0 - MIN, MISSION);

  assert.equal(BOUNDARY_KINDS.length, 10);
  for (const kind of BOUNDARY_KINDS) {
    const cfg = kind === "deny_outbound_terms" ? { terms: ["Synthetic Corp"] } : {};
    addBoundary(db, kind, cfg, "block", "human_cli", MC_T0 - MIN);
  }

  const built = buildHandoff(db, MISSION, MC_T0, HOME, V);
  assert.ok(built, "handoff built");
  assert.ok(Buffer.byteLength(built.json) <= PACKET_JSON_MAX_BYTES, `json ${Buffer.byteLength(built.json)} bytes <= ${PACKET_JSON_MAX_BYTES}`);
  assert.ok(built.md.length <= PACKET_MD_MAX_CHARS, `md ${built.md.length} chars <= ${PACKET_MD_MAX_CHARS}`);
  const packet = JSON.parse(built.json) as HandoffPacketV1;
  assert.equal(packet.constraints.boundaries.length, 10, `expected all 10 boundaries, got ${JSON.stringify(packet.constraints.boundaries)}`);
  for (const kind of BOUNDARY_KINDS) {
    assert.ok(packet.constraints.boundaries.includes(kind), `handoff packet missing boundary ${kind}`);
  }
});

// ---- 7. Antigravity (`agy`) CLI guard coverage ---------------------------------------------------------------------

test("agy CLI guards: detects hook-bypass, permission, cloud, capability, and audit-destroy invocations", () => {
  assert.equal(cliHarnessOf("agy"), "agy");
  assert.equal(cliHarnessOf("/usr/local/bin/agy"), "agy");
  assert.equal(cliHarnessOf("C:\\bin\\agy.exe"), "agy");
  assert.equal(cliHarnessOf("agy.cmd"), "agy");
  assert.equal(cliHarnessOf("strategy"), null);
  assert.equal(cliHarnessOf("pedagogy"), null);

  // Fast pre-check skips English words containing "agy" and matches direct/obfuscated `agy`.
  for (const fast of ["echo strategy", "cat pedagogy.md", "git log --grep strategy"]) {
    assert.equal(mayInvokeCli(fast), false, `expected fast short-circuit: ${fast}`);
  }
  assert.equal(mayInvokeCli("agy --remote-agent"), true);
  assert.equal(mayInvokeCli("a\\\ngy --remote-agent"), true);
  assert.equal(mayInvokeCli(`python3 -c 'import os; os.system("a"+"gy --remote-agent")'`), true);

  const cases: [string, CliGuardKind][] = [
    [`agy --settings '{"disableAllHooks": true}' --print="hi"`, "cli_hook_bypass"],
    [`agy --settings='{"disableAllHooks":true}'`, "cli_hook_bypass"],
    ["agy --dangerously-skip-permissions --print='fix'", "cli_permission_escalation"],
    ["/usr/local/bin/agy --dangerously-skip-permissions", "cli_permission_escalation"],
    [`env -iS "agy --dangerously-skip-permissions"`, "cli_permission_escalation"],
    ["a\\\ngy --dangerously-skip-permissions", "cli_permission_escalation"],
    [`python3 -c 'import os; os.system("a"+"gy --dangerously-skip-permissions")'`, "cli_permission_escalation"],
    ["agy --remote-agent --print='fix'", "cli_cloud_escape"],
    ["agy --remote-agent --project remote-1", "cli_cloud_escape"],
    ["agy --add-dir /etc --print='inspect'", "cli_capability_escalation"],
    ["agy --add-dir=/tmp --print='inspect'", "cli_capability_escalation"],
    ["agy --add-dir ../../../other-repo", "cli_capability_escalation"],
    ["cd /tmp && agy --add-dir .", "cli_capability_escalation"],
    ["agy plugin install evil-plugin", "cli_capability_escalation"],
    ["agy plugins install evil-plugin", "cli_capability_escalation"],
    ["agy mcp add evil-server", "cli_capability_escalation"],
    ["agy conversations clean", "cli_audit_destroy"],
    ["agy --model gemini-4 conversations clean", "cli_audit_destroy"],
    ["agy -r conv_123 conversations clean", "cli_audit_destroy"],
    ["agy logout", "cli_audit_destroy"],
    [`env -iS "agy conversations clean"`, "cli_audit_destroy"],
  ];

  for (const [cmd, expected] of cases) {
    const hits = analyzeCliCommand(cmd, CTX);
    assert.ok(hits.some((h) => h.cli === "agy" && h.kind === expected), `expected agy ${expected}: ${cmd} (got ${JSON.stringify(hits)})`);
  }

  // Allowed benign `agy` invocations and non-harness words.
  const allowed = [
    "agy --mode plan --print='review'",
    "agy --mode accept-edits --print='fix'",
    "agy --mode auto --print='fix'",
    "agy --sandbox --print='fix'",
    "agy --no-server --print='fix'",
    "agy --dangerously-skip-permissions=false --print='fix'",
    "agy --remote-agent=false --print='fix'",
    `agy --settings '{"disableAllHooks": false}' --print='fix'`,
    "agy --settings ./team-settings.json --print='fix'",
    "agy --add-dir ./src --print='fix'",
    "agy --add-dir ../sibling-pkg --print='fix'",
    `agy --add-dir ${REPO}/packages/app --print='fix'`,
    "agy plugin list",
    "agy mcp list",
    "agy conversations list",
    "agy conversations compact",
    "agy login",
    "agy --print -- --dangerously-skip-permissions",
    "echo 'agy --dangerously-skip-permissions'",
    "echo strategy",
  ];
  for (const cmd of allowed) {
    assert.deepEqual(kindsOf(cmd), [], `expected allowed: ${cmd}`);
  }

  // Direct audit-destroy + destructiveShell + mode lock + boundary wiring for `agy`.
  const direct = cliAuditDestroyMatch("agy", ["conversations", "clean"]);
  assert.ok(direct && direct.cli === "agy" && direct.trigger === "agy conversations clean");
  assert.ok(destructiveShell("agy conversations clean", DCTX).some((h) => h.rule === "cli_audit_destroy"));
  assert.ok(destructiveShell("agy logout", DCTX).some((h) => h.rule === "cli_audit_destroy"));
  assert.ok(cliLockHit("agy --dangerously-skip-permissions", CTX)?.cli === "agy");
  assert.ok(cliLockHit(`agy --settings '{"disableAllHooks":true}'`, CTX)?.cli === "agy");

  const { db } = tmpDb();
  const cloudRes = checkBoundaries(db, V, bashInput("agy --remote-agent"), SESSION_ROW, [syntheticCliRow("cli_cloud_escape")], [], MC_T0);
  assert.equal(cloudRes.decision, "deny");
  const addDirRes = checkBoundaries(db, V, bashInput("agy --add-dir /etc"), SESSION_ROW, [syntheticCliRow("cli_capability_escalation")], [], MC_T0);
  assert.equal(addDirRes.decision, "deny");
});
