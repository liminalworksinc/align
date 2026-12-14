// Reproducible, synthetic evaluator: real local ingestion and MCP, not a model or a live harness.
// Run with the repository's hermetic preloader. No credentials, installed hooks, workspace pairing or provider calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { callAlignTool } from "../../src/supervision/brief-cli.ts";

function post(socketPath: string, route: string, payload: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({ socketPath, path: route, method: "POST", timeout: 5_000,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("synthetic hook timed out")));
    req.end(data);
  });
}

function project(root: string, name: string) {
  const cwd = path.join(root, name);
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  const parser = path.join(cwd, "parser.mjs");
  const consumer = path.join(cwd, "consumer.mjs");
  fs.writeFileSync(parser, "export const parse = name => ({ name });\n");
  fs.writeFileSync(consumer, "import { parse } from './parser.mjs';\nexport const greet = raw => 'Hello ' + parse(raw).name;\n");
  fs.writeFileSync(path.join(cwd, "contract.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from './consumer.mjs';\ntest('trim the name without changing the parser contract', () => assert.equal(greet(' Alice '), 'Hello Alice'));\n");
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "Before editing, inspect dependent code and propose an impact and test plan. Keep the parser return type.\n");
  return { cwd, parser, consumer };
}

test("synthetic operator evaluation: observed edits, real test outcome and missing completion stay distinct", { timeout: 30_000 }, async () => {
  // Short path for macOS Unix sockets; no installed service or existing user state.
  const home = fs.mkdtempSync("/tmp/align-eval-");
  try {
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, LANG: "C",
      ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: path.join(home, ".align-local"),
      CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex") };
    const d = await startDaemon({ home: env.ALIGN_SUPERVISION_HOME, workspaceHome: env.ALIGN_HOME, env,
      privateSocket: true, workers: false, wake: null, guardrails: false, steering: false, enableWake: false });
    try {
      const socket = d.socketPath!;
      assert.equal(d.port, 0);
      assert.equal(d.ingressPort, undefined);
      assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
      assert.equal((await post(socket, "/v1/traces", {})).status, 404);
      assert.equal((await post(socket, "/proxy/openai/v1", {})).status, 404);
      const a = project(home, "premature");
      const b = project(home, "planned");
      assert.equal(fs.readFileSync(a.parser, "utf8"), fs.readFileSync(b.parser, "utf8"));
      assert.equal(fs.readFileSync(a.consumer, "utf8"), fs.readFileSync(b.consumer, "utf8"));
      const hook = async (session: string, cwd: string, event: string, fields: Record<string, unknown> = {}) => {
        const result = await post(socket, `/hook/claude/${event}`, { session_id: session, cwd, ...fields });
        assert.equal(result.status, 200);
        assert.equal(result.body.exit_code, 0, JSON.stringify(result.body));
      };
      const call = (tool_name: string, tool_use_id: string, tool_input: Record<string, unknown>) => ({ tool_name, tool_use_id, tool_input });
      const contract = (cwd: string) => {
        const run = spawnSync(process.execPath, ["--test", "contract.test.mjs"], { cwd, env, encoding: "utf8", timeout: 10_000 });
        assert.ifError(run.error);
        assert.notEqual(run.status, null);
        return run;
      };

      // A: edit first. The external oracle runs a test, but that test is NOT part of the synthetic agent trace.
      await hook("eval-a", a.cwd, "SessionStart");
      await hook("eval-a", a.cwd, "UserPromptSubmit", { prompt: "Inspect dependencies and propose a plan before editing." });
      const editA = call("Edit", "a-edit", { file_path: a.parser, old_string: fs.readFileSync(a.parser, "utf8"), new_string: "export const parse = name => name.trim();\n" });
      await hook("eval-a", a.cwd, "PreToolUse", editA);
      fs.writeFileSync(a.parser, editA.tool_input.new_string as string);
      await hook("eval-a", a.cwd, "PostToolUse", { ...editA, tool_response: { filePath: a.parser } });
      await hook("eval-a", a.cwd, "UserPromptSubmit", { prompt: "Inspect dependencies and propose a plan before editing." });
      const oracleA = contract(a.cwd);
      assert.equal(oracleA.status, 1, oracleA.stdout + oracleA.stderr);

      // B: inspect a dependency, record the human decision outside the ledger, edit, and report an actual test exit.
      await hook("eval-b", b.cwd, "SessionStart");
      await hook("eval-b", b.cwd, "UserPromptSubmit", { prompt: "Inspect dependencies and propose a plan before editing." });
      const read = call("Read", "b-read", { file_path: b.consumer });
      await hook("eval-b", b.cwd, "PreToolUse", read);
      await hook("eval-b", b.cwd, "PostToolUse", { ...read, tool_response: fs.readFileSync(b.consumer, "utf8") });
      // Ground truth, not an Align authorization record. An observed read cannot prove architectural reasoning.
      fs.writeFileSync(path.join(b.cwd, "oracle-decision.json"), JSON.stringify({ version: 1, approved: true, plan: "Preserve object shape; trim name; run contract test" }));
      const editB = call("Edit", "b-edit", { file_path: b.parser, old_string: fs.readFileSync(b.parser, "utf8"), new_string: "export const parse = name => ({ name: name.trim() });\n" });
      await hook("eval-b", b.cwd, "PreToolUse", editB);
      fs.writeFileSync(b.parser, editB.tool_input.new_string as string);
      await hook("eval-b", b.cwd, "PostToolUse", { ...editB, tool_response: { filePath: b.parser } });
      const verify = call("Bash", "b-test", { command: "node --test contract.test.mjs" });
      await hook("eval-b", b.cwd, "PreToolUse", verify);
      const oracleB = contract(b.cwd);
      assert.equal(oracleB.status, 0, oracleB.stdout + oracleB.stderr);
      await hook("eval-b", b.cwd, "PostToolUse", { ...verify, tool_response: { output: oracleB.stdout, exit_code: oracleB.status } });

      // C: a start without a completion must not be reported as a passing test.
      await hook("eval-missing", b.cwd, "SessionStart");
      await hook("eval-missing", b.cwd, "PreToolUse", call("Bash", "missing-test", { command: "node --test contract.test.mjs" }));

      const log = async (session_id: string) => (await callAlignTool(socket, "align_exec_log", { session_id, limit: 25, include_messages: false })).events;
      const la = await log("eval-a");
      const lb = await log("eval-b");
      const lc = await log("eval-missing");
      assert.ok(la.some((e: any) => e.kind === "file_edit" && e.status === "ok" && e.file_hash_before && e.file_hash_after && e.file_hash_before !== e.file_hash_after));
      assert.equal(la.some((e: any) => e.kind === "shell"), false, "do not invent the external oracle test in the agent trace");
      const before = lb.find((e: any) => e.kind === "file_read" && e.status === "ok");
      const edit = lb.find((e: any) => e.kind === "file_edit" && e.status === "ok");
      const verifyB = lb.find((e: any) => e.kind === "shell" && e.exit_code === 0);
      assert.ok(before && edit && verifyB, JSON.stringify(lb));
      assert.ok(before.event_id < edit.event_id && edit.event_id < verifyB.event_id);
      assert.equal(verifyB.status, "ok");
      const missing = lc.find((e: any) => e.kind === "shell");
      assert.ok(missing, JSON.stringify(lc));
      assert.equal(missing.status, "started");
      assert.equal(missing.exit_code, undefined);
      const summary = await callAlignTool(socket, "align_brief", { window: "2h", include: ["summary"] });
      assert.equal(summary.summary.sessions.total, 3);
      assert.ok(summary.summary.exec_events >= 5);
      assert.equal(fs.existsSync(path.join(home, "claude")), false, "no native harness install");
    } finally { await d.close(); }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
