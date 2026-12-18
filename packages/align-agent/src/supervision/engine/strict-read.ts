// A positive grammar for the two strict modes. This reader never executes text. Existing
// capability readers decide what a recognized command does and report missed writes.
import { scanHeredocs, shellWordsSplit, splitOps } from "./commands.ts";
import { expansionEnd, heredocSubstitutions, shellJoin } from "./shell-unwrap.ts";
import { untrusted } from "../untrusted.ts";
import { scrubPrefix } from "../scrub.ts";

const SHELL_SYNTAX = new Set([
  "alias", "unalias", "eval", "function", "trap", "coproc", "for", "do", "done", "while",
  "until", "if", "then", "elif", "else", "fi", "case", "esac", "select", "repeat", "foreach",
  "let", "typeset", "autoload", "zmodload", "emulate", "setopt", "unsetopt", "local", "declare",
  "fc", "builtin", "parallel", "su", "doas", "pkexec", "ionice", "stdbuf", "watch",
  "entr", "script", "expect", "tmux", "screen", "wsl", "osascript", "csh", "tcsh", "fish", "!", "[[", "]]",
]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL = /^(?:ba|da|z|k|a)?sh$/;
const WINDOWS = /^(?:pwsh|powershell|cmd)$/;
const EXEC_KEY = /^(?:alias\.|include(?:if)?\.|core\.(?:sshcommand|fsmonitor|editor|pager|hookspath)|filter\.|credential\..*helper|diff\..*command|merge\..*driver|pager\.|interactive\.difffilter|gpg\.program)/i;
const MAX_DEPTH = 12;
const snippet = (s: string, i = 0) => s.slice(i, i + 80) || "(incomplete command)";
const plainPath = (s: string | null | undefined) => !!s && !/[$`*?{}[\]\n]/.test(s) && !/^~[^/]/.test(s);

function gitSetting(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C" || a === "--git-dir" || a === "--work-tree") { i++; continue; }
    if (a === "config") return args.slice(i + 1).find(v => EXEC_KEY.test(v)) ?? null;
    if (!a.startsWith("-")) break;
    if (a.startsWith("--config-env")) return a;
    if (!a.startsWith("-c")) continue;
    const setting = a === "-c" ? args[++i] : a.slice(2);
    if (!setting || !setting.includes("=") || EXEC_KEY.test(setting) || setting.includes("$")) return setting || a;
  }
  return null;
}

function simpleStep(seg: string, depth: number): string | null {
  const { words, redirects } = shellWordsSplit(seg);
  for (const { op, target } of redirects) {
    if (!/^(?:\d+)?(?:<|>|>>|<<-?|>&|<&)$/.test(op) || !plainPath(target)) return op + (target ?? "");
  }
  let i = 0;
  while (i < words.length && ASSIGN.test(words[i])) i++;
  if (i === words.length) return null;
  let name = words[i];
  if (name === "env" && words.length === i + 1) return null;
  // Only transparent prefixes are understood here. Options that change the working
  // directory, select another interpreter or consume a program are separate operations.
  while (/^(?:env|command|exec|nohup|sudo|time|nice|timeout)$/.test(name)) {
    const env = name === "env";
    const timed = name === "timeout";
    i++;
    if (timed && !/^\d+(?:\.\d+)?[smhd]?$/.test(words[i++] ?? "")) return name;
    if (env && words[i] === "-C") {
      if (!plainPath(words[i + 1])) return name;
      i += 2;
    }
    if (env) while (ASSIGN.test(words[i] ?? "")) i++;
    if (words[i] === "--") i++;
    if (!words[i] || words[i].startsWith("-")) return name;
    name = words[i];
  }
  const prog = name.split(/[\\/]/).pop()!.replace(/\.exe$/i, "").toLowerCase();
  const args = words.slice(i + 1);
  if (!prog || /[$`*?{}[\]]/.test(name) || SHELL_SYNTAX.has(prog)) return snippet(name);
  if (prog === "git") return gitSetting(args);
  if (prog === "pushd" || prog === "popd") {
    const paths = args[0] === "-n" ? args.slice(1) : args;
    if (prog === "popd") return paths.length ? snippet(seg) : null;
    return paths.length === 1 && plainPath(paths[0]) ? null : snippet(seg);
  }
  if (prog === "xargs") {
    let at = 0;
    while (args[at]?.startsWith("-")) {
      const opt = args[at++];
      if (opt === "--") break;
      if (/^(?:-n|--max-args|-I|-P)$/.test(opt)) {
        if (!/^(?:\d+|\{\})$/.test(args[at++] ?? "")) return opt;
      } else if (!/^(?:-[0rt]+|-[nP]\d+|-I\{\}|--max-args=\d+)$/.test(opt)) return opt;
    }
    if (at === args.length) return null;
    if (!/^(?:cat|wc|grep|rg|ls|basename|dirname|head|tail|sort|sed|perl|rm|kill)$/.test(args[at])) return snippet(seg);
    return unreadPart(shellJoin(args.slice(at)), depth + 1);
  }
  if (prog === "cd" || prog === "source" || prog === ".") {
    return args.length === 1 && plainPath(args[0]) && !args[0].startsWith("-") ? null : snippet(seg);
  }
  if (SHELL.test(prog)) {
    if (args[0] === "-c" || args[0] === "-lc") return args[1] ? unreadPart(args[1], depth + 1) : prog;
    if (args.some(a => a.startsWith("-"))) return snippet(seg);
  }
  if (WINDOWS.test(prog)) {
    const body = args.slice(1).join(" ");
    if (!/^(?:\/c|-command|-c)$/i.test(args[0]) || !body || /[\r\n;|&^%!`$()<>]/.test(body)) return snippet(seg);
    return unreadPart(body, depth + 1);
  }
  return null;
}

/** First unrecognized piece, or null if all parts fit the plain grammar. Bound recursive
 * reads before inspecting nested shell bodies or command and process substitutions. */
export function unreadPart(command: string, depth = 0): string | null {
  if (depth >= MAX_DEPTH) return snippet(command);
  let text = command;
  if (text.includes("<<")) {
    const scan = scanHeredocs(text);
    if (scan.open || scan.unread || scan.unsure) return snippet(text, text.indexOf("<<"));
    for (const [i, body] of scan.bodies.entries()) {
      if (!scan.expands[i]) continue;
      if (body.includes("`")) return "`";
      for (const sub of heredocSubstitutions(body)) {
        const bad = unreadPart(sub, depth + 1);
        if (bad) return bad;
      }
    }
    // scanHeredocs has placed and removed the bodies, including those inside a
    // substitution. Its synthetic opener must not be parsed as a second heredoc.
    text = scan.bodies.length ? scan.text.replace(/<<HEREDOC/g, "<HEREDOC") : scan.text;
  }
  let quote = "";
  let start = 0;
  const parts: string[] = [];
  const placeholders = /(?:^|[|;\s])(?:find|xargs)\s/.test(text);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if ((text.charCodeAt(i) < 32 && c !== "\n") || c === "\x7f") return JSON.stringify(c);
    if (quote === "'") { if (c === quote) quote = ""; continue; }
    if (c === "\\") {
      if (!next || (next !== "\n" && next.charCodeAt(0) < 32)) return snippet(text, i);
      i++;
      continue;
    }
    if (c === "`" || (c === "$" && next && "{'\":[".includes(next))) return snippet(text, i);
    if ((c === "$" || (!quote && (c === "<" || c === ">"))) && next === "(") {
      const end = expansionEnd(text, i);
      if (text[i + 2] === "(" || text[end] !== ")" || end <= i + 2) return snippet(text, i);
      const bad = unreadPart(text.slice(i + 2, end), depth + 1);
      if (bad) return bad;
      parts.push(text.slice(start, i), "$SUB");
      start = end + 1;
      i = end;
      continue;
    }
    if (c === quote) { quote = ""; continue; }
    if (quote) continue;
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "{" && next === "}" && placeholders) { i++; continue; }
    if ("(){}".includes(c) || (c === "&" && !["&", ">", "<"].includes(text[i - 1]) && next !== "&")) return snippet(text, i);
    if (c === "#" && (i === 0 || /[\s;&|]/.test(text[i - 1]))) return snippet(text, i);
  }
  if (quote) return quote;
  if (parts.length) text = parts.join("") + text.slice(start);
  for (const { seg } of splitOps(text)) {
    const bad = simpleStep(seg, depth);
    if (bad) return bad;
  }
  return null;
}

export function unreadReason(mode: string, part: string): string {
  const detail = untrusted("command", scrubPrefix(snippet(part)).replace(/[\x00-\x1f\x7f]/g, " "));
  return `Align could not fully read this command, and this work is locked to ${mode}. Run it as plain separate steps. ${detail}`;
}
