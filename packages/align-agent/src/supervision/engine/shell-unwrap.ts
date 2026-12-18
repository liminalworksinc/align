// The commands hidden inside other commands. An agent can run `align fleet resume-all` directly, or hand it to a
// program that runs it for it: a pseudo-terminal wrapper (`script -q /dev/null align ...`, `unbuffer`, `expect`), a
// terminal multiplexer that types it (`tmux send-keys`, `screen -X stuff`), or an interpreter given code as a string
// (`bash -c`, `python -c`, `node -e`, `perl -e`, `ruby -e`). nestedCommands returns those inner command texts so the
// mission guard, the outbound classifier and the v3 gate can judge each one as if it had been typed.
//
// Pure and import-light: only node builtins, loaded on hook paths. Nothing here runs or opens anything. Every wrapper
// is read with its own options, so an option's value is never taken for the command (`script -t 0 out.log cmd`,
// `tmux send-keys -t pane ...`). Interpreter code that is not shell (Python, JavaScript, Perl, Ruby, PHP, AppleScript,
// Tcl, awk) is returned as it is, and the command strings it hands to the operating system (`os.system("...")`,
// `pty.spawn([...])`, `execSync("...")`, Perl backticks, Tcl `spawn`) are returned as commands of their own.
//
// This is best effort, as the plan's known limits say: variables, aliases, command substitution and encoded text can
// hide a command. engine/commands.ts WRAPPERS and stripWrappers stay as they are (they feed commandPrefix).

/** How many wrappers deep nestedCommands looks: the inner text of an inner text of an inner text. */
const MAX_DEPTH = 3;
/** At most this many inner texts per call, so a pathological command line cannot slow a hook down. */
const MAX_TEXTS = 200;
/** Substitutions nested deeper than this are read as plain text, so `$($($(...)))` cannot cost quadratic time. */
const MAX_FRAMES = 16;

/**
 * The inner command texts of every pseudo-terminal, keystroke and interpreter wrapper in a command line, recursively
 * to depth 3, outermost first, without duplicates. The command line itself is not included. Shell code comes back as
 * a command line; non-shell interpreter code comes back as its code text plus each command string it runs.
 */
export function nestedCommands(cmd: string): string[] {
  return nestedCommandsInfo(cmd).texts;
}

/**
 * nestedCommands plus whether the walk stopped early: more than MAX_TEXTS inner texts, or a wrapper nested deeper
 * than MAX_DEPTH that still hands on a command. A caller that blocks or holds commands must treat `truncated` as a
 * command it could not check (fail closed), since what lies past a cap was never read.
 */
export function nestedCommandsInfo(cmd: string): { texts: string[]; truncated: boolean } {
  if (typeof cmd !== "string" || !cmd.trim()) return { texts: [], truncated: false };
  const out = new Collector();
  try {
    for (const simple of readShell(cmd)) walk(simple, 0, out);
    // cmd.exe and PowerShell do not escape with a backslash: `C:\Windows\System32\cmd.exe /c ...` read the POSIX way
    // names no program. A line that looks like Windows is read the literal way too (the Collector keeps each text once).
    if (looksWindows(cmd)) for (const simple of readShell(cmd, true)) walk(simple, 0, out);
  } catch {
    // A reader fault keeps what was found and says the rest was not read: the callers treat that as too deeply
    // wrapped to check, never as "nothing nested".
    out.truncated = true;
  }
  return { texts: out.texts, truncated: out.truncated };
}

class Collector {
  readonly texts: string[] = [];
  /** Set when a text was dropped because the list was full, or a nested wrapper was past MAX_DEPTH. */
  truncated = false;
  private readonly seen = new Set<string>();
  get full(): boolean {
    return this.texts.length >= MAX_TEXTS;
  }
  add(text: string): boolean {
    const t = text.trim();
    if (!t || this.seen.has(t)) return false;
    if (this.full) {
      this.truncated = true;
      return false;
    }
    this.seen.add(t);
    this.texts.push(t);
    return true;
  }
}

// ---- Reading a shell command line ----------------------------------------------------------------------------------

/** One simple command: its words with quotes removed, the text it reads on stdin, and the command piped into it. */
interface Simple {
  words: string[];
  /** Each word as written (quotes and backslashes kept), when the reader saw it; parallel to words. */
  raws?: string[];
  stdin: string | null;
  pipeIn: Simple | null;
}

interface Frame {
  cmd: Simple;
  word: string;
  started: boolean;
  quote: '"' | null;
  kind: "top" | "paren" | "tick";
  open: number;
  hereString: boolean;
  /** The next word is a redirect target, not an argument; "input" when it is the file stdin is read from. */
  skipTarget: boolean | "input";
  /** The simple commands this frame finished (for a substitution, what it runs). */
  made: Simple[];
  /** Where the current word starts in the text, for its raw form. */
  wstart: number;
}

interface PendingHeredoc {
  delim: string;
  stripTabs: boolean;
  target: Simple;
}

const ANSI: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Backslash escapes decoded the way bash does in `$'...'` (mode "dollar"), in `echo -e` ("echo") and in a printf
 * format ("printf"): the letter escapes (\n, \t, \e, ...), \xHH (one or two hex digits), octal (\NNN in $'...' and
 * printf, \0NNN in echo), \uHHHH (one to four hex digits) and \UHHHHHHHH (one to eight) as code points, and \cX as
 * control-X in $'...'; in echo and printf \c ends the output. Bytes from \x and octal escapes that form UTF-8 are read
 * as UTF-8 (`$'\xe2\x80\x94'` is an em dash), other bytes as single characters. An unknown escape stays as written.
 * Shared by the three command readers (here, engine/outbound.ts, engine/destructive.ts) so they decode alike.
 */
export function decodeShellEscapes(s: string, mode: "dollar" | "echo" | "printf"): string {
  if (typeof s !== "string" || !s.includes("\\")) return typeof s === "string" ? s : "";
  let out = "";
  let bytes: number[] = [];
  const flush = (): void => {
    if (!bytes.length) return;
    try {
      out += UTF8.decode(Uint8Array.from(bytes));
    } catch {
      // Not UTF-8: one character per byte, in chunks (spreading a long run into one call overflows the stack).
      for (let k = 0; k < bytes.length; k += 4096) out += String.fromCharCode(...bytes.slice(k, k + 4096));
    }
    bytes = [];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\" || i + 1 >= s.length) {
      flush();
      out += c;
      continue;
    }
    const n = s[i + 1];
    const after = s.slice(i + 2, i + 10);
    if (n === "x") {
      const m = /^[0-9a-fA-F]{1,2}/.exec(after);
      if (m) {
        bytes.push(parseInt(m[0], 16));
        i += 1 + m[0].length;
        continue;
      }
    }
    if (mode === "echo" ? n === "0" : /[0-7]/.test(n)) {
      const digits = mode === "echo" ? /^[0-7]{0,3}/.exec(after)![0] : /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))![0];
      bytes.push(parseInt(digits || "0", 8) & 0xff);
      i += mode === "echo" ? 1 + digits.length : digits.length;
      continue;
    }
    flush();
    if (n === "u" || n === "U") {
      const m = (n === "u" ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(after);
      const cp = m ? parseInt(m[0], 16) : NaN;
      if (m && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
        i += 1 + m[0].length;
        continue;
      }
    }
    if (n === "c") {
      if (mode !== "dollar") return out;
      if (i + 2 < s.length) {
        out += String.fromCharCode(s.charCodeAt(i + 2) & 0x1f);
        i += 2;
        continue;
      }
    }
    const letter = ANSI[n];
    out += letter ?? `\\${n}`;
    i++;
  }
  flush();
  return out;
}

/** The end of a `$'...'` body that starts at `from` (just after the opening quote): the index of its closing quote. */
export function dollarQuoteEnd(text: string, from: number): number {
  let j = from;
  for (; j < text.length && text[j] !== "'"; j++) if (text[j] === "\\" && j + 1 < text.length) j++;
  return j;
}

/**
 * The simple commands of a shell command line, those inside command substitutions included. Quotes group words, a
 * backslash escapes one character, `$'...'` is decoded, comments are skipped, redirections are dropped (a heredoc or
 * here-string becomes the command's stdin), and `$(...)`, backticks and `<(...)` start commands of their own.
 */
/** A drive path (`C:\`), a Windows shell by name, or a PowerShell backtick line continuation. */
function looksWindows(text: string): boolean {
  return /(^|[\s"'=,])[A-Za-z]:\\/.test(text) || /(?:^|[\s;&|("'\\/])(?:powershell|pwsh|cmd)(?:\.exe)?(?=[\s"']|$)/i.test(text) || /`\r?\n/.test(text);
}

/** `literal` reads the Windows way: a backslash is a path separator, never an escape. */
function readShell(text: string, literal = false): Simple[] {
  const done: Simple[] = [];
  const pending: PendingHeredoc[] = [];
  const newCmd = (pipeIn: Simple | null = null): Simple => ({ words: [], raws: [], stdin: null, pipeIn });
  let f: Frame = { cmd: newCmd(), word: "", started: false, quote: null, kind: "top", open: 0, hereString: false, skipTarget: false, made: [], wstart: 0 };
  const stack: Frame[] = [];
  /** The index the reader is at: a word ended now ends here (exclusive). */
  let pos = 0;

  const endWord = (): void => {
    if (f.started || f.word) {
      if (f.skipTarget) {
        // `bash < <(printf '...')`: stdin is the output of the process substitution when that output is static.
        if (f.skipTarget === "input") f.cmd.stdin = processText(f.word);
        f.skipTarget = false;
      } else if (f.hereString) {
        f.cmd.stdin = f.word;
        f.hereString = false;
      } else {
        f.cmd.words.push(f.word);
        f.cmd.raws?.push(text.slice(f.wstart, Math.max(f.wstart, pos)));
      }
    }
    f.word = "";
    f.started = false;
  };
  /** End the current simple command; `pipe` says whether the next one reads its output. */
  const endCommand = (pipe: boolean): void => {
    endWord();
    const had = f.cmd.words.length > 0 || f.cmd.stdin !== null;
    if (had) {
      done.push(f.cmd);
      f.made.push(f.cmd);
    }
    f.cmd = newCmd(pipe && had ? f.cmd : null);
    f.hereString = false;
    f.skipTarget = false;
  };
  /** After a newline: read the bodies of the heredocs opened on that line. Returns the index to continue from. */
  const readBodies = (from: number): number => {
    let i = from;
    while (pending.length) {
      const h = pending.shift()!;
      const lines: string[] = [];
      while (i <= text.length) {
        const nl = text.indexOf("\n", i);
        const end = nl < 0 ? text.length : nl;
        const raw = text.slice(i, end);
        const line = h.stripTabs ? raw.replace(/^\t+/, "") : raw;
        i = nl < 0 ? text.length + 1 : nl + 1;
        if (line.replace(/[ \t]+$/, "") === h.delim) break;
        lines.push(line);
        if (nl < 0) break;
      }
      h.target.stdin = lines.join("\n");
    }
    return Math.min(i, text.length);
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    pos = i;
    if (f.quote === null && !f.started && !f.word) f.wstart = i;
    // Inside double quotes: only `$(`, backticks, backslash escapes and the closing quote matter.
    if (f.quote === '"') {
      if (c === '"') f.quote = null;
      else if (c === "\\" && !literal && i + 1 < text.length) {
        const n = text[i + 1];
        if (n === "\n") i++;
        else if ("$`\"\\".includes(n)) {
          f.word += n;
          i++;
        } else f.word += c;
      } else if (c === "$" && text[i + 1] === "(" && stack.length < MAX_FRAMES) {
        stack.push(f);
        f = { cmd: newCmd(), word: "", started: false, quote: null, kind: "paren", open: i, hereString: false, skipTarget: false, made: [], wstart: i + 1 };
        i++;
      } else if (c === "`" && stack.length < MAX_FRAMES) {
        stack.push(f);
        f = { cmd: newCmd(), word: "", started: false, quote: null, kind: "tick", open: i, hereString: false, skipTarget: false, made: [], wstart: i + 1 };
      } else f.word += c;
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      f.word += text.slice(i + 1, stop);
      f.started = true;
      i = stop;
      continue;
    }
    if (c === "$" && text[i + 1] === "'") {
      const j = dollarQuoteEnd(text, i + 2);
      f.word += decodeShellEscapes(text.slice(i + 2, j), "dollar");
      f.started = true;
      i = j;
      continue;
    }
    if (c === '"') {
      f.quote = '"';
      f.started = true;
      continue;
    }
    if (c === "$" && text[i + 1] === '"') continue; // $"..." is a translated string: read it as "..."
    if (c === "\\" && !literal) {
      if (text[i + 1] === "\n") i++;
      else if (i + 1 < text.length) {
        f.word += text[++i];
        f.started = true;
      }
      continue;
    }
    if (c === "#" && !f.word && !f.started) {
      const nl = text.indexOf("\n", i);
      i = (nl < 0 ? text.length : nl) - 1;
      continue;
    }
    if (c === "$" && text[i + 1] === "(" && stack.length < MAX_FRAMES) {
      stack.push(f);
      f = { cmd: newCmd(), word: "", started: false, quote: null, kind: "paren", open: i, hereString: false, skipTarget: false, made: [], wstart: i + 1 };
      i++;
      continue;
    }
    if ((c === "<" || c === ">") && text[i + 1] === "(" && !f.word && stack.length < MAX_FRAMES) {
      stack.push(f);
      f = { cmd: newCmd(), word: "", started: false, quote: null, kind: "paren", open: i, hereString: false, skipTarget: false, made: [], wstart: i + 1 };
      i++;
      continue;
    }
    if (c === "`") {
      if (f.kind === "tick") {
        endCommand(false);
        const value = substitution(f, text.slice(f.open, i + 1));
        f = stack.pop()!;
        f.word += value;
        f.started = true;
      } else if (stack.length < MAX_FRAMES) {
        stack.push(f);
        f = { cmd: newCmd(), word: "", started: false, quote: null, kind: "tick", open: i, hereString: false, skipTarget: false, made: [], wstart: i + 1 };
      } else f.word += c;
      continue;
    }
    if (c === ")" && f.kind === "paren") {
      endCommand(false);
      const value = substitution(f, text.slice(f.open, i + 1));
      f = stack.pop()!;
      f.word += value;
      f.started = true;
      continue;
    }
    // Redirections: `>`, `>>`, `<`, `2>&1`, `&>`, `<<EOF`, `<<<word`. The digits of an fd belong to the operator.
    if (c === "<" || c === ">" || (c === "&" && text[i + 1] === ">" && !f.word)) {
      const fd = /^\d+$/.test(f.word) && !f.started;
      const fdText = fd ? f.word : null;
      if (f.word && !fd) endWord();
      else {
        f.word = "";
        f.started = false;
      }
      if (c === "<" && text[i + 1] === "<" && text[i + 2] === "<") {
        f.hereString = true;
        i += 2;
        continue;
      }
      if (c === "<" && text[i + 1] === "<") {
        let j = i + 2;
        const stripTabs = text[j] === "-";
        if (stripTabs) j++;
        while (text[j] === " " || text[j] === "\t") j++;
        // The delimiter word, quoted or not; its quotes only say the body is not expanded.
        let delim = "";
        for (; j < text.length && !/[\s;&|<>()]/.test(text[j]); j++) {
          const q = text[j];
          if (q === "'" || q === '"') {
            const end = text.indexOf(q, j + 1);
            const stop = end < 0 ? text.length : end;
            delim += text.slice(j + 1, stop);
            j = stop;
          } else if (q === "\\" && j + 1 < text.length) delim += text[++j];
          else delim += q;
        }
        if (delim) pending.push({ delim, stripTabs, target: f.cmd });
        i = j - 1;
        continue;
      }
      let j = i + 1;
      if (c === "&") j++; // &> and &>>
      while (text[j] === ">" || text[j] === "|" || text[j] === "<") j++;
      const input = c === "<" && j === i + 1 && (fdText === null || fdText === "0");
      if (text[j] === "&") {
        j++;
        const m = /^(\d+|-)/.exec(text.slice(j));
        if (m) j += m[0].length; // 2>&1, >&-: the target is part of the operator
        else f.skipTarget = true;
      } else f.skipTarget = input ? "input" : true;
      i = j - 1;
      continue;
    }
    if (c === "\n") {
      endCommand(false);
      if (pending.length) i = readBodies(i + 1) - 1;
      continue;
    }
    if (c === "|") {
      const two = text[i + 1] === "|";
      const amp = text[i + 1] === "&";
      endCommand(!two);
      if (two || amp) i++;
      continue;
    }
    if (c === ";" || c === "&" || c === "(" || c === ")") {
      endCommand(false);
      if ((c === ";" || c === "&") && text[i + 1] === c) i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      continue;
    }
    f.word += c;
  }
  pos = text.length;
  endCommand(false);
  // Unclosed substitutions at the end: their commands were already collected; close the frames.
  while (stack.length) {
    f = stack.pop()!;
    endCommand(false);
  }
  return done;
}

/**
 * What a command substitution puts in its word: the output of a lone `echo` or `printf` with literal arguments
 * (`$(printf '\r')` in a keystroke string), trailing newlines removed as the shell does; otherwise its source text.
 */
function substitution(f: Frame, raw: string): string {
  if (!raw.startsWith("$(") && !raw.startsWith("`")) return raw;
  if (f.made.length !== 1) return raw;
  const out = staticOutput(f.made[0]);
  return out === null ? raw : out.replace(/\n+$/, "");
}

// ---- Programs and wrappers -----------------------------------------------------------------------------------------

/** The program's name: the last path part, lower case, `.exe` dropped, a trailing `@version` (npx-style) dropped. */
function progName(word: string | undefined): string {
  if (!word) return "";
  const last = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return last.toLowerCase().replace(/\.exe$/, "").replace(/@.*$/, "");
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Shell words that come before a command and run it. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time", "coproc", "builtin"]);
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

/** A wrapper that runs the command after its own options, read through to find the program it starts. */
interface LookThrough {
  /** Options that take the next word as their value (unless given as --opt=value). */
  readonly values: ReadonlySet<string>;
  /** Durations the wrapper takes before the command (timeout's). */
  readonly positionals?: number;
  /** Options after which there is no command to run. */
  readonly stop?: ReadonlySet<string>;
}

const set = (...s: string[]): ReadonlySet<string> => new Set(s);
const LOOK_THROUGH: Readonly<Record<string, LookThrough>> = {
  env: { values: set("-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P") },
  sudo: { values: set("-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot"), stop: set("-l", "--list", "-v", "--validate", "-k", "-K", "-e", "--edit", "-V") },
  doas: { values: set("-u", "-C") },
  nohup: { values: set() },
  time: { values: set("-f", "--format", "-o", "--output") },
  timeout: { values: set("-s", "--signal", "-k", "--kill-after"), positionals: 1 },
  nice: { values: set("-n", "--adjustment") },
  ionice: { values: set("-c", "--class", "-n", "--classdata"), stop: set("-p", "--pid", "-P", "--pgid", "-u", "--uid") },
  exec: { values: set("-a") },
  command: { values: set(), stop: set("-v", "-V") },
  setsid: { values: set() },
  stdbuf: { values: set("-i", "-o", "-e", "--input", "--output", "--error") },
  caffeinate: { values: set("-t", "-w") },
  chronic: { values: set() },
  xargs: { values: set("-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--delimiter", "--eof", "--arg-file", "--replace", "--process-slot-var") },
  "systemd-run": { values: set("-p", "--property", "-E", "--setenv", "-M", "--machine", "-H", "--host", "-u", "--unit", "--description", "--slice", "--uid", "--gid", "--nice", "--working-directory", "--service-type", "--on-active", "--on-boot", "--on-startup", "--on-unit-active", "--on-unit-inactive", "--on-calendar", "--timer-property", "--path-property", "--socket-property") },
  unshare: { values: set("-S", "--setuid", "-G", "--setgid", "-R", "--root", "-w", "--wd", "--map-user", "--map-group", "--map-users", "--map-groups", "--propagation", "--setgroups") },
  strace: { values: set("-e", "-o", "-s", "-a", "-b", "-E", "-I", "-O", "-P", "-S", "-u", "-X", "-p", "--output", "--trace", "--signal", "--status", "--attach", "--user") },
  ltrace: { values: set("-e", "-o", "-s", "-a", "-n", "-u", "-p", "-l", "-L", "-x", "-F", "--output", "--library", "--config") },
  npx: { values: set("-p", "--package", "-c", "--call") },
  bunx: { values: set("-p", "--package") },
  pnpx: { values: set("-p", "--package") },
  uvx: { values: set("--from", "--with", "-p", "--python", "--with-requirements") },
  // cmd's `call`, macOS arch, Homebrew's g-prefixed coreutils, and launchers that run the rest of their arguments.
  call: { values: set() },
  arch: { values: set("-arch", "-e", "-d") },
  gtimeout: { values: set("-s", "--signal", "-k", "--kill-after"), positionals: 1 },
  fakeroot: { values: set("-l", "--lib", "--faked", "-s", "-i") },
  nsenter: { values: set("-t", "--target", "-S", "--setuid", "-G", "--setgid", "-w", "--wd") },
  "sandbox-exec": { values: set("-f", "-n", "-p", "-D") },
  proxychains: { values: set("-f") },
  proxychains4: { values: set("-f") },
  torsocks: { values: set("-u", "-p", "-a", "-P", "--user", "--pass", "--address", "--port") },
  cpulimit: { values: set("-l", "--limit", "-c", "--cpu"), stop: set("-p", "--pid", "-e", "--exe", "-P", "--path") },
};

/**
 * The bare wrapper names engine/commands.ts stripWrappers skips (commands.ts:7). It skips only the names (and
 * assignments): a wrapper with options or values (`sudo -u root git push`, `nice -n 5 git push`) is not stripped there,
 * so nestedCommands gives the bare command as a text of its own then.
 */
const COMMON_WRAPPERS: ReadonlySet<string> = new Set(["sudo", "command", "exec", "env", "nohup", "time", "xargs", "nice", "doas"]);

/**
 * Package runners that run the command after them (`uv run bash -c '...'`): by program, the subcommand words that run
 * a command. npx and its kin are look-through wrappers above; their `-c` command line is read by innerOf.
 */
const RUNNER_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: set("exec", "dlx"), yarn: set("exec", "dlx"), npm: set("exec", "x"), bun: set("x"), uv: set("run"), poetry: set("run"),
  pipenv: set("run"), bundle: set("exec"), hatch: set("run"), pdm: set("run"), rye: set("run"), pixi: set("run"),
};
const RUNNER_VALUES = set("-p", "--package", "--with", "--python", "--from", "--with-requirements", "--with-editable", "--env-file", "--directory", "--project",
  "--extra", "--group", "--index", "--index-url", "-e", "--env", "--gemfile", "--filter", "-F", "-C", "--dir", "-w", "--workspace", "--node-options", "-m", "--module");
/** Options whose value is a command line of its own (`npx -c 'git push'`, `npm exec --call=...`). */
const RUNNER_CALL = /^(?:-c|--call)(?:=|$)/;

/**
 * After a package runner at `i`: the index of the program it runs, `i` itself when it runs a `-c` command line (innerOf
 * reads it), or -1 when `words[i]` is not a runner.
 */
function runnerNext(words: string[], i: number): number {
  const subs = RUNNER_SUBS[progName(words[i])];
  if (!subs || !subs.has(words[i + 1] ?? "")) return -1;
  let j = i + 2;
  for (; j < words.length; j++) {
    const t = words[j];
    if (t === "--") return j + 1;
    if (t.length < 2 || t[0] !== "-") break;
    if (RUNNER_CALL.test(t)) return i;
    if (RUNNER_VALUES.has(t)) j++;
  }
  return j;
}

/** programAt's answer for a command with more wrapper layers than are read: the program is not known. */
const TOO_WRAPPED = -2;

/**
 * Index of the program word after env assignments, shell keywords and look-through wrappers; -1 when none, and
 * TOO_WRAPPED when the wrapper layers were not all read (the caller reports that as truncated, never as "none").
 */
function programAt(words: string[]): number {
  let i = 0;
  for (let guard = 0; guard < 64; guard++) {
    while (i < words.length && ASSIGN.test(words[i])) i++;
    if (i >= words.length) return -1;
    const w = words[i];
    if (KEYWORDS.has(w)) {
      i++;
      if (w === "time") while (words[i] === "-p") i++;
      continue;
    }
    const name = progName(w);
    const spec = LOOK_THROUGH[name];
    if (!spec) {
      const next = runnerNext(words, i);
      if (next < 0 || next === i) return i;
      // The runner and its options are dropped, so they are not read as a wrapper prefix of the command.
      words.splice(i, next - i);
      continue;
    }
    // `npx -c 'command line'`: innerOf reads the command line.
    if ((name === "npx" || name === "pnpx") && words.slice(i + 1).some((t, k, all) => RUNNER_CALL.test(t) && all.slice(0, k).every((x) => x.startsWith("-")))) return i;
    i++;
    let positionals = spec.positionals ?? 0;
    while (i < words.length) {
      const t = words[i];
      if (t === "--") {
        i++;
        break;
      }
      if (spec.stop?.has(t)) return -1;
      // env -S "a b c" splits its value into words: those are the command.
      const split = name === "env" ? /^(?:-S|--split-string=?)(.*)$/s.exec(t) : null;
      if (split) {
        const value = split[1] || words[i + 1] || "";
        const parts = readShell(value)[0]?.words ?? [];
        words.splice(i, split[1] ? 1 : 2, ...parts);
        continue;
      }
      if (t.startsWith("-") && t.length > 1) {
        const eq = t.indexOf("=");
        if (t.startsWith("--") && eq > 0) {
          i++;
          continue;
        }
        // In a group of short options (`sudo -iu root`), the last one may take the next word.
        const last = /^-[A-Za-z]+$/.test(t) ? `-${t[t.length - 1]}` : t;
        if (spec.values.has(t) || spec.values.has(last)) i += 2;
        else i++;
        continue;
      }
      if (positionals > 0 && DURATION.test(t)) {
        positionals--;
        i++;
        continue;
      }
      break;
    }
  }
  return TOO_WRAPPED;
}

// ---- Walking a command into its inner commands ---------------------------------------------------------------------

/** A word list as one shell command line that reads back as the same words. */
export function shellJoin(words: readonly string[]): string {
  return words.map((w) => (w === "" ? "''" : /^[A-Za-z0-9_@%+=:,./^~-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`)).join(" ");
}

/** What one wrapper hands on: argv words (a command to run), shell code, or code in another language. */
type Inner =
  | { readonly kind: "argv"; readonly words: string[] }
  | { readonly kind: "shell"; readonly text: string }
  | { readonly kind: "code"; readonly text: string; readonly lang: CodeLang };

type CodeLang = "python" | "js" | "perl" | "ruby" | "php" | "applescript" | "tcl" | "awk" | "powershell";

function walk(simple: Simple, depth: number, out: Collector): void {
  const words = [...simple.words];
  const at = programAt(words);
  if (at === TOO_WRAPPED) out.truncated = true;
  if (at < 0) return;
  const name = progName(words[at]);
  const args = words.slice(at + 1);
  // The words as written, when programAt did not rewrite the list (env -S splits a word into several).
  const raws = simple.raws && simple.raws.length === simple.words.length && words.length === simple.words.length ? simple.raws.slice(at + 1) : null;
  const inners = innerOf(name, args, simple, raws);
  if (out.full) {
    // Nothing more is collected: anything this command hands on is dropped, so say so.
    if (inners.length) out.truncated = true;
    return;
  }
  if (depth >= MAX_DEPTH) {
    // Too deep to follow: say so when there is something more to follow, so a caller can fail closed.
    if (inners.length || at > 0) out.truncated = true;
    return;
  }
  // A look-through wrapper in front of a plain command that engine/commands.ts stripWrappers does not skip: a wrapper
  // it does not know (setsid, chronic, systemd-run, unshare, strace, timeout, ...), or a known one with options or
  // values (`sudo -u root ...`, `nice -n 5 ...`). The bare command is a text of its own, so a consumer that does not
  // know the wrapper still reads the command it runs. A shell or interpreter after it hands on its inner text anyway.
  const prefix = words.slice(0, at).filter((w) => !KEYWORDS.has(w) || COMMON_WRAPPERS.has(w));
  const wrapped = prefix.some((w) => LOOK_THROUGH[progName(w)] !== undefined || COMMON_WRAPPERS.has(w));
  const stripped = prefix.every((w) => ASSIGN.test(w) || COMMON_WRAPPERS.has(w));
  if (!inners.length && wrapped && !stripped) {
    // The words as written when the reader kept them, so a Windows path keeps its backslashes (`call rd /s /q C:\x`).
    out.add(raws && simple.raws ? [simple.raws[at], ...raws].join(" ") : shellJoin(words.slice(at)));
  }
  for (const inner of inners) {
    if (out.full) {
      out.truncated = true;
      return;
    }
    if (inner.kind === "argv") {
      if (!inner.words.length) continue;
      out.add(shellJoin(inner.words));
      walk({ words: inner.words, stdin: simple.stdin, pipeIn: simple.pipeIn }, depth + 1, out);
    } else if (inner.kind === "shell") {
      out.add(inner.text);
      for (const s of readShell(inner.text)) walk(s, depth + 1, out);
    } else {
      out.add(inner.text);
      for (const command of codeCommands(inner.text, inner.lang)) {
        out.add(command);
        for (const s of readShell(command)) walk(s, depth + 1, out);
      }
    }
  }
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "rbash", "yash", "posh"]);
const PYTHON = /^(python[\d.]*|pypy[\d.]*|py)$/;

function innerOf(name: string, args: string[], simple: Simple, raws: string[] | null = null): Inner[] {
  if (SHELLS.has(name)) return shellInner(args, simple, name === "fish");
  if (name === "busybox" && SHELLS.has(progName(args[0]))) return shellInner(args.slice(1), simple, false);
  if (PYTHON.test(name)) return pythonInner(args, simple);
  switch (name) {
    case "script": return scriptInner(args);
    case "unbuffer": return argvAfter(args, set("-p"), set());
    case "expect": return expectInner(args, simple);
    case "tmux": return tmuxInner(args);
    case "screen": return screenInner(args);
    case "eval": return args.length ? [{ kind: "shell", text: args.join(" ") }] : [];
    case "source": case ".": return sourceInner(args, simple);
    case "watch": return watchInner(args);
    case "su": case "runuser": return suInner(args);
    case "at": case "batch": return atInner(args, simple);
    case "npx": case "pnpx": case "npm": case "pnpm": case "yarn": return runnerCallInner(name, args);
    case "flock": return flockInner(args);
    case "find": return findInner(args);
    case "cmd": return cmdInner(args, raws);
    case "powershell": case "pwsh": return powershellInner(args, name, raws, simple);
    case "wsl": return wslInner(args);
    case "start": return startInner(args, raws);
    case "start-process": case "saps": return startProcessInner(args, raws);
    case "node": case "nodejs": case "bun": case "tsx": case "ts-node": return nodeInner(args, simple);
    case "deno": return denoInner(args);
    case "perl": return perlRubyInner(args, simple, "perl");
    case "ruby": return perlRubyInner(args, simple, "ruby");
    case "php": return phpInner(args, simple);
    case "osascript": return osascriptInner(args, simple);
    case "awk": case "gawk": case "mawk": case "nawk": return awkInner(args);
    default: return [];
  }
}

/**
 * The output of a process substitution word (`<(printf 'x')`) when it is static: one `echo`, `printf` or `cat` of
 * literal text. Null for any other word.
 */
function processText(word: string | undefined): string | null {
  const m = /^<\(([\s\S]*)\)$/.exec(word ?? "");
  if (!m) return null;
  const made = readShell(m[1]);
  return made.length === 1 ? staticOutput(made[0]) : null;
}

/** A script file read as shell code: stdin (`-`, /dev/stdin, fd 0) or a static `<(...)`; null for any other file. */
function scriptText(file: string | undefined, simple: Simple): string | null {
  if (file === "-" || /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(file ?? "")) return stdinText(simple);
  return processText(file);
}

/** `source FILE` and `. FILE` run the file in this shell: stdin or a static `<(...)` is read as shell code. */
function sourceInner(args: string[], simple: Simple): Inner[] {
  const file = args[0] === "--" ? args[1] : args[0];
  const body = scriptText(file, simple);
  return body === null ? [] : [{ kind: "shell", text: body }];
}

/** The text a command reads on stdin: its heredoc or here-string, or what `echo`, `printf` or `cat` pipes into it. */
function stdinText(simple: Simple): string | null {
  if (simple.stdin !== null) return simple.stdin;
  return simple.pipeIn ? staticOutput(simple.pipeIn) : null;
}

/** The output of `echo`, `printf` or `cat` (of its own stdin) with literal arguments, or null for anything else. */
function staticOutput(p: Simple): string | null {
  const words = [...p.words];
  const at = programAt(words);
  if (at === TOO_WRAPPED) return null;
  if (at < 0) return p.stdin;
  const name = progName(words[at]);
  const args = words.slice(at + 1);
  if (name === "echo") {
    let i = 0;
    let escapes = false;
    while (/^-[neE]+$/.test(args[i] ?? "")) {
      if (args[i].includes("e")) escapes = true;
      i++;
    }
    const s = args.slice(i).join(" ");
    return (escapes ? decodeShellEscapes(s, "echo") : s) + "\n";
  }
  if (name === "printf") {
    let i = 0;
    if (args[i] === "--") i++;
    if (args[i] === "-v") return null;
    const fmt = args[i] ?? "";
    const rest = args.slice(i + 1);
    let k = 0;
    const s = fmt.replace(/%%|%[-+ #0]*\d*(?:\.\d+)?([sbdqc])/g, (m, conv: string | undefined) => (m === "%%" ? "%" : conv ? String(rest[k++] ?? "") : m));
    return decodeShellEscapes(s, "printf");
  }
  if (name === "cat" && !args.some((a) => !a.startsWith("-"))) return p.stdin;
  return null;
}

/** The result of scanOpts. */
interface OptScan {
  /** Index of the first word that is not an option (or args.length). */
  rest: number;
  /** Values seen for options of interest, in order (option letter or long name, value). */
  seen: { opt: string; value: string | null }[];
}

/**
 * A getopt-style scan. `values`: short letters or long names that take a value (`attachedOnly` ones take only what
 * is attached). `wanted`: options to record, with their value, or null for a flag. Stops at the first operand or
 * after `--`.
 */
function scanOpts(args: string[], values: ReadonlySet<string>, wanted: ReadonlySet<string>, opts: { attachedOnly?: ReadonlySet<string> } = {}): OptScan {
  const seen: OptScan["seen"] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      i++;
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const nm = eq > 0 ? a.slice(0, eq) : a;
      let value: string | null = eq > 0 ? a.slice(eq + 1) : null;
      if (value === null && values.has(nm)) value = args[++i] ?? "";
      if (wanted.has(nm)) seen.push({ opt: nm, value });
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (values.has(ch)) {
          const attached = a.slice(j + 1);
          let value: string;
          if (attached) value = attached;
          else if (opts.attachedOnly?.has(ch)) value = "";
          else value = args[++i] ?? "";
          if (wanted.has(ch)) seen.push({ opt: ch, value });
          break;
        }
        if (wanted.has(ch)) seen.push({ opt: ch, value: null });
      }
      continue;
    }
    break;
  }
  return { rest: i, seen };
}

/** The words after a wrapper's options as the command it runs. */
function argvAfter(args: string[], flags: ReadonlySet<string>, values: ReadonlySet<string>): Inner[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--") {
      i++;
      break;
    }
    if (values.has(a)) i += 2;
    else if (flags.has(a) || (a.startsWith("-") && a.length > 1)) i++;
    else break;
  }
  return i < args.length ? [{ kind: "argv", words: args.slice(i) }] : [];
}

/** `bash -c 'code'`, `bash -lc`, `bash -o pipefail -c`, `fish --command=...`, and a script on stdin. */
function shellInner(args: string[], simple: Simple, fish: boolean): Inner[] {
  let c = false;
  let fromStdin = false;
  const found: Inner[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || a === "-") {
      if (a === "--") i++;
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const nm = eq > 0 ? a.slice(0, eq) : a;
      if (nm === "--command" || nm === "--init-command") {
        const v = eq > 0 ? a.slice(eq + 1) : (args[++i] ?? "");
        found.push({ kind: "shell", text: v });
      } else if ((nm === "--rcfile" || nm === "--init-file") && eq < 0) i++;
      continue;
    }
    if ((a.startsWith("-") || a.startsWith("+")) && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (ch === "c") c = true;
        else if (ch === "s") fromStdin = true;
        else if (ch === "C" && a[0] === "-") {
          found.push({ kind: "shell", text: a.slice(j + 1) || (args[++i] ?? "") });
          break;
        } else if (ch === "o" || ch === "O") {
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    break;
  }
  if (c) {
    if (i < args.length) found.push({ kind: "shell", text: args[i] });
    return found;
  }
  // A script named /dev/stdin (or fd 0) is the text on stdin too: `bash /dev/stdin <<< '...'`; a script given as a
  // static `<(...)` is that output (`bash <(printf '...')`).
  if (fromStdin || i >= args.length) {
    const body = stdinText(simple);
    if (body !== null) found.push({ kind: "shell", text: body });
  } else {
    const body = scriptText(args[i], simple);
    if (body !== null) found.push({ kind: "shell", text: body });
  }
  return found;
}

/** BSD `script [-aeFkqr] [-t time] [file [command ...]]` and util-linux `script [-c command] [options] [file]`. */
function scriptInner(args: string[]): Inner[] {
  const found: Inner[] = [];
  const operands: string[] = [];
  let playback = false;
  const longValues = new Set(["--command", "--echo", "--log-io", "--log-in", "--log-out", "--log-timing", "--logging-format", "--output-limit"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    // BSD stops at the first operand; after the file, a word that starts with "-" is util-linux's permuted options.
    if (operands.length >= 1 && !a.startsWith("-")) {
      operands.push(...args.slice(i));
      break;
    }
    if (operands.length >= 2) {
      operands.push(...args.slice(i));
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const nm = eq > 0 ? a.slice(0, eq) : a;
      const v = eq > 0 ? a.slice(eq + 1) : longValues.has(nm) ? (args[++i] ?? "") : null;
      if (nm === "--command" && v !== null) found.push({ kind: "shell", text: v });
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        const attached = a.slice(j + 1);
        if (ch === "c") {
          found.push({ kind: "shell", text: attached || (args[++i] ?? "") });
          break;
        }
        if ("EBIOTmo".includes(ch)) {
          if (!attached) i++;
          break;
        }
        if (ch === "t") {
          // BSD -t takes a number of seconds; util-linux -t takes only an attached file.
          if (!attached && /^\d+(\.\d+)?$/.test(args[i + 1] ?? "")) i++;
          break;
        }
        if (ch === "p") playback = true;
      }
      continue;
    }
    operands.push(a);
  }
  if (!playback && operands.length > 1) found.push({ kind: "argv", words: operands.slice(1) });
  return found;
}

/** `expect -c 'spawn align ...'`, several -c, and a Tcl script on stdin. */
function expectInner(args: string[], simple: Simple): Inner[] {
  const scan = scanOpts(args, set("c", "f", "b", "D"), set("c", "f", "b"));
  const codes = scan.seen.filter((s) => s.opt === "c").map((s) => s.value ?? "");
  const file = scan.seen.some((s) => s.opt === "f" || s.opt === "b");
  if (!codes.length && !file && (scan.rest >= args.length || args[scan.rest] === "-")) {
    const body = stdinText(simple);
    if (body !== null) codes.push(body);
  }
  return codes.map((text) => ({ kind: "code", text, lang: "tcl" }) as const);
}

// tmux: global options, then commands separated by ";" words.
const TMUX_GLOBAL_VALUES = set("c", "f", "L", "S", "T");
const TMUX_COMMANDS: Readonly<Record<string, { values: string; mode: "keys" | "command" | "first" }>> = {
  "send-keys": { values: "cNt", mode: "keys" },
  send: { values: "cNt", mode: "keys" },
  "new-session": { values: "cefFnstxy", mode: "command" },
  new: { values: "cefFnstxy", mode: "command" },
  "new-window": { values: "ceFnt", mode: "command" },
  neww: { values: "ceFnt", mode: "command" },
  "split-window": { values: "celpFt", mode: "command" },
  splitw: { values: "celpFt", mode: "command" },
  "respawn-pane": { values: "cet", mode: "command" },
  respawnp: { values: "cet", mode: "command" },
  "respawn-window": { values: "cet", mode: "command" },
  respawnw: { values: "cet", mode: "command" },
  "display-popup": { values: "bcdehsStTwxy", mode: "command" },
  popup: { values: "bcdehsStTwxy", mode: "command" },
  "run-shell": { values: "cdt", mode: "first" },
  run: { values: "cdt", mode: "first" },
  "if-shell": { values: "t", mode: "first" },
  if: { values: "t", mode: "first" },
  "pipe-pane": { values: "t", mode: "first" },
  pipep: { values: "t", mode: "first" },
};
const KEY_NAME = /^(?:[CMS]-|\^)*(?:Enter|Escape|Tab|BTab|Space|BSpace|Up|Down|Left|Right|Home|End|PageUp|PgUp|PageDown|PgDn|NPage|PPage|IC|DC|Insert|Delete|F\d{1,2}|KP\w+|Any)$|^(?:[CMS]-|\^)+\S$/;

function tmuxKey(key: string): string {
  if (/^(?:Enter|KPEnter|C-m|C-M|C-j|C-J|\^M|\^J)$/.test(key)) return "\n";
  if (key === "Space") return " ";
  if (key === "Tab" || key === "C-i" || key === "^I") return "\t";
  return "";
}

function tmuxInner(args: string[]): Inner[] {
  const found: Inner[] = [];
  const global = scanOpts(args, TMUX_GLOBAL_VALUES, set("c"));
  for (const s of global.seen) if (s.value) found.push({ kind: "shell", text: s.value });
  const rest = args.slice(global.rest);
  // Split into tmux commands on ";" words (typed as `\;` in a shell).
  const commands: string[][] = [[]];
  for (const w of rest) {
    if (w === ";") commands.push([]);
    else if (w.endsWith(";") && !w.endsWith("\\;") && w.length > 1) {
      commands[commands.length - 1].push(w.slice(0, -1));
      commands.push([]);
    } else commands[commands.length - 1].push(w);
  }
  for (const c of commands) {
    const spec = TMUX_COMMANDS[c[0] ?? ""];
    if (!spec) continue;
    const scan = scanOpts(c.slice(1), new Set(spec.values.split("")), set("l", "X", "H", "F", "C"));
    const operands = c.slice(1 + scan.rest);
    const flag = (f: string) => scan.seen.some((s) => s.opt === f);
    if (spec.mode === "keys") {
      if (flag("X") || flag("H")) continue;
      let text = "";
      for (const key of operands) text += !flag("l") && KEY_NAME.test(key) ? tmuxKey(key) : key;
      if (text.trim()) found.push({ kind: "shell", text });
    } else if (spec.mode === "first") {
      if (flag("C") || flag("F")) continue;
      if (operands[0]) found.push({ kind: "shell", text: operands[0] });
    } else if (operands.length === 1) found.push({ kind: "shell", text: operands[0] });
    else if (operands.length > 1) found.push({ kind: "argv", words: operands });
  }
  return found;
}

/** screen's stuff string: `^M`, `\n`, `\r` and octal escapes are keystrokes; a newline runs what was typed. */
function screenKeys(s: string): string {
  return s
    .replace(/\\([0-7]{1,3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\n|\\r|\^M|\^J/g, "\n")
    .replace(/\^\^/g, "^")
    .replace(/\^[A-Za-z@[\]\\_?]/g, "")
    .replace(/\\\\/g, "\\")
    .replace(/\r/g, "\n");
}

function screenCommand(words: string[]): Inner[] {
  const name = words[0];
  if (name === "stuff") {
    const text = screenKeys(words.slice(1).join(" "));
    return text.trim() ? [{ kind: "shell", text }] : [];
  }
  if (name === "exec") {
    let rest = words.slice(1);
    if (/^[.!|:]+$/.test(rest[0] ?? "")) rest = rest.slice(1);
    return rest.length ? [{ kind: "argv", words: rest }] : [];
  }
  if (name === "screen") {
    const scan = scanOpts(words.slice(1), set("t", "T", "h"), set());
    let rest = words.slice(1 + scan.rest);
    if (/^\d+$/.test(rest[0] ?? "")) rest = rest.slice(1);
    return rest.length ? [{ kind: "argv", words: rest }] : [];
  }
  return [];
}

function screenInner(args: string[]): Inner[] {
  let attach = false;
  let detachedNew = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "-X") return screenCommand(args.slice(i + 1));
    if (a === "-Q") return [];
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-ls" || a === "-list" || a === "-wipe") return [];
    if (a === "-Logfile") {
      i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if ("ceShpsTt".includes(ch)) {
          if (j === a.length - 1) i++;
          break;
        }
        if (ch === "m") detachedNew = true;
        else if ("rRxdD".includes(ch)) attach = true;
      }
      continue;
    }
    break;
  }
  if (attach && !detachedNew) return [];
  const words = args.slice(i);
  return words.length ? [{ kind: "argv", words }] : [];
}

/** `watch [options] command...`: the words are joined and run by sh -c, unless -x runs them directly. */
function watchInner(args: string[]): Inner[] {
  const scan = scanOpts(args, set("n", "--interval", "q", "--equexit"), set("x", "--exec"), { attachedOnly: set("d") });
  const words = args.slice(scan.rest);
  if (!words.length) return [];
  return scan.seen.length ? [{ kind: "argv", words }] : [{ kind: "shell", text: words.join(" ") }];
}

/** `at now` and `batch` run the script they read on stdin (`at -f file` reads a file, which is not read here). */
function atInner(args: string[], simple: Simple): Inner[] {
  if (args.some((a) => /^-[a-zA-Z]*[flrdc]/.test(a) || a === "-V")) return [];
  const body = stdinText(simple);
  return body !== null && body.trim() ? [{ kind: "shell", text: body }] : [];
}

/** `npx -c 'command line'`, `npm exec -c '...'` / `--call=...`: the command line a package runner runs. */
function runnerCallInner(name: string, args: string[]): Inner[] {
  let i = 0;
  if (name !== "npx" && name !== "pnpx") {
    if (!(RUNNER_SUBS[name]?.has(args[0] ?? "") ?? false)) return [];
    i = 1;
  }
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || !a.startsWith("-")) break;
    const m = RUNNER_CALL.exec(a);
    if (m) return [{ kind: "shell", text: a.includes("=") ? a.slice(a.indexOf("=") + 1) : (args[i + 1] ?? "") }];
    if (RUNNER_VALUES.has(a)) i++;
  }
  return [];
}

function suInner(args: string[]): Inner[] {
  // GNU su permutes its options, so -c may come after the user name (`su - user -c 'cmd'`).
  const found: Inner[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    const long = /^--(command|session-command)(=(.*))?$/s.exec(a);
    if (long) found.push({ kind: "shell", text: long[2] ? long[3] : (args[++i] ?? "") });
    else if (/^-[a-zA-Z]*c$/.test(a)) found.push({ kind: "shell", text: args[++i] ?? "" });
    else if (/^-[a-zA-Z]*[sgGw]$/.test(a) || /^--(shell|group|supp-group|whitelist-environment)$/.test(a)) i++;
  }
  return found.filter((f) => f.kind === "shell" && f.text);
}

/** `flock [options] file -c 'command'` or `flock [options] file command args`. */
function flockInner(args: string[]): Inner[] {
  const scan = scanOpts(args, set("w", "--timeout", "E", "--conflict-exit-code", "c", "--command"), set("c", "--command"));
  const found: Inner[] = scan.seen.map((s) => ({ kind: "shell", text: s.value ?? "" }) as const);
  const rest = args.slice(scan.rest);
  if (rest.length >= 2 && !/^\d+$/.test(rest[0])) {
    const after = rest.slice(1);
    if (after[0] === "-c" || after[0] === "--command") {
      if (after[1]) found.push({ kind: "shell", text: after[1] });
    } else found.push({ kind: "argv", words: after });
  }
  return found;
}

/** `find ... -exec cmd args {} ;` (also -execdir, -ok, -okdir). */
function findInner(args: string[]): Inner[] {
  const found: Inner[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i])) continue;
    const words: string[] = [];
    let j = i + 1;
    for (; j < args.length && args[j] !== ";" && args[j] !== "+"; j++) words.push(args[j]);
    if (words.length) found.push({ kind: "argv", words });
    i = j;
  }
  return found;
}

/** `cmd /c command line` and `cmd /k command line`. */
/**
 * The command text after the /c or -Command word, joined from the words as written when the reader kept them: cmd.exe
 * and PowerShell do not treat a backslash as an escape, so `C:\Users\x` must reach the inner reader as typed. One
 * layer of quotes around the whole text is removed.
 */
function windowsText(args: string[], raws: string[] | null, from: number): string {
  if (!raws || raws.length !== args.length) return args.slice(from).join(" ");
  const text = raws.slice(from).join(" ");
  if (/^"[^"]*"$/s.test(text) || /^'[^']*'$/s.test(text)) return text.slice(1, -1);
  return text;
}

function cmdInner(args: string[], raws: string[] | null = null): Inner[] {
  const at = args.findIndex((a) => /^\/[ckCK]$/.test(a) || /^\/[A-Za-z:/]*\/[ckCK]$/.test(a));
  if (at >= 0) {
    if (at + 1 >= args.length) return [];
    let text = windowsText(args, raws, at + 1);
    if (/^".*"$/s.test(text)) text = text.slice(1, -1);
    return [{ kind: "shell", text }];
  }
  // The command may be joined to the switch: `cmd /c"rd /s /q C:\x"`, `cmd /s/c"..."`, `cmd /crd /s /q C:\x`.
  const joined = args.findIndex((a) => /^(?:\/[A-Za-z](?::\S*?)?)*?\/[ckCK]\S/.test(a));
  if (joined < 0) return [];
  const own = raws && raws.length === args.length ? raws : args;
  const first = own[joined].replace(/^(?:\/[A-Za-z](?::\S*?)?)*?\/[ckCK]/, "");
  let text = [first, ...own.slice(joined + 1)].join(" ");
  if (/^".*"$/s.test(text)) text = text.slice(1, -1);
  return text.trim() ? [{ kind: "shell", text }] : [];
}

/**
 * `wsl [-d distro] [-u user] [--cd dir] [-e|--exec cmd args...] [--] cmd...`: after -e/--exec the words are argv;
 * otherwise the remaining words are a command line for the Linux shell.
 */
function wslInner(args: string[]): Inner[] {
  const VALUES = set("-d", "--distribution", "-u", "--user", "--cd", "--distribution-id");
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase();
    if (lower === "-e" || lower === "--exec") return args.length > i + 1 ? [{ kind: "argv", words: args.slice(i + 1) }] : [];
    if (a === "--") return args.length > i + 1 ? [{ kind: "shell", text: args.slice(i + 1).join(" ") }] : [];
    if (VALUES.has(lower)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      // Management options (--list, --shutdown, --install, ...) run no command.
      if (/^--(?:list|shutdown|terminate|unregister|install|update|status|set-default|set-version|export|import|mount|unmount|help|version|manage)/.test(lower) || /^-(?:l|t|s)$/.test(lower)) return [];
      continue;
    }
    return [{ kind: "shell", text: args.slice(i).join(" ") }];
  }
  return [];
}

/**
 * The command line `wsl` runs on the Linux side (argv after -e/--exec joined with quoting, otherwise the remaining
 * words), or null when it runs none. destructive.ts reads it with the folders unknown, as for ssh.
 */
export function wslCommandText(args: readonly string[]): string | null {
  const inner = wslInner([...args])[0];
  if (!inner) return null;
  return inner.kind === "argv" ? shellJoin(inner.words) : inner.text;
}

/** cmd's `start [/b] [/wait] [/min] ["title"] command args...`: a first word that is empty or has spaces is the title. */
function startInner(args: string[], raws: string[] | null = null): Inner[] {
  let i = 0;
  while (i < args.length && /^\/[A-Za-z]+$/.test(args[i])) {
    if (/^\/d$/i.test(args[i])) i++; // /D <folder>
    i++;
  }
  if (i < args.length && (args[i] === "" || /\s/.test(args[i]))) i++;
  if (i >= args.length) return [];
  // cmd.exe reads a backslash as itself: take the words as written, one layer of double quotes removed.
  const words = raws && raws.length === args.length ? raws.slice(i).map((r) => r.replace(/^"([^"]*)"$/s, "$1")) : args.slice(i);
  return [{ kind: "argv", words }];
}

/**
 * PowerShell `Start-Process [-FilePath] x [[-ArgumentList] 'a b' | a,b] [-Wait] ...`: the program and its argument
 * text, as one command line. PowerShell reads a backslash as itself, so the words as written are used (one layer of
 * quotes removed) when the reader kept them.
 */
function startProcessInner(args: string[], raws: string[] | null = null): Inner[] {
  const SWITCHES = ["-nonewwindow", "-wait", "-passthru", "-usenewenvironment", "-loaduserprofile", "-whatif", "-confirm", "-lup"];
  const prefix = (t: string, full: string, min: number) => t.length >= min && full.startsWith(t);
  const as = (i: number) => {
    const r = raws && raws.length === args.length ? raws[i] : null;
    return r === null ? args[i] : r.replace(/^"([^"]*)"$/s, "$1").replace(/^'([^']*)'$/s, "$1");
  };
  let file: string | null = null;
  const argList: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const t = a.toLowerCase().replace(/:$/, "");
    if (!t.startsWith("-") || t.length < 2) {
      positional.push(as(i));
      continue;
    }
    if (prefix(t, "-filepath", 2) || t === "-path" || t === "-pspath" || t === "-lp") {
      i++;
      file = i < args.length ? as(i) : null;
    } else if (prefix(t, "-argumentlist", 2) || t === "-args") {
      // One value (it may start with `-`), continued while a comma joins the next: `-ArgumentList a, b`.
      for (i++; i < args.length; i++) {
        argList.push(as(i));
        if (!args[i].endsWith(",") && !(args[i + 1] ?? "").startsWith(",")) break;
      }
    } else if (!SWITCHES.some((sw) => prefix(t, sw, 3))) i++; // -WorkingDirectory, -Verb, -WindowStyle, ... take a value
  }
  if (file === null) file = positional.shift() ?? null;
  if (!argList.length && positional.length) argList.push(...positional);
  if (!file) return [];
  const parts = argList.join(" ").split(",").map((p) => p.trim()).filter(Boolean);
  const program = /\s/.test(file) ? `"${file}"` : file;
  return [{ kind: "shell", text: [program, ...parts].join(" ") }];
}

/** PowerShell `-Command`, `-c`, and `-EncodedCommand` (base64 of UTF-16LE text). */
/**
 * PowerShell's parameters that take a value, with the shortest prefix it accepts for each (any longer prefix of the
 * full name works too), and its aliases.
 */
const PS_VALUE_PARAMS: readonly (readonly [string, number])[] = [
  ["executionpolicy", 2], ["windowstyle", 1], ["workingdirectory", 2], ["configurationname", 4], ["outputformat", 1], ["inputformat", 3],
  ["psconsolefile", 2], ["version", 1], ["settingsfile", 2], ["custompipename", 2],
];
const PS_VALUE_ALIASES = set("ep", "ex", "wd", "of", "if", "config");

function psValueParam(name: string): boolean {
  return PS_VALUE_ALIASES.has(name) || PS_VALUE_PARAMS.some(([full, min]) => name.length >= min && full.startsWith(name));
}

function powershellInner(args: string[], name: string, raws: string[] | null = null, simple: Simple | null = null): Inner[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase().replace(/:$/, "");
    if (/^[-/](c|co|com|comm|comma|comman|command)$/.test(lower)) {
      const text = windowsText(args, raws, i + 1);
      // `-Command -` reads the commands from stdin.
      if (text.trim() === "-") {
        const body = simple ? stdinText(simple) : null;
        return body !== null && body.trim() ? [{ kind: "shell", text: body }] : [];
      }
      return text.trim() ? [{ kind: "shell", text }] : [];
    }
    if (/^[-/](e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/.test(lower)) {
      const b64 = args[i + 1] ?? "";
      try {
        const text = Buffer.from(b64, "base64").toString("utf16le").replace(/\0+$/, "");
        return text.trim() ? [{ kind: "shell", text }] : [];
      } catch {
        return [];
      }
    }
    if (/^[-/](f|file)$/.test(lower)) return [];
    // A value parameter, by any prefix PowerShell accepts (`-Exec Bypass`); `-ExecutionPolicy:Bypass` holds its value.
    const param = /^[-/]([a-z]+)(:.*)?$/s.exec(a.toLowerCase());
    if (param && psValueParam(param[1])) {
      if (param[2] === undefined || param[2] === ":") i++;
      continue;
    }
    if (a.startsWith("-") || a.startsWith("/")) continue;
    // Windows PowerShell reads the remaining words as a command; pwsh reads them as a script file.
    return name === "powershell" ? [{ kind: "shell", text: windowsText(args, raws, i) }] : [];
  }
  return [];
}

/** `python -c code`, `python3 -uc code`, and a script on stdin (`python3 - <<'PY'`). */
function pythonInner(args: string[], simple: Simple): Inner[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-" || a === "--") break;
    if (a.startsWith("--")) {
      if (a === "--check-hash-based-pycs") i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (ch === "c") return [{ kind: "code", text: a.slice(j + 1) || (args[i + 1] ?? ""), lang: "python" }];
        if (ch === "m") return [];
        if (ch === "W" || ch === "X") {
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    return []; // a script file
  }
  const body = stdinText(simple);
  return body !== null ? [{ kind: "code", text: body, lang: "python" }] : [];
}

/** `node -e code`, `node -pe code`, `node --eval=code`, `bun -e`, `tsx -e`, and a script on stdin. */
function nodeInner(args: string[], simple: Simple): Inner[] {
  const VALUE = set("-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--env-file-if-exists", "--title");
  const codes: Inner[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || a === "-") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const nm = eq > 0 ? a.slice(0, eq) : a;
      if (nm === "--eval" || nm === "--print") codes.push({ kind: "code", text: eq > 0 ? a.slice(eq + 1) : (args[++i] ?? ""), lang: "js" });
      else if (eq < 0 && VALUE.has(nm)) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (VALUE.has(a)) {
        i++;
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        if (a[j] === "e" || a[j] === "p") {
          codes.push({ kind: "code", text: a.slice(j + 1) || (args[++i] ?? ""), lang: "js" });
          break;
        }
      }
      continue;
    }
    return codes; // a script file: what follows is its arguments
  }
  if (!codes.length) {
    const body = stdinText(simple);
    if (body !== null) codes.push({ kind: "code", text: body, lang: "js" });
  }
  return codes;
}

function denoInner(args: string[]): Inner[] {
  if (args[0] !== "eval") return [];
  const scan = scanOpts(args.slice(1), set("--ext", "--config", "-c", "--import-map", "--location", "--seed", "--v8-flags", "--env-file"), set());
  const code = args[1 + scan.rest];
  return code ? [{ kind: "code", text: code, lang: "js" }] : [];
}

/** `perl -e`, `perl -lne`, `ruby -e` (several -e lines join with newlines), and a script on stdin. */
function perlRubyInner(args: string[], simple: Simple, lang: "perl" | "ruby"): Inner[] {
  // In a group (`perl -lne`, `ruby -rjson -e`): these take the rest of the group or the next word, these take only
  // the rest of the group, and these take only the digits that follow and let the group go on.
  const takesNext = lang === "perl" ? set("e", "E", "I") : set("e", "r", "I", "C", "E");
  const restOnly = lang === "perl" ? "ixmMdDVFC" : "xiFKWT";
  const digitsOnly = lang === "perl" ? "l0" : "0";
  const lines: string[] = [];
  let script = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || a === "-") break;
    if (a.startsWith("--")) {
      if (lang === "ruby" && /^--(encoding|external-encoding|internal-encoding|enable|disable|dump)$/.test(a)) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (takesNext.has(ch)) {
          const value = a.slice(j + 1) || (args[++i] ?? "");
          if (ch === "e" || (lang === "perl" && ch === "E")) lines.push(value);
          break;
        }
        if (restOnly.includes(ch)) break;
        if (digitsOnly.includes(ch)) {
          // perl -0777, -0x1F and -l015: octal digits, or x and hex digits after -0.
          if (ch === "0" && a[j + 1] === "x") for (j++; /[0-9a-fA-F]/.test(a[j + 1] ?? ""); ) j++;
          else while (/[0-7]/.test(a[j + 1] ?? "")) j++;
        }
      }
      continue;
    }
    script = true;
    break;
  }
  if (lines.length) return [{ kind: "code", text: lines.join("\n"), lang }];
  if (script) return [];
  const body = stdinText(simple);
  return body !== null ? [{ kind: "code", text: body, lang }] : [];
}

function phpInner(args: string[], simple: Simple): Inner[] {
  const scan = scanOpts(args, set("r", "B", "R", "E", "F", "f", "d", "c", "z", "t"), set("r", "B", "R", "E", "f", "F"));
  const codes = scan.seen.filter((s) => "rBRE".includes(s.opt)).map((s) => ({ kind: "code", text: s.value ?? "", lang: "php" }) as const);
  if (codes.length) return codes;
  if (scan.seen.some((s) => s.opt === "f" || s.opt === "F") || (scan.rest < args.length && args[scan.rest] !== "-")) return [];
  const body = stdinText(simple);
  return body !== null ? [{ kind: "code", text: body, lang: "php" }] : [];
}

function osascriptInner(args: string[], simple: Simple): Inner[] {
  const scan = scanOpts(args, set("e", "l", "s"), set("e", "l"));
  const language = scan.seen.find((s) => s.opt === "l")?.value ?? "";
  const lang: CodeLang = /javascript/i.test(language) ? "js" : "applescript";
  const lines = scan.seen.filter((s) => s.opt === "e").map((s) => s.value ?? "");
  if (lines.length) return [{ kind: "code", text: lines.join("\n"), lang }];
  if (scan.rest < args.length && args[scan.rest] !== "-") return [];
  const body = stdinText(simple);
  return body !== null ? [{ kind: "code", text: body, lang }] : [];
}

function awkInner(args: string[]): Inner[] {
  const scan = scanOpts(args, set("F", "v", "f", "e", "--source", "--file", "--field-separator", "--assign"), set("f", "e", "--source", "--file"));
  const sources = scan.seen.filter((s) => s.opt === "e" || s.opt === "--source").map((s) => s.value ?? "");
  if (sources.length) return [{ kind: "code", text: sources.join("\n"), lang: "awk" }];
  if (scan.seen.some((s) => s.opt === "f" || s.opt === "--file")) return [];
  const program = args[scan.rest];
  return program ? [{ kind: "code", text: program, lang: "awk" }] : [];
}

// ---- Commands inside interpreter code ------------------------------------------------------------------------------

/** Functions, in any of these languages, whose string arguments are run as a command. */
const EXEC_CALLS = new Set([
  "system", "popen", "popen2", "popen3", "spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "execa", "execaSync",
  "execv", "execve", "execvp", "execvpe", "execl", "execle", "execlp", "execlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe",
  "spawnl", "spawnle", "spawnlp", "spawnlpe", "run", "call", "check_call", "check_output", "Popen", "getoutput",
  "getstatusoutput", "shell_exec", "passthru", "proc_open", "capture2", "capture2e", "capture3", "pipeline", "sh", "doShellScript",
]);

type Token =
  | { readonly t: "str"; readonly v: string; readonly tick: boolean }
  | { readonly t: "id"; readonly v: string }
  | { readonly t: "p"; readonly v: string };

/** A rough tokenizer for C-family, Python, Perl, Ruby, PHP and AppleScript code: strings, names and punctuation. */
function codeTokens(code: string, lang: CodeLang): Token[] {
  const out: Token[] = [];
  const n = code.length;
  for (let i = 0; i < n && out.length < 20_000; i++) {
    const c = code[i];
    if (/\s/.test(c)) continue;
    // Comments: # (Python, Perl, Ruby, shell-like), // and /* */ (JavaScript, PHP), -- (AppleScript).
    if ((c === "#" && lang !== "js") || (c === "/" && code[i + 1] === "/" && (lang === "js" || lang === "php")) || (c === "-" && code[i + 1] === "-" && lang === "applescript")) {
      const nl = code.indexOf("\n", i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (c === "/" && code[i + 1] === "*" && (lang === "js" || lang === "php")) {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // Perl and Ruby quote operators: qx(...), q{...}, qq[...], %x(...), %w(...).
    const qop = (lang === "perl" || lang === "ruby") && /^(?:qx|qq|qw|q|%x|%w|%W|%q|%Q)[([{<|!\/]/.exec(code.slice(i, i + 4));
    if (qop && (i === 0 || !/[\w$@%]/.test(code[i - 1]))) {
      const op = qop[0].slice(0, -1);
      const open = qop[0][qop[0].length - 1];
      const close = ({ "(": ")", "[": "]", "{": "}", "<": ">" } as Record<string, string>)[open] ?? open;
      let depth = 1;
      let j = i + qop[0].length;
      let s = "";
      for (; j < n; j++) {
        if (code[j] === "\\" && j + 1 < n) {
          s += code[++j];
          continue;
        }
        if (code[j] === open && open !== close) depth++;
        else if (code[j] === close && --depth === 0) break;
        s += code[j];
      }
      if (op === "qx" || op === "%x") out.push({ t: "str", v: s, tick: true });
      else if (op === "qw" || op === "%w" || op === "%W") {
        out.push({ t: "p", v: "[" });
        s.split(/\s+/).filter(Boolean).forEach((w, k) => {
          if (k) out.push({ t: "p", v: "," });
          out.push({ t: "str", v: w, tick: false });
        });
        out.push({ t: "p", v: "]" });
      } else out.push({ t: "str", v: s, tick: false });
      i = j;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      // Python string prefixes (r, b, f, u and pairs) are part of the name token just before.
      const prev = out[out.length - 1];
      let raw = false;
      if (lang === "python" && prev?.t === "id" && /^[rRbBfFuU]{1,2}$/.test(prev.v) && i > 0 && /[A-Za-z]/.test(code[i - 1])) {
        raw = /r/i.test(prev.v);
        out.pop();
      }
      const triple = lang === "python" && code.slice(i, i + 3) === c.repeat(3);
      const q = triple ? c.repeat(3) : c;
      let j = i + q.length;
      let s = "";
      for (; j < n; j++) {
        if (code.startsWith(q, j)) break;
        if (code[j] === "\\" && j + 1 < n && !(raw && code[j + 1] !== q[0])) {
          const e = code[++j];
          s += c === "'" && (lang === "perl" || lang === "ruby" || lang === "php") ? (e === "'" || e === "\\" ? e : `\\${e}`) : (ANSI[e] ?? e);
          continue;
        }
        s += code[j];
      }
      out.push({ t: "str", v: s, tick: c === "`" && (lang === "perl" || lang === "ruby" || lang === "php") });
      i = j + q.length - 1;
      continue;
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, i + 200));
    if (id) {
      out.push({ t: "id", v: id[0] });
      i += id[0].length - 1;
      continue;
    }
    out.push({ t: "p", v: c });
  }
  return out;
}

/** The strings of a literal list starting at token k (`[`, `(` or `{`), or null when it holds anything else. */
function stringList(toks: Token[], k: number): { items: string[]; end: number } | null {
  const open = toks[k];
  if (open?.t !== "p" || !"[({".includes(open.v)) return null;
  const close = open.v === "[" ? "]" : open.v === "(" ? ")" : "}";
  const items: string[] = [];
  let j = k + 1;
  for (; j < toks.length; j++) {
    const t = toks[j];
    if (t.t === "p" && t.v === close) return items.length ? { items, end: j } : null;
    if (t.t === "str") items.push(t.v);
    else if (!(t.t === "p" && t.v === ",")) return null;
  }
  return null;
}

/** The command strings interpreter code hands to the operating system, as shell command lines. */
function codeCommands(code: string, lang: CodeLang): string[] {
  if (lang === "tcl") return tclCommands(code, 0);
  const found: string[] = [];
  if (lang === "applescript") {
    // do shell script "..." runs a command; Terminal's do script "..." types one.
    const re = /\bdo\s+(?:shell\s+)?script\s+"((?:[^"\\]|\\.)*)"/gi;
    for (let m = re.exec(code); m; m = re.exec(code)) found.push(m[1].replace(/\\(.)/g, (_x, e: string) => ANSI[e] ?? e));
    return found;
  }
  const toks = codeTokens(code, lang);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === "str" && t.tick) {
      found.push(t.v);
      continue;
    }
    if (t.t !== "id" || !EXEC_CALLS.has(t.v)) continue;
    // name(...) or, in Perl and Ruby, name "..." without parentheses.
    let j = k + 1;
    const paren = toks[j]?.t === "p" && toks[j].v === "(";
    if (paren) j++;
    else if (!((lang === "perl" || lang === "ruby") && toks[j]?.t === "str")) continue;
    const words: string[] = [];
    let list: string[] | null = null;
    for (; j < toks.length; j++) {
      const a = toks[j];
      if (a.t === "str") words.push(a.v);
      else if (a.t === "p" && a.v === ",") continue;
      else if (a.t === "p" && "[({".includes(a.v)) {
        const l = stringList(toks, j);
        if (!l) break;
        list = l.items;
        j = l.end;
      } else break;
    }
    if (list) {
      // execvp("align", ["align", "fleet"]): the list repeats the program as its first item.
      const program = words[0];
      const argv = program !== undefined && progName(list[0]) === progName(program) ? list : [...words, ...list];
      found.push(shellJoin(argv));
    } else if (words.length === 1) found.push(words[0]);
    else if (words.length > 1) found.push(shellJoin(words));
  }
  return found;
}

/**
 * Tcl words of one script: braces are literal, quotes decode escapes, brackets hold commands of their own. Brackets
 * are read as commands to four levels; deeper ones stay literal text, so a run of brackets cannot cost quadratic time.
 */
function tclScript(code: string, nested: string[][], level = 0): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  const endWord = () => {
    if (started || word) words.push(word);
    word = "";
    started = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  const bracket = (i: number): number => {
    let depth = 1;
    let j = i + 1;
    for (; j < code.length && depth; j++) {
      if (code[j] === "\\") j++;
      else if (code[j] === "[") depth++;
      else if (code[j] === "]") depth--;
    }
    if (level < 4) nested.push(...tclScript(code.slice(i + 1, j - 1), nested, level + 1));
    return j - 1;
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "#" && !words.length && !word && !started) {
      const nl = code.indexOf("\n", i);
      i = nl < 0 ? code.length : nl;
      continue;
    }
    if (c === "\n" || c === ";") {
      endCmd();
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      continue;
    }
    if (c === "{" && !word && !started) {
      let depth = 1;
      let j = i + 1;
      for (; j < code.length && depth; j++) {
        if (code[j] === "\\") j++;
        else if (code[j] === "{") depth++;
        else if (code[j] === "}") depth--;
      }
      word += code.slice(i + 1, j - 1);
      started = true;
      i = j - 1;
      continue;
    }
    if (c === '"' && !word && !started) {
      let j = i + 1;
      for (; j < code.length && code[j] !== '"'; j++) {
        if (code[j] === "\\" && j + 1 < code.length) {
          const e = code[++j];
          word += ANSI[e] ?? e;
        } else if (code[j] === "[") j = bracket(j);
        else word += code[j];
      }
      started = true;
      i = j;
      continue;
    }
    if (c === "[") {
      i = bracket(i);
      started = true;
      continue;
    }
    if (c === "\\" && i + 1 < code.length) {
      const e = code[++i];
      if (e !== "\n") word += ANSI[e] ?? e;
      continue;
    }
    word += c;
  }
  endCmd();
  return commands;
}

const SPAWN_FLAGS = set("-noecho", "-console", "-nottycopy", "-nottyinit", "-pty");
const SPAWN_VALUES = set("-open", "-leaveopen", "-ignore");
const SEND_VALUES = set("-i");

/** Commands an expect (Tcl) script starts or types: spawn, exec, system, and send to a spawned program. */
function tclCommands(code: string, depth: number): string[] {
  const nested: string[][] = [];
  const all = [...tclScript(code, nested), ...nested];
  const found: string[] = [];
  for (const words of all) {
    const name = words[0];
    let i = 1;
    if (name === "spawn") {
      while (i < words.length && (SPAWN_FLAGS.has(words[i]) || SPAWN_VALUES.has(words[i]))) i += SPAWN_VALUES.has(words[i]) ? 2 : 1;
      if (words[i] === "--") i++;
      if (i < words.length) found.push(shellJoin(words.slice(i)));
    } else if (name === "exec") {
      while (i < words.length && /^-(ignorestderr|keepnewline)$/.test(words[i])) i++;
      if (words[i] === "--") i++;
      const rest = words.slice(i);
      if (rest.length) found.push(rest.map((w) => (/^(\||\|&|[<>]{1,2}@?\S*|2>@1|&)$/.test(w) ? w : shellJoin([w]))).join(" "));
    } else if (name === "system") {
      if (words.length > 1) found.push(words.slice(1).join(" "));
    } else if (name === "send" || name === "exp_send") {
      while (i < words.length && words[i].startsWith("-") && words[i] !== "--") i += SEND_VALUES.has(words[i]) ? 2 : 1;
      if (words[i] === "--") i++;
      const text = (words[i] ?? "").replace(/\r\n?/g, "\n");
      if (text.trim()) found.push(text);
    } else if ((name === "if" || name === "while" || name === "for" || name === "foreach" || name === "proc" || name === "catch" || name === "eval") && depth < 2) {
      // Bodies of control structures are scripts of their own.
      for (const w of words.slice(1)) if (/[\s;]/.test(w)) found.push(...tclCommands(w, depth + 1));
    }
  }
  return found;
}
