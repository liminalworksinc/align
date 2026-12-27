// The commands hidden inside other commands. An agent can run `align fleet resume-all` directly, or hand it to a
// program that runs it for it: a pseudo-terminal wrapper (`script -q /dev/null align ...`, `unbuffer`, `expect`), a
// terminal multiplexer that types it (`tmux send-keys`, `screen -X stuff`), or an interpreter given code as a string
// (`bash -c`, `python -c`, `node -e`, `perl -e`, `ruby -e`). nestedCommands returns those inner command texts so the
// mission guard, the outbound classifier and the v3 gate can judge each one as if it had been typed.
//
// Pure and import-light: only tree-writers.ts (itself import-free, for the GNU `g` prefix), loaded on hook paths.
// Nothing here runs or opens anything. Every wrapper is read with its own options, so an option's value is never
// taken for the command (`script -t 0 out.log cmd`,
// `tmux send-keys -t pane ...`). Interpreter code that is not shell (Python, JavaScript, Perl, Ruby, PHP, AppleScript,
// Tcl, awk) is returned as it is, and the command strings it hands to the operating system (`os.system("...")`,
// `pty.spawn([...])`, `execSync("...")`, Perl backticks, Tcl `spawn`) are returned as commands of their own.
//
// This is best effort, as the plan's known limits say: variables, aliases, command substitution and encoded text can
// hide a command. engine/commands.ts WRAPPERS and stripWrappers stay as they are (they feed commandPrefix).

import { gnuBase } from "./tree-writers.ts";

/** How many wrappers deep nestedCommands looks: the inner text of an inner text of an inner text. */
const MAX_DEPTH = 3;
/** At most this many inner texts per call, so a pathological command line cannot slow a hook down. */
const MAX_TEXTS = 200;
/** Substitutions nested deeper than this are read as plain text, so `$($($(...)))` cannot cost quadratic time. */
const MAX_FRAMES = 16;

/** Parentheses and braces open at once, and heredoc openers in all, past which a command is not read. */
const MAX_OPEN = 200;
const MAX_HEREDOC_OPENERS = 1000;
/** Commands in one line of shell past which it is not read. */
const MAX_COMMANDS = 2000;
/** Brace lists in one line of shell past which it is not read. */
const MAX_LISTS = 400;

/**
 * Whether a command holds more open parentheses, braces, heredocs, brace lists or commands than any real one. Each open one is followed to the
 * end of the text, so 16 KB of `((` kept the background service, and every hook waiting on it, busy for ten seconds. A
 * caller reports such a command as one it could not read.
 */
export function tooTangled(text: string): boolean {
  let open = 0;
  let heredocs = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 40 || c === 123) { // ( {
      if (++open > MAX_OPEN) return true;
    } else if (c === 41 || c === 125) { // ) }
      if (open > 0) open--;
    } else if (c === 60 && text.charCodeAt(i + 1) === 60) { // <<
      if (++heredocs > MAX_HEREDOC_OPENERS) return true;
      i++;
    }
  }
  return countsPast(text, MAX_COMMANDS);
}

/** Whether a brace that may start a list (`{a,b}`, not `${x}` or `{ cmd; }`) is at `i`. */
const isList = (text: string, i: number): boolean => text[i] === "{" && text[i - 1] !== "$" && !/\s/.test(text[i + 1] ?? " ");

/**
 * Whether the text holds more than `max` commands (or MAX_LISTS brace lists): runs of `;`, `|`, `&`, new lines and substitutions outside quotes and
 * heredoc bodies. Each reader does some work per command, so 64 KB of `a;` took it most of a second.
 */
function countsPast(text: string, max: number): boolean {
  if (text.length <= MAX_LISTS) return false;
  let n = 0;
  let open = false; // something was read since the last separator
  let lists = 0;
  const ends: { word: string; dash: boolean; quoted: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end >= 0) i = end;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      const end = text.indexOf("\n", i);
      if (end < 0) break;
      i = end - 1;
    } else if (c === '"') {
      // Commands in quotes are counted once a substitution is seen: `"$(a; b)"` runs them, `"a; b"` does not.
      let runs = false;
      const from = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "`" || (text[i] === "$" && text[i + 1] === "(")) {
          runs = true;
          if (++n > max) return true;
        } else if (runs && ((/[;|&\n]/.test(text[i]) && ++n > max) || (isList(text, i) && ++lists > MAX_LISTS))) return true;
      }
      // A quote that never closes: some readers read on as if it were not there, so what follows counts.
      if (i >= text.length) i = from;
    } else if (c === "`" || (c === "(" && i > 0 && "$<>".includes(text[i - 1]))) {
      if (++n > max) return true;
    } else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      const m = /^<<(-?)[ \t]*(["']?)([A-Za-z0-9_.-]+)\2/.exec(text.slice(i, i + 80));
      if (m) {
        ends.push({ word: m[3], dash: m[1] !== "", quoted: m[2] !== "" });
        i += m[0].length - 1;
      } else i++;
    } else if (c === "\n" && ends.length) {
      for (const e of ends.splice(0)) {
        // A body with no end is read as commands, which only counts more.
        let at = i;
        for (let line = i + 1; line > 0 && line <= text.length; line = text.indexOf("\n", line) + 1) {
          const next = text.indexOf("\n", line);
          const l = text.slice(line, next < 0 ? text.length : next);
          if ((e.dash ? l.replace(/^\t+/, "") : l) === e.word) { at = line + l.length - 1; break; }
          if (next < 0) break;
        }
        if (at === i) break;
        // An unquoted body runs its substitutions, so what is in it counts.
        const body = e.quoted ? "" : text.slice(i, at);
        if (/`|\$\(/.test(body)) for (let k = 0; k < body.length; k++) if ((";|&`(".includes(body[k]) && ++n > max) || (isList(body, k) && ++lists > MAX_LISTS)) return true;
        i = at;
      }
      open = false;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      if (open && ++n > max) return true;
      open = false;
    } else if (c !== " " && c !== "\t") {
      open = true;
      // A brace list (`{a,b}`): every reader writes its words out.
      if (isList(text, i) && ++lists > MAX_LISTS) return true;
    }
  }
  return false;
}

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
 * command it could not check (fail closed), since what lies past a cap was never read. `crowded`: at least one text was
 * dropped because MAX_TEXTS were already kept (a long script of `node -e` lines, not a deep one), so a refusal can say
 * which (F1-77).
 */
export function nestedCommandsInfo(cmd: string): { texts: string[]; truncated: boolean; crowded: boolean } {
  if (typeof cmd !== "string" || !cmd.trim()) return { texts: [], truncated: false, crowded: false };
  if (tooTangled(cmd)) return { texts: [], truncated: true, crowded: false };
  const out = new Collector();
  try {
    const info: ReadInfo = { open: false, bodies: [] };
    for (const simple of readShell(cmd, false, 0, info)) walk(simple, 0, out);
    // cmd.exe and PowerShell do not escape with a backslash: `C:\Windows\System32\cmd.exe /c ...` read the POSIX way
    // names no program. A line that looks like Windows is read the literal way too (the Collector keeps each text once).
    // The lines of a placed heredoc body do not count: a body line that ends in a backtick (a markdown code span or
    // fence in a README or a pull request body) is data, not a PowerShell continuation (F1-44).
    const plain = withoutBodies(cmd, info);
    if (looksWindows(plain)) for (const simple of readShell(cmd, true)) walk(simple, 0, out);
    // A heredoc Align cannot read the way every shell does: a delimiter it cannot read (heredocUnsure, R2-29), a body
    // with no terminator, a body line `EOF)` that bash 5 ends a `$(...)` at, or a heredoc of a substitution that closed
    // before its line break (bash 5 reads its body first, zsh and bash 3.2 give it none; ReadInfo). Each line is read on
    // its own too, so a quote in a body line hides no wrapper on the lines after it (R3-27, the outbound reader's rule).
    if (cmd.includes("\n") && cmd.includes("<<") && (info.open || heredocUnsure(cmd))) for (const simple of linesRead(cmd)) walk(simple, 0, out);
    // The line with its brace words expanded and zsh's forms read (altTexts, R3-7, R3-11, R3-12): each such reading
    // is a text of its own, so every reader judges it as typed, and its wrappers are followed too. Past altTexts' caps
    // the walk says it stopped early (fail closed).
    walkAlts(cmd, 0, out, plain);
  } catch {
    // A reader fault keeps what was found and says the rest was not read: the callers treat that as too deeply
    // wrapped to check, never as "nothing nested".
    out.truncated = true;
  }
  return { texts: out.texts, truncated: out.truncated, crowded: out.crowded };
}

/**
 * The other readings of a shell text (altTexts: brace words expanded, zsh's forms), each a text of its own and walked
 * at `depth`, so a shell text inside a wrapper (`bash -c 'rm {-rf,~}'`, `eval 'noglob git push'`) is read that way
 * too. Past altTexts' caps the walk says it stopped early (fail closed). `plain`: the text with its placed heredoc
 * bodies taken out (bodiesOut), on which the PowerShell readings are tested: a markdown code span or fence in a body
 * (a line that ends in a backtick, `` g`it ``-like text, an `if (...) {` snippet) is data, not PowerShell (F1-44).
 */
function walkAlts(text: string, depth: number, out: Collector, plain = text): void {
  const alts = altTexts(text);
  if (alts.truncated) out.truncated = true;
  for (const alt of alts.texts) {
    if (!out.add(alt)) continue;
    for (const simple of readShell(alt)) walk(simple, depth, out);
  }
  // PowerShell's backtick escapes read out (powershellAlt, R3-41): `g`it push` is a git push there.
  const ps = powershellAlt(text, plain);
  if (ps !== null && out.add(ps)) {
    for (const simple of readShell(ps)) walk(simple, depth, out);
    if (looksWindows(ps)) for (const simple of readShell(ps, true)) walk(simple, depth, out);
  }
  // A PowerShell statement's block that bash reads as part of a word (`if($x){git push}`, `& {git push}`): the line
  // with every brace a command break (psStatementBlocks, F1-41).
  const blocks = plain === text || PS_STATEMENT_BLOCK.test(plain) ? psStatementBlocks(text) : null;
  if (blocks !== null && out.add(blocks)) {
    for (const simple of readShell(blocks)) walk(simple, depth, out);
    if (looksWindows(blocks)) for (const simple of readShell(blocks, true)) walk(simple, depth, out);
  }
}

/** Variables of one text Collector.env keeps (the first ones set; a later value for a kept name replaces it). */
const ENV_VARS_MAX = 128;
/** Programs whose `NAME=value` arguments set (and export) shell variables. */
const ENV_SETTERS = new Set(["export", "declare", "typeset", "local", "readonly"]);

class Collector {
  readonly texts: string[] = [];
  /** Set when a text was dropped because the list was full, or a nested wrapper was past MAX_DEPTH. */
  truncated = false;
  /** Set when a text was dropped because the list held MAX_TEXTS already (many texts, however shallow; F1-77). */
  crowded = false;
  /**
   * Variables set or exported by earlier commands of the text (`export GIT_CONFIG_PARAMETERS=...; git p`, `P=push;
   * git --config-env=alias.p=P p`): git's aliases read them (gitAliasInner, R2-34). A child shell shares them too (fail
   * closed: an alias Align reads that git might not run only adds texts).
   */
  readonly env = new Map<string, string>();
  noteEnv(words: readonly string[]): void {
    for (const w of words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w);
      if (m && (this.env.has(m[1]) || this.env.size < ENV_VARS_MAX)) this.env.set(m[1], m[2]);
    }
  }
  private readonly seen = new Set<string>();
  get full(): boolean {
    return this.texts.length >= MAX_TEXTS;
  }
  add(text: string): boolean {
    const t = text.trim();
    if (!t || this.seen.has(t)) return false;
    if (this.full) {
      this.truncated = true;
      this.crowded = true;
      return false;
    }
    this.seen.add(t);
    this.texts.push(t);
    return true;
  }
}

// ---- Brace expansion (shared with commands.ts, outbound.ts, destructive.ts) ------------------------------------------

/** Words braceExpand gives at most for one word; later ones are left out (the first, a program's name, is always kept). */
export const BRACE_WORDS_MAX = 64;
/** Brace lists braceExpand follows inside one word (nested or one after another); past it the rest stay as written. */
const BRACE_DEPTH_MAX = 32;

/** One brace expression of a word: where it opens and closes, and the texts it stands for. */
interface BraceAt {
  readonly start: number;
  readonly end: number;
  readonly alts: string[];
}

const SEQ_NUM = /^([-+]?\d+)\.\.([-+]?\d+)(?:\.\.([-+]?\d+))?$/;
const SEQ_CHAR = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([-+]?\d+))?$/;

/** The words of a bash sequence expression (`1..3`, `a..e`, `01..10..2`), at most `max`; null when it is none. */
function braceSequence(inner: string, max = BRACE_WORDS_MAX): string[] | null {
  const n = SEQ_NUM.exec(inner);
  const ch = n ? null : SEQ_CHAR.exec(inner);
  const m = n ?? ch;
  if (!m) return null;
  const step = Math.max(1, Math.abs(Number(m[3] ?? 1)) || 1);
  const from = n ? Number(m[1]) : m[1].charCodeAt(0);
  const to = n ? Number(m[2]) : m[2].charCodeAt(0);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  const width = n && (/^[-+]?0\d/.test(m[1]) || /^[-+]?0\d/.test(m[2])) ? Math.max(m[1].replace(/^[-+]/, "").length, m[2].replace(/^[-+]/, "").length) : 0;
  const out: string[] = [];
  const dir = from <= to ? 1 : -1;
  for (let v = from; dir > 0 ? v <= to : v >= to; v += dir * step) {
    if (out.length >= max) break;
    if (!n) out.push(String.fromCharCode(v));
    else out.push(width ? `${v < 0 ? "-" : ""}${String(Math.abs(v)).padStart(width, "0")}` : String(v));
  }
  return out;
}

/**
 * The first brace expression of `w` bash expands: an unquoted `{` with its matching `}` and, between them at its own
 * level, a comma (a list) or a sequence. A `${...}` is a parameter, not a list. `raw`: quotes and backslashes are
 * followed, so a quoted brace or comma counts for nothing.
 */
function firstBrace(w: string, raw: boolean, max = BRACE_WORDS_MAX): BraceAt | null {
  // One pass, which stops at the first list that is complete: every open brace waits on a stack for its `}`, so a run
  // of unclosed ones costs no more than any other text (a scan from each brace to the end took seconds on 64 KB of
  // `{`). A `${...}` is on the stack too: its commas are its own. Of the lists that close, the one that starts first
  // counts.
  const open: { at: number; list: boolean; commas: number[] }[] = [];
  let best: BraceAt | null = null;
  let quote: null | "'" | '"' | "$'" = null;
  let dollar = -1; // where the last unquoted `$` is
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    if (raw) {
      if (quote === "'") {
        if (c === "'") quote = null;
        continue;
      }
      if (c === "\\") {
        i++;
        continue;
      }
      if (quote) {
        if (c === (quote === '"' ? '"' : "'")) quote = null;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (c === "$" && w[i + 1] === "'") {
        quote = "$'";
        i++;
        continue;
      }
    }
    if (c === "$") dollar = i;
    if (c === "{") {
      open.push({ at: i, list: !(i > 0 && dollar === i - 1), commas: [] });
      continue;
    }
    const top = open.at(-1);
    if (!top) continue;
    if (c === ",") top.commas.push(i);
    if (c !== "}") continue;
    open.pop();
    if (top.list && (!best || top.at < best.start)) {
      if (top.commas.length) {
        const alts: string[] = [];
        let from = top.at + 1;
        for (const k of [...top.commas, i]) {
          alts.push(w.slice(from, k));
          from = k + 1;
        }
        best = { start: top.at, end: i, alts };
      } else {
        const seq = braceSequence(w.slice(top.at + 1, i), max);
        if (seq) best = { start: top.at, end: i, alts: seq };
      }
    }
    if (best && !open.length) return best;
  }
  return best;
}

/**
 * The words bash makes of one word by brace expansion: a list (`{a,b}`, nested lists too) or a sequence (`{1..3}`,
 * `{a..e}`, `{01..9..2}`), with the text before and after it (`x{a,b}y` is `xay xby`), every list or sequence of the
 * word expanded, in bash's order (`{a,b}{c,d}` is `ac ad bc bd`). Empty results are dropped, as bash drops them. Null
 * when the word holds none: `${...}` is a parameter, and `{}`, `{a}` and an unclosed `{` stay as written. `raw`: the
 * word as written, so a quoted or backslash-escaped brace or comma counts for nothing and each result keeps its quotes;
 * otherwise every character is literal (a reader that removed the quotes already: it may read a quoted list as one,
 * which can only show it more commands). At most BRACE_WORDS_MAX results.
 */
export function braceExpand(word: string, raw = false): string[] | null {
  return braceWords(word, raw, BRACE_WORDS_MAX)?.words ?? null;
}

/**
 * braceExpand with whether it stopped before bash would (`truncated`): past BRACE_WORDS_MAX words (a word that makes
 * exactly BRACE_WORDS_MAX words is complete, F1-3 and F1-25), or with a brace list still unexpanded past
 * BRACE_DEPTH_MAX lists or BRACE_STEPS_MAX steps (`{,{,{,...cmd}}}` 33 deep, F1-12; bash expands any depth). A cut
 * word is kept as far as it was expanded. Null as braceExpand.
 */
export function braceExpandInfo(word: string, raw = false): { words: string[]; truncated: boolean } | null {
  const all = braceWords(word, raw, BRACE_WORDS_MAX + 1);
  if (!all) return null;
  return all.words.length > BRACE_WORDS_MAX ? { words: all.words.slice(0, BRACE_WORDS_MAX), truncated: true } : { words: all.words, truncated: all.cut };
}

/**
 * Expansion steps braceWords takes for one word. A word whose lists make only empty words (`{,}{,}{,}...`, every
 * result dropped) would otherwise take 2^BRACE_DEPTH_MAX steps; BRACE_WORDS_MAX words BRACE_DEPTH_MAX lists deep take
 * about 2,100.
 */
const BRACE_STEPS_MAX = 4096;
/** Characters written out for one word, so a list inside a very long word is cut (and said to be) after a few copies. */
const BRACE_CHARS_MAX = 48 * 1024;

/** The body of braceExpand: at most `max` words, and whether a list was left unexpanded (depth or step cap). */
function braceWords(word: string, raw: boolean, max: number): { words: string[]; cut: boolean } | null {
  if (typeof word !== "string" || !word.includes("{")) return null;
  const first = firstBrace(word, raw, max);
  if (!first) return null;
  const out: string[] = [];
  let steps = 0;
  let chars = 0;
  let cut = false;
  const expand = (w: string, at: BraceAt | null, depth: number): void => {
    if (out.length >= max) return;
    // Past either cap the word is kept as far as it was expanded, and the reading says it was cut.
    if (at && (depth >= BRACE_DEPTH_MAX || ++steps > BRACE_STEPS_MAX)) {
      cut = true;
      at = null;
    }
    if (!at) {
      if (w !== "") out.push(w);
      return;
    }
    const pre = w.slice(0, at.start);
    const post = w.slice(at.end + 1);
    for (const alt of at.alts) {
      if (out.length >= max || steps > BRACE_STEPS_MAX) return;
      const next = pre + alt + post;
      // Only the long ones are left out, so `{<60 KB of text>,src}` still names src.
      if (chars + next.length > BRACE_CHARS_MAX) {
        cut = true;
        continue;
      }
      chars += next.length;
      expand(next, firstBrace(next, raw, max), depth + 1);
    }
  };
  expand(word, first, 0);
  if (cut && !out.length) out.push(word);
  return { words: out, cut };
}

// ---- Reading a shell command line ----------------------------------------------------------------------------------

/** One simple command: its words with quotes removed, the text it reads on stdin, and the command piped into it. */
interface Simple {
  words: string[];
  /** Each word as written (quotes and backslashes kept), when the reader saw it; parallel to words. */
  raws?: string[];
  stdin: string | null;
  pipeIn: Simple | null;
  /**
   * For the `}` that closes a `{ ...; }` group: the commands inside the group, whose output is the group's output
   * (`{ echo 'rm -rf ~'; } | bash`, R2-36).
   */
  group?: Simple[];
  /** Read inside arithmetic (`(( ... ))`, `for (( ... ))`): bash evaluates its words as an expression (arithInners). */
  arith?: true;
  /**
   * Read inside a `[[ ... ]]`, which readShell splits at its `&&`, `||` and parentheses: each of its words is an operand
   * of the test (arithInners, F1-54).
   */
  cond?: true;
  /**
   * Read where the readers that split a line into commands (splitOps, gateSegments) do not split it: inside a backtick
   * substitution, a `$(...)` within double quotes, a funsub `${ ...; }`, a backtick in a `${...}`, or a substitution in
   * a heredoc body, and anything inside those (F1-33). sourcedTexts leaves these out, so its k-th entry is the k-th
   * `source` command such a reader sees.
   */
  hidden?: true;
}

/** Commands of one `{ ...; }` group readShell keeps for its output. */
const GROUP_COMMANDS_MAX = 32;
/** The words that open a group, an if, a loop or a case whose output is that of its commands (R3-53). */
const GROUP_OPENERS = new Set(["{", "if", "while", "until", "for", "select", "case"]);
/** The words that close one. */
const GROUP_CLOSERS = new Set(["}", "fi", "done", "esac"]);

interface Frame {
  cmd: Simple;
  word: string;
  started: boolean;
  quote: '"' | null;
  /** The line itself, or a `$(...)` or process substitution (a backtick substitution is read as a text of its own). */
  kind: "top" | "paren";
  open: number;
  hereString: boolean;
  /** The next word is a redirect target, not an argument; "input" when it is the file stdin is read from. */
  skipTarget: boolean | "input";
  /** The simple commands this frame finished (for a substitution, what it runs). */
  made: Simple[];
  /** Where the current word starts in the text, for its raw form. */
  wstart: number;
  /**
   * Parentheses of arithmetic open in this frame (`$((`, `((`, `for ((`): a `<<` inside is a shift, never a heredoc.
   * Their words are still read as commands (bash reads `((cmd); cmd)` as subshells when it is not arithmetic).
   */
  arith: number;
  /** The case statements open in this frame (caseWord, caseOp): a pattern's `)` closes no substitution (R3-17). */
  track: CaseTrack;
  /**
   * Heredocs opened in this frame whose bodies are not read yet: bash reads them at a line break of this frame, never at
   * one inside a `$(...)` opened after them (R3-19).
   */
  own: PendingHeredoc[];
  /**
   * Heredocs of substitutions that closed in this frame before their own line break: bash 5.2 and later read their
   * bodies at this frame's next line break, before `own` (scanHeredocs). zsh and bash 3.2 give them no lines of this
   * text, so readShell reports the reading as unsure (ReadInfo.open).
   */
  moved: PendingHeredoc[];
  /** Where each `( ... )` subshell open in this frame starts in `made` (its commands make its output, R3-53). */
  subs: number[];
  /** The commands of a subshell that just closed, for a `|` right after its `)`: they make the pipe's input (R3-53). */
  closed: Simple[] | null;
  /** `[[ ... ]]` tests open in this frame: the commands read until their `]]` are its operands (Simple.cond, F1-54). */
  cond: number;
  /** The commands of this frame are Simple.hidden: a `$(...)` opened within double quotes, or inside such a frame. */
  hidden: boolean;
}

/** What readShell could not read the way every shell does; nestedCommandsInfo then also reads each line on its own. */
interface ReadInfo {
  /**
   * A heredoc body with no terminator, a body line in a `$(...)` that starts with the delimiter and has a `)` later
   * (bash 5 ends the heredoc and the substitution there, `EOF)`), a heredoc of a substitution that closed before its
   * line break (shells read it differently), or a quote or substitution still open at the end.
   */
  open: boolean;
  /**
   * Where the heredoc bodies of the text read at depth 0 lie, each placed body from its first line through its
   * terminator line ([start, end) in the text), when the caller wants them: a body is data unless a program reads it,
   * so a Windows-looking line inside one (a markdown span or fence that ends in a backtick) does not make the whole
   * text read the Windows way (bodiesOut, F1-44).
   */
  bodies?: [number, number][];
}

/**
 * `text` with the spans of its placed heredoc bodies (ReadInfo.bodies, from readShell(text, false, 0, info)) taken out,
 * or as written when a heredoc was not placed the way every shell reads it (ReadInfo.open, heredocUnsure): fail closed.
 */
function withoutBodies(text: string, info: ReadInfo): string {
  return info.open || heredocUnsure(text) ? text : bodiesOut(text, info.bodies);
}

/** `text` with the spans of placed heredoc bodies (ReadInfo.bodies) taken out. */
function bodiesOut(text: string, spans: readonly [number, number][] | undefined): string {
  if (!spans?.length) return text;
  let out = "";
  let at = 0;
  for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (s < at) continue;
    out += text.slice(at, s);
    at = e;
  }
  return out + text.slice(at);
}

interface PendingHeredoc {
  delim: string;
  stripTabs: boolean;
  target: Simple;
  /** The delimiter is unquoted: bash runs the substitutions in the body (heredocSubstitutions). */
  expands: boolean;
  /** Opened in a `$(...)` or a process substitution: a body line `EOF)` ends it in bash 5 (ReadInfo.open). */
  comsub: boolean;
}

/** How deep readShell reads the substitutions of heredoc bodies and `${...}` (each a text of its own); past it, a fault. */
const MAX_READ_DEPTH = 8;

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

// ---- Expansions, case statements and heredoc delimiters (shared with commands.ts, outbound.ts, destructive.ts) -------

/** Where a `case` statement stands: its word comes next, then `in`, then a pattern list, then an item's commands. */
export type CaseState = "word" | "in" | "pattern" | "body";

/**
 * The case statements open in one command context (a `$(...)` or a process substitution), innermost last, and whether
 * the next word is in command position, where `case` and `esac` are reserved words. bash ends a case pattern with a
 * `)` that closes nothing, so a reader that counts parentheses to find where a substitution ends must know when it is
 * in a pattern list (`$(case "$x" in a) cat <<EOF;; esac)`).
 */
export interface CaseTrack {
  cmdPos: boolean;
  cases: CaseState[];
}

/** A fresh CaseTrack: a new command context starts in command position. */
export const newCaseTrack = (): CaseTrack => ({ cmdPos: true, cases: [] });

/** Characters that end a word: bash's blanks (space and tab), the newline and the metacharacters. A carriage return is not one. */
export const WORD_BREAK: ReadonlySet<string> = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
/** Characters a plain word (one that can be a reserved word) does not hold: WORD_BREAK, quotes, expansions and escapes. */
const PLAIN_STOP: ReadonlySet<string> = new Set([...WORD_BREAK, "'", '"', "`", "\\", "$"]);
/** Reserved words after which the next word is still in command position. */
const CASE_LEADS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "{", "!", "time"]);

/**
 * At the start of an unquoted word at `i` (in a context `t` tracks): update `t` for that word. Returns the index just
 * after the word when it is plain (no quote, expansion, escape or metacharacter in it), so the caller may skip it; -1
 * when the caller must read it character by character. Only a plain word in command position is a reserved word, so
 * `$(grep -c case x)` opens no case statement.
 */
export function caseWord(text: string, i: number, t: CaseTrack): number {
  let j = i;
  while (j < text.length && !PLAIN_STOP.has(text[j])) j++;
  const plain = j > i && (j >= text.length || WORD_BREAK.has(text[j]));
  const w = plain ? text.slice(i, j) : null;
  const top = t.cases.length - 1;
  const state = top >= 0 ? t.cases[top] : null;
  const atCommand = t.cmdPos;
  t.cmdPos = false;
  if (state === "word") t.cases[top] = "in";
  else if (state === "in") {
    if (w === "in") t.cases[top] = "pattern";
    else t.cases.pop(); // no `in`: not a case statement Align can follow (bash refuses it)
  } else if (state === "pattern") {
    if (w === "esac") t.cases.pop();
  } else if (atCommand && w === "case") t.cases.push("word");
  else if (atCommand && w === "esac" && state === "body") t.cases.pop();
  else t.cmdPos = atCommand && w !== null && CASE_LEADS.has(w);
  return plain ? j : -1;
}

/**
 * At an unquoted operator character at `i` (`;`, `&`, `|`, `(`, `)` or a newline) in a context `t` tracks: update `t`.
 * Returns how many characters are case syntax the caller must skip (they open and close nothing): the `)` that ends a
 * pattern list, the `(` that may open one, a `|` between patterns, and the `;;`, `;&` or `;;&` that ends an item. 0 when
 * the character is the caller's to read.
 */
export function caseOp(text: string, i: number, t: CaseTrack): number {
  const c = text[i];
  const top = t.cases.length - 1;
  const state = top >= 0 ? t.cases[top] : null;
  if (state === "pattern") {
    if (c === ")") {
      t.cases[top] = "body";
      t.cmdPos = true;
      return 1;
    }
    return c === "(" || c === "|" ? 1 : 0;
  }
  if (c === ";" && state === "body" && (text[i + 1] === ";" || text[i + 1] === "&")) {
    t.cases[top] = "pattern";
    t.cmdPos = true;
    return text[i + 1] === ";" && text[i + 2] === "&" ? 3 : 2;
  }
  if (c === ";" || c === "&" || c === "|" || c === "(" || c === "\n") t.cmdPos = true;
  return 0;
}

/** A heredoc opened in a `$(...)` that expansionEnd reads, whose body is not read yet. */
interface ExpansionHeredoc {
  delim: string;
  dash: boolean;
  quoted: boolean;
}

/** One context of expansionEnd's reading. */
interface ExpansionFrame {
  /**
   * `paren`: `$(...)` (`$((...))` too); `funsub`: bash 5.3's `${ cmd; }` or `${| cmd; }`, read as a `$(...)` that
   * closes at a `}` in command position; `brace`: `${...}`; `tick`: a backtick substitution; `bracket`: `$[...]`.
   */
  kind: "paren" | "funsub" | "brace" | "tick" | "bracket";
  /** The index of its `$` (or backtick): where the memo records its end (TextMemo, F1-1). */
  start: number;
  quote: null | "'" | '"';
  depth: number;
  track: CaseTrack | null;
  /** Parentheses of arithmetic open in a paren frame (`$((`, `((`): a `<<` inside is a shift, never a heredoc. */
  arith: number;
  /** Heredocs opened in a paren frame (or moved up from one that closed inside it); bodies are read at its next line break. */
  heredocs: ExpansionHeredoc[];
  /** `{ ...; }` groups open in a funsub frame: the `}` that closes one does not close the funsub. */
  braces: number;
}

/**
 * Whether bash 5.3's command substitution in the current shell starts at `i`: `${` followed by a blank, a newline or
 * `|` (`${ cmd; }`, `${| cmd; }`). It runs its commands, in double quotes too. bash 5.2 and older, zsh and sh refuse
 * it, so reading it as a substitution only adds a reading (R3-8).
 */
export function funsubAt(text: string, i: number): boolean {
  if (text[i] !== "$" || text[i + 1] !== "{") return false;
  const n = text[i + 2];
  return n === " " || n === "\t" || n === "\n" || n === "|";
}

/** The command text of the funsub at `at` (funsubAt) whose closing `}` is at `end`: what lies between, `|` left out. */
export function funsubText(text: string, at: number, end: number): string {
  return text.slice(at + (text[at + 2] === "|" ? 3 : 2), end);
}

/**
 * The index of the character that closes the expansion starting at `at`: a `$(...)` (`$((...))` too), a `${...}`, a
 * `$[...]` or a backtick substitution. Each `$(...)` and `${...}` has its own quoting, so a double quote inside one
 * (`"$(echo "it's")"`, `"${x:-"it's"}"`) opens a string of its own instead of closing the one around it; expansions
 * inside are followed, a `#` comment in a `$(...)` runs to its line's end, and a case pattern's `)` closes nothing. A
 * `${...}` ends at its first unquoted `}`: bash does not count a plain `{` inside one (`"${x:-{}"` is `{`, R3-6). A
 * heredoc opened in a `$(...)` has its body read at the substitution's next line break, so a quote in a body line
 * (`git commit -m "$(cat <<'EOF'` + `it's` + `EOF` + `)"`) opens nothing (R3-5); a `<<` in arithmetic (`$((1<<2))`,
 * `$[1<<2]`) is a shift. A backtick substitution ends at the next backtick that is not escaped, as bash reads it.
 * bash 5.3's `${ cmd; }` and `${| cmd; }` (funsubAt) are read as a `$(...)` that ends at a `}` in command position
 * (R3-8). `text.length` when it never closes (bash refuses such a line).
 *
 * Every expansion that closes is recorded in the text's memo (TextMemo), with the heredocs it hands up, and a later
 * reading of the same text skips one it already read: an expansion's reading depends on nothing outside it. Without
 * that, each nesting level read all the levels inside it again (F1-1).
 */
export function expansionEnd(text: string, at: number): number {
  const memo = textMemo(text);
  const known = memo.ends.get(at);
  if (known !== undefined) return known.end;
  const stack: ExpansionFrame[] = [];
  const open = (kind: ExpansionFrame["kind"], start: number): ExpansionFrame => {
    const command = kind === "paren" || kind === "funsub";
    const f: ExpansionFrame = { kind, start, quote: null, depth: 0, track: command ? newCaseTrack() : null, arith: 0, heredocs: [], braces: 0 };
    stack.push(f);
    return f;
  };
  /**
   * Close the frame on top, whose closing character is at `end`; its heredocs not read yet move to a `$(...)` around it
   * (bash reads them at that one's line break). The memo keeps where it closed and what it handed up.
   */
  const close = (end: number): void => {
    const done = stack.pop() as ExpansionFrame;
    memo.ends.set(done.start, { end, heredocs: [...done.heredocs] });
    handUp(done.heredocs);
  };
  /** Heredocs of a closed frame to the frame on top, when that is a `$(...)` or a funsub. */
  const handUp = (heredocs: readonly ExpansionHeredoc[]): void => {
    const up = stack[stack.length - 1];
    if (up && (up.kind === "paren" || up.kind === "funsub") && heredocs.length) up.heredocs.push(...heredocs);
  };
  /** Open the substitution or expansion whose `$` (or backtick) is at `k`; returns the index after its opening characters. */
  const openAt = (k: number): number => {
    if (text[k] === "`") {
      open("tick", k);
      return k + 1;
    }
    const n = text[k + 1];
    if (funsubAt(text, k)) {
      open("funsub", k);
      return k + (text[k + 2] === "|" ? 3 : 2);
    }
    if (n === "{") {
      open("brace", k);
      return k + 2;
    }
    if (n === "[") {
      open("bracket", k);
      return k + 2;
    }
    const f = open("paren", k);
    // `$((`: arithmetic (a `<<` inside is a shift); its parentheses are counted as before. One bash does not close with
    // `))` is a `$(` whose first command is a subshell (arithmeticAt, R3-25).
    if (text[k + 2] === "(" && arithmeticAt(text, k + 1)) {
      f.arith = 1;
      f.depth = 1;
      return k + 3;
    }
    return k + 2;
  };
  /**
   * At the line break at `nl` in a paren frame: read the bodies of its heredocs, each up to a line that is exactly its
   * delimiter (after leading tabs for `<<-`; a backslash-newline joined first when the delimiter is unquoted, as bash
   * does). bash 5 also ends one at a line that starts with the delimiter and has a `)` later on it (`EOF)`): reading
   * stops there and goes on from just after the delimiter. A body with no terminator is not one Align can place (a
   * stored command cut short, or a text whose bodies were already taken out, `<<HEREDOC`): the lines after the line
   * break are then read as they stand, so they hide nothing (fail closed). Returns the index to read from next.
   */
  const bodies = (f: ExpansionFrame, nl: number): number => {
    let pos = nl + 1;
    const due = f.heredocs;
    f.heredocs = [];
    for (const h of due) {
      for (;;) {
        if (pos >= text.length) return nl + 1;
        const read = heredocLine(text, pos, !h.quoted);
        const tabs = h.dash ? /^\t*/.exec(read.line)![0].length : 0;
        const line = read.line.slice(tabs);
        if (line === h.delim) {
          pos = read.next;
          break;
        }
        const joined = read.next !== pos + read.line.length + 1;
        if (!joined && line.startsWith(h.delim) && line.includes(")", h.delim.length)) return pos + tabs + h.delim.length;
        pos = read.next;
      }
    }
    return Math.min(pos, text.length);
  };
  let i = openAt(at);
  while (i < text.length) {
    const f = stack[stack.length - 1];
    const c = text[i];
    if (f.kind === "tick") {
      if (c === "\\") i += 2;
      else {
        if (c === "`") {
          close(i);
          if (!stack.length) return i;
        }
        i++;
      }
      continue;
    }
    if (f.quote === "'") {
      if (c === "'") f.quote = null;
      i++;
      continue;
    }
    if (f.track && f.arith === 0 && f.quote === null && c !== "#" && !WORD_BREAK.has(c) && (i === 0 || WORD_BREAK.has(text[i - 1]))) {
      // A funsub ends at a `}` in command position (`${ cmd; }`, `${ cmd;}`, `"A${ cmd; }B"`), unless it closes a
      // `{ ...; }` group opened inside it.
      if (f.kind === "funsub" && f.track.cmdPos && c === "}") {
        if (f.braces === 0) {
          close(i);
          if (!stack.length) return i;
          i++;
          continue;
        }
        f.braces--;
      } else if (f.kind === "funsub" && f.track.cmdPos && c === "{" && (i + 1 >= text.length || WORD_BREAK.has(text[i + 1]))) f.braces++;
      const j = caseWord(text, i, f.track);
      if (j > i) {
        i = j;
        continue;
      }
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`" || (c === "$" && (text[i + 1] === "(" || text[i + 1] === "{" || text[i + 1] === "["))) {
      // One already read (by arithmeticAt, or an earlier call): skipped as if read again, its heredocs handed up.
      const seen = memo.ends.get(i);
      if (seen !== undefined) {
        handUp(seen.heredocs);
        i = seen.end + 1;
        continue;
      }
      i = openAt(i);
      continue;
    }
    if (c === "$" && text[i + 1] === "'" && f.quote === null) {
      i = dollarQuoteEnd(text, i + 2) + 1;
      continue;
    }
    if (f.quote === '"') {
      if (c === '"') f.quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      f.quote = c;
      i++;
      continue;
    }
    if (f.kind === "paren" || f.kind === "funsub") {
      if (c === "#" && (i === 0 || WORD_BREAK.has(text[i - 1]))) {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }
      const skip = f.track && f.arith === 0 ? caseOp(text, i, f.track) : 0;
      if (skip) {
        i += skip;
        continue;
      }
      if (c === "\n" && f.heredocs.length) {
        i = bodies(f, i);
        continue;
      }
      if (c === "<" && text[i + 1] === "<" && f.arith === 0) {
        if (text[i + 2] === "<") {
          i += 3;
          continue;
        }
        // A heredoc opener: its body is read at this substitution's next line break. One whose delimiter Align cannot
        // read is no heredoc here (the lines after it are read as they stand).
        const w = heredocWord(text, i + 2);
        if (w && !w.unsure) f.heredocs.push({ delim: w.delim, dash: w.dash, quoted: w.quoted });
        i = w ? Math.max(w.end, i + 2) : i + 2;
        continue;
      }
      if (c === "(") {
        f.depth++;
        if (f.arith > 0) f.arith++;
        else if (text[i + 1] === "(" && arithmeticAt(text, i)) {
          // `((`: arithmetic, where a `<<` is a shift (only when bash finds its `))`, arithmeticAt, R3-23).
          f.arith = 2;
          f.depth++;
          i++;
        }
      } else if (c === ")") {
        if (f.arith > 0) f.arith--;
        if (f.depth > 0) f.depth--;
        else if (f.kind === "paren") {
          close(i);
          if (!stack.length) return i;
        }
      }
    } else if (f.kind === "bracket") {
      if (c === "[") f.depth++;
      else if (c === "]") {
        if (f.depth > 0) f.depth--;
        else {
          close(i);
          if (!stack.length) return i;
        }
      }
    } else if (c === "}") {
      close(i);
      if (!stack.length) return i;
    }
    i++;
  }
  return text.length;
}

/**
 * Whether the `((` at `at` (in `((...))`, `for ((`, or the `((` of `$((`) is arithmetic, as bash decides it: bash reads
 * to the `)` that matches the second `(`, quotes and expansions followed, and takes the text as arithmetic only when
 * another `)` comes right after it. Otherwise it is two subshells (`((echo a); cat <<EOF`) or, after a `$`, a command
 * substitution that starts with a subshell (`$((rm -rf ~) )`), and a `<<` inside is a heredoc opener (R3-23, R3-25).
 * True when the text ends first (bash refuses the line; read as arithmetic, as before).
 *
 * arithmeticAt and expansionEnd call each other (an expansion inside the `((` is skipped with expansionEnd, whose
 * `$((` asks arithmeticAt again), so without a memo each nested `$((` doubled the work: 22 levels took seconds, past
 * the hook's time limit, and the hook let the call through (F1-1). Each answer is kept in the text's memo (TextMemo).
 */
export function arithmeticAt(text: string, at: number): boolean {
  const memo = textMemo(text);
  const known = memo.arith.get(at);
  if (known !== undefined) return known;
  const answer = arithmeticScan(text, at);
  memo.arith.set(at, answer);
  return answer;
}

/**
 * What arithmeticAt and expansionEnd found in one text, by index: whether the `((` there is arithmetic, and where the
 * expansion that starts there closes with the heredocs it hands up when it closes. Both are pure functions of the text,
 * so an answer never goes stale.
 */
interface TextMemo {
  readonly arith: Map<number, boolean>;
  readonly ends: Map<number, { readonly end: number; readonly heredocs: readonly ExpansionHeredoc[] }>;
}
/** Texts whose memo is kept: a reading nests in one text, and a few readers alternate between texts. */
const MEMO_TEXTS = 8;
/** The memo of each text read last; the oldest text is dropped first. */
const textMemos = new Map<string, TextMemo>();

/**
 * The text read last and its memo. Two equal strings that are separate objects are compared character by character, on
 * every lookup: a 64 KB line of backticks took over a second. Holding the caller's own string makes the next lookup
 * a comparison of one object with itself.
 */
let lastText: string | undefined;
let lastMemo: TextMemo | undefined;

/** The memo of `text`, made empty when it is not kept. */
function textMemo(text: string): TextMemo {
  if (lastMemo === undefined || text !== lastText) lastMemo = keptMemo(text);
  lastText = text;
  return lastMemo;
}

/** The memo kept for `text`, or a new one. */
function keptMemo(text: string): TextMemo {
  let memo = textMemos.get(text);
  if (memo === undefined) {
    if (textMemos.size >= MEMO_TEXTS) textMemos.delete(textMemos.keys().next().value as string);
    memo = { arith: new Map(), ends: new Map() };
    textMemos.set(text, memo);
  }
  return memo;
}

/** arithmeticAt without its memo. */
function arithmeticScan(text: string, at: number): boolean {
  let depth = 1;
  let quote: null | "'" | '"' = null;
  for (let k = at + 2; k < text.length; k++) {
    const c = text[k];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") {
      k++;
      continue;
    }
    if (c === "`" || (c === "$" && (text[k + 1] === "(" || text[k + 1] === "{" || text[k + 1] === "["))) {
      k = expansionEnd(text, k);
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text[k + 1] === ")";
  }
  return true;
}

/**
 * Whether a command substitution `$(` starts at `i`: a `$(` that is not `$((` arithmetic, or a `$((` bash does not close
 * with `))` (`$((rm -rf ~) )` runs `rm -rf ~` in a subshell, arithmeticAt, R3-25).
 */
export function commandSubAt(text: string, i: number): boolean {
  return text[i] === "$" && text[i + 1] === "(" && (text[i + 2] !== "(" || !arithmeticAt(text, i + 1));
}

/**
 * Whether the backtick at `at`, outside quotes, opens a substitution that closes: bash reads it to the next backtick
 * that is not escaped (expansionEnd). A backtick that never closes is read as an ordinary character (bash refuses the
 * line; a PowerShell line continuation, `` Remove-Item ` ``, is one), so the lines after it stay commands.
 */
export function closedBacktick(text: string, at: number): boolean {
  return text[at] === "`" && expansionEnd(text, at) < text.length;
}

/**
 * The command text of a backtick substitution as bash runs it, from the text between its backticks: a backslash before
 * a backslash, a backtick or a `$` is removed (`` `echo \\'` `` runs `echo \'`), and inside double quotes one before a
 * double quote too. Any other backslash stays (R3-9).
 */
export function backtickText(inner: string, dquoted = false): string {
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    const n = inner[i + 1];
    if (c === "\\" && n !== undefined && (n === "\\" || n === "`" || n === "$" || (dquoted && n === '"'))) {
      out += n;
      i++;
    } else out += c;
  }
  return out;
}

/**
 * Where the `$(...)` and backtick substitutions in `text` between `from` and `to` start: those at the top level of that
 * range (the ones nested in them are theirs), outside single quotes. `$((...))` arithmetic and `${...}` are read
 * through, so a substitution inside one is found (`${x:-$(cmd)}`).
 */
export function expansionStarts(text: string, from: number, to: number): number[] {
  const out: number[] = [];
  let quote: null | "'" | '"' = null;
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    // A funsub (`${ cmd; }`, R3-8) runs its commands as a `$(...)` does.
    if (commandSubAt(text, i) || c === "`" || funsubAt(text, i)) {
      out.push(i);
      i = expansionEnd(text, i);
      continue;
    }
    if (c === "$" && text[i + 1] === "'" && quote === null) i = dollarQuoteEnd(text, i + 2);
    else if (c === '"') quote = quote ? null : '"';
    else if (c === "'" && quote === null) quote = "'";
  }
  return out;
}

/**
 * The inner texts of the `$(...)` and backtick substitutions bash runs in the body of a heredoc whose delimiter is not
 * quoted. There a quote is an ordinary character (`don't`, `'$(cmd)'` runs cmd) and a backslash escapes only `$`, a
 * backtick, a backslash and a newline. Inside a substitution the usual quoting holds (expansionEnd). `$((...))`
 * arithmetic and `${...}` are read through. In order, outermost only (a reader reads each text as a command line).
 */
export function heredocSubstitutions(body: string): string[] {
  const out: string[] = [];
  if (typeof body !== "string" || (!body.includes("$(") && !body.includes("`") && !body.includes("${"))) return out;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      if ("$`\\\n".includes(body[i + 1] ?? "")) i++;
      continue;
    }
    // bash 5.3 runs a funsub in the body too (`${ cmd; }`, R3-8).
    const funsub = funsubAt(body, i);
    if (commandSubAt(body, i) || c === "`" || funsub) {
      const end = expansionEnd(body, i);
      const inner = funsub ? funsubText(body, i, end) : body.slice(i + (c === "`" ? 1 : 2), end);
      if (inner.trim()) out.push(inner);
      i = end;
    }
  }
  return out;
}

/**
 * Whether `text` holds a heredoc opener whose delimiter word Align cannot read the way bash does (heredocWord null or
 * unsure: `<<$(x y)`, an open quote). The heredoc readers here and in outbound.ts then read the lines after it as
 * commands, and a quote in one of them (the apostrophe of a body line, `it's`) would cover the rest of the text: the
 * caller also reads each line on its own (R2-29). A `<<` inside quotes counts too, which only adds a reading.
 */
export function heredocUnsure(text: string): boolean {
  if (typeof text !== "string" || !text.includes("\n")) return false;
  for (let i = text.indexOf("<<"); i >= 0; i = text.indexOf("<<", i + 2)) {
    if (text[i + 2] === "<") {
      i++;
      continue;
    }
    const w = heredocWord(text, i + 2);
    if (w === null || w.unsure) return true;
  }
  return false;
}

// ---- Other readings of a command line: brace words and zsh -----------------------------------------------------------

/** How many substitutions deep altTexts rewrites a text (`$(...)` in `$(...)`); deeper ones stay as written. */
const ALT_DEPTH_MAX = 4;
/** Brace words altTexts expands per reading; the words after it stay as written and the reading says `truncated`. */
const ALT_BRACE_WORDS_MAX = 256;
/**
 * zsh precommand modifiers: the command after one runs as if typed alone (`noglob git push`, `nocorrect rm -rf ~`,
 * `- cmd` runs cmd as a login command).
 */
const ZSH_PRECOMMANDS: ReadonlySet<string> = new Set(["noglob", "nocorrect", "-"]);
/** Words after which the next word is still in command position (reserved words and the wrappers every reader skips). */
const ALT_LEADS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "}", "time", "coproc", "builtin",
  "command", "exec", "sudo", "doas", "env", "nohup", "nice", "xargs"]);
/** Reserved words that open a condition or a list zsh may end with a `{ ... }` body (`while cond { ...; }`, `for x in a b { ...; }`). */
const ZSH_HEADS: ReadonlySet<string> = new Set(["while", "until", "if", "elif", "for", "foreach", "select", "repeat"]);
/** The closing delimiter of a zsh glob qualifier `e` string for an opening one (any other character closes itself). */
const QUAL_CLOSE: Readonly<Record<string, string>> = { "[": "]", "{": "}", "<": ">", "(": ")" };
/** Reserved words whose condition zsh may end with a `[[ ... ]]` and follow with the body directly (`if [[ c ]] cmd`, F1-9). */
const ZSH_COND_HEADS: ReadonlySet<string> = new Set(["if", "elif", "while", "until"]);

/** The index after the quote, escape or nothing at `j` in `s`: a quoted string is skipped whole (unclosed: to the end). */
function skipQuoted(s: string, j: number): number {
  const c = s[j];
  if (c === "\\") return Math.min(j + 2, s.length);
  if (c === "'") {
    const e = s.indexOf("'", j + 1);
    return e < 0 ? s.length : e + 1;
  }
  if (c === '"') {
    let k = j + 1;
    while (k < s.length && s[k] !== '"') k += s[k] === "\\" ? 2 : 1;
    return Math.min(k + 1, s.length);
  }
  return j;
}

/**
 * The index of the `)` that closes the zsh glob qualifier opened at `at` in `text`, as zsh's lexer ends the word: quoted
 * strings and escapes are skipped and inner parentheses counted, so code holding a `)` (`*(e:'reply=(x)':)`, the zsh
 * manual's own form) stays inside (F1-10). -1 when it does not close.
 */
function qualifierEnd(text: string, at: number): number {
  let depth = 1;
  for (let j = at + 1; j < text.length; ) {
    const c = text[j];
    if (c === "\\" || c === "'" || c === '"') {
      j = skipQuoted(text, j);
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
    j++;
  }
  return -1;
}

/** `s` with one layer of shell quoting removed, as zsh removes it from a glob qualifier's code before it runs it. */
function unquoteOnce(s: string): string {
  let out = "";
  for (let j = 0; j < s.length; ) {
    const c = s[j];
    if (c === "\\") {
      out += s.slice(j + 1, j + 2);
      j += 2;
    } else if (c === "'") {
      const e = skipQuoted(s, j);
      out += s.slice(j + 1, s[e - 1] === "'" && e - 1 > j ? e - 1 : e);
      j = e;
    } else if (c === '"') {
      let k = j + 1;
      for (; k < s.length && s[k] !== '"'; k++) {
        if (s[k] === "\\" && k + 1 < s.length && '"\\$`'.includes(s[k + 1])) k++;
        out += s[k];
      }
      j = k + 1;
    } else {
      out += c;
      j++;
    }
  }
  return out;
}

/**
 * The code of every `e` (and `oe`/`Oe`) string in the text of one zsh glob qualifier (between its parentheses), in
 * order: the first character after the `e` opens it, and it ends at the matching delimiter outside quotes (the last one
 * when no unquoted one follows, fail closed), with one layer of quoting removed (F1-10). Several strings in one
 * qualifier (`*(e:a:e:b:)`) are each read.
 */
function qualifierCodes(q: string): string[] {
  const codes: string[] = [];
  for (let j = 0; j < q.length; ) {
    const c = q[j];
    if (c === "\\" || c === "'" || c === '"') {
      j = skipQuoted(q, j);
      continue;
    }
    const d = q[j + 1];
    if (c !== "e" || d === undefined || /[\sA-Za-z0-9'"\\]/.test(d)) {
      j++;
      continue;
    }
    const shut = QUAL_CLOSE[d] ?? d;
    let end = -1;
    for (let k = j + 2; k < q.length; ) {
      if (q[k] === "\\" || q[k] === "'" || q[k] === '"') {
        k = skipQuoted(q, k);
        continue;
      }
      if (q[k] === shut) {
        end = k;
        break;
      }
      k++;
    }
    if (end < 0) end = q.lastIndexOf(shut) > j + 1 ? q.lastIndexOf(shut) : q.length;
    const code = unquoteOnce(q.slice(j + 2, end));
    if (code.trim()) codes.push(code);
    j = end + 1;
  }
  return codes;
}

/**
 * The other readings of a command line a gate must also judge, as texts (none when they read as the line does):
 * - every unquoted brace word expanded as bash and zsh expand any word, not only a program's name (`rm {-rf,~}` is
 *   `rm -rf ~`, `git {push,origin,main}`, `bash {-c,'rm -rf ~'}`, `eval {'cmd',}`; R3-7), at most ALT_BRACE_WORDS_MAX
 *   words and BRACE_WORDS_MAX results a word. Past either the reading is incomplete (`truncated`), except for a word
 *   that holds only sequences (`{1..100}`): the words it makes past the cap are of the same pattern;
 * - zsh's forms that hide a program from a bash reader (R3-11): the precommand modifiers `noglob`, `nocorrect` and `-`,
 *   `repeat N`, `always` between two `{ }` groups, `=cmd` for cmd, a `{` that ends a `while`, `until`, `if`, `for` or
 *   `repeat` header (`while true { rm -rf ~; }`), and the code of a glob qualifier `e` string (`*(e:'cmd':)`);
 * - a second text, read the zsh way, when a `${...}` inside double quotes holds a single quote: zsh reads that quote as
 *   an ordinary character and ends the expansion at its first `}` (`"${x:-'}" ; cmd ; "'}"` runs cmd in zsh, R3-12).
 * The substitutions inside are rewritten too, a few deep. Heredoc bodies are copied as they are. Pure; the caps bound
 * its cost.
 */
export function altTexts(cmd: string): { texts: string[]; truncated: boolean } {
  const texts: string[] = [];
  if (typeof cmd !== "string" || !cmd.trim()) return { texts, truncated: false };
  if (tooTangled(cmd)) return { texts, truncated: true };
  const state = { braces: 0, truncated: false };
  const bash = altRewrite(cmd, false, 0, state);
  if (bash !== cmd) texts.push(bash);
  if (cmd.includes("${") && cmd.includes("'") && cmd.includes('"')) {
    state.braces = 0;
    const zsh = altRewrite(cmd, true, 0, state);
    if (zsh !== cmd && zsh !== bash) texts.push(zsh);
  }
  const heredocs = zshHeredocText(cmd);
  if (heredocs !== null && !texts.includes(heredocs)) texts.push(heredocs);
  return { texts, truncated: state.truncated };
}

/** Heredoc openers zshHeredocText follows in one text; the ones after it are left as written. */
const ZSH_HEREDOCS_MAX = 64;

/**
 * The text read the way zsh and bash 3.2 end a heredoc inside `$( )`: only at a line that is exactly its delimiter.
 * bash 5 also ends one at a body line that starts with the delimiter and has a `)` later on it (`EOF)"; it's`), and the
 * readers here follow bash 5 (expansionEnd, readShell, the outbound and gate readers); zsh keeps that line as body
 * text and runs what follows the exact delimiter line (`EOF` then `)" && git push`, F1-24). Each such line that comes
 * before a line exactly the delimiter is given a leading blank: no shell ends a body there then, and on a command line
 * a leading blank changes nothing, so the readers read the body as zsh does. Null when no line changes. A `<<` inside
 * quotes counts as an opener too, which only adds a reading.
 */
function zshHeredocText(cmd: string): string | null {
  if (!cmd.includes("<<") || !cmd.includes("\n") || !cmd.includes(")")) return null;
  const lines = cmd.split("\n");
  const marked = new Set<number>();
  let openers = 0;
  for (let li = 0; li < lines.length && openers < ZSH_HEREDOCS_MAX; li++) {
    const line = lines[li];
    for (let i = line.indexOf("<<"); i >= 0 && openers < ZSH_HEREDOCS_MAX; i = line.indexOf("<<", i + 2)) {
      if (line[i + 2] === "<") {
        i++;
        continue;
      }
      const w = heredocWord(line, i + 2);
      if (w === null || w.unsure || !w.delim) continue;
      openers++;
      const body = (s: string): string => (w.dash ? s.replace(/^\t+/, "") : s);
      let end = -1;
      for (let k = li + 1; k < lines.length && end < 0; k++) if (body(lines[k]) === w.delim) end = k;
      for (let k = li + 1; k < end; k++) {
        const s = body(lines[k]);
        if (s.startsWith(w.delim) && s.includes(")", w.delim.length)) marked.add(k);
      }
    }
  }
  return marked.size ? lines.map((l, k) => (marked.has(k) ? ` ${l}` : l)).join("\n") : null;
}

/** One pass of altTexts over `text`: `zsh` reads a `${...}` inside double quotes the zsh way. */
function altRewrite(text: string, zsh: boolean, depth: number, state: { braces: number; truncated: boolean }): string {
  let out = "";
  let i = 0;
  let cmdPos = true;
  let head = false;
  let skipCount = false;
  let redirTarget = false;
  // zsh's short if, while and until (F1-9): `condHead` after the reserved word, `inCond` inside its `[[ ... ]]`,
  // `condEnd` right after the `]]`, where a word that is not `;`, a newline, `&&` or `||` starts the body.
  let condHead = false;
  let inCond = false;
  let condEnd = false;
  const pending: { delim: string; dash: boolean; quoted: boolean }[] = [];
  const inner = (body: string): string => (depth < ALT_DEPTH_MAX ? altRewrite(body, zsh, depth + 1, state) : body);
  /** A double-quoted string from `at` (its opening quote): copied, a zsh `${...}` rewritten, `$(...)` rewritten. Returns the index after it. */
  const dquoted = (at: number): number => {
    out += '"';
    let j = at + 1;
    while (j < text.length && text[j] !== '"') {
      const c = text[j];
      if (c === "\\") {
        out += text.slice(j, j + 2);
        j += 2;
      } else if (commandSubAt(text, j)) {
        const end = expansionEnd(text, j);
        out += `$(${inner(text.slice(j + 2, end))}${end < text.length ? ")" : ""}`;
        j = end + 1;
      } else if (funsubAt(text, j)) {
        // bash 5.3's `${ cmd; }` runs as a `$(...)` does; every reader knows the `$(...)` form (R3-8).
        const end = expansionEnd(text, j);
        out += `$(${inner(funsubText(text, j, end))}${end < text.length ? ")" : ""}`;
        j = end + 1;
      } else if (c === "$" && text[j + 1] === "{" && zsh) {
        // zsh: a single quote here is an ordinary character, and the expansion ends at its first `}` outside a nested
        // expansion or a nested double-quoted string.
        out += "${";
        let k = j + 2;
        let q = false;
        for (; k < text.length; k++) {
          const d = text[k];
          if (d === "\\") {
            out += text.slice(k, k + 2);
            k++;
          } else if (d === "$" && (text[k + 1] === "(" || text[k + 1] === "{" || text[k + 1] === "[")) {
            const end = expansionEnd(text, k);
            out += text.slice(k, end + 1);
            k = end;
          } else if (d === '"') {
            q = !q;
            out += d;
          } else if (d === "}" && !q) break;
          else out += d === "'" ? "_" : d;
        }
        if (k < text.length) out += "}";
        j = k + 1;
      } else if (c === "`" || (c === "$" && (text[j + 1] === "{" || text[j + 1] === "[" || text[j + 1] === "("))) {
        const end = expansionEnd(text, j);
        out += text.slice(j, end + 1);
        j = end + 1;
      } else {
        out += c;
        j++;
      }
    }
    if (j < text.length) out += '"';
    return j + 1;
  };
  /**
   * The word from `at` to its end, as written (quotes, escapes and expansions kept, substitutions rewritten), and the
   * same word with each substitution and expansion (`$(...)`, a backtick, `${...}`, `$[...]`, `$((...))`) put by a
   * placeholder, `masked`, for brace expansion: bash expands braces around one, never inside it (`{-rf,$(echo ~)}`).
   */
  const word = (at: number): { raw: string; masked: string; subs: string[]; end: number } => {
    const before = out;
    out = "";
    let masked = "";
    const subs: string[] = [];
    const sub = (chunk: string): void => {
      out += chunk;
      masked += `\u0001${subs.length}\u0002`;
      subs.push(chunk);
    };
    let j = at;
    while (j < text.length && !WORD_BREAK.has(text[j])) {
      const c = text[j];
      // What this step adds. Read back from `out` it would cost the whole word again for each character.
      let chunk: string;
      if (c === "\\") {
        chunk = text.slice(j, j + 2);
        j += 2;
      } else if (c === "'") {
        const e = text.indexOf("'", j + 1);
        const stop = e < 0 ? text.length : e + 1;
        chunk = text.slice(j, stop);
        j = stop;
      } else if (c === "$" && text[j + 1] === "'") {
        const e = dollarQuoteEnd(text, j + 2);
        chunk = text.slice(j, e + 1);
        j = e + 1;
      } else if (c === '"') {
        const sofar = out;
        out = "";
        j = dquoted(j);
        chunk = out;
        out = sofar;
      } else if (commandSubAt(text, j)) {
        const end = expansionEnd(text, j);
        sub(`$(${inner(text.slice(j + 2, end))}${end < text.length ? ")" : ""}`);
        j = end + 1;
        continue;
      } else if (funsubAt(text, j)) {
        // bash 5.3's `${ cmd; }` and `${| cmd; }` run as a `$(...)` does; every reader knows that form (R3-8).
        const end = expansionEnd(text, j);
        sub(`$(${inner(funsubText(text, j, end))}${end < text.length ? ")" : ""}`);
        j = end + 1;
        continue;
      } else if (c === "`" || (c === "$" && (text[j + 1] === "{" || text[j + 1] === "[" || text[j + 1] === "("))) {
        const end = expansionEnd(text, j);
        sub(text.slice(j, end + 1));
        j = end + 1;
        continue;
      } else {
        chunk = c;
        j++;
      }
      out += chunk;
      masked += chunk;
    }
    const raw = out;
    out = before;
    return { raw, masked, subs, end: Math.min(j, text.length) };
  };
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\r") {
      out += c;
      i++;
      continue;
    }
    if (c === "\n") {
      out += c;
      i++;
      cmdPos = true;
      head = false;
      redirTarget = false;
      condHead = false;
      inCond = false;
      condEnd = false;
      if (pending.length) {
        // Heredoc bodies are copied as they are, each up to a line that is exactly its delimiter. One with no
        // terminator is no body Align can place: the lines after it are read as commands.
        let pos = i;
        let closed = true;
        for (const h of pending) {
          for (;;) {
            if (pos >= text.length) {
              closed = false;
              break;
            }
            const read = heredocLine(text, pos, !h.quoted);
            const line = h.dash ? read.line.replace(/^\t+/, "") : read.line;
            pos = Math.min(read.next, text.length);
            if (line === h.delim) break;
          }
          if (!closed) break;
        }
        pending.length = 0;
        if (closed) {
          out += text.slice(i, pos);
          i = pos;
        }
      }
      continue;
    }
    if (c === "#" && (i === 0 || WORD_BREAK.has(text[i - 1]))) {
      const nl = text.indexOf("\n", i);
      const stop = nl < 0 ? text.length : nl;
      out += text.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      const w = heredocWord(text, i + 2);
      if (w && !w.unsure) pending.push({ delim: w.delim, dash: w.dash, quoted: w.quoted });
      const end = w ? Math.max(w.end, i + 2) : i + 2;
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === "(" && i > 0 && !WORD_BREAK.has(text[i - 1])) {
      // A zsh glob qualifier glued to a word (`*(e:'cmd':)`, `*(.e[cmd])`): each `e` string in it is code zsh runs. The
      // qualifier ends where zsh's lexer ends it, past quotes and inner parentheses (qualifierEnd, F1-10).
      const close = qualifierEnd(text, i);
      const codes = close < 0 ? [] : qualifierCodes(text.slice(i + 1, close));
      if (codes.length) {
        out += ` ; ${codes.map((code) => inner(code)).join(" ; ")} ; `;
        i = close + 1;
        continue;
      }
    }
    // `&&` and `||` keep a zsh condition going (`if [[ a ]] && [[ b ]] cmd`); inside `[[ ... ]]` they are test operators.
    if ((c === "&" || c === "|") && text[i + 1] === c) {
      out += c + c;
      i += 2;
      cmdPos = true;
      head = false;
      redirTarget = false;
      condEnd = false;
      continue;
    }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      out += c;
      i++;
      cmdPos = true;
      head = false;
      redirTarget = false;
      condEnd = false;
      // A parenthesis inside `[[ ... ]]` groups the test; any other operator ends the condition.
      if (!(inCond && (c === "(" || c === ")"))) {
        condHead = false;
        inCond = false;
      }
      continue;
    }
    if (c === "<" || c === ">") {
      out += c;
      i++;
      if (text[i] !== "(") redirTarget = true;
      continue;
    }
    const w = word(i);
    i = w.end;
    let raw = w.raw;
    const glued = text[i] === "<" || text[i] === ">";
    if (redirTarget || (glued && /^\d+$/.test(raw))) {
      redirTarget = false;
      out += raw;
      continue;
    }
    if (skipCount) {
      skipCount = false;
      out += " ".repeat(raw.length);
      continue;
    }
    // zsh's short if, while and until: a word right after the `]]` that ends the condition starts the body (`if [[ c ]]
    // cmd`, `while [[ c ]] cmd`, `if [[ c ]] then cmd; fi`), which bash would read as more words of the test (F1-9).
    if (condEnd) {
      condEnd = false;
      condHead = false;
      head = false;
      out += "; ";
      cmdPos = true;
    }
    if (inCond && w.raw === "]]") {
      inCond = false;
      condEnd = true;
    } else if (cmdPos && condHead && w.raw === "[[") inCond = true;
    if (cmdPos) {
      if (ZSH_PRECOMMANDS.has(raw)) {
        out += " ".repeat(raw.length);
        continue;
      }
      if (raw === "repeat") {
        out += " ".repeat(raw.length);
        skipCount = true;
        head = true;
        continue;
      }
      if (raw === "always") {
        out += ";".padEnd(raw.length, " ");
        continue;
      }
      if (/^=[A-Za-z0-9_./]/.test(raw)) raw = raw.slice(1);
    } else if (head && raw === "{") {
      out += "; {";
      cmdPos = true;
      head = false;
      continue;
    }
    if (w.masked.includes("{") && raw !== "{" && raw !== "}") {
      const m = w.masked;
      const info = state.braces < ALT_BRACE_WORDS_MAX ? braceExpandInfo(m, true) : null;
      const alts = info?.words ?? null;
      if (info && alts && !(alts.length === 1 && alts[0] === m)) {
        state.braces++;
        // Cut past BRACE_WORDS_MAX words (exactly that many is complete, F1-25) or with a list left unexpanded past
        // the depth or step cap (F1-12): a list may hide a word there; a sequence makes more of the same pattern only.
        if (info.truncated && braceExpand(m.replace(/\{[-+]?\w+\.\.[-+]?\w+(?:\.\.[-+]?\d+)?\}/g, "0"), true) !== null) state.truncated = true;
        raw = alts.map((a) => a.replace(/\u0001(\d+)\u0002/g, (_, n: string) => w.subs[Number(n)] ?? "")).join(" ");
      } else if (state.braces >= ALT_BRACE_WORDS_MAX && braceExpand(m, true) !== null) state.truncated = true;
    }
    out += raw;
    const plain = w.raw;
    if (cmdPos && ZSH_HEADS.has(plain)) head = true;
    if (cmdPos && ZSH_COND_HEADS.has(plain)) condHead = true;
    cmdPos = cmdPos && (ALT_LEADS.has(plain) || ASSIGN.test(plain));
  }
  return out;
}

/** The commands of each line of `text` read on its own (readShell), for a text with an unsure heredoc (heredocUnsure). A line Align cannot read adds nothing. */
function linesRead(text: string): Simple[] {
  const out: Simple[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(...readShell(line));
    } catch {
      // The whole text was read too; this line only adds readings.
    }
  }
  return out;
}

/** Whether `line` ends in a backslash that escapes the newline after it: an odd number of backslashes at its end. */
export function continuesLine(line: string): boolean {
  let n = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) n++;
  return n % 2 === 1;
}

/**
 * One line of a heredoc body read from `from` in `text`: up to the next newline, and for a body bash expands (`join`:
 * the delimiter is unquoted) joined with the lines after it while it ends in a backslash-newline (continuesLine), as
 * bash removes a backslash-newline there before it compares the line with the delimiter: `EO\` then `F` ends a `<<EOF`
 * body, and `abc\` then `EOF` does not (R2-7). `next` is the index after the line's last newline, text.length + 1 when
 * the text ended without one. Shared by the heredoc readers here and in outbound.ts.
 */
export function heredocLine(text: string, from: number, join: boolean): { line: string; next: number } {
  let line = "";
  let i = from;
  for (;;) {
    const nl = text.indexOf("\n", i);
    const part = text.slice(i, nl < 0 ? text.length : nl);
    i = nl < 0 ? text.length + 1 : nl + 1;
    if (join && nl >= 0 && continuesLine(part)) {
      line += part.slice(0, -1);
      continue;
    }
    return { line: line + part, next: i };
  }
}

/** Characters that end a heredoc delimiter word: WORD_BREAK (blanks, a newline, metacharacters). */
const DELIM_END = WORD_BREAK;

/**
 * The delimiter word of a heredoc whose `<<` ends just before `from`, read as bash reads it: an optional `-`, blanks,
 * then one shell word up to a blank, a newline or a metacharacter, with its quotes removed (`<<'END-OF-FILE'`,
 * `<<"EOF"`, `<<\EOF`, `<<EOF.x`, `<<E"O"F`, `<<$'EOF'`, `<<$"EOF"`). A carriage return, form feed or vertical tab is
 * part of the word, as in bash. Null when no word follows (bash refuses such a line; it is no heredoc). `quoted` when
 * any part of the word is quoted or escaped: bash then expands nothing in the body. `unsure` when Align cannot tell
 * which word bash reads: a quote still open at the end of the line, a backslash that carries the word on to the next
 * line, an ANSI-C quote with an escape in it (bash decodes `$'E\x4fF'` to EOF; Align does not), or a substitution or
 * expansion (`$(...)`, `${...}`, `$[...]`, a backtick), whose blanks and metacharacters bash keeps in the word.
 */
export function heredocWord(line: string, from: number): { delim: string; end: number; dash: boolean; unsure: boolean; quoted: boolean } | null {
  let i = from;
  const dash = line[i] === "-";
  if (dash) i++;
  while (line[i] === " " || line[i] === "\t") i++;
  let delim = "";
  let any = false;
  let unsure = false;
  let quoted = false;
  while (i < line.length) {
    const c = line[i];
    if (DELIM_END.has(c)) break;
    any = true;
    // A substitution or expansion in the word (`<<$(x y)`, `<<${a;b}`, `<<$((1+2))`, `` <<`x` ``): bash reads it, blanks
    // and metacharacters included, as part of the delimiter, and Align does not.
    if (c === "`" || (c === "$" && (line[i + 1] === "(" || line[i + 1] === "{" || line[i + 1] === "["))) {
      unsure = true;
      delim += c;
      i++;
      continue;
    }
    if (c === "$" && line[i + 1] === "'") {
      quoted = true;
      const j = line.indexOf("'", i + 2);
      const inner = line.slice(i + 2, j < 0 ? line.length : j);
      if (j < 0 || inner.includes("\\")) unsure = true;
      delim += inner;
      i = j < 0 ? line.length : j + 1;
    } else if (c === "'") {
      quoted = true;
      const j = line.indexOf("'", i + 1);
      if (j < 0) unsure = true;
      delim += line.slice(i + 1, j < 0 ? line.length : j);
      i = j < 0 ? line.length : j + 1;
    } else if (c === '"' || (c === "$" && line[i + 1] === '"')) {
      quoted = true;
      let j = i + (c === "$" ? 2 : 1);
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1])) j++;
        delim += line[j];
      }
      if (j >= line.length) unsure = true;
      i = j + 1;
    } else if (c === "\\") {
      quoted = true;
      if (i + 1 < line.length && line[i + 1] !== "\n") delim += line[i + 1];
      else unsure = true;
      i += 2;
    } else {
      delim += c;
      i++;
    }
  }
  return any ? { delim, end: Math.min(i, line.length), dash, unsure, quoted } : null;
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

/**
 * `literal` reads the Windows way: a backslash is a path separator, never an escape. `depth`: how many texts deep this
 * one is (a heredoc body's or a `${...}`'s substitution is read as a text of its own); past MAX_READ_DEPTH it throws, and
 * nestedCommandsInfo reports the walk as truncated (fail closed).
 */
function readShell(text: string, literal = false, depth = 0, info: ReadInfo | null = null, hide = false): Simple[] {
  if (depth > MAX_READ_DEPTH) throw new Error("substitutions nested too deep to read");
  const done: Simple[] = [];
  const newCmd = (pipeIn: Simple | null = null): Simple => ({ words: [], raws: [], stdin: null, pipeIn });
  // `hidden`: the frame's commands are Simple.hidden (a `$(...)` in double quotes, or one inside a hidden frame).
  const frame = (kind: Frame["kind"], open: number, arith = 0, hidden = false): Frame => ({
    cmd: newCmd(), word: "", started: false, quote: null, kind, open, hereString: false, skipTarget: false, made: [], wstart: open + 1, arith, track: newCaseTrack(), own: [], moved: [],
    subs: [], closed: null, cond: 0, hidden: hide || hidden,
  });
  /** Close the substitution frame `f` and return the one around it; heredocs it has not read move up (R3-19). */
  const closeFrame = (): Frame => {
    const done2 = f;
    const up = stack.pop()!;
    if (done2.own.length || done2.moved.length) {
      up.moved.push(...done2.moved, ...done2.own);
      if (info) info.open = true;
    }
    return up;
  };
  let f: Frame = { ...frame("top", 0), wstart: 0 };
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
        const raw = text.slice(f.wstart, Math.max(f.wstart, pos));
        // An unquoted `[[` where a command starts opens a test whose operands run to its `]]`, across the `&&`, `||`
        // and parentheses that split it here (F1-54).
        if (f.cond > 0) f.cmd.cond = true;
        if (raw === "[[" && f.cmd.words.every((w) => KEYWORDS.has(w))) {
          f.cond++;
          f.cmd.cond = true;
        } else if (raw === "]]" && f.cond > 0) f.cond--;
        f.cmd.words.push(f.word);
        f.cmd.raws?.push(raw);
      }
    }
    f.word = "";
    f.started = false;
  };
  /** End the current simple command; `pipe` says whether the next one reads its output. */
  const endCommand = (pipe: boolean): void => {
    endWord();
    const had = f.cmd.words.length > 0 || f.cmd.stdin !== null;
    // A `}`, `fi`, `done` or `esac` piped on: the commands of its group, if, loop or case make its output (R2-36,
    // R3-53). The leading words of each command are read for the openers and closers (`then if x`, `done; }`).
    if (pipe && GROUP_CLOSERS.has(f.cmd.words[0] ?? "")) {
      let depth = 0;
      let found = -1;
      const lead = (w: string[]): string[] => {
        let n = 0;
        while (n < w.length && (GROUP_CLOSERS.has(w[n]) || GROUP_OPENERS.has(w[n]) || KEYWORDS.has(w[n]))) n++;
        return w.slice(0, n);
      };
      for (let k = f.made.length - 1; k >= 0 && f.made.length - k <= GROUP_COMMANDS_MAX && found < 0; k--) {
        for (const w of lead(f.made[k].words).reverse()) {
          if (GROUP_CLOSERS.has(w)) depth++;
          else if (GROUP_OPENERS.has(w)) {
            if (depth === 0) {
              found = k;
              break;
            }
            depth--;
          }
        }
      }
      if (found >= 0) f.cmd.group = f.made.slice(found);
    }
    // A `( ... )` subshell piped on: its commands make the pipe's input, as a group's do (R3-53).
    const closed = pipe && !had && f.closed !== null ? f.closed : null;
    f.closed = null;
    if (had) {
      if (f.arith > 0) f.cmd.arith = true;
      if (f.hidden) f.cmd.hidden = true;
      done.push(f.cmd);
      f.made.push(f.cmd);
    }
    f.cmd = newCmd(pipe && had ? f.cmd : closed ? { words: [], stdin: null, pipeIn: null, group: closed } : null);
    f.hereString = false;
    f.skipTarget = false;
  };
  /**
   * After a newline in frame `f`: read the bodies of the heredocs due there, those of substitutions that closed in it
   * first, then its own, as bash 5 does (scanHeredocs). A heredoc opened in an outer frame waits for a line break of
   * that frame (R3-19). Returns the index to continue from.
   */
  const readBodies = (from: number): number => {
    let i = from;
    const due = [...f.moved.splice(0), ...f.own.splice(0)];
    while (due.length) {
      const h = due.shift()!;
      const lines: string[] = [];
      const bodyStart = i;
      let closed = false;
      let resume = -1;
      while (i <= text.length) {
        const start = i;
        // A body bash expands joins a line that ends in a backslash-newline with the next (heredocLine, R2-7).
        const read = heredocLine(text, i, h.expands && !literal);
        const line = h.stripTabs ? read.line.replace(/^\t+/, "") : read.line;
        i = read.next;
        // Only a line that is exactly the delimiter ends the body, as in bash: a line with trailing blanks (`EOF `) is
        // body text, and a carriage return ends a line only when the delimiter holds one too (`<<EOF\r`, CRLF text;
        // R3-14).
        if (line === h.delim) {
          closed = true;
          break;
        }
        // bash ends a heredoc of a `$(...)` at a body line `EOF)` (`EOF)" && cmd`) and reads what follows as shell
        // text: the `)` closes the substitution and the commands after it run (expansionEnd reads it so). It is read
        // that way here, from the end of the delimiter, and the text is marked open too, so the line-by-line reading
        // runs as well: bash 3.2 keeps `EOF ` of `EOF )` as body text, zsh refuses the line (R3-27).
        const joined = read.next !== start + read.line.length + 1;
        if (h.comsub && line.startsWith(h.delim) && line.includes(")", h.delim.length)) {
          if (info) info.open = true;
          if (!joined) {
            closed = true;
            resume = start + (read.line.length - line.length) + h.delim.length;
            break;
          }
        }
        lines.push(line);
        if (read.next > text.length) break;
      }
      if (!closed && info) info.open = true;
      else if (closed && resume < 0 && depth === 0 && info?.bodies) info.bodies.push([bodyStart, i]);
      h.target.stdin = lines.join("\n");
      // An unquoted delimiter: bash runs the body's substitutions, whatever quotes it holds (`don't`, then `$(cmd)`).
      if (h.expands && !literal) for (const inner of heredocSubstitutions(h.target.stdin)) done.push(...readShell(inner, literal, depth + 1, info, true));
      if (resume >= 0) {
        // The rest of the line is shell text of this frame; heredocs still due wait for its next line break.
        f.moved.unshift(...due.splice(0));
        return resume;
      }
    }
    return Math.min(i, text.length);
  };
  /**
   * A backtick substitution at `at`: a string up to the next backtick that is not escaped, whatever quotes it holds
   * (expansionEnd), its text read as a command line of its own after bash's unescaping (backtickText, R3-9). Its value
   * (substitution) and the index of its closing backtick.
   */
  const tick = (at: number, dquoted: boolean): { value: string; end: number } => {
    const end = Math.min(expansionEnd(text, at), text.length);
    const made = readShell(backtickText(text.slice(at + 1, end), dquoted), literal, depth + 1, info, true);
    done.push(...made);
    const out = made.length === 1 ? staticOutput(made[0]) : null;
    return { value: out === null ? text.slice(at, end + 1) : out.replace(/\n+$/, ""), end };
  };
  /**
   * A `${...}` or `$[...]` at `at`: the commands of the substitutions inside it are read (they run); a funsub's own text
   * is a command line (`${ cmd; }`, R3-8). Returns the index of its `}` or `]`. `dquoted`: it is within double quotes,
   * where the line splitters split none of its substitutions (Simple.hidden).
   */
  const param = (at: number, dquoted: boolean): number => {
    const end = Math.min(expansionEnd(text, at), text.length);
    const inner = (k: number, close: number): string => (text[k] === "`" ? text.slice(k + 1, close) : funsubAt(text, k) ? funsubText(text, k, close) : text.slice(k + 2, close));
    if (funsubAt(text, at)) done.push(...readShell(inner(at, end), literal, depth + 1, info, true));
    else {
      for (const k of expansionStarts(text, at + 2, end)) {
        done.push(...readShell(inner(k, expansionEnd(text, k)), literal, depth + 1, info, dquoted || f.hidden || text[k] === "`" || funsubAt(text, k)));
      }
    }
    return end;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    pos = i;
    if (f.quote === null && !f.started && !f.word) {
      f.wstart = i;
      // A word starts: follow case statements, so a pattern's `)` closes no substitution (R3-17).
      if (f.arith === 0 && c !== "#" && !WORD_BREAK.has(c) && (i === 0 || WORD_BREAK.has(text[i - 1]))) caseWord(text, i, f.track);
    }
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
      } else if (c === "$" && (text[i + 1] === "{" || text[i + 1] === "[") && !literal) {
        // `"${x:-"it's"}"`: a `${...}` has quotes of its own; `$[...]` is arithmetic, where `<<` is a shift (R3-16).
        const end = param(i, true);
        f.word += text.slice(i, end + 1);
        i = end;
      } else if (c === "$" && text[i + 1] === "(" && stack.length < MAX_FRAMES) {
        stack.push(f);
        // `"$((1<<2))"`: arithmetic, where `<<` is a shift.
        const arith = text[i + 2] === "(" && arithmeticAt(text, i + 1) ? 1 : 0;
        f = frame("paren", i, arith, true);
        i += 1 + arith;
      } else if (c === "`") {
        const t = tick(i, true);
        f.word += t.value;
        i = t.end;
      } else f.word += c;
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      if (end < 0 && info) info.open = true;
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
    // A `#` that starts a word begins a comment. After a carriage return it does not: bash reads `true\r#` as one word.
    if (c === "#" && !f.word && !f.started && text[i - 1] !== "\r") {
      const nl = text.indexOf("\n", i);
      i = (nl < 0 ? text.length : nl) - 1;
      continue;
    }
    if (c === "$" && (text[i + 1] === "{" || text[i + 1] === "[") && !literal) {
      // `${...}` and `$[...]` are one word; a `<<` inside is no heredoc (`${a[1<<2]}`, `$[1<<2]`, R3-16), and their
      // substitutions run.
      const end = param(i, false);
      f.word += text.slice(i, end + 1);
      f.started = true;
      i = end;
      continue;
    }
    if (c === "$" && text[i + 1] === "(" && stack.length < MAX_FRAMES) {
      stack.push(f);
      // `$((...))` is arithmetic: a `<<` inside is a shift (`echo $((1<<2))`), never a heredoc.
      const arith = text[i + 2] === "(" && arithmeticAt(text, i + 1) ? 1 : 0;
      f = frame("paren", i, arith, f.hidden);
      i += 1 + arith;
      continue;
    }
    if ((c === "<" || c === ">") && text[i + 1] === "(" && !f.word && !f.arith && stack.length < MAX_FRAMES) {
      stack.push(f);
      f = frame("paren", i, 0, f.hidden);
      i++;
      continue;
    }
    if (c === "`") {
      const t = tick(i, false);
      f.word += t.value;
      f.started = true;
      i = t.end;
      continue;
    }
    // Parentheses of arithmetic (`((`, `for ((`, inside `$((`): counted, so the `)` that closes them closes no
    // substitution. Each still ends a command (fail closed: `((cmd); cmd)` is subshells when it is not arithmetic).
    // Case syntax (caseOp): a pattern's `)` and `;;`, `;&` or `;;&` end a command and close nothing; the `(` that may
    // open a pattern and a `|` between patterns separate words (R3-17).
    if (f.arith === 0 && (c === ";" || (c === "&" && text[i + 1] !== ">") || c === "|" || c === "(" || c === ")" || c === "\n")) {
      const skip = caseOp(text, i, f.track);
      if (skip) {
        if (c === "(" || c === "|") endWord();
        else endCommand(false);
        i += skip - 1;
        continue;
      }
    }
    // `((` is arithmetic only when bash finds its `))` (arithmeticAt); `((echo a); cat <<EOF` is two subshells, and its
    // heredoc is real (R3-23).
    if (c === "(" && (f.arith > 0 || (text[i + 1] === "(" && arithmeticAt(text, i)))) {
      endCommand(false);
      if (f.arith > 0) f.arith++;
      else {
        f.arith = 2;
        i++;
      }
      continue;
    }
    if (c === ")" && f.arith > 0) {
      endCommand(false);
      f.arith--;
      continue;
    }
    if (c === ")" && f.kind === "paren") {
      endCommand(false);
      const value = substitution(f, text.slice(f.open, i + 1));
      f = closeFrame();
      f.word += value;
      f.started = true;
      continue;
    }
    // Redirections: `>`, `>>`, `<`, `2>&1`, `&>`, `<<EOF`, `<<<word`. The digits of an fd belong to the operator. `&>`
    // is one after a word too (`git&>/dev/null push` is `git push &>/dev/null` in bash and zsh, F1-6); its word is no fd.
    if (c === "<" || c === ">" || (c === "&" && text[i + 1] === ">")) {
      const fd = c !== "&" && /^\d+$/.test(f.word) && !f.started;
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
      if (c === "<" && text[i + 1] === "<" && !f.arith) {
        // The delimiter word as bash reads it (heredocWord: `<<$'EOF'` is EOF, a form feed is part of the word); its
        // quotes say the body is not expanded. One Align cannot read is no heredoc: the lines after it are read as
        // commands (fail closed). The word is kept as bash keeps it, a carriage return included (R3-14).
        const w = heredocWord(text, i + 2);
        if (w && !w.unsure) f.own.push({ delim: w.delim, stripTabs: w.dash, target: f.cmd, expands: !w.quoted, comsub: f.kind === "paren" });
        i = (w ? w.end : i + 2) - 1;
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
      if (f.own.length || f.moved.length) i = readBodies(i + 1) - 1;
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
      // A subshell's commands are kept for a pipe right after its `)` (R3-53).
      if (c === "(" && f.subs.length < GROUP_COMMANDS_MAX) f.subs.push(f.made.length);
      else if (c === ")" && f.subs.length) {
        const start = f.subs.pop()!;
        if (f.made.length - start <= GROUP_COMMANDS_MAX) f.closed = f.made.slice(start);
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      continue;
    }
    f.word += c;
  }
  pos = text.length;
  // A quote or substitution still open at the end: Align may have lost track of the quoting on the way.
  if (info && (stack.length || f.quote !== null)) info.open = true;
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

/**
 * The program's name: the last path part, lower case, `.exe` dropped, a trailing `@version` (npx-style) dropped, and
 * a GNU tool's `g` prefix dropped (gnuBase: `genv`, `gnohup`, `gnice`, `gxargs` and `gstdbuf` are read through as the
 * wrappers they are, R3-26).
 */
function progName(word: string | undefined): string {
  if (!word) return "";
  const last = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return gnuBase(last.toLowerCase().replace(/\.exe$/, "").replace(/@.*$/, ""));
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Shell words that come before a command and run it. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time", "coproc", "builtin"]);
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

/** Short `env` options that consume an argument other than `-S` (`-uS` unsets var `S`, not split-string). */
const ENV_OTHER_VALUE_SHORTS: ReadonlySet<string> = new Set(["u", "C", "P", "a"]);

/**
 * Parse GNU/BSD `env` `-S` / `--split-string` options, including combined short-option clusters such as
 * `-iS`, `-0iS`, `-vS`, or `-iS"cmd args"`. Returns `{ flag, inline }` where `inline` is the attached payload
 * (or `null` when the payload is the next argv word), or `null` when the token does not invoke `-S`.
 */
export function envSplitOption(token: string): { readonly flag: string; readonly inline: string | null } | null {
  if (token === "--split-string") return { flag: "--split-string", inline: null };
  if (token.startsWith("--split-string=")) return { flag: "--split-string", inline: token.slice("--split-string=".length) };
  if (!token.startsWith("-") || token.startsWith("--") || token.length < 2) return null;
  for (let k = 1; k < token.length; k++) {
    const ch = token[k];
    if (ch === "S") return { flag: token.slice(0, k + 1), inline: k < token.length - 1 ? token.slice(k + 1) : null };
    if (ENV_OTHER_VALUE_SHORTS.has(ch)) return null;
  }
  return null;
}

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
/** How many brace words in the program's place programAt expands per command (as commands.ts programSplit). */
const PROGRAM_BRACES_MAX = 8;

/** One word as written read back with its quotes removed, or null when it is not one plain word (a substitution, a variable). */
function unquoteWord(raw: string): string | null {
  if (/[$`]/.test(raw)) return null;
  try {
    const read = readShell(raw);
    return read.length === 1 && read[0].words.length === 1 && read[0].stdin === null ? read[0].words[0] : null;
  } catch {
    return null;
  }
}

/**
 * A brace list or sequence in the program's place, expanded as bash expands it (`{bash,-c,'gh pr create'}` runs bash,
 * `{eval,'...'}` runs eval): from the word as written when it is known, so a quoted brace or comma counts for nothing
 * and each result has its quotes removed (`{bash,-c,'echo a,b'}` hands on `echo a,b`); otherwise from the word with
 * its quotes removed (a quoted list is expanded too: fail closed). `raws` is the results as written, or null when they
 * are not known. Null when the word holds no list or sequence.
 */
function expandProgramWord(word: string, raw: string | null): { words: string[]; raws: string[] | null } | null {
  if (raw !== null) {
    const alts = braceExpand(raw, true);
    if (alts === null) return null;
    const words = alts.map(unquoteWord);
    if (words.every((w) => w !== null)) return { words: words as string[], raws: alts };
  }
  const plain = braceExpand(word);
  return plain ? { words: plain, raws: null } : null;
}

/**
 * Index of the program word after env assignments, shell keywords and look-through wrappers; -1 when none, and
 * TOO_WRAPPED when the wrapper layers were not all read (the caller reports that as truncated, never as "none"). A
 * brace word in the program's place is expanded first (expandProgramWord), so a wrapper or shell named by a brace list
 * is read as itself. `raws`, when given, is the words as written, parallel to `words`: it is kept parallel through
 * every change made here, or emptied when the words as written are no longer known.
 */
function programAt(words: string[], raws: string[] | null = null): number {
  let i = 0;
  let braces = 0;
  const rawsKnown = (): boolean => raws !== null && raws.length === words.length;
  for (let guard = 0; guard < 64; guard++) {
    while (i < words.length && ASSIGN.test(words[i])) i++;
    if (i >= words.length) return -1;
    const w = words[i];
    // `function NAME` (or `function NAME ()`) is a header; the body after it is the command.
    if (w === "function") {
      i += 2;
      if (words[i] === "()") i++;
      continue;
    }
    if (KEYWORDS.has(w)) {
      i++;
      if (w === "time") while (words[i] === "-p") i++;
      // `coproc NAME { ... }`: NAME names the coprocess.
      if (w === "coproc" && words[i] !== undefined && words[i] !== "{" && words[i + 1] === "{") i++;
      continue;
    }
    const expanded = braces < PROGRAM_BRACES_MAX ? expandProgramWord(w, rawsKnown() ? raws![i] : null) : null;
    if (expanded) {
      braces++;
      if (raws !== null) {
        if (rawsKnown() && expanded.raws) raws.splice(i, 1, ...expanded.raws);
        else raws.length = 0;
      }
      words.splice(i, 1, ...expanded.words);
      continue;
    }
    const name = progName(w);
    const spec = LOOK_THROUGH[name];
    if (!spec) {
      const next = runnerNext(words, i);
      if (next < 0 || next === i) return i;
      // The runner and its options are dropped, so they are not read as a wrapper prefix of the command.
      if (rawsKnown()) raws!.splice(i, next - i);
      words.splice(i, next - i);
      continue;
    }
    // `npx -c 'command line'`: innerOf reads the command line.
    if ((name === "npx" || name === "pnpx") && words.slice(i + 1).some((t, k, all) => RUNNER_CALL.test(t) && all.slice(0, k).every((x) => x.startsWith("-")))) return i;
    i++;
    let positionals = spec.positionals ?? 0;
    let envSplits = 0;
    while (i < words.length) {
      const t = words[i];
      if (t === "--") {
        i++;
        break;
      }
      if (spec.stop?.has(t)) return -1;
      if (name === "command" && /^-[A-Za-z]+$/.test(t) && /[vV]/.test(t)) return -1;
      // env -S / -iS / --split-string splits its value into words: those are the command. Keep the flag word in
      // place before the spliced words so walk treats env -S/-iS as a flagged wrapper and emits the unwrapped command.
      const split = name === "env" && envSplits < 8 ? envSplitOption(t) : null;
      if (split) {
        envSplits++;
        const value = split.inline !== null ? split.inline : (words[i + 1] ?? "");
        const parts = readShell(value)[0]?.words ?? [];
        words[i] = split.flag;
        words.splice(i + 1, split.inline !== null ? 0 : 1, ...parts);
        if (raws !== null) raws.length = 0;
        i++;
        continue;
      }
      if (t.startsWith("-") && t.length > 1) {
        const eq = t.indexOf("=");
        if (t.startsWith("--")) {
          i += eq < 0 && spec.values.has(t) ? 2 : 1;
          continue;
        }
        // Scan a short cluster left-to-right so an attached value (`sudo -uuser`, `xargs -IfooP`) consumes the rest of
        // the cluster rather than letting a later letter skip the wrapped command.
        let tookNext = false;
        for (let k = 1; k < t.length; k++) {
          if (spec.values.has(`-${t[k]}`)) {
            if (k === t.length - 1) tookNext = true;
            break;
          }
        }
        i += tookNext ? 2 : 1;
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
  // The words as written, kept parallel by programAt (emptied when it can no longer tell them: env -S splits a word).
  const rawList = simple.raws && simple.raws.length === simple.words.length ? [...simple.raws] : null;
  const at = programAt(words, rawList);
  if (at === TOO_WRAPPED) out.truncated = true;
  // A command of assignments alone, or `export NAME=value`, sets variables later commands see (Collector.env). So does
  // one after a reserved word or inside a group (`{ P=push; }`, `then P=push`): its words that are assignments are
  // noted (R3-52; fail closed, as the env only adds texts).
  if (at === -1) out.noteEnv(simple.words.filter((w) => ASSIGN.test(w)));
  if (at < 0) {
    // Assignments read inside arithmetic (`for (( i='$(cmd)'; ...))`): bash evaluates them as an expression (R3-44).
    if (at === -1 && simple.arith && depth < MAX_DEPTH) {
      for (const inner of arithInners(words, words.length, true)) {
        if (inner.kind !== "shell" || !out.add(inner.text)) continue;
        for (const s of readShell(inner.text)) walk(s, depth + 1, out);
      }
    }
    return;
  }
  const name = progName(words[at]);
  const args = words.slice(at + 1);
  if (ENV_SETTERS.has(name)) out.noteEnv(args);
  const raws = rawList && rawList.length === words.length ? rawList.slice(at + 1) : null;
  let inners = [...innerOf(name, args, simple, raws, words.slice(0, at), out.env), ...arithInners(words, at, simple.arith === true, simple.cond === true)];
  // A script block glued to the program word (`%{ git push }`, `ForEach-Object{`, `try{`): also read as the program
  // given the block (psGluedBlock, F1-41).
  const glued = psGluedBlock(words[at], rawList && rawList.length === words.length ? rawList[at] : null);
  if (glued) {
    const gRaws = raws && glued.restRaw !== null ? [glued.restRaw, ...raws] : null;
    inners = [...inners, ...innerOf(progName(glued.name), [glued.rest, ...args], simple, gRaws, words.slice(0, at), out.env)];
  }
  // A text read from stdin is read again with a plain echo's escapes decoded, as zsh prints them (stdinAlt, R2-36).
  const alt = inners.length ? stdinAlt(simple) : null;
  if (alt !== null) {
    const main = stdinText(simple);
    inners = [...inners, ...inners.flatMap((x): Inner[] => (x.kind !== "argv" && x.text === main ? [{ ...x, text: alt }] : []))];
  }
  if (out.full) {
    // Nothing more is collected: anything this command hands on is dropped, so say so.
    if (inners.length) out.truncated = out.crowded = true;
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
    out.add(raws && rawList ? [rawList[at], ...raws].join(" ") : shellJoin(words.slice(at)));
  }
  // The command's own assignments (`P=push bash -c '...'`, `env P=push eval '...'`) are in the environment of what it
  // runs, so the texts it hands on are walked with them (R3-52). They end with the command, except in front of eval,
  // `.` and source, whose assignments stay in a POSIX shell (kept: the env only adds texts).
  const own = words.slice(0, at).filter((w) => ASSIGN.test(w));
  const before = new Map<string, string | undefined>();
  for (const w of own) {
    const n = w.slice(0, w.indexOf("=")).replace(/\+$/, "");
    if (!before.has(n)) before.set(n, out.env.get(n));
  }
  out.noteEnv(own);
  try {
    for (const inner of inners) {
      if (out.full) {
        out.truncated = out.crowded = true;
        return;
      }
      if (inner.kind === "argv") {
        if (!inner.words.length) continue;
        out.add(shellJoin(inner.words));
        walk({ words: inner.words, stdin: simple.stdin, pipeIn: simple.pipeIn }, depth + 1, out);
      } else if (inner.kind === "shell") {
        out.add(inner.text);
        const info: ReadInfo = { open: false, bodies: [] };
        for (const s of readShell(inner.text, false, 0, info)) walk(s, depth + 1, out);
        walkAlts(inner.text, depth + 1, out, withoutBodies(inner.text, info));
      } else {
        out.add(inner.text);
        for (const command of codeCommands(inner.text, inner.lang)) {
          out.add(command);
          for (const s of readShell(command)) walk(s, depth + 1, out);
          walkAlts(command, depth + 1, out);
        }
      }
    }
  } finally {
    if (!STAYING_ASSIGNMENTS.has(name)) {
      for (const [n, v] of before) {
        if (v === undefined) out.env.delete(n);
        else out.env.set(n, v);
      }
    }
  }
}

/** Builtins whose leading assignments stay set after them in a POSIX shell (special builtins that run code). */
const STAYING_ASSIGNMENTS = new Set(["eval", ".", "source"]);

/** `[[` operators whose operands bash evaluates as arithmetic. */
const ARITH_TESTS = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge"]);
/** Builtins that take variable names, where a name with a subscript (`a[...]`) has the subscript evaluated. */
const NAME_TAKERS = new Set(["read", "unset", "wait", "getopts", "mapfile", "readarray"]);
/** Builtins that declare variables: with an `i` option their values are arithmetic, and a subscripted name is too. */
const DECLARERS = new Set(["declare", "typeset", "local", "export", "readonly"]);
/** A variable name with a subscript: `a[...]`. */
const SUBSCRIPTED = /^[A-Za-z_][A-Za-z0-9_]*\[/;

/**
 * The command substitutions bash runs inside text it evaluates as arithmetic, quoted or not (R3-44): bash expands
 * `$(...)` and backticks in the expression string itself, so `let 'a[$(cmd)]'`, `let 'x=$(cmd)'`, `[[ 'a[$(cmd)]' -eq 1 ]]`,
 * `[[ -v 'a[$(cmd)]' ]]`, `declare -i x='$(cmd)'`, `read 'a[$(cmd)]'`, `printf -v 'a[$(cmd)]' x`, `a['$(cmd)']=1` and
 * `(( 'a[$(cmd)]' ))` (`arith`: the command was read inside arithmetic) run cmd although its quotes keep it from the
 * shell's own reading. Each is a shell text of its own. The words have their
 * quotes removed: an unquoted substitution is read twice (the texts are kept once). `cond`: the command is a piece of
 * a `[[ ... ]]` that readShell split at `&&`, `||` or a parenthesis, so every word of it is an operand of the test
 * (`[[ 1 -eq 1 && 'a[$(cmd)]' -gt 0 ]]`, F1-54).
 */
function arithInners(words: readonly string[], at: number, arith = false, cond = false): Inner[] {
  const name = progName(words[at] ?? "");
  const args = words.slice(at + 1);
  const scan: string[] = [];
  if (arith) scan.push(...words);
  else if (name === "let") scan.push(...args);
  // `[[ x -eq y ]]` evaluates both operands; `[[ -v name ]]`, `test -v name` and `[ -v name ]` a subscript.
  if (name === "[[" || name === "test" || name === "[" || cond) {
    const test = name === "[[" || cond;
    const list = cond && name !== "[[" ? words : args;
    list.forEach((a, j) => {
      if (test && ARITH_TESTS.has(a)) scan.push(list[j - 1] ?? "", list[j + 1] ?? "");
      else if (a === "-v") scan.push(list[j + 1] ?? "");
    });
  }
  // `printf -v name`: the name.
  if (name === "printf") args.forEach((a, j) => a === "-v" && scan.push(args[j + 1] ?? ""));
  // declare and kin: a subscripted name, and with an `i` option the whole value.
  if (DECLARERS.has(name)) {
    const integer = args.some((a) => /^[-+][A-Za-z]*i/.test(a));
    for (const a of args) {
      if (integer && /^[A-Za-z_][A-Za-z0-9_]*(?:\[.*\])?\+?=/.test(a)) scan.push(a);
      else if (SUBSCRIPTED.test(a)) scan.push(subscriptOf(a));
    }
  }
  if (NAME_TAKERS.has(name)) for (const a of args) if (SUBSCRIPTED.test(a)) scan.push(subscriptOf(a));
  // An array element assignment (`a['$(cmd)']=1`), in front of a command or on its own: its subscript is arithmetic.
  for (const w of words.slice(0, at + 1)) if (SUBSCRIPTED.test(w) && /\]\+?=/.test(w)) scan.push(subscriptOf(w));
  const out: Inner[] = [];
  for (const t of scan) {
    if (!t.includes("$(") && !t.includes("`")) continue;
    for (let i = 0; i < t.length && out.length < ARITH_TEXTS_MAX; i++) {
      const backtick = t[i] === "`";
      if (!backtick && !(t[i] === "$" && t[i + 1] === "(")) continue;
      // `$((` is arithmetic: the scan goes on inside it.
      if (!backtick && t[i + 2] === "(") continue;
      const close = expansionEnd(t, i);
      const body = t.slice(i + (backtick ? 1 : 2), close);
      if (body.trim()) out.push({ kind: "shell", text: body });
      i = close;
    }
  }
  return out;
}
/** A subscripted name up to the `]` that closes its subscript (`a[$(x)]=v` gives `a[$(x)]`), the whole word when none does. */
function subscriptOf(word: string): string {
  let depth = 0;
  for (let i = word.indexOf("["); i < word.length; i++) {
    if (word[i] === "$" && word[i + 1] === "(") {
      i = expansionEnd(word, i);
      continue;
    }
    if (word[i] === "`") {
      i = expansionEnd(word, i);
      continue;
    }
    if (word[i] === "[") depth++;
    else if (word[i] === "]" && --depth === 0) return word.slice(0, i + 1);
  }
  return word;
}
/** Substitutions arithInners reads per command; more are dropped (each is read by the walk's text cap anyway). */
const ARITH_TEXTS_MAX = 16;

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "rbash", "yash", "posh"]);
const PYTHON = /^(python[\d.]*|pypy[\d.]*|py)$/;

function innerOf(name: string, args: string[], simple: Simple, raws: string[] | null = null, lead: readonly string[] = [], env: ReadonlyMap<string, string> = new Map()): Inner[] {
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
    case "trap": return trapInner(args);
    // `. { ... }` runs a PowerShell script block only when the block is its first argument; any other `.` or source
    // reads a file, stdin included (`. /dev/stdin {x} <<'EOF'` sources the heredoc in bash, F1-8). A block first is read
    // both ways.
    case "source": case ".": return psBlockFirst(args, raws) ? [...(psBlockAt(args, raws) ?? []), ...sourceInner(args, simple)] : sourceInner(args, simple);
    case "watch": return watchInner(args);
    case "su": case "runuser": return suInner(args);
    case "at": case "batch": return atInner(args, simple);
    case "npx": case "pnpx": case "npm": case "pnpm": case "yarn": return runnerCallInner(name, args);
    case "flock": return flockInner(args);
    case "find": return findInner(args);
    case "cmd": return cmdInner(args, raws);
    case "powershell": case "pwsh": return powershellInner(args, name, raws, simple);
    case "iex": case "invoke-expression": return iexInner(args, simple, raws);
    case "foreach-object": case "%": case "foreach": case "where-object": case "?": case "where": case "invoke-command": case "icm":
    case "start-job": case "sajb": case "start-threadjob":
    // PowerShell's language blocks and the cmdlets that time or trace a block run it here (F1-41).
    case "try": case "catch": case "finally": case "measure-command": case "trace-command": return psBlockAt(args, raws) ?? [];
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
    case "git": case "hub": return [...gitAliasInner(args, lead, env), ...submoduleInner(args)];
    case "parallel": return parallelInner(args, simple);
    // Programs that load secrets or settings and run what follows `--` (`op run --env-file=.env -- git push`).
    case "op": case "doppler": case "dotenv": case "dotenvx": case "aws-vault": case "infisical": case "chamber": case "mise": {
      const at = args.indexOf("--");
      return at >= 0 && at + 1 < args.length ? [{ kind: "argv", words: args.slice(at + 1) }] : [];
    }
    default: return [];
  }
}

/** git's global options that take the next word as their value (or after `=`). */
const GIT_GLOBAL_VALUES = set("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--list-cmds", "--attr-source");
/**
 * git's own commands. git ignores an alias with one of these names (an alias named push never replaces the push), so
 * only another name is looked up as an alias. The outbound reader holds any other name as a possible push (R3-29).
 * The list is `git --list-cmds=main` (git 2.50) less the commands that reach another host or serve the repository and
 * are not read as such (`daemon`, `imap-send`, `p4`, `shell`, `web--browse`, `remote-ext`, `remote-fd`): those stay
 * held. The credential helpers git ships (`credential-store`, `credential-cache`, `credential-osxkeychain`) are local
 * programs; one git does not ship (`credential-manager`, a `git-credential-NAME` on the PATH) stays held, as any other
 * `git-NAME` program does (F1-50).
 */
export const GIT_COMMANDS = set(
  "add", "am", "annotate", "apply", "archive", "backfill", "bisect", "blame", "branch", "bugreport", "bundle", "cat-file", "check-attr",
  "check-ignore", "check-mailmap", "check-ref-format", "checkout", "checkout--worker", "checkout-index", "cherry", "cherry-pick", "citool",
  "clean", "clone", "column", "commit", "commit-graph", "commit-tree", "config", "count-objects", "credential", "credential-cache",
  "credential-cache--daemon", "credential-osxkeychain", "credential-store", "describe", "diagnose", "diff", "diff-files", "diff-index",
  "diff-pairs", "diff-tree", "difftool", "difftool--helper", "fast-export", "fast-import", "fetch", "fetch-pack", "filter-branch",
  "fmt-merge-msg", "for-each-ref", "for-each-repo", "format-patch", "fsck", "fsck-objects", "fsmonitor--daemon", "gc", "get-tar-commit-id",
  "grep", "gui", "gui--askpass", "hash-object", "help", "hook", "http-backend", "http-fetch", "index-pack", "init", "init-db", "instaweb",
  "interpret-trailers", "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit", "maintenance", "merge", "merge-base",
  "merge-file", "merge-index", "merge-octopus", "merge-one-file", "merge-ours", "merge-recursive", "merge-recursive-ours",
  "merge-recursive-theirs", "merge-resolve", "merge-subtree", "merge-tree", "mergetool", "mktag", "mktree", "multi-pack-index", "mv",
  "name-rev", "notes", "pack-objects", "pack-redundant", "pack-refs", "patch-id", "pickaxe", "prune", "prune-packed", "pull", "push",
  "quiltimport", "range-diff", "read-tree", "rebase", "receive-pack", "reflog", "refs", "remote", "repack", "replace", "replay",
  "request-pull", "rerere", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "scalar", "send-email", "send-pack",
  "sh-i18n--envsubst", "shortlog", "show", "show-branch", "show-index", "show-ref", "sparse-checkout", "stage", "stash", "status",
  "stripspace", "submodule", "submodule--helper", "switch", "symbolic-ref", "tag", "unpack-file", "unpack-objects", "update-index",
  "update-ref", "update-server-info", "upload-archive", "upload-archive--writer", "upload-pack", "var", "verify-commit", "verify-pack",
  "verify-tag", "version", "whatchanged", "worktree", "write-tree",
);
/** How many values of one alias gitAliasInner reads (every one is read: which one wins is not always known). */
const GIT_ALIAS_VALUES_MAX = 4;
/**
 * git settings (lower case, as gitAliasInner keeps them) whose value git runs as a command line: the file system
 * monitor hook (`status`, `diff`, `add` run it), ssh, the pager, the editors, credential helpers, diff and merge
 * drivers, filters, the askpass and proxy programs, gpg, the remote side programs of a local transport, and the tool
 * commands of difftool, mergetool, help and send-email (R3-10); the trailer commands of interpret-trailers and commit
 * --trailer, the alternate refs command of a fetch, gpg's default ssh key command, the IMAP tunnel, the archive
 * filters of `git archive --format`, the git gui tools, instaweb's server and browser, and send-email's settings of
 * one identity (F1-11). A submodule's `update` setting is a command only when it starts with `!` (gitAliasInner).
 * A command key set on disk (`git config KEY VALUE`) and run by a later git call is not read (Known limit 7).
 */
const GIT_COMMAND_KEYS =
  /^(?:core\.(?:fsmonitor|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)|sequence\.editor|pager\..+|diff\.external|diff\..+\.(?:command|textconv)|merge\..+\.driver|filter\..+\.(?:clean|smudge|process)|credential(?:\..+)?\.helper|gpg(?:\..+)?\.program|gpg\.ssh\.defaultkeycommand|remote\..+\.(?:uploadpack|receivepack)|uploadpack\.packobjectshook|interactive\.difffilter|(?:difftool|mergetool|man|browser)\..+\.(?:cmd|path)|sendemail\.(?:.+\.)?(?:smtpserver|tocmd|cccmd|headercmd|sendmailcmd)|trailer\..+\.(?:cmd|command)|imap\.tunnel|tar\..+\.command|guitool\..+\.cmd|instaweb\.(?:httpd|browser)|submodule\..+\.update)$/;
/** Variables in git's environment whose value git (or ssh under it) runs as a command (R3-10). */
const GIT_COMMAND_VARS: readonly string[] = ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_PAGER", "PAGER", "GIT_EDITOR", "VISUAL", "EDITOR", "GIT_SEQUENCE_EDITOR",
  "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND"];
/** A boolean setting value (`core.fsmonitor=true` starts git's own monitor; `pager.log=false`): no command. */
const GIT_BOOL = /^(?:true|false|yes|no|on|off|1|0)$/i;

/**
 * `git -c alias.NAME=VALUE NAME args` (or `--config-env alias.NAME=VAR`, or the alias set by GIT_CONFIG_COUNT /
 * GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> or GIT_CONFIG_PARAMETERS in front of git or set earlier in the text) runs
 * what the alias names: a plain alias is the git command `git <globals> VALUE args`, a `!` alias the shell command line
 * `VALUE args`. Every value set for the name is read. A name that is one of git's own commands (GIT_COMMANDS) is never
 * an alias: git ignores such aliases. The destructive reader resolves aliases itself too (destructive.ts gitRule); this
 * hands the command on to every other reader. `env`: variables set or exported by earlier commands (Collector.env, R2-34).
 * The value of a setting or variable git runs as a command (GIT_COMMAND_KEYS, GIT_COMMAND_VARS: `-c core.fsmonitor=...`,
 * `GIT_SSH_COMMAND=...`) is shell text of its own for any git command, its own commands included (R3-10).
 */
function gitAliasInner(args: string[], lead: readonly string[], env: ReadonlyMap<string, string> = new Map()): Inner[] {
  const globals: string[] = [];
  const values: { key: string; value: string }[] = [];
  const config = (pair: string) => {
    const eq = pair.indexOf("=");
    if (eq > 0) values.push({ key: pair.slice(0, eq).toLowerCase(), value: pair.slice(eq + 1) });
  };
  const assigns = lead.filter((w) => ASSIGN.test(w));
  // What git's environment holds: variables set earlier in the text, then this command's own assignments.
  const vars = new Map(env);
  for (const a of assigns) {
    const eq = a.indexOf("=");
    vars.set(a.slice(0, eq), a.slice(eq + 1));
  }
  // `--config-env key=VAR`: the value is VAR's, when Align knows it.
  const configEnv = (pair: string) => {
    const eq = pair.indexOf("=");
    if (eq <= 0) return;
    const value = vars.get(pair.slice(eq + 1));
    if (value !== undefined) config(`${pair.slice(0, eq)}=${value}`);
  };
  const keys = new Map<string, string>();
  const envValues = new Map<string, string>();
  for (const a of [...vars].map(([k, v]) => `${k}=${v}`)) {
    const m = /^GIT_CONFIG_(KEY|VALUE)_(\d+)=([\s\S]*)$/.exec(a);
    if (m) {
      (m[1] === "KEY" ? keys : envValues).set(m[2], m[3]);
      continue;
    }
    const params = /^GIT_CONFIG_PARAMETERS=([\s\S]*)$/.exec(a);
    // 'key'='value' pairs (older git wrote 'key=value').
    if (params) for (const p of params[1].matchAll(/'([^']*)'(?:='([^']*)')?/g)) config(p[2] === undefined ? p[1] : `${p[1]}=${p[2]}`);
  }
  for (const [n, key] of keys) {
    const v = envValues.get(n);
    if (v !== undefined) config(`${key}=${v}`);
  }
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i];
    if (!t.startsWith("-")) break;
    globals.push(t);
    if (t.startsWith("--config-env=")) configEnv(t.slice("--config-env=".length));
    if (/^--[a-z-]+=/.test(t)) continue;
    if (GIT_GLOBAL_VALUES.has(t) && args[i + 1] !== undefined) {
      if (t === "-c") config(args[i + 1]);
      else if (t === "--config-env") configEnv(args[i + 1]);
      globals.push(args[++i]);
    }
  }
  // Settings and variables whose value git runs as a command, whatever the git command is (`git -c core.fsmonitor=...
  // status`, `GIT_SSH_COMMAND=... git fetch`): each value is shell text of its own (R3-10). Every one is handed on: the
  // walk's text cap (MAX_TEXTS) bounds them and says when it dropped one, so padding hides none (fail closed).
  const out: Inner[] = [];
  const runs = (value: string, key: string): void => {
    const v = value.trim();
    if (!v || GIT_BOOL.test(v)) return;
    // `submodule.NAME.update=!cmd` runs cmd; `checkout`, `rebase`, `merge` and `none` are modes (F1-11).
    if (/^submodule\..+\.update$/.test(key) && !v.startsWith("!")) return;
    if (/^credential(?:\..+)?\.helper$/.test(key) && !v.startsWith("!")) {
      // A helper by name runs `git credential-NAME`, by path the program itself, through the shell either way. A helper
      // git ships (`store`, `cache`, `osxkeychain`: GIT_COMMANDS) given as plain words (`cache --timeout=60`) is its
      // own local program, with nothing to read; any other name may be an alias or a `git-credential-NAME` on the PATH,
      // and is handed on (held as one, F1-50), as is any value with shell syntax (`store --file=$(cmd)`).
      if (/^(?:\/|~|[A-Za-z]:[\\/])/.test(v)) out.push({ kind: "shell", text: v });
      else if (!(/^[\w.-]+(?:[ \t]+[\w.,:=/@+%-]+)*$/.test(v) && GIT_COMMANDS.has(`credential-${v.split(/[ \t]/)[0]}`))) out.push({ kind: "shell", text: `git credential-${v}` });
    } else out.push({ kind: "shell", text: v.startsWith("!") ? v.slice(1) : v });
  };
  for (const { key, value } of values) if (GIT_COMMAND_KEYS.test(key)) runs(value, key);
  for (const name of GIT_COMMAND_VARS) {
    const value = vars.get(name);
    if (value !== undefined) runs(value, name);
  }
  const sub = args[i];
  if (sub === undefined || GIT_COMMANDS.has(sub)) return out;
  const key = `alias.${sub.toLowerCase()}`;
  const rest = args.slice(i + 1);
  for (const { value } of values.filter((v) => v.key === key).slice(-GIT_ALIAS_VALUES_MAX)) {
    const v = value.trim();
    if (!v) continue;
    if (v.startsWith("!")) out.push({ kind: "shell", text: [v.slice(1), shellJoin(rest)].filter(Boolean).join(" ") });
    else out.push({ kind: "argv", words: [...assigns, "git", ...globals, ...(readShell(v)[0]?.words ?? []), ...rest] });
  }
  return out;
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

/**
 * `trap 'command' SIGNAL...`: the shell runs the command when the signal comes, and on EXIT as soon as it ends, so the
 * command is read as shell code. `trap -p` and `trap -l` only print, and `trap - SIGNAL` or `trap '' SIGNAL` set no
 * command. A lone word is read too (bash takes it as a signal; reading it as a command only fails closed).
 */
function trapInner(args: string[]): Inner[] {
  let i = 0;
  for (; i < args.length && /^-[A-Za-z]+$/.test(args[i]); i++) if (/[lp]/.test(args[i])) return [];
  if (args[i] === "--") i++;
  const action = args[i];
  return action === undefined || action === "" || action === "-" ? [] : [{ kind: "shell", text: action }];
}

/** `source FILE` and `. FILE` run the file in this shell: stdin or a static `<(...)` is read as shell code. */
function sourceInner(args: string[], simple: Simple): Inner[] {
  const file = args[0] === "--" ? args[1] : args[0];
  const body = scriptText(file, simple);
  return body === null ? [] : [{ kind: "shell", text: body }];
}

/** Whether a text may run `source` or `.` (a cheap test before sourcedText reads it). */
const SOURCE_WORD = /(?:^|[\s;&|({!])(?:source|\.)(?=\s)/;

/**
 * The shell code one simple command `seg` runs in the current shell with `source FILE` or `. FILE` (R3-33): the text
 * of stdin (`-`, /dev/stdin, fd 0) given by a here-string, a heredoc or a static pipe in `seg`, or of a static `<(...)`;
 * null when the file is stdin or a process substitution whose text Align cannot read (stdin from elsewhere, a heredoc
 * whose body is not in `seg`, `<(curl ...)`); undefined for any other command and for a script file on disk, which is
 * not read (Known limits 7). The readers that follow `cd` read the text in place, as for `eval`, so a `cd` in it moves
 * the commands after it; on null they no longer know the folder.
 */
export function sourcedText(seg: string): string | null | undefined {
  return sourcedTexts(seg)[0];
}

/**
 * sourcedText for every `source` or `.` command of a whole command line, in the order they are written. The readers
 * that split a line at `<(` (splitOps) see `. <` as one command and the substitution as the next: they take the k-th
 * entry for their k-th source command. A source command those readers do not see as a command of its own (inside
 * backticks, a `$(...)` within double quotes, a funsub or a heredoc body: Simple.hidden) is left out, so the k-th entry
 * stays the k-th one they see (F1-33); a reader that counts a different number of source commands than this gives reads
 * none of them (sourceCountsDiffer). A line Align cannot read gives one null.
 */
export function sourcedTexts(text: string): (string | null | undefined)[] {
  if (typeof text !== "string" || !SOURCE_WORD.test(` ${text}`)) return [];
  let made: Simple[];
  try {
    made = readShell(text);
  } catch {
    return [null];
  }
  const out: (string | null | undefined)[] = [];
  for (const simple of made) {
    if (simple.hidden) continue;
    const words = [...simple.words];
    const at = programAt(words);
    if (at < 0) continue;
    const name = progName(words[at]);
    if (name !== "source" && name !== ".") continue;
    const args = words.slice(at + 1);
    const file = args[0] === "--" ? args[1] : args[0];
    const fromStdin = file === "-" || /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(file ?? "");
    if (file === undefined || (!fromStdin && !/^<\([\s\S]*\)$/.test(file))) {
      out.push(undefined);
      continue;
    }
    const body = scriptText(file, simple);
    // A heredoc whose body the caller took out of the text reads as empty here: not known.
    out.push(body === null || (body === "" && /<<(?!<)/.test(text)) ? null : body);
  }
  return out;
}

/** The text a command reads on stdin: its heredoc or here-string, or what `echo`, `printf` or `cat` pipes into it. */
function stdinText(simple: Simple): string | null {
  if (simple.stdin !== null) return simple.stdin;
  return simple.pipeIn ? staticOutput(simple.pipeIn) : null;
}

/**
 * The other reading of the text a command reads on stdin, or null when there is none: an `echo` piped in without -e
 * prints its escapes as written in bash, but zsh (the default shell on macOS) and macOS /bin/sh decode them
 * (`echo 'rm -rf \x7e' | sh`), so the decoded text is read too (R2-36).
 */
function stdinAlt(simple: Simple): string | null {
  if (simple.stdin !== null || !simple.pipeIn) return null;
  return staticOutput(simple.pipeIn, true);
}

/**
 * The output of `echo`, `printf` or `cat` (of its own stdin) with literal arguments, or of a `{ ...; }` group of them,
 * or null for anything else. `alt`: the output with a plain echo's escapes decoded (stdinAlt), null when that changes
 * nothing.
 */
function staticOutput(p: Simple, alt = false): string | null {
  if (p.group) {
    let changed = false;
    const parts: string[] = [];
    for (const g of p.group) {
      const other = alt ? staticOutput(g, true) : null;
      if (other !== null) changed = true;
      const out = other ?? staticOutput(g);
      if (out !== null) parts.push(out);
    }
    return (alt && !changed) || !parts.length ? null : parts.join("");
  }
  const words = [...p.words];
  const at = programAt(words);
  if (at === TOO_WRAPPED) return null;
  if (at < 0) return alt ? null : p.stdin;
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
    if (alt) {
      const decoded = escapes ? null : decodeShellEscapes(s, "echo");
      return decoded === null || decoded === s ? null : decoded + "\n";
    }
    return (escapes ? decodeShellEscapes(s, "echo") : s) + "\n";
  }
  if (alt) return null;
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
  // PowerShell's Write-Output (and its alias write) prints each argument on a line of its own (`Write-Output 'git push'
  // | iex`, F1-41); the words -NoEnumerate and -InputObject are its parameters, not text.
  if (name === "write-output" || name === "write") {
    const out = args.filter((a) => !/^-(?:noenumerate|inputobject):?$/i.test(a));
    return out.length ? out.map((a) => `${a}\n`).join("") : null;
  }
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
    // `--`, and a lone `-` or `+`, end the options (bash reads `-` as `--`): the next word is the command or script
    // (`bash -c - 'cmd'`, `bash -c + 'cmd'`, R3-24).
    if (a === "--" || a === "-" || a === "+") {
      i++;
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
    if (a.startsWith("-") || a.startsWith("+")) {
      // Each `o` or `O` in a cluster takes the next word as its value, wherever it stands (`-co pipefail`, `-oc
      // pipefail`, `-cO extglob`), and the cluster's other letters still count (R3-24). `-C` is fish's init command;
      // in the other shells it is noclobber (`bash -Cc 'cmd'`).
      let values = 0;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (ch === "c") c = true;
        else if (ch === "s") fromStdin = true;
        else if (ch === "C" && a[0] === "-" && fish) {
          found.push({ kind: "shell", text: a.slice(j + 1) || (args[++i] ?? "") });
          break;
        } else if (ch === "o" || ch === "O") values++;
      }
      i += values;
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

/** `git submodule foreach 'cmd'` runs cmd in a shell, in each submodule. */
function submoduleInner(args: string[]): Inner[] {
  const at = args.indexOf("submodule");
  const each = at < 0 ? -1 : args.indexOf("foreach", at + 1);
  if (each < 0) return [];
  let i = each + 1;
  while (args[i] === "--recursive" || args[i] === "--quiet" || args[i] === "-q" || args[i] === "--") i++;
  return i < args.length ? [{ kind: "shell", text: args.slice(i).join(" ") }] : [];
}

/** GNU parallel's options that take the next word as their value. */
const PARALLEL_VALUES = set("j", "P", "a", "C", "d", "E", "I", "L", "N", "n", "s", "S", "--jobs", "--max-procs", "--arg-file", "--colsep", "--delimiter", "--eof",
  "--max-args", "--max-replace-args", "--max-lines", "--max-chars", "--sshlogin", "--sshloginfile", "--slf", "--delay", "--timeout", "--joblog", "--retries", "--results",
  "--tmpdir", "--workdir", "--wd", "--halt", "--load", "--memfree", "--nice", "--tagstring", "--env", "--basefile", "--bf");
/** Command lines parallelInner writes out for one parallel; the command is the same for the rest. */
const PARALLEL_LINES_MAX = 16;

/**
 * The command lines GNU parallel gives to a shell: its command with each argument after `:::`, or, with no command, the
 * arguments themselves or the lines it reads on stdin. A command whose arguments come from somewhere else (stdin, a
 * file, several lists) is given as written.
 */
function parallelInner(args: string[], simple: Simple): Inner[] {
  const words = args.slice(scanOpts(args, PARALLEL_VALUES, set()).rest);
  const mark = words.findIndex((w) => /^::::?\+?$/.test(w));
  const command = (mark < 0 ? words : words.slice(0, mark)).join(" ");
  const given = mark >= 0 && words[mark] === ":::" ? words.slice(mark + 1) : [];
  const shell = (text: string): Inner => ({ kind: "shell", text });
  if (!command) {
    if (given.length) return given.filter((w) => !/^::::?\+?$/.test(w)).map(shell);
    const text = mark < 0 ? stdinText(simple) : null;
    return text !== null && text.trim() ? [shell(text)] : [];
  }
  if (!given.length || given.some((w) => /^::::?\+?$/.test(w))) return [shell(command)];
  return given.slice(0, PARALLEL_LINES_MAX).map((w) => {
    const value = `'${w.replaceAll("'", "'\\''")}'`;
    const filled = command.replaceAll(/\{1?\}/g, () => value);
    return shell(filled === command ? `${command} ${value}` : filled);
  });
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
    return cmdTexts(text);
  }
  // The command may be joined to the switch: `cmd /c"rd /s /q C:\x"`, `cmd /s/c"..."`, `cmd /crd /s /q C:\x`.
  const joined = args.findIndex((a) => /^(?:(?:\/[A-Za-z])*?|(?:\/[A-Za-z])+:\S*?)\/[ckCK]\S/.test(a));
  if (joined < 0) return [];
  const own = raws && raws.length === args.length ? raws : args;
  const first = own[joined].replace(/^(?:(?:\/[A-Za-z])*?|(?:\/[A-Za-z])+:\S*?)\/[ckCK]/, "");
  let text = [first, ...own.slice(joined + 1)].join(" ");
  if (/^".*"$/s.test(text)) text = text.slice(1, -1);
  return text.trim() ? cmdTexts(text) : [];
}

/**
 * The text cmd.exe runs, as written and, when it holds a caret, also with cmd's escape removed (R2-25): outside double
 * quotes `^` takes the next character as itself, so `r^d /s /q C:\x` runs rd and `g^it pu^sh` runs git push. Both
 * are read (fail closed).
 */
function cmdTexts(text: string): Inner[] {
  const out: Inner[] = [{ kind: "shell", text }];
  const plain = cmdCarets(text);
  if (plain !== text && plain.trim()) out.push({ kind: "shell", text: plain });
  return out;
}

/** `text` with cmd.exe's caret escapes removed outside double quotes (`^^` is one `^`, a caret at the end is dropped). */
function cmdCarets(text: string): string {
  if (!text.includes("^")) return text;
  let out = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    if (c === "^" && !quoted) {
      if (i + 1 < text.length) out += text[++i];
      continue;
    }
    out += c;
  }
  return out;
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
    // -Command by any prefix, and pwsh 7.4's -CommandWithArgs (-cwa, or a prefix of the full name past -command): its
    // first value is the command, the words after it its $args, read as part of the text (fail closed; R2-25).
    if (/^[-/](c|co|com|comm|comma|comman|command)$/.test(lower) || /^[-/](cwa|commandw(?:i(?:t(?:h(?:a(?:r(?:gs?)?)?)?)?)?)?)$/.test(lower)) {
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

/**
 * PowerShell's Invoke-Expression (`iex`): its string is a command line PowerShell runs (R3-41), given as the -Command
 * value (by any prefix), as the words left after the other parameters, or on the pipeline (`'git push' | iex`, `echo
 * '...' | iex`). Read as shell text, as `eval` is.
 */
function iexInner(args: string[], simple: Simple, raws: string[] | null = null): Inner[] {
  const own = raws && raws.length === args.length ? raws : null;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const quoted = own !== null && /^["']/.test(own[i]);
    // A parameter name (`-Command`, `-C:`, `-Verbose`) is not part of the string; the -Command value is (`-C:'git
    // push'`). A common parameter's value is not either (`-ErrorAction Stop`, `-ev:err`, F1-41).
    const param = quoted ? null : /^-([A-Za-z]+)(:?)([\s\S]*)$/.exec(args[i]);
    if (param) {
      const pname = param[1].toLowerCase();
      if ("command".startsWith(pname)) {
        if (param[2] === ":" && param[3] !== "") words.push(param[3]);
      } else if (psCommonValue(pname) && param[2] === "" && param[3] === "") i++;
      continue;
    }
    words.push(args[i]);
  }
  if (words.length) return [{ kind: "shell", text: words.join(" ") }];
  const piped = stdinText(simple);
  if (piped !== null && piped.trim()) return [{ kind: "shell", text: piped }];
  // A string literal piped in is PowerShell's output of itself (`'git push origin main' | iex`): one quoted word.
  const p = simple.pipeIn;
  if (p && !p.group && p.words.length === 1 && p.raws && /^["']/.test(p.raws[0] ?? "") && p.words[0].trim()) return [{ kind: "shell", text: p.words[0] }];
  return [];
}

/**
 * PowerShell's common parameters that take a value (every cmdlet has them), and their aliases: Invoke-Expression's
 * string is not their value (`iex -ErrorAction Stop 'git push'` runs `git push`, F1-41).
 */
const PS_COMMON_VALUES: readonly string[] = ["erroraction", "warningaction", "informationaction", "progressaction", "errorvariable", "warningvariable",
  "informationvariable", "outvariable", "outbuffer", "pipelinevariable"];
const PS_COMMON_ALIASES = set("ea", "wa", "infa", "proga", "ev", "wv", "iv", "ov", "ob", "pv");

/**
 * Whether a parameter name (lower case, no dash) is a common parameter that takes a value: an alias, or a prefix of
 * one's full name. A prefix two of them share (`-e`) is refused by PowerShell, so the call runs nothing either way.
 */
function psCommonValue(name: string): boolean {
  return PS_COMMON_ALIASES.has(name) || (name.length > 0 && PS_COMMON_VALUES.some((full) => full.startsWith(name)));
}

/** Whether the first argument opens a PowerShell script block (`. { ... }`, `. {x}`), as written or with quotes removed. */
function psBlockFirst(args: readonly string[], raws: readonly string[] | null = null): boolean {
  const own = raws && raws.length === args.length ? raws : args;
  return args.length > 0 && (args[0].startsWith("{") || own[0].startsWith("{"));
}

/**
 * A program word with a script block glued to it (`%{`, `?{`, `ForEach-Object{`, `.{`, `try{Remove-Item`): the name
 * before the brace and the rest, which starts with it, or null. PowerShell reads `1..3 | %{ git push }` as `%` given a
 * block; bash reads a program named `%{`, so this is a reading of its own (F1-41). Only a name with no quote or
 * expansion in it is split; `raw` is the word as written, when known.
 */
function psGluedBlock(word: string, raw: string | null): { name: string; rest: string; restRaw: string | null } | null {
  const m = /^([A-Za-z][A-Za-z0-9_.-]*|[%?.&])\{/.exec(raw ?? word);
  if (!m || !word.startsWith(`${m[1]}{`)) return null;
  return { name: m[1], rest: word.slice(m[1].length), restRaw: raw === null ? null : raw.slice(m[1].length) };
}

/**
 * The script blocks of a PowerShell command that runs one (R3-41): `ForEach-Object { ... }` (and `%`, `foreach`),
 * `Where-Object` (`?`, `where`), `Invoke-Command` (`icm`, `-ScriptBlock`), `Start-Job` (`sajb`), `Start-ThreadJob`,
 * `. { ... }`, and the language blocks `try`, `catch` and `finally` and the cmdlets `Measure-Command` and
 * `Trace-Command` (F1-41). The words from the first one that opens a block are joined as written, and every brace outside
 * quotes and outside a `${...}` variable becomes a command break (psBraceBreaks), so each block's commands (and those of a block inside
 * one: `if (x) { Remove-Item y }`) are read as typed. A `;` inside a block ends the shell's own command there, and the
 * words after it are read as a command of their own anyway. Null when no word opens a block.
 */
function psBlockAt(args: string[], raws: string[] | null = null): Inner[] | null {
  const own = raws && raws.length === args.length ? raws : args;
  const k = args.findIndex((a, i) => a.startsWith("{") || own[i].startsWith("{"));
  if (k < 0) return null;
  const text = psBraceBreaks(own.slice(k).join(" "));
  return text ? [{ kind: "shell", text }] : [];
}

/**
 * PowerShell text with every brace outside quotes and outside a `${...}` variable made a command break (` ; `), so the
 * commands of each script block are read as typed: psBlockAt's reading of a block, and psStatementBlocks' of a line.
 */
function psBraceBreaks(joined: string): string {
  const pieces: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    if (c === "$" && joined[i + 1] === "{") {
      const close = joined.indexOf("}", i + 2);
      const end = close < 0 ? joined.length : close + 1;
      cur += joined.slice(i, end);
      i = end - 1;
      continue;
    }
    if (c === "{" || c === "}") {
      pieces.push(cur);
      cur = "";
    } else cur += c;
  }
  pieces.push(cur);
  return pieces.map((t) => t.trim()).filter((t) => t !== "").join(" ; ");
}

/**
 * A PowerShell statement header followed by its block (`if($x){git push}`, `foreach ($f in $files){Remove-Item $f}`,
 * `switch ($x) { a { git push } }`, `while ($true) {git push}`), or the call operator given a block glued to its first
 * command (`& {git push}`): bash reads such a brace as part of a word, not as a group, so no reader saw the block's
 * commands (F1-41).
 */
const PS_STATEMENT_BLOCK = /(?:^|[\s;|&{}(])(?:if|elseif|while|foreach|for|switch|until)\s*\([\s\S]*?\)\s*\{|&\s*\{(?=[^\s}])/i;

/** The line read with every brace a command break (psBraceBreaks), when it holds PS_STATEMENT_BLOCK; else null. */
function psStatementBlocks(text: string): string | null {
  if (!text.includes("{") || !PS_STATEMENT_BLOCK.test(text)) return null;
  const read = psBraceBreaks(text);
  return read && read !== text ? read : null;
}

/**
 * The text read the way PowerShell reads a backtick (R3-41): outside single quotes a backtick escapes the character
 * after it (`` g`it `` is `git`, `` Re`move-Item `` is `Remove-Item`), and one at a line end continues the line. Null
 * when the text has no backtick PowerShell would take as an escape there: none at all, or a line that looks like
 * neither Windows (looksWindows) nor a word with a backtick inside it. bash reads such a backtick as a substitution, so
 * this is a reading of its own. `plain`: the text the tests run on (walkAlts: without its placed heredoc bodies, F1-44).
 */
function powershellAlt(text: string, plain = text): string | null {
  if (!plain.includes("`") || !(looksWindows(plain) || /[A-Za-z0-9_-]`[A-Za-z0-9_-]/.test(plain))) return null;
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      out += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === "`") {
      const n = text[i + 1];
      if (n === undefined) break;
      if (n === "\n" || (n === "\r" && text[i + 2] === "\n")) {
        out += " ";
        i += n === "\r" ? 2 : 1;
        continue;
      }
      out += n;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') quote = c;
    out += c;
  }
  return out !== text ? out : null;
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

/** Fold literal string concatenations (`"a"+"b"`, `"a"."b"` in perl/php, `"a" "b"` in python/ruby/awk). */
function foldStringConcats(toks: Token[], lang: CodeLang): Token[] {
  const op = lang === "perl" || lang === "php" ? "." : lang === "python" || lang === "js" || lang === "ruby" ? "+" : null;
  const implicit = lang === "python" || lang === "ruby" || lang === "awk";
  const out: Token[] = [];
  for (let i = 0; i < toks.length; i++) {
    const cur = toks[i];
    if (cur.t === "str" && !cur.tick) {
      let v = cur.v;
      while (i + 1 < toks.length) {
        const next = toks[i + 1];
        if (op && next.t === "p" && next.v === op && i + 2 < toks.length && toks[i + 2].t === "str" && !(toks[i + 2] as { t: "str"; tick: boolean }).tick) {
          v += (toks[i + 2] as { t: "str"; v: string }).v;
          i += 2;
        } else if (implicit && next.t === "str" && !next.tick) {
          v += next.v;
          i += 1;
        } else break;
      }
      out.push({ t: "str", v, tick: false });
    } else {
      out.push(cur);
    }
  }
  return out;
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
  const toks = foldStringConcats(codeTokens(code, lang), lang);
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
