// Map any harness's tool call (Claude Code, Codex, Antigravity, OpenCode, manifest adapters, OTLP spans, proxy
// tool_use blocks) onto Align's exec event kinds. Names and argument keys differ per harness; this is the one place
// that knows them.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readableCommand, unwrapDoubleEncodedArgs } from "../../adapters/shared/hook-wire.ts";
import type { EventKind } from "./ingest.ts";
import { gitSubcommands, segments, shellWriteTargets, stripHeredocs, tokens } from "./commands.ts";
import { fileUses, shellCommands } from "./shell-actions.ts";
import { shellJoin } from "./shell-unwrap.ts";

export interface ToolItem {
  kind: EventKind;
  target: string | null;
  /** "shell": a file the command writes (redirection, tee, sed -i), confirmed by content, not by the tool's status. */
  via?: "shell";
  /**
   * A shell or git item whose tool was told the folder to run its command in (commandFolder: OpenCode's workdir,
   * Gemini CLI's directory or dir_path, Antigravity's Cwd, a Codex code-mode workdir): that folder, made absolute
   * against the call's folder when it is relative and that folder is known; null when the arguments name a folder Align
   * cannot read (two different ones, or one that is not text). Absent when they name none. Only the lock check reads it
   * (withCommandFolders, F1-2); the recorded event keeps the command as the model wrote it.
   */
  folder?: string | null;
}

export interface NormalizedTool {
  /** One item per file for multi-file edits (apply_patch) and per nested call in a Codex code-mode script. */
  items: ToolItem[];
  escalation: { question: string; options: unknown[] } | null;
}

const one = (kind: EventKind, target: string | null, escalation: NormalizedTool["escalation"] = null): NormalizedTool => ({ items: [{ kind, target }], escalation });

// Claude Code AskUserQuestion, Antigravity ask_question, Codex request_user_input(_async).
const ESCALATION_TOOLS = /^(askuserquestion|ask_user_question|ask_question|askquestion|ask_user|question|request_user_input|request_user_input_async)$/i;

function first(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (obj[k] != null && obj[k] !== "") return obj[k];
  return undefined;
}

const PATH_KEYS = ["file_path", "filePath", "path", "Path", "TargetFile", "targetFile", "target_file", "AbsolutePath", "absolutePath", "notebook_path", "file", "filename", "uri"];
const CMD_KEYS = ["command", "cmd", "CommandLine", "commandLine", "command_line", "script"];
const QUERY_KEYS = ["pattern", "query", "Query", "regex", "glob", "SearchPath", "url", "q"];

export function commandText(input: Record<string, unknown>): string | null {
  const v = first(input, CMD_KEYS);
  if (Array.isArray(v)) return argvText(v.map(String));
  return typeof v === "string" ? v : null;
}

/** POSIX shells whose `-c` takes the command line as its next word (by name, from any folder, with or without .exe). */
const ARGV_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
/** Shell options before `-c` whose value is the next word (`bash -o pipefail -c ...`). */
const ARGV_SHELL_VALUES: ReadonlySet<string> = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/**
 * The command line an argument vector runs. A shell given `-c` (`["bash", "-lc", "npm test"]`, Codex style) runs the
 * first word after it that is not an option: the shell reads options after `-c` too (`["bash", "-c", "-e", cmd]`,
 * `["sh", "-c", "--", cmd]`, `-o pipefail`), and that word is the command. Any other vector runs its own words: they
 * are joined with shell quoting (`["git", "-c", "user.name=x", "push", "origin", "main"]` is `git -c user.name=x push
 * origin main`), so a `-c` that is another program's option (git's config, `true -c`) never stands in for the
 * command, and a word with spaces or shell characters stays one word when the text is read again. A shell vector
 * whose command word Align cannot find is joined the same way, so a reader still sees every word.
 */
export function argvText(arr: readonly string[]): string {
  const name = (arr[0] ?? "").slice(Math.max((arr[0] ?? "").lastIndexOf("/"), (arr[0] ?? "").lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/, "");
  if (ARGV_SHELLS.has(name)) {
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i];
      if (typeof a !== "string") break;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) {
        // Options after -c, and their values, up to the end of the options or the first other word: that word is the
        // command. `--`, a lone `-` (bash reads it as `--`) and a lone `+` end them (`["bash", "-c", "-", cmd]`), and
        // each `o` or `O` of a cluster takes the next word (`-co pipefail`, `-cO extglob`, `-oc pipefail`, R3-24).
        let j = i + 1 + clusterValues(a);
        for (; j < arr.length; j++) {
          const o = arr[j];
          if (o === "--" || o === "-" || o === "+") {
            j++;
            break;
          }
          if (ARGV_SHELL_VALUES.has(o)) j++;
          else if (typeof o === "string" && /^[-+][A-Za-z]+$/.test(o)) j += clusterValues(o);
          else if (typeof o !== "string" || !/^[-+]./.test(o)) break;
        }
        if (typeof arr[j] === "string" && arr[j] !== "") return arr[j];
        break;
      }
      // Options before -c, and the values of the ones that take one (`-o pipefail`, `-lo pipefail`); a script file,
      // `--`, `-` or `+` ends them.
      if (ARGV_SHELL_VALUES.has(a)) {
        i++;
        continue;
      }
      if (a === "--" || a === "-" || a === "+" || !/^[-+]/.test(a)) break;
      if (/^[-+][A-Za-z]+$/.test(a)) i += clusterValues(a);
    }
  }
  return shellJoin(arr);
}

/** How many of the next words a shell's option cluster takes as values: one per `o` or `O` (`-lco pipefail`, `+O extglob`). */
function clusterValues(cluster: string): number {
  return /^[-+][A-Za-z]+$/.test(cluster) ? (cluster.slice(1).match(/[oO]/g)?.length ?? 0) : 0;
}

/** Files named in an apply_patch envelope (*** Update File / Add File / Delete File / Move to). */
export function patchFiles(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    const f = (m[1] ?? m[2]).trim();
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

function resolvePath(p: string | null, cwd: string | null | undefined): string | null {
  if (!p) return null;
  const s = p.replace(/^file:\/\//, "");
  return cwd && !path.isAbsolute(s) ? path.resolve(cwd, s) : s;
}

function isGitCommand(cmd: string): boolean {
  // Heredoc bodies out first: a quote in a body line (`it's`) hides no command after it (R3-5).
  const segs = segments(stripHeredocs(cmd, true)).map((s) => tokens(s));
  const main = segs.find((t) => t.length && !["cd", "export", "source", "."].includes(t[0]));
  return !!main && gitSubcommands(main.join(" ")).length > 0;
}

/**
 * A shell command plus a file_edit item for every file it writes. `folder` (commandFolder): the folder the tool was told
 * to run the command in. Given, its files are read from there, the shell item carries it, and when it cannot be read
 * (null) a relative file the command writes is left out, since Align cannot tell where it is. `read` (readableCommand):
 * the command as it is read, where that is not how it was written.
 */
function shellItems(cmd: string | null, cwd?: string | null, folder?: string | null, read = cmd): ToolItem[] {
  const shell: ToolItem = { kind: read && isGitCommand(read) ? "git" : "shell", target: cmd };
  // A folder that is the call's own folder moves nothing: the item stays as it was.
  if (folder !== undefined && !(folder !== null && cwd && path.isAbsolute(cwd) && path.resolve(cwd) === path.resolve(folder))) shell.folder = folder;
  const items: ToolItem[] = [shell];
  const from = folder === undefined ? cwd : folder !== null && path.isAbsolute(folder) ? folder : null;
  for (const f of shellWriteTargets(read, from)) {
    const p = f.startsWith("~/") ? path.join(process.env.HOME ?? "", f.slice(2)) : resolvePath(f, from);
    if (p && (folder === undefined || path.isAbsolute(p)) && !items.some((it) => it.target === p)) items.push({ kind: "file_edit", target: p, via: "shell" });
  }
  if (items.length === 1 || !cwd || !read!.includes("<<")) return items;
  // A heredoc inside quotes can pass for a file written here when it is text for another machine: `colima ssh -- sh -c "cat > /opt/x <<E ..."`.
  const { commands, complete } = shellCommands(read!, cwd, false);
  const written = new Set(commands.flatMap(fileUses).filter((u) => u.op === "edit").map((u) => u.path));
  return complete ? items.filter((it) => !it.via || written.has(it.target!)) : items;
}

/**
 * Argument keys under which a shell tool takes the folder its command runs in, lowercased: OpenCode's bash `workdir`,
 * Gemini CLI's run_shell_command `directory` and `dir_path`, Antigravity's run_command `Cwd`, and the other spellings
 * the verify gate (WORKDIR_KEYS) and the v3 gate (COMMAND_DIR) read. Codex's own hook sends no workdir (Known limits).
 */
const COMMAND_FOLDER_KEYS: ReadonlySet<string> = new Set(["workdir", "cwd", "directory", "dir_path", "working_directory", "workingdirectory", "working_dir", "workingdir"]);

/**
 * The folder a shell tool's arguments tell it to run its command in (F1-2), or undefined when they name none (an empty
 * value names none, as the tools read it). A relative folder is made absolute against `cwd` when that is absolute.
 * Null when Align cannot tell which folder the tool uses: two keys with different folders (the tool reads one of them,
 * and Align does not know which), or a value that is not text.
 */
export function commandFolder(input: unknown, cwd?: string | null): string | null | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  let found: string | null | undefined;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!COMMAND_FOLDER_KEYS.has(k.toLowerCase()) || v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") return null;
    const abs = cwd && path.isAbsolute(cwd) && !path.isAbsolute(v) ? path.resolve(cwd, v) : v;
    if (found !== undefined && found !== abs) return null;
    found = abs;
  }
  return found;
}

/**
 * The items the lock check reads (F1-2): each shell or git item whose tool was told another folder to run in (ToolItem
 * `folder`) gets `cd '<folder>' && ` in front of its command, so every reader the guard uses (writes, pushes, commits,
 * destructive commands, tamper, escapes, D49 remotes) places the command where it runs, as it places `cd <folder> &&
 * <command>` written out. A folder Align cannot read, or one whose name holds a line break or another control character
 * (which line readers could split), becomes `cd "$ALIGN_UNREAD_FOLDER" && `: a folder Align cannot follow, where a push,
 * a commit or a destructive command is held as unplaced. On Windows a name with a quote is unread too (PowerShell quotes
 * differently). Items without a folder, or whose folder is `cwd`, are returned as they are.
 */
export function withCommandFolders(items: readonly ToolItem[], cwd: string | null | undefined, platform: NodeJS.Platform = process.platform): ToolItem[] {
  return items.map((it) => {
    if (!it || it.folder === undefined || (it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string" || !it.target.trim()) return it;
    const folder = it.folder !== null && cwd && path.isAbsolute(cwd) && !path.isAbsolute(it.folder) ? path.resolve(cwd, it.folder) : it.folder;
    if (folder !== null && cwd && path.resolve(cwd) === path.resolve(folder) && path.isAbsolute(folder)) return it;
    // eslint-disable-next-line no-control-regex
    const readable = folder !== null && folder !== "" && !/[\u0000-\u001f\u007f]/.test(folder) && !(platform === "win32" && folder.includes("'"));
    const word = readable ? `'${(path.isAbsolute(folder) || folder.startsWith(".") ? folder : `./${folder}`).replace(/'/g, "'\\''")}'` : `"$ALIGN_UNREAD_FOLDER"`;
    return { ...it, target: `cd ${word} && ${it.target}` };
  });
}

/** Read a JS string literal (or array of them) that starts at text[i]. Template literals are kept raw. */
function readLiteral(text: string, i: number): string | null {
  const c = text[i];
  if (c === '"' || c === "'" || c === "`") {
    let j = i + 1;
    while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
    if (j >= text.length) return null;
    const body = text.slice(i + 1, j);
    if (c === '"') {
      try {
        return JSON.parse(text.slice(i, j + 1));
      } catch {
        return body;
      }
    }
    // Single-quoted and template literals: interpret the common escapes in one pass (${...} stays as written).
    return body.replace(/\\(n|t|r|`|'|"|\\|\$)/g, (_m, e: string) => ({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[e] ?? e);
  }
  if (c === "[") {
    const parts: string[] = [];
    let j = i + 1;
    for (;;) {
      while (j < text.length && /[\s,]/.test(text[j])) j++;
      if (text[j] === "]" || j >= text.length) break;
      const v = readLiteral(text, j);
      if (v == null) return null;
      parts.push(v);
      // skip past this literal
      const q = text[j];
      j++;
      while (j < text.length && text[j] !== q) j += text[j] === "\\" ? 2 : 1;
      j++;
    }
    return argvText(parts);
  }
  return null;
}

function literalFor(argText: string, keys: string[]): string | null {
  const end = argText.indexOf("})");
  const scope = end >= 0 ? argText.slice(0, end + 1) : argText.slice(0, 4000);
  const m = new RegExp(`\\b(?:${keys.join("|")})\\s*:\\s*`).exec(scope);
  return m ? readLiteral(scope, m.index + m[0].length) : null;
}

/**
 * Codex "code mode": the model calls one `exec` tool whose input is a JavaScript script calling tools.exec_command,
 * tools.apply_patch and others. Each nested call becomes its own item, in script order.
 */
export function codeModeItems(script: string, cwd?: string | null): ToolItem[] {
  const items: ToolItem[] = [];
  let patchesUnparsed = false;
  for (const m of script.matchAll(/tools\.(\w+)\(/g)) {
    const name = m[1];
    const rest = script.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 20_000);
    if (name === "exec_command" || name === "shell" || name === "local_shell") {
      // The call's own folder (workdir, or cwd), read as commandFolder reads a tool's arguments (F1-2).
      // A key whose value is not a literal Align reads (a variable) names a folder it cannot tell: unread, not absent.
      const named: Record<string, unknown> = {};
      const end = rest.indexOf("})");
      const scope = end >= 0 ? rest.slice(0, end + 1) : rest.slice(0, 4000);
      for (const k of ["workdir", "cwd"]) {
        const at = new RegExp(`(?:^|[{,])\\s*["']?${k}["']?\\s*:\\s*`).exec(scope);
        if (at) named[k] = readLiteral(scope, at.index + at[0].length) ?? { unread: true };
      }
      items.push(...shellItems(literalFor(rest, ["cmd", "command"]), cwd, commandFolder(named, cwd)));
    } else if (name === "view_image" || /read/.test(name)) {
      items.push({ kind: "file_read", target: resolvePath(literalFor(rest, ["path", "file_path"]), cwd) });
    } else if (/^web|search|find/.test(name)) {
      items.push({ kind: "search", target: name });
    } else if (name === "apply_patch") {
      const lead = rest.length - rest.trimStart().length;
      const patch = readLiteral(rest, lead) ?? literalFor(rest, ["input", "patch"]);
      if (patch == null) {
        patchesUnparsed = true;
        continue;
      }
      for (const f of patchFiles(patch)) items.push({ kind: "file_edit", target: resolvePath(f, cwd) });
    }
  }
  // A patch passed through a variable: fall back to the file headers anywhere in the script.
  if (patchesUnparsed) for (const f of patchFiles(script)) items.push({ kind: "file_edit", target: resolvePath(f, cwd) });
  return items;
}

export function isCodeModeScript(toolName: string | null | undefined, input: unknown): input is string {
  return toolName === "exec" && typeof input === "string" && input.includes("tools.");
}

/**
 * Per-item outcome of a code-mode script from its output text: exit codes ("exit_code": N) map onto the shell items in
 * order when the counts match; otherwise only the last shell item gets the last code. "Script failed" fails the rest.
 */
export function codeModeOutcomes(items: ToolItem[], output: string): { status: "ok" | "error" | "unconfirmed"; exit_code: number | null }[] {
  const failed = /^Script failed/m.test(output.slice(0, 200));
  const codes = [...output.matchAll(/\\?"exit_code\\?"\s*:\s*(-?\d+)/g)].map((m) => Number(m[1]));
  const shellIdx = items.map((it, i) => (it.kind === "shell" || it.kind === "git" ? i : -1)).filter((i) => i >= 0);
  return items.map((it, i) => {
    if (it.kind === "shell" || it.kind === "git") {
      const k = shellIdx.indexOf(i);
      const code = codes.length === shellIdx.length ? codes[k] : k === shellIdx.length - 1 && codes.length ? codes[codes.length - 1] : null;
      if (code != null) return { status: code === 0 ? "ok" : "error", exit_code: code };
      return { status: failed ? "error" : "unconfirmed", exit_code: null };
    }
    if (it.via === "shell") return { status: "unconfirmed", exit_code: null };
    return { status: failed ? "error" : "ok", exit_code: null };
  });
}

export function normalizeTool(toolName: string | null | undefined, rawInput: unknown, cwd?: string | null, opts: { expandCodeMode?: boolean } = {}): NormalizedTool {
  const name = String(toolName ?? "");
  if (isCodeModeScript(name, rawInput)) {
    if (!opts.expandCodeMode) return one("control", "code_mode_script");
    const items = codeModeItems(rawInput, cwd);
    return { items: items.length ? items : [{ kind: "control", target: "code_mode_script" }], escalation: null };
  }
  const input = (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : { value: rawInput }) as Record<string, unknown>;
  const lower = name.toLowerCase();

  if (ESCALATION_TOOLS.test(name)) {
    const qs = input.questions;
    let question = "";
    let options: unknown[] = [];
    if (Array.isArray(qs) && qs.length) {
      // Claude Code AskUserQuestion: { questions: [{ question, header, options: [{label, description}] }] }
      question = qs.map((q: any) => String(q?.question ?? "")).filter(Boolean).join("\n");
      options = qs.flatMap((q: any) => (Array.isArray(q?.options) ? q.options.map((o: any) => (typeof o === "string" ? o : o?.label ?? JSON.stringify(o))) : []));
    } else {
      question = String(first(input, ["question", "Question", "prompt", "text", "message"]) ?? "");
      const o = first(input, ["options", "Options", "choices"]);
      if (Array.isArray(o)) options = o.map((x: any) => (typeof x === "string" ? x : x?.label ?? JSON.stringify(x)));
    }
    return one("control", name, { question: question || "(question text not captured)", options });
  }

  // Antigravity routes MCP calls through one tool naming the server and tool in its arguments.
  if (lower === "call_mcp_tool" && (typeof input.ServerName === "string" || typeof input.server === "string")) {
    return one("mcp", `${input.ServerName ?? input.server}/${input.ToolName ?? input.tool ?? "?"}`);
  }
  if (/^mcp__|^mcp_|^mcp\./.test(lower)) {
    const parts = name.replace(/^mcp(__|_|\.)/i, "").split(/__|\./);
    return one("mcp", parts.length > 1 ? `${parts[0]}/${parts.slice(1).join("/")}` : parts[0]);
  }

  if (/apply_?patch/.test(lower)) {
    const patch = String(first(input, ["input", "patch", "command", "value"]) ?? "");
    const files = patchFiles(Array.isArray(input.command) ? (input.command as unknown[]).join("\n") : patch);
    return { items: (files.length ? files : [null]).map((f) => ({ kind: "file_edit" as const, target: resolvePath(f, cwd) })), escalation: null };
  }

  // Claude Code's Monitor runs a command, or watches a socket and then has none.
  if (/(^|_)(bash|shell|sh|exec|exec_command|local_shell|run_command|run_terminal_cmd|terminal|command|execute_command|powershell)$|^bash$|^shell/.test(lower) || (lower === "monitor" && commandText(input))) {
    const cmd = commandText(input);
    // The folder the tool runs the command in, when its arguments name one (F1-2).
    return { items: shellItems(cmd, cwd, commandFolder(input, cwd), cmd && readableCommand(name, cmd)), escalation: null };
  }

  if (/(^|_)(task|agent|subagent|spawn_agent|dispatch_agent|delegate)$/.test(lower)) {
    const d = first(input, ["subagent_type", "description", "agent", "name"]);
    return one("subagent_spawn", d == null ? null : String(d));
  }

  const p = first(input, PATH_KEYS);
  const filePath = typeof p === "string" ? resolvePath(p, cwd) : null;

  if (/(edit|write|replace|create_file|str_replace|insert|notebookedit|multiedit|patch|delete_file|rename)|^delete$/.test(lower)) {
    return one("file_edit", filePath);
  }
  if (/(^read$|read_file|view_file|^view$|open_file|^cat$|read_many|view_code)/.test(lower) || (lower === "read" && filePath)) {
    return one("file_read", filePath);
  }
  if (/(grep|glob|search|find|list_dir|^ls$|list|codebase_search|webfetch|web_fetch|websearch)/.test(lower)) {
    const q = first(input, QUERY_KEYS);
    return one("search", q == null ? filePath : String(q));
  }
  return one("control", name || null);
}

// ---- MCP calls (PR 3; PR 4 reuses it) -------------------------------------------------------------------------------

/** One MCP tool call, read from any harness's form of it. */
export interface McpCall {
  /** The server name as written, with an "_<8 hex>" account suffix split off; null when the name does not say it. */
  readonly server: string | null;
  /** The "_<8 hex>" account suffix of the server name (lower case), e.g. one of two connected Gmail accounts. */
  readonly account: string | null;
  /** The tool name as written. */
  readonly tool: string;
  /** The call's arguments: the tool input itself, or Antigravity's Arguments decoded from its double-encoded form. */
  readonly args: unknown;
}

const ACCOUNT_SUFFIX = /^(.+?)_([0-9a-f]{8})$/i;

function splitAccount(server: string | null): { server: string | null; account: string | null } {
  if (!server) return { server: null, account: null };
  const m = ACCOUNT_SUFFIX.exec(server);
  return m ? { server: m[1], account: m[2].toLowerCase() } : { server, account: null };
}

const nameOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Missing arguments read as {} in every form, so a call without arguments hashes the same from each harness. */
const argsOf = (v: unknown): unknown => (v === undefined || v === null ? {} : v);

/**
 * The MCP call a tool call makes, or null when it is not one. Reads Claude Code and Codex `mcp__<server>__<tool>`
 * (server and tool split at the first `__`), `mcp.<server>.<tool>` (at the first `.`), `mcp_<server>__<tool>` or
 * `mcp_<server>.<tool>` (at the first `__` or `.`; a bare `mcp_<name>` names no server), and Antigravity's
 * `call_mcp_tool` whose ServerName, ToolName and Arguments come JSON-encoded a second time (unwrapDoubleEncodedArgs,
 * hook-wire.ts). An "_<8 hex>" account suffix on the server (`claude_ai_Gmail_0000aaaa`) is split off into account.
 * The plain forms keep the tool input as the arguments, unchanged; Antigravity's are decoded, so the same call from
 * either gives the same arguments. normalizeTool's targets are not affected. Never throws.
 */
export function mcpCall(toolName: string | null | undefined, rawInput: unknown): McpCall | null {
  try {
    const name = nameOf(toolName);
    if (!name) return null;
    if (name.toLowerCase() === "call_mcp_tool") {
      const outer = unwrapDoubleEncodedArgs(rawInput);
      if (!outer || typeof outer !== "object") return null;
      const o = outer as Record<string, unknown>;
      const tool = nameOf(o.ToolName ?? o.toolName ?? o.tool_name ?? o.tool);
      if (!tool) return null;
      const server = nameOf(o.ServerName ?? o.serverName ?? o.server_name ?? o.server);
      const raw = o.Arguments ?? o.arguments ?? o.Args ?? o.args ?? o.input;
      const args = typeof raw === "string" || (raw !== null && typeof raw === "object" && !Array.isArray(raw)) ? unwrapDoubleEncodedArgs(raw) : raw;
      return { ...splitAccount(server), tool, args: argsOf(args) };
    }
    // The longest prefix decides the form: `mcp__x` is never read as `mcp_` with a name starting `_`.
    const form = /^mcp__/i.test(name) ? "__" : /^mcp\./i.test(name) ? "." : /^mcp_/i.test(name) ? "_" : null;
    if (!form) return null;
    const rest = name.slice(3 + form.length);
    if (!/[A-Za-z0-9]/.test(rest)) return null;
    const at = form === "__" ? /__/.exec(rest) : form === "." ? /\./.exec(rest) : /__|\./.exec(rest);
    if (!at) return form === "_" ? { server: null, account: null, tool: rest, args: argsOf(rawInput) } : null;
    const server = nameOf(rest.slice(0, at.index));
    const tool = nameOf(rest.slice(at.index + at[0].length));
    if (!server || !tool) return null;
    return { ...splitAccount(server), tool, args: argsOf(rawInput) };
  } catch {
    return null;
  }
}

const MAX_HASH_BYTES = 8 * 1024 * 1024;

/** SHA-256 of a file's bytes, "absent" when it does not exist, null when it cannot be read or is too large. */
export function hashFile(p: string | null): string | null {
  if (!p) return null;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
}
