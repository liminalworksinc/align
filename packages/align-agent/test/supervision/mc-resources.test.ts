// Resources guard and transcript helpers: temp folder burn, the cache scan, resources snapshots, the align-d job, and
// the transcript globs and line reader the tailer and the audit share. All repos, folders, sessions, models, spend
// rows and transcript lines in this file are SYNTHETIC; disk figures come from a fake statfs, never the host disk.
import "./mc-support/no-network.ts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { openDb, openDbReadOnly, type Db } from "../../src/supervision/db/open.ts";
import { startDaemon, defaultRoots as daemonDefaultRoots } from "../../src/supervision/daemon.ts";
import { TEMP_BURN_USD_PER_DAY } from "../../src/supervision/engine/mc-thresholds.ts";
import {
  CACHE_ROOT_ACTIVE_MS, SNAPSHOT_MAX_FINDINGS, TEMP_BURN_SQL, TEMP_BURN_WINDOW_MS, latestResourcesSnapshot, resourcesSnapshot, scanCaches, tempBurn,
  writeResourcesSnapshot, type CacheFinding, type ResourcesSnapshot, type ScanDirent, type ScanStat,
} from "../../src/supervision/engine/resources.ts";
import { platformAdapter, type PlatformDeps } from "../../src/supervision/platform/os.ts";
import {
  TRANSCRIPT_LINE_MAX_BYTES, defaultRoots, initParserState, openTranscriptLines, transcriptPatterns, zstdAvailable, type TranscriptLine,
} from "../../src/supervision/workers/transcripts.ts";
import { seedSession } from "./mc-support/fixtures.ts";
import { request, tmpDb, tmpHome } from "./helpers.ts";

const MiB = 1024 * 1024;
const NOW = Date.parse("2026-11-20T10:00:00.000Z");
const HOUR = 3_600_000;

/** A linux machine with /tmp as its temp folder and a disk that is low (1% free) unless told otherwise. */
function fakeLinux(over: Partial<PlatformDeps> = {}): PlatformDeps {
  return {
    platform: "linux",
    env: {},
    homedir: () => "/synthetic/home",
    tmpdir: () => "/tmp",
    realpath: (p: string) => p,
    statfs: () => ({ bsize: 4096, blocks: 1_000_000, bavail: 10_000 }),
    ...over,
  };
}
const ROOMY = { statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) };

let spendSeq = 0;
function spend(db: Db, o: { session_id: string | null; model: string; micros: number | null; ts?: number; repo_root?: string | null }): void {
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, repo_root, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason)
              VALUES (?, ?, ?, 'claude-code', ?, 'anthropic', ?, 'main', ?, ?, ?)`)
    .run(`synthetic:req-${++spendSeq}`, o.ts ?? NOW - HOUR, o.session_id, o.repo_root ?? null, o.model, o.micros,
      o.micros === null ? "unpriced" : "estimated", o.micros === null ? "invalid_counters" : null);
}
function tempSession(db: Db, cwd: string): string {
  return String(seedSession(db, { cwd, repo_root: null, git_branch: null, workstream_id: "verifier@nogit" }).session_id);
}

test("tempBurn: frontier spend above $5 in 24 hours from one temp group is reported, $5.00 and standard-tier spend are not", () => {
  const pa = platformAdapter(fakeLinux());
  assert.equal(TEMP_BURN_USD_PER_DAY, 5);
  {
    const { db } = tmpDb();
    const s = tempSession(db, "/tmp/verifier-a1b2c3d4");
    spend(db, { session_id: s, model: "claude-opus-5-5", micros: 3_000_000 });
    spend(db, { session_id: s, model: "claude-opus-5-5", micros: 2_010_000 });
    const burn = tempBurn(db, NOW, pa);
    assert.deepEqual(burn, [{ label: "temp/verifier", model: "claude-opus-5-5", tier: "frontier", usd_24h: 5.01, sessions: 1 }]);
  }
  {
    const { db } = tmpDb();
    const s = tempSession(db, "/tmp/verifier-a1b2c3d4");
    spend(db, { session_id: s, model: "claude-opus-5-5", micros: 5_000_000 });
    assert.deepEqual(tempBurn(db, NOW, pa), [], "exactly $5.00 is not above the threshold");
  }
  {
    const { db } = tmpDb();
    const s = tempSession(db, "/tmp/verifier-a1b2c3d4");
    spend(db, { session_id: s, model: "claude-sonnet-5-5", micros: 50_000_000 });
    assert.deepEqual(tempBurn(db, NOW, pa), [], "standard-tier spend is not frontier burn");
  }
});

test("tempBurn: sums mkdtemp siblings into one group, counts only the last 24 hours, temp folders and priced rows", () => {
  const pa = platformAdapter(fakeLinux());
  const { db } = tmpDb();
  const a = tempSession(db, "/tmp/verifier-a1b2c3d4");
  const b = tempSession(db, "/tmp/verifier-Zy9X8w7V/sub");
  const repo = String(seedSession(db, { cwd: "/synthetic/code/relay-refactor", repo_root: "/synthetic/code/relay-refactor" }).session_id);
  spend(db, { session_id: a, model: "claude-opus-5-5-high", micros: 3_000_000 });
  spend(db, { session_id: b, model: "claude-opus-5-5", micros: 2_500_000 });
  spend(db, { session_id: b, model: "claude-opus-5-5", micros: 1_000_000 });
  // None of these count: older than 24 hours, a repository folder, an unpriced row.
  spend(db, { session_id: a, model: "claude-opus-5-5", micros: 90_000_000, ts: NOW - TEMP_BURN_WINDOW_MS - 1 });
  spend(db, { session_id: repo, model: "claude-opus-5-5", micros: 90_000_000 });
  spend(db, { session_id: a, model: "claude-opus-5-5", micros: null });
  // A row with no session is placed by its own repo_root.
  spend(db, { session_id: null, model: "gpt-6-sol", micros: 7_000_000, repo_root: "/var/tmp/job-17" });
  const burn = tempBurn(db, NOW, pa);
  assert.deepEqual(burn, [
    { label: "temp/job-N", model: "gpt-6-sol", tier: "frontier", usd_24h: 7, sessions: 0 },
    { label: "temp/verifier", model: "claude-opus-5-5", tier: "frontier", usd_24h: 6.5, sessions: 2 },
  ]);
  // The plan of the query tempBurn runs (not a copy of it), so a change to the query cannot drop the index unnoticed.
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${TEMP_BURN_SQL}`).all(0, 1) as { detail: string }[]).map((r) => r.detail).join(" | ");
  assert.match(plan, /SEARCH s USING INDEX spend_ts/, `the 24-hour window uses the spend_ts index: ${plan}`);
  assert.doesNotMatch(plan, /SCAN s\b/, `no full scan of spend_events: ${plan}`);
});

/** Every synthetic repository folder this file made (each holds about 11 MiB), removed when the file's tests end. */
const repoBases: string[] = [];
after(() => {
  for (const b of repoBases) fs.rmSync(b, { recursive: true, force: true });
});

/** A synthetic repository: .git, .next (3 x 1 MiB), node_modules/.cache (1 x 2 MiB), a package dist inside node_modules,
 *  and a dist symlink to a folder outside the repository that holds 4 MiB. */
function syntheticRepo(withGit = true): { repo: string; outside: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-res-"));
  repoBases.push(base);
  const repo = path.join(base, "relay-refactor");
  const outside = path.join(base, "outside");
  const put = (rel: string, bytes: number, root = repo) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), Buffer.alloc(bytes, 0x61));
  };
  if (withGit) put(".git/HEAD", 21);
  put(".next/cache/a.bin", MiB);
  put(".next/server/b.bin", MiB);
  put(".next/c.bin", MiB);
  put("node_modules/.cache/x.bin", 2 * MiB);
  put("node_modules/left-pad/dist/index.js", 3 * MiB);
  put("src/index.ts", 100);
  put("big.bin", 4 * MiB, outside);
  fs.symlinkSync(outside, path.join(repo, "dist"));
  return { repo, outside };
}

test("scanCaches: sizes .next and node_modules/.cache, does not follow a dist symlink, and flags the git work tree", async () => {
  const { repo, outside } = syntheticRepo();
  const scan = await scanCaches([repo]);
  assert.equal(scan.partial, false);
  assert.equal(scan.total_bytes, 5 * MiB);
  assert.equal(scan.scanned_roots, 1);
  const byKind = new Map(scan.findings.map((f) => [f.kind, f]));
  assert.deepEqual([...byKind.keys()].sort(), [".next", "node_modules/.cache"]);
  const next = byKind.get(".next")!;
  assert.deepEqual({ bytes: next.bytes, files: next.files, path: next.path, in_git: next.in_git_worktree, git_root: next.git_root },
    { bytes: 3 * MiB, files: 3, path: path.join(repo, ".next"), in_git: true, git_root: repo });
  const nm = byKind.get("node_modules/.cache")!;
  assert.deepEqual({ bytes: nm.bytes, in_git: nm.in_git_worktree, label: nm.label }, { bytes: 2 * MiB, in_git: true, label: "relay-refactor/node_modules/.cache" });
  assert.equal(scan.findings[0].kind, ".next", "largest first");
  assert.ok(!scan.findings.some((f) => f.path.startsWith(outside) || f.path.includes("left-pad")), "no finding outside the repo or inside a package");

  const plain = syntheticRepo(false);
  const scan2 = await scanCaches([plain.repo]);
  assert.equal(scan2.total_bytes, 5 * MiB);
  assert.ok(scan2.findings.every((f) => f.in_git_worktree === false && f.git_root === null), "no .git above the folder");
});

test("scanCaches: an entry budget of 2 stops early with partial true", async () => {
  const { repo } = syntheticRepo();
  const scan = await scanCaches([repo], { maxEntries: 2 });
  assert.equal(scan.partial, true);
  assert.ok(scan.entries <= 2);
  assert.ok(scan.total_bytes < 5 * MiB);
});

test("scanCaches: time budget and abort signal stop early; nested and duplicate roots are scanned once", async () => {
  const { repo } = syntheticRepo();
  let t = 0;
  const slow = await scanCaches([repo], { budgetMs: 5, clock: () => (t += 10) });
  assert.equal(slow.partial, true);
  const ac = new AbortController();
  ac.abort();
  const aborted = await scanCaches([repo], { signal: ac.signal });
  assert.equal(aborted.partial, true);
  assert.equal(aborted.entries, 0);
  const nested = await scanCaches([path.join(repo, "src"), repo, repo, "relative/ignored", path.join(repo, "missing")]);
  assert.equal(nested.scanned_roots, 1);
  assert.equal(nested.total_bytes, 5 * MiB);
});

test("scanCaches with injected lstat and opendir never opens a folder outside the root and never follows a link", async () => {
  // A synthetic tree in memory: /syn/repo with a .next folder, a link named target pointing at /, and node_modules.
  const tree: Record<string, { dir?: string[]; size?: number; link?: true }> = {
    "/syn/repo": { dir: [".git", ".next", "target", "node_modules", "pkg"] },
    "/syn/repo/.git": { dir: [] },
    "/syn/repo/.next": { dir: ["a.bin", "deep"] },
    "/syn/repo/.next/a.bin": { size: 10 },
    "/syn/repo/.next/deep": { dir: ["b.bin"] },
    "/syn/repo/.next/deep/b.bin": { size: 32 },
    "/syn/repo/target": { link: true },
    "/syn/repo/node_modules": { dir: ["dep"] },
    "/syn/repo/node_modules/dep": { dir: ["dist"] },
    "/syn/repo/pkg": { dir: ["__pycache__"] },
    "/syn/repo/pkg/__pycache__": { dir: ["m.pyc"] },
    "/syn/repo/pkg/__pycache__/m.pyc": { size: 5 },
  };
  const opened: string[] = [];
  const stat = (p: string): ScanStat => {
    const n = tree[p];
    if (!n) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    return { isFile: () => n.size !== undefined, isDirectory: () => !!n.dir, isSymbolicLink: () => !!n.link, size: n.size ?? 0 };
  };
  const scan = await scanCaches(["/syn/repo"], {
    pathApi: path.posix,
    lstat: async (p) => stat(p),
    opendir: async (p) => {
      opened.push(p);
      const n = tree[p];
      if (!n?.dir) throw Object.assign(new Error(`ENOTDIR ${p}`), { code: "ENOTDIR" });
      return (async function* (): AsyncGenerator<ScanDirent> {
        for (const name of n.dir!) {
          const c = stat(path.posix.join(p, name));
          yield { name, isFile: c.isFile, isDirectory: c.isDirectory, isSymbolicLink: c.isSymbolicLink };
        }
      })();
    },
  });
  assert.ok(opened.every((p) => p === "/syn/repo" || p.startsWith("/syn/repo/")), opened.join(", "));
  assert.ok(!opened.includes("/syn/repo/target") && !opened.includes("/syn/repo/.git") && !opened.includes("/syn/repo/node_modules/dep"), opened.join(", "));
  assert.deepEqual(scan.findings.map((f: CacheFinding) => [f.label, f.kind, f.bytes, f.files, f.git_root]), [
    ["repo/.next", ".next", 42, 2, "/syn/repo"],
    ["repo/pkg/__pycache__", "__pycache__", 5, 1, "/syn/repo"],
  ]);
  assert.equal(scan.partial, false);
});

test("scanCaches on a case-insensitive file system (win32 and darwin path keys): spellings that differ only in case are one root", async () => {
  // A synthetic win32 tree in memory, looked up without regard to case as NTFS does.
  const tree: Record<string, { dir?: string[]; size?: number }> = {
    "c:\\code\\repo-a": { dir: [".git", ".next", "src"] },
    "c:\\code\\repo-a\\.git": { dir: [] },
    "c:\\code\\repo-a\\.next": { dir: ["a.bin"] },
    "c:\\code\\repo-a\\.next\\a.bin": { size: 64 },
    "c:\\code\\repo-a\\src": { dir: ["dist"] },
    "c:\\code\\repo-a\\src\\dist": { dir: ["b.js"] },
    "c:\\code\\repo-a\\src\\dist\\b.js": { size: 8 },
  };
  const node = (p: string) => tree[p.toLowerCase()];
  const stat = (p: string): ScanStat => {
    const n = node(p);
    if (!n) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    return { isFile: () => n.size !== undefined, isDirectory: () => !!n.dir, isSymbolicLink: () => false, size: n.size ?? 0 };
  };
  const opened: string[] = [];
  const io = {
    pathApi: path.win32,
    lstat: async (p: string) => stat(p),
    opendir: async (p: string) => {
      opened.push(p);
      const n = node(p);
      if (!n?.dir) throw Object.assign(new Error(`ENOTDIR ${p}`), { code: "ENOTDIR" });
      return (async function* (): AsyncGenerator<ScanDirent> {
        for (const name of n.dir!) {
          const c = stat(path.win32.join(p, name));
          yield { name, isFile: c.isFile, isDirectory: c.isDirectory, isSymbolicLink: c.isSymbolicLink };
        }
      })();
    },
  };
  const roots = ["C:\\code\\repo-a", "c:\\code\\repo-a", "C:\\CODE\\REPO-A\\src", "C:\\code\\repo-a\\"];
  const win = platformAdapter({ platform: "win32", env: {}, homedir: () => "C:\\Users\\u", tmpdir: () => "C:\\Users\\u\\AppData\\Local\\Temp", realpath: (p: string) => p });
  const scan = await scanCaches(roots, { ...io, pathKey: win.pathKey });
  assert.equal(scan.scanned_roots, 1, "one folder, scanned once");
  assert.equal(scan.total_bytes, 72, "each cache counted once");
  assert.deepEqual(scan.findings.map((f) => [f.root, f.kind, f.bytes]), [["C:\\code\\repo-a", ".next", 64], ["C:\\code\\repo-a", "dist", 8]], "the first spelling is the one printed");
  assert.equal(opened.filter((p) => p.toLowerCase() === "c:\\code\\repo-a").length, 1, opened.join(", "));
  // Without a key (the old comparison) the spellings were separate roots and every cache was counted twice or more.
  const raw = await scanCaches(roots, io);
  assert.ok(raw.scanned_roots > 1 && raw.total_bytes > 72, `${raw.scanned_roots} roots, ${raw.total_bytes} bytes`);
});

/**
 * A synthetic posix tree in memory, looked up without regard to case as APFS does by default: a home folder kept as a
 * git repository (dotfiles), an application folder under Documents whose dist folder is application data, not a build
 * cache, and one repository with a .next cache. Every name and size is SYNTHETIC.
 */
function homeTree() {
  const tree: Record<string, { dir?: string[]; size?: number }> = {
    "/": { dir: ["users"] },
    "/users": { dir: ["syn"] },
    "/users/syn": { dir: [".git", "documents", "code"] },
    "/users/syn/.git": { dir: [] },
    "/users/syn/documents": { dir: ["app"] },
    "/users/syn/documents/app": { dir: ["dist"] },
    "/users/syn/documents/app/dist": { dir: ["state.bin"] },
    "/users/syn/documents/app/dist/state.bin": { size: 1000 },
    "/users/syn/code": { dir: ["repo-a"] },
    "/users/syn/code/repo-a": { dir: [".git", ".next"] },
    "/users/syn/code/repo-a/.git": { dir: [] },
    "/users/syn/code/repo-a/.next": { dir: ["a.bin"] },
    "/users/syn/code/repo-a/.next/a.bin": { size: 64 },
  };
  const node = (p: string) => tree[p.toLowerCase()];
  const stat = (p: string): ScanStat => {
    const n = node(p);
    if (!n) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    return { isFile: () => n.size !== undefined, isDirectory: () => !!n.dir, isSymbolicLink: () => false, size: n.size ?? 0 };
  };
  const opened: string[] = [];
  const io = {
    lstat: async (p: string) => stat(p),
    opendir: async (p: string) => {
      opened.push(p);
      const n = node(p);
      if (!n?.dir) throw Object.assign(new Error(`ENOTDIR ${p}`), { code: "ENOTDIR" });
      return (async function* (): AsyncGenerator<ScanDirent> {
        for (const name of n.dir!) {
          const c = stat(path.posix.join(p, name));
          yield { name, isFile: c.isFile, isDirectory: c.isDirectory, isSymbolicLink: c.isSymbolicLink };
        }
      })();
    },
  };
  return { io, opened };
}
const SYN_HOME = "/Users/syn";
const fakeMac = (over: Partial<PlatformDeps> = {}): PlatformDeps => ({ ...fakeLinux(over), platform: "darwin", homedir: () => SYN_HOME, tmpdir: () => "/private/var/folders/syn/T", ...over });

test("scanCaches never scans the home folder, a folder above it, or a file system root; a repository inside home keeps its own root", async () => {
  const mac = platformAdapter(fakeMac());
  const { io, opened } = homeTree();
  const roots = [SYN_HOME, "/Users/syn/code/repo-a", "/Users", "/", "/users/SYN/"];
  const scan = await scanCaches(roots, { ...io, pathApi: path.posix, pathKey: mac.pathKey, home: SYN_HOME });
  assert.equal(scan.scanned_roots, 1, "only the repository");
  assert.equal(scan.total_bytes, 64);
  assert.deepEqual(scan.findings.map((f) => [f.root, f.kind, f.bytes]), [["/Users/syn/code/repo-a", ".next", 64]]);
  assert.ok(opened.every((p) => p.startsWith("/Users/syn/code/repo-a")), opened.join(", "));
  // Without the home folder the old result: home is the outermost root, it swallows the repository, and an application's
  // dist folder under Documents is counted as a build cache.
  const old = homeTree();
  const swallowed = await scanCaches([SYN_HOME, "/Users/syn/code/repo-a"], { ...old.io, pathApi: path.posix, pathKey: mac.pathKey });
  assert.equal(swallowed.scanned_roots, 1);
  assert.deepEqual(swallowed.findings.map((f) => [f.root, f.label]).sort(), [[SYN_HOME, "syn/code/repo-a/.next"], [SYN_HOME, "syn/documents/app/dist"]].sort());
  // A file system root is never a root, home or not.
  const bare = homeTree();
  const none = await scanCaches(["/"], { ...bare.io, pathApi: path.posix });
  assert.equal(none.scanned_roots, 0);
  assert.deepEqual(bare.opened, []);
  const win = platformAdapter({ platform: "win32", env: {}, homedir: () => "C:\\Users\\syn", tmpdir: () => "C:\\Users\\syn\\AppData\\Local\\Temp", realpath: (p: string) => p });
  const drives = await scanCaches(["C:\\", "c:\\users\\SYN", "C:\\Users"], { pathApi: path.win32, pathKey: win.pathKey, home: win.homeDir(), opendir: async (p) => assert.fail(`opened ${p}`) });
  assert.equal(drives.scanned_roots, 0, "C:\\, the home folder in another case and the folder above it are all dropped");
});

test("resourcesSnapshot on a case-insensitive Mac: case-only spellings of one repository are one root, and the home folder is not scanned", async () => {
  const { db } = tmpDb();
  seedSession(db, { session_id: "s-case-1", cwd: "/Users/syn/code/repo-a", repo_root: "/Users/syn/code/repo-a", last_active_at: NOW - HOUR });
  seedSession(db, { session_id: "s-case-2", cwd: "/users/syn/Code/Repo-A", repo_root: "/users/syn/Code/Repo-A", last_active_at: NOW - 2 * HOUR });
  seedSession(db, { session_id: "s-case-3", cwd: "/USERS/SYN/CODE/REPO-A/", repo_root: "/USERS/SYN/CODE/REPO-A/", last_active_at: NOW - 3 * HOUR });
  seedSession(db, { session_id: "s-home", cwd: "/Users/syn/Documents", repo_root: SYN_HOME, last_active_at: NOW - 4 * HOUR });
  const { io, opened } = homeTree();
  const snap = await resourcesSnapshot(db, NOW, platformAdapter(fakeMac()), io);
  assert.equal(snap.disk?.low, true);
  assert.equal(snap.caches?.scanned_roots, 1, "one repository, scanned once");
  assert.equal(snap.caches?.total_bytes, 64, "its cache counted once, and nothing from Documents");
  assert.deepEqual(snap.caches?.findings.map((f) => [f.root, f.kind]), [["/Users/syn/code/repo-a", ".next"]], "the most recent spelling is the one printed");
  assert.equal(opened.filter((p) => p.toLowerCase() === "/users/syn/code/repo-a").length, 1, opened.join(", "));
  assert.ok(!opened.some((p) => p.toLowerCase() === "/users/syn" || p.toLowerCase().startsWith("/users/syn/documents")), opened.join(", "));
  db.close();
});

test("resourcesSnapshot scans caches only when the disk is low, over repositories used in the last 30 days", async () => {
  const { db } = tmpDb();
  const { repo } = syntheticRepo();
  const { repo: stale } = syntheticRepo();
  seedSession(db, { cwd: repo, repo_root: repo, last_active_at: NOW - HOUR });
  seedSession(db, { cwd: stale, repo_root: stale, started_at: NOW - CACHE_ROOT_ACTIVE_MS - HOUR, last_active_at: NOW - CACHE_ROOT_ACTIVE_MS - HOUR });

  const roomy = await resourcesSnapshot(db, NOW, platformAdapter(fakeLinux(ROOMY)), { opendir: async () => assert.fail("no scan while the disk has room") });
  assert.equal(roomy.version, 1);
  assert.equal(roomy.at, NOW);
  assert.equal(roomy.disk?.low, false);
  assert.equal(roomy.caches, null);

  const low = await resourcesSnapshot(db, NOW, platformAdapter(fakeLinux()));
  assert.equal(low.disk?.low, true);
  assert.equal(low.disk?.root, "/synthetic/home", "the disk that holds the home folder");
  assert.equal(low.caches?.scanned_roots, 1, "the stale repository is not scanned");
  assert.equal(low.caches?.total_bytes, 5 * MiB);
  assert.ok(low.caches?.findings.every((f) => f.root === repo));

  const broken = await resourcesSnapshot(db, NOW, platformAdapter(fakeLinux({ statfs: () => { throw new Error("synthetic statfs failure"); } })));
  assert.equal(broken.disk, null);
  assert.equal(broken.caches, null);
});

test("writeResourcesSnapshot and latestResourcesSnapshot: one 'resources' row, newest wins, age limit, bad JSON, findings capped", () => {
  const { db } = tmpDb();
  const snap = (at: number, findings = 0): ResourcesSnapshot => ({
    version: 1, at, disk: { root: "/", total_bytes: 100, free_bytes: 1, free_pct: 1, low: true },
    caches: { total_bytes: findings, partial: false, scanned_roots: 1, entries: findings, unreadable: 0, elapsed_ms: 1,
      findings: Array.from({ length: findings }, (_, i) => ({ label: `repo/f${i}/dist`, path: `/syn/repo/f${i}/dist`, root: "/syn/repo", kind: "dist" as const, bytes: 1, files: 1, in_git_worktree: false, git_root: null })) },
    temp_burn: [{ label: "temp/verifier", model: "claude-opus-5-5", tier: "frontier", usd_24h: 6, sessions: 1 }],
  });
  assert.equal(latestResourcesSnapshot(db), null);
  const id = writeResourcesSnapshot(db, snap(NOW - HOUR));
  assert.match(id, /^au_[0-9a-f]{16}$/);
  const row = db.prepare("SELECT window_key, from_ts, to_ts, created_at FROM audit_snapshots WHERE snapshot_id = ?").get(id);
  assert.deepEqual({ ...row }, { window_key: "resources", from_ts: NOW - HOUR - TEMP_BURN_WINDOW_MS, to_ts: NOW - HOUR, created_at: NOW - HOUR });
  writeResourcesSnapshot(db, snap(NOW, SNAPSHOT_MAX_FINDINGS + 5));
  const latest = latestResourcesSnapshot(db, undefined, NOW)!;
  assert.equal(latest.at, NOW);
  assert.equal(latest.caches?.findings.length, SNAPSHOT_MAX_FINDINGS);
  assert.equal(latest.caches?.omitted_findings, 5);
  assert.equal(latest.caches?.omitted_bytes, 5);
  assert.equal(latest.caches?.total_bytes, SNAPSHOT_MAX_FINDINGS + 5, "the total still counts every finding");
  assert.deepEqual(latest.temp_burn, snap(NOW).temp_burn);
  assert.equal(latestResourcesSnapshot(db, HOUR, NOW + 2 * HOUR), null, "older than maxAgeMs");
  assert.equal(latestResourcesSnapshot(db, 3 * HOUR, NOW + 2 * HOUR)?.at, NOW);
  db.prepare("INSERT INTO audit_snapshots (snapshot_id, window_key, from_ts, to_ts, summary_json, created_at) VALUES ('au_0000000000000bad', 'resources', 0, 0, 'not json', ?)").run(NOW + 1);
  assert.equal(latestResourcesSnapshot(db, undefined, NOW + 1), null, "an unreadable newest row gives null, not a throw");
});

test("latestResourcesSnapshot on a v13 ledger without audit_snapshots, opened read-only, returns null", () => {
  const { db, home } = tmpDb();
  db.exec("DROP TABLE audit_snapshots; UPDATE meta SET value = '13' WHERE key = 'schema_version';");
  db.close();
  const file = path.join(home, "align.db");
  const ro = openDbReadOnly(file)!;
  try {
    assert.equal(latestResourcesSnapshot(ro), null);
    assert.equal(latestResourcesSnapshot(ro, 1000, NOW), null);
  } finally {
    ro.close();
  }
  // A database file with no tables at all is tolerated too.
  const bare = new DatabaseSync(":memory:");
  assert.equal(latestResourcesSnapshot(bare), null);
  bare.close();
});

async function rowsWithin(db: Db, ms: number, want: (n: number) => boolean): Promise<{ summary_json: string }[]> {
  const until = Date.now() + ms;
  for (;;) {
    const rows = db.prepare("SELECT summary_json FROM audit_snapshots WHERE window_key = 'resources' ORDER BY created_at").all() as { summary_json: string }[];
    if (want(rows.length) || Date.now() > until) return rows;
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("align-d with workers writes a resources snapshot from the fake low-disk platform within 2 s", async () => {
  const home = path.join(tmpHome(), ".align");
  const { repo } = syntheticRepo();
  const seed = openDb(path.join(home, "align.db"));
  seedSession(seed, { cwd: repo, repo_root: repo, started_at: Date.now(), last_active_at: Date.now() });
  seed.close();
  const empty = tmpHome();
  const d = await startDaemon({ missionControlOn: () => true,
    home, port: 0, workers: true, resourcesMs: 50, platform: fakeLinux(),
    roots: { claudeDir: path.join(empty, "claude"), codexHome: path.join(empty, "codex"), geminiDir: path.join(empty, "gemini") },
  });
  try {
    const rows = await rowsWithin(d.ctx.db, 2_000, (n) => n >= 1);
    assert.ok(rows.length >= 1, "a resources snapshot within 2 s");
    const s = JSON.parse(rows[0].summary_json) as ResourcesSnapshot;
    assert.equal(s.version, 1);
    assert.equal(s.disk?.low, true);
    assert.equal(s.disk?.free_pct, 1);
    assert.equal(s.caches?.total_bytes, 5 * MiB, "the low disk triggered a scan of the recently used repository");
    assert.deepEqual(s.temp_burn, []);
  } finally {
    await d.close();
  }
});

test("a failing resources run logs one stderr line per run, writes nothing, and align-d keeps serving", async () => {
  const home = path.join(tmpHome(), ".align");
  const empty = tmpHome();
  // Each run reads the disk once (one statfs call), so counting the calls made after the table is dropped counts runs.
  let counting = false;
  let runs = 0;
  const d = await startDaemon({ missionControlOn: () => true,
    home, port: 0, workers: true, resourcesMs: 50,
    platform: fakeLinux({ statfs: (p: string) => (counting && runs++, ROOMY.statfs()) }),
    roots: { claudeDir: path.join(empty, "claude"), codexHome: path.join(empty, "codex"), geminiDir: path.join(empty, "gemini") },
  });
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (String(chunk).includes("resources check failed")) {
      lines.push(String(chunk));
      return true;
    }
    return (write as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  let closed = false;
  try {
    d.ctx.db.exec("DROP TABLE audit_snapshots");
    counting = true;
    const until = Date.now() + 2_000;
    while (lines.length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    assert.ok(lines.length >= 3, "the job runs again after a failure");
    for (const l of lines) assert.match(l, /^align-d: resources check failed: [^\n]*audit_snapshots[^\n]*\n$/);
    const health = await request(d.port, "GET", "/health");
    assert.equal(health.status, 200);
    await d.close();
    closed = true;
    await new Promise((r) => setImmediate(r));
    // A run cut short by close writes nothing and logs nothing, so at most one counted run has no line.
    assert.ok(lines.length === runs || lines.length === runs - 1, `${lines.length} lines for ${runs} runs`);
  } finally {
    process.stderr.write = write;
    if (!closed) await d.close();
  }
});

test("align-d reads model tiers from <home>/prices.json: a $tiers entry makes a temp folder's spend frontier burn, and a change is picked up", async (t) => {
  const { setTierOverridesForTests } = await import("../../src/supervision/spend/tiers.ts");
  t.after(() => setTierOverridesForTests(null));
  const home = path.join(tmpHome(), ".align");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const prices = path.join(home, "prices.json");
  // gemini-4-neon has no built-in tier; the operator marks it frontier. The bad entry is reported and ignored.
  // A third entry an agent could write: escape sequences and a bidi override in the name. The log line names it without them.
  fs.writeFileSync(prices, JSON.stringify({ "$tiers": { "gemini-4-neon": "frontier", "gemini-4-bad": "huge", "\u001b[2Jsynthetic-\u202ebad": "huge" } }));
  const seed = openDb(path.join(home, "align.db"));
  const s = tempSession(seed, "/tmp/verifier-a1b2c3d4");
  spend(seed, { session_id: s, model: "gemini-4-neon", micros: 6_000_000, ts: Date.now() - 60_000 });
  seed.close();
  const empty = tmpHome();
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (String(chunk).includes(prices)) {
      lines.push(String(chunk));
      return true;
    }
    return (write as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  let d: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    d = await startDaemon({ missionControlOn: () => true,
      home, port: 0, workers: true, resourcesMs: 50, pricesMs: 50, platform: fakeLinux(ROOMY),
      roots: { claudeDir: path.join(empty, "claude"), codexHome: path.join(empty, "codex"), geminiDir: path.join(empty, "gemini") },
    });
    const burnOf = (r: { summary_json: string }) => (JSON.parse(r.summary_json) as ResourcesSnapshot).temp_burn;
    const first = await rowsWithin(d.ctx.db, 2_000, (n) => n >= 1);
    assert.ok(first.length >= 1, "a resources snapshot within 2 s");
    assert.deepEqual(burnOf(first[0]), [{ label: "temp/verifier", model: "gemini-4-neon", tier: "frontier", usd_24h: 6, sessions: 1 }]);
    assert.deepEqual(lines, [
      `align-d: ${prices}: $tiers.gemini-4-bad: tier must be "frontier", "standard" or "fast" (ignored)\n`,
      `align-d: ${prices}: $tiers.[2Jsynthetic-bad: tier must be "frontier", "standard" or "fast" (ignored)\n`,
    ], "one line for each bad entry, control characters removed");
    // The operator takes the entry out; the prices job (every 50 ms here) reloads the tiers with the prices.
    fs.writeFileSync(prices, JSON.stringify({ "$tiers": {} }));
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(prices, later, later);
    const until = Date.now() + 2_000;
    let rows = first;
    while (Date.now() < until) {
      rows = await rowsWithin(d.ctx.db, 100, () => false);
      if (burnOf(rows[rows.length - 1]).length === 0) break;
    }
    assert.deepEqual(burnOf(rows[rows.length - 1]), [], "without the entry the model has no tier, so it is not frontier burn");
  } finally {
    process.stderr.write = write;
    await d?.close();
  }
});

test("align-d without workers writes no resources snapshot", async () => {
  const home = path.join(tmpHome(), ".align");
  const d = await startDaemon({ home, port: 0, workers: false, resourcesMs: 50, platform: fakeLinux() });
  try {
    const rows = await rowsWithin(d.ctx.db, 400, () => false);
    assert.equal(rows.length, 0);
  } finally {
    await d.close();
  }
});

test("defaultRoots moved to transcripts.ts and is still exported from daemon.ts", () => {
  assert.equal(daemonDefaultRoots, defaultRoots);
  assert.deepEqual(defaultRoots({ HOME: "/synthetic/home" }), { claudeDir: "/synthetic/home/.claude", codexHome: "/synthetic/home/.codex", geminiDir: "/synthetic/home/.gemini" });
  assert.deepEqual(defaultRoots({ HOME: "/synthetic/home", CLAUDE_CONFIG_DIR: "/synthetic/cc", CODEX_HOME: "/synthetic/cx" }),
    { claudeDir: "/synthetic/cc", codexHome: "/synthetic/cx", geminiDir: "/synthetic/home/.gemini" });
});

test("transcriptPatterns: the tailer's globs by default; audit adds archived and compressed Codex rollouts", () => {
  const home = tmpHome();
  const roots = { claudeDir: path.join(home, ".claude"), codexHome: path.join(home, ".codex"), geminiDir: path.join(home, ".gemini"), manifests: new Map() };
  const tail = transcriptPatterns(roots);
  assert.deepEqual(tail, [
    [path.join(home, ".claude/projects/*/*.jsonl"), "claude"],
    [path.join(home, ".claude/projects/*/*/subagents/**/agent-*.jsonl"), "claude"],
    [path.join(home, ".codex/sessions/**/rollout-*.jsonl"), "codex"],
    ...["antigravity", "antigravity-cli", "antigravity-ide"].map((app) => [path.join(home, ".gemini", app, "brain/*/.system_generated/logs/transcript.jsonl"), "antigravity"]),
    [path.join(home, ".gemini/antigravity/brain/*/transcript.jsonl"), "antigravity"],
    [path.join(home, ".gemini/antigravity/*/transcript.jsonl"), "antigravity"],
    [path.join(home, ".gemini/tmp/*/chats/*.jsonl"), "gemini-cli"],
    [path.join(home, ".gemini/tmp/*/chats/*/*.jsonl"), "gemini-cli"],
    [path.join(home, ".cursor/projects/*/agent-transcripts/*.jsonl"), "cursor"],
  ]);
  const audit = transcriptPatterns(roots, { audit: true });
  assert.equal(audit.length, tail.length + 3);
  const files = ["sessions/2026/11/20/rollout-a.jsonl", "sessions/2026/11/19/rollout-b.jsonl.zst", "archived_sessions/rollout-c.jsonl", "archived_sessions/2026/11/01/rollout-d.jsonl.zst"];
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(roots.codexHome, f)), { recursive: true });
    fs.writeFileSync(path.join(roots.codexHome, f), "");
  }
  const found = (pats: [string, string][]) => pats.flatMap(([g, parser]) => fs.globSync(g).map((f) => `${parser}:${path.relative(roots.codexHome, f)}`)).sort();
  assert.deepEqual(found(tail), ["codex:sessions/2026/11/20/rollout-a.jsonl"]);
  assert.deepEqual(found(audit), files.map((f) => `codex:${f}`).sort());
});

test("initParserState: a compressed file starts from the state of the file it was compressed from", () => {
  const f = "/synthetic/.codex/sessions/2026/11/20/rollout-a.jsonl";
  assert.deepEqual(initParserState(`${f}.zst`, "codex"), initParserState(f, "codex"));
  assert.equal(initParserState(`${f}.zst`, "codex").p.group, `codex:${f}`);
  assert.equal(initParserState("/synthetic/.claude/projects/p/ses-1.jsonl.zst", "claude").p.session_id, "ses-1");
  assert.deepEqual(initParserState("/synthetic/x.jsonl", "manifest:synthetic"), { p: {}, pending: {} });
});

async function collect(it: AsyncIterable<TranscriptLine>): Promise<TranscriptLine[]> {
  const out: TranscriptLine[] = [];
  for await (const l of it) out.push(l);
  return out;
}

test("openTranscriptLines: complete lines with end offsets, resume from an offset, trailing partial line left for later", async () => {
  const file = path.join(tmpHome(), "t.jsonl");
  fs.writeFileSync(file, '{"a":1}\n\n{"b":2}\n{"partial"');
  // The empty line is skipped but its byte still counts toward the next end offset.
  assert.deepEqual(await collect(openTranscriptLines(file)), [{ line: '{"a":1}', end: 8 }, { line: '{"b":2}', end: 17 }]);
  assert.deepEqual(await collect(openTranscriptLines(file, 8)), [{ line: '{"b":2}', end: 17 }]);
  assert.deepEqual(await collect(openTranscriptLines(file, 17)), []);
  fs.appendFileSync(file, "}\n");
  assert.deepEqual(await collect(openTranscriptLines(file, 17)), [{ line: '{"partial"}', end: 29 }], "the line is read once it is complete");
});

test("openTranscriptLines keeps the tailer's 512 KiB line bound: a longer line is one oversize gap and reading continues", async () => {
  const file = path.join(tmpHome(), "big.jsonl");
  const fits = "x".repeat(TRANSCRIPT_LINE_MAX_BYTES - 1);
  const over = "y".repeat(TRANSCRIPT_LINE_MAX_BYTES);
  fs.writeFileSync(file, `${fits}\n${over}\n{"after":true}\n`);
  const lines = await collect(openTranscriptLines(file));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].line.length, TRANSCRIPT_LINE_MAX_BYTES - 1);
  assert.equal(lines[0].end, TRANSCRIPT_LINE_MAX_BYTES);
  assert.deepEqual(lines[1], { line: "", end: 2 * TRANSCRIPT_LINE_MAX_BYTES + 1, oversize: true });
  assert.deepEqual(lines[2], { line: '{"after":true}', end: 2 * TRANSCRIPT_LINE_MAX_BYTES + 16 });
});

test("openTranscriptLines reads .zst transcripts when zstd is available, and refuses them when it is not", async (t) => {
  assert.equal(zstdAvailable(), typeof zlib.zstdDecompressSync === "function");
  assert.equal(zstdAvailable({}), false);
  const dir = tmpHome();
  const file = path.join(dir, "rollout-a.jsonl.zst");
  if (!zstdAvailable()) {
    fs.writeFileSync(file, "synthetic");
    await assert.rejects(collect(openTranscriptLines(file)), /zstd support/);
    t.skip("this Node build has no zstd");
    return;
  }
  const text = `{"n":1}\n${"z".repeat(TRANSCRIPT_LINE_MAX_BYTES)}\n{"n":2}\n{"n":3}`;
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text)));
  const want: TranscriptLine[] = [
    { line: '{"n":1}', end: 8 },
    { line: "", end: 8 + TRANSCRIPT_LINE_MAX_BYTES + 1, oversize: true },
    { line: '{"n":2}', end: 16 + TRANSCRIPT_LINE_MAX_BYTES + 1 },
    { line: '{"n":3}', end: text.length },
  ];
  assert.deepEqual(await collect(openTranscriptLines(file)), want, "a finished file's last line counts without a newline");
  assert.deepEqual(await collect(openTranscriptLines(file, want[1].end)), want.slice(2), "offsets count decompressed bytes");
  assert.deepEqual(await collect(openTranscriptLines(file, 0, { zlib: { zstdDecompressSync: zlib.zstdDecompressSync } })), want, "one-call decompress when no stream exists");
  await assert.rejects(collect(openTranscriptLines(file, 0, { zlib: {} })), /zstd support/);
  // Stopping early closes the file and the stream.
  for await (const l of openTranscriptLines(file)) {
    assert.equal(l.line, '{"n":1}');
    break;
  }
});

test("openTranscriptLines refuses a symlinked transcript", { skip: process.platform === "win32" ? "no O_NOFOLLOW on win32" : false }, async () => {
  const dir = tmpHome();
  fs.writeFileSync(path.join(dir, "real.jsonl"), '{"a":1}\n');
  fs.symlinkSync(path.join(dir, "real.jsonl"), path.join(dir, "link.jsonl"));
  await assert.rejects(collect(openTranscriptLines(path.join(dir, "link.jsonl"))), (e: NodeJS.ErrnoException) => e.code === "ELOOP" || e.code === "EMLINK");
});
