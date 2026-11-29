import { stmt } from "../db/open.ts";
// Guardrails: deterministic rules scoped to a session, workstream, or repo. `observe` rules record a hit and raise a
// guardrail_violation attention item; `block` rules also make the hook path deny the tool call.
import crypto from "node:crypto";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { isGitPush } from "./commands.ts";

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

/** Active guardrails whose scope covers this session, workstream, or repo. */
export function guardrailsInScope(db: Db, session_id: string, workstream_id: string, repo_root: string | null): GuardrailRow[] {
  return stmt(db,
      `SELECT * FROM guardrails WHERE active = 1 AND (
         (scope = 'session' AND target_id = ?) OR (scope = 'workstream' AND target_id = ?) OR (scope = 'repo' AND target_id = ?))
       ORDER BY created_at`,
    )
    .all(session_id, workstream_id, repo_root ?? "\u0000") as unknown as GuardrailRow[];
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

function pushTargets(cmd: string): { remote: string | null; branch: string | null } {
  // `git push [opts] [remote] [refspec]`: first two non-flag args after "push".
  const toks = cmd.split(/\s+/);
  const i = toks.indexOf("push");
  const args = toks.slice(i + 1).filter((t) => t && !t.startsWith("-"));
  const ref = args[1] ?? null;
  return { remote: args[0] ?? null, branch: ref ? ref.replace(/^\+/, "").split(":").pop() ?? null : null };
}

/** Does one rule match one event? Returns a human-readable reason, or null. */
export function ruleMatches(g: GuardrailRow, ev: CheckInput): string | null {
  const spec = JSON.parse(g.rule_spec_json) as Record<string, any>;
  const target = ev.target ?? "";
  switch (g.rule_type) {
    case "deny_git_push": {
      const push = (isCommandKind(ev.kind) && isGitPush(target)) || (ev.kind === "git" && /^push\b/.test(ev.tool_name ?? ""));
      if (!push) return null;
      const { remote, branch } = pushTargets(target);
      if (spec.remotes?.length && !(remote && spec.remotes.includes(remote))) return null;
      if (spec.branches?.length && !(branch && spec.branches.some((b: string) => path.matchesGlob(branch, b)))) return null;
      return "git push is denied by guardrail";
    }
    case "deny_cmd_pattern": {
      if (!isCommandKind(ev.kind) || !target) return null;
      const p = spec.pattern as string;
      const hit =
        spec.match === "regex" ? cachedRegex(p).test(target) : spec.match === "prefix" ? target.trimStart().startsWith(p) : target.toLowerCase().includes(p.toLowerCase());
      return hit ? `command matches denied pattern "${p}"` : null;
    }
    case "deny_path_glob": {
      const op = ev.kind === "file_edit" ? "edit" : ev.kind === "file_read" ? "read" : null;
      if (!op || !spec.ops.includes(op) || !target) return null;
      const candidates = [target];
      if (ev.repo_root && path.isAbsolute(target)) {
        const rel = path.relative(ev.repo_root, target);
        if (rel && !rel.startsWith("..")) candidates.push(rel);
      }
      const glob = (spec.globs as string[]).find((gl) => candidates.some((c) => path.matchesGlob(c, gl)));
      return glob ? `${op} of ${target} matches denied path glob "${glob}"` : null;
    }
    case "deny_harness_or_model": {
      if (spec.harnesses?.includes(ev.harness)) return `harness "${ev.harness}" is denied in this scope`;
      if (ev.model && spec.models?.includes(ev.model)) return `model "${ev.model}" is denied in this scope`;
      return null;
    }
    case "intent_note":
      return null;
  }
}

export function checkEvent(rules: GuardrailRow[], ev: CheckInput): CheckResult {
  const matches: GuardrailMatch[] = [];
  const notes: CheckResult["notes"] = [];
  for (const g of rules) {
    if (g.rule_type === "intent_note") {
      notes.push({ guardrail_id: g.guardrail_id, note: (JSON.parse(g.rule_spec_json) as { note: string }).note });
      continue;
    }
    const reason = ruleMatches(g, ev);
    if (reason) matches.push({ guardrail_id: g.guardrail_id, enforcement: g.enforcement, rule_type: g.rule_type, label: g.label, reason });
  }
  const blocking = matches.filter((m) => m.enforcement === "block");
  return {
    decision: blocking.length ? "deny" : "allow",
    matches,
    notes,
    reason: blocking.length ? blocking.map((m) => (m.label ? `${m.label}: ${m.reason}` : m.reason)).join("; ") : null,
  };
}

export function checkGuardrails(db: Db, ev: CheckInput): CheckResult {
  return checkEvent(guardrailsInScope(db, ev.session_id, ev.workstream_id, ev.repo_root), ev);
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
