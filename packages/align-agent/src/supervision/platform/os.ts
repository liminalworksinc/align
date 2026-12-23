// Operating system facts Mission Control needs: which folders are temporary, which disk the home folder lives on and
// how full it is, and how to compare two paths. A pure factory: every OS call goes through an injectable dependency and
// runs only when a method is called, never at import, so tests build adapters for darwin, linux and win32 on any host.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DISK_LOW_BYTES, DISK_LOW_PCT } from "../engine/mc-thresholds.ts";

export type OsName = "darwin" | "linux" | "win32";

/** The fields of fs.statfsSync that diskStatus reads. */
export interface StatfsLike { bsize: number; blocks: number; bavail: number }

export interface PlatformDeps {
  /** Default process.platform. Anything other than darwin and win32 behaves as linux. */
  platform?: NodeJS.Platform | string;
  /** Default os.homedir. */
  homedir?: () => string;
  /** Default os.tmpdir. */
  tmpdir?: () => string;
  /** Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Default fs.realpathSync.native. Errors are swallowed (the path is used as given). */
  realpath?: (p: string) => string;
  /** Default fs.statfsSync. */
  statfs?: (p: string) => StatfsLike;
}

export interface DiskStatus {
  root: string;
  total_bytes: number;
  free_bytes: number;
  /** Free space as a percent of the disk, 0 to 100, not rounded. */
  free_pct: number;
  /** True when free_pct is below DISK_LOW_PCT or free_bytes is below DISK_LOW_BYTES. */
  low: boolean;
}

export interface PlatformAdapter {
  readonly os: OsName;
  readonly pathApi: typeof path.posix | typeof path.win32;
  /** The fixed temp roots of this OS, normalized and de-duplicated, longest first. */
  tempRoots(): string[];
  /**
   * The temp root p lies in (or equals), or null. Matching is by whole folder names, so /tmpfoo is not inside /tmp.
   * Case is ignored on darwin and win32. Besides the fixed roots, any win32 path with the folders AppData\Local\Temp
   * (any user, any drive) and any WSL path /mnt/<drive>/Users/<user>/AppData/Local/Temp counts; for those the matched
   * prefix of p is returned.
   */
  tempRootOf(p: string | null | undefined): string | null;
  /**
   * The path diskStatus asks the OS about for home (default the home folder): the drive root ("C:\\" style) on win32,
   * home itself elsewhere. statfs reports the file system that holds the path it is given, so on Linux with a separate
   * /home partition this is the partition the repositories, transcripts and ledger live on, not "/".
   */
  diskRoot(home?: string): string;
  /**
   * Size and free space of the disk that holds home; root says which path was measured. On darwin and linux, when the
   * home path cannot be read (it does not exist yet, say), "/" is measured instead. Null when the OS call fails.
   */
  diskStatus(home?: string): DiskStatus | null;
  /** Comparison key: separators normalized, "." and ".." resolved, trailing separator dropped, case folded on darwin and win32. */
  pathKey(p: string): string;
  /** The person's home folder (PlatformDeps.homedir, default os.homedir()). */
  homeDir(): string;
}

const DARWIN_TEMP = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp", "/private/var/tmp"];
const LINUX_TEMP = ["/tmp", "/var/tmp", "/dev/shm"];
/** Windows' per-user temp folder under any drive and user, as path keys (lower case, backslashes). */
const WIN_TEMP_SEGMENTS = /^(.*?\\appdata\\local\\temp)(?:\\|$)/;
/** The same folder seen from WSL through /mnt/<drive>. NTFS ignores case, so this match does too. */
const WSL_TEMP = /^(\/mnt\/[a-z]\/users\/[^/]+\/appdata\/local\/temp)(?:\/|$)/i;

export function osName(platform: NodeJS.Platform | string): OsName {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

export function platformAdapter(deps: PlatformDeps = {}): PlatformAdapter {
  const name = osName(deps.platform ?? process.platform);
  const api = name === "win32" ? path.win32 : path.posix;
  const fold = name !== "linux";
  const sep = api.sep;
  const homedir = deps.homedir ?? (() => os.homedir());
  const tmpdir = deps.tmpdir ?? (() => os.tmpdir());
  const env = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const realpath = deps.realpath ?? ((p: string) => fs.realpathSync.native(p));
  const statfs = deps.statfs ?? ((p: string): StatfsLike => fs.statfsSync(p));

  /** Separators and dots normalized, trailing separator dropped (a bare root keeps its own). Case untouched. */
  const tidy = (p: string): string => {
    let out = api.normalize(name === "win32" ? p.replaceAll("/", "\\") : p);
    const root = api.parse(out).root;
    while (out.length > root.length && out.endsWith(sep)) out = out.slice(0, -1);
    return out;
  };
  const pathKey = (p: string): string => {
    const t = tidy(p);
    return fold ? t.toLowerCase() : t;
  };

  /** An environment value, looked up without regard to case on win32 (Windows variable names ignore case). */
  const envValue = (key: string): string | undefined => {
    const e = env();
    if (name !== "win32") return e[key] || undefined;
    if (e[key]) return e[key];
    const hit = Object.keys(e).find((k) => k.toLowerCase() === key.toLowerCase());
    return (hit && e[hit]) || undefined;
  };
  const realOf = (p: string): string | null => {
    try {
      return realpath(p);
    } catch {
      return null;
    }
  };

  let roots: { root: string; key: string }[] | null = null;
  const rootList = (): { root: string; key: string }[] => {
    if (roots) return roots;
    const tmp = tmpdir();
    const candidates: (string | null | undefined)[] = [tmp, tmp ? realOf(tmp) : null];
    if (name === "darwin") candidates.push(...DARWIN_TEMP);
    else if (name === "linux") candidates.push(envValue("TMPDIR"), ...LINUX_TEMP);
    else {
      const local = envValue("LOCALAPPDATA");
      const system = envValue("SystemRoot");
      candidates.push(envValue("TEMP"), envValue("TMP"), local ? api.join(local, "Temp") : null, system ? api.join(system, "Temp") : null);
    }
    const seen = new Map<string, string>();
    for (const c of candidates) {
      if (!c || !api.isAbsolute(c)) continue;
      const root = tidy(c);
      const key = fold ? root.toLowerCase() : root;
      // A temp root that is a whole disk ("/" or "C:\") would make every path temporary.
      if (root === api.parse(root).root) continue;
      if (!seen.has(key)) seen.set(key, root);
    }
    roots = [...seen].map(([key, root]) => ({ root, key })).sort((a, b) => b.key.length - a.key.length);
    return roots;
  };

  const within = (key: string, rootKey: string): boolean => key === rootKey || key.startsWith(rootKey + sep);

  const tempRootOf = (p: string | null | undefined): string | null => {
    if (!p || !api.isAbsolute(name === "win32" ? p.replaceAll("/", "\\") : p)) return null;
    const t = tidy(p);
    const key = fold ? t.toLowerCase() : t;
    for (const r of rootList()) if (within(key, r.key)) return r.root;
    if (name === "win32") {
      const m = WIN_TEMP_SEGMENTS.exec(key);
      // Lower-casing can change the length of a few non-ASCII names; then the key form is returned.
      if (m) return key.length === t.length ? t.slice(0, m[1].length) : m[1];
    }
    if (name === "linux") {
      const m = WSL_TEMP.exec(t);
      if (m) return m[1];
    }
    return null;
  };

  const diskRoot = (home: string = homedir()): string => {
    if (name === "win32") return path.win32.parse(home.replaceAll("/", "\\")).root;
    return home && api.isAbsolute(home) ? tidy(home) : "/";
  };

  const diskStatus = (home: string = homedir()): DiskStatus | null => {
    let root = diskRoot(home);
    let st: StatfsLike;
    try {
      st = statfs(root);
    } catch {
      if (name === "win32" || root === "/") return null;
      root = "/";
      try {
        st = statfs(root);
      } catch {
        return null;
      }
    }
    const bsize = Number(st.bsize), blocks = Number(st.blocks), bavail = Number(st.bavail);
    if (![bsize, blocks, bavail].every(Number.isFinite) || bsize <= 0 || blocks <= 0 || bavail < 0) return null;
    const total_bytes = bsize * blocks;
    const free_bytes = bsize * bavail;
    // bavail * 100 / blocks keeps whole-number percents exact (15, not 14.999...).
    const free_pct = (bavail * 100) / blocks;
    return { root, total_bytes, free_bytes, free_pct, low: free_pct < DISK_LOW_PCT || free_bytes < DISK_LOW_BYTES };
  };

  return { os: name, pathApi: api, tempRoots: () => rootList().map((r) => r.root), tempRootOf, diskRoot, diskStatus, pathKey, homeDir: () => homedir() };
}
