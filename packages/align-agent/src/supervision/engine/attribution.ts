// Where spend and work go, as a person reads it: one focus key per session. Temp folders group by what ran there
// ("temp/verifier"), classified work by project, repositories by their last two folder names, other folders by their
// workstream name. Pure string work over values already in the ledger: no file system and no subprocess.
//
// The person's focus targets ("aim for 60% of spend on code/repo-a") live here too: readFocusTargets and
// setFocusTargets, the only writer of fleet_state.focus_targets_json (align focus).
import type { Db } from "../db/open.ts";
import { hasTable, stmt } from "../db/open.ts";
import type { PlatformAdapter } from "../platform/os.ts";
import { scrubText } from "../scrub.ts";

export interface FocusKey {
  /** Stable key the audit groups by and `align focus` matches: control characters removed, at most 120 characters. */
  key: string;
  /** The key for display: safeLabel(key). */
  label: string;
  temp: boolean;
  repo_root: string | null;
}

export interface FocusSource {
  cwd: string | null;
  repo_root: string | null;
  workstream_id: string | null;
  /** The classified project name (workstream_projects joined to projects), when there is one. */
  project_name: string | null;
}

const KEY_MAX = 120;
const LABEL_MAX = 60;
const NAME_MAX = 100;

/** C0 and C1 control characters and DEL become spaces; invisible format characters (bidi overrides, zero width) go. */
function stripControls(s: string): string {
  return s.replace(/\p{Cc}+/gu, " ").replace(/\p{Cf}+/gu, "").replace(/ {2,}/g, " ").trim();
}

/** Cut to at most max characters without splitting a surrogate pair; a cut ends in "...". */
function capChars(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length <= max ? s : `${cps.slice(0, max - 3).join("").trimEnd()}...`;
}

/** A trailing run that looks generated (mkdtemp, mktemp, timestamps): it holds a digit, or both upper and lower case. */
const looksGenerated = (s: string): boolean => /\d/.test(s) || (/[a-z]/.test(s) && /[A-Z]/.test(s));

/**
 * The group name of one temp folder: a trailing generated run of 6 or more letters and digits is dropped with its
 * separator ("verifier-a1b2c3d4" -> "verifier", "tmp.AbCdEf12" -> "tmp"), other digit runs become N ("job-12" ->
 * "job-N"), and a name that was nothing but generated characters becomes "temp". A plain word is kept whole
 * ("verifier", "my-project").
 */
function groupName(name: string): string {
  const m = /[-_.]?([A-Za-z0-9]{6,})$/.exec(name);
  let stem = m && looksGenerated(m[1]) ? name.slice(0, m.index) : name;
  stem = stem.replace(/[-_.]+$/, "").replace(/\d+/g, "N");
  return capChars(stripControls(stem), NAME_MAX) || "temp";
}

/**
 * "temp/<name>" for a working folder inside a temp root: <name> is the first folder under the root, with a generated
 * suffix stripped (groupName). On macOS, when the root matched is /var/folders itself, the per-user layers
 * (<2 chars>/<id>/T) are skipped so another user's temp folder groups the same way. `root` is what
 * PlatformAdapter.tempRootOf returned for cwd; pathApi decides the separator (win32 also accepts "/").
 */
export function tempGroup(cwd: string, root: string, pathApi: PlatformAdapter["pathApi"]): string {
  const win = pathApi.sep === "\\";
  const norm = (p: string): string => {
    let out = pathApi.normalize(win ? p.replaceAll("/", "\\") : p);
    const top = pathApi.parse(out).root;
    while (out.length > top.length && out.endsWith(pathApi.sep)) out = out.slice(0, -1);
    return out;
  };
  const c = norm(cwd);
  const r = norm(root);
  // tempRootOf may have matched without regard to case (darwin, win32), so the prefix test ignores case too.
  let rest = "";
  if (c.toLowerCase() === r.toLowerCase()) rest = "";
  else if (c.length > r.length && c.toLowerCase().startsWith(r.toLowerCase()) && c.slice(r.length).startsWith(pathApi.sep)) rest = c.slice(r.length + 1);
  else {
    const rel = pathApi.relative(r, c);
    rest = rel.startsWith("..") || pathApi.isAbsolute(rel) ? "" : rel;
  }
  let parts = rest.split(pathApi.sep).filter(Boolean);
  if (!win && /(^|\/)var\/folders$/i.test(r) && parts.length >= 3 && /^[^/]{2}$/.test(parts[0]) && /^[TCX0]$/.test(parts[2])) parts = parts.slice(3);
  return `temp/${groupName(parts[0] ?? "")}`;
}

/** The last two folder names of a path ("/syn/code/repo-a" -> "code/repo-a"), joined with "/" on every OS. */
function lastTwo(p: string, pathApi: PlatformAdapter["pathApi"]): string | null {
  const win = pathApi.sep === "\\";
  const parts = pathApi.normalize(win ? p.replaceAll("/", "\\") : p).split(pathApi.sep).filter((x) => x && !/^[A-Za-z]:$/.test(x));
  return parts.length ? parts.slice(-2).join("/") : null;
}

/**
 * The focus key of one session's work, first match wins: a temp group when its folder (cwd, else repo_root) is inside a
 * temp root; the classified project name; the last two folder names of repo_root; the workstream name outside git
 * ("<name>@nogit"); else "other".
 */
export function focusKey(row: FocusSource, pa: PlatformAdapter): FocusKey {
  const where = row.cwd || row.repo_root;
  const root = where ? pa.tempRootOf(where) : null;
  const make = (raw: string, temp: boolean): FocusKey => {
    const key = capChars(stripControls(raw), KEY_MAX) || "other";
    return { key, label: safeLabel(key), temp, repo_root: row.repo_root };
  };
  if (where && root) return make(tempGroup(where, root, pa.pathApi), true);
  if (row.project_name && stripControls(row.project_name)) return make(row.project_name, false);
  const repo = row.repo_root ? lastTwo(row.repo_root, pa.pathApi) : null;
  if (repo) return make(repo, false);
  const nogit = row.workstream_id?.endsWith("@nogit") ? row.workstream_id.slice(0, -"@nogit".length) : null;
  if (nogit && stripControls(nogit)) return make(nogit, false);
  return make("other", false);
}

/**
 * A label safe to print or hand to a model: control and invisible format characters removed, secrets scrubbed
 * (scrubText, defense in depth: labels come from folder and project names), at most 60 characters.
 */
export function safeLabel(s: string): string {
  return capChars(scrubText(stripControls(String(s ?? ""))), LABEL_MAX);
}

/**
 * A focus key as align focus prints it: whole, so the printed text can be typed back to align focus clear or set.
 * Keys are stored without control characters (focusTargetsError); any that a hand-edited ledger holds are removed here,
 * and a stored key longer than 120 characters (which align focus never writes) is cut.
 */
export function printableKey(s: string): string {
  return capChars(stripControls(String(s ?? "")), KEY_MAX);
}

/**
 * A string with the dashes that read as punctuation (figure dash, en dash, em dash, horizontal bar, minus sign) turned
 * into plain hyphens. The audit's text prints folder names this way, so focus targets are compared in this form too: a
 * key copied from the text ("notes-draft") names the folder whose real name has an en dash.
 */
export function foldDashes(s: string): string {
  return s.replace(/[\u2012-\u2015\u2212]/g, "-");
}

/** Whether a target's match names this focus key: its key or its label, compared with dashes folded (foldDashes). */
export function targetMatches(match: string, fk: Pick<FocusKey, "key" | "label">): boolean {
  const m = foldDashes(match);
  return m === foldDashes(fk.key) || m === foldDashes(fk.label);
}

/** One focus target: the share of priced spend (percent) a person aims to put on one focus key. */
export interface FocusTarget {
  /** A focus key as the audit prints it (FocusKey.key, or its label). */
  match: string;
  /** 0 to 100. */
  share: number;
}

/** Longest focus key a target may name (FocusKey.key is at most this long). */
export const FOCUS_MATCH_MAX = KEY_MAX;
export const FOCUS_TARGETS_TOO_HIGH = "Targets add up to more than 100%.";

/**
 * Why this one target cannot be stored, or null when it can: the match is 1 to 120 characters with no control
 * characters and no space at either end, and the share a whole number from 0 to 100. readFocusTargets drops stored
 * entries that fail this, so what align focus list and the audit show is always something setFocusTargets accepts.
 */
function focusTargetEntryError(t: { match?: unknown; share?: unknown } | null | undefined): string | null {
  const match = t?.match;
  if (typeof match !== "string" || !match.trim() || match !== match.trim()) return "A focus key cannot be empty or start or end with a space.";
  if (Array.from(match).length > KEY_MAX) return `A focus key is at most ${KEY_MAX} characters.`;
  if (/[\p{Cc}\p{Cf}]/u.test(match)) return "A focus key cannot contain control characters.";
  const share = t?.share;
  if (typeof share !== "number" || !Number.isInteger(share) || share < 0 || share > 100) return "A target share is a whole number from 0 to 100.";
  return null;
}

/**
 * Why these targets cannot be stored, or null when they can: every entry passes focusTargetEntryError, no match is
 * repeated (dashes folded, so two keys that print the same are one), and all shares together are at most 100.
 */
export function focusTargetsError(targets: readonly FocusTarget[]): string | null {
  const seen = new Set<string>();
  let sum = 0;
  for (const t of targets) {
    const err = focusTargetEntryError(t);
    if (err) return err;
    const key = foldDashes(t.match);
    if (seen.has(key)) return `The focus key ${safeLabel(t.match)} is listed twice.`;
    seen.add(key);
    sum += t.share;
  }
  return sum > 100 ? FOCUS_TARGETS_TOO_HIGH : null;
}

/** Whether fleet_state and its focus_targets_json column exist (a v13 ledger has neither). */
function hasFocusColumn(db: Db): boolean {
  if (!hasTable(db, "fleet_state")) return false;
  return (db.prepare("PRAGMA table_info(fleet_state)").all() as { name: string }[]).some((c) => c.name === "focus_targets_json");
}

/**
 * The person's focus targets, in the order they were set. A ledger without fleet_state (v13) or an empty or unreadable
 * value gives none. Each stored entry must pass the same per-entry rules setFocusTargets enforces (focusTargetEntryError:
 * a whole-number share, a trimmed key of at most 120 characters with no control characters); an entry that does not, or
 * repeats an earlier key, is left out. So list, the audit and the next set all see one list that setFocusTargets
 * accepts, and that set writes it back clean. Never throws on stored data.
 */
export function readFocusTargets(db: Db): FocusTarget[] {
  try {
    if (!hasFocusColumn(db)) return [];
    const row = db.prepare("SELECT focus_targets_json AS v FROM fleet_state WHERE id = 1").get() as { v: string | null } | undefined;
    if (!row?.v) return [];
    const parsed: unknown = JSON.parse(row.v);
    if (!Array.isArray(parsed)) return [];
    const out: FocusTarget[] = [];
    const seen = new Set<string>();
    for (const e of parsed) {
      if (!e || typeof e !== "object" || focusTargetEntryError(e as { match?: unknown; share?: unknown })) continue;
      const { match, share } = e as FocusTarget;
      const key = foldDashes(match);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ match, share });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Replace the focus targets (the only writer of fleet_state.focus_targets_json). An empty list stores NULL. Throws when
 * focusTargetsError finds a problem or the ledger has no fleet_state table (open it with openDb, which upgrades it).
 */
export function setFocusTargets(db: Db, targets: readonly FocusTarget[], now: number): void {
  const err = focusTargetsError(targets);
  if (err) throw new Error(err);
  if (!hasFocusColumn(db)) throw new Error("This Align ledger is older than this build; open it with align-d or align focus to upgrade it.");
  const value = targets.length ? JSON.stringify(targets.map((t) => ({ match: t.match, share: t.share }))) : null;
  stmt(db, "INSERT OR IGNORE INTO fleet_state (id, on_a_call, updated_at) VALUES (1, 0, ?)").run(now);
  stmt(db, "UPDATE fleet_state SET focus_targets_json = ?, updated_at = ? WHERE id = 1").run(value, now);
}
