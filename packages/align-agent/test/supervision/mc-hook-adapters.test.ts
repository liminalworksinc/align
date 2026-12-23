// The mission guard's answer in each harness's own words (hooks/handler.ts denyOutput and isDenyOutput, PLAN PR 3
// tasks 13 and 14), a private-socket align-d that tells its clients it checked a call (x-align-evaluated: 1), and the
// clients' offline lock check when align-d is not there (src/hook.ts, supervision/hook.ts, the adapter hook and the
// OpenCode plugin). Every session, command, recipient and folder here is SYNTHETIC (ses_synthetic_* sessions,
// example.test addresses, temporary folders under /tmp/align-mc-*); the hook processes started here get a temporary
// HOME, and nothing reaches a host.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { approveActionRow, getAction, type ActionRow } from "../../src/supervision/engine/actions.ts";
import { recordConfirmation, relaxWhat, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { CALL_PAUSE_TEXT } from "../../src/supervision/pause.ts";
import { configuredGuardVerifier, ownCommandText, setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { handleHook, isDenyOutput, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import type { Manifest } from "../../src/supervision/adapters/manifest.ts";
import { FALLBACK_TEXT, LATE_TEXT, localMissionDenial, offlineRefusal } from "../../src/supervision/mission-lock.ts";
import { alignHomeFromPluginUrl, createObservationPlugin } from "../../src/supervision/opencode-plugin.ts";
import { LOCKED_OBSERVATION_TIMEOUT_MS, OBSERVATION_TIMEOUT_MS, observeHook, observationTimeout } from "../../src/supervision/workspace-hook.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, fakeWorktreeRepo } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const T = MC_T0;
const OWN = "align fleet resume-all";
const HELD = /^Align held this send for your approval \(`(ea_[0-9a-f]{12})`\)\. A person approves it with `align approve-action \1`; then make the same call again\.$/;
const posixOnly = { skip: process.platform === "win32" ? "private sockets and file modes need POSIX" : false };

const MANIFEST: Manifest = {
  id: "synthetic-adapter", file: "/synthetic/adapters/synthetic.json", detect: [], steering_files: [],
  hooks: { events: { Before: "pre_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id", cwd: "dir" } },
};

/** The same shell command as each harness sends it, with its harness name and native event. */
function flavored(command: string, cwd: string): [string, string, Record<string, unknown>][] {
  return [
    ["claude", "PreToolUse", { session_id: "ses_synthetic_claude", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: "call_synthetic_c" }],
    ["codex", "PreToolUse", { session_id: "ses_synthetic_codex", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: "call_synthetic_x" }],
    ["cursor", "beforeShellExecution", { conversation_id: "ses_synthetic_cursor", cwd, command, generation_id: "gen_synthetic_1" }],
    ["antigravity", "PreToolUse", { conversation_id: "ses_synthetic_antigravity", cwd, tool_name: "run_command", tool_input: { CommandLine: command } }],
    ["gemini", "BeforeTool", { session_id: "ses_synthetic_gemini", cwd, tool_name: "run_shell_command", tool_input: { command } }],
    ["opencode", "PreToolUse", { sessionID: "ses_synthetic_opencode", directory: cwd, tool: "bash", args: { command }, callID: "call_synthetic_o" }],
    ["synthetic-adapter", "Before", { run: { id: "ses_synthetic_manifest" }, dir: cwd, call: { id: "call_synthetic_m", name: "Bash", args: { command } } }],
  ];
}

const manifests = new Map([[MANIFEST.id, MANIFEST]]);

test("handleHook: a guard denial reaches every flavor in its own deny shape, and enforceMission false lets the call run", () => {
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  const reason = ownCommandText(OWN);
  const flavors = new Set<string>();
  for (const [harness, event, body] of flavored(OWN, "/synthetic/relay-refactor")) {
    const input = parseHookInput(harness, event, body, manifests) as HookInput;
    assert.ok(input, harness);
    assert.equal(input.event, "pre_tool", harness);
    flavors.add(input.flavor);
    const out = handleHook(db, home, input, T, true, null, false, true, true);
    assert.equal(isDenyOutput(input.flavor, out), true, harness);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    switch (input.flavor) {
      case "claude":
      case "codex":
        assert.equal(out.exit_code, 2);
        assert.equal(out.stderr, reason);
        assert.deepEqual(parsed, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
        break;
      case "cursor":
        assert.equal(out.exit_code, 0);
        assert.equal(parsed.permission, "deny");
        assert.equal(parsed.agent_message, reason);
        break;
      case "antigravity":
      case "gemini-cli":
        assert.deepEqual(parsed, { decision: "deny", reason });
        break;
      default:
        assert.deepEqual(parsed, { decision: "deny", deny: true, reason });
    }
    // The same call with the guard off (a client that only reports to a private-socket align-d).
    const off = handleHook(db, home, { ...input, call_id: `${input.call_id ?? "c"}-off` }, T + 1, true, null, false, false, false);
    assert.equal(isDenyOutput(input.flavor, off), false, `${harness}: enforceMission false`);
  }
  assert.deepEqual([...flavors].sort(), ["antigravity", "claude", "codex", "cursor", "gemini-cli", "manifest", "opencode"]);
});

test("handleHook: a design_only lock denies each harness's own file-edit tool in its own deny shape; a read in each runs", () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-native-edits", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  const file = path.join(repo.main, "src", "relay.ts");
  const patch = `*** Begin Patch\n*** Update File: src/relay.ts\n@@\n-a\n+b\n*** End Patch\n`;
  const edits: [string, string, Record<string, unknown>][] = [
    ["claude", "PreToolUse", { session_id: "ses_synthetic_e_claude", cwd: repo.main, tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" }, tool_use_id: "call_e_1" }],
    ["claude", "PreToolUse", { session_id: "ses_synthetic_e_claude", cwd: repo.main, tool_name: "Write", tool_input: { file_path: file, content: "b" }, tool_use_id: "call_e_2" }],
    ["codex", "PreToolUse", { session_id: "ses_synthetic_e_codex", cwd: repo.main, tool_name: "apply_patch", tool_input: { input: patch }, tool_use_id: "call_e_3" }],
    ["gemini", "BeforeTool", { session_id: "ses_synthetic_e_gemini", cwd: repo.main, tool_name: "write_file", tool_input: { file_path: file, content: "b" } }],
    ["gemini", "BeforeTool", { session_id: "ses_synthetic_e_gemini", cwd: repo.main, tool_name: "replace", tool_input: { file_path: file, old_string: "a", new_string: "b" } }],
    ["antigravity", "PreToolUse", { conversation_id: "ses_synthetic_e_ag", cwd: repo.main, tool_name: "write_to_file", tool_input: { TargetFile: JSON.stringify(file), CodeContent: "\"b\"" } }],
    ["antigravity", "PreToolUse", { conversation_id: "ses_synthetic_e_ag", cwd: repo.main, tool_name: "replace_file_content", tool_input: { TargetFile: JSON.stringify(file) } }],
    ["opencode", "PreToolUse", { sessionID: "ses_synthetic_e_oc", directory: repo.main, tool: "edit", args: { filePath: file, oldString: "a", newString: "b" }, callID: "call_e_4" }],
    ["opencode", "PreToolUse", { sessionID: "ses_synthetic_e_oc", directory: repo.main, tool: "write", args: { filePath: file, content: "b" }, callID: "call_e_5" }],
    ["cursor", "preToolUse", { conversation_id: "ses_synthetic_e_cursor", cwd: repo.main, tool_name: "edit_file", tool_input: { target_file: file, code_edit: "b" }, generation_id: "gen_e_1" }],
    ["synthetic-adapter", "Before", { run: { id: "ses_synthetic_e_manifest" }, dir: repo.main, call: { id: "call_e_6", name: "Edit", args: { file_path: file } } }],
  ];
  const flavors = new Set<string>();
  let n = 0;
  for (const [harness, event, body] of edits) {
    const input = parseHookInput(harness, event, body, manifests) as HookInput;
    assert.ok(input, harness);
    assert.equal(input.event, "pre_tool", `${harness} ${String(input.tool_name)}`);
    flavors.add(input.flavor);
    const out = handleHook(db, home, input, T + ++n, true, null, false, true, true);
    assert.equal(isDenyOutput(input.flavor, out), true, `${harness} ${String(input.tool_name)}: ${out.stdout}`);
    assert.match(out.stdout, /design.only|Design only|design-only/i, `${harness} ${String(input.tool_name)}`);
  }
  assert.deepEqual([...flavors].sort(), ["antigravity", "claude", "codex", "cursor", "gemini-cli", "manifest", "opencode"]);
  // A read of the same file runs in every one.
  for (const [harness, event, body] of [
    ["claude", "PreToolUse", { session_id: "ses_synthetic_r_claude", cwd: repo.main, tool_name: "Read", tool_input: { file_path: file }, tool_use_id: "call_r_1" }],
    ["gemini", "BeforeTool", { session_id: "ses_synthetic_r_gemini", cwd: repo.main, tool_name: "read_file", tool_input: { file_path: file } }],
    ["antigravity", "PreToolUse", { conversation_id: "ses_synthetic_r_ag", cwd: repo.main, tool_name: "view_file", tool_input: { AbsolutePath: JSON.stringify(file) } }],
    ["opencode", "PreToolUse", { sessionID: "ses_synthetic_r_oc", directory: repo.main, tool: "read", args: { filePath: file }, callID: "call_r_2" }],
  ] as [string, string, Record<string, unknown>][]) {
    const input = parseHookInput(harness, event, body, manifests) as HookInput;
    assert.equal(isDenyOutput(input.flavor, handleHook(db, home, input, T + ++n, true, null, false, true, true)), false, harness);
  }
});

test("isDenyOutput reads each flavor's own deny and nothing else", () => {
  const claudeDeny = { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "x" } }), stderr: "x", exit_code: 2 };
  assert.equal(isDenyOutput("claude", claudeDeny), true);
  assert.equal(isDenyOutput("claude", { ...claudeDeny, exit_code: 0 }), false, "Claude Code needs exit 2 too");
  assert.equal(isDenyOutput("cursor", { stdout: JSON.stringify({ permission: "deny", agent_message: "x" }), stderr: "", exit_code: 0 }), true);
  assert.equal(isDenyOutput("cursor", { stdout: JSON.stringify({ decision: "deny" }), stderr: "", exit_code: 0 }), false);
  assert.equal(isDenyOutput("cursor", { stdout: "{}", stderr: "", exit_code: 0 }), false);
  assert.equal(isDenyOutput("antigravity", { stdout: JSON.stringify({ decision: "deny", reason: "x" }), stderr: "", exit_code: 0 }), true);
  assert.equal(isDenyOutput("claude", { stdout: "not json", stderr: "", exit_code: 2 }), false);
  assert.equal(isDenyOutput("claude", null), false);
});

/** POST over the private socket; returns status, headers and the parsed body. */
function post(socketPath: string, p: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: "POST", path: p, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw ? JSON.parse(raw) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

test("a private-socket align-d: the evaluated header on a checked call only; a Cursor denial reaches the client; sends held once per session", posixOnly, async (t) => {
  // Under /tmp so the socket path fits the macOS sun_path limit.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "relay-refactor");
  fs.mkdirSync(repo);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    const home = d.ctx.layout.home;
    assert.equal(fs.existsSync(path.join(home, "mission-locks.json")), false, "nothing live at start: no mirror");
    const socket = d.socketPath!;
    addBoundary(d.ctx.db, "require_approval_external_send", {}, "approve", "human_cli", Date.now());
    addBoundary(d.ctx.db, "deny_destructive_shell", {}, "block", "human_cli", Date.now());

    const ok = await post(socket, "/hook/claude/PreToolUse", { session_id: "ses_synthetic_hdr", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, { "x-align-guardrails": "1" });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["x-align-evaluated"], "1");
    const unknown = await post(socket, "/hook/no-such-harness/PreToolUse", {});
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers["x-align-evaluated"], undefined);

    // The variables around the agent's shell that move a send reach align-d, which refuses the send (engine/send-env.ts).
    const issue = JSON.stringify({ session_id: "ses_synthetic_host", cwd: repo, tool_name: "Bash", tool_input: { command: "gh api -X POST repos/synthetic/shop/issues -f title=a" } });
    process.env.GH_HOST = "elsewhere.example.test";
    try {
      const moved = await observeHook(socket, "claude", "PreToolUse", issue, null, true, true, false, home);
      assert.match(String((moved as { denial?: string }).denial), /GH_HOST is set around it/);
      const old = await post(socket, "/hook/claude/PreToolUse", JSON.parse(issue), { "x-align-guardrails": "1", "x-align-send-env": "%7B%22GH_HO" });
      assert.match(JSON.stringify(old.body), /could not read which variables are set around it/, "a header cut short counts as set");
    } finally {
      delete process.env.GH_HOST;
    }
    assert.match(String(((await observeHook(socket, "claude", "PreToolUse", issue, null, true, true, false, home)) as { denial?: string }).denial), /Align held this send/);
    d.ctx.db.prepare("DELETE FROM external_actions WHERE session_id = 'ses_synthetic_host'").run();

    // Cursor's deny shape comes back to the client as a denial; an allowed call says it was checked.
    const cursor = await observeHook(socket, "cursor", "beforeShellExecution", JSON.stringify({ conversation_id: "ses_synthetic_cur", cwd: repo, command: OWN }), null, true, true, false, home);
    assert.deepEqual(cursor, { denial: ownCommandText(OWN), evaluated: true });
    const allowed = await observeHook(socket, "claude", "PreToolUse", JSON.stringify({ session_id: "ses_synthetic_ok", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }), null, true, true, false, home);
    assert.deepEqual(allowed, { evaluated: true });

    // An external send without approval, from Claude Code and from Antigravity: held, one pending row per session.
    const claudeSend = JSON.stringify({ session_id: "ses_synthetic_send_c", cwd: repo, tool_name: "mcp__synthetic_gmail__send_message", tool_input: { to: "person@example.test", subject: "Status (synthetic)", body: "Synthetic body." } });
    const agSend = JSON.stringify({
      conversation_id: "ses_synthetic_send_a", cwd: repo, tool_name: "call_mcp_tool",
      tool_input: { ServerName: "synthetic_gmail", ToolName: "send_message", Arguments: JSON.stringify({ to: "person@example.test", subject: "Status (synthetic)", body: "Synthetic body." }) },
    });
    const ids: string[] = [];
    for (const [harness, body] of [["claude", claudeSend], ["antigravity", agSend]] as const) {
      const first = await observeHook(socket, harness, "PreToolUse", body, null, true, true, false, home);
      const m = HELD.exec(first?.denial ?? "");
      assert.ok(m, `${harness}: ${JSON.stringify(first)}`);
      assert.equal(first?.evaluated, true);
      const again = await observeHook(socket, harness, "PreToolUse", body, null, true, true, false, home);
      assert.equal(again?.denial, first?.denial, `${harness}: the retry is the same hold`);
      ids.push(m[1]);
    }
    const rows = d.ctx.db.prepare("SELECT action_id, session_id, status FROM external_actions ORDER BY session_id").all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { action_id: ids[1], session_id: "ses_synthetic_send_a", status: "pending_approval" },
      { action_id: ids[0], session_id: "ses_synthetic_send_c", status: "pending_approval" },
    ]);
  } finally {
    await d.close();
  }
});

test("align-d writes the lock mirror when it starts", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const first = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  addBoundary(first.ctx.db, "deny_destructive_shell", {}, "block", "human_cli", Date.now());
  await first.close();
  const file = path.join(base, "sup", "mission-locks.json");
  assert.equal(fs.existsSync(file), false, "a boundary added outside the writers leaves the mirror to the next start");
  const second = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual((JSON.parse(fs.readFileSync(file, "utf8")) as { boundaries: { kind: string }[] }).boundaries.map((b) => b.kind), ["deny_destructive_shell"]);
  } finally {
    await second.close();
  }
});

test("startDaemon sets the guard's verifier to its lock watch's pinned one while it runs, and clears it at close; the watch puts a deleted lock back", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(configuredGuardVerifier(), null, "no verifier before align-d starts");
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  let row: { mode_id: string } | null = null;
  try {
    assert.equal(configuredGuardVerifier(), d.ctx.lockWatch.verifier, "the guard checks proofs with the watch's pinned verifier");
    // A person's lock, then another program deletes it: the running watch puts it back on its next reconcile.
    row = setMode(d.ctx.db, { scope: "session", target_id: "ses_synthetic_daemon", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, Date.now());
    d.ctx.lockWatch.reconcile();
    const other = new DatabaseSync(path.join(base, "sup", "align.db"));
    try {
      other.prepare("DELETE FROM scope_modes WHERE mode_id = ?").run(row.mode_id);
    } finally {
      other.close();
    }
    const r = d.ctx.lockWatch.reconcile();
    assert.ok(r.restored.includes(row.mode_id), JSON.stringify(r));
    assert.ok(d.ctx.db.prepare("SELECT 1 FROM scope_modes WHERE mode_id = ?").get(row.mode_id), "the row is back");
  } finally {
    await d.close();
  }
  assert.equal(configuredGuardVerifier(), null, "cleared when align-d closes");
});

test("align-d gives back the approvals a call took when its answer cannot reach the hook client (the client stopped waiting)", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "relay-refactor");
  fs.mkdirSync(repo);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  // The person's approvals in this test come from the shared fake port, so the guard checks them with the fake verifier.
  setGuardVerifier(fakeVerifier());
  try {
    const socket = d.socketPath!;
    addBoundary(d.ctx.db, "require_approval_external_send", {}, "approve", "human_cli", Date.now());
    const send = (call: string) => JSON.stringify({
      session_id: "ses_synthetic_gone", cwd: repo, tool_name: "mcp__synthetic_gmail__send_message", tool_use_id: call,
      tool_input: { to: "person@example.test", subject: "Status (synthetic)", body: "Synthetic body." },
    });
    const held = await observeHook(socket, "claude", "PreToolUse", send("call_synthetic_gone_1"), null, true, true, false, d.ctx.layout.home);
    const id = HELD.exec(held?.denial ?? "")?.[1];
    assert.ok(id, JSON.stringify(held));
    const row = getAction(d.ctx.db, id) as ActionRow;
    const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: String(row.payload_sha256) }), statement: "Approve the held call?" };
    const proof = await fakeApprovalPort({ now: Date.now }).confirm(req);
    assert.ok(!("refused" in proof));
    const hc = recordConfirmation(d.ctx.db, req, proof, "human_cli", null, fakeVerifier(), Date.now());
    assert.ok(approveActionRow(d.ctx.db, id, String(row.payload_sha256), { confirmation_id: hc, actor: "human_cli", via: null }, Date.now()).ok);
    const state = () => ({ ...(d.ctx.db.prepare("SELECT status, approval_consumed_at, call_id FROM external_actions WHERE action_id = ?").get(id) as object) });
    const before = state();

    // The retry, from a client that sends the whole request and closes its socket at once (its deadline passed).
    const body = send("call_synthetic_gone_2");
    await new Promise<void>((resolve, reject) => {
      const c = net.connect(socket, () => {
        c.end([
          "POST /hook/claude/PreToolUse HTTP/1.1", "host: localhost", "content-type: application/json", "x-align-guardrails: 1",
          `content-length: ${Buffer.byteLength(body)}`, "", body,
        ].join("\r\n"), () => {
          c.destroy();
          resolve();
        });
      });
      c.on("error", reject);
    });
    // align-d checked it and let it through on the approval (the call is on record), then gave the approval back.
    const recorded = () => d.ctx.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE call_id = 'call_synthetic_gone_2'").get() as { n: number };
    for (let i = 0; i < 200 && Number(recorded().n) === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(Number(recorded().n) > 0, true, "align-d took the retry");
    for (let i = 0; i < 50 && (state() as { approval_consumed_at: unknown }).approval_consumed_at !== null; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(state(), before, "unspent, with its call id as before");

    // A client that reads the answer spends it once.
    const ran = await observeHook(socket, "claude", "PreToolUse", send("call_synthetic_gone_3"), null, true, true, false, d.ctx.layout.home);
    assert.deepEqual(ran, { evaluated: true });
    assert.notEqual((state() as { approval_consumed_at: unknown }).approval_consumed_at, null);
  } finally {
    setGuardVerifier(null);
    await d.close();
  }
});

test("a checked call waits longer for align-d while a lock is mirrored in the home it is given; one that times out says align-d answered late", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // The socket is not in the supervision home: the wait follows the home the client names, never the socket's folder
  // (align-d's Windows endpoint is a named pipe, D29).
  const runDir = path.join(base, "run");
  const sup = path.join(base, "sup");
  fs.mkdirSync(runDir);
  fs.mkdirSync(sup);
  const socket = path.join(runDir, "align-d.sock");
  let delay = 250;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => setTimeout(() => {
      if (res.destroyed) return;
      res.setHeader("x-align-evaluated", "1");
      res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
    }, delay));
  });
  await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  fs.chmodSync(socket, 0o600);
  const body = JSON.stringify({ session_id: "ses_synthetic_late", cwd: base, tool_name: "Bash", tool_input: { command: "npm test" } });
  // Which wait a call gets (no wall clock): the locked one only for a checked call with the mirror in the home given.
  assert.equal(observationTimeout(true, sup), OBSERVATION_TIMEOUT_MS, "no mirror yet");
  fs.writeFileSync(path.join(runDir, "mission-locks.json"), "{}", { mode: 0o600 });
  assert.equal(observationTimeout(true, sup), OBSERVATION_TIMEOUT_MS, "a mirror beside the socket is not the home's");
  fs.rmSync(path.join(runDir, "mission-locks.json"));
  fs.writeFileSync(path.join(sup, "mission-locks.json"), "{}", { mode: 0o600 });
  assert.equal(observationTimeout(true, sup), LOCKED_OBSERVATION_TIMEOUT_MS);
  assert.equal(observationTimeout(false, sup), OBSERVATION_TIMEOUT_MS, "a call the client does not ask align-d to check");
  assert.equal(observationTimeout(true, null), OBSERVATION_TIMEOUT_MS, "no home given");
  // No home given: the short wait, so a slow align-d is reported as late (the client then applies the mirror).
  assert.deepEqual(await observeHook(socket, "claude", "PreToolUse", body, null, true, true, false), { late: true });
  // The home given holds the mirror and align-d is slower than the locked wait: late, and only after that wait (a
  // lower bound, which a loaded machine can only lengthen).
  delay = LOCKED_OBSERVATION_TIMEOUT_MS + 500;
  const started = performance.now();
  assert.deepEqual(await observeHook(socket, "claude", "PreToolUse", body, null, true, true, false, sup), { late: true });
  assert.ok(performance.now() - started >= LOCKED_OBSERVATION_TIMEOUT_MS - 5, `waited ${(performance.now() - started).toFixed(0)} ms`);
  // A client that does not read denials is never told it was late.
  assert.equal(await observeHook(socket, "claude", "PreToolUse", body, null, true, false, false, sup), null);
  // What the agent reads: the late text in place of the not-running one, and nothing else changed.
  assert.equal(offlineRefusal(FALLBACK_TEXT, true), LATE_TEXT);
  assert.equal(offlineRefusal(FALLBACK_TEXT, false), FALLBACK_TEXT);
  assert.equal(offlineRefusal(FALLBACK_TEXT, undefined), FALLBACK_TEXT);
  assert.equal(offlineRefusal(CALL_PAUSE_TEXT, true), CALL_PAUSE_TEXT);
  assert.equal(offlineRefusal(null, true), null);
  assert.doesNotMatch(LATE_TEXT, /supervise up/);
  // align-d runs on Windows too (PR 6, over its named pipe), so there is no Windows text: telling the agent to have it
  // started holds on every platform.
  assert.equal(offlineRefusal.length, 2, "offlineRefusal takes no platform");
  assert.match(FALLBACK_TEXT, /supervise up/);
});

// ---- The clients' offline check (align-d not running) ---------------------------------------------------------------

interface Ran { code: number; stdout: string; stderr: string }
function run(script: string, args: string[], payload: unknown, env: NodeJS.ProcessEnv, cwd = PACKAGE, nodeArgs: string[] = []): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, path.join(PACKAGE, script), ...args], { env: mcChildEnv({ ...process.env, ...env }), cwd });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** A supervision home whose mirror holds one boundary against destructive commands, and a work folder beside it. */
function offlineHome(): { root: string; sup: string; repo: string } {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(root, ".align-local");
  fs.mkdirSync(sup, { mode: 0o700 });
  fs.writeFileSync(path.join(sup, "mission-locks.json"), JSON.stringify({
    v: 1, written_at: T, boundaries: [{ kind: "deny_destructive_shell", enforcement: "block" }], modes: [], passes: [], call: { on_a_call: false, since: null },
  }), { mode: 0o600 });
  const repo = path.join(root, "relay-refactor");
  fs.mkdirSync(repo);
  return { root, sup, repo };
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const jsonOut = (r: Ran): Record<string, any> => (r.stdout ? JSON.parse(r.stdout) : {});

test("offline: the workspace hook, the supervision hook (observe and TCP), the adapter hook and the OpenCode plugin deny a push under a live boundary", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The deadline is raised so a loaded test machine does not turn a check into a timeout.
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
  const push = "git push origin feature-x";

  // src/hook.ts (the workspace agent's hook, Claude Code flavor), with no socket in the supervision home.
  for (const [command, denied] of [[push, true], ["npm test", false]] as const) {
    const r = await run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], { session_id: "ses_synthetic_ws", tool_use_id: "call_synthetic_ws", cwd: repo, tool_name: "Bash", tool_input: { command } }, env);
    assert.equal(r.code, 0, r.stderr);
    const decision = jsonOut(r).hookSpecificOutput ?? {};
    if (denied) assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT]);
    else assert.equal(decision.permissionDecision, undefined, command);
  }

  // supervision/hook.ts in observe mode (Antigravity), and its TCP mode with align-d's port closed (Claude Code).
  const ag = await run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", sup], { conversation_id: "ses_synthetic_ag", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: push } }, env);
  assert.deepEqual(jsonOut(ag), { decision: "deny", reason: FALLBACK_TEXT });
  assert.deepEqual(jsonOut(await run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", sup], { conversation_id: "ses_synthetic_ag", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: "npm test" } }, env)), {});
  const port = await closedPort();
  const tcp = await run("src/supervision/hook.ts", ["claude", "PreToolUse"], { session_id: "ses_synthetic_tcp", cwd: repo, tool_name: "Bash", tool_input: { command: push } }, { ...env, ALIGN_HOME: sup, ALIGN_PORT: String(port) });
  assert.equal(tcp.code, 2, tcp.stderr);
  assert.equal(jsonOut(tcp).hookSpecificOutput?.permissionDecisionReason, FALLBACK_TEXT);
  const tcpOk = await run("src/supervision/hook.ts", ["claude", "PreToolUse"], { session_id: "ses_synthetic_tcp", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, { ...env, ALIGN_HOME: sup, ALIGN_PORT: String(port) });
  assert.equal(tcpOk.code, 0, tcpOk.stderr);

  // The adapter hook (align supervise adapter-hook) of a custom adapter.
  fs.mkdirSync(path.join(sup, "adapters"), { mode: 0o700 });
  fs.writeFileSync(path.join(sup, "adapters", "synthetic.json"), JSON.stringify({
    id: "synthetic-adapter",
    hooks: { events: { Before: "pre_tool", After: "post_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const adapter = (command: string) => run("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Before"], { run: { id: "ses_synthetic_adapter" }, call: { id: "call_synthetic_a", name: "Bash", args: { command } } }, env, repo);
  const a = await adapter(push);
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(jsonOut(a), { decision: "deny", deny: true, reason: FALLBACK_TEXT });
  assert.deepEqual(jsonOut(await adapter("npm test")), {});

  // The OpenCode plugin denies by throwing.
  const hooks = await createObservationPlugin(sup)({ client: {}, directory: repo });
  const before = hooks["tool.execute.before"];
  await assert.rejects(before({ tool: "bash", sessionID: "ses_synthetic_oc", callID: "c1" }, { args: { command: push } }), (err: Error) => err.message === FALLBACK_TEXT);
  await before({ tool: "bash", sessionID: "ses_synthetic_oc", callID: "c2" }, { args: { command: "npm test" } });
});

test("offline on an unsupported Node: the workspace hook still applies the locks align-d mirrors; without a mirror or v3 it loads neither check", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // test/fixtures/hook-paths.mjs reports Node 22 to the hook (ALIGN_TEST_HOOK_PATH=unsupported), so it takes its
  // old-Node path, where it does nothing else.
  const env = {
    HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000",
    ALIGN_TEST_HOOK_PATH: "unsupported", ALIGN_ALLOW_UNSUPPORTED_NODE: "",
  };
  const nodeArgs = ["--import", path.join(PACKAGE, "test", "fixtures", "hook-paths.mjs")];
  const call = (command: string) => run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], {
    session_id: "ses_synthetic_old_node", tool_use_id: "call_synthetic_old_node", cwd: repo, tool_name: "Bash", tool_input: { command },
  }, env, PACKAGE, nodeArgs);
  const pushed = await call("git push origin feature-x");
  assert.equal(pushed.code, 0, pushed.stderr);
  const decision = jsonOut(pushed).hookSpecificOutput ?? {};
  assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT]);
  const local = await call("npm test");
  assert.equal(local.code, 0, local.stderr);
  assert.equal((jsonOut(local).hookSpecificOutput ?? {}).permissionDecision, undefined);
  // Without a mirror (align-d removes it when nothing is live) the same push runs, and the hook, on this Node or a
  // supported one, loads neither the offline lock check nor the v3 gate (v3 was never turned on here).
  fs.rmSync(path.join(sup, "mission-locks.json"));
  const loaded = path.join(root, "loaded.txt");
  const record = [
    "--import",
    "data:text/javascript,import { registerHooks } from 'node:module'; import fs from 'node:fs'; const seen = [];"
      + " registerHooks({ load(u, c, n) { seen.push(u); return n(u, c); } });"
      + " process.on('exit', () => fs.writeFileSync(process.env.ALIGN_TEST_LOADED, seen.join('\\n')));",
  ];
  for (const old of [true, false]) {
    const r = await run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], {
      session_id: "ses_synthetic_old_node", tool_use_id: "call_synthetic_old_node", cwd: repo, tool_name: "Bash", tool_input: { command: "git push origin feature-x" },
    }, { ...env, ALIGN_TEST_LOADED: loaded, ...(old ? {} : { ALIGN_TEST_HOOK_PATH: "" }) }, PACKAGE, [...record, ...(old ? nodeArgs : [])]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((jsonOut(r).hookSpecificOutput ?? {}).permissionDecision, undefined);
    const urls = fs.readFileSync(loaded, "utf8").split("\n");
    assert.ok(urls.some((u) => u.endsWith("/src/hook.ts")), "the recorder saw the hook load");
    for (const name of ["/supervision/mission-lock.ts", "/supervision/v3/gate-local.ts", "/supervision/v3/gate.ts"]) {
      assert.equal(urls.some((u) => u.endsWith(name)), false, `${name} loaded (old Node: ${old})`);
    }
  }
});

test("offline: a check that will not load under a live lock refuses the call; with no mirror nothing is loaded and the call runs", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
  // A module the offline check needs fails to load, as after a partial upgrade or with a file another program holds:
  // the check module itself, or one engine module it loads once it found a live lock.
  const failing = (suffix: string) => [
    "--import",
    `data:text/javascript,import { registerHooks } from 'node:module'; registerHooks({ load(u, c, n) { if (u.endsWith(${JSON.stringify(suffix)})) throw new Error('synthetic load failure'); return n(u, c); } });`,
  ];
  const call = (nodeArgs: string[]) => run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], {
    session_id: "ses_synthetic_load", tool_use_id: "call_synthetic_load", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" },
  }, env, PACKAGE, nodeArgs);
  // A local command the boundary allows runs when the check loads.
  const ok = await call([]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal((jsonOut(ok).hookSpecificOutput ?? {}).permissionDecision, undefined);
  for (const suffix of ["/supervision/mission-lock.ts", "/engine/network-heavy.ts"]) {
    const r = await call(failing(suffix));
    assert.equal(r.code, 0, r.stderr);
    const decision = jsonOut(r).hookSpecificOutput ?? {};
    assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT], suffix);
  }
  // The supervision hook (Antigravity observe path, and its TCP path with align-d's port closed) follows the same rule:
  // the check module that will not load under a live lock refuses the call rather than letting it through.
  const port = await closedPort();
  const observe = (nodeArgs: string[]) => run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", sup], {
    conversation_id: "ses_synthetic_ag_load", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: "git push origin feature-x" },
  }, env, PACKAGE, nodeArgs);
  const tcp = (nodeArgs: string[]) => run("src/supervision/hook.ts", ["claude", "PreToolUse"], {
    session_id: "ses_synthetic_tcp_load", cwd: repo, tool_name: "Bash", tool_input: { command: "git push origin feature-x" },
  }, { ...env, ALIGN_HOME: sup, ALIGN_PORT: String(port) }, PACKAGE, nodeArgs);
  for (const suffix of ["/supervision/mission-lock.ts", "/engine/network-heavy.ts"]) {
    assert.deepEqual(jsonOut(await observe(failing(suffix))), { decision: "deny", reason: FALLBACK_TEXT }, `observe: ${suffix}`);
    const t2 = await tcp(failing(suffix));
    assert.equal(t2.code, 2, `tcp: ${suffix}: ${t2.stderr}`);
    assert.equal(jsonOut(t2).hookSpecificOutput?.permissionDecisionReason, FALLBACK_TEXT, `tcp: ${suffix}`);
  }
  // No mirror: nothing is live, the check is never loaded, and the call runs.
  fs.rmSync(path.join(sup, "mission-locks.json"));
  const free = await call(failing("/supervision/mission-lock.ts"));
  assert.equal(free.code, 0, free.stderr);
  assert.equal((jsonOut(free).hookSpecificOutput ?? {}).permissionDecision, undefined);
  assert.deepEqual(jsonOut(await observe(failing("/supervision/mission-lock.ts"))), {});
  const tcpFree = await tcp(failing("/supervision/mission-lock.ts"));
  assert.equal(tcpFree.code, 0, tcpFree.stderr);
});

// ---- A slow or stalled align-d while a lock is mirrored (B4.6 PR 3 row: never let through unchecked) ----------------

/**
 * What a synthetic align-d answers on its private socket: nothing ("stall"), or after `ms` its own checked answer:
 * a deny, or an allow (an empty answer with exit code 0), both with the x-align-evaluated header.
 */
type Answer = "stall" | { ms: number; verdict: "allow" | "deny" };
const SLOW_DENY = "Synthetic align-d deny (slow).";
/** Past the hook's own 300 ms deadline and the 75 ms unlocked wait, well inside the 1 s locked wait. */
const SLOW_MS = 400;

/** A private socket at `socket` standing in for align-d; closed, with every connection, when the test ends. */
async function syntheticAlignD(t: { after(fn: () => unknown): void }, socket: string, answer: () => Answer): Promise<void> {
  const open = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    const a = answer();
    if (a === "stall") return;
    req.on("end", () => setTimeout(() => {
      if (res.destroyed) return;
      res.setHeader("x-align-evaluated", "1");
      if (a.verdict === "allow") return void res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
      const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: SLOW_DENY } };
      res.end(JSON.stringify({ stdout: JSON.stringify(deny), stderr: SLOW_DENY, exit_code: 2 }));
    }, a.ms));
  });
  server.on("connection", (c: net.Socket) => {
    open.add(c);
    c.on("close", () => open.delete(c));
  });
  await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
  fs.chmodSync(socket, 0o600);
  t.after(() => {
    for (const c of open) c.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
}

test("a stalled or slow align-d under a live lock: the workspace hook with its own 300 ms deadline refuses the call instead of letting it run", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let answer: Answer = "stall";
  await syntheticAlignD(t, path.join(sup, "supervise.sock"), () => answer);
  // The deadline installed hooks run with (no ALIGN_HOOK_DEADLINE_MS).
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "" };
  const push = () => run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], {
    session_id: "ses_synthetic_slow", tool_use_id: "call_synthetic_slow", cwd: repo, tool_name: "Bash", tool_input: { command: "git push origin feature-x" },
  }, env);
  const refusal = (r: Ran): string => {
    assert.equal(r.code, 0, r.stderr);
    const decision = jsonOut(r).hookSpecificOutput ?? {};
    assert.equal(decision.permissionDecision, "deny", `let through: ${JSON.stringify(r)}`);
    return String(decision.permissionDecisionReason);
  };
  // align-d takes the call and never answers: refused with the late text, after the locked wait (not the 300 ms one).
  const started = Date.now();
  assert.equal(refusal(await push()), LATE_TEXT);
  const waited = Date.now() - started;
  assert.ok(waited >= LOCKED_OBSERVATION_TIMEOUT_MS - 100, `refused after ${waited} ms, before the locked wait ended`);
  // align-d answers its own deny after 400 ms, past the 300 ms deadline: its deny reaches the agent (on a machine too
  // loaded to read it within the locked wait, the late refusal does). Either way the push does not run.
  answer = { ms: SLOW_MS, verdict: "deny" };
  assert.ok([SLOW_DENY, LATE_TEXT].includes(refusal(await push())));
  // align-d lets the push run after 400 ms (it checked the boundary itself): the hook honors that, so the push runs.
  answer = { ms: SLOW_MS, verdict: "allow" };
  const allowed = await push();
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal((jsonOut(allowed).hookSpecificOutput ?? {}).permissionDecision, undefined, `refused: ${allowed.stdout}`);
});

test("a slow align-d under a live lock: the supervision hook, the adapter hook and the OpenCode plugin wait the locked wait and honor its allow", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The mirror's boundary makes the offline check refuse a push, so a client that gave up after the 75 ms unlocked wait
  // (no lockHome passed to observeHook) would refuse it with the late text instead of running it.
  await syntheticAlignD(t, path.join(sup, "supervise.sock"), () => ({ ms: SLOW_MS, verdict: "allow" }));
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1" };
  const push = "git push origin feature-x";
  fs.mkdirSync(path.join(sup, "adapters"), { mode: 0o700 });
  fs.writeFileSync(path.join(sup, "adapters", "synthetic.json"), JSON.stringify({
    id: "synthetic-adapter",
    hooks: { events: { Before: "pre_tool", After: "post_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const hooks = await createObservationPlugin(sup)({ client: {}, directory: repo });
  const [observe, adapter] = await Promise.all([
    run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", sup], { conversation_id: "ses_synthetic_ag_slow", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: push } }, env),
    run("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Before"], { run: { id: "ses_synthetic_adapter_slow" }, call: { id: "call_synthetic_as", name: "Bash", args: { command: push } } }, env, repo),
    hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_synthetic_oc_slow", callID: "c_slow" }, { args: { command: push } }),
  ]);
  assert.deepEqual(jsonOut(observe), {}, observe.stderr);
  assert.equal(adapter.code, 0, adapter.stderr);
  assert.deepEqual(jsonOut(adapter), {});
});

test("a tool call without a session id is not marked checked by align-d, so the hook's own lock check refuses it under a lock", posixOnly, async (t) => {
  // Under /tmp so the socket path fits the macOS sun_path limit.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = fakeWorktreeRepo("relay-nosession", "main", base);
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    const home = d.ctx.layout.home;
    const now = Date.now();
    setMode(d.ctx.db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
    writeLockMirror(d.ctx.db, home, fakeVerifier(), now);
    const socket = d.socketPath!;
    const edit = { cwd: repo.main, tool_name: "Edit", tool_input: { file_path: path.join(repo.main, "src", "a.ts"), old_string: "a", new_string: "b" } };
    const named = await post(socket, "/hook/claude/PreToolUse", { ...edit, session_id: "ses_synthetic_named" }, { "x-align-guardrails": "1" });
    assert.equal(named.headers["x-align-evaluated"], "1");
    assert.equal((named.body as { exit_code: number }).exit_code, 2, "align-d refuses it");
    const unnamed = await post(socket, "/hook/claude/PreToolUse", edit, { "x-align-guardrails": "1" });
    assert.equal(unnamed.status, 200);
    assert.equal(unnamed.headers["x-align-evaluated"], undefined, "not checked, so not marked checked");
    assert.equal(await observeHook(socket, "claude", "PreToolUse", JSON.stringify(edit), null, true, true, false, home), null);
    // The hook client then runs its offline check, which refuses the edit (the repository lock is mirrored).
    assert.equal(await localMissionDenial(home, "claude", edit), FALLBACK_TEXT);
    const env = { HOME: base, ALIGN_HOME: path.join(base, ".align"), ALIGN_SUPERVISION_HOME: home, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
    const r = await run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], { ...edit, tool_use_id: "call_synthetic_unnamed" }, env);
    assert.equal(r.code, 0, r.stderr);
    const decision = jsonOut(r).hookSpecificOutput ?? {};
    assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT], `let through: ${r.stdout}`);
    // handleHook says what it checked: a PreToolUse the guard ran on, any other event it read; nothing without a session.
    const { db, home: h2 } = tmpDb();
    const input = (body: Record<string, unknown>, event = "PreToolUse") => parseHookInput("claude", event, { cwd: repo.main, tool_name: "Bash", tool_input: { command: "npm test" }, ...body }, new Map())!;
    const sinkOf = (inp: HookInput, enforceMission: boolean) => {
      const sink = { taken: [] as string[], evaluated: false };
      handleHook(db, h2, inp, T, true, null, false, true, enforceMission, { sink });
      return sink.evaluated;
    };
    assert.equal(sinkOf(input({ session_id: "ses_synthetic_sink" }), true), true);
    assert.equal(sinkOf(input({ session_id: "ses_synthetic_sink" }), false), false);
    assert.equal(sinkOf(input({}), true), false);
    assert.equal(sinkOf(input({ session_id: "ses_synthetic_sink", prompt: "x" }, "UserPromptSubmit"), true), true);
  } finally {
    await d.close();
  }
});

test("the workspace hook finds the lock mirror where the CLI writes it when HOME is unset (Windows): the user profile folder", posixOnly, async (t) => {
  const { root, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // No HOME (a coding app started natively on Windows), USERPROFILE set: the CLI puts the mirror in <profile>/.align-local.
  const env = { HOME: "", USERPROFILE: root, ALIGN_SUPERVISION_HOME: undefined, ALIGN_HOME: path.join(root, ".align"), ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
  const r = await run("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], {
    session_id: "ses_synthetic_profile", tool_use_id: "call_synthetic_profile", cwd: repo, tool_name: "Bash", tool_input: { command: "git push origin feature-x" },
  }, env, root);
  assert.equal(r.code, 0, r.stderr);
  const decision = jsonOut(r).hookSpecificOutput ?? {};
  assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT], r.stdout);
});

test("a hook deadline that passes before the call was read refuses a PreToolUse while a lock is mirrored, and still fails open when none is", posixOnly, async (t) => {
  const { root, sup } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The harness has not sent the call yet when the hook's own deadline (300 ms, as installed) passes: a stalled machine.
  const env = mcChildEnv({ ...process.env, HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "" });
  const unread = () => new Promise<Ran>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, "src/hook.ts"), "claude", "PreToolUse", "--post-tool-use"], { env, cwd: PACKAGE });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
  const locked = await unread();
  const decision = jsonOut(locked).hookSpecificOutput ?? {};
  assert.deepEqual([decision.permissionDecision, decision.permissionDecisionReason], ["deny", FALLBACK_TEXT], JSON.stringify(locked));
  // A mirror nobody rewrote after its last lock ended (live_until passed): nothing is live, so the deadline fails open.
  const ended = Date.now() - 60_000;
  fs.writeFileSync(path.join(sup, "mission-locks.json"), JSON.stringify({
    live_until: ended, v: 1, written_at: ended - 60_000, boundaries: [{ kind: "deny_destructive_shell", enforcement: "block", expires_at: ended }], modes: [], passes: [], call: { on_a_call: false, since: null },
  }), { mode: 0o600 });
  const stale = await unread();
  assert.equal(stale.code, 0, stale.stderr);
  assert.equal((jsonOut(stale).hookSpecificOutput ?? {}).permissionDecision, undefined, stale.stdout);
  // No mirror (nothing live): the deadline fails open, as it always has.
  fs.rmSync(path.join(sup, "mission-locks.json"));
  const open = await unread();
  assert.equal(open.code, 0, open.stderr);
  assert.equal((jsonOut(open).hookSpecificOutput ?? {}).permissionDecision, undefined, open.stdout);
});

test("a stalled align-d under a live lock: the supervision hook (observe and TCP), the adapter hook and the OpenCode plugin refuse with the late text", posixOnly, async (t) => {
  const { root, sup, repo } = offlineHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await syntheticAlignD(t, path.join(sup, "supervise.sock"), () => "stall");
  // A TCP align-d (the supervision hook's TCP mode) that takes the request and never answers.
  const open = new Set<net.Socket>();
  const tcpServer = net.createServer((c) => {
    open.add(c);
    c.on("error", () => undefined);
    c.on("close", () => open.delete(c));
  });
  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    for (const c of open) c.destroy();
    return new Promise<void>((resolve) => tcpServer.close(() => resolve()));
  });
  const port = (tcpServer.address() as net.AddressInfo).port;
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1" };
  const push = "git push origin feature-x";
  fs.mkdirSync(path.join(sup, "adapters"), { mode: 0o700 });
  fs.writeFileSync(path.join(sup, "adapters", "synthetic.json"), JSON.stringify({
    id: "synthetic-adapter",
    hooks: { events: { Before: "pre_tool", After: "post_tool" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const hooks = await createObservationPlugin(sup)({ client: {}, directory: repo });
  const [observe, tcp, adapter] = await Promise.all([
    run("src/supervision/hook.ts", ["antigravity", "PreToolUse", "--observe", sup], { conversation_id: "ses_synthetic_ag_late", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: push } }, env),
    run("src/supervision/hook.ts", ["claude", "PreToolUse"], { session_id: "ses_synthetic_tcp_late", cwd: repo, tool_name: "Bash", tool_input: { command: push } },
      { ...env, ALIGN_HOME: sup, ALIGN_PORT: String(port), ALIGN_HOOK_TIMEOUT_MS: "300" }),
    run("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Before"], { run: { id: "ses_synthetic_adapter_late" }, call: { id: "call_synthetic_al", name: "Bash", args: { command: push } } }, env, repo),
    assert.rejects(hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_synthetic_oc_late", callID: "c_late" }, { args: { command: push } }), (err: Error) => err.message === LATE_TEXT),
  ]);
  assert.deepEqual(jsonOut(observe), { decision: "deny", reason: LATE_TEXT }, observe.stderr);
  assert.equal(tcp.code, 2, tcp.stderr);
  assert.equal(jsonOut(tcp).hookSpecificOutput?.permissionDecisionReason, LATE_TEXT);
  assert.equal(adapter.code, 0, adapter.stderr);
  assert.deepEqual(jsonOut(adapter), { decision: "deny", deny: true, reason: LATE_TEXT });
});

test("the OpenCode plugin finds its Align home from its own file URL on Windows (drive letter, a space) and on POSIX", () => {
  // URL.pathname would give "/C:/Users/Sample%20User/.align", which is no Windows path.
  assert.equal(alignHomeFromPluginUrl("file:///C:/Users/Sample%20User/.align/bin/current/opencode-plugin.js", "win32"), "C:\\Users\\Sample User\\.align");
  assert.equal(alignHomeFromPluginUrl("file:///D:/Profiles/sample/.align/bin/current/supervision/opencode-plugin.js", "win32"), "D:\\Profiles\\sample\\.align");
  assert.equal(alignHomeFromPluginUrl("file:///Users/sample%20user/.align/bin/current/supervision/opencode-plugin.js", "darwin"), "/Users/sample user/.align");
  assert.equal(alignHomeFromPluginUrl("file:///home/sample/.align/bin/current/opencode-plugin.js", "linux"), "/home/sample/.align");
  // Anywhere else (a source checkout, a test run), or a URL that is no file: null, so the default home is used.
  assert.equal(alignHomeFromPluginUrl("file:///home/sample/src/supervision/opencode-plugin.ts", "linux"), null);
  assert.equal(alignHomeFromPluginUrl("https://example.test/bin/current/opencode-plugin.js", "linux"), null);
});
