// What each coding app's own documentation says it sends and takes, against the bytes the built hook writes. The
// payloads are shaped as the vendors' pages say; only Claude Code and Codex have also been run for real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { HOT_ADAPTERS } from "../src/adapters/hot.ts";
import { commitSubject, editedPaths, rawActs, readPaths, shellWrites } from "../src/hooks/siblings.ts";
import { readContextCost } from "../src/shared/context-cost.ts";
import { readJson, writeJsonAtomic } from "../src/shared/fsx.ts";
import { layout, listSpool, localId } from "../src/shared/layout.ts";
import { setRule } from "../src/shared/rules.ts";
import type { GoalSnapshot, Harness, HotState } from "../src/shared/types.ts";
import { inputFolders } from "../src/supervision/call-places.ts";
import { startDaemon } from "../src/supervision/daemon.ts";
import { removeBlockRecord, writeBlockRecord } from "../src/supervision/engine/block-record.ts";
import { addGuardrail, checkGuardrails, type RuleType } from "../src/supervision/engine/guardrails.ts";
import { touchSession } from "../src/supervision/engine/ingest.ts";
import { steer } from "../src/supervision/engine/mailbox.ts";
import { normalizeTool } from "../src/supervision/engine/normalize.ts";
import { pauseFile } from "../src/supervision/pause.ts";
import { ctxFor, HOOK, makeEnv, SHARE_GOAL, shareSession, type TestEnv } from "./helpers.ts";
import { tmpDb, tmpDir } from "./supervision/helpers.ts";

const V4: GoalSnapshot = { ...SHARE_GOAL, version: 4 };
const STOP = { v: 1, stopped: true };
const HOLD = { v: 1, holds: [{ goal_id: SHARE_GOAL.id, goal_title: SHARE_GOAL.title, by: "Kim" }] };

let t: TestEnv;
let local: string;
const ends: (() => void)[] = [];
after(() => ends.forEach((end) => end()));
beforeEach(() => {
  t = makeEnv();
  ends.push(t.cleanup);
  local = path.join(t.root, "local");
  fs.mkdirSync(path.join(local, "latches"), { recursive: true, mode: 0o700 });
  t.env.ALIGN_SUPERVISION_HOME = local;
});

interface Answer { code: number | null; stdout: string; stderr: string; json: any }

/** What the hook answers: `input` is an object, or the exact bytes the app writes. */
function hook(cli: string, event: string, input: object | string, env: NodeJS.ProcessEnv = {}): Promise<Answer> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK, cli, event], { env: { ...t.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    p.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    p.on("close", (code) => {
      let json: any = null;
      try { json = stdout ? JSON.parse(stdout) : null; } catch { /* left null */ }
      resolve({ code, stdout, stderr, json });
    });
    p.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

const spooled = (type: string) => listSpool(t.home).map((f) => readJson<any>(f)).filter((r) => r?.type === type);
const applied = () => spooled("applied").flatMap((r) => r.directive_ids);

function shared(harness: Harness, sid: string): string {
  const ctx = ctxFor(t);
  const lid = shareSession(ctx, harness, sid);
  ctx.db.close();
  return lid;
}

/** Version 4 is launched after the session heard version 3. */
function launch(lid: string): void {
  const hot = readJson<HotState>(layout.hot(t.home, lid))!;
  hot.goal = V4;
  hot.pending_directives = ["dir_v4"];
  writeJsonAtomic(layout.hot(t.home, lid), hot);
}

/** A folder whose sessions start shared with the goal. */
function ruled(): string {
  const dir = path.join(t.root, "repo");
  fs.mkdirSync(dir);
  setRule(t.home, { dir, workspace_id: "ws_1", workspace_name: "Acme", goal_id: SHARE_GOAL.id, goal_title: SHARE_GOAL.title });
  writeJsonAtomic(layout.me(t.home), { signed_out: false, workspaces: [{ id: "ws_1", name: "Acme" }] });
  writeJsonAtomic(layout.feed(t.home, "ws_1"), { workspace_id: "ws_1", workspace_name: "Acme", goals: [{ ...SHARE_GOAL, bindable: true }] });
  return dir;
}

/** The locks this computer's service leaves in a file for the time it is off. */
const mirror = (locks: object) => writeJsonAtomic(path.join(local, "mission-locks.json"), { v: 1, written_at: Date.now(), boundaries: [], modes: [], passes: [], call: { on_a_call: false, since: null }, ...locks });

interface Service { send(harness: Harness, session_id: string, mode: "next_turn" | "stop_gate", message: string): () => string }
/** Runs `use` with this computer's service on. `send` leaves a message for a session, and says later what became of it. */
async function withService(use: (service: Service) => Promise<void>): Promise<void> {
  const home = path.join(fs.realpathSync(tmpDir("align-ac-", "/tmp")), "sup"); // a socket path has to be short
  t.env.ALIGN_SUPERVISION_HOME = home;
  const { ctx: { db }, close } = await startDaemon({ home, workers: false, privateSocket: true, wake: null, steering: true });
  try {
    await use({
      send(harness, session_id, mode, message) {
        const now = Date.now();
        touchSession(db, { session_id, harness, cwd: "/tmp/synthetic-repo", kind: "control", status: "ok" }, now);
        const [{ message_id }] = steer(db, { target: { session_id }, mode, message, force: true }, now).messages;
        return () => (db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(message_id) as { status: string }).status;
      },
    });
  } finally {
    await close();
  }
}

/** Asks again while the service, on a busy machine, answers too late. */
async function until(what: RegExp, ask: () => Promise<Answer>): Promise<void> {
  let said = "";
  for (let i = 0; i < 20 && !what.test(said); i++) said = (await ask()).stdout;
  assert.match(said, what);
}
const posixOnly = { skip: process.platform === "win32" };

describe("Antigravity subagents (https://antigravity.google/docs/hooks: a subagent has its own conversationId, and rootConversationId names the top-level one)", () => {
  const ROOT = "11111111-2222-4333-8444-555555555555";
  const CHILD = "99999999-2222-4333-8444-555555555555";
  const common = (conversationId: string) => ({ conversationId, rootConversationId: ROOT, workspacePaths: ["/tmp/synthetic-repo"], cwd: "/tmp/synthetic-repo", modelName: "gemini-4-neon-high", lastUserInput: "go on" });
  const call = (id: string) => ({ ...common(id), hookEventName: "PreToolUse", stepIdx: 3, toolCall: { id: "tc_1", name: "run_command", args: { CommandLine: "touch x" } } });

  for (const [what, file, value] of [["stop", "latch", STOP], ["hold", "hold", HOLD]] as const) {
    test(`a ${what} of the session blocks its subagents' tool calls too`, async () => {
      const lid = shared("antigravity", ROOT);
      assert.deepEqual((await hook("antigravity", "PreToolUse", call(CHILD))).json, {});
      writeJsonAtomic(layout[file](t.home, lid), value);
      for (const id of [ROOT, CHILD]) assert.equal((await hook("antigravity", "PreToolUse", call(id))).json.decision, "deny", id);
      // An app from before rootConversationId: nothing says whose subagent it is, so nothing changes for it.
      const { rootConversationId: _, ...older } = call(CHILD);
      assert.deepEqual((await hook("antigravity", "PreToolUse", older)).json, {});
    });
  }

  test("a subagent's own start, model calls and end share nothing and use up nothing the session has yet to hear", async () => {
    const dir = ruled();
    const at = { cwd: dir, workspacePaths: [dir] };
    const lid = shared("antigravity", ROOT);
    await hook("antigravity", "SessionStart", { ...common(ROOT), ...at });
    await hook("antigravity", "PreInvocation", { ...common(ROOT), ...at });
    launch(lid);
    const before = listSpool(t.home).length;
    for (const [event, more] of [["SessionStart", {}], ["PreInvocation", { invocationNum: 0, initialNumSteps: 1 }], ["Stop", { executionNum: 0, terminationReason: "model_stop", continuationActive: false }]] as const) {
      assert.deepEqual((await hook("antigravity", event, { ...common(CHILD), ...at, ...more })).json, {}, event);
    }
    assert.equal(spooled("command").filter((r) => r.native_id === CHILD).length, 0, "no second shared session");
    assert.equal(fs.existsSync(layout.activityStarting(t.home, localId("antigravity", CHILD))), false);
    assert.equal(listSpool(t.home).length, before, "nothing recorded for the session either");
    assert.deepEqual(applied(), []);
    const told = await hook("antigravity", "PreInvocation", { ...common(ROOT), ...at });
    assert.match(told.json.injectSteps[0].systemMessage.systemMessage, /is now v4/);
    assert.deepEqual(applied(), ["dir_v4"]);
  });

  test("a pause on this computer blocks a subagent by its own conversation or by the one it works for", async () => {
    shared("antigravity", ROOT);
    for (const paused of [ROOT, CHILD]) {
      fs.writeFileSync(pauseFile(local, paused), JSON.stringify({ session_id: paused, local_supervision: true, reason: "lunch" }), { mode: 0o600 });
      const refused = await hook("antigravity", "PreToolUse", call(CHILD));
      assert.match(refused.json.reason ?? "", /paused locally/, paused);
      assert.equal((await hook("antigravity", "PreInvocation", common(CHILD))).json.terminationBehavior, "terminate", paused);
      fs.rmSync(pauseFile(local, paused));
    }
  });

  test("while this computer's service is off, a lock and a rule for either conversation hold a subagent's calls", async () => {
    const push = (id: string) => ({ ...call(id), toolCall: { id: "tc_1", name: "run_command", args: { CommandLine: "git push" } } });
    /** What stops the main agent's call and the subagent's. */
    const stopped = () => Promise.all([ROOT, CHILD].map(async (id) => /a lock is set here|could not check it/.exec((await hook("antigravity", "PreToolUse", push(id))).json.reason)?.[0]));
    assert.deepEqual(await stopped(), [undefined, undefined]);
    for (const target of [ROOT, CHILD]) {
      const both = (reason: string) => [target === ROOT ? reason : undefined, reason];
      mirror({ modes: [{ mode_id: "mode_1", scope: "session", target_id: target, mode: "design_only", allow_docs: 0, protect_main: 1, created_at: 0, expires_at: null, session_ids: [target], places: [] }] });
      assert.deepEqual(await stopped(), both("a lock is set here"));
      fs.rmSync(path.join(local, "mission-locks.json"));
      const { db } = tmpDb();
      addGuardrail(db, { scope: "session", target_id: target, enforcement: "block", rule_type: "deny_git_push" });
      writeBlockRecord(db, local);
      assert.deepEqual(await stopped(), both("could not check it"));
      removeBlockRecord(local);
    }
  });

  test("a message for a subagent reaches it, and one for the end of a turn waits while a stop is already being continued", posixOnly, async () => {
    await withService(async ({ send }) => {
      const toChild = send("antigravity", CHILD, "next_turn", "Synthetic note for the subagent.");
      await until(/Synthetic note for the subagent/, () => hook("antigravity", "PreInvocation", common(CHILD)));
      assert.equal(toChild(), "delivered");
      const stop = (continuationActive: boolean) => ({ ...common(ROOT), executionNum: 0, terminationReason: "model_stop", continuationActive });
      for (const active of [true, false]) assert.equal(HOT_ADAPTERS.antigravity.parseHookPayload("Stop", stop(active), null)?.continuationActive, active);
      const end = (continuationActive: boolean) => hook("antigravity", "Stop", stop(continuationActive));
      const atEnd = send("antigravity", ROOT, "stop_gate", "Synthetic: say what you tested.");
      for (let i = 0; i < 3; i++) assert.deepEqual((await end(true)).json, {});
      assert.equal(atEnd(), "pending");
      await until(/"decision":"continue".*say what you tested/, () => end(false));
    });
  });
});

test("Claude Code: a subagent's turn that failed leaves its session's unfinished edits undecided", async () => {
  const dir = ruled();
  const lid = shared("claude-code", SID);
  const common = { session_id: SID, cwd: dir };
  await hook("claude", "PreToolUse", { ...common, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: path.join(dir, "a.txt"), content: "x" }, tool_use_id: "toolu_1" });
  const failed = { ...common, hook_event_name: "StopFailure", error: "rate_limit" };
  const kinds = () => rawActs(t.home, lid).map((act) => act.t);
  assert.deepEqual(kinds(), ["edit"]);
  assert.equal((await hook("claude", "StopFailure", { ...failed, agent_id: "agent_1", agent_type: "Explore" })).stdout, "");
  assert.deepEqual(kinds(), ["edit"]);
  await hook("claude", "StopFailure", failed);
  assert.deepEqual(kinds(), ["edit", "failed"], "its own failed turn is over");
});

const SID = "33333333-2222-4333-8444-555555555555";
/** What Cursor's desktop app sends (https://docs.grok.com/build/agents-window/hooks). */
const desktop = (cwd: string, more: object = {}) => ({ conversation_id: SID, generation_id: "gen_1", model: "grok-4.7", cursor_version: "3.9.0", workspace_roots: [cwd], transcript_path: null, ...more });
const shellCall = { tool_name: "Shell", tool_input: { command: "npm test" }, tool_use_id: "tool_1" };

describe("Grok Build's terminal app (https://docs.grok.com/build/features/hooks) runs the hooks Align gives Cursor", () => {
  const sent = (cwd: string, more: object = {}) => ({ sessionId: SID, cwd, workspaceRoot: cwd, ...more });
  const call = sent("/tmp/synthetic-repo", { hookEventName: "PreToolUse", toolName: "Bash", toolInput: { command: "npm test" } });

  test("a stop and a hold are refused in its own words and with exit code 2", async () => {
    const lid = shared("cursor", SID);
    const go = await hook("cursor", "preToolUse", call);
    assert.deepEqual([go.code, go.json], [0, { permission: "allow", decision: "allow" }]);
    for (const [file, value] of [["latch", STOP], ["hold", HOLD]] as const) {
      writeJsonAtomic(layout[file](t.home, lid), value);
      for (const event of ["preToolUse", "beforeShellExecution"]) {
        const no = await hook("cursor", event, call);
        assert.deepEqual([no.code, no.json.decision, no.json.permission], [2, "deny", "deny"], `${file} ${event}`);
        assert.match(no.json.reason, /Tell the user and wait for instructions/);
        assert.equal(no.stderr.trim(), no.json.reason);
      }
      fs.rmSync(layout[file](t.home, lid));
    }
    // The answer to a command typed in a prompt: the prompt goes no further, and its person reads the reason.
    const status = await hook("cursor", "beforeSubmitPrompt", sent("/tmp/synthetic-repo", { hookEventName: "UserPromptSubmit", prompt: "::align status" }));
    assert.deepEqual([status.code, status.json.decision, status.json.continue], [2, "block", false]);
    assert.match(status.json.reason, /Align status/);
  });

  test("its agent is given no text, so a version stays on the computer and is never recorded as told", async () => {
    const dir = ruled();
    const start = await hook("cursor", "sessionStart", sent(dir, { hookEventName: "SessionStart" }));
    assert.deepEqual([start.code, start.json], [0, {}]);
    assert.equal(spooled("command").filter((r) => r.native_id === SID).length, 1, "the folder's rule still shares the session");
    const lid = shared("cursor", SID);
    launch(lid);
    for (const [event, more] of [
      ["beforeSubmitPrompt", { hookEventName: "UserPromptSubmit", prompt: "go on" }],
      ["preToolUse", { hookEventName: "PreToolUse", toolName: "Bash", toolInput: { command: "npm test" } }],
      ["postToolUse", { hookEventName: "PostToolUse", toolName: "Bash", toolInput: { command: "npm test" }, toolResponse: "ok" }],
      ["stop", { hookEventName: "Stop" }],
    ] as const) {
      assert.doesNotMatch((await hook("cursor", event, sent(dir, more))).stdout, /v4|goal/i, event);
    }
    assert.deepEqual(applied(), []);
    const told = await hook("cursor", "postToolUse", desktop(dir, { ...shellCall, tool_output: "ok" }));
    assert.match(told.json.additional_context, /v4/);
    assert.deepEqual(applied(), ["dir_v4"], "the desktop app's agent does get it");
  });

  test("a notice for its person is not counted as shown there", async () => {
    const lid = shared("cursor", SID);
    const hot = readJson<HotState>(layout.hot(t.home, lid))!;
    writeJsonAtomic(layout.hot(t.home, lid), { ...hot, share: null, goal: null, notices: [{ id: `${lid}/note_1`, text: "Synthetic notice." }] });
    const shown = () => readContextCost(t.home, lid).notices_added.characters;
    assert.deepEqual((await hook("cursor", "sessionStart", sent("/tmp/synthetic-repo", { hookEventName: "SessionStart" }))).json, {});
    assert.equal(shown(), 0);
    await hook("cursor", "sessionStart", desktop("/tmp/synthetic-repo"));
    assert.equal(shown(), "Synthetic notice.".length, "the desktop app shows it");
  });

  test("a command in its shell event is read from `toolInput`, for a lock that holds while this computer's service is off", async () => {
    mirror({ boundaries: [{ kind: "deny_destructive_shell", enforcement: "block", expires_at: null }] });
    for (const event of ["preToolUse", "beforeShellExecution"]) {
      assert.equal((await hook("cursor", event, call)).code, 0, event);
      const no = await hook("cursor", event, { ...call, toolInput: { command: "sqlite3 app.db 'DROP TABLE users'" } });
      assert.deepEqual([no.code, no.json.decision], [2, "deny"], event);
    }
  });

  test("a message that waits for the end of a turn is kept for an app that can be told", posixOnly, async () => {
    await withService(async ({ send }) => {
      const message = send("cursor", SID, "stop_gate", "Synthetic: say what you tested.");
      for (let i = 0; i < 3; i++) assert.deepEqual((await hook("cursor", "stop", sent("/tmp/synthetic-repo", { hookEventName: "Stop" }))).json, {});
      assert.equal(message(), "pending");
      await until(/"followup_message":".*say what you tested/, () => hook("cursor", "stop", desktop("/tmp/synthetic-repo", { status: "completed", loop_count: 0 })));
    });
  });
});

describe("Cursor", () => {
  test("input that starts with a byte order mark is read like any other (https://forum.cursor.com/t/168407)", async () => {
    const dir = ruled();
    const marked = (more: object) => `\uFEFF${JSON.stringify(desktop(dir, more))}`;
    assert.match((await hook("cursor", "sessionStart", marked({}))).json?.additional_context ?? "", /Ship the v2 onboarding flow/);
    writeJsonAtomic(layout.latch(t.home, localId("cursor", "another-session")), STOP);
    assert.deepEqual((await hook("cursor", "preToolUse", marked(shellCall))).json, { permission: "allow" }, "another session's stop is not this one's");
    writeJsonAtomic(layout.hold(t.home, shared("cursor", SID)), HOLD);
    assert.equal((await hook("cursor", "preToolUse", marked(shellCall))).json.permission, "deny");
  });

  test("Claude Code's hooks leave a conversation of Cursor's alone when Cursor runs them too", async () => {
    const dir = ruled();
    const terminal = { sessionId: SID, cwd: dir, workspaceRoot: dir };
    for (const payload of [desktop(dir, { hook_event_name: "SessionStart", session_id: SID }), { ...terminal, hookEventName: "SessionStart" }]) {
      const r = await hook("claude", "SessionStart", payload);
      assert.deepEqual([r.code, r.stdout], [0, ""]);
    }
    assert.equal(listSpool(t.home).length, 0, "nothing recorded as a Claude Code session");
    writeJsonAtomic(layout.latch(t.home, localId("claude-code", "another-session")), STOP);
    for (const payload of [desktop(dir, shellCall), { ...terminal, hookEventName: "PreToolUse", toolName: "Bash", toolInput: { command: "ls" } }]) {
      assert.equal((await hook("claude", "PreToolUse", payload)).stdout, "", "another session's stop is not this one's");
    }
    await hook("claude", "SessionStart", { session_id: SID, cwd: dir, hook_event_name: "SessionStart", source: "startup" });
    assert.deepEqual(spooled("command").map((r) => r.harness), ["claude-code"], "Claude Code's own session is shared");
  });
});

test("Codex: a goal held before the session's first sync blocks a command that runs in another folder too (0.166.0 sends that folder)", async () => {
  const dir = ruled();
  const feed = readJson<any>(layout.feed(t.home, "ws_1"));
  feed.goals[0].allocation = { held: true };
  writeJsonAtomic(layout.feed(t.home, "ws_1"), feed);
  const common = { session_id: SID, model: "gpt-6.1-sol", permission_mode: "default" };
  await hook("codex", "SessionStart", { ...common, cwd: dir, hook_event_name: "SessionStart", source: "startup" });
  for (const cwd of [dir, t.root]) {
    const r = await hook("codex", "PreToolUse", { ...common, turn_id: "turn_1", cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "call_1" });
    assert.match(r.json?.hookSpecificOutput?.permissionDecisionReason ?? "", /all agents on goal "Ship the v2 onboarding flow" were paused/, cwd);
  }
});

test("an app gets its own answer for \"go on\" when its input could not be read (an empty one can count as a failed hook)", async () => {
  for (const [cli, event, answer] of [
    ["cursor", "preToolUse", { permission: "allow" }],
    ["cursor", "beforeShellExecution", { permission: "allow" }],
    ["cursor", "postToolUse", {}],
    ["antigravity", "PreToolUse", {}],
    ["gemini", "BeforeTool", {}],
    ["claude", "PreToolUse", null],
    ["codex", "PreToolUse", null],
  ] as const) {
    const r = await hook(cli, event, '{"conversation_id":"cut off');
    assert.deepEqual([r.code, r.json], [0, answer], `${cli} ${event}`);
  }
});

test("PowerShell and Monitor commands are read as shell commands, and a file Cursor deletes as changed", () => {
  for (const command of ["Get-ChildItem -Recurse src", "npm test", "tail -f server.log"]) {
    const bash = normalizeTool("Bash", { command }, "/repo");
    assert.equal(bash.items[0].kind, "shell");
    for (const tool of ["PowerShell", "Monitor"]) assert.deepEqual(normalizeTool(tool, { command, description: "x" }, "/repo"), bash, tool);
  }
  assert.deepEqual([...HOT_ADAPTERS["claude-code"].shellTools], ["Bash", "PowerShell", "Monitor"]);
  assert.equal(normalizeTool("Monitor", { ws: { url: "wss://example.test" }, description: "x" }, "/repo").items[0].kind, "control");
  assert.equal(commitSubject("PowerShell", { command: 'git commit -m "Ship the banner"' }), "Ship the banner");
  assert.deepEqual(shellWrites("PowerShell", { command: "npm test > logs\\unit.txt" }, "/repo"), ["/repo/logs/unit.txt"]);
  assert.deepEqual(readPaths("claude-code", "PowerShell", { command: "cat src\\a.ts" }, "/repo"), ["/repo/src/a.ts"]);
  assert.deepEqual(editedPaths("cursor", "Delete", { path: "src/old.ts" }, "/repo"), ["/repo/src/old.ts"]);
});

describe("a rule on this computer", () => {
  /** Whether a rule for the repository refuses one tool call. */
  const refuses = (rule_type: RuleType, rule_spec: object) => {
    const { db } = tmpDb();
    addGuardrail(db, { scope: "repo", target_id: "/repo", enforcement: "block", rule_type, rule_spec: rule_spec as Record<string, unknown> });
    return (tool: string, input: object) => normalizeTool(tool, input, "/repo").items.some((it) =>
      checkGuardrails(db, { session_id: "s1", workstream_id: "w1", repo_root: "/repo", cwd: "/repo", harness: "synthetic", tool_name: tool, kind: it.kind, target: it.target }).decision === "deny");
  };

  test("about changing files holds for Cursor's Delete, and for PowerShell's paths and its own file commands", () => {
    const edits = refuses("deny_path_glob", { globs: ["secrets/**"], ops: ["edit"] });
    for (const input of [{ path: "secrets/a.txt" }, { file_path: "/repo/secrets/a.txt" }]) assert.ok(edits("Delete", input), JSON.stringify(input));
    assert.ok(!edits("Delete", { path: "src/a.txt" }));
    const shell = (rule: typeof edits) => (command: string) => rule("PowerShell", { command });
    for (const command of [
      "echo x > secrets\\a.txt", "rm secrets\\a.txt", "Remove-Item secrets\\a.txt", "remove-item -Recurse -Force .\\secrets", "Set-Content -Path secrets\\a.txt -Value x",
      "'x' | Out-File secrets\\a.txt", "Copy-Item a.txt secrets\\a.txt", "Move-Item secrets\\a.txt b.txt", "if (Test-Path secrets) { Remove-Item secrets\\* }",
    ]) assert.ok(shell(edits)(command), command);
    for (const command of ["Get-Content secrets\\a.txt", "Set-Content logs\\a.txt 'about secrets'", "Copy-Item secrets\\a.txt b.txt", "npm test > logs\\unit.txt"]) assert.ok(!shell(edits)(command), command);
    const reads = shell(refuses("deny_path_glob", { globs: ["secrets/**"], ops: ["read"] }));
    for (const command of ["Get-Content secrets\\a.txt", "Copy-Item secrets\\a.txt b.txt"]) assert.ok(reads(command), command);
    assert.ok(!reads("Set-Content secrets\\a.txt x"));
    // The record keeps the command as the model wrote it.
    assert.deepEqual(normalizeTool("PowerShell", { command: "echo x > logs\\unit.txt" }, "/repo").items, [
      { kind: "shell", target: "echo x > logs\\unit.txt" }, { kind: "file_edit", target: "/repo/logs/unit.txt", via: "shell" },
    ]);
    // What a hook looks at when the service does not answer.
    assert.ok(inputFolders({ cwd: "/repo", tool_name: "PowerShell", tool_input: { command: "Remove-Item ..\\other\\a.txt" } }).some((place) => place.endsWith("/other/a.txt")));
  });

  test("about pushing holds after a PowerShell folder that ends in a backslash", () => {
    const pushes = refuses("deny_git_push", {});
    assert.ok(pushes("PowerShell", { command: "cd C:\\work\\; git push origin main" }));
    assert.ok(pushes("PowerShell", { command: 'powershell -Command "cd sub\\; git push origin main"' }));
    assert.ok(!pushes("PowerShell", { command: "cd C:\\work\\; git status" }));
  });

  test("for another repository holds for what a PowerShell command does there", () => {
    const base = fs.realpathSync(tmpDir());
    const [mine, other] = ["mine", "other"].map((name) => path.join(base, name));
    for (const repo of [mine, other]) fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const { db } = tmpDb();
    addGuardrail(db, { scope: "repo", target_id: other, enforcement: "block", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "Remove-Item" } });
    const decision = (target: string) =>
      checkGuardrails(db, { session_id: "s1", workstream_id: "w1", repo_root: mine, cwd: mine, harness: "synthetic", tool_name: "PowerShell", kind: "shell", target }).decision;
    assert.equal(decision("Remove-Item ..\\other\\a.txt"), "deny");
    assert.equal(decision("Remove-Item a.txt"), "allow");
  });
});
