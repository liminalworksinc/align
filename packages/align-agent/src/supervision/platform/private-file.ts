// Is a file or directory private to the current user? The rule pause.ts:10-13 and :28 apply today, as a pure check on
// a stat the caller already took (with lstat, so a symlink is never followed and never passes).
//
// POSIX: the right type, no group or other permission bits (mode & 0o077 is 0), and owned by this process's user
// when the platform reports one. Windows has no meaningful mode bits; privacy there comes from the ACL that
// platform/perms.ts sets on the Align home, so the check reduces to the type and the size cap.
//
// Import-light: node:fs types only. Hooks call this on every tool call.
import type { Stats } from "node:fs";

function ownedByCurrentUser(st: Stats): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === undefined || st.uid === uid;
}

/**
 * A regular file, private to the current user, and at most `maxBytes` long when a cap is given. False for a missing
 * stat, a symlink, a directory or any other type. On win32 only the type and the cap are checked.
 */
export function isPrivateFileStat(st: Stats | undefined, platform: NodeJS.Platform = process.platform, maxBytes?: number): boolean {
  if (!st || typeof st.isFile !== "function" || !st.isFile()) return false;
  if (maxBytes !== undefined && !(st.size <= maxBytes)) return false;
  if (platform === "win32") return true;
  return (st.mode & 0o077) === 0 && ownedByCurrentUser(st);
}

/** A directory, private to the current user. False for a missing stat, a symlink or a file. On win32 only the type. */
export function isPrivateDirStat(st: Stats | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!st || typeof st.isDirectory !== "function" || !st.isDirectory()) return false;
  if (platform === "win32") return true;
  return (st.mode & 0o077) === 0 && ownedByCurrentUser(st);
}
