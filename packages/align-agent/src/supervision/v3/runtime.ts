// Composition root for the live v3 path. One runtime per Align home, created on the first v3 tool call or command.
// Everything that holds authority (store, issuer key, broker, helper) is wired here and nowhere else.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { clearHandoffs, terminalHandoff } from "./approval-handoff.ts";
import { Broker } from "./broker.ts";
import type { BrokerPorts } from "./broker.ts";
import { keyFingerprint, loadV3Config, readProviderKey, v3EnabledAt } from "./config.ts";
import { closeAllOpen } from "./conversations.ts";
import { consumeGrant, loadOrCreateIssuerKey } from "./grants.ts";
import type { IssuerKeys } from "./grants.ts";
import { createApprovalHelper, detectDefaultApprovalMode } from "./helper.ts";
import { expireUndo } from "./land.ts";
import { createProvider, LOCAL_NO_KEY_ID } from "./provider.ts";
import type { ReviewProvider } from "./provider.ts";
import { pruneTransferBlobs, recordTransfer, TRANSFER_KEEP_MS, updateTransferOutcome } from "./receipts.ts";
import { currentEnrollment } from "./rules.ts";
import type { Enrollment } from "./rules.ts";
import { loadRunnerConfig, Runner } from "./runner.ts";
import type { StopReport } from "./runner.ts";
import { actualMicros, actualUsageMicros, keepSpend, keepStaleReservations, releaseSpend, reserveSpend, settleSpend, worstCaseMicros } from "./spend.ts";
import { pruneSnapshotCache } from "./snapshot.ts";
import { openV3Store } from "./store.ts";
import type { V3Db } from "./store.ts";
import { directTransport } from "./transport.ts";
import { SOFTWARE_KEY_FILENAME } from "./tty-helper.ts";
import { V3Refusal } from "./types.ts";
import type { HelperPort, Transport, V3Config } from "./types.ts";
import { pruneStaleWorktrees, WORKTREE_STALE_MS } from "./worktree-preview.ts";

export interface V3Runtime {
  readonly cfg: V3Config;
  readonly db: V3Db;
  readonly keys: IssuerKeys;
  readonly helper: HelperPort;
  readonly provider: ReviewProvider;
  readonly transport: Transport;
  readonly broker: Broker;
  /** Posts one quiet desktop notification the first time it is called with a key, and nothing after that. */
  readonly notifyOnce: (key: string, title: string, text: string) => void;
  /** True while `align v3 pause` is in effect. */
  readonly paused: () => boolean;
  /** Why nothing may be sent now: Align is off or paused. Asked again right before every send and before every result is released. */
  readonly stopped: () => "v3_off" | "paused" | null;
  /** True when a provider key is configured. Never returns the key. */
  readonly hasKey: () => boolean;
  /** A fingerprint of the configured provider key, read now, or null when there is none. Never any part of the key. */
  readonly keyId: () => string | null;
  /** The sealed container runner. Throws `runner_unavailable` when no container runtime is set up. */
  readonly runner: () => Runner;
  /** Stops every container this runtime started, when it started any. Null when no runner was ever created. */
  readonly stopRunner: () => StopReport | null;
  /** Remembers the redacted form of a file by its content id, so an unchanged file is scanned once per daemon run. */
  readonly redacted: <T>(blob: string, compute: () => T) => T;
}

export interface RuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Tests inject these. Production uses the Swift helper, the pinned HTTPS transport and the sealed container. */
  readonly helper?: HelperPort;
  readonly transport?: Transport;
  readonly runner?: Runner;
  /** An open store for this home. A runtime made to replace another one with new settings shares its store. */
  readonly db?: V3Db;
  readonly notify?: (title: string, text: string) => void;
  /** Overrides applied on top of the loaded configuration. Tests use it to shrink limits. */
  readonly configure?: (cfg: V3Config) => V3Config;
  /**
   * True only for the daemon: at its start nothing open survives, so every open conversation is closed, every
   * outstanding grant is voided and interrupted reservations count as spent. A command that only reads or changes
   * settings must leave this false, or it would end the daemon's work in progress.
   */
  readonly recover?: boolean;
  /**
   * True only for the daemon: an approval it has no terminal to ask in waits for `align approve` in the person's own.
   * A command has a terminal, or nobody to ask.
   */
  readonly terminalHandoff?: boolean;
}

/**
 * The approval helper `align v3 on` installed. It is always this one file: no flag and no environment variable can
 * point Align at another program, because whatever runs here is what shows the approval window.
 */
export function helperBinaryPath(cfg: V3Config): string {
  return path.join(cfg.home, "bin", "align-confirm-helper");
}
export const helperKeyPath = (cfg: V3Config): string => path.join(cfg.home, "confirm", "key.blob");
export const softwareKeyPath = (cfg: V3Config): string => path.join(cfg.home, "confirm", SOFTWARE_KEY_FILENAME);
export const pauseMarker = (cfg: V3Config): string => path.join(cfg.home, "paused");

/** One macOS notification, sent without a shell. The text is passed as an argument, never spliced into a script. */
function desktopNotification(title: string, text: string): void {
  if (process.platform !== "darwin") return;
  try {
    const child = spawn("/usr/bin/osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e", "end run", title.slice(0, 120), text.slice(0, 400)], { stdio: "ignore", detached: true });
    child.on("error", () => { /* A notification is a courtesy. The receipt is the record. */ });
    child.unref();
  } catch { /* same */ }
}

/**
 * The approval helper for the key folder `cfg.home`: the Touch ID helper when this is a Mac and its program is
 * installed there or the enrolled key is a Touch ID key, else the software key read from the terminal. The program,
 * the Touch ID key blob and the software key are all paths under `cfg.home`, so a second key folder (Mission
 * Control's `approvals/`, D32) gets its own helper that never touches v3's key. `handoff` is true only for the daemon's
 * v3 runtime: an approval it has no terminal to ask in then waits for `align approve` in the person's own.
 */
export function approvalHelperFor(cfg: V3Config, enrolled: Enrollment | null, env: NodeJS.ProcessEnv, handoff = false): HelperPort {
  const swiftAvailable = process.platform === "darwin" && (
    fs.existsSync(helperBinaryPath(cfg)) || enrolled?.assurance === "touch-id"
  );
  const approvalMode = enrolled?.assurance === "software-key"
    ? "software-key"
    : detectDefaultApprovalMode(process.platform, swiftAvailable);
  return approvalMode === "touch-id"
    ? createApprovalHelper({
        mode: "touch-id",
        swift: { binary: helperBinaryPath(cfg), keyPath: helperKeyPath(cfg), tmpDir: path.join(cfg.home, "tmp") },
      })
    : createApprovalHelper({
        mode: "software-key",
        tty: {
          keyPath: softwareKeyPath(cfg), env, now: cfg.now,
          ...(handoff ? { onHeadless: terminalHandoff({ home: cfg.home, now: cfg.now }) } : {}),
        },
      });
}

const REDACTED_CACHE_ENTRIES = 20_000;

/**
 * What the daemon runs at start and a few times a day so nothing is kept past its time: the exact bytes of transfers
 * and requests (30 days), undo copies (7 days), and the snapshot cache of repositories nobody asked about (30 days).
 * The record rows stay. Never throws.
 */
export function sweepRetention(rt: Pick<V3Runtime, "cfg" | "db">): { blobs: number; undo: number; cache: number } {
  const now = rt.cfg.now();
  const done = { blobs: 0, undo: 0, cache: 0 };
  try { done.blobs = pruneTransferBlobs(rt.db, rt.cfg.home, TRANSFER_KEEP_MS, now); } catch { /* next sweep */ }
  try { done.undo = expireUndo(rt.db, rt.cfg.home, now); } catch { /* next sweep */ }
  try { done.cache = pruneSnapshotCache(path.join(rt.cfg.home, "cache"), TRANSFER_KEEP_MS, now); } catch { /* next sweep */ }
  try { pruneStaleWorktrees(rt.cfg.home, WORKTREE_STALE_MS, now); } catch { /* next sweep */ }
  return done;
}

export function createRuntime(options: RuntimeOptions = {}): V3Runtime {
  const env = options.env ?? process.env;
  const loaded = loadV3Config(env, options.now ?? Date.now);
  const cfg = options.configure ? options.configure(loaded) : loaded;
  const db = options.db ?? openV3Store(cfg.home);
  const keys = loadOrCreateIssuerKey(cfg.home);
  if (options.recover) {
    // A start that cannot close what was open must not go on to issue new authority next to it.
    if (closeAllOpen(db, "restart") < 0 || keepStaleReservations(db) < 0) {
      throw new V3Refusal("config_missing", "Align could not clear the previous run's open work from its local store.",
        "Check free disk space and the permissions of the Align folder, then start Align again.");
    }
    clearHandoffs(cfg.home);
  }
  const provider = createProvider(cfg.destination, { allowLan: cfg.allowLan });
  const readKey = (): string | null => readProviderKey(cfg.home, cfg.destination.provider, env);
  const transport = options.transport ?? directTransport(provider, { readKey, allowLan: cfg.allowLan });
  const helper = options.helper ?? approvalHelperFor(cfg, currentEnrollment(db), env, options.terminalHandoff === true);
  const cacheSystemPrefix = cfg.destination.provider === "anthropic";
  const ports: BrokerPorts = {
    consumeGrant: (grant, claim, bytes, now) => consumeGrant(db, keys.publicKey, grant, claim, bytes, now),
    reserveSpend: (conversationId, micros, now) => reserveSpend(db, cfg, conversationId, micros, now),
    // A spend row that could not be updated must stop the result, so these throw and the broker withholds it.
    settleSpend: (id, actual) => { if (!settleSpend(db, id, actual)) throw new Error("spend was not settled"); },
    keepSpend: (id) => { if (!keepSpend(db, id)) throw new Error("spend was not kept"); },
    releaseSpend: (id) => { if (!releaseSpend(db, id)) throw new Error("spend was not released"); },
    worstCaseMicros: (inputBytes, maxOutputTokens) => worstCaseMicros(cfg, inputBytes, maxOutputTokens, { cacheSystemPrefix }),
    actualMicros: (inputTokens, outputTokens, usage) => actualMicros(cfg, inputTokens, outputTokens, usage),
    actualUsageMicros: (usage) => actualUsageMicros(cfg, usage),
    recordTransfer: (row, bytes, now) => recordTransfer(db, cfg.home, row, bytes, now),
    updateTransfer: (id, patch) => { if (!updateTransferOutcome(db, id, patch)) throw new Error("transfer was not updated"); },
  };
  const notify = options.notify ?? desktopNotification;
  const notified = new Set<string>();
  const paused = (): boolean => fs.existsSync(pauseMarker(cfg));
  let runner: Runner | null = options.runner ?? null;
  const cache = new Map<string, unknown>();
  return Object.freeze({
    cfg, db, keys, helper, provider, transport,
    broker: new Broker(ports, cfg, transport, provider),
    notifyOnce: (key: string, title: string, text: string) => {
      if (notified.has(key)) return;
      notified.add(key);
      try { notify(title, text); } catch { /* A notification is a courtesy. */ }
    },
    paused,
    stopped: () => !v3EnabledAt(path.dirname(cfg.home), env) ? "v3_off" as const : paused() ? "paused" as const : null,
    hasKey: () => options.transport !== undefined || !provider.requiresKey || readKey() !== null,
    keyId: () => {
      // A rule is bound to the key its requests go out with. A supplied transport that sends with a key of its own
      // says which one. One that holds no key leaves the key stored here, or a fixed name when there is none.
      if (options.transport?.keyId) return options.transport.keyId();
      const key = readKey();
      if (key !== null) return keyFingerprint(key);
      if (!provider.requiresKey) return LOCAL_NO_KEY_ID;
      return options.transport !== undefined ? "supplied-transport" : null;
    },
    runner: () => {
      if (runner) return runner;
      const found = loadRunnerConfig(cfg.home, env);
      if (!found) {
        throw new V3Refusal("runner_unavailable", "No container runtime was found, so Align cannot run changes in a sealed container.",
          "Start Docker, Colima or OrbStack and run `align sandbox setup`, or call align_change without test_command to use Tier 1 instant mode.");
      }
      runner = new Runner(found);
      return runner;
    },
    stopRunner: () => runner ? runner.stopAll() : null,
    redacted: <T>(blob: string, compute: () => T): T => {
      if (cache.has(blob)) return cache.get(blob) as T;
      const value = compute();
      if (cache.size >= REDACTED_CACHE_ENTRIES) cache.clear();
      cache.set(blob, value);
      return value;
    },
  });
}

/**
 * Pause: block new requests and sends at once and stop every container, confirming with the container runtime.
 * Safe to call from any process. The daemon sees the marker before its next send and before it releases any result.
 */
export function pause(cfg: V3Config, env: NodeJS.ProcessEnv = process.env): StopReport {
  fs.mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(pauseMarker(cfg), `${new Date(cfg.now()).toISOString()}\n`, { mode: 0o600 });
  try { pruneStaleWorktrees(cfg.home, 0, cfg.now()); } catch { /* best-effort cleanup */ }
  const found = loadRunnerConfig(cfg.home, env);
  return found ? new Runner(found).stopAll() : { confirmed: true, remaining: [] };
}

/**
 * What the pause marker holds, or null when Align is not paused. A marker that is there and cannot be read still
 * means paused.
 */
export function pausedSince(cfg: V3Config): string | null {
  try {
    return fs.readFileSync(pauseMarker(cfg), "utf8").trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
  }
}

/**
 * End the pause that `since` names, and only that one: a pause that began after the person was asked stays in
 * effect. True when Align is not paused afterwards. The caller holds the person's signed decision to resume.
 */
export function resume(cfg: V3Config, since: string): boolean {
  const now = pausedSince(cfg);
  if (now === null) return true;
  if (now !== since) return false;
  fs.rmSync(pauseMarker(cfg), { force: true });
  return true;
}
