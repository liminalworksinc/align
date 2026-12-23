// Missions: one unit of work that every session working on it shares, whichever harness runs it (spec 5.1).
//
// A session resolves to a mission deterministically, so align-d and the CLI always compute the same id:
//   1. In a git repository: key `git:<realpath of the git common dir>@<branch>` (`(detached)` with no branch), so every
//      worktree of one repository on one branch is one mission, and another branch is another mission.
//   2. Outside git: the project whose path prefix holds the folder, key `proj:<project_id>`.
//   3. Else the slug of the session's first genuine prompt; no mission until there is one. In the home folder (or with no
//      folder) the key is `slug:<slug>`; in any other folder it is `slug:<slug>@<canonical folder>`, so two unrelated
//      folders whose first prompts start alike ("run the tests") never share a mission, its handoff or its messages.
// Before all of these (PR 4 task 7a, D35): a folder inside a live lane's worktree resolves to that lane's mission (the
// mission that made the lane), so a session working in a lane is filed under the delegating mission, and a
// mission-scoped lock holds there too. Its own key (git:<common dir>@lane/<name>) would be a new mission no lock names.
// The id is "ms_" + the first 16 hex of sha256(key). Rows are created with INSERT OR IGNORE, so two writers (align-d
// and the CLI) never make two rows. Titles are plain words and never the account folder's name (D7).
//
// This module is the only writer of the missions table's row creation, title, status, archive and updated_at (D13).
// No child process, no network.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt } from "../db/open.ts";
import { scrubPrefix } from "../scrub.ts";
import { DAY } from "../time.ts";
import { gitCommonDirFor, gitDirFor, clearCommonDirCache, resolveRepo } from "../workstream.ts";
import { laneForPath } from "./lanes.ts";
import { isBroadPrefix } from "./prefixes.ts";

export const MISSION_ID = /^ms_[a-f0-9]{16}$/;
export type MissionStatus = "active" | "waiting_human" | "stalled" | "paused" | "done" | "archived";
export type HarnessId = "claude-code" | "codex" | "antigravity" | "cursor" | "gemini-cli" | "opencode";

/** The session statuses that count as live (the same set as engine/mailbox.ts LIVE). */
export const LIVE_STATUSES: readonly string[] = ["active", "waiting_for_input", "paused", "idle"];
const LIVE_SQL = "('active','waiting_for_input','paused','idle')";
/** A session counts as live on its mission only when it was active this recently (no writer sets 'ended'). */
export const MISSION_LIVE_WINDOW_MS = DAY;
/** Sessions this recent with no mission are given one by the background backfill. */
export const BACKFILL_WINDOW_MS = 7 * DAY;
const PROJECT_CACHE_MS = 10_000;
const DETACHED = "(detached)";
const SLUG_MAX = 40;
const SLUG_WORDS = 4;
const SLUG_WORD_MAX = 20;

export interface MissionKey {
  /** "git:<canonical common dir>@<branch or (detached)>" | "proj:<project_id>" | "slug:<slug>" | "slug:<slug>@<canonical folder>" */
  key: string;
  /** "ms_" + the first 16 hex of sha256(key) */
  mission_id: string;
  /** Plain words, never the account folder's name. */
  title: string;
  repo_root: string | null;
  git_branch: string | null;
  project_id: string | null;
}

export interface MissionRow {
  mission_id: string;
  title: string;
  repo_root: string | null;
  git_branch: string | null;
  project_id: string | null;
  status: MissionStatus;
  verify_cmd: string | null;
  created_at: number;
  updated_at: number;
}

export interface MissionSummary {
  mission_id: string;
  title: string;
  status: MissionStatus;
  repo_root: string | null;
  git_branch: string | null;
  project_id: string | null;
  /** The newest last_active_at of the mission's sessions. */
  last_active_at: number;
  /** Per harness: sessions live now (live status, active within 24 h) and all sessions ever. */
  sessions: { harness: string; live: number; total: number }[];
}

export interface MissionSessionRow {
  session_id: string;
  harness: string;
  status: string;
  cwd: string | null;
  workstream_id: string;
  last_active_at: number;
  model: string | null;
}

export interface MissionContext {
  repo_root: string | null;
  git_branch: string | null;
  cwd: string | null;
  session_goal?: string | null;
}

/**
 * Calls of resolveMission since the process started, and how many of them read the live lanes (laneMission): tests
 * read the differences to prove the hot path skips them.
 */
export const missionCounters = { resolves: 0, laneLookups: 0 };

export function missionIdForKey(key: string): string {
  return `ms_${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/** The account folder's name, lower-cased: never a title or a slug word. */
function homeName(): string {
  return path.basename(os.homedir()).toLowerCase();
}

/** A title that would show the account folder's name is replaced by `fallback`. */
function safeTitle(title: string, fallback: string): string {
  const h = homeName();
  if (!h) return title;
  const words = title.toLowerCase().split(/[^a-z0-9._-]+/);
  return words.includes(h) || title.toLowerCase() === h ? fallback : title;
}

/** The folder name a repository's missions are titled by: the main checkout's folder, or a bare repository's name. */
function repoFolderName(commonDir: string, platform: NodeJS.Platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = p.basename(commonDir);
  if ((platform === "win32" ? base.toLowerCase() : base) === ".git") return p.basename(p.dirname(commonDir)) || "repository";
  return base.replace(/\.git$/i, "") || "repository";
}

/** Pure: the key for a repo session. commonDir must already be canonical (realpath). win32 keys are lower-cased. */
export function repoMissionKey(commonDir: string, repoRoot: string, branch: string | null, platform: NodeJS.Platform = process.platform): MissionKey {
  const keyPath = platform === "win32" ? commonDir.toLowerCase() : commonDir;
  const key = `git:${keyPath}@${branch || DETACHED}`;
  const shown = branch || "detached";
  const title = safeTitle(`${repoFolderName(commonDir, platform)} (${shown})`, `repository (${shown})`);
  return { key, mission_id: missionIdForKey(key), title, repo_root: repoRoot, git_branch: branch || null, project_id: null };
}

/** Pure: the key for a folder session matched to a project prefix. */
export function projectMissionKey(projectId: string, label: string): MissionKey {
  const key = `proj:${projectId}`;
  const clean = label.replace(/\s+/g, " ").trim().slice(0, 80) || "project";
  return { key, mission_id: missionIdForKey(key), title: safeTitle(clean, "project"), repo_root: null, git_branch: null, project_id: projectId };
}

/** Words that say nothing about the work. "redacted" is the scrubber's marker. */
const STOP_WORDS = new Set([
  "a", "an", "the", "to", "of", "for", "in", "on", "at", "by", "with", "and", "or", "but", "is", "are", "was", "were", "be",
  "been", "it", "its", "this", "that", "these", "those", "please", "pls", "can", "could", "would", "should", "will", "you",
  "your", "i", "im", "me", "my", "we", "our", "us", "from", "into", "as", "so", "do", "does", "just", "let", "lets", "now",
  "then", "some", "any", "there", "here", "about", "up", "also", "hey", "hi", "ok", "okay", "thanks", "thank", "via", "if",
  "what", "how", "why", "when", "where", "which", "not", "no", "yes", "need", "want", "like", "get", "make", "sure", "redacted",
]);

/** Where a prompt's words break: anything but a letter, a combining mark or a digit, in any script. */
const NOT_WORD = /[^\p{L}\p{M}\p{N}]+/u;

/**
 * Pure: a short slug of a prompt: its lower-case words, in any script (a prompt in Japanese, Russian or with accented
 * letters gets a slug and a mission too), with stop words, numbers, paths, addresses and long tokens dropped, the first
 * 4 kept, joined by "-", at most 40 characters. A word over 20 characters is dropped when it has ASCII letters or
 * digits (a hash, a key or a run-together identifier) and otherwise cut to its first 20 (a sentence in a script
 * written without spaces is one word). Null when nothing is left.
 */
export function promptSlug(goal: string | null | undefined): string | null {
  if (typeof goal !== "string" || !goal.trim()) return null;
  const home = homeName();
  const chars = (w: string): number => Array.from(w).length;
  const words: string[] = [];
  for (const raw of scrubPrefix(goal, 4096).normalize("NFKC").split(/\s+/u)) {
    // A path, URL or address names folders and accounts, not the work.
    if (!raw || /[\\/~@]|:\/\//.test(raw)) continue;
    const token = raw.toLowerCase();
    if (token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "") === home) continue;
    for (const part of token.split(NOT_WORD)) {
      let w = part.replace(/^\p{M}+/u, "");
      if (chars(w) > SLUG_WORD_MAX) {
        if (/[a-z0-9]/.test(w)) continue;
        w = Array.from(w).slice(0, SLUG_WORD_MAX).join("");
      }
      if (chars(w) < 2 || STOP_WORDS.has(w) || w === home || /^\p{N}+$/u.test(w)) continue;
      words.push(w);
      if (words.length === SLUG_WORDS) break;
    }
    if (words.length === SLUG_WORDS) break;
  }
  while (words.length && chars(words.join("-")) > SLUG_MAX) words.pop();
  return words.length ? words.join("-") : null;
}

/**
 * The platform and home folder that folder rules compare on: this machine's by default. Tests pass win32 (or another
 * platform) on any machine, so the Windows rules (letter case ignored, path.win32 separators and roots) run in CI too.
 */
export interface FolderSys {
  platform: NodeJS.Platform;
  home: string;
}
export const hostFolderSys = (): FolderSys => ({ platform: process.platform, home: os.homedir() });
/** The path functions of a FolderSys's platform. */
export const folderPaths = (sys: FolderSys): typeof path.posix => (sys.platform === "win32" ? path.win32 : path.posix);

/**
 * A folder as one spelling: symlinks resolved when it exists, lower case on Windows. Only a path of this machine's own
 * platform is looked up on disk; another platform's path (a test's win32 folder on a POSIX runner) is only resolved.
 */
export function canonicalFolder(dir: string, sys: FolderSys = hostFolderSys()): string {
  let out: string | null = null;
  if (sys.platform === process.platform) {
    try {
      out = fs.realpathSync.native(dir);
    } catch {
      out = null;
    }
  }
  out ??= folderPaths(sys).resolve(dir);
  return sys.platform === "win32" ? out.toLowerCase() : out;
}

/**
 * The key of a slug mission: `slug:<slug>` for the home folder or no folder, else `slug:<slug>@<canonical folder>`.
 * The title is the slug's words either way (it never shows the folder).
 */
export function slugMissionKey(slug: string, cwd?: string | null, sys: FolderSys = hostFolderSys()): MissionKey {
  const folder = cwd ? canonicalFolder(cwd, sys) : null;
  const key = folder && folder !== canonicalFolder(sys.home, sys) ? `slug:${slug}@${folder}` : `slug:${slug}`;
  return { key, mission_id: missionIdForKey(key), title: slug.split("-").join(" "), repo_root: null, git_branch: null, project_id: null };
}

// ---- project prefixes (10 s cache per database) ----

interface ProjectPrefixes {
  project_id: string;
  label: string;
  prefixes: string[];
}
let projectCache = new WeakMap<Db, { at: number; rows: ProjectPrefixes[] }>();

function projectPrefixes(db: Db, now: number): ProjectPrefixes[] {
  const hit = projectCache.get(db);
  if (hit && Math.abs(now - hit.at) < PROJECT_CACHE_MS) return hit.rows;
  const rows: ProjectPrefixes[] = [];
  for (const r of stmt(db, "SELECT project_id, label, path_prefixes_json FROM projects ORDER BY project_id").all() as { project_id: string; label: string; path_prefixes_json: string }[]) {
    let list: unknown;
    try {
      list = JSON.parse(r.path_prefixes_json);
    } catch {
      continue;
    }
    if (!Array.isArray(list)) continue;
    // Windows folders arrive with backslashes; prefixes compare with "/" (engine/projects.ts matchPrefix).
    const prefixes = list.filter((p): p is string => typeof p === "string" && !!p).map((p) => p.replaceAll("\\", "/"));
    if (prefixes.length) rows.push({ project_id: r.project_id, label: r.label, prefixes });
  }
  projectCache.set(db, { at: now, rows });
  return rows;
}

/**
 * The same rule as engine/projects.ts matchPrefix (an entry ending in "/" matches every path beneath it, any other
 * entry matches exactly, broad prefixes never match), kept here because projects.ts imports node:child_process and
 * this module sits on the ingest hot path. test/supervision/mc-missions.test.ts checks the two agree.
 */
export function missionPrefixMatch(prefixes: string[], candidate: string): string | null {
  let best: string | null = null;
  for (const p of prefixes) {
    if (isBroadPrefix(p)) continue;
    const hit = p.endsWith("/") ? (candidate + "/").startsWith(p) : candidate === p;
    if (hit && (!best || p.length > best.length)) best = p;
  }
  return best;
}

function projectFor(db: Db, cwd: string, now: number): ProjectPrefixes | null {
  const c = cwd.replaceAll("\\", "/");
  let best: { row: ProjectPrefixes; len: number } | null = null;
  for (const row of projectPrefixes(db, now)) {
    const hit = missionPrefixMatch(row.prefixes, c);
    if (hit && (!best || hit.length > best.len)) best = { row, len: hit.length };
  }
  return best?.row ?? null;
}

// ---- resolution ----

/** The key a session context resolves to, without touching the database rows. Null when it has none yet. */
export function missionKeyFor(db: Db, ctx: MissionContext, now: number, sys: FolderSys = hostFolderSys()): MissionKey | null {
  if (ctx.repo_root) {
    // Only the repository at repo_root itself: a stale root must not borrow an enclosing repository's mission.
    let common: string | null = null;
    try {
      common = gitDirFor(ctx.repo_root) ? gitCommonDirFor(ctx.repo_root, now) : null;
    } catch {
      common = null; // an unreadable .git pointer file
    }
    if (common) return repoMissionKey(common, ctx.repo_root, ctx.git_branch, sys.platform);
    // A repository Align cannot read (gone, or reported by a remote client): key on the root it was given.
    return repoMissionKey(folderPaths(sys).resolve(ctx.repo_root), ctx.repo_root, ctx.git_branch, sys.platform);
  }
  if (ctx.cwd) {
    const proj = projectFor(db, ctx.cwd, now);
    if (proj) return projectMissionKey(proj.project_id, proj.label);
  }
  const slug = promptSlug(ctx.session_goal ?? null);
  return slug ? slugMissionKey(slug, ctx.cwd, sys) : null;
}

function insertMission(db: Db, k: MissionKey, now: number): void {
  stmt(db,
    `INSERT OR IGNORE INTO missions (mission_id, title, repo_root, git_branch, project_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
  ).run(k.mission_id, k.title, k.repo_root, k.git_branch, k.project_id, now, now);
}

/**
 * The mission for a session context, creating its row when new (INSERT OR IGNORE). Null when the session has no
 * repository, no project folder and no genuine prompt yet. No child process, no network.
 */
export function resolveMission(db: Db, ctx: MissionContext, now: number): string | null {
  missionCounters.resolves++;
  const lane = laneMission(db, ctx.cwd ?? ctx.repo_root);
  if (lane) return lane;
  const k = missionKeyFor(db, ctx, now);
  if (!k) return null;
  insertMission(db, k, now);
  return k.mission_id;
}

/**
 * Whether `folder` could be inside a lane worktree: every lane's folder is <parent>/<base>.worktrees/<name>
 * (lanes.ts worktreeFor, the only way a lane row is written), so a path with no segment ending in ".worktrees"
 * (case folded, both separators, so it never drops a folder darwin or win32 would match) cannot be.
 */
export function mayBeInLane(folder: string): boolean {
  return folder.toLowerCase().split(/[\\/]/).some((segment) => segment.endsWith(".worktrees"));
}

/**
 * The mission of the live lane whose worktree holds `folder` (laneForPath, this machine's path rules), when that
 * mission's row exists; else null. A folder that cannot be in a lane (mayBeInLane) costs no query: resolveMission runs
 * on every event of a session that has no mission yet. Otherwise one prepared SELECT of the live lanes; no file reads.
 */
function laneMission(db: Db, folder: string | null): string | null {
  if (!folder || !mayBeInLane(folder)) return null;
  missionCounters.laneLookups++;
  const lane = laneForPath(db, folder, process.platform);
  if (!lane) return null;
  return stmt(db, "SELECT 1 FROM missions WHERE mission_id = ?").get(lane.mission_id) ? lane.mission_id : null;
}

/** The mission of a repository and branch (for the CLI's `align handoff <folder>`). Null outside a repository. */
export function ensureMission(db: Db, ctx: { repo_root: string; git_branch: string | null }, now = Date.now()): string | null {
  if (!ctx.repo_root) return null;
  return resolveMission(db, { repo_root: ctx.repo_root, git_branch: ctx.git_branch, cwd: ctx.repo_root }, now);
}

/** How far back a folder's sessions are searched for its mission when the folder's key names none. */
export const FOLDER_LOOKBACK_MS = 7 * DAY;
/** Sessions read for a folder lookup, newest first. */
const FOLDER_LOOKUP_ROWS = 500;

/**
 * The spellings of a folder and of the folders above it, each with its distance from the folder (0 for the folder).
 * Two spellings: as given (resolved) and canonical (symlinks resolved), both lower case on Windows. The climb stops
 * before the home folder, the folder that holds it (C:\Users, /Users, /home), and a filesystem or drive root, which
 * stand for no one piece of work. Paths are read with `sys`'s platform rules (path.win32 for win32).
 */
export function folderChain(folder: string, sys: FolderSys = hostFolderSys()): Map<string, number> {
  const p = folderPaths(sys);
  const fold = (d: string): string => (sys.platform === "win32" ? d.toLowerCase() : d);
  // The home folder in both spellings too, so the climb stops there whichever spelling it is on.
  const homes = new Set([fold(p.resolve(sys.home)), canonicalFolder(sys.home, sys)].flatMap((h) => [h, p.dirname(h)]));
  const broad = (d: string): boolean => d === p.dirname(d) || homes.has(d);
  const out = new Map<string, number>();
  for (const start of [p.resolve(folder), canonicalFolder(folder, sys)]) {
    let d = fold(start);
    for (let depth = 0; depth < 64; depth++) {
      if (depth > 0 && broad(d)) break;
      if (!out.has(d) || out.get(d)! > depth) out.set(d, depth);
      const up = p.dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return out;
}

/**
 * The mission a folder works on (`align handoff [folder]`, MCP align_handoff with a cwd): a live lane's mission for a
 * folder in that lane's worktree (when no branch is named); else the key its repository and
 * branch, or its project folder, resolve to; else the mission of the newest session within FOLDER_LOOKBACK_MS that
 * worked in that folder or the nearest folder above it (session folder or repository root), compared in both
 * spellings folderChain gives, so `/tmp/x` finds sessions recorded as `/private/tmp/x` and a subfolder finds its
 * session's mission. `branch`, when given, names a branch of the folder's repository and only the key counts.
 */
export function missionForFolder(db: Db, folder: string, now: number, branch: string | null = null, sys: FolderSys = hostFolderSys()): MissionRow | null {
  // A lane's folder works on the lane's mission, as resolveMission files its sessions (PR 4 task 7a).
  if (branch === null && sys.platform === process.platform) {
    const lane = laneMission(db, folder);
    if (lane) return getMission(db, lane);
  }
  // Git state is read from this machine's folders; another platform's path (a test's win32 folder) has none here.
  const repo = sys.platform === process.platform ? resolveRepo(folder, now) : { repo_root: null, git_branch: null };
  const key = missionKeyFor(db, { repo_root: repo.repo_root, git_branch: branch ?? repo.git_branch, cwd: folder }, now, sys);
  const byKey = key ? getMission(db, key.mission_id) : null;
  if (byKey || branch !== null) return byKey;
  const chain = folderChain(folder, sys);
  const p = folderPaths(sys);
  const fold = (d: string | null): string | null => (d == null ? null : sys.platform === "win32" ? p.resolve(d).toLowerCase() : p.resolve(d));
  const rows = stmt(db,
    `SELECT mission_id, cwd, repo_root FROM sessions WHERE last_active_at >= ? AND mission_id IS NOT NULL
     ORDER BY last_active_at DESC, session_id LIMIT ${FOLDER_LOOKUP_ROWS}`,
  ).all(now - FOLDER_LOOKBACK_MS) as { mission_id: string; cwd: string | null; repo_root: string | null }[];
  let best: { depth: number; mission_id: string } | null = null;
  for (const r of rows) {
    for (const where of [fold(r.cwd), fold(r.repo_root)]) {
      const depth = where == null ? undefined : chain.get(where);
      // Rows come newest first, so an equally near older session never replaces a newer one.
      if (depth !== undefined && (!best || depth < best.depth)) best = { depth, mission_id: r.mission_id };
    }
    if (best?.depth === 0) break;
  }
  return best ? getMission(db, best.mission_id) : null;
}

/** Record activity on a mission (the handoff refresh loop calls this; it never writes the missions table itself). */
export function touchMission(db: Db, mission_id: string, now: number): boolean {
  return Number(stmt(db, "UPDATE missions SET updated_at = ? WHERE mission_id = ? AND updated_at < ?").run(now, mission_id, now).changes) > 0;
}

export function getMission(db: Db, mission_id: string): MissionRow | null {
  if (!MISSION_ID.test(mission_id)) return null;
  const r = stmt(db, "SELECT mission_id, title, repo_root, git_branch, project_id, status, verify_cmd, created_at, updated_at FROM missions WHERE mission_id = ?").get(mission_id) as
    | MissionRow
    | undefined;
  return r ? { ...r } : null;
}

export function missionForSession(db: Db, session_id: string): string | null {
  const r = stmt(db, "SELECT mission_id FROM sessions WHERE session_id = ?").get(session_id) as { mission_id: string | null } | undefined;
  return r?.mission_id ?? null;
}

/**
 * Missions with session activity since `since`, newest first, with per-harness live and total session counts.
 * Archived missions are left out unless asked for.
 */
export function listMissions(db: Db, opts: { since: number; includeArchived?: boolean; limit?: number }, now: number): MissionSummary[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const recent = stmt(db,
    `SELECT mission_id, MAX(last_active_at) AS last FROM sessions
     WHERE last_active_at >= ? AND mission_id IS NOT NULL GROUP BY mission_id ORDER BY last DESC`,
  ).all(opts.since) as { mission_id: string; last: number }[];
  const out: MissionSummary[] = [];
  for (const r of recent) {
    if (out.length >= limit) break;
    const m = getMission(db, r.mission_id);
    if (!m || (m.status === "archived" && !opts.includeArchived)) continue;
    const counts = stmt(db,
      `SELECT harness, COUNT(*) AS total,
         SUM(CASE WHEN status IN ${LIVE_SQL} AND last_active_at >= ? THEN 1 ELSE 0 END) AS live
       FROM sessions WHERE mission_id = ? GROUP BY harness ORDER BY harness`,
    ).all(now - MISSION_LIVE_WINDOW_MS, m.mission_id) as { harness: string; total: number; live: number | null }[];
    out.push({
      mission_id: m.mission_id, title: m.title, status: m.status, repo_root: m.repo_root, git_branch: m.git_branch, project_id: m.project_id,
      last_active_at: r.last,
      sessions: counts.map((c) => ({ harness: c.harness, live: Number(c.live ?? 0), total: Number(c.total) })),
    });
  }
  return out;
}

/**
 * A person's archive: the mission leaves `listMissions` until new work joins it (reopenArchived). Only the CLI calls
 * it (no MCP path). False when unknown.
 */
export function archiveMission(db: Db, mission_id: string, now: number): boolean {
  if (!getMission(db, mission_id)) return false;
  stmt(db, "UPDATE missions SET status = 'archived', updated_at = MAX(updated_at, ?) WHERE mission_id = ? AND status <> 'archived'").run(now, mission_id);
  return true;
}

/**
 * New work joined an archived mission (a session started on it, or moved onto its repository and branch): it is active
 * again, so `align mission list` shows that work. The id comes from the repository and branch, so archiving cannot
 * keep later sessions there out of the list. True when the mission was archived.
 */
export function reopenArchived(db: Db, mission_id: string | null, now: number): boolean {
  if (!mission_id) return false;
  return Number(stmt(db, "UPDATE missions SET status = 'active', updated_at = MAX(updated_at, ?) WHERE mission_id = ? AND status = 'archived'").run(now, mission_id).changes) > 0;
}

/**
 * Live sessions of a mission (live status and active in the last 24 h), newest first, optionally of one harness
 * (aliases accepted). An unknown harness name matches nothing.
 */
export function missionSessions(db: Db, mission_id: string, harness: string | null, now: number): MissionSessionRow[] {
  const h = harness == null ? null : normalizeHarness(harness);
  if (harness != null && !h) return [];
  const sql = `SELECT session_id, harness, status, cwd, workstream_id, last_active_at, model FROM sessions
     WHERE mission_id = ? AND last_active_at >= ? AND status IN ${LIVE_SQL}${h ? " AND harness = ?" : ""}
     ORDER BY last_active_at DESC, session_id`;
  const args: (string | number)[] = [mission_id, now - MISSION_LIVE_WINDOW_MS];
  if (h) args.push(h);
  return (stmt(db, sql).all(...args) as unknown as MissionSessionRow[]).map((r) => ({ ...r }));
}

const HARNESS_ALIASES: Record<string, HarnessId> = {
  claude: "claude-code", "claude-code": "claude-code", claude_code: "claude-code", claudecode: "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  cursor: "cursor",
  gemini: "gemini-cli", "gemini-cli": "gemini-cli", gemini_cli: "gemini-cli",
  opencode: "opencode",
};

/** The stored harness id for a name a person or agent types: "claude" is "claude-code", "gemini" is "gemini-cli". */
export function normalizeHarness(name: string | null | undefined): HarnessId | null {
  if (typeof name !== "string") return null;
  return HARNESS_ALIASES[name.trim().toLowerCase()] ?? null;
}

// ---- background backfill ----

/** Per database: where the last slice stopped, so sessions that resolve to nothing never starve the rest. */
let backfillCursor = new WeakMap<Db, { ts: number; id: string }>();

/**
 * Give mission ids to sessions active in the last 7 days that have none, at most `limit` per call, newest first.
 * Returns how many rows were updated. A session that still resolves to nothing is passed over until the next round.
 */
export function backfillMissionSlice(db: Db, now: number, limit = 50): number {
  const since = now - BACKFILL_WINDOW_MS;
  const cur = backfillCursor.get(db);
  const rows = (cur
    ? stmt(db,
        `SELECT session_id, repo_root, git_branch, cwd, session_goal, last_active_at FROM sessions
         WHERE mission_id IS NULL AND last_active_at >= ? AND (last_active_at < ? OR (last_active_at = ? AND session_id < ?))
         ORDER BY last_active_at DESC, session_id DESC LIMIT ?`,
      ).all(since, cur.ts, cur.ts, cur.id, limit)
    : stmt(db,
        `SELECT session_id, repo_root, git_branch, cwd, session_goal, last_active_at FROM sessions
         WHERE mission_id IS NULL AND last_active_at >= ? ORDER BY last_active_at DESC, session_id DESC LIMIT ?`,
      ).all(since, limit)) as { session_id: string; repo_root: string | null; git_branch: string | null; cwd: string | null; session_goal: string | null; last_active_at: number }[];
  let updated = 0;
  for (const r of rows) {
    const mission_id = resolveMission(db, { repo_root: r.repo_root, git_branch: r.git_branch, cwd: r.cwd, session_goal: r.session_goal }, now);
    if (mission_id) updated += Number(stmt(db, "UPDATE sessions SET mission_id = ? WHERE session_id = ? AND mission_id IS NULL").run(mission_id, r.session_id).changes);
  }
  // A short slice reached the end of the window: the next call starts again from the newest session.
  if (rows.length < limit) backfillCursor.delete(db);
  else {
    const last = rows[rows.length - 1];
    backfillCursor.set(db, { ts: last.last_active_at, id: last.session_id });
  }
  return updated;
}

/** Test seam: forget the project prefixes, the backfill position and the git common dirs. */
export function clearMissionCaches(): void {
  projectCache = new WeakMap();
  backfillCursor = new WeakMap();
  clearCommonDirCache();
}

/** How long project prefixes are cached per database. */
export const MISSION_PROJECT_CACHE_MS = PROJECT_CACHE_MS;
