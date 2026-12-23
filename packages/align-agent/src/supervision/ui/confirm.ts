// How a person confirms a loosening they start from Mission Control's own surfaces (`/ui` in the browser popover and
// `align top`, PLAN PR 6 task 6, B10): the confirmation mode of this machine, the port align-d asks, and the exact
// command a person runs in their own terminal when this machine cannot confirm in a window.
//
// Modes:
//   touch_id     a Mac whose approval key (<supervision home>/approvals, D32) was set up with Touch ID. align-d shows
//                the approval window itself, through engine/confirm.ts v3ApprovalPort, and the signed answer is the
//                person proof (the caller records it with actor human_ui and applies it).
//   terminal     Linux, and a Mac without a Touch ID key: the surface shows terminalCommand and the person runs it.
//   remote_only  Windows with Slack settings in place. `align remote slack setup` itself needs a confirmation, which
//                Windows refuses (engine/confirm.ts windowsOverrideText), so only a Windows machine that already holds
//                Slack settings reaches this mode, and the text promises no phone approval (B7, the CLI's
//                WINDOWS_RELAX_TEXT).
//   none         anything else (Windows without Slack settings, an unknown platform): nothing here can approve. Windows
//                gets the CLI's Windows sentence; another platform gets UI_NO_KEY_CONFIRM_TEXT, which names no Windows.
//
// align-d never falls back to agentMayRead or requirePersonFor here: whether a person sits at a terminal is not a
// question align-d can answer, and only the approval window's signed answer counts. Nothing in this file starts a
// program; the approval window program is started by v3ApprovalPort, inside align-d, only in touch_id mode.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DaemonContext } from "../daemon.ts";
import {
  approvalsHome, HELPER_OUTDATED_TEXT, OVERRIDE_LABELS, v3ApprovalPort, WINDOWS_RELAX_TEXT,
  type ApprovalPort, type CliOverrideCommand, type ConfirmedRelax, type ConfirmRefusal, type ModeDraft, type RelaxRequest,
} from "../engine/confirm.ts";
import { MISSION_ID } from "../engine/missions.ts";
import { LOCK_OWN, type LockOwn } from "../engine/own-args.ts";
import { readSlackConfig } from "../remote/config.ts";
import { canonicalJson } from "../v3/canonical.ts";
import { currentEnrollment } from "../v3/rules.ts";

export type ConfirmMode = "touch_id" | "terminal" | "remote_only" | "none";
export const CONFIRM_MODES: readonly ConfirmMode[] = Object.freeze(["touch_id", "terminal", "remote_only", "none"]);

/** What a confirmation from a surface came to. `proof` is the signed answer to record (engine/confirm.ts recordConfirmation). */
export type UiConfirmResult =
  | { readonly ok: true; readonly proof: ConfirmedRelax }
  | { readonly ok: false; readonly reason: "declined" | "expired" | "unavailable" | "failed"; readonly message: string };

export interface UiConfirmPort {
  /** This machine's confirmation mode now (read again at most every MODE_CACHE_MS). */
  mode(): ConfirmMode;
  /** Ask the person, in touch_id mode only; every other mode answers `unavailable` without asking anything. Never throws. */
  confirm(req: RelaxRequest): Promise<UiConfirmResult>;
}

/** How long mode() keeps its answer before it reads the approval key and the Slack settings again. */
export const MODE_CACHE_MS = 5_000;

/**
 * The reply for Windows, where nothing on this computer can approve (D21): B7's shared "Windows relax refusal", the same
 * sentence the CLI gives (engine/confirm.ts WINDOWS_RELAX_TEXT). It promises no phone approval and no other machine:
 * `align remote slack setup` is refused on Windows, and the ledger and the key are local to this machine, so neither
 * route can approve what this machine holds.
 */
export const UI_WINDOWS_CONFIRM_TEXT = WINDOWS_RELAX_TEXT;
/** Any other platform with no approval key (not darwin, linux or win32): nothing here can approve, and it is not Windows. */
export const UI_NO_KEY_CONFIRM_TEXT =
  "Approving needs an approval key, and Align has none for this kind of computer yet, so nothing here can approve this.";
/** A Mac with no Touch ID approval key: the person runs the command in their terminal. */
export const UI_MAC_TERMINAL_TEXT =
  "This Mac has no Touch ID approval key set up, so this window cannot approve. Run the command shown in your own terminal; it asks for your approval key.";
/** Linux: the approval key is confirmed at the terminal. */
export const UI_TERMINAL_TEXT = "Approving here needs Touch ID, which this computer does not have. Run the command shown in your own terminal; it asks for your approval key.";
/** touch_id: the approval window opens on this Mac. */
export const UI_TOUCH_ID_TEXT = "Confirm with Touch ID on this Mac.";
/** A second approval while one window is already open. */
export const UI_CONFIRM_BUSY_TEXT = "Another approval is already waiting on this Mac. Answer that one first.";

const REFUSAL_RESULTS: Readonly<Record<ConfirmRefusal, { reason: "declined" | "expired" | "unavailable" | "failed"; message: string }>> = Object.freeze({
  cancelled: { reason: "declined", message: "You declined, so nothing changed." },
  expired: { reason: "expired", message: "The approval window closed before you answered, so nothing changed." },
  not_enrolled: { reason: "unavailable", message: UI_MAC_TERMINAL_TEXT },
  not_person: { reason: "unavailable", message: UI_MAC_TERMINAL_TEXT },
  unsupported_platform: { reason: "unavailable", message: UI_WINDOWS_CONFIRM_TEXT },
  helper_outdated: { reason: "unavailable", message: HELPER_OUTDATED_TEXT },
  invalid: { reason: "failed", message: "The approval did not verify, so nothing changed." },
});

// ---- Reading the mode -----------------------------------------------------------------------------------------------

const isRegularFile = (file: string): boolean => {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};

/**
 * True when the approval key in <supervisionHome>/approvals was set up with Touch ID (or before assurances were
 * recorded, which only Touch ID did). Reads approvals/state.db read-only when it is a regular file; creates nothing.
 * Never throws.
 */
export function touchIdEnrolled(supervisionHome: string): boolean {
  const file = path.join(approvalsHome(supervisionHome), "state.db");
  if (!isRegularFile(file)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    const e = currentEnrollment(db);
    return e !== null && (e.assurance === undefined || e.assurance === "touch-id");
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

/**
 * True when <supervisionHome>/remote/slack.json holds valid, private, turned-on Slack settings that name at least one
 * approver (remote/config.ts readSlackConfig). Whether align-d trusts them (their setup approval) is the remote
 * worker's check; this only says the person set a phone up to approve from. Never throws.
 */
export function remoteApprovalsConfigured(supervisionHome: string, platform: NodeJS.Platform): boolean {
  try {
    const r = readSlackConfig(supervisionHome, platform);
    return r.state === "ok" && r.cfg.enabled === true && r.cfg.allowed_user_ids.length > 0;
  } catch {
    return false;
  }
}

export interface ConfirmProbes {
  readonly touchId?: (supervisionHome: string) => boolean;
  readonly remote?: (supervisionHome: string, platform: NodeJS.Platform) => boolean;
}

/** The confirmation mode of a supervision home on a platform (see the top of this file). Never throws. */
export function confirmModeFor(supervisionHome: string, platform: NodeJS.Platform, probes: ConfirmProbes = {}): ConfirmMode {
  const touchId = probes.touchId ?? touchIdEnrolled;
  const remote = probes.remote ?? remoteApprovalsConfigured;
  try {
    if (platform === "darwin") return touchId(supervisionHome) ? "touch_id" : "terminal";
    if (platform === "linux") return "terminal";
    if (platform === "win32") return remote(supervisionHome, platform) ? "remote_only" : "none";
  } catch {
    /* a probe that throws reads as the safe side below */
  }
  return platform === "darwin" || platform === "linux" ? "terminal" : "none";
}

/** What a surface tells the person about approving in this mode: how to confirm, or why it cannot here. */
export function confirmModeText(mode: ConfirmMode, platform: NodeJS.Platform): string {
  if (mode === "touch_id") return UI_TOUCH_ID_TEXT;
  if (mode === "terminal") return platform === "darwin" ? UI_MAC_TERMINAL_TEXT : UI_TERMINAL_TEXT;
  return platform === "win32" ? UI_WINDOWS_CONFIRM_TEXT : UI_NO_KEY_CONFIRM_TEXT;
}

// ---- The port align-d uses -------------------------------------------------------------------------------------------

export interface DaemonConfirmDeps extends ConfirmProbes {
  /** The approval port (tests). Default: engine/confirm.ts v3ApprovalPort over this supervision home. */
  readonly approval?: ApprovalPort;
  /** The clock mode() caches with (default Date.now). */
  readonly now?: () => number;
  /** The environment v3ApprovalPort reads (default process.env); ALIGN_HOME is set to the supervision home. */
  readonly env?: NodeJS.ProcessEnv;
}

const isProof = (v: unknown): v is ConfirmedRelax => {
  const p = v as Partial<ConfirmedRelax> | null;
  return !!p && typeof p === "object" && typeof p.method === "string" && typeof p.payload === "string" && typeof p.signature === "string"
    && typeof p.decided_at === "number" && Number.isFinite(p.decided_at);
};

/**
 * The confirmation port of align-d's `/ui` routes. mode() is confirmModeFor over the supervision home, kept for
 * MODE_CACHE_MS. confirm() reads the mode again, fresh, and asks the approval port only in touch_id mode, so align-d
 * never sets up a key (v3ApprovalPort enrolls a Mac with no key) and never opens a window on a machine that cannot
 * approve; any other mode answers `unavailable` with the sentence for that mode. One window at a time: a second
 * confirm() while one is open answers `unavailable` without asking. A refusal maps to declined (cancelled), expired,
 * unavailable (no key, Windows, an outdated window program) or failed (an answer that does not verify, a port that
 * throws). Never throws.
 */
export function daemonConfirmPort(ctx: Pick<DaemonContext, "layout">, platform: NodeJS.Platform, deps: DaemonConfirmDeps = {}): UiConfirmPort {
  const home = ctx.layout.home;
  const now = deps.now ?? Date.now;
  let cached: { at: number; mode: ConfirmMode } | null = null;
  let port: ApprovalPort | null = deps.approval ?? null;
  let inFlight = false;
  const read = (): ConfirmMode => confirmModeFor(home, platform, deps);
  const mode = (): ConfirmMode => {
    const t = now();
    if (cached && t >= cached.at && t - cached.at < MODE_CACHE_MS) return cached.mode;
    cached = { at: t, mode: read() };
    return cached.mode;
  };
  return Object.freeze({
    mode,
    async confirm(req: RelaxRequest): Promise<UiConfirmResult> {
      const m = read();
      cached = { at: now(), mode: m };
      if (m !== "touch_id") return { ok: false, reason: "unavailable", message: confirmModeText(m, platform) };
      if (inFlight) return { ok: false, reason: "unavailable", message: UI_CONFIRM_BUSY_TEXT };
      inFlight = true;
      try {
        port ??= v3ApprovalPort({ ...(deps.env ?? process.env), ALIGN_HOME: home }, { platform });
        let answer: unknown;
        try {
          answer = await port.confirm(req);
        } catch {
          answer = { refused: "invalid" };
        }
        if (answer && typeof answer === "object" && "refused" in answer) {
          const r = REFUSAL_RESULTS[(answer as { refused: ConfirmRefusal }).refused] ?? REFUSAL_RESULTS.invalid;
          return { ok: false, reason: r.reason, message: r.message };
        }
        if (!isProof(answer)) return { ok: false, ...REFUSAL_RESULTS.invalid };
        return { ok: true, proof: answer };
      } finally {
        inFlight = false;
      }
    },
  });
}

// ---- The command a person runs ---------------------------------------------------------------------------------------

export interface TerminalCommand {
  /** The command line as the person types it, starting with `align`, quoted for a POSIX shell. */
  readonly command: string;
  /** The words after `align`, for an in-process run (align top's runCli). */
  readonly argv: string[];
}

const HOUR = 3_600_000;
const MINUTE = 60_000;
const ACTION_ID = /^ea_[0-9a-f]{12}$/;
const WATCH_ID = /^wt_[0-9a-f]{16}$/;
/** Ids the CLI takes as one plain word (boundary ids, session ids). */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;
/** The CLI scopes of `align mode` (locks-cli.ts CLI_SCOPES): a workstream lock has no command. */
const CLI_SCOPES: ReadonlySet<string> = new Set(["session", "mission", "repo"]);
/** The longest --ttl the CLI reads (locks-cli.ts parseTtl: at most five digits). */
const TTL_UNITS_MAX = 99_999;
/**
 * The cli_override commands whose request names everything the command needs: the target is the one positional the
 * command takes, placed before its flags. The others (a home, a lane by name, settings with tokens, a budget resume's
 * reason) cannot be rebuilt from the request, so terminalCommand gives null for them.
 */
const OVERRIDE_TARGETS: Readonly<Partial<Record<CliOverrideCommand, RegExp>>> = Object.freeze({
  failover_auto_on: MISSION_ID,
  watch_cancel: WATCH_ID,
});

/** One shell word: left bare when it holds only safe characters, else single-quoted. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command line for the words after `align`. */
export function commandText(argv: readonly string[]): string {
  return ["align", ...argv.map(shellWord)].join(" ");
}

/** The words of a loosening command, from engine/own-args.ts LOCK_OWN (the one table of them). */
function own(words: LockOwn): string[] {
  const hit = LOCK_OWN.find((w) => w === words);
  if (!hit) throw new TypeError(`not a loosening command: ${words}`);
  return hit.split(" ");
}

/** A loosening command with its arguments: LOCK_OWN words, then `args`. */
export function ownCommand(words: LockOwn, ...args: string[]): TerminalCommand {
  const argv = [...own(words), ...args];
  return { command: commandText(argv), argv };
}

/** The parsed `what` of a request when it is canonical JSON of an object of the request's kind, else null. */
function whatOf(req: RelaxRequest): Record<string, unknown> | null {
  if (!req || typeof req.what !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(req.what);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if ((parsed as { kind?: unknown }).kind !== req.kind) return null;
    return canonicalJson(parsed) === req.what ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A --ttl value the CLI reads (30m, 2h, 7d) that lasts at least `ms`, or null when it would not fit. */
function ttlFor(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.ceil(ms / MINUTE);
  if (minutes % (24 * 60) === 0 && minutes / (24 * 60) <= TTL_UNITS_MAX) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0 && minutes / 60 <= TTL_UNITS_MAX) return `${minutes / 60}h`;
  if (minutes <= TTL_UNITS_MAX) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours <= TTL_UNITS_MAX) return `${hours}h`;
  const days = Math.ceil(hours / 24);
  return days <= TTL_UNITS_MAX ? `${days}d` : null;
}

function modeArgv(d: Partial<ModeDraft>, now: number): string[] | null {
  if (typeof d.scope !== "string" || !CLI_SCOPES.has(d.scope) || typeof d.target_id !== "string" || !d.target_id.trim()) return null;
  if (/[\u0000-\u001f\u007f]/.test(d.target_id)) return null;
  if (d.scope === "mission" && !MISSION_ID.test(d.target_id)) return null;
  let words: string[];
  if (d.mode === "unrestricted") words = own("mode unrestricted");
  else if (d.mode === "design_only" || d.mode === "draft_only" || d.mode === "gated") words = ["mode", d.mode.replace(/_/g, "-")];
  else return null;
  const argv = [...words, "--scope", d.scope, "--target", d.target_id];
  if (d.expires_at !== null && d.expires_at !== undefined) {
    const ttl = ttlFor(Number(d.expires_at) - now);
    if (ttl === null) return null;
    argv.push("--ttl", ttl);
  }
  if (d.allow_docs === 1) argv.push("--allow-docs");
  if (d.protect_main === 0) argv.push("--no-protect-main");
  return argv;
}

function overrideArgv(w: Record<string, unknown>): string[] | null {
  const command = w.command as CliOverrideCommand;
  const label = typeof command === "string" ? OVERRIDE_LABELS[command] : undefined;
  const pattern = typeof command === "string" ? OVERRIDE_TARGETS[command] : undefined;
  if (!label || !pattern || typeof w.target !== "string" || !pattern.test(w.target)) return null;
  const words = label.split(" ").slice(1);
  const flag = words.findIndex((x) => x.startsWith("-"));
  const at = flag === -1 ? words.length : flag;
  return [...words.slice(0, at), w.target, ...words.slice(at)];
}

/**
 * The exact command a person runs in their own terminal for what a relax request asks: the words come from
 * engine/own-args.ts LOCK_OWN (and engine/confirm.ts OVERRIDE_LABELS for cli_override), the arguments from the request.
 * The command asks for the person's approval key itself; it plans its own change from the ledger as it is then, so a
 * request that has gone stale is planned again rather than replayed. `now` turns a Mission Pass end into hours (1h to
 * 24h, rounded up) and a lock's end time into --ttl. Null when no command expresses the request: a malformed `what`,
 * `align mode off` (its request names the rows it ends, not the place), a workstream lock, a lock already past its end,
 * and the cli_override commands whose arguments the request does not carry (see OVERRIDE_TARGETS).
 * Examples: ["mission","pass","ms_x","24h"] is "align mission pass ms_x 24h"; ["fleet","call","off"].
 */
export function terminalCommand(req: RelaxRequest, now: number = Date.now()): TerminalCommand | null {
  const w = whatOf(req);
  if (!w) return null;
  let argv: string[] | null = null;
  switch (req.kind) {
    case "mission_pass": {
      if (typeof w.mission_id !== "string" || !MISSION_ID.test(w.mission_id) || typeof w.until !== "number" || !Number.isFinite(w.until)) return null;
      const hours = Math.min(24, Math.max(1, Math.ceil((w.until - now) / HOUR)));
      argv = [...own("mission pass"), w.mission_id, `${hours}h`];
      break;
    }
    case "boundary_remove":
      if (typeof w.boundary_id !== "string" || !PLAIN_ID.test(w.boundary_id)) return null;
      argv = [...own("boundary remove"), w.boundary_id];
      break;
    case "action_approve":
      if (typeof w.action_id !== "string" || !ACTION_ID.test(w.action_id)) return null;
      argv = [...own("approve-action"), w.action_id];
      break;
    case "fleet_resume":
      if (w.scope === "call_off") argv = own("fleet call off");
      else if (w.scope === "resume_all") argv = own("fleet resume-all");
      break;
    case "mode_relax": {
      const insert = w.insert as Partial<ModeDraft> | null | undefined;
      argv = insert && typeof insert === "object" ? modeArgv(insert, now) : null;
      break;
    }
    case "cli_override":
      argv = overrideArgv(w);
      break;
    default:
      argv = null;
  }
  if (!argv) return null;
  if (argv.some((a) => a !== a.trim() || !a || /[\u0000-\u001f\u007f]/.test(a))) return null;
  return { command: commandText(argv), argv };
}
