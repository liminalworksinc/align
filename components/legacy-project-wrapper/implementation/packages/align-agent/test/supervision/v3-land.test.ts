// Landing a change: clean applies with undo, branch fallback, and the checks that keep both inside the repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UNDO_KEEP_MS, applyToWorkingTree, branchSlug, conflictsWithWorkingTree, expireUndo, landAsBranch, pathBlocked, safeRepoPath, undoLast } from "../../src/supervision/v3/land.ts";
import type { FileChange } from "../../src/supervision/v3/land.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "align-v3-land-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const NOW = Date.parse("2026-12-04T10:00:00.000Z");
const b = (text: string) => Buffer.from(text);
let n = 0;

// Every repository here is synthetic test data, created in a temporary directory.
function repo(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, `repo-${n++}-`)));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Synthetic Tester");
  git("config", "user.email", "synthetic@example.invalid");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const home = fs.mkdtempSync(path.join(scratch, "home-"));
  return { root, git, home, db: openV3Store(home), base: git("rev-parse", "HEAD") };
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const refusal = (code: string) => (err: unknown) => err instanceof V3Refusal && err.code === code;

test("repository paths: relative, normalized, never inside .git", () => {
  for (const ok of ["a.ts", "src/a.ts", "a b/c-d_e.f", ".github/workflows/ci.yml", ".gitignore"]) assert.equal(safeRepoPath(ok), true, ok);
  for (const bad of ["", "/etc/passwd", "../a", "a/../b", "a//b", "./a", ".git/config", ".GIT/hooks/pre-commit", "a/.git/x", "a\\b", "C:/x", "a\0b"]) {
    assert.equal(safeRepoPath(bad), false, JSON.stringify(bad));
  }
});

test("a clean change is written to the working tree and git diff shows exactly the patch", () => {
  const r = repo({ "src/a.ts": "one\n", "src/b.ts": "two\n", "keep.txt": "keep\n", "tool.sh": "#!/bin/sh\n" });
  const changes: FileChange[] = [
    { path: "src/a.ts", before: b("one\n"), after: b("ONE\n"), exec: false },
    { path: "src/b.ts", before: b("two\n"), after: null, exec: false },
    { path: "docs/new/c.md", before: null, after: b("new\n"), exec: false },
  ];
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), []);
  const head = r.git("rev-parse", "HEAD");
  const applied = applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_test", changes, now: NOW });
  assert.deepEqual(applied.files, ["src/a.ts", "src/b.ts", "docs/new/c.md"]);
  assert.equal(read(r.root, "src/a.ts"), "ONE\n");
  assert.equal(fs.existsSync(path.join(r.root, "src/b.ts")), false);
  assert.equal(read(r.root, "docs/new/c.md"), "new\n");
  // Nothing staged, HEAD unmoved, untouched files untouched, no temporary files left.
  assert.equal(r.git("rev-parse", "HEAD"), head);
  assert.equal(r.git("diff", "--cached", "--name-only"), "");
  assert.equal(r.git("status", "--porcelain"), "M src/a.ts\n D src/b.ts\n?? docs/"); // the helper trims the leading space
  assert.equal(read(r.root, "keep.txt"), "keep\n");
  assert.deepEqual(fs.readdirSync(path.join(r.root, "src")), ["a.ts"]);

  const undone = undoLast(r.db, r.home, r.root, NOW + 1000);
  assert.deepEqual([...undone.restored].sort(), ["docs/new/c.md", "src/a.ts", "src/b.ts"]);
  assert.deepEqual(undone.not_restored, []);
  assert.equal(r.git("status", "--porcelain"), "");
  assert.equal(fs.existsSync(path.join(r.root, "docs")), false, "directories the apply created are removed");
  assert.equal(fs.existsSync(path.join(r.home, "undo", applied.undoId)), false);
  assert.throws(() => undoLast(r.db, r.home, r.root, NOW + 2000), refusal("nothing_to_undo"));
});

test("file modes: existing permissions are kept and the executable bit follows the change", () => {
  const r = repo({ "run.sh": "#!/bin/sh\necho 1\n", "plain.txt": "x\n" });
  fs.chmodSync(path.join(r.root, "run.sh"), 0o750);
  fs.chmodSync(path.join(r.root, "plain.txt"), 0o600);
  applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_test", now: NOW, changes: [
    { path: "run.sh", before: b("#!/bin/sh\necho 1\n"), after: b("#!/bin/sh\necho 2\n"), exec: true },
    { path: "plain.txt", before: b("x\n"), after: b("y\n"), exec: false },
    { path: "new.sh", before: null, after: b("#!/bin/sh\n"), exec: true },
  ] });
  const mode = (rel: string) => fs.statSync(path.join(r.root, rel)).mode & 0o777;
  assert.equal(mode("run.sh"), 0o750);
  assert.equal(mode("plain.txt"), 0o600);
  assert.equal(mode("new.sh"), 0o755);
  undoLast(r.db, r.home, r.root, NOW + 1);
  assert.equal(mode("run.sh"), 0o750);
  assert.equal(read(r.root, "run.sh"), "#!/bin/sh\necho 1\n");
});

test("a file edited since the snapshot is a conflict and nothing is written", () => {
  const r = repo({ "a.ts": "one\n", "b.ts": "two\n" });
  const changes: FileChange[] = [
    { path: "a.ts", before: b("one\n"), after: b("ONE\n"), exec: false },
    { path: "b.ts", before: b("two\n"), after: b("TWO\n"), exec: false },
    { path: "c.ts", before: null, after: b("three\n"), exec: false },
  ];
  fs.writeFileSync(path.join(r.root, "b.ts"), "edited by the person\n");
  fs.writeFileSync(path.join(r.root, "c.ts"), "appeared meanwhile\n");
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), ["b.ts", "c.ts"]);
  assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_test", changes, now: NOW }), refusal("apply_failed"));
  assert.equal(read(r.root, "a.ts"), "one\n");
  assert.equal(read(r.root, "b.ts"), "edited by the person\n");
  assert.equal((r.db.prepare("SELECT count(*) AS n FROM v3_undo").get() as { n: number }).n, 0);
});

test("nothing is written through a symlink, a .git path or a path that leaves the repository", () => {
  const r = repo({ "a.ts": "one\n" });
  const outside = fs.mkdtempSync(path.join(scratch, "outside-"));
  fs.writeFileSync(path.join(outside, "victim.txt"), "safe\n");
  fs.symlinkSync(outside, path.join(r.root, "link"));
  fs.symlinkSync(path.join(outside, "victim.txt"), path.join(r.root, "filelink"));
  const attempts: FileChange[] = [
    { path: "link/victim.txt", before: b("safe\n"), after: b("owned\n"), exec: false },
    { path: "link/new.txt", before: null, after: b("owned\n"), exec: false },
    { path: "filelink", before: b("safe\n"), after: b("owned\n"), exec: false },
    { path: "../escape.txt", before: null, after: b("owned\n"), exec: false },
    { path: ".git/hooks/pre-commit", before: null, after: b("#!/bin/sh\n"), exec: true },
    { path: ".GIT/config", before: null, after: b("x"), exec: false },
  ];
  assert.deepEqual(conflictsWithWorkingTree(r.root, attempts), attempts.map(a => a.path));
  for (const attempt of attempts) {
    assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_test", changes: [attempt], now: NOW }), refusal("apply_failed"), attempt.path);
    assert.equal(pathBlocked(r.root, attempt.path), true, attempt.path);
  }
  // A branch is objects and one ref, so it never writes through a path. Unsafe paths are still refused outright.
  for (const attempt of attempts.slice(3)) {
    assert.throws(() => landAsBranch({ repoRoot: r.root, baseCommit: r.base, overlay: [], changes: [attempt], slug: "x-0000", subject: "x", tmpDir: path.join(r.home, "tmp") }),
      refusal("patch_out_of_scope"), attempt.path);
  }
  assert.equal(pathBlocked(r.root, "a.ts"), false);
  assert.equal(pathBlocked(r.root, "not/there/yet.ts"), false);
  assert.equal(fs.readFileSync(path.join(outside, "victim.txt"), "utf8"), "safe\n");
  assert.deepEqual(fs.readdirSync(outside), ["victim.txt"]);
  assert.equal(fs.existsSync(path.join(r.root, ".git/hooks/pre-commit")), false);
  assert.equal(fs.existsSync(path.join(path.dirname(r.root), "escape.txt")), false);
});

test("a file saved while the change is being written is not overwritten, and what was written is put back", () => {
  const r = repo({ "a.ts": "a\n", "b.ts": "b\n" });
  const changes: FileChange[] = [
    { path: "a.ts", before: b("a\n"), after: b("A\n"), exec: false },
    { path: "b.ts", before: b("b\n"), after: b("B\n"), exec: false },
    { path: "made/c.ts", before: null, after: b("C\n"), exec: false },
  ];
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), [], "clean when the caller looked");
  const rename = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to) === path.join(r.root, "a.ts") && read(r.root, "a.ts") === "A\n") fs.writeFileSync(path.join(r.root, "b.ts"), "saved by the person\n");
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_1", changes, now: NOW }),
      (err: unknown) => err instanceof V3Refusal && err.code === "apply_failed" && /This file changed while the change was being written: b\.ts/.test(err.message));
  } finally { fs.renameSync = rename; }
  assert.equal(read(r.root, "a.ts"), "a\n", "the file already written holds what it held before");
  assert.equal(read(r.root, "b.ts"), "saved by the person\n");
  assert.equal(fs.existsSync(path.join(r.root, "made")), false, "nothing after the changed file was written");
  assert.throws(() => undoLast(r.db, r.home, r.root, NOW), refusal("nothing_to_undo"));
});

test("a link that appears where a folder is about to be made is never written through", () => {
  const r = repo({ "a.ts": "a\n" });
  const outside = fs.mkdtempSync(path.join(scratch, "outside-"));
  const changes: FileChange[] = [
    { path: "a.ts", before: b("a\n"), after: b("A\n"), exec: false },
    { path: "sub/new.ts", before: null, after: b("planted\n"), exec: false },
  ];
  const rename = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to) === path.join(r.root, "a.ts") && !fs.existsSync(path.join(r.root, "sub"))) fs.symlinkSync(outside, path.join(r.root, "sub"));
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_1", changes, now: NOW }), refusal("apply_failed"));
  } finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readdirSync(outside), [], "nothing was written outside the repository");
  assert.equal(read(r.root, "a.ts"), "a\n");
});

test("undo restores only files that still hold what Align wrote, and says which it left", () => {
  const r = repo({ "a.ts": "one\n", "b.ts": "two\n", "c.ts": "three\n" });
  applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_test", now: NOW, changes: [
    { path: "a.ts", before: b("one\n"), after: b("ONE\n"), exec: false },
    { path: "b.ts", before: b("two\n"), after: b("TWO\n"), exec: false },
    { path: "c.ts", before: b("three\n"), after: b("THREE\n"), exec: false },
  ] });
  fs.writeFileSync(path.join(r.root, "b.ts"), "TWO\nplus my edit\n");
  fs.writeFileSync(path.join(r.root, "c.ts"), "three\n"); // already put back by hand
  const undone = undoLast(r.db, r.home, r.root, NOW + 1);
  assert.deepEqual([...undone.restored].sort(), ["a.ts", "c.ts"]);
  assert.deepEqual(undone.not_restored, [{ path: "b.ts", reason: "it was edited after Align wrote it" }]);
  assert.equal(read(r.root, "a.ts"), "one\n");
  assert.equal(read(r.root, "b.ts"), "TWO\nplus my edit\n");
});

test("undo acts on the most recent apply of this repository only, and entries expire after seven days", () => {
  const one = repo({ "a.ts": "one\n" });
  const other = repo({ "a.ts": "other\n" });
  applyToWorkingTree(one.db, one.home, { repoRoot: one.root, conversationId: "c_1", now: NOW, changes: [{ path: "a.ts", before: b("one\n"), after: b("v2\n"), exec: false }] });
  applyToWorkingTree(one.db, one.home, { repoRoot: one.root, conversationId: "c_2", now: NOW + 10, changes: [{ path: "a.ts", before: b("v2\n"), after: b("v3\n"), exec: false }] });
  assert.throws(() => undoLast(one.db, one.home, other.root, NOW + 20), refusal("nothing_to_undo"));
  undoLast(one.db, one.home, one.root, NOW + 20);
  assert.equal(read(one.root, "a.ts"), "v2\n");
  // The earlier apply is not the most recent one, so a second undo does nothing.
  assert.throws(() => undoLast(one.db, one.home, one.root, NOW + 30), refusal("nothing_to_undo"));

  const old = repo({ "a.ts": "one\n" });
  const applied = applyToWorkingTree(old.db, old.home, { repoRoot: old.root, conversationId: "c_3", now: NOW, changes: [{ path: "a.ts", before: b("one\n"), after: b("v2\n"), exec: false }] });
  assert.equal(expireUndo(old.db, old.home, NOW + UNDO_KEEP_MS - 1), 0);
  assert.throws(() => undoLast(old.db, old.home, old.root, NOW + UNDO_KEEP_MS + 1), refusal("nothing_to_undo"));
  assert.equal(fs.existsSync(path.join(old.home, "undo", applied.undoId)), false);
  assert.equal(read(old.root, "a.ts"), "v2\n");
});

test("a branch is built without touching the working tree, the index or HEAD", () => {
  const r = repo({ "a.ts": "one\n", "b.ts": "two\n", "big.bin": "\0\0binary\0" });
  // The person has uncommitted work: an edit, a staged file and an untracked file.
  fs.writeFileSync(path.join(r.root, "a.ts"), "one\nmine\n");
  fs.writeFileSync(path.join(r.root, "staged.ts"), "staged\n");
  r.git("add", "staged.ts");
  fs.writeFileSync(path.join(r.root, "untracked.ts"), "untracked\n");
  const statusBefore = r.git("status", "--porcelain");
  const indexBefore = fs.readFileSync(path.join(r.root, ".git/index"));
  const slug = branchSlug("Fix the null check in the parser, please!");
  assert.match(slug, /^fix-the-null-check-in-the-[a-f0-9]{4}$/);

  const result = landAsBranch({
    repoRoot: r.root, baseCommit: r.base, slug, subject: "Change: fix the null check", tmpDir: path.join(r.home, "tmp"),
    overlay: [{ path: "a.ts", content: b("one\nmine\n"), exec: false }, { path: "staged.ts", content: b("staged\n"), exec: false }],
    changes: [
      { path: "a.ts", before: b("one\nmine\n"), after: b("one\nmine\nfixed\n"), exec: false },
      { path: "b.ts", before: b("two\n"), after: null, exec: false },
      { path: "scripts/new.sh", before: null, after: b("#!/bin/sh\n"), exec: true },
    ],
  });
  assert.equal(result.branch, `align/${slug}`);
  assert.equal(r.git("rev-parse", "HEAD"), r.base);
  assert.equal(r.git("rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(r.git("status", "--porcelain"), statusBefore);
  assert.ok(fs.readFileSync(path.join(r.root, ".git/index")).equals(indexBefore));
  assert.deepEqual(fs.readdirSync(path.join(r.home, "tmp")), []);

  // Two commits: the person's uncommitted work, then exactly the change.
  assert.equal(r.git("rev-parse", `${result.branch}~2`), r.base);
  assert.equal(r.git("log", "--format=%s", `${r.base}..${result.branch}`), "Change: fix the null check\nUncommitted work at the time of the request");
  assert.equal(r.git("log", "-1", "--format=%an <%ae>", result.branch), "Synthetic Tester <synthetic@example.invalid>");
  assert.equal(r.git("diff", "--name-status", `${result.branch}~1`, result.branch), "M\ta.ts\nD\tb.ts\nA\tscripts/new.sh");
  assert.equal(r.git("diff", "--name-status", r.base, `${result.branch}~1`), "M\ta.ts\nA\tstaged.ts");
  assert.equal(r.git("show", `${result.branch}:a.ts`), "one\nmine\nfixed");
  assert.match(r.git("ls-tree", result.branch, "scripts/new.sh"), /^100755 blob /);
  // Files the snapshot left out, such as binaries, stay in the branch exactly as the base has them.
  assert.equal(r.git("rev-parse", `${result.branch}:big.bin`), r.git("rev-parse", `${r.base}:big.bin`));
  const message = r.git("log", "--format=%B", `${r.base}..${result.branch}`);
  assert.doesNotMatch(message, /align|codex|openai|gpt|claude|co-authored/i);

  assert.throws(() => landAsBranch({ repoRoot: r.root, baseCommit: r.base, slug, subject: "again", tmpDir: path.join(r.home, "tmp"), overlay: [], changes: [{ path: "a.ts", before: null, after: b("x"), exec: false }] }),
    refusal("branch_exists"));
  assert.equal(r.git("rev-parse", result.branch), result.commit);
});

test("a clean snapshot makes a single commit on the base", () => {
  const r = repo({ "a.ts": "one\n" });
  const result = landAsBranch({ repoRoot: r.root, baseCommit: r.base, slug: "tidy-0001", subject: "Change: tidy", tmpDir: path.join(r.home, "tmp"), overlay: [],
    changes: [{ path: "a.ts", before: b("one\n"), after: b("ONE\n"), exec: false }] });
  assert.equal(result.parent, r.base);
  assert.equal(r.git("rev-parse", `${result.branch}~1`), r.base);
});
