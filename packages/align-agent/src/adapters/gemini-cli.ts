// First-class Gemini CLI HarnessAdapter (cold + hot composition).
// Writes ~/.gemini/settings.json (never touching ~/.gemini/config/), uses millisecond timeout: 5000,
// RegExp ".*" matchers on BeforeTool/AfterTool, strict JSON-only stdout, optional OAuth httpUrl MCP,
// and exact local metering from ~/.gemini/tmp/<hash>/chats/*.jsonl and *.json.
import fs from "node:fs";
import path from "node:path";
import { count, isoOrNull, type ParsedEvent } from "../spend/events.ts";
import { GEMINI_CLI_HOT } from "./hot.ts";
import {
  binaryOnPath,
  isAlignMcpEntry,
  stripMatcherGroupHooks,
  walkFiles,
} from "./shared/config-editor.ts";
import { hookCommand } from "./shared/command-hooks.ts";
import { geminiHooksOff } from "./shared/hooks-off.ts";
import { probeToDoctorCheck, runSyntheticHookProbe } from "./shared/probe.ts";
import type {
  AdapterDoctorContext,
  AdapterInstallContext,
  AdapterInstallResult,
  AdapterUninstallContext,
  DetectionResult,
  DoctorCheck,
  FileEditRecord,
  HarnessAdapter,
  MeterParser,
  ResolvedHarnessPaths,
  TranscriptSource,
} from "./types.ts";

/** Gemini CLI hook timeout is in milliseconds (5000 ms = 5 s), unlike Claude/Codex/Antigravity/Cursor seconds! */
export const GEMINI_HOOK_TIMEOUT_MS = 5000;

const GEMINI_REGEX_MATCHER_EVENTS = new Set(["BeforeTool", "AfterTool"]);

const GEMINI_HANDLER_NAMES: Readonly<Record<string, string>> = {
  SessionStart: "align-session-start",
  BeforeAgent: "align-before-agent",
  BeforeTool: "align-before-tool",
  AfterTool: "align-after-tool",
  AfterAgent: "align-after-agent",
};

export function geminiHookCommand(nodePath: string, hookJs: string, event: string): string {
  return hookCommand(nodePath, hookJs, "gemini-cli", event);
}

export interface GeminiMeterState {
  session_id: string;
  cwd: string | null;
  model: string | null;
  announced: boolean;
  seen_ids: string[];
  /** A subagent's log: the session it works for, which its requests count to. */
  parent?: string;
}

/** A fresh state for one chat file. A subagent's is chats/<its session's id>/<its own id>.jsonl, a session's chats/session-*.jsonl. */
export function initGeminiState(file: string): GeminiMeterState {
  const dir = path.dirname(file);
  return {
    session_id: path.basename(file).replace(/\.(jsonl|json)$/i, "") || "gemini-session",
    cwd: null,
    model: null,
    announced: false,
    seen_ids: [],
    ...(path.basename(path.dirname(dir)) === "chats" ? { parent: path.basename(dir) } : {}),
  };
}

function extractGeminiTokenEvents(
  row: Record<string, unknown>,
  st: GeminiMeterState,
  indexFallback: number,
): ParsedEvent[] {
  const out: ParsedEvent[] = [];
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const sid = str(row.sessionId) ?? str(row.session_id) ?? st.session_id;
  st.session_id = sid;

  const cwd = str(row.cwd) ?? str(row.projectRoot) ?? str(row.workspaceRoot);
  const ts = isoOrNull(row.timestamp) ?? isoOrNull(row.ts) ?? isoOrNull(row.createdAt) ?? isoOrNull(row.created_at);
  if (st.parent) {
    // The session's own log names its folder.
  } else if (cwd && cwd !== st.cwd) {
    st.cwd = cwd;
    out.push({ kind: "session", harness: "gemini-cli", native_session_id: sid, cwd, ts });
  } else if (!st.announced) {
    out.push({ kind: "session", harness: "gemini-cli", native_session_id: sid, cwd: st.cwd, ts });
  }
  st.announced = true;

  const model = str(row.model) ?? str((row.metadata as Record<string, unknown> | undefined)?.model) ?? st.model;
  if (model) st.model = model;

  const tokensObj = (row.tokens ?? row.usage ?? row.usageMetadata) as Record<string, unknown> | undefined;
  if (!tokensObj || typeof tokensObj !== "object" || Array.isArray(tokensObj)) return out;

  const msgId = str(row.id) ?? str(row.messageId) ?? str(row.message_id) ?? `msg-${indexFallback}`;
  if (st.seen_ids.includes(msgId)) return out;

  const inputRaw = count(tokensObj.input ?? tokensObj.promptTokenCount ?? tokensObj.input_tokens);
  const outputRaw = count(tokensObj.output ?? tokensObj.candidatesTokenCount ?? tokensObj.output_tokens);
  const cachedRaw = count(tokensObj.cached ?? tokensObj.cachedContentTokenCount ?? tokensObj.cache_read_tokens) ?? 0;
  const thoughtRaw = count(tokensObj.thoughts ?? tokensObj.thought ?? tokensObj.thoughtsTokenCount) ?? 0;
  const toolRaw = count(tokensObj.tool ?? tokensObj.toolUsePromptTokenCount) ?? 0;

  if (inputRaw === null && outputRaw === null) return out;
  const valid = ![inputRaw ?? 0, outputRaw ?? 0, cachedRaw, thoughtRaw, toolRaw].some(Number.isNaN);
  // Fold thought tokens into output (consistent with Codex reasoning_output_tokens) and tool tokens into input.
  const freshInput = Math.max(0, (inputRaw ?? 0) + toolRaw - cachedRaw);
  const totalOutput = (outputRaw ?? 0) + thoughtRaw;
  const counts = valid
    ? {
        input: freshInput,
        output: totalOutput,
        cache_read: cachedRaw,
        cache_write_5m: 0,
        cache_write_1h: 0,
        cache_write_unsplit: 0,
      }
    : null;

  st.seen_ids.push(msgId);
  if (st.seen_ids.length > 2000) st.seen_ids = st.seen_ids.slice(-1500);

  out.push({
    kind: "request",
    harness: "gemini-cli",
    provider: "google",
    provider_id: `gemini-cli:${sid}:${msgId}`,
    native_session_id: st.parent ?? sid,
    ts,
    model: model || "gemini-unknown",
    query_source: st.parent ? "subagent" : "main",
    counts,
    total_input: valid ? (inputRaw ?? 0) + toolRaw : undefined,
    finalized: true,
    root_turn: null,
    source: "transcript",
  });
  return out;
}

export function parseGeminiJsonlLine(line: string, st: GeminiMeterState): ParsedEvent[] {
  if (!line.trim()) return [];
  let row: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [{ kind: "gap", reason: "malformed_line" }];
    row = parsed as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  return extractGeminiTokenEvents(row, st, st.seen_ids.length);
}

export function parseGeminiChatSnapshot(file: string, prevState: unknown): { events: ParsedEvent[]; nextState: GeminiMeterState } {
  const fresh = initGeminiState(file);
  const st: GeminiMeterState = prevState && typeof prevState === "object"
    ? {
        ...fresh,
        session_id: String((prevState as GeminiMeterState).session_id || fresh.session_id),
        cwd: (prevState as GeminiMeterState).cwd ?? null,
        model: (prevState as GeminiMeterState).model ?? null,
        announced: !!(prevState as GeminiMeterState).announced,
        seen_ids: Array.isArray((prevState as GeminiMeterState).seen_ids) ? [...(prevState as GeminiMeterState).seen_ids] : [],
      }
    : fresh;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { events: [{ kind: "gap", reason: "malformed_line" }], nextState: st };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { events: [], nextState: st };
  const doc = raw as Record<string, unknown>;
  if (typeof doc.sessionId === "string" && doc.sessionId) st.session_id = doc.sessionId;
  else if (typeof doc.session_id === "string" && doc.session_id) st.session_id = doc.session_id;
  if (typeof doc.cwd === "string" && doc.cwd) st.cwd = doc.cwd;

  const messages = Array.isArray(doc.messages) ? doc.messages : [];
  const events: ParsedEvent[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    events.push(...extractGeminiTokenEvents(m as Record<string, unknown>, st, i));
  }
  return { events, nextState: st };
}

export const geminiCliAdapter: HarnessAdapter = {
  ...GEMINI_CLI_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    // Disambiguation guard: NEVER triggered by ~/.gemini/antigravity or ~/.gemini/config alone.
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.geminiSettingsFile)) {
      evidence.push(paths.geminiSettingsFile);
      confidence = "config_file";
    }
    if (fs.existsSync(paths.geminiTmpDir)) {
      evidence.push(paths.geminiTmpDir);
      if (confidence === "none") confidence = "config_dir";
    }
    const bin = binaryOnPath("gemini", env);
    if (bin) {
      evidence.push(bin);
      if (confidence === "none") confidence = "binary_on_path";
    }
    return { installed: evidence.length > 0, confidence, evidence, warnings: [] };
  },

  install(ctx: AdapterInstallContext): AdapterInstallResult {
    const lines: string[] = [];
    const warnings: string[] = [];
    const actionsNeeded: string[] = [];
    const edits: FileEditRecord[] = [];
    const settingsFile = ctx.paths.geminiSettingsFile;
    let skippedForeignMcp = false;
    let wroteMcp = false;

    // Strictly writes ~/.gemini/settings.json; never touches ~/.gemini/config/.
    const res = ctx.editor.editJson({
      file: settingsFile,
      harness: "gemini-cli",
      dryRun: ctx.dryRun,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      keys: ctx.installMcp && ctx.remoteMcpUrl ? [["mcpServers", "align"]] : undefined,
      createdParents: ctx.installMcp && ctx.remoteMcpUrl ? [["mcpServers"]] : undefined,
      mutate(doc) {
        const hooks = (doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
          ? doc.hooks
          : {}) as Record<string, unknown>;
        stripMatcherGroupHooks(hooks, ctx.editor.marker);
        for (const event of GEMINI_CLI_HOT.hookEvents) {
          const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
          const handler = {
            name: GEMINI_HANDLER_NAMES[event] ?? `align-${event.toLowerCase()}`,
            type: "command",
            command: geminiHookCommand(ctx.nodePath, ctx.hookJs, event),
            timeout: GEMINI_HOOK_TIMEOUT_MS,
          };
          const matcher = GEMINI_REGEX_MATCHER_EVENTS.has(event) ? ".*" : "*";
          groups.push({ matcher, hooks: [handler] });
          hooks[event] = groups;
        }
        doc.hooks = hooks;

        if (ctx.installMcp && ctx.remoteMcpUrl) {
          const servers = (doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
            ? doc.mcpServers
            : {}) as Record<string, unknown>;
          if (servers.align !== undefined && !isAlignMcpEntry(servers.align, ctx.alignHome, ctx.remoteMcpUrl)) {
            skippedForeignMcp = true;
          } else {
            servers.align = {
              httpUrl: ctx.remoteMcpUrl,
              oauth: { enabled: true },
              timeout: 10000,
            };
            doc.mcpServers = servers;
            wroteMcp = true;
          }
        }
      },
    });

    if (res.warning) warnings.push(res.warning);
    if (skippedForeignMcp) {
      warnings.push(`Skipped mcpServers.align in ${settingsFile}: an existing non-Align entry was preserved.`);
    }
    if (res.edit) edits.push(res.edit);

    if (res.status === "unchanged") {
      lines.push(`Gemini CLI hooks in ${settingsFile} are already up to date.`);
    } else if (res.status === "written") {
      lines.push(
        `${ctx.dryRun ? "Would merge" : "Merged"} Gemini CLI hooks (${GEMINI_CLI_HOT.hookEvents.join(", ")}; timeout ${GEMINI_HOOK_TIMEOUT_MS} ms; BeforeTool/AfterTool matcher ".*") into ${settingsFile}${res.edit?.backup ? `; backup ${res.edit.backup}` : ""}.`,
      );
    }
    if (wroteMcp) {
      actionsNeeded.push("Gemini CLI: run `/mcp auth align` inside Gemini CLI once to complete OAuth sign-in.");
    }

    return {
      harness: "gemini-cli",
      changed: res.status === "written",
      lines,
      warnings,
      actionsNeeded,
      edits,
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const settingsFile = ctx.paths.geminiSettingsFile;
    const edit = ctx.edits.find((e) => e.path === settingsFile);
    if (fs.existsSync(settingsFile)) {
      const r = ctx.editor.revertJson({
        file: settingsFile,
        hookStyle: "matcher_groups",
        stripHooks: true,
        keys: edit?.keys,
        createdParents: edit?.created_parents,
        createdByUs: edit ? !edit.existed : false,
        preferredBackup: edit?.backup,
      });
      if (r.removedHooks > 0 || r.removedKeys > 0 || r.restoredBytes || r.deleted) {
        lines.push(`Removed ${r.removedHooks} Align hook handlers${r.removedKeys ? " and Align's MCP entry" : ""} from ${settingsFile}${r.deleted ? " (file deleted; Align created it)" : ""}.`);
      }
    }
    return lines;
  },

  hooksOff: (paths, env) => geminiHooksOff(paths.geminiSettingsFile, Object.values(GEMINI_HANDLER_NAMES), env),

  async doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const settingsFile = ctx.paths.geminiSettingsFile;
    if (!fs.existsSync(settingsFile)) {
      checks.push({ level: "warn", name: "gemini-cli hooks", detail: "not installed" });
      return checks;
    }
    try {
      const doc = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as {
        hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ timeout?: number; command?: string }> }>>;
      };
      const hasAll = GEMINI_CLI_HOT.hookEvents.every((ev) => Array.isArray(doc.hooks?.[ev]) && doc.hooks![ev].length > 0);
      const beforeTool = doc.hooks?.BeforeTool ?? [];
      const hasRegexAndMs = beforeTool.some(
        (g) => g.matcher === ".*" && (g.hooks ?? []).some((h) => typeof h.timeout === "number" && h.timeout >= 1000),
      );
      checks.push({
        level: hasAll && hasRegexAndMs ? "ok" : "warn",
        name: "gemini-cli hooks",
        detail: hasAll && hasRegexAndMs
          ? `installed (${settingsFile}; timeout ${GEMINI_HOOK_TIMEOUT_MS} ms, BeforeTool matcher ".*")`
          : "missing events, millisecond timeout, or RegExp matcher; run `align install --gemini`",
      });
    } catch {
      checks.push({ level: "fail", name: "gemini-cli hooks", detail: `unreadable ${settingsFile}` });
    }

    if (ctx.runSyntheticProbes !== false) {
      const probe = runSyntheticHookProbe(ctx.nodePath, ctx.hookJs, {
        harness: "gemini-cli",
        preToolEvent: "BeforeTool",
        sessionId: "doctor-probe-gemini",
        payload: {
          session_id: "doctor-probe-gemini",
          tool_name: "run_shell_command",
          tool_input: { command: "echo ok" },
          cwd: ctx.paths.home,
        },
        assertAllow(stdout, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          const j = JSON.parse(stdout || "null");
          if (!j || typeof j !== "object") return `Gemini CLI requires strict JSON stdout, got ${JSON.stringify(stdout)}`;
          if (j.decision === "deny") return "unexpected deny on allow probe";
          return null;
        },
        assertDeny(stdout, _stderr, exitCode) {
          if (exitCode !== 0 && exitCode !== 2) return `expected exit 0 or 2, got ${exitCode}`;
          const j = JSON.parse(stdout || "{}");
          if (j.decision !== "deny" || typeof j.reason !== "string") return `expected {decision:"deny",reason}, got ${stdout}`;
          return null;
        },
      });
      checks.push(probeToDoctorCheck("gemini-cli", probe));
    }

    return checks;
  },

  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[] {
    return walkFiles(
      paths.geminiTmpDir,
      (f) => f.includes(`${path.sep}chats${path.sep}`) && (f.endsWith(".jsonl") || f.endsWith(".json")),
      minMtimeMs,
      5,
    ).map((hit) => ({
      file: hit.file,
      harness: "gemini-cli",
      format: hit.file.endsWith(".jsonl") ? "jsonl" : "json_snapshot",
      mtimeMs: hit.mtimeMs,
    }));
  },

  createMeterParser(file: string): MeterParser<GeminiMeterState> {
    return {
      initState: () => initGeminiState(file),
      parseLine: (line, state) => parseGeminiJsonlLine(line, state),
    };
  },

  parseSnapshotFile(file: string, state: unknown) {
    return parseGeminiChatSnapshot(file, state);
  },
};
