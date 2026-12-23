// Lane broker (PR 4, spec 4.2 and 5.3 step 4). A lane is a git worktree of a mission's repository on its own branch
// lane/<name>, at <parent>/<basename>.worktrees/<name>, with a block of ports and an exclusive lease on some files
// (globs relative to the repository root). Live lanes are those with status 'active' or 'verified'; a 'landed' or
// 'abandoned' lane holds nothing and its id is retired (ln_<name>.<ts36>, B7), so the id ln_<name>, the folder and the
// ports are free again. The branch lane/<name> is kept on drop (pr4.md), so a new lane of the same name cannot create
// that branch again while it exists: createLane refuses with a plain message that names the branch and the git
// commands the person can run to rename or delete it. Align never deletes or renames a branch it did not just create
// (the only branch it deletes on its own is the one a createLane call made moments before and could not record, while
// it still points at the base commit; landLane deletes a landed lane's branch with `git branch -d`, which git refuses
// for a branch whose work is not merged).
//
// This module is the only writer of the lanes table (B3, D13). It never writes dispatches (engine/dispatch.ts owns
// that table), so a dispatch that recorded a lane id keeps the id the lane had at the time.
//
// Hot path (hooks): laneForPath and leaseConflict read the live lanes with one prepared SELECT and touch no files.
// Parsed globs and normalized folders are cached per database by lane_id, and re-read whenever the row's updated_at,
// leased_globs_json, worktree_path or repo_root differ from the cached copy. matchesGlob keeps only a small cache of
// compiled globs of its own, so a glob is compiled again on most checks; each glob therefore carries its literal
// folder prefix, and a path outside it is refused without compiling. A glob that could take long to compile or to
// match (a huge brace range, an extended pattern, many "*" in one name) is read as its prefix plus "**" (leaseGlob),
// and createLane refuses such globs up front (leaseGlobProblem). The mission guard (B4.3 step 8, mission-guard.ts)
// checks every file_edit item of a tool call (an edit tool's file, and a file a shell command writes by redirection,
// tee, sed -i and the like) with leaseConflict, whether or not any lock is live.
//
// Path rules (pr4.md section 7):
//   - darwin and win32 compare without regard to letter case (both sides lowercased); linux is case-sensitive.
//   - win32 paths are read with path.win32 and their backslashes become "/" before any compare or glob match.
//   - Lease globs match with path.posix.matchesGlob on the repo-relative path. A glob also covers dot files and dot
//     folders ("src/relay/**" covers "src/relay/.env", ".github/**" covers ".github/.keep"), which matchesGlob alone
//     leaves out; see leaseMatches.
//   - A lane's own leases are exempt only inside its own worktree, and only for a session working there (its cwd is
//     in that worktree, or it owns the lane). The main worktree and every other lane of the same repository are denied
//     a leased file. That includes the lane's own owner editing its leased file from the main worktree: the work belongs
//     in the lane, so the B7 text ("... Work on your leased files or request handoff.") is kept for that case too
//     (decided in the PR 4 chain build; the tests pin the exact text).
//
// Known limits (PLAN "Known limits" 19 and the README's "What Align cannot stop", R3-68):
//   - Paths are compared as text: a hook does no realpath. Lanes store the folders createLane resolved (realpath), so a
//     target named through a symlink (on macOS /var/... for /private/var/..., or a symlinked checkout) does not match
//     and its lease is not enforced.
//   - Leases are enforced by align-d only. They are not in the lock mirror (mission-locks.json), so while align-d is
//     down the hook clients' offline check does not enforce them.
//   - Only paths read from the call are checked: file_edit items, and the paths a shell or git command writes, deletes
//     or moves as the mode reader names them (mission-guard.ts leaseLayer, writtenPaths). A path held in a variable, or a
//     file a script or an interpreter writes, is not seen.
//   - nodePorts cannot see a listener that neither blocks a loopback listen nor accepts a loopback connection (for
//     example behind a firewall rule that drops loopback packets); such a port can be handed to a lane.
//   - Every git command Align runs here (nodeGit) passes core.hooksPath=/dev/null and core.fsmonitor=false, so
//     createLane's worktree add and landLane's merge run no repository hooks (husky, post-checkout, post-merge) and no
//     file-system monitor; the mc-lanes tests prove it on real git. Filter drivers (a git-lfs smudge filter named by
//     .gitattributes) still run when git writes files, and cannot be turned off this way.
//
// Off the hot path: allocatePorts (ports from PORT_POOL or ALIGN_LANE_PORTS, never a block holding a reserved port),
// createLane, landLane and dropLane (git through the injected GitRunner, never inside a transaction, D24), claimLaneOwner
// and claimLaneForDelegate (one conditional UPDATE each), markVerified (the Proof Gate's pass path; D37 decides through
// the laneEvidence answer the caller passes in). nodeGit and nodePorts are the real adapters (D5). landLane asks
// verify-gate.ts laneEvidence itself, through a dynamic import (verify-gate.ts imports this module, and the hot path
// that loads this module must not load the gate).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { realExec, type ExecPort } from "../platform/exec.ts";
import { gitCommonDirFor, gitDirFor } from "../workstream.ts";
import { knownWorkstreamId, ledgerWorkstreamId } from "./workstream-name.ts";
import type { ProofVerifier } from "./confirm.ts";
import type { LaneEvidence } from "./verify-gate.ts";

/** One lanes row (v14 schema). */
export interface LaneRow {
  lane_id: string;
  mission_id: string;
  repo_root: string;
  worktree_path: string;
  git_branch: string;
  base_branch: string;
  port_start: number;
  port_end: number;
  leased_globs_json: string;
  owner_session_id: string | null;
  owner_harness: string | null;
  status: "active" | "verified" | "landed" | "abandoned";
  created_at: number;
  updated_at: number;
}

/** Runs git with an argument vector in a folder (D5 seam). Never rejects for a failing git: code says how it ended. */
export interface GitRunner {
  run(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Whether a local TCP port can be handed to a lane (D5 seam). */
export interface PortProbe {
  free(port: number): Promise<boolean>;
}

/**
 * What the lane functions that run git or probe ports need. `env` is an addition to pr4.md's shape: the environment
 * ALIGN_LANE_PORTS is read from, default process.env, so a test or a caller can pass its own without touching the
 * process.
 */
export interface LaneDeps {
  git: GitRunner;
  ports: PortProbe;
  platform: NodeJS.Platform;
  now: () => number;
  env?: NodeJS.ProcessEnv;
}

/** A lane name (B7): lowercase letters, digits and hyphens, starting with a letter or digit, at most 40 characters. */
export const LANE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Where lane ports come from: blocks of `block` ports between start and end. ALIGN_LANE_PORTS="a-b" replaces the range. */
export const PORT_POOL = { start: 24100, end: 24999, block: 10 } as const;

/** Ports never given to a lane, whatever the range: 3100 is the Align web app's port (the lanes CHECK refuses it too). */
export const RESERVED_PORTS: readonly number[] = [3100];

const LIVE = "('active','verified')";
const LANE_COLUMNS = "lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at";
const LIVE_LANES_SQL = `SELECT ${LANE_COLUMNS} FROM lanes WHERE status IN ${LIVE} ORDER BY created_at, lane_id`;
const LANE_BY_ID_SQL = `SELECT ${LANE_COLUMNS} FROM lanes WHERE lane_id = ?`;

/** Most ports a caller may ask for by range (an explicit `want`); every one of them is probed. */
const MAX_WANT_PORTS = 100;

// ---------------------------------------------------------------------------------------------------------------------
// Names and folders

/** Throws unless `name` is a lane name (LANE_NAME). */
function assertLaneName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !LANE_NAME.test(name)) {
    throw new Error("A lane name uses lowercase letters, digits and hyphens, starts with a letter or digit, and has at most 40 characters.");
  }
}

/** The id of the live lane called `name`: "ln_" + name (B7). Throws for a name LANE_NAME refuses. */
export function laneId(name: string): string {
  assertLaneName(name);
  return `ln_${name}`;
}

/** The name inside a live or retired lane id ("ln_relay-a" and "ln_relay-a.mf3k2x" both give "relay-a"). */
function laneName(lane_id: string): string {
  const bare = lane_id.startsWith("ln_") ? lane_id.slice(3) : lane_id;
  const dot = bare.indexOf(".");
  return dot >= 0 ? bare.slice(0, dot) : bare;
}

/** The path API for a stored or given path: win32 for a drive (C:\ or C:/) or UNC (\\server\share) path, else posix. */
function pathApiFor(p: string): typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p) ? path.win32 : path.posix;
}

/**
 * The worktree folder of lane `name` for the repository at `repoRoot`: <parent>/<basename>.worktrees/<name>, so
 * /synthetic/relay-refactor gives /synthetic/relay-refactor.worktrees/relay-a. Pure: nothing is read or created. A
 * Windows root (C:\ or \\server\share) is joined with path.win32. Throws for a relative root, a root with no folder name
 * (/ or C:\), or a name LANE_NAME refuses.
 */
export function worktreeFor(repoRoot: string, name: string): string {
  assertLaneName(name);
  if (typeof repoRoot !== "string" || repoRoot.includes("\0")) throw new Error("A repository root must be an absolute folder path.");
  const api = pathApiFor(repoRoot);
  if (!api.isAbsolute(repoRoot)) throw new Error("A repository root must be an absolute folder path.");
  const root = api.resolve(repoRoot);
  const base = api.basename(root);
  if (!base || api.dirname(root) === root) throw new Error("A lane needs a repository folder with a name, not the top of a disk.");
  return api.join(api.dirname(root), `${base}.worktrees`, name);
}

/**
 * The retired id for a lane leaving the live set: "<lane_id>.<ts36>" (B7), where ts36 is the time in base 36. When
 * that id is taken (the same name retired twice in one millisecond), the next millisecond is tried, so the form never
 * changes. Run inside the transaction that writes it.
 */
function retiredId(db: Db, lane_id: string, now: number): string {
  const base = laneId(laneName(lane_id));
  const t0 = Math.max(0, Math.floor(now));
  for (let i = 0; i < 1000; i++) {
    const id = `${base}.${(t0 + i).toString(36)}`;
    if (!stmt(db, "SELECT 1 FROM lanes WHERE lane_id = ?").get(id)) return id;
  }
  throw new Error(`Could not find a free retired id for ${base}.`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Ports

/** A port range from text "a-b", or null when it is not one: whole numbers, 1024 <= a <= b <= 65535. */
function parsePortRange(text: string): { start: number; end: number } | null {
  const m = /^\s*(\d{1,5})\s*-\s*(\d{1,5})\s*$/.exec(text);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  return rangeProblem(start, end) ? null : { start, end };
}

/** Why a range cannot be a lane's ports, or null. Same bounds as the lanes CHECK (port 3100 is checked separately). */
function rangeProblem(start: unknown, end: unknown): string | null {
  if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end) || start < 1024 || end > 65535 || end < start) {
    return "Lane ports must be a range of whole numbers from 1024 to 65535, like 24100-24109.";
  }
  return null;
}

/** The range lane blocks are cut from: ALIGN_LANE_PORTS when set, else PORT_POOL. A set but unusable value throws. */
function lanePool(env: NodeJS.ProcessEnv): { start: number; end: number } {
  const raw = env.ALIGN_LANE_PORTS;
  if (raw === undefined || raw.trim() === "") return { start: PORT_POOL.start, end: PORT_POOL.end };
  const r = parsePortRange(raw);
  if (!r) throw new Error("ALIGN_LANE_PORTS must be a port range like 24100-24999, from 1024 to 65535.");
  return r;
}

const reservedIn = (start: number, end: number): number | undefined => RESERVED_PORTS.find((p) => p >= start && p <= end);

/** The port ranges live lanes hold. */
function liveRanges(db: Db): { lane_id: string; start: number; end: number }[] {
  return (stmt(db, `SELECT lane_id, port_start, port_end FROM lanes WHERE status IN ${LIVE}`).all() as { lane_id: string; port_start: number; port_end: number }[])
    .map((r) => ({ lane_id: r.lane_id, start: Number(r.port_start), end: Number(r.port_end) }));
}

/**
 * The live lane whose ports overlap start..end, or null. Synchronous, so a writer can call it again inside the insert
 * transaction (two creates that probed at the same time must not both get a block).
 */
function blockTaken(db: Db, start: number, end: number): { lane_id: string; start: number; end: number } | null {
  return liveRanges(db).find((r) => r.start <= end && start <= r.end) ?? null;
}

/** A probe that throws or answers anything but true counts as busy. */
async function probeFree(ports: PortProbe, port: number): Promise<boolean> {
  try {
    return (await ports.free(port)) === true;
  } catch {
    return false;
  }
}

/**
 * The lowest busy port in start..end, or null when every one is free. Ports are probed PORT_POOL.block at a time, all
 * of a group at once: a real probe can wait up to CONNECT_PROBE_MS for a port, so one block costs about one wait, not
 * ten. A group with a busy port ends the search.
 */
async function firstBusy(ports: PortProbe, start: number, end: number): Promise<number | null> {
  for (let from = start; from <= end; from += PORT_POOL.block) {
    const group = Array.from({ length: Math.min(PORT_POOL.block, end - from + 1) }, (_, i) => from + i);
    const free = await Promise.all(group.map((p) => probeFree(ports, p)));
    const busy = free.indexOf(false);
    if (busy >= 0) return group[busy];
  }
  return null;
}

/**
 * Pick ports for a new lane. Without `want`: the first block of PORT_POOL.block ports, counted from the start of the
 * pool (PORT_POOL, or ALIGN_LANE_PORTS="a-b" from deps.env), that holds no RESERVED_PORTS port, overlaps no live lane's
 * ports, and whose every port the probe calls free. With `want` (a range the person asked for, at most 100 ports): that
 * range, when it is a valid range, holds no reserved port, overlaps no live lane and every port is free. Reserved
 * ports are never probed; the ports of a block are probed at once (firstBusy). Throws an Error with a plain sentence
 * when nothing fits. Nothing is written: the caller re-checks the block inside its insert transaction.
 */
export async function allocatePorts(db: Db, deps: LaneDeps, want?: { start: number; end: number }): Promise<{ start: number; end: number }> {
  if (want) {
    const bad = rangeProblem(want.start, want.end);
    if (bad) throw new Error(bad);
    if (want.end - want.start + 1 > MAX_WANT_PORTS) throw new Error(`A lane can ask for at most ${MAX_WANT_PORTS} ports.`);
    const reserved = reservedIn(want.start, want.end);
    if (reserved !== undefined) throw new Error(`Ports ${want.start}-${want.end} include port ${reserved}, which Align never gives to a lane.`);
    const holder = blockTaken(db, want.start, want.end);
    if (holder) throw new Error(`Ports ${want.start}-${want.end} overlap lane ${holder.lane_id} (ports ${holder.start}-${holder.end}).`);
    const busy = await firstBusy(deps.ports, want.start, want.end);
    if (busy !== null) throw new Error(`Port ${busy} is in use by another program.`);
    return { start: want.start, end: want.end };
  }
  const pool = lanePool(deps.env ?? process.env);
  const live = liveRanges(db);
  const size = PORT_POOL.block;
  for (let start = pool.start; start + size - 1 <= pool.end; start += size) {
    const end = start + size - 1;
    if (reservedIn(start, end) !== undefined) continue;
    if (live.some((r) => r.start <= end && start <= r.end)) continue;
    if ((await firstBusy(deps.ports, start, end)) === null) return { start, end };
  }
  throw new Error(`No free block of ${size} ports in ${pool.start}-${pool.end}. Drop a lane you no longer need, or set ALIGN_LANE_PORTS to another range.`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading lanes

/** Lanes, oldest first. `repo_root` must equal the stored root exactly; `live_only` keeps 'active' and 'verified'. */
export function listLanes(db: Db, f: { repo_root?: string; live_only?: boolean } = {}): LaneRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (f.repo_root !== undefined) {
    where.push("repo_root = ?");
    args.push(f.repo_root);
  }
  if (f.live_only) where.push(`status IN ${LIVE}`);
  const sql = `SELECT ${LANE_COLUMNS} FROM lanes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, lane_id`;
  return stmt(db, sql).all(...args) as unknown as LaneRow[];
}

function laneById(db: Db, lane_id: string): LaneRow | null {
  return (stmt(db, LANE_BY_ID_SQL).get(lane_id) as unknown as LaneRow | undefined) ?? null;
}

const isLive = (status: string): boolean => status === "active" || status === "verified";

/** How paths compare on a platform: win32 reads Windows paths; darwin and win32 fold letter case. */
interface PathStyle {
  readonly win: boolean;
  readonly fold: boolean;
}
const styleOf = (platform: NodeJS.Platform): PathStyle => ({ win: platform === "win32", fold: platform === "win32" || platform === "darwin" });

/**
 * A win32 path without its \\?\ (extended-length) or \\.\ (device) prefix, which name the same file:
 * \\?\C:\x is C:\x and \\?\UNC\server\share\x is \\server\share\x. Other paths are returned as given.
 */
function stripWin32Prefix(p: string): string {
  const m = /^[\\/]{2}[?.][\\/]([\s\S]*)$/.exec(p);
  if (!m) return p;
  return /^UNC[\\/]/i.test(m[1]) ? `\\\\${m[1].slice(4)}` : m[1];
}

/**
 * An absolute path in compare form: normalized ("..", "." and doubled separators gone), "/" separators, no trailing
 * separator (except a root), and on win32 without a \\?\ or \\.\ prefix. Null for anything that is not an
 * absolute path. Never reads the disk or the process cwd.
 */
function normAbs(p: unknown, win: boolean): string | null {
  if (typeof p !== "string" || p === "" || p.includes("\0")) return null;
  const api = win ? path.win32 : path.posix;
  const given = win ? stripWin32Prefix(p) : p;
  if (!api.isAbsolute(given)) return null;
  let out = api.normalize(given);
  if (win) out = out.replace(/\\/g, "/");
  while (out.length > 1 && out.endsWith("/") && !/^[A-Za-z]:\/$/.test(out) && out !== "//") out = out.slice(0, -1);
  return out;
}

/**
 * The absolute compare forms `target` may name, resolved against `cwd` when it is relative; empty when it cannot be
 * placed. One form, except on win32 for a Git Bash (MSYS) or Cygwin path: /c/x and /cygdrive/c/x are C:\x there, but
 * /c/x read as a Windows path is \c\x on the working folder's drive, so both are checked (which errs toward denying).
 * Also on win32: a path rooted with no drive (\src\x.ts) is on the working folder's drive; a drive-relative path
 * (C:src\x.ts) is under the working folder when that is on the same drive, and cannot be placed when it is on another
 * (Windows keeps a working folder per drive, which a hook cannot see); a \\?\ or \\.\ prefix is dropped (normAbs).
 */
function resolveTargets(cwd: string | null, target: unknown, win: boolean): string[] {
  if (typeof target !== "string" || target === "" || target.includes("\0")) return [];
  const base = cwd ? normAbs(cwd, win) : null;
  const out: string[] = [];
  const add = (p: string | null): void => {
    if (p !== null && !out.includes(p)) out.push(p);
  };
  if (!win) {
    add(path.posix.isAbsolute(target) ? normAbs(target, false) : base ? normAbs(path.posix.join(base, target), false) : null);
    return out;
  }
  const t = stripWin32Prefix(target);
  const baseDrive = base !== null && /^[A-Za-z]:\//.test(base) ? base.slice(0, 2) : null;
  const msys = /^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)(.*)$/.exec(t);
  if (msys) add(normAbs(`${msys[1]}:${msys[2] || "/"}`, true));
  if (/^[\\/](?![\\/])/.test(t)) {
    if (baseDrive) add(normAbs(baseDrive + t, true));
  } else if (/^[A-Za-z]:(?![\\/])/.test(t)) {
    if (base !== null && baseDrive !== null && baseDrive.toLowerCase() === t.slice(0, 2).toLowerCase()) add(normAbs(path.win32.join(base, t.slice(2)), true));
  } else if (path.win32.isAbsolute(t)) {
    add(normAbs(t, true));
  } else if (base !== null) {
    add(normAbs(path.win32.join(base, t), true));
  }
  return out;
}

/** True when `file` is `dir` or inside it. Both in compare form. "/a/relay-ab" is not inside "/a/relay-a". */
function within(dir: string, file: string): boolean {
  return file === dir || file.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/** The part of `file` under `dir` (both in compare form, `file` within `dir`): "" for the folder itself. */
function relUnder(dir: string, file: string): string {
  if (file === dir) return "";
  return file.slice(dir.endsWith("/") ? dir.length : dir.length + 1);
}

/** A segment that starts with "." (a dot file or dot folder). */
const DOT_SEGMENT = /(^|\/)\./;
/** Puts a mark before each leading dot so a "*" or "**" in a glob can match the segment. */
const DOT_MARK = "\u0001";

/** `s` with a mark before each dot that starts a "/"-separated segment. */
const markDots = (s: string): string => s.replace(/(^|\/)\./g, `$1${DOT_MARK}.`);

/**
 * Whether lease glob `glob` covers repo-relative path `rel` (both "/"-separated, both already case folded when the
 * platform folds). path.matchesGlob never lets "*" or "**" match a segment that starts with ".", so "src/relay/**"
 * alone would leave "src/relay/.env" editable by every lane. A path with such a segment is therefore matched a second
 * time with a mark before each leading dot, in the path and in the glob alike, so a glob that names a dot folder
 * (".github/**", "src/.config/**") still lines up with the path and its "**" covers the dot files inside. The mark
 * can make a glob such as "*.env" also cover ".env", which errs toward denying. A dot name inside a brace list
 * ("{src,.github}/**") gets no mark and matches only as matchesGlob reads it.
 */
function leaseMatches(rel: string, glob: LeaseGlob): boolean {
  if (glob.prefix !== "" && !rel.startsWith(glob.prefix) && rel !== glob.prefix.slice(0, -1)) return false;
  if (path.posix.matchesGlob(rel, glob.glob)) return true;
  return DOT_SEGMENT.test(rel) && path.posix.matchesGlob(markDots(rel), glob.marked);
}

/**
 * Whether a lease glob may cover something at or under `rel`, a folder that goes or changes as a whole (`rm -r`, a
 * move's source, `git checkout -- src`; R1-27). Read from the folders before the first pattern character of each:
 * "src" reaches "src/relay/**", and so does "src/relay/sub" (inside the glob's folder, where it may match). The
 * repository root reaches every lease. A glob with no pattern at all ("package.json", "src/relay/a.ts") is reached only
 * from that path or one of its folders, and a glob with neither a "/" nor a "**" ("*.json") names only entries at the
 * top of the repository, which a folder below the top does not hold (R2-21). A glob that starts with a pattern and may
 * reach into folders ("**\/*.ts", "*\/README.md", "{src,docs}/**") may match under any folder. Errs toward denying.
 */
function leaseUnder(rel: string, glob: LeaseGlob): boolean {
  if (leaseMatches(rel, glob)) return true;
  const cut = rel.search(/[*?[{]/);
  const lit = cut < 0 ? rel : rel.slice(0, rel.lastIndexOf("/", cut) + 1).replace(/\/$/, "");
  if (lit === "") return true;
  const g = glob.glob;
  if (!GLOB_SPECIAL.test(g)) {
    const name = g.split("/").filter((p) => p !== "" && p !== ".").join("/");
    return name === lit || name.startsWith(`${lit}/`);
  }
  if (glob.prefix !== "") return glob.prefix.startsWith(`${lit}/`) || `${lit}/`.startsWith(glob.prefix);
  return g.includes("/") || g.includes("**");
}

/** One lease glob ready to match: as stored (case folded, "/"-separated), with dots marked, and its literal folder prefix. */
interface LeaseGlob {
  readonly glob: string;
  readonly marked: string;
  /**
   * The folders at the start of the glob that hold no pattern character, ending in "/" ("src/relay/" for
   * "src/relay/**"), or "" when there are none or they hold an empty, "." or ".." part (matchesGlob reads "src//x" and
   * "src/./x" as "src/x", so such a prefix proves nothing). A path that does not start with it cannot match, and is
   * refused without compiling the glob.
   */
  readonly prefix: string;
}

/** At most this many characters in one lease glob (pr4.md section 6: at most 32 globs of 200 characters). */
const LEASE_GLOB_MAX_CHARS = 200;
/** A stored glob longer than this is never compiled, whatever createLane allowed when it was written. */
const LEASE_GLOB_HARD_MAX_CHARS = 1000;
/** At most this many "*" in one "/"-separated part ("*.test.ts", "*relay*"); more backtracks without end on a long name. */
const LEASE_GLOB_MAX_STARS_PER_PART = 2;
/** At most this many "**" parts in one glob. */
const LEASE_GLOB_MAX_GLOBSTARS = 4;
/** At most this many patterns after brace expansion ("{a,b}/{c,d}" is 4; "{1..20000}" is 20,000 and compiles for seconds). */
const LEASE_GLOB_MAX_EXPANSION = 64;
/** Characters that start a pattern in matchesGlob (minimatch), including "\\" (an escape) and the extglob heads. */
const GLOB_SPECIAL = /[*?[\]{}()!+@\\]/;

/**
 * How many patterns brace expansion turns `s` into, counted the way minimatch expands it: a list "{a,b,c}" adds its
 * parts, a sequence "{1..9}", "{a..z}" or "{0..100..5}" adds its steps, groups in a row multiply, and nesting counts
 * inside. Stops counting at `cap` + 1, so a huge glob is never expanded to be measured. Escaped characters are skipped.
 */
function braceCount(s: string, cap: number): number {
  const close = (from: number): number => {
    let depth = 0;
    for (let i = from; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\") i++;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return i;
    }
    return -1;
  };
  const countRange = (inner: string): number | null => {
    const num = /^([+-]?\d+)\.\.([+-]?\d+)(?:\.\.([+-]?\d+))?$/.exec(inner);
    const alpha = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([+-]?\d+))?$/.exec(inner);
    const m = num ?? alpha;
    if (!m) return null;
    const a = num ? Number(m[1]) : m[1].charCodeAt(0);
    const b = num ? Number(m[2]) : m[2].charCodeAt(0);
    const step = Math.abs(Number(m[3] ?? 1)) || 1;
    const n = Math.floor(Math.abs(b - a) / step) + 1;
    return Number.isFinite(n) ? n : cap + 1;
  };
  const splitTop = (inner: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\") i++;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(inner.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(inner.slice(start));
    return parts;
  };
  let total = 1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] !== "{") continue;
    const end = close(i);
    if (end < 0) break;
    const inner = s.slice(i + 1, end);
    const parts = splitTop(inner);
    let n: number;
    if (parts.length > 1) n = parts.reduce((sum, p) => Math.min(cap + 1, sum + braceCount(p, cap)), 0);
    else n = countRange(inner) ?? braceCount(inner, cap);
    total = Math.min(cap + 1, total * n);
    if (total > cap) return total;
    i = end;
  }
  return total;
}

/**
 * Whether every "{" in `s` has its "}" after it and no "}" comes before its "{" (an escaped character is skipped, as
 * braceCount does). A list cut at one of its commas (`src/{relay` and `ui}/**` from `src/{relay,ui}/**`) is not.
 */
function bracesBalanced(s: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") i++;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Split a comma-separated list of lease globs (`align lane create --leases`) at the commas outside braces, so a brace
 * list keeps its commas: "src/{relay,ui}/**,docs/*.md" is two globs. Each glob is trimmed; empty ones are dropped.
 */
export function splitLeaseList(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((g) => g.trim()).filter((g) => g !== "");
}

/** Why matching `glob` could take too long (a glob that may stall a hook), or null. Shape is not checked here. */
function globCostProblem(glob: string): string | null {
  if (glob.length > LEASE_GLOB_HARD_MAX_CHARS) return `it is longer than ${LEASE_GLOB_HARD_MAX_CHARS} characters`;
  if (/[?*+@!]\(/.test(glob)) return "it uses an extended pattern such as +(a|b) or !(a), which Align does not match";
  const parts = glob.split("/");
  if (parts.filter((p) => p === "**").length > LEASE_GLOB_MAX_GLOBSTARS) return `it has more than ${LEASE_GLOB_MAX_GLOBSTARS} ** parts`;
  for (const p of parts) {
    if (p !== "**" && (p.match(/\*/g)?.length ?? 0) > LEASE_GLOB_MAX_STARS_PER_PART) return `one of its folder or file names has more than ${LEASE_GLOB_MAX_STARS_PER_PART} * in it`;
  }
  if (braceCount(glob, LEASE_GLOB_MAX_EXPANSION) > LEASE_GLOB_MAX_EXPANSION) return `its {...} lists expand to more than ${LEASE_GLOB_MAX_EXPANSION} patterns`;
  return null;
}

/**
 * Why `glob` cannot be a lease glob, in plain words, or null when it can. For createLane (PR 4), which must call it for
 * every glob it stores (besides the limit of 32 globs): a glob relative to the repository root, at most 200 characters,
 * with no ".." part and no control character, and one that matches in bounded time: no extended pattern (+(a|b),
 * @(a), !(a), *(a), ?(a)), at most 2 "*" in one folder or file name, at most 4 "**" parts, and brace lists that expand
 * to at most 64 patterns. The hook path applies the time rules to stored globs too (parseLane), so a row written
 * around createLane cannot stall a hook.
 */
export function leaseGlobProblem(glob: string): string | null {
  if (typeof glob !== "string" || glob.trim() === "") return "A lease pattern is empty.";
  if (glob.length > LEASE_GLOB_MAX_CHARS) return `The lease pattern is longer than ${LEASE_GLOB_MAX_CHARS} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(glob)) return "The lease pattern holds a control character.";
  const slashed = glob.replace(/\\/g, "/");
  if (slashed.startsWith("/") || slashed.startsWith("~") || /^[A-Za-z]:/.test(slashed)) return "The lease pattern must be relative to the repository root, not an absolute path.";
  if (slashed.split("/").includes("..")) return "The lease pattern may not leave the repository with a .. part.";
  if (!bracesBalanced(glob)) return "The lease pattern has a { without its matching } (or a } without its {). Keep a list in one pattern, for example src/{relay,ui}/**.";
  const cost = globCostProblem(glob);
  return cost ? `The lease pattern cannot be checked quickly: ${cost}.` : null;
}

/** The literal folder prefix of a glob (LeaseGlob.prefix). */
function globPrefix(glob: string): string {
  const at = glob.search(GLOB_SPECIAL);
  const lit = at < 0 ? glob : glob.slice(0, at);
  const slash = lit.lastIndexOf("/");
  if (slash < 0) return "";
  const prefix = lit.slice(0, slash + 1);
  return prefix.slice(0, -1).split("/").some((p) => p === "" || p === "." || p === "..") ? "" : prefix;
}

/**
 * A stored glob ready to match. One that could stall a hook (globCostProblem) is replaced by "<prefix>**", which covers
 * everything the glob could cover and more, so the check errs toward denying, and one line on stderr says so.
 */
function leaseGlob(glob: string, lane_id: string): LeaseGlob {
  const cost = globCostProblem(glob);
  const prefix = globPrefix(glob);
  let use = glob;
  if (cost) {
    use = `${prefix}**`;
    try {
      process.stderr.write(`align: lane ${lane_id} lease pattern ${JSON.stringify(glob.slice(0, 200))} cannot be checked quickly (${cost}); it is read as ${use} until the lane's leases change.\n`);
    } catch {
      // stderr closed: the wider lease still applies.
    }
  }
  return { glob: use, marked: markDots(use), prefix };
}

/** The lease globs stored for a lane, as written: an unreadable or non-array value is no leases; non-text entries are dropped. */
function parseGlobs(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((g): g is string => typeof g === "string" && g !== "") : [];
  } catch {
    return [];
  }
}

interface CachedLane {
  readonly updated_at: number;
  readonly leased_globs_json: string;
  readonly worktree_path: string;
  readonly repo_root: string;
  /** Worktree folder in compare form (case folded when the platform folds), or null when the stored path is unusable. */
  readonly wt: string | null;
  /** Repository root in compare form, or null. */
  readonly root: string | null;
  /** Lease globs ready to match: "/"-separated on win32, case folded when the platform folds, bounded (leaseGlob). */
  readonly globs: readonly LeaseGlob[];
}

interface LiveLane {
  readonly row: LaneRow;
  readonly wt: string | null;
  readonly root: string | null;
  readonly globs: readonly LeaseGlob[];
}

/** Parsed lanes per database (a test process opens many), keyed by platform and lane_id. */
const LANE_CACHE = new WeakMap<Db, Map<string, CachedLane>>();

function compareForm(p: string, style: PathStyle): string | null {
  const n = normAbs(p, style.win);
  return n === null ? null : style.fold ? n.toLowerCase() : n;
}

function parseLane(row: LaneRow, style: PathStyle): CachedLane {
  const globs = parseGlobs(row.leased_globs_json).map((g) => {
    const slashed = style.win ? g.replace(/\\/g, "/") : g;
    return leaseGlob(style.fold ? slashed.toLowerCase() : slashed, row.lane_id);
  });
  return {
    updated_at: row.updated_at,
    leased_globs_json: row.leased_globs_json,
    worktree_path: row.worktree_path,
    repo_root: row.repo_root,
    wt: compareForm(row.worktree_path, style),
    root: compareForm(row.repo_root, style),
    globs,
  };
}

/** The live lanes, oldest first, with their folders and globs in compare form for `platform`. One prepared SELECT. */
function liveLanes(db: Db, platform: NodeJS.Platform): LiveLane[] {
  const rows = stmt(db, LIVE_LANES_SQL).all() as unknown as LaneRow[];
  let cache = LANE_CACHE.get(db);
  if (!cache) LANE_CACHE.set(db, (cache = new Map()));
  const style = styleOf(platform);
  const out: LiveLane[] = [];
  for (const row of rows) {
    const key = `${platform}\0${row.lane_id}`;
    let c = cache.get(key);
    if (!c || c.updated_at !== row.updated_at || c.leased_globs_json !== row.leased_globs_json || c.worktree_path !== row.worktree_path || c.repo_root !== row.repo_root) {
      c = parseLane(row, style);
      cache.set(key, c);
    }
    out.push({ row, wt: c.wt, root: c.root, globs: c.globs });
  }
  // Drop entries for lanes that are no longer live once the cache is well past the live set.
  if (cache.size > rows.length * 3 + 64) {
    const keep = new Set(rows.map((r) => `${platform}\0${r.lane_id}`));
    for (const k of cache.keys()) if (k.startsWith(`${platform}\0`) && !keep.has(k)) cache.delete(k);
  }
  return out;
}

/** Whether any live lane leases files (one prepared SELECT): the shell write check of a call is read only then. */
export function anyLiveLease(db: Db, platform: NodeJS.Platform): boolean {
  return liveLanes(db, platform).some((l) => l.globs.length > 0);
}

/** The live lane whose worktree holds `key` (compare form); the deepest one when worktrees nest. */
function deepestLane(lanes: readonly LiveLane[], key: string): LiveLane | null {
  let best: LiveLane | null = null;
  for (const l of lanes) if (l.wt !== null && within(l.wt, key) && (!best || l.wt.length > (best.wt as string).length)) best = l;
  return best;
}

/**
 * The live lane whose worktree contains `absPath` (the deepest one when worktrees nest), or null. Case folded on darwin
 * and win32; on win32 backslashes and forward slashes are the same. A relative path gives null. No file is read.
 */
export function laneForPath(db: Db, absPath: string, platform: NodeJS.Platform): LaneRow | null {
  const key = compareForm(absPath, styleOf(platform));
  if (key === null) return null;
  return deepestLane(liveLanes(db, platform), key)?.row ?? null;
}

/**
 * The workstream id of the live lane whose worktree is exactly `root` (a repository root resolveRepo gave), else null.
 * A session working in a lane stays in that lane's workstream whatever branch the worktree is on, so a lock set on the
 * lane's workstream (the draft_only row a spawned worker runs under, D38) is not left behind by `git switch -c`.
 * Same cost as laneForPath: one prepared SELECT of the live lanes, no file reads.
 */
export function laneWorkstreamFor(db: Db, root: string, platform: NodeJS.Platform): string | null {
  const key = compareForm(root, styleOf(platform));
  if (key === null) return null;
  const hit = deepestLane(liveLanes(db, platform), key);
  if (!hit || hit.wt !== key) return null;
  return ledgerWorkstreamId(db, hit.row.worktree_path, hit.row.git_branch);
}

/**
 * Lease check for one file edit (hook hot path: one prepared SELECT, no writes, no file reads). `target` is resolved
 * against `cwd`. The file is placed under the deepest live lane worktree or repository root that holds it, and its
 * path relative to that folder is matched against the leases of every live lane of the same repository, except the
 * lane whose worktree holds the file when the editing session works there (cwd inside that worktree) or owns it.
 * Returns the first leasing lane (oldest first) and the relative path, or null when the edit may go ahead. `tree`: the
 * target goes or changes as a whole with everything under it (`rm -r`, a move's source, `git checkout -- src`), so it
 * conflicts with any lease that may cover a file under it (leaseUnder), the repository or worktree folder itself
 * included, and a folder above every lane takes their leased files with it (R1-27).
 */
export function leaseConflict(db: Db, input: { cwd: string | null; target: string; session_id: string; tree?: boolean }, platform: NodeJS.Platform): { lane: LaneRow; rel: string } | null {
  const style = styleOf(platform);
  const places = resolveTargets(input.cwd, input.target, style.win);
  if (!places.length) return null;
  const lanes = liveLanes(db, platform);
  if (!lanes.length) return null;
  for (const abs of places) {
    const hit = conflictAt(lanes, abs, input, style);
    if (hit) return hit;
  }
  return null;
}

/** leaseConflict for one placement of the target (`abs`, compare form before case folding). */
function conflictAt(lanes: readonly LiveLane[], abs: string, input: { cwd: string | null; session_id: string; tree?: boolean }, style: PathStyle): { lane: LaneRow; rel: string } | null {
  const file = style.fold ? abs.toLowerCase() : abs;
  const tree = input.tree === true;
  const cwdKey = input.cwd ? compareForm(input.cwd, style) : null;
  const exemptLane = (l: LiveLane): boolean =>
    l.wt !== null && ((cwdKey !== null && within(l.wt, cwdKey)) || (l.row.owner_session_id !== null && l.row.owner_session_id !== "" && l.row.owner_session_id === input.session_id));

  const inLane = deepestLane(lanes, file);
  let inRepo: string | null = null;
  for (const l of lanes) if (l.root !== null && within(l.root, file) && (inRepo === null || l.root.length > inRepo.length)) inRepo = l.root;
  // A lane worktree wins over a repository root of the same depth or less (worktrees normally sit beside the root).
  const useLane = inLane !== null && (inRepo === null || (inLane.wt as string).length >= inRepo.length);
  const dir = useLane ? (inLane.wt as string) : inRepo;
  const repo = useLane ? inLane.root : inRepo;
  if (dir === null || repo === null) {
    // A folder above every lane and repository that goes as a whole (`rm -rf ~/work`) takes the leased files with it.
    if (!tree) return null;
    for (const l of lanes) {
      if (!l.globs.length || exemptLane(l)) continue;
      if ((l.root !== null && within(file, l.root)) || (l.wt !== null && within(file, l.wt))) return { lane: l.row, rel: abs };
    }
    return null;
  }
  const rel = relUnder(dir, file);
  if (rel === "" && !tree) return null;

  let exempt: string | null = null;
  if (useLane) {
    const cwd = input.cwd ? compareForm(input.cwd, style) : null;
    const owner = inLane.row.owner_session_id;
    if ((cwd !== null && within(inLane.wt as string, cwd)) || (owner !== null && owner !== "" && owner === input.session_id)) exempt = inLane.row.lane_id;
  }
  for (const l of lanes) {
    if (l.row.lane_id === exempt || l.root !== repo || !l.globs.length) continue;
    if (l.globs.some((g) => (tree ? leaseUnder(rel, g) : leaseMatches(rel, g)))) {
      // Show the path as the session wrote it; folding can change a string's length, and then the folded form is shown.
      const shown = rel === "" ? abs : abs.length === file.length ? relUnder(abs.slice(0, dir.length), abs) : rel;
      return { lane: l.row, rel: shown };
    }
  }
  return null;
}

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
};

/** The worker label in a lease denial: the harness name people know, "no worker yet" when the lane has none. */
function ownerLabel(harness: string | null): string {
  if (harness === null || harness === "") return "no worker yet";
  const known = HARNESS_LABELS[harness];
  if (known) return known;
  const plain = harness.replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 40);
  return plain || "another worker";
}

/** One line of text for a path in a message: control characters become "?", and a long path keeps its end. */
function oneLine(s: string, max = 300): string {
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return flat.length > max ? `...${flat.slice(flat.length - (max - 3))}` : flat;
}

/** The lease denial (B7): "File `<rel>` is leased by lane `<lane_id>` (<Harness label>). Work on your leased files or request handoff." */
export function leaseDenial(c: { lane: LaneRow; rel: string }): string {
  return `File \`${oneLine(c.rel)}\` is leased by lane \`${c.lane.lane_id}\` (${ownerLabel(c.lane.owner_harness)}). Work on your leased files or request handoff.`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Owners

/**
 * At session start: when `cwd` is inside a live lane that has no owner session yet, that session becomes its owner
 * (owner_harness is set to `harness`). A lane claimLaneForDelegate reserved for a harness (owner_harness set, no owner
 * session) is claimed only by a session of that harness: the worker Align started there links to its dispatch through
 * this claim (dispatch.ts linkSpawned, Codex), so a session of another harness, or one whose harness is not known,
 * that starts in the lane first (the person opening Claude Code there) must not take it. Such a session still works in
 * the lane (leases exempt it by its folder). The reservation ends when the worker claims the lane, or when its exit is
 * seen before that (releaseDelegateLane). A lane that already has an owner keeps it. Uses this process's platform
 * rules for the path compare.
 */
export function claimLaneOwner(db: Db, session_id: string, harness: string, cwd: string | null, now: number): void {
  if (!session_id || !cwd) return;
  const lane = laneForPath(db, cwd, process.platform);
  if (!lane || lane.owner_session_id !== null) return;
  if (lane.owner_harness !== null && lane.owner_harness !== harness) return;
  stmt(db, `UPDATE lanes SET owner_session_id = ?, owner_harness = COALESCE(?, owner_harness), updated_at = ?
    WHERE lane_id = ? AND owner_session_id IS NULL AND (owner_harness IS NULL OR owner_harness = ?) AND status IN ${LIVE}`)
    .run(session_id, harness || null, now, lane.lane_id, harness);
}

/**
 * The name prefix of a lane Align makes for a delegated task (dispatch.ts spawnRung: dl-<8 hex of the dispatch id>).
 * align lane create refuses it, so only Align makes such lanes, and only such lanes are handed to a delegate.
 */
export const DELEGATE_LANE_PREFIX = "dl-";

/**
 * For a delegated task: take the oldest free delegate lane of the mission, in one conditional UPDATE, and reserve it
 * for `harness` (owner_harness set, owner_session_id left for the worker's session to claim at its start). Free means
 * status 'active' (a 'verified' lane holds checked work waiting to land) with no owner session and no reserved harness.
 * Only a lane Align made for a delegate (DELEGATE_LANE_PREFIX) is handed out: a lane the person made with align lane
 * create stays free in the ledger until a session with hooks starts there, and the person may be working in it
 * already (an editor, or a session that moved in), so a worker must never be started beside their work (D38).
 * `lane_id`, when given, claims that one lane only (the dl- lane spawnRung has just made), never another. Returns the
 * claimed row, or null when there is no such free lane. `now` is an addition to the pr4.md signature, defaulting to
 * the clock, so updated_at can be injected.
 */
export function claimLaneForDelegate(db: Db, mission_id: string, harness: string, now: number = Date.now(), lane_id?: string): LaneRow | null {
  if (!mission_id || !harness) return null;
  const free = `status = 'active' AND owner_session_id IS NULL AND owner_harness IS NULL AND substr(lane_id, 1, ${3 + DELEGATE_LANE_PREFIX.length}) = 'ln_${DELEGATE_LANE_PREFIX}'`;
  if (lane_id !== undefined) {
    if (!lane_id) return null;
    const one = stmt(db, `UPDATE lanes SET owner_harness = ?, updated_at = ? WHERE lane_id = ? AND mission_id = ? AND ${free} RETURNING ${LANE_COLUMNS}`)
      .get(harness, now, lane_id, mission_id) as unknown as LaneRow | undefined;
    return one ?? null;
  }
  const row = stmt(db, `UPDATE lanes SET owner_harness = ?, updated_at = ? WHERE lane_id = (SELECT lane_id FROM lanes WHERE mission_id = ? AND ${free} ORDER BY created_at, lane_id LIMIT 1) AND ${free} RETURNING ${LANE_COLUMNS}`)
    .get(harness, now, mission_id) as unknown as LaneRow | undefined;
  return row ?? null;
}

/**
 * Undo claimLaneForDelegate for a worker that never started or ended before its session was seen: the lane is free
 * again (owner_harness NULL) while no session owns it, so the next delegate reuses it instead of making another dl-
 * worktree. A lane a session claimed (claimLaneOwner) is left alone. True when the lane was freed.
 */
export function releaseDelegateLane(db: Db, lane_id: string, harness: string, now: number): boolean {
  if (!lane_id || !harness) return false;
  return Number(stmt(db,
    "UPDATE lanes SET owner_harness = NULL, updated_at = MAX(updated_at, ?) WHERE lane_id = ? AND owner_session_id IS NULL AND owner_harness = ? AND status = 'active'",
  ).run(now, lane_id, harness).changes) === 1;
}

// ---------------------------------------------------------------------------------------------------------------------
// Drop

async function runGit(git: GitRunner, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await git.run(args, cwd);
    return { code: typeof r?.code === "number" ? r.code : 1, stdout: String(r?.stdout ?? ""), stderr: String(r?.stderr ?? "") };
  } catch (err) {
    return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

/** git's own reason in one plain line: the first non-empty stderr line without its "fatal:" or "error:" prefix. */
function gitReason(r: { code: number; stderr: string }): string {
  const line = r.stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  const text = line ? line.replace(/^(fatal|error|warning):\s*/i, "") : `git ended with code ${r.code}`;
  return oneLine(text, 300);
}

/** Whether a folder (or anything) is at `p`. Off the hot path only. */
function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A path as one word of a command the person may paste, or null when it cannot be given safely (a control character,
 * which would break the command over lines). As it is when it holds only plain characters, else quoted: on win32 for
 * PowerShell, the default Windows shell, in single quotes with each ' doubled (inside them nothing else is special,
 * while in double quotes $ and ` expand, and a bare , makes a list), and the command says "in PowerShell"
 * (powershellNote); a path holding one of the typographic quotes PowerShell also reads as ' gives null. Elsewhere in
 * POSIX single quotes.
 */
export function shellWord(p: string, platform: NodeJS.Platform): string | null {
  if (typeof p !== "string" || p === "" || /[\u0000-\u001f\u007f-\u009f]/.test(p)) return null;
  if (platform === "win32") {
    if (/^[A-Za-z0-9_.:\\/-]+$/.test(p)) return p;
    if (/[\u2018\u2019\u201a\u201b]/.test(p)) return null;
    return `'${p.replace(/'/g, "''")}'`;
  }
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

/** " in PowerShell" when a command for win32 quotes a path (shellWord), so the person pastes it where the quotes work. */
export function powershellNote(platform: NodeJS.Platform, ...pairs: [string, string | null][]): string {
  return platform === "win32" && pairs.some(([raw, word]) => word !== null && word !== raw) ? " in PowerShell" : "";
}

/**
 * git's stderr when it has already stopped tracking the lane folder, or cannot remove it, while the folder is still on
 * disk: a delete that failed partway (git removes its own record of the worktree even then, so the next remove says
 * "is not a working tree"), and a folder whose .git file is gone. Removing again can never work; deleting the folder
 * by hand and dropping again takes the missing-folder path.
 */
const GIT_LET_GO = /failed to delete|is not a working tree|validation failed/i;

/**
 * Why `git worktree remove` failed, in plain words: git missing (127), git not started (126), git stopped by the 30 s
 * limit (124), git no longer tracking the folder; otherwise git's own reason (gitReason). Never exec.ts's internal
 * "exec: git: ENOENT" line.
 */
function dropReason(r: { code: number; stderr: string }, wt: string, repo: string): string {
  if (r.code === 127) return `git was not found on this computer, so the lane folder ${wt} was not removed.`;
  if (r.code === 126) return `Align could not start git in ${repo}, so the lane folder ${wt} was not removed.`;
  if (r.code === 124) return `git did not finish removing the lane folder ${wt} within ${GIT_TIMEOUT_MS / 1000} s and was stopped; the folder may be partly deleted.`;
  if (/is not a working tree/i.test(r.stderr)) return `git no longer tracks the lane folder ${wt} (an earlier removal may have stopped partway), but the folder is still there.`;
  return `git could not remove the lane folder ${wt}: ${gitReason(r)}`;
}

/**
 * What to do after `git worktree remove` refused, as a step that can work (never one that repeats the same refusal).
 * --force is offered only for the refusals it overrides: changes not committed, and submodules checked out in the lane
 * (git removes a worktree holding submodules only with --force, which deletes them with the lane). When git has let go
 * of the folder (GIT_LET_GO) or was stopped mid-delete (124), the step is to delete the folder by hand, then drop
 * again. Wording that depends on the platform: a Permission denied on darwin and linux is a read-only file (make it
 * writable), on win32 a program holding a file (close it). `wt` and `repo` are the stored paths: prose shows them on
 * one line (oneLine), commands carry them whole and quoted (shellWord), and a path that cannot be quoted safely gets
 * the step in words with no command. git reads LC_ALL=C (gitEnv), so its reasons are the English ones matched here.
 */
function dropNext(r: { code: number; stderr: string }, name: string, wt: string, repo: string, force: boolean, platform: NodeJS.Platform): string {
  const again = `align lane drop ${name}${force ? " --force" : ""} again`;
  const win = platform === "win32";
  const wtText = oneLine(wt);
  const repoText = oneLine(repo);
  const qw = shellWord(wt, platform);
  const qr = shellWord(repo, platform);
  const ps = powershellNote(platform, [wt, qw], [repo, qr]);
  if (r.code === 127) return `Install git, or put it on PATH, then run ${again}.`;
  if (r.code === 126) return `Check that ${repoText} is a folder you can open, then run ${again}.`;
  const writable = qw ? `make its files writable first: chmod -R u+w ${qw}` : "make its files writable first";
  const deleteIt = `Check that nothing in ${wtText} is still needed, delete that folder yourself ${
    win ? "(close any program using it first)" : `(if that is refused, ${writable})`
  }, then run align lane drop ${name} again.`;
  if (r.code === 124) return deleteIt;
  if (/modified or untracked files/i.test(r.stderr)) {
    return force ? `Close any program using ${wtText}, then run ${again}.` : `align lane drop ${name} --force (this deletes changes in the lane folder that were not committed)`;
  }
  if (/containing submodules/i.test(r.stderr)) {
    return force
      ? deleteIt
      : `align lane drop ${name} --force (this also deletes the submodule folders checked out in the lane, with any changes in them that were not committed or pushed)`;
  }
  if (/locked working tree/i.test(r.stderr)) {
    return qw && qr ? `Run git -C ${qr} worktree unlock ${qw}${ps}, then run ${again}.` : `Unlock the lane folder ${wtText} with git worktree unlock, run in ${repoText}, then run ${again}.`;
  }
  if (GIT_LET_GO.test(r.stderr)) return deleteIt;
  if (/permission denied|operation not permitted|access is denied/i.test(r.stderr)) {
    if (win) return `Close any program using ${wtText}, then run ${again}.`;
    return qw ? `Make the files in ${wtText} writable (chmod -R u+w ${qw}), then run ${again}.` : `Make the files in ${wtText} writable, then run ${again}.`;
  }
  if (/resource busy|being used by another process|directory not empty/i.test(r.stderr)) return `Close any program using ${wtText}, then run ${again}.`;
  return qr ? `Check the lane folder with git -C ${qr} worktree list${ps}, then run ${again}.` : `Check the lane folder with git worktree list, run in ${repoText}, then run ${again}.`;
}

/**
 * The note dropLane returns when the lane folder was already gone and git did not remove its record of it (git
 * worktree remove on the missing folder failed for a reason other than "is not a working tree", which means git had
 * already forgotten it). The lane is dropped either way; the note says how to remove the record. A record of a locked
 * worktree needs --force twice; with the folder gone, that deletes only the record.
 */
function staleRecordNote(r: { code: number; stderr: string }, wt: string, repo: string, platform: NodeJS.Platform): string {
  const wtText = oneLine(wt);
  if (r.code === 127) return `The lane folder ${wtText} was already gone; git was not found on this computer, so git may still list it (see git worktree list).`;
  if (r.code === 126) return `The lane folder ${wtText} was already gone, and the repository folder ${oneLine(repo)} could not be opened, so git may still list it.`;
  const qw = shellWord(wt, platform);
  const qr = shellWord(repo, platform);
  const how = qw && qr ? ` To remove that record, run git -C ${qr} worktree remove --force --force ${qw}${powershellNote(platform, [wt, qw], [repo, qr])}.` : "";
  return `The lane folder ${wtText} was already gone, but git still lists it (${gitReason(r)}).${how}`;
}

/**
 * Drop a live lane: remove its worktree with `git worktree remove <path>` (adding --force only when o.force, which the
 * CLI allows only for a person). When the folder is already gone, the same `git worktree remove <path>` (without
 * --force) drops git's record of this one worktree; pr4.md says prune, but `git worktree prune` would also drop the
 * records of every other worktree of the repository whose folder is missing at that moment (one on a drive that is not
 * mounted, one being moved), which a lane drop has no business touching. That step is best effort: the folder is gone
 * either way, so the lane is dropped, and when git kept its record the result carries a `note` (an addition to
 * pr4.md's shape) saying how to remove it. The branch lane/<name> is always kept. Then the row becomes 'abandoned' under a retired id, so the
 * id ln_<name>, the folder and the ports can be used again (the kept branch still holds the name lane/<name>; see the
 * file header). Git runs before and outside the transaction (D24). The row is read again by lane_id, so a stale `lane`
 * object does not decide anything. A lane folder whose repository folder is gone is refused before git runs: git
 * cannot remove it from there, and --force would not help.
 */
export async function dropLane(db: Db, deps: LaneDeps, lane: LaneRow, o: { force: boolean; onRetired?: RetiredHook }): Promise<{ ok: true; note?: string } | { ok: false; reason: string; next: string }> {
  const cur = laneById(db, lane.lane_id);
  const name = laneName(lane.lane_id);
  let note: string | null = null;
  if (!cur) {
    return { ok: false, reason: `Lane ${lane.lane_id} was not found; it may have been dropped already, so there is nothing to drop.`, next: "align lane list --all" };
  }
  if (!isLive(cur.status)) {
    return { ok: false, reason: `Lane ${cur.lane_id} was already ${cur.status === "landed" ? "landed" : "dropped"}, so there is nothing to drop.`, next: "align lane list --all" };
  }
  if (present(cur.worktree_path)) {
    if (!present(cur.repo_root)) {
      return {
        ok: false,
        reason: `The repository folder ${oneLine(cur.repo_root)} is gone or was moved, so git cannot remove this lane's folder.`,
        next: `Move the repository back, or delete ${oneLine(cur.worktree_path)} yourself, then run align lane drop ${name} again.`,
      };
    }
    const r = await runGit(deps.git, ["worktree", "remove", ...(o.force ? ["--force"] : []), cur.worktree_path], cur.repo_root);
    if (r.code !== 0) {
      return {
        ok: false,
        reason: dropReason(r, oneLine(cur.worktree_path), oneLine(cur.repo_root)),
        next: dropNext(r, name, cur.worktree_path, cur.repo_root, o.force, deps.platform),
      };
    }
  } else {
    const r = await runGit(deps.git, ["worktree", "remove", cur.worktree_path], cur.repo_root);
    if (r.code !== 0 && !/is not a working tree/i.test(r.stderr)) note = staleRecordNote(r, cur.worktree_path, cur.repo_root, deps.platform);
  }
  const now = deps.now();
  const done = tx(db, () => {
    const id = retiredId(db, cur.lane_id, now);
    const res = stmt(db, `UPDATE lanes SET lane_id = ?, status = 'abandoned', updated_at = ? WHERE lane_id = ? AND status IN ${LIVE}`).run(id, now, cur.lane_id);
    if (Number(res.changes) !== 1) return false;
    o.onRetired?.(db, cur.lane_id, id, now);
    return true;
  });
  if (!done) return { ok: false, reason: `Lane ${cur.lane_id} changed while it was being dropped.`, next: "align lane list --all" };
  return note === null ? { ok: true } : { ok: true, note };
}

// ---------------------------------------------------------------------------------------------------------------------
// Real adapters (D5)

const GIT_TIMEOUT_MS = 30_000;
/** git ls-files over a large repository stays far below this; anything above stops git and reports it. */
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/**
 * Variables that point git at a repository other than the folder it is run in (git rev-parse --local-env-vars, without
 * the configuration ones). Removed so a run from inside a git hook or another tool's environment acts on `cwd`.
 */
const GIT_LOCATION_ENV = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_IMPLICIT_WORK_TREE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE",
  "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_INDEX_VERSION",
]);

/**
 * Variables that add git configuration outside the configuration files (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and
 * its GIT_CONFIG_KEY_<n> and GIT_CONFIG_VALUE_<n> pairs) or name a program git starts (ssh, an external diff, a pager,
 * an editor, a password prompt, a proxy), plus GIT_EXEC_PATH, which replaces git's own sub-programs. Removed so a
 * value set by an agent's shell or a tool around Align cannot make git run something. GIT_CONFIG_GLOBAL,
 * GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM stay (v3/snapshot/git.ts drops GIT_CONFIG_GLOBAL): they only choose which
 * configuration files are read, and GIT_SAFE_CONFIG wins over every file for the settings that start programs.
 */
const GIT_PROGRAM_ENV = new Set([
  "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_EXTERNAL_DIFF", "GIT_EXEC_PATH", "GIT_PAGER", "PAGER",
  "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR",
]);
const GIT_CONFIG_PAIR = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;
/**
 * Keys a git hook or filter has no need for: the model provider keys Align itself may hold, and any variable named
 * like a key, token, secret or password. git runs no network command here, so nothing it does needs them.
 */
const SECRET_ENV = /^(ALIGN_OPENAI_API_KEY|OPENAI_API_KEY|ALIGN_ANTHROPIC_API_KEY|ANTHROPIC_API_KEY|ALIGN_PROVIDER_API_KEY|OPENROUTER_API_KEY)$|(^|_)(API_?KEY|ACCESS_?KEY|SECRET(_ACCESS)?(_KEY)?|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)$/i;

/**
 * The environment git runs with: the given one without GIT_LOCATION_ENV, GIT_PROGRAM_ENV, the GIT_CONFIG_KEY_<n> and
 * GIT_CONFIG_VALUE_<n> pairs and SECRET_ENV, GIT_TERMINAL_PROMPT=0 so git never asks, and LC_ALL=C so git's messages
 * are the English ones dropLane reads, whatever language the person's machine uses (the same setting as
 * v3/snapshot/git.ts). In the C locale gettext also ignores LANGUAGE.
 */
function gitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const up = k.toUpperCase();
    if (GIT_LOCATION_ENV.has(up) || GIT_PROGRAM_ENV.has(up) || GIT_CONFIG_PAIR.test(up) || SECRET_ENV.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

/**
 * Settings put in front of every git command (`git -c key=value ...`), which win over every configuration file. A
 * repository's own .git/config can be written by any agent working in it, and Align runs git outside any sandbox the
 * agent has, so git must not start programs that configuration names:
 *   - core.fsmonitor=false: no file-system monitor program (git status, worktree remove and add run one when set).
 *   - core.hooksPath=/dev/null: no hooks (worktree add runs post-checkout, merge runs post-merge, gc runs pre-auto-gc).
 *     This also skips the person's own hooks for Align's git commands; Git LFS installs post-checkout and post-merge
 *     hooks that only manage file locks, and its smudge filter, which fetches the files, still runs (see below).
 *   - gc.auto=0, maintenance.auto=false: no background housekeeping started by a lane command.
 *   - core.splitIndex, core.untrackedCache, core.safecrlf and advice.addEmbeddedRepo as v3/snapshot/git.ts sets them
 *     (the same list, copied because that file does not export it), so no extra index files are written.
 * Not covered: a filter driver (filter.<name>.smudge or .clean, chosen by .gitattributes) still runs when git writes
 * files, as for worktree add in createLane (PR 4); its name is not known in advance, so it cannot be turned off here.
 * Keeping the agent from writing .git/config is the sandbox's job. On Windows, /dev/null is read as a folder on the
 * current drive that does not normally exist, which also finds no hooks.
 */
const GIT_SAFE_CONFIG: readonly string[] = Object.freeze([
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
  "-c", "core.untrackedCache=false", "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false",
]);

/**
 * A GitRunner on an ExecPort: `git <GIT_SAFE_CONFIG> <args>` in `cwd`, argument vector only, no shell, 30 s limit. A run that did not
 * end with an exit status gets one: 124 when the time limit stopped it, 125 when its output passed the limit, 128 when
 * a signal ended it, each with a stderr line saying so. A cwd that is not a folder gives 126 and git not found 127
 * (platform/exec.ts). Exported so a test can run it on a fake ExecPort; nodeGit is the one callers use.
 */
export function gitRunnerOn(exec: ExecPort, env: () => NodeJS.ProcessEnv): GitRunner {
  return {
    async run(args, cwd) {
      const r = await exec("git", [...GIT_SAFE_CONFIG, ...args], { timeoutMs: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES, env: gitEnv(env()), cwd });
      if (r.code !== null) return { code: r.code, stdout: r.stdout, stderr: r.stderr };
      const [code, why] = r.timedOut
        ? [124, `git did not finish within ${GIT_TIMEOUT_MS / 1000} s and was stopped.`]
        : r.overflow
          ? [125, `git printed more than ${GIT_MAX_OUTPUT_BYTES / (1024 * 1024)} MB and was stopped.`]
          : [128, "git was ended by a signal."];
      const sep = r.stderr && !r.stderr.endsWith("\n") ? "\n" : "";
      return { code, stdout: r.stdout, stderr: `${r.stderr}${sep}${why}\n` };
    },
  };
}

/** The real GitRunner: realExec with this process's environment as it is at each call (see gitEnv). */
export const nodeGit: GitRunner = gitRunnerOn(realExec(process.env), () => process.env);

type ListenResult = "free" | "busy" | "absent";

/** Try to listen on host:port and close at once. "absent" when this machine has no such address (no IPv6 loopback). */
function listenProbe(port: number, host: string): Promise<ListenResult> {
  return new Promise((resolve) => {
    let server: net.Server;
    try {
      server = net.createServer();
    } catch {
      resolve("busy");
      return;
    }
    server.once("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT" ? "absent" : "busy");
    });
    try {
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve("free")));
    } catch {
      resolve("busy");
    }
  });
}

const CONNECT_PROBE_MS = 300;

/** True when something accepts a connection on host:port within CONNECT_PROBE_MS. Refused, absent or slow is false. */
function acceptsOn(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket;
    const finish = (v: boolean): void => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(v);
    };
    try {
      socket = net.connect({ port, host });
    } catch {
      finish(false);
      return;
    }
    socket.setTimeout(CONNECT_PROBE_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * The real PortProbe. A port is free when listening on 127.0.0.1 works, listening on ::1 works or this machine has no
 * ::1, and nothing accepts a connection on either address. The connect check is an addition to pr4.md: a program
 * listening on every address (0.0.0.0) does not stop a 127.0.0.1 listen on macOS or Windows, but it does accept the
 * connection. Nothing listens on a public address, so no firewall prompt appears. RESERVED_PORTS and anything that is
 * not a port number are never probed and are never free.
 */
export const nodePorts: PortProbe = {
  async free(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || RESERVED_PORTS.includes(port)) return false;
    if ((await listenProbe(port, "127.0.0.1")) !== "free") return false;
    if ((await listenProbe(port, "::1")) === "busy") return false;
    const [v4, v6] = await Promise.all([acceptsOn(port, "127.0.0.1"), acceptsOn(port, "::1")]);
    return !v4 && !v6;
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Verified lanes (PR 4, D37)

/**
 * Mark the active lanes of a workstream 'verified' (the Proof Gate's pass path, verify-gate.ts). A lane's workstream
 * is the one ingest gives a session working in its worktree: knownWorkstreamId(worktree_path, git_branch). A lane is
 * marked only when `evidence(lane)` answers 'verified': the caller passes verify-gate.ts laneEvidence, which this
 * module cannot import (verify-gate.ts imports this one), so D37 decides here too. A lane already 'verified', 'landed'
 * or 'abandoned' is left as it is. One conditional UPDATE per lane marked; no git, no file reads. Returns the lanes
 * marked.
 */
export function markVerified(db: Db, workstream_id: string, now: number, evidence: (lane: LaneRow) => string): LaneRow[] {
  if (typeof workstream_id !== "string" || !workstream_id || typeof evidence !== "function") return [];
  const at = Number.isFinite(now) ? Math.floor(now) : Date.now();
  const lanes = (stmt(db, `SELECT ${LANE_COLUMNS} FROM lanes WHERE status = 'active' ORDER BY created_at, lane_id`).all() as unknown as LaneRow[])
    .filter((l) => knownWorkstreamId(db, l.worktree_path, l.git_branch) === workstream_id);
  const marked: LaneRow[] = [];
  for (const lane of lanes) {
    if (evidence(lane) !== "verified") continue;
    const changed = Number(stmt(db, "UPDATE lanes SET status = 'verified', updated_at = MAX(updated_at, ?) WHERE lane_id = ? AND status = 'active'").run(at, lane.lane_id).changes);
    if (changed > 0) {
      const row = laneById(db, lane.lane_id);
      if (row) marked.push(row);
    }
  }
  return marked;
}

// ---------------------------------------------------------------------------------------------------------------------
// Create (PR 4 task 6)

/** At most this many lease globs in one lane (pr4.md section 6). */
export const LEASE_GLOBS_MAX = 32;
/** Tracked paths read from `git ls-files` when a new lane's leases are compared with live lanes' (pr4.md A6). */
export const LEASE_SAMPLE_MAX = 20_000;

/**
 * A refusal from createLane: `message` is plain sentences for the person, `next` the step that can work, when there
 * is one. createLane throws it; landLane and dropLane return { ok: false, reason, next } instead.
 */
export class LaneRefusal extends Error {
  readonly next: string | null;
  constructor(message: string, next: string | null = null) {
    super(message);
    this.name = "LaneRefusal";
    this.next = next;
  }
}

/** What createLane needs (pr4.md section 2.3; `base`, `leases` and `ports` may be left out). */
export interface CreateLaneInput {
  /** The lane name (LANE_NAME). */
  readonly name: string;
  /** A folder in the repository (any worktree of it): the lane is made from that repository's main checkout. */
  readonly cwd: string;
  /** The mission the lane works on; its missions row must exist. */
  readonly mission_id: string;
  /** A local branch to start from. Default: the branch the main checkout is on. */
  readonly base?: string | null;
  /** Lease globs relative to the repository root: at most LEASE_GLOBS_MAX, each one leaseGlobProblem accepts. */
  readonly leases?: readonly string[];
  /** Ports the person asked for (--ports a-b); default a block from the pool (allocatePorts). */
  readonly ports?: { start: number; end: number } | null;
}

/**
 * A branch name createLane accepts as a lane's base (--base, or the branch the main checkout is on): no leading "-" (it
 * would read as an option), no space or control character, none of ~ ^ : ? * [ \ and no "..", "@{", "//", leading or
 * trailing "/", trailing "." or ".lock" (the check-ref-format rules that matter here), at most 200 characters. git
 * allows more, but the name goes into commands Align tells the person to paste (landLane's switch and rebase steps), so
 * none of the characters a shell gives a meaning to (; | & $ ` ' " < > ( ) { } ! #) and no invisible or direction
 * character either. git then has to find it as a local branch.
 */
const BASE_NAME = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.$)(?!.*\.lock$)[^\u0000- \u007f-\u009f~^:?*[\\;|&$`'"<>(){}!#\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]{1,200}$/;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The main checkout of the repository holding `cwd` (D35): the folder whose `.git` folder is the repository's git
 * common dir (gitCommonDirFor, a realpath, so the root is resolved too). Refused outside git, for a bare repository
 * and for a submodule, whose common dir is not a checkout's `.git` folder.
 */
function mainCheckout(cwd: string, now: number): { root: string; common: string } {
  let common: string | null = null;
  try {
    common = gitCommonDirFor(cwd, now);
  } catch {
    common = null;
  }
  if (!common) throw new LaneRefusal(`${oneLine(cwd)} is not inside a git repository, so there is nothing to make a lane of.`, "Run align lane create inside the repository the lane is for.");
  const root = path.dirname(common);
  let same = false;
  try {
    const own = path.basename(common) === ".git" ? gitDirFor(root) : null;
    same = own !== null && fs.realpathSync.native(own) === common;
  } catch {
    same = false;
  }
  if (!same) {
    throw new LaneRefusal(
      `The repository at ${oneLine(common)} has no main checkout (it is a bare repository or a submodule), so Align cannot make a lane of it.`,
      "Run align lane create in a repository with a working checkout.",
    );
  }
  return { root, common };
}

/** Whether `folder` is in the repository whose realpath git common dir is `common` (null folder: no). */
function sameRepository(folder: string | null, common: string, now: number): boolean {
  if (typeof folder !== "string" || !folder) return false;
  try {
    return gitCommonDirFor(folder, now) === common;
  } catch {
    return false;
  }
}

/** The lease globs as stored: trimmed, a leading "./" dropped, duplicates dropped, each checked (leaseGlobProblem). */
function leaseList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new LaneRefusal("Lease patterns must be given as a list.");
  if (raw.length > LEASE_GLOBS_MAX) throw new LaneRefusal(`A lane can lease at most ${LEASE_GLOBS_MAX} patterns (${raw.length} were given).`, "Lease fewer, wider patterns, such as a folder with /** after it.");
  const out: string[] = [];
  for (const g0 of raw) {
    if (typeof g0 !== "string") throw new LaneRefusal("A lease pattern must be text.");
    let g = g0.trim();
    while (g.startsWith("./")) g = g.slice(2);
    const problem = leaseGlobProblem(g);
    if (problem) throw new LaneRefusal(`${problem} The pattern was \`${oneLine(g0, 80)}\`.`, "Give lease patterns relative to the repository root, such as src/relay/**.");
    if (!out.includes(g)) out.push(g);
  }
  return out;
}

/** The base branch and its commit: the one asked for, else the branch the main checkout `repo` is on. */
async function baseOf(git: GitRunner, repo: string, asked: string | null | undefined): Promise<{ name: string; sha: string }> {
  let name: string;
  if (asked !== undefined && asked !== null && asked !== "") {
    if (typeof asked !== "string" || !BASE_NAME.test(asked)) {
      throw new LaneRefusal(
        `\`${oneLine(String(asked), 80)}\` is not a branch name Align can start a lane from. The name goes into commands you may paste into a shell, so it can hold no space and none of ; | & $ \` ' " < > ( ) { } ! # ~ ^ : ? * [ \\.`,
        "Name a local branch with --base, for example --base main.",
      );
    }
    name = asked;
  } else {
    const r = await runGit(git, ["rev-parse", "--abbrev-ref", "HEAD"], repo);
    const cur = r.stdout.trim();
    if (r.code !== 0) throw new LaneRefusal(`git could not tell which branch the main checkout ${oneLine(repo)} is on: ${gitReason(r)}`, "Make a first commit there, or name a base branch with --base.");
    if (cur === "" || cur === "HEAD") throw new LaneRefusal(`The main checkout ${oneLine(repo)} is not on a branch (its HEAD is detached), so the lane has no base branch.`, "Name one with --base, for example --base main.");
    if (!BASE_NAME.test(cur)) throw new LaneRefusal(`The main checkout is on \`${oneLine(cur, 80)}\`, which Align cannot use as a lane's base branch.`, "Name another local branch with --base.");
    name = cur;
  }
  const v = await runGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`], repo);
  const sha = v.stdout.trim();
  if (v.code !== 0 || !COMMIT_SHA.test(sha)) {
    throw new LaneRefusal(`There is no local branch ${oneLine(name, 200)} with a commit in ${oneLine(repo)} to start the lane from.`, "Name a local branch with --base, or make a first commit on it.");
  }
  return { name, sha };
}

/**
 * The refusal for a lane name whose branch lane/<name> is already there, kept by an earlier drop (or made by hand).
 * Align never renames or deletes it: the person decides, with the commands given.
 */
function branchTaken(name: string, repo: string, platform: NodeJS.Platform): LaneRefusal {
  const branch = `lane/${name}`;
  const qr = shellWord(repo, platform);
  const ps = powershellNote(platform, [repo, qr]);
  const how = qr
    ? `rename the old branch with git -C ${qr} branch -m ${branch} ${branch}-old${ps}, or delete it with git -C ${qr} branch -D ${branch}${ps} if its work is no longer needed`
    : `rename or delete the old branch with git branch, run in ${oneLine(repo)}`;
  return new LaneRefusal(
    `A branch named ${branch} already exists in ${oneLine(repo)} (a dropped lane keeps its branch), so a new lane cannot be named ${name}. Align does not rename or delete branches on its own.`,
    `Choose another lane name, or ${how}, then run align lane create ${name} again.`,
  );
}

/** A live lane of the repository at `root` (compare form) that leases anything, as liveLanes reads it. */
function leasingLanes(db: Db, platform: NodeJS.Platform, root: string | null): LiveLane[] {
  return root === null ? [] : liveLanes(db, platform).filter((l) => l.root === root && l.globs.length > 0);
}

/** A key that changes whenever the set of leasing lanes or any of their leases changes. */
const leasingKey = (lanes: readonly LiveLane[]): string => lanes.map((l) => `${l.row.lane_id}\0${l.row.updated_at}\0${l.row.leased_globs_json}`).join("\n");

/**
 * The tracked files createLane compares leases on: the first LEASE_SAMPLE_MAX paths `git ls-files -z` lists in the main
 * checkout. Read only when the new lane leases something and another live lane of the repository does too. A git
 * failure refuses the create: the leases could not be compared.
 */
async function leaseSample(git: GitRunner, repo: string, other: string): Promise<string[]> {
  const r = await runGit(git, ["ls-files", "-z"], repo);
  // A list longer than the runner's output limit (125) still starts with the paths the sample needs; its cut-off last
  // entry is dropped.
  const cut = r.code === 125 && r.stdout.includes("\0");
  if (r.code !== 0 && !cut) {
    throw new LaneRefusal(`Align could not list the repository's files to compare the new leases with lane ${other}'s: ${gitReason(r)}`, "Run align lane create again; if it keeps failing, create the lane without --leases.");
  }
  const out = cut ? r.stdout.slice(0, r.stdout.lastIndexOf("\0") + 1) : r.stdout;
  const paths: string[] = [];
  for (let start = 0; paths.length < LEASE_SAMPLE_MAX && start < out.length;) {
    const end = out.indexOf("\0", start);
    const p = end < 0 ? out.slice(start) : out.slice(start, end);
    if (p) paths.push(p);
    if (end < 0) break;
    start = end + 1;
  }
  return paths;
}

/**
 * The first path that one of the new lane's globs and a live lane's glob both cover (leaseMatches, the hook's own
 * matcher, with the same case folding), or null. Checked on the tracked-file sample plus every glob that is a plain
 * path (no pattern character) on either side, so "package.json" against "*.json" is seen even when the file is not
 * tracked yet. Exact intersection of two globs is not computed (pr4.md A6): two globs that only meet on files not in
 * the sample are not refused.
 */
function leaseClash(lanes: readonly LiveLane[], platform: NodeJS.Platform, globs: readonly string[], sample: readonly string[]): { lane: LaneRow; glob: string; path: string } | null {
  if (!lanes.length || !globs.length) return null;
  const style = styleOf(platform);
  const prep = (g: string): string => {
    const slashed = style.win ? g.replace(/\\/g, "/") : g;
    return style.fold ? slashed.toLowerCase() : slashed;
  };
  const mine = globs.map((g) => ({ raw: g, glob: leaseGlob(prep(g), "new lane") }));
  const literal = (g: string): boolean => !GLOB_SPECIAL.test(g);
  const probes = [...sample, ...globs.filter(literal), ...lanes.flatMap((l) => l.globs.map((g) => g.glob).filter(literal))];
  for (const p of probes) {
    const rel = prep(p);
    const hit = mine.find((m) => leaseMatches(rel, m.glob));
    if (!hit) continue;
    const lane = lanes.find((l) => l.globs.some((g) => leaseMatches(rel, g)));
    if (lane) return { lane: lane.row, glob: hit.raw, path: p };
  }
  return null;
}

function clashRefusal(c: { lane: LaneRow; glob: string; path: string }): LaneRefusal {
  return new LaneRefusal(
    `The lease \`${oneLine(c.glob, 200)}\` overlaps lane ${c.lane.lane_id}'s leases: both cover \`${oneLine(c.path)}\`. Two lanes never lease the same file.`,
    `Lease files lane ${c.lane.lane_id} does not, or land or drop that lane first.`,
  );
}

/**
 * Undo a worktree createLane made but could not record: `git worktree remove` (never --force: nothing should be in it
 * yet, and anything that is was put there by someone else), then the new branch with `git branch -D`, only while it
 * still points at the base commit, so no work can be lost. Returns a sentence about what is left, or null.
 */
async function undoCreate(git: GitRunner, repo: string, wt: string, branch: string, baseSha: string): Promise<string | null> {
  const rm = await runGit(git, ["worktree", "remove", wt], repo);
  if (rm.code !== 0 && present(wt)) return `The new lane folder ${oneLine(wt)} and its branch ${branch} are still there (${gitReason(rm)}).`;
  const at = await runGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo);
  if (at.code !== 0) return null;
  if (at.stdout.trim() !== baseSha) return `The branch ${branch} is still there.`;
  const del = await runGit(git, ["branch", "-D", branch], repo);
  return del.code === 0 ? null : `The branch ${branch} is still there (${gitReason(del)}).`;
}

/**
 * Create lane `o.name` (PR 4 task 6): a worktree of the repository holding `o.cwd`, made from its main checkout, on a
 * new branch lane/<name> from `o.base` (default the main checkout's branch), at worktreeFor(<main checkout>, name),
 * with a block of ports and the given leases. In order, before anything is made:
 *   - the name (LANE_NAME), the mission row, the leases (at most LEASE_GLOBS_MAX, each through leaseGlobProblem);
 *   - ln_<name> must not exist (a live lane of that name; landed and dropped lanes have retired ids);
 *   - repo_root is the main checkout from gitCommonDirFor (D35, a realpath); the lane folder must not exist;
 *   - the base must be a local branch with a commit, and lane/<name> must not exist yet (branchTaken: an earlier drop
 *     keeps it; Align never renames or deletes it);
 *   - no new glob may cover a file a live lane of the repository leases (leaseClash on the first LEASE_SAMPLE_MAX paths
 *     of `git ls-files`, with the hook's own matcher, so create and the hook agree);
 *   - ports: allocatePorts (the pool or ALIGN_LANE_PORTS, or `o.ports`; never a block holding 3100).
 * Then `git worktree add -b lane/<name> <path> refs/heads/<base>` runs through deps.git, outside any transaction (D24),
 * and the row is inserted in one tx() that checks the name, the ports (blockTaken) and the leases again, because
 * another create may have run meanwhile. If that insert fails, the worktree just made is removed (undoCreate). Throws
 * LaneRefusal with plain sentences and a next step; returns the new row ('active', no owner yet: claimLaneOwner sets
 * it when a session starts in the lane).
 */
export async function createLane(db: Db, deps: LaneDeps, o: CreateLaneInput): Promise<LaneRow> {
  if (!o || typeof o !== "object") throw new LaneRefusal("No lane to create was given.");
  const name = o.name;
  if (typeof name !== "string" || !LANE_NAME.test(name)) {
    throw new LaneRefusal("A lane name uses lowercase letters, digits and hyphens, starts with a letter or digit, and has at most 40 characters.", "For example: align lane create relay-a");
  }
  const id = `ln_${name}`;
  const mission = typeof o.mission_id === "string"
    ? stmt(db, "SELECT mission_id, repo_root FROM missions WHERE mission_id = ?").get(o.mission_id) as { mission_id: string; repo_root: string | null } | undefined
    : undefined;
  if (!mission) {
    throw new LaneRefusal(`Mission ${oneLine(String(o.mission_id ?? ""), 80)} was not found, so the lane would have no mission to work on.`, "align mission list");
  }
  const globs = leaseList(o.leases);
  const held = laneById(db, id);
  if (held) {
    throw new LaneRefusal(
      isLive(held.status) ? `Lane ${id} already exists (${held.status}), so another lane cannot use the name ${name}.` : `A lane row ${id} already exists, so another lane cannot use the name ${name}.`,
      "Choose another name, or land or drop that lane first (align lane list shows it).",
    );
  }
  if (typeof o.cwd !== "string" || o.cwd === "" || o.cwd.includes("\0")) throw new LaneRefusal("Align needs a folder inside the repository to make a lane from.");
  const main = mainCheckout(o.cwd, deps.now());
  const repo = main.root;
  // A lane's sessions are filed under its mission (resolveMission), and that mission's locks follow them (D35). A lane of
  // a mission of another repository would take this repository's work out from under its own missions' locks.
  if (!sameRepository(mission.repo_root, main.common, deps.now())) {
    throw new LaneRefusal(
      `Mission ${mission.mission_id} is not a mission of the repository at ${oneLine(main.root)}, so a lane of it cannot be made here.`,
      "Leave --mission out to use this repository's own mission, or run align lane create inside that mission's repository.",
    );
  }
  const wt = worktreeFor(repo, name);
  if (present(wt)) {
    throw new LaneRefusal(`The folder ${oneLine(wt)} already exists, so the lane cannot be made there.`, `Move or delete that folder yourself if it is not needed, or choose another lane name.`);
  }
  const base = await baseOf(deps.git, repo, o.base);
  const branch = `lane/${name}`;
  const has = await runGit(deps.git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo);
  if (has.code === 0) throw branchTaken(name, repo, deps.platform);

  // Leases: compared outside the transaction (git ls-files), and again inside it when the leasing lanes changed.
  const root = compareForm(repo, styleOf(deps.platform));
  let sample: string[] | null = null;
  let sampledKey = "";
  if (globs.length) {
    const others = leasingLanes(db, deps.platform, root);
    if (others.length) {
      sample = await leaseSample(deps.git, repo, others[0].row.lane_id);
      const now = leasingLanes(db, deps.platform, root);
      const clash = leaseClash(now, deps.platform, globs, sample);
      if (clash) throw clashRefusal(clash);
      sampledKey = leasingKey(now);
    }
  }

  let ports: { start: number; end: number };
  try {
    ports = await allocatePorts(db, deps, o.ports ?? undefined);
  } catch (err) {
    throw new LaneRefusal(errText(err), o.ports ? "Ask for other ports with --ports, or leave --ports out." : null);
  }

  const add = await runGit(deps.git, ["worktree", "add", "-b", branch, wt, `refs/heads/${base.name}`], repo);
  if (add.code !== 0) {
    if (/already exists/i.test(add.stderr) && add.stderr.includes(branch)) throw branchTaken(name, repo, deps.platform);
    if (add.code === 127) throw new LaneRefusal("git was not found on this computer, so the lane was not made.", "Install git, or put it on PATH, then run align lane create again.");
    throw new LaneRefusal(`git could not make the lane folder ${oneLine(wt)}: ${gitReason(add)}`, "Fix what git reports, then run align lane create again.");
  }

  const now = deps.now();
  try {
    return tx(db, () => {
      if (laneById(db, id)) throw new LaneRefusal(`Lane ${id} was created by another command at the same time.`, "align lane list");
      const holder = blockTaken(db, ports.start, ports.end);
      if (holder) throw new LaneRefusal(`Ports ${ports.start}-${ports.end} were given to lane ${holder.lane_id} while this lane was being made.`, "Run align lane create again.");
      if (globs.length) {
        const lanes = leasingLanes(db, deps.platform, root);
        if (lanes.length && sample === null) throw new LaneRefusal(`Lane ${lanes[0].row.lane_id} took leases in this repository while this lane was being made.`, "Run align lane create again.");
        if (sample !== null && leasingKey(lanes) !== sampledKey) {
          const clash = leaseClash(lanes, deps.platform, globs, sample);
          if (clash) throw clashRefusal(clash);
        }
      }
      stmt(db, `INSERT INTO lanes (${LANE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'active', ?, ?)`)
        .run(id, o.mission_id, repo, wt, branch, base.name, ports.start, ports.end, JSON.stringify(globs), now, now);
      const row = laneById(db, id);
      if (!row) throw new Error("the new row could not be read back");
      return row;
    });
  } catch (err) {
    const why = err instanceof LaneRefusal ? err : new LaneRefusal(`Align could not record lane ${id}: ${errText(err)}.`, "Run align lane create again.");
    const left = await undoCreate(deps.git, repo, wt, branch, base.sha);
    throw left ? new LaneRefusal(`${why.message} ${left}`, why.next) : why;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Land (PR 4 task 6)

/** What landLane needs besides the lane. */
export interface LandLaneOptions {
  /**
   * Land without verified evidence (`align lane land --unverified`). The CLI asks for the person's signed confirmation
   * (cli_override, D34) before it passes true.
   */
  readonly allowUnverified: boolean;
  /**
   * Checks the person's proof behind the mission's check command (laneEvidence). Default: align-d's guard verifier when
   * this process set one, else the approval key of this ledger's home (dbProofVerifier).
   */
  readonly verifier?: ProofVerifier;
  /** Called inside the transaction that retires the lane id (RetiredHook). */
  readonly onRetired?: RetiredHook;
  /**
   * The commit of lane/<name> the person approved landing (laneTip, read before the approval window, D34). When the key
   * is given, the branch must still point at exactly that commit when the merge runs, and that commit (not whatever the
   * branch holds then) is what is merged; null (the tip could not be read before the window) refuses at that step.
   */
  readonly tip?: string | null;
}

/**
 * Called by landLane and dropLane inside the transaction that renames a lane to its retired id, after the rename,
 * so rows of other tables that name the lane can follow it in the same transaction (lane-cli passes dispatch.ts
 * relinkRetiredLane, the writer of dispatches.lane_id). It must not await (D24); if it throws, the retirement is
 * rolled back.
 */
export type RetiredHook = (db: Db, old_lane_id: string, retired_lane_id: string, now: number) => void;

/**
 * What createLane, landLane and dropLane return. `merged` (landLane only): the refusal came after the fast-forward
 * already moved the base branch (the folder could not be removed, or the row changed while landing), so the landing
 * happened and the approvals the person gave for it were used (lane-cli.ts keeps them bound).
 */
export type LaneResult = { ok: true; note?: string } | { ok: false; reason: string; next: string; merged?: true };

/** The largest .align/verify.json landLane reads from the base branch (the size loadRepoVerify allows). */
const BASE_VERIFY_MAX_BYTES = 4096;

/**
 * The check command `.align/verify.json` holds on branch `base` ({ "verify": "<cmd>" }, trimmed), or null when there
 * is none or it cannot be read. Read with `git cat-file blob refs/heads/<base>:.align/verify.json`, not `git show`:
 * cat-file prints the stored bytes and never runs a textconv program a repository's configuration could name. A
 * symlink in the tree is not followed (its blob is the link text, which is not JSON).
 */
async function baseVerify(git: GitRunner, repo: string, base: string): Promise<string | null> {
  if (!BASE_NAME.test(base)) return null;
  const r = await runGit(git, ["cat-file", "blob", `refs/heads/${base}:.align/verify.json`], repo);
  if (r.code !== 0 || Buffer.byteLength(r.stdout, "utf8") > BASE_VERIFY_MAX_BYTES) return null;
  try {
    const v: unknown = JSON.parse(r.stdout.replace(/^\ufeff/, ""));
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const cmd = (v as { verify?: unknown }).verify;
    return typeof cmd === "string" && cmd.trim() ? cmd.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Before a landing: when the lane's mission has no check command, the one .align/verify.json names on the lane's base
 * branch becomes it (repo_file, D37), as for a lane made now. The file may have been committed after this one was made.
 */
export async function adoptBaseVerify(db: Db, deps: Pick<LaneDeps, "git" | "now">, lane: Pick<LaneRow, "mission_id" | "repo_root" | "base_branch">): Promise<void> {
  if (!stmt(db, "SELECT 1 FROM missions WHERE mission_id = ? AND TRIM(COALESCE(verify_cmd, '')) = ''").get(lane.mission_id)) return;
  const file = await baseVerify(deps.git, lane.repo_root, lane.base_branch);
  if (file) (await import("./verify-gate.ts")).setVerifyCmd(db, lane.mission_id, file, "repo_file", null, deps.now());
}

/** Lane branch history entries (reflog subjects) that rewrite the branch or bring in work no check ran on. */
// "commit (merge):" ends in ")" then ":", where \b never matches, so the word boundary goes only after the word forms.
const REWRITE_SUBJECT = /^(?:(?:rebase|merge|pull|reset|cherry-pick|revert|am)\b|commit \((?:merge|cherry-pick)\)|branch: Reset\b)/;
/** How many of the branch's newest history entries branchRewrittenSince reads. */
const REFLOG_SCANNED = 500;

/**
 * What rewrote the lane's branch after `since` (ms; the start of the passing check), as git's own history of the branch
 * (`git log -g`, the reflog) records it: the subject of the newest rebase, merge, pull, reset, cherry-pick, revert, am or
 * forced move, or an entry with no subject. Null when none did. Commits made on the branch (`commit:`, `commit
 * (amend):`) record the tree that was there and do not count. The reflog has whole seconds, so an entry in the same
 * second as `since` counts (fail closed). A history git cannot read (or a pass with no start) refuses too: Align cannot
 * tell then. A repository with the reflog turned off (core.logAllRefUpdates false) records nothing to read.
 */
async function branchRewrittenSince(git: GitRunner, repo: string, branch: string, since: number | null): Promise<string | null> {
  if (since === null || !Number.isFinite(since)) return "Align could not tell when the check passed";
  const r = await runGit(git, ["log", "-g", "--date=unix", "--format=%gd%x09%gs", "-n", String(REFLOG_SCANNED), `refs/heads/${branch}`], repo);
  if (r.code !== 0) return `git could not read the branch's history: ${gitReason(r)}`;
  for (const line of r.stdout.split("\n")) {
    const m = /@\{(\d+)\}\t(.*)$/.exec(line);
    if (!m) continue;
    if (Number(m[1]) * 1000 + 999 < since) break; // newest first: everything from here on is older than the check
    const subject = m[2].trim();
    if (subject === "" || REWRITE_SUBJECT.test(subject)) return subject === "" ? "an unnamed change" : `git: ${oneLine(subject, 120)}`;
  }
  return null;
}

/**
 * A lane's evidence as the CLI reads it (D37): verify-gate.ts laneEvidenceDetail with, for a check command from the
 * repository file, the base branch's .align/verify.json (baseVerify, one `git show`), which only the CLI can read.
 * The stored lanes.status is what the Proof Gate's pass path last marked; this is the evidence now, after any later
 * edit, tree change or failing run. `verifier` defaults to align-d's guard verifier, else the ledger home's.
 */
export async function laneEvidenceNow(db: Db, deps: LaneDeps, lane: LaneRow, verifier?: ProofVerifier): Promise<{ evidence: LaneEvidence; passStart: number | null }> {
  const m = stmt(db, "SELECT verify_cmd_set_by FROM missions WHERE mission_id = ?").get(lane.mission_id) as { verify_cmd_set_by: string | null } | undefined;
  const gate = await import("./verify-gate.ts");
  let v = verifier;
  if (!v) {
    const guard = await import("./mission-guard.ts");
    v = guard.configuredGuardVerifier() ?? (await import("./modes.ts")).dbProofVerifier(db);
  }
  const base_verify = m?.verify_cmd_set_by === "repo_file" ? await baseVerify(deps.git, lane.repo_root, lane.base_branch) : null;
  return gate.laneEvidenceDetail(db, lane, v, { now: deps.now(), base_verify });
}

/**
 * Set a live lane's stored status to what its evidence says now (laneEvidenceNow, read by `align lane list` and
 * `align lane land --all`): 'verified' when `verified`, else 'active'. markVerified only ever moves a lane to
 * 'verified', so without this a code edit, a tree change or a failing run after the pass leaves a stale 'verified'.
 * A landed or dropped lane is left as it is. True when the row changed.
 */
export function syncLaneStatus(db: Db, lane_id: string, verified: boolean, now: number): boolean {
  if (!lane_id) return false;
  const next = verified ? "verified" : "active";
  return Number(stmt(db, "UPDATE lanes SET status = ?, updated_at = MAX(updated_at, ?) WHERE lane_id = ? AND status IN ('active','verified') AND status <> ?")
    .run(next, Math.floor(now), lane_id, next).changes) > 0;
}

/** The calls Align missed of a lane's sessions (engine/missed.ts), when the last of them came after `since`; else 0. */
function missedSince(db: Db, lane: LaneRow, since: number | null): number {
  const ws = knownWorkstreamId(db, lane.worktree_path, lane.git_branch);
  return Number((stmt(db, "SELECT SUM(missed_calls) AS n FROM sessions WHERE workstream_id = ? AND missed_calls > 0 AND missed_to > ?").get(ws, since ?? 0) as { n: number | null }).n ?? 0);
}

/**
 * Why a lane may not land on its evidence (D37), or null when laneEvidence says 'verified'. For a check command from the
 * repository file, the base branch's .align/verify.json is read here (baseVerify) and passed to laneEvidence: hooks run
 * no git, so only this read can verify such a lane.
 */
async function evidenceRefusal(db: Db, deps: LaneDeps, lane: LaneRow, name: string, verifier: ProofVerifier | undefined): Promise<{ ok: false; reason: string; next: string } | null> {
  await adoptBaseVerify(db, deps, lane);
  const m = stmt(db, "SELECT verify_cmd, verify_cmd_set_by FROM missions WHERE mission_id = ?").get(lane.mission_id) as { verify_cmd: string | null; verify_cmd_set_by: string | null } | undefined;
  const cmd = typeof m?.verify_cmd === "string" ? m.verify_cmd.trim() : "";
  const anyway = `land it anyway with align lane land ${name} --unverified (this asks for your approval key)`;
  const setIt = `align mission check ${lane.mission_id}`;
  if (!cmd) {
    return {
      ok: false, reason: `Lane ${lane.lane_id}'s mission has no check command, so Align cannot tell whether its work passes.`,
      next: `Set one with ${setIt} "<command>", for example "npm test", and land the lane once that command passed there, or ${anyway}.`,
    };
  }
  const shown = oneLine(cmd, 200);
  const detail = await laneEvidenceNow(db, deps, lane, verifier);
  const ev = detail.evidence;
  switch (ev) {
    case "verified": {
      // The check passed on the tree as it was then. A rebase, merge, reset or cherry-pick of the lane's branch since
      // then (by an agent in another folder, or in a terminal Align does not watch) made a tree no check ran on.
      const moved = await branchRewrittenSince(deps.git, lane.repo_root, lane.git_branch, detail.passStart);
      const lost = moved === null ? missedSince(db, lane, detail.passStart) : 0;
      if (lost) {
        return {
          ok: false,
          reason: `Align missed ${lost} tool call${lost === 1 ? "" : "s"} of the sessions in lane ${lane.lane_id}, at least one of them after \`${shown}\` last passed. An edit or a failed check can be among them, so the lane was not landed.`,
          next: `Run \`${shown}\` in the lane again, then run align lane land ${name} again, or ${anyway}.`,
        };
      }
      if (moved === null) return null;
      return {
        ok: false,
        reason: `The branch ${oneLine(lane.git_branch, 200)} changed after \`${shown}\` last passed in lane ${lane.lane_id} (${moved}), so the check says nothing about the tree that would land, and the lane was not landed.`,
        next: `Run \`${shown}\` in the lane again, then run align lane land ${name} again, or ${anyway}.`,
      };
    }
    case "failing":
      return { ok: false, reason: `The newest run of \`${shown}\` in lane ${lane.lane_id} failed, so the lane was not landed.`, next: `Fix it in the lane and run \`${shown}\` there until it passes, then run align lane land ${name} again.` };
    case "unverified":
      return { ok: false, reason: `No run of \`${shown}\` passed in lane ${lane.lane_id} after its last edit, so the lane was not landed.`, next: `Run \`${shown}\` in the lane, then run align lane land ${name} again, or ${anyway}.` };
    case "checked_by_agent_command": {
      const why = m?.verify_cmd_set_by === "repo_file"
        ? `the check command came from the repository file and does not match the one in .align/verify.json on ${oneLine(lane.base_branch, 200)}`
        : "an agent chose that check command";
      return { ok: false, reason: `\`${shown}\` passed in lane ${lane.lane_id}, but ${why}, so the lane was not landed.`, next: `Set the mission's check command yourself with ${setIt} "<command>", or ${anyway}.` };
    }
    default: {
      const never: never = ev;
      return { ok: false, reason: `Align could not read lane ${lane.lane_id}'s evidence (${String(never)}).`, next: anyway };
    }
  }
}

/**
 * What to do after `git worktree remove` refused a landed lane's folder (the fast-forward is already done). Never
 * --force: a folder that holds something new (a file made after the status check, checked-out submodules) is the
 * person's to look at. The other refusals take dropNext's steps, which end in landing again instead of dropping.
 */
function landRemoveNext(r: { code: number; stderr: string }, name: string, wt: string, repo: string, platform: NodeJS.Platform): string {
  const again = `align lane land ${name} again`;
  if (/modified or untracked files/i.test(r.stderr)) return `Something was added to ${oneLine(wt)} after Align checked it; commit or remove it, then run ${again}.`;
  if (/containing submodules/i.test(r.stderr)) return `The lane folder ${oneLine(wt)} holds checked-out submodules; check that nothing in them is still needed, delete that folder yourself, then run ${again}.`;
  return dropNext(r, name, wt, repo, false, platform).replace(/align lane drop [a-z0-9-]+ again/g, again);
}

/** The commit a lane's branch is on and how many commits it has that its base branch does not (laneTip). */
export interface LaneTip {
  readonly sha: string;
  /** Commits on lane/<name> not on its base branch; null when git could not count them. */
  readonly ahead: number | null;
}

/**
 * The commit lane/<name> points at now, read in the main checkout, and its commit count over the base branch: what an
 * approval to land the lane covers (lane-cli shows it in the window, binds it in the confirmation's sha256 and passes
 * it to landLane as `tip`). Null when git cannot read the branch.
 */
export async function laneTip(deps: Pick<LaneDeps, "git">, lane: Pick<LaneRow, "repo_root" | "git_branch" | "base_branch">): Promise<LaneTip | null> {
  if (!lane || typeof lane.repo_root !== "string" || !present(lane.repo_root)) return null;
  const at = await runGit(deps.git, ["rev-parse", "--verify", "--quiet", `refs/heads/${lane.git_branch}^{commit}`], lane.repo_root);
  const sha = at.stdout.trim();
  if (at.code !== 0 || !COMMIT_SHA.test(sha)) return null;
  let ahead: number | null = null;
  if (typeof lane.base_branch === "string" && BASE_NAME.test(lane.base_branch)) {
    const n = await runGit(deps.git, ["rev-list", "--count", `refs/heads/${lane.base_branch}..${sha}`], lane.repo_root);
    const v = Number(n.stdout.trim());
    if (n.code === 0 && Number.isSafeInteger(v) && v >= 0) ahead = v;
  }
  return { sha, ahead };
}

/**
 * Land a live lane (PR 4 task 6): fast-forward its base branch in the main checkout to lane/<name>, then remove the
 * lane folder and branch. In order, refusing with { ok: false, reason, next } at the first problem:
 *   - the row is read again by lane_id and must be live; the repository folder must be there;
 *   - unless `o.allowUnverified`, laneEvidence must say 'verified' (D37; evidenceRefusal reads the base branch's
 *     .align/verify.json for a repository-file command);
 *   - when the lane folder is there: it must be on lane/<name>, and `git status --porcelain` must be empty (nothing
 *     uncommitted or untracked); a folder already gone is landed from its branch;
 *   - the main checkout must be on base_branch;
 *   - with `o.tip` (the commit the person approved), lane/<name> must still point at exactly that commit;
 *   - `git merge --ff-only refs/heads/lane/<name>` (or that commit); when the base moved on, the rebase command is given and nothing is
 *     rebased (Align never rebases on its own);
 *   - `git worktree remove <folder>` without --force (when it fails, the fast-forward stays done, and landing again
 *     only removes the folder); a folder already gone only loses git's record of it, best effort, as dropLane does;
 *   - `git branch -d lane/<name>`; when git keeps the branch, the lane still lands and the result's note says so.
 * Then the row becomes 'landed' under a retired id (retiredId), so the name, the folder and the ports are free. Git
 * runs before and outside the transaction (D24).
 */
export async function landLane(db: Db, deps: LaneDeps, lane: LaneRow, o: LandLaneOptions): Promise<LaneResult> {
  const cur = laneById(db, lane.lane_id);
  const name = laneName(lane.lane_id);
  if (!cur) return { ok: false, reason: `Lane ${lane.lane_id} was not found; it may have been landed or dropped already, so there is nothing to land.`, next: "align lane list --all" };
  if (!isLive(cur.status)) {
    return { ok: false, reason: `Lane ${cur.lane_id} was already ${cur.status === "landed" ? "landed" : "dropped"}, so there is nothing to land.`, next: "align lane list --all" };
  }
  const wt = cur.worktree_path;
  const repo = cur.repo_root;
  const wtText = oneLine(wt);
  const repoText = oneLine(repo);
  const qw = shellWord(wt, deps.platform);
  const qr = shellWord(repo, deps.platform);
  const branch = cur.git_branch;
  const base = cur.base_branch;
  // The base branch goes into pasted commands quoted like the folders: a name createLane refused (BASE_NAME) cannot be
  // stored now, but a row from before that rule, or one written by hand, is still quoted (or left out) here.
  const qb = shellWord(base, deps.platform);
  const ps = powershellNote(deps.platform, [wt, qw], [repo, qr], [base, qb]);
  const again = `align lane land ${name}`;
  if (!present(repo)) return { ok: false, reason: `The repository folder ${repoText} is gone or was moved, so the lane cannot be landed there.`, next: `Move the repository back, then run ${again} again.` };
  if (o?.allowUnverified !== true) {
    const refused = await evidenceRefusal(db, deps, cur, name, o?.verifier);
    if (refused) return refused;
  }

  const wtThere = present(wt);
  if (wtThere) {
    const head = await runGit(deps.git, ["rev-parse", "--abbrev-ref", "HEAD"], wt);
    if (head.code !== 0) return { ok: false, reason: `git could not read the lane folder ${wtText}: ${gitReason(head)}`, next: `Check the lane folder with git worktree list, then run ${again} again.` };
    const on = head.stdout.trim();
    if (on !== branch) {
      return {
        ok: false,
        reason: `The lane folder ${wtText} is on ${on === "HEAD" ? "no branch (a detached HEAD)" : oneLine(on, 200)}, not on its branch ${branch}, so the lane was not landed.`,
        next: qw ? `Switch it back with git -C ${qw} switch ${branch}${ps}, then run ${again} again.` : `Switch the lane folder back to ${branch}, then run ${again} again.`,
      };
    }
    const st = await runGit(deps.git, ["status", "--porcelain"], wt);
    if (st.code !== 0) return { ok: false, reason: `git could not read the lane folder ${wtText}: ${gitReason(st)}`, next: `Check the lane folder, then run ${again} again.` };
    const changed = st.stdout.split("\n").filter((l) => l.trim() !== "").length;
    if (changed > 0) {
      return {
        ok: false,
        reason: `Lane ${cur.lane_id} has ${changed === 1 ? "1 file" : `${changed} files`} with changes that are not committed, so it was not landed.`,
        next: `Commit them in ${wtText} (or remove them), then run ${again} again.`,
      };
    }
  }

  const mainHead = await runGit(deps.git, ["rev-parse", "--abbrev-ref", "HEAD"], repo);
  if (mainHead.code !== 0) return { ok: false, reason: `git could not tell which branch the main checkout ${repoText} is on: ${gitReason(mainHead)}`, next: `Check the main checkout, then run ${again} again.` };
  const mainOn = mainHead.stdout.trim();
  if (mainOn !== base) {
    return {
      ok: false,
      reason: `The main checkout ${repoText} is on ${mainOn === "HEAD" ? "no branch (a detached HEAD)" : oneLine(mainOn, 200)}, not on ${oneLine(base, 200)}, the branch lane ${cur.lane_id} started from, so it was not landed.`,
      next: qr && qb ? `Switch it with git -C ${qr} switch ${qb}${ps}, then run ${again} again.` : `Switch the main checkout to ${oneLine(base, 200)}, then run ${again} again.`,
    };
  }

  // The commit the person approved (o.tip): the branch must still point at it, and only it is merged. A commit added
  // to the lane while the approval window was open is not landed under that approval.
  let mergeRef = `refs/heads/${branch}`;
  if (o?.tip !== undefined) {
    const want = typeof o.tip === "string" && COMMIT_SHA.test(o.tip) ? o.tip : null;
    const at = await runGit(deps.git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repo);
    const onNow = at.code === 0 ? at.stdout.trim() : null;
    if (want === null) {
      return {
        ok: false,
        reason: `Align could not read which commit ${branch} was on before your approval, so it cannot tell what that approval covers, and the lane was not landed.`,
        next: qr ? `Check the branch with git -C ${qr} log -1 ${branch}${ps}, then run ${again} again.` : `Check the branch ${branch}, then run ${again} again.`,
      };
    }
    if (onNow !== want) {
      return {
        ok: false,
        reason: `${branch} ${onNow === null ? "could not be read" : `moved to commit ${onNow.slice(0, 12)}`} after you approved landing commit ${want.slice(0, 12)}, so the lane was not landed.`,
        next: `Look at what changed in the lane, then run ${again} again.`,
      };
    }
    mergeRef = want;
  }
  const merge = await runGit(deps.git, ["merge", "--ff-only", mergeRef], repo);
  if (merge.code !== 0) {
    if (/not possible to fast-forward|diverging branches|cannot fast-forward|non-fast-forward/i.test(`${merge.stderr}\n${merge.stdout}`)) {
      return {
        ok: false,
        reason: `${oneLine(base, 200)} moved on since lane ${cur.lane_id} started, so the lane cannot land as a fast-forward. Align never rebases on its own.`,
        next: wtThere && qw && qb
          ? `Rebase the lane yourself with git -C ${qw} rebase ${qb}${ps}, check it again, then run ${again} again.`
          : `Rebase ${branch} onto ${oneLine(base, 200)} yourself, check it again, then run ${again} again.`,
      };
    }
    const local = /would be overwritten|untracked working tree files/i.test(merge.stderr);
    return {
      ok: false,
      reason: `git could not fast-forward ${oneLine(base, 200)} in ${repoText} to lane ${cur.lane_id}: ${gitReason(merge)}`,
      next: local ? `Commit or put aside the changes in the main checkout ${repoText}, then run ${again} again.` : `Fix what git reports in ${repoText}, then run ${again} again.`,
    };
  }

  let note: string | null = null;
  if (wtThere) {
    const rm = await runGit(deps.git, ["worktree", "remove", wt], repo);
    if (rm.code !== 0) {
      return {
        ok: false,
        merged: true,
        reason: `The lane's work is on ${oneLine(base, 200)} now, but ${dropReason(rm, wtText, repoText)}`,
        next: `${landRemoveNext(rm, name, wt, repo, deps.platform)} Landing again does not merge twice; it only removes the folder.`,
      };
    }
  } else {
    const rm = await runGit(deps.git, ["worktree", "remove", wt], repo);
    if (rm.code !== 0 && !/is not a working tree/i.test(rm.stderr)) note = staleRecordNote(rm, wt, repo, deps.platform);
  }
  const del = await runGit(deps.git, ["branch", "-d", branch], repo);
  if (del.code !== 0) {
    const kept = `The branch ${branch} was kept (${gitReason(del)}); a new lane named ${name} needs that name, so rename or delete the branch once you no longer need it.`;
    note = note === null ? kept : `${note} ${kept}`;
  }
  const now = deps.now();
  const done = tx(db, () => {
    const id = retiredId(db, cur.lane_id, now);
    const res = stmt(db, `UPDATE lanes SET lane_id = ?, status = 'landed', updated_at = ? WHERE lane_id = ? AND status IN ${LIVE}`).run(id, now, cur.lane_id);
    if (Number(res.changes) !== 1) return false;
    o.onRetired?.(db, cur.lane_id, id, now);
    return true;
  });
  if (!done) return { ok: false, merged: true, reason: `Lane ${cur.lane_id} changed while it was being landed.`, next: "align lane list --all" };
  return note === null ? { ok: true } : { ok: true, note };
}
