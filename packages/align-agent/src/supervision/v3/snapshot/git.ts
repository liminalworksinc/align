// Safe git subprocess helpers, exclusion rules, snapshot cache management, and blob reading/materialization.
import { isUtf8 } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import type { ExecFileSyncOptionsWithBufferEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { V3Refusal } from "../types.ts";
import type { ExclusionReason, Snapshot, SnapshotFile } from "../types.ts";

/** Blobs above this size are left out as too_large. */
export const MAX_FILE_BYTES = 256 * 1024;
export const SNIFF_BYTES = 8 * 1024;
const MAX_GIT_OUTPUT = 1024 * 1024 * 1024;
export const BATCH_BYTES = 32 * 1024 * 1024;
export const BATCH_FILES = 2000;
/** Up to this much content read for ranking is held until the files to send are chosen. */
export const KEEP_READ_BYTES = 16 * 1024 * 1024;

// ---- git -------------------------------------------------------------------------------------------------------

// Settings a repository or a person may have turned on that would write under .git or run a program: the file
// system monitor, hooks, a split index. They are forced off for every command here.
const GIT_FLAGS = Object.freeze([
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
  "-c", "core.untrackedCache=false", "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false",
]);
const INHERITED_GIT_VARS = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_INDEX_VERSION",
  "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF",
  "ALIGN_OPENAI_API_KEY", "OPENAI_API_KEY",
  "ALIGN_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY",
  "ALIGN_PROVIDER_API_KEY", "OPENROUTER_API_KEY",
]);

export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of INHERITED_GIT_VARS) delete env[name];
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_CONFIG_KEY_") || name.startsWith("GIT_CONFIG_VALUE_")) delete env[name];
  }
  // GIT_NO_LAZY_FETCH keeps a partial clone from going to the network for an object it does not have.
  return {
    ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C",
    ...extra,
  };
}

/**
 * The git program to start. The one found on the PATH is often a small launcher that looks for the real program every
 * time it runs (on a Mac, the one in /usr/bin), which adds a few milliseconds to each of the commands a request needs.
 * git is asked once where its programs are and the one there is started directly. It is asked again when the PATH
 * changes or that program is gone, and anything unexpected leaves the one on the PATH in use.
 */
let gitFound: { readonly searched: string | undefined; readonly program: string } | null = null;
function gitProgram(): string {
  const searched = process.env.PATH;
  if (gitFound !== null && gitFound.searched === searched) return gitFound.program;
  let program = "git";
  try {
    const dir = execFileSync("git", ["--exec-path"], {
      encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, killSignal: "SIGKILL",
    }).trim();
    const candidate = path.join(dir, "git");
    if (path.isAbsolute(candidate) && fs.statSync(candidate).isFile()) program = fs.realpathSync(candidate);
  } catch { /* the one on the PATH */ }
  gitFound = { searched, program };
  return program;
}

/**
 * The longest one git command may run. Every command runs in the daemon's own thread, so one that never ends (a
 * filter program waiting on a lock, a file on a stalled disk) would stop every other request with it.
 */
const GIT_TIMEOUT_MS = 120_000;
let gitTimeoutMs = GIT_TIMEOUT_MS;
export function setGitTimeoutForTests(ms: number | null): void { gitTimeoutMs = ms ?? GIT_TIMEOUT_MS; }

/** Overrides that neutralize any configured git clean/smudge/process filters before `git add`. */
export function disableFilterFlags(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const res = spawnSync(gitProgram(), [...GIT_FLAGS, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"],
    { cwd, env, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: gitTimeoutMs, killSignal: "SIGKILL" });
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) return [];
  const seen = new Set<string>();
  const flags: string[] = [];
  for (const item of nulList(res.stdout)) {
    const text = item.toString("utf8");
    const nl = text.indexOf("\n");
    const key = nl === -1 ? text : text.slice(0, nl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    flags.push("-c", key.toLowerCase().endsWith(".required") ? `${key}=false` : `${key}=`);
  }
  return flags;
}

interface GitFailure { readonly status: number | null; readonly stderr: string }

function failure(error: unknown): GitFailure {
  const e = error as { status?: number | null; stderr?: Buffer | string; message?: string };
  const stderr = e.stderr ? e.stderr.toString().trim() : String(e.message ?? error);
  return { status: typeof e.status === "number" ? e.status : null, stderr };
}

/**
 * Start git and wait for it. The program found before may be gone: an upgrade removes the folder of the version it
 * replaced while the PATH stays the same. Then nothing was started, and git is looked for again once.
 */
function runGit(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: Buffer): Buffer {
  const options: ExecFileSyncOptionsWithBufferEncoding = {
    cwd, env, input, maxBuffer: MAX_GIT_OUTPUT, stdio: ["pipe", "pipe", "pipe"], timeout: gitTimeoutMs, killSignal: "SIGKILL",
  };
  const program = gitProgram();
  try {
    return execFileSync(program, [...GIT_FLAGS, ...args], options);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (program === "git" || (code !== "ENOENT" && code !== "EACCES") || typeof (error as { status?: unknown }).status === "number") throw error;
    gitFound = null;
    return execFileSync(gitProgram(), [...GIT_FLAGS, ...args], options);
  }
}

function gitCommandName(args: readonly string[]): string {
  let i = 0;
  while (i < args.length) {
    if (args[i] === "-c") { i += 2; continue; }
    return args[i];
  }
  return args[0] ?? "command";
}

/** A git command that ran into the time limit. It says nothing about the repository. */
class GitTimeout extends Error {}

/** Why a command failed, in one line. */
function failedWith(args: readonly string[], error: unknown): Error {
  const name = gitCommandName(args);
  if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return new GitTimeout(`git ${name} took longer than ${gitTimeoutMs / 1000} seconds and was stopped.`);
  }
  const { stderr } = failure(error);
  return new Error(`git ${name} failed: ${stderr.split("\n")[0] || "no message"}`);
}

export function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: Buffer): Buffer {
  try {
    return runGit(cwd, env, args, input);
  } catch (error) {
    throw failedWith(args, error);
  }
}

/** Exit status of a command whose answer is its status, such as `diff-index --quiet`. */
export function gitStatus(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): number {
  try {
    runGit(cwd, env, args);
    return 0;
  } catch (error) {
    const { status } = failure(error);
    if (status === null) throw failedWith(args, error);
    return status;
  }
}

export const line = (out: Buffer): string => out.toString("utf8").replace(/\r?\n$/, "");

/** GIT_ALTERNATE_OBJECT_DIRECTORIES is colon separated. git reads an entry in double quotes as a C-style string. */
export function alternateEntry(dir: string): string {
  return /[:"\n\\]/.test(dir) ? `"${dir.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"` : dir;
}

export interface Layout { readonly gitDir: string; readonly commonDir: string; readonly index: string; readonly objects: string }

/** Where the checkout keeps its git directory, index and objects. A linked worktree has its own first and third. */
export function layoutOf(top: string): Layout {
  const rows = line(git(top, gitEnv(), [
    "rev-parse", "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--git-path", "objects",
  ])).split("\n");
  if (rows.length !== 4) throw new Error("git rev-parse did not describe the repository layout.");
  return { gitDir: rows[0], commonDir: path.resolve(top, rows[1]), index: path.resolve(top, rows[2]), objects: path.resolve(top, rows[3]) };
}

/** For commands that read objects: the private directory first, then the repository's own as an alternate. */
export function objectEnvFor(repoObjects: string, objectDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return gitEnv({ GIT_OBJECT_DIRECTORY: objectDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(repoObjects), ...extra });
}

/** For commands that write objects: the private directory alone, so nothing in the repository is found or marked. */
export function writeEnvFor(objectDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return gitEnv({ GIT_OBJECT_DIRECTORY: objectDir, ...extra });
}

export const snapshotEnvs = new WeakMap<Snapshot, NodeJS.ProcessEnv>();
/** Paths that differ from the last commit, as found while the snapshot was built. */
export const snapshotChanges = new WeakMap<Snapshot, ReadonlySet<string>>();
/**
 * Every path the snapshot's tree leaves out, whatever its `excluded` list still mentions. A file of the last commit
 * that the tree leaves out is not a file the person deleted, and a diff must never show it as one.
 */
export const snapshotAbsent = new WeakMap<Snapshot, ReadonlySet<string>>();
/**
 * The paths with a name on the deny list that differ from the last commit, which is where a deleted one is found: it
 * is in no list of the snapshot, and its text is in the last commit. Kept whole when a snapshot is narrowed.
 */
export const snapshotHeld = new WeakMap<Snapshot, readonly string[]>();
/**
 * Content that was read to work a snapshot out, by content id, held for the choice of files that follows so a first
 * request reads the repository once and not twice. It is handed over once and let go.
 */
export const snapshotContent = new WeakMap<Snapshot, Map<string, Buffer>>();

export function snapshotEnv(snapshot: Snapshot): NodeJS.ProcessEnv {
  let env = snapshotEnvs.get(snapshot);
  if (!env) {
    env = objectEnvFor(layoutOf(snapshot.repoRoot).objects, snapshot.objectDir);
    snapshotEnvs.set(snapshot, env);
  }
  return env;
}

export interface IndexEntry { readonly mode: string; readonly blob: string; readonly raw: Buffer; readonly path: string; readonly validName: boolean }

export interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly status: string;
  readonly path: string;
}

export const ALL_ZERO_SHA = /^0+$/;

/** Parse `git diff-index --raw --no-renames -z` or `git diff-tree -r --raw --no-renames -z`. */
export function parseRawDiff(out: Buffer): RawDiffEntry[] {
  const entries: RawDiffEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const metaEnd = out.indexOf(0, at);
    if (metaEnd === -1) break;
    const pathEnd = out.indexOf(0, metaEnd + 1);
    const stop = pathEnd === -1 ? out.length : pathEnd;
    const meta = out.toString("latin1", at, metaEnd);
    if (meta.startsWith(":")) {
      const parts = meta.slice(1).split(" ");
      if (parts.length >= 5) {
        const rel = out.subarray(metaEnd + 1, stop).toString("utf8");
        entries.push({ oldMode: parts[0], newMode: parts[1], oldSha: parts[2], newSha: parts[3], status: parts[4], path: rel });
      }
    }
    at = stop + 1;
  }
  return entries;
}

/** Parse `git ls-files -s -z`. Paths stay as bytes too, so an entry with an odd name can still be removed exactly. */
export function parseIndex(out: Buffer): IndexEntry[] {
  const entries: IndexEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(0, at);
    const stop = end === -1 ? out.length : end;
    const tab = out.indexOf(9, at);
    if (tab !== -1 && tab < stop) {
      const meta = out.toString("latin1", at, tab).split(" ");
      const raw = Buffer.from(out.subarray(tab + 1, stop));
      entries.push({ mode: meta[0], blob: meta[1], raw, path: raw.toString("utf8"), validName: isUtf8(raw) });
    }
    at = stop + 1;
  }
  return entries;
}

export function nulList(out: Buffer): Buffer[] {
  const items: Buffer[] = [];
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(0, at);
    const stop = end === -1 ? out.length : end;
    if (stop > at) items.push(Buffer.from(out.subarray(at, stop)));
    at = stop + 1;
  }
  return items;
}

export function nulJoin(items: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [];
  const nul = Buffer.from([0]);
  for (const item of items) parts.push(item, nul);
  return Buffer.concat(parts);
}

/** Sizes of blobs by id, in one `cat-file --batch-check`. */
export function blobSizes(cwd: string, env: NodeJS.ProcessEnv, ids: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  if (ids.length === 0) return sizes;
  const out = git(cwd, env, ["cat-file", "--batch-check"], Buffer.from(ids.join("\n") + "\n")).toString("latin1");
  for (const row of out.split("\n")) {
    const [id, type, size] = row.split(" ");
    if (!id) continue;
    if (type !== "blob") throw new Error(`Snapshot object ${id} is not a readable blob.`);
    sizes.set(id, Number(size));
  }
  return sizes;
}

/** Contents of blobs, read in bounded batches through one `cat-file --batch` each. `sized` is [id, bytes] pairs. */
export function eachBlob(
  cwd: string, env: NodeJS.ProcessEnv, sized: readonly (readonly [string, number])[], visit: (id: string, bytes: Buffer) => void,
): void {
  let from = 0;
  while (from < sized.length) {
    let to = from;
    let total = 0;
    while (to < sized.length && to - from < BATCH_FILES && (to === from || total + sized[to][1] <= BATCH_BYTES)) {
      total += sized[to][1];
      to++;
    }
    const ids = sized.slice(from, to).map(([id]) => id);
    const out = git(cwd, env, ["cat-file", "--batch"], Buffer.from(ids.join("\n") + "\n"));
    let at = 0;
    for (const id of ids) {
      const newline = out.indexOf(10, at);
      const header = newline === -1 ? [] : out.toString("latin1", at, newline).split(" ");
      if (header[1] !== "blob") throw new Error(`Snapshot object ${id} is missing from the object directory.`);
      const size = Number(header[2]);
      visit(id, out.subarray(newline + 1, newline + 1 + size));
      at = newline + 1 + size + 1;
    }
    from = to;
  }
}

// ---- Exclusions ------------------------------------------------------------------------------------------------

const DENY_ALLOWED = new Set([".env.example", ".env.sample"]);
const DENY_NAMES = new Set([
  ".env", ".npmrc", ".netrc", "_netrc", ".pypirc", ".git-credentials", ".pgpass", "pgpass.conf", ".htpasswd", ".htdigest", ".dockercfg",
  ".my.cnf", ".mylogin.cnf", ".vault-token", ".secrets", ".token", "token.json", ".s3cfg", ".boto", "rclone.conf", ".databrickscfg",
  ".terraformrc", "terraform.rc", "pip.conf", "pip.ini", "key.properties", "keystore.properties", "keystore.json",
  "local.settings.json", "application_default_credentials.json", "accesstokens.json", "msal_token_cache.json",
  "sftp-config.json", ".ftpconfig", ".ftppass", "sitemanager.xml", "recentservers.xml", "filezilla.xml",
  "config.inc.php", "localsettings.php", "settings.local.php", "connectionstrings.config", "secret_token.rb",
  ".msmtprc", ".fetchmailrc", ".offlineimaprc", "getmailrc", "wpa_supplicant.conf", "cookies.txt", "mnemonic.txt", "consolehost_history.txt",
]);
const DENY_SUFFIXES = Object.freeze([
  ".pem", ".key", ".p8", ".p12", ".pfx", ".keystore", ".jks", ".tfstate", ".tfvars", ".tfvars.json", ".ppk", ".kubeconfig", ".ovpn", ".pem.txt",
]);
const DENY_PREFIXES = Object.freeze(["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const DENY_DIRECTORIES = new Set([".aws", ".ssh", ".gnupg", ".kube", ".oci", ".snowflake", ".snowsql", ".password-store", ".vnc"]);
/**
 * Names with a part that varies: `prod.env`, `db-secrets.prod.yaml`, `credentials.yml.enc`, `gcp-key.json`, `openai_key.txt`,
 * `client_secret_12.json`, `.bash_history`, `vault_password.txt`, `deploy_key`, `appsettings.Production.json`.
 */
const DENY_PATTERNS = Object.freeze([
  /^(?!(?:.*[._-])?(?:example|sample|template|dist)\.env$).+\.env$/,
  /^\.dev\.vars(?!\.(?:example|sample)$)/,
  /^env\.(?:local|staging|prod(?:uction)?|live)$/,
  /^(?!(?:external|sealed)[._-])(?:.*[._-])?(?:secrets?|credentials?)(?:[._-](?:prod(?:uction)?|stag(?:e|ing)|dev(?:elopment)?|local|live|qa|enc|dec))?\.(?:ya?ml|json|toml|ini|conf|env|properties|txt|csv|xml|db)(?:\.enc)?$/,
  // Not a script that does something with one, such as `get-credentials` or `rotate-deploy-key`.
  /^(?!(?:get|fetch|load|make|create|generate|gen|new|add|rotate|refresh|renew|update|check|clear|delete|remove)[._-])(?:.*[._-])?(?:credentials|(?:secret|private|deploy)[._-]?keys?)$/,
  /^(?!(?:.*[._-])?(?:forgot(?:ten)?|reset|changed?|lost|set|update|your)[._-]password)(?:.*[._-])?(?:(?:api)?key|token|password|passwd|passphrase|secret)\.txt$/,
  /^(?:.*[._-])?(?:secret|private|deploy)[._-]?keys?\.(?:txt|json|b64)$/,
  /^(?:.*[._-])?(?:recovery|backup)[._-]?codes?\.txt$/,
  /^(?:.*[._-])?service[._-]?account(?:[._-]?key)?(?:[._-].*)?\.json$/,
  /^client[._-]?secrets?(?:[._-].*)?\.json$/,
  /[._-]firebase-adminsdk[._-].*\.json$/,
  /^(?:.*[._-])?(?:gcp|gcloud|google|firebase|play[._-]?store)(?:[._-].*)?[._-]key\.json$/,
  /^(?:.*[._-])?id_(?:rsa|dsa|ecdsa|ed25519)$/,
  /^(?:\.(?:[a-z0-9]+_)*|fish_)history$/,
  /^\.?(?:ansible[._-])?vault[._-]?pass(?:word|wd)?(?:[._-]file)?(?:\.txt)?$/,
  /^(?:[a-z0-9]+[._-])*kubeconfig(?:[_-][a-z0-9_-]+)?(?:\.(?:ya?ml|json|conf))?$/,
  /^appsettings\.(?:prod(?:uction)?|staging|release|live)\.json$/,
  /^wp-config(?:[._-]local)?\.php$/,
  /^(?:wg\d+|wireguard)\.conf$/,
  /^utc--\d{4}-/,
]);
/** A file whose name says nothing by itself, and says it in this folder. */
const DENY_PATHS = Object.freeze([
  /(?:^|\/)\.docker\/config\.json$/,
  /^(?:(?:.*\/)?(?:\.|dot_)?config\/|dotfiles\/)?gh\/hosts\.ya?ml$/,
  /(?:^|\/)config\/database\.ya?ml$/,
  /(?:^|\/)gcloud\/(?:legacy_credentials\/|access_tokens\.db$)/,
  /(?:^|\/)(?:\.vscode\/sftp\.json|\.gradle\/gradle\.properties|\.(?:config\/)?nuget\/nuget\.config|\.dbt\/profiles\.ya?ml|\.config\/hub)$/,
  /(?:^|\/)(?:group|host)_vars\/(?:.*\/)?vault\.ya?ml$/,
  // Maven's.
  /^(?:(?:.*\/)?\.m2\/)?settings\.xml$/,
  // Not the text of a page about passwords, in a folder of translations.
  /^(?!(?:.*\/)?(?:locales?|i18n|lang(?:s|uages?)?|translations?|messages)\/)(?:.*\/)?\.?(?:passwords?|passwd)\.(?:ya?ml|json|toml|ini|conf|env|properties|txt|csv|xml)(?:\.enc)?$/,
]);
/** In a folder called `secrets`: the values it holds, not the code of a package with that name. */
const DENY_IN_SECRETS = /^(?!(?:readme|license|makefile|dockerfile|build)$)(?:[^.]+|.+\.(?:ya?ml|txt|ini|conf|env|properties|csv|b64)(?:\.enc)?)$/;
/** An editor's or a person's copy holds what the file held. */
const BACKUP = /(?:\.(?:bak|backup|old|orig|save|swp)|~)$/;

/** True when a repository-relative path names a file that usually holds credentials. Never sent, never snapshotted. */
export function isDenyListed(relPath: string): boolean {
  const rel = relPath.toLowerCase().replace(BACKUP, "");
  const parts = rel.split("/");
  const base = parts.pop()!;
  if (parts.some(dir => DENY_DIRECTORIES.has(dir))) return true;
  if (DENY_ALLOWED.has(base)) return false;
  // `.env*`: `.env.local` and also `.envrc`, `.env-prod` and `.env_staging`.
  if (DENY_NAMES.has(base) || base.startsWith(".env")) return true;
  if (DENY_SUFFIXES.some((suffix) => base.endsWith(suffix)) || base.includes(".tfstate.")) return true;
  if (DENY_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (DENY_PATTERNS.some((pattern) => pattern.test(base)) || DENY_PATHS.some((pattern) => pattern.test(rel))) return true;
  if (parts.some(dir => dir === "secrets" || dir === ".secrets") && DENY_IN_SECRETS.test(base)) return true;
  // Composer's and the coding apps' own are at the top of a project or in a folder of settings. Elsewhere it is a schema or a translation.
  if (base === "auth.json" && (parts.length === 0 || parts.some(dir => dir.startsWith(".")))) return true;
  return base.startsWith("credentials") && base.endsWith(".json");
}

/** The snapshot's test for content that is not text: a NUL byte in the first 8 KB, or bytes that are not UTF-8. */
export function isBinary(bytes: Uint8Array): boolean {
  const head = bytes.length > SNIFF_BYTES ? bytes.subarray(0, SNIFF_BYTES) : bytes;
  return head.includes(0) || !isUtf8(bytes);
}

// ---- Index seeding and kept-tree cache -------------------------------------------------------------------------

/**
 * Remove the cached objects of repositories nobody has asked about for `olderThanMs`, and index folders a crash left
 * behind. The cache only saves a rebuild, so removing it loses nothing. Returns folders removed. Never throws.
 */
export function pruneSnapshotCache(cacheDir: string, olderThanMs: number, now: number): number {
  let removed = 0;
  const MAX_DEPTH = 4;
  const newest = (dir: string, depth = 0): number => {
    let at = fs.lstatSync(dir).mtimeMs;
    if (depth >= MAX_DEPTH) return at;
    for (const name of fs.readdirSync(dir)) {
      const child = path.join(dir, name);
      try {
        const stat = fs.lstatSync(child);
        at = Math.max(at, stat.mtimeMs);
        if (stat.isDirectory()) at = Math.max(at, newest(child, depth + 1));
      } catch { /* gone meanwhile */ }
    }
    return at;
  };
  const sweep = (parent: string, wanted: (name: string) => boolean, age: number): void => {
    let names: string[];
    try { names = fs.readdirSync(parent); } catch { return; }
    for (const name of names) {
      if (!wanted(name)) continue;
      const dir = path.join(parent, name);
      try {
        if (!fs.lstatSync(dir).isDirectory() || now - newest(dir) < age) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch { /* looked at again on the next sweep */ }
    }
  };
  if (typeof cacheDir !== "string" || !path.isAbsolute(cacheDir) ||
      !Number.isSafeInteger(olderThanMs) || olderThanMs <= 0 ||
      !Number.isSafeInteger(now) || now < 0) return 0;
  sweep(path.join(cacheDir, "objects"), () => true, olderThanMs);
  // A snapshot takes seconds. An index folder a day old belongs to a run that never finished.
  sweep(cacheDir, name => name.startsWith("index-"), Math.min(olderThanMs, 24 * 60 * 60_000));
  return removed;
}

/**
 * Fill the temporary index and return the tracked paths whose files differ from it. It starts as a copy of the
 * checkout's own index, so unchanged files are not read again and files outside a sparse checkout stay in the tree.
 * It starts from HEAD instead when the index cannot be used, and when the snapshot is limited to some paths: every
 * other path must then show the last commit, not what happens to be staged.
 */
export function seedIndex(
  top: string, layout: Layout, read: NodeJS.ProcessEnv, indexFile: string, paths: readonly string[] | null, filterFlags: readonly string[],
): Buffer[] {
  const stale = (): Buffer[] =>
    nulList(git(top, read, [...filterFlags, "diff-files", "--name-only", "-z", "--ignore-submodules=all", "--", ...(paths ?? [])]));
  if (paths === null) {
    try {
      // A split index keeps most entries in a shared file that git touches on every read.
      if (fs.readdirSync(layout.gitDir).some((name) => name.startsWith("sharedindex."))) throw new Error("split index");
      const stat = fs.statSync(layout.index);
      fs.copyFileSync(layout.index, indexFile);
      // git reads again any file changed in the same second its index was written, and judges that by the index
      // file's own time. The copy gets the original's time rounded down, so the check errs toward reading.
      const seconds = Math.floor(stat.mtimeMs / 1000);
      fs.utimesSync(indexFile, seconds, seconds);
      return stale();
    } catch {
      fs.rmSync(indexFile, { force: true });
    }
  }
  git(top, read, ["read-tree", "HEAD"]);
  return stale();
}

/**
 * Copy the staged versions of changed files into the private directory. `git add` looks at the staged version to
 * decide whether to convert line endings, and it runs without sight of the repository's objects.
 */
export function copyStagedBlobs(top: string, read: NodeJS.ProcessEnv, write: NodeJS.ProcessEnv, stale: readonly Buffer[]): void {
  if (stale.length === 0) return;
  const names = new Set(stale.map((raw) => raw.toString("latin1")));
  const ids = [...new Set(parseIndex(git(top, read, ["ls-files", "-s", "-z"]))
    .filter((entry) => entry.mode.startsWith("100") && names.has(entry.raw.toString("latin1"))).map((entry) => entry.blob))];
  try {
    const sizes = blobSizes(top, read, ids);
    const wanted = ids.filter((id) => (sizes.get(id) ?? 0) <= MAX_FILE_BYTES);
    for (let from = 0; from < wanted.length;) {
      let to = from;
      let total = 0;
      while (to < wanted.length && to - from < BATCH_FILES && (to === from || total + (sizes.get(wanted[to]) ?? 0) <= BATCH_BYTES)) {
        total += sizes.get(wanted[to]) ?? 0;
        to++;
      }
      const pack = git(top, read, ["pack-objects", "--stdout", "-q"], Buffer.from(wanted.slice(from, to).join("\n") + "\n"));
      git(top, write, ["unpack-objects", "-q"], pack);
      from = to;
    }
  } catch {
    // Only the line-ending rule reads these. Without them a changed file is still captured.
  }
}

/**
 * Copy the directories of the last commit (its trees, no file content) into the private directory as one pack, once
 * for each private directory.
 */
export function seedTrees(top: string, read: NodeJS.ProcessEnv, write: NodeJS.ProcessEnv, objectDir: string, baseCommit: string): void {
  const marker = path.join(objectDir, "align-trees-copied");
  if (fs.existsSync(marker)) return;
  try {
    const pack = git(top, read, ["pack-objects", "--stdout", "-q", "--revs", "--filter=blob:none"], Buffer.from(`${baseCommit}^{tree}\n`));
    git(top, write, ["index-pack", "--stdin"], pack);
  } catch { /* each directory is written by itself, as before */ }
  try { fs.writeFileSync(marker, `${baseCommit}\n`, { mode: 0o600 }); } catch { /* tried again by the next request */ }
}

/** How many snapshots were worked out and how many read back, and how many files were read to work them out. */
export const snapshotCounts = { classified: 0, reused: 0, filesRead: 0 };

const KEPT_PER_REPO = 4;
/**
 * Changes whenever the rules below change, so an answer worked out under other rules is never read back. The number
 * goes up by one whenever the code of a rule changes without its lists changing.
 */
const RULES_ID = (): string => createHash("sha256")
  .update(JSON.stringify([6, MAX_FILE_BYTES, SNIFF_BYTES, [...DENY_ALLOWED], [...DENY_NAMES], DENY_SUFFIXES, DENY_PREFIXES, [...DENY_DIRECTORIES],
    DENY_PATTERNS.map(String), DENY_PATHS.map(String), String(DENY_IN_SECRETS), String(BACKUP)])).digest("hex");
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FILE_MODE = /^100(?:644|755)$/;
const REASONS: ReadonlySet<string> = new Set<ExclusionReason>(["deny_list", "symlink", "submodule", "binary", "too_large"]);

/** Why a content id is left out whatever its path: it was read and found binary, or it is too large to read. */
export type ContentReason = "binary" | "too_large";
export interface Kept {
  readonly treeId: string; readonly files: SnapshotFile[]; readonly excluded: { path: string; reason: ExclusionReason }[];
  /** Content ids that were looked at and are left out for what they hold. */
  readonly seen: (readonly [string, ContentReason])[];
}

export function keptName(listing: Buffer, leftOutEarly: ReadonlyMap<string, ExclusionReason>): string {
  const hash = createHash("sha256").update(RULES_ID()).update("\0").update(listing);
  for (const [name, reason] of [...leftOutEarly].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(`\0${name}\0${reason}`);
  return `${hash.digest("hex")}.json`;
}

export function readKept(file: string, tree?: { readonly top: string; readonly env: NodeJS.ProcessEnv }): Kept | null {
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as { rules?: unknown; treeId?: unknown; files?: unknown; excluded?: unknown; seen?: unknown };
    if (kept.rules !== RULES_ID() || typeof kept.treeId !== "string" || !OBJECT_ID.test(kept.treeId) || !Array.isArray(kept.files) ||
      !Array.isArray(kept.excluded) || !Array.isArray(kept.seen)) return null;
    const files: SnapshotFile[] = [];
    for (const row of kept.files as unknown[]) {
      if (!Array.isArray(row) || row.length !== 4) return null;
      const [name, blob, bytes, mode] = row as unknown[];
      if (typeof name !== "string" || name === "" || typeof blob !== "string" || !OBJECT_ID.test(blob) || typeof mode !== "string" || !FILE_MODE.test(mode) ||
        typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_FILE_BYTES || isDenyListed(name)) return null;
      files.push(Object.freeze({ path: name, blob, bytes, mode }));
    }
    const excluded: { path: string; reason: ExclusionReason }[] = [];
    for (const row of kept.excluded as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2) return null;
      const [name, reason] = row as unknown[];
      if (typeof name !== "string" || typeof reason !== "string" || !REASONS.has(reason)) return null;
      excluded.push(Object.freeze({ path: name, reason: reason as ExclusionReason }));
    }
    const seen: (readonly [string, ContentReason])[] = [];
    for (const row of kept.seen as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2) return null;
      const [blob, reason] = row as unknown[];
      if (typeof blob !== "string" || !OBJECT_ID.test(blob) || (reason !== "binary" && reason !== "too_large")) return null;
      seen.push([blob, reason]);
    }
    if (tree && gitStatus(tree.top, tree.env, ["cat-file", "-e", `${kept.treeId}^{tree}`]) !== 0) return null;
    return { treeId: kept.treeId, files, excluded, seen };
  } catch {
    return null;
  }
}

export function knownContent(dir: string): Map<string, number | ContentReason> {
  const known = new Map<string, number | ContentReason>();
  let names: string[];
  try { names = fs.readdirSync(dir).filter(name => name.endsWith(".json")); } catch { return known; }
  for (const name of names) {
    const kept = readKept(path.join(dir, name));
    if (!kept) continue;
    for (const file of kept.files) known.set(file.blob, file.bytes);
    for (const [blob, reason] of kept.seen) known.set(blob, reason);
  }
  return known;
}

export function writeKept(dir: string, name: string, kept: Kept): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const body = JSON.stringify({
      rules: RULES_ID(),
      treeId: kept.treeId,
      files: kept.files.map(file => [file.path, file.blob, file.bytes, file.mode]),
      excluded: kept.excluded.map(item => [item.path, item.reason]),
      seen: kept.seen,
    });
    const partial = path.join(dir, `.${name}.${process.pid}.partial`);
    fs.writeFileSync(partial, body, { mode: 0o600 });
    fs.renameSync(partial, path.join(dir, name));
    const others = fs.readdirSync(dir).filter(other => other !== name)
      .map(other => ({ other, at: fs.statSync(path.join(dir, other)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const { other } of others.slice(KEPT_PER_REPO - 1)) fs.rmSync(path.join(dir, other), { force: true });
  } catch { /* the next request works it out again */ }
}

/**
 * A file with a name on the deny list is kept out of `git add` by name, from lists taken just before it. One that
 * appears or changes in between (a coding app writing a key file while the snapshot is built) is taken in all the
 * same, and its content written into the cache. The tree leaves it out like any other, and this removes that content
 * again. Content an ordinary file of the tree also has is left: it is that file's too.
 */
export function forgetLateArrivals(objectDir: string, listing: Buffer, denied: readonly string[]): void {
  if (denied.length === 0) return;
  const names = new Set(denied);
  const theirs = new Set<string>();
  const shared = new Set<string>();
  for (const entry of parseIndex(listing)) {
    if (names.has(entry.path)) theirs.add(entry.blob);
    else if (!isDenyListed(entry.path)) shared.add(entry.blob);
  }
  for (const id of theirs) {
    if (shared.has(id) || !OBJECT_ID.test(id)) continue;
    try { fs.rmSync(path.join(objectDir, id.slice(0, 2), id.slice(2)), { force: true }); } catch { /* the sweep removes it with the folder */ }
  }
}

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function byPath<T extends { readonly path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

// ---- Repository identity ---------------------------------------------------------------------------------------

const rootCommits = new Map<string, string>();

function locate(repoRoot: string): { readonly top: string; readonly baseCommit: string; readonly layout: Layout } | null {
  try {
    const rows = line(git(repoRoot, gitEnv(), [
      "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--git-path", "objects", "HEAD^{commit}",
    ])).split("\n");
    if (rows.length !== 6 || !rows[0] || !path.isAbsolute(rows[0]) || !/^[0-9a-f]{40,64}$/.test(rows[5])) return null;
    // git names these three from the folder it ran in.
    const from = path.resolve(repoRoot);
    return {
      top: rows[0], baseCommit: rows[5],
      layout: { gitDir: rows[1], commonDir: path.resolve(from, rows[2]), index: path.resolve(from, rows[3]), objects: path.resolve(from, rows[4]) },
    };
  } catch (error) {
    if (error instanceof GitTimeout) throw error;
    return null;
  }
}

export function identify(repoRoot: string): { readonly top: string; readonly repoId: string; readonly baseCommit: string; readonly layout: Layout } {
  const plain = gitEnv();
  const located = locate(repoRoot);
  let top: string;
  let baseCommit: string;
  let layout: Layout;
  if (located) ({ top, baseCommit, layout } = located);
  else {
    try {
      top = line(git(repoRoot, plain, ["rev-parse", "--show-toplevel"]));
    } catch (error) {
      if (error instanceof GitTimeout) throw error;
      top = "";
    }
    if (!top) {
      throw new V3Refusal("not_a_repo", `Nothing was captured because ${repoRoot} is not inside a git work tree.`,
        "Run this from a folder that is a git checkout.");
    }
    try {
      baseCommit = line(git(top, plain, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
    } catch (error) {
      if (error instanceof GitTimeout) throw error;
      baseCommit = "";
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
      throw new V3Refusal("no_commits", `Nothing was captured because the repository at ${top} has no commits yet.`,
        "Make a first commit, then try again.");
    }
    layout = layoutOf(top);
  }
  const commonDir = fs.realpathSync(layout.commonDir);
  // The first commit behind a given commit never changes, and finding it walks the whole history, so it is asked for
  // once for each last commit.
  const known = `${commonDir}\0${baseCommit}`;
  let rootCommit = rootCommits.get(known);
  if (rootCommit === undefined) {
    const roots = line(git(top, plain, ["rev-list", "--max-parents=0", "HEAD"])).split("\n");
    rootCommit = roots[roots.length - 1];
    if (rootCommits.size >= 256) rootCommits.delete(rootCommits.keys().next().value as string);
    rootCommits.set(known, rootCommit);
  }
  const repoId = createHash("sha256").update(`${rootCommit}\0${commonDir}`).digest("hex");

  return { top, repoId, baseCommit, layout };
}

/**
 * Which repository holds `dir`: its top folder, its identity and its current commit. The identity is the same from any
 * folder or worktree of the repository. Throws `not_a_repo` or `no_commits`, or a plain error when git runs out of time.
 * Reads only.
 */
export function repoIdentity(repoRoot: string): { readonly top: string; readonly repoId: string; readonly baseCommit: string } {
  const { top, repoId, baseCommit } = identify(repoRoot);
  return { top, repoId, baseCommit };
}

// ---- Reading & materializing -----------------------------------------------------------------------------------

/** Raw bytes of an included file, read through the snapshot's object directory. Null when the path is not included. */
export function readSnapshotFile(snapshot: Snapshot, filePath: string): Buffer | null {
  const file = snapshot.files.find((candidate) => candidate.path === filePath);
  if (!file) return null;
  return git(snapshot.repoRoot, snapshotEnv(snapshot), ["cat-file", "blob", file.blob]);
}

/** Raw bytes of every included file, read in bounded batches. Files that share content are visited once each. */
export function eachSnapshotFile(snapshot: Snapshot, visit: (file: SnapshotFile, bytes: Buffer) => void): void {
  const byBlob = new Map<string, SnapshotFile[]>();
  for (const file of snapshot.files) {
    const list = byBlob.get(file.blob) ?? [];
    list.push(file);
    byBlob.set(file.blob, list);
  }
  const sized = [...byBlob].map(([blob, files]) => [blob, files[0].bytes] as const);
  eachBlob(snapshot.repoRoot, snapshotEnv(snapshot), sized, (id, bytes) => {
    for (const file of byBlob.get(id) ?? []) visit(file, bytes);
  });
}

/**
 * The same snapshot with its lists limited to the paths `keep` accepts, for a request about named paths. The tree is
 * the same one. So what the shorter lists no longer say is still remembered: which files the tree leaves out, so none
 * of them is taken for a file the person deleted, and which of the kept paths differ from the last commit.
 */
export function narrowSnapshot(snapshot: Snapshot, keep: (filePath: string) => boolean): Snapshot {
  const narrowed: Snapshot = Object.freeze({
    ...snapshot,
    files: Object.freeze(snapshot.files.filter((file) => keep(file.path))),
    excluded: Object.freeze(snapshot.excluded.filter((entry) => keep(entry.path))),
  });
  const env = snapshotEnvs.get(snapshot);
  const changes = snapshotChanges.get(snapshot);
  const absent = snapshotAbsent.get(snapshot);
  const held = snapshotHeld.get(snapshot);
  if (env) snapshotEnvs.set(narrowed, env);
  if (changes) snapshotChanges.set(narrowed, new Set([...changes].filter(keep)));
  if (absent) snapshotAbsent.set(narrowed, absent);
  if (held) snapshotHeld.set(narrowed, held);
  return narrowed;
}

/** Write the snapshot's files into an empty directory, preserving modes. Used later to seed a private working copy. */
export function materializeSnapshot(snapshot: Snapshot, destDir: string): void {
  const stat = fs.lstatSync(destDir);
  if (!stat.isDirectory()) throw new Error("The destination must be an existing directory, not a link or a file.");
  if (fs.readdirSync(destDir).length > 0) throw new Error("The destination directory must be empty.");
  const root = fs.realpathSync(destDir);
  const targets = new Map<string, { target: string; mode: number }[]>();
  for (const file of snapshot.files) {
    const parts = file.path.split("/");
    if (path.isAbsolute(file.path) || file.path.includes("\0") || parts.some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`Refusing to write ${JSON.stringify(file.path)}: it would leave the destination.`);
    }
    const target = path.join(root, ...parts);
    if (!isInside(root, target) || target === root) throw new Error(`Refusing to write ${JSON.stringify(file.path)}: it would leave the destination.`);
    const list = targets.get(file.blob) ?? [];
    list.push({ target, mode: file.mode === "100755" ? 0o755 : 0o644 });
    targets.set(file.blob, list);
  }
  const made = new Set<string>([root]);
  const ensureDirectory = (dir: string): void => {
    if (made.has(dir)) return;
    ensureDirectory(path.dirname(dir));
    try { fs.mkdirSync(dir, { mode: 0o755 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // The directory was empty when we started, so anything that is not a plain directory here was put in our way.
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Refusing to write through ${dir}: it is not a directory.`);
    made.add(dir);
  };
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const sized = [...new Map(snapshot.files.map((file) => [file.blob, file.bytes] as const))];
  eachBlob(snapshot.repoRoot, snapshotEnv(snapshot), sized, (id, bytes) => {
    for (const { target, mode } of targets.get(id) ?? []) {
      ensureDirectory(path.dirname(target));
      const fd = fs.openSync(target, flags, mode);
      try {
        fs.writeSync(fd, bytes);
        fs.fchmodSync(fd, mode);
      } finally {
        fs.closeSync(fd);
      }
    }
  });
}
