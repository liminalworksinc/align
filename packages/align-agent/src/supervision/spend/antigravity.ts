// Antigravity transcript.jsonl parser. Each `type: "PLANNER_RESPONSE"` line is one model step with exact usage:
// model, input_tokens, cache_read_tokens, output_tokens, step_index, created_at, tool_calls. A step is keyed
// `antigravity:<conversation_id>:step:<step_index>`; the conversation id is read from the line, else the transcript's
// folder name.
//
// Assumption (not verified against an Antigravity build here): input_tokens excludes cache_read_tokens, as in the
// Anthropic usage shape. If a build reports them inclusively, estimated cost overstates cached input.
import path from "node:path";
import type { Counts } from "./prices.ts";
import { count, isoOrNull, MIN_ASSISTANT_CHARS, type ParsedEvent } from "./events.ts";
import { providerForModel } from "./provider.ts";

export interface AntigravityState {
  conversation_id: string;
  cwd: string | null;
  announced: boolean;
  /**
   * A conversation that opens with a SYSTEM_MESSAGE from another conversation (no USER_INPUT first) is a subagent: its
   * spend counts as subagent spend, its replies are not the worker's, and it takes the parent's folder until it names one.
   */
  role?: "main" | "subagent";
  parent?: string | null;
}

/** The conversation id: the folder under brain/ (brain/<id>/.system_generated/logs/transcript.jsonl), else the parent. */
export function conversationIdFor(file: string): string {
  const parts = file.split(path.sep);
  const i = parts.lastIndexOf("brain");
  return i >= 0 && parts[i + 1] ? parts[i + 1] : path.basename(path.dirname(file));
}

export function initAntigravityState(file: string): AntigravityState {
  return { conversation_id: conversationIdFor(file), cwd: null, announced: false };
}

/**
 * Antigravity writes many argument values JSON-encoded a second time ("\"/Users/..\""): decode those. Long values are
 * cut in the transcript ("...\n<truncated 2723 bytes>"), which leaves an unterminated encoded string: its complete
 * prefix is decoded and the marker kept, so a cut shell command still reads as shell text with real newlines.
 */
export function decodeArgs(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"')) {
      if (v.endsWith('"')) {
        try {
          out[k] = JSON.parse(v);
          continue;
        } catch {
          /* fall through to the prefix decoder */
        }
      }
      const cut = /\n?<truncated \d+ bytes>\s*$/.exec(v);
      const decoded = decodeJsonStringPrefix(cut ? v.slice(0, cut.index) : v);
      if (decoded != null) {
        out[k] = cut ? `${decoded}\n${cut[0].trim()}` : decoded;
        continue;
      }
    }
    out[k] = v;
  }
  return out;
}

/** Decode the body of a JSON string literal that may be cut anywhere (an incomplete trailing escape is dropped). */
export function decodeJsonStringPrefix(s: string): string | null {
  if (!s.startsWith('"')) return null;
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '"') return out;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = s[i + 1];
    if (e === undefined) break;
    if (e === "u") {
      const hex = s.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };
    if (!(e in map)) return null; // not JSON escaping after all
    out += map[e];
    i++;
  }
  return out;
}

/** A Windows drive path: "C:\\work" or "C:/work". */
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * A working folder from the first absolute path a tool call names (lines carry no cwd of their own). POSIX absolute
 * paths and Windows drive paths count; a drive path's parent folder is taken with Windows rules.
 */
export function folderFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  // Antigravity's own state (brain/<id>/scratch, plans, artifacts) lives under ~/.gemini (%USERPROFILE%\.gemini on
  // Windows): never a project folder.
  const project = (p: unknown): p is string => typeof p === "string" && (p.startsWith("/") || WIN_DRIVE.test(p)) && !/[\\/]\.gemini[\\/]/.test(p);
  const dirname = (p: string): string => (WIN_DRIVE.test(p) ? path.win32.dirname(p) : path.posix.dirname(p));
  for (const k of ["Cwd", "cwd", "WorkingDirectory", "Directory"]) if (project(a[k])) return a[k] as string;
  for (const k of ["Path", "path", "AbsolutePath", "TargetFile", "file_path"]) if (project(a[k])) return dirname(a[k] as string);
  return null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function parseAntigravityLine(line: string, st: AntigravityState): ParsedEvent[] {
  if (!line.trim()) return [];
  let row: Record<string, any>;
  try {
    row = JSON.parse(line);
    if (!row || typeof row !== "object") return [{ kind: "gap", reason: "malformed_line" }];
  } catch {
    return [{ kind: "gap", reason: "malformed_line" }];
  }
  const conv = str(row.conversation_id) ?? str(row.conversationId) ?? st.conversation_id;
  st.conversation_id = conv;
  const out: ParsedEvent[] = [];
  if (!st.role) {
    const sender = row.type === "SYSTEM_MESSAGE" ? /\bsender=([0-9a-f]{8}-[0-9a-f-]{27,})/.exec(String(row.content ?? ""))?.[1] : undefined;
    if (sender) {
      st.role = "subagent";
      st.parent = sender;
    } else if (row.type === "USER_INPUT" || row.type === "USER_MESSAGE" || row.type === "PLANNER_RESPONSE") st.role = "main";
  }
  const sub = st.role === "subagent";
  const parent = sub ? { parent_session_id: st.parent ?? null } : {};
  const cwd = str(row.cwd) ?? str(row.workspace) ?? str(row.workspace_root);
  if (cwd && cwd !== st.cwd) {
    st.cwd = cwd;
    out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd, ts: isoOrNull(row.created_at), ...parent });
  } else if (!st.announced) {
    out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd: st.cwd, ts: isoOrNull(row.created_at), ...parent });
  }
  st.announced = true;
  if (row.type === "USER_INPUT" || row.type === "USER_MESSAGE") {
    const text = [row.user_input, row.userInput, row.text, row.content, row.message, row.prompt].find((v) => typeof v === "string" && v.trim());
    if (text) out.push({ kind: "prompt", harness: "antigravity", native_session_id: conv, ts: isoOrNull(row.created_at) ?? isoOrNull(row.createdAt), text });
    return out;
  }
  if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return out;
  // CHECKPOINT lines report token usage without a model: recorded with exact tokens and left unpriced.
  const model = str(row.model) ?? (row.type === "CHECKPOINT" ? "antigravity-checkpoint" : null);
  const step = row.step_index ?? row.stepIndex;
  if (!model || !Number.isSafeInteger(step)) return [...out, { kind: "gap", reason: "unkeyed_request" }];
  const input = count(row.input_tokens);
  const output = count(row.output_tokens);
  const cacheRead = count(row.cache_read_tokens) ?? 0;
  const valid = input !== null && output !== null && ![input, output, cacheRead].some(Number.isNaN);
  const counts: Counts | null = valid ? { input: input as number, output: output as number, cache_read: cacheRead, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0 } : null;
  const ts = isoOrNull(row.created_at) ?? isoOrNull(row.createdAt);
  out.push({
    kind: "request",
    harness: "antigravity",
    provider: providerForModel(model),
    provider_id: `${conv}:step:${step}`,
    native_session_id: conv,
    ts,
    model,
    query_source: sub ? "subagent" : "main",
    counts,
    finalized: true,
    root_turn: null,
    source: "transcript",
  });
  // The step's reply to the user (Antigravity keeps it in content; response in some builds).
  if (row.type === "PLANNER_RESPONSE" && !sub) {
    const said = [row.content, row.response].find((v) => typeof v === "string" && v.trim().length >= MIN_ASSISTANT_CHARS);
    if (said) out.push({ kind: "assistant_text", harness: "antigravity", native_session_id: conv, ts, text: String(said).trim(), final: !(Array.isArray(row.tool_calls) && row.tool_calls.length) });
  }
  for (const [i, c] of (Array.isArray(row.tool_calls) ? row.tool_calls : []).entries()) {
    const name = str(c?.name) ?? str(c?.toolName) ?? str(c?.tool_name);
    if (!name) continue;
    const args = decodeArgs(c?.args ?? c?.arguments ?? c?.input ?? null);
    if (!st.cwd) {
      const dir = folderFromArgs(args);
      if (dir) {
        st.cwd = dir;
        out.push({ kind: "session", harness: "antigravity", native_session_id: conv, cwd: dir, ts, ...parent });
      }
    }
    out.push({
      kind: "exec", harness: "antigravity", native_session_id: conv, ts, call_id: str(c?.id) ?? `${conv}:step:${step}:${i}`, tool_name: name,
      tool_input: args, status: "unconfirmed", cwd: st.cwd,
    });
  }
  return out;
}
