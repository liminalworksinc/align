// First-class Antigravity HarnessAdapter (cold + hot composition).
// Promotes PR #133 nested toolCall unwrap into first-class `align install --antigravity` writing
// ~/.gemini/config/hooks.json with atomic backup/restore, PreInvocation injectSteps, and strict
// disambiguation from bare ~/.gemini (never touching ~/.gemini/settings.json).
import fs from "node:fs";
import path from "node:path";
import { count, isoOrNull, type ParsedEvent } from "../spend/events.ts";
import { conversationIdFor, decodeArgs, initAntigravityState, type AntigravityState } from "../supervision/spend/antigravity.ts";
import { providerForModel } from "../supervision/spend/provider.ts";
import { ANTIGRAVITY_HOT } from "./hot.ts";
import {
  binaryOnPath,
  isAlignMcpEntry,
  stripMatcherGroupHooks,
  walkFiles,
} from "./shared/config-editor.ts";
import { shellQuote } from "./shared/hook-wire.ts";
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

const ANTIGRAVITY_TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

export function antigravityHookCommand(nodePath: string, hookJs: string, event: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(hookJs)} antigravity ${event}`;
}

function mapProvider(model: string): "anthropic" | "openai" | "google" | "unknown" {
  const p = providerForModel(model);
  if (p === "anthropic" || p === "openai" || p === "google") return p;
  return "unknown";
}

function parseAntigravityWorkspaceLine(line: string, st: AntigravityState): ParsedEvent[] {
  if (!line.trim()) return [];
  let row: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [{ kind: "gap", reason: "malformed_line" }];
    row = parsed as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const conv = str(row.conversation_id) ?? str(row.conversationId) ?? st.conversation_id;
  st.conversation_id = conv;
  const out: ParsedEvent[] = [];

  if (!st.role) {
    const sender = row.type === "SYSTEM_MESSAGE" ? /\bsender=([0-9a-f]{8}-[0-9a-f-]{27,})/.exec(String(row.content ?? ""))?.[1] : undefined;
    if (sender) {
      st.role = "subagent";
      st.parent = sender;
    } else if (row.type === "USER_INPUT" || row.type === "USER_MESSAGE" || row.type === "PLANNER_RESPONSE") {
      st.role = "main";
    }
  }
  const sub = st.role === "subagent";
  const cwd = str(row.cwd) ?? str(row.workspace) ?? str(row.workspace_root);
  const ts = isoOrNull(row.created_at) ?? isoOrNull(row.createdAt);
  if (cwd && cwd !== st.cwd) {
    st.cwd = cwd;
    out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd, ts });
  } else if (!st.announced) {
    out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd: st.cwd, ts });
  }
  st.announced = true;

  if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return out;
  const model = str(row.model) ?? (row.type === "CHECKPOINT" ? "antigravity-checkpoint" : null);
  const step = row.step_index ?? row.stepIndex;
  if (!model || !Number.isSafeInteger(step)) return [...out, { kind: "gap", reason: "unkeyed_request" }];

  const input = count(row.input_tokens);
  const output = count(row.output_tokens);
  const cacheRead = count(row.cache_read_tokens) ?? 0;
  const valid = input !== null && output !== null && ![input, output, cacheRead].some(Number.isNaN);
  const counts = valid
    ? { input: input as number, output: output as number, cache_read: cacheRead, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 }
    : null;

  // Recover project cwd from first tool call arguments if not present on row.
  if (!st.cwd && Array.isArray(row.tool_calls)) {
    for (const c of row.tool_calls as Record<string, unknown>[]) {
      const args = decodeArgs(c?.args ?? c?.arguments ?? c?.input ?? null);
      if (args && typeof args === "object" && !Array.isArray(args)) {
        const a = args as Record<string, unknown>;
        const isProject = (p: unknown): p is string => typeof p === "string" && p.startsWith("/") && !p.includes("/.gemini/");
        for (const k of ["Cwd", "cwd", "WorkingDirectory", "Directory"]) {
          if (isProject(a[k])) {
            st.cwd = a[k] as string;
            out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd: st.cwd, ts });
            break;
          }
        }
        if (st.cwd) break;
        for (const k of ["Path", "path", "AbsolutePath", "TargetFile", "file_path"]) {
          if (isProject(a[k])) {
            st.cwd = path.dirname(a[k] as string);
            out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd: st.cwd, ts });
            break;
          }
        }
      }
      if (st.cwd) break;
    }
  }

  out.push({
    kind: "request",
    harness: "antigravity",
    provider: mapProvider(model),
    provider_id: `antigravity:${conv}:step:${step}`,
    native_session_id: conv,
    ts,
    model,
    query_source: sub ? "subagent" : "main",
    counts,
    finalized: true,
    root_turn: null,
    source: "transcript",
  });
  return out;
}

export const antigravityAdapter: HarnessAdapter = {
  ...ANTIGRAVITY_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    // Disambiguation guard: NEVER detect Antigravity from bare ~/.gemini/ alone,
    // because Gemini CLI also creates ~/.gemini/settings.json and ~/.gemini/tmp/.
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.antigravityDir)) {
      evidence.push(paths.antigravityDir);
      confidence = "config_dir";
    }
    const hooksFile = path.join(paths.geminiConfigDir, "hooks.json");
    const mcpFile = path.join(paths.geminiConfigDir, "mcp_config.json");
    if (fs.existsSync(hooksFile)) {
      evidence.push(hooksFile);
      if (confidence === "none") confidence = "config_file";
    }
    if (fs.existsSync(mcpFile)) {
      evidence.push(mcpFile);
      if (confidence === "none") confidence = "config_file";
    }
    const bin = binaryOnPath("agy", env);
    if (bin) {
      evidence.push(bin);
      if (confidence === "none") confidence = "binary_on_path";
    }
    return { installed: evidence.length > 0, confidence, evidence, warnings: [] };
  },

  install(ctx: AdapterInstallContext): AdapterInstallResult {
    const lines: string[] = [];
    const warnings: string[] = [];
    const edits: FileEditRecord[] = [];
    const hooksFile = path.join(ctx.paths.geminiConfigDir, "hooks.json");

    // Note: strictly writes ~/.gemini/config/hooks.json; never touches ~/.gemini/settings.json.
    const res = ctx.editor.editJson({
      file: hooksFile,
      harness: "antigravity",
      dryRun: ctx.dryRun,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      mutate(doc) {
        const hooks = (doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
          ? doc.hooks
          : {}) as Record<string, unknown>;
        stripMatcherGroupHooks(hooks, ctx.editor.marker);
        for (const event of ANTIGRAVITY_HOT.hookEvents) {
          const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
          const handler = {
            type: "command",
            command: antigravityHookCommand(ctx.nodePath, ctx.hookJs, event),
            timeout: 5,
          };
          groups.push(ANTIGRAVITY_TOOL_EVENTS.has(event) ? { matcher: "*", hooks: [handler] } : { hooks: [handler] });
          hooks[event] = groups;
        }
        doc.hooks = hooks;
      },
    });

    if (res.warning) warnings.push(res.warning);
    if (res.edit) edits.push(res.edit);

    if (res.status === "unchanged") {
      lines.push(`Antigravity hooks in ${hooksFile} are already up to date.`);
    } else if (res.status === "written") {
      lines.push(
        `${ctx.dryRun ? "Would merge" : "Merged"} Antigravity hooks (${ANTIGRAVITY_HOT.hookEvents.join(", ")}) into ${hooksFile}${res.edit?.backup ? `; backup ${res.edit.backup}` : ""}.`,
      );
    }

    if (ctx.installMcp && (ctx.remoteMcpUrl || fs.existsSync(ctx.mcpStdioJs))) {
      const mcpFile = path.join(ctx.paths.geminiConfigDir, "mcp_config.json");
      let skippedForeign = false;
      const mcpRes = ctx.editor.editJson({
        file: mcpFile,
        harness: "antigravity",
        dryRun: ctx.dryRun,
        keys: [["mcpServers", "align"]],
        createdParents: [["mcpServers"]],
        stripHooksOnUninstall: false,
        mutate(doc) {
          const servers = (doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
            ? doc.mcpServers
            : {}) as Record<string, unknown>;
          if (servers.align !== undefined && !isAlignMcpEntry(servers.align, ctx.alignHome, ctx.remoteMcpUrl)) {
            skippedForeign = true;
            return;
          }
          servers.align = ctx.remoteMcpUrl
            ? { serverUrl: ctx.remoteMcpUrl }
            : { command: ctx.nodePath, args: [ctx.mcpStdioJs] };
          doc.mcpServers = servers;
        },
      });
      if (skippedForeign) {
        warnings.push(`Skipped mcpServers.align in ${mcpFile}: an existing non-Align entry was preserved.`);
      } else if (mcpRes.warning) {
        warnings.push(mcpRes.warning);
      } else if (mcpRes.edit) {
        edits.push(mcpRes.edit);
      }
    }

    return {
      harness: "antigravity",
      changed: res.status === "written",
      lines,
      warnings,
      actionsNeeded: [],
      edits,
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const hooksFile = path.join(ctx.paths.geminiConfigDir, "hooks.json");
    const hooksEdit = ctx.edits.find((e) => e.path === hooksFile);
    if (fs.existsSync(hooksFile)) {
      const r = ctx.editor.revertJson({
        file: hooksFile,
        hookStyle: "matcher_groups",
        stripHooks: true,
        createdByUs: hooksEdit ? !hooksEdit.existed : false,
        writtenSha256: hooksEdit?.written_sha256,
        preferredBackup: hooksEdit?.backup,
      });
      if (r.removedHooks > 0 || r.restoredBytes || r.deleted) {
        lines.push(`Removed ${r.removedHooks} Align hook handlers from ${hooksFile}${r.deleted ? " (file deleted; Align created it)" : ""}.`);
      }
    }

    const mcpFile = path.join(ctx.paths.geminiConfigDir, "mcp_config.json");
    const mcpEdit = ctx.edits.find((e) => e.path === mcpFile);
    if (mcpEdit && fs.existsSync(mcpFile)) {
      const r = ctx.editor.revertJson({
        file: mcpFile,
        stripHooks: false,
        keys: mcpEdit.keys,
        createdParents: mcpEdit.created_parents,
        createdByUs: !mcpEdit.existed,
        writtenSha256: mcpEdit.written_sha256,
        preferredBackup: mcpEdit.backup,
      });
      if (r.removedKeys > 0 || r.restoredBytes || r.deleted) {
        lines.push(`Removed Align MCP entry from ${mcpFile}.`);
      }
    }

    return lines;
  },

  async doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const hooksFile = path.join(ctx.paths.geminiConfigDir, "hooks.json");
    if (!fs.existsSync(hooksFile)) {
      checks.push({ level: "warn", name: "antigravity hooks", detail: "not installed" });
      return checks;
    }
    try {
      const doc = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks?: Record<string, unknown[]> };
      const hasAll = ANTIGRAVITY_HOT.hookEvents.every((ev) => Array.isArray(doc.hooks?.[ev]) && doc.hooks![ev].length > 0);
      checks.push({
        level: hasAll ? "ok" : "warn",
        name: "antigravity hooks",
        detail: hasAll ? `installed (${hooksFile})` : "incomplete hook events; run `align install --antigravity`",
      });
    } catch {
      checks.push({ level: "fail", name: "antigravity hooks", detail: `unreadable ${hooksFile}` });
    }

    if (ctx.runSyntheticProbes !== false) {
      const probe = runSyntheticHookProbe(ctx.nodePath, ctx.hookJs, {
        harness: "antigravity",
        preToolEvent: "PreToolUse",
        sessionId: "doctor-probe-agy",
        payload: {
          conversation_id: "doctor-probe-agy",
          workspace_paths: [ctx.paths.home],
          toolCall: { id: "tc_1", name: "run_command", args: { CommandLine: '"echo ok"' } },
        },
        assertAllow(stdout, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          const j = JSON.parse(stdout || "null");
          if (!j || typeof j !== "object") return `Antigravity requires valid JSON stdout, got ${JSON.stringify(stdout)}`;
          if (j.decision === "deny") return "unexpected deny on allow probe";
          return null;
        },
        assertDeny(stdout, _stderr, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          const j = JSON.parse(stdout || "{}");
          if (j.decision !== "deny" || typeof j.reason !== "string") return `expected {decision:"deny",reason}, got ${stdout}`;
          return null;
        },
      });
      checks.push(probeToDoctorCheck("antigravity", probe));
    }

    return checks;
  },

  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[] {
    const brainDir = path.join(paths.antigravityDir, "brain");
    const out: TranscriptSource[] = [];
    let convDirs: fs.Dirent[];
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      // Explicitly target .system_generated/logs/transcript.jsonl (dot-directory skipped by generic walkers).
      const file = path.join(brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.mtimeMs >= minMtimeMs) {
          out.push({ file, harness: "antigravity", format: "jsonl", mtimeMs: st.mtimeMs });
        }
      } catch {
        /* no transcript yet */
      }
    }
    // Also support any directly nested transcript.jsonl under brain/ for test fixtures.
    const seen = new Set(out.map((x) => x.file));
    for (const hit of walkFiles(brainDir, (f) => path.basename(f) === "transcript.jsonl", minMtimeMs, 4)) {
      if (!seen.has(hit.file)) {
        out.push({ file: hit.file, harness: "antigravity", format: "jsonl", mtimeMs: hit.mtimeMs });
      }
    }
    return out;
  },

  createMeterParser(file: string): MeterParser<AntigravityState> {
    return {
      initState: () => ({ ...initAntigravityState(file), conversation_id: conversationIdFor(file) }),
      parseLine: (line, state) => parseAntigravityWorkspaceLine(line, state),
    };
  },
};
