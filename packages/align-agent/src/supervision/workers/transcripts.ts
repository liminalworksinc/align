// Where harness transcripts live and how each one is read: the globs, the parser for each, a fresh parser state per
// file and a bounded line reader. The tailer (workers/tailer.ts) and the audit's transcript scan read through these
// same functions, so the audit counts exactly what the tailer would.
//
// This module writes nothing and opens no database: it stays loadable inside a worker thread.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";
import zlib from "node:zlib";
import type { Manifest } from "../adapters/manifest.ts";
import { pick } from "../adapters/manifest.ts";
import { parseGeminiJsonlLine, type GeminiMeterState } from "../../adapters/gemini-cli.ts";
import { initAntigravityState, parseAntigravityLine } from "../spend/antigravity.ts";
import { initClaudeState, parseClaudeLine } from "../spend/claude.ts";
import { initCodexState, parseCodexLine } from "../spend/codex.ts";
import type { ParsedEvent } from "../spend/events.ts";
import { providerForModel } from "../spend/provider.ts";

export type ParserId = "claude" | "codex" | "antigravity" | "cursor" | "gemini-cli" | `manifest:${string}`;

export interface TranscriptRoots {
  claudeDir: string;
  codexHome: string;
  geminiDir: string;
  /** Default: ".cursor" next to geminiDir's parent (the home folder). */
  cursorDir?: string;
  manifests: Map<string, Manifest>;
}

/** Per-file parser state as the tailer stores it in tail_files.state_json. */
export interface ParserState {
  p: any;
  /** Usage rows held until they are final (Claude Code repeats a request per content block). */
  pending: Record<string, unknown>;
  /** Last event time seen in the file (the tailer's fallback time for a line without one). */
  last_ts?: number;
}

/** Longest transcript line read, in bytes without its newline; a longer line is skipped as a gap (the tailer's bound). */
export const TRANSCRIPT_LINE_MAX_BYTES = 512 * 1024;

/** Where each harness keeps its transcripts, from CLAUDE_CONFIG_DIR, CODEX_HOME and HOME. */
export function defaultRoots(env: NodeJS.ProcessEnv = process.env) {
  const home = env.HOME || os.homedir();
  return {
    claudeDir: env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
    codexHome: env.CODEX_HOME || path.join(home, ".codex"),
    geminiDir: path.join(home, ".gemini"),
  };
}

/**
 * Transcript globs and the parser for each, in the tailer's order. With { audit: true } the list also has Codex's
 * archived_sessions folder (as the Codex adapter's discovery reads it) and compressed rollouts (rollout-*.jsonl.zst)
 * in both Codex folders. The tailer itself never asks for those.
 */
export function transcriptPatterns(roots: TranscriptRoots, opts: { audit?: boolean } = {}): [string, ParserId][] {
  const { claudeDir, codexHome, geminiDir } = roots;
  const cursorDir = roots.cursorDir ?? path.join(path.dirname(geminiDir), ".cursor");
  const out: [string, ParserId][] = [
    [path.join(claudeDir, "projects", "*", "*.jsonl"), "claude"],
    // Subagent logs sit in the session's subagents folder, or deeper: a workflow's are in workflows/wf_<id>/. The
    // workflow's own journal.jsonl holds no requests.
    [path.join(claudeDir, "projects", "*", "*", "subagents", "**", "agent-*.jsonl"), "claude"],
    [path.join(codexHome, "sessions", "**", "rollout-*.jsonl"), "codex"],
  ];
  if (opts.audit) {
    out.push(
      [path.join(codexHome, "archived_sessions", "**", "rollout-*.jsonl"), "codex"],
      [path.join(codexHome, "sessions", "**", "rollout-*.jsonl.zst"), "codex"],
      [path.join(codexHome, "archived_sessions", "**", "rollout-*.jsonl.zst"), "codex"],
    );
  }
  out.push(
    // Antigravity's app, command line and editor each keep their own conversations. Exact places only: these folders
    // also hold agents' scratch copies of whole projects, so a "**" search walks 100,000 folders every minute.
    ...["antigravity", "antigravity-cli", "antigravity-ide"].map((app): [string, ParserId] => [path.join(geminiDir, app, "brain", "*", ".system_generated", "logs", "transcript.jsonl"), "antigravity"]),
    [path.join(geminiDir, "antigravity", "brain", "*", "transcript.jsonl"), "antigravity"],
    [path.join(geminiDir, "antigravity", "*", "transcript.jsonl"), "antigravity"],
    [path.join(geminiDir, "tmp", "*", "chats", "*.jsonl"), "gemini-cli"],
    [path.join(cursorDir, "projects", "*", "agent-transcripts", "*.jsonl"), "cursor"],
  );
  for (const m of roots.manifests.values()) for (const g of m.transcript?.globs ?? []) out.push([g, `manifest:${m.id}`]);
  return out;
}

interface CursorTailState {
  session_id: string;
  cwd: string | null;
  announced: boolean;
}

function parseCursorTranscriptLine(line: string, st: CursorTailState): ParsedEvent[] {
  if (!line.trim()) return [];
  let row: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    row = parsed as Record<string, unknown>;
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const sid = str(row.conversation_id) ?? str(row.session_id) ?? str(row.sessionId) ?? st.session_id;
  st.session_id = sid;
  const cwd = str(row.cwd) ?? str(row.workspace_root);
  const rawTs = row.timestamp ?? row.ts ?? row.createdAt ?? row.created_at;
  const ts = typeof rawTs === "string" || typeof rawTs === "number" ? new Date(rawTs).toISOString() : null;
  if ((cwd && cwd !== st.cwd) || !st.announced) {
    if (cwd) st.cwd = cwd;
    st.announced = true;
    return [{ kind: "session", harness: "cursor", native_session_id: sid, cwd: st.cwd, ts }];
  }
  return [];
}

/**
 * A fresh parser state for one transcript file. A compressed file (".zst") gets the state of the file it was
 * compressed from, so its session id and retract group match what the tailer used while the file was plain.
 */
export function initParserState(file: string, parser: ParserId): ParserState {
  const source = file.replace(/\.zst$/i, "");
  if (parser === "claude") return { p: initClaudeState(source), pending: {} };
  if (parser === "codex") return { p: initCodexState(`codex:${source}`), pending: {} };
  if (parser === "antigravity") return { p: initAntigravityState(source), pending: {} };
  if (parser === "gemini-cli") {
    const p: GeminiMeterState = {
      session_id: path.basename(source).replace(/\.jsonl$/i, "") || "gemini-session",
      cwd: null,
      model: null,
      announced: false,
      seen_ids: [],
    };
    return { p, pending: {} };
  }
  if (parser === "cursor") {
    const p: CursorTailState = {
      session_id: path.basename(source).replace(/\.jsonl$/i, "") || "cursor-session",
      cwd: null,
      announced: false,
    };
    return { p, pending: {} };
  }
  return { p: {}, pending: {} };
}

/** Parse one transcript line with the file's parser; p is the parser state (ParserState.p), updated in place. */
export function parseLineFor(parser: ParserId, line: string, p: any, manifests: Map<string, Manifest>): ParsedEvent[] {
  if (parser === "claude") return parseClaudeLine(line, p);
  if (parser === "codex") return parseCodexLine(line, p);
  if (parser === "antigravity") return parseAntigravityLine(line, p);
  if (parser === "gemini-cli") return parseGeminiJsonlLine(line, p);
  if (parser === "cursor") return parseCursorTranscriptLine(line, p);
  const m = manifests.get(parser.slice("manifest:".length));
  return m ? parseManifestLine(m, line) : [];
}

/** Tier B transcript lines: dotted field paths from the manifest, optional equality match on other fields. */
export function parseManifestLine(m: Manifest, line: string): ParsedEvent[] {
  const t = m.transcript;
  if (!t || !line.trim()) return [];
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  for (const [k, v] of Object.entries(t.match ?? {})) if (pick(row, k) !== v) return [];
  const f = t.fields;
  const session = pick(row, f.session_id);
  const model = pick(row, f.model);
  if (typeof session !== "string" || typeof model !== "string") return [];
  const n = (k: string): number | null => {
    if (!f[k]) return 0;
    const v = pick(row, f[k]);
    return v == null ? 0 : Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null;
  };
  const counts = { input: n("input_tokens"), output: n("output_tokens"), cache_read: n("cache_read_tokens"), cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: n("cache_write_tokens") };
  const valid = Object.values(counts).every((x) => x !== null);
  const reqId = f.request_id ? pick(row, f.request_id) : null;
  const ts = f.ts ? pick(row, f.ts) : null;
  const tsIso = typeof ts === "string" || typeof ts === "number" ? new Date(ts).toISOString() : null;
  return [
    { kind: "session", harness: m.id, native_session_id: session, cwd: f.cwd ? ((pick(row, f.cwd) as string) ?? null) : null, ts: tsIso },
    {
      kind: "request", harness: m.id, provider: f.provider ? String(pick(row, f.provider) ?? providerForModel(model)) : providerForModel(model),
      provider_id: typeof reqId === "string" || typeof reqId === "number" ? String(reqId) : `${session}:${tsIso}:${counts.input}:${counts.output}`,
      native_session_id: session, ts: tsIso, model, query_source: "main", counts: valid ? (counts as any) : null, finalized: true, root_turn: null, source: "manifest",
    },
  ];
}

/** The zlib functions the compressed reader uses; tests pass a module without them to act as a build with no zstd. */
export type ZstdModule = Partial<Pick<typeof zlib, "zstdDecompressSync" | "createZstdDecompress">>;

/** True when this Node build can decompress zstd (zlib.zstdDecompressSync exists). Feature-detected, never assumed. */
export function zstdAvailable(z: ZstdModule = zlib): boolean {
  return typeof z.zstdDecompressSync === "function";
}

export interface TranscriptLine {
  /** The line without its newline, decoded as UTF-8; "" when oversize. */
  line: string;
  /** Byte offset just past this line's newline (in the decompressed bytes for a .zst file): where the next read starts. */
  end: number;
  /** The line was TRANSCRIPT_LINE_MAX_BYTES or longer and was skipped; count it as a gap. */
  oversize?: true;
}

const READ_CHUNK = 64 * 1024;
/** Open for reading without following a symlink at the last path component (POSIX; win32 has no O_NOFOLLOW). */
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/** Plain file bytes from `start` up to the size the file had when opened, in fresh buffers. */
async function* plainChunks(file: string, start: number): AsyncGenerator<Buffer> {
  const fh = await fs.promises.open(file, READ_FLAGS);
  try {
    const size = (await fh.stat()).size;
    for (let pos = start; pos < size;) {
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) return;
      pos += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

/** Decompressed bytes of a .zst file: streamed when the build has a zstd stream, else decompressed in one call. */
async function* zstdChunks(file: string, z: ZstdModule): AsyncGenerator<Buffer> {
  if (!zstdAvailable(z)) throw new Error("Reading compressed (.zst) transcripts needs a Node build with zstd support.");
  const fh = await fs.promises.open(file, READ_FLAGS);
  if (typeof z.createZstdDecompress === "function") {
    let out: NodeJS.ReadableStream;
    try {
      // The pipeline destroys both streams (and closes the file) on an error or when the reader stops early.
      out = pipeline(fh.createReadStream(), z.createZstdDecompress(), () => {});
    } catch (err) {
      await fh.close();
      throw err;
    }
    for await (const chunk of out) yield chunk as Buffer;
    return;
  }
  let data: Buffer;
  try {
    data = await fh.readFile();
  } finally {
    await fh.close();
  }
  yield z.zstdDecompressSync!(data);
}

/**
 * The complete lines of a transcript from byte offset fromOffset, with the offset just past each one. Same rules as
 * the tailer: empty lines are skipped; a line of TRANSCRIPT_LINE_MAX_BYTES or more is not decoded but reported once as
 * { oversize: true } so the caller counts a gap; in a plain file the trailing unterminated line is left for a later read
 * (the harness may still be writing it), and only bytes present when the file was opened are read. A ".zst" file is a
 * finished transcript: it is decompressed (fromOffset counts decompressed bytes) and its last line is returned even
 * without a newline. Reading a ".zst" file when zstdAvailable() is false throws. A symlink is refused (POSIX).
 */
export async function* openTranscriptLines(file: string, fromOffset = 0, opts: { zlib?: ZstdModule } = {}): AsyncGenerator<TranscriptLine> {
  const compressed = /\.zst$/i.test(file);
  const start = Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0;
  const source = compressed ? zstdChunks(file, opts.zlib ?? zlib) : plainChunks(file, start);
  /** Absolute offset of the first byte of the current chunk. */
  let base = compressed ? 0 : start;
  /** Decompressed bytes still to pass over before fromOffset. */
  let skip = compressed ? start : 0;
  let lineStart = start;
  let parts: Buffer[] = [];
  let dropping = false;
  for await (let chunk of source) {
    if (skip > 0) {
      if (chunk.length <= skip) {
        skip -= chunk.length;
        base += chunk.length;
        continue;
      }
      chunk = chunk.subarray(skip);
      base += skip;
      skip = 0;
    }
    let i = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, i);
      if (nl < 0) {
        if (!dropping && i < chunk.length) {
          parts.push(chunk.subarray(i));
          // Already too long to keep: stop holding its bytes and only look for where it ends.
          if (base + chunk.length - lineStart >= TRANSCRIPT_LINE_MAX_BYTES) {
            dropping = true;
            parts = [];
          }
        }
        break;
      }
      const end = base + nl + 1;
      const len = base + nl - lineStart;
      if (dropping || len >= TRANSCRIPT_LINE_MAX_BYTES) yield { line: "", end, oversize: true };
      else if (len > 0) yield { line: (parts.length ? Buffer.concat([...parts, chunk.subarray(i, nl)]) : chunk.subarray(i, nl)).toString("utf8"), end };
      parts = [];
      dropping = false;
      lineStart = end;
      i = nl + 1;
    }
    base += chunk.length;
  }
  if (compressed && lineStart < base) {
    if (dropping || base - lineStart >= TRANSCRIPT_LINE_MAX_BYTES) yield { line: "", end: base, oversize: true };
    else yield { line: Buffer.concat(parts).toString("utf8"), end: base };
  }
}
