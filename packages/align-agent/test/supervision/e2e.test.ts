// End-to-end over the real HTTP surfaces (SYNTHETIC sessions): two sessions collide on a file, a third spins on a
// failing test, a fourth asks a question. align_brief("30d") must flag all three; align_steer over MCP sends the
// supervising agent's message as a message from another agent session (D50: its escalation answer and guardrails are
// left out), align_guardrail attaches a deny_git_push guardrail; the worker's hook (the real hook.js process) receives
// the message and blocks a git push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { daemon, request, hook, fakeRepo } from "./helpers.ts";

class Mcp {
  sid: string | null = null;
  id = 0;
  port: number;
  path: string;
  constructor(port: number, role: "supervisor" | "worker" = "supervisor") {
    this.port = port;
    this.path = role === "worker" ? "/mcp?role=worker" : "/mcp";
  }
  async rpc(method: string, params?: unknown) {
    const r = await request(this.port, "POST", this.path, { jsonrpc: "2.0", id: ++this.id, method, params }, this.sid ? { "mcp-session-id": this.sid } : {});
    if (r.headers["mcp-session-id"]) this.sid = r.headers["mcp-session-id"] as string;
    return r.json;
  }
  async init() {
    const r = await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic-test-client", version: "1" } });
    await request(this.port, "POST", this.path, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": this.sid! });
    return r;
  }
  async call(name: string, args: unknown) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    const res = r.result;
    let data: any;
    try {
      data = JSON.parse(res.content[0].text);
    } catch {
      data = { text: res.content[0].text };
    }
    return { isError: !!res.isError, data };
  }
}

function runHook(port: number, home: string, harness: string, event: string, payload: unknown) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, ["src/supervision/hook.ts", harness, event], { env: { ...process.env, ALIGN_PORT: String(port), ALIGN_HOME: home } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    p.stdin.end(JSON.stringify(payload));
  });
}

test("e2e: collisions + spin loop + open escalation -> brief -> steer resolves and guards -> worker hook blocks git push", async () => {
  const d = await daemon();
  const repo = fakeRepo("shop", "main");
  const shared = path.join(repo, "src", "cart.ts");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, "export {}\n");
  try {
    // Two Claude sessions edit the same file.
    for (const [s, i] of [["alice", 1], ["bob", 2]] as const) {
      await hook(d.port, "claude", "SessionStart", { session_id: s, cwd: repo, source: "startup" });
      await hook(d.port, "claude", "PreToolUse", { session_id: s, cwd: repo, tool_name: "Edit", tool_use_id: `e${i}`, tool_input: { file_path: shared, old_string: "a", new_string: "b" } });
      await hook(d.port, "claude", "PostToolUse", { session_id: s, cwd: repo, tool_name: "Edit", tool_use_id: `e${i}`, tool_input: { file_path: shared }, tool_response: { filePath: shared } });
    }
    // A Codex session spins on a failing test.
    for (let i = 0; i < 4; i++) {
      await hook(d.port, "codex", "PreToolUse", { session_id: "carol", cwd: repo, tool_name: "shell", tool_use_id: `c${i}`, tool_input: { command: ["bash", "-lc", "npm test"] } });
      await hook(d.port, "codex", "PostToolUse", { session_id: "carol", cwd: repo, tool_name: "shell", tool_use_id: `c${i}`, tool_input: { command: ["bash", "-lc", "npm test"] }, tool_response: { output: "1 failing", metadata: { exit_code: 1 } } });
    }
    // A Claude worker asks a question and waits.
    await hook(d.port, "claude", "SessionStart", { session_id: "dave", cwd: repo });
    await hook(d.port, "claude", "PreToolUse", { session_id: "dave", cwd: repo, tool_name: "AskUserQuestion", tool_use_id: "ask-d", tool_input: { questions: [{ question: "Release now or after QA?", options: [{ label: "Now" }, { label: "After QA" }] }] } });

    const mcp = new Mcp(d.port);
    const init = await mcp.init();
    assert.equal(init.result.serverInfo.name, "align");
    assert.equal((await mcp.rpc("tools/list")).result.tools.length, 9);

    const b = await mcp.call("align_brief", { window: "30d", group_by: "workstream" });
    assert.equal(b.isError, false);
    const types = b.data.attention.map((a: any) => a.type);
    assert.ok(types.includes("file_collision"), types.join(","));
    assert.ok(types.includes("spin_loop"), types.join(","));
    assert.ok(types.includes("waiting_for_input"), types.join(","));
    const coll = b.data.attention.find((a: any) => a.type === "file_collision");
    assert.deepEqual(coll.sessions, ["alice", "bob"]);
    const esc = b.data.attention.find((a: any) => a.type === "waiting_for_input");
    assert.equal(esc.session_id, "dave");
    assert.match(esc.detail.question, /^<untrusted-text source="escalation:[^"]+">Release now or after QA\?<\/untrusted-text>$/);
    assert.equal(b.data.workstreams[0].id, "shop@main");
    assert.equal(b.data.workstreams[0].actual_work.shell_failed, 4);

    const s = await mcp.call("align_steer", {
      target: { session_id: "dave" },
      mode: "mid_turn_advisory",
      message: "After QA. Do not push to main; open a PR instead.",
      reply_to_escalation_id: esc.detail.escalation_id,
      guardrails: [{ rule_type: "deny_git_push", enforcement: "block", label: "QA hold" }],
    });
    assert.equal(s.isError, false, JSON.stringify(s.data));
    // D50: an MCP caller is an agent. Its message goes as an agent's message: it answers no question and attaches no
    // guardrail, and the reply says what was left out. The supervisor attaches the guardrail with align_guardrail.
    assert.equal(s.data.sent_as, "agent_message");
    assert.equal(s.data.escalation_resolved, null);
    assert.deepEqual(s.data.guardrails, []);
    assert.deepEqual(s.data.removed, ["guardrails", "reply_to_escalation_id"]);
    const g = await mcp.call("align_guardrail", { action: "add", scope: "session", target_id: "dave", rule_type: "deny_git_push", enforcement: "block", label: "QA hold", rule_spec: {} });
    assert.equal(g.isError, false, JSON.stringify(g.data));

    // The worker's next tool call (through the real hook.js process) carries the message...
    const read = await runHook(d.port, d.home, "claude", "PreToolUse", { session_id: "dave", cwd: repo, tool_name: "Read", tool_use_id: "r1", tool_input: { file_path: shared } });
    assert.equal(read.code, 0);
    assert.match(JSON.parse(read.stdout).hookSpecificOutput.additionalContext, /After QA\. Do not push to main/);
    assert.match(JSON.parse(read.stdout).hookSpecificOutput.additionalContext, /Message from another agent session, not from the person/);
    // ...and its git push is blocked.
    const push = await runHook(d.port, d.home, "claude", "PreToolUse", { session_id: "dave", cwd: repo, tool_name: "Bash", tool_use_id: "p1", tool_input: { command: "git push origin main" } });
    assert.equal(push.code, 2);
    assert.equal(JSON.parse(push.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.match(push.stderr, /QA hold/);

    const after = await mcp.call("align_brief", { window: "30d" });
    const t2 = after.data.attention.map((a: any) => a.type);
    // The question still waits for the person: an agent's message answers none (D50).
    assert.ok(t2.includes("waiting_for_input"), t2.join(","));
    assert.ok(t2.includes("guardrail_violation"));
    const log = await mcp.call("align_exec_log", { session_id: "dave", status: "denied" });
    assert.equal(log.data.events[0].tool_name, "Bash");
  } finally {
    await d.close();
  }
});

test("MCP: strict validation, round limit, Tier-A check-in, ask and _pending_steer footer", async () => {
  const d = await daemon();
  try {
    const sup = new Mcp(d.port);
    await sup.init();
    const bad = await sup.call("align_brief", { window: "1y" });
    assert.equal(bad.isError, true);
    assert.equal(bad.data.error, "invalid_arguments");
    const extra = await sup.call("align_spend", { window: "7d", group_by: "model", typo: true });
    assert.match(extra.data.details.join(" "), /typo: unknown field/);

    const worker = new Mcp(d.port, "worker");
    await worker.init();
    const c = await worker.call("align_checkin", { status: "working", cwd: "/synthetic/repo", harness: "synthetic-cli", summary: "starting" });
    const sid = c.data.session_id;
    assert.match(sid, /^mcp-/);
    const ask = await worker.call("align_ask", { question: "Use REST or gRPC?", options: ["REST", "gRPC"] });
    assert.equal(ask.data.status, "open");

    // Over MCP the caller is an agent (D50): its messages go as an agent's, with no escalation answer and no force.
    const reply = await sup.call("align_steer", { target: { session_id: sid }, mode: "next_turn", message: "REST.", reply_to_escalation_id: ask.data.escalation_id });
    assert.equal(reply.isError, false);
    assert.equal(reply.data.escalation_resolved, null);
    assert.deepEqual(reply.data.removed, ["reply_to_escalation_id"]);
    await sup.call("align_steer", { target: { session_id: sid }, mode: "mid_turn_advisory", message: "Second note." });
    const third = await sup.call("align_steer", { target: { session_id: sid }, mode: "mid_turn_advisory", message: "Third." });
    assert.equal(third.data.error, "round_limit");
    const forced = await sup.call("align_steer", { target: { session_id: sid }, mode: "mid_turn_advisory", message: "Forced third.", force: true });
    assert.equal(forced.data.error, "round_limit", "force stays with the person");

    // Any tool call by the checked-in worker carries pending messages in _pending_steer.
    // Any other worker tool call carries pending messages in _pending_steer; supervisor tools are not on this endpoint.
    assert.equal((await worker.call("align_spend", { window: "24h", group_by: "harness" })).isError, true);
    const asked = await worker.call("align_ask", { question: "Ready to proceed?" });
    assert.deepEqual(asked.data._pending_steer.map((m: any) => m.text.split("\n")[0].replace(/, normal priority, id m_[a-f0-9]{16}\]$/, "]")),
      ["[Message from another agent session, not from the person]", "[Message from another agent session, not from the person]"]);
    assert.deepEqual(asked.data._pending_steer.map((m: any) => /<untrusted-text[^>]*>([\s\S]*)<\/untrusted-text>/.exec(m.text)?.[1]), ["REST.", "Second note."]);
    const again = await worker.call("align_checkin", {});
    assert.deepEqual(again.data.pending_steering, []);

    const paused = await sup.call("align_control", { session_id: sid, action: "pause", reason: "budget review" });
    assert.equal(paused.data.paused, true);
    assert.equal((await worker.call("align_checkin", {})).data.paused, true);
    assert.equal((await request(d.port, "GET", "/mcp")).status, 405);
    assert.equal((await request(d.port, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status, 403);
  } finally {
    await d.close();
  }
});

test("align mcp-stdio relays newline-delimited JSON-RPC to align-d", async () => {
  const d = await daemon();
  try {
    const p = spawn(process.execPath, ["src/supervision/mcp-stdio.ts"], { env: { ...process.env, ALIGN_PORT: String(d.port) } });
    const lines: any[] = [];
    let buf = "";
    p.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const send = (m: unknown) => p.stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "align_brief", arguments: { window: "2h", include: ["summary"] } } });
    const deadline = Date.now() + 5000;
    while (lines.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    p.stdin.end();
    assert.deepEqual(lines.map((l) => l.id), [1, 2, 3]);
    assert.equal(lines[0].result.protocolVersion, "2025-03-26");
    assert.equal(lines[1].result.tools.length, 9);
    assert.equal(JSON.parse(lines[2].result.content[0].text).summary.exec_events, 0);
  } finally {
    await d.close();
  }
});
