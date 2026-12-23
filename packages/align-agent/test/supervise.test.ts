import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { openDb } from "../src/supervision/db/open.ts";
import { startDaemon } from "../src/supervision/daemon.ts";
import { ingestEvent } from "../src/supervision/engine/ingest.ts";
import { steer, type Mode } from "../src/supervision/engine/mailbox.ts";
import { pauseFile } from "../src/supervision/pause.ts";
import type { RunResult, WakeDeps } from "../src/supervision/engine/wake.ts";
import { layout, localId } from "../src/shared/layout.ts";

const exec = promisify(execFile);

test("a packaged command fails when the supervisor rejects a request", async (t) => {
  const fixtures = [
    { phase: "initialize", status: 403, reply: "", message: /HTTP 403/ },
    { phase: "initialize", status: 200, reply: '{"jsonrpc":"2.0","id":1,"result":{}}', message: /did not open an MCP session/ },
    { phase: "tools/call", status: 404, reply: "", message: /HTTP 404/ },
    { phase: "tools/call", status: 500, reply: '{"error":"Align cannot save to its ledger."}', message: /^align: Align cannot save to its ledger\.\n$/ },
    { phase: "tools/call", status: 200, reply: '{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"invalid arguments"}}', message: /invalid arguments/ },
    { phase: "tools/call", status: 200, reply: "invalid JSON", message: /invalid JSON response/ },
    { phase: "tools/call", status: 200, reply: '{"jsonrpc":"2.0","id":2,"result":{}}', message: /no tool output/ },
  ];
  for (const fixture of fixtures) {
    await t.test(fixture.phase + " rejects " + fixture.message.source, async (t) => {
      const home = fs.mkdtempSync("/tmp/align-rpc-");
      const supervision = path.join(home, ".align-local");
      fs.mkdirSync(supervision, { mode: 0o700 });
      const socket = path.join(supervision, "supervise.sock");
      const methods: string[] = [];
      const server = http.createServer(async (req, res) => {
        if (req.method === "DELETE") {
          methods.push(req.method);
          return res.writeHead(200).end();
        }
        if (req.url === "/health") return res.writeHead(200).end("{}"); // a brief that failed asks whether the ledger is the cause
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) body += chunk;
        const { method, id } = JSON.parse(body);
        methods.push(method);
        if (method === fixture.phase) return res.writeHead(fixture.status).end(fixture.reply);
        res.writeHead(200, { "mcp-session-id": "test-session" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
      });
      server.listen(socket);
      await once(server, "listening");
      fs.chmodSync(socket, 0o600);
      t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(home, { recursive: true, force: true });
      });
      const env = { ...process.env, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: supervision };
      await assert.rejects(
        exec(process.execPath, ["dist/cli.js", "supervise", "brief"], { env, timeout: 5000 }),
        (error: unknown) => {
          const failure = error as { code: number; stderr: string; stdout: string };
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, fixture.message);
          assert.equal(failure.stdout, "");
          return true;
        },
      );
      assert.deepEqual(methods, fixture.phase === "initialize" ? ["initialize"] : ["initialize", "tools/call", "DELETE"]);
    });
  }
});

/**
 * Node arguments that load test/fixtures/hook-observe-window.mjs into a built hook client, for a test that checks what
 * align-d delivered through it rather than how fast. The client's 75 ms window for align-d becomes 2 s, so a loaded
 * machine cannot make the hook carry on without align-d's reply or its acknowledgement.
 */
const WIDE_WINDOW = ["--import", fileURLToPath(new URL("./fixtures/hook-observe-window.mjs", import.meta.url))];
/** The hook's own deadline for those tests: above the two 2 s requests (observation, then acknowledgement). */
const WIDE_DEADLINE_MS = "6000";

function runWithInput(args: string[], input: unknown, env: NodeJS.ProcessEnv, timeout = 4000) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, args, { env, timeout }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin!.end(JSON.stringify(input) + "\n");
  });
}

function request(socketPath: string, route: string, body: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      socketPath,
      path: route,
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers },
      timeout: 2000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("test request timed out")));
    req.end(data);
  });
}

test("the built Align CLI reads a preserved ledger and the workspace hook still owns denial", async (t) => {
  // Keep paths short enough for macOS Unix sockets and keep both SQLite stores in scratch.
  const home = fs.mkdtempSync("/tmp/align-supervise-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const local = path.join(home, ".align-local");
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local,
    ALIGN_NO_AUTOSTART: "1", CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"),
  };
  fs.mkdirSync(layout.latchDir(workspace), { recursive: true });
  fs.writeFileSync(layout.deviceKey(workspace), "synthetic workspace pairing", { mode: 0o600 });
  const dbPath = path.join(local, "align.db");
  const ledger = openDb(dbPath);
  const now = Date.now();
  ingestEvent(ledger, { ts: now, session_id: "existing-local-session", harness: "codex", kind: "file_read", target: "/synthetic/old.ts", status: "ok" }, now);
  ledger.close();

  const daemon = await startDaemon({ home: local, env, workers: false, privateSocket: true, wake: null });
  try {
    const socket = daemon.socketPath!;
    assert.equal(typeof daemon.server.address(), "string");
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    assert.equal(fs.statSync(local).mode & 0o777, 0o700);
    await assert.rejects(startDaemon({ home: local, env, workers: false, privateSocket: true }), /already running/);

    const brief = await exec(process.execPath, ["dist/cli.js", "supervise", "brief", "--json"], { env });
    assert.equal(JSON.parse(brief.stdout).summary.sessions.total, 1);
    const doctor = await exec(process.execPath, ["dist/cli.js", "supervise", "doctor"], { env });
    assert.match(doctor.stdout, /lists 6 supervisor tools/);
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const stdio = await runWithInput(["dist/cli.js", "supervise", "mcp-stdio"], list, env);
    const names = JSON.parse(stdio).result.tools.map((entry: { name: string }) => entry.name);
    assert.deepEqual(names, ["align_brief", "align_exec_log", "align_steering", "align_spend", "align_collisions", "align_project"]);
    const refused = await request(socket, "/mcp", { ...list, method: "tools/call", params: { name: "align_control", arguments: {} } });
    assert.equal(refused.body.result.isError, true);
    assert.equal((await request(socket, "/mcp", list, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await request(socket, "/proxy/openai/v1", {})).status, 404);
    assert.equal((await request(socket, "/v1/traces", {})).status, 404);
    await assert.rejects(
      exec(process.execPath, ["dist/cli.js", "supervise", "up"], { env: { ...env, ALIGN_SUPERVISION_HOME: workspace } }),
      /outside the workspace agent's directory/,
    );

    const session = "workspace-stop-test";
    const id = localId("claude-code", session);
    fs.writeFileSync(layout.latch(workspace, id), JSON.stringify({ stopped: true, seq: 1, directive_id: "synthetic" }));
    const tool = { session_id: session, tool_use_id: "test-call", tool_name: "Bash", tool_input: { command: "echo synthetic" }, cwd: home };
    const output = await runWithInput(["dist/hook.js", "claude", "PreToolUse", "--post-tool-use"], tool, env);
    assert.equal(JSON.parse(output).hookSpecificOutput.permissionDecision, "deny");
    assert.deepEqual(daemon.ctx.db.prepare("SELECT status FROM exec_events WHERE session_id = ? AND kind = 'shell'").all(session).map((row) => row.status), ["denied"]);
    assert.equal(fs.readFileSync(layout.deviceKey(workspace), "utf8"), "synthetic workspace pairing");

    const allowedTool = { ...tool, session_id: "allowed-claude-tool", tool_use_id: "one-call" };
    assert.equal(await runWithInput(["dist/hook.js", "claude", "PreToolUse", "--post-tool-use"], allowedTool, env), "");
    assert.equal(await runWithInput(["dist/hook.js", "claude", "PostToolUse"], { ...allowedTool, tool_response: { stdout: "synthetic", exit_code: 0 } }, env), "");
    assert.deepEqual(daemon.ctx.db.prepare("SELECT status FROM exec_events WHERE session_id = ? AND kind = 'shell'").all(allowedTool.session_id).map((row) => row.status), ["ok"]);

    const hooks = path.join(env.CODEX_HOME!, "hooks.json");
    fs.mkdirSync(path.dirname(hooks), { recursive: true });
    const ownConfig = JSON.stringify({ hooks: {} });
    const editedConfig = JSON.stringify({ hooks: {}, synthetic_user_setting: true });
    fs.writeFileSync(hooks, editedConfig);
    fs.writeFileSync(path.join(local, "install.json"), JSON.stringify({
      version: "0.3.2",
      align_home: local,
      files: [{ path: hooks, written_sha256: createHash("sha256").update(ownConfig).digest("hex") }],
    }));
    const preview = await exec(process.execPath, ["dist/cli.js", "supervise", "install", "--dry-run"], { env });
    assert.deepEqual(JSON.parse(preview.stdout).registrations, [{ path: hooks, state: "changed" }]);
    assert.equal(fs.readFileSync(hooks, "utf8"), editedConfig);
  } finally {
    await daemon.close();
  }
  assert.equal(fs.existsSync(path.join(local, "supervise.sock")), false);
});

test("opt-in local guardrails deny matching tools and preserve workspace stop precedence", async (t) => {
  const home = fs.mkdtempSync("/tmp/align-guardrail-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const local = path.join(home, ".align-local");
  const env = { ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1" };
  const cli = (...args: string[]) => exec(process.execPath, ["dist/cli.js", "supervise", ...args], { env });
  const session = "test-local-rule";
  const rule = { scope: "session", target_id: session, enforcement: "block", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "synthetic-guardrail" } };
  const added = JSON.parse((await cli("guardrail", "add", JSON.stringify(rule))).stdout).added;
  assert.equal(JSON.parse((await cli("guardrail", "list")).stdout).guardrails[0].guardrail_id, added.guardrail_id);
  const tool = { session_id: session, tool_use_id: "matching-call", tool_name: "Bash", tool_input: { command: "echo synthetic-guardrail" }, cwd: home };
  const hook = (harness: "claude" | "codex", value = tool) =>
    runWithInput(["dist/hook.js", harness, "PreToolUse", ...(harness === "claude" ? ["--post-tool-use"] : [])], value, env);

  const options = { home: local, env, workers: false, privateSocket: true };
  const passive = await startDaemon(options);
  try {
    assert.equal(await hook("claude", { ...tool, tool_use_id: "passive-call" }), "");
  } finally {
    await passive.close();
  }

  const active = await startDaemon({ ...options, guardrails: true });
  try {
    for (const harness of ["claude", "codex"] as const) {
      const input = { ...tool, tool_name: harness === "claude" ? "Bash" : "exec_command", tool_use_id: harness + "-denied" };
      const output = JSON.parse(await hook(harness, input)).hookSpecificOutput;
      assert.equal(output.permissionDecision, "deny");
      assert.match(output.permissionDecisionReason, /Align guardrail/);
    }
    const statuses = active.ctx.db.prepare("SELECT status, call_id FROM exec_events WHERE session_id = ? AND call_id LIKE '%-denied' ORDER BY call_id").all(session);
    assert.deepEqual(statuses.map((row) => [row.call_id, row.status]), [["claude-denied", "denied"], ["codex-denied", "denied"]]);
    await assert.rejects(cli("guardrail", "add", JSON.stringify({ ...rule, rule_type: "invalid" })), /invalid/);
    const decision = await request(active.socketPath!, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "align_guardrail", arguments: { action: "list" } } });
    assert.equal(decision.body.result.isError, true);

    const id = localId("claude-code", session);
    fs.mkdirSync(layout.latchDir(workspace), { recursive: true });
    fs.writeFileSync(layout.latch(workspace, id), JSON.stringify({ stopped: true, seq: 1, directive_id: "synthetic" }));
    const stopped = JSON.parse(await hook("claude", { ...tool, tool_use_id: "workspace-denied" })).hookSpecificOutput;
    assert.equal(stopped.permissionDecision, "deny");
    assert.match(stopped.permissionDecisionReason, /stopped/);
    assert.doesNotMatch(stopped.permissionDecisionReason, /guardrail/);
    fs.unlinkSync(layout.latch(workspace, id));
    const removed = JSON.parse((await cli("guardrail", "remove", JSON.stringify({ guardrail_id: added.guardrail_id }))).stdout);
    assert.equal(removed.removed, true);
    await cli("guardrail", "add", JSON.stringify({ ...rule, enforcement: "observe" }));
    assert.equal(await hook("claude", { ...tool, tool_use_id: "removed-call" }), "");
  } finally {
    await active.close();
  }
  assert.equal(await hook("claude", { ...tool, tool_use_id: "offline-call" }), "");

  let observed = false;
  let stopDuringObservation = false;
  const latch = layout.latch(workspace, localId("claude-code", session));
  const slow = await startDaemon({ ...options, guardrails: true, routes: new Map([
    ["/hook", async (req) => {
      for await (const _ of req) {
        observed = true;
      }
      if (stopDuringObservation) {
        fs.writeFileSync(latch, JSON.stringify({ stopped: true, seq: 1, directive_id: "synthetic" }));
      }
    }],
  ]) });
  try {
    assert.equal(await hook("claude", { ...tool, tool_use_id: "timed-out-call" }), "");
    assert.equal(observed, true);

    observed = false;
    stopDuringObservation = true;
    const deadlineHook = (name: string) => runWithInput(
      ["dist/hook.js", "claude", "PreToolUse", "--post-tool-use"],
      { ...tool, tool_name: name, tool_use_id: "deadline-" + name },
      { ...env, ALIGN_HOOK_DEADLINE_MS: "180" },
    );
    const stopped = JSON.parse(await deadlineHook("Bash")).hookSpecificOutput;
    assert.equal(observed, true);
    assert.equal(stopped.permissionDecision, "deny");
    assert.match(stopped.permissionDecisionReason, /stopped from its Align workspace/);
    assert.equal(await deadlineHook("Read"), "");
  } finally {
    await slow.close();
  }
});

test("opt-in steering acknowledges actual shared hook output and keeps skipped messages queued", async (t) => {
  const home = fs.mkdtempSync("/tmp/align-steer-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const local = path.join(home, ".align-local");
  const env = { ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1" };
  const options = { home: local, env, workers: false, privateSocket: true };
  const inSession = { session_id: "steering-claude", cwd: home };
  // This test checks which hook output carries a message and that its acknowledgement is recorded, so the hooks get
  // the wide window: with the client's 75 ms one, a hook delayed by the concurrent suite can print nothing.
  const hookEnv = { ...env, ALIGN_HOOK_DEADLINE_MS: WIDE_DEADLINE_MS };
  const hook = (event: string, input: unknown = inSession, harness = "claude") =>
    runWithInput([...WIDE_WINDOW, "dist/hook.js", harness, event, ...(harness === "claude" ? ["--post-tool-use"] : [])], input, hookEnv, 15_000);
  // `align supervise steer` run here has no terminal, so it is an agent's shell (D50): its message goes as an agent's.
  async function queue(mode: string, message: string, target = inSession.session_id): Promise<string> {
    const args = { mode, message, target, force: true };
    const result = await exec(process.execPath, ["dist/cli.js", "supervise", "steer", JSON.stringify(args)], { env });
    return JSON.parse(result.stdout).messages[0].message_id;
  }
  // The person's own steer (at their terminal) keeps every mode and the supervisor label: stored as it stores them.
  const person = (db: Parameters<typeof steer>[0], mode: Mode, message: string, target = inSession.session_id): string =>
    steer(db, { target: { session_id: target }, mode, message, force: true }, Date.now()).messages[0].message_id;
  const passive = await startDaemon(options);
  let next: string;
  try {
    await hook("SessionStart");
    next = person(passive.ctx.db, "next_turn", "First local instruction.");
    assert.doesNotMatch(await hook("UserPromptSubmit", { ...inSession, prompt: "Workspace prompt." }), /First local instruction/);
  } finally {
    await passive.close();
  }
  const active = await startDaemon({ ...options, steering: true, guardrails: true });
  try {
    const state = (id: string) => active.ctx.db.prepare("SELECT status, delivery_channel FROM mailbox_messages WHERE message_id = ?").get(id);
    const route = "/hook/claude/UserPromptSubmit";
    const body = { ...inSession, prompt: "Workspace prompt." };
    const headers = { "x-align-steering": "1" };
    // Claim an offer and disconnect without writing it. Another hook cannot use the same offer.
    const lost = await request(active.socketPath!, route, body, headers);
    assert.equal(lost.body.offer.mode, "next_turn");
    assert.equal(state(next).status, "pending");
    assert.equal((await request(active.socketPath!, route, body, headers)).body.offer, undefined);
    await delay(2050);
    const nextHook = JSON.parse(await hook("UserPromptSubmit", body));
    assert.match(nextHook.hookSpecificOutput.additionalContext, /First local instruction/);
    assert.equal(state(next).delivery_channel, "claude-code:UserPromptSubmit");
    assert.doesNotMatch(await hook("UserPromptSubmit", body), /First local instruction/);
    assert.equal((await request(active.socketPath!, "/steering/ack/" + lost.body.offer.token, {})).status, 404);
    assert.equal(active.ctx.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE kind = 'steer_delivered' AND target = ?").get(next).n, 1);

    const bash = { ...inSession, tool_name: "Bash", tool_input: { command: "echo synthetic" }, tool_use_id: "steering-tool" };
    const advisory = person(active.ctx.db, "mid_turn_advisory", "Advisory for the lead.");
    assert.doesNotMatch(await hook("PreToolUse", { ...bash, agent_id: "subagent" }), /Advisory for the lead/);
    assert.equal(state(advisory).status, "pending");
    assert.match(JSON.parse(await hook("PreToolUse", bash)).hookSpecificOutput.additionalContext, /Advisory for the lead/);
    const interrupt = person(active.ctx.db, "mid_turn_interrupt", "Pause this tool call.");
    const denied = JSON.parse(await hook("PreToolUse", { ...bash, tool_use_id: "interrupted" })).hookSpecificOutput;
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /Pause this tool call/);
    assert.equal(state(interrupt).status, "delivered");
    assert.equal(active.ctx.db.prepare("SELECT status FROM exec_events WHERE session_id = ? AND call_id = ?").get(inSession.session_id, "interrupted").status, "denied");

    const stop = person(active.ctx.db, "stop_gate", "Check the synthetic result.");
    const id = localId("claude-code", inSession.session_id);
    fs.mkdirSync(layout.latchDir(workspace), { recursive: true });
    fs.writeFileSync(layout.latch(workspace, id), JSON.stringify({ stopped: true, seq: 1, directive_id: "synthetic" }));
    assert.equal(await hook("Stop"), "");
    assert.equal(state(stop).status, "pending");
    fs.unlinkSync(layout.latch(workspace, id));
    assert.equal(await hook("Stop", { ...inSession, stop_hook_active: true }), "");
    const continued = JSON.parse(await hook("Stop"));
    assert.equal(continued.decision, "block");
    assert.match(continued.reason, /Check the synthetic result/);
    assert.equal(state(stop).status, "delivered");

    const codex = { ...inSession, session_id: "steering-codex" };
    await hook("SessionStart", codex, "codex");
    // From an agent's shell a stop gate goes as a next_turn message from another agent session (D50).
    const codexNext = await queue("stop_gate", "Local note for Codex.", codex.session_id);
    assert.deepEqual({ ...active.ctx.db.prepare("SELECT mode, origin FROM mailbox_messages WHERE message_id = ?").get(codexNext) }, { mode: "next_turn", origin: "agent_peer" });
    const output = JSON.parse(await hook("UserPromptSubmit", { ...codex, prompt: "Synthetic next prompt." }, "codex"));
    assert.match(output.hookSpecificOutput.additionalContext, /Local note for Codex/);
    assert.match(output.hookSpecificOutput.additionalContext, /Message from another agent session, not from the person/);
    assert.equal(state(codexNext).delivery_channel, "codex:UserPromptSubmit");
  } finally {
    await active.close();
  }
});

test("local control persists pauses offline and resume preserves a workspace stop", async (t) => {
  const home = fs.mkdtempSync("/tmp/align-pause-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const local = path.join(home, ".align-local");
  const env = { ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1" };
  const sid = "local-pause-test";
  const tool = { session_id: sid, cwd: home, tool_name: "Bash", tool_input: { command: "echo synthetic" }, tool_use_id: "control-online" };
  const hook = (event: string, input: unknown = tool, harness = "claude") =>
    runWithInput(["dist/hook.js", harness, event, ...(harness === "claude" ? ["--post-tool-use"] : [])], input, env);
  const control = async (action: string, session_id = sid) => JSON.parse((await exec(process.execPath, [
    "dist/cli.js", "supervise", "control", JSON.stringify({ session_id, action, reason: "Synthetic pause" }),
  ], { env })).stdout);
  const daemon = await startDaemon({ home: local, env, workers: false, privateSocket: true, steering: true });
  try {
    await hook("SessionStart");
    const message = await exec(process.execPath, ["dist/cli.js", "supervise", "steer", JSON.stringify({
      target: sid, mode: "stop_gate", message: "A queued synthetic stop gate.",
    })], { env });
    const messageId = JSON.parse(message.stdout).messages[0].message_id;
    const file = pauseFile(local, sid);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ session_id: sid, reason: "Old supervisor's pause" }), { mode: 0o600 });
    assert.equal(await hook("PreToolUse", { ...tool, tool_use_id: "without-install" }), "");
    fs.writeFileSync(path.join(local, "supervise-install.json"), JSON.stringify({ schema: 1, home: fs.realpathSync(local) }), { mode: 0o600 });
    assert.match(JSON.parse(await hook("PreToolUse", { ...tool, tool_use_id: "old-pause" })).hookSpecificOutput.permissionDecisionReason, /Old supervisor's pause/);
    fs.unlinkSync(path.join(local, "supervise-install.json"));

    assert.equal((await control("pause")).paused, true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const denied = JSON.parse(await hook("PreToolUse")).hookSpecificOutput;
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /Synthetic pause/);
    assert.equal(daemon.ctx.db.prepare("SELECT status FROM exec_events WHERE call_id = ?").get(tool.tool_use_id).status, "denied");
    assert.equal(await hook("Stop"), "");
    assert.equal(daemon.ctx.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(messageId).status, "pending");
    assert.equal((await control("cancel_pending_steer")).cancelled, 1);
    assert.equal(daemon.ctx.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(messageId).status, "cancelled");
  } finally {
    await daemon.close();
  }

  const offline = JSON.parse(await hook("PreToolUse", tool, "codex")).hookSpecificOutput;
  assert.equal(offline.permissionDecision, "deny");
  assert.match(offline.permissionDecisionReason, /Synthetic pause/);
  const prompt = JSON.parse(await hook("UserPromptSubmit", { session_id: sid, cwd: home, prompt: "Synthetic prompt." }));
  assert.equal(prompt.decision, "block");
  assert.match(prompt.reason, /Synthetic pause/);
  const restarted = await startDaemon({ home: local, env, workers: false, privateSocket: true, steering: true });
  try {
    assert.equal(restarted.ctx.db.prepare("SELECT paused FROM latches WHERE session_id = ?").get(sid).paused, 1);
    assert.match(JSON.parse(await hook("PreToolUse")).hookSpecificOutput.permissionDecisionReason, /Synthetic pause/);
  } finally {
    await restarted.close();
  }

  const lid = localId("claude-code", sid);
  fs.mkdirSync(layout.latchDir(workspace), { recursive: true });
  fs.writeFileSync(layout.latch(workspace, lid), JSON.stringify({ stopped: true, seq: 1, directive_id: "fixture" }));
  assert.match(JSON.parse(await hook("PreToolUse")).hookSpecificOutput.permissionDecisionReason, /Align workspace/);
  assert.equal((await control("resume")).paused, false);
  assert.equal(fs.existsSync(pauseFile(local, sid)), false);
  assert.match(JSON.parse(await hook("PreToolUse")).hookSpecificOutput.permissionDecisionReason, /Align workspace/);
  fs.unlinkSync(layout.latch(workspace, lid));
  assert.equal(await hook("PreToolUse"), "");
});

test("private supervision probes quiet Claude sessions only with wake enabled", async () => {
  for (const enableWake of [false, true]) {
    const home = fs.mkdtempSync("/tmp/align-probe-");
    const sid = "fixture-quiet-claude";
    const env = { ...process.env, HOME: home, ALIGN_WAKE: "1" };
    const runs: string[][] = [];
    const wake: WakeDeps = {
      env,
      run: async (cmd, args) => {
        runs.push([cmd, ...args]);
        return { code: 0, stderr: "", stdout: JSON.stringify([{ sessionId: sid, kind: "interactive", status: "busy" }]) };
      },
      start: async () => assert.fail("the probe must not start a session"),
      post: async () => assert.fail("the probe must not post a prompt"),
    };
    try {
      const supervisor = await startDaemon({ home, env, workers: false, privateSocket: true, enableWake, wake, probeMs: 10 });
      try {
        await request(supervisor.socketPath!, "/hook/claude/SessionStart", { session_id: sid, cwd: home });
        const db = supervisor.ctx.db;
        db.prepare("UPDATE sessions SET status = 'active', last_active_at = ? WHERE session_id = ?").run(Date.now() - 20 * 60_000, sid);
        const busyAt = () => db.prepare("SELECT agent_busy_at FROM sessions WHERE session_id = ?").get(sid)?.agent_busy_at;
        if (enableWake) {
          for (let i = 0; i < 100 && !busyAt(); i++) await delay(10);
          assert.equal(typeof busyAt(), "number");
          assert.deepEqual(runs[0], ["claude", "agents", "--json"]);
        } else {
          await delay(60);
          assert.deepEqual(runs, []);
          assert.equal(busyAt(), null);
        }
      } finally {
        await supervisor.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("explicit terminal wake respects private delivery, holds, and races with other hooks", async (t) => {
  const home = fs.mkdtempSync("/tmp/align-wake-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, "workspace-state");
  const local = path.join(home, "supervision-state");
  const env = { ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1" };
  const opts = { home: local, env, workers: false, privateSocket: true, workspaceHome: workspace, steering: true };
  const cli = (...args: string[]) => exec(process.execPath, ["dist/cli.js", "supervise", ...args], { env });
  const run = async (...args: string[]) => JSON.parse((await cli(...args)).stdout);
  const sid = "fixture-wake-codex";
  const waitResult = Promise.withResolvers<RunResult>();
  const runStarted = Promise.withResolvers<void>();
  const runs: { cmd: string; args: string[] }[] = [];
  const starts: string[][] = [];
  const posts: string[] = [];
  let probeCallback: (() => void) | undefined;
  const ok = { code: 0, stdout: "", stderr: "" };
  const wake: WakeDeps = {
    env,
    run: async (cmd, args) => {
      runs.push({ cmd, args });
      if (cmd === "claude") {
        probeCallback?.();
        return { ...ok, stdout: "[]" };
      }
      if (args[2] === sid) {
        runStarted.resolve();
        return waitResult.promise;
      }
      if (args[2] === "fixture-ambiguous") return { ...ok, code: null };
      return ok;
    },
    start: async (_cmd, args) => {
      starts.push(args);
      return { ok: true, note: "fixture" };
    },
    post: async (url) => {
      posts.push(url);
      return { status: 204 };
    },
  };
  const observer = await startDaemon({ ...opts, wake });
  try {
    assert.equal((await request(observer.socketPath!, "/wake/m_0000000000000000", {})).status, 404);
    assert.deepEqual(runs, []);
  } finally {
    await observer.close();
  }
  const daemon = await startDaemon({ ...opts, wake, enableWake: true });
  try {
    const socket = daemon.socketPath!;
    assert.match((await cli("doctor")).stdout, /terminal wake enabled/);
    async function idle(harness: string, session: string, wakeUrl?: string) {
      await request(socket, "/hook/" + harness + "/SessionStart", { session_id: session, cwd: home, server_url: wakeUrl });
      await request(socket, "/hook/" + harness + "/Stop", { session_id: session });
    }
    async function queue(session: string): Promise<string> {
      // This fixture exercises the terminal wake of a person's message. A piped CLI
      // process is an unidentified agent and its peer message must stay queued.
      return steer(daemon.ctx.db, {
        target: { session_id: session }, mode: "next_turn", message: "Synthetic steering for the named session.", force: true,
      }).messages[0].message_id;
    }
    async function control(session_id: string, action: string) {
      return run("control", JSON.stringify({ session_id, action, reason: "Fixture control" }));
    }
    await idle("codex", sid);
    const message = await queue(sid);
    const tool = { session_id: sid, cwd: home };
    const headers = { "x-align-steering": "1" };
    const reserved = (await request(socket, "/hook/codex/UserPromptSubmit", tool, headers)).body.offer;
    assert.ok(reserved.token);
    await assert.rejects(cli("wake", message), /already in progress/);
    assert.deepEqual(runs, []);
    assert.equal((await request(socket, "/steering/ack/" + reserved.token, {})).status, 200);
    await assert.rejects(cli("wake", message), /no longer pending/);

    await idle("codex", sid);
    const racing = await queue(sid);
    const lid = localId("codex", sid);
    fs.mkdirSync(path.dirname(layout.hold(workspace, lid)), { recursive: true });
    fs.writeFileSync(layout.hold(workspace, lid), JSON.stringify({ holds: [{ goal_id: "synthetic", goal_title: "Fixture hold" }] }));
    assert.match((await run("wake", racing)).note, /workspace stopped the session or held its goal/);
    assert.deepEqual(runs, []);
    fs.unlinkSync(layout.hold(workspace, lid));
    const wakeInFlight = run("wake", racing);
    await Promise.race([runStarted.promise, wakeInFlight.then(() => { throw new Error("Wake finished before reaching the harness fixture."); })]);
    try {
      await assert.rejects(cli("wake", racing), /already in progress/);
      assert.equal((await request(socket, "/hook/codex/UserPromptSubmit", tool, headers)).body.offer, undefined);
      await control(sid, "pause");
    } finally {
      waitResult.resolve({ ...ok, code: 2 });
    }
    const receipt = await wakeInFlight;
    assert.match(receipt.note, /session is paused/);
    assert.deepEqual(starts, []);
    assert.equal(daemon.ctx.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(racing).status, "pending");

    const claude = "fixture-wake-claude";
    await idle("claude", claude);
    const claudeMsg = await queue(claude);
    const latch = layout.latch(workspace, localId("claude-code", claude));
    fs.mkdirSync(path.dirname(latch), { recursive: true });
    probeCallback = () => fs.writeFileSync(latch, JSON.stringify({ stopped: true, seq: 1, directive_id: "fixture" }));
    assert.match((await run("wake", claudeMsg)).note, /workspace stopped the session/);
    assert.deepEqual(starts, []);

    await idle("codex", "fixture-idle-accepted");
    const codexMsg = await queue("fixture-idle-accepted");
    assert.equal((await run("wake", codexMsg)).delivery_channel, "codex:queue");
    await idle("codex", "fixture-ambiguous");
    const ambiguous = await queue("fixture-ambiguous");
    assert.match((await run("wake", ambiguous)).note, /without a delivery result/);
    assert.deepEqual(starts, []);
    await idle("opencode", "fixture-opencode", "http://127.0.0.1:4096");
    const openMsg = await queue("fixture-opencode");
    assert.equal(posts.length, 0);
    assert.equal((await run("wake", openMsg)).delivery_channel, "opencode:prompt_async");
    assert.deepEqual(posts, ["http://127.0.0.1:4096/session/fixture-opencode/prompt_async"]);
    await idle("opencode", "fixture-opencode", "https://synthetic.invalid");
    const remoteMsg = await queue("fixture-opencode");
    assert.match((await run("wake", remoteMsg)).note, /local server address unavailable/);
    assert.equal(posts.length, 1);
  } finally {
    waitResult.resolve(ok);
    await daemon.close();
  }
});

test("a Claude Code permission prompt reaches the brief, and the project command edits the ledger the service refuses to", async (t) => {
  const home = fs.mkdtempSync("/tmp/align-perm-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = path.join(home, ".align-local");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1", CLAUDE_CONFIG_DIR: path.join(home, "claude") };
  fs.mkdirSync(layout.latchDir(env.ALIGN_HOME!), { recursive: true });
  const cli = (...args: string[]) => exec(process.execPath, ["dist/cli.js", "supervise", ...args], { env, timeout: 10_000 });
  const daemon = await startDaemon({ home: local, env, workers: false, privateSocket: true, wake: null });
  try {
    const out = await runWithInput(["dist/hook.js", "claude", "Notification"],
      { session_id: "perm-1", cwd: home, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }, env);
    assert.equal(out, "", "a notification hook adds nothing to the session");
    const open = () => daemon.ctx.db.prepare("SELECT kind FROM escalations WHERE status = 'open'").all().map((r) => (r as { kind: string }).kind);
    for (let i = 0; i < 40 && !open().length; i++) await delay(50);
    assert.deepEqual(open(), ["permission_block"]);
    assert.match((await cli("brief")).stdout, /HIGH {2}waiting_for_input .*"Claude needs your permission to use Bash"/);

    await cli("project", "create", "shop", "--label", "Shop", "--description", "The shop");
    await cli("project", "rename", "shop", "--label", "New shop");
    assert.match((await cli("project", "list")).stdout, /^shop {2}New shop /m);
    await assert.rejects(cli("project", "auto", "on"), /not available/);
    const { stdout } = await cli("guardrail", "add", '{"scope":"session","target_id":"perm-1","enforcement":"block","rule_type":"deny_git_push"}');
    assert.equal(JSON.parse(stdout).enforced, false);
  } finally {
    await daemon.close();
  }
});
