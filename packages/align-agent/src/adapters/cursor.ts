// First-class Cursor HarnessAdapter (cold + hot composition).
// Wires ~/.cursor/hooks.json (version: 1) with flat camelCase arrays, native `failClosed: true` on
// preToolUse + beforeShellExecution, ~/.cursor/mcp.json (non-clobbering), and honest `partial_unmetered`
// metering disclosure (never fabricating $0.00 or synthetic token counts).
import fs from "node:fs";
import path from "node:path";
import { CURSOR_HOT } from "./hot.ts";
import {
  binaryOnPath,
  isAlignMcpEntry,
  stripFlatCommandHooks,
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
  ResolvedHarnessPaths,
  TranscriptSource,
} from "./types.ts";

const CURSOR_FAIL_CLOSED_EVENTS = new Set(["preToolUse", "beforeShellExecution"]);

export function cursorHookCommand(nodePath: string, hookJs: string, event: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(hookJs)} cursor ${event}`;
}

export const cursorAdapter: HarnessAdapter = {
  ...CURSOR_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.cursorDir)) {
      evidence.push(paths.cursorDir);
      confidence = "config_dir";
    }
    for (const dir of paths.cursorAppSupportDirs) {
      if (fs.existsSync(dir)) {
        evidence.push(dir);
        if (confidence === "none") confidence = "config_dir";
      }
    }
    const bin = binaryOnPath("cursor", env);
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
    const hooksFile = path.join(ctx.paths.cursorDir, "hooks.json");

    const res = ctx.editor.editJson({
      file: hooksFile,
      harness: "cursor",
      dryRun: ctx.dryRun,
      hookStyle: "flat_commands",
      stripHooksOnUninstall: true,
      mutate(doc) {
        if (doc.version === undefined) doc.version = 1;
        const hooks = (doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
          ? doc.hooks
          : {}) as Record<string, unknown>;
        stripFlatCommandHooks(hooks, ctx.editor.marker);
        for (const event of CURSOR_HOT.hookEvents) {
          const existing = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
          const entry: Record<string, unknown> = {
            command: cursorHookCommand(ctx.nodePath, ctx.hookJs, event),
            timeout: 5,
            ...(CURSOR_FAIL_CLOSED_EVENTS.has(event) ? { failClosed: true } : {}),
          };
          existing.push(entry);
          hooks[event] = existing;
        }
        doc.hooks = hooks;
      },
    });

    if (res.warning) warnings.push(res.warning);
    if (res.edit) edits.push(res.edit);

    if (res.status === "unchanged") {
      lines.push(`Cursor hooks in ${hooksFile} are already up to date.`);
    } else if (res.status === "written") {
      lines.push(
        `${ctx.dryRun ? "Would merge" : "Merged"} Cursor hooks (${CURSOR_HOT.hookEvents.join(", ")}; failClosed: true on preToolUse and beforeShellExecution) into ${hooksFile}${res.edit?.backup ? `; backup ${res.edit.backup}` : ""}.`,
      );
    }
    lines.push("  Note: Cursor bills token usage cloud-side, so Align reports Cursor spend honestly as \"Spend not metered locally\".");

    if (ctx.installMcp && (ctx.remoteMcpUrl || fs.existsSync(ctx.mcpStdioJs))) {
      const mcpFile = path.join(ctx.paths.cursorDir, "mcp.json");
      let skippedForeign = false;
      const mcpRes = ctx.editor.editJson({
        file: mcpFile,
        harness: "cursor",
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
            ? { url: ctx.remoteMcpUrl }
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
      harness: "cursor",
      changed: res.status === "written",
      lines,
      warnings,
      actionsNeeded: [],
      edits,
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const hooksFile = path.join(ctx.paths.cursorDir, "hooks.json");
    const hooksEdit = ctx.edits.find((e) => e.path === hooksFile);
    if (fs.existsSync(hooksFile)) {
      const r = ctx.editor.revertJson({
        file: hooksFile,
        hookStyle: "flat_commands",
        stripHooks: true,
        createdByUs: hooksEdit ? !hooksEdit.existed : false,
        writtenSha256: hooksEdit?.written_sha256,
        preferredBackup: hooksEdit?.backup,
        emptyKeys: ["version"],
      });
      if (r.removedHooks > 0 || r.restoredBytes || r.deleted) {
        lines.push(`Removed ${r.removedHooks} Align hook handlers from ${hooksFile}${r.deleted ? " (file deleted; Align created it)" : ""}.`);
      }
    }

    const mcpFile = path.join(ctx.paths.cursorDir, "mcp.json");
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
    const hooksFile = path.join(ctx.paths.cursorDir, "hooks.json");
    if (!fs.existsSync(hooksFile)) {
      checks.push({ level: "warn", name: "cursor hooks", detail: "not installed" });
      return checks;
    }
    try {
      const doc = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as {
        version?: number;
        hooks?: Record<string, Array<{ command?: string; failClosed?: boolean }>>;
      };
      const hasAll = CURSOR_HOT.hookEvents.every((ev) => Array.isArray(doc.hooks?.[ev]) && doc.hooks![ev].length > 0);
      const failClosedOk = ["preToolUse", "beforeShellExecution"].every((ev) =>
        (doc.hooks?.[ev] ?? []).some((h) => h.failClosed === true),
      );
      checks.push({
        level: hasAll && failClosedOk && doc.version === 1 ? "ok" : "warn",
        name: "cursor hooks",
        detail: hasAll && failClosedOk
          ? `installed (${hooksFile}; failClosed: true; spend not metered locally)`
          : "missing events or failClosed: true; run `align install --cursor`",
      });
    } catch {
      checks.push({ level: "fail", name: "cursor hooks", detail: `unreadable ${hooksFile}` });
    }

    if (ctx.runSyntheticProbes !== false) {
      const probe = runSyntheticHookProbe(ctx.nodePath, ctx.hookJs, {
        harness: "cursor",
        preToolEvent: "beforeShellExecution",
        sessionId: "doctor-probe-cursor",
        payload: {
          conversation_id: "doctor-probe-cursor",
          generation_id: "gen_1",
          command: "echo ok",
          cwd: ctx.paths.home,
        },
        assertAllow(stdout, exitCode) {
          if (exitCode !== 0) return `expected exit 0, got ${exitCode}`;
          const j = JSON.parse(stdout || "{}");
          if (j.permission !== "allow") return `expected {permission:"allow"}, got ${stdout}`;
          return null;
        },
        assertDeny(stdout, _stderr, exitCode) {
          if (exitCode !== 0 && exitCode !== 2) return `expected exit 0 or 2, got ${exitCode}`;
          const j = JSON.parse(stdout || "{}");
          if (j.permission !== "deny" || typeof j.agent_message !== "string" || typeof j.user_message !== "string") {
            return `expected {permission:"deny",user_message,agent_message}, got ${stdout}`;
          }
          return null;
        },
      });
      checks.push(probeToDoctorCheck("cursor", probe));
    }

    return checks;
  },

  discoverTranscripts(paths: ResolvedHarnessPaths, minMtimeMs: number): TranscriptSource[] {
    // Cursor agent transcripts support session/activity discovery only; token counts are cloud-opaque (partial_unmetered).
    return walkFiles(
      path.join(paths.cursorDir, "projects"),
      (f) => f.includes(`${path.sep}agent-transcripts${path.sep}`) && f.endsWith(".jsonl"),
      minMtimeMs,
      5,
    ).map((hit) => ({
      file: hit.file,
      harness: "cursor",
      format: "jsonl",
      mtimeMs: hit.mtimeMs,
    }));
  },
};
