import path from "node:path";
import { stmt, tx } from "../db/open.ts";
// POST /hook/:harness/:event. Turns a native hook payload into exec events and returns what the hook script prints and
// its exit code. Logging and advisory work fails open; pause latches, supervisor interrupts and block guardrails fail
// closed (the call is denied).
import type { Db } from "../db/open.ts";
import { callFolder } from "../call-places.ts";
import { checkGuardrails } from "../engine/guardrails.ts";
import { gateArmed } from "../v3/armed.ts";
import { gateCall } from "../v3/gate-local.ts";
import { unwrapDoubleEncodedArgs } from "../../adapters/shared/hook-wire.ts";
import { endOpenCalls, ingestEvent, markIdle, recordPrompt, toolEventRecorder, touchSession, type EventStatus } from "../engine/ingest.ts";
import { answerPermissionPrompts, confirmRelayDelivery, drain, formatMessages, guardrailContext, latchFor, openEscalation, openPermissionPrompt, peerLabels, quotedMessageIds, resolveOpenEscalations, type Mode, type MessageRow } from "../engine/mailbox.ts";
import { hashFile, isCodeModeScript, normalizeTool, withCommandFolders, type ToolItem } from "../engine/normalize.ts";
import { checkMission, GUARD_LAYER_LABELS, guardVerifier, releaseGuardApprovals, type GuardResult } from "../engine/mission-guard.ts";
import { CALL_PAUSE_TEXT } from "../pause.ts";
import { outputText } from "../engine/outcomes.ts";
import { safeWakeUrl } from "../endpoint.ts";
import { claimLaneOwner } from "../engine/lanes.ts";
import { gateMark, proofGate, resetGate, shellResponseBackgrounded, undoGateHold, type GateMark } from "../engine/verify-gate.ts";
import { captureDevtoolsPostToolUse, isDevtoolsToolName } from "../engine/ui-evidence.ts";
import { MISSION_STOP_MAX_CHARS } from "../workspace-hook.ts";
import { captureRepoRules, updateSessionSteering, type SourceInput } from "../engine/steering.ts";
import { ledgerWorkstreamId } from "../engine/workstream-name.ts";
import { recordSpend } from "../spend/record.ts";
import { providerForModel } from "../spend/provider.ts";
import type { Manifest } from "../adapters/manifest.ts";
import { pick } from "../adapters/manifest.ts";
import { resolveRepo, workstreamId } from "../workstream.ts";

export type HookEvent =
  | "session_start"
  | "prompt"
  | "pre_tool"
  | "post_tool"
  | "post_tool_failure"
  | "pre_invocation"
  | "stop"
  | "stop_failure"
  | "notification"
  | "system_transform"
  | "idle"
  | "usage"
  | "ignore";

export interface HookInput {
  harness: string;
  flavor: "claude" | "codex" | "antigravity" | "cursor" | "gemini-cli" | "opencode" | "manifest";
  event: HookEvent;
  native_event: string;
  session_id: string;
  cwd: string | null;
  transcript_path: string | null;
  tool_name: string | null;
  tool_input: unknown;
  tool_response: unknown;
  call_id: string | null;
  model: string | null;
  agent_id: string | null;
  continuation_active: boolean;
  error: string | null;
  notification: { type: string | null; message: string | null } | null;
  system: string[] | null;
  usage: unknown[] | null;
  /** The user's prompt text (UserPromptSubmit, Antigravity PreInvocation). */
  prompt: string | null;
  /** Why a session started (SessionStart `source`: startup, resume, clear, compact), lower case; null when not sent. */
  source: string | null;
  /**
   * Called through the compatibility shim by a session that loaded an earlier Align's hooks (no PostToolUse). Such a
   * session stays on the transcript tailer for its record; hooks only enforce pauses, guardrails and deliver steering.
   */
  legacy?: boolean;
  /** OpenCode's local server address, for waking the session when it is idle (loopback only). */
  server_url?: string | null;
}

export interface HookOutput {
  stdout: string;
  stderr: string;
  exit_code: number;
  /**
   * PR 4 (B4.1, B4.5): set only in observe mode, for a client that reads it (HookOptions.readsMission), when the Proof
   * Gate held a stop. stop_continue is the gate's text, at most MISSION_STOP_MAX_CHARS; the client turns it into the
   * same output it uses for a stop_gate offer. stdout then stays the plain stop answer.
   */
  mission?: { stop_continue?: string };
}

const HARNESS: Record<string, { harness: string; flavor: HookInput["flavor"] }> = {
  claude: { harness: "claude-code", flavor: "claude" },
  "claude-code": { harness: "claude-code", flavor: "claude" },
  codex: { harness: "codex", flavor: "codex" },
  antigravity: { harness: "antigravity", flavor: "antigravity" },
  cursor: { harness: "cursor", flavor: "cursor" },
  gemini: { harness: "gemini-cli", flavor: "gemini-cli" },
  "gemini-cli": { harness: "gemini-cli", flavor: "gemini-cli" },
  opencode: { harness: "opencode", flavor: "opencode" },
};

const EVENTS: Record<string, HookEvent> = {
  sessionstart: "session_start",
  userpromptsubmit: "prompt",
  beforesubmitprompt: "prompt",
  beforeagent: "prompt",
  pretooluse: "pre_tool",
  beforeshellexecution: "pre_tool",
  beforetool: "pre_tool",
  posttooluse: "post_tool",
  aftertool: "post_tool",
  posttoolusefailure: "post_tool_failure",
  preinvocation: "pre_invocation",
  stop: "stop",
  afteragent: "stop",
  stopfailure: "stop_failure",
  notification: "notification",
  systemtransform: "system_transform",
  idle: "idle",
  usage: "usage",
  subagentstop: "ignore",
  precompact: "ignore",
  postcompact: "ignore",
  permissionrequest: "notification",
};

/** Claude Code caps additionalContext at 10,000 chars; Codex at ~2,500 tokens. */
const CONTEXT_CAP: Record<HookInput["flavor"], number> = {
  claude: 9500,
  codex: 9000,
  antigravity: 9000,
  cursor: 8000,
  "gemini-cli": 9000,
  opencode: 16000,
  manifest: 9000,
};

const camel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

function field(o: Record<string, unknown>, ...names: string[]): unknown {
  for (const n of names) {
    for (const k of [n, camel(n)]) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
  }
  return undefined;
}
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

/**
 * Antigravity sends tool args with values JSON-encoded a second time ({ CommandLine: "\"git status\"" }), sometimes the
 * whole args object as a JSON string: decode both. Only objects and strings are decoded; anything else passes through.
 */
function antigravityArgs(v: unknown): unknown {
  if (typeof v === "string" || (v !== null && typeof v === "object" && !Array.isArray(v))) return unwrapDoubleEncodedArgs(v);
  return v;
}

/** A shell call's result text in Gemini CLI: "Output: ...", then lines about its end. An exit code of 0 is left out. */
function geminiShell(text: string): { output: string; exit_code?: number; is_error?: true } {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0 && /^(Exit Code|Signal|Background PIDs|Process Group PGID): /.test(lines[end - 1])) end--;
  const tail = lines.slice(end).join("\n");
  const output = lines.slice(0, end).join("\n").replace(/^Output: /, "");
  if (/^Signal: (?!\(none\))/m.test(tail) || /^Command was (automatically )?cancelled\b/.test(text)) return { output, is_error: true };
  const code = /^Exit Code: (.*)$/m.exec(tail)?.[1] ?? (/^(Output|Command): /.test(text) ? "0" : "");
  return /^-?\d+$/.test(code) ? { output, exit_code: Number(code) } : { output };
}

/** A tool's result in the fields the other apps use: Cursor sends JSON text, Gemini CLI the text its model reads. */
function toolResponse(flavor: HookInput["flavor"], tool: string | null, raw: unknown): unknown {
  if (flavor === "cursor" && typeof raw === "string" && raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  const text = flavor === "gemini-cli" && raw && typeof raw === "object" ? (raw as { llmContent?: unknown }).llmContent : null;
  if (typeof text !== "string") return raw;
  return { error: (raw as { error?: unknown }).error, ...(tool === "run_shell_command" ? geminiShell(text) : { output: text }) };
}

export function parseHookInput(harnessParam: string, eventParam: string, body: Record<string, unknown>, manifests: Map<string, Manifest>): HookInput | null {
  const known = HARNESS[harnessParam];
  const manifest = known ? null : manifests.get(harnessParam);
  if (!known && !manifest) return null;
  const event = (manifest?.hooks?.events?.[eventParam] as HookEvent | undefined) ?? EVENTS[eventParam.toLowerCase().replace(/[^a-z]/g, "")] ?? null;
  if (!event) return null;
  const fm = manifest?.hooks?.field_map ?? {};
  const get = (key: string, ...names: string[]) => {
    const mapped = [key, ...names].find((name) => Object.hasOwn(fm, name));
    return mapped ? pick(body, fm[mapped]) : field(body, key, ...names);
  };
  const notifType = str(get("notification_type", "type"));
  const notifMsg = str(get("message"));
  const rawToolCall = field(body, "tool_call");
  const nestedCall = typeof rawToolCall === "object" && rawToolCall !== null && !Array.isArray(rawToolCall)
    ? (rawToolCall as Record<string, unknown>)
    : null;
  const rawWorkspacePaths = field(body, "workspace_paths", "workspace_roots");
  const firstWorkspacePath = Array.isArray(rawWorkspacePaths)
    ? str(rawWorkspacePaths.find((item) => typeof item === "string" && item.length > 0))
    : null;
  const resolvedCwd = str(get("cwd", "workspace_root", "directory", "workspace")) ?? firstWorkspacePath;
  const isCursorShell = known?.flavor === "cursor" && eventParam.toLowerCase().replace(/[^a-z]/g, "") === "beforeshellexecution";
  const shellCmd = isCursorShell ? str(field(body, "command", "cmd")) : null;
  const toolInput = get("tool_input", "args", "input", "tool_args", "arguments")
    ?? (nestedCall ? field(nestedCall, "args", "tool_input", "input", "tool_args", "arguments") : undefined)
    ?? (isCursorShell && shellCmd !== null ? (resolvedCwd ? { command: shellCmd, cwd: resolvedCwd } : { command: shellCmd }) : undefined)
    ?? null;
  const tool_name = str(get("tool_name", "tool"))
    ?? (nestedCall ? str(field(nestedCall, "name", "tool_name", "tool")) : null)
    ?? (isCursorShell ? "Shell" : null);
  return {
    harness: known?.harness ?? manifest!.id,
    flavor: known?.flavor ?? "manifest",
    event,
    native_event: eventParam,
    session_id: str(get("session_id", "conversation_id", "sessionID", "thread_id")) ?? "",
    cwd: resolvedCwd,
    transcript_path: str(get("transcript_path")),
    tool_name,
    tool_input: known?.flavor === "antigravity" ? antigravityArgs(toolInput) : toolInput,
    tool_response: toolResponse(known?.flavor ?? "manifest", tool_name, get("tool_response", "tool_output", "output", "result") ?? null),
    call_id: str(get("tool_use_id", "call_id", "callID", "tool_call_id", "toolCallId", "generation_id", "id"))
      ?? (nestedCall ? str(field(nestedCall, "id", "tool_call_id", "call_id")) : null),
    model: str(get("model", "model_id", "modelID")),
    agent_id: str(get("agent_id")),
    continuation_active: !!get("continuation_active", "stop_hook_active") || (typeof body.loop_count === "number" && body.loop_count > 0),
    error: str(get("error")),
    notification: event === "notification" ? { type: notifType, message: notifMsg } : null,
    system: Array.isArray(body.system) ? (body.system as unknown[]).map(String) : null,
    usage: Array.isArray(body.usage) ? (body.usage as unknown[]) : null,
    prompt: str(get("prompt", "user_prompt", "user_input", "user_message")),
    source: str(get("source"))?.toLowerCase().slice(0, 32) ?? null,
    server_url: str(get("server_url")),
  };
}

// ---- Output formatting per harness ------------------------------------------------------------------------------

const ok = (stdout = ""): HookOutput => ({ stdout, stderr: "", exit_code: 0 });
const json = (v: unknown): HookOutput => ok(JSON.stringify(v));

function cap(text: string, flavor: HookInput["flavor"], max: number = CONTEXT_CAP[flavor]): string {
  const n = Math.min(CONTEXT_CAP[flavor], max);
  return text.length <= n ? text : text.slice(0, n - 40) + "\n[Align: message truncated]";
}

const NATIVE_EVENT_NAME: Partial<Record<HookEvent, string>> = { session_start: "SessionStart", prompt: "UserPromptSubmit", pre_tool: "PreToolUse", post_tool: "PostToolUse", post_tool_failure: "PostToolUseFailure" };

export function denyOutput(flavor: HookInput["flavor"], reason: string): HookOutput {
  switch (flavor) {
    case "claude":
    case "codex":
      // Exit 1 fails open in Claude Code; a deny must be the JSON decision AND exit 2 (stderr is what the model sees).
      return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }), stderr: reason, exit_code: 2 };
    case "antigravity":
    case "gemini-cli":
      return json({ decision: "deny", reason });
    case "cursor":
      return json({ permission: "deny", user_message: reason.split("\n")[0]?.slice(0, 160) || reason, agent_message: reason });
    default:
      return json({ decision: "deny", deny: true, reason });
  }
}

/**
 * Whether a hook output denies the tool call, in the harness's own words: Claude Code and Codex exit 2 with
 * hookSpecificOutput.permissionDecision "deny"; Cursor answers permission "deny"; every other flavor decision "deny".
 */
export function isDenyOutput(flavor: HookInput["flavor"], out: HookOutput | null | undefined): boolean {
  if (!out || typeof out.stdout !== "string" || !out.stdout) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const o = parsed as Record<string, unknown>;
  switch (flavor) {
    case "claude":
    case "codex": {
      const h = o.hookSpecificOutput as Record<string, unknown> | undefined;
      return out.exit_code === 2 && !!h && typeof h === "object" && h.permissionDecision === "deny";
    }
    case "cursor":
      return o.permission === "deny";
    default:
      return o.decision === "deny";
  }
}

/** The latch text for a paused session: CALL_PAUSE_TEXT when On a Call paused it, else the supervisor's pause text. */
function latchText(db: Db, session_id: string, reason: string | null, tail: string): string {
  const s = stmt(db, "SELECT pause_origin FROM sessions WHERE session_id = ?").get(session_id) as { pause_origin: string | null } | undefined;
  if (s?.pause_origin === "on_a_call") return CALL_PAUSE_TEXT;
  return `Align: this session is paused by the supervisor${reason ? ` (${reason})` : ""}.${tail}`;
}

function contextOutput(input: HookInput, text: string): HookOutput {
  if (!text) {
    if (input.flavor === "cursor") return json({});
    return input.flavor === "antigravity" || input.flavor === "gemini-cli" || input.flavor === "opencode" || input.flavor === "manifest" ? json({}) : ok();
  }
  const t = cap(text, input.flavor);
  switch (input.flavor) {
    case "claude":
    case "codex":
      return json({ hookSpecificOutput: { hookEventName: NATIVE_EVENT_NAME[input.event] ?? input.native_event, additionalContext: t } });
    case "gemini-cli":
      return json({ hookSpecificOutput: { hookEventName: input.native_event, additionalContext: t } });
    case "cursor":
      return json({ additional_context: t });
    case "antigravity":
      // Antigravity PostToolUse cannot inject; only PreInvocation can, via injectSteps.
      return input.event === "pre_invocation" ? json({ injectSteps: [{ systemMessage: { systemMessage: t } }] }) : json({});
    default:
      return json({ context: t, append_system: [t] });
  }
}

function stopContinue(input: HookInput, text: string): HookOutput {
  const t = cap(text, input.flavor);
  switch (input.flavor) {
    case "claude":
    case "codex":
      return json({ decision: "block", reason: t });
    case "antigravity":
      return json({ decision: "continue", reason: t });
    case "cursor":
      return json({ followup_message: t });
    case "gemini-cli":
      return json({ decision: "deny", reason: t });
    default:
      return json({ decision: "continue", wake_prompt: t, reason: t });
  }
}

// ---- Delivery -------------------------------------------------------------------------------------------------------

/**
 * The steering source a delivered message adds to the session's record. A message from another agent session is kept
 * as kind "agent_peer_message", labeled with its id and sender, with the text the session saw (the peer header and the
 * untrusted envelope), so the record never shows it as something Align or the person said.
 */
function deliveredSource(db: Db, msg: MessageRow, captured_via: string): SourceInput {
  if (msg.origin !== "agent_peer") return { kind: "align_injection", label: msg.message_id, content: msg.body, captured_via };
  const label = peerLabels(db);
  const who = label(msg);
  return { kind: "agent_peer_message", label: `peer:${msg.message_id} from ${who ? `agent session ${who}` : "agent session"}`, content: formatMessages([msg], label), captured_via };
}

export function recordSteeringDelivery(db: Db, input: Pick<HookInput, "session_id" | "harness" | "native_event" | "cwd">, msg: MessageRow, now: number): void {
  ingestEvent(db, { ts: now, session_id: input.session_id, harness: input.harness, kind: "steer_delivered", tool_name: msg.mode, target: msg.message_id, status: "ok", cwd: input.cwd }, now);
  updateSessionSteering(db, input.session_id, { append: deliveredSource(db, msg, `${input.harness}:${input.native_event}`) }, now);
}

function deliver(db: Db, input: HookInput, modes: Mode[], now: number): MessageRow[] {
  const msgs = drain(db, input.session_id, modes, `${input.harness}:${input.native_event}`, now);
  for (const m of msgs) recordSteeringDelivery(db, input, m, now);
  return msgs;
}

/** The apps whose hooks say when a session starts, so a first event that is anything else came partway through one. */
const SAYS_START: ReadonlySet<HookInput["flavor"]> = new Set<HookInput["flavor"]>(["claude", "codex", "cursor", "gemini-cli"]);
/** A session's own start. A resumed or compacted one was already under way. */
const isStart = (input: HookInput): boolean => input.event === "session_start" && input.source !== "resume" && input.source !== "compact";
/**
 * Sessions this process saw start and has not taken over yet. Claude Code's installed hooks say only at a tool call
 * that completions follow it (legacy, above), so the takeover comes later than the start.
 */
const sawStart = new Set<string>();
const SAW_START_MAX = 1000;

function ensureSession(db: Db, input: HookInput, now: number) {
  // Hooks are the authoritative record for this session's tool calls; the transcript tailer defers to them. A legacy
  // hook set has no PostToolUse, so it never takes the record over from the tailer.
  const tookOver = !input.legacy
    && Number(stmt(db, "UPDATE sessions SET capture_tier = 'native' WHERE session_id = ? AND capture_tier = 'watcher'").run(input.session_id).changes) > 0;
  const session = touchSession(db, { session_id: input.session_id, harness: input.harness, capture_tier: input.legacy ? "watcher" : input.flavor === "manifest" ? "manifest" : "native", cwd: input.cwd, model: input.model, transcript_path: input.transcript_path, kind: "control", status: "ok" }, now);
  // Hooks that begin partway through a session (Align installed, or its service started, while the agent worked) miss
  // what came before. The time they began is kept until the transcript has filled that in (tailer.ts), and the brief
  // and the log say the record is partial meanwhile (LIM-2597).
  if (session.created && isStart(input)) {
    sawStart.add(input.session_id);
    if (sawStart.size > SAW_START_MAX) sawStart.delete(sawStart.values().next().value!);
  }
  if (!input.legacy && (tookOver || session.created) && SAYS_START.has(input.flavor) && !isStart(input) && !sawStart.delete(input.session_id)) {
    stmt(db, "UPDATE sessions SET recorded_from = ? WHERE session_id = ? AND recorded_from IS NULL").run(now, input.session_id);
  }
  if (input.flavor === "opencode" && input.server_url !== null) {
    stmt(db, "UPDATE sessions SET wake_url = ? WHERE session_id = ?").run(safeWakeUrl(input.server_url), input.session_id);
  }
  return session;
}

function captureRulesIfNew(db: Db, input: HookInput, now: number, force = false): void {
  const s = stmt(db, "SELECT repo_root, cwd, current_steering_id FROM sessions WHERE session_id = ?").get(input.session_id) as any;
  if (!s || (s.current_steering_id && !force)) return;
  const rules = captureRepoRules(s.repo_root, s.cwd);
  if (rules.length) updateSessionSteering(db, input.session_id, { kind: "repo_rule", sources: rules }, now);
}

function exitCodeOf(resp: unknown): number | null {
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, any>;
    for (const v of [r.exit_code, r.exitCode, r.returncode, r.metadata?.exit_code, r.metadata?.exitCode, r.metadata?.exit]) if (Number.isInteger(v)) return v;
    if (typeof r.output === "string") return exitCodeOf(r.output);
    return null;
  }
  if (typeof resp === "string") {
    const m = /(?:Exit code|exit_code|Process exited with code)["':\s]+(-?\d+)/i.exec(resp);
    return m ? Number(m[1]) : null;
  }
  return null;
}

function failedFlag(resp: unknown): boolean {
  if (!resp || typeof resp !== "object") return false;
  const r = resp as Record<string, unknown>;
  return r.is_error === true || r.isError === true || r.success === false || (typeof r.error === "string" ? r.error.length > 0 : typeof r.error === "object" && r.error !== null);
}

const callIdFor = (input: HookInput, i: number, n: number) => (input.call_id ? (n > 1 ? `${input.call_id}#${i}` : input.call_id) : null);

/**
 * The row the log reader already stored for this call (workers/tailer.ts), when its hook comes late: the call is
 * stored once. Only the apps whose logs name each call by the id their hooks send. A denied row is left out: the app
 * may make the same call again once the person approved it.
 */
function storedCall(db: Db, input: HookInput, call_id: string | null): { status: string; span_id: string } | undefined {
  if (!call_id || (input.flavor !== "claude" && input.flavor !== "codex")) return undefined;
  return stmt(db, "SELECT status, span_id FROM exec_events WHERE session_id = ? AND call_id = ? AND status <> 'denied' ORDER BY status = 'started' LIMIT 1").get(input.session_id, call_id) as { status: string; span_id: string } | undefined;
}

function recordToolAttempt(db: Db, input: HookInput, tool: ReturnType<typeof normalizeTool>, now: number, status: EventStatus, error?: string): { span_id: string }[] {
  const record = toolEventRecorder(db, input.tool_input, now);
  const base = { ts: now, session_id: input.session_id, subagent_id: input.agent_id, harness: input.harness, cwd: input.cwd, model: input.model, tool_name: input.tool_name };
  // Gather file state outside the write lock, then commit all rows for this attempt together.
  const hashes = tool.items.map(item => item.kind === "file_edit" ? hashFile(item.target) : null);
  return tx(db, () => tool.items.map((item, i) => {
    const call_id = callIdFor(input, i, tool.items.length);
    const stored = storedCall(db, input, call_id);
    if (stored && (status === "started" || stored.status !== "started")) return stored;
    return record({ ...base, folder: item.folder, kind: item.kind, call_id, target: item.target, status, error, file_hash_before: hashes[i] });
  }));
}

export function recordSteeringInterrupt(db: Db, input: HookInput, now: number): void {
  const session = ensureSession(db, input, now);
  const tool = normalizeTool(input.tool_name, input.tool_input, session.cwd);
  recordToolAttempt(db, input, tool, now, "denied", "supervisor interrupt");
}

/**
 * Every item a tool call names, as the guardrails and the mission guard check them: normalizeTool's items plus, for a
 * Codex code-mode script, each command and file the script names (recorded once, checked in full). `base` is
 * normalizeTool's items when the caller has them already.
 */
export function toolItems(input: Pick<HookInput, "tool_name" | "tool_input">, cwd: string | null, base?: readonly ToolItem[]): ToolItem[] {
  const items = base ?? normalizeTool(input.tool_name, input.tool_input, cwd).items;
  return [...items, ...(isCodeModeScript(input.tool_name, input.tool_input) ? normalizeTool(input.tool_name, input.tool_input, cwd, { expandCodeMode: true }).items : [])];
}

/**
 * Filled by handleHook for align-d. `taken`: for a PreToolUse call the mission guard let through, the approvals it took
 * (GuardResult.taken); align-d gives them back when the answer cannot be delivered to the hook client
 * (releaseApprovals). `evaluated`: whether align-d decided this call itself, so its reply may carry the
 * x-align-evaluated header (B4.2) that tells the hook client to skip its offline lock check: false for a call
 * handleHook did not read (no session id) and for a PreToolUse the mission guard did not check. `held`: a stop the
 * Proof Gate held (a bounce), with its gate columns before and after; align-d undoes it when the answer cannot be
 * delivered (releaseHeldStop), since the client then lets the stop through.
 */
export interface HookSink { taken: string[]; evaluated: boolean; held?: HeldStop | null }

/** A stop the Proof Gate held: the session, the stop's time, and its gate columns before and after the hold. */
export interface HeldStop { session_id: string; at: number; before: GateMark; after: GateMark }

/**
 * The answer to a held stop never reached the hook client (it stopped waiting and let the stop through), so the turn
 * ended unseen by the model: the bounce is taken back (verify-gate.ts undoGateHold, only while nothing changed the gate
 * since) and the session is marked idle at the stop's time, as an unheld stop is. Returns whether it undid the hold.
 */
export function releaseHeldStop(db: Db, held: HeldStop): boolean {
  return tx(db, () => {
    if (!undoGateHold(db, held.session_id, held.before, held.after)) return false;
    markIdle(db, held.session_id, held.at);
    return true;
  });
}

/**
 * handleHook's trailing options (B4.1 as amended by PR 3): what align-d passes besides the positional flags.
 * `readsMission` (PR 4, default !observeOnly): the client reads reply.mission (request header x-align-mission: 1), so in
 * observe mode the Proof Gate runs at a stop and a hold comes back as mission.stop_continue. Without it, observe mode
 * never runs the gate (the client could not show its answer, and its counter would be spent for nothing). `sendEnv`: the
 * variables around the agent's shell that change where a send goes (engine/send-env.ts), null from an older client.
 */
export interface HookOptions { sink?: HookSink; readsMission?: boolean; sendEnv?: Readonly<Record<string, string>> | null }

function preTool(db: Db, home: string | null, input: HookInput, now: number, observeOnly: boolean, deniedReason: string | null, enforceGuardrails: boolean, enforceGate: boolean,
  enforceMission: boolean, opts: HookOptions): HookOutput {
  const { sink } = opts;
  const session = ensureSession(db, input, now);
  captureRulesIfNew(db, input, now);
  const tool = normalizeTool(input.tool_name, input.tool_input, session.cwd);
  const record = (status: EventStatus, error?: string) => recordToolAttempt(db, input, tool, now, status, error);
  if (deniedReason) {
    record("denied", deniedReason);
    return contextOutput(input, "");
  }

  if (!observeOnly) {
    const latch = latchFor(db, input.session_id);
    if (latch.paused) {
      const reason = latchText(db, input.session_id, latch.reason, " Do not retry; wait for the supervisor to resume it.");
      record("denied", "paused");
      return denyOutput(input.flavor, reason);
    }
    // Interrupts reach the model through a denied tool call, the one channel every harness honors mid-turn.
    if (!input.agent_id) {
      const interrupts = deliver(db, input, ["mid_turn_interrupt"], now);
      if (interrupts.length) {
        record("denied", "supervisor interrupt");
        // A message from another agent session is not the supervisor's: the closing line says where it came from.
        const tail = interrupts.some((m) => m.origin === "agent_peer")
          ? "This tool call was not run. Read the message above before continuing; a message marked as from another agent session did not come from the person."
          : "This tool call was not run. Follow the supervisor's message before continuing.";
        return denyOutput(input.flavor, `${formatMessages(interrupts, peerLabels(db))}\n\n${tail}`);
      }
    }
  }
  // A Codex code-mode script is recorded once (its nested calls fire their own hooks), but every command and file it
  // names is checked, so a blocked git push inside the script stops the whole script.
  const checkItems = toolItems(input, session.cwd, tool.items);
  // The mission guard (B4.3 step 2): On a Call, tamper, own commands, boundaries, scope modes and Mission Pass. It
  // runs for every client that reads a denial (enforceMission), whatever the daemon's mode. An allow may have spent the
  // person's single-use approvals (GuardResult.taken): a later refusal below gives them back, since the call never ran.
  let allowed: GuardResult | null = null;
  const refuseAfterGuard = () => {
    releaseGuardApprovals(db, allowed, now);
    allowed = null;
  };
  if (enforceMission && home) {
    const cwd = input.cwd ?? session.cwd ?? null;
    // A shell tool told to run its command in another folder (workdir, directory, Cwd) is read as run there (F1-2).
    const guard = checkMission(db, home, guardVerifier(), {
      harness: input.harness, flavor: input.flavor, tool_name: input.tool_name, tool_input: input.tool_input, cwd,
      items: withCommandFolders(checkItems, cwd), session_id: input.session_id, call_id: input.call_id,
    }, {
      session_id: input.session_id, mission_id: session.mission_id ?? null, workstream_id: session.workstream_id, repo_root: session.repo_root ?? null, git_branch: session.git_branch ?? null,
    }, now, { sendEnv: opts.sendEnv ?? undefined });
    // The guard decided this call, so the reply may say it was checked. One it failed on is left to the client's offline
    // check, which reads the lock mirror.
    if (sink) sink.evaluated = guard.unchecked !== true;
    if (guard.decision === "deny") {
      record("denied", GUARD_LAYER_LABELS[guard.layer ?? "error"]);
      return denyOutput(input.flavor, guard.reason ?? "Align: this call is not allowed by a lock.");
    }
    allowed = guard;
  }
  // Everything below runs after the guard may have spent the person's approvals. If any of it throws (a database write
  // that fails: SQLITE_BUSY past the timeout, a full disk), align-d answers without x-align-evaluated and the client's
  // offline check decides, which refuses a send or push under any lock: the call does not run on this answer, so the
  // approvals are given back here and the person does not have to approve the same send again. They reach the sink
  // only once nothing below can fail.
  try {
    return afterGuard(db, home, input, now, observeOnly, enforceGuardrails, enforceGate, session, tool, checkItems, record, refuseAfterGuard, () => allowed, sink);
  } catch (err) {
    refuseAfterGuard();
    throw err;
  }
}

/** preTool after the mission guard allowed the call: the v3 gate, guardrails, the started row, escalations, advisories. */
function afterGuard(
  db: Db, home: string | null, input: HookInput, now: number, observeOnly: boolean, enforceGuardrails: boolean, enforceGate: boolean,
  session: ReturnType<typeof ensureSession>, tool: ReturnType<typeof normalizeTool>, checkItems: ToolItem[], record: (status: EventStatus, error?: string) => ReturnType<typeof recordToolAttempt>,
  refuseAfterGuard: () => void, allowed: () => GuardResult | null, sink: HookSink | undefined,
): HookOutput {
  // The v3 gate: an agent started in a shell is pointed at the Align tools, the directory holding Align's keys is
  // closed, and the commands that widen what Align may do are left to the person. The hook client has applied it
  // already and reported a denial above. This is the same check for a client that asks the daemon to decide. With
  // v3 never turned on it is one look at one path.
  if (enforceGate && home && gateArmed(home)) {
    const gate = gateCall(home, { tool_name: input.tool_name, tool_input: input.tool_input, cwd: input.cwd ?? session.cwd ?? null });
    if (gate) {
      refuseAfterGuard();
      record("denied", "v3 gate");
      return denyOutput(input.flavor, gate);
    }
  }
  if (!observeOnly || enforceGuardrails) {
    for (const it of checkItems) {
      const check = checkGuardrails(db, { session_id: input.session_id, workstream_id: session.workstream_id, repo_root: session.repo_root, cwd: callFolder(input.tool_input, input.cwd ?? session.cwd), harness: input.harness, model: input.model ?? session.model, kind: it.kind, tool_name: input.tool_name, target: it.target });
      if (check.decision === "deny") {
        refuseAfterGuard();
        record("denied", check.reason ?? "guardrail");
        return denyOutput(input.flavor, `Align guardrail: ${check.reason}. This tool call was not run.`);
      }
    }
  }
  // Legacy hook sets never report completions, so their calls are left to the transcript tailer.
  const rows = input.legacy ? [] : record("started");
  if (tool.escalation) {
    const kind = tool.escalation.options.length > 1 ? "decision_fork" : "clarification";
    openEscalation(db, { id: input.call_id ? `esc_${input.call_id}` : undefined, session_id: input.session_id, harness: input.harness, workstream_id: session.workstream_id, kind, question: tool.escalation.question, options: tool.escalation.options, context_span_id: rows[0]?.span_id }, now);
  }
  // Context injected into a subagent's call stays inside the subagent, so advisories wait for the main agent.
  const out = !observeOnly && (input.flavor === "claude" || input.flavor === "codex") && !input.agent_id
    ? contextOutput(input, formatMessages(deliver(db, input, ["mid_turn_advisory"], now), peerLabels(db)))
    : input.flavor === "antigravity" || input.flavor === "opencode" || input.flavor === "manifest" ? json({}) : ok();
  if (sink) sink.taken.push(...(allowed()?.taken ?? []));
  return out;
}

let devtoolsEvidenceFaultLogged = false;

function postTool(db: Db, home: string | null, input: HookInput, now: number, observeOnly: boolean): HookOutput {
  const session = ensureSession(db, input, now);
  const tool = normalizeTool(input.tool_name, input.tool_input, session.cwd);
  const code = exitCodeOf(input.tool_response);
  // The raw arguments, as the started row and the transcript reader pass them (tailer.ts): the ledger classifies an MCP
  // send from them (recipient, subject, payload hash), so the result settles the row the hold and approval used. A
  // Codex code-mode script's arguments are its source text, not a call's, so they are left out as the tailer does.
  const args = isCodeModeScript(input.tool_name, input.tool_input) ? null : input.tool_input;
  const isDevtools = input.event === "post_tool" && isDevtoolsToolName(input.tool_name);
  const record = toolEventRecorder(db, args, now);
  let sawOkDevtools = false;
  tool.items.forEach((it, i) => {
    const t = it.target;
    const call_id = callIdFor(input, i, tool.items.length);
    if ((storedCall(db, input, call_id)?.status ?? "started") !== "started") return;
    const before = call_id
      ? ((stmt(db, "SELECT file_hash_before FROM exec_events WHERE session_id = ? AND call_id = ? AND status = 'started' ORDER BY event_id DESC LIMIT 1").get(input.session_id, call_id) as any)?.file_hash_before ?? null)
      : null;
    const after = it.kind === "file_edit" ? hashFile(t) : null;
    let status: EventStatus;
    // A file a shell command writes counts by its content, whatever the command's exit status (it may write, then fail).
    if (it.via === "shell") status = before && after && before !== after ? "ok" : "unconfirmed";
    else if (input.event === "post_tool_failure" || failedFlag(input.tool_response) || (code != null && code !== 0)) status = "error";
    // The command went on in the background (run_in_background, moved there by the person or by a time limit): it has
    // not finished, so it proved nothing yet. Its arguments may show no background flag, so the Proof Gate reads this.
    else if ((it.kind === "shell" || it.kind === "git") && shellResponseBackgrounded(input.tool_response)) status = "unconfirmed";
    else if (it.kind === "file_edit" && input.flavor !== "claude") status = before && after && before === after ? "unconfirmed" : "ok"; // Codex has no success flag: confirm by content
    else if ((it.kind === "shell" || it.kind === "git") && code == null && input.flavor === "codex") status = "unconfirmed";
    else status = "ok";
    if (isDevtools && it.kind === "mcp" && status === "ok") sawOkDevtools = true;
    record({
      ts: now, session_id: input.session_id, subagent_id: input.agent_id, harness: input.harness, cwd: input.cwd, folder: it.folder, model: input.model, call_id, kind: it.kind, tool_name: input.tool_name,
      target: t, status, exit_code: it.via === "shell" ? null : code, exit_unknown: code === null && input.flavor !== "claude", error: status === "error" ? input.error ?? (typeof input.tool_response === "string" ? input.tool_response : null) ?? `exit ${code}` : null,
      file_hash_before: before, file_hash_after: after, output: it.kind === "shell" || it.kind === "git" || it.kind === "mcp" ? outputText(input.tool_response) : null,
      skip_ui_evidence: isDevtools,
    });
  });
  // Passive UI evidence capture (D2): fast-path skipped for all non-devtools tools; fail-open on errors.
  if (sawOkDevtools) {
    try {
      captureDevtoolsPostToolUse(
        db,
        home,
        {
          session_id: input.session_id,
          mission_id: session.mission_id,
          cwd: input.cwd ?? session.cwd,
          repo_root: session.repo_root,
          tool_name: input.tool_name,
          tool_input: args,
          tool_response: input.tool_response,
        },
        now,
      );
    } catch (err) {
      if (!devtoolsEvidenceFaultLogged) {
        devtoolsEvidenceFaultLogged = true;
        process.stderr.write(`align-d: passive UI evidence capture failed and was skipped: ${(err as Error)?.message ?? String(err)}\n`);
      }
    }
  }
  if (tool.escalation) resolveOpenEscalations(db, input.session_id, "answered", now, input.call_id ? `esc_${input.call_id}` : undefined);
  answerPermissionPrompts(db, input.session_id, { call_id: input.call_id ?? null, tool_name: input.tool_name ?? null }, now);
  if (!observeOnly && input.flavor === "claude" && !input.agent_id) return contextOutput(input, formatMessages(deliver(db, input, ["mid_turn_advisory"], now), peerLabels(db)));
  return input.flavor === "antigravity" || input.flavor === "opencode" || input.flavor === "manifest" ? json({}) : ok();
}

function recordUsage(db: Db, input: HookInput, now: number): number {
  let n = 0;
  for (const raw of input.usage ?? []) {
    const u = raw as Record<string, any>;
    const id = str(u.id ?? u.message_id);
    const model = str(u.modelID ?? u.model);
    if (!id || !model) continue;
    const t = u.tokens ?? u;
    // A harness-computed `cost` (OpenCode prices from its own model table) is an estimate, not a provider charge, so it
    // is not used as metered; Align estimates from the exact tokens instead.
    recordSpend(db, {
      request_key: `${input.harness}:${input.session_id}:${id}`,
      ts: typeof u.time === "number" ? u.time : typeof u.ts === "number" ? u.ts : now,
      session_id: input.session_id, harness: input.harness, provider: str(u.providerID ?? u.provider) ?? providerForModel(model), model,
      input_tokens: t.input ?? 0, output_tokens: (t.output ?? 0) + (t.reasoning ?? 0), cache_read_tokens: t.cache?.read ?? t.cache_read ?? 0,
      cache_write_unsplit: t.cache?.write ?? t.cache_write ?? 0, source: `${input.harness}:hook-usage`,
    });
    n++;
  }
  return n;
}

/**
 * Why a tool call that names no session may not run, or null. Workstream and repository rules are checked against its
 * folder. A block rule on one session of the same app, or on folders when the call names none, cannot be checked.
 * Nothing is recorded: the ledger keeps calls by session.
 */
function sessionlessDenial(db: Db, input: HookInput): string | null {
  const rules = stmt(db,
    `SELECT g.scope, s.harness FROM guardrails g LEFT JOIN sessions s ON g.scope = 'session' AND s.session_id = g.target_id
     WHERE g.active = 1 AND g.enforcement = 'block' AND g.rule_type <> 'intent_note'`,
  ).all() as unknown as { scope: string; harness: string | null }[];
  if (!rules.length) return null;
  if (input.cwd) {
    const repo = resolveRepo(input.cwd);
    const workstreams = new Set([ledgerWorkstreamId(db, repo.repo_root, repo.git_branch, input.cwd)]);
    // Outside git the work may be kept under any folder above this one.
    if (!repo.repo_root) for (let d = path.resolve(input.cwd); d !== path.dirname(d); d = path.dirname(d)) workstreams.add(workstreamId(null, null, d));
    const items = [false, isCodeModeScript(input.tool_name, input.tool_input)]
      .flatMap((expandCodeMode, i) => (i && !expandCodeMode ? [] : normalizeTool(input.tool_name, input.tool_input, input.cwd, { expandCodeMode }).items));
    for (const workstream_id of workstreams) for (const it of items) {
      const check = checkGuardrails(db, { session_id: "", workstream_id, repo_root: repo.repo_root, cwd: callFolder(input.tool_input, input.cwd), harness: input.harness, model: input.model, kind: it.kind, tool_name: input.tool_name, target: it.target });
      if (check.decision === "deny") return `Align guardrail: ${check.reason}. This tool call was not run.`;
    }
  }
  const missing = rules.some((r) => r.scope === "session" && (!r.harness || r.harness === input.harness)) ? "session"
    : !input.cwd && rules.some((r) => r.scope !== "session") ? "folder" : null;
  return missing && `Align: a block rule may cover this action, and Align could not check it because the app did not say which ${missing} it belongs to. `
    + "This action was not run. That does not mean a rule was broken. The person at this computer can see the rules with `align supervise guardrail list`.";
}

let gateFaultLogged = false;

/**
 * The Proof Gate's text when it holds this stop (proofGate gave a bounce), else null. A paused session is never held:
 * it is waiting for the person, so asking it to keep working would only spend its bounces on denied tool calls
 * (deniedReason is set when the observe client found the pause file; latches hold align-d's own pause). A fault in the
 * gate lets the stop through and is logged once per process, so the stop's other work (markIdle, a stop_gate message)
 * still happens.
 */
function gateHold(db: Db, input: HookInput, now: number, deniedReason: string | null): string | null {
  try {
    if (deniedReason || latchFor(db, input.session_id).paused) return null;
    const v = proofGate(db, input, now);
    return v.kind === "bounce" ? v.text : null;
  } catch (err) {
    if (!gateFaultLogged) {
      gateFaultLogged = true;
      process.stderr.write(`align-d: proof gate check failed, the stop was let through: ${(err as Error)?.message ?? String(err)}\n`);
    }
    return null;
  }
}

export function handleHook(db: Db, home: string | null, input: HookInput, now = Date.now(), observeOnly = false, deniedReason: string | null = null, enforceGuardrails = false,
  enforceGate = !observeOnly || enforceGuardrails, enforceMission = enforceGate, opts: HookOptions = {}): HookOutput {
  const sink = opts.sink;
  const readsMission = opts.readsMission ?? !observeOnly;
  if (!input.session_id && input.event === "pre_tool" && enforceGuardrails) {
    const reason = sessionlessDenial(db, input);
    if (reason) return denyOutput(input.flavor, reason);
  }
  // Not read without a session id, so not checked either: the hook client's offline lock check decides a PreToolUse.
  if (!input.session_id) return input.flavor === "claude" || input.flavor === "codex" ? ok() : json({});
  // Only a PreToolUse is checked; preTool says so once the mission guard has run.
  if (sink && input.event !== "pre_tool") sink.evaluated = true;
  switch (input.event) {
    case "ignore":
      return ok();
    case "session_start": {
      const session = ensureSession(db, input, now);
      // A worker that starts inside a lane worktree nobody has claimed becomes the lane's owner (PR 4, lanes.ts).
      claimLaneOwner(db, input.session_id, input.harness, input.cwd ?? session.cwd ?? null, now);
      // A compacted session starts again with source "compact": count it. Nothing reads the count yet (the handoff
      // trigger uses input.source directly, and the audit does not read it); it is kept for a later reader.
      if (input.source === "compact") stmt(db, "UPDATE sessions SET compaction_count = compaction_count + 1 WHERE session_id = ?").run(input.session_id);
      captureRulesIfNew(db, input, now, true);
      if (observeOnly) return contextOutput(input, "");
      const g = guardrailContext(db, input.session_id).text;
      const msgs = formatMessages(deliver(db, input, ["next_turn"], now), peerLabels(db));
      return contextOutput(input, [g, msgs].filter(Boolean).join("\n\n"));
    }
    case "prompt": {
      // The prompt of a paused session is refused, here or by the hook itself: it starts no turn and answers no question.
      const latch = latchFor(db, input.session_id);
      if (!latch.paused) ensureSession(db, input, now);
      captureRulesIfNew(db, input, now);
      recordPrompt(db, input.session_id, input.prompt, now);
      // A prompt starts a new stop sequence: the Proof Gate's bounce counter starts again (B4.5).
      resetGate(db, input.session_id);
      if (observeOnly) {
        if (!latch.paused) resolveOpenEscalations(db, input.session_id, "dismissed", now);
        return contextOutput(input, "");
      }
      if (latch.paused) {
        const reason = latchText(db, input.session_id, latch.reason, "");
        return input.flavor === "claude" || input.flavor === "codex" ? json({ decision: "block", reason }) : json({ decision: "deny", reason });
      }
      resolveOpenEscalations(db, input.session_id, "dismissed", now);
      // A message the SendMessage relay delivered arrives inside this prompt: confirm it once and do not inject it
      // again. Other pending messages are delivered as usual.
      for (const id of quotedMessageIds(input.prompt)) {
        if (!confirmRelayDelivery(db, input.session_id, id, now)) continue;
        const m = stmt(db, "SELECT * FROM mailbox_messages WHERE message_id = ?").get(id) as unknown as MessageRow;
        ingestEvent(db, { ts: now, session_id: input.session_id, harness: input.harness, kind: "steer_delivered", tool_name: m.mode, target: id, status: "ok", cwd: input.cwd }, now);
        updateSessionSteering(db, input.session_id, { append: deliveredSource(db, m, "claude:send_message") }, now);
      }
      return contextOutput(input, formatMessages(deliver(db, input, ["next_turn", "mid_turn_advisory"], now), peerLabels(db)));
    }
    case "pre_tool":
      return preTool(db, home, input, now, observeOnly, deniedReason, enforceGuardrails, enforceGate, enforceMission, opts);
    case "post_tool":
    case "post_tool_failure":
      return postTool(db, home, input, now, observeOnly);
    case "pre_invocation": {
      ensureSession(db, input, now);
      captureRulesIfNew(db, input, now);
      recordPrompt(db, input.session_id, input.prompt, now);
      if (observeOnly) return contextOutput(input, "");
      return contextOutput(input, formatMessages(deliver(db, input, ["mid_turn_interrupt", "mid_turn_advisory", "next_turn"], now), peerLabels(db)));
    }
    case "system_transform": {
      ensureSession(db, input, now);
      captureRulesIfNew(db, input, now);
      if (input.system?.length) {
        updateSessionSteering(db, input.session_id, { kind: "wire_system", sources: input.system.map((t, i) => ({ kind: "wire_system" as const, label: `system[${i}]`, content: t, captured_via: `${input.harness}:system.transform` })) }, now);
      }
      if (observeOnly) return json({});
      const latch = latchFor(db, input.session_id);
      const msgs = formatMessages(deliver(db, input, ["mid_turn_interrupt", "mid_turn_advisory", "next_turn"], now), peerLabels(db));
      const text = [latch.paused ? latchText(db, input.session_id, latch.reason, " Stop and wait.") : "", msgs].filter(Boolean).join("\n\n");
      return json(text ? { append_system: [cap(text, input.flavor)] } : {});
    }
    case "stop":
    case "idle": {
      ensureSession(db, input, now);
      // The Proof Gate (B4.5): a session that changed code stops only after its mission's check passed. It runs even
      // when continuation_active is set (its own counter, sessions.proof_gate_retries, stops it after 3 bounces), and
      // its hold wins over a stop_gate message, which stays queued for a later stop.
      const gated = !input.agent_id && (!observeOnly || readsMission);
      const before = gated && sink ? gateMark(db, input.session_id) : null;
      const held = gated ? gateHold(db, input, now, deniedReason) : null;
      if (held !== null && sink && before) {
        const after = gateMark(db, input.session_id);
        if (after) sink.held = { session_id: input.session_id, at: now, before, after };
      }
      // The turn ended: the session now waits at its prompt, which makes it a target for active wake-up. A stop the gate
      // holds does not: the session goes on working (the bounce continues its turn), so it is not marked idle, or a
      // wake or re-push would deliver a queued task into the continuation. Its open calls end either way.
      if (!input.agent_id) {
        if (held === null) markIdle(db, input.session_id, now);
        else endOpenCalls(db, input.session_id, now);
      }
      if (held !== null) {
        if (!observeOnly) return stopContinue(input, held);
        return { ...contextOutput(input, ""), mission: { stop_continue: cap(held, input.flavor, MISSION_STOP_MAX_CHARS) } };
      }
      // A stop hook that keeps the loop alive must not do it twice in a row, or the agent never stops.
      if (observeOnly || input.continuation_active) return contextOutput(input, "");
      const modes: Mode[] = input.event === "idle" ? ["stop_gate", "next_turn"] : ["stop_gate"];
      const msgs = deliver(db, input, modes, now);
      if (msgs.length) return stopContinue(input, formatMessages(msgs, peerLabels(db)));
      return input.flavor === "claude" || input.flavor === "codex" ? ok() : json({});
    }
    case "stop_failure": {
      ensureSession(db, input, now);
      ingestEvent(db, { ts: now, session_id: input.session_id, harness: input.harness, kind: "control", tool_name: "StopFailure", target: "turn", status: "error", error: input.error }, now);
      // The turn ended, in an error: the session waits at its prompt as after any stop (no Stop hook follows this
      // one), so it is marked idle and its open calls end. A subagent's failure does not end its parent's turn.
      if (!input.agent_id) markIdle(db, input.session_id, now);
      return ok();
    }
    case "notification": {
      const session = ensureSession(db, input, now);
      const msg = input.notification?.message ?? "";
      if (/permission/i.test(`${input.notification?.type ?? ""} ${msg}`) || input.native_event.toLowerCase() === "permissionrequest") {
        openPermissionPrompt(db, { session_id: input.session_id, harness: input.harness, workstream_id: session.workstream_id, question: msg || `Permission requested for ${input.tool_name ?? "a tool"}` }, now);
      }
      return ok();
    }
    case "usage": {
      ensureSession(db, input, now);
      return json({ recorded: recordUsage(db, input, now) });
    }
  }
}
