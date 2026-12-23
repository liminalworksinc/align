// `align install` / `align uninstall`.
//
// Install copies the runtime to ~/.align/bin/current (one static path every hook points at), registers hooks or plugins
// and MCP for each detected harness and each detected manifest adapter, writes a timestamped `.align-backup-<ts>` copy
// of every config file before touching it, and records what it wrote (with the SHA-256 of the result) in
// ~/.align/install.json.
//
// Uninstall restores each file from its backup byte for byte when the file is still exactly what Align wrote. When the
// harness or the user changed it since (Claude Code rewrites ~/.claude.json constantly), only Align's own entries are
// removed, so their newer changes survive.
import { ANTIGRAVITY_HOT } from "../../adapters/hot.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detected, loadManifests, type Manifest } from "../adapters/manifest.ts";
import { alignHome as resolveHome, layout } from "../paths.ts";

/** ALIGN_HOME, else the installed runtime's own home, else ~/.align (HOME taken from env). */
export function alignHomeFor(env: NodeJS.ProcessEnv): string {
  return resolveHome({ ...env, HOME: env.HOME || os.homedir() });
}
import { DEFAULT_PORT, VERSION } from "../version.ts";
import { copyDir, jsonText, missingDirs, readJsonObject, sha256File, writeAtomic } from "./fsx.ts";
import { installService, serviceFile, uninstallService } from "./service.ts";
import { SUPERVISOR_TOOL_NAMES } from "../mcp/listed.ts";
import { withWakePath } from "../engine/wake.ts";

export type HarnessId = "antigravity" | "claude" | "codex" | "cursor" | "gemini-cli" | "opencode";
export const HARNESSES: HarnessId[] = ["antigravity", "claude", "codex", "cursor", "gemini-cli", "opencode"];

export interface HarnessPaths {
  home: string;
  claudeDir: string;
  claudeJson: string;
  codexHome: string;
  geminiConfig: string;
  antigravityDir: string;
  geminiSettings: string;
  geminiTmpDir: string;
  cursorDir: string;
  opencodeDir: string;
}

export function harnessPaths(env: NodeJS.ProcessEnv = process.env): HarnessPaths {
  const home = env.HOME || os.homedir();
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const geminiBase = env.GEMINI_CLI_HOME || home;
  const geminiDir = path.join(geminiBase, ".gemini");
  return {
    home,
    claudeDir,
    claudeJson: env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json"),
    codexHome: env.CODEX_HOME || path.join(home, ".codex"),
    geminiConfig: path.join(home, ".gemini", "config"),
    antigravityDir: path.join(home, ".gemini", "antigravity"),
    geminiSettings: path.join(geminiDir, "settings.json"),
    geminiTmpDir: env.GEMINI_DATA_DIR || path.join(geminiDir, "tmp"),
    cursorDir: env.CURSOR_HOME || path.join(home, ".cursor"),
    opencodeDir: path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode"),
  };
}

export function detectHarnesses(p: HarnessPaths): Record<HarnessId, boolean> {
  // Disambiguation guard: NEVER detect Antigravity from bare ~/.gemini/, because Gemini CLI
  // also creates ~/.gemini/settings.json and ~/.gemini/tmp/.
  const hasAntigravity =
    fs.existsSync(p.antigravityDir) ||
    fs.existsSync(path.join(p.geminiConfig, "hooks.json")) ||
    fs.existsSync(path.join(p.geminiConfig, "mcp_config.json"));
  const hasGeminiCli = fs.existsSync(p.geminiSettings) || fs.existsSync(p.geminiTmpDir);
  return {
    claude: fs.existsSync(p.claudeDir) || fs.existsSync(p.claudeJson),
    codex: fs.existsSync(p.codexHome),
    antigravity: hasAntigravity,
    cursor: fs.existsSync(p.cursorDir),
    "gemini-cli": hasGeminiCli,
    opencode: fs.existsSync(p.opencodeDir),
  };
}

export interface FileEdit {
  path: string;
  harness: string;
  kind: "json" | "toml" | "file";
  existed: boolean;
  backup: string | null;
  written_sha256: string;
  /** JSON key paths Align set (removed on a surgical uninstall). */
  keys?: string[][];
  /** Parent objects Align created (removed again when empty). */
  created_parents?: string[][];
  /** Hook handlers whose command contains this marker belong to Align. */
  strip_hooks?: boolean;
}

export interface InstallRecord {
  version: string;
  installed_at: string;
  node: string;
  align_home: string;
  port: number;
  mcp_url: string;
  harnesses: string[];
  files: FileEdit[];
  created_dirs: string[];
  service: { kind: string; file: string | null } | null;
}

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  /** Built runtime to copy (dist/). */
  distDir: string;
  /** Explicit harness selection; empty or undefined means auto-detect. */
  only?: HarnessId[];
  mcp?: boolean;
  dryRun?: boolean;
  /** Start the background service (default true unless ALIGN_NO_SERVICE=1). */
  service?: boolean;
  port?: number;
  node?: string;
}

const MARK_BEGIN = "# >>> align (managed by `align install`; `align uninstall` removes this block) >>>";
const MARK_END = "# <<< align <<<";
const PLUGIN_MARK = "align-local-managed";

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

function hookCommand(node: string, hookJs: string, harness: string, event: string): string {
  return `${q(node)} ${q(hookJs)} ${harness} ${event}`;
}

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "BeforeTool", "AfterTool"]);
export const HOOK_EVENTS: Record<"claude" | "codex" | "antigravity" | "cursor" | "gemini-cli", string[]> = {
  claude: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "Notification"],
  codex: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"],
  antigravity: [...ANTIGRAVITY_HOT.hookEvents],
  cursor: ["sessionStart", "beforeSubmitPrompt", "preToolUse", "beforeShellExecution", "postToolUse", "stop"],
  "gemini-cli": ["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent"],
};

export function hooksObject(node: string, hookJs: string, harness: "claude" | "codex" | "antigravity" | "cursor" | "gemini-cli", observationHome?: string) {
  const out: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]> = {};
  for (const ev of HOOK_EVENTS[harness]) {
    const observation = observationHome ? " --observe " + q(observationHome) : "";
    const timeout = harness === "gemini-cli" ? 5000 : 5;
    const handler = { type: "command", command: hookCommand(node, hookJs, harness, ev) + observation, timeout };
    const matcher = harness === "gemini-cli" && TOOL_EVENTS.has(ev) ? ".*" : TOOL_EVENTS.has(ev) ? "*" : undefined;
    out[ev] = [matcher ? { matcher, hooks: [handler] } : { hooks: [handler] }];
  }
  return out;
}

/** Remove Align's handlers (commands naming our hook.js) from a hooks map. Returns how many were removed. */
export function stripHooks(hooks: Record<string, any> | undefined, owned: string | ReadonlySet<string>): number {
  if (!hooks || typeof hooks !== "object") return 0;
  let removed = 0;
  for (const ev of Object.keys(hooks)) {
    if (!Array.isArray(hooks[ev])) continue;
    const kept: unknown[] = [];
    for (const g of hooks[ev]) {
      if (!g || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const rest = g.hooks.filter((h: any) => {
        if (typeof h?.command !== "string") return true;
        return typeof owned === "string" ? !h.command.includes(owned) : !owned.has(h.command);
      });
      removed += g.hooks.length - rest.length;
      if (rest.length === g.hooks.length) kept.push(g);
      else if (rest.length) kept.push({ ...g, hooks: rest });
    }
    if (kept.length) hooks[ev] = kept;
    else delete hooks[ev];
  }
  return removed;
}

function getPath(o: any, keys: string[]): any {
  return keys.reduce((c, k) => (c && typeof c === "object" ? c[k] : undefined), o);
}

function setPath(o: any, keys: string[], v: unknown, created: string[][]): void {
  let c = o;
  keys.slice(0, -1).forEach((k, i) => {
    if (!c[k] || typeof c[k] !== "object") {
      c[k] = {};
      created.push(keys.slice(0, i + 1));
    }
    c = c[k];
  });
  c[keys[keys.length - 1]] = v;
}

class SkipEdit extends Error {}

/** Set an MCP entry, refusing to replace one under the same name that is not Align's. */
function claim(doc: Record<string, any>, keys: string[], value: unknown, created: string[][], file: string, ours: string[]): void {
  const cur = getPath(doc, keys);
  if (cur !== undefined && !ours.some((o) => JSON.stringify(cur).includes(o))) {
    throw new SkipEdit(`${file} already has "${keys.join(".")}" that is not Align's; left it as is (rename it, or register Align by hand).`);
  }
  setPath(doc, keys, value, created);
}

class Editor {
  edits: FileEdit[] = [];
  createdDirs: string[] = [];
  lines: string[] = [];
  warnings: string[] = [];
  dry: boolean;
  constructor(dry: boolean) {
    this.dry = dry;
  }

  private prepare(file: string): { existed: boolean; backup: string | null } {
    const existed = fs.existsSync(file);
    for (const d of missingDirs(path.dirname(file))) if (!this.createdDirs.includes(d)) this.createdDirs.push(d);
    let backup: string | null = null;
    if (existed) {
      backup = `${file}.align-backup-${stamp()}`;
      if (!this.dry) fs.copyFileSync(file, backup);
    }
    return { existed, backup };
  }

  json(file: string, harness: string, mutate: (doc: Record<string, any>, created: string[][]) => { keys: string[][]; strip_hooks?: boolean }): boolean {
    let doc: Record<string, any>;
    try {
      doc = readJsonObject(file);
    } catch (err) {
      this.warnings.push(`${harness}: left ${file} unchanged: ${(err as Error).message.split("\n")[0]} (not plain JSON). Register Align there by hand.`);
      return false;
    }
    const created: string[][] = [];
    let m: ReturnType<typeof mutate>;
    try {
      m = mutate(doc, created);
    } catch (err) {
      if (!(err instanceof SkipEdit)) throw err;
      this.warnings.push(`${harness}: ${err.message}`);
      return false;
    }
    const { existed, backup } = this.prepare(file);
    const text = jsonText(doc);
    if (!this.dry) writeAtomic(file, text, 0o600);
    this.edits.push({ path: file, harness, kind: "json", existed, backup, written_sha256: sha256Text(text), keys: m.keys, created_parents: created, ...(m.strip_hooks ? { strip_hooks: true } : {}) });
    this.lines.push(`${this.dry ? "Would update" : "Updated"} ${file}${backup ? ` (backup ${path.basename(backup)})` : " (new file)"}.`);
    return true;
  }

  tomlBlock(file: string, harness: string, block: string): boolean {
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (/^\s*\[mcp_servers\.align\]/m.test(before) && !before.includes(MARK_BEGIN)) {
      this.warnings.push(`${harness}: ${file} already defines [mcp_servers.align]; left it as is.`);
      return false;
    }
    const { existed, backup } = this.prepare(file);
    const text = `${before}${before && !before.endsWith("\n") ? "\n" : ""}${before ? "\n" : ""}${MARK_BEGIN}\n${block}${MARK_END}\n`;
    if (!this.dry) writeAtomic(file, text, 0o600);
    this.edits.push({ path: file, harness, kind: "toml", existed, backup, written_sha256: sha256Text(text) });
    this.lines.push(`${this.dry ? "Would update" : "Updated"} ${file}${backup ? ` (backup ${path.basename(backup)})` : " (new file)"}.`);
    return true;
  }

  file(file: string, harness: string, text: string): boolean {
    if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(PLUGIN_MARK)) {
      this.warnings.push(`${harness}: ${file} exists and is not Align's; left it as is.`);
      return false;
    }
    const { existed, backup } = this.prepare(file);
    if (!this.dry) writeAtomic(file, text, 0o644);
    this.edits.push({ path: file, harness, kind: "file", existed, backup, written_sha256: sha256Text(text) });
    this.lines.push(`${this.dry ? "Would write" : "Wrote"} ${file}.`);
    return true;
  }
}

const sha256Text = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

export function readRecord(alignHome: string): InstallRecord | null {
  try {
    return JSON.parse(fs.readFileSync(layout(alignHome).installManifest, "utf8"));
  } catch {
    return null;
  }
}

function copyRuntime(distDir: string, binCurrent: string, dry: boolean): void {
  if (path.resolve(distDir) === path.resolve(binCurrent) || dry) return;
  for (const f of ["hook.js", "mcp-stdio.js", "opencode-plugin.js", "daemon.js", "cli.js"]) {
    if (!fs.existsSync(path.join(distDir, f))) throw new Error(`${distDir} is missing ${f}; run npm run build first`);
  }
  const bin = path.dirname(binCurrent);
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const staging = path.join(bin, `.staging-${process.pid}`);
  const old = path.join(bin, `.old-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  copyDir(distDir, staging);
  fs.writeFileSync(path.join(staging, "package.json"), JSON.stringify({ name: "align-runtime", version: VERSION, type: "module", private: true }) + "\n");
  for (const f of ["hook.js", "cli.js", "daemon.js", "mcp-stdio.js"]) fs.chmodSync(path.join(staging, f), 0o755);
  if (fs.existsSync(binCurrent)) fs.renameSync(binCurrent, old);
  fs.renameSync(staging, binCurrent);
  fs.rmSync(old, { recursive: true, force: true });
}

export function install(o: InstallOptions): { lines: string[]; warnings: string[]; record: InstallRecord } {
  const env = o.env ?? process.env;
  const p = harnessPaths(env);
  const alignHome = alignHomeFor(env);
  const lay = layout(alignHome);
  const dry = !!o.dryRun;
  const lines: string[] = [];
  const prev = readRecord(alignHome);
  if (prev && !Array.isArray((prev as any).files)) {
    throw new Error(`${lay.installManifest} belongs to an earlier Align (align-agent). Run its \`align uninstall\` first, or install this one elsewhere with ALIGN_HOME=<folder>.`);
  }
  const foreign = ["credentials.json", "device_key", "device_secret"].filter((f) => fs.existsSync(path.join(alignHome, f)));
  if (foreign.length && !env.ALIGN_HOME_ALLOW_SHARED) {
    throw new Error(`${alignHome} holds another Align's data (${foreign.join(", ")}). Install this one elsewhere with ALIGN_HOME=<folder>, for example ALIGN_HOME=${path.join(p.home, ".align-local")}.`);
  }
  if (prev && !dry) {
    // Return every file to its pre-Align state first, so backups always hold the user's own content.
    lines.push(...uninstall({ env, purge: false, keepRuntime: true, unloadService: false }).map((l) => `(reinstall) ${l}`));
  }
  if (!dry) fs.mkdirSync(alignHome, { recursive: true, mode: 0o700 });
  const port = o.port ?? (Number(env.ALIGN_PORT) || DEFAULT_PORT);
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const node = o.node ?? process.execPath;
  const hookJs = path.join(lay.binCurrent, "hook.js");
  const mcpStdio = path.join(lay.binCurrent, "mcp-stdio.js");
  const mcp = o.mcp !== false;

  copyRuntime(o.distDir, lay.binCurrent, dry);
  lines.push(`${dry ? "Would copy" : "Copied"} the runtime to ${lay.binCurrent}.`);

  const ours = [mcpUrl, mcpStdio, lay.binCurrent];
  const found = detectHarnesses(p);
  const chosen = o.only?.length ? o.only : HARNESSES.filter((h) => found[h]);
  const skipped = HARNESSES.filter((h) => !chosen.includes(h));
  const ed = new Editor(dry);

  for (const h of chosen) {
    if (h === "claude") {
      const dir = path.join(p.claudeDir, "skills", "align");
      ed.file(path.join(dir, ".claude-plugin", "plugin.json"), h, jsonText({ name: "align", description: `Align supervision hooks (${PLUGIN_MARK})`, version: VERSION }));
      ed.file(path.join(dir, "hooks", "hooks.json"), h, jsonText({ description: PLUGIN_MARK, hooks: hooksObject(node, hookJs, "claude") }));
      if (mcp) ed.json(p.claudeJson, h, (doc, created) => (claim(doc, ["mcpServers", "align"], { type: "http", url: mcpUrl }, created, p.claudeJson, ours), { keys: [["mcpServers", "align"]] }));
      // Let supervisor steering wake an idle Claude Code session (cross-session messages start a new turn). A user's own
      // stricter choice ("hold" or "refuse") is kept.
      const settingsFile = path.join(p.claudeDir, "settings.json");
      ed.json(settingsFile, h, (doc, created) => {
        if (doc.crossSessionInbound !== undefined && doc.crossSessionInbound !== "accept") {
          throw new SkipEdit(`${settingsFile} sets crossSessionInbound to "${doc.crossSessionInbound}"; kept it (idle Claude sessions are then reached at their next prompt instead of woken).`);
        }
        if (doc.crossSessionInbound === "accept") return { keys: [] };
        setPath(doc, ["crossSessionInbound"], "accept", created);
        return { keys: [["crossSessionInbound"]] };
      });
    }
    if (h === "codex") {
      const hooksFile = path.join(p.codexHome, "hooks.json");
      ed.json(hooksFile, h, (doc, created) => {
        if (!doc.hooks || typeof doc.hooks !== "object") setPath(doc, ["hooks"], {}, created);
        stripHooks(doc.hooks, hookJs);
        for (const [ev, groups] of Object.entries(hooksObject(node, hookJs, "codex"))) doc.hooks[ev] = [...(Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : []), ...groups];
        return { keys: [], strip_hooks: true };
      });
      // Only the supervisor tools are enabled, so Codex never carries the worker-only schemas in its context.
      if (mcp) ed.tomlBlock(path.join(p.codexHome, "config.toml"), h, `[mcp_servers.align]\ncommand = ${JSON.stringify(node)}\nargs = [${JSON.stringify(mcpStdio)}]\nenabled_tools = [${SUPERVISOR_TOOL_NAMES.map((t) => JSON.stringify(t)).join(", ")}]\n`);
      ed.lines.push("Codex: open /hooks in Codex once and trust the Align hooks. The hook command is a static path, so upgrading Align never asks again.");
    }
    if (h === "antigravity") {
      ed.json(path.join(p.geminiConfig, "hooks.json"), h, (doc, created) => {
        if (!doc.hooks || typeof doc.hooks !== "object") setPath(doc, ["hooks"], {}, created);
        stripHooks(doc.hooks, hookJs);
        for (const [ev, groups] of Object.entries(hooksObject(node, hookJs, "antigravity"))) doc.hooks[ev] = [...(Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : []), ...groups];
        return { keys: [], strip_hooks: true };
      });
      if (mcp) ed.json(path.join(p.geminiConfig, "mcp_config.json"), h, (doc, created) => (claim(doc, ["mcpServers", "align"], { command: node, args: [mcpStdio] }, created, "mcp_config.json", ours), { keys: [["mcpServers", "align"]] }));
    }
    if (h === "cursor") {
      const hooksFile = path.join(p.cursorDir, "hooks.json");
      ed.json(hooksFile, h, (doc, created) => {
        if (doc.version === undefined) doc.version = 1;
        if (!doc.hooks || typeof doc.hooks !== "object") setPath(doc, ["hooks"], {}, created);
        for (const ev of HOOK_EVENTS.cursor) {
          const existing = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev].filter((item: any) => typeof item?.command !== "string" || !item.command.includes(hookJs)) : [];
          const failClosed = ev === "preToolUse" || ev === "beforeShellExecution";
          existing.push({ command: hookCommand(node, hookJs, "cursor", ev), timeout: 5, ...(failClosed ? { failClosed: true } : {}) });
          doc.hooks[ev] = existing;
        }
        return { keys: [], strip_hooks: true };
      });
      if (mcp) ed.json(path.join(p.cursorDir, "mcp.json"), h, (doc, created) => (claim(doc, ["mcpServers", "align"], { command: node, args: [mcpStdio] }, created, "mcp.json", ours), { keys: [["mcpServers", "align"]] }));
    }
    if (h === "gemini-cli") {
      ed.json(p.geminiSettings, h, (doc, created) => {
        if (!doc.hooks || typeof doc.hooks !== "object") setPath(doc, ["hooks"], {}, created);
        stripHooks(doc.hooks, hookJs);
        for (const [ev, groups] of Object.entries(hooksObject(node, hookJs, "gemini-cli"))) doc.hooks[ev] = [...(Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : []), ...groups];
        if (mcp) claim(doc, ["mcpServers", "align"], { command: node, args: [mcpStdio] }, created, p.geminiSettings, ours);
        return { keys: mcp ? [["mcpServers", "align"]] : [], strip_hooks: true };
      });
    }
    if (h === "opencode") {
      ed.file(path.join(p.opencodeDir, "plugins", "align.ts"), h, `// ${PLUGIN_MARK}: re-exports the Align runtime so upgrades never edit this folder.\nexport { AlignPlugin } from ${JSON.stringify(path.join(lay.binCurrent, "opencode-plugin.js"))};\n`);
      if (mcp) {
        const jsonc = path.join(p.opencodeDir, "opencode.jsonc");
        const file = path.join(p.opencodeDir, "opencode.json");
        if (!fs.existsSync(file) && fs.existsSync(jsonc)) ed.warnings.push(`opencode: ${jsonc} has comments Align will not rewrite; add "mcp": {"align": {"type": "remote", "url": "${mcpUrl}", "enabled": true}} by hand.`);
        else ed.json(file, h, (doc, created) => {
          if (!fs.existsSync(file)) doc.$schema = "https://opencode.ai/config.json";
          claim(doc, ["mcp", "align"], { type: "remote", url: mcpUrl, enabled: true }, created, file, ours);
          return { keys: [["mcp", "align"], ...(fs.existsSync(file) ? [] : [["$schema"]])] };
        });
      }
    }
  }

  // Tier B manifests.
  const manifests: Manifest[] = [...loadManifests(lay.adapters, p.home).manifests.values()].filter(detected);
  for (const m of manifests) {
    if (!mcp || !m.mcp_config) continue;
    const entry = JSON.parse(JSON.stringify(m.mcp_config.entry).replaceAll("{{mcp_url}}", mcpUrl).replaceAll("{{node}}", node.replace(/\\/g, "\\\\")).replaceAll("{{mcp_stdio}}", mcpStdio.replace(/\\/g, "\\\\")));
    ed.json(m.mcp_config.file, `adapter:${m.id}`, (doc, created) => (claim(doc, [m.mcp_config!.key, "align"], entry, created, m.mcp_config!.file, ours), { keys: [[m.mcp_config!.key, "align"]] }));
  }

  lines.push(...ed.lines);
  if (skipped.length && !o.only?.length) lines.push(`Not detected (skipped): ${skipped.join(", ")}.`);

  const svcLoad = o.service ?? env.ALIGN_NO_SERVICE !== "1";
  const svcPath = serviceFile(p.home).file;
  if (svcPath) for (const d of missingDirs(path.dirname(svcPath))) if (!ed.createdDirs.includes(d)) ed.createdDirs.push(d);
  const svc = installService({ node, daemon: path.join(lay.binCurrent, "daemon.js"), alignHome, port, home: p.home, log: path.join(alignHome, "align-d.log"), path: withWakePath(env.PATH, p.home) }, { load: svcLoad, dryRun: dry });
  lines.push(...svc.lines);

  const record: InstallRecord = {
    version: VERSION, installed_at: new Date().toISOString(), node, align_home: alignHome, port, mcp_url: mcpUrl,
    harnesses: [...chosen, ...manifests.map((m) => `adapter:${m.id}`)], files: ed.edits, created_dirs: ed.createdDirs, service: { kind: svc.kind, file: svc.file },
  };
  if (!dry) writeAtomic(lay.installManifest, jsonText(record), 0o600);
  lines.push(
    "",
    "Optional Tier A capture for any other harness (bring-your-own-key clients):",
    `  export ANTHROPIC_BASE_URL=http://127.0.0.1:${port}/proxy/anthropic`,
    `  export OPENAI_BASE_URL=http://127.0.0.1:${port}/proxy/openai/v1`,
    `  export GEMINI_API_BASE=http://127.0.0.1:${port}/proxy/google`,
    `  export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${port} OTEL_EXPORTER_OTLP_PROTOCOL=http/json`,
  );
  return { lines, warnings: ed.warnings, record };
}

function surgicalJson(e: FileEdit, hookJs: string): string {
  const doc = readJsonObject(e.path);
  for (const k of e.keys ?? []) {
    const parent = getPath(doc, k.slice(0, -1)) ?? (k.length === 1 ? doc : undefined);
    if (parent && typeof parent === "object") delete parent[k[k.length - 1]];
  }
  if (e.strip_hooks) stripHooks(doc.hooks, hookJs);
  for (const c of [...(e.created_parents ?? [])].sort((a, b) => b.length - a.length)) {
    const v = getPath(doc, c);
    if (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) {
      const parent = c.length === 1 ? doc : getPath(doc, c.slice(0, -1));
      if (parent) delete parent[c[c.length - 1]];
    }
  }
  return jsonText(doc);
}

export function uninstall(o: { env?: NodeJS.ProcessEnv; purge: boolean; keepRuntime?: boolean; unloadService?: boolean }): string[] {
  const env = o.env ?? process.env;
  const p = harnessPaths(env);
  const alignHome = alignHomeFor(env);
  const lay = layout(alignHome);
  const rec = readRecord(alignHome);
  const lines: string[] = [];
  const hookJs = path.join(lay.binCurrent, "hook.js");
  if (!rec) lines.push(`No install record at ${lay.installManifest}; nothing to restore.`);
  if (rec) {
    if (rec.service) lines.push(...uninstallService(rec.service.kind, rec.service.file, { unload: o.unloadService ?? env.ALIGN_NO_SERVICE !== "1" }));
    for (const e of [...rec.files].reverse()) {
      const current = sha256File(e.path);
      const untouched = current === e.written_sha256;
      try {
        if (current === null) {
          lines.push(`${e.path} is already gone.`);
        } else if (untouched && e.existed && e.backup && fs.existsSync(e.backup)) {
          writeAtomic(e.path, fs.readFileSync(e.backup));
          lines.push(`Restored ${e.path} byte for byte from ${path.basename(e.backup)}.`);
        } else if (untouched && !e.existed) {
          fs.rmSync(e.path, { force: true });
          lines.push(`Removed ${e.path} (Align created it).`);
        } else if (e.kind === "json") {
          writeAtomic(e.path, surgicalJson(e, hookJs));
          lines.push(`Removed Align's entries from ${e.path} (it changed after install, so other changes were kept).`);
        } else if (e.kind === "toml") {
          const text = fs.readFileSync(e.path, "utf8");
          const i = text.indexOf(MARK_BEGIN);
          const j = text.indexOf(MARK_END);
          if (i >= 0 && j > i) writeAtomic(e.path, (text.slice(0, i).replace(/\n\n$/, "\n") + text.slice(j + MARK_END.length + 1)).replace(/^\n$/, ""));
          lines.push(`Removed Align's block from ${e.path} (it changed after install, so other changes were kept).`);
        } else if (e.kind === "file") {
          if (fs.readFileSync(e.path, "utf8").includes(PLUGIN_MARK)) fs.rmSync(e.path, { force: true });
          lines.push(`Removed ${e.path}.`);
        }
        if (e.backup) fs.rmSync(e.backup, { force: true });
      } catch (err) {
        lines.push(`Could not restore ${e.path}: ${(err as Error).message}`);
      }
    }
    for (const d of [...rec.created_dirs].sort((a, b) => b.length - a.length)) {
      try {
        if (!fs.readdirSync(d).length) {
          fs.rmdirSync(d);
          lines.push(`Removed empty ${d} (Align created it).`);
        }
      } catch {
        /* gone or not empty */
      }
    }
    fs.rmSync(lay.installManifest, { force: true });
  }
  if (!o.keepRuntime) {
    fs.rmSync(path.join(alignHome, "bin"), { recursive: true, force: true });
    fs.rmSync(path.join(alignHome, "latches"), { recursive: true, force: true });
  }
  if (o.purge) {
    for (const f of ["align.db", "align.db-wal", "align.db-shm", "align-d.pid", "align-d.log"]) fs.rmSync(path.join(alignHome, f), { force: true });
    lines.push(`Deleted ${lay.db} (execution log, spend and steering history).`);
    try {
      if (!fs.readdirSync(alignHome).length) fs.rmdirSync(alignHome);
    } catch {
      /* not empty (adapters kept) */
    }
  } else if (!o.keepRuntime) lines.push(`Kept ${lay.db}. Use --purge to delete it.`);
  return lines;
}
