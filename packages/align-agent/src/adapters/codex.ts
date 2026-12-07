// First-class OpenAI Codex HarnessAdapter (cold + hot composition).
// Zero-regression contract: static ~/.codex/hooks.json path (preserving /hooks trust),
// timeout 5 sec, omits PostToolUse, rollout metering via spend/codex.ts, honest web_search bypass disclosure.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { initCodexState, parseCodexLine, type CodexFileState } from "../spend/codex.ts";
import { CODEX_HOT } from "./hot.ts";
import { binaryOnPath, stripMatcherGroupHooks, walkFiles } from "./shared/config-editor.ts";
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

const CODEX_TOOL_EVENTS = new Set(["PreToolUse"]);

export function codexHookCommand(nodePath: string, hookJs: string, event: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(hookJs)} codex ${event}`;
}

export const codexAdapter: HarnessAdapter = {
  ...CODEX_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.codexHome)) {
      evidence.push(paths.codexHome);
      confidence = "config_dir";
    }
    const bin = binaryOnPath("codex", env);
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
    const hooksFile = path.join(ctx.paths.codexHome, "hooks.json");
    const prevCodex = ctx.prevRecord?.codex as
      | { hooks?: string; hooks_backup?: string | null; hooks_created?: boolean }
      | undefined;

    const existedBefore = fs.existsSync(hooksFile);
    const res = ctx.editor.editJson({
      file: hooksFile,
      harness: "codex",
      dryRun: ctx.dryRun,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      mutate(doc) {
        const hooks = (doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
          ? doc.hooks
          : {}) as Record<string, unknown>;
        stripMatcherGroupHooks(hooks, ctx.editor.marker);
        for (const event of CODEX_HOT.hookEvents) {
          const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
          const handler = {
            type: "command",
            command: codexHookCommand(ctx.nodePath, ctx.hookJs, event),
            timeout: 5,
          };
          groups.push(CODEX_TOOL_EVENTS.has(event) ? { matcher: "*", hooks: [handler] } : { hooks: [handler] });
          hooks[event] = groups;
        }
        doc.hooks = hooks;
      },
    });

    if (res.warning) warnings.push(res.warning);
    if (res.edit) edits.push(res.edit);

    if (res.status === "unchanged") {
      lines.push(`Codex hooks in ${hooksFile} are already up to date.`);
    } else if (res.status === "written") {
      lines.push(
        `${ctx.dryRun ? "Would merge" : "Merged"} Codex hooks (SessionStart, UserPromptSubmit, PreToolUse matcher "*", Stop) into ${hooksFile}${res.edit?.backup ? `; backup ${res.edit.backup}` : ""}.`,
      );
    }
    lines.push("  Codex will list the new hooks as needing review. Open /hooks in Codex and trust them; Align never writes trust entries.");
    actionsNeeded.push("Codex: open /hooks in Codex and trust the Align hooks (hosted web_search remains outside PreToolUse).");

    const configFile = path.join(ctx.paths.codexHome, "config.toml");
    if (fs.existsSync(configFile) && /^\s*hooks\s*=\s*false/m.test(fs.readFileSync(configFile, "utf8"))) {
      const msg = "  Warning: config.toml sets hooks = false under [features]; Codex will not run any hooks until that is removed.";
      lines.push(msg);
      warnings.push(msg.trim());
    }

    return {
      harness: "codex",
      changed: res.status === "written",
      lines,
      warnings,
      actionsNeeded,
      edits,
      legacyRecord: {
        hooks: hooksFile,
        hooks_backup: prevCodex?.hooks_backup ?? res.edit?.backup ?? null,
        hooks_created: prevCodex ? !!prevCodex.hooks_created : !existedBefore,
      },
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const prevCodex = ctx.prevRecord?.codex as
      | { hooks?: string; hooks_backup?: string | null; hooks_created?: boolean }
      | undefined;
    const hooksFile = prevCodex?.hooks || path.join(ctx.paths.codexHome, "hooks.json");
    const edit = ctx.edits.find((e) => e.path === hooksFile);
    const createdByUs = edit ? !edit.existed : !!prevCodex?.hooks_created;

    if (fs.existsSync(hooksFile)) {
      const r = ctx.editor.revertJson({
        file: hooksFile,
        hookStyle: "matcher_groups",
        stripHooks: true,
        createdByUs,
        writtenSha256: edit?.written_sha256,
        preferredBackup: edit?.backup ?? prevCodex?.hooks_backup ?? null,
      });
      if (r.removedHooks > 0 || r.restoredBytes || r.deleted) {
        lines.push(
          `Removed ${r.removedHooks} Align hook handlers from ${hooksFile}${r.deleted ? " (file deleted; Align created it)" : ""}.`,
        );
      }
    }

    const configFile = path.join(ctx.paths.codexHome, "config.toml");
    if (ctx.editor.stripTomlBlock(configFile)) {
      lines.push(`Removed Align managed block from ${configFile}.`);
    }

    return lines;
  },

  async doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const hooksFile = path.join(ctx.paths.codexHome, "hooks.json");
    if (!fs.existsSync(hooksFile)) {
      checks.push({ level: "warn", name: "codex hooks", detail: "not installed" });
      return checks;
    }
    try {
      const raw = fs.readFileSync(hooksFile, "utf8");
      const doc = JSON.parse(raw) as { hooks?: Record<string, unknown[]> };
      const hasAll = CODEX_HOT.hookEvents.every((ev) => Array.isArray(doc.hooks?.[ev]) && doc.hooks![ev].length > 0);
      checks.push({
        level: hasAll ? "ok" : "warn",
        name: "codex hooks",
        detail: hasAll ? `installed (${hooksFile}; hosted web_search bypasses PreToolUse)` : "incomplete hook events; run `align install --codex`",
      });
    } catch {
      checks.push({ level: "fail", name: "codex hooks", detail: `unreadable ${hooksFile}` });
    }

    const configFile = path.join(ctx.paths.codexHome, "config.toml");
    if (fs.existsSync(configFile) && /^\s*hooks\s*=\s*false/m.test(fs.readFileSync(configFile, "utf8"))) {
      checks.push({ level: "warn", name: "codex config.toml", detail: "hooks = false under [features] disables all hooks" });
    }

    if (ctx.runSyntheticProbes !== false) {
      const probe = runSyntheticHookProbe(ctx.nodePath, ctx.hookJs, {
        harness: "codex",
        preToolEvent: "PreToolUse",
        sessionId: "doctor-probe-codex",
        payload: { session_id: "doctor-probe-codex", turn_id: "t1", tool_name: "Bash", tool_input: { command: "echo ok" }, cwd: ctx.paths.home },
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
          if ("continue" in j || "stopReason" in j || "suppressOutput" in j) return "forbidden Codex PreToolUse field emitted";
          return null;
        },
      });
      checks.push(probeToDoctorCheck("codex", probe));
    }

    return checks;
  },

  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[] {
    const found: TranscriptSource[] = [];
    for (const sub of ["sessions", "archived_sessions"]) {
      for (const hit of walkFiles(path.join(paths.codexHome, sub), (f) => /rollout-.*\.jsonl$/.test(path.basename(f)), minMtimeMs)) {
        found.push({ file: hit.file, harness: "codex", format: "jsonl", mtimeMs: hit.mtimeMs });
      }
    }
    return found;
  },

  createMeterParser(file: string): MeterParser<CodexFileState> {
    const fallbackId = `tc:${crypto.createHash("sha256").update(file).digest("hex").slice(0, 24)}`;
    return {
      initState: () => initCodexState(fallbackId),
      parseLine: (line, state) => parseCodexLine(line, state),
    };
  },
};
