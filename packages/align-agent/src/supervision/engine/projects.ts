// The evolving project enum: which project each workstream belongs to.
//
// Default ($0, no network): an existing binding or learned path prefix; else the repository's git common dir (so every
// worktree and branch of a repo shares one project); else a new project named after the main repository folder (or the
// working folder outside git).
//
// Opt-in (`align project auto on`, stored in meta, off by default): a newly seen workstream that matches no existing
// project goes to OpenAI once instead of the repo-name default. Step 2, the Decisions API (gpt-6-luna), chooses among
// existing projects plus "__NEW__"; step 3, the Responses API with a strict JSON schema, names a new project, with an
// anti-duplication guard. If that call fails or is skipped, the repo-name default applies. Bindings made by a person or a
// supervisor are never changed by either path.
//
// The envelope keeps the opt-in safe: only workstreams active in the last 7 days, at most 30 external calls per 24h,
// input <= 1,500 chars, max_output_tokens 300 on minting, a 24h per-workstream cooldown after any error or refusal, every
// call self-metered in spend_events (harness "align-classifier"), and with no key it never calls out.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { stmt, tx } from "../db/open.ts";
import { isBroadPrefix } from "./prefixes.ts";
export { isBroadPrefix };
import { recordSpend } from "../spend/record.ts";

export const CLASSIFY_ACTIVE_MS = 7 * 86_400_000;
export const COOLDOWN_MS = 86_400_000;
export const MAX_INPUT_CHARS = 1500;
export const MINT_MAX_OUTPUT_TOKENS = 300;
export const CONFIDENCE_MIN = 0.75;
export const NEW = "__NEW__";

export type Source = "cache" | "git_common_dir" | "repo_name" | "decision_api" | "supervisor" | "human";

export interface ProjectRow {
  project_id: string;
  label: string;
  description: string;
  path_prefixes_json: string;
  created_at: number;
  updated_at: number;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "project";
}

// ---- Enum maintenance --------------------------------------------------------------------------------------------

export function getProject(db: Db, id: string): ProjectRow | null {
  return (stmt(db, "SELECT * FROM projects WHERE project_id = ?").get(id) as ProjectRow | undefined) ?? null;
}

export function listProjects(db: Db, now = Date.now()) {
  const rows = db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM workstream_projects w WHERE w.project_id = p.project_id) AS workstreams FROM projects p ORDER BY p.updated_at DESC LIMIT 200`,
    )
    .all() as unknown as (ProjectRow & { workstreams: number })[];
  return rows.map((r) => ({ project_id: r.project_id, label: r.label, description: r.description, path_prefixes: JSON.parse(r.path_prefixes_json) as string[], workstreams: r.workstreams }));
}

const keepPrefixes = (ps: (string | null | undefined)[]) => [...new Set(ps.filter((p): p is string => !!p && !isBroadPrefix(p)))];

function addPrefixes(db: Db, project_id: string, prefixes: string[], now: number): void {
  if (!prefixes.length) return;
  const p = getProject(db, project_id);
  if (!p) return;
  const cur = JSON.parse(p.path_prefixes_json) as string[];
  const next = [...new Set([...cur, ...keepPrefixes(prefixes)])].slice(0, 50);
  if (next.length !== cur.length) stmt(db, "UPDATE projects SET path_prefixes_json = ?, updated_at = ? WHERE project_id = ?").run(JSON.stringify(next), now, project_id);
}

export function createProject(
  db: Db,
  p: { project_id?: string; label: string; description: string; path_prefixes?: string[]; workstream_ids?: string[] },
  source: Source,
  now = Date.now(),
): ProjectRow {
  const id = p.project_id ? p.project_id : slugify(p.label);
  if (!SLUG.test(id)) throw new Error(`project_id must be kebab-case (a-z, 0-9, -), got "${id}"`);
  if (getProject(db, id)) throw new Error(`project "${id}" already exists`);
  return tx(db, () => {
    stmt(db, "INSERT INTO projects (project_id, label, description, path_prefixes_json, created_at, updated_at) VALUES (?,?,?,?,?,?)").run(
      id, p.label.slice(0, 80), p.description.slice(0, 200), JSON.stringify(keepPrefixes(p.path_prefixes ?? []).slice(0, 50)), now, now,
    );
    for (const ws of p.workstream_ids ?? []) bind(db, ws, id, source, null, now);
    return getProject(db, id)!;
  });
}

/** Bind a workstream to a project and learn its repository root (or folder) so siblings resolve deterministically. */
export function bind(db: Db, workstream_id: string, project_id: string, source: Source, confidence: number | null, now = Date.now(), path_prefix?: string): void {
  if (!getProject(db, project_id)) throw new Error(`no project "${project_id}"`);
  stmt(
    db,
    `INSERT INTO workstream_projects (workstream_id, project_id, source, confidence, decided_at) VALUES (?,?,?,?,?)
     ON CONFLICT DO UPDATE SET project_id = excluded.project_id, source = excluded.source, confidence = excluded.confidence, decided_at = excluded.decided_at`,
  ).run(workstream_id, project_id, source, confidence, now);
  const learned: string[] = [];
  if (path_prefix) learned.push(path_prefix);
  const loc = locate(db, workstream_id);
  if (loc?.root) learned.push(loc.root);
  addPrefixes(db, project_id, learned, now);
}

export function merge(db: Db, from: string, into: string, now = Date.now()): { rebound: number } {
  if (from === into) throw new Error("from and into are the same project");
  const a = getProject(db, from);
  const b = getProject(db, into);
  if (!a) throw new Error(`no project "${from}"`);
  if (!b) throw new Error(`no project "${into}"`);
  return tx(db, () => {
    const rebound = Number(stmt(db, "UPDATE workstream_projects SET project_id = ?, decided_at = ? WHERE project_id = ?").run(into, now, from).changes);
    addPrefixes(db, into, JSON.parse(a.path_prefixes_json) as string[], now);
    stmt(db, "DELETE FROM projects WHERE project_id = ?").run(from);
    return { rebound };
  });
}

export function renameProject(db: Db, id: string, p: { label?: string; description?: string }, now = Date.now()): ProjectRow {
  if (!getProject(db, id)) throw new Error(`no project "${id}"`);
  if (p.label === undefined && p.description === undefined) throw new Error("rename needs a label or a description");
  if (p.label !== undefined) stmt(db, "UPDATE projects SET label = ?, updated_at = ? WHERE project_id = ?").run(p.label.trim().slice(0, 80), now, id);
  if (p.description !== undefined) stmt(db, "UPDATE projects SET description = ?, updated_at = ? WHERE project_id = ?").run(p.description.trim().slice(0, 200), now, id);
  return getProject(db, id)!;
}

const AUTO_KEY = "project_auto_classify";

/** Whether newly seen workstreams go to the OpenAI classifier (off unless turned on). */
export function autoClassify(db: Db): boolean {
  return (stmt(db, "SELECT value FROM meta WHERE key = ?").get(AUTO_KEY) as { value: string } | undefined)?.value === "on";
}

export function setAutoClassify(db: Db, on: boolean): void {
  stmt(db, "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(AUTO_KEY, on ? "on" : "off");
}

// ---- Step 1: deterministic ---------------------------------------------------------------------------------------

const commonDirCache = new Map<string, string | null>();

/**
 * The main repository root shared by all worktrees of a repo, from the cache filled by warmCommonRoots. Never runs git
 * itself (a synchronous git call stalls align-d's event loop); an unknown root reads as null (the repo root is used).
 */
export function repoCommonRoot(repoRoot: string): string | null {
  return commonDirCache.get(repoRoot) ?? null;
}

function gitCommonRoot(repoRoot: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 3000 }, (err, stdout) => {
      const dir = err ? "" : String(stdout).trim();
      resolve(dir ? (path.basename(dir) === ".git" ? path.dirname(dir) : dir) : null);
    });
  });
}

/** Resolve (asynchronously, four at a time) the git common roots of these workstreams' repositories. */
export async function warmCommonRoots(db: Db, workstream_ids: string[]): Promise<void> {
  const roots = new Set<string>();
  for (const ws of workstream_ids) {
    const r = stmt(db, "SELECT repo_root FROM sessions WHERE workstream_id = ? AND repo_root IS NOT NULL ORDER BY last_active_at DESC LIMIT 1").get(ws) as { repo_root: string } | undefined;
    if (r && !commonDirCache.has(r.repo_root)) roots.add(r.repo_root);
  }
  const queue = [...roots];
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let root = queue.shift(); root !== undefined; root = queue.shift()) commonDirCache.set(root, await gitCommonRoot(root));
    }),
  );
}

/** Where a workstream lives: its main repo root (via the common dir), its repo root, and its folder. */
export function locate(db: Db, workstream_id: string): { root: string | null; repo_root: string | null; cwd: string | null } | null {
  const s = stmt(db, "SELECT repo_root, cwd FROM sessions WHERE workstream_id = ? ORDER BY last_active_at DESC LIMIT 1").get(workstream_id) as
    | { repo_root: string | null; cwd: string | null }
    | undefined;
  if (!s) return null;
  const root = s.repo_root ? repoCommonRoot(s.repo_root) ?? s.repo_root : null;
  return { root, repo_root: s.repo_root, cwd: s.cwd };
}

/**
 * Prefix rules: an entry ending in "/" matches every path beneath it; any other entry is a repository root and matches
 * exactly (so a folder like ~/work bound for one session never swallows every repo under it).
 */
export function matchPrefix(prefixes: string[], candidates: (string | null)[]): string | null {
  let best: string | null = null;
  for (const p of prefixes) {
    if (isBroadPrefix(p)) continue; // never match "/", home or an OS root, even from an older stored row
    for (const c of candidates) {
      if (!c) continue;
      const hit = p.endsWith("/") ? (c + "/").startsWith(p) : c === p;
      if (hit && (!best || p.length > best.length)) best = p;
    }
  }
  return best;
}

export function classifyDeterministic(db: Db, workstream_id: string, now = Date.now()): { project_id: string; source: Source } | null {
  const bound = stmt(db, "SELECT project_id, source FROM workstream_projects WHERE workstream_id = ?").get(workstream_id) as { project_id: string; source: Source } | undefined;
  if (bound) return bound;
  const loc = locate(db, workstream_id);
  if (!loc) return null;
  let best: { project_id: string; len: number; viaCommon: boolean } | null = null;
  for (const p of db.prepare("SELECT project_id, path_prefixes_json FROM projects").all() as { project_id: string; path_prefixes_json: string }[]) {
    const prefixes = JSON.parse(p.path_prefixes_json) as string[];
    const viaRoot = matchPrefix(prefixes, [loc.root]);
    const hit = viaRoot ?? matchPrefix(prefixes, [loc.repo_root, loc.cwd]);
    if (hit && (!best || hit.length > best.len)) best = { project_id: p.project_id, len: hit.length, viaCommon: !!viaRoot && loc.root !== loc.repo_root };
  }
  if (!best) return null;
  const source: Source = best.viaCommon ? "git_common_dir" : "cache";
  bind(db, workstream_id, best.project_id, source, null, now);
  return { project_id: best.project_id, source };
}

/**
 * The $0 default for a workstream no existing project claims: a project named after its main repository folder (all
 * worktrees and branches share it), or its working folder outside git. A same-named project for a different folder gets
 * a numbered id, so two unrelated repos called "report" stay apart until someone merges them.
 */
export function groupByRepoName(db: Db, workstream_id: string, now = Date.now()): string {
  const loc = locate(db, workstream_id);
  const where = loc?.root ?? loc?.cwd ?? null;
  // A session at "/" or in the home folder names no project folder: group it by its workstream name alone.
  const folder = where && !isBroadPrefix(where) ? where : null;
  const name = folder ? path.basename(folder).replace(/\.git$/, "") : workstream_id.split("@")[0];
  const base = slugify(name || workstream_id);
  const home = os.homedir();
  const shown = folder ? (folder === home || folder.startsWith(home + path.sep) ? "~" + folder.slice(home.length) : folder) : null;
  for (let i = 1; i < 100; i++) {
    const id = i === 1 ? base : `${base.slice(0, 44)}-${i}`;
    const p = getProject(db, id);
    if (!p) {
      createProject(db, { project_id: id, label: name || id, description: shown ? `Repository at ${shown}` : `Workstream ${workstream_id}`, path_prefixes: folder ? [folder] : [] }, "repo_name", now);
      bind(db, workstream_id, id, "repo_name", null, now);
      return id;
    }
    const prefixes = JSON.parse(p.path_prefixes_json) as string[];
    if (!folder || prefixes.includes(folder)) {
      bind(db, workstream_id, id, "repo_name", null, now);
      return id;
    }
  }
  throw new Error(`no free project id for ${workstream_id}`);
}

// ---- Steps 2 and 3: OpenAI, inside the envelope -------------------------------------------------------------------

export type HttpPost = (url: string, body: unknown, headers: Record<string, string>) => Promise<{ status: number; json: any }>;

export const defaultHttpPost: HttpPost = async (url, body, headers) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  let json: any = null;
  try {
    json = await r.json();
  } catch {
    /* not JSON */
  }
  return { status: r.status, json };
};

/** OPENAI_API_KEY, else the first line of ALIGN_OPENAI_KEY_FILE or ~/.config/openai/key. Read at call time; never stored or logged. */
export function resolveKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.OPENAI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const file = env.ALIGN_OPENAI_KEY_FILE || path.join(env.HOME || os.homedir(), ".config", "openai", "key");
  try {
    const k = fs.readFileSync(file, "utf8").split(/\r?\n/)[0].trim();
    return k || null;
  } catch {
    return null;
  }
}

export interface ClassifierConfig {
  env: NodeJS.ProcessEnv;
  post: HttpPost;
  baseUrl: string;
  model: string;
  maxCallsPerDay: number;
}

export function classifierConfig(env: NodeJS.ProcessEnv = process.env, post: HttpPost = defaultHttpPost): ClassifierConfig {
  const cap = Number(env.ALIGN_MAX_CLASSIFIER_CALLS_PER_DAY);
  return {
    env,
    post,
    baseUrl: (env.ALIGN_OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: env.ALIGN_CLASSIFIER_MODEL || "gpt-6-luna",
    maxCallsPerDay: Number.isFinite(cap) && cap >= 0 ? Math.min(cap, 1000) : 30,
  };
}

export function callsLast24h(db: Db, now: number): number {
  return (stmt(db, "SELECT COUNT(*) AS n FROM classifier_calls WHERE ts > ? AND kind IN ('decision','mint')").get(now - 86_400_000) as { n: number }).n;
}

function inCooldown(db: Db, ws: string, now: number): boolean {
  return !!stmt(db, "SELECT 1 FROM classifier_cooldowns WHERE workstream_id = ? AND until > ?").get(ws, now);
}

function cooldown(db: Db, ws: string, reason: string, now: number): void {
  stmt(db, "INSERT INTO classifier_cooldowns (workstream_id, until, reason) VALUES (?,?,?) ON CONFLICT DO UPDATE SET until = excluded.until, reason = excluded.reason").run(ws, now + COOLDOWN_MS, reason.slice(0, 120));
}

const home = os.homedir();
const tilde = (p: string | null) => (p ? (p.startsWith(home) ? "~" + p.slice(home.length) : p) : "none");

/** The classifier's view of a workstream: <= 1,500 chars, home folder shown as ~. */
export function describeWorkstream(db: Db, ws: string, projects: ProjectRow[]): string {
  const loc = locate(db, ws);
  const files = (db.prepare("SELECT target FROM exec_events WHERE workstream_id = ? AND kind = 'file_edit' AND target IS NOT NULL ORDER BY event_id DESC LIMIT 40").all(ws) as { target: string }[])
    .map((r) => path.basename(r.target));
  const top = [...new Set(files)].slice(0, 5);
  const goal = (stmt(db, "SELECT session_goal FROM sessions WHERE workstream_id = ? AND session_goal IS NOT NULL ORDER BY last_active_at DESC LIMIT 1").get(ws) as { session_goal: string } | undefined)?.session_goal;
  const head = [
    `Workstream: ${ws}`,
    `Repository: ${tilde(loc?.root ?? loc?.repo_root ?? null)}`,
    `Folder: ${tilde(loc?.cwd ?? null)}`,
    `Recently edited: ${top.join(", ") || "none"}`,
    `Goal: ${goal ? goal.slice(0, 300) : "unknown"}`,
    "Existing projects:",
  ].join("\n");
  let text = head;
  for (const p of projects) {
    const line = `\n- ${p.project_id}: ${p.description}`;
    if (text.length + line.length > MAX_INPUT_CHARS - 4) {
      text += "\n...";
      break;
    }
    text += line;
  }
  return text.slice(0, MAX_INPUT_CHARS);
}

function meter(db: Db, model: string, usage: any, ws: string, now: number): void {
  if (!usage) return;
  const cached = Number(usage.input_tokens_details?.cached_tokens) || 0;
  const input = Number(usage.input_tokens) || 0;
  recordSpend(db, {
    request_key: `align-classifier:${crypto.randomUUID()}`,
    ts: now, session_id: null, harness: "align-classifier", workstream_id: null, provider: "openai", model, query_source: "auxiliary",
    input_tokens: Math.max(0, input - cached), cache_read_tokens: cached, output_tokens: Number(usage.output_tokens) || 0,
    total_input_for_long_context: input, source: `align-classifier:${ws}`,
  });
}

export interface ClassifyResult {
  workstream_id: string;
  outcome: "bound" | "minted" | "cooldown" | "skipped";
  project_id?: string;
  detail?: string;
}

/** Steps 2 and 3 for one workstream. Never throws: failures become a 24h cooldown. */
export async function classifyWithApi(db: Db, ws: string, cfg: ClassifierConfig, now = Date.now()): Promise<ClassifyResult> {
  const key = resolveKey(cfg.env);
  if (!key) return { workstream_id: ws, outcome: "skipped", detail: "no OpenAI key" };
  if (inCooldown(db, ws, now)) return { workstream_id: ws, outcome: "skipped", detail: "cooldown" };
  if (callsLast24h(db, now) >= cfg.maxCallsPerDay) return { workstream_id: ws, outcome: "skipped", detail: "daily cap" };
  const projects = (db.prepare("SELECT * FROM projects ORDER BY updated_at DESC LIMIT 254").all() as unknown as ProjectRow[]);
  const input = describeWorkstream(db, ws, projects);
  const headers = { authorization: `Bearer ${key}` };
  const log = (kind: "decision" | "mint", outcome: string) => stmt(db, "INSERT INTO classifier_calls (ts, workstream_id, kind, outcome) VALUES (?,?,?,?)").run(now, ws, kind, outcome);
  let lowPick: string | null = null;

  if (projects.length) {
    let res: { status: number; json: any };
    try {
      res = await cfg.post(`${cfg.baseUrl}/decisions`, {
        model: cfg.model,
        input,
        questions: [{
          type: "choice",
          name: "project",
          instructions: "Map this coding workstream to an existing project if it belongs to one; otherwise choose __NEW__.",
          choices: [...projects.map((p) => ({ value: p.project_id, description: p.description.slice(0, 160) })), { value: NEW, description: "None of these: a different project." }],
        }],
      }, headers);
    } catch (err) {
      log("decision", "network_error");
      cooldown(db, ws, `decision: ${(err as Error).name}`, now);
      return { workstream_id: ws, outcome: "cooldown", detail: "network error" };
    }
    meter(db, `${cfg.model}-decisions`, res.json?.usage, ws, now);
    const answer = res.json?.answers?.[0];
    if (res.status !== 200 || !answer || answer.type !== "choice") {
      log("decision", res.status !== 200 ? `http_${res.status}` : answer?.type === "refusal" ? "refusal" : "bad_response");
      cooldown(db, ws, `decision: ${res.status !== 200 ? `http ${res.status}` : answer?.type ?? "no answer"}`, now);
      return { workstream_id: ws, outcome: "cooldown", detail: "decision failed" };
    }
    const conf = typeof answer.confidence === "number" ? answer.confidence : 0;
    log("decision", `${answer.choice}@${conf.toFixed(2)}`);
    if (answer.choice !== NEW && conf < CONFIDENCE_MIN) lowPick = String(answer.choice);
    if (answer.choice !== NEW && conf >= CONFIDENCE_MIN && getProject(db, String(answer.choice))) {
      bind(db, ws, String(answer.choice), "decision_api", conf, now);
      return { workstream_id: ws, outcome: "bound", project_id: String(answer.choice) };
    }
    if (callsLast24h(db, now) >= cfg.maxCallsPerDay) return { workstream_id: ws, outcome: "skipped", detail: "daily cap before minting" };
  }

  // Step 3: mint. A project the decision step was unsure about (below the threshold) is not bound here either.
  let res: { status: number; json: any };
  try {
    res = await cfg.post(`${cfg.baseUrl}/responses`, {
      model: cfg.model,
      max_output_tokens: MINT_MAX_OUTPUT_TOKENS,
      input:
        "Name the software project this coding workstream belongs to. Only mint a new project if it cannot belong to an existing one; " +
        "if it can, return that project's exact project_id. project_id is short kebab-case; label is a short title; description is one line.\n\n" + input,
      text: {
        format: {
          type: "json_schema",
          name: "project",
          strict: true,
          schema: {
            type: "object",
            properties: { project_id: { type: "string" }, label: { type: "string" }, description: { type: "string" } },
            required: ["project_id", "label", "description"],
            additionalProperties: false,
          },
        },
      },
    }, headers);
  } catch (err) {
    log("mint", "network_error");
    cooldown(db, ws, `mint: ${(err as Error).name}`, now);
    return { workstream_id: ws, outcome: "cooldown", detail: "network error" };
  }
  meter(db, cfg.model, res.json?.usage, ws, now);
  const text = res.json?.output_text ?? (res.json?.output ?? []).flatMap((o: any) => (o?.type === "message" ? o.content ?? [] : [])).find((c: any) => c?.type === "output_text")?.text;
  let minted: { project_id: string; label: string; description: string } | null = null;
  try {
    const j = JSON.parse(String(text));
    if (typeof j?.label === "string" && typeof j?.description === "string") minted = { project_id: slugify(String(j.project_id || j.label)), label: j.label.trim(), description: j.description.trim() };
  } catch {
    minted = null;
  }
  if (res.status !== 200 || !minted || !minted.label) {
    log("mint", res.status !== 200 ? `http_${res.status}` : "bad_response");
    cooldown(db, ws, `mint: ${res.status !== 200 ? `http ${res.status}` : "unparseable"}`, now);
    return { workstream_id: ws, outcome: "cooldown", detail: "mint failed" };
  }
  // Anti-duplication: an existing id, label, or the same slug ignoring separators binds to that project instead.
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const dup = projects.find((p) => p.project_id === minted!.project_id || squash(p.project_id) === squash(minted!.project_id) || squash(p.label) === squash(minted!.label));
  if (dup && dup.project_id === lowPick) {
    log("mint", `low_confidence:${dup.project_id}`);
    return { workstream_id: ws, outcome: "skipped", detail: `mint named "${dup.project_id}", which the decision step picked below ${CONFIDENCE_MIN}` };
  }
  if (dup) {
    log("mint", `existing:${dup.project_id}`);
    bind(db, ws, dup.project_id, "decision_api", null, now);
    return { workstream_id: ws, outcome: "bound", project_id: dup.project_id, detail: "mint matched an existing project" };
  }
  log("mint", `new:${minted.project_id}`);
  createProject(db, { ...minted, workstream_ids: [ws] }, "decision_api", now);
  return { workstream_id: ws, outcome: "minted", project_id: minted.project_id };
}

/** Unbound workstreams active in the last 7 days, most recent first. */
export function unclassified(db: Db, now = Date.now(), limit = 5): { workstream_id: string; last_active_at: number }[] {
  return db
    .prepare(
      `SELECT workstream_id, MAX(last_active_at) AS last_active_at FROM sessions
       WHERE last_active_at >= ? AND workstream_id NOT IN (SELECT workstream_id FROM workstream_projects)
       GROUP BY workstream_id ORDER BY last_active_at DESC LIMIT ?`,
    )
    .all(now - CLASSIFY_ACTIVE_MS, limit) as { workstream_id: string; last_active_at: number }[];
}

/**
 * One background pass. Every recently active unbound workstream resolves deterministically; with auto off (the default)
 * the rest are grouped by repository name, so the pass never calls out. With auto on, at most one unmatched workstream per
 * pass goes to the API, once; whatever the API does not bind falls back to the repository-name default.
 */
export async function classifyPass(db: Db, cfg: ClassifierConfig, now = Date.now(), allowNetwork = true): Promise<{ deterministic: number; repo_name: number; api: ClassifyResult | null }> {
  let deterministic = 0;
  let repoName = 0;
  const auto = allowNetwork && autoClassify(db);
  const left: string[] = [];
  // Only workstreams active in the last 7 days; git lookups run asynchronously, and the loop yields so hooks never wait.
  const pending = unclassified(db, now, 500).map((w) => w.workstream_id);
  await warmCommonRoots(db, pending);
  for (let i = 0; i < pending.length; i++) {
    if (i % 25 === 24) await new Promise((r) => setImmediate(r));
    if (classifyDeterministic(db, pending[i], now)) deterministic++;
    else left.push(pending[i]);
  }
  const fallback = (ws: string) => {
    if (classifyDeterministic(db, ws, now)) deterministic++;
    else {
      groupByRepoName(db, ws, now);
      repoName++;
    }
  };
  // Without auto, a key, or budget, nothing waits for the API.
  if (!auto || !resolveKey(cfg.env) || callsLast24h(db, now) >= cfg.maxCallsPerDay) {
    for (let i = 0; i < left.length; i++) {
      if (i % 25 === 24) await new Promise((r) => setImmediate(r));
      fallback(left[i]);
    }
    return { deterministic, repo_name: repoName, api: null };
  }
  const next = left.find((ws) => !inCooldown(db, ws, now));
  for (const ws of left) if (ws !== next && inCooldown(db, ws, now)) fallback(ws);
  if (!next) return { deterministic, repo_name: repoName, api: null };
  const api = await classifyWithApi(db, next, cfg, now);
  if (api.outcome !== "bound" && api.outcome !== "minted") fallback(next);
  return { deterministic, repo_name: repoName, api };
}
