// First-class OpenCode HarnessAdapter (cold + hot composition).
// Writes managed plugin shim at <opencodeDir>/plugins/align.ts and optional remote MCP in opencode.json
// without clobbering third-party plugins, third-party MCP entries, or JSONC files.
import fs from "node:fs";
import path from "node:path";
import { OPENCODE_HOT } from "./hot.ts";
import { binaryOnPath, isAlignMcpEntry } from "./shared/config-editor.ts";
import { openCodeHooksOff, openCodeVersion, type OpenCodeVersion } from "./shared/hooks-off.ts";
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

const OPENCODE_PLUGIN_MARKER = "align-local-managed";

function pluginShimContent(alignHome: string): string {
  const target = path.join(alignHome, "bin", "current", "supervision", "opencode-plugin.js");
  return [
    `// ${OPENCODE_PLUGIN_MARKER}: managed by \`align install --opencode\`; \`align uninstall\` removes this file.`,
    `export { default } from ${JSON.stringify(target)};`,
    "",
  ].join("\n");
}

function isOurOpenCodePlugin(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes(OPENCODE_PLUGIN_MARKER);
  } catch {
    return false;
  }
}

export const opencodeAdapter: HarnessAdapter = {
  ...OPENCODE_HOT,

  detect(paths: ResolvedHarnessPaths, env: NodeJS.ProcessEnv): DetectionResult {
    const evidence: string[] = [];
    let confidence: DetectionResult["confidence"] = "none";
    if (fs.existsSync(paths.opencodeDir)) {
      evidence.push(paths.opencodeDir);
      confidence = "config_dir";
    }
    const bin = binaryOnPath("opencode", env);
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
    const pluginFile = path.join(ctx.paths.opencodeDir, "plugins", "align.ts");

    if (fs.existsSync(pluginFile) && !isOurOpenCodePlugin(pluginFile)) {
      warnings.push(`Skipped ${pluginFile}: exists and is not managed by Align.`);
      return { harness: "opencode", changed: false, lines, warnings, actionsNeeded: [], edits };
    }

    const pluginRes = ctx.editor.writeManagedFile({
      file: pluginFile,
      harness: "opencode",
      content: pluginShimContent(ctx.alignHome),
      dryRun: ctx.dryRun,
    });
    edits.push(pluginRes.edit);
    if (pluginRes.status === "unchanged") {
      lines.push(`OpenCode plugin at ${pluginFile} is already up to date.`);
    } else {
      lines.push(`${ctx.dryRun ? "Would install" : "Installed"} OpenCode plugin at ${pluginFile}.`);
    }

    if (ctx.installMcp && ctx.remoteMcpUrl) {
      const cfgFile = path.join(ctx.paths.opencodeDir, "opencode.json");
      let skippedForeign = false;
      const mcpRes = ctx.editor.editJson({
        file: cfgFile,
        harness: "opencode",
        dryRun: ctx.dryRun,
        keys: [["mcp", "align"]],
        createdParents: [["mcp"]],
        stripHooksOnUninstall: false,
        mutate(doc) {
          const mcp = (doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp)
            ? doc.mcp
            : {}) as Record<string, unknown>;
          if (mcp.align !== undefined && !isAlignMcpEntry(mcp.align, ctx.alignHome, ctx.remoteMcpUrl)) {
            skippedForeign = true;
            return false;
          }
          mcp.align = { type: "remote", url: ctx.remoteMcpUrl, enabled: true };
          doc.mcp = mcp;
        },
      });
      if (skippedForeign) {
        warnings.push(`Skipped mcp.align in ${cfgFile}: an existing non-Align entry was preserved.`);
      } else if (mcpRes.warning) {
        warnings.push(mcpRes.warning);
      } else if (mcpRes.edit) {
        edits.push(mcpRes.edit);
      }
    }

    return {
      harness: "opencode",
      changed: pluginRes.status === "written",
      lines,
      warnings,
      actionsNeeded: [],
      edits,
    };
  },

  uninstall(ctx: AdapterUninstallContext): string[] {
    const lines: string[] = [];
    const pluginFile = path.join(ctx.paths.opencodeDir, "plugins", "align.ts");
    if (fs.existsSync(pluginFile) && isOurOpenCodePlugin(pluginFile)) {
      fs.rmSync(pluginFile, { force: true });
      lines.push(`Removed Align OpenCode plugin (${pluginFile}).`);
    }
    const cfgFile = path.join(ctx.paths.opencodeDir, "opencode.json");
    const mcpEdit = ctx.edits.find((e) => e.path === cfgFile);
    if (mcpEdit && fs.existsSync(cfgFile)) {
      const r = ctx.editor.revertJson({
        file: cfgFile,
        stripHooks: false,
        keys: mcpEdit.keys,
        createdParents: mcpEdit.created_parents,
        createdByUs: !mcpEdit.existed,
        preferredBackup: mcpEdit.backup,
      });
      if (r.removedKeys > 0 || r.restoredBytes || r.deleted) {
        lines.push(`Removed Align MCP entry from ${cfgFile}.`);
      }
    }
    return lines;
  },

  hooksOff: (_paths, env) => openCodeHooksOff(openCodeVersion(env)),

  async doctor(ctx: AdapterDoctorContext): Promise<DoctorCheck[]> {
    const pluginFile = path.join(ctx.paths.opencodeDir, "plugins", "align.ts");
    if (!fs.existsSync(pluginFile)) {
      return [{ level: "warn", name: "opencode plugin", detail: "not installed" }];
    }
    let version: OpenCodeVersion | null = null;
    const check = (level: DoctorCheck["level"], detail: string): DoctorCheck[] => [{ level, name: "opencode plugin", detail, off: openCodeHooksOff(version) }];
    if (!isOurOpenCodePlugin(pluginFile)) return check("warn", `${pluginFile} is not managed by Align`);
    version = openCodeVersion(ctx.env);
    if (!version) {
      return check("warn", `installed (${pluginFile}), but \`opencode --version\` gives no version here. The plugin is for OpenCode 1.18.29 or later and OpenCode 2`);
    }
    if (version[0] > 2) {
      return check("warn", `installed (${pluginFile}), but not built for OpenCode ${version.join(".")}, only for OpenCode 1 and 2. Look for a newer Align`);
    }
    // `align supervise install` of an Align from before this one wrote a file that names only the OpenCode 1 function.
    if (version[0] === 2 && !/\bdefault\b/.test(fs.readFileSync(pluginFile, "utf8"))) {
      return check("fail", `OpenCode ${version.join(".")} does not load ${pluginFile}, which is for OpenCode 1. Run \`align install --opencode\``);
    }
    return check("ok", `installed for OpenCode ${version.join(".")} (${pluginFile}; the plugin reports the tokens)`);
  },

  discoverTranscripts(): TranscriptSource[] {
    // OpenCode reports exact tokens in-process via client.session.messages() on session.idle (plugin_reported).
    return [];
  },
};
