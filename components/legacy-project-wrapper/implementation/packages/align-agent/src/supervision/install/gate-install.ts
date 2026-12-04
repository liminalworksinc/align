// Deliberately not part of the normal CLI/install/doctor or live profile discovery.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GATE_HOOK_BYTES, isGateWorkstreamId, type GatePolicy } from "../hooks/align-hook.ts";
import { LOCAL_V3_LIMITS } from "../coordination/local-v3.ts";
import { GATE_SHIM_PATH, inspectCompiledGateShim } from "./gate-doctor.ts";

export const GATE_FIXTURE_CONFIG = "gate-hooks.fixture.json"; // Never a discovery filename.
export const GATE_FIXTURE_SNAPSHOT = "gate-policy.fixture.json";
const MAX_TTL_MS = 60_000;
const privateTemp = process.platform === "darwin" ? "/private/tmp" : process.platform === "linux" ? "/tmp" : undefined;
const prefix = "align-gate-fixture-";
const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const fixtureError = () => new Error("Expected an explicit, canonical private Align gate fixture directory.");

export function makeGateFixtureDirectory(): string {
  if (!privateTemp) throw fixtureError();
  return fs.mkdtempSync(path.join(privateTemp, prefix));
}

function assertFixtureDirectory(dir: string): void {
  if (!privateTemp || path.dirname(dir) !== privateTemp || !/^align-gate-fixture-[A-Za-z0-9]{6,32}$/.test(path.basename(dir))) throw fixtureError();
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700 || fs.realpathSync(dir) !== dir) throw fixtureError();
}

function publishOnce(dir: string, basename: string, bytes: Buffer): string {
  assertFixtureDirectory(dir);
  const target = path.join(dir, basename);
  const staging = path.join(dir, `.stage-${randomUUID()}`);
  const fd = fs.openSync(staging, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, 0o400);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // A same-directory hard link publishes the complete file atomically without
    // replacing an existing path (including one installed by a concurrent caller).
    fs.linkSync(staging, target);
  } finally { fs.unlinkSync(staging); }
  return target;
}

export interface GateFixtureBinding { session: string; call: string; tool: string; epoch: number; workstream_id: string }

/** One fixture directory and immutable snapshot per binding. Caller owns the independent launch binding. */
export function publishFixtureGateSnapshot(dir: string, binding: GateFixtureBinding, policy: GatePolicy, ttlMs: number): string {
  assertFixtureDirectory(dir);
  const { session, call, tool, epoch, workstream_id } = binding;
  const id = /^[A-Za-z0-9_-]{1,128}$/;
  if (typeof session !== "string" || !id.test(session) || typeof call !== "string" || !id.test(call)
      || typeof tool !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(tool)
      || !Number.isSafeInteger(epoch) || epoch < 1 || epoch > LOCAL_V3_LIMITS.maxEpoch || !isGateWorkstreamId(workstream_id)
      || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS || !policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Invalid fixture snapshot metadata.");
  }
  const issued_at = Date.now();
  const bytes = Buffer.from(JSON.stringify({ version: 1, session, call, tool, epoch, workstream_id, issued_at, expires_at: issued_at + ttlMs, policy }));
  if (bytes.length > GATE_HOOK_BYTES) throw new Error("Fixture gate snapshot exceeds its size limit.");
  return publishOnce(dir, GATE_FIXTURE_SNAPSHOT, bytes);
}

function configBytes(): Buffer {
  const command = `'${path.join(packageRoot, GATE_SHIM_PATH).replaceAll("'", "'\\''")}'`;
  return Buffer.from(JSON.stringify({ "align-gate-fixture": { enabled: false, PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 1 }] }] } }, null, 2) + "\n");
}

/** Returns the exact disabled registration and target without creating either. */
export function previewFixtureGateInstall(dir: string): { target: string; config: string } {
  assertFixtureDirectory(dir);
  if (inspectCompiledGateShim(packageRoot).level !== "ok") throw new Error("Build a matching native gate shim before staging fixture configuration.");
  return { target: path.join(dir, GATE_FIXTURE_CONFIG), config: configBytes().toString("utf8") };
}

export function installFixtureGate(dir: string): string {
  const { config } = previewFixtureGateInstall(dir);
  return publishOnce(dir, GATE_FIXTURE_CONFIG, Buffer.from(config));
}

/** Only remove our exact disabled fixture config, never policy or other local files. */
export function uninstallFixtureGate(dir: string): boolean {
  assertFixtureDirectory(dir);
  const target = path.join(dir, GATE_FIXTURE_CONFIG);
  let fd: number;
  try { fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; throw err; }
  try {
    const expected = configBytes();
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o400 || stat.size !== expected.length) {
      throw new Error("Refusing to remove a non-matching fixture registration.");
    }
    const actual = Buffer.alloc(expected.length + 1);
    let n = 0;
    while (n < actual.length) {
      const read = fs.readSync(fd, actual, n, actual.length - n, null);
      if (!read) break;
      n += read;
    }
    const current = fs.lstatSync(target);
    if (n !== expected.length || !actual.subarray(0, n).equals(expected) || stat.dev !== current.dev || stat.ino !== current.ino) {
      throw new Error("Refusing to remove a changed fixture registration.");
    }
    fs.unlinkSync(target);
    return true;
  } finally { fs.closeSync(fd); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, dir, ...extra] = process.argv;
  try {
    if (!extra.length && action === "new" && dir === undefined) console.log(makeGateFixtureDirectory());
    else if (!extra.length && dir && action === "preview") console.log(JSON.stringify(previewFixtureGateInstall(dir), null, 2));
    else if (!extra.length && dir && action === "install") console.log(installFixtureGate(dir));
    else if (!extra.length && dir && action === "uninstall") console.log(uninstallFixtureGate(dir) ? "Removed fixture registration." : "No fixture registration.");
    else throw new Error("Invalid fixture command.");
  } catch {
    console.error("Fixture gate command refused. Usage: gate:fixture -- new | <preview|install|uninstall> <canonical fixture dir>");
    process.exitCode = 1;
  }
}
