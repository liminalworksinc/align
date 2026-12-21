// Level 2 outcomes on spans: what a check actually reported, which commits landed, and where a failure began.
// Deterministic text extraction only; every stored string is secret-scrubbed and bounded.
import type { Db } from "../db/open.ts";
import { stmt } from "../db/open.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { scrubPrefix } from "../scrub.ts";
import { gitCommonDirFor, gitDirFor, resolveRepo } from "../workstream.ts";
import { gitSubcommands, segments, stripHeredocs, tokens } from "./commands.ts";

export const OUTCOME_MAX = 240;
export const MILESTONES_MAX = 5;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** A line of source code rather than tool output: test declarations, statements, grep hits with file:line prefixes. */
export function looksLikeCode(l: string): boolean {
  return (
    /^(test|it|describe|suite|expect|assert(\.\w+)?)\s*\(/.test(l) ||
    /^(def|class|import|from|const|let|var|function|return|export|async|await|if|for|while)\b[^:]*[({=:;]/.test(l) ||
    /^(\/\/|\/\*|\*\s)/.test(l) ||
    /^[\w./-]+\.(ts|tsx|js|jsx|mjs|py|rs|go|java|rb|c|cc|cpp|h)[:(]\d+/.test(l) ||
    /(\{|=>\s*\{|;)$/.test(l)
  );
}

const SUMMARY = /\b(\d+\s+(passed|failed|failing|passing|errors?|warnings?|tests?|skipped|pending)|tests?\s+(passed|failed)|all\s+tests|built\s+in|compiled|build\s+(succeeded|failed)|no\s+(errors|issues)|found\s+\d+\s+errors?|error\b|assertionerror|fail\b|ok\b|✓|✗|✔|✖)/i;

/** The text of a tool's output, whatever shape the harness reports it in. */
export function outputText(resp: unknown): string {
  if (resp == null) return "";
  if (typeof resp === "string") return resp;
  if (Array.isArray(resp)) return resp.map((x: any) => (typeof x === "string" ? x : typeof x?.text === "string" ? x.text : "")).join("\n");
  if (typeof resp === "object") {
    const r = resp as Record<string, any>;
    const parts = [r.stdout, r.stderr, r.output, r.result, r.content].filter((x) => typeof x === "string" && x);
    if (parts.length) return parts.join("\n");
    if (Array.isArray(r.content)) return outputText(r.content);
  }
  return "";
}

/**
 * The meaningful tail of a check's output: the last summary-looking line among the final 15 (e.g. "102 passed, 0
 * failed"), with the line before it when that adds context, else the last two non-empty lines. Scrubbed, <= 240 chars.
 */
export function outcomeTail(raw: string): string | null {
  if (!raw) return null;
  const tail = scrubPrefix(raw.slice(-8192).replace(ANSI, ""), 8192);
  // Source code printed by the command (a test file, a grep hit) is never a verification summary.
  // Harness boilerplate (Claude's "Shell cwd was reset to ...") is not the check's output either.
  const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^[-=_*#.\s]+$/.test(l) && !looksLikeCode(l) && !/^Shell cwd was reset to /i.test(l));
  if (!lines.length) return null;
  const last = lines.slice(-15);
  let pick: string[];
  const idx = (() => {
    for (let i = last.length - 1; i >= 0; i--) if (SUMMARY.test(last[i])) return i;
    return -1;
  })();
  pick = idx >= 0 ? last.slice(Math.max(0, idx - 1), idx + 1) : last.slice(-2);
  if (pick.length === 2 && pick[0].length + pick[1].length > OUTCOME_MAX) pick = [pick[1]];
  const text = pick.join(" | ").replace(/\s+/g, " ");
  return text.length <= OUTCOME_MAX ? text : text.slice(0, OUTCOME_MAX - 3) + "...";
}

export interface Milestone {
  sha: string;
  subject: string;
  stat: string | null;
  branch: string | null;
  at: number;
}

/** A commit from `git commit` stdout: "[main dd7953b] Subject" plus "3 files changed, 15 insertions(+), 5 deletions(-)". */
export function parseCommit(raw: string, at: number): Milestone | null {
  const text = raw.replace(ANSI, "");
  const m = /^\[([^\]\s]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.+)$/m.exec(text);
  if (!m) return null;
  const st = /\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?/.exec(text);
  const subject = scrubPrefix(m[3].trim(), 1000);
  return { branch: m[1], sha: m[2], subject: subject.length > 120 ? subject.slice(0, 117) + "..." : subject, stat: st ? st[0] : null, at };
}

/**
 * The commit HEAD points at in `dir`'s repository, read from .git without a child process (loose objects only, which
 * a fresh commit always is), or null. Used when `git commit -q` printed nothing: accepted only if its committer time is
 * within 10 minutes of the event, so a transcript read later never credits a newer commit.
 */
export function headCommit(dir: string | null, at: number): Milestone | null {
  if (!dir) return null;
  try {
    const { repo_root } = resolveRepo(dir, at);
    const gitDir = repo_root ? gitDirFor(repo_root) : null;
    if (!gitDir) return null;
    // A missing common dir means no object or packed ref could be read either, so the answer was null before too.
    const common = gitCommonDirFor(repo_root);
    if (!common) return null;
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1] ?? null;
    let sha = ref ? null : /^[0-9a-f]{40}$/.test(head) ? head : null;
    if (ref) {
      for (const d of [gitDir, common]) {
        try {
          sha = fs.readFileSync(path.join(d, ref), "utf8").trim();
          break;
        } catch {
          /* maybe packed */
        }
      }
      sha ??= new RegExp(`^([0-9a-f]{40}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").exec(fs.readFileSync(path.join(common, "packed-refs"), "utf8"))?.[1] ?? null;
    }
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return null;
    const raw = zlib.inflateSync(fs.readFileSync(path.join(common, "objects", sha.slice(0, 2), sha.slice(2)))).toString("utf8");
    const body = raw.slice(raw.indexOf("\0") + 1);
    const when = Number(/^committer .* (\d+) [+-]\d{4}$/m.exec(body)?.[1]) * 1000;
    if (!Number.isFinite(when) || Math.abs(when - at) > 10 * 60_000) return null;
    const msg = body.slice(body.indexOf("\n\n") + 2).split("\n")[0]?.trim() ?? "";
    const subject = scrubPrefix(msg, 1000);
    const branch = ref?.startsWith("refs/heads/") ? ref.slice(11) : null;
    return { sha, subject: subject.length > 120 ? subject.slice(0, 117) + "..." : subject, stat: null, branch, at };
  } catch {
    return null;
  }
}

/** The folder a command's git commit runs in: `git -C dir`, else the last `cd dir` before it, else the session's. */
export function commitDir(cmd: string, cwd: string | null): string | null {
  let dir = cwd;
  for (const seg of segments(stripHeredocs(cmd))) {
    const w = tokens(seg);
    if (w[0] === "cd" && w[1] && !/[$`*?]/.test(w[1])) {
      const d = w[1] === "~" || w[1].startsWith("~/") ? path.join(os.homedir(), w[1].slice(2)) : w[1];
      dir = path.isAbsolute(d) ? d : dir ? path.resolve(dir, d) : null;
    }
    if (gitSubcommands(seg).includes("commit")) {
      const c = w.indexOf("-C");
      if (c >= 0 && w[c + 1]) return path.isAbsolute(w[c + 1]) ? w[c + 1] : dir ? path.resolve(dir, w[c + 1]) : null;
      return dir;
    }
  }
  return dir;
}

/** Record outcome evidence for one ingested event onto its span. */
export function recordOutcome(
  db: Db,
  e: { span_id: string; event_id: number; ts: number; kind: string; status: string; is_verify: boolean; is_commit: boolean; output: string | null; command?: string | null; cwd?: string | null },
): void {
  if (e.status === "error" && (e.kind === "shell" || e.kind === "git" || e.kind === "mcp" || e.kind === "file_edit")) {
    stmt(db, "UPDATE exec_spans SET failure_onset_event_id = COALESCE(failure_onset_event_id, ?) WHERE span_id = ?").run(e.event_id, e.span_id);
  }
  // Codex often logs no exit code (unconfirmed); a HEAD commit made at that moment still shows it landed.
  if (e.is_commit && (e.status === "ok" || e.status === "unconfirmed")) recordCommit(db, e);
  if (e.output == null || (e.status !== "ok" && e.status !== "error")) return;
  // The span's tail always belongs to its latest decided check: a check with nothing to show clears an older one's.
  if (e.is_verify) stmt(db, "UPDATE exec_spans SET outcome_tail = ? WHERE span_id = ?").run(outcomeTail(e.output), e.span_id);
}

/**
 * A commit that landed: from `git commit` stdout ("[main dd7953b] Subject"), or, when it printed nothing (`-q`, the
 * usual agent form) or the output is unknown, from the repository's HEAD commit if it was made at the event's time.
 */
function recordCommit(db: Db, e: { span_id: string; ts: number; output: string | null; command?: string | null; cwd?: string | null }): void {
  const ms = (e.output ? parseCommit(e.output, e.ts) : null) ?? (e.command ? headCommit(commitDir(e.command, e.cwd ?? null), e.ts) : null);
  if (!ms) return;
  const row = stmt(db, "SELECT git_milestones_json FROM exec_spans WHERE span_id = ?").get(e.span_id) as { git_milestones_json: string | null } | undefined;
  const list = (row?.git_milestones_json ? (JSON.parse(row.git_milestones_json) as Milestone[]) : []).filter((x) => x.sha !== ms.sha);
  list.push(ms);
  stmt(db, "UPDATE exec_spans SET git_milestones_json = ?, milestone_at = ? WHERE span_id = ?").run(JSON.stringify(list.slice(-MILESTONES_MAX)), e.ts, e.span_id);
}
