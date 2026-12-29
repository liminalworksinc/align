// `align guard replay`: what the step guard would have said about the tool calls in the coding apps' own logs on this
// computer. It reads the logs the adapters already find, runs nothing, sends nothing and writes nothing.
//
// Two things differ from a live hook: a script or file is read as it is now, not as it was then, and a subagent's log is
// judged as a session of its own.
import fs from "node:fs";
import os from "node:os";
import { ALL_ADAPTERS, resolveHarnessPaths } from "../../adapters/registry.ts";
import { eachLine } from "../../audit/read.ts";
import { genuineUserText } from "../../audit/human-turns.ts";
import { decodeArgs } from "../spend/antigravity.ts";
import { newMemory, remember, type Memory } from "./facts.ts";
import { judge, type Verdict } from "./guard.ts";
import { dayOf, REQUEST_MAX } from "./state.ts";
import { fileReader, outputText, partsOf, type Part } from "./steps.ts";

type Row = Record<string, unknown>;

/** What a log says, in order. */
export type LogEvent =
  | { readonly kind: "ask"; readonly text: string }
  | { readonly kind: "call"; readonly id: string | null; readonly tool: string; readonly input: unknown }
  | { readonly kind: "end"; readonly id: string | null; readonly output: string }
  | { readonly kind: "place"; readonly cwd: string };

const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const json = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try {
    const o: unknown = JSON.parse(v);
    return o && typeof o === "object" ? o : v;
  } catch {
    return v;
  }
};
const ask = (content: unknown): LogEvent[] => {
  const text = genuineUserText(content);
  return text ? [{ kind: "ask", text }] : [];
};

/** Claude Code, and Cursor, whose log has the same blocks without results. */
function claudeRow(r: Row): LogEvent[] {
  const out: LogEvent[] = str(r.cwd) ? [{ kind: "place", cwd: r.cwd as string }] : [];
  const role = r.type ?? r.role;
  const content = obj(r.message).content ?? r.content;
  if (role === "assistant") for (const b of rows(content)) if (b.type === "tool_use" && str(b.name)) out.push({ kind: "call", id: str(b.id), tool: b.name as string, input: b.input });
  if (role === "user" && r.isMeta !== true) {
    const ends = rows(content).filter((b) => b.type === "tool_result");
    for (const b of ends) out.push({ kind: "end", id: str(b.tool_use_id), output: outputText(rows(b.content).length ? rows(b.content).map((c) => c.text) : b.content) });
    if (!ends.length) out.push(...ask(content));
  }
  return out;
}

function codexRow(r: Row): LogEvent[] {
  const p = obj(r.payload);
  const out: LogEvent[] = str(p.cwd) ? [{ kind: "place", cwd: p.cwd as string }] : [];
  if (r.type !== "response_item") return out;
  if (p.type === "message" && p.role === "user") out.push(...ask(p.content));
  if (p.type === "function_call" && str(p.name)) out.push({ kind: "call", id: str(p.call_id), tool: p.name as string, input: json(p.arguments) });
  if (p.type === "custom_tool_call" && str(p.name)) out.push({ kind: "call", id: str(p.call_id), tool: p.name as string, input: p.name === "apply_patch" ? { input: p.input } : p.input });
  if (p.type === "local_shell_call") out.push({ kind: "call", id: str(p.call_id), tool: "shell", input: { command: obj(p.action).command, workdir: obj(p.action).working_directory } });
  if (p.type === "function_call_output" || p.type === "custom_tool_call_output") out.push({ kind: "end", id: str(p.call_id), output: outputText(p.output) });
  return out;
}

function antigravityRow(r: Row): LogEvent[] {
  const cwd = str(r.cwd) ?? str(r.workspace) ?? str(r.workspace_root);
  const out: LogEvent[] = cwd ? [{ kind: "place", cwd }] : [];
  if (r.type === "USER_INPUT" || r.type === "USER_MESSAGE") return [...out, ...ask(r.content)];
  if (r.type !== "PLANNER_RESPONSE") return str(r.content) ? [...out, { kind: "end", id: null, output: r.content as string }] : out;
  for (const c of rows(r.tool_calls)) {
    if (str(c.name)) out.push({ kind: "call", id: str(c.id), tool: c.name as string, input: decodeArgs(c.args ?? c.arguments ?? c.input ?? null) });
  }
  return out;
}

function geminiRow(r: Row): LogEvent[] {
  if (r.type === "user") return ask(typeof r.content === "string" ? r.content : rows(r.content).map((c) => ({ type: "text", text: c.text })));
  const out: LogEvent[] = str(r.cwd) ? [{ kind: "place", cwd: r.cwd as string }] : [];
  for (const c of rows(r.toolCalls)) {
    if (!str(c.name)) continue;
    const id = str(c.id);
    out.push({ kind: "call", id, tool: c.name as string, input: c.args }, { kind: "end", id, output: outputText(rows(c.result).map((x) => obj(obj(x.functionResponse).response).output ?? x)) });
  }
  return out;
}

const READERS: Readonly<Record<string, (r: Row) => LogEvent[]>> = {
  "claude-code": claudeRow, cursor: claudeRow, codex: codexRow, antigravity: antigravityRow, "gemini-cli": geminiRow,
};

export interface ReplayStep {
  readonly app: string;
  readonly at: number;
  readonly verdict: Verdict;
  readonly reasons: readonly string[];
  readonly command: string;
  readonly cwd: string | null;
}

export interface Tally {
  steps: number;
  stop: number;
  look: number;
}

export interface Replay {
  readonly days: number;
  readonly logs: number;
  readonly unreadable: number;
  readonly apps: Record<string, Tally>;
  readonly perDay: Record<string, Tally>;
  readonly reasons: Record<string, { stop: number; look: number }>;
}

const tally = (of: Record<string, Tally>, name: string): Tally => (of[name] ??= { steps: 0, stop: 0, look: 0 });

/** Judge every tool call of the last `days` days. `onStep` sees each step the guard would stop or look at. */
export function replay(env: NodeJS.ProcessEnv, days: number, onStep?: (step: ReplayStep) => void, now = Date.now()): Replay {
  const since = now - days * 86_400_000;
  const paths = resolveHarnessPaths(null, env);
  const out: { -readonly [K in keyof Replay]: Replay[K] } = { days, logs: 0, unreadable: 0, apps: {}, perDay: {}, reasons: {} };
  // A resumed or forked session repeats the calls of the one before it.
  const counted = new Set<string>();
  const home = env.HOME || os.homedir();

  const session = (app: string, writtenAt: number) => {
    let cwd: string | null = null;
    let request = "";
    let memory: Memory = newMemory();
    const open = new Map<string, Part[]>();
    let last: string | null = null;
    let n = 0;
    const step = (p: Part) => ({ ...p, home, request, read: fileReader() });
    const close = (key: string, output: string | null): void => {
      const parts = open.get(key);
      if (!parts) return;
      open.delete(key);
      parts.forEach((p, i) => (memory = remember(memory, step(p), i === parts.length - 1 ? output : null)));
    };
    return {
      see(e: LogEvent, at: number): void {
        if (e.kind === "place") cwd = e.cwd;
        else if (e.kind === "ask") request = e.text.slice(0, REQUEST_MAX);
        else if (e.kind === "end") close(e.id ?? last ?? "", e.output);
        else {
          const key = e.id ?? `#${n++}`;
          // A call whose result never came is over once ten more have begun.
          if (open.size >= 10) close(open.keys().next().value!, null);
          const parts = partsOf(e.tool, e.input, cwd);
          open.set(key, parts);
          last = key;
          const when = Number.isFinite(at) ? at : writtenAt;
          if (when < since || when > now + 86_400_000) return;
          if (e.id) {
            if (counted.has(`${app}\0${e.id}`)) return;
            counted.add(`${app}\0${e.id}`);
          }
          const found = parts.map((p) => ({ p, j: judge(step(p), memory) })).sort((a, b) => Number(b.j.sure) - Number(a.j.sure) || b.j.score - a.j.score)[0];
          const { verdict, reasons } = found.j;
          for (const t of [tally(out.apps, app), tally(out.perDay, dayOf(when))]) {
            t.steps++;
            if (verdict !== "go") t[verdict]++;
          }
          if (verdict === "go") return;
          for (const r of reasons) (out.reasons[r] ??= { stop: 0, look: 0 })[verdict]++;
          onStep?.({ app, at: when, verdict, reasons, command: found.p.command, cwd: found.p.cwd });
        }
      },
    };
  };

  for (const adapter of ALL_ADAPTERS) {
    const read = READERS[adapter.id];
    if (!read) continue;
    for (const log of adapter.discoverTranscripts(paths, since)) {
      out.logs++;
      const s = session(adapter.id, log.mtimeMs);
      const row = (v: unknown): void => {
        const r = obj(v);
        const at = Date.parse(str(r.timestamp) ?? str(r.created_at) ?? "");
        for (const e of read(r)) s.see(e, at);
      };
      let ok = true;
      if (log.format === "json_snapshot") {
        try {
          const doc = obj(JSON.parse(fs.readFileSync(log.file, "utf8")));
          if (str(doc.cwd)) s.see({ kind: "place", cwd: doc.cwd as string }, NaN);
          rows(doc.messages).forEach(row);
        } catch {
          ok = false;
        }
      } else {
        ok = eachLine(log.file, (line) => {
          if (!line?.trim()) return;
          let v: unknown;
          try {
            v = JSON.parse(line);
          } catch {
            return;
          }
          row(v);
        });
      }
      if (!ok) out.unreadable++;
    }
  }
  return out;
}
