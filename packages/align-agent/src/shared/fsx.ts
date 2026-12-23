// Hook-safe file helpers. Imports only node:fs, node:path and node:crypto so hooks stay small and offline.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

/** prefix + 22 url-safe random chars (16 bytes). */
export function randomId(prefix: string, bytes = 16): string {
  return prefix + b64url(crypto.randomBytes(bytes));
}

export function sha256hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Distinguishes "absent" from "present but unreadable", which the stop latch needs to fail closed. */
export function readJsonStrict<T>(file: string): { state: "absent" } | { state: "ok"; value: T } | { state: "bad" } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "bad" };
  }
  try {
    return { state: "ok", value: JSON.parse(text) as T };
  } catch {
    return { state: "bad" };
  }
}

/** With less room than this Align's database cannot be opened or written: it failed with 2.8 MB free, and worked with 4.4. */
const ROOM = 4 * 1024 * 1024;

/** Whether the disk that holds `dir` is full, so that nothing the server sends can be saved there. */
export function diskFull(dir: string): boolean {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize < ROOM;
  } catch {
    return false;
  }
}

export function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

const ATOMIC_CREATE_FLAGS =
  fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);

export function writeFileAtomic(file: string, data: string | Buffer, mode = 0o600): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, ATOMIC_CREATE_FLAGS, mode);
    fs.fchmodSync(fd, mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n", mode);
}

/** Runs `change`, which reads `file` and writes it, with no other such change at the same time, so none writes over what
 *  another just wrote. A lock left by a process that died is taken over after a moment, so a change is never lost. */
export function oneWriter<T>(file: string, change: () => T): T {
  const dir = `${file}.lock`;
  ensureDir(path.dirname(file));
  for (const until = Date.now() + 2_000; ; ) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
      if (Date.now() > until) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return change();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}
