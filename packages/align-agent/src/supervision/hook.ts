#!/usr/bin/env node
// Static hook entry point: `node ~/.align/bin/current/hook.js <harness> <Event>`. Every harness config points at this
// one path, so upgrading Align never edits a hook config (Codex re-requires trust for any edited hooks.json).
//
// Forwards stdin to align-d and prints what it returns. If align-d is unreachable the hook fails open, except that a
// pause latch mirrored to ~/.align/latches still denies tool calls and prompts (fail closed), the v3 gate, which
// is decided in this process, still stops the few tool calls it is about, and the locks align-d mirrors to
// mission-locks.json still stop what they stop (mission-lock.ts, loaded only for a tool call align-d did not check).
// Imports only Node built-ins and the small pause and lock-refusal readers so it starts fast. The gate's own modules
// are loaded for a tool call only, and only once v3 has a directory in this Align home.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { sendEnvHeader } from "./engine/send-env.ts";
import { UNCHECKED_BLOCK_RULE, blockRuleMayApply, blockRuleWaitMs } from "./block-rules.ts";
import { inputFolders } from "./call-places.ts";
import { FALLBACK_TEXT, lockMirrorPresent, offlineRefusal } from "./lock-refusal.ts";
import { missedWhat, noteMissed } from "./missed-calls.ts";
import { localPauseReason } from "./pause.ts";
import { ipcEndpoint } from "./platform/ipc.ts";
import { guardOn, noteGuard } from "./step-guard/setting.ts";
import { gateArmed } from "./v3/armed.ts";

const [harness = "", event = "", mode, observationHome] = process.argv.slice(2);
const DEADLINE_MS = Number(process.env.ALIGN_HOOK_DEADLINE_MS || 300);
const startedAt = performance.now();
const PORT = Number(process.env.ALIGN_PORT) || 4199;
const TIMEOUT = Number(process.env.ALIGN_HOOK_TIMEOUT_MS) || 2500;
// ALIGN_HOME, else the home this installed hook lives in (<home>/bin/current/hook.js), else ~/.align.
const SELF = /^(.*)[\\/]bin[\\/]current[\\/]hook\.js$/.exec(process.argv[1] ?? "");
const HOME = process.env.ALIGN_HOME || (SELF ? SELF[1] : path.join(process.env.HOME || os.homedir(), ".align"));

function readStdin(): Promise<Buffer> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve(Buffer.alloc(0));
    const chunks: Buffer[] = [];
    const t = setTimeout(() => resolve(Buffer.concat(chunks)), 2000);
    process.stdin.on("data", (c) => chunks.push(c as Buffer));
    process.stdin.on("end", () => {
      clearTimeout(t);
      resolve(Buffer.concat(chunks));
    });
    process.stdin.on("error", () => resolve(Buffer.concat(chunks)));
  });
}

function post(body: Buffer, gated = false): Promise<{ stdout?: string; stderr?: string; exit_code?: number; evaluated?: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: `/hook/${encodeURIComponent(harness)}/${encodeURIComponent(event)}${process.env.ALIGN_LEGACY_HOOK === "1" ? "?legacy=1" : ""}`, method: "POST", headers: { ...(gated ? { "x-align-v3-gate": "1" } : {}), ...sendEnvHeader(process.env), "content-type": "application/json", "content-length": body.length }, timeout: TIMEOUT },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error(`status ${res.statusCode}`);
            const out = JSON.parse(text);
            resolve(out && typeof out === "object" ? { ...out, evaluated: res.headers["x-align-evaluated"] === "1" } : out);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

function sessionOf(body: Buffer): string | null {
  try {
    const j = JSON.parse(body.toString("utf8"));
    for (const k of ["session_id", "sessionId", "conversation_id", "conversationId", "sessionID"]) if (typeof j[k] === "string" && j[k]) return j[k];
  } catch {
    /* not JSON */
  }
  return null;
}

function foldersOf(body: Buffer): string[] {
  try {
    return inputFolders(JSON.parse(body.toString("utf8")));
  } catch {
    return [];
  }
}

function pausedReason(session: string | null): string | null {
  if (!session) return null;
  const f = path.join(HOME, "latches", `${crypto.createHash("sha256").update(session).digest("hex").slice(0, 32)}.json`);
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    return typeof j.reason === "string" && j.reason ? j.reason : "paused";
  } catch {
    return null;
  }
}

/**
 * What the mirrored locks say about a tool call align-d did not check (B4.6 PR 3 row), or null. Loads the check only
 * when the mirror holds a lock (lockMirrorPresent, as src/hook.ts offlineLockDenial). A check that will not load then
 * (a missing or locked file after a partial upgrade) refuses the call: a call it could not check under a live lock is
 * not let through.
 */
async function offlineLock(home: string, input: Buffer, late = false): Promise<string | null> {
  if (event.toLowerCase() !== "pretooluse" || !input.length) return null;
  if (!lockMirrorPresent(home)) return null;
  try {
    const { localMissionDenial } = await import("./mission-lock.ts");
    return offlineRefusal(await localMissionDenial(home, harness, input.toString("utf8")), late);
  } catch {
    return offlineRefusal(FALLBACK_TEXT, late);
  }
}

/** The v3 gate's answer for this tool call, decided here. Null for any other event, and when it has nothing to do. */
async function gateReason(home: string, input: Buffer): Promise<string | null> {
  if (event.toLowerCase() !== "pretooluse" || !input.length || !gateArmed(home)) return null;
  try {
    const { localGate } = await import("./v3/gate-local.ts");
    return localGate(home, input.toString("utf8"), process.cwd());
  } catch {
    return null; // a gate that cannot be loaded stops nothing
  }
}

/** The step guard's refusal of this Antigravity call, or null; its modules load only while it is on, and a fault lets the call go on. */
async function riskyStep(home: string, input: Buffer): Promise<string | null> {
  if (!guardOn(home)) return null;
  try {
    const [{ ANTIGRAVITY_HOT }, { guardEvent }] = await Promise.all([import("../adapters/hot.ts"), import("./step-guard/hook.ts")]);
    const c = ANTIGRAVITY_HOT.parseHookPayload(event, JSON.parse(input.toString("utf8")), process.cwd());
    return c && await guardEvent(home, c, true);
  } catch {
    noteGuard(home, { app: "antigravity", v: "error" });
    return null;
  }
}

function failClosed(reason: string): never {
  deny(`Align: this session is paused by the supervisor (${reason}). Do not retry; wait for it to be resumed.`);
}

/** Refuse this tool call or prompt in the words the harness reads. */
function deny(msg: string): never {
  const ev = event.toLowerCase();
  if (harness === "claude" || harness === "codex") {
    if (ev === "pretooluse") {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: msg } }));
      process.stderr.write(msg);
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ decision: "block", reason: msg }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ decision: "deny", deny: true, reason: msg }));
  process.exit(0);
}

const FAIL_CLOSED_EVENTS = new Set(["pretooluse", "userpromptsubmit"]);
const body = await readStdin();
if (mode === "--observe" && harness === "antigravity" && observationHome) {
  let output: Record<string, unknown> = {};
  let confirm: (() => Promise<void>) | undefined;
  // The socket on macOS and Linux, the salted pipe on Windows (the D40 proof runs when observeHook connects).
  const socketPath = ipcEndpoint(observationHome);
  const sessionId = sessionOf(body);
  let paused = localPauseReason(observationHome, sessionId);
  // Decided before the collector is asked anything, so it holds when the collector is down or slow.
  const gate = await gateReason(observationHome, body);
  const preTool = event === "PreToolUse";
  const risky = paused || gate ? null : await riskyStep(observationHome, body);
  // The service gets its whole wait, whatever the step guard took.
  const checksFrom = guardOn(observationHome) ? performance.now() : startedAt;
  const mustCheck = preTool && !paused && !gate && !risky && blockRuleMayApply(observationHome, sessionId, () => foldersOf(body));
  let reply;
  let taken: boolean | null = null;
  try {
    const { observeHook, acknowledgeSteering } = await import("./workspace-hook.ts");
    const steerable = preTool || event === "PreInvocation" || event === "Stop";
    // Every Stop asks for the Proof Gate's answer (B4.6 PR 4 row); align-d holds only a main agent's stop.
    reply = await observeHook(socketPath, harness, event, body.length ? body.toString("utf8") : "{}", paused ? "pause" : gate ? "gate" : risky ? "workspace" : null, true, preTool, steerable && !paused && !gate && !risky, observationHome, event === "Stop",
      mustCheck ? blockRuleWaitMs(DEADLINE_MS, performance.now() - checksFrom) : undefined, (t) => (taken = t));
    if (reply?.offer) confirm = acknowledgeSteering.bind(null, socketPath, reply.offer.token);
  } catch {
    /* The agent keeps working if its collector is down, unless a block rule was left unchecked. */
  }
  if (!taken) noteMissed(observationHome, { app: harness, what: missedWhat(event === "PostToolUse" ? "post_tool" : event === "Stop" ? "stop" : null, true), session: sessionId, cwd: foldersOf(body)[0], unsent: taken === false });
  paused ||= localPauseReason(observationHome, sessionId);
  const unchecked = mustCheck && !reply?.checked ? UNCHECKED_BLOCK_RULE : null;
  // align-d did not answer, or did not check the call: the mirrored locks decide.
  const locked = preTool && !paused && !gate && !risky && !reply?.denial && !reply?.evaluated ? await offlineLock(observationHome, body, reply?.late === true) : null;
  // The Proof Gate held the stop: continue the turn with its text, as a stop_gate offer would (never for a paused session).
  const stopContinue = event === "Stop" && !paused ? reply?.mission?.stop_continue ?? null : null;
  const offer = !paused && !gate && !risky && !unchecked && !locked && !stopContinue && reply?.offer && reply.offer.text.length <= 9000 ? reply.offer : null;
  const reason = paused || gate || risky || reply?.denial || unchecked || locked || (preTool && offer?.mode === "mid_turn_interrupt" ? offer.text : null);
  if (preTool && reason) output = { decision: "deny", reason };
  const context = paused || (offer?.mode !== "stop_gate" ? offer?.text : null);
  if (event === "PreInvocation" && context) output = { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  if (event === "Stop" && offer?.mode === "stop_gate") output = { decision: "continue", reason: offer.text };
  if (stopContinue) output = { decision: "continue", reason: stopContinue };
  try {
    const data = JSON.stringify(output);
    if (fs.writeSync(1, data) === Buffer.byteLength(data) && offer && Object.keys(output).length) await confirm?.();
  } catch {
    /* Receipt stays pending if the hook could not write the response. */
  }
  process.exit(0);
}
// Decided here, so it holds while align-d is down. align-d is still told, so the call is on record as denied.
const gate = await gateReason(HOME, body);
if (gate) {
  await post(body, true).catch(() => undefined);
  deny(gate);
}
let reply: Awaited<ReturnType<typeof post>> | null = null;
// align-d took the call but did not answer within TIMEOUT (it is running): the offline refusal says so.
let late = false;
try {
  reply = await post(body.length ? body : Buffer.from("{}"));
} catch (err) {
  reply = null;
  late = (err as Error)?.message === "timeout";
}
if (reply) {
  // A reply that did not check the call (an older align-d) leaves it to the mirrored locks, unless it denied already.
  const deniedHere = reply.exit_code === 2 || /"(?:decision|permissionDecision|permission)"\s*:\s*"deny"/.test(reply.stdout ?? "");
  const locked = !reply.evaluated && !deniedHere ? await offlineLock(HOME, body) : null;
  if (locked) deny(locked);
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exit(Number.isInteger(reply.exit_code) ? (reply.exit_code as number) : 0);
} else {
  const reason = FAIL_CLOSED_EVENTS.has(event.toLowerCase()) ? pausedReason(sessionOf(body)) : null;
  if (reason) failClosed(reason);
  const locked = await offlineLock(HOME, body, late);
  if (locked) deny(locked);
  // Logging and advice fail open: the agent keeps working without Align.
  if (harness === "antigravity") process.stdout.write("{}");
  process.exit(0);
}
