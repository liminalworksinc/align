// Governed launch engine, built-in & untrusted repo recipes, workspace launch policy application,
// background/interactive/attach spawn helpers, and `align launch` / `align go` / `align attach` CLI.
// Every repo, mission, session, recipe, policy and payload in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { commandHelp } from "../../src/commands/common.ts";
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
import {
  applyWorkspaceLaunchPolicy,
  BUILTIN_RECIPES,
  loadRepoRecipes,
  loadTrustedRecipes,
  readWorkspaceLaunchPolicySnapshot,
  recipeDigest,
  resolveRecipe,
  validateRepoRecipe,
} from "../../src/supervision/engine/recipes.ts";
import { attachCommand, goCommand, launchCommand } from "../../src/supervision/launch-cli.ts";
import { MC_COMMANDS, mcCommand } from "../../src/supervision/mc-cli.ts";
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
import { MC_T0 as T0, missionIdFor, seedMission, seedSession } from "./mc-support/fixtures.ts";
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
