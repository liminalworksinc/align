// Does a file match one of a path rule's globs? As path.matchesGlob, with two differences a rule needs: a wildcard also
// matches names that start with a dot, and on a volume that ignores case so does the rule.
import fs from "node:fs";
import path from "node:path";
import { realPath } from "../block-rules.ts";
import { UNKNOWN, type FileUse } from "./shell-actions.ts";

/** Stands for a dot on both sides, so a wildcard no longer sees names that start with one as hidden. */
const DOT = "\uE003";
const fold = (s: string, ignoreCase: boolean): string => {
  const t = s.normalize("NFC").replaceAll(".", DOT);
  return ignoreCase ? t.toLowerCase() : t;
};
const MAGIC = /[*?[\]{}()!+@\\]/;

const sensitivity = new Map<string, boolean>();

/** Is a different spelling of this folder's name the same folder? */
function ignoresCase(at: string): boolean {
  let dir = at;
  while (dir !== path.dirname(dir) && !fs.existsSync(dir)) dir = path.dirname(dir);
  const known = sensitivity.get(dir);
  if (known !== undefined) return known;
  let answer = process.platform === "darwin" || process.platform === "win32";
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    const name = path.basename(d);
    const other = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
    if (other === name) continue;
    try {
      const a = fs.statSync(d);
      const b = fs.statSync(path.join(path.dirname(d), other), { throwIfNoEntry: false });
      answer = !!b && a.ino === b.ino && a.dev === b.dev;
    } catch {
      /* keep the platform's usual answer */
    }
    break;
  }
  if (sensitivity.size > 1000) sensitivity.clear();
  sensitivity.set(dir, answer);
  return answer;
}

/** `file` below `root`, or null when it is not. */
function below(root: string, file: string): string | null {
  const rel = path.relative(root, file);
  return rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel) ? rel : null;
}

/** Returns the first of `globs` a file use matches, or null. Globs are absolute, or relative to the repository's root. */
export function pathMatcher(globs: readonly string[]): (use: FileUse, root: string | null) => string | null {
  const packed = new Set<string>();
  const dirs = new Map<string, { real: string; ignoreCase: boolean }>();
  const about = (file: string) => {
    const dir = path.dirname(file);
    let known = dirs.get(dir);
    if (!known) dirs.set(dir, (known = { real: realPath(dir), ignoreCase: ignoresCase(dir) }));
    return known;
  };
  const match = (use: FileUse, root: string | null): string | null => {
    const names = [use.path];
    let ignoreCase = false;
    const realRoot = root && about(path.join(root, "x")).real;
    if (path.isAbsolute(use.path)) {
      const info = about(use.path);
      ignoreCase = info.ignoreCase;
      const real = realPath(path.join(info.real, path.basename(use.path)));
      if (real !== use.path) names.push(real);
    }
    for (const n of [...names]) for (const r of root ? [root, realRoot!] : []) {
      const rel = path.isAbsolute(n) ? below(r, n) : null;
      if (rel && !names.includes(rel)) names.push(rel);
    }
    // A command that takes a whole folder takes what is in it.
    const all = use.tree ? names.flatMap((n) => [n, path.join(n, UNKNOWN)]) : names;
    for (const given of globs) {
      const glob = given.replace(/^(?:\.\/)+/, "");
      const folded = fold(glob, ignoreCase);
      if (all.some((n) => path.matchesGlob(n, glob) || path.matchesGlob(fold(n, ignoreCase), folded))) return given;
      const full = path.isAbsolute(glob) ? glob : root && path.join(root, glob);
      if (!full) continue;
      if (use.pattern && !MAGIC.test(glob) && path.matchesGlob(fold(full, ignoreCase).replaceAll(DOT, "."), fold(use.pattern, ignoreCase).replaceAll(DOT, "."))) return given;
      if (use.tree && !use.named && (use.op === "edit" || use.packs)) {
        // Deleting or moving a folder also takes the protected folder inside it. So does packing or copying it.
        const fixed = full.split("/");
        const magic = fixed.findIndex((part) => MAGIC.test(part));
        const kept = magic < 0 ? full : fixed.slice(0, magic).join("/");
        if (magic !== 0 && names.some((n) => path.isAbsolute(n) && kept.length > (root ?? "").length && below(fold(n, ignoreCase), fold(kept, ignoreCase)) !== null && (!use.packs || (fs.existsSync(kept) && !isLeftOut(use.packs, path.relative(n, kept)))))) return given;
      }
    }
    // What stands right inside a folder that is packed: `**/.env` covers a file there.
    if (use.packs && path.isAbsolute(use.path) && packed.size < MAX_PACKED_FOLDERS && !packed.has(use.path)) {
      packed.add(use.path);
      for (const name of entries(use.path)) {
        if (isLeftOut(use.packs, name)) continue;
        const glob = match({ ...use, path: path.join(use.path, name), tree: false, packs: undefined }, root);
        if (glob) return glob;
      }
    }
    return null;
  };
  return match;
}

const MAX_PACKED_FOLDERS = 10;
const entries = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).slice(0, 500);
  } catch {
    return [];
  }
};
/** Is a path inside a packed folder among the names left out? `*.log` and the like are taken as patterns. */
const isLeftOut = (names: readonly string[], rel: string): boolean =>
  names.some((n) => n && (rel === n || rel.startsWith(`${n}/`) || rel.split("/").some((part) => part === n || (MAGIC.test(n) && path.matchesGlob(fold(part, false), fold(n, false))))));
