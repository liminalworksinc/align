// Stamps (LIM-2510, docs/v2/WIRE.md): which goal version a shared session had in context when it made a
// commit. Real hooks, real git and a real sync pass against the fake server.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { sessionKey } from "../src/keys.ts";
import { localId } from "../src/shared/layout.ts";
import { collectStamps, patchId, uploadStamps, type StampRow } from "../src/stamps.ts";
import { FakeServer } from "./fake-server.ts";
import { answerCommits } from "../src/shared/commits-notice.ts";
import { pauseFile } from "../src/supervision/pause.ts";
import { claudeAssistant, claudeUser, CLI, ctxFor, HOOK, makeEnv, runCli, runCliAsPerson, usage, writeLines, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function world() {
  const fake = new FakeServer();
  await fake.start();
  cleanups.push(() => fake.stop());
  // These tests are not about the hook's deadline: on a busy machine a hook that ran out of time would drop a commit.
  const t = makeEnv({ CLAUDE_CODE_ENTRYPOINT: "cli", ALIGN_HOOK_DEADLINE_MS: "5000", ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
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
/** A session, shared by a person with --yes unless `share` is null. Sharing never answers the notice about commits, so
 *  `accept` has the person accept it in the session, as they would, while nobody has answered it yet. */
async function session(t: TestEnv, cwd: string, share: string[] | null = [], accept = true): Promise<S> {
  const sid = `${String(++n).padStart(8, "d")}-1111-2222-3333-444444444444`;
  const s = { sid, lid: localId("claude-code", sid), cwd };
  hook(t, s, "SessionStart", { source: "startup" });
  prompt(t, s);
  if (share) {
    const r = await runCliAsPerson(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2", ...share, "--yes"]);
    assert.equal(r.code, 0, r.stderr);
    const notice = path.join(t.home, "commits-notice.json");
    if (accept && !(fs.existsSync(notice) && JSON.parse(fs.readFileSync(notice, "utf8")).workspaces?.ws_acme)) {
      hook(t, s, "UserPromptSubmit", { prompt_id: `p${++calls}`, prompt: "::align commits" });
      assert.match(hook(t, s, "UserPromptSubmit", { prompt_id: `p${++calls}`, prompt: "::align commits yes" }), /Commits made from now on are recorded/);
    }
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

  test("a new version whose text a local pause replaced is not in context: a commit counts under it only once the coding app got it", async () => {
    const { fake, t } = await world();
    const local = path.join(t.root, "local");
    fs.mkdirSync(path.join(local, "latches"), { recursive: true, mode: 0o700 });
    t.env.ALIGN_SUPERVISION_HOME = local;
    const s = await session(t, repoIn(t, "paused"));
    const start = fake.goals.get("ws_acme")!.find((g) => g.id === "g_ship")!.version;
    const next = launch(fake, keyOf(t, s));
    await sync(t); // on this machine, and acknowledged as received there
    fs.writeFileSync(pauseFile(local, s.sid), JSON.stringify({ session_id: s.sid, local_supervision: true, reason: "lunch" }), { mode: 0o600 });
    assert.match(prompt(t, s), /paused locally/);
    fs.rmSync(pauseFile(local, s.sid));
    const before = commit(t, s, "a.txt", "Pause replaced the news");
    prompt(t, s);
    const after = commit(t, s, "b.txt", "News received");
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => [x.commit, x.goal_version]), [[before, start], [after, next]]);
  });

  test("a private session's commits, a commit that failed and those made by hand, one after refusing the session's, leave no stamp", async () => {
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
    hook(t, s, "PreToolUse", { tool_name: "Bash", tool_input: { command: "git commit -m 'Same words'" }, tool_use_id: "toolu_refused" });
    git(b, "commit", "-q", "--allow-empty", "-m", "Same words");
    prompt(t, s);
    await sync(t);
    assert.deepEqual(rows(t), []);
    assert.deepEqual(fake.activity.filter((a) => a.kind === "commit"), []);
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

  test("an older server that has no stamps route: usage goes up, the sync succeeds and the stamp waits", async () => {
    const { fake, t } = await world();
    const s = await session(t, repoIn(t, "no-route"));
    fake.stampsRefuse = () => 404;
    commit(t, s, "a.txt", "Before the route");
    const at = new Date().toISOString();
    writeLines(path.join(t.claudeDir, "projects", "-no-route", `${s.sid}.jsonl`), [claudeUser(s.sid, "p-usage", at), claudeAssistant(s.sid, "req_1", at, usage(10, 5))]);
    await sync(t);
    assert.equal(fake.usage.size, 1);
    assert.deepEqual(rows(t).map((r) => r.uploaded), [0]);
    const asked = fake.raw.filter((r) => r.path.endsWith("/stamps")).length;
    await sync(t);
    assert.equal(fake.raw.filter((r) => r.path.endsWith("/stamps")).length, asked, "not asked again at every sync");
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

  test("the share preview says what is recorded and what a commit ID tells", async () => {
    const { t } = await world();
    const repo = repoIn(t, "preview");
    const s = await session(t, repo, null);
    const r = await runCli(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2"]);
    assert.match(r.stdout, /its ID \(SHA\), a fingerprint of the change \(git patch id/);
    assert.match(r.stdout, /goal version the agent had in context/);
    assert.match(r.stdout, /can show who wrote the commit to anyone with access to the code/);
    assert.match(r.stdout, /None of this is recorded until a person accepts it/);
  });
});

const ASK = /commits can now be recorded with the goal version the agent had in context/;
/** A folder rule made before the notice existed: what an earlier CLI left behind. */
function oldRule(t: TestEnv, dir: string): void {
  fs.writeFileSync(path.join(t.home, "rules.json"), JSON.stringify({ v: 1, rules: [{ dir, workspace_id: "ws_acme", workspace_name: "Acme", goal_id: "g_ship", goal_title: "Ship the v2", created_at: "2026-11-01T00:00:00.000Z" }] }));
}
/** A session the old rule shares at its start. Returns what its start told the developer, and the model. */
async function ruled(t: TestEnv, cwd: string): Promise<{ s: S; said: string; model: string }> {
  const sid = `${String(++n).padStart(8, "d")}-1111-2222-3333-444444444444`;
  const s = { sid, lid: localId("claude-code", sid), cwd };
  const o = JSON.parse(hook(t, s, "SessionStart", { source: "startup" }) || "{}");
  prompt(t, s);
  await sync(t);
  prompt(t, s);
  return { s, said: o.systemMessage ?? "", model: o.hookSpecificOutput?.additionalContext ?? "" };
}
const typed = (t: TestEnv, s: S, text: string) => hook(t, s, "UserPromptSubmit", { prompt_id: `p${++calls}`, prompt: text });

// A person at a terminal answering each [y/N] question in turn: a real pseudo-terminal (Python's pty, on macOS and
// Linux alike) and none of the agent markers, so the person checks pass as they do for someone typing.
const PTY = `
import os, pty, select, sys
answers = [a for a in sys.argv[1].split(",") if a] if sys.argv[1] else []
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
out, seen = b"", 0
while True:
    try:
        ready, _, _ = select.select([fd], [], [], 30)
        data = os.read(fd, 4096) if ready else b""
    except OSError:
        data = b""
    if not data:
        break
    out += data
    while out.count(b"[y/N]") > seen:
        seen += 1
        os.write(fd, ((answers.pop(0) if answers else "") + "\\n").encode())
sys.stdout.write(out.decode(errors="replace").replace("\\r\\n", "\\n"))
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
/** Runs the CLI in a terminal and answers each [y/N]. `agent`: a coding agent's own terminal (CLAUDECODE=1). */
function personAnswers(t: TestEnv, args: string[], answers: string[], agent = false): { out: string; code: number | null } {
  const env: NodeJS.ProcessEnv = { ...t.env };
  for (const k of ["CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID"]) delete env[k];
  if (agent) env.CLAUDECODE = "1";
  const r = spawnSync("python3", ["-c", PTY, answers.join(","), process.execPath, CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
  return { out: r.stdout + r.stderr, code: r.status };
}
const rules = (t: TestEnv): { dir: string }[] => JSON.parse(fs.readFileSync(path.join(t.home, "rules.json"), "utf8")).rules;
const accept = (t: TestEnv, s: S) => {
  typed(t, s, "::align commits");
  assert.match(typed(t, s, "::align commits yes"), /Commits made from now on are recorded/);
};
const answers = (t: TestEnv) => JSON.parse(fs.readFileSync(path.join(t.home, "commits-notice.json"), "utf8"));
const acts = (t: TestEnv, s: S) => fs.readdirSync(t.home, { recursive: true, encoding: "utf8" }).filter((f) => f.includes(s.lid) && f.includes("activity")).map((f) => path.join(t.home, f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, "utf8")).join("\n");

describe("the notice about commits", () => {
  test("a folder shared before it: usage goes on, two commits leave nothing, and one made after accepting has a stamp", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "old-rule");
    oldRule(t, repo);
    const { s, said, model } = await ruled(t, repo);
    assert.match(said, ASK);
    assert.doesNotMatch(model, ASK);
    const early = [commit(t, s, "a.txt", "One"), commit(t, s, "b.txt", "Two")];
    const at = new Date().toISOString();
    writeLines(path.join(t.claudeDir, "projects", "-old-rule", `${s.sid}.jsonl`), [claudeUser(s.sid, "p-usage", at), claudeAssistant(s.sid, "req_1", at, usage(10, 5))]);
    await sync(t);
    assert.equal(fake.usage.size, 1, "usage is shared as before");
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    assert.match(acts(t, s), /"t":"commit"/);
    assert.doesNotMatch(acts(t, s), /"vc":|"k":/, "nor is the goal version or the commit's id kept in the session's activity");
    // Every file, and every row of the database. The one exception is older than stamps: the sync keeps each shared
    // repo's current commit (`git_snap:`) to notice files a script changed. It names no session and is never sent.
    const keeps = (sha: string) => {
      const found = fs.readdirSync(t.home, { recursive: true, encoding: "utf8" }).filter((f) => !/^align\.db/.test(f) && fs.statSync(path.join(t.home, f)).isFile() && fs.readFileSync(path.join(t.home, f)).includes(sha));
      const ctx = ctxFor(t);
      try {
        for (const { name } of ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]) {
          const held = (ctx.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).filter((r) => JSON.stringify(r).includes(sha) && !(name === "kv" && String(r.key).startsWith("git_snap:")));
          if (held.length) found.push(`table ${name}`);
        }
      } finally {
        ctx.db.close();
      }
      return found;
    };
    for (const sha of early) assert.deepEqual(keeps(sha), [], "nothing Align keeps here ties the commit to the session");
    assert.match(typed(t, s, "::align commits"), /fingerprint of the change \(git patch id/);
    await sync(t);
    assert.deepEqual(rows(t), [], "reading it is not accepting it");
    assert.match(typed(t, s, "::align commits yes"), /Commits made from now on are recorded/);
    const third = commit(t, s, "c.txt", "Three");
    await sync(t);
    assert.deepEqual(rows(t).map((r) => r.commit_sha), [third]);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [third]);
    assert.ok(keeps(third).includes("table stamps") && keeps(third).length > 1, "the same search finds a recorded commit, in the stamps and in the activity file");
    for (const sha of early) {
      assert.deepEqual(keeps(sha), [], "nor once the person accepted");
      assert.ok(!fake.raw.some((r) => r.text.includes(sha)));
      assert.match((await runCli(t, ["stamp", sha])).stdout, /no record/);
    }
    assert.doesNotMatch((await ruled(t, repo)).said, ASK, "answered, so not asked again");
  });

  test("no is remembered: nothing is kept, sessions stay shared, later ones don't ask, and sharing again doesn't turn it on", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "declined");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    assert.match(typed(t, s, "::align commits no"), /Nothing about commits is recorded/);
    commit(t, s, "a.txt", "After no");
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    const later = await ruled(t, repo);
    assert.match(later.said, /shared with Acme/);
    assert.doesNotMatch(later.said, ASK);
    const own = await session(t, repoIn(t, "declined-2"), []); // a person confirms a new share
    commit(t, own, "a.txt", "Still no");
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    accept(t, own);
    const sha = commit(t, own, "b.txt", "Now yes");
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [sha]);
  });

  test("confirming a share never answers it: --yes doesn't ask, and a person is asked on its own afterwards, once", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "separate");
    const own = await session(t, repo, [], false); // a person shares with --yes
    assert.equal(fs.existsSync(path.join(t.home, "commits-notice.json")), false, "--yes never answers it");
    commit(t, own, "a.txt", "After a share with --yes");
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    // A person shares a folder at a terminal: the share's own question, then the one about commits. No doesn't
    // change the share.
    const other = repoIn(t, "separate-2");
    const no = personAnswers(t, ["share", "--dir", other, "--workspace", "Acme", "--goal", "Ship the v2"], ["y", "n"]);
    assert.equal(no.code, 0, no.out);
    assert.match(no.out, /Confirming the share doesn't turn this on: Align asks you about it separately afterwards/);
    assert.match(no.out, /Also record commits for everything this computer shares with Acme, including sessions and folders shared before\? Your answer doesn't change the share\./);
    assert.ok(no.out.indexOf("will be shared with Acme") < no.out.indexOf("Also record commits"), "asked after the share went through");
    assert.match(no.out, /Nothing about commits is recorded for what this computer shares with Acme/);
    assert.ok(rules(t).some((x) => x.dir === other), "the share went through");
    assert.equal(answers(t).workspaces.ws_acme.yes, false);
    const again = personAnswers(t, ["share", "--dir", repoIn(t, "separate-3"), "--workspace", "Acme", "--goal", "Ship the v2"], ["y"]);
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /Also record commits/, "asked once for this workspace on this computer");
    assert.equal(rules(t).length, 2);
  });

  test("an answer waits for another writer, and a lock left by a process that died never loses it", async () => {
    const { t } = await world();
    const lock = path.join(t.home, "commits-notice.json.lock");
    fs.mkdirSync(lock);
    const started = Date.now();
    assert.equal(answerCommits(t.home, "ws_acme", true), true);
    assert.ok(Date.now() - started >= 1_900, "it waited for the other writer first");
    assert.equal(answers(t).workspaces.ws_acme.yes, true);
    assert.equal(fs.existsSync(lock), false);
    answerCommits(t.home, "ws_acme", false);
    assert.equal(answers(t).workspaces.ws_acme.yes, false, "the next answer is not held up");
  });

  test("the reply to a no mentions records already sent only if recording was ever on here", async () => {
    const { t } = await world();
    const repo = repoIn(t, "never-on");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    assert.match(typed(t, s, "::align commits no"), /What you share otherwise is unchanged\."/);
    // The terminal command follows the same rule.
    const off = await runCli(t, ["data-sharing", "commits", "off", "--workspace", "ws_acme"]);
    assert.equal(off.stdout.trim(), "Nothing about commits is recorded for what this computer shares with Acme.");
    accept(t, s);
    for (let i = 0; i < 2; i++) assert.match(typed(t, s, "::align commits no"), /unchanged\. Records already sent stay until 13 months/, "also when it was already off");
    assert.match((await runCli(t, ["data-sharing", "commits", "off", "--workspace", "ws_acme"])).stdout, /Records already sent stay/);
    accept(t, s); // on again: a later no still knows
    assert.match(typed(t, s, "::align commits no"), /Records already sent stay/);
  });

  test("an agent confirming a share in a terminal of its own is never asked, and leaves no answer", async () => {
    const { t } = await world();
    const dir = repoIn(t, "agent-tty");
    // It answers y to the share and would answer y to anything after it.
    const r = personAnswers(t, ["share", "--dir", dir, "--workspace", "Acme", "--goal", "Ship the v2"], ["y", "y", "y"], true);
    assert.equal(r.code, 0, r.out);
    assert.ok(rules(t).some((x) => x.dir === dir), "the share went through");
    assert.doesNotMatch(r.out, /Also record commits/);
    assert.match(r.out, /None of this is recorded until a person accepts it with `align data-sharing commits on`/);
    assert.equal(fs.existsSync(path.join(t.home, "commits-notice.json")), false, "no yes, and no lasting no");
  });

  test("a yes to that question covers a folder rule made before the notice: nothing before it, a stamp after", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "old-yes");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    commit(t, s, "a.txt", "Before the answer");
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    const yes = personAnswers(t, ["share", "--dir", repoIn(t, "old-yes-2"), "--workspace", "Acme", "--goal", "Ship the v2"], ["y", "y"]);
    assert.equal(yes.code, 0, yes.out);
    assert.match(yes.out, /Commits made from now on are recorded for what this computer shares with Acme/);
    const sha = commit(t, s, "b.txt", "After the answer");
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [sha], "the older rule's session counts from the answer on");
  });

  test("in chat, confirming a share leaves it open and the reply asks the question on its own", async () => {
    const { t } = await world();
    const s = await session(t, repoIn(t, "chat"), null);
    await sync(t);
    assert.match(typed(t, s, "::align share --dir"), /Confirming the share doesn't turn this on/);
    const dir = typed(t, s, "::align share --dir confirm");
    assert.match(dir, /are now shared with Acme/);
    assert.match(dir, /Also record commits for everything this computer shares with Acme, including sessions and folders shared before/);
    assert.equal(answers(t).workspaces.ws_acme, undefined, "confirming the folder share didn't answer it");
    const s2 = await session(t, repoIn(t, "chat-2"), null);
    await sync(t);
    typed(t, s2, "::align share");
    const one = typed(t, s2, "::align share confirm");
    assert.match(one, /sharing requested/);
    assert.match(one, /Also record commits/);
    assert.equal(answers(t).workspaces.ws_acme, undefined, "nor the session's");
    assert.match(typed(t, s2, "::align commits yes"), /Commits made from now on are recorded/, "the question it showed can be answered");
    typed(t, s2, "::align share --dir");
    assert.doesNotMatch(typed(t, s2, "::align share --dir confirm"), /Also record commits/, "not asked once answered");
  });

  test("a server that can't keep the records yet is named before the person answers", async () => {
    const { fake, t } = await world();
    const line = `The Align server at ${fake.url} can't keep these records yet, so nobody else sees them. They stay on this computer (\`align stamp <commit>\` shows one) and are sent once that server is updated.`;
    fake.schemaVersion = 40;
    const question = "Record this for what this computer shares with Acme?";
    const on = (await runCliAsPerson(t, ["data-sharing", "commits", "on"], {}, { to: question, type: "n" })).stdout;
    assert.ok(on.includes(line), on);
    assert.ok(on.indexOf(line) < on.indexOf(question), on);
    assert.ok((await runCli(t, ["data-sharing", "commits"])).stdout.includes(line));
    fake.schemaVersion = 41;
    assert.doesNotMatch((await runCli(t, ["data-sharing", "commits"])).stdout, /can't keep these records/);
  });

  test("an agent can't accept: not with the command, not by sharing a session or folder itself", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "agent");
    for (const args of [["data-sharing", "commits", "on"], ["data-sharing", "commits", "on", "--yes"], ["data-sharing", "commits", "on", "--workspace", "Acme"]]) {
      const r = await runCli(t, args);
      assert.notEqual(r.code, 0, args.join(" "));
    }
    assert.match((await runCli(t, ["data-sharing", "commits", "on"])).stderr, /only be turned on by a person/);
    const inShell = spawnSync("script", process.platform === "darwin" ? ["-q", "/dev/null", process.execPath, CLI, "data-sharing", "commits", "on"] : ["-qec", `${process.execPath} ${CLI} data-sharing commits on`, "/dev/null"], { env: { ...t.env, CLAUDECODE: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
    assert.match(inShell.stdout, /only be turned on by a person/, "nor in an agent's shell with a terminal");
    const s = await session(t, repo, null);
    const shared = await runCli(t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "Ship the v2", "--yes"]);
    assert.equal(shared.code, 0, shared.stderr);
    assert.equal((await runCli(t, ["share", "--dir", repo, "--workspace", "Acme", "--goal", "Ship the v2", "--yes"])).code, 0);
    prompt(t, s);
    commit(t, s, "a.txt", "By an agent's share");
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    assert.equal(fs.existsSync(path.join(t.home, "commits-notice.json")), false, "still unanswered");
    assert.match((await ruled(t, repo)).said, ASK);
  });

  test("saying no drops what was not sent; another person, another workspace or a later notice needs its own answer", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "later");
    const s = await session(t, repo);
    fake.stampsUnavailable = true;
    commit(t, s, "a.txt", "Waiting");
    await sync(t);
    assert.equal(rows(t).length, 1);
    const file = path.join(t.home, "commits-notice.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const { commitsAccepted } = await import("../src/shared/commits-notice.ts");
    assert.ok(commitsAccepted(t.home, "ws_acme"));
    assert.equal(commitsAccepted(t.home, "ws_other"), null);
    for (const change of [{ user: "u_someone_else" }, { notice: 0 }, { at: "not a time" }]) {
      fs.writeFileSync(file, JSON.stringify({ v: 1, workspaces: { ws_acme: { ...saved.workspaces.ws_acme, ...change } } }));
      assert.equal(commitsAccepted(t.home, "ws_acme"), null, JSON.stringify(change));
    }
    await sync(t);
    assert.equal(rows(t).length, 1, "no readable answer is not a no");
    fs.writeFileSync(file, JSON.stringify(saved));
    answerCommits(t.home, "ws_acme", true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved, "accepting twice keeps the first time");
    assert.equal((await runCli(t, ["data-sharing", "commits", "off"])).code, 0);
    await sync(t);
    assert.deepEqual(rows(t), []);
  });

  test("a no, then a yes before any sync, drops what waited: the new yes covers only commits made after it", async () => {
    const { fake, t } = await world();
    const s = await session(t, repoIn(t, "quick-change"));
    fake.stampsUnavailable = true;
    const old = commit(t, s, "a.txt", "Under the first yes");
    await sync(t);
    assert.equal(rows(t).length, 1);
    fake.stampsUnavailable = false;
    typed(t, s, "::align commits no");
    accept(t, s);
    const ctx = ctxFor(t);
    try {
      ctx.db.prepare("DELETE FROM kv WHERE key LIKE 'stamps_wait:%'").run();
      assert.equal(await uploadStamps(ctx), 0, "nor by an upload that runs before the next pass clears it");
    } finally {
      ctx.db.close();
    }
    const fresh = commit(t, s, "b.txt", "Under the second yes");
    await sync(t);
    assert.deepEqual(rows(t).map((r) => r.commit_sha), [fresh]);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [fresh]);
    assert.match((await runCli(t, ["stamp", old])).stdout, /no record/);
  });

  test("a notice whose text never reached the person can't be accepted", async () => {
    const { t } = await world();
    const repo = repoIn(t, "lost-output");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    // The coding app closed the hook's output: the write fails, so nobody read the notice.
    const lost = path.join(t.root, "lost-output.txt");
    fs.writeFileSync(lost, "");
    const fd = fs.openSync(lost, "r");
    spawnSync(process.execPath, [HOOK, "claude", "UserPromptSubmit"], { input: JSON.stringify({ session_id: s.sid, cwd: s.cwd, prompt_id: `p${++calls}`, prompt: "::align commits" }), env: t.env, stdio: ["pipe", fd, "ignore"], timeout: 10_000 });
    fs.closeSync(fd);
    assert.match(typed(t, s, "::align commits yes"), /read this first/);
    assert.match(typed(t, s, "::align commits yes"), /Commits made from now on are recorded/, "the notice it then showed counts");
  });

  test("a typed yes counts only for a notice just shown; a no, then a yes, starts again from the new yes", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "shown");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    const first = typed(t, s, "::align commits yes");
    assert.match(first, /read this first/);
    assert.match(first, /fingerprint of the change \(git patch id/);
    assert.match(first, /People who can read the goal can look up a commit/);
    assert.deepEqual(answers(t).workspaces, {}, "not accepted by showing it");
    const file = path.join(t.home, "commits-notice.json");
    const shown = answers(t);
    shown.shown.ws_acme.at = new Date(Date.now() - 11 * 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(shown));
    assert.match(typed(t, s, "::align commits yes"), /read this first/, "shown too long ago");
    assert.match(typed(t, s, "::align commits yes"), /Commits made from now on are recorded/);
    const one = commit(t, s, "a.txt", "One");
    await sync(t);
    const off = typed(t, s, "::align commits no");
    assert.match(off, /Records already sent stay until 13 months/);
    const two = commit(t, s, "b.txt", "Two");
    await sync(t);
    assert.doesNotMatch(acts(t, s), new RegExp(two), "after a no, its id is not kept here either");
    accept(t, s);
    const three = commit(t, s, "c.txt", "Three");
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => x.commit), [one, three]);
    assert.deepEqual(rows(t).map((r) => r.commit_sha), [one, three]);
  });

  test("a commit already running when the person accepts is not recorded", async () => {
    const { fake, t } = await world();
    const repo = repoIn(t, "in-flight");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    const call = { tool_name: "Bash", tool_input: { command: "git commit -m 'Already running'" }, tool_use_id: "toolu_running" };
    hook(t, s, "PreToolUse", call);
    accept(t, s);
    git(repo, "commit", "-q", "--allow-empty", "-m", "Already running");
    hook(t, s, "PostToolUse", call);
    await sync(t);
    assert.deepEqual([rows(t), fake.stamps], [[], []]);
    assert.ok(!acts(t, s).includes(git(repo, "rev-parse", "HEAD")));
  });

  test("a coding agent run by a program can't accept, and neither it nor an agent's command leaves a lasting no", async () => {
    const { t } = await world();
    const repo = repoIn(t, "program");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    const program: TestEnv = { ...t, env: { ...t.env, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } };
    assert.match(typed(program, s, "::align commits"), /fingerprint of the change/);
    assert.match(typed(program, s, "::align commits yes"), /Only a person can accept/);
    assert.match(typed(t, s, "::align commits yes"), /read this first/, "what a program was shown, no person has read");
    typed(program, s, "::align commits no");
    const r = await runCli(t, ["data-sharing", "commits", "off"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /A person has not answered the notice yet/);
    assert.deepEqual(answers(t).workspaces, {});
    assert.match((await ruled(t, repo)).said, ASK, "so the person is still asked");
    accept(t, s);
    assert.equal((await runCli(t, ["data-sharing", "commits", "off"])).code, 0);
    assert.equal(answers(t).workspaces.ws_acme.yes, false, "turning off what is on always works");
  });

  test("in Codex, or where Claude Code does not say it is a person at the keyboard, a typed yes accepts nothing and names the terminal command, and a typed no leaves the question open", async () => {
    const { t } = await world();
    const repo = repoIn(t, "codex");
    oldRule(t, repo);
    const { s } = await ruled(t, repo);
    const unnamed = { ...t.env };
    delete unnamed.CLAUDE_CODE_ENTRYPOINT;
    for (const [harness, env] of [["codex", t.env], ["claude", unnamed], ["claude", { ...t.env, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }], ["claude", { ...t.env, CLAUDE_JOB_DIR: t.root }]] as const) {
      const say = (text: string) => spawnSync(process.execPath, [HOOK, harness, "UserPromptSubmit"], { input: JSON.stringify({ session_id: s.sid, cwd: s.cwd, prompt_id: `p${++calls}`, prompt: text }), env, encoding: "utf8", timeout: 10_000 }).stdout;
      const shown = say("::align commits");
      assert.match(shown, /fingerprint of the change/, harness);
      assert.match(shown, /run `align data-sharing commits on --workspace ws_acme`/);
      assert.doesNotMatch(shown, /::align commits yes/);
      for (let i = 0; i < 2; i++) assert.match(say("::align commits yes"), /nothing changed.*in your own terminal/);
      // A no records nothing either: the question stays open for a person, rather than a lasting no.
      const no = say("::align commits no");
      assert.match(no, /Nothing about commits is recorded for what this computer shares with Acme, and what you share otherwise is unchanged\. Align can't tell here that a person is typing, so it may ask again\. To say no for good, run `align data-sharing commits off --workspace ws_acme` in your own terminal\./);
      assert.doesNotMatch(no, /Records already sent/);
      assert.equal(fs.existsSync(path.join(t.home, "commits-notice.json")), false);
    }
  });

  test("stamps waiting when another person signs in are not sent under their answer", async () => {
    const { fake, t } = await world();
    const s = await session(t, repoIn(t, "other-person"));
    fake.stampsUnavailable = true;
    commit(t, s, "a.txt", "Waiting");
    await sync(t);
    fake.stampsUnavailable = false;
    const ctx = ctxFor(t);
    try {
      ctx.db.prepare("DELETE FROM kv WHERE key LIKE 'stamps_wait:%'").run();
      const me = path.join(t.home, "me.json");
      const before = fs.readFileSync(me, "utf8");
      const other = JSON.parse(before);
      other.user.id = "u_another";
      fs.writeFileSync(me, JSON.stringify(other));
      assert.equal(await uploadStamps(ctx), 0);
      const answersFile = path.join(t.home, "commits-notice.json");
      const first = fs.readFileSync(answersFile, "utf8");
      answerCommits(t.home, "ws_acme", true);
      assert.equal(await uploadStamps(ctx), 0, "nor once that person accepts too");
      fs.writeFileSync(answersFile, first);
      fs.writeFileSync(me, before);
      assert.equal(await uploadStamps(ctx), 1, "they are still the first person's to send");
    } finally {
      ctx.db.close();
    }
  });
});

describe("a queue that can't get stuck", () => {
  test("one stamp the server can't take is set aside and the rest go up; a refusal of one session doesn't hold another", async () => {
    const { fake, t } = await world();
    const a = await session(t, repoIn(t, "bad-one"));
    const shas = ["a", "b", "c", "d", "e"].map((f) => commit(t, a, `${f}.txt`, `Add ${f}`));
    fake.stampsRefuse = (stamps) => (stamps.some((x) => x.commit === shas[1]) ? 400 : null);
    await sync(t);
    assert.deepEqual(fake.stamps.map((x) => x.commit).sort(), shas.filter((x) => x !== shas[1]).sort());
    assert.equal(rows(t).find((r) => r.commit_sha === shas[1])!.uploaded, 2);
    const b = await session(t, repoIn(t, "other"));
    const aKey = keyOf(t, a);
    fake.stampsRefuse = (_stamps, key) => (key === aKey ? 409 : null);
    commit(t, a, "f.txt", "Held");
    const free = commit(t, b, "a.txt", "Free");
    await sync(t);
    assert.ok(fake.stamps.some((x) => x.commit === free));
    assert.equal(rows(t).filter((r) => r.uploaded === 0).length, 1);
  });

  test("turning it off during a pass stops that pass's later batches", async () => {
    const { fake, t } = await world();
    const a = await session(t, repoIn(t, "off-mid-pass"));
    ["a", "b", "c"].forEach((f) => commit(t, a, `${f}.txt`, `Add ${f}`));
    let calls = 0;
    // The person says no while the first batch is on its way; the server can't take that batch, which halves it.
    fake.stampsRefuse = () => {
      if (++calls === 1) answerCommits(t.home, "ws_acme", false);
      return 400;
    };
    await sync(t);
    assert.equal(calls, 1, "no batch is sent after the no");
    assert.deepEqual(fake.stamps, []);
  });

  test("after one stamp is set aside, the rest go up in full batches again", async () => {
    const { fake, t } = await world();
    const a = await session(t, repoIn(t, "batch-size"));
    const shas = ["a", "b", "c", "d", "e"].map((f) => commit(t, a, `${f}.txt`, `Add ${f}`));
    const sizes: number[] = [];
    fake.stampsRefuse = (stamps) => (sizes.push(stamps.length), stamps.some((x) => x.commit === shas[0]) ? 400 : null);
    await sync(t);
    // 5 refused, 3 refused, 2 refused, 1 set aside, then the other 4 in one batch.
    assert.deepEqual(sizes, [5, 3, 2, 1, 4]);
    assert.deepEqual(fake.stamps.map((x) => x.commit).sort(), shas.slice(1).sort());
  });

  test("a commit made before the computer slept for a day is still found", async () => {
    const { t } = await world();
    const s = await session(t, repoIn(t, "slept"));
    await sync(t);
    commit(t, s, "a.txt", "Before sleep");
    const day = Date.now() - 24 * 3_600_000;
    for (const f of fs.readdirSync(t.home, { recursive: true, encoding: "utf8" })) if (f.includes(s.lid) && f.endsWith(".jsonl")) fs.utimesSync(path.join(t.home, f), day / 1000, day / 1000);
    const ctx = ctxFor(t);
    try {
      ctx.db.prepare("UPDATE kv SET value=? WHERE key='stamps_collected_at'").run(String(day - 60_000));
      assert.equal(collectStamps(ctx), 1);
    } finally {
      ctx.db.close();
    }
  });
});
