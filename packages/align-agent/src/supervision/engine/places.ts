// Which checkout a call worked in. A session sits in one checkout, but `cd ../other && npm test` runs in another one,
// and so does an edit by absolute path. An event is filed under its session's checkout; when it worked in another one,
// exec_events.checkout names that one by its real path, and check_dirs holds the folder of each check in the line, so
// that engine/status.ts judges every checkout by what happened in it.
import fs from "node:fs";
import path from "node:path";
import { realPath } from "../block-rules.ts";
import { gitDirFor, resolveRepo } from "../workstream.ts";
import { isCodeFile } from "./codefiles.ts";
import { checkParts, type CheckPart } from "./commands.ts";
import { shellCommands, type ShellCommand } from "./shell-actions.ts";

/** A checkout ("" for the session's own) and the folder below it ("" for its top; absolute when it is in no repository). */
type Place = [checkout: string, dir: string];

const CACHE_MS = 10_000;
const CACHE_MAX = 2000;
const reals = new Map<string, { at: number; real: string }>();

function realOf(folder: string, now: number): string {
  const hit = reals.get(folder);
  if (hit && Math.abs(now - hit.at) < CACHE_MS) return hit.real;
  if (reals.size >= CACHE_MAX) reals.clear();
  const real = realPath(folder);
  reals.set(folder, { at: now, real });
  return real;
}

/** `at` below `top`: "" for the same folder, null when it lies elsewhere. */
function below(top: string, at: string): string | null {
  const rel = path.relative(top, at);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}

/** The checkout a folder is in. A submodule belongs to the checkout that holds it, whose checks cover it. */
function checkoutOf(folder: string, now: number): string | null {
  const repo = resolveRepo(folder, now).repo_root;
  const held = repo !== null && /[\\/]\.git[\\/](.*[\\/])?modules[\\/]/.test(gitDirFor(repo) ?? "") ? checkoutOf(path.dirname(repo), now) : null;
  return held ?? repo;
}

/**
 * Where a folder is, seen from a session at `own` (its checkout, or its folder outside git), through symbolic links. A
 * folder in no repository, or in one that is gone, counts for the session's own: what ran there was run for its work.
 */
function placeOf(folder: string, own: string, now: number): Place {
  const at = path.resolve(folder);
  const inOwn = below(own, at);
  if (inOwn !== null && checkoutOf(at, now) === own) return ["", inOwn];
  const real = realOf(at, now);
  const top = realOf(own, now);
  const repo = checkoutOf(real, now);
  if (repo !== null && repo !== top) return [repo, below(repo, real) ?? ""];
  return ["", below(top, real) ?? inOwn ?? real];
}

/** The other checkout a code file lies in, or null for the session's own. `from` is the folder a relative path starts in. */
export function editCheckout(file: string | null | undefined, own: string | null, from: string | null, now: number): string | null {
  if (!file || own === null || !isCodeFile(file)) return null;
  const at = path.isAbsolute(file) ? file : from ? path.resolve(from, file) : null;
  return at === null ? null : placeOf(path.dirname(at), own, now)[0] || null;
}

export interface CheckPlaces {
  /** The first checkout a check ran in that is not the session's own. */
  checkout: string | null;
  /** exec_events.check_dirs: a Place per check, null for one whose folder the line does not say. Null when all ran at the top of the own checkout. */
  dirs: string | null;
}

const MOVES = /(^|[\s;&|({])(cd|pushd|popd|chdir)\s/;

/** Where the checks of a command line ran, for a line that started in `from`. */
export function checkPlaces(cmd: string, own: string | null, from: string | null, now: number): CheckPlaces {
  const start = from ?? own;
  const moves = MOVES.test(cmd);
  if (own === null || start === null || !path.isAbsolute(start) || (!moves && start === own)) return { checkout: null, dirs: null };
  const parts = checkParts(cmd);
  const commands = moves ? shellCommands(cmd, start, false).commands : [];
  let next = 0;
  const folderOf = (p: CheckPart): string | null => {
    if (p.host !== null) return null;
    if (!moves) return start;
    const i = commands.findIndex((c, n) => n >= next && runs(c, p.words));
    if (i < 0) return path.resolve(start, p.dir ?? "");
    next = i + 1;
    return commands[i].dir;
  };
  // A line with no known checker is the mission's own check command: it ran where its last command did.
  const folders = parts.length ? parts.map(folderOf) : [moves ? commands.at(-1)?.dir ?? null : start];
  const places = folders.map((f, i): Place | null => (f === null ? null : placeOf(arrived(f, start, parts[i]?.dir ?? null), own, now)));
  return {
    checkout: places.find((p) => p?.[0])?.[0] ?? null,
    dirs: moves || places.some((p) => p && (p[0] || p[1])) ? JSON.stringify(places) : null,
  };
}

/** checkParts and the shell reader read one line two ways: whether this command is the check with these words. */
function runs(c: ShellCommand, words: readonly string[]): boolean {
  const all = [c.name, ...c.args.map((a) => a.text)];
  const from = all.length - words.length;
  return from >= 0 && path.basename(all[from]) === words[0] && words.every((w, i) => i === 0 || all[from + i] === w);
}

/** Claude Code reports the folder a line ended in once it is over, so `cd web && npm test` can seem to start in web. */
function arrived(folder: string, start: string, dir: string | null): string {
  return dir && start !== folder && start.endsWith(path.sep + dir) && !fs.existsSync(folder) ? start : folder;
}

const placesIn = (dirs: string): (Place | null)[] => JSON.parse(dirs) as (Place | null)[];

/** The checks of a stored line by the checkout they ran in ("" for the row's own), each with its folder there. */
export function checksByCheckout(cmd: string | null, repo_root: string | null, dirs: string | null): Map<string, CheckPart[]> {
  const places = dirs === null ? null : placesIn(dirs);
  const parts = checkParts(cmd, places ? null : repo_root);
  const out = new Map<string, CheckPart[]>(parts.length ? [] : [[places?.[0]?.[0] ?? "", []]]);
  parts.forEach((p, i) => {
    const [checkout, dir] = places?.[i] ?? ["", p.dir];
    out.set(checkout, [...(out.get(checkout) ?? []), { ...p, dir: dir || null }]);
  });
  return out;
}

/** Whether Align followed every folder of a line; with `checkout`, whether every check also ran in that one ("" for the row's own). */
export function followed(dirs: string | null, checkout?: string): boolean {
  return dirs !== null && placesIn(dirs).every((p) => p !== null && (checkout === undefined || (p[0] === checkout && !path.isAbsolute(p[1]))));
}

/** The folder of a check that ran in no repository, or null when all of the line ran in one. */
export function outsideFolder(dirs: string | null): string | null {
  return dirs === null ? null : placesIn(dirs).find((p) => p !== null && !p[0] && path.isAbsolute(p[1]))?.[1] ?? null;
}

const gone = new Map<string, { at: number; gone: boolean }>();
/** Folders that hold a disk's or a network drive's folder while it is connected. */
const MOUNTS = /^\/(Volumes|mnt|media(\/[^/]+)?|run\/media(\/[^/]+)?)$/;

/** Whether a checkout was removed. One on a disk that is not connected now was not. */
export function checkoutGone(root: string, now: number): boolean {
  const hit = gone.get(root);
  if (hit && Math.abs(now - hit.at) < CACHE_MS) return hit.gone;
  let up = root;
  while (!fs.existsSync(up) && up !== path.dirname(up)) up = path.dirname(up);
  const is = up !== root && up !== path.dirname(up) && !MOUNTS.test(up);
  if (gone.size >= CACHE_MAX) gone.clear();
  gone.set(root, { at: now, gone: is });
  return is;
}
