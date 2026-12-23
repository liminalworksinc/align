// `align v3 <command>`: the one switch for the live v3 path and the commands that go with it. Nothing here can
// approve a transfer: approval comes only from a signed decision made in the native window.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentMayRead } from "../../hooks/siblings.ts";
import { answerApproval, waitingApprovals } from "./approval-handoff.ts";
import { requestOptions } from "../endpoint.ts";
import { ipcEndpoint } from "../platform/ipc.ts";
import { ensurePrivateDir, writeFileAtomic, writeJsonAtomic } from "../../shared/fsx.ts";
import { realDir } from "../../shared/rules.ts";
import { recordSupervisionHome } from "./armed.ts";
import { dollars, repoFolder, usd } from "./ask.ts";
import {
  ANTHROPIC_DEFAULT_RETENTION,
  ANTHROPIC_HOST,
  ANTHROPIC_MODEL_PREFERENCE,
  ANTHROPIC_PATH,
  MODEL_PREFERENCE,
  OPENAI_DEFAULT_RETENTION,
  OPENAI_HOST,
  OPENAI_PATH,
  enabledMarker,
  loadV3Config,
  pricesFor,
  providerKeyPath,
  readProviderKey,
  v3EnabledAt,
  v3Home,
} from "./config.ts";
import { undoLast } from "./land.ts";
import {
  KEY_SHAPE,
  createProvider,
  destinationAudience,
  providerDisplayName,
  validateCustomEndpoint,
} from "./provider.ts";
import type { ReviewProvider } from "./provider.ts";
import { listTransfers, recordTransfer, summarizeTransfers, transferBytes, updateTransferOutcome } from "./receipts.ts";
import { beginOff, draftTargetFor, finishOff, openPairedRelay, pairing, readRelayEnding, readRelayLink, removeRelayLink, writeRelayLink } from "./relay-host.ts";
import type { OffOutcome } from "./relay-host.ts";
import { ALL_ACTIONS } from "./relay-client.ts";
import type { RelayWire } from "./relay-client.ts";
import {
  approve, decline, directory, draftAgain, endRulesEverywhere, endServerRules, forgetPersonHere, inbox, inboxPage, outbox, personArg, personRules,
  relayStatus, requestHere, resolvePerson, revokePerson, serverRules, setDraftBranch, setDraftRepo, settleDenials, settleRules, syncPause, turnOn, withdraw,
} from "./relay.ts";
import type { Named, PersonRuleView, Relay } from "./relay.ts";
import { sanitizeDetail } from "./tty-helper.ts";
import { directTransport } from "./transport.ts";
import { currentEnrollment, enroll, listRules, requestDecision, revokeRules } from "./rules.ts";
import { Runner, hostIsLocal, loadRunnerConfig } from "./runner.ts";
import { createRuntime, helperBinaryPath, pause, pauseMarker, pausedSince, resume } from "./runtime.ts";
import type { V3Runtime } from "./runtime.ts";
import { buildShareCardFromDb } from "./share-card.ts";
import { repoIdentity } from "./snapshot.ts";
import { actualUsageMicros, dailyLimitMicros, dayKey, setDailyLimit, spentMicros, standingLimitMicros } from "./spend.ts";
import { bumpPolicyRev } from "./store.ts";
import { lastWindow } from "./window-time.ts";
import type { LastWindow } from "./window-time.ts";
import { executionTierLabel, limitScope, resumeScope, resumeStatement, standingLimitStatement, turnOnScope, turnOnStatement, unseenNote } from "./statement.ts";
import { V3Refusal } from "./types.ts";
import type { Destination, ExecutionTier, HelperPort, ProviderKind, RefusalCode, RepoRuleBinding, RuleRecord, SignedDecision, Transport, V3Config } from "./types.ts";

export const V3_USAGE = `usage: align <command>   (legacy alias: align v3 <command>)

  on [--provider openai|anthropic|openai-compatible] [--model <id>]
     [--base-url <url>] [--allow-lan] [--key-file <path>]
     [--no-docker] [--docker] [--skip-image] [--no-requests]
                     turn Align on in <10s (Tier 1 instant mode works without Docker):
                     approval key, provider key, model, and teammate requests when signed in.
                     Asks you once, in a window or in your terminal
  sandbox setup      pull the digest-pinned sealed container image to enable Tier 2
                     test_command execution (requires Docker, Colima, OrbStack or Rancher)
  sandbox status     show active sandbox tier (patch_worktree vs sealed_container)
  off [--forget-keys]
                     turn Align off: end every saved permission, also the ones you gave people in
                     the browser, cancel every open approval and stop every container
  v3 status [--json] provider, model, sandbox tier, limits, spending today, permissions and hook
  pause              stop new requests, running work and containers at once
  resume             allow new requests again. Asks you in a window or in your terminal
  sent [--since <hours>h|<days>d] [--conversation <id>] [--json]
                     what was sent off this machine (alias: receipt)
  sent --show <sha256>
                     print the exact bytes of one transfer
  sent --share-card [sha256] [--branch [name]]
                     print a copy-ready, zero-code Markdown PR safety receipt
  undo [--cwd <dir>] reverse the newest change Align applied in a repository. Run it again for the
                     one before it
  permissions [--json]
                     list saved permissions for repositories and people, also the ones you gave
                     people in the browser
  permissions remove <repository folder|name or email> | --person <name or email> | --all
                     end a saved permission for one repository or person, or all of them (alias: revoke)
  inbox [<id>] [--json]
                     requests people sent you, the ones you sent, and who you said yes to. With
                     an id, print the text of that request, in your own terminal
  approve [<id>]     answer one approval that is waiting for you. A request a person sent you
                     (ho_...) shows its approval here. One a coding app is waiting for on Linux
                     or over SSH (ap_...) is shown and signed in this terminal. Without an id,
                     list the ones waiting for this terminal
  decline <request id> | withdraw <request id>
                     say no to a request you received, or take back a request or a link you sent
  drafts <name or email> on [--repo <folder>] | off
                     let change requests from one person be drafted on a new branch without
                     touching your working files, in a folder shared with their workspace.
                     --repo says which one, when you share more than one
  limit <dollars>    set the daily spending limit
`;

export interface V3CliDeps {
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
  readonly now?: () => number;
  /** Tests inject these. Production uses the Swift helper and the pinned HTTPS transport. */
  readonly helper?: HelperPort;
  readonly transport?: Transport;
  /**
   * Tests inject this to see which key the check in `align on` sends with. Production builds the pinned HTTPS
   * transport around the same key reader.
   */
  readonly checkTransport?: (readKey: () => string | null) => Transport;
  /** Asks for the provider key once, without showing it. Null when there is nobody to ask. */
  readonly readSecret?: (question: string) => Promise<string | null>;
  /** The running daemon's health answer, or null when it is not running. */
  readonly health?: () => Promise<{ readonly guardrails?: boolean } | null>;
  /** The paired agent's Align home, where this Mac's sign-in to an Align server lives. Null when there is none. */
  readonly workspaceHome?: string | null;
  /** Tests inject this. Production reaches the Align server this Mac is signed in to. */
  readonly relayWire?: RelayWire;
  /** Whether a person is at an interactive terminal (never an agent shell). Defaults from TTY + agent shell check. */
  readonly personPresent?: boolean;
}

/** A command that cannot go on: what happened, the one next step, and the exit code. */
export class Stop extends Error {
  readonly next: string;
  readonly exit: number;
  constructor(message: string, next: string, exit = 1) {
    super(message);
    this.next = next;
    this.exit = exit;
  }
}
const when = (ts: number): string => new Date(ts).toISOString().replace(/\.\d+Z$/, "Z");

function flagValue(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Stop(`${name} needs a value.`, "Run `align help`.", 2);
  args.splice(at, 2);
  return value;
}
function flag(args: string[], name: string): boolean {
  const at = args.indexOf(name);
  if (at < 0) return false;
  args.splice(at, 1);
  return true;
}
function optionalFlagValue(args: string[], name: string): { present: boolean; value?: string } {
  const eqPrefix = `${name}=`;
  const eqAt = args.findIndex(a => a.startsWith(eqPrefix));
  if (eqAt >= 0) {
    const value = args[eqAt]!.slice(eqPrefix.length);
    args.splice(eqAt, 1);
    return { present: true, value };
  }
  const at = args.indexOf(name);
  if (at < 0) return { present: false };
  const next = args[at + 1];
  if (next !== undefined && !next.startsWith("-")) {
    args.splice(at, 2);
    return { present: true, value: next };
  }
  args.splice(at, 1);
  return { present: true };
}
function noMore(args: string[]): void {
  if (args.length) throw new Stop(`Unexpected argument: ${args[0]}`, "Run `align help`.", 2);
}

export function isPersonPresent(env: NodeJS.ProcessEnv, deps: V3CliDeps): boolean {
  if (deps.personPresent !== undefined) return deps.personPresent;
  // Tests that inject a software helper run without a TTY unless they explicitly pass personPresent.
  if (deps.helper !== undefined) return true;
  return !agentMayRead(!!process.stdout.isTTY && !!process.stdin.isTTY, env);
}
export function requirePerson(what: string, env: NodeJS.ProcessEnv, deps: V3CliDeps): void {
  if (!isPersonPresent(env, deps)) {
    throw new Stop(`${what} can only be run by a person in their own terminal.`, "Run this command yourself in a terminal; an agent can't run it.", 1);
  }
}

/** Write a secret so that it is never readable by another user, not even for a moment. */
function writeSecret(file: string, value: string): void {
  ensurePrivateDir(path.dirname(file));
  writeFileAtomic(file, `${value}\n`, 0o600);
}

export function promptSecret(question: string): Promise<string | null> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return Promise.resolve(null);
  return new Promise(resolve => {
    process.stderr.write(question);
    let value = "";
    const finish = (answer: string | null): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      resolve(answer && answer.trim() ? answer.trim() : null);
    };
    const onData = (chunk: Buffer): void => {
      for (const c of chunk.toString("utf8")) {
        if (c === "\r" || c === "\n" || c === "\u0004") return finish(value);
        if (c === "\u0003") return finish(null);
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

function daemonHealth(alignHomeDir: string): Promise<{ readonly guardrails?: boolean } | null> {
  return new Promise(resolve => {
    // The socket on macOS and Linux, the salted pipe on Windows (requestOptions runs the D40 proof there).
    const req = http.request({ ...requestOptions(ipcEndpoint(alignHomeDir)), path: "/health", method: "GET", timeout: 1500 }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(text) as { guardrails?: boolean } : null); } catch { resolve(null); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

export interface Io { readonly out: (text: string) => void; readonly err: (text: string) => void }

function openRuntime(env: NodeJS.ProcessEnv, deps: V3CliDeps): V3Runtime {
  // Never `recover`: a command must not end the daemon's work in progress.
  return createRuntime({ env, now: deps.now, helper: deps.helper, transport: deps.transport, notify: () => {} });
}
function existing(env: NodeJS.ProcessEnv, deps: V3CliDeps): V3Runtime {
  if (!fs.existsSync(path.join(v3Home(env), "state.db"))) throw new Stop("Align has not been turned on here.", "Run `align on`.");
  return openRuntime(env, deps);
}

type OnePerson = { readonly workspace: string; readonly person: string };
/** Everyone this computer has a permission for. Read before its rules end, so the server can still be told about each. */
function peopleHere(relay: Relay): OnePerson[] {
  return [...new Map(personRules(relay).map(r => [`${r.workspace_id}\0${r.person_id}`, { workspace: r.workspace_id, person: r.person_id }])).values()];
}

/**
 * End every permission for a person on the Align server too, wherever it was given: here, in the browser or on another
 * computer. Returns how many this computer did not have, and the workspaces where the server did not confirm it.
 */
async function endPeopleOnServer(relay: Relay, people: readonly OnePerson[]): Promise<{ ended: number; open: Named[] }> {
  // On this computer everything ends for everyone first. A server that is slow to answer delays none of it.
  for (const one of people) forgetPersonHere(relay, one);
  await settleRules(relay);
  await settleDenials(relay);
  return await endRulesEverywhere(relay);
}

/** The page of each workspace where a person can end by hand what the server did not confirm. */
const pagesFor = (relay: Relay, open: readonly Named[]): string[] => open.map(w => `    ${w.label}: ${inboxPage(relay, w.id)}`);
const SIGNED_OUT_PERMISSIONS = "This computer is signed out of Align, so permissions given in the browser were not looked at. " +
  "They stand until you remove them there, or run `align login` and this command again.";

/**
 * An `align off` that the Align server did not confirm is finished before a command says how things stand. `open` names
 * the workspaces where the server has still not confirmed it, and `lines` says so. Both are empty when nothing is left.
 */
async function finishEarlierOff(rt: V3Runtime, deps: V3CliDeps): Promise<{
  readonly finished: boolean; readonly ended: number; readonly open: readonly { id: string; label: string; page: string | null }[]; readonly lines: string[];
}> {
  const done = await finishOff(rt, deps.relayWire);
  const relay = done?.relay, open = done?.open ?? [];
  return {
    finished: done !== null && open.length === 0, ended: done?.ended ?? 0,
    open: open.map(({ id, label }) => ({ id, label, page: relay ? inboxPage(relay, id) : null })),
    lines: open.length === 0 ? [] : relay ? [NOT_CONFIRMED, ...pagesFor(relay, open)] : [SIGNED_OUT_PERMISSIONS],
  };
}

/** The relay for a command, or null when requests between people are not set up here or this Mac is signed out. */
function relayOf(rt: V3Runtime, deps: V3CliDeps): Relay | null {
  const link = readRelayLink(rt.cfg.home);
  return link ? openPairedRelay(rt, link, {}, deps.relayWire) : null;
}
function needRelay(rt: V3Runtime, deps: V3CliDeps): Relay {
  const relay = relayOf(rt, deps);
  if (!relay) throw new Stop("Requests between people are not set up on this computer.", "Sign in with `align login`, then run `align on`.");
  return relay;
}

// ---- on ------------------------------------------------------------------------------------------------------------

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HELPER_PACKAGE = path.join(PACKAGE_ROOT, "native", "align-confirm-helper");

/**
 * Put the approval helper where the daemon looks for it. The copy comes from this package only: the built helper,
 * the bundled copy next to dist/, or a build from its source when there is none. Nothing a caller passes and nothing
 * in the environment (including NODE_PATH or parent node_modules) chooses it.
 */
export function installHelper(cfg: V3Config, io: Pick<Io, "err">): void {
  const target = helperBinaryPath(cfg);
  const built = path.join(HELPER_PACKAGE, ".build", "release", "align-confirm-helper");
  const bundled = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "align-confirm-helper");
  const candidates = [built, bundled];
  let source = candidates.find(file => fs.existsSync(file));
  if (!source && fs.existsSync(target)) return;
  if (!source && fs.existsSync(path.join(HELPER_PACKAGE, "Package.swift"))) {
    io.err("Building the approval window. This takes about a minute, once.");
    const made = spawnSync("swift", ["build", "-c", "release", "--package-path", HELPER_PACKAGE], { stdio: ["ignore", "ignore", "inherit"], timeout: 15 * 60_000 });
    if (made.status === 0 && fs.existsSync(built)) {
      if (process.platform === "darwin") {
        spawnSync("codesign", ["--force", "--sign", "-", built], { stdio: "ignore", timeout: 30_000 });
      }
      source = built;
    }
  }
  if (!source) {
    throw new Stop("The approval window program is not built.", "Install the Xcode command line tools, run `npm run build:confirm-helper` in the align-agent package, then run `align on` again.");
  }
  const bytes = fs.readFileSync(source);
  const same = fs.existsSync(target) && createHash("sha256").update(fs.readFileSync(target)).digest("hex") === createHash("sha256").update(bytes).digest("hex");
  if (same) return;
  ensurePrivateDir(path.dirname(target));
  writeFileAtomic(target, bytes, 0o700);
}

type Probe = "ok" | "key_refused" | "model_unavailable" | "limited" | "unreachable" | "unrecorded";
/**
 * What the check of the key is recorded under. No rule covers it and no grant was made for it: the person ran
 * `align v3 on` and approved its window.
 */
export const SETUP_RECORD = "setup";
/**
 * One fixed, tiny request that carries no code and no user text. It proves the key works and the model exists. It
 * leaves this machine like any other request, so it is in the record like any other: the row is written before the
 * first byte goes, and says afterwards what became of it. With no row there is no send.
 */
async function probeModel(
  rt: V3Runtime,
  provider: ReviewProvider,
  transport: Transport,
  model: string,
  check: { readonly id: string; readonly step: number },
  localFree = false,
): Promise<Probe> {
  const { cfg, db } = rt;
  const body = provider.buildProbeBody(model);
  let row: number | null = null;
  let unrecorded = false;
  const destination = destinationAudience(provider.destination);
  const beforeWrite = (): boolean => {
    try {
      row = recordTransfer(db, cfg.home, {
        grantId: SETUP_RECORD, ruleId: SETUP_RECORD, conversationId: check.id, turn: 0, step: check.step, direction: "to_provider",
        destination, account: provider.destination.account, model, redactions: 0, outcome: "unknown",
      }, body, cfg.now());
      return true;
    } catch {
      unrecorded = true;
      return false;
    }
  };
  const became = (outcome: "sent" | "refused", usage: { inputTokens?: number; outputTokens?: number; costMicros?: number } = {}): void => {
    if (row !== null) updateTransferOutcome(db, row, { outcome, ...usage });
  };
  let result;
  // A row already written stays "unknown" here: the bytes may have left before the failure.
  try { result = await transport.post(body, { timeoutMs: 30_000, beforeWrite }); } catch { return unrecorded ? "unrecorded" : "unreachable"; }
  if (result.send === "no_send") { became("refused"); return unrecorded ? "unrecorded" : "unreachable"; }
  if (result.send !== "sent" || result.status === null) return "unreachable";
  if (result.status >= 200 && result.status < 300) {
    const reply = result.body ? provider.parseResponse(result.body) : null;
    if (!reply) {
      became("sent");
      return "unreachable";
    }
    if (reply.inputTokens !== null && reply.outputTokens !== null) {
      const usage = reply.usage ?? { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens };
      const cost = actualUsageMicros({ ...cfg, prices: pricesFor(model, { localFree }) }, usage);
      became("sent", { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, ...(Number.isSafeInteger(cost) ? { costMicros: cost } : {}) });
    } else became("sent");
    return "ok";
  }
  became("sent");
  if (result.status === 401 || result.status === 403) return "key_refused";
  if (result.status === 400 || result.status === 404) return "model_unavailable";
  if (result.status === 429 || result.status === 529) return "limited";
  return "unreachable";
}

function readRawSavedConfig(home: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

function saveConfig(home: string, patch: Record<string, unknown>): void {
  ensurePrivateDir(home);
  const file = path.join(home, "config.json");
  const current = readRawSavedConfig(home);
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  writeJsonAtomic(file, next, 0o600);
}

function isProviderKind(value: unknown): value is ProviderKind {
  return value === "openai" || value === "anthropic" || value === "openai-compatible";
}

function providerEnvKeyName(provider: ProviderKind): string {
  return provider === "openai" ? "ALIGN_OPENAI_API_KEY"
    : provider === "anthropic" ? "ALIGN_ANTHROPIC_API_KEY"
    : "ALIGN_PROVIDER_API_KEY";
}

function keyStoragePath(home: string, provider: ProviderKind): string {
  // Keep legacy <v3Home>/openai.key for OpenAI so existing tools and tests stay 100% compatible.
  return provider === "openai" ? path.join(home, "openai.key") : providerKeyPath(home, provider);
}

/** Why a window did not end in an approval, in words for the person who ran the command. */
function notApproved(code: RefusalCode, again: string): Stop {
  if (code === "decision_cancelled") return new Stop("You closed the window, so nothing was changed.", `Run \`${again}\` again when you want it.`);
  if (code === "decision_expired") return new Stop("The window was not answered in time, so nothing was changed.", `Run \`${again}\` again and answer within two minutes.`);
  if (code === "no_terminal") return new Stop("This approval needs a person at a terminal, and there is none here. Nothing was changed.", `Run \`${again}\` yourself in a terminal, outside a coding app.`);
  return new Stop("The approval window could not be shown, or its answer could not be checked. Nothing was changed.",
    `Check that you are logged in at this computer's screen or in a terminal of your own, then run \`${again}\` again. If it keeps failing, \`align off --forget-keys\` followed by \`align on\` creates a new approval key.`);
}

async function on(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const providerFlag = flagValue(args, "--provider");
  const wantedModel = flagValue(args, "--model");
  const baseUrlFlag = flagValue(args, "--base-url");
  const allowLanFlag = flag(args, "--allow-lan");
  const keyFile = flagValue(args, "--key-file");
  const noDocker = flag(args, "--no-docker");
  const wantDocker = flag(args, "--docker");
  const skipImage = flag(args, "--skip-image");
  const noRequests = flag(args, "--no-requests");
  const allowSoftwareKey = flag(args, "--allow-software-key") || env.ALIGN_ALLOW_SOFTWARE_KEY === "1";
  noMore(args);
  requirePerson("align on", env, deps);
  if (noDocker && wantDocker) {
    throw new Stop("Pass either --no-docker or --docker, not both.", "Run `align help`.", 2);
  }
  if (!deps.helper && process.platform === "win32") {
    throw new Stop("Align approvals require macOS (Touch ID) or a POSIX terminal (Linux / WSL / SSH).", "Run this on macOS or Linux/WSL.");
  }
  if (!deps.helper && process.platform !== "darwin" && !allowSoftwareKey) {
    throw new Stop(
      "Hardware-backed Touch ID approvals require macOS. On Linux/WSL/SSH, Align falls back to a 0600 Ed25519 software key on disk (readable by processes running as your user).",
      "Re-run with `align on --allow-software-key` (or set ALIGN_ALLOW_SOFTWARE_KEY=1) to opt in explicitly.",
    );
  }

  const home = v3Home(env);
  const saved = readRawSavedConfig(home);

  let provider: ProviderKind;
  if (providerFlag !== undefined) {
    if (!isProviderKind(providerFlag)) {
      throw new Stop(`Unknown provider: ${providerFlag}.`, "Use --provider openai, --provider anthropic, or --provider openai-compatible.", 2);
    }
    provider = providerFlag;
  } else if (baseUrlFlag !== undefined) {
    provider = "openai-compatible";
  } else if (isProviderKind(env.ALIGN_PROVIDER?.trim())) {
    provider = env.ALIGN_PROVIDER!.trim() as ProviderKind;
  } else if (isProviderKind(saved.provider)) {
    provider = saved.provider;
  } else if (env.ALIGN_PROVIDER_BASE_URL?.trim()) {
    provider = "openai-compatible";
  } else if (env.ALIGN_OPENAI_API_KEY?.trim() || env.ALIGN_OPENAI_MODEL?.trim()) {
    provider = "openai";
  } else if (env.ALIGN_ANTHROPIC_API_KEY?.trim() || env.ALIGN_ANTHROPIC_MODEL?.trim()) {
    provider = "anthropic";
  } else {
    provider = "openai";
  }

  if (provider !== "openai-compatible" && (baseUrlFlag !== undefined || allowLanFlag)) {
    throw new Stop("--base-url and --allow-lan are only valid with --provider openai-compatible.", "Run `align help`.", 2);
  }

  const allowLan = provider === "openai-compatible" && (allowLanFlag || env.ALIGN_PROVIDER_ALLOW_LAN === "1" || saved.allowLan === true);
  let validatedEndpoint: ReturnType<typeof validateCustomEndpoint> | null = null;
  let normalizedBaseUrl: string | undefined;
  let probeDestination: Destination;
  let candidates: string[];

  if (provider === "anthropic") {
    candidates = wantedModel ? [wantedModel]
      : env.ALIGN_ANTHROPIC_MODEL?.trim() ? [env.ALIGN_ANTHROPIC_MODEL.trim()]
      : env.ALIGN_PROVIDER_MODEL?.trim() ? [env.ALIGN_PROVIDER_MODEL.trim()]
      : [...ANTHROPIC_MODEL_PREFERENCE];
    probeDestination = Object.freeze({
      provider: "anthropic",
      scheme: "https",
      host: ANTHROPIC_HOST,
      port: 443,
      path: ANTHROPIC_PATH,
      account: env.ALIGN_ANTHROPIC_ACCOUNT_LABEL || env.ALIGN_PROVIDER_ACCOUNT_LABEL || (typeof saved.account === "string" ? saved.account : "") || "dedicated Align key",
      model: candidates[0]!,
      retention: env.ALIGN_ANTHROPIC_RETENTION || env.ALIGN_PROVIDER_RETENTION || (typeof saved.retention === "string" ? saved.retention : "") || ANTHROPIC_DEFAULT_RETENTION,
    });
  } else if (provider === "openai-compatible") {
    const rawBaseUrl = baseUrlFlag?.trim() || env.ALIGN_PROVIDER_BASE_URL?.trim() || (typeof saved.baseUrl === "string" ? saved.baseUrl.trim() : "");
    try {
      validatedEndpoint = validateCustomEndpoint(rawBaseUrl, { allowLan });
      const hostBracketed = validatedEndpoint.host.includes(":") && !validatedEndpoint.host.startsWith("[")
        ? `[${validatedEndpoint.host}]` : validatedEndpoint.host;
      normalizedBaseUrl = `${validatedEndpoint.scheme}://${hostBracketed}:${validatedEndpoint.port}${validatedEndpoint.path}`;
    } catch (err) {
      throw new Stop((err as Error).message, "Pass a valid --base-url (https://... or http://127.0.0.1:<port>/v1).", 2);
    }
    const chosenModel = wantedModel?.trim() || env.ALIGN_PROVIDER_MODEL?.trim() || (typeof saved.model === "string" ? saved.model.trim() : "");
    if (!chosenModel) {
      throw new Stop(
        "Specify --model <id> for an OpenAI-compatible endpoint.",
        "Example: `align on --provider openai-compatible --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:32b`.",
        2,
      );
    }
    candidates = [chosenModel];
    const defaultRetention = validatedEndpoint.isLoopback
      ? "Local loopback endpoint (never leaves this machine)"
      : "Custom endpoint: Align cannot verify provider data retention";
    probeDestination = Object.freeze({
      provider: "openai-compatible",
      scheme: validatedEndpoint.scheme,
      host: validatedEndpoint.host,
      port: validatedEndpoint.port,
      path: validatedEndpoint.path,
      account: env.ALIGN_PROVIDER_ACCOUNT_LABEL || (typeof saved.account === "string" ? saved.account : "") || (validatedEndpoint.isLoopback ? "local endpoint" : "custom endpoint key"),
      model: chosenModel,
      retention: env.ALIGN_PROVIDER_RETENTION || (typeof saved.retention === "string" ? saved.retention : "") || defaultRetention,
    });
  } else {
    candidates = wantedModel ? [wantedModel]
      : env.ALIGN_OPENAI_MODEL?.trim() ? [env.ALIGN_OPENAI_MODEL.trim()]
      : env.ALIGN_PROVIDER_MODEL?.trim() ? [env.ALIGN_PROVIDER_MODEL.trim()]
      : [...MODEL_PREFERENCE];
    probeDestination = Object.freeze({
      provider: "openai",
      host: OPENAI_HOST,
      path: OPENAI_PATH,
      account: env.ALIGN_OPENAI_ACCOUNT_LABEL || env.ALIGN_PROVIDER_ACCOUNT_LABEL || (typeof saved.account === "string" ? saved.account : "") || "dedicated Align key",
      model: candidates[0]!,
      retention: env.ALIGN_OPENAI_RETENTION || env.ALIGN_PROVIDER_RETENTION || (typeof saved.retention === "string" ? saved.retention : "") || OPENAI_DEFAULT_RETENTION,
    });
  }

  const providerObj = createProvider(probeDestination, { allowLan });
  const providerName = providerObj.displayName;
  const envKeyVar = providerEnvKeyName(provider);
  const stored = keyStoragePath(home, provider);

  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);

  // 1. The provider key: given now, already in the environment, already stored, or asked for once. It is stored
  // only after the person has approved in the window below and the provider has accepted it, so a key that fails
  // its check never takes the place of one that works. Loopback local endpoints (Ollama/vLLM) require no key.
  let key: string | null = null;
  if (keyFile) {
    try { key = fs.readFileSync(keyFile, "utf8").trim() || null; } catch { key = null; }
    if (!key) throw new Stop(`No key could be read from ${keyFile}.`, `Pass a file that holds the ${providerName} API key.`);
  } else if (env[envKeyVar]?.trim()) {
    key = env[envKeyVar]!.trim();
  } else if (providerObj.requiresKey && readProviderKey(home, provider, { ...env, [envKeyVar]: "" }) === null && !deps.transport) {
    key = await (deps.readSecret ?? promptSecret)(`${providerName} API key for Align (it is stored for Align only and is not shown): `);
    if (!key) throw new Stop(`No ${providerName} API key was given.`, `Set ${envKeyVar}, or pass --key-file <path>, then run \`align on\` again.`);
  }
  if (key !== null) {
    const badKey = provider === "openai-compatible" ? !KEY_SHAPE.test(key) : (/\s/.test(key) || key.length < 20);
    if (badKey) throw new Stop("That does not look like an API key.", "Check the key and run `align on` again.");
  }

  // 2. The one check that a person is at this Mac. With no approval key yet, it is the window that creates the key.
  // With a key, turning Align on from off takes one window signed by that key. An existing key is kept, because
  // replacing it ends every rule. Until the person approves, nothing here is stored and nothing is switched.
  const runtimeEnv: NodeJS.ProcessEnv = {
    ...env,
    ALIGN_PROVIDER: provider,
    ...(normalizedBaseUrl ? { ALIGN_PROVIDER_BASE_URL: normalizedBaseUrl } : {}),
    ...(allowLan ? { ALIGN_PROVIDER_ALLOW_LAN: "1" } : {}),
  };
  if (!deps.helper && process.platform === "darwin") installHelper(loadV3Config(runtimeEnv), io);
  const rt = openRuntime(runtimeEnv, deps);
  const { cfg, db } = rt;
  const marker = enabledMarker(path.dirname(home));
  let enrolled = currentEnrollment(db);
  if (!enrolled) {
    const made = await enroll(db, cfg, rt.helper);
    if (made === "decision_cancelled" || made === "decision_expired") throw notApproved(made, "align on");
    if (typeof made === "string") {
      if (process.platform === "darwin") {
        throw new Stop("The approval key could not be created on this Mac.", "Check that this Mac has a Secure Enclave and that you are logged in at its screen, then run `align on` again.");
      }
      throw new Stop("The local software approval key could not be created.", "Run `align on` from an interactive terminal (/dev/tty) outside an agent-controlled shell.");
    }
    enrolled = made;
  } else if (!fs.existsSync(marker)) {
    const turnOnText = provider === "openai" && !noDocker
      ? turnOnStatement()
      : turnOnStatement({ providerName, executionTier: noDocker ? "patch_worktree" : undefined });
    const decided = await requestDecision(db, cfg, rt.helper, { kind: "resume", statement: turnOnText, scope: { what: turnOnScope(), item: null } });
    if (typeof decided === "string") throw notApproved(decided, "align on");
  }

  // 3. The key works, and the first model in the preference list that this account can use. The check sends with the
  // new key itself, before it is stored.
  const readKey = (): string | null => key ?? readProviderKey(home, provider, env);
  const probeTransport = deps.checkTransport
    ? deps.checkTransport(readKey)
    : deps.transport ?? directTransport(providerObj, { readKey, allowLan });
  let model: string | null = null;
  const check = `${SETUP_RECORD}_${cfg.now().toString(36)}`;
  const localFree = validatedEndpoint?.isLoopback === true;
  for (const [step, candidate] of candidates.entries()) {
    const probe = await probeModel(rt, providerObj, probeTransport, candidate, { id: check, step }, localFree);
    if (probe === "ok") { model = candidate; break; }
    if (probe === "unrecorded") throw new Stop("Align could not write its record of what is sent, so nothing was sent.", "Check that the disk is not full, then run `align on` again.");
    if (probe === "key_refused") throw new Stop(`${providerName} refused the key.`, "Check the key, then run `align on --key-file <path>`.");
    if (probe === "limited") throw new Stop(`${providerName} answered that this key is over its rate limit or has no credit.`, "Check the account's billing, then run `align on` again.");
    if (probe === "unreachable") throw new Stop(`Align could not get an answer from ${probeDestination.host}.`, "Check the network connection, then run `align on` again.");
  }
  if (!model) {
    throw new Stop(`This key cannot use ${candidates.length === 1 ? `the model ${candidates[0]}` : "any of the models Align knows"}.`,
      "Run `align on --model <id>` with a model this key can use.");
  }
  if (key !== null) {
    writeSecret(stored, key);
    if (provider === "openai") {
      // Remove any older keys/openai.key shadow so openai.key is the single source of truth.
      fs.rmSync(providerKeyPath(home, "openai"), { force: true });
    }
  }
  saveConfig(home, {
    provider,
    model,
    baseUrl: normalizedBaseUrl,
    allowLan: provider === "openai-compatible" && allowLan ? true : undefined,
    ...(noDocker ? { executionPreference: "no_docker" } : wantDocker ? { executionPreference: "auto" } : {}),
  });

  // 4. Non-blocking sandbox readiness: Tier 1 instant mode works immediately with zero Docker required.
  // Pulling the Tier 2 container image only runs when explicitly requested with `--docker` or `align sandbox setup`.
  let sandboxLine: string;
  if (noDocker) {
    sandboxLine = "Sandbox: Tier 1 instant mode (no Docker). Reviews and patch-only draft-branch edits work now. Run `align sandbox setup` anytime to enable Tier 2 sealed container execution.";
  } else {
    const runnerConfig = loadRunnerConfig(home, env);
    if (runnerConfig && hostIsLocal(runnerConfig.host)) {
      const runner = new Runner(runnerConfig);
      if (runner.blocked()) runner.stopAll();
      if (runner.imagePresent()) {
        sandboxLine = "Sandbox: Tier 2 sealed container is ready (Tier 1 instant mode also available).";
      } else if (wantDocker && !skipImage) {
        io.err("Downloading the sealed container image for Tier 2 changes. This happens once.");
        sandboxLine = runner.pullImage()
          ? "Sandbox: Tier 2 sealed container is ready."
          : "Sandbox: Tier 1 instant mode ready (container image download failed; run `align sandbox setup` later for Tier 2 test execution).";
      } else {
        sandboxLine = "Instant mode ready: reviews and patch-only draft-branch edits work now (no Docker required). Run `align sandbox setup` once Docker, Colima or OrbStack is running to enable containerized test execution.";
      }
    } else {
      sandboxLine = "Instant mode ready: reviews and patch-only draft-branch edits work now (no Docker required). Run `align sandbox setup` once Docker, Colima or OrbStack is running to enable containerized test execution.";
    }
  }

  // 5. Requests between people, when this Mac is signed in to an Align server. Only the public half of the approval
  // key and this person's choice to take requests go to that server. A failure here never stops the rest.
  let requests = "Requests between people: off. `align on` turns them on once this computer is signed in with `align login`.";
  const paired = deps.workspaceHome ? pairing(deps.workspaceHome) : null;
  if (noRequests) {
    removeRelayLink(home);
    requests = "Requests between people: off, as asked.";
  } else if (deps.workspaceHome && paired) {
    try {
      // What the last `align off` could not end on the server ends first. Else it would be in force again.
      const before = await finishEarlierOff(rt, deps);
      if (before.open.length) {
        requests = ["Requests between people: still off. The Align server has not confirmed what `align off` ended, so turning them on now could bring it back.",
          "  Run `align on` again later, or end it in your browser first, with Turn requests off and with Remove under Always allowed:",
          ...before.open.map(w => `    ${w.label}: ${w.page}`)].join("\n");
      } else {
        writeRelayLink(home, { workspaceHome: deps.workspaceHome });
        const relay = openPairedRelay(rt, { workspaceHome: deps.workspaceHome }, {}, deps.relayWire);
        const reg = relay ? await turnOn(relay) : null;
        requests = !reg ? requests
          : reg.registered ? `Requests between people: on for ${paired.person} at ${paired.server}.`
          : `Requests between people: one step left. Open ${reg.url} in your browser and confirm the code ${reg.code}. That registers this computer's approval key with your account.`;
      }
    } catch (err) {
      // Nothing is left behind that would make the daemon keep asking a server that does not offer this.
      removeRelayLink(home);
      requests = `Requests between people: not on yet. ${err instanceof V3Refusal ? `${err.message} ${err.next}` : "The Align server could not be reached. Run `align on` again later."}`;
    }
  }

  // 6. The switch itself, last, so a failed setup never leaves Align half on.
  fs.writeFileSync(marker, `${when(cfg.now())}\n`, { mode: 0o600 });
  // The workspace hook of Claude Code and Codex finds this supervision directory from the note, also when the coding
  // app was started without ALIGN_SUPERVISION_HOME.
  if (deps.workspaceHome) recordSupervisionHome(deps.workspaceHome, path.resolve(path.dirname(home)));

  const config = loadV3Config(env, deps.now ?? Date.now);
  const health = await (deps.health ?? (() => daemonHealth(path.dirname(home))))();
  const modelNote = config.prices.localFree
    ? " (local unmetered)"
    : config.prices.assumed ? " (no price is known for it, so it is costed at the highest rate)" : "";
  io.out([
    "Align is on.",
    `  Model: ${model}${modelNote}`,
    `  Provider: ${providerDisplayName(config.destination)} (${destinationAudience(config.destination)})`,
    `  Sent with: ${config.destination.account}. Retention: ${config.destination.retention}.`,
    `  Daily limit: ${dollars(dailyLimitMicros(db, config, dayKey(cfg.now())))}`,
    `  Approval key: ${enrolled.deviceId}`,
    `  ${sandboxLine}`,
    `  ${requests}`,
    ...hookLines(health, true, workspaceHookInstalled(deps)).map(line => `  ${line}`),
    `One small fixed request with no code in it was sent to ${config.destination.host} to check the key. It is in \`align sent\`.`,
    "Start a new session in your coding app. Then ask it to review or change code through Align.",
  ].join("\n"));
  return 0;
}

/** Opt into or inspect the Tier 2 sealed container sandbox (`align sandbox setup` / `align sandbox status`). */
async function sandboxCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const sub = args.shift() ?? "status";
  noMore(args);
  const home = v3Home(env);
  if (sub === "status") {
    const saved = readRawSavedConfig(home);
    const pref = saved.executionPreference === "no_docker" ? "no_docker" : saved.executionPreference === "docker_only" ? "docker_only" : "auto";
    const runnerConfig = loadRunnerConfig(home, env);
    let runtime = false;
    let image = false;
    let stopUnconfirmed: string | null = null;
    if (runnerConfig && hostIsLocal(runnerConfig.host)) {
      const runner = new Runner(runnerConfig);
      runner.recheckUnconfirmed();
      runtime = true;
      image = runner.imagePresent();
      stopUnconfirmed = runner.blocked();
    }
    const activeTier: ExecutionTier = pref !== "no_docker" && runtime && image && !stopUnconfirmed ? "sealed_container" : "patch_worktree";
    io.out([
      `Active execution tier: ${activeTier} (${executionTierLabel(activeTier)}).`,
      `  Preference: ${pref}`,
      `  Container runtime: ${runtime ? (image ? "ready" : "found, image not pulled yet") : "not found"}`,
      ...(stopUnconfirmed ? [`  Stop unconfirmed: ${stopUnconfirmed}`] : []),
      ...(activeTier === "patch_worktree" ? ["  Run `align sandbox setup` once Docker, Colima or OrbStack is running to enable Tier 2."] : []),
    ].join("\n"));
    return 0;
  }
  if (sub !== "setup") {
    throw new Stop(`Unknown sandbox subcommand: ${sub}.`, "Use `align sandbox setup` or `align sandbox status`.", 2);
  }
  requirePerson("align sandbox setup", env, deps);
  const runnerConfig = loadRunnerConfig(home, env);
  const dockerExecutable = (bin: string): boolean => {
    try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch { return false; }
  };
  if (!runnerConfig || !dockerExecutable(runnerConfig.docker)) {
    throw new Stop(
      "No container runtime (Docker, Colima, OrbStack or Rancher Desktop) was found.",
      "Install or start Docker, Colima or OrbStack, then run `align sandbox setup`. Tier 1 instant patch-only mode works without Docker.",
    );
  }
  if (!hostIsLocal(runnerConfig.host)) {
    throw new Stop(
      "The configured Docker host is not a local unix:// socket.",
      "Point DOCKER_HOST or ALIGN_V3_DOCKER_HOST at a local socket, then run `align sandbox setup`.",
    );
  }
  const runner = new Runner(runnerConfig);
  if (runner.blocked()) runner.stopAll();
  if (!runner.imagePresent()) {
    io.err("Pulling the digest-pinned sealed container image. This happens once.");
    if (!runner.pullImage()) {
      throw new Stop(
        "Could not pull the sealed container image.",
        "Check that Docker, Colima or OrbStack is running and connected to the network, then run `align sandbox setup` again.",
      );
    }
  }
  saveConfig(home, { executionPreference: "auto" });
  io.out([
    "Tier 2 sealed container sandbox is ready.",
    `  Image: ${runnerConfig.image}`,
    "  Execution mode: Sealed container mode (no network; may run build/test commands inside container).",
  ].join("\n"));
  return 0;
}

/**
 * Whether the workspace agent's hook is installed. In Claude Code and Codex it is the one that applies the three
 * rules: `align supervise install` gives those apps the tools only. Null when there is no workspace home to look in.
 */
function workspaceHookInstalled(deps: V3CliDeps): boolean | null {
  if (!deps.workspaceHome) return null;
  return fs.existsSync(path.join(deps.workspaceHome, "bin", "current", "hook.js"));
}

/**
 * What the hook does, said from Align's own state. Every hook applies the rules itself, in every mode and with the daemon
 * stopped, so the daemon's guardrails setting has no part in it.
 */
function hookLines(health: unknown, on: boolean, hookInstalled: boolean | null): string[] {
  const lines = health ? [] : ["Align is not running. Start it with `align supervise up`, and the tools appear in your coding app."];
  if (hookInstalled === false) {
    lines.push("No Align hook is installed for Claude Code or Codex, so in those apps nothing sends an agent that starts codex, claude, opencode or gemini in a shell to the Align tools. Run `align install`.");
  } else {
    lines.push(on
      ? "The hook sends an agent that starts codex, claude, opencode or gemini in a shell to the Align tools, and keeps agents out of the folder that holds Align's keys, whether or not Align is running."
      : "While Align is off the hook only keeps agents out of the folder that holds Align's keys.");
  }
  return lines;
}

// ---- off, pause, resume --------------------------------------------------------------------------------------------

async function off(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const forget = flag(args, "--forget-keys");
  noMore(args);
  if (forget) requirePerson("align off --forget-keys", env, deps);
  const home = v3Home(env);
  const marker = enabledMarker(path.dirname(home));
  if (!fs.existsSync(path.join(home, "state.db"))) {
    fs.rmSync(marker, { force: true });
    io.out("Align is off.");
    return 0;
  }
  const rt = openRuntime(env, deps);
  // Everything on this computer ends first, and what the server has to end is written down, before any network call:
  // the switch, the rules, the containers and the relay link.
  let ended = listRules(rt.db).length;
  fs.rmSync(marker, { force: true });
  beginOff(home);
  revokeRules(rt.db, {}, "v3_off", rt.cfg.now());
  // An approval that is open right now ends too, also when there was no permission to end.
  bumpPolicyRev(rt.db);
  const runnerConfig = loadRunnerConfig(home, env);
  const stopped = runnerConfig ? new Runner(runnerConfig).stopAll() : { confirmed: true, remaining: [] };
  if (forget) {
    fs.rmSync(path.join(home, "openai.key"), { force: true });
    fs.rmSync(path.join(home, "keys"), { recursive: true, force: true });
    fs.rmSync(path.join(home, "confirm"), { recursive: true, force: true });
    rt.db.prepare("UPDATE v3_enrollment SET revoked_at = ? WHERE revoked_at IS NULL").run(rt.cfg.now());
  }
  const lines = ["Align is off."];
  const people: string[] = [];
  if (readRelayEnding(home)) {
    // Said before the server is asked, which can take a while.
    io.out("Align is off on this computer. The Align server is told now.");
    lines.length = 0;
    const done = await finishOff(rt, deps.relayWire).catch(() => null);
    ended += done?.ended ?? 0;
    people.push(...offLines(done, readRelayEnding(home) !== null));
  }
  lines.push(`  Saved permissions ended: ${ended}`, ...people);
  lines.push(stopped.confirmed ? "  No container is running." : `  A container stop could not be confirmed${stopped.remaining.length ? ` (${stopped.remaining.join(", ")})` : ""}. Run \`align pause\` once your container runtime is running.`);
  if (forget) {
    lines.push("  The stored provider keys and the approval key were deleted.");
  } else lines.push("  The stored provider keys and the approval key are kept for next time. `align off --forget-keys` deletes them.");
  lines.push("  The record of what was sent is kept. `align sent` shows it.");
  io.out(lines.join("\n"));
  return stopped.confirmed ? 0 : 1;
}

/** What `align off` says about requests between people. */
function offLines(done: OffOutcome | null, left: boolean): string[] {
  if (done && !done.relay) return [`  ${SIGNED_OUT_PERMISSIONS}`];
  const counts = [
    ...(done?.declined ? [`${done.declined} sent to you ${done.declined === 1 ? "was" : "were"} declined`] : []),
    ...(done?.withdrawn ? [`${done.withdrawn} you sent ${done.withdrawn === 1 ? "was" : "were"} withdrawn`] : []),
  ];
  const closed = counts.length ? [`  Requests that were still open ended with it: ${counts.join(", and ")}.`] : [];
  if (!left) return ["  Requests between people are off, and each person's saved permission was ended on the Align server too.", ...closed];
  const open = done?.open ?? [];
  const what = [...(open.some(w => w.requests) ? ["requests to you"] : []), ...(open.some(w => w.rules) ? ["permissions you gave for a person"] : [])];
  return [`  Requests between people are off on this computer. The Align server did not confirm all of it, so ${what.join(" and ") || "requests to you and permissions you gave for a person"} may still be open there.`,
    "  Align asks it again while its service runs, and each time you run `align off`. You can also end them in your browser, with Turn requests off and with Remove under Always allowed:",
    ...(done?.relay ? pagesFor(done.relay, open) : []), ...closed];
}

/** Tell the Align server about a pause or a resume now, so held requests do not wait for the daemon's next poll. */
async function tellServerAboutPause(rt: V3Runtime, deps: V3CliDeps): Promise<void> {
  try {
    const relay = relayOf(rt, deps);
    if (relay) await syncPause(relay);
  } catch { /* the daemon's poll keeps the server in step */ }
}

async function pauseCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  noMore(args);
  const rt = existing(env, deps);
  const stopped = pause(rt.cfg, env);
  await tellServerAboutPause(rt, deps);
  io.out(stopped.confirmed ? "Paused. Nothing new is sent, running work is discarded and no container is running. `align resume` allows requests again."
    : `Paused, but a container stop could not be confirmed${stopped.remaining.length ? ` (${stopped.remaining.join(", ")})` : ""}. Run \`align pause\` again once your container runtime is running.`);
  return stopped.confirmed ? 0 : 1;
}

async function resumeCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  noMore(args);
  requirePerson("align resume", env, deps);
  const rt = existing(env, deps);
  const since = pausedSince(rt.cfg);
  if (since === null) {
    await tellServerAboutPause(rt, deps);
    io.out("Align is not paused. New requests are allowed.");
    return 0;
  }
  // A pause is the person's stop, and saved permissions come back into force when it ends. So ending it takes the person
  // at the Mac, and the approval is signed for this pause only.
  const decided = await requestDecision(rt.db, rt.cfg, rt.helper, { kind: "resume", statement: resumeStatement(), scope: { what: resumeScope({ since }), item: null } });
  if (typeof decided === "string") {
    if (decided === "not_enrolled") throw new Stop("No approval key is set up on this computer yet.", "Run `align on`, then `align resume`.");
    throw notApproved(decided, "align resume");
  }
  if (!resume(rt.cfg, since)) throw new Stop("Align was paused again while the window was open, so it stays paused.", "Run `align resume` again.");
  await tellServerAboutPause(rt, deps);
  io.out("Resumed. New requests are allowed. Work that was stopped by the pause is not restarted.");
  return 0;
}

// ---- status --------------------------------------------------------------------------------------------------------

function describeRule(rt: V3Runtime, rule: RuleRecord): Record<string, unknown> {
  if (rule.kind === "repo") {
    let bound: Partial<RepoRuleBinding> = {};
    try { bound = JSON.parse(rule.binding) as Partial<RepoRuleBinding>; } catch { /* shown without its details */ }
    return {
      id: rule.id, kind: "repository", folder: repoFolder(rt.db, rule.subject), scope: rule.scope, since: when(rule.createdAt),
      returns_to: bound.returnTo ?? [], model: bound.destination?.model ?? null,
    };
  }
  const [workspace, person, direction] = rule.subject.split("\0");
  return { id: rule.id, kind: "person", workspace, person, direction, scope: rule.scope, since: when(rule.createdAt) };
}

/** How long the last approval window took to come up, as the window program reported it. */
function windowLine(last: LastWindow): string {
  const from = last.since === "request" ? "the request" : "it was asked for";
  const inFront = last.in_front_ms === null ? "" : `, in front after ${last.in_front_ms} ms`;
  return `Last approval window: shown ${last.shown_ms} ms after ${from}${inFront}.`;
}

async function status(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const json = flag(args, "--json");
  noMore(args);
  const home = v3Home(env);
  const alignHomeDir = path.dirname(home);
  const enabled = v3EnabledAt(alignHomeDir, env);
  if (!fs.existsSync(path.join(home, "state.db"))) {
    io.out(json ? JSON.stringify({ on: enabled, set_up: false }) : `Align is ${enabled ? "on, but not set up" : "off"}. Run \`align on\`.`);
    return 0;
  }
  const rt = openRuntime(env, deps);
  const { cfg, db } = rt;
  const day = dayKey(cfg.now());
  const enrollment = currentEnrollment(db);
  const rules = listRules(db).map(rule => describeRule(rt, rule));
  const runnerConfig = loadRunnerConfig(home, env);
  let container: { runtime: boolean; image: boolean; stop_unconfirmed: string | null } = { runtime: false, image: false, stop_unconfirmed: null };
  if (runnerConfig) {
    const runner = new Runner(runnerConfig);
    // A stop that could not be confirmed earlier is checked again here, which is how it gets cleared. Only the
    // containers it names are removed: a change may be running in another one.
    runner.recheckUnconfirmed();
    container = { runtime: true, image: runner.imagePresent(), stop_unconfirmed: runner.blocked() };
  }
  const activeTier: ExecutionTier = cfg.executionPreference !== "no_docker" && container.runtime && container.image && !container.stop_unconfirmed
    ? "sealed_container" : "patch_worktree";
  const health = await (deps.health ?? (() => daemonHealth(alignHomeDir)))();
  const report = {
    on: enabled, set_up: true, paused: fs.existsSync(pauseMarker(cfg)),
    provider: cfg.destination.provider,
    model: cfg.destination.model, price_known: !cfg.prices.assumed, local_free: cfg.prices.localFree === true,
    account: cfg.destination.account, retention: cfg.destination.retention,
    execution_tier: activeTier, execution_preference: cfg.executionPreference ?? "auto",
    daily_limit_usd: dailyLimitMicros(db, cfg, day) / 1_000_000, spent_today_usd: usd(spentMicros(db, day)),
    limits: {
      input_kb_per_request: Math.round(cfg.limits.inputBytes / 1024), steps_per_change: cfg.limits.stepsPerChange,
      minutes_per_change: Math.round(cfg.limits.changeMs / 60_000), turns_per_conversation: cfg.limits.turnsPerConversation,
    },
    provider_key: rt.hasKey(), approval_key: enrollment ? enrollment.deviceId : null,
    rules, container, daemon_running: health !== null, hook_installed: workspaceHookInstalled(deps),
    requests: (() => { try { const relay = relayOf(rt, deps); return relay ? relayStatus(relay) : null; } catch { return null; } })(),
    last_window: lastWindow(db),
  };
  if (json) { io.out(JSON.stringify(report)); return 0; }
  const providerLabel = providerDisplayName(cfg.destination);
  const keyStatus = !rt.provider.requiresKey && readProviderKey(home, cfg.destination.provider, env) === null
    ? "not required (local loopback)"
    : report.provider_key ? "stored" : "missing. Run `align on`.";
  const lines = [
    `Align is ${report.on ? "on" : "off"}${report.paused ? ", and paused" : ""}.`,
    `  Provider: ${providerLabel} (${destinationAudience(cfg.destination)})`,
    `  Model: ${report.model}${report.local_free ? " (local unmetered)" : report.price_known ? "" : " (no price is known for it, so it is costed at the highest rate)"}`,
    `  Sent with: ${report.account}. Retention: ${report.retention}.`,
    `  Sandbox: ${activeTier} (${executionTierLabel(activeTier)}).`,
    `  Today: ${dollars(spentMicros(db, day))} of ${dollars(dailyLimitMicros(db, cfg, day))} spent.`,
    `  Limits: ${report.limits.input_kb_per_request} KB per request, ${report.limits.steps_per_change} steps and ${report.limits.minutes_per_change} minutes per change.`,
    `  ${providerLabel} key: ${keyStatus}`,
    `  Approval key: ${report.approval_key ?? "missing. Run `align on`."}`,
    container.runtime
      ? `  Containers: ${container.stop_unconfirmed ? `a stop could not be confirmed (${container.stop_unconfirmed}). Start the container runtime and run this again.` : container.image ? "ready." : "the image is not downloaded. Run `align sandbox setup` for Tier 2."}`
      : "  Containers: no container runtime found. Tier 1 instant mode works now; install Docker, Colima or OrbStack and run `align sandbox setup` for Tier 2.",
    ...hookLines(health, report.on, report.hook_installed).map(line => `  ${line}`),
    report.requests
      ? `  Requests between people: ${report.requests.unread} unread, ${report.requests.waiting_for_you} waiting for you, ${report.requests.in_flight} on their way, ${report.requests.held} held. \`align inbox\` lists them.`
      : readRelayEnding(home) ? "  Requests between people: off on this computer. The Align server has not confirmed yet that they ended there. Run `align off` again."
      : "  Requests between people: not set up on this computer.",
    ...(report.last_window ? [`  ${windowLine(report.last_window)}`] : []),
    rules.length ? "  Saved permissions:" : "  Saved permissions: none. The first request in a repository shows the approval window.",
    ...rules.map(rule => rule.kind === "repository"
      ? `    ${String(rule.folder ?? "a repository whose folder is not known")}: ${rule.scope === "always" ? "always" : "one request"}, results return to ${(rule.returns_to as string[]).join(", ") || "nobody"}, since ${String(rule.since)}`
      : `    ${String(rule.person)} in ${String(rule.workspace)} (${String(rule.direction)}): ${rule.scope === "always" ? "always" : "one request"}, since ${String(rule.since)}`),
  ];
  io.out(lines.join("\n"));
  return 0;
}

// ---- sent (receipt), undo, permissions (revoke), limit -------------------------------------------------------------

function receipt(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): number {
  const show = flagValue(args, "--show");
  const shareCard = optionalFlagValue(args, "--share-card");
  const branchOpt = optionalFlagValue(args, "--branch");
  const since = flagValue(args, "--since");
  const conversation = flagValue(args, "--conversation");
  const json = flag(args, "--json");
  noMore(args);
  if (branchOpt.present && !shareCard.present) {
    throw new Stop("--branch can only be used with --share-card.", "Run `align sent --share-card --branch`.", 2);
  }
  if (shareCard.present) {
    if (show !== undefined) {
      throw new Stop("Pass either --show or --share-card, not both.", "Run `align help`.", 2);
    }
    if (shareCard.value !== undefined) {
      if (!/^[a-f0-9]{4,64}$/i.test(shareCard.value)) {
        throw new Stop(
          "--share-card takes a 4 to 64 character hex sha256 prefix, or no value for the latest transfer.",
          "Copy a sha256 prefix from `align sent`.",
          2,
        );
      }
      if (branchOpt.present) {
        throw new Stop("Pass either a sha256 prefix or --branch with --share-card, not both.", "Run `align help`.", 2);
      }
    }
    const rt = existing(env, deps);
    const card = buildShareCardFromDb(rt.db, {
      ...(shareCard.value !== undefined ? { sha256Prefix: shareCard.value } : {}),
      ...(branchOpt.present ? { branch: true, ...(branchOpt.value ? { branchName: branchOpt.value } : {}) } : {}),
    });
    if (!card) {
      if (shareCard.value !== undefined) {
        throw new Stop(`No transfer matches sha256 prefix "${shareCard.value}".`, "Run `align sent` to list recorded transfers.");
      }
      throw new Stop("No transfers have been recorded yet.", "Run a review or change first, then run `align sent --share-card`.");
    }
    io.out(json ? JSON.stringify({ markdown: card }) : card);
    return 0;
  }
  const rt = existing(env, deps);
  if (show !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(show)) throw new Stop("--show takes the 64-character sha256 of one transfer.", "Copy it from `align sent`.", 2);
    const bytes = transferBytes(rt.cfg.home, show);
    if (!bytes) throw new Stop("Those bytes are not stored. They are kept for 30 days.", "Run `align sent` to list what is stored.");
    // The stored bytes and nothing after them, so that a saved copy has the SHA-256 of the receipt.
    if (deps.out) deps.out(bytes.toString("utf8")); else process.stdout.write(bytes);
    return 0;
  }
  let sinceTs = rt.cfg.now() - 24 * 60 * 60_000;
  if (since !== undefined) {
    const match = /^(\d{1,4})([hd])$/.exec(since);
    if (!match) throw new Stop("--since takes hours or days, for example 12h or 7d.", "Run `align help`.", 2);
    sinceTs = rt.cfg.now() - Number(match[1]) * (match[2] === "h" ? 60 : 24 * 60) * 60_000;
  }
  const filter = conversation ? { conversationId: conversation } : { sinceTs };
  const summary = summarizeTransfers(rt.db, filter);
  const rows = listTransfers(rt.db, { ...filter, limit: 200 });
  const tiers = new Map<number, string>();
  if (rows.length > 0) {
    try {
      const placeholders = rows.map(() => "?").join(", ");
      const found = rt.db.prepare(`SELECT id, execution_tier FROM v3_transfers WHERE id IN (${placeholders}) AND execution_tier IS NOT NULL`)
        .all(...rows.map(r => r.id)) as { id: number; execution_tier: string }[];
      for (const f of found) tiers.set(f.id, f.execution_tier);
    } catch { /* older schema */ }
  }
  if (json) {
    const items = rows.map(row => ({
      ...row,
      ...(tiers.has(row.id) ? { execution_tier: tiers.get(row.id) } : {}),
    }));
    io.out(JSON.stringify({ transfers: summary.transfers, bytes: summary.bytes, secrets_removed: summary.redactions, cost_usd: usd(summary.costMicros), by_outcome: summary.byOutcome, items }));
    return 0;
  }
  const lines = [`${summary.transfers} transfers, ${summary.bytes} bytes, ${summary.redactions} secrets removed, ${dollars(summary.costMicros)}.`];
  for (const row of rows) {
    const tier = tiers.get(row.id);
    const tierTag = tier ? `  [${tier}]` : "";
    lines.push(`  ${when(row.ts)}  ${row.direction === "to_provider" ? "sent to" : row.direction === "to_harness" ? "returned to" : row.direction === "to_relay" ? "relayed to" : "received from"} ${row.destination}` +
      `${row.model ? ` (${row.model})` : ""}${tierTag}  ${row.bytes} bytes  ${row.redactions} removed  ${row.outcome}${row.costMicros ? `  ${dollars(row.costMicros)}` : ""}  ${row.sha256}`);
  }
  if (rows.length) lines.push("`align sent --show <sha256>` prints the exact bytes of one transfer.");
  io.out(lines.join("\n"));
  return 0;
}

function undoCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): number {
  const cwd = flagValue(args, "--cwd") ?? process.cwd();
  noMore(args);
  const rt = existing(env, deps);
  const result = undoLast(rt.db, rt.cfg.home, repoIdentity(cwd).top, rt.cfg.now());
  const lines = [`Restored ${result.restored.length} ${result.restored.length === 1 ? "file" : "files"}.`, ...result.restored.map(file => `  ${file}`)];
  // Each file says why it was left: edited since, no longer a regular file, or its saved copy could not be used.
  if (result.not_restored.length) lines.push("Left as they are:", ...result.not_restored.map(file => `  ${file.path}: ${file.reason}`));
  io.out(lines.join("\n"));
  return 0;
}

interface KnownPerson { readonly person: string; readonly label: string; readonly rules: readonly PersonRuleView[]; readonly unread: readonly Named[] }
/**
 * The one person a name, email address or id points to among the people you have a saved permission for, on this
 * computer or on the Align server. `unread` names the workspaces whose list on the server could not be read. With
 * nobody there the command ends, or with `orNull` the caller looks further.
 */
async function personNamed(relay: Relay, wanted: string): Promise<KnownPerson>;
async function personNamed(relay: Relay, wanted: string, orNull: boolean): Promise<KnownPerson | null>;
async function personNamed(relay: Relay, wanted: string, orNull = false): Promise<KnownPerson | null> {
  const key = wanted.trim().toLowerCase();
  const there = await serverRules(relay);
  const rules = [...personRules(relay), ...there.rules].filter((rule) => {
    const label = rule.person.toLowerCase();
    return rule.person_id === wanted.trim() || label === key || label.startsWith(`${key} (`) || label.endsWith(`(${key})`);
  });
  if (rules.length > 0 && rules.every(r => r.person_id === rules[0].person_id)) {
    return { person: rules[0].person_id, label: rules[0].person, rules, unread: there.unread };
  }
  if (rules.length > 0) throw new Stop("More than one person matches that name.", "Use the email address that `align permissions` shows.");
  if (orNull) return null;
  throw new Stop(there.unread.length === 0 ? "You have no saved permission for a person with that name or address."
    : "This computer has no saved permission for a person with that name or address, and the Align server did not answer.",
  "Run `align permissions` to see who you said yes to.");
}

/**
 * The one member of your workspaces that a name, email address or id points to, and where. For someone you have no
 * saved permission for, such as a person whose request you accepted once.
 */
async function memberNamed(relay: Relay, wanted: string): Promise<{ person: string; label: string; workspaces: string[] }> {
  const found: { one: Named; workspace: string }[] = [];
  let why: unknown = new Stop("This computer is not paired with a workspace.", "Run `align status`.");
  for (const { id } of relay.options.workspaces()) {
    try { found.push({ one: resolvePerson(await directory(relay, id), wanted), workspace: id }); } catch (error) { why = error; }
  }
  if (found.length === 0) throw why;
  if (found.some(f => f.one.id !== found[0].one.id)) throw new Stop("More than one person matches that name.", "Use their email address.");
  return { person: found[0].one.id, label: found[0].one.label, workspaces: found.map(f => f.workspace) };
}

/**
 * The repositories with a saved permission that a folder stands for: the one that is there now, and those that
 * `align permissions` lists under this folder although it was deleted or now holds another one. Null when there is none.
 */
function repositoriesAt(rt: V3Runtime, folder: string): string[] | null {
  const asked = path.resolve(folder);
  const named = new Set([asked, realDir(asked), path.join(realDir(path.dirname(asked)), path.basename(asked))]);
  let now: string | null = null;
  try { now = repoIdentity(folder).repoId; } catch { /* nothing is there, or no repository */ }
  const found = listRules(rt.db).filter(r => r.kind === "repo" && (r.subject === now || named.has(repoFolder(rt.db, r.subject) ?? "")));
  return found.length ? [...new Set(found.map(r => r.subject))] : null;
}

async function revoke(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const all = flag(args, "--all");
  const person = flagValue(args, "--person");
  const target = args.shift();
  noMore(args);
  if (Number(all) + Number(person !== undefined) + Number(target !== undefined) !== 1) {
    throw new Stop("Name one repository folder, or pass --person <name or email>, or pass --all.", "Run `align permissions` to see your saved permissions.", 2);
  }
  const rt = existing(env, deps);
  const repositories = target === undefined ? null : repositoriesAt(rt, target);
  // Only a repository on this computer has nothing to do with the server.
  const before = repositories || (target !== undefined && fs.existsSync(target)) ? null : await finishEarlierOff(rt, deps);
  if (person !== undefined) {
    if (before?.lines.length) { io.out(before.lines.join("\n")); return 1; }
    if (before?.finished) { io.out("`align off` ended every saved permission, and the Align server has confirmed it now."); return 0; }
    const relay = needRelay(rt, deps);
    const who = await personNamed(relay, person);
    const open = new Map(who.unread.map(w => [w.id, w]));
    let count = 0;
    for (const [id, label] of new Map(who.rules.map(r => [r.workspace_id, r.workspace]))) {
      count += await revokePerson(relay, { workspace: id, person: who.person });
      const there = await endServerRules(relay, id, who.person);
      count += there.ended;
      if (!there.confirmed) open.set(id, { id, label });
    }
    const ended = `Ended ${count} saved ${count === 1 ? "permission" : "permissions"} for ${who.label}`;
    if (open.size === 0) { io.out(`${ended}. The next request to or from them shows the approval window.`); return 0; }
    io.out([`${ended} on this computer. ${NOT_CONFIRMED}`, ...pagesFor(relay, [...open.values()])].join("\n"));
    return 1;
  }
  if (!all) {
    let ended = 0;
    for (const subject of repositories ?? [repoIdentity(target!).repoId]) {
      ended += revokeRules(rt.db, { kind: "repo", subject }, "revoked_by_person", rt.cfg.now());
    }
    io.out(ended === 0 ? "There was no saved permission to end." : endedText(ended));
    return 0;
  }
  // Everything ends on this computer first, which is what stops a send, and then on the Align server.
  let relay: Relay | null = null;
  let people: OnePerson[] = [];
  try {
    relay = relayOf(rt, deps);
    if (relay) people = peopleHere(relay);
  } catch { /* the local rules still end below */ }
  let ended = listRules(rt.db).length + before!.ended;
  revokeRules(rt.db, {}, "revoked_by_person", rt.cfg.now());
  const lines = [...before!.lines];
  let open: Named[] = [];
  if (relay) {
    open = relay.options.workspaces().map(w => ({ id: w.id, label: w.name }));
    try {
      const there = await endPeopleOnServer(relay, people);
      ended += there.ended;
      open = there.open;
    } catch { /* what the server did not confirm is named below */ }
    if (open.length) lines.push(NOT_CONFIRMED, ...pagesFor(relay, open));
  } else if (readRelayLink(rt.cfg.home)) lines.push(SIGNED_OUT_PERMISSIONS);
  io.out([ended === 0 ? `There was no saved permission to end${lines.length ? " on this computer" : ""}.` : endedText(ended), ...lines].join("\n"));
  return lines.length ? 1 : 0;
}
const NOT_CONFIRMED = "The Align server did not confirm that nothing is left there, so a permission given in the browser may still stand. " +
  "Run this command again, or use Remove under Always allowed:";
const endedText = (n: number): string => `Ended ${n} saved ${n === 1 ? "permission" : "permissions"}. ` +
  `Work in progress under ${n === 1 ? "it" : "them"} is discarded, and the next request shows the approval window.`;

const GIVEN: Record<PersonRuleView["given"], string> = {
  here: "",
  browser: ", given in the browser",
  elsewhere: ", given on another computer or before this one was set up again",
  ended_here: ", ended on this computer, which the Align server has not confirmed yet",
};
/** One permission for a person, on one line. */
function personLine(p: PersonRuleView): string {
  const drafts = !p.draft_branch ? "" : p.given === "here"
    ? ", and their change requests are drafted on a new branch without touching your working files"
    : `. Their change requests are not drafted here until you run \`align drafts ${personArg(p.person)} on\``;
  return `  ${p.person} in ${p.workspace}: ${p.direction === "send" ? "you may send to them" : "they may send to you"} (${p.actions.join(", ")})` +
    `${GIVEN[p.given]}${p.registered ? "" : ", not yet registered with the server"}${drafts}`;
}

async function permissionsCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  if (args[0] === "remove") {
    const rest = args.slice(1);
    if (rest.length === 1 && !rest[0].startsWith("--") && !fs.existsSync(rest[0])) {
      const rt = existing(env, deps);
      if (!repositoriesAt(rt, rest[0]) && (relayOf(rt, deps) || readRelayEnding(rt.cfg.home))) return await revoke(["--person", rest[0]], env, deps, io);
    }
    return await revoke(rest, env, deps, io);
  }
  const json = flag(args, "--json");
  noMore(args);
  const rt = existing(env, deps);
  const before = await finishEarlierOff(rt, deps);
  const repoPermissions = listRules(rt.db).filter(r => r.kind === "repo").map(rule => describeRule(rt, rule));
  const relay = (() => { try { return relayOf(rt, deps); } catch { return null; } })();
  // The server first: reading it also ends here what was removed in the browser.
  const there = relay ? await serverRules(relay) : { rules: [], unread: [] };
  const people = relay ? [...personRules(relay), ...there.rules] : [];
  if (json) {
    io.out(JSON.stringify({ repositories: repoPermissions, people,
      not_read: [...before.open, ...there.unread.map(w => ({ ...w, page: inboxPage(relay!, w.id) }))]
        .map(w => ({ workspace_id: w.id, workspace: w.label, page: w.page })) }));
    return 0;
  }
  const missing = relay && there.unread.length
    ? ["The Align server did not answer, so permissions given in the browser are not listed for:", ...pagesFor(relay, there.unread)]
    : !relay && readRelayLink(rt.cfg.home) ? [SIGNED_OUT_PERMISSIONS] : before.lines;
  if (before.ended) io.out(`${before.ended} saved ${before.ended === 1 ? "permission was" : "permissions were"} left on the Align server when \`align off\` ran. The server has ended ${before.ended === 1 ? "it" : "them"} now.`);
  if (!repoPermissions.length && !people.length) {
    io.out([missing.length ? "No saved permissions on this computer."
      : "No saved permissions yet. The first request in a repository or with a person shows the approval window.", ...missing].join("\n"));
    return 0;
  }
  const lines: string[] = [];
  if (repoPermissions.length) {
    lines.push("Repositories:");
    for (const rule of repoPermissions) {
      lines.push(`  ${String(rule.folder ?? "a repository whose folder is not known")}: ${rule.scope === "always" ? "always" : "one request"}, results return to ${(rule.returns_to as string[]).join(", ") || "nobody"}, since ${String(rule.since)}`);
    }
  }
  if (people.length) {
    lines.push("People:", ...people.map(personLine));
  }
  lines.push(...missing, "Run `align permissions remove <folder|person>` or `align permissions remove --all` to end a saved permission.");
  io.out(lines.join("\n"));
  return 0;
}

// ---- requests between people ---------------------------------------------------------------------------------------

/** Why nothing new comes to this computer now, with the command that changes it, or null when the service fetches requests. */
async function notFetching(rt: V3Runtime, deps: V3CliDeps, so = "nothing new is fetched"): Promise<string | null> {
  if (rt.paused()) return `Align is paused, so ${so}. Run \`align resume\` to go on.`;
  const health = await (deps.health ?? (() => daemonHealth(path.dirname(rt.cfg.home))))();
  return health ? null : `Align is not running on this computer, so ${so}. Start it with \`align supervise up\` and leave it running.`;
}

/** `align inbox <id>`: the text of one request as it is stored on this computer. */
function printRequest(relay: Relay, id: string, json: boolean, io: Io, idle: string | null): number {
  const one = requestHere(relay, id);
  if (!one) throw new Stop("There is no request with that id on this computer.", idle ?? "Run `align inbox` to list them.");
  const { entry, title, summary, text } = one;
  if (text === null) {
    throw new Stop(`${title}. Its text is not on this computer. ${entry.note}`,
      `${entry.state === "waiting" ? "Its text comes here after you approve it. " : ""}${idle && ["waiting", "accepted", "ready"].includes(entry.state) ? `${idle} ` : ""}Its summary says: ${sanitizeDetail(summary)}`);
  }
  const unseen = unseenNote(text);
  if (json) io.out(JSON.stringify({ ...entry, summary, text }));
  else io.out([`${title}, ${entry.bytes} bytes. ${entry.note}${unseen ? ` ${unseen}` : ""}`, `Summary: ${sanitizeDetail(summary)}`, "", sanitizeDetail(text)].join("\n"));
  return 0;
}

async function requestsCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const json = flag(args, "--json");
  const id = args.shift();
  noMore(args);
  if (id !== undefined) requirePerson("align inbox <id>", env, deps);
  const rt = existing(env, deps), relay = needRelay(rt, deps), idle = await notFetching(rt, deps);
  if (id !== undefined) return printRequest(relay, id, json, io, idle);
  const received = inbox(relay), sent = outbox(relay), people = personRules(relay);
  if (json) { io.out(JSON.stringify({ ...relayStatus(relay), fetching: idle === null, received, sent, people })); return 0; }
  // Without the service an empty list says nothing about what others sent.
  const lines = [...(idle ? [idle] : []), received.length ? "Sent to you:" : idle ? "No request has reached this computer." : "Nobody has sent you a request."];
  // A summary is the sender's own words, so it is shown to a person and never where an agent reads the output.
  const present = isPersonPresent(env, deps);
  for (const r of received) {
    lines.push(`  ${r.request_id}  ${when(r.received_at)}  ${r.action} from ${r.from} in ${r.workspace}  ${r.bytes} bytes  ${r.note}`);
    const summary = present ? requestHere(relay, r.request_id)?.summary : undefined;
    if (summary) lines.push(`      ${sanitizeDetail(summary)}`);
  }
  if (received.length) lines.push("  `align inbox <id>` prints the text of one, in your own terminal.");
  lines.push(sent.length ? "Sent by you:" : "You have not sent a request.");
  for (const r of sent) lines.push(`  ${r.request_id}  ${when(r.created_at)}  ${r.action} to ${r.to} in ${r.workspace}  ${r.bytes} bytes  ${r.note}`);
  lines.push(people.length ? "People you said yes to on this computer:" : "You have no saved permission for a person on this computer.", ...people.map(personLine),
    "`align permissions` also lists the ones you gave in the browser.");
  io.out(lines.join("\n"));
  return 0;
}

/**
 * `align approve ap_...`: an approval the background service has no terminal to ask in. It is shown and signed here,
 * by the same helper and with the same text the service would have used. Without an id, list what waits. False when no
 * id was given and nothing waits.
 */
async function approveInTerminal(id: string | undefined, rt: V3Runtime, io: Io): Promise<boolean> {
  const { cfg, db } = rt;
  const waiting = waitingApprovals(db, cfg.home, cfg.now());
  if (id === undefined) {
    if (waiting.length === 0) return false;
    io.out(["Waiting for your answer:", ...waiting.map(w => {
      const left = Math.max(1, Math.round((w.challenge.expiresAt - cfg.now()) / 1000));
      return `  align approve ${w.id}   ${w.challenge.statement.split("\n", 1)[0]} (${left} seconds left)`;
    })].join("\n"));
    return true;
  }
  const one = waiting.find(w => w.id === id || w.challenge.id === id);
  if (!one) {
    if (rt.stopped() === "v3_off") throw new Stop("Align is off, and turning it off ended every open approval.", "Run `align on`, then ask again from your coding app.");
    throw new Stop("No approval with that id is waiting. It was answered, or its two minutes ended.", "Ask again from your coding app, then run the command it gives you.");
  }
  const outcome = await rt.helper.decide(one.challenge);
  if (outcome.status === "unavailable") {
    throw new Stop("The approval could not be shown in this terminal, so nothing was approved.", "Run this command yourself in a terminal on this machine, outside a coding app.");
  }
  if (outcome.status === "timeout") throw new Stop("The two minutes ended, so nothing was approved.", "Ask again from your coding app.");
  const taken = await answerApproval(cfg.home, one, outcome);
  if (taken === "gone" || cfg.now() >= one.challenge.expiresAt) {
    // Another terminal may have answered it, so what came of it is not known here.
    throw new Stop("The request no longer waited when your answer arrived, so this answer changed nothing.",
      "`align sent` shows whether something was sent. If not, ask again from your coding app.");
  }
  if (outcome.status === "cancelled") {
    io.out("Not approved. Nothing was sent.");
    return true;
  }
  io.out("Your approval was handed to the request that was waiting.");
  return true;
}

/** A Mission Control held send id (B7: "ea_" + 12 hex). */
const HELD_SEND_ID = /^ea_[0-9a-f]{12}$/;

async function decideCommand(command: string, args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const id = args.shift();
  noMore(args);
  if (command === "approve" && (id === undefined || /^(?:ap|ch)_/.test(id))) {
    requirePerson("align approve", env, deps);
    if (await approveInTerminal(id, existing(env, deps), io)) return 0;
  }
  if (!id) throw new Stop("Give the request id.", "Run `align inbox` to list them.", 2);
  // A Mission Control held send (ea_ + 12 hex, engine/actions.ts) is approved or denied by its own commands, never
  // through the relay, so the id stops here before any relay call.
  if (HELD_SEND_ID.test(id)) throw new Stop("That is a held send.", `Run align ${command === "approve" ? "approve-action" : "deny-action"} ${id}.`, 1);
  if (command === "approve") requirePerson("align approve", env, deps);
  const rt = existing(env, deps), relay = needRelay(rt, deps);
  const entry = command === "approve" ? await approve(relay, id) : command === "decline" ? await decline(relay, id) : await withdraw(relay, id);
  // An accepted request is delivered or fetched by the service, so a person whose service is stopped is told.
  const idle = command === "approve" && (entry.state === "accepted" || entry.state === "ready") ? await notFetching(rt, deps) : null;
  io.out([`${entry.request_id}: ${entry.note}`, ...(idle ? [idle] : [])].join("\n"));
  return 0;
}

async function draftsCommand(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const folder = flagValue(args, "--repo");
  const person = args.shift();
  const state = args.shift();
  noMore(args);
  if (!person || (state !== "on" && state !== "off") || (state === "off" && folder !== undefined)) {
    throw new Stop("Name a person, then on or off.", "For example `align drafts ann@example.com on`, or `align drafts ann@example.com on --repo <folder>` to say where.", 2);
  }
  if (state === "on") requirePerson("align drafts ... on", env, deps);
  const rt = existing(env, deps);
  const relay = needRelay(rt, deps);
  const known = await personNamed(relay, person, state === "on");
  const who = known ?? { ...await memberNamed(relay, person), rules: [] };
  const received = (workspace: string) => who.rules.filter(r => r.direction === "receive" && r.workspace_id === workspace);
  const places = [...new Set("workspaces" in who ? who.workspaces : who.rules.map(r => r.workspace_id))];

  if (state === "off") {
    const drafted = places.filter(workspace => received(workspace).some(r => r.draft_branch));
    // What they may already send stays as it was given, in the browser or here.
    for (const workspace of drafted) {
      const kinds = new Set(received(workspace).flatMap(r => r.actions));
      await setDraftBranch(relay, { workspace, person: who.person, on: false, actions: ALL_ACTIONS.filter(a => kinds.has(a)) });
    }
    for (const workspace of places) setDraftRepo(relay, workspace, who.person, null);
    io.out(`Change requests from ${who.label} are ${drafted.length ? "no longer" : "not"} drafted.`);
    return 0;
  }

  let picked: { readonly id: string; readonly workspace: string } | null = null;
  if (folder !== undefined) {
    const repo = repoIdentity(folder);
    const workspace = relay.options.folderWorkspace?.(repo.top);
    if (!workspace) {
      throw new Stop(`${folder} is not in a folder you share with a workspace, and drafts are only made in one that is.`,
        "Share it with `align share --dir <folder> --workspace <name> --goal <goal or none>`, then run this command again.");
    }
    picked = { id: repo.repoId, workspace };
  }
  const receiving = places.filter(workspace => received(workspace).length > 0);
  const lines: string[] = [];
  let inLine = 0;
  for (const workspace of picked ? [picked.workspace] : receiving.length ? receiving : places) {
    if (!received(workspace).some(r => r.given === "here" && r.draft_branch && r.actions.includes("change"))) {
      // What they may already send stays as it was given. A draft needs change requests too.
      const kinds = new Set([...received(workspace).flatMap(r => r.actions), "change"]);
      await setDraftBranch(relay, { workspace, person: who.person, on: true, actions: ALL_ACTIONS.filter(a => kinds.has(a)) });
    }
    if (picked) setDraftRepo(relay, workspace, who.person, picked.id);
    const label = relay.options.workspaces().find(w => w.id === workspace)?.name ?? workspace;
    const target = draftTargetFor(rt, relay, { workspace_id: workspace, person_id: who.person, person: who.label });
    if ("why" in target) {
      lines.push(`Drafts are on for change requests from ${who.label} in ${label}, but none can be made yet: ${target.why}`);
      draftAgain(relay, workspace, who.person, `No draft was made: ${target.why}`);
      continue;
    }
    lines.push(`A change request from ${who.label} in ${label} is now drafted on a new branch in ${path.basename(target.folder)}, starting from your last commit. Your working files are not touched.`);
    const again = draftAgain(relay, workspace, who.person);
    if (again > 0) lines.push(again === 1 ? "The request that was left undrafted is drafted next." : `The ${again} requests that were left undrafted are drafted next, one at a time.`);
    inLine += again;
  }
  const idle = inLine > 0 ? await notFetching(rt, deps, "no draft is made") : null;
  io.out([...lines, ...(idle ? [idle] : [])].join("\n"));
  return 0;
}

async function limit(args: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps, io: Io): Promise<number> {
  const given = args.shift();
  noMore(args);
  const amount = Number(given?.replace(/^\$/, ""));
  if (given === undefined || !Number.isFinite(amount) || amount <= 0 || amount > 10_000) {
    throw new Stop("Give the daily limit in dollars, for example `align limit 10`.", "Run `align help`.", 2);
  }
  requirePerson("align limit", env, deps);
  const rt = existing(env, deps);
  const { cfg, db } = rt;
  const next = Math.round(amount * 1_000_000);
  let signed: SignedDecision | undefined;
  const current = standingLimitMicros(db, cfg);
  if (next > current) {
    // Raising what may be spent needs the person at the Mac, the same as the first request in a repository, also when
    // the new amount was approved once before. The decision is signed for this exact amount and kept with the limit,
    // which is rechecked each time it is read.
    const decided = await requestDecision(db, cfg, rt.helper, {
      kind: "raise_limit",
      statement: standingLimitStatement({ currentUsd: dollars(current), newUsd: dollars(next) }),
      scope: { what: limitScope({ day: null, micros: next }), item: null },
    });
    if (typeof decided === "string") throw new Stop("The limit was not raised, because the change was not approved in the window.", "Run the command again and approve it.");
    signed = decided.signed;
  }
  if (!setDailyLimit(db, cfg, next, signed)) throw new Stop("The limit could not be saved.", "Check free disk space and the permissions of the Align folder.");
  io.out(`The daily limit is ${dollars(next)}. It applies from the next request.`);
  return 0;
}

// ---- Entry ---------------------------------------------------------------------------------------------------------

/** Run one top-level Align control command (or legacy `align v3` command). `env` carries the Align home. Returns the process exit code. */
export async function v3Command(argv: string[], env: NodeJS.ProcessEnv, deps: V3CliDeps = {}): Promise<number> {
  const io: Io = {
    out: deps.out ?? (text => { process.stdout.write(`${text}\n`); }),
    err: deps.err ?? (text => { process.stderr.write(`${text}\n`); }),
  };
  const [command, ...args] = argv;
  try {
    switch (command) {
      case undefined: case "help": case "--help": case "-h": io.out(V3_USAGE.trimEnd()); return 0;
      case "on": return await on(args, env, deps, io);
      case "sandbox": return await sandboxCommand(args, env, deps, io);
      case "off": return await off(args, env, deps, io);
      case "status": return await status(args, env, deps, io);
      case "pause": return await pauseCommand(args, env, deps, io);
      case "resume": return await resumeCommand(args, env, deps, io);
      case "inbox": case "requests": return await requestsCommand(args, env, deps, io);
      case "approve": case "decline": case "withdraw": return await decideCommand(command, args, env, deps, io);
      case "drafts": return await draftsCommand(args, env, deps, io);
      case "sent": case "receipt": return receipt(args, env, deps, io);
      case "undo": return undoCommand(args, env, deps, io);
      case "permissions": return await permissionsCommand(args, env, deps, io);
      case "revoke": return await revoke(args, env, deps, io);
      case "limit": return await limit(args, env, deps, io);
      default: throw new Stop(`There is no command named ${command}.`, "Run `align help`.", 2);
    }
  } catch (err) {
    if (err instanceof Stop) { io.err(`align: ${err.message} ${err.next}`); return err.exit; }
    if (err instanceof V3Refusal) { io.err(`align: ${err.message} ${err.next}`); return 1; }
    throw err;
  }
}
