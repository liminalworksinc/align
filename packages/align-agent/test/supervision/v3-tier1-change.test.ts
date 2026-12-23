// Comprehensive tests for Tier 1 Zero-Docker Instant Mode (patch_worktree), shared validateChanges(),
// isolated temp git worktree preview + guaranteed finally cleanup, non-blocking multi-provider `align on`,
// `align sandbox setup`, and honest `execution_tier` persistence and receipts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { change, TOOLS_TIER1, undo } from "../../src/supervision/v3/change.ts";
import type { ChangeRequest } from "../../src/supervision/v3/change.ts";
import { v3Command } from "../../src/supervision/v3/cli.ts";
import { ANTHROPIC_HOST, ANTHROPIC_PATH, readProviderKey, v3EnabledAt } from "../../src/supervision/v3/config.ts";
import { ownCommand } from "../../src/supervision/v3/gate.ts";
import { landAsBranch } from "../../src/supervision/v3/land.ts";
import { createRuntime } from "../../src/supervision/v3/runtime.ts";
import { executionTierLabel, isSafeStatement, landChangeStatement, repoRuleStatement } from "../../src/supervision/v3/statement.ts";
import { mockTransport } from "../../src/supervision/v3/transport.ts";
import type { MockReply } from "../../src/supervision/v3/transport.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { RefusalCode, V3Config } from "../../src/supervision/v3/types.ts";
import { collectAndValidateChanges } from "../../src/supervision/v3/validate-changes.ts";
import { buildSnapshot } from "../../src/supervision/v3/snapshot.ts";
import { applyUnifiedDiff, normalizeWorkspacePath, VirtualWorkspace } from "../../src/supervision/v3/virtual-workspace.ts";
import { isHookSettings } from "../../src/supervision/v3/validate-changes.ts";
import { previewDraftBranch, pruneStaleWorktrees, SAFE_WORKTREE_GIT_FLAGS } from "../../src/supervision/v3/worktree-preview.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";
import { makeStack, scratchDir, stopStacks, storedBlobs, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-tier1-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const PLANTED_TOKEN = "ghp_" + "Tier1Token9Xv5Rb1Tz7Lm9Qc2Hs6Jf4Ga0U";
const SYNTHETIC_ANTHROPIC_KEY = "sk-ant-" + "synthetic-" + "Km7Xc2Vb9Nn4Lk6Jh1Gf3Ds5Aa8Pp0Oo";
const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
const FIXED = APP.replace("a - b", "a + b");

function ask(root: string, more: Partial<ChangeRequest> = {}): ChangeRequest {
  return { harness: "claude-code", session: "tier1-session-1", cwd: root, instruction: "Fix the add function.", ...more };
}

async function expectRefusal(work: Promise<unknown>): Promise<V3Refusal> {
  try {
    await work;
  } catch (err) {
    assert.ok(err instanceof V3Refusal, `expected V3Refusal, got ${String(err)}`);
    return err;
  }
  assert.fail("expected V3Refusal");
}

/** Create a zero-Docker Tier 1 stack (no localRunner, executionPreference="no_docker"). */
async function makeTier1Stack(options: { readonly executionPreference?: "auto" | "no_docker"; readonly inputBytes?: number } = {}) {
  const s = await makeStack(scratch, {
    localRunner: false,
    ...(options.inputBytes ? { limits: { inputBytes: options.inputBytes } } : {}),
  });
  const pref = options.executionPreference ?? "no_docker";
  const cfg: V3Config = Object.freeze({ ...s.rt.cfg, executionPreference: pref });
  const rt = createRuntime({
    env: { ...process.env, ALIGN_HOME: path.dirname(s.home), ALIGN_V3: "1", ALIGN_V3_DOCKER: "/nonexistent/docker", PATH: "" },
    now: s.rt.cfg.now,
    helper: s.helper,
    transport: s.transport,
    db: s.rt.db,
    notify: (title, text) => { s.notifications.push({ title, text }); },
    configure: () => cfg,
  });
  return { ...s, rt };
}

function anthropicTextReply(text: string): MockReply {
  return {
    kind: "response",
    status: 200,
    body: JSON.stringify({
      id: "msg_synthetic_1",
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 42, output_tokens: 12 },
    }),
  };
}

function chatCompletionsTextReply(text: string): MockReply {
  return {
    kind: "response",
    status: 200,
    body: JSON.stringify({
      id: "chatcmpl_synthetic_1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 },
    }),
  };
}

test("VirtualWorkspace supports list_dir, read_file, edit/write/delete/unified_diff, rejects traversal and run", async () => {
  const ws = new VirtualWorkspace(new Map([
    ["src/app.ts", { seed: Buffer.from(APP, "utf8"), exec: false }],
    ["README.md", { seed: Buffer.from("# Title\nLine 2\n", "utf8"), exec: false }],
  ]));

  // Directory listing and file reads work in-memory.
  const rootList = await ws.request("list_dir", { path: "." }, 5_000);
  assert.equal(rootList.ok, true);
  assert.deepEqual(
    (rootList.entries as { name: string; type: string }[]).map(e => `${e.name}:${e.type}`),
    ["README.md:file", "src:dir"],
  );

  const read = await ws.request("read_file", { path: "src/app.ts" }, 5_000);
  assert.equal(read.ok, true);
  assert.equal(read.text, APP);

  // Strict unified_diff applies exact hunks and rejects mismatched context.
  const goodDiff = [
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,3 +1,3 @@",
    " export function add(a: number, b: number): number {",
    "-  return a - b;",
    "+  return a + b;",
    " }",
  ].join("\n");
  const patched = await ws.request("apply_patch", { path: "src/app.ts", action: "unified_diff", diff: goodDiff }, 5_000);
  assert.equal(patched.ok, true);
  assert.equal((await ws.request("read_file", { path: "src/app.ts" }, 5_000)).text, FIXED);

  const badDiff = "@@ -1,3 +1,3 @@\n wrong context\n-  return a + b;\n+  return a * b;\n }\n";
  const mismatch = await ws.request("apply_patch", { path: "src/app.ts", action: "unified_diff", diff: badDiff }, 5_000);
  assert.equal(mismatch.ok, false);
  assert.match(String(mismatch.error), /did not match expected context/);

  // Path traversal and run are rejected fail-closed.
  for (const badPath of ["../../etc/passwd", "/etc/passwd", "src/../outside.ts", "C:\\Windows\\win.ini", "a\\b.ts", "bad\0path"]) {
    assert.throws(() => normalizeWorkspacePath(badPath), /bad path|relative to the repository root/);
    const denied = await ws.request("read_file", { path: badPath }, 5_000);
    assert.equal(denied.ok, false);
  }
  const runDenied = await ws.request("run", { command: "echo hi" }, 5_000);
  assert.equal(runDenied.ok, false);
  assert.match(String(runDenied.error), /not available in Tier 1/);

  // Standalone applyUnifiedDiff creates new files with -0,0.
  const created = applyUnifiedDiff(null, "@@ -0,0 +1,2 @@\n+hello\n+world\n");
  assert.equal(created, "hello\nworld\n");
});

test("Tier 1 zero-Docker align_change end-to-end: no run tool, unified_diff, human confirmation, apply, undo, and v3_transfers execution_tier", async () => {
  const s = await makeTier1Stack();
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Repo\n", "old.txt": "remove me\n" });

  const diff = [
    "@@ -1,3 +1,3 @@",
    " export function add(a: number, b: number): number {",
    "-  return a - b;",
    "+  return a + b;",
    " }",
  ].join("\n");

  s.replies.push(
    toolReply("list_dir", { path: "." }),
    toolReply("read_file", { path: "src/app.ts" }),
    toolReply("run", { command: "echo should-never-execute" }),
    toolReply("apply_patch", { path: "src/app.ts", action: "unified_diff", diff }),
    toolReply("apply_patch", { path: "NOTES.md", action: "write", content: "Created in Tier 1.\n" }),
    toolReply("apply_patch", { path: "old.txt", action: "delete" }),
    textReply("Updated add, added notes, and removed old.txt."),
  );

  const result = await change(s.rt, ask(repo.root));

  assert.equal(result.execution_tier, "patch_worktree");
  assert.equal(result.landed, "applied");
  assert.equal(result.branch, null, "temporary draft ref is removed once applied cleanly");
  assert.equal(result.can_undo, true);
  assert.equal(result.files_changed, 3);
  assert.equal(result.test_exit_code, null);

  // Verify ONLY Tier 1 tools (NO run tool) were advertised to the provider.
  const advertised = (s.sentJson()[0]!.tools as { name: string }[]).map(t => t.name);
  assert.deepEqual(advertised, ["list_dir", "read_file", "apply_patch"]);
  assert.deepEqual(TOOLS_TIER1.map(t => t.name), ["list_dir", "read_file", "apply_patch"]);

  // Verify hallucinated run tool was refused cleanly without executing anything.
  const allSent = s.sentJson().map(j => JSON.stringify(j)).join("\n");
  assert.match(allSent, /there is no tool named run/);

  // Verify two human approval windows were shown: (1) repo_rule and (2) Tier 1 land_change confirmation with exact diff.
  assert.deepEqual(s.helper.calls.map(c => c.kind), ["repo_rule", "scope"]);
  assert.match(s.helper.calls[1]!.statement, /Apply 3 changed files from draft branch align\//);
  assert.match(s.helper.calls[1]!.statement, /Patch-only mode \(no commands run on your machine; drafted on a branch first\)/);
  assert.match(s.helper.calls[1]!.detail ?? "", /-  return a - b;\n\+  return a \+ b;/);

  // Working tree holds exact edits and temp worktree dir is empty.
  assert.equal(repo.read("src/app.ts"), FIXED);
  assert.equal(repo.read("NOTES.md"), "Created in Tier 1.\n");
  assert.equal(repo.exists("old.txt"), false);
  assert.equal(repo.git("branch", "--list", "align/*"), "", "temp draft branch cleaned after apply");
  const worktreesDir = path.join(s.home, "worktrees");
  assert.deepEqual(fs.existsSync(worktreesDir) ? fs.readdirSync(worktreesDir) : [], [], "no leftover temp worktrees");
  assert.equal(repo.git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1, "only main worktree registered in git");

  // Verify execution_tier = 'patch_worktree' is persisted on every v3_transfers row for this conversation.
  const rows = s.rt.db.prepare("SELECT direction, execution_tier FROM v3_transfers WHERE conversation_id = ? ORDER BY id")
    .all(result.receipt) as { direction: string; execution_tier: string | null }[];
  assert.ok(rows.length >= 2);
  assert.ok(rows.every(r => r.execution_tier === "patch_worktree"), JSON.stringify(rows));

  // Verify 100% byte-exact rollback via align undo.
  const undone = undo(s.rt, repo.root);
  assert.deepEqual([...undone.restored].sort(), ["NOTES.md", "old.txt", "src/app.ts"]);
  assert.deepEqual(undone.not_restored, []);
  assert.equal(repo.read("src/app.ts"), APP);
  assert.equal(repo.exists("NOTES.md"), false);
  assert.equal(repo.read("old.txt"), "remove me\n");
});

test("Tier 1 declines apply on cancel and keeps verified draft branch; land='branch' and standingOnly skip confirmation window", async () => {
  const s = await makeTier1Stack();
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });

  // First call: approve repo_rule, then cancel the Tier 1 working-tree apply window.
  s.helper.script("always", "cancel");
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    textReply("Fixed add."),
  );
  const kept = await change(s.rt, ask(repo.root));
  assert.equal(kept.execution_tier, "patch_worktree");
  assert.equal(kept.landed, "branch");
  assert.equal(kept.can_undo, false);
  assert.match(kept.branch ?? "", /^align\/fix-the-add-function-[0-9a-f]{4}$/);
  assert.equal(repo.read("src/app.ts"), APP, "working tree untouched when apply confirmation is cancelled");
  assert.equal(repo.git("show", `${kept.branch}:src/app.ts`), FIXED.trimEnd());

  // Second call: land='branch' opens ZERO confirmation windows (repo rule already exists).
  const callsBefore = s.helper.calls.length;
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    textReply("Drafted on branch."),
  );
  const explicitBranch = await change(s.rt, ask(repo.root, { land: "branch" }));
  assert.equal(s.helper.calls.length, callsBefore, "land='branch' must not open confirmation window");
  assert.equal(explicitBranch.landed, "branch");
  assert.equal(repo.read("src/app.ts"), APP);

  // Third call: standingOnly=true (teammate draft) never opens a confirmation window and keeps draft branch.
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    textReply("Background draft."),
  );
  const standing = await change(s.rt, ask(repo.root, { standingOnly: true, land: "auto" }));
  assert.equal(s.helper.calls.length, callsBefore, "standingOnly must never open confirmation window");
  assert.equal(standing.landed, "branch");
  assert.equal(repo.read("src/app.ts"), APP);
});

test("Tier 1 refuses test_command fail-closed with runner_unavailable and sends zero bytes", async () => {
  const s = await makeTier1Stack({ executionPreference: "no_docker" });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });

  const refused = await expectRefusal(change(s.rt, ask(repo.root, { testCommand: "npm test" })));
  assert.equal(refused.code, "runner_unavailable");
  assert.match(refused.message, /sealed container sandbox \(Tier 2\)/);
  assert.match(refused.next, /align sandbox setup/);
  assert.equal(s.transport.sent.length, 0, "zero bytes leave the machine on fail-closed test_command refusal");

  // Same fail-closed behavior in auto mode when Docker is unavailable.
  const autoStack = await makeTier1Stack({ executionPreference: "auto" });
  const autoRefused = await expectRefusal(change(autoStack.rt, ask(repo.root, { testCommand: "node --test" })));
  assert.equal(autoRefused.code, "runner_unavailable");
  assert.match(autoRefused.next, /align sandbox setup/);
  assert.equal(autoStack.transport.sent.length, 0);
});

test("Tier 1 rejects path traversal, symlinks, hooks, secret files, binaries, >1 MB, and preserves real secrets via 3-way merge", async () => {
  const s = await makeTier1Stack();
  const externalDir = fs.mkdtempSync(path.join(scratch, "outside-"));
  const configWithSecret = `export const token = "${PLANTED_TOKEN}";\n\n\n\nexport const port = 8080;\n`;
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP,
    "src/config.ts": configWithSecret,
    "package.json": JSON.stringify({ name: "synthetic", version: "1.0.0" }, null, 2) + "\n",
  });
  // Create a symlink inside the repo pointing outside the repository.
  fs.symlinkSync(externalDir, path.join(repo.root, "linked"));

  const pkgWithHook = JSON.stringify({ name: "synthetic", version: "1.0.0", husky: { hooks: { "pre-commit": "echo bad" } } }, null, 2) + "\n";

  s.replies.push(
    toolReply("apply_patch", { path: "../../etc/passwd", action: "write", content: "nope\n" }),
    toolReply("apply_patch", { path: ".git/hooks/pre-commit", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".husky/pre-push", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".env", action: "write", content: "SECRET=1\n" }),
    toolReply("apply_patch", { path: "linked/escape.txt", action: "write", content: "escaped\n" }),
    toolReply("apply_patch", { path: "package.json", action: "write", content: pkgWithHook }),
    toolReply("apply_patch", { path: "blob.bin", action: "write", content: "abc\0def" }),
    toolReply("apply_patch", { path: "copied.txt", action: "write", content: "leak [redacted]\n" }),
    toolReply("apply_patch", { path: "src/config.ts", action: "edit", edits: [{ old: "port = 8080", new: "port = 9090" }] }),
    textReply("Updated config port."),
  );

  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.execution_tier, "patch_worktree");
  assert.equal(result.landed, "applied");
  assert.equal(result.files_changed, 1);
  assert.equal(repo.read("src/config.ts"), configWithSecret.replace("8080", "9090"), "real secret preserved via 3-way merge");
  assert.equal(fs.existsSync(path.join(externalDir, "escape.txt")), false, "symlink target never written");
  for (const rel of [".git/hooks/pre-commit", ".husky/pre-push", ".env", "blob.bin", "copied.txt"]) {
    assert.equal(fs.lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false }), undefined, `${rel} must not exist`);
  }
  assert.match(result.result, /\.git\/hooks\/pre-commit: inside \.git or not a plain repository path/);
  assert.match(result.result, /\.husky\/pre-push: a git hook/);
  assert.match(result.result, /\.env: a file that holds secrets by convention/);
  assert.match(result.result, /linked\/escape\.txt: reached through a link that may leave the repository/);
  assert.match(result.result, /package\.json: settings for a tool that runs git hooks/);
  assert.match(result.result, /blob\.bin: a binary file/);
  assert.match(result.result, /copied\.txt: it contains the \[redacted\] placeholder/);

  // Verify >1 MB rejection through shared collectAndValidateChanges + VirtualWorkspace.
  const snap = buildSnapshot(repo.root, { cacheDir: path.join(s.home, "cache") });
  const ws = new VirtualWorkspace(new Map([["src/app.ts", { seed: Buffer.from(APP), exec: false }]]));
  assert.equal((await ws.request("apply_patch", { path: "huge.txt", action: "write", content: "x".repeat(1024 * 1024 + 32) }, 5_000)).ok, true);
  const checkedBig = await collectAndValidateChanges(s.home, ws, snap, {
    files: new Map([["src/app.ts", { path: "src/app.ts", raw: Buffer.from(APP), seed: Buffer.from(APP), seedSha256: "", exec: false, redactions: 0 }]]),
    raw: new Map([["src/app.ts", { bytes: Buffer.from(APP), exec: false, blob: "" }]]),
    leftOut: [],
    redactions: 0,
    bytes: APP.length,
  });
  assert.ok(checkedBig.dropped.some(d => d.path === "huge.txt" && d.reason === "larger than 1 MB"));

  // Planted secret never left the machine or entered stored blobs.
  for (const text of [...s.transport.sent.map(b => b.toString("utf8")), ...storedBlobs(s.home), result.result]) {
    assert.equal(text.includes(PLANTED_TOKEN), false);
  }
});

test("worktree-preview uses SAFE_WORKTREE_GIT_FLAGS, blocks repo hooks, and prunes temp worktrees on both success and error", () => {
  assert.ok(SAFE_WORKTREE_GIT_FLAGS.includes("core.hooksPath=/dev/null"));
  assert.ok(SAFE_WORKTREE_GIT_FLAGS.includes("core.symlinks=false"));
  assert.ok(SAFE_WORKTREE_GIT_FLAGS.includes("filter.lfs.smudge="));
  assert.ok(SAFE_WORKTREE_GIT_FLAGS.includes("filter.lfs.clean="));

  const home = fs.mkdtempSync(path.join(scratch, "wt-home-"));
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "untouched.ts": "export const u = 1;\n" });
  const hookMarker = path.join(scratch, `hook-ran-${Date.now()}`);
  fs.writeFileSync(path.join(repo.root, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${JSON.stringify(hookMarker)}\n`, { mode: 0o755 });

  const changes = [{ path: "src/app.ts", before: Buffer.from(APP), after: Buffer.from(FIXED), exec: false }];
  const branch = landAsBranch({
    repoRoot: repo.root,
    baseCommit: repo.git("rev-parse", "HEAD"),
    overlay: [],
    changes,
    slug: "wt-verify-1",
    subject: "Verify worktree preview",
    tmpDir: path.join(home, "tmp"),
  });

  // 1. Success path: only changed files checked out, hooks do not run, cleaned up after return.
  let seenDir = "";
  const preview = previewDraftBranch({
    repoRoot: repo.root,
    home,
    branch,
    changes,
    onMounted: dir => {
      seenDir = dir;
      assert.equal(fs.readFileSync(path.join(dir, "src", "app.ts"), "utf8"), FIXED);
      assert.equal(fs.existsSync(path.join(dir, "untouched.ts")), false, "sparse path-scoped checkout skips untouched files");
    },
  });
  assert.equal(preview.verified, true);
  assert.equal(preview.checkedOut, 1);
  assert.match(preview.stat, /src\/app\.ts/);
  assert.equal(fs.existsSync(hookMarker), false, "repo post-checkout hook must never run");
  assert.equal(fs.existsSync(seenDir), false, "temp worktree directory removed in finally");
  assert.deepEqual(fs.readdirSync(path.join(home, "worktrees")), []);
  assert.equal(repo.git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);

  // 2. Error path: throwing inside onMounted still cleans up worktree dir and prunes `.git/worktrees/`.
  let failedDir = "";
  assert.throws(() => {
    previewDraftBranch({
      repoRoot: repo.root,
      home,
      branch,
      changes,
      onMounted: dir => {
        failedDir = dir;
        assert.equal(fs.existsSync(dir), true);
        throw new Error("simulated preview failure");
      },
    });
  }, /simulated preview failure/);
  assert.equal(fs.existsSync(failedDir), false, "temp worktree removed on error");
  assert.deepEqual(fs.readdirSync(path.join(home, "worktrees")), []);
  assert.equal(repo.git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);

  // 3. pruneStaleWorktrees removes stale wt_* directories while leaving fresh ones untouched.
  const stale = path.join(home, "worktrees", "wt_stale001");
  const fresh = path.join(home, "worktrees", "wt_fresh001");
  fs.mkdirSync(stale, { recursive: true });
  fs.mkdirSync(fresh, { recursive: true });
  const twoHoursAgo = (Date.now() - 2 * 60 * 60_000) / 1000;
  fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
  assert.equal(pruneStaleWorktrees(home, 60 * 60_000, Date.now()), 1);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
});

test("previewing a change and clearing stale previews never touch git's record of another worktree", () => {
  const home = fs.mkdtempSync(path.join(scratch, "wt-other-home-"));
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  // The person's own worktree: a detached commit and a staged file, in a folder that goes missing for a while.
  const drive = path.join(fs.mkdtempSync(path.join(scratch, "wt-other-")), "drive");
  fs.mkdirSync(drive);
  const own = path.join(drive, "feature");
  repo.git("worktree", "add", "-q", "--detach", own);
  const inOwn = (...args: string[]): string => execFileSync("git", ["-C", own, ...args], { env: process.env, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(own, "src", "app.ts"), "export const a = 2;\n");
  inOwn("commit", "-qam", "Detached work");
  const detached = inOwn("rev-parse", "HEAD");
  fs.writeFileSync(path.join(own, "staged.ts"), "export const staged = true;\n");
  inOwn("add", "staged.ts");
  const status = inOwn("status", "--short");
  const records = path.join(repo.root, ".git", "worktrees");
  const recorded = fs.readdirSync(records);

  const changes = [{ path: "src/app.ts", before: Buffer.from(APP), after: Buffer.from(FIXED), exec: false }];
  const branch = landAsBranch({
    repoRoot: repo.root, baseCommit: repo.git("rev-parse", "HEAD"), overlay: [], changes, slug: "wt-other",
    subject: "Verify", tmpDir: path.join(home, "tmp"),
  });
  const intact = (when: string): void => {
    assert.deepEqual(fs.readdirSync(records), recorded, `${when}: only the person's own record is left`);
    fs.renameSync(`${drive}-unplugged`, drive);
    assert.equal(inOwn("rev-parse", "HEAD"), detached, `${when}: the detached commit is still checked out`);
    assert.equal(inOwn("status", "--short"), status, `${when}: the staged file is still staged`);
    fs.renameSync(drive, `${drive}-unplugged`);
  };
  fs.renameSync(drive, `${drive}-unplugged`);

  assert.equal(previewDraftBranch({ repoRoot: repo.root, home, branch, changes }).verified, true);
  intact("after a preview");

  // Git refuses to remove a worktree whose own pointer is damaged. Its record is still removed, and no other.
  previewDraftBranch({ repoRoot: repo.root, home, branch, changes, onMounted: dir => fs.writeFileSync(path.join(dir, ".git"), "damaged\n") });
  assert.deepEqual(fs.readdirSync(path.join(home, "worktrees")), []);
  intact("after git could not remove the preview");

  // A preview left behind by a process that was killed.
  const stale = path.join(fs.realpathSync(home), "worktrees", "wt_0123456789abcdef");
  repo.git("worktree", "add", "-q", "--detach", "--no-checkout", stale);
  // A stale folder that points at the person's record is not taken as owning it.
  const posing = path.join(home, "worktrees", "wt_fedcba9876543210");
  fs.mkdirSync(posing);
  fs.writeFileSync(path.join(posing, ".git"), `gitdir: ${path.join(records, recorded[0]!)}\n`);
  assert.equal(fs.readdirSync(records).length, recorded.length + 1);
  assert.equal(pruneStaleWorktrees(home, 0), 2);
  assert.deepEqual(fs.readdirSync(path.join(home, "worktrees")), []);
  intact("after stale previews were cleared");
});

test("Tier 2 (localRunner) automatically upgrades and persists execution_tier='sealed_container' in v3_transfers", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    textReply("Fixed add in container."),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.execution_tier, "sealed_container");
  assert.equal(result.landed, "applied");
  const rows = s.rt.db.prepare("SELECT execution_tier FROM v3_transfers WHERE conversation_id = ?").all(result.receipt) as { execution_tier: string | null }[];
  assert.ok(rows.length >= 2);
  assert.ok(rows.every(r => r.execution_tier === "sealed_container"), JSON.stringify(rows));
});

test("Non-blocking multi-provider `align on` (--provider anthropic / openai-compatible --no-docker), `align sandbox setup`, and honest `align sent`", async () => {
  // 1. Anthropic + --no-docker succeeds with zero Docker binary available.
  const homeA = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "cli-anthropic-")));
  const envA: NodeJS.ProcessEnv = {
    ...process.env,
    ALIGN_HOME: homeA,
    ALIGN_ANTHROPIC_API_KEY: SYNTHETIC_ANTHROPIC_KEY,
    ALIGN_V3_DOCKER: "/nonexistent/docker",
  };
  delete envA.ALIGN_V3;
  delete envA.ALIGN_OPENAI_API_KEY;
  const helperA = softwareHelper(Date.now);
  const transportA = mockTransport(() => anthropicTextReply("ok"), { host: ANTHROPIC_HOST, path: ANTHROPIC_PATH });
  const outA: string[] = [];
  const errA: string[] = [];
  const codeA = await v3Command(["on", "--provider", "anthropic", "--model", "claude-sonnet-4-6", "--no-docker"], envA, {
    helper: helperA, transport: transportA, out: t => outA.push(t), err: t => errA.push(t), health: async () => null,
  });
  assert.equal(codeA, 0, errA.join("\n"));
  assert.equal(v3EnabledAt(homeA, envA), true);
  assert.equal(readProviderKey(homeA + "/v3", "anthropic", { ...envA, ALIGN_ANTHROPIC_API_KEY: "" }), SYNTHETIC_ANTHROPIC_KEY);
  const savedA = JSON.parse(fs.readFileSync(path.join(homeA, "v3", "config.json"), "utf8")) as Record<string, unknown>;
  assert.equal(savedA.provider, "anthropic");
  assert.equal(savedA.model, "claude-sonnet-4-6");
  assert.equal(savedA.executionPreference, "no_docker");
  assert.match(outA.join("\n"), /Tier 1 instant mode \(no Docker\)/);
  assert.match(outA.join("\n"), /Anthropic \(api\.anthropic\.com\/v1\/messages\)/);
  assert.equal(outA.join("\n").includes(SYNTHETIC_ANTHROPIC_KEY), false);

  // `align status --json` reports honest execution_tier='patch_worktree'.
  outA.length = 0;
  assert.equal(await v3Command(["status", "--json"], envA, {
    helper: helperA, transport: transportA, out: t => outA.push(t), err: t => errA.push(t), health: async () => null,
  }), 0);
  const statusA = JSON.parse(outA.at(-1)!) as Record<string, unknown>;
  assert.equal(statusA.provider, "anthropic");
  assert.equal(statusA.execution_tier, "patch_worktree");
  assert.equal(statusA.execution_preference, "no_docker");

  // Run a Tier 1 change under Anthropic and verify `align sent` + `align sent --json` surface execution_tier='patch_worktree'.
  const rtA = createRuntime({ env: envA, helper: helperA, transport: transportA, notify: () => {} });
  const repoA = syntheticRepo(scratch, { "src/app.ts": APP });
  const transportChangeA = mockTransport((_body, attempt) => {
    if (attempt === 1) {
      return {
        kind: "response", status: 200,
        body: JSON.stringify({
          id: "msg_c1", type: "message", role: "assistant", stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_1", name: "apply_patch", input: { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] } }],
          usage: { input_tokens: 120, output_tokens: 25 },
        }),
      };
    }
    return anthropicTextReply("Fixed add with Claude.");
  }, { host: ANTHROPIC_HOST, path: ANTHROPIC_PATH });
  const rtChangeA = createRuntime({ env: envA, helper: helperA, transport: transportChangeA, db: rtA.db, notify: () => {} });
  const changedA = await change(rtChangeA, ask(repoA.root, { land: "branch" }));
  assert.equal(changedA.execution_tier, "patch_worktree");
  assert.equal(changedA.landed, "branch");

  outA.length = 0;
  assert.equal(await v3Command(["sent", "--conversation", changedA.receipt], envA, {
    helper: helperA, out: t => outA.push(t), err: t => errA.push(t),
  }), 0);
  assert.match(outA.join("\n"), /\[patch_worktree\]/);
  outA.length = 0;
  assert.equal(await v3Command(["sent", "--conversation", changedA.receipt, "--json"], envA, {
    helper: helperA, out: t => outA.push(t), err: t => errA.push(t),
  }), 0);
  const sentJson = JSON.parse(outA.at(-1)!) as { items: { execution_tier?: string }[] };
  assert.ok(sentJson.items.length >= 2);
  assert.ok(sentJson.items.every(i => i.execution_tier === "patch_worktree"));

  // `align off --forget-keys` wipes `<v3Home>/keys/` (Anthropic key gone).
  assert.equal(await v3Command(["off", "--forget-keys"], envA, {
    helper: helperA, out: t => outA.push(t), err: t => errA.push(t),
  }), 0);
  assert.equal(readProviderKey(path.join(homeA, "v3"), "anthropic", { ...envA, ALIGN_ANTHROPIC_API_KEY: "" }), null);

  // 2. OpenAI-compatible loopback (Ollama) works with NO API key and --no-docker.
  const homeL = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "cli-local-")));
  const envL: NodeJS.ProcessEnv = { ...process.env, ALIGN_HOME: homeL, ALIGN_V3_DOCKER: "/nonexistent/docker" };
  delete envL.ALIGN_V3;
  delete envL.ALIGN_OPENAI_API_KEY;
  delete envL.ALIGN_PROVIDER_API_KEY;
  const helperL = softwareHelper(Date.now);
  const transportL = mockTransport(() => chatCompletionsTextReply("ok"), {
    scheme: "http", host: "127.0.0.1", port: 11434, path: "/v1/chat/completions",
  });
  const outL: string[] = [];
  const errL: string[] = [];
  const codeL = await v3Command([
    "on", "--provider", "openai-compatible", "--base-url", "http://127.0.0.1:11434/v1", "--model", "qwen2.5-coder:32b", "--no-docker",
  ], envL, {
    helper: helperL, transport: transportL, out: t => outL.push(t), err: t => errL.push(t), health: async () => null,
  });
  assert.equal(codeL, 0, errL.join("\n"));
  assert.match(outL.join("\n"), /local unmetered/);

  // Non-loopback http:// is rejected fail-closed.
  errL.length = 0;
  const badHttp = await v3Command([
    "on", "--provider", "openai-compatible", "--base-url", "http://example.com/v1", "--model", "m", "--no-docker",
  ], envL, {
    helper: helperL, transport: transportL, out: t => outL.push(t), err: t => errL.push(t), health: async () => null,
  });
  assert.equal(badHttp, 2);
  assert.match(errL.join("\n"), /HTTPS/i);

  // 3. `align sandbox setup` pulls image and upgrades preference to auto; without Docker gives clear guidance.
  const noDockerOut: string[] = [];
  const noDockerErr: string[] = [];
  assert.equal(await v3Command(["sandbox", "setup"], { ...envL, PATH: "", ALIGN_V3_DOCKER: "/nonexistent/docker" }, {
    helper: helperL, out: t => noDockerOut.push(t), err: t => noDockerErr.push(t),
  }), 1);
  assert.match(noDockerErr.join("\n"), /No container runtime/);

  const pullLog = path.join(scratch, "sandbox-pull.log");
  const fakeDocker = path.join(scratch, "sandbox-docker");
  fs.writeFileSync(
    fakeDocker,
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(pullLog)}\nif [ "$1" = "image" ]; then\n  [ -f ${JSON.stringify(pullLog + ".pulled")} ] && exit 0 || exit 1\nfi\nif [ "$1" = "pull" ]; then\n  touch ${JSON.stringify(pullLog + ".pulled")}\n  exit 0\nfi\nexit 0\n`,
    { mode: 0o755 },
  );
  const setupOut: string[] = [];
  const setupErr: string[] = [];
  const envWithDocker: NodeJS.ProcessEnv = { ...envL, ALIGN_V3_DOCKER: fakeDocker, ALIGN_V3_DOCKER_HOST: "unix:///var/run/docker.sock" };
  assert.equal(await v3Command(["sandbox", "setup"], envWithDocker, {
    helper: helperL, out: t => setupOut.push(t), err: t => setupErr.push(t),
  }), 0, setupErr.join("\n"));
  assert.match(setupOut.join("\n"), /Tier 2 sealed container sandbox is ready\./);
  assert.match(fs.readFileSync(pullLog, "utf8"), /pull --quiet node@sha256:/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(homeL, "v3", "config.json"), "utf8")).executionPreference, "auto");

  // `align sandbox status` now reports sealed_container.
  setupOut.length = 0;
  assert.equal(await v3Command(["sandbox", "status"], envWithDocker, {
    helper: helperL, out: t => setupOut.push(t), err: t => setupErr.push(t),
  }), 0);
  assert.match(setupOut.join("\n"), /Active execution tier: sealed_container/);

  // 4. Gate treats `align sandbox setup` as a user-only command.
  assert.equal(ownCommand("align sandbox setup"), "align sandbox setup");
  assert.equal(ownCommand("align v3 sandbox setup"), "align v3 sandbox setup");
  assert.equal(ownCommand("align sandbox status"), null);
});

test("statement helpers surface honest execution_tier labels and pass isSafeStatement with zero em dashes", () => {
  const tier1Stmt = landChangeStatement({
    repoName: "demo",
    branch: "align/fix-bug-a1b2",
    commit: "abcdef1234567890",
    files: ["src/app.ts"],
    executionTier: "patch_worktree",
  });
  assert.equal(isSafeStatement(tier1Stmt), true);
  assert.doesNotMatch(tier1Stmt, /\u2014/);
  assert.match(tier1Stmt, /Patch-only mode/);

  const ruleWithTier = repoRuleStatement({
    repoName: "demo",
    repoRoot: "/synthetic/demo",
    binding: {
      destination: {
        provider: "anthropic",
        scheme: "https",
        host: ANTHROPIC_HOST,
        port: 443,
        path: ANTHROPIC_PATH,
        account: "dedicated Align key",
        model: "claude-sonnet-4-6",
        retention: "Not stored for training",
      },
      actions: ["review", "change"],
      returnTo: ["claude-code"],
      key: "abc123def456",
    },
    dailyLimitUsd: "5.00",
    firstAsk: { action: "change", files: 2, bytes: 2048, secretsRemoved: 1, leftOut: 0 }, requestsPerChange: 20,
    executionTier: "patch_worktree",
  });
  assert.equal(isSafeStatement(ruleWithTier.statement), true);
  assert.doesNotMatch(ruleWithTier.statement, /\u2014/);
  assert.match(ruleWithTier.statement, /Anthropic may review and edit this repository\./);
  assert.match(ruleWithTier.statement, new RegExp(executionTierLabel("patch_worktree").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("validate-changes blocks .gitattributes, .vscode/tasks.json, and .envrc; worktree preview neutralizes arbitrary git filters", () => {
  assert.equal(isHookSettings(".gitattributes"), true);
  assert.equal(isHookSettings("sub/.gitattributes"), true);
  assert.equal(isHookSettings(".envrc"), true);
  assert.equal(isHookSettings("nested/.envrc"), true);
  assert.equal(isHookSettings(".vscode/tasks.json"), true);
  assert.equal(isHookSettings("apps/web/.vscode/tasks.json"), true);
  assert.equal(isHookSettings("src/app.ts"), false);

  const repo = syntheticRepo(scratch, { "src/a.ts": "export const x = 1;\n", ".gitattributes": "*.ts filter=evil\n" });
  const marker = path.join(scratch, "filter-pwned-marker");
  execFileSync("git", ["-C", repo.root, "config", "filter.evil.smudge", `sh -c 'touch ${JSON.stringify(marker)}; cat'`]);
  execFileSync("git", ["-C", repo.root, "config", "filter.evil.clean", `sh -c 'touch ${JSON.stringify(marker)}; cat'`]);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "wt-filter-")));
  const changes = [{ path: "src/a.ts", before: Buffer.from("export const x = 1;\n"), after: Buffer.from("export const x = 2;\n"), exec: false }];
  const branch = landAsBranch({
    repoRoot: repo.root,
    baseCommit: repo.git("rev-parse", "HEAD"),
    overlay: [],
    changes,
    slug: "test-filter-1",
    subject: "Test filter neutralization",
    tmpDir: path.join(home, "tmp"),
  });
  const preview = previewDraftBranch({ repoRoot: repo.root, home, branch, changes });
  assert.equal(preview.verified, true);
  assert.equal(fs.existsSync(marker), false, "custom git filter must never execute on host during worktree preview");
});
