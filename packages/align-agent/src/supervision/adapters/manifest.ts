// Tier B: declarative adapters in ~/.align/adapters/*.json describe an N-th harness without code. align-d uses them for
// hook field mapping (/hook/<id>/<event>) and transcript tailing; `align install` uses them to register MCP.
//
// {
//   "id": "myharness",
//   "detect": ["~/.myharness"],                       // any existing path means the harness is installed
//   "steering_files": ["MYHARNESS.md"],               // extra repo rule files to snapshot
//   "mcp_config": { "file": "~/.myharness/mcp.json", "key": "mcpServers",
//                   "entry": { "type": "http", "url": "{{mcp_url}}" } },
//   "hooks": { "events": { "BeforeTool": "pre_tool", "AfterTool": "post_tool", "Done": "stop" },
//              "field_map": { "session_id": "meta.session", "tool_name": "call.name", "tool_input": "call.args" } },
//   "transcript": { "globs": ["~/.myharness/logs/*.jsonl"], "match": { "type": "usage" },
//                   "fields": { "session_id": "sid", "model": "model", "input_tokens": "usage.in",
//                               "output_tokens": "usage.out", "request_id": "id", "ts": "time" } }
// }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Manifest {
  id: string;
  file: string;
  detect: string[];
  steering_files: string[];
  mcp_config?: { file: string; key: string; entry: Record<string, unknown> };
  hooks?: { events: Record<string, string>; field_map: Record<string, string> };
  transcript?: { globs: string[]; match?: Record<string, unknown>; fields: Record<string, string> };
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const RESERVED = new Set(["claude", "claude-code", "codex", "antigravity", "cursor", "gemini", "gemini-cli", "opencode"]);
const HOOK_EVENTS = new Set(["session_start", "prompt", "pre_tool", "post_tool", "post_tool_failure", "pre_invocation", "stop", "notification", "usage", "ignore"]);

export function expandHome(p: string, home = os.homedir()): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/** Read a dotted path ("a.b.0.c") from a JSON value. */
export function pick(obj: unknown, dotted: string): unknown {
  let cur: any = obj;
  for (const part of dotted.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function strArr(v: unknown, what: string): string[] {
  if (v == null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`${what} must be an array of strings`);
  return v;
}

function strMap(v: unknown, what: string): Record<string, string> {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v) || !Object.values(v as object).every((x) => typeof x === "string")) throw new Error(`${what} must map names to strings`);
  return v as Record<string, string>;
}

export function parseManifest(raw: unknown, file: string, home = os.homedir()): Manifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest must be a JSON object");
  const m = raw as Record<string, any>;
  if (typeof m.id !== "string" || !ID_RE.test(m.id)) throw new Error('id must match /^[a-z0-9][a-z0-9_-]{0,40}$/');
  if (RESERVED.has(m.id)) throw new Error(`id "${m.id}" is reserved for a built-in adapter`);
  const out: Manifest = { id: m.id, file, detect: strArr(m.detect, "detect").map((p) => expandHome(p, home)), steering_files: strArr(m.steering_files, "steering_files") };
  if (m.mcp_config != null) {
    const c = m.mcp_config;
    if (typeof c.file !== "string" || typeof c.key !== "string" || !c.entry || typeof c.entry !== "object") throw new Error("mcp_config needs file, key and entry");
    out.mcp_config = { file: expandHome(c.file, home), key: c.key, entry: c.entry };
  }
  if (m.hooks != null) {
    const events = strMap(m.hooks.events, "hooks.events");
    for (const [k, v] of Object.entries(events)) if (!HOOK_EVENTS.has(v)) throw new Error(`hooks.events.${k}: unknown event "${v}"`);
    out.hooks = { events, field_map: strMap(m.hooks.field_map, "hooks.field_map") };
  }
  if (m.transcript != null) {
    const globs = strArr(m.transcript.globs, "transcript.globs").map((g) => expandHome(g, home));
    const fields = strMap(m.transcript.fields, "transcript.fields");
    if (!fields.model || !fields.session_id) throw new Error("transcript.fields needs at least session_id and model");
    const match = m.transcript.match && typeof m.transcript.match === "object" ? m.transcript.match : undefined;
    out.transcript = { globs, fields, ...(match ? { match } : {}) };
  }
  return out;
}

export interface LoadResult {
  manifests: Map<string, Manifest>;
  errors: { file: string; error: string }[];
}

export function loadManifests(dir: string, home = os.homedir()): LoadResult {
  const manifests = new Map<string, Manifest>();
  const errors: LoadResult["errors"] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return { manifests, errors };
  }
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const m = parseManifest(JSON.parse(fs.readFileSync(file, "utf8")), file, home);
      if (manifests.has(m.id)) throw new Error(`duplicate id "${m.id}"`);
      manifests.set(m.id, m);
    } catch (err) {
      errors.push({ file, error: (err as Error).message });
    }
  }
  return { manifests, errors };
}

export function detected(m: Manifest): boolean {
  return m.detect.length === 0 || m.detect.some((p) => fs.existsSync(p));
}

/** Expand only values, so paths containing JSON punctuation stay valid. */
export function renderMcpEntry(entry: Record<string, unknown>, values: { node: string; mcp_stdio: string; mcp_url: string }): Record<string, unknown> {
  function render(value: unknown): unknown {
    if (typeof value === "string") {
      return value.replace(/\{\{(node|mcp_stdio|mcp_url)\}\}/g, (_, key: keyof typeof values) => values[key]);
    }
    if (Array.isArray(value)) return value.map(render);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child)]));
    return value;
  }
  return render(entry) as Record<string, unknown>;
}
