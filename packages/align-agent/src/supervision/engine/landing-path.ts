import fs from "node:fs";
import path from "node:path";

/** Share resolved paths only for a single synchronous read. A later hook sees link changes. */
export function withLandingPaths<T>(read: () => T): T {
  if (landingMemo) return read();
  landingMemo = new Map();
  entries = new Map();
  try {
    return read();
  } finally {
    landingMemo = null;
    entries = null;
  }
}

/** Most links followed while reading one path (the kernel's own limit is about as many). */
const LINK_HOPS_MAX = 40;

/**
 * Where a write to `raw` (absolute, `..` not yet resolved) lands: each symbolic link along it followed as the kernel
 * follows it, a `..` taken from the folder a link led to, and the part that does not exist yet appended as written.
 * `followLast` false: the last part is not followed (rm, rmdir and mv act on a link itself). Null when Align cannot tell
 * (a link loop, a part it may not read). Reads the file system (realpath, lstat and readlink).
 */
export function landingPath(raw: string, followLast = true): string | null {
  if (landingMemo === null || typeof raw !== "string") return landingPathRead(raw, followLast);
  const key = `${followLast ? 1 : 0}${raw}`;
  const hit = landingMemo.get(key);
  if (hit !== undefined) return hit;
  const v = landingPathRead(raw, followLast);
  if (landingMemo.size < LANDING_MEMO_MAX) landingMemo.set(key, v);
  return v;
}

/**
 * landingPath's answers within one synchronous read, or null outside one (F1-48): a long script names the same files
 * and folders many times, and each is read from the file system once. The run is synchronous and reads the file system
 * as it stands when the call is checked, so a path read again in the same run reads the same.
 */
let landingMemo: Map<string, string | null> | null = null;
/** Paths landingMemo keeps at most. */
const LANDING_MEMO_MAX = 20_000;

// Neighboring writes share prefix components. Keep only the distinction needed
// by the walk, including a negative lookup for a directory being created.
type Entry = "link" | "ordinary" | "absent";
let entries: Map<string, Entry> | null = null;

function entryAt(name: string): Entry {
  const hit = entries?.get(name);
  if (hit) return hit;
  let entry: Entry = "absent";
  try {
    const st = fs.lstatSync(name, { throwIfNoEntry: false });
    if (st) entry = st.isSymbolicLink() ? "link" : "ordinary";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
  }
  if (entries && entries.size < LANDING_MEMO_MAX) entries.set(name, entry);
  return entry;
}

/** landingPath without the memo. */
function landingPathRead(raw: string, followLast: boolean): string | null {
  if (typeof raw !== "string" || !path.isAbsolute(raw) || raw.includes("\0")) return null;
  if (followLast) {
    try {
      return fs.realpathSync.native(raw);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
  }
  const split = (s: string): string[] => s.split(/[\\/]+/).filter((x) => x !== "" && x !== ".");
  const root = path.parse(raw).root;
  let rest = split(raw.slice(root.length));
  let cur = root;
  let hops = 0;
  while (rest.length) {
    const part = rest.shift() as string;
    if (part === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, part);
    if (!rest.length && !followLast) return next;
    let entry: Entry;
    try {
      entry = entryAt(next);
    } catch {
      return null;
    }
    if (entry === "absent") return path.join(next, ...rest);
    if (entry === "link") {
      if (++hops > LINK_HOPS_MAX) return null;
      let target: string;
      try {
        target = fs.readlinkSync(next);
      } catch {
        return null;
      }
      const troot = path.isAbsolute(target) ? path.parse(target).root : "";
      if (troot) cur = troot;
      rest = [...split(target.slice(troot.length)), ...rest];
      continue;
    }
    cur = next;
  }
  return cur;
}
