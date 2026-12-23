import fs from "node:fs";
import { loadManifests } from "./manifest.ts";
import { layout } from "../paths.ts";
import { acknowledgeSteering, observeHook } from "../workspace-hook.ts";
import { parseHookInput } from "../hooks/handler.ts";
import { UNCHECKED_BLOCK_RULE, blockRuleMayApply, blockRuleWaitMs } from "../block-rules.ts";
import { callPlaces } from "../call-places.ts";
import { denyUnreadCall } from "./unread-call.ts";
import { missedWhat, noteMissed } from "../missed-calls.ts";
import { localPauseReason } from "../pause.ts";
import { localMissionDenial, offlineRefusal } from "../mission-lock.ts";
import { gateArmed } from "../v3/armed.ts";
import { gateCall } from "../v3/gate-local.ts";

const DEADLINE_MS = Number(process.env.ALIGN_HOOK_DEADLINE_MS || 300);

async function readInput(): Promise<{ raw: string; body: Record<string, unknown> }> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += (chunk as Buffer).length;
    if (length > 4 * 1024 * 1024) throw new Error("Adapter hook input is too large.");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8") || "{}";
  const body: unknown = JSON.parse(raw);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Adapter hook input must be a JSON object.");
  return { raw, body: body as Record<string, unknown> };
}

export async function adapterHook(home: string, operatorHome: string, args: string[]): Promise<void> {
  const startedAt = performance.now();
  if (args.length !== 2) throw new Error("Usage: align supervise adapter-hook <adapter-id> <event>");
  const [id, event] = args;
  const state = layout(home);
  const { manifests } = loadManifests(state.adapters, operatorHome);
  const manifest = manifests.get(id);
  if (!manifest?.hooks || !Object.hasOwn(manifest.hooks.events, event)) throw new Error("Unknown adapter hook mapping.");
  let raw: string, body: Record<string, unknown>;
  try {
    ({ raw, body } = await readInput());
  } catch (err) {
    if (denyUnreadCall(home, operatorHome, args, UNCHECKED_BLOCK_RULE)) return;
    throw err;
  }
  const normalized = parseHookInput(id, event, body, manifests)!;
  const preTool = normalized.event === "pre_tool";
  // A stop or idle asks for the Proof Gate's answer (B4.6 PR 4 row); align-d holds only a main agent's stop.
  const stopping = normalized.event === "stop" || normalized.event === "idle";
  const recordsCompletion = Object.values(manifest.hooks.events).some((event) => event === "post_tool" || event === "post_tool_failure");
  let output: Record<string, unknown> = {};
  let paused = localPauseReason(home, normalized.session_id);
  // The v3 gate is decided here, so it holds while the supervisor is offline.
  const gate = preTool && gateArmed(home)
    ? gateCall(home, { tool_name: normalized.tool_name ?? null, tool_input: normalized.tool_input, cwd: normalized.cwd ?? process.cwd() }) : null;
  const mustCheck = preTool && !paused && !gate && blockRuleMayApply(home, normalized.session_id,
    () => [...(normalized.cwd ? [normalized.cwd] : []), ...callPlaces(normalized.tool_name, normalized.tool_input, normalized.cwd)]);
  let reply;
  let taken: boolean | null = null;
  try {
    reply = await observeHook(state.socket, id, event, raw, paused ? "pause" : gate ? "gate" : null, recordsCompletion, preTool, !paused && !gate, home, stopping,
      mustCheck ? blockRuleWaitMs(DEADLINE_MS, performance.now() - startedAt) : undefined, (t) => (taken = t));
  } catch {
    /* An offline supervisor cannot add context to the hook. */
  }
  if (!taken) noteMissed(home, { app: id, what: missedWhat(normalized.event, recordsCompletion, !!normalized.agent_id), session: normalized.session_id, call: normalized.call_id, cwd: normalized.cwd, unsent: taken === false });
  paused ||= localPauseReason(home, normalized.session_id);
  const unchecked = mustCheck && !reply?.checked ? UNCHECKED_BLOCK_RULE : null;
  // align-d did not answer, or did not check the call: the locks it mirrors decide (B4.6 PR 3 row).
  const locked = preTool && !paused && !gate && !reply?.denial && !reply?.evaluated
    ? offlineRefusal(await localMissionDenial(home, id, { session_id: normalized.session_id || null, tool_name: normalized.tool_name, tool_input: normalized.tool_input, cwd: normalized.cwd ?? process.cwd() }), reply?.late)
    : null;
  // The gate's hold wins the stop slot over an offer, and never continues a paused session.
  const stopContinue = stopping && !paused && !gate && !reply?.denial && !locked ? reply?.mission?.stop_continue : undefined;
  const offer = paused || gate || reply?.denial || unchecked || locked || stopContinue ? undefined : reply?.offer;
  const denial = gate || reply?.denial || unchecked || locked || ((preTool || normalized.event === "prompt") ? paused : null)
    || (preTool && offer?.mode === "mid_turn_interrupt" ? offer.text : null);
  const context = (normalized.event === "pre_invocation" ? paused : null) || offer?.text;
  if (denial) output = { decision: "deny", deny: true, reason: denial };
  else if (stopContinue) output = { decision: "continue", wake_prompt: stopContinue, reason: stopContinue };
  else if (offer?.mode === "stop_gate") output = { decision: "continue", wake_prompt: offer.text, reason: offer.text };
  else if (context) output = { context, append_system: [context] };
  const encoded = JSON.stringify(output);
  if (fs.writeSync(1, encoded) === Buffer.byteLength(encoded) && offer) await acknowledgeSteering(state.socket, offer.token);
}
