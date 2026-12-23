// A folder rule and the git worktrees of a repository in that folder (shared/rules.ts matchRule). Coding apps put them
// elsewhere (~/.codex/worktrees/<id>/<repo>, ../<repo>-fix), and a goal's hold has to reach the sessions there too.
// Real worktrees made with git; the built hook and CLI against test/fake-server.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readJson, writeJsonAtomic } from "../src/shared/fsx.ts";
import { layout, localId } from "../src/shared/layout.ts";
import { matchRule, readRules, ruleWithoutWorktree, rulesPath, setRule, type FolderRule } from "../src/shared/rules.ts";
import type { HotState } from "../src/shared/types.ts";
import { syncOnce } from "../src/sync.ts";
import { FakeServer } from "./fake-server.ts";
import { ctxFor, makeEnv, runCli, runHook, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } });

/** A repository with one commit, and a worktree of it next to it. */
function repoWithTree(root: string, name = "shop") {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "one");
  const tree = path.join(root, `${name}-fix`);
  git(repo, "worktree", "add", "-q", tree, "-b", "fix");
  fs.mkdirSync(path.join(tree, "src"));
  return { repo, tree };
}

describe("a folder rule and git worktrees", () => {
  test("a session in a worktree outside the shared folder is shared from its start, says why, and a hold on the goal blocks it", async () => {
    const fake = new FakeServer();
    await fake.start();
    const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
    cleanups.push(() => t.cleanup());
    cleanups.push(() => fake.stop());
    assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
    const { repo, tree } = repoWithTree(t.root);
    const args = ["share", "--dir", repo, "--workspace", "ws_acme", "--goal", "g_ship"];
    assert.match((await runCli(t, args)).stdout, /A git worktree of a repository in this folder counts as this folder, wherever it is on this computer\./, "said before the person confirms");
    assert.equal((await runCli(t, [...args, "--yes"])).code, 0);

    const sid = "cccccccc-1111-2222-3333-444444444444";
    const cwd = path.join(tree, "src");
    const start = JSON.parse(runHook(t, "claude", "SessionStart", { session_id: sid, source: "startup", cwd }).stdout);
    assert.match(start.systemMessage, /^Align: shared with Acme for "Ship [^"]*" \(folder rule for .*shop; this is a git worktree of a repository there\)\. Type `::align unshare`/);
    assert.match(start.hookSpecificOutput.additionalContext, /Ship/, "it opens with the goal");
    const ctx = ctxFor(t);
    cleanups.push(() => ctx.db.close());
    await syncOnce(ctx, { tailBudgetMs: 200 });
    const hot = readJson<HotState>(layout.hot(t.home, localId("claude-code", sid)))!;
    assert.equal(hot.share?.state, "shared");
    const tool = () => runHook(t, "claude", "PreToolUse", { session_id: sid, tool_name: "Read", tool_input: { file_path: path.join(cwd, "x") }, cwd }).stdout;
    assert.doesNotMatch(tool(), /"deny"/);
    fake.holdGoal("ws_acme", "g_ship", [hot.share!.session_key]);
    await waitFor(async () => (await syncOnce(ctx, { tailBudgetMs: 200 }), /"deny"/.test(tool())), 10_000, "held");
  });

  test("an older rule covers its folder alone: the worktree's session stays private and its person is told how to include it", async () => {
    const fake = new FakeServer();
    await fake.start();
    const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10" });
    cleanups.push(() => t.cleanup());
    cleanups.push(() => fake.stop());
    assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
    const { repo, tree } = repoWithTree(t.root);
    const { worktrees: _, ...older } = setRule(t.home, { dir: repo, workspace_id: "ws_acme", workspace_name: "Acme", goal_id: "g_ship", goal_title: "Ship" });
    writeJsonAtomic(rulesPath(t.home), { v: 1, rules: [older] });
    const start = JSON.parse(runHook(t, "claude", "SessionStart", { session_id: "s-old", source: "startup", cwd: tree }).stdout);
    assert.equal(start.hookSpecificOutput, undefined, "nothing of the goal: the session is private");
    assert.match(start.systemMessage, /this git worktree belongs to a repository you share with Acme .* so this session is private\. Type `::align share Ship the v2 onboarding flow` to share it toward that folder's goal\. .* run `align share --dir '?.*shop'? --workspace "Acme" --goal g_ship` again\./);
    // A goal its person can't share on, or none: the command names none.
    const none = { ...older, goal_id: null, goal_title: null };
    for (const [rules, goals] of [[[none], fake.goals.get("ws_acme")!], [[older], fake.goals.get("ws_acme")!.map((g) => ({ ...g, status: "achieved" as const, bindable: false }))]] as const) {
      writeJsonAtomic(rulesPath(t.home), { v: 1, rules });
      fake.goals.set("ws_acme", [...goals]);
      assert.equal((await runCli(t, ["goals", "--refresh"])).code, 0);
      assert.match(JSON.parse(runHook(t, "claude", "SessionStart", { session_id: `s-${rules[0].goal_id}`, source: "startup", cwd: tree }).stdout).systemMessage, /so this session is private\. Type `::align share` to share it\. To include/);
    }
    fake.goals.set("ws_acme", fake.goals.get("ws_acme")!.map((g) => ({ ...g, status: "active" as const, bindable: true })));
    assert.equal((await runCli(t, ["goals", "--refresh"])).code, 0);
    assert.match(JSON.parse(runHook(t, "claude", "SessionStart", { session_id: "s-in", source: "startup", cwd: repo }).stdout).systemMessage, /^Align: shared with Acme/, "the folder itself is shared as before");
    assert.match((await runCli(t, ["rules"])).stdout, /git worktrees elsewhere stay private/);
  });

  test("which folders count: worktrees of a repository in the folder, with relative links too; never a folder that only claims to be one, a clone, or another repository", () => {
    const t = makeEnv();
    cleanups.push(() => t.cleanup());
    const { repo, tree } = repoWithTree(t.root);
    const other = repoWithTree(t.root, "blog");
    const clone = path.join(t.root, "shop-clone");
    git(t.root, "clone", "-q", repo, clone);
    const claims = path.join(t.root, "claims");
    fs.mkdirSync(claims);
    fs.copyFileSync(path.join(tree, ".git"), path.join(claims, ".git"));
    const rules: FolderRule[] = [setRule(t.home, { dir: repo, workspace_id: "ws", workspace_name: "W", goal_id: null, goal_title: null })];
    const covered = (dir: string) => matchRule(rules, dir)?.dir === rules[0].dir;
    assert.deepEqual([repo, path.join(repo, ".git"), tree, path.join(tree, "src")].map(covered), [true, true, true, true]);
    assert.deepEqual([clone, claims, other.repo, other.tree, t.root].map(covered), [false, false, false, false, false]);

    // git 2.48 and later can write both links relative.
    const gitDir = /gitdir: (.*)/.exec(fs.readFileSync(path.join(tree, ".git"), "utf8"))![1];
    fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.relative(fs.realpathSync(tree), gitDir)}\n`);
    fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.relative(gitDir, path.join(fs.realpathSync(tree), ".git"))}\n`);
    assert.equal(covered(tree), true);

    // A folder of repositories covers their worktrees; the nearest rule wins, and a rule on the worktree itself wins over both.
    fs.mkdirSync(path.join(t.root, "all"));
    const parent = setRule(t.home, { dir: path.join(t.root, "all"), workspace_id: "ws2", workspace_name: "P", goal_id: null, goal_title: null });
    const inner = repoWithTree(path.join(t.root, "all"));
    const away = path.join(t.root, "elsewhere");
    git(inner.repo, "worktree", "add", "-q", away, "-b", "away");
    assert.equal(matchRule([...rules, parent], away)?.dir, parent.dir);
    const own = setRule(t.home, { dir: away, workspace_id: "ws3", workspace_name: "O", goal_id: null, goal_title: null });
    assert.equal(matchRule([...rules, parent, own], path.join(away))?.dir, own.dir);
    assert.equal(matchRule([own], inner.repo), null, "a rule on a worktree covers that worktree alone");
    assert.equal(ruleWithoutWorktree([parent], away), null);
    assert.equal(ruleWithoutWorktree([{ ...parent, worktrees: undefined }], away)?.dir, parent.dir);
  });

  test("two commands that change the rules at once: neither writes over what the other just confirmed", async () => {
    const t = makeEnv();
    cleanups.push(() => t.cleanup());
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "shared", "rules.ts");
    const rule = (name: string) => ({ dir: path.join(t.root, name), workspace_id: "ws", workspace_name: "W", goal_id: null, goal_title: null });
    fs.mkdirSync(`${rulesPath(t.home)}.lock`, { recursive: true });
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { setRule } from ${JSON.stringify(new URL(`file://${encodeURI(src)}`).href)}; process.stdout.write("on\\n"); setRule(${JSON.stringify(t.home)}, ${JSON.stringify(rule("a"))});`], { env: t.env, stdio: ["ignore", "pipe", "inherit"] });
    const ended = new Promise((r) => child.on("close", r));
    await new Promise((r) => child.stdout.once("data", r));
    await new Promise((r) => setTimeout(r, 200));
    writeJsonAtomic(rulesPath(t.home), { v: 1, rules: [{ ...rule("b"), created_at: new Date().toISOString() }] });
    fs.rmSync(`${rulesPath(t.home)}.lock`, { recursive: true });
    await ended;
    assert.deepEqual(readRules(t.home).map((r) => path.basename(r.dir)).sort(), ["a", "b"]);
  });
});
