// OS adapter (temp roots, disk status, path keys) for darwin, linux and win32, all through fakes: no test here calls a
// real statfs or reads the real temp folder. Also the shared thresholds. All repos, users, missions, people and
// payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { platformAdapter, type PlatformDeps, type StatfsLike } from "../../src/supervision/platform/os.ts";
import { BLOAT_TOKENS, DISK_LOW_BYTES, DISK_LOW_PCT } from "../../src/supervision/engine/mc-thresholds.ts";
import { COMPACT_RECOMMENDED_TOKENS } from "../../src/supervision/engine/brief.ts";
import { focusKey, safeLabel, tempGroup } from "../../src/supervision/engine/attribution.ts";

const noStatfs = (): StatfsLike => {
  throw new Error("a test called statfs without a fake");
};

const darwin = (over: PlatformDeps = {}) => platformAdapter({
  platform: "darwin",
  homedir: () => "/Users/sampleuser",
  tmpdir: () => "/var/folders/ab/cd/T",
  realpath: (p) => (p === "/var/folders/ab/cd/T" ? "/private/var/folders/ab/cd/T" : p),
  env: {},
  statfs: noStatfs,
  ...over,
});
const linux = (over: PlatformDeps = {}) => platformAdapter({
  platform: "linux",
  homedir: () => "/home/sampleuser",
  tmpdir: () => "/tmp",
  realpath: (p) => p,
  env: { TMPDIR: "/scratch/tmp-sampleuser" },
  statfs: noStatfs,
  ...over,
});
const win32 = (over: PlatformDeps = {}) => platformAdapter({
  platform: "win32",
  homedir: () => "C:\\Users\\u",
  tmpdir: () => "C:\\Users\\u\\AppData\\Local\\Temp",
  realpath: (p) => p,
  env: { TEMP: "C:\\Users\\u\\AppData\\Local\\Temp", TMP: "C:\\Users\\u\\AppData\\Local\\Temp", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", SystemRoot: "C:\\Windows" },
  statfs: noStatfs,
  ...over,
});

test("darwin: tmpdir and its realpath are temp roots, matched by whole folder names and without regard to case", () => {
  const a = darwin();
  assert.equal(a.os, "darwin");
  assert.equal(a.pathApi, path.posix);
  assert.equal(a.tempRootOf("/private/var/folders/ab/cd/T/run-x1y2z3"), "/private/var/folders/ab/cd/T");
  assert.equal(a.tempRootOf("/var/folders/ab/cd/T/run-x1y2z3"), "/var/folders/ab/cd/T");
  assert.equal(a.tempRootOf("/private/tmpfoo"), null);
  assert.equal(a.tempRootOf("/tmp"), "/tmp");
  assert.equal(a.tempRootOf("/tmp/"), "/tmp");
  assert.equal(a.tempRootOf("/private/tmp/align-run/x"), "/private/tmp");
  assert.equal(a.tempRootOf("/var/folders/zz/yy/T/other-user"), "/var/folders", "any user's folder under /var/folders");
  assert.equal(a.tempRootOf("/private/var/tmp/x"), "/private/var/tmp");
  // Case is folded on darwin (the default file system ignores it).
  assert.equal(a.tempRootOf("/PRIVATE/Var/Folders/ab/cd/T/x"), "/private/var/folders/ab/cd/T");
  assert.equal(a.tempRootOf("/TMP/x"), "/tmp");
  assert.equal(a.pathKey("/Users/SampleUser/Repo/"), "/users/sampleuser/repo");
  // Not temp: home folders, relative paths, a path that only passes through /tmp, nothing at all.
  assert.equal(a.tempRootOf("/Users/sampleuser/tmp/a"), null);
  assert.equal(a.tempRootOf("tmp/a"), null);
  assert.equal(a.tempRootOf("/tmp/../Users/sampleuser/x"), null);
  assert.equal(a.tempRootOf(""), null);
  assert.equal(a.tempRootOf(null), null);
  assert.equal(a.tempRootOf(undefined), null);
  const roots = a.tempRoots();
  assert.ok(roots.includes("/private/var/folders/ab/cd/T") && roots.includes("/var/folders/ab/cd/T") && roots.includes("/tmp"));
  assert.equal(new Set(roots.map((r) => r.toLowerCase())).size, roots.length, "no duplicates");
  for (let i = 1; i < roots.length; i++) assert.ok(roots[i - 1].length >= roots[i].length, "longest first");
});

test("linux: /tmp, /var/tmp, /dev/shm, $TMPDIR and WSL Windows temp folders count; case matters", () => {
  const a = linux();
  assert.equal(a.os, "linux");
  assert.equal(a.tempRootOf("/tmp/a"), "/tmp");
  assert.equal(a.tempRootOf("/tmpx/a"), null);
  assert.equal(a.tempRootOf("/var/tmp/a"), "/var/tmp");
  assert.equal(a.tempRootOf("/home/u/tmp/a"), null);
  assert.equal(a.tempRootOf("/dev/shm/x"), "/dev/shm");
  assert.equal(a.tempRootOf("/scratch/tmp-sampleuser/job"), "/scratch/tmp-sampleuser");
  assert.equal(a.tempRootOf("/TMP/a"), null, "linux paths are case sensitive");
  assert.equal(a.pathKey("/Home/SampleUser/"), "/Home/SampleUser");
  assert.equal(a.tempRootOf("/mnt/c/Users/sampleuser/AppData/Local/Temp/run-1"), "/mnt/c/Users/sampleuser/AppData/Local/Temp");
  assert.equal(a.tempRootOf("/mnt/d/users/other/appdata/local/temp"), "/mnt/d/users/other/appdata/local/temp");
  assert.equal(a.tempRootOf("/mnt/c/Users/sampleuser/AppData/Local/Temporary/x"), null);
  assert.equal(a.tempRootOf("/mnt/c/Users/sampleuser/Documents/x"), null);
  // Any platform other than darwin and win32 behaves as linux.
  assert.equal(platformAdapter({ platform: "freebsd", tmpdir: () => "/tmp", env: {}, statfs: noStatfs }).os, "linux");
  // A temp root that is the whole disk would make every path temporary, so it is ignored.
  assert.equal(linux({ env: { TMPDIR: "/" } }).tempRootOf("/home/u/x"), null);
});

test("win32: both separators, case and drive letter folded, and the AppData\\Local\\Temp folder rule", () => {
  const a = win32();
  assert.equal(a.os, "win32");
  assert.equal(a.pathApi, path.win32);
  assert.equal(a.tempRootOf("c:\\users\\U\\appdata\\local\\temp\\X"), "C:\\Users\\u\\AppData\\Local\\Temp");
  assert.equal(a.tempRootOf("C:/Users/u/AppData/Local/Temp/x"), "C:\\Users\\u\\AppData\\Local\\Temp");
  assert.equal(a.tempRootOf("C:\\Users\\u\\AppData\\Local\\Temporary\\x"), null);
  assert.equal(a.tempRootOf("D:\\Users\\v\\AppData\\Local\\Temp\\y"), "D:\\Users\\v\\AppData\\Local\\Temp", "folder rule, any drive and user");
  assert.equal(a.tempRootOf("e:/work/appdata/local/temp"), "e:\\work\\appdata\\local\\temp");
  assert.equal(a.tempRootOf("C:\\Windows\\Temp\\z"), "C:\\Windows\\Temp");
  assert.equal(a.tempRootOf("C:\\Users\\u\\Documents\\temp\\x"), null);
  assert.equal(a.tempRootOf("relative\\AppData\\Local\\Temp\\x"), null);
  assert.equal(a.pathKey("C:/Users/U/Repo/"), "c:\\users\\u\\repo");
  assert.equal(a.pathKey("C:\\"), "c:\\");
  assert.equal(a.diskRoot("C:\\Users\\u"), "C:\\");
  assert.equal(a.diskRoot("D:/work/sampleuser"), "D:\\");
  assert.equal(a.diskRoot(), "C:\\", "defaults to the home folder");
  // Windows variable names ignore case.
  const lower = win32({ tmpdir: () => "C:\\Temp\\x", env: { systemroot: "C:\\Windows", localappdata: "C:\\Users\\u\\AppData\\Local" } });
  assert.equal(lower.tempRootOf("C:\\Windows\\Temp\\z"), "C:\\Windows\\Temp");
  assert.equal(lower.tempRootOf("C:\\Users\\u\\AppData\\Local\\Temp\\z"), "C:\\Users\\u\\AppData\\Local\\Temp");
});

test("diskStatus: low below 15% free or below 40 GB free, null when statfs fails", () => {
  const calls: string[] = [];
  const at = (st: StatfsLike) => linux({ statfs: (p) => (calls.push(p), st) }).diskStatus("/home/sampleuser");
  // 102.4 GB disk with 15.36 GB free: exactly 15%, but under 40 GB.
  const small = at({ bsize: 4096, blocks: 25_000_000, bavail: 3_750_000 });
  assert.deepEqual(small, { root: "/home/sampleuser", total_bytes: 102_400_000_000, free_bytes: 15_360_000_000, free_pct: 15, low: true });
  // 1.024 TB disk with 153.6 GB free: exactly 15% and over 40 GB.
  const big = at({ bsize: 4096, blocks: 250_000_000, bavail: 37_500_000 });
  assert.equal(big?.free_pct, 15);
  assert.equal(big?.low, false);
  // One block fewer is under 15%.
  assert.equal(at({ bsize: 4096, blocks: 250_000_000, bavail: 37_499_999 })?.low, true);
  assert.deepEqual(calls, ["/home/sampleuser", "/home/sampleuser", "/home/sampleuser"], "statfs is asked about the home folder itself");
  assert.equal(linux().diskStatus("/home/sampleuser"), null, "statfs throws");
  assert.equal(at({ bsize: 4096, blocks: 0, bavail: 0 }), null, "a disk with no blocks is not a reading");
  // win32 reads the drive that holds the home folder.
  const winCalls: string[] = [];
  const w = win32({ statfs: (p) => (winCalls.push(p), { bsize: 4096, blocks: 250_000_000, bavail: 100_000_000 }) }).diskStatus("D:\\Users\\v");
  assert.deepEqual(winCalls, ["D:\\"]);
  assert.equal(w?.root, "D:\\");
  assert.equal(w?.low, false);
  // darwin reads the home folder's file system too (on APFS the Data volume, which shares the container's free space).
  const macCalls: string[] = [];
  darwin({ statfs: (p) => (macCalls.push(p), { bsize: 4096, blocks: 1, bavail: 1 }) }).diskStatus();
  assert.deepEqual(macCalls, ["/Users/sampleuser"]);
});

test("diskStatus on linux with a separate /home partition reports the partition that holds home, and falls back to /", () => {
  // "/" has 30% free; /home has 3% free. The disk that holds the repositories, transcripts and ledger is /home.
  const parts = (p: string): StatfsLike => {
    if (p === "/") return { bsize: 4096, blocks: 100_000_000, bavail: 30_000_000 };
    if (p === "/home/sampleuser") return { bsize: 4096, blocks: 100_000_000, bavail: 3_000_000 };
    throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
  };
  const calls: string[] = [];
  const a = linux({ homedir: () => "/home/sampleuser", statfs: (p) => (calls.push(p), parts(p)) });
  assert.equal(a.diskRoot(), "/home/sampleuser");
  assert.deepEqual(a.diskStatus(), { root: "/home/sampleuser", total_bytes: 409_600_000_000, free_bytes: 12_288_000_000, free_pct: 3, low: true });
  assert.deepEqual(calls, ["/home/sampleuser"]);
  // A full root with room on /home is not low either way round.
  const roomyHome = linux({ statfs: (p) => (p === "/" ? { bsize: 4096, blocks: 100, bavail: 1 } : { bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });
  assert.equal(roomyHome.diskStatus("/home/sampleuser")?.low, false);
  // A home folder statfs cannot read (not created yet) is measured on "/".
  calls.length = 0;
  const missing = a.diskStatus("/home/not-created-yet");
  assert.deepEqual(calls, ["/home/not-created-yet", "/"]);
  assert.equal(missing?.root, "/");
  assert.equal(missing?.free_pct, 30);
  // A relative home is never handed to statfs.
  calls.length = 0;
  a.diskStatus("relative/home");
  assert.deepEqual(calls, ["/"]);
});

test("the adapter touches nothing until a method runs", () => {
  const touched: string[] = [];
  const a = platformAdapter({
    platform: "darwin",
    homedir: () => (touched.push("homedir"), "/Users/sampleuser"),
    tmpdir: () => (touched.push("tmpdir"), "/var/folders/ab/cd/T"),
    realpath: (p) => (touched.push("realpath"), p),
    env: {},
    statfs: (p) => (touched.push(`statfs ${p}`), { bsize: 1, blocks: 1, bavail: 1 }),
  });
  assert.deepEqual(touched, []);
  a.tempRootOf("/tmp/x");
  a.tempRootOf("/tmp/y");
  assert.deepEqual(touched, ["tmpdir", "realpath"], "temp roots are read once");
});

test("thresholds: BLOAT_TOKENS equals COMPACT_RECOMMENDED_TOKENS and the module imports nothing", () => {
  assert.equal(BLOAT_TOKENS, COMPACT_RECOMMENDED_TOKENS);
  assert.equal(DISK_LOW_PCT, 15);
  assert.equal(DISK_LOW_BYTES, 40e9);
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../src/supervision/engine/mc-thresholds.ts"), "utf8");
  assert.doesNotMatch(src, /^\s*(import|export\s+\*|export\s+\{[^}]*\}\s+from)\b/m, "mc-thresholds.ts is loaded on the hook path and must stay import-free");
});

test("tempGroup: the first folder under the temp root, generated suffix stripped, digits as N", () => {
  const p = path.posix;
  assert.equal(tempGroup("/syn/tmp/verifier-a1b2c3d4/work", "/syn/tmp", p), "temp/verifier");
  assert.equal(tempGroup("/syn/tmp/verifier-a1b2c3d4", "/syn/tmp", p), "temp/verifier");
  assert.equal(tempGroup("/syn/tmp/adv-verifier-x9y8z7/a/b", "/syn/tmp", p), "temp/adv-verifier");
  assert.equal(tempGroup("/syn/tmp/tmp.AbCdEfGhIj", "/syn/tmp", p), "temp/tmp", "mixed-case mktemp suffix");
  assert.equal(tempGroup("/syn/tmp/run-1700000000/x", "/syn/tmp", p), "temp/run", "a timestamp suffix");
  assert.equal(tempGroup("/syn/tmp/job-12/x", "/syn/tmp", p), "temp/job-N", "short digit runs become N");
  assert.equal(tempGroup("/syn/tmp/verifier/x", "/syn/tmp", p), "temp/verifier", "a plain word is kept whole");
  assert.equal(tempGroup("/syn/tmp/my-project/x", "/syn/tmp", p), "temp/my-project");
  assert.equal(tempGroup("/syn/tmp/tmpk2j3h4l5", "/syn/tmp", p), "temp/temp", "nothing but generated characters");
  assert.equal(tempGroup("/syn/tmp", "/syn/tmp", p), "temp/temp", "the root itself");
  // darwin: through the adapter, tmpdir and its realpath; /var/folders itself skips the per-user layers.
  const mac = darwin();
  for (const cwd of ["/private/var/folders/ab/cd/T/verifier-a1b2c3d4/work", "/var/folders/ab/cd/T/verifier-q7w8e9r0", "/var/folders/zz/yy/T/verifier-a9s8d7f6/x"]) {
    const root = mac.tempRootOf(cwd);
    assert.ok(root, cwd);
    assert.equal(tempGroup(cwd, root, mac.pathApi), "temp/verifier", cwd);
  }
  // win32: either separator, case-insensitive root match, drive letters.
  const win = win32();
  for (const cwd of ["C:\\Users\\u\\AppData\\Local\\Temp\\verifier-a1b2c3d4\\work", "c:/users/U/appdata/local/temp/verifier-Z9Y8X7/w", "D:\\Users\\v\\AppData\\Local\\Temp\\verifier-abc123"]) {
    const root = win.tempRootOf(cwd);
    assert.ok(root, cwd);
    assert.equal(tempGroup(cwd, root, win.pathApi), "temp/verifier", cwd);
  }
  assert.equal(tempGroup("C:\\Windows\\Temp\\job42-a1b2c3d4", "C:\\Windows\\Temp", path.win32), "temp/jobN");
});

test("focusKey: temp group, then project, then the repo's last two folders, then the nogit workstream, then other", () => {
  const a = linux({ env: { TMPDIR: "/syn/tmp" } });
  const row = (o: Partial<Parameters<typeof focusKey>[0]>) => ({ cwd: null, repo_root: null, workstream_id: null, project_name: null, ...o });
  assert.deepEqual(focusKey(row({ cwd: "/syn/tmp/verifier-a1b2c3d4/work", repo_root: "/syn/tmp/verifier-a1b2c3d4", project_name: "relay-refactor" }), a),
    { key: "temp/verifier", label: "temp/verifier", temp: true, repo_root: "/syn/tmp/verifier-a1b2c3d4" }, "temp wins over a project");
  assert.equal(focusKey(row({ repo_root: "/tmp/verifier-a1b2c3d4" }), a).key, "temp/verifier", "repo_root is checked when cwd is missing");
  assert.deepEqual(focusKey(row({ cwd: "/synthetic/code/repo-a/src", repo_root: "/synthetic/code/repo-a", workstream_id: "repo-a@main", project_name: "relay-refactor" }), a),
    { key: "relay-refactor", label: "relay-refactor", temp: false, repo_root: "/synthetic/code/repo-a" });
  assert.equal(focusKey(row({ cwd: "/synthetic/code/repo-a", repo_root: "/synthetic/code/repo-a", workstream_id: "repo-a@main" }), a).key, "code/repo-a");
  assert.equal(focusKey(row({ repo_root: "/repo-a" }), a).key, "repo-a", "a repository at the top has one folder name");
  assert.equal(focusKey(row({ cwd: "/synthetic/notes", workstream_id: "notes@nogit" }), a).key, "notes");
  assert.equal(focusKey(row({ cwd: "/synthetic/notes", workstream_id: "repo-a@main" }), a).key, "other", "only a nogit workstream names the folder");
  assert.equal(focusKey(row({}), a).key, "other");
  assert.equal(focusKey(row({ project_name: "\u0007" }), a).key, "other", "a project name of control characters only is no name");
  // win32 repositories use either separator and print with "/".
  assert.equal(focusKey(row({ repo_root: "C:\\work\\repo-a" }), win32()).key, "work/repo-a");
  assert.equal(focusKey(row({ cwd: "C:/Users/u/AppData/Local/Temp/verifier-a1b2c3d4" }), win32()).key, "temp/verifier");
  // The key is capped at 120 characters, the label at 60.
  const long = focusKey(row({ project_name: "p".repeat(300) }), a);
  assert.equal(long.key.length, 120);
  assert.equal(long.label.length, 60);
});

test("safeLabel strips control and invisible characters, scrubs secrets, and caps at 60 characters", () => {
  assert.equal(safeLabel("temp/verifier"), "temp/verifier");
  assert.equal(safeLabel("a\u0007b\nc\u202Ed\u200Be\u0000f\u009Bg"), "a b cde f g");
  const long = safeLabel("x".repeat(200));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith("..."));
  assert.equal(Array.from(safeLabel("\u{1F600}".repeat(70))).length, 60, "cut on whole characters");
  assert.doesNotMatch(safeLabel("ignore sk-ant-api03-SYNTHETICabcdefghijkl"), /sk-ant-api03/);
  assert.match(safeLabel("ignore sk-ant-api03-SYNTHETICabcdefghijkl"), /\[REDACTED\]/);
  assert.equal(safeLabel(""), "");
});
