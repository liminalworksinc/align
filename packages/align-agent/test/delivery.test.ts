// What a hook tells counts as told only when the coding app gets the output that carries it. Whatever replaces that
// output (a local pause, a guardrail, a rule left unchecked, a stop that arrives while the hook waits, a steering
// interrupt, the deadline), the change is told by the next hook, once, and `applied` is recorded then.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { holdRecords, settleRecords } from "../src/hooks/delivery.ts";
import { preToolUse, userPromptSubmit } from "../src/hooks/handlers.ts";
import { blockRecordFile } from "../src/supervision/block-rules.ts";
import { steer } from "../src/supervision/engine/mailbox.ts";
import { parseHookInput } from "../src/supervision/hooks/handler.ts";
import { SteeringDelivery } from "../src/supervision/hooks/steering-delivery.ts";
import { pauseFile } from "../src/supervision/pause.ts";
import { record } from "../src/hooks/siblings.ts";
import { readJson, writeJsonAtomic } from "../src/shared/fsx.ts";
import { layout, listSpool, localId } from "../src/shared/layout.ts";
import type { GoalSnapshot, Harness, HotState, InjectedState } from "../src/shared/types.ts";
import { ctxFor, HOOK, makeEnv, SHARE_GOAL, shareSession, type TestEnv } from "./helpers.ts";
import { put, tmpDb } from "./supervision/helpers.ts";

const V4: GoalSnapshot = { ...SHARE_GOAL, version: 4, measures: [{ ...SHARE_GOAL.measures[0], target: "5 min" }, SHARE_GOAL.measures[1]] };
const NEXT: GoalSnapshot = { ...SHARE_GOAL, id: "g_next", version: 1, title: "Cut the build time" };
const CHANGE = /is now v4 \(active\)\. Target of "New workspace reaches first shared session in under 10 minutes" is now "5 min" \(was "10 min"\)\./;

let t: TestEnv;
let local: string;
let server: http.Server | null = null;
const ends: (() => void)[] = [];
after(() => ends.forEach((end) => end()));

beforeEach(async () => {
  await stopServer();
  t = makeEnv();
  ends.push(t.cleanup);
  local = path.join(t.root, "local");
  fs.mkdirSync(path.join(local, "latches"), { recursive: true, mode: 0o700 });
  t.env.ALIGN_SUPERVISION_HOME = local;
});

async function stopServer(): Promise<void> {
  if (!server) return;
  const s = server;
  server = null;
  s.closeAllConnections();
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

/** The local service, answering each hook with `reply` (null: never). `asked` runs before the answer. */
async function service(reply: object | null, asked: () => void = () => undefined): Promise<string[]> {
  const paths: string[] = [];
  server = http.createServer((req, res) => {
    paths.push(req.url || "");
    req.resume().on("end", () => {
      asked();
      if (reply) res.end(JSON.stringify(reply));
    });
  });
  const socket = path.join(local, "supervise.sock");
  server.listen(socket);
  await once(server, "listening");
  fs.chmodSync(socket, 0o600);
  return paths;
}

/** `wait`: the wait for the service never ends by itself, so its answer ends it ("answer", however busy this process
 *  is), or the hook's own deadline does ("deadline"). */
function hook(cli: string, event: string, input: object, wait?: "answer" | "deadline"): Promise<any> {
  const noTimeout = "data:text/javascript,AbortSignal.timeout=()=>new AbortController().signal;";
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [...(wait ? ["--import", noTimeout] : []), HOOK, cli, event], { env: { ...t.env, ...(wait === "answer" ? { ALIGN_HOOK_DEADLINE_MS: "10000" } : {}) }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    p.on("close", () => resolve(out ? JSON.parse(out) : {}));
    p.stdin.end(JSON.stringify(input));
  });
}

const spooled = (type: string) => listSpool(t.home).map((f) => readJson<any>(f)).filter((r) => r?.type === type);
const applied = () => spooled("applied").flatMap((r) => r.directive_ids);
const injected = (lid: string) => readJson<InjectedState>(layout.injected(t.home, lid))!;
const contextOf = (o: any): string => o.hookSpecificOutput?.additionalContext ?? o.additional_context ?? o.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
const pause = (sid: string) => fs.writeFileSync(pauseFile(local, sid), JSON.stringify({ session_id: sid, local_supervision: true, reason: "lunch" }), { mode: 0o600 });
const resume = (sid: string) => fs.rmSync(pauseFile(local, sid), { force: true });

/** A shared session that got version 3 at its start, and a hot file as `change` leaves it afterwards. */
async function session(harness: Harness, cli: string, start: [string, object], sid: string, change: (hot: HotState) => void): Promise<string> {
  const ctx = ctxFor(t);
  const lid = shareSession(ctx, harness, sid);
  ctx.db.close();
  assert.match(contextOf(await hook(cli, start[0], start[1])), /Ship the v2 onboarding flow/);
  const hot = readJson<HotState>(layout.hot(t.home, lid))!;
  change(hot);
  writeJsonAtomic(layout.hot(t.home, lid), hot);
  return lid;
}
const newVersion = (hot: HotState) => {
  hot.goal = V4;
  hot.pending_directives = ["dir_v4"];
};
const switched = (hot: HotState) => {
  hot.pending_binding = { id: "pb_1", goal_id: NEXT.id, goal: NEXT, cause: "switch", origin: null, directive_id: "dir_move" };
};

describe("a tool call whose output is replaced", () => {
  const sid = "replaced";
  const lid = localId("claude-code", sid);
  const call = { session_id: sid, cwd: "/tmp/synthetic-repo", tool_name: "Bash", tool_input: { command: "true" }, tool_use_id: "call" };
  const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "a guardrail" } };
  const stopLatch = () => writeJsonAtomic(layout.latch(t.home, lid), { v: 1, stopped: true });
  const rule = () => writeJsonAtomic(blockRecordFile(local), { schema: 1, sessions: [sid], workstreams: [], repos: [] });

  const paths: Record<string, { arrange: () => Promise<unknown> | void; reason: RegExp; lift: () => void; wait?: "answer" | "deadline" }> = {
    "a local pause": { arrange: () => pause(sid), reason: /paused locally/, lift: () => resume(sid) },
    "a pause that arrives while the hook waits": { arrange: () => service({ stdout: "" }, () => pause(sid)), reason: /paused locally/, lift: () => resume(sid), wait: "answer" },
    "a guardrail": { arrange: () => service({ stdout: JSON.stringify(deny), exit_code: 2, guardrails_checked: true }), reason: /a guardrail/, lift: () => undefined, wait: "answer" },
    "a block rule left unchecked": { arrange: () => (rule(), service({ nothing: true })), reason: /could not check it/, lift: () => fs.rmSync(blockRecordFile(local)) },
    "a block rule with the service off": { arrange: rule, reason: /could not check it/, lift: () => fs.rmSync(blockRecordFile(local)) },
    "a stop that arrives while the hook waits": { arrange: () => service({ stdout: "" }, stopLatch), reason: /was stopped/, lift: () => fs.rmSync(layout.latch(t.home, lid)), wait: "answer" },
    "a steering interrupt": {
      arrange: () => service({ stdout: "", offer: { token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", mode: "mid_turn_interrupt", text: "Stop and run the tests." } }),
      reason: /Stop and run the tests/,
      lift: () => undefined,
      wait: "answer",
    },
    "the deadline, with a stop that just arrived": { arrange: () => service(null, stopLatch), reason: /was stopped/, lift: () => fs.rmSync(layout.latch(t.home, lid)), wait: "deadline" },
  };

  for (const [name, { arrange, reason, lift, wait }] of Object.entries(paths)) {
    test(name, async () => {
      await session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, newVersion);
      await arrange();
      const refused = await hook("claude", "PreToolUse", call, wait);
      assert.match(refused.hookSpecificOutput?.permissionDecisionReason ?? "", reason);
      assert.deepEqual(applied(), [], "nothing was told, so nothing is applied");
      assert.equal(injected(lid).goal_version, 3);

      await stopServer();
      lift();
      assert.match(contextOf(await hook("claude", "PreToolUse", call)), CHANGE);
      assert.deepEqual(applied(), ["dir_v4"]);
      assert.equal(contextOf(await hook("claude", "PreToolUse", call)), "", "told once");
      assert.deepEqual(applied(), ["dir_v4"]);
    });
  }

  test("the server's message about a version the agent already has is confirmed at the next tool call, with nothing told", async () => {
    await session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, (hot) => {
      hot.pending_directives = ["dir_v3"];
    });
    pause(sid);
    await hook("claude", "PreToolUse", call);
    assert.deepEqual(applied(), [], "a refused call confirms nothing");
    resume(sid);
    assert.deepEqual(await hook("claude", "PreToolUse", call), {});
    assert.deepEqual(applied(), ["dir_v3"]);
    assert.deepEqual(await hook("claude", "PreToolUse", call), {});
    assert.deepEqual(applied(), ["dir_v3"], "once");
  });

  test("a move to another goal is confirmed by the prompt that makes it, never by news of the goal the agent is still on", async () => {
    const both = (hot: HotState) => (newVersion(hot), switched(hot), hot.pending_directives.push("dir_move"));
    await session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, both);
    assert.match(contextOf(await hook("claude", "PreToolUse", call)), CHANGE);
    assert.deepEqual(applied(), ["dir_v4"]);
    await hook("claude", "PreToolUse", call);
    assert.match(contextOf(await hook("claude", "SessionStart", { session_id: sid, source: "compact" })), /Ship the v2 onboarding flow/);
    assert.deepEqual(applied(), ["dir_v4"], "still on the old goal, in full after a compact");
    assert.match(contextOf(await hook("claude", "UserPromptSubmit", { session_id: sid, prompt_id: "p1", cwd: "/tmp/synthetic-repo", prompt: "go on" })), /counts toward goal "Cut the build time"/);
    assert.deepEqual(applied(), ["dir_v4", "dir_move"]);
  });

  test("an advisory steering message is added to the change, which is told", async () => {
    await session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, newVersion);
    await service({ stdout: "", offer: { token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", mode: "mid_turn_advisory", text: "Mind the tests." } });
    const told = contextOf(await hook("claude", "PreToolUse", call));
    assert.match(told, CHANGE);
    assert.match(told, /Mind the tests\./);
    assert.deepEqual(applied(), ["dir_v4"]);
  });

  test("a sibling's change is told after the pause", async () => {
    await session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, () => undefined);
    const ctx = ctxFor(t);
    const other = shareSession(ctx, "codex", "sibling");
    ctx.db.close();
    const file = path.join(t.root, "work.txt");
    fs.writeFileSync(file, "x\n");
    record(t.home, lid, [{ t: "read", at: new Date(Date.now() - 20_000).toISOString(), p: file, g: SHARE_GOAL.id }]);
    record(t.home, other, [{ t: "edit", at: new Date(Date.now() - 10_000).toISOString(), p: file, g: SHARE_GOAL.id }]);
    pause(sid);
    await hook("claude", "PreToolUse", call);
    resume(sid);
    assert.match(contextOf(await hook("claude", "PreToolUse", call)), /work\.txt/);
    assert.doesNotMatch(contextOf(await hook("claude", "PreToolUse", call)), /work\.txt/);
  });
});

describe("a prompt whose output is replaced", () => {
  const sid = "prompted";
  const start: [string, object] = ["SessionStart", { session_id: sid, source: "startup" }];
  const prompt = (n: number) => ({ session_id: sid, prompt_id: `p${n}`, cwd: "/tmp/synthetic-repo", prompt: "go on" });

  for (const late of [false, true]) {
    test(late ? "a pause that arrives while the hook waits" : "a local pause", async () => {
      await session("claude-code", "claude", start, sid, switched);
      if (late) await service({ stdout: "" }, () => pause(sid));
      else pause(sid);
      const refused = await hook("claude", "UserPromptSubmit", prompt(1));
      assert.equal(refused.decision, "block");
      assert.match(refused.reason, /paused locally/);
      assert.deepEqual(applied(), []);

      await stopServer();
      resume(sid);
      assert.match(contextOf(await hook("claude", "UserPromptSubmit", prompt(2))), /counts toward goal "Cut the build time"/);
      assert.deepEqual(applied(), ["dir_move"]);
      assert.equal(spooled("epoch_open").length, 1, "the new goal's epoch opens once");
      assert.equal(contextOf(await hook("claude", "UserPromptSubmit", prompt(3))), "", "told once");
    });
  }
});

describe("a prompt beside a tool call of the running turn, both with news to tell", () => {
  const sid = "beside";
  const lid = localId("claude-code", sid);
  const prompt = () => userPromptSubmit(t.home, "claude-code", { session_id: sid, prompt_id: "p1", cwd: "/tmp/synthetic-repo", prompt: "go on" });
  const call = () => preToolUse(t.home, "claude-code", { session_id: sid, cwd: "/tmp/synthetic-repo", tool_name: "Bash", tool_input: { command: "true" }, tool_use_id: "call" });
  const start = () => session("claude-code", "claude", ["SessionStart", { session_id: sid, source: "startup" }], sid, newVersion);
  const lock = () => `${layout.injected(t.home, lid)}.lock`;

  test("the prompt is first: the tool call leaves it to the prompt", async () => {
    await start();
    holdRecords();
    try {
      assert.match(contextOf(prompt()), CHANGE);
      assert.equal(call(), null);
    } finally {
      settleRecords({ context: true, message: true });
    }
    assert.deepEqual(applied(), ["dir_v4"]);
    assert.equal(fs.existsSync(lock()), false);
    assert.equal(call(), null, "told once");
  });

  test("the tool call is first: the prompt waits for it and does not say it again", async () => {
    await start();
    fs.mkdirSync(lock());
    const told = { ...injected(lid), goal_version: V4.version, goal_measures: undefined, applied: ["dir_v4"] };
    const other = new Worker(
      `const { workerData: w } = require("node:worker_threads"), fs = require("node:fs");
       setTimeout(() => { fs.writeFileSync(w.file, w.told); fs.rmdirSync(w.lock); }, 30);`,
      { eval: true, workerData: { file: layout.injected(t.home, lid), told: JSON.stringify(told), lock: lock() } },
    );
    await once(other, "online");
    assert.doesNotMatch(contextOf(prompt() ?? {}), /is now v4/);
    await once(other, "exit");
  });

  test("the tool call takes too long: the prompt says it, since a prompt never leaves without news", async () => {
    await start();
    fs.mkdirSync(lock());
    const from = performance.now();
    assert.match(contextOf(prompt()), CHANGE);
    assert.ok(performance.now() - from < 1_000);
    assert.equal(fs.existsSync(lock()), true, "the other's lock is left alone");
  });
});

describe("coding apps that do not show a prompt hook's context", () => {
  const sid = "cur";
  const prompt = (n: number) => ({ conversation_id: sid, generation_id: `g${n}`, prompt: "go on", cwd: "/tmp/synthetic-repo" });
  const tool = { conversation_id: sid, tool_name: "Read", tool_input: { path: "a.txt" }, tool_use_id: "c", cwd: "/tmp/synthetic-repo" };
  const start: [string, object] = ["sessionStart", { conversation_id: sid }];

  test("Cursor hears a new version after its next tool call, and applied is recorded then", async () => {
    await session("cursor", "cursor", start, sid, newVersion);
    assert.deepEqual(await hook("cursor", "beforeSubmitPrompt", prompt(1)), {});
    assert.deepEqual(await hook("cursor", "preToolUse", tool), { permission: "allow" });
    assert.deepEqual(applied(), []);
    assert.match((await hook("cursor", "postToolUse", tool)).additional_context, CHANGE);
    assert.deepEqual(applied(), ["dir_v4"]);
    assert.deepEqual(await hook("cursor", "postToolUse", tool), {});
    assert.deepEqual(await hook("cursor", "beforeSubmitPrompt", prompt(2)), {});
    assert.deepEqual(applied(), ["dir_v4"]);
  });

  test("Cursor moves to another goal at a prompt, never between two tool calls, and hears it after the next one", async () => {
    await session("cursor", "cursor", start, sid, switched);
    assert.deepEqual(await hook("cursor", "postToolUse", tool), {});
    assert.deepEqual(applied(), []);
    assert.deepEqual(await hook("cursor", "beforeSubmitPrompt", prompt(1)), {});
    assert.equal(spooled("epoch_open").length, 1);
    assert.match((await hook("cursor", "postToolUse", tool)).additional_context, /counts toward goal "Cut the build time"/);
    assert.deepEqual(applied(), ["dir_move"]);
    assert.deepEqual(await hook("cursor", "postToolUse", tool), {});
  });

  test("a steering message offered at Cursor's prompt stays queued", async () => {
    await session("cursor", "cursor", start, sid, () => undefined);
    const paths = await service({ stdout: "", offer: { token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", mode: "next_turn", text: "Mind the tests." } });
    assert.deepEqual(await hook("cursor", "beforeSubmitPrompt", prompt(1)), {});
    assert.equal(paths.length, 1);
    assert.ok(!paths.some((p) => p.startsWith("/steering/ack/")), paths.join(" "));
  });

  test("the service keeps a steering message for Cursor until a tool call, and the hook puts it in and confirms it", async () => {
    const { db } = tmpDb();
    put(db, { at: Date.now(), session_id: sid, harness: "cursor" });
    steer(db, { target: { session_id: sid }, mode: "next_turn", message: "Mind the tests.", force: true });
    const delivery = new SteeringDelivery();
    const at = (event: string) => delivery.offer(db, parseHookInput("cursor", event, { conversation_id: sid, prompt: "go", tool_name: "Shell", tool_input: { command: "ls" } })!, Date.now());
    assert.equal(at("beforeSubmitPrompt"), undefined);
    const offer = at("postToolUse");
    assert.match(offer?.text ?? "", /Mind the tests/);
    assert.ok(delivery.acknowledge(db, offer!.token, Date.now()));
    assert.equal(at("postToolUse"), undefined, "told once");

    await session("cursor", "cursor", start, sid, () => undefined);
    const paths = await service({ stdout: "", offer });
    assert.match((await hook("cursor", "postToolUse", tool)).additional_context, /Mind the tests/);
    assert.ok(paths.includes(`/steering/ack/${offer!.token}`), paths.join(" "));
  });

  test("a tool hook that carries no context leaves a sibling's change for the next prompt", async () => {
    const lid = await session("gemini-cli", "gemini-cli", ["SessionStart", { session_id: sid }], sid, () => undefined);
    const ctx = ctxFor(t);
    const other = shareSession(ctx, "codex", "sibling");
    ctx.db.close();
    const file = path.join(t.root, "work.txt");
    fs.writeFileSync(file, "x\n");
    record(t.home, lid, [{ t: "read", at: new Date(Date.now() - 20_000).toISOString(), p: file, g: SHARE_GOAL.id }]);
    record(t.home, other, [{ t: "edit", at: new Date(Date.now() - 10_000).toISOString(), p: file, g: SHARE_GOAL.id }]);
    const input = { session_id: sid, cwd: "/tmp/synthetic-repo" };
    assert.deepEqual(await hook("gemini-cli", "BeforeTool", { ...input, tool_name: "run_shell_command", tool_input: { command: "true" } }), {});
    assert.match(contextOf(await hook("gemini-cli", "BeforeAgent", { ...input, prompt: "go on" })), /work\.txt .*after this session last read it/);
  });
});

test("Antigravity: a paused prompt ends the call before the model, and the change is told after it", async () => {
  const sid = "agy";
  await session("antigravity", "antigravity", ["SessionStart", { conversationId: sid }], sid, newVersion);
  pause(sid);
  const call = { conversationId: sid, lastUserInput: "go on", cwd: "/tmp/synthetic-repo" };
  const refused = await hook("antigravity", "PreInvocation", call);
  assert.equal(refused.terminationBehavior, "terminate");
  assert.match(refused.injectSteps[0].errorMessage.userMessage, /paused locally/);
  assert.deepEqual(applied(), []);
  resume(sid);
  assert.match(contextOf(await hook("antigravity", "PreInvocation", call)), CHANGE);
  assert.deepEqual(applied(), ["dir_v4"]);
  assert.deepEqual(await hook("antigravity", "PreInvocation", call), {});
});
