// `align mission enable | disable | status` (PR 1), `align mission list | show | archive` and `align handoff` (PR 2),
// `align mission pass` (PR 3, served by locks-cli.ts missionPassCommand), `align mission failover` (PR 5) and
// `align mission check` (served by lane-cli.ts missionCheckCommand, which asks for a check command the same way).
//
// Mission mode is the switch file <supervision home>/mission-mode.json (mission-mode.ts) plus Align's own MCP
// registrations: enable rewrites every MCP registration that align supervise install made so it starts
// `align supervise mcp-stdio ... --profile mission --home <dir>` (HTTP adapters get ?profile=mission, the stdio
// adapter shim passes the profile to runStdio), and disable switches them back. Only MCP registrations change:
// hooks, the OpenCode plugin, the runtime and the service definition are never touched, and the background service
// is never installed, started, stopped or restarted. Running coding sessions load the change when they restart.
//
// enable loosens what agents can do (they get the mission tools), so only a person may run it (requirePersonFor), and
// from PR 3 on with a signed confirmation from the approval key (confirmCli, kind cli_override, D34): its `what` names
// mission_enable, the supervision home (missionEnableTarget) and what the switch turns on (missionEnableSha256); the
// confirmation is bound to "mission_enable:<target>" and its "hc_" id is written into the switch file, where align-d
// verifies it on read (D17, D33). disable only tightens, so anyone may run it. Every file a switch writes, the switch
// file included, is saved first; if any write fails, every saved file is put back and the command exits 1.
//
// list and show read the ledger read-only and never upgrade it; a ledger from before missions (no missions table or
// sessions.mission_id column) simply has none (hasTable and PRAGMA table_info first, c.5). archive (a hide action: no
// person check) writes through missions.ts archiveMission. A missing ledger is never created.
//
// `align handoff [<mission id>|<folder>] [--branch <b>] [--format md|json] [--refresh] [--copy]` prints the mission's
// handoff packet (engine/handoff.ts): the stored one when it is current, else one built in memory from the
// read-only ledger; --refresh rebuilds and stores it (materializeHandoff); --copy hands it to the clipboard adapter
// (platform/clipboard.ts) instead of printing it. Everything stays in the supervision home: the workspace home is
// never created.
//
// `align mission failover <mission id> [--to <harness>]` answers a stop Align recorded for the mission (its harness hit
// a usage limit, or its provider kept returning errors) with "switch": engine/failover.ts reopenFailover finds the row
// and decideFailover hands the mission's handoff to another harness through a dispatch port built here, in the CLI
// process (cliFailoverDispatch). Anyone may run it; what it can do depends on who does:
//   - Align's background service runs with active push: this process pushes nothing. The task is queued and the
//     service wakes the session, so the same task never starts two turns. A worker session is started here only in
//     this case (the person allowed that only while the service runs with --wake, and the service is what watches a
//     worker's budget and end).
//   - Otherwise a person at the terminal gets a push from this process, through the same checks align-d makes before
//     every push (cliWakeGate), and the command waits until the push has ended.
//   - Otherwise (an agent's shell) the task is only queued: the command gives an agent nothing align_delegate does
//     not, and never the active push the person did not turn on.
// `--auto on` lets Align make the switch with nobody asked, so it takes a person and a signed confirmation (confirmCli,
// kind cli_override, command failover_auto_on, bound to the mission); `--auto off` tightens and needs nothing. A stop
// the person answered with Hold is theirs: a shell that fails the terminal check is refused, and a terminal changes it
// only with the person's signed confirmation for that row and target (command failover_reopen_held, spent by
// reopenFailover when it reopens the row), because an agent passes the terminal check under a pseudo-terminal (D34).
// The failovers table and missions.auto_failover are written only through engine/failover.ts (D13).
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home; HOME, CLAUDE_CONFIG_DIR,
// CODEX_HOME, CURSOR_HOME, GEMINI_CLI_HOME and XDG_CONFIG_HOME locate the coding apps' files, as for install).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { hasTable, openDb, openDbReadOnly, stmt, type Db } from "./db/open.ts";
import {
  approvalKeyWithoutPassphrase, bindConfirmation, confirmationCovers, confirmCli, confirmPreflight, newestBoundConfirmation, revokeBoundConfirmations, revokeConfirmation, KEY_WITHOUT_PASSPHRASE_TEXT, relaxWhat, v3ApprovalPort, v3ProofVerifier,
  type ApprovalPort, type ProofVerifier, type RelaxRequest,
} from "./engine/confirm.ts";
import { failoverDispatch, type FailoverDispatch, type SpawnDeps } from "./engine/dispatch.ts";
import {
  AUTO_FAILOVER_SPACING_MS, autoFailoverConfirmed, autoFailoverOn, decideFailover, FAILOVER_AUTO_COMMAND, failoverAutoBinding, failoverAutoSha256, FailoverError,
  failoverHoldRequest, getFailover, HELD_BY_PERSON_TEXT, reopenFailover, setAutoFailover, type FailoverRow, type HoldChange,
} from "./engine/failover.ts";
import { buildHandoff, homeless, materializeHandoff, packetHome, readPacket, withNotRecorded, type HandoffPacketV1 } from "./engine/handoff.ts";
import { listLanes } from "./engine/lanes.ts";
import { markLaunchEnded, updateLaunch } from "./engine/launch.ts";
import { harnessLabel } from "./engine/mailbox.ts";
import { DEFERRED_DISPATCH_TTL_MS, PENDING_TTL_MS } from "./engine/mc-thresholds.ts";
import { SPAWN_NEEDS_PUSH_TEXT, SPAWN_PUSH_STEPS_TEXT } from "./engine/dispatch.ts";
import { createFailoverBatonDispatch, type FailoverBatonDeps } from "./engine/relay.ts";
import { effectiveVerifySource, verifySourceLabel } from "./engine/verify-gate.ts";
import {
  archiveMission, getMission, LIVE_STATUSES, listMissions, MISSION_ID, MISSION_LIVE_WINDOW_MS, missionForFolder, normalizeHarness, type MissionRow, type MissionSummary,
} from "./engine/missions.ts";
import type { WakeDeps, WakeGate } from "./engine/wake.ts";
import { writeAtomic } from "./install/fsx.ts";
import { installedServiceWake, mcpProfileStatus, planMcpProfile, type McpProfile, type McpProfilePlan, type RegistrationProfile } from "./install/unified.ts";
import { parseOptions, type McIo, type ParsedOptions } from "./mc-cli.ts";
import { AGENT_ENV_MARKERS } from "../hooks/siblings.ts";
import { PERSON_ONLY_HINT, personPresentIn, requirePersonFor } from "./mc-person.ts";
import {
  MISSION_CONFIRM_TEXT, MISSION_ENABLE_COMMAND, missionEnableSha256, missionEnableTarget, missionModeFile, missionOffText, readMissionMode, setMissionMode, type MissionModeV1,
} from "./mission-mode.ts";
import { layout } from "./paths.ts";
import type { ClipboardAdapter } from "./platform/clipboard.ts";
import { launchBackground, type LaunchSpawnDeps } from "./platform/spawn.ts";
import { activityFields, activityFor, OVER_TEXT } from "./engine/status.ts";
import { serviceOffNote, type ServiceOff } from "./service-off.ts";
import { stallJson, stallsNow } from "./engine/detectors.ts";
import { displayModel } from "./spend/tiers.ts";
import { DAY, HOUR } from "./time.ts";
import { resolveRepo } from "./workstream.ts";

/** Writes one file atomically; mode undefined keeps the file's current mode. Injectable for failure tests. */
export type MissionWriter = (file: string, data: Buffer, mode?: number) => void;

export interface MissionDeps {
  /** Default: process.stdout and process.stderr. */
  io?: McIo;
  /** Clock for changed_at (default Date.now). */
  now?: () => number;
  /** Whether a person runs this command (default: the terminal and agent marker check in mc-person.ts). */
  personPresent?: boolean;
  /** Default: a temp file in the same folder, then rename. */
  write?: MissionWriter;
  /** align handoff --copy: the clipboard (default clipboardFor this platform; null means none was found). */
  clipboard?: ClipboardAdapter | null;
  /** The folder align handoff resolves relative folders against (default process.cwd). */
  cwd?: () => string;
  /** The home folder handoff paths are shown under as ~ (default packetHome(env): HOME, or USERPROFILE on Windows). */
  home?: string;
  /** Whether stdout is a terminal (default process.stdout.isTTY): JSON for a pipe ends without a newline. */
  isTTY?: boolean;
  /** align mission enable: the approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  approvalPort?: ApprovalPort;
  /**
   * align mission enable: the verifier the confirmation is recorded with; align mission status: the one the switch's
   * proof is checked with (default v3ProofVerifier of the home, read only).
   */
  verifier?: ProofVerifier;
  /** Wall clock for the time spent in the approval window (default Date.now). */
  clock?: () => number;
  /**
   * align mission status and enable: whether the installed align-d runs with active push, which the spawn rung needs
   * besides --allow-spawn (default installedServiceWake of the home; null: not known).
   */
  serviceWake?: () => boolean | null;
  /** align mission pass and failover --auto on: the platform (default process.platform; tests pass win32). */
  platform?: NodeJS.Platform;
  /**
   * align mission failover: how the task is handed over (default cliFailoverDispatch, built from the fields below).
   * Null: nothing can hand it over here, so the switch fails with the engine's own sentence.
   */
  failoverDispatch?: FailoverDispatch | null;
  /** align mission failover: GET /health of the background service, null when nothing answers (default daemonHealth of remote-cli.ts). */
  serviceHealth?: (socket: string) => Promise<Record<string, unknown> | null>;
  /** align mission failover: the push ports of this process (default realWakeDeps over the environment align-d gives its own). */
  wake?: WakeDeps;
  /** align mission failover: starts a worker session (default: the real one, loaded when a session is started); null never starts one. */
  spawn?: SpawnDeps | null;
  /** align mission failover: test seam for starting the incoming Baton worker process during lane handoff. */
  batonSpawn?: FailoverBatonDeps["spawn"];
  /** align mission failover: the workspace home whose stop and hold marks a push respects (default ~/.align, as align-d's default). */
  workspaceHome?: string;
  /** The background service is off, and since when (mc-cli.ts): what these commands print is what it knew then. */
  serviceOff?: ServiceOff | null;
  /** align mission failover: how long a push from this process may take (default CLI_PUSH_WAIT_MS; tests pass less). */
  pushWaitMs?: number;
}

export const MISSION_USAGE = `usage: align mission enable | disable | status | list | show <mission id> | archive <mission id>
       | check <mission id> ["<command>"] | pass <mission id> <1h..24h|off>
       | failover <mission id> [--to <harness>] | --auto on|off

  enable [--allow-spawn] [--allow-software-key]
                          turn mission mode, and with it Mission Control, on: Align's MCP registrations offer your
                          coding apps the mission tools, and the background service checks watches (with your own gh
                          for GitHub ones), asks your own gcloud about cloud machines agents create, shows notices and,
                          once you set it up, uses Slack. Nothing of this runs before (a person only, confirmed with their approval key; on Linux with no key yet,
                          --allow-software-key sets one up); --allow-spawn also lets Align start new worker sessions,
                          each in a lane of its own, for tasks no open session can take, while Align's background
                          service runs with --wake; enable without it turns that off again. A worker gets no
                          permission option: your own Claude Code or Codex settings decide what it may edit, and
                          which settings let it edit without stopping at a prompt has not been checked
  disable                 turn mission mode and Mission Control off (a running service stops it within seconds) and
                          switch the registrations back to the default tools
  status                  whether mission mode is on, whether Align may start worker sessions, and which MCP
                          registrations carry the mission tools
  list [--all] [--json]   missions with activity in the last 7 days, newest first; --all adds older and archived ones
  show <mission id> [--json]
                          one mission: sessions per coding app, the last check, open items, delegated tasks and model
                          mismatches
  check <mission id> ["<command>"] [--allow-software-key]
                          the command that decides whether the mission's checks pass, for example "npm test". With a
                          command, set or change it (a person only, confirmed with their approval key): from then on
                          only that command counts, a session that changed code is asked to run it before it stops,
                          and a lane of the mission lands only after it passed there
  archive <mission id>    hide a mission from align mission list until new work starts on it; its sessions keep their
                          records
  pass <mission id> <1h..24h|off> [--allow-software-key]
                          a Mission Pass: under a gated lock, agents on that mission do local reversible work without
                          asking until it ends (a person only, confirmed with their approval key); off ends it now
  failover <mission id> [--to <harness>]
                          hand a mission whose coding app stopped on a usage limit, or on repeated provider errors,
                          to another coding app now: the one you name (claude-code, codex, antigravity, cursor,
                          gemini-cli or opencode), else the one Align suggested; a stop you answered with Hold
                          changes only when you confirm with your approval key (on Linux with no key yet,
                          add --allow-software-key)
  failover <mission id> --auto on|off [--allow-software-key]
                          on: let Align make that switch without asking, at most once in 6 hours per mission, while
                          its background service runs with --wake (a person only, confirmed with their approval key;
                          refused on Windows for now); off: Align asks you again

A mission id is ms_ and 16 more characters; align mission list shows them. Coding sessions that are already open load
an enable or disable when they restart. An approval window names the command and what it acts on; approve only what
you started, because an agent can start a command that opens the window.
`;

/** What the switch does to the background service, printed after enable and disable. */
export const MISSION_STARTS_TEXT = "While it runs, Align's background service now checks watches (GitHub ones with your own gh), asks your own gcloud about cloud machines agents create, and shows notices. Slack is used only after align remote slack setup.";
export const MISSION_STOPS_TEXT = "Align's background service stops checking watches and cloud machines and sends no notices.";

/** What align mission show, align mission archive and align handoff print for an id the ledger does not hold. */
export const UNKNOWN_MISSION = "No mission with that id. Run align mission list.";
/** align mission list without --all: missions with session activity this recent. */
export const MISSION_LIST_WINDOW_MS = 7 * DAY;
/** Most missions align mission list prints. */
export const MISSION_LIST_MAX = 500;

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

const defaultWrite: MissionWriter = (file, data, mode) => writeAtomic(file, data, mode ?? 0o600, mode === undefined);

const PROFILE_WORDS: Record<RegistrationProfile, string> = {
  default: "default tools",
  mission: "mission tools",
  changed: "changed after install",
  missing: "not registered",
  unreadable: "could not be read",
};

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** Paths and ids come from the person's own files; strip control characters so they print as one plain line. */
const plain = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, "");
const names = (list: { name: string }[]): string => list.map((r) => plain(r.name)).join(", ");
/** An error message as a sentence: trimmed, with a closing period when it has no closing punctuation (OS and JSON errors). */
const sentence = (s: string): string => {
  const t = s.trim();
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
};

interface Snapshot {
  file: string;
  bytes: Buffer | null;
  mode: number;
}

function snapshot(file: string): Snapshot {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { file, bytes: null, mode: 0o600 };
  if (!st.isFile()) throw new Error(`${file} is not a regular file.`);
  return { file, bytes: fs.readFileSync(file), mode: st.mode & 0o777 };
}

function current(file: string): { bytes: Buffer; mode: number } | null {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  return { bytes: fs.readFileSync(file), mode: st.mode & 0o777 };
}

/** Put every saved file back as it was (bytes and mode); a file that did not exist is removed. Returns the failures. */
function restore(snaps: readonly Snapshot[]): string[] {
  const failures: string[] = [];
  for (const s of [...snaps].reverse()) {
    try {
      fs.rmSync(`${s.file}.align-tmp-${process.pid}`, { force: true });
      const now = current(s.file);
      if (s.bytes === null) {
        if (fs.lstatSync(s.file, { throwIfNoEntry: false })) fs.rmSync(s.file, { force: true });
        continue;
      }
      if (now && now.bytes.equals(s.bytes) && now.mode === s.mode) continue;
      writeAtomic(s.file, s.bytes, s.mode, false);
    } catch (err) {
      failures.push(`${s.file} (${(err as Error).message})`);
    }
  }
  return failures;
}

function registrationLines(plan: McpProfilePlan): string[] {
  if (!plan.installed) return ["No Align background service install was found (align supervise install), so Align manages no MCP registration."];
  if (!plan.registrations.length) return ["The Align install has no MCP registrations (it was installed with --no-mcp)."];
  const width = Math.max(...plan.registrations.map((r) => plain(r.name).length));
  return [
    "MCP registrations made by align supervise install:",
    ...plan.registrations.map((r) => `  ${plain(r.name).padEnd(width)}  ${PROFILE_WORDS[r.profile].padEnd(21)}  ${plain(r.file)}`),
  ];
}

async function status(home: string, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo): Promise<number> {
  const file = missionModeFile(home);
  const mode = readMissionMode(home);
  const lines: string[] = [];
  // align-d treats an enabled switch as on only while its proof verifies (D17, D34, lock-watch.ts missionModeCheck):
  // read the same way here, read only, so status never says on while Align treats the switch as off.
  let proven = false;
  if (mode?.enabled) {
    const ownVerifier = deps.verifier ? null : v3ProofVerifier(home, deps.now ? { now: deps.now } : {});
    try {
      proven = enabledWithProof(home, mode, deps.verifier ?? ownVerifier!);
    } finally {
      ownVerifier?.close();
    }
  }
  if (mode?.enabled && !proven) {
    lines.push(`Mission mode: on in the switch file since ${when(mode.changed_at)}, but its approval does not verify, so Align treats it as off. ${MISSION_CONFIRM_TEXT}`);
  } else if (mode) lines.push(`Mission mode: ${mode.enabled ? "on" : "off"}, since ${when(mode.changed_at)}.`);
  else if (fs.lstatSync(file, { throwIfNoEntry: false })) lines.push(`Mission mode: off. The switch file ${plain(file)} is not valid, so Align treats mission mode as off.`);
  else lines.push("Mission mode: off (it has not been turned on).");
  // On, and the service that runs may still have been started without the notices: it says so itself.
  const kept = proven ? (await (await import("./remote-cli.ts")).daemonHealth(layout(home).socket))?.mission_off : null;
  if (typeof kept === "string") lines.push(plain(kept));
  // Whether align-d may start worker sessions (spawnAllowed): only while the switch is on with a proof that covers
  // allow_spawn as the file holds it (a proof checked against the file's own allow_spawn, so a hand-edited true is off).
  // Printed after the registrations, so the first two lines stay the switch and the install, as before PR 4.
  const spawnLine = proven && mode?.allow_spawn
    ? `Starting worker sessions: allowed. Align may start a worker in a new lane when no open session can take a task.${spawnPushNote(home, deps)}`
    : `Starting worker sessions: not allowed.${proven ? " align mission enable --allow-spawn allows it." : ""}`;
  // B10 rule 1: repeated while Mission Control's approval key (<home>/approvals, D32) is stored without a passphrase.
  // A read only check: it never creates the approvals folder or a store.
  const keyLine = approvalKeyWithoutPassphrase(home) ? [KEY_WITHOUT_PASSPHRASE_TEXT] : [];
  let plan: McpProfilePlan;
  try {
    plan = mcpProfileStatus(home, env);
  } catch (err) {
    lines.push(`Could not read the Align install record: ${plain((err as Error).message)}`, spawnLine, ...keyLine);
    io.out(`${lines.join("\n")}\n`);
    return 1;
  }
  lines.push(...registrationLines(plan));
  const want: RegistrationProfile = mode?.enabled ? "mission" : "default";
  const off = plan.registrations.filter((r) => r.profile === (want === "mission" ? "default" : "mission"));
  if (off.length) lines.push(`${names(off)} ${off.length === 1 ? "does" : "do"} not match mission mode. Run align mission ${want === "mission" ? "enable" : "disable"} again to switch ${off.length === 1 ? "it" : "them"}.`);
  const broken = plan.registrations.filter((r) => r.profile === "changed" || r.profile === "unreadable");
  if (broken.length) lines.push("align supervise doctor shows what changed.");
  lines.push(spawnLine, ...keyLine);
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * After a disable: revoke every enable proof spent on this home (D17, D34), so a switch file written back on with an
 * old proof id reads as off in align-d and here. Best effort: when the ledger cannot be written the switch is still off
 * and the person is told to run the disable again.
 */
function revokeEnableProofs(home: string, io: McIo): void {
  const file = layout(home).db;
  if (!fs.existsSync(file)) return;
  let db: Db | null = null;
  try {
    db = openDb(file);
    revokeBoundConfirmations(db, "cli_override", `${MISSION_ENABLE_COMMAND}:${missionEnableTarget(home)}`);
  } catch (err) {
    io.err(`align: Mission mode is off, but Align could not retire its approval in the ledger (${plain((err as Error).message)}). Run align mission disable again.\n`);
  } finally {
    db?.close();
  }
}

/** Write the switch (with the enable's confirmation id, or null for a disable) and switch every registration. */
function switchMode(enable: boolean, home: string, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, proof: string | null, allowSpawn = false): number {
  const target: McpProfile = enable ? "mission" : null;
  const write = deps.write ?? defaultWrite;
  const now = (deps.now ?? Date.now)();
  const refuse = (why: string): number => {
    io.err(`align: Mission mode was not changed. ${plain(why)}\n`);
    return 1;
  };
  let plan: McpProfilePlan;
  let snaps: Snapshot[];
  try {
    plan = planMcpProfile(home, env, target);
    snaps = [missionModeFile(home), ...plan.writes.map((w) => w.file)].map(snapshot);
  } catch (err) {
    return refuse(`${sentence((err as Error).message)} align supervise doctor shows every registration.`);
  }
  // Nothing to change: the switch is already off (a missing or invalid file is off) and no registration differs. An
  // enable always writes the switch, so the new confirmation id is recorded in it.
  const stored = readMissionMode(home);
  if (!enable && !plan.writes.length && stored?.enabled !== true) {
    revokeEnableProofs(home, io);
    io.out(`Mission mode is already off.\n${plan.registrations.length ? "Every MCP registration already offers the default tools.\n" : ""}`);
    return 0;
  }
  const writeSwitch = () => setMissionMode(home, enable, now, write, enable ? proof : null, enable && allowSpawn, AGENT_ENV_MARKERS.some((name) => env[name]));
  const writeRegistrations = plan.writes.map((w) => () => {
    const cur = current(w.file);
    if (!cur || !cur.bytes.equals(w.before)) throw new Error(`${w.file} changed while Align was switching it.`);
    write(w.file, w.after);
  });
  try {
    for (const step of enable ? [writeSwitch, ...writeRegistrations] : [...writeRegistrations, writeSwitch]) step();
  } catch (err) {
    const failed = restore(snaps);
    const back = failed.length
      ? ` Align could not put these files back: ${failed.map(plain).join("; ")}.`
      : " Every file Align changed is back as it was.";
    return refuse(`A write failed: ${sentence((err as Error).message)}${back}`);
  }
  if (!enable) revokeEnableProofs(home, io);
  const want: RegistrationProfile = enable ? "mission" : "default";
  const switched = plan.registrations.filter((r) => r.profile !== want && r.profile !== "missing");
  const missing = plan.registrations.filter((r) => r.profile === "missing");
  const lines = [enable ? (allowSpawn ? `Mission mode is on, and Align may start worker sessions in new lanes.${spawnPushNote(home, deps)}` : "Mission mode is on.") : "Mission mode is off."];
  const tools = enable ? "the mission tools" : "the default tools";
  if (!plan.installed) lines.push("No Align background service install was found (align supervise install), so no MCP registration was switched.");
  else if (switched.length) lines.push(`Switched ${switched.length} MCP ${switched.length === 1 ? "registration" : "registrations"} to ${tools}: ${names(switched)}.`, "Restart open coding sessions to load the change.");
  else if (plan.registrations.length) lines.push(`Every MCP registration already offers ${tools}.`);
  if (missing.length) lines.push(`Not registered any more, left as is: ${names(missing)}.`);
  lines.push(enable ? MISSION_STARTS_TEXT : MISSION_STOPS_TEXT);
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * The spawn rung's other condition, after a line that says spawning is allowed: align-d must run with active push on.
 * The installed service's command line tells (installedServiceWake): off says Align starts none and how to turn it on
 * (dispatch.ts SPAWN_NEEDS_PUSH_TEXT, the text a deferred delegate gives too); not known names the condition and the
 * same steps (SPAWN_PUSH_STEPS_TEXT: an installed service is uninstalled before install --wake); on adds nothing.
 */
function spawnPushNote(home: string, deps: MissionDeps): string {
  let wake: boolean | null = null;
  try {
    wake = (deps.serviceWake ?? (() => installedServiceWake(home)))();
  } catch {
    wake = null;
  }
  if (wake === true) return "";
  if (wake === false) return `\n${SPAWN_NEEDS_PUSH_TEXT}`;
  // Not known: an install record whose service file is gone or unreadable reads the same as no install, and an
  // installed service cannot be installed again over itself (installUnified refuses), so the steps are named for both.
  return ` It does so only while Align's background service runs with --wake, and Align cannot tell whether it does. ${SPAWN_PUSH_STEPS_TEXT} With no service at all: run align supervise up --wake, or align supervise install --wake.`;
}

/**
 * Run `align mission <argv>`. Returns 0 on success, 1 when a switch failed (every file put back) or the install record
 * cannot be read, 2 on a usage error. Throws McStop (exit 1) when `enable` is run without a person or its approval is
 * refused (needsKeyText, with the refusal's hint).
 */
export async function missionCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MissionDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  const [sub, ...args] = argv;
  if (argv.some((a) => a === "--help" || a === "-h") || sub === "help") {
    io.out(MISSION_USAGE);
    return 0;
  }
  const usage = (message: string): number => {
    io.err(`align: ${message}\n\n${MISSION_USAGE}`);
    return 2;
  };
  if (!sub) return usage("Name a mission command: enable, disable, status, list, show, check, archive, pass or failover.");
  if (sub === "failover") return await failoverCommand(args, env, deps, io, usage);
  if (sub === "check") {
    const { missionCheckCommand } = await import("./lane-cli.ts");
    return await missionCheckCommand(args, env, {
      out: (t) => io.out(t), err: (t) => io.err(t),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.personPresent !== undefined ? { personPresent: deps.personPresent } : {}),
      ...(deps.approvalPort ? { approval: deps.approvalPort } : {}),
      ...(deps.verifier ? { verifier: deps.verifier } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.platform ? { platform: deps.platform } : {}),
    });
  }
  if (sub === "pass") {
    if (!args.length) return usage("align mission pass takes a mission id and a time from 1h to 24h, or off.");
    const { missionPassCommand } = await import("./locks-cli.ts");
    return await missionPassCommand(args, env, {
      out: (t) => io.out(t), err: (t) => io.err(t),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.personPresent !== undefined ? { personPresent: deps.personPresent } : {}),
      ...(deps.approvalPort ? { approval: deps.approvalPort } : {}),
      ...(deps.verifier ? { verifier: deps.verifier } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.cwd ? { cwd: deps.cwd() } : {}),
      ...(deps.platform ? { platform: deps.platform } : {}),
    });
  }
  if (sub === "list" || sub === "show" || sub === "archive") {
    const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    const now = (deps.now ?? Date.now)();
    if (sub === "list") {
      const all = args.filter((a) => a === "--all").length;
      const json = args.filter((a) => a === "--json").length;
      const other = args.find((a) => a !== "--all" && a !== "--json");
      if (other !== undefined) return usage(`align mission list takes only --all and --json (got ${plain(other).slice(0, 40)}).`);
      if (all > 1 || json > 1) return usage(`${all > 1 ? "--all" : "--json"} was given twice.`);
      return listCommand(home, !!all, !!json, now, io, deps.serviceOff ?? null);
    }
    const ids = args.filter((a) => !(sub === "show" && a === "--json"));
    const json = args.length - ids.length;
    if (json > 1) return usage("--json was given twice.");
    if (ids.length !== 1) return usage(`align mission ${sub} takes one mission id${sub === "show" ? " (and --json)" : ""}, for example align mission ${sub} ms_0123456789abcdef.`);
    if (ids[0].startsWith("-")) return usage(`Unknown option ${plain(ids[0]).slice(0, 40)}.`);
    if (!MISSION_ID.test(ids[0])) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    if (sub === "show") return showCommand(home, ids[0], !!json, now, deps, env, io);
    return archiveCommand(home, ids[0], now, io);
  }
  if (sub !== "enable" && sub !== "disable" && sub !== "status") return usage(`Unknown mission command: ${plain(sub).slice(0, 40)}.`);
  // enable takes --allow-software-key once, as the other commands that ask for the approval key do (Linux, no key yet),
  // and --allow-spawn once (PR 4, D17), in either order.
  let softwareKey = false;
  let allowSpawn = false;
  while (sub === "enable" && args.length && (args[0] === "--allow-software-key" || args[0] === "--allow-spawn")) {
    const flag = args.shift()!;
    if (flag === "--allow-software-key" ? softwareKey : allowSpawn) return usage(`${flag} was given twice.`);
    if (flag === "--allow-software-key") softwareKey = true;
    else allowSpawn = true;
  }
  if (args.length) return usage(`align mission ${sub} takes no ${args[0].startsWith("-") ? "options" : "arguments"}${sub === "enable" ? " but --allow-spawn and --allow-software-key" : ""} (got ${plain(args[0]).slice(0, 40)}).`);
  const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  if (sub === "status") return await status(home, env, deps, io);
  if (sub === "enable") {
    requirePersonFor("align mission enable", env, deps.personPresent);
    return await enableMode(home, env, deps, io, softwareKey, allowSpawn);
  }
  return switchMode(false, home, env, deps, io, null);
}

/** The window's question for align mission enable. */
const ENABLE_STATEMENT = "Turn on mission mode? Your coding apps get the mission tools, so agents can steer each other's sessions and hand them tasks.";
/** The window's question for align mission enable --allow-spawn: spawning starts paid sessions, so it says so. */
const ENABLE_SPAWN_STATEMENT =
  "Turn on mission mode and let Align start worker sessions? Agents can steer each other's sessions and hand them tasks, and Align may start a new paid coding session in a lane of its own for a task no open session can take.";

/** The cli_override `what` an enable confirmation signs (D34). */
function enableWhat(home: string, allow_spawn: boolean): string {
  return relaxWhat("cli_override", { command: MISSION_ENABLE_COMMAND, target: missionEnableTarget(home), sha256: missionEnableSha256(allow_spawn) });
}

/** Whether the switch is on with a proof this ledger holds for exactly this enable, as `verifier` judges it now. */
function enabledWithProof(home: string, mode: MissionModeV1 | null, verifier: ProofVerifier): boolean {
  if (!mode?.enabled || !mode.proof_id) return false;
  const file = layout(home).db;
  if (!fs.existsSync(file)) return false;
  let db: Db | null = null;
  const target = missionEnableTarget(home);
  const sha = missionEnableSha256(mode.allow_spawn);
  try {
    db = openDbReadOnly(file);
    // The newest enable still spent on this home (a disable revokes it, a later enable supersedes it).
    if (!db || newestBoundConfirmation(db, "cli_override", `${MISSION_ENABLE_COMMAND}:${target}`) !== mode.proof_id) return false;
    return confirmationCovers(db, verifier, mode.proof_id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === MISSION_ENABLE_COMMAND && o.target === target && o.sha256 === sha;
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** missionOffText for a command: align-d checks the switch's approval, and a command has to read it the same way. */
export function missionOffNow(home: string): string | null {
  const mode = readMissionMode(home);
  if (!mode?.enabled) return missionOffText(home);
  const verifier = v3ProofVerifier(home);
  try {
    return missionOffText(home, Date.now(), enabledWithProof(home, mode, verifier));
  } finally {
    verifier.close();
  }
}

/**
 * align mission enable [--allow-spawn] (D34, D17): plan the switch (refusing before any window when a registration
 * cannot be switched), then ask for the person's signed confirmation, record and bind it in the ledger, and write the
 * switch with its id. The confirmation's sha256 is missionEnableSha256(allowSpawn), so a proof for a plain enable never
 * covers a switch whose allow_spawn reads true. A switch that is already on without spawning, with a proof that
 * verifies, and registrations that already match, need no window for a plain enable; --allow-spawn always asks.
 */
async function enableMode(home: string, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, allowSoftwareKey: boolean, allowSpawn = false): Promise<number> {
  const now = (deps.now ?? Date.now)();
  let plan: McpProfilePlan;
  try {
    plan = planMcpProfile(home, env, "mission");
  } catch (err) {
    io.err(`align: Mission mode was not changed. ${plain(`${sentence((err as Error).message)} align supervise doctor shows every registration.`)}\n`);
    return 1;
  }
  const ownVerifier = deps.verifier ? null : v3ProofVerifier(home, deps.now ? { now: deps.now } : {});
  const verifier = deps.verifier ?? ownVerifier!;
  try {
    const stored = readMissionMode(home);
    if (!allowSpawn && !plan.writes.length && stored?.allow_spawn === false && enabledWithProof(home, stored, verifier)) {
      io.out(`Mission mode is already on.\n${plan.registrations.length ? "Every MCP registration already offers the mission tools.\n" : ""}`);
      return 0;
    }
    const port = deps.approvalPort ?? v3ApprovalPort(env, { allowSoftwareKey, ...(deps.now ? { now: deps.now } : {}) });
    const request = { kind: "cli_override", what: enableWhat(home, allowSpawn), statement: allowSpawn ? ENABLE_SPAWN_STATEMENT : ENABLE_STATEMENT } as const;
    // Refused (not a person, or Windows) before anything is written.
    confirmPreflight(env, port, request);
    // The ledger records the confirmation; the supervision home is created private when it does not exist yet.
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const db = openDb(layout(home).db);
    let proof: string;
    try {
      const target = missionEnableTarget(home);
      proof = await confirmCli(env, port, db, verifier, request, now, deps.clock ?? Date.now);
      if (!bindConfirmation(db, proof, `${MISSION_ENABLE_COMMAND}:${target}`, now)) {
        io.err("align: Mission mode was not changed. That approval was already used. Run align mission enable again.\n");
        return 1;
      }
    } finally {
      db.close();
    }
    const code = switchMode(true, home, env, deps, io, proof, allowSpawn);
    // The switch was put back as it was, so the approval just spent must not stay the newest enable: align-d reads the
    // switch as on only while its proof is the newest one (missionModeCheck), and a switch that was on still names the
    // proof before this one.
    if (code !== 0) retireUnusedEnable(home, proof, io);
    return code;
  } finally {
    ownVerifier?.close();
  }
}

/**
 * Revoke an enable proof whose switch write failed (enableMode). Best effort: when the ledger cannot be written, the
 * person is told to run the enable again, which spends a newer proof.
 */
function retireUnusedEnable(home: string, proof: string, io: McIo): void {
  let db: Db | null = null;
  try {
    db = openDb(layout(home).db);
    revokeConfirmation(db, proof, `${MISSION_ENABLE_COMMAND}:${missionEnableTarget(home)}`);
  } catch (err) {
    io.err(`align: Align could not retire the approval it did not use (${plain((err as Error).message)}). Run align mission enable again.\n`);
  } finally {
    db?.close();
  }
}

// ---- missions: list, show, archive -------------------------------------------------------------------------------

/** Whether this ledger has missions at all (v14): a ledger from before them is read as holding none. */
function missionsReady(db: Db): boolean {
  if (!hasTable(db, "missions") || !hasTable(db, "sessions")) return false;
  try {
    return (db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).some((c) => c.name === "mission_id");
  } catch {
    return false;
  }
}

/**
 * The ledger opened read-only, or null when there is none (it is never created). A file that is not Align's, or cannot
 * be opened, is reported on stderr and gives the exit code 1 instead.
 */
function readLedger(home: string, io: McIo, what: string): Db | null | 1 {
  const file = layout(home).db;
  if (!fs.existsSync(file)) return null;
  try {
    return openDbReadOnly(file);
  } catch (err) {
    io.err(`align ${what}: could not read the Align ledger at ${plain(file)} read-only (${plain((err as Error).message)}).\n`);
    return 1;
  }
}

const ago = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} days ago`;
};
/** What the mission's sessions are doing now. Null while the service is off, when nobody knows, and for an older store. */
function activityNow(db: Db, mission_id: string, now: number, off: ServiceOff | null | undefined): ReturnType<typeof activityFields> | null {
  if (off) return null;
  try {
    const a = activityFor(db, { sql: "mission_id = ?", args: [mission_id] }, now);
    return a && activityFields(a, now);
  } catch {
    return null;
  }
}
const isoOf = (ms: number | null | undefined): string | null => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());

const STATUS_WORDS: Record<string, string> = {
  active: "active", waiting_human: "waiting for you", stalled: "stalled", paused: "paused", done: "done", archived: "archived",
};

/** "sample-app (feature/sample-flow)", with the status in words when it is not active: "... [archived]". */
function missionLine(m: { title: string; status: string }): string {
  return m.status === "active" ? plain(m.title) : `${plain(m.title)} [${STATUS_WORDS[m.status] ?? plain(m.status)}]`;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "Claude Code: 2 sessions, 1 live; Codex: 1 session, 1 live" */
function harnessCounts(sessions: { harness: string; live: number; total: number }[]): string {
  if (!sessions.length) return "no sessions";
  return sessions.map((s) => `${harnessLabel(s.harness)}: ${count(s.total, "session")}${s.live ? `, ${s.live} live` : ""}`).join("; ");
}

function listCommand(home: string, all: boolean, json: boolean, now: number, io: McIo, off: ServiceOff | null): number {
  const db = readLedger(home, io, "mission list");
  if (db === 1) return 1;
  const since = all ? 0 : now - MISSION_LIST_WINDOW_MS;
  let missions: (MissionSummary & { activity: ReturnType<typeof activityNow> })[] = [];
  try {
    if (db && missionsReady(db)) missions = listMissions(db, { since, includeArchived: all, limit: MISSION_LIST_MAX }, now).map((m) => ({ ...m, activity: activityNow(db, m.mission_id, now, off) }));
  } finally {
    db?.close();
  }
  if (json) {
    io.out(`${JSON.stringify({
      since: all ? null : isoOf(since),
      ...(off ? { service_off_since: isoOf(off.since) } : {}),
      missions: missions.map((m) => ({
        mission_id: m.mission_id, title: m.title, status: m.status, repo_root: m.repo_root, git_branch: m.git_branch, project_id: m.project_id,
        last_active_at: isoOf(m.last_active_at), activity: m.activity,
        sessions: m.sessions.map((s) => ({ harness: s.harness, label: harnessLabel(s.harness), live: s.live, total: s.total })),
      })),
    }, null, 2)}\n`);
    return 0;
  }
  if (!missions.length) {
    io.out(all
      ? "No missions yet. Align starts one when a coding session works in a git repository or a project folder, or, anywhere else, from the session's first request.\n"
      : "No missions with activity in the last 7 days. align mission list --all shows older and archived ones.\n");
    return 0;
  }
  const lines = [all ? "Every mission, archived ones too, newest activity first:" : "Missions with activity in the last 7 days, newest first:"];
  for (const m of missions) {
    lines.push("", `  ${missionLine(m)}  ${m.mission_id}`, `    ${harnessCounts(m.sessions)}`, `    last activity ${when(m.last_active_at)} (${ago(now - m.last_active_at)})${m.activity ? `; now: ${m.activity.note}` : ""}`);
  }
  if (missions.length >= MISSION_LIST_MAX) lines.push("", `Showing the ${MISSION_LIST_MAX} with the newest activity.`);
  lines.push("", "align mission show <mission id> shows one; align handoff <mission id> prints its handoff.");
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

interface ShownPacket {
  packet: HandoffPacketV1;
  json: string;
  md: string;
  /** stored: the packet align-d keeps; built: built now because the stored one was missing or older than the activity. */
  source: "stored" | "built" | "refreshed";
  as_of: string;
}

/** True when a session of the mission was active after the stored packet was built (the refresh loop has not caught up). */
function packetStale(db: Db, mission_id: string, updated_at: number): boolean {
  const r = stmt(db, "SELECT MAX(last_active_at) AS last FROM sessions WHERE mission_id = ?").get(mission_id) as { last: number | null } | undefined;
  return r?.last != null && r.last > updated_at;
}

/**
 * The mission's handoff as of now: the stored packet when it is current, else one built in memory (read-only). Null
 * when neither exists (an unknown mission, or a build that failed with nothing stored).
 */
function currentPacket(db: Db, mission_id: string, now: number, home: string): ShownPacket | null {
  const stored = hasTable(db, "handoff_packets") ? readPacket(db, mission_id) : null;
  const parse = (j: string): HandoffPacketV1 | null => {
    try {
      return JSON.parse(j) as HandoffPacketV1;
    } catch {
      return null;
    }
  };
  if (stored && Number(stored.dirty) !== 1 && !packetStale(db, mission_id, stored.updated_at)) {
    const packet = parse(stored.packet_json);
    if (packet) return { packet, json: stored.packet_json, md: stored.packet_md, source: "stored", as_of: packet.as_of };
  }
  const built = buildHandoff(db, mission_id, now, home);
  if (built) return { packet: built.packet, json: built.json, md: built.md, source: "built", as_of: built.packet.as_of };
  const packet = stored ? parse(stored.packet_json) : null;
  return stored && packet ? { packet, json: stored.packet_json, md: stored.packet_md, source: "stored", as_of: packet.as_of } : null;
}

interface DispatchRow {
  dispatch_id: string;
  harness: string;
  state: string;
  rung: string;
  task: string;
  requested_model: string | null;
  requested_tier: string | null;
  observed_model: string | null;
  mismatch: number;
  created_at: number;
  updated_at: number;
  /** The status and expiry of the dispatch's mailbox message (null when it has none, or it was pruned). */
  message_status: string | null;
  message_expires_at: number | null;
}

const STATE_WORDS: Record<string, string> = {
  queued: "waiting to be delivered", delivered: "delivered", spawning: "starting a session", spawned: "session started",
  spawn_failed: "could not start a session", spawn_deferred: "held until a session starts", linked: "linked to its session",
};
/** A held task no session took within DEFERRED_DISPATCH_TTL_MS: align-d no longer delivers it (expiry is by age). */
const EXPIRED_WORDS = "expired: no session started within 24 hours";
/** A queued task whose message is gone, cancelled or past its expiry: no session will receive it. */
const NEVER_TAKEN_WORDS = "expired: the session never took it";
const heldExpired = (d: DispatchRow, now: number): boolean => d.state === "spawn_deferred" && Number(d.created_at) <= now - DEFERRED_DISPATCH_TTL_MS;
/**
 * A queued dispatch leaves "queued" only when its message is delivered (engine/dispatch.ts syncDelivered). When the
 * target never ran another hook, the message expires and the dispatch stays queued: it is shown as expired.
 */
const neverTaken = (d: DispatchRow, now: number): boolean => d.state === "queued" && (
  d.message_status == null || d.message_status === "cancelled" || d.message_status === "expired"
  || (d.message_status === "pending" && d.message_expires_at != null && Number(d.message_expires_at) <= now)
);
const isExpired = (d: DispatchRow, now: number): boolean => heldExpired(d, now) || neverTaken(d, now);
function stateWords(d: DispatchRow, now: number): string {
  if (heldExpired(d, now)) return EXPIRED_WORDS;
  if (neverTaken(d, now)) return NEVER_TAKEN_WORDS;
  // Delivered since the last align-d tick moved the dispatch on.
  if (d.state === "queued" && d.message_status === "delivered") return STATE_WORDS.delivered;
  return STATE_WORDS[d.state] ?? plain(d.state);
}

const NO_RESULT_WORDS: Record<string, string> = { no_tests: " ran no tests", failures_in_output: " exited 0, but its output reports failures" };

const VERIFICATION_WORDS: Record<string, string> = {
  check_passed: "a check passed after the last edit", failing: "failing (this check has not passed since)", stuck_loop: "stuck (the same steps repeat)",
  unverified: "not checked (edits with no passing test, build or type check after them)", idle: "nothing to check (no edits)",
  // A packet an older Align stored.
  verified: "a check passed after the last edit",
};

/** A short, plain preview of agent-written text: control and format characters removed, whitespace folded, clipped. */
const preview = (s: string, n = 80): string => {
  const t = plain(String(s ?? "")).replace(/\s+/g, " ").trim();
  const cps = Array.from(t);
  return cps.length <= n ? t : `${cps.slice(0, n - 3).join("").trimEnd()}...`;
};

function mismatchText(d: DispatchRow): string {
  const asked = d.requested_model ? displayModel(d.requested_model) : d.requested_tier ? `the ${d.requested_tier} tier` : "no model";
  return `asked ${harnessLabel(d.harness)} for ${plain(asked)}; it ran ${plain(displayModel(d.observed_model ?? "an unknown model"))}`;
}

function showCommand(sup: string, mission_id: string, json: boolean, now: number, deps: MissionDeps, env: NodeJS.ProcessEnv, io: McIo): number {
  const db = readLedger(sup, io, "mission show");
  if (db === 1) return 1;
  try {
    const m = db && missionsReady(db) ? getMission(db, mission_id) : null;
    if (!db || !m) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    const home = deps.home ?? packetHome(env);
    const live = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;
    const byHarness = stmt(db,
      `SELECT harness, COUNT(*) AS total, SUM(CASE WHEN status IN ${live} AND last_active_at >= ? THEN 1 ELSE 0 END) AS live, MAX(last_active_at) AS last
       FROM sessions WHERE mission_id = ? GROUP BY harness ORDER BY last DESC, harness`,
    ).all(now - MISSION_LIVE_WINDOW_MS, mission_id) as { harness: string; total: number; live: number | null; last: number }[];
    const recent = stmt(db,
      `SELECT session_id, harness, status, model, last_active_at FROM sessions WHERE mission_id = ? ORDER BY last_active_at DESC, session_id LIMIT 10`,
    ).all(mission_id) as { session_id: string; harness: string; status: string; model: string | null; last_active_at: number }[];
    const dispatchSql = (where: string): string =>
      `SELECT d.dispatch_id, d.harness, d.state, d.rung, d.task, d.requested_model, d.requested_tier, d.observed_model, d.mismatch, d.created_at, d.updated_at,
         m.status AS message_status, m.expires_at AS message_expires_at
       FROM dispatches d LEFT JOIN mailbox_messages m ON m.message_id = d.message_id
       WHERE d.mission_id = ?${where} ORDER BY d.created_at DESC, d.dispatch_id LIMIT 10`;
    const withDispatches = hasTable(db, "dispatches");
    const dispatches = withDispatches ? (stmt(db, dispatchSql("")).all(mission_id) as unknown as DispatchRow[]) : [];
    // Read on their own, not from the newest 10 tasks above: newer tasks on the mission must never hide a mismatch.
    const mismatches = withDispatches ? (stmt(db, dispatchSql(" AND d.mismatch = 1")).all(mission_id) as unknown as DispatchRow[]) : [];
    const shown = currentPacket(db, mission_id, now, home);
    const checkSource = m.verify_cmd ? verifySourceOf(db, sup, mission_id, deps) : null;
    const activity = activityNow(db, mission_id, now, deps.serviceOff);
    const lastActive = byHarness.reduce((n, h) => Math.max(n, Number(h.last) || 0), 0) || null;
    // What the brief calls stalled now, for this mission's sessions.
    const stalls = stallsNow(db, now).filter((s) => s.mission_id === mission_id);
    const stallOf = (id: string) => stalls.find((s) => s.session_id === id);
    const isLive = (s: { status: string; last_active_at: number }) => LIVE_STATUSES.includes(s.status) && s.last_active_at >= now - MISSION_LIVE_WINDOW_MS;
    if (json) {
      io.out(`${JSON.stringify({
        ...(deps.serviceOff ? { service_off_since: isoOf(deps.serviceOff.since) } : {}),
        mission: {
          mission_id: m.mission_id, title: m.title, status: m.status, repo_root: m.repo_root, git_branch: m.git_branch, project_id: m.project_id, stalled: stalls.length > 0,
          verify_cmd: m.verify_cmd, verify_cmd_source: checkSource, created_at: isoOf(m.created_at), updated_at: isoOf(m.updated_at), last_active_at: isoOf(lastActive), activity,
        },
        sessions: byHarness.map((h) => ({ harness: h.harness, label: harnessLabel(h.harness), live: Number(h.live ?? 0), total: Number(h.total), last_active_at: isoOf(h.last) })),
        recent_sessions: recent.map((s) => ({ session_id: s.session_id, harness: s.harness, status: s.status, live: isLive(s), stalled: stallJson(stallOf(s.session_id)), model: s.model, last_active_at: isoOf(s.last_active_at) })),
        last_check: shown?.packet.source_verified.last_check ?? null,
        verification_state: shown?.packet.source_verified.verification_state ?? null,
        no_result: shown?.packet.source_verified.no_result ?? null,
        no_result_why: shown?.packet.source_verified.no_result_why ?? null,
        does_not_count: shown?.packet.source_verified.does_not_count ?? null,
        checkouts: shown?.packet.source_verified.checkouts ?? null,
        checkout_over: shown?.packet.source_verified.checkout_over ?? false,
        not_recorded: shown?.packet.source_verified.not_recorded ?? null,
        open: shown?.packet.unresolved ?? null,
        dispatches: dispatches.map((d) => ({
          dispatch_id: d.dispatch_id, harness: d.harness, state: d.state, expired: isExpired(d, now), rung: d.rung, task_preview: preview(d.task), requested_model: d.requested_model,
          requested_tier: d.requested_tier, observed_model: d.observed_model, mismatch: Number(d.mismatch) === 1, created_at: isoOf(d.created_at), updated_at: isoOf(d.updated_at),
        })),
        model_mismatches: mismatches.map((d) => ({ dispatch_id: d.dispatch_id, harness: d.harness, requested_model: d.requested_model, requested_tier: d.requested_tier, observed_model: d.observed_model })),
        handoff: shown ? { as_of: shown.as_of, bytes: Buffer.byteLength(shown.json), source: shown.source } : null,
      }, null, 2)}\n`);
      return 0;
    }
    const lines = [`${missionLine(stalls.length && m.status === "active" ? { title: m.title, status: "stalled" } : m)}  ${m.mission_id}`];
    if (m.repo_root) lines.push(`  repository: ${plain(homeless(m.repo_root, home))}${m.git_branch ? `, branch ${plain(m.git_branch)}` : ""}`);
    if (m.verify_cmd) lines.push(`  check command: ${preview(m.verify_cmd, 200)}${checkSource ? ` (${checkSource})` : ""}`);
    lines.push(lastActive ? `  last activity: ${when(lastActive)} (${ago(now - lastActive)})` : "  no session activity yet");
    if (activity) lines.push(`  now: ${activity.note}`);
    lines.push("", "Sessions:");
    if (!byHarness.length) lines.push("  none yet");
    for (const h of byHarness) {
      const n = Number(h.live ?? 0);
      lines.push(`  ${harnessLabel(h.harness)}: ${count(Number(h.total), "session")}${n ? `, ${n} live` : ""}; last active ${when(Number(h.last))}`);
    }
    for (const s of stalls.slice(0, 10)) lines.push(`  stalled: session ${plain(s.session_id ?? "unknown")}, ${plain(s.text)}`);
    const p = shown?.packet;
    if (p?.source_verified.not_recorded) lines.push(`  ${p.source_verified.not_recorded}`);
    const check = p?.source_verified.last_check ?? null;
    lines.push("", "Last check (last 24 hours):");
    const v = p?.source_verified;
    lines.push(check
      ? `  ${check.command ? preview(check.command, 120) : "a check"} ${check.status === "ok" ? "passed" : "failed"}${check.exit_code != null ? ` (exit code ${check.exit_code})` : ""} at ${when(Date.parse(check.at))}`
      : v?.checkouts?.other_check ? `  none in the checkout the state is about; ${preview(v.checkouts.other_check, 160)}`
        : v?.no_result || v?.does_not_count ? "  no test, build or type check result" : "  none recorded");
    if (v?.no_result) lines.push(`  ${preview(v.no_result, 80)}${NO_RESULT_WORDS[v.no_result_why ?? ""] ?? " started, and Align has no result for it"}`);
    if (v?.does_not_count) lines.push(`  other checks: ${preview(v.does_not_count, 200)}`);
    if (v) lines.push(`  state: ${v.checkout_over ? `nothing left to check: ${OVER_TEXT}` : VERIFICATION_WORDS[v.verification_state] ?? plain(v.verification_state)}`);
    if (v?.checkouts?.states) lines.push(`  checkouts: ${plain(v.checkouts.states)}${v.checkouts.last_check_from ? `; the state above is ${plain(v.checkouts.last_check_from)}'s` : ""}`);
    else if (v?.checkouts?.last_check_from) lines.push(`  checkout: ${plain(v.checkouts.last_check_from)}, which its sessions do not sit in`);
    lines.push("", "Open items:");
    const open: [string, string[]][] = p
      ? [["failing", p.unresolved.failing], ["files more than one session edits", p.unresolved.collisions], ["files edited again and again", p.unresolved.thrashing],
          ["questions for you", p.unresolved.escalations],
          ["waiting on the goal's owner", p.unresolved.owner_questions ? [`${p.unresolved.owner_questions} question${p.unresolved.owner_questions === 1 ? "" : "s"}, answered in the workspace`] : []], ["delegated tasks", p.unresolved.dispatches]]
      : [];
    let any = false;
    for (const [label, items] of open) {
      if (!items?.length) continue;
      any = true;
      lines.push(`  ${label}:`, ...items.map((x) => `    ${preview(x, 160)}`));
    }
    if (!any) lines.push("  nothing open");
    lines.push("", "Delegated tasks (newest 10):");
    if (!dispatches.length) lines.push("  none");
    for (const d of dispatches) {
      const state = stateWords(d, now);
      lines.push(`  ${d.dispatch_id} to ${harnessLabel(d.harness)}, ${state} (${when(d.updated_at)}): ${preview(d.task)}`);
    }
    lines.push("", "Model mismatches:");
    if (!mismatches.length) lines.push("  none");
    for (const d of mismatches) lines.push(`  ${d.dispatch_id}: ${mismatchText(d)}`);
    lines.push("", `align handoff ${m.mission_id} prints its handoff.`);
    io.out(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    db?.close();
  }
}

/**
 * Who chose the mission's check command, as align mission show says it (verifySourceLabel of the effective source: a
 * person's command whose proof does not verify reads as chosen by an agent, D37). Null on a ledger from before PR 4.
 */
function verifySourceOf(db: Db, sup: string, mission_id: string, deps: MissionDeps): ReturnType<typeof verifySourceLabel> {
  let row: { mission_id: string; verify_cmd: string | null; verify_cmd_set_by: string | null; verify_cmd_proof_id: string | null } | undefined;
  try {
    row = stmt(db, "SELECT mission_id, verify_cmd, verify_cmd_set_by, verify_cmd_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as typeof row;
  } catch {
    return null;
  }
  if (!row) return null;
  const own = deps.verifier ? null : v3ProofVerifier(sup, deps.now ? { now: deps.now } : {});
  try {
    return verifySourceLabel(effectiveVerifySource(db, row, deps.verifier ?? own!));
  } catch {
    return null;
  } finally {
    own?.close();
  }
}

function archiveCommand(sup: string, mission_id: string, now: number, io: McIo): number {
  const file = layout(sup).db;
  if (!fs.existsSync(file)) {
    io.err(`${UNKNOWN_MISSION}\n`);
    return 2;
  }
  let db: Db;
  try {
    db = openDb(file);
  } catch (err) {
    io.err(`align mission archive: could not open the Align ledger at ${plain(file)} (${plain((err as Error).message)}).\n`);
    return 1;
  }
  try {
    const before = getMission(db, mission_id);
    if (!before || !archiveMission(db, mission_id, now)) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    io.out(before.status === "archived"
      ? `${plain(before.title)} (${mission_id}) was already archived.\n`
      : `Archived ${plain(before.title)} (${mission_id}). align mission list no longer shows it; align mission list --all still does. A new session on the same work brings it back.\n`);
    return 0;
  } finally {
    db.close();
  }
}

// ---- align mission failover ------------------------------------------------------------------------------------------

const FAILOVER_AUTO_LABEL = "align mission failover --auto on";
/** What `align mission failover <id>` prints (exit 1) when the mission has no stop to answer. */
export const NOTHING_TO_SWITCH_TEXT =
  "Align recorded no stop for this mission in the last 24 hours that is still open: its coding app did not stop on a usage limit or provider errors, or its work was already handed over. Nothing was switched.";
/** Added (stdout) to a switch made while nothing answers at the service's socket. */
export const FAILOVER_SERVICE_DOWN_TEXT =
  "Align's background service is not running, so a task that is still waiting is not delivered until it runs. Start it with `align supervise up`.";
/**
 * How long a push this command makes itself may take before the command stops waiting: listing the Claude Code
 * sessions (10 s, tried twice) and a relay (45 s) fit, with room. A CLI process has no background to finish a push in.
 */
export const CLI_PUSH_WAIT_MS = 90_000;
/** The harnesses align-d's dispatch tick pushes to (dispatch.ts PUSHABLE): for these a queued task is woken by the service. */
const SERVICE_PUSHES_TO: ReadonlySet<string> = new Set(["claude-code", "codex", "opencode"]);
/** A reservation that is never given: with it, this process queues a task and starts no push of its own. */
const SERVICE_DELIVERS = Object.freeze({ beginWake: (): boolean => false, endWake: (): void => {} });

/**
 * The checks align-d makes before every push (daemon.ts wakeBlock), for a push this process makes: a session the
 * person paused, one that waits for input, and one the workspace stopped or whose goal it holds, is never pushed.
 * Nothing is written: the workspace home is only read.
 */
export async function cliWakeGate(home: string, workspaceHome: string): Promise<WakeGate> {
  const [{ localPauseReason }, { latchDenyUncounted }] = await Promise.all([import("./pause.ts"), import("../hooks/handlers.ts")]);
  return (target) => {
    const { session_id, harness, status, cwd } = target;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session_id)) return "session id cannot be used for wake";
    if (status === "paused" || localPauseReason(home, session_id)) return "session is paused";
    if (status === "waiting_for_input") return "session is waiting for input";
    if (harness === "claude-code" || harness === "codex" || harness === "antigravity" || harness === "cursor" || harness === "gemini-cli") {
      try {
        if (latchDenyUncounted(workspaceHome, harness, { session_id, cwd: cwd ?? undefined }, { record: false })) return "workspace stopped the session or held its goal";
      } catch {
        return "workspace stop and hold status could not be checked";
      }
    }
    return null;
  };
}

/** What the background service said about itself: it runs with active push, it runs without, or nothing answered. */
export type ServiceState = "push" | "running" | "down";

export interface CliDispatchOptions {
  /** Whether a person runs the command: only then does this process push a task itself. */
  person: boolean;
  service: ServiceState;
  workspaceHome: string;
  wake?: WakeDeps;
  spawn?: SpawnDeps | null;
  batonSpawn?: FailoverBatonDeps["spawn"];
  launchSpawnDeps?: LaunchSpawnDeps;
  platform?: NodeJS.Platform;
  verifier?: ProofVerifier;
  waitMs?: number;
}

const LIVE_SESSION_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

function shouldUseCliBaton(db: Db, mission_id: string, harness: string, o: CliDispatchOptions): boolean {
  const norm = normalizeHarness(harness);
  if (norm !== "claude-code" && norm !== "codex") return false;
  // Respect explicit spawn: null (tests and no-spawn callers), unless a custom batonSpawn was provided.
  if (o.spawn === null && !o.batonSpawn) return false;
  // An agent shell with no pushing background service queues only and never starts a worker process.
  if (!o.person && o.service !== "push") return false;
  // Always execute atomic Baton handoff when the mission has a live align lane worktree/leases.
  if (listLanes(db, { live_only: true }).some((l) => l.mission_id === mission_id)) return true;
  // Without a lane, prefer legacy wake when an existing live session of the target harness is already present;
  // otherwise launch a governed Baton worker for the mission.
  const liveTarget = stmt(
    db,
    `SELECT 1 FROM sessions WHERE mission_id = ? AND harness = ? AND status IN ${LIVE_SESSION_SQL} LIMIT 1`,
  ).get(mission_id, norm);
  return !liveTarget;
}

/**
 * The dispatch port of `align mission failover` (the cases are at the top of this file). `env` is the supervision
 * environment; the push ports get the environment align-d gives its own (the workspace home as ALIGN_HOME).
 * Missions with an active `align lane` (or targeting `claude-code`/`codex` with no existing live session when spawning
 * is permitted) execute atomic Baton lane handoffs via `createFailoverBatonDispatch` and `launchBackground`.
 */
export async function cliFailoverDispatch(home: string, env: NodeJS.ProcessEnv, o: CliDispatchOptions): Promise<FailoverDispatch> {
  const servicePushes = o.service === "push";
  const platform = o.platform ?? process.platform;
  const withBaton = (fallback: FailoverDispatch): FailoverDispatch => async (db, input, at) => {
    if (!shouldUseCliBaton(db, input.mission_id, input.harness, o)) {
      return fallback(db, input, at);
    }
    const baton = createFailoverBatonDispatch({
      home,
      platform,
      verifier: o.verifier,
      localTerminal: o.person,
      base_env: env,
      spawn:
        o.batonSpawn ??
        (async (res) => {
          const outputLog = path.join(home, "launches", `${res.launch_id ?? "failover"}.out`);
          const started = await launchBackground(
            res.spec.bin,
            res.spec.args,
            {
              cwd: res.spec.cwd ?? home,
              env: res.spec.env,
              input: res.spec.stdin_input ?? "",
              output: outputLog,
              onExit: () => {
                try {
                  if (db.isOpen && res.launch_id) markLaunchEnded(db, res.launch_id, Date.now());
                } catch {
                  /* ledger closed */
                }
              },
            },
            { platform, ...(o.launchSpawnDeps ?? {}) },
          );
          if (started.ok && res.launch_id && started.handle) {
            updateLaunch(db, res.launch_id, { bg_handle: started.handle });
          }
          return { ok: started.ok, note: started.note, handle: started.handle };
        }),
    });
    return baton(db, input, at);
  };
  if (!servicePushes && !o.person) return failoverDispatch({ wake: null, home, spawn: null });
  const wake = o.wake ?? (await import("./engine/wake.ts")).realWakeDeps({ ...env, ALIGN_HOME: o.workspaceHome, ALIGN_SUPERVISION_HOME: home });
  const gate = await cliWakeGate(home, o.workspaceHome);
  if (!servicePushes) return withBaton(failoverDispatch({ wake, home, gate, waitMs: o.waitMs ?? CLI_PUSH_WAIT_MS, spawn: null }));
  const inner = failoverDispatch({ wake, home, gate, delivery: SERVICE_DELIVERS, ...(o.spawn !== undefined ? { spawn: o.spawn } : {}) });
  return withBaton(async (db, input, at) => {
    const r = await inner(db, input, at);
    if (!r.ok || !r.session_id || !SERVICE_PUSHES_TO.has(input.harness)) return r;
    // The wake rung was chosen and this process left the push to the service: say that, not that the wake failed.
    const d = stmt(db, "SELECT rung, state FROM dispatches WHERE mission_id = ? AND target_session_id = ? AND created_at = ? ORDER BY dispatch_id DESC LIMIT 1")
      .get(input.mission_id, r.session_id, at) as { rung: string; state: string } | undefined;
    if (d?.rung !== "wake" || d.state !== "queued") return r;
    return { ...r, note: `The task is queued for the idle ${harnessLabel(input.harness)} session, and Align's background service wakes it.` };
  });
}

export { failoverAutoSha256 };

/** The request `align mission failover <id> --auto on` asks the person to confirm. */
export function failoverAutoRequest(mission: Pick<MissionRow, "mission_id" | "title">): RelaxRequest {
  const title = plain(String(mission.title ?? "")).replace(/\s+/g, " ").trim().slice(0, 80);
  return {
    kind: "cli_override",
    what: relaxWhat("cli_override", { command: FAILOVER_AUTO_COMMAND, target: mission.mission_id, sha256: failoverAutoSha256(mission.mission_id) }),
    statement: `Let Align move this mission to another coding app without asking you? Mission: ${title || mission.mission_id}. `
      + "When its coding app stops on a usage limit or on provider errors, Align hands the work to another of your coding apps on its own, and that app then uses your plan or credit there.",
  };
}

class FailoverUsage extends Error {}

const HARNESS_NAMES = "claude-code, codex, antigravity, cursor, gemini-cli or opencode";

/** Open the ledger for a failover command that writes; a number is the exit code to return (already reported). */
function failoverLedger(home: string, io: McIo): Db | number {
  const file = layout(home).db;
  if (!fs.existsSync(file)) {
    io.err(`${UNKNOWN_MISSION}\n`);
    return 2;
  }
  try {
    return openDb(file);
  } catch (err) {
    io.err(`align mission failover: could not open the Align ledger at ${plain(file)} (${plain((err as Error).message)}).\n`);
    return 1;
  }
}

async function failoverCommand(args: readonly string[], env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, usage: (message: string) => number): Promise<number> {
  let p: ParsedOptions;
  try {
    p = parseOptions(args, { one: ["to", "auto"], flags: ["allow-software-key"] }, (message) => {
      throw new FailoverUsage(message);
    });
  } catch (err) {
    if (err instanceof FailoverUsage) return usage(err.message);
    throw err;
  }
  if (p.pos.length !== 1) return usage("align mission failover takes one mission id, for example align mission failover ms_0123456789abcdef --to codex.");
  const id = p.pos[0];
  const auto = p.one.get("auto");
  const to = p.one.get("to");
  if (auto !== undefined && auto !== "on" && auto !== "off") return usage(`--auto takes on or off (got ${plain(auto).slice(0, 20)}).`);
  if (auto !== undefined && to !== undefined) return usage("Give --to to switch now, or --auto to set the automatic switch, not both.");
  if (p.flags.has("allow-software-key") && auto === "off") return usage("--allow-software-key goes with --auto on, or with a switch.");
  const target = to === undefined ? null : normalizeHarness(to);
  if (to !== undefined && !target) return usage(`--to takes a coding app: ${HARNESS_NAMES} (got ${plain(to).slice(0, 40)}).`);
  if (!MISSION_ID.test(id)) {
    io.err(`${UNKNOWN_MISSION}\n`);
    return 2;
  }
  const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const now = (deps.now ?? Date.now)();
  if (auto === "on") {
    requirePersonFor(FAILOVER_AUTO_LABEL, env, deps.personPresent);
    return await failoverAutoOn(home, id, env, deps, io, p.flags.has("allow-software-key"), now);
  }
  if (auto === "off") return failoverAutoOff(home, id, io, now);
  return await failoverNow(home, id, target, env, deps, io, p.flags.has("allow-software-key"), now);
}

/** A mission's name for a sentence: its title and id. */
const missionName = (m: Pick<MissionRow, "mission_id" | "title">): string => `${plain(String(m.title ?? "")).trim().slice(0, 120) || "This mission"} (${m.mission_id})`;

function failoverAutoOff(home: string, id: string, io: McIo, now: number): number {
  const db = failoverLedger(home, io);
  if (typeof db === "number") return db;
  try {
    const mission = getMission(db, id);
    if (!mission) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    const was = autoFailoverOn(db, id);
    setAutoFailover(db, id, false, now);
    // The approval goes with the switch: one given earlier never covers a flag that is set again later.
    revokeBoundConfirmations(db, "cli_override", failoverAutoBinding(id));
    io.out(was
      ? `Automatic failover is off for ${missionName(mission)}. When its coding app stops on a usage limit, Align asks you before it switches.\n`
      : `Automatic failover was already off for ${missionName(mission)}.\n`);
    return 0;
  } finally {
    db.close();
  }
}

/**
 * align mission failover <id> --auto on (D34): the person's signed confirmation, recorded and bound to
 * "failover_auto_on:<mission id>" in the ledger, then the switch. Refused (not a person, Windows, no approval) before
 * anything is written. A mission whose switch is already on needs no window.
 */
async function failoverAutoOn(home: string, id: string, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, allowSoftwareKey: boolean, now: number): Promise<number> {
  // Read first, read-only: an unknown mission is said before any window, and a refused run upgrades no ledger.
  const ro = readLedger(home, io, "mission failover");
  if (ro === 1) return 1;
  let mission: MissionRow | null = null;
  let on = false;
  if (ro) {
    try {
      mission = hasTable(ro, "missions") ? getMission(ro, id) : null;
      on = !!mission && (ro.prepare("PRAGMA table_info(missions)").all() as { name: string }[]).some((c) => c.name === "auto_failover") && autoFailoverOn(ro, id);
    } finally {
      ro.close();
    }
  }
  if (!mission) {
    io.err(`${UNKNOWN_MISSION}\n`);
    return 2;
  }
  const ownVerifier = deps.verifier ? null : v3ProofVerifier(home, deps.now ? { now: deps.now } : {});
  const verifier = deps.verifier ?? ownVerifier!;
  try {
    // "Already on" only when the approval stands behind the flag (verify on read): a flag some program set, or one
    // whose approval is gone, is confirmed now like a switch that is off.
    if (on) {
      const check = openDbReadOnly(layout(home).db);
      let confirmed = false;
      try {
        confirmed = !!check && autoFailoverConfirmed(check, verifier, id);
      } finally {
        check?.close();
      }
      if (confirmed) {
        io.out(`Automatic failover is already on for ${missionName(mission)}.\n`);
        return 0;
      }
    }
    const port = deps.approvalPort ?? v3ApprovalPort(env, { allowSoftwareKey, ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.now ? { now: deps.now } : {}) });
    const request = failoverAutoRequest(mission);
    confirmPreflight(env, port, request);
    const db = failoverLedger(home, io);
    if (typeof db === "number") return db;
    try {
      const proof = await confirmCli(env, port, db, verifier, request, now, deps.clock ?? Date.now);
      if (!bindConfirmation(db, proof, failoverAutoBinding(id), now)) {
        io.err("align: Automatic failover was not changed. That approval was already used. Run the command again.\n");
        return 1;
      }
      if (!setAutoFailover(db, id, true, now)) {
        io.err(`${UNKNOWN_MISSION}\n`);
        return 2;
      }
    } finally {
      db.close();
    }
    io.out(`Automatic failover is on for ${missionName(mission)}. When its coding app stops on a usage limit or on provider errors, Align hands the work to another coding app without asking, at most once in ${Math.round(AUTO_FAILOVER_SPACING_MS / HOUR)} hours.\n`
      + `It does so only while Align's background service runs with --wake; without it, Align still asks you. Turn it off with align mission failover ${id} --auto off.\n`);
    return 0;
  } finally {
    ownVerifier?.close();
  }
}

/** What the background service at this home's socket says about itself. */
async function serviceState(home: string, deps: MissionDeps): Promise<ServiceState> {
  let health: Record<string, unknown> | null = null;
  try {
    health = await (deps.serviceHealth ?? (await import("./remote-cli.ts")).daemonHealth)(layout(home).socket);
  } catch {
    health = null;
  }
  if (!health || typeof health !== "object") return "down";
  return health.wake !== null && typeof health.wake === "object" ? "push" : "running";
}

/**
 * align mission failover <id> [--to <harness>]: answer the mission's open stop with a switch, now. A stop the person
 * answered with Hold changes only with the person's signed approval for that row and target (D34): the terminal check
 * alone is not proof of a person.
 */
async function failoverNow(home: string, id: string, to: string | null, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, allowSoftwareKey: boolean, now: number): Promise<number> {
  const db = failoverLedger(home, io);
  if (typeof db === "number") return db;
  try {
    const mission = getMission(db, id);
    if (!mission) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    // Looked at before anything is written: a target that is the harness that stopped is the caller's to fix, and
    // must not leave a reopened stop behind.
    const person = personPresentIn(env, deps.personPresent);
    const newest = stmt(db, "SELECT failover_id, from_harness, status FROM failovers WHERE mission_id = ? AND created_at > ? ORDER BY created_at DESC, failover_id DESC LIMIT 1")
      .get(id, now - PENDING_TTL_MS) as { failover_id: string; from_harness: string; status: string } | undefined;
    if (!newest || newest.status === "dispatched") {
      io.err(`align: ${NOTHING_TO_SWITCH_TEXT} To move it yourself, run align handoff ${id} and give the result to a session of the other coding app.\n`);
      return 1;
    }
    if (to && (normalizeHarness(newest.from_harness) ?? newest.from_harness) === to) {
      io.err(`align: ${harnessLabel(to)} is the coding app that stopped. Name another one with --to.\n`);
      return 2;
    }
    // Hold is the person's answer. A session's shell cannot turn it back into a switch, and a terminal alone does not
    // prove a person (an agent passes that check under a pseudo-terminal): the person's signed approval for this held
    // row and this target is asked for, and reopenFailover spends it in the transaction that reopens the row.
    if (!person && newest.status === "held") {
      io.err(`align: ${HELD_BY_PERSON_TEXT} ${PERSON_ONLY_HINT}\n`);
      return 1;
    }
    if (newest.status === "held") {
      const held = getFailover(db, newest.failover_id)!;
      const port = deps.approvalPort ?? v3ApprovalPort(env, { allowSoftwareKey, ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.now ? { now: deps.now } : {}) });
      const request = failoverHoldRequest(held, mission, to);
      confirmPreflight(env, port, request);
      const ownVerifier = deps.verifier ? null : v3ProofVerifier(home, deps.now ? { now: deps.now } : {});
      const verifier = deps.verifier ?? ownVerifier!;
      try {
        const hold: HoldChange = { proof_id: await confirmCli(env, port, db, verifier, request, now, deps.clock ?? Date.now), to, verifier };
        const reopened = reopenFailover(db, id, now, person, hold);
        if (!reopened) {
          io.err(`align: ${HOLD_CHANGED_TEXT}\n`);
          return 1;
        }
        return await switchStop(db, home, mission, reopened, to, person, env, deps, io, now);
      } finally {
        ownVerifier?.close();
      }
    }
    const row = reopenFailover(db, id, now, person);
    if (!row) {
      io.err(`align: ${NOTHING_TO_SWITCH_TEXT}\n`);
      return 1;
    }
    return await switchStop(db, home, mission, row, to, person, env, deps, io, now);
  } finally {
    db.close();
  }
}

/** Why a Hold change approved in the window was not used: the stop changed while the person was asked. */
export const HOLD_CHANGED_TEXT = "This stop changed while you were asked, so your approval was not used and nothing was handed over. Run the command again.";

/** Hand the reopened (prompted) row over: the dispatch port for who runs the command, the decision, and what to print. */
async function switchStop(db: Db, home: string, mission: MissionRow, row: FailoverRow, to: string | null, person: boolean, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo, now: number): Promise<number> {
  const service = await serviceState(home, deps);
  const dispatch = deps.failoverDispatch !== undefined
    ? deps.failoverDispatch
    : await cliFailoverDispatch(home, env, {
      person, service, workspaceHome: deps.workspaceHome ?? path.join(env.HOME || os.homedir(), ".align"),
      ...(deps.wake ? { wake: deps.wake } : {}), ...(deps.spawn !== undefined ? { spawn: deps.spawn } : {}), ...(deps.batonSpawn ? { batonSpawn: deps.batonSpawn } : {}), ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}), ...(deps.pushWaitMs !== undefined ? { waitMs: deps.pushWaitMs } : {}),
    });
  if (person && service !== "push" && deps.failoverDispatch === undefined) io.out(`Handing ${missionName(mission)} over. Waking a session can take up to a minute.\n`);
  let decided;
  try {
    // Written from the path taken (D3): a person's terminal, or an agent's shell (no person decided).
    decided = await decideFailover(db, row.failover_id, { decision: "failover", by: person ? "human_cli" : "agent_cli", ...(to ? { to } : {}) }, dispatch, now);
  } catch (err) {
    if (!(err instanceof FailoverError)) throw err;
    io.err(`align: ${sentence(plain(err.message))}\n`);
    return err.code === "unknown_harness" || err.code === "same_harness" ? 2 : 1;
  }
  const note = sentence(plain(String(decided.note ?? "")).replace(/\s+/g, " ").trim());
  // Someone else answered this stop between the look and the decision (the phone, or the automatic switch).
  const elsewhere = decided.decided_by !== (person ? "human_cli" : null) || decided.decided_at !== now;
  const from = harnessLabel(decided.from_harness);
  if (decided.status === "dispatched") {
    const dest = decided.to_harness ? harnessLabel(decided.to_harness) : "another coding app";
    io.out(`${elsewhere ? "This stop was already answered. " : ""}${missionName(mission)}: handed from ${from} to ${dest}.${note ? ` ${note}` : ""}\n`);
    if (!elsewhere && service === "down") io.out(`${FAILOVER_SERVICE_DOWN_TEXT}\n`);
    return 0;
  }
  if (decided.status === "no_target") {
    io.err(`align: ${note || "Align found no other coding app to switch to."}${to ? "" : " Name one with --to <harness>."}\n`);
    return 1;
  }
  if (decided.status === "held") {
    io.err(`align: This stop was already answered with Hold. ${note}\n`);
    return 1;
  }
  io.err(`align: ${missionName(mission)} was not handed over. ${note}\n`);
  return 1;
}

// ---- align handoff -------------------------------------------------------------------------------------------------

interface HandoffArgs {
  target: string | null;
  branch: string | null;
  format: "md" | "json";
  refresh: boolean;
  copy: boolean;
  help: boolean;
}

class HandoffUsage extends Error {}

function parseHandoff(argv: readonly string[]): HandoffArgs {
  const out: HandoffArgs = { target: null, branch: null, format: "md", refresh: false, copy: false, help: false };
  const seen = new Set<string>();
  const once = (flag: string) => {
    if (seen.has(flag)) throw new HandoffUsage(`${flag} was given twice.`);
    seen.add(flag);
  };
  const shown = (s: string) => plain(s).slice(0, 40);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--refresh" || a === "--copy") {
      once(a);
      if (a === "--refresh") out.refresh = true;
      else out.copy = true;
    } else if (a === "--branch" || a.startsWith("--branch=") || a === "--format" || a.startsWith("--format=")) {
      const flag = a.startsWith("--branch") ? "--branch" : "--format";
      once(flag);
      const value = a === flag ? argv[++i] : a.slice(flag.length + 1);
      if (value === undefined || value === "" || value.startsWith("-")) {
        throw new HandoffUsage(flag === "--branch" ? "--branch needs a branch name." : "--format needs md or json.");
      }
      if (flag === "--format") {
        if (value !== "md" && value !== "json") throw new HandoffUsage(`--format is md or json (got ${shown(value)}).`);
        out.format = value;
      } else {
        if (value.length > 255 || /[\p{Cc}\p{Cf}\s]/u.test(value)) throw new HandoffUsage("--branch needs a branch name: no spaces or control characters, at most 255 characters.");
        out.branch = value;
      }
    } else if (a.startsWith("-")) throw new HandoffUsage(`unknown option ${shown(a.split("=")[0])}.`);
    else if (out.target !== null) throw new HandoffUsage(`align handoff takes one mission id or folder (got ${shown(out.target)} and ${shown(a)}).`);
    else out.target = a;
  }
  return out;
}

/**
 * Run `align handoff <argv>`. Returns 0 when the handoff was printed or copied; 1 when the folder has no mission yet,
 * no handoff could be built, the ledger cannot be read, or the clipboard is missing or failed; 2 on a usage error or a
 * mission id the ledger does not hold.
 */
export async function handoffCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MissionDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  let args: HandoffArgs;
  try {
    args = parseHandoff(argv);
  } catch (err) {
    if (!(err instanceof HandoffUsage)) throw err;
    io.err(`align handoff: ${err.message}\n${commandHelp("handoff")}\n`);
    return 2;
  }
  if (args.help) {
    io.out(`${commandHelp("handoff")}\n`);
    return 0;
  }
  const now = (deps.now ?? Date.now)();
  const home = deps.home ?? packetHome(env);
  const sup = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const file = layout(sup).db;

  // One positional: a mission id, or a folder (default: this one). A word that looks like an id names a mission.
  const raw = args.target;
  let id: string | null = null;
  let folder: string | null = null;
  if (raw !== null && (MISSION_ID.test(raw) || (/^ms_/.test(raw) && !/[\\/]/.test(raw) && !fs.existsSync(path.resolve((deps.cwd ?? process.cwd)(), raw))))) {
    if (args.branch !== null) {
      io.err(`align handoff: --branch picks a branch of a folder's repository; a mission id already names one.\n${commandHelp("handoff")}\n`);
      return 2;
    }
    if (!MISSION_ID.test(raw)) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    id = raw;
  } else {
    folder = path.resolve((deps.cwd ?? process.cwd)(), raw ?? ".");
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(folder);
    } catch {
      st = undefined;
    }
    if (!st?.isDirectory()) {
      io.err(`align handoff: ${plain(raw ?? folder).slice(0, 200)} is not a folder or a mission id.\n${commandHelp("handoff")}\n`);
      return 2;
    }
    if (args.branch !== null && !resolveRepo(folder, now).repo_root) {
      io.err(`align handoff: --branch needs a folder inside a git repository, and ${plain(homeless(folder, home))} is not in one.\n`);
      return 2;
    }
  }
  const noFolderMission = (): number => {
    const where = plain(homeless(folder ?? "", home));
    io.err(`No mission is known for ${where}${args.branch !== null ? ` on branch ${plain(args.branch)}` : ""} yet. Align starts one when a coding session works there; align mission list shows the missions it knows.\n`);
    return 1;
  };
  if (!fs.existsSync(file)) {
    if (id) {
      io.err(`${UNKNOWN_MISSION}\n`);
      return 2;
    }
    return noFolderMission();
  }

  // Read-only unless --refresh, which stores the rebuilt packet (openDb upgrades an older ledger in place).
  let db: Db | null;
  try {
    db = args.refresh ? openDb(file) : openDbReadOnly(file);
  } catch (err) {
    io.err(`align handoff: could not read the Align ledger at ${plain(file)} (${plain((err as Error).message)}).\n`);
    return 1;
  }
  let text: string;
  try {
    const ready = !!db && missionsReady(db) && hasTable(db, "handoff_packets");
    const m = !db || !ready ? null : id ? getMission(db, id) : missionForFolder(db, folder!, now, args.branch);
    if (!m) {
      if (id) {
        io.err(`${UNKNOWN_MISSION}\n`);
        return 2;
      }
      return noFolderMission();
    }
    let shown: ShownPacket | null = null;
    if (args.refresh) {
      const stored = materializeHandoff(db!, m.mission_id, now, home);
      if (stored) {
        const packet = JSON.parse(stored.packet_json) as HandoffPacketV1;
        shown = { packet, json: stored.packet_json, md: stored.packet_md, source: "refreshed", as_of: packet.as_of };
      }
    }
    shown ??= currentPacket(db!, m.mission_id, now, home);
    if (!shown) {
      io.err(`Align could not build a handoff for ${plain(m.title)} (${m.mission_id}).\n`);
      return 1;
    }
    const printed = deps.serviceOff ? withNotRecorded(shown.packet, serviceOffNote(deps.serviceOff), home) : shown;
    text = args.format === "json" ? printed.json : printed.md;
  } finally {
    db?.close();
  }

  if (args.copy) {
    let clip = deps.clipboard;
    let hint = "";
    if (clip === undefined) {
      const { clipboardFor, clipboardHint } = await import("./platform/clipboard.ts");
      clip = clipboardFor(process.platform, env);
      hint = clipboardHint(process.platform);
    } else if (clip === null) {
      const { clipboardHint } = await import("./platform/clipboard.ts");
      hint = clipboardHint(process.platform);
    }
    if (!clip) {
      io.err(`align handoff: ${hint}\n`);
      return 1;
    }
    const r = await clip.copy(text);
    if (!r.ok) {
      io.err(`align handoff: Could not copy the handoff: ${plain(r.note)}. Leave out --copy to print it.\n`);
      return 1;
    }
    io.out("Copied the handoff to the clipboard.\n");
    return 0;
  }
  // JSON for a pipe ends without a newline, so `align handoff --format json | wc -c` counts the packet's bytes only.
  const tty = deps.isTTY ?? !!process.stdout.isTTY;
  io.out(args.format === "json" && !tty ? text : `${text}\n`);
  return 0;
}
