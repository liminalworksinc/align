// Installation rehearsal only: no discoverable registry, enabled entry, live profile, or authority input.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GATE_HOOK_BYTES } from "../hooks/align-hook.ts";
import { assertFixtureDirectory, checkCurrent, makeGateFixtureDirectory, publishOnce, readPrivateFile,
  replaceFixtureFile, withFixtureLock } from "./gate-fixture-files.ts";
import { fixtureGateRegistration, previewFixtureGateInstall } from "./gate-install.ts";

export const STAGED_GATE_REGISTRY = "gate-hooks.rehearsal.fixture.json";
export const STAGED_GATE_RECEIPT = "gate-hooks.rehearsal.receipt.json";
const hookName = "align-gate-fixture";
const lockName = ".gate-hooks.rehearsal-lock";
const registryLimit = GATE_HOOK_BYTES;
const backupNamePattern = /^gate-hooks\.backup\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.[0-9a-f-]{36}\.json$/;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const conflict = () => new Error("Fixture registry conflict. No live install is supported; inspect the disposable files before retrying.");

type PrivateFile = NonNullable<ReturnType<typeof readPrivateFile>>;
interface Transaction { version: 1; backup: string | null; baseline: string | null; staged: string }
interface Inspection { state: "ready" | "staged-disabled" | "rollback-pending"; current?: PrivateFile;
  receipt?: PrivateFile; transaction?: Transaction; original?: PrivateFile }
export type StagedGateStatus = Inspection["state"] | "conflict";

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function parseRegistry(current: Buffer): { json: string; nonempty: boolean } {
  const json = decode(current);
  const registry: unknown = JSON.parse(json);
  if (!registry || typeof registry !== "object" || Array.isArray(registry) || Object.hasOwn(registry, hookName) ||
      Object.values(registry).some(entry => !entry || typeof entry !== "object" || Array.isArray(entry))) throw conflict();
  return { json, nonempty: Object.keys(registry).length > 0 };
}

function proposedRegistry(current: Buffer | undefined, registration: string): Buffer {
  if (!current) return Buffer.from(registration);
  const { json, nonempty } = parseRegistry(current);
  // Splice one entry into validated JSON; keep all original bytes, including order,
  // whitespace, escaped values, and nested settings that this tool doesn't own.
  const opening = json.indexOf("{") + 1;
  const entry = registration.trimEnd().slice(1, -1).trimEnd();
  const next = Buffer.from(json.slice(0, opening) + entry + (nonempty ? ",\n" : "\n") + json.slice(opening));
  if (next.length > registryLimit) throw conflict();
  return next;
}

function inspect(dir: string): Inspection {
  assertFixtureDirectory(dir);
  const current = readPrivateFile(path.join(dir, STAGED_GATE_REGISTRY), registryLimit);
  const receipt = readPrivateFile(path.join(dir, STAGED_GATE_RECEIPT), 1024);
  if (!receipt) {
    if (current) parseRegistry(current.bytes);
    return { state: "ready", current };
  }
  const transaction: Transaction = JSON.parse(decode(receipt.bytes));
  const hex = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
  if (!transaction || Object.keys(transaction).length !== 4 || transaction.version !== 1 || !hex(transaction.staged) ||
      (transaction.backup === null ? transaction.baseline !== null :
        typeof transaction.backup !== "string" || !backupNamePattern.test(transaction.backup) || !hex(transaction.baseline))) throw conflict();
  const original = transaction.backup ? readPrivateFile(path.join(dir, transaction.backup), registryLimit) : undefined;
  if (transaction.backup && (!original || digest(original.bytes) !== transaction.baseline)) throw conflict();
  if (digest(proposedRegistry(original?.bytes, fixtureGateRegistration())) !== transaction.staged) throw conflict();
  const hash = current ? digest(current.bytes) : null;
  if (hash === transaction.staged) return { state: "staged-disabled", current, receipt, transaction, original };
  // A process interrupted before publication or immediately after restoration.
  // Leave its timestamped backup in place and require explicit rollback cleanup.
  if (hash === transaction.baseline) return { state: "rollback-pending", current, receipt, transaction, original };
  throw conflict();
}

export function statusStagedGate(dir: string): StagedGateStatus {
  try { return inspect(dir).state; } catch { return "conflict"; }
}

export function previewStagedGate(dir: string): { target: string; state: StagedGateStatus; config: string } {
  const info = inspect(dir);
  const target = path.join(dir, STAGED_GATE_REGISTRY);
  const config = info.state === "ready" ? decode(proposedRegistry(info.current?.bytes, previewFixtureGateInstall(dir).config)) :
    info.current ? decode(info.current.bytes) : "";
  return { target, state: info.state, config };
}

export function installStagedGate(dir: string): { changed: boolean; backup: string | null } {
  return withFixtureLock(dir, lockName, () => {
    const info = inspect(dir);
    if (info.state === "staged-disabled") return { changed: false, backup: info.transaction!.backup };
    if (info.state !== "ready") throw conflict();
    const candidate = proposedRegistry(info.current?.bytes, previewFixtureGateInstall(dir).config);
    const backup = info.current ? `gate-hooks.backup.${new Date().toISOString().replaceAll(":", "-").replace(".", "-")}.${randomUUID()}.json` : null;
    if (info.current && backup) publishOnce(dir, backup, info.current.bytes);
    const transaction: Transaction = { version: 1, backup, baseline: info.current ? digest(info.current.bytes) : null, staged: digest(candidate) };
    publishOnce(dir, STAGED_GATE_RECEIPT, Buffer.from(JSON.stringify(transaction) + "\n"));
    if (info.current) replaceFixtureFile(dir, STAGED_GATE_REGISTRY, candidate, info.current.stat);
    else publishOnce(dir, STAGED_GATE_REGISTRY, candidate);
    return { changed: true, backup };
  });
}

export function uninstallStagedGate(dir: string): boolean {
  return withFixtureLock(dir, lockName, () => {
    const info = inspect(dir);
    if (info.state === "ready") return false;
    if (info.state === "staged-disabled") {
      const current = info.current!;
      if (info.original) replaceFixtureFile(dir, STAGED_GATE_REGISTRY, info.original.bytes, current.stat);
      else {
        const target = path.join(dir, STAGED_GATE_REGISTRY);
        checkCurrent(target, current.stat);
        fs.unlinkSync(target);
      }
    }
    const receipt = path.join(dir, STAGED_GATE_RECEIPT);
    checkCurrent(receipt, info.receipt!.stat);
    fs.unlinkSync(receipt);
    return true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, dir, ...extra] = process.argv;
  try {
    if (extra.length) throw conflict();
    if (action === "new" && !dir) console.log(makeGateFixtureDirectory());
    else if (!dir) throw conflict();
    else if (action === "preview") console.log(JSON.stringify(previewStagedGate(dir), null, 2));
    else if (action === "status") {
      const status = statusStagedGate(dir);
      console.log(status);
      if (status === "conflict") process.exitCode = 1;
    } else if (action === "install") console.log(JSON.stringify(installStagedGate(dir)));
    else if (action === "uninstall") console.log(uninstallStagedGate(dir) ? "Fixture registration removed." : "No fixture registration.");
    else throw conflict();
  } catch {
    console.error("Fixture rehearsal refused. Usage: gate:rehearse -- new | <preview|status|install|uninstall> <canonical fixture dir>");
    process.exitCode = 1;
  }
}
