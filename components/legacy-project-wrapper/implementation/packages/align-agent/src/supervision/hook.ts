#!/usr/bin/env node
// Static hook entry point: `node ~/.align/bin/current/hook.js <harness> <Event>`. Every harness config points at this
// one path, so upgrading Align never edits a hook config (Codex re-requires trust for any edited hooks.json).
//
// Forwards stdin to align-d and prints what it returns. If align-d is unreachable the hook fails open, except that a
// pause latch mirrored to ~/.align/latches still denies tool calls and prompts (fail closed).
// Imports only Node built-ins so it starts fast.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { localPauseReason } from "./pause.ts";

const [harness = "", event = "", mode, observationHome] = process.argv.slice(2);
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

function post(body: Buffer): Promise<{ stdout?: string; stderr?: string; exit_code?: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: `/hook/${encodeURIComponent(harness)}/${encodeURIComponent(event)}${process.env.ALIGN_LEGACY_HOOK === "1" ? "?legacy=1" : ""}`, method: "POST", headers: { "content-type": "application/json", "content-length": body.length }, timeout: TIMEOUT },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error(`status ${res.statusCode}`);
            resolve(JSON.parse(text));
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

function failClosed(reason: string): never {
  const msg = `Align: this session is paused by the supervisor (${reason}). Do not retry; wait for it to be resumed.`;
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
  const socketPath = path.join(observationHome, "supervise.sock");
  const sessionId = sessionOf(body);
  let paused = localPauseReason(observationHome, sessionId);
  let reply;
  try {
    const { observeHook, acknowledgeSteering } = await import("./workspace-hook.ts");
    const preTool = event === "PreToolUse";
    const steerable = preTool || event === "PreInvocation" || event === "Stop";
    reply = await observeHook(socketPath, harness, event, body.length ? body.toString("utf8") : "{}", paused ? "pause" : null, true, preTool, steerable && !paused);
    if (reply?.offer) confirm = acknowledgeSteering.bind(null, socketPath, reply.offer.token);
  } catch {
    /* The agent keeps working if its collector is down. */
  }
  paused ||= localPauseReason(observationHome, sessionId);
  const preTool = event === "PreToolUse";
  const offer = !paused && reply?.offer && reply.offer.text.length <= 9000 ? reply.offer : null;
  const reason = paused || reply?.denial || (preTool && offer?.mode === "mid_turn_interrupt" ? offer.text : null);
  if (preTool && reason) output = { decision: "deny", reason };
  const context = paused || (offer?.mode !== "stop_gate" ? offer?.text : null);
  if (event === "PreInvocation" && context) output = { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  if (event === "Stop" && offer?.mode === "stop_gate") output = { decision: "continue", reason: offer.text };
  try {
    const data = JSON.stringify(output);
    if (fs.writeSync(1, data) === Buffer.byteLength(data) && offer && Object.keys(output).length) await confirm?.();
  } catch {
    /* Receipt stays pending if the hook could not write the response. */
  }
  process.exit(0);
}
try {
  const out = await post(body.length ? body : Buffer.from("{}"));
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exit(Number.isInteger(out.exit_code) ? (out.exit_code as number) : 0);
} catch {
  const reason = FAIL_CLOSED_EVENTS.has(event.toLowerCase()) ? pausedReason(sessionOf(body)) : null;
  if (reason) failClosed(reason);
  // Logging and advice fail open: the agent keeps working without Align.
  if (harness === "antigravity") process.stdout.write("{}");
  process.exit(0);
}
