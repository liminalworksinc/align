import os from "node:os";
import path from "node:path";

// Deterministic shell-command analysis: segment splitting, a stable "command prefix" for spin-loop grouping, test-run
// detection, and git subcommand extraction (used by the deny_git_push guardrail).

const WRAPPERS = new Set(["sudo", "command", "exec", "env", "nohup", "time", "xargs", "nice", "doas"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split a command line on ; && || | ( ) and newlines that are outside quotes. A backslash escapes the next character
 * outside single quotes (so `"a \" > b"` stays one quoted word), as in the shell.
 */
export function segments(cmd: string): string[] {
  return splitOps(cmd).map((p) => p.seg);
}

/** Each segment with the operator that follows it (";", "\n", "|", "||", "&&", "(" or ")"; null after the last). */
export function splitOps(cmd: string): { seg: string; op: string | null }[] {
  const out: { seg: string; op: string | null }[] = [];
  let cur = "";
  let quote: string | null = null;
  // Operators seen since the last segment ended; parentheses are recorded but never end a segment's operator run.
  let pending: string[] = [];
  const push = () => {
    if (cur.trim()) {
      if (out.length) out[out.length - 1].op = pending.find((o) => o !== "(" && o !== ")") ?? pending[0] ?? null;
      out.push({ seg: cur.trim(), op: null });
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
  return out;
}

export function tokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ""));
}

/** Drop leading env assignments and wrapper commands (sudo, env, time, ...). */
export function stripWrappers(toks: string[]): string[] {
  let i = 0;
  while (i < toks.length && (ENV_ASSIGN.test(toks[i]) || WRAPPERS.has(toks[i]))) i++;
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
  /^(pytest|py\.test|jest|vitest|mocha|ava|rspec|phpunit|ctest|tox|nox|bats|unittest)\b|^playwright test\b|^cypress run\b|^(npm|pnpm|yarn|bun) (run )?(test|t)\b|^(cargo|go|deno|dotnet|mix|swift|gradle|gradlew|mvn|zig) (test|check)\b|^make (test|check)\b|^node( --[a-z-]+(=\S+)?)* --test\b|^\S*test\.sh\b/.source + "|" + SCRIPT_TEST.source,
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
  return re.test(words.join(" "));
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
function splitBackground(seg: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "\\" && quote !== "'" && i + 1 < seg.length) {
      cur += c + seg[++i];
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

const GIT_OPTS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** Every git subcommand invoked anywhere in the command line, e.g. ["fetch", "push"]. */
export function gitSubcommands(cmd: string | null | undefined): string[] {
  if (!cmd) return [];
  const out: string[] = [];
  for (const seg of segments(cmd)) {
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

export function isGitPush(cmd: string | null | undefined): boolean {
  return gitSubcommands(cmd).includes("push");
}

const VERIFY_AT =
  /^(shasum|sha\d+sum|md5sum|b2sum) (\S+ )*(-c|--check)\b|^(npm|pnpm|yarn|bun) (run )?(build|lint|typecheck|type-check|check|verify|tsc)\b|^(tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|golangci-lint|shellcheck|clippy)\b|^(prettier|black) .*--check\b|^(cargo|go) (build|check|clippy|vet)\b|^(gradle|gradlew|mvn) (\S+ )*(build|compile|check|verify|package)\b|^(swift|dotnet|zig) build\b|^xcodebuild\b|^make( (all|build|check|lint))?$/;

/** Test, build, lint or typecheck runs: the commands whose exit status can verify a change. */
export function isVerifyCommand(cmd: string | null | undefined): boolean {
  return !!verifySegment(cmd);
}

/** The segment that makes a command a test/build/lint run (with heredoc bodies removed), or null. */
export function verifySegment(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  return segments(stripHeredocs(cmd)).find((s) => segmentMatches(s, TEST_AT) || segmentMatches(s, VERIFY_AT)) ?? null;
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

// Runner output that reports a failure no matter how the command exited: unittest and pytest summaries, node:test,
// mocha-style counts, tsc's "Found N errors.", Python tracebacks and assertion errors.
const FAILURE_MARKERS = [
  /^(FAIL|ERROR):/m,
  /\bFAILED \(/,
  /ℹ fail [1-9]/,
  /✖ failing tests:/,
  /(^|[^\w-])[1-9]\d* (failed|failing)\b/,
  /\bFound [1-9]\d* errors?\./,
  /\bAssertionError\b/,
  /Traceback \(most recent call last\)/,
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
 * unconfirmed. An unmasked exit 0 whose output still reports failures is unconfirmed (never verified). An error whose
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
export function judgeCheck(cmd: string | null | undefined, status: string, output: string | null | undefined, extra?: readonly (readonly string[])[]): { status: string; reason: string | null } {
  if (status !== "ok" && status !== "error") return { status, reason: null };
  const masked = maskedVerify(cmd, 0, extra);
  const verdict = output == null ? "unknown" : checkOutputVerdict(output.slice(-16_384));
  if (status === "ok") {
    if (verdict === "failed") return masked ? { status: "error", reason: "check output reports failures (exit status was the pipeline's)" } : { status: "unconfirmed", reason: "exit 0, but the output reports failures" };
    if (masked && verdict !== "passed") return { status: "unconfirmed", reason: null };
    return { status, reason: null };
  }
  // An error is the filter's only when the pipeline ends in a match filter that may simply have found nothing, and
  // nothing in the output says the command itself failed (ssh exit 255, a timeout, command not found).
  if (masked && verdict !== "failed" && endsInMatchFilter(cmd, 0, extra) && !FATAL.test(output ?? "")) return { status: "unconfirmed", reason: null };
  return { status, reason: null };
}

/** Replace heredoc bodies with a placeholder so their lines are not read as commands or redirections. */
export function stripHeredocs(cmd: string): string {
  const terminated = cmd.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_m, _q, _d, rest: string) => `<<HEREDOC${rest}`);
  // A heredoc with no terminator (a stored command cut at 1 KB, or a malformed one): its body runs to the end.
  return terminated.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n[\s\S]*$/, (_m, _q, _d, rest: string) => `<<HEREDOC${rest}`);
}

const IGNORED_WRITE = /^(\/dev\/|\/tmp(\/|$)|\/private\/tmp(\/|$))/;
/** Not a file name: a number or operator token (`> 1e12:` inside a script), or anything ending in ":". */
const BOGUS_WRITE = /:$|^[-+]?[\d.]+(e[-+]?\d+)?$|^[=<>!&|]+$/i;

/**
 * Files a shell command writes through common patterns: output redirection (`> f`, `>> f`, `&> f`, `cat > f <<EOF`),
 * `tee [-a] f...`, and `sed -i ... f...`. Paths with variables, globs or command substitution are skipped (unknown),
 * as are /dev/*, /tmp and /private/tmp. Stderr redirections (`2> f`) and fd duplication (`>&2`) are not file edits.
 *
 * A `cd <dir>` earlier in the same command moves where later relative targets resolve (against `cwd` when the
 * directory is relative); after a `cd` Align cannot follow (a variable, `cd -`), relative targets are skipped.
 */
export function shellWriteTargets(cmd: string | null | undefined, cwd?: string | null, keepTemp = false): string[] {
  if (!cmd) return [];
  const out: string[] = [];
  // undefined: no cd yet (targets stay as written); null: a cd Align cannot follow.
  let base: string | null | undefined;
  const add = (raw: string | undefined) => {
    // `>'out file'` arrives as one token: drop the quotes; a bare quote or empty name is not a file.
    const p = raw?.replace(/^(["'])(.*)\1$/, "$2").replace(/^["']|["']$/g, "");
    // `..` steps and doubled separators are resolved before the temp test: `/tmp/../<repo>/x.ts` is not a temp file.
    if (!p || /[$`*?{}'"]/.test(p) || (!keepTemp && IGNORED_WRITE.test(path.posix.isAbsolute(p) ? path.posix.resolve(p) : p)) || (!p.includes("/") && BOGUS_WRITE.test(p)) || p.endsWith(":")) return;
    let f = p;
    if (base !== undefined && !path.isAbsolute(p) && !p.startsWith("~/")) {
      if (base === null) return;
      f = path.join(base, p);
    }
    if (!out.includes(f)) out.push(f);
  };
  for (const seg of segments(stripHeredocs(cmd))) {
    // Shell words: unquoted text and quoted segments join into one word (`>'out file'` is a single word).
    const raw = seg.match(/(?:[^\s"'\\]+|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
    const unq = (t: string | undefined) => (t == null ? undefined : t.replace(/^["']|["']$/g, ""));
    const words = stripWrappers(raw.map((t) => unq(t) as string));
    if (words[0] === "cd" || words[0] === "pushd") {
      const d = words.slice(1).find((w) => !w.startsWith("-") || w === "-");
      const from = base === undefined ? (cwd ?? null) : base;
      if (!d) base = os.homedir();
      else if (d === "-" || /[$`*?{}]/.test(d)) base = null;
      else if (d.startsWith("~/") || d === "~") base = path.join(os.homedir(), d.slice(2));
      else if (path.isAbsolute(d)) base = path.resolve(d);
      else base = from ? path.resolve(from, d) : null;
      continue;
    }
    for (let i = 0; i < raw.length; i++) {
      const t = raw[i];
      if (/^["']/.test(t)) continue;
      const m = /^([^>]*?)(\d|&)?(>>?)(\|?)(.*)$/.exec(t);
      if (!m || m[1].endsWith("-") || m[1].endsWith("=") || m[1].endsWith("\\")) continue;
      const fd = m[2];
      if (fd && fd !== "1" && fd !== "&") continue; // 2> file is stderr capture, not an edit
      const rest = m[5];
      if (rest.startsWith("&")) continue; // >&2 duplicates a descriptor
      if (rest.startsWith("=") || (!rest && raw[i + 1]?.startsWith("="))) continue; // a >= comparison, not a redirect
      add(rest || unq(raw[i + 1]));
    }
    const toks = words;
    const prog = toks[0]?.slice(toks[0].lastIndexOf("/") + 1);
    if (prog === "tee") for (const a of toks.slice(1)) if (!a.startsWith("-") && !a.includes(">")) add(a);
    if ((prog === "sed" || prog === "gsed") && toks.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
      const args: string[] = [];
      let explicitScript = false;
      for (let i = 1; i < toks.length; i++) {
        const a = toks[i];
        if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
          explicitScript = true;
          i++;
        } else if (a === "-i" && toks[i + 1] === "") i++; // BSD sed: -i ''
        else if (a.startsWith("-")) continue;
        else if (a !== "" && !a.includes(">")) args.push(a);
      }
      for (const f of explicitScript ? args : args.slice(1)) add(f);
    }
  }
  return out;
}
