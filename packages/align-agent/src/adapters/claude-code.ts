// First-class Claude Code HarnessAdapter (cold + hot composition).
// Zero-regression contract: skills-directory plugin at <claudeDir>/skills/align, --post-tool-use on PreToolUse,
// legacy settings.json cleanup with backup, exact JSONL metering via spend/claude.ts.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../shared/fsx.ts";
import { initClaudeState, parseClaudeLine, type ClaudeFileState } from "../spend/claude.ts";
import { CLAUDE_CODE_HOT } from "./hot.ts";
import {
  binaryOnPath,
  isAlignMcpEntry,
  jsonText,
  sha256Buffer,
  stripMatcherGroupHooks,
  walkFiles,
} from "./shared/config-editor.ts";
import { CLAUDE_POST_FLAG, hookCommand } from "./shared/command-hooks.ts";
import { claudeHooksOff } from "./shared/hooks-off.ts";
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

export { CLAUDE_POST_FLAG };
const CLAUDE_TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export function claudePluginDir(claudeDir: string): string {
  return path.join(claudeDir, "skills", "align");
}

export function claudePluginHooksFile(claudeDir: string): string {
  return path.join(claudePluginDir(claudeDir), "hooks", "hooks.json");
}

export function claudeHookCommand(nodePath: string, hookJs: string, event: string): string {
  return hookCommand(nodePath, hookJs, "claude", event) + (event === "PreToolUse" ? ` ${CLAUDE_POST_FLAG}` : "");
}

function isOurClaudePlugin(claudeDir: string, hookMarker: string): boolean {
  try {
    return fs.readFileSync(claudePluginHooksFile(claudeDir), "utf8").includes(hookMarker);
  } catch {
    return false;
  }
}

export const claudeCodeAdapter: HarnessAdapter = {
  ...CLAUDE_CODE_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.claudeDir)) {
      evidence.push(paths.claudeDir);
      confidence = "config_dir";
    }
    if (fs.existsSync(paths.claudeJson)) {
      evidence.push(paths.claudeJson);
      if (confidence === "none") confidence = "config_file";
    }
    const bin = binaryOnPath("claude", env);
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
    const dir = claudePluginDir(ctx.paths.claudeDir);
    const prevClaude = ctx.prevRecord?.claude as { plugin?: string; skills_created?: boolean } | undefined;

    if (fs.existsSync(dir) && !isOurClaudePlugin(ctx.paths.claudeDir, ctx.editor.marker)) {
      throw new Error(`${dir} exists and is not Align's plugin; move it and run align install again`);
    }

    const skillsCreated = prevClaude ? !!prevClaude.skills_created : !fs.existsSync(path.dirname(dir));
    const hooks: Record<string, unknown> = {};
    for (const event of CLAUDE_CODE_HOT.hookEvents) {
      const handler = {
        type: "command",
        command: claudeHookCommand(ctx.nodePath, ctx.hookJs, event),
        timeout: 5,
      };
      hooks[event] = [CLAUDE_TOOL_EVENTS.has(event) ? { matcher: "*", hooks: [handler] } : { hooks: [handler] }];
    }

    const pluginJson = {
      name: "align",
      description: "Gives shared sessions their Align goal and enforces stops from the Align workspace. Hooks only.",
      version: ctx.version,
      author: { name: "Liminal" },
    };
    const hooksJsonText = jsonText({ hooks });
    const pluginJsonText = jsonText(pluginJson);
    const hooksPath = claudePluginHooksFile(ctx.paths.claudeDir);
    const pluginManifestPath = path.join(dir, ".claude-plugin", "plugin.json");

    const alreadySame =
      fs.existsSync(hooksPath) &&
      fs.existsSync(pluginManifestPath) &&
      fs.readFileSync(hooksPath, "utf8") === hooksJsonText &&
      fs.readFileSync(pluginManifestPath, "utf8") === pluginJsonText;

    lines.push(
      `${ctx.dryRun ? "Would install" : "Installed"} the Align plugin for Claude Code at ${dir} (hooks ${CLAUDE_CODE_HOT.hookEvents.join(", ")}; tool events matcher "*"). New sessions load it; \`claude plugin disable align@skills-dir\` turns it off.`,
    );

    if (!ctx.dryRun && !alreadySame) {
      fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      writeFileAtomic(pluginManifestPath, pluginJsonText, 0o600);
      writeFileAtomic(hooksPath, hooksJsonText, 0o600);
    }

    edits.push({
      path: hooksPath,
      harness: "claude-code",
      kind: "file",
      existed: alreadySame,
      backup: null,
      written_sha256: sha256Buffer(hooksJsonText),
    });

    // Clean up legacy Align handlers from settings.json so they never run twice next to the plugin.
    const settingsFile = path.join(ctx.paths.claudeDir, "settings.json");
    let removedLegacy = 0;
    if (fs.existsSync(settingsFile)) {
      const res = ctx.editor.editJson({
        file: settingsFile,
        harness: "claude-code",
        dryRun: ctx.dryRun,
        hookStyle: "matcher_groups",
        stripHooksOnUninstall: true,
        mutate(doc) {
          removedLegacy = stripMatcherGroupHooks(doc.hooks as Record<string, unknown> | undefined, ctx.editor.marker);
          if (!removedLegacy) return false;
          if (doc.hooks && typeof doc.hooks === "object" && !Object.keys(doc.hooks as object).length) {
            delete doc.hooks;
          }
        },
      });
      if (res.warning) warnings.push(res.warning);
      if (removedLegacy > 0 && res.edit) {
        lines.push(
          `${ctx.dryRun ? "Would remove" : "Removed"} ${removedLegacy} hook handlers an earlier Align added to ${settingsFile} (backup ${res.edit.backup}).`,
        );
      }
    }

    // Optional remote MCP registration in ~/.claude.json without clobbering non-Align entries.
    if (ctx.installMcp && ctx.remoteMcpUrl) {
      let skippedForeign = false;
      const mcpRes = ctx.editor.editJson({
        file: ctx.paths.claudeJson,
        harness: "claude-code",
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
            return false;
          }
          servers.align = { type: "http", url: ctx.remoteMcpUrl };
          doc.mcpServers = servers;
        },
      });
      if (skippedForeign) {
        warnings.push(`Skipped mcpServers.align in ${ctx.paths.claudeJson}: an existing non-Align entry was preserved.`);
      } else if (mcpRes.warning) {
        warnings.push(mcpRes.warning);
      } else if (mcpRes.edit) {
        edits.push(mcpRes.edit);
      }
    }

    return {
      harness: "claude-code",
      changed: !alreadySame || removedLegacy > 0,
      lines,
      warnings,
      actionsNeeded: [],
      edits,
      legacyRecord: { plugin: dir, ...(skillsCreated ? { skills_created: true } : {}) },
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const dir = claudePluginDir(ctx.paths.claudeDir);
    const prevClaude = ctx.prevRecord?.claude as { plugin?: string; skills_created?: boolean } | undefined;

    if (isOurClaudePlugin(ctx.paths.claudeDir, ctx.editor.marker)) {
      fs.rmSync(dir, { recursive: true, force: true });
      lines.push(`Removed the Align plugin for Claude Code (${dir}).`);
    }

    const skills = path.dirname(dir);
    if (prevClaude?.skills_created) {
      try {
        if (!fs.readdirSync(skills).length) {
          fs.rmdirSync(skills);
          lines.push(`Removed ${skills}, which Align's install created and is empty now.`);
        }
      } catch {
        /* already gone or not empty */
      }
    }

    const settingsFile = path.join(ctx.paths.claudeDir, "settings.json");
    if (fs.existsSync(settingsFile)) {
      const r = ctx.editor.revertJson({
        file: settingsFile,
        hookStyle: "matcher_groups",
        stripHooks: true,
      });
      if (r.removedHooks > 0) {
        lines.push(`Removed ${r.removedHooks} Align hook handlers from ${settingsFile}.`);
      }
    }

    const mcpEdit = ctx.edits.find((e) => e.path === ctx.paths.claudeJson);
    if (mcpEdit && fs.existsSync(ctx.paths.claudeJson)) {
      const r = ctx.editor.revertJson({
        file: ctx.paths.claudeJson,
        stripHooks: false,
        keys: mcpEdit.keys,
        createdParents: mcpEdit.created_parents,
        createdByUs: !mcpEdit.existed,
        preferredBackup: mcpEdit.backup,
      });
      if (r.removedKeys > 0 || r.restoredBytes) {
        lines.push(`Removed Align MCP entry from ${ctx.paths.claudeJson}.`);
      }
    }

    return lines;
  },

  hooksOff: (paths) => claudeHooksOff(paths.claudeDir),

  async doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const hooksFile = claudePluginHooksFile(ctx.paths.claudeDir);
    if (!fs.existsSync(hooksFile)) {
      checks.push({ level: "warn", name: "claude-code hooks", detail: "not installed" });
      return checks;
    }
    try {
      const raw = fs.readFileSync(hooksFile, "utf8");
      const doc = JSON.parse(raw) as { hooks?: Record<string, unknown[]> };
      const hasAll = CLAUDE_CODE_HOT.hookEvents.every((ev) => Array.isArray(doc.hooks?.[ev]) && doc.hooks![ev].length > 0);
      const hasPostFlag = raw.includes(CLAUDE_POST_FLAG);
      checks.push({
        level: hasAll && hasPostFlag ? "ok" : "warn",
        name: "claude-code hooks",
        detail: hasAll && hasPostFlag ? `installed (${hooksFile})` : "missing events or --post-tool-use flag; run `align install --claude`",
      });
    } catch {
      checks.push({ level: "fail", name: "claude-code hooks", detail: `unreadable ${hooksFile}` });
    }

    if (ctx.runSyntheticProbes !== false) {
      const probe = runSyntheticHookProbe(ctx.nodePath, ctx.hookJs, {
        harness: "claude-code",
        preToolEvent: "PreToolUse",
        sessionId: "doctor-probe-claude",
        payload: { session_id: "doctor-probe-claude", tool_name: "Bash", tool_input: { command: "echo ok" }, cwd: ctx.paths.home },
        assertAllow(stdout, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          if (stdout.trim()) {
            const j = JSON.parse(stdout);
            if (j?.hookSpecificOutput?.permissionDecision === "deny") return "unexpected deny on allow probe";
          }
          return null;
        },
        assertDeny(stdout, _stderr, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          const j = JSON.parse(stdout || "{}");
          if (j?.hookSpecificOutput?.permissionDecision !== "deny") return `missing permissionDecision: deny (${stdout})`;
          return null;
        },
      });
      checks.push(probeToDoctorCheck("claude-code", probe));
    }

    return checks;
  },

  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[] {
    return walkFiles(path.join(paths.claudeDir, "projects"), (f) => f.endsWith(".jsonl"), minMtimeMs).map((hit) => ({
      file: hit.file,
      harness: "claude-code",
      format: "jsonl",
      mtimeMs: hit.mtimeMs,
    }));
  },

  createMeterParser(file: string): MeterParser<ClaudeFileState> {
    return {
      initState: () => initClaudeState(file),
      parseLine: (line, state) => parseClaudeLine(line, state),
    };
  },
};
