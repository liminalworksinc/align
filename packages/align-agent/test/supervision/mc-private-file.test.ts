// isPrivateFileStat and isPrivateDirStat (platform/private-file.ts): the pause.ts privacy rule as a pure check on a
// stat. Real files in a temporary folder plus hand-built stats; every file name and size here is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isPrivateDirStat, isPrivateFileStat } from "../../src/supervision/platform/private-file.ts";
import { tmpDir } from "./helpers.ts";

const posixOnly = { skip: process.platform === "win32" ? "mode bits and symlinks need a POSIX file system" : false };

/** A stand-in for fs.Stats with the given type, mode, owner and size. */
function fakeStat(over: { file?: boolean; dir?: boolean; mode?: number; uid?: number; size?: number }): fs.Stats {
  return {
    isFile: () => over.file ?? false,
    isDirectory: () => over.dir ?? false,
    mode: over.mode ?? 0o100600,
    uid: over.uid ?? (process.getuid ? process.getuid() : 0),
    size: over.size ?? 10,
  } as unknown as fs.Stats;
}

test("a 0600 file of this user is private; 0644, 0640 and 0604 are not", posixOnly, () => {
  const dir = tmpDir("align-mc-private-");
  const file = path.join(dir, "synthetic-latch.json");
  fs.writeFileSync(file, "{}");
  fs.chmodSync(file, 0o600);
  assert.equal(isPrivateFileStat(fs.lstatSync(file)), true);
  assert.equal(isPrivateFileStat(fs.lstatSync(file), "darwin"), true);
  assert.equal(isPrivateFileStat(fs.lstatSync(file), "linux"), true);
  for (const mode of [0o644, 0o640, 0o604, 0o660, 0o700 | 0o001]) {
    fs.chmodSync(file, mode);
    assert.equal(isPrivateFileStat(fs.lstatSync(file), "linux"), false, mode.toString(8));
    assert.equal(isPrivateFileStat(fs.lstatSync(file), "win32"), true, "win32 ignores mode bits");
  }
});

test("the size cap applies on every platform", posixOnly, () => {
  const dir = tmpDir("align-mc-private-");
  const file = path.join(dir, "synthetic-receipt.json");
  fs.writeFileSync(file, "x".repeat(100));
  fs.chmodSync(file, 0o600);
  const st = fs.lstatSync(file);
  assert.equal(isPrivateFileStat(st, "darwin", 100), true);
  assert.equal(isPrivateFileStat(st, "darwin", 99), false);
  assert.equal(isPrivateFileStat(st, "win32", 99), false);
  assert.equal(isPrivateFileStat(st, "win32", 8192), true);
  assert.equal(isPrivateFileStat(st, "darwin", Number.NaN), false, "a bad cap fails closed");
});

test("a symlink to a private file, a directory, and a missing path are never a private file", posixOnly, () => {
  const dir = tmpDir("align-mc-private-");
  const target = path.join(dir, "synthetic-target.json");
  fs.writeFileSync(target, "{}");
  fs.chmodSync(target, 0o600);
  const link = path.join(dir, "synthetic-link.json");
  fs.symlinkSync(target, link);
  assert.equal(isPrivateFileStat(fs.lstatSync(link)), false);
  assert.equal(isPrivateFileStat(fs.lstatSync(link), "win32"), false);
  assert.equal(isPrivateFileStat(fs.lstatSync(dir)), false);
  assert.equal(isPrivateFileStat(fs.lstatSync(path.join(dir, "absent.json"), { throwIfNoEntry: false })), false);
  assert.equal(isPrivateFileStat(undefined), false);
  assert.equal(isPrivateDirStat(undefined), false);
  assert.equal(isPrivateDirStat(fs.lstatSync(link)), false);
});

test("directories: 0700 of this user is private, 0755 is not, a file is not a directory", posixOnly, () => {
  const dir = tmpDir("align-mc-private-");
  const sub = path.join(dir, "synthetic-latches");
  fs.mkdirSync(sub);
  fs.chmodSync(sub, 0o700);
  assert.equal(isPrivateDirStat(fs.lstatSync(sub), "linux"), true);
  fs.chmodSync(sub, 0o755);
  assert.equal(isPrivateDirStat(fs.lstatSync(sub), "linux"), false);
  assert.equal(isPrivateDirStat(fs.lstatSync(sub), "win32"), true);
  const file = path.join(dir, "synthetic-file");
  fs.writeFileSync(file, "");
  fs.chmodSync(file, 0o600);
  assert.equal(isPrivateDirStat(fs.lstatSync(file), "linux"), false);
  assert.equal(isPrivateDirStat(fs.lstatSync(file), "win32"), false);
});

test("another user's file or directory is not private on POSIX; win32 checks the type only", () => {
  const me = process.getuid ? process.getuid() : undefined;
  const other = (me ?? 0) + 4242;
  const theirs = fakeStat({ file: true, mode: 0o100600, uid: other });
  const theirDir = fakeStat({ dir: true, mode: 0o040700, uid: other });
  if (me !== undefined) {
    assert.equal(isPrivateFileStat(theirs, "linux"), false);
    assert.equal(isPrivateDirStat(theirDir, "darwin"), false);
  }
  assert.equal(isPrivateFileStat(fakeStat({ file: true, mode: 0o100600 }), "linux"), true);
  assert.equal(isPrivateFileStat(theirs, "win32"), true);
  assert.equal(isPrivateDirStat(theirDir, "win32"), true);
  assert.equal(isPrivateFileStat(fakeStat({ dir: true }), "win32"), false);
  assert.equal(isPrivateDirStat(fakeStat({ file: true }), "win32"), false);
  assert.equal(isPrivateFileStat(fakeStat({ file: true, size: 9000 }), "win32", 8192), false);
});

test("the module imports node:fs types only", () => {
  const src = fs.readFileSync(new URL("../../src/supervision/platform/private-file.ts", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import\s.*?from\s+["']([^"']+)["']/gm)].map((m) => m[0]);
  assert.deepEqual(imports, ['import type { Stats } from "node:fs"']);
});
