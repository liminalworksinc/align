import { stmt } from "../db/open.ts";
// Guardrails: deterministic rules scoped to a session, workstream, or repo. `observe` rules record a hit and raise a
// guardrail_violation attention item; `block` rules also make the hook path deny the tool call.
import crypto from "node:crypto";
import path from "node:path";
import { readableCommand } from "../../adapters/shared/hook-wire.ts";
import type { Db } from "../db/open.ts";
import { gitPlace, ruledRepo, ruledRepoCovers, type GitPlace, type RuledRepo } from "../block-rules.ts";
import { otherPushTexts } from "./commands.ts";
import { pathMatcher } from "./path-match.ts";
import { pushHits, pushesOf } from "./push-target.ts";
import { fileUses, shellCommands, shellPlaces, type FileUse, type ShellReading } from "./shell-actions.ts";

export type Scope = "session" | "workstream" | "repo";
export type Enforcement = "observe" | "block";
export type RuleType = "deny_git_push" | "deny_cmd_pattern" | "deny_path_glob" | "deny_harness_or_model" | "intent_note";

export interface GuardrailRow {
  guardrail_id: string;
  scope: Scope;
  target_id: string;
  enforcement: Enforcement;
  rule_type: RuleType;
  rule_spec_json: string;
  label: string | null;
  active: number;
  created_at: number;
}

export interface AddGuardrailInput {
  scope: Scope;
  target_id: string;
  enforcement?: Enforcement;
  rule_type: RuleType;
  rule_spec?: Record<string, unknown>;
  label?: string;
}

/** What an exec event looks like to the rule matcher. For shell and git kinds, `target` is the command line. */
export interface CheckInput {
  session_id: string;
  workstream_id: string;
  repo_root: string | null;
  harness: string;
  model?: string | null;
  kind: string;
  tool_name?: string | null;
  target?: string | null;
  /** The folder the action runs in. Without it the session's own folder is used. */
  cwd?: string | null;
  /** The branch checked out there, for a folder that is not on this disk. */
  git_branch?: string | null;
}

export interface GuardrailMatch {
  guardrail_id: string;
  enforcement: Enforcement;
  rule_type: RuleType;
  label: string | null;
  reason: string;
}

export interface CheckResult {
  decision: "allow" | "deny";
  matches: GuardrailMatch[];
  /** intent_note rules in scope: context for the worker, never a match. */
  notes: { guardrail_id: string; note: string }[];
  reason: string | null;
}

const SCOPES = new Set<Scope>(["session", "workstream", "repo"]);
const RULES = new Set<RuleType>(["deny_git_push", "deny_cmd_pattern", "deny_path_glob", "deny_harness_or_model", "intent_note"]);
const MAX_PATTERN = 500;

function strList(v: unknown, field: string): string[] {
  if (v == null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= MAX_PATTERN)) {
    throw new Error(`rule_spec.${field} must be an array of non-empty strings`);
  }
  return v as string[];
}

/** Validate and normalize a rule spec; throws a readable error for anything the matcher could not apply. */
export function normalizeSpec(rule: RuleType, spec: Record<string, unknown> = {}): Record<string, unknown> {
  switch (rule) {
    case "deny_git_push": {
      const remotes = strList(spec.remotes, "remotes");
      const branches = strList(spec.branches, "branches");
      return { ...(remotes.length ? { remotes } : {}), ...(branches.length ? { branches } : {}) };
    }
    case "deny_cmd_pattern": {
      const pattern = spec.pattern;
      if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PATTERN) throw new Error("rule_spec.pattern must be a non-empty string (max 500 chars)");
      const match = (spec.match ?? "substring") as string;
      if (!["substring", "prefix", "regex"].includes(match)) throw new Error('rule_spec.match must be "substring", "prefix", or "regex"');
      if (match === "regex") new RegExp(pattern, "i"); // throws on an invalid pattern
      return { pattern, match };
    }
    case "deny_path_glob": {
      const globs = strList(spec.globs, "globs");
      if (globs.length === 0) throw new Error("rule_spec.globs must list at least one glob");
      const ops = strList(spec.ops, "ops");
      for (const op of ops) if (op !== "edit" && op !== "read") throw new Error('rule_spec.ops entries must be "edit" or "read"');
      return { globs, ops: ops.length ? ops : ["edit"] };
    }
    case "deny_harness_or_model": {
      const harnesses = strList(spec.harnesses, "harnesses");
      const models = strList(spec.models, "models");
      if (!harnesses.length && !models.length) throw new Error("rule_spec needs harnesses[] or models[]");
      return { harnesses, models };
    }
    case "intent_note": {
      if (typeof spec.note !== "string" || !spec.note.trim()) throw new Error("rule_spec.note must be a non-empty string");
      return { note: spec.note.slice(0, 2000) };
    }
  }
}

export function addGuardrail(db: Db, g: AddGuardrailInput, now = Date.now()): GuardrailRow {
  if (!SCOPES.has(g.scope)) throw new Error(`invalid scope "${g.scope}"`);
  if (!RULES.has(g.rule_type)) throw new Error(`invalid rule_type "${g.rule_type}"`);
  if (!g.target_id) throw new Error("target_id is required");
  const enforcement = g.enforcement ?? "observe";
  if (enforcement !== "observe" && enforcement !== "block") throw new Error(`invalid enforcement "${enforcement}"`);
  const spec = normalizeSpec(g.rule_type, g.rule_spec);
  const row: GuardrailRow = {
    guardrail_id: `gr_${crypto.randomBytes(6).toString("hex")}`,
    scope: g.scope,
    target_id: g.target_id,
    enforcement,
    rule_type: g.rule_type,
    rule_spec_json: JSON.stringify(spec),
    label: g.label?.slice(0, 200) ?? null,
    active: 1,
    created_at: now,
  };
  stmt(db,
    "INSERT INTO guardrails (guardrail_id, scope, target_id, enforcement, rule_type, rule_spec_json, label, active, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(row.guardrail_id, row.scope, row.target_id, row.enforcement, row.rule_type, row.rule_spec_json, row.label, row.active, row.created_at);
  return row;
}

export function removeGuardrail(db: Db, id: string): boolean {
  return Number(stmt(db, "UPDATE guardrails SET active = 0 WHERE guardrail_id = ? AND active = 1").run(id).changes) > 0;
}

export function listGuardrails(db: Db, f: { scope?: Scope; target_id?: string; include_inactive?: boolean } = {}): GuardrailRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (!f.include_inactive) where.push("active = 1");
  if (f.scope) (where.push("scope = ?"), args.push(f.scope));
  if (f.target_id) (where.push("target_id = ?"), args.push(f.target_id));
  const sql = `SELECT * FROM guardrails ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 200`;
  return stmt(db, sql).all(...args) as unknown as GuardrailRow[];
}

/** Active guardrails whose scope covers this session, workstream, or repo (also when `repo_root` is a linked worktree of it). */
export function guardrailsInScope(db: Db, session_id: string, workstream_id: string, repo_root: string | null): GuardrailRow[] {
  return candidates(db, session_id, workstream_id).filter(coversSessionIn(repo_root));
}

function coversSessionIn(repo_root: string | null): (g: GuardrailRow) => boolean {
  const place = placeAt(repo_root);
  return (g) => g.scope !== "repo" || g.target_id === repo_root || ruledRepoCovers(ruledRepo(g.target_id), place);
}

/** Rules on this session or workstream, and every repo rule. */
function candidates(db: Db, session_id: string, workstream_id: string): GuardrailRow[] {
  return stmt(db,
      `SELECT * FROM guardrails WHERE active = 1 AND (
         (scope = 'session' AND target_id = ?) OR (scope = 'workstream' AND target_id = ?) OR scope = 'repo')
       ORDER BY created_at`,
    )
    .all(session_id, workstream_id) as unknown as GuardrailRow[];
}

function placeAt(folder: string | null | undefined): GitPlace | null {
  try {
    return folder ? gitPlace(folder) : null;
  } catch {
    return null; // a .git file that cannot be read
  }
}

const regexCache = new Map<string, RegExp>();
function cachedRegex(p: string): RegExp {
  let re = regexCache.get(p);
  if (!re) {
    re = new RegExp(p, "i");
    if (regexCache.size > 500) regexCache.clear();
    regexCache.set(p, re);
  }
  return re;
}

function isCommandKind(kind: string): boolean {
  return kind === "shell" || kind === "git";
}

const MAX_FILES = 2000;
const TOO_LONG = "this command is too long or too deeply nested for Align to check";

/** The reason a file action breaks a path rule, or null. `within` limits it to one repository's files. */
function pathReason(spec: { globs: string[]; ops: string[] }, uses: readonly FileUse[], root: string | null, within: RuledRepo | null): string | null {
  const wanted = uses.filter((u) => spec.ops.includes(u.op));
  if (wanted.length > MAX_FILES && !within) return `it names more than ${MAX_FILES} files, too many for Align to check`;
  const matcher = pathMatcher(spec.globs);
  const seen = new Set<string>();
  for (const use of wanted.slice(0, MAX_FILES)) {
    const key = `${use.op}${use.tree}${!!use.packs}${!!use.named}${use.pattern ?? ""}\0${use.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const place = within && placeAt(use.path);
    if (within && !ruledRepoCovers(within, place)) continue;
    // A glob is relative to the repository: the ruled one, in the worktree the file is in.
    const glob = matcher(use, place?.root ?? root);
    if (glob) return `${use.op} of ${clip((use.pattern ?? use.path).replace(/[\uE000-\uE002]/g, "?"))} matches denied path glob "${glob}"${writtenIn(use.via)}`;
  }
  return null;
}

/** Tells an agent that ran `npm run release` where the action is. */
const writtenIn = (via: string | undefined): string => (via ? ` (in ${clip(via.replace(/[\uE000-\uE007]/g, "?"))})` : "");
const clip = (s: string): string => (s.length > 300 ? s.slice(0, 297) + "..." : s);

/** Commands of a tool call, read once for all rules. */
function reading(ev: CheckInput): ShellReading | null {
  return isCommandKind(ev.kind) && ev.target ? shellCommands(readableCommand(ev.tool_name, ev.target), ev.cwd ?? ev.repo_root) : null;
}

/**
 * Does one rule match one event? Returns a human-readable reason, or null. With `within`, the session is outside the
 * repository the rule names, and only what the event does inside that repository counts.
 */
export function ruleMatches(g: GuardrailRow, ev: CheckInput, within: RuledRepo | null = null): string | null {
  const spec = JSON.parse(g.rule_spec_json) as Record<string, any>;
  const target = ev.target ?? "";
  switch (g.rule_type) {
    case "deny_git_push": {
      const read = reading(ev);
      if (read && !read.complete && !within && /\bpush\b/.test(target)) return `${PUSH_DENIED}: ${TOO_LONG}`;
      // A tool that is itself a push has no command line: its target is the push's arguments.
      const own = ev.kind === "git" && /^push\b/.test(ev.tool_name ?? "");
      let pushes = pushesOf(read?.commands ?? [], ev.git_branch ?? null);
      if (!pushes.length && own) pushes = pushesOf(shellCommands(`git push ${target}`, ev.cwd ?? ev.repo_root).commands, ev.git_branch ?? null);
      // Always both readers: a push only the second one sees may stand next to an allowed one the first one sees.
      if (read) pushes = [...pushes, ...otherPushTexts(readableCommand(ev.tool_name, target)).flatMap((text) => pushesOf(shellCommands(text, ev.cwd ?? ev.repo_root).commands, ev.git_branch ?? null))];
      for (const push of pushes) {
        const why = within && !ruledRepoCovers(within, push.place) ? null : pushHits(push, spec);
        if (why !== null) return `${PUSH_DENIED}${writtenIn(push.via)}${why && `: ${why}`}`;
      }
      return null;
    }
    case "deny_cmd_pattern": {
      if (!isCommandKind(ev.kind) || !target || (within && !actsIn(within, ev))) return null;
      const p = spec.pattern as string;
      const hit =
        spec.match === "regex" ? cachedRegex(p).test(target) : spec.match === "prefix" ? target.trimStart().startsWith(p) : target.toLowerCase().includes(p.toLowerCase());
      return hit ? `command matches denied pattern "${p}"` : null;
    }
    case "deny_path_glob": {
      if (!target) return null;
      const rule = spec as { globs: string[]; ops: string[] };
      const op = ev.kind === "file_edit" ? "edit" : ev.kind === "file_read" ? "read" : null;
      if (op) return pathReason(rule, [{ op, path: target, tree: false, pattern: null }], ev.repo_root, within);
      const read = reading(ev);
      if (!read) return null;
      if (!read.complete && !within) return TOO_LONG;
      return pathReason(rule, read.commands.flatMap(fileUses), ev.repo_root, within);
    }
    case "deny_harness_or_model": {
      if (within && !actsIn(within, ev)) return null;
      if (spec.harnesses?.includes(ev.harness)) return `harness "${ev.harness}" is denied in this scope`;
      if (ev.model && spec.models?.includes(ev.model)) return `model "${ev.model}" is denied in this scope`;
      return null;
    }
    case "intent_note":
      return null;
  }
}

const PUSH_DENIED = "git push is denied by guardrail";

/** Does the event act on a folder or file of the ruled repository? */
function actsIn(rule: RuledRepo, ev: CheckInput): boolean {
  if (!ev.target) return false;
  const places = isCommandKind(ev.kind) ? shellPlaces(readableCommand(ev.tool_name, ev.target), ev.cwd ?? ev.repo_root).places : ev.kind === "file_edit" || ev.kind === "file_read" ? [ev.target] : [];
  return places.some((p) => path.isAbsolute(p) && ruledRepoCovers(rule, placeAt(p)));
}

/** `outside`: rules on repositories the session is not in. They hold for what the event does there. */
export function checkEvent(rules: GuardrailRow[], ev: CheckInput, outside: GuardrailRow[] = []): CheckResult {
  const matches: GuardrailMatch[] = [];
  const notes: CheckResult["notes"] = [];
  const check = (g: GuardrailRow, within: RuledRepo | null) => {
    const reason = ruleMatches(g, ev, within);
    if (reason) matches.push({ guardrail_id: g.guardrail_id, enforcement: g.enforcement, rule_type: g.rule_type, label: g.label, reason });
  };
  for (const g of rules) {
    if (g.rule_type === "intent_note") {
      notes.push({ guardrail_id: g.guardrail_id, note: (JSON.parse(g.rule_spec_json) as { note: string }).note });
      continue;
    }
    check(g, null);
  }
  for (const g of outside) if (g.rule_type !== "intent_note") check(g, ruledRepo(g.target_id));
  const blocking = matches.filter((m) => m.enforcement === "block");
  return {
    decision: blocking.length ? "deny" : "allow",
    matches,
    notes,
    reason: blocking.length ? blocking.map((m) => (m.label ? `${m.label}: ${m.reason}` : m.reason)).join("; ") : null,
  };
}

export function checkGuardrails(db: Db, ev: CheckInput): CheckResult {
  const all = candidates(db, ev.session_id, ev.workstream_id);
  if (!all.length) return { decision: "allow", matches: [], notes: [], reason: null };
  if (ev.cwd === undefined || ev.git_branch === undefined) {
    const s = stmt(db, "SELECT cwd, git_branch FROM sessions WHERE session_id = ?").get(ev.session_id) as { cwd: string | null; git_branch: string | null } | undefined;
    ev = { ...ev, cwd: ev.cwd ?? s?.cwd ?? null, git_branch: ev.git_branch ?? s?.git_branch ?? null };
  }
  const rules = all.filter(coversSessionIn(ev.repo_root));
  return checkEvent(rules, ev, rules.length === all.length ? [] : all.filter((g) => !rules.includes(g)));
}

export function recordHits(db: Db, result: CheckResult, ev: CheckInput, event_id: number | null, ts: number, blockedByHook: boolean): void {
  if (!result.matches.length) return;
  const ins = stmt(db,
    "INSERT INTO guardrail_hits (ts, event_id, guardrail_id, session_id, workstream_id, repo_root, enforcement, decision, target) VALUES (?,?,?,?,?,?,?,?,?)",
  );
  for (const m of result.matches) {
    const decision = m.enforcement === "block" && blockedByHook ? "blocked" : "observed";
    ins.run(ts, event_id, m.guardrail_id, ev.session_id, ev.workstream_id, ev.repo_root, m.enforcement, decision, (ev.target ?? "").slice(0, 300));
  }
}
