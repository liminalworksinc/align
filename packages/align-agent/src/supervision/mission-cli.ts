// `align mission enable | disable | status` (PR 1; list, show, archive, pass and failover come in later PRs).
//
// Mission mode is the switch file <supervision home>/mission-mode.json (mission-mode.ts) plus Align's own MCP
// registrations: enable rewrites every MCP registration that align supervise install made so it starts
// `align supervise mcp-stdio ... --profile mission --home <dir>` (HTTP adapters get ?profile=mission, the stdio
// adapter shim passes the profile to runStdio), and disable switches them back. Only MCP registrations change:
// hooks, the OpenCode plugin, the runtime and the service definition are never touched, and the background service
// is never installed, started, stopped or restarted. Running coding sessions load the change when they restart.
//
// enable loosens what agents can do (they get the mission tools), so only a person may run it (requirePersonFor; a
// signed confirmation is added in PR 3). disable only tightens, so anyone may run it. Every file a switch writes, the
// switch file included, is saved first; if any write fails, every saved file is put back and the command exits 1.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home; HOME, CLAUDE_CONFIG_DIR,
// CODEX_HOME, CURSOR_HOME, GEMINI_CLI_HOME and XDG_CONFIG_HOME locate the coding apps' files, as for install).
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./install/fsx.ts";
import { mcpProfileStatus, planMcpProfile, type McpProfile, type McpProfilePlan, type RegistrationProfile } from "./install/unified.ts";
import type { McIo } from "./mc-cli.ts";
import { requirePersonFor } from "./mc-person.ts";
import { missionModeFile, readMissionMode, setMissionMode } from "./mission-mode.ts";
import { layout } from "./paths.ts";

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
}

export const MISSION_USAGE = `usage: align mission enable | disable | status

  enable     turn mission mode on: Align's MCP registrations offer your coding apps the mission tools (a person only)
  disable    turn mission mode off and switch the registrations back to the default tools
  status     whether mission mode is on, and which MCP registrations carry the mission tools

Coding sessions that are already open load the change when they restart.
`;

/** Subcommands later PRs add; in this build they are usage errors. */
const LATER = new Set(["list", "show", "archive", "pass", "failover"]);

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

function status(home: string, env: NodeJS.ProcessEnv, io: McIo): number {
  const file = missionModeFile(home);
  const mode = readMissionMode(home);
  const lines: string[] = [];
  if (mode) lines.push(`Mission mode: ${mode.enabled ? "on" : "off"}, since ${when(mode.changed_at)}.`);
  else if (fs.lstatSync(file, { throwIfNoEntry: false })) lines.push(`Mission mode: off. The switch file ${plain(file)} is not valid, so Align treats mission mode as off.`);
  else lines.push("Mission mode: off (it has not been turned on).");
  let plan: McpProfilePlan;
  try {
    plan = mcpProfileStatus(home, env);
  } catch (err) {
    lines.push(`Could not read the Align install record: ${plain((err as Error).message)}`);
    io.out(`${lines.join("\n")}\n`);
    return 1;
  }
  lines.push(...registrationLines(plan));
  const want: RegistrationProfile = mode?.enabled ? "mission" : "default";
  const off = plan.registrations.filter((r) => r.profile === (want === "mission" ? "default" : "mission"));
  if (off.length) lines.push(`${names(off)} ${off.length === 1 ? "does" : "do"} not match mission mode. Run align mission ${want === "mission" ? "enable" : "disable"} again to switch ${off.length === 1 ? "it" : "them"}.`);
  const broken = plan.registrations.filter((r) => r.profile === "changed" || r.profile === "unreadable");
  if (broken.length) lines.push("align supervise doctor shows what changed.");
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

function switchMode(enable: boolean, home: string, env: NodeJS.ProcessEnv, deps: MissionDeps, io: McIo): number {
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
  // Nothing to change: the switch already says so (a missing or invalid file is off) and no registration differs.
  const stored = readMissionMode(home);
  if (!plan.writes.length && (enable ? stored?.enabled === true : stored?.enabled !== true)) {
    io.out(`Mission mode is already ${enable ? "on" : "off"}.\n${plan.registrations.length ? `Every MCP registration already offers ${enable ? "the mission tools" : "the default tools"}.\n` : ""}`);
    return 0;
  }
  const writeSwitch = () => setMissionMode(home, enable, now, write);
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
  const want: RegistrationProfile = enable ? "mission" : "default";
  const switched = plan.registrations.filter((r) => r.profile !== want && r.profile !== "missing");
  const missing = plan.registrations.filter((r) => r.profile === "missing");
  const lines = [enable ? "Mission mode is on." : "Mission mode is off."];
  const tools = enable ? "the mission tools" : "the default tools";
  if (!plan.installed) lines.push("No Align background service install was found (align supervise install), so no MCP registration was switched.");
  else if (switched.length) lines.push(`Switched ${switched.length} MCP ${switched.length === 1 ? "registration" : "registrations"} to ${tools}: ${names(switched)}.`, "Restart open coding sessions to load the change.");
  else if (plan.registrations.length) lines.push(`Every MCP registration already offers ${tools}.`);
  if (missing.length) lines.push(`Not registered any more, left as is: ${names(missing)}.`);
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * Run `align mission <argv>`. Returns 0 on success, 1 when a switch failed (every file put back) or the install record
 * cannot be read, 2 on a usage error. Throws McStop (exit 1) when `enable` is run without a person.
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
  if (!sub) return usage("Name a mission command: enable, disable or status.");
  if (LATER.has(sub)) return usage(`align mission ${sub} is not available in this build.`);
  if (sub !== "enable" && sub !== "disable" && sub !== "status") return usage(`Unknown mission command: ${plain(sub).slice(0, 40)}.`);
  if (args.length) return usage(`align mission ${sub} takes no ${args[0].startsWith("-") ? "options" : "arguments"} in this build (got ${plain(args[0]).slice(0, 40)}).`);
  const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  if (sub === "status") return status(home, env, io);
  if (sub === "enable") requirePersonFor("align mission enable", env, deps.personPresent);
  return switchMode(sub === "enable", home, env, deps, io);
}
