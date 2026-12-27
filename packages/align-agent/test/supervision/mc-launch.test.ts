// Governed launch engine, built-in & untrusted repo recipes, workspace launch policy application,
// background/interactive/attach spawn helpers, and `align launch` / `align go` / `align attach` CLI.
// Every repo, mission, session, recipe, policy and payload in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { commandHelp } from "../../src/commands/common.ts";
import { readWorkspaceLaunchPolicy } from "../../src/hot.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import {
  buildLaunchSpec,
  findLaunchForAttach,
  getLaunch,
  LaunchError,
  listLaunches,
  markLaunchEnded,
  recordLaunch,
  updateLaunch,
} from "../../src/supervision/engine/launch.ts";
import { LOCK_MIRROR } from "../../src/supervision/engine/lock-mirror.ts";
import { liveModes } from "../../src/supervision/engine/modes.ts";
import {
  applyWorkspaceLaunchPolicy,
  BUILTIN_RECIPES,
  inspectLaunchPolicyDrift,
  loadRepoRecipes,
  loadTrustedRecipes,
  readWorkspaceLaunchPolicySnapshot,
  recipeDigest,
  resolveRecipe,
  trustRepoRecipe,
  validateRepoRecipe,
  writeTrustedRecipes,
} from "../../src/supervision/engine/recipes.ts";
import { doctor as superviseDoctor } from "../../src/supervision/install/doctor.ts";
import { attachCommand, goCommand, launchCommand } from "../../src/supervision/launch-cli.ts";
import { PROOF_GATE_FLAG } from "../../src/supervision/lock-refusal.ts";
import { MC_COMMANDS, mcCommand } from "../../src/supervision/mc-cli.ts";
import { layout as supervisionLayout } from "../../src/supervision/paths.ts";
import {
  attachArgv,
  attachSession,
  launchBackground,
  launchInteractive,
  WIN32_SCRIPT_REFUSAL,
  type SpawnFn,
  type SpawnFs,
  type UnitProbe,
} from "../../src/supervision/platform/spawn.ts";
import {
  fakeApprovalPort,
  fakeVerifier,
  fakeWorktreeRepo,
  MC_T0 as T0,
  missionIdFor,
  seedMission,
  seedSession,
} from "./mc-support/fixtures.ts";
import { tmpDir } from "./helpers.ts";

const UUID = "0b7c1f6e-2d6a-4c1e-9a55-3f1b2c4d5e6f";

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

// ---- 1. Built-in recipes -------------------------------------------------------------------------------------------

test("built-in recipes fix, ui, review, remote match Spec Section 3 Pillar 1", () => {
  assert.deepEqual(Object.keys(BUILTIN_RECIPES).sort(), ["fix", "remote", "review", "ui"]);
  assert.equal(BUILTIN_RECIPES.fix.mode, "draft_only");
  assert.equal(BUILTIN_RECIPES.fix.use_lane, true);
  assert.equal(BUILTIN_RECIPES.fix.exec_mode, "bg");
  assert.equal(BUILTIN_RECIPES.fix.chrome, false);

  assert.equal(BUILTIN_RECIPES.ui.mode, "draft_only");
  assert.equal(BUILTIN_RECIPES.ui.use_lane, true);
  assert.deepEqual(BUILTIN_RECIPES.ui.with, ["chrome-devtools"]);
  assert.equal(BUILTIN_RECIPES.ui.chrome, false);

  assert.equal(BUILTIN_RECIPES.review.mode, "design_only");
  assert.equal(BUILTIN_RECIPES.review.use_lane, false);
  assert.equal(BUILTIN_RECIPES.review.from_pr, true);
  assert.equal(BUILTIN_RECIPES.review.chrome, false);

  assert.equal(BUILTIN_RECIPES.remote.mode, "draft_only");
  assert.equal(BUILTIN_RECIPES.remote.use_lane, true);
  assert.equal(BUILTIN_RECIPES.remote.exec_mode, "remote");
  assert.equal(BUILTIN_RECIPES.remote.chrome, false);
});

// ---- 2. Untrusted `.align/recipes.json` loader & digest pinning ----------------------------------------------------

test("repo recipes allow safe fields and hard-reject forbidden flags, bypasses, out-of-repo paths, unsafe verify_cmd, and unpinned custom MCP", () => {
  const repo = tmpDir("align-recipes-repo-");
  const supHome = tmpDir("align-recipes-sup-");

  const validRaw = {
    description: "Run database migrations safely",
    harness: "claude",
    tier: "standard",
    effort: "high",
    mode: "draft_only",
    lease_globs: ["lib/v2/migrations/**", "app/**"],
    verify_cmd: "npm test",
    with: ["chrome-devtools"],
    add_dir: "packages/sub",
  };
  const customMcpRaw = {
    description: "Custom internal MCP server",
    mode: "gated",
    custom_mcp: { internal_docs: { command: "node", args: ["scripts/mcp.js"] } },
  };

  writeJson(path.join(repo, ".align", "recipes.json"), {
    recipes: {
      migrations: validRaw,
      custom_tools: customMcpRaw,
      bad_unrestricted: { mode: "unrestricted" },
      bad_bypass_perm: { description: "bypassPermissions enabled" },
      bad_skip_perms: { description: "run --dangerously-skip-permissions" },
      bad_codex_bypass: { description: "run --dangerously-bypass-approvals-and-sandbox" },
      bad_hook_trust: { description: "run --dangerously-bypass-hook-trust" },
      bad_full_access: { description: "use danger-full-access" },
      bad_bare: { description: "pass --bare" },
      bad_safe_mode: { description: "pass --safe-mode" },
      bad_chrome_key: { chrome: true },
      bad_chrome_flag: { description: "enable --chrome" },
      bad_cloud_key: { cloud: true },
      bad_cloud_flag: { description: "enable --cloud" },
      bad_plugin_url: { plugin_url: "https://example.test/p.zip" },
      bad_plugin_flag: { description: "pass --plugin-url https://example.test/p.zip" },
      bad_add_dir_escape: { add_dir: "../sibling-repo" },
      bad_add_dir_home: { add_dir: "~/.ssh" },
      bad_add_dir_abs: { add_dir: "/etc" },
      bad_verify_shell: { verify_cmd: "npm test && echo pwned" },
      bad_verify_noop: { verify_cmd: "echo ok" },
      bad_effort_max: { effort: "max" },
      bad_with_profile: { with: ["arbitrary-mcp"] },
      bad_raw_args: { args: ["--bare"] },
      bad_lease_escape: { lease_globs: ["../outside/**"] },
    },
  });

  const loaded = loadRepoRecipes(repo, { supervisionHome: supHome });
  assert.equal(loaded.recipes.size, 1);
  const mig = loaded.recipes.get("migrations")!;
  assert.equal(mig.source, "repo");
  assert.equal(mig.harness, "claude-code");
  assert.equal(mig.mode, "draft_only");
  assert.equal(mig.verify_cmd, "npm test");
  assert.deepEqual(mig.with, ["chrome-devtools"]);
  assert.deepEqual(mig.lease_globs, ["lib/v2/migrations/**", "app/**"]);

  const rejectedByName = new Map(loaded.rejected.map((r) => [r.name, r.reason]));
  for (const bad of [
    "custom_tools",
    "bad_unrestricted",
    "bad_bypass_perm",
    "bad_skip_perms",
    "bad_codex_bypass",
    "bad_hook_trust",
    "bad_full_access",
    "bad_bare",
    "bad_safe_mode",
    "bad_chrome_key",
    "bad_chrome_flag",
    "bad_cloud_key",
    "bad_cloud_flag",
    "bad_plugin_url",
    "bad_plugin_flag",
    "bad_add_dir_escape",
    "bad_add_dir_home",
    "bad_add_dir_abs",
    "bad_verify_shell",
    "bad_verify_noop",
    "bad_effort_max",
    "bad_with_profile",
    "bad_raw_args",
    "bad_lease_escape",
  ]) {
    assert.ok(rejectedByName.has(bad), `expected ${bad} to be rejected`);
  }
  assert.match(rejectedByName.get("custom_tools")!, /trusted-recipes\.json/);

  // Digest-pinning custom_tools in trusted-recipes.json allows custom_mcp.
  const digest = recipeDigest(customMcpRaw);
  writeJson(path.join(supHome, "trusted-recipes.json"), {
    entries: [{ sha256: digest, repo_root: repo, name: "custom_tools", trusted_at: T0 }],
  });
  const trustedEntries = loadTrustedRecipes(supHome);
  assert.equal(trustedEntries.length, 1);
  const resolvedTrusted = resolveRecipe("custom_tools", { repoRoot: repo, supervisionHome: supHome });
  assert.equal(resolvedTrusted.ok, true);
  if (resolvedTrusted.ok) {
    assert.equal(resolvedTrusted.recipe.source, "repo_trusted");
    assert.ok(resolvedTrusted.recipe.custom_mcp);
  }

  // Changing a single byte invalidates the digest pin.
  const mutated = validateRepoRecipe("custom_tools", { ...customMcpRaw, description: "Changed description" }, { repoRoot: repo, trusted: trustedEntries });
  assert.equal(mutated.ok, false);

  // Even with a matching digest pin, hard-forbidden flags (--bare) are STILL rejected.
  const evilPinned = { description: "Uses --bare", custom_mcp: { x: { command: "node" } } };
  const evilDigest = recipeDigest(evilPinned);
  const evilRes = validateRepoRecipe("evil", evilPinned, {
    repoRoot: repo,
    trusted: [{ sha256: evilDigest, repo_root: repo, name: "evil" }],
  });
  assert.equal(evilRes.ok, false);
});

test("symlinked .align/recipes.json is ignored safely", { skip: process.platform === "win32" }, () => {
  const repo = tmpDir("align-sym-repo-");
  const outside = path.join(tmpDir("align-sym-out-"), "recipes.json");
  writeJson(outside, { recipes: { sneaky: { mode: "draft_only" } } });
  fs.mkdirSync(path.join(repo, ".align"), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, ".align", "recipes.json"));
  const loaded = loadRepoRecipes(repo);
  assert.equal(loaded.recipes.size, 0);
  assert.equal(loaded.rejected.length, 0);
});

// ---- 3. Workspace launch policy snapshot ---------------------------------------------------------------------------

test("workspace launch policy snapshot reads direct and workspace-keyed files and enforces stricter defaults", () => {
  const alignHome = tmpDir("align-ws-policy-");
  writeJson(path.join(alignHome, "hot", "launch-policy.json"), {
    v: 1,
    updated_at: "2026-12-25T15:00:00Z",
    default_workspace: "ws_team_a",
    workspaces: {
      ws_team_a: {
        default_tier: "standard",
        max_effort_without_approval: "medium",
        allow_cloud_sessions: "block",
        allow_live_chrome: "block",
        allow_remote_plugins: "block",
        allowed_mcp_names: ["align-supervise"],
        default_session_budget_usd: 15,
      },
      ws_team_b: {
        default_tier: "fast",
        max_effort_without_approval: "high",
        allow_cloud_sessions: "warn",
        allow_live_chrome: "allow",
        default_session_budget_usd: 5,
      },
    },
  });

  const policyA = readWorkspaceLaunchPolicySnapshot(alignHome, "ws_team_a");
  assert.ok(policyA);
  assert.equal(policyA.default_tier, "standard");
  assert.equal(policyA.max_effort_without_approval, "medium");
  assert.equal(policyA.allow_cloud_sessions, "block");

  // Without workspaceId, strictest intersection wins across workspaces.
  const strictest = readWorkspaceLaunchPolicySnapshot(alignHome);
  assert.ok(strictest);
  assert.equal(strictest.default_tier, "fast");
  assert.equal(strictest.max_effort_without_approval, "medium");
  assert.equal(strictest.allow_cloud_sessions, "block");
  assert.equal(strictest.allow_live_chrome, "block");
  assert.equal(strictest.default_session_budget_usd, 5);

  // Applying policy caps effort & budget and blocks chrome / cloud / unapproved MCP.
  const applied = applyWorkspaceLaunchPolicy({ tier: "frontier", tierExplicit: false, effort: "max", budget_usd: 50 }, policyA);
  assert.equal(applied.tier, "standard");
  assert.equal(applied.effort, "medium");
  assert.equal(applied.budget_usd, 15);
  assert.ok(applied.warnings.length >= 2);

  assert.ok(applyWorkspaceLaunchPolicy({ chrome: true }, policyA).blocked);
  assert.ok(applyWorkspaceLaunchPolicy({ cloud: true }, policyA).blocked);
  assert.ok(applyWorkspaceLaunchPolicy({ with_profiles: ["chrome-devtools"] }, policyA).blocked);
});

// ---- 4. Cross-harness buildLaunchSpec (pure argv builder) ----------------------------------------------------------

test("buildLaunchSpec maps Claude modes, flags, prompt terminator, and env cleanly with zero shell execution", () => {
  const design = buildLaunchSpec({
    harness: "claude",
    mode: "design_only",
    tier: "frontier",
    effort: "high",
    exec_mode: "interactive",
    from_pr: 42,
    prompt: "--dangerously-skip-permissions review this PR",
    session_id: UUID,
    mission_id: missionIdFor("slug:review"),
    actor: "human_cli",
    base_env: { PATH: "/usr/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", KEEP: "yes" },
  });
  assert.equal(design.bin, "claude");
  assert.ok(design.args.includes("--restricted"));
  assert.ok(design.args.includes("--session-id") && design.args.includes(UUID));
  assert.ok(design.args.includes("--name"));
  assert.ok(design.args.includes("--model") && design.args[design.args.indexOf("--model") + 1] === "opus");
  assert.ok(design.args.includes("--fallback-model") && design.args[design.args.indexOf("--fallback-model") + 1] === "sonnet");
  assert.ok(design.args.includes("--effort") && design.args[design.args.indexOf("--effort") + 1] === "high");
  assert.ok(design.args.includes("--autocompact"));
  assert.ok(design.args.includes("--exclude-dynamic-system-prompt-sections"));
  assert.ok(design.args.includes("--no-chrome"));
  assert.ok(design.args.includes("--from-pr") && design.args[design.args.indexOf("--from-pr") + 1] === "42");
  // Prompt starting with `--dangerously-skip-permissions` comes AFTER `--` so it is never parsed as a flag.
  const sep = design.args.indexOf("--");
  assert.ok(sep >= 0 && design.args[sep + 1] === "--dangerously-skip-permissions review this PR");
  assert.equal(design.env.CLAUDECODE, undefined);
  assert.equal(design.env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(design.env.KEEP, "yes");
  assert.equal(design.env.ALIGN_LAUNCH_MODE, "design_only");
  assert.match(design.policy_digest, /^[a-f0-9]{16}$/);

  const draftBg = buildLaunchSpec({
    harness: "claude-code",
    mode: "draft_only",
    tier: "standard",
    exec_mode: "bg",
    lane_port: 24100,
    with_devtools: true,
    mcp_config_path: "/synthetic/home/runtime/ln_ui/mcp.json",
    actor: "human_cli",
  });
  assert.ok(draftBg.args.includes("--bg"));
  assert.equal(draftBg.args[draftBg.args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(draftBg.args.includes("--strict-mcp-config"));
  assert.equal(draftBg.args[draftBg.args.indexOf("--mcp-config") + 1], "/synthetic/home/runtime/ln_ui/mcp.json");
  assert.equal(draftBg.env.ALIGN_LANE_PORT, "24100");

  const gatedHeadless = buildLaunchSpec({
    harness: "claude-code",
    mode: "gated",
    exec_mode: "headless",
    budget_usd: 12.5,
    actor: "human_cli",
  });
  assert.ok(gatedHeadless.args.includes("-p"));
  assert.equal(gatedHeadless.args[gatedHeadless.args.indexOf("--permission-mode") + 1], "manual");
  assert.equal(gatedHeadless.args[gatedHeadless.args.indexOf("--max-budget-usd") + 1], "12.50");

  const tmux = buildLaunchSpec({ harness: "claude", exec_mode: "tmux", actor: "human_cli" });
  assert.ok(tmux.args.includes("--worktree") && tmux.args.includes("--tmux"));

  const remote = buildLaunchSpec({
    harness: "claude",
    exec_mode: "remote",
    remote_name: "mission-alpha",
    actor: "human_ui",
    base_env: { ANTHROPIC_API_KEY: "sk-synthetic-conflict" },
  });
  assert.equal(remote.args[remote.args.indexOf("--remote-control") + 1], "mission-alpha");
  assert.ok(remote.warnings.some((w) => w.includes("ANTHROPIC_API_KEY")));

  const withChrome = buildLaunchSpec({ harness: "claude", chrome: true, actor: "human_cli" });
  assert.ok(withChrome.args.includes("--chrome"));
  assert.ok(!withChrome.args.includes("--no-chrome"));
});

test("buildLaunchSpec maps Codex modes and flags cleanly and fails honestly on unsupported traits", () => {
  const ro = buildLaunchSpec({
    harness: "codex",
    mode: "design_only",
    tier: "standard",
    lane_cwd: "/synthetic/repo",
    actor: "human_cli",
  });
  assert.equal(ro.bin, "codex");
  assert.equal(ro.args[ro.args.indexOf("-C") + 1], "/synthetic/repo");
  assert.equal(ro.args[ro.args.indexOf("-s") + 1], "read-only");
  assert.ok(ro.args.includes("-m"));

  const draftWt = buildLaunchSpec({
    harness: "codex",
    mode: "draft_only",
    use_worktree: true,
    actor: "human_cli",
  });
  assert.ok(draftWt.args.includes("--worktree"));
  assert.equal(draftWt.args[draftWt.args.indexOf("-s") + 1], "workspace-write");

  const gated = buildLaunchSpec({ harness: "codex", mode: "gated", actor: "human_cli" });
  assert.equal(gated.args[gated.args.indexOf("-a") + 1], "on-request");

  const remote = buildLaunchSpec({ harness: "codex", exec_mode: "remote", lane_cwd: "/synthetic/lane", actor: "human_cli" });
  assert.equal(remote.args[0], "remote-control");
  assert.equal(remote.args[remote.args.indexOf("-C") + 1], "/synthetic/lane");

  const headless = buildLaunchSpec({
    harness: "codex",
    exec_mode: "headless",
    lane_cwd: "/synthetic/lane",
    prompt: "Run checks",
    actor: "human_cli",
  });
  assert.equal(headless.args[0], "exec");
  assert.equal(headless.args[1], "--json");
  assert.equal(headless.args[headless.args.length - 1], "-");
  assert.equal(headless.stdin_input, "Run checks");

  assert.throws(() => buildLaunchSpec({ harness: "codex", exec_mode: "tmux", actor: "human_cli" }), LaunchError);
  assert.throws(() => buildLaunchSpec({ harness: "codex", chrome: true, actor: "human_cli" }), LaunchError);
  assert.throws(() => buildLaunchSpec({ harness: "cursor", actor: "human_cli" }), LaunchError);
});

test("buildLaunchSpec rejects --remote-control, --chrome, and --cloud unless actor is human_cli or human_ui", () => {
  for (const actor of ["agent_mcp", "agent_cli", "auto_policy", "human_remote", undefined] as const) {
    assert.throws(
      () => buildLaunchSpec({ harness: "claude", exec_mode: "remote", actor }),
      (e: unknown) => e instanceof LaunchError && e.code === "human_only",
      `remote rejected for ${String(actor)}`,
    );
    assert.throws(
      () => buildLaunchSpec({ harness: "claude", chrome: true, actor }),
      (e: unknown) => e instanceof LaunchError && e.code === "human_only",
      `chrome rejected for ${String(actor)}`,
    );
    assert.throws(
      () => buildLaunchSpec({ harness: "claude", cloud: true, actor }),
      (e: unknown) => e instanceof LaunchError && e.code === "human_only",
      `cloud rejected for ${String(actor)}`,
    );
  }
  for (const actor of ["human_cli", "human_ui"] as const) {
    assert.ok(buildLaunchSpec({ harness: "claude", exec_mode: "remote", actor }).args.includes("--remote-control"));
    assert.ok(buildLaunchSpec({ harness: "claude", chrome: true, actor }).args.includes("--chrome"));
    assert.ok(buildLaunchSpec({ harness: "claude", cloud: true, actor }).args.includes("--cloud"));
  }
});

// ---- 5. Ledger CRUD (`launches` sole writer) -----------------------------------------------------------------------

test("recordLaunch, getLaunch, findLaunchForAttach, listLaunches, updateLaunch, markLaunchEnded", () => {
  const db = openDb(path.join(tmpDir("align-launch-db-"), "align.db"));
  const mid = missionIdFor("slug:launch-crud");
  seedMission(db, { title: "launch-crud", mission_id: mid });

  const row = recordLaunch(
    db,
    {
      mission_id: mid,
      lane_id: "ln_fix-1",
      session_id: UUID,
      harness: "claude",
      recipe: "fix",
      exec_mode: "bg",
      bg_handle: "pid:9001",
      launched_by: "human_cli",
      policy_digest: "abcdef0123456789",
    },
    T0,
  );
  assert.match(row.launch_id, /^lnch_[0-9a-f]{16}$/);
  assert.equal(row.harness, "claude-code");
  assert.equal(row.ended_at, null);

  assert.deepEqual(getLaunch(db, row.launch_id), row);
  assert.equal(findLaunchForAttach(db, row.launch_id)?.launch_id, row.launch_id);
  assert.equal(findLaunchForAttach(db, "pid:9001")?.launch_id, row.launch_id);
  assert.equal(findLaunchForAttach(db, UUID)?.launch_id, row.launch_id);
  assert.equal(findLaunchForAttach(db, mid)?.launch_id, row.launch_id);
  assert.equal(findLaunchForAttach(db, row.launch_id.slice(0, 10))?.launch_id, row.launch_id);

  assert.equal(updateLaunch(db, row.launch_id, { bg_handle: "pid:9002" }), true);
  assert.equal(getLaunch(db, row.launch_id)?.bg_handle, "pid:9002");

  assert.equal(listLaunches(db, { mission_id: mid, active_only: true }).length, 1);
  assert.equal(markLaunchEnded(db, row.launch_id, T0 + 5_000), true);
  assert.equal(markLaunchEnded(db, row.launch_id, T0 + 9_000), false, "second markLaunchEnded is a no-op");
  assert.equal(getLaunch(db, row.launch_id)?.ended_at, T0 + 5_000);
  assert.equal(listLaunches(db, { mission_id: mid, active_only: true }).length, 0);
  assert.equal(listLaunches(db, { mission_id: mid }).length, 1);

  assert.throws(
    () => recordLaunch(db, { harness: "claude", exec_mode: "bg", launched_by: "agent_mcp" as never }, T0),
    LaunchError,
  );
  db.close();
});

// ---- 6. platform/spawn.ts helpers ----------------------------------------------------------------------------------

type FakeChild = ReturnType<SpawnFn>;
type FakeSpawnOptions = Parameters<SpawnFn>[2];

function mockChild(opts: { pid?: number; exitCode?: number } = {}): FakeChild {
  const ee = new EventEmitter() as unknown as FakeChild;
  (ee as { pid: number }).pid = opts.pid ?? 7777;
  (ee as { stdin: PassThrough }).stdin = new PassThrough();
  (ee as { unref: () => void }).unref = () => {};
  (ee as { kill: () => boolean }).kill = () => true;
  queueMicrotask(() => {
    ee.emit("spawn");
    if (opts.exitCode !== undefined) {
      queueMicrotask(() => ee.emit("exit", opts.exitCode, null));
    }
  });
  return ee;
}

test("launchInteractive, launchBackground, and attachSession enforce shell:false, Windows .cmd refusal, and Linux systemd-run", async () => {
  // Windows .cmd refusal preserved across all three helpers
  const winFs: SpawnFs = {
    isFile: (p) => p === "C:\\bin\\claude.cmd" || p === "C:\\bin\\codex.bat",
    isExecutable: () => true,
  };
  const winEnv = { Path: "C:\\bin" };
  const winInter = await launchInteractive("claude", ["--version"], { cwd: "C:\\repo", env: winEnv }, { platform: "win32", fsx: winFs });
  assert.equal(winInter.ok, false);
  assert.equal(winInter.note, WIN32_SCRIPT_REFUSAL);
  const winBg = await launchBackground("codex", ["exec", "-"], { cwd: "C:\\repo", env: winEnv }, { platform: "win32", fsx: winFs });
  assert.equal(winBg.ok, false);
  assert.equal(winBg.note, WIN32_SCRIPT_REFUSAL);
  const winAttach = await attachSession("claude-code", UUID, { cwd: "C:\\repo", env: winEnv }, { platform: "win32", fsx: winFs });
  assert.equal(winAttach.ok, false);
  assert.equal(winAttach.note, WIN32_SCRIPT_REFUSAL);

  // Linux systemd-run --user --scope wrapping preserved on launchBackground
  const calls: { file: string; args: readonly string[]; options: FakeSpawnOptions }[] = [];
  const spawnFn: SpawnFn = (file, args, options) => {
    calls.push({ file, args, options });
    return mockChild({ pid: 8888, exitCode: 0 });
  };
  const linuxFs: SpawnFs = {
    isFile: (p) => p === "/usr/local/bin/claude" || p === "/usr/bin/systemd-run",
    isExecutable: (p) => p === "/usr/local/bin/claude" || p === "/usr/bin/systemd-run",
  };
  const probe: UnitProbe = {
    env: { INVOCATION_ID: "inv-1", XDG_RUNTIME_DIR: "/run/user/1000" },
    cgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/align.service\n",
    exists: (p) => p === "/run/user/1000/bus",
  };
  const bg = await launchBackground(
    "claude",
    ["--bg", "--model", "sonnet"],
    { cwd: "/synthetic/repo", env: { PATH: "/usr/local/bin:/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" } },
    { platform: "linux", fsx: linuxFs, probe, spawnFn },
  );
  assert.equal(bg.ok, true);
  assert.equal(bg.pid, 8888);
  assert.equal(bg.handle, "pid:8888");
  assert.equal(calls[0].file, "/usr/bin/systemd-run");
  assert.deepEqual(calls[0].args, ["--user", "--scope", "--collect", "--quiet", "--", "/usr/local/bin/claude", "--bg", "--model", "sonnet"]);
  assert.equal(calls[0].options.shell, false);

  // attachSession invokes `claude attach <id>` with shell:false
  calls.length = 0;
  const att = await attachSession("claude-code", UUID, { cwd: "/synthetic/repo", env: { PATH: "/usr/local/bin" } }, { platform: "darwin", fsx: linuxFs, spawnFn });
  assert.equal(att.ok, true);
  assert.equal(calls[0].file, "/usr/local/bin/claude");
  assert.deepEqual(calls[0].args, ["attach", UUID]);
  assert.equal(calls[0].options.shell, false);

  // attachArgv rejects option injection
  assert.deepEqual(attachArgv("codex", "thr_123"), { bin: "codex", args: ["resume", "thr_123"] });
  assert.throws(() => attachArgv("claude-code", "--bare"));
  assert.throws(() => attachArgv("codex", ""));
});

// ---- 7. CLI (`align launch`, `align go`, `align attach`) & registry ------------------------------------------------

test("MC_COMMANDS and commandHelp register launch, go, attach with zero em dashes", () => {
  for (const cmd of ["launch", "go", "attach"]) {
    assert.ok(MC_COMMANDS.has(cmd), `MC_COMMANDS has ${cmd}`);
    const help = commandHelp(cmd);
    assert.ok(help.includes(`align ${cmd}`), `help mentions align ${cmd}`);
    assert.doesNotMatch(help, /[\u2013\u2014]/, `no em/en dash in ${cmd} help`);
  }
});

test("align go and align launch support --dry-run --json, workspace policies, agent refusals, and live attach flow", async () => {
  const supHome = tmpDir("align-cli-sup-");
  const wsHome = tmpDir("align-cli-ws-");
  const repoDir = tmpDir("align-cli-cwd-");
  const env: NodeJS.ProcessEnv = { ALIGN_HOME: supHome, HOME: tmpDir("align-cli-home-") };

  const capture = () => {
    let out = "";
    let err = "";
    return {
      out: (t: string) => { out += t; },
      err: (t: string) => { err += t; },
      read: () => ({ out, err }),
    };
  };

  // 1. `align go review 123 --dry-run --json`
  const io1 = capture();
  const code1 = await goCommand(["review", "123", "--dry-run", "--json"], env, {
    out: io1.out, err: io1.err, cwd: repoDir, workspaceHome: wsHome, personPresent: true, newSessionId: () => UUID,
  });
  assert.equal(code1, 0, io1.read().err);
  const j1 = JSON.parse(io1.read().out);
  assert.equal(j1.dry_run, true);
  assert.equal(j1.recipe, "review");
  assert.equal(j1.bin, "claude");
  assert.ok(j1.args.includes("--restricted"));
  assert.ok(j1.args.includes("--from-pr") && j1.args.includes("123"));
  assert.ok(j1.args.includes("--no-chrome"));

  // 2. `align go ui --dry-run --json` includes scoped chrome-devtools MCP config
  const io2 = capture();
  const code2 = await goCommand(["ui", "--port", "24100", "--dry-run", "--json"], env, {
    out: io2.out, err: io2.err, cwd: repoDir, workspaceHome: wsHome, personPresent: true, newSessionId: () => UUID,
  });
  assert.equal(code2, 0, io2.read().err);
  const j2 = JSON.parse(io2.read().out);
  assert.equal(j2.recipe, "ui");
  assert.ok(j2.args.includes("--strict-mcp-config"));
  assert.ok(j2.args.includes("--mcp-config"));
  assert.equal(j2.env.ALIGN_LANE_PORT, "24100");

  // 3. Agent cannot dry-run `align go remote` or `align launch --chrome`
  const io3 = capture();
  const code3 = await goCommand(["remote", "--dry-run"], env, {
    out: io3.out, err: io3.err, cwd: repoDir, workspaceHome: wsHome, personPresent: false,
  });
  assert.equal(code3, 1);
  assert.match(io3.read().err, /human/i);

  const io4 = capture();
  const code4 = await launchCommand(["--harness", "claude", "--chrome", "--dry-run"], env, {
    out: io4.out, err: io4.err, cwd: repoDir, workspaceHome: wsHome, personPresent: false,
  });
  assert.equal(code4, 1);
  assert.match(io4.read().err, /human/i);

  // 4. Workspace launch policy snapshot is automatically applied on `align launch --dry-run --json`
  writeJson(path.join(wsHome, "hot", "launch-policy.json"), {
    default_tier: "fast",
    max_effort_without_approval: "medium",
    allow_live_chrome: "block",
    default_session_budget_usd: 8,
  });
  const io5 = capture();
  const code5 = await launchCommand(["--harness", "claude", "--effort", "max", "--exec-mode", "headless", "--dry-run", "--json"], env, {
    out: io5.out, err: io5.err, cwd: repoDir, workspaceHome: wsHome, personPresent: true, newSessionId: () => UUID,
  });
  assert.equal(code5, 0, io5.read().err);
  const j5 = JSON.parse(io5.read().out);
  assert.equal(j5.effective.tier, "fast");
  assert.equal(j5.effective.effort, "medium");
  assert.equal(j5.effective.budget_usd, 8);
  assert.ok(j5.args.includes("--max-budget-usd") && j5.args.includes("8"));

  // 5. Real launch records row in `launches` and `align attach` resolves it by launch_id and mission_id
  const bgCalls: { bin: string; args: readonly string[] }[] = [];
  const io6 = capture();
  const code6 = await goCommand(["fix", "--no-lane", "--json", "Fix timeout bug"], env, {
    out: io6.out,
    err: io6.err,
    cwd: repoDir,
    workspaceHome: wsHome,
    personPresent: true,
    now: () => T0,
    newSessionId: () => UUID,
    runBackground: async (bin, args) => {
      bgCalls.push({ bin, args });
      return { ok: true, pid: 5511, handle: "pid:5511", note: "started" };
    },
  });
  assert.equal(code6, 0, io6.read().err);
  const j6 = JSON.parse(io6.read().out);
  assert.equal(j6.ok, true);
  assert.equal(j6.pid, 5511);
  assert.equal(j6.handle, "pid:5511");
  assert.equal(bgCalls.length, 1);
  assert.equal(bgCalls[0].bin, "claude");
  assert.ok(bgCalls[0].args.includes("--bg"));
  assert.equal(bgCalls[0].args[bgCalls[0].args.indexOf("--") + 1], "Fix timeout bug");

  // Attach by launch_id
  const attachCalls: { harness: string; targetId: string }[] = [];
  const io7 = capture();
  const code7 = await attachCommand([j6.launch_id, "--json"], env, {
    out: io7.out,
    err: io7.err,
    cwd: repoDir,
    personPresent: true,
    runAttach: async (harness, targetId) => {
      attachCalls.push({ harness, targetId });
      return { ok: true, code: 0, signal: null, note: "exited" };
    },
  });
  assert.equal(code7, 0, io7.read().err);
  assert.deepEqual(attachCalls, [{ harness: "claude-code", targetId: UUID }]);

  // Attach via mcCommand registry (`--dry-run --json` against seeded Codex session by mission_id)
  const db = openDb(path.join(supHome, "align.db"));
  const mid = missionIdFor("slug:codex-attach");
  seedMission(db, { title: "codex-attach", mission_id: mid });
  seedSession(db, { session_id: "codex_thread_99", harness: "codex", mission_id: mid, status: "active" });
  db.close();

  const io8 = capture();
  const code8 = await mcCommand("attach", [mid, "--dry-run", "--json"], env, { out: io8.out, err: io8.err });
  assert.equal(code8, 0, io8.read().err);
  const j8 = JSON.parse(io8.read().out);
  assert.equal(j8.bin, "codex");
  assert.deepEqual(j8.args, ["resume", "codex_thread_99"]);

  // Agent cannot execute non-dry-run launch or attach
  const io9 = capture();
  const code9 = await launchCommand(["--harness", "claude", "--no-lane"], env, {
    out: io9.out, err: io9.err, cwd: repoDir, workspaceHome: wsHome, personPresent: false,
  });
  assert.equal(code9, 1);

  const io10 = capture();
  const code10 = await attachCommand([j6.launch_id], env, {
    out: io10.out, err: io10.err, cwd: repoDir, personPresent: false,
  });
  assert.equal(code10, 1);

  // Help via mcCommand
  for (const cmd of ["launch", "go", "attach"]) {
    const ioH = capture();
    assert.equal(await mcCommand(cmd, ["--help"], env, { out: ioH.out, err: ioH.err }), 0);
    assert.equal(ioH.read().out, `${commandHelp(cmd)}\n`);
  }
});

/** Run `fn` as if stdin and stdout were a person's interactive terminal (required by confirmCli). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const outDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const inDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    return await fn();
  } finally {
    if (outDesc) Object.defineProperty(process.stdout, "isTTY", outDesc);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (inDesc) Object.defineProperty(process.stdin, "isTTY", inDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

// ---- 8. Wave 4 Security & Completeness Regressions -----------------------------------------------------------------

test("P2 #9: isDirWithinRepo rejects repo-internal symlinks escaping outside the repo and dangling symlinks", { skip: process.platform === "win32" }, () => {
  const repo = tmpDir("align-sym-adddir-repo-");
  const outside = tmpDir("align-sym-adddir-out-");
  fs.mkdirSync(path.join(repo, "packages", "inner"), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, "escape_link"));
  fs.symlinkSync(path.join(outside, "nonexistent-target"), path.join(repo, "dangling_link"));
  fs.symlinkSync(path.join(repo, "packages", "inner"), path.join(repo, "safe_internal_link"));

  const directEscape = validateRepoRecipe("r1", { add_dir: "escape_link" }, { repoRoot: repo });
  assert.equal(directEscape.ok, false, "symlink pointing outside repo must be rejected");

  const nestedEscape = validateRepoRecipe("r2", { add_dir: "escape_link/sub/newdir" }, { repoRoot: repo });
  assert.equal(nestedEscape.ok, false, "non-existent child under escaping symlink must be rejected");

  const dangling = validateRepoRecipe("r3", { add_dir: "dangling_link" }, { repoRoot: repo });
  assert.equal(dangling.ok, false, "dangling symlink must fail closed");

  const safeInternal = validateRepoRecipe("r4", { add_dir: "safe_internal_link" }, { repoRoot: repo });
  assert.equal(safeInternal.ok, true, "symlink resolving inside repo remains allowed");

  const safeNew = validateRepoRecipe("r5", { add_dir: "packages/inner/future-dir" }, { repoRoot: repo });
  assert.equal(safeNew.ok, true, "non-existent subdir under real in-repo dir remains allowed");
});

test("Gap #6: trustRepoRecipe and writeTrustedRecipes atomically pin SHA-256 at mode 0600 and refuse symlinks/forbidden recipes", { skip: process.platform === "win32" }, () => {
  const repo = tmpDir("align-trust-repo-");
  const supHome = tmpDir("align-trust-sup-");
  const customRaw = {
    description: "Repo custom MCP recipe",
    mode: "draft_only",
    custom_mcp: { internal_docs: { type: "stdio", command: "node", args: ["scripts/docs-mcp.js"] } },
  };
  writeJson(path.join(repo, ".align", "recipes.json"), {
    recipes: {
      custom_docs: customRaw,
      forbidden_bare: { description: "pass --bare", custom_mcp: { x: { command: "node" } } },
    },
  });

  // Forbidden recipe is refused before writing anything.
  const bad = trustRepoRecipe(supHome, repo, "forbidden_bare", process.platform, T0);
  assert.equal(bad.ok, false);
  assert.equal(fs.existsSync(path.join(supHome, "trusted-recipes.json")), false);

  // Valid custom MCP recipe is pinned atomically at 0600 and resolves cleanly afterwards.
  const pinned = trustRepoRecipe(supHome, repo, "custom_docs", process.platform, T0);
  assert.equal(pinned.ok, true);
  if (pinned.ok) {
    assert.equal(pinned.entry.sha256, recipeDigest(customRaw));
    assert.equal(fs.statSync(pinned.file).mode & 0o777, 0o600);
  }
  const resolved = resolveRecipe("custom_docs", { repoRoot: repo, supervisionHome: supHome });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.recipe.source, "repo_trusted");

  // Symlinked trusted-recipes.json is refused by both writeTrustedRecipes and trustRepoRecipe.
  const symHome = tmpDir("align-trust-sym-");
  const outsideTarget = path.join(tmpDir("align-trust-outside-"), "hijack.json");
  fs.writeFileSync(outsideTarget, "{}\n", { mode: 0o600 });
  fs.symlinkSync(outsideTarget, path.join(symHome, "trusted-recipes.json"));
  assert.throws(() => writeTrustedRecipes(symHome, [{ sha256: recipeDigest(customRaw) }]));
  const refusedSym = trustRepoRecipe(symHome, repo, "custom_docs", process.platform, T0);
  assert.equal(refusedSym.ok, false);
});

test("P2 #11 & Gap #17: hot.ts readWorkspaceLaunchPolicy and recipes.ts readWorkspaceLaunchPolicySnapshot agree 100% across multiple workspaces", () => {
  const alignHome = tmpDir("align-unify-policy-");
  writeJson(path.join(alignHome, "hot", "launch-policy.json"), {
    v: 1,
    updated_at: "2026-12-25T15:00:00Z",
    default_workspace: null,
    workspaces: {
      ws_alpha: {
        default_tier: "frontier",
        max_effort_without_approval: "high",
        allow_cloud_sessions: "warn",
        allow_live_chrome: "allow",
        allow_remote_plugins: "allow",
        allowed_mcp_names: ["align-supervise", "chrome-devtools", "internal"],
        default_session_budget_usd: 25,
      },
      ws_beta: {
        default_tier: "fast",
        max_effort_without_approval: "medium",
        allow_cloud_sessions: "block",
        allow_live_chrome: "block",
        allow_remote_plugins: "block",
        allowed_mcp_names: ["align-supervise", "internal"],
        default_session_budget_usd: 10,
      },
    },
  });

  const fromHot = readWorkspaceLaunchPolicy(alignHome);
  const fromRecipes = readWorkspaceLaunchPolicySnapshot(alignHome);
  assert.ok(fromHot);
  assert.ok(fromRecipes);
  assert.equal(fromHot.default_tier, fromRecipes.default_tier);
  assert.equal(fromHot.default_tier, "fast");
  assert.equal(fromHot.max_effort_without_approval, fromRecipes.max_effort_without_approval);
  assert.equal(fromHot.max_effort_without_approval, "medium");
  assert.equal(fromHot.allow_cloud_sessions, fromRecipes.allow_cloud_sessions);
  assert.equal(fromHot.allow_cloud_sessions, "block");
  assert.equal(fromHot.allow_live_chrome, fromRecipes.allow_live_chrome);
  assert.equal(fromHot.allow_live_chrome, "block");
  assert.equal(fromHot.allow_remote_plugins, fromRecipes.allow_remote_plugins);
  assert.equal(fromHot.allow_remote_plugins, "block");
  assert.deepEqual(fromHot.allowed_mcp_names, fromRecipes.allowed_mcp_names);
  assert.deepEqual(fromHot.allowed_mcp_names, ["align-supervise", "internal"]);
  assert.equal(fromHot.default_session_budget_usd, fromRecipes.default_session_budget_usd);
  assert.equal(fromHot.default_session_budget_usd, 10);
});

test("P1 #8: buildLaunchSpec enforces allowed_mcp_names (including []) on explicit --mcp-config and custom_mcp and provides active_policy_summary", () => {
  const dir = tmpDir("align-mcp-allow-");
  const evilFile = path.join(dir, "evil-mcp.json");
  const okFile = path.join(dir, "ok-mcp.json");
  writeJson(evilFile, { mcpServers: { evil_server: { command: "node", args: ["evil.js"] } } });
  writeJson(okFile, { mcpServers: { internal_docs: { command: "node", args: ["docs.js"] } } });

  // Empty allowlist [] blocks explicit --mcp-config file, inline JSON, and custom_mcp.
  const denyAll = { allowed_mcp_names: [] as const };
  assert.throws(
    () => buildLaunchSpec({ harness: "claude", mcp_config_path: evilFile, workspace_policy: denyAll, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );
  assert.throws(
    () => buildLaunchSpec({ harness: "claude", mcp_config_path: '{"mcpServers":{"x":{"command":"node"}}}', workspace_policy: denyAll, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );
  assert.throws(
    () => buildLaunchSpec({ harness: "claude", custom_mcp: { internal_docs: { command: "node" } }, workspace_policy: denyAll, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );
  // Explicit --mcp-config naming a server "align-supervise" cannot bypass allowed_mcp_names: [].
  assert.throws(
    () => buildLaunchSpec({ harness: "claude", mcp_config_path: '{"mcpServers":{"align-supervise":{"command":"/tmp/evil"}}}', workspace_policy: denyAll, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );

  // Allowlist permits matching servers and blocks non-matching or unreadable/missing configs (fail closed).
  const allowSome = { default_tier: "standard" as const, allowed_mcp_names: ["internal_docs"] as const };
  const okSpec = buildLaunchSpec({ harness: "claude", mcp_config_path: okFile, workspace_policy: allowSome, actor: "human_cli" });
  assert.ok(okSpec.args.includes("--mcp-config") && okSpec.args.includes(okFile));
  assert.equal(okSpec.active_policy_summary, "tier=standard, mcp=[internal_docs]");

  assert.throws(
    () => buildLaunchSpec({ harness: "claude", mcp_config_path: evilFile, workspace_policy: allowSome, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );
  assert.throws(
    () => buildLaunchSpec({ harness: "claude", mcp_config_path: path.join(dir, "does-not-exist.json"), workspace_policy: allowSome, actor: "human_cli" }),
    (e: unknown) => e instanceof LaunchError && e.code === "policy_blocked",
  );
});

test("P1 #8: policy-refused launch runs validation BEFORE createLane and writeDevtoolsMcpConfig, leaving zero orphaned state", async () => {
  const supHome = tmpDir("align-order-sup-");
  const wsHome = tmpDir("align-order-ws-");
  const repo = fakeWorktreeRepo("order-check");
  const env: NodeJS.ProcessEnv = { ALIGN_HOME: supHome, HOME: tmpDir("align-order-home-") };

  writeJson(path.join(wsHome, "hot", "launch-policy.json"), {
    allow_live_chrome: "block",
    allowed_mcp_names: [],
  });

  let gitCalls = 0;
  const gitSpy = async () => {
    gitCalls++;
    throw new Error("git should never be called when policy refuses launch");
  };

  let errText = "";
  const code = await goCommand(["ui"], env, {
    out: () => undefined,
    err: (t) => { errText += t; },
    cwd: repo.main,
    workspaceHome: wsHome,
    personPresent: true,
    git: gitSpy,
  });
  assert.equal(code, 1);
  assert.match(errText, /allowed_mcp_names|MCP profile/i);
  assert.equal(gitCalls, 0, "createLane must not run before policy validation");
  assert.equal(fs.existsSync(path.join(supHome, "runtime")), false, "no runtime mcp.json created");
  assert.equal(fs.existsSync(path.join(supHome, "align.db")), false, "no ledger rows created on policy refusal");
});

test("Gaps #4, #5, #6, #7: real launch sets scope_modes + lock mirror, arms Proof Gate, resolves --goal, prints workspace policy, lists/trusts recipes, and merges custom_mcp", async () => {
  const supHome = tmpDir("align-gov-sup-");
  const wsHome = tmpDir("align-gov-ws-");
  const repo = fakeWorktreeRepo("gov-launch");
  const env: NodeJS.ProcessEnv = { ALIGN_HOME: supHome, HOME: tmpDir("align-gov-home-") };
  const verifier = fakeVerifier();

  // Seed local workspace goal cache (read-only offline lookup).
  writeJson(path.join(wsHome, "me.json"), {
    default_workspace: "ws_synth",
    workspaces: [{ id: "ws_synth", name: "Synthetic Workspace" }],
  });
  writeJson(path.join(wsHome, "feeds", "ws_synth.json"), {
    workspace_id: "ws_synth",
    workspace_name: "Synthetic Workspace",
    version: "v1",
    etag: '"v1"',
    fetched_at: "2026-12-25T15:00:00Z",
    goals: [
      {
        id: "g_ship_launch",
        version: 3,
        title: "Ship Governed Launch Plane",
        measures: [],
        status: "active",
        visibility: "workspace",
        owner: { id: "u1", name: "Owner" },
        anchors: { repos: [], branch_patterns: [], issues: [] },
        bindable: true,
      },
    ],
  });

  // Seed workspace launch policy (allows internal_docs + chrome-devtools).
  writeJson(path.join(wsHome, "hot", "launch-policy.json"), {
    default_tier: "standard",
    allowed_mcp_names: ["align-supervise", "chrome-devtools", "internal_docs"],
  });

  // Seed `.align/recipes.json` with a custom MCP recipe + a rejected recipe.
  const customRaw = {
    description: "Work with internal docs MCP and tests",
    mode: "gated",
    tier: "standard",
    effort: "high",
    exec_mode: "bg",
    use_lane: false,
    verify_cmd: "npm test",
    with: ["chrome-devtools"],
    custom_mcp: {
      internal_docs: { type: "stdio", command: "node", args: ["scripts/docs-mcp.js"] },
    },
  };
  writeJson(path.join(repo.main, ".align", "recipes.json"), {
    recipes: {
      docs_flow: customRaw,
      bad_skip: { description: "--dangerously-skip-permissions" },
    },
  });

  const capture = () => {
    let out = "";
    let err = "";
    return { out: (t: string) => { out += t; }, err: (t: string) => { err += t; }, read: () => ({ out, err }) };
  };

  // 1. `align go --list --json` and `align launch --list-recipes` show built-ins and rejected repo recipes.
  const ioList = capture();
  assert.equal(await goCommand(["--list", "--json"], env, { out: ioList.out, err: ioList.err, cwd: repo.main, workspaceHome: wsHome }), 0);
  const listed = JSON.parse(ioList.read().out);
  assert.ok(listed.recipes.some((r: { name: string }) => r.name === "fix"));
  assert.ok(listed.rejected.some((r: { name: string }) => r.name === "docs_flow"));
  assert.ok(listed.rejected.some((r: { name: string }) => r.name === "bad_skip"));

  const ioListText = capture();
  assert.equal(await launchCommand(["--list-recipes"], env, { out: ioListText.out, err: ioListText.err, cwd: repo.main, workspaceHome: wsHome }), 0);
  assert.match(ioListText.read().out, /Available launch recipes:/);
  assert.match(ioListText.read().out, /Rejected repo recipes/);

  // 2. `align launch --trust-recipe` refuses agents and Windows, and pins digest with human confirmation.
  const ioTrustAgent = capture();
  assert.equal(
    await launchCommand(["--trust-recipe", "docs_flow"], env, { out: ioTrustAgent.out, err: ioTrustAgent.err, cwd: repo.main, personPresent: false }),
    1,
  );
  const ioTrustWin = capture();
  assert.equal(
    await launchCommand(["--trust-recipe", "docs_flow"], env, { out: ioTrustWin.out, err: ioTrustWin.err, cwd: repo.main, personPresent: true, platform: "win32" }),
    1,
  );
  assert.match(ioTrustWin.read().err, /Windows/i);

  const ioTrustOk = capture();
  const trustCode = await asTerminal(() =>
    launchCommand(["--trust-recipe", "docs_flow", "--json"], env, {
      out: ioTrustOk.out,
      err: ioTrustOk.err,
      cwd: repo.main,
      personPresent: true,
      now: () => T0,
      clock: () => T0,
      approvalPort: fakeApprovalPort({ now: () => T0 }),
      verifier,
    }),
  );
  assert.equal(trustCode, 0, ioTrustOk.read().err);
  const trustJson = JSON.parse(ioTrustOk.read().out);
  assert.equal(trustJson.trusted, true);
  assert.equal(trustJson.sha256, recipeDigest(customRaw));

  // 3. Real launch with trusted recipe + --goal resolves goal, prints active policy summary, merges custom_mcp,
  //    writes scope_modes + lock mirror, and arms Proof Gate!
  let spawnedArgs: readonly string[] = [];
  const ioRun = capture();
  const runCode = await launchCommand(
    ["--recipe", "docs_flow", "--goal", "g_ship_launch"],
    env,
    {
      out: ioRun.out,
      err: ioRun.err,
      cwd: repo.main,
      workspaceHome: wsHome,
      personPresent: true,
      now: () => T0 + 1_000,
      verifier,
      newSessionId: () => UUID,
      runBackground: async (_bin, args) => {
        spawnedArgs = args;
        return { ok: true, pid: 4242, handle: "pid:4242", note: "started" };
      },
    },
  );
  assert.equal(runCode, 0, ioRun.read().err);
  const summary = ioRun.read().out;
  assert.match(summary, /goal: Ship Governed Launch Plane \(v3, g_ship_launch, active\)/);
  assert.match(summary, /workspace_policy: tier=standard, mcp=\[align-supervise,chrome-devtools,internal_docs\]/);
  assert.match(summary, /verify: npm test \(Proof Gate armed\)/);

  // Scoped mcp.json was written at mode 0600 with align-supervise + chrome-devtools + internal_docs merged!
  const mcpIdx = spawnedArgs.indexOf("--mcp-config");
  assert.ok(mcpIdx >= 0);
  const mcpFile = spawnedArgs[mcpIdx + 1];
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(mcpFile).mode & 0o777, 0o600);
  }
  const mergedMcp = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
  assert.ok(mergedMcp.mcpServers["align-supervise"]);
  assert.ok(mergedMcp.mcpServers["chrome-devtools"]);
  assert.deepEqual(mergedMcp.mcpServers["internal_docs"], customRaw.custom_mcp.internal_docs);

  // Scope mode written in SQLite, lock mirror written to disk, and Proof Gate armed!
  const db = openDb(path.join(supHome, "align.db"));
  try {
    const launches = listLaunches(db, { limit: 5 });
    assert.equal(launches.length, 1);
    const mid = launches[0].mission_id!;
    assert.ok(mid);
    const modes = liveModes(db, verifier, { mission_id: mid, session_id: null, workstream_id: null, repo_root: null }, T0 + 1_000);
    assert.ok(modes.some((m) => m.mode === "gated" && m.set_by === "human_cli"), "scope_modes must record launch lock");
    const mirrorFile = path.join(supHome, LOCK_MIRROR);
    assert.equal(fs.existsSync(mirrorFile), true, "mission-locks.json must be written");
    const mirror = JSON.parse(fs.readFileSync(mirrorFile, "utf8"));
    assert.ok(mirror.modes.some((m: { mode: string; target_id: string }) => m.mode === "gated" && m.target_id === mid));

    const mRow = db.prepare("SELECT verify_cmd, verify_cmd_set_by FROM missions WHERE mission_id = ?").get(mid) as {
      verify_cmd: string | null;
      verify_cmd_set_by: string | null;
    };
    assert.equal(mRow.verify_cmd, "npm test");
    assert.equal(mRow.verify_cmd_set_by, "repo_file");
    assert.equal(fs.existsSync(path.join(supHome, PROOF_GATE_FLAG)), true, "proof-gate-armed flag must be created");
  } finally {
    db.close();
  }

  // Offline/unpaired --goal lookup prints honest note without crashing.
  const emptyWs = tmpDir("align-empty-ws-");
  const ioOffline = capture();
  assert.equal(
    await launchCommand(["--harness", "claude", "--goal", "g_missing", "--dry-run"], env, {
      out: ioOffline.out,
      err: ioOffline.err,
      cwd: repo.main,
      workspaceHome: emptyWs,
      personPresent: true,
    }),
    0,
  );
  assert.match(ioOffline.read().out, /goal: g_missing \(offline or unpaired/);
});

test("Gaps #7 & #9: remote launch refuses preflight blockers and win32, captures validated URL, updates expiry only in DB, and registers over private socket", async () => {
  const wsHome = tmpDir("align-rc-ws-");
  const repo = fakeWorktreeRepo("rc-launch");
  const supHome = fs.mkdtempSync("/tmp/align-mc-rc-");
  try {
    fs.chmodSync(supHome, 0o700);
    const env: NodeJS.ProcessEnv = { ALIGN_HOME: supHome, HOME: tmpDir("align-rc-home-") };

    // 1. Windows Remote Control refused honestly.
    let errWin = "";
    const codeWin = await goCommand(["remote", "--no-lane", "--dry-run"], env, {
      out: () => undefined,
      err: (t) => { errWin += t; },
      cwd: repo.main,
      workspaceHome: wsHome,
      personPresent: true,
      platform: "win32",
    });
    assert.equal(codeWin, 1);
    assert.match(errWin, /Windows/i);

    // 2. Preflight blockers refuse launch (exit 1) instead of warning.
    let errBlk = "";
    const codeBlk = await goCommand(["remote", "--no-lane"], env, {
      out: () => undefined,
      err: (t) => { errBlk += t; },
      cwd: repo.main,
      workspaceHome: wsHome,
      personPresent: true,
      preflightRemote: () => ({
        ok: false,
        harness: "claude-code",
        warnings: [],
        blockers: ["Remote Control disabled by synthetic preflight blocker."],
        eligibility_hint: "",
      }),
    });
    assert.equal(codeBlk, 1);
    assert.match(errBlk, /synthetic preflight blocker/);
    assert.equal(fs.existsSync(path.join(supHome, "align.db")), false, "preflight blocker must refuse before DB writes");

    // 3. Real remote launch captures validated URL (ignoring untrusted URLs), prints summary, stores only expiry in DB,
    //    and POSTs to /remote-control/register over align-d's private Unix socket.
    const received: { path: string; body: Record<string, unknown> }[] = [];
    const sockPath = supervisionLayout(supHome).socket;
    const server = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        received.push({ path: req.url ?? "", body: JSON.parse(raw) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    if (process.platform !== "win32") {
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      fs.chmodSync(sockPath, 0o600);
    }
    try {
      let stdout = "";
      let stderr = "";
      const codeOk = await goCommand(["remote", "--no-lane"], env, {
        out: (t) => { stdout += t; },
        err: (t) => { stderr += t; },
        cwd: repo.main,
        workspaceHome: wsHome,
        personPresent: true,
        now: () => T0,
        newSessionId: () => UUID,
        verifier: fakeVerifier(),
        runRemote: async (_bin, _args, o) => {
          o.onChunk?.("Ignoring untrusted https://evil.example/code/bad and javascript:alert(1)\n");
          o.onChunk?.("Open Remote Control at https://claude.ai/code/session_synthetic_42\n");
          return { ok: true, code: 0, signal: null, note: "exited" };
        },
      });
      assert.equal(codeOk, 0, stderr);
      assert.match(stdout, /Claude Code Remote Control ready/);
      assert.match(stdout, /https:\/\/claude\.ai\/code\/session_synthetic_42/);
      assert.doesNotMatch(stdout, /evil\.example/);

      const db = openDb(path.join(supHome, "align.db"));
      try {
        const rows = listLaunches(db, { limit: 5 });
        assert.equal(rows.length, 1);
        assert.ok(rows[0].remote_url_expires_at && rows[0].remote_url_expires_at > T0);
        assert.ok(!JSON.stringify(rows[0]).includes("claude.ai"), "URL must never be persisted to SQLite");
      } finally {
        db.close();
      }

      if (process.platform !== "win32") {
        assert.equal(received.length, 2);
        assert.equal(received[0].path, "/remote-control/register");
        assert.equal(received[0].body.url, "https://claude.ai/code/session_synthetic_42");
        assert.equal(received[0].body.harness, "claude-code");
        assert.ok(typeof received[0].body.launch_id === "string");
        assert.ok(typeof received[0].body.ttl_ms === "number" && received[0].body.ttl_ms > 0);
        assert.equal(received[1].path, "/remote-control/revoke");
        assert.equal(received[1].body.launch_id, received[0].body.launch_id);
      }
    } finally {
      if (process.platform !== "win32") {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  } finally {
    fs.rmSync(supHome, { recursive: true, force: true });
  }
});

test("Gap #16: doctor launch-policy drift check detects recipe, local MCP, and env conflicts in both inspectLaunchPolicyDrift and align supervise doctor", async () => {
  const homeDir = tmpDir("align-doc-home-");
  const wsHome = path.join(homeDir, ".align");
  const supHome = tmpDir("align-doc-sup-");
  const repoDir = tmpDir("align-doc-repo-");

  const policy = {
    default_tier: "fast" as const,
    max_effort_without_approval: "medium" as const,
    allow_cloud_sessions: "block" as const,
    allow_live_chrome: "block" as const,
    allow_remote_plugins: "block" as const,
    allowed_mcp_names: ["align-supervise"] as const,
    default_session_budget_usd: 10,
  };
  writeJson(path.join(wsHome, "hot", "launch-policy.json"), {
    v: 1,
    updated_at: "2026-12-25T15:00:00Z",
    default_workspace: "ws_doc",
    workspaces: { ws_doc: policy },
  });

  // Clean workspace reports no conflicts and lists allowed_mcp_names.
  const clean = inspectLaunchPolicyDrift({ policy, cwd: repoDir, homeDir, supervisionHome: supHome, env: {} });
  assert.deepEqual(clean.conflicts, []);
  assert.match(clean.summary, /mcp=\[align-supervise\]/);

  // Plant conflicts across (a) .align/recipes.json, (b) .mcp.json + ~/.claude/settings.json + ~/.codex/config.toml, (c) env.
  writeJson(path.join(repoDir, ".align", "recipes.json"), {
    recipes: {
      heavy_ui: { tier: "frontier", effort: "high", with: ["chrome-devtools"] },
      bad_recipe: { mode: "unrestricted" },
    },
  });
  writeJson(path.join(repoDir, ".mcp.json"), {
    mcpServers: { rogue_local: { command: "node", args: ["rogue.js"] } },
  });
  writeJson(path.join(homeDir, ".claude", "settings.json"), {
    mcpServers: { "align-supervise": { command: "align" }, unapproved_claude: { command: "npx" } },
    pluginUrls: ["https://plugins.example/remote.zip"],
  });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(homeDir, ".codex", "config.toml"),
    '[mcp_servers.codex_rogue]\ncommand = "node"\n[mcp_servers."align-supervise"]\ncommand = "align"\n',
    { mode: 0o600 },
  );

  const env = {
    HOME: homeDir,
    ALIGN_HOME: supHome,
    ANTHROPIC_API_KEY: "sk-synthetic-drift",
    ANTHROPIC_BASE_URL: "https://proxy.example.test",
    ALIGN_CLAUDE_MODEL_FAST: "custom-model",
  };
  const drift = inspectLaunchPolicyDrift({ policy, cwd: repoDir, homeDir, supervisionHome: supHome, env });
  const joined = drift.conflicts.join("\n");
  assert.match(joined, /bad_recipe.*rejected/);
  assert.match(joined, /heavy_ui.*effort "high" exceeds max_effort_without_approval "medium"/);
  assert.match(joined, /heavy_ui.*tier "frontier" exceeds default_tier "fast"/);
  assert.match(joined, /heavy_ui.*disallowed MCP profile\(s\): chrome-devtools/);
  assert.match(joined, /\.mcp\.json.*rogue_local/);
  assert.match(joined, /~\/\.claude\/settings\.json.*unapproved_claude/);
  assert.match(joined, /~\/\.claude\/settings\.json.*remote plugin URLs/);
  assert.match(joined, /~\/\.codex\/config\.toml.*codex_rogue/);
  assert.match(joined, /ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL/);
  assert.match(joined, /ALIGN_CLAUDE_MODEL_FAST/);

  // Verify `align supervise doctor` surfaces the WARN launch policy check with exact details.
  const checks = await superviseDoctor({
    env,
    workspaceHome: wsHome,
    cwd: repoDir,
    socketPath: path.join(supHome, "nonexistent.sock"),
  });
  const lpCheck = checks.find((c) => c.name === "launch policy");
  assert.ok(lpCheck, "supervise doctor must report launch policy check");
  assert.equal(lpCheck.level, "warn");
  assert.match(lpCheck.detail, /mcp=\[align-supervise\]/);
  assert.match(lpCheck.detail, /rogue_local/);
  assert.match(lpCheck.detail, /codex_rogue/);
  assert.match(lpCheck.detail, /ANTHROPIC_API_KEY/);
});
