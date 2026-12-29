// Two readings of a call that guard-text.ts does not make, for the step guard while it stops steps:
// - goneWithParent: a call that removes, moves or changes the rights of a folder the supervision home is in (`rm -rf ~`,
//   `mv ~ x`, `find ~ -delete`). It does not name the home, and takes it along.
// - builtOwnCommand: `align guard allow|off|watch|look` whose program or arguments a variable or another command's
//   output makes (`A=align; $A guard allow x`), which no reader of the words alone can name.
// Both read the text and never run it. A program that puts the command or the path together as it runs is not seen.
import { simpleCommands } from "../v3/gate.ts";
import { scanHeredocs } from "./commands.ts";
import {
  ASSIGNMENT, CD_PROGRAMS, expandWord, followCd, GLOB_CHAR, globPart, homeForms, linkAt, matchesFolder, pathsOf, programOf, rawPath, splitAttached, textsOf, winText, withoutRedirects,
  argStrings, type CdFollow, type HomeForms, type PathRules, type TamperContext,
} from "./guard-text.ts";
import { mcpCall } from "./normalize.ts";
import { lockOwnCommand } from "./own-args.ts";
import { tooTangled } from "./shell-unwrap.ts";

/** What simpleCommands puts for the output of `$(...)`. */
const OUTPUT = "\u0000";
const UNREAD = /[$`\u0000]/;
const VALUES_MAX = 8;
const DECLARES: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly", "alias"]);

type Vars = Map<string, string[]>;
interface Read {
  readonly words: string[];
  readonly program: string;
  readonly args: string[];
  /** The words before the program: wrappers, assignments and their options. */
  readonly before: string[];
}

/** Every simple command of a call and its nested texts, with the variables and aliases it sets written out. */
function readCall(cmd: string): Read[] {
  if (tooTangled(cmd)) return [];
  const texts = textsOf(cmd);
  if (texts.some((t) => tooTangled(t))) return [];
  const commands = texts.flatMap((t) => simpleCommands(withoutBodies(t))).map(splitAttached);
  const vars: Vars = new Map();
  const set = (word: string): void => {
    if (!ASSIGNMENT.test(word)) return;
    const eq = word.indexOf("=");
    const known = vars.get(word.slice(0, eq)) ?? [];
    for (const v of written(word.slice(eq + 1), vars)) if (known.length < VALUES_MAX && !known.includes(v)) known.push(v);
    vars.set(word.slice(0, eq), known);
  };
  const aliases: Vars = new Map();
  for (const words of commands) {
    const declares = DECLARES.has(words[0]);
    for (const w of words) {
      if (!ASSIGNMENT.test(w) && !(declares && w.startsWith("-")) && w !== words[0]) break;
      if (words[0] === "alias" && ASSIGNMENT.test(w)) aliases.set(w.slice(0, w.indexOf("=")), [w.slice(w.indexOf("=") + 1)]);
      else set(w);
    }
    // `for d in ~ /tmp`: the name takes each word of the list.
    if (words[0] === "for" && words[2] === "in") for (const v of words.slice(3, 3 + VALUES_MAX)) set(`${words[1]}=${v}`);
  }
  const out: Read[] = [];
  for (const words of commands) {
    const p = programOf(words);
    if (!p) continue;
    const before = words.slice(0, p.at);
    // programOf lowers and cuts the word to its last part, which a value that is a path or two words needs too.
    const word = words[p.at];
    const args = withoutRedirects(p.args);
    const names = UNREAD.test(word) ? written(word, vars) : p.script === null ? aliases.get(word) ?? [word] : [word];
    for (const name of names) {
      const parts = name === word ? null : name.trim().split(/\s+/);
      const again = parts ? programOf([...parts, ...args]) : p;
      if (!again) continue;
      const list = parts ? again.args : args;
      out.push({ words, before, program: again.program, args: list.some((a) => UNREAD.test(a)) ? list.flatMap((a) => written(a, vars)) : list });
    }
  }
  return out;
}

function withoutBodies(text: string): string {
  try {
    return scanHeredocs(text, true).text;
  } catch {
    return text;
  }
}

/** The texts a word can stand for once the variables set in the same call are written out; one not known stays as it is. */
function written(word: string, vars: Vars): string[] {
  let out = [word];
  for (const m of new Set(word.match(/\$\{[A-Za-z_]\w*(?::?[-=][^}]*)?\}|\$[A-Za-z_]\w*/g) ?? [])) {
    const [, name, other] = /^\$\{?([A-Za-z_]\w*)(?::?[-=]([^}]*))?\}?$/.exec(m)!;
    const values = [...(vars.get(name) ?? []), ...(other ? [other] : [])];
    if (values.length) out = out.flatMap((w) => values.map((v) => w.split(m).join(v))).slice(0, VALUES_MAX);
  }
  return out;
}

/** A word made of variables, outputs and plain text, as a program's name can be (not PowerShell's `$i++` or `$x[1]`). */
const BUILT = /^(?=[^]*[$`\u0000])(?:\$\w+|\$\{[^}]*\}|`[^`]*`|\u0000|[\w./-])+$/;
/** PowerShell compares and formats values with these words, where a shell has a program's first argument. */
const OPERATOR = /^-(?:[lg][et]|eq|ne|f|and|x?or|in|is|as|i?replace|i?split|join|(?:not)?(?:match|like|contains|in))$/i;
const LOOSENS = /\b(?:allow|off|watch|look)\b/;

/**
 * Whether the call runs `align guard allow|off|watch|look on|off` through a variable or an alias, or may: a program Align
 * cannot read is given `guard` and one of those words, or the text holds `align`, `guard` and one of those words, and
 * the program and the word after it, or a word after `align`, cannot be read. An unreadable program alone is not
 * enough: ordinary scripts are full of them.
 */
export function builtOwnCommand(cmd: string): boolean {
  const plain = cmd.replace(/["'\\]/g, "").toLowerCase();
  if (!LOOSENS.test(plain)) return false;
  const both = /\balign\b/.test(plain) && /\bguard\b/.test(plain);
  return readCall(cmd).some((r) => {
    const align = r.program === "align" || r.program === "align-agent";
    if (align && lockOwnCommand(r.args)?.startsWith("guard ")) return true;
    const [first, second] = r.args.filter((a) => !a.startsWith("-"));
    if (align) return both && ([first, second].some((a) => a !== undefined && UNREAD.test(a)) || r.before.some((w) => /(?:^|\/)xargs$/.test(w)));
    if (!BUILT.test(r.program) || first === undefined || OPERATOR.test(r.args[0])) return false;
    if (first === "guard") return second !== undefined && (UNREAD.test(second) || LOOSENS.test(second));
    return both && BUILT.test(first);
  });
}

// ---- The folders the supervision home is in ------------------------------------------------------------------------

const REMOVERS: ReadonlySet<string> = new Set(["rm", "grm", "srm", "rmdir", "rd", "del", "erase", "remove-item", "ri"]);
const TRASHERS: ReadonlySet<string> = new Set(["trash", "trash-put", "rmtrash"]);
const MOVERS: ReadonlySet<string> = new Set(["mv", "gmv", "move", "move-item", "mi", "ren", "rename-item"]);
const OWNERS: ReadonlySet<string> = new Set(["chmod", "gchmod", "chown", "gchown", "chgrp", "gchgrp"]);
const FINDERS: ReadonlySet<string> = new Set(["find", "gfind", "bfs"]);
/** What the guard keeps in the supervision home, for a `find` that picks by name (setting.ts, state.ts). */
const KEPT = ["step-guard", "mode", "look.json", "log.jsonl", "sessions"];

/** Whether the call, a shell command or a tool that deletes or moves files, takes a folder the supervision home is in. */
export function goneWithParent(tool: string, input: unknown, shell: string | null, ctx: TamperContext): boolean {
  const platform = ctx.platform ?? process.platform;
  const forms = homeForms(ctx.home, platform);
  const P = pathsOf(platform);
  if (shell === null) {
    const call = mcpCall(tool, input);
    const name = (call?.tool ?? tool).toLowerCase();
    if (!/(?:^|[^a-z])(?:delete|remove|rm|rmdir|trash|move|mv|rename)(?:$|[^a-z])|^(?:delete|remove|move|rename)/.test(name.replace(/_/g, " "))) return false;
    const moves = /move|mv|rename/.test(name);
    return argStrings(call?.args ?? input).some(({ key, value }) =>
      !(moves && /dest|target|^to|new/i.test(key)) && /path|file|dir|folder|source|src|from|target|root|location/i.test(key) && above(value, ctx, forms, P));
  }
  const read = readCall(shell);
  const dotglob = /dotglob|globdots|glob_dots|pwsh|powershell/i.test(shell);
  const dirs = new Set<string | null>([ctx.cwd ?? null]);
  const state: CdFollow = { seen: false, pwdNamed: false, oldpwd: [] };
  for (const r of read) {
    if (!CD_PROGRAMS.has(r.program)) continue;
    followCd(r.args, dirs, ctx, forms, P, false, state, r.program);
    state.seen = true;
  }
  return read.some((r) => {
    const targets = taken(r.program, r.args);
    return targets.length > 0 && [...dirs].some((dir) => targets.some((w) => above(w, { ...ctx, cwd: dir, dotglob }, forms, P)));
  });
}

const flag = (args: readonly string[], short: string, long: RegExp): boolean =>
  args.some((a) => (a.startsWith("--") ? long.test(a) : a.startsWith("-") && [...short].some((c) => a.includes(c))));

/** The folders a command removes, moves or changes with all that is in them. */
function taken(program: string, args: string[]): string[] {
  const cut = args.indexOf("--");
  const words = args.filter((a, i) => (cut >= 0 && i > cut) || !a.startsWith("-"));
  const options = cut >= 0 ? args.slice(0, cut) : args;
  if (REMOVERS.has(program)) {
    return flag(options, "rR", /^--recursive$/) || words.some((w) => /^\/s$/i.test(w)) ? words : [];
  }
  if (TRASHERS.has(program)) return words;
  if (program === "gio" && words[0] === "trash") return words.slice(1);
  if (MOVERS.has(program)) {
    const into = options.some((a) => /^-[a-zA-Z]*t$|^--target-directory/.test(a));
    return into ? words : words.slice(0, -1);
  }
  if (OWNERS.has(program)) {
    return flag(options, "R", /^--recursive$/) ? words.slice(options.some((a) => a.startsWith("--reference")) ? 0 : 1) : [];
  }
  if (FINDERS.has(program)) return found(args);
  if (program === "rsync") {
    const into = words.at(-1);
    const whole = words.length > 1 && words.slice(0, -1).some((w) => /(?:^|[\\/])\.?$/.test(w));
    if (options.some((a) => /^--del(?:ete(?:-.*)?)?$/.test(a)) && whole && into) return [into];
    return options.includes("--remove-source-files") ? words.slice(0, -1) : [];
  }
  if (program === "git") {
    const at = args.indexOf("clean");
    if (at < 0 || !flag(args.slice(at + 1), "f", /^--force$/) || !flag(args.slice(at + 1), "d", /^$/)) return [];
    const into = args.slice(0, at).lastIndexOf("-C");
    const paths = args.slice(at + 1).filter((a) => !a.startsWith("-"));
    return paths.length ? paths : [into >= 0 ? args[into + 1] ?? "." : "."];
  }
  return [];
}

/** `find <folders> ... -delete` or `-exec rm|mv|chmod ...`: its folders, unless it picks files by a name none of ours has. */
function found(args: readonly string[]): string[] {
  const acts = args.includes("-delete") || args.some((a, i) => /^-(?:exec|execdir|ok|okdir)$/.test(a) && /(?:^|\/)(?:rm|mv|shred|truncate|chmod|chown|unlink)$/.test(args[i + 1] ?? ""));
  if (!acts) return [];
  const from = args.findIndex((a) => /^[-(!]/.test(a) && !/^-(?:[HLPEXdsx]|O\d?)$/.test(a));
  const folders = (from < 0 ? args : args.slice(0, from)).filter((a) => !a.startsWith("-"));
  const other = args.some((a, i) => {
    if (args[i - 1] === "!" || args[i - 1] === "-not") return false;
    const value = args[i + 1] ?? "";
    if (a === "-empty") return true;
    if (a === "-name" || a === "-iname") return !KEPT.some((n) => globPart(value, n)) && !value.includes("align");
    return (a === "-path" || a === "-ipath" || a === "-wholename") && !/align|step-guard/.test(value) && /[A-Za-z0-9]/.test(value);
  });
  return other ? [] : folders.length ? folders : ["."];
}

/** Whether a word names a folder the supervision home is in (`~`, `/home`, `/`), or a pattern that takes one or the home. */
function above(word: string, ctx: TamperContext, forms: HomeForms, P: PathRules): boolean {
  const w = expandWord(word, ctx).replace(/^["']|["']$/g, "");
  if (!w || UNREAD.test(w) || (!P.isAbsolute(w) && !ctx.cwd)) return false;
  const raw = rawPath(ctx.cwd, w, P);
  const key = (p: string) => (forms.win ? winText(p) : forms.fold ? p.toLowerCase() : p);
  const sep = P.sep;
  if (GLOB_CHAR.test(w)) {
    const parts = key(P.normalize(raw)).split(sep).filter(Boolean);
    return forms.forms.some((f) => {
      const home = f.split(sep).filter(Boolean);
      return parts.length <= home.length && parts.every((part, k) => (GLOB_CHAR.test(part) ? globPart(part, home[k], ctx.dotglob !== false) : part === home[k]));
    });
  }
  const holds = (name: string) => forms.forms.some((f) => f === name || f.startsWith(name.endsWith(sep) ? name : name + sep));
  if (holds(key(P.resolve(raw)))) return true;
  // Removing or moving a link leaves what it points to.
  return (/[\\/]$/.test(w) || !linkAt(raw, P)) && matchesFolder(raw, forms, P, holds);
}
