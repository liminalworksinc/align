// What an approval of a send covers. A send is held only when Align reads all of it: a shell command in a form of the
// table (send-forms.ts) or one call of a connected app's tool. sealCalls then reads every file it sends and the
// settings of Git, gh, curl or npm that decide where it goes, lists every part for the approval screen, and puts all of
// it in the payload hash. It does so at the hold and again when the approval is spent, so an approval covers only the
// same command, files and place. Everything else gets a refusal that says how to write it. Reads files only: no
// program is run and nothing is written.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { type GitConfigEntry, gitRemoteConfig, normalizeRemoteUrl, remoteGitDir } from "./mode-rules.ts";
import { type OutboundCall, OUTBOUND_TEXT_MAX, type SendSeal, type ToolCallView } from "./outbound.ts";
import { NPM_FOLDERS } from "./send-env.ts";
import { FORMS_TEXT, type FormKind, type GivenFlag, type ReadForm, readSend, Unclear } from "./send-forms.ts";
import { bytesShown, pathShown, quoted, SCREEN_MAX, valueShown } from "./send-screen.ts";
import { maskUser, redactSecrets } from "./text-checks.ts";

export interface SealContext {
  /** The user's home folder: `~/`, and the config files programs read there. */
  readonly home: string | null;
  /** The variables around the agent's shell that move a send (send-env.ts sendEnv). */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The tool call the sends were found in. */
export type SealView = Pick<ToolCallView, "cwd" | "items">;

/** At most this many bytes are read for one send, the files of a published folder included. */
const BYTES_MAX = 64 * 1024 * 1024;
const FOLDER_FILES_MAX = 5_000;
/** At most this many files per send, so the screen names each one. */
const FILES_MAX = 20;
const REFS_MAX = 5_000;
const PACKED_MAX = 64 * 1024 * 1024;
const TARGET_MAX = 280;
/** Commits a push carries: at most this many are counted, and the first few are named. */
const COMMITS_MAX = 200;
const COMMITS_NAMED = 10;
/** Arguments of an app's tool, one line each on the screen. */
const PARTS_MAX = 60;

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const say = (s: string): string => {
  const one = quoted(maskUser(s.slice(0, 400)).replace(/"/g, "'")).slice(1, -1);
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
};

const refusalText = (why: string, how: string): string =>
  `Align did not hold this send for approval and did not run it: ${why}, so an approval could not cover exactly what is sent and where. ${how} Then make the call again.`;

const NAME_FILE = "Name one regular file by its plain path.";
const NAME_REPO = "Name the repository with --repo OWNER/NAME.";
const NAME_FOLDER = "Start the command in its own folder with cd and a full path.";
const NAME_REMOTE = "Name the address itself, for example git push https://github.com/OWNER/NAME BRANCH.";
const ASK = "Ask the person to run it.";

/** Told instead of a hold when the outbound reader has no call for a push or send the locks see (mission-guard.ts). */
export const UNREAD_SEND_TEXT = refusalText("it pushes or sends in a form Align cannot read in full", FORMS_TEXT);

/** Told for a push or send in a script, package script, make target or alias the command runs. */
export const scriptSendText = (via: string): string =>
  refusalText(`it runs ${say(via)}, which pushes or sends, and what a script does can change after it is approved`, `Make the push or send itself instead of running the script. ${FORMS_TEXT}`);

/** What one send is made of, gathered while it is read. */
class Parts {
  readonly lines: string[] = [];
  readonly bind: unknown[] = [];
  readonly texts: string[] = [];
  readonly files: { name: string; bytes: number }[] = [];
  target: string | null = null;
  private left = BYTES_MAX;

  line(label: string, shown: string): void {
    this.lines.push(`${label}: ${shown}`);
  }

  /** Count bytes read; a send past the limit is refused. */
  take(bytes: number, what: string): void {
    if (bytes > this.left) throw new Unclear(`${what} is too large for Align to check`, "Send less at once, or ask the person to send it.");
    this.left -= bytes;
  }

  /** One file the send sends: its content is bound, and the screen names it with its size, hash and beginning. */
  file(label: string, name: string, dir: string, links = true): void {
    if (this.files.length >= FILES_MAX) throw new Unclear(`it sends more than ${FILES_MAX} files`, `Send at most ${FILES_MAX} files per call.`);
    const at = placed(dir, name, NAME_FILE);
    let data: Buffer;
    try {
      const st = fs.statSync(at);
      if (!st.isFile()) throw new Unclear(`${say(name)} is not a regular file`, NAME_FILE);
      this.take(st.size, say(name));
      data = fs.readFileSync(at);
    } catch (err) {
      if (err instanceof Unclear) throw err;
      throw new Unclear(`Align could not read the file ${say(name)}`, "Make the file first, in a call of its own, and name it by its plain path.");
    }
    const real = fs.realpathSync.native(at);
    const link = fs.lstatSync(at).isSymbolicLink();
    if (link && !links) throw new Unclear(`${say(name)} is a link`, "Name the file it leads to.");
    const digest = sha(data);
    const binary = data.subarray(0, 8192).includes(0);
    const text = binary ? "" : data.subarray(0, OUTBOUND_TEXT_MAX * 4).toString("utf8");
    const start = binary ? ", not text" : text ? `, beginning ${valueShown(text, 200)}` : "";
    this.line(label, `${pathShown(name)}, ${bytesShown(data.length)}, SHA-256 ${digest.slice(0, 16)}${link ? `, a link to ${pathShown(real)}` : ""}${start}`);
    this.bind.push(["file", name, real, data.length, digest]);
    this.files.push({ name, bytes: data.length });
    if (text) this.texts.push(text);
  }
}

/**
 * The calls as an approval binds them: each with `seal` (the approval screen, or why it is refused), the text of its
 * files added to `texts` for the text checks, and a payload hash over the call, its files and its destination. Never
 * throws: a fault refuses the call it met.
 */
export function sealCalls(calls: readonly OutboundCall[], ctx: SealContext, view: SealView): OutboundCall[] {
  return calls.map((call) => {
    if (call.by_reference || call.recipient_cut) return call; // actions.ts holdRefusal says why
    try {
      const out = new Parts();
      if (call.source === "mcp" || call.source === "web") toolCall(call, view, ctx, out);
      else shellSend(call, calls.length, view, ctx, out);
      const screen = out.lines.join("\n");
      if (screen.length > SCREEN_MAX) throw new Unclear("it has more parts than Align can show the person", "Split it into smaller sends.");
      if ((out.target?.length ?? 0) > TARGET_MAX) throw new Unclear("the address it goes to is longer than Align can show the person", "Send it to one address with a shorter name.");
      const payload = JSON.stringify(["align-send-seal-v2", call.payload_sha256, out.target, out.bind]);
      return { ...call, texts: together(call.texts, out.texts), payload_sha256: sha(payload), seal: { refusal: null, target: out.target, screen, files: out.files } };
    } catch (err) {
      const [why, how] = err instanceof Unclear ? [err.why, err.how] : ["Align could not read what it sends", "Try again, or ask the person to run it."];
      return refusedCall(call, refusalText(why, how));
    }
  });
}

/** The call with a refusal: it is never held, and `text` is what the agent is told. */
function refusedCall(call: OutboundCall, text: string): OutboundCall {
  const seal: SendSeal = { refusal: text, target: null, screen: "", files: [] };
  return { ...call, seal };
}

/** Both lists' texts, each once, OUTBOUND_TEXT_MAX characters in all. */
function together(a: readonly string[], b: readonly string[]): string[] {
  const out = [...a];
  let room = OUTBOUND_TEXT_MAX - a.reduce((n, t) => n + t.length, 0);
  for (const t of b) {
    if (room <= 0 || !t || out.includes(t)) continue;
    out.push(t.slice(0, room));
    room -= t.length;
  }
  return out;
}

const SENDS: Readonly<Record<FormKind, (r: ReadForm, dir: string, ctx: SealContext, out: Parts) => void>> = {
  git_push: gitPush, gh: ghWrite, gh_api: ghApi, curl: curlSend, npm_publish: npmPublish, copy: copyFiles,
};

function shellSend(call: OutboundCall, sends: number, view: SealView, ctx: SealContext, out: Parts): void {
  const items = view.items.filter((it) => (it.kind === "shell" || it.kind === "git") && typeof it.target === "string");
  if (items.length !== 1 || view.items.some((it) => it.kind === "file_edit" && it.via !== "shell")) {
    throw new Unclear("the same call also does something else, which can change what is sent or where", "Make the send one plain command in a call of its own.");
  }
  const read = readSend(items[0].target as string, ctx.home);
  if (sends > 1) throw new Unclear(`the call makes ${sends} sends`, "Make one send per call.");
  if (call.tool !== read.form.words.split(" ")[0]) throw new Unclear("Align reads it in two ways", FORMS_TEXT);
  if (ctx.env.HOME === "set") throw new Unclear("Align could not read which variables are set around it", ASK);
  if (ctx.env.HOME && (ctx.home === null || realOf(ctx.env.HOME) !== realOf(ctx.home))) throw new Unclear("HOME is set around it to another folder, so programs read other settings there", ASK);
  let dir = view.cwd;
  if (dir === null || !path.isAbsolute(dir)) throw new Unclear("Align cannot tell which folder it runs in", NAME_FOLDER);
  for (const d of [...read.cds, ...(read.chdir === null ? [] : [read.chdir])]) {
    if (ctx.env.CDPATH && !/^\.{0,2}\//.test(d)) throw new Unclear("CDPATH is set, which can lead cd to another folder", NAME_FOLDER);
    dir = placed(dir, d, NAME_FOLDER);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Unclear(`there is no folder ${say(d)}`, NAME_FOLDER);
  }
  SENDS[read.form.kind](read, dir, ctx, out);
}

const valueOf = (r: ReadForm, name: string): string | null => r.flags.find((f) => f.name === name)?.value ?? null;
const has = (r: ReadForm, name: string): boolean => r.flags.some((f) => f.name === name);
const like = (r: ReadForm): string => `Write it like this: ${r.form.write}.`;

/** Put the flags on the screen in the order given; `own` names the ones the caller shows itself. */
function flagLines(r: ReadForm, dir: string, out: Parts, own: (f: GivenFlag) => boolean = () => false): void {
  for (const f of r.flags) {
    if (own(f) || f.takes === "quiet") continue;
    if (f.takes === "on") out.line("Option", f.name);
    else if (f.takes === "file") out.file(f.label, f.value, dir);
    else if (f.takes === "data" && f.value === "@-") throw new Unclear("it reads the body from standard input", `Put the body in a file first, in a call of its own, and name it: ${f.name} @body.txt.`);
    else if (f.takes === "data" && f.value.startsWith("@")) out.file(f.label, f.value.slice(1), dir);
    else {
      out.line(f.takes === "quiet=" ? `Option ${f.name}` : f.label, valueShown(f.value));
      if (f.takes === "text" || f.takes === "data") out.texts.push(f.value);
    }
  }
}

// ---- Paths -----------------------------------------------------------------------------------------------------------

/**
 * The path a name means from a folder. `cd` reads `..` in the text of the path, while a program that opens a file
 * follows links first, so a name that leads to two places is refused.
 */
function placed(dir: string, name: string, how: string): string {
  if (!name || name.length > 4096 || name.includes("\0")) throw new Unclear("it has an empty or overlong file name", how);
  const at = path.resolve(dir, name);
  let real = path.isAbsolute(name) ? path.parse(name).root : realOf(dir);
  for (const part of name.split(path.sep === "\\" ? /[\\/]/ : "/")) {
    if (part !== "" && part !== ".") real = part === ".." ? path.dirname(real) : realOf(path.join(real, part));
  }
  if (real !== realOf(at)) throw new Unclear(`${say(name)} leads through a link to two places`, "Name it by its full path, without .. and links.");
  return at;
}

/** Where a path leads once links are followed; a last name that is not there is kept. */
function realOf(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realOf(parent), path.basename(p));
  }
}

/**
 * The text of a settings file, or null when it is not there. One that is there and cannot be read whole may change what
 * is sent or where, so it refuses the send.
 */
function settings(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (st.isFile() && st.size <= 1024 * 1024) return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (/^(?:ENOENT|ENOTDIR)$/.test((err as NodeJS.ErrnoException).code ?? "")) return null;
  }
  throw new Unclear(`Align cannot read all of ${say(file)}, which can change what is sent or where`, ASK);
}

/** A proxy set in the environment carries the request; its address may hold a password, so only its name is shown. */
function proxyLine(ctx: SealContext, out: Parts): void {
  const set = Object.keys(ctx.env).filter((k) => /^(?:https?|all)_proxy$/i.test(k) && ctx.env[k]).sort();
  if (!set.length) return;
  out.line("Through", `the proxy ${set.join(" and ")} names`);
  out.bind.push(["proxy", set]);
}

// ---- curl, scp and rsync --------------------------------------------------------------------------------------------

const ADDRESS = /^(https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)(\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?(\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;

function curlSend(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const m = ADDRESS.exec(r.operands[0]);
  if (!m) throw new Unclear(`${say(r.operands[0])} is not one plain http or https address`, `Write the whole address in single quotes, without a user name, [ ] or { }. ${like(r)}`);
  if (r.first !== "-q" && r.first !== "--disable") {
    if (has(r, "-q")) throw new Unclear("curl reads -q only as its first option", "Put -q first.");
    for (const f of curlrc(ctx)) {
      let text: string | null;
      try {
        text = settings(f);
      } catch {
        throw new Unclear(`Align cannot read all of ${say(f)}, which adds options to every curl command`, NO_CURLRC);
      }
      if (/^\s*[^#\s]/m.test(text ?? "")) throw new Unclear(`${say(f)} adds options to every curl command`, NO_CURLRC);
    }
  }
  const method = valueOf(r, "-X");
  if (method !== null && !/^[A-Z]{3,10}$/.test(method)) throw new Unclear(`${say(method)} is not a method Align knows`, like(r));
  if (has(r, "-o") && valueOf(r, "-o") !== "/dev/null") throw new Unclear("-o writes the answer to a file", "Leave -o out, or use -o /dev/null.");
  if (/^@|%output/.test(valueOf(r, "-w") ?? "")) throw new Unclear("-w reads or writes a file", "Leave -w out, or give it plain text.");
  out.line("Address", quoted(queryShown(redactSecrets(r.operands[0]))));
  out.line("Method", method ?? "POST");
  headerLines(r, "-H", out);
  flagLines(r, dir, out, (f) => f.name === "-X" || f.name === "-H");
  proxyLine(ctx, out);
}

const NO_CURLRC = "Put -q first (curl -q ...), so curl leaves that file out.";

/** The files curl reads options from before the ones on the command line. */
function curlrc({ home, env }: SealContext): string[] {
  const folders = [env.CURL_HOME, env.XDG_CONFIG_HOME, home].filter((f): f is string => Boolean(f));
  if (!folders.every((f) => path.isAbsolute(f))) throw new Unclear("CURL_HOME or XDG_CONFIG_HOME is set around it to a folder Align cannot find", "Put -q first (curl -q ...), so curl reads no settings file.");
  return folders.flatMap((f) => [path.join(f, ".curlrc"), path.join(f, "_curlrc"), path.join(f, "curlrc"), path.join(f, ".config/curlrc")]);
}

const SECRET_QUERY = /token|secret|passw|pwd|auth|credential|session|signature|^sig$|(?:^|[_-])key$|apikey/i;

/** An address's query with the values of secret-looking names left out. */
const queryShown = (query: string): string =>
  query.replace(/([?&])([^=&]+)=([^&]+)/g, (all, lead: string, name: string) => (SECRET_QUERY.test(name) ? `${lead}${name}=(not shown)` : all));

const ROUTING_HEADER = /^(?:host|content-length|transfer-encoding|connection|upgrade|forwarded|x-forwarded-(?:host|server|prefix)|x-original-(?:host|url)|x-rewrite-url|x-host)$/i;

/** Every header's name. A value may be a credential, so it is bound with the command and not shown. */
function headerLines(r: ReadForm, flag: string, out: Parts): void {
  for (const f of r.flags) {
    if (f.name !== flag) continue;
    const name = /^([A-Za-z0-9_-]+)\s*:/.exec(f.value)?.[1];
    if (name === undefined || /[\r\n]/.test(f.value)) throw new Unclear("a header is not one name, a colon and a value", "Write each header as 'Name: value'.");
    if (ROUTING_HEADER.test(name)) throw new Unclear(`the header ${name} can send it to another place`, "Leave that header out and name the host in the address.");
    if (/^x-(?:http-)?method(?:-override)?$/i.test(name)) throw new Unclear(`the header ${name} changes the method of the request`, "Leave that header out and give the method with -X.");
    out.line("Header", `${name} (value not shown)`);
    out.texts.push(f.value);
  }
}

/** `[user@]host:path`, the only place scp and rsync may send to. */
const HOST_PATH = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(?!:)[A-Za-z0-9._~/@%+=,-]*$/;

function copyFiles(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const to = r.operands[r.operands.length - 1];
  if (!HOST_PATH.test(to)) throw new Unclear(`${say(to)} is not a host and a path`, like(r));
  const rsync = r.form.words === "rsync";
  if (rsync) {
    const set = Object.keys(ctx.env).find((k) => /^(?:RSYNC_|POPT_)/.test(k) && ctx.env[k]);
    if (set) throw new Unclear(`${set} is set around it and can change what rsync does`, ASK);
    if (fs.existsSync("/etc/popt")) throw new Unclear("/etc/popt can change what rsync's options do", "Use scp for these files.");
    if (ctx.home !== null && fs.existsSync(path.join(ctx.home, ".popt"))) throw new Unclear("~/.popt can change what rsync's options do", "Use scp for these files.");
  }
  out.line("To", quoted(to));
  for (const f of r.operands.slice(0, -1)) {
    if (f.includes(":")) throw new Unclear(`${say(f)} may name another computer`, "Name files on this computer, without a colon.");
    out.file("File", f, dir, !rsync);
  }
  flagLines(r, dir, out);
}

// ---- npm publish ----------------------------------------------------------------------------------------------------

/** npm settings that change nothing about what a publish sends or where. */
const NPMRC_PLAIN = /^(?:audit(?:-level)?|fund|save(?:-exact|-prefix)?|loglevel|color|progress|package-lock|engine-strict|strict-peer-deps|legacy-peer-deps|update-notifier|prefer-(?:offline|online)|cache|init[.-].*|yes|ignore-scripts|maxsockets|fetch-.*|timing|unicode|logs-.*|min-release-age|before)$/;
const PACK_SCRIPTS = ["prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish", "prepublish"];
/** What `npm run` sets for the programs it starts, which a publish does not send or follow. */
const NPM_RUN_ENV = /^(?:user-agent|node-gyp|npm-version|local-prefix|global-prefix|noproxy)$/;

function npmPublish(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const text = settings(path.join(dir, "package.json"));
  if (text === null) throw new Unclear("there is no package.json in its folder", `Start it in the package's own folder, for example cd /full/path && ${r.form.write}.`);
  let pkg: Record<string, unknown>;
  try {
    pkg = record(JSON.parse(text));
  } catch {
    throw new Unclear("Align cannot read its package.json", "Correct the file first.");
  }
  const { name, version } = pkg;
  if (typeof name !== "string" || typeof version !== "string") throw new Unclear("its package.json has no name or version", "Add both first.");
  if (inWorkspace(dir)) throw new Unclear("the folder is part of an npm workspace, which takes its settings from another folder", ASK);
  const scripts = PACK_SCRIPTS.filter((s) => record(pkg.scripts)[s] !== undefined);
  if (scripts.length && !has(r, "--ignore-scripts")) {
    throw new Unclear(`npm runs the package's ${scripts.join(" and ")} script, which can change what is published`, "Build it first, in a call of its own, then use npm publish --ignore-scripts.");
  }
  if ([pkg.bundleDependencies, pkg.bundledDependencies].some((b) => b === true || (Array.isArray(b) && b.length))) throw new Unclear("the package carries other packages from node_modules", ASK);
  const env = Object.keys(ctx.env).find((k) => {
    if (!ctx.env[k]) return false;
    const key = /^npm_config_(.+)$/i.exec(k)?.[1].toLowerCase().replace(/(?!^)_/g, "-");
    return key === undefined ? /^(?:PREFIX|DESTDIR|NODE_OPTIONS)$/.test(k) : !NPMRC_PLAIN.test(key) && !NPM_RUN_ENV.test(key);
  });
  if (env) throw new Unclear(`${env} is set around it and can change where npm publishes`, ASK);
  const own = record(pkg.publishConfig) as Record<string, string | undefined>;
  const odd = Object.keys(own).find((k) => typeof own[k] !== "string" || !/^(?:registry|access|tag|@[\w.-]+:registry)$/.test(k));
  if (odd !== undefined) throw new Unclear(`publishConfig in package.json sets ${say(odd)}`, ASK);
  const files = npmSettings(dir, ctx);
  const setting = (key: string): string | undefined => files.find((f) => f.has(key))?.get(key);
  const scope = name.startsWith("@") ? `${name.split("/")[0]}:registry` : null;
  const registry = (scope === null ? undefined : (own[scope] ?? setting(scope))) ?? own.registry ?? setting("registry") ?? "https://registry.npmjs.org/";
  if (!/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[\w./~@%-]*)?$/.test(registry)) throw new Unclear(`Align cannot read the registry address ${say(registry)}`, ASK);
  const folder = folderDigest(dir, out);
  const access = valueOf(r, "--access") ?? own.access;
  out.target = `${name}@${version} to ${registry.replace(/\/$/, "")}`;
  out.line("Package", quoted(`${name}@${version}`));
  out.line("Registry", quoted(registry));
  out.line("Tag", quoted(valueOf(r, "--tag") ?? own.tag ?? "latest"));
  if (access) out.line("Access", quoted(access));
  if (has(r, "--ignore-scripts")) out.line("Option", "--ignore-scripts");
  out.line("Folder", `${pathShown(dir)}, ${folder.files.toLocaleString("en-US")} files, ${bytesShown(folder.bytes)}, SHA-256 ${folder.digest.slice(0, 16)}; npm leaves out what the package's files list and ignore files say`);
  proxyLine(ctx, out);
  out.bind.push(["package", name, version, registry, folder.digest]);
}

/** The settings files npm reads for a folder, strongest first: the folder's, the user's, the global one and npm's own. */
function npmSettings(dir: string, ctx: SealContext): Map<string, string>[] {
  const [npm, node] = (ctx.env[NPM_FOLDERS] ?? "").split("\n");
  if (ctx.home === null || !npm || !node || !path.isAbsolute(npm) || !path.isAbsolute(node)) throw new Unclear("Align cannot tell which npm runs, so it does not know every setting that npm reads", ASK);
  const own = npmrc(path.join(dir, ".npmrc"));
  if (own.has("prefix")) throw new Unclear("the .npmrc of the folder sets prefix, which moves npm's other settings", "Take prefix out of that file.");
  const user = npmrc(path.join(ctx.home, ".npmrc"));
  const builtin = npmrc(path.join(npm, "npmrc"));
  // The global file is in the prefix, which the user's file or npm's own may set.
  const prefix = (user.get("prefix") ?? builtin.get("prefix") ?? node).replace(/^~(?=\/)/, ctx.home);
  if (!path.isAbsolute(prefix) || /[$\\;#"']/.test(prefix)) throw new Unclear(`npm's setting prefix is ${say(prefix)}, and Align cannot tell which folder that is`, ASK);
  return [own, user, npmrc(path.join(prefix, "etc/npmrc")), builtin];
}

/** Whether a folder above lists npm workspaces. */
function inWorkspace(dir: string): boolean {
  for (let at = path.dirname(dir); at !== path.dirname(at); at = path.dirname(at)) {
    if (/"workspaces"/.test(settings(path.join(at, "package.json")) ?? "")) return true;
  }
  return false;
}

/** The registries and the prefix one npm config file sets. A setting Align does not know may change the publish, so it refuses. */
function npmrc(file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of (settings(file) ?? "").split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    const eq = line.indexOf("=");
    const key = (eq < 0 ? line : line.slice(0, eq)).trim();
    if (/^(?:registry|prefix|@[\w.-]+:registry)$/.test(key) && !line.includes("${")) out.set(key, line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
    else if (!NPMRC_PLAIN.test(key) && !/^\/\/[^\s]+:_?[\w-]+$/.test(key)) throw new Unclear(`${say(file)} sets ${say(key)}, which can change what npm publishes or where`, ASK);
  }
  return out;
}

/** One hash over every file of a package folder by its path in it; `.git` and its own `node_modules` are never published. */
function folderDigest(root: string, out: Parts): { files: number; bytes: number; digest: string } {
  const hash = createHash("sha256");
  let files = 0;
  let seen = 0;
  let bytes = 0;
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const at = path.join(dir, e.name);
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === ".git" || name === "node_modules") continue;
      if (++seen > FOLDER_FILES_MAX) throw new Unclear("the folder it sends has more files than Align checks", ASK);
      if (e.isDirectory()) walk(at, name);
      else if (e.isSymbolicLink()) hash.update(`l\0${name}\0${fs.readlinkSync(at)}\0`);
      else if (e.isFile()) {
        out.take(fs.statSync(at).size, "the folder it sends");
        const data = fs.readFileSync(at);
        files++;
        bytes += data.length;
        hash.update(`f\0${name}\0${sha(data)}\0`);
      }
    }
  };
  walk(root, "");
  return { files, bytes, digest: hash.digest("hex") };
}

// ---- Git ------------------------------------------------------------------------------------------------------------

type Entry = GitConfigEntry & { readonly maybe: boolean };
interface GitPlace { readonly common: string; readonly gitDir: string }

/** The repository of a folder and its settings, or a refusal when Align cannot read them all. */
function configOf(cwd: string, ctx: SealContext): { git: GitPlace; entries: readonly Entry[] } {
  if (otherConfigHome(ctx) && ctx.env.XDG_CONFIG_HOME !== process.env.XDG_CONFIG_HOME) throw new Unclear("XDG_CONFIG_HOME is set around it, so Git may read other settings", ASK);
  const git = remoteGitDir(cwd);
  if (git === null) throw new Unclear("Align found no Git repository in its folder", NAME_FOLDER);
  const cfg = gitRemoteConfig(git, ctx.home);
  if (cfg.unknown) throw new Unclear("Align could not read all of Git's settings for this folder", "Ask the person to check the Git configuration.");
  return { git, entries: cfg.entries };
}

/** Whether XDG_CONFIG_HOME leads programs to another folder than ~/.config. */
const otherConfigHome = ({ env, home }: SealContext): boolean => Boolean(env.XDG_CONFIG_HOME) && (home === null || path.resolve(env.XDG_CONFIG_HOME as string) !== path.join(home, ".config"));

const valuesIn = (entries: readonly Entry[], section: string, sub: string | null, key: string): string[] =>
  entries.filter((e) => e.section === section && e.sub === sub && e.key === key).map((e) => e.value ?? "true");

/** `url` after the longest matching url.<base>.insteadOf (or pushInsteadOf) prefix, or null when none matches. */
function rewritten(entries: readonly Entry[], url: string, key: "insteadof" | "pushinsteadof"): string | null {
  let best: Entry | null = null;
  for (const e of entries) {
    if (e.section !== "url" || e.key !== key || !e.value || !url.startsWith(e.value)) continue;
    if (best === null || e.value.length > (best.value as string).length) best = e;
  }
  return best === null ? null : (best.sub ?? "") + url.slice((best.value as string).length);
}

/** The addresses a push to `remote` goes to: its pushurl values, else its url values, with the URL rewrites Git applies. */
function pushUrls(entries: readonly Entry[], remote: string): string[] | null {
  const urls = valuesIn(entries, "remote", remote, "url");
  const push = valuesIn(entries, "remote", remote, "pushurl");
  if (push.length) return push.map((u) => rewritten(entries, u, "insteadof") ?? u);
  if (urls.length) return urls.map((u) => rewritten(entries, u, "pushinsteadof") ?? rewritten(entries, u, "insteadof") ?? u);
  return null;
}

/** Without the conditional settings and with them: when the two differ, where it goes is not known. */
function agreed<T>(entries: readonly Entry[], how: string, read: (e: readonly Entry[]) => T): T {
  const plain = read(entries.filter((e) => !e.maybe));
  const all = read(entries);
  if (JSON.stringify(plain) !== JSON.stringify(all)) throw new Unclear("a conditional include in Git's settings may change where it goes", how);
  return all;
}

/** An address without the user name and password in it. */
const cleanUrl = (url: string): string => redactSecrets(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1"));
const isSsh = (url: string): boolean => (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? /^(?:ssh|git\+ssh|ssh\+git):/i.test(url) : /^[^/]+:/.test(url));
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** A branch or tag name in plain letters. */
const PLAIN_REF = /^(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9_][A-Za-z0-9._/@%+=,-]*$/;
/** core.sshCommand with only a key and options that keep the address. */
const PLAIN_SSH = /^ssh(?: -i [\w./~-]+| -o IdentitiesOnly=yes| -F \/dev\/null)*$/;
const OFF = /^(?:false|no|off|0|)$/i;

/** The first setting that adds content or a place to a push that the command does not show, or null. */
function addedBySettings(e: readonly Entry[], r: ReadForm, remote: string, written: boolean, modules: boolean): string | null {
  const on = (section: string, key: string): boolean => !OFF.test(valuesIn(e, section, null, key).at(-1) ?? "");
  for (const key of ["mirror", "vcs", "receivepack", ...(written ? [] : ["push"])]) if (valuesIn(e, "remote", remote, key).some((v) => !OFF.test(v))) return `remote.${remote}.${key}`;
  if (valuesIn(e, "push", null, "pushoption").some(Boolean)) return "push.pushOption";
  if (on("push", "followtags") && !has(r, "--no-follow-tags")) return "push.followTags";
  if (modules && !has(r, "--no-recurse-submodules") && (on("submodule", "recurse") || !/^(?:check)?$/i.test((valuesIn(e, "push", null, "recursesubmodules").at(-1) ?? "").replace(OFF, "")))) return "push.recurseSubmodules";
  if (!written && /^(?:upstream|tracking)$/i.test(valuesIn(e, "push", null, "default").at(-1) ?? "")) return "push.default";
  return null;
}

/** Settings of Git's http section that change neither what a push sends nor where. */
const HTTP_PLAIN = /^(?:postbuffer|lowspeed(?:limit|time)|version|useragent|noepsv|maxrequests|minsessions|emptyauth|delegation|proactiveauth|savecookies|cookiefile|proxyauthmethod|(?:proxy)?ssl(?:backend|version|cipherlist|cainfo|capath|cert|certtype|certpasswordprotected|key|keytype|try|autoclientcert)|pinnedpubkey|keepalive\w*|schannel\w*|maxretr\w+|retryafter)$/;

/** Each http setting that a push over https follows, as the screen shows it and as it is bound. One Align does not know refuses. */
function httpSettings(e: readonly Entry[]): [string, string][] {
  const out: [string, string][] = [];
  for (const x of e) {
    if (x.section !== "http" || x.key === "proxy" || HTTP_PLAIN.test(x.key)) continue;
    const value = x.value ?? "true";
    const header = x.key === "extraheader" ? /^([A-Za-z0-9_-]+)\s*:/.exec(value)?.[1] : undefined;
    if (x.key === "followredirects" && /^(?:initial|false|no|off|0|)$/i.test(value)) continue;
    if (x.key === "sslverify") {
      if (OFF.test(value)) out.push(["http.sslVerify is off: Git does not check that the address is the real one", `${x.sub} sslverify off`]);
    } else if (x.key === "extraheader" && value === "") continue;
    else if (header !== undefined && !ROUTING_HEADER.test(header)) out.push([`http.extraHeader sends the header ${header} (value not shown)`, `${x.sub} ${value}`]);
    else throw new Unclear(`Git's setting http.${say(x.key)} can lead this push to another place`, "Ask the person to run it, or to take that setting out.");
  }
  return out;
}

function gitPush(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const moved = Object.keys(ctx.env).find((k) => k.startsWith("GIT_") && ctx.env[k]);
  if (moved) throw new Unclear(`${moved} is set around it and can change where Git pushes`, "Ask the person to run it, or to start the session without that variable.");
  const { git, entries } = configOf(dir, ctx);
  const [remote, spec] = r.operands;
  const how = like(r);
  const colon = spec.indexOf(":");
  const deletes = has(r, "--delete");
  if (spec.startsWith("+")) throw new Unclear("a + in front of the branch forces the push", `Use --force instead. ${how}`);
  if (colon === 0 || (deletes && colon > 0)) throw new Unclear("it deletes a branch in a form Align does not read", "Use git push --delete REMOTE BRANCH.");
  const src = colon > 0 ? spec.slice(0, colon) : spec;
  const top = topOf(dir);
  const modules = fs.existsSync(path.join(top, ".gitmodules")) || fs.existsSync(path.join(git.common, "modules"));

  const to = agreed(entries, NAME_REMOTE, (e) => {
    const known = pushUrls(e, remote);
    return {
      known: known !== null, urls: known ?? [rewritten(e, remote, "pushinsteadof") ?? rewritten(e, remote, "insteadof") ?? remote],
      added: addedBySettings(e, r, remote, colon > 0 || deletes, modules),
      ssh: valuesIn(e, "core", null, "sshcommand").at(-1) ?? null, program: valuesIn(e, "core", null, "gitproxy").length > 0,
      proxies: e.filter((x) => (x.section === "http" || (x.section === "remote" && x.sub === remote)) && x.key === "proxy" && x.value).map((x) => cleanUrl(x.value as string)),
      hooks: valuesIn(e, "core", null, "hookspath").at(-1) ?? null,
    };
  });
  const http = to.urls.some((u) => /^https?:/i.test(u)) ? agreed(entries, NAME_REMOTE, httpSettings) : [];
  if (to.added !== null) {
    throw new Unclear(`Git's setting ${say(to.added)} changes what this push sends or where`,
      "Write the branch on both sides (git push REMOTE BRANCH:BRANCH), add --no-follow-tags or --no-recurse-submodules for those settings, or ask the person to run it.");
  }
  if (PLAIN_REF.test(remote) && ["remotes", "branches"].some((d) => fs.existsSync(path.join(git.common, d, remote)))) throw new Unclear(`the remote ${say(remote)} is set in a file Align does not read`, NAME_REMOTE);
  const places = to.urls.map((url) => {
    if (/::/.test(url)) throw new Unclear(`${say(url)} runs a program to reach the remote`, NAME_REMOTE);
    if (normalizeRemoteUrl(url) === null) {
      const folder = url.replace(/^file:\/\//i, "");
      if (!path.isAbsolute(folder)) throw new Unclear(to.known ? `the address ${say(url)} is not a full one` : `no remote named ${say(url)} is set`, NAME_REMOTE);
      return `the folder ${maskUser(path.resolve(folder))}`;
    }
    if (/[^\x21-\x7e]/.test(url)) throw new Unclear("its address has a character Align does not read there", NAME_REMOTE);
    if (isSsh(url) && (to.program || (to.ssh !== null && !PLAIN_SSH.test(to.ssh)))) throw new Unclear("core.sshCommand or core.gitProxy in Git's settings runs another program to reach the address", "Use the https address of the remote, or ask the person to run it.");
    return cleanUrl(url);
  });
  out.target = places.join(" and ");
  out.bind.push(["push", to.urls, to.ssh, to.proxies, http]);
  for (const p of places) out.line("To", quoted(p));
  for (const p of to.proxies) out.line("Through", `the proxy ${quoted(p)}`);
  for (const [shown] of http) out.line("Git setting", shown);
  proxyLine(ctx, out);

  if (deletes) {
    const gone = refName(src, how);
    out.line("Deletes", quoted(gone));
    out.target += `, deletes ${gone}`;
  } else {
    const from = source(git, src, how);
    const dest = refName(colon > 0 ? spec.slice(colon + 1) : from.name, how);
    out.line("Updates", quoted(dest));
    out.line("From", `${quoted(src)}, commit ${from.id}`);
    out.target += `, commit ${from.id.slice(0, 7)}`;
    out.bind.push(["commit", from.id, dest]);
    out.lines.push(...commitLines(git, from.id, to.known ? remote : null));
  }
  flagLines(r, dir, out);
  if (!has(r, "--no-verify")) hookLine(git, top, to.hooks, ctx, out);
}

/** The branch or tag a push updates or deletes, by a plain name. */
function refName(name: string | null, how: string): string {
  if (name === null || name === "HEAD" || !PLAIN_REF.test(name) || (/^refs\//i.test(name) && !/^refs\/(?:heads|tags)\/./.test(name))) throw new Unclear(name === null ? "it does not say which branch it updates" : `${say(name)} is not a plain branch or tag name`, how);
  return name;
}

/** The commit a push takes, and the branch or tag name it has on both sides when the push names only one. */
function source(git: GitPlace, src: string, how: string): { id: string; name: string | null } {
  if (COMMIT.test(src)) return { id: src, name: null };
  if (!PLAIN_REF.test(src)) throw new Unclear(`${say(src)} is not a plain branch name`, how);
  if (fs.existsSync(path.join(git.common, "reftable"))) throw new Unclear("the repository keeps its branches in a form Align does not read", ASK);
  if (src === "HEAD") {
    const head = /^ref:\s*(refs\/heads\/\S+)\s*$/.exec(looseRef(git.gitDir, "HEAD") ?? "")?.[1];
    const id = head ? refValue(git, head, 0) : null;
    if (!head || id === null) throw new Unclear("no branch is checked out", how);
    return { id, name: head.slice("refs/heads/".length) };
  }
  const names = src.startsWith("refs/") ? [src] : [`refs/heads/${src}`, `refs/tags/${src}`, `refs/${src}`, `refs/remotes/${src}`, `refs/remotes/${src}/HEAD`];
  const found = names.flatMap((n) => {
    const id = refValue(git, n, 0);
    return id === null ? [] : [{ id, name: src, ref: n }];
  });
  if (found.length !== 1 || !/^refs\/(?:heads|tags)\//.test(found[0].ref)) {
    throw new Unclear(found.length > 1 ? `${say(src)} is the name of a branch and of something else` : `there is no branch or tag ${say(src)}`, "Name a branch that exists, as refs/heads/NAME:refs/heads/NAME, or a tag as refs/tags/NAME:refs/tags/NAME.");
  }
  return found[0];
}

/** The file of a ref, or null when it has none. Git reads a link there in a way of its own, so one is refused. */
function looseRef(dir: string, name: string): string | null {
  const at = path.join(dir, name);
  const st = fs.lstatSync(at, { throwIfNoEntry: false });
  if (!st || st.isDirectory()) return null;
  if (!st.isFile()) throw new Unclear(`Align cannot read the branch or tag ${say(name)}`, ASK);
  return settings(at);
}

/**
 * The commit of a branch or tag. Every checkout of a repository shares them in its common folder; a file of the same
 * name in one checkout's own folder is not the branch. A file Git would not read is refused, and never read past.
 */
function refValue(git: GitPlace, name: string, depth: number): string | null {
  if (name.split("/").some((p) => p === "" || p === "." || p === "..")) return null;
  const text = looseRef(/^refs\/(?:bisect|worktree|rewritten)\//.test(name) ? git.gitDir : git.common, name)?.trimEnd();
  const broken = new Unclear(`the repository's file for ${say(name)} is damaged, so Align cannot tell which commit is sent`, "Ask the person to check the repository with git fsck.");
  if (text !== undefined) {
    const to = /^ref:\s*(refs\/\S+)$/.exec(text)?.[1];
    if (to && depth < 5) return refValue(git, to, depth + 1);
    if (!COMMIT.test(text)) throw broken;
    return text;
  }
  const packed = packedRefs(git.common);
  const at = packed.indexOf(` ${name}\n`);
  if (at < 0) return null;
  const id = packed.slice(packed.lastIndexOf("\n", at) + 1, at);
  if (!COMMIT.test(id) || packed.indexOf(` ${name}\n`, at + 1) >= 0) throw broken;
  return id;
}

function packedRefs(common: string): string {
  const file = path.join(common, "packed-refs");
  try {
    if (fs.statSync(file).size > PACKED_MAX) throw new Unclear("the repository has too many refs for Align to read", ASK);
    return `${fs.readFileSync(file, "utf8")}\n`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    if (err instanceof Unclear) throw err;
    throw new Unclear("Align cannot read the repository's packed branches", ASK);
  }
}

/** The commits last fetched from a remote (from every remote when the push names an address). */
function fetchedTips(git: GitPlace, remote: string | null): Set<string> {
  const root = remote === null ? "refs/remotes" : `refs/remotes/${remote}`;
  const out = new Set<string>();
  const walk = (rel: string, depth: number): void => {
    let list: fs.Dirent[] = [];
    try {
      list = fs.readdirSync(path.join(git.common, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (out.size > REFS_MAX || depth > 20) return;
      if (e.isDirectory()) walk(`${rel}/${e.name}`, depth + 1);
      else {
        const id = settings(path.join(git.common, rel, e.name))?.trim() ?? "";
        if (COMMIT.test(id)) out.add(id);
      }
    }
  };
  walk(root, 0);
  for (const m of packedRefs(git.common).matchAll(/^([0-9a-f]{40,64}) (refs\/remotes\/\S+)$/gm)) if (m[2].startsWith(`${root}/`)) out.add(m[1]);
  return out;
}

/** A commit or tag Git keeps in a file of its own, as it does a recent one; null when it is packed or not there. */
function looseObject(git: GitPlace, id: string): { type: string; text: string } | null {
  try {
    const data = inflateSync(fs.readFileSync(path.join(git.common, "objects", id.slice(0, 2), id.slice(2))), { maxOutputLength: 1024 * 1024 });
    const at = data.indexOf(0);
    return { type: data.subarray(0, at).toString("latin1").split(" ")[0], text: data.subarray(at + 1).toString("utf8") };
  } catch {
    return null;
  }
}

/** The commits a push carries that were not on the remote when it was last fetched, newest first. */
function commitLines(git: GitPlace, tip: string, remote: string | null): string[] {
  const known = fetchedTips(git, remote);
  const named: string[] = [];
  const seen = new Set<string>([tip]);
  const queue = [tip];
  let count = 0;
  let unread = false;
  for (let i = 0; i < queue.length && count < COMMITS_MAX; i++) {
    const id = queue[i];
    if (known.has(id)) continue;
    const o = looseObject(git, id);
    if (o === null || (o.type !== "commit" && o.type !== "tag")) {
      unread = true;
      continue;
    }
    const end = o.text.indexOf("\n\n");
    for (const m of o.text.slice(0, end).matchAll(/^(?:parent|object) (\S+)$/gm)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      queue.push(m[1]);
    }
    if (o.type === "tag") continue;
    count++;
    if (named.length < COMMITS_NAMED) named.push(`Commit: ${id.slice(0, 10)} ${valueShown(o.text.slice(end + 2).split("\n")[0], 120)}`);
  }
  if (!count) return [unread ? "Commits: Align could not list them (Git keeps them packed)" : "Commits: none that were not on the remote when it was last fetched"];
  const since = known.size ? "not on the remote when it was last fetched" : "in its history (nothing was fetched from the remote yet)";
  return [`Commits: ${unread || count >= COMMITS_MAX ? "at least " : ""}${count} ${since}${count > named.length ? `, the newest ${named.length} below` : ""}`, ...named];
}

/** The top folder of the checkout `dir` is in. */
function topOf(dir: string): string {
  for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) if (fs.existsSync(path.join(at, ".git"))) return at;
  return dir;
}

/** The pre-push hook Git runs first. Align does not read what it does. */
function hookLine(git: GitPlace, top: string, hooks: string | null, ctx: SealContext, out: Parts): void {
  if (hooks !== null && /^(?:~(?!\/)|%\()/.test(hooks)) throw new Unclear("Align cannot tell which folder Git's setting core.hooksPath names", "Ask the person to run it.");
  const folder = hooks === null ? path.join(git.common, "hooks") : hooks.startsWith("~/") && ctx.home !== null ? path.join(ctx.home, hooks.slice(2)) : path.resolve(top, hooks);
  const at = path.join(folder, "pre-push");
  const st = fs.statSync(at, { throwIfNoEntry: false });
  if (!st?.isFile() || !(st.mode & 0o111)) return;
  out.line("Runs first", `the pre-push hook ${pathShown(at)}, which Align does not check`);
  out.bind.push(["hook", at, sha(settings(at) ?? "")]);
}

// ---- gh -------------------------------------------------------------------------------------------------------------

const REPO_NAME = /^(?:([A-Za-z0-9.-]+\.[A-Za-z0-9-]+(?::\d+)?)\/)?([A-Za-z0-9][\w.-]*)\/([\w.-]+)$/;

const NAME_HOST = "Name the host too: --repo HOST/OWNER/NAME (gh api: --hostname HOST).";
/** Settings of gh that change what it prints and asks. */
const GH_PLAIN = /^(?:git_protocol|editor|prompt|prefer_editor_prompt|pager|browser|version|color_labels|accessible_colors|accessible_prompter|spinner|telemetry)$/;

/** A line of a YAML file as `key: value` with the value on the same line, or null when it is anything else. */
function yamlLine(line: string): { indent: number; key: string; value: string } | null {
  const m = /^( *)([\w.-]+):(?: +(.*))?$/.exec(line.replace(/\s+$/, ""));
  if (!m) return null;
  const raw = m[3] ?? "";
  const value = raw.startsWith("#") ? "" : raw.replace(/ #.*$/, "").trimEnd();
  if ((value !== "{}" && /^[[{|>&*!%@`?-]/.test(value)) || (/^["']/.test(value) && !/^(?:"[^"\\]*"|'[^']*')$/.test(value))) return null;
  return { indent: m[1].length, key: m[2], value: value.replace(/^(["'])(.*)\1$/, "$2") };
}

/**
 * The hosts gh is signed in to, from its two settings files as gh writes them. A setting or a form Align does not know
 * may name another host or another way to reach one, so it refuses.
 */
function ghHosts(ctx: SealContext): string[] {
  const set = ctx.env.GH_CONFIG_DIR ? "GH_CONFIG_DIR" : otherConfigHome(ctx) ? "XDG_CONFIG_HOME" : null;
  if (set) throw new Unclear(`${set} is set around it, so gh reads other settings`, ASK);
  if (ctx.home === null) throw new Unclear("Align does not know the home folder gh reads its settings in", ASK);
  const folder = path.join(ctx.home, process.platform === "win32" ? "AppData/Roaming/GitHub CLI" : ".config/gh");
  const lines = (name: string): string[] => (settings(path.join(folder, name)) ?? "").split(/\r?\n/).filter((l) => !/^\s*(?:#.*)?$/.test(l));
  const unread = (name: string, l: string): Unclear => new Unclear(`Align cannot read ${say(l.trim().split(":")[0])} in gh's file ${name}, which can change the host gh uses`, ASK);
  let aliases = false;
  for (const l of lines("config.yml")) {
    if (aliases && /^\s/.test(l)) {
      if (/^\s*(?:["'?]|(?:pr|issue|release|api)\b)/.test(l)) throw unread("config.yml", l);
      continue;
    }
    const at = yamlLine(l);
    aliases = at?.key === "aliases";
    if (at?.key === "http_unix_socket" && at.value !== "") throw new Unclear("gh's setting http_unix_socket sends its requests to another program", ASK);
    if (!at || at.indent || !(GH_PLAIN.test(at.key) || ((aliases || at.key === "http_unix_socket") && at.value === "") || (aliases && at.value === "{}"))) throw unread("config.yml", l);
  }
  const hosts: string[] = [];
  let step = 0;
  let users = false;
  for (const l of lines("hosts.yml")) {
    const at = yamlLine(l);
    if (!at) throw unread("hosts.yml", l);
    if (!at.indent) {
      if (at.value !== "" || hosts.includes(at.key)) throw unread("hosts.yml", l);
      hosts.push(at.key);
      step = 0;
      users = false;
      continue;
    }
    step ||= at.indent;
    if (at.indent === step) users = at.key === "users" && at.value === "";
    if (!hosts.length || at.indent < step || (at.indent > step && !users) || (at.indent === step && !users && !/^(?:user|oauth_token|git_protocol|editor|prompt|pager|browser)$/.test(at.key))) throw unread("hosts.yml", l);
  }
  return hosts;
}

/** The host gh uses when the command names none: the one it is signed in to. */
function ghHost(ctx: SealContext, hosts: readonly string[]): string {
  if (ctx.env.GH_HOST) throw new Unclear("GH_HOST is set around it and can change the host gh uses", NAME_HOST);
  if (hosts.length > 1) throw new Unclear(`gh is signed in to ${hosts.length} hosts and the command does not say which one`, NAME_HOST);
  return hosts[0] ?? "github.com";
}

/** The repository gh picks from the folder's remotes. */
function folderRepo(dir: string, ctx: SealContext): string {
  const { entries } = configOf(dir, ctx);
  const place = agreed(entries, NAME_REPO, (e) => {
    const remotes = new Map<string, string>();
    let chosen: string | null = null;
    for (const x of e) if (x.section === "remote" && x.sub !== null && x.key === "url" && x.value && !remotes.has(x.sub)) remotes.set(x.sub, rewritten(e, x.value, "insteadof") ?? x.value);
    for (const x of e) {
      // `gh repo set-default` writes remote.<name>.gh-resolved: `base` for that remote, or OWNER/NAME on its host.
      if (x.section !== "remote" || x.sub === null || x.key !== "gh-resolved" || !x.value) continue;
      const at = normalizeRemoteUrl(remotes.get(x.sub) ?? "");
      if (at !== null) chosen = x.value === "base" ? at : `${at.split("/")[0]}/${x.value}`;
    }
    const all = [...new Set([...remotes.values()].map((u) => normalizeRemoteUrl(u)).filter((u): u is string => u !== null))];
    return { chosen: chosen ?? (all.length === 1 ? all[0] : null), many: all.length };
  });
  if (place.chosen === null || !REPO_NAME.test(place.chosen)) {
    throw new Unclear(place.many > 1 ? "the folder has several remotes and Align cannot tell which one gh would use" : "the folder names no repository on a host gh knows", NAME_REPO);
  }
  return place.chosen;
}

function ghWrite(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const hosts = ghHosts(ctx);
  const [, group, verb] = r.form.words.split(" ");
  const how = like(r);
  const release = group === "release";
  const [word, path_] = group === "pr" ? ["Pull request", "pull"] : ["Issue", "issues"];
  const thing = r.operands[0] ?? null;
  const url = thing === null || release ? null : /^https:\/\/([A-Za-z0-9.-]+\/[\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d{1,10})$/.exec(thing);
  if (thing !== null && !release && (url ? url[2] !== path_ : !/^\d{1,10}$/.test(thing))) throw new Unclear(`${say(thing)} is not the number or the full address of ${group === "pr" ? "a pull request" : "an issue"}`, how);
  const named = valueOf(r, "--repo");
  if (url && named !== null) throw new Unclear("it names the repository twice", "Give the full address, or a number and --repo.");
  let repo: string;
  if (url) repo = url[1];
  else if (named !== null) {
    const m = REPO_NAME.exec(named);
    if (!m) throw new Unclear(`${say(named)} is not a repository name Align reads`, NAME_REPO);
    repo = `${m[1] ?? ghHost(ctx, hosts)}/${m[2]}/${m[3]}`;
  } else {
    if (ctx.env.GH_REPO) throw new Unclear("GH_REPO is set around it", NAME_REPO);
    const host = ghHost(ctx, hosts);
    repo = folderRepo(dir, ctx);
    if (repo.split("/")[0] !== host) throw new Unclear(`the folder's repository is on ${say(repo.split("/")[0])} and gh is signed in to ${say(host)}`, NAME_HOST);
  }
  out.target = `https://${repo}`;
  out.line("Repository", quoted(repo));
  if (thing !== null && !release) out.line(word, url ? url[3] : thing);
  if (verb === "edit" && !r.flags.some((f) => f.name !== "--repo")) throw new Unclear("it does not say what to change", how);
  for (const f of ["--match-head-commit", "--target"]) {
    if (has(r, f) && !/^[0-9a-f]{40}$/.test(valueOf(r, f) as string)) throw new Unclear(`${f} needs the full commit, since a branch can move after it is approved`, how);
  }
  if (release) {
    if (!PLAIN_REF.test(thing as string)) throw new Unclear(`${say(thing as string)} is not a plain tag name`, how);
    out.line("Tag", quoted(thing as string));
  }
  flagLines(r, dir, out, (f) => f.name === "--repo");
  for (const f of r.operands.slice(1)) {
    if (/[*?[\]#]/.test(f)) throw new Unclear(`${say(f)} may name several files or a label`, "Name each file by its plain path, without a # label.");
    out.file("File", f, dir);
  }
  proxyLine(ctx, out);
}

function ghApi(r: ReadForm, dir: string, ctx: SealContext, out: Parts): void {
  const hosts = ghHosts(ctx);
  const at = r.operands[0].replace(/^\//, "");
  if (/^graphql(?:$|[/?])/i.test(at)) {
    throw new Unclear("it is a GraphQL call that Align does not read as a query only", "For a change use gh pr, gh issue or a REST path (gh api repos/OWNER/NAME/...). For a read write the query in the command: -f query='query { ... }'.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/?=&,+@-]*$/.test(at) || at.includes("..")) throw new Unclear(`${say(at)} is not one plain path of the GitHub API`, `Write the path out, without { } and without a host. ${like(r)}`);
  const method = valueOf(r, "--method") ?? "POST";
  if (!/^(?:POST|PUT|PATCH|DELETE)$/.test(method)) throw new Unclear(`${say(method)} is not a method Align knows`, like(r));
  const host = valueOf(r, "--hostname") ?? ghHost(ctx, hosts);
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new Unclear(`${say(host)} is not a host name`, like(r));
  out.target = `on ${host}`;
  out.line("Host", quoted(host));
  out.line("API path", quoted(queryShown(redactSecrets(at))));
  out.line("Method", method);
  headerLines(r, "--header", out);
  for (const f of r.flags) {
    if (f.name !== "--field" && f.name !== "--raw-field") continue;
    const eq = f.value.indexOf("=");
    if (eq <= 0) throw new Unclear(`the field ${say(f.value)} is not NAME=TEXT`, like(r));
    const value = f.value.slice(eq + 1);
    if (f.name === "--field" && /^@|\{/.test(value)) throw new Unclear(`gh fills in the field ${say(f.value.slice(0, eq))} from a file or the folder`, "Use -f NAME='TEXT', which sends the text as written.");
    out.line(`Field ${quoted(f.value.slice(0, Math.min(eq, 200)))}`, valueShown(value));
    out.texts.push(value);
  }
  flagLines(r, dir, out, (f) => f.takes !== "quiet=");
  proxyLine(ctx, out);
}

// ---- Tools of connected apps ----------------------------------------------------------------------------------------

/** Argument names an app's tool takes a file on this computer by, and the endings that say it is something else. */
const FILE_ARGUMENT = /^(?:files?|documents?|media|images?|photos?|videos?)$|^(?:attach|local|upload)|(?:^|_)(?:attachment|local|upload)s?(?:_|$)|file_?(?:path|uri)s?$/i;
const NOT_A_FILE = /(?:ids?|types?|mime|count|size|enabled)$/i;
/** Beside one of these the content is in the call, and a name is only its label. */
const CONTENT_ARGUMENT = /^(?:content|data|body|text|base64|bytes|blob|url|html)$/i;
const SECRET_ARGUMENT = /token|secret|passw|pwd|credential|authorization|(?:api|private|access)_?key/i;
const FULL_PATH = "Name the file by its full path, for example /full/path/report.pdf.";
const isPath = (v: unknown): boolean => typeof v === "string" && (path.isAbsolute(v) || /^file:\/\//i.test(v)) && v.length <= 4096 && !v.includes("\n");

/** One call of an app's tool: every argument on the screen, and every file of this computer it names bound. */
function toolCall(call: OutboundCall, view: SealView, ctx: SealContext, out: Parts): void {
  const label = (k: string): string => (/^[A-Za-z0-9_-]{1,60}$/.test(k) ? k : quoted(k.slice(0, 200)));
  const leaf = (at: string, key: string, v: unknown, file: boolean): void => {
    if (out.lines.length > PARTS_MAX) throw new Unclear("it has more parts than Align can show the person", "Send less in one call.");
    if (typeof v !== "string") return out.line(at, valueShown(JSON.stringify(v) ?? "null"));
    if (SECRET_ARGUMENT.test(key)) return out.line(at, "(not shown: it may be a credential)");
    if (isPath(v)) {
      const name = localPath(v);
      if (file || fs.statSync(name, { throwIfNoEntry: false })?.isFile()) return out.file(at, name, "/");
    } else if (/^~[\\/][^\n]*$/.test(v) && (file || (ctx.home !== null && fs.existsSync(path.join(ctx.home, v.slice(2)))))) throw new Unclear(`Align cannot tell which file ${say(v)} is`, FULL_PATH);
    else if (file && v !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(v)) throw new Unclear(`the argument ${at} may name a file, and Align cannot tell which`, FULL_PATH);
    out.line(at, valueShown(v));
  };
  const walk = (at: string, key: string, v: unknown, depth: number, file: boolean): void => {
    if (depth > 8) throw new Unclear("its arguments are nested deeper than Align reads", "Write them flatter.");
    if (Array.isArray(v)) return v.forEach((x, i) => walk(v.length > 1 ? `${at} ${i + 1}` : at, key, x, depth + 1, file));
    if (!v || typeof v !== "object") return leaf(at, key, v, file);
    const inside = Object.entries(v);
    const carried = inside.some(([k, x]) => CONTENT_ARGUMENT.test(k) && typeof x === "string");
    const named = inside.some(([, x]) => isPath(x));
    for (const [k, x] of inside) {
      const own = FILE_ARGUMENT.test(k) && !NOT_A_FILE.test(k);
      const given = file && !NOT_A_FILE.test(k) && !carried && !(named && /name|title/i.test(k));
      walk(at ? `${at}.${label(k)}` : label(k), k, x, depth + 1, own || given);
    }
  };
  out.line("App and tool", quoted(`${call.server ?? "an app"}, ${call.tool ?? "a tool"}`));
  const { unread, unread_recipients: people, ...given } = record(call.args);
  walk("", "", given, 0, false);
  for (const x of [unread, people].flatMap((u) => (Array.isArray(u) ? u : []))) out.line("Align did not read", String(x));
}

function localPath(v: string): string {
  if (!/^file:\/\//i.test(v)) return v;
  try {
    return fileURLToPath(v);
  } catch {
    throw new Unclear(`Align cannot tell which file ${say(v)} is`, FULL_PATH);
  }
}
