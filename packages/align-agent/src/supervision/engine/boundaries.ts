// Permanent boundaries (PLAN PR 3 task 8, B4.3 step 6): rules the person sets once that hold for every agent session,
// whatever mode or Mission Pass is in force. This module is the only writer of `permanent_boundaries` (B3, D13).
//
// Six kinds: hold external sends for approval, hold public pushes for approval, keep listed terms out of outbound
// text, no em dashes in outbound text, keep secrets and local paths out of outbound text, block destructive commands.
// Each row has an enforcement: `block` refuses the call, `approve` holds it for the person's signed approval
// (engine/actions.ts), `observe` lets it run and queues one low notification. Block beats approve beats observe.
// Mission Pass and scope modes are never read here: a pass relaxes only `gated` local work (modes.ts), never a
// boundary.
//
// Verify on read (B10 rule 6): a row stops counting only when it ended at its own end time, or when it was removed
// with a signed `boundary_remove` confirmation that still verifies. A row set to `active = 0` with sqlite3 and no such
// proof is still in force. Rows that were deleted or rewritten are the lock watch's business (D33), not this one's:
// engine/lock-watch.ts finds them and puts them back through restoreBoundaryRow here, so the table keeps one writer
// module.
//
// Adding a boundary tightens, so anyone may (B10 rule 7); removing one loosens, so it runs only on the relax path
// with a person's confirmation. The lock mirror is rewritten by the callers after each write (CLI, MCP, relax).
//
// Texts the agent sees: deny messages are fixed sentences plus, at most, the matched term (the agent wrote it), a
// secret's kind (never its value), a path with the user name masked, a destructive command's target and an `ea_` id.
// Notifications and `boundaryLines(rows, true)` never carry a term.
import { createHash, randomBytes } from "node:crypto";
import { stmt, tx, type Db } from "../db/open.ts";
import { MISSION_ID } from "./missions.ts";
import { takeApproval, findApprovedForRetry, holdRefusal, openPendingAction, type CheckResult } from "./actions.ts";
import { bindConfirmation, confirmationCovers, RELAX_FRESH_MS, type Actor, type HumanActor, type ProofVerifier, type RemoteKind } from "./confirm.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, type DestructiveHit, type DestructiveRule } from "./destructive.ts";
import { analyzeCliCommand, CLI_BOUNDARY_KINDS, type CliBoundaryKind, type CliGuardHit } from "./cli-guards.ts";
import type { ToolItem } from "./normalize.ts";
import { enqueueNotification } from "./notify.ts";
import { commitMessageSources, OUTBOUND_TEXT_MAX, payloadSha256, type OutboundCall, type OutboundChannel, type ToolCallView } from "./outbound.ts";
import { nestedCommandsInfo } from "./shell-unwrap.ts";
import { worktreeUnder } from "./mode-rules.ts";
import {
  countEmDashes, findLocalPaths, maskUser, pathContext, scanSecrets, SCAN_MAX_CHARS, termMatcher, type PathContext, type SecretScan, type TermMatcher,
} from "./text-checks.ts";
import { platformAdapter, type PlatformAdapter } from "../platform/os.ts";

// ---- Types (plans/pr3.md:187-204, adapted to PLAN) -----------------------------------------------------------------

export type BoundaryKind = "require_approval_external_send" | "require_approval_public_push" | "deny_outbound_terms"
  | "deny_em_dash_external" | "deny_secrets_and_local_paths" | "deny_destructive_shell"
  | CliBoundaryKind;
export type Enforcement = "block" | "approve" | "observe";
/**
 * Where the em dash check looks. Default: external_send, commit and pr. `docs` (edits of documentation files: .md,
 * .mdx, .markdown, .txt, .rst, .adoc, or a file under a docs, doc, specs, plans or design folder) is checked only when
 * a row lists it.
 */
export type EmDashSurface = "external_send" | "commit" | "pr" | "docs";

export interface BoundaryConfig {
  /** deny_outbound_terms: the terms (required, at least one). Operator configuration (D7); never shown to an agent. */
  readonly terms?: readonly string[];
  /** Only calls on these channels. A commit message counts as channel github_push. Not for deny_destructive_shell. */
  readonly channels?: readonly OutboundChannel[];
  /** Only sessions whose repository root or working folder is one of these folders or inside one. */
  readonly repos?: readonly string[];
  /** Only sessions of these missions. */
  readonly missions?: readonly string[];
  /** deny_em_dash_external: which texts are checked (default external_send, commit, pr; docs only when listed). */
  readonly surfaces?: readonly EmDashSurface[];
  /** deny_destructive_shell: branches protected in addition to DEFAULT_PROTECTED_BRANCHES. `*` matches anything. */
  readonly protected_branches?: readonly string[];
  /** deny_destructive_shell: folder names `rm -rf` may delete inside the working folder (replaces DEFAULT_RM_ALLOW). */
  readonly rm_allow?: readonly string[];
  /** deny_secrets_and_local_paths: what a random-looking string (soft find) does. Default observe. */
  readonly soft_secrets?: Enforcement;
}

export interface BoundaryRow {
  boundary_id: string;
  kind: BoundaryKind;
  config: BoundaryConfig;
  enforcement: Enforcement;
  active: number;
  created_by: Actor;
  created_at: number;
  expires_at: number | null;
  removed_at: number | null;
  removed_by: HumanActor | null;
  removed_proof_id: string | null;
}

/**
 * One rule a call broke. `what` is a plain description without any term or secret value (notifications and logs may
 * show it); `matched_term` carries the term for a deny_outbound_terms hit. `enforcement` is the effective one: an
 * approval kind set to `block` holds for approval, and a text too large to check is held instead of blocked.
 */
export interface BoundaryHit { readonly boundary_id: string; readonly kind: BoundaryKind; readonly enforcement: Enforcement; readonly what: string; readonly matched_term?: string }
export interface BoundaryDecision {
  readonly decision: "allow" | "deny"; readonly hits: readonly BoundaryHit[]; readonly outbound: readonly OutboundCall[]; readonly action_id: string | null; readonly reason: string | null;
  /**
   * Set only when a `block` hit refused the call outright: the call it refused and the label recordBlocked keeps
   * (`secret`, `local_path`, `term`, `em_dash`, `destructive`, `too_large`). The mission guard records it (D13: this
   * module never writes external_actions).
   */
  readonly blocked?: { readonly call: OutboundCall; readonly label: string };
  /**
   * Set only on an allow that took approvals: the payload_sha256 of every outbound call those approvals cover (every
   * call in the tool call when the whole call was held as one). The mission guard's gated mode treats exactly these
   * calls as approved, never a whole class: a send no boundary matched still needs its own approval.
   */
  readonly settled?: readonly string[];
  /** With `settled`: the external_actions ids whose approvals this call took (releaseApprovals gives them back). */
  readonly taken?: readonly string[];
}
export interface GuardInput extends ToolCallView { readonly session_id: string; readonly call_id: string | null }
export interface GuardSession {
  readonly session_id: string;
  readonly mission_id: string | null;
  readonly workstream_id: string;
  readonly repo_root: string | null;
  readonly git_branch: string | null;
  /**
   * The repository's key (D35): the realpath of its git common dir's root, the same for every worktree of it (PR 2
   * gitCommonDirFor). A repos filter matches it as well as the worktree root, so a lane worktree does not escape it.
   */
  readonly repo_key?: string | null;
}

export const BOUNDARY_KINDS: readonly BoundaryKind[] = Object.freeze([
  "require_approval_external_send", "require_approval_public_push", "deny_outbound_terms",
  "deny_em_dash_external", "deny_secrets_and_local_paths", "deny_destructive_shell",
  ...CLI_BOUNDARY_KINDS,
]);
const CLI_BOUNDARY_KIND_SET: ReadonlySet<string> = new Set<string>(CLI_BOUNDARY_KINDS);
const KINDS: ReadonlySet<string> = new Set<string>(BOUNDARY_KINDS);
const ENFORCEMENTS: ReadonlySet<string> = new Set<Enforcement>(["block", "approve", "observe"]);
const ACTORS: ReadonlySet<string> = new Set<Actor>(["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_policy"]);
const HUMAN_ACTORS: ReadonlySet<string> = new Set<HumanActor>(["human_cli", "human_ui", "human_remote"]);
const REMOTES: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);
const CHANNELS: ReadonlySet<string> = new Set<OutboundChannel>(["email", "slack", "chat", "github_pr", "github_push", "gdrive", "linkedin", "buffer", "form", "cloud_vm", "package_registry", "deploy", "calendar", "issue_tracker", "other"]);
/** The surfaces checked when a row names none. */
const SURFACES: readonly EmDashSurface[] = Object.freeze(["external_send", "commit", "pr"]);
/** Every surface a row may name. */
const SURFACE_SET: ReadonlySet<string> = new Set<string>([...SURFACES, "docs"]);
const BOUNDARY_ID = /^pb_[0-9a-f]{16}$/;

// ---- Limits --------------------------------------------------------------------------------------------------------

const MAX_TERMS = 200;
const TERM_MAX = 200;
const MAX_LIST = 50;
const PATH_MAX = 4096;
const NAME_MAX = 200;
/** Outbound calls and shell commands looked at per tool call. */
const MAX_CALLS = 32;
const MAX_COMMANDS = 32;
/** Characters scanned per tool call across every text; past this the rest counts as too large to check. */
const SCAN_BUDGET = 4 * SCAN_MAX_CHARS;
const TARGET_SHOWN_MAX = 120;
const TERM_SHOWN_MAX = 100;
const COMMAND_SUMMARY_MAX = 200;

// ---- Labels --------------------------------------------------------------------------------------------------------

const KIND_LABELS: Readonly<Record<BoundaryKind, string>> = {
  require_approval_external_send: "Hold external sends for approval",
  require_approval_public_push: "Hold public pushes for approval",
  deny_outbound_terms: "Keep listed terms out of outbound text",
  deny_em_dash_external: "No em dashes in outbound text",
  deny_secrets_and_local_paths: "Keep secrets and local paths out of outbound text",
  deny_destructive_shell: "Block destructive commands",
  cli_hook_bypass: "Block CLI hook-bypass flags",
  cli_permission_escalation: "Block CLI permission-escalation flags",
  cli_cloud_escape: "Block CLI cloud-offloading flags",
  cli_capability_escalation: "Block CLI capability-escalation flags",
};
const ENFORCEMENT_LABELS: Readonly<Record<Enforcement, string>> = { block: "blocks", approve: "asks the person", observe: "only watches" };
const SURFACE_NOUNS: Readonly<Record<EmDashSurface, string>> = { external_send: "outbound text", commit: "commit message", pr: "pull request text", docs: "documentation edit" };
const CHANNEL_NOUNS: Readonly<Record<OutboundChannel, string>> = {
  email: "email", slack: "Slack message", chat: "chat message", github_pr: "pull request update", github_push: "push to GitHub",
  gdrive: "Google Drive change", linkedin: "LinkedIn post", buffer: "Buffer post", form: "web form submission", cloud_vm: "cloud machine",
  package_registry: "package publish", deploy: "deploy", calendar: "calendar change", issue_tracker: "issue tracker update", other: "outbound call",
};
const SECRET_LABELS: Readonly<Record<string, string>> = {
  private_key: "a private key", anthropic_key: "an Anthropic API key", openai_key: "an OpenAI API key", github_token: "a GitHub token",
  gitlab_token: "a GitLab token", aws_access_key: "an AWS access key", aws_secret_key: "an AWS secret key", google_api_key: "a Google API key",
  gcp_service_account_key: "a Google Cloud service account key", azure_key: "an Azure key", slack_token: "a Slack token",
  slack_webhook: "a Slack webhook URL", discord_webhook: "a Discord webhook URL", telegram_bot_token: "a Telegram bot token", stripe_key: "a Stripe key", npm_token: "an npm token", pypi_token: "a PyPI token",
  huggingface_token: "a Hugging Face token", twilio_key: "a Twilio key", twilio_auth_token: "a Twilio auth token", sendgrid_key: "a SendGrid key",
  jwt: "a JSON web token", connection_string: "a connection string with a password", url_credentials: "a URL with a password in it",
  bearer_token: "a bearer token", basic_auth: "basic auth credentials", assignment: "a secret value assigned to a key",
  fallback: "text the secret scanner could not check",
};
const DESTRUCTIVE_LABELS: Readonly<Record<DestructiveRule, string>> = {
  rm_recursive_force: "it deletes files recursively outside the folders that are safe to delete",
  git_reset_hard: "git reset --hard throws away uncommitted work",
  git_clean_force: "git clean -f deletes untracked files",
  git_force_push_protected: "it force pushes to a protected branch",
  git_push_delete_protected: "it deletes a protected branch on the remote",
  git_branch_delete_protected: "it deletes a protected branch",
  git_checkout_discard_all: "it discards every uncommitted change",
  find_delete_root: "it deletes files with find from a top folder",
  sqlite_drop_table: "it drops a database table",
  cli_audit_destroy: "it destroys local agent transcripts, credentials or trust records",
};

/**
 * The B7 held-send text, for one hold. Holds of a plain command (no outbound call) say "command", of a file edit
 * "edit", of a whole tool call held unchecked "call". On win32 there is no approval key (D21) and no other way to
 * approve yet (the phone remote arrives in PR 5), so the text says the hold cannot be approved there and names only the
 * command that works: align deny-action (WINDOWS_HELD_TEXT, the hold notification says the same, actions.ts).
 */
export function heldSendText(action_ids: readonly string[], what: "send" | "command" | "edit" | "call" = "send", platform: NodeJS.Platform | null = null): string {
  const ids = [...new Set(action_ids)];
  if (platform === "win32") {
    const list = ids.map((id) => `\`${id}\``).join(", ");
    return `Align held this ${what} (${list}). ${WINDOWS_HELD_TEXT} Do not retry it.`;
  }
  if (ids.length === 1) {
    const id = ids[0];
    return `Align held this ${what} for your approval (\`${id}\`). A person approves it with \`align approve-action ${id}\`; then make the same call again.`;
  }
  const list = ids.map((id) => `\`${id}\``).join(", ");
  return `Align held this ${what} for your approval (${list}). A person approves each with \`align approve-action <id>\`; then make the same call again.`;
}

/** B7 on Windows (D21): a hold cannot be approved there yet; deny-action is the command that works. */
export const WINDOWS_HELD_TEXT =
  "On Windows Align cannot take the person's approval yet, so it will not go out from here. The person can deny it with align deny-action <id>; an unanswered hold ends on its own.";

/** recordBlocked's label for each check a block hit can come from. */
const BLOCK_LABELS: Readonly<Record<string, string>> = {
  destructive: "destructive", secrets: "secret", local_paths: "local_path", terms: "term", em_dash: "em_dash", overflow: "too_large",
  cli_hook_bypass: "cli_hook_bypass", cli_permission_escalation: "cli_permission_escalation",
  cli_cloud_escape: "cli_cloud_escape", cli_capability_escalation: "cli_capability_escalation",
};
const COULD_NOT_HOLD = "Align could not hold this call for the person's approval, so it was not run. Try again; if it keeps failing, ask the person.";
const OVERFLOW_DENY = "Align could not check every command in this call; split it into smaller calls.";

// ---- Small helpers -------------------------------------------------------------------------------------------------

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Control characters out, runs of white space folded, cut to `max` without splitting a surrogate pair. */
function oneLine(s: string, max: number): string {
  const t = s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (t.length <= max) return t;
  let end = max - 3;
  const code = t.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${t.slice(0, end)}...`;
}

function assertTime(now: number, what: string): number {
  if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError(`${what} needs a time.`);
  return Math.floor(now);
}

/**
 * Whether p is root or inside it, compared with the platform adapter's path key (PR 1 platform/os.ts: separators,
 * "." and ".." normalized, case folded on darwin and win32), so the repos filter matches the way the file system does.
 */
function inside(p: string | null, root: string, os: PlatformAdapter): boolean {
  if (!p || !root) return false;
  const a = os.pathKey(p);
  const r = os.pathKey(root);
  const sep = os.pathApi.sep;
  return a === r || a.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

// ---- Config --------------------------------------------------------------------------------------------------------

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function uniq(list: readonly string[]): string[] {
  return [...new Set(list)];
}

/** Lenient read of a stored config: fields of the wrong type are dropped, never thrown on. */
function readConfig(json: unknown): BoundaryConfig {
  let raw: unknown;
  try {
    raw = typeof json === "string" ? JSON.parse(json) : null;
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const out: { -readonly [K in keyof BoundaryConfig]: BoundaryConfig[K] } = {};
  const terms = uniq(strings(o.terms).map((t) => t.trim()).filter(Boolean)).slice(0, MAX_TERMS);
  if (terms.length) out.terms = terms;
  const channels = uniq(strings(o.channels).filter((c) => CHANNELS.has(c))) as OutboundChannel[];
  if (channels.length) out.channels = channels;
  const repos = uniq(strings(o.repos).filter(Boolean)).slice(0, MAX_LIST);
  if (repos.length) out.repos = repos;
  const missions = uniq(strings(o.missions).filter(Boolean)).slice(0, MAX_LIST);
  if (missions.length) out.missions = missions;
  const surfaces = uniq(strings(o.surfaces).filter((s) => SURFACE_SET.has(s))) as EmDashSurface[];
  if (surfaces.length) out.surfaces = surfaces;
  const branches = uniq(strings(o.protected_branches).filter(Boolean)).slice(0, MAX_LIST);
  if (branches.length) out.protected_branches = branches;
  if (Array.isArray(o.rm_allow)) out.rm_allow = uniq(strings(o.rm_allow).filter(Boolean)).slice(0, MAX_LIST);
  if (typeof o.soft_secrets === "string" && ENFORCEMENTS.has(o.soft_secrets)) out.soft_secrets = o.soft_secrets as Enforcement;
  return out;
}

/** A list option: an array of strings, each trimmed, non-empty and at most `max` characters; at most `count` items. */
function listOption(v: unknown, name: string, count: number, max: number, each?: (s: string) => string | null): string[] {
  if (!Array.isArray(v)) throw new TypeError(`The boundary option ${name} must be a list.`);
  if (v.length > count) throw new TypeError(`The boundary option ${name} takes at most ${count} items.`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !item.trim()) throw new TypeError(`Every item of the boundary option ${name} must be non-empty text.`);
    const s = item.trim();
    if (s.length > max || /[\x00-\x1f\x7f]/.test(s)) throw new TypeError(`An item of the boundary option ${name} is too long or holds control characters.`);
    const problem = each?.(s);
    if (problem) throw new TypeError(problem);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * The config a new row stores: every option checked against its kind, so a typo fails loudly instead of quietly
 * matching nothing. Throws a TypeError with a plain sentence.
 */
function strictConfig(kind: BoundaryKind, config: BoundaryConfig | null | undefined): BoundaryConfig {
  const c = (config ?? {}) as Record<string, unknown>;
  if (typeof c !== "object" || Array.isArray(c)) throw new TypeError("Boundary options must be an object.");
  const allowed: Record<BoundaryKind, readonly string[]> = {
    require_approval_external_send: ["channels", "repos", "missions"],
    require_approval_public_push: ["channels", "repos", "missions"],
    deny_outbound_terms: ["terms", "channels", "repos", "missions"],
    deny_em_dash_external: ["surfaces", "channels", "repos", "missions"],
    deny_secrets_and_local_paths: ["soft_secrets", "channels", "repos", "missions"],
    deny_destructive_shell: ["protected_branches", "rm_allow", "repos", "missions"],
    cli_hook_bypass: ["repos", "missions"],
    cli_permission_escalation: ["repos", "missions"],
    cli_cloud_escape: ["repos", "missions"],
    cli_capability_escalation: ["repos", "missions"],
  };
  for (const [key, value] of Object.entries(c)) {
    if (value === undefined) continue;
    if (!allowed[kind].includes(key)) throw new TypeError(`The boundary option ${key} does not apply to ${kind}.`);
  }
  const out: { -readonly [K in keyof BoundaryConfig]: BoundaryConfig[K] } = {};
  if (c.terms !== undefined) {
    const terms = listOption(c.terms, "terms", MAX_TERMS, TERM_MAX);
    if (terms.length) out.terms = terms;
  }
  if (kind === "deny_outbound_terms" && !out.terms?.length) throw new TypeError("A deny_outbound_terms boundary needs at least one term.");
  if (c.channels !== undefined) {
    const channels = listOption(c.channels, "channels", MAX_LIST, 40, (s) => (CHANNELS.has(s) ? null : `Unknown channel: ${s}.`));
    if (channels.length) out.channels = channels as OutboundChannel[];
  }
  if (c.repos !== undefined) {
    const repos = listOption(c.repos, "repos", MAX_LIST, PATH_MAX, (s) => (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(s) ? null : `A repository must be an absolute path: ${oneLine(s, 80)}.`));
    if (repos.length) out.repos = repos;
  }
  if (c.missions !== undefined) {
    const missions = listOption(c.missions, "missions", MAX_LIST, 40, (s) => (MISSION_ID.test(s) ? null : `Not a mission id: ${oneLine(s, 40)}.`));
    if (missions.length) out.missions = missions;
  }
  if (c.surfaces !== undefined) {
    const surfaces = listOption(c.surfaces, "surfaces", SURFACE_SET.size, 20, (s) => (SURFACE_SET.has(s) ? null : `Unknown em dash surface: ${oneLine(s, 20)}. Use external_send, commit, pr or docs.`));
    if (surfaces.length) out.surfaces = surfaces as EmDashSurface[];
  }
  if (c.protected_branches !== undefined) {
    const branches = listOption(c.protected_branches, "protected_branches", MAX_LIST, NAME_MAX, (s) => (/\s/.test(s) ? `A branch name has no spaces: ${oneLine(s, 40)}.` : null));
    if (branches.length) out.protected_branches = branches;
  }
  if (c.rm_allow !== undefined) {
    out.rm_allow = listOption(c.rm_allow, "rm_allow", MAX_LIST, NAME_MAX, (s) =>
      /[\\/]/.test(s) || s === "." || s === ".." || s === ".git" || s.includes("*") ? `rm_allow takes plain folder names, not ${oneLine(s, 40)}.` : null,
    );
  }
  if (c.soft_secrets !== undefined) {
    if (typeof c.soft_secrets !== "string" || !ENFORCEMENTS.has(c.soft_secrets)) throw new TypeError("soft_secrets must be block, approve or observe.");
    out.soft_secrets = c.soft_secrets as Enforcement;
  }
  return out;
}

/** Sorted-key JSON of a config, so equal configs store equal text. */
function configJson(c: BoundaryConfig): string {
  const o = c as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(o).sort()) if (o[k] !== undefined) sorted[k] = o[k];
  return JSON.stringify(sorted);
}

// ---- Rows ----------------------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: Raw): BoundaryRow {
  const enforcement = String(r.enforcement);
  return {
    boundary_id: String(r.boundary_id),
    kind: String(r.kind) as BoundaryKind,
    config: readConfig(r.config_json),
    enforcement: (ENFORCEMENTS.has(enforcement) ? enforcement : "block") as Enforcement,
    active: Number(r.active),
    created_by: String(r.created_by) as Actor,
    created_at: Number(r.created_at),
    expires_at: numOrNull(r.expires_at),
    removed_at: numOrNull(r.removed_at),
    removed_by: strOrNull(r.removed_by) as HumanActor | null,
    removed_proof_id: strOrNull(r.removed_proof_id),
  };
}

function getRow(db: Db, boundary_id: string): BoundaryRow | null {
  if (typeof boundary_id !== "string" || !BOUNDARY_ID.test(boundary_id)) return null;
  const r = stmt(db, "SELECT * FROM permanent_boundaries WHERE boundary_id = ?").get(boundary_id) as Raw | undefined;
  return r ? toRow(r) : null;
}

const ended = (r: Pick<BoundaryRow, "expires_at">, now: number): boolean => r.expires_at !== null && Number.isFinite(r.expires_at) && r.expires_at <= now;

/** Whether a row was removed by a person whose signed boundary_remove confirmation for exactly this row verifies. */
function removalVerifies(db: Db, verifier: ProofVerifier, r: BoundaryRow): boolean {
  if (r.active === 1 || r.removed_at === null || !r.removed_by || !HUMAN_ACTORS.has(r.removed_by) || !r.removed_proof_id) return false;
  return confirmationCovers(db, verifier, r.removed_proof_id, "boundary_remove", (w) => (w as { boundary_id?: unknown }).boundary_id === r.boundary_id);
}

/**
 * The boundaries in force, oldest first: every row that has not reached its end time (D21), except rows removed with
 * a person's signed confirmation that verifies now. A row turned off by sqlite3 without such a proof (or with a proof
 * for another boundary, or under a key the verifier no longer accepts) is still in force.
 */
export function liveBoundaries(db: Db, verifier: ProofVerifier, now: number = Date.now()): BoundaryRow[] {
  const at = Number.isFinite(now) ? now : Date.now();
  const rows = (stmt(db, "SELECT * FROM permanent_boundaries WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at, boundary_id").all(at) as Raw[]).map(toRow);
  return rows.filter((r) => KINDS.has(r.kind) && !removalVerifies(db, verifier, r));
}

// ---- Writers -------------------------------------------------------------------------------------------------------

/**
 * Add a boundary. Tightening, so anyone may: `created_by` is the actor of the surface that called (CLI person, CLI
 * agent, MCP, `/ui`, remote, Align itself), never a value from a request body. `expires_at` (a time after `now`, or
 * null for a permanent boundary) is how a Windows lock gets its end time (D21; the CLI requires it there). An
 * identical boundary already in force is returned instead of a second row. Throws a TypeError with a plain sentence on
 * an unknown kind, enforcement or actor, an option that does not apply to the kind, a malformed option, or an end time
 * that is not after `now`; nothing is written then. The caller rewrites the lock mirror.
 */
export function addBoundary(
  db: Db,
  kind: BoundaryKind,
  config: BoundaryConfig,
  enforcement: Enforcement,
  created_by: Actor,
  now: number,
  expires_at: number | null = null,
): BoundaryRow {
  if (!KINDS.has(kind)) throw new TypeError(`Unknown boundary kind: ${oneLine(String(kind), 60)}. Use one of: ${BOUNDARY_KINDS.join(", ")}.`);
  if (!ENFORCEMENTS.has(enforcement)) throw new TypeError("Enforcement must be block, approve or observe.");
  if (!ACTORS.has(created_by)) throw new TypeError(`Unknown actor: ${oneLine(String(created_by), 40)}.`);
  const at = assertTime(now, "A new boundary");
  let until: number | null = null;
  if (expires_at !== null && expires_at !== undefined) {
    if (typeof expires_at !== "number" || !Number.isFinite(expires_at)) throw new TypeError("A boundary's end time must be a time.");
    until = Math.floor(expires_at);
    if (until <= at) throw new TypeError("A boundary's end time must be in the future.");
  }
  const json = configJson(strictConfig(kind, config));
  return tx(db, () => {
    const same = stmt(
      db,
      `SELECT * FROM permanent_boundaries WHERE active = 1 AND kind = ? AND config_json = ? AND enforcement = ? AND expires_at IS ?
       ORDER BY created_at, boundary_id LIMIT 1`,
    ).get(kind, json, enforcement, until) as Raw | undefined;
    if (same) return toRow(same);
    let id = `pb_${randomBytes(8).toString("hex")}`;
    while (stmt(db, "SELECT 1 FROM permanent_boundaries WHERE boundary_id = ?").get(id)) id = `pb_${randomBytes(8).toString("hex")}`;
    stmt(
      db,
      `INSERT INTO permanent_boundaries (boundary_id, kind, config_json, enforcement, active, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(id, kind, json, enforcement, created_by, at, until);
    return getRow(db, id) as BoundaryRow;
  });
}

type RemoveResult = { ok: true; row: BoundaryRow } | { ok: false; status: 403 | 404 | 409; error: string };

/**
 * Remove a boundary: the relax path only (applyRelaxAction routes `boundary_remove` here, B10 rule 4). The
 * confirmation must be a person's `boundary_remove` decision for exactly this boundary, from the actor and channel in
 * `by`, decided within RELAX_FRESH_MS, whose signature the verifier accepts now, and not spent on anything else; it is
 * bound to this boundary here unless the caller already bound it. Writes active 0, removed_at, removed_by and
 * removed_proof_id (the v14 CHECK needs all three). 404 when there is no such boundary; 403 when the proof does not
 * verify; 409 when the boundary already ended or was removed, or the confirmation does not fit. The caller rewrites
 * the lock mirror.
 */
export function removeBoundary(
  db: Db,
  verifier: ProofVerifier,
  boundary_id: string,
  by: { confirmation_id: string; actor: HumanActor; via: RemoteKind | null },
  now: number,
): RemoveResult {
  const at = assertTime(now, "Removing a boundary");
  if (!by || !HUMAN_ACTORS.has(by.actor)) return { ok: false, status: 409, error: "Only a person can remove a boundary." };
  const via = by.via ?? null;
  if (via !== null && (by.actor !== "human_remote" || !REMOTES.has(via))) return { ok: false, status: 409, error: "Only a remote approval names the channel it came from." };
  return tx(db, () => {
    const row = getRow(db, boundary_id);
    if (!row) return { ok: false, status: 404, error: "No boundary with that id." };
    if (ended(row, at)) return { ok: false, status: 409, error: "That boundary already ended at its end time." };
    if (removalVerifies(db, verifier, row)) return { ok: false, status: 409, error: "That boundary was already removed." };
    const mismatch: RemoveResult = { ok: false, status: 409, error: "The approval does not match this boundary." };
    const c = stmt(db, "SELECT kind, what, actor, via, decided_at, bound_to FROM human_confirmations WHERE confirmation_id = ?").get(
      typeof by.confirmation_id === "string" ? by.confirmation_id : "",
    ) as Raw | undefined;
    if (!c || c.kind !== "boundary_remove") return mismatch;
    let names = false;
    try {
      const w = JSON.parse(String(c.what)) as { kind?: unknown; boundary_id?: unknown };
      names = w.kind === "boundary_remove" && w.boundary_id === row.boundary_id;
    } catch {
      names = false;
    }
    if (!names || c.actor !== by.actor || (strOrNull(c.via) ?? null) !== via) return mismatch;
    const decided = Number(c.decided_at);
    // Only the past side counts: the approval window can stay open longer than the freshness window, so a decision
    // stamped after the caller's clock reading is still fresh (approveActionRow checks the same side).
    if (!Number.isFinite(decided) || at - decided > RELAX_FRESH_MS) return { ok: false, status: 409, error: "That approval is too old to use. Approve again." };
    const covers = confirmationCovers(db, verifier, by.confirmation_id, "boundary_remove", (w) => (w as { boundary_id?: unknown }).boundary_id === row.boundary_id);
    if (!covers) return { ok: false, status: 403, error: "The approval did not verify for this boundary, so it is still in force." };
    const bound = strOrNull(c.bound_to);
    if (bound !== null && bound !== row.boundary_id) return { ok: false, status: 409, error: "That approval was already used." };
    if (bound === null && !bindConfirmation(db, by.confirmation_id, row.boundary_id, at)) return { ok: false, status: 409, error: "That approval was already used." };
    stmt(db, "UPDATE permanent_boundaries SET active = 0, removed_at = ?, removed_by = ?, removed_proof_id = ? WHERE boundary_id = ?").run(
      at,
      by.actor,
      by.confirmation_id,
      row.boundary_id,
    );
    return { ok: true, row: getRow(db, row.boundary_id) as BoundaryRow };
  });
}

// ---- Putting a boundary back (D33) ---------------------------------------------------------------------------------

/** A permanent_boundaries row with every column as stored (config_json as text), as the lock watch keeps it. */
export interface StoredBoundary {
  boundary_id: string;
  kind: string;
  config_json: string;
  enforcement: string;
  active: number;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  removed_at: number | null;
  removed_by: string | null;
  removed_proof_id: string | null;
}

/** A permanent_boundaries row as read by `SELECT *`, with its columns as stored. */
export function storedBoundaryOf(r: Raw): StoredBoundary {
  return {
    boundary_id: String(r.boundary_id),
    kind: String(r.kind),
    config_json: String(r.config_json ?? "{}"),
    enforcement: String(r.enforcement),
    active: Number(r.active),
    created_by: String(r.created_by),
    created_at: Number(r.created_at),
    expires_at: numOrNull(r.expires_at),
    removed_at: numOrNull(r.removed_at),
    removed_by: strOrNull(r.removed_by),
    removed_proof_id: strOrNull(r.removed_proof_id),
  };
}

/** Whether a person's signed boundary_remove decision for exactly this row, verified now, removed it. */
export function boundaryRemovalVerifies(db: Db, verifier: ProofVerifier, s: StoredBoundary): boolean {
  return removalVerifies(db, verifier, toRow(s as unknown as Raw));
}

/** Whether this row is in force now under this verifier, as liveBoundaries judges it. */
export function storedBoundaryHolds(db: Db, verifier: ProofVerifier, s: StoredBoundary, now: number): boolean {
  return KINDS.has(s.kind) && !ended(s, now) && !boundaryRemovalVerifies(db, verifier, s);
}

/**
 * Write a permanent_boundaries row back exactly as the lock watch last saw it (every column), inserting it when it was
 * deleted and overwriting it when it was changed (D33). Used only by engine/lock-watch.ts, inside its own tx(); the
 * caller rewrites the lock mirror after the commit. The row was valid when it was read, so the table's CHECKs hold.
 */
export function restoreBoundaryRow(db: Db, s: StoredBoundary): void {
  stmt(db,
    `INSERT INTO permanent_boundaries (boundary_id, kind, config_json, enforcement, active, created_by, created_at, expires_at, removed_at, removed_by,
       removed_proof_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(boundary_id) DO UPDATE SET kind = excluded.kind, config_json = excluded.config_json, enforcement = excluded.enforcement,
       active = excluded.active, created_by = excluded.created_by, created_at = excluded.created_at, expires_at = excluded.expires_at,
       removed_at = excluded.removed_at, removed_by = excluded.removed_by, removed_proof_id = excluded.removed_proof_id`,
  ).run(s.boundary_id, s.kind, s.config_json, s.enforcement, s.active, s.created_by, s.created_at, s.expires_at, s.removed_at, s.removed_by, s.removed_proof_id);
}

// ---- Listing -------------------------------------------------------------------------------------------------------

function when(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * One line per boundary for `align boundary list`, `align_mode status` and handoff constraints. Terms are printed
 * only for a person (`forAgent` false); an agent sees how many terms there are, and counts instead of folders and
 * mission ids. Lines are plain text with control characters removed.
 */
export function boundaryLines(rows: readonly BoundaryRow[], forAgent: boolean): string[] {
  const out: string[] = [];
  for (const r of rows ?? []) {
    if (!r || !KINDS.has(r.kind)) continue;
    const c = r.config ?? {};
    const parts: string[] = [];
    if (r.kind === "deny_outbound_terms") {
      const terms = c.terms ?? [];
      if (forAgent) parts.push(`${terms.length} ${terms.length === 1 ? "term" : "terms"}`);
      else parts.push(`terms: ${terms.map((t) => JSON.stringify(oneLine(t, TERM_SHOWN_MAX))).join(", ")}`);
    }
    if (c.channels?.length) parts.push(`channels: ${c.channels.join(", ")}`);
    if (c.surfaces?.length) parts.push(`checks: ${c.surfaces.join(", ")}`);
    if (c.repos?.length) parts.push(forAgent ? `limited to ${c.repos.length} ${c.repos.length === 1 ? "repository" : "repositories"}` : `repositories: ${c.repos.map((p) => oneLine(p, 200)).join(", ")}`);
    if (c.missions?.length) parts.push(forAgent ? `limited to ${c.missions.length} ${c.missions.length === 1 ? "mission" : "missions"}` : `missions: ${c.missions.join(", ")}`);
    if (c.protected_branches?.length) parts.push(`protected branches: ${uniq([...DEFAULT_PROTECTED_BRANCHES, ...c.protected_branches]).map((b) => oneLine(b, 60)).join(", ")}`);
    if (c.rm_allow) parts.push(`rm -rf allowed in: ${c.rm_allow.length ? c.rm_allow.map((n) => oneLine(n, 60)).join(", ") : "nothing"}`);
    if (c.soft_secrets) parts.push(`random-looking strings: ${ENFORCEMENT_LABELS[c.soft_secrets]}`);
    if (r.expires_at !== null) parts.push(`until ${when(r.expires_at)}`);
    if (r.created_by === "agent_mcp" || r.created_by === "agent_cli") parts.push("set by an agent");
    else if (r.created_by === "auto_policy") parts.push("set by Align");
    if (r.active !== 1) parts.push("turned off without a valid approval, still in force");
    const head = `${r.boundary_id}  ${KIND_LABELS[r.kind]} (${r.kind}), ${ENFORCEMENT_LABELS[r.enforcement] ?? "blocks"}`;
    out.push(parts.length ? `${head}; ${parts.join("; ")}` : head);
  }
  return out;
}

// ---- Checking a call -----------------------------------------------------------------------------------------------

/** One unit of text that leaves (or will leave) the machine, with the call a hold of it binds. */
interface TextUnit {
  /** Which em dash surface it is; null for public pushes (code and artifacts, not prose). */
  surface: EmDashSurface | null;
  /** The channel the channels filter compares (a commit message counts as github_push); null skips that filter. */
  filterChannel: OutboundChannel | null;
  /** Read only by the em dash check: prose already scanned for secrets and terms in another unit, or a docs edit. */
  emDashOnly?: boolean;
  /** How deny texts name it, when not the surface's noun. */
  noun?: string;
  /** The call a hold binds: the outbound call, or the shell command for a commit message. */
  call: OutboundCall;
  text: string;
  /** Recipient and subject, read for terms. */
  extra: string;
  /** The text may be longer than what was checked. */
  tooLarge: boolean;
  /**
   * Some of the text could not be read at all (nested wrappers past the reader's limits, a body file, a message that
   * is only a variable): every check holds it.
   */
  unread?: boolean;
  /** Why an unread unit was not read: wrappers past the reader's limits, or a file or variable it does not open. */
  unreadWhy?: "wrapped" | "file" | "reference";
}

/** What a hold says about a unit that could not be checked; `check` is "" (secrets), " for listed terms" or " for em dashes". */
function uncheckedWhat(u: TextUnit, noun: string, check: string): string {
  if (u.unread && u.call.seal?.files.length) return `the ${noun} comes from a file, which can still change after it is checked${check}, so it is held`;
  if (u.unread && u.unreadWhy === "file") return `the ${noun} comes from a file or a variable Align does not read, so it was not checked${check}`;
  if (u.unread && u.unreadWhy === "reference") return `the ${noun} is in a saved draft or message Align does not read, so it was not checked${check}`;
  if (u.unread) return `the ${noun} is too deeply wrapped to check${check} here`;
  return `the ${noun} is too large to check${check} here`;
}

/** Whether a call says some of its outbound text was not read (outbound.ts finish puts `unread` in its args). */
function unreadOf(call: OutboundCall): boolean {
  const a = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
  return Array.isArray(a.unread) && a.unread.length > 0;
}

/**
 * A call's recipient without the folder outbound.ts adds to it (` in <folder>`, ` from <folder>`, the folder as
 * written when it could not be resolved), also when the recipient was clipped inside the folder.
 */
function withoutFolder(call: OutboundCall): string {
  const recipient = typeof call.recipient_or_target === "string" ? call.recipient_or_target : "";
  const a = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
  const folders = [a.cwd, a.cwd_text].filter((f): f is string => typeof f === "string" && f.length > 0).map((f) => maskUser(f));
  let out = recipient;
  for (const f of folders) {
    for (const lead of [" in ", " from "]) {
      const at = out.indexOf(`${lead}${f}`);
      if (at >= 0) {
        out = out.slice(0, at) + out.slice(at + lead.length + f.length);
        continue;
      }
      // Clipped: the recipient ends inside the folder.
      const cut = out.lastIndexOf(lead);
      if (cut >= 0 && out.length - cut - lead.length >= 8 && f.startsWith(out.slice(cut + lead.length))) out = out.slice(0, cut);
    }
  }
  return out;
}

/** A hit plus what the hold needs and what notifications may say. */
interface Found {
  hit: BoundaryHit;
  /** The call a hold binds. */
  call: OutboundCall;
  /** Deny text when this hit blocks. */
  deny: string;
  /** The check that found it (destructive, secrets, local_paths, terms, em_dash, approval, overflow). */
  check: string;
}

/** A shell command as a holdable call, so an `approve` boundary on a command or a commit message can be approved once. */
function commandCall(cmd: string, cwd: string | null, operation: "destructive_command" | "git_commit" | "cli_guard_command", summary: string, texts: string[]): OutboundCall {
  const args = { command: cmd, cwd: cwd ?? null };
  const base = { channel: "other" as const, operation, server: null, tool: "shell", args };
  return {
    class: "draft",
    channel: "other",
    operation,
    source: "shell",
    server: null,
    tool: "shell",
    recipient_or_target: operation === "git_commit" ? "this repository" : "this computer",
    subject_or_summary: oneLine(summary, COMMAND_SUMMARY_MAX) || null,
    texts,
    args,
    payload_sha256: payloadSha256(base),
    confidence: "high",
    force: false,
    remote: null,
    branch: null,
  };
}

/**
 * Shell and git command texts of the call (Codex code-mode items included, as the caller expanded them), at most
 * MAX_COMMANDS of them; `overflow` when the call holds more, which the caller must not let through unchecked.
 */
function commandsOf(items: readonly ToolItem[] | null | undefined): { list: string[]; overflow: boolean } {
  const out: string[] = [];
  const list: readonly ToolItem[] = Array.isArray(items) ? items : [];
  for (const it of list) {
    if ((it?.kind === "shell" || it?.kind === "git") && typeof it.target === "string" && it.target.trim() && !out.includes(it.target)) {
      if (out.length >= MAX_COMMANDS) return { list: out, overflow: true };
      out.push(it.target);
    }
  }
  return { list: out, overflow: false };
}

/** Argument fields of an MCP push or release that hold prose (a commit message, release notes), not pushed files. */
const PUSH_PROSE_KEYS: readonly string[] = ["message", "commit_message", "commitMessage", "body", "notes", "release_notes", "description"];

/**
 * The prose a public push carries besides the pushed files: the commit message of an MCP push_files or
 * create_or_update_file, the notes of a release (MCP or `gh release`), the description of `gh repo create`. The em
 * dash check reads it on the commit surface; the pushed file contents stay unchecked for em dashes.
 */
function pushProse(call: OutboundCall): { texts: string[]; noun: string } | null {
  if (call.class !== "public_push" || call.channel !== "github_push") return null;
  const release = /release/.test(`${call.operation} ${call.tool ?? ""}`);
  let texts: string[] = [];
  if (call.source === "mcp") {
    const a = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
    texts = PUSH_PROSE_KEYS.map((k) => a[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  } else if (call.source === "shell" && call.tool === "gh") {
    texts = (Array.isArray(call.texts) ? call.texts : []).filter((t): t is string => typeof t === "string" && t.length > 0);
  }
  if (!texts.length) return null;
  return { texts, noun: release ? "release note text" : call.operation === "repo_create" ? "repository description" : "commit message" };
}

const DOCS_EXT = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const DOCS_DIR = /(?:^|[\\/])(?:docs|doc|specs|plans|design)[\\/]/i;
/** A documentation file (plans/pr3.md:244): .md .mdx .markdown .txt .rst .adoc, or a docs/ doc/ specs/ plans/ design/ segment. */
function docsPath(p: string): boolean {
  return DOCS_EXT.test(p) || DOCS_DIR.test(p);
}

/** Text fields of single-file edit tools (Claude Code Write/Edit/MultiEdit/NotebookEdit, Gemini, Cursor and others). */
const EDIT_TEXT_KEYS: readonly string[] = ["content", "new_string", "newString", "new_str", "new_source", "code_edit", "file_text", "text", "new_text"];

/** Lines a Codex apply_patch adds, per file named in the patch. */
function patchAdds(patch: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let file: string | null = null;
  for (const line of patch.split(/\r?\n/)) {
    const head = /^\*\*\* (?:Add|Update) File: (.+)$|^\*\*\* Move to: (.+)$/.exec(line);
    if (head) {
      file = (head[1] ?? head[2]).trim();
      if (!out.has(file)) out.set(file, []);
      continue;
    }
    if (/^\*\*\* /.test(line)) {
      if (/^\*\*\* (?:Delete File|End Patch)/.test(line)) file = null;
      continue;
    }
    if (file !== null && line.startsWith("+")) out.get(file)!.push(line.slice(1));
  }
  return out;
}

/** The documentation text a file edit call writes, per docs file. Shell writes (`via: "shell"`) are not read here. */
function docsEdits(input: GuardInput): { file: string; text: string }[] {
  const items: readonly ToolItem[] = Array.isArray(input.items) ? input.items : [];
  const targets = items.filter((it) => it?.kind === "file_edit" && it.via !== "shell" && typeof it.target === "string" && docsPath(it.target)).map((it) => it.target as string);
  if (!targets.length) return [];
  const ti: unknown = input.tool_input;
  const o = ti && typeof ti === "object" && !Array.isArray(ti) ? (ti as Record<string, unknown>) : {};
  // A Codex shell apply_patch passes its command as an argv array (["apply_patch", "*** Begin Patch ..."]).
  const command = Array.isArray(o.command) ? o.command.filter((w): w is string => typeof w === "string").join("\n") : o.command;
  const patch = typeof ti === "string" ? ti : [o.input, o.patch, command].find((v): v is string => typeof v === "string" && /^\*\*\* (?:Add|Update) File: /m.test(v));
  if (typeof patch === "string" && /^\*\*\* (?:Add|Update) File: /m.test(patch)) {
    const out: { file: string; text: string }[] = [];
    for (const [file, lines] of patchAdds(patch)) if (docsPath(file) && lines.length) out.push({ file, text: lines.join("\n") });
    return out;
  }
  const texts: string[] = [];
  for (const k of EDIT_TEXT_KEYS) if (typeof o[k] === "string" && o[k]) texts.push(o[k] as string);
  if (Array.isArray(o.edits)) {
    for (const e of o.edits.slice(0, MAX_CALLS)) {
      if (!e || typeof e !== "object") continue;
      for (const k of EDIT_TEXT_KEYS) if (typeof (e as Record<string, unknown>)[k] === "string") texts.push((e as Record<string, string>)[k]);
    }
  }
  return texts.length ? [{ file: targets[0], text: texts.join("\n\n") }] : [];
}

/** A documentation edit as a holdable call, bound to the file and the exact text written. */
function editCall(input: GuardInput, file: string, text: string): OutboundCall {
  const args = { file, text };
  const tool = typeof input.tool_name === "string" && input.tool_name ? input.tool_name : "edit";
  const base = { channel: "other" as const, operation: "docs_edit", server: null, tool, args };
  return {
    class: "draft", channel: "other", operation: "docs_edit", source: "shell", server: null, tool,
    recipient_or_target: "this computer", subject_or_summary: oneLine(maskUser(file), COMMAND_SUMMARY_MAX) || null,
    texts: [text], args, payload_sha256: payloadSha256(base), confidence: "high", force: false, remote: null, branch: null,
  };
}

/** Tool input fields that label a call or set how long it may run, not what it does (Claude Code's Bash tool). */
const WHOLE_CALL_LABELS: ReadonlySet<string> = new Set(["description", "timeout", "run_in_background"]);

/**
 * The whole tool call as one call, for a call that holds more outbound calls or commands than are checked at once. It
 * stands for the call in the hits and is never held (settle): the person could not be shown everything it sends.
 */
function wholeCall(input: GuardInput): OutboundCall {
  return wholeToolCall(input, "unchecked_call", "more outbound calls or commands than Align checks at once", []);
}

function wholeToolCall(input: GuardInput, operation: string, summary: string, texts: string[]): OutboundCall {
  const tool = typeof input.tool_name === "string" && input.tool_name ? input.tool_name : "unknown";
  // What the call runs, not how the harness labels it: a retry that only rewords the description or changes the
  // timeout is the same call and matches the same hold.
  const given = input.tool_input;
  const what = given && typeof given === "object" && !Array.isArray(given)
    ? Object.fromEntries(Object.entries(given as Record<string, unknown>).filter(([k]) => !WHOLE_CALL_LABELS.has(k)))
    : given ?? null;
  const args = { tool, input: what, cwd: input.cwd ?? null };
  const base = { channel: "other" as const, operation, server: null, tool, args };
  return {
    class: "draft", channel: "other", operation, source: "shell", server: null, tool,
    recipient_or_target: "this tool call", subject_or_summary: summary,
    texts, args, payload_sha256: payloadSha256(base), confidence: "low", force: false, remote: null, branch: null,
  };
}

function textUnits(input: GuardInput, outbound: readonly OutboundCall[], commands: readonly string[], withDocs: boolean): TextUnit[] {
  const units: TextUnit[] = [];
  const list: readonly OutboundCall[] = Array.isArray(outbound) ? outbound : [];
  for (const call of list.slice(0, MAX_CALLS)) {
    if (!call || typeof call !== "object") continue;
    const raw: readonly unknown[] = Array.isArray(call.texts) ? call.texts : [];
    const texts = raw.filter((t): t is string => typeof t === "string" && t.length > 0);
    const total = texts.reduce((n, t) => n + t.length, 0);
    const surface: EmDashSurface | null = call.channel === "github_pr" ? "pr" : call.class === "public_push" ? null : "external_send";
    const filterChannel: OutboundChannel = CHANNELS.has(call.channel) ? call.channel : "other";
    const text = texts.join("\n\n");
    const unread = unreadOf(call);
    units.push({
      surface,
      filterChannel,
      call,
      text,
      // The folder a shell call runs in shows in its recipient but does not leave the machine: terms do not read it.
      extra: [withoutFolder(call), call.subject_or_summary].filter((s): s is string => typeof s === "string" && s.length > 0).join("\n"),
      // The joined text is what the scans read (up to SCAN_MAX_CHARS); separators count too.
      tooLarge: total >= OUTBOUND_TEXT_MAX || text.length > SCAN_MAX_CHARS || unread,
      unread,
      // An MCP send names its content by reference (a draft id, a forwarded message id); a shell call reads a file.
      unreadWhy: unread ? (call.source === "mcp" || call.source === "web" ? "reference" : "file") : undefined,
    });
    const prose = surface === null ? pushProse(call) : null;
    if (prose) {
      const p = prose.texts.join("\n\n");
      // Prose the call's texts already carry was scanned for secrets and terms above; prose read from the arguments
      // alone (an MCP push's commit message) is scanned here by every layer.
      const scanned = prose.texts.every((t) => texts.includes(t));
      units.push({ surface: "commit", filterChannel, call, text: p, extra: "", tooLarge: p.length > SCAN_MAX_CHARS, emDashOnly: scanned, noun: prose.noun });
    }
  }
  for (const cmd of commands) {
    const messages: string[] = [];
    let fromFile = false;
    const nested = nestedCommandsInfo(cmd);
    for (const text of [cmd, ...nested.texts]) {
      const m = commitMessageSources(text);
      if (m.text !== null && !messages.includes(m.text)) messages.push(m.text);
      if (m.unread.length) fromFile = true;
    }
    // A command whose wrappers could not all be read may hide a commit: it counts as too large to check. A message
    // read from a file or a variable (`git commit -F msg.txt`, `-m "$MSG"`) is not read here: it is held the same way.
    if (!messages.length && !nested.truncated && !fromFile) continue;
    const text = messages.join("\n\n");
    const firstLine = text.split("\n").find((l) => l.trim()) ?? "git commit";
    const unread = nested.truncated || fromFile;
    units.push({
      surface: "commit",
      filterChannel: "github_push",
      call: commandCall(cmd, input.cwd, "git_commit", firstLine, [text]),
      text,
      extra: "",
      tooLarge: unread || text.length > SCAN_MAX_CHARS,
      unread,
      unreadWhy: nested.truncated ? "wrapped" : "file",
    });
  }
  if (withDocs) {
    for (const e of docsEdits(input)) {
      units.push({ surface: "docs", filterChannel: null, call: editCall(input, e.file, e.text), text: e.text, extra: "", tooLarge: e.text.length > SCAN_MAX_CHARS, emDashOnly: true });
    }
  }
  return units;
}

/**
 * Whether a row's missions, repos and channels filters let it apply here. `channel` null skips the channels filter.
 * The repos filter matches the session's repository, the hook's folder, and the folder a call runs in (`cd ../other
 * && git push`, `git -C ../other push`), from the call's args.
 */
function applies(row: BoundaryRow, input: GuardInput, session: GuardSession, channel: OutboundChannel | null, os: PlatformAdapter, keyOf: KeyOf, call: OutboundCall | null = null, places: HitPlaces | null = null): boolean {
  const c = row.config;
  if (c.missions?.length && !(session.mission_id && c.missions.includes(session.mission_id))) return false;
  if (c.repos?.length) {
    const a = call && call.args && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
    const callDir = typeof a.cwd === "string" && a.cwd ? a.cwd : null;
    // A call whose folder could not be resolved (`cd "$DIR"`, `cd %NAME%`, a cd that may not have run) may be in any
    // repository: it fails closed. So does a destructive command whose folder or target is not known.
    const unknown = (call !== null && callDir === null && typeof a.cwd_text === "string" && a.cwd_text !== "") || (places?.unknown ?? false);
    const folders = [session.repo_root, input.cwd, callDir, ...(places?.dirs ?? [])];
    // A deletion of a folder above the repository (`rm -rf /synthetic`) deletes the repository too, and so does one
    // above any of its worktrees (by repository key: a lane worktree elsewhere, a symlinked spelling).
    const above = (r: string) => (places?.targets ?? []).some((t) => inside(r, t, os) || inside(t, r, os) || worktreeAbove(r, t, keyOf));
    if (!unknown && !c.repos.some((r) => above(r) || inRepo(r, folders, session, os, keyOf))) return false;
  }
  if (channel !== null && c.channels?.length && !c.channels.includes(channel)) return false;
  return true;
}

/** A folder's repository key (BoundaryEnv.repoKeyOf), memoized per check, null when unknown. */
type KeyOf = (dir: string | null) => string | null;

/** Whether a worktree of repository `r` (by its key) is at or under the deleted folder `t`; true on any fault. */
function worktreeAbove(r: string, t: string, keyOf: KeyOf): boolean {
  const key = keyOf(r);
  if (key === null) return false;
  try {
    return worktreeUnder(key, t) !== null;
  } catch {
    return true;
  }
}

/**
 * Where a destructive hit acts: the folder it ran in (`dirs`) or, for a deletion, the absolute folder it deletes
 * (`targets`, which also matches a repository inside it); `unknown` when that could not be placed.
 */
interface HitPlaces {
  readonly dirs: readonly string[];
  readonly targets: readonly string[];
  readonly unknown: boolean;
}

/** Whether any folder is inside repository `r`: as written, or by repository key (D35) on either side. */
function inRepo(r: string, folders: readonly (string | null)[], session: GuardSession, os: PlatformAdapter, keyOf: KeyOf): boolean {
  if (folders.some((f) => inside(f, r, os))) return true;
  const rKey = keyOf(r);
  const keys = [typeof session.repo_key === "string" && session.repo_key ? session.repo_key : null, ...folders.map((f) => keyOf(f))];
  return keys.some((k) => k !== null && (inside(k, r, os) || (rKey !== null && inside(k, rKey, os))));
}

/** The folder and absolute target of a destructive hit, for the repos filter. */
function hitPlaces(h: DestructiveHit, cwd: string | null, home: string | null, os: PlatformAdapter): HitPlaces {
  if (h.segment === TOO_LONG_SEGMENT) return { dirs: [], targets: [], unknown: true };
  const api = os.pathApi;
  const dir = h.cwd === undefined ? cwd : h.cwd;
  // A deletion acts on its target wherever it runs from; every other rule acts on the repository of its folder.
  if (h.target !== null && (h.rule === "rm_recursive_force" || h.rule === "find_delete_root")) {
    let t: string | null = h.target;
    if (/^~(?=$|[\\/])/.test(t)) t = home ? api.join(home, t.slice(1)) : null;
    const abs = t === null ? null : api.isAbsolute(t) || t.startsWith("/") ? t : dir !== null ? api.resolve(dir, t) : null;
    if (abs === null || /[$`%]/.test(abs)) return { dirs: [], targets: [], unknown: true };
    // A glob deletes what it matches under the folder before it (`rm -rf /synthetic/*` reaches /synthetic/repo).
    const glob = abs.search(/[*?[{]/);
    const base = glob < 0 ? abs : abs.slice(0, Math.max(abs.lastIndexOf("/", glob), abs.lastIndexOf("\\", glob)) + 1);
    return base ? { dirs: [], targets: [base], unknown: false } : { dirs: [], targets: [], unknown: true };
  }
  return dir === null ? { dirs: [], targets: [], unknown: true } : { dirs: [dir], targets: [], unknown: false };
}

const MATCHERS = new Map<string, TermMatcher>();
const MATCHERS_MAX = 256;

function matcherFor(row: BoundaryRow): TermMatcher {
  const terms = row.config.terms ?? [];
  const key = `${row.boundary_id}\0${terms.join("\0")}`;
  let m = MATCHERS.get(key);
  if (!m) {
    if (MATCHERS.size >= MATCHERS_MAX) MATCHERS.clear();
    m = termMatcher(terms);
    MATCHERS.set(key, m);
  }
  return m;
}

function nounOf(u: TextUnit): string {
  return u.noun ?? (u.surface ? SURFACE_NOUNS[u.surface] : "outbound text");
}

/** Records per held call which checks ran and what they found, for checks_json (labels only). */
class Checks {
  private readonly byCall = new Map<string, Map<string, string>>();
  mark(call: OutboundCall, check: string, result: string): void {
    let m = this.byCall.get(call.payload_sha256);
    if (!m) this.byCall.set(call.payload_sha256, (m = new Map()));
    const prev = m.get(check);
    if (prev === undefined || prev === "pass") m.set(check, result);
  }
  of(call: OutboundCall): CheckResult[] {
    return [...(this.byCall.get(call.payload_sha256) ?? new Map<string, string>())].map(([check, result]) => ({ check, result }));
  }
}

const ROLLBACK = Symbol("rollback");

/**
 * Run fn all or none: when it throws, everything it wrote is undone, also inside a caller's transaction (where tx()
 * joins the outer transaction and could not roll back on its own), through a savepoint. False when fn threw
 * ROLLBACK; any other error is rethrown after the undo.
 */
function allOrNone(db: Db, fn: () => void): boolean {
  if (!db.isTransaction) {
    try {
      tx(db, fn);
      return true;
    } catch (err) {
      if (err === ROLLBACK) return false;
      throw err;
    }
  }
  const name = `pb_settle_${randomBytes(6).toString("hex")}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    fn();
    db.exec(`RELEASE ${name}`);
    return true;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    if (err === ROLLBACK) return false;
    throw err;
  }
}

/**
 * Where checkBoundaries reads the platform and the environment (home, user name). Defaults: this process.
 * `repoKeyOf` gives a folder's repository key (D35: the realpath of the git common dir's root, PR 2 gitCommonDirFor),
 * or null when the folder is in no repository or it is not known; the repos filter compares those keys too, so a
 * folder in another worktree of a listed repository (`<repo>.worktrees/<lane>`) or a symlinked spelling of it matches.
 * Without it, folders compare as written.
 */
export interface BoundaryEnv {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly repoKeyOf?: (dir: string) => string | null;
}

/**
 * Check one tool call against the live boundaries, in order: destructive commands, secrets and local paths in
 * outbound text and commit messages, listed terms (in that text plus recipient and subject), em dashes on the
 * configured surfaces, then the approval boundaries (class send for require_approval_external_send, class public_push
 * for require_approval_public_push). A blocking hit stops the later layers. Then: any `block` hit denies with that
 * hit's text; otherwise any `approve` hit makes each call it names take an approval (takeApproval, verified on read,
 * single use) or be held (openPendingAction) and the call is denied with the held-send text; otherwise the call is
 * allowed. `observe` hits never stop anything; they queue one low notification without terms or secret values.
 *
 * `rows` are the live boundaries (liveBoundaries) and `outbound` the calls classifyOutbound recognized, both computed
 * once by the caller. Mission Pass and scope modes are never read. A call with more than MAX_CALLS outbound calls or
 * MAX_COMMANDS commands is not let through on the ones checked: every live row that applies adds an approve hit (an
 * observe row stays observe) bound to the whole tool call. Hold failures deny ("could not hold"); a failing observe
 * notification is ignored, so it can never replace a block or approve decision; other faults throw to the caller,
 * whose fail-closed rule decides. `where` injects the platform and environment (default this process).
 */
export function checkBoundaries(
  db: Db,
  verifier: ProofVerifier,
  input: GuardInput,
  session: GuardSession,
  rows: readonly BoundaryRow[],
  outbound: readonly OutboundCall[],
  now: number,
  where: BoundaryEnv = {},
): BoundaryDecision {
  const at = assertTime(now, "A boundary check");
  const platform: NodeJS.Platform = where?.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = where?.env ?? process.env;
  const os = platformAdapter({ platform, env });
  const calls: readonly OutboundCall[] = Array.isArray(outbound) ? outbound : [];
  const given: readonly BoundaryRow[] = Array.isArray(rows) ? rows : [];
  const live = given.filter((r) => r && KINDS.has(r.kind) && !ended(r, at));
  const allow: BoundaryDecision = { decision: "allow", hits: [], outbound: calls, action_id: null, reason: null };
  if (!live.length) return allow;

  const found: Found[] = [];
  const checks = new Checks();
  const blocked = () => found.some((f) => f.hit.enforcement === "block");
  const add = (row: BoundaryRow, enforcement: Enforcement, call: OutboundCall, check: string, what: string, deny: string, o: { term?: string; result?: string } = {}) => {
    const hit: BoundaryHit = o.term === undefined
      ? { boundary_id: row.boundary_id, kind: row.kind, enforcement, what }
      : { boundary_id: row.boundary_id, kind: row.kind, enforcement, what, matched_term: o.term };
    found.push({ hit, call, deny, check });
    checks.mark(call, check, o.result ?? (enforcement === "approve" ? "needs_approval" : enforcement === "observe" ? "found" : "blocked"));
  };
  const keys = new Map<string, string | null>();
  const keyOf: KeyOf = (dir) => {
    if (!dir || typeof where?.repoKeyOf !== "function") return null;
    if (!keys.has(dir)) {
      // A fault here ends the check: the guard's failure rule decides, as the filter may name this repository.
      const v = where.repoKeyOf(dir);
      keys.set(dir, typeof v === "string" && v ? v : null);
    }
    return keys.get(dir) ?? null;
  };
  const fits = (row: BoundaryRow, channel: OutboundChannel | null, call: OutboundCall | null = null, places: HitPlaces | null = null) => applies(row, input, session, channel, os, keyOf, call, places);
  const { list: commands, overflow: tooManyCommands } = commandsOf(input.items);
  let ctx: PathContext | null = null;
  const pathCtx = () => (ctx ??= pathContext(env, platform));

  // 0. More calls or commands than are checked: nothing past the cap may pass unchecked. A row set to block still
  // blocks (a held call could otherwise be approved past a boundary the person set to refuse); an approval kind's
  // `block` means hold, as in step 5; observe stays observe.
  if (calls.length > MAX_CALLS || tooManyCommands) {
    const whole = wholeCall(input);
    const what = "the call holds more outbound calls or commands than Align checks at once";
    for (const row of live) {
      if (!fits(row, null)) continue;
      const approval = row.kind === "require_approval_external_send" || row.kind === "require_approval_public_push";
      const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : row.enforcement === "block" && !approval ? "block" : "approve";
      add(row, enforcement, whole, "overflow", what, OVERFLOW_DENY, { result: "too_large" });
    }
    if (blocked()) return finish();
  }

  // 1. Destructive commands.
  for (const row of live.filter((r) => r.kind === "deny_destructive_shell")) {
    // The repos filter is applied per hit below: a command acts where it runs or on what it deletes, which may be a
    // listed repository even when the session is elsewhere (`rm -rf /synthetic/protected/src`, `git -C ... reset`).
    if (!commands.length || !fits({ ...row, config: { ...row.config, repos: undefined } }, null)) continue;
    const protectedBranches = uniq([...DEFAULT_PROTECTED_BRANCHES, ...(row.config.protected_branches ?? [])]);
    const rmAllow = row.config.rm_allow ?? DEFAULT_RM_ALLOW;
    for (const cmd of commands) {
      const hits: DestructiveHit[] = destructiveShell(cmd, { cwd: input.cwd, repo_root: session.repo_root, home: pathCtx().home, protectedBranches, rmAllow, branch: session.git_branch, platform });
      if (!hits.length) continue;
      const call = commandCall(cmd, input.cwd, "destructive_command", cmd, []);
      for (const h of hits) {
        if (!fits(row, null, null, hitPlaces(h, input.cwd, pathCtx().home, os))) continue;
        const target = h.target ? ` (${oneLine(maskUser(h.target), TARGET_SHOWN_MAX)})` : "";
        // A command too long or too deeply nested to read in full fails closed; say that, not "deletes files".
        const what = h.segment === TOO_LONG_SEGMENT && h.target === null
          ? "the command is too long or too deeply nested to check for destructive commands"
          : `${DESTRUCTIVE_LABELS[h.rule] ?? "it is a destructive command"}${target}`;
        add(row, row.enforcement, call, "destructive", what,
          `Align blocked this command because ${what}. The person set a boundary against destructive commands; ask them to run it themselves if it is really needed.`);
      }
    }
  }
  if (blocked()) return finish();

  // 1b. CLI guard boundaries (hook bypass, permission escalation, cloud escape, capability escalation).
  const cliRows = live.filter((r) => CLI_BOUNDARY_KIND_SET.has(r.kind));
  if (cliRows.length && commands.length) {
    const cliHitsByCmd = new Map<string, readonly CliGuardHit[]>();
    const cliHitsFor = (cmd: string): readonly CliGuardHit[] => {
      let cached = cliHitsByCmd.get(cmd);
      if (!cached) {
        cached = analyzeCliCommand(cmd, { cwd: input.cwd, repo_root: session.repo_root, home: pathCtx().home, platform });
        cliHitsByCmd.set(cmd, cached);
      }
      return cached;
    };
    for (const row of cliRows) {
      if (!fits({ ...row, config: { ...row.config, repos: undefined } }, null)) continue;
      for (const cmd of commands) {
        const hits = cliHitsFor(cmd).filter((h) => h.kind === row.kind);
        if (!hits.length) continue;
        const call = commandCall(cmd, input.cwd, "cli_guard_command", cmd, []);
        for (const h of hits) {
          const dir = h.cwd ?? input.cwd;
          const places: HitPlaces = dir === null ? { dirs: [], targets: [], unknown: true } : { dirs: [dir], targets: [], unknown: false };
          if (!fits(row, null, null, places)) continue;
          const what = `invoking ${h.cli} with ${oneLine(maskUser(h.detail), TARGET_SHOWN_MAX)}`;
          add(
            row,
            row.enforcement,
            call,
            row.kind,
            what,
            `Align blocked this command because ${what} matches the ${row.kind} boundary. Ask the person to run it themselves if it is really needed.`,
          );
        }
      }
    }
  }
  if (blocked()) return finish();

  const withDocs = live.some((r) => r.kind === "deny_em_dash_external" && (r.config.surfaces ?? []).includes("docs"));
  const units = textUnits(input, calls, commands, withDocs);
  // Each unit is scanned once, whatever number of rows read it; the budget bounds the whole tool call.
  let budget = SCAN_BUDGET;
  const scans = new Map<TextUnit, { scan: SecretScan; paths: string[]; cut: boolean }>();
  const scanOf = (u: TextUnit) => {
    let r = scans.get(u);
    if (!r) {
      const take = Math.min(u.text.length, SCAN_MAX_CHARS, budget);
      budget -= take;
      const text = u.text.slice(0, take);
      r = { scan: scanSecrets(text), paths: text ? findLocalPaths(text, pathCtx()) : [], cut: take < u.text.length };
      scans.set(u, r);
    }
    return r;
  };

  // 2. Secrets and local paths.
  for (const row of live.filter((r) => r.kind === "deny_secrets_and_local_paths")) {
    for (const u of units) {
      if (u.emDashOnly || !fits(row, u.filterChannel, u.call)) continue;
      checks.mark(u.call, "secrets", "pass");
      checks.mark(u.call, "local_paths", "pass");
      const noun = nounOf(u);
      const { scan, paths, cut } = scanOf(u);
      if (u.tooLarge || cut) {
        const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : "approve";
        add(row, enforcement, u.call, "secrets", uncheckedWhat(u, noun, ""), "", { result: "too_large" });
      }
      if (scan.hard > 0) {
        const kind = Object.keys(scan.kinds).find((k) => k !== "email" && k !== "high_entropy") ?? "fallback";
        const label = SECRET_LABELS[kind] ?? `a secret (${kind.replace(/_/g, " ")})`;
        const what = `the ${noun} contains ${label}`;
        add(row, row.enforcement, u.call, "secrets", what, `Align blocked this call because ${what}. Remove it and try again; secrets never go in outbound text.`);
      } else if (scan.soft > 0) {
        const soft = row.config.soft_secrets ?? "observe";
        const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : soft;
        const what = `the ${noun} contains a random-looking string that may be a secret`;
        add(row, enforcement, u.call, "secrets", what, `Align blocked this call because ${what}. Remove it and try again, or ask the person to send it.`);
      }
      if (paths.length) {
        const what = `the ${noun} contains a local file path (${oneLine(paths[0], TARGET_SHOWN_MAX)})`;
        add(row, row.enforcement, u.call, "local_paths", what, `Align blocked this call because ${what}. Remove the path and try again.`);
      }
      if (blocked()) return finish();
    }
  }
  if (blocked()) return finish();

  // 3. Listed terms.
  for (const row of live.filter((r) => r.kind === "deny_outbound_terms")) {
    if (!row.config.terms?.length) continue;
    const matcher = matcherFor(row);
    for (const u of units) {
      if (u.emDashOnly || !fits(row, u.filterChannel, u.call)) continue;
      checks.mark(u.call, "terms", "pass");
      const noun = nounOf(u);
      if (u.tooLarge) {
        const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : "approve";
        add(row, enforcement, u.call, "terms", uncheckedWhat(u, noun, " for listed terms"), "", { result: "too_large" });
      }
      const term = matcher.match(u.text.slice(0, SCAN_MAX_CHARS))[0] ?? matcher.match(u.extra)[0];
      if (term === undefined) continue;
      const shown = oneLine(term, TERM_SHOWN_MAX);
      add(row, row.enforcement, u.call, "terms", `the ${noun} names a term the person keeps out of outbound text`,
        `Align blocked this call because the ${noun} names "${shown}", which the person keeps out of outbound text. Remove it and try again.`, { term });
      if (blocked()) return finish();
    }
  }
  if (blocked()) return finish();

  // 4. Em dashes.
  for (const row of live.filter((r) => r.kind === "deny_em_dash_external")) {
    const surfaces = row.config.surfaces?.length ? row.config.surfaces : SURFACES;
    for (const u of units) {
      if (u.surface === null || !surfaces.includes(u.surface) || !fits(row, u.filterChannel, u.call)) continue;
      checks.mark(u.call, "em_dash", "pass");
      // Text that was not read, or not read in full (past the scan limit), may hold an em dash: it is held.
      if (u.unread || u.tooLarge) {
        const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : "approve";
        add(row, enforcement, u.call, "em_dash", uncheckedWhat(u, nounOf(u), " for em dashes"), "", { result: "too_large" });
      }
      if (countEmDashes(u.text.slice(0, SCAN_BUDGET)) === 0) continue;
      const what = `the ${nounOf(u)} contains an em dash`;
      add(row, row.enforcement, u.call, "em_dash", what, `Align blocked this call because ${what}. Rewrite it without em dashes and try again.`);
      if (blocked()) return finish();
    }
  }
  if (blocked()) return finish();

  // 5. Approval boundaries. `block` on an approval kind means "hold for approval": that is what the kind asks for.
  for (const row of live.filter((r) => r.kind === "require_approval_external_send" || r.kind === "require_approval_public_push")) {
    const cls = row.kind === "require_approval_external_send" ? "send" : "public_push";
    const enforcement: Enforcement = row.enforcement === "observe" ? "observe" : "approve";
    for (const call of calls.slice(0, MAX_CALLS)) {
      if (!call || call.class !== cls || !fits(row, CHANNELS.has(call.channel) ? call.channel : "other", call)) continue;
      const noun = CHANNEL_NOUNS[call.channel] ?? CHANNEL_NOUNS.other;
      const what = cls === "send" ? `this ${noun} needs the person's approval` : `this ${noun} is a public push that needs the person's approval`;
      add(row, enforcement, call, "approval", what, "");
    }
  }
  return finish();

  function finish(): BoundaryDecision {
    const hits = found.map((f) => f.hit);
    try {
      notifyObserved();
    } catch {
      // Best effort: a notice that cannot be queued never replaces the decision (B4.3 would fail open on a throw).
    }
    const block = found.find((f) => f.hit.enforcement === "block");
    if (block) return { decision: "deny", hits, outbound: calls, action_id: null, reason: block.deny, blocked: { call: block.call, label: BLOCK_LABELS[block.check] ?? "blocked" } };
    const approve = found.filter((f) => f.hit.enforcement === "approve");
    if (!approve.length) return { decision: "allow", hits, outbound: calls, action_id: null, reason: null };
    return settle(approve, hits);
  }

  /**
   * Take an approval for every call an `approve` hit names, all or none; hold the ones without one. A call whose
   * payload appears several times in this tool call takes that many approvals (one approval lets one send through).
   * A call with more in it than is checked (step 0) is refused, never held: the person could not be shown it.
   */
  function settle(approve: Found[], hits: BoundaryHit[]): BoundaryDecision {
    const sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : session.session_id;
    const whole = approve.filter((f) => f.call.operation === "unchecked_call" && f.call.recipient_or_target === "this tool call");
    const times = new Map<string, number>();
    for (const c of calls) if (c && typeof c.payload_sha256 === "string") times.set(c.payload_sha256, (times.get(c.payload_sha256) ?? 0) + 1);
    const timesOf = (sha: string) => Math.max(1, times.get(sha) ?? 1);
    const held = new Map<string, { call: OutboundCall; kinds: Set<BoundaryKind> }>();
    for (const f of approve) {
      const call = f.call;
      const entry = held.get(call.payload_sha256) ?? { call, kinds: new Set<BoundaryKind>() };
      entry.kinds.add(f.hit.kind);
      held.set(call.payload_sha256, entry);
    }
    const list = [...held.values()];
    // A send Align cannot show in full is not held and no approval is spent on it: recipients cut to fit, or text, a file
    // or a destination that is only known when the call runs (send-seal.ts). More calls than are checked is refused too.
    const unshown = whole.length ? OVERFLOW_DENY : list.map((h) => holdRefusal(h.call)).find((t) => t !== null);
    if (unshown) return { decision: "deny", hits, outbound: calls, action_id: null, reason: unshown };
    let need = list.filter((h) => findApprovedForRetry(db, { session_id: sessionId, payload_sha256: h.call.payload_sha256 }, at) === null);
    const taken: string[] = [];
    if (!need.length) {
      const failed: typeof list = [];
      const ok = allOrNone(db, () => {
        for (const h of list) {
          for (let n = 0; n < timesOf(h.call.payload_sha256); n++) {
            const id = takeApproval(db, verifier, sessionId, h.call.payload_sha256, input.call_id ?? null, at);
            if (id) taken.push(id);
            else {
              failed.push(h);
              break;
            }
          }
        }
        if (failed.length) throw ROLLBACK;
      });
      if (!ok) taken.length = 0;
      need = failed;
    }
    if (!need.length) {
      const settled = list.map((h) => h.call.payload_sha256);
      return { decision: "allow", hits, outbound: calls, action_id: taken[0] ?? null, reason: null, settled: [...new Set(settled)], taken: [...taken] };
    }
    const ids: string[] = [];
    try {
      for (const h of need) {
        const row = openPendingAction(db, {
          session_id: sessionId,
          harness: input.harness,
          mission_id: session.mission_id,
          call_id: input.call_id ?? null,
          call: h.call,
          checks: checks.of(h.call),
          reason: `Held by a boundary: ${[...h.kinds].join(", ")}${timesOf(h.call.payload_sha256) > 1 ? `. The same send appears ${timesOf(h.call.payload_sha256)} times in this call, and each one needs its own approval` : ""}`,
        }, at, platform);
        ids.push(row.action_id);
      }
    } catch {
      return { decision: "deny", hits, outbound: calls, action_id: ids[0] ?? null, reason: COULD_NOT_HOLD };
    }
    const ops = need.map((h) => h.call.operation);
    const what = ops.some((o) => o === "unchecked_call")
      ? "call"
      : ops.every((o) => o === "docs_edit") ? "edit" : ops.every((o) => o === "destructive_command" || o === "git_commit" || o === "cli_guard_command" || o === "docs_edit") ? "command" : "send";
    return { decision: "deny", hits, outbound: calls, action_id: ids[0], reason: heldSendText(ids, what, platform) };
  }

  /** One low notification for the observe hits of this call. Never names a term or a secret. */
  function notifyObserved(): void {
    const observed = found.filter((f) => f.hit.enforcement === "observe");
    if (!observed.length) return;
    const notes = uniq(observed.map((f) => `${f.hit.what} (${KIND_LABELS[f.hit.kind].toLowerCase()})`));
    const stopped = found.some((f) => f.hit.enforcement !== "observe");
    const key = sha256(uniq(observed.map((f) => `${f.hit.boundary_id}:${f.hit.what}`)).sort().join("\n")).slice(0, 16);
    const sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : session.session_id;
    enqueueNotification(db, {
      dedupe_key: `pb-observe:${sessionId}:${key}`,
      source_type: "attention",
      severity: "low",
      title: "A watching boundary matched an agent's call",
      body: `In session ${oneLine(String(sessionId), 60)}: ${notes.join("; ")}. These boundaries only watch, so they did not stop the call${stopped ? ", but another boundary did" : ""}.`,
      mission_id: session.mission_id,
    }, at);
  }
}
