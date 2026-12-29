// OpenCode plugin runtime (~/.align/bin/current/opencode-plugin.js). `align install --opencode` writes a one-line
// ~/.config/opencode/plugins/align.ts that re-exports this file, so upgrades never touch OpenCode's config folder.
// The default export serves both majors (https://opencode.ai/docs/build/plugins/migrate-v1/): OpenCode 1 calls its
// server(), from 1.18.29 on, and OpenCode 2 its setup(), which puts the hooks below on version 2's own API.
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
import { UNCHECKED_BLOCK_RULE, blockRuleMayApply } from "./block-rules.ts";
import { callPlaces } from "./call-places.ts";
import { missedWhat, noteMissed } from "./missed-calls.ts";
import { localPauseReason } from "./pause.ts";
import { ipcEndpoint } from "./platform/ipc.ts";
import { localMissionDenial, offlineRefusal } from "./mission-lock.ts";
import { guardOn, noteGuard } from "./step-guard/setting.ts";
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
  /** This OpenCode takes a prompt from its plugin, whatever address its server has. */
  promptsItself?: boolean;
}

/** A tool call's input as the local rules read it: OpenCode calls the text of a patch `patchText`. */
function readableInput(args: any): any {
  if (typeof args?.patchText !== "string") return args;
  const { patchText, ...rest } = args;
  return { ...rest, patch: patchText };
}

function pluginHooks({ client, directory, serverUrl, promptsItself }: PluginContext, observationHome?: string) {
  const supHome = observationHome ?? resolveSupervisionHome();
  // The socket on macOS and Linux, the salted pipe on Windows (the D40 proof runs when observeHook connects).
  const socketPath = ipcEndpoint(supHome);
  /** The Align home whose v3 directory this plugin guards: supervision home (~/.align-local/v3/enabled) with fallback to HOME. */
  const gateHomes = supHome === HOME ? [supHome] : [supHome, HOME];
  // An idle session is a stop: it asks for the Proof Gate's answer every time (its own counter bounds it), when this
  // OpenCode can be sent a continuation at all (promptAsync); otherwise a hold would spend a bounce it cannot show.
  const canPrompt = typeof client.session?.promptAsync === "function";
  const call = async (event: string, body: { session_id: string } & Record<string, unknown>, steering = false, gated: "gate" | "workspace" | false = false): Promise<any | null> => {
    let isPaused = localPauseReason(supHome, body.session_id);
    const mustCheck = event === "PreToolUse" && !isPaused && !gated && blockRuleMayApply(supHome, body.session_id, () => [directory, ...callPlaces(body.tool_name as string, body.tool_input, directory)]);
    const readsMission = event === "Idle" && canPrompt;
    let reply;
    let taken: boolean | null = null;
    try {
      reply = await observeHook(socketPath, "opencode", event, JSON.stringify(body), isPaused ? "pause" : gated || null, true, event === "PreToolUse", steering && !isPaused && !gated, supHome, readsMission, mustCheck ? BLOCK_RULE_WAIT_MS : undefined, (t) => (taken = t));
    } catch {
      /* The agent keeps working if its collector is down, unless a block rule was left unchecked. */
    }
    if (!taken) noteMissed(supHome, { app: "opencode", what: missedWhat(event === "PostToolUse" ? "post_tool" : event === "Idle" ? "idle" : null, true), session: body.session_id, call: body.call_id, cwd: directory, unsent: taken === false });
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
  const canContinue = (!!localUrl || !!promptsItself) && canPrompt;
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
  /** The step guard's part in one event; its modules load only while it is on. A fault lets the call go on. */
  const guarded = async <T>(use: (guard: typeof import("./step-guard/hook.ts")) => T | Promise<T>): Promise<T | null> => {
    if (!guardOn(supHome)) return null;
    try {
      return await use(await import("./step-guard/hook.ts"));
    } catch {
      noteGuard(supHome, { app: "opencode", v: "error" });
      return null;
    }
  };
  return {
    /** OpenCode 1: the person's message. Version 2 has no such hook; setup() reads it from the session's context. */
    "chat.message": async (input: { sessionID?: string }, output: { parts?: any[] }) => {
      await guarded((guard) => guard.guardPrompt(supHome, "opencode", input?.sessionID ?? null, textOf(output?.parts?.filter((p) => !p?.synthetic)) ?? null));
    },
    "tool.execute.before": async (input: { tool: string; sessionID: string; callID: string }, output: { args: unknown }) => {
      const tool_input = readableInput(output.args);
      const body = { session_id: input.sessionID, tool_name: input.tool, tool_input, call_id: input.callID, cwd: directory };
      // The v3 gate is decided here, so it holds while align-d is down. align-d is told, so the call is on record.
      let gate: string | null = null;
      for (const candidateHome of gateHomes) {
        if (gateArmed(candidateHome)) {
          gate = gateCall(candidateHome, { tool_name: input.tool, tool_input, cwd: directory });
          if (gate) break;
        }
      }
      if (gate) {
        await call("PreToolUse", body, false, "gate").catch(() => null);
        throw new Error(gate);
      }
      if (!paused(input.sessionID) && !localPauseReason(supHome, input.sessionID)) {
        const risky = await guarded((guard) => guard.guardPreTool(supHome, { app: "opencode", event: "tool.execute.before", session: input.sessionID, tool: input.tool, input: tool_input, cwd: directory }, true));
        if (risky) {
          await call("PreToolUse", body, false, "workspace").catch(() => null);
          throw new Error(risky);
        }
      }
      args.set(input.callID, tool_input);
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
    "tool.execute.after": async (input: { tool: string; sessionID: string; callID: string }, output: { title?: string; output?: string; metadata?: any; error?: string }) => {
      const a = args.get(input.callID);
      args.delete(input.callID);
      const meta = output?.metadata;
      await guarded((guard) => guard.guardPostTool(supHome, { app: "opencode", event: "tool.execute.after", session: input.sessionID, tool: input.tool, input: a, cwd: directory }, output?.output, output?.error));
      // OpenCode keeps a command's exit code in metadata.exit, and version 2 says there that one still runs.
      const ended = { exit_code: meta?.exit, backgroundTaskId: meta?.status === "running" ? meta.shellID : undefined };
      await call("PostToolUse", { session_id: input.sessionID, tool_name: input.tool, tool_input: a, call_id: input.callID, cwd: directory, error: output?.error, tool_response: { output: output?.output, metadata: meta, error: output?.error, ...ended } });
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
        // The person stopped this turn, or it failed: its tokens count, and nothing asks the session to go on.
        if (event.properties.cutShort) return;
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

/** What Align uses of the context OpenCode 2 gives a plugin (https://opencode.ai/docs/build/plugins/server/). */
interface Context2 {
  location: { directory: string };
  tool: { hook(name: string, run: (event: any) => Promise<void>): Promise<unknown> };
  session: {
    hook(name: string, run: (event: any) => Promise<void>): Promise<unknown>;
    context(input: { sessionID: string }): Promise<any[]>;
    prompt(input: { sessionID: string; text: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
  };
  event: { subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<any> };
}

/** The ends of a turn in OpenCode 2. Its guide names the first, its server sends the others. */
const TURN_ENDS = ["session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

const textOf = (content: unknown): string | undefined =>
  Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : typeof content === "string" ? content : undefined;

async function setup(ctx: Context2): Promise<() => void> {
  const client = {
    session: {
      messages: async (o: { path: { id: string } }) => ({
        data: (await ctx.session.context({ sessionID: o.path.id })).map((m) => ({ info: { ...m, role: m.type, modelID: m.model?.id, providerID: m.model?.providerID } })),
      }),
      promptAsync: async (o: { path: { id: string }; body: { parts: { text: string }[] }; signal?: AbortSignal }) => {
        await ctx.session.prompt({ sessionID: o.path.id, text: o.body.parts.map((p) => p.text).join("\n") }, { signal: o.signal });
        return { response: { ok: true } };
      },
    },
  };
  const hooks = pluginHooks({ client, directory: ctx.location.directory, promptsItself: true }, resolveSupervisionHome());
  // Version 2 calls its patch tool `patch`; the rules know it by its version 1 name.
  const named = (e: any) => ({ tool: e.tool === "patch" ? "apply_patch" : e.tool, sessionID: e.sessionID, callID: e.id });
  await ctx.tool.hook("execute.before", (e) => hooks["tool.execute.before"](named(e), { args: e.input }));
  // Only execute.before may fail in version 2: an error from the others would end the person's turn.
  await ctx.tool.hook("execute.after", (e) => {
    const failed = e.status === "error" ? String(e.error?.message ?? "failed") : undefined;
    return hooks["tool.execute.after"](named(e), { output: failed ?? textOf(e.result?.content), metadata: (failed ? e.error : e.result)?.metadata, error: failed }).catch(() => {});
  });
  await ctx.session.hook("context", async (e) => {
    const asked = (e.messages ?? []).findLast((m: any) => (m?.role ?? m?.type ?? m?.info?.role) === "user");
    if (asked) await hooks["chat.message"]({ sessionID: e.sessionID }, { parts: [{ type: "text", text: asked.text ?? textOf(asked.content ?? asked.parts) }] });
    const system: string[] = e.system.map((part: { text: string }) => part.text);
    const known = system.length;
    await hooks["experimental.chat.system.transform"]({ sessionID: e.sessionID }, { system }).catch(() => {});
    e.system.push(...system.slice(known).map((text) => ({ type: "text", text })));
  });
  const unloaded = new AbortController();
  void (async () => {
    for await (const e of ctx.event.subscribe({ types: TURN_ENDS, signal: unloaded.signal })) {
      // Every open project loads its own copy of this plugin, and each copy hears the whole server.
      if (e.location?.directory && e.location.directory !== ctx.location.directory) continue;
      const properties = { sessionID: e.data?.sessionID, cutShort: /\.(failed|interrupted)$/.test(e.type) };
      void hooks.event({ event: { type: "session.idle", properties } }).catch(() => {});
    }
  })().catch(() => {});
  return () => unloaded.abort();
}

export default { id: "align", server: AlignPlugin, setup };
