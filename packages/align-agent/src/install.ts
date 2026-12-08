// Unified `align install` / `align uninstall` driven by HarnessAdapter registry and ConfigEditor.
// Preserves 100% backward compatibility for Claude Code skills-dir plugin and Codex static hooks.json,
// while supporting Antigravity (~/.gemini/config/hooks.json), Cursor (~/.cursor/hooks.json),
// Gemini CLI (~/.gemini/settings.json), and OpenCode (~/.config/opencode/plugins/align.ts).
// ALIGN_HOME/install.json records what was added so uninstall reverts cleanly.
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_POST_FLAG, claudePluginDir, claudePluginHooksFile } from "./adapters/claude-code.ts";
import {
  ADAPTERS,
  ALL_ADAPTERS,
  detectAllHarnesses,
  resolveHarnessPaths,
} from "./adapters/registry.ts";
import {
  backupsOf,
  ConfigEditor,
  sha256File,
  stripMatcherGroupHooks,
} from "./adapters/shared/config-editor.ts";
import { shellQuote } from "./adapters/shared/hook-wire.ts";
import type { BuiltinHarnessId, FileEditRecord } from "./adapters/types.ts";
import type { Paths } from "./paths.ts";
import { readJson, writeJsonAtomic } from "./shared/fsx.ts";
import { layout } from "./shared/layout.ts";

export { sha256File };

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"] as const;

/**
 * Backward-compatible event list helper used by local-topology, doctor, and tests.
 */
export function hookEvents(harness: "claude" | "codex"): readonly string[] {
  return harness === "claude" ? ADAPTERS["claude-code"].hookEvents : ADAPTERS.codex.hookEvents;
}

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export interface InstallOptions {
  claude?: boolean;
  codex?: boolean;
  antigravity?: boolean;
  cursor?: boolean;
  gemini?: boolean;
  opencode?: boolean;
  all?: boolean;
  noMcp?: boolean;
  remoteMcpUrl?: string | null;
  dryRun: boolean;
  distDir: string;
  version: string;
  nodePath: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallRecord {
  schema_version?: number;
  version: string;
  installed_at: string;
  node: string;
  hook_sha256: string;
  harnesses?: BuiltinHarnessId[];
  files?: FileEditRecord[];
  /** `skills_created`: the skills folder (CLAUDE_CONFIG_DIR/skills) did not exist before Align's first install, so
   *  uninstall removes it when it is empty again. Absent in records from before: never removed. */
  claude?: { plugin: string; skills_created?: boolean };
  codex?: { hooks: string; hooks_backup: string | null; hooks_created: boolean };
}

/** The Claude Code plugin folder. `claude plugin disable align@skills-dir` turns it off without uninstalling. */
export function pluginDir(paths: Paths): string {
  return claudePluginDir(paths.claudeDir);
}

export function pluginHooksFile(paths: Paths): string {
  return claudePluginHooksFile(paths.claudeDir);
}

/** Claude Code's PreToolUse says the plugin installs PostToolUse too. */
export const POST_FLAG = CLAUDE_POST_FLAG;

export function hookCommand(nodePath: string, alignHome: string, harness: "claude" | "codex", event: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(path.join(alignHome, "bin", "current", "hook.js"))} ${harness} ${event}${harness === "claude" && event === "PreToolUse" ? ` ${POST_FLAG}` : ""}`;
}

/** Remove our handlers from a hooks object (Claude settings.hooks or Codex hooks.json .hooks). Returns count removed. */
export function stripHooks(hooks: Record<string, unknown> | undefined, alignHome: string): number {
  return stripMatcherGroupHooks(hooks, path.join(alignHome, "bin", "current", "hook.js"));
}

export function mergeHooks(hooks: Record<string, unknown>, alignHome: string, nodePath: string, harness: "claude" | "codex"): void {
  stripHooks(hooks, alignHome);
  for (const event of hookEvents(harness)) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const handler = { type: "command", command: hookCommand(nodePath, alignHome, harness, event), timeout: 5 };
    const group: Record<string, unknown> = TOOL_EVENTS.has(event) ? { matcher: "*", hooks: [handler] } : { hooks: [handler] };
    groups.push(group);
    hooks[event] = groups;
  }
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function selectTargetHarnesses(o: InstallOptions, hPaths: ReturnType<typeof resolveHarnessPaths>, env: NodeJS.ProcessEnv): BuiltinHarnessId[] {
  const explicit: BuiltinHarnessId[] = [];
  if (o.claude) explicit.push("claude-code");
  if (o.codex) explicit.push("codex");
  if (o.antigravity) explicit.push("antigravity");
  if (o.cursor) explicit.push("cursor");
  if (o.gemini) explicit.push("gemini-cli");
  if (o.opencode) explicit.push("opencode");
  if (explicit.length) return explicit;

  if (o.all) {
    const detected = detectAllHarnesses(hPaths, env);
    const found = ALL_ADAPTERS.filter((a) => detected[a.id].installed).map((a) => a.id);
    return found.length ? found : ["claude-code", "codex"];
  }

  // Default (no flags): preserve 100% backward compatibility with Claude Code + Codex.
  return ["claude-code", "codex"];
}

export function install(paths: Paths, o: InstallOptions): { lines: string[]; record: InstallRecord } {
  const env = o.env ?? process.env;
  const home = paths.alignHome;
  const hPaths = resolveHarnessPaths(paths, env);
  const lines: string[] = [];
  const say = (s: string) => lines.push(s);
  const prev = readJson<InstallRecord>(layout.install(home));

  const targets = selectTargetHarnesses(o, hPaths, env);
  const prevHarnesses = new Set<BuiltinHarnessId>(prev?.harnesses ?? []);
  if (prev?.claude) prevHarnesses.add("claude-code");
  if (prev?.codex) prevHarnesses.add("codex");

  const record: InstallRecord = {
    schema_version: 2,
    version: o.version,
    installed_at: new Date().toISOString(),
    node: o.nodePath,
    hook_sha256: sha256File(path.join(o.distDir, "hook.js")) || "",
    harnesses: [...new Set([...prevHarnesses, ...targets])],
    files: [...(prev?.files ?? [])],
    ...(prev?.claude ? { claude: prev.claude } : {}),
    ...(prev?.codex ? { codex: prev.codex } : {}),
  };

  const binDir = path.join(home, "bin", o.version);
  const current = path.join(home, "bin", "current");
  say(`${o.dryRun ? "Would copy" : "Copying"} ${o.distDir} to ${binDir} and point ${current} at it.`);
  if (!o.dryRun) {
    fs.rmSync(binDir, { recursive: true, force: true });
    copyDir(o.distDir, binDir);
    fs.writeFileSync(path.join(binDir, "package.json"), JSON.stringify({ type: "module", name: "align-agent-runtime", version: o.version }) + "\n");
    const tmp = `${current}.tmp-${process.pid}`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(binDir, tmp);
    fs.renameSync(tmp, current);
  }

  const editor = new ConfigEditor(home);
  const hookJs = path.join(home, "bin", "current", "hook.js");
  const mcpStdioJs = path.join(home, "bin", "current", "supervision", "mcp", "stdio.js");

  const editsByPath = new Map<string, FileEditRecord>((record.files ?? []).map((e) => [e.path, e]));
  const warnings: string[] = [];
  const actions: string[] = [];

  for (const id of targets) {
    const adapter = ADAPTERS[id];
    const res = adapter.install({
      paths: hPaths,
      env,
      alignHome: home,
      nodePath: o.nodePath,
      hookJs,
      mcpStdioJs,
      remoteMcpUrl: o.remoteMcpUrl ?? null,
      version: o.version,
      installMcp: o.noMcp ? false : Boolean(o.remoteMcpUrl),
      dryRun: o.dryRun,
      editor,
      prevRecord: prev as Record<string, unknown> | null,
    });
    lines.push(...res.lines);
    warnings.push(...res.warnings);
    actions.push(...res.actionsNeeded);
    for (const edit of res.edits) {
      const prior = editsByPath.get(edit.path);
      // Preserve earliest existed/backup provenance across reinstalls so uninstall knows whether Align created the file.
      editsByPath.set(edit.path, prior ? { ...edit, existed: prior.existed, backup: prior.backup ?? edit.backup } : edit);
    }
    if (id === "claude-code" && res.legacyRecord) {
      record.claude = res.legacyRecord as InstallRecord["claude"];
    }
    if (id === "codex" && res.legacyRecord) {
      record.codex = res.legacyRecord as InstallRecord["codex"];
    }
  }

  for (const w of warnings) {
    if (!lines.some((l) => l.includes(w))) say(`  Warning: ${w}`);
  }
  if (actions.length && targets.some((t) => t !== "claude-code" && t !== "codex")) {
    say("One-time actions needed:");
    for (const a of actions) say(`  - ${a}`);
  }

  record.files = [...editsByPath.values()];
  if (!o.dryRun) writeJsonAtomic(layout.install(home), record);
  return { lines, record };
}

export function uninstall(paths: Paths, opts: { purge: boolean; env?: NodeJS.ProcessEnv }): string[] {
  const env = opts.env ?? process.env;
  const home = paths.alignHome;
  const hPaths = resolveHarnessPaths(paths, env);
  const lines: string[] = [];
  const rec = readJson<InstallRecord>(layout.install(home));
  const editor = new ConfigEditor(home);
  const allEdits = rec?.files ?? [];

  // Run uninstall for every installed adapter (plus Claude Code and Codex always for v1 compatibility).
  const toUninstall = new Set<BuiltinHarnessId>(["claude-code", "codex"]);
  for (const h of rec?.harnesses ?? []) toUninstall.add(h);
  for (const e of allEdits) toUninstall.add(e.harness);

  for (const id of toUninstall) {
    const adapter = ADAPTERS[id];
    if (!adapter) continue;
    const harnessEdits = allEdits.filter((e) => e.harness === id);
    const removed = adapter.uninstall({
      paths: hPaths,
      alignHome: home,
      editor,
      edits: harnessEdits,
      prevRecord: rec as Record<string, unknown> | null,
    });
    lines.push(...removed);
  }

  // Clean up any remaining Align backup files on known config targets.
  const trackedFiles = new Set<string>([
    path.join(paths.claudeDir, "settings.json"),
    rec?.codex?.hooks || path.join(paths.codexHome, "hooks.json"),
    path.join(hPaths.geminiConfigDir, "hooks.json"),
    path.join(hPaths.cursorDir, "hooks.json"),
    hPaths.geminiSettingsFile,
    ...allEdits.map((e) => e.path),
  ]);
  const removedBackups: string[] = [...editor.cleanedBackups];
  for (const f of trackedFiles) {
    for (const b of backupsOf(f)) {
      fs.rmSync(b, { force: true });
      if (!removedBackups.includes(b)) removedBackups.push(b);
    }
  }
  if (removedBackups.length) {
    lines.push(`Removed ${removedBackups.length} backup file(s) Align made when installing (${removedBackups.map((b) => path.basename(b)).join(", ")}).`);
  }

  for (const name of ["context-cost", "budgets-cache", "budget-attribution", "budget-shown"]) {
    fs.rmSync(path.join(home, name), { recursive: true, force: true });
  }

  if (opts.purge) {
    fs.rmSync(home, { recursive: true, force: true });
    lines.push(`Deleted ${home} (local ledger, keys and tokens).`);
  } else {
    fs.rmSync(path.join(home, "bin"), { recursive: true, force: true });
    fs.rmSync(layout.install(home), { force: true });
    lines.push(`Kept ${home} (local ledger and keys). Use --purge to delete it.`);
  }
  if (!lines.length) lines.push("Nothing to remove.");
  return lines;
}
