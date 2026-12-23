// Unified offline hook entry point:
//   `node <ALIGN_HOME>/bin/current/hook.js <harness> <Event>`
// Supports Claude Code, OpenAI Codex, Antigravity, Cursor, Gemini CLI, and OpenCode via the
// hook-safe hot adapter registry (adapters/hot.ts).
// Contract: offline, zero-credential, internal 300 ms deadline, fail-closed on PreToolUse/BeforeTool
// when a stop latch, goal hold, local pause, or v3 gate blocks the call (or cannot be ruled out). While align-d
// mirrors a live lock (mission-locks.json), a tool call gets LOCKED_DEADLINE_MS instead, and a call the hook could
// not check in time is refused, never let through. A Stop of the main agent asks align-d for the Proof Gate's answer
// (x-align-mission: 1) and waits up to MISSION_STOP_TIMEOUT_MS for it; with no answer in time the stop goes through.
import fs from "node:fs";
import { carriesContext, resolveHotAdapter } from "./adapters/hot.ts";
import type { CanonicalHookEvent, FormattedHookResponse, HookDecision } from "./adapters/types.ts";
import { alignHomeForHook, layout, localId } from "./shared/layout.ts";
import { kickSync } from "./hooks/autostart.ts";
import { holdRecords, settleRecords, type Told } from "./hooks/delivery.ts";
import { listActivityOnce } from "./hooks/evidence.ts";
import {
  DENY_REASON,
  denyOutput,
  failureDeny,
  failureDenyUncounted,
  latchDenyUncounted,
  latchedOnFailure,
  postToolContext,
  postToolUse,
  preToolUse,
  sessionStart,
  settleTurn,
  stop,
  userPromptSubmit,
  type HookInput,
  type HookOutput,
} from "./hooks/handlers.ts";
import { MIN_NODE, unsupportedNode } from "./node-version.ts";
import { UNCHECKED_BLOCK_RULE, blockRuleMayApply, blockRuleWaitMs, inputFolders, uncheckedOnOldNode } from "./supervision/block-rules.ts";
import { defaultSupervisionHome, FALLBACK_TEXT, HOME_GONE_TEXT, LOCKED_OBSERVATION_TIMEOUT_MS, lockMirrorPresent, notedHomeGone, noteLockSeen, offlineRefusal } from "./supervision/lock-refusal.ts";
import { localPauseReason } from "./supervision/pause.ts";
import { ipcEndpoint, isAlignPipe } from "./supervision/platform/ipc.ts";
import { gateArmed, recordedSupervisionHome, supervisionHomeNote } from "./supervision/v3/armed.ts";
import type { HookDenial, SteeringOffer } from "./supervision/workspace-hook.ts";

const DEADLINE_MS = Number(process.env.ALIGN_HOOK_DEADLINE_MS || 300);
/** Time the offline lock check gets: loading its engine modules and reading the call. */
const OFFLINE_CHECK_MS = 700;
/**
 * The deadline of a tool call while a lock is mirrored: align-d's locked wait (LOCKED_OBSERVATION_TIMEOUT_MS), then the
 * offline check. Counted again from just before the hook asks align-d. Every harness gives a hook at least 5 s.
 */
const LOCKED_DEADLINE_MS = LOCKED_OBSERVATION_TIMEOUT_MS + OFFLINE_CHECK_MS;
/** Time a Stop keeps after align-d's Proof Gate wait (MISSION_STOP_TIMEOUT_MS) to write its answer. */
const MISSION_STOP_MARGIN_MS = 200;
const MAX_INPUT = 8 * 1024 * 1024;

const harnessArg = process.argv[2];
const event = process.argv[3] || "";
/** Claude Code's PreToolUse from a plugin that installs PostToolUse too (`align install` writes this flag). */
const postInstalled = process.argv.slice(4).includes("--post-tool-use");
const adapter = resolveHotAdapter(harnessArg);
const harness = adapter ? adapter.id : null;
const home = alignHomeForHook(process.argv[1] || "", process.env);
// The supervision directory: the variable, else the one `align on` noted in this Align home (a coding app opened
// from the Dock does not carry the variable), else the default the CLI uses (HOME, else USERPROFILE on Windows).
const notedHome = recordedSupervisionHome(home);
const supervisionHome = process.env.ALIGN_SUPERVISION_HOME || notedHome || defaultSupervisionHome(process.env);

/**
 * Keep the Align home's lock-seen marker in step with the noted supervision folder's mirror (R3-20), when that folder is
 * the one this hook checks against: notedHomeGone refuses a call for a missing noted folder only when it held a lock.
 */
function noteLockSeenHere(live: boolean): void {
  if (process.env.ALIGN_SUPERVISION_HOME || notedHome === null || notedHome !== supervisionHome) return;
  noteLockSeen(home, live);
}

let settled = false;
/** The session this tool call is for, once its input has been read. */
let sessionId: string | null = null;
/** Canonical event once stdin is parsed. */
let canonicalEvent: CanonicalHookEvent | null = null;
/** Output already decided; a later deadline or failure emits it rather than dropping it. */
let decided: HookOutput | undefined;
let supervisionInput: string | undefined;
let pendingWorkspaceInput: HookInput | undefined;
/** The folders this tool call names, once its input has been read. */
let callFolders: string[] | (() => string[]) = [];
/** The local service has checked this tool call against the guardrails. */
let guardrailsChecked = false;
const startedAt = performance.now();
/** The offline lock check, once offlineLockDenial loaded it (failure() then reads the mirror the way it does). */
let lockCheck: typeof import("./supervision/mission-lock.ts") | undefined;

/**
 * align-d's endpoint for this supervision home, or undefined when align-d cannot be there: on macOS and Linux the
 * socket file is missing; on Windows the home has no usable ipc-salt, so ipcEndpoint gave the "unset" name, which is
 * never listened on (a pipe is not a file, so there is nothing to look for; the D40 proof settles who answers).
 */
function supervisionSocket(): string | undefined {
  const p = ipcEndpoint(supervisionHome, process.platform);
  if (process.platform === "win32" ? isAlignPipe(p) : fs.existsSync(p)) return p;
}

function deniedByWorkspace(out: HookOutput): boolean {
  const specific = out?.hookSpecificOutput as { permissionDecision?: string } | undefined;
  return out?.decision === "block" || specific?.permissionDecision === "deny";
}

function extractDenyReason(out: HookOutput): string {
  const specific = out?.hookSpecificOutput as { permissionDecisionReason?: string } | undefined;
  if (typeof specific?.permissionDecisionReason === "string" && specific.permissionDecisionReason) {
    return specific.permissionDecisionReason;
  }
  if (typeof out?.reason === "string" && out.reason) return out.reason;
  return DENY_REASON;
}

function hookOutputToDecision(canonical: CanonicalHookEvent | null, out: HookOutput): HookDecision {
  if (!out) return { action: "allow" };
  const specific = out.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } | undefined;
  const userMessage = typeof out.systemMessage === "string" && out.systemMessage ? out.systemMessage : undefined;
  if (specific?.permissionDecision === "deny") {
    return { action: "deny", reason: specific.permissionDecisionReason || DENY_REASON, userMessage };
  }
  if (out.decision === "block") {
    if (canonical?.kind === "stop") {
      return { action: "continue_stop", reason: typeof out.reason === "string" ? out.reason : "" };
    }
    return { action: "block_prompt", reason: typeof out.reason === "string" ? out.reason : DENY_REASON };
  }
  const injectContext = typeof specific?.additionalContext === "string" && specific.additionalContext ? specific.additionalContext : undefined;
  return { action: "allow", injectContext, userMessage };
}

function formatWorkspaceOutput(out: HookOutput): FormattedHookResponse {
  if (!adapter) return { stdout: "", stderr: "", exitCode: 0 };
  if (canonicalEvent) {
    return adapter.formatHookResponse(canonicalEvent, hookOutputToDecision(canonicalEvent, out));
  }
  if (out && deniedByWorkspace(out)) {
    return adapter.formatFallbackDeny(event, extractDenyReason(out));
  }
  return { stdout: out ? JSON.stringify(out) : "", stderr: "", exitCode: 0 };
}

function observerHarnessName(): string {
  if (!harness) return "claude";
  if (harness === "claude-code") return "claude";
  return harness;
}

function emitWire(
  wire: FormattedHookResponse,
  observe = true,
  acknowledge?: () => Promise<void>,
  denied: HookDenial = null,
  reaches: Told = { context: false, message: false },
): void {
  if (settled) process.exit(wire.exitCode);
  settled = true;
  let wroteAll = true;
  if (wire.stdout) {
    try {
      wroteAll = fs.writeSync(1, wire.stdout) === Buffer.byteLength(wire.stdout);
    } catch {
      wroteAll = false;
    }
  }
  if (wire.stderr) {
    try {
      fs.writeSync(2, wire.stderr);
    } catch {
      /* stderr closed */
    }
  }
  settleRecords({ context: wroteAll && reaches.context, message: wroteAll && reaches.message });
  if (wroteAll && acknowledge) {
    void acknowledge().then(() => process.exit(wire.exitCode), () => process.exit(wire.exitCode));
    return;
  }
  if (observe && harness && supervisionInput !== undefined) {
    const socketPath = supervisionSocket();
    if (socketPath) {
      const body = supervisionInput;
      void import("./supervision/workspace-hook.ts")
        .then(({ observeHook }) => observeHook(socketPath, observerHarnessName(), event, body, denied, postInstalled))
        .then(() => process.exit(wire.exitCode), () => process.exit(wire.exitCode));
      return;
    }
  }
  process.exit(wire.exitCode);
}

function emit(
  out: HookOutput,
  observe = true,
  acknowledge?: () => Promise<void>,
  denied: HookDenial = deniedByWorkspace(out) ? "workspace" : null,
): void {
  emitWire(formatWorkspaceOutput(out), observe, acknowledge, denied, reaching(out));
}

/** Who hears what the handler decided when `out` is what the coding app gets: nothing of it, when `out` replaced it. */
function reaching(out: HookOutput): Told {
  if (decided === undefined || !canonicalEvent || !adapter) return { context: false, message: false };
  const { action, injectContext, userMessage } = hookOutputToDecision(canonicalEvent, out);
  const had = hookOutputToDecision(canonicalEvent, decided).injectContext;
  return {
    context: action === "allow" && (!had || (!!injectContext && carriesContext(adapter, canonicalEvent.kind))),
    // The answer to an `::align` command is a blocked prompt: its person reads it unless another output replaced it.
    message: action === "allow" || !!userMessage || (action === "block_prompt" && out === decided),
  };
}

function canonicalToHookInput(c: CanonicalHookEvent): HookInput & { stop_hook_active?: boolean } {
  const toolInputObj = c.tool?.input && typeof c.tool.input === "object" && !Array.isArray(c.tool.input)
    ? (c.tool.input as Record<string, unknown>)
    : undefined;
  return {
    session_id: c.sessionId ?? undefined,
    prompt_id: c.harness === "claude-code" ? (c.rootTurnId ?? undefined) : undefined,
    turn_id: c.harness !== "claude-code" ? (c.rootTurnId ?? undefined) : undefined,
    transcript_path: c.transcriptPath,
    cwd: c.cwd ?? undefined,
    hook_event_name: c.nativeEvent,
    source: c.sessionSource ?? undefined,
    prompt: c.prompt ?? undefined,
    tool_name: c.tool?.name,
    tool_input: toolInputObj,
    tool_use_id: c.tool?.callId ?? undefined,
    model: c.model ?? undefined,
    agent_id: c.subagentId ?? undefined,
    last_assistant_message: c.lastAssistantMessage ?? undefined,
    stop_hook_active: c.continuationActive,
  };
}

function pausedOutput(out: HookOutput, reason: string): HookOutput {
  if (canonicalEvent?.kind === "pre_tool" || adapter?.isPreToolEvent(event)) return localDeny(out, reason);
  if (canonicalEvent?.kind === "prompt" || canonicalEvent?.kind === "pre_invocation") return { ...out, decision: "block", reason };
  return out;
}

function localDeny(out: HookOutput, reason: string): HookOutput {
  const denied = denyOutput(reason);
  const existing = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  const decision = denied.hookSpecificOutput as Record<string, unknown>;
  return { ...out, ...denied, hookSpecificOutput: { ...existing, ...decision } };
}

function steeringOutput(out: HookOutput, offer: SteeringOffer): HookOutput {
  const kind = canonicalEvent?.kind;
  if (kind === "stop") return offer.mode === "stop_gate" ? { decision: "block", reason: offer.text } : null;
  if (kind === "pre_tool" && offer.mode === "mid_turn_interrupt") return localDeny(out, offer.text);
  const isPrompt = kind === "prompt" || kind === "pre_invocation";
  // The message stays queued where this hook's context does not reach the model.
  if (isPrompt && !(adapter && carriesContext(adapter, kind))) return null;
  const canMidTurn = adapter?.capabilities.midTurnContextInject !== false;
  const advisory =
    kind === "session_start"
      ? offer.mode === "next_turn"
      : kind === "post_tool"
      ? !!adapter && carriesContext(adapter, kind) && (offer.mode === "mid_turn_advisory" || offer.mode === "next_turn")
      : (offer.mode === "mid_turn_advisory" && (kind !== "pre_tool" || canMidTurn)) || (isPrompt && offer.mode === "next_turn");
  if (!advisory) return null;
  const current = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  const previous = typeof current?.additionalContext === "string" ? current.additionalContext : "";
  const combined = previous ? previous + "\n\n" + offer.text : offer.text;
  if (combined.length > (harness === "claude-code" ? 9500 : 9000)) return null;
  return { ...out, hookSpecificOutput: { ...current, hookEventName: event, additionalContext: combined } };
}

/** This tool call was not checked, and one of this computer's block rules could cover it. */
function uncheckedBlockRule(): boolean {
  const isPreTool = canonicalEvent ? canonicalEvent.kind === "pre_tool" : (adapter?.isPreToolEvent(event) ?? false);
  return isPreTool && !guardrailsChecked && blockRuleMayApply(supervisionHome, sessionId, callFolders);
}

/**
 * The offline lock check (B4.6 PR 3 row): for a tool call align-d did not evaluate, the locks mirrored in the
 * supervision home (supervision/mission-lock.ts). Loaded only on that path, and only when the mirror holds a lock
 * (lockMirrorPresent: align-d removes it when nothing is live, and its end time says when it no longer holds one).
 * `late`: align-d took the call but did not answer in time, so the refusal says that rather than that it is not
 * running. Null when nothing stops the call.
 */
async function offlineLockDenial(late = false): Promise<string | null> {
  if (canonicalEvent?.kind !== "pre_tool") return null;
  // The supervision folder `align on` noted is gone (moved or deleted) after a lock was seen live in it: its locks, its
  // mirror and align-d's socket went with it, so nothing here can say the call is free (R2-5, fail closed). A folder
  // that never held a lock while the hook looked (a trial folder deleted later) refuses nothing (R3-20). A variable
  // naming the home wins over the note.
  if (!process.env.ALIGN_SUPERVISION_HOME && notedHomeGone(supervisionHomeNote(home))) return HOME_GONE_TEXT;
  // No mirror, or one whose locks have all ended (live_until): nothing to load.
  const live = lockMirrorPresent(supervisionHome);
  noteLockSeenHere(live);
  if (!live) return null;
  // The check loads its engine modules now; a slow load must not run into the deadline (failure() would refuse).
  extendDeadline(OFFLINE_CHECK_MS);
  try {
    lockCheck = await import("./supervision/mission-lock.ts");
    return offlineRefusal(await lockCheck.localMissionDenial(supervisionHome, observerHarnessName(), {
      session_id: canonicalEvent.sessionId, tool_name: canonicalEvent.tool?.name ?? null, tool_input: canonicalEvent.tool?.input ?? null, cwd: canonicalEvent.cwd,
    }), late);
  } catch {
    // The check itself would not load (a missing or locked file after a partial upgrade) while a lock is mirrored: a
    // call it could not check under a live lock is not let through, as at the deadline (deadlineLockRefusal).
    return offlineRefusal(FALLBACK_TEXT, late);
  }
}

/**
 * The refusal for a tool call the hook could not finish checking before its deadline while a lock is mirrored, or null
 * when no lock is (B4.6 PR 3 row: a call the hook did not check under a live lock is never let through). LATE_TEXT
 * while align-d's socket is there (it is running, so starting it is not the fix), else the offline refusal.
 * Synchronous: the mirror as the offline check reads it once that is loaded, else whether the mirror file is there.
 */
function deadlineLockRefusal(): string | null {
  try {
    const live = lockCheck ? lockCheck.mirrorHoldsLock(supervisionHome) : lockMirrorPresent(supervisionHome);
    return live ? offlineRefusal(FALLBACK_TEXT, supervisionSocket() !== undefined) : null;
  } catch {
    return null;
  }
}

async function finishWithSupervision(out: HookOutput, input: HookInput & { stop_hook_active?: boolean }): Promise<void> {
  if (!harness || supervisionInput === undefined || deniedByWorkspace(out)) return emit(out);
  const paused = localPauseReason(supervisionHome, sessionId);
  if (paused) return emit(pausedOutput(out, paused), true, undefined, "pause");
  const preTool = canonicalEvent?.kind === "pre_tool";
  const mustCheck = uncheckedBlockRule();
  const socketPath = supervisionSocket();
  if (!socketPath) {
    if (mustCheck) return emit(localDeny(out, UNCHECKED_BLOCK_RULE));
    const locked = await offlineLockDenial();
    return emit(locked ? localDeny(out, locked) : out);
  }
  if (preTool) pendingWorkspaceInput = input;
  try {
    // A workspace stop or goal hold of this session: no steering, and no Proof Gate hold to continue it.
    const unlatched = () => !latchDenyUncounted(home, harness, { ...input, tool_name: undefined }, { record: false });
    const requestSteering = !input.agent_id && !input.stop_hook_active && unlatched();
    // The Proof Gate's answer is read at every stop of the main agent, even one a stop hook already continued
    // (stop_hook_active): the gate counts its own bounces. Steering stays behind its continuation guard above.
    const readsMission = canonicalEvent?.kind === "stop" && !input.agent_id && (requestSteering || unlatched());
    const { observeHook, acknowledgeSteering, MISSION_STOP_TIMEOUT_MS } = await import("./supervision/workspace-hook.ts");
    // While a lock is mirrored align-d gets its locked wait and the offline check runs after it, inside the deadline.
    const lockLive = preTool && lockMirrorPresent(supervisionHome);
    if (preTool) noteLockSeenHere(lockLive);
    if (lockLive) extendDeadline(LOCKED_DEADLINE_MS);
    // A stop waits for the gate's answer longer than the hook's own deadline allows.
    if (readsMission) extendDeadline(MISSION_STOP_TIMEOUT_MS + MISSION_STOP_MARGIN_MS);
    const reply = await observeHook(
      socketPath,
      observerHarnessName(),
      event,
      supervisionInput,
      null,
      postInstalled,
      preTool,
      requestSteering,
      supervisionHome,
      readsMission,
      mustCheck ? blockRuleWaitMs(DEADLINE_MS, performance.now() - startedAt) : undefined,
    );
    guardrailsChecked = reply?.checked === true;
    // A workspace stop or hold may arrive while the hook waits.
    const blocked = preTool && latchDenyUncounted(home, harness, input);
    if (blocked) return emit(blocked, false);
    const pausedWhileWaiting = localPauseReason(supervisionHome, sessionId);
    if (pausedWhileWaiting) return emit(pausedOutput(out, pausedWhileWaiting), false);
    if (preTool && reply?.denial) return emit(localDeny(out, reply.denial), false);
    if (mustCheck && !guardrailsChecked) return emit(localDeny(out, UNCHECKED_BLOCK_RULE), false);
    // align-d did not answer, or answered without checking the call: the mirrored locks decide offline.
    if (preTool && !reply?.evaluated) {
      const locked = await offlineLockDenial(reply?.late === true);
      if (locked) return emit(localDeny(out, locked), false);
    }
    // The Proof Gate held the stop: the same output a stop_gate offer gets (continue the turn with this text), unless
    // the workspace stopped or held this session while the hook waited. There is no offer to acknowledge with it.
    const stopContinue = readsMission ? reply?.mission?.stop_continue : undefined;
    if (stopContinue && unlatched()) {
      return emit({ decision: "block", reason: stopContinue }, false);
    }
    if (
      requestSteering &&
      reply?.offer &&
      !latchDenyUncounted(home, harness, { ...input, tool_name: undefined }, { record: false })
    ) {
      const { offer } = reply;
      const steered = steeringOutput(out, offer);
      if (steered) return emit(steered, false, () => acknowledgeSteering(socketPath, offer.token));
    }
  } catch {
    /* Local supervisor failure retains the workspace output, unless a mirrored lock stops the call. */
    if (preTool) {
      const locked = await offlineLockDenial();
      if (locked) return emit(localDeny(out, locked), false);
    }
  }
  return emit(uncheckedBlockRule() ? localDeny(out, UNCHECKED_BLOCK_RULE) : out, false);
}

function failure(): void {
  if (decided !== undefined && deniedByWorkspace(decided)) return emit(decided, false);
  const isPreTool = canonicalEvent ? canonicalEvent.kind === "pre_tool" : (adapter?.isPreToolEvent(event) ?? false);
  // Fail open everywhere except the stop latch, goal holds, a local pause and an unchecked block rule.
  if (isPreTool && !settled && (decided === undefined || pendingWorkspaceInput)) {
    let latched = true;
    try {
      if (harness && pendingWorkspaceInput) {
        const blocked = latchDenyUncounted(home, harness, pendingWorkspaceInput);
        if (blocked) return emit(blocked, false);
        latched = false;
      } else {
        latched = harness ? latchedOnFailure(home, harness, sessionId) : true;
      }
    } catch {
      latched = true;
    }
    if (latched) {
      let out: HookOutput = null;
      try {
        out = harness ? (unsupportedNode(process.env) ? failureDenyUncounted(home, harness, sessionId, { record: false }) : failureDeny(home, harness, sessionId)) : null;
      } catch {
        /* fallback deny wording below */
      }
      const reason = extractDenyReason(out);
      if (adapter) {
        return emitWire(adapter.formatFallbackDeny(event, reason), false);
      }
      return emit(out || denyOutput(), false);
    }
  }
  const paused = localPauseReason(supervisionHome, sessionId);
  if (!paused && !settled && uncheckedBlockRule()) {
    if (!canonicalEvent && adapter) return emitWire(adapter.formatFallbackDeny(event, UNCHECKED_BLOCK_RULE), false);
    return emit(localDeny(decided ?? null, UNCHECKED_BLOCK_RULE), false);
  }
  if (paused) return emit(pausedOutput(decided ?? null, paused), false);
  // The deadline passed (or the hook failed) before the call was checked while a lock is mirrored: refused.
  const locked = isPreTool && !settled ? deadlineLockRefusal() : null;
  emit(locked ? localDeny(decided ?? null, locked) : decided ?? null, false);
}

process.on("uncaughtException", () => failure());
process.on("unhandledRejection", () => failure());
let deadlineAt = Date.now() + DEADLINE_MS;
let deadline = setTimeout(() => failure(), DEADLINE_MS);

/** Gives the hook at least `ms` more from now before failure() runs; never shortens the deadline it has. */
function extendDeadline(ms: number): void {
  const at = Date.now() + ms;
  if (at <= deadlineAt) return;
  clearTimeout(deadline);
  deadlineAt = at;
  deadline = setTimeout(() => failure(), ms);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size > MAX_INPUT) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  if (!adapter || !harness) return emitWire({ stdout: "", stderr: "", exitCode: 0 }, false);
  const raw = await readStdin();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    return failure();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return failure();

  const rawObj = parsed as Record<string, unknown>;
  const canonical = adapter.parseHookPayload(event, rawObj, process.cwd());
  if (!canonical) return emitWire({ stdout: "", stderr: "", exitCode: 0 }, false);
  canonicalEvent = canonical;
  sessionId = canonical.sessionId;
  let folders: string[] | undefined;
  callFolders = () => (folders ??= [...inputFolders(rawObj), ...(canonical.cwd ? [canonical.cwd] : [])]);
  const input = canonicalToHookInput(canonical);
  // A tool call while a lock is mirrored may wait for align-d's locked answer and then the offline check.
  if (canonical.kind === "pre_tool" && lockMirrorPresent(supervisionHome)) extendDeadline(LOCKED_DEADLINE_MS);

  if (canonical.kind === "pre_tool" && gateArmed(supervisionHome)) {
    // Before everything else, and on any Node: the gate needs nothing but this normalized tool call. Its modules (the
    // shell reader among them) load only once v3 has a directory in this Align home, as supervision/hook.ts does.
    let gate: string | null = null;
    try {
      const { gateCall } = await import("./supervision/v3/gate-local.ts");
      gate = gateCall(supervisionHome, {
        tool_name: canonical.tool?.name ?? null,
        tool_input: canonical.tool?.input ?? null,
        cwd: canonical.cwd,
      });
    } catch {
      gate = null; // a gate whose modules cannot be loaded stops nothing (before, that failure kept the whole hook from loading)
    }
    if (gate) {
      supervisionInput = raw || "{}";
      decided = denyOutput(gate);
      return emit(decided, true, undefined, "gate");
    }
  }

  const old = unsupportedNode(process.env);
  if (old) {
    const out = oldNode(old, canonical, input);
    if (deniedByWorkspace(out)) return emit(out);
    const paused = localPauseReason(supervisionHome, sessionId);
    if (paused) return emit(pausedOutput(out, paused));
    // The person's Mission Control locks hold on any Node, as the gate does: nothing reaches align-d from here, so the
    // locks it mirrors decide (mission-lock.ts needs only node builtins).
    if (canonical.kind === "pre_tool" && !deniedByWorkspace(out)) {
      const locked = await offlineLockDenial();
      if (locked) return emit(localDeny(out, locked));
    }
    return emit(uncheckedBlockRule() ? localDeny(out, uncheckedOnOldNode(old, OLD_NODE_FIX)) : out);
  }

  supervisionInput = raw || "{}";
  holdRecords();
  listActivityOnce();
  switch (canonical.kind) {
    case "session_start": {
      const out = (decided = sessionStart(home, harness, input, process.env));
      settleQuietly(input);
      await kickSync(home, process.argv[1] || "", process.env, startedShare(input) ? "Command" : event).catch(() => undefined);
      return finishWithSupervision(out, input);
    }
    case "prompt":
    case "pre_invocation": {
      settleQuietly(input);
      const command = typeof input.prompt === "string" && /^\s*::align\b/i.test(input.prompt);
      // Paused: this prompt starts no turn, so nothing is opened, told or used up for it.
      const paused = command ? null : localPauseReason(supervisionHome, sessionId);
      const out = (decided = paused ? pausedOutput(null, paused) : userPromptSubmit(home, harness, input));
      await kickSync(home, process.argv[1] || "", process.env, command ? "Command" : event).catch(() => undefined);
      if (paused) return emit(out, true, undefined, "pause");
      return finishWithSupervision(out, input);
    }
    case "stop":
    case "stop_failure": {
      decided = null;
      settleQuietly(input);
      if (canonical.kind === "stop") {
        try {
          stop(home, harness, input);
        } catch {
          /* never affects the turn */
        }
      }
      await kickSync(home, process.argv[1] || "", process.env, event).catch(() => undefined);
      return canonical.kind === "stop" ? finishWithSupervision(null, input) : emit(null);
    }
    case "pre_tool": {
      const out = (decided = preToolUse(home, harness, input, { post: postInstalled }));
      await kickSync(home, process.argv[1] || "", process.env, event).catch(() => undefined);
      return finishWithSupervision(out, input);
    }
    case "post_tool":
    case "post_tool_failure": {
      decided = null;
      try {
        postToolUse(home, harness, input, canonical.kind === "post_tool_failure");
      } catch {
        /* best effort */
      }
      if (canonical.kind !== "post_tool" || !carriesContext(adapter, "post_tool")) return emit(null);
      return finishWithSupervision((decided = postToolContext(home, harness, input)), input);
    }
    default:
      return emit(null);
  }
}

/** Every earlier tool call of the session is done: decide its edits and commits by their evidence (A2-local-1). */
function settleQuietly(input: HookInput): void {
  try {
    if (harness) settleTurn(home, harness, input);
  } catch {
    /* decided later */
  }
}

/** This SessionStart shared the session by a folder rule (its start share was just written). */
function startedShare(input: HookInput): boolean {
  if (!harness || typeof input.session_id !== "string" || !input.session_id) return false;
  try {
    return Date.now() - fs.statSync(layout.activityStarting(home, localId(harness, input.session_id))).mtimeMs < 5_000;
  } catch {
    return false;
  }
}

/**
 * On an unsupported Node the hooks do nothing (no context, no spool, no sync), with one message when a session starts.
 * What already fails closed still does: a stop latch or goal hold of the session denies its tools, an `::align`
 * command is still kept from the model, and main() applies the v3 gate and the locks align-d mirrors (offlineLockDenial).
 */
const OLD_NODE_FIX = `Install Node ${MIN_NODE} or later and run \`align install\` with it.`;

function oldNode(why: string, canonical: CanonicalHookEvent, input: HookInput): HookOutput {
  const fix = OLD_NODE_FIX;
  if (canonical.kind === "session_start" && harness) {
    return { systemMessage: `Align: ${why}, so Align is off in this session (a stop, a goal hold or a lock the person set still blocks tools). ${fix}` };
  }
  if ((canonical.kind === "prompt" || canonical.kind === "pre_invocation") && harness && typeof input.prompt === "string" && /^\s*::align\b/i.test(input.prompt)) {
    return { decision: "block", reason: `Align: ${why}. ${fix}` };
  }
  if (canonical.kind === "pre_tool" && harness) {
    sessionId = canonical.sessionId;
    if (latchedOnFailure(home, harness, sessionId)) return latchDenyUncounted(home, harness, input, { record: false });
  }
  return null;
}

main().catch(() => failure());
