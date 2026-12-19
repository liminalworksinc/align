// Proof Gate (B4.5, D2, D37): before a session may stop after changing code, a run of its mission's check command must
// have started after the last code edit and passed. align-d never runs the check. It reads the evidence the session
// already left in exec_events: the judged status of each run (status 'ok', never exit_code, because Claude Code success
// rows carry exit_code NULL), the run's start time (ts - COALESCE(duration_ms, 0), as maintenance.ts folds it) and the
// stored failure tail (exec_events.verify_tail).
//
// This module holds the pure and evidence-reading parts:
//   - verifyTail: the scrubbed tail stored for a check run, last VERIFY_TAIL_LINES non-empty lines, at most
//     VERIFY_TAIL_BYTES, keeping the end.
//   - verifyWords and runMatches: D37 matching of a run against the mission command, word for word per segment.
//   - verifyCheckWords: the mission command's words without setup segments, for maskedVerify and judgeCheck `extra`.
//   - validateAgentVerify and loadRepoVerify: the D37 rules for a command an agent or the repository file chose.
//   - verifyCmdProblem: why a check command can never be recognized in a run (a value Align hides as a secret, over
//     1 KB, nothing to check), or null.
//   - verifySourceLabel: how status, handoff and receipts name the command's source.
//   - isMissionVerify: whether a command a session ran is its mission's check (one prepared lookup).
//   - evaluateGate: the evidence verdict for one session at a stop.
//   - shellResponseBackgrounded: whether a shell tool's response says the command went to the background.
// The stop-sequence counter, the bounce messages and the writers (proofGate, resetGate, setVerifyCmd,
// afterVerifyIngest, laneEvidence) build on these.
//
// Notes for the PR 4 build (wiring that lives outside this leaf):
//   - setVerifyCmd: refuse, for every source (the person included), a command verifyCmdProblem flags, with its sentence.
//     Such a command can never pass the gate, so accepting it only makes a lane that can never be verified. Refusing
//     it loosens nothing. validateAgentVerify already refuses them for agents and the repository file.
//   - proofGate: evaluateGate returns { kind: "unmatchable", command, reason } when the stored mission command can never
//     be matched (a row written before the setter refused such commands, or written around it). Let that stop through
//     with no bounce, never mark the lane verified, and open one escalation with the reason.
//   - Ingest: call isMissionVerify(db, session_id, full, ev.args), so a run whose arguments show it did not run its
//     text (a Codex argv such as ["true", "-c", "npm test"], a working folder outside the repository) is not judged as
//     the check.
//   - hooks/handler.ts postTool: store a shell row as unconfirmed, not ok, when shellResponseBackgrounded(response) is
//     true (a command moved to the background while it ran, by the person or by a time limit). Its arguments then
//     show no background flag, so the gate cannot see it later.
//
// This module must not import engine/ingest.ts: ingest calls isMissionVerify and verifyTail while it judges and stores a
// run, so the clean-up ingest applies to a stored target (ingest.ts cleanTarget) is repeated here with the same numbers.
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt } from "../db/open.ts";
import { scrubPrefix, truncateBytes } from "../scrub.ts";
import { codeFileSql } from "./codefiles.ts";
import { commandWords, dropRedirects, isVerifyCommand, maskedVerify, splitOps, stripHeredocs, stripWrappers, tokens } from "./commands.ts";
import { VERIFY_TAIL_BYTES, VERIFY_TAIL_LINES } from "./mc-thresholds.ts";

/** B2. What the gate decides at a stop. */
export type GateVerdict = { kind: "none" } | { kind: "pass"; event_id: number; at: number } | { kind: "pending"; command: string }
  | { kind: "bounce"; text: string; attempt: 1 | 2 | 3 } | { kind: "exhausted"; command: string };

// ---------------------------------------------------------------------------------------------------------------------
// Stored tail

/** How much of a run's output the tail is cut from. A tail keeps at most VERIFY_TAIL_BYTES, so this is a wide margin. */
const TAIL_WINDOW_CHARS = 16_384;
/** Put in front of a tail that was cut to VERIFY_TAIL_BYTES. */
const TAIL_CUT_MARKER = "...";

/**
 * Terminal escape sequences: CSI (colors, cursor moves), OSC (titles, links; ended by BEL or ESC \), DCS, SOS, PM and
 * APC strings, other two-byte escapes, and the 8-bit CSI. A string sequence with no end stops at the end of its line, so
 * one cut-off title never swallows the failure lines after it. Local copy: outcomes.ts keeps its narrower ANSI pattern
 * private.
 */
const ANSI_SEQ = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b\n]*(?:\u001b\\)?|\u001b[ -/]*[0-~]|\u009b[0-?]*[ -/]*[@-~]/g;
/** Control characters left after the escapes are gone (a lone ESC included). Tabs stay; newlines are split on first. */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

/** One output line as a terminal shows it: a carriage return redraws the line, so only the text after the last one shows. */
function shownLine(line: string): string {
  const l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const cr = l.lastIndexOf("\r");
  return (cr >= 0 ? l.slice(cr + 1) : l).replace(CONTROL_CHARS, "");
}

/**
 * A window cut from the middle of a private key block holds its body and END line but not its BEGIN line, which the
 * scrubber needs to see the block. Everything up to such an END line is replaced.
 */
function dropOrphanKeyBody(text: string): string {
  const end = KEY_END.exec(text);
  if (!end) return text;
  const begin = KEY_BEGIN.exec(text);
  if (begin && begin.index < end.index) return text;
  return `[REDACTED]${text.slice(end.index + end[0].length)}`;
}

/** The last `max` bytes of s, starting on a code point, with TAIL_CUT_MARKER in front when anything was cut. */
function keepEndBytes(s: string, max: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return s;
  let start = buf.length - (max - Buffer.byteLength(TAIL_CUT_MARKER));
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++; // skip UTF-8 continuation bytes
  return TAIL_CUT_MARKER + buf.subarray(start).toString("utf8");
}

/**
 * The tail stored for a check run (exec_events.verify_tail): the last VERIFY_TAIL_LINES non-empty lines of its output,
 * with terminal escapes and control characters removed and secrets scrubbed (before anything is cut, so no secret can
 * survive by being cut in half), at most VERIFY_TAIL_BYTES bytes, keeping the end. Null for null, empty or blank output.
 * Only the last TAIL_WINDOW_CHARS characters are read; when the output is longer, the partial first line of that window
 * is dropped too, unless nothing but blank lines follows it (one very long last line, ending in a newline), in which
 * case that line is the tail and the byte cut keeps its end.
 */
export function verifyTail(output: string | null): string | null {
  if (typeof output !== "string" || output === "") return null;
  let text = output;
  if (text.length > TAIL_WINDOW_CHARS) {
    text = text.slice(-TAIL_WINDOW_CHARS);
    const nl = text.indexOf("\n");
    // With no newline the whole window is one line, and the byte cut below keeps only its last VERIFY_TAIL_BYTES.
    if (nl >= 0 && text.slice(nl + 1).trim() !== "") text = text.slice(nl + 1);
  }
  const shown = text.replace(ANSI_SEQ, "").split("\n").map(shownLine).join("\n");
  const scrubbed = scrubPrefix(dropOrphanKeyBody(shown), TAIL_WINDOW_CHARS);
  const lines = scrubbed.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  if (!lines.length) return null;
  return keepEndBytes(lines.slice(-VERIFY_TAIL_LINES).join("\n"), VERIFY_TAIL_BYTES);
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching a run against the mission command (D37)

/** ingest.ts cleanTarget: the stored target is scrubbed over its first 8 KB and cut to 1 KB. Same numbers here. */
const TARGET_SCRUB_CHARS = 8192;
const TARGET_MAX_BYTES = 1024;
/** What truncateBytes (scrub.ts) puts at the end of a cut text, and what the scrubber puts in place of a secret. */
const CUT_MARKER = "...[truncated]";
const REDACTED = "[REDACTED]";
/** Substitutions whose text runs before the command it sits in: `$(...)`, `${...}`, `$[...]`, `$'...'`, `$"..."`, backticks. */
const SUBSTITUTION = /[`]|\$[({['"]/;
/** A leading env assignment, as commands.ts reads one. */
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Leading assignments that change which program runs, what it loads, or which tests it selects. A run that adds one the
 * mission command does not have is not a run of the mission command (`PATH=/tmp/fake:$PATH npm test`,
 * `NODE_OPTIONS=--require=x.js npm test`, `npm_config_script_shell=/usr/bin/true npm test`, `HOME=/tmp/x npm test` with a
 * planted .npmrc, `MAKEFLAGS=n make check`, `PYTEST_ADDOPTS=-k none pytest`). Case is ignored: zsh ties `path` to PATH,
 * and npm reads npm_config_* in either case. Best effort (PLAN Known limits 7); harmless ones such as CI=1 still match.
 */
const PROGRAM_ENV = new RegExp(
  "^(?:PATH|HOME|XDG_CONFIG_HOME|ENV|BASH_ENV|SHELL|SHELLOPTS|BASHOPTS|IFS|CDPATH|ZDOTDIR|FPATH|NODE_OPTIONS|NODE_PATH|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*" +
    "|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PYTEST_ADDOPTS|PYTEST_PLUGINS|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|PERLLIB" +
    "|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|MAVEN_OPTS|GRADLE_OPTS|RUSTC|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|CARGO_HOME|CARGO_BUILD_RUSTC[A-Z0-9_]*" +
    "|GOFLAGS|GOROOT|GOTOOLCHAIN|MAKEFLAGS|MFLAGS|GNUMAKEFLAGS|MAKEFILES|npm_config_[A-Za-z0-9_]*|YARN_RC_FILENAME|BUN_CONFIG_[A-Z0-9_]*)=",
  "i",
);
/**
 * Wrappers commandWords drops (commands.ts WRAPPERS) that start the next word as a program, as the same user, with
 * the same environment, and give back its exit status. The others (xargs, sudo, doas) change whether or how the
 * program runs: BSD xargs (macOS) does not run it at all on empty input and appends its input as arguments, sudo and
 * doas run it as another user with another PATH. Two limits the matcher adds (matchAt): `exec` replaces the shell, so
 * nothing after its segment runs; it is accepted only on the last segment of a run or in front of a pipe, where the
 * shell runs the segment in a child of its own. And `env`, `nohup` and `nice` start a program, never a shell builtin:
 * `env cd sub` runs /usr/bin/cd in a child and the folder does not change, so a mission `cd` must be run as is.
 */
const PLAIN_WRAPPERS = new Set(["command", "exec", "env", "nohup", "time", "nice"]);
/**
 * Runner options that only answer a prompt or quiet the output (`npx -y`), and the `-m` of `python -m`. Any other runner
 * option (`npx --package=x vitest`) counts.
 */
const PLAIN_RUNNER_OPTIONS = new Set(["-y", "--yes", "-q", "--quiet", "--silent", "-m"]);

/**
 * Programs a run may pipe the check's output into after the last segment of the mission command (with pipefail on).
 * Each runs as its own process, so its exit status cannot replace the check's under pipefail. A shell builtin there
 * could: zsh runs the last element of a pipeline in the shell itself, so `npm test | exit 0`, `| set +o pipefail`,
 * `| unsetopt pipefail` or `| exec true` end the shell with status 0 however the check ended.
 */
const OUTPUT_FILTERS = new Set(["tail", "head", "tee", "cat", "grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "cut", "sort", "uniq", "wc", "tr", "nl", "column"]);

/** A command as ingest stores it in exec_events.target, so a raw command and a stored one compare alike. */
function cleanCommand(cmd: string): string {
  return truncateBytes(scrubPrefix(cmd, TARGET_SCRUB_CHARS), TARGET_MAX_BYTES);
}

const baseName = (t: string): string => t.slice(t.lastIndexOf("/") + 1);

/**
 * Whether the shell could read `text` differently from splitOps and tokens, outside quotes (quotes and backslashes are
 * read as splitOps reads them): a parenthesis (a subshell, whose `set -o pipefail` does not reach the rest of the line,
 * or process substitution), a background `&` (anything but `&&`, `&>`, `>&`, `<&` and `|&`: `check | tail & true`
 * returns true's status at once), a `#` that starts a word (a comment, which splitOps does not know, so a quote inside it
 * hides the next line from splitOps but not from the shell), or a quote that is never closed.
 */
function unquotedHazard(text: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "(" || c === ")") return true;
    if (c === "#" && (i === 0 || /[\s;&|]/.test(text[i - 1]))) return true;
    if (c === "&") {
      if (text[i + 1] === "&") {
        i++;
        continue;
      }
      const prev = text[i - 1];
      if (text[i + 1] === ">" || prev === ">" || prev === "<" || prev === "|") continue;
      return true;
    }
  }
  return quote !== null;
}

/**
 * Run text that is never read as a run of the mission command, because what the shell runs can differ from what the
 * segments show:
 *   - a scrubber replacement ([REDACTED]). The stored text cannot show what the secret stood in for: the env pattern
 *     (scrub.ts) spans a line break around `=` and swallows `<`, `>`, `(`, `)`, `$` and backticks in a value, so
 *     `MY_TOKEN=\ntrue npm test` (which runs `true npm test`) is stored as `MY_TOKEN=[REDACTED] npm test`, and a flag
 *     value can hide `||true`. A run with a secret-named variable in its text therefore never counts; set such a
 *     variable in the environment instead.
 *   - `<<` anywhere (a heredoc with any delimiter, or a here-string): a heredoc body is not run, and lines after a
 *     delimiter splitOps does not know (`<<\EOF`, `<<1`) look like commands.
 *   - a substitution (SUBSTITUTION), quoted or not: it runs first, can hold the check itself, and splitOps does not
 *     follow the quotes nested in it.
 *   - unquotedHazard: a subshell, a background `&`, a comment, an unclosed quote.
 */
function hiddenShell(text: string): boolean {
  return text.includes(REDACTED) || text.includes("<<") || SUBSTITUTION.test(text) || unquotedHazard(text);
}

/**
 * A program word as written, for comparing where the program comes from: a bare name ("npm", looked up in PATH) stays
 * as it is; a path is normalized ("./scripts//check.sh" and "scripts/check.sh" both give "./scripts/check.sh"), and a
 * relative one keeps a leading "./" so that `./npm` (a file in the folder) never equals `npm`.
 */
function programForm(word: string): string {
  if (!word.includes("/") || word.startsWith("~") || /^[A-Za-z]:\//.test(word)) return word;
  const n = path.posix.normalize(word);
  if (n.startsWith("/") || n === ".." || n.startsWith("../")) return n;
  return `./${n}`;
}

/** What a segment puts in front of its program, as the matcher compares it (frontOf). */
interface Front {
  /** guardWords: the dropped words that can change which program runs, how, or what it loads. */
  readonly guard: readonly string[];
  /** The program word as written (programForm), before commandWords reduces it to its base name; null for no program. */
  readonly prog: string | null;
  /** Whether `exec` is among the wrappers in front of the program. */
  readonly exec: boolean;
}

const NO_FRONT: Front = { guard: [], prog: null, exec: false };

/**
 * The words commandWords drops in front of the program that can change which program runs, how, or what it loads
 * (guard): PROGRAM_ENV assignments, wrappers other than PLAIN_WRAPPERS (xargs, sudo, doas), runner options other than
 * PLAIN_RUNNER_OPTIONS (`npx --package=x vitest`), and a runner named by a path (`/tmp/x/python -m pytest`). Plus the
 * program word as written (prog) and whether `exec` is in front of it. A run segment must have the same guard list
 * and the same program word as the mission segment it is compared with.
 */
function frontOf(seg: string): Front {
  const raw = tokens(seg);
  if (raw[0] === "command" && /^-[vV]$/.test(raw[1] ?? "")) return NO_FRONT;
  const dr = dropRedirects(raw);
  const after = stripWrappers(dr);
  const guard: string[] = [];
  let exec = false;
  for (const w of dr.slice(0, dr.length - after.length)) {
    if (w === "exec") exec = true;
    if (ENV_ASSIGN.test(w) ? PROGRAM_ENV.test(w) : !PLAIN_WRAPPERS.has(w)) guard.push(w);
  }
  // commandWords only ever removes words from the front (runners, their options, `python -m`) and then reduces the
  // program word to its base name, so the words it removed are the front of `after` and the program is the next word.
  const kept = commandWords(seg).length;
  const removed = Math.max(0, after.length - kept);
  for (const w of after.slice(0, removed)) {
    if (w.startsWith("-")) {
      if (!PLAIN_RUNNER_OPTIONS.has(w)) guard.push(w);
    } else if (!/^[A-Za-z0-9._+-]+$/.test(w)) {
      // A runner named by a path or a variable (`/tmp/x/python -m pytest`, `$PY -m pytest`) can be any program.
      guard.push(programForm(w));
    }
  }
  return { guard, prog: kept > 0 ? programForm(after[removed]) : null, exec };
}

/** frontOf(seg).guard: what validateAgentVerify refuses in front of an agent's program. */
function guardWords(seg: string): readonly string[] {
  return frontOf(seg).guard;
}

/** The first word of a segment as the shell sees it, before commandWords drops anything (redirects aside). */
function rawHead(seg: string): string | undefined {
  return dropRedirects(tokens(seg))[0];
}

/** A segment after the check that only reads its output: OUTPUT_FILTERS, named as is (no assignment or wrapper in front). */
function outputFilter(seg: string): boolean {
  let head = rawHead(seg);
  if (head === "&") head = dropRedirects(tokens(seg))[1]; // `check |& tail`: bash and zsh pipe stderr too
  else if (head?.startsWith("&")) head = head.slice(1);
  return head !== undefined && OUTPUT_FILTERS.has(baseName(head));
}

/** The operator after each segment of a command verifyWords read, keyed by the array verifyWords returned. */
const VERIFY_OPS = new WeakMap<readonly string[][], readonly (string | null)[]>();
/** frontOf each segment of a command verifyWords read. */
const VERIFY_FRONTS = new WeakMap<readonly string[][], readonly Front[]>();
/** The command verifyWords read, as ingest would store it, when a run of exactly that text can be recognized. */
const VERIFY_TEXT = new WeakMap<readonly string[][], string>();

/**
 * The words of each segment of a check command (commandWords: leading env assignments, wrappers and runners dropped;
 * the program word reduced to its base name), after the same scrub ingest applies to a stored target and with heredoc
 * bodies removed. One entry per segment, in order; empty for an empty command and for one longer than the 8 KB ingest
 * scrubs (no run of it could be compared). The command is not cut to 1 KB here: a run is compared whole, and a run
 * whose stored form was cut never matches (runMatches). The operator after each segment, what each segment puts in
 * front of its program and the program word as written (frontOf) and the command's own text are remembered for
 * runMatches, so a person's `npm test | tail -5` matches a run of `npm test | tail -5`.
 */
export function verifyWords(cmd: string): string[][] {
  if (typeof cmd !== "string" || cmd.trim() === "" || cmd.length > TARGET_SCRUB_CHARS) return [];
  const scrubbed = scrubPrefix(cmd, TARGET_SCRUB_CHARS);
  const parts = splitOps(stripHeredocs(scrubbed));
  const words = parts.map((p) => commandWords(p.seg));
  VERIFY_OPS.set(words, parts.map((p) => p.op));
  VERIFY_FRONTS.set(words, parts.map((p) => frontOf(p.seg)));
  const text = scrubbed.trim();
  if (!text.includes(REDACTED) && Buffer.byteLength(text, "utf8") <= TARGET_MAX_BYTES) VERIFY_TEXT.set(words, text);
  return words;
}

/** Programs that only prepare the shell (folder, options, variables); they check nothing. */
const SETUP_PROGRAMS = new Set(["cd", "pushd", "popd", "set", "export", "unset", "source", "."]);

/**
 * The words of the segments of a check command that do the checking: verifyWords without setup segments (`cd <dir>`,
 * `set -o pipefail`, `export X=1`, `source env.sh`). This is the list to give maskedVerify and judgeCheck as their
 * `extra` words (PR 4 task 3): a setup segment followed by `;` is not a masked check, so it must not be judged as one.
 */
export function verifyCheckWords(cmd: string): string[][] {
  return verifyWords(cmd).filter((w) => w.length > 0 && !SETUP_PROGRAMS.has(w[0]));
}

/** `cd <dir>`: one folder argument. */
function isCd(words: string[]): boolean {
  return words.length === 2 && words[0] === "cd";
}

/**
 * A folder path in compare form: "/" separators, normalized, no trailing "/", letters folded where the file system
 * ignores case (darwin, win32, and any Windows path). Null when it is not absolute.
 */
function absFolder(p: string): string | null {
  const win = /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
  const api = win ? path.win32 : path.posix;
  if (!api.isAbsolute(p)) return null;
  let n = api.normalize(p).replace(/\\/g, "/");
  while (n.length > 1 && n.endsWith("/") && !/^[A-Za-z]:\/$/.test(n)) n = n.slice(0, -1);
  return win || process.platform === "darwin" || process.platform === "win32" ? n.toLowerCase() : n;
}

/**
 * Whether a folder a run names for itself (a `cd` the run adds in front of the check, or a working folder in the
 * tool call's arguments) keeps the check inside the repository the run is filed under. A relative folder must stay
 * below the working folder: no `..` part, no `~`, no `-` (the previous folder), no variable and no glob. An absolute one
 * must be `repoRoot` or inside it; with no repository root known, no absolute folder is accepted. Text compare only:
 * no file is read.
 */
function folderInRepo(dir: string, repoRoot: string | null | undefined): boolean {
  if (typeof dir !== "string" || dir === "" || /[\u0000-\u001f\u007f]/.test(dir)) return false;
  const abs = absFolder(dir);
  if (abs === null) {
    if (/^[~-]/.test(dir) || /[$`*?[\]{}]/.test(dir)) return false;
    return !dir.split(/[\\/]/).includes("..");
  }
  const root = typeof repoRoot === "string" && repoRoot !== "" ? absFolder(repoRoot) : null;
  if (root === null) return false;
  return abs === root || abs.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** Short options `set` may carry in a setup segment. -n (read but do not run) and every + form are not among them. */
const SET_FLAGS = /^-[euxvo]+$/;
/** Names `set -o` may turn on in a setup segment. */
const SET_OPTION_NAMES = new Set(["pipefail", "errexit", "nounset", "xtrace", "verbose"]);

interface ShellFlags {
  pipefail: boolean;
  errexit: boolean;
}

const NO_FLAGS: ShellFlags = { pipefail: false, errexit: false };

/**
 * A `set` segment that only turns shell options on (`set -o pipefail`, `set -euo pipefail`, `set -e`), with whether it
 * turns pipefail and errexit on; null for anything else (`set +o pipefail`, `set -n`, `set -- args`, unknown names).
 */
function setupSet(words: string[]): ShellFlags | null {
  if (words[0] !== "set" || words.length < 2) return null;
  let pipefail = false;
  let errexit = false;
  for (let i = 1; i < words.length; i++) {
    const flag = words[i];
    if (!SET_FLAGS.test(flag)) return null;
    if (flag.includes("e")) errexit = true;
    const o = flag.indexOf("o");
    if (o < 0) continue;
    if (o !== flag.length - 1) return null; // -o takes the next word as its name, so it must come last in a cluster
    const name = words[++i];
    if (name === undefined || !SET_OPTION_NAMES.has(name)) return null;
    if (name === "pipefail") pipefail = true;
    if (name === "errexit") errexit = true;
  }
  return { pipefail, errexit };
}

/** setupSet for a run segment, only when the shell's own `set` runs it (no assignment or wrapper in front: `env set` runs no builtin). */
function runSet(seg: Seg): ShellFlags | null {
  return rawHead(seg.seg) === "set" ? setupSet(seg.words) : null;
}

const withFlags = (a: ShellFlags, b: ShellFlags | null): ShellFlags => (b ? { pipefail: a.pipefail || b.pipefail, errexit: a.errexit || b.errexit } : a);

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Seg {
  seg: string;
  words: string[];
  op: string | null;
}

interface CoreSeg {
  words: string[];
  guard: readonly string[];
  /** The program word as written (programForm), or the bare first word for words verifyWords did not read. */
  prog: string | null;
  op: string | null;
}

/**
 * The mission command ready to compare: its leading option-only `set` segments as flags, the rest in order, and its
 * own text when a run of exactly that text can be recognized.
 */
interface VerifySpec {
  core: CoreSeg[];
  flags: ShellFlags;
  text: string | null;
}

const SPEC_CACHE = new WeakMap<readonly string[][], VerifySpec | null>();

/**
 * The mission command's leading `set` segments become flags a run must turn on too; everything after them, `cd`
 * segments included, must appear in the run word for word. `ops` is the operator after each verify segment; without
 * it two segments are taken to be joined by `&&`. Null when there is nothing to compare: no words, an empty segment
 * (a segment that runs nothing, such as `command -v x`), or only setup.
 */
function specOf(verify: string[][], ops: readonly (string | null)[] | undefined): VerifySpec | null {
  if (!Array.isArray(verify) || verify.some((w) => !Array.isArray(w))) return null;
  const fronts = VERIFY_FRONTS.get(verify);
  let first = 0;
  let flags: ShellFlags = NO_FLAGS;
  while (first < verify.length) {
    const set = setupSet(verify[first]);
    if (!set) break;
    flags = withFlags(flags, set);
    first++;
  }
  const core: CoreSeg[] = [];
  for (let k = first; k < verify.length; k++) {
    if (verify[k].length === 0) return null;
    const front = fronts?.[k];
    core.push({ words: verify[k], guard: front?.guard ?? [], prog: front ? front.prog : verify[k][0], op: k < verify.length - 1 ? (ops?.[k] ?? "&&") : null });
  }
  if (!core.some((s) => !isCd(s.words) && !setupSet(s.words))) return null;
  return { core, flags, text: VERIFY_TEXT.get(verify) ?? null };
}

function specFor(verify: string[][], ops: readonly (string | null)[] | undefined): VerifySpec | null {
  if (ops !== undefined || !Array.isArray(verify)) return specOf(verify, ops);
  let spec = SPEC_CACHE.get(verify);
  if (spec === undefined) {
    spec = specOf(verify, VERIFY_OPS.get(verify));
    SPEC_CACHE.set(verify, spec);
  }
  return spec;
}

/**
 * Whether a run may join two verify segments with `runOp` where the mission command has `missionOp`. The run may use
 * the same operator, or one that can only make it stricter: `&&` for `;`, and a pipe under pipefail for a plain pipe.
 * Where the mission command turned pipefail (or errexit) on, the run must have it on too.
 */
function opAccepts(missionOp: string | null, runOp: string | null, m: ShellFlags, r: ShellFlags): boolean {
  switch (missionOp) {
    case "|":
      return runOp === "|" && (!m.pipefail || r.pipefail);
    case ";":
    case "\n":
      return runOp === "&&" || ((runOp === ";" || runOp === "\n") && (!m.errexit || r.errexit));
    default:
      return runOp === missionOp;
  }
}

/** Run segments from `s` on against the mission command, with `flags` turned on by the run's setup before `s`. */
function matchAt(spec: VerifySpec, segs: Seg[], s: number, flags: ShellFlags): boolean {
  const core = spec.core;
  if (segs.length - s < core.length) return false;
  let m = spec.flags;
  let r = flags;
  for (let k = 0; k < core.length; k++) {
    const seg = segs[s + k];
    if (!sameWords(seg.words, core[k].words)) return false;
    const front = frontOf(seg.seg);
    if (!sameWords(front.guard, core[k].guard)) return false;
    // The same program: a path matches only the same path, a bare name only a bare name (`/tmp/x/npm` is not `npm`).
    if (front.prog !== core[k].prog) return false;
    // `exec` replaces the shell, so nothing after it runs: only on the run's last segment, or before a pipe (a child).
    if (front.exec && seg.op !== null && seg.op !== "|") return false;
    // A builtin that changes the shell (cd, set, export, ...) works only when the shell runs it: not `env cd x`.
    const head = core[k].words[0];
    if (SETUP_PROGRAMS.has(head) && rawHead(seg.seg) !== head) return false;
    m = withFlags(m, setupSet(core[k].words));
    r = withFlags(r, runSet(seg));
    if (k < core.length - 1 && !opAccepts(core[k].op, seg.op, m, r)) return false;
  }
  const end = s + core.length - 1;
  if (segs[end].op === null) return end === segs.length - 1;
  // Something follows the last verify segment: only output filters, piped, with pipefail on, all the way to the end.
  if (!r.pipefail) return false;
  for (let j = end; j < segs.length - 1; j++) if (segs[j].op !== "|") return false;
  for (let j = end + 1; j < segs.length; j++) if (!outputFilter(segs[j].seg)) return false;
  return true;
}

/**
 * A run's command, already in stored form (cleanCommand), against the mission command. Refused outright: a cut text
 * (what followed the cut is unknown) and hiddenShell text, unless the run is the mission command's own text exactly
 * (the person's command run as written runs what the person chose). Then the run may start with setup segments (`cd
 * <dir>` joined by `&&`, option-only `set` joined by `;`, a newline or `&&`), and from any point in that setup the
 * mission command must follow (matchAt). A setup `cd` must keep the run in the repository it is filed under
 * (folderInRepo with `repoRoot`): `cd /tmp/fake && npm test` runs another folder's tests. A `set` counts only where it
 * surely ran before the check: in the check's own `&&` list, or in an earlier list with no `cd` before it (`cd x && set
 * -o pipefail; check | tail` runs the check without pipefail when the cd fails).
 */
function matchClean(spec: VerifySpec, text: string | null, repoRoot: string | null): boolean {
  if (typeof text !== "string" || text.trim() === "") return false;
  if (text.endsWith(CUT_MARKER) || Buffer.byteLength(text, "utf8") > TARGET_MAX_BYTES) return false;
  const t = text.trim();
  if (spec.text !== null && t === spec.text) return true;
  if (hiddenShell(t)) return false;
  const parts = splitOps(t);
  if (!parts.length) return false;
  const segs: Seg[] = parts.map((p) => ({ seg: p.seg, words: commandWords(p.seg), op: p.op }));
  let committed: ShellFlags = NO_FLAGS; // from `set` segments of setup lists that ended with `;` or a newline, sure to have run
  let list: ShellFlags = NO_FLAGS; // from every `set` of the current `&&` list (a check joined to it runs only after them)
  let sure: ShellFlags = NO_FLAGS; // from the `set` segments of the current list with no `cd` before them
  let cdInList = false;
  for (let s = 0; s < segs.length; s++) {
    if (matchAt(spec, segs, s, withFlags(committed, list))) return true;
    const seg = segs[s];
    if (isCd(seg.words) && seg.op === "&&" && rawHead(seg.seg) === "cd" && folderInRepo(seg.words[1], repoRoot)) {
      cdInList = true;
      continue;
    }
    const set = runSet(seg);
    if (set && (seg.op === ";" || seg.op === "\n" || seg.op === "&&")) {
      list = withFlags(list, set);
      if (!cdInList) sure = withFlags(sure, set);
      if (seg.op !== "&&") {
        committed = withFlags(committed, sure);
        list = NO_FLAGS;
        sure = NO_FLAGS;
        cdInList = false;
      }
      continue;
    }
    break;
  }
  return false;
}

/**
 * D37: whether a run's command (`target`, raw or as stored) is a run of the mission command whose words are `verify`
 * (from verifyWords). `ops`, the operator after each verify segment, is optional: verifyWords remembers it for the array
 * it returns, and for any other array two segments are taken to be joined by `&&`.
 *
 * The run is cleaned as ingest stores it. It never matches when that cut it (over 1 KB). Unless its text is exactly the
 * mission command's own text, it never matches when it holds a scrubber replacement, a heredoc or here-string, a
 * substitution, a subshell, a background `&`, a comment or an unclosed quote (hiddenShell: the shell could run
 * something the segments do not show).
 *
 * The mission command's leading option-only `set` segments are not compared; the run must turn the same options on
 * when they matter (pipefail for a pipe, errexit for `;`). Every other segment, a `cd <dir>` included, must appear in
 * the run word for word, in order (D37: "each command segment is word-for-word equal"), with the same words in front of
 * its program that can change what runs (guardWords: `xargs`, `sudo`, `PATH=...`, `NODE_OPTIONS=...`, `npx --package`;
 * a harmless `CI=1` may differ). The run may put more setup in front: `cd <dir>` segments joined by `&&` and
 * option-only `set` segments, which is how pipefail is turned on. Such a `cd` must stay in the repository: a relative
 * folder with no `..`, `~` or `-`, or an absolute one inside `ctx.repo_root` (the run row's repository; with none
 * given, no absolute folder is accepted).
 *
 * The program must be the same program: words are compared after commandWords reduces the program to its base name,
 * and the program word as written must be equal too, so `./other/check.sh` is not `./scripts/check.sh` and
 * `/tmp/fake/npm test` or `./npm test` is not `npm test` (a bare name matches only a bare name). `exec` in front of a
 * segment is accepted only on the run's last segment or before a pipe, and a mission `cd` (or another builtin that
 * changes the shell) must be run by the shell itself, not through `env`, `nohup`, `nice` or `exec`.
 *
 * Between two verify segments the run uses the operator the mission command uses there, or a stricter one (`&&` for
 * `;`; any pipe for a plain pipe, but a pipe under pipefail where the mission command turned pipefail on). So a
 * person's `npm test | tail -5` matches its own run, while `npm run build && npm test` is not matched by
 * `npm run build | npm test`. After the last verify segment the run may end, or pipe into output filters (tail, head,
 * tee, grep, ...: OUTPUT_FILTERS) when pipefail is on; nothing else may follow (`|| true`, `; true`, `&& echo done`, a
 * pipe without pipefail, `| exit 0`). Extra arguments do not match (`npm test -- -t nothing` is not `npm test`).
 * Whether the person's own pipe or `;` hides a failure is judged from the output at ingest (judgeCheck with
 * verifyCheckWords), not here.
 *
 * A verify command with no words, a segment that runs nothing (`command -v x`), or nothing but setup never matches.
 */
export function runMatches(verify: string[][], target: string | null, ops?: readonly (string | null)[], ctx?: { repo_root?: string | null }): boolean {
  const spec = specFor(verify, ops);
  if (!spec || typeof target !== "string" || target.trim() === "") return false;
  return matchClean(spec, cleanCommand(target), ctx?.repo_root ?? null);
}

/** verifyWords per command text, for the ingest and stop paths. Small: a machine has a handful of mission commands. */
const WORDS_CACHE = new Map<string, string[][]>();
const WORDS_CACHE_MAX = 64;

function cachedWords(cmd: string): string[][] {
  let words = WORDS_CACHE.get(cmd);
  if (!words) {
    if (WORDS_CACHE.size >= WORDS_CACHE_MAX) WORDS_CACHE.clear();
    words = verifyWords(cmd);
    WORDS_CACHE.set(cmd, words);
  }
  return words;
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands no run can be recognized as

/** A leading `NAME=value ` assignment at the start of a segment's text, the value quoted or not, as the shell reads one. */
const LEADING_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=((?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])*)\s+/;

/**
 * The simplest run of a command: the same text without the leading assignments that may differ between the mission
 * command and a run (runMatches compares only PROGRAM_ENV ones), so `SKIP_AUTH=1 npm test` gives `npm test` and
 * `PATH=./bin:$PATH CI=1 npm test` gives `PATH=./bin:$PATH npm test`.
 */
function plainRun(cmd: string): string {
  return splitOps(cmd)
    .map((p) => {
      let rest = p.seg;
      const kept: string[] = [];
      for (let m = LEADING_ASSIGN.exec(rest); m; m = LEADING_ASSIGN.exec(rest)) {
        if (PROGRAM_ENV.test(`${m[1]}=`)) kept.push(m[0].trim());
        rest = rest.slice(m[0].length);
      }
      const seg = [...kept, rest].join(" ");
      return p.op === null ? seg : p.op === "\n" ? `${seg}\n` : `${seg} ${p.op} `;
    })
    .join("");
}

const CMD_EMPTY = "The check command is empty.";
const CMD_NO_CHECK = "The check command runs no check: it only prepares the shell (cd, set, export), or one of its steps runs nothing (such as command -v).";
const CMD_SECRET =
  "The check command holds a value Align hides as a secret (a variable or option named like a key, token, password or auth setting), so a run of it cannot be recognized. Set that value in the environment instead of in the check command.";
const CMD_TOO_LONG =
  "The check command is longer than 1,024 bytes, so a run of it cannot be recognized. Put the steps in a script and make running that script the check command.";
const CMD_UNREADABLE = "A run of this check command cannot be recognized as written.";

interface CommandCheck {
  /** Why no run can ever match the command, or null. */
  unmatchable: string | null;
  /** Why the command should not be set (unmatchable, or the text the gate shows cannot be run as shown), or null. */
  problem: string | null;
}

const CHECK_CACHE = new Map<string, CommandCheck>();

function checkCommand(cmd: string): CommandCheck {
  const hit = CHECK_CACHE.get(cmd);
  if (hit) return hit;
  const out = computeCheck(cmd);
  if (CHECK_CACHE.size >= WORDS_CACHE_MAX) CHECK_CACHE.clear();
  CHECK_CACHE.set(cmd, out);
  return out;
}

function computeCheck(cmd: string): CommandCheck {
  const both = (why: string): CommandCheck => ({ unmatchable: why, problem: why });
  if (typeof cmd !== "string" || cmd.trim() === "") return both(CMD_EMPTY);
  const words = verifyWords(cmd);
  if (!words.length) return both(CMD_TOO_LONG); // not blank, so longer than the 8 KB ingest scrubs
  if (!specFor(words, undefined)) return both(CMD_NO_CHECK);
  if (runMatches(words, cmd)) return { unmatchable: null, problem: null };
  const why = (text: string): string => {
    const stored = scrubPrefix(text, TARGET_SCRUB_CHARS).trim();
    if (stored.includes(REDACTED)) return CMD_SECRET;
    return Buffer.byteLength(stored, "utf8") > TARGET_MAX_BYTES ? CMD_TOO_LONG : CMD_UNREADABLE;
  };
  const plain = plainRun(cmd);
  // Only the command as written cannot be recognized (a secret or a long value in a leading variable): a run without
  // that variable still matches, but the gate would show the model text it cannot run as shown.
  if (plain !== cmd && runMatches(words, plain)) return { unmatchable: null, problem: why(cmd) };
  return both(why(plain));
}

/**
 * Why a check command cannot work as the mission's check, in one plain sentence, or null when it can. A run of the
 * command is recognized from its stored text, which ingest scrubs and cuts to 1 KB (runMatches), so:
 *   - a value the scrubber hides (`API_KEY=dummy npm test`, `npm test -- --token=abc`): the stored run holds
 *     [REDACTED], which never matches, and the gate would tell the model to run text it cannot run;
 *   - a command longer than 1,024 bytes once scrubbed: every stored run of it is cut;
 *   - a command that checks nothing (only `cd`, `set` or `export`, or a step such as `command -v x`);
 *   - an empty command.
 * setVerifyCmd (PR 4) refuses such a command for every source; validateAgentVerify refuses it for agents and the
 * repository file.
 */
export function verifyCmdProblem(cmd: string): string | null {
  return checkCommand(cmd).problem;
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands an agent or the repository file chose (D37)

/** The longest command an agent or the repository file may set (the align_delegate verify_cmd limit). */
const AGENT_VERIFY_MAX_CHARS = 500;
/** Programs that check nothing. */
const NOT_A_CHECK = new Set(["true", ":", "exit", "echo", "printf", "test", "[", "[["]);

/**
 * D37 rules for a check command chosen by an agent (agent_mcp, agent_cli) or read from .align/verify.json (repo_file):
 * one line of at most 500 characters; no variables or command substitution ($, backticks); no redirects (<, >); no
 * shell operators (;, &, |, parentheses), so it is a single segment; not a program that checks nothing (true, :, exit,
 * echo, printf, test, [); nothing in front of the program that changes which program runs or what it loads
 * (guardWords: xargs, sudo, doas, PATH=, NODE_OPTIONS=, npm_config_*=, a runner option such as npx --package, a runner
 * named by a path); the program named by its name or a path inside the repository (not `/tmp/x/npm`, `../x/npm` or
 * `~/bin/npm`); a test, build, lint or type-check run as isVerifyCommand knows them (commands.ts); not masked
 * (maskedVerify, which also looks inside `ssh host '...'`); and a command a run can be recognized as (verifyCmdProblem:
 * no value the scrubber hides, such as `--token=x`). The characters are refused wherever they appear,
 * quoted or not, so no quoting trick turns one back into an operator. A person's command is not checked here: a
 * person may set any command, with a signed confirmation.
 *
 * Returns { ok: true } or { ok: false, reason } with one plain sentence, the same shape setVerifyCmd returns.
 */
export function validateAgentVerify(cmd: string): { ok: boolean; reason?: string } {
  if (typeof cmd !== "string" || cmd.trim() === "") return { ok: false, reason: "The check command is empty." };
  const text = cmd.trim();
  if (text.length > AGENT_VERIFY_MAX_CHARS) return { ok: false, reason: `The check command is too long (at most ${AGENT_VERIFY_MAX_CHARS} characters).` };
  if (/[\r\n]/.test(text)) return { ok: false, reason: "The check command must be one line." };
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text)) return { ok: false, reason: "The check command contains control characters." };
  if (/[$`]/.test(text)) return { ok: false, reason: "The check command may not use variables or command substitution ($ or backticks)." };
  if (/[<>]/.test(text)) return { ok: false, reason: "The check command may not redirect input or output." };
  if (/[;&|()]/.test(text)) return { ok: false, reason: "The check command must be one command, with no shell operators such as ;, &&, || or |." };
  if (unclosedQuote(text)) return { ok: false, reason: "The check command has an unclosed quote." };
  const parts = splitOps(text);
  if (parts.length !== 1) return { ok: false, reason: "The check command must be one command, with no shell operators such as ;, &&, || or |." };
  const words = commandWords(parts[0].seg);
  if (!words.length) return { ok: false, reason: "The check command runs no program." };
  const front = frontOf(parts[0].seg);
  if (front.guard.length) {
    return { ok: false, reason: "The check command may not change which program runs or what it loads (for example xargs, sudo, PATH=, NODE_OPTIONS= or a runner option such as --package)." };
  }
  const prog = front.prog ?? "";
  if (prog.startsWith("/") || prog.startsWith("~") || prog === ".." || prog.startsWith("../") || /^[A-Za-z]:/.test(prog)) {
    return { ok: false, reason: "The check command must run a program by name or by a path inside the repository, not an absolute path or one that leaves the folder with .. or ~." };
  }
  if (NOT_A_CHECK.has(words[0])) return { ok: false, reason: `\`${words[0]}\` does not check anything. Use a test, build, lint or type-check command.` };
  if (!isVerifyCommand(text)) return { ok: false, reason: "The check command must run tests, a build, a linter or a type check (for example npm test)." };
  if (maskedVerify(text)) return { ok: false, reason: "The check command hides its own exit status." };
  const problem = verifyCmdProblem(text);
  if (problem) return { ok: false, reason: problem };
  return { ok: true };
}

/** Whether a quote opened outside another quote is never closed (a backslash escapes the next character outside '...'). */
function unclosedQuote(text: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
    }
  }
  return quote !== null;
}

/**
 * How status, handoff and receipts name where the mission's check command came from. Callers pass the effective source:
 * a human_* value only when its verify_cmd_proof_id verifies, and an agent value for a human row whose proof does not
 * (D3, D37). Null for null and for anything unknown.
 */
export function verifySourceLabel(set_by: string | null | undefined): "chosen by you" | "chosen by an agent" | "from the repository file" | null {
  switch (set_by) {
    case "human_cli":
    case "human_ui":
    case "human_remote":
      return "chosen by you";
    case "agent_mcp":
    case "agent_cli":
      return "chosen by an agent";
    case "repo_file":
      return "from the repository file";
    default:
      return null;
  }
}

/** .align/verify.json is a few dozen bytes; anything larger is not one. */
const REPO_VERIFY_MAX_BYTES = 4096;

/**
 * The check command in <repoRoot>/.align/verify.json ({ "verify": "<cmd>" }), validated like an agent's command
 * (validateAgentVerify), trimmed; null when the file is missing, not a regular file (a folder, a symlink, a pipe), larger
 * than 4 KB, not a JSON object with a text "verify", or the command fails validation. `.align` itself must be a real
 * folder, not a symlink. For the CLI only: a hook never reads repository files.
 */
export function loadRepoVerify(repoRoot: string): string | null {
  if (typeof repoRoot !== "string" || repoRoot === "") return null;
  const dir = path.join(repoRoot, ".align");
  const file = path.join(dir, "verify.json");
  let fd: number | null = null;
  try {
    const dst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dst || !dst.isDirectory()) return null;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > REPO_VERIFY_MAX_BYTES) return null;
    // Refuse a symlink swapped in after the check, and never block on a pipe: O_NOFOLLOW and O_NONBLOCK where they exist.
    const c = fs.constants;
    const flags = c.O_RDONLY | (process.platform === "win32" ? 0 : (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    fd = fs.openSync(file, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > REPO_VERIFY_MAX_BYTES || fst.ino !== st.ino || fst.dev !== st.dev) return null;
    const buf = Buffer.alloc(REPO_VERIFY_MAX_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > REPO_VERIFY_MAX_BYTES) return null;
    const doc = JSON.parse(buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "")) as unknown;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    const verify = (doc as Record<string, unknown>).verify;
    if (typeof verify !== "string" || !validateAgentVerify(verify).ok) return null;
    return verify.trim();
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Evidence

/** Argument keys that carry the command, in the order normalize.ts commandText reads them. */
const CMD_KEYS = ["command", "cmd", "CommandLine", "commandLine", "command_line", "script"];
/** POSIX shells an argument vector may name before `-c`: by name, or from /bin or /usr/bin. */
const POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh"]);
/** Shell options that may come between the shell and `-c` without changing what the text runs. */
const SHELL_PRE_OPTIONS = new Set(["-l", "--login", "--noprofile", "--norc"]);
/** Argument keys naming the folder a tool runs its command in (Codex workdir, Gemini CLI directory, Antigravity Cwd), lowercased. */
const WORKDIR_KEYS = new Set(["workdir", "cwd", "directory", "working_directory", "workingdirectory"]);

/**
 * Whether an argument vector runs the text normalize.ts stored for it. commandText keeps only the word after the first
 * argument shaped like `-c` or `-lc`, whatever comes before it, so ["true", "-c", "npm test"] and ["env",
 * "BASH_ENV=/x", "bash", "-c", "npm test"] are both stored as `npm test` while neither runs it as written. The text runs
 * as stored only for: a POSIX shell (by name, or from /bin or /usr/bin), then only -l, --login, --noprofile or --norc,
 * then one cluster of e, i, l, x, v ending in c (never -n, which reads the text and runs nothing), then the text, and
 * nothing after it. A vector with no such argument was stored joined, so its words are what ran.
 */
function argvRunsText(argv: readonly unknown[]): boolean {
  const a = argv.map((x) => String(x));
  const i = a.findIndex((x) => /^-[a-z]*c$/.test(x));
  if (i < 0) return true;
  const prog = a[0] ?? "";
  const slash = prog.lastIndexOf("/");
  const dir = prog.slice(0, slash + 1);
  if (!POSIX_SHELLS.has(prog.slice(slash + 1)) || (dir !== "" && dir !== "/bin/" && dir !== "/usr/bin/")) return false;
  for (let k = 1; k < i; k++) if (!SHELL_PRE_OPTIONS.has(a[k])) return false;
  return /^-[eilxv]*c$/.test(a[i]) && i + 2 === a.length;
}

type ArgsVerdict = "plain" | "background" | "unknown" | "other";

const isTrue = (v: unknown): boolean => v === true || v === "true";
const isFalse = (v: unknown): boolean => v === false || v === "false";

/**
 * What a run's tool arguments (exec_events.args_redacted, or the raw arguments at ingest) say about it:
 *   - other: the command did not run as its stored text in this repository: an argument vector that does not run its
 *     text (argvRunsText), or a working folder argument outside `repoRoot` (folderInRepo). Not a run of the check.
 *   - background: the tool may have returned before the command ended: run_in_background (Claude Code), is_background
 *     (Cursor), IsDaemon true, Blocking false, or a WaitMsBeforeAsync above 0 without Blocking true (Antigravity, which
 *     sends a command still running after that wait to the background); key case ignored.
 *   - unknown: the stored arguments were cut (2 KB, scrub.ts ARGS_MAX_BYTES), so neither can be ruled out.
 *   - plain: none of these, also for no arguments or arguments that are not a JSON object (nothing to read).
 */
function argsVerdict(args: unknown, repoRoot: string | null): ArgsVerdict {
  let obj: unknown = args;
  if (typeof args === "string") {
    if (args === "") return "plain";
    if (args.endsWith(CUT_MARKER)) return "unknown";
    try {
      obj = JSON.parse(args);
    } catch {
      return "plain";
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "plain";
  const o = obj as Record<string, unknown>;
  for (const k of CMD_KEYS) {
    const v = o[k];
    if (v == null || v === "") continue;
    if (Array.isArray(v) && !argvRunsText(v)) return "other";
    break;
  }
  let background = false;
  let blocking = false;
  let waits = false;
  for (const [k, v] of Object.entries(o)) {
    const key = k.toLowerCase();
    if (WORKDIR_KEYS.has(key) && typeof v === "string" && v !== "" && !folderInRepo(v, repoRoot)) return "other";
    if ((key === "run_in_background" || key === "is_background" || key === "isdaemon") && isTrue(v)) background = true;
    if (key === "blocking" && isFalse(v)) background = true;
    if (key === "blocking" && isTrue(v)) blocking = true;
    if (key === "waitmsbeforeasync" && Number(v) > 0) waits = true;
  }
  return background || (waits && !blocking) ? "background" : "plain";
}

/**
 * Whether `fullCommand` (the whole command as the session ran it) is a run of the check command of the session's
 * mission: one prepared lookup of sessions.mission_id to missions.verify_cmd (and the session's repo_root), then
 * runMatches. False when the session has no mission or the mission has no command. A command over 1 KB, one the
 * scrubber changed, or one runMatches refuses for any other reason is false here exactly as its stored row is false at
 * the gate, so ingest and the gate agree. `args` (an addition to the PLAN signature, optional): the tool call's
 * arguments; when they show the command did not run as its text in this repository (argsVerdict "other": a Codex argv
 * such as ["true", "-c", "npm test"], a working folder outside the repository), the run is not the check.
 */
export function isMissionVerify(db: Db, session_id: string, fullCommand: string | null, args?: unknown): boolean {
  if (!session_id || typeof fullCommand !== "string" || fullCommand.trim() === "") return false;
  const row = stmt(db, "SELECT m.verify_cmd AS verify_cmd, s.repo_root AS repo_root FROM sessions s JOIN missions m ON m.mission_id = s.mission_id WHERE s.session_id = ?")
    .get(session_id) as { verify_cmd: string | null; repo_root: string | null } | undefined;
  const cmd = row?.verify_cmd;
  if (typeof cmd !== "string" || cmd.trim() === "") return false;
  const root = row?.repo_root ?? null;
  if (args !== undefined && argsVerdict(args, root) === "other") return false;
  return runMatches(cachedWords(cmd), fullCommand, undefined, { repo_root: root });
}

/**
 * What evaluateGate returns: the B2 verdicts it can reach itself, plus the evidence states the stop counter turns into
 * bounces, plus unmatchable (the mission command can never be recognized in a run, `reason` says why; see the header).
 */
type GateEvidence =
  | Exclude<GateVerdict, { kind: "bounce" | "exhausted" }>
  | { kind: "fail"; command: string; tail: string | null; at: number }
  | { kind: "missing"; command: string }
  | { kind: "unconfirmed"; command: string }
  | { kind: "unmatchable"; command: string; reason: string };

/**
 * Code edits looked at for the cutoff. The newest by event id come first through ev_session_kind; the cutoff is the
 * latest time among them, so an edit ingested slightly out of order (a transcript read after a hook) still counts.
 */
const LAST_EDITS_SCANNED = 16;
/** Candidate runs read per page, newest first, and the most pages read before the verdict is "missing". */
const RUNS_PAGE = 200;
const RUNS_MAX_PAGES = 5;
/** Words of the mission command a candidate's stored text must contain (SQL instr), longest first. */
const PREFILTER_WORDS = 4;

const EDITS_WHERE = `session_id = ? AND kind = 'file_edit' AND status IN ('ok','unconfirmed') AND workstream_id = ? AND ${codeFileSql()}`;
const LAST_EDITS_SQL = `SELECT ts FROM exec_events WHERE ${EDITS_WHERE} ORDER BY event_id DESC LIMIT ${LAST_EDITS_SCANNED}`;
/** The same, leaving out the file_edit items of one tool call (call ids "<id>#<i>" in [<id>#, <id>$)). */
const EDITS_EXCEPT_CALL_SQL = `SELECT ts FROM exec_events WHERE ${EDITS_WHERE} AND (call_id IS NULL OR call_id < ? OR call_id >= ?) ORDER BY event_id DESC LIMIT ${LAST_EDITS_SCANNED}`;
/** The file_edit items of that one tool call (index ev_call). A call writes a handful of files; the cap only bounds a freak. */
const SAME_CALL_EDITS_SQL = `SELECT ts, target, file_hash_before, repo_root FROM exec_events WHERE ${EDITS_WHERE} AND call_id >= ? AND call_id < ? LIMIT 256`;

/**
 * A started row older than this is not a call in flight: its terminal row was lost (a declined permission prompt, a
 * PostToolUse that never reached align-d, a killed harness), so it is skipped instead of holding the gate at pending
 * until the next edit. Same age at which compactor.ts pruneStale gives up on an open call. Module-local: PLAN B8 names
 * no such threshold (reported for the PR 4 build).
 */
const STARTED_STALE_MS = 2 * 3_600_000;

/** File types a check run writes as a report; a new file of one of these types written by the run is its report. */
const RUN_REPORT_FILE = /\.(xml|json|lcov|info|tap|sarif|trx|junit|xunit|csv)$/i;
/** Folders that hold a run's reports and coverage, anywhere in the path (inside the repository: from its root). */
const REPORT_DIR = /(^|\/)(coverage|htmlcov|\.nyc_output|reports?|test-results|test-reports|test-output|junit|surefire-reports|failsafe-reports|playwright-report|allure-results)\//i;
/** File names that say they are a run's report: junit*.xml, *report*.json, *results*.xml, lcov.info, *.sarif, *.trx, *.tap. */
const REPORT_NAME = /(^|\/)[^/]*(junit|xunit|nunit|report|results?|coverage|lcov)[^/]*\.(xml|json|html?|info|tap|trx|sarif|csv|lcov)$|\.(lcov|sarif|trx|tap)$/i;
/** Folders of source, fixtures, snapshots and resources, from the repository root: a file there is never a report. */
const SOURCE_DIR = /(^|\/)(src|lib|app|pkg|internal|cmd|fixtures|__fixtures__|__snapshots__|testdata|test-data|resources|config|conf)\//i;
/** Build and project files: rewriting one is a code change, whoever writes it. */
const BUILD_FILE = /(^|\/)(pom|build|ivy|AndroidManifest|web|app|packages|nuget|Directory\.Build|Directory\.Packages)\.(xml|config|props|targets)$|\.(csproj|fsproj|vbproj|vcxproj|sln|props|targets|nuspec|gradle|plist|xcscheme)$/i;
/** JSON files that configure the build or the tests: rewriting one is a code change, whoever writes it. */
const CONFIG_JSON = /(^|\/)(package|package-lock|npm-shrinkwrap|composer|deno|bower|lerna|nx|turbo|project|angular|app|vercel|firebase|appsettings[^/]*|tsconfig[^/]*|jsconfig[^/]*|\.babelrc|\.eslintrc|babel\.config|jest\.config|\.mocharc|\.swcrc)\.json$/i;

/**
 * Whether a file a check run wrote itself (a file_edit item of the run's own tool call) is a report of that run, so
 * it does not move the cutoff past that run. A report is: in a report folder (coverage/, reports/, test-results/, ...),
 * or named as one (junit.xml, test-report.json, results.xml, lcov.info, *.sarif), or a new file (file_hash_before
 * 'absent', normalize.ts hashFile) of a report type (`npm test > out.json`). Never a report, whatever its name: a build
 * or config file (pom.xml, *.csproj, package.json, tsconfig.json), or a file under a source, fixture or resource folder
 * of the repository (src/, lib/, fixtures/, __snapshots__/, resources/, config/). So `mvn test | tee pom.xml`, `npm
 * test > test/fixtures/expected.json` and `check | tee src/relay.ts` are code changes after the run started.
 */
function isRunReport(target: string | null, hashBefore: string | null, repoRoot: string | null): boolean {
  if (typeof target !== "string" || target === "") return false;
  const t = target.replace(/\\/g, "/");
  if (CONFIG_JSON.test(t) || BUILD_FILE.test(t)) return false;
  const abs = absFolder(target);
  const root = typeof repoRoot === "string" && repoRoot !== "" ? absFolder(repoRoot) : null;
  let rel: string | null = null;
  if (abs === null) rel = t.replace(/^(\.\/)+/, "");
  else if (root !== null && abs.startsWith(root.endsWith("/") ? root : `${root}/`)) rel = abs.slice(root.length).replace(/^\//, "");
  if (rel !== null && SOURCE_DIR.test(rel)) return false;
  const name = rel ?? t;
  if (REPORT_DIR.test(name) || REPORT_NAME.test(name)) return true;
  return hashBefore === "absent" && RUN_REPORT_FILE.test(name);
}

/**
 * Candidate runs after the cutoff, newest first, one page at a time (keyset on ts, event_id). A row must contain each
 * prefilter word: every word runMatches compares is a piece of the stored text, so this drops only rows that cannot
 * match, and a passing run is not pushed out of the page by later unrelated commands. Uses ev_ws_ts / ev_ws_kind_ts.
 */
function runsSql(words: number): string {
  const has = Array.from({ length: words }, () => " AND instr(target, ?) > 0").join("");
  return `SELECT event_id, ts, duration_ms, status, target, call_id, args_redacted, repo_root FROM exec_events WHERE workstream_id = ? AND kind IN ('shell','git') AND ts >= ? AND status <> 'denied'${has} AND (ts < ? OR (ts = ? AND event_id < ?)) ORDER BY ts DESC, event_id DESC LIMIT ${RUNS_PAGE}`;
}

interface RunRow { event_id: number; ts: number; duration_ms: number | null; status: string; target: string | null; call_id: string | null; args_redacted: string | null; repo_root: string | null }

/** The longest distinct words of the mission command, at most PREFILTER_WORDS. */
function prefilterWords(spec: VerifySpec): string[] {
  const all = [...new Set(spec.core.flatMap((s) => s.words))].filter((w) => w !== "");
  return all.sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, PREFILTER_WORDS);
}

/** A tool response that starts by saying the command went on in the background (Antigravity, Cursor wording). */
const BACKGROUND_TEXT = /^\s*(?:Background command ID:|Command (?:is )?(?:running|started) in (?:the )?background\b)/i;

/**
 * For the PR 4 ingest wiring (hooks/handler.ts postTool, see the header): whether a shell tool's response says the
 * command was still running in the background when the tool returned, so the run has not finished and its row must be
 * stored as unconfirmed, not ok. Claude Code sets backgroundTaskId on a Bash response whenever the command runs in the
 * background (run_in_background, moved there by the person with Ctrl+B, or moved there when it outlasted its time
 * limit) and backgroundedByUser when the person moved it; in the last two cases the call's arguments show no
 * background flag. A response text (or its output, content or result field) that starts with "Background command ID:"
 * or "Command running in background" counts too. Best effort: other harnesses' wording is not known.
 */
export function shellResponseBackgrounded(response: unknown): boolean {
  if (typeof response === "string") return BACKGROUND_TEXT.test(response.slice(0, 400));
  if (!response || typeof response !== "object" || Array.isArray(response)) return false;
  const r = response as Record<string, unknown>;
  const id = r.backgroundTaskId;
  if ((typeof id === "string" && id.trim() !== "") || typeof id === "number") return true;
  if (r.backgroundedByUser === true) return true;
  for (const k of ["output", "content", "result"]) {
    const v = r[k];
    if (typeof v === "string" && BACKGROUND_TEXT.test(v.slice(0, 400))) return true;
  }
  return false;
}

/**
 * The evidence verdict for one session at a stop. The caller passes the mission's verify_cmd (this reads no mission).
 *   - none: a subagent (agent_id set), no verify_cmd, or no code edit by this session in its workstream (an edit is a
 *     file_edit with status ok or unconfirmed on a code file, codefiles.ts).
 *   - unmatchable { command, reason }: after a code edit, when no run can ever match the mission command
 *     (verifyCmdProblem's cases that no run escapes: a hidden value in its words, over 1 KB, nothing to check). See
 *     the header for what proofGate does with it.
 *   - Otherwise the runs in the same workstream by any session (shell and git rows) that started after this session's
 *     last code edit (start = ts - COALESCE(duration_ms, 0)) and match the command (runMatches, with the row's
 *     repo_root) are read newest first (by ts, then event_id), and the newest decides: status ok -> pass { event_id,
 *     at }; error -> fail { command, tail (exec_events.verify_tail), at }; unconfirmed -> unconfirmed; started (no
 *     terminal row yet) -> pending. A denied row never ran and is skipped. A started row more than STARTED_STALE_MS
 *     before `now` lost its terminal row and is skipped too, so an older run decides. With no such run -> missing.
 *   - The row's stored arguments are read too (argsVerdict): a row whose arguments show it did not run its text in
 *     this repository (a Codex argv such as ["true", "-c", "npm test"], a working folder outside the repository) is
 *     not a run of the check and is skipped; an ok row launched in the background (run_in_background, is_background,
 *     IsDaemon, Blocking false) returned before the check ran, and an ok row whose arguments were cut cannot show
 *     either, so both are unconfirmed.
 *   - Report files a run writes itself (`npm test > results.json`, `| tee report.xml`: isRunReport) are file_edit
 *     items of the same tool call (call id "<id>#<i>", same time as the run). They do not move the cutoff for that run.
 *     Any other file the run's own call writes (a source, build, config or fixture file) does.
 * exit_code is never read (D2). `command` in a verdict is the verify_cmd cleaned as ingest stores a target (scrubbed,
 * at most 1 KB), because it is shown to the model. The evidence is ordered by stored times only, so a harness clock a
 * little ahead of align-d cannot hide a run; `now` is read only to age a started row.
 */
export function evaluateGate(
  db: Db,
  s: { session_id: string; workstream_id: string; mission_id: string | null; verify_cmd: string | null; agent_id?: string | null; harness: string },
  now: number,
): GateEvidence {
  if (s.agent_id) return { kind: "none" };
  const raw = typeof s.verify_cmd === "string" ? s.verify_cmd.trim() : "";
  if (!raw) return { kind: "none" };
  const edits = stmt(db, LAST_EDITS_SQL).all(s.session_id, s.workstream_id) as { ts: number }[];
  if (!edits.length) return { kind: "none" };
  let lastEdit = edits[0].ts;
  for (const e of edits) if (e.ts > lastEdit) lastEdit = e.ts;

  const command = cleanCommand(raw);
  const never = checkCommand(raw).unmatchable;
  if (never) return { kind: "unmatchable", command, reason: never };
  const spec = specFor(cachedWords(raw), undefined);
  if (!spec) return { kind: "unmatchable", command, reason: CMD_NO_CHECK };
  const words = prefilterWords(spec);
  const sql = runsSql(words.length);
  /** The cutoff for a run that ended at the last edit's time: the latest code edit other than the run's own reports. */
  const cutoffFor = (r: RunRow): number => {
    if (r.ts > lastEdit) return lastEdit;
    const hash = typeof r.call_id === "string" ? r.call_id.lastIndexOf("#") : -1;
    if (hash < 0) return lastEdit;
    const root = (r.call_id as string).slice(0, hash);
    const range = [`${root}#`, `${root}$`];
    const others = stmt(db, EDITS_EXCEPT_CALL_SQL).all(s.session_id, s.workstream_id, ...range) as { ts: number }[];
    let cutoff = others.reduce((m, e) => (e.ts > m ? e.ts : m), Number.NEGATIVE_INFINITY);
    const same = stmt(db, SAME_CALL_EDITS_SQL).all(s.session_id, s.workstream_id, ...range) as { ts: number; target: string | null; file_hash_before: string | null; repo_root: string | null }[];
    for (const e of same) {
      if (e.ts > cutoff && !isRunReport(e.target, e.file_hash_before, e.repo_root)) cutoff = e.ts;
    }
    return cutoff;
  };

  let beforeTs = Number.MAX_SAFE_INTEGER;
  let beforeId = Number.MAX_SAFE_INTEGER;
  for (let page = 0; page < RUNS_MAX_PAGES; page++) {
    const runs = stmt(db, sql).all(s.workstream_id, lastEdit, ...words, beforeTs, beforeTs, beforeId) as unknown as RunRow[];
    for (const r of runs) {
      if (r.status === "denied") continue;
      if (r.ts - (r.duration_ms ?? 0) <= cutoffFor(r)) continue;
      if (!matchClean(spec, r.target, r.repo_root)) continue;
      const args = argsVerdict(r.args_redacted, r.repo_root);
      if (args === "other") continue;
      switch (r.status) {
        case "ok":
          if (args !== "plain") return { kind: "unconfirmed", command };
          return { kind: "pass", event_id: Number(r.event_id), at: r.ts };
        case "error": {
          const row = stmt(db, "SELECT verify_tail FROM exec_events WHERE event_id = ?").get(r.event_id) as { verify_tail: string | null } | undefined;
          return { kind: "fail", command, tail: row?.verify_tail ?? null, at: r.ts };
        }
        case "unconfirmed":
          return { kind: "unconfirmed", command };
        case "started":
          if (now - r.ts > STARTED_STALE_MS) continue;
          return { kind: "pending", command };
        default:
          continue;
      }
    }
    if (runs.length < RUNS_PAGE) break;
    const last = runs[runs.length - 1];
    beforeTs = last.ts;
    beforeId = Number(last.event_id);
  }
  return { kind: "missing", command };
}
