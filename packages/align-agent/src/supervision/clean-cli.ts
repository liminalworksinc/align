// `align clean`: free disk space in the repositories Align saw (spec 5.6, PLAN D25 and PR 6 task 14).
//
//   --preview               the build cache folders (.next, dist, target, __pycache__, node_modules/.cache) in the
//                           repositories Align saw in the last 30 days, with their sizes and whether each sits inside a
//                           git work tree. It reads the newest resources snapshot align-d wrote (when it is recent and has
//                           a cache scan), else runs a bounded scan of its own. It deletes nothing and writes nothing: the
//                           ledger is opened read-only.
//   --caches                deletes the cache folders a fresh scan finds (engine/resources.ts scanCachesOn, the scan the
//                           preview runs), but only those where all three hold: the folder is inside a git work tree,
//                           `git check-ignore -q <dir>` exits 0 there, and `git ls-files -- <dir>` prints nothing (git
//                           tracks no file under it). Every other finding is listed as kept, with the reason: outside
//                           git, tracked by git (a dist/ committed on purpose), not ignored (a source folder named
//                           target), a folder that holds a git repository of its own, the folder the person is in.
//   --archive-to <folder>   packs, then removes, two kinds of folder: (a) a leftover lane folder under the managed
//                           <parent>/<basename>.worktrees/ folder whose lane is landed or abandoned, and (b) the folder of
//                           a mission the person archived (missions.status 'archived'), which may be a main checkout.
//                           Each must be the top of a git work tree with an empty `git status --porcelain
//                           --untracked-files=all`, no commit missing from a remote (`git log --branches --not
//                           --remotes` empty, and `git log HEAD --not --branches --remotes` empty, so a detached HEAD's
//                           own commits count too), no other worktree depending on it (a main checkout with linked worktrees
//                           in `git worktree list`), no session active there in the last 7 days, no other mission that is
//                           not archived using it, and it must not hold the current folder, the supervision home, the
//                           home folder or another folder on the list. The archive (platform/archive.ts) includes .git
//                           (for a lane worktree that is a pointer file: its history stays in the repository, on the
//                           branches and remotes the checks above require); it is read back and its SHA-256 compared before the folder is removed: `git worktree remove`
//                           for a linked worktree (a lane), plain removal for a main checkout. A target folder inside a
//                           folder that would be removed is refused before anything is asked.
//
// Both destructive flags are the person's own (D34): the person check (requirePersonFor) and the Windows refusal (no
// approval key there, D21) come before anything is read; then the whole list is printed; then one approval window
// (confirmCli, cli_override clean_caches or clean_archive) bound to the SHA-256 of exactly the text printed. Only the
// folders on that list are touched, and each one is checked again right before it is deleted or archived, so a folder
// that changed while the person was answering is left as it is. git, tar and zstd run through an ExecPort
// (platform/exec.ts, argv only, no shell, time and output limits), never in a hook. Symlinks are never followed: a
// cache or candidate that is a link is kept, the scans read entry types from directory listings, and fs.rmSync removes
// a link inside a folder as a link.
//
// Exit codes: 0 done (or nothing to do); 1 no ledger, the person check or the approval refused, or a listed folder
// could not be deleted, archived or removed; 2 usage, or an archive folder that is not usable.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasTable, openDb, openDbReadOnly, stmt, type Db } from "./db/open.ts";
import { safeLabel } from "./engine/attribution.ts";
import {
  bindConfirmation, confirmCli, relaxWhat, v3ApprovalPort, v3ProofVerifier, windowsOverrideText,
  type ApprovalPort, type CliOverrideCommand, type ProofVerifier, type RelaxRequest,
} from "./engine/confirm.ts";
import { gitRunnerOn, worktreeFor, type GitRunner } from "./engine/lanes.ts";
import { cacheRoots, latestResourcesSnapshot, scanCachesOn, type CacheFinding, type CacheScan, type ScanCachesOptions } from "./engine/resources.ts";
import { parseOptions, type McIo } from "./mc-cli.ts";
import { McStop, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import { archivePortFor, verifyArchive, type ArchivePort } from "./platform/archive.ts";
import { realExec, type ExecPort } from "./platform/exec.ts";
import { platformAdapter, type PlatformAdapter } from "./platform/os.ts";
import { DAY, MIN } from "./time.ts";

export interface CleanDeps {
  /** Default: process.stdout and process.stderr. */
  io?: McIo;
  /** Default Date.now. */
  now?: () => number;
  /** A stored snapshot older than this is not used by --preview (default CLEAN_SNAPSHOT_MAX_AGE_MS). */
  snapshotMaxAgeMs?: number;
  /** Options for the scan run when no recent snapshot exists, and for the --caches scan (budgetMs defaults to CLEAN_SCAN_BUDGET_MS). */
  scan?: Omit<ScanCachesOptions, "pathApi" | "pathKey">;
  /** Path rules, home folder and OS. Default: this machine, with HOME from env. */
  platform?: PlatformAdapter;
  /** --caches, --archive-to: whether a person runs this (default personPresentIn, the terminal and agent markers). */
  personPresent?: boolean;
  /** --caches, --archive-to: the approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  approvalPort?: ApprovalPort;
  /** The verifier the confirmation is recorded with (default v3ProofVerifier of the supervision home). */
  verifier?: ProofVerifier;
  /** The clock the approval wait is measured with (default Date.now). */
  clock?: () => number;
  /** How git, tar and zstd run (default realExec with env). */
  exec?: ExecPort;
  /** --archive-to: the archive maker (default platform/archive.ts archivePortFor on the adapter's OS). */
  archive?: ArchivePort;
  /** The current folder: a folder holding it is never deleted (default process.cwd()). */
  cwd?: string;
}

/** `align clean` with no flag, or with a flag the command does not take, prints this after the reason (exit 2). */
export const CLEAN_USAGE = [
  "usage: align clean --preview | --caches | --archive-to <folder> [--allow-software-key]",
  "  --preview              list build cache folders your tools can rebuild, with their sizes; deletes nothing",
  "  --caches               delete the build cache folders git ignores and tracks no file in (a person only, with their",
  "                         approval key; the list is printed first)",
  "  --archive-to <folder>  pack each finished lane folder and each archived mission's folder (a checkout with its .git)",
  "                         into <folder>, check the archive, then remove the folder (a person only, with their approval",
  "                         key; the list is printed first)",
  "Approve only what you started. An agent can run this command too.",
].join("\n");
/** A bare `align clean` (exit 2). */
export const CLEAN_NEEDS_FLAG = "align clean needs --preview, --caches or --archive-to <folder>.";
/** A snapshot up to this old is shown instead of scanning again (align-d writes one every 15 minutes). */
export const CLEAN_SNAPSHOT_MAX_AGE_MS = 60 * MIN;
/** Time the preview's own scan, and the --caches scan, may take. */
export const CLEAN_SCAN_BUDGET_MS = 10_000;
/** A folder a session worked in within this long is not archived. */
export const CLEAN_LIVE_SESSION_MS = 7 * DAY;

/** Why a cache folder is kept (printed after its size). */
export const CACHE_KEPT = {
  notGit: "not inside a git work tree, so Align cannot tell a cache from source",
  tracked: "git tracks files in it, so it may hold source",
  notIgnored: "git does not ignore it, so it may hold source",
  topFolder: "it is the top folder of a git work tree",
  nestedRepo: "it holds a git repository of its own",
  link: "it is a link or no longer a folder; Align does not follow links",
  oddName: "its path holds characters a terminal cannot show",
  here: "the folder you are in is inside it",
} as const;

const LABEL_CLEAN_CACHES = "align clean --caches";
const LABEL_CLEAN_ARCHIVE = "align clean --archive-to";

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
const plain = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, "");
/** Characters a terminal does not show as they are: a path holding one is never printed as a deletion. */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const sha256 = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const stamp = (t: number): string => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

class Usage extends Error {}

function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/** The repositories to scan: those the ledger saw in the last 30 days (none on a ledger without sessions). */
function rootsFrom(db: Db, now: number): string[] {
  try {
    return hasTable(db, "sessions") ? cacheRoots(db, now) : [];
  } catch {
    return [];
  }
}

function render(scan: CacheScan, source: string, roots: number | null): string {
  const lines = ["align clean --preview: build cache folders your tools can rebuild. Nothing was deleted.", source];
  const folders = scan.findings.length + (scan.omitted_findings ?? 0);
  if (!folders) {
    lines.push(scan.partial
      ? "No build caches found before the scan stopped early."
      : `No build caches found${roots === null ? "" : ` in ${plural(roots, "repository", "repositories")} Align saw in the last 30 days`}.`);
    return `${lines.join("\n")}\n`;
  }
  const labels = scan.findings.map((f) => safeLabel(f.label));
  const width = Math.min(60, Math.max(10, ...labels.map((l) => l.length)));
  // latestResourcesSnapshot keeps only the five known kinds; plain() is a second guard for anything printed from a row.
  const kinds = scan.findings.map((f) => plain(String(f.kind)));
  const kindWidth = Math.max(...kinds.map((k) => k.length));
  lines.push("");
  scan.findings.forEach((f: CacheFinding, i) => {
    const git = f.in_git_worktree ? "inside a git work tree, check before deleting" : "not in a git work tree";
    lines.push(`  ${labels[i].padEnd(width)}  ${kinds[i].padEnd(kindWidth)}  ${(scan.partial ? "at least " : "") + sizeText(f.bytes)}  ${git}`);
    lines.push(`      ${plain(f.path)}`);
  });
  if (scan.omitted_findings) lines.push(`  and ${plural(scan.omitted_findings, "smaller folder")} (${sizeText(scan.omitted_bytes ?? 0)})`);
  lines.push("", `Total: ${scan.partial ? "at least " : ""}${sizeText(scan.total_bytes)} in ${plural(folders, "folder")}.`);
  if (scan.partial) lines.push("The scan stopped early, so sizes are at least these and some folders may be missing.");
  lines.push("Git may track files in a cache folder inside a work tree; check git status there before deleting anything.");
  return `${lines.join("\n")}\n`;
}

function noLedgerText(file: string, flag: "--preview" | "--caches" | "--archive-to"): string {
  const what = flag === "--archive-to" ? "it reads the lanes and missions the service recorded" : `it ${flag === "--caches" ? "looks for" : "lists"} caches in the repositories the service sees`;
  return `No Align ledger yet at ${file}. Start the Align background service with align supervise up (or align supervise install --start), then run align clean ${flag} again: ${what}.`;
}

// ---- Paths ---------------------------------------------------------------------------------------------------------

interface Paths {
  readonly pa: PlatformAdapter;
  /** The real path of p (links resolved); for a path that does not exist, its deepest existing folder's real path plus the rest. */
  real(p: string): string;
  /** p is q, or inside q, by whole folder names (case folded where the OS folds it). */
  within(p: string, q: string): boolean;
  same(p: string, q: string): boolean;
}

function pathsFor(pa: PlatformAdapter): Paths {
  const api = pa.pathApi;
  const real = (p: string): string => {
    const abs = api.resolve(p);
    try {
      return fs.realpathSync.native(abs);
    } catch {
      const up = api.dirname(abs);
      return up === abs ? abs : api.join(real(up), api.basename(abs));
    }
  };
  const within = (p: string, q: string): boolean => {
    const a = pa.pathKey(p);
    const b = pa.pathKey(q);
    return a === b || a.startsWith(b.endsWith(api.sep) ? b : b + api.sep);
  };
  return { pa, real, within, same: (p, q) => pa.pathKey(p) === pa.pathKey(q) };
}

/** lstat, or null when the path is not there. */
function lstatOf(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/** A real folder (not a link) at p, now. */
function isRealDir(p: string): boolean {
  const st = lstatOf(p);
  return !!st && st.isDirectory() && !st.isSymbolicLink();
}

/**
 * Walk a folder without following any link: the bytes and count of its regular files (a file with several hard links
 * counts once), and the first `.git` entry inside it, if any. Entry types come from the listing.
 */
async function walkFolder(dir: string): Promise<{ bytes: number; files: number; git: string | null }> {
  let bytes = 0;
  let files = 0;
  const seen = new Set<string>();
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let it: fs.Dir;
    try {
      it = await fs.promises.opendir(cur);
    } catch {
      continue;
    }
    for await (const d of it) {
      const full = path.join(cur, d.name);
      if (d.name === ".git") return { bytes, files, git: full };
      if (d.isDirectory()) stack.push(full);
      else if (d.isFile()) {
        try {
          const st = await fs.promises.lstat(full);
          if (!st.isFile()) continue;
          if (st.nlink > 1) {
            const id = `${st.dev}:${st.ino}`;
            if (seen.has(id)) continue;
            seen.add(id);
          }
          bytes += st.size;
          files++;
        } catch {
          /* vanished */
        }
      }
    }
  }
  return { bytes, files, git: null };
}

/** The last non-empty line git printed, cleaned and cut, for a reason. */
function gitLine(r: { code: number; stdout: string; stderr: string }): string {
  const line = plain(`${r.stderr}\n${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "");
  const cut = line.length > 200 ? `${line.slice(0, 200)}...` : line;
  return cut ? `exit ${r.code}: ${cut}` : `exit ${r.code}`;
}

// ---- The approval --------------------------------------------------------------------------------------------------

interface Approval {
  env: NodeJS.ProcessEnv;
  supHome: string;
  allowSoftwareKey: boolean;
  deps: CleanDeps;
  osName: NodeJS.Platform;
}

/** The person check and the Windows refusal, before anything is read or printed. Throws McStop. */
function personFirst(label: string, a: Approval): void {
  requirePersonFor(label, a.env, a.deps.personPresent);
  if ((a.deps.approvalPort?.platform ?? a.osName) === "win32") throw new McStop(windowsOverrideText(label), 1);
}

/** The person's signed confirmation of exactly the printed list (cli_override, bound once to "<command>:<target>"). */
async function confirmList(a: Approval, command: Extract<CliOverrideCommand, "clean_caches" | "clean_archive">, target: string, listSha: string, statement: string): Promise<void> {
  const ownVerifier = a.deps.verifier ? null : v3ProofVerifier(a.supHome, a.deps.now ? { now: a.deps.now } : {});
  const verifier = a.deps.verifier ?? ownVerifier!;
  try {
    const port = a.deps.approvalPort ?? v3ApprovalPort(a.env, { allowSoftwareKey: a.allowSoftwareKey, platform: a.osName, ...(a.deps.now ? { now: a.deps.now } : {}) });
    const request: RelaxRequest = { kind: "cli_override", what: relaxWhat("cli_override", { command, target, sha256: listSha }), statement };
    fs.mkdirSync(a.supHome, { recursive: true, mode: 0o700 });
    const db = openDb(layout(a.supHome).db);
    try {
      const askedAt = (a.deps.now ?? Date.now)();
      const proof = await confirmCli(a.env, port, db, verifier, request, askedAt, a.deps.clock ?? Date.now);
      if (!bindConfirmation(db, proof, `${command}:${target}`, askedAt)) throw new McStop("That approval was already used, so nothing was deleted.", 1, "Run the command again.");
    } finally {
      db.close();
    }
  } finally {
    ownVerifier?.close();
  }
}

/** The approval window's text for --caches: how many folders, how much, and the start of the list's SHA-256. */
export function cachesStatement(count: number, bytes: number, listSha: string): string {
  return `Delete the ${plural(count, "build cache folder")} listed in your terminal (${sizeText(bytes)})? Git ignores each one and tracks no file in it, `
    + `so your tools can rebuild them. The list's SHA-256 starts ${listSha.slice(0, 12)}.`;
}

/** The approval window's text for --archive-to: how many folders, where the archives go, and the list's SHA-256. */
export function archiveStatement(count: number, target: string, listSha: string): string {
  return `Pack the ${plural(count, "folder")} listed in your terminal into archives in ${plain(target)}, `
    + `check each archive, then remove the folder? The list's SHA-256 starts ${listSha.slice(0, 12)}.`;
}

// ---- --caches ------------------------------------------------------------------------------------------------------

interface CacheDelete { finding: CacheFinding; real: string; top: string; bytes: number }
interface CacheKeep { finding: CacheFinding; reason: string }

/**
 * Whether one scan finding may be deleted: a real folder (not a link) whose path a terminal shows as it is, not holding
 * the current folder, inside a git work tree (git's own answer, not only a .git entry above it) and not its top, with no
 * file git tracks under it (`git ls-files -- <dir>` prints nothing), ignored by git (`git check-ignore -q <dir>` exits
 * 0), and holding no git repository of its own. Paths are given to git relative to the work tree top (ls-files with
 * --literal-pathspecs, so a folder name is never read as a pattern).
 */
async function judgeCache(f: CacheFinding, git: GitRunner, p: Paths, cwd: string): Promise<CacheDelete | CacheKeep> {
  const keep = (reason: string): CacheKeep => ({ finding: f, reason });
  if (UNSHOWN.test(f.path)) return keep(CACHE_KEPT.oddName);
  if (!isRealDir(f.path)) return keep(CACHE_KEPT.link);
  const real = p.real(f.path);
  if (!isRealDir(real) || UNSHOWN.test(real)) return keep(CACHE_KEPT.link);
  if (p.within(cwd, real)) return keep(CACHE_KEPT.here);
  if (!f.in_git_worktree) return keep(CACHE_KEPT.notGit);
  const at = await git.run(["rev-parse", "--show-toplevel"], path.dirname(real));
  const shown = at.stdout.trim();
  if (at.code !== 0 || !shown) return keep(CACHE_KEPT.notGit);
  const top = p.real(shown);
  const rel = path.relative(top, real);
  if (rel === "") return keep(CACHE_KEPT.topFolder);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return keep(CACHE_KEPT.notGit);
  const relGit = rel.split(path.sep).join("/");
  const tracked = await git.run(["--literal-pathspecs", "ls-files", "-z", "--", relGit], top);
  if (tracked.code !== 0) return keep(`git could not list its files (${gitLine(tracked)})`);
  if (tracked.stdout.length) return keep(CACHE_KEPT.tracked);
  // check-ignore reads its arguments as plain paths (it refuses pathspec magic), so it takes no --literal-pathspecs.
  const ignored = await git.run(["check-ignore", "-q", "--", relGit], top);
  if (ignored.code === 1) return keep(CACHE_KEPT.notIgnored);
  if (ignored.code !== 0) return keep(`git could not tell whether it ignores it (${gitLine(ignored)})`);
  const walked = await walkFolder(real);
  if (walked.git) return keep(CACHE_KEPT.nestedRepo);
  return { finding: f, real, top, bytes: walked.bytes };
}

function renderCaches(scan: CacheScan, del: CacheDelete[], kept: CacheKeep[]): string {
  const lines = [
    "align clean --caches: build cache folders in the repositories Align saw in the last 30 days.",
    `Scanned ${plural(scan.scanned_roots, "repository", "repositories")} in ${(scan.elapsed_ms / 1000).toFixed(1)} s.`,
  ];
  if (scan.partial) lines.push("The scan stopped early, so some folders may be missing from this list.");
  const all = [...del.map((d) => d.finding), ...kept.map((k) => k.finding)];
  const width = Math.min(60, Math.max(10, ...all.map((f) => safeLabel(f.label).length)));
  const kindWidth = Math.max(4, ...all.map((f) => plain(String(f.kind)).length));
  const row = (f: CacheFinding, bytes: number, tail: string) => `  ${safeLabel(f.label).padEnd(width)}  ${plain(String(f.kind)).padEnd(kindWidth)}  ${sizeText(bytes)}${tail}`;
  if (del.length) {
    lines.push("", "Delete (git ignores each one and tracks no file in it):");
    for (const d of del) lines.push(row(d.finding, d.bytes, ""), `      ${d.real}`);
    lines.push(`Total to delete: ${sizeText(del.reduce((n, d) => n + d.bytes, 0))} in ${plural(del.length, "folder")}.`);
  } else {
    lines.push("", all.length ? "Nothing to delete." : "No build caches found.");
  }
  if (kept.length) {
    lines.push("", "Keep:");
    for (const k of kept) lines.push(row(k.finding, k.finding.bytes, `  ${k.reason}`), `      ${plain(k.finding.path)}`);
  }
  return `${lines.join("\n")}\n`;
}

async function cleanCaches(env: NodeJS.ProcessEnv, deps: CleanDeps, io: McIo, allowSoftwareKey: boolean): Promise<0 | 1> {
  const pa = deps.platform ?? platformAdapter({ env, homedir: () => env.HOME || os.homedir() });
  const supHome = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const a: Approval = { env, supHome, allowSoftwareKey, deps, osName: pa.os };
  personFirst(LABEL_CLEAN_CACHES, a);
  const now = (deps.now ?? Date.now)();
  const file = layout(supHome).db;
  if (!fs.existsSync(file)) throw new McStop(noLedgerText(file, "--caches"), 1);
  let roots: string[];
  let db: Db | null;
  try {
    db = openDbReadOnly(file);
  } catch (err) {
    throw new McStop(`align clean: could not read the Align ledger at ${file} read-only (${(err as Error).message}). Align did not change it.`, 1);
  }
  if (!db) throw new McStop(noLedgerText(file, "--caches"), 1);
  try {
    roots = rootsFrom(db, now);
  } finally {
    db.close();
  }
  const p = pathsFor(pa);
  const cwd = p.real(deps.cwd ?? process.cwd());
  const git = gitRunnerOn(deps.exec ?? realExec(env), () => env);
  const scan = await scanCachesOn(pa, roots, { budgetMs: CLEAN_SCAN_BUDGET_MS, ...deps.scan });
  const del: CacheDelete[] = [];
  const kept: CacheKeep[] = [];
  const seen = new Set<string>();
  for (const f of scan.findings) {
    const v = await judgeCache(f, git, p, cwd);
    if ("reason" in v) kept.push(v);
    else if (!seen.has(pa.pathKey(v.real))) {
      seen.add(pa.pathKey(v.real));
      del.push(v);
    }
  }
  const listed = renderCaches(scan, del, kept);
  io.out(listed);
  if (!del.length) return 0;
  const listSha = sha256(listed);
  const total = del.reduce((n, d) => n + d.bytes, 0);
  await confirmList(a, "clean_caches", plural(del.length, "folder"), listSha, cachesStatement(del.length, total, listSha));

  let freed = 0;
  let done = 0;
  let failed = 0;
  for (const d of del) {
    // Checked again now: the person may have taken a while, and only a folder that still meets every rule goes.
    const again = await judgeCache(d.finding, git, p, cwd);
    if ("reason" in again || !p.same(again.real, d.real)) {
      failed++;
      io.err(`align clean: left ${d.real} as it is: ${"reason" in again ? again.reason : "it moved"} (it changed after the list was printed).\n`);
      continue;
    }
    try {
      fs.rmSync(d.real, { recursive: true, force: false });
      freed += again.bytes;
      done++;
      io.out(`Deleted ${d.real} (${sizeText(again.bytes)}).\n`);
    } catch (err) {
      failed++;
      io.err(`align clean: could not delete ${d.real} (${(err as NodeJS.ErrnoException).code ?? "error"}); part of it may be gone.\n`);
    }
  }
  io.out(`Freed ${sizeText(freed)} (${freed.toLocaleString("en-US")} bytes) in ${plural(done, "folder")}.\n`);
  return failed ? 1 : 0;
}

// ---- --archive-to --------------------------------------------------------------------------------------------------

interface Candidate {
  /** The folder as the ledger holds it. */
  folder: string;
  /** Its real path, resolved once when the list was made; every later step acts on this path. */
  real: string;
  kind: "lane" | "mission";
  /** "lane relay-a of relay, landed" or `mission "relay-refactor", archived`. */
  label: string;
  /** The missions this folder belongs to (a session of one of them counts as work here). */
  missions: string[];
  /** The name the archive file starts with. */
  stem: string;
  /** Set when the folder cannot be a candidate whatever git says (for example, outside the managed lanes folder). */
  refuse?: string;
}

interface Ready extends Candidate { linked: boolean; commonDir: string }

interface ArchiveContext {
  db: Db;
  git: GitRunner;
  p: Paths;
  now: number;
  cwd: string;
  supHome: string;
  home: string;
  /** Every candidate folder, ready or not (one may not hold another). */
  all: Candidate[];
  /** Folders of live lanes. */
  liveLanes: string[];
  /** Missions that are not archived and name a folder. */
  others: { title: string; repo_root: string }[];
  /** Sessions active within CLEAN_LIVE_SESSION_MS: their folders (as stored and real) and mission. */
  sessions: { paths: string[]; mission_id: string | null; at: number }[];
}

/** A file name part from free text: letters, digits, dot, dash and underscore, at most 60 characters. */
function fileWord(s: string): string {
  const w = s.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 60);
  return w || "folder";
}

const short = (s: string, n = 60): string => {
  const t = safeLabel(s);
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};

/** The leftover lane folders and archived missions' folders that exist as folders now, one entry per real folder. */
function collectCandidates(db: Db, p: Paths): { list: Candidate[]; liveLanes: string[] } {
  const api = p.pa.pathApi;
  const liveLanes = hasTable(db, "lanes")
    ? (stmt(db, "SELECT worktree_path FROM lanes WHERE status IN ('active','verified')").all() as { worktree_path: string }[]).map((r) => r.worktree_path)
    : [];
  const byKey = new Map<string, Candidate>();
  const add = (c: Omit<Candidate, "real">): void => {
    const st = lstatOf(c.folder);
    if (!st) return;
    const real = st.isSymbolicLink() ? api.resolve(c.folder) : p.real(c.folder);
    if (liveLanes.some((l) => p.same(l, c.folder) || p.same(p.real(l), real))) return;
    const key = p.pa.pathKey(real);
    const had = byKey.get(key);
    if (had) {
      for (const m of c.missions) if (!had.missions.includes(m)) had.missions.push(m);
      return;
    }
    const refuse = c.refuse ?? (st.isSymbolicLink() ? "it is a link; Align does not follow links" : !st.isDirectory() ? "it is not a folder" : UNSHOWN.test(c.folder + real) ? CACHE_KEPT.oddName : undefined);
    byKey.set(key, { ...c, real, ...(refuse ? { refuse } : {}) });
  };
  if (hasTable(db, "lanes")) {
    const lanes = stmt(db, "SELECT lane_id, mission_id, repo_root, worktree_path, status FROM lanes WHERE status IN ('landed','abandoned') ORDER BY updated_at DESC, lane_id")
      .all() as { lane_id: string; mission_id: string; repo_root: string; worktree_path: string; status: string }[];
    for (const l of lanes) {
      if (typeof l.worktree_path !== "string" || !api.isAbsolute(l.worktree_path)) continue;
      const name = api.basename(l.worktree_path);
      let managed: string | null = null;
      try {
        managed = worktreeFor(l.repo_root, name);
      } catch {
        managed = null;
      }
      const repoName = typeof l.repo_root === "string" ? api.basename(l.repo_root) : "";
      add({
        folder: l.worktree_path,
        kind: "lane",
        label: `lane ${short(name, 40)} of ${short(repoName, 40)}, ${l.status === "landed" ? "landed" : "dropped"}`,
        // A lane's mission usually goes on in its main checkout, so only sessions in the lane's own folder count.
        missions: [],
        stem: `${fileWord(repoName)}-lane-${fileWord(name)}`,
        ...(managed !== null && p.same(managed, l.worktree_path) ? {} : { refuse: "it is not in the lanes folder Align manages next to its repository" }),
      });
    }
  }
  const missions = hasTable(db, "missions")
    ? stmt(db, "SELECT mission_id, title, repo_root FROM missions WHERE status = 'archived' AND repo_root IS NOT NULL AND repo_root <> '' ORDER BY updated_at DESC, mission_id")
      .all() as { mission_id: string; title: string; repo_root: string }[]
    : [];
  for (const m of missions) {
    if (!api.isAbsolute(m.repo_root)) continue;
    add({ folder: m.repo_root, kind: "mission", label: `mission "${short(m.title)}", archived`, missions: [m.mission_id], stem: fileWord(api.basename(m.repo_root)) });
  }
  return { list: [...byKey.values()], liveLanes };
}

/** Sessions active within CLEAN_LIVE_SESSION_MS, with their folders as stored and as real paths. */
function recentSessions(db: Db, p: Paths, now: number): ArchiveContext["sessions"] {
  const rows = stmt(db, "SELECT cwd, repo_root, mission_id, last_active_at FROM sessions WHERE last_active_at >= ?").all(now - CLEAN_LIVE_SESSION_MS) as
    { cwd: string | null; repo_root: string | null; mission_id: string | null; last_active_at: number }[];
  const reals = new Map<string, string>();
  const realOf = (s: string): string => {
    let r = reals.get(s);
    if (r === undefined) {
      r = p.real(s);
      reals.set(s, r);
    }
    return r;
  };
  return rows.map((r) => {
    const paths: string[] = [];
    for (const s of [r.cwd, r.repo_root]) if (typeof s === "string" && p.pa.pathApi.isAbsolute(s)) paths.push(s, realOf(s));
    return { paths, mission_id: r.mission_id, at: Number(r.last_active_at) };
  });
}

/**
 * Every rule a folder must meet before it is archived and removed, the cheap ones first; null when it meets all of
 * them, else the first reason it does not. Runs git (rev-parse, status, log, worktree list) in the folder.
 */
async function checkCandidate(c: Candidate, ctx: ArchiveContext): Promise<{ reason: string } | { linked: boolean; commonDir: string }> {
  const { p, git } = ctx;
  const no = (reason: string) => ({ reason });
  if (c.refuse) return no(c.refuse);
  if (!isRealDir(c.real)) return no("it is not a folder any more");
  if (c.real === p.pa.pathApi.parse(c.real).root) return no("it is the top of a disk");
  if (p.within(ctx.cwd, c.real)) return no("the folder you are in is inside it");
  if (p.within(ctx.supHome, c.real)) return no("it holds Align's own folder");
  if (p.within(ctx.home, c.real)) return no("it holds your home folder");
  const inner = ctx.all.find((o) => !p.same(o.real, c.real) && p.within(o.real, c.real));
  if (inner) return no(`it holds another folder Align checks on its own (${plain(inner.real)})`);
  const lane = ctx.liveLanes.find((l) => p.within(l, c.real) || p.within(p.real(l), c.real));
  if (lane) return no(`a lane that is still in use has its folder inside it (${plain(lane)})`);
  const other = ctx.others.find((o) => p.within(o.repo_root, c.folder) || p.within(p.real(o.repo_root), c.real));
  if (other) return no(`mission "${short(other.title)}" uses it and is not archived`);
  const busy = ctx.sessions.find((s) => (s.mission_id !== null && c.missions.includes(s.mission_id)) || s.paths.some((x) => p.within(x, c.folder) || p.within(x, c.real)));
  if (busy) return no(`a session worked here in the last 7 days (last at ${when(busy.at)})`);

  const at = await git.run(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], c.real);
  const [top, gitDir, common] = at.stdout.split(/\r?\n/);
  if (at.code !== 0 || !top || !gitDir || !common) return no(`git cannot read it as a work tree (${gitLine(at)})`);
  if (!p.same(p.real(top), c.real)) return no("it is inside a git work tree but not its top folder");
  const commonDir = p.real(path.resolve(c.real, common));
  const linked = !p.same(p.real(gitDir), commonDir);
  const status = await git.run(["status", "--porcelain", "--untracked-files=all"], c.real);
  if (status.code !== 0) return no(`git could not read its status (${gitLine(status)})`);
  const changed = status.stdout.split("\n").filter(Boolean).length;
  if (changed) return no(`it has ${plural(changed, "change")} git has not committed`);
  const log = await git.run(["log", "--branches", "--not", "--remotes", "--format=%h", "-n", "1"], c.real);
  if (log.code !== 0) return no(`git could not list its commits (${gitLine(log)})`);
  if (log.stdout.trim()) return no("a local branch has commits that no remote has; push them first");
  // `--branches` leaves HEAD out: a detached HEAD (a lane left mid-rebase, or `git checkout --detach`) can hold commits
  // no branch and no remote has. Removing a linked worktree drops its HEAD, so those commits would become unreachable
  // (its archive holds only a .git pointer file). --ignore-missing: an unborn HEAD has nothing to lose.
  const head = await git.run(["log", "--ignore-missing", "--format=%h", "-n", "1", "HEAD", "--not", "--branches", "--remotes"], c.real);
  if (head.code !== 0) return no(`git could not list its commits (${gitLine(head)})`);
  if (head.stdout.trim()) return no("its checked-out commit (a detached HEAD) has commits that no branch or remote has; put them on a branch and push it first");
  const list = await git.run(["worktree", "list", "--porcelain"], c.real);
  if (list.code !== 0) return no(`git could not list its worktrees (${gitLine(list)})`);
  const trees = list.stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
  if (linked) {
    if (!trees.some((t) => p.same(p.real(t), c.real))) return no("git does not list it as a worktree of its repository");
  } else {
    const others = trees.filter((t) => !p.same(p.real(t), c.real));
    if (others.length) return no(`other worktrees of this repository depend on its git folder (${plain(others[0])}); git worktree list shows them`);
  }
  return { linked, commonDir };
}

function renderArchive(target: string, ready: Ready[], kept: { c: Candidate; reason: string }[]): string {
  const lines = [
    `align clean --archive-to ${plain(target)}: finished lane folders and the folders of missions you archived.`,
    "Each folder to archive is packed into one file there (a mission's checkout with its .git folder; a lane's history",
    "stays in its repository, where every commit is on a branch or a remote), the file is read back and its SHA-256",
    "checked, and only then is the folder removed.",
  ];
  if (ready.length) {
    lines.push("", "Archive and remove:");
    for (const r of ready) lines.push(`  ${r.real}`, `      ${r.label}`);
  } else {
    lines.push("", ready.length + kept.length ? "Nothing to archive." : "No finished lane folders or archived missions' folders found.");
  }
  if (kept.length) {
    lines.push("", "Keep:");
    for (const k of kept) lines.push(`  ${plain(k.c.real)}`, `      ${k.c.label}: ${k.reason}`);
  }
  return `${lines.join("\n")}\n`;
}

/** An archive name in target that no file holds yet with any ending archive.ts may give it. */
function freeStem(target: string, base: string): string {
  for (let i = 1; ; i++) {
    const stem = path.join(target, i === 1 ? base : `${base}-${i}`);
    if (![".tar", ".tar.gz", ".tar.zst"].some((e) => lstatOf(stem + e))) return stem;
  }
}

/** Whether path names a folder, following links; false for a link to nothing, a loop, or any error. */
function isFolderAt(file: string): boolean {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/**
 * Why a folder cannot hold the archives (macOS and Linux), or null when it can or does not exist yet (it is then made
 * 0700 by this user). It must be a real folder, not a link, owned by this user, that no group or other account can
 * write to. In a folder another account can write to, that account can put its own file at the archive's name before
 * tar opens it (tar fills a file that is already there, keeping its owner and mode), or remove or replace the archive
 * after it was checked, and the folder it holds would then be gone with the only copy in that account's hands. A folder
 * another account owns can be emptied by it at any time. The folders above it are checked too (archiveParentRefusal),
 * also when it does not exist yet. Windows: null (clean --archive-to is refused there, D21).
 */
export function archiveFolderRefusal(target: string, platform: NodeJS.Platform, uid: number | undefined = process.getuid?.()): string | null {
  if (platform === "win32") return null;
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return `${plain(target)} is not a folder.`;
    if (uid !== undefined && st.uid !== uid) {
      return `The archive folder ${plain(target)} belongs to another account, which could remove or replace the archives in it. Choose a folder of your own.`;
    }
    if (st.mode & 0o022) {
      return `Other accounts can write to the archive folder ${plain(target)} (mode ${(st.mode & 0o7777).toString(8)}), so one could put its own file where an archive goes, or remove one. Choose a folder only you can write to, or run chmod go-w on it.`;
    }
  }
  return archiveParentRefusal(target, uid);
}

/**
 * The folders above an archive folder (macOS and Linux): every one, as written and as its real path, up to the root,
 * must belong to this user or to root, and must be writable by no other account unless it is sticky (mode 01000, as
 * /tmp is, where only a file's owner may rename or remove it). Otherwise another account could rename the checked
 * archive folder (or a folder above it) away between the check and tar opening it, and put its own folder or a link
 * in its place: the archive would land in that account's folder, pass the read-back, and the source would be removed.
 * Null when every folder that exists passes.
 */
function archiveParentRefusal(target: string, uid: number | undefined): string | null {
  const parents = new Set<string>();
  const add = (from: string): void => {
    for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
      parents.add(dir);
      if (path.dirname(dir) === dir) break;
    }
  };
  const abs = path.resolve(target);
  add(abs);
  // The real path of the nearest folder that exists, plus the rest: a link above the target moves the folders that count.
  const rest: string[] = [];
  for (let dir = abs; ; ) {
    try {
      add(path.join(fs.realpathSync.native(dir), ...rest.reverse()));
      break;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      rest.push(path.basename(dir));
      dir = parent;
    }
  }
  for (const dir of [...parents].sort((a, b) => b.length - a.length || a.localeCompare(b))) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dir, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (!st || !st.isDirectory()) continue;
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
      return `The folder ${plain(dir)} above the archive folder belongs to another account, which could move the archive folder away and put its own in its place. Choose an archive folder whose parent folders only you or the system can change.`;
    }
    if (st.mode & 0o022 && !(st.mode & 0o1000)) {
      return `Other accounts can write to the folder ${plain(dir)} above the archive folder (mode ${(st.mode & 0o7777).toString(8)}), so one could move the archive folder away and put its own in its place. Choose an archive folder whose parent folders only you or the system can change.`;
    }
  }
  return null;
}

/**
 * Why a file the archive tool reported cannot be trusted as the only copy (macOS and Linux), or null: it must be a
 * regular file, not a link, owned by this user, and it is made 0600 here; a failed chmod is a refusal, not ignored.
 */
function archiveFileRefusal(file: string, platform: NodeJS.Platform, uid: number | undefined = process.getuid?.()): string | null {
  if (platform === "win32") return null;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return "it is not a plain file.";
    if (uid !== undefined && st.uid !== uid) return "it belongs to another account.";
    if ((st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
    return null;
  } catch (err) {
    return `Align could not make it private (${(err as NodeJS.ErrnoException).code ?? "error"}).`;
  }
}

/**
 * Run fn with the process file mode mask at 077 (POSIX), so every file the archive tools create (tar, zstd and their
 * temporary files) is private from its first byte, before the chmod to 0600 after it is written: a target folder that
 * already existed with wider permissions does not show the archive to other users while it is being made. The mask
 * is put back when fn settles. Windows has no mask (the archive takes the folder's access list).
 */
async function withPrivateMask<T>(fn: () => Promise<T>): Promise<T> {
  let before: number | null = null;
  try {
    before = process.umask(0o077);
  } catch {
    /* no mask here (a worker thread) */
  }
  try {
    return await fn();
  } finally {
    if (before !== null) process.umask(before);
  }
}

async function cleanArchive(rawTarget: string, env: NodeJS.ProcessEnv, deps: CleanDeps, io: McIo, allowSoftwareKey: boolean): Promise<0 | 1 | 2> {
  const pa = deps.platform ?? platformAdapter({ env, homedir: () => env.HOME || os.homedir() });
  const supHome = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const a: Approval = { env, supHome, allowSoftwareKey, deps, osName: pa.os };
  personFirst(LABEL_CLEAN_ARCHIVE, a);
  if (!rawTarget.trim() || rawTarget.includes("\0") || UNSHOWN.test(rawTarget)) throw new Usage("--archive-to needs a folder path a terminal can show.");
  const p = pathsFor(pa);
  const cwdGiven = deps.cwd ?? process.cwd();
  const target = p.real(path.resolve(cwdGiven, rawTarget));
  // The name typed may be plain and still lead, through a link, to a folder whose real name holds a control or format
  // character. Every line below names the real folder (and the archives made in it), so it is refused here, and its name
  // is not printed.
  if (UNSHOWN.test(target)) throw new Usage("--archive-to leads to a folder whose name a terminal cannot show (a control or format character). Choose another folder.");
  // A name that is there must be a folder, followed through a link; a link to nothing (or one that loops) is no folder.
  if (lstatOf(target) && !isFolderAt(target)) throw new Usage(`${plain(target)} is not a folder.`);
  const now = (deps.now ?? Date.now)();
  const file = layout(supHome).db;
  if (!fs.existsSync(file)) throw new McStop(noLedgerText(file, "--archive-to"), 1);
  let db: Db | null;
  try {
    db = openDbReadOnly(file);
  } catch (err) {
    throw new McStop(`align clean: could not read the Align ledger at ${file} read-only (${(err as Error).message}). Align did not change it.`, 1);
  }
  if (!db) throw new McStop(noLedgerText(file, "--archive-to"), 1);
  const git = gitRunnerOn(deps.exec ?? realExec(env), () => env);
  let ctx!: ArchiveContext;
  const ready: Ready[] = [];
  const kept: { c: Candidate; reason: string }[] = [];
  try {
    const { list, liveLanes } = collectCandidates(db, p);
    const others = (hasTable(db, "missions")
      ? stmt(db, "SELECT title, repo_root FROM missions WHERE status <> 'archived' AND repo_root IS NOT NULL AND repo_root <> ''").all() as { title: string; repo_root: string }[]
      : []).filter((o) => pa.pathApi.isAbsolute(o.repo_root));
    ctx = {
      db, git, p, now, cwd: p.real(cwdGiven), supHome: p.real(supHome), home: p.real(pa.homeDir()), all: list, liveLanes, others,
      sessions: hasTable(db, "sessions") ? recentSessions(db, p, now) : [],
    };
    for (const c of list) {
      const v = await checkCandidate(c, ctx);
      if ("reason" in v) kept.push({ c, reason: v.reason });
      else ready.push({ ...c, ...v });
    }
  } finally {
    db.close();
  }
  const inside = ready.find((r) => p.within(target, r.real));
  if (inside) throw new Usage(`The archive folder ${plain(target)} is inside ${plain(inside.real)}, which this would remove. Choose a folder outside it.`);
  // A folder other accounts can write to, or one they own, is refused before anything is printed or asked.
  const unsafe = archiveFolderRefusal(target, pa.os);
  if (unsafe) throw new Usage(unsafe);

  const listed = renderArchive(target, ready, kept);
  io.out(listed);
  if (!ready.length) return 0;
  const listSha = sha256(listed);
  await confirmList(a, "clean_archive", target, listSha, archiveStatement(ready.length, target, listSha));

  const archive = deps.archive ?? archivePortFor(pa.os, { exec: deps.exec ?? realExec(env), env });
  let failed = 0;
  let done = 0;
  const again = (r: Ready) => {
    const db2 = openDbReadOnly(file);
    if (!db2) return Promise.resolve({ reason: "the Align ledger could not be read again" });
    const fresh = { ...ctx, db: db2, sessions: hasTable(db2, "sessions") ? recentSessions(db2, p, (deps.now ?? Date.now)()) : [] };
    return checkCandidate(r, fresh).finally(() => db2.close());
  };
  for (const r of ready) {
    // Checked again now: only a folder that still meets every rule is archived and removed.
    const now2 = await again(r);
    if ("reason" in now2 || now2.linked !== r.linked || !p.same(now2.commonDir, r.commonDir)) {
      failed++;
      io.err(`align clean: left ${r.real} as it is: ${"reason" in now2 ? now2.reason : "its git folder changed"} (it changed after the list was printed).\n`);
      continue;
    }
    try {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    } catch (err) {
      io.err(`align clean: could not make the archive folder ${target} (${(err as NodeJS.ErrnoException).code ?? "error"}). Nothing else was changed.\n`);
      return 1;
    }
    // Again now that it exists (it may have been made, or changed, after the list was printed).
    const unsafeNow = archiveFolderRefusal(target, pa.os);
    if (unsafeNow) {
      io.err(`align clean: ${unsafeNow} Nothing else was changed.\n`);
      return 1;
    }
    const made = await withPrivateMask(() => archive.create(r.real, freeStem(target, `${r.stem}-${stamp((deps.now ?? Date.now)())}`)));
    if (!made.ok) {
      failed++;
      io.err(`align clean: could not archive ${r.real}: ${plain(made.error)} The folder was not removed.\n`);
      continue;
    }
    const badFile = archiveFileRefusal(made.file, pa.os);
    if (badFile) {
      failed++;
      io.err(`align clean: the archive ${made.file} cannot be trusted: ${badFile} The folder ${r.real} was not removed.\n`);
      continue;
    }
    const check = await verifyArchive(made.file, made.sha256);
    if (!check.ok) {
      failed++;
      io.err(`align clean: the archive ${made.file} did not check out: ${plain(check.error ?? "")} The folder ${r.real} was not removed.\n`);
      continue;
    }
    const doneLine = `Archived ${r.real} to ${made.file} (${sizeText(made.bytes)}, SHA-256 ${made.sha256.slice(0, 12)}, read back and checked)`;
    if (r.linked) {
      const rm = await git.run(["worktree", "remove", r.real], r.commonDir);
      if (rm.code !== 0) {
        failed++;
        io.out(`${doneLine}.\n`);
        io.err(`align clean: git did not remove the worktree ${r.real} (${gitLine(rm)}); the folder was left as it is.\n`);
        continue;
      }
    } else {
      if (!isRealDir(r.real)) {
        failed++;
        io.out(`${doneLine}.\n`);
        io.err(`align clean: ${r.real} is no longer a plain folder, so it was left as it is.\n`);
        continue;
      }
      try {
        fs.rmSync(r.real, { recursive: true, force: false });
      } catch (err) {
        failed++;
        io.out(`${doneLine}.\n`);
        io.err(`align clean: could not remove ${r.real} (${(err as NodeJS.ErrnoException).code ?? "error"}); part of it may be gone. The archive holds all of it.\n`);
        continue;
      }
    }
    done++;
    io.out(`${doneLine}, and removed the folder.\n`);
  }
  io.out(`Archived and removed ${plural(done, "folder")}.\n`);
  return failed ? 1 : 0;
}

// ---- The command ---------------------------------------------------------------------------------------------------

async function previewCommand(env: NodeJS.ProcessEnv, deps: CleanDeps, io: McIo): Promise<0 | 1> {
  const now = (deps.now ?? Date.now)();
  const lay = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined);
  if (!fs.existsSync(lay.db)) {
    io.err(`${noLedgerText(lay.db, "--preview")}\n`);
    return 1;
  }
  let db: Db | null;
  try {
    db = openDbReadOnly(lay.db);
  } catch (err) {
    io.err(`align clean: could not read the Align ledger at ${lay.db} read-only (${(err as Error).message}). Align did not change it.\n`);
    return 1;
  }
  if (!db) {
    io.err(`${noLedgerText(lay.db, "--preview")}\n`);
    return 1;
  }
  try {
    const snap = latestResourcesSnapshot(db, deps.snapshotMaxAgeMs ?? CLEAN_SNAPSHOT_MAX_AGE_MS, now);
    if (snap?.caches) {
      const age = Math.max(0, Math.round((now - snap.at) / MIN));
      io.out(render(snap.caches, `From the scan the Align background service ran at ${when(snap.at)} (${plural(age, "minute")} ago).`, null));
      return 0;
    }
    const roots = rootsFrom(db, now);
    const pa = deps.platform ?? platformAdapter({ env, homedir: () => env.HOME || os.homedir() });
    const scan = await scanCachesOn(pa, roots, { budgetMs: CLEAN_SCAN_BUDGET_MS, ...deps.scan });
    const source = `Scanned ${plural(scan.scanned_roots, "repository", "repositories")} Align saw in the last 30 days in ${(scan.elapsed_ms / 1000).toFixed(1)} s.`;
    io.out(render(scan, source, scan.scanned_roots));
    return 0;
  } finally {
    db.close();
  }
}

/**
 * Run `align clean <argv>`: exactly one of --preview, --caches and --archive-to <folder>, plus --allow-software-key with
 * either destructive flag. See the file header for what each does and the exit codes.
 */
export async function cleanCommand(argv: string[], env: NodeJS.ProcessEnv, deps: CleanDeps = {}): Promise<0 | 1 | 2> {
  const io = deps.io ?? defaultIo;
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.out(`${CLEAN_USAGE}\n`);
    return 0;
  }
  try {
    const fail = (m: string): never => {
      throw new Usage(m);
    };
    const p = parseOptions(argv, { one: ["archive-to"], flags: ["preview", "caches", "allow-software-key"] }, fail);
    if (p.pos.length) fail(`align clean takes no other words (got ${plain(p.pos[0]).slice(0, 40)}).`);
    const chosen = [p.flags.has("preview") && "--preview", p.flags.has("caches") && "--caches", p.one.has("archive-to") && "--archive-to"].filter((x): x is string => !!x);
    if (!chosen.length) fail(CLEAN_NEEDS_FLAG);
    if (chosen.length > 1) fail(`Use one of ${chosen.join(" and ")} at a time.`);
    const allowSoftwareKey = p.flags.has("allow-software-key");
    if (allowSoftwareKey && chosen[0] === "--preview") fail("--allow-software-key works with --caches or --archive-to.");
    if (chosen[0] === "--preview") return await previewCommand(env, deps, io);
    if (chosen[0] === "--caches") return await cleanCaches(env, deps, io, allowSoftwareKey);
    return await cleanArchive(p.one.get("archive-to")!, env, deps, io, allowSoftwareKey);
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`${e.message}\n${CLEAN_USAGE}\n`);
      return 2;
    }
    if (e instanceof McStop) {
      io.err(`align: ${e.message}${e.hint ? ` ${e.hint}` : ""}\n`);
      return e.code === 2 ? 2 : 1;
    }
    throw e;
  }
}
