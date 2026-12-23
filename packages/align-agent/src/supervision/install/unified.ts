import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { copyDir, jsonText, readJsonObject, writeAtomic } from "./fsx.ts";
import { detectHarnesses, harnessPaths, hooksObject, stripHooks } from "./install.ts";
import { layout } from "../paths.ts";
import { isListening } from "../socket.ts";
import { removeBlockRecord } from "../engine/block-record.ts";
import { installService, launchdPlist, serviceFile, systemdUnit, UNIFIED_LABEL, uninstallService } from "./service.ts";
import { withWakePath } from "../engine/wake.ts";
import { detected, loadManifests, renderMcpEntry, type Manifest } from "../adapters/manifest.ts";
import { bridgeFile, bridgeUrl, createAdapterBridge, readAdapterBridge, type AdapterBridge } from "../adapters/mcp-bridge.ts";
import { DEFAULT_PORT } from "../version.ts";
import { ingressEnvironment, ingressOverridesFile, type IngressOptions } from "../ingress.ts";
import { ensureIpcSalt, probeIpc } from "../platform/ipc.ts";
import { checkSupervisionHome, checkSupervisionHomePlace, permsFor, type HomeCheck, type RunSync } from "../platform/perms.ts";
import { isPrivateDirStat, isPrivateFileStat } from "../platform/private-file.ts";
import { servicePortFor, writeTaskRunFiles } from "./service.ts";

const NAME = "align-supervise";
const BEGIN = "# >>> align-supervise managed block >>>";
const END = "# <<< align-supervise managed block <<<";

interface ManagedInstall {
  schema: 1;
  home: string;
  node: string;
  cli: string;
  claude: boolean;
  claudeCreated?: boolean;
  claudeCreatedServers?: boolean;
  codex: boolean;
  codexCreated?: boolean;
  antigravity?: boolean;
  antigravityCreated?: boolean;
  antigravityCreatedHooks?: boolean;
  antigravityMcp?: boolean;
  antigravityMcpCreated?: boolean;
  antigravityMcpCreatedServers?: boolean;
  cursorMcp?: boolean;
  cursorMcpCreated?: boolean;
  cursorMcpCreatedServers?: boolean;
  geminiCliMcp?: boolean;
  geminiCliMcpCreated?: boolean;
  geminiCliMcpCreatedServers?: boolean;
  opencode?: boolean;
  adapters?: ManagedAdapter[];
  adapterBridgeSha?: string;
  ingressOverridesSha?: string;
  service: { file: string; sha256: string } | null;
}

interface ManagedAdapter {
  id: string;
  file: string;
  key: string;
  entry: Record<string, unknown>;
  createdContainer: boolean;
  createdFile?: boolean;
  originalMode?: number;
}

function sha(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function regular(file: string): Buffer | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.size > 8 * 1024 * 1024) {
    throw new Error("Refusing unexpected install file " + file);
  }
  return fs.readFileSync(file);
}

function command(record: ManagedInstall, harness?: string): string[] {
  return [record.cli, "supervise", "mcp-stdio", ...(harness ? ["--harness", harness] : []), "--home", record.home];
}

function claudeEntry(record: ManagedInstall) {
  return { type: "stdio", command: record.node, args: command(record, "claude-code") };
}

function antigravityMcpEntry(record: ManagedInstall) {
  return { command: record.node, args: command(record, "antigravity") };
}

function cursorMcpEntry(record: ManagedInstall) {
  return { command: record.node, args: command(record, "cursor") };
}

function geminiCliMcpEntry(record: ManagedInstall) {
  return { command: record.node, args: command(record, "gemini-cli") };
}

function codexBlock(record: ManagedInstall): string {
  return [BEGIN, "[mcp_servers." + NAME + "]", "command = " + JSON.stringify(record.node), "args = " + JSON.stringify(command(record, "codex")), END, ""].join("\n");
}

/**
 * The stdio shim custom adapters start. It bakes layout(home).socket (the socket path on macOS and Linux, the salted pipe name on Windows). On Windows only, the shim first reads the
 * home's ipc-salt through ipcEndpoint, so its connection can check align-d's D40 proof (platform/ipc.ts); the macOS
 * and Linux text is unchanged.
 */
function adapterShimText(home: string, platform: NodeJS.Platform = process.platform): string {
  const call = "await runStdio(" + JSON.stringify(layout(home, platform).socket) + ");\n";
  const salt = platform === "win32" ? 'import { ipcEndpoint } from "./supervision/platform/ipc.js";\nipcEndpoint(' + JSON.stringify(home) + ', "win32");\n' : "";
  return '#!/usr/bin/env node\nimport { runStdio } from "./supervision/mcp-stdio.js";\n' + salt + call;
}

function same(a: unknown, b: unknown): boolean {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

function statePath(home: string): string {
  return path.join(home, "supervise-install.json");
}

const installedCli = (home: string) => path.join(home, "unified-runtime", "cli.js");
const runtimeScript = (record: ManagedInstall, name: string) => path.join(path.dirname(record.cli), "supervision", name);
const adapterShim = (record: ManagedInstall) => path.join(path.dirname(record.cli), "adapter-mcp.js");

function jsonConfig(bytes: Buffer | null, file: string): Record<string, any> {
  const doc = bytes?.toString("utf8").trim() ? JSON.parse(bytes.toString("utf8")) : {};
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(file + " is not a JSON object.");
  return doc;
}

function adapterConfig(manifest: Manifest, record: ManagedInstall, workspaceHome: string) {
  const config = manifest.mcp_config!;
  const file = path.resolve(config.file);
  const nearest = (target: string): string => fs.existsSync(target) ? fs.realpathSync(target) : path.join(nearest(path.dirname(target)), path.basename(target));
  const physical = nearest(file);
  if ([record.home, nearest(workspaceHome)].some((root) => physical === root || physical.startsWith(root + path.sep))) {
    throw new Error("Adapter configuration must be outside the Align data directories: " + file);
  }
  if (!config.key || ["__proto__", "constructor", "prototype"].includes(config.key)) throw new Error("Invalid MCP configuration key in " + manifest.file);
  return { ...config, file };
}

function exactBridgeReferences(value: unknown, url: string): boolean {
  if (typeof value === "string") return !value.includes(url) || value === url;
  return !value || typeof value !== "object" || Object.values(value).every((child) => exactBridgeReferences(child, url));
}

function observationPlugin(record: ManagedInstall): string {
  return `import { createObservationPlugin } from ${JSON.stringify(runtimeScript(record, "opencode-plugin.js"))};
export const AlignSupervise = createObservationPlugin(${JSON.stringify(record.home)});
`;
}

function observationHooks(record: ManagedInstall) {
  return hooksObject(record.node, runtimeScript(record, "hook.js"), "antigravity", record.home);
}

function ownedHookCommands(record: ManagedInstall): Set<string> {
  return new Set(Object.values(observationHooks(record)).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command))));
}

function readManagedInstall(home: string): ManagedInstall | null {
  const data = regular(statePath(home));
  if (!data) return null;
  const record = JSON.parse(data.toString("utf8")) as ManagedInstall;
  if (record?.schema !== 1 || record.home !== home || record.cli !== installedCli(home)
      || typeof record.node !== "string" || !path.isAbsolute(record.node)) {
    throw new Error("Supervision install record does not match the installed runtime.");
  }
  return record;
}

export function inspectUnified(home: string, env: NodeJS.ProcessEnv) {
  const record = readManagedInstall(home);
  if (!record) return null;
  const paths = harnessPaths(env);
  const checks = [
    { name: "node path", file: record.node, present: fs.existsSync(record.node) },
    { name: "runtime", file: record.cli, present: !!regular(record.cli) },
  ];
  if (record.claude) {
    const file = paths.claudeJson;
    const doc = regular(file) ? readJsonObject(file) : {};
    checks.push({ name: "claude", file, present: same(doc.mcpServers?.[NAME], claudeEntry(record)) });
  }
  if (record.codex) {
    const file = path.join(paths.codexHome, "config.toml");
    checks.push({ name: "codex", file, present: !!regular(file)?.toString("utf8").includes(codexBlock(record).trimEnd()) });
  }
  if (record.antigravity) {
    const file = path.join(paths.geminiConfig, "hooks.json");
    const doc = regular(file) ? readJsonObject(file) : {};
    const commands = ownedHookCommands(record);
    const count = stripHooks(doc.hooks, commands);
    checks.push({ name: "antigravity", file, present: count === commands.size });
  }
  if (record.antigravityMcp) {
    const file = path.join(paths.geminiConfig, "mcp_config.json");
    const doc = jsonConfig(regular(file), file);
    checks.push({ name: "antigravity MCP", file, present: same(doc.mcpServers?.[NAME], antigravityMcpEntry(record)) });
  }
  if (record.cursorMcp) {
    const file = path.join(paths.cursorDir, "mcp.json");
    const doc = jsonConfig(regular(file), file);
    checks.push({ name: "cursor MCP", file, present: same(doc.mcpServers?.[NAME], cursorMcpEntry(record)) });
  }
  if (record.geminiCliMcp) {
    const file = paths.geminiSettings;
    const doc = jsonConfig(regular(file), file);
    checks.push({ name: "gemini-cli MCP", file, present: same(doc.mcpServers?.[NAME], geminiCliMcpEntry(record)) });
  }
  if (record.opencode) {
    const file = path.join(paths.opencodeDir, "plugins", NAME + ".ts");
    checks.push({ name: "opencode", file, present: regular(file)?.toString("utf8") === observationPlugin(record) });
  }
  for (const adapter of record.adapters ?? []) {
    const doc = jsonConfig(regular(adapter.file), adapter.file);
    checks.push({ name: adapter.id, file: adapter.file, present: same(doc[adapter.key]?.[NAME], adapter.entry) });
  }
  if (record.adapterBridgeSha) {
    const file = bridgeFile(home);
    const bytes = regular(file);
    checks.push({ name: "adapter MCP", file, present: !!bytes && sha(bytes) === record.adapterBridgeSha });
  }
  if (record.ingressOverridesSha) {
    const file = ingressOverridesFile(home);
    const bytes = regular(file);
    const stat = bytes && fs.statSync(file);
    checks.push({ name: "ingress config", file, present: !!stat && isPrivateFileStat(stat, process.platform) && sha(bytes!) === record.ingressOverridesSha });
  }
  if (record.service) {
    const file = serviceFile(paths.home, process.platform, UNIFIED_LABEL, home).file;
    const bytes = file && file === record.service.file ? regular(file) : null;
    checks.push({ name: "service", file: record.service.file, present: !!bytes && sha(bytes) === record.service.sha256 });
  }
  return checks;
}

/**
 * Whether the installed align-d service starts with active push (`--wake` on its command line, installUnified), read
 * from the service file the install record names: true or false, or null when that cannot be told (no install, no
 * service, an align-d started by hand, a file that cannot be read). Reads only.
 */
export function installedServiceWake(home: string): boolean | null {
  try {
    const file = readManagedInstall(home)?.service?.file;
    if (typeof file !== "string" || !file) return null;
    const text = regular(file)?.toString("utf8");
    if (typeof text !== "string") return null;
    return /(^|[\s>"'])--wake(?=[\s<"']|$)/m.test(text);
  } catch {
    return null;
  }
}

/** Install the local service and namespaced MCP entry from the primary agent build. */
export async function installUnified(home: string, env: NodeJS.ProcessEnv, dist: string, opts: {
  mcp: boolean; start: boolean; guardrails: boolean; steering: boolean; wake: boolean; workspaceHome: string; ingress: IngressOptions;
  /**
   * The OS to install for (default process.platform) and, on win32, the D41 home check (stage "place" before the home
   * is made, "secure" after it: default platform/perms.ts checkSupervisionHomePlace and checkSupervisionHome) and the
   * program run for icacls and schtasks (default their full System32 paths). Tests pass fakes, so the Windows install
   * runs on macOS and Linux without running a Windows program.
   */
  os?: {
    platform: NodeJS.Platform;
    checkHome?: (home: string, stage: "place" | "secure") => HomeCheck;
    run?: RunSync;
  };
}): Promise<string[]> {
  const platform = opts.os?.platform ?? process.platform;
  if (regular(layout(home, platform).installManifest)) {
    throw new Error("An old supervision install is still recorded. Use align supervise install --dry-run before retiring it.");
  }
  if (regular(statePath(home))) throw new Error("Supervision is already installed. Remove it before installing a new build.");
  const p = harnessPaths(env);
  const found = detectHarnesses(p);
  // The service, the MCP entries and the hooks all name this Node, so it must outlive an upgrade of Node.
  const { stableNodePath } = await import("../../commands/common.ts");
  const node = path.resolve(stableNodePath(env));
  const next: ManagedInstall = {
    schema: 1, home, node, cli: installedCli(home),
    claude: opts.mcp && found.claude, codex: opts.mcp && found.codex,
    antigravity: found.antigravity, antigravityMcp: opts.mcp && found.antigravity,
    cursorMcp: opts.mcp && found.cursor,
    geminiCliMcp: opts.mcp && found["gemini-cli"],
    opencode: found.opencode, service: null,
  };
  const service = serviceFile(p.home, platform, UNIFIED_LABEL, home);
  if (service.file && regular(service.file)) throw new Error("Service path already exists: " + service.file);
  const codex = path.join(p.codexHome, "config.toml");
  const claudeBefore = next.claude ? regular(p.claudeJson) : null;
  const codexBefore = next.codex ? regular(codex) : null;
  const geminiHooks = path.join(p.geminiConfig, "hooks.json");
  const geminiBefore = next.antigravity ? regular(geminiHooks) : null;
  const geminiMcp = path.join(p.geminiConfig, "mcp_config.json");
  const geminiMcpBefore = next.antigravityMcp ? regular(geminiMcp) : null;
  const geminiMcpDoc = jsonConfig(geminiMcpBefore, geminiMcp);
  if (next.antigravityMcp && Object.hasOwn(geminiMcpDoc, "mcpServers")) {
    const servers = geminiMcpDoc.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error("Antigravity MCP configuration is not an object.");
    }
    if (Object.hasOwn(servers, NAME)) throw new Error("Antigravity already has an " + NAME + " registration.");
  }
  const cursorMcp = path.join(p.cursorDir, "mcp.json");
  const cursorMcpBefore = next.cursorMcp ? regular(cursorMcp) : null;
  const cursorMcpDoc = jsonConfig(cursorMcpBefore, cursorMcp);
  if (next.cursorMcp && Object.hasOwn(cursorMcpDoc, "mcpServers")) {
    const servers = cursorMcpDoc.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error("Cursor MCP configuration is not an object.");
    }
    if (Object.hasOwn(servers, NAME)) throw new Error("Cursor already has an " + NAME + " registration.");
  }
  const geminiCliSettings = p.geminiSettings;
  const geminiCliBefore = next.geminiCliMcp ? regular(geminiCliSettings) : null;
  const geminiCliDoc = jsonConfig(geminiCliBefore, geminiCliSettings);
  if (next.geminiCliMcp && Object.hasOwn(geminiCliDoc, "mcpServers")) {
    const servers = geminiCliDoc.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error("Gemini CLI MCP configuration is not an object.");
    }
    if (Object.hasOwn(servers, NAME)) throw new Error("Gemini CLI already has an " + NAME + " registration.");
  }
  const plugin = path.join(p.opencodeDir, "plugins", NAME + ".ts");
  if (next.opencode && regular(plugin)) throw new Error("OpenCode already has an " + NAME + " plugin.");
  const claudeDoc = next.claude ? readJsonObject(p.claudeJson) : {};
  const config = codexBefore?.toString("utf8") ?? "";
  if (next.claude && claudeDoc.mcpServers?.[NAME] !== undefined) throw new Error("Claude Code already has an " + NAME + " registration.");
  if (next.codex && (config.includes(BEGIN) || /^\s*\[\s*mcp_servers\s*\.\s*["']?align-supervise["']?\s*\]/m.test(config))) {
    throw new Error("Codex already has an " + NAME + " registration.");
  }
  const runtime = path.dirname(next.cli);
  if (fs.lstatSync(runtime, { throwIfNoEntry: false })) throw new Error("Supervision runtime path already exists: " + runtime);
  if (!regular(path.join(dist, "cli.js")) || !regular(path.join(dist, "supervision", "daemon.js"))) {
    throw new Error("Install from a built Align distribution.");
  }
  // D41 on Windows: the place check runs before the home is made, so a home outside the profile (and any missing
  // folder above it) is refused without being created. Its access list can only be secured and read back (D42) once
  // the folder exists, so that half runs after the mkdir; a refusal there leaves only the empty home.
  const perms = platform === "win32" ? permsFor("win32", opts.os?.run, env) : null;
  const checkHome = opts.os?.checkHome ??
    ((h: string, stage: "place" | "secure") => stage === "place" ? checkSupervisionHomePlace(h, "win32", env) : checkSupervisionHome(h, "win32", perms!, env));
  if (platform === "win32") {
    const placed = checkHome(home, "place");
    if (!placed.ok) throw new Error(placed.message);
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const entry = fs.lstatSync(home);
  if (!isPrivateDirStat(entry, platform)) {
    throw new Error("Supervision requires an owned private directory.");
  }
  if (platform === "win32") {
    // Then the salt the pipe name and the D40 proof come from, before the adapter shim bakes the pipe name
    // (adapterShimText).
    const checked = checkHome(home, "secure");
    if (!checked.ok) throw new Error(checked.message);
    ensureIpcSalt(home, perms!);
  }
  const flags = [
    ...(opts.guardrails ? ["--guardrails"] : []), ...(opts.steering ? ["--steering"] : []), ...(opts.wake ? ["--wake"] : []),
    ...(opts.ingress.proxy ? ["--proxy"] : []), ...(opts.ingress.otlp ? ["--otlp"] : []),
  ];
  const spec = {
    node: next.node, daemon: next.cli, commandArgs: ["supervise", "up", ...flags, "--home", home],
    startOnLogin: opts.start,
    ...(opts.wake ? { wakeEnvironment: {
      ALIGN_HOME: opts.workspaceHome,
      ...(env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: p.claudeDir } : {}),
      ...(env.CODEX_HOME ? { CODEX_HOME: p.codexHome } : {}),
    } } : {}),
    alignHome: home, port: 0, home: p.home, path: withWakePath(env.PATH, p.home),
    log: path.join(home, "supervise.log"),
  };
  const overrides = ingressEnvironment(opts.ingress, env);
  const custom = opts.mcp ? [...loadManifests(layout(home, platform).adapters, p.home).manifests.values()].filter((m) => m.mcp_config && detected(m)) : [];
  const created: { file: string; before: Buffer | null; after: Buffer; beforeMode?: number }[] = [];
  const set = (file: string, before: Buffer | null, after: Buffer, mode?: number) => {
    if (!same(regular(file), before)) throw new Error("Install configuration changed: " + file);
    const beforeMode = mode !== undefined && before ? fs.statSync(file).mode & 0o777 : undefined;
    writeAtomic(file, after, mode, mode === undefined);
    created.push({ file, before, after, beforeMode });
  };
  let adapterBridge: AdapterBridge | undefined;
  try {
    copyDir(dist, runtime);
    writeAtomic(path.join(runtime, "package.json"), jsonText({ name: "align-supervise-runtime", private: true, type: "module" }));
    if (next.claude) {
      if (claudeDoc.mcpServers !== undefined && (typeof claudeDoc.mcpServers !== "object" || claudeDoc.mcpServers === null || Array.isArray(claudeDoc.mcpServers))) {
        throw new Error("Claude Code MCP configuration is not an object.");
      }
      next.claudeCreated = claudeBefore === null;
      next.claudeCreatedServers = !Object.hasOwn(claudeDoc, "mcpServers");
      claudeDoc.mcpServers = { ...claudeDoc.mcpServers, [NAME]: claudeEntry(next) };
      set(p.claudeJson, claudeBefore, Buffer.from(jsonText(claudeDoc)));
    }
    if (next.codex) {
      next.codexCreated = codexBefore === null;
      set(codex, codexBefore, Buffer.from(config + (config && !config.endsWith("\n") ? "\n" : "") + codexBlock(next)));
    }
    if (next.antigravity) {
      const doc = readJsonObject(geminiHooks);
      if (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks))) {
        throw new Error("Antigravity hook configuration is not an object.");
      }
      // Deduplicate: when the workspace agent already installed its Antigravity hook in hooks.json,
      // that hook already forwards events to the supervision socket via observeHook, so do not install
      // a redundant second set of supervision hooks.
      const workspaceHookMarker = path.join(opts.workspaceHome, "bin", "current", "hook.js");
      const hasWorkspaceHook = doc.hooks !== undefined && JSON.stringify(doc.hooks).includes(workspaceHookMarker);
      if (hasWorkspaceHook) {
        next.antigravity = false;
      } else {
        next.antigravityCreated = geminiBefore === null;
        next.antigravityCreatedHooks = !Object.hasOwn(doc, "hooks");
        doc.hooks ??= {};
        if (stripHooks(structuredClone(doc.hooks), ownedHookCommands(next))) throw new Error("Antigravity already has supervision hooks.");
        for (const [event, groups] of Object.entries(observationHooks(next))) {
          const current = doc.hooks[event];
          if (current !== undefined && !Array.isArray(current)) throw new Error("Antigravity hook groups are not an array: " + event);
          doc.hooks[event] = [...(current ?? []), ...groups];
        }
        set(geminiHooks, geminiBefore, Buffer.from(jsonText(doc)));
      }
    }
    if (next.antigravityMcp) {
      next.antigravityMcpCreated = geminiMcpBefore === null;
      next.antigravityMcpCreatedServers = !Object.hasOwn(geminiMcpDoc, "mcpServers");
      geminiMcpDoc.mcpServers = { ...geminiMcpDoc.mcpServers, [NAME]: antigravityMcpEntry(next) };
      set(geminiMcp, geminiMcpBefore, Buffer.from(jsonText(geminiMcpDoc)));
    }
    if (next.cursorMcp) {
      next.cursorMcpCreated = cursorMcpBefore === null;
      next.cursorMcpCreatedServers = !Object.hasOwn(cursorMcpDoc, "mcpServers");
      cursorMcpDoc.mcpServers = { ...cursorMcpDoc.mcpServers, [NAME]: cursorMcpEntry(next) };
      set(cursorMcp, cursorMcpBefore, Buffer.from(jsonText(cursorMcpDoc)));
    }
    if (next.geminiCliMcp) {
      next.geminiCliMcpCreated = geminiCliBefore === null;
      next.geminiCliMcpCreatedServers = !Object.hasOwn(geminiCliDoc, "mcpServers");
      geminiCliDoc.mcpServers = { ...geminiCliDoc.mcpServers, [NAME]: geminiCliMcpEntry(next) };
      set(geminiCliSettings, geminiCliBefore, Buffer.from(jsonText(geminiCliDoc)));
    }
    if (next.opencode) set(plugin, null, Buffer.from(observationPlugin(next)));
    for (const adapter of custom) {
      const config = adapterConfig(adapter, next, opts.workspaceHome);
      const template = JSON.stringify(config.entry);
      const http = template.includes("{{mcp_url}}");
      if (!http && !template.includes("{{mcp_stdio}}")) throw new Error("Adapter MCP entry needs {{mcp_stdio}} or {{mcp_url}} in " + adapter.file);
      if (http && template.includes("{{mcp_stdio}}")) throw new Error("Choose one MCP transport in " + adapter.file);
      if (http && !adapterBridge) {
        const port = Number(env.ALIGN_PORT || DEFAULT_PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ALIGN_PORT must be a valid port for HTTP adapter MCP.");
        adapterBridge = createAdapterBridge(port);
      }
      const url = http ? bridgeUrl(adapterBridge!) : "";
      const entry = renderMcpEntry(config.entry, { node: next.node, mcp_stdio: adapterShim(next), mcp_url: url });
      if (http && !exactBridgeReferences(entry, url)) throw new Error("Use {{mcp_url}} as a complete URL value in " + adapter.file);
      const before = regular(config.file);
      const doc = jsonConfig(before, config.file);
      const createdContainer = !Object.hasOwn(doc, config.key);
      if (createdContainer) doc[config.key] = {};
      const container = doc[config.key];
      if (!container || typeof container !== "object" || Array.isArray(container)) throw new Error("Expected an MCP configuration object in " + config.file);
      if (Object.hasOwn(container, NAME)) throw new Error("Adapter already has an " + NAME + " registration in " + config.file);
      container[NAME] = entry;
      const originalMode = http && before ? fs.statSync(config.file).mode & 0o777 : undefined;
      set(config.file, before, Buffer.from(jsonText(doc)), http ? 0o600 : undefined);
      if (http) {
        const file = fs.realpathSync(config.file);
        if (!adapterBridge!.files.includes(file)) adapterBridge!.files.push(file);
      }
      (next.adapters ??= []).push({ id: adapter.id, file: config.file, key: config.key, entry, createdContainer, createdFile: before === null, originalMode });
    }
    if (custom.length) {
      writeAtomic(adapterShim(next), adapterShimText(home, platform), 0o700);
    }
    if (adapterBridge) {
      const data = Buffer.from(jsonText(adapterBridge));
      set(bridgeFile(home), null, data, 0o600);
      next.adapterBridgeSha = sha(data);
    }
    if (Object.keys(overrides).length) {
      const data = Buffer.from(jsonText(overrides));
      set(ingressOverridesFile(home), null, data, 0o600);
      next.ingressOverridesSha = sha(data);
    }
    if (service.file) {
      // Windows: the Task Scheduler file (UTF-16LE) and the host script and launcher it runs, which sit in the runtime
      // folder (removed with it on a failed install and at uninstall).
      const text = service.kind === "task_scheduler" ? servicePortFor("win32", opts.os?.run, { env }).render(spec) : service.kind === "launchd" ? launchdPlist(spec) : systemdUnit(spec);
      if (service.kind === "task_scheduler") writeTaskRunFiles(spec);
      const after = Buffer.from(text);
      set(service.file, null, after);
      next.service = { file: service.file, sha256: sha(after) };
    }
    set(statePath(home), null, Buffer.from(jsonText(next)));
  } catch (error) {
    for (const write of created.reverse()) {
      if (!same(regular(write.file), write.after)) continue;
      if (write.before) writeAtomic(write.file, write.before, write.beforeMode, write.beforeMode === undefined);
      else fs.unlinkSync(write.file);
    }
    fs.rmSync(runtime, { recursive: true, force: true });
    throw error;
  }
  const lines = ["Installed local supervision. Workspace commands continue to use their existing install."];
  if (opts.start && service.file) {
    if (sha(regular(service.file)!) !== next.service!.sha256) throw new Error("Service definition changed before activation.");
    lines.push(...installService(spec, { load: true, dryRun: false }, servicePortFor(platform, opts.os?.run, { env })).lines);
  } else {
    lines.push("Start with " + ["align", "supervise", "up", ...flags].join(" ") + ".");
  }
  return lines;
}

/**
 * The Windows refusal while align-d answers on its pipe: how to stop it. schtasks /End stops the task's wscript.exe,
 * and the node it started closes on its own within a few seconds (install/service.ts serviceLauncher, parent watch).
 */
export const WIN32_STOP_FIRST_TEXT = "Stop supervision before removing it: run schtasks /End /TN align-supervise (or close the window running align supervise up), wait a few seconds, then try again.";

/**
 * Throws while align-d may be running for home. macOS and Linux: any entry at the socket path, as before. Windows: a
 * pipe is not a file, so probeIpc asks the pipe; only "absent" lets the caller go on. A holder that fails the D40
 * proof ("unproven") gets its own message, saying another process holds the Align pipe name.
 */
export async function refuseWhileRunning(home: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const endpoint = layout(home, platform).socket;
  if (platform !== "win32") {
    if (fs.lstatSync(endpoint, { throwIfNoEntry: false })) throw new Error("Stop supervision before removing it.");
    return;
  }
  const seen = await probeIpc(endpoint);
  if (seen === "absent") return;
  if (seen === "listening") throw new Error(WIN32_STOP_FIRST_TEXT);
  if (seen === "unproven") {
    throw new Error(`Another process holds the Align pipe name ${endpoint} and could not prove it belongs to this Align home. Stop that process, or restart the computer, before removing supervision.`);
  }
  throw new Error(`Align could not check whether supervision is running at ${endpoint}. Stop it before removing it.`);
}

/** Remove owned registrations after the service is stopped. Keep the ledger for reinstallation. */
export async function uninstallUnified(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  const p = harnessPaths(env);
  const manifest = statePath(home);
  const record = readManagedInstall(home);
  if (process.platform === "win32") await refuseWhileRunning(home);
  else if (await isListening(layout(home).socket)) throw new Error("Stop supervision before removing it: run `align supervise stop`, then uninstall again.");
  if (!record) {
    // A service that was only run in the foreground has nothing installed, but its block rules hold while it is stopped.
    removeBlockRecord(home);
    return;
  }
  const unit = record.service;
  const expected = serviceFile(p.home, process.platform, UNIFIED_LABEL, home);
  if (unit) {
    const bytes = unit.file === expected.file ? regular(unit.file) : null;
    if (unit.file !== expected.file || (bytes && sha(bytes) !== unit.sha256)) throw new Error("Service definition changed after install.");
  }
  const codex = path.join(p.codexHome, "config.toml");
  const toml = record.codex ? regular(codex)?.toString("utf8") : undefined;
  const block = codexBlock(record);
  if (toml?.includes(BEGIN) && !toml.includes(block.trimEnd())) throw new Error("Codex supervision block changed after install.");
  const plugin = path.join(p.opencodeDir, "plugins", NAME + ".ts");
  const pluginBytes = record.opencode ? regular(plugin) : null;
  if (pluginBytes && pluginBytes.toString("utf8") !== observationPlugin(record)) throw new Error("OpenCode supervision plugin changed after install.");
  const bridge = record.adapterBridgeSha ? regular(bridgeFile(home)) : null;
  if (bridge && sha(bridge) !== record.adapterBridgeSha) throw new Error("Adapter MCP bridge settings changed after install.");
  const bridgeToken = bridge ? readAdapterBridge(home)?.token : undefined;
  const overrides = record.ingressOverridesSha ? regular(ingressOverridesFile(home)) : null;
  if (overrides && sha(overrides) !== record.ingressOverridesSha) throw new Error("Ingress configuration changed after install.");
  const jsonUpdates = new Map<string, { before: Buffer; doc: Record<string, any>; changed: boolean; created?: boolean; restoreMode?: number }>();
  const jsonUpdate = (file: string) => {
    const before = regular(file);
    if (!before) return;
    const physical = fs.realpathSync(file);
    let update = jsonUpdates.get(physical);
    if (!update) {
      update = { before, doc: jsonConfig(before, file), changed: false };
      jsonUpdates.set(physical, update);
    }
    return update;
  };
  const claude = record.claude ? jsonUpdate(p.claudeJson) : undefined;
  if (claude && same(claude.doc.mcpServers?.[NAME], claudeEntry(record))) {
    delete claude.doc.mcpServers[NAME];
    if (record.claudeCreatedServers && !Object.keys(claude.doc.mcpServers).length) delete claude.doc.mcpServers;
    claude.changed = true;
    claude.created = record.claudeCreated;
  }
  const gemini = record.antigravity ? jsonUpdate(path.join(p.geminiConfig, "hooks.json")) : undefined;
  if (gemini && stripHooks(gemini.doc.hooks, ownedHookCommands(record))) {
    if (record.antigravityCreatedHooks && !Object.keys(gemini.doc.hooks).length) delete gemini.doc.hooks;
    gemini.changed = true;
    gemini.created = record.antigravityCreated;
  }
  const geminiMcp = record.antigravityMcp ? jsonUpdate(path.join(p.geminiConfig, "mcp_config.json")) : undefined;
  if (geminiMcp && same(geminiMcp.doc.mcpServers?.[NAME], antigravityMcpEntry(record))) {
    delete geminiMcp.doc.mcpServers[NAME];
    if (record.antigravityMcpCreatedServers && !Object.keys(geminiMcp.doc.mcpServers).length) delete geminiMcp.doc.mcpServers;
    geminiMcp.changed = true;
    geminiMcp.created = record.antigravityMcpCreated;
  }
  const cursorMcp = record.cursorMcp ? jsonUpdate(path.join(p.cursorDir, "mcp.json")) : undefined;
  if (cursorMcp && same(cursorMcp.doc.mcpServers?.[NAME], cursorMcpEntry(record))) {
    delete cursorMcp.doc.mcpServers[NAME];
    if (record.cursorMcpCreatedServers && !Object.keys(cursorMcp.doc.mcpServers).length) delete cursorMcp.doc.mcpServers;
    cursorMcp.changed = true;
    cursorMcp.created = record.cursorMcpCreated;
  }
  const geminiCliMcp = record.geminiCliMcp ? jsonUpdate(p.geminiSettings) : undefined;
  if (geminiCliMcp && same(geminiCliMcp.doc.mcpServers?.[NAME], geminiCliMcpEntry(record))) {
    delete geminiCliMcp.doc.mcpServers[NAME];
    if (record.geminiCliMcpCreatedServers && !Object.keys(geminiCliMcp.doc.mcpServers).length) delete geminiCliMcp.doc.mcpServers;
    geminiCliMcp.changed = true;
    geminiCliMcp.created = record.geminiCliMcpCreated;
  }
  for (const adapter of [...(record.adapters ?? [])].reverse()) {
    const update = jsonUpdate(adapter.file);
    if (!update) continue;
    update.created ||= adapter.createdFile;
    const container = update.doc[adapter.key];
    if (container && same(container[NAME], adapter.entry)) {
      delete container[NAME];
      if (adapter.createdContainer && !Object.keys(container).length) delete update.doc[adapter.key];
      update.changed = true;
    }
    if (adapter.originalMode !== undefined && (fs.statSync(adapter.file).mode & 0o777) === 0o600) update.restoreMode = adapter.originalMode;
  }
  if (bridgeToken && [...jsonUpdates.values()].some(({ doc }) => JSON.stringify(doc).includes(bridgeToken))) {
    throw new Error("A changed adapter configuration still references the private MCP bridge.");
  }
  for (const [file, update] of jsonUpdates) {
    if (!update.changed && update.restoreMode === undefined) continue;
    if (!same(regular(file), update.before)) throw new Error("Adapter configuration changed during uninstall: " + file);
    if (update.changed && update.created && !Object.keys(update.doc).length) fs.unlinkSync(file);
    else writeAtomic(file, update.changed ? jsonText(update.doc) : update.before, update.restoreMode, update.restoreMode === undefined);
  }
  if (toml?.includes(block.trimEnd())) {
    const remainder = toml.replace(toml.includes(block) ? block : block.trimEnd(), "");
    if (record.codexCreated && remainder === "") fs.unlinkSync(codex);
    else writeAtomic(codex, remainder);
  }
  if (pluginBytes) fs.unlinkSync(plugin);
  if (bridge) fs.unlinkSync(bridgeFile(home));
  removeBlockRecord(home);
  if (overrides) fs.unlinkSync(ingressOverridesFile(home));
  if (unit && regular(unit.file)) {
    uninstallService(expected.kind, unit.file, { unload: env.ALIGN_NO_SERVICE !== "1", label: UNIFIED_LABEL });
  }
  fs.rmSync(path.dirname(record.cli), { recursive: true, force: true });
  fs.unlinkSync(manifest);
}
