// OpenCode plugin runtime (~/.align/bin/current/opencode-plugin.js). `align install --opencode` writes a one-line
// ~/.config/opencode/plugins/align.ts that re-exports this file, so upgrades never touch OpenCode's config folder.
//
// - tool.execute.before: the v3 gate (decided in this process), guardrails, pause latch and supervisor interrupts
//   (throwing denies the call)
// - tool.execute.after: records the outcome
// - experimental.chat.system.transform: captures the exact system prompt and appends pending steering
// - event session.idle: forwards per-step token usage from client.session.messages() and wakes the idle session with
//   any stop_gate / next_turn message via client.session.prompt()
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeWakeUrl } from "./endpoint.ts";
import { localPauseReason } from "./pause.ts";
import { gateArmed } from "./v3/armed.ts";
import { gateCall } from "./v3/gate-local.ts";
import { acknowledgeSteering, observeHook, type SteeringOffer } from "./workspace-hook.ts";

const PORT = Number(process.env.ALIGN_PORT) || 4199;
const SELF = /^(.*)[\\/]bin[\\/]current[\\/]opencode-plugin\.js$/.exec(new URL(import.meta.url).pathname);
const HOME = process.env.ALIGN_HOME || (SELF ? SELF[1] : path.join(process.env.HOME || os.homedir(), ".align"));

async function legacyCall(event: string, body: unknown, _steering = false, gated = false): Promise<any | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/hook/opencode/${event}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(gated ? { "x-align-v3-gate": "1" } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { stdout?: string };
    return j.stdout ? JSON.parse(j.stdout) : {};
  } catch {
    return null;
  }
}

function paused(session: string): boolean {
  try {
    return fs.existsSync(path.join(HOME, "latches", `${crypto.createHash("sha256").update(session).digest("hex").slice(0, 32)}.json`));
  } catch {
    return false;
  }
}

interface PluginContext {
  client: any;
  directory: string;
  serverUrl?: URL | string;
}

function pluginHooks({ client, directory, serverUrl }: PluginContext, observationHome?: string) {
  const socketPath = observationHome ? path.join(observationHome, "supervise.sock") : null;
  /** The Align home whose v3 directory this plugin guards: the one its daemon serves. */
  const gateHome = observationHome ?? HOME;
  const call = socketPath && observationHome ? async (event: string, body: { session_id: string } & Record<string, unknown>, steering = false, gated = false) => {
    let paused = localPauseReason(observationHome, body.session_id);
    let reply;
    try {
      reply = await observeHook(socketPath, "opencode", event, JSON.stringify(body), paused ? "pause" : gated ? "gate" : null, true, event === "PreToolUse", steering && !paused && !gated);
    } catch {
      /* The agent keeps working if its collector is down. */
    }
    paused ||= localPauseReason(observationHome, body.session_id);
    if (paused) {
      if (event === "PreToolUse") return { decision: "deny", reason: paused };
      if (event === "SystemTransform") return { append_system: [paused] };
      return null;
    }
    if (reply?.denial) return { decision: "deny", reason: reply.denial };
    if (reply?.offer) return { offer: reply.offer };
    return null;
  } : legacyCall;
  // Lets align-d wake this session when it is idle (POST /session/<id>/prompt_async on this local server).
  const localUrl = safeWakeUrl(serverUrl ? String(serverUrl) : undefined);
  const server_url = localUrl ?? (observationHome ? "unavailable" : undefined);
  const canContinue = !!socketPath && !!localUrl && typeof client.session?.promptAsync === "function";
  const idleInFlight = new Set<string>();
  const skipStopGate = new Set<string>();
  const args = new Map<string, unknown>();
  async function confirm(offer: SteeringOffer): Promise<void> {
    if (!socketPath) return;
    try {
      await acknowledgeSteering(socketPath, offer.token);
    } catch {
      /* A lost receipt leaves the message eligible for another hook. */
    }
  }
  return {
    "tool.execute.before": async (input: { tool: string; sessionID: string; callID: string }, output: { args: unknown }) => {
      const body = { session_id: input.sessionID, tool_name: input.tool, tool_input: output.args, call_id: input.callID, cwd: directory };
      // The v3 gate is decided here, so it holds while align-d is down. align-d is told, so the call is on record.
      const gate = gateArmed(gateHome) ? gateCall(gateHome, { tool_name: input.tool, tool_input: output.args, cwd: directory }) : null;
      if (gate) {
        await call("PreToolUse", body, false, true).catch(() => null);
        throw new Error(gate);
      }
      args.set(input.callID, output.args);
      if (args.size > 500) args.delete(args.keys().next().value as string);
      const r = await call("PreToolUse", body, true);
      if (r === null) {
        if (!observationHome && paused(input.sessionID)) throw new Error("Align: this session is paused by the supervisor. Wait for it to be resumed.");
        return;
      }
      if (r.deny || r.decision === "deny") {
        args.delete(input.callID);
        throw new Error(r.reason ?? "Denied by Align");
      }
      if (socketPath && r.offer?.mode === "mid_turn_interrupt") {
        args.delete(input.callID);
        await confirm(r.offer);
        throw new Error(r.offer.text);
      }
    },
    "tool.execute.after": async (input: { tool: string; sessionID: string; callID: string }, output: { title?: string; output?: string; metadata?: unknown }) => {
      const a = args.get(input.callID);
      args.delete(input.callID);
      await call("PostToolUse", { session_id: input.sessionID, tool_name: input.tool, tool_input: a, call_id: input.callID, cwd: directory, tool_response: { output: output?.output, metadata: output?.metadata } });
    },
    "experimental.chat.system.transform": async (input: { sessionID?: string }, output: { system: string[] }) => {
      if (!input?.sessionID) return;
      const r = await call("SystemTransform", { session_id: input.sessionID, cwd: directory, system: output.system, server_url }, true);
      if (r?.append_system?.length) output.system.push(...r.append_system);
      if (socketPath && r?.offer && r.offer.mode !== "stop_gate") {
        output.system.push(r.offer.text);
        await confirm(r.offer);
      }
    },
    event: async ({ event }: { event: { type: string; properties?: any } }) => {
      if (event?.type !== "session.idle") return;
      const sid = event.properties?.sessionID;
      if (!sid || idleInFlight.has(sid)) return;
      idleInFlight.add(sid);
      try {
        try {
          const res = await client.session.messages({ path: { id: sid } });
          const usage = (res?.data ?? [])
            .map((m: any) => m?.info)
            .filter((i: any) => i?.role === "assistant" && i.tokens && i.modelID)
            .map((i: any) => ({ id: i.id, modelID: i.modelID, providerID: i.providerID, tokens: i.tokens, time: i.time?.completed ?? i.time?.created }));
          if (usage.length) await call("Usage", { session_id: sid, cwd: directory, usage });
        } catch {
          /* usage is best effort */
        }
        const continued = skipStopGate.delete(sid);
        const r = await call("Idle", { session_id: sid, cwd: directory, server_url, continuation_active: continued }, canContinue && !continued);
        if (!socketPath && r?.wake_prompt) {
          await client.session.prompt({ path: { id: sid }, body: { parts: [{ type: "text", text: r.wake_prompt }] } });
        } else if (canContinue && observationHome && r?.offer?.mode === "stop_gate" && !localPauseReason(observationHome, sid)) {
          try {
            const receipt = await client.session.promptAsync({
              path: { id: sid }, body: { parts: [{ type: "text", text: r.offer.text }] }, signal: AbortSignal.timeout(1200),
            });
            if (receipt?.response?.ok === true) {
              skipStopGate.add(sid);
              await confirm(r.offer);
            }
          } catch {
            /* A rejected continuation remains queued. */
          }
        }
      } finally {
        idleInFlight.delete(sid);
      }
    },
  };
}

export const createObservationPlugin = (home: string) => async (context: PluginContext) => pluginHooks(context, home);
export const AlignPlugin = async (context: PluginContext) => pluginHooks(context);
export default AlignPlugin;
