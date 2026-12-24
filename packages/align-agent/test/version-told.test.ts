// The web says which version of its goal a session's agent has. It knows that from this machine alone: the version in the
// agent's context as its sharing starts (`in_context`), and a receipt once a hook has given it another one. An agent
// that was told nothing is never said to have a version.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { sessionKey } from "../src/keys.ts";
import { readJson } from "../src/shared/fsx.ts";
import { layout, localId } from "../src/shared/layout.ts";
import type { HotState } from "../src/shared/types.ts";
import { syncOnce } from "../src/sync.ts";
import { FakeServer } from "./fake-server.ts";
import { claudeAssistant, claudeUser, ctxFor, makeEnv, runCli, runHook, usage, writeLines } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const GOAL = "Ship the v2 onboarding flow";
let n = 0;

/** A signed-in machine, and one coding session on it. */
async function machine() {
  const fake = new FakeServer();
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  const cwd = path.join(t.root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const sid = `cccccccc-1111-2222-3333-${String(n++).padStart(12, "0")}`;
  const ctx = ctxFor(t);
  const key = sessionKey(ctx.secret, "ws_acme", "claude-code", sid);
  const context = (r: { stdout: string }): string => (r.stdout ? ((JSON.parse(r.stdout).hookSpecificOutput?.additionalContext as string | undefined) ?? "") : "");
  let p = 0;
  return {
    t,
    fake,
    cwd,
    key,
    lid: localId("claude-code", sid),
    start: (source = "startup") => context(runHook(t, "claude", "SessionStart", { session_id: sid, source, cwd })),
    prompt: () => context(runHook(t, "claude", "UserPromptSubmit", { session_id: sid, prompt_id: `p${++p}`, prompt: "go on", cwd })),
    tool: () => context(runHook(t, "claude", "PreToolUse", { session_id: sid, tool_name: "Read", tool_input: { file_path: path.join(cwd, "a.txt") }, cwd })),
    sync: async (times = 1) => {
      for (let i = 0; i < times; i++) await syncOnce(ctx, { tailBudgetMs: 200 });
    },
    /** The periods the server recorded for this session: the goal, and the version its agent had. */
    periods: () => [...fake.epochs.values()].filter((e) => e.session_key === key).map((e) => [e.goal_id, e.in_context]),
    /** The versions the server sent this session, each with what the machine confirmed. */
    versions: () =>
      fake.directives
        .filter((d) => d.kind === "goal_version" && d.session_keys.includes(key))
        .map((d) => [d.goal!.version, ...fake.receipts.filter((r) => r.id === d.id && r.session_key === key).map((r) => r.state)]),
    launch: (title: string) => {
      const goal = { ...fake.bumpGoal("ws_acme", "g_ship", { title }) };
      const on = [...fake.sessions].filter(([, s]) => s.state === "shared").map(([k]) => k).filter((k) => [...fake.epochs.values()].some((e) => e.session_key === k && e.goal_id === "g_ship" && !e.ends_at));
      if (on.length) fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: on, goal, binding: null });
      return goal.version;
    },
    share: async (...more: string[]) => {
      const r = await runCli(t, ["share", "--workspace", "Acme", "--goal", "Ship the v2", "--yes", ...more]);
      assert.equal(r.code, 0, r.stderr);
    },
  };
}

describe("the server counts a version as in the agent's context only once it is", () => {
  test("shared from a terminal while the agent works: it has none, until the next prompt gives it the goal", async () => {
    const s = await machine();
    s.start();
    s.prompt();
    await s.share("--latest");
    await s.sync(2);
    assert.deepEqual(s.periods(), [["g_ship", null]], "recorded with no version, though the goal is at version 1");
    assert.deepEqual(s.versions(), [[1, "received"]], "sent to this session, and on its machine");
    assert.equal(s.tool(), "", "sharing takes effect at a prompt");
    await s.sync();
    assert.deepEqual(s.versions(), [[1, "received"]]);
    assert.match(s.prompt(), new RegExp(`counts toward goal "${GOAL}"`));
    await s.sync();
    assert.deepEqual(s.versions(), [[1, "received", "applied"]]);
    assert.equal(s.prompt(), "", "told once");
  });

  test("shared by a folder rule: the envelope at its start gave it the goal, and nothing more is sent", async () => {
    const s = await machine();
    await s.share("--dir", s.cwd);
    await s.sync();
    assert.match(s.start(), new RegExp(`^Goal: ${GOAL}$`, "m"));
    await s.sync(2);
    assert.deepEqual(s.periods(), [["g_ship", 1]]);
    assert.deepEqual(s.versions(), []);
  });

  test("started from an older copy of the goal, while a newer version was launched: it has the older one, then hears the newer", async () => {
    const s = await machine();
    await s.share("--dir", s.cwd);
    await s.sync();
    s.fake.setOffline(true);
    assert.match(s.start(), new RegExp(`^Goal: ${GOAL}$`, "m"), "from the copy on this machine");
    s.launch(`${GOAL} to EU customers`);
    s.fake.setOffline(false);
    await s.sync(2);
    assert.deepEqual(s.periods(), [["g_ship", 1]], "the server knows it started on version 1");
    assert.deepEqual(s.versions(), [[2, "received"]]);
    assert.match(s.tool(), /"Ship the v2 onboarding flow to EU customers" .*is now v2 \(active\)/, "the next tool call tells it");
    await s.sync();
    assert.deepEqual(s.versions(), [[2, "received", "applied"]]);
  });

  test("a message about a version the agent already has, from the goals feed, is confirmed at once", async () => {
    const s = await machine();
    await s.share("--dir", s.cwd);
    await s.sync();
    s.start();
    await s.sync(2);
    const goal = { ...s.fake.bumpGoal("ws_acme", "g_ship", { title: `${GOAL} on Friday` }) };
    await s.sync();
    assert.match(s.tool(), /is now v2 \(active\)/, "the feed brought it");
    s.fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [s.key], goal, binding: null });
    await s.sync();
    assert.deepEqual(s.versions(), [[2, "received", "applied"]], "in the pass that read the message, without another prompt or tool call");
    assert.deepEqual(readJson<HotState>(layout.hot(s.t.home, s.lid))?.pending_directives, []);
    assert.equal(s.tool(), "", "and it is not told again");
  });

  test("shared again toward another goal: the version of the goal it had before says nothing about the new one", async () => {
    const s = await machine();
    await s.share("--dir", s.cwd);
    await s.sync();
    s.start();
    s.prompt();
    await s.sync(2);
    // Signing out ends a share, and this is how its person takes it up for something else.
    assert.equal((await runCli(s.t, ["logout"])).code, 0);
    assert.equal((await runCli(s.t, ["login", "--name", "Test Mac"])).code, 0);
    const again = await runCli(s.t, ["share", s.lid.slice(0, 8), "--workspace", "Acme", "--goal", "g_perf", "--yes"]);
    assert.equal(again.code, 0, again.stderr);
    await s.sync(2);
    assert.deepEqual(s.periods(), [["g_ship", 1], ["g_perf", null]]);
    assert.match(s.prompt(), /counts toward goal "Cut hook latency"/);
    await s.sync();
    assert.deepEqual(s.versions(), [[1, "received", "applied"]], "sent for the new goal, and confirmed by the prompt that told it");
  });

  test("a finished session shared afterwards has no version; taken up again, it hears the goal", async () => {
    const s = await machine();
    const sid = "dddddddd-1111-2222-3333-444444444444";
    const at = (ms: number) => new Date(Date.now() - 3 * 3_600_000 + ms).toISOString();
    writeLines(path.join(s.t.claudeDir, "projects", "-repo", `${sid}.jsonl`), [
      { ...claudeUser(sid, "p1", at(0)), cwd: s.cwd },
      { ...claudeAssistant(sid, "req_1", at(60_000), usage(10, 5)), cwd: s.cwd },
    ]);
    await s.share("--dir", s.cwd, "--past", "1");
    await s.sync(2);
    const [past] = [...s.fake.epochs.values()];
    assert.deepEqual([past.origin, past.in_context], ["past_import", null]);
    const states = () => s.fake.receipts.filter((r) => r.session_key === past.session_key).map((r) => r.state);
    assert.deepEqual(states(), ["received"]);
    const resumed = runHook(s.t, "claude", "SessionStart", { session_id: sid, source: "resume", cwd: s.cwd });
    assert.match(resumed.stdout, /Goal: Ship the v2 onboarding flow/);
    await s.sync();
    assert.deepEqual(states(), ["received", "applied"]);
  });

  test("a server from before this answers as it always did", async () => {
    const s = await machine();
    s.fake.olderPeriods = true;
    s.start();
    s.prompt();
    await s.share("--latest");
    await s.sync(2);
    assert.equal([...s.fake.epochs.values()][0].goal_version_at_start, 1);
    assert.deepEqual(s.versions(), []);
    assert.match(s.prompt(), new RegExp(`counts toward goal "${GOAL}"`));
  });
});
