// Synthetic paths and shell input only. Links live under temporary test folders.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalsTamperReason, lockTamperReason } from "../../src/supervision/engine/guard-text.ts";

function folders(t: test.TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "align-home-links-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const userHome = path.join(base, "user");
  const cwd = path.join(userHome, "repo");
  const home = path.join(userHome, ".align-local");
  for (const dir of [cwd, path.join(home, "approvals"), path.join(cwd, "build"), path.join(cwd, "lib")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const link = (name: string, target: string) => fs.symlinkSync(target, path.join(cwd, name), "junction");
  link("profile", userHome);
  link("data", home);
  link("keys", path.join(home, "approvals"));
  link("modules", path.join(cwd, "lib"));
  return { cwd, userHome, home };
}

test("the folder checks follow existing links, including directory changes and missing leaves", t => {
  const ctx = folders(t);
  for (const target of ["cat data/align.db", "cat profile/.align-local/align.db", "cd profile && cat .align-local/align.db",
    "cd data && cat align.db", "cat keys/../align.db", "cat data"]) {
    assert.ok(lockTamperReason({ kind: "shell", target }, ctx), target);
  }
  for (const target of ["keys/new.json", "data/approvals/missing", "profile/.align-local/approvals/new"]) {
    assert.ok(approvalsTamperReason({ kind: "file_edit", target }, ctx), target);
    assert.ok(approvalsTamperReason({ kind: "shell", target: "cat " + target }, ctx), target);
  }
  fs.unlinkSync(path.join(ctx.cwd, "data"));
  fs.symlinkSync(path.join(ctx.cwd, "lib"), path.join(ctx.cwd, "data"), "junction");
  assert.equal(lockTamperReason({ kind: "shell", target: "cat data/align.db" }, ctx), null);
});

test("links to a protected folder or its ancestors are refused with or without a lock", t => {
  const ctx = folders(t);
  for (const target of ["ln -s ~ alias", "ln -sfn ../ alias", "ln -s .. up && cat up/.align-local/align.db",
    "ln ..", "ln -n profile alias", "ln -s ../.. top", "ln -s ../.. build/up", "ln -s -t build ../..",
    "ln -s ~/.align-local", "cp -s ~ here", "cp -l .. here", "cp --symbolic-link ~ here", "mklink /D here .."]) {
    for (const check of [lockTamperReason, approvalsTamperReason]) assert.ok(check({ kind: "shell", target }, ctx), target);
  }
  for (const target of ["ln -s lib node_modules", "ln -s ../lib build/lib", "ln -s ../lib build", "cat modules/a.ts",
    "cd build && ln -s ../lib dep", "cp -l lib/a.ts build/a.ts", "ls ~", "cat profile/notes.txt"]) {
    for (const check of [lockTamperReason, approvalsTamperReason]) assert.equal(check({ kind: "shell", target }, ctx), null, target);
  }
});
