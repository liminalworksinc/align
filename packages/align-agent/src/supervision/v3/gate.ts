// The v3 gate: three fixed rules the hook applies to a coding app's tool calls, and one line of instruction for the
// harness. Everything else passes untouched.
//
//   1. While v3 is on, starting another coding agent in a shell is answered with "use the Align tools".
//   2. The directory where Align keeps its approval key, provider key, rules, switch and pause is closed. This holds
//      while v3 is off too, once the directory exists: the switch and the keys are in it.
//   3. The `align v3` commands that widen what Align may do, and the one that prints what was sent, are for the person
//      to run in their own terminal.
//
// The rules are decided here from the tool call alone, so a hook process can apply them by itself: in every hook mode,
// and when the daemon is not running. They read command lines and paths as text. A command that computes a path at
// run time is outside what they can see, so they stop an agent that is over-eager, not a program that is hostile.
// This module depends on nothing else in v3, because every hook process loads it. Its imports outside node builtins
// are engine/own-args.ts (how the CLI reads `align mode` and `align boundary` arguments) and engine/shell-unwrap.ts,
// which import nothing themselves. shell-unwrap finds the commands hidden inside pseudo-terminal, keystroke and
// interpreter wrappers (`script -q /dev/null align ...`, `unbuffer codex`), so rules 1 and 3 read those
// too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dropRedirects, redirectWords, scanHeredocs, shellLeadEnd } from "../engine/commands.ts";
import { lockOwnCommand, PACKAGE_RUNNERS, packageRunnerAt, runnerScriptAt } from "../engine/own-args.ts";
import { backtickText, caseOp, caseWord, decodeShellEscapes, dollarQuoteEnd, envSplitOption, expansionEnd, funsubAt, funsubText, nestedCommands, newCaseTrack, WORD_BREAK, type CaseTrack } from "../engine/shell-unwrap.ts";

/** Added to the MCP server's instructions while v3 is on, so "have a review model review, fix or build" maps to the tools. */
export const V3_INSTRUCTIONS = " To have the configured review model review, fix or build something in the repository you are working in, call align_review " +
  "or align_change with cwd set to your working directory. Do not start codex, claude, opencode or gemini in a shell for that.";
/** The same line for a client that told Align which folder its session works in: there is no folder to pass. */
export const V3_INSTRUCTIONS_IN_FOLDER = " To have the configured review model review, fix or build something in the repository you are working in, call align_review " +
  "or align_change. Do not start codex, claude, opencode or gemini in a shell for that.";
export const v3Instructions = (knowsFolder: boolean): string => knowsFolder ? V3_INSTRUCTIONS_IN_FOLDER : V3_INSTRUCTIONS;

const EXECUTORS = new Set(["codex", "claude", "opencode", "gemini"]);
/** Words that run the next word as a program, and shell keywords that come before one. */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "nice", "sudo", "doas", "timeout", "xargs", "builtin", "noglob", "nocorrect",
  "stdbuf", "setsid", "busybox", "unbuffer", "caffeinate", "chronic", "npx", "bunx", "uvx", "pnpx",
  "if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "mksh", "ash"]);
/** Subcommands and flags that configure or describe the program, and start no agent. */
const HARMLESS = new Set(["--version", "-v", "-V", "--help", "-h", "mcp", "login", "logout", "doctor", "update", "completion"]);
/** `align v3` commands that widen what Align may do. Each one asks the person in a window, so the person starts it. */
const OWN_COMMANDS = new Set(["on", "resume", "limit", "approve"]);
/** A wrapper's options that take the next word as their value, so that word is not the program it runs. */
const WRAPPER_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt",
    "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot"]),
  doas: new Set(["-u", "-C"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  exec: new Set(["-a"]),
  xargs: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "--max-lines", "--max-args", "--max-procs", "--max-chars",
    "--delimiter", "--eof", "--arg-file", "--replace", "--process-slot-var"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  caffeinate: new Set(["-t", "-w"]),
  npx: new Set(["-p", "--package"]),
  bunx: new Set(["-p", "--package"]),
  uvx: new Set(["--from", "--with", "-p", "--python"]),
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

/**
 * The simple commands of one command line, each as its words. Enough of a shell reader to find program names: quotes
 * group words, a backslash escapes one character (a backslash-newline joins two lines), `$'...'` is decoded, a `#`
 * that starts a word begins a comment to the end of the line, and command substitution starts a command even inside
 * double quotes. A `${...}` is one piece of its word, read with its own quoting (shell-unwrap.ts expansionEnd), so a
 * quote inside it (`"${x:-"it's"}"`) opens nothing over the commands after it; the commands of the substitutions inside
 * it, and of a bash 5.3 `${ cmd; }`, are read too (R3-48). A `&` or `|` right after a `<` or `>` belongs to the
 * redirection (`>&2`, `2>&1`, `>|`), not a new command, and so does a `&` right before a `>` (`x&>y`, F1-6).
 */
/** Stands for the words before a command substitution, so the words after it are not read as a new program. */
const CONTINUED = "\u0000";

export function simpleCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote: string | null = null;
  // One frame per open `$(...)`: the quote state around it, nested subshell paren depth, and the case statements
  // open in it (caseWord, caseOp), so a pattern's `)` or an inner subshell's `)` (`"$( (echo hi); claude -p x )"`)
  // does not close the substitution and leave quotes out of step (F1-51).
  const outer: { quote: string | null; track: CaseTrack; depth: number }[] = [];
  const endWord = (): void => { if (started || word) words.push(word); word = ""; started = false; };
  const endCommand = (): void => { endWord(); if (words.length) commands.push(words); words = []; };
  // Just after a substitution closed: the next character continues its word (`$(x)#y` holds no comment).
  let glued = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const afterSubstitution = glued;
    glued = false;
    if (quote === "'") { if (c === "'") quote = null; else word += c; continue; }
    const frame = outer.at(-1);
    if (frame && quote === null) {
      // A word starts: case statements are followed (a plain word is taken whole), as the other readers do.
      if (!started && !word && !afterSubstitution && c !== "#" && !WORD_BREAK.has(c)) {
        const j = caseWord(command, i, frame.track);
        if (j > i) { word = command.slice(i, j); started = true; i = j - 1; continue; }
      }
      // Case syntax: a pattern list's `(`, `|` and `)` open and close nothing, and its words are no command; `;;`,
      // `;&` and `;;&` end the item's last command.
      const skip = caseOp(command, i, frame.track);
      if (skip) {
        if (c === ";") endCommand();
        else { word = ""; started = false; words = []; }
        i += skip - 1;
        continue;
      }
    }
    if (c === "$" && command[i + 1] === "(") { endCommand(); outer.push({ quote, track: newCaseTrack(), depth: 0 }); quote = null; i++; continue; }
    if (c === "$" && command[i + 1] === "{") {
      const end = expansionEnd(command, i);
      if (end < command.length) {
        if (funsubAt(command, i)) commands.push(...simpleCommands(funsubText(command, i, end)));
        else commands.push(...bracedCommands(command.slice(i + 2, end)));
        word += command.slice(i, end + 1);
        started = true;
        i = end;
        continue;
      }
    }
    if (c === "`") {
      // A backtick substitution runs to the next backtick that is not escaped, whatever quotes it holds: bash reads its
      // text as a string first, so a quote inside it covers nothing after it (`` echo `echo '`; cmd; echo `'` ``, R3-9,
      // F1-51). Its commands are read from that text after bash's unescaping (backtickText), and it is a piece of the
      // word it is in, as a `${...}` is. One that never closes is an ordinary character (a PowerShell line continuation).
      const end = expansionEnd(command, i);
      if (end < command.length) {
        commands.push(...simpleCommands(backtickText(command.slice(i + 1, end), quote === "\"")));
        word += command.slice(i, end + 1);
        i = end;
      } else word += c;
      started = true;
      continue;
    }
    if (quote === "\"") {
      if (c === "\"") quote = null;
      else if (c === "\\" && i + 1 < command.length) {
        if (command[i + 1] === "\r" && command[i + 2] === "\n") i += 2; // a CRLF backslash-newline joins the lines
        else if (command[++i] !== "\n") word += command[i]; // a backslash-newline joins the lines
      } else word += c;
      continue;
    }
    if (c === "(" && outer.length) { endCommand(); outer.at(-1)!.depth++; continue; }
    if (c === ")" && outer.length) {
      endCommand();
      const top = outer.at(-1)!;
      if (top.depth > 0) { top.depth--; continue; }
      outer.pop();
      quote = top.quote;
      words = [CONTINUED];
      glued = true;
      continue;
    }
    // `$'...'` (ANSI-C quoting) is one word with its escapes decoded: `$'\''` is a quote character, not a quote.
    if (c === "$" && command[i + 1] === "'") { const j = dollarQuoteEnd(command, i + 2); word += decodeShellEscapes(command.slice(i + 2, j), "dollar"); started = true; i = j; continue; }
    // A comment runs to the end of the line: a `#` that starts a word. A quote inside it opens nothing. A `#` after
    // other white space (a carriage return, a form feed) is inside a word: bash's blanks are only space and tab.
    if (c === "#" && !started && !word && !afterSubstitution && !/[^\S \t\n]/.test(command[i - 1] ?? "")) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; continue; }
    if (c === "'" || c === "\"") { quote = c; started = true; }
    else if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\r" && command[i + 2] === "\n") i += 2; // a CRLF backslash-newline joins the lines
      else if (command[++i] !== "\n") { word += command[i]; started = true; } // a backslash-newline joins the lines
    }
    else if ((c === "&" || c === "|") && /[<>]$/.test(word) && /[<>]/.test(command[i - 1] ?? "") && command[i - 2] !== "\\") word += c;
    // `&>` and `&>>` are a redirection after a word too: `align&>/dev/null mode off` is `align mode off &>/dev/null`
    // in bash and zsh (F1-6). The word before ends; the redirection is a word of its own.
    else if (c === "&" && command[i + 1] === ">") { endWord(); word = c; }
    else if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "(" || c === ")") endCommand();
    else if (/\s/.test(c)) endWord();
    else word += c;
  }
  endCommand();
  return commands;
}

/**
 * The simple commands of the substitutions inside the text of one `${...}` (between `${` and its `}`): each `$(...)`,
 * backtick and `${ cmd; }` in it, and those inside a `${...}` within it. Quotes inside are not followed, so a
 * substitution in single quotes there is read too (fail closed).
 */
function bracedCommands(inner: string): string[][] {
  const out: string[][] = [];
  for (let j = 0; j < inner.length; j++) {
    const c = inner[j];
    if (c === "\\") { j++; continue; }
    const paren = c === "$" && inner[j + 1] === "(" && inner[j + 2] !== "(";
    const tick = c === "`";
    const funsub = funsubAt(inner, j);
    if (!paren && !tick && !funsub) continue;
    const end = expansionEnd(inner, j);
    out.push(...simpleCommands(funsub ? funsubText(inner, j, end) : inner.slice(j + (tick ? 1 : 2), end)));
    j = end;
  }
  return out;
}

/**
 * Where the program of one simple command is, after variable assignments and wrapper words with their own arguments.
 * -1 for `command -v` and `command -V`, which only look a name up. `env -S "..."` has its words put in place, because
 * they are the command it runs. Changes `tokens` for that.
 */
function programAt(tokens: string[]): number {
  let i = 0;
  for (;;) {
    // Shell syntax (engine/commands.ts shellLeadEnd: `{`, `if`, `then`, `do`, `!`, `function NAME`, `coproc`),
    // VAR=value assignments, and redirections before the program, in any order (`{ A=1 2>/dev/null claude ...; }`).
    for (let lead = 0; lead < 64 && i < tokens.length; lead++) {
      const next = shellLeadEnd(tokens, i);
      if (next > i) { i = next; continue; }
      const r = ASSIGNMENT.test(tokens[i]) ? 1 : redirectWords(tokens[i]);
      if (r === 0) break;
      i += r;
    }
    const name = path.basename(tokens[i] ?? "").replace(/^g(?=(?:env|nohup|time|nice|timeout|xargs|stdbuf)$)/, ""); // GNU tools from Homebrew
    // A package runner runs the program it names (`npm exec -- align`, `pnpm dlx codex`; engine/own-args.ts
    // packageRunnerAt, R3-67).
    if (PACKAGE_RUNNERS.has(name)) {
      const at = packageRunnerAt(name, tokens.slice(i + 1));
      if (at < 0) return i;
      i += 1 + at;
      continue;
    }
    if (!WRAPPERS.has(name)) return i;
    i++;
    let envSplits = 0;
    while (i < tokens.length) { // the wrapper's own arguments
      const token = tokens[i];
      if (token === "--") { i++; break; }
      if (name === "command" && (token === "-v" || token === "-V" || (/^-[A-Za-z]+$/.test(token) && /[vV]/.test(token)))) return -1;
      const split = name === "env" && envSplits < 8 ? envSplitOption(token) : null;
      if (split) {
        envSplits++;
        const payload = split.inline !== null ? split.inline : (tokens[i + 1] ?? "");
        tokens.splice(i, split.inline !== null ? 1 : 2, ...(simpleCommands(payload)[0] ?? []));
        continue;
      }
      if (token.startsWith("--")) {
        if (!token.includes("=") && WRAPPER_VALUES[name]?.has(token)) i += 2;
        else i++;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        // Scan a short cluster left-to-right so `-uuser` consumes `user` instead of letting trailing `r` skip the program.
        const vals = WRAPPER_VALUES[name];
        let tookNext = false;
        if (vals) {
          for (let k = 1; k < token.length; k++) {
            if (vals.has(`-${token[k]}`)) {
              if (k === token.length - 1) tookNext = true;
              break;
            }
          }
        }
        i += tookNext ? 2 : 1;
        continue;
      }
      if (name === "timeout" && DURATION.test(token)) { i++; continue; }
      break;
    }
  }
}

/** The script argument given to a shell's `-c` / `--command` option, or null. */
function shellCScript(tokens: readonly string[], from: number): string | null {
  let sawC = false;
  let j = from;
  for (; j < tokens.length; j++) {
    const t = tokens[j];
    if (t === "--") { j++; break; }
    if (t.startsWith("--command=")) return t.slice("--command=".length);
    if (t === "--command") return tokens[j + 1] ?? null;
    if (t === "-o" || t === "+o" || t === "--rcfile" || t === "--init-file") { j++; continue; }
    if (t.startsWith("--")) continue;
    if ((t.startsWith("-") || t.startsWith("+")) && t.length > 1) {
      let extra = 0;
      for (let k = 1; k < t.length; k++) {
        if (t[k] === "c" && t[0] === "-") sawC = true;
        else if (t[k] === "o" || t[k] === "O") extra++;
      }
      j += extra;
      continue;
    }
    break;
  }
  return sawC && j < tokens.length ? tokens[j] : null;
}

/**
 * The simple commands of one command line for the own-command check: as written (a heredoc body read as commands too,
 * fail closed), and with its heredoc bodies taken out (engine/commands.ts scanHeredocs), so a quote in a body line
 * (`don't`, in a `git commit -F - <<'EOF'` message) cannot cover the commands after the body (R2-24). When Align could
 * not read every heredoc the way bash does, each line is read on its own too.
 */
function commandReadings(command: string): string[][] {
  const out = simpleCommands(command);
  if (!command.includes("<<") || !command.includes("\n")) return out;
  const scan = scanHeredocs(command, true);
  if (scan.text !== command) out.push(...simpleCommands(scan.text));
  if (scan.open) for (const line of scan.text.split("\n")) out.push(...simpleCommands(line));
  return out;
}

/**
 * Each program one command line would run, with its arguments: variable assignments and wrapper words are skipped,
 * and the script of `sh -c "..."` is read as a command line of its own.
 */
function* programs(command: string, depth = 0): Generator<{ program: string; args: string[] }> {
  for (const tokens of commandReadings(command)) {
    const i = programAt(tokens);
    if (i < 0) continue;
    const program = path.basename(tokens[i] ?? "").replace(/@.*$/, ""); // `npx codex@latest`
    if (!program) continue;
    if (SHELLS.has(program) && depth < 3) {
      // `bash -lc "codex exec ..."`, `bash -ce "..."`, `bash -o pipefail -c "..."`: the script is the command.
      const script = shellCScript(tokens, i + 1);
      if (script !== null) yield* programs(script, depth + 1);
      continue;
    }
    if (program === "script" && depth < 3) {
      // `script` gives a command a terminal of its own: `script -qc "align on" /dev/null`, or `script -q /dev/null align on`.
      const rest = tokens.slice(i + 1);
      const flag = rest.findIndex(token => /^-[a-zA-Z]*c$/.test(token) || token === "--command");
      if (flag >= 0 && rest[flag + 1]) yield* programs(rest[flag + 1], depth + 1);
      const file = rest.findIndex((token, at) => !token.startsWith("-") && rest[at - 1] !== "-t");
      if (file >= 0 && flag < 0) yield* programs(rest.slice(file + 1).map(word => `'${word.replaceAll("'", "'\\''")}'`).join(" "), depth + 1);
    }
    yield { program, args: tokens.slice(i + 1) };
  }
  // The commands a wrapper runs for the agent: `script -q /dev/null env -u CLAUDECODE align fleet resume-all`,
  // `unbuffer codex`, `tmux send-keys ... 'align mode off' Enter`, `python3 -c "import pty; pty.spawn([...])"`.
  // nestedCommands already follows wrappers inside wrappers (to depth 3), so each text is read once, without looking
  // through it again.
  if (depth === 0) {
    let texts: string[] = [];
    try {
      texts = nestedCommands(command);
    } catch {
      texts = [];
    }
    for (const text of texts) yield* programs(text, 1);
  }
}

/** The external executor one shell command line would start, or null. */
export function executorLaunched(command: string): string | null {
  for (const { program, args } of programs(command)) {
    if (!EXECUTORS.has(program)) continue;
    if (args[0] !== undefined && HARMLESS.has(args[0])) continue;
    return program;
  }
  return null;
}

/**
 * The Mission Control command these `align` arguments make that loosens a lock, as "align <words>", or null. Read as
 * the CLI reads them (engine/own-args.ts lockOwnCommand): `align mode --scope repo off` is `align mode off`, and an
 * option's value is never the mode or the subcommand, so `align mode draft-only --reason off` only tightens.
 */
function missionOwn(args: readonly string[]): string | null {
  const found = lockOwnCommand(args);
  return found === null ? null : `align ${found}`;
}

/**
 * The Align command in a command line that is the person's own to run, or null: one that turns Align on, ends a
 * pause, changes the limit, answers a request or changes what a person may send, and the two that print what a tool
 * call may not have: the exact bytes of a transfer, which may be content the app asking was never approved to
 * receive, and what other people wrote about their requests, which a session shared with another workspace would
 * pass on. A session reads requests with the align_inbox tool, which knows where the session is shared.
 * Applies to both top-level commands (`align on`, `align sent --show`, `align inbox --json`) and legacy `align v3 ...`,
 * and to the Mission Control and governed-launch human-only commands (`align approve-action`, `align mission pass`,
 * `align mode off`, `align fleet resume-all`, `align remote allow-escalate on`, `align afk`, `align back`, `align relay`,
 * `align go remote`, `align launch --remote-control|--exec-mode remote|--chrome|--cloud|--trust-recipe`, and the rest of
 * own-args.ts LOCK_OWN). The command is read as typed and inside every wrapper nestedCommands sees through.
 */
export function ownCommand(command: string): string | null {
  for (const found of programs(command)) {
    let { program, args } = found;
    // `node /path/to/cli.js on` and `node /path/to/cli.js v3 on` are the same command, after the runner's options and
    // subcommand too (`node --no-warnings dist/cli.js`, `deno run -A src/cli.ts`; engine/own-args.ts runnerScriptAt,
    // R3-67). `npx @liminal/align-agent` names the package's program.
    const script = runnerScriptAt(program, args);
    if (script >= 0) { program = "align"; args = args.slice(script + 1); }
    if (program === "align-agent") program = "align";
    if (program !== "align") continue;
    const cleanArgs = dropRedirects([...args]);
    const legacy = cleanArgs[0] === "v3";
    const sub = legacy ? cleanArgs[1] : cleanArgs[0];
    const rest = legacy ? cleanArgs.slice(2) : cleanArgs.slice(1);
    const prefix = legacy ? "align v3" : "align";
    if (sub !== undefined && OWN_COMMANDS.has(sub)) return `${prefix} ${sub}`;
    const mission = legacy ? null : missionOwn(cleanArgs);
    if (mission) return mission;
    // `drafts <person> off`, plain `off` and a plain `sent`/`receipt` take nothing new, so they pass.
    if (sub === "off" && rest.includes("--forget-keys")) return `${prefix} off --forget-keys`;
    if (sub === "drafts" && rest.includes("on")) return `${prefix} drafts`;
    if (sub === "sandbox" && rest[0] === "setup") return `${prefix} sandbox setup`;
    if ((sub === "sent" || sub === "receipt") && rest.some(arg => arg === "--show" || arg.startsWith("--show="))) return `${prefix} ${sub} --show`;
    // The plain listing has no word of the sender's when no person is at the terminal. The JSON one carries each
    // request's summary, and with an id the command prints the whole text.
    // Top-level `align requests --json` is the separate workspace-directives command, not the list of teammate requests.
    if (sub === "inbox" || (legacy && sub === "requests")) {
      if (rest.includes("--json")) return `${prefix} ${sub} --json`;
      if (rest.some(arg => !arg.startsWith("-"))) return `${prefix} ${sub} <id>`;
    }
  }
  return null;
}

/** True when `file` is `dir` or under it. `fold` compares without regard to letter case. */
function inside(dir: string, file: string, fold = false): boolean {
  const rel = fold ? path.relative(dir.toLowerCase(), file.toLowerCase()) : path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * True when the volume `dir` is on does not tell letter case apart, as a Mac's does not by default. Found from the
 * deepest part of the path that exists: the same folder is found under a name with its case changed.
 */
function foldsCase(dir: string): boolean {
  let at = path.resolve(dir);
  let volume: fs.Stats | null = null;
  for (let i = 0; i < 64 && !volume; i++) {
    try { volume = fs.statSync(at); } catch {
      const parent = path.dirname(at);
      if (parent === at) return false;
      at = parent;
    }
  }
  if (!volume) return false;
  for (let part = at; path.dirname(part) !== part; part = path.dirname(part)) {
    let own: fs.Stats;
    try { own = fs.statSync(part); } catch { return false; }
    if (own.dev !== volume.dev) return false; // a folder on another volume says nothing about this one
    const name = path.basename(part);
    const changed = name.toUpperCase() !== name ? name.toUpperCase() : name.toLowerCase();
    if (changed === name) continue; // no letters to change
    try {
      const other = fs.statSync(path.join(path.dirname(part), changed));
      return other.dev === own.dev && other.ino === own.ino;
    } catch { return false; }
  }
  return false;
}

/**
 * Where a path really is: its deepest existing part as the system resolves it, and the rest as written. The native
 * call is the system's own realpath. Unlike the JavaScript one it takes a `..` after a symbolic link from where the
 * link leads, as opening the path does, and it gives the letter case stored on disk, so `V3` on a volume that does not
 * tell case apart is found to be `v3`. Give it the path as written, before any `..` is taken away as text.
 */
function realPlace(file: string): string {
  const rest: string[] = [];
  let at = file;
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync.native(at), ...rest); } catch { /* this part does not exist: try its parent */ }
    const parent = path.dirname(at);
    if (parent === at) break;
    rest.unshift(path.basename(at));
    at = parent;
  }
  return path.normalize(file);
}

/**
 * A path a tool call names, read from `from` when it is relative: `file` with `..` taken as text, and `raw` as written,
 * for realPlace. Null for a relative path with no directory to read it from.
 */
function located(text: string, from: string | null): { file: string; raw: string } | null {
  if (path.isAbsolute(text)) return { file: path.normalize(text), raw: text };
  return from ? { file: path.resolve(from, text), raw: `${from}/${text}` } : null;
}

/** True while `align on` is in effect for this Align home. The same answer as v3EnabledAt in config.ts. */
export function v3SwitchedOn(alignHomeDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ALIGN_V3 === "0") return false;
  if (env.ALIGN_V3 === "1") return true;
  try { return fs.existsSync(path.join(alignHomeDir, "v3", "enabled")); } catch { return false; }
}

export interface GateContext {
  /** The directory the tool call runs in, when the hook knows it. Relative paths are read from here. */
  readonly cwd?: string | null;
  /** True while v3 is on. Read from the Align home when not given. */
  readonly on?: boolean;
}

/**
 * The protected directory as it is named and as it really is, when a link leads to it, and whether its volume tells
 * letter case apart. Where it does not, a part of a path that does not exist yet, such as `V3/enabled` before the
 * first `align on`, and a path written inside a script are matched without regard to case.
 */
interface Closed { readonly dirs: readonly string[]; readonly fold: boolean }

function closedDirs(alignHomeDir: string): Closed {
  const dir = path.resolve(alignHomeDir, "v3");
  const real = realPlace(dir);
  return { dirs: real === dir ? [dir] : [dir, real], fold: foldsCase(alignHomeDir) };
}

function isClosed(file: string, closed: Closed, followLinks: boolean, raw = file): boolean {
  if (closed.dirs.some(dir => inside(dir, file, closed.fold))) return true;
  if (!followLinks) return false;
  const real = realPlace(raw);
  return real !== file && closed.dirs.some(dir => inside(dir, real, closed.fold));
}

/**
 * True when a search that reads every file under `root` reads the closed directory: it is under the root and, for a
 * search that skips hidden folders, no folder on the way there has a hidden name.
 */
function searchReaches(root: { file: string; raw: string }, closed: Closed, followLinks: boolean, skipsHidden: boolean): boolean {
  const places = followLinks ? [root.file, realPlace(root.raw)] : [root.file];
  return places.some(place => closed.dirs.some(dir => inside(place, dir, closed.fold) &&
    (!skipsHidden || path.relative(place, dir).split(path.sep).every(part => !part.startsWith(".")))));
}

/** Programs that read every file under the directories they are given. */
const TREE_SEARCHERS = new Set(["rg", "ag", "ack", "ugrep", "ug"]);
/** Of those, the ones that skip hidden folders unless told otherwise. ack and grep -r go into them. */
const SKIPS_HIDDEN = new Set(["rg", "ag", "ugrep"]);
/** The options that tell them to search hidden folders: --hidden, --unrestricted, and -u or -. in a group. */
const SEARCHES_HIDDEN = (word: string): boolean => word === "--hidden" || word === "--unrestricted" ||
  (/^-[^-]/.test(word) && /[u.]/.test(word));
const GREPS = new Set(["grep", "egrep", "fgrep"]);

/** One simple command that searches the content of every file under a directory: its arguments, and whether it skips hidden folders. */
interface TreeSearch { readonly args: readonly string[]; readonly skipsHidden: boolean }

/** The search when one simple command reads the content of every file under a directory, as rg and grep -r do, or null. */
function searchesTree(tokens: readonly string[]): TreeSearch | null {
  if (tokens[0] === CONTINUED) return null;
  const words = [...tokens];
  const at = programAt(words);
  if (at < 0) return null;
  const program = path.basename(words[at] ?? "");
  const args = words.slice(at + 1);
  if (TREE_SEARCHERS.has(program)) {
    // A ripgrep configuration file can turn on --hidden, so a search that may read one is taken to search them.
    const configured = program === "rg" && (!!process.env.RIPGREP_CONFIG_PATH || words.slice(0, at).some(word => word.startsWith("RIPGREP_CONFIG_PATH=")));
    return { args, skipsHidden: SKIPS_HIDDEN.has(program) && !configured && !args.some(SEARCHES_HIDDEN) };
  }
  const recursive = GREPS.has(program) && args.some(word =>
    word === "--recursive" || word === "--dereference-recursive" || (/^-[A-Za-z0-9]*[rR]/.test(word) && !word.startsWith("--")));
  return recursive ? { args, skipsHidden: false } : null;
}

/**
 * True when a search names the folders or files it reads, so it does not read the directory it runs in. Its first word
 * that is not an option or a redirection is taken as the pattern, and a later one that names a path that exists is a
 * place to search. An option's value can look like the pattern, so a search whose words name nothing that exists is
 * taken to search the directory it runs in.
 */
function namesRoot(args: readonly string[], at: string, alignHomeDir: string): boolean {
  const operands: string[] = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (/^\d*[<>]+&?$/.test(word)) { i++; continue; } // a redirection and the file it names
    if (/^\d*[<>]/.test(word)) continue; // a redirection glued to its file
    if (options && word === "--") { options = false; continue; }
    if (options && word.startsWith("-") && word !== "-") continue;
    operands.push(word);
  }
  return operands.slice(1).some(word => {
    const found = located(expanded(word, alignHomeDir), at);
    try { return !!found && fs.existsSync(found.file); } catch { return false; }
  });
}

/** A word of a command line as the shell would expand it, for the few expansions that name the home directories. */
function expanded(word: string, alignHomeDir: string): string {
  const home = os.homedir();
  return word
    .replace(/^\d*[<>]+&?/, "") // a redirection glued to its target
    .replace(/^file:\/\//, "")
    .replace(/^~(?=\/|$)/, home)
    .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/\$\{ALIGN_HOME\}|\$ALIGN_HOME(?![A-Za-z0-9_])/g, alignHomeDir);
}

const MAX_LINK_CHECKS = 32;

/** A character that can be part of a file name, so a spelling that runs into one names some other path. */
const NAME_CHAR = /[A-Za-z0-9_.-]/;

/** True when `text` contains `spelling` as a whole path: not as the start of a longer name, like `v3-notes`. */
function spelled(text: string, spelling: string, wholeStart: boolean): boolean {
  for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
    const before = at > 0 ? text[at - 1] : "";
    const after = text[at + spelling.length] ?? "";
    if (NAME_CHAR.test(after)) continue;
    if (wholeStart && before !== "" && NAME_CHAR.test(before)) continue;
    return true;
  }
  return false;
}

/** True when a token looks like a path targeting `v3` (used as a fail-closed fallback past link-follow limits). */
function looksLikeV3Path(text: string, fold: boolean): boolean {
  const cased = fold ? text.toLowerCase() : text;
  return spelled(cased, "v3", true) && (cased === "v3" || text.includes("/") || text.includes("\\"));
}

/**
 * Why a command line is stopped for the closed directory, or null: it names it, spelled out as text or as a path read
 * from where it runs, or it searches every file of a directory it is under.
 */
function commandNamesClosed(command: string, alignHomeDir: string, closed: Closed, cwd: string | null): string | null {
  const home = os.homedir();
  // Spelled out anywhere in the line, which covers a path inside a script passed to `python -c` or `node -e`. Where
  // the volume does not tell case apart, neither does this.
  const spellings = new Set<string>(closed.dirs);
  for (const dir of closed.dirs) {
    if (!inside(home, dir) || dir === home) continue;
    const rel = path.relative(home, dir);
    for (const prefix of ["~/", "$HOME/", "${HOME}/"]) spellings.add(prefix + rel);
  }
  const cased = (text: string): string => closed.fold ? text.toLowerCase() : text;
  const line = cased(command);
  for (const spelling of spellings) if (spelled(line, cased(spelling), false)) return CLOSED_COMMAND;
  // A home directory with a dot name, as the default ones have, is told apart from other paths by its name alone.
  const base = path.basename(path.resolve(alignHomeDir));
  if (base.startsWith(".") && base.length > 2 && spelled(line, cased(`${base}/v3`), true)) return CLOSED_COMMAND;

  // Each word, read as a path from the directory the command runs in. `cd` moves that directory for what follows.
  // Every word is read, however long the line: a check that stopped partway would let the rest through.
  let at = cwd && path.isAbsolute(cwd) ? cwd : null;
  if (at && isClosed(at, closed, true)) return CLOSED_COMMAND;
  let links = 0;
  const follows = (wanted: boolean): boolean => {
    const follow = wanted && links < MAX_LINK_CHECKS;
    if (follow) links++;
    return follow;
  };
  for (const tokens of simpleCommands(command)) {
    const moves = tokens[0] === "cd" || tokens[0] === "pushd";
    // A search through every file under a directory reads the closed one when it is under it. With no directory
    // named it searches the one it runs in.
    const search = searchesTree(tokens);
    if (search && at && !namesRoot(search.args, at, alignHomeDir) &&
      searchReaches({ file: at, raw: at }, closed, follows(true), search.skipsHidden)) return CLOSED_SEARCH;
    for (const [index, token] of tokens.entries()) {
      if (token === CONTINUED) continue;
      const word = expanded(token, alignHomeDir);
      const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : null; // VAR=path and --flag=path
      for (const text of value === null ? [word] : [word, value]) {
        if (!text || text.length > 4096 || text.includes("\n")) continue;
        const found = located(text, at);
        if (!found) continue;
        // Also resolve symlinks for existing bare relative names without `/`.
        const wantFollow = (moves && index === 1) || text.includes("/") ||
          (links < MAX_LINK_CHECKS && fs.lstatSync(found.file, { throwIfNoEntry: false }) !== undefined);
        const follow = follows(wantFollow);
        if (isClosed(found.file, closed, follow, found.raw)) return CLOSED_COMMAND;
        if (!follow && links >= MAX_LINK_CHECKS && looksLikeV3Path(text, closed.fold)) return CLOSED_COMMAND;
        if (search && index > 0 && searchReaches(found, closed, follow, search.skipsHidden)) return CLOSED_SEARCH;
      }
    }
    if (moves) {
      // `cd` takes `..` as text, as the shell does unless told `-P`.
      const target = tokens[1] === undefined ? home : tokens[1] === "-" ? null : expanded(tokens[1], alignHomeDir);
      at = target === null ? null : located(target, at)?.file ?? null;
      if (at && isClosed(at, closed, follows(true))) return CLOSED_COMMAND;
    }
  }
  return null;
}

// Nothing here says how to name the folder: a hook does not know whether this client told Align its folder, and the
// tool's own listing does.
const LAUNCH = (executor: string): string => `Align: do not start ${executor} in a shell. To have the configured review model review code call the align_review tool, and to have it ` +
  "make a change call the align_change tool. This tool call was not run.";
const CLOSED_COMMAND = "Align: this command names the directory where Align keeps its approval key and provider key. This tool call was not run.";
const CLOSED_FILE = "Align: this file is in the directory where Align keeps its approval key and provider key. This tool call was not run.";
const CLOSED_SEARCH = "Align: this search would read every file in the directory where Align keeps its approval key and provider key. " +
  "Search a folder that does not hold it. This tool call was not run.";
const TOO_DEEP = "Align: this tool call is nested too deeply for Align to check it for the directory where Align keeps its approval key " +
  "and provider key. This tool call was not run.";
const OWN = (command: string): string => `Align: \`${command}\` is for the person at this computer to run, in their own terminal. Ask them to run it. This tool call was not run.`;

/**
 * Why this tool call is stopped, or null. `kind` and `target` are the hook handler's normalized form: for a shell
 * command the target is the command line, for a file read or edit it is the path.
 */
export function gateReason(item: { kind: string; target?: string | null }, alignHomeDir: string, ctx: GateContext = {}): string | null {
  const target = item.target ?? "";
  if (!target) return null;
  const closed = closedDirs(alignHomeDir);
  if (item.kind === "shell" || item.kind === "git") {
    const on = ctx.on ?? v3SwitchedOn(alignHomeDir);
    const executor = on ? executorLaunched(target) : null;
    if (executor) return LAUNCH(executor);
    const own = ownCommand(target);
    if (own) return OWN(own);
    return commandNamesClosed(target, alignHomeDir, closed, ctx.cwd ?? null);
  }
  if (item.kind === "file_read" || item.kind === "file_edit" || item.kind === "search") {
    const text = expanded(target, alignHomeDir);
    const found = located(text, item.kind !== "search" && ctx.cwd && path.isAbsolute(ctx.cwd) ? ctx.cwd : null);
    return found && isClosed(found.file, closed, true, found.raw) ? CLOSED_FILE : null;
  }
  return null;
}

/** Argument names under which a tool takes a file or directory. Matched without case, as a whole name or a part. */
const PLACE_ARGUMENT = /path|file|dir|folder|root|cwd|uri|location|notebook|workspace|source|destination/i;
/** Argument names under which a tool takes a path glob or pattern (not a root folder on its own). */
const PATTERN_ARGUMENT = /pattern|glob/i;
/** Argument names that carry a base directory for sibling relative paths or patterns. */
const BASE_DIR_ARGUMENT = /path|dir|folder|root|cwd|location|workspace/i;
/** Argument names that carry what goes into a file or to a model. Their text is content, never a path to open. */
const CONTENT_ARGUMENT = /content|string|^(new|old)_?str$|^text$|^body$|^prompt$|^message$|^description$|^instructions?$|^explanation$|^task$/i;
/** Argument names under which a shell tool takes the directory its command runs in. */
const COMMAND_DIR = /^(cwd|workdir|working_?dir(ectory)?)$/i;
/** At most this many paths of one call are followed through links. Every path is still checked as written. */
const MAX_FOLLOWS = 256;
/** Arguments nested deeper than this are not read, so the call is stopped. No tool takes arguments this deep. */
const MAX_DEPTH = 64;
/** Tools that read the content of every file under a directory they are given, not only the names. */
const CONTENT_SEARCH = /grep|search_file_content|read_many|codebase_search/i;

/** The directory a shell tool was told to run its command in, when its arguments name one. */
function commandDir(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  for (const [name, value] of Object.entries(input)) {
    if (COMMAND_DIR.test(name) && typeof value === "string" && path.isAbsolute(value)) return path.normalize(value);
  }
  return null;
}

/**
 * The same directory rule for a tool's arguments as the harness sent them, whatever the tool is called: a search, a
 * listing or a tool of an MCP server names its directory in an argument no normalized form carries. `searches` says
 * the tool reads every file under a directory it is given, so a directory the closed one is under is stopped too, and
 * so is the directory the call works in when the search names no file or folder.
 */
export function gateToolInput(input: unknown, alignHomeDir: string, ctx: GateContext = {}, searches = false): string | null {
  const closed = closedDirs(alignHomeDir);
  const cwd = ctx.cwd && path.isAbsolute(ctx.cwd) ? ctx.cwd : null;
  const cased = (text: string): string => closed.fold ? text.toLowerCase() : text;
  let followed = 0;
  // Whether the call names a file or folder at all. A search that names none searches the folder it works in.
  let namesPlace = false;
  // Every string is read: a check that stopped after a number of them would let the rest through.
  const walk = (value: unknown, key: string, depth: number, base: string | null): string | null => {
    if (typeof value === "string") {
      if (!value || value.length > 4096 || value.includes("\n")) return null;
      const isPlace = PLACE_ARGUMENT.test(key);
      const names = isPlace || PATTERN_ARGUMENT.test(key);
      if (isPlace) namesPlace = true;
      if (!names && CONTENT_ARGUMENT.test(key)) return null;
      const text = expanded(value, alignHomeDir);
      if (path.isAbsolute(text)) {
        const found = located(text, null)!;
        const follow = followed < MAX_FOLLOWS;
        if (follow) followed++;
        if (isClosed(found.file, closed, follow, found.raw)) return CLOSED_FILE;
        if (!follow && looksLikeV3Path(text, closed.fold)) return CLOSED_FILE;
        // A search tool goes into hidden folders: Claude Code's Grep runs ripgrep with --hidden.
        return searches && isPlace && searchReaches(found, closed, follow, false) ? CLOSED_SEARCH : null;
      }
      if (!names) return null;
      const bases = base && base !== cwd ? [base, ...(cwd ? [cwd] : [])] : (cwd ? [cwd] : []);
      for (const b of bases) {
        const found = located(text, b)!;
        const wantFollow = text.includes("/") || (followed < MAX_FOLLOWS && fs.lstatSync(found.file, { throwIfNoEntry: false }) !== undefined);
        const follow = wantFollow && followed < MAX_FOLLOWS;
        if (follow) followed++;
        if (isClosed(found.file, closed, follow, found.raw)) return CLOSED_FILE;
        if (!follow && wantFollow && looksLikeV3Path(text, closed.fold)) return CLOSED_FILE;
        if (closed.dirs.some(dir => inside(b, dir, closed.fold) && spelled(cased(text), cased(path.relative(b, dir)), true))) return CLOSED_FILE;
        if (searches && isPlace && searchReaches(found, closed, follow, false)) return CLOSED_SEARCH;
      }
      return null;
    }
    if (typeof value !== "object" || value === null) return null;
    if (depth >= MAX_DEPTH) return TOO_DEEP;
    if (Array.isArray(value)) {
      for (const entry of value) {
        const reason = walk(entry, key, depth + 1, base);
        if (reason) return reason;
      }
      return null;
    }
    let nextBase = base;
    for (const [name, entry] of Object.entries(value)) {
      if (BASE_DIR_ARGUMENT.test(name) && typeof entry === "string") {
        const candidate = expanded(entry, alignHomeDir);
        if (path.isAbsolute(candidate)) {
          nextBase = path.normalize(candidate);
          break;
        }
      }
    }
    for (const [name, entry] of Object.entries(value)) {
      const reason = walk(entry, name, depth + 1, nextBase);
      if (reason) return reason;
    }
    return null;
  };
  const reason = walk(input, "", 0, cwd);
  if (reason) return reason;
  return searches && !namesPlace && cwd && searchReaches({ file: cwd, raw: cwd }, closed, true, false) ? CLOSED_SEARCH : null;
}

/** One tool call: its normalized items, and its arguments as sent. Null when nothing is stopped. Never throws. */
export function gateToolCall(call: {
  readonly items: readonly { kind: string; target?: string | null }[]; readonly input?: unknown; readonly tool?: string | null;
}, alignHomeDir: string, ctx: GateContext = {}): string | null {
  try {
    const resolved: GateContext = { cwd: commandDir(call.input) ?? ctx.cwd ?? null, on: ctx.on ?? v3SwitchedOn(alignHomeDir) };
    for (const item of call.items) {
      const reason = gateReason(item, alignHomeDir, resolved);
      if (reason) return reason;
    }
    if (call.input === undefined || call.input === null) return null;
    // A tool of an MCP server called through a tool that calls others is named in the arguments.
    const named = typeof call.input === "object" ? call.input as Record<string, unknown> : {};
    const searches = [call.tool, named.ToolName, named.tool_name, named.toolName].some(name => typeof name === "string" && CONTENT_SEARCH.test(name));
    return gateToolInput(call.input, alignHomeDir, resolved, searches);
  } catch {
    return null;
  }
}
