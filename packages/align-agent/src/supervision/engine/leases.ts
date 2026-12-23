// Cloud VM and Colab leases: when an agent's shell command creates a Google Cloud VM or TPU VM, or names a Colab
// notebook, Align registers a watch (cloud_vm_lease or colab_lease, created_by auto_watcher) so the watchdog can say
// later that a paid machine may still be running after the work stopped. This module only parses commands and
// registers rows; it never runs gcloud and never probes anything (workers/watchdog.ts and platform/gcloud.ts do).
//
// Values in these rows come from agent commands, so a VM name, zone or project is kept only when it matches the
// Google Cloud forms below (GCE_NAME, GCE_ZONE, GCP_PROJECT); anything else is dropped and never reaches a
// notification or a suggested command. A Colab notebook is stored only as the sha256 of its URL, never the URL.
//
// Wiring for PR 5 (PLAN B4.4, PR 5 task 8): ingestEvent calls `registerLeases(db, ev, now)` at the end of its tx(),
// for every live terminal event; registerLeases itself picks `shell` and `git` rows for VM creates (ingest labels a
// command line `git` when its first real segment is a git command, so `git pull && gcloud ... create` arrives as kind
// git) and `shell` rows only for Colab links (a git line's links are in commit messages). There is no lease cursor in
// meta and the watchdog never calls registerLeases (pr5.md 4.2 step 6 and the cursor of pr5.md mc-leases item 4 are
// superseded by PLAN); old events are kept out by the 30-minute live window instead.
//
// Wiring for PR 5, the VM probe (platform/gcloud.ts, workers/watchdog.ts): a row says a command line ran a create, not
// that the create made the VM. The parser does not follow control flow (see Known limits), and a create that failed
// ("already exists") is registered too when its status is unconfirmed (every Codex shell row, PLAN D2). So the probe
// reads the VM's creation time with its status (`--format=value(status,creationTimestamp)`) and raises the lease
// alert only when the VM was created at or after the time the command started, minus a small clock skew (a few
// minutes): a VM that existed before the command is someone else's, and the alert must not tell the person to stop it.
// The row is written when the command has ended and its event is read, which can be much later than its start (a
// create followed by a long setup on one command line, or an event read up to 30 minutes late), so registerLeases
// stores the start with the lease (target field since_ms): the event's time minus how long the command ran. When the
// run time is not known, the start is taken as LEASE_UNKNOWN_START_MS before the event.
//
// registerLeases runs on the hook path inside ingestEvent's transaction, so it is cheap for commands that are not
// leases (a length check and a few substring tests, no parsing and no SQL), reads at most SCAN_MAX_CHARS of command
// text in one linear pass (no regular expression that backtracks over the whole text), writes only through addWatch
// (D13), and never throws.
//
// Known limits: only `compute instances create` and `compute tpus tpu-vm create` are read (not create-with-container,
// bulk create, or instance templates); a create whose status is error is not registered, even though a partly failed
// multi-name create can leave some VMs running; a gcloud default zone or project set outside the command line (gcloud
// config, the environment) is not known, so such a row stores no zone; a name made by the shell at run time
// ($NAME, vm-$i, $(date)) is not a literal name and is dropped; aliases, functions and scripts the command calls are
// not read; control flow is not followed, so a create that may not run is registered as if it ran (`a || create`,
// which the common describe-or-create form needs, but also `true || create`, `if false; then create; fi`, and a create
// in a function body that is never called: the probe's creation-time check above keeps those from alerting); and the
// shell dialect is guessed from the text: POSIX rules (bash, zsh, Git Bash) unless the command line starts with
// powershell, pwsh or cmd, whose bodies are read by PowerShell or cmd rules (a backslash is an ordinary character; cmd
// has no "#" comments).
import crypto from "node:crypto";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { DAY, MIN, toMs } from "../time.ts";
import { dropRedirects } from "./commands.ts";
import type { ExecEventInput } from "./ingest.ts";
import { GCE_NAME, GCE_ZONE, GCP_PROJECT, addWatch, type WatchKind, type WatchTarget } from "./watches.ts";

/** A cloud resource a command created. zone and project are null when the command did not name a valid one. */
export interface LeaseSpec { provider: "gcp"; resource: "instance" | "tpu"; names: string[]; zone: string | null; project: string | null }

// The Google Cloud forms, defined once in watches.ts (which validates every lease row) and re-exported here.
export { GCE_NAME, GCE_ZONE, GCP_PROJECT };

/** How long a lease watch lives. */
const LEASE_TTL_MS = 7 * DAY;
/**
 * Longer commands are not scanned (a pasted script, a large heredoc): the hook path stays cheap. A gcloud create line
 * is short; 64 KB still covers a long script that ends in one.
 */
const SCAN_MAX_CHARS = 64 * 1024;
/**
 * At most this many lease rows from one event, so one hook call does a bounded amount of SQL even when every row is
 * refused (the watch limits are full). Lower than the session cap below, so a later command of the same session can
 * still register its own creates.
 */
const MAX_LEASES_PER_EVENT = 5;
/**
 * At most this many active lease rows per session. Lease rows count toward the 100 active watches, so one agent
 * session repeating creates must not fill the table (addWatch also caps Align's own rows at MAX_AUTO_WATCHES).
 */
const MAX_LEASES_PER_SESSION = 10;
/**
 * Events older than this are history (a transcript backfill, a replayed log), not a machine running now: no lease.
 * The same window as ingest's LIVE_WINDOW_MS (a value import from ingest.ts would make a cycle once ingest calls this).
 */
/** align-d's answer, per ledger, to whether leases are kept at all (Mission Control is opt-in). None set: they are. */
const gates = new WeakMap<Db, (now: number) => boolean>();
export function setLeaseGate(db: Db, on: (now: number) => boolean): void {
  gates.set(db, on);
}

const LEASE_LIVE_WINDOW_MS = 30 * MIN;
/**
 * How long before its event a command is taken to have started when nobody recorded how long it ran, and how long
 * before a lease row its command is taken to have started when the row holds no start time (workers/watchdog.ts). The
 * same 30 minutes as the live window: an event that old is still registered.
 */
export const LEASE_UNKNOWN_START_MS = LEASE_LIVE_WINDOW_MS;
/** A recorded run time longer than this counts as this long (a clock that jumped must not open the check for days). */
const LEASE_RUN_MAX_MS = DAY;
/** addWatch takes at most 20 names per cloud_vm_lease row; more names are split over several rows. */
const NAMES_PER_ROW = 20;
/** Nested command texts (`bash -c "<command>"`, `powershell -Command ...`, `cmd /c ...`, `$(...)`, backticks) are followed this many levels deep. */
const MAX_DEPTH = 2;
/** At most this many `$(...)` and backtick texts that name gcloud are read per command text. */
const MAX_SUBSTITUTIONS = 16;
/** A heredoc delimiter longer than this is not read as one (keeps the scan linear on text full of `<<`). */
const HEREDOC_DELIM_MAX = 128;

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);
const RELEASE_TRACKS = new Set(["alpha", "beta", "preview"]);
/**
 * Shell reserved words that may come before a command (`if gcloud ...`, `then gcloud ...`, `do gcloud ...`,
 * `{ gcloud ...; }`, `! gcloud ...`). A command in an if, elif, while or until condition runs too.
 */
const RESERVED = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
/**
 * gcloud flags that take no value (global flags, `compute instances create`, `compute tpus tpu-vm create`). Every other
 * long flag written without "=" is read as taking the next word as its value, so `--machine-type g2-standard-8` never
 * makes g2-standard-8 look like a VM name. `--no-...` forms are always switches.
 */
const SWITCH_FLAGS = new Set([
  "--quiet", "--log-http", "--user-output-enabled",
  "--async", "--boot-disk-auto-delete", "--can-ip-forward", "--confidential-compute", "--deletion-protection",
  "--enable-display-device", "--enable-nested-virtualization", "--enable-uefi-networking", "--enable-watchdog-timer",
  "--erase-windows-vss-signature", "--no-address", "--preemptible", "--require-csek-key-create", "--restart-on-failure",
  "--shielded-integrity-monitoring", "--shielded-secure-boot", "--shielded-vtpm", "--skip-guest-os-shutdown",
  "--spot", "--internal-ips", "--best-effort", "--reserved", "--enable-secure-boot", "--public-ptr", "--public-dns",
]);
const ENV_ZONE = "CLOUDSDK_COMPUTE_ZONE";
const ENV_PROJECT = "CLOUDSDK_CORE_PROJECT";
/** Names the gcloud configuration a command uses; a different one has its own default zone and project. */
const ENV_CONFIG = "CLOUDSDK_ACTIVE_CONFIG_NAME";
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Commands that run the rest of their words as a command (sudo, env, timeout, ...): each with its options that take a
 * value as a separate word, and how many plain words come before the command (timeout's duration).
 */
const WRAPPERS: Record<string, { value: readonly string[]; positional: number }> = {
  sudo: { value: ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user", "--close-from", "--command-timeout"], positional: 0 },
  doas: { value: ["-u", "-C"], positional: 0 },
  env: { value: ["-u", "-C", "--unset", "--chdir"], positional: 0 },
  nice: { value: ["-n", "--adjustment"], positional: 0 },
  ionice: { value: ["-c", "-n", "-p", "--class", "--classdata", "--pid"], positional: 0 },
  timeout: { value: ["-s", "-k", "--signal", "--kill-after"], positional: 1 },
  stdbuf: { value: ["-i", "-o", "-e", "--input", "--output", "--error"], positional: 0 },
  time: { value: ["-f", "-o", "--format", "--output"], positional: 0 },
  nohup: { value: [], positional: 0 },
  command: { value: [], positional: 0 },
  exec: { value: ["-a"], positional: 0 },
  xargs: { value: ["-n", "-P", "-I", "-L", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--replace", "--max-lines", "--delimiter", "--arg-file"], positional: 0 },
};

/** A backslash outside quotes escapes only these (as in the shell); before anything else it is kept, so a Windows path stays whole. */
const ESCAPABLE = /[\s"'\\$`;&|()<>#!*?[\]{}~]/;
/**
 * Stands in for a backslash in text read by Windows rules (cmd and PowerShell, where a backslash is an ordinary
 * character): the splitter then cannot read `"C:\work\"` as an escaped quote. Words get their backslashes back before
 * they are used.
 */
const WIN_BACKSLASH = "\uE000";
/**
 * Stands in for a heredoc operator in prepared text: HEREDOC_WORD is a word of its own, and the n-th one in the text
 * owns the n-th body prepare() set aside. Removed from the input first, so only prepare() writes it.
 */
const HEREDOC_MARK = "\uE001";
const HEREDOC_WORD = `<<${HEREDOC_MARK}`;

const COLAB_HINT = /colab\.research\.google\.com/i;
// The host must stand on its own (not "notcolab..." or "colab.research.google.com.example.test"). The path stops at
// whitespace, quotes, shell operators, "?" and "#": the query and fragment (usp=sharing, scrollTo=...) do not name a
// different notebook.
const COLAB_URL = /(?<![A-Za-z0-9.-])(?:https?:\/\/)?colab\.research\.google\.com(?![A-Za-z0-9.-])(?::\d{1,5})?(\/[^\s"'`<>()[\]{}|;&\\^?#\uE000\uE001]*)?/gi;
/** Paths that open a notebook (Drive, GitHub, a gist, a bundled notebook); the bare host or a badge image is no notebook. */
const COLAB_NOTEBOOK_PATH = /^\/(?:drive|github|gist|notebooks)\/[^/]/i;
const COLAB_PATH_MAX = 2_048;
/** Options whose value is a message (git commit -m, gh pr create --body and --title): a link there is text, not a notebook opened. */
const MESSAGE_FLAGS = new Set(["-m", "--message", "--body", "--title"]);
/** The same options with their value in the same word (`--body=...`, `-m"..."`). */
const MESSAGE_VALUE = /^(?:--(?:message|body|title)=|-m.)/;
/** gcloud in any letter case: Windows and macOS find GCLOUD.CMD or GCLOUD as gcloud. */
const GCLOUD_HINT = /gcloud/i;

/** How a command text is read: by POSIX shell rules, by PowerShell rules, or by cmd rules. */
type Dialect = "posix" | "powershell" | "cmd";

/**
 * The exported gcloud defaults one shell (or subshell) sees. otherConfig: CLOUDSDK_ACTIVE_CONFIG_NAME names a
 * configuration, so the defaults `gcloud config set` wrote to the active one do not apply.
 */
interface GcloudEnv { zone: string | null; project: string | null; otherConfig: boolean }
/** The defaults `gcloud config set` wrote to the active configuration: a file, shared by every shell of the same user. */
interface GcloudConfig { zone: string | null; project: string | null }
/** What a command line set for the commands after it: its environment (copied into each subshell) and the gcloud configuration (shared). */
interface GcloudContext { env: GcloudEnv; config: GcloudConfig }

const freshEnv = (): GcloudEnv => ({ zone: null, project: null, otherConfig: false });
const freshContext = (): GcloudContext => ({ env: freshEnv(), config: { zone: null, project: null } });
/**
 * The context of a subshell (`( ... )`, an unquoted `$(...)`, a pipeline element, a background command): a copy of the
 * environment, so an export there is gone afterwards, and the same configuration, because `gcloud config set` writes
 * a file that every later command reads.
 */
const subshell = (c: GcloudContext): GcloudContext => ({ env: { ...c.env }, config: c.config });

/** A program word without its folder and Windows extension: "/usr/bin/gcloud" and "C:\\sdk\\gcloud.cmd" are both "gcloud". */
function programName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).replace(/\.(cmd|exe|bat|ps1)$/i, "");
}

/**
 * The program name compared without regard to case, for gcloud and the shells: cmd and PowerShell find commands that
 * way, and so does the default macOS file system. Shell builtins (export, unset) are compared as written.
 */
const programKey = (word: string): string => programName(word).toLowerCase();

/** The dialect of a whole command line: PowerShell or cmd when it starts with powershell, pwsh or cmd, else POSIX. */
function dialectOf(text: string): Dialect {
  const m = /^\s*(?:"([^"]{1,512})"|'([^']{1,512})'|(\S{1,512}))/.exec(text);
  const first = programKey(m ? (m[1] ?? m[2] ?? m[3]) : "");
  return POWERSHELLS.has(first) ? "powershell" : first === "cmd" ? "cmd" : "posix";
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a command line

interface PendingHeredoc { delim: string; tabs: boolean }

/**
 * The heredoc operator at s[i] ("<<", not "<<<"): its delimiter word with quotes and backslashes removed (`<<EOF`,
 * `<<-EOF`, `<< 'EOF'`, `<<"EOF"`, `<<\EOF`, `<<END-MARK`) and the index after the word; null when no word follows
 * or the word is longer than HEREDOC_DELIM_MAX (then the "<<" is kept as text).
 */
function heredocAt(s: string, i: number): { heredoc: PendingHeredoc; end: number } | null {
  let j = i + 2;
  const tabs = s[j] === "-";
  if (tabs) j++;
  while (s[j] === " " || s[j] === "\t") j++;
  let delim = "";
  const stop = Math.min(s.length, j + HEREDOC_DELIM_MAX);
  while (j < s.length) {
    if (j >= stop) return null;
    const c = s[j];
    if (/[\s;&|()<>]/.test(c)) break;
    if (c === "'" || c === '"') {
      let k = j + 1;
      while (k < stop && s[k] !== c) {
        if (c === '"' && s[k] === "\\" && k + 1 < stop) k++;
        delim += s[k];
        k++;
      }
      if (k >= stop) return null;
      j = k + 1;
      continue;
    }
    if (c === "\\" && j + 1 < s.length) {
      delim += s[j + 1];
      j += 2;
      continue;
    }
    delim += c;
    j++;
  }
  return delim ? { heredoc: { delim, tabs }, end: j } : null;
}

/**
 * The bodies of the pending heredocs, which start at s[i] (each ends at a line that is exactly its delimiter; one
 * with no such line runs to the end), and the index after them.
 */
function heredocBodies(s: string, i: number, pending: PendingHeredoc[]): { bodies: string[]; end: number } {
  const bodies: string[] = [];
  for (const h of pending) {
    const start = i;
    let bodyEnd = s.length;
    while (i < s.length) {
      const nl = s.indexOf("\n", i);
      const lineEnd = nl === -1 ? s.length : nl;
      let line = s.slice(i, lineEnd);
      if (h.tabs) line = line.replace(/^\t+/, "");
      const lineStart = i;
      i = nl === -1 ? s.length : nl + 1;
      if (line === h.delim) {
        bodyEnd = lineStart;
        break;
      }
    }
    bodies.push(s.slice(start, Math.max(start, bodyEnd)));
  }
  return { bodies, end: i };
}

/** A command text made ready to split, and the heredoc bodies taken out of it, in order. */
interface Prepared { text: string; bodies: string[] }

/**
 * A command text made ready to split, in one pass over its characters (linear in its length):
 * - heredoc bodies (POSIX only) taken out: the operator becomes the word HEREDOC_WORD, the rest of its line is kept,
 *   and the body lines up to the line that is exactly the delimiter (an empty body too) go to `bodies`, in order;
 *   several heredocs on one line are read in order; a heredoc with no terminator runs to the end. `<<` inside quotes,
 *   in arithmetic (`$((a << b))`, `(( a <<= 1 ))`), or as `<<<` (a here-string) is no heredoc;
 * - line continuations joined (a backslash before a newline; a backtick or caret after a space, in every dialect:
 *   PowerShell or cmd text whose wrapper was taken off before ingest arrives with no dialect, and in POSIX text that
 *   backtick would open a command substitution bash never closes, so the join never misreads a command bash runs);
 * - comments removed: in POSIX and PowerShell text an unquoted "#" that starts a word, to the end of its line; in cmd
 *   text (which has no "#" comments) a `rem` or `::` where a command starts, to the end of its line.
 * Quotes are kept for the splitter. PowerShell and cmd text has no heredocs or arithmetic (and no backslashes: they
 * were replaced by WIN_BACKSLASH).
 */
function prepare(text: string, dialect: Dialect): Prepared {
  const s = text.replace(/\r\n?/g, "\n").replaceAll(HEREDOC_MARK, "");
  let out = "";
  // The last character added to out: tested instead of out itself, so no test re-reads the growing text.
  let last = "";
  const emit = (t: string): void => {
    out += t;
    last = t[t.length - 1];
  };
  let quote: string | null = null;
  let arith = 0;
  let pending: PendingHeredoc[] = [];
  const bodies: string[] = [];
  // cmd: only blanks or "@" since a command could start here, so `rem` or `::` here is a comment.
  let atCommand = true;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < s.length) {
        if (s[i + 1] !== "\n") emit(c + s[i + 1]);
        i += 2;
        continue;
      }
      emit(c);
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") emit(c + s[i + 1]);
      i += 2;
      atCommand = false;
      continue;
    }
    if ((c === "`" || c === "^") && s[i + 1] === "\n" && (last === " " || last === "\t")) {
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      emit(c);
      i++;
      atCommand = false;
      continue;
    }
    if (dialect === "cmd") {
      if (atCommand && (/^rem(?:\s|$)/i.test(s.slice(i, i + 4)) || s.startsWith("::", i))) {
        const nl = s.indexOf("\n", i);
        i = nl === -1 ? s.length : nl;
        continue;
      }
    } else if (c === "#" && (last === "" || /[\s;&|()]/.test(last))) {
      const nl = s.indexOf("\n", i);
      i = nl === -1 ? s.length : nl;
      continue;
    }
    if (c === "\n") {
      emit(c);
      i++;
      arith = 0; // an unbalanced "((" does not hide heredocs on later lines
      atCommand = true;
      if (pending.length) {
        const h = heredocBodies(s, i, pending);
        bodies.push(...h.bodies);
        i = h.end;
        pending = [];
      }
      continue;
    }
    if (dialect === "posix") {
      if (c === "(") {
        if (arith > 0) arith++;
        else if (s[i + 1] === "(") {
          arith = 2;
          emit("((");
          i += 2;
          continue;
        }
      } else if (c === ")" && arith > 0) {
        arith--;
      } else if (c === "<" && s[i + 1] === "<" && arith === 0) {
        if (s[i + 2] === "<") {
          emit("<<<");
          i += 3;
          continue;
        }
        const h = heredocAt(s, i);
        if (h) {
          pending.push(h.heredoc);
          emit(` ${HEREDOC_WORD} `);
          i = h.end;
          continue;
        }
      }
    }
    emit(c);
    if (c === "&" || c === "|" || c === "(") atCommand = true;
    else if (c !== " " && c !== "\t" && c !== "@") atCommand = false;
    i++;
  }
  for (let n = 0; n < pending.length; n++) bodies.push(""); // a header line at the very end: empty bodies
  return { text: out, bodies };
}

/** A piece of prepared text: a segment (one or more simple commands) or an operator (; newline | || && ( )). */
type Piece = { seg: string } | { op: string };

/**
 * Prepared text split on ; && || | |& ( ) and newlines outside quotes, each operator kept as a piece of its own (|&
 * as |), so the reader can tell a subshell or a pipeline element from a command that runs in the current shell. In
 * POSIX text a backslash escapes the next character outside single quotes. One pass.
 */
function shellPieces(t: string, dialect: Dialect): Piece[] {
  const out: Piece[] = [];
  let cur = "";
  let quote: string | null = null;
  const flush = (): void => {
    const seg = cur.trim();
    if (seg) out.push({ seg });
    cur = "";
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "\\" && dialect === "posix" && quote !== "'" && i + 1 < t.length) {
      cur += c + t[i + 1];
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
    if (c === ";" || c === "\n" || c === "|" || (c === "&" && t[i + 1] === "&") || c === "(" || c === ")") {
      flush();
      if ((c === "|" || c === "&") && t[i + 1] === c) {
        out.push({ op: c + c });
        i++;
      } else if (c === "|" && t[i + 1] === "&") {
        out.push({ op: "|" });
        i++;
      } else out.push({ op: c });
      continue;
    }
    cur += c;
  }
  flush();
  return out;
}

/** The index of the ")" that closes the "(" at t[k], skipping quoted text and escapes, or -1. */
function closeParen(t: string, k: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = k; i < t.length; i++) {
    const c = t[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * The command texts the shell runs to build a word: `$(...)` inside double quotes and backtick spans outside single
 * quotes (an unquoted `$(...)` needs nothing: the splitter already cuts at its parentheses, as a subshell). One pass;
 * an unclosed span ends the scan.
 */
function substitutionBodies(t: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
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
    if (c === "`") {
      let j = i + 1;
      while (j < t.length && t[j] !== "`") j += t[j] === "\\" ? 2 : 1;
      if (j >= t.length) break;
      out.push(t.slice(i + 1, j).replace(/\\([`\\$])/g, "$1"));
      i = j;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "$" && t[i + 1] === "(" && t[i + 2] !== "(") {
        const j = closeParen(t, i + 1);
        if (j === -1) break;
        out.push(t.slice(i + 2, j));
        i = j;
      }
      continue;
    }
    if (c === "'" || c === '"') quote = c;
  }
  return out;
}

/** One simple command's words, and whether it runs in the background (`cmd &` in POSIX text: a subshell). */
interface SimpleCommand { words: string[]; bg: boolean }

/**
 * The commands of one segment, each as its words the way the shell reads them: quotes removed and joined to the rest
 * of their word (`--description="a b"` is one word), a backslash escape kept as its character (POSIX), and an unquoted
 * "&" that is not part of a redirection (`2>&1`, `&>`) ending a command (in POSIX text, a background one). In
 * PowerShell and cmd text WIN_BACKSLASH turns back into a backslash in every word.
 */
function commandsIn(seg: string, dialect: Dialect): SimpleCommand[] {
  const out: SimpleCommand[] = [{ words: [], bg: false }];
  const windows = dialect !== "posix";
  let word = "";
  // The last character added to word, tested instead of word itself (no test re-reads a growing word).
  let wordLast = "";
  let inWord = false;
  let quote: string | null = null;
  const add = (ch: string): void => {
    word += ch;
    wordLast = ch;
  };
  const end = (): void => {
    if (inWord) out[out.length - 1].words.push(windows ? word.replaceAll(WIN_BACKSLASH, "\\") : word);
    word = "";
    wordLast = "";
    inWord = false;
  };
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else add(c);
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < seg.length && /["\\$`]/.test(seg[i + 1])) add(seg[++i]);
      else add(c);
      continue;
    }
    if (c === "\\" && i + 1 < seg.length && ESCAPABLE.test(seg[i + 1])) {
      add(seg[++i]);
      inWord = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      continue;
    }
    if (/\s/.test(c)) {
      end();
      continue;
    }
    if (c === "&" && wordLast !== "<" && wordLast !== ">" && seg[i + 1] !== ">") {
      end();
      out[out.length - 1].bg = !windows;
      out.push({ words: [], bg: false });
      continue;
    }
    add(c);
    inWord = true;
  }
  end();
  return out.filter((c) => c.words.length > 0);
}

/** A simple command's words after its leading reserved words, env assignments and wrapper commands, with what they change. */
interface Unwrapped {
  /** The command that runs, then its arguments. */
  words: string[];
  /** `NAME=value` words in front of the command. */
  assigns: string[];
  /** The command does not see the exported environment (`env -i`, sudo and doas without -E). */
  clearEnv: boolean;
  /** Variables the command does not see (`env -u NAME`). */
  unset: Set<string>;
  /** The command runs as another user (sudo, doas), whose gcloud configuration is not the one set before. */
  otherUser: boolean;
}

/** Leading reserved words, env assignments and wrapper commands with their options removed. */
function unwrap(words: string[]): Unwrapped {
  const assigns: string[] = [];
  const unset = new Set<string>();
  let clearEnv = false, otherUser = false;
  let i = 0;
  while (i < words.length && RESERVED.has(words[i])) i++;
  while (i < words.length) {
    if (ENV_ASSIGN.test(words[i])) {
      assigns.push(words[i++]);
      continue;
    }
    const name = programName(words[i]);
    const spec = WRAPPERS[name];
    if (!spec) break;
    i++;
    let preserve = false;
    while (i < words.length && words[i].startsWith("-")) {
      const w = words[i];
      if (w === "-") {
        if (name !== "env") break;
        clearEnv = true; // `env -` is `env -i`
        i++;
        continue;
      }
      i++;
      if (w === "--") break;
      if (name === "env") {
        if (w === "-i" || w === "--ignore-environment") clearEnv = true;
        else if (w === "-u" || w === "--unset") {
          if (i < words.length) unset.add(words[i++]);
          continue;
        } else if (w.startsWith("--unset=")) unset.add(w.slice("--unset=".length));
        else if (/^-u./.test(w)) unset.add(w.slice(2));
      } else if ((name === "sudo" || name === "doas") && (w === "-E" || w.startsWith("--preserve-env"))) preserve = true;
      if (!w.includes("=") && spec.value.includes(w)) i++;
    }
    if (name === "sudo" || name === "doas") {
      otherUser = true;
      if (!preserve) clearEnv = true;
    }
    i += spec.positional;
  }
  return { words: words.slice(i), assigns, clearEnv, unset, otherUser };
}

/** Set (or with null, unset) one of the gcloud variables in an environment. */
function setEnv(e: GcloudEnv, name: string, value: string | null): void {
  if (name === ENV_ZONE) e.zone = value;
  else if (name === ENV_PROJECT) e.project = value;
  else if (name === ENV_CONFIG) e.otherConfig = value !== null; // another configuration: its defaults are not known
}

/** The environment a command runs with: the shell's (none with `env -i` or sudo), minus `env -u`, plus assignments in front. */
function commandEnv(env: GcloudEnv, u: Unwrapped): GcloudEnv {
  const e = u.clearEnv ? freshEnv() : { ...env };
  for (const n of u.unset) setEnv(e, n, null);
  for (const a of u.assigns) {
    const eq = a.indexOf("=");
    setEnv(e, a.slice(0, eq), a.slice(eq + 1));
  }
  return e;
}

/** The context of a shell a command starts (bash -c, a heredoc fed to sh): its environment; another user's configuration under sudo. */
function childContext(c: GcloudContext, u: Unwrapped): GcloudContext {
  return { env: commandEnv(c.env, u), config: u.otherUser ? { zone: null, project: null } : c.config };
}

/**
 * The value of the first option in names (`-c x`, case ignored) and everything after it, joined, with the index of
 * its first word; null when absent. `quoteSpaced` puts quotes back around words with whitespace when there are
 * several (cmd /c runs the rest of its line as written, so `--labels="a b"` stays one word, while one quoted command,
 * `cmd /c "a && b"`, loses its outer quotes); PowerShell joins its arguments with plain spaces and reads the result
 * again.
 */
function restAfter(words: string[], names: readonly string[], quoteSpaced: boolean): { text: string; from: number } | null {
  const k = words.findIndex((w, j) => j > 0 && names.includes(w.toLowerCase()));
  if (k <= 0 || k + 1 >= words.length) return null;
  const rest = words.slice(k + 1);
  return { text: (quoteSpaced && rest.length > 1 ? rest.map((w) => (/\s/.test(w) || w === "" ? `"${w}"` : w)) : rest).join(" "), from: k + 1 };
}

/**
 * How a POSIX shell (bash, sh, ...) gets its commands: the index of its -c text, else whether it reads them from
 * stdin (-s, or no script file operand; with a script file, stdin is that script's data).
 */
function shellInput(words: string[]): { command: number; stdin: boolean } {
  let s = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--" || w === "-") return { command: -1, stdin: s || i + 1 >= words.length };
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) return { command: i + 1 < words.length ? i + 1 : -1, stdin: false };
    if (/^[-+][A-Za-z]+$/.test(w)) {
      if (w[0] === "-" && w.includes("s")) s = true;
      if (/[oO]$/.test(w)) i++; // -o pipefail, +O extglob: the next word is a value
      continue;
    }
    if (w.startsWith("--")) {
      if (w === "--rcfile" || w === "--init-file") i++;
      continue;
    }
    return { command: -1, stdin: s };
  }
  return { command: -1, stdin: true };
}

/**
 * What reads a command text: hint says whether a text can matter at all (a segment that does not is never split into
 * words), and command sees every simple command, in order, with the context it runs in. nested holds the indexes of
 * the words the reader goes on to read as command text of their own (bash -c "<text>", cmd /c ...).
 */
interface Visitor {
  hint(text: string): boolean;
  command(u: Unwrapped, ctx: GcloudContext, nested: ReadonlySet<number>): void;
}

/**
 * Read one simple command: export and unset change the environment of the current shell; a nested shell's text
 * (`bash -c`, `powershell -Command`, `cmd /c`) and a heredoc body a POSIX shell reads as its commands (`bash <<EOF`,
 * `sh -s <<EOF`, or the body `cat <<EOF` writes into a pipe to such a shell, passed in as `fed`) are read one level
 * deeper, in the context of that shell; then the visitor sees the command. Returns the heredoc body this command
 * writes to its output (a plain `cat <<EOF`), for the next element of a pipeline, else null.
 */
function visitCommand(raw: string[], depth: number, ctx: GcloudContext, v: Visitor, heredocs: string[], fed: string | null): string | null {
  const u = unwrap(dropRedirects(raw));
  const words = u.words;
  if (!words.length) return null;
  const prog = programName(words[0]);
  const key = prog.toLowerCase();
  const nested = new Set<number>();
  const deeper = depth < MAX_DEPTH;
  if (prog === "export" || prog === "unset") {
    for (const w of words.slice(1)) {
      const eq = w.indexOf("=");
      if (prog === "unset") setEnv(ctx.env, w, null);
      else if (eq > 0) setEnv(ctx.env, w.slice(0, eq), w.slice(eq + 1));
    }
  } else if (SHELLS.has(key)) {
    const input = shellInput(words);
    // The last redirection of stdin wins: this command's own heredoc, else what the pipe brings.
    const stdin = heredocs.length ? heredocs[heredocs.length - 1] : fed;
    if (input.command > 0) {
      if (deeper) {
        nested.add(input.command);
        walkText(words[input.command], depth + 1, childContext(ctx, u), "posix", v);
      }
    } else if (input.stdin && stdin !== null && deeper && v.hint(stdin)) walkText(stdin, depth + 1, childContext(ctx, u), "posix", v);
  } else if (POWERSHELLS.has(key) || key === "cmd") {
    const rest = POWERSHELLS.has(key)
      ? restAfter(words, ["-command", "-c", "-com", "-comm", "-comma", "-comman"], false)
      : restAfter(words, ["/c", "/k"], true);
    if (rest && deeper) {
      for (let k = rest.from; k < words.length; k++) nested.add(k);
      walkText(rest.text, depth + 1, childContext(ctx, u), POWERSHELLS.has(key) ? "powershell" : "cmd", v);
    }
  }
  v.command(u, ctx, nested);
  return key === "cat" && words.length === 1 && heredocs.length ? heredocs[heredocs.length - 1] : null;
}

/**
 * Read a command text by the rules of its dialect, nested texts included: every simple command in order, each with
 * the context it runs in. A command in `( ... )` or an unquoted `$(...)`, an element of a pipeline (bash runs each in
 * a subshell) and a background command get a copy of the environment, so their exports do not reach later commands;
 * commands joined by ; && || and newlines share it. `gcloud config set` writes a file, so the configuration is shared
 * everywhere. `$(...)` inside double quotes and backticks are read after the rest, each in a copy.
 */
function walkText(text: string, depth: number, ctx: GcloudContext, dialect: Dialect, v: Visitor): void {
  const { text: t, bodies } = prepare(dialect === "posix" ? text : text.replaceAll("\\", WIN_BACKSLASH), dialect);
  const pieces = shellPieces(t, dialect);
  const scopes: GcloudContext[] = [ctx];
  let nextBody = 0;
  // A heredoc body a `cat` writes into the pipe to the next segment.
  let piped: string | null = null;
  let before: string[] = [];
  for (let p = 0; p < pieces.length; p++) {
    const piece = pieces[p];
    if ("op" in piece) {
      before.push(piece.op);
      if (piece.op === "(") scopes.push(subshell(scopes[scopes.length - 1]));
      else if (piece.op === ")" && scopes.length > 1) scopes.pop();
      continue;
    }
    const seg = piece.seg;
    const opsBefore = before;
    before = [];
    let marks = 0;
    for (let k = seg.indexOf(HEREDOC_MARK); k !== -1; k = seg.indexOf(HEREDOC_MARK, k + 1)) marks++;
    const segBodies = bodies.slice(nextBody, nextBody + marks);
    nextBody += marks;
    const fed = piped;
    piped = null;
    if (!v.hint(seg) && fed === null && !segBodies.some((b) => v.hint(b))) continue;
    const opsAfter: string[] = [];
    for (let q = p + 1; q < pieces.length; q++) {
      const next = pieces[q];
      if (!("op" in next)) break;
      opsAfter.push(next.op);
    }
    // A pipe after the last "(" before this segment, or before the first ")" after it: this segment is an element of
    // a pipeline (not a group that is one: the group's own copy covers that).
    const pipedIn = opsBefore.lastIndexOf("|") > opsBefore.lastIndexOf("(");
    const pipeOut = opsAfter.indexOf("|");
    const pipedOut = pipeOut !== -1 && (opsAfter.indexOf(")") === -1 || pipeOut < opsAfter.indexOf(")"));
    const top = scopes[scopes.length - 1];
    const segCtx = pipedIn || pipedOut ? subshell(top) : top;
    const cmds = commandsIn(seg, dialect);
    let bodyAt = 0;
    for (let n = 0; n < cmds.length; n++) {
      const c = cmds[n];
      let own = 0;
      for (const w of c.words) if (w === HEREDOC_WORD) own++;
      const heredocs = segBodies.slice(bodyAt, bodyAt + own);
      bodyAt += own;
      const output = visitCommand(c.words, depth, c.bg ? subshell(segCtx) : segCtx, v, heredocs, n === 0 ? fed : null);
      if (n === cmds.length - 1 && pipedOut) piped = output;
    }
  }
  if (dialect === "posix" && depth < MAX_DEPTH && (t.includes("`") || t.includes("$("))) {
    let n = 0;
    for (const body of substitutionBodies(t)) {
      if (!v.hint(body)) continue;
      if (++n > MAX_SUBSTITUTIONS) break;
      walkText(body, depth + 1, subshell(ctx), "posix", v);
    }
  }
}

/** If u runs `gcloud ... create`, its spec goes to out; `gcloud config set`, `unset` and `configurations activate` update ctx. */
function gcloudCommand(u: Unwrapped, ctx: GcloudContext, out: LeaseSpec[]): void {
  const words = u.words;
  if (programKey(words[0]) !== "gcloud") return;
  // Defaults: assignments in front of gcloud, then the exported environment it sees, then gcloud config.
  const env = commandEnv(ctx.env, u);
  let configNamed = false;
  const positional: string[] = [];
  let optionsEnded = false;
  let flagZone: string | null = null, flagProject: string | null = null;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (optionsEnded) {
      positional.push(w);
      continue;
    }
    if (w === "--") {
      optionsEnded = true;
      continue;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = eq === -1 ? w : w.slice(0, eq);
      if (name === "--help") return; // prints help, creates nothing
      let value: string | null = null;
      if (eq !== -1) value = w.slice(eq + 1);
      else if (!SWITCH_FLAGS.has(name) && !name.startsWith("--no-") && i + 1 < words.length && !words[i + 1].startsWith("-")) value = words[++i];
      if (value !== null && name === "--zone") flagZone = value;
      else if (value !== null && name === "--project") flagProject = value;
      else if (name === "--configuration") configNamed = true;
      continue;
    }
    if (w.length > 1 && w.startsWith("-")) {
      if (w === "-h") return;
      continue; // -q and other short switches
    }
    positional.push(w);
  }

  // Only the configuration the earlier `gcloud config set` wrote applies: not another named one, not another user's.
  const sameConfig = !configNamed && !u.otherUser && !env.otherConfig;
  let k = RELEASE_TRACKS.has(positional[0]) ? 1 : 0;
  if (positional[k] === "config") {
    if (positional[k + 1] === "configurations" && positional[k + 2] === "activate") {
      if (!u.otherUser) ctx.config.zone = ctx.config.project = null; // a different configuration: defaults not known
      return;
    }
    if (sameConfig && (positional[k + 1] === "set" || positional[k + 1] === "unset")) {
      // `gcloud config set compute/zone x` and `... project x` change the default for the commands after it.
      const key = positional[k + 2];
      const value = positional[k + 1] === "set" ? positional[k + 3] ?? null : null;
      if (key === "compute/zone") ctx.config.zone = value;
      else if (key === "project" || key === "core/project") ctx.config.project = value;
    }
    return;
  }

  if (positional[k] !== "compute") return;
  k += 1;
  let resource: LeaseSpec["resource"];
  if (positional[k] === "instances" && positional[k + 1] === "create") {
    resource = "instance";
    k += 2;
  } else if (positional[k] === "tpus" && positional[k + 1] === "tpu-vm" && positional[k + 2] === "create") {
    resource = "tpu";
    k += 3;
  } else return;

  const names = [...new Set(positional.slice(k).filter((n) => GCE_NAME.test(n)))];
  if (!names.length) return;
  const zone = flagZone ?? env.zone ?? (sameConfig ? ctx.config.zone : null);
  const project = flagProject ?? env.project ?? (sameConfig ? ctx.config.project : null);
  out.push({
    provider: "gcp",
    resource,
    names,
    zone: zone !== null && GCE_ZONE.test(zone) ? zone : null,
    project: project !== null && GCP_PROJECT.test(project) ? project : null,
  });
}

/** Every `gcloud ... create` in a command line, in order. */
function parseGcloudCreates(cmd: string): LeaseSpec[] {
  const out: LeaseSpec[] = [];
  if (typeof cmd !== "string" || cmd.length > SCAN_MAX_CHARS || !GCLOUD_HINT.test(cmd)) return out;
  // A segment can matter when it names gcloud (a create, a nested shell running one, `gcloud config`) or CLOUDSDK_
  // (an export or unset of a default); other segments are never split into words.
  walkText(cmd, 0, freshContext(), dialectOf(cmd), {
    hint: (t) => GCLOUD_HINT.test(t) || t.includes("CLOUDSDK_"),
    command: (u, ctx) => gcloudCommand(u, ctx, out),
  });
  return out;
}

/**
 * The first cloud resource a command line creates: `gcloud [global flags] [alpha|beta|preview] compute instances
 * create NAME [NAME...]` or `gcloud ... compute tpus tpu-vm create NAME`, with `--zone=x` or `--zone x` and
 * `--project=x` or `--project x` anywhere. When no flag names them, the zone and project come from
 * CLOUDSDK_COMPUTE_ZONE and CLOUDSDK_CORE_PROJECT assignments in front of gcloud, then from an earlier
 * `export CLOUDSDK_...=x` in the same shell (not one inside a subshell, a pipeline element or a background command,
 * and not when `env -i`, `env -u` or sudo hides it), then from an earlier `gcloud config set compute/zone x` (or
 * `project x`) of the same configuration and user (`--configuration`, CLOUDSDK_ACTIVE_CONFIG_NAME, `gcloud config
 * configurations activate` and sudo make it unknown). Words are read as the shell reads them (quotes joined to their
 * word, comments and heredoc bodies skipped). Reserved words in front (if, then, elif, else, do, while, until, !, {),
 * wrappers with their options (sudo -E, env -i, timeout 600, nice -n 10, nohup), a folder in front of gcloud (in any
 * letter case), redirections, other segments joined by && ; | & or a newline, line continuations, `bash -c
 * "<command>"`, `powershell -Command ...`, `cmd /c ...`, a heredoc a POSIX shell reads as its commands (`bash <<EOF`,
 * `sh -s <<EOF`, `cat <<EOF | bash`), and `$(...)` or backticks inside a word are handled. Names, zone and project
 * that do not match GCE_NAME, GCE_ZONE and GCP_PROJECT are dropped; null when no valid name is left, when the command
 * only asks for help, or when it is not one of these two creates. A command longer than 64 KB is not read at all
 * (null).
 */
export function parseGcloudCreate(cmd: string): LeaseSpec | null {
  return parseGcloudCreates(cmd)[0] ?? null;
}

/** Each notebook link in one word, as the sha256 of its normalized URL, added to out. */
function addColabLinks(word: string, out: Set<string>): void {
  for (const m of word.matchAll(COLAB_URL)) {
    const p = (m[1] ?? "").slice(0, COLAB_PATH_MAX).replace(/\/+$/, "");
    if (!COLAB_NOTEBOOK_PATH.test(p)) continue;
    out.add(crypto.createHash("sha256").update(`https://colab.research.google.com${p}`).digest("hex"));
  }
}

/** sha256 of every distinct Colab notebook URL in the words of a command text, in the order they are read. */
function colabMentions(text: string): string[] {
  if (typeof text !== "string" || text.length > SCAN_MAX_CHARS || !COLAB_HINT.test(text)) return [];
  const out = new Set<string>();
  walkText(text, 0, freshContext(), dialectOf(text), {
    hint: (t) => COLAB_HINT.test(t),
    command: (u, _ctx, nested) => {
      for (const a of u.assigns) addColabLinks(a, out);
      for (let i = 0; i < u.words.length; i++) {
        const w = u.words[i];
        if (nested.has(i) || MESSAGE_VALUE.test(w)) continue;
        if (MESSAGE_FLAGS.has(w)) {
          i++;
          continue;
        }
        addColabLinks(w, out);
      }
    },
  });
  return [...out];
}

/**
 * The sha256 (64 hex digits) of the first Colab notebook URL in a command line, or null. Only links that open a
 * notebook count (paths under /drive/, /github/, /gist/ or /notebooks/); the bare colab.research.google.com host or
 * a badge image is no notebook. The line is read as the shell reads it (see parseGcloudCreate), and a link counts in
 * any word of any command that runs, except: in a comment, in a heredoc body that is not read as commands (text being
 * written to a file), and in the value of a message option (`-m`, `--message`, `--body`, `--title`, as in `git commit
 * -m` or `gh pr create --body`). The URL is normalized first (https, lower-case host, no port, query, fragment or
 * trailing slash), so links to the same notebook give the same value. The URL itself is never returned. Text longer
 * than 64 KB is not read (null).
 */
export function colabMention(text: string): string | null {
  return colabMentions(text)[0] ?? null;
}

interface LeaseTarget { kind: WatchKind; target: WatchTarget }

/** Whether this session already has an active, unexpired lease watch for the same target. */
function activeLeaseExists(db: Db, session_id: string, t: LeaseTarget, now: number): boolean {
  if (t.kind === "colab_lease") {
    return !!stmt(db,
      `SELECT 1 FROM watches
        WHERE kind = 'colab_lease' AND status = 'active' AND expires_at > ? AND created_session_id = ?
          AND json_extract(target_json, '$.colab_url_sha') = ? LIMIT 1`,
    ).get(now, session_id, t.target.colab_url_sha ?? null);
  }
  return !!stmt(db,
    `SELECT 1 FROM watches
      WHERE kind = 'cloud_vm_lease' AND status = 'active' AND expires_at > ? AND created_session_id = ?
        AND json_extract(target_json, '$.resource') = ? AND json_extract(target_json, '$.zone') IS ?
        AND json_extract(target_json, '$.names') = ? AND json_extract(target_json, '$.project') IS ? LIMIT 1`,
  ).get(now, session_id, t.target.resource ?? null, t.target.zone ?? null, JSON.stringify(t.target.names ?? []), t.target.project ?? null);
}

/** Active, unexpired lease rows this session already has. */
function sessionLeaseCount(db: Db, session_id: string, now: number): number {
  const row = stmt(db,
    `SELECT COUNT(*) AS n FROM watches
      WHERE created_by = 'auto_watcher' AND created_session_id = ? AND status = 'active' AND expires_at > ?`,
  ).get(session_id, now) as { n: number };
  return Number(row.n);
}

/**
 * When the command of an event started: the event's own time (never later than now) minus how long the command ran.
 * The run time is the event's duration_ms, else the one stored with the event's row (ingest folds the call's started
 * row into it, engine/maintenance.ts foldStarted). With neither, the start is LEASE_UNKNOWN_START_MS before the event.
 */
function commandStart(db: Db, ev: ExecEventInput, event_id: number | null | undefined, at: number): number {
  const ended = Math.min(at, toMs(ev.ts, at));
  let ran: number | null = typeof ev.duration_ms === "number" && Number.isFinite(ev.duration_ms) && ev.duration_ms >= 0 ? Math.round(ev.duration_ms) : null;
  if (ran === null && typeof event_id === "number" && Number.isSafeInteger(event_id) && event_id > 0) {
    const row = stmt(db, "SELECT duration_ms FROM exec_events WHERE event_id = ?").get(event_id) as { duration_ms: number | null } | undefined;
    const kept = row?.duration_ms == null ? null : Number(row.duration_ms);
    if (kept !== null && Number.isFinite(kept) && kept >= 0) ran = kept;
  }
  return Math.max(1, ended - (ran === null ? LEASE_UNKNOWN_START_MS : Math.min(ran, LEASE_RUN_MAX_MS)));
}

/**
 * Register lease watches for one ingested event and return how many rows were added. Acts only on a `shell` or `git`
 * event (ingest labels a whole command line `git` when its first real segment is a git command, and the target is the
 * full command line either way) with status `ok` or `unconfirmed`, at most 30 minutes old (a backfilled or replayed
 * event is history, not a machine running now), whose command mentions "gcloud" (any letter case) and "create", or,
 * for a `shell` event only, a colab.research.google.com URL; every other event returns 0 before any parsing or SQL.
 * Each Google Cloud create becomes a cloud_vm_lease row (target { provider,
 * resource, names, zone, project, since_ms }; no zone when the command named none, so gcloud's default zone applies;
 * since_ms is when the command started, see commandStart: `event_id` names the stored row of this event, which holds
 * the run time when the event itself does not), and each
 * distinct Colab notebook URL a colab_lease row (target { colab_url_sha }). Rows go through addWatch only (D13):
 * created_by auto_watcher, created and wake session = the event's session, mission, repository and workstream from
 * that session's row, 7-day lifetime, polled every LEASE_POLL_MS. A target this session already has an active lease
 * for is skipped. At most 5 rows come from one event, and a session holds at most 10 active lease rows. Runs inside
 * the caller's transaction when there is one (ingestEvent) and opens its own otherwise. Never throws: a refused row
 * (a watch limit, an unknown session) is skipped and the rest are still tried.
 */
export function registerLeases(db: Db, ev: ExecEventInput, now: number, event_id?: number | null): number {
  try {
    if (gates.get(db)?.(now) === false) return 0;
    if (!ev || typeof ev !== "object" || (ev.kind !== "shell" && ev.kind !== "git") || (ev.status !== "ok" && ev.status !== "unconfirmed")) return 0;
    const cmd = ev.target;
    if (typeof cmd !== "string" || cmd.length === 0 || cmd.length > SCAN_MAX_CHARS) return 0;
    const maybeVm = GCLOUD_HINT.test(cmd) && cmd.includes("create");
    // A git line's Colab links are in its commit message (`git commit -m "... <link>"`), not a notebook being opened.
    const maybeColab = ev.kind === "shell" && COLAB_HINT.test(cmd);
    if (!maybeVm && !maybeColab) return 0;
    const session_id = ev.session_id;
    if (typeof session_id !== "string" || session_id.length === 0 || !Number.isFinite(now)) return 0;
    const at = Math.trunc(now);
    if (toMs(ev.ts, at) < at - LEASE_LIVE_WINDOW_MS) return 0;

    const targets: LeaseTarget[] = [];
    if (maybeVm) {
      const specs = parseGcloudCreates(cmd);
      // Read only for a command that did create something: every other command returns before any SQL.
      const since = specs.length ? commandStart(db, ev, event_id, at) : at;
      for (const spec of specs) {
        for (let i = 0; i < spec.names.length; i += NAMES_PER_ROW) {
          const target: WatchTarget = { provider: spec.provider, resource: spec.resource, names: spec.names.slice(i, i + NAMES_PER_ROW) };
          if (spec.zone !== null) target.zone = spec.zone;
          target.project = spec.project;
          target.since_ms = since;
          targets.push({ kind: "cloud_vm_lease", target });
        }
      }
    }
    if (maybeColab) for (const sha of colabMentions(cmd)) targets.push({ kind: "colab_lease", target: { colab_url_sha: sha } });
    // The same create twice in one command line is one lease.
    const unique = [...new Map(targets.map((t) => [JSON.stringify(t), t])).values()].slice(0, MAX_LEASES_PER_EVENT);
    if (!unique.length) return 0;

    return tx(db, () => {
      let added = 0;
      let held = sessionLeaseCount(db, session_id, at);
      for (const t of unique) {
        if (held >= MAX_LEASES_PER_SESSION) break;
        try {
          if (activeLeaseExists(db, session_id, t, at)) continue;
          addWatch(db, {
            kind: t.kind, target: t.target, created_by: "auto_watcher",
            created_session_id: session_id, wake_session_id: session_id, ttl_ms: LEASE_TTL_MS,
          }, at);
          added += 1;
          held += 1;
        } catch {
          // Refused (limit, unknown session) or failed: this row is skipped; the event itself must still be recorded.
        }
      }
      return added;
    });
  } catch {
    return 0;
  }
}
