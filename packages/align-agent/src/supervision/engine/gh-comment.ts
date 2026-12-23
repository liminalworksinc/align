// The sticky pull request comment (PLAN PR 6 task 2): one comment per pull request that Align keeps up to date, found
// by a marker on its first line (`<!-- align-pr-receipt:v1 -->`, or `<!-- align-audit:v1 -->` for audit receipts).
// `align update --post-pr` and `align audit --post-pr` call this after the person confirmed the exact body.
//
// Every step is one run of the person's own GitHub CLI through the ExecPort (platform/exec.ts): an argument vector,
// never a shell, the gh.ts time and output limits, and the gh.ts environment (GH_ENV added, GH_HOST and GH_REPO taken
// out). github.com only, as in platform/gh.ts:
//
//   1. gh repo view --json nameWithOwner,url              (in cwd; gh.ts whoRepo, which refuses a repository on another
//                                                           host with GH_OTHER_HOST_NOTE; skipped when the caller names
//                                                           the repository, as the update and audit commands do)
//   2. gh api --hostname github.com user                   (the signed-in login)
//   3. gh api --hostname github.com --paginate repos/<owner>/<name>/issues/<pr>/comments?per_page=100 --jq <filter>
//   4. gh api --hostname github.com -X PATCH repos/<owner>/<name>/issues/comments/<id> --input -   (the newest comment
//      by that login whose body starts with the marker)
//      or gh api --hostname github.com -X POST repos/<owner>/<name>/issues/<pr>/comments --input -  (none found)
//
// The body goes to gh on stdin as {"body": ...} (ExecOpts.input), never in an argument, so it is not visible in a
// process list. A comment written by anyone else, or one that does not start with the marker, is never edited. The jq
// filter keeps the listing small: only each comment's id, author, time and the first 200 characters of its body come
// back, so a busy pull request still fits in the 1 MB output limit.
//
// What gh prints on stderr is read only to choose one of gh.ts's fixed sentences (GH_NOTES); it is never returned.
import type { ExecPort, ExecResult } from "../platform/exec.ts";
import {
  ghPort, GH_ENV, GH_ENV_DROPPED, GH_HOST_NAME, GH_MAX_BUFFER, GH_NOTES, GH_PR_MAX, GH_TIMEOUT_MS, GH_UNREADABLE_NOTE, type GhFailure,
} from "../platform/gh.ts";
import { isGithubRepo } from "./watches.ts";

/** GitHub refuses a comment body longer than this many characters. */
export const COMMENT_BODY_MAX = 65_536;
/** Characters of each comment's body the listing reads; a marker must fit in them. */
export const COMMENT_HEAD_CHARS = 200;
/** One line of plain characters inside an HTML comment, at most 190 of them. */
const isMarker = (s: string): boolean => s.startsWith("<!--") && s.endsWith("-->") && s.length >= 8 && s.length <= 197 && /^[ -~]+$/.test(s);
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const URL_MAX = 400;

export interface StickyCommentInput {
  /** The repository's folder: gh reads which GitHub repository it is from there. */
  readonly cwd: string;
  readonly pr: number;
  readonly marker: string;
  /** The whole comment; it must start with `marker`. */
  readonly body: string;
  /** The environment gh runs in (default process.env). GH_ENV is added and GH_ENV_DROPPED taken out. */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * The GitHub repository as owner/name, when the caller already knows it: align update and align audit read it from
   * the folder's git settings and have the person confirm exactly that repository and pull request before anything
   * runs. Step 1 is then skipped and every call names this repository. A value that is not owner/name runs nothing.
   */
  readonly repo?: string;
}

export type StickyCommentResult = { ok: true; url: string; action: "created" | "updated" } | { ok: false; error: string };

// gh exits 4 when it needs a sign-in. Only GitHub's own answer counts as not found (gh.ts NOT_FOUND_WORDS): a network
// failure must never read as "the pull request is gone".
const GH_EXIT_AUTH = 4;
const AUTH_WORDS = /gh auth login|not logged in|authentication required|bad credentials|http 401|requires authentication/i;
const NOT_FOUND_WORDS = /\bHTTP 404\b|could not resolve to an? (?:repository|pullrequest|pull request|node)\b/i;
const FORBIDDEN_WORDS = /\bHTTP 403\b/i;
/** A 403 is GitHub refusing this account, not a fault of gh; said apart from the generic error. */
export const GH_FORBIDDEN_NOTE = "GitHub refused this for the signed-in account (it may not be allowed to comment on that pull request).";

/** gh.ts failureOf's mapping (that function is private to gh.ts): one fixed sentence per failure. */
function failureNote(res: ExecResult): string {
  let reason: GhFailure;
  if (res.timedOut) reason = "timeout";
  else if (res.overflow) reason = "too_large";
  else if (res.code === 127) reason = "not_installed";
  else if (res.code === GH_EXIT_AUTH || AUTH_WORDS.test(res.stderr)) reason = "not_signed_in";
  else if (NOT_FOUND_WORDS.test(res.stderr)) reason = "not_found";
  else if (FORBIDDEN_WORDS.test(res.stderr)) return GH_FORBIDDEN_NOTE;
  else reason = "error";
  return GH_NOTES[reason];
}

const failed = (res: ExecResult): boolean => res.code !== 0 || res.timedOut || res.overflow;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * The JSON values in gh's output, one after another: a whole document, one value per line (`--jq`), or the arrays of
 * several pages written back to back (`--paginate` without `--jq` on older gh). Arrays are flattened one level. Null
 * when the output is not a sequence of JSON objects and arrays.
 */
export function jsonValues(text: string): unknown[] | null {
  const out: unknown[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    if (text[i] !== "{" && text[i] !== "[") return null;
    const start = i;
    let depth = 0;
    let inString = false;
    for (; i < n; i++) {
      const c = text[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    if (depth !== 0) return null;
    let v: unknown;
    try {
      v = JSON.parse(text.slice(start, i));
    } catch {
      return null;
    }
    if (Array.isArray(v)) out.push(...v);
    else out.push(v);
  }
  return out;
}

/** The comment's link from GitHub's answer: an https link on github.com, or null. */
function commentUrl(stdout: string): string | null {
  const vals = jsonValues(stdout);
  const doc = vals && vals.length === 1 ? obj(vals[0]) : null;
  const url = doc?.html_url;
  if (typeof url !== "string" || url.length > URL_MAX || !/^https:\/\/github\.com\/[^\s"'<>\\^`{|}]+$/.test(url)) return null;
  return url;
}

interface Listed { id: number; login: string; created_at: string; head: string }

function listed(v: unknown): Listed | null {
  const o = obj(v);
  if (!o) return null;
  const id = o.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return null;
  return {
    id,
    login: typeof o.login === "string" ? o.login : "",
    created_at: typeof o.created_at === "string" ? o.created_at : "",
    head: typeof o.head === "string" ? o.head : "",
  };
}

/** One error sentence: what Align was doing, then gh.ts's fixed reason. */
const refuse = (what: string, note: string): StickyCommentResult => ({ ok: false, error: `${what}: ${note}` });

/**
 * Create or update the sticky comment (the steps are in the file header). Never throws and never rejects for bad input:
 * a pull request number that is not a positive whole number (at most GH_PR_MAX), a marker that is not one
 * `<!-- ... -->` line, a body that does not start with the marker or is longer than COMMENT_BODY_MAX, or an empty
 * folder give { ok: false } and run nothing.
 */
export async function upsertStickyComment(exec: ExecPort, o: StickyCommentInput): Promise<StickyCommentResult> {
  if (!o || typeof o !== "object") return { ok: false, error: "Nothing to post." };
  const { cwd, pr, marker, body } = o;
  if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1 || pr > GH_PR_MAX) return { ok: false, error: "That is not a pull request number." };
  if (typeof marker !== "string" || marker.length > COMMENT_HEAD_CHARS || !isMarker(marker)) return { ok: false, error: "The receipt marker is not valid." };
  if (typeof body !== "string" || !body.startsWith(marker)) return { ok: false, error: "The comment must start with its receipt marker." };
  if (body.length > COMMENT_BODY_MAX) return { ok: false, error: "The receipt is too long for a GitHub comment." };
  if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) return { ok: false, error: "No repository folder was given." };
  if (o.repo !== undefined && !isGithubRepo(o.repo)) return { ok: false, error: "That is not a GitHub repository (owner/name)." };

  const base = o.env && typeof o.env === "object" ? o.env : process.env;
  const env: NodeJS.ProcessEnv = { ...base, ...GH_ENV };
  for (const name of GH_ENV_DROPPED) delete env[name];
  const gh = (args: string[], input?: string): Promise<ExecResult> =>
    exec("gh", args, input === undefined ? { timeoutMs: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, env, cwd } : { timeoutMs: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, env, cwd, input });

  // 1. Which repository: the one the caller names, else asked of gh (github.com only, gh.ts whoRepo).
  let repo: string;
  if (o.repo !== undefined) repo = o.repo;
  else {
    const who = await ghPort({ env: base, exec }).whoRepo(cwd);
    if (!who.ok) return refuse("Could not tell which GitHub repository this folder belongs to", who.note);
    repo = who.value;
  }

  // 2. Who is signed in.
  const user = await gh(["api", "--hostname", GH_HOST_NAME, "user"]);
  if (failed(user)) return refuse("Could not read the signed-in GitHub account", failureNote(user));
  const userVals = jsonValues(user.stdout);
  const login = userVals && userVals.length === 1 ? obj(userVals[0])?.login : null;
  if (typeof login !== "string" || !LOGIN.test(login)) return refuse("Could not read the signed-in GitHub account", GH_UNREADABLE_NOTE);

  // 3. The pull request's comments, newest marker comment by this account first.
  const jq = `.[] | {id: .id, login: .user.login, created_at: .created_at, head: ((.body // "")[0:${COMMENT_HEAD_CHARS}])}`;
  const list = await gh(["api", "--hostname", GH_HOST_NAME, "--paginate", `repos/${repo}/issues/${pr}/comments?per_page=100`, "--jq", jq]);
  if (failed(list)) return refuse(`Could not read the comments on pull request #${pr}`, failureNote(list));
  const vals = jsonValues(list.stdout);
  if (vals === null) return refuse(`Could not read the comments on pull request #${pr}`, GH_UNREADABLE_NOTE);
  const own = vals
    .map(listed)
    .filter((c): c is Listed => c !== null && c.login.toLowerCase() === login.toLowerCase() && c.head.startsWith(marker))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id));

  // 4. Update that comment, or create one. The body is on stdin only.
  const input = JSON.stringify({ body });
  const target = own[0];
  const res = target
    ? await gh(["api", "--hostname", GH_HOST_NAME, "-X", "PATCH", `repos/${repo}/issues/comments/${target.id}`, "--input", "-"], input)
    : await gh(["api", "--hostname", GH_HOST_NAME, "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "--input", "-"], input);
  const action = target ? "updated" : "created";
  if (failed(res)) return refuse(target ? `Could not update the receipt on pull request #${pr}` : `Could not post the receipt on pull request #${pr}`, failureNote(res));
  // gh exited 0, so GitHub accepted the comment. Its own link is used when the answer can be read; otherwise the pull
  // request's page, which shows the comment.
  return { ok: true, url: commentUrl(res.stdout) ?? `https://${GH_HOST_NAME}/${repo}/pull/${pr}`, action };
}
