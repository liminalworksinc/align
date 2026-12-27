// `align lane create | list | land | drop` (PLAN PR 4 task 8, spec 4.2 and 6.1, D23 row in (d), D34, D35, D37).
//
//   create <name> [--leases "<glob>,<glob>"] [--base <branch>] [--mission <id>] [--ports <a-b>] [--verify "<cmd>"]
//   list [--all] [--json]
//   land [<name>] [--all] [--unverified]
//   drop <name> [--force]
//
// A lane is a git worktree of the repository on its own branch, with its own ports and an exclusive lease on some files
// (engine/lanes.ts does the work; this module reads the command line, asks the person where the plan says so, and
// prints the result). The rules:
//   - create is refused under a session or workstream lock stricter than gated (modes.ts laneCreateRefusal, D35; the
//     CLI cannot tell which session runs it, so every session that may be the caller is read, fail closed). Without
//     --mission the lane works on the mission of the folder the command runs in (ensureMission). --verify from a person
//     sets the mission's check command with their signed confirmation (cli_override verify_cmd_set, bound to
//     "verify_cmd_set:<mission id>", recorded as human_cli with verify_cmd_proof_id); without a person it is recorded as
//     agent_cli and must pass the agent rules (validateAgentVerify, never over a person's command, D37). The command is
//     checked, and the person asked, before anything is made. Without --verify, a .align/verify.json in the new lane's
//     folder (the base branch's file) is imported as the check command, set_by repo_file, when the mission has none or
//     had the file's (importRepoVerify). A landing reads the base branch's file too, for a mission with no check command
//     (lanes.ts adoptBaseVerify).
//   - land with no name lands the live lane whose folder holds the current folder; --all lands the repository's
//     verified lanes oldest first and stops at the first that does not land. --unverified (one lane at a time) needs
//     the person and their signed confirmation (cli_override lane_land_unverified, bound to the lane id).
//   - drop --force needs the person and their signed confirmation (cli_override lane_drop_force, bound to the lane id).
//   - drop under a lock that denies or holds git_local (modes.ts laneDropHold: design only, or gated without a pass, on
//     any session that may be the caller) needs a person: the drop runs `git worktree remove`, which that lock refuses.
//   - landing or dropping a lane that another live session owns, from outside that lane's folder, needs a person.
//   - land under a lock that would hold a merge onto the base branch (modes.ts laneLandHold: draft only with protected
//     branches, design only, or gated without a pass, on the lane's mission, repository, base branch, own workstream or
//     owner session, or at the places of any session that may be the caller) needs the person and their signed
//     confirmation (cli_override lane_land_locked, bound to the lane id); --all stops at such a lane when no person runs it.
// On Windows, where Align has no approval key yet, the commands that need a confirmation are refused before any window.
// The ledger is <supervision home>/align.db; list, land and drop never create it. Exit codes: 0 ok, 1 refused or
// failed, 2 usage.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { openDb, stmt, type Db } from "./db/open.ts";
import {
  bindConfirmation, confirmCli, relaxWhat, revokeConfirmation, v3ApprovalPort, v3ProofVerifier, windowsOverrideText,
  type ApprovalPort, type ClosableProofVerifier, type CliOverrideCommand, type ProofVerifier,
} from "./engine/confirm.ts";
import {
  adoptBaseVerify, createLane, DELEGATE_LANE_PREFIX, dropLane, LANE_NAME, LaneRefusal, landLane, laneEvidenceNow, laneForPath, laneTip, laneWorkstreamFor, listLanes, nodeGit, nodePorts, powershellNote, shellWord, splitLeaseList,
  syncLaneStatus,
  type GitRunner, type LaneDeps, type LaneRow, type LaneTip, type PortProbe,
} from "./engine/lanes.ts";
import { stallJson, stallsNow, type Stall } from "./engine/detectors.ts";
import { relinkRetiredLane } from "./engine/dispatch.ts";
import { relinkRetiredLaneLaunches } from "./engine/launch.ts";
import { ensureMission, getMission, LIVE_STATUSES, MISSION_ID, MISSION_LIVE_WINDOW_MS } from "./engine/missions.ts";
import { laneCreateRefusal, laneDropHold, laneLandHold } from "./engine/modes.ts";
import { writeLockMirror } from "./engine/lock-mirror.ts";
import { LANE_OPTIONS } from "./engine/own-args.ts";
import { redactSecrets, stripUnsafeText } from "./engine/text-checks.ts";
import { relinkRetiredLaneUiEvidence } from "./engine/ui-evidence.ts";
import { effectiveVerifySource, importRepoVerify, setVerifyCmd, validateAgentVerify, verifyCmdProblem, verifyCmdSha256, verifySourceLabel } from "./engine/verify-gate.ts";
import { McStop, PERSON_ONLY_HINT, personOnlyText, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import { serviceOffRefusal, type ServiceOff } from "./service-off.ts";
import { gitCommonDirFor, resolveRepo } from "./workstream.ts";

export interface LaneCliDeps {
  /** Where output goes, whole chunks with newlines (default process.stdout and process.stderr). */
  readonly out?: (t: string) => void;
  readonly err?: (t: string) => void;
  /** The clock rows are written with (default Date.now). */
  readonly now?: () => number;
  /** Whether a person runs this command (default: the terminal and agent marker check in mc-person.ts). */
  readonly personPresent?: boolean;
  /** The approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  readonly approval?: ApprovalPort;
  /** The verifier proofs are recorded and judged with (default v3ProofVerifier of the supervision home). */
  readonly verifier?: ProofVerifier;
  /** git (default nodeGit) and the port probe (default nodePorts), the D5 seams engine/lanes.ts takes. */
  readonly git?: GitRunner;
  readonly ports?: PortProbe;
  /** Default process.platform. */
  readonly platform?: NodeJS.Platform;
  /** The folder the command runs in (default process.cwd()). */
  readonly cwd?: string;
  /** Wall clock for the time spent in the approval window (default Date.now). */
  readonly clock?: () => number;
  /** align-d is off, so the record a landing rests on may lack a failed check (mc-cli.ts). */
  readonly serviceOff?: ServiceOff | null;
}

/** The confirmation-bound commands, by the cli_override name they sign (D34). */
const LAND_UNVERIFIED: CliOverrideCommand = "lane_land_unverified";
const LAND_LOCKED: CliOverrideCommand = "lane_land_locked";
const DROP_FORCE: CliOverrideCommand = "lane_drop_force";
const VERIFY_SET: CliOverrideCommand = "verify_cmd_set";
const LIVE_SESSION_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

/** Text from the ledger or the command line as one plain line: control characters removed, secrets redacted, clipped. */
function plain(s: unknown, n = 200): string {
  const t = stripUnsafeText(redactSecrets(stripUnsafeText(String(s ?? ""), false)), false).trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** The name a lane was created with (a landed or dropped lane's id carries a retired suffix: ln_<name>.<ts36>). */
const nameOf = (lane_id: string): string => lane_id.replace(/^ln_/, "").replace(/\.[0-9a-z]+$/, "");

/** A next step as the hint of a stop: a bare command reads "Run <command>."; a sentence is kept as it is. */
function nextHint(next: string | null | undefined): string {
  const t = (next ?? "").trim();
  if (!t) return "";
  return /^align [^.]*$/.test(t) ? `Run ${t}.` : t;
}

function usage(message: string): never {
  throw new McStop(message, 2);
}

// ---- One run -----------------------------------------------------------------------------------------------------------

class Run {
  readonly env: NodeJS.ProcessEnv;
  readonly deps: LaneCliDeps;
  readonly home: string;
  readonly now: number;
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  private db: Db | null = null;
  private ownVerifier: ClosableProofVerifier | null = null;

  constructor(env: NodeJS.ProcessEnv, deps: LaneCliDeps) {
    this.env = env;
    this.deps = deps;
    this.home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    this.now = (deps.now ?? Date.now)();
    this.platform = deps.platform ?? process.platform;
    const cwd = path.resolve(deps.cwd ?? process.cwd());
    let real = cwd;
    try {
      real = fs.realpathSync.native(cwd);
    } catch {
      real = cwd;
    }
    // Lanes store resolved folders (createLane resolves the repository), so the current folder is compared resolved.
    this.cwd = real;
  }

  out(line: string): void {
    (this.deps.out ?? ((t: string) => void process.stdout.write(t)))(`${line}\n`);
  }

  err(text: string): void {
    (this.deps.err ?? ((t: string) => void process.stderr.write(t)))(text);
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

  laneDeps(): LaneDeps {
    const clock = this.deps.now ?? Date.now;
    return { git: this.deps.git ?? nodeGit, ports: this.deps.ports ?? nodePorts, platform: this.platform, now: clock, env: this.env };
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

// ---- Arguments -----------------------------------------------------------------------------------------------------------

interface Parsed {
  sub: string | null;
  pos: string[];
  one: Map<string, string>;
  flags: Set<string>;
}

/**
 * The words after `align lane`, read with LANE_OPTIONS (the table the own-command matchers read a command line with):
 * the subcommand is the first positional word, an option named in LANE_OPTIONS.one takes the next word (or an inline
 * =value), the rest are flags. Unknown options, repeats and a value on a flag are usage errors.
 */
function parse(args: readonly string[]): Parsed {
  const out: Parsed = { sub: null, pos: [], one: new Map(), flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      if (out.sub === null) out.sub = a;
      else out.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (LANE_OPTIONS.flags.includes(name)) {
      if (inline !== undefined) usage(`--${name} takes no value.`);
      if (out.flags.has(name)) usage(`--${name} was given twice.`);
      out.flags.add(name);
      continue;
    }
    if (!LANE_OPTIONS.one.includes(name)) usage(`Unknown option ${plain(a, 40)}.`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= args.length) usage(`--${name} needs a value.`);
      value = args[++i];
    }
    if (out.one.has(name)) usage(`--${name} was given twice.`);
    out.one.set(name, value);
  }
  return out;
}

/** Refuse every option the subcommand does not take. */
function only(p: Parsed, sub: string, one: readonly string[], flags: readonly string[]): void {
  for (const name of p.one.keys()) if (!one.includes(name)) usage(`align lane ${sub} does not take --${name}.`);
  for (const name of p.flags) if (!flags.includes(name)) usage(`align lane ${sub} does not take --${name}.`);
}

/** "24100-24109" as a port range; a usage error otherwise. */
function portRange(text: string): { start: number; end: number } {
  const m = /^(\d{1,5})-(\d{1,5})$/.exec(text.trim());
  const start = m ? Number(m[1]) : NaN;
  const end = m ? Number(m[2]) : NaN;
  if (!m || start < 1 || end > 65535 || start > end) usage(`--ports takes a range such as 24100-24109 (got ${plain(text, 20)}).`);
  return { start, end };
}

// ---- Shared steps -----------------------------------------------------------------------------------------------------------

/** The live lane named `name` (its id is ln_<name> while it is live), or a stop that says how to find one. */
function liveLane(db: Db | null, name: string): LaneRow {
  if (!LANE_NAME.test(name)) usage("A lane name uses lowercase letters, digits and hyphens, starts with a letter or digit, and has at most 40 characters.");
  const row = db ? (listLanes(db, { live_only: true }).find((l) => l.lane_id === `ln_${name}`) ?? null) : null;
  if (!row) throw new McStop(`No live lane is named ${name}.`, 1, "Run align lane list to see the lanes.");
  return row;
}

/**
 * True when `dir` is `root` or a folder inside it (both resolved; letter case folded on darwin and win32). Only a whole
 * `..` part leads out: a folder named `..build-out` inside the lane is inside it.
 */
export function within(dir: string, root: string, platform: NodeJS.Platform): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const fold = (s: string): string => (platform === "darwin" || platform === "win32" ? s.toLowerCase() : s);
  const rel = p.relative(fold(root), fold(dir));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/**
 * Landing or dropping a lane another live session owns needs a person, unless the command runs inside that lane's
 * folder (the owner's own place). A live session is one with a live status that was active in the last day, as
 * align mission show counts them.
 */
function ownerCheck(r: Run, db: Db, lane: LaneRow, verb: "land" | "drop"): void {
  if (!lane.owner_session_id || within(r.cwd, lane.worktree_path, r.platform)) return;
  const live = stmt(db, `SELECT 1 FROM sessions WHERE session_id = ? AND status IN ${LIVE_SESSION_SQL} AND last_active_at >= ?`)
    .get(lane.owner_session_id, r.now - MISSION_LIVE_WINDOW_MS);
  if (!live || personPresentIn(r.env, r.deps.personPresent)) return;
  const who = lane.owner_harness ? `a live ${plain(lane.owner_harness, 40)} session` : "another live session";
  throw new McStop(`Lane ${lane.lane_id} belongs to ${who}, so ${personOnlyText(`align lane ${verb} ${nameOf(lane.lane_id)}`)}`, 1, PERSON_ONLY_HINT);
}

/**
 * What a lane confirmation's sha256 binds: the lane as it is now (id, branch, base, folder and when it was made) and,
 * for a landing, the commit its branch is on (laneTip; null when git could not read it, and landLane then refuses).
 */
function laneSha256(lane: LaneRow, tip?: LaneTip | null): string {
  const facts = JSON.stringify({
    lane_id: lane.lane_id, git_branch: lane.git_branch, base_branch: lane.base_branch, worktree_path: lane.worktree_path, created_at: lane.created_at,
    ...(tip !== undefined ? { tip: tip?.sha ?? null } : {}),
  });
  return createHash("sha256").update(facts).digest("hex");
}

/** The commit a landing approval covers, as the window names it: " at commit <12 hex> (<n> commits not on <base>)". */
function tipText(tip: LaneTip | null, base: string): string {
  if (!tip) return "";
  const ahead = tip.ahead === null ? "" : ` (${plural(tip.ahead, "commit")} not on ${plain(base, 80)})`;
  return ` at commit ${tip.sha.slice(0, 12)}${ahead}`;
}

/**
 * The longest check command a person may choose with --verify: the approval window shows the whole command (runs of
 * spaces shown as one), so nothing it signs is cut from view.
 */
const VERIFY_SHOWN_MAX = 200;

/**
 * The person's signed confirmation for one cli_override (D34): the person check, Windows refused before any window,
 * then confirmCli (one approval window; any refusal stops with the needs-your-key text) and bindConfirmation to
 * "<command>:<target>". Returns the "hc_" id.
 */
async function confirmOverride(r: Run, db: Db, label: string, command: CliOverrideCommand, target: string, sha256: string, statement: string, allowSoftwareKey: boolean): Promise<string> {
  requirePersonFor(label, r.env, r.deps.personPresent);
  if (r.platform === "win32") throw new McStop(windowsOverrideText(label), 1);
  const port = r.deps.approval ?? v3ApprovalPort(r.env, {
    allowSoftwareKey, ...(r.deps.now ? { now: r.deps.now } : {}), ...(r.deps.platform ? { platform: r.deps.platform } : {}),
  });
  const req = { kind: "cli_override", what: relaxWhat("cli_override", { command, target, sha256 }), statement } as const;
  const proof = await confirmCli(r.env, port, db, r.verifier(), req, r.now, r.deps.clock ?? Date.now, label);
  if (!bindConfirmation(db, proof, `${command}:${target}`, r.now)) throw new McStop("That approval was already used, so nothing changed.", 1, "Run the command again.");
  return proof;
}

/**
 * A person's check command for a mission, confirmed with their approval key (cli_override verify_cmd_set, D37). The
 * window must show every character the confirmation signs: no part cut off, none hidden. Only runs of plain spaces are
 * shown as one; a line break, tab or other separator would be shown as a space while the command it signs runs as two
 * (a newline separates shell commands), so it is refused. Returns the "hc_" id.
 */
async function confirmCheck(
  r: Run, db: Db, mission: { mission_id: string; title: string }, cmd: string,
  how: { label: string; undone: string; asOption: string; windows: string }, allowSoftwareKey: boolean,
): Promise<string> {
  // Windows has no approval key yet: say how the check command gets there without one.
  if (r.platform === "win32") {
    requirePersonFor(how.label, r.env, r.deps.personPresent);
    throw new McStop(windowsOverrideText(how.label), 1, how.windows);
  }
  const asFile = `put the steps in a script file (for example ./scripts/check.sh) and give that${how.asOption}.`;
  if (/[^\S ]/.test(cmd)) {
    throw new McStop("The check command holds a line break, tab or other separator the approval window would show as a space, so it was not accepted.", 1,
      `${how.undone} Give one line, or ${asFile}`);
  }
  const shown = cmd.replace(/ +/g, " ");
  if (plain(shown, Number.POSITIVE_INFINITY) !== shown) {
    throw new McStop("The check command holds characters the approval window cannot show, so it was not accepted.", 1, `${how.undone} Type the command with plain characters.`);
  }
  if (shown.length > VERIFY_SHOWN_MAX) {
    throw new McStop(
      `The check command is ${shown.length} characters long, and the approval window shows a check command whole only up to ${VERIFY_SHOWN_MAX}, so it was not accepted.`,
      1, `${how.undone} P${asFile.slice(1)}`,
    );
  }
  return confirmOverride(r, db, how.label, VERIFY_SET, mission.mission_id, verifyCmdSha256(cmd),
    `Use \`${shown}\` as the check command for "${plain(mission.title, 80)}"? A lane of that mission lands only after it passes there.`, allowSoftwareKey);
}

/** A refusal from landLane or dropLane as a stop: the reason, then the next step. */
function refusal(res: { reason: string; next: string }): McStop {
  return new McStop(plain(res.reason, 1000), 1, nextHint(plain(res.next, 1000)));
}

/** The mission's check command and who chose it (verifySourceLabel of the effective source), or null. */
function checkLine(r: Run, db: Db, mission_id: string): string | null {
  const row = stmt(db, "SELECT mission_id, verify_cmd, verify_cmd_set_by, verify_cmd_proof_id FROM missions WHERE mission_id = ?").get(mission_id) as
    | { mission_id: string; verify_cmd: string | null; verify_cmd_set_by: string | null; verify_cmd_proof_id: string | null }
    | undefined;
  if (!row?.verify_cmd) return null;
  const label = verifySourceLabel(effectiveVerifySource(db, row, r.verifier()));
  return `${plain(row.verify_cmd, 200)}${label ? ` (${label})` : ""}`;
}

/**
 * Rewrite the lock mirror after a lane was made, landed or dropped: the mirror names each live lane of a locked mission
 * as one of its places (lock-mirror.ts missionPlaces), so the hook's offline check covers a session started in a new
 * lane while align-d is down, and stops naming a lane that is gone. A failed write is reported once on stderr.
 */
function mirrorLanes(r: Run, db: Db): void {
  writeLockMirror(db, r.home, r.verifier(), r.now, { platform: r.platform });
}

// ---- create ----------------------------------------------------------------------------------------------------------------

async function createCommand(r: Run, p: Parsed): Promise<number> {
  only(p, "create", ["leases", "base", "mission", "ports", "verify"], ["allow-software-key"]);
  if (p.pos.length !== 1) usage("align lane create takes one lane name, for example align lane create relay-a.");
  const name = p.pos[0];
  if (!LANE_NAME.test(name)) usage("A lane name uses lowercase letters, digits and hyphens, starts with a letter or digit, and has at most 40 characters.");
  if (name.startsWith(DELEGATE_LANE_PREFIX)) usage(`Lane names that start with ${DELEGATE_LANE_PREFIX} are kept for the lanes Align makes for delegated tasks. Choose another name.`);
  const leasesText = p.one.get("leases");
  // Commas inside a brace list belong to the glob (`src/{relay,ui}/**`), so only the others separate globs.
  const leases = leasesText === undefined ? [] : splitLeaseList(leasesText);
  const ports = p.one.has("ports") ? portRange(p.one.get("ports")!) : null;
  const base = p.one.get("base") ?? null;
  const missionArg = p.one.get("mission");
  if (missionArg !== undefined && !MISSION_ID.test(missionArg)) usage("A mission id is ms_ and 16 more characters; align mission list shows them.");
  const verifyText = p.one.get("verify");
  const cmd = verifyText === undefined ? null : verifyText.trim();
  if (cmd === "") usage("--verify needs the check command, for example --verify \"npm test\".");

  const db = r.ledger(true)!;
  // The folder's own mission (inside a lane: the lane's), and the mission the new lane will belong to.
  const repo = resolveRepo(r.cwd, r.now);
  const cwdMission = repo.repo_root ? ensureMission(db, { repo_root: repo.repo_root, git_branch: repo.git_branch }, r.now) : null;
  let mission_id: string;
  if (missionArg !== undefined) {
    if (!getMission(db, missionArg)) throw new McStop("No mission with that id.", 1, "Run align mission list.");
    mission_id = missionArg;
  } else {
    if (!repo.repo_root) throw new McStop(`${plain(r.cwd, 300)} is not inside a git repository, so there is nothing to make a lane of.`, 1, "Run align lane create inside the repository the lane is for.");
    if (!cwdMission) throw new McStop("Align could not tell which mission this folder belongs to.", 1, "Name it with --mission <mission id> (align mission list shows them).");
    mission_id = cwdMission;
  }
  // D35: refused under a session or workstream lock stricter than gated, and for a lane of another mission while this
  // folder's mission is under such a mission lock. The CLI does not know which session runs it, so every session that
  // may be the caller counts (fail closed). createLane refuses a mission of another repository.
  const strict = laneCreateRefusal(db, { cwd: r.cwd, target_mission_id: mission_id, cwd_mission_id: cwdMission }, r.now, r.verifier());
  if (strict) throw new McStop(strict.text, 1);
  const mission = getMission(db, mission_id)!;

  // The check command is checked, and the person asked for it, before the lane is made.
  const person = cmd !== null && personPresentIn(r.env, r.deps.personPresent);
  let proof: string | null = null;
  if (cmd !== null) {
    const problem = verifyCmdProblem(cmd);
    if (problem) throw new McStop(`The check command was not accepted: ${plain(problem, 300)}`, 1, "No lane was made.");
    if (person) {
      proof = await confirmCheck(r, db, mission, cmd, {
        label: "align lane create --verify", undone: "No lane was made.", asOption: " as --verify",
        windows: 'Commit the check command to .align/verify.json on the base branch ({"verify": "<command>"}), then make the lane without --verify.',
      }, p.flags.has("allow-software-key"));
    } else {
      const v = validateAgentVerify(cmd);
      if (!v.ok) throw new McStop(`The check command was not accepted: ${plain(v.reason ?? "it is not one Align can recognize", 300)}`, 1, "No lane was made.");
      const cur = stmt(db, "SELECT verify_cmd, verify_cmd_set_by FROM missions WHERE mission_id = ?").get(mission_id) as { verify_cmd: string | null; verify_cmd_set_by: string | null } | undefined;
      if (cur?.verify_cmd != null && !["agent_mcp", "agent_cli", "repo_file"].includes(cur.verify_cmd_set_by ?? "")) {
        throw new McStop("A person chose this mission's check command, so only a person can change it.", 1, "No lane was made. Leave --verify out, or ask the person to run the command.");
      }
    }
  }

  let lane: LaneRow;
  try {
    lane = await createLane(db, r.laneDeps(), { name, cwd: r.cwd, mission_id, base, leases, ports });
  } catch (err) {
    if (!(err instanceof LaneRefusal)) throw err;
    // The person's confirmation was spent on a check command that was never set: retire it.
    if (proof) revokeConfirmation(db, proof, `${VERIFY_SET}:${mission_id}`);
    throw new McStop(plain(err.message, 1000), 1, nextHint(err.next));
  }
  mirrorLanes(r, db);

  let checkProblem: string | null = null;
  if (cmd !== null) {
    const set = setVerifyCmd(db, mission_id, cmd, person ? "human_cli" : "agent_cli", proof, r.now);
    if (!set.ok) checkProblem = set.reason ?? "it could not be stored";
  } else {
    // D37: without --verify, the repository's own .align/verify.json (as the base branch has it: the new lane's folder
    // is a clean checkout of that commit) becomes the check command when the mission has none, or had the file's.
    importRepoVerify(db, mission_id, lane.worktree_path, r.now);
  }

  let globs: string[] = [];
  try {
    const parsed: unknown = JSON.parse(lane.leased_globs_json);
    globs = Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string") : [];
  } catch {
    globs = [];
  }
  const check = checkLine(r, db, mission_id);
  const lines = [
    `Lane ${name} is ready for mission "${plain(mission.title, 80)}" (${mission_id}).`,
    `  folder: ${plain(lane.worktree_path, 400)}`,
    `  branch: ${plain(lane.git_branch, 80)}, from ${plain(lane.base_branch, 200)}`,
    `  ports: ${lane.port_start}-${lane.port_end}`,
    `  leases: ${globs.length ? globs.map((g) => plain(g, 200)).join(", ") : "none"}`,
  ];
  lines.push(`  check command: ${check ?? `none yet; the lane lands once one passes there. Set it with align mission check ${mission_id} "<command>"`}`);
  // The folder as a person pastes it (lanes.ts shellWord: PowerShell quoting on Windows); a path no shell word can carry
  // safely (control characters, a typographic quote PowerShell reads as ') gets no cd line, only the folder above.
  const word = shellWord(lane.worktree_path, r.platform);
  const givePorts = `give its servers ports ${lane.port_start} to ${lane.port_end}`;
  lines.push(word === null
    ? `Start a worker there: open your coding app in the folder above and ${givePorts}.`
    : `Start a worker there: cd ${word}${powershellNote(r.platform, [lane.worktree_path, word])}, then open your coding app in that folder and ${givePorts}.`);
  r.out(lines.join("\n"));
  if (checkProblem) throw new McStop(`The lane was made, but the check command was not set: ${plain(checkProblem, 300)}`, 1);
  return 0;
}

// ---- list ------------------------------------------------------------------------------------------------------------------

/**
 * Bring each live lane's stored status in line with its evidence now (laneEvidenceNow): a lane the gate marked
 * 'verified' whose work changed since reads 'active' again, and a lane whose check command comes from the repository
 * file reaches 'verified' here (hooks run no git, so the gate cannot mark it). A lane whose evidence cannot be read keeps
 * its stored status. Returns the lanes as stored afterwards.
 */
async function refreshLaneStatus(r: Run, db: Db, lanes: LaneRow[]): Promise<LaneRow[]> {
  const deps = r.laneDeps();
  const out: LaneRow[] = [];
  for (const l of lanes) {
    if (l.status !== "active" && l.status !== "verified") {
      out.push(l);
      continue;
    }
    try {
      const ev = await laneEvidenceNow(db, deps, l, r.verifier());
      const verified = ev.evidence === "verified";
      syncLaneStatus(db, l.lane_id, verified, r.now);
      out.push({ ...l, status: verified ? "verified" : "active" });
    } catch {
      out.push(l);
    }
  }
  return out;
}

/**
 * The live lanes where the brief reports a stall now, by lane id: the lane's owner session, a session whose folder is in
 * the lane, or a message to the lane's workstream nobody took. The oldest stall of a lane is shown.
 */
function stalledLanes(r: Run, db: Db, lanes: readonly LaneRow[]): Map<string, Stall> {
  const out = new Map<string, Stall>();
  for (const s of stallsNow(db, r.now)) {
    const at = s.cwd ? laneForPath(db, s.cwd, process.platform)?.lane_id : undefined;
    for (const l of lanes) {
      if (l.status !== "active" && l.status !== "verified") continue;
      if (at !== l.lane_id && (s.session_id === null || s.session_id !== l.owner_session_id)
        && (s.session_id !== null || s.workstream_id === null || s.workstream_id !== laneWorkstreamFor(db, l.worktree_path, process.platform))) continue;
      const had = out.get(l.lane_id);
      if (!had || s.since < had.since) out.set(l.lane_id, s);
    }
  }
  return out;
}

async function listCommand(r: Run, p: Parsed): Promise<number> {
  only(p, "list", [], ["all", "json"]);
  if (p.pos.length) usage("align lane list takes no lane name; it lists every lane.");
  const db = r.ledger(false);
  const lanes = db ? await refreshLaneStatus(r, db, listLanes(db, { live_only: !p.flags.has("all") })) : [];
  const stalls = db ? stalledLanes(r, db, lanes) : new Map<string, Stall>();
  if (p.flags.has("json")) {
    r.out(JSON.stringify(lanes.map((l) => {
      let leases: unknown = [];
      try {
        leases = JSON.parse(l.leased_globs_json);
      } catch {
        leases = [];
      }
      return {
        name: nameOf(l.lane_id), lane_id: l.lane_id, status: l.status, stalled: stallJson(stalls.get(l.lane_id)), mission_id: l.mission_id, repo_root: l.repo_root, worktree_path: l.worktree_path,
        branch: l.git_branch, base_branch: l.base_branch, ports: `${l.port_start}-${l.port_end}`,
        leases: Array.isArray(leases) ? leases.filter((g) => typeof g === "string") : [], owner_session_id: l.owner_session_id, owner_harness: l.owner_harness,
        created_at: new Date(l.created_at).toISOString(), updated_at: new Date(l.updated_at).toISOString(),
      };
    }), null, 2));
    return 0;
  }
  if (!lanes.length) {
    r.out(p.flags.has("all") ? "No lanes yet. align lane create <name> makes one." : "No live lanes. align lane create <name> makes one; align lane list --all shows landed and dropped ones.");
    return 0;
  }
  const lines: string[] = [];
  for (const l of lanes) {
    let globs: string[] = [];
    try {
      const parsed: unknown = JSON.parse(l.leased_globs_json);
      globs = Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string") : [];
    } catch {
      globs = [];
    }
    const stall = stalls.get(l.lane_id);
    const state = l.status === "abandoned" ? "dropped" : l.status === "verified" ? "check passed" : l.status;
    const status = stall && l.status !== "abandoned" ? `stalled (${state}; ${plain(stall.text, 100)})` : state;
    lines.push(`${nameOf(l.lane_id)}  ${status}  ${plain(l.git_branch, 80)} from ${plain(l.base_branch, 80)}  ports ${l.port_start}-${l.port_end}  made ${when(l.created_at)}`);
    lines.push(`  folder: ${plain(l.worktree_path, 400)}`);
    lines.push(`  leases: ${globs.length ? globs.map((g) => plain(g, 120)).join(", ") : "none"}`);
    if (l.owner_session_id) lines.push(`  worked on by: ${plain(l.owner_harness ?? "a coding app", 40)} session ${plain(l.owner_session_id, 80)}`);
  }
  lines.push("", `${plural(lanes.length, "lane")}, oldest first.`);
  r.out(lines.join("\n"));
  return 0;
}

// ---- land ------------------------------------------------------------------------------------------------------------------

function retireLaneRefs(db: Db, old_lane_id: string, retired_lane_id: string, now: number): void {
  relinkRetiredLane(db, old_lane_id, retired_lane_id, now);
  relinkRetiredLaneUiEvidence(db, old_lane_id, retired_lane_id);
  relinkRetiredLaneLaunches(db, old_lane_id, retired_lane_id);
}

async function landOne(r: Run, db: Db, lane: LaneRow, unverified: boolean, allowSoftwareKey: boolean): Promise<{ ok: true; note?: string } | { ok: false; stop: McStop }> {
  ownerCheck(r, db, lane, "land");
  // A lock that would hold a merge onto the base branch (protect_main, design only, gated without a pass), at the
  // lane's places or on any session that may be running this command, holds the landing too: only the person lands
  // then, with a confirmation bound to this lane (D34).
  const hold = laneLandHold(db, lane, r.cwd, r.now, r.verifier());
  if (hold && !personPresentIn(r.env, r.deps.personPresent)) {
    return { ok: false, stop: new McStop(plain(hold.text, 1000), 1, PERSON_ONLY_HINT) };
  }
  const proofs: { proof: string; command: CliOverrideCommand }[] = [];
  const name = nameOf(lane.lane_id);
  // An approval covers the commit the lane is on now (D34): it is shown in the window, bound in the sha256, and landLane
  // merges exactly it, refusing when the branch moved while the window was open. Read after the person check and the
  // Windows refusal, so an agent or a Windows terminal gets those answers first.
  let tip: LaneTip | null | undefined;
  if (hold || unverified) {
    const label = unverified ? "align lane land --unverified" : "align lane land";
    requirePersonFor(label, r.env, r.deps.personPresent);
    if (r.platform === "win32") throw new McStop(windowsOverrideText(label), 1);
    tip = await laneTip(r.laneDeps(), lane);
  }
  const at = tip === undefined ? "" : tipText(tip, lane.base_branch);
  // Whatever stops the landing (landLane refuses, a later approval window is refused, git throws), the person's
  // approvals already collected for it are retired, so the record never shows them as used. A refusal that came after
  // the fast-forward (merged: the folder could not be removed) is a landing that happened: its approvals stay bound.
  let landed = false;
  try {
    if (hold) {
      proofs.push({
        command: LAND_LOCKED,
        proof: await confirmOverride(r, db, "align lane land", LAND_LOCKED, lane.lane_id, laneSha256(lane, tip),
          `Land lane ${name}${at} onto ${plain(lane.base_branch, 80)} although a lock holds that branch? ${plain(hold.text, 300)}`, allowSoftwareKey),
      });
    }
    if (unverified) {
      proofs.push({
        command: LAND_UNVERIFIED,
        proof: await confirmOverride(r, db, "align lane land --unverified", LAND_UNVERIFIED, lane.lane_id, laneSha256(lane, tip),
          `Land lane ${name}${at} onto ${plain(lane.base_branch, 80)} without a passing check? Its work goes onto that branch as it is${tip ? "; a commit added after this does not land" : ""}.`, allowSoftwareKey),
      });
    }
    const res = await landLane(db, r.laneDeps(), lane, { allowUnverified: unverified, verifier: r.verifier(), onRetired: retireLaneRefs, ...(tip !== undefined ? { tip: tip?.sha ?? null } : {}) });
    landed = res.ok || res.merged === true;
    if (res.ok) mirrorLanes(r, db);
    return res.ok ? res : { ok: false, stop: refusal(res) };
  } finally {
    if (!landed) for (const p of proofs) revokeConfirmation(db, p.proof, `${p.command}:${lane.lane_id}`);
  }
}

async function landCommand(r: Run, p: Parsed): Promise<number> {
  only(p, "land", [], ["all", "unverified", "allow-software-key"]);
  if (p.pos.length > 1) usage("align lane land takes at most one lane name.");
  const all = p.flags.has("all");
  const unverified = p.flags.has("unverified");
  if (all && p.pos.length) usage("Name one lane, or use --all for every lane of this repository whose check passed, not both.");
  if (all && unverified) usage("--unverified lands one lane at a time, with your approval key; name the lane instead of --all.");
  const off = r.deps.serviceOff && !unverified ? r.deps.serviceOff : null;
  const db = r.ledger(false);
  if (!all) {
    let lane: LaneRow;
    if (p.pos.length) lane = liveLane(db, p.pos[0]);
    else {
      const here = db ? laneForPath(db, r.cwd, r.platform) : null;
      if (!here) throw new McStop("This folder is not inside a live lane.", 1, "Name the lane: align lane land <name> (align lane list shows them).");
      lane = here;
    }
    if (off) {
      const no = serviceOffRefusal(off, `lane ${nameOf(lane.lane_id)} was not landed`);
      throw new McStop(no.message, 1, `${no.hint} To land it anyway: align lane land ${nameOf(lane.lane_id)} --unverified (this asks for your approval key).`);
    }
    const res = await landOne(r, db!, lane, unverified, p.flags.has("allow-software-key"));
    if (!res.ok) throw res.stop;
    r.out(`Landed lane ${nameOf(lane.lane_id)}: its work is on ${plain(lane.base_branch, 200)} now, and its folder and branch were removed.`);
    if (res.note) r.out(plain(res.note, 1000));
    return 0;
  }
  if (off) {
    const no = serviceOffRefusal(off, "no lane was landed");
    throw new McStop(no.message, 1, no.hint);
  }
  // --all: this repository's lanes whose evidence says verified now (not the stored status, which a later edit leaves
  // stale and which a repository-file check command never reaches in the hook path), oldest first, stopping at the
  // first that does not land.
  let common: string | null = null;
  try {
    common = gitCommonDirFor(r.cwd, r.now);
  } catch {
    common = null;
  }
  if (!common) throw new McStop(`${plain(r.cwd, 300)} is not inside a git repository.`, 1, "Run align lane land --all inside the repository whose lanes should land.");
  const root = path.dirname(common);
  const lanes = db ? listLanes(db, { repo_root: root, live_only: true }) : [];
  for (const l of lanes) await adoptBaseVerify(db!, r.laneDeps(), l);
  const live = db ? await refreshLaneStatus(r, db, lanes) : [];
  const verified = live.filter((l) => l.status === "verified");
  const waiting = live.filter((l) => l.status !== "verified").map((l) => {
    const none = checkLine(r, db!, l.mission_id) === null;
    return `${nameOf(l.lane_id)}${none ? ` (no check command: set one with align mission check ${l.mission_id} "<command>")` : ""}`;
  });
  if (!verified.length) {
    r.out(`No lane of this repository has a passing check since its last change, so none was landed.${waiting.length ? ` Still waiting for one: ${waiting.join(", ")}.` : ""}`);
    return 0;
  }
  for (const [i, lane] of verified.entries()) {
    // Each lane landed is printed as it lands, so a stop below leaves those lines in place.
    const rest = verified.slice(i + 1).map((l) => nameOf(l.lane_id));
    const notTried = rest.length ? ` Not tried: ${rest.join(", ")}.` : "";
    let res: Awaited<ReturnType<typeof landOne>>;
    try {
      res = await landOne(r, db!, lane, false, false);
    } catch (err) {
      if (err instanceof McStop) throw new McStop(`${err.message}${notTried}`, err.code, err.hint);
      throw err;
    }
    if (!res.ok) throw new McStop(`${res.stop.message}${notTried}`, 1, res.stop.hint);
    r.out(`Landed lane ${nameOf(lane.lane_id)} onto ${plain(lane.base_branch, 200)}.`);
    if (res.note) r.out(plain(res.note, 1000));
  }
  if (waiting.length) r.out(`No passing check since the last change, left as they are: ${waiting.join(", ")}.`);
  return 0;
}

// ---- drop ------------------------------------------------------------------------------------------------------------------

async function dropCommand(r: Run, p: Parsed): Promise<number> {
  only(p, "drop", [], ["force", "allow-software-key"]);
  if (p.pos.length !== 1) usage("align lane drop takes one lane name, for example align lane drop relay-a.");
  const db = r.ledger(false);
  const lane = liveLane(db, p.pos[0]);
  const force = p.flags.has("force");
  ownerCheck(r, db!, lane, "drop");
  // The drop runs `git worktree remove`: a session under a lock that denies or holds git_local may not run it this way
  // either (laneDropHold; every session that may be the caller counts). The person may.
  const hold = laneDropHold(db!, r.cwd, r.now, r.verifier());
  if (hold && !personPresentIn(r.env, r.deps.personPresent)) {
    throw new McStop(`${plain(hold.text, 400)} ${personOnlyText(`align lane drop ${nameOf(lane.lane_id)}`)}`, 1, PERSON_ONLY_HINT);
  }
  const proof = force
    ? await confirmOverride(r, db!, "align lane drop --force", DROP_FORCE, lane.lane_id, laneSha256(lane),
      `Drop lane ${nameOf(lane.lane_id)} even with changes in its folder? Anything not committed in ${plain(lane.worktree_path, 200)} is deleted.`, p.flags.has("allow-software-key"))
    : null;
  const res = await dropLane(db!, r.laneDeps(), lane, { force, onRetired: retireLaneRefs });
  if (!res.ok) {
    if (proof) revokeConfirmation(db!, proof, `${DROP_FORCE}:${lane.lane_id}`);
    throw refusal(res);
  }
  mirrorLanes(r, db!);
  r.out(`Dropped lane ${nameOf(lane.lane_id)}: its folder was removed, and its branch ${plain(lane.git_branch, 80)} was kept.`);
  if (res.note) r.out(plain(res.note, 1000));
  return 0;
}

// ---- align mission check ---------------------------------------------------------------------------------------------------

/**
 * Run `align mission check <mission id> ["<command>"] [--allow-software-key]` (mission-cli.ts routes it here): print the
 * command that decides whether the mission's checks pass, or set or change it. Setting it is for a person, with their
 * approval key: a command an agent chose neither decides the state nor lands a lane (status.ts, laneEvidence).
 */
export async function missionCheckCommand(args: readonly string[], env: NodeJS.ProcessEnv, deps: LaneCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  const label = "align mission check";
  try {
    const flags = args.filter((a) => a === "--allow-software-key").length;
    const [id, ...rest] = args.filter((a) => a !== "--allow-software-key");
    const unknown = [id, rest[0]].find((a) => a?.startsWith("-"));
    if (unknown !== undefined) usage(`Unknown option ${plain(unknown, 40)}.`);
    if (id === undefined || rest.length > 1) usage(`${label} takes a mission id and one command in quotes, for example ${label} ms_0123456789abcdef "npm test".`);
    if (flags > 1) usage("--allow-software-key was given twice.");
    const cmd = rest[0]?.trim();
    if (cmd === "") usage(`The check command is empty. Give one, for example ${label} ${plain(id, 40)} "npm test".`);
    if (cmd !== undefined) requirePersonFor(label, r.env, r.deps.personPresent);
    const db = MISSION_ID.test(id) ? r.ledger(false) : null;
    const mission = db ? getMission(db, id) : null;
    if (!db || !mission) throw new McStop("No mission with that id. Run align mission list.", 2);
    const name = `"${plain(mission.title, 80)}" (${id})`;
    if (cmd === undefined) {
      const now = checkLine(r, db, id);
      r.out(now ? `Check command of ${name}: ${now}.` : `${name} has no check command. Set one with ${label} ${id} "<command>", for example "npm test".`);
      return 0;
    }
    const problem = verifyCmdProblem(cmd);
    if (problem) throw new McStop(`The check command was not accepted: ${plain(problem, 300)}`, 1, "Nothing was changed.");
    const proof = await confirmCheck(r, db, mission, cmd, {
      label, undone: "Nothing was changed.", asOption: "",
      windows: 'Commit the check command to .align/verify.json on the base branch ({"verify": "<command>"}). align lane create reads it there, and so does align lane land for a mission with no check command.',
    }, flags > 0);
    const set = setVerifyCmd(db, id, cmd, "human_cli", proof, r.now);
    if (!set.ok) {
      revokeConfirmation(db, proof, `${VERIFY_SET}:${id}`);
      throw new McStop(`The check command was not set: ${plain(set.reason ?? "it could not be stored", 300)}`, 1);
    }
    r.out([
      `Check command of ${name}: ${checkLine(r, db, id)}.`,
      "Only this command makes the mission's checks pass now. A coding session that changed code is asked to run it before it stops, and a lane of this mission lands only after it passed there.",
    ].join("\n"));
    return 0;
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    r.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n`);
    return err.code;
  } finally {
    r.close();
  }
}

// ---- Entry point -----------------------------------------------------------------------------------------------------------

/**
 * Run `align lane <argv>` with the supervision environment (ALIGN_HOME is the supervision home). Returns the exit code:
 * 0 ok, 1 refused or failed, 2 usage. A stop (the person check, a refused approval, a lane refusal, a usage error) is
 * printed on stderr as "align: <message> <hint>"; a usage error adds the lane help lines.
 */
export async function laneCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: LaneCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  const help = commandHelp("lane");
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
      r.out(help);
      return 0;
    }
    const p = parse(argv);
    switch (p.sub) {
      case "create":
        return await createCommand(r, p);
      case "list":
        return await listCommand(r, p);
      case "land":
        return await landCommand(r, p);
      case "drop":
        return await dropCommand(r, p);
      case null:
        return usage("Name a lane command: create, list, land or drop.");
      default:
        return usage(`Unknown lane command: ${plain(p.sub, 40)}.`);
    }
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    r.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n${err.code === 2 ? `\n${help.trimEnd()}\n` : ""}`);
    return err.code;
  } finally {
    r.close();
  }
}
