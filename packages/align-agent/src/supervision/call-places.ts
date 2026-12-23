// The folders and files a tool call names, for blockRuleMayApply (block-rules.ts). Reading a command takes the engine's
// shell reader, so the workspace hook (../hook.ts) loads this file only when this computer has block rules.
import path from "node:path";
import { readableCommand } from "../adapters/shared/hook-wire.ts";
import { ACTS_ON } from "./block-rules.ts";
import { commandText, normalizeTool } from "./engine/normalize.ts";
import { shellPlaces } from "./engine/shell-actions.ts";

const FOLDER_KEYS = ["cwd", "workspace_root", "workspaceRoot", "directory", "workspace", "workspace_paths", "workspacePaths", "workspace_roots", "workspaceRoots"];

const TOOL_NAME_KEYS = ["tool_name", "toolName", "tool", "name"];
const TOOL_INPUT_KEYS = ["tool_input", "toolInput", "args", "input", "tool_args", "toolArgs", "arguments"];
const MAX_PLACES = 500;
/** A longer command is not read in a hook, which has 300 ms for everything. It may act anywhere. */
const MAX_COMMAND = 128 * 1024;

/** Every folder a harness's hook input names for the call, and the places the call itself acts on. */
export function inputFolders(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const body = input as Record<string, unknown>;
  const folders = FOLDER_KEYS.flatMap((k) => body[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  const nested = body.toolCall ?? body.tool_call;
  const call = nested && typeof nested === "object" ? (nested as Record<string, unknown>) : body;
  const name = TOOL_NAME_KEYS.map((k) => call[k]).find((v) => typeof v === "string") as string | undefined;
  // Cursor's shell event carries the command itself and no tool name.
  if (!name && typeof body.command === "string") return [...folders, ...callPlaces("Shell", { command: body.command }, folders[0])];
  return [...folders, ...callPlaces(name, TOOL_INPUT_KEYS.map((k) => call[k]).find((v) => v != null), folders[0])];
}

/** The folder a tool call runs in: the one its own input names (`workdir`, `cwd`), else the session's. */
export function callFolder(input: unknown, cwd: string | null | undefined): string | null {
  const own = input && typeof input === "object" ? ((input as Record<string, unknown>).workdir ?? (input as Record<string, unknown>).cwd) : null;
  return typeof own === "string" && own ? path.resolve(cwd ?? "/", own) : (cwd ?? null);
}

/** The places a tool call acts on, for blockRuleMayApply: a file it names, `cd <dir>`, `git -C <dir>`, a path in a command. */
export function callPlaces(tool: string | null | undefined, input: unknown, cwd: string | null | undefined): string[] {
  if (!tool || input == null) return [];
  try {
    const text = typeof input === "string" ? input : commandText(input as Record<string, unknown>);
    if (text && text.length > MAX_COMMAND) return [ACTS_ON];
    const items = normalizeTool(tool, input, cwd, { expandCodeMode: true }).items;
    const dir = callFolder(input, cwd);
    return [...new Set(items.flatMap((it) => itemPlaces(it.kind, it.target && readableCommand(tool, it.target), dir) ?? [""]))].map((p) => ACTS_ON + p);
  } catch {
    return [ACTS_ON]; // somewhere
  }
}

/** The files and folders one action of a tool call touches, as absolute paths. Null when they cannot all be told. */
function itemPlaces(kind: string, target: string | null | undefined, cwd: string | null): string[] | null {
  if (!target) return [];
  if (kind === "file_edit" || kind === "file_read") return path.isAbsolute(target) ? [target] : [];
  if (kind !== "shell" && kind !== "git") return [];
  const { places, complete } = shellPlaces(target, cwd);
  return complete && places.length <= MAX_PLACES ? places : null;
}
