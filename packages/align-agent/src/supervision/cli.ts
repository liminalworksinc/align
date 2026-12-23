#!/usr/bin/env node
// align: up | stop | install | doctor | brief | project | retention | compact | uninstall | mcp-stdio | version
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "../paths.ts";
import { briefCommand, projectCommand } from "./brief-cli.ts";
import { startDaemon, type DaemonOptions } from "./daemon.ts";
import type { ApprovalPort } from "./engine/confirm.ts";
import { doctor, formatChecks } from "./install/doctor.ts";
import { layout } from "./paths.ts";
import { NO_MISSION_CONTROL_FLAG, noteUpFlags, UP_FLAGS } from "./up-flags.ts";
import { VERSION } from "./version.ts";

export const SUPERVISE_USAGE = `usage: align supervise <command>

  up [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--no-mission-control]
                             run the local supervisor in the foreground (align open starts it in the background and
                             shows it in your browser). Mission Control's active parts (watches, alerts, the Slack
                             remote, the mission tools) are off until a person runs align mission enable;
                             --no-mission-control keeps its worker off even then
  stop                       stop it, in the foreground or as a background service; keeps the ledger and your rules
  install --dry-run          inspect the existing supervision install and ledger
  install --retire-legacy    save a recovery journal and retire a previous standalone installation
  install [--no-mcp] [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--no-mission-control] [--start] [--allow-software-key]
                             install local service and MCP; start only with --start
  uninstall [--allow-software-key]
                             remove stopped supervision; retain its ledger
  rollback-legacy [--allow-software-key]
                             restore a retired installation after stopping supervision
  doctor                     check Node, Align background service, the database, MCP and every installed hook
  brief [--window 2h|24h|7d|30d] [--group-by project|workstream|repo|harness] [--json]
                             what is going on: what changed since your last brief, attention items, one block per project
  project list|assign|create|merge|rename
                             see and correct which project each workstream belongs to (align supervise project for details)
  guardrail list|add|remove|check [json]
                             manage local rules from the terminal
  steer <json>               queue a local steering message for a session or workstream
  wake <message-id>          attempt delivery of one queued message through its harness
  control <json> [--allow-software-key]
                             pause, resume or cancel a session's queued steering; resuming a session paused at its
                             task budget needs a person and their approval key
  retention status           raw-event retention windows, rows per class, and where raw history is complete from
  replace-ledger             when the ledger file is damaged: move it aside and start a new one; deletes nothing
  compact                    checkpoint the write-ahead log and rewrite the database to return free space
  mcp-stdio [--harness <id>] [--profile mission]
                             stdio MCP shim for clients without HTTP MCP support; --profile mission adds the mission tools
  adapter-hook <id> <event>  send a mapped custom hook event from stdin
  ingress-url <target>       print a private URL for anthropic, openai, google or otlp
  version

While a lock, a boundary, On a Call or a pause-all pause is set, install, uninstall and rollback-legacy need a person
and their approval key; --allow-software-key lets Linux set up a software key for that. Approve only what you started.
An agent can run this command too.

Supervision state lives in ALIGN_SUPERVISION_HOME (default ~/.align-local), separate from ALIGN_HOME (~/.align).
`;

type SuperviseOverride = "supervise_uninstall" | "supervise_rollback_legacy" | "supervise_install_change";

/** The approval window's question for each command that can switch enforcement off while a lock is live. */
const OVERRIDE_STATEMENTS: Record<SuperviseOverride, string> = {
  supervise_uninstall: "Remove Align's supervision (its hooks, MCP registrations and background service) while a lock is set? Agents are then no longer checked.",
  supervise_rollback_legacy: "Put back the earlier Align installation while a lock is set? Its hooks do not enforce the locks you set.",
  supervise_install_change: "Install Align's supervision with these options while a lock is set? They may check agents less than the install you had.",
};

const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

/**
 * Whether a lock, an approval boundary, On a Call or a pause-all pause is live in this home's ledger
 * (missionLockOrHoldLive on a read-only open, D34): the same holds the mission guard protects from agents. No ledger,
 * or one from before the lock tables, has none. A ledger that exists but cannot be read counts as live, so a damaged or
 * swapped file never lets these commands skip the confirmation.
 */
async function locksLive(home: string): Promise<boolean> {
  const file = layout(home).db;
  if (!fs.existsSync(file)) return false;
  const { hasTable, openDbReadOnly } = await import("./db/open.ts");
  const { missionLockOrHoldLive } = await import("./engine/mission-guard.ts");
  const { v3ProofVerifier } = await import("./engine/confirm.ts");
  let db: Awaited<ReturnType<typeof openDbReadOnly>> = null;
  const verifier = v3ProofVerifier(home);
  try {
    db = openDbReadOnly(file);
    if (!db) return false;
    if (!hasTable(db, "scope_modes") || !hasTable(db, "permanent_boundaries")) return false;
    return missionLockOrHoldLive(db, Date.now(), verifier);
  } catch {
    return true;
  } finally {
    db?.close();
    verifier.close();
  }
}

/**
 * D34: while a lock, an approval boundary, On a Call or a pause-all pause is live, `align supervise uninstall`,
 * `rollback-legacy` and an install that changes the recorded install need the person's signed confirmation (cli_override, bound to "<command>:<home>").
 * With nothing live this returns at once and the command runs as it always did. Throws McStop when the person check or
 * the confirmation refuses. `allowSoftwareKey` (--allow-software-key) lets Linux set up a software key, as the refusal
 * text says.
 */
async function confirmWhileLocked(
  home: string, env: NodeJS.ProcessEnv, command: SuperviseOverride, subject: string | Buffer, deps: SuperviseDeps, allowSoftwareKey: boolean,
): Promise<void> {
  if (!(await locksLive(home))) return;
  const { openDb } = await import("./db/open.ts");
  const { bindConfirmation, confirmCli, relaxWhat, v3ApprovalPort, v3ProofVerifier } = await import("./engine/confirm.ts");
  const { McStop } = await import("./mc-person.ts");
  const now = Date.now();
  const verifier = v3ProofVerifier(home);
  const db = openDb(layout(home).db);
  try {
    const what = relaxWhat("cli_override", { command, target: home, sha256: sha256(subject) });
    const port = deps.approvalPort ?? v3ApprovalPort(env, { allowSoftwareKey });
    const id = await confirmCli(env, port, db, verifier, { kind: "cli_override", what, statement: OVERRIDE_STATEMENTS[command] }, now);
    if (!bindConfirmation(db, id, `${command}:${home}`, now)) throw new McStop("That approval was already used, so nothing changed.", 1, "Run the command again.");
  } finally {
    db.close();
    verifier.close();
  }
}

/** The approval window's question for letting a session the budget breaker paused go on (D27, D34). */
const BUDGET_RESUME_STATEMENT =
  "Let a worker session Align started go on after it reached its task budget? It was paused when its spending reached the budget, and it may spend more.";

/**
 * `align supervise control` with action resume, for a session the budget breaker paused (pause_origin "breaker",
 * dispatch.ts checkBudgets): letting it go on starts paid work again, so it needs the person and their signed
 * confirmation (D34: requirePersonFor, then cli_override budget_resume, bound to "budget_resume:<session id>"), and only
 * then does control() lift the pause (opts.endBudget). Returns the result line, or null when the session is not held
 * by the breaker, so the ordinary align_control path runs (and refuses anything it must). Throws McStop when the
 * person check or the confirmation refuses, and a usage error for arguments align_control would refuse.
 */
async function budgetResume(home: string, env: NodeJS.ProcessEnv, args: Record<string, unknown>, deps: SuperviseDeps, allowSoftwareKey: boolean): Promise<string | null> {
  if (args.action !== "resume" || typeof args.session_id !== "string" || !args.session_id) return null;
  const file = layout(home).db;
  if (!fs.existsSync(file)) return null;
  const { openDb, stmt } = await import("./db/open.ts");
  const db = openDb(file);
  try {
    const row = stmt(db, "SELECT s.status, s.pause_origin, l.reason, l.updated_at FROM sessions s LEFT JOIN latches l ON l.session_id = s.session_id WHERE s.session_id = ?")
      .get(args.session_id) as { status: string; pause_origin: string | null; reason: string | null; updated_at: number | null } | undefined;
    if (!row || row.status !== "paused" || row.pause_origin !== "breaker") return null;
    const extra = Object.keys(args).filter((k) => !["session_id", "action", "reason"].includes(k));
    if (extra.length || typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 1000) {
      throw new Error("Usage: align supervise control '{\"session_id\":\"<id>\",\"action\":\"resume\",\"reason\":\"<why>\"}'");
    }
    const { bindConfirmation, confirmCli, relaxWhat, v3ApprovalPort, v3ProofVerifier } = await import("./engine/confirm.ts");
    const { control } = await import("./engine/mailbox.ts");
    const { McStop } = await import("./mc-person.ts");
    const now = Date.now();
    const verifier = v3ProofVerifier(home);
    try {
      const session_id = args.session_id;
      // The pause as it is now: an approval for an earlier pause of the same session does not lift a later one.
      const what = relaxWhat("cli_override", { command: "budget_resume", target: session_id, sha256: sha256(JSON.stringify({ session_id, reason: row.reason, paused_at: row.updated_at })) });
      const port = deps.approvalPort ?? v3ApprovalPort(env, { allowSoftwareKey });
      const id = await confirmCli(env, port, db, verifier, { kind: "cli_override", what, statement: BUDGET_RESUME_STATEMENT }, now);
      if (!bindConfirmation(db, id, `budget_resume:${session_id}`, now)) throw new McStop("That approval was already used, so nothing changed.", 1, "Run the command again.");
      return JSON.stringify(control(db, home, { session_id, action: "resume", reason: args.reason }, now, true, { endBudget: true }));
    } finally {
      verifier.close();
    }
  } finally {
    db.close();
  }
}

/** The install record align supervise install writes (install/unified.ts statePath); its bytes, or null. */
function installRecord(home: string): Buffer | null {
  try {
    const file = path.join(home, "supervise-install.json");
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}

function physicalPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(physicalPath(parent), path.basename(file));
  }
}

function inside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..");
}

/**
 * The signals that stop `align supervise up` cleanly (close() removes the pid file and closes the ledger). On Windows
 * also Ctrl+Break (SIGBREAK) and a closed console window, which Node reports as SIGHUP.
 */
export function upStopSignals(platform: NodeJS.Platform): NodeJS.Signals[] {
  return platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM"];
}

export function supervisionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const workspace = resolvePaths(env);
  const directory = physicalPath(path.resolve(env.ALIGN_SUPERVISION_HOME || path.join(workspace.home, ".align-local")));
  for (const workspaceHome of [workspace.alignHome, path.join(workspace.home, ".align")]) {
    const resolved = physicalPath(path.resolve(workspaceHome));
    if (inside(resolved, directory) || inside(directory, resolved)) {
      throw new Error("Supervision needs a directory outside the workspace agent's directory. Set ALIGN_SUPERVISION_HOME.");
    }
  }
  for (const file of ["device_key", "device_secret", "credentials.json"]) {
    if (fs.existsSync(path.join(directory, file))) {
      throw new Error("The supervision directory contains workspace credentials. Set ALIGN_SUPERVISION_HOME.");
    }
  }
  return { ...env, ALIGN_HOME: directory };
}

/** Run one tool on the ledger as the person at this computer. Works while the service is stopped. */
async function localTool(lay: ReturnType<typeof layout>, name: string, args: unknown, who: { actor?: "human_cli" | "agent_cli"; session_cwd?: string } = {}) {
  const [{ openDb }, { callTool }] = await Promise.all([import("./db/open.ts"), import("./mcp/server.ts")]);
  const db = openDb(lay.db);
  try {
    return await callTool({ db, home: lay.home, mcp_session_id: null, now: Date.now(), wake: null, localTerminal: true, ...who }, name, args);
  } finally {
    db.close();
  }
}

/** What a test can give `supervise` in place of the real approval window. */
export interface SuperviseDeps {
  /** The approval window for the D34 confirmation (default v3ApprovalPort over <supervision home>/approvals). */
  approvalPort?: ApprovalPort;
  /**
   * The person check's answer for `control` and `steer` (mc-person.ts personPresentIn's override), so a test can run
   * the person route and the agent route in process (D50, F1-76). Unset: the real check (both ends a terminal, no agent
   * shell marker).
   */
  personPresent?: boolean;
}

export async function supervise(argv: string[], parentEnv: NodeJS.ProcessEnv = process.env, deps: SuperviseDeps = {}): Promise<number> {
  try {
    return await superviseCommand(argv, parentEnv, deps);
  } catch (err) {
    const { McStop } = await import("./mc-person.ts");
    if (err instanceof McStop) {
      process.stderr.write(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n`);
      return err.code;
    }
    const home = argv.at(-2) === "--home" ? argv.at(-1) : supervisionEnv(parentEnv).ALIGN_HOME;
    throw (await import("./install/replace-ledger.ts")).ledgerErrorText(err, layout(home).db);
  }
}

async function superviseCommand(argv: string[], parentEnv: NodeJS.ProcessEnv, deps: SuperviseDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || ["help", "--help", "-h"].includes(cmd) || rest.includes("--help")) {
    process.stdout.write(SUPERVISE_USAGE);
    return 0;
  }
  if (cmd === "version" || cmd === "--version") {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  const hasHome = rest.at(-2) === "--home" && (cmd === "up" || cmd === "mcp-stdio" || cmd === "adapter-hook");
  const explicitHome = hasHome ? rest.splice(-2)[1] : undefined;
  const env = supervisionEnv(explicitHome ? { ...parentEnv, ALIGN_SUPERVISION_HOME: explicitHome } : parentEnv);
  const lay = layout(env.ALIGN_HOME);
  const workspaceHome = path.resolve(resolvePaths(parentEnv).alignHome);
  const ingress = { proxy: rest.includes("--proxy"), otlp: rest.includes("--otlp") };
  // --allow-software-key only matters when a lock is live and the person must confirm (Linux key set up, D34).
  const allowSoftwareKey = (cmd === "install" || cmd === "uninstall" || cmd === "rollback-legacy" || cmd === "control") && rest.includes("--allow-software-key");
  if (allowSoftwareKey) rest.splice(0, rest.length, ...rest.filter((flag) => flag !== "--allow-software-key"));
  switch (cmd) {
    case "install": {
      const { previewUpgrade, retireLegacyRegistrations } = await import("./install/upgrade.ts");
      if (rest.length === 1 && rest[0] === "--dry-run") {
        process.stdout.write(JSON.stringify(previewUpgrade(lay.home, env), null, 2) + "\n");
      } else if (rest.length === 1 && rest[0] === "--retire-legacy") {
        const count = retireLegacyRegistrations(lay.home, env);
        process.stdout.write("Retired " + count + " recorded legacy files. The supervision ledger stays in " + lay.home + "\n");
      } else {
        if (rest.some((flag) => !["--start", "--no-mcp", ...UP_FLAGS].includes(flag))) {
          throw new Error("Usage: align supervise install [--no-mcp] [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--no-mission-control] [--start] [--allow-software-key] or --dry-run or --retire-legacy");
        }
        // The install record (supervise-install.json) keeps the MCP registrations and the service file's path and
        // sha256, not these flags (they live only inside the service definition), and an install over a record is
        // refused by installUnified before it writes anything. So an install with no record is the only one that can
        // change how agents are checked: while a lock is live it counts as a change and needs the confirmation (D34).
        if (!installRecord(lay.home)) await confirmWhileLocked(lay.home, env, "supervise_install_change", [...new Set(rest)].sort().join(" "), deps, allowSoftwareKey);
        const { installUnified } = await import("./install/unified.ts");
        const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const lines = await installUnified(lay.home, env, dist, {
          mcp: !rest.includes("--no-mcp"), start: rest.includes("--start"),
          guardrails: rest.includes("--guardrails"), steering: rest.includes("--steering"), wake: rest.includes("--wake"), workspaceHome, ingress,
          // The managed service's environment is written by Align and carries no ALIGN_MISSION_CONTROL, so the switch
          // is a flag in the service's arguments. The variable set in the installing shell means the same.
          missionControl: !rest.includes(NO_MISSION_CONTROL_FLAG) && env.ALIGN_MISSION_CONTROL !== "0",
        });
        process.stdout.write(lines.join("\n") + "\n");
      }
      return 0;
    }
    case "uninstall": {
      if (rest.length) throw new Error("Usage: align supervise uninstall [--allow-software-key]");
      try {
        await confirmWhileLocked(lay.home, env, "supervise_uninstall", installRecord(lay.home) ?? "", deps, allowSoftwareKey);
      } catch (err) {
        // A foreground service can leave a block record without installing anything. If its ledger is corrupt,
        // clear only that record. Never uninstall hooks or remove a mission lock on this recovery path.
        if ((err as { errcode?: number })?.errcode !== 26 || fs.lstatSync(path.join(lay.home, "supervise-install.json"), { throwIfNoEntry: false })) throw err;
        const { blockRecordFile } = await import("./block-rules.ts");
        const { isListening } = await import("./socket.ts");
        if (!fs.existsSync(blockRecordFile(lay.home)) || await isListening(lay.socket)) throw err;
        const { removeBlockRecord } = await import("./engine/block-record.ts");
        removeBlockRecord(lay.home);
        return 0;
      }
      const { uninstallUnified } = await import("./install/unified.ts");
      await uninstallUnified(lay.home, env);
      process.stdout.write("Supervision registrations removed. The ledger stays in " + lay.home + "\n");
      return 0;
    }
    case "stop": {
      if (rest.length) throw new Error("Usage: align supervise stop");
      const { stopSupervision } = await import("./install/stop.ts");
      process.stdout.write((await stopSupervision(lay.home, env)).join("\n") + "\n");
      return 0;
    }
    case "replace-ledger": {
      if (rest.length) throw new Error("Usage: align supervise replace-ledger");
      const { replaceLedger } = await import("./install/replace-ledger.ts");
      process.stdout.write((await replaceLedger(lay.home, env, deps.personPresent === undefined ? {} : { personPresent: deps.personPresent })).join("\n") + "\n");
      return 0;
    }
    case "rollback-legacy": {
      if (rest.length) throw new Error("Usage: align supervise rollback-legacy [--allow-software-key]");
      await confirmWhileLocked(lay.home, env, "supervise_rollback_legacy", installRecord(lay.home) ?? "", deps, allowSoftwareKey);
      const { restoreLegacyRegistrations } = await import("./install/upgrade.ts");
      const count = restoreLegacyRegistrations(lay.home, env);
      process.stdout.write("Restored " + count + " recorded legacy files.\n");
      return 0;
    }
    case "up": {
      if (rest.some((flag) => !UP_FLAGS.includes(flag))) throw new Error("Usage: align supervise up [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--no-mission-control]");
      if (await (await import("./socket.ts")).isListening(lay.socket)) {
        throw new Error("Align's background service is already running. See your agents with `align open`. To start it with other options, run `align supervise stop` first.");
      }
      const enableWake = rest.includes("--wake");
      // Mission Control (watches, notifications, the Slack remote) runs inside align-d only while the person's signed
      // mission mode switch is on (daemon.ts). --no-mission-control (which the managed service can carry in its
      // arguments) or ALIGN_MISSION_CONTROL=0 keeps it off even then. No flag and no variable turns it on.
      // Its failover hand-over uses the same push transports as align-d, built the way align-d builds its own.
      let missionControl: DaemonOptions["missionControl"] = false;
      let wake: NonNullable<DaemonOptions["wake"]> | undefined;
      if (env.ALIGN_MISSION_CONTROL !== "0" && !rest.includes(NO_MISSION_CONTROL_FLAG)) {
        if (enableWake) wake = (await import("./engine/wake.ts")).realWakeDeps({ ...env, ALIGN_HOME: workspaceHome, ALIGN_SUPERVISION_HOME: lay.home });
        missionControl = async () => (await import("./workers/watchdog.ts")).realMissionControlPorts(env, lay.home, wake ?? null);
      }
      const d = await startDaemon({
        home: lay.home, env, privateSocket: true, workspaceHome, ingress,
        guardrails: rest.includes("--guardrails"), steering: rest.includes("--steering"), enableWake, ...(wake ? { wake } : {}), missionControl,
      });
      // The endpoint startDaemon listened on: on Windows the pipe name it worked out after ipc-salt existed, which a
      // layout() taken before the first start would give as the "unset" name.
      process.stdout.write("Align supervision is listening at " + (d.socketPath ?? lay.socket) + "\n");
      process.stdout.write("See your agents with `align open` (in your browser) or `align top` (in another terminal).\n");
      noteUpFlags(lay.home, rest);
      const { hookedApps, hooksMissingText } = await import("./ui/workspace.ts");
      const missing = hooksMissingText(hookedApps({ ...env, ALIGN_HOME: workspaceHome }, lay.home));
      if (missing) process.stdout.write(missing + "\n");
      await new Promise<void>((resolve, reject) => {
        const signals = upStopSignals(process.platform);
        const stop = () => {
          for (const sig of signals) process.off(sig, stop);
          void d.close().then(resolve, reject);
        };
        for (const sig of signals) process.once(sig, stop);
      });
      return 0;
    }
    case "brief":
      return await briefCommand(rest, env, lay.socket);
    case "project":
      // On the ledger itself, like guardrail and steer: agents reach the service's MCP endpoint, and it only lists projects.
      return await projectCommand(rest, env, undefined, lay.socket, async (args) => {
        if (args.action === "auto") throw new Error("Automatic classification is not available here: the local service makes no network calls. Projects are named after their repository.");
        const result = await localTool(lay, "align_project", args);
        const payload = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error(payload.message ?? payload.error);
        return payload;
      });
    case "wake": {
      const { wakeMessage } = await import("./wake-cli.ts");
      const receipt = await wakeMessage(lay.socket, rest);
      process.stdout.write(JSON.stringify(receipt) + "\n");
      return 0;
    }
    case "adapter-hook": {
      const { adapterHook } = await import("./adapters/hook-cli.ts");
      await adapterHook(lay.home, resolvePaths(parentEnv).home, rest);
      return 0;
    }
    case "ingress-url": {
      if (rest.length !== 1 || !["anthropic", "openai", "google", "otlp"].includes(rest[0])) {
        throw new Error("Usage: align supervise ingress-url <anthropic|openai|google|otlp>");
      }
      const { ingressUrl } = await import("./ingress.ts");
      process.stdout.write(ingressUrl(lay.home, rest[0]) + "\n");
      return 0;
    }
    case "guardrail":
    case "control":
    case "steer": {
      const guardrail = cmd === "guardrail";
      if (guardrail) {
        if (!["list", "add", "remove", "check"].includes(rest[0]) || rest.length > 2) {
          throw new Error("Usage: align supervise guardrail list|add|remove|check [json]");
        }
      } else if (rest.length !== 1) {
        throw new Error("Usage: align supervise " + cmd + " <json>");
      }
      const args: unknown = JSON.parse(rest[guardrail ? 1 : 0] ?? "{}");
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Arguments must be a JSON object.");
      // A session the budget breaker paused is resumed only by the person, with their key (D27, D34).
      if (cmd === "control") {
        const done = await budgetResume(lay.home, env, args as Record<string, unknown>, deps, allowSoftwareKey);
        if (done !== null) {
          process.stdout.write(done + "\n");
          return 0;
        }
      }
      // A pause records who paused (sessions.paused_by): a person at their own terminal, or an agent's shell. The
      // terminal check alone is not proof of a person; it only labels the pause, and a resume of a call pause is
      // refused here either way (control(), D3 amendment 4). A steer from a shell that fails the check is sent as a
      // message from another agent session, with no interrupt, stop gate, guardrails, force or escalation answer (D50);
      // the check is best effort (an agent can pass it under `script`, PLAN Known limits), so the label is a hint.
      const actor = cmd === "control" || cmd === "steer" ? ((await import("./mc-person.ts")).personPresentIn(parentEnv, deps.personPresent) ? "human_cli" : "agent_cli") : undefined;
      const result = await localTool(lay, "align_" + cmd, guardrail ? { ...args, action: rest[0] } : args, actor ? { actor, session_cwd: process.cwd() } : {});
      (result.isError ? process.stderr : process.stdout).write(result.content[0].text + "\n");
      return result.isError ? 1 : 0;
    }
    case "doctor": {
      const checks = await doctor({ env, socketPath: lay.socket, workspaceHome });
      process.stdout.write(formatChecks(checks) + "\n");
      return checks.some((c) => c.level === "fail") ? 1 : 0;
    }
    case "retention": {
      if (rest[0] !== "status") {
        process.stderr.write("usage: align supervise retention status\n(set windows in <ALIGN_SUPERVISION_HOME>/retention.json (default ~/.align-local/retention.json): light_days, routine_days, forensic_days, enabled)\n");
        return 2;
      }
      const { DatabaseSync } = await import("node:sqlite");
      const { loadPolicy, retentionStatus } = await import("./engine/retention.ts");
      const { policy, error } = loadPolicy(path.join(lay.home, "retention.json"));
      const db = new DatabaseSync(lay.db, { readOnly: true });
      try {
        const st = retentionStatus(db, policy);
        const mb = (f: string) => (fs.existsSync(f) ? (fs.statSync(f).size / 1e6).toFixed(1) : "0.0");
        const pragma = (n: string) => Object.values(db.prepare(`PRAGMA ${n}`).get() as Record<string, number>)[0];
        const free = ((pragma("freelist_count") * pragma("page_size")) / 1e6).toFixed(1);
        const incremental = pragma("auto_vacuum") === 2;
        const out = [
          `retention ${policy.enabled ? "on" : "off"}: light ${policy.light_days}d (reads, searches, control), routine ${policy.routine_days}d (commands that ran ok), forensic ${policy.forensic_days}d (edits, failures, tests and checks); commits, pushes and delivered steering kept`,
          ...(error ? [`  ${error} (defaults in use)`] : []),
          `raw history complete since: ${st.raw_complete_since ? new Date(st.raw_complete_since).toISOString() : "all of it (retention has not run)"}`,
          `database ${mb(lay.db)} MB, write-ahead log ${mb(lay.db + "-wal")} MB, ${free} MB free inside (${incremental ? "Align background service returns it in the background" : "run align supervise compact to return it and turn on background returns"})`,
          ...st.classes.map((c) => `  ${c.class.padEnd(9)} ${String(c.rows).padStart(8)} rows, oldest ${c.oldest}${c.past_window ? " (expiring)" : ""}`),
        ];
        process.stdout.write(out.join("\n") + "\n");
      } finally {
        db.close();
      }
      return 0;
    }
    case "compact": {
      const { openDb, compactDb } = await import("./db/open.ts");
      const db = openDb(lay.db);
      try {
        const r = compactDb(db);
        process.stdout.write(`align supervise compact: ${(r.before_bytes / 1e6).toFixed(1)} MB -> ${(r.after_bytes / 1e6).toFixed(1)} MB\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "mcp-stdio": {
      // --home, when given, is always the last two words (taken off above), so --harness and --profile come before it.
      const { harnessFromArgv, profileFromArgv, runStdio } = await import("./mcp-stdio.ts");
      await runStdio(lay.socket, false, process.cwd(), harnessFromArgv(rest, parentEnv), profileFromArgv(rest, parentEnv));
      return 0;
    }
    default:
      process.stderr.write(`align: unknown command "${cmd}"\n${SUPERVISE_USAGE}`);
      return 2;
  }
}
