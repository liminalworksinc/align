// What a shell command line does, as far as its own text says: the commands it runs, the folder each one runs in, and
// the files each one reads or writes. Block rules use it, in the service and in the hook's quick check, so both see the
// same actions. Nothing is run here.
// It follows what is written down: variables, functions and aliases of the same command line, git and shell aliases, the
// text of a script, a make target or a package script, and git hooks. Those files are read within the limits below. Code
// in another language is searched for paths and commands, not parsed (code-text.ts).
// What is only decided while the command runs stays unknown.
//
// commands.ts keeps its own simpler splitting for grouping and test detection, whose results are stored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitPlace, gitPlaceOf, type GitPlace } from "../block-rules.ts";
import { codeActions, type Language } from "./code-text.ts";
import { configFor, inForce, type Config } from "./git-config.ts";
import { makeRecipes, packageScripts, scriptsRunBy } from "./task-files.ts";
import { PS_COPIERS, PS_DELETERS, PS_MOVERS, psWriterName, psWrittenPaths } from "./tree-writers.ts";

/** Stands for text Align cannot know (a variable, a command's output, a wildcard). It never occurs in a real path. */
export const UNKNOWN = "\uE000";
/** `$PWD`, filled in once the command's folder is known. */
const HERE = "\uE001";
/** `$(git branch --show-current)` and its other spellings: the branch that is checked out. */
export const CURRENT = "\uE002";

/** An expansion, until the value is known: QUOTED or BARE, the name, END. DEFAULT stands before the word of `${x:-word}`. */
const QUOTED = "\uE004";
const BARE = "\uE005";
const END = "\uE006";
const DEFAULT = "\uE007";
const EXPANSIONS = /([\uE004\uE005])([^\uE006\uE007]*)(?:\uE007([^\uE006]*))?\uE006/g;
const OWN_MARKS = /[\uE003-\uE007]/g;

/** Nesting of substitutions, subshells and `bash -c` strings that is still read. */
const MAX_DEPTH = 40;
const MAX_LENGTH = 1024 * 1024;
const MAX_COMMANDS = 50_000;
/** No system opens a longer path. */
const MAX_PATH = 4096;
/** Scripts, makefiles and package files read for one command line: how many, how large, and how deep one runs another. */
const MAX_FILES = 160;
const MAX_FILE = 128 * 1024;
const MAX_FILES_TEXT = 256 * 1024;
const MAX_NEST = 8;
/** Values a variable may have (a loop over names, two branches of an `if`), and combinations of them in one command. */
const MAX_VALUES = 100;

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
  /** The elements of `x=(one two)`. */
  list?: Word[];
  /** Its braces stand for more words than are written out, so the text is as typed. */
  many?: true;
  /** The last command of `<(command)`: the word names a file that holds what it prints. */
  shows?: Simple;
}

interface Redirect {
  write: boolean;
  append?: boolean;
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
  /** Where the command is written, when it is not in the command line itself: `./deploy.sh`, `make release`. */
  via?: string;
  /** Files that code given to the command names. */
  uses?: { text: string; edit: boolean; below: boolean }[];
}

export interface ShellReading {
  commands: ShellCommand[];
  /** False when the text is too long or too deeply nested to read to the end. */
  complete: boolean;
  /** Code the line itself gives an interpreter (`python -c`, `node -e`, a heredoc). `text` is null when the line does not hold it. */
  inline: InlineCode[];
}

export interface InlineCode { name: string; language: Language | "shell"; text: string | null }

// ---- Reading --------------------------------------------------------------------------------------------------------

interface Simple {
  words: Word[];
  redirects: Redirect[];
  /** The text it reads on standard input: a heredoc or a here-string. */
  stdin: string | null;
  pipeIn: Simple | null;
  pipeOut: boolean;
  /** The variable of `for x in words`. */
  loop?: string;
  /** Runs only in some cases: inside `if`, a loop or a `case`, or after && or ||. */
  maybe?: boolean;
  /** What it was the last time it was followed: its words with their values, and the folder. */
  shown?: { words: Word[]; stdin: string | null; dir: string | null; redirects: Redirect[] };
}
/** "{" and "}" are kept so that a function's body can be found. `def` stands before it. */
type Node = Simple | "open" | "close" | "{" | "}" | "esac" | { def: string } | { of: Word; loop: boolean } | { branch: Word[] };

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

/** Programs whose output is told from their arguments (Follower.prints). */
const PRINTERS = new Set(["echo", "printf", "which", "command", "type", "pwd", "dirname", "basename", "realpath", "readlink", "find", "gfind", "ls", "git", "grep", "rg", "fd", "head", "tail", "sort", "uniq", "cat", "tr"]);
const PLAIN_EXPANSION = /^\$\{(\w+|[@*])(?:\[(\d+|[@*])\])?(?:(:?[-=])([\w./:@+,~-]*)|(%\/\*|##\*\/))?\}/;

class Reader {
  readonly nodes: Node[] = [];
  complete = true;
  private readonly s: string;
  private readonly depth: number;
  private i = 0;
  private readonly lastArithmeticEnd: number;
  private readonly braces: Braces;
  /** Commands whose output became part of a word, by the number in its expansion. */
  private readonly printed: Simple[];
  private heredocs: { end: string; tabs: boolean; literal: boolean; to: Simple }[] = [];

  constructor(text: string, depth: number, printed: Simple[], braces: Braces = { ends: new Map(), from: 0 }) {
    this.s = text;
    this.printed = printed;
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
    const r = new Reader(text, depth, this.printed, braces)[how]();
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
    let ifs = 0;
    let loops = 0;
    let chained = false; // the command stands after && or ||
    let pattern = false;
    let test = false;
    const finish = (pipe = false, chain = false) => {
      const { words } = cmd;
      let k = 0;
      for (; k < words.length; k++) {
        const t = plain(words[k]);
        if (t === "function" && words[k + 1]) this.nodes.push({ def: words[++k].text });
        else if (t === "for" || t === "select") {
          loops++;
          const name = plain(words[k + 1]);
          if (name && /^[A-Za-z_]\w*$/.test(name)) {
            cmd.loop = name;
            k += 3;
            if (k > words.length) words[(k = words.length)] = { ...word(QUOTED + "@" + END), quoted: true }; // `for x` alone goes through "$@"
          } else k = words.length;
          break;
        } else if (t === "case") {
          k = words.length;
          break;
        } else if (t === null || !KEYWORDS.has(t)) break;
        else if (t === "{" || t === "}") this.nodes.push(t);
        else if (t === "if") ifs++;
        else if (t === "fi") ifs--;
        else if (t === "while" || t === "until") loops++;
        else if (t === "done") loops--;
        else if (t === "esac" && cases) {
          cases--;
          this.nodes.push("esac");
        }
      }
      if (k) cmd.words = words.slice(k);
      cmd.pipeOut = pipe;
      cmd.maybe = chained || ifs > 0 || loops > 0 || cases > 0;
      const some = cmd.words.length > 0 || cmd.redirects.length > 0;
      if (some || cmd.loop) this.nodes.push(cmd);
      cmd = simple(pipe && some ? cmd : null);
      chained = chain;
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
        finish(false, next === "&");
        this.i += next === "&" ? 2 : 1;
      } else if (c === "|") {
        finish(next !== "|", next === "|");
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
          this.i = s.indexOf(")", this.i) + 1; // name() { ...; } defines a function
          if (plain(cmd.words.at(-1)) === "function") cmd.words.pop();
          if (cmd.words.every(isKeyword)) {
            finish();
            this.nodes.push({ def: w.text });
          }
          continue;
        }
        cmd.words.push(w);
        const n = cmd.words.length;
        if (w.quoted || n > 50) continue;
        if (w.text === "[[" || w.text === "]]") test = w.text === "[[" && cmd.words.slice(0, -1).every(isKeyword);
        else if (w.text === "in" && plain(cmd.words[n - 3]) === "case" && cmd.words.slice(0, -3).every(isKeyword)) {
          for (const k of cmd.words.slice(0, -3)) if (k.text === "{" || k.text === "}") this.nodes.push(k.text);
          this.nodes.push({ of: cmd.words[n - 2], loop: loops > 0 || cmd.words.slice(0, -3).some((k) => k.text === "while" || k.text === "until") });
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
    const branch: Word[] = [];
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === ")") {
        this.nodes.push({ branch });
        return void this.i++;
      }
      if (c === "#" && first) while (this.i < s.length && s[this.i] !== "\n") this.i++;
      else if (" \t\r\n|(;&<>".includes(c)) this.i++;
      else {
        if (first && /^esac(?![\w-])/.test(s.slice(this.i, this.i + 5))) return;
        branch.push(this.word(depth));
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
    else cmd.redirects.push({ write: op !== "<", append: op.includes(">>"), word: w });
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
        const last = this.nodes.at(-2);
        if (typeof last === "object" && "words" in last) w.shows = last;
      } else if (c === "(") {
        if (this.i === start || EMPTY_PARENS.test(s.slice(this.i, this.i + 16))) break;
        // a=(one two), or a pattern such as !(a|b)
        this.i++;
        const list: Word[] | undefined = s[this.i - 2] === "=" ? (w.list = []) : undefined;
        w.wild = true;
        w.text += "*";
        if (this.tooDeep(depth + 1)) continue;
        while (this.i < s.length && s[this.i] !== ")") {
          if (" \t\r\n;&|<>(".includes(s[this.i])) this.i++;
          else {
            const element = this.word(depth + 1);
            list?.push(element);
          }
        }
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
    const valueOf = (name: string) => becomes((quoted ? QUOTED : BARE) + name + END);
    /** The output of the commands read since `from`: by the last of them, when Align can tell what that prints. */
    const printed = (from: number) => {
      const c = this.nodes[this.nodes.length - 2];
      if (this.nodes.length - from < 3 || typeof c !== "object" || !("words" in c) || !PRINTERS.has(base(c.words[0]?.text ?? ""))) return becomes(UNKNOWN);
      valueOf(`=${this.printed.push(c) - 1}`);
    };
    const nodes = this.nodes.length;
    if (s[this.i] === "`") {
      let j = this.i + 1;
      while (j < s.length && s[j] !== "`") j += s[j] === "\\" ? 2 : 1;
      const text = s.slice(this.i + 1, j).replace(/\\([`$\\])/g, "$1");
      this.i = j + 1;
      this.inner(text, depth + 1);
      return CURRENT_BRANCH.test(text.slice(0, 200)) ? becomes(CURRENT) : printed(nodes);
    }
    const n = s[this.i + 1] ?? "";
    if (n === "(") {
      this.i++;
      if (s[this.i + 1] === "(" && this.arithmetic(depth)) return becomes(UNKNOWN);
      const from = ++this.i;
      this.nested(depth);
      return this.i - from < 200 && CURRENT_BRANCH.test(s.slice(from, this.i - 1)) ? becomes(CURRENT) : printed(nodes);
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
      return v === "HOME" ? becomes(os.homedir()) : v === "PWD" ? becomes(HERE) : valueOf(v);
    }
    if (n === "{") {
      const m = PLAIN_EXPANSION.exec(s.slice(this.i, this.i + 300));
      if (m) {
        this.i += m[0].length;
        const name = m[2] === "@" || m[2] === "*" ? `${m[1]}[@]` : m[2] === undefined ? m[1] : m[2] === "0" ? `${m[1]}[0]` : "?";
        return valueOf(name + (m[5] ?? "") + (m[3] ? DEFAULT + m[4] : ""));
      }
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
  busybox: {},
  toybox: {},
  taskset: { skip: 1 },
  flock: { short: "wE", long: ["timeout", "conflict-exit-code"], skip: 1 },
  script: { short: "cEIOBmoTt", long: ["command"], skip: 1 },
  npx: { short: "pcw", long: ["package", "call", "workspace"] }, bunx: NONE, pnpx: NONE, uvx: { long: ["from", "with", "python"] },
  "cross-env": NONE, "ssh-agent": { short: "aEOPt" }, direnv: { skip: 2 }, screen: { short: "ceghpStT" },
  command: NONE, builtin: NONE, nohup: NONE, setsid: NONE, noglob: NONE, nocorrect: NONE, chronic: NONE, unbuffer: NONE, arch: NONE,
};
const TMUX: Options = { short: "LSfTcenstxyFlpNwh" };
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

/** What a variable may hold: one value, or several when it depends on how the command runs. `list` for an array. */
interface Value {
  values: string[];
  list?: string[];
  /** Holds file patterns, as in `for f in *.json`. */
  wild?: boolean;
}

class Vars {
  private readonly own = new Map<string, Value>();
  private readonly outer: Vars | null;
  constructor(outer: Vars | null = null) {
    this.outer = outer;
  }
  get(name: string): Value | null {
    for (let v: Vars | null = this; v; v = v.outer) {
      const value = v.own.get(name);
      if (value) return value;
    }
    return null;
  }
  set(name: string, value: Value): void {
    this.own.set(name, value);
  }
}

/** A function's body: a part of the text it was read from. */
interface Body {
  name: string;
  nodes: readonly Node[];
  from: number;
  to: number;
  called: boolean;
}

interface State {
  dir: string | null;
  previous: string | null;
  stack: (string | null)[];
  vars: Vars;
  /** "$1", "$2" and so on; null when Align does not know them. */
  args: string[] | null;
  /** The script being read, as it was named: "$0". */
  file: string | null;
  /** The file `source` is reading: "${BASH_SOURCE[0]}". Null when it is the script itself. */
  sourced: string | null;
  functions: Map<string, Body>;
  aliases: Map<string, string> | null;
  /** The command line itself, where the person's own shell aliases apply. */
  typed: boolean;
}

/** One command with its expansions filled in. */
interface Shown {
  words: Word[];
  redirects: Redirect[];
  stdin: string | null;
}

const unknown = (): Value => ({ values: [UNKNOWN] });
const NO_WORDS: readonly Word[] = [];
/** Programs that pass on text from their files or their input. What a shell reads from them counts as script text. */
const FEEDS = new Set(["cat", "tac", "head", "tail", "sort", "uniq", "cut", "nl", "base64", "sed", "awk", "grep", "tr", "envsubst", "tee"]);
const MAX_STAGES = 20;
/** Words one brace list may make, and the letters in all of them. */
const MAX_BRACES = 200;
const MAX_BRACE_TEXT = 100_000;
/** GNU tools under the names Homebrew gives them: genv, gnohup. */
const plainName = (name: string): string => (name[0] === "g" && (Object.hasOwn(WRAPPERS, name.slice(1)) || name === "gmake") ? name.slice(1) : name);
const DECLARES = new Set(["export", "declare", "typeset", "local", "readonly"]);
/** Variables whose value is a command that git runs. */
const RUN_BY_GIT = new Set(["GIT_SSH_COMMAND", "GIT_SSH", "GIT_PAGER", "PAGER", "GIT_EDITOR", "EDITOR", "VISUAL", "GIT_SEQUENCE_EDITOR", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS"]);
const SETTINGS_GIT_RUNS = /^(?:core\.(?:sshcommand|pager|editor|fsmonitor|gitproxy|askpass)|sequence\.editor|diff\.external|credential\.(?:.*\.)?helper|gpg\.(?:.*\.)?program|.+\.(?:clean|smudge|process|textconv|cmd|command|driver))$/i;
/** Git's own commands. An alias cannot take their names, so no config file is read for them. */
const GIT_COMMANDS = new Set(("add am annotate apply archive bisect blame branch bundle cat-file check-ignore checkout cherry cherry-pick clean clone commit commit-tree config count-objects describe diff diff-files diff-index diff-tree " +
  "fetch filter-branch for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree maintenance merge merge-base mergetool mv name-rev notes pull push range-diff read-tree rebase reflog remote repack replace " +
  "rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-ref sparse-checkout stash status submodule subtree switch symbolic-ref tag update-index update-ref var version whatchanged worktree write-tree").split(" "));
/** The hooks a git command runs. */
const GIT_HOOKS: Record<string, string[]> = {
  commit: ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"], merge: ["pre-merge-commit", "commit-msg", "post-merge"], pull: ["pre-merge-commit", "post-merge", "pre-rebase"], push: ["pre-push"],
  checkout: ["post-checkout"], switch: ["post-checkout"], rebase: ["pre-rebase", "post-checkout", "post-rewrite"], "cherry-pick": ["pre-commit", "post-commit"],
};
/** Left out by --no-verify. */
const CHECKING_HOOKS = new Set(["pre-commit", "commit-msg", "pre-push", "pre-merge-commit"]);
const MAKE: Options = { short: "CfIloW", long: ["directory", "file", "makefile", "include-dir", "load-average", "old-file", "what-if", "eval"] };
const PACKAGE: Options = { short: "CwF", long: ["prefix", "cwd", "dir", "workspace", "filter"] };
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** `uv run x`: the words after the first run as a command. */
const RUNNERS: Record<string, string[]> = {
  uv: ["run"], poetry: ["run"], pipenv: ["run"], pdm: ["run"], rye: ["run"], hatch: ["run"], pixi: ["run"], bundle: ["exec"], npm: ["exec", "x"], pnpm: ["exec", "dlx"], yarn: ["exec", "dlx"], bun: ["x"],
};
const RUNNER: Options = { short: "npC", long: ["with", "python", "project", "directory", "package", "group", "extra", "env-file", "prefix", "workspace"] };

interface Interpreter {
  name: RegExp;
  language: Language;
  /** The option whose value is code. The first group holds code written in the same word. */
  code: RegExp;
  /** Options with a separate value that is no code. */
  values: RegExp;
}
const INTERPRETERS: Interpreter[] = [
  { name: /^(?:python|pypy)[\d.]*$/, language: "python", code: /^-[bBdEiIOqsSuvx]*c([\s\S]*)$/, values: /^-[WX]$/ },
  { name: /^(?:node|nodejs|bun|deno|tsx|ts-node)$/, language: "node", code: /^(?:-e|-p|-pe|--eval|--print)(?:=([\s\S]*))?$/, values: /^(?:-r|-C|--require|--import|--loader|--experimental-loader|--conditions)$/ },
  { name: /^perl[\d.]*$/, language: "perl", code: /^-(?![MmI])\w*[eE]()$/, values: /^-I$/ },
  { name: /^ruby[\d.]*$/, language: "ruby", code: /^-(?![rI])\w*e()$/, values: /^-[rIC]$/ },
  { name: /^php[\d.]*$/, language: "php", code: /^(?:-r|--run)()$/, values: /^-[dc]$/ },
  { name: /^(?:lua[\d.]*|luajit|Rscript|julia|elixir|osascript)$/, language: "other", code: /^-[eE]()$/, values: /^-l$/ },
];
const interpreters = new Map<string, Interpreter | null>();
function interpreterFor(name: string): Interpreter | null {
  let found = interpreters.get(name);
  if (found === undefined) {
    if (interpreters.size > 1000) interpreters.clear();
    interpreters.set(name, (found = INTERPRETERS.find((i) => i.name.test(name)) ?? null));
  }
  return found;
}
/** Folders whose programs are installed ones, not the project's scripts. */
const INSTALLED = /^\/(?:usr|bin|sbin|opt\/homebrew|nix)\/|\/(?:node_modules|\.?venv)\//;
const SHELL_FILES = [".zshenv", ".zprofile", ".zshrc", ".zsh_aliases", ".profile", ".bash_profile", ".bashrc", ".bash_aliases", ".aliases"];

const knownAliases = new Map<string, { mtimeMs: number; size: number; text: string }>();
/** The aliases a person's shell files define, by one pattern. The files are not run. */
function shellAliases(): Map<string, string> {
  const found = new Map<string, string>();
  const read = (file: string): string => {
    try {
      const { mtimeMs, size } = fs.statSync(file);
      const known = knownAliases.get(file);
      if (known?.mtimeMs === mtimeMs && known.size === size) return known.text;
      const text = size > MAX_FILE ? "" : fs.readFileSync(file, "utf8").replace(OWN_MARKS, "?");
      if (knownAliases.size > 100) knownAliases.clear();
      knownAliases.set(file, { mtimeMs, size, text });
      return text;
    } catch {
      return "";
    }
  };
  const home = os.homedir();
  const add = (text: string) => {
    for (const m of text.matchAll(/^[ \t]*alias[ \t]+(?:-g[ \t]+)?([\w.:@+-]{1,60})=(?:'([^'\n]*)'|"((?:[^"\\\n]|\\.)*)"|([^\s'"]+))/gm)) found.set(m[1], m[2] ?? m[3]?.replace(/\\(.)/g, "$1") ?? m[4]);
  };
  for (const name of SHELL_FILES) {
    const text = read(path.join(home, name));
    // Oh My Zsh's git plugin gives `gp` and its relatives.
    if (/^[ \t]*plugins=\([^)#]*\bgit\b/m.test(text)) add(read(path.join(home, ".oh-my-zsh", "plugins", "git", "git.plugin.zsh")));
    if (text.includes("alias")) add(text);
  }
  return found;
}

class Follower {
  readonly commands: ShellCommand[] = [];
  readonly inline: InlineCode[] = [];
  complete = true;
  /** Whether files may be read. */
  private readonly disk: boolean;
  private steps = 0;
  private filled = 0;
  private readonly printed: Simple[] = [];
  /** Text this command line has put into files so far, by path. */
  private readonly written = new Map<string, string>();
  private readonly read = new Map<string, string | null>();
  /** Text close to what a filter such as `sed` has put into files. Only for running them. */
  private readonly nearly = new Map<string, string>();
  private followedText = 0;
  private fedText = 0;
  private readonly active = new Set<string>();
  private readonly typedFunctions: Body[] = [];
  private nest = 0;
  private via: string | undefined;
  /** Set by `git config` earlier in the command line. */
  private readonly gitSettings = new Map<string, string>();
  private readonly places = new Map<string, { place: GitPlace | null; hooks?: string }>();
  private readonly gitFiles = new Map<string, Config>();
  private personal: Map<string, string> | null = null;

  constructor(disk: boolean) {
    this.disk = disk;
  }

  start(cmd: string, cwd: string | null): void {
    const state: State = { dir: cwd, previous: null, stack: [], vars: new Vars(), args: null, file: null, sourced: null, functions: new Map(), aliases: null, typed: true };
    this.text(cmd.replace(OWN_MARKS, "?"), state, 0);
    // Some apps keep one shell open, so a function defined here can be called by a later command.
    for (const f of this.typedFunctions) if (!f.called) this.call(f, null, { ...state, dir: cwd }, 0);
  }

  private text(text: string, state: State, depth: number): void {
    if (depth > MAX_DEPTH) {
      this.complete = false;
      return;
    }
    const r = new Reader(text, depth, this.printed).read();
    this.complete &&= r.complete;
    this.walk(r.nodes, 0, r.nodes.length, state, depth);
  }

  private walk(nodes: readonly Node[], from: number, to: number, state: State, depth: number): void {
    let now = state;
    const outer: State[] = [];
    const cases: { left: string[] | null }[] = [];
    for (let i = from; i < to; i++) {
      const n = nodes[i];
      if (n === "open") {
        outer.push(now);
        now = { ...now, stack: [...now.stack], vars: new Vars(now.vars) };
      } else if (n === "close") now = outer.pop() ?? now;
      else if (n === "{" || n === "}") continue;
      else if (n === "esac") cases.pop();
      else if ("def" in n) {
        const end = bodyEnd(nodes, i + 1, to);
        const body = { name: n.def, nodes, from: i + 1, to: end, called: false };
        now.functions.set(n.def, body);
        if (now.typed && !this.nest) this.typedFunctions.push(body);
        i = end - 1;
      } else if ("of" in n) cases.push({ left: this.caseValues(n.of, n.loop, now) });
      else if ("branch" in n) {
        const c = cases.at(-1);
        if (c?.left && !takes(c as { left: string[] }, n.branch)) i = branchEnd(nodes, i + 1, to) - 1;
      } else this.simple(n, n.pipeIn || n.pipeOut ? { ...now, stack: [...now.stack] } : now, depth);
    }
  }

  private simple(n: Simple, state: State, depth: number): void {
    const all = this.variants(n, state);
    if (n.loop) {
      let wild = false;
      const values = new Set<string>();
      for (const { words } of all) for (const w of words) for (const text of w.brace ? braces(w.text) : [w.text]) {
        wild ||= w.wild;
        values.add(settled({ ...w, text }, state.dir));
      }
      if (values.size) state.vars.set(n.loop, values.size > MAX_VALUES ? unknown() : { values: [...values], wild });
      return;
    }
    if (all.length > 1 && /^(?:cd|pushd|popd|chdir)$/.test(all[0].words[0]?.text ?? "")) {
      state.previous = state.dir;
      state.dir = null;
      return;
    }
    for (let i = 0; i < all.length; i++) {
      // Most commands hold no variable and are used as they are: a long line has tens of thousands.
      const from: Simple = all[i] === n ? n : { ...n, ...all[i], maybe: n.maybe || i > 0 };
      n.shown = { words: from.words, stdin: from.stdin, dir: state.dir, redirects: from.redirects };
      from.shown = n.shown;
      this.noteWritten(from, state.dir);
      this.run(from, from.words, state, depth, n.words);
    }
  }

  // ---- Values

  /** The command once for each combination of values its variables may have. */
  private variants(n: Simple, state: State): Shown[] {
    const held = (t: string | null): t is string => t !== null && t.includes(END);
    const given = n.words.some((w) => w.brace) ? this.unfolded(n.words) : n.words;
    if (!held(n.stdin) && !given.some((w) => held(w.text) || w.list) && !n.redirects.some((r) => held(r.word.text))) return given === n.words ? [n] : [{ words: given, redirects: n.redirects, stdin: n.stdin }];
    const found = new Map<string, Value | null>();
    const many: string[] = [];
    let count = 1;
    let size = 0;
    const look = (text: string) => {
      size += text.length;
      for (const [, , name, or] of text.matchAll(EXPANSIONS)) {
        const key = or === undefined ? name : name + DEFAULT + or;
        if (found.has(key)) continue;
        let v = this.filled > MAX_FILLED ? null : this.lookup(name, or, state);
        if (v && !v.list && v.values.length > 1) {
          if (count * v.values.length > MAX_VALUES) v = null;
          else {
            count *= v.values.length;
            many.push(key);
          }
        }
        found.set(key, v);
      }
    };
    for (const w of given) {
      look(w.text);
      w.list?.forEach((e) => look(e.text));
    }
    for (const r of n.redirects) look(r.word.text);
    if (held(n.stdin)) look(n.stdin);
    if (count > 1 && (this.filled += size * count) > MAX_FILLED) {
      for (const key of many.splice(0)) found.set(key, null);
      count = 1;
    }
    const out: Shown[] = [];
    for (let c = 0; c < count; c++) {
      const chosen = new Map<string, string>();
      let rest = c;
      for (const key of many) {
        const { values } = found.get(key)!;
        chosen.set(key, values[rest % values.length]);
        rest = Math.floor(rest / values.length);
      }
      const fill = (w: Word, whole: boolean) => this.fill(w, found, chosen, whole);
      const words: Word[] = [];
      let sets = true; // still in the assignments a command starts with
      for (const w of given) {
        const assigns = ASSIGN.test(w.text);
        sets &&= assigns;
        if (assigns && (sets || DECLARES.has(words[0]?.text))) words.push({ ...fill(w, true)[0], list: w.list?.flatMap((e) => fill(e, false)) });
        else for (const filled of fill(w, false)) words.push(filled);
      }
      out.push({
        words,
        redirects: n.redirects.map((r) => ({ ...r, word: fill(r.word, true)[0] })),
        stdin: held(n.stdin) ? fill({ ...word(n.stdin), quoted: true }, true)[0].text : n.stdin,
      });
    }
    return out;
  }

  /** The words with `{git,push}` written out, as the shell does before anything else. */
  private unfolded(words: readonly Word[]): Word[] {
    const out: Word[] = [];
    for (const w of words) {
      if (!w.brace || (ASSIGN.test(w.text) && out.every((o) => ASSIGN.test(o.text)))) {
        out.push(w);
        continue;
      }
      const all = this.filled > MAX_FILLED ? null : unbraced(w.text);
      if (all?.length === 1 && all[0] === w.text) out.push(w);
      else if (!all) out.push({ ...w, many: true });
      else for (const text of all) {
        this.filled += text.length + 8;
        if (text || w.quoted) out.push({ ...w, text, brace: false });
      }
    }
    return out;
  }

  /** A word with its expansions filled in. Without quotes one word can become several, or none. */
  private fill(w: Word, found: ReadonlyMap<string, Value | null>, chosen: ReadonlyMap<string, string>, whole: boolean): Word[] {
    if (!w.text.includes(END)) return [w];
    let now: Word = { ...w, text: "" };
    const out = [now];
    const next = () => out.push((now = { ...w, text: "", tilde: false }));
    let at = 0;
    for (const m of w.text.matchAll(EXPANSIONS)) {
      now.text += w.text.slice(at, m.index);
      at = m.index + m[0].length;
      const key = m[3] === undefined ? m[2] : m[2] + DEFAULT + m[3];
      const quoted = whole || m[1] === QUOTED;
      const v = this.filled > MAX_FILLED ? null : (found.get(key) ?? null);
      if (v?.list && !whole) {
        this.filled += v.list.reduce((n, e) => n + e.length + 8, 0);
        v.list.forEach((e, i) => {
          if (i) next();
          now.text += e;
          if (!quoted) now.wild ||= /[*?[]/.test(e);
        });
        if (!v.list.length && now.text === "") now.quoted = false;
        continue;
      }
      const value = v ? (chosen.get(key) ?? v.values[0]) : UNKNOWN;
      this.filled += value.length;
      now.wild ||= !!v?.wild;
      if (quoted) {
        now.text += value;
        continue;
      }
      value.split(/[ \t\n]+/).forEach((part, i) => {
        if (i) next();
        now.text += part;
        if (/[*?[]/.test(part)) now.wild = true;
        if (part.includes(UNKNOWN)) now.splits = true;
      });
    }
    now.text += w.text.slice(at);
    return whole ? out : out.filter((x) => x.text || x.quoted);
  }

  private lookup(name: string, or: string | undefined, state: State): Value | null {
    const cut = /%\/\*$|##\*\/$/.exec(name)?.[0];
    const given = cut ? name.slice(0, -cut.length) : name;
    const own = given.replace(/\[[0@]\]$/, "");
    const one = (text: string | null | undefined): Value | null => (text == null ? null : { values: [text] });
    let v: Value | null;
    if (given[0] === "=") v = one(this.printed[Number(given.slice(1))] && this.prints(this.printed[Number(given.slice(1))])?.join("\n"));
    else if (given === "0") v = one(state.file);
    else if (own === "BASH_SOURCE") v = one(state.sourced ?? state.file);
    else if (/^\d+$/.test(given)) v = state.args && one(state.args[Number(given) - 1] ?? "");
    else if (given === "@" || given === "*") v = state.args && { values: [state.args.join(" ")], list: state.args };
    else if (given === "#") v = state.args && one(String(state.args.length));
    else if (own === "OLDPWD") v = one(state.previous);
    else if (own === "IFS") v = state.vars.get(own) ?? one(" ");
    else {
      v = state.vars.get(own);
      if (v?.list && !given.endsWith("[@]")) v = one(v.list[0] ?? "");
    }
    if (v && cut) v = { values: v.values.map((t) => (cut[0] === "%" ? (t.includes("/") ? t.slice(0, t.lastIndexOf("/")) : t) : base(t))), wild: v.wild };
    if (or === undefined) return v;
    if (!v || v.values.includes(UNKNOWN)) return { values: [...new Set([...(v?.values ?? []), or, UNKNOWN])] };
    return v.values.length === 1 && v.values[0] === "" ? { values: [or] } : v;
  }

  private assign(state: State, w: Word, maybe: boolean): void {
    const m = /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+)?=/.exec(w.text);
    if (!m) return;
    const [all, name, index, more] = m;
    const old = state.vars.get(name);
    let value: Value;
    if (index) value = unknown();
    else if (w.list) value = { values: [w.list[0]?.text ?? ""], list: [...(more ? (old?.list ?? []) : []), ...w.list.map((e) => settled(e, state.dir))] };
    else {
      const text = settled({ ...w, text: w.text.slice(all.length), tilde: w.text[all.length] === "~" }, state.dir);
      value = { values: more ? (old?.values ?? [UNKNOWN]).map((o) => o + text) : [text] };
    }
    if (maybe && old) value = old.list || value.list ? unknown() : { values: [...new Set([...old.values, ...value.values])], wild: old.wild };
    state.vars.set(name, value.values.length > MAX_VALUES || value.values.some((v) => v.length > MAX_FILE) ? unknown() : value);
  }

  /** The values a `case` looks at, or null when Align does not know them. */
  private caseValues(w: Word, loop: boolean, state: State): string[] | null {
    // while [ $# -gt 0 ]; do case "$1" in ... shift: each argument in turn.
    if (loop && /^[\uE004\uE005]1\uE006$/.test(w.text)) return state.args && !state.args.some((a) => a.includes(UNKNOWN)) ? [...state.args] : null;
    const values = this.variants({ ...simple(), words: [{ ...w, quoted: true }] }, state).map((v) => v.words.map((x) => x.text).join(" "));
    return values.some((v) => /[\uE000-\uE002]/.test(v)) ? null : values;
  }

  // ---- Files

  private content(file: string): string | null {
    const own = this.written.get(file);
    if (own !== undefined) return own;
    const known = this.read.get(file);
    if (known !== undefined) return known;
    if (!this.disk || file.length > MAX_PATH || /[\0\uE000-\uE002]/.test(file) || this.read.size >= MAX_FILES) return null;
    let text: string | null = null;
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size <= MAX_FILE) text = fs.readFileSync(file, "utf8").replace(OWN_MARKS, "?");
      if (text?.includes("\0")) text = null;
    } catch {
      /* not there, or not readable: what it would do is unknown */
    }
    this.read.set(file, text);
    return text;
  }

  private noteWritten(c: Simple, dir: string | null): void {
    const name = c.words[0]?.text ?? "";
    if (name === "cp" || name === "mv" || name === "ln") {
      // The copy may be the script a later command runs.
      const files = c.words.slice(1).filter((w) => w.text[0] !== "-");
      if (files.length !== 2 || files.some((w) => w.wild || w.brace)) return;
      const [source, to] = files.map((w) => wordPath(w, dir));
      const known = this.content(source);
      if (known === null) return;
      this.written.set(to, known);
      this.written.set(path.join(to, path.basename(source)), known);
      return;
    }
    const tee = name.endsWith("tee") && base(name) === "tee";
    if (!tee && !c.redirects.some((r) => r.write)) return;
    const copied = tee ? undefined : fileShown(c);
    const text = tee ? (c.stdin ?? (c.pipeIn && output(c.pipeIn))) : copied ? this.content(wordPath(copied, dir)) : output(c);
    const near = text === null ? (this.fed(c, dir)?.text ?? null) : null;
    const put = (w: Word, append: boolean) => {
      const file = wordPath(w, dir);
      if (near === null) this.nearly.delete(file);
      else this.nearly.set(file, near);
      if (text === null) this.written.delete(file);
      else this.written.set(file, append ? `${this.content(file) ?? ""}\n${text}` : text);
    };
    for (const r of c.redirects) if (r.write && !r.word.text.startsWith("/dev/")) put(r.word, !!r.append);
    if (tee) for (const w of c.words.slice(1)) if (w.text[0] !== "-") put(w, c.words.some((o) => o.text === "-a"));
  }

  /**
   * Text that a pipe ending in `last` prints, and the files it comes from. A filter such as `sed` changes the text it passes
   * on. That is not worked out: all of the file counts.
   */
  private fed(last: Simple, dir: string | null): { text: string; names: string[] } | null {
    const parts: string[] = [];
    const names: string[] = [];
    let encoded = false;
    const take = (text: string | null) => {
      if (text === null) return;
      if (encoded) {
        if ((this.fedText += text.length) > MAX_FILES_TEXT) return;
        text = Buffer.from(text, "base64").toString("utf8").replace(OWN_MARKS, "?");
        if (text.includes("\0")) return;
      }
      parts.push(text);
    };
    let c: Simple | null = last;
    for (let n = 0; c && n < MAX_STAGES; n++, c = c.pipeIn) {
      const { stdin, redirects } = c.shown ?? c;
      const at = c.shown?.dir ?? dir;
      let words = (c.shown ?? c).words;
      let name = "";
      for (let k = 0; words.length && k < 5; k++) {
        name = plainName(base(words[0].text));
        if (!Object.hasOwn(WRAPPERS, name) || name === "xargs") break;
        words = parseOptions(words.slice(1), WRAPPERS[name], true).rest.slice(WRAPPERS[name].skip ?? 0);
      }
      name = entry(SAME_AS, name) ?? name;
      if (name === "echo" || name === "printf") take(output(c));
      if (!FEEDS.has(name)) break;
      const args = words.slice(1);
      const filter = entry(FILTERS, name);
      const p = parseOptions(args, filter ?? entry(READERS, name) ?? NONE);
      if (name === "base64" && hasOption(p, "d", "D", "decode")) encoded = true;
      const files = name === "tr" || name === "tee" || name === "envsubst" ? [] : !filter || hasOption(p, ...filter.given) ? p.rest : p.rest.slice(1);
      const input = redirects.findLast((r) => !r.write)?.word;
      const own = files.filter((w) => w.text !== "-" && w.text !== "/dev/stdin");
      for (const w of own.length || !input ? own.slice(0, MAX_FILES) : [input]) {
        if (w.shows) {
          take(this.prints(w.shows)?.join("\n") ?? null);
          continue;
        }
        for (const file of this.filesNamed(w, at)) {
          const text = this.content(file);
          if (text !== null) names.push(w.wild ? file : w.text);
          take(text);
        }
      }
      if (own.length === files.length && (own.length || input)) break; // it does not read what is piped to it
      if (stdin !== null) {
        take(stdin);
        break;
      }
    }
    if (!parts.length || (parts.length > 1 && (this.fedText += parts.reduce((n, t) => n + t.length, 0)) > MAX_FILES_TEXT)) return null;
    return { text: parts.join("\n"), names: [...new Set(names)] };
  }

  /** The files a word names: one, or those a pattern in its last part finds. */
  private filesNamed(w: Word, dir: string | null): string[] {
    if (!w.text || w.brace) return [];
    const all = wordPath(w, dir);
    if (!w.wild) return [all];
    if (!this.disk || /[*?[].*\//.test(w.text)) return [];
    const pattern = path.basename(all).replace(/\[[^\]]*\]/g, "?");
    return entries(path.dirname(all)).filter((name) => matchesPattern(name, pattern)).map((name) => path.join(path.dirname(all), name));
  }

  /** Read what another text makes this command line do. `label` says where it is written. */
  private followed(key: string, label: string, size: number, read: () => void): void {
    if (this.nest >= MAX_NEST || this.active.has(key) || (this.followedText += size + 100) > MAX_FILES_TEXT) return;
    const { via, complete } = this;
    this.active.add(key);
    this.nest++;
    this.via = via ? `${via}, ${label}` : label;
    read();
    this.via = via;
    this.nest--;
    this.active.delete(key);
    this.complete = complete; // a script that is hard to read is no reason to refuse it
  }

  /** The script `w` names. `shell`: a shell was told to read it, whatever its first line says. */
  private script(w: Word, state: State, depth: number, shell: boolean): void {
    if (w.shows) {
      const text = this.fed(w.shows, state.dir)?.text ?? this.prints(w.shows)?.join("\n");
      if (text) this.followed("<(", "<(...)", text.length, () => this.text(text, state, depth + 1));
      else this.note(null, "shell", "a shell");
      return;
    }
    if (w.wild) {
      // bash ./*.sh, or the same through a loop
      for (const file of this.filesNamed(w, state.dir)) this.script(word(file), state, depth, shell);
      return;
    }
    if (!w.text) return;
    const file = wordPath(w, state.dir);
    const text = this.nearly.get(file) ?? this.content(file);
    if (text === null) return;
    const [, first, second] = /^#!\s*(\S+)(?:[ \t]+(?:-S[ \t]+)?([^\s-]\S*))?/.exec(text.slice(0, 300)) ?? [];
    const program = first && base(first) === "env" ? second : first && base(first);
    const inner = { ...state, file: w.text, sourced: null };
    if (shell || !program || SHELLS.has(program)) this.followed(file, w.text, text.length, () => this.text(text, inner, depth + 1));
    else {
      const language = interpreterFor(program)?.language;
      if (language) this.code(text, language, w.text, inner, depth, null);
    }
  }

  /** Code in another language: the commands it runs are followed, and the files it names are kept with one command. */
  private code(text: string, language: Language, label: string, state: State, depth: number, args: readonly Word[] | null): void {
    if (text.length > MAX_FILE) return;
    this.followed(`code ${label} ${text.length}`, label, text.length, () => {
      const { files, commands, edits } = codeActions(text, language, args !== null);
      const uses = [...files, ...(args ?? []).filter((w) => w.text && w.text[0] !== "-").slice(0, 100).map((w) => ({ text: w.text, edit: edits, below: false }))];
      if (uses.length) this.add({ name: language, args: [], dir: state.dir, redirects: [], uses });
      for (const c of commands) this.text(c, this.child(state, state.dir, { args: null }), depth + 1);
    });
  }

  private add(c: ShellCommand): void {
    if (this.via) c.via = this.via;
    this.commands.push(c);
  }

  /** Another shell started from `state`: the variables go with it, a folder change does not come back. */
  private child(state: State, dir: string | null, over: Partial<State> = {}): State {
    return { ...state, dir, previous: null, stack: [], vars: new Vars(state.vars), args: [], aliases: null, typed: false, ...over };
  }

  // ---- Commands

  private run(from: Simple, given: Word[], state: State, depth: number, raw: readonly Word[] = given): void {
    if (++this.steps > MAX_COMMANDS || depth > MAX_DEPTH) {
      this.complete = false;
      return;
    }
    let words = given;
    let gitDir: Word | undefined;
    let dir = state.dir;
    let vars = state.vars;
    const { redirects } = from;
    for (;;) {
      let k = 0;
      while (k < words.length && ASSIGN.test(words[k].text)) k++;
      const sets = k ? words.slice(0, k) : NO_WORDS;
      if (k) words = words.slice(k);
      if (!words.length) {
        for (const w of sets) this.assign(state, w, !!from.maybe);
        return this.add({ name: "", args: [], dir, redirects });
      }
      if (sets.length) {
        vars = new Vars(vars);
        for (const w of sets) {
          this.assign({ ...state, vars }, w, false);
          if (w.text.startsWith("GIT_DIR=")) gitDir = { ...w, text: w.text.slice(8) };
        }
      }
      const inner = (at: string | null = dir, over: Partial<State> = {}) => this.child(vars === state.vars ? state : { ...state, vars }, at, over);
      const typed = words[0].text;
      const args = words.slice(1);

      const alias = words[0].quoted ? undefined : (state.aliases?.get(typed) ?? (state.typed ? this.personalAlias(typed) : undefined));
      if (alias !== undefined && !this.active.has(`alias ${typed}`)) {
        const text = `${alias} ${args.map(again).join(" ")}`;
        this.add({ name: "", args: [], dir, redirects });
        return this.followed(`alias ${typed}`, `the alias ${typed}`, text.length, () => this.text(text, state, depth + 1));
      }
      const called = state.functions.size ? this.functionsNamed(typed, state) : [];
      if (called.length) {
        this.add({ name: "", args: [], dir, redirects });
        for (const f of called) this.call(f, args.map((w) => settled(w, dir)), vars === state.vars ? state : { ...state, vars }, depth);
        return;
      }

      if (words[0].many) return this.git(from, [word("push"), { ...word(UNKNOWN), splits: true }], dir, gitDir, [], depth, inner); // too many to look through
      const name = plainName(base(typed));
      if (RUN_AFTER_DASHES.has(name) && args.some((w) => w.text === "--")) {
        const at = args.findIndex((w) => w.text === "--");
        this.add({ name, args: args.slice(0, at), dir, redirects: [] });
        words = args.slice(at + 1);
        continue;
      }
      if (Object.hasOwn(RUNNERS, name) && RUNNERS[name].includes(args[0]?.text)) {
        this.add({ name, args, dir, redirects: [] });
        words = parseOptions(args.slice(1), RUNNER, true).rest;
        if (!words.length) return;
        continue;
      }
      if (SHELLS.has(name) || name === "su") {
        this.add({ name, args, dir, redirects });
        const given = shellScript(name, args, from, () => (from.pipeIn ? this.fed(from.pipeIn, dir) : null));
        if (!given) {
          // `curl URL | bash`: a script nobody has read. `bash -n` only checks one.
          if (from.pipeIn && name !== "su" && !args.some((a) => /^-[a-z]*n[a-z]*$|^--(?:version|help)$/.test(a.text))) this.note(null, "shell", name);
          return;
        }
        const child = inner(dir, { args: given.args });
        if (given.file) return this.script(given.file, child, depth, true);
        const read = () => this.text(given.text, child, depth + 1);
        return given.names?.length ? this.followed(`pipe ${given.names}`, given.names.join(", "), given.text.length, read) : read();
      }
      if (name === "eval") return this.text(joined(args), vars === state.vars ? state : { ...state, vars }, depth + 1);
      if (name === "trap" || name === "parallel") {
        this.add({ name, args, dir, redirects });
        // `trap '...' EXIT`: one operand alone is a signal to reset.
        const { options, rest } = parseOptions(args, NONE, true);
        const texts = name === "parallel" ? this.parallel(args, from, dir) : rest.length > 1 && !options.length ? [rest[0].text] : [];
        for (const text of texts) this.text(text, inner(), depth + 1);
        return;
      }
      if (name === "watch") {
        const p = parseOptions(args, WATCH, true);
        if (!hasOption(p, "x", "exec")) {
          this.add({ name, args, dir, redirects });
          return this.text(joined(p.rest), inner(), depth + 1);
        }
        words = p.rest;
        if (!words.length) return;
        continue;
      }
      if (name === "tmux") {
        this.add({ name, args, dir, redirects });
        const p = parseOptions(args, TMUX, true);
        const sub = p.rest[0]?.text ?? "";
        const { rest } = parseOptions(p.rest.slice(1), TMUX, true);
        const texts = /^(?:new|new-session|neww|new-window|splitw|split-window|popup|display-popup)$/.test(sub) ? [joined(rest)] : /^send(?:-keys)?$/.test(sub) ? rest.map((w) => w.text) : [];
        for (const text of texts) this.text(text, inner(), depth + 1);
        return;
      }
      if (!Object.hasOwn(WRAPPERS, name)) return this.command(from, name, args, state, dir, gitDir, depth, words[0], inner, raw, sets);

      const p = parseOptions(args, WRAPPERS[name], true);
      if (name === "command" && hasOption(p, "v", "V")) return; // only looks a command up
      const chdir = name === "sudo" ? valueOf(p, "D", "chdir") : name === "env" ? valueOf(p, "C", "chdir") : undefined;
      if (chdir) dir = wordDir(chdir, dir);
      const text = name === "env" ? valueOf(p, "S", "split-string") : name === "script" || name === "npx" ? valueOf(p, "c", "command", "call") : undefined;
      if (text) return this.text(joined(name === "env" ? [text, ...p.rest] : [text]), inner(), depth + 1);
      words = p.rest.slice(WRAPPERS[name].skip ?? 0);
      if (name === "env" && words[0]?.text === "-") words = words.slice(1);
      if (name === "flock" && words[0]?.text === "-c") return this.text(joined(words.slice(1)), inner(), depth + 1);
      if (name === "xargs") {
        const list = valueOf(p, "a", "arg-file");
        if (list) this.add({ name: "cat", args: [list], dir, redirects: [] }); // it reads that file
        const mark = valueOf(p, "I", "J")?.text ?? (hasOption(p, "i", "replace") ? "{}" : "");
        const lines = this.lines(list, from, dir);
        const names = lines && (mark ? lines : lines.flatMap((l) => l.trim().split(/\s+/)));
        if (words.length && mark) {
          const put = (value: string, splits: boolean) => words.map((w) => (w.text.includes(mark) ? { ...w, text: w.text.replaceAll(mark, value), splits: w.splits || splits } : w));
          if (names?.length && (this.filled += names.length * joined(words).length) <= MAX_FILLED) {
            for (const n of names.slice(0, MAX_VALUES)) this.run({ ...simple(), redirects }, put(n, false), { ...state, dir, vars }, depth + 1, raw);
            return;
          }
          words = put(UNKNOWN, true);
        } else if (words.length) words = [...words, ...(names?.length ? names.slice(0, MAX_VALUES).map((n) => ({ ...word(n), wild: /[*?[]/.test(n) })) : [{ ...word(UNKNOWN), splits: true }])];
      }
      if (!words.length) return this.add({ name, args, dir, redirects });
    }
  }

  private personalAlias(name: string): string | undefined {
    if (!this.disk) return undefined;
    return (this.personal ??= shellAliases()).get(name);
  }

  /** The functions a name calls. A name that is only partly known, such as `cmd_$1`, may call several. */
  private functionsNamed(name: string, state: State): Body[] {
    const own = state.functions.get(name);
    if (own) return [own];
    if (!name.includes(UNKNOWN) || name === UNKNOWN) return [];
    return [...state.functions.values()].filter((f) => matchesPattern(f.name, name.replaceAll(UNKNOWN, "*"))).slice(0, 20);
  }

  private call(f: Body, args: string[] | null, state: State, depth: number): void {
    f.called = true;
    const key = `function ${f.name}`;
    if (this.active.has(key)) return;
    if (depth >= MAX_DEPTH || (this.steps += 1) > MAX_COMMANDS) {
      this.complete = false;
      return;
    }
    this.active.add(key);
    const before = state.args;
    state.args = args;
    this.walk(f.nodes, f.from, f.to, state, depth + 1);
    state.args = before;
    this.active.delete(key);
  }

  /** The command lines `parallel` gives to a shell: its command once for each argument, or the arguments themselves. */
  private parallel(args: Word[], from: Simple, dir: string | null): string[] {
    const p = parseOptions(args, PARALLEL, true);
    const marks = p.rest.flatMap((w, i) => (PARALLEL_ARGS.test(w.text) ? [i] : []));
    const command = joined(p.rest.slice(0, marks[0]));
    let given = marks.length === 1 && p.rest[marks[0]].text === ":::" ? p.rest.slice(marks[0] + 1) : null;
    const files = [...p.options.flatMap(([n, v]) => (v && (n === "a" || n === "arg-file") ? [v] : [])), ...(marks.length && /^::::/.test(p.rest[marks[0]].text) ? p.rest.slice(marks[0] + 1).filter((w) => !PARALLEL_ARGS.test(w.text)) : [])];
    if (files.length) this.add({ name: "cat", args: files, dir, redirects: [] });
    if (!marks.length || files.length) given = (files.length > 1 ? null : this.lines(files[0], from, dir))?.map(word) ?? null;
    if (!command) return given ? given.map((w) => w.text) : [];
    const fill = (value: string) => {
      const text = command.replace(/\{(?:\d+|[./#%+-]*)\}/g, (mark) => (/^\{1?\}$/.test(mark) ? value : UNKNOWN));
      return text === command ? `${command} ${value}` : text;
    };
    const several = hasOption(p, "n", "N", "L", "m", "X", "max-args", "max-replace-args", "max-lines", "xargs");
    if (!given || several || (this.filled += given.length * (command.length + 10)) > MAX_FILLED) return [fill(UNKNOWN)];
    return given.map((w) => fill(again(w)));
  }

  /** The lines a program such as `xargs` reads: from a file, or from what stands before it. Null when not known. */
  private lines(file: Word | undefined, from: Simple, dir: string | null): string[] | null {
    file ??= from.redirects.findLast((r) => !r.write)?.word ?? (from.stdin === null && from.pipeIn ? fileShown(from.pipeIn) : undefined);
    const text = file ? this.content(wordPath(file, dir)) : from.stdin;
    if (file || text !== null) return text === null ? null : text.split("\n").filter((l) => l.trim()).slice(0, MAX_COMMANDS);
    return from.pipeIn && this.prints(from.pipeIn);
  }

  /** The names or words a command prints, one for each line, as far as its arguments say. */
  private prints(cmd: Simple): string[] | null {
    let c: Simple | null = cmd;
    // Filters pass on some of what they are given.
    for (let hops = 0; c && hops < 20; hops++) {
      if (!c.shown) return null;
      const { words, stdin, dir } = c.shown;
      const name = words.length ? base(words[0].text).replace(/^g(?=find$)/, "") : "";
      const args = words.slice(1);
      const operands = args.filter((w) => w.text[0] !== "-");
      /** Every file below what is named. */
      const below = (ws: readonly Word[]) => (ws.length ? ws.slice(0, 200).flatMap((w) => [w.text, `${w.text.replace(/\/$/, "")}/${UNKNOWN}`]) : null);
      if (name === "echo" || name === "printf") return output(c)!.split("\n").filter(Boolean);
      if (name === "which" || name === "type" || (name === "command" && args[0]?.text === "-v")) return operands.map((w) => base(w.text));
      if (name === "pwd") return dir === null ? null : [dir];
      if (name === "dirname") return operands.map((w) => path.dirname(settled(w, dir)));
      if (name === "basename") return operands[0] ? [path.basename(operands[0].text, operands[1]?.text)] : null;
      if (name === "realpath" || name === "readlink") return operands.map((w) => wordPath(w, dir));
      if (name === "find") return findRoots(args).slice(0, 20).flatMap((r) => foundBelow(args).map((f) => `${r.text.replace(/\/$/, "")}/${f}`));
      if (name === "ls") return operands.length && (args.some((w) => /^-\w*d/.test(w.text)) || operands.every((w) => w.wild || !isFolder(wordPath(w, dir)))) ? operands.map((w) => w.text) : null;
      if (name === "fd") return below(operands.slice(1));
      if (name === "git") {
        const p = parseOptions(args, GIT_VALUES, true);
        const sub = p.rest[0]?.text;
        const at = valueOf(p, "C");
        const rest = p.rest.slice(1);
        if (sub === "rev-parse" && rest[0]?.text === "--show-toplevel") {
          const top = this.disk ? topOf(at ? wordDir(at, dir) : dir) : null;
          return top === null ? null : [top];
        }
        return sub === "ls-files" || (sub === "diff" && rest.some((w) => w.text === "--name-only")) ? below(rest.filter((w) => w.text[0] !== "-")) : null;
      }
      if (/^(?:grep|rg)$/.test(name)) {
        const p = parseOptions(args, FILTERS[name]);
        const files = hasOption(p, ...FILTERS[name].given) ? p.rest : p.rest.slice(1);
        if (hasOption(p, "l", "files-with-matches", "files")) return below(files);
        if (files.length) return null;
      } else if (Object.hasOwn(READERS, name)) {
        const files = parseOptions(args, READERS[name]).rest;
        if (name === "cat" && files.length === 1 && !files[0].wild) return this.content(wordPath(files[0], dir))?.split("\n").filter(Boolean) ?? null;
        if (files.length) return null;
        if (name === "cat" && stdin !== null) return stdin.split("\n").filter(Boolean);
      } else if (name !== "tr") return null;
      c = c.pipeIn;
    }
    return null;
  }

  private command(from: Simple, name: string, args: Word[], state: State, dir: string | null, gitDir: Word | undefined, depth: number, program: Word,
    inner: (dir?: string | null, over?: Partial<State>) => State, raw: readonly Word[], sets: readonly Word[]): void {
    const { redirects } = from;
    const maybe = !!from.maybe;
    if (name === "cd" || name === "pushd" || name === "popd" || name === "chdir") {
      const to = args.find((w) => w.text === "-" || !w.text.startsWith("-"));
      let target: string | null;
      if (name === "popd") target = state.stack.pop() ?? null;
      else if (to) target = to.text === "-" ? state.previous : wordDir(to, dir);
      else target = name === "pushd" ? null : os.homedir();
      if (name === "pushd") state.stack.push(state.dir);
      state.previous = state.dir;
      state.dir = target;
      return this.add({ name, args, dir: target, redirects });
    }
    const mayPush = program.text === UNKNOWN && ["push", "subtree"].includes(parseOptions(args, GIT_VALUES, true).rest[0]?.text) && !raw.some((w) => /docker|podman|container|helm|image|oci/i.test(w.text));
    if (name === "git" || name === "git.exe" || name === "hub" || mayPush) {
      const set = state.vars.get("GIT_DIR");
      for (const w of sets) {
        const [key, value] = [w.text.slice(0, w.text.indexOf("=")), w.text.slice(w.text.indexOf("=") + 1)];
        if (RUN_BY_GIT.has(key)) this.followed(`git ${key}`, key, value.length, () => this.text(value, inner(), depth + 1));
      }
      return this.git(from, args, dir, gitDir ?? (set ? { ...word(set.values[0]) } : undefined), [], depth, inner);
    }
    if (DECLARES.has(name)) for (const w of args) this.assign(state, w, maybe);
    else if (name === "unset" || name === "read" || name === "mapfile" || name === "readarray" || name === "getopts") {
      const names = args.filter((w) => /^[A-Za-z_]\w*$/.test(w.text));
      const lines = name === "read" ? this.lines(undefined, from, dir) : null;
      const value = lines?.length && names.length === 1 && lines.length <= MAX_VALUES ? { values: lines, wild: false } : unknown();
      for (const w of names) state.vars.set(w.text, value);
    } else if (name === "set") {
      const at = args.findIndex((w) => w.text === "--");
      if (at >= 0 || (args[0] && !/^[-+]/.test(args[0].text))) state.args = maybe ? null : args.slice(at + 1).map((w) => settled(w, dir));
    } else if (name === "shift") state.args = maybe || !state.args ? null : state.args.slice(Number(args[0]?.text ?? 1) || 1);
    else if (name === "alias") {
      state.aliases ??= new Map();
      for (const w of args) {
        const m = /^([^=\s]+)=([\s\S]*)$/.exec(w.text);
        if (m) state.aliases.set(m[1], m[2]);
      }
    }
    this.add({ name, args, dir, redirects });

    if (name === "source" || name === ".") {
      const given = args.slice(1).map((w) => settled(w, dir));
      const before = [state.sourced, state.args] as const;
      if (given.length) state.args = given;
      if (args[0]) this.source(args[0], from.stdin, state, depth);
      [state.sourced, state.args] = before;
    } else if (name === "find" || name === "gfind") this.findExec(args, dir, inner, depth);
    else if (name === "make") this.make(args, dir, inner, depth);
    else if (name === "awk" || SAME_AS[name] === "awk") {
      const p = parseOptions(args, FILTERS.awk);
      if (!hasOption(p, "f", "file") && p.rest[0]) this.code(p.rest[0].text, "awk", "awk code", inner(), depth, []);
    } else if (/^(?:run-s|run-p|npm-run-all)$/.test(name)) {
      for (const w of args) if (w.text[0] !== "-") this.packageScript("npm", [word("run"), w], dir, inner, depth);
    } else if (PACKAGE_MANAGERS.has(name) && this.packageScript(name, args, dir, inner, depth)) return;
    else {
      const interpreter = interpreterFor(name);
      if (interpreter) this.interpret(interpreter, name, args, from, inner(), depth);
      else if (/\.(?:py|[cm]?[jt]s|rb|pl)$/.test(name) && !program.text.includes("/")) this.scriptIn(program, inner(), depth); // `uv run x.py`
      else if (program.text.includes("/") && !INSTALLED.test(wordPath(program, dir))) this.script(program, inner(dir, { args: args.map((w) => settled(w, dir)), functions: new Map() }), depth, false);
    }
  }

  private source(w: Word, stdin: string | null, state: State, depth: number): void {
    const file = wordPath(w, state.dir);
    const text = w.shows ? (this.fed(w.shows, state.dir)?.text ?? this.prints(w.shows)?.join("\n") ?? null) : w.text === "/dev/stdin" ? stdin : w.wild ? null : (this.nearly.get(file) ?? this.content(file));
    if (text === null) return;
    state.sourced = w.text;
    this.followed(file, w.text, text.length, () => this.text(text, state, depth + 1));
  }

  /** A script file in another language, told by its name. */
  private scriptIn(w: Word, state: State, depth: number, language?: Language): void {
    const text = w.wild ? null : this.content(wordPath(w, state.dir));
    const by = language ?? ({ py: "python", rb: "ruby", pl: "perl" } as Record<string, Language>)[w.text.slice(w.text.lastIndexOf(".") + 1)] ?? "node";
    if (text !== null) this.code(text, by, w.text, state, depth, null);
  }

  private interpret(it: Interpreter, name: string, args: Word[], from: Simple, state: State, depth: number): void {
    const code: string[] = [];
    let i = 0;
    let inPlace = false;
    for (; i < args.length; i++) {
      const t = args[i].text;
      const m = it.code.exec(t);
      if (m) {
        code.push(m[1] || args[++i]?.text || "");
        inPlace ||= (it.language === "perl" || it.language === "ruby") && /^-\w*[pni]/.test(t);
        if (it.language === "python") {
          i++;
          break;
        }
      } else if (it.values.test(t)) i++;
      else if (t === "-m" || t === "--check" || (it.language === "node" && t === "-c")) return; // a module, or a look at the syntax
      else if (t[0] !== "-" || t === "-" || t === "--") break;
      else inPlace ||= /^-[pni]/.test(t);
    }
    if (args[i]?.text === "--") i++;
    if (code.length) return this.given(code.join("\n"), it.language, name, state, depth, inPlace ? [] : args.slice(i));
    if (/^(?:bun|deno)$/.test(name) && args[i]?.text === "run") for (i++; args[i]?.text[0] === "-"; ) i++;
    if (name === "deno" && args[i]?.text === "eval") return this.given(args[i + 1]?.text ?? "", "node", "deno", state, depth, []);
    const file = args[i];
    if (file && file.text !== "-") return this.scriptIn(file, state, depth, it.language);
    const given = from.stdin ?? (from.pipeIn && output(from.pipeIn));
    if (given !== null) return this.given(given, it.language, name, state, depth, args.slice(i + 1));
    const source = from.redirects.findLast((r) => !r.write)?.word ?? (from.pipeIn ? fileShown(from.pipeIn) : undefined);
    if (source) return this.scriptIn(source, state, depth, it.language);
    const fed = from.pipeIn && this.fed(from.pipeIn, state.dir);
    if (from.pipeIn && !fed?.names.length) this.note(fed?.text ?? null, it.language, name);
    if (fed) this.code(fed.text, it.language, fed.names.join(", ") || `${name} code`, state, depth, null);
  }

  private note(text: string | null, language: Language | "shell", name: string): void {
    if (this.via === undefined && this.inline.length < 200) this.inline.push({ name, language, text });
  }

  /** Code written in the command line. */
  private given(text: string, language: Language, name: string, state: State, depth: number, args: readonly Word[]): void {
    this.note(text, language, name);
    this.code(text, language, `${name} code`, state, depth, args);
  }

  private make(args: Word[], given: string | null, inner: (dir?: string | null) => State, depth: number): void {
    const p = parseOptions(args, MAKE);
    if (hasOption(p, "n", "dry-run", "just-print", "q", "question", "v", "version", "h", "help")) return;
    let dir = given;
    for (const [n, v] of p.options) if (v && (n === "C" || n === "directory")) dir = wordDir(v, dir);
    const named = valueOf(p, "f", "file", "makefile");
    const text = named ? this.content(wordPath(named, dir)) : ["GNUmakefile", "makefile", "Makefile"].reduce<string | null>((t, f) => t ?? this.content(wordPath(word(f), dir)), null);
    if (text === null) return;
    const values = new Map<string, string>();
    const goals: string[] = [];
    for (const { text: t } of p.rest) {
      const m = /^(\w+)[:+?]?=([\s\S]*)$/.exec(t);
      if (m) values.set(m[1], m[2]);
      else if (!/^[\d.]+$/.test(t)) goals.push(t); // the number of `-j 4`
    }
    if ((this.followedText += text.length) > MAX_FILES_TEXT) return;
    for (const { target, line } of makeRecipes(text, goals, values, UNKNOWN, (name) => this.content(wordPath(word(name), dir)))) {
      this.followed(`make ${dir} ${target}`, `make ${target}`, line.length, () => this.text(line, inner(dir), depth + 1));
    }
  }

  /** The package.json scripts a package manager's command runs. False when it runs none. */
  private packageScript(manager: string, args: Word[], given: string | null, inner: (dir?: string | null) => State, depth: number): boolean {
    const dashes = args.findIndex((w) => w.text === "--");
    const p = parseOptions(dashes < 0 ? args : args.slice(0, dashes), PACKAGE);
    const sub = p.rest[0]?.text ?? (manager === "yarn" ? "install" : "");
    if (!sub || hasOption(p, "ignore-scripts")) return false;
    const at = valueOf(p, "prefix", "C", "cwd", "dir") ?? (manager === "npm" ? valueOf(p, "w", "workspace") : undefined);
    let dir = at ? wordDir(at, given) : given;
    let text: string | null = null;
    for (let up = 0; dir && up < 12; up++) {
      text = this.content(path.join(dir, "package.json"));
      if (text !== null || dir === path.dirname(dir)) break;
      dir = path.dirname(dir);
    }
    if (text === null) return false;
    const scripts = packageScripts(text);
    const operands = p.rest.slice(1);
    const wanted = scriptsRunBy(manager, sub, operands.map((w) => w.text), scripts);
    if (!wanted) return false;
    const names = wanted.names.flatMap((n) => (n.includes("*") ? [...scripts.keys()].filter((s) => matchesPattern(s, n)) : [n])).filter((n) => scripts.has(n));
    const more = [...operands.slice(wanted.rest), ...(dashes < 0 ? [] : args.slice(dashes + 1))].map(again).join(" ");
    for (const n of names) {
      const script = scripts.get(n)! + (wanted.names.length === 3 && n !== wanted.names[1] ? "" : ` ${more}`);
      this.followed(`script ${dir} ${n}`, `the package script "${n}"`, script.length, () => this.text(script, inner(dir), depth + 1));
    }
    return names.length > 0;
  }

  /** The command after -exec, once for each starting folder: {} is some file below it. */
  private findExec(args: Word[], dir: string | null, inner: (dir?: string | null) => State, depth: number): void {
    const roots = findRoots(args).slice(0, 20);
    let names: string[] | undefined;
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i].text)) continue;
      let end = i + 1;
      while (end < args.length && args[end].text !== ";" && args[end].text !== "+") end++;
      const given = args.slice(i + 1, end);
      for (const root of roots) for (const name of (names ??= foundBelow(args))) {
        const found = wordPath(root, dir) + "/" + name;
        this.run(simple(), given.map((w) => (w.text.includes("{}") ? { ...w, text: w.text.replaceAll("{}", found) } : w)), inner(args[i].text.endsWith("dir") ? null : dir), depth + 1);
      }
      i = end;
    }
  }

  private git(from: Simple, args: Word[], given: string | null, givenGitDir: Word | undefined, settings: [string, string][], depth: number, inner: (dir?: string | null, over?: Partial<State>) => State): void {
    if (args.some((w) => w.many)) {
      // `git {push,...}` with more words than are written out: what git is told to do is not known.
      const first = parseOptions(args, GIT_VALUES, true).rest[0];
      args = args.map((w) => (w.many ? { ...w, text: w === first ? "push" : UNKNOWN, splits: true, brace: false } : w));
      if (first?.many) args.push({ ...word(UNKNOWN), splits: true });
    }
    let dir = given;
    let gitDir = givenGitDir;
    const p = parseOptions(args, GIT_VALUES, true);
    const own: [string, string][] = [];
    for (const [n, v] of p.options) {
      if (n === "C" && v) dir = wordDir(v, dir);
      else if (n === "git-dir" && v) gitDir = v;
      else if (n === "c" && v) own.push(/^([^=]*)=([\s\S]*)$/.exec(v.text)?.slice(1) as [string, string] ?? [v.text, "true"]);
    }
    const config: [string, string][] = [...this.gitSettings, ...settings, ...own];
    const sub = p.rest[0]?.text ?? "";
    const rest = p.rest.slice(1);
    const at = gitDir ? wordDir(gitDir, dir) : null;
    for (const [key, value] of own) {
      if (SETTINGS_GIT_RUNS.test(key)) this.followed(`git ${key}`, `the git setting ${key}`, value.length, () => this.text(value.replace(/^!/, "").replace(OWN_MARKS, "?"), inner(dir), depth + 1));
    }
    const where = `${at ?? ""}\0${dir ?? ""}`;
    const known = this.places.get(where) ?? { place: this.disk ? placeAt(dir, at) : null };
    this.places.set(where, known);
    const { place } = known;
    const settingsNow = () => configFor(place, config, this.disk ? this.gitFiles : new Map([["", new Map()]]));

    if (sub && !GIT_COMMANDS.has(sub) && !/[\uE000-\uE002]/.test(sub)) {
      const aliases = inForce(settingsNow(), `alias.${sub.toLowerCase()}`).slice(-4);
      if (aliases.length && !this.active.has(`git alias ${sub}`)) {
        this.add({ name: "git", args: [], dir, redirects: from.redirects, git: { sub: "", gitDir: at, config } });
        for (const text of aliases.map((a) => a.replace(OWN_MARKS, "?"))) this.followed(`git alias ${sub}`, `the git alias ${sub}`, text.length, () => {
          // git gives `!text` to a shell in the checkout's top folder, with the arguments after it.
          if (text[0] === "!") return this.text(`${text.slice(1)} "$@"`, inner(place?.root ?? dir, { args: rest.map((w) => settled(w, dir)) }), depth + 1);
          const [first] = new Reader(text, 0, this.printed).read().nodes;
          if (typeof first === "object" && "words" in first) this.git({ ...simple(), stdin: from.stdin }, [...first.words, ...rest], dir, gitDir, [...settings, ...own], depth + 1, inner);
        });
        return;
      }
    }
    this.add({ name: "git", args: rest, dir, redirects: from.redirects, git: { sub, gitDir: at, config } });

    if (sub === "config") {
      const q = parseOptions(rest, { short: "f", long: ["file", "blob", "type", "default", "comment", "value"] }).rest;
      const [key, value] = q[0]?.text === "set" ? q.slice(1) : q;
      if (key?.text.includes(".") && value) {
        if (this.gitSettings.size < 50 || this.gitSettings.has(key.text)) this.gitSettings.set(key.text, value.text);
      }
    } else if (sub === "submodule") {
      const each = rest.findIndex((w) => w.text === "foreach");
      if (each >= 0) this.text(joined(parseOptions(rest.slice(each + 1), NONE, true).rest), inner(null), depth + 1);
    } else if (sub === "bisect" && rest[0]?.text === "run") this.run(simple(), rest.slice(1), inner(dir), depth + 1);
    else if (sub === "rebase") {
      for (const [n, v] of parseOptions(rest, { short: "xsX", long: ["exec", "onto", "strategy", "strategy-option"] }).options) if (v && (n === "x" || n === "exec")) this.text(v.text, inner(dir), depth + 1);
    }
    if (!Object.hasOwn(GIT_HOOKS, sub) || !place) return;
    const quiet = rest.some((w) => w.text === "--no-verify" || (sub === "commit" && w.text === "-n"));
    let hooks = config.length ? undefined : known.hooks;
    if (hooks === undefined) {
      const folder = inForce(settingsNow(), "core.hookspath").at(-1);
      hooks = folder === undefined ? path.join(place.common, "hooks") : folder.startsWith("~/") ? path.join(os.homedir(), folder.slice(2)) : path.resolve(place.root, folder);
      if (!config.length) known.hooks = hooks;
    }
    for (const hook of GIT_HOOKS[sub]) {
      if (!(quiet && CHECKING_HOOKS.has(hook))) this.script(word(path.join(hooks, hook)), inner(place.root, { args: null, functions: new Map() }), depth, false);
    }
  }
}

function placeAt(dir: string | null, gitDir: string | null): GitPlace | null {
  try {
    return gitDir ? gitPlaceOf(path.dirname(gitDir), gitDir) : dir ? gitPlace(dir) : null;
  } catch {
    return null;
  }
}

/** Where each group closes, by the place it opens. Kept, so that functions inside functions are read once. */
const groupEnds = new WeakMap<readonly Node[], Map<number, number>>();

/** Where a function's body, which starts at `at`, ends. */
function bodyEnd(nodes: readonly Node[], at: number, to: number): number {
  let ends = groupEnds.get(nodes);
  if (!ends) {
    groupEnds.set(nodes, (ends = new Map()));
    const open: number[] = [];
    nodes.forEach((n, i) => {
      if (n === "{" || n === "open") open.push(i);
      else if ((n === "}" || n === "close") && open.length) ends!.set(open.pop()!, i + 1);
    });
  }
  const first = nodes[at];
  return Math.min(to, first === "{" || first === "open" ? (ends.get(at) ?? to) : at + 1);
}

/** Where the branch of a `case` that starts at `at` ends: at the next branch, or at `esac`. */
function branchEnd(nodes: readonly Node[], at: number, to: number): number {
  let cases = 0;
  let open = 0;
  for (let i = at; i < to; i++) {
    const n = nodes[i];
    if (n === "open") open++;
    else if (n === "close") {
      if (!open--) return i;
    } else if (open) continue;
    else if (n === "esac") {
      if (!cases--) return i;
    } else if (typeof n === "object" && "of" in n) cases++;
    else if (typeof n === "object" && "branch" in n && !cases) return i;
  }
  return to;
}

/** Does a branch take one of the values that no branch before it took? */
function takes(c: { left: string[] }, patterns: readonly Word[]): boolean {
  if (!patterns.length || patterns.some((w) => /[\uE000-\uE006]/.test(w.text))) return true;
  const left = c.left.filter((v) => !patterns.some((w) => (w.wild ? w.text.length > 200 || w.text.includes("[") || matchesPattern(v, w.text) : w.text === v)));
  const taken = left.length < c.left.length;
  c.left = left;
  return taken;
}

/** Does text match a pattern of * and ? */
function matchesPattern(text: string, pattern: string): boolean {
  let t = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p++;
      from = t;
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star < 0) return false;
    else {
      p = star + 1;
      t = ++from;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

const joined = (words: readonly Word[]): string => words.map((w) => w.text).join(" ");
/** The word as it would be typed again. */
const again = (w: Word): string => (w.wild || w.brace || w.tilde || w.splits ? w.text : `'${w.text.replaceAll("'", "'\\''")}'`);
/** A word's text with the folder and the home folder written out. */
function settled(w: Word, dir: string | null): string {
  const t = w.text.replaceAll(HERE, dir ?? UNKNOWN);
  return w.tilde && (t === "~" || t.startsWith("~/")) ? path.join(os.homedir(), t.slice(1)) : t;
}

function findRoots(args: readonly Word[]): Word[] {
  const roots: Word[] = [];
  for (const w of args) {
    if (/^-[HLPEXdsx]+$/.test(w.text)) continue;
    if (/^[-(!]/.test(w.text)) break;
    roots.push(w);
  }
  return roots.length ? roots : [word(".")];
}

/** What `find` finds below a starting folder: the names -name asks for, there and deeper, or any name. */
function foundBelow(args: readonly Word[]): string[] {
  const names = new Set<string>();
  let named = false; // whether the choice being read asks for a name, or leaves out what it finds
  let begun = false;
  const not = (at: number) => /^(?:!|-not)$/.test(args[at]?.text ?? "");
  for (let i = findRoots(args).length; i <= args.length; i++) {
    const t = args[i]?.text;
    if (t === undefined || t === "-o" || t === "-or" || t === ",") {
      if (begun && !named) return [UNKNOWN];
      named = begun = false;
      continue;
    }
    begun = true;
    if (not(i) && args[i + 1]?.text === "(") return [UNKNOWN];
    if (/^-(?:exec|execdir|ok|okdir)$/.test(t)) while (i + 1 < args.length && args[i].text !== ";" && args[i].text !== "+") i++;
    else if (/^-i?name$/.test(t) && i + 1 < args.length && !not(i - 1)) {
      if (args[i + 2]?.text !== "-prune") names.add(filled(args[i + 1].text));
      named = true;
      i++;
    } else if (t === "-prune") named = true;
  }
  return names.size && names.size <= 10 ? [...names].flatMap((n) => [n, `${UNKNOWN}/${n}`]) : [UNKNOWN];
}

/** What a shell is given to run: its -c string, a script file, or what is written or piped to it. */
type Given = { text: string; names?: string[]; file?: undefined; args: string[] } | { file: Word; args: string[] };
function shellScript(name: string, args: readonly Word[], from: Simple, fed: () => { text: string; names: string[] } | null): Given | null {
  const texts = (at: number) => args.slice(at).map((w) => w.text);
  let wantsText = false;
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (t.startsWith("--command=")) return { text: t.slice(10), args: [] };
    if (t === "--command") wantsText = true;
    else if (t === "--rcfile" || t === "--init-file") i++;
    else if (/^[-+][A-Za-z]+$/.test(t)) {
      if (t[0] === "-" && t.includes("n") && name !== "su") return null; // only checks the syntax
      if (t[0] === "-" && t.includes("c")) wantsText = true;
      else if (t[0] === "-" && t.includes("s") && name !== "su") break; // -s: the script is standard input
      if (/[oO]$/.test(t)) i++;
    } else if (t === "/dev/stdin" && !wantsText) break;
    else if (!/^[-+]/.test(t)) {
      if (wantsText) return { text: t, args: texts(i + 2) }; // the word after the text is $0
      if (name !== "su") return { file: args[i], args: texts(i + 1) };
    }
  }
  if (wantsText || name === "su") return null;
  if (from.stdin !== null) return { text: from.stdin, args: texts(i + 1) };
  const file = from.redirects.findLast((r) => !r.write)?.word ?? (from.pipeIn ? fileShown(from.pipeIn) : undefined);
  if (file) return { file, args: texts(i + 1) };
  const piped = fed();
  return piped && { ...piped, args: texts(i + 1) };
}

/** What a command prints, when its text says so: `echo`, `printf`, or `cat` of a heredoc. */
function output(cmd: Simple): string | null {
  const { words, stdin } = cmd.shown ?? cmd;
  const args = words.slice(1);
  const name = words.length ? base(words[0].text) : "";
  if (name === "cat") return args.some((w) => !w.text.startsWith("-")) ? null : stdin;
  if (name !== "echo" && name !== "printf") return null;
  while (name === "echo" && /^-[neE]+$/.test(args[0]?.text ?? "")) args.shift();
  if (name === "printf" && args.length > 1 && args.length < MAX_VALUES && /%[sbq]/.test(args[0].text)) {
    // The format is used again until no argument is left.
    let out = "";
    for (let i = 1, before = 0; i < args.length && i !== before; ) {
      before = i;
      out += args[0].text.replace(/%[sbq]/g, () => args[i++]?.text ?? "");
    }
    return out.replaceAll("\\n", "\n");
  }
  return joined(args).replaceAll("\\n", "\n");
}

/** The one file `cat` prints. */
function fileShown(cmd: Simple): Word | undefined {
  const { words } = cmd.shown ?? cmd;
  const files = words.slice(1).filter((w) => w.text[0] !== "-");
  return base(words[0]?.text ?? "") === "cat" && files.length === 1 ? files[0] : undefined;
}

let last: { cmd: string; cwd: string | null; files: boolean; reading: ShellReading } | null = null;

/**
 * Every command a command line runs, in order, with the folder each runs in when the first starts in `cwd`. `files`: read
 * the scripts, makefiles and settings it uses as well.
 */
export function shellCommands(cmd: string, cwd: string | null = null, files = true): ShellReading {
  if (last?.cmd === cmd && last.cwd === cwd && last.files === files) return last.reading; // one call is checked against many rules
  const f = new Follower(files);
  if (cmd.length > MAX_LENGTH) f.complete = false;
  else f.start(cmd, cwd);
  // Kept until this check is done and no longer: the files it read may be different ones at the next call.
  if (!last) queueMicrotask(() => { last = null; });
  last = { cmd, cwd, files, reading: { commands: f.commands, complete: f.complete, inline: f.inline } };
  return last.reading;
}

/** `git push --help` or `git push -h`: git shows how the command is used and does nothing else. */
const asksHelp = (args: readonly Word[]): boolean => args[0]?.text === "--help" || (args.length === 1 && args[0].text === "-h" && !args[0].splits);

/** `git push`, or `git subtree push`. Asking for its help is no push. */
export function isPush(c: ShellCommand): boolean {
  if (asksHelp(c.args)) return false;
  return c.git?.sub === "push" || c.git?.sub === "send-pack" || (c.git?.sub === "subtree" && parseOptions(c.args, SUBTREE).rest[0]?.text === "push");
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
  /** Everything below the path is read into an archive or a copy, except these names. */
  packs?: string[];
  /** Named in a program's code: `tree` then says what may be below it, not that all of it is changed. */
  named?: boolean;
  /** Where the command is written (ShellCommand.via). */
  via?: string;
}

/** Programs that read every file they are given. */
const READERS: Record<string, Options> = {
  cat: {}, tac: {}, more: {}, less: { short: "bhjkoPptTxyz" }, most: {}, view: {}, nl: { short: "bdfhilnsvw" }, bat: { short: "lrHm", long: ["language", "line-range", "theme", "style"] },
  head: { short: "nc", long: ["lines", "bytes"] }, tail: { short: "ncbs", long: ["lines", "bytes", "pid"] }, wc: {}, sort: { short: "kTtSo", long: ["key", "output"] },
  uniq: { short: "fsw" }, cut: { short: "dfcb" }, paste: { short: "d" }, od: { short: "ANjt" }, xxd: { short: "lcsgo" }, hexdump: { short: "nsef" }, strings: { short: "nt" },
  base64: { short: "ow" }, diff: { short: "UCxI" }, cmp: { short: "in" }, comm: {}, md5: {}, md5sum: {}, shasum: { short: "a" }, sha256sum: {}, cksum: {}, rev: {}, zcat: {}, source: {}, ".": {}, "get-content": {},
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
  ex: { short: "cu" }, sponge: {}, vi: { short: "cu" }, vim: { short: "cu" }, nvim: { short: "cu" }, nano: {}, ed: {}, gzip: {}, gunzip: {},
};
/** Formatters that rewrite the files they are given: with one of `edit`, or unless one of `not` is there. `shows`: else it prints them. */
const FORMATTERS: Record<string, Options & { edit?: string[]; not?: string[]; shows?: true }> = {
  prettier: { long: ["config", "ignore-path", "parser", "plugin", "log-level", "loglevel", "stdin-filepath", "cache-location", "cache-strategy", "config-precedence", "print-width", "tab-width", "end-of-line", "prose-wrap", "trailing-comma"], edit: ["w", "write"], not: ["c", "check", "l", "list-different"], shows: true },
  eslint: { short: "cfo", long: ["config", "ext", "rulesdir", "parser", "parser-options", "resolve-plugins-relative-to", "rule", "plugin", "format", "output-file", "max-warnings", "ignore-path", "ignore-pattern", "cache-file", "cache-location", "cache-strategy", "env", "global", "stdin-filename", "fix-type", "flag", "concurrency"], edit: ["fix"] },
  black: { short: "cltW", long: ["code", "line-length", "target-version", "config", "include", "exclude", "extend-exclude", "force-exclude", "stdin-filename", "workers", "required-version"], not: ["check", "diff", "c", "code"] },
};
/** Programs that take sources and then a destination. */
const COPIERS: Record<string, Options> = {
  cp: { short: "tS", long: ["target-directory", "suffix"] }, mv: { short: "tS", long: ["target-directory", "suffix"] }, ln: { short: "tS", long: ["target-directory", "suffix"] },
  install: { short: "mogtSBf", long: ["target-directory", "mode", "owner", "group", "suffix"] }, ditto: {},
  rsync: { short: "efMBT", long: ["exclude", "include", "filter", "files-from", "exclude-from", "include-from", "rsh", "log-file", "link-dest", "compare-dest", "chmod", "max-size", "min-size", "bwlimit", "port", "temp-dir", "backup-dir", "partial-dir", "suffix", "timeout"] },
  scp: { short: "cFiJloPSX" },
};
const SSH: Options = { short: "BbcDEeFIiJLlmOoPpQRSWw" };
const TAR: Options = {
  short: "fbCTXKNHVLFIg",
  long: ["file", "directory", "cd", "files-from", "exclude", "exclude-from", "transform", "strip-components", "format", "owner", "group", "mode", "mtime", "options", "use-compress-program", "blocking-factor", "label", "newer"],
};
const CURL: Options = {
  short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
  long: ["form", "form-string", "data", "data-ascii", "data-binary", "data-raw", "data-urlencode", "json", "upload-file", "config", "output", "output-dir", "header", "request", "url", "user", "key", "cert", "cacert", "capath", "proxy-cert", "proxy-key", "netrc-file",
    "cookie", "cookie-jar", "dump-header", "trace", "trace-ascii", "stderr", "max-time", "connect-timeout", "retry", "proxy", "user-agent", "referer", "write-out", "range", "resolve"],
};
/** curl options whose value is a file it reads, or writes. */
const CURL_READS = new Set(["T", "upload-file", "K", "config", "E", "cert", "key", "cacert", "proxy-cert", "proxy-key", "netrc-file"]);
const CURL_WRITES = new Set(["o", "output", "D", "dump-header", "c", "cookie-jar", "trace", "trace-ascii", "stderr"]);
const WGET: Options = {
  short: "OPoaietTwQUBAIRXDl",
  long: ["output-document", "directory-prefix", "output-file", "append-output", "input-file", "post-file", "body-file", "certificate", "private-key", "ca-certificate", "load-cookies", "save-cookies", "header", "user-agent", "tries", "timeout", "wait", "level", "accept", "reject",
    "execute", "base", "quota", "user", "password", "post-data", "body-data", "method", "domains", "referer", "config"],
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

/** `a.{json,yaml}` as the shell expands it. Too many words: as written. */
const braces = (text: string): string[] => unbraced(text) ?? [text];

/** The words `{a,b}` and `{1..3}` make of one word, or null when there are too many. */
function unbraced(text: string): string[] | null {
  /** For each brace that closes: where, and its commas. */
  const groups = new Map<number, { end: number; commas: number[] }>();
  const open: { at: number; commas: number[] }[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") open.push({ at: i, commas: [] });
    else if (text[i] === "," && open.length) open.at(-1)!.commas.push(i);
    else if (text[i] === "}" && open.length) {
      const { at, commas } = open.pop()!;
      if (commas.length || text.slice(at, i).includes("..")) groups.set(at, { end: i, commas });
    }
  }
  if (!groups.size) return [text];
  const read = (from: number, to: number, depth: number): string[] | null => {
    if (depth > 20) return null;
    let out = [""];
    let at = from;
    const add = (choices: string[]) => {
      if (out.length * choices.length > MAX_BRACES || out.length * choices.length * (out[0].length + choices[0].length) > MAX_BRACE_TEXT) return false;
      out = out.flatMap((x) => choices.map((c) => x + c));
      return true;
    };
    for (let i = from; i < to; i++) {
      const g = text[i] === "{" ? groups.get(i) : undefined;
      if (!g) continue;
      let choices: string[] | null = [];
      if (g.commas.length) {
        let start = i + 1;
        for (const end of [...g.commas, g.end]) {
          const some = choices.length > MAX_BRACES ? null : read(start, end, depth + 1);
          if (!some) return null;
          choices.push(...some);
          start = end + 1;
        }
      } else choices = sequence(text.slice(i + 1, g.end));
      if (!choices) return null;
      if (!choices.length) continue; // {a..b..c} and the like stay as written
      if (!add([text.slice(at, i)]) || !add(choices)) return null;
      at = i = g.end;
      at++;
    }
    return add([text.slice(at, to)]) ? out : null;
  };
  return read(0, text.length, 0);
}

/** `1..5` or `a..e` written out. Empty when it is neither, null when it is too long. */
function sequence(text: string): string[] | null {
  const m = text.length < 60 ? /^(?:(-?\d+)\.\.(-?\d+)|([A-Za-z])\.\.([A-Za-z]))(?:\.\.(-?\d+))?$/.exec(text) : null;
  if (!m) return [];
  const letters = m[3] !== undefined;
  const from = letters ? m[3].charCodeAt(0) : Number(m[1]);
  const to = letters ? m[4].charCodeAt(0) : Number(m[2]);
  const step = Math.abs(Number(m[5] ?? 1)) || 1;
  const count = Math.floor(Math.abs(to - from) / step) + 1;
  if (count > MAX_BRACES) return null;
  const width = !letters && /^-?0\d|\.\.-?0\d/.test(text) ? Math.max(m[1].length, m[2].length) : 0;
  return Array.from({ length: count }, (_, i) => {
    const n = from + (to < from ? -i : i) * step;
    return letters ? String.fromCharCode(n) : String(n).padStart(width, "0");
  });
}

/** The names in a folder, up to a limit. */
function entries(dir: string): string[] {
  try {
    return dir.includes(UNKNOWN) ? [] : fs.readdirSync(dir).slice(0, 500);
  } catch {
    return [];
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
  const add: Add = (op, w, tree = false, dir = c.dir, packs) => {
    if (!w || !w.text || w.text === "-" || w.text.startsWith("/dev/")) return;
    for (const text of w.brace ? braces(w.text) : [w.text]) {
      const p = wordPath({ ...w, text }, dir).replace(/(?<=.)\/$/, "");
      out.push({ op, tree, path: w.wild ? filled(p) : p, pattern: w.wild ? p : null, ...(packs && { packs }) });
    }
  };
  const all = (op: FileUse["op"], words: readonly Word[], tree = false) => words.forEach((w) => add(op, w, tree));
  for (const r of c.redirects) add(r.write ? "edit" : "read", r.word);
  for (const { text, edit, below } of c.uses ?? []) {
    for (const op of edit ? ["read", "edit"] as const : ["read"] as const) {
      const p = wordPath({ ...word(text), tilde: text[0] === "~" }, c.dir);
      out.push({ op, tree: true, path: p, pattern: null, named: !below });
    }
  }
  // PowerShell's own commands, by their full names in any case.
  const name = /^[a-z]+-[a-z]+$/i.test(c.name) ? c.name.toLowerCase() : entry(SAME_AS, c.name) ?? c.name;

  const reader = entry(READERS, name);
  const filter = entry(FILTERS, name);
  const writer = entry(WRITERS, name);
  const copier = entry(COPIERS, name);
  const formatter = entry(FORMATTERS, name);
  if (reader) {
    const p = parseOptions(c.args, reader);
    all("read", p.rest);
    if (name === "sort") add("edit", valueOf(p, "o", "output"));
  } else if (filter) {
    const p = parseOptions(c.args, filter);
    const inPlace = (name === "sed" && hasOption(p, "i", "I", "in-place")) || (name === "yq" && hasOption(p, "i", "inplace", "in-place"));
    const operands = p.rest.filter((w) => w.text !== ""); // BSD sed: -i ''
    all(inPlace ? "edit" : "read", hasOption(p, ...filter.given) ? operands : operands.slice(1), !!filter.tree || (name === "grep" && hasOption(p, "r", "R", "recursive")));
    add("read", valueOf(p, "f", "file", "from-file"));
  } else if (writer) {
    all("edit", parseOptions(c.args, writer).rest, name === "rm" || name === "trash");
  } else if (formatter) {
    const p = parseOptions(c.args, formatter);
    if ((!formatter.edit || hasOption(p, ...formatter.edit)) && !(formatter.not && !formatter.edit && hasOption(p, ...formatter.not))) {
      all("edit", p.rest);
      for (const w of p.rest) if (isFolder(wordPath(w, c.dir))) add("edit", { ...w, text: `${w.text}/${UNKNOWN}` }); // some file in it
    }
    if (formatter.shows && !hasOption(p, ...(formatter.edit ?? [])) && !hasOption(p, ...(formatter.not ?? []))) all("read", p.rest);
    add("edit", name === "eslint" ? valueOf(p, "o", "output-file") : undefined);
  } else if (psWriterName(name, false)) {
    const paths = psWrittenPaths(name, c.args.map((w) => w.text));
    paths.forEach((text, i) => add("edit", c.args.find((w) => w.text === text) ?? word(text), PS_DELETERS.has(name) || (PS_MOVERS.has(name) && i < paths.length - 1)));
    if (PS_COPIERS.has(name)) all("read", c.args.filter((w) => w.text[0] !== "-" && !paths.includes(w.text)), true);
  } else if (name === "patch") {
    const p = parseOptions(c.args, { short: "BDdFgioprVYz", long: ["directory", "input", "output", "strip", "reject-file", "fuzz", "suffix", "prefix"] });
    const at = valueOf(p, "d", "directory");
    const dir = at ? wordDir(at, c.dir) : c.dir;
    if (!hasOption(p, "dry-run", "C", "check")) for (const w of [valueOf(p, "o", "output") ?? p.rest[0], valueOf(p, "r", "reject-file")]) add("edit", w, false, dir);
    for (const w of [valueOf(p, "i", "input"), p.rest[1]]) add("read", w, false, dir);
  } else if (copier) {
    copied(c, name, parseOptions(c.args, copier), add, out);
  } else if (name === "tar") {
    tar(c, add);
  } else if (name === "zip") {
    zip(c.args, add);
  } else if (name === "unzip") {
    const p = parseOptions(c.args, { short: "dxP" });
    add("read", p.rest[0]);
    if (!hasOption(p, "l", "p", "t", "v", "z", "Z")) {
      const into = valueOf(p, "d");
      const dir = into ? wordDir(into, c.dir) : c.dir;
      add("edit", word(`./${UNKNOWN}`), false, dir);
      for (const w of p.rest.slice(1)) add("edit", w, false, dir);
    }
  } else if (name === "curl") {
    curl(parseOptions(c.args, CURL), add);
  } else if (name === "wget") {
    wget(c, add);
  } else if (name === "ssh" || name === "sftp") {
    const p = parseOptions(c.args, SSH, true);
    for (const [n, v] of p.options) if (v && (n === "i" || n === "F")) add("read", v);
  } else if (name === "dd") {
    for (const w of c.args) if (/^[io]f=/.test(w.text)) add(w.text[0] === "i" ? "read" : "edit", { ...w, text: w.text.slice(3) });
  } else if (name === "perl" || name === "ruby") {
    const p = parseOptions(c.args, { short: name === "perl" ? "eEIMm" : "eIr" });
    if (hasOption(p, "i") && hasOption(p, "e", "E")) all("edit", p.rest);
    else if (hasOption(p, "n", "p") && hasOption(p, "e", "E")) all("read", p.rest);
  } else if (name === "find") {
    if (c.args.some((w) => w.text === "-delete")) {
      const names = foundBelow(c.args);
      if (names[0] === UNKNOWN) all("edit", findRoots(c.args), true);
      else for (const root of findRoots(c.args).slice(0, 20)) for (const n of names) add("edit", { ...root, text: `${root.text.replace(/\/$/, "")}/${n}` }, !n.includes(UNKNOWN));
    }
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
  if (c.via) for (const u of out) u.via = c.via;
  return out;
}

type Add = (op: FileUse["op"], w: Word | undefined, tree?: boolean, dir?: string | null, packs?: string[]) => void;
/** The names a program is told to leave out. */
const leftOut = (p: Parsed): string[] => p.options.flatMap(([n, v]) => (v && n === "exclude" ? [v.text.replace(/^\.?\/|\/?\**$/g, "")] : []));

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
  const without = leftOut(p);
  p.rest.forEach((w, i) => {
    upTo(i);
    add("read", w, true, dir, without);
    if (has("remove-files")) add("edit", w, true, dir);
  });
}

function zip(args: readonly Word[], add: Add): void {
  const operands: Word[] = [];
  let tree = false;
  let moves = false;
  let inList = false; // after -x or -i: names to leave out or to keep, up to the next option
  let keeps = false; // -i: only some names are packed
  const without: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === "@") inList = false;
    else if (t.length > 1 && t[0] === "-") {
      inList = /^-(?:-exclude|-include|[A-Za-z0-9]*[xi])$/.test(t);
      keeps ||= /^-(?:-include|[A-Za-z0-9]*i)$/.test(t);
      tree ||= t === "--recurse-paths" || /^-[A-Za-z0-9]*[rR]/.test(t);
      moves ||= t === "--move" || /^-[A-Za-z0-9]*m$/.test(t);
      if (/^-(?:[PbntsO]|tt|ds|-password|-temp-path|-suffixes|-split-size|-output-file|-out)$/.test(t)) i++;
    } else if (!inList) operands.push(args[i]);
    else without.push(t.replace(/^\.?\/|\/?\**$/g, ""));
  }
  add("edit", operands[0]);
  for (const w of operands.slice(1)) {
    add("read", w, tree, undefined, tree && !keeps ? without : undefined);
    if (moves) add("edit", w, tree);
  }
}

function curl(p: Parsed, add: Add): void {
  for (const [n, v] of p.options) {
    if (!v) continue;
    const at = (from: number) => add("read", { ...v, text: v.text.slice(from) });
    if (CURL_READS.has(n)) add("read", n === "E" || n.endsWith("cert") ? { ...v, text: v.text.replace(/:[^/]*$/, "") } : v); // file:password
    else if (n === "o" || n === "output") {
      const into = valueOf(p, "output-dir");
      add("edit", into ? { ...v, text: `${into.text}/${v.text}`, tilde: into.tilde } : v);
    } else if (CURL_WRITES.has(n)) add("edit", v);
    else if (n === "b" || n === "cookie") {
      if (!v.text.includes("=")) add("read", v);
    } else if (n === "H" || n === "header") {
      if (v.text[0] === "@") at(1);
    } else if (["d", "data", "data-ascii", "data-binary", "json"].includes(n)) {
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

function wget(c: ShellCommand, add: Add): void {
  const p = parseOptions(c.args, WGET);
  for (const [n, v] of p.options) {
    if (!v) continue;
    if (["O", "output-document", "o", "output-file", "a", "append-output", "save-cookies"].includes(n)) add("edit", v);
    else if (["i", "input-file", "post-file", "body-file", "certificate", "private-key", "ca-certificate", "load-cookies", "config"].includes(n)) add("read", v);
  }
  if (hasOption(p, "O", "output-document", "spider")) return;
  const into = valueOf(p, "P", "directory-prefix");
  for (const w of p.rest) {
    const name = path.posix.basename(w.text.replace(/^[a-z]+:\/\/|[?#].*$/gi, "")) || UNKNOWN;
    add("edit", word(`./${name}`), false, into ? wordDir(into, c.dir) : c.dir);
  }
}

/** Files whose contents a git command shows or packs: `<commit>:<path>`, and the paths given to diff, show, log -p, blame,
 *  grep and archive. */
/** Git commands that take the diff options, `--output=FILE` with them. */
export const GIT_DIFFS = new Set(["diff", "show", "log", "diff-tree", "diff-index", "diff-files", "whatchanged", "reflog", "range-diff", "format-patch"]);

function gitReads(c: ShellCommand, sub: string, add: Add): void {
  if (sub === "archive") {
    const p = parseOptions(c.args, { short: "o", long: ["output", "format", "prefix", "remote", "exec", "add-file"] });
    add("edit", valueOf(p, "o", "output"));
    if (hasOption(p, "remote", "l", "list")) return;
    add("read", valueOf(p, "add-file"));
    const paths = p.rest.slice(1);
    for (const w of paths.length ? paths : [word(".")]) add("read", w, true, c.dir, []);
    return;
  }
  if (sub === "grep") {
    const p = parseOptions(c.args, { short: "efABCmO", long: ["max-depth", "threads", "max-count", "context"] });
    add("read", valueOf(p, "f"));
    if (hasOption(p, "l", "L", "c", "q", "name-only", "files-with-matches", "files-without-match", "count", "quiet")) return;
    const given = hasOption(p, "e", "f") ? p.rest : p.rest.slice(1);
    for (const w of given) if (!w.text.startsWith(":") && w.text !== ".") add("read", { ...w, wild: /[*?[]/.test(w.text) }, true);
    return;
  }
  const blame = sub === "blame" || sub === "annotate";
  const dashes = c.args.findIndex((w) => w.text === "--");
  const p = parseOptions(dashes < 0 ? c.args : c.args.slice(0, dashes), GIT_DIFF);
  if (GIT_DIFFS.has(sub)) add("edit", valueOf(p, "output"));
  if (!blame && sub !== "show" && sub !== "diff" && sub !== "log" && sub !== "cat-file") return;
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
  // A whole folder is copied. What rsync is told by other rules than --exclude is not judged.
  const whole = name === "ditto" || hasOption(p, "r", "R", "a", "recursive", "archive") ? leftOut(p) : undefined;
  for (const w of sources) if (!remote(w)) add(name === "mv" ? "edit" : "read", w, name !== "install", from, name === "mv" || hasOption(p, "filter", "f", "exclude-from", "files-from", "include") ? undefined : whole);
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
