// Missions (PR 2): resolution keys and ids, worktrees and branches, project folders, prompt slugs, the hot path, the
// watcher, the backfill, archive, listing, the git common dir and HEAD readers. All repos, missions, sessions, folders
// and prompts in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { StatementSync } from "node:sqlite";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { recordPrompt } from "../../src/supervision/engine/ingest.ts";
import {
  MISSION_ID, MISSION_PROJECT_CACHE_MS, archiveMission, backfillMissionSlice, canonicalFolder, clearMissionCaches, ensureMission, folderChain, getMission,
  listMissions, mayBeInLane, missionForFolder, missionCounters, missionForSession, missionKeyFor, missionPrefixMatch, missionSessions, normalizeHarness, projectMissionKey,
  promptSlug, repoMissionKey, resolveMission, slugMissionKey, touchMission, type FolderSys,
} from "../../src/supervision/engine/missions.ts";
import { headCommit } from "../../src/supervision/engine/outcomes.ts";
import { matchPrefix } from "../../src/supervision/engine/projects.ts";
import { watchOnce } from "../../src/supervision/workers/watcher.ts";
import { clearCommonDirCache, clearRepoCache, gitCommonDirFor, headSha, readHead } from "../../src/supervision/workstream.ts";
import { fakeWorktreeRepo, missionIdFor, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { MIN, T0, put, tmpDb, tmpDir } from "./helpers.ts";

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const real = (p: string): string => fs.realpathSync.native(p);
const sessionRow = (db: Db, id: string) =>
  db.prepare("SELECT session_id, mission_id, repo_root, git_branch FROM sessions WHERE session_id = ?").get(id) as
    | { session_id: string; mission_id: string | null; repo_root: string | null; git_branch: string | null }
    | undefined;
const missionCount = (db: Db): number => (db.prepare("SELECT COUNT(*) AS n FROM missions").get() as { n: number }).n;
/** An event in `cwd` whose repository is found from the folder (no repo_root given). */
const inFolder = (db: Db, session_id: string, cwd: string, i = 0) =>
  put(db, { session_id, cwd, repo_root: undefined, git_branch: undefined, at: T0 + i * 1000, kind: "file_read", target: `${cwd}/f${i}.ts` });
const project = (db: Db, id: string, label: string, prefixes: string[]) =>
  db.prepare("INSERT INTO projects (project_id, label, description, path_prefixes_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, label, "synthetic project", JSON.stringify(prefixes), T0, T0);

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
});

test("key forms and ids: git, proj and slug keys give ms_ + 16 hex, the same as the shared fixture's missionIdFor", () => {
  const g = repoMissionKey("/synthetic/apps/synthetic-app/.git", "/synthetic/apps/synthetic-app", "feature/sample-flow", "darwin");
  assert.equal(g.key, "git:/synthetic/apps/synthetic-app/.git@feature/sample-flow");
  assert.equal(g.title, "synthetic-app (feature/sample-flow)");
  assert.equal(g.mission_id, missionIdFor(g.key));
  assert.match(g.mission_id, MISSION_ID);
  const d = repoMissionKey("/synthetic/apps/synthetic-app/.git", "/synthetic/apps/synthetic-app", null, "linux");
  assert.equal(d.key, "git:/synthetic/apps/synthetic-app/.git@(detached)");
  assert.equal(d.title, "synthetic-app (detached)");
  assert.equal(d.git_branch, null);
  // A bare repository's folder names it without the .git suffix; Windows keys are lower-cased.
  assert.equal(repoMissionKey("/synthetic/bare/synthetic-lib.git", "/synthetic/wt", "main", "linux").title, "synthetic-lib (main)");
  const w = repoMissionKey("C:\\Synthetic\\App\\.git", "C:\\Synthetic\\App", "Main", "win32");
  assert.equal(w.key, "git:c:\\synthetic\\app\\.git@Main");
  assert.equal(w.mission_id, missionIdFor(w.key));
  const p = projectMissionKey("prj_synthetic01", "Synthetic Notes");
  assert.deepEqual([p.key, p.title, p.project_id, p.mission_id], ["proj:prj_synthetic01", "Synthetic Notes", "prj_synthetic01", missionIdFor("proj:prj_synthetic01")]);
  const s = slugMissionKey("add-retry-sample-uploader");
  assert.deepEqual([s.key, s.title, s.mission_id], ["slug:add-retry-sample-uploader", "add retry sample uploader", missionIdFor("slug:add-retry-sample-uploader")]);
  for (const k of [g, d, w, p, s]) assert.match(k.mission_id, /^ms_[a-f0-9]{16}$/);
});

test("promptSlug keeps the first four plain words, drops stop words, paths and long tokens, and caps at 40 chars", () => {
  assert.equal(promptSlug("Add a retry to the sample uploader"), "add-retry-sample-uploader");
  assert.equal(promptSlug("Please fix the flaky relay test in /synthetic/relay/test.ts now"), "fix-flaky-relay-test");
  assert.equal(promptSlug("   "), null);
  assert.equal(promptSlug(null), null);
  assert.equal(promptSlug("the and of to"), null);
  const long = promptSlug("internationalization reconfiguration documentation implementation");
  assert.ok(long && long.length <= 40, String(long));
  assert.equal(promptSlug("deploy abcdefghijklmnopqrstuvwxyz0123456789 build"), "deploy-build", "a word longer than 20 chars is dropped");
  assert.equal(promptSlug("email person@example.test about https://example.test/x release"), "email-release");
});

test("promptSlug takes words in any script: Japanese, Chinese, Russian and accented prompts get a slug, each its own", () => {
  // Japanese: "please fix it", one run of letters with no spaces, kept whole.
  assert.equal(promptSlug("\u4fee\u6b63\u3057\u3066\u304f\u3060\u3055\u3044"), "\u4fee\u6b63\u3057\u3066\u304f\u3060\u3055\u3044");
  // Japanese: "fix the login screen bug", then "add tests": two different prompts, two different slugs.
  const ja1 = promptSlug("\u30ed\u30b0\u30a4\u30f3\u753b\u9762\u306e\u30d0\u30b0\u3092\u4fee\u6b63\u3057\u3066");
  const ja2 = promptSlug("\u30c6\u30b9\u30c8\u3092\u8ffd\u52a0\u3057\u3066");
  assert.ok(ja1 && ja2 && ja1 !== ja2, `${ja1} / ${ja2}`);
  // Chinese: "fix the upload retry logic", with a full-width comma between two clauses.
  assert.equal(promptSlug("\u4fee\u590d\u4e0a\u4f20\u91cd\u8bd5\u903b\u8f91\uff0c\u8865\u5145\u6d4b\u8bd5"), "\u4fee\u590d\u4e0a\u4f20\u91cd\u8bd5\u903b\u8f91-\u8865\u5145\u6d4b\u8bd5");
  // Russian: "fix the flaky upload test", lower-cased.
  assert.equal(promptSlug("\u0418\u0441\u043f\u0440\u0430\u0432\u044c \u043d\u0435\u0441\u0442\u0430\u0431\u0438\u043b\u044c\u043d\u044b\u0439 \u0442\u0435\u0441\u0442 \u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0438"),
    "\u0438\u0441\u043f\u0440\u0430\u0432\u044c-\u043d\u0435\u0441\u0442\u0430\u0431\u0438\u043b\u044c\u043d\u044b\u0439-\u0442\u0435\u0441\u0442-\u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0438");
  // Accented Latin keeps its accents, in one spelling whether typed composed or decomposed.
  assert.equal(promptSlug("R\u00e9parer le t\u00e9l\u00e9chargement"), "r\u00e9parer-le-t\u00e9l\u00e9chargement");
  assert.equal(promptSlug("Re\u0301parer le te\u0301le\u0301chargement"), "r\u00e9parer-le-t\u00e9l\u00e9chargement");
  // A sentence with no spaces longer than 20 characters is cut to its first 20; the slug stays within 40 characters.
  assert.equal(promptSlug("\u3042".repeat(30) + " " + "\u3044".repeat(30)), "\u3042".repeat(20));
  assert.equal(promptSlug("\u3042".repeat(30) + " " + "\u3044".repeat(19)), `${"\u3042".repeat(20)}-${"\u3044".repeat(19)}`);
  // Numbers alone, paths and addresses still say nothing.
  assert.equal(promptSlug("\uff11\uff12\uff13 /synthetic/\u4fee\u6b63 person@example.test"), null);
  // Prompts in two scripts are two missions.
  assert.notEqual(slugMissionKey(ja1!).mission_id, slugMissionKey(ja2!).mission_id);
});

test("two worktrees of one repository on one branch share a mission; another branch is another mission", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("synthetic-app", "feature/sample-flow", tmpDir());
  const twin = repo.linked("feature/sample-flow");
  const other = repo.linked("main");
  inFolder(db, "syn-claude-1", repo.main);
  inFolder(db, "syn-codex-1", twin);
  inFolder(db, "syn-ag-1", path.join(other, "src"));
  const a = sessionRow(db, "syn-claude-1")!;
  const b = sessionRow(db, "syn-codex-1")!;
  const c = sessionRow(db, "syn-ag-1")!;
  const key = `git:${real(repo.gitDir)}@feature/sample-flow`;
  assert.equal(a.mission_id, missionIdFor(key));
  assert.equal(b.mission_id, a.mission_id, "the linked worktree on the same branch shares the mission");
  assert.notEqual(c.mission_id, a.mission_id);
  assert.equal(c.mission_id, missionIdFor(`git:${real(repo.gitDir)}@main`));
  assert.equal(getMission(db, a.mission_id!)?.title, "synthetic-app (feature/sample-flow)");
  assert.equal(getMission(db, c.mission_id!)?.title, "synthetic-app (main)");
  assert.equal(missionCount(db), 2);
});

test("detached checkouts of one repository share the (detached) mission", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("synthetic-lib", "main", tmpDir());
  const wt = repo.linked("main");
  repo.setHead(repo.main, "a".repeat(40));
  repo.setHead(wt, "b".repeat(40));
  inFolder(db, "syn-d1", repo.main);
  inFolder(db, "syn-d2", wt);
  const id = missionIdFor(`git:${real(repo.gitDir)}@(detached)`);
  assert.equal(sessionRow(db, "syn-d1")!.mission_id, id);
  assert.equal(sessionRow(db, "syn-d2")!.mission_id, id);
  assert.equal(getMission(db, id)?.title, "synthetic-lib (detached)");
});

test("the id is the same from two database handles and the row is written once, even when both resolvers race", () => {
  const dir = tmpDir();
  const file = path.join(dir, ".align", "align.db");
  const one = openDb(file);
  const two = openDb(file);
  const repo = fakeWorktreeRepo("synthetic-app", "main", dir);
  const ctx = { repo_root: repo.main, git_branch: "main", cwd: repo.main };
  const a = resolveMission(one, ctx, T0);
  const b = resolveMission(two, ctx, T0 + 1);
  assert.equal(a, b);
  assert.equal(a, missionIdFor(`git:${real(repo.gitDir)}@main`));
  assert.equal(missionCount(one), 1);
  // INSERT OR IGNORE: the first writer's row stands; the second changes nothing.
  assert.equal((one.prepare("SELECT created_at FROM missions").get() as { created_at: number }).created_at, T0);
  assert.equal(ensureMission(two, { repo_root: repo.main, git_branch: "main" }, T0 + 2), a);
  assert.equal(missionCount(two), 1);
  one.close();
  two.close();
});

test("a session outside git takes the mission of the project whose folder holds it, with Windows backslash paths too", () => {
  const { db } = tmpDb();
  const notes = path.join(real(tmpDir()), "synthetic-notes");
  fs.mkdirSync(path.join(notes, "drafts"), { recursive: true });
  project(db, "prj_synthetic_notes", "Synthetic Notes", [`${notes}/`]);
  project(db, "prj_synthetic_win", "Synthetic Windows Notes", ["C:\\Synthetic\\Notes\\"]);
  inFolder(db, "syn-notes-1", path.join(notes, "drafts"));
  const id = missionIdFor("proj:prj_synthetic_notes");
  assert.equal(sessionRow(db, "syn-notes-1")!.mission_id, id);
  assert.equal(getMission(db, id)?.title, "Synthetic Notes");
  assert.equal(getMission(db, id)?.project_id, "prj_synthetic_notes");
  const win = missionKeyFor(db, { repo_root: null, git_branch: null, cwd: "C:\\Synthetic\\Notes\\Week 1" }, T0);
  assert.equal(win?.key, "proj:prj_synthetic_win");
  assert.equal(missionKeyFor(db, { repo_root: null, git_branch: null, cwd: "C:\\Synthetic\\Other" }, T0), null);
});

test("the prefix rule matches engine/projects.ts matchPrefix", () => {
  const prefixes = ["/synthetic/work/notes/", "/synthetic/work/notes/deep/", "/synthetic/repo-a", "/", "/Users/", "/synthetic/work/"];
  for (const c of ["/synthetic/work/notes", "/synthetic/work/notes/x", "/synthetic/work/notes/deep/y", "/synthetic/repo-a", "/synthetic/repo-a/sub",
    "/synthetic/work", "/synthetic/other", "/Users/sampleuser", "/"]) {
    assert.equal(missionPrefixMatch(prefixes, c), matchPrefix(prefixes, [c]), c);
  }
});

test("project prefixes are cached for 10 seconds", () => {
  const { db } = tmpDb();
  const ctx = { repo_root: null, git_branch: null, cwd: "/synthetic/cached/folder" };
  assert.equal(missionKeyFor(db, ctx, T0), null);
  project(db, "prj_synthetic_cached", "Synthetic Cached", ["/synthetic/cached/"]);
  assert.equal(missionKeyFor(db, ctx, T0 + 1000), null, "still the cached list");
  assert.equal(missionKeyFor(db, ctx, T0 + MISSION_PROJECT_CACHE_MS + 1)?.key, "proj:prj_synthetic_cached");
});

test("a session outside git gets a slug mission at its first genuine prompt; a wrapper prompt gives none", () => {
  const { db } = tmpDb();
  const folder = path.join(real(tmpDir()), "synthetic-loose");
  fs.mkdirSync(folder);
  inFolder(db, "syn-loose-1", folder);
  assert.equal(sessionRow(db, "syn-loose-1")!.mission_id, null);
  recordPrompt(db, "syn-loose-1", "[Align supervisor message] steer text", T0 + 1000, T0);
  assert.equal(sessionRow(db, "syn-loose-1")!.mission_id, null, "a wrapper is not a goal");
  recordPrompt(db, "syn-loose-1", "Add a retry to the sample uploader", T0 + 2000, T0);
  const id = sessionRow(db, "syn-loose-1")!.mission_id;
  assert.equal(id, missionIdFor(`slug:add-retry-sample-uploader@${folder}`), "outside the home folder the key names the folder");
  assert.equal(getMission(db, id!)?.title, "add retry sample uploader");
  // A later prompt never moves it; a repo session never gets a slug mission.
  recordPrompt(db, "syn-loose-1", "Rewrite the relay documentation", T0 + 3000, T0);
  assert.equal(sessionRow(db, "syn-loose-1")!.mission_id, id);
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  inFolder(db, "syn-repo-1", repo.main);
  const repoMission = sessionRow(db, "syn-repo-1")!.mission_id;
  recordPrompt(db, "syn-repo-1", "Tidy the synthetic changelog", T0 + 4000, T0);
  assert.equal(sessionRow(db, "syn-repo-1")!.mission_id, repoMission);
  assert.equal(missionCount(db), 2);
});

test("an archived slug mission comes back when a new session's first prompt joins it now; a prompt read late does not", () => {
  const { db } = tmpDb();
  const folder = path.join(real(tmpDir()), "synthetic-loose-archive");
  fs.mkdirSync(folder);
  inFolder(db, "syn-slug-1", folder);
  recordPrompt(db, "syn-slug-1", "Add a retry to the sample uploader", T0 + 1000, T0);
  const id = sessionRow(db, "syn-slug-1")!.mission_id!;
  assert.ok(id);
  assert.equal(archiveMission(db, id, T0 + 2000), true);
  // A session whose first prompt is history read late joins the mission and leaves it archived.
  inFolder(db, "syn-slug-old", folder, 3);
  recordPrompt(db, "syn-slug-old", "Add a retry to the sample uploader", T0 - 120 * MIN, T0 + 3000);
  assert.equal(sessionRow(db, "syn-slug-old")!.mission_id, id);
  assert.equal(getMission(db, id)?.status, "archived");
  // A new session in the same folder whose first prompt is happening now brings it back to the list.
  inFolder(db, "syn-slug-2", folder, 4);
  recordPrompt(db, "syn-slug-2", "add a retry to the sample uploader!", T0 + 4000, T0 + 4000);
  assert.equal(sessionRow(db, "syn-slug-2")!.mission_id, id);
  assert.equal(getMission(db, id)?.status, "active");
});

test("missionForFolder finds a folder's mission through a link to it and from a folder inside it, but never climbs to the home folder", () => {
  const { db } = tmpDb();
  const base = real(tmpDir());
  const folder = path.join(base, "synthetic-notes");
  fs.mkdirSync(path.join(folder, "drafts", "2026"), { recursive: true });
  inFolder(db, "syn-notes", folder);
  recordPrompt(db, "syn-notes", "Sort the synthetic meeting notes", T0 + 1000, T0);
  const id = sessionRow(db, "syn-notes")!.mission_id!;
  assert.ok(id);
  const now = T0 + 5000;
  assert.equal(missionForFolder(db, folder, now)?.mission_id, id, "the folder itself");
  // The folder through a link (as /tmp is to /private/tmp on macOS), and a folder inside it, in both spellings.
  const link = path.join(base, "notes-link");
  fs.symlinkSync(folder, link, "dir");
  for (const f of [link, path.join(folder, "drafts", "2026"), path.join(link, "drafts")]) assert.equal(missionForFolder(db, f, now)?.mission_id, id, f);
  // The nearest folder wins: a session in drafts/ is that folder's mission, not the parent's.
  inFolder(db, "syn-drafts", path.join(folder, "drafts"), 2);
  recordPrompt(db, "syn-drafts", "Rewrite the synthetic draft outline", T0 + 2000, T0);
  const drafts = sessionRow(db, "syn-drafts")!.mission_id!;
  assert.notEqual(drafts, id);
  assert.equal(missionForFolder(db, path.join(folder, "drafts", "2026"), now)?.mission_id, drafts);
  assert.equal(missionForFolder(db, folder, now)?.mission_id, id);
  // A session in the home folder is not the mission of every folder below it.
  const home = os.homedir();
  const below = path.join(home, "synthetic-unrelated", "deep");
  fs.mkdirSync(below, { recursive: true });
  inFolder(db, "syn-home", home, 3);
  recordPrompt(db, "syn-home", "Plan the synthetic week", T0 + 3000, T0);
  assert.ok(sessionRow(db, "syn-home")!.mission_id);
  assert.equal(missionForFolder(db, below, now), null);
  // Past the lookback window nothing is found.
  assert.equal(missionForFolder(db, link, T0 + 8 * DAY), null);
});

// A Windows machine, seen from any host: these folders are never read from disk (no realpath across platforms).
const WIN: FolderSys = { platform: "win32", home: "C:\\Users\\SyntheticUser" };

test("on Windows a slug mission's folder is compared without case and the home folder keeps the plain slug key", () => {
  assert.equal(canonicalFolder("C:\\Work\\Synthetic-Notes\\", WIN), "c:\\work\\synthetic-notes");
  const a = slugMissionKey("sort-synthetic-notes", "C:\\Work\\Synthetic-Notes", WIN);
  const b = slugMissionKey("sort-synthetic-notes", "c:\\work\\SYNTHETIC-NOTES\\", WIN);
  assert.equal(a.key, "slug:sort-synthetic-notes@c:\\work\\synthetic-notes");
  assert.equal(b.mission_id, a.mission_id, "one folder in two spellings is one mission");
  for (const home of ["C:\\Users\\SyntheticUser", "c:\\users\\syntheticuser\\"]) {
    assert.equal(slugMissionKey("sort-synthetic-notes", home, WIN).key, "slug:sort-synthetic-notes", home);
  }
  // The same slug in a folder on another drive is another mission.
  assert.notEqual(slugMissionKey("sort-synthetic-notes", "D:\\Work\\Synthetic-Notes", WIN).mission_id, a.mission_id);
});

test("on Windows missionForFolder climbs case-folded folders and stops at the home folder, at C:\\Users and at the drive root", () => {
  const { db } = tmpDb();
  const now = T0 + HOUR;
  const at = (session_id: string, cwd: string, title: string) => {
    const mission_id = missionIdFor(`slug:${title}`);
    seedMission(db, { mission_id, title, repo_root: null, git_branch: null });
    seedSession(db, { session_id, harness: "codex", mission_id, repo_root: null, git_branch: null, workstream_id: `${title}@nogit`, cwd, started_at: now - 10 * MIN, last_active_at: now - MIN });
    return mission_id;
  };
  const notes = at("win-notes", "C:\\Users\\SyntheticUser\\Projects\\Synthetic-Notes", "win-notes");
  at("win-home", "C:\\Users\\SyntheticUser", "win-home");
  at("win-users", "C:\\Users", "win-users");
  at("win-root", "C:\\", "win-root");
  // A folder below the session's folder, in another case: found.
  assert.equal(missionForFolder(db, "c:\\users\\syntheticuser\\PROJECTS\\synthetic-notes\\drafts", now, null, WIN)?.mission_id, notes);
  // Below the home folder, C:\\Users or the drive root, but in no session's folder: nothing.
  for (const f of ["C:\\Users\\SyntheticUser\\Unrelated\\Deep", "C:\\Users\\OtherAccount\\Work", "C:\\Data\\Synthetic"]) {
    assert.equal(missionForFolder(db, f, now, null, WIN), null, f);
  }
  // The chain itself: every step lower-cased, ending before the home folder.
  assert.deepEqual([...folderChain("C:\\Users\\SyntheticUser\\Projects\\Synthetic-Notes", WIN).keys()], [
    "c:\\users\\syntheticuser\\projects\\synthetic-notes",
    "c:\\users\\syntheticuser\\projects",
  ]);
});

test("two unrelated folders whose first prompts start alike get two missions; the home folder keeps the plain slug key", () => {
  const { db } = tmpDb();
  const base = real(tmpDir());
  const a = path.join(base, "synthetic-invoices");
  const b = path.join(base, "synthetic-notes");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  inFolder(db, "syn-a", a);
  inFolder(db, "syn-b", b);
  recordPrompt(db, "syn-a", "Run the tests", T0 + 1000, T0);
  recordPrompt(db, "syn-b", "run the tests!", T0 + 2000, T0);
  const ma = sessionRow(db, "syn-a")!.mission_id;
  const mb = sessionRow(db, "syn-b")!.mission_id;
  assert.ok(ma && mb);
  assert.notEqual(ma, mb, "one prompt slug, two folders, two missions");
  assert.equal(ma, missionIdFor(`slug:run-tests@${a}`));
  assert.equal(getMission(db, ma!)?.title, "run tests");
  assert.equal(getMission(db, mb!)?.title, "run tests");
  // A link to a folder is the same folder.
  const link = path.join(base, "synthetic-invoices-link");
  fs.symlinkSync(a, link);
  assert.equal(missionKeyFor(db, { repo_root: null, git_branch: null, cwd: link, session_goal: "Run the tests" }, T0)?.mission_id, ma);
  // The home folder (and a session with no folder) keeps "slug:<slug>".
  assert.equal(missionKeyFor(db, { repo_root: null, git_branch: null, cwd: os.homedir(), session_goal: "Run the tests" }, T0)?.key, "slug:run-tests");
  assert.equal(missionKeyFor(db, { repo_root: null, git_branch: null, cwd: null, session_goal: "Run the tests" }, T0)?.key, "slug:run-tests");
});

test("the home folder with no prompt has no mission, and no title ever shows the home folder's name", () => {
  const { db } = tmpDb();
  const home = os.homedir();
  const name = path.basename(home);
  inFolder(db, "syn-home-1", home);
  assert.equal(sessionRow(db, "syn-home-1")!.mission_id, null);
  recordPrompt(db, "syn-home-1", `Clean up ${home}/synthetic-downloads for ${name} and archive notes`, T0 + 1000, T0);
  const id = sessionRow(db, "syn-home-1")!.mission_id;
  assert.ok(id);
  const title = getMission(db, id)!.title;
  assert.ok(!title.toLowerCase().includes(name.toLowerCase()), title);
  assert.equal(promptSlug(name), null);
  assert.ok(!repoMissionKey(path.join(home, ".git"), home, "main", "linux").title.toLowerCase().includes(name.toLowerCase()));
  assert.equal(projectMissionKey("prj_synthetic_home", name).title, "project");
  for (const r of db.prepare("SELECT title FROM missions").all() as { title: string }[]) assert.ok(!r.title.toLowerCase().includes(name.toLowerCase()), r.title);
});

test("a session in a plain folder resolves on every event but never reads the live lanes; a folder under <name>.worktrees does", () => {
  const { db } = tmpDb();
  const plain = fs.realpathSync(tmpDir("align-mc-plain-"));
  // A live lane elsewhere on the machine: the plain folder can never match it.
  seedMission(db, { mission_id: "ms_00001111aaaabbbb", title: "relay-refactor", repo_root: "/synthetic/relay-refactor" });
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at)
    VALUES ('ln_relay-a', 'ms_00001111aaaabbbb', '/synthetic/relay-refactor', '/synthetic/relay-refactor.worktrees/relay-a', 'lane/relay-a', 'main', 24100, 24109, '[]', NULL, NULL, 'active', ?, ?)`).run(T0, T0);
  let laneQueries = 0;
  const methods = ["run", "get", "all", "iterate"] as const;
  const originals = methods.map((m) => StatementSync.prototype[m]);
  methods.forEach((m, i) => {
    (StatementSync.prototype as any)[m] = function (this: StatementSync, ...args: unknown[]) {
      if (/\bFROM lanes\b/.test(this.sourceSQL)) laneQueries++;
      return (originals[i] as any).apply(this, args);
    };
  });
  const before = { ...missionCounters };
  try {
    for (let i = 0; i < 20; i++) inFolder(db, "syn-plain-1", plain, i);
  } finally {
    methods.forEach((m, i) => ((StatementSync.prototype as any)[m] = originals[i]));
  }
  assert.ok(missionCounters.resolves - before.resolves >= 20, "no mission, so every event resolves");
  assert.equal(missionCounters.laneLookups - before.laneLookups, 0, "and none of them reads the live lanes");
  assert.equal(laneQueries, 0);
  // The prefilter keeps every folder a lane can hold, in either separator and any case.
  for (const f of ["/synthetic/relay-refactor.worktrees/relay-a", "/synthetic/relay-refactor.worktrees/relay-a/src", "C:\\code\\Relay.WORKTREES\\relay-a", "/synthetic/X.Worktrees/y"]) assert.ok(mayBeInLane(f), f);
  for (const f of ["/synthetic/relay-refactor", "/synthetic/worktrees/relay-a", "/synthetic/relay.worktrees-old/a", "C:\\code\\relay"]) assert.equal(mayBeInLane(f), false, f);
  // A session inside the lane's folder still finds the lane's mission.
  assert.equal(resolveMission(db, { repo_root: null, git_branch: null, cwd: "/synthetic/relay-refactor.worktrees/relay-a/src" }, T0), "ms_00001111aaaabbbb");
  assert.equal(missionCounters.laneLookups - before.laneLookups, 1);
});

test("100 events of one session resolve its mission once and add no mission or project query after the first", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  const before = missionCounters.resolves;
  inFolder(db, "syn-hot-1", repo.main, 0);
  assert.equal(missionCounters.resolves - before, 1);
  let missionQueries = 0;
  const methods = ["run", "get", "all", "iterate"] as const;
  const originals = methods.map((m) => StatementSync.prototype[m]);
  methods.forEach((m, i) => {
    (StatementSync.prototype as any)[m] = function (this: StatementSync, ...args: unknown[]) {
      if (/\b(missions|projects)\b/.test(this.sourceSQL)) missionQueries++;
      return (originals[i] as any).apply(this, args);
    };
  });
  try {
    for (let i = 1; i < 100; i++) inFolder(db, "syn-hot-1", repo.main, i);
  } finally {
    methods.forEach((m, i) => ((StatementSync.prototype as any)[m] = originals[i]));
  }
  assert.equal(missionCounters.resolves - before, 1, "resolved once over 100 events");
  assert.equal(missionQueries, 0);
  assert.equal(missionCount(db), 1);
});

test("the watcher rebinds a session's mission when its branch changes", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  inFolder(db, "syn-watch-1", repo.main);
  assert.equal(sessionRow(db, "syn-watch-1")!.mission_id, missionIdFor(`git:${real(repo.gitDir)}@main`));
  repo.setHead(repo.main, "feature/sample-flow");
  const r = watchOnce(db, [], T0 + 1000);
  assert.equal(r.branch_changes, 1);
  const row = sessionRow(db, "syn-watch-1")!;
  assert.equal(row.git_branch, "feature/sample-flow");
  assert.equal(row.mission_id, missionIdFor(`git:${real(repo.gitDir)}@feature/sample-flow`));
  assert.equal(getMission(db, row.mission_id!)?.title, "synthetic-app (feature/sample-flow)");
});

test("an archived mission comes back to the list when a new session starts on it or one of its sessions resumes; history read late does not", () => {
  const { db } = tmpDb();
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  inFolder(db, "syn-arch-1", repo.main);
  const id = sessionRow(db, "syn-arch-1")!.mission_id!;
  assert.equal(archiveMission(db, id, T0 + 1), true);
  // An old event read late (a backlog import) joins the mission but leaves it archived.
  put(db, { session_id: "syn-arch-old", cwd: repo.main, repo_root: undefined, git_branch: undefined, at: T0 - 2 * HOUR, kind: "file_read", target: `${repo.main}/old.ts` });
  assert.equal(sessionRow(db, "syn-arch-old")!.mission_id, id);
  assert.equal(getMission(db, id)?.status, "archived");
  // The session that was running when the person archived it keeps working: still archived.
  inFolder(db, "syn-arch-1", repo.main, 1);
  assert.equal(getMission(db, id)?.status, "archived");
  // A new session on the same repository and branch: the mission id is the same, and the mission is listed again.
  inFolder(db, "syn-arch-2", repo.main, 2);
  assert.equal(getMission(db, id)?.status, "active");
  assert.deepEqual(listMissions(db, { since: T0 - DAY }, T0 + 5000).map((m) => m.mission_id), [id]);
  // Archived again; then one of its sessions that had gone idle resumes.
  assert.equal(archiveMission(db, id, T0 + 10_000), true);
  db.prepare("UPDATE sessions SET status = 'idle', idle_since = ? WHERE session_id = 'syn-arch-1'").run(T0 + 10_000);
  inFolder(db, "syn-arch-1", repo.main, 20);
  assert.equal(getMission(db, id)?.status, "active");
  // A live session the watcher moves onto an archived branch mission brings that one back too.
  const flow = resolveMission(db, { repo_root: repo.main, git_branch: "feature/sample-flow", cwd: null }, T0)!;
  assert.equal(archiveMission(db, flow, T0 + 20_000), true);
  repo.setHead(repo.main, "feature/sample-flow");
  assert.ok(watchOnce(db, [], T0 + 30_000).branch_changes >= 1);
  assert.equal(sessionRow(db, "syn-arch-2")!.mission_id, flow);
  assert.equal(getMission(db, flow)?.status, "active");
});

test("the backfill gives missions in slices of 50 (50, 50, 20, then 0) to sessions active in the last 7 days", () => {
  const { db } = tmpDb();
  const now = T0;
  for (let i = 0; i < 120; i++) seedSession(db, { session_id: `syn-old-${String(i).padStart(3, "0")}`, last_active_at: now - i * MIN, started_at: now - DAY });
  seedSession(db, { session_id: "syn-ancient", last_active_at: now - 8 * DAY, started_at: now - 9 * DAY });
  assert.deepEqual([backfillMissionSlice(db, now, 50), backfillMissionSlice(db, now, 50), backfillMissionSlice(db, now, 50), backfillMissionSlice(db, now, 50)], [50, 50, 20, 0]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE mission_id IS NULL").get() as { n: number }).n, 1, "only the session older than 7 days");
  assert.equal(sessionRow(db, "syn-ancient")!.mission_id, null);
  assert.equal(missionCount(db), 1, "all of them work in one synthetic repository on main");
});

test("sessions that resolve to nothing never starve the backfill", () => {
  const { db } = tmpDb();
  const now = T0;
  for (let i = 0; i < 60; i++) seedSession(db, { session_id: `syn-none-${String(i).padStart(2, "0")}`, repo_root: null, git_branch: null, cwd: null, last_active_at: now - i * 1000 });
  for (let i = 0; i < 10; i++) seedSession(db, { session_id: `syn-some-${i}`, last_active_at: now - 2 * HOUR - i * 1000 });
  assert.equal(backfillMissionSlice(db, now, 50), 0);
  assert.equal(backfillMissionSlice(db, now, 50), 10);
  assert.equal(backfillMissionSlice(db, now, 50), 0);
});

test("listMissions counts live and total sessions per harness; archive hides a mission unless asked for", () => {
  const { db } = tmpDb();
  const now = T0;
  const a = resolveMission(db, { repo_root: "/synthetic/relay-refactor", git_branch: "main", cwd: null }, now)!;
  const b = resolveMission(db, { repo_root: "/synthetic/sample-uploader", git_branch: "main", cwd: null }, now)!;
  seedSession(db, { session_id: "syn-a-claude", harness: "claude-code", mission_id: a, last_active_at: now - MIN });
  seedSession(db, { session_id: "syn-a-codex", harness: "codex", mission_id: a, status: "idle", last_active_at: now - 2 * MIN });
  seedSession(db, { session_id: "syn-a-codex-old", harness: "codex", mission_id: a, status: "idle", last_active_at: now - 2 * DAY });
  seedSession(db, { session_id: "syn-a-ended", harness: "codex", mission_id: a, status: "ended", last_active_at: now - 3 * MIN });
  seedSession(db, { session_id: "syn-b-ag", harness: "antigravity", mission_id: b, last_active_at: now - 10 * MIN });
  const list = listMissions(db, { since: now - 3 * DAY }, now);
  assert.deepEqual(list.map((m) => m.mission_id), [a, b], "newest activity first");
  assert.deepEqual(list[0].sessions, [{ harness: "claude-code", live: 1, total: 1 }, { harness: "codex", live: 1, total: 3 }]);
  assert.equal(list[0].last_active_at, now - MIN);
  assert.deepEqual(listMissions(db, { since: now - 3 * DAY, limit: 1 }, now).map((m) => m.mission_id), [a]);
  assert.deepEqual(missionSessions(db, a, null, now).map((s) => s.session_id), ["syn-a-claude", "syn-a-codex"]);
  assert.deepEqual(missionSessions(db, a, "Claude", now).map((s) => s.session_id), ["syn-a-claude"]);
  assert.deepEqual(missionSessions(db, a, "unknown-harness", now), []);
  assert.equal(missionForSession(db, "syn-b-ag"), b);
  assert.equal(missionForSession(db, "syn-missing"), null);
  assert.equal(archiveMission(db, a, now + 1), true);
  assert.equal(getMission(db, a)?.status, "archived");
  assert.deepEqual(listMissions(db, { since: now - 3 * DAY }, now).map((m) => m.mission_id), [b]);
  assert.deepEqual(listMissions(db, { since: now - 3 * DAY, includeArchived: true }, now).map((m) => m.mission_id), [a, b]);
  assert.equal(archiveMission(db, "ms_0000000000000000", now), false);
  assert.equal(getMission(db, "not-an-id"), null);
  // touchMission bumps updated_at forward only.
  assert.equal(touchMission(db, b, now + 5000), true);
  assert.equal(touchMission(db, b, now + 1000), false);
  assert.equal(getMission(db, b)?.updated_at, now + 5000);
});

test("normalizeHarness maps aliases in any case and refuses unknown names", () => {
  const cases: [string, string | null][] = [
    ["claude", "claude-code"], ["Claude-Code", "claude-code"], ["CLAUDE", "claude-code"], ["codex", "codex"], ["Codex", "codex"],
    ["gemini", "gemini-cli"], ["Gemini-CLI", "gemini-cli"], ["antigravity", "antigravity"], ["cursor", "cursor"], ["OpenCode", "opencode"],
    ["synthetic-test", null], ["", null], ["claude code", null],
  ];
  for (const [input, want] of cases) assert.equal(normalizeHarness(input), want, input);
  assert.equal(normalizeHarness(null), null);
});

test("gitCommonDirFor finds the realpath of the shared .git from a linked worktree and its subfolders, cached 10 s", () => {
  const base = tmpDir();
  const repo = fakeWorktreeRepo("synthetic-app", "main", base);
  const wt = repo.linked("feature/sample-flow");
  fs.mkdirSync(path.join(wt, "src", "deep"), { recursive: true });
  const want = real(repo.gitDir);
  assert.equal(gitCommonDirFor(repo.main), want);
  assert.equal(gitCommonDirFor(wt), want);
  assert.equal(gitCommonDirFor(path.join(wt, "src", "deep")), want);
  assert.equal(readHead(repo.worktreeGitDir(wt)).branch, "feature/sample-flow");
  const loose = path.join(base, "synthetic-loose");
  fs.mkdirSync(loose);
  assert.equal(gitCommonDirFor(loose, T0), null);
  fs.mkdirSync(path.join(loose, ".git"));
  assert.equal(gitCommonDirFor(loose, T0 + 5000), null, "the cached answer");
  assert.equal(gitCommonDirFor(loose, T0 + 10_001), real(path.join(loose, ".git")));
  clearCommonDirCache();
  assert.equal(gitCommonDirFor(null), null);
});

test("headSha reads a loose ref, a packed ref, a detached HEAD, and never guesses", () => {
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  const wt = repo.linked("feature/sample-flow");
  const loose = "1".repeat(40);
  const packed = "2".repeat(40);
  assert.equal(headSha(repo.main), null, "no ref yet");
  repo.setRef("main", loose);
  assert.equal(headSha(repo.main), loose);
  repo.setRef("feature/sample-flow", packed, { packed: true });
  assert.equal(headSha(wt), packed, "a linked worktree reads packed-refs in the common dir");
  repo.setRef("feature/sample-flow", "3".repeat(40));
  assert.equal(headSha(wt), "3".repeat(40), "a loose ref wins over packed-refs");
  repo.setHead(repo.main, "4".repeat(40));
  assert.equal(headSha(repo.main), "4".repeat(40));
  fs.writeFileSync(path.join(repo.gitDir, "HEAD"), "ref: refs/heads/../../escape\n");
  assert.equal(headSha(repo.main), null);
  fs.writeFileSync(path.join(repo.gitDir, "HEAD"), "garbage\n");
  assert.equal(headSha(repo.main), null);
  assert.equal(headSha(path.join(tmpDir(), "missing")), null);
});

/** A loose commit object like git writes one (zlib of "commit <len>\0<body>"). Returns its synthetic sha. */
function writeCommit(commonDir: string, sha: string, subject: string, whenMs: number): void {
  const body = `tree ${"0".repeat(40)}\nauthor Synthetic <person@example.test> ${Math.floor(whenMs / 1000)} +0000\ncommitter Synthetic <person@example.test> ${Math.floor(whenMs / 1000)} +0000\n\n${subject}\n`;
  const raw = Buffer.concat([Buffer.from(`commit ${Buffer.byteLength(body)}\0`), Buffer.from(body)]);
  const dir = path.join(commonDir, "objects", sha.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sha.slice(2)), zlib.deflateSync(raw));
}

test("outcomes headCommit still reads HEAD's commit through the common dir, from the main checkout and a linked worktree", () => {
  const repo = fakeWorktreeRepo("synthetic-app", "main", tmpDir());
  const wt = repo.linked("feature/sample-flow");
  const at = T0;
  const mainSha = "a1".repeat(20);
  const wtSha = "b2".repeat(20);
  repo.setRef("main", mainSha);
  repo.setRef("feature/sample-flow", wtSha, { packed: true });
  writeCommit(repo.gitDir, mainSha, "Synthetic: main commit", at);
  writeCommit(repo.gitDir, wtSha, "Synthetic: worktree commit", at);
  assert.deepEqual(headCommit(repo.main, at), { sha: mainSha, subject: "Synthetic: main commit", stat: null, branch: "main", at });
  assert.deepEqual(headCommit(wt, at), { sha: wtSha, subject: "Synthetic: worktree commit", stat: null, branch: "feature/sample-flow", at });
  assert.equal(headCommit(wt, at + 11 * MIN), null, "a commit made more than 10 minutes from the event is not credited");
  assert.equal(headCommit(null, at), null);
  // A linked worktree whose common dir is gone gives null, as before.
  const broken = repo.linked("main");
  fs.writeFileSync(path.join(repo.worktreeGitDir(broken), "commondir"), "../../../synthetic-missing\n");
  clearCommonDirCache();
  clearRepoCache();
  assert.equal(headCommit(broken, at), null);
});
