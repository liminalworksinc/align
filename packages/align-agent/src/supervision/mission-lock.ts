// The hook clients' offline lock check (B4.6 PR 3 row, task 13). When align-d did not evaluate a PreToolUse call (it is
// not running, did not answer in time, or answered without the x-align-evaluated header), the client reads the lock
// mirror align-d keeps (<supervision home>/mission-locks.json, engine/lock-mirror.ts) and stops what the mirrored
// locks stop: every recognized send or public push while any boundary is in force (the secret, term and em dash scans
// need align-d, so none of them runs here), destructive commands under a destructive-command boundary, what a scope
// mode denies or would hold (repo locks compared by git common dir, D35), network-heavy calls during a call, and the
// own-command, tamper and strict-mode escape matchers. Plain local work the mirrored rules allow still runs.
//
// Hook clients import this module on every tool call, so at import it loads node builtins and the pure private-file,
// pause and lock-refusal modules only. The engine's pure cores (CORE_SPECIFIERS) are loaded lazily, and only once a mirror with a
// live lock is found. None of them opens a database: the check never loads node:sqlite, the ledger or the approval
// store, so it stays light and also runs where node:sqlite is missing (OpenCode's plugin runtime).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LockMirrorV1, MirrorMode, MirrorPlace } from "./engine/lock-mirror.ts";
import { FALLBACK_TEXT, MIRROR_FILE, MIRROR_MAX_BYTES } from "./lock-refusal.ts";
import { CALL_PAUSE_TEXT } from "./pause.ts";
import { isPrivateFileStat } from "./platform/private-file.ts";

// The refusal texts live in lock-refusal.ts, which src/hook.ts reads without loading this module.
export { FALLBACK_TEXT, LATE_TEXT, offlineRefusal } from "./lock-refusal.ts";


/** One tool call as the offline check reads it. */
export interface MissionCall {
  readonly session_id: string | null;
  readonly tool_name: string | null;
  readonly tool_input: unknown;
  readonly cwd: string | null;
}

/** Loads one engine module by its specifier relative to this file. Tests inject a spy; the default is import(). */
export type CoreLoader = (specifier: string) => Promise<unknown>;

const SCOPES = new Set(["session", "mission", "workstream", "repo"]);
const MODES = new Set(["design_only", "draft_only", "gated", "unrestricted"]);

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function places(v: unknown): MirrorPlace[] {
  if (!Array.isArray(v)) return [];
  const out: MirrorPlace[] = [];
  for (const p of v) {
    if (p && typeof p === "object" && typeof (p as MirrorPlace).repo_key === "string") {
      const b = (p as MirrorPlace).git_branch;
      out.push({ repo_key: (p as MirrorPlace).repo_key, git_branch: typeof b === "string" && b ? b : null });
    }
  }
  return out;
}

/** An end time as stored: a finite number, or null for none (anything else reads as none). */
function endTime(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A boundary or mode row still in force at `now`: no end time, or one still ahead. */
const notEnded = (r: { expires_at: number | null }, now: number): boolean => r.expires_at === null || r.expires_at > now;

/** A mirror that is there and private but does not read: which locks it held is not known, so it holds as incomplete. */
const unreadMirror = (): LockMirrorV1 => ({ v: 1, written_at: 0, boundaries: [], modes: [], passes: [], call: { on_a_call: false, since: null }, incomplete: true }) as LockMirrorV1;

/**
 * The lock mirror of a supervision home, or null: no file (one lstat), or not a private regular file of at most 256 KB.
 * One that cannot be read, is not JSON or not version 1 reads as incomplete (unreadMirror). Unknown entries are dropped; a mode with an unknown scope or mode is kept as the
 * strictest mode, design_only. Any `incomplete` value but false reads as true.
 */
export function readLockMirror(home: string, _now: number = Date.now(), platform: NodeJS.Platform = process.platform): LockMirrorV1 | null {
  let there = false;
  try {
    const file = path.join(home, MIRROR_FILE);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || !isPrivateFileStat(st, platform, MIRROR_MAX_BYTES)) return null;
    there = true;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw.v !== 1) return unreadMirror();
    const boundaries = (Array.isArray(raw.boundaries) ? raw.boundaries : [])
      .filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && typeof (b as { kind?: unknown }).kind === "string")
      .map((b) => ({
        kind: String(b.kind),
        enforcement: b.enforcement === "observe" ? "observe" : b.enforcement === "approve" ? "approve" : "block",
        expires_at: endTime(b.expires_at),
        ...(Array.isArray(b.protected_branches) ? { protected_branches: strings(b.protected_branches) } : {}),
        ...(Array.isArray(b.rm_allow) ? { rm_allow: strings(b.rm_allow) } : {}),
      }));
    const modes = (Array.isArray(raw.modes) ? raw.modes : [])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof (m as { target_id?: unknown }).target_id === "string")
      .map((m) => ({
        mode_id: typeof m.mode_id === "string" ? m.mode_id : "",
        scope: SCOPES.has(String(m.scope)) ? String(m.scope) : "session",
        target_id: String(m.target_id),
        mode: MODES.has(String(m.mode)) ? String(m.mode) : "design_only",
        allow_docs: Number(m.allow_docs) === 1 ? 1 : 0,
        protect_main: Number(m.protect_main) === 0 ? 0 : 1,
        created_at: Number.isFinite(Number(m.created_at)) ? Number(m.created_at) : 0,
        expires_at: endTime(m.expires_at),
        session_ids: strings(m.session_ids),
        places: places(m.places),
        ...(Array.isArray(m.origin_urls) ? { origin_urls: strings(m.origin_urls) } : {}),
      }));
    const passes = (Array.isArray(raw.passes) ? raw.passes : [])
      .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && Number.isFinite(Number((p as { until?: unknown }).until)))
      .map((p) => ({ mission_id: String(p.mission_id ?? ""), until: Number(p.until), session_ids: strings(p.session_ids), places: places(p.places) }));
    const call = raw.call && typeof raw.call === "object" ? (raw.call as Record<string, unknown>) : {};
    return {
      ...(raw.live_until === null || Number.isSafeInteger(raw.live_until) ? { live_until: raw.live_until as number | null } : {}),
      v: 1,
      written_at: Number(raw.written_at) || 0,
      boundaries,
      modes,
      passes,
      call: { on_a_call: call.on_a_call === true, since: typeof call.since === "number" ? call.since : null },
      ...(raw.incomplete === false || raw.incomplete === undefined ? {} : { incomplete: true }),
      ...(raw.paused_all === true ? { paused_all: true } : {}),
    } as LockMirrorV1;
  } catch (err) {
    // Removed by align-d since the lstat: nothing is live.
    return there && (err as NodeJS.ErrnoException)?.code !== "ENOENT" ? unreadMirror() : null;
  }
}

// ---- Reading the hook body (the fields parseHookInput reads, without the daemon's modules) -------------------------

function camel(s: string): string {
  return s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

function field(o: Record<string, unknown>, ...names: string[]): unknown {
  for (const n of names) for (const k of [n, camel(n)]) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
  return undefined;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The tool call in a raw hook body, read the way hooks/handler.ts parseHookInput reads it. Null when it has no tool. */
export function missionCallFromBody(body: string | Record<string, unknown>): MissionCall | null {
  let o: Record<string, unknown>;
  try {
    const v = typeof body === "string" ? JSON.parse(body || "{}") : body;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    o = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const nested = o.tool_call && typeof o.tool_call === "object" && !Array.isArray(o.tool_call) ? (o.tool_call as Record<string, unknown>) : null;
  const roots = field(o, "workspace_paths", "workspace_roots");
  const cwd = str(field(o, "cwd", "workspace_root", "directory", "workspace")) ?? (Array.isArray(roots) ? str(roots.find((r) => typeof r === "string" && r)) : null);
  const shell = str(field(o, "command", "cmd"));
  const tool_name = str(field(o, "tool_name", "tool")) ?? (nested ? str(field(nested, "name", "tool_name", "tool")) : null) ?? (shell ? "Shell" : null);
  const tool_input = field(o, "tool_input", "args", "input", "tool_args", "arguments")
    ?? (nested ? field(nested, "args", "tool_input", "input", "tool_args", "arguments") : undefined)
    ?? (shell ? { command: shell } : undefined)
    ?? null;
  if (!tool_name) return null;
  return { session_id: str(field(o, "session_id", "conversation_id", "sessionID", "thread_id")), tool_name, tool_input, cwd };
}

// ---- The check ----------------------------------------------------------------------------------------------------

type Normalize = typeof import("./engine/normalize.ts");
type Outbound = typeof import("./engine/outbound.ts");
type Destructive = typeof import("./engine/destructive.ts");
type CliGuards = typeof import("./engine/cli-guards.ts");
type Modes = typeof import("./engine/mode-rules.ts");
type Guard = typeof import("./engine/guard-text.ts");
type Fleet = typeof import("./engine/network-heavy.ts");
type Workstream = typeof import("./workstream.ts");
type Wire = typeof import("../adapters/shared/hook-wire.ts");

interface Cores {
  normalize: Normalize;
  outbound: Outbound;
  destructive: Destructive;
  cliGuards: CliGuards;
  modes: Modes;
  guard: Guard;
  fleet: Fleet;
  workstream: Workstream;
  wire: Wire;
}

/** The engine modules the check loads, relative to this file. */
export const CORE_SPECIFIERS: readonly string[] = Object.freeze([
  "./engine/normalize.ts", "./engine/outbound.ts", "./engine/destructive.ts", "./engine/cli-guards.ts", "./engine/mode-rules.ts", "./engine/guard-text.ts",
  "./engine/network-heavy.ts", "./workstream.ts", "../adapters/shared/hook-wire.ts",
]);

async function loadCores(load?: CoreLoader): Promise<Cores> {
  if (load) {
    const [normalize, outbound, destructive, cliGuards, modes, guard, fleet, workstream, wire] = await Promise.all(CORE_SPECIFIERS.map((s) => load(s)));
    return { normalize, outbound, destructive, cliGuards, modes, guard, fleet, workstream, wire } as Cores;
  }
  // Literal specifiers, so the build rewrites them to the .js files it emits.
  const [normalize, outbound, destructive, cliGuards, modes, guard, fleet, workstream, wire] = await Promise.all([
    import("./engine/normalize.ts"), import("./engine/outbound.ts"), import("./engine/destructive.ts"), import("./engine/cli-guards.ts"), import("./engine/mode-rules.ts"),
    import("./engine/guard-text.ts"), import("./engine/network-heavy.ts"), import("./workstream.ts"), import("../adapters/shared/hook-wire.ts"),
  ]);
  return { normalize, outbound, destructive, cliGuards, modes, guard, fleet, workstream, wire };
}

/**
 * Whether the mirror still holds anything that can stop a call at `now`. An incomplete mirror holds until the end time
 * its writer worked out from every row it read (live_until), and with none for as long as it exists.
 */
function anythingLive(m: LockMirrorV1, now: number): boolean {
  if (m.call?.on_a_call || m.paused_all) return true;
  if (m.incomplete) return typeof m.live_until !== "number" || m.live_until > now;
  if (m.boundaries.some((b) => b.enforcement !== "observe" && notEnded(b, now))) return true;
  return m.modes.some((r) => r.mode !== "unrestricted" && notEnded(r, now));
}

/**
 * Whether the lock mirror of this supervision home holds a lock that can stop a call at `now` (readLockMirror, then
 * the same test localMissionDenial makes before it loads anything). Loads no engine module.
 */
export function mirrorHoldsLock(home: string, now: number = Date.now(), platform: NodeJS.Platform = process.platform): boolean {
  const m = readLockMirror(home, now, platform);
  return m !== null && anythingLive(m, now);
}

/** The row an incomplete mirror adds to every call: design only, no docs, no end. */
const INCOMPLETE_ROW: MirrorMode = Object.freeze({
  mode_id: "sm_incomplete_mirror", scope: "session", target_id: "", mode: "design_only", allow_docs: 0, protect_main: 1, created_at: 0, expires_at: null,
  session_ids: [], places: [],
});

function userHomeOf(): string | null {
  const h = process.env.HOME ?? process.env.USERPROFILE;
  if (h) return h;
  try {
    return os.homedir() || null;
  } catch {
    return null;
  }
}

/**
 * Why the offline check stops this PreToolUse call, or null to let it run. `call` is the raw hook body (JSON text or
 * object, read like parseHookInput) or the call already read. Reads the mirror first: with no mirror, one that is not
 * private (readLockMirror), or one with nothing live, it returns null without loading any engine
 * module. Never throws. Once a live lock has been read, a failure to check the call (an engine module that will not
 * load after a partial upgrade, a file another program holds) refuses it with FALLBACK_TEXT: a call the check could not
 * finish under a live lock is never let through, the rule the hook's deadline keeps too (src/hook.ts).
 */
export async function localMissionDenial(
  home: string,
  harness: string,
  call: string | Record<string, unknown> | MissionCall,
  now: number = Date.now(),
  platform: NodeJS.Platform = process.platform,
  load?: CoreLoader,
): Promise<string | null> {
  let mirror: LockMirrorV1 | null;
  try {
    mirror = readLockMirror(home, now, platform);
    if (!mirror || !anythingLive(mirror, now)) return null;
  } catch {
    return null;
  }
  try {
    const c = missionCallFromBody(call as string | Record<string, unknown>);
    if (!c || !c.tool_name) return null;
    const k = await loadCores(load);
    return decide(k, mirror, home, harness, c, now, platform);
  } catch {
    return FALLBACK_TEXT;
  }
}

/**
 * The label of an `align mode design-only|draft-only|gated ...` in a command that would loosen a mirrored lock at the
 * target it names (the new mode is not as strict as a row there in every capability, as planModeRelax judges it), or
 * null. Repository targets are compared by git common dir (D35), from the folder the command runs in (the call's cwd
 * moved by any `cd` before it); one Align cannot place (alignModeRequests), or a folder outside any repository, is
 * compared with every repository lock. A mission target given by id; with none, the CLI takes the mission of the folder
 * the command runs in, which the mirror cannot name: the mission rows covering this session or held at that folder's
 * repository, and every mission row when Align cannot place the folder or a `cd` took it outside any repository.
 */
function loosensMirroredMode(k: Cores, mirror: LockMirrorV1, text: string, cwd: string, sid: string | null, userHome: string | null, now: number): string | null {
  if (!/\bmode\b/.test(text)) return null;
  const read = k.guard.alignModeRequestsInfo(text, cwd, userHome);
  // Too many requests to read them all: a later one may loosen a lock, so while any mode lock holds it counts as one.
  if (read.truncated && mirror.modes.some((m) => m.expires_at === null || m.expires_at > now)) return "align mode";
  for (const r of read.requests) {
    let rows: MirrorMode[];
    if (r.scope === "repo" && !r.placed && (r.target === null || !path.isAbsolute(r.target))) {
      rows = mirror.modes.filter((m) => m.scope === "repo");
    } else if (r.scope === "repo") {
      const dir = r.dir ?? cwd;
      const key = k.workstream.gitCommonDirFor(r.target !== null ? path.resolve(dir, r.target) : dir, now);
      rows = mirror.modes.filter((m) => m.scope === "repo" && (key === null || m.target_id === key));
    } else if (r.scope === "mission") {
      const missions = mirror.modes.filter((m) => m.scope === "mission");
      if (r.target !== null) rows = missions.filter((m) => m.target_id === r.target);
      else if (!r.placed) rows = missions;
      else {
        const dir = r.dir ?? cwd;
        const key = k.workstream.gitCommonDirFor(dir, now);
        if (key === null && dir !== cwd) rows = missions;
        else {
          const branch = key !== null ? k.workstream.resolveRepo(dir, now).git_branch : null;
          rows = missions.filter((m) => (sid !== null && m.session_ids.includes(sid))
            || (key !== null && m.places.some((p) => p.repo_key === key && (p.git_branch === null || p.git_branch === branch))));
        }
      }
    } else rows = r.target !== null ? mirror.modes.filter((m) => m.scope === "session" && m.target_id === r.target) : [];
    const wanted = { mode: r.mode, allow_docs: r.allow_docs ? 1 : 0, protect_main: r.protect_main ? 1 : 0 } as const;
    if (rows.some((m) => (m.expires_at === null || m.expires_at > now) && !k.modes.atLeastAsStrict(wanted, m))) return `align mode ${r.word}`;
  }
  return null;
}

function decide(k: Cores, mirror: LockMirrorV1, home: string, harness: string, c: MissionCall, now: number, platform: NodeJS.Platform): string | null {
  const cwd = c.cwd ?? process.cwd();
  const input = harness === "antigravity" ? k.wire.unwrapDoubleEncodedArgs(c.tool_input) ?? c.tool_input : c.tool_input;
  const base = k.normalize.normalizeTool(c.tool_name, input, cwd).items;
  // A shell tool told to run its command in another folder (workdir, directory, Cwd) is read as run there, as align-d
  // reads it (hooks/handler.ts preTool, F1-2).
  const items = k.normalize.withCommandFolders(k.normalize.isCodeModeScript(c.tool_name, input)
    ? [...base, ...k.normalize.normalizeTool(c.tool_name, input, cwd, { expandCodeMode: true }).items]
    : base, cwd, platform);
  const userHome = userHomeOf();
  const outbound = k.outbound.classifyOutbound({ harness, flavor: "claude", tool_name: c.tool_name, tool_input: input, cwd, items }, userHome);
  const shellTexts = items.filter((it) => (it.kind === "shell" || it.kind === "git") && typeof it.target === "string" && it.target).map((it) => it.target as string);

  // On a Call: the network-heavy call waits for the call to end (align-d would pause the session; offline it is denied).
  if (mirror.call?.on_a_call && k.fleet.isNetworkHeavyCall(items, outbound)) return CALL_PAUSE_TEXT;
  // Tamper and own commands.
  const tctx = { home, cwd, userHome, platform };
  for (const it of items) {
    const t = k.guard.lockTamperReason(it, tctx);
    if (t) return t;
  }
  if (items.some((it) => it.kind === "mcp")) {
    const t = k.guard.mcpTamperReason(c.tool_name, input, tctx);
    if (t) return t;
  }
  for (const text of shellTexts) {
    const own = k.guard.missionOwnCommand(text);
    if (own) return k.guard.ownCommandText(own);
    const looser = loosensMirroredMode(k, mirror, text, cwd, c.session_id, userHome, now);
    if (looser) return k.guard.ownCommandText(looser);
  }
  // Boundaries: any send or public push while one is in force (its text scans cannot run here), and destructive commands.
  const boundaries = mirror.boundaries.filter((b) => b.enforcement !== "observe" && notEnded(b, now));
  if (boundaries.length && outbound.some((o) => o.class === "send" || o.class === "public_push")) {
    return FALLBACK_TEXT;
  }
  const repo = k.workstream.resolveRepo(cwd, now);
  for (const b of boundaries) {
    if (b.kind !== "deny_destructive_shell") continue;
    const protectedBranches = [...k.destructive.DEFAULT_PROTECTED_BRANCHES, ...(b.protected_branches ?? [])];
    for (const text of shellTexts) {
      const hits = k.destructive.destructiveShell(text, {
        cwd, repo_root: repo.repo_root, home: userHome, protectedBranches, rmAllow: b.rm_allow ?? k.destructive.DEFAULT_RM_ALLOW, branch: repo.git_branch, platform,
      });
      if (hits.length) return FALLBACK_TEXT;
    }
  }
  const cliKindSet = new Set<string>(k.cliGuards.CLI_BOUNDARY_KINDS);
  const activeCliKinds = new Set<string>(boundaries.map((b) => b.kind).filter((kind) => cliKindSet.has(kind)));
  if (activeCliKinds.size && shellTexts.length) {
    const cliCtx = { cwd, repo_root: repo.repo_root, home: userHome, platform };
    for (const text of shellTexts) {
      const hits = k.cliGuards.analyzeCliCommand(text, cliCtx);
      if (hits.some((h) => activeCliKinds.has(h.kind))) return FALLBACK_TEXT;
    }
  }
  // Scope modes that cover this session or where it works.
  const key = k.workstream.gitCommonDirFor(cwd, now);
  const branch = repo.git_branch;
  const ws = repo.workstream_id;
  // A lane folder (<repo>.worktrees/<name>) stays in its lane's workstream whatever branch it is on (ingest.ts
  // sessionWorkstream), so a lock on <name>@lane/<name> holds there after a branch switch too.
  const laneWs = laneWorkstreamOf(repo.repo_root);
  // align-d finds the lane by its folder compared without case on macOS and Windows (lanes.ts laneWorkstreamFor,
  // compareForm) and takes the id from the lane row, so a folder opened as Relay-A is lane relay-a there: compare the
  // same way here. The plain workstream id is compared exactly, as align-d does (both come from resolveRepo).
  const foldLane = platform === "darwin" || platform === "win32";
  // The ledger gives a second repository under one folder name its own id (engine/workstream-name.ts), which this check
  // cannot tell without the ledger: a lock on either holds for both here.
  const isWs = (target: string, id: string): boolean => target === id || k.workstream.plainWorkstreamId(target) === id;
  const isLaneWs = (id: string): boolean => laneWs !== null && (id === laneWs || (foldLane && id.toLowerCase() === laneWs.toLowerCase()));
  const at = (ps: readonly MirrorPlace[]) => key !== null && ps.some((p) => p.repo_key === key && (p.git_branch === null || p.git_branch === branch));
  const sid = c.session_id;
  const covers = (r: MirrorMode): boolean => {
    if (sid && r.session_ids.includes(sid)) return true;
    if (r.scope === "session") return sid !== null && r.target_id === sid;
    if (r.scope === "repo") return key !== null && r.target_id === key;
    if (r.scope === "workstream") return isWs(r.target_id, ws) || isLaneWs(k.workstream.plainWorkstreamId(r.target_id));
    if (r.scope === "mission") return at(r.places);
    return false;
  };
  const rows: MirrorMode[] = mirror.modes.filter((r) => notEnded(r, now) && covers(r));
  // A mirror that could not hold every lock: every call reads as under design only (reads and local commands run).
  if (mirror.incomplete) rows.push(INCOMPLETE_ROW);
  // A lock on another repository holds for writes into it from here, as in align-d (mission-guard.ts elsewhereDenial).
  const placeRows = mirror.modes.filter((r) => notEnded(r, now) && r.scope !== "session");
  const writes: { folder: string; cap: import("./engine/mode-rules.ts").Capability; tree?: boolean; carry?: boolean }[] = [];
  const unplaced = new Set<import("./engine/mode-rules.ts").Capability>();
  let missed: string | null = null;
  const caps = k.modes.capabilitiesOf(items, outbound, {
    git_branch: branch, cwd, repo_root: repo.repo_root, home: userHome, platform, tool_name: c.tool_name,
    onWrite: placeRows.length ? (folder, cap, tree, carry) => writes.push({ folder, cap, tree: tree === true, carry: carry === true }) : null,
    onUnread: part => { missed ??= part; },
    onUnplaced: cap => { missed ??= "unplaced write"; if (placeRows.length) unplaced.add(cap); },
  });
  // A push, commit or destructive command in a folder Align cannot place may land in any locked repository.
  if (unplaced.size && placeRows.some((r) => r.mode !== "unrestricted" && k.modes.modeVerdict(r, unplaced, false).decision !== "allow")) {
    return FALLBACK_TEXT;
  }
  const placesHold = (writes: readonly { folder: string; cap: import("./engine/mode-rules.ts").Capability; tree?: boolean; carry?: boolean }[], callCaps: ReadonlySet<import("./engine/mode-rules.ts").Capability> | null): boolean => {
    if (!writes.length) return false;
    // A deletion or move of a folder at or above a locked repository (a tree write) writes that repository too: the
    // mirror names the repositories of repo locks and the places of mission locks (a workstream lock's repository is not
    // in the mirror, so offline it is found only when the path is inside that repository).
    const lockedKeys = () => [...new Set(placeRows.flatMap((r) => (r.mode === "unrestricted" ? [] : r.scope === "repo" ? [r.target_id] : r.places.map((p) => p.repo_key))))];
    // A repository moved or linked to a new name in the call is checked against every capability of the call (R2-19).
    const read = k.modes.writesElsewhere(writes, key, now, lockedKeys, callCaps);
    if (read.truncated) return true;
    for (const place of read.places) {
      const there = k.workstream.resolveRepo(place.folder, now);
      const atThere = (ps: readonly MirrorPlace[]) => ps.some((p) => p.repo_key === place.key && (p.git_branch === null || p.git_branch === there.git_branch));
      const hold = placeRows.filter((r) =>
        r.scope === "repo" ? r.target_id === place.key : r.scope === "workstream" ? there.repo_root !== null && isWs(r.target_id, there.workstream_id) : r.scope === "mission" && atThere(r.places));
      const live = k.modes.effectiveRows(hold as unknown as Parameters<Modes["effectiveRows"]>[0], () => true);
      if (!live.length) continue;
      const passThere = live.some((r) => r.mode === "gated") && mirror.passes.some((p) => p.until > now && atThere(p.places));
      if (live.some((r) => k.modes.modeVerdict(r, place.caps, passThere).decision !== "allow")) return true;
    }
    return false;
  };
  if (placesHold(writes, caps)) return FALLBACK_TEXT;
  // D49: a push or pull request from any folder to the origin of a repository under a repo-scoped design_only or
  // draft_only row, as in align-d (mission-guard.ts remoteLockDenial). The mirror carries each such origin; the
  // repository's config is read too.
  const strictRepo = placeRows.filter((r) => r.scope === "repo" && (r.mode === "design_only" || r.mode === "draft_only"));
  const remotesHold = (calls: typeof outbound): boolean => {
    if (!strictRepo.length) return false;
    const reaches = calls.flatMap((o) => {
      const reach = k.modes.remoteReach(o, userHome);
      return reach ? [{ cap: k.modes.outboundCapability(o), reach }] : [];
    });
    for (const r of reaches.length ? strictRepo : []) {
      const locked = { keys: [...new Set([...(r.origin_urls ?? []), ...k.modes.lockedRemoteKeys(r.target_id, userHome)])], common_dir: r.target_id };
      // An unknown remote counts while the repository has an origin; a local path into it counts either way (F1-20).
      const caps = new Set(reaches.filter((x) => (x.reach.unknown ? locked.keys.length > 0 : k.modes.reachesRemote(x.reach, locked))).map((x) => x.cap));
      if (caps.size && k.modes.modeVerdict(r, caps, false).decision !== "allow") return true;
    }
    return false;
  };
  if (remotesHold(outbound)) return FALLBACK_TEXT;
  const effective = k.modes.effectiveRows(rows as unknown as Parameters<Modes["effectiveRows"]>[0], () => true);
  const pass = effective.some((r) => r.mode === "gated")
    && mirror.passes.some((p) => p.until > now && ((sid !== null && p.session_ids.includes(sid)) || at(p.places)));
  // What the scripts, make targets and aliases a command runs do, as align-d reads them last (mission-guard.ts followedDenial).
  const followed = (): string | null => {
    const isStrict = (r: { mode: string }) => r.mode === "design_only" || r.mode === "draft_only";
    const gated = effective.filter((r) => r.mode === "gated");
    if (!gated.length && !effective.some(isStrict) && !placeRows.some(isStrict)) return null;
    const findings = k.modes.strictFindings(items, { git_branch: branch, cwd, repo_root: repo.repo_root, home: userHome, platform, tool_name: c.tool_name },
      (command, dir) => k.outbound.classifyOutbound({ harness, flavor: "claude", tool_name: "Bash", tool_input: { command }, cwd: dir, items: [{ kind: "shell", target: command }] }, userHome));
    const own = k.modes.strictWorkDenial(effective, findings, platform === "win32");
    if (own) return own;
    if (k.modes.unheldSend(findings, outbound, (found) => gated.some((r) => k.modes.modeVerdict(r, found, pass).decision !== "allow"))) return FALLBACK_TEXT;
    const known = findings.flatMap((f) => f.calls).filter((o) => k.modes.remoteReach(o, userHome)?.unknown === false);
    return placeRows.some(isStrict) && (placesHold(findings.flatMap((f) => f.writes), null) || remotesHold(known)) ? FALLBACK_TEXT : null;
  };
  const unread = () => k.modes.unreadCommandDenial(items, effective, () => placeRows, cwd, userHome, now, missed) ?? followed();
  if (!effective.length) return unread();
  const strict = effective.find((r) => r.mode === "design_only") ?? effective.find((r) => r.mode === "draft_only");
  // A session or workstream lock does not follow work into another session: no other coding agent is started (D35),
  // and no other session is steered or woken through the supervisor channel (D50).
  const local = k.modes.strictLocalRow(effective);
  if (local) {
    for (const text of shellTexts) {
      const program = k.modes.agentLaunched(text);
      if (program) return k.modes.strictLaunchText(local.mode, program);
      const steerSub = k.modes.supervisorSteerCommand(text);
      if (steerSub) return k.modes.strictSteerText(local.mode, steerSub);
    }
  }
  if (strict) {
    let ctx: ReturnType<Modes["escapeContextFor"]> | null = null;
    for (const text of shellTexts) {
      if (!k.modes.mayEscape(text)) continue;
      ctx ??= k.modes.escapeContextFor(strict.mode, cwd, repo.repo_root, now, platform);
      const e = k.modes.escapeCommand(text, ctx);
      if (e) return e;
    }
  }
  // A held call needs align-d to record and approve it, so offline a call a lock would hold is stopped too.
  for (const r of effective) if (k.modes.modeVerdict(r, caps, pass).decision !== "allow") return FALLBACK_TEXT;
  return unread();
}

/**
 * The lane workstream of a folder laid out as a lane (<repo>.worktrees/<name>): <name>@lane/<name>, else null. The
 * .worktrees suffix is matched without case, as ingest.ts sessionWorkstream does.
 */
function laneWorkstreamOf(root: string | null): string | null {
  if (typeof root !== "string" || !root) return null;
  const name = path.basename(root);
  if (!name || !path.basename(path.dirname(root)).toLowerCase().endsWith(".worktrees")) return null;
  return `${name}@lane/${name}`;
}
