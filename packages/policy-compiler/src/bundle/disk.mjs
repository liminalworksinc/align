// Every change to the disk goes through here, one small step at a time. `step` is called before each one, so that the
// fault tests can stop the process, or fail the disk, at every place where that can happen.
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { refuse } from "./canonical.mjs";

const LIMIT = 512 * 1024 * 1024;
export const quiet = (f) => {
  try {
    return f();
  } catch {
    return undefined;
  }
};
export function readFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > LIMIT) refuse("tampered", "a file in the store is not a plain file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export const isDir = (path) => quiet(() => lstatSync(path).isDirectory()) === true;
export const list = (path) => readdirSync(path).sort();

export function disk(step = () => {}) {
  const writeAll = (fd, b, from, to) => {
    for (let at = from; at < to; ) at += writeSync(fd, b, at, to - at);
  };
  const d = {
    mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
    syncDir(path) {
      step("fsync directory", path);
      const fd = openSync(path, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    // A new file, on the disk before this returns.
    create(path, bytes, mode = 0o600) {
      step("create", path);
      const fd = openSync(path, "wx", mode);
      try {
        step("write", path);
        writeAll(fd, bytes, 0, bytes.length >> 1);
        step("write the rest", path);
        writeAll(fd, bytes, bytes.length >> 1, bytes.length);
        step("fsync", path);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    rename(from, to) {
      step("rename", to);
      renameSync(from, to);
      d.syncDir(dirname(to));
    },
    temp: (dir) => join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`),
    replace(path, bytes) {
      const t = d.temp(dirname(path));
      try {
        d.create(t, bytes);
        d.rename(t, path);
      } catch (e) {
        quiet(() => rmSync(t, { force: true }));
        throw e;
      }
    },
    // Creates path only if nobody else did. This is the one atomic switch: exactly one of several racing writers wins.
    claim(path, bytes) {
      const t = d.temp(dirname(path));
      try {
        d.create(t, bytes);
        step("link", path);
        linkSync(t, path);
        return true;
      } catch (e) {
        if (e.code === "EEXIST") return false;
        throw e;
      } finally {
        quiet(() => rmSync(t, { force: true }));
      }
    },
    remove(path) {
      step("remove", path);
      rmSync(path, { recursive: true, force: true });
    },
    // Leftovers of processes that died.
    sweep(dir) {
      for (const f of quiet(() => list(dir)) ?? []) {
        const pid = /^\.tmp-(\d+)-/.exec(f)?.[1];
        if (pid && Number(pid) !== process.pid && quiet(() => process.kill(Number(pid), 0)) === undefined) quiet(() => rmSync(join(dir, f), { recursive: true, force: true }));
      }
    },
  };
  return d;
}
