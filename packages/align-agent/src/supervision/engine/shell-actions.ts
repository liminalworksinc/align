// What a shell command line does, as far as its own text says: the commands it runs, the folder each one runs in, and
// the files each one reads or writes. Block rules use it, in the service and in the hook's quick check, so both see the
// same actions. Nothing is run here, and no file's contents are used; the disk is asked only whether a name is a folder or
// a file, and where a git checkout starts.
// Text built at run time stays unknown: the value of a variable, an alias, or what is inside a script file.
//
// commands.ts keeps its own simpler splitting for grouping and test detection, whose results are stored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitPlace } from "../block-rules.ts";

/** Stands for text Align cannot know (a variable, a command's output, a wildcard). It never occurs in a real path. */
export const UNKNOWN = "\uE000";
/** `$PWD`, filled in once the command's folder is known. */
const HERE = "\uE001";
/** `$(git branch --show-current)` and its other spellings: the branch that is checked out. */
export const CURRENT = "\uE002";

/** Nesting of substitutions, subshells and `bash -c` strings that is still read. */
const MAX_DEPTH = 40;
const MAX_LENGTH = 1024 * 1024;
const MAX_COMMANDS = 50_000;
/** No system opens a longer path. */
const MAX_PATH = 4096;

/** One shell word with its quotes removed. */
export interface Word {
  text: string;
  /** Written with quotes or a backslash somewhere, so it is never a shell keyword. */
  quoted: boolean;
  /** Holds an expansion outside quotes, which can become several words, or none. */
  splits: boolean;
  /** Holds * ? or [ outside quotes. */
  wild: boolean;
  /** Holds { outside quotes. */
  brace: boolean;
  /** Starts with ~ outside quotes. */
  tilde: boolean;
}

interface Redirect {
  write: boolean;
  word: Word;
}

export interface ShellCommand {
  /** The program without its folder, after wrappers such as `sudo -u x` and `timeout 60`. Empty for a bare redirection. */
  name: string;
  args: Word[];
  /** The folder it runs in; null when the text does not say. */
  dir: string | null;
  redirects: Redirect[];
  /** For git: the subcommand, and what the options before it (or GIT_DIR) set. `args` then follow the subcommand. */
  git?: { sub: string; gitDir: string | null; config: [string, string][] };
}

export interface ShellReading {
  commands: ShellCommand[];
  /** False when the text is too long or too deeply nested to read to the end. */
  complete: boolean;
}

// ---- Reading --------------------------------------------------------------------------------------------------------

interface Simple {
  words: Word[];
  redirects: Redirect[];
  /** The text it reads on standard input: a heredoc or a here-string. */
  stdin: string | null;
  pipeIn: Simple | null;
  pipeOut: boolean;
}
type Node = Simple | "open" | "close";

const word = (text = ""): Word => ({ text, quoted: false, splits: false, wild: false, brace: false, tilde: false });
const simple = (pipeIn: Simple | null = null): Simple => ({ words: [], redirects: [], stdin: null, pipeIn, pipeOut: false });

/** Words after which the next word is still a command. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "done", "fi", "{", "}", "!", "esac", "coproc"]);
const CURRENT_BRANCH = /^\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+(?:HEAD|@)|symbolic-ref\s+(?:-q\s+)?--short\s+(?:-q\s+)?HEAD)\s*(?:2>\s*\/dev\/null\s*)?$/;
const EMPTY_PARENS = /^\([ \t]*\)/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "'": "'", '"': '"', "\\": "\\" };

const plain = (w: Word | undefined): string | null => (w && !w.quoted ? w.text : null);
const isKeyword = (w: Word): boolean => !w.quoted && KEYWORDS.has(w.text);

/** Where each brace of a `${ }` closes (undefined: nowhere), by its place in the text it was first read in. `from` is where
 *  a reader's own text starts there. */
interface Braces { ends: Map<number, number | undefined>; from: number }

class Reader {
  readonly nodes: Node[] = [];
  complete = true;
  private readonly s: string;
  private readonly depth: number;
  private i = 0;
  private readonly lastArithmeticEnd: number;
  private readonly braces: Braces;
  private heredocs: { end: string; tabs: boolean; literal: boolean; to: Simple }[] = [];

  constructor(text: string, depth: number, braces: Braces = { ends: new Map(), from: 0 }) {
    this.s = text;
    this.depth = depth;
    this.braces = braces;
    this.lastArithmeticEnd = text.lastIndexOf("))");
  }

  read(): this {
    // A closing parenthesis with no opening one ends a list early: go on after it.
    for (; this.i < this.s.length; this.i++) this.list(this.depth);
    return this;
  }

  /** A heredoc body or arithmetic: only the commands inside its expansions run. */
  readExpansions(): this {
    this.quotedText(word(), null, this.depth);
    return this;
  }

  private inner(text: string, depth: number, how: "read" | "readExpansions" = "read", braces?: Braces): void {
    if (this.tooDeep(depth)) return;
    const r = new Reader(text, depth, braces)[how]();
    this.complete &&= r.complete;
    if (!r.nodes.length) return;
    this.nodes.push("open");
    for (const n of r.nodes) this.nodes.push(n);
    this.nodes.push("close");
  }

  private tooDeep(depth: number): boolean {
    if (depth <= MAX_DEPTH) return false;
    this.complete = false;
    return true;
  }

  /** Commands up to an unmatched `)`, which is left for the caller, or the end of the text. */
  private list(depth: number): void {
    const s = this.s;
    let cmd = simple();
    let cases = 0;
    let pattern = false;
    let test = false;
    const finish = (pipe = false) => {
      let k = 0;
      while (k < cmd.words.length && isKeyword(cmd.words[k])) if (cmd.words[k++].text === "esac" && cases) cases--;
      const first = plain(cmd.words[k]);
      if (first === "function") k += 2;
      else if (first === "for" || first === "select" || first === "case") k = cmd.words.length;
      while (k < cmd.words.length && isKeyword(cmd.words[k])) k++;
      if (k) cmd.words = cmd.words.slice(k);
      cmd.pipeOut = pipe;
      const some = cmd.words.length > 0 || cmd.redirects.length > 0;
      if (some) this.nodes.push(cmd);
      cmd = simple(pipe && some ? cmd : null);
      test = false;
    };
    while (this.i < s.length) {
      if (pattern) {
        pattern = false;
        this.casePattern(depth);
        continue;
      }
      const c = s[this.i];
      const next = s[this.i + 1];
      if (c === " " || c === "\t" || c === "\r") {
        this.i++;
      } else if (c === "\\" && (next === "\n" || (next === "\r" && s[this.i + 2] === "\n"))) {
        this.i += next === "\n" ? 2 : 3;
      } else if (c === "\n") {
        finish();
        this.i++;
        this.bodies(depth);
      } else if (c === "#") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (test && "<>()&|".includes(c)) {
        this.i++; // [[ a < b && c ]] compares; it neither redirects nor starts a command
      } else if (c === ";") {
        const ends = next === ";" || next === "&";
        finish();
        this.i += ends ? (s.startsWith(";;&", this.i) ? 3 : 2) : 1;
        pattern = ends && cases > 0;
      } else if (c === "&" && next !== ">") {
        finish();
        this.i += next === "&" ? 2 : 1;
      } else if (c === "|") {
        finish(next !== "|");
        this.i += next === "|" || next === "&" ? 2 : 1;
      } else if (c === ")") {
        return finish();
      } else if (c === "(") {
        if (next === "(" && this.arithmetic(depth)) continue;
        finish();
        this.i++;
        this.nested(depth);
      } else if ((c === "<" || c === ">" || c === "&") && next !== "(") {
        this.redirect(cmd, depth);
      } else {
        const w = this.word(depth);
        if (/^\d+$/.test(w.text) && !w.quoted && (s[this.i] === "<" || s[this.i] === ">")) continue; // 2>file
        if (s[this.i] === "(" && EMPTY_PARENS.test(s.slice(this.i, this.i + 16))) {
          this.i = s.indexOf(")", this.i) + 1; // name() { ...; } defines a function: its body is read as commands
          continue;
        }
        cmd.words.push(w);
        const n = cmd.words.length;
        if (w.quoted || n > 50) continue;
        if (w.text === "[[" || w.text === "]]") test = w.text === "[[" && cmd.words.slice(0, -1).every(isKeyword);
        else if (w.text === "in" && plain(cmd.words[n - 3]) === "case" && cmd.words.slice(0, -3).every(isKeyword)) {
          cmd.words = [];
          cases++;
          pattern = true;
        }
      }
    }
    finish();
  }

  /** The commands of `( ... )`, `$( ... )` or `<( ... )`, from after the opening parenthesis to past the closing one. */
  private nested(depth: number): void {
    if (this.tooDeep(depth + 1)) return;
    this.nodes.push("open");
    this.list(depth + 1);
    this.i++;
    this.nodes.push("close");
  }

  /** `a | b)` in a case, up to and including the parenthesis; nothing before `esac`. */
  private casePattern(depth: number): void {
    const s = this.s;
    let first = true;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === ")") return void this.i++;
      if (c === "#" && first) while (this.i < s.length && s[this.i] !== "\n") this.i++;
      else if (" \t\r\n|(;&<>".includes(c)) this.i++;
      else {
        if (first && /^esac(?![\w-])/.test(s.slice(this.i, this.i + 5))) return;
        this.word(depth);
        first = false;
      }
    }
  }

  private redirect(cmd: Simple, depth: number): void {
    const s = this.s;
    const op = /^(?:&>>?|<<<|<<-?|<>|<&|<|>>|>\||>&|>)/.exec(s.slice(this.i, this.i + 3))![0];
    this.i += op.length;
    while (s[this.i] === " " || s[this.i] === "\t") this.i++;
    if (this.i >= s.length || "\r\n;|()".includes(s[this.i])) return;
    const from = this.i;
    const w = this.word(depth);
    if (this.i === from) return;
    if (op === "<<" || op === "<<-") this.heredocs.push({ end: w.text, tabs: op === "<<-", literal: w.quoted, to: cmd });
    else if (op === "<<<") cmd.stdin = w.text;
    else if (op === "<&" || (op === ">&" && /^(\d+-?|-)$/.test(w.text))) return; // a copy of another descriptor
    else cmd.redirects.push({ write: op !== "<", word: w });
  }

  /** After a newline: the bodies of the heredocs opened on the line before. */
  private bodies(depth: number): void {
    const s = this.s;
    for (const h of this.heredocs.splice(0)) {
      const from = this.i;
      let end = s.length;
      while (this.i < s.length) {
        const at = this.i;
        const nl = s.indexOf("\n", at);
        const line = s.slice(at, nl < 0 ? s.length : nl).replace(/\r$/, "");
        this.i = nl < 0 ? s.length : nl + 1;
        if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.end) {
          end = at;
          break;
        }
      }
      const body = s.slice(from, end);
      h.to.stdin = body;
      if (!h.literal && /[$`]/.test(body)) this.inner(body, depth + 1, "readExpansions");
    }
  }

  /** `(( ... ))`: true when it was arithmetic and has been passed. */
  private arithmetic(depth: number): boolean {
    if (this.i > this.lastArithmeticEnd) return false;
    let open = 0;
    const stop = Math.min(this.s.length, this.i + 256);
    for (let j = this.i; j < stop; j++) {
      if (this.s[j] === "(") open++;
      else if (this.s[j] === ")" && --open === 1) {
        if (this.s[j + 1] !== ")") return false; // two subshells: ((a; b); c)
        const text = this.s.slice(this.i + 2, j);
        this.i = j + 2;
        if (/[$`]/.test(text)) this.inner(text, depth + 1, "readExpansions");
        return true;
      }
    }
    return false;
  }

  private word(depth: number): Word {
    const s = this.s;
    const w = word();
    const start = this.i;
    w.tilde = s[start] === "~";
    while (this.i < s.length) {
      const c = s[this.i];
      if (" \t\r\n;&|)".includes(c)) break;
      if (c === "<" || c === ">") {
        if (s[this.i + 1] !== "(" || this.i !== start) break;
        this.i += 2; // <(command): a file name the shell makes up
        this.nested(depth);
        w.text += UNKNOWN;
      } else if (c === "(") {
        if (this.i === start || EMPTY_PARENS.test(s.slice(this.i, this.i + 16))) break;
        // a=(one two), or a pattern such as !(a|b)
        this.i++;
        w.wild = true;
        w.text += "*";
        if (this.tooDeep(depth + 1)) continue;
        while (this.i < s.length && s[this.i] !== ")") if (" \t\r\n;&|<>(".includes(s[this.i])) this.i++; else this.word(depth + 1);
        this.i++;
      } else if (c === "\\") {
        const n = s[this.i + 1];
        this.i += n === "\r" && s[this.i + 2] === "\n" ? 3 : 2;
        if (n === "\n" || n === "\r") continue;
        w.quoted = true;
        w.text += n ?? "\\";
      } else if (c === "'") {
        const e = s.indexOf("'", this.i + 1);
        w.quoted = true;
        w.text += s.slice(this.i + 1, e < 0 ? s.length : e);
        this.i = e < 0 ? s.length : e + 1;
      } else if (c === '"') {
        w.quoted = true;
        this.i++;
        this.quotedText(w, '"', depth);
      } else if (c === "$" || c === "`") {
        this.expansion(w, false, depth);
      } else {
        if (c === "*" || c === "?" || c === "[") w.wild = true;
        else if (c === "{") w.brace = true;
        else if (c === UNKNOWN) w.splits = true;
        w.text += c;
        this.i++;
      }
    }
    return w;
  }

  /** Text in which only backslash, $ and ` are special, up to and including the closing quote. */
  private quotedText(w: Word, end: '"' | null, depth: number): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === end) return void this.i++;
      if (c === "\\" && this.i + 1 < s.length && '$`"\\\n'.includes(s[this.i + 1])) {
        if (s[this.i + 1] !== "\n") w.text += s[this.i + 1];
        this.i += 2;
      } else if (c === "$" || c === "`") {
        this.expansion(w, true, depth);
      } else {
        w.text += c;
        this.i++;
      }
    }
  }

  private expansion(w: Word, quoted: boolean, depth: number): void {
    const s = this.s;
    const becomes = (text: string) => {
      w.text += text;
      if (!quoted && text === UNKNOWN) w.splits = true;
    };
    if (s[this.i] === "`") {
      let j = this.i + 1;
      while (j < s.length && s[j] !== "`") j += s[j] === "\\" ? 2 : 1;
      const text = s.slice(this.i + 1, j).replace(/\\([`$\\])/g, "$1");
      this.i = j + 1;
      this.inner(text, depth + 1);
      return becomes(CURRENT_BRANCH.test(text.slice(0, 200)) ? CURRENT : UNKNOWN);
    }
    const n = s[this.i + 1] ?? "";
    if (n === "(") {
      this.i++;
      if (s[this.i + 1] === "(" && this.arithmetic(depth)) return becomes(UNKNOWN);
      const from = ++this.i;
      this.nested(depth);
      return becomes(this.i - from < 200 && CURRENT_BRANCH.test(s.slice(from, this.i - 1)) ? CURRENT : UNKNOWN);
    }
    if (n === "'" && !quoted) {
      let j = this.i + 2;
      for (; j < s.length && s[j] !== "'"; j++) {
        if (s[j] !== "\\") w.text += s[j];
        else w.text += ESCAPES[s[++j]] ?? "\\" + (s[j] ?? "");
      }
      w.quoted = true;
      this.i = j + 1;
      return;
    }
    if (n === '"' && !quoted) return void this.i++; // $"text" is "text"
    const name = /^\$(?:\{(\w+)\}|([A-Za-z_]\w*|[\d@*#?$!-]))/.exec(s.slice(this.i, this.i + 80));
    if (name) {
      this.i += name[0].length;
      const v = name[1] ?? name[2];
      return becomes(v === "HOME" ? os.homedir() : v === "PWD" ? HERE : UNKNOWN);
    }
    if (n === "{") {
      const from = this.i + 2;
      const j = this.braceEnd(this.i + 1);
      const text = s.slice(from, j);
      this.i = j + 1;
      if (/[$`]/.test(text)) this.inner(text, depth + 1, "readExpansions", { ends: this.braces.ends, from: this.braces.from + from });
      return becomes(UNKNOWN);
    }
    w.text += "$";
    this.i++;
  }

  /** The place of the brace that closes the one at `at`, or the end of the text. One pass finds it for every brace inside
   *  too, so nested expansions don't read the rest of the command again at every level. */
  private braceEnd(at: number): number {
    const { s, braces: { ends, from } } = this;
    if (!ends.has(from + at)) {
      const open: number[] = [];
      for (let j = at; j < s.length; j++) {
        if (s[j] === "\\") j++;
        else if (s[j] === "{") {
          open.push(from + j);
          ends.set(from + j, undefined);
        } else if (s[j] === "}") {
          ends.set(open.pop()!, from + j);
          if (!open.length) break;
        }
      }
    }
    return Math.min((ends.get(from + at) ?? Infinity) - from, s.length);
  }
}

// ---- Following ------------------------------------------------------------------------------------------------------

/** Options that take a separate value: one letter each, and long names without the dashes. */
interface Options {
  short?: string;
  long?: string[];
}
interface Wrapper extends Options {
  /** Operands before the command it runs. */
  skip?: number;
}

const NONE: Wrapper = {};
/** Programs that run the command named in their arguments. */
const WRAPPERS: Record<string, Wrapper> = {
  sudo: { short: "aCcDghpRrtTUu", long: ["user", "group", "host", "prompt", "chdir", "chroot", "role", "type", "close-from", "command-timeout", "other-user", "login-class"] },
  doas: { short: "aCu" },
  env: { short: "uCSP", long: ["unset", "chdir", "split-string"] },
  timeout: { short: "ks", long: ["kill-after", "signal"], skip: 1 },
  nice: { short: "n", long: ["adjustment"] },
  ionice: { short: "cnpPu", long: ["class", "classdata"] },
  time: { short: "fo", long: ["format", "output"] },
  stdbuf: { short: "ioe", long: ["input", "output", "error"] },
  exec: { short: "a" },
  xargs: { short: "aEdILnPsJRS", long: ["arg-file", "delimiter", "max-lines", "max-args", "max-procs", "max-chars"] },
  caffeinate: { short: "tw" },
  taskset: { skip: 1 },
  flock: { short: "wE", long: ["timeout", "conflict-exit-code"], skip: 1 },
  script: { short: "cEIOBmoTt", long: ["command"], skip: 1 },
  command: NONE, builtin: NONE, nohup: NONE, setsid: NONE, noglob: NONE, nocorrect: NONE, chronic: NONE, unbuffer: NONE, arch: NONE,
};
const WATCH: Options = { short: "nq", long: ["interval", "equexit"] };
const PARALLEL: Options = {
  short: "jPaCdEILnNsS",
  long: ["jobs", "max-procs", "arg-file", "colsep", "delimiter", "max-args", "max-replace-args", "max-lines", "max-chars", "sshlogin", "delay", "timeout", "joblog", "retries", "results", "tmpdir", "workdir", "wd", "halt", "load", "memfree", "nice", "tagstring"],
};
/** Where the command given to `parallel` ends and its arguments start. */
const PARALLEL_ARGS = /^::::?\+?$/;
/** Text written out for the arguments of `parallel`, in one reading. Past it an argument stays unknown. */
const MAX_FILLED = 200_000;
/** Programs that run whatever follows `--`. */
const RUN_AFTER_DASHES = new Set(["op", "doppler", "dotenv", "dotenvx", "aws-vault", "infisical", "chamber", "mise"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);
const ASSIGN = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;
const GIT_VALUES: Options = { short: "Cc", long: ["git-dir", "work-tree", "namespace", "exec-path", "config-env", "super-prefix", "attr-source"] };
export const SUBTREE: Options = { short: "Pmb", long: ["prefix", "message", "branch", "annotate", "onto"] };

const base = (t: string): string => t.slice(t.lastIndexOf("/") + 1);

interface Parsed {
  /** Every option in order, by letter or long name, with its value when it has one, and how many operands came before it. */
  options: [string, Word | null, number][];
  rest: Word[];
}

/** Split words into options and the rest. With `stopAtOperand` the rest starts at the first word that is no option. */
export function parseOptions(words: readonly Word[], spec: Options, stopAtOperand = false): Parsed {
  const options: Parsed["options"] = [];
  const rest: Word[] = [];
  const attached = (w: Word, from: number): Word => ({ ...w, text: w.text.slice(from), tilde: false });
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i];
    const t = w.text;
    if (t === "--") {
      i++;
      break;
    }
    if (t[0] !== "-" || t === "-") {
      if (stopAtOperand) break;
      rest.push(w);
    } else if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = t.slice(2, eq < 0 ? undefined : eq);
      options.push([name, eq >= 0 ? attached(w, eq + 1) : spec.long?.includes(name) ? (words[++i] ?? null) : null, rest.length]);
    } else {
      for (let k = 1; k < t.length; k++) {
        const takes = spec.short?.includes(t[k]);
        options.push([t[k], !takes ? null : k + 1 < t.length ? attached(w, k + 1) : (words[++i] ?? null), rest.length]);
        if (takes) break;
      }
    }
  }
  for (; i < words.length; i++) rest.push(words[i]);
  return { options, rest };
}

export const valueOf = (p: Parsed, ...names: string[]): Word | undefined => p.options.findLast(([n, v]) => v && names.includes(n))?.[1] ?? undefined;
export const hasOption = (p: Parsed, ...names: string[]): boolean => p.options.some(([n]) => names.includes(n));

/** The path a word names from `dir`. It holds UNKNOWN where the text does not say. */
function wordPath(w: Word, dir: string | null): string {
  let t = w.text.replaceAll(HERE, dir ?? UNKNOWN).replaceAll(CURRENT, UNKNOWN);
  if (w.tilde) t = t === "~" || t.startsWith("~/") ? path.join(os.homedir(), t.slice(1)) : UNKNOWN + t.slice(1);
  if (path.isAbsolute(t) || t.startsWith(UNKNOWN)) return path.normalize(t);
  return path.join(dir ?? UNKNOWN, t);
}

/** The folder a word names, or null when the text does not say. */
function wordDir(w: Word, dir: string | null): string | null {
  if (w.wild || w.brace) return null;
  const p = wordPath(w, dir);
  return p.includes(UNKNOWN) || p.length > MAX_PATH ? null : path.resolve(p);
}

interface State {
  dir: string | null;
  previous: string | null;
  stack: (string | null)[];
}
const startIn = (dir: string | null): State => ({ dir, previous: null, stack: [] });

class Follower {
  readonly commands: ShellCommand[] = [];
  complete = true;
  private filled = 0;

  text(text: string, state: State, depth: number): void {
    if (depth > MAX_DEPTH) {
      this.complete = false;
      return;
    }
    const r = new Reader(text, depth).read();
    this.complete &&= r.complete;
    let now = state;
    const outer: State[] = [];
    for (const n of r.nodes) {
      if (n === "open") {
        outer.push(now);
        now = { ...now, stack: [...now.stack] };
      } else if (n === "close") now = outer.pop() ?? now;
      else this.run(n, n.words, n.pipeIn || n.pipeOut ? { ...now, stack: [...now.stack] } : now, depth);
    }
  }

  private run(from: Simple, given: Word[], state: State, depth: number): void {
    if (this.commands.length >= MAX_COMMANDS) {
      this.complete = false;
      return;
    }
    let words = given;
    let gitDir: Word | undefined;
    let dir = state.dir;
    const { redirects } = from;
    for (;;) {
      let k = 0;
      for (; k < words.length && ASSIGN.test(words[k].text); k++) {
        if (words[k].text.startsWith("GIT_DIR=")) gitDir = { ...words[k], text: words[k].text.slice(8) };
      }
      words = words.slice(k);
      if (!words.length) return void this.commands.push({ name: "", args: [], dir, redirects });
      const name = base(words[0].text).replace(/^g(?=(?:timeout|nice|time|env|stdbuf|xargs)$)/, "");
      const args = words.slice(1);

      if (RUN_AFTER_DASHES.has(name) && args.some((w) => w.text === "--")) {
        const at = args.findIndex((w) => w.text === "--");
        this.commands.push({ name, args: args.slice(0, at), dir, redirects: [] });
        words = args.slice(at + 1);
        continue;
      }
      if (SHELLS.has(name) || name === "su") {
        this.commands.push({ name, args, dir, redirects });
        const script = shellScript(name, args, from);
        return script === null ? undefined : this.text(script, startIn(dir), depth + 1);
      }
      if (name === "eval") return this.text(joined(args), state, depth + 1);
      if (name === "trap" || name === "parallel") {
        this.commands.push({ name, args, dir, redirects });
        // `trap '...' EXIT`: one operand alone is a signal to reset.
        const { options, rest } = parseOptions(args, NONE, true);
        const texts = name === "parallel" ? this.parallel(args, from) : rest.length > 1 && !options.length ? [rest[0].text] : [];
        for (const text of texts) this.text(text, startIn(dir), depth + 1);
        return;
      }
      if (name === "watch") {
        const p = parseOptions(args, WATCH, true);
        if (!hasOption(p, "x", "exec")) {
          this.commands.push({ name, args, dir, redirects });
          return this.text(joined(p.rest), startIn(dir), depth + 1);
        }
        words = p.rest;
        if (!words.length) return;
        continue;
      }
      if (!Object.hasOwn(WRAPPERS, name)) return this.command(from, name, args, state, dir, gitDir, depth);

      const p = parseOptions(args, WRAPPERS[name], true);
      if (name === "command" && hasOption(p, "v", "V")) return; // only looks a command up
      const chdir = name === "sudo" ? valueOf(p, "D", "chdir") : name === "env" ? valueOf(p, "C", "chdir") : undefined;
      if (chdir) dir = wordDir(chdir, dir);
      const text = name === "env" ? valueOf(p, "S", "split-string") : name === "script" ? valueOf(p, "c", "command") : undefined;
      if (text) return this.text(joined(name === "env" ? [text, ...p.rest] : [text]), startIn(dir), depth + 1);
      words = p.rest.slice(WRAPPERS[name].skip ?? 0);
      if (name === "env" && words[0]?.text === "-") words = words.slice(1);
      if (name === "flock" && words[0]?.text === "-c") return this.text(joined(words.slice(1)), startIn(dir), depth + 1);
      if (name === "xargs" && words.length) {
        const mark = valueOf(p, "I", "J")?.text ?? (hasOption(p, "i", "replace") ? "{}" : "");
        const filled = { ...word(UNKNOWN), splits: true };
        words = mark ? words.map((w) => (w.text.includes(mark) ? { ...w, text: w.text.replaceAll(mark, UNKNOWN), splits: true } : w)) : [...words, filled];
      }
      if (!words.length) return void this.commands.push({ name, args, dir, redirects });
    }
  }

  /** The command lines `parallel` gives to a shell: its command once for each argument, or the arguments themselves. */
  private parallel(args: Word[], from: Simple): string[] {
    const p = parseOptions(args, PARALLEL, true);
    const marks = p.rest.flatMap((w, i) => (PARALLEL_ARGS.test(w.text) ? [i] : []));
    const command = joined(p.rest.slice(0, marks[0]));
    const given = marks.length === 1 && p.rest[marks[0]].text === ":::" ? p.rest.slice(marks[0] + 1) : null;
    if (!command) return given ? given.map((w) => w.text) : [from.stdin ?? (from.pipeIn && output(from.pipeIn)) ?? ""];
    const fill = (value: string) => {
      const text = command.replace(/\{(?:\d+|[./#%+-]*)\}/g, (mark) => (/^\{1?\}$/.test(mark) ? value : UNKNOWN));
      return text === command ? `${command} ${value}` : text;
    };
    const several = hasOption(p, "n", "N", "L", "m", "X", "max-args", "max-replace-args", "max-lines", "xargs");
    if (!given || several || (this.filled += given.length * command.length) > MAX_FILLED) return [fill(UNKNOWN)];
    return given.map((w) => fill(w.wild || w.brace || w.tilde || w.splits ? w.text : `'${w.text.replaceAll("'", "'\\''")}'`));
  }

  private command(from: Simple, name: string, args: Word[], state: State, dir: string | null, gitDir: Word | undefined, depth: number): void {
    const { redirects } = from;
    if (name === "cd" || name === "pushd" || name === "popd" || name === "chdir") {
      const to = args.find((w) => w.text === "-" || !w.text.startsWith("-"));
      let target: string | null;
      if (name === "popd") target = state.stack.pop() ?? null;
      else if (to) target = to.text === "-" ? state.previous : wordDir(to, dir);
      else target = name === "pushd" ? null : os.homedir();
      if (name === "pushd") state.stack.push(state.dir);
      state.previous = state.dir;
      state.dir = target;
      this.commands.push({ name, args, dir: target, redirects });
      return;
    }
    if (name === "git" || name === "git.exe" || name === "hub") {
      const p = parseOptions(args, GIT_VALUES, true);
      const config: [string, string][] = [];
      for (const [n, v] of p.options) {
        if (n === "C" && v) dir = wordDir(v, dir);
        else if (n === "git-dir" && v) gitDir = v;
        else if (n === "c" && v) config.push(/^([^=]*)=([\s\S]*)$/.exec(v.text)?.slice(1) as [string, string] ?? [v.text, "true"]);
      }
      const sub = p.rest[0]?.text ?? "";
      const rest = p.rest.slice(1);
      this.commands.push({ name: "git", args: rest, dir, redirects, git: { sub, gitDir: gitDir ? wordDir(gitDir, dir) : null, config } });
      const each = sub === "submodule" ? rest.findIndex((w) => w.text === "foreach") : -1;
      if (each >= 0) this.text(joined(parseOptions(rest.slice(each + 1), NONE, true).rest), startIn(null), depth + 1);
      return;
    }
    this.commands.push({ name, args, dir, redirects });
    if (name !== "find" && name !== "gfind") return;
    // The command after -exec, once for each starting folder: {} is some file below it.
    const roots = findRoots(args).slice(0, 20);
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i].text)) continue;
      let end = i + 1;
      while (end < args.length && args[end].text !== ";" && args[end].text !== "+") end++;
      const inner = args.slice(i + 1, end);
      for (const root of roots) {
        const found = wordPath(root, dir) + "/" + UNKNOWN;
        this.run(simple(), inner.map((w) => (w.text.includes("{}") ? { ...w, text: w.text.replaceAll("{}", found) } : w)), startIn(args[i].text.endsWith("dir") ? null : dir), depth + 1);
      }
      i = end;
    }
  }
}

const joined = (words: readonly Word[]): string => words.map((w) => w.text).join(" ");

function findRoots(args: readonly Word[]): Word[] {
  const roots: Word[] = [];
  for (const w of args) {
    if (/^-[HLPEXdsx]+$/.test(w.text)) continue;
    if (/^[-(!]/.test(w.text)) break;
    roots.push(w);
  }
  return roots.length ? roots : [word(".")];
}

/** The text a shell is given to run: its -c string, or what is written or piped to it. Null for a script file. */
function shellScript(name: string, args: readonly Word[], from: Simple): string | null {
  let wantsText = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t.startsWith("--command=")) return t.slice(10);
    if (t === "--command") wantsText = true;
    else if (t === "--rcfile" || t === "--init-file") i++;
    else if (/^[-+][A-Za-z]+$/.test(t)) {
      if (t[0] === "-" && t.includes("c")) wantsText = true;
      else if (t[0] === "-" && t.includes("s") && name !== "su") break; // -s: the script is standard input
      if (/[oO]$/.test(t)) i++;
    } else if (!/^[-+]/.test(t)) {
      if (wantsText) return t;
      if (name !== "su") return null;
    }
  }
  if (wantsText || name === "su") return null;
  return from.stdin ?? (from.pipeIn && output(from.pipeIn));
}

/** What a command prints, when its text says so: `echo`, `printf`, or `cat` of a heredoc. */
function output(cmd: Simple): string | null {
  const args = cmd.words.slice(1);
  const name = cmd.words.length ? base(cmd.words[0].text) : "";
  if (name === "cat") return args.some((w) => !w.text.startsWith("-")) ? null : cmd.stdin;
  if (name !== "echo" && name !== "printf") return null;
  while (name === "echo" && /^-[neE]+$/.test(args[0]?.text ?? "")) args.shift();
  return joined(args).replaceAll("\\n", "\n");
}

let last: { cmd: string; cwd: string | null; reading: ShellReading } | null = null;

/** Every command a command line runs, in order, with the folder each runs in when the first starts in `cwd`. */
export function shellCommands(cmd: string, cwd: string | null = null): ShellReading {
  if (last?.cmd === cmd && last.cwd === cwd) return last.reading; // one call is checked against many rules
  const f = new Follower();
  if (cmd.length > MAX_LENGTH) f.complete = false;
  else f.text(cmd, startIn(cwd), 0);
  last = { cmd, cwd, reading: { commands: f.commands, complete: f.complete } };
  return last.reading;
}

/** `git push`, or `git subtree push`. */
export function isPush(c: ShellCommand): boolean {
  return c.git?.sub === "push" || (c.git?.sub === "subtree" && parseOptions(c.args, SUBTREE).rest[0]?.text === "push");
}

// ---- Files ----------------------------------------------------------------------------------------------------------

export interface FileUse {
  op: "read" | "edit";
  /** Absolute where the text says so; UNKNOWN stands for the rest. */
  path: string;
  /** Acts on everything below the path as well. */
  tree: boolean;
  /** The shell pattern the path was written as, when it has wildcards. */
  pattern: string | null;
}

/** Programs that read every file they are given. */
const READERS: Record<string, Options> = {
  cat: {}, tac: {}, more: {}, less: { short: "bhjkoPptTxyz" }, most: {}, view: {}, nl: { short: "bdfhilnsvw" }, bat: { short: "lrHm", long: ["language", "line-range", "theme", "style"] },
  head: { short: "nc", long: ["lines", "bytes"] }, tail: { short: "ncbs", long: ["lines", "bytes", "pid"] }, wc: {}, sort: { short: "kTtSo", long: ["key", "output"] },
  uniq: { short: "fsw" }, cut: { short: "dfcb" }, paste: { short: "d" }, od: { short: "ANjt" }, xxd: { short: "lcsgo" }, hexdump: { short: "nsef" }, strings: { short: "nt" },
  base64: { short: "ow" }, diff: { short: "UCxI" }, cmp: { short: "in" }, comm: {}, md5: {}, md5sum: {}, shasum: { short: "a" }, sha256sum: {}, cksum: {}, rev: {}, zcat: {}, source: {}, ".": {},
};
/** Programs whose first operand is a pattern or a program, unless one of `given` supplies it; the rest are read. */
const FILTERS: Record<string, Options & { given: string[]; tree?: true }> = {
  sed: { short: "ef", long: ["expression", "file"], given: ["e", "f", "expression", "file"] },
  awk: { short: "Fvf", long: ["file", "assign"], given: ["f", "file"] },
  jq: { short: "fL", long: ["from-file", "indent"], given: ["f", "from-file"] },
  yq: { given: [] },
  grep: { short: "efABCmdD", long: ["regexp", "file", "max-count", "include", "exclude"], given: ["e", "f", "regexp", "file"] },
  rg: { short: "efgtTABCmMrjE", long: ["regexp", "file", "glob", "type", "max-count"], given: ["e", "f", "regexp", "file", "files"], tree: true },
  ag: { short: "GABCm", given: [], tree: true },
};
/** Programs that change, create or delete every file they are given. */
const WRITERS: Record<string, Options> = {
  rm: {}, unlink: {}, rmdir: {}, trash: {}, shred: { short: "ns" }, touch: { short: "tdrA", long: ["date", "reference"] }, truncate: { short: "sr", long: ["size", "reference"] }, tee: {},
  vi: { short: "cu" }, vim: { short: "cu" }, nvim: { short: "cu" }, nano: {}, ed: {}, gzip: {}, gunzip: {},
};
/** Programs that take sources and then a destination. */
const COPIERS: Record<string, Options> = {
  cp: { short: "tS", long: ["target-directory", "suffix"] }, mv: { short: "tS", long: ["target-directory", "suffix"] }, ln: { short: "tS", long: ["target-directory", "suffix"] },
  install: { short: "mogtSBf", long: ["target-directory", "mode", "owner", "group", "suffix"] }, ditto: {},
  rsync: { short: "efMBT", long: ["exclude", "include", "filter", "files-from", "exclude-from", "include-from", "rsh", "log-file", "link-dest", "compare-dest", "chmod", "max-size", "min-size", "bwlimit", "port", "temp-dir", "backup-dir", "partial-dir", "suffix", "timeout"] },
  scp: { short: "cFiJloPSX" },
};
const TAR: Options = {
  short: "fbCTXKNHVLFIg",
  long: ["file", "directory", "cd", "files-from", "exclude", "exclude-from", "transform", "strip-components", "format", "owner", "group", "mode", "mtime", "options", "use-compress-program", "blocking-factor", "label", "newer"],
};
const CURL: Options = {
  short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
  long: ["form", "data", "data-ascii", "data-binary", "data-urlencode", "json", "upload-file", "config", "output", "header", "request", "url", "user"],
};
const GIT_DIFF: Options = { short: "SGOlL", long: ["output", "date", "format", "contents"] };
/** Options that make git list files without showing what is in them. */
const NAMES_ONLY = ["stat", "name-only", "name-status", "numstat", "shortstat", "dirstat", "summary", "quiet", "no-patch", "s"];
/** Programs that take text where another program takes options. */
const TEXT_ONLY = new Set(["echo", "printf", "git", ""]);
const SAME_AS: Record<string, string> = { egrep: "grep", fgrep: "grep", zgrep: "grep", ack: "ag", gawk: "awk", mawk: "awk", gsed: "sed", batcat: "bat", gcat: "cat", ghead: "head", gtail: "tail", gcp: "cp", gmv: "mv", grm: "rm", gln: "ln", gfind: "find", gtar: "tar", bsdtar: "tar" };

const entry = <T>(table: Record<string, T>, name: string): T | null => (Object.hasOwn(table, name) ? table[name] : null);
/** Wildcards stand for some unknown name. */
const filled = (p: string): string => p.replace(/\[[^\][/]*\]|[*?]+/g, UNKNOWN);

/** `a.{json,yaml}` as the shell expands it. Text with more than six groups, or groups inside groups, stays as written. */
function braces(text: string): string[] {
  let out = [""];
  let rest = text;
  for (let n = 0; ; n++) {
    const m = /^([^{}]*)\{([^{}]*)\}/.exec(rest);
    if (!m) return out.map((x) => x + rest);
    if (n === 6 || out.length > 200) return [text];
    const choices = m[2].includes(",") ? m[2].split(",") : [`{${m[2]}}`];
    out = out.flatMap((x) => choices.map((c) => x + m[1] + c));
    rest = rest.slice(m[0].length);
  }
}

function isFolder(p: string): boolean {
  try {
    return !p.includes(UNKNOWN) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The files one command reads or writes, from its own arguments and redirections. */
export function fileUses(c: ShellCommand): FileUse[] {
  const out: FileUse[] = [];
  const add: Add = (op, w, tree = false, dir = c.dir) => {
    if (!w || !w.text || w.text === "-" || w.text.startsWith("/dev/")) return;
    for (const text of w.brace ? braces(w.text) : [w.text]) {
      const p = wordPath({ ...w, text }, dir).replace(/(?<=.)\/$/, "");
      out.push({ op, tree, path: w.wild ? filled(p) : p, pattern: w.wild ? p : null });
    }
  };
  const all = (op: FileUse["op"], words: readonly Word[], tree = false) => words.forEach((w) => add(op, w, tree));
  for (const r of c.redirects) add(r.write ? "edit" : "read", r.word);
  const name = entry(SAME_AS, c.name) ?? c.name;

  const reader = entry(READERS, name);
  const filter = entry(FILTERS, name);
  const writer = entry(WRITERS, name);
  const copier = entry(COPIERS, name);
  if (reader) {
    const p = parseOptions(c.args, reader);
    all("read", p.rest);
    if (name === "sort") add("edit", valueOf(p, "o", "output"));
  } else if (filter) {
    const p = parseOptions(c.args, filter);
    const inPlace = name === "sed" && hasOption(p, "i", "I", "in-place");
    const operands = p.rest.filter((w) => w.text !== ""); // BSD sed: -i ''
    all(inPlace ? "edit" : "read", hasOption(p, ...filter.given) ? operands : operands.slice(1), !!filter.tree || (name === "grep" && hasOption(p, "r", "R", "recursive")));
    add("read", valueOf(p, "f", "file", "from-file"));
  } else if (writer) {
    all("edit", parseOptions(c.args, writer).rest, name === "rm" || name === "trash");
  } else if (copier) {
    copied(c, name, parseOptions(c.args, copier), add, out);
  } else if (name === "tar") {
    tar(c, add);
  } else if (name === "zip") {
    zip(c.args, add);
  } else if (name === "curl") {
    curl(parseOptions(c.args, CURL), add);
  } else if (name === "dd") {
    for (const w of c.args) if (/^[io]f=/.test(w.text)) add(w.text[0] === "i" ? "read" : "edit", { ...w, text: w.text.slice(3) });
  } else if (name === "perl") {
    const p = parseOptions(c.args, { short: "eEI" });
    if (hasOption(p, "i") && hasOption(p, "e", "E")) all("edit", p.rest);
  } else if (name === "find") {
    if (c.args.some((w) => w.text === "-delete")) all("edit", findRoots(c.args), true);
  } else if (c.git) {
    const { sub } = c.git;
    const p = parseOptions(c.args, { short: "sbB", long: ["source"] });
    if (sub === "rm" || sub === "mv" || sub === "restore" || (sub === "checkout" && !hasOption(p, "b", "B"))) all("edit", p.rest, true);
    else gitReads(c, sub, add);
  }
  if (!filter && !TEXT_ONLY.has(name)) {
    for (let i = 0; i < c.args.length && c.args[i].text !== "--"; i++) {
      const m = /^--env-file(?:-if-exists)?(=|$)/.exec(c.args[i].text);
      if (m) add("read", m[1] ? { ...c.args[i], text: c.args[i].text.slice(m[0].length) } : c.args[++i]);
    }
  }
  return out;
}

type Add = (op: FileUse["op"], w: Word | undefined, tree?: boolean, dir?: string | null) => void;

function tar(c: ShellCommand, add: Add): void {
  let args = c.args;
  if (/^[A-Za-z]+$/.test(args[0]?.text ?? "")) {
    // `tar czf out.tgz dir`: letters without a dash, then their values in the same order.
    let next = 1;
    const options = [...args[0].text].flatMap((l) => [word(`-${l}`), ...(TAR.short!.includes(l) && next < args.length ? [args[next++]] : [])]);
    args = [...options, ...args.slice(next)];
  }
  const p = parseOptions(args, TAR);
  const has = (...names: string[]) => hasOption(p, ...names);
  const archive = valueOf(p, "f", "file");
  const extracts = has("x", "extract", "get");
  const creates = !extracts && has("c", "r", "u", "create", "append", "update", "catenate");
  add(creates || has("delete") ? "edit" : "read", archive);
  for (const [n, v] of p.options) if (v && ["T", "X", "files-from", "exclude-from"].includes(n)) add("read", v);
  if (!creates && (!extracts || has("O", "to-stdout"))) return; // lists or prints what the archive holds
  // -C holds for the operands after it.
  const moves = p.options.filter(([n, v]) => v && (n === "C" || n === "directory" || n === "cd"));
  let dir = c.dir;
  let k = 0;
  const upTo = (operand: number) => {
    for (; k < moves.length && moves[k][2] <= operand; k++) dir = wordDir(moves[k][1]!, dir);
  };
  if (extracts) {
    upTo(p.rest.length);
    add("edit", word(`./${UNKNOWN}`), false, dir);
    if (!has("strip-components", "transform", "s")) for (const w of p.rest) add("edit", w, false, dir);
    return;
  }
  p.rest.forEach((w, i) => {
    upTo(i);
    add("read", w, true, dir);
    if (has("remove-files")) add("edit", w, true, dir);
  });
}

function zip(args: readonly Word[], add: Add): void {
  const operands: Word[] = [];
  let tree = false;
  let moves = false;
  let inList = false; // after -x or -i: names to leave out or to keep, up to the next option
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === "@") inList = false;
    else if (t.length > 1 && t[0] === "-") {
      inList = /^-(?:-exclude|-include|[A-Za-z0-9]*[xi])$/.test(t);
      tree ||= t === "--recurse-paths" || /^-[A-Za-z0-9]*[rR]/.test(t);
      moves ||= t === "--move" || /^-[A-Za-z0-9]*m$/.test(t);
      if (/^-(?:[PbntsO]|tt|ds|-password|-temp-path|-suffixes|-split-size|-output-file|-out)$/.test(t)) i++;
    } else if (!inList) operands.push(args[i]);
  }
  add("edit", operands[0]);
  for (const w of operands.slice(1)) {
    add("read", w, tree);
    if (moves) add("edit", w, tree);
  }
}

function curl(p: Parsed, add: Add): void {
  for (const [n, v] of p.options) {
    if (!v) continue;
    const at = (from: number) => add("read", { ...v, text: v.text.slice(from) });
    if (["T", "upload-file", "K", "config"].includes(n)) add("read", v);
    else if (n === "o" || n === "output") add("edit", v);
    else if (["d", "data", "data-ascii", "data-binary", "json"].includes(n)) {
      if (v.text[0] === "@") at(1);
    } else if (n === "data-urlencode") {
      const m = /^[^=@]*@/.exec(v.text);
      if (m) at(m[0].length);
    } else if (n === "F" || n === "form") {
      const m = /^[^=]*=[@<]([^;]*)/.exec(v.text);
      if (m) for (const text of m[1].split(",")) add("read", { ...v, text: text.replace(/^"(.*)"$/, "$1") });
    }
  }
}

/** Files whose contents a git command shows: `<commit>:<path>`, and the paths given to diff, show, log -p and blame. */
function gitReads(c: ShellCommand, sub: string, add: Add): void {
  const blame = sub === "blame" || sub === "annotate";
  if (!blame && sub !== "show" && sub !== "diff" && sub !== "log" && sub !== "cat-file") return;
  const dashes = c.args.findIndex((w) => w.text === "--");
  const p = parseOptions(dashes < 0 ? c.args : c.args.slice(0, dashes), GIT_DIFF);
  const after = dashes < 0 ? [] : c.args.slice(dashes + 1);
  let top: string | null | undefined;
  const fromTop = (w: Word, text: string) => add("read", { ...w, text, tilde: false }, false, (top ??= topOf(c.dir)));

  if (sub === "cat-file" ? !hasOption(p, "e", "t", "s") : sub === "show" || sub === "diff") {
    for (const w of p.rest) {
      const m = /^([^:]*):(?:[0-3]:)?(?=[^/])([\s\S]+)$/.exec(w.text); // `:/text` looks for a commit message
      if (!m) continue;
      if (/^\.\.?\//.test(m[2])) add("read", { ...w, text: m[2], tilde: false });
      else fromTop(w, m[2]);
    }
  }
  const patch = hasOption(p, "p", "u", "patch", "U", "unified");
  if (sub === "cat-file" || (!patch && (sub === "log" || hasOption(p, ...NAMES_ONLY)))) return;
  if (blame && dashes < 0) add("read", p.rest.at(-1));
  if (sub === "diff" && dashes < 0) {
    // Git takes a name for a file when the file is there. No branch has a part that starts with a dot.
    for (const w of p.rest) if (!w.text.includes(":") && (/(?:^|\/)\./.test(w.text) || fs.existsSync(wordPath(w, c.dir)))) add("read", w, true);
  }
  for (const w of after) {
    const magic = /^:(?:\(([^)]*)\)|([!^/]+):?)/.exec(w.text);
    if (magic && /exclude|[!^]/.test(magic[1] ?? magic[2])) continue;
    const text = w.text.slice(magic?.[0].length ?? 0);
    if (magic && /top|\//.test(magic[1] ?? magic[2])) fromTop(w, text);
    else add("read", { ...w, text, wild: /[*?[]/.test(text) }, true); // git reads wildcards itself
  }
}

/** The folder a git checkout starts in. */
function topOf(dir: string | null): string | null {
  try {
    return dir && (gitPlace(dir)?.root ?? dir);
  } catch {
    return dir;
  }
}

function copied(c: ShellCommand, name: string, p: Parsed, add: Add, out: FileUse[]): void {
  const remote = (w: Word) => (name === "rsync" || name === "scp") && /^[^/]*:/.test(w.text);
  if (name === "install" && hasOption(p, "d", "directory")) return p.rest.forEach((w) => add("edit", w));
  const into = valueOf(p, "t", "target-directory");
  const to = into ?? (p.rest.length > 1 ? p.rest[p.rest.length - 1] : undefined);
  const sources = into || !to ? p.rest : p.rest.slice(0, -1);
  // A symbolic link's text is read from the folder the link is in. A link to a folder gives all that is in it.
  let from = c.dir;
  if (name === "ln" && to && hasOption(p, "s", "symbolic")) {
    const link = wordPath(to, c.dir);
    from = into || to.text.endsWith("/") || isFolder(link) ? link : path.dirname(link);
  }
  for (const w of sources) if (!remote(w)) add(name === "mv" ? "edit" : "read", w, name !== "install", from);
  if (!to || remote(to)) return;
  const before = out.length;
  add("edit", to, name === "rsync" && p.options.some(([n]) => n.startsWith("delete")));
  // Copied into a folder, each file keeps its own name there.
  for (const target of out.slice(before)) {
    if (!into && !to.text.endsWith("/") && sources.length === 1 && !isFolder(target.path)) continue;
    for (const w of sources) for (const text of w.brace ? braces(w.text) : [w.text]) {
      out.push({ op: "edit", tree: false, path: path.join(target.path, filled(path.basename(text))), pattern: null });
    }
  }
}

/** Every folder and file a command line acts on, where its text says which. */
export function shellPlaces(cmd: string, cwd: string | null): { places: string[]; complete: boolean } {
  const { commands, complete } = shellCommands(cmd, cwd);
  const places = new Set<string>();
  for (const c of commands) {
    if (c.dir) places.add(c.dir);
    if (c.git?.gitDir) places.add(c.git.gitDir);
    for (const f of fileUses(c)) if (path.isAbsolute(f.path)) places.add(f.path);
  }
  return { places: [...places], complete };
}
