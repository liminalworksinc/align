// Hook entry point: `node <ALIGN_HOME>/bin/current/hook.js <claude|codex> <Event>`.
// Contract: offline, internal 300 ms deadline, exit 0 silently on any failure, EXCEPT PreToolUse,
// which denies when a stop latch or a goal hold exists for the session (or cannot be ruled out) and fails closed. Before the input is
// read, any latch on the machine denies; after, only this session's.
// PreToolUse also applies the v3 gate of the supervision directory, decided in this process from the input alone, so
// it holds whether or not the local supervisor is running.
import fs from "node:fs";
import path from "node:path";
import { alignHomeForHook, layout, localId } from "./shared/layout.ts";
import type { Harness } from "./shared/types.ts";
import { kickSync } from "./hooks/autostart.ts";
import { denyOutput, failureDeny, failureDenyUncounted, latchDenyUncounted, latchedOnFailure, postToolUse, preToolUse, sessionStart, settleTurn, stop, userPromptSubmit, type HookInput, type HookOutput } from "./hooks/handlers.ts";
import { MIN_NODE, unsupportedNode } from "./node-version.ts";
import { localPauseReason } from "./supervision/pause.ts";
import { gateArmed, recordedSupervisionHome } from "./supervision/v3/armed.ts";
import { localGate } from "./supervision/v3/gate-local.ts";
import type { HookDenial, SteeringOffer } from "./supervision/workspace-hook.ts";

const DEADLINE_MS = Number(process.env.ALIGN_HOOK_DEADLINE_MS || 300);
const MAX_INPUT = 8 * 1024 * 1024;

const harnessArg = process.argv[2];
const event = process.argv[3] || "";
/** Claude Code's PreToolUse from a plugin that installs PostToolUse too (`align install` writes this flag). */
const postInstalled = process.argv.slice(4).includes("--post-tool-use");
const harness: Harness | null = harnessArg === "claude" || harnessArg === "claude-code" ? "claude-code" : harnessArg === "codex" ? "codex" : null;
const home = alignHomeForHook(process.argv[1] || "", process.env);
// The supervision directory: the variable, else the one `align on` noted in this Align home (a coding app opened
// from the Dock does not carry the variable), else the default.
const supervisionHome = process.env.ALIGN_SUPERVISION_HOME || recordedSupervisionHome(home) || path.join(process.env.HOME || "/", ".align-local");
let settled = false;
/** The session this PreToolUse call is for, once its input has been read. */
let sessionId: string | null = null;
/** Output already decided; a later deadline or failure emits it rather than dropping it. */
let decided: HookOutput | undefined;
let supervisionInput: string | undefined;
let pendingWorkspaceInput: HookInput | undefined;

function supervisionSocket(): string | undefined {
  const socketPath = path.join(supervisionHome, "supervise.sock");
  if (fs.existsSync(socketPath)) return socketPath;
}

function deniedByWorkspace(out: HookOutput): boolean {
  const specific = out?.hookSpecificOutput as { permissionDecision?: string } | undefined;
  return out?.decision === "block" || specific?.permissionDecision === "deny";
}

function emit(out: HookOutput, observe = true, acknowledge?: () => Promise<void>, denied: HookDenial = deniedByWorkspace(out) ? "workspace" : null): void {
  if (settled) process.exit(0);
  settled = true;
  if (out) {
    try {
      const data = JSON.stringify(out);
      if (fs.writeSync(1, data) === Buffer.byteLength(data) && acknowledge) {
        void acknowledge().then(() => process.exit(0), () => process.exit(0));
        return;
      }
    } catch {
      /* stdout closed */
    }
  }
  if (observe && harness && supervisionInput !== undefined) {
    const socketPath = supervisionSocket();
    if (socketPath) {
      const body = supervisionInput;
      const observerHarness = harness === "codex" ? "codex" : "claude";
      void import("./supervision/workspace-hook.ts")
        .then(({ observeHook }) => observeHook(socketPath, observerHarness, event, body, denied, postInstalled))
        .then(() => process.exit(0), () => process.exit(0));
      return;
    }
  }
  process.exit(0);
}

function pausedOutput(out: HookOutput, reason: string): HookOutput {
  if (event === "PreToolUse") return localDeny(out, reason);
  if (event === "UserPromptSubmit") return { ...out, decision: "block", reason };
  return out;
}

function localDeny(out: HookOutput, reason: string): HookOutput {
  const denied = denyOutput(reason);
  const existing = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  const decision = denied.hookSpecificOutput as Record<string, unknown>;
  return { ...out, ...denied, hookSpecificOutput: { ...existing, ...decision } };
}

function steeringOutput(out: HookOutput, offer: SteeringOffer): HookOutput {
  if (event === "Stop") return offer.mode === "stop_gate" ? { decision: "block", reason: offer.text } : null;
  if (event === "PreToolUse" && offer.mode === "mid_turn_interrupt") return localDeny(out, offer.text);
  const advisory = event === "SessionStart" ? offer.mode === "next_turn"
    : offer.mode === "mid_turn_advisory" || (event === "UserPromptSubmit" && offer.mode === "next_turn");
  if (!advisory) return null;
  const current = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  const previous = typeof current?.additionalContext === "string" ? current.additionalContext : "";
  const combined = previous ? previous + "\n\n" + offer.text : offer.text;
  if (combined.length > (harness === "codex" ? 9000 : 9500)) return null;
  return { ...out, hookSpecificOutput: { ...current, hookEventName: event, additionalContext: combined } };
}

async function finishWithSupervision(out: HookOutput, input: HookInput & { stop_hook_active?: boolean }): Promise<void> {
  if (!harness || supervisionInput === undefined || deniedByWorkspace(out)) return emit(out);
  const paused = localPauseReason(supervisionHome, sessionId);
  if (paused) return emit(pausedOutput(out, paused), true, undefined, "pause");
  const socketPath = supervisionSocket();
  if (!socketPath) return emit(out);
  const preTool = event === "PreToolUse";
  if (preTool) pendingWorkspaceInput = input;
  try {
    const requestSteering = !input.agent_id && !input.stop_hook_active
      && !latchDenyUncounted(home, harness, { ...input, tool_name: undefined }, { record: false });
    const { observeHook, acknowledgeSteering } = await import("./supervision/workspace-hook.ts");
    const reply = await observeHook(socketPath, harness === "codex" ? "codex" : "claude", event, supervisionInput, null, postInstalled, preTool, requestSteering);
    // A workspace stop or hold may arrive while the hook waits.
    const blocked = preTool && latchDenyUncounted(home, harness, input);
    if (blocked) return emit(blocked, false);
    const pausedWhileWaiting = localPauseReason(supervisionHome, sessionId);
    if (pausedWhileWaiting) return emit(pausedOutput(out, pausedWhileWaiting), false);
    if (preTool && reply?.denial) return emit(localDeny(out, reply.denial), false);
    if (requestSteering && reply?.offer && !latchDenyUncounted(home, harness, { ...input, tool_name: undefined }, { record: false })) {
      const { offer } = reply;
      const steered = steeringOutput(out, offer);
      if (steered) return emit(steered, false, () => acknowledgeSteering(socketPath, offer.token));
    }
  } catch {
    /* Local supervisor failure retains the workspace output. */
  }
  return emit(out, false);
}

function failure(): void {
  if (decided !== undefined && deniedByWorkspace(decided)) return emit(decided, false);
  // Fail open everywhere except the stop latch and goal holds.
  if (event === "PreToolUse" && !settled && (decided === undefined || pendingWorkspaceInput)) {
    let latched = true;
    try {
      if (harness && pendingWorkspaceInput) {
        // A stop or hold can arrive after the original decision while supervision is pending.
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
        out = harness ? (unsupportedNode(process.env) ? failureDenyUncounted : failureDeny)(home, harness, sessionId) : null;
      } catch {
        /* the stop wording below */
      }
      return emit(out || denyOutput(), false);
    }
  }
  const paused = localPauseReason(supervisionHome, sessionId);
  emit(paused ? pausedOutput(decided ?? null, paused) : decided ?? null, false);
}

process.on("uncaughtException", () => failure());
process.on("unhandledRejection", () => failure());
setTimeout(() => failure(), DEADLINE_MS);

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
  if (!harness) return emit(null);
  const raw = await readStdin();
  let input: HookInput & { stop_hook_active?: boolean };
  try {
    input = JSON.parse(raw || "{}");
  } catch {
    return failure();
  }
  if (!input || typeof input !== "object") return failure();
  sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : null;
  if (event === "PreToolUse" && gateArmed(supervisionHome)) {
    // Before everything else, and on any Node: the gate needs nothing but this input.
    const gate = localGate(supervisionHome, input as Record<string, unknown>, process.cwd());
    if (gate) {
      supervisionInput = raw || "{}";
      decided = denyOutput(gate);
      return emit(decided, true, undefined, "gate");
    }
  }
  const old = unsupportedNode(process.env);
  if (old) {
    const out = oldNode(old, input);
    const paused = !deniedByWorkspace(out) && localPauseReason(supervisionHome, sessionId);
    return emit(paused ? pausedOutput(out, paused) : out);
  }
  supervisionInput = raw || "{}";
  switch (event) {
    case "SessionStart": {
      const out = (decided = sessionStart(home, harness, input, process.env));
      // A session starting again (a resume, `/clear`, a compaction): its earlier calls are all over (A3-local-5).
      settleQuietly(input);
      // A folder rule shared it just now: a pass always runs (waiting for one already running), so its share is made
      // within seconds even when another session's pass just started (A2-local-7).
      await kickSync(home, process.argv[1] || "", process.env, startedShare(input) ? "Command" : event).catch(() => undefined);
      return finishWithSupervision(out, input);
    }
    case "UserPromptSubmit": {
      settleQuietly(input);
      const out = (decided = userPromptSubmit(home, harness, input));
      const command = typeof input.prompt === "string" && /^\s*::align\b/i.test(input.prompt);
      await kickSync(home, process.argv[1] || "", process.env, command ? "Command" : event).catch(() => undefined);
      return finishWithSupervision(out, input);
    }
    case "Stop":
    case "StopFailure": {
      decided = null;
      settleQuietly(input);
      if (event === "Stop") {
        try {
          stop(home, harness, input); // local drift check: leaves a user-only notice for the next prompt
        } catch {
          /* never affects the turn */
        }
      }
      await kickSync(home, process.argv[1] || "", process.env, event).catch(() => undefined);
      return event === "Stop" ? finishWithSupervision(null, input) : emit(null);
    }
    case "PreToolUse": {
      const out = (decided = preToolUse(home, harness, input, { post: postInstalled }));
      await kickSync(home, process.argv[1] || "", process.env, event).catch(() => undefined);
      return finishWithSupervision(out, input);
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      decided = null; // the tool already ran: nothing to add or deny
      try {
        postToolUse(home, harness, input, event === "PostToolUseFailure");
      } catch {
        /* best effort */
      }
      return emit(null);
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
 * What already fails closed still does: a stop latch or goal hold of the session denies its tools, and an `::align`
 * command is still kept from the model.
 */
function oldNode(why: string, input: HookInput): HookOutput {
  const fix = `Install Node ${MIN_NODE} or later and run \`align install\` with it.`;
  if (event === "SessionStart" && harness) return { systemMessage: `Align: ${why}, so Align is off in this session (a stop or goal hold still blocks tools). ${fix}` };
  if (event === "UserPromptSubmit" && harness && typeof input.prompt === "string" && /^\s*::align\b/i.test(input.prompt)) return { decision: "block", reason: `Align: ${why}. ${fix}` };
  if (event === "PreToolUse" && harness) {
    sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : null;
    // The same latch rules as on a supported Node (a stopped session may still read; a held one may not), so the
    // session behaves the same; anything that can't be read still denies (failure()).
    if (latchedOnFailure(home, harness, sessionId)) return latchDenyUncounted(home, harness, input, { record: false });
  }
  return null;
}

main().catch(() => failure());
