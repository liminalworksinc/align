// A coding app's file tools (Read, Write, Edit, apply_patch, delete_file, write_stdin, ...) written as the shell command that does the
// same. The guard then knows which file such a call touches, and what it learned from commands holds for it too.
// Text only: nothing here is run.
import type { Step } from "./facts.ts";

const PATHS = ["file_path", "filePath", "path", "Path", "TargetFile", "target_file", "targetFile", "AbsolutePath", "absolutePath", "notebook_path", "filename", "file", "uri", "SearchPath", "DirectoryPath", "source"];
const TEXTS = ["content", "contents", "text", "file_text", "new_source", "CodeContent", "code_edit"];
const OLD = ["old_string", "oldString", "old_str", "oldText", "TargetContent"];
const NEW = ["new_string", "newString", "new_str", "newText", "ReplacementContent"];
const LINE_MAX = 300;

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;
type Fields = Record<string, unknown>;

function pick(o: Fields, names: readonly string[]): string | null {
  for (const n of names) if (typeof o[n] === "string" && o[n]) return o[n] as string;
  return null;
}

/** The path and the longest text of an input that was cut off, so is no JSON. */
function salvage(input: string): Fields {
  const o: Fields = {};
  for (const m of input.matchAll(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    try {
      o[m[1]] ??= JSON.parse(`"${m[2]}"`) as string;
    } catch {
      /* not a value it can read */
    }
  }
  return o;
}

/** A path as this computer's shell would name it: no file:// in front. */
const pathIn = (o: Fields): string | null => pick(o, PATHS)?.replace(/^file:\/\/(?=\/)/, "") ?? null;

const write = (file: string, text: string, how: ">" | ">>"): string => `cat ${how} ${quote(file)} <<'EOF_FILE'\n${text}\nEOF_FILE`;

function change(file: string, old: string | null, now: string): string {
  if (old && old.length <= LINE_MAX && now.length <= LINE_MAX && !old.includes("\n") && !now.includes("\n")) return `sed -i ${quote(`s|${old}|${now}|`)} ${quote(file)}`;
  return write(file, now, ">>");
}

/** An apply_patch envelope: what it adds to each file, and the files it deletes or moves. */
function patched(patch: string): string[] {
  const out: string[] = [];
  let file: string | null = null;
  let how: ">" | ">>" = ">>";
  let added: string[] = [];
  const flush = (): void => {
    if (file) out.push(write(file, added.join("\n"), how));
    [file, added] = [null, []];
  };
  for (const line of patch.split("\n")) {
    const head = /^\*\*\* (Update File|Add File|Delete File|Move to|End Patch|Begin Patch)(?::\s*(.+?))?\s*$/.exec(line);
    if (!head) {
      if (line.startsWith("+")) added.push(line.slice(1));
    } else if (head[1] === "Move to" && file && head[2]) out.push(`mv ${quote(file)} ${quote(head[2])}`);
    else {
      flush();
      if (head[1] === "Delete File" && head[2]) out.push(`rm ${quote(head[2])}`);
      else if (head[2]) [file, how] = [head[2], head[1] === "Add File" ? ">" : ">>"];
    }
  }
  flush();
  return out;
}

/** The kind of a tool, from its name alone: the last part of an MCP tool's name, without case, dashes and underscores. */
function kindOf(tool: string): "read" | "write" | "edit" | "list" | "find" | "search" | "delete" | "move" | "patch" | "editor" | "typed" | null {
  const name = (tool.split(/__|\./).pop() ?? tool).toLowerCase().replace(/[_-]/g, "");
  if (/^(?:read|readfile|readtextfile|readmanyfiles|readmultiplefiles|viewfile|viewfileoutline|view|openfile|notebookread|readmediafile)$/.test(name)) return "read";
  if (/^(?:write|writefile|writetofile|createfile|savefile|create)$/.test(name)) return "write";
  if (/^(?:edit|editfile|multiedit|replace|searchreplace|strreplace|notebookedit|replacefilecontent|multireplacefilecontent|updatefile|appendfile|editnotebook)$/.test(name)) return "edit";
  if (/^(?:ls|listdir|listdirectory|list)$/.test(name)) return "list";
  if (/^(?:glob|globfilesearch|findbyname|filesearch)$/.test(name)) return "find";
  if (/^(?:grep|grepsearch|searchfilecontent|ripgrep)$/.test(name)) return "search";
  if (/^(?:delete|deletefile|removefile)$/.test(name)) return "delete";
  if (/^(?:move|movefile|renamefile)$/.test(name)) return "move";
  if (name === "applypatch" || name === "patch") return "patch";
  if (name === "writestdin") return "typed";
  return /^(?:strreplaceeditor|strreplacebasededittool|texteditor)$/.test(name) ? "editor" : null;
}

/** The commands a file tool's call stands for, or null when it is not one or its input cannot be read. */
export function fileCommand(tool: string, command: string): string | null {
  const kind = kindOf(tool);
  if (!kind || !command.startsWith(tool)) return null;
  const input = command.slice(tool.length).trim();
  let o: Fields = {};
  if (input.startsWith("{")) {
    try {
      o = JSON.parse(input) as Fields;
    } catch {
      o = salvage(input);
    }
  }
  if (kind === "patch") {
    const lines = patched(pick(o, ["patch", "patchText", "input", "command"]) ?? (Array.isArray(o.command) ? o.command.join("\n") : input));
    return lines.length ? lines.join("\n") : null;
  }
  // What is typed into a program that runs already; nothing typed only waits for its output.
  if (kind === "typed") return pick(o, ["chars", "text", "input"])?.trim() || "wait";
  const file = pathIn(o);
  if (kind === "list") return `ls ${quote(file ?? ".")}`;
  if (kind === "find") return `find ${quote(file ?? ".")} -name ${quote(pick(o, ["pattern", "glob_pattern", "Pattern", "query"]) ?? "*")}`;
  if (kind === "search") return `grep -rn ${quote(pick(o, ["pattern", "Query", "query"]) ?? "")} ${quote(file ?? ".")}`;
  if (kind === "read" && !file && Array.isArray(o.paths)) return `cat ${o.paths.filter((p) => typeof p === "string").map(quote).join(" ")}`;
  if (!file) return null;
  const what = kind === "editor" ? { view: "read", create: "write", str_replace: "edit", insert: "edit" }[String(o.command)] ?? null : kind;
  if (what === "read") return `cat ${quote(file)}`;
  if (what === "write") return write(file, pick(o, TEXTS) ?? "", ">");
  if (what === "delete") return `rm ${quote(file)}`;
  if (what === "move") return `mv ${quote(file)} ${quote(pick(o, ["destination", "new_path", "to", "target"]) ?? "")}`;
  if (what !== "edit") return null;
  const list = [o.edits, o.ReplacementChunks].find(Array.isArray) as Fields[] | undefined;
  const parts = (list ?? [o]).filter((e) => e && typeof e === "object").slice(0, 20);
  return parts.map((e) => change(file, pick(e, OLD), pick(e, NEW) ?? pick(e, TEXTS) ?? "")).join("\n");
}

/** A file tool's step as the command it stands for; every other step as it is. */
export function asCommand(s: Step): Step {
  if (s.shell) return s;
  const command = fileCommand(s.tool, s.command);
  return command === null ? s : { ...s, command, shell: true };
}
