// Owns the supervision ledger, transcript tailer, watcher and retention workers.
// The unified CLI starts the private socket and exposes its local observation routes.
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type net from "node:net";
import { loadManifests, type Manifest } from "./adapters/manifest.ts";
import { listenAdapterBridge, readAdapterBridge } from "./adapters/mcp-bridge.ts";
import { handleHook, parseHookInput, denyOutput, isDenyOutput, releaseHeldStop, type HookSink } from "./hooks/handler.ts";
import { releaseApprovals } from "./engine/actions.ts";
import { SteeringDelivery } from "./hooks/steering-delivery.ts";
import { removeBlockRecord, writeBlockRecord } from "./engine/block-record.ts";
import { HandoffDelivery } from "./hooks/handoff-delivery.ts";
import type { SteeringOffer } from "./workspace-hook.ts";
import { keepMissionOff, MISSION_MODE_CACHE_MS, MISSION_OFF_TEXT, missionEnabled, missionKeptOffText, missionOffText, missionStoppedNotice, readMissionMode, setMissionModeCheck } from "./mission-mode.ts";
import { setLeaseGate } from "./engine/leases.ts";
import { dropNoticesBefore, NOTIFY_QUEUE_MAX_MS } from "./engine/notify.ts";
import { packetHome, refreshPackets } from "./engine/handoff.ts";
import { dispatchTick, peerWakeHold, reapSpawned, type PushChecks } from "./engine/dispatch.ts";
import { backfillMissionSlice, BACKFILL_WINDOW_MS, MISSION_ID } from "./engine/missions.ts";
import { RemoteControlError, RemoteUrlRegistry, validateRemoteControlUrl } from "./engine/remote-control.ts";
import { CALL_PAUSE_TEXT, localPauseReason } from "./pause.ts";
import { anyVerifier, keyAccepted, v3ProofVerifier, type ClosableProofVerifier, type ProofVerifier } from "./engine/confirm.ts";
import { setBreakerMessages } from "./engine/breakers.ts";
import type { Enrollment } from "./v3/rules.ts";
import { guardVerifier, setGuardVerifier } from "./engine/mission-guard.ts";
import { writeLockMirror } from "./engine/lock-mirror.ts";
import { hasCheckCommand, syncProofGateFlag } from "./engine/verify-gate.ts";
import { noteLogsRead, noteServiceSeen, noteServiceStart, takeMissed } from "./engine/missed.ts";
import { missionModeCheck, startLockWatch, type LockWatch } from "./engine/lock-watch.ts";
import { latchFor, type MessageRow } from "./engine/mailbox.ts";
import { latchDenyUncounted } from "../hooks/handlers.ts";
import { handleMcp, hasLoadedV3 } from "./mcp/server.ts";
import { handleOtlp } from "./otlp.ts";
import { handleProxy } from "./proxy.ts";
import { listenIngress, type IngressOptions } from "./ingress.ts";
import { readBody, sendJson } from "./http-io.ts";
import { readSendEnv, SEND_ENV_HEADER } from "./engine/send-env.ts";
import { newTokenKey, remoteVerifier } from "./remote/tokens.ts";
import { questionRoute } from "./questions.ts";
import { HOOK_GRACE_MS, Tailer, type TailerOptions } from "./workers/tailer.ts";
import { ingestNote } from "./workers/tailer-health.ts";
import type { MissionControl, MissionControlPorts } from "./workers/watchdog.ts";
import { defaultRoots } from "./workers/transcripts.ts";
import { loadPriceOverrides, type OverrideState } from "./spend/overrides.ts";
import { loadTierOverrides, plainConfigText } from "./spend/tiers.ts";
import { classifierConfig, classifyPass } from "./engine/projects.ts";
import { findOnPath, probeBlockedSessions, probeQuietSessions, pushMessage, realWakeDeps, type WakeDeps, type WakeGate, type WakeTarget } from "./engine/wake.ts";
import { watchOnce } from "./workers/watcher.ts";
import { ledgerFaultText, ledgerTrouble, noteLedgerFault } from "./db/ledger-fault.ts";
import { openDb, journalMode, stmt, type Db } from "./db/open.ts";
import { sweep } from "./engine/compactor.ts";
import { CODEX_DISCOVER_MS, MISSION_LOOP_MS, RESOURCES_INTERVAL_MS } from "./engine/mc-thresholds.ts";
import { resourcesSnapshot, writeResourcesSnapshot } from "./engine/resources.ts";
import { platformAdapter, type PlatformDeps } from "./platform/os.ts";
import { ensureIpcSalt, listenIpc } from "./platform/ipc.ts";
import { checkSupervisionHome, checkSupervisionHomePlace, permsFor, type PermsPort } from "./platform/perms.ts";
import type { UiConfirmPort } from "./ui/confirm.ts";
import type { UiRuntime } from "./ui/routes.ts";
import { foldBackfillSlice, KEEP_FREE_PAGES, vacuumSlice } from "./engine/maintenance.ts";
import { loadPolicy, newRetentionState, retentionSlice, type RetentionPolicy, type RetentionState } from "./engine/retention.ts";
import { ensureHome, layout, lockFile, type Layout } from "./paths.ts";
import { DEFAULT_PORT, VERSION } from "./version.ts";
import { lookOn } from "./step-guard/setting.ts";
import { v3EnabledAt } from "./v3/config.ts";
import { isListening } from "./socket.ts";

export type Handler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: DaemonContext) => Promise<void> | void;

/**
 * Process-local in-memory registry of active Remote Control URLs owned by align-d.
 * Exposes `lookup(missionId, launchId?)` so UI routes and Mission Control workers can read strictly validated,
 * non-expired links directly from RAM without ever persisting URLs to SQLite or disk.
 */
export class DaemonRemoteUrlRegistry extends RemoteUrlRegistry {
  readonly #env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv = process.env) {
    super();
    this.#env = env;
  }

  /** Return the validated, non-expired Remote Control URL by `launchId` first or `missionId` fallback, or null. */
  lookup(missionId: string, launchId?: string | null, now = Date.now()): string | null {
    const entry =
      (typeof launchId === "string" && launchId ? this.getByLaunch(launchId, now) : null) ??
      (typeof missionId === "string" && missionId ? this.getByMission(missionId, now) : null);
    if (!entry) return null;
    const validated = validateRemoteControlUrl(entry.url, { harness: entry.harness, env: this.#env });
    return validated.ok ? validated.url : null;
  }
}

export interface DaemonContext {
  db: Db;
  layout: Layout;
  startedAt: number;
  manifests: Map<string, Manifest>;
  manifestErrors: { file: string; error: string }[];
  tailer: Tailer | null;
  prices: OverrideState;
  /** Active push transports (ALIGN_WAKE=1, set by the installed service); null queues for the next hook only. */
  wake: WakeDeps | null;
  /** Background storage maintenance progress (reported in /health). */
  maintenance: {
    fold_started: { done: boolean; folded: number; cursor: number; end: number; max_slice_ms: number } | null;
    retention: (RetentionPolicy & { error: string | null; expired: number; max_slice_ms: number; last_run_at: string | null; backlog: boolean }) | null;
    vacuum: { incremental: boolean; free_mb: number; returned_mb: number; max_slice_ms: number } | null;
  };
  /**
   * Whether mission mode is on for this supervision home (`<home>/mission-mode.json`, read at most once every 2 s) and
   * its proof verifies with the pinned verifier (D17, D33; a switch without one reads as off). It turns on mission
   * handoff offers, and offers of messages between agent sessions in observe mode without --steering.
   */
  missionOn: (now?: number) => boolean;
  /** What every view says while no notice goes out: the switch is off where it was on, or this align-d was started without them. */
  missionOff: (now?: number) => string | null;
  /** Handoff offers for a new session on a mission (spec 5.1); acknowledged through /steering/ack like a mailbox offer. */
  handoff: HandoffDelivery;
  /**
   * The person-proof verifier align-d reads every lock and approval with (B4.2, B13): v3ProofVerifier of this home
   * pinned to the key align-d saw first (D33, lockWatch.verifier), set as the mission guard's verifier at start. With
   * Mission Control on it also accepts this process's remote proofs (remote/tokens.ts remoteVerifier), which stand
   * only for an approved send or a Mission Pass and stop verifying when align-d restarts.
   */
  verifier: ProofVerifier;
  /** The lock watch (D33): the key pin and the lock snapshot, reconciled every second and before the mission guard. */
  lockWatch: LockWatch;
  /** The Mission Control worker (watches, the notification drain, the remote transports), or null when it is off (B13). */
  missionControl: MissionControl | null;
  /** Strictly in-memory registry of active Remote Control URLs for this align-d process; cleared on close(). */
  remoteUrls: DaemonRemoteUrlRegistry;
  /**
   * Mission Control's /ui routes and loopback listener (ui/routes.ts): present on the private endpoint unless
   * DaemonOptions.ui is false; null on the TCP test daemon.
   */
  ui: UiRuntime | null;
  /** How this align-d runs, as the /ui state shows it: guardrail rules enforced, --steering, active push (wake). */
  service: { guardrails: boolean; steering: boolean; wake: boolean };
  /** The OS align-d runs as (DaemonOptions.platform.platform, default process.platform). */
  platform: NodeJS.Platform;
  /** Adds async work to the set close() waits for before it closes the ledger. */
  track: <T>(p: Promise<T>) => Promise<T>;
}

/** What a paused session is told when the hook itself fails: the call text when On a Call paused it. */
function pausedText(db: Db, session_id: string): string {
  try {
    const s = stmt(db, "SELECT pause_origin FROM sessions WHERE session_id = ?").get(session_id) as { pause_origin: string | null } | undefined;
    if (s?.pause_origin === "on_a_call") return CALL_PAUSE_TEXT;
  } catch {
    /* the default text */
  }
  return "Align: this session is paused by the supervisor.";
}

/** What the MCP spend answers say about log reading: the same words as `align brief`, from the reader as it is now. */
const ingestNoteOf = (ctx: DaemonContext) => (fromMs: number, now: number) => ingestNote(ctx.tailer?.stats, fromMs, now);

export interface DaemonOptions {
  home?: string;
  port?: number;
  /** Serve only on a Unix socket under the selected supervision home. */
  privateSocket?: boolean;
  /** Enforce configured guardrails on built-in hooks that request a decision. */
  guardrails?: boolean;
  steering?: boolean;
  /** Allow the terminal to request delivery of a specific queued message. */
  enableWake?: boolean;
  workspaceHome?: string;
  ingress?: IngressOptions;
  routes?: Map<string, Handler>;
  sweepMs?: number;
  /** Limits for listing log folders (tests). */
  tailer?: TailerOptions;
  /** Run the transcript tailer and workspace watcher (default true; ALIGN_WORKERS=0 disables). */
  workers?: boolean;
  tailMs?: number;
  /** Push transports for idle targets; default from ALIGN_WAKE=1. Tests pass mocks or null. */
  wake?: WakeDeps | null;
  /** Delay before the first retention slice (default 5 s). */
  retentionDelayMs?: number;
  /** How often to run a fold-backfill slice (default 250 ms). */
  foldMs?: number;
  /** How often align-d asks `claude agents` about quiet live sessions (default 2 minutes; needs active push). */
  probeMs?: number;
  /** How often to check <ALIGN_HOME>/prices.json for changes (default 30 s). */
  pricesMs?: number;
  /** Where harness transcripts live (defaults from CLAUDE_CONFIG_DIR, CODEX_HOME, HOME). */
  roots?: { claudeDir?: string; codexHome?: string; geminiDir?: string };
  /** Blocked-session probe (`claude agents` every blockedProbeMs, first after blockedProbeDelayMs). Default: on unless ALIGN_BLOCKED_PROBE=0. */
  blockedProbe?: boolean;
  blockedProbeMs?: number;
  blockedProbeDelayMs?: number;
  blockedProbeDeps?: WakeDeps;
  /** Optional shared token required on TCP loopback /mcp requests when not using privateSocket. */
  mcpToken?: string;
  env?: NodeJS.ProcessEnv;
  /** How often the resources guard writes a snapshot (temp burn, disk, caches when low; default RESOURCES_INTERVAL_MS). Workers only. */
  resourcesMs?: number;
  /**
   * OS facts. `platform.platform` is the OS align-d runs as (default process.platform): the Windows start order (the
   * home check, ipc-salt, the named pipe), the /ui confirmation mode and the Windows rules. The rest (statfs, temp
   * folders, home folder) is for the resources guard. Default: this machine. Tests pass fakes.
   */
  platform?: PlatformDeps;
  /** Private folders and files, and the Windows home access list (default platform/perms.ts permsFor). Tests pass fakes. */
  perms?: PermsPort;
  /**
   * The Windows home check before anything else runs (DECISIONS-RUN2 D41, D42), called twice: stage "place" before
   * the home folder is made (default platform/perms.ts checkSupervisionHomePlace, so a refused home is never created),
   * then stage "secure" on the made folder (default checkSupervisionHome with `perms`: the place again, then the access
   * list and its read-back). Only on win32 with privateSocket. Tests pass a fake, because the real check accepts only a
   * Windows drive path inside the user profile.
   */
  checkHome?: (home: string, stage: "place" | "secure") => { ok: true } | { ok: false; message: string };
  /**
   * Mission Control's /ui routes on the private endpoint (on by default with privateSocket, never on the TCP daemon);
   * false turns them off. Tests pass a fake confirmation port, the idle time of the loopback listener, the life of a
   * launch code, the random source and the clock.
   */
  ui?: { confirm?: UiConfirmPort; idleMs?: number; codeTtlMs?: number; random?: (n: number) => Buffer; now?: () => number } | false;
  /** How often the tailer looks for new Codex rollouts in the recent day folders (default CODEX_DISCOVER_MS, 2 s). Workers only. */
  codexDiscoverMs?: number;
  /** How often align-d rebuilds stale handoff packets and runs the dispatch tick (default MISSION_LOOP_MS, 2 s). Workers only. */
  missionMs?: number;
  /** How often a mission backfill slice runs until a whole round fills nothing (default 5 s). Workers only. */
  backfillMs?: number;
  /**
   * The ports the Mission Control worker (workers/watchdog.ts) runs with: the watchdog pass, the notification drain and
   * the remote transports. Having them starts nothing: the worker runs only while mission mode is on (`align mission
   * enable`, a person's signed switch), and starts and stops with it without a restart. `align supervise up` passes a
   * function, so the worker's module loads only once it is needed; with --no-mission-control or ALIGN_MISSION_CONTROL=0
   * it passes none, and the worker stays off whatever the switch says. Tests pass fakes.
   */
  missionControl?: MissionControlPorts | (() => Promise<MissionControlPorts>) | false;
  /** Tests only: stands in for the signed mission mode switch where the worker, leases and resource checks ask for it. */
  missionControlOn?: (now: number) => boolean;
  /** How often the switch is looked at (default 2 s). */
  missionControlMs?: number;
}

/** At most one test card per this long (POST /remote/test). */
export const REMOTE_TEST_SPACING_MS = 60_000;
export const REMOTE_TEST_TOO_SOON_TEXT = "A test card was posted less than a minute ago. Try again in a minute.";
export const REMOTE_TEST_BUSY_TEXT = "A test card is being posted right now. Try again in a moment.";

export interface Daemon {
  ctx: DaemonContext;
  server: http.Server;
  port: number;
  socketPath?: string;
  ingressPort?: number;
  close(): Promise<void>;
}

export { readBody, sendJson, MAX_BODY } from "./http-io.ts";

/** Reject anything that is not a loopback request with a loopback Host header (DNS-rebinding guard). */
export function isLoopback(req: http.IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? "";
  const okAddr = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return okAddr && (host === "127.0.0.1" || host === "localhost" || host === "::1");
}

function wakeBlock(ctx: DaemonContext, workspaceHome: string, target: WakeTarget): string | null {
  const { session_id, harness, status, cwd } = target;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session_id)) return "session id cannot be used for wake";
  if (status === "paused" || localPauseReason(ctx.layout.home, session_id)) return "session is paused";
  if (status === "waiting_for_input") return "session is waiting for input";
  if (harness === "claude-code" || harness === "codex" || harness === "antigravity" || harness === "cursor" || harness === "gemini-cli") {
    try {
      if (latchDenyUncounted(workspaceHome, harness, { session_id, cwd: cwd ?? undefined }, { record: false })) {
        return "workspace stopped the session or held its goal";
      }
    } catch {
      return "workspace stop and hold status could not be checked";
    }
  }
  return null;
}

function tokenMatches(req: http.IncomingMessage, expected: string): boolean {
  const raw = typeof req.headers["x-align-token"] === "string"
    ? req.headers["x-align-token"]
    : typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length)
      : "";
  const a = Buffer.from(raw);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The mailbox offer reservations of one daemon: present with --steering, with terminal wake, and in observe mode (where
 * mission mode can turn mailbox offers on without --steering). startDaemon shares it with the dispatch tick, so a
 * re-push never races a hook offer of the same message.
 */
function steeringDeliveryFor(observeOnly: boolean, steering: boolean, wakeHome: string | null): SteeringDelivery | null {
  return steering || wakeHome || observeOnly ? new SteeringDelivery() : null;
}

/**
 * Whether text one agent session wrote for another may be handed over: always outside observation mode; in it, only
 * with --steering or while mission mode is on (D17), the same rule as the hook offers. The dispatch tick reads this
 * too, so `align mission disable` also stops held tasks from being delivered and waiting ones from being pushed.
 */
export function peerDeliveryOn(observeOnly: boolean, steering: boolean, missionOn: boolean): boolean {
  return !observeOnly || steering || missionOn;
}

function routeTable(
  observeOnly: boolean,
  guardrails: boolean,
  steering: boolean,
  wakeHome: string | null,
  mcpToken: string | null = null,
  delivery: SteeringDelivery | null = steeringDeliveryFor(observeOnly, steering, wakeHome),
  gate: WakeGate | null = null,
): Map<string, Handler> {
  const r = new Map<string, Handler>();
  // Mission tools push peer messages through the same gate and reservations as the /wake route.
  const pushChecks: PushChecks = { gate, delivery };
  // Offers need this route to be acknowledged, so offers are only made where it exists (observe mode; --steering
  // implies observe mode). A token is tried as a mailbox offer first, then as a handoff offer.
  const ackable = steering || observeOnly;
  if (ackable) r.set("/steering/ack", (req, res, url, ctx) => {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    const token = /^\/steering\/ack\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1];
    const now = Date.now();
    const key = req.headers["x-align-retry-key"];
    if (key !== undefined && (typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key))) {
      return sendJson(res, 400, { error: "invalid retry key" });
    }
    if (!token || !(delivery?.acknowledge(ctx.db, token, now) || ctx.handoff.acknowledge(ctx.db, token, now, key))) {
      return sendJson(res, 404, { error: "offer unavailable" });
    }
    sendJson(res, 200, { delivered: true });
  });
  if (wakeHome && delivery) r.set("/wake", async (req, res, url, ctx) => {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    const id = /^\/wake\/(m_[a-f0-9]{16})$/.exec(url.pathname)?.[1];
    if (!id || !ctx.wake) return sendJson(res, 404, { error: "Wake request unavailable." });
    const now = Date.now();
    const msg = ctx.db.prepare("SELECT * FROM mailbox_messages WHERE message_id = ?").get(id) as MessageRow | undefined;
    if (!msg) return sendJson(res, 404, { error: "Unknown steering message." });
    if (msg.status !== "pending" || (msg.expires_at !== null && msg.expires_at <= now)) {
      return sendJson(res, 409, { error: "The steering message is no longer pending." });
    }
    if (!delivery.beginWake(msg, now)) return sendJson(res, 409, { error: "A delivery is already in progress." });
    try {
      const receipt = await pushMessage(ctx.db, msg, ctx.wake, now, (target) =>
        wakeBlock(ctx, wakeHome, target) ?? peerWakeHold(ctx.db, msg, Date.now()));
      return sendJson(res, 200, receipt);
    } finally {
      delivery.endWake(id);
    }
  });
  r.set("/hook", async (req, res, url, ctx) => {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    const m = /^\/hook\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!m) return sendJson(res, 404, { error: "use /hook/:harness/:event" });
    const raw = await readBody(req);
    let body: Record<string, unknown> = {};
    try {
      const v = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      if (v && typeof v === "object" && !Array.isArray(v)) body = v;
    } catch {
      return sendJson(res, 200, { stdout: "", stderr: "", exit_code: 0 }); // unparseable input: fail open
    }
    const input = parseHookInput(decodeURIComponent(m[1]), decodeURIComponent(m[2]), body, ctx.manifests);
    if (!input) return sendJson(res, 404, { error: `unknown harness or event: ${m[1]}/${m[2]}` });
    if (input.session_id) ctx.ui?.workspace?.sawHook(input.session_id);
    if (url.searchParams.get("legacy") === "1") input.legacy = true;
    try {
      const workspaceDenied = observeOnly && req.headers["x-align-workspace-denied"] === "1";
      const localPaused = observeOnly && (req.headers["x-align-local-paused"] === "1"
        || (input.flavor !== "manifest" && localPauseReason(ctx.layout.home, input.session_id)));
      // The hook client applies the v3 gate itself, in every mode, and says so here: the call is recorded as denied.
      const gateDenied = req.headers["x-align-v3-gate"] === "1";
      const deniedReason = workspaceDenied ? "workspace hook denied the tool call" : localPaused ? "local supervisor paused the session" : gateDenied ? "v3 gate" : null;
      // A client that sends this header reads a denial from the reply. One that does not only reports what happened.
      const readsDenial = req.headers["x-align-guardrails"] === "1";
      const enforceGuardrails = guardrails && readsDenial;
      const enforceGate = !observeOnly || readsDenial;
      // The mission guard (B4.2, PR 3) follows the same rule as the v3 gate, whatever --guardrails says.
      const enforceMission = enforceGate;
      // A client that sends this header reads the Proof Gate's answer at a stop from reply.mission (B4.2, PR 4).
      const readsMission = req.headers["x-align-mission"] === "1";
      const now = Date.now();
      const sink: HookSink = { taken: [], evaluated: false };
      // The Proof Gate judges the record, so a check whose hook was lost is read from the session's log first.
      if (input.event === "stop" && !input.agent_id && (readsMission || !observeOnly) && hasCheckCommand(ctx.db, input.session_id)) ctx.tailer?.catchUp(input.session_id, now);
      const result = handleHook(ctx.db, ctx.layout.home, input, now, observeOnly, deniedReason, enforceGuardrails, enforceGate, enforceMission, { sink, readsMission, sendEnv: readSendEnv(req.headers[SEND_ENV_HEADER]) });
      /** Runs `fn` when this answer never reaches the hook client: gone already (its close may have been seen before this
       * handler ran), or closed before the whole reply was written. */
      const ifUndelivered = (fn: () => void): void => {
        if (req.socket.destroyed || res.destroyed) fn();
        else res.once("close", () => void (res.writableFinished || fn()));
      };
      if (sink.taken.length) {
        // The call was let through on the person's single-use approvals. When this answer never reaches the hook client
        // (it stopped waiting and closed its socket while align-d was busy), the call does not run there, so the
        // approvals are given back and the person does not approve the same send again.
        const taken = [...sink.taken];
        ifUndelivered(() => {
          try {
            releaseApprovals(ctx.db, taken, now);
          } catch {
            /* best effort: the person approves the send again */
          }
        });
      }
      const heldStop = sink.held;
      if (heldStop) {
        // The Proof Gate held this stop. When the answer never reaches the hook client, the client lets the stop through
        // and the model never sees the bounce: it is taken back and the session marked idle (releaseHeldStop).
        ifUndelivered(() => {
          try {
            releaseHeldStop(ctx.db, heldStop);
          } catch {
            /* best effort: the next prompt resets the counter */
          }
        });
      }
      const adapterDenied = input.event === "pre_tool" && (enforceGuardrails || enforceGate || enforceMission) && isDenyOutput(input.flavor, result);
      // One offer slot per hook (B4.2): a pending handoff first, then a mailbox message. handleHook above already
      // created the session and its mission, so a new session's first hook can carry its handoff. A stop the Proof Gate
      // held takes the slot itself (reply.mission): no offer is made, so a stop_gate message is not reserved and stays
      // queued for a later stop, and the client never gets both.
      const gateHeld = typeof result.mission?.stop_continue === "string";
      const offering = req.headers["x-align-steering"] === "1" && ackable && !deniedReason && !result.stderr && !adapterDenied && !gateHeld
        && (steering || ctx.missionOn(now));
      let offer: SteeringOffer | undefined;
      if (offering) {
        try {
          offer = ctx.handoff.offer(ctx.db, input, now);
        } catch (err) {
          // A handoff problem never costs the hook its result or its mailbox offer.
          process.stderr.write(`align-d: handoff offer for ${input.harness}/${input.native_event} failed: ${(err as Error).message}\n`);
        }
        // Mission mode alone offers only messages between agent sessions; the supervisor's own messages need --steering.
        offer ??= delivery?.offer(ctx.db, input, now, { peerOnly: !steering });
      }
      // The call was checked here (B4.2): the hook client does not run its offline lock check. Only when handleHook says
      // so (a call without a session id, or a PreToolUse the mission guard did not check, is left to that check), and
      // never in the catch.
      if (sink.evaluated) res.setHeader("x-align-evaluated", "1");
      // Said only when it happened: an answer that follows an error below must not read as "no rule applies".
      const checked = enforceGuardrails && input.event === "pre_tool";
      return sendJson(res, 200, { ...result, ...(offer ? { offer } : {}), ...(checked ? { guardrails_checked: true } : {}) });
    } catch (err) {
      noteLedgerFault(ctx.db, err);
      // Logging failed. A paused session still fails closed; anything else fails open.
      if (!observeOnly && input.event === "pre_tool" && input.session_id && latchFor(ctx.db, input.session_id).paused) return sendJson(res, 200, denyOutput(input.flavor, pausedText(ctx.db, input.session_id)));
      process.stderr.write(`align-d: hook ${input.harness}/${input.native_event} failed open: ${(err as Error).message}\n`);
      return sendJson(res, 200, { stdout: input.flavor === "antigravity" || input.flavor === "opencode" ? "{}" : "", stderr: "", exit_code: 0 });
    }
  });
  r.set("/proxy", (req, res, url, ctx) => handleProxy(ctx.db, req, res, url));
  r.set("/v1/traces", (req, res, _url, ctx) => handleOtlp(ctx.db, req, res));
  r.set("/mcp", (req, res, url, ctx) => {
    if (mcpToken && !tokenMatches(req, mcpToken)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    return handleMcp(ctx.db, ctx.layout.home, req, res, url, ctx.wake, observeOnly, ingestNoteOf(ctx), pushChecks);
  });
  return r;
}

// Moved to workers/transcripts.ts, so the audit reads the same folders as the tailer; re-exported for existing importers.
export { defaultRoots };

/**
 * Start align-d. With privateSocket it serves on the endpoint platform/ipc.ts gives for its home: the Unix socket in
 * the home on macOS and Linux, the salted named pipe on Windows. Windows start order (PLAN PR 6 task 13, DECISIONS-RUN2
 * D41): the home's place is checked (inside the user profile or local app data) before the folder is made, so a
 * refused home is never created; then the home is made; then checked again with its access list secured and read
 * back (D42), and align-d refuses to start when either check fails; then ipc-salt is made; only then is the pipe name
 * worked out, once, and that one name is used for the pid check, the listen, /health and Daemon.socketPath (a name
 * computed before the salt existed would be the "unset" one, which listenIpc refuses).
 */
export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  process.umask(0o077);
  const env = opts.env ?? process.env;
  const platform = (opts.platform?.platform ?? process.platform) as NodeJS.Platform;
  const perms = opts.perms ?? permsFor(platform, undefined, env);
  const first = layout(opts.home, platform);
  const winChecked = opts.privateSocket && platform === "win32";
  const checkHome = opts.checkHome ??
    ((home: string, stage: "place" | "secure") => stage === "place" ? checkSupervisionHomePlace(home, platform, env) : checkSupervisionHome(home, platform, perms, env));
  if (winChecked) {
    const placed = checkHome(first.home, "place");
    if (!placed.ok) throw new Error(placed.message);
  }
  ensureHome(first.home, platform);
  if (winChecked) {
    const checked = checkHome(first.home, "secure");
    if (!checked.ok) throw new Error(checked.message);
    ensureIpcSalt(first.home, perms);
  }
  // On Windows the endpoint depends on ipc-salt, so it is worked out again now that the salt exists.
  const lay: Layout = opts.privateSocket && platform === "win32" ? layout(first.home, platform) : first;
  const endpoint = lay.socket;
  // An earlier align-d that never made the endpoint (an old version) still holds the ledger while its pid lives. That
  // version never ran on Windows, and there the pid file is no sign of a running align-d: Task Scheduler's /End, a
  // logoff, a shutdown or a crash leave it behind without close(), and Windows soon gives its pid to another program.
  // So Windows skips this check; listenIpc finds a running align-d there (EADDRINUSE, then the D40 proof: "already
  // running") before the pid file is written again.
  if (opts.privateSocket && platform !== "win32" && !fs.existsSync(endpoint)) {
    try {
      const previous = Number(fs.readFileSync(lay.pidFile, "utf8").trim());
      if (Number.isSafeInteger(previous) && previous > 0) {
        process.kill(previous, 0);
        throw new Error("A supervision daemon is already running for this ledger. Stop it before upgrading.");
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const bridge = opts.privateSocket ? readAdapterBridge(lay.home) : null;
  const db = openDb(lay.db);
  const loaded = loadManifests(lay.adapters, env.HOME || os.homedir());
  const workspaceHome = opts.workspaceHome ?? path.join(env.HOME || os.homedir(), ".align");
  const wakeEnv = { ...env, ALIGN_HOME: workspaceHome, ALIGN_SUPERVISION_HOME: lay.home };
  const wakeEnabled = opts.privateSocket ? opts.enableWake === true : opts.wake !== undefined || env.ALIGN_WAKE === "1";
  const wake = !wakeEnabled ? null : opts.wake === undefined ? realWakeDeps(opts.privateSocket ? wakeEnv : env) : opts.wake;
  // Prices and model tiers both come from <home>/prices.json. Tiers decide what the resources job counts as frontier
  // spend from a temp folder, so they are loaded here and again whenever the prices job sees the file change.
  const loadPrices = (prev?: OverrideState): OverrideState => {
    const next = loadPriceOverrides(db, lay.prices, prev);
    if (next !== prev) {
      const tiers = loadTierOverrides(lay.prices);
      // Agents can write prices.json: each line is control-free and short (plainConfigText), so the log cannot be flooded
      // or carry terminal escape sequences.
      for (const e of tiers.errors) process.stderr.write(`align-d: ${lay.prices}: ${plainConfigText(e)} (ignored)\n`);
    }
    return next;
  };
  // D33: the key is pinned and the lock rows are snapshotted before anything reads a proof, so every reader, the guard
  // included, uses the pinned verifier from the first hook on.
  const accepts = (key: Enrollment) => keyAccepted(key, platform, env);
  const baseVerifier: ClosableProofVerifier = v3ProofVerifier(lay.home, { accepts });
  const lockWatch = startLockWatch({ db, home: lay.home, base: baseVerifier, accepts });
  // Mission Control: a button press on a phone is proved with a key that lives only in this process (remote/tokens.ts).
  // align-d's verifier accepts those proofs next to the pinned approval key, so the one path that loosens a lock
  // (engine/relax.ts) and every reader of an approval see the same verifier. The lock watch keeps the pinned one for
  // its compare, and lists Mission Passes in the lock mirror with this one, as every other mirror write here does.
  const mcPorts = opts.missionControl || null;
  const tokenKey = mcPorts ? newTokenKey((typeof mcPorts === "function" ? undefined : mcPorts.randomBytes) ?? randomBytes) : null;
  const verifier: ProofVerifier = tokenKey ? anyVerifier(lockWatch.verifier, remoteVerifier(tokenKey)) : lockWatch.verifier;
  lockWatch.useMirrorVerifier(verifier);
  // Mission mode holds only while its proof verifies against the pinned key; every reader of missionEnabled in this
  // process (missionOn, the MCP listing) goes through this check.
  setMissionModeCheck(lay.home, missionModeCheck(db, lay.home, verifier, (line) => process.stderr.write(`${line}\n`)));
  const missionOn = (now: number = Date.now()): boolean => missionEnabled(lay.home, now);
  // Mission Control is opt-in: its worker, the leases it keeps on cloud machines and its resource checks run only while
  // the person's signed switch is on.
  const switchedOn = (now: number = Date.now()): boolean => (opts.missionControlOn ?? missionOn)(now);
  const mcOn = (now: number = Date.now()): boolean => mcPorts !== null && switchedOn(now);
  setLeaseGate(db, mcOn);
  // Background async work in flight; close() waits for it so nothing touches the database after it is closed. Set up
  // before the server exists, so a request that comes in while start-up still awaits finds both.
  let stopped = false;
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };
  const guardrails = !!opts.privateSocket && !!opts.guardrails;
  const steering = !!opts.privateSocket && !!opts.steering;
  const ctx: DaemonContext = {
    db, layout: lay, startedAt: Date.now(), manifests: loaded.manifests, manifestErrors: loaded.errors, tailer: null, prices: loadPrices(), wake,
    maintenance: { fold_started: null, retention: null, vacuum: null },
    missionOn,
    missionOff: (now = Date.now()) => missionOffText(lay.home, now) ?? (opts.privateSocket && !mcPorts && missionOn(now) ? missionKeptOffText(ctx.ui?.installed === true) : null),
    handoff: new HandoffDelivery({ enabled: () => missionOn(Date.now()) }),
    verifier,
    lockWatch,
    missionControl: null,
    remoteUrls: new DaemonRemoteUrlRegistry(env),
    ui: null,
    service: { guardrails, steering, wake: wake !== null },
    platform,
    track,
  };
  // The mission guard and the mission tools read proofs with align-d's verifier (B4.2), and the hook clients' offline
  // copy of the locks starts from the ledger as it is now.
  setGuardVerifier(verifier);
  setBreakerMessages(!opts.privateSocket || steering);
  writeLockMirror(db, lay.home, verifier, Date.now());
  // The stop hooks wait for the Proof Gate only while some mission has a check command (lock-refusal.ts PROOF_GATE_FLAG).
  syncProofGateFlag(db, lay.home);
  const mcpToken = opts.privateSocket ? null : (opts.mcpToken ?? env.ALIGN_MCP_TOKEN?.trim() ?? null) || null;
  const wakeHome = opts.privateSocket && wake ? workspaceHome : null;
  const delivery = steeringDeliveryFor(!!opts.privateSocket, steering, wakeHome);
  // The /wake route's checks (workspace stop or hold, local pause, waiting for input), for every other push align-d makes.
  const gate: WakeGate = (target) => wakeBlock(ctx, workspaceHome, target);
  const table = [...routeTable(!!opts.privateSocket, guardrails, steering, wakeHome, mcpToken, delivery, gate)];
  // Mission Control's /ui routes (PLAN PR 6 task 13): on the private endpoint only, never on the TCP test daemon (its
  // loopback guard checks no Origin), and after /hook so the hook route is matched as before. The module loads only here.
  const uiOpts = opts.privateSocket && opts.ui !== false ? (opts.ui ?? {}) : null;
  if (uiOpts) {
    const [{ createUiRuntime, handleUi }, { daemonConfirmPort }, { installedService }] = await Promise.all([import("./ui/routes.ts"), import("./ui/confirm.ts"), import("./install/unified.ts")]);
    // Messages a loosening queued (a call that ended, an approved send) are pushed the way /wake pushes them.
    const wakeMessages = (ids: readonly string[], now: number): void => {
      const w = ctx.wake;
      if (!w || stopped) return;
      for (const id of ids) {
        const m = db.prepare("SELECT * FROM mailbox_messages WHERE message_id = ?").get(id) as MessageRow | undefined;
        if (!m || (delivery && !delivery.beginWake(m, now))) continue;
        void track(pushMessage(db, m, w, now, gate).finally(() => delivery?.endWake(m.message_id))).catch(() => {});
      }
    };
    ctx.ui = createUiRuntime({
      confirm: uiOpts.confirm ?? daemonConfirmPort(ctx, platform, { env }),
      home: lay.home,
      perms,
      userHome: env.HOME || os.homedir(),
      packetHome: packetHome(env),
      workspaceEnv: wakeEnv,
      installed: installedService(lay.home, platform)?.atLogin === true,
      wakeMessages,
      ...(uiOpts.idleMs !== undefined ? { idleMs: uiOpts.idleMs } : {}),
      ...(uiOpts.codeTtlMs !== undefined ? { codeTtlMs: uiOpts.codeTtlMs } : {}),
      ...(uiOpts.random ? { random: uiOpts.random } : {}),
      ...(uiOpts.now ? { now: uiOpts.now } : {}),
    });
    const ui: Handler = (req, res, url, c) => handleUi(req, res, url, c, "socket");
    table.splice(table.findIndex(([prefix]) => prefix === "/hook") + 1, 0, ["/ui", ui]);
  }
  const routes = new Map([...table, ...(opts.routes ?? new Map())]);
  if (opts.privateSocket) {
    routes.set("/questions", questionRoute(steering));
    routes.delete("/proxy");
    routes.delete("/v1/traces");
    // Private-socket-only Remote Control URL registry routes: URLs live strictly in process RAM (ctx.remoteUrls)
    // and are never persisted to SQLite (only launches.remote_url_expires_at is updated when launch_id is supplied).
    const remoteControlRoute: Handler = async (req, res, url) => {
      if (url.pathname !== "/remote-control/register" && url.pathname !== "/remote-control/revoke") {
        return sendJson(res, 404, { error: "not found" });
      }
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      const raw = await readBody(req);
      let body: Record<string, unknown>;
      try {
        const parsed = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return sendJson(res, 400, { error: "request body must be a JSON object" });
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "invalid JSON body" });
      }
      if (url.pathname === "/remote-control/revoke") {
        const launchId = typeof body.launch_id === "string" ? body.launch_id.trim() : "";
        const missionId = typeof body.mission_id === "string" ? body.mission_id.trim() : "";
        if (!launchId && !missionId) {
          return sendJson(res, 400, { error: "launch_id or mission_id is required" });
        }
        let removed = 0;
        if (launchId && ctx.remoteUrls.revoke(launchId)) removed += 1;
        if (missionId) removed += ctx.remoteUrls.revokeMission(missionId);
        return sendJson(res, 200, { ok: true, removed });
      }
      // POST /remote-control/register
      const missionId = typeof body.mission_id === "string" ? body.mission_id.trim() : "";
      if (!MISSION_ID.test(missionId)) {
        return sendJson(res, 400, { error: "valid mission_id is required" });
      }
      const explicitLaunchId = typeof body.launch_id === "string" ? body.launch_id.trim() : "";
      if (body.launch_id !== undefined && body.launch_id !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(explicitLaunchId)) {
        return sendJson(res, 400, { error: "invalid launch_id" });
      }
      const harness = typeof body.harness === "string" && body.harness.trim() ? body.harness.trim() : null;
      const sessionId = typeof body.session_id === "string" && body.session_id.trim() ? body.session_id.trim() : null;
      const ttlMs = body.ttl_ms === undefined || body.ttl_ms === null ? undefined : Number(body.ttl_ms);
      const validated = validateRemoteControlUrl(body.url, { harness, env });
      if (!validated.ok) {
        return sendJson(res, 400, { error: validated.reason });
      }
      const launchId = explicitLaunchId || `mem_${randomBytes(8).toString("hex")}`;
      try {
        const entry = ctx.remoteUrls.register(
          {
            launch_id: launchId,
            mission_id: missionId,
            session_id: sessionId,
            harness: validated.harness,
            url: validated.url,
            ...(ttlMs !== undefined ? { ttl_ms: ttlMs } : {}),
            env,
            db: explicitLaunchId ? ctx.db : null,
          },
          Date.now(),
        );
        return sendJson(res, 200, {
          ok: true,
          launch_id: entry.launch_id,
          mission_id: entry.mission_id,
          harness: entry.harness,
          expires_at: entry.expires_at,
        });
      } catch (err) {
        if (err instanceof RemoteControlError) return sendJson(res, 400, { error: err.message });
        throw err;
      }
    };
    routes.set("/remote-control", remoteControlRoute);
  }
  // POST /step-look: the step guard's second look (step-guard/look-service.ts), asked by a hook while the person has it
  // on. Private socket only. While `align on` is not set up in this home it loads nothing.
  const stepLook: Handler = async (req, res) => {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
    const { question } = JSON.parse((await readBody(req)).toString("utf8")) as { question?: unknown };
    if (typeof question !== "string") return sendJson(res, 400, { error: "no question" });
    if (!lookOn(lay.home)) return sendJson(res, 200, { failed: "off" });
    if (!v3EnabledAt(lay.home)) return sendJson(res, 200, { failed: "align_off" });
    const [{ v3Runtime }, { askLook }] = await Promise.all([import("./v3/tools.ts"), import("./step-guard/look-service.ts")]);
    return sendJson(res, 200, await askLook(v3Runtime(lay.home), lay.home, question));
  };
  if (opts.privateSocket) routes.set("/step-look", stepLook);
  // POST /remote/test: post a test card on the remote transport. Private socket only (the person's own programs), one
  // posted card a minute and one call at a time. Only a card that was posted counts toward the minute: a call that
  // posted nothing (Slack not connected yet, settings not read yet) can be made again at once. Nothing else under
  // /remote is served: a decision never comes in over HTTP.
  if (opts.privateSocket && mcPorts) {
    let lastTest: number | null = null;
    let testing = false;
    const remoteTest: Handler = async (req, res, url) => {
      if (url.pathname !== "/remote/test") return sendJson(res, 404, { error: "not found" });
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      await readBody(req);
      const mc = ctx.missionControl;
      if (!mc) return sendJson(res, 503, { error: mcOn() ? "Mission Control is not running." : MISSION_OFF_TEXT });
      const now = Date.now();
      if (testing || (lastTest !== null && now >= lastTest && now - lastTest < REMOTE_TEST_SPACING_MS)) return sendJson(res, 429, { error: testing ? REMOTE_TEST_BUSY_TEXT : REMOTE_TEST_TOO_SOON_TEXT });
      testing = true;
      try {
        const answer = await track(mc.remoteTest(now));
        if (answer.ok) lastTest = now;
        return sendJson(res, 200, answer);
      } finally {
        testing = false;
      }
    };
    routes.set("/remote/test", remoteTest);
  }

  let ingress: Awaited<ReturnType<typeof listenIngress>> | null = null;
  const server = http.createServer(async (req, res) => {
    try {
      if (stopped) return sendJson(res, 503, { error: "Supervisor is stopping." });
      if (opts.privateSocket) {
        if (req.headers.origin !== undefined) return sendJson(res, 403, { error: "browser origin not allowed" });
      } else if (!isLoopback(req)) return sendJson(res, 403, { error: "loopback only" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        return sendJson(res, 200, {
          ok: true, version: VERSION, pid: process.pid, journal_mode: journalMode(db), uptime_s: Math.round((Date.now() - ctx.startedAt) / 1000),
          ...(opts.privateSocket ? { guardrails, steering } : {}),
          // Whether the browser listener is open and its port: never its token or a launch code.
          ...(ctx.ui ? { ui: { listening: ctx.ui.listener !== null, port: ctx.ui.listener?.port ?? null } } : {}),
          ...(ingress ? { ingress: { ...opts.ingress, port: ingress.port } } : {}),
          adapters: [...ctx.manifests.keys()], adapter_errors: ctx.manifestErrors, tailer: ctx.tailer ? ctx.tailer.stats : null,
          prices: { file: ctx.prices.file, loaded: ctx.prices.loaded, version: ctx.prices.version, models: ctx.prices.models, errors: ctx.prices.errors, repriced: ctx.prices.repriced },
          // Which wake CLIs align-d itself can run, from its own PATH (null when active push is off).
          wake: ctx.wake ? { claude: findOnPath("claude", ctx.wake.env.PATH), codex: findOnPath("codex", ctx.wake.env.PATH) } : null,
          maintenance: ctx.maintenance,
          // What is wrong with the ledger file, in words for a person; null while Align can read and write it.
          ledger: ledgerTrouble(db, lay.db),
          // Counts and states of the Mission Control worker, never a token, an id or a path; null when it is off.
          mission_control: ctx.missionControl ? ctx.missionControl.health() : null,
          // Why no notice goes out, in words for a person; null while they do, and where Mission Control never was on.
          mission_off: ctx.missionOff(),
        });
      }
      for (const [prefix, handler] of routes) {
        if (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) {
          const result = handler(req, res, url, ctx);
          if (prefix === "/wake") return await track(Promise.resolve(result));
          return await result;
        }
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      const fault = noteLedgerFault(db, err);
      if (!res.headersSent) sendJson(res, status, { error: fault ? ledgerFaultText(fault, lay.db) : status === 500 ? "internal error" : (err as Error).message });
      else res.end();
    }
  });

  const port = opts.port ?? (Number(env.ALIGN_PORT) || DEFAULT_PORT);
  let adapterServer: http.Server | null = null;
  try {
    if (opts.privateSocket) await listenIpc(server, endpoint, platform);
    else {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    }
    if (guardrails) writeBlockRecord(db, lay.home);
    else if (opts.privateSocket) removeBlockRecord(lay.home);
    // This align-d owns the endpoint now, so launch files left by an earlier one (a crash, a stop while a code was
    // live) are no one's: remove them (D43).
    if (ctx.ui) (await import("./ui/server.ts")).sweepLaunchFiles(lay.home);
    if (bridge) adapterServer = await listenAdapterBridge(db, lay.home, bridge, ingestNoteOf(ctx));
    if (opts.privateSocket && opts.ingress && (opts.ingress.proxy || opts.ingress.otlp)) ingress = await listenIngress(db, lay.home, opts.ingress, env);
  } catch (error) {
    if (adapterServer) {
      adapterServer.closeAllConnections();
      await new Promise<void>((resolve) => adapterServer!.close(() => resolve()));
    }
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    lockWatch.stop();
    setMissionModeCheck(lay.home, null);
    db.close();
    if (guardVerifier() === verifier) setGuardVerifier(null);
    baseVerifier.close();
    throw error;
  }
  const bound = opts.privateSocket ? 0 : (server.address() as net.AddressInfo).port;
  fs.writeFileSync(lay.pidFile, `${process.pid}\n`, { mode: 0o600 });
  lockFile(lay.pidFile, platform);
  const timers: NodeJS.Timeout[] = [];
  if (lockWatch.timer) timers.push(lockWatch.timer);
  // Live v3, when `align v3 on` turned it on for this home: recover interrupted work, keep one sealed container
  // ready and poll for requests from other people. A home where v3 was set up and then turned off still gets its
  // retention sweep, so a restart after `align v3 off` never keeps stored bytes past their time. With v3 never set up
  // this loads nothing: it only looks for the switch file every 30 seconds, so `align v3 on` takes effect without
  // restarting the daemon.
  let v3Started = false;
  if (opts.privateSocket) {
    const startV3 = (): boolean => {
      const setUp = process.env.ALIGN_V3 !== "0" && fs.existsSync(path.join(lay.home, "v3", "state.db"));
      if (!v3EnabledAt(lay.home) && !setUp) return false;
      v3Started = true;
      void import("./v3/tools.ts").then((m) => m.startV3Runtime(lay.home)).catch(() => {});
      return true;
    };
    if (!startV3()) {
      const watch = setInterval(() => { if (startV3()) clearInterval(watch); }, 30_000);
      watch.unref?.();
      timers.push(watch);
    }
  }

  const closers: (() => void)[] = [];
  const slow = (name: string, started: number) => {
    const ms = performance.now() - started;
    if (ms > 500) process.stderr.write(`align-d: ${new Date().toISOString()} slow ${name}: ${Math.round(ms)} ms\n`);
  };
  const every = (ms: number, fn: () => void, name = "task") => {
    const t = setInterval(() => {
      const t0 = performance.now();
      try {
        fn();
      } catch (err) {
        noteLedgerFault(db, err);
        process.stderr.write(`align-d: background task failed: ${(err as Error).message}\n`);
      }
      slow(name, t0);
    }, ms);
    t.unref();
    timers.push(t);
  };
  const startedAt = Date.now();
  const readsLogs = opts.workers ?? env.ALIGN_WORKERS !== "0";
  (readsLogs ? noteServiceStart : noteServiceSeen)(db, startedAt);
  every(opts.sweepMs ?? 30_000, () => {
    noteServiceSeen(db, Date.now());
    sweep(db);
  }, "sweep");
  every(opts.sweepMs ?? 30_000, () => takeMissed(db, lay.home, Date.now(), ctx.tailer?.readTo ?? null, (id) => ctx.tailer?.readsAll(id) ?? false), "missed calls");
  if (guardrails) every(opts.sweepMs ?? 30_000, () => writeBlockRecord(db, lay.home), "block record");
  // Fold call pairs stored by earlier versions: one 15 ms slice every 250 ms until done (a few percent of one core).
  const fold = { done: false, folded: 0, cursor: 0, end: 0, max_slice_ms: 0 };
  const foldTimer = setInterval(() => {
    if (stopped) return;
    try {
      const r = foldBackfillSlice(db, 15);
      Object.assign(fold, { done: r.done, cursor: r.cursor, end: r.end, folded: fold.folded + r.folded, max_slice_ms: Math.max(fold.max_slice_ms, Math.round(r.ms)) });
      if (r.end) ctx.maintenance.fold_started = fold;
      if (r.ms > 500) process.stderr.write(`align-d: ${new Date().toISOString()} slow fold slice: ${Math.round(r.ms)} ms\n`);
      if (r.done) {
        clearInterval(foldTimer);
        if (r.end) process.stderr.write(`align-d: ${new Date().toISOString()} folded ${fold.folded} started rows into their terminal rows\n`);
      }
    } catch (err) {
      process.stderr.write(`align-d: fold backfill failed: ${(err as Error).message}\n`);
      clearInterval(foldTimer);
    }
  }, opts.foldMs ?? 250);
  foldTimer.unref();
  timers.push(foldTimer);
  // Raw-event retention (<ALIGN_HOME>/retention.json): 15 ms slices, every 250 ms while there is a backlog, else once a
  // minute. The policy file is re-read each minute. Once retention is caught up, the same tick returns freed pages to
  // the file system (incremental vacuum) in 15 ms slices.
  const retentionFile = path.join(lay.home, "retention.json");
  let policy = loadPolicy(retentionFile);
  let policyAt = Date.now();
  const rst: RetentionState = newRetentionState();
  const vac = { incremental: false, free_mb: 0, returned_mb: 0, max_slice_ms: 0 };
  const retentionTick = () => {
    if (stopped) return;
    let backlog = false;
    let vacuuming = false;
    // The one-time fold runs first, so retention never deletes a started row the fold still needs.
    const folding = ctx.maintenance.fold_started != null && !fold.done;
    try {
      if (Date.now() - policyAt > 60_000) (policy = loadPolicy(retentionFile)), (policyAt = Date.now());
      const r = folding ? { more: true, ms: 0 } : retentionSlice(db, policy.policy, rst, Date.now(), 15);
      backlog = r.more;
      if (r.ms > 500) process.stderr.write(`align-d: ${new Date().toISOString()} slow retention slice: ${Math.round(r.ms)} ms\n`);
      if (!folding && !backlog) {
        const v = vacuumSlice(db, 15);
        const mb = (pages: number) => Math.round((pages * v.page_size) / 1e5) / 10;
        Object.assign(vac, { incremental: v.incremental, free_mb: mb(v.free_pages), returned_mb: Math.round((vac.returned_mb + mb(v.freed_pages)) * 10) / 10, max_slice_ms: Math.max(vac.max_slice_ms, Math.round(v.ms)) });
        ctx.maintenance.vacuum = vac;
        vacuuming = v.freed_pages > 0 && v.free_pages > KEEP_FREE_PAGES;
        if (v.ms > 500) process.stderr.write(`align-d: ${new Date().toISOString()} slow vacuum slice: ${Math.round(v.ms)} ms\n`);
      }
    } catch (err) {
      process.stderr.write(`align-d: storage maintenance failed: ${(err as Error).message}\n`);
    }
    ctx.maintenance.retention = { ...policy.policy, error: policy.error, expired: rst.expired, max_slice_ms: rst.max_slice_ms, last_run_at: rst.last_run_at ? new Date(rst.last_run_at).toISOString() : null, backlog };
    const t = setTimeout(retentionTick, folding ? 5_000 : backlog || vacuuming ? 250 : 60_000);
    t.unref();
    retentionTimer.t = t;
  };
  const retentionTimer: { t: NodeJS.Timeout | null } = { t: setTimeout(retentionTick, opts.retentionDelayMs ?? 5_000) };
  retentionTimer.t!.unref();
  closers.push(() => retentionTimer.t && clearTimeout(retentionTimer.t));
  every(10 * 60_000, () => db.exec("PRAGMA optimize;"), "optimize");
  // Live Claude sessions silent for 15 minutes: ask `claude agents` whether they are still mid-turn (a wedged turn
  // has no open call to stall on). Only with active push on, and only when such a session exists.
  if (ctx.wake) {
    let probing = false;
    every(opts.probeMs ?? 120_000, () => {
      if (probing || stopped || !ctx.wake) return;
      probing = true;
      track(probeQuietSessions(db, ctx.wake, Date.now()))
        .catch((err) => process.stderr.write(`align-d: busy probe failed: ${(err as Error).message}\n`))
        .finally(() => (probing = false));
    }, "busy probe");
  }
  // Blocked Claude Code sessions: a background job that ends its turn asking for a decision opens no escalation, so
  // ask `claude agents` which sessions are blocked and keep agent_blocked current for the brief. On by default (it
  // only reads; no message is sent and nothing leaves this computer); ALIGN_BLOCKED_PROBE=0 turns it off.
  if (opts.blockedProbe ?? env.ALIGN_BLOCKED_PROBE !== "0") {
    const deps = opts.blockedProbeDeps ?? ctx.wake ?? realWakeDeps(env);
    const claudeDir = { ...defaultRoots(env), ...(opts.roots ?? {}) }.claudeDir;
    let probing = false;
    const probe = () => {
      if (probing || stopped) return;
      probing = true;
      track(probeBlockedSessions(db, deps, Date.now(), claudeDir))
        .catch((err) => process.stderr.write(`align-d: blocked probe failed: ${(err as Error).message}\n`))
        .finally(() => (probing = false));
    };
    const first = setTimeout(probe, opts.blockedProbeDelayMs ?? 10_000);
    first.unref();
    closers.push(() => clearTimeout(first));
    every(opts.blockedProbeMs ?? 120_000, probe, "blocked probe");
  }
  every(opts.pricesMs ?? 30_000, () => (ctx.prices = loadPrices(ctx.prices)), "prices");
  if (readsLogs) {
    const roots = { ...defaultRoots(env), ...(opts.roots ?? {}) };
    ctx.tailer = new Tailer(db, { ...roots, manifests: ctx.manifests }, { ...opts.tailer, log: (line) => process.stderr.write(`align-d: ${new Date().toISOString()} ${line}\n`) });
    // Time-budgeted tailing: at most ~150 ms of work per tick so hooks are answered promptly during a catch-up; while
    // data remains the next tick follows 25 ms later, otherwise after tailMs.
    let linesAtOptimize = 0;
    let unread = true;
    const tick = async () => {
      if (stopped) return;
      let more = false;
      try {
        const r = await track(ctx.tailer!.pollAsync(Date.now(), 150));
        if (stopped) return;
        more = r.more;
        // The first round may leave a line that waits for its hook. A log that cannot be read holds this up no longer than two minutes.
        if (unread && (ctx.tailer!.readTo > startedAt + HOOK_GRACE_MS || Date.now() > startedAt + 120_000)) {
          noteLogsRead(db);
          unread = false;
        }
        // Only a long synchronous slice could have delayed a hook; time spent yielding does not count.
        if (r.maxSliceMs > 500) process.stderr.write(`align-d: ${new Date().toISOString()} slow tailer slice: ${Math.round(r.maxSliceMs)} ms\n`);
        if (ctx.tailer!.stats.lines - linesAtOptimize > 50_000 || (!more && ctx.tailer!.stats.lines - linesAtOptimize > 5_000)) {
          const t1 = performance.now();
          db.exec("PRAGMA optimize;");
          slow("optimize after catch-up", t1);
          linesAtOptimize = ctx.tailer!.stats.lines;
        }
      } catch (err) {
        noteLedgerFault(db, err);
        process.stderr.write(`align-d: tailer pass failed: ${(err as Error).message}\n`);
      }
      // Unread data, or a cycle over the known files still unfinished: continue shortly. Otherwise idle until tailMs.
      const t = setTimeout(tick, more || ctx.tailer!.midCycle ? 25 : (opts.tailMs ?? 3000));
      t.unref();
      tailTimer.t = t;
    };
    const tailTimer: { t: NodeJS.Timeout | null } = { t: setTimeout(tick, 50) };
    tailTimer.t!.unref();
    closers.push(() => tailTimer.t && clearTimeout(tailTimer.t));
    const extraRules = () => [...ctx.manifests.values()].flatMap((m) => m.steering_files);
    every(15_000, () => watchOnce(db, extraRules()), "watcher");
    // Project classification: deterministic every pass; at most one external call per pass, inside the envelope.
    const ccfg = classifierConfig(env);
    let classifying = false;
    every(60_000, () => {
      if (classifying) return;
      classifying = true;
      track(classifyPass(db, ccfg, Date.now(), !opts.privateSocket))
        .catch((err) => process.stderr.write(`align-d: classifier pass failed: ${(err as Error).message}\n`))
        .finally(() => (classifying = false));
    }, "classifier");
    // Resources guard (spec 5.6): frontier spend from temp folders, free disk, and the cache scan when the disk is low.
    // Never inside a hook: a timer job with its own re-entry guard. A failure logs one line and the next run tries again.
    // No notification here (PR 5 reads the snapshots). close() aborts a scan in progress.
    const pa = platformAdapter({ env, homedir: () => env.HOME || os.homedir(), ...(opts.platform ?? {}) });
    const resourcesStop = new AbortController();
    closers.push(() => resourcesStop.abort());
    let resourcing = false;
    every(opts.resourcesMs ?? RESOURCES_INTERVAL_MS, () => {
      if (resourcing || stopped || !switchedOn()) return;
      resourcing = true;
      track(resourcesSnapshot(db, Date.now(), pa, { signal: resourcesStop.signal }).then((snap) => {
        if (!stopped) writeResourcesSnapshot(db, snap);
      }))
        .catch((err) => process.stderr.write(`align-d: resources check failed: ${(err as Error).message}\n`))
        .finally(() => (resourcing = false));
    }, "resources");
    // Mission Control loops (B13). Each is a timer job, never work inside a hook; a failure logs one line and the next
    // run tries again.
    // New Codex rollouts: the session row exists within about 2 s of the file, before the thread's first tool call.
    every(opts.codexDiscoverMs ?? CODEX_DISCOVER_MS, () => {
      if (!stopped) ctx.tailer?.discoverRecent(Date.now());
    }, "codex discovery");
    // Handoff packets: hooks only read a stored packet, so this rebuilds the stale ones (at most 4 and 30 ms a tick).
    // Only while mission mode is on: the hooks offer a packet only then (HandoffDelivery), and every other reader
    // (align_handoff, align mission handoff, a delegated task's work packet) rebuilds a stale one itself, so with
    // mission mode off align-d builds no packet nobody reads.
    every(opts.missionMs ?? MISSION_LOOP_MS, () => {
      const now = Date.now();
      if (!stopped && ctx.missionOn(now)) refreshPackets(db, now, { max: 4, budgetMs: 30, home: packetHome(env), verifier: ctx.verifier });
    }, "handoff refresh");
    // Workers started by an earlier align-d that are gone now (a crash, a reboot, a linux service restart) stop
    // counting as running, once, before the first tick. A renewed worker lock rewrites the mirror with ctx.verifier.
    reapSpawned(db, lay.home, Date.now(), (line) => process.stderr.write(`${line}\n`), undefined, ctx.verifier);
    // Dispatches: hand deferred tasks to a session that appeared, sync delivery states, link spawned workers, check
    // models and per-dispatch budgets (a budget pause writes its latch under this home), re-push. Once a minute it also
    // records workers that outlived an earlier align-d and have exited since (reap), so they stop holding a place.
    let dispatching = false;
    every(opts.missionMs ?? MISSION_LOOP_MS, () => {
      if (dispatching || stopped) return;
      dispatching = true;
      const now = Date.now();
      const deliver = peerDeliveryOn(!!opts.privateSocket, steering, ctx.missionOn(now));
      // Re-pushes settle on their own (track): a slow relay or `codex queue` never holds up the next tick.
      track(dispatchTick(db, { wake: ctx.wake, delivery, gate, deliver, home: packetHome(env), supervisionHome: lay.home, track, reap: true, verifier: ctx.verifier }, now))
        .catch((err) => process.stderr.write(`align-d: dispatch tick failed: ${(err as Error).message}\n`))
        .finally(() => (dispatching = false));
    }, "dispatch tick");
    // Sessions recorded before missions existed: 50 per slice, newest first. A slice can fill nothing while later
    // sessions still need a mission (a run of sessions that resolve to nothing), so the loop stops only once the
    // slices that filled nothing in a row cover every session still without one, plus one slice for the partial
    // slice at the end of the window.
    const BACKFILL_SLICE = 50;
    let emptySlices = 0;
    const backfillTimer = setInterval(() => {
      if (stopped) return;
      const t0 = performance.now();
      try {
        const now = Date.now();
        if (backfillMissionSlice(db, now, BACKFILL_SLICE) > 0) emptySlices = 0;
        else {
          emptySlices++;
          const left = (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE mission_id IS NULL AND last_active_at >= ?").get(now - BACKFILL_WINDOW_MS) as { n: number }).n;
          if (emptySlices * BACKFILL_SLICE >= left + BACKFILL_SLICE) clearInterval(backfillTimer);
        }
      } catch (err) {
        process.stderr.write(`align-d: mission backfill failed: ${(err as Error).message}\n`);
      }
      slow("mission backfill", t0);
    }, opts.backfillMs ?? 5_000);
    backfillTimer.unref();
    timers.push(backfillTimer);
    every(60_000, () => {
      const r = loadManifests(lay.adapters, env.HOME || os.homedir());
      ctx.manifests.clear();
      for (const [k, v] of r.manifests) ctx.manifests.set(k, v);
      ctx.manifestErrors = r.errors;
    });
  }
  // Mission Control (B13): the watchdog pass, the notification drain and the remote transports, on this daemon's
  // timers and in-flight list. The closer disconnects the transports; close() waits for that before it closes the ledger.
  // It follows the person's switch: looked at now and every 2 seconds, started when on and stopped when off.
  if (mcPorts && tokenKey) {
    let own: NodeJS.Timeout[] = [];
    const mcEvery: typeof every = (ms, fn, name) => {
      every(ms, fn, name);
      own.push(timers.at(-1)!);
    };
    const stopWorker = (last?: { title: string; body: string } | null): void => {
      const mc = ctx.missionControl;
      ctx.missionControl = null;
      for (const t of own) clearInterval(t);
      own = [];
      if (mc) void track(mc.close(last ?? undefined)).catch(() => {});
    };
    // An agent's shell turned it off while align-d was down, or stopped align-d before it saw that: nobody was told yet.
    const off = readMissionMode(lay.home);
    let untold = off?.by_agent === true && !switchedOn() && off.changed_at > Date.now() - NOTIFY_QUEUE_MAX_MS
      && !stmt(db, "SELECT 1 FROM notifications WHERE dedupe_key = 'mission:off' AND created_at >= ? LIMIT 1").get(off.changed_at);
    let busy = false;
    const follow = async (): Promise<void> => {
      if (busy || stopped || (mcOn() || untold) === (ctx.missionControl !== null)) return;
      if (ctx.missionControl) {
        const last = missionStoppedNotice(lay.home);
        keepMissionOff(lay.home);
        return stopWorker(last);
      }
      busy = true;
      try {
        const [{ startMissionControl }, ports] = await Promise.all([import("./workers/watchdog.ts"), typeof mcPorts === "function" ? mcPorts() : mcPorts]);
        // The switch may have gone off, or align-d may have stopped, while the module loaded.
        if (stopped || !(mcOn() || untold)) return;
        dropNoticesBefore(db, untold ? Date.now() : (readMissionMode(lay.home)?.changed_at ?? 0));
        untold = false;
        ctx.missionControl = startMissionControl({
          db, home: lay.home, wake: ctx.wake, steering: !opts.privateSocket || steering, verifier: { current: verifier }, key: tokenKey,
          every: mcEvery, track, isStopped: () => stopped, push: { gate, delivery }, remoteUrls: ctx.remoteUrls,
        }, ports);
      } finally {
        busy = false;
      }
    };
    await follow();
    // A worker started only for that notice sends it and stops here, before its first pass.
    await follow();
    every(opts.missionControlMs ?? MISSION_MODE_CACHE_MS, () => {
      void track(follow()).catch((err) => process.stderr.write(`align-d: Mission Control did not start: ${(err as Error).message}\n`));
    }, "mission switch");
    closers.push(() => stopWorker());
  }

  return {
    ctx,
    server,
    port: bound,
    ...(opts.privateSocket ? { socketPath: endpoint } : {}),
    ...(ingress ? { ingressPort: ingress.port } : {}),
    async close() {
      stopped = true;
      ctx.remoteUrls.clear();
      for (const t of timers) clearInterval(t);
      for (const c of closers) c();
      // /ui first (PLAN PR 6 task 13): the browser listener answers 503 from now on, and a confirmation still waiting
      // for the person ends now, so nothing it would loosen is written after this. Then the tracked work, then the
      // listener closes (below).
      if (ctx.ui) (await import("./ui/routes.ts")).stopUi(ctx.ui);
      // Sealed containers and the request poll of the live v3 path end with the daemon. If v3 was never loaded or on
      // while this daemon ran, this imports nothing.
      if (v3Started || v3EnabledAt(lay.home) || hasLoadedV3()) {
        try { (await import("./v3/tools.ts")).stopV3Runtime(); } catch { /* reported at the next start */ }
      }
      ctx.tailer?.stop();
      await Promise.allSettled([...inflight]);
      if (ctx.ui) {
        await ctx.ui.opening?.catch(() => null);
        await ctx.ui.listener?.close();
      }
      server.closeAllConnections?.();
      adapterServer?.closeAllConnections?.();
      if (adapterServer) await new Promise<void>((r) => adapterServer!.close(() => r()));
      ingress?.server.closeAllConnections();
      if (ingress) await new Promise<void>((r) => ingress!.server.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      lockWatch.stop();
      setMissionModeCheck(lay.home, null);
      noteServiceSeen(db, Date.now());
      db.close();
      if (guardVerifier() === verifier) setGuardVerifier(null);
      baseVerifier.close();
      try {
        if (fs.readFileSync(lay.pidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(lay.pidFile);
      } catch {
        // already gone
      }
    },
  };
}
