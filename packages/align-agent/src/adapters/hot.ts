// Hook-safe hot-path adapter definitions and lookup registry.
// Strictly imports only types.ts and shared/hook-wire.ts (Node built-ins only) so hook.js stays
// offline, zero-credential, and well under the 150 ms p95 / 300 ms hard deadline.
import {
  extractCodexPatchPaths,
  extractFilePaths,
  firstNonEmptyString,
  pickField,
  safeObj,
  safeString,
  shortUserDenyReason,
  truncateContext,
  unwrapDoubleEncodedArgs,
} from "./shared/hook-wire.ts";
import type {
  BuiltinHarnessId,
  CanonicalEventKind,
  CanonicalHookEvent,
  CanonicalToolCall,
  FormattedHookResponse,
  HookDecision,
  HotHarnessAdapter,
} from "./types.ts";

const DEFAULT_DENY_REASON =
  "Align: this session is blocked by an active Align policy or stop latch. Tell the user and wait for instructions.";

const FILE_PATH_KEYS = ["file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "target_file", "notebook_path"] as const;

function jsonOut(value: Record<string, unknown>, exitCode = 0, stderr = ""): FormattedHookResponse {
  return { stdout: JSON.stringify(value), stderr, exitCode };
}

function emptyOut(): FormattedHookResponse {
  return { stdout: "", stderr: "", exitCode: 0 };
}

function normalizeFlatTool(raw: Record<string, unknown>, fallbackName?: string): CanonicalToolCall | null {
  const name = safeString(pickField(raw, "tool_name", "tool")) ?? fallbackName ?? null;
  if (!name) return null;
  const inputRaw = pickField(raw, "tool_input", "input", "arguments", "args", "tool_args");
  const input = safeObj(inputRaw) ?? (typeof inputRaw === "string" ? inputRaw : null);
  return {
    callId: safeString(pickField(raw, "tool_use_id", "tool_call_id", "call_id", "id")),
    name,
    input,
    response: pickField(raw, "tool_response", "tool_output", "result"),
    error: safeString(pickField(raw, "error")),
  };
}

// ---------- 1. Claude Code ----------

const CLAUDE_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  PostToolUseFailure: "post_tool_failure",
  Stop: "stop",
  StopFailure: "stop_failure",
  Notification: "notification",
};

export const CLAUDE_CODE_HOT: HotHarnessAdapter = {
  id: "claude-code",
  cliFlag: "claude",
  displayName: "Claude Code",
  aliases: ["claude", "claude-code"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: false,
    bypassesPreTool: [],
    promptBlock: true,
    promptContextInject: true,
    midTurnContextInject: true,
    userVisibleToolNotice: true,
    stopLatch: true,
    stopContinue: true,
    postToolVerdict: true,
    localMetering: "exact_tokens",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "Notification"],
  readOnlyTools: new Set(["Read", "Glob", "Grep", "LS"]),
  editTools: new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]),
  shellTools: new Set(["Bash", "PowerShell", "Monitor"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "PreToolUse";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = CLAUDE_EVENTS[nativeEvent];
    // Cursor can import Claude Code's hooks and gives them its own payload. That conversation is Cursor's, and its own
    // hooks answer for it (https://docs.grok.com/build/agents-window/reference/third-party-hooks).
    if (!kind || ["conversation_id", "cursor_version", "hookEventName"].some((field) => raw[field] !== undefined)) return null;
    const isTool = kind === "pre_tool" || kind === "post_tool" || kind === "post_tool_failure";
    const cwd = safeString(raw.cwd) ?? fallbackCwd;
    return {
      harness: "claude-code",
      kind,
      nativeEvent,
      sessionId: safeString(raw.session_id),
      rootTurnId: safeString(raw.prompt_id) ?? safeString(raw.turn_id),
      cwd,
      transcriptPath: safeString(raw.transcript_path),
      model: safeString(raw.model),
      sessionSource: safeString(raw.source),
      prompt: safeString(raw.prompt),
      tool: isTool ? normalizeFlatTool(raw) : null,
      subagentId: safeString(raw.agent_id),
      lastAssistantMessage: safeString(raw.last_assistant_message),
      continuationActive: raw.stop_hook_active === true,
      notification: kind === "notification"
        ? { type: safeString(raw.notification_type), message: safeString(raw.message) }
        : null,
      raw,
    };
  },
  formatHookResponse(event, decision) {
    if (decision.action === "deny") {
      const reason = decision.reason || DEFAULT_DENY_REASON;
      const out: Record<string, unknown> = {
        hookSpecificOutput: {
          hookEventName: event.nativeEvent || "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
      if (decision.userMessage) out.systemMessage = decision.userMessage;
      return jsonOut(out);
    }
    if (decision.action === "block_prompt") {
      return jsonOut({ decision: "block", reason: decision.reason || DEFAULT_DENY_REASON });
    }
    if (decision.action === "continue_stop") {
      return jsonOut({ decision: "block", reason: decision.reason || "" });
    }
    const out: Record<string, unknown> = {};
    if (decision.injectContext) {
      out.hookSpecificOutput = {
        hookEventName: event.nativeEvent,
        additionalContext: truncateContext(decision.injectContext, 9500),
      };
    }
    if (decision.userMessage) {
      out.systemMessage = decision.userMessage;
    }
    return Object.keys(out).length ? jsonOut(out) : emptyOut();
  },
  formatFallbackDeny(_nativeEvent, reason) {
    return jsonOut({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason || DEFAULT_DENY_REASON,
      },
    });
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, ["file_path", "notebook_path"]);
  },
  parseReadPaths(toolName, toolInput, cwd) {
    if (toolName === "Read" && toolInput) return extractFilePaths(toolInput, cwd, ["file_path"]);
    return [];
  },
};

// ---------- 2. OpenAI Codex ----------

const CODEX_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  Stop: "stop",
};

export const CODEX_HOT: HotHarnessAdapter = {
  id: "codex",
  cliFlag: "codex",
  displayName: "Codex",
  aliases: ["codex"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: false,
    bypassesPreTool: ["web_search"],
    promptBlock: true,
    promptContextInject: true,
    midTurnContextInject: true,
    userVisibleToolNotice: false,
    stopLatch: true,
    stopContinue: true,
    postToolVerdict: false,
    localMetering: "exact_tokens",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"],
  readOnlyTools: new Set(["update_plan"]),
  editTools: new Set(["apply_patch", "Edit", "Write"]),
  shellTools: new Set(["Bash", "shell", "exec_command", "exec"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "PreToolUse";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = CODEX_EVENTS[nativeEvent];
    if (!kind) return null;
    const isTool = kind === "pre_tool" || kind === "post_tool";
    return {
      harness: "codex",
      kind,
      nativeEvent,
      sessionId: safeString(raw.session_id),
      rootTurnId: safeString(raw.turn_id) ?? safeString(raw.prompt_id),
      cwd: safeString(raw.cwd) ?? fallbackCwd,
      transcriptPath: safeString(raw.transcript_path),
      model: safeString(raw.model),
      sessionSource: safeString(raw.source),
      prompt: safeString(raw.prompt),
      tool: isTool ? normalizeFlatTool(raw) : null,
      subagentId: safeString(raw.agent_id),
      lastAssistantMessage: safeString(raw.last_assistant_message),
      continuationActive: raw.stop_hook_active === true,
      notification: null,
      raw,
    };
  },
  formatHookResponse(event, decision) {
    // Codex treats continue, stopReason, and suppressOutput on PreToolUse as hook failure (fail-open). Never emit them.
    if (decision.action === "deny") {
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: event.nativeEvent || "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: decision.reason || DEFAULT_DENY_REASON,
        },
      });
    }
    if (decision.action === "block_prompt") {
      return jsonOut({ decision: "block", reason: decision.reason || DEFAULT_DENY_REASON });
    }
    if (decision.action === "continue_stop") {
      return jsonOut({ decision: "block", reason: decision.reason || "" });
    }
    const out: Record<string, unknown> = {};
    if (decision.injectContext) {
      out.hookSpecificOutput = {
        hookEventName: event.nativeEvent,
        additionalContext: truncateContext(decision.injectContext, 9000),
      };
    }
    // User-visible tool notices are not verified on Codex PreToolUse; only emit on session/prompt boundaries.
    if (decision.userMessage && event.kind !== "pre_tool") {
      out.systemMessage = decision.userMessage;
    }
    return Object.keys(out).length ? jsonOut(out) : emptyOut();
  },
  formatFallbackDeny(_nativeEvent, reason) {
    return jsonOut({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason || DEFAULT_DENY_REASON,
      },
    });
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractCodexPatchPaths(toolInput, cwd);
  },
  parseReadPaths() {
    return [];
  },
};

// ---------- 3. Antigravity ----------

const ANTIGRAVITY_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  SessionStart: "session_start",
  PreInvocation: "pre_invocation",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  Stop: "stop",
};

function unwrapAntigravityTool(raw: Record<string, unknown>): CanonicalToolCall | null {
  const nested = safeObj(pickField(raw, "tool_call"));
  const name = safeString(pickField(raw, "tool_name", "tool"))
    ?? (nested ? safeString(pickField(nested, "name", "tool_name", "tool")) : null);
  if (!name) return null;
  const rawInput = pickField(raw, "tool_input", "args", "input", "tool_args", "arguments")
    ?? (nested ? pickField(nested, "args", "tool_input", "input", "tool_args", "arguments") : undefined);
  const input = unwrapDoubleEncodedArgs(rawInput);
  const callId = safeString(pickField(raw, "tool_use_id", "tool_call_id", "call_id"))
    ?? (nested ? safeString(pickField(nested, "id", "call_id", "tool_use_id")) : null);
  return {
    callId,
    name,
    input,
    response: pickField(raw, "tool_response", "tool_output", "result"),
    error: safeString(pickField(raw, "error")),
  };
}

export const ANTIGRAVITY_HOT: HotHarnessAdapter = {
  id: "antigravity",
  cliFlag: "antigravity",
  displayName: "Antigravity",
  aliases: ["antigravity", "agy", "antigravity-client"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: false,
    bypassesPreTool: [],
    promptBlock: true,
    promptContextInject: true,
    midTurnContextInject: false,
    userVisibleToolNotice: false,
    stopLatch: true,
    stopContinue: true,
    postToolVerdict: true,
    localMetering: "exact_tokens",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"],
  readOnlyTools: new Set([
    "read_file",
    "view_file",
    "view_file_outline",
    "view_code_item",
    "find_by_name",
    "grep_search",
    "list_dir",
    "list_resources",
    "read_resource",
  ]),
  editTools: new Set([
    "write_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
  ]),
  shellTools: new Set(["run_command", "run_shell_command", "Bash"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "PreToolUse";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = ANTIGRAVITY_EVENTS[nativeEvent];
    if (!kind) return null;
    const isTool = kind === "pre_tool" || kind === "post_tool";
    const conversation = safeString(pickField(raw, "conversation_id", "session_id"));
    // Sent by the app from 2.38.0 and the command line from 1.5.22; an older one's subagent cannot be told apart.
    const root = safeString(pickField(raw, "root_conversation_id"));
    const own = root && conversation && root !== conversation ? conversation : null;
    const cwd = safeString(pickField(raw, "cwd", "workspace_root", "directory", "workspace"))
      ?? firstNonEmptyString(pickField(raw, "workspace_paths"))
      ?? fallbackCwd;
    const prompt = safeString(pickField(raw, "prompt", "user_prompt", "user_input", "message", "last_user_input"));
    return {
      harness: "antigravity",
      kind,
      nativeEvent,
      sessionId: root ?? conversation,
      ...(own ? { ownSessionId: own } : {}),
      rootTurnId: safeString(pickField(raw, "turn_id", "prompt_id", "invocation_id", "step_index")),
      cwd,
      transcriptPath: safeString(pickField(raw, "transcript_path")),
      model: safeString(pickField(raw, "model", "model_name")),
      sessionSource: safeString(pickField(raw, "source")),
      prompt,
      tool: isTool ? unwrapAntigravityTool(raw) : null,
      subagentId: own ?? safeString(pickField(raw, "agent_id", "subagent_id")),
      lastAssistantMessage: safeString(pickField(raw, "last_assistant_message", "response")),
      continuationActive: pickField(raw, "stop_hook_active") === true || pickField(raw, "continuation_active") === true,
      notification: null,
      raw,
    };
  },
  formatHookResponse(event, decision) {
    // Antigravity requires valid JSON on stdout (never empty string; empty allow is {}).
    if (decision.action === "deny") {
      return jsonOut({ decision: "deny", reason: decision.reason || DEFAULT_DENY_REASON });
    }
    if (decision.action === "block_prompt") {
      // PreInvocation has no `decision`: only "terminate" stops the model call, and the error step is shown, not sent.
      return jsonOut({
        injectSteps: [{ errorMessage: { userMessage: decision.reason || DEFAULT_DENY_REASON } }],
        terminationBehavior: "terminate",
      });
    }
    if (decision.action === "continue_stop") {
      return jsonOut({ decision: "continue", reason: decision.reason || "" });
    }
    if ((event.kind === "session_start" || event.kind === "pre_invocation") && (decision.injectContext || decision.userMessage)) {
      const text = [decision.injectContext, decision.userMessage].filter(Boolean).join("\n\n");
      return jsonOut({
        injectSteps: [{ systemMessage: { systemMessage: truncateContext(text, 9000) } }],
      });
    }
    return jsonOut({});
  },
  formatFallbackDeny(_nativeEvent, reason) {
    return jsonOut({ decision: "deny", reason: reason || DEFAULT_DENY_REASON });
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
  parseReadPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.readOnlyTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
};

// ---------- 4. Cursor ----------

const CURSOR_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  sessionStart: "session_start",
  beforeSubmitPrompt: "prompt",
  preToolUse: "pre_tool",
  beforeShellExecution: "pre_tool",
  postToolUse: "post_tool",
  stop: "stop",
};

/**
 * Grok Build's terminal app runs the hooks of `.cursor/hooks.json` too, by rules of its own
 * (https://docs.grok.com/build/features/hooks): `hookEventName` and `sessionId` in the payload, `decision` where the
 * desktop app reads `permission`, exit code 2 to block, and no text for the model. The desktop app always sends
 * `conversation_id`.
 */
function fromGrokTerminal(raw: Record<string, unknown>): boolean {
  return raw.hookEventName !== undefined && pickField(raw, "conversation_id", "cursor_version") === undefined;
}

/** A refusal in the words of both apps, with the exit code both take for one. */
function cursorRefusal(words: Record<string, unknown>, reason: string): FormattedHookResponse {
  return jsonOut({ ...words, reason }, 2, reason);
}

function parseCursorTool(nativeEvent: string, raw: Record<string, unknown>, cwd: string | null): CanonicalToolCall | null {
  if (nativeEvent === "beforeShellExecution" && !fromGrokTerminal(raw)) {
    const command = safeString(pickField(raw, "command", "cmd")) ?? "";
    const shellCwd = safeString(pickField(raw, "cwd")) ?? cwd;
    return {
      callId: safeString(pickField(raw, "call_id", "tool_call_id", "generation_id")),
      name: "Shell",
      input: shellCwd ? { command, cwd: shellCwd } : { command },
    };
  }
  return normalizeFlatTool(raw);
}

export const CURSOR_HOT: HotHarnessAdapter = {
  id: "cursor",
  cliFlag: "cursor",
  displayName: "Cursor",
  aliases: ["cursor"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: true,
    bypassesPreTool: [],
    promptBlock: true,
    promptContextInject: false,
    midTurnContextInject: false,
    postToolContextInject: true,
    userVisibleToolNotice: false,
    stopLatch: true,
    stopContinue: true,
    postToolVerdict: true,
    localMetering: "partial_unmetered",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["sessionStart", "beforeSubmitPrompt", "preToolUse", "beforeShellExecution", "postToolUse", "stop"],
  readOnlyTools: new Set(["Read", "read_file", "Grep", "grep_search", "Glob", "file_search", "list_dir", "codebase_search"]),
  editTools: new Set(["Write", "Edit", "Delete", "edit_file", "search_replace", "delete_file"]),
  shellTools: new Set(["Shell", "Bash", "run_terminal_cmd"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "preToolUse" || nativeEvent === "beforeShellExecution";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = CURSOR_EVENTS[nativeEvent];
    if (!kind) return null;
    const cwd = safeString(pickField(raw, "cwd"))
      ?? firstNonEmptyString(pickField(raw, "workspace_roots", "workspace_paths"))
      ?? fallbackCwd;
    const isTool = kind === "pre_tool" || kind === "post_tool";
    return {
      ...(fromGrokTerminal(raw) ? { onlyBlocks: true } : {}),
      harness: "cursor",
      kind,
      nativeEvent,
      sessionId: safeString(pickField(raw, "conversation_id", "session_id")),
      rootTurnId: safeString(pickField(raw, "generation_id", "turn_id", "prompt_id")),
      cwd,
      transcriptPath: safeString(pickField(raw, "transcript_path")),
      model: safeString(pickField(raw, "model")),
      sessionSource: safeString(pickField(raw, "source")),
      prompt: safeString(pickField(raw, "prompt", "user_prompt")),
      tool: isTool ? parseCursorTool(nativeEvent, raw, cwd) : null,
      subagentId: safeString(pickField(raw, "agent_id", "subagent_id")),
      lastAssistantMessage: safeString(pickField(raw, "last_assistant_message", "response")),
      continuationActive: raw.loop_count !== undefined && Number(raw.loop_count) > 0 || raw.stop_hook_active === true,
      notification: null,
      raw,
    };
  },
  formatHookResponse(event, decision) {
    if (event.onlyBlocks) {
      const reason = decision.reason || DEFAULT_DENY_REASON;
      if (decision.action === "deny") return this.formatFallbackDeny(event.nativeEvent, reason);
      if (decision.action === "block_prompt") return cursorRefusal({ continue: false, user_message: reason, decision: "block" }, reason);
      return jsonOut(event.kind === "pre_tool" ? { permission: "allow", decision: "allow" } : {});
    }
    if (decision.action === "deny") {
      const reason = decision.reason || DEFAULT_DENY_REASON;
      return jsonOut({
        permission: "deny",
        user_message: decision.userMessage || shortUserDenyReason(reason),
        agent_message: reason,
      });
    }
    if (decision.action === "block_prompt") {
      return jsonOut({
        continue: false,
        user_message: decision.reason || DEFAULT_DENY_REASON,
      });
    }
    if (decision.action === "continue_stop") {
      return jsonOut({ followup_message: decision.reason || "" });
    }
    if (event.kind === "pre_tool") {
      return jsonOut({ permission: "allow" });
    }
    // Cursor documents `additional_context` for sessionStart and postToolUse; beforeSubmitPrompt has no such field.
    if ((event.kind === "session_start" || event.kind === "post_tool") && (decision.injectContext || decision.userMessage)) {
      const combined = [decision.injectContext, decision.userMessage].filter(Boolean).join("\n\n");
      return jsonOut({ additional_context: truncateContext(combined, 8000) });
    }
    return jsonOut({});
  },
  formatFallbackDeny(_nativeEvent, reason) {
    const text = reason || DEFAULT_DENY_REASON;
    return cursorRefusal({ permission: "deny", user_message: shortUserDenyReason(text), agent_message: text, decision: "deny" }, text);
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
  parseReadPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.readOnlyTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
};

// ---------- 5. Gemini CLI ----------

const GEMINI_CLI_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  SessionStart: "session_start",
  BeforeAgent: "prompt",
  BeforeTool: "pre_tool",
  AfterTool: "post_tool",
  AfterAgent: "stop",
};

export const GEMINI_CLI_HOT: HotHarnessAdapter = {
  id: "gemini-cli",
  cliFlag: "gemini",
  displayName: "Gemini CLI",
  aliases: ["gemini", "gemini-cli"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: false, // Only exit code 2 blocks. "Other: Warning ... the CLI continues" (docs/hooks/reference.md).
    bypassesPreTool: [],
    promptBlock: true,
    promptContextInject: true,
    midTurnContextInject: false,
    userVisibleToolNotice: false,
    stopLatch: true,
    stopContinue: true,
    postToolVerdict: true,
    localMetering: "exact_tokens",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent"],
  readOnlyTools: new Set(["read_file", "read_many_files", "list_directory", "glob", "search_file_content", "grep_search"]),
  editTools: new Set(["write_file", "replace", "edit_file"]),
  shellTools: new Set(["run_shell_command", "Bash"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "BeforeTool";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = GEMINI_CLI_EVENTS[nativeEvent];
    if (!kind) return null;
    const isTool = kind === "pre_tool" || kind === "post_tool";
    return {
      harness: "gemini-cli",
      kind,
      nativeEvent,
      sessionId: safeString(pickField(raw, "session_id")),
      rootTurnId: safeString(pickField(raw, "turn_id", "prompt_id")),
      cwd: safeString(pickField(raw, "cwd", "workspace_root")) ?? fallbackCwd,
      transcriptPath: safeString(pickField(raw, "transcript_path")),
      model: safeString(pickField(raw, "model")),
      sessionSource: safeString(pickField(raw, "source")),
      prompt: safeString(pickField(raw, "prompt", "user_prompt")),
      tool: isTool ? normalizeFlatTool(raw) : null,
      subagentId: safeString(pickField(raw, "agent_id", "subagent_id")),
      lastAssistantMessage: safeString(pickField(raw, "last_assistant_message", "prompt_response")),
      continuationActive: raw.stop_hook_active === true,
      notification: null,
      raw,
    };
  },
  formatHookResponse(event, decision) {
    // Gemini CLI requires strict JSON-only stdout; any non-JSON stdout causes fail-open.
    if (decision.action === "deny") {
      const reason = decision.reason || DEFAULT_DENY_REASON;
      const out: Record<string, unknown> = { decision: "deny", reason };
      if (decision.userMessage) out.systemMessage = decision.userMessage;
      return jsonOut(out);
    }
    if (decision.action === "block_prompt") {
      return jsonOut({ decision: "deny", reason: decision.reason || DEFAULT_DENY_REASON });
    }
    if (decision.action === "continue_stop") {
      return jsonOut({ decision: "deny", reason: decision.reason || "" });
    }
    const out: Record<string, unknown> = {};
    if ((event.kind === "session_start" || event.kind === "prompt") && decision.injectContext) {
      out.hookSpecificOutput = {
        hookEventName: event.nativeEvent,
        additionalContext: truncateContext(decision.injectContext, 9000),
      };
    }
    if (decision.userMessage && event.kind !== "pre_tool") {
      out.systemMessage = decision.userMessage;
    }
    return jsonOut(out);
  },
  formatFallbackDeny(_nativeEvent, reason) {
    const text = reason || DEFAULT_DENY_REASON;
    return jsonOut({ decision: "deny", reason: text }, 2, text);
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
  parseReadPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.readOnlyTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, [...FILE_PATH_KEYS, "paths"]);
  },
};

// ---------- 6. OpenCode ----------

const OPENCODE_EVENTS: Readonly<Record<string, CanonicalEventKind>> = {
  "tool.execute.before": "pre_tool",
  "tool.execute.after": "post_tool",
  "experimental.chat.system.transform": "system_transform",
  "session.idle": "stop",
  "session.created": "session_start",
};

export const OPENCODE_HOT: HotHarnessAdapter = {
  id: "opencode",
  cliFlag: "opencode",
  displayName: "OpenCode",
  aliases: ["opencode"],
  capabilities: {
    enforcementTier: "hard_fail_closed",
    failClosedToolDeny: true,
    nativeCrashFailClosed: false,
    bypassesPreTool: [],
    promptBlock: false,
    promptContextInject: true,
    midTurnContextInject: true,
    userVisibleToolNotice: false,
    stopLatch: true,
    stopContinue: false,
    postToolVerdict: true,
    localMetering: "plugin_reported",
    mcpRead: true,
    v3Gate: true,
  },
  hookEvents: ["tool.execute.before", "tool.execute.after", "experimental.chat.system.transform", "session.idle"],
  readOnlyTools: new Set(["read", "glob", "grep", "list"]),
  editTools: new Set(["write", "edit", "patch"]),
  shellTools: new Set(["bash", "shell"]),
  isPreToolEvent(nativeEvent) {
    return nativeEvent === "tool.execute.before";
  },
  parseHookPayload(nativeEvent, raw, fallbackCwd) {
    const kind = OPENCODE_EVENTS[nativeEvent];
    if (!kind) return null;
    const isTool = kind === "pre_tool" || kind === "post_tool";
    return {
      harness: "opencode",
      kind,
      nativeEvent,
      sessionId: safeString(pickField(raw, "session_id", "sessionID")),
      rootTurnId: safeString(pickField(raw, "message_id", "turn_id")),
      cwd: safeString(pickField(raw, "cwd", "directory")) ?? fallbackCwd,
      transcriptPath: null,
      model: safeString(pickField(raw, "model")),
      sessionSource: safeString(pickField(raw, "source")),
      prompt: safeString(pickField(raw, "prompt")),
      tool: isTool ? normalizeFlatTool(raw) : null,
      subagentId: safeString(pickField(raw, "agent_id")),
      lastAssistantMessage: safeString(pickField(raw, "last_assistant_message")),
      continuationActive: false,
      notification: null,
      raw,
    };
  },
  formatHookResponse(_event, decision) {
    if (decision.action === "deny" || decision.action === "block_prompt") {
      return jsonOut({ decision: "deny", reason: decision.reason || DEFAULT_DENY_REASON });
    }
    if (decision.appendSystem?.length || decision.injectContext) {
      const system = [
        ...(decision.appendSystem ?? []),
        ...(decision.injectContext ? [truncateContext(decision.injectContext, 9000)] : []),
      ];
      return jsonOut({ system });
    }
    return jsonOut({});
  },
  formatFallbackDeny(_nativeEvent, reason) {
    return jsonOut({ decision: "deny", reason: reason || DEFAULT_DENY_REASON });
  },
  parseEditPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.editTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
  parseReadPaths(toolName, toolInput, cwd) {
    if (!toolName || !toolInput || !this.readOnlyTools.has(toolName)) return [];
    return extractFilePaths(toolInput, cwd, FILE_PATH_KEYS);
  },
};

export const HOT_ADAPTERS: Readonly<Record<BuiltinHarnessId, HotHarnessAdapter>> = {
  "claude-code": CLAUDE_CODE_HOT,
  codex: CODEX_HOT,
  antigravity: ANTIGRAVITY_HOT,
  cursor: CURSOR_HOT,
  "gemini-cli": GEMINI_CLI_HOT,
  opencode: OPENCODE_HOT,
};

const HOT_BY_ALIAS: Readonly<Record<string, HotHarnessAdapter>> = Object.fromEntries(
  Object.values(HOT_ADAPTERS).flatMap((adapter) => [
    [adapter.id, adapter],
    ...adapter.aliases.map((alias) => [alias.toLowerCase(), adapter]),
  ]),
);

export function normalizeHarnessId(name: string | undefined | null): BuiltinHarnessId | null {
  if (!name) return null;
  const adapter = HOT_BY_ALIAS[name.trim().toLowerCase()];
  return adapter ? adapter.id : null;
}

/** The context this hook returns is put in front of the model. */
export function carriesContext(adapter: HotHarnessAdapter, { kind, onlyBlocks }: CanonicalHookEvent): boolean {
  const can = adapter.capabilities;
  if (onlyBlocks) return false;
  if (kind === "session_start") return true;
  if (kind === "prompt" || kind === "pre_invocation") return can.promptContextInject;
  if (kind === "pre_tool") return can.midTurnContextInject;
  return kind === "post_tool" && can.postToolContextInject === true;
}

export function resolveHotAdapter(name: string | undefined | null): HotHarnessAdapter | null {
  if (!name) return null;
  return HOT_BY_ALIAS[name.trim().toLowerCase()] ?? null;
}
