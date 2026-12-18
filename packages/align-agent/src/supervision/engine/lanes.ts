// Lane broker (PR 4, spec 4.2 and 5.3 step 4). A lane is a git worktree of a mission's repository on its own branch
// lane/<name>, at <parent>/<basename>.worktrees/<name>, with a block of ports and an exclusive lease on some files
// (globs relative to the repository root). Live lanes are those with status 'active' or 'verified'; a 'landed' or
// 'abandoned' lane holds nothing and its id is retired (ln_<name>.<ts36>, B7), so the id ln_<name>, the folder and the
// ports are free again. The branch lane/<name> is kept on drop (pr4.md), so a new lane of the same name cannot create
// that branch again while it exists; createLane (PR 4, not in this file) decides what to do then.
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
// and createLane refuses such globs up front (leaseGlobProblem). Paths are compared as text: no realpath in
// a hook, so a target named through a symlink is not matched (lanes store the folders createLane resolved).
//
// Path rules (pr4.md section 7):
//   - darwin and win32 compare without regard to letter case (both sides lowercased); linux is case-sensitive.
//   - win32 paths are read with path.win32 and their backslashes become "/" before any compare or glob match.
//   - Lease globs match with path.posix.matchesGlob on the repo-relative path. A glob also covers dot files and dot
//     folders ("src/relay/**" covers "src/relay/.env", ".github/**" covers ".github/.keep"), which matchesGlob alone
//     leaves out; see leaseMatches.
//   - A lane's own leases are exempt only inside its own worktree, and only for a session working there (its cwd is
//     in that worktree, or it owns the lane). The main worktree and every other lane of the same repository are denied
//     a leased file.
//
// Off the hot path: allocatePorts (ports from PORT_POOL or ALIGN_LANE_PORTS, never a block holding a reserved port),
// dropLane (git through the injected GitRunner, never inside a transaction, D24), claimLaneOwner and
// claimLaneForDelegate (one conditional UPDATE each). nodeGit and nodePorts are the real adapters (D5).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { realExec, type ExecPort } from "../platform/exec.ts";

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
 * Lease check for one file edit (hook hot path: one prepared SELECT, no writes, no file reads). `target` is resolved
 * against `cwd`. The file is placed under the deepest live lane worktree or repository root that holds it, and its
 * path relative to that folder is matched against the leases of every live lane of the same repository, except the
 * lane whose worktree holds the file when the editing session works there (cwd inside that worktree) or owns it.
 * Returns the first leasing lane (oldest first) and the relative path, or null when the edit may go ahead.
 */
export function leaseConflict(db: Db, input: { cwd: string | null; target: string; session_id: string }, platform: NodeJS.Platform): { lane: LaneRow; rel: string } | null {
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
function conflictAt(lanes: readonly LiveLane[], abs: string, input: { cwd: string | null; session_id: string }, style: PathStyle): { lane: LaneRow; rel: string } | null {
  const file = style.fold ? abs.toLowerCase() : abs;

  const inLane = deepestLane(lanes, file);
  let inRepo: string | null = null;
  for (const l of lanes) if (l.root !== null && within(l.root, file) && (inRepo === null || l.root.length > inRepo.length)) inRepo = l.root;
  // A lane worktree wins over a repository root of the same depth or less (worktrees normally sit beside the root).
  const useLane = inLane !== null && (inRepo === null || (inLane.wt as string).length >= inRepo.length);
  const dir = useLane ? (inLane.wt as string) : inRepo;
  const repo = useLane ? inLane.root : inRepo;
  if (dir === null || repo === null) return null;
  const rel = relUnder(dir, file);
  if (rel === "") return null;

  let exempt: string | null = null;
  if (useLane) {
    const cwd = input.cwd ? compareForm(input.cwd, style) : null;
    const owner = inLane.row.owner_session_id;
    if ((cwd !== null && within(inLane.wt as string, cwd)) || (owner !== null && owner !== "" && owner === input.session_id)) exempt = inLane.row.lane_id;
  }
  for (const l of lanes) {
    if (l.row.lane_id === exempt || l.root !== repo || !l.globs.length) continue;
    if (l.globs.some((g) => leaseMatches(rel, g))) {
      // Show the path as the session wrote it; folding can change a string's length, and then the folded form is shown.
      const shown = abs.length === file.length ? relUnder(abs.slice(0, dir.length), abs) : rel;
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
 * (owner_harness is set to `harness` too, replacing a harness claimLaneForDelegate reserved). A lane that already has
 * an owner keeps it. Uses this process's platform rules for the path compare.
 */
export function claimLaneOwner(db: Db, session_id: string, harness: string, cwd: string | null, now: number): void {
  if (!session_id || !cwd) return;
  const lane = laneForPath(db, cwd, process.platform);
  if (!lane || lane.owner_session_id !== null) return;
  stmt(db, `UPDATE lanes SET owner_session_id = ?, owner_harness = COALESCE(?, owner_harness), updated_at = ? WHERE lane_id = ? AND owner_session_id IS NULL AND status IN ${LIVE}`)
    .run(session_id, harness || null, now, lane.lane_id);
}

/**
 * For a delegated task: take the oldest free lane of the mission, in one conditional UPDATE, and reserve it for
 * `harness` (owner_harness set, owner_session_id left for the worker's session to claim at its start). Free means
 * status 'active' (a 'verified' lane holds checked work waiting to land) with no owner session and no reserved harness.
 * Returns the claimed row, or null when the mission has no free lane. `now` is an addition to the pr4.md signature,
 * defaulting to the clock, so updated_at can be injected.
 */
export function claimLaneForDelegate(db: Db, mission_id: string, harness: string, now: number = Date.now()): LaneRow | null {
  if (!mission_id || !harness) return null;
  const free = "status = 'active' AND owner_session_id IS NULL AND owner_harness IS NULL";
  const row = stmt(db, `UPDATE lanes SET owner_harness = ?, updated_at = ? WHERE lane_id = (SELECT lane_id FROM lanes WHERE mission_id = ? AND ${free} ORDER BY created_at, lane_id LIMIT 1) AND ${free} RETURNING ${LANE_COLUMNS}`)
    .get(harness, now, mission_id) as unknown as LaneRow | undefined;
  return row ?? null;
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
function shellWord(p: string, platform: NodeJS.Platform): string | null {
  if (typeof p !== "string" || p === "" || /[\u0000-\u001f\u007f-\u009f]/.test(p)) return null;
  if (platform === "win32") {
    if (/^[A-Za-z0-9_.:\\/-]+$/.test(p)) return p;
    if (/[\u2018\u2019\u201a\u201b]/.test(p)) return null;
    return `'${p.replace(/'/g, "''")}'`;
  }
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

/** " in PowerShell" when a command for win32 quotes a path (shellWord), so the person pastes it where the quotes work. */
function powershellNote(platform: NodeJS.Platform, ...pairs: [string, string | null][]): string {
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
export async function dropLane(db: Db, deps: LaneDeps, lane: LaneRow, o: { force: boolean }): Promise<{ ok: true; note?: string } | { ok: false; reason: string; next: string }> {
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
    return Number(res.changes) === 1;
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
