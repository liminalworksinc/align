// Reading the person's own Claude Code and Codex session records for `align audit`.
// Files only: no network, no child process, and symbolic links are not followed. Each log is read a line at a time and
// only its timestamps, working folder and human turns are kept, so a very large log costs time, not memory. A file or
// folder that cannot be read is counted in the diagnostics and skipped; it never stops the run. Every log is read on
// every run: which sessions are recent is decided by the person's own turns recorded inside them, never by file times,
// which a copy or a restore changes.
//
// With `spend`, the same pass also counts what the sessions used (usage.ts), and it opens the logs that hold no turn of
// the person's for their token counts only: subagent logs, automated runs and Codex's subagent threads.

import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { AUDIT_LINE_MAX_BYTES } from "../supervision/engine/mc-thresholds.ts";
import { classifyClaudeLine, classifyCodexLine, codexSessionMeta, type HumanTurn, type LineClass } from "./human-turns.ts";
import { spendOf, usageLog, type Requests, type Spend, type UsageLog } from "./usage.ts";

export interface Session {
  /** sha256 of the tool's own session id (or of the file path when the log has none, or when another log with the
   *  same id turned out to be a different session), first 12 hex. */
  id: string;
  tool: "claude" | "codex";
  /** The repo or folder the session ran in (basename of its cwd). Shown only with --show-text. */
  project: string;
  /** Absolute cwd when the log records one; used to locate that project's instruction files. */
  cwd: string | null;
  /** The person's turns, in the window asked for. `borrowed` marks a turn whose own timestamp was missing or invalid
   *  and took a neighbour's. `first` and `afterAgent` are worked out on the whole log before any window is applied:
   *  whether this is the log's first human turn, and whether the agent produced anything since the previous one. */
  turns: SessionTurn[];
  /** Every valid timestamp in the file, ascending: the activity timeline the cost window is measured on. */
  activity: number[];
  /** The session its requests are counted under. Only with `spend`. */
  usageOf?: string;
}

/** `agentAsked`: the agent's last message before the turn ended in an offer or a choice, which a plain "no" answers. */
export type SessionTurn = HumanTurn & { at: number; borrowed?: true; first: boolean; afterAgent: boolean; agentAsked?: true };

export interface ReadDiagnostics {
  /** Logs opened, or found but not openable. */
  filesSeen: number;
  sessionsRead: number;
  /** Why a log was not counted as a session, by reason: automated, subagent, forked_replay, no_human_turns,
   *  outside_window, older_than_requested, duplicate, unreadable, no_timestamps. */
  skipped: Record<string, number>;
  partiallyRead: number;
  /** Lines that were not a JSON object, or were too long to parse. */
  malformedLines: number;
  /** Human turns, in the sessions that were kept, whose own timestamp was missing or invalid. */
  untimedTurns: number;
  /** Log folders that exist but could not be listed (for example permission denied). */
  unreadableFolders: number;
  /** The oldest timestamp in any log read: before it these logs say nothing. Null when no log has one. */
  oldest: number | null;
}

/** A compressed log is unpacked whole, so one that grows past this is counted as unreadable instead. */
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const DAY = 86_400_000;

const hashId = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 12);
const skip = (diag: ReadDiagnostics, why: string) => { diag.skipped[why] = (diag.skipped[why] ?? 0) + 1; };
const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** A file's bytes a piece at a time. A log that Codex has compressed comes unpacked, in one piece. */
function* pieces(path: string): Generator<Buffer> {
  if (path.endsWith(".zst")) { yield zstdDecompressSync(readFileSync(path), { maxOutputLength: MAX_UNPACKED_BYTES }); return; }
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) yield buf.subarray(0, n);
  } finally { closeSync(fd); }
}

/** Call `onLine` for each line of a file without holding the file in memory. `onLine` returns false to stop early.
 *  A line longer than AUDIT_LINE_MAX_BYTES is never held: it is dropped as it is read and reported as `null`. Returns false
 *  when the file cannot be opened or read to the point it was needed. */
export function eachLine(path: string, onLine: (line: string | null) => boolean | void): boolean {
  let held: Buffer[] = []; // the start of a line that goes on in the next piece
  let size = 0; // its length so far, also when it grew too long to be held
  const add = (part: Buffer) => { size += part.length; if (size > AUDIT_LINE_MAX_BYTES) held = []; else held.push(part); };
  const end = () => { const line = size > AUDIT_LINE_MAX_BYTES ? null : Buffer.concat(held).toString("utf8"); held = []; size = 0; return onLine(line); };
  try {
    for (const piece of pieces(path)) {
      let from = 0;
      for (let at; (at = piece.indexOf(10, from)) !== -1; from = at + 1) {
        if (size || at - from > AUDIT_LINE_MAX_BYTES) add(piece.subarray(from, at));
        if ((size ? end() : onLine(piece.toString("utf8", from, at))) === false) return true;
      }
      if (from < piece.length) add(Buffer.from(piece.subarray(from)));
    }
    if (size) end();
    return true;
  } catch { return false; }
}

type RawTurn = SessionTurn & { line: number };
interface Scan { turns: RawTurn[]; lineTimes: number[]; automated: number; cwd: string | null; stopped: string | null; nativeId: string | null }

/** Whether a line is something the agent produced: an assistant message, or a tool call or its result. */
function agentLine(l: Record<string, unknown>): boolean {
  if (l.isSidechain === true) return false;
  if (l.type === "assistant") return true; // Claude Code
  if (l.type !== "response_item") return false; // Codex
  const payload = (l.payload ?? {}) as Record<string, unknown>;
  return payload.type === "message" ? payload.role === "assistant" : typeof payload.type === "string";
}

/** "Does this look right?" asks about the work, so a "no" to it rejects the work. */
const ASKS_ABOUT_ITS_WORK = /\b(?:is|are|does|do) (?:this|that|it|these|those|they)\b[^?]*\b(?:right|correct|better|good|look|read|land|sound|what you|make sense|match)\b(?! to\b)[^?]*\?/i;

/** Whether an agent line's text ends in an offer or a choice: its last line holds a question. Null when the line has no
 *  text, as a tool call has not. The text itself is not kept. */
function endsInQuestion(l: Record<string, unknown>): boolean | null {
  const content = ((l.type === "assistant" ? l.message : l.payload) as Record<string, unknown> | undefined)?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c && (c.type === "text" || c.type === "output_text") && typeof c.text === "string" ? c.text : "")).filter((x) => x.trim()).at(-1) : undefined;
  if (!text?.trim()) return null;
  const last = text.trimEnd().split("\n").at(-1)!;
  return /\?(?=[\s"')\]*_`]|$)/.test(last) && !ASKS_ABOUT_ITS_WORK.test(last);
}

/** One pass over a log: classify each object line and keep only timestamps, the working folder and human turns.
 *  `onFirst` sees the first object line and may return a reason to stop reading (a Codex rollout to skip). */
function scan(path: string, classify: (l: Record<string, unknown>) => LineClass, latest: number, diag: ReadDiagnostics, usage: UsageLog | null, onFirst?: (l: Record<string, unknown>) => string | null): Scan | null {
  const out: Scan = { turns: [], lineTimes: [], automated: 0, cwd: null, stopped: null, nativeId: null };
  let payloadCwd: string | null = null;
  let bad = 0;
  let agentSince = false, asked = false;
  const time = (v: unknown) => { const n = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(n) && n <= latest ? n : NaN; };
  const ok = eachLine(path, (line) => {
    if (out.stopped) { if (line) usage?.line(line); return; }
    if (line === null) { bad++; return; }
    if (!line.trim()) return;
    let l: Record<string, unknown>;
    try {
      const v = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v)) { bad++; return; }
      l = v;
    } catch { bad++; return; }
    const i = out.lineTimes.length;
    usage?.line(line, l);
    if (i === 0 && onFirst) { out.stopped = onFirst(l); if (out.stopped) return usage !== null; }
    const at = time(l.timestamp);
    out.lineTimes.push(at);
    if (at < (diag.oldest ?? Infinity)) diag.oldest = at;
    if (out.nativeId === null) {
      const meta = l.type === "session_meta" ? (l.payload as Record<string, unknown> | undefined) : undefined;
      const id = meta ? (meta.id ?? meta.session_id) : l.sessionId;
      if (typeof id === "string" && id) out.nativeId = id;
    }
    if (out.cwd === null && typeof l.cwd === "string") out.cwd = l.cwd;
    const pc = (l.payload as Record<string, unknown> | undefined)?.cwd;
    if (payloadCwd === null && typeof pc === "string") payloadCwd = pc;
    const k = classify(l);
    if (k.kind === "turn") { out.turns.push({ ...k.turn, at: time(k.turn.ts), line: i, first: out.turns.length === 0, afterAgent: agentSince, ...(agentSince && asked ? { agentAsked: true as const } : {}) }); agentSince = asked = false; }
    else if (agentLine(l)) { agentSince = true; asked = endsInQuestion(l) ?? asked; }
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

function finish(path: string, tool: Session["tool"], s: Scan, fallbackProject: string): Session & { pathId: string } {
  const id = hashId(s.nativeId ? `${tool}:${s.nativeId}` : path);
  // A worktree's folder name says little; name the repo above .claude/worktrees or .worktrees when present.
  const project = s.cwd ? basename(s.cwd.replace(/\/\.(?:claude\/)?worktrees\/[^/]+.*$/, "")) : fallbackProject;
  return {
    id, pathId: hashId(path), tool, project, cwd: s.cwd,
    turns: s.turns.map(({ line: _line, ...t }) => t),
    activity: s.lineTimes.filter(Number.isFinite).sort((a, b) => a - b),
  };
}

type Read = Session & { pathId: string };

/** Whether `a`'s turns are the start of `b`'s: same times, in order. */
const startsWith = (b: Session, a: Session) => a.turns.length <= b.turns.length && a.turns.every((t, i) => t.at === b.turns[i].at);

function readClaude(path: string, projectDir: string, latest: number, diag: ReadDiagnostics, usage: UsageLog | null): Read | null {
  const s = scan(path, (l) => classifyClaudeLine(l), latest, diag, usage);
  if (!s) { skip(diag, "unreadable"); return null; }
  if (!s.turns.length) { skip(diag, s.automated ? "automated" : "no_human_turns"); return null; }
  if (!placeTurns(s)) { skip(diag, "no_timestamps"); return null; }
  return finish(path, "claude", s, projectDir.replace(/^-Users-[^-]+-/, ""));
}

function readCodex(path: string, latest: number, diag: ReadDiagnostics, usage: UsageLog | null): Read | null {
  const s = scan(path, classifyCodexLine, latest, diag, usage, (first) => codexSessionMeta(first)?.skip ?? null);
  if (!s) { skip(diag, "unreadable"); return null; }
  if (s.stopped) { skip(diag, s.stopped); return null; }
  if (!s.turns.length) { skip(diag, "no_human_turns"); return null; }
  if (!placeTurns(s)) { skip(diag, "no_timestamps"); return null; }
  return finish(path, "codex", s, "codex");
}

interface Candidate { path: string; tool: Session["tool"]; project: string }

/** Entries of a folder; an absent folder is empty, any other failure is counted as a folder that could not be read. */
function list(dir: string, diag: ReadDiagnostics): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }); } catch (e) { if (!absent(e)) diag.unreadableFolders++; return []; }
}

/** The files under a folder. Symbolic links are not followed, so a link cannot make a session count twice. */
function walk(dir: string, diag: ReadDiagnostics, onFile: (path: string, name: string) => void, depth = 0): void {
  if (depth > 8) return;
  for (const e of list(dir, diag)) {
    if (e.isDirectory()) walk(join(dir, e.name), diag, onFile, depth + 1);
    else if (e.isFile()) onFile(join(dir, e.name), e.name);
  }
}

/** When a file was last written: before that time it can hold nothing newer. */
const written = (path: string) => { try { return statSync(path).mtimeMs; } catch { return -Infinity; } };

export interface ReadOptions {
  /** `<claude config dir>/projects` and `<codex home>/sessions`, from resolvePaths(), so overrides and tests apply. The
   *  sessions a person archived in Codex sit in `archived_sessions` beside the second one and are read too. */
  claudeProjects: string;
  codexSessions: string;
  /** Either a window in days, or the most recent `last` sessions that have a human turn in them. */
  days?: number;
  last?: number;
  now?: number;
  /** Also count what the agents used in the same days, or in the sessions `last` keeps. */
  spend?: boolean;
}

const lastTurn = (s: Session) => s.turns.reduce((m, t) => Math.max(m, t.at), -Infinity);

/** The person's sessions from Claude Code (the top level of each project: a subagent's log holds none) and Codex.
 *  With `days`, the ones with human turns inside the window, cut to those turns. With `last`, the ones whose latest
 *  human turn is most recent, each read whole. Copies of one session count once: two files are copies only when they
 *  carry the same tool and session id and the turns of one are the start of the other's, and the longer is kept. Two
 *  files that share an id and then differ (a fork, or a new session that opens with an earlier one's line) are two
 *  sessions. Timestamps more than a day ahead of `now` are invalid. */
export function readSessions(opts: ReadOptions): { sessions: Session[]; diagnostics: ReadDiagnostics; spend: Spend | null } {
  const now = opts.now ?? Date.now();
  const since = opts.days ? now - opts.days * DAY : 0;
  const latest = now + DAY;
  const diag: ReadDiagnostics = { filesSeen: 0, sessionsRead: 0, skipped: {}, partiallyRead: 0, malformedLines: 0, untimedTurns: 0, unreadableFolders: 0, oldest: null };
  const files: Candidate[] = [];
  const subagents: { path: string; session: string }[] = [];
  for (const proj of list(opts.claudeProjects, diag)) {
    if (!proj.isDirectory()) continue;
    const dir = join(opts.claudeProjects, proj.name);
    for (const f of list(dir, diag)) {
      if (f.isFile() && f.name.endsWith(".jsonl")) files.push({ path: join(dir, f.name), tool: "claude", project: proj.name });
      else if (opts.spend && f.isDirectory()) walk(join(dir, f.name, "subagents"), diag, (path, name) => { if (/^agent-.*\.jsonl$/.test(name)) subagents.push({ path, session: `claude:${f.name}` }); });
    }
  }
  for (const dir of [opts.codexSessions, join(dirname(opts.codexSessions), "archived_sessions")]) walk(dir, diag, (path, name) => {
    if (/^rollout-.*\.jsonl(?:\.zst)?$/.test(name)) files.push({ path, tool: "codex", project: "codex" });
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); // a fixed order, so ties break the same way every run

  // Group by the tool's own session id, then keep the longest first: a log whose turns are the start of one already
  // kept is a copy of it. Logs that share an id and then differ are separate sessions (their shared opening turns
  // are counted in each), and all but the longest take an id from their file path.
  const groups = new Map<string, Read[]>();
  const requests: Requests = new Map();
  for (const f of files) {
    diag.filesSeen++;
    const usage = opts.spend ? usageLog(f.tool, f.path, written(f.path), requests) : null;
    const s = f.tool === "claude" ? readClaude(f.path, f.project, latest, diag, usage) : readCodex(f.path, latest, diag, usage);
    if (s && usage) s.usageOf = `${f.tool}:${usage.session()}`;
    if (s) groups.set(s.id, [...(groups.get(s.id) ?? []), s]);
  }
  const all: Session[] = [];
  for (const group of groups.values()) {
    const kept: Session[] = [];
    for (const { pathId, ...s } of [...group].sort((a, b) => b.turns.length - a.turns.length)) {
      if (kept.some((k) => startsWith(k, s))) skip(diag, "duplicate");
      else kept.push(kept.length ? { ...s, id: pathId } : s);
    }
    all.push(...kept);
  }

  let sessions: Session[] = [];
  for (const s of all) {
    if (!opts.days) { sessions.push(s); continue; }
    // Measure only the window: a long-lived session keeps turns from before it, which would leak older weeks in.
    // Each kept turn still carries what was worked out from the whole log (`first`, `afterAgent`).
    const turns = s.turns.filter((t) => t.at >= since);
    if (!turns.length) { skip(diag, "outside_window"); continue; }
    sessions.push({ ...s, turns, activity: s.activity.filter((t) => t >= since) });
  }
  sessions.sort((a, b) => lastTurn(b) - lastTurn(a) || (a.id < b.id ? -1 : 1));
  if (opts.last && sessions.length > opts.last) {
    diag.skipped.older_than_requested = sessions.length - opts.last;
    sessions = sessions.slice(0, opts.last);
  }
  for (const s of sessions) diag.untimedTurns += s.turns.filter((t) => t.borrowed).length;
  diag.sessionsRead = sessions.length;

  const typed = new Set(sessions.flatMap((s) => s.usageOf ?? []));
  for (const f of subagents) {
    const at = written(f.path);
    if (opts.last ? !typed.has(f.session) : at < since) continue;
    const usage = usageLog("claude", f.path, at, requests);
    if (!eachLine(f.path, (line) => { if (line) usage.line(line); })) skip(diag, "unreadable");
  }
  return { sessions, diagnostics: diag, spend: spendOf(requests, (at, session) => (opts.last ? typed.has(session) : at >= since && at <= now), typed) };
}
