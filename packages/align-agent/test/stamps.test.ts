// Stamps (LIM-2510, docs/v2/WIRE.md): which goal version a shared session had in context when it made a
// commit. Real hooks, real git and a real sync pass against the fake server.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { sessionKey } from "../src/keys.ts";
import { localId } from "../src/shared/layout.ts";
import { patchId, type StampRow } from "../src/stamps.ts";
import { FakeServer } from "./fake-server.ts";
import { claudeAssistant, claudeUser, CLI, ctxFor, HOOK, makeEnv, runCli, runCliAsPerson, usage, writeLines, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function world() {
  const fake = new FakeServer();
  await fake.start();
  cleanups.push(() => fake.stop());
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
  cleanups.push(() => t.cleanup());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  return { fake, t };
}

const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function repoIn(t: TestEnv, name: string): string {
  const dir = path.join(t.root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "T");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return fs.realpathSync(dir);
}

interface S { sid: string; lid: string; cwd: string }
const hook = (t: TestEnv, s: S, event: string, input: Record<string, unknown>) =>
  spawnSync(process.execPath, [HOOK, "claude", event, ...(event === "PreToolUse" ? ["--post-tool-use"] : [])], { input: JSON.stringify({ session_id: s.sid, cwd: s.cwd, ...input }), env: t.env, encoding: "utf8", timeout: 10_000 }).stdout;
let n = 0;
let calls = 0;
const prompt = (t: TestEnv, s: S) => hook(t, s, "UserPromptSubmit", { prompt_id: `p${++calls}`, prompt: "go on" });
async function session(t: TestEnv, cwd: string, share: string[] | null = []): Promise<S> {
  const sid = `${String(++n).padStart(8, "d")}-1111-2222-3333-444444444444`;
  const s = { sid, lid: localId("claude-code", sid), cwd };
  hook(t, s, "SessionStart", { source: "startup" });
  prompt(t, s);
  if (share) {
    const r = await runCliAsPerson(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2", ...share, "--yes"]);
    assert.equal(r.code, 0, r.stderr);
    prompt(t, s);
  }
  return s;
}
/** The session's own `git commit` tool call. Returns the commit's SHA. */
function commit(t: TestEnv, s: S, file: string, subject: string, body = `${file} ${subject}\n`): string {
  const call = { tool_name: "Bash", tool_input: { command: `git add -A && git commit -m '${subject}'` }, tool_use_id: `toolu_${++calls}` };
  hook(t, s, "PreToolUse", call);
  fs.writeFileSync(path.join(s.cwd, file), body);
  git(s.cwd, "add", "-A");
  git(s.cwd, "commit", "-qm", subject);
  hook(t, s, "PostToolUse", call);
  return git(s.cwd, "rev-parse", "HEAD");
}
/** The CLI run inside `cwd`. */
const cliIn = (t: TestEnv, cwd: string, args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: t.env, encoding: "utf8", timeout: 20_000 });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status };
};
const sync = async (t: TestEnv) => assert.equal((await runCli(t, ["sync"])).code, 0);
const rows = (t: TestEnv): StampRow[] => {
  const ctx = ctxFor(t);
  try {
    return ctx.db.prepare("SELECT * FROM stamps ORDER BY at").all() as unknown as StampRow[];
  } finally {
    ctx.db.close();
  }
};
const launch = (fake: FakeServer, key: string) => {
  const goal = structuredClone(fake.bumpGoal("ws_acme", "g_ship"));
  fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [key], goal, binding: null });
  return goal.version;
};
const keyOf = (t: TestEnv, s: S) => {
  const ctx = ctxFor(t);
  try {
    return sessionKey(ctx.secret, "ws_acme", "claude-code", s.sid);
  } finally {
    ctx.db.close();
  }
};

describe("which goal version a commit was made under", () => {
  test("a launch on its way counts only once the session has it, in one spending period; nothing but metadata goes up", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "CANARY-REPO");
    git(repo, "checkout", "-qb", "CANARY-BRANCH");
    const s = await session(t, repo, ["--signals"]);
    const start = fake.goals.get("ws_acme")!.find((g) => g.id === "g_ship")!.version;
    const first = commit(t, s, "CANARY-FILE.txt", "CANARY-SUBJECT one");
    const next = launch(fake, keyOf(t, s));
    const second = commit(t, s, "b.txt", "CANARY-SUBJECT two"); // launched, not received
    await sync(t);
    prompt(t, s); // received
    const third = commit(t, s, "c.txt", "CANARY-SUBJECT three");
    await sync(t);
    assert.deepEqual(rows(t).map((r) => [r.commit_sha, r.goal_version, r.uploaded]), [[first, start, 1], [second, start, 1], [third, next, 1]]);
    assert.equal(new Set(rows(t).map((r) => r.epoch_id)).size, 1);
    assert.deepEqual(fake.stamps.map((x) => [x.commit, x.goal_version]), [[first, start], [second, start], [third, next]]);
    assert.ok(fake.stamps[2].receipts > 0, "the receipt for the new version arrived before the stamp that names it");
    const sent = fake.raw.filter((r) => r.path.endsWith("/stamps")).map((r) => r.text).join("\n");
    assert.ok(sent.length > 0);
    assert.doesNotMatch(sent, /CANARY|\.txt|Ship the v2/);
    assert.deepEqual(Object.keys(JSON.parse(fake.raw.find((r) => r.path.endsWith("/stamps"))!.text).stamps[0]).sort(), ["at", "commit", "epoch_id", "goal_id", "goal_version", "model", "patch_id"]);
    // Sent once.
    await sync(t);
    assert.equal(fake.stamps.length, 3);
  });

  test("a private session's commits, a commit that failed and one made by hand leave no stamp", async () => {
    const { fake, t } = await world();
    const a = repoIn(t, "private");
    const b = repoIn(t, "shared");
    const secret = await session(t, a, null);
    commit(t, secret, "x.txt", "Private work");
    const s = await session(t, b);
    const call = { tool_name: "Bash", tool_input: { command: "git commit -m 'Nothing to commit'" }, tool_use_id: "toolu_failed" };
    hook(t, s, "PreToolUse", call);
    hook(t, s, "PostToolUseFailure", { ...call, error: "Exit code 1" });
    git(b, "commit", "-q", "--allow-empty", "-m", "By hand");
    await sync(t);
    assert.deepEqual(rows(t), []);
    assert.equal(fake.raw.filter((r) => r.path.endsWith("/stamps")).length, 0);
    const r = await runCli(t, ["stamp", git(b, "rev-parse", "HEAD")]);
    assert.match(r.stdout, /no record/);
  });

  test("a commit either of two shared sessions could have made is ambiguous: kept here, never sent", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "both");
    const a = await session(t, repo);
    const b = await session(t, repo);
    const other = { tool_name: "Bash", tool_input: { command: "git commit -m 'Same words'" }, tool_use_id: "toolu_other" };
    hook(t, b, "PreToolUse", other);
    const sha = commit(t, a, "a.txt", "Same words");
    await sync(t);
    hook(t, b, "PostToolUse", other);
    await sync(t);
    assert.ok(rows(t).length >= 1);
    assert.ok(rows(t).every((r) => r.commit_sha === sha && r.ambiguous === 1));
    assert.deepEqual(fake.stamps, []);
    assert.match((await runCli(t, ["stamp", sha])).stdout, /ambiguous/);
  });

  test("two commits with one subject each keep their own stamp, though they reach the sync together", async () => {
    const { t } = await world();
    const repo = repoIn(t, "twice");
    const s = await session(t, repo);
    const shas = [commit(t, s, "a.txt", "wip"), commit(t, s, "b.txt", "wip")];
    await sync(t);
    assert.deepEqual(rows(t).map((r) => [r.commit_sha, r.ambiguous]), shas.map((x) => [x, 0]));
  });
});

describe("sending", () => {
  test("once sharing stops, stamps not yet sent stay here; deleted history takes them", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "stopped");
    const s = await session(t, repo);
    fake.stampsUnavailable = true;
    const sha = commit(t, s, "a.txt", "Before the stop");
    await sync(t);
    assert.deepEqual(rows(t).map((r) => r.uploaded), [0], "a server without stamps leaves them waiting");
    const before = fake.raw.filter((r) => r.path.endsWith("/stamps")).length;
    await sync(t);
    assert.equal(fake.raw.filter((r) => r.path.endsWith("/stamps")).length, before, "and is not asked again on every pass");
    assert.equal((await runCli(t, ["stop-sharing", s.lid.slice(0, 8)])).code, 0);
    fake.stampsUnavailable = false;
    const ctx = ctxFor(t);
    ctx.db.prepare("DELETE FROM kv WHERE key LIKE 'stamps_wait:%'").run();
    ctx.db.close();
    await sync(t);
    assert.deepEqual(fake.stamps, []);
    assert.match((await runCli(t, ["stamp", sha.slice(0, 10)])).stdout, /version \d/, "still answered here");
    const d = await runCliAsPerson(t, ["delete-history", s.lid.slice(0, 8), "--yes"]);
    assert.equal(d.code, 0, d.stderr);
    await sync(t);
    assert.deepEqual(rows(t), []);
  });

  test("a server without stamps: usage goes up in the same pass, the sync succeeds, and the stamps follow once it keeps them", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "older");
    const s = await session(t, repo);
    fake.stampsUnavailable = true;
    const sha = commit(t, s, "a.txt", "Before the upgrade");
    const at = new Date().toISOString();
    writeLines(path.join(t.claudeDir, "projects", "-older", `${s.sid}.jsonl`), [claudeUser(s.sid, "p-usage", at), claudeAssistant(s.sid, "req_1", at, usage(10, 5))]);
    await sync(t); // asserts exit 0
    assert.equal(fake.usage.size, 1);
    assert.deepEqual([rows(t)[0].uploaded, fake.stamps.length], [0, 0]);
    fake.stampsUnavailable = false;
    const ctx = ctxFor(t);
    ctx.db.prepare("UPDATE kv SET value='1' WHERE key LIKE 'stamps_wait:%'").run(); // the hour has passed
    ctx.db.close();
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [sha]);
    assert.equal(rows(t)[0].uploaded, 1);
  });

  test("a commit made just before the session moves to another goal still goes up, under the goal it was made for", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "moved");
    const s = await session(t, repo);
    const first = commit(t, s, "a.txt", "For the first goal");
    const r = await runCliAsPerson(t, ["bind", s.lid.slice(0, 8), "--goal", "g_perf"]);
    assert.equal(r.code, 0, r.stdout);
    prompt(t, s);
    const second = commit(t, s, "b.txt", "For the second goal");
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => [x.commit, x.goal_id]), [[first, "g_ship"], [second, "g_perf"]]);
    assert.notEqual(fake.stamps[0].epoch_id, fake.stamps[1].epoch_id);
  });

  test("a commit made while the session was private is never kept or sent, also once it is shared again", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "again");
    const s = await session(t, repo);
    fake.stampsUnavailable = true;
    const before = commit(t, s, "a.txt", "Shared, not sent");
    await sync(t);
    assert.equal((await runCli(t, ["stop-sharing", s.lid.slice(0, 8)])).code, 0);
    prompt(t, s);
    const during = commit(t, s, "b.txt", "While private");
    await sync(t);
    // A stopped session is shared again only once its shared history is deleted.
    assert.equal((await runCliAsPerson(t, ["delete-history", s.lid.slice(0, 8), "--yes"])).code, 0);
    await sync(t);
    const r = await runCliAsPerson(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2", "--yes"]);
    assert.equal(r.code, 0, r.stdout);
    fake.stampsUnavailable = false;
    const ctx = ctxFor(t);
    ctx.db.prepare("DELETE FROM kv WHERE key LIKE 'stamps_wait:%'").run();
    ctx.db.close();
    prompt(t, s);
    const after = commit(t, s, "c.txt", "Shared again");
    await sync(t);
    assert.deepEqual(rows(t).map((x) => [x.commit_sha, x.uploaded]), [[after, 1]]);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [after]);
    assert.ok(!fake.raw.some((x) => x.text.includes(during)));
  });

  test("the patch id survives a rebase, is git's own, and ignores the person's diff settings", async () => {
    const { t } = await world();
    const repo = repoIn(t, "patch");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    git(repo, "checkout", "-qb", "work");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\nthree\nFOUR\nfive\nsix\nseven\neight\n");
    git(repo, "commit", "-qam", "change");
    const sha = git(repo, "rev-parse", "HEAD");
    const id = patchId(repo, sha);
    const show = execFileSync("git", ["-C", repo, "show", sha]);
    assert.equal(id, execFileSync("git", ["patch-id", "--stable"], { input: show, encoding: "utf8" }).split(" ")[0]);
    git(repo, "config", "diff.context", "0");
    git(repo, "config", "diff.noprefix", "true");
    git(repo, "config", "diff.external", "false");
    assert.equal(patchId(repo, sha), id);
    git(repo, "checkout", "-q", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "moved on");
    git(repo, "checkout", "-q", "work");
    git(repo, "rebase", "-q", "main");
    const rebased = git(repo, "rev-parse", "HEAD");
    assert.notEqual(rebased, sha);
    assert.equal(patchId(repo, rebased), id);
    assert.equal(patchId(repo, git(repo, "rev-parse", "main")), null, "an empty commit has none");
    assert.equal(patchId(repo, "--output=x"), null);
  });
});

describe("align stamp", () => {
  test("pr prints one line of versions and gaps, with no title unless asked, offline and without adding anything to git", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "pr");
    git(repo, "checkout", "-qb", "work");
    const s = await session(t, repo);
    const v = fake.goals.get("ws_acme")!.find((g) => g.id === "g_ship")!.version;
    for (const f of ["a", "b", "c"]) commit(t, s, `${f}.txt`, `Add ${f}`);
    git(repo, "commit", "-q", "--allow-empty", "-m", "By hand");
    await sync(t);
    await fake.stop();
    const head = git(repo, "log", "--format=%H%n%B");
    const line = cliIn(t, repo, ["stamp", "pr"]);
    assert.equal(line.stdout.trim(), `Align: goal version ${v} was in context for 3 of 4 commits; 1 has no record.`);
    const titled = cliIn(t, repo, ["stamp", "pr", "--title"]);
    assert.match(titled.stdout, new RegExp(`goal version ${v} of "Ship the v2`));
    const ref = cliIn(t, repo, ["stamp", "HEAD~1"]);
    assert.match(ref.stdout, new RegExp(`"Ship the v2.*version ${v}`));
    assert.equal(git(repo, "log", "--format=%H%n%B"), head);
    for (const bad of [["stamp"], ["stamp", "not a commit"], ["stamp", "pr", "--base", "nowhere"], ["stamp", "abc1234", "--title"]]) assert.equal((cliIn(t, repo, bad)).code, 2, bad.join(" "));
  });

  test("the share preview says commits are sent and what a SHA tells", async () => {
    const { t } = await world();
    const repo = repoIn(t, "preview");
    const s = await session(t, repo, null);
    const r = await runCli(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2"]);
    assert.match(r.stdout, /Each commit the session makes: its SHA/);
    assert.match(r.stdout, /identifies the commit to anyone who can read the repository/);
  });
});
