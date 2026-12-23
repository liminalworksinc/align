// Code in another language that a command line gives to its interpreter (`python -c`, `node -e`, a heredoc into `ruby`),
// or a script file in one. The language is not parsed. Its text is searched for the strings it holds: those that name
// files, and those handed to a call that runs a command. What the code builds while it runs is not seen.
import { UNKNOWN } from "./shell-actions.ts";

export interface CodeActions {
  /** Paths the text names. `edit`: the text also changes files. `below`: it may delete or move all that is in it. */
  files: { text: string; edit: boolean; below: boolean }[];
  /** Command lines the text runs. */
  commands: string[];
  /** The text changes files, here or there. */
  edits: boolean;
}
export type Language = "python" | "node" | "perl" | "ruby" | "php" | "awk" | "other";

const MAX_STRINGS = 3000;
const MAX_FILES = 300;
const MAX_COMMANDS = 100;

/** A call that runs a command. */
const RUNS = /\b(?:system|popen\w*|Popen|subprocess|check_call|check_output|getoutput|getstatusoutput|exec(?:File)?(?:Sync)?|exec[lv]p?e?|execa\w*|spawn\w*|posix_spawn\w*|fork|shell_exec|passthru|proc_open|child_process|Open3|capture[23]e?|do shell script|sh)\b|\$`/;
const WRITES = /\bopen(?:Sync)?\s*\([^()]{0,300}(?:\([^()]{0,200}\)[^()]{0,200}){0,4},\s*(?:mode\s*=\s*)?["'][rbtU]*[wax+]|\bopen\b[^;\n]{0,200}["'][+>]|\.open\s*\(\s*["'][rbt]*[wax+]|\bfopen\b|\b(?:write_text|write_bytes|write[Ff]ile\w*|append[Ff]ile\w*|createWriteStream|outputFile\w*|outputJson\w*|unlink\w*|rmtree|remove_tree|rm(?:Sync|dir\w*|_rf?|_r)?|removedirs|removeSync|rename\w*|truncate\w*|mkdir\w*|mkdtemp|makedirs|mkpath|touch|copy(?:file\w*|tree|File\w*|2)|cpSync|copySync|moveSync|symlink\w*|chmod\w*|to_(?:csv|json|parquet|excel|pickle)|savefig|file_put_contents|FileUtils|ofstream)\b|\b(?:os|shutil|File|fs|Path|promises|fsp|Bun)\s*\.\s*(?:remove|replace|move|copy|write|delete|rm|cp|new)\b|\.(?:save|write_?[Tt]ext|rename|unlink)\s*\(/;
const READS = /\b(?:open|read\w*|load\w*|require|import|from|Path|File\w*|fs|stat\w*|glob\w*|join|resolve|URL|listdir|scandir|walk|exists\w*|IO|slurp|do)\b/;
/** A bare word is taken for a file or folder name only in a call to one of these. */
const FOLDER_CALLS = "(?:join|Path|listdir|readdir\\w*|scandir|walk|glob\\w*|chdir|rmtree|rm\\w*|unlink\\w*|remove\\w*|Dir|copy\\w*|cp\\w*|move\\w*|rename\\w*|open\\w*|read\\w*|write\\w*|resolve)";
const FOLDERS = new RegExp(`\\b${FOLDER_CALLS}\\b`);
const IN_FOLDER_CALL = new RegExp(`\\b${FOLDER_CALLS}\\s*\\((?:[^()]{0,100},)?\\s*[rbf]?$`);
const DELETES = /\b(?:rmtree|remove_tree|rm|rmSync|rm_rf?|rm_r|rename\w*|move\w*)\b/;
/** Libraries that push without the git program. */
const GIT_LIBRARY = /\b(?:import git|from git|pygit2|dulwich|simple-git|isomorphic-git|rugged)\b/;

interface Text { value: string; quote: string; start: number; end: number }

/** The strings of a program, and its comments left out. An unclosed quote ends with its line. */
function strings(code: string, lang: Language): { texts: Text[]; skipped: [number, number][] } {
  const texts: Text[] = [];
  const skipped: [number, number][] = [];
  const hash = lang !== "node";
  const slashes = lang === "node" || lang === "php" || lang === "other";
  const closers: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  for (let i = 0; i < code.length && texts.length < MAX_STRINGS; i++) {
    const c = code[i];
    if ((c === "#" && hash && code[i - 1] !== "$") || (c === "/" && slashes && code[i + 1] === "/" && code[i - 1] !== ":")) {
      const end = code.indexOf("\n", i);
      skipped.push([i, end < 0 ? code.length : end]);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (c === "/" && slashes && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      skipped.push([i, end < 0 ? code.length : end + 2]);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    let quote = c;
    let from = i + 1;
    let close = c;
    if ((lang === "perl" || lang === "ruby") && (c === "q" || c === "%") && !/[\w$@%]/.test(code[i - 1] ?? "")) {
      const m = /^(?:q([qxw]?)|%([qQwWx]))\s?([({[<|\/!])/.exec(code.slice(i, i + 6));
      if (!m) continue;
      quote = (m[1] ?? m[2]) === "x" ? "`" : '"';
      from = i + m[0].length;
      close = closers[m[3]] ?? m[3];
    } else if (c !== "'" && c !== '"' && c !== "`") continue;
    if (lang === "python" && c !== "`" && code.startsWith(c.repeat(3), i)) {
      from = i + 3;
      close = c.repeat(3);
    }
    const lines = close.length === 3 || quote === "`" || close !== c;
    let value = "";
    let j = from;
    for (; j < code.length; j++) {
      const d = code[j];
      if (d === "\\" && j + 1 < code.length) {
        const e = code[++j];
        value += e === "n" ? "\n" : e === "t" ? "\t" : e === "\n" ? "" : e;
      } else if (d === close[0] && (close.length === 1 || code.startsWith(close, j))) break;
      else if (d === "\n" && !lines) break;
      else value += d;
    }
    // A value filled in at run time: `${x}`, "#{x}", f"{x}".
    if (quote === "`" && lang === "node") value = value.replace(/\$\{[^}]*\}/g, UNKNOWN);
    else if (lang === "ruby" && quote !== "'") value = value.replace(/#\{[^}]*\}/g, UNKNOWN);
    else if (lang === "python" && /[fF]/.test(code.slice(Math.max(0, i - 2), i))) value = value.replace(/\{[^{}]*\}/g, UNKNOWN);
    texts.push({ value, quote, start: i, end: j + close.length });
    i = j + close.length - 1;
  }
  return { texts, skipped };
}

const shellWord = (t: string): string => `'${t.replaceAll("'", "'\\''")}'`;

/**
 * What a program's text says it does. `loose` is for code written on the command line: a path and a call that writes
 * anywhere in it are taken together. A script file is longer, so there they must meet: on one line, or through a name
 * the path was given.
 */
export function codeActions(code: string, lang: Language, loose: boolean): CodeActions {
  const { texts, skipped } = strings(code, lang);
  // The text with each comment blanked and each string kept, by line.
  let clean = code;
  if (skipped.length) {
    let at = 0;
    const parts: string[] = [];
    for (const [from, to] of skipped) {
      parts.push(code.slice(at, from), " ".repeat(to - from));
      at = to;
    }
    clean = parts.join("") + code.slice(at);
  }
  const lines = clean.split("\n");
  const starts: number[] = [];
  let sum = 0;
  for (const l of lines) {
    starts.push(sum);
    sum += l.length + 1;
  }
  /** Lines a mark is on, and the names used on them. */
  const marked = (mark: RegExp) => {
    const on = lines.map((l) => mark.test(l));
    const names = new Set<string>();
    lines.forEach((l, i) => { if (on[i]) for (const [name] of l.matchAll(/[A-Za-z_]\w*/g)) names.add(name); });
    return { on, names, any: on.includes(true) };
  };
  const writes = marked(WRITES);
  const reads = marked(READS);
  const runs = marked(RUNS);
  const deletes = marked(DELETES);
  const folders = marked(FOLDERS);

  const out: CodeActions = { files: [], commands: [], edits: writes.any };
  const known = new Set<string>();
  const addFile = (text: string, edit: boolean, below: boolean) => {
    const key = `${edit}${below}${text}`;
    if (out.files.length >= MAX_FILES || known.has(key)) return;
    known.add(key);
    out.files.push({ text, edit, below });
  };
  const addCommand = (text: string) => {
    if (out.commands.length < MAX_COMMANDS && text.trim()) out.commands.push(text);
  };

  let line = 0;
  let listed = -1; // the last string taken as part of a list of arguments
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    while (line + 1 < starts.length && starts[line + 1] <= t.start) line++;
    const gap = clean.slice(Math.max(i ? texts[i - 1].end : 0, t.start - 200), t.start);
    const after = clean.slice(t.end, t.end + 200);
    const own = gap.slice(gap.lastIndexOf("\n") + 1);
    const given = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=>?\s*[\w.]*[([{\s]*[rbfRBF]?$/.exec(own)?.[1] ?? /\bfor\b[\s(]*(?:const |let |var |my )?\$?(\w+)\s+(?:in|of)\s*[\w.]*[([\s]*[rbf]?$/.exec(own)?.[1];
    const near = (m: { on: boolean[]; names: Set<string>; any: boolean }) => m.any && (loose || m.on[line] || (!!given && m.names.has(given.replace("$", ""))));

    // ---- a command
    const awk = lang === "awk";
    const piped = awk && (/\|&?\s*$/.test(gap) || /^\s*\|/.test(after));
    if ((t.quote === "`" && lang !== "node" && lang !== "python") || piped) addCommand(t.value);
    else if (i > listed && near(runs) && !/\b(?:print|console\.\w+|log\w*(?:\.\w+)?|puts|echo|raise|Error|help|description|usage)\s*\(?\s*[rbf]?$/.test(own)) {
      // ["git", "push", ref]: one word for each string, and for each value between them.
      const words = [shellWord(t.value)];
      let last = i;
      for (let from = t.end; words.length < 200; ) {
        const next = texts[last + 1];
        const between = clean.slice(from, Math.min(next?.start ?? clean.length, from + 200));
        const end = between.search(/[\])};{+]|\w+\s*[=:]/);
        const parts = between.slice(0, end < 0 ? undefined : end).split(",");
        for (const part of end < 0 ? parts.slice(1, -1) : parts.slice(1)) if (part.trim()) words.push(`'${UNKNOWN}'`);
        if (end >= 0 || !next || parts.length < 2 || next.start - from > 200) break;
        words.push(shellWord(next.value));
        from = next.end;
        last++;
      }
      if (words.length > 1) addCommand(words.join(" "));
      if (words.length === 1 || /\s/.test(t.value)) addCommand(t.value + (/^\s*\+/.test(after) ? UNKNOWN : ""));
      listed = last;
    }

    // ---- a file
    let text = lang === "perl" ? t.value.replace(/^\s*\+?[<>]{1,2}\s*/, "") : t.value;
    if (!text || text.length > 1024 || /[\n\0]|:\/\//.test(text) || text !== text.trim()) continue;
    if (/[\w)\]]\s*\[\s*$/.test(gap) && /^\s*\]/.test(after)) continue; // data["config"]
    // join("config", "a.json"), Path("config") / "a.json"
    for (let k = i; near(folders) && k + 1 < texts.length && texts[k + 1].start - texts[k].end < 20 && text.length < 1024; k++) {
      const between = clean.slice(texts[k].end, texts[k + 1].start);
      if (!/^\)?\s*(?:,|\/)\s*$/.test(between) || !/\bjoin\b|\bPath\b|\bresolve\b|\//.test(gap + between)) break;
      text += "/" + texts[k + 1].value;
    }
    const written = awk ? />\s*$/.test(gap) : near(writes);
    if (awk && !written && !/<\s*$/.test(gap)) continue;
    if (!/[./~]/.test(text) && !awk && !IN_FOLDER_CALL.test(gap) && !(given && folders.names.has(given))) continue;
    if (!loose && !written && !near(reads)) continue;
    const below = near(deletes) && !awk;
    addFile(text, written, below && written);
    if (text !== t.value && t.value.length > 1) addFile(t.value, written, below && written);
  }
  if (GIT_LIBRARY.test(clean) && /\.push\w*\b/.test(clean)) addCommand(`git push '${UNKNOWN}' '${UNKNOWN}'`);
  return out;
}
