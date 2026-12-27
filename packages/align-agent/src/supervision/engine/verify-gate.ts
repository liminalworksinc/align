// Proof Gate (B4.5, D2, D37): before a session may stop after changing code, a run of its mission's check command must
// have started after the last code edit and passed. align-d never runs the check. It reads the evidence the session
// already left in exec_events: the judged status of each run (status 'ok', never exit_code, because Claude Code success
// rows carry exit_code NULL), the run's start time (ts - COALESCE(duration_ms, 0), as maintenance.ts folds it) and the
// stored failure tail (exec_events.verify_tail).
//
// This module holds:
//   - verifyTail: the scrubbed tail stored for a check run, last VERIFY_TAIL_LINES non-empty lines, at most
//     VERIFY_TAIL_BYTES, keeping the end.
//   - verifyWords and runMatches: D37 matching of a run against the mission command, word for word per segment.
//   - verifyCheckWords: the mission command's words without setup segments, for maskedVerify and judgeCheck `extra`.
//   - validateAgentVerify and loadRepoVerify: the D37 rules for a command an agent or the repository file chose.
//   - verifyCmdProblem: why a check command can never be recognized in a run (a value Align hides as a secret, over
//     1 KB, nothing to check), or null.
//   - verifySourceLabel and effectiveVerifySource: how status, handoff and receipts name the command's source, after
//     the person's proof is checked (a human row whose proof does not verify reads as chosen by an agent).
//   - isMissionVerify and missionVerifyInfo: whether a command a session ran is its mission's check (one prepared
//     lookup), and the mission command's check words for judgeCheck.
//   - evaluateGate: the evidence verdict for one session at a stop.
//   - shellResponseBackgrounded: whether a shell tool's response says the command went to the background.
//   - The writers built on these (B3: the only writer of missions.verify_cmd* and sessions.proof_gate_*):
//     proofGate (the stop-sequence counter, the bounce messages, the escalation and the pass path), resetGate,
//     setVerifyCmd, afterVerifyIngest (a pending run that ends after its stop), laneEvidence (D37: when a lane counts
//     as verified).
//
// proofGate turns every evidence kind into a GateVerdict (an exhaustive switch). evaluateGate's extra kind
// { kind: "unmatchable", command, reason } (a stored mission command no run can ever match, written before setVerifyCmd
// refused such commands or around it) lets the stop through with no bounce, never marks a lane verified, and opens one
// escalation with the reason per session and command.
//
// Left for the hook wiring (PR 4, hooks/handler.ts postTool): store a shell row as unconfirmed, not ok, when
// shellResponseBackgrounded(response) is true (a command moved to the background while it ran, by the person or by a
// time limit). Its arguments then show no background flag, so the gate cannot see it later.
//
// This module must not import engine/ingest.ts: ingest calls missionVerifyInfo, verifyTail and afterVerifyIngest while
// it judges and stores a run, so the clean-up ingest applies to a stored target (ingest.ts cleanTarget) is repeated here
// with the same numbers. For the pass path and the person's proofs it imports handoff.ts (markSourceVerified),
// lanes.ts (LaneRow, markVerified), mailbox.ts (steer, openEscalation), notify.ts, confirm.ts, modes.ts
// (dbProofVerifier) and mission-guard.ts (configuredGuardVerifier); for the programs that write files it reads
// mode-rules.ts (FILE_WRITERS, COPY_WRITERS) and tree-writers.ts (formatters, archives, find -delete), so the mode guard and the gate agree on them. None of them imports this module directly (lanes.ts
// takes laneEvidence's answer as a function argument instead), and nothing here runs while modules load: ingest.ts
// imports this module and db/open.ts imports ingest.ts, so every process that opens the ledger loads them.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import type { Db } from "../db/open.ts";
import { hasTable, stmt, tx } from "../db/open.ts";
import { PROOF_GATE_FLAG } from "../lock-refusal.ts";
import { scrubPrefix, truncateBytes } from "../scrub.ts";
import { redactSecrets } from "./text-checks.ts";
import { untrusted } from "../untrusted.ts";
import { resolveRepo } from "../workstream.ts";
import { ranNoTests } from "./check-words.ts";
import { knownWorkstreamId } from "./workstream-name.ts";
import { codeFileSql, isCodeFile } from "./codefiles.ts";
import { commandWords, dropRedirects, gateReadings, isVerifyCommand, maskedVerify, programWords, scanHeredocs, segments, shellWriteInfo, splitOps, stripHeredocs, stripWrappers, substitutionTexts, tokens, type GateReading } from "./commands.ts";
import { confirmationCovers, type ProofVerifier } from "./confirm.ts";
import { nestedCommandsInfo } from "./shell-unwrap.ts";
import { commandText } from "./normalize.ts";
import { markSourceVerified } from "./handoff.ts";
import { laneForPath, markVerified, type LaneRow } from "./lanes.ts";
import { openEscalation, steer } from "./mailbox.ts";
import { PROOF_GATE_IDLE_RESET_MS, PROOF_GATE_MAX_BOUNCES, VERIFY_TAIL_BYTES, VERIFY_TAIL_LINES } from "./mc-thresholds.ts";
import { configuredGuardVerifier } from "./mission-guard.ts";
import { COPY_WRITERS, FILE_WRITERS, inPlaceEdits } from "./mode-rules.ts";
import { archiveExtracts, findDeletes, fixerWrites, INFLATERS, optionWrites, PS_DELETERS, psWriterRun, psWrittenPaths, unwrapRunner } from "./tree-writers.ts";
import { dbProofVerifier } from "./modes.ts";
import { enqueueNotification } from "./notify.ts";
import { followed } from "./places.ts";
import { evaluateUiEvidence, type UiEvidenceVerdict } from "./ui-evidence.ts";
export {
  evaluateUiEvidence,
  formatPrUiCheckLine,
  formatUiEvidenceSummary,
  getLaneUiEvidence,
  listMissionUiEvidence,
  type LaneUiEvidenceRow,
  type UiEvidenceVerdict,
} from "./ui-evidence.ts";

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
  // Every secret Mission Control recognizes (redactSecrets: the scrub.ts patterns plus webhook URLs, bot tokens and
  // provider keys), as the ledger's strings are, because the tail is stored and copied into handoffs and work packets.
  const scrubbed = redactSecrets(dropOrphanKeyBody(shown));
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
 * (folderInRepo with `repoRoot`): `cd /tmp/fake && npm test` runs another folder's tests. `followed` says that the
 * line's folders were followed on disk and stay in it, whatever way they are written. A `set` counts only where it
 * surely ran before the check: in the check's own `&&` list, or in an earlier list with no `cd` before it (`cd x && set
 * -o pipefail; check | tail` runs the check without pipefail when the cd fails).
 */
function matchClean(spec: VerifySpec, text: string | null, repoRoot: string | null, followed?: () => boolean): boolean {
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
    if (s === segs.length - 1) break; // no later segment for a cd or set to apply to
    const seg = segs[s];
    if (isCd(seg.words) && seg.op === "&&" && rawHead(seg.seg) === "cd" && (folderInRepo(seg.words[1], repoRoot) || followed?.())) {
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
 * matchClean's answers for the gate's reads (runsAfter), per mission command (spec), run folder (followed or not) and
 * stored run text. matchClean reads no file and depends on nothing else, so an answer holds as long as the spec object lives. A stop
 * reads the same runs again at every bounce, and the sessions of a workstream repeat their commands; a full shell parse
 * per candidate was about a third of a read at the page cap. Bounded: at MATCH_MEMO_MAX answers in all, it starts over.
 * A null or empty folder is one key: matchClean treats both as no repository.
 */
const MATCH_MEMO = new Map<VerifySpec, Map<string, Map<string, boolean>>>();
const MATCH_MEMO_MAX = 4096;
let matchMemoSize = 0;

function matchMemo(spec: VerifySpec, text: string | null, repoRoot: string | null, followed = false): boolean {
  if (typeof text !== "string") return false;
  const root = `${followed ? "\n" : ""}${repoRoot ?? ""}`;
  const known = MATCH_MEMO.get(spec)?.get(root)?.get(text);
  if (known !== undefined) return known;
  const hit = matchClean(spec, text, repoRoot, () => followed);
  if (matchMemoSize >= MATCH_MEMO_MAX) {
    MATCH_MEMO.clear();
    matchMemoSize = 0;
  }
  let bySpec = MATCH_MEMO.get(spec);
  if (!bySpec) MATCH_MEMO.set(spec, (bySpec = new Map()));
  let byRoot = bySpec.get(root);
  if (!byRoot) bySpec.set(root, (byRoot = new Map()));
  byRoot.set(text, hit);
  matchMemoSize++;
  return hit;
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
 * given, no absolute folder is accepted), or any that `ctx.followed` found to be in it (engine/places.ts).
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
export function runMatches(verify: string[][], target: string | null, ops?: readonly (string | null)[], ctx?: { repo_root?: string | null; followed?: () => boolean }): boolean {
  const spec = specFor(verify, ops);
  if (!spec || typeof target !== "string" || target.trim() === "") return false;
  return matchClean(spec, cleanCommand(target), ctx?.repo_root ?? null, ctx?.followed);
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
 * Whether an argument vector runs the text normalize.ts stored for it. commandText (argvText) keeps the word after a
 * shell's `-c` and joins any other vector; rows stored before that kept the word after the first argument shaped like
 * `-c` or `-lc` whatever came before it, so ["true", "-c", "npm test"] and ["env", "BASH_ENV=/x", "bash", "-c", "npm
 * test"] may be stored as `npm test` while neither runs it as written. So this stays strict: the text runs as stored
 * only for a POSIX shell (by name, or from /bin or /usr/bin), then only -l, --login, --noprofile or --norc, then one
 * cluster of e, i, l, x, v ending in c (never -n, which reads the text and runs nothing), then the text, and nothing
 * after it. A vector with no such argument was stored joined, so its words are what ran.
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
  return missionVerifyInfo(db, session_id, fullCommand, args).matches;
}

/** Whether a stored run is a run of the check command `cmd` in `repo_root`, as the gate reads it; `followed` as in matchClean. */
export function runsCheckCommand(cmd: string, target: string | null, repo_root: string | null, followed = false): boolean {
  const spec = specFor(cachedWords(cmd), undefined);
  return spec !== null && matchMemo(spec, target, repo_root, followed);
}

/** Whether the session's mission has a check command, so its stops are judged (proofGate). */
export function hasCheckCommand(db: Db, session_id: string): boolean {
  return !!stmt(db, "SELECT 1 FROM sessions s JOIN missions m ON m.mission_id = s.mission_id WHERE s.session_id = ? AND m.verify_cmd IS NOT NULL").get(session_id);
}

/** The check words of each mission command text (verifyCheckWords), for judgeCheck at ingest. */
const CHECK_WORDS_CACHE = new Map<string, readonly string[][]>();

/**
 * isMissionVerify plus the mission command's check words, from the same one prepared lookup, for the ingest path (PR 4
 * task 3): `matches` is exactly isMissionVerify's answer; `checkWords` is verifyCheckWords(verify_cmd) (setup segments
 * left out, so `cd x;` is never judged as a masked check), the `extra` judgeCheck takes, or null when the session has no
 * mission command. A command that is blank, or a session that is unknown, gives { matches: false, checkWords: null }
 * without a query. `followed`: whether the folders the line names are known (engine/places.ts), so the command counts as
 * a run of the check in whichever checkout that is; the gate then judges for itself where it ran.
 */
export function missionVerifyInfo(db: Db, session_id: string, fullCommand: string | null, args?: unknown, followed?: () => boolean): { matches: boolean; checkWords: readonly string[][] | null } {
  if (!session_id || typeof fullCommand !== "string" || fullCommand.trim() === "") return { matches: false, checkWords: null };
  const row = stmt(db, "SELECT m.verify_cmd AS verify_cmd, s.repo_root AS repo_root FROM sessions s JOIN missions m ON m.mission_id = s.mission_id WHERE s.session_id = ?")
    .get(session_id) as { verify_cmd: string | null; repo_root: string | null } | undefined;
  const cmd = row?.verify_cmd;
  if (typeof cmd !== "string" || cmd.trim() === "") return { matches: false, checkWords: null };
  let checkWords = CHECK_WORDS_CACHE.get(cmd);
  if (!checkWords) {
    if (CHECK_WORDS_CACHE.size >= WORDS_CACHE_MAX) CHECK_WORDS_CACHE.clear();
    checkWords = verifyCheckWords(cmd);
    CHECK_WORDS_CACHE.set(cmd, checkWords);
  }
  const root = row?.repo_root ?? null;
  if (args !== undefined && argsVerdict(args, root) === "other") return { matches: false, checkWords };
  return { matches: runMatches(cachedWords(cmd), fullCommand, undefined, { repo_root: root, followed }), checkWords };
}

/**
 * What evaluateGate returns: the B2 verdicts it can reach itself, plus the evidence states the stop counter turns into
 * bounces, plus unmatchable (the mission command can never be recognized in a run, `reason` says why). proofGate turns it
 * into a GateVerdict; its switch over the kinds is exhaustive.
 */
export type GateEvidence =
  | Exclude<GateVerdict, { kind: "bounce" | "exhausted" }>
  | { kind: "fail"; command: string; tail: string | null; at: number }
  | { kind: "missing"; command: string }
  | { kind: "unconfirmed"; command: string; ran_no_tests?: true }
  | { kind: "unmatchable"; command: string; reason: string };

/**
 * Code edits looked at for the cutoff. The newest by event id come first through ev_session_kind; the cutoff is the
 * latest time among them, so an edit ingested slightly out of order still counts. A transcript read later can store
 * many old edits after a new one (workers/tailer.ts), so a session's edits past that time are looked up too (`later`).
 */
const LAST_EDITS_SCANNED = 16;
/** Candidate runs read per page, newest first, and the most pages read before the verdict is "missing". */
const RUNS_PAGE = 200;
const RUNS_MAX_PAGES = 5;
/** Words of the mission command a candidate's stored text must contain (SQL instr), longest first. */
const PREFILTER_WORDS = 4;

/**
 * Which code edits set the cutoff: one session's in its workstream (the stop of that session, ev_session_kind) or every
 * session's in a workstream (a lane, laneEvidence; ev_ws_kind_ts, newest by time, which is the cutoff anyway).
 */
interface EditScope {
  /** The newest code edits (ts only). */
  readonly last: string;
  /** The same, leaving out the file_edit items of one tool call (call ids "<id>#<i>" in [<id>#, <id>$)). */
  readonly exceptCall: string;
  /** Edits newer than a time, newest first; absent where `last` is newest by time already. */
  readonly later?: string;
  readonly laterExceptCall?: string;
  /** The file_edit items of that one tool call (index ev_call). A call writes a handful of files; the cap only bounds a freak. */
  readonly sameCall: string;
  /** The parameters in front of the call range, in the order the WHERE names them. */
  readonly params: readonly (string | number)[];
}

const EDIT_KIND = `kind = 'file_edit' AND status IN ('ok','unconfirmed')`;
const EDITS_WHERE = `session_id = ? AND ${EDIT_KIND} AND workstream_id = ? AND ${codeFileSql()}`;
// A lane's scope starts when the lane was made (ts >= ?): a lane name used again has the same workstream id, and the
// edits and runs of an earlier lane of that name are not this lane's evidence.
const WS_EDITS_WHERE = `workstream_id = ? AND ${EDIT_KIND} AND ${codeFileSql()} AND ts >= ?`;
const SESSION_EDITS = {
  last: `SELECT ts FROM exec_events WHERE ${EDITS_WHERE} ORDER BY event_id DESC LIMIT ${LAST_EDITS_SCANNED}`,
  exceptCall: `SELECT ts FROM exec_events WHERE ${EDITS_WHERE} AND (call_id IS NULL OR call_id < ? OR call_id >= ?) ORDER BY event_id DESC LIMIT ${LAST_EDITS_SCANNED}`,
  later: `SELECT ts FROM exec_events INDEXED BY ev_session_ts WHERE ${EDITS_WHERE} AND ts > ? ORDER BY ts DESC LIMIT 1`,
  laterExceptCall: `SELECT ts FROM exec_events INDEXED BY ev_session_ts WHERE ${EDITS_WHERE} AND (call_id IS NULL OR call_id < ? OR call_id >= ?) AND ts > ? ORDER BY ts DESC LIMIT 1`,
  sameCall: `SELECT ts, target, file_hash_before, repo_root FROM exec_events WHERE ${EDITS_WHERE} AND call_id >= ? AND call_id < ? LIMIT 256`,
} as const;
const WORKSTREAM_EDITS = {
  last: `SELECT ts FROM exec_events WHERE ${WS_EDITS_WHERE} ORDER BY ts DESC LIMIT ${LAST_EDITS_SCANNED}`,
  exceptCall: `SELECT ts FROM exec_events WHERE ${WS_EDITS_WHERE} AND (call_id IS NULL OR call_id < ? OR call_id >= ?) ORDER BY ts DESC LIMIT ${LAST_EDITS_SCANNED}`,
  sameCall: `SELECT ts, target, file_hash_before, repo_root FROM exec_events WHERE ${WS_EDITS_WHERE} AND call_id >= ? AND call_id < ? LIMIT 256`,
} as const;

const sessionEdits = (session_id: string, workstream_id: string): EditScope => ({ ...SESSION_EDITS, params: [session_id, workstream_id] });
const workstreamEdits = (workstream_id: string, since: number): EditScope => ({ ...WORKSTREAM_EDITS, params: [workstream_id, since] });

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
 * A page brings back only what the folder and text tests need, as arrays (runPage; a stop at the cap reads 1,000
 * candidates, and most fail those tests): the rest of a row is read by RUN_DETAIL_SQL once its text matched.
 */
function runsSql(words: number): string {
  const has = Array.from({ length: words }, () => " AND instr(target, ?) > 0").join("");
  // `ts <= ?` repeats the page's upper bound as a plain range term: the keyset OR alone leaves ev_ws_ts bounded only
  // below, so each later page would walk again every row the earlier pages read.
  return `SELECT event_id, ts, target, repo_root, check_dirs FROM exec_events WHERE workstream_id = ? AND kind IN ('shell','git') AND ts >= ? AND ts <= ? AND status <> 'denied'${has} AND (ts < ? OR (ts = ? AND event_id < ?)) ORDER BY ts DESC, event_id DESC LIMIT ${RUNS_PAGE}`;
}

/** The rest of a candidate run whose text matched, with its stored failure tail. */
const RUN_DETAIL_SQL = "SELECT duration_ms, status, call_id, args_redacted, error_summary, verify_tail FROM exec_events WHERE event_id = ?";
interface RunDetail { duration_ms: number | null; status: string; call_id: string | null; args_redacted: string | null; error_summary: string | null; verify_tail: string | null }

/** A page row of runsSql, in its column order. */
type RunCandidate = [event_id: number, ts: number, target: string | null, repo_root: string | null, check_dirs: string | null];

/** runsSql's statement, returning rows as arrays (the SQL is this module's own, so the cached statement is not shared). */
function runPage(db: Db, sql: string): StatementSync {
  const st = stmt(db, sql);
  st.setReturnArrays(true);
  return st;
}

/** The longest distinct words of the mission command, at most PREFILTER_WORDS. */
function prefilterWords(spec: VerifySpec): string[] {
  const all = [...new Set(spec.core.flatMap((s) => s.words))].filter((w) => w !== "");
  return all.sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, PREFILTER_WORDS);
}

/** A tool response that starts by saying the command went on in the background (Antigravity, Cursor, Gemini CLI wording). */
const BACKGROUND_TEXT = /^\s*(?:Background command ID:|Command (?:is )?(?:running|started|moved) (?:in|to) (?:the )?background\b)/i;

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
  s: { session_id: string; workstream_id: string; mission_id: string | null; verify_cmd: string | null; agent_id?: string | null; harness: string; repo_root?: string | null },
  now: number,
): GateEvidence {
  if (s.agent_id) return { kind: "none" };
  const raw = typeof s.verify_cmd === "string" ? s.verify_cmd.trim() : "";
  if (!raw) return { kind: "none" };
  const root = s.repo_root !== undefined ? s.repo_root
    : ((stmt(db, "SELECT repo_root FROM sessions WHERE session_id = ?").get(s.session_id) as { repo_root: string | null } | undefined)?.repo_root ?? null);
  return evidenceIn(db, sessionEdits(s.session_id, s.workstream_id), s.workstream_id, raw, now, {
    root: rootScope(root),
    floorAfter: (lastEdit, spec) => sessionTreeChange(db, s.session_id, s.workstream_id, lastEdit, spec),
  });
}

/**
 * The checkout a gate's runs must come from. Two checkouts with the same folder name on the same branch (separate clones
 * at /a/app and /b/app on main, or a copy of a lane folder) share a workstream id (workstream.ts), and a run in one is
 * not evidence for the other. A run row's repo_root is the folder its hook's cwd gave (no realpath) and a lane stores a
 * realpath, so a row is in the checkout when its folder, as text (case folded on darwin and win32), equals the
 * checkout's folder or its realpath, or when the row folder's own realpath does. Each distinct row folder is decided
 * once per read (memo); a realpath is read only when the text differs. Null scope (a session outside git, whose rows
 * carry no repository): no filter.
 */
interface RootScope {
  /** The checkout folder as given, and in compare form (absFolder). */
  readonly given: string;
  readonly text: string;
  /** Its realpath in compare form, read once when first needed (null: it does not exist). */
  real: string | null | undefined;
  readonly memo: Map<string, boolean>;
}

function realKey(p: string): string | null {
  try {
    return absFolder(fs.realpathSync.native(p));
  } catch {
    return null;
  }
}

function rootScope(root: string | null | undefined): RootScope | null {
  if (typeof root !== "string" || root === "") return null;
  const text = absFolder(root);
  return text === null ? null : { given: root, text, real: undefined, memo: new Map() };
}

/** Whether a run row filed under `rowRoot` is in the checkout of `scope` (see RootScope). */
function inRoot(scope: RootScope, rowRoot: string | null): boolean {
  if (typeof rowRoot !== "string" || rowRoot === "") return false;
  const known = scope.memo.get(rowRoot);
  if (known !== undefined) return known;
  const text = absFolder(rowRoot);
  let hit = text !== null && text === scope.text;
  if (!hit && text !== null) {
    if (scope.real === undefined) scope.real = realKey(scope.given);
    const rowReal = realKey(rowRoot);
    hit = (scope.real !== null && (text === scope.real || rowReal === scope.real)) || (rowReal !== null && rowReal === scope.text);
  }
  if (scope.memo.size < 64) scope.memo.set(rowRoot, hit);
  return hit;
}

/**
 * The evidence verdict for the code edits of `scope` and the runs in `workstream_id` (evaluateGate's rules). With no
 * code edit in the scope: none, unless `anyRun`, when every run that started after `since` counts (a lane with checked
 * work but no edit Align saw; `since` is when the lane was made, so an earlier lane of the same name never counts).
 */
interface EvidenceOpts {
  /** With no code edit in the scope, count every run since `since` (a lane) instead of returning none. */
  readonly anyRun?: boolean;
  /** When the scope starts (a lane's created_at). */
  readonly since?: number;
  /** A change to the files other than a code edit of the scope (laneEvidence: a tree-changing command, an outside edit). */
  readonly floor?: number | null;
  /**
   * The same, read only when a run was found after the last code edit (a stop: the session's own file-writing shell
   * commands). A later floor only takes runs away, so when nothing counts without it (missing) nothing counts with it;
   * when one does, the floor is read and, if it is later, the runs are judged again from it.
   */
  readonly floorAfter?: (lastEdit: number, spec: VerifySpec) => number | null;
  /** The checkout the runs must come from (rootScope); null: no filter. */
  readonly root?: RootScope | null;
}

function evidenceIn(db: Db, scope: EditScope, workstream_id: string, raw: string, now: number, opts: EvidenceOpts = {}): GateEvidence {
  const anyRun = opts.anyRun === true;
  const since = opts.since ?? Number.MIN_SAFE_INTEGER;
  const root = opts.root ?? null;
  const newest = newestEdit(db, scope);
  if (newest === null && !anyRun) return { kind: "none" };
  let lastEdit = newest ?? since;
  // Another change to the files than a code edit (a lane's tree-changing git command, a session's `rm src/a.ts`)
  // moves the cutoff too.
  const floor = opts.floor ?? null;
  if (floor !== null && floor > lastEdit) lastEdit = floor;

  const command = cleanCommand(raw);
  const never = checkCommand(raw).unmatchable;
  if (never) return { kind: "unmatchable", command, reason: never };
  const spec = specFor(cachedWords(raw), undefined);
  if (!spec) return { kind: "unmatchable", command, reason: CMD_NO_CHECK };
  const found = runsAfter(db, scope, workstream_id, spec, command, lastEdit, now, root);
  if (found.kind === "missing" || !opts.floorAfter) return found;
  const later = opts.floorAfter(lastEdit, spec);
  return later !== null && later > lastEdit ? runsAfter(db, scope, workstream_id, spec, command, later, now, root) : found;
}

/** The time of the newest code edit of the scope, leaving out one call's own (`except`, its id range), or null. */
function newestEdit(db: Db, scope: EditScope, except?: [string, string]): number | null {
  const args = [...scope.params, ...(except ?? [])];
  const edits = stmt(db, except ? scope.exceptCall : scope.last).all(...args) as { ts: number }[];
  if (!edits.length) return null;
  const at = edits.reduce((m, e) => Math.max(m, e.ts), Number.NEGATIVE_INFINITY);
  const later = except ? scope.laterExceptCall : scope.later;
  return (later ? (stmt(db, later).get(...args, at) as { ts: number } | undefined)?.ts : undefined) ?? at;
}

/** The newest run of `spec` in the workstream that started after `lastEdit` (the cutoff), judged; evidenceIn's search. */
function runsAfter(db: Db, scope: EditScope, workstream_id: string, spec: VerifySpec, command: string, lastEdit: number, now: number, root: RootScope | null): GateEvidence {
  const words = prefilterWords(spec);
  const sql = runsSql(words.length);
  /** The cutoff for a run that ended at the last edit's time: the latest code edit other than the run's own reports. */
  const cutoffFor = (ts: number, callId: string | null): number => {
    if (ts > lastEdit) return lastEdit;
    const hash = typeof callId === "string" ? callId.lastIndexOf("#") : -1;
    if (hash < 0) return lastEdit;
    const root = (callId as string).slice(0, hash);
    const range: [string, string] = [`${root}#`, `${root}$`];
    let cutoff = newestEdit(db, scope, range) ?? Number.NEGATIVE_INFINITY;
    const same = stmt(db, scope.sameCall).all(...scope.params, ...range) as { ts: number; target: string | null; file_hash_before: string | null; repo_root: string | null }[];
    for (const e of same) {
      if (e.ts > cutoff && !isRunReport(e.target, e.file_hash_before, e.repo_root)) cutoff = e.ts;
    }
    return cutoff;
  };

  let beforeTs = Number.MAX_SAFE_INTEGER;
  let beforeId = Number.MAX_SAFE_INTEGER;
  for (let page = 0; page < RUNS_MAX_PAGES; page++) {
    const runs = runPage(db, sql).all(workstream_id, lastEdit, beforeTs, ...words, beforeTs, beforeTs, beforeId) as unknown as RunCandidate[];
    for (const [event_id, ts, target, repo_root, check_dirs] of runs) {
      // Each test below only drops a row, so their order cannot change which row decides: the folder and text tests,
      // which need nothing more than the page brought back, go first.
      if (root !== null && !inRoot(root, repo_root)) continue;
      if (!matchMemo(spec, target, repo_root, followed(check_dirs, ""))) continue;
      const r = stmt(db, RUN_DETAIL_SQL).get(event_id) as RunDetail | undefined;
      if (!r || r.status === "denied") continue;
      if (ts - (r.duration_ms ?? 0) <= cutoffFor(ts, r.call_id)) continue;
      const args = argsVerdict(r.args_redacted, repo_root);
      if (args === "other") continue;
      switch (r.status) {
        case "ok":
          if (args !== "plain") return { kind: "unconfirmed", command };
          return { kind: "pass", event_id: Number(event_id), at: ts };
        case "error":
          return { kind: "fail", command, tail: r.verify_tail ?? null, at: ts };
        case "unconfirmed":
          return { kind: "unconfirmed", command, ...(ranNoTests(r) ? { ran_no_tests: true } : {}) };
        case "started":
          if (now - ts > STARTED_STALE_MS) continue;
          return { kind: "pending", command };
        default:
          continue;
      }
    }
    if (runs.length < RUNS_PAGE) break;
    const last = runs[runs.length - 1];
    beforeTs = last[1];
    beforeId = Number(last[0]);
  }
  return { kind: "missing", command };
}

// ---------------------------------------------------------------------------------------------------------------------
// The gate at a stop (proofGate), its counter (resetGate), the writer of the mission command (setVerifyCmd), a pending
// run that ends after its stop (afterVerifyIngest), and when a lane counts as verified (laneEvidence, D37).

/** Where a mission's check command came from (missions.verify_cmd_set_by). */
export type VerifySetBy = "human_cli" | "human_ui" | "human_remote" | "agent_mcp" | "agent_cli" | "repo_file";
const HUMAN_SET_BY: ReadonlySet<string> = new Set(["human_cli", "human_ui", "human_remote"]);
/** Sources whose command is checked by validateAgentVerify and may replace each other's, never a person's. */
const AUTO_SET_BY: ReadonlySet<string> = new Set(["agent_mcp", "agent_cli", "repo_file"]);

/**
 * sessions.proof_gate_state (this module is its only writer, B3; PR 6 reads it). NULL: nothing held since the last
 * reset (a prompt or a pass). The counter is sessions.proof_gate_retries (bounces in this stop sequence) and
 * sessions.proof_gate_at is the time of the stop that set the state (a pending run settled later by afterVerifyIngest
 * keeps its stop's time: late_fail, late_fail_u and passed_unconfirmed from a pending stop).
 *   bounced              a stop of this sequence bounced on missing or failing evidence
 *   bounced_unconfirmed  the same, and the one bounce allowed for an unconfirmed run in this sequence was used
 *   passed_unconfirmed   that bounce was used and a later unconfirmed stop was let through (the sequence ended)
 *   pending              the newest run had not ended at the stop, so the stop passed; afterVerifyIngest settles it
 *   pending_u            the same, after the unconfirmed bounce of this sequence was used
 *   late_fail            that pending run then failed: one next_turn message was queued, and the next stop bounces
 *   late_fail_u          the same, after the unconfirmed bounce of this sequence was used
 *   exhausted            PROOF_GATE_MAX_BOUNCES bounces were used: stops pass and one escalation was opened
 *   unmatchable          no run of the mission command can be recognized: stops pass, one escalation per command
 * A transient state (pending, late_fail) never erases what the sequence used: exhausted stays exhausted, and the
 * "_u" states keep the used unconfirmed bounce, so neither the escalation nor that bounce can come twice.
 * A sequence ends at a prompt or a pass (resetGate), and also when this session edits code after a stop the gate let
 * through (exhausted, passed_unconfirmed, pending, pending_u, and late_fail and late_fail_u, which a pending stop
 * becomes; proof_gate_at is that stop): OpenCode and Antigravity send no prompt event, and their next task must get its
 * own bounces. A pending stop whose run then leaves nothing to read (missing, unconfirmed) ends the sequence at once.
 */
export type ProofGateState = "bounced" | "bounced_unconfirmed" | "passed_unconfirmed" | "pending" | "pending_u" | "late_fail" | "late_fail_u"
  | "exhausted" | "unmatchable";

/** States in which the unconfirmed bounce of this stop sequence was already used. */
const USED_UNCONFIRMED: ReadonlySet<string> = new Set(["bounced_unconfirmed", "passed_unconfirmed", "pending_u", "late_fail_u"]);
/** States set by a stop the gate let through: a code edit by the session after it starts a new stop sequence. */
const LET_THROUGH: ReadonlySet<string> = new Set(["exhausted", "passed_unconfirmed", "pending", "pending_u", "late_fail", "late_fail_u"]);

/** What proofGate reads from the hook input: HookInput has both fields (a structural type, so no import of the handler). */
export interface ProofGateInput {
  readonly session_id: string;
  /** A subagent's stop: the gate is not its business (its parent's stop is gated). */
  readonly agent_id?: string | null;
}

/** What laneEvidence says about a lane's work (D37). */
export type LaneEvidence = "verified" | "checked_by_agent_command" | "unverified" | "failing";

const NONE: GateVerdict = { kind: "none" };

interface GateRow {
  session_id: string;
  harness: string;
  workstream_id: string;
  repo_root: string | null;
  mission_id: string | null;
  proof_gate_retries: number | null;
  proof_gate_state: string | null;
  proof_gate_at: number | null;
  verify_cmd: string | null;
  verify_cmd_set_by: string | null;
  verify_cmd_proof_id: string | null;
  title: string | null;
}

const GATE_ROW_SQL = `SELECT s.session_id, s.harness, s.workstream_id, s.repo_root, s.mission_id, s.proof_gate_retries, s.proof_gate_state, s.proof_gate_at,
  m.verify_cmd, m.verify_cmd_set_by, m.verify_cmd_proof_id, m.title
  FROM sessions s LEFT JOIN missions m ON m.mission_id = s.mission_id WHERE s.session_id = ?`;

function gateRow(db: Db, session_id: string): GateRow | null {
  return (stmt(db, GATE_ROW_SQL).get(session_id) as unknown as GateRow | undefined) ?? null;
}

function evidenceFor(db: Db, row: GateRow, now: number): GateEvidence {
  return evaluateGate(db, { session_id: row.session_id, workstream_id: row.workstream_id, mission_id: row.mission_id, verify_cmd: row.verify_cmd, agent_id: null, harness: row.harness, repo_root: row.repo_root }, now);
}

/** The verifier proofs are checked with when the caller passes none: align-d's (the guard's), else the ledger's home. */
function defaultVerifier(db: Db): ProofVerifier {
  return configuredGuardVerifier() ?? dbProofVerifier(db);
}

/** HH:MM in local time, as the person reads a clock. */
function clockTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * The sha256 a person's verify_cmd_set confirmation signs for a check command (cli_override { command:
 * "verify_cmd_set", target: <mission_id>, sha256 }): of the command as setVerifyCmd stores it (trimmed), so the CLI
 * that asks for the confirmation and every reader that checks it hash the same text.
 */
export function verifyCmdSha256(cmd: string): string {
  return sha256Hex(String(cmd ?? "").trim());
}

/**
 * How the gate's texts name the mission's check command (D36). A command a person chose (a human_* source with a proof
 * id) is Align's to quote: null, and the texts show it inline as PLAN PR 4 task 4 writes them. A command an agent chose
 * (agent_mcp, agent_cli) or the repository file holds (repo_file, which an agent can also write) is agent-written text
 * on its way to other sessions of the mission: the label of its source, and the texts name it only as "the mission's
 * check command (<label>)", with the command itself after the sentence, wrapped as untrusted text. This reads the
 * stored source: a human row's proof is checked where it grants something (laneEvidence, effectiveVerifySource), and
 * a row an agent wrote straight into the ledger is the same-user limit PLAN "Known limits" 1 states.
 */
function agentCmdLabel(row: Pick<GateRow, "verify_cmd_set_by" | "verify_cmd_proof_id">): string | null {
  const by = row.verify_cmd_set_by ?? "";
  if (HUMAN_SET_BY.has(by) && typeof row.verify_cmd_proof_id === "string" && row.verify_cmd_proof_id) return null;
  return verifySourceLabel(AUTO_SET_BY.has(by) ? by : "agent_cli");
}

/** The wrapped command after an agent-sourced text (agentCmdLabel), or nothing for a person's command. */
function cmdBlock(cmd: string, label: string | null): string {
  return label ? `\nCheck command (${label}): ${untrusted("verify-cmd", cmd)}` : "";
}

const counterText = (n: number): string => ` (check ${n} of ${PROOF_GATE_MAX_BOUNCES})`;

/** Text of a bounce for missing evidence (PLAN PR 4 task 4). */
function missingText(cmd: string, n: number, label: string | null = null): string {
  if (label) {
    return `Align: you changed code after the last passing run of the mission's check command (${label}). Run it and fix any failures before you stop.${counterText(n)}${cmdBlock(cmd, label)}`;
  }
  return `Align: you changed code after the last passing \`${cmd}\`. Run \`${cmd}\` and fix any failures before you stop.${counterText(n)}`;
}

/**
 * The failing-run text. The bounce passes its counter (" (check <n> of 3)"); the next_turn message for a pending run
 * that failed later (afterVerifyIngest) has none. The tail, written by the check, is wrapped as untrusted text. With no
 * stored tail the "Last lines" part is left out.
 */
function failText(cmd: string, tail: string | null, at: number, label: string | null = null, counter = ""): string {
  const lines = tail ? ` Last lines:\n${untrusted("check-output", tail)}\n` : " ";
  if (label) {
    return `Align: the mission's check command (${label}) failed at ${clockTime(at)} after your last edit.${lines}Fix it and run the check command again before you stop.${counter}${cmdBlock(cmd, label)}`;
  }
  return `Align: \`${cmd}\` failed at ${clockTime(at)} after your last edit.${lines}Fix it and run \`${cmd}\` again before you stop.${counter}`;
}

function unconfirmedText(cmd: string, n: number, label: string | null = null, ran_no_tests = false): string {
  const name = label ? `the mission's check command (${label})` : `\`${cmd}\``;
  const what = ran_no_tests ? `Align: ${name} ran no tests, so it checked nothing. Run it again so that its tests run.` : `Align could not see whether ${name} passed. Run it again so its exit status shows.`;
  return `${what}${counterText(n)}${cmdBlock(cmd, label)}`;
}

const UI_CHECK_LABEL = "chrome-devtools UI check";

/**
 * Evaluate passive DevTools UI evidence for the session's lane or mission (only when a `lane_ui_evidence` row exists).
 * Normal non-UI missions/lanes have no `lane_ui_evidence` row and return null without affecting existing Proof Gate flow.
 */
function uiEvidenceForSession(db: Db, row: GateRow): UiEvidenceVerdict | null {
  if (!hasTable(db, "lane_ui_evidence")) return null;
  if (hasTable(db, "lanes")) {
    if (row.repo_root) {
      const byPath = laneForPath(db, row.repo_root, process.platform);
      if (byPath) return evaluateUiEvidence(db, { lane_id: byPath.lane_id });
    }
    const owned = stmt(
      db,
      "SELECT lane_id FROM lanes WHERE owner_session_id = ? AND status IN ('active','verified') ORDER BY updated_at DESC LIMIT 1",
    ).get(row.session_id) as { lane_id: string } | undefined;
    if (owned?.lane_id) return evaluateUiEvidence(db, { lane_id: owned.lane_id });
  }
  if (hasTable(db, "launches")) {
    const launched = stmt(
      db,
      "SELECT lane_id FROM launches WHERE session_id = ? AND lane_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    ).get(row.session_id) as { lane_id: string } | undefined;
    if (launched?.lane_id) {
      if (hasTable(db, "lanes")) {
        const laneState = stmt(db, "SELECT status FROM lanes WHERE lane_id = ? LIMIT 1").get(launched.lane_id) as
          | { status: string }
          | undefined;
        if (!laneState || (laneState.status !== "active" && laneState.status !== "verified")) return null;
      }
      return evaluateUiEvidence(db, { lane_id: launched.lane_id });
    }
  }
  if (!row.mission_id) return null;
  if (hasTable(db, "lanes")) {
    const activeLane = stmt(
      db,
      `SELECT e.lane_id FROM lane_ui_evidence e
         JOIN lanes l ON l.lane_id = e.lane_id
         WHERE e.mission_id = ?
           AND l.status IN ('active','verified')
           AND (l.owner_session_id IS NULL OR l.owner_session_id = ?)
         ORDER BY e.observed_at DESC, e.lane_id ASC
         LIMIT 1`,
    ).get(row.mission_id, row.session_id) as { lane_id: string } | undefined;
    if (!activeLane?.lane_id) return null;
    return evaluateUiEvidence(db, { lane_id: activeLane.lane_id });
  }
  return evaluateUiEvidence(db, { mission_id: row.mission_id });
}

/** Honest one-line UI finding appended to a shell bounce or standalone UI bounce (never claims "UI verified bug-free"). */
function uiFindingNote(ui: UiEvidenceVerdict): string {
  if (ui.stale) {
    return `UI check (${ui.lane_id}) is stale: ${ui.summary}. Run a fresh post-edit chrome-devtools check with 0 console errors and 0 5xx responses.`;
  }
  return `UI check (${ui.lane_id}) observed issues: ${ui.summary}. Fix the console errors or 5xx responses and run a fresh post-edit chrome-devtools check.`;
}

function uiBounceText(ui: UiEvidenceVerdict, attempt: number): string {
  if (ui.stale) {
    return `Align: UI evidence for ${ui.lane_id} is stale (${ui.summary}). Run a fresh post-edit chrome-devtools check with 0 console errors and 0 5xx responses before you stop.${counterText(attempt)}`;
  }
  return `Align: UI check for ${ui.lane_id} observed issues (${ui.summary}). Fix the console errors or 5xx responses and run a fresh post-edit chrome-devtools check before you stop.${counterText(attempt)}`;
}

function uiExhaustedQuestion(ui: UiEvidenceVerdict): string {
  const n = PROOF_GATE_MAX_BOUNCES;
  if (ui.stale) {
    return `The session stopped ${n} times with stale UI evidence for ${ui.lane_id} (${ui.summary})`;
  }
  return `UI check for ${ui.lane_id} still observed issues after ${n} checks (${ui.summary})`;
}

/**
 * The escalation question once a stop sequence used its bounces, by what the last stop found: a failing run, no
 * finished run after the last edit (never run, or a run left started), or a run whose result Align could not see.
 */
function exhaustedQuestion(kind: "missing" | "fail" | "unconfirmed", cmd: string, uiIssue: UiEvidenceVerdict | null = null): string {
  const n = PROOF_GATE_MAX_BOUNCES;
  let base: string;
  switch (kind) {
    case "fail":
      base = `\`${cmd}\` still fails after ${n} checks`;
      break;
    case "missing":
      base = `The session stopped ${n} times without a finished run of \`${cmd}\` after its last edit`;
      break;
    case "unconfirmed":
      base = `Align could not confirm a passing run of \`${cmd}\` after ${n} checks`;
      break;
  }
  return uiIssue ? `${base}; UI check (${uiIssue.lane_id}): ${uiIssue.summary}` : base;
}

function setGateState(db: Db, session_id: string, state: ProofGateState | null, now: number): void {
  stmt(db, "UPDATE sessions SET proof_gate_state = ?, proof_gate_at = ? WHERE session_id = ?").run(state, state === null ? null : now, session_id);
}

/** Settle a pending stop's state (afterVerifyIngest), keeping proof_gate_at at that stop: work after it is new work. */
function settlePending(db: Db, session_id: string, state: ProofGateState): void {
  stmt(db, "UPDATE sessions SET proof_gate_state = ? WHERE session_id = ?").run(state, session_id);
}

/** A session's Proof Gate columns at one moment (gateMark): what a held stop's undo compares and puts back. */
export interface GateMark { retries: number; state: string | null; at: number | null }

/** The Proof Gate columns of a session now, or null when it has no row. */
export function gateMark(db: Db, session_id: string): GateMark | null {
  if (typeof session_id !== "string" || !session_id) return null;
  const r = stmt(db, "SELECT proof_gate_retries AS retries, proof_gate_state AS state, proof_gate_at AS at FROM sessions WHERE session_id = ?").get(session_id) as
    | { retries: unknown; state: unknown; at: unknown }
    | undefined;
  if (!r) return null;
  const at = r.at === null || r.at === undefined ? null : Number(r.at);
  return { retries: Number(r.retries) || 0, state: typeof r.state === "string" ? r.state : null, at: at !== null && Number.isFinite(at) ? at : null };
}

/**
 * Undo a held stop whose answer never reached the hook client (daemon.ts, the client stopped waiting): the gate columns
 * go back from what the hold wrote (`after`) to what they were before that stop (`before`), so a bounce nobody saw does
 * not use up one of the sequence's PROOF_GATE_MAX_BOUNCES or leave a bounce state that a harness with no prompt event
 * never resets. Only while the columns still read `after` (no later stop, prompt or pass changed them since). Returns
 * whether it wrote.
 */
export function undoGateHold(db: Db, session_id: string, before: GateMark, after: GateMark): boolean {
  return Number(stmt(db, `UPDATE sessions SET proof_gate_retries = ?, proof_gate_state = ?, proof_gate_at = ?
    WHERE session_id = ? AND proof_gate_retries = ? AND proof_gate_state IS ? AND proof_gate_at IS ?`)
    .run(before.retries, before.state, before.at, session_id, after.retries, after.state, after.at).changes) > 0;
}

/**
 * Reset the stop counter of a session (B4.5): a prompt starts a new stop sequence, and a pass ends one. Writes only
 * when something is set, so a prompt in a session the gate never held touches nothing.
 */
export function resetGate(db: Db, session_id: string): void {
  if (typeof session_id !== "string" || !session_id) return;
  stmt(db, `UPDATE sessions SET proof_gate_retries = 0, proof_gate_state = NULL, proof_gate_at = NULL
    WHERE session_id = ? AND (proof_gate_retries <> 0 OR proof_gate_state IS NOT NULL OR proof_gate_at IS NOT NULL)`).run(session_id);
}

/**
 * The Proof Gate at a stop (B4.5, D2). Reads the evidence (evaluateGate) and turns it into a GateVerdict:
 *   - none: no check command, a subagent's stop, no code edit since the last reset, no such session. Nothing written.
 *   - pass: the pass path (resetGate, the packet's source_verified mark, the lane, one notice; see passGate).
 *   - pending: the newest matching run has not ended. The stop passes; state 'pending' lets afterVerifyIngest settle it.
 *   - missing, fail, unconfirmed: a bounce with the exact text (PLAN PR 4 task 4) and attempt n = retries + 1, while
 *     fewer than PROOF_GATE_MAX_BOUNCES were used in this stop sequence. An unconfirmed newest run bounces at most once
 *     per sequence: the second such stop passes with no stamp (none). Once the bounces are used: exhausted, the stop
 *     passes and one escalation is opened (once per sequence), worded by what the last stop found (exhaustedQuestion:
 *     "`<cmd>` still fails after 3 checks" only for a failing run). A command an agent or the repository file chose is
 *     named, not quoted, in the bounce texts, with the command wrapped as untrusted text (agentCmdLabel, D36).
 *   - unmatchable (a stored command no run can match): the stop passes (none), the lane is never verified here, and
 *     one escalation names the reason (once per session and command).
 * Before reading, a stop sequence the gate ended by letting a stop through (exhausted, an unconfirmed stop passed, a
 * pending run) is reset when the session edited code since that stop (newSequence): harnesses with no prompt event
 * (OpenCode, Antigravity) would otherwise never get bounces again. A bounce sequence is reset too when the session was
 * resumed from a pause or latch since the last hold, or came back to code after PROOF_GATE_IDLE_RESET_MS idle (D51).
 * `verifier` checks the person's proof of the command when the pass path asks whether a lane is verified (default:
 * align-d's guard verifier, else the ledger home's). No subprocess, no network; every write is in one transaction.
 */
export function proofGate(db: Db, input: ProofGateInput, now: number, verifier?: ProofVerifier): GateVerdict {
  if (!input || typeof input.session_id !== "string" || !input.session_id || input.agent_id) return NONE;
  let row = gateRow(db, input.session_id);
  if (!row) return NONE;
  if (newSequence(db, row)) {
    resetGate(db, row.session_id);
    row = { ...row, proof_gate_retries: 0, proof_gate_state: null, proof_gate_at: null };
  }
  const ev = evidenceFor(db, row, now);
  const ui = uiEvidenceForSession(db, row);
  const uiIssue = ui !== null && ui.status !== "clean_observed" ? ui : null;
  switch (ev.kind) {
    case "none":
      if (uiIssue) return tx(db, () => holdUiStop(db, row, uiIssue, now));
      if (ui !== null && (row.proof_gate_retries || row.proof_gate_state !== null)) resetGate(db, row.session_id);
      return NONE;
    case "pass":
      if (uiIssue) return tx(db, () => holdUiStop(db, row, uiIssue, now));
      passGate(db, row, ev, now, verifier);
      return { kind: "pass", event_id: ev.event_id, at: ev.at };
    case "pending": {
      // An exhausted sequence stays exhausted (its escalation is not opened again); a used unconfirmed bounce is kept.
      const state = row.proof_gate_state;
      if (state !== "exhausted") tx(db, () => setGateState(db, row.session_id, state !== null && USED_UNCONFIRMED.has(state) ? "pending_u" : "pending", now));
      return { kind: "pending", command: ev.command };
    }
    case "unmatchable":
      tx(db, () => holdUnmatchable(db, row, ev, now));
      return NONE;
    case "missing":
    case "fail":
    case "unconfirmed":
      return tx(db, () => holdStop(db, row, ev, now, uiIssue));
    default: {
      const never: never = ev;
      return never;
    }
  }
}

/** A code edit by this session in its workstream after this time (the session's own edits, ev_session_kind). */
const EDIT_AFTER_SQL = `SELECT 1 FROM exec_events WHERE ${EDITS_WHERE} AND ts > ? LIMIT 1`;

/** States a bounce leaves (holdStop): the session was told to run the check, in the same turn or, if dropped, never. */
const BOUNCED: ReadonlySet<string> = new Set(["bounced", "bounced_unconfirmed"]);
/** The first code edit by this session in its workstream after a time (EDITS_WHERE). */
const FIRST_EDIT_AFTER_SQL = `SELECT ts FROM exec_events WHERE ${EDITS_WHERE} AND ts > ? ORDER BY ts LIMIT 1`;
/** A resume of this session (a pause or latch lifted, mailbox.ts control) after a time. */
const RESUMED_AFTER_SQL = "SELECT 1 FROM latches WHERE session_id = ? AND paused = 0 AND updated_at > ? LIMIT 1";
/**
 * The session's tool activity between two times. A model step, a steer, a turn's end or provider error (target `turn`)
 * and a handoff Align delivered are not tool calls; a tool call stored as a control row (Claude Code's BashOutput,
 * TaskOutput and Monitor polls, normalize.ts) is (F1-16).
 */
const ACTIVITY_SQL = `SELECT ts, duration_ms, status FROM exec_events WHERE session_id = ? AND ts > ? AND ts < ?
  AND (kind IN ('file_edit','file_read','shell','mcp','git','search','subagent_spawn')
    OR (kind = 'control' AND tool_name IS NOT NULL AND tool_name <> 'handoff' AND COALESCE(target, '') <> 'turn'))
  ORDER BY ts LIMIT ?`;
/** Rows ACTIVITY_SQL reads per page, and pages before idleBefore gives up (no reset: the count is kept). */
const ACTIVITY_PAGE = 500, ACTIVITY_PAGES_MAX = 20;

/**
 * Whether the session sat with no tool activity for PROOF_GATE_IDLE_RESET_MS or more between `from` (the last hold)
 * and `to` (its next code edit). A stored row's ts is the end of the call when ingest folded a hook's started row into
 * its terminal row (maintenance.ts copyStartFields: duration_ms = end - start), and its start for an OTLP span, so each
 * call counts as busy from ts - duration_ms to ts + duration_ms; a started row with no terminal yet is a call still
 * running, busy to `to` (F1-16). The busy spans are swept in order of their start, so a long call that ended after a
 * short one still covers the time before it.
 */
function idleBefore(db: Db, session_id: string, from: number, to: number): boolean {
  const spans: [number, number][] = [];
  let after = from;
  let complete = false;
  for (let page = 0; page < ACTIVITY_PAGES_MAX; page++) {
    const rows = stmt(db, ACTIVITY_SQL).all(session_id, after, to, ACTIVITY_PAGE) as { ts: number; duration_ms: number | null; status: string | null }[];
    for (const r of rows) {
      const ts = Number(r.ts);
      const d = Math.max(0, Number(r.duration_ms) || 0);
      spans.push([ts - d, r.status === "started" && r.duration_ms === null ? to : ts + d]);
    }
    if (rows.length < ACTIVITY_PAGE) {
      complete = true;
      break;
    }
    after = Number(rows[rows.length - 1].ts);
  }
  if (!complete) return false;
  spans.sort((a, b) => a[0] - b[0]);
  let lastEnd = from;
  for (const [start, end] of spans) {
    if (start - lastEnd >= PROOF_GATE_IDLE_RESET_MS) return true;
    lastEnd = Math.max(lastEnd, end);
  }
  return to - lastEnd >= PROOF_GATE_IDLE_RESET_MS;
}

/**
 * Whether this stop starts a new stop sequence although no prompt reset the counter. (1) The last stop was one the gate
 * let through (LET_THROUGH, at proof_gate_at) and the session has edited code since. A harness with no prompt event
 * (OpenCode, Antigravity) only gets here with new work after the stop ended its turn. A pending stop ended its turn too,
 * so its late_fail states count from that stop, whenever the run's failure arrived. (2) The last stop was bounced (D51)
 * and since that hold the session was resumed from a pause or a latch, or its next code edit came after
 * PROOF_GATE_IDLE_RESET_MS with no tool activity: a bounce the hook client dropped (a pause or latch in the wait, a
 * failed OpenCode prompt) would otherwise carry into the next task. Edits made promptly to answer a bounce never reset
 * the counter.
 */
function newSequence(db: Db, row: GateRow): boolean {
  const state = row.proof_gate_state;
  if (state === null) return false;
  const at = Number(row.proof_gate_at);
  if (!Number.isFinite(at)) return false;
  if (LET_THROUGH.has(state)) return !!stmt(db, EDIT_AFTER_SQL).get(row.session_id, row.workstream_id, at);
  if (!BOUNCED.has(state)) return false;
  if (stmt(db, RESUMED_AFTER_SQL).get(row.session_id, at)) return true;
  const edit = stmt(db, FIRST_EDIT_AFTER_SQL).get(row.session_id, row.workstream_id, at) as { ts: number } | undefined;
  return edit !== undefined && idleBefore(db, row.session_id, at, Number(edit.ts));
}

/** Bounce or exhaust on stale/failing passive UI evidence for a DevTools lane (proofGate). */
function holdUiStop(db: Db, row: GateRow, ui: UiEvidenceVerdict, now: number): GateVerdict {
  const retries = Math.max(0, Number(row.proof_gate_retries) || 0);
  const state = row.proof_gate_state;
  if (retries >= PROOF_GATE_MAX_BOUNCES) {
    if (state !== "exhausted") {
      openEscalation(db, {
        session_id: row.session_id, harness: row.harness, workstream_id: row.workstream_id, kind: "clarification",
        question: uiExhaustedQuestion(ui),
      }, now);
      setGateState(db, row.session_id, "exhausted", now);
    }
    return { kind: "exhausted", command: UI_CHECK_LABEL };
  }
  const usedUnconfirmed = state !== null && USED_UNCONFIRMED.has(state);
  const attempt = Math.min(retries + 1, PROOF_GATE_MAX_BOUNCES) as 1 | 2 | 3;
  const text = uiBounceText(ui, attempt);
  const next: ProofGateState = usedUnconfirmed ? "bounced_unconfirmed" : "bounced";
  stmt(db, "UPDATE sessions SET proof_gate_retries = ?, proof_gate_state = ?, proof_gate_at = ? WHERE session_id = ?").run(attempt, next, now, row.session_id);
  return { kind: "bounce", text, attempt };
}

/** Bounce, pass an unconfirmed stop already bounced once, or give up after the last bounce (proofGate). */
function holdStop(
  db: Db,
  row: GateRow,
  ev: Extract<GateEvidence, { kind: "missing" | "fail" | "unconfirmed" }>,
  now: number,
  uiIssue: UiEvidenceVerdict | null = null,
): GateVerdict {
  const retries = Math.max(0, Number(row.proof_gate_retries) || 0);
  const state = row.proof_gate_state;
  if (retries >= PROOF_GATE_MAX_BOUNCES) {
    if (state !== "exhausted") {
      openEscalation(db, {
        session_id: row.session_id, harness: row.harness, workstream_id: row.workstream_id, kind: "clarification",
        question: exhaustedQuestion(ev.kind, ev.command, uiIssue),
      }, now);
      setGateState(db, row.session_id, "exhausted", now);
    }
    return { kind: "exhausted", command: ev.command };
  }
  const usedUnconfirmed = state !== null && USED_UNCONFIRMED.has(state);
  if (ev.kind === "unconfirmed" && usedUnconfirmed) {
    if (uiIssue) return holdUiStop(db, row, uiIssue, now);
    // Let through: the sequence ends here, so new work after this stop gets its own bounces (newSequence).
    if (state !== "passed_unconfirmed") setGateState(db, row.session_id, "passed_unconfirmed", now);
    return NONE;
  }
  const attempt = Math.min(retries + 1, PROOF_GATE_MAX_BOUNCES) as 1 | 2 | 3;
  const label = agentCmdLabel(row);
  const baseText =
    ev.kind === "missing" ? missingText(ev.command, attempt, label)
      : ev.kind === "fail" ? failText(ev.command, ev.tail, ev.at, label, counterText(attempt))
        : unconfirmedText(ev.command, attempt, label, ev.ran_no_tests);
  const text = uiIssue ? `${baseText}\n${uiFindingNote(uiIssue)}` : baseText;
  const next: ProofGateState = ev.kind === "unconfirmed" || usedUnconfirmed ? "bounced_unconfirmed" : "bounced";
  stmt(db, "UPDATE sessions SET proof_gate_retries = ?, proof_gate_state = ?, proof_gate_at = ? WHERE session_id = ?").run(attempt, next, now, row.session_id);
  return { kind: "bounce", text, attempt };
}

/** One escalation per session and command for a mission command no run can match (deterministic id, never reopened). */
function holdUnmatchable(db: Db, row: GateRow, ev: Extract<GateEvidence, { kind: "unmatchable" }>, now: number): void {
  const id = `esc_vg_${sha256Hex(`${row.session_id}\u0000${ev.command}`).slice(0, 16)}`;
  if (!stmt(db, "SELECT 1 FROM escalations WHERE escalation_id = ?").get(id)) {
    openEscalation(db, {
      id, session_id: row.session_id, harness: row.harness, workstream_id: row.workstream_id, kind: "clarification",
      question: `Align cannot recognize a run of \`${ev.command}\`, so this session's stops are not checked. ${ev.reason}`,
    }, now);
  }
  if (row.proof_gate_state !== "unmatchable") setGateState(db, row.session_id, "unmatchable", now);
}

/**
 * The pass path (proofGate and afterVerifyIngest): resetGate; the mission packet's source_verified mark
 * (handoff.ts markSourceVerified); each active lane of this workstream to 'verified' when laneEvidence says so
 * (lanes.ts markVerified, D37); and exactly one queued low attention notice per passing run (dedupe key
 * verify:<mission_id>:<event_id>, looked up first, so a second stop on the same run queues none). One transaction.
 */
function passGate(db: Db, row: GateRow, ev: { event_id: number; at: number }, now: number, verifier: ProofVerifier | undefined): void {
  tx(db, () => {
    resetGate(db, row.session_id);
    const shown = cleanCommand(typeof row.verify_cmd === "string" ? row.verify_cmd.trim() : "");
    if (row.mission_id) markSourceVerified(db, row.mission_id, { command: shown, at: ev.at, event_id: ev.event_id });
    let v: ProofVerifier | undefined = verifier;
    markVerified(db, row.workstream_id, now, (lane) => laneEvidence(db, lane, (v ??= defaultVerifier(db)), { now }));
    if (!row.mission_id) return;
    const dedupe_key = `verify:${row.mission_id}:${ev.event_id}`;
    if (stmt(db, "SELECT 1 FROM notifications WHERE dedupe_key = ? LIMIT 1").get(dedupe_key)) return;
    enqueueNotification(db, {
      source_type: "attention", severity: "low", dedupe_key, mission_id: row.mission_id,
      title: `${row.title || "Mission"}: checks pass`,
      body: `\`${shown}\` passed at ${clockTime(ev.at)} after the latest edits.`,
    }, now);
  });
}

/** Pending stops in a workstream (sessions_by_ws, then the state column). */
const PENDING_SQL = "SELECT session_id, proof_gate_state FROM sessions WHERE workstream_id = ? AND proof_gate_state IN ('pending', 'pending_u')";

/**
 * After ingest stored a terminal shell or git row (B4.4, called inside the ingest transaction): settle each stop in
 * that row's workstream that passed while its check run was still going (state 'pending'). The gate's evidence is read
 * again for that session:
 *   - pass: the pass path, as at a stop.
 *   - fail: one next_turn message with the failing text (no counter: it is not a bounce), queued with force so the
 *     steering round limit cannot drop it, and state 'late_fail' (proof_gate_at stays the pending stop's: the turn
 *     ended there, so a code edit after it starts a new stop sequence, newSequence). Delivery: a next_turn message reaches the session
 *     at its next prompt when Align steers it. In observe mode, and in mission mode without --steering, the offer path
 *     shows only agent peer rows (mailbox_messages.origin), so the message may never be shown; the failure still
 *     reaches the session because its next stop reads the same failing run and bounces (late_fail does not hold a
 *     bounce back).
 *   - still pending: nothing.
 *   - anything else (missing, unconfirmed, no command any more, unmatchable): the stop sequence ended at the pending
 *     stop, so the counter is reset (resetGate) and the next stop decides with its own bounces; a sequence that used
 *     its unconfirmed bounce becomes passed_unconfirmed instead, at the pending stop's time.
 * One indexed read when no stop is pending in the workstream; no subprocess, no network. A row of another kind or a
 * started or denied row does nothing.
 */
export function afterVerifyIngest(
  db: Db,
  e: { session_id: string; workstream_id: string; event_id: number; kind: string; status: string; ts: number },
  now: number = Date.now(),
  verifier?: ProofVerifier,
): void {
  if (!e || (e.kind !== "shell" && e.kind !== "git")) return;
  if (e.status !== "ok" && e.status !== "error" && e.status !== "unconfirmed") return;
  if (typeof e.workstream_id !== "string" || !e.workstream_id) return;
  const pending = stmt(db, PENDING_SQL).all(e.workstream_id) as { session_id: string; proof_gate_state: string }[];
  for (const p of pending) {
    const row = gateRow(db, p.session_id);
    if (!row) continue;
    // The unconfirmed bounce this sequence used stays used whatever the run turns out to be.
    const used = p.proof_gate_state === "pending_u";
    const ev = evidenceFor(db, row, now);
    switch (ev.kind) {
      case "pending":
        break;
      case "pass": {
        const ui = uiEvidenceForSession(db, row);
        if (ui && ui.status !== "clean_observed") {
          tx(db, () => {
            steer(db, { target: { session_id: row.session_id }, mode: "next_turn", message: `Align: ${uiFindingNote(ui)}`, force: true }, now);
            settlePending(db, row.session_id, used ? "late_fail_u" : "late_fail");
          });
          break;
        }
        passGate(db, row, ev, now, verifier);
        break;
      }
      case "fail":
        tx(db, () => {
          steer(db, { target: { session_id: row.session_id }, mode: "next_turn", message: failText(ev.command, ev.tail, ev.at, agentCmdLabel(row)), force: true }, now);
          settlePending(db, row.session_id, used ? "late_fail_u" : "late_fail");
        });
        break;
      case "none":
      case "missing":
      case "unconfirmed":
      case "unmatchable":
        if (used) settlePending(db, row.session_id, "passed_unconfirmed");
        else resetGate(db, row.session_id);
        break;
      default: {
        const never: never = ev;
        void never;
      }
    }
  }
}

/**
 * The source of a mission's check command once the person's proof is checked (D3, D37), for verifySourceLabel and
 * laneEvidence: a human_* source only when verify_cmd_proof_id is a verify_cmd_set confirmation (cli_override) for this
 * mission and the sha256 of this command (verifyCmdSha256) that `verifier` accepts; a human row whose proof does not
 * verify (forged, copied from another mission or command, revoked) reads as "agent_cli" ("chosen by an agent"), and so
 * does a command with no known source. agent_mcp, agent_cli and repo_file are returned as stored. Null with no command.
 */
export function effectiveVerifySource(
  db: Db,
  m: { mission_id: string; verify_cmd: string | null; verify_cmd_set_by: string | null; verify_cmd_proof_id: string | null },
  verifier: ProofVerifier,
): VerifySetBy | null {
  if (!m || typeof m.verify_cmd !== "string" || !m.verify_cmd.trim()) return null;
  const by = m.verify_cmd_set_by ?? "";
  if (AUTO_SET_BY.has(by)) return by as VerifySetBy;
  if (HUMAN_SET_BY.has(by) && personChoseCommand(db, verifier, m.mission_id, m.verify_cmd, m.verify_cmd_proof_id)) return by as VerifySetBy;
  return "agent_cli";
}

function personChoseCommand(db: Db, verifier: ProofVerifier, mission_id: string, cmd: string, proof_id: string | null): boolean {
  if (typeof proof_id !== "string" || !proof_id) return false;
  const sha = verifyCmdSha256(cmd);
  return confirmationCovers(db, verifier, proof_id, "cli_override", (w) => {
    const o = (w ?? {}) as { command?: unknown; target?: unknown; sha256?: unknown };
    return o.command === "verify_cmd_set" && o.target === mission_id && o.sha256 === sha;
  });
}

/**
 * Whether a lane's work is verified (D37; `align lane land` refuses unless it is, PR 4 task 6). The evidence is the
 * gate's, over the lane's workstream (ledgerWorkstreamId of its worktree and branch, as ingest names the sessions working
 * there) since the lane was made (created_at; a lane name used again has the same workstream id, and an earlier lane's
 * edits and runs are not this one's): every session's code edits there set the cutoff, and the newest run of the
 * mission command after it decides (a lane with no edit Align saw counts every run since it was made). A failing
 * newest run is 'failing'; no passing run is
 * 'unverified'. A passing run is 'verified' only when:
 *   - the mission's command was set by a person and its verify_cmd_proof_id verifies (effectiveVerifySource), or
 *   - it came from the repository file and equals `opts.base_verify`, the command .align/verify.json holds on the
 *     lane's base branch (`git show <base>:.align/verify.json`, read by the CLI) once it passes validateAgentVerify.
 *     loadRepoVerify reads the working tree, which the lane's own agent can change, so it never decides this. Hooks
 *     run no git (D2), so in the hook path a repo_file lane does not reach 'verified'; the CLI checks again at land.
 * Otherwise a passing run is at most 'checked_by_agent_command'.
 */
export function laneEvidence(db: Db, lane: LaneRow, verifier: ProofVerifier, opts: { now: number; base_verify?: string | null }): LaneEvidence {
  return laneEvidenceDetail(db, lane, verifier, opts).evidence;
}

/**
 * git subcommands that change the files of the checkout they run in (or its branch's commits under it): a lane's
 * check that passed before one of these says nothing about the tree after it. `git commit` and `git add` only record
 * what is there and are left out; checkout, switch and stash count whatever their arguments (a re-run is the cost).
 */
const TREE_CHANGING_GIT: ReadonlySet<string> = new Set([
  "rebase", "merge", "pull", "reset", "cherry-pick", "revert", "am", "apply", "stash", "checkout", "restore", "switch", "rm", "mv", "clean",
]);
/**
 * Programs that write files a shell command names, past what the ingest path already records as code edits (normalize.ts
 * gives redirections, tee and sed -i their own file_edit rows): the mission guard's file writers (mode-rules.ts
 * FILE_WRITERS: copying, moving, linking, deleting, touching, truncating, patching, syncing, unzipping) less the ones
 * that change no tracked content (mkdir makes an empty folder, chown and chgrp change owners git does not record), and
 * the in-place editors and archive, formatter and fixer runs shellWritesTree reads from the arguments (tree-writers.ts,
 * which the mode guard reads too).
 */
const TREE_WRITING_PROGRAMS: ReadonlySet<string> = new Set([...FILE_WRITERS].filter((p) => p !== "mkdir" && p !== "chown" && p !== "chgrp").concat([...INFLATERS]));
/** How many of a lane's newest git and shell rows lastTreeChange reads (and of a session's shell rows, sessionTreeChange). */
const TREE_CHANGES_SCANNED = 200;
/**
 * The stored tool arguments of a row whose target ingest cut (newestTreeChange reads the whole command from them,
 * F1-71); null for every other row, so the scan reads no more than before.
 */
const CUT_ARGS = `CASE WHEN substr(target, -${CUT_MARKER.length}) = '${CUT_MARKER}' OR length(CAST(target AS BLOB)) > ${TARGET_MAX_BYTES} THEN args_redacted END AS args_redacted`;
const TREE_CHANGE_SQL = `SELECT ts, kind, target, repo_root, ${CUT_ARGS} FROM exec_events WHERE workstream_id = ? AND kind IN ('git','shell') AND status IN ('ok','error','unconfirmed')
  AND ts >= ? ORDER BY ts DESC LIMIT ${TREE_CHANGES_SCANNED}`;
/**
 * One session's git and shell rows after its last code edit in its workstream, newest first (index ev_session_ts:
 * `+kind` keeps the planner on the time range, so only the rows after the edit are read).
 */
const SESSION_TREE_SQL = `SELECT ts, kind, target, repo_root, ${CUT_ARGS} FROM exec_events WHERE session_id = ? AND ts > ? AND +kind IN ('git','shell') AND workstream_id = ?
  AND status IN ('ok','error','unconfirmed') ORDER BY ts DESC LIMIT ${TREE_CHANGES_SCANNED}`;

/** git options before the subcommand that take the next word as their value. */
const GIT_GLOBAL_VALUES: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);

/** One git command's subcommand and the words after it, from its words (program first), or null when it is no git run. */
function gitCallOf(words: readonly string[]): { sub: string; rest: string[] } | null {
  if (!words.length || !/^(git|hub)(\.exe)?$/i.test(words[0].slice(Math.max(words[0].lastIndexOf("/"), words[0].lastIndexOf("\\")) + 1))) return null;
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += GIT_GLOBAL_VALUES.has(words[i]) ? 2 : 1;
  return i < words.length ? { sub: words[i], rest: words.slice(i + 1) } : null;
}

/**
 * Each git command of a command line: its subcommand and the words after it. Read as shellWritesTree reads a line
 * (R2-39): gateReadings and programWords (comments, continuations, quotes inside a word such as `g''it`, reserved words
 * before a command such as `if true; then git stash pop; fi` or `{ git stash pop; }`, a redirection before the
 * program), runners and wrappers (`env GIT_PAGER=cat git`, `xargs git apply`), the text a shell, eval, trap or source
 * runs (`bash -c 'git stash pop'`; nestedCommands), and command substitutions (`echo "$(git stash pop)"`). The plain
 * split of the line by tokens is kept as one more reading (fail closed). `truncated`: a nested text or a substitution
 * was past Align's caps and not read, so the caller counts the line as a change.
 */
function gitCalls(cmd: string): { calls: { sub: string; rest: string[] }[]; truncated: boolean } {
  const calls: { sub: string; rest: string[] }[] = [];
  let truncated = false;
  const readText = (text: string, nested: boolean): void => {
    for (const reading of proofReadings(text)) {
      for (const seg of reading.segs) {
        const run = unwrapRunner(programWords(reading.words(seg)));
        const call = run ? gitCallOf([run.prog, ...run.args]) : null;
        if (call) calls.push(call);
        if (nested) continue;
        const inner = nestedCommandsInfo(seg);
        if (inner.truncated) truncated = true;
        for (const t of inner.texts) readText(t, true);
      }
    }
  };
  readText(cmd, false);
  // The whole line's nested texts too: a shell fed its commands on stdin (`bash <<'EOF'` then `git stash pop`, `echo
  // 'git stash pop' | sh`, `'git stash pop' | iex`) has them in a heredoc body or a pipe, which no single segment holds
  // (F1-42).
  const whole = nestedCommandsInfo(cmd);
  if (whole.truncated) truncated = true;
  for (const t of whole.texts) readText(t, true);
  const subs = substitutionTexts(cmd, { quotedBodies: false });
  if (subs.truncated) truncated = true;
  for (const t of subs.texts) readText(t, true);
  // The reading this gate made before: segments split by tokens, wrappers dropped. The bodies of the heredocs Align
  // placed are taken out first, as gitSubcommands takes them out (a `$(git stash pop)` in a commit message fed on stdin
  // is data, R3-22); the lines of one it could not place stay.
  for (const seg of segments(stripHeredocs(cmd, true))) {
    const call = gitCallOf(stripWrappers(tokens(seg)));
    if (call) calls.push(call);
  }
  return { calls, truncated };
}

/**
 * For a session's stop: a `git checkout` or `git switch` that only moves to another branch (or makes one), with no
 * path: `git switch feature`, `git checkout main`, `git checkout -b next [start]`, `git checkout -B next` with no start
 * point. A checkout of a path (`git checkout -- src/a.ts`, `git checkout HEAD src/a.ts`, one word that names a file of
 * the checkout or looks like one), a patch, merge or forced one, or one that discards changes is not. Neither is a
 * force-create given a start point (`git checkout -B relay HEAD~1`, `git switch -C relay <rev>`): when it names the
 * branch checked out, it moves that branch and its files under the same workstream, and a check that passed before it
 * says nothing about the files after it (R2-39). For the same reason a move that stays in, or comes back to, the
 * session's workstream is not plain (R3-62): a detach (`--detach`, `git switch -d`, or a checkout of a revision word:
 * `HEAD~1`, `relay@{1}`, `@{-1}`, `@`, a commit id, `HEAD`), and any checkout or switch that names the session's own
 * branch `own` (`git checkout relay`, `git checkout -B relay`, `git switch -C relay`) or the previous branch (`-`).
 * Without that, a detach to an older commit, `-B relay`, a passing check, a detach back and `-B relay` (or `git branch
 * -f relay` between detaches, then `git checkout relay`) leaves an edit no check ran on. The cost is a re-run after a
 * session that passed its check goes to another branch and comes back. A branch switch to another branch after a
 * passing check does not bounce a stop.
 */
function plainBranchSwitch(sub: string, rest: readonly string[], repo_root: string | null, own: string | null = null): boolean {
  if (sub !== "checkout" && sub !== "switch") return false;
  if (rest.some((a) => a === "--" || a === "-" || a.startsWith("--pathspec") || /^--(patch|force|merge|ours|theirs|discard-changes|overlay|no-overlay|conflict|detach)(=|$)/.test(a)
    || (/^-[a-zA-Z]+$/.test(a) && /[pfm]/.test(a))
    // `git switch -d` (alone or in a cluster such as `-qd`; not the value of `-c`/`-C`, as in `-Cd`).
    || (sub === "switch" && /^-[a-zA-Z]+$/.test(a) && !/^-[cC]/.test(a) && a.includes("d")))) return false;
  const values = sub === "checkout" ? ["-b", "-B", "--orphan"] : ["-c", "-C", "--create", "--force-create", "--orphan"];
  const forcing = sub === "checkout" ? ["-B"] : ["-C", "--force-create"];
  const words: string[] = [];
  let creating = false;
  let forced = false;
  // The branch a create names (`-b next`, `-B relay`, `-Brelay`, `--force-create=relay`).
  let created: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (values.includes(a)) {
      creating = true;
      if (forcing.includes(a)) forced = true;
      created = rest[i + 1];
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      const eq = /^--(create|force-create|orphan)=(.*)$/.exec(a);
      const attached = /^-[bBcC](.+)$/.exec(a);
      if (eq || attached) {
        creating = true;
        created = eq ? eq[2] : attached![1];
      }
      if (/^--force-create=/.test(a) || (sub === "checkout" ? /^-B./ : /^-C./).test(a)) forced = true;
      continue;
    }
    words.push(a);
  }
  // A force-create with a start point (the word left after the branch name) may reset the branch checked out.
  if (forced && words.length) return false;
  // The session's own branch, made, reset or checked out: the workstream's files may not be the ones its check ran on.
  if (own !== null && (created === own || (!creating && words.length === 1 && words[0] === own))) return false;
  if (sub === "switch" || creating) return words.length <= 1;
  if (words.length !== 1) return words.length === 0;
  const w = words[0];
  // A revision word detaches HEAD at that commit: `HEAD~1`, `main^`, `relay@{1}`, `@{-1}`, `@`, a commit id, or one of
  // git's own HEAD names.
  if (/[~^]|@\{|^@$/.test(w) || /^[0-9a-f]{7,40}$/i.test(w) || /^(HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD)$/.test(w)) return false;
  // A path: `.`, a glob, a name with a file extension, or a name that is there in the checkout.
  if (w === "." || /[*?[]/.test(w) || /\.[A-Za-z0-9]+$/.test(w) || !repo_root) return false;
  try {
    return !fs.existsSync(path.resolve(repo_root, w));
  } catch {
    return false;
  }
}

/**
 * Whether a command line runs a git command in TREE_CHANGING_GIT (stash and stash pop, apply, checkout or restore of
 * paths, cherry-pick, merge, pull, reset, ...). `stop`: for a session's stop, a plain branch switch is not a change;
 * its `branch` is the session's own branch (workstreamBranch), which a plain switch does not name (plainBranchSwitch).
 */
function gitChangesTree(cmd: string, repo_root: string | null, stop: { branch: string | null } | null): boolean {
  const read = gitCalls(cmd);
  if (read.truncated) return true;
  return read.calls.some(({ sub, rest }) => {
    if (!TREE_CHANGING_GIT.has(sub)) return false;
    if (sub === "stash" && (rest[0] === "list" || rest[0] === "show")) return false;
    return !(stop !== null && plainBranchSwitch(sub, rest, repo_root, stop.branch));
  });
}


/**
 * Folders of build output, installed dependencies and caches (any letter case). Deleting in one never changes the code
 * a check reads, so `rm -rf dist` or `rm -f coverage/lcov.info` after a passing run is not a change. Writing a file into
 * one still is (a test may load what is there).
 */
const OUTPUT_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "coverage", ".cache", ".nyc_output", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo"]);
/** Programs that only delete the paths they name. */
const DELETERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred"]);
/** Programs whose named paths are what they read, not what they write: the files they change cannot be told from them. */
const PATHS_READ: ReadonlySet<string> = new Set(["patch", "unzip"]);

/**
 * The path `p` relative to the checkout `repoRoot`, in `/` form with any leading `./` dropped, when it can be judged:
 * null for a path outside the checkout (an absolute one; nothing there is the checkout's), undefined when it cannot be
 * judged (a variable, a brace list, `~`, a leading `-`, a `..` part, an absolute path with no root known). A relative
 * path is taken from the checkout's root: a `cd` before it is not followed.
 */
function treePath(p: string, repoRoot: string | null): string | null | undefined {
  if (typeof p !== "string" || p === "" || /[\u0000-\u001f\u007f$`{}]/.test(p)) return undefined;
  const abs = absFolder(p);
  if (abs !== null) {
    const root = typeof repoRoot === "string" && repoRoot !== "" ? absFolder(repoRoot) : null;
    if (root === null) return undefined;
    if (!folderInRepo(p, repoRoot)) return null;
    return abs.slice(root.length).replace(/^\/+/, "");
  }
  if (/^[~-]/.test(p)) return undefined;
  const parts = p.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (parts.includes("..")) return undefined;
  return parts.join("/");
}

/**
 * Whether a write by `prog` to the checkout-relative path `rel` (treePath) leaves the code as it was: a file that is not
 * code by name (codefiles.ts isCodeFile, the rule code edits are judged by: notes, docs, logs, memory files), or for a
 * deleter, a path inside an output folder (OUTPUT_DIRS, not below a source folder). A glob counts only when the rule
 * holds for every name it can match: the name pattern ends in a non-code type (`*.log`), or the output folder comes
 * before the first glob character (`dist/*`). The checkout's root itself (`.`) is never harmless.
 */
function harmlessWrite(prog: string, rel: string): boolean {
  if (rel === "") return false;
  if (!isCodeFile(rel)) return true;
  if (!DELETERS.has(prog)) return false;
  const parts = rel.split("/");
  const at = parts.findIndex((s) => OUTPUT_DIRS.has(s.toLowerCase()));
  if (at < 0) return false;
  const before = parts.slice(0, at);
  if (before.some((s) => /[*?[\]]/.test(s))) return false;
  return !SOURCE_DIR.test(`${before.join("/")}/`);
}

/**
 * Whether a file writer changes no code in the checkout `repoRoot`: every path it writes is outside the checkout, or a
 * harmless write (harmlessWrite: a file that is not code, a deletion inside build output or a cache). For a copy writer
 * only the last path is written (the others are read). Fail closed: a writer that names no path (patch reads its files
 * from the diff), names a path that cannot be judged (treePath), or names only what it reads (patch, unzip without -d)
 * counts as a change.
 */
function writesNoCode(prog: string, args: readonly string[], repoRoot: string | null): boolean {
  if (psWriterRun(prog, args)) return pathsWriteNoCode(PS_DELETERS.has(prog) ? "rm" : "touch", psWrittenPaths(prog, args), repoRoot);
  let paths = dropRedirects([...args]).filter((a) => !a.startsWith("-"));
  if (prog === "chmod") paths = paths.slice(1);
  if (prog === "dd") paths = args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
  if (prog === "unzip") {
    const d = args.indexOf("-d");
    paths = d >= 0 && typeof args[d + 1] === "string" ? [args[d + 1]] : [];
  } else if (PATHS_READ.has(prog)) return false;
  if (COPY_WRITERS.has(prog) && !args.some((a) => a === "-t" || a.startsWith("--target-directory")) && paths.length) paths = paths.slice(-1);
  return pathsWriteNoCode(prog, paths, repoRoot);
}

/** Whether every path a writer `prog` names is outside the checkout or a harmless write there; false for none (fail closed). */
function pathsWriteNoCode(prog: string, paths: readonly string[], repoRoot: string | null): boolean {
  if (!paths.length) return false;
  return paths.every((p) => {
    const rel = treePath(p, repoRoot);
    if (rel === undefined) return false;
    return rel === null || (prog !== "unzip" && harmlessWrite(prog, rel));
  });
}

/**
 * Whether a shell command changes the code of the checkout `repoRoot` outside a recorded code edit: a file writer
 * (TREE_WRITING_PROGRAMS: cp, mv, rm, rmdir, touch, truncate, ln, dd, patch, rsync, install, unzip, ditto, gunzip, ...)
 * unless it writes no code there (writesNoCode: only paths outside the checkout, files that are not code, deletions in
 * build output), a PowerShell or cmd.exe writer (PS_WRITERS: Set-Content, Copy-Item, Remove-Item, del, ...) on the
 * same terms, an archive extracted with tar (-x, x..., --extract), find -delete, perl or ruby -i, a formatter, fixer
 * or generator run (fixerWrites), or a program that writes a file named by an option or edits the files it names in
 * place (optionWrites: curl -o, wget, sort -o, awk -i inplace, yq -i, vim -es, ex, sponge, ...). Wrappers (sudo, env, xargs, time), runners (npx, pnpm exec, python -m),
 * shells given text (bash -c, powershell -Command, cmd /c: SHELL_HOSTS) and the text eval, trap, source and `.` run
 * (nestedCommands, R2-30) are looked through; a program is named by any path, /
 * or \, with or without .exe or .cmd (programName). Best effort (PLAN "Known limits" 7): a script or an interpreter
 * one-liner that writes files is not seen.
 */
function shellWritesTree(cmd: string, repoRoot: string | null = null): boolean {
  // gateReadings and programWords read the line as the mode readers do: comments, line continuations, `$'...'`, a
  // background `&`, quotes inside a word (`c''p`, `\rm`) and reserved words before a command (`if true; then rm
  // src/a.ts; fi`, `{ rm src/a.ts; }`), and a line that looks like Windows the literal way too. Heredoc bodies stay
  // data, the body of one with no terminator too; after an opener Align could not place, the rest is read as commands
  // (proofReadings, R3-43).
  for (const reading of proofReadings(cmd)) {
    for (const seg of reading.segs) {
      const run = unwrapRunner(programWords(reading.words(seg)));
      if (!run) continue;
      // Text another command runs is read as if typed (nestedCommands follows wrappers 3 deep): a shell given its
      // commands as text (`powershell -Command "Set-Content src/a.ts x"`, `cmd /c del src\a.ts`, `bash -lc "rm
      // src/a.ts"`), and the text eval, trap, source and `.` run in this shell (`eval 'rm src/a.ts'`, `trap 'rm
      // src/a.ts' EXIT`; R2-30), as the mode readers read it. Past its caps, what was not read counts as a change.
      const nested = nestedCommandsInfo(seg);
      if (nested.truncated || nested.texts.some((t) => segmentsWriteTree(t, repoRoot))) return true;
      if (SHELL_HOSTS.has(run.prog)) continue;
      if (runWritesTree(run, repoRoot)) return true;
    }
  }
  // The whole line's nested texts too: a shell fed its commands on stdin (`bash <<'EOF'` then `rm src/a.ts`, `echo 'rm
  // src/a.ts' | bash`, `'Remove-Item src\a.ts' | iex`, `pwsh -Command - <<'EOF'`) has them in a heredoc body or a pipe,
  // which no single segment above holds (F1-42). A heredoc fed to a program that is no shell stays data. Past the caps,
  // what was not read counts as a change.
  const whole = nestedCommandsInfo(cmd);
  if (whole.truncated || whole.texts.some((t) => segmentsWriteTree(t, repoRoot))) return true;
  // A command substitution runs too (`echo "$(rm src/a.ts)"`); past the cap, what was not read counts as a change. The
  // body of a heredoc whose delimiter is quoted is not read as one (R3-22).
  const subs = substitutionTexts(cmd, { quotedBodies: false });
  return subs.truncated || subs.texts.some((t) => segmentsWriteTree(t, repoRoot));
}

/**
 * The readings the Proof Gate's tree-change readers judge (gateReadings). Heredoc bodies stay data, so the body of a
 * heredoc with no terminator (a malformed line, whose body bash runs to the end as data) is not read as commands. When
 * Align could not tell how bash reads the text (scanHeredocs `unsure`: `cat <<$(x y)`, a terminator line `EOF)` that
 * closes a substitution, a quote still open at the end), the text is read with keepOpen, as written and line by line,
 * so a `rm` or `cp` bash runs after such an opener is a tree change (R3-43).
 */
function proofReadings(text: string): GateReading[] {
  return gateReadings(text, scanHeredocs(text, false).unsure);
}

/**
 * Shells and hosts that run a command given as text; shellWritesTree reads that text (nestedCommands). `script` is not
 * one of them here: it also writes its typescript file (optionWrites, R3-51).
 */
const SHELL_HOSTS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "powershell", "pwsh", "cmd", "wsl", "unbuffer"]);

/**
 * shellWritesTree for one text nestedCommands found: its segments, without looking into shells again, and the files it
 * names as written by a redirection, tee or sed -i (shellWriteInfo). Ingest makes those writes code edits only for the
 * line as typed (normalize.ts shellItems), never for text a shell is given (`bash <<'EOF'` then `sed -i ... src/a.ts`,
 * `bash -c 'echo x > src/a.ts'`), so they are read here (F1-42), on the same terms as ingest: a file it names.
 */
function segmentsWriteTree(text: string, repoRoot: string | null): boolean {
  for (const reading of proofReadings(text)) {
    for (const seg of reading.segs) {
      const run = unwrapRunner(programWords(reading.words(seg)));
      if (run && runWritesTree(run, repoRoot)) return true;
    }
  }
  const named = shellWriteInfo(text, repoRoot).targets;
  return named.length > 0 && !pathsWriteNoCode("touch", named, repoRoot);
}

/** Whether one program run (unwrapRunner) changes code in the checkout: the rules shellWritesTree lists. */
function runWritesTree(run: { prog: string; args: string[] }, repoRoot: string | null): boolean {
  const { prog, args } = run;
  if (TREE_WRITING_PROGRAMS.has(prog) || psWriterRun(prog, args)) return !writesNoCode(prog, args, repoRoot);
  // A file named by an option or edited in place (curl -o, sort -o, awk -i inplace, vim -es, ...; tree-writers.ts
  // optionWrites), as the mode guard reads it: a change unless every file is outside the checkout or not code. A folder
  // it writes unnamed files into counts when it is in the checkout, and files Align cannot name always count.
  const named = optionWrites(prog, args);
  if (named) {
    if (named.unknown) return true;
    if (named.folders.some((d) => treePath(d === "" ? "." : d, repoRoot) !== null)) return true;
    return named.paths.length > 0 && !pathsWriteNoCode("touch", named.paths, repoRoot);
  }
  // An archive extracted or copied into a folder (tar -x, bsdtar -x, 7z x, unar, pax -r, cpio -i: archiveExtracts, R3-51).
  if (archiveExtracts(prog, args)) return true;
  if (prog === "find" && findDeletes(args)) return true;
  // An `-i` in an option cluster, not an `i` inside a value (`perl -Mstrict -ne ...` only reads: inPlaceEdits, F1-58).
  if ((prog === "perl" || prog === "ruby") && inPlaceEdits(prog, args)) return true;
  return fixerWrites(prog, args);
}

/**
 * The time of the newest command in this workstream since `since` that changed its files outside a recorded code
 * edit, or null: a git command in TREE_CHANGING_GIT (a rebase, merge, pull, reset, cherry-pick, stash pop, a checkout
 * of paths, a failed merge that left conflicts) or a shell command shellWritesTree flags (cp, mv, rm, touch, ln, tar -x,
 * a formatter's --write). A run of the mission command `spec` is never a change (newestTreeChange); every other command
 * is read, a test, build or lint run included (`eslint --fix`, `rm -rf src/old && npm run build`). When all
 * TREE_CHANGES_SCANNED rows read are of other commands, the oldest of them counts (fail closed: a change further back
 * cannot be ruled out). Index ev_ws_kind_ts. A command run outside the lane (another folder, the person's own
 * terminal) leaves no row here; landLane reads the lane branch's own history for rewrites, and laneEvidenceDetail
 * counts file edits made from outside (outsideLaneEdit).
 */
function lastTreeChange(db: Db, workstream_id: string, since: number, spec: VerifySpec | null): number | null {
  const rows = stmt(db, TREE_CHANGE_SQL).all(workstream_id, since) as unknown as TreeRow[];
  const hit = newestTreeChange(rows, spec);
  if (hit !== null) return hit;
  return rows.length >= TREE_CHANGES_SCANNED ? rows[rows.length - 1].ts : null;
}

interface TreeRow { ts: number; kind: string; target: string | null; repo_root: string | null; args_redacted?: string | null }

/**
 * The whole command of a row whose target ingest cut at its size limit (cleanTarget: TARGET_MAX_BYTES, then
 * CUT_MARKER), read back from the row's stored tool arguments, which keep up to 2 KB (scrub.ts ARGS_MAX_BYTES; a commit
 * message or a pull request body of 1 to 2 KB fits), or null when they cannot show it: absent, cut too, not a JSON
 * object with a command (normalize.ts commandText), holding a scrubber replacement (what it stood in for may be a path
 * that is written), or not starting with the part of the target that was kept (another text than the one stored).
 */
function wholeCutCommand(r: TreeRow): string | null {
  const args = r.args_redacted;
  if (typeof args !== "string" || args === "" || args.endsWith(CUT_MARKER) || typeof r.target !== "string" || !r.target.endsWith(CUT_MARKER)) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(args);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const cmd = commandText(obj as Record<string, unknown>);
  const kept = r.target.slice(0, -CUT_MARKER.length);
  if (typeof cmd !== "string" || cmd.includes(REDACTED) || !cmd.startsWith(kept) || cmd.length <= kept.length) return null;
  return cmd;
}

/**
 * The newest row (rows newest first) that changed the files: TREE_CHANGING_GIT or shellWritesTree. A run of the mission
 * command itself (matchMemo against `spec`, with the row's repository) is never a change after it, whatever the check
 * writes as it runs: it is evidence, judged by runsAfter. Any other row is read, whatever ingest marked it: is_verify is
 * set for every test, build or lint run, and `npx eslint --fix src` or `cp x src/a.ts && npm test` is one of those.
 * `stop`: for a session's stop in the workstream `workstream_id` (plainBranchSwitch).
 */
function newestTreeChange(rows: readonly TreeRow[], spec: VerifySpec | null, stop: { workstream_id: string } | null = null): number | null {
  for (const r of rows) {
    if (typeof r.target !== "string") continue;
    if (spec !== null && matchMemo(spec, r.target, r.repo_root)) continue;
    // A command ingest cut at its size limit (cleanTarget: TARGET_MAX_BYTES, then CUT_MARKER) is read whole from its
    // stored arguments when they hold it (wholeCutCommand: a `git commit -F - <<'EOF'` message or a `gh pr create
    // --body-file -` body of 1 to 2 KB is no change, F1-71). Otherwise the part that was not stored may write files, so
    // it counts as a change (fail closed, R3-43). A run of the check is never cut and matched (matchClean refuses a cut
    // text), so such a row is always read here.
    let text = r.target;
    if (r.target.endsWith(CUT_MARKER) || Buffer.byteLength(r.target, "utf8") > TARGET_MAX_BYTES) {
      const whole = wholeCutCommand(r);
      if (whole === null) return r.ts;
      text = whole;
    }
    // The git commands of any row (a git row, or `npm run build && git stash pop`), then its shell writes.
    if (gitChangesTree(text, r.repo_root, stop && { branch: workstreamBranch(stop.workstream_id, r.repo_root) })) return r.ts;
    if (shellWritesTree(text, r.repo_root)) return r.ts;
  }
  return null;
}

/**
 * The branch of a workstream id (`<repo folder name>@<branch>`, workstream.ts), read after the checkout's folder name
 * when `repo_root` is known (either may hold an `@`), else after the first `@`; null when there is none.
 */
function workstreamBranch(workstream_id: string, repo_root: string | null): string | null {
  const name = typeof repo_root === "string" && repo_root !== "" ? path.basename(repo_root) : null;
  if (name && workstream_id.startsWith(`${name}@`)) return workstream_id.slice(name.length + 1) || null;
  const at = workstream_id.indexOf("@");
  return at >= 0 ? workstream_id.slice(at + 1) || null : null;
}

/**
 * For a stop: the newest shell or git command of this session in its workstream after `after` (its last code edit)
 * that changed code outside a recorded edit (shellWritesTree: `rm src/a.ts`, `npx prettier --write src`, `npx eslint
 * --fix src`; TREE_CHANGING_GIT: `git stash pop`, `git apply x.patch`, `git checkout -- src/a.ts`, `git cherry-pick`;
 * R1-25), or null. A run of the mission command `spec` is not a change, and neither is a commit or a plain branch switch
 * (plainBranchSwitch) after a passing check. When all TREE_CHANGES_SCANNED rows read are of other commands, the oldest
 * of them counts, as in lastTreeChange (fail closed: an `rm` further back cannot be ruled out, so only a run of the
 * check after that row passes).
 */
function sessionTreeChange(db: Db, session_id: string, workstream_id: string, after: number, spec: VerifySpec | null): number | null {
  const rows = stmt(db, SESSION_TREE_SQL).all(session_id, after, workstream_id) as unknown as TreeRow[];
  const hit = newestTreeChange(rows, spec, { workstream_id });
  if (hit !== null) return hit;
  return rows.length >= TREE_CHANGES_SCANNED ? rows[rows.length - 1].ts : null;
}

/**
 * Code edits to files inside a lane's worktree filed under another workstream (a session in the main checkout or in
 * another lane that edits `<lane>/src/x.ts` by its absolute path): ingest files an edit under the editing session's
 * workstream, so the lane's own scope never sees them. Newest ts at or after `from`, by target prefix range over
 * ev_file_edit_ts. The lane's own workstream is left out: its edits are in the scope, where a run's own reports are
 * told apart (cutoffFor).
 */
const OUTSIDE_EDIT_SQL = `SELECT MAX(ts) AS ts FROM exec_events WHERE kind = 'file_edit' AND ts >= ? AND target >= ? AND target < ? AND workstream_id <> ?
  AND status IN ('ok','unconfirmed') AND ${codeFileSql()}`;

/**
 * The text forms a file path inside the worktree `wt` can take in a stored target, each ending in its separator: the
 * stored folder, its realpath when that differs, and on darwin the twin without /private (/var, /tmp: a hook's cwd is
 * not a realpath). A Windows folder also gets the other separator. Text compare: a target named through another
 * symlink, or in other letter case, is not matched (lanes.ts "Known limits").
 */
function lanePrefixes(wt: string): string[] {
  const forms = new Set<string>();
  const add = (p: string | null) => {
    if (!p) return;
    const t = p.replace(/[\\/]+$/, "");
    if (t === "") return;
    forms.add(t);
    if (/^\/private\/(var|tmp|etc)(\/|$)/.test(t)) forms.add(t.slice("/private".length));
    else if (/^\/(var|tmp|etc)(\/|$)/.test(t)) forms.add(`/private${t}`);
  };
  add(wt);
  try {
    add(fs.realpathSync.native(wt));
  } catch {
    /* gone or synthetic: the stored text only */
  }
  const out: string[] = [];
  for (const f of forms) {
    const win = /^[A-Za-z]:[\\/]/.test(f) || f.startsWith("\\\\");
    out.push(`${f}/`);
    if (win) out.push(`${f.replace(/\//g, "\\")}\\`, `${f.replace(/\\/g, "/")}/`);
  }
  return [...new Set(out)];
}

/** The newest edit to a file in the lane's worktree from outside its workstream at or after `from`, or null (OUTSIDE_EDIT_SQL). */
function outsideLaneEdit(db: Db, wt: string, ws: string, from: number): number | null {
  let best: number | null = null;
  for (const prefix of lanePrefixes(wt)) {
    const sep = prefix.charCodeAt(prefix.length - 1);
    const end = prefix.slice(0, -1) + String.fromCharCode(sep + 1);
    const row = stmt(db, OUTSIDE_EDIT_SQL).get(from, prefix, end, ws) as { ts: number | null } | undefined;
    const ts = row?.ts;
    if (typeof ts === "number" && (best === null || ts > best)) best = ts;
  }
  return best;
}

/** Whether the newest run of the check another session made in this checkout after `from` (`cd <lane> && npm test`) failed. */
function failedFromElsewhere(db: Db, folder: string, cmd: string, from: number, now: number): boolean {
  const checkout = resolveRepo(folder, now).repo_root;
  if (checkout === null) return false;
  const runs = stmt(db, "SELECT target, status, check_dirs FROM exec_events WHERE checkout = ? AND ts > ? AND is_verify = 1 AND status IN ('ok','error') ORDER BY ts DESC LIMIT 100")
    .all(checkout, from) as { target: string | null; status: string; check_dirs: string | null }[];
  return runs.find((r) => followed(r.check_dirs, checkout) && runsCheckCommand(cmd, r.target, null, true))?.status === "error";
}

/**
 * laneEvidence, with the start of the passing run it rests on (its ts less its duration; null unless 'verified' or
 * 'checked_by_agent_command'), so `align lane land` can ask git whether the lane's branch was rewritten after it.
 * The cutoff is the latest of: the lane's last code edit, its last tree-changing git or shell command (lastTreeChange),
 * and the last code edit to a file in its worktree made from outside its workstream (outsideLaneEdit). Only runs
 * filed under the lane's own worktree count (rootScope): a folder elsewhere with the lane's name on branch
 * lane/<name>, or a copy of the lane folder, has the same workstream id but is not the lane.
 */
export function laneEvidenceDetail(db: Db, lane: LaneRow, verifier: ProofVerifier, opts: { now: number; base_verify?: string | null }): { evidence: LaneEvidence; passStart: number | null } {
  const no = (evidence: LaneEvidence) => ({ evidence, passStart: null });
  if (!lane || typeof lane.mission_id !== "string") return no("unverified");
  const m = stmt(db, "SELECT mission_id, verify_cmd, verify_cmd_set_by, verify_cmd_proof_id FROM missions WHERE mission_id = ?").get(lane.mission_id) as
    | { mission_id: string; verify_cmd: string | null; verify_cmd_set_by: string | null; verify_cmd_proof_id: string | null }
    | undefined;
  const raw = typeof m?.verify_cmd === "string" ? m.verify_cmd.trim() : "";
  if (!m || !raw) return no("unverified");
  const ws = knownWorkstreamId(db, lane.worktree_path, lane.git_branch);
  const since = Number.isSafeInteger(lane.created_at) ? lane.created_at : Number.MIN_SAFE_INTEGER;
  const root = rootScope(lane.worktree_path);
  const tree = lastTreeChange(db, ws, since, specFor(cachedWords(raw), undefined));
  const read = (floor: number | null) => evidenceIn(db, workstreamEdits(ws, since), ws, raw, opts.now, { anyRun: true, since, floor, root });
  const startOf = (e: { event_id: number; at: number }): number => {
    const run = stmt(db, "SELECT ts, duration_ms FROM exec_events WHERE event_id = ?").get(e.event_id) as { ts: number; duration_ms: number | null } | undefined;
    return run ? run.ts - (run.duration_ms ?? 0) : e.at;
  };
  let ev = read(tree);
  let passStart = ev.kind === "pass" ? startOf(ev) : null;
  if (ev.kind === "pass" && passStart !== null && typeof lane.worktree_path === "string" && lane.worktree_path) {
    // An edit from outside after the run started: read again with it as the cutoff. A run that passes then started
    // after the newest such edit, so one more read is enough.
    const outside = outsideLaneEdit(db, lane.worktree_path, ws, passStart);
    if (outside !== null) {
      ev = read(tree !== null && tree > outside ? tree : outside);
      passStart = ev.kind === "pass" ? startOf(ev) : null;
    }
  }
  if (ev.kind === "fail") return no("failing");
  if (ev.kind !== "pass" || passStart === null) return no("unverified");
  if (failedFromElsewhere(db, lane.worktree_path, raw, passStart, opts.now)) return no("failing");
  const ui = evaluateUiEvidence(db, { lane_id: lane.lane_id });
  if (ui && ui.status !== "clean_observed") {
    return no(ui.status === "issues_observed" ? "failing" : "unverified");
  }
  const source = effectiveVerifySource(db, m, verifier);
  if (source !== null && HUMAN_SET_BY.has(source)) return { evidence: "verified", passStart };
  if (source === "repo_file" && typeof opts.base_verify === "string") {
    const base = opts.base_verify.trim();
    if (base === raw && validateAgentVerify(base).ok) return { evidence: "verified", passStart };
  }
  return { evidence: "checked_by_agent_command", passStart };
}

/**
 * The only writer of missions.verify_cmd, verify_cmd_set_by and verify_cmd_proof_id (B3, D37). Stores the command
 * trimmed. Every source is refused a command verifyCmdProblem flags (no run of it could be recognized). A person's
 * command (human_cli, human_ui, human_remote) needs `proof_id`, the confirmation_id of their verify_cmd_set
 * confirmation (the schema CHECK requires it; readers check the proof itself, so a row with a proof that does not
 * verify reads as chosen by an agent). An agent's command (agent_mcp, agent_cli) and the repository file's (repo_file)
 * must also pass validateAgentVerify, and may be written only when the mission has no command or one an agent or the
 * repository file set: never over a person's. Returns { ok: true } or { ok: false, reason } with one plain sentence.
 * After a write, the PROOF_GATE_FLAG file is created next to the ledger file, so the hook clients wait for the gate.
 */
export function setVerifyCmd(db: Db, mission_id: string, cmd: string, set_by: VerifySetBy, proof_id: string | null, now: number): { ok: boolean; reason?: string } {
  if (typeof mission_id !== "string" || !mission_id) return { ok: false, reason: "No such mission." };
  if (!HUMAN_SET_BY.has(set_by) && !AUTO_SET_BY.has(set_by)) return { ok: false, reason: "The check command's source is not one Align knows." };
  if (typeof cmd !== "string" || cmd.trim() === "") return { ok: false, reason: CMD_EMPTY };
  if (!Number.isFinite(now)) return { ok: false, reason: "A time is needed to set the check command." };
  const text = cmd.trim();
  const problem = verifyCmdProblem(text);
  if (problem) return { ok: false, reason: problem };
  const human = HUMAN_SET_BY.has(set_by);
  const proof = typeof proof_id === "string" ? proof_id.trim() : "";
  if (human && !proof) return { ok: false, reason: "A check command a person sets needs their signed confirmation." };
  if (!human) {
    const v = validateAgentVerify(text);
    if (!v.ok) return v;
  }
  const out: { ok: boolean; reason?: string } = tx(db, () => {
    const m = stmt(db, "SELECT verify_cmd, verify_cmd_set_by FROM missions WHERE mission_id = ?").get(mission_id) as { verify_cmd: string | null; verify_cmd_set_by: string | null } | undefined;
    if (!m) return { ok: false, reason: "No such mission." };
    if (!human && m.verify_cmd != null && !AUTO_SET_BY.has(m.verify_cmd_set_by ?? "")) {
      return { ok: false, reason: "A person chose this mission's check command, so only a person can change it." };
    }
    stmt(db, "UPDATE missions SET verify_cmd = ?, verify_cmd_set_by = ?, verify_cmd_proof_id = ?, updated_at = MAX(updated_at, ?) WHERE mission_id = ?")
      .run(text, set_by, human ? proof : null, Math.floor(now), mission_id);
    return { ok: true };
  });
  if (out.ok) armProofGateFlag(db);
  return out;
}

/** The supervision home of a ledger: the folder of its file (paths.ts layout: <home>/align.db), or null in memory. */
function ledgerHome(db: Db): string | null {
  try {
    const file = (db as { location?: () => string | null }).location?.();
    return typeof file === "string" && file && path.isAbsolute(file) ? path.dirname(file) : null;
  } catch {
    return null;
  }
}

/** Create <home>/PROOF_GATE_FLAG (0600, empty) for the ledger `db`, so the hook clients wait for the gate. Never throws. */
function armProofGateFlag(db: Db, home: string | null = ledgerHome(db)): boolean {
  if (!home) return false;
  try {
    fs.writeFileSync(path.join(home, PROOF_GATE_FLAG), "", { mode: 0o600, flag: "a" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Make <home>/PROOF_GATE_FLAG say whether any mission in the ledger has a check command: created when one has, removed
 * when none has. align-d runs it at start; setVerifyCmd creates the flag after each write. Never throws; false when the
 * file could not be written or removed.
 */
export function syncProofGateFlag(db: Db, home: string): boolean {
  try {
    const armed =
      !!stmt(db, "SELECT 1 AS x FROM missions WHERE verify_cmd IS NOT NULL AND TRIM(verify_cmd) <> '' LIMIT 1").get() ||
      (hasTable(db, "lane_ui_evidence") &&
        (hasTable(db, "lanes")
          ? !!stmt(
              db,
              "SELECT 1 AS x FROM lane_ui_evidence e JOIN lanes l ON l.lane_id = e.lane_id WHERE l.status IN ('active','verified') AND (e.stale = 1 OR e.console_errors > 0 OR e.network_5xx > 0) LIMIT 1",
            ).get()
          : !!stmt(db, "SELECT 1 AS x FROM lane_ui_evidence WHERE stale = 1 OR console_errors > 0 OR network_5xx > 0 LIMIT 1").get()));
    if (armed) return armProofGateFlag(db, home);
    fs.rmSync(path.join(home, PROOF_GATE_FLAG), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The CLI's import of .align/verify.json (D37, B3 row `repo_file`; never called from a hook): the command loadRepoVerify
 * reads in `folder` is stored as the mission's check command, set_by 'repo_file', when the mission has none yet or its
 * command came from the repository file before (an agent's or a person's command is never replaced this way). Returns
 * the command now stored from the file, or null when nothing was imported. Never throws.
 */
export function importRepoVerify(db: Db, mission_id: string, folder: string, now: number): string | null {
  try {
    const cmd = loadRepoVerify(folder);
    if (!cmd) return null;
    const m = stmt(db, "SELECT verify_cmd, verify_cmd_set_by FROM missions WHERE mission_id = ?").get(mission_id) as { verify_cmd: string | null; verify_cmd_set_by: string | null } | undefined;
    if (!m) return null;
    if (m.verify_cmd != null && m.verify_cmd_set_by !== "repo_file") return null;
    if (m.verify_cmd === cmd) return cmd;
    return setVerifyCmd(db, mission_id, cmd, "repo_file", null, now).ok ? cmd : null;
  } catch {
    return null;
  }
}
