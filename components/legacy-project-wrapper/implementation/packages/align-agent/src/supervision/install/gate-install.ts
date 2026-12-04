// Deliberately not part of the normal CLI/install/doctor or live profile discovery.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GATE_HOOK_BYTES, isGateWorkstreamId, type GatePolicy } from "../hooks/align-hook.ts";
import { LOCAL_V3_LIMITS } from "../coordination/local-v3.ts";
import { GATE_SHIM_PATH, inspectCompiledGateShim } from "./gate-doctor.ts";
import { assertFixtureDirectory, checkCurrent, makeGateFixtureDirectory, publishOnce, readPrivateFile, withFixtureLock } from "./gate-fixture-files.ts";

export { makeGateFixtureDirectory };

export const GATE_FIXTURE_CONFIG = "gate-hooks.fixture.json"; // Never a discovery filename.
export const GATE_FIXTURE_SNAPSHOT = "gate-policy.fixture.json";
export const MAX_GATE_FIXTURE_TTL_MS = 60_000;
const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

export interface GateFixtureBinding { session: string; call: string; tool: string; epoch: number; workstream_id: string }

function validBinding(binding: GateFixtureBinding): boolean {
  const { session, call, tool, epoch, workstream_id } = binding;
  const id = /^[A-Za-z0-9_-]{1,128}$(?![\s\S])/;
  return typeof session === "string" && id.test(session) && typeof call === "string" && id.test(call)
      && typeof tool === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,127}$(?![\s\S])/.test(tool)
      && Number.isSafeInteger(epoch) && epoch >= 1 && epoch <= LOCAL_V3_LIMITS.maxEpoch && isGateWorkstreamId(workstream_id) && !/[\r\n\u2028\u2029]/.test(workstream_id);
}

/** One fixture directory and immutable snapshot per binding. Caller owns the independent launch binding. */
export function publishFixtureGateSnapshot(dir: string, binding: GateFixtureBinding, policy: GatePolicy, ttlMs: number): string {
  assertFixtureDirectory(dir);
  if (!validBinding(binding) || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_GATE_FIXTURE_TTL_MS || !policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Invalid fixture snapshot metadata.");
  }
  // Pick fields rather than spreading untrusted runtime properties into the envelope.
  const { session, call, tool, epoch, workstream_id } = binding;
  const issued_at = Date.now();
  const expires_at = issued_at + ttlMs;
  const bytes = Buffer.from(JSON.stringify({ version: 1, session, call, tool, epoch, workstream_id, issued_at, expires_at, policy }));
  validateFixtureEnvelope(bytes, issued_at);
  return publishOnce(dir, GATE_FIXTURE_SNAPSHOT, bytes);
}

function validateFixtureEnvelope(bytes: Buffer, now: number): number {
  if (bytes.length > GATE_HOOK_BYTES) throw new Error("Fixture gate snapshot exceeds its size limit.");
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const expectedKeys = ["version", "session", "call", "tool", "epoch", "workstream_id", "issued_at", "expires_at", "policy"];
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== expectedKeys.length ||
      !expectedKeys.every(key => Object.hasOwn(data, key)) || data.version !== 1 || !validBinding(data) ||
      !Number.isSafeInteger(data.issued_at) || data.issued_at < 0 || data.issued_at > now ||
      !Number.isSafeInteger(data.expires_at) || data.expires_at <= data.issued_at ||
      data.expires_at - data.issued_at > MAX_GATE_FIXTURE_TTL_MS || !data.policy || typeof data.policy !== "object" || Array.isArray(data.policy)) {
    throw new Error("Invalid fixture snapshot envelope.");
  }
  return data.expires_at;
}

/** Only sweep an expired, recognizable fixture snapshot in one explicit disposable directory. */
export function sweepExpiredFixtureGateSnapshot(dir: string): "absent" | "current" | "removed" {
  return withFixtureLock(dir, ".gate-snapshot.sweep-lock", () => {
    const target = path.join(dir, GATE_FIXTURE_SNAPSHOT);
    const current = readPrivateFile(target, GATE_HOOK_BYTES);
    if (!current) return "absent";
    const now = Date.now();
    if (validateFixtureEnvelope(current.bytes, now) > now) return "current";
    checkCurrent(target, current.stat);
    fs.unlinkSync(target);
    return "removed";
  });
}

export function fixtureGateRegistration(): string {
  const command = `'${path.join(packageRoot, GATE_SHIM_PATH).replaceAll("'", "'\\''")}'`;
  return JSON.stringify({ "align-gate-fixture": { enabled: false, PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 1 }] }] } }, null, 2) + "\n";
}

/** Returns the exact disabled registration and target without creating either. */
export function previewFixtureGateInstall(dir: string): { target: string; config: string } {
  assertFixtureDirectory(dir);
  if (inspectCompiledGateShim(packageRoot).level !== "ok") throw new Error("Build a matching native gate shim before staging fixture configuration.");
  return { target: path.join(dir, GATE_FIXTURE_CONFIG), config: fixtureGateRegistration() };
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
    const expected = Buffer.from(fixtureGateRegistration());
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
    else if (!extra.length && dir && action === "sweep") console.log(sweepExpiredFixtureGateSnapshot(dir));
    else if (!extra.length && dir && action === "uninstall") console.log(uninstallFixtureGate(dir) ? "Removed fixture registration." : "No fixture registration.");
    else throw new Error("Invalid fixture command.");
  } catch {
    console.error("Fixture gate command refused. Usage: gate:fixture -- new | <preview|install|uninstall|sweep> <canonical fixture dir>");
    process.exitCode = 1;
  }
}
