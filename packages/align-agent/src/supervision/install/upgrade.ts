import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadManifests, renderMcpEntry, type Manifest } from "../adapters/manifest.ts";
import { layout } from "../paths.ts";
import { isPrivateDirStat } from "../platform/private-file.ts";
import { harnessPaths, readRecord, type FileEdit, type InstallRecord } from "./install.ts";
import { jsonText, sha256File, writeAtomic } from "./fsx.ts";
import { launchdPlist, serviceFile, systemdUnit, type ServiceSpec } from "./service.ts";

interface Registration {
  path: string;
  state: "unchanged" | "changed" | "missing" | "unrecognized";
}

export interface UpgradeEdit {
  file: string;
  before: Buffer;
  after: Buffer | null;
  mode: number;
}

export interface UpgradePreview {
  home: string;
  ledger: "existing" | "new";
  legacyVersion: string | null;
  registrations: Registration[];
  recordedService: Registration | null;
}

function adapterManifests(home: string, env: NodeJS.ProcessEnv): ReadonlyMap<string, Manifest> {
  return loadManifests(layout(home).adapters, harnessPaths(env).home).manifests;
}

function allowedPaths(home: string, env: NodeJS.ProcessEnv): Set<string> {
  const p = harnessPaths(env);
  return new Set([
    path.join(p.claudeDir, "skills", "align", ".claude-plugin", "plugin.json"),
    path.join(p.claudeDir, "skills", "align", "hooks", "hooks.json"),
    path.join(p.claudeDir, "settings.json"),
    p.claudeJson,
    path.join(p.codexHome, "hooks.json"),
    path.join(p.codexHome, "config.toml"),
    path.join(p.geminiConfig, "hooks.json"),
    path.join(p.geminiConfig, "mcp_config.json"),
    path.join(p.opencodeDir, "plugins", "align.ts"),
    path.join(p.opencodeDir, "opencode.json"),
    ...[...adapterManifests(home, env).values()].flatMap((manifest) => manifest.mcp_config ? [manifest.mcp_config.file] : []),
  ].map((file) => path.resolve(file)));
}

function checkFile(file: string, known: Set<string>, digest: string): Registration {
  if (!known.has(path.resolve(file)) || !/^[a-f0-9]{64}$/.test(digest)) {
    return { path: file, state: "unrecognized" };
  }
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return { path: file, state: "missing" };
  if (!entry.isFile()) return { path: file, state: "unrecognized" };
  return { path: file, state: sha256File(file) === digest ? "unchanged" : "changed" };
}

function expectedRecord(home: string): InstallRecord | null {
  const file = layout(home).installManifest;
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || (process.getuid && entry.uid !== process.getuid())) {
    throw new Error("Existing supervision install record is not an owned file.");
  }
  const record = readRecord(home);
  const recordedHome = typeof record?.align_home === "string" && path.isAbsolute(record.align_home)
    ? fs.realpathSync.native(record.align_home)
    : null;
  if (!record || !Array.isArray(record.files) || typeof record.version !== "string" || recordedHome !== fs.realpathSync.native(home)) {
    throw new Error("Existing supervision install record does not identify this directory.");
  }
  return record;
}

function checkService(record: InstallRecord, env: NodeJS.ProcessEnv): Registration | null {
  const file = record.service?.file;
  if (!file) return null;
  const expected = serviceFile(harnessPaths(env).home);
  if (expected.file !== file || expected.kind !== record.service?.kind) return { path: file, state: "unrecognized" };
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return { path: file, state: "missing" };
  if (!entry.isFile()) return { path: file, state: "unrecognized" };
  const state = ownsService(bytes(file), expected.kind, record, env) ? "unchanged" : "unrecognized";
  return { path: file, state };
}

function ownsService(content: Buffer, kind: string, record: InstallRecord, env: NodeJS.ProcessEnv): boolean {
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535 || !path.isAbsolute(record.node)) return false;
  const text = content.toString("utf8");
  let servicePath: string | undefined;
  if (kind === "launchd") {
    servicePath = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(text)?.[1]
      .replace(/&(?:amp|lt|gt);/g, (encoded) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">" })[encoded]!);
  } else if (kind === "systemd") {
    servicePath = /^Environment="PATH=((?:[^"\\\n]|\\["\\])*)"$/m.exec(text)?.[1].replace(/\\(["\\])/g, "$1");
  }
  if (servicePath === undefined) return false;
  const spec: ServiceSpec = {
    node: record.node, daemon: path.join(layout(record.align_home).binCurrent, "daemon.js"),
    alignHome: record.align_home, port: record.port, home: harnessPaths(env).home,
    log: path.join(record.align_home, "align-d.log"), path: servicePath,
  };
  const expected = Buffer.from(kind === "launchd" ? launchdPlist(spec) : systemdUnit(spec));
  return expected.equals(content);
}

/** Classify existing registrations without touching harness config or the old daemon. */
export function previewUpgrade(home: string, env: NodeJS.ProcessEnv): UpgradePreview {
  const state = layout(home);
  const record = expectedRecord(home);
  const known = allowedPaths(home, env);
  return {
    home,
    ledger: fs.existsSync(state.db) ? "existing" : "new",
    legacyVersion: record?.version ?? null,
    registrations: (record?.files ?? []).map((entry) => checkFile(entry.path, known, entry.written_sha256)),
    recordedService: record ? checkService(record, env) : null,
  };
}

function bytes(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const entry = fs.fstatSync(fd);
    if (!entry.isFile() || entry.size > 8 * 1024 * 1024 || (process.getuid && entry.uid !== process.getuid())) {
      throw new Error("Refusing to read unowned or oversized install configuration: " + file);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readBackup(edit: FileEdit): Buffer | null {
  if (!edit.existed) return null;
  if (!edit.backup || !edit.backup.startsWith(edit.path + ".align-backup-") || path.dirname(edit.backup) !== path.dirname(edit.path)) {
    throw new Error("Missing or unexpected legacy backup for " + edit.path);
  }
  return bytes(edit.backup);
}

/** On a changed Claude config, only retire the exact old loopback MCP registration. */
function retireClaudeMcp(edit: FileEdit, before: Buffer, record: InstallRecord): Buffer {
  const current = JSON.parse(before.toString("utf8"));
  const registered = current?.mcpServers?.align;
  const expected = record.mcp_url === "http://127.0.0.1:" + record.port + "/mcp";
  if (!expected || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) {
    throw new Error("Legacy install did not record an expected loopback MCP endpoint.");
  }
  // The operator may already have replaced the old entry with hosted Align.
  if (registered?.url !== record.mcp_url) return before;
  if (registered.type !== "http" || Object.keys(registered).length !== 2) {
    throw new Error("Legacy MCP entry was edited. Review " + edit.path + " before migrating.");
  }
  const previous = readBackup(edit);
  const original = previous ? JSON.parse(previous.toString("utf8"))?.mcpServers?.align : undefined;
  if (original === undefined) delete current.mcpServers.align;
  else current.mcpServers.align = original;
  if (!Object.keys(current.mcpServers).length && (edit.created_parents ?? []).some((key) => key.length === 1 && key[0] === "mcpServers")) {
    delete current.mcpServers;
  }
  return Buffer.from(jsonText(current));
}

function retireAdapterMcp(edit: FileEdit, before: Buffer, record: InstallRecord, cfg: NonNullable<Manifest["mcp_config"]>): Buffer {
  const doc = JSON.parse(before.toString("utf8"));
  const current = doc?.[cfg.key]?.align;
  const expected = renderMcpEntry(cfg.entry, {
    node: record.node,
    mcp_stdio: path.join(layout(record.align_home).binCurrent, "mcp-stdio.js"),
    mcp_url: record.mcp_url,
  });
  if (current === undefined) return before;
  if (!isDeepStrictEqual(current, expected)) throw new Error("Legacy adapter MCP entry was edited. Review " + edit.path + " before migrating.");
  const saved = readBackup(edit);
  const original = saved ? JSON.parse(saved.toString("utf8"))?.[cfg.key]?.align : undefined;
  if (original === undefined) delete doc[cfg.key].align;
  else doc[cfg.key].align = original;
  if (!Object.keys(doc[cfg.key]).length && edit.created_parents?.some((parts) => parts.length === 1 && parts[0] === cfg.key)) delete doc[cfg.key];
  return Buffer.from(jsonText(doc));
}

/** Build exact before and after images for the legacy registration cutover. */
export function planLegacyRegistrations(home: string, env: NodeJS.ProcessEnv): UpgradeEdit[] {
  const record = expectedRecord(home);
  if (!record) return [];
  if (record.version !== "0.3.2" && record.version !== "0.3.0") throw new Error("This upgrade supports the v0.3.0 / v0.3.2 install record.");
  const known = allowedPaths(home, env);
  const adapters = adapterManifests(home, env);
  const claudeMcp = path.resolve(harnessPaths(env).claudeJson);
  const edits: UpgradeEdit[] = [];
  const seen = new Set<string>();
  for (const edit of [...record.files].reverse()) {
    const state = checkFile(edit.path, known, edit.written_sha256).state;
    if (state === "missing") continue;
    if (state === "unrecognized") throw new Error("Unrecognized legacy registration: " + edit.path);
    const adapter = edit.harness.startsWith("adapter:") ? adapters.get(edit.harness.slice(8))?.mcp_config : undefined;
    if (edit.harness.startsWith("adapter:") && (!adapter || edit.kind !== "json" || path.resolve(adapter.file) !== path.resolve(edit.path)
      || !isDeepStrictEqual(edit.keys, [[adapter.key, "align"]]))) {
      throw new Error("Legacy adapter registration does not match its current manifest: " + edit.path);
    }
    const file = fs.realpathSync.native(edit.path);
    if (seen.has(file)) throw new Error("Conflicting legacy records for " + edit.path);
    seen.add(file);
    const before = bytes(edit.path);
    const actual = createHash("sha256").update(before).digest("hex");
    let after: Buffer | null;
    if (actual === edit.written_sha256) {
      after = readBackup(edit);
    } else if (path.resolve(edit.path) === claudeMcp && edit.harness === "claude" && edit.kind === "json") {
      after = retireClaudeMcp(edit, before, record);
    } else if (adapter) {
      after = retireAdapterMcp(edit, before, record, adapter);
    } else {
      throw new Error("Legacy registration changed after installation. Review " + edit.path + " before migrating.");
    }
    if (after?.equals(before)) continue;
    const mode = fs.statSync(edit.path).mode & 0o777;
    edits.push({ file, before, after, mode });
  }
  const service = checkService(record, env);
  if (service?.state === "unrecognized") {
    throw new Error("Legacy service does not match its installed definition: " + service.path);
  }
  if (service?.state === "unchanged") {
    const before = bytes(service.path);
    if (!ownsService(before, record.service!.kind, record, env)) {
      throw new Error("Legacy service changed while planning: " + service.path);
    }
    edits.push({
      file: fs.realpathSync.native(service.path), before, after: null,
      mode: fs.statSync(service.path).mode & 0o777,
    });
  }
  const manifest = layout(home).installManifest;
  edits.push({ file: manifest, before: bytes(manifest), after: null, mode: fs.statSync(manifest).mode & 0o777 });
  return edits;
}

interface RecoveryEdit {
  file: string;
  previous: string;
  resulting: string | null;
  mode: number;
}

interface Recovery {
  home: string;
  edits: RecoveryEdit[];
  directories?: { path: string; mode: number }[];
}

function canonicalPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(canonicalPath(path.dirname(file)), path.basename(file));
  }
}

function legacyPluginFolders(env: NodeJS.ProcessEnv): Set<string> {
  const plugin = path.join(harnessPaths(env).claudeDir, "skills", "align");
  return new Set([plugin, path.join(plugin, "hooks"), path.join(plugin, ".claude-plugin")].map((dir) => canonicalPath(dir)));
}

function emptyPluginScaffold(home: string, env: NodeJS.ProcessEnv): NonNullable<Recovery["directories"]> {
  const known = legacyPluginFolders(env);
  const recorded = expectedRecord(home)?.created_dirs ?? [];
  const dirs: NonNullable<Recovery["directories"]> = [];
  for (const folder of recorded) {
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
    const file = canonicalPath(folder);
    if (known.has(file)) dirs.push({ path: file, mode: stat.mode & 0o777 });
  }
  return dirs.sort((a, b) => a.path.length - b.path.length);
}

function digest(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function current(file: string): string | null {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  return entry ? digest(bytes(file)) : null;
}

function stopped(home: string, platform: NodeJS.Platform = process.platform): void {
  const state = layout(home, platform);
  // A Windows pipe is not a file to lstat, and this check is synchronous (its caller, retireLegacyRegistrations, is
  // called without await by supervision/cli.ts), so probeIpc cannot run here. On Windows the PID check below decides;
  // a legacy install (launchd or systemd) never existed there.
  if (platform !== "win32" && fs.lstatSync(state.socket, { throwIfNoEntry: false })) {
    throw new Error("Stop the supervision service and remove any stale socket before migrating: run `align supervise stop`. If that says nothing is running, remove " + state.socket + ".");
  }
  if (!fs.lstatSync(state.pidFile, { throwIfNoEntry: false })) return;
  const pid = Number(bytes(state.pidFile).toString("utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("The supervision PID record is invalid.");
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw new Error("Stop the old supervision service before migrating: run `align supervise stop`.");
}

function recoveryFile(home: string): string {
  return path.join(home, "legacy-recovery.json");
}

function restorePlan(recovery: Recovery): void {
  // Review every path before restoring any. Concurrent user edits take precedence.
  const restore = recovery.edits.filter((edit) => {
    const seen = current(edit.file);
    if (seen === digest(Buffer.from(edit.previous, "base64"))) return false;
    if (seen !== edit.resulting) throw new Error("Cannot restore a registration changed after cutover: " + edit.file);
    return true;
  });
  for (const dir of recovery.directories ?? []) {
    if (fs.lstatSync(dir.path, { throwIfNoEntry: false })) continue;
    fs.mkdirSync(dir.path, { mode: dir.mode });
    fs.chmodSync(dir.path, dir.mode);
  }
  for (const edit of restore.reverse()) {
    if (current(edit.file) !== edit.resulting) throw new Error("Registration changed during recovery: " + edit.file);
    writeAtomic(edit.file, Buffer.from(edit.previous, "base64"), edit.mode);
  }
}

/** Retire the recorded legacy installation, preserving its ledger and exact recovery images. */
export function retireLegacyRegistrations(home: string, env: NodeJS.ProcessEnv): number {
  const dir = fs.lstatSync(home);
  if (!isPrivateDirStat(dir, process.platform)) {
    throw new Error("Supervision recovery requires an owned private directory.");
  }
  stopped(home);
  const plan = planLegacyRegistrations(home, env);
  if (!plan.length) return 0;
  const record: Recovery = {
    home,
    edits: plan.map(({ file, before, after, mode }) => ({
      file, previous: before.toString("base64"), resulting: after ? digest(after) : null, mode,
    })),
    directories: emptyPluginScaffold(home, env),
  };
  for (const edit of plan) {
    if (current(edit.file) !== digest(edit.before)) throw new Error("Registration changed after review: " + edit.file);
  }
  const journal = jsonText(record);
  if (Buffer.byteLength(journal) > 8 * 1024 * 1024) throw new Error("Supervision recovery would exceed the journal size limit.");
  const fd = fs.openSync(recoveryFile(home), "wx", 0o600);
  try {
    fs.writeFileSync(fd, journal);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    for (const edit of plan) {
      if (current(edit.file) !== digest(edit.before)) throw new Error("Registration changed during cutover: " + edit.file);
      if (edit.after) writeAtomic(edit.file, edit.after, edit.mode);
      else fs.unlinkSync(edit.file);
    }
    for (const dir of [...(record.directories ?? [])].reverse()) {
      try {
        fs.rmdirSync(dir.path);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
  } catch (error) {
    restorePlan(record);
    throw error;
  }
  return plan.length;
}

/** Restore only registrations still matching the recorded cutover. */
export function restoreLegacyRegistrations(home: string, env: NodeJS.ProcessEnv): number {
  stopped(home);
  const marker = recoveryFile(home);
  const recovery = JSON.parse(bytes(marker).toString("utf8")) as Recovery;
  if (recovery.home !== home || !Array.isArray(recovery.edits)) throw new Error("Recovery record does not match the supervision home.");
  const allowedDirectories = legacyPluginFolders(env);
  if (recovery.directories?.some((dir) => !allowedDirectories.has(dir.path) || !Number.isInteger(dir.mode) || dir.mode < 0 || dir.mode > 0o777)) {
    throw new Error("Recovery record contains an unexpected plugin directory.");
  }
  const known = [...allowedPaths(home, env), layout(home).installManifest, serviceFile(harnessPaths(env).home).file].filter(Boolean) as string[];
  const canonical = new Set(known.flatMap((file) => {
    try {
      return [path.join(canonicalPath(path.dirname(file)), path.basename(file))];
    } catch {
      return [];
    }
  }));
  const seen = new Set<string>();
  for (const edit of recovery.edits) {
    if (!canonical.has(edit.file) || seen.has(edit.file) || typeof edit.previous !== "string" ||
        (edit.resulting !== null && !/^[a-f0-9]{64}$/.test(edit.resulting)) ||
        !Number.isInteger(edit.mode) || edit.mode < 0 || edit.mode > 0o777) {
      throw new Error("Recovery record contains an unexpected registration.");
    }
    seen.add(edit.file);
  }
  restorePlan(recovery);
  fs.unlinkSync(marker);
  return recovery.edits.length;
}
