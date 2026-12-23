import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPush, shellCommands } from "./shell-actions.ts";
import { altTexts, arithmeticAt, backtickText, braceExpand, braceExpandInfo, closedBacktick, caseOp, caseWord, commandSubAt, continuesLine, decodeShellEscapes, dollarQuoteEnd, expansionEnd, funsubAt, funsubText, heredocSubstitutions, heredocWord, nestedCommandsInfo, newCaseTrack, sourcedTexts, WORD_BREAK, type CaseTrack } from "./shell-unwrap.ts";
import { gnuBase, programName } from "./tree-writers.ts";
import { isCodeFile } from "./codefiles.ts";
import { checksNothing, kindOf, noTestsRan, RAN_NO_TESTS } from "./check-words.ts";
// Brace expansion lives in shell-unwrap.ts (its program reader expands a brace word too); the readers import it from here.
export { braceExpand, BRACE_WORDS_MAX } from "./shell-unwrap.ts";

// Deterministic shell-command analysis: segment splitting, a stable "command prefix" for spin-loop grouping, test-run
// detection, git subcommand extraction, and the files a command writes. Block rules read commands with shell-actions.ts. The
// readers that decide whether a call may run (the mode, escape, destructive and Proof Gate readers) read a command through gateText, gateSegments,
// shellWords and shellLeadEnd, which follow the shell's comments, line continuations, ANSI-C quotes, background `&`
// and reserved words.

const WRAPPERS = new Set(["sudo", "command", "exec", "env", "nohup", "time", "xargs", "nice", "doas", "genv", "gnohup", "gtime", "gxargs", "gnice"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split a command line on ; && || | ( ) and newlines that are outside quotes. A backslash escapes the next character
 * outside single quotes (so `"a \" > b"` stays one quoted word), as in the shell. The `|` of a `>|` redirection does
 * not split.
 */
export function segments(cmd: string): string[] {
  return splitOps(cmd).map((p) => p.seg);
}

/** Whether the character at `at` follows an odd run of backslashes, so the shell reads it as escaped (R2-35). */
export function escapedAt(text: string, at: number): boolean {
  let n = 0;
  for (let k = at - 1; k >= 0 && text[k] === "\\"; k--) n++;
  return n % 2 === 1;
}

/**
 * One segment of splitOps: its text, the operator that follows it, and how many `(` come right before it (`open`) and
 * `)` right after it (`close`), each set only when there are some (a `( ... )` subshell piped on, R3-53).
 */
export interface OpPart {
  seg: string;
  op: string | null;
  open?: number;
  close?: number;
}

/** Each segment with the operator that follows it (";", "\n", "|", "||", "&&", "(" or ")"; null after the last). */
export function splitOps(cmd: string): OpPart[] {
  const out: OpPart[] = [];
  let cur = "";
  let quote: string | null = null;
  // Operators seen since the last segment ended; parentheses are recorded but never end a segment's operator run.
  let pending: string[] = [];
  const closes = (): void => {
    const close = pending.filter((o) => o === ")").length;
    if (close && out.length) out[out.length - 1].close = close;
  };
  const push = () => {
    if (cur.trim()) {
      if (out.length) out[out.length - 1].op = pending.find((o) => o !== "(" && o !== ")") ?? pending[0] ?? null;
      closes();
      const open = pending.filter((o) => o === "(").length;
      out.push(open ? { seg: cur.trim(), op: null, open } : { seg: cur.trim(), op: null });
      pending = [];
    }
    cur = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\" && quote !== "'" && i + 1 < cmd.length) {
      cur += c + cmd[i + 1];
      i++;
      continue;
    }
    // A `$(...)`, `${...}` or backtick substitution inside double quotes has quotes of its own (`"$(echo "it's")"`):
    // it stays in the word whole, and its quotes neither close nor open the string around it. A backtick substitution
    // outside quotes is a string up to its closing backtick too (`` echo `echo \\'` ; rm -rf ~ ``, R3-9).
    if ((quote === '"' && ((c === "$" && (cmd[i + 1] === "(" || cmd[i + 1] === "{")) || c === "`")) || (quote === null && closedBacktick(cmd, i))) {
      const end = expansionEnd(cmd, i);
      cur += cmd.slice(i, end + 1);
      i = end;
      continue;
    }
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    // `>|` (and `&>|`, `2>|`) is the clobber redirection, not a pipe: the `|` stays in the word (`echo x >| a.ts`). A `>`
    // after an odd run of backslashes is an escaped `>` (`\\>|` pipes); after an even run (`\\\\>|`, an escaped
    // backslash) it is a real `>` (R2-35).
    if (c === "|" && cur.endsWith(">") && !escapedAt(cur, cur.length - 1)) {
      cur += c;
      continue;
    }
    if (c === ";" || c === "\n" || c === "|" || (c === "&" && cmd[i + 1] === "&") || c === "(" || c === ")") {
      push();
      const double = (c === "&" || c === "|") && cmd[i + 1] === c;
      pending.push(double ? c + c : c);
      if (double) i++;
      continue;
    }
    cur += c;
  }
  push();
  closes();
  return out;
}

/**
 * splitOps for a command line read the Windows way (cmd.exe, PowerShell): a backslash is a path separator, not an
 * escape (`dir "C:\work\" ; git commit` is two commands), and a PowerShell backtick at the end of a line continues the
 * line. `amp`: a single `&` ends a command too (cmd.exe's separator, `dir & git commit`; PowerShell's call operator
 * `& "C:\x\git.exe" push` then only starts the next one), except inside a redirection (`2>&1`, `&>log`, `>&2`).
 */
export function splitOpsWindows(cmd: string, amp = false): { seg: string; op: string | null }[] {
  const text = cmd.replace(/`\r?\n/g, " ");
  const out: { seg: string; op: string | null }[] = [];
  let cur = "";
  let quote: string | null = null;
  let pending: string[] = [];
  const push = () => {
    if (cur.trim()) {
      if (out.length) out[out.length - 1].op = pending.find((o) => o !== "(" && o !== ")") ?? pending[0] ?? null;
      out.push({ seg: cur.trim(), op: null });
      pending = [];
    }
    cur = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (amp && c === "&" && text[i + 1] !== "&" && !/[<>]$/.test(cur) && text[i + 1] !== ">") {
      push();
      pending.push("&");
      continue;
    }
    if (c === ";" || c === "\n" || c === "|" || (c === "&" && text[i + 1] === "&") || c === "(" || c === ")") {
      push();
      const double = (c === "&" || c === "|") && text[i + 1] === c;
      pending.push(double ? c + c : c);
      if (double) i++;
      continue;
    }
    cur += c;
  }
  push();
  return out;
}

export function tokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ""));
}

/** Drop leading env assignments and wrapper commands (sudo, env, time, ...). */
export function stripWrappers(toks: string[]): string[] {
  let i = 0;
  while (i < toks.length && (ENV_ASSIGN.test(toks[i]) || WRAPPERS.has(gnuBase(toks[i])))) i++;
  return toks.slice(i);
}

const base = (t: string) => t.slice(t.lastIndexOf("/") + 1);

/** The segment that does the work: skips `cd x`, `source`, `export`, and similar setup segments. */
function mainSegment(cmd: string): string[] {
  const segs = segments(stripHeredocs(cmd)).map((s) => stripWrappers(tokens(s))).filter((t) => t.length > 0);
  const setup = new Set(["cd", "pushd", "popd", "source", ".", "export", "set", "unset", "true", "echo"]);
  return segs.find((t) => !setup.has(base(t[0]))) ?? segs[0] ?? [];
}

/**
 * A stable grouping key: the program plus its first subcommand-like argument, e.g. "npm test", "pytest tests/x.py",
 * "git push", "cargo build". Flags are skipped so `pytest -x tests` and `pytest tests` group together.
 */
export function commandPrefix(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  const toks = dropRedirects(mainSegment(cmd));
  if (toks.length === 0) return null;
  const prog = base(toks[0]);
  // ssh's options take values (`-o BatchMode=yes`): the key is the host, never an option value.
  if (prog === "ssh") {
    const h = sshHost(toks);
    return (h ? `ssh ${h.host}` : "ssh").slice(0, 120);
  }
  const arg = toks.slice(1).find((t) => !t.startsWith("-") && !t.startsWith("<") && !t.startsWith(">"));
  return (arg ? `${prog} ${arg}` : prog).slice(0, 120);
}

/** ssh options that take a value (`-p 22`, `-o Opt=x`, `-i key`): the word after them is not the host. */
const SSH_ARG_OPTS = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);

/** The host of an `ssh ...` word list (user@ dropped) and the index of the word after it (the remote command). */
export function sshHost(words: string[]): { host: string; next: number } | null {
  for (let j = 1; j < words.length; j++) {
    if (SSH_ARG_OPTS.has(words[j])) j++;
    else if (!words[j].startsWith("-")) return { host: words[j].replace(/^[^@]*@/, ""), next: j + 1 };
  }
  return null;
}

/**
 * Remove redirections from a word list: `2>&1`, `>/dev/null`, `<<HEREDOC`, and `> file` / `< file` with their target.
 * They are plumbing, not part of what ran.
 */
export function dropRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const m = /^(\d*|&)(>>?\|?|<<?<?)(.*)$/.exec(words[i]);
    if (!m) out.push(words[i]);
    else if (m[3] === "") i++; // the target is the next word
  }
  return out;
}

// Test runs, matched at the command position (after wrappers and runners), never as an argument or inside quotes.
// Custom harnesses count too: a Python script under tests/ or named test_*.py, *_test.py, calibration.py, clock.py,
// eval*.py or verify*.py, and shell scripts named *test*.sh, *verify*.sh or *gauntlet*.sh (run directly or via sh/bash).
const SCRIPT_TEST =
  /^python[\d.]* (-\S+ )*(\S*\/)?(tests?\/\S+\.py|test_[\w.-]*\.py|[\w.-]*_test\.py|calibration\.py|clock\.py|eval[\w.-]*\.py|verify[\w.-]*\.py)\b|^((ba|z)?sh (-\S+ )*)?\S*(test|verify|gauntlet)[\w.-]*\.sh\b/;
const TEST_AT = new RegExp(
  /^(pytest|py\.test|jest|vitest|mocha|ava|rspec|phpunit|ctest|tox|nox|bats|unittest)\b|^playwright test\b|^cypress run\b|^(npm|pnpm|yarn|bun) (run )?(test|t)\b|^(cargo|go|deno|dotnet|mix|swift|zig) (test|check)\b|^(gradle|gradlew|mvn) (\S+ )*(test|check)\b|^make (-\S+ )*(test|check)\b|^node( --[a-z-]+(=\S+)?)* --test\b|^\S*test\.sh\b/.source + "|" + SCRIPT_TEST.source,
);

const RUNNERS: string[][] = [["npx"], ["bunx"], ["pnpx"], ["uvx"], ["pnpm", "exec"], ["pnpm", "dlx"], ["yarn", "dlx"], ["uv", "run"], ["poetry", "run"], ["pipenv", "run"], ["bundle", "exec"], ["hatch", "run"], ["pdm", "run"]];

/** The words of a segment from the command that actually runs: wrappers, runners and `python -m` removed. */
export function commandWords(seg: string): string[] {
  const raw = tokens(seg);
  if (raw[0] === "command" && /^-[vV]$/.test(raw[1] ?? "")) return []; // `command -v x` only looks x up
  let t = stripWrappers(dropRedirects(raw));
  for (let again = true; again && t.length; ) {
    again = false;
    for (const r of RUNNERS) {
      if (r.every((w, i) => t[i] === w)) {
        t = t.slice(r.length);
        while (t[0]?.startsWith("-")) t = t.slice(1); // npx -y, uv run --with x is rare enough to keep simple
        again = true;
        break;
      }
    }
  }
  if (t.length > 2 && /^(python[\d.]*|\$\{?\w+\}?)$/.test(base(t[0])) && t[1] === "-m") t = t.slice(2);
  if (t.length) t = [base(t[0]), ...t.slice(1)];
  return t;
}

function segmentMatches(seg: string, re: RegExp, depth = 0): boolean {
  const words = commandWords(seg);
  if (!words.length) return false;
  // ssh host 'remote command': judge the remote command.
  if (words[0] === "ssh" && depth < 2) {
    const remote = words[words.length - 1];
    return words.length > 2 && segments(stripHeredocs(remote)).some((r) => segmentMatches(r, re, depth + 1));
  }
  return re.test(words.join(" ")) && !checksNothing(words);
}

/** Judged per segment with heredoc bodies removed: words inside a script body are not commands that ran. */
export function isTestCommand(cmd: string | null | undefined): boolean {
  return !!cmd && segments(stripHeredocs(cmd)).some((s) => segmentMatches(s, TEST_AT));
}

/** Shell words that open a loop, a loop body, a branch or a group; the command after them is the one that runs. */
const LOOP_WORDS = new Set(["while", "until", "do", "if", "then", "elif", "else", "{", "!"]);
/** Programs that only wait: `sleep`, the shell's `wait`, and PowerShell's `Start-Sleep` (its alias `sleep` is covered). */
const POLL_PROGRAMS = new Set(["sleep", "wait", "start-sleep"]);

/**
 * True when some simple command in the line is a pure wait: its program is `sleep` or `wait` (any case, any path, after
 * env assignments and wrappers). Loop bodies count, so `while true; do sleep 5; done` and `until curl -s x; do sleep 1;
 * done` are polling, and so is `npm start & wait`. `echo sleep`, `sleepy` and words inside heredoc bodies are not.
 */
export function isPollingCommand(cmd: string | null | undefined): boolean {
  if (!cmd) return false;
  for (const seg of segments(stripHeredocs(cmd))) {
    for (const part of splitBackground(seg)) {
      let words = commandWords(part);
      while (words.length && LOOP_WORDS.has(words[0])) words = stripWrappers(words.slice(1));
      if (words.length && POLL_PROGRAMS.has(base(words[0]).toLowerCase())) return true;
    }
  }
  return false;
}

/** Split a segment on a background `&` outside quotes (`a & b`); `&>`, `>&2` and `<&3` are redirections, not splits. */
export function splitBackground(seg: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "\\" && quote !== "'" && i + 1 < seg.length) {
      cur += c + seg[++i];
      continue;
    }
    // A substitution inside double quotes keeps its own quotes, and a backtick substitution is read whole (splitOps).
    if ((quote === '"' && ((c === "$" && (seg[i + 1] === "(" || seg[i + 1] === "{")) || c === "`")) || (quote === null && closedBacktick(seg, i))) {
      const end = expansionEnd(seg, i);
      cur += seg.slice(i, end + 1);
      i = end;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "&" && seg[i - 1] !== ">" && seg[i - 1] !== "<" && seg[i + 1] !== ">") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.filter((s) => s.trim());
}

// ---- Reading a command line for the gates ---------------------------------------------------------------------------

/** One context of gateText's reading: the line, a `$(...)`, a backtick substitution, a `${...}` or arithmetic. */
interface GateFrame {
  kind: "root" | "comsub" | "backtick" | "param" | "arith";
  quote: null | "'" | '"';
  depth: number;
  /** In a `$(...)`: the case statements open in it, so a pattern's `)` closes nothing (caseWord, caseOp; F1-13). */
  track?: CaseTrack;
}

/**
 * A command line as the shell reads it, for the readers that decide whether a call may run. Three things splitOps and
 * tokens do not follow are made plain:
 * - a `#` comment is removed up to the end of its line (inside backticks, up to the closing backtick); the newline
 *   stays. A comment is a `#` that starts a word, outside quotes, in command context (the line, a `$(...)` or a
 *   backtick substitution); a `#` inside `${...}` or arithmetic, or after `$(...)` in the same word, is not one. So a
 *   quote inside a comment (`# don't`) no longer opens a quote that swallows the lines after it.
 * - a backslash-newline outside single quotes is removed, as the shell joins the two lines (`r\<newline>m -rf ~` is
 *   `rm -rf ~`, `git \<newline> commit` is `git commit`).
 * - an ANSI-C quote `$'...'` outside double quotes becomes a plain single-quoted word with its escapes decoded, so
 *   `$'\''` is one quote character, not a quote that closes early and opens another.
 * Pure. A text with no `#`, backslash or `$'` is returned as it is.
 */
export function gateText(cmd: string): string {
  if (typeof cmd !== "string") return "";
  if (!cmd.includes("#") && !cmd.includes("\\") && !cmd.includes("$'")) return cmd;
  const stack: GateFrame[] = [{ kind: "root", quote: null, depth: 0 }];
  let out = "";
  // Whether the next character starts a word (where a `#` starts a comment).
  let wordStart = true;
  for (let i = 0; i < cmd.length; i++) {
    const f = stack[stack.length - 1];
    const c = cmd[i];
    // A backtick substitution runs to the next backtick that is not escaped, whatever quotes it holds (bash reads its
    // text as a string first): a quote inside one never hides that backtick (`` echo `echo \\'` ; rm -rf ~ ``, R3-9).
    // The quotes are followed only to tell a comment, which is removed up to the closing backtick (R1-3).
    if (f.kind === "backtick") {
      if (c === "\\" && i + 1 < cmd.length) {
        if (cmd[i + 1] !== "\n") out += c + cmd[i + 1];
        i++;
        wordStart = false;
      } else if (c === "`") {
        stack.pop();
        out += c;
        wordStart = false;
      } else if (c === "#" && wordStart && f.quote === null) {
        let j = i + 1;
        while (j < cmd.length && cmd[j] !== "\n" && cmd[j] !== "`") j++;
        i = j - 1;
      } else {
        out += c;
        if (c === "'" || c === '"') {
          if (f.quote === null) f.quote = c;
          else if (f.quote === c) f.quote = null;
        }
        wordStart = f.quote === null && (c === " " || c === "\t" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">" || c === "(" || c === ")");
      }
      continue;
    }
    if (f.quote === "'") {
      out += c;
      if (c === "'") f.quote = null;
      wordStart = false;
      continue;
    }
    // A word in a `$(...)` outside quotes: follow case statements (caseWord), as scanLine and expansionEnd do, so a
    // pattern's `)` (`$(case x in a) ...;; esac)`) does not close the substitution and leave the quotes out of step
    // (a `# don't` comment after it kept, its quote then covering the lines after it; F1-13).
    if (f.track && f.quote === null && wordStart && c !== "#" && !WORD_BREAK.has(c)) {
      const j = caseWord(cmd, i, f.track);
      if (j > i) {
        out += cmd.slice(i, j);
        i = j - 1;
        wordStart = false;
        continue;
      }
    }
    if (c === "\\" && i + 1 < cmd.length) {
      // A line continuation is removed (in double quotes too); any other escape stays as written.
      if (cmd[i + 1] !== "\n") {
        out += c + cmd[i + 1];
        wordStart = false;
      }
      i++;
      continue;
    }
    if (c === "$") {
      const n = cmd[i + 1];
      if (n === "(" && cmd[i + 2] === "(" && !commandSubAt(cmd, i)) {
        stack.push({ kind: "arith", quote: null, depth: 0 });
        out += "$((";
        i += 2;
        wordStart = false;
      } else if (n === "(" || n === "{") {
        stack.push(n === "(" ? { kind: "comsub", quote: null, depth: 0, track: newCaseTrack() } : { kind: "param", quote: null, depth: 0 });
        out += c + n;
        i++;
        wordStart = n === "(";
      } else if (n === "'" && f.quote === null) {
        const j = dollarQuoteEnd(cmd, i + 2);
        out += `'${decodeShellEscapes(cmd.slice(i + 2, j), "dollar").replace(/'/g, "'\\''")}'`;
        i = j;
        wordStart = false;
      } else {
        out += c;
        wordStart = false;
      }
      continue;
    }
    if (c === "`") {
      stack.push({ kind: "backtick", quote: null, depth: 0 });
      wordStart = true;
      out += c;
      continue;
    }
    if (f.quote === '"') {
      out += c;
      if (c === '"') f.quote = null;
      wordStart = false;
      continue;
    }
    if (c === "'" || c === '"') {
      f.quote = c;
      out += c;
      wordStart = false;
      continue;
    }
    if (c === "#" && wordStart && (f.kind === "root" || f.kind === "comsub")) {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== "\n") j++;
      i = j - 1;
      continue;
    }
    // Case syntax in a `$(...)`: a pattern's `)`, the `(` that may open it, a `|` between patterns, `;;`, `;&`, `;;&`
    // (caseOp). They close nothing; a command starts after each.
    const skip = f.track ? caseOp(cmd, i, f.track) : 0;
    if (skip) {
      out += cmd.slice(i, i + skip);
      i += skip - 1;
      wordStart = true;
      continue;
    }
    out += c;
    if (f.kind === "param") {
      // The first unquoted `}` ends a `${...}`: bash counts no plain `{` inside one (`"${x:-{}"`, R3-6).
      if (c === "}") stack.pop();
      wordStart = false;
    } else if (c === "(") {
      f.depth++;
      wordStart = true;
    } else if (c === ")") {
      if (f.kind === "arith" && f.depth === 0 && cmd[i + 1] === ")") {
        stack.pop();
        out += ")";
        i++;
        wordStart = false;
      } else if (f.depth > 0) {
        f.depth--;
        wordStart = true;
      } else if (f.kind === "comsub") {
        stack.pop();
        wordStart = false; // `$(x)#y` is one word
      } else wordStart = true;
    } else wordStart = c === " " || c === "\t" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">"; // a carriage return is part of a word, as in bash
  }
  return out;
}

/**
 * The simple-command texts of a command line as the gate readers read it: heredoc bodies taken out (stripHeredocs;
 * with `keepOpen` the lines after an opener Align could not place stay commands), gateText applied, then split on
 * `;`, `&&`, `||`, `|`, `(`, `)`, newlines and a background `&` (`true&touch x` is two commands). Trimmed; empty ones
 * are left out.
 */
export function gateSegments(cmd: string, keepOpen = true): string[] {
  return gateSegmentsPiped(cmd, keepOpen).segs;
}

/**
 * gateSegments with, for each segment, whether it reads the output of the segment before it through a pipe (`|` or
 * `|&`): what an xargs is fed (F1-56). A command after `;`, `&&`, `||`, a newline or a background `&` reads the shell's
 * own input instead.
 */
function gateSegmentsPiped(cmd: string, keepOpen: boolean): { segs: string[]; piped: boolean[] } {
  const segs: string[] = [];
  const piped: boolean[] = [];
  if (typeof cmd !== "string" || !cmd.trim()) return { segs, piped };
  let pipe = false;
  for (const p of splitOps(gateText(stripHeredocs(cmd, keepOpen)))) {
    let first = true;
    for (const piece of splitBackground(p.seg)) {
      const t = piece.trim();
      if (!t) continue;
      segs.push(t);
      piped.push(first && pipe);
      first = false;
    }
    pipe = p.op === "|";
  }
  return { segs, piped };
}

/** For each part of a split, whether it reads the part before it through a pipe (gateSegmentsPiped). */
const pipedParts = (parts: readonly { op: string | null }[]): boolean[] => parts.map((_, k) => k > 0 && parts[k - 1].op === "|");

/** A drive path (`C:\x`) or cmd or PowerShell by name: a line that may be read the Windows way. */
const WINDOWS_TEXT = /(^|[\s"'=,])[A-Za-z]:\\|(?:^|[\s;&|("'])(?:powershell|pwsh|cmd)(?:\.exe)?(?=[\s"']|$)/i;

/** Whether a command line looks like Windows text (a drive path, or cmd or PowerShell by name), as gateReadings reads it. */
export function looksWindowsLine(cmd: string): boolean {
  return typeof cmd === "string" && WINDOWS_TEXT.test(cmd);
}

/** One way of reading a command line: its simple-command texts, and how one of them splits into words. */
export interface GateReading {
  readonly segs: readonly string[];
  readonly words: (seg: string) => string[];
  /**
   * The words with the unquoted redirections taken out (shellWordsSplit), for the shell's readings; absent for the
   * cmd.exe and PowerShell readings, whose words keep them (R3-32).
   */
  readonly split?: (seg: string) => { words: string[]; redirects: ShellRedirect[] };
  /**
   * For each of `segs`, whether it reads the output of the one before it through a pipe (F1-56). A reader that has no
   * answer for a segment reads it as not piped.
   */
  readonly piped?: readonly boolean[];
}

/**
 * The parts of `text` read one physical line at a time (gateText, splitOps and splitBackground per line), each with
 * whether a background `&` ends it. For a reader whose heredoc scan could not read the text the way bash does
 * (scanHeredocs with keepOpen says `open`, and gives back lines it could not place as commands): a quote in one line,
 * such as the apostrophe of a body line (`it's`), then cannot cover the commands on the lines after it (R2-29). Empty
 * for a text of one line.
 */
export function lineParts(text: string): { seg: string; background: boolean }[] {
  const out: { seg: string; background: boolean }[] = [];
  if (typeof text !== "string" || !text.includes("\n")) return out;
  for (const line of text.split("\n")) {
    for (const p of splitOps(gateText(line))) {
      const bg = splitBackground(p.seg);
      bg.forEach((piece, k) => {
        const t = piece.trim();
        if (t) out.push({ seg: t, background: k < bg.length - 1 });
      });
    }
  }
  return out;
}

/**
 * The readings of a command line a gate reader judges, keeping the strictest answer: the shell's reading
 * (gateSegments, words by shellWords). A line that looks like Windows (a drive path, or cmd or PowerShell by name) keeps
 * the backslashes in its words (a path separator there, not an escape: `C:\tools\git.exe` keeps its folders), and is
 * also read the way cmd.exe and PowerShell read it (splitOpsWindows with a single `&` as a separator, and tokens): a
 * backslash escapes nothing, so a quoted path that ends in one (`dir "C:\work\" ; git commit`) closes its quote there,
 * a backslash-newline joins nothing, and `#` starts no comment (R2-15). `keepOpen` as for gateSegments. With `keepOpen`, when Align could not read
 * every heredoc the way bash does (scanHeredocs `open`), the text is also read one line at a time (lineParts), so a
 * quote in a body line Align could not place hides no command after it (R2-29).
 */
export function gateReadings(cmd: string, keepOpen = true): GateReading[] {
  const windows = typeof cmd === "string" && WINDOWS_TEXT.test(cmd);
  const words = windows ? (seg: string) => shellWords(seg, true) : (seg: string) => shellWords(seg);
  const split = windows ? (seg: string) => shellWordsSplit(seg, true) : (seg: string) => shellWordsSplit(seg);
  const { segs, piped } = gateSegmentsPiped(cmd, keepOpen);
  const out: GateReading[] = [{ segs, words, split, piped }];
  // A Windows line: its words keep their backslashes in both readings (`C:\tools\git.exe`, `src\a.ts`).
  if (windows) {
    const stripped = stripHeredocs(cmd, keepOpen);
    const win = splitOpsWindows(stripped, true);
    out.push({ segs: win.map((p) => p.seg), words: tokens, piped: pipedParts(win) });
    // The split these readers made before (splitOps with tokens) is kept as one more reading (fail closed).
    const ops = splitOps(stripped);
    out.push({ segs: ops.map((p) => p.seg), words: tokens, piped: pipedParts(ops) });
  }
  if (keepOpen && typeof cmd === "string" && cmd.includes("<<") && cmd.includes("\n")) {
    const scan = scanHeredocs(cmd, true);
    const byLine = scan.open ? lineParts(scan.text).map((p) => p.seg) : [];
    if (byLine.length && (byLine.length !== segs.length || byLine.some((x, k) => x !== segs[k]))) {
      // Read one line at a time (as lineParts splits it), a pipe is followed within a line only: one across lines reads
      // as not piped.
      const byLinePiped: boolean[] = [];
      for (const line of scan.text.includes("\n") ? scan.text.split("\n") : []) {
        let pipe = false;
        for (const p of splitOps(gateText(line))) {
          let first = true;
          for (const piece of splitBackground(p.seg)) {
            if (!piece.trim()) continue;
            byLinePiped.push(first && pipe);
            first = false;
          }
          pipe = p.op === "|";
        }
      }
      out.push({ segs: byLine, words, split, piped: byLinePiped.length === byLine.length ? byLinePiped : undefined });
    }
  }
  return out;
}

/**
 * The words of one simple command as the program receives them: quotes removed and joined (`c''p` is `cp`, `"g"it` is
 * `git`), a backslash escape applied (`\sed` is `sed`), `$'...'` decoded and `$"..."` read as `"..."`. Variables,
 * substitutions and globs stay as written (`$x` stays `$x`), so a reader still sees what it cannot know.
 * `literalBackslash`: a backslash is an ordinary character (a Windows path separator), as cmd.exe and PowerShell read it.
 * A redirection stays in the words as written (`2>/dev/null`, `<dir>>/dev/null`); shellWordsSplit takes them out.
 */
export function shellWords(seg: string, literalBackslash = false): string[] {
  return readShellWords(seg, literalBackslash, null);
}

/** One redirection of a simple command: its operator with any descriptor (`>`, `2>`, `&>>`, `>&`, `<<<`), and target. */
export interface ShellRedirect {
  readonly op: string;
  /** The target word as the program would receive it, or null when the command ends before one. */
  readonly target: string | null;
  /** The character right before the operator in the command text, or "" at its start (`=` of `x=>y`, `2` of `2>f`). */
  readonly after?: string;
}

/**
 * shellWords with every unquoted redirection taken out of the words and returned apart (R3-32): `cd <dir>>/dev/null`,
 * `cd 2>/dev/null <dir>` and `touch src/a.ts>/dev/null` give the words `cd <dir>` and `touch src/a.ts`. A descriptor
 * right before the operator (`2>`, `&>`, `{fd}>`) belongs to the redirection; a quoted or escaped `<` or `>` is text,
 * and `<(` or `>(` is a process substitution, a word of its own.
 */
export function shellWordsSplit(seg: string, literalBackslash = false): { words: string[]; redirects: ShellRedirect[] } {
  const redirects: ShellRedirect[] = [];
  const words = readShellWords(seg, literalBackslash, redirects);
  return { words, redirects };
}

/** The redirection operators shellWordsSplit reads, longest first. */
const REDIRECT_OP = /^(?:>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/;

function readShellWords(seg: string, literalBackslash: boolean, redirects: ShellRedirect[] | null): string[] {
  const out: string[] = [];
  if (typeof seg !== "string") return out;
  let w = "";
  let started = false;
  let quote: null | "'" | '"' = null;
  // Every character of the word so far was unquoted text: only then can it be a descriptor (`2` of `2>`).
  let plain = true;
  // A redirection operator whose target is the next word, and the character before it.
  let pending: string | null = null;
  let pendingAfter = "";
  const endWord = (): void => {
    if (started || w) {
      if (pending !== null && redirects) redirects.push({ op: pending, target: w, after: pendingAfter });
      else out.push(w);
      pending = null;
    }
    w = "";
    started = false;
    plain = true;
  };
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else w += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && !literalBackslash && i + 1 < seg.length && '$`"\\\n'.includes(seg[i + 1])) {
        const n = seg[++i];
        if (n !== "\n") w += n;
      } else if (!literalBackslash && ((c === "$" && (seg[i + 1] === "(" || seg[i + 1] === "{")) || c === "`")) {
        // A substitution inside double quotes stays as written, with its own quotes (`"$(echo "a b")"`).
        const end = expansionEnd(seg, i);
        w += seg.slice(i, end + 1);
        i = end;
      } else w += c;
      continue;
    }
    if (c === "\\" && !literalBackslash) {
      if (i + 1 < seg.length) {
        const n = seg[++i];
        if (n !== "\n") w += n;
      } else w += c;
      started = true;
      plain = false;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      plain = false;
      continue;
    }
    if (c === "$" && seg[i + 1] === "'") {
      const j = dollarQuoteEnd(seg, i + 2);
      w += decodeShellEscapes(seg.slice(i + 2, j), "dollar");
      started = true;
      plain = false;
      i = j;
      continue;
    }
    if (c === "$" && seg[i + 1] === '"') {
      plain = false;
      continue;
    }
    // A backtick substitution is one string up to its closing backtick: its quotes open nothing here (R3-9).
    if (!literalBackslash && closedBacktick(seg, i)) {
      const end = expansionEnd(seg, i);
      w += seg.slice(i, end + 1);
      started = true;
      plain = false;
      i = end;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      endWord();
      continue;
    }
    // An unquoted `&>` (and `&>>`) is a redirection after a word too: bash and zsh read `git&>/dev/null push` as `git
    // push &>/dev/null` (F1-6). The word before ends there; the `&` starts the redirection.
    if (c === "&" && seg[i + 1] === ">") {
      endWord();
      w = "&";
      continue;
    }
    if (redirects && (c === ">" || c === "<") && seg[i + 1] !== "(") {
      // The descriptor in front of the operator (`2>`, `&>`, `{fd}>`), or the word the operator ends (`dir>/dev/null`).
      let fd = "";
      if (plain && !started && (/^\d+$/.test(w) || (w === "&" && c === ">") || /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(w))) {
        fd = w;
        w = "";
      } else endWord();
      if (pending !== null) redirects.push({ op: pending, target: null, after: pendingAfter });
      const op = REDIRECT_OP.exec(seg.slice(i))![0];
      pending = fd + op;
      pendingAfter = i > 0 ? seg[i - 1] : "";
      i += op.length - 1;
      continue;
    }
    w += c;
  }
  endWord();
  if (pending !== null && redirects) redirects.push({ op: pending, target: null, after: pendingAfter });
  return out;
}

/** A bracket expression in a word (`[ab]`, `[!x]`, `[a-z]`): the shell reads the word as a glob (F1-38). */
export const BRACKET_GLOB = /\[/;
/** How many folders bracketKeptAsWritten lists at most before it gives up (a pattern that fans out widely). */
const BRACKET_LIST_MAX = 64;

/**
 * Whether the shell keeps a folder path with a bracket expression (`app/[slug]`, `/work/[ab]`) as written, read as bash
 * reads a glob (F1-38): true when no file on disk matches it, so a quoted name and an unquoted one both name the
 * literal folder (bash leaves a glob that matches nothing as it is, and Next.js-style `[slug]` folders match nothing
 * but themselves when no one-letter sibling exists). False when something matches (the quoted and unquoted readings
 * then name different folders, and Align cannot tell which was written), when a part holds a character class
 * (`[[:alpha:]]`) or another wildcard, or when the pattern fans out past BRACKET_LIST_MAX folders. `abs` is the path
 * joined but not normalized, so a `..` after a pattern part is read after the pattern, as the shell reads it.
 */
export function bracketKeptAsWritten(abs: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!BRACKET_GLOB.test(abs)) return true;
  const api = platform === "win32" ? path.win32 : path.posix;
  if (!api.isAbsolute(abs)) return false;
  const parts = abs.split(platform === "win32" ? /[\\/]/ : /\//);
  let found: string[] = [parts[0] === "" ? api.sep : `${parts[0]}${api.sep}`];
  let globbed = false;
  for (const part of parts.slice(1)) {
    if (part === "") continue;
    if (!BRACKET_GLOB.test(part)) {
      found = found.map((f) => api.join(f, part));
      continue;
    }
    const re = bracketPattern(part);
    if (re === undefined) return false;
    if (re === null) {
      found = found.map((f) => api.join(f, part));
      continue;
    }
    globbed = true;
    const next: string[] = [];
    for (const f of found) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(f);
      } catch {
        names = [];
      }
      for (const n of names) if (re.test(n) && (part.startsWith(".") || !n.startsWith("."))) next.push(api.join(f, n));
      if (next.length > BRACKET_LIST_MAX) return false;
    }
    found = next;
    if (!found.length) return true;
  }
  if (!globbed) return true;
  return !found.some((f) => {
    try {
      return fs.lstatSync(f, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false;
    }
  });
}

/**
 * One path part read as a bash glob made of bracket expressions and literal characters: its regular expression, null
 * when no bracket in it closes (the shell keeps it as written), undefined when Align does not read it (a character
 * class, an equivalence class, another wildcard, or a range the regular expression engine refuses).
 */
function bracketPattern(part: string): RegExp | null | undefined {
  if (/[*?]/.test(part)) return undefined;
  let re = "";
  let any = false;
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    if (c !== "[") {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      continue;
    }
    let j = i + 1;
    if (part[j] === "!" || part[j] === "^") j++;
    if (part[j] === "]") j++;
    while (j < part.length && part[j] !== "]") j++;
    if (j >= part.length) {
      re += "\\[";
      continue;
    }
    const body = part.slice(i + 1, j);
    if (body.includes("[")) return undefined;
    const neg = body[0] === "!" || body[0] === "^";
    re += `[${neg ? "^" : ""}${(neg ? body.slice(1) : body).replace(/[\\\]^]/g, "\\$&")}]`;
    any = true;
    i = j;
  }
  if (!any) return null;
  try {
    return new RegExp(`^${re}$`, "s");
  } catch {
    return undefined;
  }
}

/** grep options that take the next word as their value (or the rest of a short cluster). */
const GREP_VALUE_SHORT = "efmABCdD";
const GREP_VALUE_LONG = /^--(?:regexp|file|max-count|context|after-context|before-context|directories|devices|label|include|exclude|exclude-dir|exclude-from|binary-files|color|colour)$/;
/** Short grep options that keep each line it prints whole: matching, case, regex kind, quiet, binary and NUL handling. */
const GREP_KEEPS = "viyEFGPwxsqaIUzZh";
/** Long grep options that keep each line whole (the value forms of GREP_VALUE_LONG included). */
const GREP_KEEPS_LONG = /^--(?:invert-match|ignore-case|no-ignore-case|extended-regexp|fixed-strings|basic-regexp|perl-regexp|word-regexp|line-regexp|no-messages|quiet|silent|text|null|null-data|no-filename|binary|line-buffered|(?:regexp|file|max-count|context|after-context|before-context|binary-files|color|colour)(?:=.*)?)$/s;
/** ripgrep and ag options that take a value (`-r` is ripgrep's --replace: it changes the line), and those that keep each line whole. */
const RG_VALUE_SHORT = "efmABCgtTEMr";
const RG_KEEPS = "viSsFwxNIa";
const RG_KEEPS_LONG = /^--(?:invert-match|ignore-case|smart-case|case-sensitive|fixed-strings|literal|word-regexp|line-regexp|no-line-number|no-filename|no-messages|text|null|null-data|line-buffered|color(?:=.*)?|colors(?:=.*)?|(?:regexp|file|max-count|context|after-context|before-context|glob|type|type-not|encoding)(?:=.*)?)$/s;
/** Line filters by name: what passes through them is some of their input lines as they came (with no file operand). */
const LINE_FILTER_VALUES: Readonly<Record<string, string>> = { sort: "ktoST", uniq: "fsw", head: "nc", tail: "nc", tac: "s", shuf: "nor", cat: "" };
/** Options of those filters that change the lines (a count, bytes cut off, numbering) or read names from elsewhere. */
const LINE_FILTER_CHANGES: Readonly<Record<string, RegExp>> = {
  sort: /^--files0-from/,
  uniq: /^(?:-[a-zA-Z]*c|--count)/,
  head: /^(?:-[a-zA-Z]*c|--bytes)/,
  tail: /^(?:-[a-zA-Z]*c|--bytes)/,
  tac: /^$/,
  shuf: /^(?:-[a-zA-Z]*[ei]|--echo|--input-range)/,
  cat: /^-(?!u$)/,
};

/**
 * How one command of a pipe treats the lines piped into it (F1-34, F1-36), for a reader following names fed to xargs
 * back to the command that printed them: "pass" when it prints some of its input lines as they came (grep, egrep,
 * fgrep, rg and ag reading stdin with options that keep a line whole; sort, uniq, head, tail, tac, shuf and cat with
 * no file operand); "transform" when it reads stdin but prints something else (a line number, a count, part of a
 * line, a replacement); null when it reads files of its own (a path operand, a recursive search) or is any other
 * program. `prog` is the program as programName gives it, `args` its words after it.
 */
export function pipeFilter(prog: string, args: readonly string[]): "pass" | "transform" | null {
  const grep = prog === "grep" || prog === "egrep" || prog === "fgrep";
  const rg = prog === "rg" || prog === "ag";
  if (grep || rg) {
    const valueShort = grep ? GREP_VALUE_SHORT : RG_VALUE_SHORT;
    const keeps = grep ? GREP_KEEPS : RG_KEEPS;
    let changes = false;
    let named = false;
    let recursive = false;
    const plain: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--") {
        plain.push(...args.slice(i + 1));
        break;
      }
      if (a.startsWith("--")) {
        if (/^--(?:regexp|file)(?:=|$)/.test(a)) named = true;
        if (grep && (/^--(?:recursive|dereference-recursive)$/.test(a) || /^--directories=recurse$/.test(a))) recursive = true;
        if (grep ? GREP_VALUE_LONG.test(a) : /^--(?:regexp|file|max-count|context|after-context|before-context|glob|type|type-not|encoding|replace)$/.test(a)) {
          if (a === "--directories" && args[i + 1] === "recurse") recursive = true;
          if (a === "--replace") changes = true;
          i++;
          continue;
        }
        if (!(grep ? GREP_KEEPS_LONG : RG_KEEPS_LONG).test(a)) changes = true;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        for (let k = 1; k < a.length; k++) {
          const ch = a[k];
          if (valueShort.includes(ch)) {
            if (ch === "e" || ch === "f") named = true;
            if (rg && ch === "r") changes = true;
            if (grep && ch === "d" && (a.slice(k + 1) || args[i + 1]) === "recurse") recursive = true;
            if (k === a.length - 1) i++;
            break;
          }
          if (grep && (ch === "r" || ch === "R")) recursive = true;
          else if (!keeps.includes(ch)) changes = true;
        }
        continue;
      }
      plain.push(a);
    }
    const paths = named ? plain : plain.slice(1);
    if (paths.length || recursive) return null;
    return changes ? "transform" : "pass";
  }
  const values = LINE_FILTER_VALUES[prog];
  if (values === undefined) return null;
  let changes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      if (args.length > i + 1) return null;
      break;
    }
    if (a === "-") continue;
    if (!a.startsWith("-") && !(prog === "tail" && /^\+\d+$/.test(a))) return null;
    if (LINE_FILTER_CHANGES[prog].test(a)) changes = true;
    // `-n 5`, `-k 2`, `-o out`: the value is not a file operand; `-5` and `-n5` carry their own.
    if (!a.startsWith("--") && a.length === 2 && values.includes(a[1])) i++;
    else if (a.startsWith("--") && !a.includes("=") && /^--(?:key|field-separator|output|buffer-size|temporary-directory|lines|bytes|skip-fields|skip-chars|check-chars|separator|head-count|random-source|parallel|batch-size|compress-program)$/.test(a)) i++;
  }
  return changes ? "transform" : "pass";
}

/** Programs that change the shell's folder (zsh's chdir is cd); popd only goes back to a folder a pushd saved. */
export const CD_PROGRAMS: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "chdir"]);

/**
 * The folder operand of cd, pushd, popd or chdir as Align follows it (R3-13, R3-32): `stay` when the shell stays where
 * it is (`pushd -n`, `popd -n`), `home` for a bare cd or chdir, and null when Align cannot follow it: any other popd (it
 * goes back to a folder a pushd saved: cdStep follows that within one command line), a folder stack entry (`+N`, `-N`,
 * a bare pushd), a tilde form other than `~` and `~/` (`~-` is the folder before, `~+` the current one, `~N` a stack
 * entry, `~user` another home), two operands (zsh's `cd OLD NEW` substitutes OLD with NEW in the folder), and a relative
 * name without `./` or `../` when CDPATH is named in the command (the shell may find it on CDPATH). Options (`-P`, `-L`,
 * `-q`) are skipped up to `--`; `-` is the folder before, as `~-` is (null).
 */
export function cdOperand(prog: string, args: readonly string[], cdpath: boolean): { word: string } | "home" | "stay" | null {
  if (prog === "popd") {
    const p = popdArgs(args);
    return p.drop && !p.numbered ? "stay" : null;
  }
  const operands: string[] = [];
  let options = true;
  let noChange = false;
  for (const a of args) {
    if (options && a === "--") {
      options = false;
      continue;
    }
    if (options && a.length > 1 && a.startsWith("-") && !/^-\d+$/.test(a)) {
      if (prog === "pushd" && /^-[a-zA-Z]*n/.test(a)) noChange = true;
      continue;
    }
    operands.push(a);
  }
  if (noChange) return "stay";
  if (operands.length > 1) return null;
  const w = operands[0];
  if (w === undefined) return prog === "pushd" ? null : "home";
  if (w === "-" || /^[+-]\d+$/.test(w)) return null;
  if (w.startsWith("~") && w !== "~" && !w.startsWith("~/")) return null;
  if (cdpath && !w.startsWith("/") && !w.startsWith("~") && !/^\.\.?(?:\/|$)/.test(w)) return null;
  return { word: w };
}

/** How a popd reads its words: `-n` drops the saved folder without moving; `numbered` for `+N`, `-N` or an operand. */
function popdArgs(args: readonly string[]): { drop: boolean; numbered: boolean } {
  let drop = false;
  let numbered = false;
  let options = true;
  for (const a of args) {
    if (options && a === "--") options = false;
    else if (/^[+-]\d+$/.test(a)) numbered = true;
    else if (options && /^-[A-Za-z]+$/.test(a)) drop = drop || a.includes("n");
    else numbered = true;
  }
  return { drop, numbered };
}

/** At most this many folders a DirStack keeps; past it every later popd is unknown. */
const DIR_STACK_MAX = 64;

/**
 * The pushd stack a reader follows within one command line (F1-28): the folders pushd saved, the most recent last, as
 * the reader resolved them (null where it could not). The stack from before the line is not known, so a popd past what
 * the line saved is unknown, and so is every popd after a stack entry was rotated or picked by number (`lost`).
 */
export interface DirStack {
  saved: (string | null)[];
  lost: boolean;
}

export function newDirStack(): DirStack {
  return { saved: [], lost: false };
}

export function copyDirStack(s: DirStack): DirStack {
  return { saved: [...s.saved], lost: s.lost };
}

/** The longest path a system takes (Linux 4096, macOS 1024). Align does not follow a `cd` past it. */
export const PATH_MAX = 4096;

/**
 * Where cd, pushd, popd or chdir leaves the shell from `cwd`, with the pushd stack followed (F1-28): cd and chdir as
 * cdOperand reads them; `pushd DIR` saves the folder it left, `pushd -n DIR` saves DIR and stays, a bare pushd swaps
 * with the last saved folder; a plain popd goes back to the last folder saved in the line and `popd -n` drops it and
 * stays. A stack entry by number (`pushd +1`, `popd -2`) is not followed, nor any popd after one. `resolve` makes a
 * folder word absolute from a folder (null when it cannot); `home` is where a bare cd goes. Null when Align cannot tell
 * where the shell is. Changes `stack`.
 */
export function cdStep(
  prog: string, args: readonly string[], cdpath: boolean, cwd: string | null, home: string | null, stack: DirStack,
  folder: (word: string, from: string | null) => string | null,
): string | null {
  // `cd a` a few thousand times gives a path longer than any folder has, and each step reads it all again.
  const resolve = (word: string, from: string | null): string | null => {
    const to = folder(word, from);
    return to !== null && to.length > PATH_MAX ? null : to;
  };
  const save = (d: string | null): void => {
    if (stack.saved.length >= DIR_STACK_MAX) stack.lost = true;
    else stack.saved.push(d);
  };
  if (prog === "popd") {
    const p = popdArgs(args);
    if (p.numbered) {
      stack.lost = true;
      return null;
    }
    const known = !stack.lost && stack.saved.length > 0;
    const top = known ? (stack.saved.pop() ?? null) : null;
    if (p.drop) return cwd;
    return known ? top : null;
  }
  const op = cdOperand(prog, args, cdpath);
  if (prog !== "pushd") return op === null ? null : op === "stay" ? cwd : op === "home" ? home : resolve(op.word, cwd);
  const operands: string[] = [];
  let options = true;
  for (const a of args) {
    if (options && a === "--") options = false;
    else if (options && a.length > 1 && a.startsWith("-") && !/^-\d+$/.test(a)) continue;
    else operands.push(a);
  }
  const numbered = operands.some((a) => /^[+-]\d+$/.test(a));
  if (op === "stay") {
    // `pushd -n DIR` saves DIR under the current folder; `-n` with a number or nothing rotates the stack.
    if (numbered || operands.length !== 1) stack.lost = true;
    else save(resolve(operands[0], cwd));
    return cwd;
  }
  if (numbered) {
    stack.lost = true;
    return null;
  }
  if (op === null && operands.length === 0) {
    // A bare pushd swaps the current folder with the last saved one.
    const top = !stack.lost && stack.saved.length > 0 ? (stack.saved.pop() ?? null) : null;
    save(cwd);
    return top;
  }
  // The folder it left is saved, wherever it goes.
  save(cwd);
  return op === null || op === "home" ? null : resolve(op.word, cwd);
}

/** Reserved words that come before the command they run (`if git push; then`, `{ rm -rf x; }`, `! cmd`, `until cmd; do`). */
export const SHELL_LEAD_WORDS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "}", "coproc"]);

/**
 * The index of the first word at or after `from` that is not shell syntax in front of a command: the reserved words in
 * SHELL_LEAD_WORDS, a `function NAME` (or `function NAME ()`) header before its body, and the NAME of `coproc NAME {
 * ... }`. `from` itself when none is there. Shared by the mode, escape, destructive, outbound and Proof Gate readers,
 * so `until git push; do`, `function f { rm -rf ~; }` and `coproc gh pr create` name the program that runs.
 */
export function shellLeadEnd(words: readonly string[], from = 0): number {
  let j = from;
  for (let guard = 0; guard < 256 && j < words.length; guard++) {
    const w = words[j];
    if (w === "function") {
      j += 2;
      if (words[j] === "()") j++;
    } else if (w === "coproc") {
      j++;
      if (words[j] !== undefined && words[j] !== "{" && words[j + 1] === "{") j++;
    } else if (SHELL_LEAD_WORDS.has(w)) j++;
    else break;
  }
  return Math.min(j, words.length);
}

/**
 * The words of a simple command from its program on: env assignments, the wrappers stripWrappers skips, `builtin`,
 * `time -p` and shell syntax in front of a command (shellLeadEnd) are dropped, as often as they come
 * (`if true; then sudo git commit` reads `git commit`). A brace list or sequence in the program's place is expanded as
 * bash expands it (`{git,push,origin,main}` is `git push origin main`; braceExpand).
 */
export function programWords(words: readonly string[]): string[] {
  return programSplit(words).words;
}

/** How many brace words in the program's place programSplit expands per command (each removes one list at least). */
const PROGRAM_BRACES_MAX = 8;
/** A redirection word (`2>/dev/null`, `>`, `&>>log`, `<in.txt`, `<<HEREDOC`, `2>&1`): an optional descriptor, the operator, then its target if attached. */
const LEAD_REDIRECT = /^(\d*|&)?(<<<|<<-?|<>|<&|>&|&>>?|>>|>\||<|>)([\s\S]*)$/;

/**
 * How many words a redirection in front of a program takes (LEAD_REDIRECT): 1 with its target attached
 * (`2>/dev/null`), 2 when the operator stands alone (`> out.txt`), 0 when the word is not a redirection. Shared with
 * the own-command readers (engine/guard-text.ts programOf, v3/gate.ts programAt), so `2>/dev/null align mode off`
 * names align (R3-48).
 */
export function redirectWords(word: string): number {
  const r = LEAD_REDIRECT.exec(word);
  return r ? (r[3] === "" ? 2 : 1) : 0;
}

/**
 * programWords with the words it dropped in front of the program (`lead`: assignments, wrappers, reserved words), so a
 * reader can still see `GIT_DIR=x` before `git`. When a brace word in the program's place was expanded, both lists are
 * read from the expanded words.
 */
export function programSplit(words: readonly string[]): { lead: string[]; words: string[] } {
  let list: readonly string[] = words;
  let i = 0;
  let braces = 0;
  for (let guard = 0; guard < 256 && i < list.length; guard++) {
    const w = list[i];
    // A redirection may come before the program (`2>/dev/null git commit`, `> out.txt cp a b`): it and, when the
    // operator stands alone, its target are not the program.
    const redirect = LEAD_REDIRECT.exec(w);
    if (redirect) {
      i += redirect[3] === "" ? 2 : 1;
      continue;
    }
    if (ENV_ASSIGN.test(w) || WRAPPERS.has(gnuBase(w)) || w === "builtin") {
      i++;
      if (w === "time") while (list[i] === "-p" || list[i] === "--") i++;
      continue;
    }
    const j = shellLeadEnd(list, i);
    if (j !== i) {
      i = j;
      continue;
    }
    const expanded = braces < PROGRAM_BRACES_MAX ? braceExpand(w) : null;
    if (!expanded) break;
    braces++;
    list = [...list.slice(0, i), ...expanded, ...list.slice(i + 1)];
  }
  return { lead: list.slice(0, i), words: list.slice(i) };
}

/** Substitution texts substitutionTexts reads at most per call; past it the answer says `truncated`. */
const SUBSTITUTIONS_MAX = 64;

/** How deep substitutionTexts follows `${...}` inside `${...}` before it says `truncated`. */
const PARAM_DEPTH_MAX = 32;

/**
 * The inner texts of the `$(...)` and backtick substitutions in a command line, which the shell runs before the
 * command that holds them: outside single quotes, inside double quotes and `${...}` too, `$((...))` arithmetic left
 * out, and the substitutions inside each of them as well (outermost first, each once). Each substitution and `${...}`
 * is read with its own quoting (expansionEnd), so `"$(echo "it's")"` hides nothing after it. The text is read twice,
 * as written and after gateText with heredoc bodies taken out (a quote inside a comment or a `$'...'` no longer hides
 * what follows), and both are kept (fail closed). The body of a heredoc whose delimiter is not quoted is read too, the
 * way bash expands it (heredocSubstitutions: a quote there is an ordinary character). `truncated` when there were more
 * than SUBSTITUTIONS_MAX, or a body bash expands was not read: the caller treats what was not read as a command it
 * could not check.
 * `quotedBodies: false` (the Proof Gate, R3-22): when every heredoc of a text was placed (scanHeredocs not `open`), the
 * text is read with its bodies taken out instead of as written, so a backtick or `$(...)` in the body of a heredoc whose
 * delimiter is quoted (`git commit -m "$(cat <<'EOF'` + a line naming `git rebase` + `EOF` + `)"`), which bash never
 * expands, is not read as a command that ran. The bodies bash expands are still read (heredocSubstitutions), and a
 * text with a heredoc Align could not place is read as written (fail closed).
 */
export function substitutionTexts(cmd: string, opts: { quotedBodies?: boolean } = {}): { texts: string[]; truncated: boolean } {
  const texts: string[] = [];
  let truncated = false;
  if (typeof cmd !== "string" || (!cmd.includes("$(") && !cmd.includes("`") && !cmd.includes("${"))) return { texts, truncated };
  const seen = new Set<string>();
  const queue: string[] = [];
  const add = (body: string): boolean => {
    if (!body.trim() || seen.has(body.trim())) return true;
    if (texts.length >= SUBSTITUTIONS_MAX) {
      truncated = true;
      return false;
    }
    seen.add(body.trim());
    texts.push(body.trim());
    queue.push(body);
    return true;
  };
  const scan = (t: string, depth = 0): void => {
    let quote: null | "'" | '"' = null;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (quote === "'") {
        if (c === "'") quote = null;
        continue;
      }
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === "$" && t[i + 1] === "'" && quote === null) {
        i = dollarQuoteEnd(t, i + 2);
        continue;
      }
      if (c === '"') {
        quote = quote ? null : '"';
        continue;
      }
      if (c === "'" && quote === null) {
        quote = "'";
        continue;
      }
      if (funsubAt(t, i)) {
        // bash 5.3's `${ cmd; }` and `${| cmd; }` run their text as a `$(...)` does (R3-8).
        const end = expansionEnd(t, i);
        const body = funsubText(t, i, end);
        i = end;
        if (!add(body)) return;
        continue;
      }
      if (c === "$" && t[i + 1] === "{") {
        // A `${...}` has quotes of its own (`"${x:-"it's"}"`); the substitutions inside it run (`${x:-$(cmd)}`).
        const end = expansionEnd(t, i);
        if (depth >= PARAM_DEPTH_MAX) truncated = true;
        else scan(t.slice(i + 2, end), depth + 1);
        i = end;
        continue;
      }
      if (commandSubAt(t, i) || c === "`") {
        const end = expansionEnd(t, i);
        const body = t.slice(i + (c === "`" ? 1 : 2), end);
        i = end;
        if (!add(body)) return;
        // A backtick substitution runs its text after bash's unescaping (`` `echo \\'` `` runs `echo \'`, R3-9).
        if (c === "`" && !add(backtickText(body, quote === '"'))) return;
      }
    }
  };
  const quotedBodies = opts.quotedBodies !== false;
  const read = (t: string): void => {
    const heredocs = scanHeredocs(t, true);
    scan(quotedBodies || heredocs.open ? t : heredocs.text);
    const plain = gateText(heredocs.text);
    if (plain !== t) scan(plain);
    // An unquoted heredoc body runs its substitutions whatever quotes it holds (`don't`, then `$(cmd)`).
    if (heredocs.unread) truncated = true;
    heredocs.bodies.forEach((body, k) => {
      if (heredocs.expands[k]) for (const inner of heredocSubstitutions(body)) if (!add(inner)) return;
    });
  };
  read(cmd);
  for (let k = 0; k < queue.length && !truncated; k++) read(queue[k]);
  return { texts, truncated };
}

const GIT_OPTS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/**
 * Every git subcommand invoked anywhere in the command line, e.g. ["fetch", "push"]. Heredoc bodies are taken out first
 * (stripHeredocs, keeping the lines of a body Align could not place), so a quote in a commit message body (`it's`)
 * hides no command after it (R3-5). When Align could not place a heredoc the way bash does (scanHeredocs `open`: a body
 * with no terminator, or one of a substitution that closed before its line break, `x=$(cat <<'EOF')`), the text is
 * also read one line at a time (lineParts), as gateReadings reads it, so a quote in a body line (`don't`) hides no
 * `git push` on a later line (F1-53). The line's other readings count too (altTexts: brace words expanded, zsh's
 * `noglob` and the like, R3-7, R3-11, R3-12).
 */
export function gitSubcommands(cmd: string | null | undefined): string[] {
  if (!cmd) return [];
  const out: string[] = [];
  const segs = [cmd, ...altTexts(cmd).texts].flatMap((t) => {
    const scan = scanHeredocs(t, true);
    const read = segments(scan.text);
    return scan.open ? [...new Set([...read, ...lineParts(scan.text).map((p) => p.seg)])] : read;
  });
  for (const seg of segs) {
    const toks = stripWrappers(tokens(seg));
    // git must be the command itself (after env/sudo-style wrappers): `echo git push` is not a push.
    const gi = toks.length && ["git", "git.exe", "hub"].includes(base(toks[0])) ? 0 : -1;
    if (gi < 0) continue;
    for (let i = gi + 1; i < toks.length; i++) {
      const t = toks[i];
      if (t.startsWith("-")) {
        if (GIT_OPTS_WITH_ARG.has(t)) i++;
        continue;
      }
      out.push(t);
      break;
    }
  }
  return out;
}

const OTHER_PUSH_MAX = 16 * 1024;
/**
 * The other texts of a command line that may hold a push shellCommands does not see: words written as a brace list
 * (`git {push,origin,main}`), GNU `g` names (`gnohup git push`) and code handed to an interpreter (nestedCommands).
 * Not read past OTHER_PUSH_MAX characters, where that reading can take seconds.
 */
export function otherPushTexts(cmd: string): string[] {
  return cmd.length <= OTHER_PUSH_MAX && cmd.includes("push") ? nestedCommandsInfo(cmd).texts.filter((t) => t.includes("push")) : [];
}

/** Does the command line push to a git remote, in any form either shell reader can read? */
export function isGitPush(cmd: string | null | undefined): boolean {
  if (!cmd) return false;
  const pushes = (text: string) => shellCommands(text, null, false).commands.some(isPush);
  return pushes(cmd) || otherPushTexts(cmd).some(pushes);
}

const VERIFY_AT =
  /^(shasum|sha\d+sum|md5sum|b2sum) (\S+ )*(-c|--check)\b|^(npm|pnpm|yarn|bun) (run )?(build|lint|typecheck|type-check|check|verify|tsc)\b|^(tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|golangci-lint|shellcheck|clippy)\b|^(prettier|black) .*--check\b|^(cargo|go) (build|check|clippy|vet)\b|^(gradle|gradlew|mvn) (\S+ )*(build|compile|check|verify|package)\b|^(swift|dotnet|zig) build\b|^xcodebuild\b|^make( (all|build|check|lint))?$/;

/** Test, build, lint or typecheck runs: the commands whose exit status says something about a change. */
export function isVerifyCommand(cmd: string | null | undefined): boolean {
  return !!verifySegment(cmd);
}

/** The segment that makes a command a test/build/lint run (with heredoc bodies removed), or null. */
export function verifySegment(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  return segments(stripHeredocs(cmd)).find((s) => segmentMatches(s, TEST_AT) || segmentMatches(s, VERIFY_AT)) ?? null;
}

/** One check of a command line: its words, the folder it ran in, and the host it ran on over ssh. */
export interface CheckPart {
  words: string[];
  /** Below the checkout; null at its top, or where nothing names a folder. */
  dir: string | null;
  host: string | null;
}

/**
 * Every test, build, lint and type-check command of a line, in order, with the folder its `cd`s name. `root` is the
 * checkout the line ran in. engine/places.ts says which checkout each one really ran in.
 */
export function checkParts(cmd: string | null | undefined, root: string | null = null, depth = 0): CheckPart[] {
  const out: CheckPart[] = [];
  let dir: string | null = null;
  for (const seg of cmd ? segments(stripHeredocs(cmd)) : []) {
    const words = commandWords(seg);
    if (words[0] === "cd") {
      const to = words[1] ?? "";
      // A folder only the shell knows says nothing here.
      if (!to || /^[~-]|[$`*]/.test(to)) continue;
      const at: string = root ? path.relative(root, path.resolve(root, dir ?? "", to)) : path.normalize(path.isAbsolute(to) ? to : path.join(dir ?? "", to));
      dir = at === "" || at === "." ? null : at;
    } else if (words[0] === "ssh" && depth < 2) {
      const h = sshHost(words);
      if (h && h.next < words.length) out.push(...checkParts(words.slice(h.next).join(" "), null, depth + 1).map((p) => ({ ...p, host: h.host })));
    } else if (segmentMatches(seg, TEST_AT) || segmentMatches(seg, VERIFY_AT)) out.push({ words, dir, host: null });
  }
  return out;
}

/** The line only checks how files look (a formatter, checksums): its pass says nothing about whether an edit worked. */
export function looksOnly(cmd: string | null | undefined): boolean {
  const kinds = checkParts(cmd).map((p) => kindOf(p.words));
  return kinds.length > 0 && kinds.every((k) => k === "format" || k === "checksum");
}

/** The line names a checker only to have it describe itself (`pytest --version`): nothing was checked. */
export function describesOnly(cmd: string | null | undefined): boolean {
  return !!cmd && segments(stripHeredocs(cmd)).some((s) => {
    const words = commandWords(s);
    return checksNothing(words) && (TEST_AT.test(words.join(" ")) || VERIFY_AT.test(words.join(" ")));
  });
}

/**
 * Whether a segment's words (commandWords) equal one of `extra`, word for word: a segment of a mission's own check
 * command (PR 4, verify-gate.ts verifyCheckWords), judged for masking like a known test or build run.
 */
function extraCheck(seg: string, extra: readonly (readonly string[])[] | undefined): boolean {
  if (!extra || extra.length === 0) return false;
  const words = commandWords(seg);
  if (!words.length) return false;
  return extra.some((e) => Array.isArray(e) && e.length === words.length && e.every((w, i) => w === words[i]));
}

/** A segment that is a check: a known test, build, lint or type-check run, or a segment of the mission's own command (`extra`). */
function checkSegment(seg: string, extra: readonly (readonly string[])[] | undefined): boolean {
  return segmentMatches(seg, TEST_AT) || segmentMatches(seg, VERIFY_AT) || extraCheck(seg, extra);
}

/**
 * True when the command's exit status is not the check's own: the check is piped into another command (`| tail`,
 * `| grep`) without pipefail, or more commands follow it with `;`, a newline or `||` (`npm test; echo done`,
 * `pytest || true`). Inside `ssh host '...'` the remote command is judged. Such a run cannot verify on exit 0 alone.
 *
 * `extra` (PR 4, optional): the words of each segment of the mission's own check command (verify-gate.ts
 * verifyCheckWords). A segment whose words equal one of them is a check too, so `./scripts/check.sh | tail` is masked
 * like `npm test | tail`. Without it the answer is exactly what it was before.
 */
export function maskedVerify(cmd: string | null | undefined, depth = 0, extra?: readonly (readonly string[])[]): boolean {
  if (!cmd) return false;
  const text = stripHeredocs(cmd);
  const parts = splitOps(text);
  const pipefail = /\bpipefail\b/.test(text);
  const errexit = /\bset\s+-[a-z]*e[a-z]*\b|\bset\s+-o\s+errexit\b/.test(text);
  const masked = (i: number) => {
    const words = commandWords(parts[i].seg);
    if (words[0] === "ssh" && depth < 2 && words.length > 2 && maskedVerify(words[words.length - 1], depth + 1, extra)) return true;
    // A pipe masks only the check's own pipeline: after `&&` a failing check never reaches the later commands.
    let own = true;
    for (let j = i; j < parts.length - 1; j++) {
      const op = parts[j].op;
      if (op === "|") {
        if (own && !pipefail) return true;
        continue;
      }
      own = false;
      if (op === "||") return true;
      if ((op === ";" || op === "\n") && !errexit) return true;
    }
    return false;
  };
  return parts.some((p, i) => checkSegment(p.seg, extra) && masked(i));
}

/** How many known checks a line runs. */
function checksIn(cmd: string | null | undefined): number {
  return cmd ? splitOps(stripHeredocs(cmd)).filter((p) => checkSegment(p.seg, undefined)).length : 0;
}

// Runner output that reports a failure no matter how the command exited: unittest and pytest summaries, node:test,
// mocha-style counts, tsc's errors, Python tracebacks and assertion errors.
const FAILURE_MARKERS = [
  /^(FAIL|ERROR):/m,
  /\bFAILED \(/,
  /ℹ fail [1-9]/,
  /✖ failing tests:/,
  /(^|[^\w-])[1-9]\d* (failed|failing)\b/,
  /\bFound [1-9]\d* errors?\./,
  /\bAssertionError\b/,
  /Traceback \(most recent call last\)/,
  /\berror TS\d+:/,
];
// Runner output that reports success outright.
const PASS_MARKERS = [/ℹ fail 0\b/, /^OK\b/m, /\b\d+ (passed|passing)\b/, /\btests? passed\b/i, /\b0 (failed|failures|errors)\b/, /\bFound 0 errors\b/, /\bbuild succeeded\b/i, /\bcompiled successfully\b/i, /\bbuilt in \d/i, /\bno (issues|errors|problems) found\b/i, /^All checks passed/m];

/** Whether a check's output shows failures, shows a clean pass, or neither. */
export function checkOutputVerdict(output: string): "failed" | "passed" | "unknown" {
  if (FAILURE_MARKERS.some((re) => re.test(output))) return "failed";
  return PASS_MARKERS.some((re) => re.test(output)) ? "passed" : "unknown";
}

/**
 * The status a test/build/lint run should carry given its output. An exit status that belongs to a filter (masked)
 * proves nothing: failure markers make the run an error, a clean pass summary keeps it ok, anything else is
 * unconfirmed. A test run that ran no test is unconfirmed. An unmasked exit 0 whose output still reports failures is unconfirmed (never verified),
 * and an error when the app gives no exit status (`exitUnknown`). An error whose
 * status came from a trailing match filter, with no failure in the output, is unconfirmed too (`npm test | grep FAIL`
 * finding none); any other error stays an error.
 */
// The command failed before or around the check, not a filter that matched nothing.
const FATAL = /\bssh: |Operation timed out|Connection (refused|timed out|closed)|Could not resolve hostname|command not found|No such file or directory|Permission denied|Killed\b|Exit code (12[67]|255)\b|\bfatal: /i;

/**
 * Whether the check's own pipeline ends in a match filter (grep, rg, ...), whose exit 1 means "no lines matched", not
 * that the check failed. Over ssh, the remote pipeline is judged.
 */
export function endsInMatchFilter(cmd: string | null | undefined, depth = 0, extra?: readonly (readonly string[])[]): boolean {
  if (!cmd) return false;
  const parts = splitOps(stripHeredocs(cmd));
  for (let i = 0; i < parts.length; i++) {
    if (!checkSegment(parts[i].seg, extra)) continue;
    const words = commandWords(parts[i].seg);
    if (words[0] === "ssh" && depth < 2) {
      const h = sshHost(words);
      if (h && h.next < words.length && endsInMatchFilter(words.slice(h.next).join(" "), depth + 1, extra)) return true;
    }
    let j = i;
    while (j < parts.length - 1 && parts[j].op === "|") j++;
    if (j > i && /^(grep|egrep|fgrep|rg|ag|ack)$/.test(commandWords(parts[j].seg)[0] ?? "")) return true;
  }
  return false;
}

/**
 * `extra` (PR 4, optional, the last parameter): the mission's own check command per segment (verify-gate.ts
 * verifyCheckWords), passed to maskedVerify and endsInMatchFilter so a segment of that command is judged like a known
 * check. Callers that leave it out get exactly the answer they got before.
 */
export function judgeCheck(cmd: string | null | undefined, status: string, output: string | null | undefined, extra?: readonly (readonly string[])[], exitUnknown = false): { status: string; reason: string | null } {
  if (status !== "ok" && status !== "error" && !(status === "unconfirmed" && exitUnknown)) return { status, reason: null };
  const masked = maskedVerify(cmd, 0, extra);
  const text = (output ?? "").replace(/\u001b\[[\d;]*m/g, ""); // without its colours
  const verdict = checkOutputVerdict(text.slice(-16_384));
  if (status !== "error") {
    if (noTestsRan(text) && isTestCommand(cmd)) return { status: "unconfirmed", reason: RAN_NO_TESTS };
    if (verdict === "failed" && exitUnknown) return { status: "error", reason: "check output reports failures (its exit status is not known)" };
    if (status === "unconfirmed") return { status, reason: null };
    if (verdict === "failed") return masked ? { status: "error", reason: "check output reports failures (exit status was the pipeline's)" } : { status: "unconfirmed", reason: "exit 0, but the output reports failures" };
    // One summary says nothing about the other checks of the line (`tsc | tail; npm test | tail`).
    if (masked && (verdict !== "passed" || checksIn(cmd) > 1)) return { status: "unconfirmed", reason: null };
    return { status, reason: null };
  }
  // An error is the filter's only when the pipeline ends in a match filter that may simply have found nothing, and
  // nothing in the output says the command itself failed (ssh exit 255, a timeout, command not found).
  if (masked && verdict !== "failed" && endsInMatchFilter(cmd, 0, extra) && !FATAL.test(text)) return { status: "unconfirmed", reason: null };
  return { status, reason: null };
}

/** A heredoc opener whose body is not read yet. */
interface HeredocOpener {
  /** The delimiter as bash compares it: the word after `<<` with its quotes removed. */
  delim: string;
  /** `<<-`: bash strips leading tabs, and only tabs, from each body line and from the terminator line. */
  dash: boolean;
  /** Opened inside a `$(...)` or a process substitution (endsSubstitution). */
  comsub: boolean;
  /** Part of the delimiter was quoted or escaped: bash expands nothing in the body (heredocWord). */
  quoted: boolean;
}

/**
 * One context of the shell's reading, carried from line to line: the line itself (root), a `$(...)` or a process
 * substitution `<(...)` / `>(...)` (comsub), a backtick substitution, a `${...}` parameter expansion (param),
 * `$((...))` or `((...))` arithmetic (arith), or `$[...]` arithmetic (bracket). Each has its own open quote, its count
 * of open brackets of its own kind (parentheses, or braces in a param, or square brackets in a bracket), and the
 * heredocs opened in it whose bodies are not read yet.
 */
interface QuoteFrame {
  kind: "root" | "comsub" | "backtick" | "param" | "arith" | "bracket";
  quote: null | "'" | '"' | "$'";
  depth: number;
  /** Heredocs of substitutions that closed inside this context. bash reads their bodies before `own`. */
  moved: HeredocOpener[];
  /** Heredocs opened in this context. */
  own: HeredocOpener[];
  /** The case statements open in a comsub and whether its next word is in command position (caseWord, caseOp). */
  track: CaseTrack;
}

const newFrame = (kind: QuoteFrame["kind"]): QuoteFrame => ({ kind, quote: null, depth: 0, moved: [], own: [], track: newCaseTrack() });
/** What may come just before a word: bash's blanks (space and tab) and the metacharacters. A carriage return may not. */
const BEFORE_WORD = /[ \t;&|()<>]/;

/** What scanLine found on one physical line. */
interface LineScan {
  /** Each opener on the line as [start, end], where start is the first `<`. */
  spans: [number, number][];
  /** The line ends in a backslash that joins it to the next line (outside single quotes and comments). */
  cont: boolean;
  /** An opener whose delimiter Align cannot read the way bash does (heredocWord). */
  unsure: boolean;
}

/**
 * Read one line the way bash reads it, for heredoc openers only, and update `stack` in place to the contexts open at
 * its end. A `<<` is an opener only in command context (the line itself, a `$(...)` or a process substitution) and
 * outside quotes and comments. It is not one inside a `${...}` expansion, arithmetic, or a here-string (`<<<`), nor
 * inside a backtick substitution: bash takes a backtick's text as a string up to the closing backtick and reads its
 * heredocs from that string only, so they never take lines of the outer text. An opener inside a `$(...)` within
 * double quotes is one (`git commit -m "$(cat <<'EOF'`). Each opener is queued on the frame it was opened in.
 */
function scanLine(line: string, stack: QuoteFrame[]): LineScan {
  const spans: [number, number][] = [];
  let cont = false;
  const pop = () => {
    const done = stack.pop() as QuoteFrame;
    stack[stack.length - 1].moved.push(...done.moved, ...done.own);
  };
  let i = 0;
  while (i < line.length) {
    const f = stack[stack.length - 1];
    const c = line[i];
    // A backtick substitution is a string up to the next backtick that is not escaped: its quotes and parentheses
    // open nothing (R3-9), and it holds no opener of the outer text.
    if (f.kind === "backtick") {
      if (c === "\\") {
        if (i + 1 >= line.length) cont = true;
        i += 2;
      } else {
        if (c === "`") pop();
        i++;
      }
      continue;
    }
    if (f.quote === "'") {
      if (c === "'") f.quote = null;
      i++;
      continue;
    }
    if (f.quote === "$'") {
      if (c === "\\") i++;
      else if (c === "'") f.quote = null;
      i++;
      continue;
    }
    // A word in a `$(...)` outside quotes: follow case statements, so a pattern's `)` does not close the substitution.
    const wordStart = f.kind === "comsub" && f.quote === null && c !== " " && c !== "\t" && c !== "#" && !"<>;&|()".includes(c) && (i === 0 || BEFORE_WORD.test(line[i - 1]));
    if (wordStart) {
      const j = caseWord(line, i, f.track);
      if (j > i) {
        i = j;
        continue;
      }
    }
    if (c === "\\") {
      if (i + 1 >= line.length) cont = true;
      i += 2;
      continue;
    }
    // Substitutions and expansions open in double quotes as well as outside them.
    if (c === "$") {
      const n = line[i + 1];
      // `$((` is arithmetic only when bash finds its `))`; otherwise a `$(` that starts with a subshell (R3-25).
      if (n === "(" && line[i + 2] === "(" && !commandSubAt(line, i)) {
        stack.push(newFrame("arith"));
        i += 3;
      } else if (n === "(" || n === "{" || n === "[") {
        stack.push(newFrame(n === "(" ? "comsub" : n === "{" ? "param" : "bracket"));
        i += 2;
      } else if (f.quote === null && (n === "'" || n === '"')) {
        f.quote = n === "'" ? "$'" : '"';
        i += 2;
      } else i++;
      continue;
    }
    if (c === "`") {
      stack.push(newFrame("backtick"));
      i++;
      continue;
    }
    if (f.quote === '"') {
      if (c === '"') f.quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      f.quote = c;
      i++;
      continue;
    }
    const command = f.kind === "root" || f.kind === "comsub";
    const parens = command || f.kind === "arith";
    // A comment runs to the end of the line: `#` at the start of a word, in command context. After a carriage return
    // a `#` is inside a word (bash reads `true\r#` as one word).
    if (c === "#" && command && (i === 0 || BEFORE_WORD.test(line[i - 1]))) break;
    // Case syntax in a `$(...)`: a pattern's `)`, the `(` that may open it, `;;`, `;&`, `;;&` (caseOp).
    if (f.kind === "comsub") {
      const skip = caseOp(line, i, f.track);
      if (skip) {
        i += skip;
        continue;
      }
    }
    if (c === "(") {
      // `((` is arithmetic only when bash finds its `))` (arithmeticAt): `((echo a); cat <<EOF` is two subshells (R3-23).
      if (parens && f.kind !== "arith" && line[i + 1] === "(" && arithmeticAt(line, i)) {
        stack.push(newFrame("arith"));
        i += 2;
        continue;
      }
      if (parens) f.depth++;
      i++;
      continue;
    }
    if (c === ")") {
      if (f.kind === "arith" && f.depth === 0 && line[i + 1] === ")") {
        pop();
        i += 2;
        continue;
      }
      if (parens) {
        if (f.depth > 0) f.depth--;
        else if (f.kind === "comsub") pop();
      }
      i++;
      continue;
    }
    // A `${...}` ends at its first unquoted `}` (bash counts no plain `{` inside one, R3-6); `$[...]` counts brackets.
    if (f.kind === "param" && c === "}") {
      pop();
      i++;
      continue;
    }
    if (f.kind === "bracket" && (c === "[" || c === "]")) {
      if (c === "[") f.depth++;
      else if (f.depth > 0) f.depth--;
      else pop();
      i++;
      continue;
    }
    if ((c === "<" || c === ">") && line[i + 1] === "(" && command) {
      stack.push(newFrame("comsub"));
      i += 2;
      continue;
    }
    if (c === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") {
        i += 3;
        continue;
      }
      const w = command && !stack.some((s) => s.kind === "backtick") ? heredocWord(line, i + 2) : null;
      if (w) {
        if (w.unsure) return { spans, cont: false, unsure: true };
        f.own.push({ delim: w.delim, dash: w.dash, comsub: f.kind === "comsub", quoted: w.quoted });
        spans.push([i, w.end]);
        i = w.end;
      } else i += 2;
      continue;
    }
    i++;
  }
  return { spans, cont, unsure: false };
}

/** The number of tabs `line` starts with. */
function leadingTabs(line: string): number {
  let a = 0;
  while (a < line.length && line.charCodeAt(a) === 9) a++;
  return a;
}

/** True when `line` ends the heredoc: the delimiter alone, after leading tabs for `<<-` (never spaces, never trailing blanks). */
function isHeredocEnd(line: string, h: HeredocOpener): boolean {
  const a = h.dash ? leadingTabs(line) : 0;
  return line.length - a === h.delim.length && line.startsWith(h.delim, a);
}

/**
 * bash 5 also ends a heredoc opened inside `$(...)` or a process substitution, and the substitution with it, at a body
 * line that starts with the delimiter and has a `)` later on the line (`EOF)`, `EOFx; cmd)`), and runs the rest of that
 * line and the lines after it as commands. Align does not follow that rule; such a line makes the scan unsure.
 */
function endsSubstitution(line: string, h: HeredocOpener): boolean {
  const a = h.dash ? leadingTabs(line) : 0;
  return line.startsWith(h.delim, a) && line.includes(")", a + h.delim.length);
}

/** A command line with its heredoc bodies taken out (scanHeredocs). */
export interface HeredocScan {
  /** The text with each opener as `<<HEREDOC` and its body lines and terminator line dropped. */
  text: string;
  /** The bodies, in order, at most HEREDOC_BODIES_MAX (an unterminated one runs to the end). */
  bodies: string[];
  /** True when some heredoc has no terminator line, or Align could not read the text the way bash does. */
  open: boolean;
  /**
   * Parallel to `bodies`: whether bash expands the body, its delimiter being unquoted (heredocWord). Its `$(...)` and
   * backtick substitutions then run (heredocSubstitutions). A body read as unsure counts as expanded (fail closed).
   */
  expands: boolean[];
  /** True when a body bash expands, holding a substitution, was past HEREDOC_BODIES_MAX: it is not in `bodies`, so it was not read. */
  unread: boolean;
  /**
   * True when Align could not tell how bash reads the text (heredocWord or endsSubstitution unsure, a heredoc of a
   * substitution that closed before its own line break, or a quote or substitution still open at the end), with or
   * without keepOpen; false when every heredoc was placed, an unterminated one included. A reader that reads without
   * keepOpen, so that the body of a heredoc with no terminator stays data, reads with keepOpen when this is set, so the
   * lines bash runs after an opener Align misjudged are read as commands (the Proof Gate, R3-43).
   */
  unsure: boolean;
}

/** Heredoc bodies scanHeredocs returns at most. */
export const HEREDOC_BODIES_MAX = 16;

/** A line that cannot open a heredoc, a substitution or an expansion, or change the quoting carried to the next line. */
const NO_SHELL_STATE = /^[^'"`\\()<>$]*$/;

/**
 * Take heredoc bodies out of a command line so their lines are not read as commands or redirections. Each opener
 * becomes `<<HEREDOC` (the rest of its line stays), and the lines of its body up to and including the terminator line
 * are dropped. The commands after a closed heredoc stay. A command with no `<<` or no line break is returned unchanged,
 * and so is an opener on the last line (it has no body).
 *
 * The text is read the way bash reads it (scanLine), with the quoting and the open substitutions carried from line to
 * line. The delimiter is the whole shell word after `<<` with its quotes removed (heredocWord), so `<<END-OF-FILE`
 * ends at a line `END-OF-FILE`, never at `END`. A body ends only at a line that is exactly the delimiter (for `<<-`,
 * after leading tabs). Bodies are read at the end of the logical line, as bash reads them: not at a line break inside
 * quotes, inside a `${...}` or arithmetic, or inside a backtick substitution, and not after a line that ends in a
 * continuation backslash, so `cat <<EOF \` followed by `; cmd` keeps `cmd` as a command. A heredoc opened inside a
 * `$(...)` has its body read at the substitution's own line break, and one opened before it waits until the line it
 * belongs to ends. Several heredocs due at one line break take their bodies in order.
 *
 * A heredoc with no terminator (a stored command cut at 1 KB, or a malformed one) has a body that runs to the end, as
 * bash runs it. With `keepOpen` the lines of such a body are kept in `text` instead, so a reader that must fail closed
 * (the destructive-command gate, the mode checks) still reads every line after an opener it may have misjudged. When
 * Align cannot tell what bash would read (heredocWord or endsSubstitution unsure, or a quote or substitution still open
 * at the end), the rest is treated as a body that runs to the end, and with `keepOpen` the whole text is returned as it
 * was written.
 *
 * Read line by line in one pass, so within one call the placeholder is never read as an opener again. Strip a text
 * once: in text that was already stripped, a placeholder with lines after it reads as an opener with no terminator
 * (the remote command of a multi-line `ssh host '...'` is stripped a second time by segmentMatches, so the lines after
 * a heredoc inside it are still not read).
 */
export function scanHeredocs(cmd: string, keepOpen = false): HeredocScan {
  if (!cmd.includes("<<") || !cmd.includes("\n")) return { text: cmd, bodies: [], open: false, expands: [], unread: false, unsure: false };
  const lines = cmd.split("\n");
  const last = lines.length - 1;
  const out: string[] = [];
  const bodies: string[] = [];
  const expands: boolean[] = [];
  let unread = false;
  let open = false;
  // A heredoc of a substitution that closed before its own line break was read the bash 5 way (no keepOpen): unsure.
  let doubt = false;
  const stack: QuoteFrame[] = [newFrame("root")];
  const addBody = (from: number, to: number, expanded: boolean) => {
    if (from > last) return;
    if (bodies.length < HEREDOC_BODIES_MAX) {
      bodies.push(lines.slice(from, to).join("\n"));
      expands.push(expanded);
    } else if (expanded && lines.slice(from, to).some((l) => l.includes("$(") || l.includes("`"))) unread = true;
  };
  // Align cannot read the lines from `from` on the way bash does: they are a body that runs to the end, and with
  // keepOpen the text is read as it was written.
  const unsure = (from: number): HeredocScan => {
    addBody(from, last + 1, true);
    return { text: keepOpen ? cmd : out.join("\n"), bodies, open: true, expands, unread, unsure: true };
  };
  for (let i = 0; i <= last; i++) {
    const line = lines[i];
    let cont = false;
    if (stack.length === 1 && stack[0].quote === null && NO_SHELL_STATE.test(line)) out.push(line);
    else {
      const r = scanLine(line, stack);
      if (r.unsure && i < last) {
        out.push(line);
        return unsure(i + 1);
      }
      cont = r.cont;
      // A line break ends a command in a `$(...)`: its next word is in command position (case tracking).
      const inner = stack[stack.length - 1];
      if (!cont && inner.kind === "comsub" && inner.quote === null) inner.track.cmdPos = true;
      if (i === last || !r.spans.length) out.push(line);
      else {
        let rebuilt = "";
        let at = 0;
        for (const [start, end] of r.spans) {
          rebuilt += `${line.slice(at, start)}<<HEREDOC`;
          at = end;
        }
        out.push(rebuilt + line.slice(at));
      }
    }
    if (i === last) break;
    // Bodies are read at a line break that ends a command line of the context on top.
    const top = stack[stack.length - 1];
    if (cont || top.quote !== null || (top.kind !== "root" && top.kind !== "comsub") || stack.some((s) => s.kind === "backtick")) continue;
    if (!top.moved.length && !top.own.length) continue;
    // A heredoc of a substitution that closed before its own line break (`cat <<A $(cat <<B)`): bash 5.2 and later read
    // its body here, before the others; zsh and bash 3.2 give it no lines of this text, so the lines bash 5 takes as its
    // body are commands there. A reader that must fail closed reads the text as written (R3-15, R3-27).
    if (keepOpen && top.moved.length) return unsure(i + 1);
    if (top.moved.length) doubt = true;
    const due = [...top.moved, ...top.own];
    top.moved = [];
    top.own = [];
    for (const h of due) {
      // This heredoc's body: the lines up to its terminator, which is dropped with them, or to the end when there is none.
      const from = i + 1;
      let closed = false;
      while (i < last) {
        let body = lines[++i];
        // An unquoted delimiter: bash removes a backslash-newline from a body line before it compares the line with the
        // delimiter, so `EO\` then `F` ends the body and `abc\` then `EOF` does not (R2-7). The joined lines are dropped
        // together.
        while (!h.quoted && i < last && continuesLine(body)) body = body.slice(0, -1) + lines[++i];
        if (isHeredocEnd(body, h)) {
          closed = true;
          break;
        }
        if (h.comsub && endsSubstitution(body, h)) return unsure(from);
      }
      addBody(from, closed ? i : last + 1, !h.quoted);
      if (!closed && from <= last) {
        open = true;
        if (keepOpen) out.push(...lines.slice(from));
      }
    }
  }
  // A quote or substitution still open at the end: Align may have lost track of the quoting on the way.
  const openAtEnd = stack.length > 1 || stack[0].quote !== null;
  if (keepOpen && openAtEnd) return { text: cmd, bodies, open: true, expands, unread, unsure: true };
  return { text: out.join("\n"), bodies, open, expands, unread, unsure: doubt || openAtEnd };
}

/**
 * scanHeredocs(cmd, keepOpen).text: the command line without its heredoc bodies. Readers that decide whether a call
 * is allowed pass keepOpen, so a body Align could not place is read as commands.
 */
export function stripHeredocs(cmd: string, keepOpen = false): string {
  return scanHeredocs(cmd, keepOpen).text;
}

const IGNORED_WRITE = /^(\/dev\/|\/tmp(\/|$)|\/private\/tmp(\/|$))/;
/** Not a file name: a number or operator token (`> 1e12:` inside a script), or anything ending in ":". */
const BOGUS_WRITE = /:$|^[-+]?[\d.]+(e[-+]?\d+)?$|^[=<>!&|]+$/i;

/**
 * Files a shell command writes through common patterns: output redirection (`> f`, `>> f`, `&> f`, `cat > f <<EOF`),
 * `tee [-a] f...`, and `sed -i ... f...`. Paths with variables, globs or command substitution are skipped (unknown),
 * as are /dev/*, /tmp and /private/tmp. A redirect on another descriptor (`3> f`) or `>&f` to a file is a file edit;
 * stderr capture into a log (`2> err.log`, `2>errors`) and descriptor copies (`>&2`, `2>&1`) are not here, but a `2>`
 * into a code file (`2>src/a.ts`) or one stdout then follows (`2>f 1>&2`) is (stderrCapture, R3-49); shellWriteInfo
 * with keepTemp, for the mode reader, counts every `2> f`.
 *
 * A `cd <dir>` earlier in the same command moves where later relative targets resolve (against `cwd` when the
 * directory is relative); after a `cd` Align cannot follow (a variable, `cd -`), relative targets are skipped.
 *
 * `keepOpen` (stripHeredocs): a reader that decides whether a call is allowed also reads the lines of a heredoc body
 * Align could not place.
 *
 * The line is read as gateReadings reads it: comments, line continuations, `$'...'` and a background `&` as the shell
 * reads them, the program after wrappers and reserved words (`if true; then tee x; fi`, `\sed -i`), and a line that
 * looks like Windows also the literal way.
 */
export function shellWriteTargets(cmd: string | null | undefined, cwd?: string | null, keepOpen = false): string[] {
  return shellWriteInfo(cmd, cwd, keepOpen).targets;
}

/** What shellWriteInfo found: the files shellWriteTargets gives, and the writes it could not name. */
export interface ShellWrites {
  /** shellWriteTargets' answer. */
  readonly targets: string[];
  /**
   * Writes whose file Align cannot name: a redirection, tee or sed -i target holding a variable, a glob, a brace list or
   * a substitution (`> "$OUT"`, `tee src/*.ts`, `sed -i '' s/a/b/ "$f"`), or a relative one after a `cd` Align cannot
   * follow. The mode readers count each as a write anywhere (fail closed).
   */
  readonly unknown: number;
  /**
   * The unknown targets that are a glob, a brace list or a variable after a literal folder (`<repo>/src/*.ts`,
   * `src/{a,b}.ts`, `<repo>/src/$f`), resolved after any `cd` as targets are: the mode reader places each at that folder
   * (R2-18). Each is counted in `unknown` too.
   */
  readonly patterns?: string[];
}

/**
 * shellWriteTargets with how many writes name a file Align cannot tell (`unknown`). The readers that decide whether a
 * call may run use this, so a write Align cannot name needs what any write needs. `keepTemp` (the mode reader): /tmp
 * and /private/tmp targets are kept too (the mode reader follows their links: a link in /tmp can lead into a
 * repository), and `2> f` counts like any other redirect to a file (`3>f`, `>&f`, `1>&f`): each writes f.
 */
export function shellWriteInfo(cmd: string | null | undefined, cwd?: string | null, keepOpen = false, keepTemp = false): ShellWrites {
  if (!cmd) return { targets: [], unknown: 0, patterns: [] };
  const out = new Set<string>();
  const patterns: string[] = [];
  let unknown = 0;
  // undefined: no cd yet (targets stay as written); null: a cd Align cannot follow.
  let base: string | null | undefined;
  // `for NAME in WORDS`: a later `$NAME` target is each of the words (`for f in src/*.ts; do sed -i ... "$f"; done`).
  const loops = new Map<string, string[]>();
  const add = (raw: string | undefined, depth = 0) => {
    // `>'out file'` arrives as one token: drop the quotes; a bare quote or empty name is not a file.
    const p = raw?.replace(/^(["'])(.*)\1$/, "$2").replace(/^["']|["']$/g, "");
    if (!p || (!p.includes("/") && BOGUS_WRITE.test(p)) || p.endsWith(":")) return;
    const loop = depth === 0 ? loopWords(p, loops) : null;
    if (loop) {
      unknown++;
      for (const w of loop) add(w, 1);
      return;
    }
    if (/[$`*?{}'"]/.test(p)) {
      unknown++;
      if (/['"]/.test(p) || /^[$`]/.test(p)) return;
      // A brace list is expanded before any cd folder is joined on (`tee {<repo>/src/x.ts,y}` after a cd names
      // <repo>/src/x.ts and <folder>/y), as the shell expands it (R3-35); one too long to expand stays as written.
      // A list of exactly BRACE_WORDS_MAX words is read in full (braceExpandInfo, F1-3).
      const info = braceExpandInfo(p);
      for (const f of info && !info.truncated ? info.words : [p]) {
        if (base !== undefined && !path.isAbsolute(f) && !f.startsWith("~/")) {
          if (base !== null) patterns.push(path.join(base, f));
        } else patterns.push(f);
      }
      return;
    }
    // `..` steps and doubled separators are resolved before the temp test: `/tmp/../<repo>/x.ts` is not a temp file.
    if (!keepTemp && IGNORED_WRITE.test(path.posix.isAbsolute(p) ? path.posix.resolve(p) : p)) return;
    let f = p;
    if (base !== undefined && !path.isAbsolute(p) && !p.startsWith("~/")) {
      if (base === null) {
        unknown++;
        return;
      }
      f = path.join(base, p);
    }
    out.add(f);
  };
  // Comments, line continuations and `$'...'` are read as the shell reads them (gateText), and a background `&` ends
  // a command (`true&tee x`); a `cd` sent to the background runs in a subshell of its own and moves nothing. A line
  // that looks like Windows is also read the literal way (as gateReadings does), from the start again.
  const pieces: { seg: string; background: boolean; literal: boolean; restart: boolean }[] = [];
  const cdpath = /CDPATH/.test(cmd);
  const scan = scanHeredocs(cmd, keepOpen);
  for (const part of splitOps(gateText(scan.text))) {
    const bg = splitBackground(part.seg);
    bg.forEach((seg, k) => pieces.push({ seg, background: k < bg.length - 1, literal: false, restart: false }));
  }
  const windows = WINDOWS_TEXT.test(cmd);
  if (windows) segments(scan.text).forEach((seg, k) => pieces.push({ seg, background: false, literal: true, restart: k === 0 }));
  // A Windows machine: the starting folder is a Windows path (a drive or a share).
  const winHost = typeof cwd === "string" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd);
  // A heredoc Align could not read the way bash does: the text is also read one line at a time (lineParts, R2-29).
  if (keepOpen && scan.open) lineParts(scan.text).forEach((p, k) => pieces.push({ seg: p.seg, background: p.background, literal: false, restart: k === 0 }));
  // The pushd stack of the reading (cdStep, F1-28): a popd goes back to a folder a pushd of the line saved.
  let dirStack = newDirStack();
  // What each `source` or `.` command of the line runs in this shell, in order (sourcedTexts; a reading splits `.
  // <(...)` at `<(`, so its k-th source command takes the k-th entry), as the mode reader counts them (F1-32).
  const sourced = sourcedTexts(cmd);
  let sourcedNext = 0;
  // Shell words: unquoted text and quoted segments join into one word (`>'out file'` is a single word).
  const rawWords = (seg: string): string[] => seg.match(/(?:[^\s"'\\]+|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
  const unq = (t: string | undefined) => (t == null ? undefined : t.replace(/^["']|["']$/g, ""));
  // The program and its arguments as the program receives them, after wrappers and reserved words (`if`, `{`,
  // `do`, `builtin`, ...): `\sed -i`, `{ tee x; }` and `builtin cd x` read like their plain forms.
  // Redirections are taken out of the shell's words (R3-32): `cd <dir>>/dev/null` moves to <dir>, and `tee a.ts>x`
  // names a.ts. The loop below reads their targets as the shell splits them, one per operator.
  const pieceWords = (seg: string, literal: boolean, split: { words: string[] }): string[] => programWords(literal ? rawWords(seg).map((t) => unq(t) as string) : split.words);
  // A reading (the pieces from one restart to the next) that sees a different number of source commands than
  // sourcedTexts lists cannot tell which text each runs: it reads none of them, so each leaves the folder unknown (F1-33).
  const readingLists: (readonly (string | null | undefined)[])[] = [];
  if (sourced.length) {
    let count = 0;
    pieces.forEach((p, k) => {
      if (p.restart && k > 0) {
        readingLists.push(count === sourced.length ? sourced : []);
        count = 0;
      }
      const w = pieceWords(p.seg, p.literal, shellWordsSplit(p.seg, windows));
      if (w[0] === "source" || w[0] === ".") count++;
    });
    readingLists.push(count === sourced.length ? sourced : []);
  }
  let readingNo = 0;
  let readingList: readonly (string | null | undefined)[] = readingLists[0] ?? sourced;
  for (let pieceNo = 0; pieceNo < pieces.length; pieceNo++) {
    const { seg, background, literal, restart } = pieces[pieceNo];
    if (restart) {
      base = undefined;
      dirStack = newDirStack();
      sourcedNext = 0;
      if (pieceNo > 0) readingNo++;
      readingList = readingLists[readingNo] ?? sourced;
    }
    const raw = rawWords(seg);
    const split = shellWordsSplit(seg, windows);
    const words = pieceWords(seg, literal, split);
    if (words[0] === "for" && words[2] === "in" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? "")) {
      loops.set(words[1], words.slice(3, 3 + LOOP_WORDS_MAX));
      continue;
    }
    // eval runs its text in this shell: `eval cd dir` (or `eval "cd dir"`) moves later relative targets like a cd; an
    // eval whose text holds any other cd leaves them where Align cannot follow (R2-13).
    let cdWords = words;
    if (words[0] === "eval" && words.length > 1) {
      const evalText = words.slice(1).join(" ");
      const inner = evalText.trim().split(/\s+/);
      if (CD_PROGRAMS.has(inner[0]) && !/[;&|<>()`$]/.test(evalText)) cdWords = inner;
      else if (/(?:^|[\s;&|(])(?:cd|pushd|popd|chdir)(?:\s|$|;)/.test(evalText) && !background) {
        base = null;
        dirStack.lost = true;
      }
    }
    // source and `.` of stdin (a here-string, heredoc or static pipe) or of a static `<(...)` run that text in this
    // shell, as eval does (`source <(echo cd <repo>); echo x > src/a.ts`, F1-32): a text that is one plain cd moves
    // later relative targets like a cd; one that holds any other cd, or a text Align cannot read, leaves them where
    // Align cannot follow. A script file on disk is not read (Known limits 7).
    if (words[0] === "source" || words[0] === ".") {
      const body = sourcedNext < readingList.length ? readingList[sourcedNext++] : null;
      if (!background && body !== undefined) {
        const inner = body === null ? [] : body.trim().split(/\s+/);
        if (body !== null && CD_PROGRAMS.has(inner[0]) && !/[;&|<>()`$\n]/.test(body.trim())) cdWords = inner;
        else if (body === null || /(?:^|[\s;&|(])(?:cd|pushd|popd|chdir)(?:\s|$|;)/.test(body)) {
          base = null;
          dirStack.lost = true;
        }
      }
    }
    if (CD_PROGRAMS.has(cdWords[0])) {
      if (background) continue;
      // `cd ~-`, `pushd +1`, two operands and a CDPATH name are not followed (cdOperand, R3-13, R3-32); a popd goes
      // back to the folder a pushd of the line saved, and is not followed past them (cdStep, F1-28).
      const from: string | null = base === undefined ? (cwd ?? null) : base;
      const op = cdOperand(cdWords[0], cdWords.slice(1), cdpath);
      const to = cdStep(cdWords[0], cdWords.slice(1), cdpath, from, os.homedir(), dirStack, (d, at) => {
        if (d === "-" || /[$`*?{}]/.test(d)) return null;
        const joined = d.startsWith("~/") || d === "~" ? `${os.homedir()}${d.slice(1)}` : path.isAbsolute(d) ? d : at ? `${at}${path.sep}${d}` : null;
        // A bracket glob is followed only when the shell keeps it as written (bracketKeptAsWritten, F1-38).
        if (joined === null || (BRACKET_GLOB.test(d) && !bracketKeptAsWritten(joined))) return null;
        return path.resolve(joined);
      });
      // `pushd -n DIR` and `popd -n` stay: the folder is as it was, a cd not yet seen included.
      if (op !== "stay") base = to;
      continue;
    }
    // Each output redirection as the shell reads it (shellWordsSplit, F1-5): a quote right before the operator
    // (`echo 'x'>src/a.ts`), several in one word (`2>/dev/null>src/a.ts`, `2>src/a.ts>&2`) and an escaped or quoted `>`
    // (text, `\>`, `'a>b'`) are read as bash reads them; the literal reading splits with a backslash as a path separator.
    // On a Windows machine a line with a backslash is read both ways (`> src\relay.ts`, `> ..\other\a.ts`): PowerShell
    // and cmd.exe keep it as a separator, Git Bash removes it.
    const readings = winHost && !windows && seg.includes("\\") ? [split.redirects, shellWordsSplit(seg, true).redirects] : [split.redirects];
    for (const redirects of readings) {
      const lastToStderr = redirects.findLastIndex((x) => x.target === "2" && (x.op === ">&" || x.op === "1>&"));
      redirects.forEach((r, k) => {
      const m = /^(\d+|&|\{[A-Za-z_][A-Za-z0-9_]*\})?(>>|>\||>&|>|<>)$/.exec(r.op);
      // `>=` is a comparison in arithmetic (`(( n >= 3 ))`), not a redirect. `=>` and `->` right before the operator
      // stay text, as they did before F1-5: a JavaScript arrow or a PHP or Perl `->` in code an interpreter is given
      // (`node -e "f().then(() => g())"`), which Align also reads as shell text (best effort: bash would redirect them).
      if (!m || r.target === null || r.target.startsWith("=") || r.after === "=" || r.after === "-") return;
      const fd = m[1];
      // A redirect to a file writes it, whatever the descriptor (`exec 3>src/a.ts`, then `>&3`), and `>&word` with a
      // word that is not a descriptor sends stdout and stderr to that file (`>&src/a.ts`). A descriptor copy or close
      // (`>&2`, `2>&1`, `>&-`) writes no file. The mode reader (keepTemp) counts every `2> file`; elsewhere stderr
      // capture into a log is not an edit (stderrCapture), but `2>src/a.ts` (bash truncates the file) and `2>f 1>&2`
      // (stdout follows stderr into f, given by any later redirection of the command) write f like `>f` (R3-49).
      const stdoutFollows = lastToStderr > k;
      if (fd === "2" && !keepTemp && stderrCapture(r.target, stdoutFollows)) return;
      if (m[2] === ">&" && /^(\d+-?|-)$/.test(r.target)) return;
      add(r.target);
      });
    }
    const toks = words;
    // The program by name, as the other readers compare it (programName: any folder, `.exe`, letter case, and a GNU
    // `g` prefix: `gtee` is tee, `gsed` is sed, F1-26).
    const prog = toks[0] === undefined ? undefined : programName(toks[0]);
    // The shell's words have no redirections left in them (shellWordsSplit), so a `>` there is part of a name.
    if (prog === "tee") for (const a of toks.slice(1)) if (!a.startsWith("-") && (!literal || !a.includes(">"))) add(a);
    if (prog === "sed" && toks.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
      const args: string[] = [];
      let explicitScript = false;
      for (let i = 1; i < toks.length; i++) {
        const a = toks[i];
        if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
          explicitScript = true;
          i++;
        } else if (a === "-i" && toks[i + 1] === "") i++; // BSD sed: -i ''
        else if (a.startsWith("-")) continue;
        else if (a !== "" && (!literal || !a.includes(">"))) args.push(a);
      }
      for (const f of explicitScript ? args : args.slice(1)) add(f);
    }
  }
  return { targets: [...out], unknown, patterns };
}

/**
 * Whether a `2>` redirect to `target` is stderr capture and no edit: true for a target that is not code by name
 * (codefiles.ts: `err.log`, `out.txt`) or has no file extension (`2>errors`), unless a later redirection sends stdout
 * after stderr into it (`stdoutFollows`: `1>&2`, `>&2`, `>& 2`), and true when there is no target. A code file
 * (`2>src/a.ts`, which bash truncates even when nothing is written to stderr) and `2>f 1>&2` (the program's output goes
 * into f) are edits (R3-49).
 */
function stderrCapture(target: string | undefined, stdoutFollows: boolean): boolean {
  const t = target?.replace(/^["']|["']$/g, "");
  if (!t) return true;
  if (stdoutFollows) return false;
  const base = t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1);
  return !(isCodeFile(t) && /\.[A-Za-z0-9]+$/.test(base));
}

/** Words of one `for NAME in WORDS` header the readers keep (each a target of a later `$NAME`). */
export const LOOP_WORDS_MAX = 64;

/**
 * The words a `for` loop bound to a target that is exactly one variable (`$f`, `${f}`, `"$f"` with its quotes already
 * removed), or null when it is not one of the loops seen.
 */
export function loopWords(word: string, loops: ReadonlyMap<string, readonly string[]>): readonly string[] | null {
  if (!loops.size) return null;
  const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(word);
  return m ? loops.get(m[1] ?? m[2]) ?? null : null;
}
