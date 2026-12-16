// The v3 gate for one tool call as a coding app reported it to a hook. Every hook client calls this itself before it
// asks the daemon anything, so the fixed rules hold in every hook mode and while the daemon is not running. The
// daemon's hook handler calls the same function, so the two never disagree about a call.
// Kept light, because a hook process loads it: Node built-ins, the tool normalizer and the gate.
import { firstNonEmptyString, pickField, safeObj, safeString, unwrapDoubleEncodedArgs } from "../../adapters/shared/hook-wire.ts";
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

/**
 * The same for a hook payload as the coding app wrote it, normalized across Claude Code, Codex, Antigravity
 * (nested `toolCall: { id, name, args }`), Cursor (`beforeShellExecution` `{ command, cwd }`), and Gemini CLI.
 * `cwd` is used when the payload names no directory. Null for anything that is not a tool call.
 */
export function localGate(alignHomeDir: string, payload: string | Record<string, unknown>, cwd: string | null = null): string | null {
  try {
    const body: unknown = typeof payload === "string" ? JSON.parse(payload) : payload;
    const fields = safeObj(body);
    if (!fields) return null;
    // Antigravity PreToolUse wraps tool fields inside `toolCall: { id, name, args }`.
    const nested = safeObj(pickField(fields, "tool_call"));
    let toolName = safeString(pickField(fields, "tool_name", "tool"))
      ?? (nested ? safeString(pickField(nested, "name", "tool_name", "tool")) : null);
    let rawInput = pickField(fields, "tool_input", "args", "input", "tool_args", "arguments")
      ?? (nested ? pickField(nested, "args", "tool_input", "input", "tool_args", "arguments") : undefined);
    const resolvedCwd = safeString(pickField(fields, "cwd", "workspace_root", "directory", "workspace"))
      ?? firstNonEmptyString(pickField(fields, "workspace_paths", "workspace_roots"))
      ?? cwd;

    // Cursor `beforeShellExecution` sends top-level `{ command, cwd }` without `tool_name`.
    if (!toolName && rawInput === undefined) {
      const shellCmd = safeString(pickField(fields, "command", "cmd"));
      if (shellCmd) {
        toolName = "Shell";
        rawInput = resolvedCwd ? { command: shellCmd, cwd: resolvedCwd } : { command: shellCmd };
      }
    }

    const toolInput = nested ? unwrapDoubleEncodedArgs(rawInput) : (rawInput ?? null);
    return gateCall(alignHomeDir, {
      tool_name: toolName,
      tool_input: toolInput,
      cwd: resolvedCwd,
    });
  } catch {
    return null;
  }
}
