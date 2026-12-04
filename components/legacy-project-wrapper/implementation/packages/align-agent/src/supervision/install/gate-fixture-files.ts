import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const privateTemp = process.platform === "darwin" ? "/private/tmp" : process.platform === "linux" ? "/tmp" : undefined;
const prefix = "align-gate-fixture-";
const fixtureError = () => new Error("Expected an explicit, canonical private Align gate fixture directory.");

export function makeGateFixtureDirectory(): string {
  if (!privateTemp) throw fixtureError();
  return fs.mkdtempSync(path.join(privateTemp, prefix));
}

export function assertFixtureDirectory(dir: string): void {
  if (!privateTemp || path.dirname(dir) !== privateTemp || !/^align-gate-fixture-[A-Za-z0-9]{6,32}$/.test(path.basename(dir))) throw fixtureError();
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700 || fs.realpathSync(dir) !== dir) throw fixtureError();
}

export function publishOnce(dir: string, basename: string, bytes: Buffer): string {
  const target = path.join(dir, basename);
  withStagedFile(dir, bytes, staging => fs.linkSync(staging, target));
  return target;
}

export function replaceFixtureFile(dir: string, basename: string, bytes: Buffer, expected: fs.Stats): void {
  const target = path.join(dir, basename);
  withStagedFile(dir, bytes, staging => {
    checkCurrent(target, expected);
    fs.renameSync(staging, target);
  });
}

function withStagedFile(dir: string, bytes: Buffer, commit: (staging: string) => void): void {
  assertFixtureDirectory(dir);
  const staging = path.join(dir, `.stage-${randomUUID()}`);
  const fd = fs.openSync(staging, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, 0o400);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // A same-directory hard link publishes the complete file atomically without
    // replacing an existing path (including one installed by a concurrent caller).
    commit(staging);
  } finally {
    try { fs.unlinkSync(staging); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
}

// Cooperating fixture mutators only. This is not isolation from other same-UID programs.
export function withFixtureLock<T>(dir: string, name: string, operation: () => T): T {
  assertFixtureDirectory(dir);
  const lock = path.join(dir, name);
  fs.mkdirSync(lock, { mode: 0o700 });
  try { return operation(); }
  finally { fs.rmdirSync(lock); }
}

export function checkCurrent(file: string, stat: fs.Stats): void {
  const current = fs.lstatSync(file);
  if (stat.dev !== current.dev || stat.ino !== current.ino || stat.size !== current.size ||
      stat.uid !== current.uid || stat.mode !== current.mode || stat.nlink !== current.nlink || stat.ctimeMs !== current.ctimeMs) {
    throw new Error("Refusing to act on a changed fixture file.");
  }
}

// Open without following a symlink or waiting on a FIFO; use the opened object's
// identity to check the pathname again before mutating it.
export function readPrivateFile(file: string, limit: number): { bytes: Buffer; stat: fs.Stats } | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o400 || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) {
      throw new Error("Refusing to read incompatible fixture file.");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const read = fs.readSync(fd, bytes, n, bytes.length - n, null);
      if (!read) break;
      n += read;
    }
    if (n !== stat.size) throw new Error("Refusing to read changed fixture file.");
    checkCurrent(file, stat);
    return { bytes: bytes.subarray(0, n), stat };
  } finally { fs.closeSync(fd); }
}
