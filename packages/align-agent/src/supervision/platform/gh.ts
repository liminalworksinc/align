// GitHub, read through the person's own GitHub CLI (D5, PLAN B9 and PR 5 task 4). The watchdog asks about a pull
// request, the checks of a commit, one Actions run and the tail of its failed log; `align watch` asks which repository
// a folder belongs to. Nothing here writes to GitHub.
//
// Every question is one run of `gh` through the ExecPort (platform/exec.ts): an argument vector, never a shell, with a
// time limit and an output limit. This module never starts a program itself.
//
//   pull           gh api --hostname github.com repos/<repo>/pulls/<n>
//   checks         gh api --hostname github.com repos/<repo>/commits/<sha>/check-runs?per_page=100[&page=<n>]
//                  gh api --hostname github.com repos/<repo>/commits/<sha>/status?per_page=100[&page=<n>]
//   run            gh api --hostname github.com repos/<repo>/actions/runs/<id>
//   failedLogTail  gh run view <id> --repo github.com/<repo> --log-failed
//   whoRepo        gh repo view --json nameWithOwner,url                    (in the given folder)
//
// Rules:
//   - github.com only. A watch row holds owner/name and no host, so every question names github.com itself: gh's own
//     choice of host (GH_HOST, the one signed-in host, the folder's remote) differs between the person's shell and the
//     background service. GH_HOST and GH_REPO are taken out of the environment gh runs in, and whoRepo refuses a
//     folder whose repository is on another host (GH_OTHER_HOST_NOTE).
//   - Both lists of a commit's checks are read 100 at a time, at most GH_PAGES_MAX pages each. Checks past that are
//     counted as pending and reported in `unread`, never as passed.
//   - The repository is checked with the watch rule (engine/watches.ts isGithubRepo) and every number and commit id is
//     checked before any argument is built. A value that fails never reaches a command line: no program runs.
//   - The environment is the caller's plus GH_PROMPT_DISABLED=1, NO_COLOR=1 and GH_NO_UPDATE_NOTIFIER=1, so gh never
//     waits for a person, colors nothing and prints no update notice; and without GH_HOST and GH_REPO.
//   - 20 seconds per run; 1 MB of output, 8 MB for a failed log.
//   - What gh prints on stderr is read only to tell "not signed in" and "not found" apart. It is never stored and
//     never returned: every failure carries one of the fixed sentences below.
//   - Text GitHub returns (a title, a branch, a check name, a log) is other people's text. Names are cut and cleaned
//     of control characters here, and a log loses its color codes and control characters; the caller still treats all
//     of it as untrusted and scrubs a log for secrets before showing it.
//
// Nothing here touches the OS at import time.
import { clipText, isGithubRepo } from "../engine/watches.ts";
import { stripUnsafeText } from "../engine/text-checks.ts";
import { realExec, type ExecPort, type ExecResult } from "./exec.ts";

export type GhFailure = "not_installed" | "not_signed_in" | "not_found" | "timeout" | "too_large" | "error";
/**
 * A failure may say how many runs of gh were made before it (`calls`): checks() reads pages of two lists, and a page
 * that fails after others were read still leaves those runs spent against the person's hourly quota.
 */
export type GhResult<T> = { ok: true; value: T } | { ok: false; reason: GhFailure; note: string; calls?: number };

export interface GhPull {
  state: "open" | "closed";
  merged: boolean;
  head_sha: string;
  head_ref: string;
  title: string;
}
export interface GhFailedCheck {
  name: string;
  /** The Actions run behind the check (from its details link), or null for a check that is not an Actions job. */
  run_id: number | null;
  url: string | null;
  /**
   * Why the check counts as failed: a check run's conclusion (failure, timed_out, cancelled, action_required,
   * startup_failure) or a commit status's state (failure, error). A caller that asks someone to fix a failure reads
   * this: a cancelled check, or one that waits for an approval, is reported and is not a failure to fix.
   */
  conclusion: string;
}
export interface GhChecks {
  total: number;
  /** Checks that have not finished, plus the checks that were not read (`unread`). */
  pending: number;
  failed: GhFailedCheck[];
  passed: number;
  /** Checks GitHub counted that this port did not read (past GH_PAGES_MAX pages of a list). Part of `pending`. */
  unread: number;
  /** How many runs of gh this answer took: one per page of each of the two lists (2 to 2 * GH_PAGES_MAX). A failed answer carries its own `calls` (GhResult). */
  calls?: number;
}
export interface GhRun {
  status: string;
  conclusion: string | null;
  head_sha: string;
  name: string;
}

export interface GithubPort {
  pull(repo: string, pr: number): Promise<GhResult<GhPull>>;
  checks(repo: string, sha: string): Promise<GhResult<GhChecks>>;
  run(repo: string, run_id: number): Promise<GhResult<GhRun>>;
  failedLogTail(repo: string, run_id: number, lines: number): Promise<GhResult<string>>;
  whoRepo(cwd: string): Promise<GhResult<string>>;
}

export const GH_TIMEOUT_MS = 20_000;
export const GH_MAX_BUFFER = 1024 * 1024;
export const GH_LOG_MAX_BUFFER = 8 * 1024 * 1024;
/** The variables added to every gh run. */
export const GH_ENV: Readonly<Record<string, string>> = Object.freeze({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" });
/** The one sentence each failure carries. Nothing gh printed is ever part of a note. */
export const GH_NOTES: Readonly<Record<GhFailure, string>> = Object.freeze({
  not_installed: "The GitHub CLI (gh) is not installed.",
  not_signed_in: "Sign in with `gh auth login`.",
  not_found: "GitHub has no such repository, pull request, commit or run, or this account cannot see it.",
  timeout: "GitHub did not answer in time.",
  too_large: "GitHub's answer was too large to read.",
  error: "The GitHub CLI reported an error.",
});
/** The note of an `error` for a value this module refused before running anything, and for an answer it could not read. */
export const GH_INVALID_NOTE = "That is not a valid repository, number, commit id or folder, so nothing was asked.";
export const GH_UNREADABLE_NOTE = "GitHub's answer could not be read.";
/** The one host every question goes to. */
export const GH_HOST_NAME = "github.com";
/** The note of an `error` for a folder whose repository is on another GitHub host (whoRepo). */
export const GH_OTHER_HOST_NOTE = "This folder's repository is not on github.com. Align watches pull requests and CI runs on github.com only.";
/** Variables that would point gh at another host or repository; never passed on. */
export const GH_ENV_DROPPED: readonly string[] = Object.freeze(["GH_HOST", "GH_REPO"]);
/** Checks read per page, and the most pages read of each of a commit's two lists (500 check runs, 500 statuses). */
export const GH_PAGE_SIZE = 100;
export const GH_PAGES_MAX = 5;

/** Largest pull request number (the same bound a watch accepts) and the most lines of a failed log returned. */
export const GH_PR_MAX = 10_000_000;
export const GH_LOG_LINES_MAX = 2_000;
/** Failed checks listed at most; the rest are still counted in `total`. */
export const GH_FAILED_MAX = 50;
const TITLE_MAX = 200, REF_MAX = 255, NAME_MAX = 120, URL_MAX = 400, CWD_MAX = 4_096;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WORD = /^[a-z_]{1,40}$/;

/** gh exits with 4 when a command needs a sign-in. */
const GH_EXIT_AUTH = 4;
const AUTH_WORDS = /gh auth login|not logged in|authentication required|bad credentials|http 401|requires authentication/i;
// Only GitHub's own answer counts as not found. "no such host" or "could not resolve host" is a network failure, and a
// caller must never read an outage as "the pull request is gone".
const NOT_FOUND_WORDS = /\bHTTP 404\b|could not resolve to an? (?:repository|pullrequest|pull request|node)\b/i;

/** A check run conclusion or commit status that means the check failed. Everything else finished is a pass. */
const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "error"]);

const fail = (reason: GhFailure, note: string = GH_NOTES[reason]): { ok: false; reason: GhFailure; note: string } => ({ ok: false, reason, note });
const invalid = (): { ok: false; reason: GhFailure; note: string } => fail("error", GH_INVALID_NOTE);
const unreadable = (): { ok: false; reason: GhFailure; note: string } => fail("error", GH_UNREADABLE_NOTE);

const wholeIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
/** One clean line of at most `max` characters from text GitHub returned. */
const line = (v: unknown, max: number): string => clipText(stripUnsafeText(v, false).replace(/\s+/g, " ").trim(), max);
const word = (v: unknown): string | null => (typeof v === "string" && WORD.test(v) ? v : null);
function link(v: unknown): string | null {
  if (typeof v !== "string" || v.length > URL_MAX || !/^https:\/\/[^\s"'<>\\^`{|}]+$/.test(v)) return null;
  return v;
}

/** Why a run that did not exit 0 failed. stderr is read here and goes no further. */
function failureOf(res: ExecResult): { ok: false; reason: GhFailure; note: string } {
  if (res.timedOut) return fail("timeout");
  if (res.overflow) return fail("too_large");
  if (res.code === 127) return fail("not_installed");
  if (res.code === GH_EXIT_AUTH || AUTH_WORDS.test(res.stderr)) return fail("not_signed_in");
  if (NOT_FOUND_WORDS.test(res.stderr)) return fail("not_found");
  return fail("error");
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    return obj(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The GitHub port. `deps.env` is the environment gh runs in (GH_ENV is added to it, GH_ENV_DROPPED is taken out);
 * `deps.exec` runs the program (default: the real ExecPort over that environment); `deps.timeoutMs` replaces the 20
 * second limit.
 */
export function ghPort(deps: { env: NodeJS.ProcessEnv; exec?: ExecPort; timeoutMs?: number }): GithubPort {
  const env: NodeJS.ProcessEnv = { ...deps.env, ...GH_ENV };
  for (const name of GH_ENV_DROPPED) delete env[name];
  const exec = deps.exec ?? realExec(env);
  const timeoutMs = typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : GH_TIMEOUT_MS;
  const gh = (args: string[], maxBuffer = GH_MAX_BUFFER, cwd?: string): Promise<ExecResult> =>
    exec("gh", args, cwd === undefined ? { timeoutMs, maxBuffer, env } : { timeoutMs, maxBuffer, env, cwd });
  /** One `gh api <path>` call to github.com, answered as a JSON object. */
  const api = async (path: string): Promise<GhResult<Record<string, unknown>>> => {
    const res = await gh(["api", "--hostname", GH_HOST_NAME, path]);
    if (res.code !== 0 || res.timedOut || res.overflow) return failureOf(res);
    const value = parseJson(res.stdout);
    return value ? { ok: true, value } : unreadable();
  };
  /**
   * One list of a commit's checks (`key` names the array in each answer), read a page at a time until GitHub's own
   * count is reached, a page comes back short, or GH_PAGES_MAX pages were read. `total` is GitHub's count, never less
   * than what was read. A failure carries the pages asked for, the failed one included, as `calls`.
   */
  const list = async (path: string, key: string): Promise<GhResult<{ items: unknown[]; total: number; pages: number }>> => {
    const items: unknown[] = [];
    let total = 0;
    let pages = 0;
    for (let page = 1; page <= GH_PAGES_MAX; page++) {
      pages = page;
      const r = await api(`${path}?per_page=${GH_PAGE_SIZE}${page > 1 ? `&page=${page}` : ""}`);
      if (!r.ok) return { ...r, calls: page };
      const got = Array.isArray(r.value[key]) ? (r.value[key] as unknown[]) : null;
      if (!got) return { ...unreadable(), calls: page };
      items.push(...got);
      total = wholeIn(r.value.total_count, 0, 1_000_000) ? r.value.total_count : items.length;
      if (got.length < GH_PAGE_SIZE || items.length >= total) break;
    }
    return { ok: true, value: { items, total: Math.max(total, items.length), pages } };
  };

  return {
    async pull(repo, pr) {
      if (!isGithubRepo(repo) || !wholeIn(pr, 1, GH_PR_MAX)) return invalid();
      const r = await api(`repos/${repo}/pulls/${pr}`);
      if (!r.ok) return r;
      const head = obj(r.value.head);
      const state = r.value.state;
      const sha = typeof head?.sha === "string" ? head.sha.toLowerCase() : "";
      if ((state !== "open" && state !== "closed") || !SHA.test(sha)) return unreadable();
      return { ok: true, value: { state, merged: r.value.merged === true, head_sha: sha, head_ref: line(head?.ref, REF_MAX), title: line(r.value.title, TITLE_MAX) } };
    },

    async checks(repo, sha) {
      const id = typeof sha === "string" ? sha.toLowerCase() : "";
      if (!isGithubRepo(repo) || !SHA.test(id)) return invalid();
      const runs = await list(`repos/${repo}/commits/${id}/check-runs`, "check_runs");
      if (!runs.ok) return runs;
      const status = await list(`repos/${repo}/commits/${id}/status`, "statuses");
      if (!status.ok) return { ...status, calls: runs.value.pages + (status.calls ?? 1) };
      const listed = runs.value.items;
      const statuses = status.value.items;
      let pending = 0;
      let passed = 0;
      let failedCount = 0;
      const failed: GhFailedCheck[] = [];
      const addFailed = (name: unknown, url: unknown, conclusion: string): void => {
        failedCount += 1;
        if (failed.length >= GH_FAILED_MAX) return;
        const href = link(url);
        const m = href ? /\/actions\/runs\/(\d{1,16})(?:\/|$)/.exec(href) : null;
        const run_id = m ? Number(m[1]) : null;
        failed.push({ name: line(name, NAME_MAX) || "check", run_id: run_id !== null && Number.isSafeInteger(run_id) && run_id > 0 ? run_id : null, url: href, conclusion });
      };
      for (const item of listed) {
        const c = obj(item);
        if (!c) continue;
        if (c.status !== "completed") pending += 1;
        else if (typeof c.conclusion === "string" && FAILED.has(c.conclusion)) addFailed(c.name, c.details_url ?? c.html_url, c.conclusion);
        else passed += 1;
      }
      for (const item of statuses) {
        const s = obj(item);
        if (!s) continue;
        if (s.state === "pending") pending += 1;
        else if (typeof s.state === "string" && FAILED.has(s.state)) addFailed(s.context, s.target_url, s.state);
        else passed += 1;
      }
      // Check runs and statuses that were not read count as pending, never as passed.
      const unread = (runs.value.total - listed.length) + (status.value.total - statuses.length);
      pending += unread;
      return { ok: true, value: { total: pending + passed + failedCount, pending, failed, passed, unread, calls: runs.value.pages + status.value.pages } };
    },

    async run(repo, run_id) {
      if (!isGithubRepo(repo) || !wholeIn(run_id, 1, Number.MAX_SAFE_INTEGER)) return invalid();
      const r = await api(`repos/${repo}/actions/runs/${run_id}`);
      if (!r.ok) return r;
      const status = word(r.value.status);
      const sha = typeof r.value.head_sha === "string" ? r.value.head_sha.toLowerCase() : "";
      if (!status || !SHA.test(sha)) return unreadable();
      return { ok: true, value: { status, conclusion: word(r.value.conclusion), head_sha: sha, name: line(r.value.name, NAME_MAX) } };
    },

    async failedLogTail(repo, run_id, lines) {
      if (!isGithubRepo(repo) || !wholeIn(run_id, 1, Number.MAX_SAFE_INTEGER) || !wholeIn(lines, 1, GH_LOG_LINES_MAX)) return invalid();
      const res = await gh(["run", "view", String(run_id), "--repo", `${GH_HOST_NAME}/${repo}`, "--log-failed"], GH_LOG_MAX_BUFFER);
      if (res.code !== 0 || res.timedOut || res.overflow) return failureOf(res);
      // Color codes and control characters are dropped here; the caller still scrubs the text before it shows it.
      const all = stripUnsafeText(res.stdout, true).split("\n");
      while (all.length && all[all.length - 1].trim() === "") all.pop();
      return { ok: true, value: all.slice(-lines).join("\n") };
    },

    async whoRepo(cwd) {
      if (typeof cwd !== "string" || !cwd || cwd.length > CWD_MAX || cwd.includes("\0")) return invalid();
      const res = await gh(["repo", "view", "--json", "nameWithOwner,url"], GH_MAX_BUFFER, cwd);
      if (res.code !== 0 || res.timedOut || res.overflow) return failureOf(res);
      const doc = parseJson(res.stdout);
      const name = doc?.nameWithOwner;
      const url = doc?.url;
      if (typeof name !== "string" || !isGithubRepo(name) || typeof url !== "string" || url.length > URL_MAX) return unreadable();
      // A watch row holds no host, and every later question goes to github.com: a repository of the same name there
      // would be another repository.
      if (!url.toLowerCase().startsWith(`https://${GH_HOST_NAME}/`)) return fail("error", GH_OTHER_HOST_NOTE);
      return { ok: true, value: name };
    },
  };
}
