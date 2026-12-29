// The OpenCode plugin in both major versions: the default export as each one's loader reads it, and version 2's hooks,
// called with events shaped as its pages (https://opencode.ai/docs/build/plugins/server/) and published types say.
// OpenCode itself did not run. Sessions, files and commands are SYNTHETIC.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startDaemon, type Daemon } from "../../src/supervision/daemon.ts";
import { writeBlockRecord } from "../../src/supervision/engine/block-record.ts";
import { addGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import * as plugin from "../../src/supervision/opencode-plugin.ts";
import { pauseFile } from "../../src/supervision/pause.ts";
import { tmpDir } from "./helpers.ts";

const SID = "ses_synthetic_opencode";
const posixOnly = { skip: process.platform === "win32" };

/** Runs `use` with an align-d in a new home, which the plugin finds as it does in OpenCode: through the environment. */
async function withService(use: (d: Daemon, repo: string) => Promise<void>): Promise<void> {
  const root = fs.realpathSync(tmpDir("align-oc-", "/tmp")); // a socket path has to be short
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const before = process.env.ALIGN_SUPERVISION_HOME;
  process.env.ALIGN_SUPERVISION_HOME = path.join(root, "sup");
  const d = await startDaemon({ home: path.join(root, "sup"), workers: false, privateSocket: true, wake: null, guardrails: true, steering: true });
  try {
    await use(d, repo);
  } finally {
    await d.close();
    if (before === undefined) delete process.env.ALIGN_SUPERVISION_HOME;
    else process.env.ALIGN_SUPERVISION_HOME = before;
  }
}

/** Asks again while the service, on a busy machine, answers too late. */
async function until<T>(what: string, ask: () => Promise<T | null | undefined | false>): Promise<T> {
  for (let i = 0; i < 40; i++) {
    const got = await ask();
    if (got) return got;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`never happened: ${what}`);
}

/** Version 2's side of its plugin interface: one project of a server, whose other projects hear the same events. */
async function openCode2(directory: string, server: { hears: ((event: any) => void)[]; history: any[] } = { hears: [], history: [] }) {
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const prompts: { sessionID: string; text: string }[] = [];
  const { history } = server;
  const queue: any[] = [];
  let wake = () => {};
  let subscribed: string[] = [];
  const hook = (domain: string) => async (name: string, run: (event: any) => Promise<void>) => {
    hooks.set(`${domain}.${name}`, run);
    return { dispose: async () => {} };
  };
  const unload = await plugin.default.setup({
    location: { directory },
    tool: { hook: hook("tool") },
    session: {
      hook: hook("session"),
      context: async ({ sessionID }) => (sessionID === SID ? history : []),
      prompt: async (input) => { prompts.push(input); },
    },
    event: {
      subscribe: ({ types, signal }) => (async function* () {
        subscribed = types;
        server.hears.push((event) => { queue.push(event); wake(); });
        signal.addEventListener("abort", () => wake());
        while (!signal.aborted) {
          if (queue.length) yield queue.shift();
          else await new Promise<void>((resolve) => { wake = resolve; });
        }
        subscribed = [];
      })(),
    },
  });
  const base = (tool: string, id: string, input: unknown) => ({ tool, id, input, codemode: false, sessionID: SID, agent: "build", messageID: "msg_synthetic" });
  return {
    prompts, history, unload,
    subscribed: () => subscribed,
    before: (tool: string, id: string, input: unknown) => hooks.get("tool.execute.before")!(base(tool, id, input)),
    after: (tool: string, id: string, input: unknown, end: object) => hooks.get("tool.execute.after")!({ ...base(tool, id, input), ...end }),
    /** The system text of the next model call. */
    async context(): Promise<string[]> {
      const event = { sessionID: SID, agent: "build", model: { id: "gpt-6.2", providerID: "openai" }, system: [{ type: "text", text: "OpenCode's own" }], messages: [], options: {}, tools: {} };
      await hooks.get("session.context")!(event);
      assert.ok(event.system.every((part) => part.type === "text" && typeof part.text === "string"));
      return event.system.map((part) => part.text);
    },
    end(type: string) {
      for (const hear of server.hears) hear({ id: "evt_synthetic", created: Date.now(), type, location: { directory }, data: { sessionID: SID } });
    },
  };
}

test("one default export loads in OpenCode 1.18.29 and later, and in OpenCode 2", async () => {
  const exported = plugin.default as Record<string, unknown>;
  // Version 2 takes a default export with a string `id` and a function `setup`; a version 1 function is refused.
  assert.equal(typeof exported, "object");
  assert.equal(typeof exported.id, "string");
  assert.equal(typeof exported.setup, "function");
  // Version 1 takes an object with an `id` and a function `server`, and nothing named `tui`.
  assert.equal(typeof exported.server, "function");
  assert.ok(!("tui" in exported));
  const hooks = await plugin.default.server({ client: {}, directory: "/synthetic" });
  assert.deepEqual(Object.keys(hooks).sort(), ["chat.message", "event", "experimental.chat.system.transform", "tool.execute.after", "tool.execute.before"]);
});

test("OpenCode 2: rules, a pause, steering, tokens and what a command came to", posixOnly, async () => {
  await withService(async (d, repo) => {
    const { db, layout } = d.ctx;
    const oc = await openCode2(repo);
    const row = (call: string) => db.prepare("SELECT kind, target, status, exit_code, error_summary AS error FROM exec_events WHERE call_id = ? AND status <> 'started' ORDER BY event_id DESC").get(call) as any;
    const recorded = (call: string) => until(`${call} on record`, async () => row(call));

    // A command that ran, one that failed, one still running, and one OpenCode itself could not run.
    const shell = (exit: number | undefined, status = "completed") => ({
      status: "completed",
      result: { output: { exitCode: exit ?? null }, content: [{ type: "text", text: `synthetic output ${exit}` }], metadata: { status, truncated: false, exit, ...(status === "running" ? { shellID: "sh_synthetic" } : {}) } },
    });
    for (const [id, end] of [["call_ok", shell(0)], ["call_failed", shell(1)], ["call_running", shell(undefined, "running")], ["call_broken", { status: "error", error: { message: "synthetic: no such folder" } }]] as const) {
      await oc.before("shell", id, { command: "npm test" });
      await oc.after("shell", id, { command: "npm test" }, end);
    }
    assert.deepEqual({ ...(await recorded("call_ok")) }, { kind: "shell", target: "npm test", status: "ok", exit_code: 0, error: null });
    assert.deepEqual({ ...(await recorded("call_failed")) }, { kind: "shell", target: "npm test", status: "error", exit_code: 1, error: "exit 1" });
    assert.equal((await recorded("call_running")).status, "unconfirmed");
    assert.deepEqual([(await recorded("call_broken")).status, row("call_broken").error], ["error", "synthetic: no such folder"]);

    // A rule about a file holds for a patch, whose files are only in its text.
    addGuardrail(db, { scope: "session", target_id: SID, enforcement: "block", rule_type: "deny_path_glob", rule_spec: { globs: [path.join(repo, "secret.txt")], ops: ["edit"] } });
    writeBlockRecord(db, layout.home);
    const patch = (file: string) => ({ patchText: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch` });
    await assert.rejects(oc.before("patch", "call_patch", patch("secret.txt")), /Align/);
    await assert.rejects(oc.before("edit", "call_edit", { path: "secret.txt", oldString: "a", newString: "b" }), /Align/);
    await oc.before("patch", "call_other", patch("other.txt"));
    assert.equal((await until("the refused patch on record", async () => row("call_patch"))).target, path.join(repo, "secret.txt"));

    // What a person sends reaches the next model call, and is counted as delivered.
    const send = (mode: "next_turn" | "stop_gate", message: string) => steer(db, { target: { session_id: SID }, mode, message, force: true }, Date.now()).messages[0].message_id;
    const state = (id: string) => (db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(id) as any).status;
    const note = send("next_turn", "Synthetic note for the next step.");
    await until("the note in the system text", async () => (await oc.context()).some((text) => /Synthetic note/.test(text)));
    await until("the note counted as delivered", async () => state(note) === "delivered");
    assert.deepEqual(await oc.context(), ["OpenCode's own"]);

    // The end of a turn: its tokens, and a message that waits for it goes back in as a prompt.
    await until("the event stream", async () => oc.subscribed().length > 0);
    oc.history.push(
      { type: "user", id: "msg_1", text: "go", time: { created: 1 } },
      { type: "assistant", id: "msg_2", model: { id: "gpt-6.2", providerID: "openai" }, content: [], time: { created: 2, completed: 3 }, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 3 } } },
    );
    const spent = () => db.prepare("SELECT request_key, model, input_tokens, output_tokens, cache_read_tokens FROM spend_events ORDER BY request_key").all().map((r) => ({ ...r }));
    const gate = send("stop_gate", "Synthetic: say what you tested.");
    oc.end("session.execution.interrupted");
    await until("the tokens of an interrupted turn", async () => spent().length);
    assert.deepEqual(spent(), [{ request_key: `opencode:${SID}:msg_2`, model: "gpt-6.2", input_tokens: 100, output_tokens: 25, cache_read_tokens: 10 }]);
    assert.deepEqual([oc.prompts, state(gate)], [[], "pending"], "a turn the person stopped is not started again");
    await until("the message at the end of the turn", async () => {
      oc.end("session.execution.succeeded");
      await new Promise((resolve) => setTimeout(resolve, 100));
      return oc.prompts.length > 0;
    });
    assert.equal(oc.prompts[0].sessionID, SID);
    assert.match(oc.prompts[0].text, /say what you tested/);

    // A local pause blocks the next call and tells the model why.
    fs.mkdirSync(path.dirname(pauseFile(layout.home, SID)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pauseFile(layout.home, SID), JSON.stringify({ session_id: SID, local_supervision: true, reason: "lunch" }), { mode: 0o600 });
    await assert.rejects(oc.before("read", "call_paused", { path: "other.txt" }), /paused/);
    assert.ok((await oc.context()).some((text) => /paused/.test(text)));

    await oc.unload();
    await until("the stream closed", async () => oc.subscribed().length === 0);
  });
});

test("OpenCode 2 with two projects open: a turn's end is recorded for its own project", posixOnly, async () => {
  await withService(async (d, repo) => {
    const other = path.join(path.dirname(repo), "other");
    fs.mkdirSync(other);
    // One server loads the plugin once for each project, and gives every copy the events of both.
    const server = { hears: [], history: [{ type: "assistant", id: "msg_1", model: { id: "gpt-6.2", providerID: "openai" }, time: { created: 2, completed: 3 }, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 3 } } }] };
    const elsewhere = await openCode2(other, server);
    const oc = await openCode2(repo, server);
    await until("both event streams", async () => elsewhere.subscribed().length && oc.subscribed().length);
    await oc.before("read", "call_read", { path: "a.txt" });
    const one = (sql: string) => d.ctx.db.prepare(sql).get(SID) as any;
    const folder = () => one("SELECT cwd FROM sessions WHERE session_id = ?")?.cwd;
    await until("the session on record", async () => folder());
    steer(d.ctx.db, { target: { session_id: SID }, mode: "stop_gate", message: "Synthetic: say what you tested.", force: true }, Date.now());
    await until("the message at the end of the turn", async () => {
      oc.end("session.execution.succeeded");
      await new Promise((resolve) => setTimeout(resolve, 100));
      return oc.prompts.length + elsewhere.prompts.length > 0;
    });
    await until("the turn's tokens", async () => one("SELECT 1 FROM spend_events WHERE session_id = ?"));
    assert.deepEqual([one("SELECT workstream_id AS w FROM spend_events WHERE session_id = ?").w, folder(), oc.prompts.length, elsewhere.prompts.length], ["repo@nogit", repo, 1, 0]);
    await Promise.all([elsewhere.unload(), oc.unload()]);
  });
});

test("OpenCode 2: an error while a finished call is recorded does not end the person's turn", async () => {
  const oc = await openCode2("/synthetic");
  const metadata = { get exit() { throw new Error("synthetic"); } };
  await oc.after("shell", "call_odd", { command: "npm test" }, { status: "completed", result: { content: [], metadata } });
  await oc.unload();
});

test("OpenCode 1: a command that failed is on record as failed", posixOnly, async () => {
  await withService(async (d, repo) => {
    const hooks = await plugin.AlignPlugin({ client: {}, directory: repo });
    const call = { tool: "bash", sessionID: SID, callID: "call_v1" };
    await hooks["tool.execute.before"](call, { args: { command: "npm test" } });
    await hooks["tool.execute.after"](call, { title: "npm test", output: "1 failing", metadata: { output: "1 failing", exit: 1 } });
    const row = await until("the call on record", async () => d.ctx.db.prepare("SELECT status, exit_code FROM exec_events WHERE call_id = 'call_v1' AND status <> 'started'").get());
    assert.deepEqual({ ...row }, { status: "error", exit_code: 1 });
  });
});
