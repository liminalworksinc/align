// OpenCode plugin runtime (~/.align/bin/current/opencode-plugin.js). `align install --opencode` writes a one-line
// ~/.config/opencode/plugins/align.ts that re-exports this file, so upgrades never touch OpenCode's config folder.
//
// - tool.execute.before: the v3 gate (decided in this process), guardrails, pause latch and supervisor interrupts
//   (throwing denies the call)
// - tool.execute.after: records the outcome
// - experimental.chat.system.transform: captures the exact system prompt and appends pending steering
// - event session.idle: forwards per-step token usage from client.session.messages() and wakes the idle session with
//   any stop_gate / next_turn message via client.session.prompt(), or with the Proof Gate's text when align-d held
//   the stop (reply.mission, B4.6 PR 4 row)
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeWakeUrl } from "./endpoint.ts";
import { UNCHECKED_BLOCK_RULE, blockRuleMayApply, callPlaces } from "./block-rules.ts";
import { localPauseReason } from "./pause.ts";
import { ipcEndpoint } from "./platform/ipc.ts";
import { localMissionDenial, offlineRefusal } from "./mission-lock.ts";
import { gateArmed, recordedSupervisionHome } from "./v3/armed.ts";
import { gateCall } from "./v3/gate-local.ts";
import { acknowledgeSteering, observeHook, type SteeringOffer } from "./workspace-hook.ts";

/**
 * The Align home this plugin was installed in, from its own file URL (<home>/bin/current/[supervision/]
 * opencode-plugin.js), or null for any other place. fileURLToPath, not URL.pathname: on Windows the pathname is
 * "/C:/Users/Sample%20User/...", with a leading slash and percent escapes, which is no Windows path.
 */
export function alignHomeFromPluginUrl(url: string, platform: NodeJS.Platform = process.platform): string | null {
  let file: string;
  try {
    file = fileURLToPath(url, { windows: platform === "win32" });
  } catch {
    return null;
  }
  return /^(.*)[\\/]bin[\\/]current[\\/](?:supervision[\\/])?opencode-plugin\.js$/.exec(file)?.[1] ?? null;
}

const SELF_HOME = alignHomeFromPluginUrl(import.meta.url);
/** This plugin has no process of its own to start, so it can spend most of a hook's 300 ms on the answer. */
const BLOCK_RULE_WAIT_MS = 240;
const USER_HOME = process.env.HOME || os.homedir();
const HOME = process.env.ALIGN_HOME || SELF_HOME || path.join(USER_HOME, ".align");

function resolveSupervisionHome(): string {
  if (process.env.ALIGN_SUPERVISION_HOME?.trim()) {
    return path.resolve(process.env.ALIGN_SUPERVISION_HOME.trim());
  }
  const recorded = recordedSupervisionHome(HOME);
  if (recorded) return path.resolve(recorded);
  return path.join(USER_HOME, ".align-local");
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
  const supHome = observationHome ?? resolveSupervisionHome();
  // The socket on macOS and Linux, the salted pipe on Windows (the D40 proof runs when observeHook connects).
  const socketPath = ipcEndpoint(supHome);
  /** The Align home whose v3 directory this plugin guards: supervision home (~/.align-local/v3/enabled) with fallback to HOME. */
  const gateHomes = supHome === HOME ? [supHome] : [supHome, HOME];
  // An idle session is a stop: it asks for the Proof Gate's answer every time (its own counter bounds it), when this
  // OpenCode can be sent a continuation at all (promptAsync); otherwise a hold would spend a bounce it cannot show.
  const canPrompt = typeof client.session?.promptAsync === "function";
  const call = async (event: string, body: { session_id: string } & Record<string, unknown>, steering = false, gated = false): Promise<any | null> => {
    let isPaused = localPauseReason(supHome, body.session_id);
    const mustCheck = event === "PreToolUse" && !isPaused && !gated && blockRuleMayApply(supHome, body.session_id, () => [directory, ...callPlaces(body.tool_name as string, body.tool_input, directory)]);
    const readsMission = event === "Idle" && canPrompt;
    let reply;
    try {
      reply = await observeHook(socketPath, "opencode", event, JSON.stringify(body), isPaused ? "pause" : gated ? "gate" : null, true, event === "PreToolUse", steering && !isPaused && !gated, supHome, readsMission, mustCheck ? BLOCK_RULE_WAIT_MS : undefined);
    } catch {
      /* The agent keeps working if its collector is down, unless a block rule was left unchecked. */
    }
    isPaused ||= localPauseReason(supHome, body.session_id);
    if (isPaused) {
      if (event === "PreToolUse") return { decision: "deny", reason: isPaused };
      if (event === "SystemTransform") return { append_system: [isPaused] };
      return null;
    }
    if (reply?.denial) return { decision: "deny", reason: reply.denial };
    if (mustCheck && !reply?.checked) return { decision: "deny", reason: UNCHECKED_BLOCK_RULE };
    // align-d did not answer, or did not check the call: the locks it mirrors decide (B4.6 PR 3 row).
    if (event === "PreToolUse" && !gated && !reply?.evaluated) {
      const locked = offlineRefusal(await localMissionDenial(supHome, "opencode", body), reply?.late);
      if (locked) return { decision: "deny", reason: locked };
    }
    // The gate's hold wins the stop slot (align-d makes no offer with it).
    if (readsMission && reply?.mission?.stop_continue) return { stop_continue: reply.mission.stop_continue };
    if (reply?.offer) return { offer: reply.offer };
    return null;
  };
  // Lets align-d wake this session when it is idle (POST /session/<id>/prompt_async on this local server).
  const localUrl = safeWakeUrl(serverUrl ? String(serverUrl) : undefined);
  const server_url = localUrl ?? "unavailable";
  const canContinue = !!localUrl && typeof client.session?.promptAsync === "function";
  const idleInFlight = new Set<string>();
  const skipStopGate = new Set<string>();
  const args = new Map<string, unknown>();
  async function confirm(offer: SteeringOffer): Promise<void> {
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
      let gate: string | null = null;
      for (const candidateHome of gateHomes) {
        if (gateArmed(candidateHome)) {
          gate = gateCall(candidateHome, { tool_name: input.tool, tool_input: output.args, cwd: directory });
          if (gate) break;
        }
      }
      if (gate) {
        await call("PreToolUse", body, false, true).catch(() => null);
        throw new Error(gate);
      }
      args.set(input.callID, output.args);
      if (args.size > 500) args.delete(args.keys().next().value as string);
      const r = await call("PreToolUse", body, true);
      if (r === null) {
        if (paused(input.sessionID)) throw new Error("Align: this session is paused by the supervisor. Wait for it to be resumed.");
        return;
      }
      if (r.deny || r.decision === "deny") {
        args.delete(input.callID);
        throw new Error(r.reason ?? "Denied by Align");
      }
      if (r.offer?.mode === "mid_turn_interrupt") {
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
      if (r?.offer && r.offer.mode !== "stop_gate") {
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
        // The Proof Gate held the stop: send its text even right after a continuation (no canContinue && !continued
        // guard; the gate counts its own bounces). Steering keeps its guard: the next idle is marked continued.
        if (typeof r?.stop_continue === "string" && canPrompt && !localPauseReason(supHome, sid)) {
          try {
            const receipt = await client.session.promptAsync({
              path: { id: sid }, body: { parts: [{ type: "text", text: r.stop_continue }] }, signal: AbortSignal.timeout(1200),
            });
            if (receipt?.response?.ok === true) skipStopGate.add(sid);
          } catch {
            /* The stop goes through; the next idle asks the gate again. */
          }
        } else if (canContinue && r?.offer?.mode === "stop_gate" && !localPauseReason(supHome, sid)) {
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
export const AlignPlugin = async (context: PluginContext) => pluginHooks(context, resolveSupervisionHome());
export default AlignPlugin;
