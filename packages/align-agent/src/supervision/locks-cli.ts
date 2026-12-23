// Mission Control lock commands (PLAN PR 3 task 15, spec 6.1): align mode, align boundary, align fleet,
// align approve-action and align deny-action (mc-cli.ts routes them here), and align mission pass (missionPassCommand,
// which mission-cli.ts routes `align mission pass` to).
//
// Tightening needs no person: a stricter mode (design-only, draft-only, gated), boundary add, fleet call on,
// fleet pause-all, mission pass off and deny-action. Such a row records human_cli when a person runs the command
// (personPresentIn) and agent_cli otherwise; an agent's mode or boundary ends on its own (2 hours by default, at most
// 24). Loosening needs the person and their signed confirmation (D34): mode off, mode unrestricted, a mode that ends a
// stricter row, boundary remove, approve-action, mission pass <n>h, fleet call off and fleet resume-all all run the
// person check, then confirmCli (one approval window; the "needs your key" text on any refusal), then
// applyRelaxAction, the one path that loosens (engine/relax.ts). On Windows, where Align has no approval key yet,
// every loosening command stops before any window (WINDOWS_RELAX_TEXT), and every lock needs an end time (--ttl,
// 1h to 30d, D21). A repository lock is keyed by the repository's git common dir, so it covers every worktree (D35).
//
// align fleet quiet-hours <HH:MM>-<HH:MM> | off (PR 5) sets or clears the local hours when desktop notices of medium
// and low severity are not shown: a person only (requirePersonFor, D28), with no approval window, because it changes
// only which notices pop up, never a lock. Neither form touches the lock mirror.
//
// Every write rewrites the lock mirror the hook clients read while align-d is down (writeLockMirror;
// applyRelaxAction does it itself). The ledger is <supervision home>/align.db, opened with openDb as align supervise
// control does; commands that only read, or that find nothing to change, never create it. After a fleet resume or an
// approval, align-d is asked to wake the sessions through its /wake route (wake-cli.ts); a missing socket or a 404
// counts as queued. A queued message reaches the session on its next turn only while align-d passes Align's messages
// on (--steering, read from its /health), so the text says which: delivered next turn, not delivered (tell the session
// yourself), or unknown because align-d did not answer.
//
// Exit codes: 0 ok, 1 refused or failed, 2 usage. User text says "lock" and "pause", never "latch".
import fs from "node:fs";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { openDb, stmt, type Db } from "./db/open.ts";
import { isPrivateSocket } from "./endpoint.ts";
import { denyAction, getAction, sendScreenOf, type ActionRow } from "./engine/actions.ts";
import { addBoundary, BOUNDARY_KINDS, boundaryLines, liveBoundaries, type BoundaryConfig, type BoundaryKind, type Enforcement } from "./engine/boundaries.ts";
import { confirmCli, v3ApprovalPort, v3ProofVerifier, windowsRelaxText, type ApprovalPort, type ClosableProofVerifier, type ProofVerifier } from "./engine/confirm.ts";
import { callOn, FLEET_WIN32_TEXT, parseQuietTime, pauseAll, QUIET_HOURS_SAME_TEXT, readFleet, readQuietHours, setQuietHours, type LiveSession } from "./engine/fleet.ts";
import { BOUNDARY_ADD_OPTIONS, MODE_OPTIONS } from "./engine/own-args.ts";
import { writeLockMirror } from "./engine/lock-mirror.ts";
import { steer } from "./engine/mailbox.ts";
import { AGENT_MODE_TTL_DEFAULT_MS, AGENT_MODE_TTL_MAX_MS, WIN32_LOCK_TTL_MAX_MS } from "./engine/mc-thresholds.ts";
import { getMission, MISSION_ID, missionForFolder } from "./engine/missions.ts";
import { effectiveRows, modeStatus, planModeRelax, revokePass, setMode, type ModeName, type ModeRow, type ScopeLevel, type Targets } from "./engine/modes.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "./engine/relax.ts";
import { redactSecrets, stripUnsafeText } from "./engine/text-checks.ts";
import { McStop, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import { goesOnText, pauseStops, workspaceReader } from "./ui/workspace.ts";
import { gitCommonDirFor, resolveRepo } from "./workstream.ts";
import { knownWorkstreamId } from "./engine/workstream-name.ts";

export interface LocksCliDeps {
  /** Where output goes, whole chunks with newlines (default process.stdout and process.stderr). */
  readonly out?: (t: string) => void;
  readonly err?: (t: string) => void;
  /** The clock rows are written with (default Date.now). */
  readonly now?: () => number;
  /** Whether a person runs this command (default: the terminal and agent marker check in mc-person.ts). */
  readonly personPresent?: boolean;
  /** The approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  readonly approval?: ApprovalPort;
  /** The verifier proofs are judged with (default v3ProofVerifier of the supervision home). */
  readonly verifier?: ProofVerifier;
  /** Ask align-d to wake sessions for queued messages (default: its /wake route over the private socket). */
  readonly wake?: (socket: string, messageIds: readonly string[]) => Promise<WakeResult>;
  /** Default process.platform. */
  readonly platform?: NodeJS.Platform;
  /** The lock mirror's atomic writer (tests inject a failing one). */
  readonly writeMirror?: (file: string, text: string) => void;
  /** The folder the command runs in (default process.cwd()). */
  readonly cwd?: string;
  /** Wall clock for the time spent in the approval window (default Date.now). */
  readonly clock?: () => number;
  /** The Align home, which knows in which sessions Align's hooks run (default: not asked). */
  readonly workspaceHome?: string;
}

/** The top-level commands this module serves (mc-cli.ts MC_COMMANDS names them too, without importing this file). */
export const LOCK_COMMANDS: ReadonlySet<string> = new Set(["mode", "boundary", "fleet", "approve-action", "deny-action"]);

/** Printed (exit 2) when a Windows lock is set without --ttl (D21). */
export const WIN32_TTL_TEXT = "On Windows a lock needs an end time. Add --ttl, for example --ttl 8h.";
/**
 * Printed after a gated lock is set on Windows. align-d runs there (PR 6: the named pipe and the Task Scheduler
 * service), so a call the lock holds is held for approval as elsewhere; but Windows has no approval key (D21), so the
 * person cannot approve it on this computer, and the lock cannot be ended sooner. design_only and draft_only refuse
 * those calls everywhere, so they need no note.
 */
export const WIN32_GATED_TEXT =
  "On Windows Align cannot take your approval on this computer yet, so a draft, send or push this lock holds for approval does not go out from here while it lasts, and the lock cannot be ended sooner.";
/**
 * Printed on stderr when the lock mirror could not be written after this command changed a lock. align-d enforces the
 * change from the ledger while it runs (on every platform, Windows included from PR 6); only the file the hooks read
 * while it is stopped is behind, so the command goes on.
 */
export const MIRROR_UNWRITTEN_SERVICE_TEXT =
  "Align saved the change, but could not write the file your coding apps read while its background service is stopped. The service enforces the change while it runs; run the command again to update that file.";

/** Queued (next_turn) for the session whose held send the person approved. */
export function approvedSendText(action_id: string): string {
  return `Your held send ${action_id} was approved. Make the same call again now; it is allowed once.`;
}

export const PASS_USAGE = `usage: align mission pass <mission id> <1h..24h|off> [--allow-software-key]

  <1h..24h>    let agents on that mission do local reversible work under a gated lock without asking, for that
               long (a person only, confirmed with their approval key)
  off          end the Mission Pass now (anyone may)

A mission id is ms_ and 16 more characters; align mission list shows them. The approval window names the mission and how
long; approve only what you started, because an agent can start a command that opens the window.
`;

const HOUR = 3_600_000;
const MODE_WORDS: Readonly<Record<ModeName, string>> = { design_only: "design only", draft_only: "draft only", gated: "gated", unrestricted: "unrestricted" };
const MODE_ARGS: Readonly<Record<string, ModeName | "off" | "status">> = {
  "design-only": "design_only", "draft-only": "draft_only", gated: "gated", unrestricted: "unrestricted", off: "off", status: "status",
};
const CLI_SCOPES: readonly ScopeLevel[] = ["session", "mission", "repo"];
const ENFORCEMENTS: readonly Enforcement[] = ["block", "approve", "observe"];

/** Ids and text from the ledger or the command line, as one plain line: control characters removed, clipped. */
function clean(s: unknown, n = 80): string {
  const t = stripUnsafeText(String(s ?? ""), false).trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

/** Text an agent wrote (a recipient, a subject, a preview), as the person is shown it: plain, secrets redacted, clipped. */
function shown(s: unknown, n: number): string {
  return clean(redactSecrets(stripUnsafeText(String(s ?? ""), false)), n);
}

/** An error message as a sentence. */
function sentence(s: string): string {
  const t = s.trim();
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
}

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A usage error: exit 2, the message, then the command's help lines. */
function usage(message: string): never {
  throw new McStop(message, 2);
}

// ---- One run ---------------------------------------------------------------------------------------------------------

class Run {
  readonly env: NodeJS.ProcessEnv;
  readonly deps: LocksCliDeps;
  readonly home: string;
  readonly now: number;
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  private db: Db | null = null;
  private ownVerifier: ClosableProofVerifier | null = null;

  constructor(env: NodeJS.ProcessEnv, deps: LocksCliDeps) {
    this.env = env;
    this.deps = deps;
    this.home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    this.now = this.clock();
    this.platform = deps.platform ?? process.platform;
    this.cwd = path.resolve(deps.cwd ?? process.cwd());
  }

  /** The current time on the command's clock. */
  clock(): number {
    return (this.deps.now ?? Date.now)();
  }

  out(line: string): void {
    (this.deps.out ?? ((t: string) => void process.stdout.write(t)))(`${line}\n`);
  }

  err(text: string): void {
    (this.deps.err ?? ((t: string) => void process.stderr.write(t)))(text);
  }

  /** Whether a person runs this command (personPresentIn with the injected answer, when there is one). */
  person(): boolean {
    return personPresentIn(this.env, this.deps.personPresent);
  }

  /** The ledger; null when it does not exist and `create` is false (nothing is created then). */
  ledger(create: boolean): Db | null {
    if (this.db) return this.db;
    const file = layout(this.home).db;
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    this.db = openDb(file);
    return this.db;
  }

  verifier(): ProofVerifier {
    if (this.deps.verifier) return this.deps.verifier;
    this.ownVerifier ??= v3ProofVerifier(this.home, this.deps.now ? { now: this.deps.now } : {});
    return this.ownVerifier;
  }

  /**
   * Rewrite the lock mirror after a write this command made itself (applyRelaxAction rewrites it on its own). When the
   * file cannot be written, it says so on stderr (MIRROR_UNWRITTEN_SERVICE_TEXT) and goes on: align-d enforces the
   * change from the ledger.
   */
  mirror(db: Db): void {
    if (writeLockMirror(db, this.home, this.verifier(), this.now, { platform: this.platform, report: false, ...(this.deps.writeMirror ? { write: this.deps.writeMirror } : {}) })) return;
    this.err(`${MIRROR_UNWRITTEN_SERVICE_TEXT}\n`);
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
    this.db = null;
    this.ownVerifier?.close();
  }
}

/** Print a stop the way mcCommand does (a usage stop adds the help lines) and return its exit code. */
function stopped(r: Run, err: unknown, help: string): number {
  if (!(err instanceof McStop)) throw err;
  r.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n${err.code === 2 && help.trim() ? `\n${help.trimEnd()}\n` : ""}`);
  return err.code;
}

// ---- Arguments -------------------------------------------------------------------------------------------------------

interface Parsed {
  pos: string[];
  one: Map<string, string>;
  many: Map<string, string[]>;
  flags: Set<string>;
}

/** Split args into positionals, single-value options, repeatable options and flags. Unknown options are usage errors. */
function parse(args: readonly string[], spec: { one?: readonly string[]; many?: readonly string[]; flags?: readonly string[] }): Parsed {
  const out: Parsed = { pos: [], one: new Map(), many: new Map(), flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (spec.flags?.includes(name)) {
      if (inline !== undefined) usage(`--${name} takes no value.`);
      if (out.flags.has(name)) usage(`--${name} was given twice.`);
      out.flags.add(name);
      continue;
    }
    const single = spec.one?.includes(name);
    if (!single && !spec.many?.includes(name)) usage(`Unknown option ${clean(a, 40)}.`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= args.length) usage(`--${name} needs a value.`);
      value = args[++i];
    }
    if (single) {
      if (out.one.has(name)) usage(`--${name} was given twice.`);
      out.one.set(name, value);
    } else out.many.set(name, [...(out.many.get(name) ?? []), value]);
  }
  return out;
}

/** "30m", "2h" or "7d" in milliseconds; null when it is not such a time. */
function parseTtl(text: string): number | null {
  const m = /^([1-9]\d{0,4})([mhd])$/.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] === "m" ? 60_000 : m[2] === "h" ? HOUR : 24 * HOUR);
}

/**
 * The end time --ttl gives, or null for none. On Windows a lock needs one, from 1h to 30d (D21). An agent's row ends
 * 2 hours from now by default and at most 24 hours from now.
 */
function endTime(r: Run, ttl: string | undefined, agent: boolean): number | null {
  let until: number | null = null;
  if (ttl === undefined) {
    if (r.platform === "win32") usage(WIN32_TTL_TEXT);
  } else {
    const ms = parseTtl(ttl);
    if (ms === null) usage(`--ttl takes a time such as 30m, 2h or 7d (got ${clean(ttl, 20)}).`);
    if (r.platform === "win32" && (ms < HOUR || ms > WIN32_LOCK_TTL_MAX_MS)) usage("On Windows --ttl must be from 1h to 30d.");
    until = r.now + ms;
  }
  if (agent) until = Math.min(until ?? r.now + AGENT_MODE_TTL_DEFAULT_MS, r.now + AGENT_MODE_TTL_MAX_MS);
  return until;
}

/** A comma list ("a, b") from every value given for an option, trimmed, empties dropped. */
function commaList(values: readonly string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  return values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter((v) => v !== "");
}

/** What `align mode` adds when an agent set the lock: it ends on its own, and how the person ends it sooner. */
export const AGENT_LOCK_TEXT = "An agent set it, so it ends on its own at that time; the person can end it sooner with align mode off.";
/** The same on Windows, where a lock cannot be ended before its end time (D21). */
export const AGENT_LOCK_WINDOWS_TEXT = "An agent set it, so it ends on its own at that time. On Windows a lock cannot be ended sooner.";

// ---- The loosening path ------------------------------------------------------------------------------------------------

/** Stop unless a person runs the command, and on Windows stop before any window (no approval key there yet). */
function personOnly(r: Run, label: string): void {
  requirePersonFor(label, r.env, r.deps.personPresent);
  if (r.platform === "win32") throw new McStop(windowsRelaxText(label), 1);
}

/**
 * Loosen one lock: the person check, the request read from the ledger as it is now, one approval window (confirmCli:
 * any refusal stops with the "needs your key" text), then applyRelaxAction with the recorded confirmation. Returns
 * its summary and the messages a fleet resume queued.
 */
async function loosen(r: Run, label: string, db: Db, action: RelaxAction, allowSoftwareKey: boolean): Promise<{ summary: string; wake_message_ids: string[] }> {
  personOnly(r, label);
  let req;
  try {
    req = relaxRequestFor(db, action, r.now);
  } catch (err) {
    throw new McStop(sentence((err as Error).message), 1);
  }
  const port = r.deps.approval ?? v3ApprovalPort(r.env, {
    allowSoftwareKey, ...(r.deps.now ? { now: r.deps.now } : {}), ...(r.deps.platform ? { platform: r.deps.platform } : {}),
  });
  const verifier = r.verifier();
  const confirmation_id = await confirmCli(r.env, port, db, verifier, req, r.now, r.deps.clock ?? Date.now);
  const res = applyRelaxAction(db, r.home, verifier, action, { confirmation_id, actor: "human_cli", via: null }, Math.max(r.now, r.clock()));
  if (!res.ok) throw new McStop(sentence(res.error), 1);
  return res;
}

/**
 * What waking a session's messages did: how many sessions align-d woke, how many messages wait for the session's next
 * turn, and whether align-d passes waiting messages on (`steering`: true, false, or null when it did not say).
 */
export interface WakeResult {
  readonly woke: number;
  readonly queued: number;
  readonly steering?: boolean | null;
}

/** The production wake: align-d's /wake route over its private socket, one message at a time. */
export async function wakeThroughAlignD(socket: string, ids: readonly string[]): Promise<WakeResult> {
  if (!ids.length) return { woke: 0, queued: 0, steering: null };
  if (!isPrivateSocket(socket)) return { woke: 0, queued: ids.length, steering: null };
  const { supervisorSteering, wakeMessage } = await import("./wake-cli.ts");
  let woke = 0;
  let queued = 0;
  for (const id of ids) {
    try {
      const receipt = await wakeMessage(socket, [id]);
      if (receipt.delivery_state.startsWith("queued")) queued++;
      else woke++;
    } catch {
      queued++; // a 404 (align-d runs without wake), a refusal or a closed socket: the message waits
    }
  }
  return { woke, queued, steering: queued ? await supervisorSteering(socket) : null };
}

/** What happens to queued messages, as one sentence for `queued` of them (B7 register: plain, no promise it cannot keep). */
export function queuedText(queued: number, steering: boolean | null | undefined): string {
  const one = queued === 1;
  if (steering === true) return `The message is queued: ${one ? "the session sees" : `${plural(queued, "session")} see`} it on the next turn.`;
  if (steering === false) {
    return `The message is queued, but Align is not passing messages to sessions (its background service runs without --steering), so tell ${one ? "the session" : "the sessions"} yourself.`;
  }
  return `The message is queued. ${one ? "The session sees" : "The sessions see"} it on the next turn only while Align's background service runs with --steering; otherwise tell ${one ? "it" : "them"} yourself.`;
}

/** Ask align-d to wake the sessions of these messages and say what happened. */
async function wake(r: Run, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  let res: WakeResult;
  try {
    res = await (r.deps.wake ?? wakeThroughAlignD)(layout(r.home).socket, ids);
  } catch {
    res = { woke: 0, queued: ids.length, steering: null };
  }
  const woke = Math.max(0, Math.floor(res.woke) || 0);
  const queued = Math.max(0, Math.floor(res.queued) || 0);
  if (woke) r.out(`Woke ${plural(woke, "session")}.`);
  if (queued || !woke) r.out(queuedText(Math.max(queued, 1), res.steering));
}

// ---- align mode ----------------------------------------------------------------------------------------------------------

const SCOPE_WORDS: Readonly<Record<ScopeLevel, string>> = { session: "session", mission: "mission", workstream: "workstream", repo: "repository" };

function setByWords(set_by: string): string {
  if (set_by.startsWith("human_")) return "a person";
  if (set_by.startsWith("agent_")) return "an agent";
  return "Align";
}

/** One status line for a mode row. */
function modeLine(db: Db, row: ModeRow): string {
  let where: string;
  if (row.scope === "repo") where = `this repository (${clean(path.basename(path.basename(row.target_id) === ".git" ? path.dirname(row.target_id) : row.target_id), 60)})`;
  else if (row.scope === "mission") {
    const m = MISSION_ID.test(row.target_id) ? getMission(db, row.target_id) : null;
    where = m ? `mission "${clean(m.title, 60)}" (${row.target_id})` : `mission ${clean(row.target_id, 40)}`;
  } else where = `${SCOPE_WORDS[row.scope]} ${clean(row.target_id, 60)}`;
  const extra = [row.allow_docs ? "docs allowed" : "", row.protect_main ? "" : "commits to protected branches allowed"].filter(Boolean);
  const until = row.expires_at !== null ? `, until ${when(row.expires_at)}` : "";
  return `  ${row.mode_id}  ${MODE_WORDS[row.mode]} on ${where}${extra.length ? ` (${extra.join(", ")})` : ""}${until}, set by ${setByWords(row.set_by)}`;
}

/** Where a mode is set: the target the row is keyed by before modeTargetId (a folder for repo, an id otherwise). */
function modeTarget(r: Run, scope: ScopeLevel, target: string | undefined, db: () => Db | null): string {
  if (scope === "repo") {
    const folder = path.resolve(r.cwd, target ?? ".");
    if (!gitCommonDirFor(folder, r.now)) {
      throw new McStop(
        `${clean(folder, 200)} is not inside a git repository, so a repository lock cannot be set there.`, 1,
        "Run align mode inside the repository, or name a session or mission with --scope session|mission --target <id>.",
      );
    }
    return folder;
  }
  if (scope === "session") {
    if (target === undefined || !target.trim()) usage("--scope session needs --target <session id>.");
    return target;
  }
  if (target !== undefined) {
    if (!MISSION_ID.test(target)) usage("--target for --scope mission is a mission id: ms_ and 16 more characters. align mission list shows them.");
    return target;
  }
  const ledger = db();
  const m = ledger ? missionForFolder(ledger, r.cwd, r.now) : null;
  if (!m) throw new McStop("No mission was found for this folder.", 1, "Name one with --target <mission id>; align mission list shows them.");
  return m.mission_id;
}

async function modeCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parse(args, MODE_OPTIONS);
  if (p.pos.length > 1) usage(`align mode takes one mode (got ${p.pos.map((x) => clean(x, 30)).join(" ")}).`);
  const word = (p.pos[0] ?? "status").replace(/_/g, "-");
  const wanted = Object.hasOwn(MODE_ARGS, word) ? MODE_ARGS[word] : undefined;
  if (!wanted) usage(`Unknown mode ${clean(word, 30)}. Use design-only, draft-only, gated, unrestricted, off or status.`);
  const scopeText = p.one.get("scope") ?? "repo";
  if (!CLI_SCOPES.includes(scopeText as ScopeLevel)) usage(`--scope takes session, mission or repo (got ${clean(scopeText, 30)}).`);
  const scope = scopeText as ScopeLevel;
  const target = p.one.get("target");
  const setting = wanted !== "status" && wanted !== "off";
  if (!setting) {
    const extra = ["ttl", "reason"].find((k) => p.one.has(k)) ?? ["allow-docs", "no-protect-main"].find((k) => p.flags.has(k));
    if (extra) usage(`align mode ${word} takes no --${extra}.`);
  }
  if (wanted === "status") {
    if (p.flags.has("allow-software-key")) usage("align mode status takes no --allow-software-key.");
    return modeStatusCommand(r, scope, target);
  }
  const softwareKey = p.flags.has("allow-software-key");
  // off and unrestricted only ever loosen: the person check comes before anything is read or created.
  if (!setting || wanted === "unrestricted") personOnly(r, `align mode ${word}`);
  const agent = !r.person();
  const expires = setting ? endTime(r, p.one.get("ttl"), wanted !== "unrestricted" && agent) : null;
  const where = modeTarget(r, scope, target, () => r.ledger(false));
  const db = wanted === "off" ? r.ledger(false) : r.ledger(true);
  if (!db) {
    r.out("No lock is set there, so there is nothing to turn off.");
    return 0;
  }
  const allow_docs = p.flags.has("allow-docs");
  const protect_main = !p.flags.has("no-protect-main");
  let plan;
  try {
    plan = planModeRelax(db, r.verifier(), { scope, target_id: where }, wanted, { allow_docs, protect_main, expires_at: expires }, r.now);
  } catch (err) {
    throw new McStop(sentence((err as Error).message), 1);
  }
  if (!plan) {
    if (wanted === "off") {
      r.out("No lock is set there, so there is nothing to turn off.");
      return 0;
    }
    let row: ModeRow;
    try {
      row = setMode(db, {
        scope, target_id: where, mode: wanted as Exclude<ModeName, "unrestricted">, allow_docs, protect_main, expires_at: expires,
        reason: p.one.get("reason") ?? null, set_by: agent ? "agent_cli" : "human_cli",
      }, r.now, r.platform);
    } catch (err) {
      throw new McStop(sentence((err as Error).message), 1);
    }
    r.mirror(db);
    r.out(`Lock set: ${modeLine(db, row).trim()}.`);
    // On Windows nothing can end a lock early (D21: no approval key there), so align mode off is not offered.
    if (agent) r.out(r.platform === "win32" ? AGENT_LOCK_WINDOWS_TEXT : AGENT_LOCK_TEXT);
    // And no one can approve a held call on that computer (D21): say so when the lock is set.
    if (r.platform === "win32" && row.mode === "gated") r.out(WIN32_GATED_TEXT);
    return 0;
  }
  const res = await loosen(r, `align mode ${word}`, db, { kind: "mode_relax", plan }, softwareKey);
  r.out(res.summary);
  return 0;
}

function modeStatusCommand(r: Run, scope: ScopeLevel, target: string | undefined): number {
  const db = r.ledger(false);
  if (!db) {
    r.out("No lock applies here.");
    return 0;
  }
  const folder = scope === "repo" && target !== undefined ? path.resolve(r.cwd, target) : r.cwd;
  const repo = resolveRepo(folder, r.now);
  if (scope === "mission" && target !== undefined && !MISSION_ID.test(target)) usage("--target for --scope mission is a mission id: ms_ and 16 more characters.");
  const mission = scope === "mission" && target !== undefined ? getMission(db, target) : missionForFolder(db, folder, r.now);
  const t: Targets = {
    session_id: scope === "session" && target !== undefined ? target : null,
    mission_id: mission?.mission_id ?? null,
    workstream_id: knownWorkstreamId(db, repo.repo_root, repo.git_branch, folder),
    repo_root: repo.repo_root,
  };
  const st = modeStatus(db, r.verifier(), t, r.now);
  if (!st.rows.length) r.out("No lock applies here.");
  else {
    r.out("Locks that apply here:");
    for (const row of st.rows) r.out(modeLine(db, row));
    const effective = effectiveRows(st.rows, () => true);
    const modes = [...new Set(effective.map((row) => MODE_WORDS[row.mode]))];
    r.out(`Agents here work under: ${modes.length ? modes.join(" and ") : "no mode limits"}.`);
  }
  if (mission) r.out(`Mission Pass for "${clean(mission.title, 60)}": ${st.pass_until !== null ? `on until ${when(st.pass_until)}` : "off"}.`);
  const fleet = readFleet(db);
  if (fleet.on_a_call) r.out(`On a call${fleet.since !== null ? ` since ${when(fleet.since)}` : ""}.`);
  return 0;
}

// ---- align boundary ------------------------------------------------------------------------------------------------------

async function boundaryCommand(r: Run, args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "list" || sub === "ls") {
    const p = parse(rest, {});
    if (p.pos.length) usage("align boundary list takes no arguments.");
    const db = r.ledger(false);
    const rows = db ? liveBoundaries(db, r.verifier(), r.now) : [];
    const person = r.person();
    const lines = boundaryLines(rows, !person);
    if (!lines.length) r.out("No boundaries are set.");
    for (const l of lines) r.out(l);
    if (!person && rows.some((b) => b.kind === "deny_outbound_terms")) r.out("Listed terms are shown only to the person, in their own terminal.");
    return 0;
  }
  if (sub === "add") return boundaryAdd(r, rest);
  if (sub === "remove" || sub === "rm") {
    const p = parse(rest, { flags: ["allow-software-key"] });
    if (p.pos.length !== 1) usage("align boundary remove takes one boundary id; align boundary list shows them.");
    personOnly(r, "align boundary remove");
    const id = p.pos[0];
    const db = r.ledger(false);
    if (!db || !stmt(db, "SELECT 1 FROM permanent_boundaries WHERE boundary_id = ?").get(id)) {
      throw new McStop("No boundary with that id.", 1, "align boundary list shows them.");
    }
    const res = await loosen(r, "align boundary remove", db, { kind: "boundary_remove", boundary_id: id }, p.flags.has("allow-software-key"));
    r.out(res.summary);
    return 0;
  }
  usage(sub === undefined ? "Name a boundary command: list, add or remove." : `Unknown boundary command: ${clean(sub, 40)}.`);
}

function boundaryAdd(r: Run, args: readonly string[]): number {
  const p = parse(args, BOUNDARY_ADD_OPTIONS);
  if (p.pos.length !== 1) usage(`align boundary add takes one kind: ${BOUNDARY_KINDS.join(", ")}.`);
  const kind = p.pos[0] as BoundaryKind;
  if (!BOUNDARY_KINDS.includes(kind)) usage(`Unknown boundary kind ${clean(kind, 60)}. Use one of: ${BOUNDARY_KINDS.join(", ")}.`);
  const enforcementText = p.one.get("enforcement") ?? (kind.startsWith("require_approval_") ? "approve" : "block");
  if (!ENFORCEMENTS.includes(enforcementText as Enforcement)) usage(`--enforcement takes block, approve or observe (got ${clean(enforcementText, 30)}).`);
  const config: Record<string, unknown> = {};
  const lists: [string, string][] = [["terms", "terms"], ["channels", "channels"], ["missions", "missions"], ["surfaces", "surfaces"], ["protected-branches", "protected_branches"], ["rm-allow", "rm_allow"]];
  for (const [flag, key] of lists) {
    const v = commaList(p.many.get(flag));
    if (v !== undefined) config[key] = v;
  }
  const repos = p.many.get("repos");
  if (repos) config.repos = repos.map((x) => path.resolve(r.cwd, x));
  if (p.one.has("soft-secrets")) config.soft_secrets = p.one.get("soft-secrets");
  const agent = !r.person();
  const expires = endTime(r, p.one.get("ttl"), agent);
  const db = r.ledger(true) as Db;
  const count = (): number => Number((stmt(db, "SELECT COUNT(*) AS n FROM permanent_boundaries").get() as { n: number }).n);
  const before = count();
  let row;
  try {
    row = addBoundary(db, kind, config as BoundaryConfig, enforcementText as Enforcement, agent ? "agent_cli" : "human_cli", r.now, expires);
  } catch (err) {
    if (err instanceof TypeError) usage(sentence(err.message));
    throw err;
  }
  const line = boundaryLines([row], agent)[0] ?? row.boundary_id;
  if (count() === before) {
    // Written again, so running the command again after a failed write brings the file up to date.
    r.mirror(db);
    r.out(`That boundary is already set: ${line}`);
    return 0;
  }
  r.mirror(db);
  r.out(`Boundary added: ${line}`);
  return 0;
}

// ---- align fleet ---------------------------------------------------------------------------------------------------------

/** The sessions pause-all paused that are still paused by it. */
function pausedByAllCount(db: Db): number {
  return Number((stmt(db, "SELECT COUNT(*) AS n FROM sessions WHERE status = 'paused' AND pause_origin = 'fleet_all'").get() as { n: number }).n);
}

function fleetStatus(r: Run): number {
  const db = r.ledger(false);
  if (!db) {
    r.out("No call is on. No session is paused by pause-all.");
    return 0;
  }
  const f = readFleet(db);
  if (f.on_a_call) {
    r.out(`On a call${f.since !== null ? ` since ${when(f.since)}` : ""}; ${plural(f.paused.length, "session")} paused for it${f.paused.length ? `: ${f.paused.map((s) => clean(s, 60)).join(", ")}` : ""}.`);
  } else r.out("No call is on.");
  const all = pausedByAllCount(db);
  r.out(all ? `${plural(all, "session")} paused by pause-all; align fleet resume-all resumes them.` : "No session is paused by pause-all.");
  const quiet = readQuietHours(db);
  if (quiet) r.out(`Quiet hours: ${quiet.start} to ${quiet.end}, local time.`);
  return 0;
}

/** Printed (exit 2) when align fleet quiet-hours gets no range, or one it cannot read. */
export function quietHoursUsage(got: string): string {
  return got
    ? `align fleet quiet-hours takes a range from 00:00 to 23:59 such as 22:00-07:00 (local time), or off (got ${clean(got, 30)}).`
    : "align fleet quiet-hours takes a range such as 22:00-07:00 (local time), or off.";
}

/**
 * `align fleet quiet-hours <HH:MM>-<HH:MM> | off`, person only (requirePersonFor; no approval window: quiet hours
 * never loosen a lock). A range (it may cross midnight) is checked first (exit 2 with the usage line), then the person
 * check, then it is stored through fleet.ts setQuietHours. `off` clears it and creates no ledger when there is none.
 */
function quietHoursCommand(r: Run, words: readonly string[]): number {
  const value = words.join("");
  if (value === "off") {
    requirePersonFor("align fleet quiet-hours", r.env, r.deps.personPresent);
    const db = r.ledger(false);
    const before = db ? readQuietHours(db) : null;
    if (!db || !before) {
      r.out("No quiet hours were set.");
      return 0;
    }
    setQuietHours(db, null, r.now);
    r.out(`Quiet hours off (they were ${before.start} to ${before.end}). Desktop notices show at any hour again.`);
    return 0;
  }
  const m = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(value);
  const start = m ? parseQuietTime(m[1]) : null;
  const end = m ? parseQuietTime(m[2]) : null;
  if (!m || start === null || end === null) usage(quietHoursUsage(value));
  if (start === end) usage(QUIET_HOURS_SAME_TEXT);
  requirePersonFor("align fleet quiet-hours", r.env, r.deps.personPresent);
  const db = r.ledger(true) as Db;
  const q = setQuietHours(db, { start: m[1], end: m[2] }, r.now);
  if (!q) throw new McStop(quietHoursUsage(value), 2);
  r.out(`Quiet hours set: ${q.start} to ${q.end}, local time${start > end ? ", across midnight" : ""}. Align shows no desktop notice of medium or low importance then; high ones always show.`);
  return 0;
}

/** How many of the sessions just paused go on, since Align only reads their logs: " 1 of them goes on: ..." or "". */
function goOn(r: Run, db: Db, ids: readonly string[]): string {
  const workspace = r.deps.workspaceHome ? workspaceReader({ ...r.env, ALIGN_HOME: r.deps.workspaceHome }, r.home) : null;
  const logs = ids.filter((id) => !pauseStops(workspace, stmt(db, "SELECT session_id, harness, capture_tier FROM sessions WHERE session_id = ?").get(id) as unknown as LiveSession)).length;
  return logs ? ` ${goesOnText(ids.length === 1 ? "It" : `${logs} of them`, logs)}` : "";
}

async function fleetCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parse(args, { flags: ["allow-software-key"] });
  const words = p.pos.join(" ");
  const softwareKey = p.flags.has("allow-software-key");
  const loosening = words === "call off" || words === "resume-all";
  if (softwareKey && !loosening) usage(`align fleet ${clean(words, 40)} takes no --allow-software-key.`);
  if (p.pos[0] === "quiet-hours") return quietHoursCommand(r, p.pos.slice(1));
  switch (words) {
    case "status":
    case "call status":
      return fleetStatus(r);
    case "call on": {
      if (r.platform === "win32") throw new McStop(FLEET_WIN32_TEXT, 1);
      const db = r.ledger(true) as Db;
      const by = r.person() ? "human_cli" : "agent_cli";
      const res = callOn(db, r.home, r.now, by, r.platform);
      r.mirror(db);
      r.out(`On a call since ${when(res.since)}. Paused ${plural(res.paused.length, "session")} doing network-heavy work${res.paused.length ? `: ${res.paused.map((s) => clean(s, 60)).join(", ")}` : ""}.${goOn(r, db, res.paused)}`);
      r.out("A session that starts network-heavy work during the call is paused too. align fleet call off ends the call and resumes them.");
      return 0;
    }
    case "call off": {
      personOnly(r, "align fleet call off");
      const db = r.ledger(false);
      if (!db || !readFleet(db).on_a_call) {
        r.out("No call is on.");
        return 0;
      }
      const res = await loosen(r, "align fleet call off", db, { kind: "fleet_resume", scope: "call_off" }, softwareKey);
      r.out(res.summary);
      await wake(r, res.wake_message_ids);
      return 0;
    }
    case "pause-all": {
      if (r.platform === "win32") throw new McStop(FLEET_WIN32_TEXT, 1);
      const db = r.ledger(true) as Db;
      const ids = pauseAll(db, r.home, r.now, r.person() ? "human_cli" : "agent_cli", r.platform);
      r.mirror(db);
      r.out(ids.length ? `Paused ${plural(ids.length, "session")}.${goOn(r, db, ids)} align fleet resume-all resumes them.` : "No running session to pause.");
      return 0;
    }
    case "resume-all": {
      personOnly(r, "align fleet resume-all");
      const db = r.ledger(false);
      if (!db || !pausedByAllCount(db)) {
        r.out("No session is paused by pause-all.");
        return 0;
      }
      const res = await loosen(r, "align fleet resume-all", db, { kind: "fleet_resume", scope: "resume_all" }, softwareKey);
      r.out(res.summary);
      await wake(r, res.wake_message_ids);
      return 0;
    }
    default:
      usage(words ? `Unknown fleet command: ${clean(words, 40)}.` : "Name a fleet command: call on, call off, call status, pause-all, resume-all, quiet-hours or status.");
  }
}

// ---- align approve-action and align deny-action --------------------------------------------------------------------------

/** What the person reads before approving a held send: what it is, where it goes, and which checks ran. */
function heldLines(row: ActionRow): string[] {
  const lines = [`Held ${shown(row.channel, 20)} ${shown(row.operation, 40)} ${row.action_id}, held at ${when(row.ts)}`];
  // In full (the row holds at most 300 characters): the person approves every recipient, so every one is shown.
  lines.push(`  to: ${shown(row.recipient_or_target, 320) || "(not given)"}`);
  if (row.subject_or_summary) lines.push(`  subject: ${shown(row.subject_or_summary, 120)}`);
  const screen = sendScreenOf(row);
  if (screen !== null) lines.push("  what it sends:", ...screen.split("\n").map((l) => `    ${l}`));
  else if (row.preview) lines.push(`  preview: ${shown(row.preview, 200)}`);
  let checks: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.checks_json ?? "[]");
    if (Array.isArray(parsed)) {
      checks = parsed
        .filter((c): c is { check: unknown; result: unknown } => !!c && typeof c === "object")
        .map((c) => `${shown(c.check, 30)} ${shown(c.result, 20)}`.trim())
        .filter(Boolean)
        .slice(0, 20);
    }
  } catch {
    checks = [];
  }
  lines.push(`  checks: ${checks.length ? checks.join(", ") : "none recorded"}`);
  if (row.blocked_reason) lines.push(`  held by: ${shown(row.blocked_reason, 80).replace(/_/g, " ")}`);
  return lines;
}

async function approveActionCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parse(args, { flags: ["allow-software-key"] });
  if (p.pos.length !== 1) usage("align approve-action takes one held send id, for example align approve-action ea_0123456789ab.");
  personOnly(r, "align approve-action");
  const db = r.ledger(false);
  const row = db ? getAction(db, p.pos[0]) : null;
  if (!db || !row) throw new McStop("No held send with that id.", 1);
  if (row.status !== "pending_approval") throw new McStop(`That send is no longer waiting for approval (it is ${row.status.replace(/_/g, " ")}).`, 1);
  for (const l of heldLines(row)) r.out(l);
  const res = await loosen(r, "align approve-action", db, { kind: "action_approve", action_id: row.action_id, payload_sha256: row.payload_sha256 ?? "" }, p.flags.has("allow-software-key"));
  r.out(res.summary);
  let message: string | null = null;
  try {
    message = steer(db, { target: { session_id: row.session_id }, mode: "next_turn", message: approvedSendText(row.action_id), force: true }, Math.max(r.now, r.clock())).messages[0]?.message_id ?? null;
  } catch {
    message = null;
  }
  if (!message) {
    r.out("Align could not leave a message for the session that made the call; tell the agent to make the same call again.");
    return 0;
  }
  r.out(`Left a message for session ${clean(row.session_id, 60)} to make the same call again.`);
  await wake(r, [message]);
  return 0;
}

function denyActionCommand(r: Run, args: readonly string[]): number {
  const p = parse(args, {});
  if (p.pos.length !== 1) usage("align deny-action takes one held send id, for example align deny-action ea_0123456789ab.");
  const db = r.ledger(false);
  if (!db) throw new McStop("No held send with that id.", 1);
  const res = denyAction(db, p.pos[0], r.now);
  if (!res.ok) throw new McStop(sentence(res.error), 1);
  r.mirror(db);
  r.out(`Denied ${res.row.action_id}: the held ${shown(res.row.channel, 20)} ${shown(res.row.operation, 40)} to ${shown(res.row.recipient_or_target, 120)} will not run.`);
  return 0;
}

// ---- Entry points --------------------------------------------------------------------------------------------------------

/**
 * Run `align <cmd> <args>` for cmd in LOCK_COMMANDS with the supervision environment (ALIGN_HOME is the supervision
 * home). Returns the exit code: 0 ok, 1 refused or failed, 2 usage. A stop (the person check, a refused approval, a
 * usage error) is printed on stderr as "align: <message> <hint>".
 */
export async function locksCommand(cmd: string, args: readonly string[], env: NodeJS.ProcessEnv, deps: LocksCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  const help = LOCK_COMMANDS.has(cmd) ? commandHelp(cmd) : "";
  try {
    if (args.includes("--help") || args.includes("-h")) {
      r.out(help);
      return 0;
    }
    switch (cmd) {
      case "mode":
        return await modeCommand(r, args);
      case "boundary":
        return await boundaryCommand(r, args);
      case "fleet":
        return await fleetCommand(r, args);
      case "approve-action":
        return await approveActionCommand(r, args);
      case "deny-action":
        return denyActionCommand(r, args);
      default:
        return usage(`unknown command "${clean(cmd, 40)}"`);
    }
  } catch (err) {
    return stopped(r, err, help);
  } finally {
    r.close();
  }
}

/** Run `align mission pass <mission id> <1h..24h|off> [--allow-software-key]` (mission-cli.ts routes it here). */
export async function missionPassCommand(args: readonly string[], env: NodeJS.ProcessEnv, deps: LocksCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  try {
    if (args.includes("--help") || args.includes("-h")) {
      (deps.out ?? ((t: string) => void process.stdout.write(t)))(PASS_USAGE);
      return 0;
    }
    const p = parse(args, { flags: ["allow-software-key"] });
    if (p.pos.length !== 2) usage("align mission pass takes a mission id and a time from 1h to 24h, or off, for example align mission pass ms_0123456789abcdef 4h.");
    const [id, span] = p.pos;
    if (!MISSION_ID.test(id)) usage("A mission id is ms_ and 16 more characters; align mission list shows them.");
    if (span === "off") {
      if (p.flags.has("allow-software-key")) usage("align mission pass off takes no --allow-software-key.");
      const db = r.ledger(false);
      const m = db ? getMission(db, id) : null;
      if (!db || !m) throw new McStop("No mission with that id. Run align mission list.", 1);
      const ended = revokePass(db, id, r.now);
      r.mirror(db);
      r.out(ended ? `Mission Pass off for "${clean(m.title, 60)}".` : `No Mission Pass was on for "${clean(m.title, 60)}".`);
      return 0;
    }
    const hours = /^([1-9]\d?)h$/.exec(span);
    if (!hours || Number(hours[1]) > 24) usage(`A Mission Pass lasts from 1h to 24h, or use off (got ${clean(span, 20)}).`);
    personOnly(r, "align mission pass");
    const db = r.ledger(false);
    if (!db || !getMission(db, id)) throw new McStop("No mission with that id. Run align mission list.", 1);
    const res = await loosen(r, "align mission pass", db, { kind: "mission_pass", mission_id: id, until: r.now + Number(hours[1]) * HOUR }, p.flags.has("allow-software-key"));
    r.out(res.summary);
    return 0;
  } catch (err) {
    return stopped(r, err, PASS_USAGE);
  } finally {
    r.close();
  }
}
