// The v3 gate for one tool call as a coding app reported it to a hook. Every hook client calls this itself before it
// asks the daemon anything, so the fixed rules hold in every hook mode and while the daemon is not running. The
// daemon's hook handler calls the same function, so the two never disagree about a call.
// Kept light, because a hook process loads it: Node built-ins, the tool normalizer and the gate.
import { isCodeModeScript, normalizeTool } from "../engine/normalize.ts";
import { gateToolCall, v3SwitchedOn } from "./gate.ts";

export interface GatedCall {
  readonly tool_name: string | null;
  readonly tool_input: unknown;
  /** The directory the session works in, when known. */
  readonly cwd: string | null;
}

/** Why this tool call is stopped, or null. Null on any fault: the gate never stops a call it could not read. */
export function gateCall(alignHomeDir: string, call: GatedCall): string | null {
  try {
    if (call.tool_name === null && (call.tool_input === null || call.tool_input === undefined)) return null;
    // A Codex code-mode script is one tool call that names many commands and files: each of them is checked.
    const items = [...normalizeTool(call.tool_name, call.tool_input, call.cwd).items,
      ...(isCodeModeScript(call.tool_name, call.tool_input) ? normalizeTool(call.tool_name, call.tool_input, call.cwd, { expandCodeMode: true }).items : [])];
    return gateToolCall({ items, input: call.tool_input, tool: call.tool_name }, alignHomeDir, { cwd: call.cwd, on: v3SwitchedOn(alignHomeDir) });
  } catch {
    return null;
  }
}

const camel = (name: string): string => name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

function field(body: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    for (const key of [name, camel(name)]) {
      const value = body[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return undefined;
}
const text = (value: unknown): string | null => typeof value === "string" && value ? value : null;
const obj = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const firstString = (value: unknown): string | null =>
  Array.isArray(value) ? text(value.find((item) => typeof item === "string" && item.length > 0)) : null;

/**
 * The same for a hook payload as the coding app wrote it, read with the field names the daemon's hook handler reads
 * (parseHookInput). `cwd` is used when the payload names no directory. Null for anything that is not a tool call.
 */
export function localGate(alignHomeDir: string, payload: string | Record<string, unknown>, cwd: string | null = null): string | null {
  try {
    const body: unknown = typeof payload === "string" ? JSON.parse(payload) : payload;
    const fields = obj(body);
    if (!fields) return null;
    // Antigravity PreToolUse wraps tool fields inside `toolCall: { id, name, args }`.
    const nested = obj(field(fields, "tool_call"));
    const toolName = text(field(fields, "tool_name", "tool")) ?? (nested ? text(field(nested, "name", "tool_name", "tool")) : null);
    const toolInput = field(fields, "tool_input", "args", "input", "tool_args", "arguments")
      ?? (nested ? field(nested, "args", "tool_input", "input", "tool_args", "arguments") : undefined)
      ?? null;
    const resolvedCwd = text(field(fields, "cwd", "workspace_root", "directory", "workspace"))
      ?? firstString(field(fields, "workspace_paths"))
      ?? cwd;
    return gateCall(alignHomeDir, {
      tool_name: toolName,
      tool_input: toolInput,
      cwd: resolvedCwd,
    });
  } catch {
    return null;
  }
}
