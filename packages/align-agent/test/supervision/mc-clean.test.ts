// align clean --caches and --archive-to (PLAN PR 6 task 14): the person rules and the approval bound to the printed
// list; which cache folders go and which are kept, with the reason; which lane and mission folders are archived and
// removed and which are refused. Every repository, remote, mission, lane, session, person and file in this file is
// SYNTHETIC, made in a temporary folder by the test. git, tar and zstd run for real, only in those folders, through
// platform/exec.ts with an env from mcChildEnv and GIT_CONFIG_GLOBAL=/dev/null (no user or system git settings); the
// approval window and key are the fakes of mc-support/fixtures.ts.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveFolderRefusal, archiveStatement, cachesStatement, CACHE_KEPT, cleanCommand, type CleanDeps } from "../../src/supervision/clean-cli.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { OVERRIDE_LABELS, relaxWhat, windowsOverrideText, type ApprovalPort } from "../../src/supervision/engine/confirm.ts";
import { gitRunnerOn, worktreeFor } from "../../src/supervision/engine/lanes.ts";
import { realExec, type ExecPort } from "../../src/supervision/platform/exec.ts";
import type { ArchivePort } from "../../src/supervision/platform/archive.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const NOW = MC_T0;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const posixOnly = { skip: process.platform === "win32" ? "the real git and tar cases use POSIX paths and /dev/null" : false };

interface World {
  root: string;
  sup: string;
  home: string;
  env: NodeJS.ProcessEnv;
  exec: ExecPort;
  git(args: string[], cwd: string): Promise<string>;
  db(): Db;
}

/** A temporary world: a supervision home with a ledger, a home folder, and a git that reads no user or system settings. */
function world(t: { after(fn: () => void): void }): World {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clean-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const home = path.join(root, "home");
  fs.mkdirSync(sup, { mode: 0o700 });
  fs.mkdirSync(home);
  openDb(path.join(sup, "align.db")).close();
  // A small env, not this process's: the agent shell markers a test run may inherit would make every command an agent's.
  const env = mcChildEnv({ PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, ALIGN_HOME: sup, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const exec = realExec(env);
  const runner = gitRunnerOn(exec, () => env);
  return {
    root, sup, home, env, exec,
    async git(args, cwd) {
      const r = await runner.run(args, cwd);
      assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    },
    db: () => openDb(path.join(sup, "align.db")),
  };
}

/** A repository with one commit on main. */
async function repo(w: World, dir: string): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  await w.git(["init", "-q", "-b", "main"], dir);
  await w.git(["config", "user.name", "Synthetic Tester"], dir);
  await w.git(["config", "user.email", "tester@example.test"], dir);
  await w.git(["config", "commit.gpgsign", "false"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "synthetic repository\n");
  await w.git(["add", "README.md"], dir);
  await w.git(["commit", "-q", "-m", "synthetic start"], dir);
  return dir;
}

/** A local bare repository as origin, with every local branch pushed. */
async function pushAll(w: World, dir: string): Promise<string> {
  const remote = `${dir}-remote.git`;
  if (!fs.existsSync(remote)) {
    await w.git(["init", "-q", "--bare", remote], w.root);
    await w.git(["remote", "add", "origin", remote], dir);
  }
  await w.git(["push", "-q", "origin", "--all"], dir);
  return remote;
}

function write(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
}

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

let tick = 0;

function deps(w: World, over: Partial<CleanDeps> = {}): CleanDeps & { approvalPort: ApprovalPort } {
  return {
    now: () => NOW,
    personPresent: true,
    // Each approval a few ms apart, as a person's answers are: the ledger refuses a signed answer it has seen before.
    approvalPort: fakeApprovalPort({ now: () => NOW + ++tick }),
    verifier: fakeVerifier(),
    exec: w.exec,
    platform: platformAdapter({ env: w.env, homedir: () => w.home }),
    cwd: w.root,
    ...over,
  } as CleanDeps & { approvalPort: ApprovalPort };
}

async function clean(w: World, argv: string[], d: CleanDeps, terminal = true): Promise<{ code: number; out: string; err: string }> {
  const r = io();
  const run = () => cleanCommand(argv, w.env, { ...d, io: r.io });
  const code = terminal ? await asTerminal(run) : await run();
  return { code, ...r.o };
}

const sha = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");
/** The printed list: stdout up to the first line of what was done. */
const listPart = (out: string, first: string): string => out.slice(0, out.indexOf(first));

function confirmations(w: World): { kind: string; what: string; bound_to: string | null }[] {
  const db = w.db();
  try {
    return (db.prepare("SELECT kind, what, bound_to FROM human_confirmations ORDER BY created_at").all() as { kind: string; what: string; bound_to: string | null }[]).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

function seedLane(db: Db, o: { name: string; mission_id: string; repo_root: string; worktree_path: string; status: string; at?: number }): void {
  const at = o.at ?? NOW - DAY;
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'main', 24100, 24109, '[]', ?, ?, ?)`)
    .run(o.status === "active" || o.status === "verified" ? `ln_${o.name}` : `ln_${o.name}.${at.toString(36)}`, o.mission_id, o.repo_root, o.worktree_path, `lane/${o.name}`, o.status, at, at);
}

// ---- The person rules and the approval -------------------------------------------------------------------------------

test("--caches and --archive-to: an agent's shell and Windows are refused before anything is read or printed; the help line and labels name both", async (t) => {
  const w = world(t);
  const port = fakeApprovalPort({ now: () => NOW });
  for (const argv of [["--caches"], ["--archive-to", path.join(w.root, "archives")]]) {
    const label = argv[0] === "--caches" ? "align clean --caches" : "align clean --archive-to";
    const agent = await clean(w, argv, deps(w, { personPresent: false, approvalPort: port }), false);
    assert.equal(agent.code, 1, argv.join(" "));
    assert.equal(agent.out, "");
    assert.equal(agent.err, `align: ${label} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`);
    const win = await clean(w, argv, deps(w, { approvalPort: fakeApprovalPort({ platform: "win32" }) }));
    assert.equal(win.code, 1);
    assert.equal(win.out, "");
    assert.equal(win.err, `align: ${windowsOverrideText(label)}\n`);
  }
  assert.equal(port.requests.length, 0, "no approval window was opened");
  assert.equal(OVERRIDE_LABELS.clean_caches, "align clean --caches");
  assert.equal(OVERRIDE_LABELS.clean_archive, "align clean --archive-to");
  const { commandHelp } = await import("../../src/commands/common.ts");
  const help = commandHelp("clean");
  assert.ok(help.startsWith("  align clean --preview        build cache folders"), help);
  assert.match(help, /\n {2}align clean --caches \| --archive-to <folder> \[--allow-software-key\]\n {31}--caches deletes/);
  assert.match(help, /a person only, with their\n {31}approval key; the list is printed first; refused on Windows for now\)\n {31}Approve only what you started\. An agent can run this command too\.$/);
  assert.doesNotMatch(help, /[\u2013\u2014]/);
});

test("--caches: the approval names the exact printed list; a refused approval deletes nothing; an approval used once cannot be used again", posixOnly, async (t) => {
  const w = world(t);
  const repoA = await repo(w, path.join(w.root, "code", "repo-a"));
  fs.writeFileSync(path.join(repoA, ".gitignore"), "dist/\n");
  write(path.join(repoA, "dist", "bundle.js"), 1500);
  const db = w.db();
  seedSession(db, { session_id: "ses_clean_a", cwd: repoA, repo_root: repoA, workstream_id: "repo-a@main", started_at: NOW - HOUR, last_active_at: NOW - 60_000 });
  db.close();

  // Without a real terminal the approval is not asked even when the person check was passed in: confirmCli checks the
  // terminal again, after the list is printed and before anything is deleted.
  const noTty = fakeApprovalPort({ now: () => NOW });
  const piped = await clean(w, ["--caches"], deps(w, { approvalPort: noTty }), false);
  assert.equal(piped.code, 1);
  assert.match(piped.out, /\nTotal to delete: 1\.5 KB in 1 folder\.\n/);
  assert.equal(piped.err, "align: align clean --caches can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n");
  assert.equal(noTty.requests.length, 0);
  assert.ok(fs.existsSync(path.join(repoA, "dist", "bundle.js")), "nothing deleted");

  const refused = await clean(w, ["--caches"], deps(w, { approvalPort: fakeApprovalPort({ refuse: "cancelled", now: () => NOW }) }));
  assert.equal(refused.code, 1);
  assert.match(refused.out, /^align clean --caches: build cache folders in the repositories Align saw in the last 30 days\.\n/);
  assert.match(refused.err, /^align: align clean --caches needs your approval key\. .*The approval was cancelled, so nothing changed\.\n$/);
  assert.ok(fs.existsSync(path.join(repoA, "dist", "bundle.js")), "nothing deleted");

  const port = fakeApprovalPort({ now: () => NOW });
  const ok = await clean(w, ["--caches"], deps(w, { approvalPort: port }));
  assert.equal(ok.code, 0, ok.err);
  const listed = listPart(ok.out, "Deleted ");
  assert.equal(port.requests.length, 1);
  const what = relaxWhat("cli_override", { command: "clean_caches", target: "1 folder", sha256: sha(listed) });
  assert.equal(port.requests[0].kind, "cli_override");
  assert.equal(port.requests[0].what, what);
  assert.equal(port.requests[0].statement, cachesStatement(1, 1500, sha(listed)));
  assert.match(port.requests[0].statement, /^Delete the 1 build cache folder listed in your terminal \(1\.5 KB\)\? Git ignores each one and tracks no file in it, so your tools can rebuild them\. The list's SHA-256 starts [0-9a-f]{12}\.$/);
  assert.deepEqual(confirmations(w).filter((c) => c.bound_to !== null), [{ kind: "cli_override", what, bound_to: "clean_caches:1 folder" }]);
  assert.equal(fs.existsSync(path.join(repoA, "dist")), false);

  // The same signed answer again (a replayed approval) is refused by the ledger: nothing is deleted the second time.
  write(path.join(repoA, "dist", "bundle.js"), 1500);
  const replay: ApprovalPort = { platform: "darwin", confirm: async () => (await fakeApprovalPort({ now: () => NOW }).confirm(port.requests[0])) };
  const again = await clean(w, ["--caches"], deps(w, { approvalPort: replay }));
  assert.equal(again.code, 1);
  assert.match(again.err, /needs your approval key/);
  assert.ok(fs.existsSync(path.join(repoA, "dist", "bundle.js")), "a replayed approval deletes nothing");
  assertNoShimRun();
});

// ---- --caches ------------------------------------------------------------------------------------------------------

test("--caches: an ignored dist/ and .next/ are deleted with exact freed bytes; a tracked dist/, a source folder named target, a folder holding a repository and a finding outside git are kept with reasons; links are never followed", posixOnly, async (t) => {
  const w = world(t);
  const repoA = await repo(w, path.join(w.root, "code", "repo-a"));
  fs.writeFileSync(path.join(repoA, ".gitignore"), "dist/\n.next/\n");
  write(path.join(repoA, "src", "target", "Main.java"), 300);
  write(path.join(repoA, "pkg", "dist", "index.js"), 400);
  await w.git(["add", ".gitignore", "src"], repoA);
  await w.git(["add", "-f", "pkg/dist/index.js"], repoA);
  await w.git(["commit", "-q", "-m", "synthetic source"], repoA);
  write(path.join(repoA, "dist", "bundle.js"), 1000);
  write(path.join(repoA, ".next", "cache", "chunk-1.bin"), 1200);
  write(path.join(repoA, ".next", "cache", "chunk-2.bin"), 800);
  write(path.join(repoA, "tools", "target", "notes.txt"), 50);
  // A link inside a cache folder points outside it: deleting the cache removes the link, never what it points at.
  const outside = path.join(w.root, "outside");
  write(path.join(outside, "keep.bin"), 5000);
  fs.symlinkSync(outside, path.join(repoA, ".next", "linked-outside"));
  // A cache folder that is itself a link is not a finding at all.
  fs.symlinkSync(outside, path.join(repoA, "target"));
  // An ignored dist/ that holds a git repository of its own (a deploy checkout) is kept.
  write(path.join(repoA, "site", "dist", "index.html"), 70);
  fs.mkdirSync(path.join(repoA, "site", "dist", ".git"));
  const plainDir = path.join(w.root, "code", "plain");
  write(path.join(plainDir, "dist", "out.js"), 90);
  const db = w.db();
  seedSession(db, { session_id: "ses_clean_a", cwd: repoA, repo_root: repoA, workstream_id: "repo-a@main", started_at: NOW - HOUR, last_active_at: NOW - 60_000 });
  seedSession(db, { session_id: "ses_clean_plain", cwd: plainDir, repo_root: plainDir, workstream_id: "plain@nogit", started_at: NOW - HOUR, last_active_at: NOW - 120_000 });
  db.close();

  const statusBefore = await w.git(["status", "--porcelain", "--untracked-files=all"], repoA);
  const r = await clean(w, ["--caches"], deps(w));
  assert.equal(r.code, 0, r.err);
  const listed = listPart(r.out, "Deleted ");
  const del = listed.slice(listed.indexOf("Delete (git ignores"), listed.indexOf("Total to delete"));
  const keep = listed.slice(listed.indexOf("\nKeep:\n"));
  assert.ok(del.includes(`      ${path.join(repoA, "dist")}\n`), r.out);
  assert.ok(del.includes(`      ${path.join(repoA, ".next")}\n`), del);
  assert.match(listed, /Total to delete: 3\.0 KB in 2 folders\./);
  const keptLine = (rel: string, reason: string) => new RegExp(`${rel.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s+\\S+\\s+[\\d.]+ (?:bytes|KB)  ${reason.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n`);
  assert.match(keep, keptLine("repo-a/pkg/dist", CACHE_KEPT.tracked));
  assert.match(keep, keptLine("repo-a/src/target", CACHE_KEPT.tracked));
  assert.match(keep, keptLine("repo-a/tools/target", CACHE_KEPT.notIgnored));
  assert.match(keep, keptLine("repo-a/site/dist", CACHE_KEPT.nestedRepo));
  assert.match(keep, keptLine("plain/dist", CACHE_KEPT.notGit));
  assert.doesNotMatch(listed, /repo-a\/target\b/, "a cache folder that is a link is not listed");
  assert.match(r.out, /Freed 3\.0 KB \(3,000 bytes\) in 2 folders\.\n$/);
  // Deleted: exactly the two listed folders.
  assert.equal(fs.existsSync(path.join(repoA, "dist")), false);
  assert.equal(fs.existsSync(path.join(repoA, ".next")), false);
  // Kept: everything else, and what the links point at.
  for (const p of ["pkg/dist/index.js", "src/target/Main.java", "tools/target/notes.txt", "site/dist/index.html", "site/dist/.git", "README.md"]) {
    assert.ok(fs.existsSync(path.join(repoA, p)), p);
  }
  assert.ok(fs.lstatSync(path.join(repoA, "target")).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(outside, "keep.bin")).length, 5000);
  assert.ok(fs.existsSync(path.join(plainDir, "dist", "out.js")));
  assert.equal(await w.git(["status", "--porcelain", "--untracked-files=all"], repoA), statusBefore, "git sees no change: only ignored files went");
  assertNoShimRun();
});

test("--caches: a folder that changed while the person was answering is left as it is (exit 1); nothing to delete asks for nothing", posixOnly, async (t) => {
  const w = world(t);
  const repoA = await repo(w, path.join(w.root, "code", "repo-a"));
  fs.writeFileSync(path.join(repoA, ".gitignore"), "dist/\n");
  write(path.join(repoA, "dist", "bundle.js"), 1000);
  const db = w.db();
  seedSession(db, { session_id: "ses_clean_a", cwd: repoA, repo_root: repoA, workstream_id: "repo-a@main", started_at: NOW - HOUR, last_active_at: NOW - 60_000 });
  db.close();
  const base = fakeApprovalPort({ now: () => NOW });
  // While the window is open, someone commits a file in dist/ on purpose: it is no longer only a cache.
  const port: ApprovalPort = {
    platform: "darwin",
    async confirm(req) {
      await w.git(["add", "-f", "dist/bundle.js"], repoA);
      return base.confirm(req);
    },
  };
  const r = await clean(w, ["--caches"], deps(w, { approvalPort: port }));
  assert.equal(r.code, 1);
  assert.equal(r.err, `align clean: left ${path.join(repoA, "dist")} as it is: ${CACHE_KEPT.tracked} (it changed after the list was printed).\n`);
  assert.match(r.out, /Freed 0 bytes \(0 bytes\) in 0 folders\.\n$/);
  assert.ok(fs.existsSync(path.join(repoA, "dist", "bundle.js")));

  // Now git tracks it: the list has nothing to delete, so no window opens and the exit is 0.
  const quiet = fakeApprovalPort({ now: () => NOW });
  const none = await clean(w, ["--caches"], deps(w, { approvalPort: quiet }));
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /\nNothing to delete\.\n\nKeep:\n/);
  assert.equal(quiet.requests.length, 0);
  // The folder the person is in is never deleted, even when it is an ignored cache.
  await w.git(["rm", "-q", "--cached", "dist/bundle.js"], repoA);
  const inside = await clean(w, ["--caches"], deps(w, { approvalPort: quiet, cwd: path.join(repoA, "dist") }));
  assert.equal(inside.code, 0);
  assert.match(inside.out, new RegExp(`${CACHE_KEPT.here}\\n`));
  assert.equal(quiet.requests.length, 0);
  assertNoShimRun();
});

// ---- --archive-to --------------------------------------------------------------------------------------------------

/** Every candidate kind of task 14 in one ledger: what each should come out as is checked by the tests below. */
async function archiveWorld(t: { after(fn: () => void): void }) {
  const w = world(t);
  const code = path.join(w.root, "code");
  // (b) An archived mission whose folder is a clean, fully pushed main checkout: archived and removed.
  const relay = await repo(w, path.join(code, "relay"));
  fs.writeFileSync(path.join(relay, ".gitignore"), "node_modules/\n");
  await w.git(["add", ".gitignore"], relay);
  await w.git(["commit", "-q", "-m", "synthetic ignore"], relay);
  write(path.join(relay, "node_modules", "dep", "index.js"), 64);
  await pushAll(w, relay);
  // (a) Two lanes of one repository: one landed and clean (archived, removed with git worktree remove), one dropped
  // with a file git does not know (refused). The repository's own mission is active and has a session today.
  const lanesRepo = await repo(w, path.join(code, "relay-lanes"));
  const laneA = worktreeFor(lanesRepo, "relay-a");
  const laneB = worktreeFor(lanesRepo, "ui-b");
  await w.git(["worktree", "add", "-q", "-b", "lane/relay-a", laneA, "main"], lanesRepo);
  await w.git(["worktree", "add", "-q", "-b", "lane/ui-b", laneB, "main"], lanesRepo);
  fs.writeFileSync(path.join(laneB, "scratch.txt"), "not committed\n");
  await pushAll(w, lanesRepo);
  // A mission folder with a commit no remote has.
  const unpushed = await repo(w, path.join(code, "unpushed"));
  await pushAll(w, unpushed);
  fs.writeFileSync(path.join(unpushed, "later.txt"), "later\n");
  await w.git(["add", "later.txt"], unpushed);
  await w.git(["commit", "-q", "-m", "synthetic local only"], unpushed);
  // A main checkout whose only mission is active: not a candidate at all.
  const activeOnly = await repo(w, path.join(code, "active-only"));
  await pushAll(w, activeOnly);
  // A main checkout an archived mission and an active mission share: refused for the active one.
  const shared = await repo(w, path.join(code, "shared"));
  await pushAll(w, shared);
  // A folder a session worked in yesterday.
  const busy = await repo(w, path.join(code, "busy"));
  await pushAll(w, busy);
  // An archived mission whose folder is a link to a clean, pushed repository.
  const linkedReal = await repo(w, path.join(code, "linked-real"));
  await pushAll(w, linkedReal);
  const linked = path.join(code, "linked");
  fs.symlinkSync(linkedReal, linked);

  const db = w.db();
  const m = (title: string, repo_root: string, status: string) => String(seedMission(db, { title, repo_root, status, created_at: NOW - 10 * DAY, updated_at: NOW - 9 * DAY }).mission_id);
  const relayId = m("relay-refactor", relay, "archived");
  const lanesId = m("relay-lanes", lanesRepo, "active");
  m("unpushed-work", unpushed, "archived");
  m("active-only", activeOnly, "active");
  m("shared-old", shared, "archived");
  m("shared-new", shared, "active");
  const busyId = m("busy-one", busy, "archived");
  m("linked-one", linked, "archived");
  seedLane(db, { name: "relay-a", mission_id: lanesId, repo_root: lanesRepo, worktree_path: laneA, status: "landed" });
  seedLane(db, { name: "ui-b", mission_id: lanesId, repo_root: lanesRepo, worktree_path: laneB, status: "abandoned" });
  seedSession(db, { session_id: "ses_lanes_main", mission_id: lanesId, cwd: lanesRepo, repo_root: lanesRepo, workstream_id: "relay-lanes@main", started_at: NOW - 2 * HOUR, last_active_at: NOW - HOUR });
  seedSession(db, { session_id: "ses_busy", mission_id: busyId, cwd: path.join(busy, "src"), repo_root: busy, workstream_id: "busy@main", started_at: NOW - 2 * DAY, last_active_at: NOW - DAY });
  seedSession(db, { session_id: "ses_relay_old", mission_id: relayId, cwd: relay, repo_root: relay, workstream_id: "relay@main", started_at: NOW - 20 * DAY, last_active_at: NOW - 8 * DAY });
  db.close();
  return { w, relay, lanesRepo, laneA, laneB, unpushed, activeOnly, shared, busy, linked, linkedReal };
}

/** The names in an archive: tar lists a .tar.gz itself; a .tar.zst is unpacked by zstd first. */
async function archiveNames(w: World, file: string): Promise<string[]> {
  const opts = { timeoutMs: 60_000, maxBuffer: 64 * 1024 * 1024, env: w.env };
  let tarFile = file;
  if (file.endsWith(".tar.zst")) {
    tarFile = path.join(w.root, `listing-${path.basename(file, ".zst")}`);
    const z = await w.exec("zstd", ["-q", "-d", "-o", tarFile, file], opts);
    assert.equal(z.code, 0, z.stderr);
  }
  const r = await w.exec("tar", [file.endsWith(".tar.gz") ? "-tzf" : "-tf", tarFile], opts);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.split("\n").filter(Boolean).map((n) => n.replace(/\/$/, ""));
}

test("--archive-to: a clean, pushed archived mission's checkout and a finished lane are archived with .git, checked and removed; every other candidate is refused with its reason", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const { w } = a;
  // A finished lane left on a detached HEAD with a commit no branch and no remote has: `git log --branches` does not
  // see it, and removing the worktree would make it unreachable, so it is kept.
  const laneC = worktreeFor(a.lanesRepo, "detached-c");
  await w.git(["worktree", "add", "-q", "--detach", laneC, "main"], a.lanesRepo);
  fs.writeFileSync(path.join(laneC, "fix.txt"), "fix A\n");
  await w.git(["add", "fix.txt"], laneC);
  await w.git(["commit", "-q", "-m", "synthetic fix A"], laneC);
  const detachedHead = (await w.git(["rev-parse", "HEAD"], laneC)).trim();
  {
    const db = w.db();
    const lanesId = String((db.prepare("SELECT mission_id FROM missions WHERE title = 'relay-lanes'").get() as { mission_id: string }).mission_id);
    seedLane(db, { name: "detached-c", mission_id: lanesId, repo_root: a.lanesRepo, worktree_path: laneC, status: "landed" });
    db.close();
  }
  const target = path.join(w.root, "archives");
  const port = fakeApprovalPort({ now: () => NOW });
  const relayHead = (await w.git(["rev-parse", "HEAD"], a.relay)).trim();
  const r = await clean(w, ["--archive-to", target], deps(w, { approvalPort: port }));
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const listed = listPart(r.out, "Archived ");
  const toDo = listed.slice(listed.indexOf("Archive and remove:"), listed.indexOf("\nKeep:\n"));
  const keep = listed.slice(listed.indexOf("\nKeep:\n"));
  assert.equal(toDo, `Archive and remove:\n  ${a.laneA}\n      lane relay-a of relay-lanes, landed\n  ${a.relay}\n      mission "relay-refactor", archived\n`);
  const reason = (folder: string, text: string) => assert.ok(keep.includes(`  ${folder}\n      `) && keep.split(`  ${folder}\n      `)[1].split("\n")[0].endsWith(text), `${folder}: ${text}\n${keep}`);
  reason(a.laneB, "lane ui-b of relay-lanes, dropped: it has 1 change git has not committed");
  reason(a.unpushed, "a local branch has commits that no remote has; push them first");
  reason(laneC, "its checked-out commit (a detached HEAD) has commits that no branch or remote has; put them on a branch and push it first");
  reason(a.shared, 'mission "shared-new" uses it and is not archived');
  reason(a.busy, `a session worked here in the last 7 days (last at ${new Date(NOW - DAY).toISOString().slice(0, 16).replace("T", " ")} UTC)`);
  reason(a.linked, "it is a link; Align does not follow links");
  assert.ok(!listed.includes(a.activeOnly), "a main checkout whose mission is not archived is not a candidate");

  // The approval names the archive folder and the exact printed list.
  assert.equal(port.requests.length, 1);
  assert.equal(port.requests[0].what, relaxWhat("cli_override", { command: "clean_archive", target, sha256: sha(listed) }));
  assert.equal(port.requests[0].statement, archiveStatement(2, target, sha(listed)));
  assert.deepEqual(confirmations(w).map((c) => c.bound_to), [`clean_archive:${target}`]);

  // Removed: the two listed folders, and git no longer lists the lane as a worktree. Its branch is kept.
  assert.equal(fs.existsSync(a.relay), false);
  assert.equal(fs.existsSync(a.laneA), false);
  const trees = await w.git(["worktree", "list", "--porcelain"], a.lanesRepo);
  assert.ok(!trees.includes(`worktree ${a.laneA}\n`), trees);
  assert.ok(trees.includes(`worktree ${a.laneB}\n`), trees);
  assert.equal((await w.git(["branch", "--list", "lane/relay-a"], a.lanesRepo)).trim(), "lane/relay-a");
  // Kept: everything refused, as it was.
  for (const p of [a.laneB, path.join(a.laneB, "scratch.txt"), a.unpushed, a.activeOnly, a.shared, a.busy, a.linkedReal, path.join(laneC, "fix.txt")]) assert.ok(fs.existsSync(p), p);
  assert.equal((await w.git(["rev-parse", "HEAD"], laneC)).trim(), detachedHead, "the detached lane and its commit are still there");
  assert.ok(fs.lstatSync(a.linked).isSymbolicLink());

  // Each archive is in the target, private, matches the hash printed, and holds the folder with its .git.
  const files = fs.readdirSync(target).sort();
  assert.equal(files.length, 2, files.join(", "));
  const stampText = "20261120T100000Z";
  const relayFile = files.find((f) => f.startsWith(`relay-${stampText}.tar.`))!;
  const laneFile = files.find((f) => f.startsWith(`relay-lanes-lane-relay-a-${stampText}.tar.`))!;
  assert.ok(relayFile && laneFile, files.join(", "));
  for (const [name, folder] of [[relayFile, a.relay], [laneFile, a.laneA]] as const) {
    const file = path.join(target, name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, name);
    const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    assert.ok(r.out.includes(`Archived ${folder} to ${file} (`) && r.out.includes(`SHA-256 ${digest.slice(0, 12)}, read back and checked), and removed the folder.\n`), r.out);
  }
  assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  const relayNames = await archiveNames(w, path.join(target, relayFile));
  for (const n of ["relay/.git/HEAD", "relay/README.md", "relay/.gitignore", "relay/node_modules/dep/index.js"]) assert.ok(relayNames.includes(n), `${n} in ${relayNames.join(" ")}`);
  assert.ok((await archiveNames(w, path.join(target, laneFile))).includes("relay-a/.git"), "the lane's .git file is in its archive");
  assert.match(r.out, /Archived and removed 2 folders\.\n$/);

  // The archive holds the history: unpacked, git reads the same commit.
  const back = path.join(w.root, "restored");
  fs.mkdirSync(back);
  const unpack = relayFile.endsWith(".tar.zst")
    ? await w.exec("tar", ["-xf", path.join(w.root, `listing-${relayFile.replace(/\.zst$/, "")}`), "-C", back], { timeoutMs: 60_000, maxBuffer: 1 << 20, env: w.env })
    : await w.exec("tar", ["-xzf", path.join(target, relayFile), "-C", back], { timeoutMs: 60_000, maxBuffer: 1 << 20, env: w.env });
  assert.equal(unpack.code, 0, unpack.stderr);
  assert.equal((await w.git(["rev-parse", "HEAD"], path.join(back, "relay"))).trim(), relayHead);
  assertNoShimRun();
});

test("--archive-to: a target inside a folder that would be removed is refused before anything is printed or asked (exit 2)", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const port = fakeApprovalPort({ now: () => NOW });
  for (const target of [path.join(a.relay, "archives"), a.laneA]) {
    const r = await clean(a.w, ["--archive-to", target], deps(a.w, { approvalPort: port }));
    assert.equal(r.code, 2, target);
    assert.equal(r.out, "");
    assert.match(r.err, new RegExp(`^The archive folder ${target.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} is inside .* which this would remove\\. Choose a folder outside it\\.\\n`));
  }
  // A relative target is read from the current folder: "relay/archives" from code/ is inside relay too.
  const rel = await clean(a.w, ["--archive-to", "relay/archives"], deps(a.w, { approvalPort: port, cwd: path.dirname(a.relay) }));
  assert.equal(rel.code, 2);
  assert.match(rel.err, /is inside .*relay, which this would remove/);
  // A file is not a folder.
  const fileTarget = path.join(a.w.root, "a-file");
  fs.writeFileSync(fileTarget, "x");
  const notDir = await clean(a.w, ["--archive-to", fileTarget], deps(a.w, { approvalPort: port }));
  assert.equal(notDir.code, 2);
  assert.match(notDir.err, /is not a folder\.\n/);
  // A link to nothing (and a link that loops) is no folder either: a usage stop (exit 2), not a crash.
  const dangling = path.join(a.w.root, "archive-link");
  fs.symlinkSync(path.join(a.w.root, "gone"), dangling);
  const loop = path.join(a.w.root, "loop-link");
  fs.symlinkSync(loop, loop);
  for (const target of [dangling, loop]) {
    const r = await clean(a.w, ["--archive-to", target], deps(a.w, { approvalPort: port }));
    assert.equal(r.code, 2, `${target}: ${r.err}`);
    assert.equal(r.out, "");
    assert.equal(r.err.split("\n")[0], `${target} is not a folder.`);
  }
  assert.equal(fs.existsSync(path.join(a.w.root, "gone")), false, "nothing is made where the link points");
  // A plain name that is a link to a folder whose real name holds an escape character: refused (exit 2), and neither the
  // name nor the escape is printed.
  const oddReal = path.join(a.w.root, "archives\x1b[31mred");
  fs.mkdirSync(oddReal, { mode: 0o700 });
  const plainLink = path.join(a.w.root, "plain-archives");
  fs.symlinkSync(oddReal, plainLink);
  const odd = await clean(a.w, ["--archive-to", plainLink], deps(a.w, { approvalPort: port }));
  assert.equal(odd.code, 2, odd.err);
  assert.equal(odd.out, "");
  assert.match(odd.err, /^--archive-to leads to a folder whose name a terminal cannot show/);
  assert.ok(!odd.err.includes("\x1b") && !odd.out.includes("\x1b"), JSON.stringify(odd.err));
  assert.deepEqual(fs.readdirSync(oddReal), [], "nothing is written there");
  assert.equal(port.requests.length, 0);
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA));
  assert.equal(fs.existsSync(path.join(a.relay, "archives")), false);
});

test("--archive-to: the current folder, the supervision home and the home folder are never inside a removed folder", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const target = path.join(a.w.root, "archives");
  const port = fakeApprovalPort({ refuse: "cancelled", now: () => NOW });
  const here = await clean(a.w, ["--archive-to", target], deps(a.w, { approvalPort: port, cwd: path.join(a.relay, "node_modules") }));
  assert.match(here.out, new RegExp(`  ${a.relay.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n      mission "relay-refactor", archived: the folder you are in is inside it\\n`));
  const homeInside = await clean(a.w, ["--archive-to", target], deps(a.w, { approvalPort: port, platform: platformAdapter({ env: a.w.env, homedir: () => path.join(a.relay, "node_modules") }) }));
  assert.match(homeInside.out, /mission "relay-refactor", archived: it holds your home folder\n/);
  // A supervision home inside a candidate (here in its ignored node_modules, with a copy of the ledger).
  const supInside = path.join(a.relay, "node_modules", "sup");
  fs.cpSync(a.w.sup, supInside, { recursive: true });
  const r = io();
  await asTerminal(() => cleanCommand(["--archive-to", target], { ...a.w.env, ALIGN_HOME: supInside }, { ...deps(a.w, { approvalPort: port }), io: r.io }));
  assert.match(r.o.out, /mission "relay-refactor", archived: it holds Align's own folder\n/);
  assert.ok(fs.existsSync(path.join(a.relay, ".git")));
  assert.equal(fs.existsSync(target), false);
});

test("--archive-to: a folder is removed only after its archive is made and checked; a failed archive or a changed file keeps it (exit 1)", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const target = path.join(a.w.root, "archives");
  const failing: ArchivePort = {
    tool: "tar",
    plan: () => ({ file: "", format: "tar.gz", steps: [] }),
    create: async () => ({ ok: false, error: "tar could not make the archive (exit 2: synthetic failure)." }),
  };
  const r1 = await clean(a.w, ["--archive-to", target], deps(a.w, { archive: failing }));
  assert.equal(r1.code, 1);
  assert.match(r1.err, new RegExp(`could not archive ${a.relay.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: tar could not make the archive \\(exit 2: synthetic failure\\)\\. The folder was not removed\\.\\n`));
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA));
  // An archive whose bytes differ from what create measured fails the read-back check, and the folder stays.
  const wrongHash: ArchivePort = {
    tool: "tar",
    plan: () => ({ file: "", format: "tar.gz", steps: [] }),
    create: async (_folder, stem) => {
      fs.writeFileSync(`${stem}.tar.gz`, "synthetic bytes");
      return { ok: true, file: `${stem}.tar.gz`, format: "tar.gz", sha256: "0".repeat(64), bytes: 15 };
    },
  };
  const r2 = await clean(a.w, ["--archive-to", target], deps(a.w, { archive: wrongHash }));
  assert.equal(r2.code, 1);
  assert.match(r2.err, /did not check out: The archive changed after it was written: its SHA-256 no longer matches\. The folder .* was not removed\./);
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA));
  // A file written into the folder while the person was answering: it is left as it is.
  const base = fakeApprovalPort({ now: () => NOW });
  const port: ApprovalPort = {
    platform: "darwin",
    async confirm(req) {
      fs.writeFileSync(path.join(a.relay, "new-notes.txt"), "written during the approval\n");
      return base.confirm(req);
    },
  };
  const r3 = await clean(a.w, ["--archive-to", path.join(a.w.root, "archives-3")], deps(a.w, { approvalPort: port }));
  assert.equal(r3.code, 1);
  assert.ok(r3.err.includes(`left ${a.relay} as it is: it has 1 change git has not committed (it changed after the list was printed).`), r3.err);
  assert.ok(fs.existsSync(path.join(a.relay, "new-notes.txt")));
  assert.equal(fs.existsSync(a.laneA), false, "the lane, still clean, went");
  assert.deepEqual(fs.readdirSync(path.join(a.w.root, "archives-3")).filter((f) => f.startsWith("relay-2026")), [], "no archive of the changed folder");
  assertNoShimRun();
});

test("--archive-to: the archive is private from its first byte, in a folder that already let others read it (the mask is put back after)", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const target = path.join(a.w.root, "shared-archives");
  fs.mkdirSync(target);
  fs.chmodSync(target, 0o755);
  const modes: number[] = [];
  const body = "synthetic archive bytes";
  // A stand-in for tar: it writes the file with the default mode, as tar and zstd do, and records the mode it got.
  const recording: ArchivePort = {
    tool: "tar",
    plan: () => ({ file: "", format: "tar.gz", steps: [] }),
    create: async (_folder, stem) => {
      const file = `${stem}.tar.gz`;
      fs.writeFileSync(file, body);
      modes.push(fs.statSync(file).mode & 0o777);
      return { ok: true, file, format: "tar.gz", sha256: sha(body), bytes: body.length };
    },
  };
  const before = process.umask(0o022);
  try {
    const r = await clean(a.w, ["--archive-to", target], deps(a.w, { archive: recording }));
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.deepEqual(modes, [0o600, 0o600], "made 0600 by the mask, not 0644 until the chmod after");
    assert.equal(process.umask(0o022), 0o022, "the mask is put back");
  } finally {
    process.umask(before);
  }
});

test("--archive-to: a folder other accounts can write to is refused before anything is printed or asked; one made writable during the approval, or an archive that is a link, keeps every folder", posixOnly, async (t) => {
  const a = await archiveWorld(t);
  const port = fakeApprovalPort({ now: () => NOW });
  // World-writable (like /tmp), sticky or not, and group-writable: another account could put its own file where the
  // archive goes before tar opens it, or remove the only copy after the folder is gone.
  for (const mode of [0o777, 0o1777, 0o770]) {
    const target = path.join(a.w.root, `shared-${mode.toString(8)}`);
    fs.mkdirSync(target);
    fs.chmodSync(target, mode);
    const r = await clean(a.w, ["--archive-to", target], deps(a.w, { approvalPort: port }));
    assert.equal(r.code, 2, `${mode.toString(8)}: ${r.err}`);
    assert.equal(r.out, "", "nothing printed");
    assert.equal(r.err.split("\n")[0], `Other accounts can write to the archive folder ${target} (mode ${mode.toString(8)}), so one could put its own file where an archive goes, or remove one. Choose a folder only you can write to, or run chmod go-w on it.`);
    assert.deepEqual(fs.readdirSync(target), []);
  }
  assert.equal(port.requests.length, 0, "nothing asked");
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA));
  // Made writable by others while the person was answering: checked again before packing, and nothing is archived.
  const later = path.join(a.w.root, "later-shared");
  fs.mkdirSync(later, { mode: 0o700 });
  const base = fakeApprovalPort({ now: () => NOW });
  const opening: ApprovalPort = {
    platform: "darwin",
    async confirm(req) {
      fs.chmodSync(later, 0o777);
      return base.confirm(req);
    },
  };
  const r2 = await clean(a.w, ["--archive-to", later], deps(a.w, { approvalPort: opening }));
  assert.equal(r2.code, 1, r2.err);
  assert.ok(r2.err.includes(`align clean: Other accounts can write to the archive folder ${later} (mode 777)`), r2.err);
  assert.deepEqual(fs.readdirSync(later), []);
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA));
  // An archive tool that leaves a link (or anything but a plain file of this user's) where the archive should be:
  // the folder is kept, whatever the link points to.
  const own = path.join(a.w.root, "own-archives");
  const elsewhere = path.join(a.w.root, "elsewhere.bin");
  const body = "synthetic archive bytes";
  fs.writeFileSync(elsewhere, body);
  const linking: ArchivePort = {
    tool: "tar",
    plan: () => ({ file: "", format: "tar.gz", steps: [] }),
    create: async (_folder, stem) => {
      fs.symlinkSync(elsewhere, `${stem}.tar.gz`);
      return { ok: true, file: `${stem}.tar.gz`, format: "tar.gz", sha256: sha(body), bytes: body.length };
    },
  };
  const r3 = await clean(a.w, ["--archive-to", own], deps(a.w, { archive: linking }));
  assert.equal(r3.code, 1, r3.err);
  assert.match(r3.err, /cannot be trusted: it is not a plain file\. The folder .* was not removed\./);
  assert.ok(fs.existsSync(path.join(a.relay, ".git")) && fs.existsSync(a.laneA), "no folder was removed");
});

test("archiveFolderRefusal: another account's folder is refused; a private folder, a missing one and Windows pass", posixOnly, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clean-owner-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const uid = process.getuid!();
  assert.equal(archiveFolderRefusal(dir, "darwin", uid), null);
  assert.equal(archiveFolderRefusal(path.join(dir, "missing"), "linux", uid), null, "made 0700 by Align later");
  assert.equal(archiveFolderRefusal(dir, "darwin", uid + 1), `The archive folder ${dir} belongs to another account, which could remove or replace the archives in it. Choose a folder of your own.`);
  fs.chmodSync(dir, 0o777);
  assert.equal(archiveFolderRefusal(dir, "win32", uid), null, "clean --archive-to is refused on Windows before this (D21)");
  assert.match(archiveFolderRefusal(dir, "linux", uid)!, /^Other accounts can write to the archive folder /);
  fs.chmodSync(dir, 0o700);
});

test("archiveFolderRefusal walks the folders above the archive folder: a non-sticky folder others can write to is refused, a sticky one and private ones pass", posixOnly, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-clean-parent-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o700);
  const uid = process.getuid!();
  const shared = path.join(root, "shared");
  const mine = path.join(shared, "me");
  fs.mkdirSync(mine, { recursive: true });
  fs.chmodSync(mine, 0o700);
  // A shared folder another account can write to, without the sticky bit: it could rename "me" away and put its own
  // folder or a link there between the check and tar, so even a private folder of this user inside it is refused.
  fs.chmodSync(shared, 0o777);
  const refused = `Other accounts can write to the folder ${shared} above the archive folder (mode 777), so one could move the archive folder away and put its own in its place. Choose an archive folder whose parent folders only you or the system can change.`;
  assert.equal(archiveFolderRefusal(mine, "darwin", uid), refused);
  assert.equal(archiveFolderRefusal(path.join(mine, "not-made-yet"), "linux", uid), refused, "also before Align makes it");
  // Reached through a link: the real folders above count.
  const link = path.join(root, "via-link");
  fs.symlinkSync(mine, link);
  assert.equal(archiveFolderRefusal(path.join(link, "sub"), "linux", uid), refused);
  // Sticky (as /tmp is): only an entry's owner may rename or remove it, so it passes.
  fs.chmodSync(shared, 0o1777);
  assert.equal(archiveFolderRefusal(mine, "darwin", uid), null);
  // Private all the way up: passes.
  fs.chmodSync(shared, 0o755);
  assert.equal(archiveFolderRefusal(mine, "linux", uid), null);
  // A folder above that belongs to another account (not root) is refused.
  const other = archiveFolderRefusal(path.join(mine, "x"), "linux", uid + 1);
  assert.match(other ?? "", /^The folder .* above the archive folder belongs to another account, which could move the archive folder away/);
  fs.chmodSync(shared, 0o700);
});

test("--archive-to: with nothing to archive nothing is asked; a main checkout with linked worktrees is refused", posixOnly, async (t) => {
  const w = world(t);
  const port = fakeApprovalPort({ now: () => NOW });
  const empty = await clean(w, ["--archive-to", path.join(w.root, "archives")], deps(w, { approvalPort: port }));
  assert.equal(empty.code, 0, empty.err);
  assert.match(empty.out, /\nNo finished lane folders or archived missions' folders found\.\n$/);
  const main = await repo(w, path.join(w.root, "code", "with-lanes"));
  await w.git(["worktree", "add", "-q", "-b", "side", worktreeFor(main, "side"), "main"], main);
  await pushAll(w, main);
  const db = w.db();
  seedMission(db, { title: "with-lanes", repo_root: main, status: "archived", created_at: NOW - 10 * DAY, updated_at: NOW - 9 * DAY });
  db.close();
  const r = await clean(w, ["--archive-to", path.join(w.root, "archives")], deps(w, { approvalPort: port }));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`\\nNothing to archive\\.\\n\\nKeep:\\n  ${main.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n      mission "with-lanes", archived: other worktrees of this repository depend on its git folder \\(${worktreeFor(main, "side").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\); git worktree list shows them\\n$`));
  assert.equal(port.requests.length, 0);
  assert.equal(fs.existsSync(path.join(w.root, "archives")), false, "the archive folder is made only when something is archived");
});
