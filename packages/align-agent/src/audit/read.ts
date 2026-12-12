// Reading the person's own Claude Code and Codex session records for `align audit`.
// Files only: no network, no child process. Nested subagent logs (<session>/subagents/) are never opened, and
// symbolic links are not followed. Each log is read a line at a time and only its timestamps, working folder and
// human turns are kept, so a very large log costs time, not memory. A file or folder that cannot be read is counted
// in the diagnostics and skipped; it never stops the run.

import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readSync, statSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { classifyClaudeLine, classifyCodexLine, codexSessionMeta, type HumanTurn, type LineClass } from "./human-turns.ts";

export interface Session {
  /** sha256 of the file path, first 12 hex: never the path itself. */
  id: string;
  tool: "claude" | "codex";
  /** The repo or folder the session ran in (basename of its cwd). Shown only with --show-text. */
  project: string;
  /** Absolute cwd when the log records one; used to locate that project's instruction files. */
  cwd: string | null;
  /** `borrowed` marks a turn whose own timestamp was missing or invalid and took a neighbour's. */
  turns: (HumanTurn & { at: number; borrowed?: true })[];
  /** Every valid timestamp in the file, ascending: the activity timeline the cost window is measured on. */
  activity: number[];
}

export interface ReadDiagnostics {
  /** Logs opened, or found but not openable. */
  filesSeen: number;
  sessionsRead: number;
  /** Why a log was not counted as a session, by reason: automated, subagent, forked_replay, no_human_turns,
   *  outside_window, unreadable, no_timestamps. */
  skipped: Record<string, number>;
  partiallyRead: number;
  /** Lines that were not a JSON object, or were too long to parse. */
  malformedLines: number;
  /** Human turns, in the sessions that were kept, whose own timestamp was missing or invalid. */
  untimedTurns: number;
  /** Log folders that exist but could not be listed (for example permission denied). */
  unreadableFolders: number;
}

/** A single line longer than this is not parsed: it is counted as unreadable and the rest of the log is still read. */
export const MAX_LINE_CHARS = 32 * 1024 * 1024;
const DAY = 86_400_000;

const hashId = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 12);
const skip = (diag: ReadDiagnostics, why: string) => { diag.skipped[why] = (diag.skipped[why] ?? 0) + 1; };
const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** Call `onLine` for each line of a file without holding the file in memory. `onLine` returns false to stop early.
 *  Returns false when the file cannot be opened or read to the point it was needed. */
function eachLine(path: string, onLine: (line: string) => boolean | void): boolean {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return false; }
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const parts = (carry + decoder.write(buf.subarray(0, n))).split("\n");
      carry = parts.pop() ?? "";
      for (const p of parts) if (onLine(p) === false) return true;
    }
    carry += decoder.end();
    if (carry) onLine(carry);
    return true;
  } catch {
    return false;
  } finally {
    try { closeSync(fd); } catch { /* nothing to do */ }
  }
}

type RawTurn = HumanTurn & { at: number; line: number; borrowed?: true };
interface Scan { turns: RawTurn[]; lineTimes: number[]; automated: number; cwd: string | null; stopped: string | null }

/** One pass over a log: classify each object line and keep only timestamps, the working folder and human turns.
 *  `onFirst` sees the first object line and may return a reason to stop reading (a Codex rollout to skip). */
function scan(path: string, classify: (l: Record<string, unknown>) => LineClass, latest: number, diag: ReadDiagnostics, onFirst?: (l: Record<string, unknown>) => string | null): Scan | null {
  const out: Scan = { turns: [], lineTimes: [], automated: 0, cwd: null, stopped: null };
  let payloadCwd: string | null = null;
  let bad = 0;
  const time = (v: unknown) => { const n = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(n) && n <= latest ? n : NaN; };
  const ok = eachLine(path, (line) => {
    if (!line.trim()) return;
    if (line.length > MAX_LINE_CHARS) { bad++; return; }
    let l: Record<string, unknown>;
    try {
      const v = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v)) { bad++; return; }
      l = v;
    } catch { bad++; return; }
    const i = out.lineTimes.length;
    if (i === 0 && onFirst) { out.stopped = onFirst(l); if (out.stopped) return false; }
    out.lineTimes.push(time(l.timestamp));
    if (out.cwd === null && typeof l.cwd === "string") out.cwd = l.cwd;
    const pc = (l.payload as Record<string, unknown> | undefined)?.cwd;
    if (payloadCwd === null && typeof pc === "string") payloadCwd = pc;
    const k = classify(l);
    if (k.kind === "turn") out.turns.push({ ...k.turn, at: time(k.turn.ts), line: i });
    if (k.kind === "automated") out.automated++;
  });
  if (!ok) return null;
  if (bad) { diag.partiallyRead++; diag.malformedLines += bad; }
  out.cwd ??= payloadCwd;
  return out;
}

/** Give a turn with no valid timestamp the nearest valid one before it in the log, else the first one after it, a
 *  millisecond later for each such turn so it still sorts after the line it borrowed from. Returns false when the log
 *  has no valid timestamp at all, so nothing in it can be placed in time. */
function placeTurns(s: Scan): boolean {
  if (!s.lineTimes.some(Number.isFinite)) return false;
  let bump = 0;
  for (const t of s.turns) {
    if (Number.isFinite(t.at)) continue;
    let at = NaN;
    for (let i = t.line; i >= 0 && !Number.isFinite(at); i--) at = s.lineTimes[i];
    for (let i = t.line + 1; i < s.lineTimes.length && !Number.isFinite(at); i++) at = s.lineTimes[i];
    t.at = at + ++bump;
    t.borrowed = true;
  }
  return true;
}

function finish(id: string, tool: Session["tool"], s: Scan, fallbackProject: string): Session {
  // A worktree's folder name says little; name the repo above .claude/worktrees or .worktrees when present.
  const project = s.cwd ? basename(s.cwd.replace(/\/\.(?:claude\/)?worktrees\/[^/]+.*$/, "")) : fallbackProject;
  return {
    id, tool, project, cwd: s.cwd,
    turns: s.turns.map(({ line: _line, ...t }) => t),
    activity: s.lineTimes.filter(Number.isFinite).sort((a, b) => a - b),
  };
}

function readClaude(path: string, projectDir: string, latest: number, diag: ReadDiagnostics): Session | null {
  const s = scan(path, (l) => classifyClaudeLine(l), latest, diag);
  if (!s) { skip(diag, "unreadable"); return null; }
  if (!s.turns.length) { skip(diag, s.automated ? "automated" : "no_human_turns"); return null; }
  if (!placeTurns(s)) { skip(diag, "no_timestamps"); return null; }
  return finish(hashId(path), "claude", s, projectDir.replace(/^-Users-[^-]+-/, ""));
}

function readCodex(path: string, latest: number, diag: ReadDiagnostics): Session | null {
  const s = scan(path, classifyCodexLine, latest, diag, (first) => codexSessionMeta(first)?.skip ?? null);
  if (!s) { skip(diag, "unreadable"); return null; }
  if (s.stopped) { skip(diag, s.stopped); return null; }
  if (!s.turns.length) { skip(diag, "no_human_turns"); return null; }
  if (!placeTurns(s)) { skip(diag, "no_timestamps"); return null; }
  return finish(hashId(path), "codex", s, "codex");
}

interface Candidate { path: string; mtime: number; tool: Session["tool"]; project: string }

/** Entries of a folder; an absent folder is empty, any other failure is counted as a folder that could not be read. */
function list(dir: string, diag: ReadDiagnostics): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }); } catch (e) { if (!absent(e)) diag.unreadableFolders++; return []; }
}

/** A log file's modification time. A file that vanished is ignored; any other failure is a log seen but unreadable. */
function addLog(path: string, tool: Session["tool"], project: string, out: Candidate[], diag: ReadDiagnostics): void {
  try {
    out.push({ path, mtime: statSync(path).mtimeMs, tool, project });
  } catch (e) {
    if (!absent(e)) { diag.filesSeen++; skip(diag, "unreadable"); }
  }
}

/** Rollouts under the Codex sessions folder. Symbolic links are not followed, so a link cannot make a session count twice. */
function walkCodex(dir: string, out: Candidate[], diag: ReadDiagnostics, depth = 0): void {
  if (depth > 8) return;
  for (const e of list(dir, diag)) {
    if (e.isDirectory()) walkCodex(join(dir, e.name), out, diag, depth + 1);
    else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) addLog(join(dir, e.name), "codex", "codex", out, diag);
  }
}

export interface ReadOptions {
  /** `<claude config dir>/projects` and `<codex home>/sessions`, from resolvePaths(), so overrides and tests apply. */
  claudeProjects: string;
  codexSessions: string;
  /** Either a window in days, or the most recent `last` sessions that have a human turn in them. */
  days?: number;
  last?: number;
  now?: number;
}

/** Sessions from Claude Code (top level of each project only: nested subagent logs are never opened) and Codex.
 *  With `days`, the ones with human turns inside the window. With `last`, the most recent ones by file time, each
 *  read whole. Timestamps more than a day ahead of `now` are treated as invalid. */
export function readSessions(opts: ReadOptions): { sessions: Session[]; diagnostics: ReadDiagnostics } {
  const now = opts.now ?? Date.now();
  const since = opts.days ? now - opts.days * DAY : 0;
  const latest = now + DAY;
  const diag: ReadDiagnostics = { filesSeen: 0, sessionsRead: 0, skipped: {}, partiallyRead: 0, malformedLines: 0, untimedTurns: 0, unreadableFolders: 0 };
  const files: Candidate[] = [];
  for (const proj of list(opts.claudeProjects, diag)) {
    if (!proj.isDirectory()) continue;
    const dir = join(opts.claudeProjects, proj.name);
    for (const f of list(dir, diag)) if (f.isFile() && f.name.endsWith(".jsonl")) addLog(join(dir, f.name), "claude", proj.name, files, diag);
  }
  walkCodex(opts.codexSessions, files, diag);
  files.sort((a, b) => b.mtime - a.mtime);

  const sessions: Session[] = [];
  for (const f of files) {
    if (f.mtime < since) break;
    if (opts.last && sessions.length >= opts.last) break;
    diag.filesSeen++;
    let s = f.tool === "claude" ? readClaude(f.path, f.project, latest, diag) : readCodex(f.path, latest, diag);
    if (!s) continue;
    if (opts.days) {
      // Measure only the window: a long-lived session keeps turns from before it, which would leak older weeks in.
      const turns = s.turns.filter((t) => t.at >= since);
      if (!turns.length) { skip(diag, "outside_window"); continue; }
      s = { ...s, turns, activity: s.activity.filter((t) => t >= since) };
    }
    diag.untimedTurns += s.turns.filter((t) => t.borrowed).length;
    sessions.push(s);
  }
  diag.sessionsRead = sessions.length;
  return { sessions, diagnostics: diag };
}
