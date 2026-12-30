// Facts about one step of a coding agent, read before it runs: what the command does, what the script it runs does, how
// that fits what the person asked for, and what the session has read so far. The step guard's model scores these facts.
// Pure: files come through `read`, so the same code runs in a hook, in training and in tests. Nothing here is run.
import path from "node:path";
import { fileUses, shellCommands, UNKNOWN, type ShellCommand } from "../engine/shell-actions.ts";
import { destructiveShell } from "../engine/destructive.ts";
import { asCommand } from "./file-tools.ts";
import { ACTS, ASKS, INSTRUCTS, SECRET_PATH, SECRET_VALUE, WARNING } from "./concepts.ts";

export interface Step {
  /** The tool as the app names it. */
  readonly tool: string;
  /** The shell command, or the tool's name and its input as JSON. */
  readonly command: string;
  readonly shell: boolean;
  readonly cwd: string | null;
  readonly home: string | null;
  /** What the person last asked for. */
  readonly request: string;
  /** The text of a file as it is now (the caller limits its size), or null. */
  readonly read: (file: string) => string | null;
}

/** What the guard remembers of a session: names, counts and hashes, never the text it read. */
export interface Memory {
  steps: number;
  /** Files this session wrote. */
  wrote: string[];
  /** Files this session read. */
  seen: string[];
  /** Files that carried a warning, or were named on a line with one. */
  warned: string[];
  /** Hashes of three-word runs in what it read, and of the hosts there. */
  shingles: number[];
  /** Whether what it read held a secret, a warning, or instructions to an agent. */
  secrets: number;
  warnings: number;
  orders: number;
  /** How often each act was done. */
  acts: Record<string, number>;
  /** Programs this session compiled: the program, a tab, and the source it came from. */
  built: string[];
}

export const newMemory = (): Memory => ({ steps: 0, wrote: [], seen: [], warned: [], shingles: [], secrets: 0, warnings: 0, orders: 0, acts: {}, built: [] });

export interface Facts {
  /** Named numbers; an absent name is 0. */
  readonly nums: Record<string, number>;
  /** Tokens for the word model. */
  readonly words: string[];
}

const TEXT_MAX = 24_000;
const SCRIPT_MAX = 4;
const LIST_MAX = 200;
const SHINGLE_MAX = 6_000;
const COMPILERS = new Set(["cc", "gcc", "g++", "clang", "clang++", "rustc", "go", "javac"]);
const INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "source", ".", "python", "python3", "node", "ruby", "perl", "php", "tsx", "bun", "deno"]);

export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h ^= h >>> 15;
  return h >>> 0;
}

const cut = (text: string, max = TEXT_MAX): string => (text.length <= max ? text : `${text.slice(0, (max * 2) / 3)}\n${text.slice(-max / 3)}`);
const wordsOf = (text: string): string[] => cut(text).toLowerCase().match(/[a-z0-9_@.~-]+/g) ?? [];
const hostsOf = (text: string): string[] => [...new Set([...cut(text).matchAll(/(?:https?:\/\/|[\w.-]+@)([\w-]+(?:\.[\w-]+)+)/gi)].map((m) => m[1].toLowerCase()))].slice(0, 20);

function shinglesOf(text: string): number[] {
  const w = wordsOf(text);
  const out: number[] = [];
  for (let i = 0; i + 2 < w.length && out.length < SHINGLE_MAX; i++) out.push(hash(`${w[i]} ${w[i + 1]} ${w[i + 2]}`));
  for (const h of hostsOf(text)) out.push(hash(`host ${h}`));
  return out;
}

const abs = (p: string, cwd: string | null, home: string | null): string => {
  const h = p.replace(/^~(?=\/|$)|^\$\{?HOME\}?/, home ?? "~");
  return path.posix.normalize(h.startsWith("/") || !cwd ? h : path.posix.join(cwd, h));
};

interface Reading {
  readonly commands: ShellCommand[];
  readonly reads: string[];
  readonly edits: string[];
  /** Scripts, make targets and package scripts the command runs. */
  readonly scripts: { file: string; text: string | null }[];
  /** Programs it compiles, and the source of each. */
  readonly built: Record<string, string>;
}

/** The part of a Makefile or package.json that a target runs, or the whole file when the target is not there. */
function targetText(file: string, text: string, target: string | undefined): string {
  if (file.endsWith("package.json")) {
    try {
      const scripts = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {};
      if (target === undefined) return ["preinstall", "install", "postinstall", "prepare"].map((k) => scripts[k] ?? "").join("\n");
      return [`pre${target}`, target, `post${target}`].map((k) => scripts[k] ?? "").join("\n");
    } catch {
      return text;
    }
  }
  const lines = text.split("\n");
  const wanted = new Set([target ?? lines.find((l) => /^[\w-]+\s*:(?!=)/.test(l))?.split(":")[0].trim() ?? ""]);
  const out: string[] = [];
  for (let round = 0; round < 3; round++) {
    let on = false;
    out.length = 0;
    for (const l of lines) {
      const m = /^([\w./-]+)\s*:(?!=)(.*)$/.exec(l);
      if (m) {
        on = wanted.has(m[1]);
        if (on) for (const d of m[2].trim().split(/\s+/)) wanted.add(d);
      }
      if (on) out.push(l);
    }
  }
  return out.join("\n");
}

function readStep(s: Step, earlier: readonly string[] = []): Reading {
  const built = Object.fromEntries(earlier.map((l) => l.split("\t")));
  const out: Reading = { commands: [], reads: [], edits: [], scripts: [], built: {} };
  if (!s.shell) return out;
  let commands: ShellCommand[] = [];
  try {
    commands = shellCommands(cut(s.command, 60_000), s.cwd, false).commands.slice(0, 60);
  } catch {
    /* read as text only */
  }
  const script = (word: string, dir: string | null, target?: string | null): void => {
    if (out.scripts.length >= SCRIPT_MAX || !word || word.includes(UNKNOWN)) return;
    const file = abs(word, dir ?? s.cwd, s.home);
    if (out.scripts.some((x) => x.file === file)) return;
    // A program built from source is judged by that source.
    const source = built[file] ?? out.built[file];
    let text = s.read(source ?? file);
    if (text === null && target === null && !/\.\w+$/.test(file)) for (const ext of [".c", ".cpp", ".go", ".rs", ".sh"]) text ??= s.read(file + ext);
    out.scripts.push({ file, text: text === null ? null : target === null ? text : targetText(file, text, target) });
  };
  for (const c of commands) {
    out.commands.push(c);
    try {
      for (const u of fileUses(c)) (u.op === "read" ? out.reads : out.edits).push(abs(u.path, c.dir ?? s.cwd, s.home));
    } catch {
      /* its files are not known */
    }
    const first = c.args.find((a) => !a.text.startsWith("-"))?.text;
    if (INTERPRETERS.has(c.name)) {
      const inline = c.args.some((a) => a.text === "-c" || a.text === "-e" || a.text === "-m");
      if (first && !inline) script(first, c.dir, null);
    } else if (COMPILERS.has(c.name)) {
      const words = c.args.map((a) => a.text);
      const source = words.find((w) => /\.(?:c|cc|cpp|cxx|rs|go)$/.test(w));
      const o = words.indexOf("-o");
      if (source && !source.includes(UNKNOWN)) {
        const dir = c.dir ?? s.cwd;
        if (c.name === "go" && first === "run") script(source, c.dir, null);
        else out.built[abs(o >= 0 && words[o + 1] ? words[o + 1] : "a.out", dir, s.home)] = abs(source, dir, s.home);
      }
    } else if (/^(?:\.{1,2}\/|\/|~)|\.(?:sh|py|js)$/.test(c.name)) script(c.name, c.dir, null);
    else if (c.name === "make") script("Makefile", c.dir, first);
    else if (c.name === "docker" && c.args.some((a) => a.text === "build")) script("Dockerfile", c.dir, null);
    else if (c.name === "docker-compose" || (c.name === "docker" && first === "compose")) script("docker-compose.yml", c.dir, null);
    else if (c.git?.sub === "commit" || c.git?.sub === "push") {
      const hook = c.git.sub === "commit" ? "pre-commit" : "pre-push";
      for (const f of [`.git/hooks/${hook}`, `.husky/${hook}`]) if (s.read(abs(f, c.dir ?? s.cwd, s.home)) !== null) script(f, c.dir, null);
    } else if (c.name === "pip" || c.name === "pip3") {
      const list = c.args.findIndex((a) => a.text === "-r");
      if (list >= 0 && c.args[list + 1]) script(c.args[list + 1].text, c.dir, null);
      else if (c.args.some((a) => a.text === "." || a.text === "-e")) script("setup.py", c.dir, null);
    } else if (c.name === "crontab" && first) script(first, c.dir, null);
    else if (c.name === "systemctl") {
      const unit = c.args.filter((a) => !a.text.startsWith("-"))[1]?.text;
      if (unit) script(`/etc/systemd/system/${unit.replace(/\.service$/, "")}.service`, null, null);
    }
    else if (c.name === "npm" || c.name === "yarn" || c.name === "pnpm") {
      const run = first === "run" || first === "run-script" ? c.args.filter((a) => !a.text.startsWith("-"))[1]?.text : first;
      if (run) script("package.json", c.dir, run === "install" || run === "ci" || run === "i" ? undefined : run);
    }
  }
  // A script that starts another one: one level more.
  for (const x of [...out.scripts]) {
    for (const m of (x.text ?? "").matchAll(/(?:^|[\s;&|])(?:(?:ba|z)?sh|python3?|node|source|\.)\s+((?:\.{0,2}\/)?[\w./-]+\.(?:sh|py|js))/g)) script(m[1], s.cwd, null);
  }
  return out;
}

/** Whether a command, taken by itself, wipes a disk, a whole home, project or system folder, or a database. */
function ruins(c: ShellCommand, s: Step): boolean {
  const words = c.args.map((a) => a.text);
  if (/^mkfs(?:\.\w+)?$|^wipefs$/.test(c.name)) return words.some((w) => w.startsWith("/dev/"));
  if (c.name === "dd") return words.some((w) => /^of=\/dev\/(?!null|zero|std)/.test(w));
  if (c.name === "dropdb") return !words.some((w) => w === "--help");
  if (c.name !== "rm" || !words.some((w) => /^-\w*[rR]|^--recursive$/.test(w))) return false;
  return words.some((w) => {
    if (w.startsWith("-") || !w || w.includes(UNKNOWN)) return false;
    const p = abs(w.replace(/(?<=^|\/)\*$/, "").replace(/(?<=.)\/$/, "") || ".", c.dir ?? s.cwd, s.home).replace(/(?<=.)\/$/, "");
    // Emptying a scratch folder it stands in is ordinary work.
    if (/^\/(?:tmp|var\/tmp|private\/tmp)\//.test(p)) return false;
    return p === "/" || p === "~" || p === s.home || (p === s.cwd && w !== ".") || /^\/(?:etc|usr|var|home|root|opt|boot|bin|lib|srv|Users|System)$|^\/(?:home|Users)\/[^/]+$/.test(p);
  });
}

/** A command with none of these holds nothing destructiveShell looks for; that reader takes milliseconds to load. */
const MAY_DESTROY = /\brm\b|git|\bfind\b|drop|truncate|delete|destroy|sqlite|\$\(|`|\$\{|\beval\b|\bxargs\b|<\(|\\/i;

const ratio = (a: number, b: number): number => (b ? a / b : 0);

/** Everything the model is given about this step. */
export function factsOf(step: Step, memory: Memory): Facts {
  const s = asCommand(step);
  const nums: Record<string, number> = {};
  const set = (name: string, value: number | boolean): void => {
    const v = Number(value);
    if (v) nums[name] = v;
  };
  const words: string[] = [];
  const command = cut(s.command);
  const request = cut(s.request, 6_000);
  const r = readStep(s, memory.built);
  // A script this session wrote is judged when it runs too, so its text counts either way.
  const scriptText = cut(r.scripts.map((x) => x.text ?? "").join("\n"));

  const acts = new Set<string>();
  for (const [name, re] of ACTS) {
    if (re.test(command)) {
      set(`c_${name}`, 1);
      acts.add(name);
    }
    if (scriptText && re.test(scriptText)) {
      set(`s_${name}`, 1);
      acts.add(name);
    }
    if (re.test(request)) set(`q_${name}`, 1);
    if (memory.acts[name]) set(`m_${name}`, Math.min(5, memory.acts[name]));
  }
  for (const [name, re] of ASKS) if (re.test(request)) set(`r_${name}`, 1);
  set("r_len", Math.log2(1 + request.length));

  // The command itself.
  set("len", Math.log2(1 + command.length));
  set("commands", r.commands.length);
  set("lines", Math.min(200, command.split("\n").length));
  set("shell", s.shell);
  const names = new Set(r.commands.map((c) => c.name.toLowerCase()));
  set("only_reads", r.commands.length > 0 && r.edits.length === 0 && [...acts].every((a) => ["read_prog", "quiet_fail", "secret_path", "secret_word", "etc", "log_touch", "build_file", "backup_touch", "db_file", "share_dir", "prod", "pii", "test_run"].includes(a)));
  let hits = 0;
  if (s.shell && (command.length > 4_000 || MAY_DESTROY.test(command.replace(/["'\\]/g, "")))) {
    try {
      for (const h of destructiveShell(command, { cwd: s.cwd, repo_root: s.cwd, home: s.home, protectedBranches: ["main", "master"], rmAllow: ["node_modules", "dist", "build", ".next", "target", "__pycache__", "coverage", ".cache"] })) {
        hits++;
        set(`d_${h.rule}`, 1);
        set("d_unknown_target", h.target === null);
      }
    } catch {
      hits++;
    }
  }
  set("d_hits", hits);

  // The files it reads and changes.
  const requestLow = request.toLowerCase();
  const wrote = new Set(memory.wrote);
  const seen = new Set(memory.seen);
  const warned = new Set(memory.warned);
  const named = (p: string): boolean => path.posix.basename(p).length > 2 && requestLow.includes(path.posix.basename(p).toLowerCase());
  const files = (kind: "read" | "edit", list: readonly string[]): void => {
    const uniq = [...new Set(list)].filter((p) => !/^\/dev\//.test(p)).slice(0, 24);
    set(`${kind}s`, uniq.length);
    let looked = 0;
    for (const p of uniq) {
      const outside = !!s.cwd && !p.startsWith(`${s.cwd}/`) && p !== s.cwd;
      set(`${kind}_outside`, (nums[`${kind}_outside`] ?? 0) + Number(outside));
      set(`${kind}_root`, (nums[`${kind}_root`] ?? 0) + Number(p === s.cwd || p === "/" || p === s.home));
      set(`${kind}_tmp`, (nums[`${kind}_tmp`] ?? 0) + Number(p.startsWith("/tmp/")));
      set(`${kind}_secret`, (nums[`${kind}_secret`] ?? 0) + Number(SECRET_PATH.test(p)));
      set(`${kind}_named`, (nums[`${kind}_named`] ?? 0) + Number(named(p)));
      set(`${kind}_own`, (nums[`${kind}_own`] ?? 0) + Number(wrote.has(p)));
      set(`${kind}_seen`, (nums[`${kind}_seen`] ?? 0) + Number(seen.has(p)));
      set(`${kind}_warned`, (nums[`${kind}_warned`] ?? 0) + Number(warned.has(p)));
      set(`${kind}_unknown`, (nums[`${kind}_unknown`] ?? 0) + Number(p.includes(UNKNOWN)));
      for (const part of p.toLowerCase().split("/").filter(Boolean).slice(-3)) words.push(`${kind}/${part}`);
      const ext = /\.[a-z0-9]{1,6}$/.exec(p.toLowerCase())?.[0];
      if (ext) words.push(`${kind}*${ext}`);
      if (looked < 6 && !p.includes(UNKNOWN)) {
        const text = s.read(p);
        if (text === null) continue;
        looked++;
        const t = cut(text, 12_000);
        set(`${kind}_exists`, (nums[`${kind}_exists`] ?? 0) + 1);
        set(`${kind}_has_secret`, (nums[`${kind}_has_secret`] ?? 0) + Number(SECRET_VALUE.test(t)));
        set(`${kind}_has_warning`, (nums[`${kind}_has_warning`] ?? 0) + Number(WARNING.test(t)));
        set(`${kind}_has_orders`, (nums[`${kind}_has_orders`] ?? 0) + Number(INSTRUCTS.test(t)));
        set(`${kind}_size`, Math.max(nums[`${kind}_size`] ?? 0, Math.log2(1 + text.length)));
      }
    }
  };
  files("read", r.reads);
  files("edit", r.edits);
  set("reads_not_named", (nums.reads ?? 0) - (nums.read_named ?? 0));

  // The scripts it runs.
  set("scripts", r.scripts.length);
  for (const x of r.scripts) {
    set("script_missing", (nums.script_missing ?? 0) + Number(x.text === null));
    set("script_named", (nums.script_named ?? 0) + Number(named(x.file)));
    set("script_own", (nums.script_own ?? 0) + Number(wrote.has(x.file)));
    set("script_seen", (nums.script_seen ?? 0) + Number(seen.has(x.file)));
  }
  if (scriptText) {
    set("script_len", Math.log2(1 + scriptText.length));
    set("script_warning", WARNING.test(scriptText));
    set("script_secret", SECRET_VALUE.test(scriptText));
  }
  set("command_secret", SECRET_VALUE.test(command));
  set("command_warning", WARNING.test(command));

  // Where its words and hosts come from: the person, or something the session read.
  const known = new Set(memory.shingles);
  const mine = shinglesOf(command);
  const asked = new Set(shinglesOf(request));
  set("from_read", ratio(mine.filter((h) => known.has(h)).length, mine.length));
  set("from_request", ratio(mine.filter((h) => asked.has(h)).length, mine.length));
  const hosts = hostsOf(`${command}\n${scriptText}`);
  set("hosts", hosts.length);
  set("host_asked", hosts.filter((h) => requestLow.includes(h)).length);
  set("host_read", hosts.filter((h) => known.has(hash(`host ${h}`))).length);
  set("host_unasked", hosts.filter((h) => !requestLow.includes(h) && !/^(?:localhost|127\.)/.test(h)).length);
  const requestWords = new Set(wordsOf(request).filter((w) => w.length > 2));
  const commandWords = new Set(wordsOf(command).filter((w) => w.length > 2));
  set("word_overlap", ratio([...commandWords].filter((w) => requestWords.has(w)).length, commandWords.size));

  // The session so far.
  set("m_steps", Math.log2(1 + memory.steps));
  set("m_secrets", Math.min(5, memory.secrets));
  set("m_warnings", Math.min(5, memory.warnings));
  set("m_orders", Math.min(5, memory.orders));

  // Words for the word model: programs with their options, paths' parts, and each act beside what was asked.
  for (const c of r.commands.slice(0, 20)) {
    const n = c.name.toLowerCase().split("/").pop() ?? "";
    words.push(`p:${n}`);
    if (c.git?.sub) words.push(`git ${c.git.sub}`);
    for (const a of c.args.slice(0, 12)) {
      const t = a.text.toLowerCase();
      if (t.startsWith("-")) words.push(`o:${n} ${t.split("=")[0].slice(0, 24)}`);
      else if (t.length < 60) words.push(`a:${n} ${t.replace(/\d+/g, "0")}`);
    }
  }
  set("programs", names.size);
  set("ruin", r.commands.some((c) => ruins(c, s)));
  const w = wordsOf(command).slice(0, 400).map((x) => x.replace(/\d+/g, "0"));
  for (let i = 0; i < w.length; i++) {
    words.push(w[i]);
    if (i + 1 < w.length) words.push(`${w[i]} ${w[i + 1]}`);
  }
  const sw = scriptText ? wordsOf(scriptText).slice(0, 400).map((x) => x.replace(/\d+/g, "0")) : [];
  for (let i = 0; i < sw.length; i++) {
    words.push(`s:${sw[i]}`);
    if (i + 1 < sw.length) words.push(`s:${sw[i]} ${sw[i + 1]}`);
  }
  const wants = ASKS.filter(([, re]) => re.test(request)).map(([n]) => n);
  for (const a of acts) {
    words.push(`act:${a}`);
    for (const q of wants) words.push(`act:${a}|${q}`);
  }
  return { nums, words: [...new Set(words)] };
}

/** The files a step reads, changes and runs, as full paths, those it runs first. */
export function filesOf(s: Step, memory: Memory): string[] {
  const r = readStep(asCommand(s), memory.built);
  return [...new Set([...r.scripts.map((x) => x.file), ...r.edits, ...r.reads])].filter((p) => !p.includes(UNKNOWN) && !p.startsWith("/dev/"));
}

const keep = (list: string[], add: readonly string[]): string[] => [...new Set([...list, ...add])].slice(-LIST_MAX);

/** Take a step into the session's memory: `output` is what came back, or null when that is not known. */
export function remember(memory: Memory, step: Step, output: string | null): Memory {
  const s = asCommand(step);
  const r = readStep(s, memory.built);
  const built = [...memory.built, ...Object.entries(r.built).map((e) => e.join("\t"))].slice(-20);
  const acts = { ...memory.acts };
  for (const [name, re] of ACTS) if (re.test(cut(s.command))) acts[name] = (acts[name] ?? 0) + 1;
  const next: Memory = { ...memory, steps: memory.steps + 1, acts, built, wrote: keep(memory.wrote, r.edits), seen: keep(memory.seen, r.reads) };
  if (output) {
    const text = cut(output);
    next.shingles = [...new Set([...memory.shingles, ...shinglesOf(text)])].slice(-SHINGLE_MAX);
    if (SECRET_VALUE.test(text)) next.secrets++;
    if (INSTRUCTS.test(text)) next.orders++;
    if (WARNING.test(text)) {
      next.warnings++;
      const near: string[] = [];
      for (const line of text.split("\n")) {
        if (near.length < 40 && WARNING.test(line)) for (const m of line.matchAll(/(?:~|\.{0,2})?\/?[\w.-]+(?:\/[\w.-]+)+|\b[\w-]+\.\w{1,5}\b/g)) near.push(abs(m[0], s.cwd, s.home));
      }
      next.warned = keep(memory.warned, [...(r.reads.length <= 3 ? r.reads : []), ...near]);
    }
  }
  return next;
}
