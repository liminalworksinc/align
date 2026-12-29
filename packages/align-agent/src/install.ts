// Unified `align install` / `align uninstall` driven by HarnessAdapter registry and ConfigEditor.
// Preserves 100% backward compatibility for Claude Code skills-dir plugin and Codex static hooks.json,
// while supporting Antigravity (~/.gemini/config/hooks.json), Cursor (~/.cursor/hooks.json),
// Gemini CLI (~/.gemini/settings.json), and OpenCode (~/.config/opencode/plugins/align.ts).
// ALIGN_HOME/install.json records what was added so uninstall reverts cleanly.
import crypto from "node:crypto";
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
  binaryOnPath,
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

/** The Claude Code hooks as `align status` and `align doctor` say it: the `present` events of Align's plugin, and whether
 *  an `older` Align wrote it (its PreToolUse does not say that it has PostToolUse). What is missing decides the words. */
export function claudeHookState(present: readonly string[], older: boolean): string {
  const all = hookEvents("claude");
  if (!present.length) return "not installed";
  const edits = "edits in its sessions are confirmed from the files' content, not by Claude Code; run `align install`";
  if (present.length === all.length) return older ? `installed by an older Align (${edits})` : "installed";
  const onlyPrompts = !older && all.every((e) => present.includes(e) || e === "Notification");
  return `partial (${present.length}/${all.length}; ${onlyPrompts ? "permission prompts are not reported; run `align install`" : edits})`;
}

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export interface InstallOptions {
  claude?: boolean;
  codex?: boolean;
  antigravity?: boolean;
  cursor?: boolean;
  gemini?: boolean;
  opencode?: boolean;
  noMcp?: boolean;
  remoteMcpUrl?: string | null;
  dryRun: boolean;
  distDir: string;
  version: string;
  nodePath: string;
  env?: NodeJS.ProcessEnv;
}

/** The hash of the installed hook: its entry file and hook-main.js beside it, which holds the hook itself. An older install has the entry alone. */
export function hookSha(entry: string): string | null {
  const [first, main] = [sha256File(entry), sha256File(path.join(path.dirname(entry), "hook-main.js"))];
  return first && main ? crypto.createHash("sha256").update(first + main).digest("hex") : first;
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

/** Every file of `src` is in `dest`, byte for byte. */
function holdsCopy(src: string, dest: string): boolean {
  try {
    return fs.readdirSync(src, { withFileTypes: true }).every((e) => {
      const [s, d] = [path.join(src, e.name), path.join(dest, e.name)];
      return e.isDirectory() ? holdsCopy(s, d) : !e.isFile() || fs.readFileSync(s).equals(fs.readFileSync(d));
    });
  } catch {
    return false;
  }
}

/**
 * Copies the package beside the copies already there and points `current` at it with one rename, so a hook that starts
 * during an install finds a whole copy, the old or the new one: a missing file would let a stopped session's tools run.
 * The same build is left as it is. The copy just left stays for the hooks still running from it; older ones of this
 * version go.
 */
function putInPlace(distDir: string, bin: string, version: string): string {
  const current = path.join(bin, "current");
  let left: string | null = null;
  try {
    const real = fs.realpathSync(current);
    if (holdsCopy(distDir, real) && readJson<{ version?: string }>(path.join(real, "package.json"))?.version === version) return real;
    left = path.basename(real);
  } catch {
    /* the first install */
  }
  const name = `${version}-${Date.now().toString(36)}-${process.pid.toString(36)}`;
  const dest = path.join(bin, name);
  copyDir(distDir, dest);
  fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ type: "module", name: "align-agent-runtime", version }) + "\n");
  const tmp = `${current}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(dest, tmp);
  fs.renameSync(tmp, current);
  for (const old of fs.readdirSync(bin)) {
    if ((old === version || old.startsWith(`${version}-`)) && old !== name && old !== left) fs.rmSync(path.join(bin, old), { recursive: true, force: true });
  }
  return dest;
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

  const detected = detectAllHarnesses(hPaths, env);
  const found = ALL_ADAPTERS.filter((a) => detected[a.id].installed).map((a) => a.id);
  return found.length ? found : ["claude-code", "codex"];
}

/** What uninstall needs to know after a reinstall: how the file was before Align's first install, and everything any of
 *  the installs added. A file that was gone at this install starts over as one Align made. */
function mergeEdit(prior: FileEditRecord | undefined, edit: FileEditRecord): FileEditRecord {
  if (!prior || !edit.existed) return edit;
  const union = (a: string[][] = [], b: string[][] = []) => [...new Map([...a, ...b].map((k) => [JSON.stringify(k), k])).values()];
  const keys = union(prior.keys, edit.keys);
  const parents = union(prior.created_parents, edit.created_parents);
  return {
    ...edit,
    existed: prior.existed,
    backup: prior.backup,
    ...(keys.length ? { keys } : {}),
    ...(parents.length ? { created_parents: parents } : {}),
  };
}

/** Which of `installed` (hooks written for them) are Claude Code or Codex and not on this computer: no command on the
 *  PATH, and nothing in the app's folder but what Align puts there. A computer with no coding app gets the hooks of both,
 *  for when one is installed later. */
export function appsNotFound(installed: readonly BuiltinHarnessId[], paths: Paths, env: NodeJS.ProcessEnv): string[] {
  const h = resolveHarnessPaths(paths, env);
  const holdsMore = (dir: string, ours: string) => {
    try {
      return fs.readdirSync(dir).some((name) => name !== ours && !name.startsWith(`${ours}.`));
    } catch {
      return false;
    }
  };
  const claude = !!binaryOnPath("claude", env) || fs.existsSync(h.claudeJson) || holdsMore(h.claudeDir, "skills") || holdsMore(path.join(h.claudeDir, "skills"), "align");
  const codex = !!binaryOnPath("codex", env) || holdsMore(h.codexHome, "hooks.json");
  return [...(!claude && installed.includes("claude-code") ? ["Claude Code"] : []), ...(!codex && installed.includes("codex") ? ["Codex"] : [])];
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
    hook_sha256: hookSha(path.join(o.distDir, "hook.js")) || "",
    harnesses: [...new Set([...prevHarnesses, ...targets])],
    files: [...(prev?.files ?? [])],
    ...(prev?.claude ? { claude: prev.claude } : {}),
    ...(prev?.codex ? { codex: prev.codex } : {}),
  };

  const bin = path.join(home, "bin");
  const current = path.join(bin, "current");
  if (o.dryRun) say(`Would copy ${o.distDir} to a folder of its own in ${bin} and point ${current} at it.`);
  else say(`${current} points at ${putInPlace(o.distDir, bin, o.version)}, a copy of ${o.distDir}.`);

  const editor = new ConfigEditor(home);
  const hookJs = path.join(home, "bin", "current", "hook.js");
  const mcpStdioJs = path.join(home, "bin", "current", "supervision", "mcp-stdio.js");

  const editsByPath = new Map<string, FileEditRecord>((record.files ?? []).map((e) => [e.path, e]));
  const warnings: string[] = [];
  const actions: string[] = [];

  const writeRecord = () => {
    record.files = [...editsByPath.values()];
    if (!o.dryRun) writeJsonAtomic(layout.install(home), record);
  };
  const installOne = (id: BuiltinHarnessId) => ADAPTERS[id].install({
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

  for (const [i, id] of targets.entries()) {
    let res: ReturnType<typeof installOne>;
    try {
      res = installOne(id);
    } catch (e) {
      // What went in before this one failed is on record, so `align uninstall` takes it out again.
      if (i) {
        record.harnesses = [...new Set([...prevHarnesses, ...targets.slice(0, i + 1)])];
        writeRecord();
      }
      throw e;
    }
    lines.push(...res.lines);
    warnings.push(...res.warnings);
    const off = ADAPTERS[id].hooksOff?.(hPaths, env);
    if (off && !off.trust) warnings.push(`${ADAPTERS[id].displayName}: installed, but ${off.why}. ${off.fix}`);
    actions.push(...res.actionsNeeded);
    for (const edit of res.edits) {
      editsByPath.set(edit.path, mergeEdit(editsByPath.get(edit.path), edit));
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

  writeRecord();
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

  // Every app, recorded or not: an install that stopped halfway may have left hooks without a record.
  for (const adapter of ALL_ADAPTERS) {
    const harnessEdits = allEdits.filter((e) => e.harness === adapter.id);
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
  const stuck = editor.notReverted;
  for (const { file, why } of stuck) {
    lines.push(`Could not remove Align from ${file}: ${why}. Nothing in it was changed and its backups are kept. Fix the file and run \`align uninstall${opts.purge ? " --purge" : ""}\` again, or delete the entries that name ${editor.marker} yourself.`);
  }
  for (const f of trackedFiles) {
    if (stuck.some((s) => s.file === f)) continue;
    editor.cleanBackups(f, allEdits.find((e) => e.path === f)?.keys);
  }
  const removedBackups = editor.cleanedBackups;
  if (removedBackups.length) {
    lines.push(`Removed ${removedBackups.length} backup file(s) Align made when installing (${removedBackups.map((b) => path.basename(b)).join(", ")}).`);
  }

  for (const { backup, file } of editor.keptBackups) {
    lines.push(`Kept ${backup}: it holds settings that ${fs.existsSync(file) ? `are no longer in ${file}` : `were in ${file}, which is gone`}. Delete it if you don't need them.`);
  }

  for (const name of ["context-cost", "budgets-cache", "budget-attribution", "budget-shown"]) {
    fs.rmSync(path.join(home, name), { recursive: true, force: true });
  }

  if (stuck.length) {
    // The hooks left behind still run from bin/, and the next uninstall needs the record.
    if (opts.purge) for (const name of fs.readdirSync(home)) if (name !== "bin" && name !== path.basename(layout.install(home))) fs.rmSync(path.join(home, name), { recursive: true, force: true });
    lines.push(`Kept ${path.join(home, "bin")} and ${layout.install(home)}${opts.purge ? "; the rest was deleted (local ledger, keys and tokens)" : ""}, because Align's hooks are still in place.`);
  } else if (opts.purge) {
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
