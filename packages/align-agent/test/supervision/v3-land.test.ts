// Landing a change: clean applies with undo, branch fallback, and the checks that keep both inside the repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ApplyLeftChanged, UNDO_KEEP_MS, applyToWorkingTree, branchSlug, conflictsWithWorkingTree, expireUndo, git, gitEnv, landAsBranch, pathBlocked, safeRepoPath, undoLast } from "../../src/supervision/v3/land.ts";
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

test("undo goes back one apply of this repository at a time, newest first, and entries expire after seven days", () => {
  const one = repo({ "a.ts": "one\n" });
  const other = repo({ "a.ts": "other\n" });
  applyToWorkingTree(one.db, one.home, { repoRoot: one.root, conversationId: "c_1", now: NOW, changes: [{ path: "a.ts", before: b("one\n"), after: b("v2\n"), exec: false }] });
  applyToWorkingTree(one.db, one.home, { repoRoot: one.root, conversationId: "c_2", now: NOW + 10, changes: [{ path: "a.ts", before: b("v2\n"), after: b("v3\n"), exec: false }] });
  assert.throws(() => undoLast(one.db, one.home, other.root, NOW + 20), refusal("nothing_to_undo"));
  undoLast(one.db, one.home, one.root, NOW + 20);
  assert.equal(read(one.root, "a.ts"), "v2\n");
  assert.deepEqual(undoLast(one.db, one.home, one.root, NOW + 30), { restored: ["a.ts"], not_restored: [] }, "a second undo takes back the apply before it");
  assert.equal(read(one.root, "a.ts"), "one\n");
  assert.throws(() => undoLast(one.db, one.home, one.root, NOW + 40), refusal("nothing_to_undo"));

  // An apply whose files were edited by hand stays as it is and is named once. Undoing again goes on to the one before.
  const two = repo({ "a.ts": "one\n", "b.ts": "two\n" });
  applyToWorkingTree(two.db, two.home, { repoRoot: two.root, conversationId: "c_4", now: NOW, changes: [{ path: "a.ts", before: b("one\n"), after: b("v2\n"), exec: false }] });
  applyToWorkingTree(two.db, two.home, { repoRoot: two.root, conversationId: "c_5", now: NOW + 10, changes: [{ path: "b.ts", before: b("two\n"), after: b("v2\n"), exec: false }] });
  fs.writeFileSync(path.join(two.root, "b.ts"), "mine\n");
  const left = { restored: [], not_restored: [{ path: "b.ts", reason: "it was edited after Align wrote it" }] };
  assert.deepEqual(undoLast(two.db, two.home, two.root, NOW + 20), left);
  assert.equal(read(two.root, "a.ts"), "v2\n", "the older apply is not touched before the person was told about the newer one");
  assert.deepEqual(undoLast(two.db, two.home, two.root, NOW + 21), { restored: ["a.ts"], not_restored: [] });
  assert.equal(read(two.root, "a.ts"), "one\n");
  assert.deepEqual(undoLast(two.db, two.home, two.root, NOW + 22), left, "nothing older is left, so it is named again");
  assert.equal(read(two.root, "b.ts"), "mine\n");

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
  assert.equal(fs.existsSync(path.join(r.home, "tmp")), false, "the temporary folder it made is gone");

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

test("gitEnv strips API keys, git disables hooks, SHA-256 repos land branches, and branch-* temp dirs are cleaned up", () => {
  const prevAlign = process.env.ALIGN_OPENAI_API_KEY;
  const prevOpenai = process.env.OPENAI_API_KEY;
  process.env.ALIGN_OPENAI_API_KEY = "sk-synthetic-align-test";
  process.env.OPENAI_API_KEY = "sk-synthetic-openai-test";
  try {
    const env = gitEnv();
    assert.equal(env.ALIGN_OPENAI_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
  } finally {
    if (prevAlign === undefined) delete process.env.ALIGN_OPENAI_API_KEY; else process.env.ALIGN_OPENAI_API_KEY = prevAlign;
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenai;
  }

  // Repo configured with a reference-transaction hook: land.ts git() must never execute it.
  const hooked = repo({ "a.ts": "one\n" });
  const hooksDir = path.join(hooked.root, "my-hooks");
  const marker = path.join(hooked.root, "hook-ran");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, "reference-transaction"), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
  hooked.git("config", "core.hooksPath", hooksDir);
  const branchTmp = path.join(hooked.home, "tmp", "branch-cleanme");
  landAsBranch({
    repoRoot: hooked.root, baseCommit: hooked.base, overlay: [], slug: "nohook-0001", subject: "No hooks", tmpDir: branchTmp,
    changes: [{ path: "a.ts", before: b("one\n"), after: b("two\n"), exec: false }],
  });
  assert.equal(fs.existsSync(marker), false, "git hooks must never run");
  assert.equal(fs.existsSync(branchTmp), false, "branch-* temp dir cleaned up in finally");
  // Also cleaned up on failure (e.g. branch_exists).
  assert.throws(() => landAsBranch({
    repoRoot: hooked.root, baseCommit: hooked.base, overlay: [], slug: "nohook-0001", subject: "Dup", tmpDir: branchTmp,
    changes: [{ path: "a.ts", before: b("one\n"), after: b("two\n"), exec: false }],
  }), refusal("branch_exists"));
  assert.equal(fs.existsSync(branchTmp), false, "branch-* temp dir cleaned up on error too");

  // SHA-256 repository: update-ref uses "0".repeat(commit.length) instead of hardcoded 40 zeros.
  const sha256Root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "sha256-repo-")));
  const cleanEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const sgit = (...args: string[]) => execFileSync("git", ["-C", sha256Root, ...args], { env: cleanEnv, encoding: "utf8" }).trim();
  sgit("init", "-q", "--object-format=sha256", "-b", "main");
  sgit("config", "user.name", "Synthetic Tester");
  sgit("config", "user.email", "synthetic@example.invalid");
  fs.writeFileSync(path.join(sha256Root, "a.ts"), "one\n");
  sgit("add", "-A");
  sgit("commit", "-q", "-m", "base");
  const base256 = sgit("rev-parse", "HEAD");
  assert.equal(base256.length, 64);
  const landed256 = landAsBranch({
    repoRoot: sha256Root, baseCommit: base256, overlay: [], slug: "sha256-0001", subject: "SHA-256 branch",
    tmpDir: path.join(hooked.home, "tmp", "branch-sha256"),
    changes: [{ path: "a.ts", before: b("one\n"), after: b("two\n"), exec: false }],
  });
  assert.equal(landed256.commit.length, 64);
  assert.equal(git(sha256Root, ["show", `${landed256.branch}:a.ts`], gitEnv()), "two");
});

test("pathBlocked is stat-only, top-down symlink checks block nested writes and deletes, and exclusive create prevents clobber", () => {
  const r = repo({ "a.ts": "one\n", "sub/file.ts": "bye\n" });
  // pathBlocked must not call readFileSync even on regular files.
  const origRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => { reads++; return origRead(...args); }) as typeof fs.readFileSync;
  try {
    assert.equal(pathBlocked(r.root, "a.ts"), false);
    assert.equal(reads, 0, "pathBlocked must not read file contents");
    // conflictsWithWorkingTree short-circuits on size mismatch without reading bytes.
    assert.deepEqual(conflictsWithWorkingTree(r.root, [{ path: "a.ts", before: b("different length\n"), after: b("x\n"), exec: false }]), ["a.ts"]);
    assert.equal(reads, 0, "size mismatch must not read file bytes");
  } finally { fs.readFileSync = origRead; }

  // Symlinked ancestor with a real subdirectory underneath: top-down check must block both writes and deletes.
  const outside = fs.mkdtempSync(path.join(scratch, "outside-nested-"));
  fs.mkdirSync(path.join(outside, "deep"), { recursive: true });
  fs.writeFileSync(path.join(outside, "deep", "victim.txt"), "keep\n");
  fs.symlinkSync(outside, path.join(r.root, "escape"));
  assert.throws(() => applyToWorkingTree(r.db, r.home, {
    repoRoot: r.root, conversationId: "c_sym", now: NOW,
    changes: [{ path: "escape/deep/new.txt", before: null, after: b("pwn\n"), exec: false }],
  }), refusal("apply_failed"));
  assert.equal(fs.existsSync(path.join(outside, "deep", "new.txt")), false);

  // Swap `sub` with a symlink to `outside` right after the first file is written: delete of `sub/deep/victim.txt` must be refused.
  const rDel = repo({ "a.ts": "a\n", "sub/deep/victim.txt": "keep\n" });
  const rename = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to) === path.join(rDel.root, "a.ts")) {
      fs.rmSync(path.join(rDel.root, "sub"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(rDel.root, "sub"));
    }
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => applyToWorkingTree(rDel.db, rDel.home, {
      repoRoot: rDel.root, conversationId: "c_del", now: NOW,
      changes: [
        { path: "a.ts", before: b("a\n"), after: b("A\n"), exec: false },
        { path: "sub/deep/victim.txt", before: b("keep\n"), after: null, exec: false },
      ],
    }), refusal("apply_failed"));
  } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(path.join(outside, "deep", "victim.txt"), "utf8"), "keep\n", "delete must never traverse symlink");

  // Exclusive creation when before === null: a concurrently created file at target path must not be clobbered.
  const rExcl = repo({ "a.ts": "a\n" });
  const origLink = fs.linkSync;
  fs.linkSync = ((existing: fs.PathLike, target: fs.PathLike) => {
    if (String(target) === path.join(rExcl.root, "brand-new.ts")) {
      fs.writeFileSync(target, "concurrently created by user\n");
    }
    origLink(existing, target);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => applyToWorkingTree(rExcl.db, rExcl.home, {
      repoRoot: rExcl.root, conversationId: "c_excl", now: NOW,
      changes: [{ path: "brand-new.ts", before: null, after: b("model\n"), exec: false }],
    }), refusal("apply_failed"));
  } finally { fs.linkSync = origLink; }
  assert.equal(read(rExcl.root, "brand-new.ts"), "concurrently created by user\n");
});

test("rollback failures keep v3_undo applied and preserve backups, and undoLast restores mode-only changes and preserves partial backups", () => {
  // Mode-only change undo.
  const rMode = repo({ "script.sh": "#!/bin/sh\necho hi\n" });
  fs.chmodSync(path.join(rMode.root, "script.sh"), 0o644);
  applyToWorkingTree(rMode.db, rMode.home, {
    repoRoot: rMode.root, conversationId: "c_mode", now: NOW,
    changes: [{ path: "script.sh", before: b("#!/bin/sh\necho hi\n"), after: b("#!/bin/sh\necho hi\n"), exec: true }],
  });
  assert.equal(fs.statSync(path.join(rMode.root, "script.sh")).mode & 0o777, 0o755);
  const modeUndone = undoLast(rMode.db, rMode.home, rMode.root, NOW + 1);
  assert.deepEqual(modeUndone, { restored: ["script.sh"], not_restored: [] });
  assert.equal(fs.statSync(path.join(rMode.root, "script.sh")).mode & 0o777, 0o644, "mode-only change was reversed");

  // Partial undo preserves backup and keeps v3_undo applied for unrestored files.
  const rPartial = repo({ "a.ts": "one\n", "b.ts": "two\n" });
  const applied = applyToWorkingTree(rPartial.db, rPartial.home, {
    repoRoot: rPartial.root, conversationId: "c_part", now: NOW,
    changes: [
      { path: "a.ts", before: b("one\n"), after: b("ONE\n"), exec: false },
      { path: "b.ts", before: b("two\n"), after: b("TWO\n"), exec: false },
    ],
  });
  fs.writeFileSync(path.join(rPartial.root, "b.ts"), "edited by user\n");
  const firstUndo = undoLast(rPartial.db, rPartial.home, rPartial.root, NOW + 1);
  assert.deepEqual(firstUndo.restored, ["a.ts"]);
  assert.equal(firstUndo.not_restored.length, 1);
  assert.equal(firstUndo.not_restored[0]!.path, "b.ts");
  assert.equal(fs.existsSync(path.join(rPartial.home, "undo", applied.undoId, "1.before")), true, "backup for unrestored file preserved");
  assert.equal((rPartial.db.prepare("SELECT state FROM v3_undo WHERE id = ?").get(applied.undoId) as { state: string }).state, "applied");
  // Once user puts b.ts back to what Align wrote, a second undo finishes cleanly.
  fs.writeFileSync(path.join(rPartial.root, "b.ts"), "TWO\n");
  const secondUndo = undoLast(rPartial.db, rPartial.home, rPartial.root, NOW + 2);
  assert.deepEqual(secondUndo, { restored: ["b.ts"], not_restored: [] });
  assert.equal(read(rPartial.root, "b.ts"), "two\n");
  assert.equal(fs.existsSync(path.join(rPartial.home, "undo", applied.undoId)), false);

  // Rollback failure during applyToWorkingTree: keep v3_undo applied and preserve backup.
  const rRb = repo({ "a.ts": "a\n", "b.ts": "b\n" });
  const rename = fs.renameSync;
  let calls = 0;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    calls++;
    if (calls === 1) {
      rename(from, to); // write a.ts = A
      // Modify b.ts so apply fails, AND fail rollback of a.ts on calls === 2.
      fs.writeFileSync(path.join(rRb.root, "b.ts"), "user edit\n");
      return;
    }
    throw new Error("simulated EACCES during rollback");
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => applyToWorkingTree(rRb.db, rRb.home, {
      repoRoot: rRb.root, conversationId: "c_rb", now: NOW,
      changes: [
        { path: "a.ts", before: b("a\n"), after: b("A\n"), exec: false },
        { path: "b.ts", before: b("b\n"), after: b("B\n"), exec: false },
      ],
    }), (err: unknown) => err instanceof ApplyLeftChanged && err.code === "apply_failed" && /could not be put back: a\.ts/.test(err.message));
  } finally { fs.renameSync = rename; }
  const rbRow = rRb.db.prepare("SELECT id, state FROM v3_undo").get() as { id: string; state: string };
  assert.equal(rbRow.state, "applied", "undo entry stays applied when rollback fails");
  assert.equal(fs.existsSync(path.join(rRb.home, "undo", rbRow.id, "0.before")), true, "backup preserved for unrestored a.ts");
  assert.deepEqual(undoLast(rRb.db, rRb.home, rRb.root, NOW + 5), { restored: ["a.ts"], not_restored: [] });
  assert.equal(read(rRb.root, "a.ts"), "a\n");
});

test("a file git converts on checkout is not a conflict, and the change is written the way git checks it out", () => {
  const r = repo({ ".gitattributes": "*.bat text eol=crlf\n", "run.bat": "echo one\necho two\n", "old.bat": "echo old\n" });
  // Check the files out again so they carry the line endings git gives them.
  fs.rmSync(path.join(r.root, "run.bat"));
  fs.rmSync(path.join(r.root, "old.bat"));
  r.git("checkout", "--", "run.bat", "old.bat");
  assert.equal(read(r.root, "run.bat"), "echo one\r\necho two\r\n");
  // The snapshot holds what git stores, which has plain line endings.
  const changes: FileChange[] = [
    { path: "old.bat", before: b("echo old\n"), after: null, exec: false },
    { path: "run.bat", before: b("echo one\necho two\n"), after: b("echo one\necho TWO\n"), exec: false },
  ];
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), []);
  applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_crlf", changes, now: NOW });
  assert.equal(read(r.root, "run.bat"), "echo one\r\necho TWO\r\n");
  assert.equal(fs.existsSync(path.join(r.root, "old.bat")), false);
  assert.equal(r.git("diff", "--numstat", "--", "run.bat"), "1\t1\trun.bat");
  const undone = undoLast(r.db, r.home, r.root, NOW + 1);
  assert.deepEqual([...undone.restored].sort(), ["old.bat", "run.bat"]);
  assert.equal(read(r.root, "run.bat"), "echo one\r\necho two\r\n");
  assert.equal(read(r.root, "old.bat"), "echo old\r\n");
  assert.equal(r.git("status", "--porcelain"), "");
  // A real edit is still a conflict.
  fs.writeFileSync(path.join(r.root, "run.bat"), "echo one\r\nedited\r\n");
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), ["run.bat"]);
});

test("a filter that drops content when git stores a file does not hide an edit, so that edit is never overwritten", () => {
  // Like a notebook filter that strips outputs: lines the person added since the snapshot vanish when git stores the file.
  const r = repo({ ".gitattributes": "*.nb filter=strip\n", "work.nb": "cell 1\ncell 2\n" });
  r.git("config", "filter.strip.clean", "sed '/^OUTPUT/d'");
  r.git("config", "filter.strip.smudge", "cat");
  fs.writeFileSync(path.join(r.root, "work.nb"), "cell 1\nOUTPUT result 42\ncell 2\n");
  const changes: FileChange[] = [{ path: "work.nb", before: b("cell 1\ncell 2\n"), after: b("cell 1 edited\ncell 2\n"), exec: false }];
  assert.deepEqual(conflictsWithWorkingTree(r.root, changes), ["work.nb"]);
  assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_strip", changes, now: NOW }), refusal("apply_failed"));
  assert.equal(read(r.root, "work.nb"), "cell 1\nOUTPUT result 42\ncell 2\n");
  assert.equal((r.db.prepare("SELECT COUNT(*) AS n FROM v3_undo").get() as { n: number }).n, 0);
});

test("an apply that cannot put every file back keeps the undo entry and the saved copies, and names the files", () => {
  const r = repo({ "f0.txt": "mine 0\n", "f1.txt": "mine 1\n", "f2.txt": "mine 2\n" });
  const changes: FileChange[] = [0, 1, 2].map(i => ({ path: `f${i}.txt`, before: b(`mine ${i}\n`), after: b(`ALIGN ${i}\n`), exec: false }));
  const rename = fs.renameSync;
  let calls = 0;
  // The third write fails and so does every write after it, as on a full disk.
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (++calls >= 3) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    rename(from, to);
  }) as typeof fs.renameSync;
  let refused: unknown;
  try {
    applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_full", changes, now: NOW });
  } catch (err) { refused = err; } finally { fs.renameSync = rename; }
  assert.ok(refused instanceof ApplyLeftChanged, String(refused));
  assert.equal(refused.code, "apply_failed");
  assert.deepEqual(refused.files, ["f0.txt", "f1.txt"]);
  assert.match(refused.message, /could not be put back: f0\.txt, f1\.txt/);
  assert.doesNotMatch(refused.message, /left as they were/);
  assert.equal(read(r.root, "f0.txt"), "ALIGN 0\n");
  assert.equal(read(r.root, "f2.txt"), "mine 2\n");
  const row = r.db.prepare("SELECT id, state FROM v3_undo").get() as { id: string; state: string };
  assert.equal(row.state, "applied");
  // Once the problem is gone, undo puts the files back.
  const undone = undoLast(r.db, r.home, r.root, NOW + 1);
  assert.deepEqual([...undone.restored].sort(), ["f0.txt", "f1.txt"]);
  assert.deepEqual(undone.not_restored, []);
  for (const i of [0, 1, 2]) assert.equal(read(r.root, `f${i}.txt`), `mine ${i}\n`);
  assert.equal(fs.existsSync(path.join(r.home, "undo", row.id)), false);
});

test("an apply that was rolled back does not hide the change before it from undo", () => {
  const r = repo({ "a.txt": "one\n", "b.txt": "two\n" });
  applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_a", now: NOW, changes: [{ path: "a.txt", before: b("one\n"), after: b("ONE\n"), exec: false }] });
  const rename = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path.join(r.root, "b.txt")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    rename(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_b", now: NOW + 1000,
      changes: [{ path: "b.txt", before: b("two\n"), after: b("TWO\n"), exec: false }] }), refusal("apply_failed"));
  } finally { fs.renameSync = rename; }
  assert.equal(read(r.root, "b.txt"), "two\n");
  const undone = undoLast(r.db, r.home, r.root, NOW + 2000);
  assert.deepEqual(undone.restored, ["a.txt"]);
  assert.equal(read(r.root, "a.txt"), "one\n");
});

test("undo of a change to the executable bit alone puts the mode back", () => {
  const r = repo({ "scripts/build.sh": "#!/bin/sh\n", "tool.sh": "#!/bin/sh\n" });
  const mode = (rel: string) => fs.statSync(path.join(r.root, rel)).mode & 0o777;
  fs.chmodSync(path.join(r.root, "scripts/build.sh"), 0o644);
  fs.chmodSync(path.join(r.root, "tool.sh"), 0o755);
  applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_mode", now: NOW, changes: [
    { path: "scripts/build.sh", before: b("#!/bin/sh\n"), after: b("#!/bin/sh\n"), exec: true },
    { path: "tool.sh", before: b("#!/bin/sh\n"), after: b("#!/bin/sh\n"), exec: false },
  ] });
  assert.equal(mode("scripts/build.sh"), 0o755);
  assert.equal(mode("tool.sh"), 0o644);
  const undone = undoLast(r.db, r.home, r.root, NOW + 1);
  assert.deepEqual([...undone.restored].sort(), ["scripts/build.sh", "tool.sh"]);
  assert.equal(mode("scripts/build.sh"), 0o644);
  assert.equal(mode("tool.sh"), 0o755);
});

test("an undo that cannot write a file keeps its saved copy, so undo can be run again", () => {
  const r = repo({ "src/a.ts": "my uncommitted edit\n", "b.ts": "b\n" });
  const applied = applyToWorkingTree(r.db, r.home, { repoRoot: r.root, conversationId: "c_ro", now: NOW, changes: [
    { path: "src/a.ts", before: b("my uncommitted edit\n"), after: b("MODEL EDIT\n"), exec: false },
    { path: "b.ts", before: b("b\n"), after: b("B\n"), exec: false },
  ] });
  fs.chmodSync(path.join(r.root, "src"), 0o555);
  let first;
  try { first = undoLast(r.db, r.home, r.root, NOW + 1); } finally { fs.chmodSync(path.join(r.root, "src"), 0o755); }
  assert.deepEqual(first.restored, ["b.ts"]);
  assert.equal(first.not_restored.length, 1);
  assert.equal(first.not_restored[0]!.path, "src/a.ts");
  assert.match(first.not_restored[0]!.reason, /could not be written/);
  assert.equal(read(r.root, "src/a.ts"), "MODEL EDIT\n");
  assert.equal(fs.existsSync(path.join(r.home, "undo", applied.undoId)), true);
  const second = undoLast(r.db, r.home, r.root, NOW + 2);
  assert.deepEqual(second.restored, ["src/a.ts"]);
  assert.deepEqual(second.not_restored, []);
  assert.equal(read(r.root, "src/a.ts"), "my uncommitted edit\n");
  assert.equal(fs.existsSync(path.join(r.home, "undo", applied.undoId)), false);
  assert.throws(() => undoLast(r.db, r.home, r.root, NOW + 3), refusal("nothing_to_undo"));
});

test("a branch landing removes the temporary folder it made, and leaves one it was given", () => {
  const r = repo({ "a.ts": "one\n" });
  const made = path.join(r.home, "tmp", "branch-0001");
  const change = [{ path: "a.ts", before: b("one\n"), after: b("ONE\n"), exec: false }];
  landAsBranch({ repoRoot: r.root, baseCommit: r.base, slug: "made-0001", subject: "x", tmpDir: made, overlay: [], changes: change });
  assert.equal(fs.existsSync(made), false);
  const failed = path.join(r.home, "tmp", "branch-0002");
  assert.throws(() => landAsBranch({ repoRoot: r.root, baseCommit: r.base, slug: "made-0001", subject: "x", tmpDir: failed, overlay: [], changes: change }), refusal("branch_exists"));
  assert.equal(fs.existsSync(failed), false);
  const given = path.join(r.home, "tmp");
  landAsBranch({ repoRoot: r.root, baseCommit: r.base, slug: "given-0001", subject: "x", tmpDir: given, overlay: [], changes: change });
  assert.deepEqual(fs.readdirSync(given), []);
});
