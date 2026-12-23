// Core contracts for the normalized multi-harness control plane.
// Hook-safe: type-only definitions and small pure constants (zero runtime dependencies).

export const BUILTIN_HARNESS_IDS = [
  "claude-code",
  "codex",
  "antigravity",
  "cursor",
  "gemini-cli",
  "opencode",
] as const;

export type BuiltinHarnessId = (typeof BUILTIN_HARNESS_IDS)[number];

export type HarnessId = BuiltinHarnessId | `manifest:${string}`;

export type EnforcementTier =
  | "hard_fail_closed"
  | "advisory_hooks"
  | "mcp_read_only";

export type MeteringFidelity =
  | "exact_tokens"
  | "plugin_reported"
  | "partial_unmetered"
  | "none";

export interface HarnessCapabilities {
  readonly enforcementTier: EnforcementTier;
  /** Synchronous PreToolUse/BeforeTool deny that blocks tool execution before side effects occur. */
  readonly failClosedToolDeny: boolean;
  /** A hook that crashes or times out blocks the tool call (Cursor's failClosed: true). */
  readonly nativeCrashFailClosed: boolean;
  /** Tools outside PreToolUse interception (e.g. Codex hosted web_search). Empty array means all model tools pass through. */
  readonly bypassesPreTool: readonly string[];
  /** Can block UserPromptSubmit / BeforeAgent / PreInvocation / beforeSubmitPrompt. */
  readonly promptBlock: boolean;
  /** A prompt hook's context reaches the model (at session start it does in every coding app). */
  readonly promptContextInject: boolean;
  /** Can inject mid-turn goal deltas or sibling change notes during a tool call. */
  readonly midTurnContextInject: boolean;
  /** The context of a PostToolUse hook reaches the model, and a prompt hook's does not (Cursor). */
  readonly postToolContextInject?: boolean;
  /** Can surface a user-visible notice on a tool call without polluting model context (Claude systemMessage). */
  readonly userVisibleToolNotice: boolean;
  /** Supports persistent fail-closed Stop Latch and Goal Hold enforcement across turns. */
  readonly stopLatch: boolean;
  /** Can keep a turn going on Stop/AfterAgent when a stop_gate steering message is queued. */
  readonly stopContinue: boolean;
  /** Fires PostToolUse/AfterTool with matching call_id to confirm edits without file-hash heuristics. */
  readonly postToolVerdict: boolean;
  /** Local offline token/cost metering fidelity. */
  readonly localMetering: MeteringFidelity;
  /** Supports Align's remote OAuth /api/mcp or local stdio MCP registration. */
  readonly mcpRead: boolean;
  /** Supports Align's v3 local gate protection (supervision/v3/gate-local.ts). */
  readonly v3Gate: boolean;
}

export type CanonicalEventKind =
  | "session_start"
  | "prompt"
  | "pre_tool"
  | "post_tool"
  | "post_tool_failure"
  | "pre_invocation"
  | "system_transform"
  | "stop"
  | "stop_failure"
  | "notification"
  | "usage"
  | "ignore";

export interface CanonicalToolCall {
  readonly callId: string | null;
  readonly name: string;
  readonly input: Record<string, unknown> | string | null;
  readonly response?: unknown;
  readonly error?: string | null;
}

export interface CanonicalHookEvent {
  readonly harness: BuiltinHarnessId;
  readonly kind: CanonicalEventKind;
  readonly nativeEvent: string;
  readonly sessionId: string | null;
  /** Root turn / prompt correlation ID (Claude prompt_id, Codex turn_id, Cursor generation_id). */
  readonly rootTurnId: string | null;
  readonly cwd: string | null;
  readonly transcriptPath: string | null;
  readonly model: string | null;
  /** SessionStart source: startup | resume | clear | compact | fork. */
  readonly sessionSource: string | null;
  /** User prompt text for prompt / pre_invocation events. */
  readonly prompt: string | null;
  /** Unwrapped tool metadata (already unwrapped from Antigravity toolCall or Cursor beforeShellExecution). */
  readonly tool: CanonicalToolCall | null;
  /** Non-null when executing inside a subagent. */
  readonly subagentId: string | null;
  /** A subagent's own conversation, in an app that gives it one (Antigravity). `sessionId` is then the conversation it
   *  works for: that one's stop, hold and sharing are its own. This computer's service knows each as a session. */
  readonly ownSessionId?: string;
  /** The app reads in an answer only whether it blocks: nothing else of it reaches the model, and a stop is not
   *  continued (Grok Build's terminal app). */
  readonly onlyBlocks?: boolean;
  readonly lastAssistantMessage: string | null;
  readonly continuationActive: boolean;
  readonly notification: { readonly type: string | null; readonly message: string | null } | null;
  readonly raw: Record<string, unknown>;
}

export interface HookDecision {
  readonly action: "allow" | "deny" | "block_prompt" | "continue_stop";
  /** Reason shown to model (on tool deny) or user (on prompt block). */
  readonly reason?: string;
  /** Model-visible context injected at SessionStart, Prompt, PreInvocation, or mid-turn PreToolUse. */
  readonly injectContext?: string;
  /** User-visible message kept outside model context when supported. */
  readonly userMessage?: string;
  /** Optional system prompt segments (OpenCode experimental.chat.system.transform). */
  readonly appendSystem?: readonly string[];
  /** Diagnostic source of a denial. */
  readonly denialSource?: "workspace" | "hold" | "collision" | "pause" | "gate" | "guardrail";
}

export interface FormattedHookResponse {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/** Hook-safe hot-path contract loaded by hook.js (zero cold dependencies). */
export interface HotHarnessAdapter {
  readonly id: BuiltinHarnessId;
  readonly cliFlag: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly capabilities: HarnessCapabilities;
  readonly hookEvents: readonly string[];
  readonly readOnlyTools: ReadonlySet<string>;
  readonly editTools: ReadonlySet<string>;
  readonly shellTools: ReadonlySet<string>;
  isPreToolEvent(nativeEvent: string): boolean;
  parseHookPayload(
    nativeEvent: string,
    raw: Record<string, unknown>,
    fallbackCwd: string | null,
  ): CanonicalHookEvent | null;
  formatHookResponse(event: CanonicalHookEvent, decision: HookDecision): FormattedHookResponse;
  formatFallbackDeny(nativeEvent: string, reason: string): FormattedHookResponse;
  parseEditPaths(toolName: string | undefined, toolInput: Record<string, unknown> | undefined, cwd: string | null): string[];
  parseReadPaths(toolName: string | undefined, toolInput: Record<string, unknown> | undefined, cwd: string | null): string[];
}

export interface ResolvedHarnessPaths {
  readonly home: string;
  readonly alignHome: string;
  readonly claudeDir: string;
  readonly claudeJson: string;
  readonly codexHome: string;
  readonly geminiDir: string;
  readonly geminiConfigDir: string;
  readonly antigravityDir: string;
  readonly geminiSettingsFile: string;
  readonly geminiTmpDir: string;
  readonly cursorDir: string;
  readonly cursorAppSupportDirs: readonly string[];
  readonly opencodeDir: string;
  readonly launchAgents: string;
}

export interface DetectionResult {
  readonly installed: boolean;
  readonly confidence: "config_dir" | "config_file" | "binary_on_path" | "none";
  readonly evidence: readonly string[];
  readonly warnings: readonly string[];
}

export interface FileEditRecord {
  readonly path: string;
  readonly harness: BuiltinHarnessId;
  readonly kind: "json" | "toml" | "file" | "dir";
  readonly existed: boolean;
  readonly backup: string | null;
  readonly written_sha256: string | null;
  readonly keys?: string[][];
  readonly created_parents?: string[][];
  readonly strip_hooks?: boolean;
  readonly hook_style?: "matcher_groups" | "flat_commands";
}

export interface AdapterInstallResult {
  readonly harness: BuiltinHarnessId;
  readonly changed: boolean;
  readonly lines: string[];
  readonly warnings: string[];
  readonly actionsNeeded: string[];
  readonly edits: FileEditRecord[];
  readonly legacyRecord?: Record<string, unknown>;
}

export interface DoctorCheck {
  readonly level: "ok" | "warn" | "fail" | "action";
  readonly name: string;
  readonly detail: string;
  /** What `hooksOff` says, in a check that had to find it out itself. */
  readonly off?: HooksOff | null;
}

/** What keeps an app from running what Align installed, and the step that turns it on. */
export interface HooksOff {
  readonly why: string;
  readonly fix: string;
  /** Nothing is switched off: the person has not trusted the hooks in the app yet, as after every first install. */
  readonly trust?: true;
}

export interface TranscriptSource {
  readonly file: string;
  readonly harness: BuiltinHarnessId;
  readonly format: "jsonl" | "json_snapshot" | "sqlite_readonly";
  readonly mtimeMs: number;
}

export interface MeterParser<TState = unknown> {
  initState(): TState;
  parseLine(line: string, state: TState): import("../spend/events.ts").ParsedEvent[];
}

export interface AdapterInstallContext {
  readonly paths: ResolvedHarnessPaths;
  readonly env: NodeJS.ProcessEnv;
  readonly alignHome: string;
  readonly nodePath: string;
  readonly hookJs: string;
  readonly mcpStdioJs: string;
  readonly remoteMcpUrl: string | null;
  readonly version: string;
  readonly installMcp: boolean;
  readonly dryRun: boolean;
  readonly editor: import("./shared/config-editor.ts").ConfigEditor;
  readonly prevRecord?: Record<string, unknown> | null;
}

export interface AdapterUninstallContext {
  readonly paths: ResolvedHarnessPaths;
  readonly alignHome: string;
  readonly editor: import("./shared/config-editor.ts").ConfigEditor;
  readonly edits: readonly FileEditRecord[];
  readonly prevRecord?: Record<string, unknown> | null;
}

export interface AdapterDoctorContext {
  readonly paths: ResolvedHarnessPaths;
  readonly env: NodeJS.ProcessEnv;
  readonly alignHome: string;
  readonly nodePath: string;
  readonly hookJs: string;
  readonly runSyntheticProbes?: boolean;
}

/** Full cold+hot HarnessAdapter contract used by install, uninstall, doctor, and tailer. */
export interface HarnessAdapter extends HotHarnessAdapter {
  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult;
  install(ctx: AdapterInstallContext): AdapterInstallResult;
  uninstall(ctx: AdapterUninstallContext): string[];
  doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]>;
  /** Why the app will not run what is installed, as far as this computer's files say; null when nothing there stops it. */
  hooksOff?(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): HooksOff | null;
  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[];
  createMeterParser?(file: string): MeterParser;
  parseSnapshotFile?(file: string, state: unknown): {
    events: import("../spend/events.ts").ParsedEvent[];
    nextState: unknown;
  };
}
