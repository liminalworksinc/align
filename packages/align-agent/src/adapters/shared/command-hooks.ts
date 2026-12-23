// Command hooks shared by the workspace and supervision installers.
import { isDeepStrictEqual } from "node:util";
import { safeObj, shellQuote } from "./hook-wire.ts";

type Command = { type: "command"; command: string; timeout: number };
type HookEntry = Command | { matcher?: string; hooks: Command[] };
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "BeforeTool", "AfterTool"]);

export function hookCommand(node: string, script: string, harness: string, event: string, observationHome?: string): string {
  const observation = observationHome ? " --observe " + shellQuote(observationHome) : "";
  return `${shellQuote(node)} ${shellQuote(script)} ${harness} ${event}${observation}`;
}

function commandEntry(harness: string, event: string, command: string): HookEntry {
  const timeout = harness === "gemini-cli" ? 5000 : 5;
  const handler: Command = { type: "command", command, timeout };
  if (TOOL_EVENTS.has(event)) return { matcher: harness === "gemini-cli" ? ".*" : "*", hooks: [handler] };
  return harness === "antigravity" ? handler : { hooks: [handler] };
}

export function commandHooks(
  events: readonly string[], node: string, script: string, harness: string, observationHome?: string,
): Record<string, HookEntry[]> {
  return Object.fromEntries(events.map(event => {
    const command = hookCommand(node, script, harness, event, observationHome);
    return [event, [commandEntry(harness, event, command)]];
  }));
}

// A tool matcher can contain handlers from multiple installations. Compare
// each command with its own matcher, preserving direct versus nested shape.
function handlers(entries: unknown[]) {
  return entries.flatMap(entry => {
    const group = safeObj(entry);
    if (Array.isArray(group?.hooks)) {
      return group.hooks.map((handler: unknown) => ({ handler, grouped: true, matcher: group.matcher }));
    }
    return [{ handler: entry, grouped: false, matcher: undefined }];
  });
}

export function hasCommandHooks(hooks: unknown, expected: Record<string, HookEntry[]>): boolean {
  const actual = safeObj(hooks);
  return Object.entries(expected).every(([event, entries]) => {
    const installed = actual?.[event];
    if (!Array.isArray(installed)) return false;
    const candidates = handlers(installed);
    return handlers(entries).every(wanted => {
      const command = handlerCommand(wanted.handler);
      if (command === undefined) return false;
      const matches = candidates.filter(item => handlerCommand(item.handler) === command);
      return matches.length === 1 && isDeepStrictEqual(matches[0], wanted);
    });
  });
}

export const CLAUDE_POST_FLAG = "--post-tool-use";

// Node can move between upgrades. Match exactly one executable and the
// installed script, harness and event. Never remove a wrapper or observer.
export function isWorkspaceCommand(command: unknown, script: string, event?: string): boolean {
  if (typeof command !== "string") return false;
  const post = command.endsWith(" " + CLAUDE_POST_FLAG);
  const base = post ? command.slice(0, -CLAUDE_POST_FLAG.length - 1) : command;
  const args = / (antigravity|claude|codex|cursor|gemini-cli) ([a-zA-Z]+)$/.exec(base);
  if (!args) return false;
  // Legacy Claude settings can contain a Stop command under SessionStart.
  // Moving to the plugin must also remove these misplaced commands.
  if (args[1] !== "claude" && event !== undefined && args[2] !== event) return false;
  if (post && (args[1] !== "claude" || args[2] !== "PreToolUse")) return false;
  const invocation = base.slice(0, args.index);
  const quoted = " " + shellQuote(script);
  // Legacy installers also wrote unquoted paths.
  const suffix = invocation.endsWith(quoted) ? quoted : " " + script;
  if (!invocation.endsWith(suffix)) return false;
  const executable = invocation.slice(0, -suffix.length);
  const quotedNode = /^'(?:[^']|'\\'')*'$/.test(executable);
  if (!quotedNode && !/^[\w.:\/\\-]+$/.test(executable)) return false;
  const node = quotedNode ? executable.slice(1, -1) : executable;
  return /(?:^|[\/\\])node(?:js|[0-9]+)?(?:\.exe)?$/i.test(node);
}

type Ownership = string | ReadonlySet<string>;

function handlerCommand(entry: unknown): string | undefined {
  const handler = safeObj(entry);
  if (handler?.type === "command" && !("hooks" in handler) && typeof handler.command === "string") {
    return handler.command;
  }
}

function ownedHandler(entry: unknown, owner: Ownership, event: string): boolean {
  const command = handlerCommand(entry);
  if (command === undefined) return false;
  if (typeof owner !== "string") return owner.has(command);
  return isWorkspaceCommand(command, owner, event);
}

/** Handle both current direct commands and legacy groups, retaining unrelated entries verbatim. */
export function stripCommandHooks(hooks: Record<string, unknown> | undefined, owner: Ownership): number {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 0;
  let removed = 0;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    for (const entry of entries) {
      const group = safeObj(entry);
      if (!group || !Array.isArray(group.hooks)) {
        if (ownedHandler(entry, owner, event)) removed++;
        else kept.push(entry);
        continue;
      }
      const rest = group.hooks.filter(handler => !ownedHandler(handler, owner, event));
      removed += group.hooks.length - rest.length;
      if (rest.length === group.hooks.length) kept.push(entry);
      else if (rest.length) kept.push({ ...group, hooks: rest });
    }
    if (kept.length || !entries.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}
