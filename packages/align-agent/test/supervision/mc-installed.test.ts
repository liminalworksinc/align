// The Proof Gate and file leases as installed hooks reach them (PR 4 tasks 5 and 6, B4.2, B4.3 step 8 and the B4.6 PR 4
// row). For the Proof Gate: a private-socket align-d answers a
// Stop with reply.mission.stop_continue only for a client that sends x-align-mission: 1, its hold takes the stop slot
// over a stop_gate offer, and every client (src/hook.ts for the hot adapters, the Antigravity observe hook, the adapter
// hook and the OpenCode plugin) turns stop_continue into the output it gives a stop_gate offer. For leases: a Cursor edit
// of another lane's leased file comes back as reply.denial with no steering offer beside it. Every repo, mission,
// session, command and message here is SYNTHETIC (ses_synthetic_* sessions, relay-refactor, temporary folders under
// /tmp/align-mc-*); the hook processes started here get a temporary HOME, and nothing reaches a host.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/supervision/db/open.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { handleHook, parseHookInput, releaseHeldStop, type HookSink } from "../../src/supervision/hooks/handler.ts";
import { setVerifyCmd, syncProofGateFlag } from "../../src/supervision/engine/verify-gate.ts";
import { PROOF_GATE_FLAG, proofGateArmed } from "../../src/supervision/lock-refusal.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { createObservationPlugin } from "../../src/supervision/opencode-plugin.ts";
import { MISSION_STOP_MAX_CHARS, MISSION_STOP_TIMEOUT_MS, OBSERVATION_TIMEOUT_MS, observeHook, observationTimeout } from "../../src/supervision/workspace-hook.ts";
import { layout, localId } from "../../src/shared/layout.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { seedMission, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const PACKAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const posixOnly = { skip: process.platform === "win32" ? "private sockets and file modes need POSIX" : false };
const CHECK = "./scripts/check.sh";

/** POST over the private socket and wait for the whole answer (unlike observeHook, which gives up after its wait). */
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A temporary root under /tmp (the macOS sun_path limit) with a work folder beside the supervision home. */
function tempRoot(t: { after(fn: () => unknown): void }): { root: string; repo: string } {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "relay-refactor");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  return { root, repo };
}

test("installed: a private-socket align-d returns the Proof Gate's hold as mission.stop_continue only when asked, and the hold wins the stop slot", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const d = await startDaemon({ home: path.join(root, "sup"), workers: false, privateSocket: true, wake: null, steering: true });
  try {
    const home = d.ctx.layout.home;
    const socket = d.socketPath!;
    const db = d.ctx.db;
    // The session's mission has a check command the person chose.
    const mission_id = String(seedMission(db, { repo_root: repo, verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" }).mission_id);
    // Seeded straight into the ledger: the gate flag the stop hooks read, as setVerifyCmd or align-d's start leaves it.
    assert.equal(syncProofGateFlag(db, home), true);
    assert.equal(proofGateArmed(home), true);
    const sid = "ses_synthetic_installed";
    seedSession(db, { session_id: sid, mission_id, repo_root: repo, cwd: repo, started_at: Date.now(), last_active_at: Date.now() });
    // A code edit, then a failing run of the check, both reported through the hook route as Claude Code sends them.
    const edit = { session_id: sid, cwd: repo, tool_name: "Edit", tool_use_id: "toolu_synthetic_edit", tool_input: { file_path: path.join(repo, "src", "relay.ts"), old_string: "a", new_string: "b" }, tool_response: {} };
    assert.equal((await post(socket, "/hook/claude/PostToolUse", edit)).status, 200);
    await pause(5);
    const output = "relay spec\n1 failing\nAssertionError: synthetic";
    const check = { session_id: sid, cwd: repo, tool_name: "Bash", tool_use_id: "toolu_synthetic_check", tool_input: { command: CHECK }, tool_response: { stdout: output, stderr: "", exit_code: 1 } };
    assert.equal((await post(socket, "/hook/claude/PostToolUse", check)).status, 200);
    const row = db.prepare("SELECT status, is_verify, verify_tail FROM exec_events WHERE call_id = 'toolu_synthetic_check'").get() as { status: string; is_verify: number; verify_tail: string };
    assert.deepEqual({ ...row }, { status: "error", is_verify: 1, verify_tail: output });
    const retries = () => (db.prepare("SELECT proof_gate_retries AS n FROM sessions WHERE session_id = ?").get(sid) as { n: number }).n;

    // A supervisor's stop_gate message is waiting for this session.
    const queued = steer(db, { target: { session_id: sid }, mode: "stop_gate", message: "Synthetic: summarize the relay change.", force: true }).messages[0];
    const messageStatus = () => (db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(queued.message_id) as { status: string }).status;
    // A first stop of the turn (a stop_gate offer can go with it) and a stop after a stop hook continued the turn.
    const stop = JSON.stringify({ session_id: sid, cwd: repo });
    const continued = JSON.stringify({ session_id: sid, cwd: repo, stop_hook_active: true });

    // Asked for (x-align-mission: 1, with steering too): the hold, and no offer, even though a stop_gate message waits.
    const held = await observeHook(socket, "claude", "Stop", stop, null, true, false, true, home, true);
    assert.ok(held?.mission, JSON.stringify(held));
    assert.equal(held.offer, undefined, "the gate's hold takes the stop slot");
    assert.equal(held.evaluated, true);
    assert.match(held.mission.stop_continue, /^Align: `\.\/scripts\/check\.sh` failed at \d\d:\d\d after your last edit\. Last lines:\n<untrusted-text source="check-output">relay spec\n1 failing\nAssertionError: synthetic<\/untrusted-text>\n/);
    assert.match(held.mission.stop_continue, /Fix it and run `\.\/scripts\/check\.sh` again before you stop\. \(check 1 of 3\)$/);
    assert.equal(retries(), 1);
    assert.equal(messageStatus(), "pending");
    // Over the raw route: align-d itself sends no offer with the hold (so it reserves none), not only the client
    // preferring the hold.
    const raw = await post(socket, "/hook/claude/Stop", JSON.parse(stop), { "x-align-mission": "1", "x-align-steering": "1" });
    assert.equal(raw.body.stdout, "");
    assert.equal(raw.body.offer, undefined, "no offer goes with the hold");
    assert.match(raw.body.mission.stop_continue, /\(check 2 of 3\)$/);
    assert.equal(retries(), 2);
    // A stop right after a continuation is held too: the gate counts its own bounces.
    const again = await post(socket, "/hook/claude/Stop", JSON.parse(continued), { "x-align-mission": "1" });
    assert.match(again.body.mission.stop_continue, /\(check 3 of 3\)$/);
    assert.equal(retries(), 3);

    // Not asked for: no hold comes back and the gate does not run (no bounce is spent); the stop_gate offer comes back.
    assert.equal(await observeHook(socket, "claude", "Stop", stop, null, true, false, false, home), null);
    const offered = await observeHook(socket, "claude", "Stop", stop, null, true, false, true, home);
    assert.equal(offered?.mission, undefined);
    assert.equal(offered?.offer?.mode, "stop_gate");
    assert.match(offered?.offer?.text ?? "", /Synthetic: summarize the relay change\.$/);
    assert.equal(retries(), 3);

    // A passing run after the edit: the gate lets the stop through, so nothing comes back as a hold.
    await pause(5);
    const passing = { ...check, tool_use_id: "toolu_synthetic_check_2", tool_response: { stdout: "12 passing", stderr: "", exit_code: 0 } };
    assert.equal((await post(socket, "/hook/claude/PostToolUse", passing)).status, 200);
    const after = await observeHook(socket, "claude", "Stop", stop, null, true, false, false, home, true);
    assert.deepEqual(after, { evaluated: true }, "a passing check holds nothing");
    assert.equal(retries(), 0, "a pass resets the counter");
  } finally {
    await d.close();
  }
});

test("installed: a held stop whose answer never reaches the hook client (it stopped waiting) is taken back: no bounce is spent and the session is idle", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const d = await startDaemon({ home: path.join(root, "sup"), workers: false, privateSocket: true, wake: null });
  try {
    const home = d.ctx.layout.home;
    const socket = d.socketPath!;
    const db = d.ctx.db;
    const mission_id = String(seedMission(db, { repo_root: repo, verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" }).mission_id);
    assert.equal(syncProofGateFlag(db, home), true);
    const sid = "ses_synthetic_lost_stop";
    seedSession(db, { session_id: sid, mission_id, repo_root: repo, cwd: repo, started_at: Date.now(), last_active_at: Date.now() });
    // A code edit and no run of the check: a stop is held ("missing").
    const edit = { session_id: sid, cwd: repo, tool_name: "Edit", tool_use_id: "toolu_synthetic_lost_edit", tool_input: { file_path: path.join(repo, "src", "relay.ts"), old_string: "a", new_string: "b" }, tool_response: {} };
    assert.equal((await post(socket, "/hook/claude/PostToolUse", edit)).status, 200);
    const gate = () => ({ ...(db.prepare("SELECT status, proof_gate_retries, proof_gate_state FROM sessions WHERE session_id = ?").get(sid) as object) }) as { status: string; proof_gate_retries: number; proof_gate_state: string | null };
    assert.deepEqual(gate(), { status: "active", proof_gate_retries: 0, proof_gate_state: null });

    // A stop from a client that sends the whole request and closes its socket at once (its wait ran out while align-d
    // was busy): the client lets the stop through, so the model never sees the bounce.
    const body = JSON.stringify({ session_id: sid, cwd: repo });
    await new Promise<void>((resolve, reject) => {
      const c = net.connect(socket, () => {
        c.end([
          "POST /hook/claude/Stop HTTP/1.1", "host: localhost", "content-type: application/json", "x-align-mission: 1",
          `content-length: ${Buffer.byteLength(body)}`, "", body,
        ].join("\r\n"), () => {
          c.destroy();
          resolve();
        });
      });
      c.on("error", reject);
    });
    // align-d ran the gate on it (the stop is on record as handled once the session reads idle), then took the hold back.
    for (let i = 0; i < 200 && gate().status !== "idle"; i++) await pause(10);
    assert.deepEqual(gate(), { status: "idle", proof_gate_retries: 0, proof_gate_state: null }, "no bounce spent, and the session waits at its prompt");

    // A client that reads the answer gets the first bounce of the sequence, and the session is not idle while it works.
    db.prepare("UPDATE sessions SET status = 'active', idle_since = NULL WHERE session_id = ?").run(sid);
    const held = await post(socket, "/hook/claude/Stop", JSON.parse(body), { "x-align-mission": "1" });
    assert.match(held.body.mission.stop_continue, /\(check 1 of 3\)$/);
    assert.deepEqual(gate(), { status: "active", proof_gate_retries: 1, proof_gate_state: "bounced" });
  } finally {
    await d.close();
  }
});

test("releaseHeldStop takes a hold back only while the gate columns still read as the hold left them", () => {
  const { db } = tmpDb();
  const repo = "/synthetic/relay-refactor";
  const mission_id = String(seedMission(db, { repo_root: repo, verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" }).mission_id);
  const sid = "ses_synthetic_release";
  const now = Date.now();
  seedSession(db, { session_id: sid, mission_id, repo_root: repo, cwd: repo, started_at: now, last_active_at: now });
  const edit = parseHookInput("claude", "PostToolUse", { session_id: sid, cwd: repo, tool_name: "Edit", tool_use_id: "toolu_synthetic_rel_edit", tool_input: { file_path: `${repo}/src/relay.ts`, old_string: "a", new_string: "b" }, tool_response: {} })!;
  handleHook(db, null, edit, now, true);
  const stopAt = (at: number) => {
    const sink: HookSink = { taken: [], evaluated: false };
    handleHook(db, null, parseHookInput("claude", "Stop", { session_id: sid, cwd: repo })!, at, true, null, false, false, false, { sink, readsMission: true });
    return sink.held!;
  };
  const first = stopAt(now + 1_000);
  assert.deepEqual([first.before.retries, first.after.retries, first.after.state], [0, 1, "bounced"]);
  // The answer reached the client; a second stop is held too (check 2 of 3). Its answer is lost: only that one is undone.
  const second = stopAt(now + 2_000);
  assert.equal(releaseHeldStop(db, second), true);
  const row = () => ({ ...(db.prepare("SELECT status, idle_since, proof_gate_retries, proof_gate_state FROM sessions WHERE session_id = ?").get(sid) as object) });
  assert.deepEqual(row(), { status: "idle", idle_since: now + 2_000, proof_gate_retries: 1, proof_gate_state: "bounced" });
  // A prompt came between the hold and the undo (it reset the counter): nothing is written.
  db.prepare("UPDATE sessions SET status = 'active', idle_since = NULL WHERE session_id = ?").run(sid);
  const third = stopAt(now + 3_000);
  handleHook(db, null, parseHookInput("claude", "UserPromptSubmit", { session_id: sid, cwd: repo, prompt: "Synthetic: go on." })!, now + 4_000, true);
  assert.equal(releaseHeldStop(db, third), false);
  assert.deepEqual(row(), { status: "active", idle_since: null, proof_gate_retries: 0, proof_gate_state: null });
});

test("installed: the TCP test daemon prints the hold through the supervision hook's TCP path", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const d = await startDaemon({ home: path.join(root, "tcp-home"), port: 0, workers: false, wake: null });
  try {
    const db = d.ctx.db;
    const mission_id = String(seedMission(db, { repo_root: repo, verify_cmd: CHECK, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" }).mission_id);
    seedSession(db, { session_id: "ses_synthetic_tcp_gate", mission_id, repo_root: repo, cwd: repo, started_at: Date.now(), last_active_at: Date.now() });
    const env = { HOME: root, ALIGN_HOME: path.join(root, "tcp-home"), ALIGN_PORT: String(d.port), ALIGN_NO_AUTOSTART: "1" };
    const edit = { session_id: "ses_synthetic_tcp_gate", cwd: repo, tool_name: "Edit", tool_use_id: "toolu_synthetic_tcp_edit", tool_input: { file_path: path.join(repo, "src", "relay.ts"), old_string: "a", new_string: "b" }, tool_response: {} };
    assert.equal((await runNode("src/supervision/hook.ts", ["claude", "PostToolUse"], edit, env)).code, 0);
    const r = await runNode("src/supervision/hook.ts", ["claude", "Stop"], { session_id: "ses_synthetic_tcp_gate", cwd: repo, stop_hook_active: true }, env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      decision: "block",
      reason: "Align: you changed code after the last passing `./scripts/check.sh`. Run `./scripts/check.sh` and fix any failures before you stop. (check 1 of 3)",
    });
  } finally {
    await d.close();
  }
});

test("observationTimeout: a stop that reads the gate waits MISSION_STOP_TIMEOUT_MS only while some mission has a check command; other calls keep their waits", () => {
  assert.equal(MISSION_STOP_TIMEOUT_MS, 1_000);
  assert.equal(observationTimeout(false, null, true), MISSION_STOP_TIMEOUT_MS, "no home to read: the gate may hold");
  assert.equal(observationTimeout(false, null), OBSERVATION_TIMEOUT_MS);
  assert.equal(observationTimeout(false, null, false), OBSERVATION_TIMEOUT_MS);
  // A supervision home where no mission has a check command: the stop keeps the 75 ms wait (it still asks).
  const { db } = tmpDb();
  const home = tmpDir("align-mc-gate-flag-");
  assert.equal(proofGateArmed(home), false);
  assert.equal(observationTimeout(false, home, true), OBSERVATION_TIMEOUT_MS);
  // setVerifyCmd arms it next to the ledger file; align-d's start syncs it either way.
  const ledger = openDb(path.join(home, "align.db"));
  const mission_id = String(seedMission(ledger, { title: "relay-flag" }).mission_id);
  assert.deepEqual(setVerifyCmd(ledger, mission_id, "npm test", "agent_mcp", null, Date.now()), { ok: true });
  assert.equal(proofGateArmed(home), true);
  assert.equal(observationTimeout(false, home, true), MISSION_STOP_TIMEOUT_MS);
  assert.equal(observationTimeout(false, home, false), OBSERVATION_TIMEOUT_MS, "only a stop waits for the gate");
  assert.equal(syncProofGateFlag(db, home), true, "a ledger with no check command");
  assert.equal(proofGateArmed(home), false);
  assert.equal(syncProofGateFlag(ledger, home), true);
  assert.equal(proofGateArmed(home), true);
  ledger.close();
});

// ---- Each client's mapping of stop_continue ------------------------------------------------------------------------

interface Ran { code: number; stdout: string; stderr: string }
function runNode(script: string, args: string[], payload: unknown, env: NodeJS.ProcessEnv, cwd = PACKAGE): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE, script), ...args], { env: mcChildEnv({ ...process.env, ...env }), cwd });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

const HOLD = "Align: you changed code after the last passing `npm test`. Run `npm test` and fix any failures before you stop. (check 1 of 3)";
const OFFER = { token: "0f0e0d0c-0b0a-4908-8706-050403020100", mode: "stop_gate", text: "Synthetic stop_gate offer that must lose to the hold." };

interface Seen { path: string; mission: string | undefined; steering: string | undefined }

/**
 * A synthetic align-d on the private socket: a hook request with x-align-mission: 1 gets the hold AND a stop_gate offer
 * (the real align-d never sends both; a client must still prefer the hold and never acknowledge the offer), one
 * without it gets a plain empty answer. Records every request and acknowledgement. `delayMs` holds each hook answer
 * back that long.
 */
async function recordingAlignD(t: { after(fn: () => unknown): void }, socket: string, delayMs = 0): Promise<{ seen: Seen[]; acks: string[] }> {
  const seen: Seen[] = [];
  const acks: string[] = [];
  const open = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.startsWith("/steering/ack/")) {
        acks.push(url);
        return void res.end("{}");
      }
      const mission = req.headers["x-align-mission"] as string | undefined;
      seen.push({ path: url, mission, steering: req.headers["x-align-steering"] as string | undefined });
      const body = { stdout: "", stderr: "", exit_code: 0, ...(mission === "1" ? { mission: { stop_continue: HOLD }, offer: OFFER } : {}) };
      setTimeout(() => {
        if (res.destroyed) return;
        res.setHeader("x-align-evaluated", "1");
        res.end(JSON.stringify(body));
      }, delayMs);
    });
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
  return { seen, acks };
}

/** A supervision home in `root`; `armed` (default) with the Proof Gate flag a mission's check command leaves in it. */
function supHome(root: string, armed = true): string {
  const sup = path.join(root, ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  if (armed) fs.writeFileSync(path.join(sup, PROOF_GATE_FLAG), "", { mode: 0o600 });
  return sup;
}

test("clients: src/hook.ts maps stop_continue to each hot adapter's continue output, even when a stop hook already continued the turn", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const sup = supHome(root);
  const { seen, acks } = await recordingAlignD(t, path.join(sup, "supervise.sock"));
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "5000" };
  const cases: [string, string, Record<string, unknown>, unknown][] = [
    ["claude", "Stop", { session_id: "ses_synthetic_c", cwd: repo, stop_hook_active: true }, { decision: "block", reason: HOLD }],
    ["codex", "Stop", { session_id: "ses_synthetic_x", cwd: repo, stop_hook_active: true }, { decision: "block", reason: HOLD }],
    ["antigravity", "Stop", { conversation_id: "ses_synthetic_ag", cwd: repo }, { decision: "continue", reason: HOLD }],
    ["cursor", "stop", { conversation_id: "ses_synthetic_cur", cwd: repo, loop_count: 1 }, { followup_message: HOLD }],
    ["gemini", "AfterAgent", { session_id: "ses_synthetic_gem", cwd: repo }, { decision: "deny", reason: HOLD }],
  ];
  for (const [harness, event, payload, expected] of cases) {
    const args = [harness, event, ...(harness === "claude" ? ["--post-tool-use"] : [])];
    const r = await runNode("src/hook.ts", args, payload, env);
    assert.equal(r.code, 0, `${harness}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), expected, `${harness} ${event}`);
    const last = seen.at(-1);
    assert.equal(last?.mission, "1", `${harness}: the stop asks for the gate's answer`);
  }
  // A tool call does not ask for it.
  const tool = await runNode("src/hook.ts", ["claude", "PreToolUse", "--post-tool-use"], { session_id: "ses_synthetic_c", tool_use_id: "call_synthetic_pre", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, env);
  assert.equal(tool.code, 0, tool.stderr);
  assert.equal(seen.at(-1)?.mission, undefined);
  // A session its Align workspace stopped is not asked to keep working: the stop does not ask, so no bounce is spent.
  const latch = layout.latch(env.ALIGN_HOME, localId("claude-code", "ses_synthetic_stopped"));
  fs.mkdirSync(path.dirname(latch), { recursive: true });
  fs.writeFileSync(latch, JSON.stringify({ stopped: true, seq: 1, directive_id: "synthetic" }));
  const before = seen.length;
  const stopped = await runNode("src/hook.ts", ["claude", "Stop", "--post-tool-use"], { session_id: "ses_synthetic_stopped", cwd: repo }, env);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(stopped.stdout, "", "the stop goes through");
  assert.equal(seen.length, before + 1, "the stop is still reported");
  assert.deepEqual(seen.at(-1), { path: "/hook/claude/Stop", mission: undefined, steering: undefined }, "a stopped session's stop does not ask for the gate");
  assert.deepEqual(acks, [], "the offer that came with the hold was never acknowledged");
});

test("clients: a held stop of exactly MISSION_STOP_MAX_CHARS (9,500) reaches the agent; one character more is dropped (R1-42)", posixOnly, async (t) => {
  const { root } = tempRoot(t);
  const sup = supHome(root);
  const socket = path.join(sup, "supervise.sock");
  let text = "";
  const open = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("x-align-evaluated", "1");
      res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0, mission: { stop_continue: text } }));
    });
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
  assert.equal(MISSION_STOP_MAX_CHARS, 9_500);
  const stop = JSON.stringify({ session_id: "ses_synthetic_stop_cap", cwd: root });
  const ask = () => observeHook(socket, "claude", "Stop", stop, null, true, false, false, sup, true);
  // Multi-byte characters: the limit counts characters, and 9,500 of them still fit the 64 KB reply cap.
  text = `Align: ${"\u00e9".repeat(MISSION_STOP_MAX_CHARS - 7)}`;
  assert.equal(text.length, MISSION_STOP_MAX_CHARS);
  assert.deepEqual((await ask())?.mission, { stop_continue: text });
  text = `${text}x`;
  assert.equal((await ask())?.mission, undefined, "a text over the limit is not used");
  text = "";
  assert.equal((await ask())?.mission, undefined, "an empty text is not used");
});

test("clients: a slow align-d still gets its hold to the agent past the workspace hook's own 300 ms deadline", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const sup = supHome(root);
  // Past the hook's own 300 ms deadline and the 75 ms unlocked wait, inside the stop's MISSION_STOP_TIMEOUT_MS.
  const { seen } = await recordingAlignD(t, path.join(sup, "supervise.sock"), 400);
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "" };
  const started = Date.now();
  const r = await runNode("src/hook.ts", ["claude", "Stop", "--post-tool-use"], { session_id: "ses_synthetic_slow", cwd: repo }, env);
  const elapsed = Date.now() - started;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(seen.at(-1)?.mission, "1", "the stop asked for the gate's answer");
  if (r.stdout) assert.deepEqual(JSON.parse(r.stdout), { decision: "block", reason: HOLD });
  else {
    // On a machine too loaded to read it within the stop's wait, the stop goes through (it never hangs the turn). That
    // is only so after the whole wait: a hook that gave up at its own 300 ms deadline ends well before it.
    assert.ok(elapsed >= MISSION_STOP_TIMEOUT_MS, `the stop went through after ${elapsed} ms, before its ${MISSION_STOP_TIMEOUT_MS} ms wait ended`);
    t.diagnostic(`the hold arrived after the stop's wait on this machine (${elapsed} ms); the stop went through`);
  }
});

test("clients: where no mission has a check command, a slow align-d costs a stop only the 75 ms wait; the stop still asks and goes through", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const sup = supHome(root, false);
  // Well past the 75 ms wait: a client that waited for the gate would get the hold.
  const { seen } = await recordingAlignD(t, path.join(sup, "supervise.sock"), 700);
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1", ALIGN_HOOK_DEADLINE_MS: "" };
  const r = await runNode("src/hook.ts", ["claude", "Stop", "--post-tool-use"], { session_id: "ses_synthetic_unarmed", cwd: repo }, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(seen.at(-1)?.mission, "1", "the stop still asked for the gate's answer");
  assert.equal(r.stdout, "", "it did not wait for the late answer");
  const ag = await runNode("src/supervision/hook.ts", ["antigravity", "Stop", "--observe", sup], { conversation_id: "ses_synthetic_ag_unarmed", cwd: repo }, env);
  assert.equal(ag.code, 0, ag.stderr);
  assert.ok(!ag.stdout.includes(HOLD), ag.stdout);
});

test("clients: the Antigravity observe hook, the adapter hook and the OpenCode plugin continue a held stop as they would a stop_gate offer", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const sup = supHome(root);
  const { seen, acks } = await recordingAlignD(t, path.join(sup, "supervise.sock"));
  const env = { HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_NO_AUTOSTART: "1" };

  // supervision/hook.ts, Antigravity's --observe install path.
  const ag = await runNode("src/supervision/hook.ts", ["antigravity", "Stop", "--observe", sup], { conversation_id: "ses_synthetic_ag_obs", cwd: repo }, env);
  assert.equal(ag.code, 0, ag.stderr);
  assert.deepEqual(JSON.parse(ag.stdout), { decision: "continue", reason: HOLD });
  assert.equal(seen.at(-1)?.mission, "1");

  // The adapter hook of a custom adapter whose Done event is a stop.
  fs.mkdirSync(path.join(sup, "adapters"), { mode: 0o700 });
  fs.writeFileSync(path.join(sup, "adapters", "synthetic.json"), JSON.stringify({
    id: "synthetic-adapter",
    hooks: { events: { Before: "pre_tool", After: "post_tool", Done: "stop" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const adapter = await runNode("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Done"], { run: { id: "ses_synthetic_adapter_stop" } }, env, repo);
  assert.equal(adapter.code, 0, adapter.stderr);
  assert.deepEqual(JSON.parse(adapter.stdout), { decision: "continue", wake_prompt: HOLD, reason: HOLD });
  assert.equal(seen.at(-1)?.mission, "1");
  const before = await runNode("src/cli.ts", ["supervise", "adapter-hook", "synthetic-adapter", "Before"], { run: { id: "ses_synthetic_adapter_stop" }, call: { id: "call_synthetic_b", name: "Bash", args: { command: "npm test" } } }, env, repo);
  assert.equal(before.code, 0, before.stderr);
  assert.equal(seen.at(-1)?.mission, undefined, "a tool call does not ask for it");

  // The OpenCode plugin: the hold is sent with promptAsync on every idle, the second one right after a continuation
  // too, and with no local server address (the steering path's canContinue is false).
  const prompts: unknown[] = [];
  const client = {
    session: {
      messages: async () => ({ data: [] }),
      promptAsync: async (args: unknown) => {
        prompts.push(args);
        return { response: { ok: true } };
      },
    },
  };
  const hooks = await createObservationPlugin(sup)({ client, directory: repo });
  const idle = { event: { type: "session.idle", properties: { sessionID: "ses_synthetic_oc_stop" } } };
  await hooks.event(idle);
  await hooks.event(idle);
  assert.equal(prompts.length, 2, "both idles were held and continued");
  for (const p of prompts) assert.deepEqual((p as { body: unknown }).body, { parts: [{ type: "text", text: HOLD }] });
  const idles = seen.filter((s) => s.path.startsWith("/hook/opencode/Idle"));
  assert.equal(idles.length, 2);
  assert.ok(idles.every((s) => s.mission === "1"));
  // An OpenCode with no promptAsync cannot be sent a continuation, so its idle does not ask (no bounce is spent).
  const older = await createObservationPlugin(sup)({ client: { session: { messages: async () => ({ data: [] }) } }, directory: repo });
  await older.event({ event: { type: "session.idle", properties: { sessionID: "ses_synthetic_oc_old" } } });
  const allIdles = seen.filter((s) => s.path.startsWith("/hook/opencode/Idle"));
  assert.equal(allIdles.length, idles.length + 1, "the idle is still reported");
  assert.equal(allIdles.at(-1)?.mission, undefined);
  assert.deepEqual(acks, [], "no offer was acknowledged");
});

test("installed: a Cursor edit of another lane's leased file comes back from a private-socket align-d as reply.denial, with no steering offer beside it", posixOnly, async (t) => {
  const { root, repo } = tempRoot(t);
  const d = await startDaemon({ home: path.join(root, "sup"), workers: false, privateSocket: true, wake: null, steering: true });
  try {
    const home = d.ctx.layout.home;
    const socket = d.socketPath!;
    const db = d.ctx.db;
    const now = Date.now();
    const mission_id = String(seedMission(db, { repo_root: repo }).mission_id);
    // Lane relay-a of this repository leases src/relay/**: its row as createLane writes it (the lease check reads no git).
    const lane: Record<string, string | number | null> = {
      lane_id: "ln_relay-a", mission_id, repo_root: repo, worktree_path: `${repo}.worktrees/relay-a`, git_branch: "lane/relay-a", base_branch: "main",
      port_start: 24100, port_end: 24109, leased_globs_json: JSON.stringify(["src/relay/**"]), owner_session_id: "ses_synthetic_lane_owner",
      owner_harness: "claude-code", status: "active", created_at: now, updated_at: now,
    };
    const cols = Object.keys(lane);
    db.prepare(`INSERT INTO lanes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => lane[c]));
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM scope_modes").get() as { n: number }).n), 0, "no lock is live");
    // A Cursor session in the main checkout, with a message waiting that Cursor takes at a PreToolUse.
    const sid = "ses_synthetic_cursor_main";
    seedSession(db, { session_id: sid, harness: "cursor", mission_id, repo_root: repo, cwd: repo, started_at: now, last_active_at: now });
    const queued = steer(db, { target: { session_id: sid }, mode: "mid_turn_interrupt", message: "Synthetic: read the relay spec first.", force: true }).messages[0];
    const messageStatus = () => (db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(queued.message_id) as { status: string }).status;
    const before = messageStatus();
    const B7 = "File `src/relay/a.ts` is leased by lane `ln_relay-a` (Claude Code). Work on your leased files or request handoff.";
    const edit = (file: string, gen: string) => ({ conversation_id: sid, cwd: repo, tool_name: "edit_file", tool_input: { target_file: path.join(repo, file), code_edit: "b" }, generation_id: gen });
    const headers = { "x-align-guardrails": "1", "x-align-steering": "1" };

    // The raw reply: Cursor's deny shape, checked here, and no offer.
    const raw = await post(socket, "/hook/cursor/preToolUse", edit("src/relay/a.ts", "gen_synthetic_lease_1"), headers);
    assert.equal(raw.status, 200);
    assert.equal(raw.headers["x-align-evaluated"], "1");
    assert.equal(raw.body.offer, undefined, "no steering offer beside a denial");
    const parsed = JSON.parse(raw.body.stdout) as { permission: string; agent_message: string };
    assert.equal(parsed.permission, "deny");
    assert.equal(parsed.agent_message, B7);
    // Through the client: the denial alone.
    const reply = await observeHook(socket, "cursor", "preToolUse", JSON.stringify(edit("src/relay/a.ts", "gen_synthetic_lease_2")), null, true, true, true, home);
    assert.deepEqual(reply, { denial: B7, evaluated: true });
    assert.equal(messageStatus(), before, "the waiting message was neither offered nor delivered");
    const denied = db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id").all(sid).map((r) => ({ ...r }));
    assert.deepEqual(denied, [{ status: "denied", error_summary: "file lease" }, { status: "denied", error_summary: "file lease" }]);
    // Control: an edit outside the lease runs, and the waiting message comes with it as the offer.
    const free = await post(socket, "/hook/cursor/preToolUse", edit("src/ui/b.ts", "gen_synthetic_free"), headers);
    assert.equal(free.status, 200);
    assert.notEqual(JSON.parse(free.body.stdout || "{}").permission, "deny");
    assert.equal(free.body.offer?.mode, "mid_turn_interrupt");
    assert.match(free.body.offer?.text ?? "", /Synthetic: read the relay spec first\.$/);
  } finally {
    await d.close();
  }
});
