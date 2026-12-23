// The plan a turn starts from (hooks/autostart.ts readPlan, plan-read.ts): a prompt and a session's start wait a moment
// for what was launched, held or stopped since the last read; a long turn hears it without a prompt; a server that is
// away or hangs, and a private session, are never waited for. Runs the built hook against test/fake-server.ts, with the
// processes it starts (every other test turns those off).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { readPlan } from "../src/hooks/autostart.ts";
import { planFollowed } from "../src/hooks/handlers.ts";
import { sessionKey } from "../src/keys.ts";
import { readJson } from "../src/shared/fsx.ts";
import { layout, localId } from "../src/shared/layout.ts";
import { setRule } from "../src/shared/rules.ts";
import type { HotState, PlanRead } from "../src/shared/types.ts";
import { syncOnce } from "../src/sync.ts";
import { FakeServer } from "./fake-server.ts";
import { ctxFor, DIST, HOOK, makeEnv, runCli, waitFor, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const GOAL = "Ship the v2 onboarding flow";

interface Ran {
  out: { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string } } | null;
  ms: number;
}

const mtime = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** Says on stderr that Node is up and the hook begins: how long Node itself takes depends on how busy the computer is. */
const SAYS_UP = 'data:text/javascript,process.stderr.write("up")';

/** As the coding app runs it, without blocking this process, whose fake server has to answer meanwhile. `late`: its input
 *  comes this many ms after the hook began. */
function hook(t: TestEnv, event: string, input: object, live = true, late = 0): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [...(late ? ["--import", SAYS_UP] : []), HOOK, "claude", event], { env: { ...t.env, ...(live ? { ALIGN_NO_AUTOSTART: "" } : {}) } });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.on("error", reject);
    p.on("close", () => resolve({ out: text ? JSON.parse(text) : null, ms: Date.now() - t0 }));
    const give = () => p.stdin.end(JSON.stringify(input));
    if (late) p.stderr.once("data", () => setTimeout(give, late));
    else p.stderr.resume(), give();
  });
}

/** A signed-in machine with one session shared toward the goal, whose context already has the goal's current version. */
async function shared() {
  const fake = new FakeServer();
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  const cwd = path.join(t.root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const sid = "bbbbbbbb-1111-2222-3333-444444444444";
  await hook(t, "SessionStart", { session_id: sid, source: "startup", cwd }, false);
  await hook(t, "UserPromptSubmit", { session_id: sid, prompt_id: "p0", prompt: "start", cwd }, false);
  assert.equal((await runCli(t, ["share", "--latest", "--workspace", "Acme", "--goal", "Ship the v2", "--yes"])).code, 0);
  const ctx = ctxFor(t);
  const key = sessionKey(ctx.secret, "ws_acme", "claude-code", sid);
  const lid = localId("claude-code", sid);
  await syncOnce(ctx, { tailBudgetMs: 200 });
  ctx.db.close();
  assert.equal(readJson<HotState>(layout.hot(t.home, lid))?.share?.state, "shared");
  let n = 0;
  const prompt = (live = true) => hook(t, "UserPromptSubmit", { session_id: sid, prompt_id: `p${++n}`, prompt: "go on", cwd }, live);
  const tool = (live = true, late = 0) => hook(t, "PreToolUse", { session_id: sid, tool_name: "Read", tool_input: { file_path: path.join(cwd, "a.txt") }, cwd }, live, late);
  await prompt(false);
  let launched = "";
  const launch = (title: string) => {
    const goal = { ...fake.bumpGoal("ws_acme", "g_ship", { title }) };
    launched = fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [key], goal, binding: null }).id;
    return goal.version;
  };
  /** The server has this receipt for the version launched last. */
  const confirmed = (state: string) => fake.receipts.some((r) => r.id === launched && r.session_key === key && r.state === state);
  /** As after a pause in the conversation: no read of the plan is recent. */
  const pause = () => {
    const old = Date.now() / 1000 - 60;
    for (const f of [layout.planRead(t.home), layout.lastSync(t.home)]) if (fs.existsSync(f)) fs.utimesSync(f, old, old);
    // Each began a little before it ended.
    for (const f of [layout.planLock(t.home), layout.spawnLock(t.home)]) if (fs.existsSync(f)) fs.utimesSync(f, old - 0.1, old - 0.1);
  };
  const lastRead = () => readJson<PlanRead>(layout.planRead(t.home));
  /** The read that began last has ended. */
  const readEnded = () => waitFor(() => mtime(layout.planRead(t.home)) >= mtime(layout.planLock(t.home)), 15_000, "the read to end");
  /** As if this many ms had gone by since the last read, which took as long as it did. */
  const later = (ms: number) => {
    for (const f of [layout.planRead(t.home), layout.planLock(t.home)]) fs.utimesSync(f, new Date(mtime(f) - ms), new Date(mtime(f) - ms));
  };
  pause();
  return { t, fake, cwd, sid, key, lid, prompt, tool, launch, confirmed, pause, lastRead, readEnded, later };
}

const context = (r: Ran) => r.out?.hookSpecificOutput?.additionalContext ?? "";
const refused = (r: Ran) => r.out?.hookSpecificOutput?.permissionDecision === "deny";
/** Never answered until `open()`. */
function hang(fake: FakeServer): { open: () => void } {
  let open = () => {};
  fake.holdCalls = { match: (_m, p) => p.endsWith("/directives"), release: new Promise<void>((r) => (open = r)) };
  cleanups.push(() => open());
  return { open: () => ((fake.holdCalls = null), open()) };
}

describe("a turn starts from the plan in force", () => {
  test("a version launched during a pause is in the first prompt after it, and the server hears that it is", async () => {
    const s = await shared();
    const version = s.launch("Ship the v2 onboarding flow to EU customers");
    const first = await s.prompt();
    assert.match(context(first), new RegExp(`is now v${version} \\(active\\)`), "the first prompt, not the first tool call after it");
    assert.match(context(first), /to EU customers/);
    s.pause();
    assert.equal(context(await s.prompt()), "", "told once");
    await waitFor(() => s.confirmed("applied"), 15_000, "the applied receipt");
  });

  test("the server hears within seconds that the agent has a version told in the middle of a turn, with no pass due and no further hook", async () => {
    const s = await shared();
    await s.prompt();
    await s.readEnded();
    const version = s.launch("Ship the v2 onboarding flow to EU customers");
    // This call starts the read and does not wait for it. The pass that follows the read is over before the agent is told.
    s.later(6_000);
    const before = mtime(layout.lastSync(s.t.home));
    assert.equal(context(await s.tool()), "");
    await waitFor(() => s.confirmed("received") && mtime(layout.lastSync(s.t.home)) > before, 15_000, "that pass to end");
    await new Promise((r) => setTimeout(r, 500));
    assert.match(context(await s.tool()), new RegExp(`is now v${version} \\(active\\)`));
    await waitFor(() => s.confirmed("applied"), 12_000, "the applied receipt");
  });

  test("a hold set during a pause is told at the prompt, to the person and the model, before any tool is refused; so is a stop", async () => {
    const s = await shared();
    s.fake.holdGoal("ws_acme", "g_ship", [s.key], "The vendor is down. Wait for me.");
    const held = await s.prompt();
    const words = `Dana Lee paused all agents on goal "${GOAL}": "The vendor is down. Wait for me." Work resumes when they release it. Your changes so far stay in place.`;
    assert.equal(held.out?.systemMessage, `Align: ${words}`);
    assert.equal(context(held), `[Align] ${words} Tell the user and wait for instructions.`);
    s.pause();
    assert.equal((await s.prompt()).out, null, "told once, also when no tool was refused in between");
    s.fake.releaseGoal("ws_acme", "g_ship", [s.key]);
    s.pause();
    const released = await s.prompt();
    assert.equal(released.out?.systemMessage, `Align: Dana Lee released the hold on "${GOAL}".`);
    assert.match(context(released), /released the hold on goal .* so it no longer blocks tools\./);
    s.fake.holdGoal("ws_acme", "g_ship", [s.key], null);
    s.pause();
    assert.match(context(await s.prompt()), /Dana Lee paused all agents/, "a new hold is told again");
    assert.ok(refused(await s.tool()));
    s.pause();
    assert.equal((await s.prompt()).out, null, "and once");
    s.fake.releaseGoal("ws_acme", "g_ship", [s.key]);
    s.pause();
    assert.match(context(await s.prompt()), /so it no longer blocks tools\./);
    s.fake.pushDirective({ ws: "ws_acme", kind: "stop", session_keys: [s.key], goal: null, binding: null });
    s.pause();
    const stopped = await s.prompt();
    assert.equal(stopped.out?.systemMessage, "Align: this session was stopped from its Align workspace. Tools are blocked until it is resumed there.");
    assert.match(context(stopped), /was stopped from its Align workspace\. .* Tell the user and wait for instructions\./);
    s.pause();
    assert.equal((await s.prompt()).out, null, "told once");
    s.fake.pushDirective({ ws: "ws_acme", kind: "resume", session_keys: [s.key], goal: null, binding: null });
    s.pause();
    assert.match(context(await s.prompt()), /was resumed from its Align workspace/);
  });

  test("a hold set during a long turn reaches the next tool calls, though no prompt comes and the last pass was seconds ago", async () => {
    const s = await shared();
    assert.equal((await s.tool()).out?.hookSpecificOutput?.permissionDecision, undefined);
    await waitFor(() => s.lastRead(), 10_000, "the first read");
    s.fake.holdGoal("ws_acme", "g_ship", [s.key], null);
    const from = Date.now();
    let refused: Ran;
    do {
      await new Promise((r) => setTimeout(r, 400));
      refused = await s.tool();
      assert.ok(Date.now() - from < 20_000, "refused well before the 30 s between passes");
    } while (refused.out?.hookSpecificOutput?.permissionDecision !== "deny");
    assert.match(refused.out.hookSpecificOutput.permissionDecisionReason ?? "", /Dana Lee paused all agents/);
  });

  test("the first tool call after a quiet spell (a long command, a long answer) hears of a hold and of its release", async () => {
    const s = await shared();
    await s.tool();
    s.pause();
    s.fake.holdGoal("ws_acme", "g_ship", [s.key], null);
    const refused = await s.tool();
    assert.equal(refused.out?.hookSpecificOutput?.permissionDecision, "deny", "this call, not the one after it");
    assert.match(refused.out.hookSpecificOutput.permissionDecisionReason ?? "", /Dana Lee paused all agents/);
    s.fake.releaseGoal("ws_acme", "g_ship", [s.key]);
    s.pause();
    assert.notEqual((await s.tool()).out?.hookSpecificOutput?.permissionDecision, "deny", "released: this call runs");
  });

  test("a new session in a shared folder opens with the version launched since its goals were cached", async () => {
    const s = await shared();
    const rule = await runCli(s.t, ["share", "--dir", s.cwd, "--workspace", "Acme", "--goal", "Ship the v2", "--yes"]);
    assert.equal(rule.code, 0, rule.stderr);
    const feed = layout.feed(s.t.home, "ws_acme");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(feed, old, old);
    s.launch("Ship the v2 onboarding flow to EU customers");
    const start = await hook(s.t, "SessionStart", { session_id: "cccccccc-1111-2222-3333-444444444444", source: "startup", cwd: s.cwd });
    assert.match(context(start), /Goal: Ship the v2 onboarding flow to EU customers/);
  });

  test("a new session that starts a moment after another session's prompt waits for its own folder's goals, not for that session's read", async () => {
    const s = await shared();
    assert.equal((await runCli(s.t, ["share", "--dir", s.cwd, "--workspace", "Acme", "--goal", "Ship the v2", "--yes"])).code, 0);
    const old = new Date(Date.now() - 60_000);
    fs.writeFileSync(layout.planRead(s.t.home), JSON.stringify({ at: old.toISOString() }));
    fs.utimesSync(layout.planRead(s.t.home), old, old);
    fs.utimesSync(layout.feed(s.t.home, "ws_acme"), old, old);
    s.launch("Ship the v2 onboarding flow to EU customers");
    // The goals arrive after the other session's read, which does not ask for them, has ended.
    s.fake.beforeReply = async (_m, p) => {
      if (p.endsWith("/ws_acme/goals")) await waitFor(() => mtime(layout.planRead(s.t.home)) > old.getTime(), 5_000, "the other read to end");
    };
    const other = s.prompt();
    await waitFor(() => mtime(layout.planLock(s.t.home)) > old.getTime(), 5_000, "the other read to begin");
    const start = await hook(s.t, "SessionStart", { session_id: "eeeeeeee-1111-2222-3333-444444444444", source: "startup", cwd: s.cwd });
    assert.match(context(start), /Goal: Ship the v2 onboarding flow to EU customers/);
    await other;
  });

  test("a tool call whose event reached the hook late waits with what is left of the time: a hold set before it still refuses it", async () => {
    let held = false;
    // A computer so busy that the read itself takes too long can let one call through; three in a row say it never waits.
    // Each on a machine of its own: what one call started in the background could bring the next one's hold.
    for (let round = 0; round < 3 && !held; round++) {
      const s = await shared();
      s.fake.holdGoal("ws_acme", "g_ship", [s.key], null);
      const call = await s.tool(true, 1_700);
      assert.ok(call.ms < 4_900, `it answered before the app's own 5 s: ${call.ms} ms`);
      held = refused(call);
    }
    assert.ok(held);
  });
});

describe("whose turns have the plan read", () => {
  test("a shared session's, also while its goal is out of reach, and a start that a folder rule shares; no private one's, no resumed one's, and nothing on a signed-out computer", async () => {
    const s = await shared();
    const files = { hot: layout.hot(s.t.home, s.lid), me: layout.me(s.t.home) };
    const [hot, me] = [readJson<HotState>(files.hot)!, readJson<object>(files.me)!];
    const at = (state: string) => {
      fs.writeFileSync(files.hot, JSON.stringify({ ...hot, share: { ...hot.share, state } }));
      return planFollowed(s.t.home, "claude-code", { session_id: s.sid, cwd: s.cwd }, false);
    };
    assert.deepEqual(["shared", "suspended", "stopped", "error"].map(at), [{}, {}, null, null]);
    const start = (source: string | undefined, cwd = s.cwd) => planFollowed(s.t.home, "claude-code", { session_id: "new", source, cwd }, true);
    assert.equal(start("startup"), null, "no rule");
    setRule(s.t.home, { dir: s.cwd, workspace_id: "ws_acme", workspace_name: "Acme", goal_id: "g_ship", goal_title: GOAL });
    assert.deepEqual(["startup", "clear", undefined, "resume", "compact"].map((x) => start(x)), [{ feed: "ws_acme" }, { feed: "ws_acme" }, { feed: "ws_acme" }, null, null]);
    assert.equal(start("startup", s.t.root), null, "outside the folder");
    assert.equal(planFollowed(s.t.home, "claude-code", { session_id: "new", cwd: s.cwd }, false), null, "a private session's prompt in that folder");
    fs.writeFileSync(files.me, JSON.stringify({ ...me, signed_out: true }));
    assert.equal(start("startup"), null);
    fs.writeFileSync(files.me, JSON.stringify(me));
    setRule(s.t.home, { dir: s.cwd, workspace_id: "ws_acme", workspace_name: "Acme", goal_id: null, goal_title: null });
    assert.equal(start("startup"), null, "a rule without a goal");
  });
});

describe("nothing waits that has nothing to wait for", () => {
  test("a server that hangs holds up one prompt, for at most the 1.5 s a hook waits, and an answer that comes later is used", async () => {
    const s = await shared();
    const server = hang(s.fake);
    s.launch("Ship the v2 onboarding flow to EU customers");
    const slow = await s.prompt();
    assert.equal(slow.out, null, "it goes on with what it has");
    assert.ok(slow.ms >= 1_400, `waited ${slow.ms} ms`);
    const lock = fs.statSync(layout.planLock(s.t.home)).mtimeMs;
    await waitFor(() => Date.now() - lock > 1_600, 5_000);
    const next = await s.prompt();
    assert.equal(next.out, null);
    assert.ok(next.ms < slow.ms - 500, `the next one is not held up: ${next.ms} ms after ${slow.ms} ms`);
    server.open();
    await waitFor(() => s.lastRead(), 10_000, "the late answer");
    assert.match(context(await s.prompt()), /to EU customers/);
  });

  test("a server that takes longer to answer than a hook waits holds up one prompt a minute, until a read is quick again", async () => {
    const s = await shared();
    const answersAfter = (ms: number) =>
      (s.fake.beforeReply = async (_m, p) => {
        if (p.endsWith("/directives")) await new Promise((r) => setTimeout(r, ms));
      });
    answersAfter(2_000);
    const first = await s.prompt();
    assert.ok(first.ms >= 1_400, `waited ${first.ms} ms`);
    await s.readEnded();
    s.later(5_000);
    const next = await s.prompt();
    assert.ok(next.ms < first.ms - 500, `the next one is not held up: ${next.ms} ms after ${first.ms} ms`);
    await s.readEnded();
    s.later(60_000);
    const minute = await s.prompt();
    assert.ok(minute.ms >= 1_400, `a minute later one waits again: ${minute.ms} ms`);
    await s.readEnded();
    answersAfter(0);
    await waitFor(
      async () => {
        s.later(5_000);
        const version = s.launch(`Ship the v2 onboarding flow (${Date.now()})`);
        const told = context(await s.prompt()).includes(`is now v${version} `);
        await s.readEnded();
        return told;
      },
      30_000,
      "a prompt with the version launched just before it",
    );
  });

  test("a busy turn never waits: a tool call within 15 s of the last read starts one and goes on, also while the server hangs", async () => {
    const s = await shared();
    await s.tool();
    await waitFor(() => s.lastRead(), 10_000, "the first read");
    const server = hang(s.fake);
    /** The last read ended this long ago, and began 100 ms before that: with one time for both it could pass for one still running. */
    const age = (ms: number) => {
      for (const [f, ago] of [[layout.planRead(s.t.home), ms], [layout.planLock(s.t.home), ms + 100]] as const) fs.utimesSync(f, new Date(Date.now() - ago), new Date(Date.now() - ago));
    };
    age(9_000);
    const before = fs.statSync(layout.planLock(s.t.home)).mtimeMs;
    const busy = await s.tool();
    assert.ok(busy.ms < 1_400, `not held up: ${busy.ms} ms`);
    assert.ok(fs.statSync(layout.planLock(s.t.home)).mtimeMs > before, "a read was started");
    age(16_000);
    const quiet = await s.tool();
    assert.ok(quiet.ms >= 1_400 && quiet.ms < 4_000, `waited once, for at most the 1.5 s: ${quiet.ms} ms`);
    assert.equal(quiet.out?.hookSpecificOutput?.permissionDecision, undefined, "and went on with what is here");
    server.open();
  });

  test("a server that cannot be reached: the read says so, and no prompt waits until one gets through", async () => {
    const s = await shared();
    s.fake.setOffline(true);
    await s.prompt();
    const read = await waitFor(() => s.lastRead(), 10_000, "the failed read");
    assert.match(read.error ?? "", /could not reach the Align server/);
    s.fake.setOffline(false);
    const server = hang(s.fake);
    s.pause();
    const during = await s.prompt();
    assert.ok(during.ms < 1_400, `not held up (${during.ms} ms), though the server now hangs`);
    server.open();
    await waitFor(() => s.lastRead() && !s.lastRead()?.error, 10_000, "a read that got through");
  });

  test("a private session, an `::align` command and ALIGN_NO_AUTOSTART start no read", async () => {
    const s = await shared();
    const reads = () => fs.statSync(layout.planLock(s.t.home), { throwIfNoEntry: false })?.mtimeMs ?? null;
    const before = reads();
    await hook(s.t, "UserPromptSubmit", { session_id: "dddddddd-1111-2222-3333-444444444444", prompt_id: "x", prompt: "hello", cwd: s.cwd });
    await hook(s.t, "UserPromptSubmit", { session_id: s.sid, prompt_id: "y", prompt: "::align status", cwd: s.cwd });
    await s.prompt(false);
    assert.equal(reads(), before);
  });
});

describe("the read itself (plan-read.js)", () => {
  const read = (t: TestEnv) =>
    new Promise<void>((resolve, reject) => {
      spawn(process.execPath, [path.join(DIST, "plan-read.js")], { env: t.env, stdio: "ignore" }).on("error", reject).on("close", () => resolve());
    });

  test("what it found is reported to the server at once, by the pass that follows it", async () => {
    const s = await shared();
    s.launch("Ship the v2 onboarding flow to EU customers");
    await read(s.t);
    const { id } = s.fake.directives.at(-1)!;
    assert.deepEqual(s.fake.receipts.filter((r) => r.id === id && r.session_key === s.key).map((r) => r.state), ["received"]);
  });

  test("a server that never answers: it ends after 10 s, and says so", async () => {
    const s = await shared();
    hang(s.fake);
    await read(s.t);
    assert.equal(s.lastRead()?.error, "no answer from the Align server within 10 s");
  });
});

describe("what a hook waits for (readPlan)", () => {
  /** A machine whose `plan-read.js` is a stand-in that does `body` with `files`. */
  function standIn(body: string) {
    const t = makeEnv();
    cleanups.push(() => t.cleanup());
    const files = { mark: layout.planRead(t.home), lock: layout.planLock(t.home), goals: layout.feed(t.home, "ws_a") };
    fs.mkdirSync(path.dirname(files.goals), { recursive: true });
    fs.writeFileSync(path.join(t.root, "plan-read.js"), `const fs = require("node:fs"); const files = ${JSON.stringify(files)}; ${body}`);
    return {
      files,
      read: async (want: Parameters<typeof readPlan>[3]) => {
        const t0 = Date.now();
        await readPlan(t.home, path.join(t.root, "hook.js"), { ...t.env, ALIGN_NO_AUTOSTART: "" }, want);
        return Date.now() - t0;
      },
      /** The last read began `began` ms ago and ended `ended` ms ago; without that it still runs. */
      last: (began: number, ended = began + 60_000, error?: string) => {
        for (const [f, ago] of [[files.lock, began], [files.mark, ended]] as const) {
          const at = new Date(Date.now() - ago);
          fs.writeFileSync(f, JSON.stringify({ at: at.toISOString(), error } satisfies PlanRead));
          fs.utimesSync(f, at, at);
        }
      },
    };
  }

  test("a read that can be expected in time, and no other", async () => {
    const s = standIn("setTimeout(() => {}, 4_000);");
    const [gone, eightHours] = ["could not reach the Align server", 8 * 3_600_000];
    for (const [what, began, ended, waits, error] of [
      ["the last read was quick", 10_400, 10_000, true, undefined],
      ["the last read took longer than a hook waits", 12_000, 10_000, false, undefined],
      ["so it did, more than a minute ago", 63_000, 61_000, true, undefined],
      ["one that began a moment ago still runs", 300, undefined, true, undefined],
      ["one still runs that began longer ago than a hook waits", 1_700, undefined, false, undefined],
      ["the last read could not reach the server", 10_400, 10_000, false, gone],
      ["nor could it 8 hours ago, before the computer went to sleep", eightHours + 400, eightHours, true, gone],
    ] as const) {
      s.last(began, ended, error);
      const ms = await s.read({ every: 1_000, wait: 1_000 });
      assert.equal(ms >= 1_000, waits, `${what}: ${ms} ms`);
    }
  });

  test("a start waits for its workspace's goals; a read that ended without an answer is not waited for", async () => {
    const goals = standIn("fs.writeFileSync(files.mark, '{}'); setTimeout(() => fs.writeFileSync(files.goals, '{}'), 400);");
    await goals.read({ every: 1_000, wait: 20_000, feed: "ws_a" });
    assert.ok(fs.existsSync(goals.files.goals), "not only for the read's mark, which every read leaves");
    fs.utimesSync(goals.files.goals, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const before = mtime(goals.files.goals);
    await goals.read({ every: 1_000, wait: 20_000, feed: "ws_a" });
    assert.ok(mtime(goals.files.goals) > before, "read again when the goals are old, however new the last read is");
    for (const feed of [undefined, "ws_a"]) {
      const ms = await standIn("process.exit(1);").read({ every: 1_000, wait: 20_000, feed });
      assert.ok(ms < 15_000, `${feed ?? "no goals"}: ${ms} ms`);
    }
  });

  test("while one goes unanswered, the next begins no sooner than `every` after it", async () => {
    const s = standIn("setTimeout(() => {}, 1_000);");
    const began = async (ago: number) => {
      s.last(ago);
      const before = mtime(s.files.lock);
      await s.read({ every: 5_000, wait: 0 });
      return mtime(s.files.lock) > before;
    };
    assert.deepEqual([await began(300), await began(2_000), await began(4_500), await began(5_500)], [false, false, false, true]);
  });
});
