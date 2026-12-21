// `align stamp`: which goal version an agent had in context when it made a commit, from this machine's record. No network.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import type { Ctx } from "../context.ts";
import { loadFeed } from "../goals.ts";
import { clean } from "../shared/envelope.ts";
import { stampsOf, type StampRow } from "../stamps.ts";
import { out, UsageError } from "./common.ts";

const PR_MAX = 5_000;

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8", timeout: 5_000, maxBuffer: 4 << 20, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const titleOf = (ctx: Ctx, r: StampRow): string => {
  const title = loadFeed(ctx.home, r.workspace_id)?.goals.find((g) => g.id === r.goal_id)?.title;
  return title ? `"${clean(title, 100)}"` : `goal ${r.goal_id}`;
};

/** A full SHA, or the one commit a short one or a ref names: in this repo, else in the local record. */
function resolveCommit(ctx: Ctx, ref: string): string {
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) return ref.toLowerCase();
  const here = ref.startsWith("-") ? null : git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (here) return here;
  if (/^[0-9a-f]{7,63}$/i.test(ref)) {
    const found = ctx.db.prepare("SELECT DISTINCT commit_sha FROM stamps WHERE substr(commit_sha, 1, ?)=? LIMIT 2").all(ref.length, ref.toLowerCase()) as { commit_sha: string }[];
    if (found.length > 1) throw new UsageError(`more than one recorded commit starts with ${ref}; give more of it`);
    if (found.length) return found[0].commit_sha;
    return ref.toLowerCase();
  }
  throw new UsageError(`"${ref}" is not a commit here; give a commit SHA`);
}

function stampCommit(ctx: Ctx, ref: string): void {
  const sha = resolveCommit(ctx, ref);
  const short = sha.slice(0, 12);
  const rows = stampsOf(ctx, sha);
  if (!rows.length) return out(`${short}: no record on this computer.`);
  if (rows.some((r) => r.ambiguous)) return out(`${short}: ambiguous. More than one shared session on this computer could have made it, so no goal version is recorded.`);
  for (const r of rows) {
    out(`${short}: ${titleOf(ctx, r)}, ${r.goal_version === null ? "version not known" : `version ${r.goal_version}`}`);
    out(`  Model: ${r.model ? clean(r.model, 80) : "not known"}. Recorded by the align CLI on this computer.`);
  }
}

/** Where this branch left its base: `--base`, else the remote's default branch, else a local main or master. */
function branchCommits(base: string | undefined): string[] {
  if (!git(["rev-parse", "--verify", "--quiet", "HEAD"])) throw new UsageError("run this inside a git repository with at least one commit");
  if (base?.startsWith("-")) throw new UsageError(`"${base}" is not a branch here`);
  const names = base ? [base] : [git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]), "origin/main", "origin/master", "main", "master"];
  const ref = names.find((n) => n && git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${n}^{commit}`]));
  if (!ref) throw new UsageError(base ? `"${base}" is not a branch here` : "could not tell which branch this one started from; add --base <branch>");
  const list = git(["rev-list", "--no-merges", `--max-count=${PR_MAX + 1}`, `${ref}..HEAD`]);
  if (list === null) throw new UsageError("git could not list this branch's commits");
  const commits = list.split("\n").filter(Boolean);
  if (!commits.length) throw new UsageError(`this branch has no commits that ${ref} does not have; add --base <branch> if it started elsewhere`);
  if (commits.length > PR_MAX) throw new UsageError(`this branch has more than ${PR_MAX} commits; add --base <branch>`);
  return commits;
}

/** The line for a pull request: versions and counts. Titles only when asked for, since a pull request can be public. */
export function prLine(ctx: Ctx, commits: string[], titles: boolean): string {
  const total = commits.length;
  const of = (n: number) => `${n} of ${total} commit${total === 1 ? "" : "s"}`;
  const versions = new Map<string, { row: StampRow; n: number }>();
  let none = 0;
  let ambiguous = 0;
  for (const sha of commits) {
    const rows = stampsOf(ctx, sha);
    if (!rows.length) none++;
    else if (rows.some((r) => r.ambiguous)) ambiguous++;
    else {
      const key = `${rows[0].goal_id}\0${rows[0].goal_version}`;
      const hit = versions.get(key);
      if (hit) hit.n++;
      else versions.set(key, { row: rows[0], n: 1 });
    }
  }
  const goals = [...new Set([...versions.values()].map((v) => v.row.goal_id))];
  const goal = (r: StampRow) => (titles ? ` of ${titleOf(ctx, r)}` : goals.length > 1 ? ` of goal ${goals.indexOf(r.goal_id) + 1}` : "");
  const parts = [...versions.values()]
    .sort((a, b) => goals.indexOf(a.row.goal_id) - goals.indexOf(b.row.goal_id) || (a.row.goal_version ?? 0) - (b.row.goal_version ?? 0))
    .map(({ row, n }) => `${row.goal_version === null ? "an unknown goal version" : `goal version ${row.goal_version}`}${goal(row)} was in context for ${of(n)}`);
  if (ambiguous) parts.push(`${of(ambiguous)} could belong to more than one session`);
  if (none) parts.push(parts.length ? `${none} ${none === 1 ? "has" : "have"} no record` : `no record for ${total === 1 ? "its 1 commit" : `any of its ${total} commits`}`);
  return `Align: ${parts.join("; ")}.`;
}

export function cmdStamp(ctx: Ctx, args: string[]): void {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { base: { type: "string" }, title: { type: "boolean" } } });
  const [what, extra] = positionals;
  if (!what || extra) throw new UsageError("usage: align stamp <commit>, or align stamp pr [--base <branch>] [--title]");
  if (what === "pr") return out(prLine(ctx, branchCommits(values.base), !!values.title));
  if (values.base !== undefined || values.title) throw new UsageError("--base and --title go with align stamp pr");
  stampCommit(ctx, what);
}
