// Programs that change the files of a checkout without naming each file as a path they write: formatter, fixer and
// generator runs (prettier --write, eslint --fix, gofmt -w, cargo fmt, black, `npm run format`), archives extracted
// with tar, unzip or gunzip, find -delete, and programs that write a file named by an option or a fixed operand or edit
// the files they name in place (optionWrites: curl -o, wget, sort -o, awk -i inplace, yq -i, ex, vim -es, sponge, ...).
// The Proof Gate (verify-gate.ts shellWritesTree) and the mode guard (mode-rules.ts shellTextCaps) read them from here,
// so a command the gate counts as a change to the code is also one the mode guard holds. Pure, with no imports: both
// of those modules load it.

/** Runners whose next word is the program they run (`npx prettier`, `bunx biome`), and package managers' exec forms. */
const RUNNERS: ReadonlySet<string> = new Set(["npx", "bunx", "pnpx"]);
const PM_EXEC: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);
/** A package script that formats, fixes or generates files (`npm run format`, `pnpm lint:fix`, `yarn codegen`). Not `lint`. */
const FIX_SCRIPT = /^(format|fmt|prettier|prettify|fix|codegen|generate|gen)(?:[:_-].*)?$|[:_-](fix|format|fmt|write|codegen|generate)$/i;
/** A part of a script name that says it only checks (`format:check`, `fmt-verify`, `codegen:diff`), unless it also says fix or write. */
const CHECK_SCRIPT_PART = /(^|[:_-])(check|verify|validate|test|ci|diff|dry-?run|lint)([:_-]|$)/i;
const WRITE_SCRIPT_PART = /(^|[:_-])(fix|write)([:_-]|$)/i;
/** Flags that make a formatter or fixer only report: with one of them it writes nothing. */
const CHECK_ONLY = /^(--check|--check-only|-c|--diff|--dry-run|--dryrun|--lint|--list-different|-l|--verify-no-changes|--check-formatted|-check)$/;

/** Programs that inflate a compressed file next to it (`gunzip a.ts.gz` writes a.ts, `unzstd a.ts.zst` too, R3-51). */
export const INFLATERS: ReadonlySet<string> = new Set(["gunzip", "bunzip2", "unxz", "unzstd", "unlzma", "uncompress"]);

/**
 * GNU tools installed with a `g` in front of their name (Homebrew's coreutils, findutils, sed, tar, grep, patch and
 * make on macOS: `grm`, `gcp`, `gfind`, `gtee`, `gsort`), each read as the tool it is. Every coreutils program is listed,
 * not only the ones a reader knows today, so a reader that learns a tool later reads its `g` form too (F1-26). A name
 * is listed only when the `g` form is that tool: `gzip`, `gunzip` and `gcc` are programs of their own.
 */
const GNU_PREFIXED: ReadonlySet<string> = new Set([
  // coreutils
  "garch", "gb2sum", "gbase32", "gbase64", "gbasename", "gbasenc", "gcat", "gchcon", "gchgrp", "gchmod", "gchown", "gchroot", "gcksum", "gcomm", "gcp",
  "gcsplit", "gcut", "gdate", "gdd", "gdf", "gdir", "gdircolors", "gdirname", "gdu", "gecho", "genv", "gexpand", "gexpr", "gfactor", "gfalse", "gfmt",
  "gfold", "ggroups", "ghead", "ghostid", "gid", "ginstall", "gjoin", "gkill", "glink", "gln", "glogname", "gls", "gmd5sum", "gmkdir", "gmkfifo",
  "gmknod", "gmktemp", "gmv", "gnice", "gnl", "gnohup", "gnproc", "gnumfmt", "god", "gpaste", "gpathchk", "gpinky", "gpr", "gprintenv", "gprintf",
  "gptx", "gpwd", "greadlink", "grealpath", "grm", "grmdir", "gruncon", "gseq", "gsha1sum", "gsha224sum", "gsha256sum", "gsha384sum", "gsha512sum",
  "gshred", "gshuf", "gsleep", "gsort", "gsplit", "gstat", "gstdbuf", "gstty", "gsum", "gsync", "gtac", "gtail", "gtee", "gtest", "gtimeout",
  "gtouch", "gtr", "gtrue", "gtruncate", "gtsort", "gtty", "guname", "gunexpand", "guniq", "gunlink", "guptime", "gusers", "gvdir", "gwc", "gwho",
  "gwhoami", "gyes",
  // findutils, sed, tar, grep, patch, make
  "gfind", "gxargs", "glocate", "gupdatedb", "gsed", "gtar", "ggrep", "gegrep", "gfgrep", "gpatch", "gmake",
]);

/** A program name with a GNU `g` prefix (GNU_PREFIXED) read as the tool it names: `grm` is `rm`. Any other name as it is. */
export function gnuBase(name: string): string {
  return GNU_PREFIXED.has(name) ? name.slice(1) : name;
}

/**
 * A program word as the readers compare it: the name after the last / or \ (a Windows path names its program with
 * backslashes), without a Windows program suffix (.exe, .cmd, .bat, .com, .ps1), in lower case (Windows and PowerShell
 * names ignore case; on Linux a name in other letters is taken for the program too, which can only flag more), and a
 * GNU tool's `g` prefix dropped (gnuBase: `grm` is `rm`).
 */
export function programName(word: string): string {
  return gnuBase(word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, ""));
}

/** The program and its arguments after runners (`npx`, `pnpm exec`, `python -m`); null when nothing is run. */
export function unwrapRunner(toks: readonly string[]): { prog: string; args: string[] } | null {
  let t = [...toks];
  for (let guard = 0; guard < 4 && t.length; guard++) {
    const prog = programName(t[0]);
    if (RUNNERS.has(prog)) t = t.slice(1);
    else if (PM_EXEC.has(prog) && /^(exec|dlx|x)$/.test(t[1] ?? "")) t = t.slice(2);
    else if (/^python[0-9.]*$/.test(prog) && t[1] === "-m") t = t.slice(2);
    else break;
    while (t.length && t[0].startsWith("-")) t = t.slice(1);
  }
  if (!t.length) return null;
  return { prog: programName(t[0]), args: t.slice(1) };
}

/**
 * Whether a formatter, fixer or generator run rewrites files: prettier --write, eslint/stylelint/standard --fix,
 * biome with --write/--apply/--fix, black, isort, rustfmt, swiftformat, ruff format (unless a check-only flag), ruff
 * --fix, gofmt/goimports -w, clang-format/autopep8/yapf -i, ktlint -F, rubocop -a/-A, php-cs-fixer fix, dprint fmt,
 * `go fmt`, `cargo fmt|fix|clippy --fix`, `deno fmt`, `terraform fmt`, `dotnet format`, `mix format`, and a package
 * script whose name says it formats, fixes or generates (FIX_SCRIPT) and not that it only checks (`format:check`).
 * Best effort: a script with another name is not seen.
 */
export function fixerWrites(prog: string, args: readonly string[]): boolean {
  const has = (re: RegExp) => args.some((a) => re.test(a));
  const checkOnly = has(CHECK_ONLY);
  const sub = args.find((a) => !a.startsWith("-")) ?? "";
  switch (prog) {
    case "prettier": return has(/^(--write|-w)$/);
    case "eslint": case "stylelint": case "standard": case "xo": return has(/^--fix(-dry-run)?$/) && !has(/^--fix-dry-run$/);
    case "biome": return has(/^(--write|--apply|--apply-unsafe|--fix|--unsafe)$/);
    case "black": case "isort": case "rustfmt": case "swiftformat": case "autoflake": return !checkOnly;
    case "ruff": return (sub === "format" && !checkOnly) || has(/^--fix$/);
    case "gofmt": case "goimports": return has(/^-[a-z]*w/);
    case "clang-format": case "autopep8": case "yapf": return has(/^(-i|--in-place)$/);
    case "ktlint": return has(/^(-F|--format)$/);
    case "rubocop": return has(/^(-a|-A|--autocorrect|--autocorrect-all|--auto-correct|--auto-correct-all|--fix-layout|-x)$/);
    case "php-cs-fixer": return sub === "fix" && !checkOnly;
    case "dprint": return sub === "fmt";
    case "go": return sub === "fmt" || sub === "generate";
    case "cargo": return (sub === "fmt" && !checkOnly) || sub === "fix" || (sub === "clippy" && has(/^--fix$/));
    case "deno": case "terraform": case "tofu": case "mix": return (sub === "fmt" || sub === "format") && !checkOnly;
    case "dotnet": return sub === "format" && !checkOnly;
    // Search-and-replace rewriters (R3-51): fastmod rewrites what it matches (asking first unless --accept-all, and an
    // agent may answer), comby with -i / -in-place, ast-grep (or sg) with -U / --update-all or -i / --interactive.
    case "fastmod": return !has(/^(--help|-h|--version|-V)$/);
    case "comby": return has(/^--?(i|in-place)$/);
    case "ast-grep": case "sg": return has(/^(-U|--update-all|-i|--interactive)$/);
    case "npm": case "pnpm": case "yarn": case "bun": {
      // `npm run format`, `pnpm run lint:fix`, `yarn format`, `pnpm codegen` (a script run without `run`).
      const words = args.filter((a) => !a.startsWith("-"));
      const script = words[0] === "run" || words[0] === "run-script" ? words[1] : prog === "npm" ? undefined : words[0];
      return typeof script === "string" && FIX_SCRIPT.test(script) && (!CHECK_SCRIPT_PART.test(script) || WRITE_SCRIPT_PART.test(script));
    }
    default: return false;
  }
}

/**
 * The files a fixer run names (fixerWrites true): the words that are not options, for the formatters that take files
 * (`prettier --write docs/a.md`). Empty for the ones run by a subcommand (`cargo fmt`, `go fmt`, `npm run format`) and
 * for a run that names none: what they rewrite is not known from the line.
 */
export function fixerPaths(prog: string, args: readonly string[]): string[] {
  // The rewriters take a pattern and a replacement before their paths, and walk the folder when none is named: what
  // they rewrite is not known from the line.
  if (/^(ruff|php-cs-fixer|dprint|go|cargo|deno|terraform|tofu|mix|dotnet|npm|pnpm|yarn|bun|fastmod|comby|ast-grep|sg)$/.test(prog)) return [];
  return args.filter((a) => !a.startsWith("-") && a !== "" && !a.includes("="));
}

/** Whether a tar run extracts (`tar -xf a.tar`, `tar xzf a.tgz`, `tar --extract`, `tar --get`). */
export function tarExtracts(args: readonly string[]): boolean {
  return /^[A-Za-z]*x[A-Za-z]*$/.test(args[0] ?? "") || args.some((a) => /^--(extract|get)$/.test(a) || /^-[A-Za-z]*x/.test(a));
}

/** The 7-Zip programs. */
const SEVEN_ZIP: ReadonlySet<string> = new Set(["7z", "7za", "7zr", "7zz"]);

/**
 * Whether a run extracts or copies files it cannot name into a folder (extractDir names it), as `unzip` and `tar -x` do
 * (R3-51): tar and bsdtar with -x, 7-Zip's x and e, unar, pax -r (and -rw, which copies into its last operand), cpio -i
 * (and -p, which copies into its operand). unzip is read by each caller itself.
 */
export function archiveExtracts(prog: string, args: readonly string[]): boolean {
  if (prog === "tar" || prog === "bsdtar") return tarExtracts(args);
  if (SEVEN_ZIP.has(prog)) return args[0] === "x" || args[0] === "e";
  if (prog === "unar") return !args.some((a) => /^-(h|help|v|version)$/.test(a));
  if (prog === "pax") return args.some((a) => /^-[A-Za-z]*r/.test(a));
  if (prog === "cpio") return cpioExtracts(args);
  return false;
}

/** cpio's short options that take a value: the rest of their cluster is that value (`-Hustar`, `-Farchive`). */
const CPIO_VALUES: ReadonlySet<string> = new Set(["C", "D", "E", "F", "H", "I", "M", "O", "R"]);

/**
 * Whether a cpio run extracts (-i, --extract) or copies into a folder (-p, --pass-through). With -t (--list) it only
 * prints the archive's table of contents (`cpio -it < a.cpio`, the usual way to list one), so it writes nothing (F1-55).
 * A short option's attached value is not read for letters (`-Hustar` holds no -t).
 */
export function cpioExtracts(args: readonly string[]): boolean {
  const modes = new Set<string>();
  for (const a of args) {
    if (a === "--") break;
    if (a === "--extract") modes.add("i");
    else if (a === "--pass-through") modes.add("p");
    else if (a === "--list") modes.add("t");
    else if (/^-[A-Za-z]/.test(a)) {
      for (const c of a.slice(1)) {
        modes.add(c);
        if (CPIO_VALUES.has(c)) break;
      }
    }
  }
  return (modes.has("i") || modes.has("p")) && !modes.has("t");
}

/**
 * The folder an archive is extracted into, as written: tar's -C / --directory, unzip's -d (the last one given), or
 * undefined when none is named (the folder it runs in).
 */
export function extractDir(prog: string, args: readonly string[]): string | undefined {
  let dir: string | undefined;
  // 7-Zip's -o takes its folder attached (`-osrc`); unar's -o / -output-directory; cpio's -D / --directory; pax -rw
  // and cpio -p copy into their last operand (R3-51).
  if (SEVEN_ZIP.has(prog)) return args.filter((a) => /^-o./.test(a)).map((a) => a.slice(2)).at(-1);
  if (prog === "unar") {
    for (let i = 0; i < args.length; i++) if (args[i] === "-o" || args[i] === "-output-directory" || args[i] === "--output-directory") dir = args[++i] ?? "";
    return dir;
  }
  if (prog === "pax") {
    if (!args.some((a) => /^-[A-Za-z]*w/.test(a))) return undefined;
    return args.filter((a) => !a.startsWith("-")).at(-1);
  }
  if (prog === "cpio") {
    if (args.some((a) => /^-[A-Za-z]*p/.test(a) || a === "--pass-through")) return args.filter((a) => !a.startsWith("-")).at(-1);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-D" || args[i] === "--directory") dir = args[++i] ?? "";
      else if (args[i].startsWith("--directory=")) dir = args[i].slice("--directory=".length);
    }
    return dir;
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (prog === "unzip") {
      if (a === "-d") dir = args[++i] ?? "";
      else if (/^-d./.test(a)) dir = a.slice(2);
      continue;
    }
    if (a === "-C" || a === "--directory") dir = args[++i] ?? "";
    else if (a.startsWith("--directory=")) dir = a.slice("--directory=".length);
    else if (/^-C./.test(a)) dir = a.slice(2);
  }
  return dir;
}

/** Whether a find run deletes what it matches (`-delete`). */
export function findDeletes(args: readonly string[]): boolean {
  return args.some((a) => a === "-delete");
}

/** The start folders a find run names (the words before its first test, option or `(`/`!`), `.` when none. */
export function findRoots(args: readonly string[]): string[] {
  const roots: string[] = [];
  for (const a of args) {
    if (a.startsWith("-") || a === "(" || a === "!" || a === "\\(" || a === "\\!") {
      // find's own options before the roots (-H, -L, -P, -E, -X, -s, -x, -f path) are not tests.
      if (!roots.length && /^-[HLPEXsdx]+$/.test(a)) continue;
      break;
    }
    roots.push(a);
  }
  return roots.length ? roots : ["."];
}

/**
 * PowerShell cmdlets that write, copy, move, rename or delete the files they name, their aliases, and cmd.exe's file
 * built-ins (all compared in lower case, programName). The Proof Gate (verify-gate.ts writesNoCode) and the mode guard
 * (mode-rules.ts shellTextCaps, R2-15) read them from here.
 */
export const PS_WRITERS: ReadonlySet<string> = new Set([
  "set-content", "add-content", "out-file", "clear-content", "copy-item", "move-item", "remove-item", "new-item", "rename-item",
  "sc", "ac", "clc", "cpi", "copy", "mi", "move", "ri", "del", "erase", "rd", "ni", "rni", "ren", "rename", "xcopy", "robocopy", "mklink",
]);
/** The ones that only delete what they name (a deletion in build output is harmless, as for rm). */
export const PS_DELETERS: ReadonlySet<string> = new Set(["remove-item", "ri", "del", "erase", "rd"]);
/** The ones that write only their destination: -Destination, else the last path (the others are read). */
export const PS_COPIERS: ReadonlySet<string> = new Set(["copy-item", "cpi", "copy", "xcopy"]);
/** The ones that move or rename what they name: each source goes as a whole, with everything under it. */
export const PS_MOVERS: ReadonlySet<string> = new Set(["move-item", "mi", "move", "rename-item", "rni", "ren", "rename"]);
/** PowerShell parameters (by any prefix of two letters or more) whose value is text, not a path. */
const PS_TEXT_PARAMS = ["value", "inputobject", "encoding", "itemtype", "filter", "include", "exclude", "stream", "delimiter", "width"];

/**
 * The paths a PowerShell or cmd.exe writer names: every word that is not a parameter name, with `-Name:value` read as
 * its value, less the values of text parameters (PS_TEXT_PARAMS: `-Value 'x'`); for a copier only the destination. A
 * positional value (`Set-Content src/a.ts 'text'`) stays in: it is not a code file by name, so it changes nothing,
 * unless it looks like one (fail closed). A cmd.exe switch (`/s`, `/q`, `/Y`) is not a path.
 */
export function psWrittenPaths(prog: string, args: readonly string[]): string[] {
  const words: string[] = [];
  let dest: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^\/[A-Za-z?](?::\S*)?$/.test(a) && !PS_WRITER_LONG.test(prog)) continue;
    const param = /^-([A-Za-z]+)(?::(.*))?$/s.exec(a);
    if (!param) {
      words.push(a);
      continue;
    }
    const name = param[1].toLowerCase();
    const value = param[2] !== undefined ? param[2] : null;
    const text = name.length >= 2 && PS_TEXT_PARAMS.some((p) => p.startsWith(name));
    const destination = name.length >= 2 && "destination".startsWith(name);
    if (text) {
      if (value === null) i++;
      continue;
    }
    if (destination) {
      dest = value ?? args[i + 1] ?? "";
      if (value === null) i++;
      continue;
    }
    if (value !== null && value !== "") words.push(value);
  }
  if (PS_COPIERS.has(prog)) return dest !== null ? [dest] : words.slice(-1);
  return dest !== null ? [...words, dest] : words;
}

/** A PowerShell cmdlet by its full verb-noun name (`remove-item`): never another program's name. */
const PS_WRITER_LONG = /^[a-z]+-[a-z]+$/;

/**
 * Whether a PS_WRITERS name is read as a writer where the line is not known to be Windows: a full cmdlet name always;
 * a short alias or cmd.exe built-in (`del`, `ri`, `sc`, `ren`) only on Windows, where another program of that name
 * (Ruby's `ri`, the accounting `ac`) is not what runs. `args`: a run of `sc` that is Windows' Service Control (scService)
 * is no writer.
 */
export function psWriterName(prog: string, windows: boolean, args: readonly string[] = []): boolean {
  return psWriterRun(prog, args) && (windows || PS_WRITER_LONG.test(prog));
}

/** Whether one run of `prog` is a PS_WRITERS writer: any of them, except `sc` run as Service Control (scService, R3-60). */
export function psWriterRun(prog: string, args: readonly string[]): boolean {
  return PS_WRITERS.has(prog) && !(prog === "sc" && scService(args));
}

/** The verbs of Windows' Service Control program (`sc.exe query align-d`). */
const SC_VERBS: ReadonlySet<string> = new Set([
  "query", "queryex", "start", "pause", "interrogate", "continue", "stop", "config", "description", "failure", "failureflag", "sidtype", "privs",
  "managedaccount", "qc", "qdescription", "qfailure", "qfailureflag", "qsidtype", "qprivs", "qtriggerinfo", "qpreferrednode", "qmanagedaccount",
  "qprotection", "quserservice", "delete", "create", "control", "sdshow", "sdset", "showsid", "triggerinfo", "preferrednode", "getdisplayname",
  "getkeyname", "enumdepend", "boot", "lock", "querylock",
]);

/**
 * Whether an `sc` run is Windows' Service Control (sc.exe; in cmd.exe and PowerShell 7 `sc` is that program), not
 * Windows PowerShell 5.1's Set-Content alias: its first word, after an optional `\\server`, is one of its verbs (`sc
 * query align-d`, `sc.exe \\host stop x`). programName drops `.exe`, so `sc.exe` and `sc` are read alike: a Set-Content
 * of a file named after one of those verbs is not read as a write (a file with no extension, never a source file by
 * name).
 */
export function scService(args: readonly string[]): boolean {
  // `\\server` (one backslash is left when a POSIX reading took the other as an escape).
  const first = args[0]?.startsWith("\\") ? args[1] : args[0];
  return first !== undefined && SC_VERBS.has(first.toLowerCase());
}

/** What optionWrites found one program run writes. */
export interface OptionWrites {
  /** Files it writes, as written (relative to the folder it runs in). */
  readonly paths: string[];
  /** Folders it writes files into whose names are not on the line (`wget URL`, `curl -O URL`, `split`), as written; "" for the folder it runs in. */
  readonly folders: string[];
  /** It may write files Align cannot name (an editor run by script, an in-place edit with no file named). */
  readonly unknown: boolean;
}

/** Each option of a short-option group (`-sSLo`) or a long option, with its value when it takes one (attached or the next word). */
interface OptionRead {
  readonly name: string;
  readonly value: string | null;
}

/**
 * The options and operands of one run read the GNU way: `--name=value`, `--name value` for a long option in `longValues`,
 * a short-option group whose letters in `shortValues` take the rest of the group or the next word (`-o file`, `-ofile`,
 * `-sSLo file`), and `--` ending the options. `singleDash`: words like `-out` and `-keyout` are single options (openssl, xxd).
 */
function readOptions(args: readonly string[], shortValues: string, longValues: ReadonlySet<string>, singleDash: ReadonlySet<string> = new Set()): { opts: OptionRead[]; operands: string[] } {
  const opts: OptionRead[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (singleDash.has(a)) {
      opts.push({ name: a, value: args[i + 1] ?? "" });
      i++;
      continue;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq > 0) opts.push({ name: a.slice(0, eq), value: a.slice(eq + 1) });
      else if (longValues.has(a)) opts.push({ name: a, value: args[++i] ?? "" });
      else opts.push({ name: a, value: null });
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const flag = `-${a[j]}`;
        if (shortValues.includes(a[j])) {
          opts.push({ name: flag, value: a.slice(j + 1) || (args[++i] ?? "") });
          break;
        }
        opts.push({ name: flag, value: null });
      }
      continue;
    }
    operands.push(a);
  }
  return { opts, operands };
}

const valuesOf = (opts: readonly OptionRead[], ...names: string[]): string[] => opts.filter((o) => names.includes(o.name) && o.value !== null).map((o) => o.value as string);
const hasOpt = (opts: readonly OptionRead[], ...names: string[]): boolean => opts.some((o) => names.includes(o.name));
/** A file operand that is a stream, not a file (`-` is stdin or stdout). */
const realFile = (p: string): boolean => p !== "" && p !== "-";
const set = (...s: string[]): ReadonlySet<string> => new Set(s);
/** An scp or sftp operand on another host (`host:path`, `user@host:path`, `scp://host/path`), not a Windows drive. */
const remotePath = (p: string): boolean => /^[a-z]+:\/\//i.test(p) || (/^[^/\\]*:/.test(p) && !/^[A-Za-z]:[\\/]/.test(p));

/** Options of the cloud storage CLIs that take a value (aws, gsutil, gcloud): the words after them are not operands. */
const CLOUD_VALUES = set("--profile", "--region", "--endpoint-url", "--exclude", "--include", "--acl", "--storage-class", "--sse", "--sse-kms-key-id",
  "--content-type", "--cache-control", "--content-disposition", "--content-encoding", "--content-language", "--expires", "--metadata", "--metadata-directive",
  "--grants", "--website-redirect", "--expected-size", "--page-size", "--request-payer", "--source-region", "--output", "--query", "--color", "--cli-read-timeout",
  "--cli-connect-timeout", "--ca-bundle", "--project", "--account", "--configuration", "--billing-project", "--impersonate-service-account", "--verbosity", "--format",
  "--log-http", "--trace-token", "--exclude-name-pattern", "--include-name-pattern", "--storage-class-override", "--additional-headers");

/** The operands of an aws, gsutil or gcloud run, without options and their values (gsutil's -o, -h and -p take one). */
function cloudOperands(prog: string, args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      if (!a.includes("=") && CLOUD_VALUES.has(a)) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (prog === "gsutil" && /^-[ohuixz]$/.test(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * One parameter of a PowerShell cmdlet: its name (lower case), the fewest letters PowerShell takes for it, and the key
 * psRead files its value under (null for a switch, which takes no value).
 */
type PsParam = readonly [name: string, min: number, key: string | null];
const PS_PATH_ALIASES: readonly PsParam[] = [["literalpath", 1, "src"], ["pspath", 3, "src"], ["lp", 2, "src"]];
const PS_ARCHIVE_PARAMS: readonly PsParam[] = [["path", 3, "src"], ...PS_PATH_ALIASES, ["destinationpath", 1, "dest"], ["compressionlevel", 1, "level"],
  ["force", 1, null], ["update", 1, null], ["passthru", 3, null]];
const PS_TEE_PARAMS: readonly PsParam[] = [["filepath", 1, "file"], ["path", 2, "file"], ["literalpath", 1, "file"], ["pspath", 3, "file"], ["lp", 2, "file"],
  ["inputobject", 1, "input"], ["encoding", 1, "encoding"], ["variable", 1, "variable"], ["append", 1, null]];
const PS_WEB_PARAMS: readonly PsParam[] = [["outfile", 4, "file"]];
const PS_EXPORT_PARAMS: readonly PsParam[] = [["path", 1, "file"], ["literalpath", 1, "file"], ["pspath", 3, "file"], ["lp", 2, "file"], ["inputobject", 1, "input"],
  ["delimiter", 1, "delimiter"], ["encoding", 1, "encoding"], ["quotefields", 2, "quote"], ["usequotes", 2, "quote"], ["depth", 2, "depth"]];

/**
 * The parameters of one PowerShell cmdlet run (`-Name value`, `-Name:value`, any prefix PowerShell takes for a known
 * name) and its positional words. A parameter it does not know is read as a switch, so a value after one is a
 * positional (fail closed: it may be read as a path).
 */
function psRead(args: readonly string[], params: readonly PsParam[]): { values: Map<string, string>; positionals: string[] } {
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^-([A-Za-z]+)(?::(.*))?$/s.exec(args[i]);
    if (!m) {
      positionals.push(args[i]);
      continue;
    }
    const n = m[1].toLowerCase();
    const p = params.find(([full, min]) => n.length >= min && full.startsWith(n));
    if (!p || p[2] === null) continue;
    const v = m[2] !== undefined && m[2] !== "" ? m[2] : args[++i];
    if (v !== undefined && !values.has(p[2])) values.set(p[2], v);
  }
  return { values, positionals };
}

/** Editors that run commands on the files they name (vi, vim, nvim, ex, ed): options that take a value. */
const EDITOR_SHORT = "cSuUiTsWwtq";
const EDITOR_LONG = set("--cmd", "--servername", "--remote", "--startuptime", "--listen");
/** Compressors that replace (or, with -k or zstd, keep) the file they name with a compressed one beside it. */
const COMPRESSORS: ReadonlySet<string> = new Set(["gzip", "bzip2", "xz", "lzma", "zstd", "pigz", "pbzip2", "lz4"]);

/**
 * The files one program run writes through an option or a fixed operand, or edits in place, or null when `prog` is not
 * such a writer (or this run writes nothing): curl's -o/--output, -O (a file named from the URL), --output-dir,
 * -D/--dump-header, -c/--cookie-jar, --trace and kin; wget's file (-O, or one named from the URL in the folder it runs
 * in or -P), -o/-a logs; sort -o; iconv -o; base64 -o (macOS); openssl -out/-keyout; uniq's and xxd's second operand;
 * split and csplit (files in the prefix's folder); awk/gawk -i inplace and yq -i (the files after the program text);
 * sd (in place unless -p); sponge's file; vi, vim, nvim, ex and ed (every file named, and any file when commands are
 * given: -c, +cmd, -s, -S, ex mode and ed read their commands where Align cannot see what they write); gzip and the
 * other compressors on the files they name (unless they write to stdout, test or list). `-` (a stream) is no file.
 * Also (R3-51): scp's and sftp's local destination; aws s3, gsutil and gcloud storage cp, mv, sync and rsync to a local
 * destination (and a local source a move takes away); docker, podman and kubectl cp to a local destination; gh release
 * download (-O, -D, or the folder it runs in) and gh run download (-D or that folder); tar and bsdtar -c, -r, -u, -A
 * and --delete on the archive -f names; zip's archive; 7-Zip's archive for a, u, d and rn; pax -w -f; cpio -o -O/-F;
 * script's typescript file; shuf -o; gpg -o.
 * Best effort (PLAN "Known limits" 7): a script or an interpreter one-liner that writes a file is not seen.
 */
export function optionWrites(prog: string, args: readonly string[]): OptionWrites | null {
  const out = (paths: string[], folders: string[] = [], unknown = false): OptionWrites | null =>
    paths.length || folders.length || unknown ? { paths: paths.filter(realFile), folders, unknown } : null;
  switch (prog) {
    case "curl": {
      const { opts } = readOptions(args, "AbcCdDeEFHKmoPQrtTuUwxXyYz", set("--output", "--output-dir", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--libcurl",
        "--etag-save", "--stderr", "--hsts", "--alt-svc", "--url", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--header", "--request", "--user", "--form",
        "--upload-file", "--config", "--cookie", "--referer", "--user-agent", "--write-out", "--max-time", "--proxy", "--range", "--cert", "--key", "--cacert"));
      const dir = valuesOf(opts, "--output-dir").at(-1);
      const paths = valuesOf(opts, "-o", "--output", "-D", "--dump-header", "-c", "--cookie-jar", "--trace", "--trace-ascii", "--libcurl", "--etag-save", "--stderr", "--hsts", "--alt-svc")
        .map((p) => (dir && realFile(p) && !p.startsWith("/") && !p.startsWith("~") && valuesOf(opts, "-o", "--output").includes(p) ? `${dir.replace(/\/+$/, "")}/${p}` : p));
      const remoteName = hasOpt(opts, "-O", "--remote-name", "--remote-name-all", "-J", "--remote-header-name");
      return out(paths, remoteName ? [dir ?? ""] : []);
    }
    case "wget":
    case "wget2": {
      const { opts } = readOptions(args, "eoaiBtOTwQPUlARDIX", set("--output-document", "--directory-prefix", "--output-file", "--append-output", "--input-file", "--execute",
        "--tries", "--timeout", "--wait", "--quota", "--user-agent", "--level", "--accept", "--reject", "--domains", "--include-directories", "--exclude-directories", "--base",
        "--header", "--post-data", "--post-file", "--user", "--password"));
      const docs = valuesOf(opts, "-O", "--output-document");
      const logs = valuesOf(opts, "-o", "--output-file", "-a", "--append-output");
      const spider = hasOpt(opts, "--spider");
      const folder = !docs.length && !spider ? [valuesOf(opts, "-P", "--directory-prefix").at(-1) ?? ""] : [];
      return out([...docs, ...logs], folder);
    }
    case "sort":
      return out(valuesOf(readOptions(args, "kotST", set("--output", "--key", "--field-separator", "--buffer-size", "--temporary-directory", "--files0-from",
        "--batch-size", "--parallel", "--compress-program", "--random-source")).opts, "-o", "--output"));
    case "iconv":
      return out(valuesOf(readOptions(args, "fto", set("--output", "--from-code", "--to-code")).opts, "-o", "--output"));
    case "base64":
      return out(valuesOf(readOptions(args, "biow", set("--output", "--input", "--break", "--wrap")).opts, "-o", "--output"));
    case "openssl": {
      const { opts } = readOptions(args, "", set(), set("-out", "-keyout", "-in", "-inkey", "-passin", "-passout", "-config", "-subj", "-days", "-key", "-CA", "-CAkey"));
      return out(valuesOf(opts, "-out", "-keyout"));
    }
    case "uniq":
      return out(readOptions(args, "fsw", set("--skip-fields", "--skip-chars", "--check-chars", "--group", "--all-repeated")).operands.slice(1, 2));
    case "xxd":
      return out(readOptions(args, "cglosn", set(), set("-cols", "-groupsize", "-len", "-offset", "-seek", "-name")).operands.slice(1, 2));
    case "split":
    case "csplit": {
      const r = readOptions(args, prog === "split" ? "abClnt" : "bfn", set("--suffix-length", "--bytes", "--line-bytes", "--lines", "--number", "--separator", "--additional-suffix",
        "--filter", "--prefix", "--suffix-format", "--digits"));
      // The files are the prefix with a suffix: split's second operand, csplit's -f (default `x`/`xx` where it runs).
      const prefix = prog === "split" ? r.operands[1] : valuesOf(r.opts, "-f", "--prefix").at(-1);
      const folder = prefix === undefined || !prefix.includes("/") ? "" : prefix.slice(0, prefix.lastIndexOf("/") + 1);
      return out([], [folder], valuesOf(r.opts, "--filter").length > 0);
    }
    case "awk":
    case "gawk": {
      const r = readOptions(args, "FvfiIleEW", set("--field-separator", "--assign", "--file", "--include", "--load", "--source", "--exec"));
      const inplace = valuesOf(r.opts, "-i", "--include").some((v) => /(^|\/)inplace(\.awk)?$/.test(v));
      if (!inplace) return null;
      // The program text is the first operand unless -f, -e or -E gave it; `var=value` operands are assignments.
      const given = hasOpt(r.opts, "-f", "--file", "-e", "--source", "-E", "--exec");
      const files = (given ? r.operands : r.operands.slice(1)).filter((f) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(f));
      return out(files, [], !files.length);
    }
    case "yq": {
      const r = readOptions(args, "IopsCMPnNe", set("--indent", "--output-format", "--input-format", "--split-exp", "--from-file", "--expression", "--front-matter", "--xml-attribute-prefix"));
      if (!hasOpt(r.opts, "-i", "--inplace", "--in-place")) return null;
      const ops = ["e", "eval", "ea", "eval-all"].includes(r.operands[0] ?? "") ? r.operands.slice(1) : r.operands;
      const files = hasOpt(r.opts, "--from-file", "--expression") ? ops : ops.slice(1);
      return out(files, [], !files.length || hasOpt(r.opts, "-s", "--split-exp"));
    }
    case "sd": {
      const r = readOptions(args, "fn", set("--flags", "--max-replacements"));
      if (hasOpt(r.opts, "-p", "--preview")) return null;
      return out(r.operands.slice(2));
    }
    case "sponge":
      return out(readOptions(args, "", set()).operands.slice(0, 1), [], false);
    case "vi":
    case "vim":
    case "nvim":
    case "view":
    case "ex":
    case "ed":
    case "red": {
      const words = args.filter((a) => !a.startsWith("+"));
      const r = readOptions(words, EDITOR_SHORT, EDITOR_LONG);
      if (hasOpt(r.opts, "--version", "--help", "-h")) return null;
      const scripted = prog === "ex" || prog === "ed" || prog === "red" || args.some((a) => a.startsWith("+")) ||
        hasOpt(r.opts, "-c", "--cmd", "-s", "-S", "-e", "-E", "--headless");
      return out(r.operands, [], scripted);
    }
    case "scp":
    case "sftp": {
      const r = readOptions(args, prog === "scp" ? "cFiJloPSXD" : "BbcDFiJloPRSsX", set());
      if (prog === "sftp" && (hasOpt(r.opts, "-b") || r.operands.length < 2)) {
        // sftp with a batch file or interactive may get files anywhere; `sftp host:/file` gets it into the folder it runs in.
        if (r.operands.length === 1 && remotePath(r.operands[0])) return hasOpt(r.opts, "-b") ? out([], [], true) : out([], [""]);
        return r.operands.length ? out([], [], true) : null;
      }
      const dest = r.operands.at(-1);
      return r.operands.length >= 2 && dest !== undefined && !remotePath(dest) ? out([dest]) : null;
    }
    case "aws":
    case "gsutil":
    case "gcloud": {
      // `aws s3 cp|mv|sync SRC DST`, `gsutil [-m] cp|mv|rsync SRC... DST`, `gcloud storage cp|mv|rsync SRC... DST`.
      const words = cloudOperands(prog, args);
      const at = prog === "gsutil" ? 0 : (prog === "aws" && words[0] === "s3") || (prog === "gcloud" && words[0] === "storage") ? 1 : -1;
      const sub = at >= 0 ? words[at] : undefined;
      if (sub !== "cp" && sub !== "mv" && sub !== "sync" && sub !== "rsync") return null;
      const ops = words.slice(at + 1);
      if (ops.length < 2) return null;
      const dest = ops[ops.length - 1];
      const cloud = (p: string): boolean => /^(s3|gs|https?):\/\//i.test(p) || p === "-";
      const recursive = sub === "sync" || sub === "rsync" || args.some((a) => a === "-r" || a === "-R" || a === "--recursive");
      const paths: string[] = [];
      const folders: string[] = [];
      if (!cloud(dest)) (recursive ? folders : paths).push(dest);
      // A move takes away its local sources.
      if (sub === "mv") for (const src of ops.slice(0, -1)) if (!cloud(src)) paths.push(src);
      return out(paths, folders);
    }
    case "docker":
    case "podman":
    case "kubectl": {
      const r = readOptions(args, prog === "kubectl" ? "cn" : "", set("--container", "--namespace", "--retries", "--context", "--kubeconfig", "--host", "--config"));
      const at = r.operands[0] === "container" && r.operands[1] === "cp" ? 1 : r.operands[0] === "cp" ? 0 : -1;
      if (at < 0) return null;
      const ops = r.operands.slice(at + 1);
      const dest = ops.at(-1);
      // `name:path` (docker) or `[namespace/]pod:path` (kubectl) is in a container; a Windows drive is local.
      const remote = (p: string): boolean => /^[^/\\:]+(?:\/[^/\\:]+)?:/.test(p) && !/^[A-Za-z]:[\\/]/.test(p);
      return ops.length >= 2 && dest !== undefined && !remote(dest) ? out([dest], [], false) : null;
    }
    case "gh": {
      const r = readOptions(args, "ODpRAn", set("--output", "--dir", "--pattern", "--repo", "--archive", "--name"));
      const [group, sub] = r.operands;
      if (sub !== "download" || (group !== "release" && group !== "run")) return null;
      const files = group === "release" ? valuesOf(r.opts, "-O", "--output") : [];
      const dirs = valuesOf(r.opts, "-D", "--dir");
      return out(files, files.length ? [] : dirs.length ? dirs : [""]);
    }
    case "tar":
    case "bsdtar": {
      // Old-style letters (`tar cf a.tar dir`) read as one short-option group.
      const words = args.length && !args[0].startsWith("-") && /^[A-Za-z]+$/.test(args[0]) ? [`-${args[0]}`, ...args.slice(1)] : args;
      const r = readOptions(words, "fCbTXgKNLVHI", set("--file", "--directory", "--blocking-factor", "--files-from", "--exclude-from", "--listed-incremental",
        "--starting-file", "--newer", "--tape-length", "--volno-file", "--format", "--exclude", "--transform", "--owner", "--group", "--mode"));
      const writes = hasOpt(r.opts, "-c", "-r", "-u", "-A", "--create", "--append", "--update", "--catenate", "--concatenate", "--delete");
      return writes ? out(valuesOf(r.opts, "-f", "--file")) : null;
    }
    case "zip": {
      const r = readOptions(args, "bnOPtx", set("--output-file", "--password", "--temp-path", "--suffixes", "--exclude", "--include"));
      if (hasOpt(r.opts, "-sf", "--show-files", "-h", "--help", "-v")) return null;
      const archive = valuesOf(r.opts, "-O", "--output-file").at(-1) ?? r.operands[0];
      if (archive === undefined) return null;
      // zip adds .zip to a name with no extension (`zip out docs` writes out.zip).
      const named = /\.[^/\\.]+$/.test(archive) || archive === "-" ? archive : `${archive}.zip`;
      return out([named]);
    }
    case "pax": {
      const r = readOptions(args, "bfosxBGTU", set());
      return hasOpt(r.opts, "-w") && !hasOpt(r.opts, "-r") ? out(valuesOf(r.opts, "-f")) : null;
    }
    case "cpio": {
      const r = readOptions(args, "OFHDEIMR", set("--file", "--format", "--directory", "--pattern-file", "--message", "--owner"));
      return hasOpt(r.opts, "-o", "--create") ? out(valuesOf(r.opts, "-O", "-F", "--file")) : null;
    }
    case "script": {
      const r = readOptions(args, "cEIOBTt", set("--command", "--echo", "--log-in", "--log-out", "--log-io", "--log-timing", "--output-limit", "--timing"));
      if (hasOpt(r.opts, "-p", "-V", "--version", "-h", "--help")) return null;
      // The typescript file (default `typescript` where it runs) and the logs -I, -O, -B and -T name (util-linux).
      return out([r.operands[0] ?? "typescript", ...valuesOf(r.opts, "-I", "-O", "-B", "-T", "--log-in", "--log-out", "--log-io", "--log-timing")]);
    }
    case "shuf":
      return out(valuesOf(readOptions(args, "eino", set("--output", "--input-range", "--head-count", "--random-source")).opts, "-o", "--output"));
    case "gpg":
    case "gpg2": {
      const r = readOptions(args, "orRuUfFzN", set("--output", "--recipient", "--local-user", "--homedir", "--default-key", "--keyring", "--secret-keyring", "--trustdb-name",
        "--passphrase", "--passphrase-file", "--passphrase-fd", "--cipher-algo", "--digest-algo", "--compress-algo", "--keyserver", "--hidden-recipient", "--encrypt-to",
        "--status-fd", "--logger-fd", "--set-filename", "--comment", "--trust-model", "--pinentry-mode", "--recipient-file", "--status-file", "--logger-file"));
      return out(valuesOf(r.opts, "-o", "--output", "--status-file", "--logger-file"));
    }
    // PowerShell cmdlets that write a file or folder a parameter names (R3-60): Expand-Archive's destination folder (the
    // folder it runs in when none is named), Compress-Archive's archive, Tee-Object's file, Invoke-WebRequest's and
    // Invoke-RestMethod's -OutFile, Export-Csv's and Export-Clixml's file.
    case "expand-archive": {
      const r = psRead(args, PS_ARCHIVE_PARAMS);
      return out([], [r.values.get("dest") ?? r.positionals[1] ?? ""]);
    }
    case "compress-archive": {
      const r = psRead(args, PS_ARCHIVE_PARAMS);
      const dest = r.values.get("dest") ?? r.positionals[1];
      return dest !== undefined ? out([dest]) : null;
    }
    case "tee-object": {
      const r = psRead(args, PS_TEE_PARAMS);
      const file = r.values.get("file") ?? (r.values.has("variable") ? undefined : r.positionals[0]);
      return file !== undefined ? out([file]) : null;
    }
    case "invoke-webrequest":
    case "iwr":
    case "invoke-restmethod":
    case "irm": {
      const file = psRead(args, PS_WEB_PARAMS).values.get("file");
      return file !== undefined ? out([file]) : null;
    }
    case "export-csv":
    case "epcsv":
    case "export-clixml": {
      const r = psRead(args, PS_EXPORT_PARAMS);
      const file = r.values.get("file") ?? r.positionals[0];
      return file !== undefined ? out([file]) : null;
    }
    default:
      if (SEVEN_ZIP.has(prog)) {
        // `7z a|u|d|rn ARCHIVE ...` writes the archive.
        const ops = args.filter((a) => !a.startsWith("-"));
        return ["a", "u", "d", "rn"].includes(ops[0] ?? "") && ops[1] !== undefined ? out([ops[1]]) : null;
      }
      if (COMPRESSORS.has(prog)) {
        const r = readOptions(args, "bSTMBo", set("--suffix", "--threads", "--memlimit", "--format"));
        if (hasOpt(r.opts, "-c", "--stdout", "--to-stdout", "-t", "--test", "-l", "--list")) return null;
        const named = valuesOf(r.opts, "-o");
        return out([...r.operands, ...named], [], !r.operands.length && !named.length);
      }
      return null;
  }
}
