// Path prefixes too broad to stand for one project. Kept dependency-free so the database migration can use it.
import os from "node:os";

const BROAD_ROOTS = new Set(["/Users", "/home", "/tmp", "/private", "/private/tmp", "/private/var", "/var", "/opt", "/Volumes", "/usr", "/etc", "/mnt", "/media", "/root"]);

/**
 * A prefix too broad to mean one project: "/", the home folder, an OS root such as /Users or /tmp, or any path with
 * fewer than two segments. Stored as a project prefix, "/" once swallowed every new folder on the machine.
 */
export function isBroadPrefix(p: string | null | undefined, home = os.homedir()): boolean {
  if (!p) return true;
  const t = p.length > 1 ? p.replace(/\/+$/, "") : p;
  if (t === "/" || t === "" || t === home.replace(/\/+$/, "") || BROAD_ROOTS.has(t)) return true;
  return t.split("/").filter(Boolean).length < 2;
}
