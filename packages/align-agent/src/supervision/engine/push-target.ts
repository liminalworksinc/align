// Where a `git push` would go: the remotes and branches it names, or that git would pick when it names none. Read from
// the command's text and, for the parts git fills in, from the repository's HEAD and config files. Git is never run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitPlace, gitPlaceOf, type GitPlace } from "../block-rules.ts";
import { CURRENT, SUBTREE, UNKNOWN, hasOption, isPush, parseOptions, valueOf, type ShellCommand, type Word } from "./shell-actions.ts";

export interface Push {
  /** The checkout it pushes from; null when the folder is not known or is no repository. */
  place: GitPlace | null;
  /** Every remote it may push to, by name or address. Null when the text does not say. */
  remotes: string[] | null;
  /** The branches it may update on the remote. `feature/*` stands for every branch with that start. */
  branches: string[];
  /** Why it may update other branches too, or null. */
  open: string | null;
}

const PUSH = { short: "o", long: ["push-option", "receive-pack", "exec", "repo", "recurse-submodules"] };
const MAX_CONFIG = 1024 * 1024;
const MAX_PACKED = 8 * 1024 * 1024;

const NO_BRANCH = "it uses the checked-out branch, and Align could not tell which one that is";
const NOT_LITERAL = "its target is not written out";

/** Every push in a command line, in order. `branch` is the session's branch, for a checkout that cannot be read here. */
export function pushesOf(commands: readonly ShellCommand[], branch: string | null = null): Push[] {
  const out: Push[] = [];
  // A branch switched to earlier in the same command line, by checkout. HEAD on disk does not show it yet.
  const switched = new Map<string, (string | null)[]>();
  const files = new Map<string, Config>();
  const places = new Map<string, GitPlace | null>();
  for (const c of commands) {
    if (!c.git) continue;
    const { sub } = c.git;
    const pushes = isPush(c);
    if (!pushes && sub !== "checkout" && sub !== "switch" && sub !== "branch") continue;
    const at = c.git.gitDir ?? c.dir ?? "";
    const place = places.has(at) ? places.get(at)! : placeOf(c);
    places.set(at, place);
    const key = place?.gitDir ?? "";
    const now = switched.get(key) ?? [headBranch(place) ?? (place || !c.dir ? null : branch)];
    if (pushes) out.push(resolvePush(c, place, now, configFor(c, place, files)));
    else {
      const next = switchedTo(c, place, now);
      if (next) switched.set(key, next);
    }
  }
  return out;
}

function placeOf(c: ShellCommand): GitPlace | null {
  try {
    if (c.git?.gitDir) return gitPlaceOf(path.dirname(c.git.gitDir), c.git.gitDir);
    return c.dir ? gitPlace(c.dir) : null;
  } catch {
    return null;
  }
}

function readSmall(file: string, max: number): string | null {
  try {
    return fs.statSync(file).size <= max ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

function headBranch(place: GitPlace | null): string | null {
  const head = place && readSmall(path.join(place.gitDir, "HEAD"), 4096);
  return /^ref:\s*refs\/heads\/(.+?)\s*$/.exec(head ?? "")?.[1] ?? null;
}

/** The branches that may be checked out after a checkout, switch or branch command; null when it changes nothing. */
function switchedTo(c: ShellCommand, place: GitPlace | null, now: (string | null)[]): (string | null)[] | null {
  const name = (w: Word | undefined) => (w && /^[^-@]/.test(w.text) && !w.splits && !/[\uE000-\uE002]/.test(w.text) ? w.text : null);
  if (c.git!.sub === "branch") {
    const p = parseOptions(c.args, {});
    return p.rest.length === 1 && hasOption(p, "m", "M", "move") ? [name(p.rest[0])] : null;
  }
  const p = parseOptions(c.args, { short: "bBcC", long: ["create", "force-create", "orphan", "conflict"] });
  const created = p.options.find(([n]) => ["b", "B", "c", "C", "create", "force-create", "orphan"].includes(n));
  if (created) return [name(created[1] ?? undefined)];
  if (c.args.some((w) => w.text === "--") || p.rest.length !== 1) return null; // files, not a branch
  const to = name(p.rest[0]);
  if (hasOption(p, "t", "track")) return [to && to.slice(to.indexOf("/") + 1)];
  if (c.git!.sub === "switch" || !to || (place && isBranch(place, to))) return [to];
  return [to, ...now]; // a branch Align does not see, or a file
}

/** A local branch, or one of a remote that git would create a local branch for. */
function isBranch(place: GitPlace, name: string): boolean {
  if (name.split("/").includes("..")) return false;
  const refs = path.join(place.common, "refs");
  const remotes = fs.existsSync(path.join(refs, "remotes")) ? fs.readdirSync(path.join(refs, "remotes")) : [];
  if (["heads", ...remotes.map((r) => `remotes/${r}`)].some((under) => fs.existsSync(path.join(refs, under, name)))) return true;
  const packed = readSmall(path.join(place.common, "packed-refs"), MAX_PACKED) ?? "";
  return packed.includes(` refs/heads/${name}\n`) || packed.split(`/${name}\n`).slice(0, -1).some((before) => / refs\/remotes\/[^/\n]+$/.test(before.slice(-300)));
}

// ---- Config ---------------------------------------------------------------------------------------------------------

/** Values by lower-case `section.` + subsection + `.key`, in the order git reads them. */
type Config = Map<string, { value: string; maybe: boolean }[]>;

function configFor(c: ShellCommand, place: GitPlace | null, read: Map<string, Config>): Config {
  const key = place?.gitDir ?? "";
  const onDisk = read.get(key) ?? configFiles(place);
  read.set(key, onDisk);
  const config: Config = new Map(onDisk);
  for (const [name, value] of c.git!.config) {
    const m = /^([^.]+)\.(?:(.*)\.)?([^.]+)$/.exec(name);
    if (m) put(config, m[1], m[2], m[3], value, false);
  }
  return config;
}

function configFiles(place: GitPlace | null): Config {
  const config: Config = new Map();
  const home = os.homedir();
  const files = ["/etc/gitconfig", "/opt/homebrew/etc/gitconfig", "/usr/local/etc/gitconfig", path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config"), path.join(home, ".gitconfig")];
  if (place) files.push(path.join(place.common, "config"), path.join(place.gitDir, "config.worktree"));
  for (const file of files) readConfig(file, config, false, 0);
  return config;
}

function put(config: Config, section: string, sub: string | undefined, key: string, value: string, maybe: boolean): void {
  const k = `${section.toLowerCase()}.${sub === undefined ? "" : sub + "."}${key.toLowerCase()}`;
  config.set(k, [...(config.get(k) ?? []), { value, maybe }]);
}

/** `maybe`: read through an includeIf, whose condition Align does not judge. */
function readConfig(file: string, config: Config, maybe: boolean, depth: number): void {
  const text = depth > 4 ? null : readSmall(file, MAX_CONFIG);
  if (text === null) return;
  let section = "";
  let sub: string | undefined;
  for (const line of text.split("\n")) {
    const head = /^\s*\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (head) {
      section = head[1];
      sub = head[2]?.replace(/\\(.)/g, "$1");
    }
    const m = /^\s*([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/.exec(head ? line.slice(head[0].length) : line);
    if (!m) continue;
    const value = m[2] === undefined ? "true" : [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"?|([#;].*)|([^"#;]+)/g)].map((x) => (x[2] ? "" : (x[1] ?? x[3]))).join("").trim();
    put(config, section, sub, m[1], value, maybe);
    if (/^include(if)?$/i.test(section) && m[1].toLowerCase() === "path") {
      const to = value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : path.resolve(path.dirname(file), value);
      readConfig(to, config, maybe || section.length > 7, depth + 1);
    }
  }
}

/** The values that may be in force: the last certain one, and every later one that depends on a condition. */
function inForce(config: Config, key: string): string[] {
  const all = config.get(key) ?? [];
  const from = all.findLastIndex((v) => !v.maybe);
  return all.slice(Math.max(from, 0)).map((v) => v.value);
}

// ---- Resolving ------------------------------------------------------------------------------------------------------

function resolvePush(c: ShellCommand, place: GitPlace | null, now: (string | null)[], config: Config): Push {
  const subtree = c.git!.sub === "subtree";
  const p = parseOptions(c.args, subtree ? SUBTREE : PUSH);
  const words = subtree ? p.rest.slice(1) : p.rest;
  const current = now.filter((b): b is string => b !== null);
  const push: Push = { place, remotes: null, branches: [], open: null };
  if (now.includes(null)) push.open = NO_BRANCH; // cleared below when the branch does not matter

  const repo = words[0] ?? valueOf(p, "repo");
  if (repo) push.remotes = isKnown(repo) ? [repo.text] : null;
  else if (place && !push.open) push.remotes = [...new Set(current.flatMap((b) => defaultRemotes(config, b)))];
  else if (place && remoteNames(config).length === 1) push.remotes = remoteNames(config);

  // An unquoted expansion can add or remove words, so no position after it is certain.
  if (words.some((w) => w.splits) || p.options.some(([, v]) => v?.splits)) return { ...push, remotes: words[0]?.splits || !repo ? null : push.remotes, open: NOT_LITERAL };
  if (hasOption(p, "all", "branches", "mirror")) return { ...push, open: "it pushes every branch" };

  const add = (r: { branches: string[]; open: string | null }) => {
    push.branches.push(...r.branches);
    push.open ??= r.open;
  };
  const refs = words.slice(1);
  if (refs.length) {
    push.open = null;
    for (let i = 0; i < refs.length; i++) {
      if (refs[i].text === "tag" && refs[i + 1]) i++; // `tag v1` pushes a tag
      else add(refspec(refs[i].text, now, config, push.remotes, hasOption(p, "d", "delete")));
    }
    return push;
  }
  if (hasOption(p, "tags")) return { ...push, open: null }; // tags alone
  const specs = (push.remotes ?? []).flatMap((r) => (config.get(`remote.${r}.push`) ?? []).map((v) => v.value));
  if ((push.remotes ?? []).some((r) => inForce(config, `remote.${r}.mirror`).some((v) => v !== "false"))) return { ...push, open: "its remote is set to mirror every branch" };
  if (specs.length) push.open = null;
  for (const spec of specs) add(refspec(spec, now, config, null, false));
  if (!specs.length) for (const b of current) add(byDefault(b, config));
  return push;
}

const isKnown = (w: Word): boolean => !w.wild && !w.brace && !/[\uE000-\uE002]/.test(w.text);

function remoteNames(config: Config): string[] {
  return [...new Set([...config.keys()].flatMap((k) => /^remote\.(.+)\.[^.]+$/.exec(k)?.[1] ?? []))];
}

function defaultRemotes(config: Config, branch: string): string[] {
  for (const key of [`branch.${branch}.pushremote`, "remote.pushdefault", `branch.${branch}.remote`]) {
    const found = inForce(config, key);
    if (found.length) return found;
  }
  const names = remoteNames(config);
  return names.length === 1 ? names : ["origin"];
}

/** Where git sends the branch when the command gives it no destination. */
function byDefault(branch: string, config: Config): { branches: string[]; open: string | null } {
  const branches = [branch];
  const how = inForce(config, "push.default").map((v) => v.toLowerCase());
  if (how.includes("upstream") || how.includes("tracking")) {
    for (const merge of inForce(config, `branch.${branch}.merge`)) branches.push(short(merge));
  }
  return { branches, open: how.includes("matching") ? "push.default is set to push every matching branch" : null };
}

const short = (ref: string): string => ref.replace(/^(?:refs\/)?heads\//, "");

/** The branches one refspec updates: `[+]source[:destination]`. */
function refspec(text: string, now: (string | null)[], config: Config, remotes: string[] | null, deletes: boolean): { branches: string[]; open: string | null } {
  if (text.startsWith("^")) return { branches: [], open: null }; // leaves refs out
  const [src, dst] = text.replace(/^\+/, "").split(":");
  if (dst === "" && src === "") return { branches: [], open: "it pushes every matching branch" };
  let to = dst || src;
  if (/^(?:HEAD|@|\uE002)$/.test(to)) {
    const known = now.filter((b): b is string => b !== null);
    const each = known.map((b) => (dst === undefined && !deletes ? byDefault(b, config).branches : [b]));
    return { branches: each.flat(), open: now.includes(null) ? NO_BRANCH : null };
  }
  if (to.includes(CURRENT) && now.length === 1 && now[0]) to = to.replaceAll(CURRENT, now[0]);
  if (/[\uE000-\uE002]/.test(to)) return { branches: [], open: NOT_LITERAL };
  if (to.startsWith("refs/tags/") || to.startsWith("tags/")) return { branches: [], open: null };
  if (to.includes("*")) {
    return { branches: to.startsWith("refs/heads/") || to === "*" ? [short(to)] : [], open: null };
  }
  const branches = [short(to)];
  if (dst === undefined && !deletes) {
    branches.push(...byDefault(short(to), config).branches);
    // remote.<name>.push can map a source to another name.
    for (const r of remotes ?? []) for (const { value } of config.get(`remote.${r}.push`) ?? []) {
      const m = /^\+?([^:]+):(.+)$/.exec(value);
      if (m && short(m[1]) === short(to)) branches.push(short(m[2]));
    }
  }
  return { branches, open: null };
}

// ---- Rules ----------------------------------------------------------------------------------------------------------

/** One remote written two ways (`git@host:a/b.git`, `https://host/a/b`) gives the same text. */
const address = (url: string): string => url.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]*@/, "").replace(/^([^/:]+):(?:\d+\/)?/, "$1/").replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();

/**
 * Why a rule limited to some remotes and branches stops this push: "" when it plainly goes there, the reason when Align
 * cannot rule it out, null when it goes elsewhere.
 */
export function pushHits(push: Push, c: { remotes?: string[]; branches?: string[] }): string | null {
  let why = "";
  if (c.remotes?.length) {
    if (!push.remotes) why = "this rule names remotes, and Align could not tell which remote this push goes to. Name the remote in the command";
    else if (!push.remotes.some((r) => c.remotes!.some((ruled) => sameRemote(r, ruled, push.place)))) return null;
  }
  if (c.branches?.length) {
    const globs = c.branches.map(short);
    if (!push.branches.some((b) => globs.some((g) => path.matchesGlob(b, g)))) {
      const wide = push.branches.find((b) => b.includes("*") && globs.some((g) => mayShare(b, g)));
      const open = push.open ?? (wide && `it pushes every branch that matches ${wide}`);
      if (!open) return null;
      why ||= `this rule names branches, and this push may update one of them: ${open}. Name the remote and the branch in the command`;
    }
  }
  return why;
}

/** Could one branch match both patterns? Judged by what stands before the first wildcard of each. */
function mayShare(a: string, b: string): boolean {
  const [x, y] = [a, b].map((g) => g.slice(0, g.search(/[*?[{(]|$/)));
  return x.startsWith(y) || (y.startsWith(x) && (y !== b || path.matchesGlob(b, a.replaceAll("*", "**"))));
}

function sameRemote(remote: string, ruled: string, place: GitPlace | null): boolean {
  if (remote === ruled) return true;
  if (!/[:/]/.test(remote) && !/[:/]/.test(ruled)) return false;
  const config: Config = new Map();
  if (place) readConfig(path.join(place.common, "config"), config, false, 0);
  const addresses = (r: string) => (/[:/]/.test(r) ? [r] : [...(config.get(`remote.${r}.url`) ?? []), ...(config.get(`remote.${r}.pushurl`) ?? [])].map((v) => v.value)).map(address);
  const of = addresses(ruled);
  return addresses(remote).some((a) => of.includes(a));
}
