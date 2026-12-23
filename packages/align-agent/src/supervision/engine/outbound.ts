// Calls that leave the machine. Boundaries (PR 3) hold external sends and public pushes for the person's approval and
// scan their text; this module only recognizes them. Pure: no I/O, no database, nothing run.
//
// This file holds the shared types, the MCP classification table, the shell classifier for one command line, the
// commit message reader, the payload hash, and the two classifiers built on them: classifyOutbound (one tool call as
// the hook sees it) and classifyEvent (one ledger event, the ingest path). shellOutbound reads the command line it is
// given and does not look inside wrappers; the classifiers also read each text nestedCommands (engine/shell-unwrap.ts)
// finds, and count a call found both outside and inside a wrapper once.
import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalJson } from "../v3/canonical.ts";
import { BRACKET_GLOB, braceExpand, bracketKeptAsWritten, cdOperand, cdStep, copyDirStack, type DirStack, newDirStack, scanHeredocs, shellLeadEnd } from "./commands.ts";
import { commandFolder, mcpCall, withCommandFolders, type McpCall, type ToolItem } from "./normalize.ts";
import type { ExecEventInput } from "./ingest.ts";
import type { HookInput } from "../hooks/handler.ts";
import { arithmeticAt, backtickText, caseOp, caseWord, commandSubAt, decodeShellEscapes, dollarQuoteEnd, expansionEnd, expansionStarts, funsubAt, funsubText, GIT_COMMANDS, heredocLine, heredocSubstitutions, heredocUnsure, heredocWord, nestedCommandsInfo, newCaseTrack, WORD_BREAK, tooTangled } from "./shell-unwrap.ts";
import { maskUser, redactSecrets, stripUnsafeText } from "./text-checks.ts";
import { gnuBase } from "./tree-writers.ts";

// ---- Types (B2) ----------------------------------------------------------------------------------------------------

export type OutboundChannel = "email" | "slack" | "chat" | "github_pr" | "github_push" | "gdrive" | "linkedin" | "buffer"
  | "form" | "cloud_vm" | "package_registry" | "deploy" | "calendar" | "issue_tracker" | "other";
export type OutboundClass = "send" | "draft" | "public_push";
export interface OutboundCall {
  readonly class: OutboundClass; readonly channel: OutboundChannel; readonly operation: string;
  readonly source: "mcp" | "shell" | "git" | "web";
  readonly server: string | null; readonly tool: string | null;
  readonly recipient_or_target: string;      // scrubbed, <= 300 chars
  readonly subject_or_summary: string | null; // scrubbed, <= 200 chars
  readonly texts: readonly string[];          // outbound text bodies to scan (bounded by SCAN_MAX_CHARS)
  readonly args: unknown;                     // normalized args, never stored raw
  readonly payload_sha256: string;            // payloadSha256 with VOLATILE_KEYS removed
  readonly confidence: "high" | "low";
  readonly force: boolean; readonly remote: string | null; readonly branch: string | null;
  /**
   * Set (true) when the full recipient or target text was longer than recipient_or_target holds, so part of it is not
   * shown anywhere. Absent otherwise. A call with it set is never held for the person's approval (actions.ts
   * holdRefusal): the person would sign for recipients they cannot see. Added in PR 3 review (additive to B2).
   */
  readonly recipient_cut?: true;
  /**
   * Set (true) when the call sends content and recipients Align cannot read: a saved draft sent by its id (Gmail's
   * send_message with draftId sends the draft as it is, whatever else the call says). Its `args.unread` says so, so the
   * text checks treat it as unread, and it is never held for the person's approval (actions.ts holdRefusal): the
   * approval would bind only the draft id, and the draft can be changed after the person approves. Added in PR 3 review.
   */
  readonly by_reference?: true;
  /**
   * The variables a shell git or gh call runs with that move where it pushes or opens a pull request (GIT_DIR,
   * GIT_COMMON_DIR, GIT_CONFIG*, HOME, XDG_CONFIG_HOME, GH_REPO), as NAME=value: what the line exported before it, then
   * the command's own assignments. remoteReach reads them (D49, F1-18). Not part of args, so not of the payload hash.
   * Absent when there are none. Added in the follow-up review.
   */
  readonly reach_env?: readonly string[];
  /** A push that only tries (`git push --dry-run`): given only when classifyOutbound is asked for such calls. */
  readonly dry?: true;
  /** What sealing found, set by engine/send-seal.ts only on the calls the guard may hold. */
  readonly seal?: SendSeal;
}

/** What an approval of a send covers besides the command itself. */
export interface SendSeal {
  /** Why the call cannot be held for approval, as the text for the agent; null when it can. */
  readonly refusal: string | null;
  /** Where it goes once Git's, gh's or npm's settings are applied; null when the command says it. */
  readonly target: string | null;
  /** What the person approves, one line per part: where it goes, every text, header name and file. */
  readonly screen: string;
  /** The files it sends: the name as written and the size. */
  readonly files: readonly { readonly name: string; readonly bytes: number }[];
}

/** One tool call as the boundaries see it (plans/pr3.md:71-79). */
export interface ToolCallView {
  readonly harness: string;
  readonly flavor: HookInput["flavor"];
  readonly tool_name: string | null;
  readonly tool_input: unknown;
  readonly cwd: string | null;
  /** normalizeTool items including Codex code-mode expansion, exactly the checkItems list of hooks/handler.ts. */
  readonly items: readonly ToolItem[];
}

/** Outbound text is collected up to this many characters per call (the same limit as SCAN_MAX_CHARS in text-checks). */
export const OUTBOUND_TEXT_MAX = 64 * 1024;
const RECIPIENT_MAX = 300;
const SUBJECT_MAX = 200;

// ---- MCP classification table (map redact_outbound 3.2) -------------------------------------------------------------

/**
 * One row per server family. Names are matched in the snake_case form normalizeToolName gives (camelCase split, `-`,
 * `.`, `/` and spaces turned into `_`, lower case), so `sendMessage`, `send-message` and `send.message` read as
 * `send_message`. `family` is tested on the server name with an "_<8 hex>" account suffix removed (and, when no
 * family matches the server, on the tool name: a hub server's `send_gmail_message`). `send` and `draft` are tested on
 * the tool name (verb first, anchored; a dotted name's last part is tried too); when both match, draft wins.
 * outboundRowFor applies these rules: the first row whose family and verb both match. The last row matches any server
 * and only the plain send verbs: its calls are low confidence. A send match on a `github_push` row, or on a tool whose
 * verb is merge, is class public_push.
 * `textFields` names the argument fields whose text leaves the machine; `targetFields` names the recipient or target.
 * Tools matching READ_VERBS are never outbound. Arguments decide two cases the names cannot: Buffer `create_post` with
 * `saveToDraft: true` is a draft, and browser rows count only explicit submit signals (`submit: true`, script text
 * calling `.submit(` or `requestSubmit(`).
 */
type OutboundRow = { family: RegExp; send: RegExp; draft: RegExp | null; channel: OutboundChannel; textFields: RegExp; targetFields: RegExp };
export const OUTBOUND_TABLE: readonly Readonly<{ family: RegExp; send: RegExp; draft: RegExp | null; channel: OutboundChannel; textFields: RegExp; targetFields: RegExp }>[] = Object.freeze(([
  {
    family: /(?:^|[_-])(?:g?mail|outlook|email|e_mail|microsoft_?365|ms_?365|m365|office_?365|google_?workspace|workspace_mcp|sendgrid|resend|mailgun|postmark|mailchimp|mandrill|ses|smtp)(?:[_-]|$)/,
    send: /^(?:send|reply|forward)(?:_|$)/,
    draft: /^(?:create|update|save)_draft$/,
    channel: "email",
    textFields: /^(?:subject|body|html_?body|text|content|message)$/i,
    targetFields: /^(?:to|cc|bcc|recipients?|reply_?to_?message_?id|draft_?id)$/i,
  },
  {
    family: /slack/,
    send: /^(?:slack_)?(?:send|schedule|post|reply|create_canvas|update_canvas)(?:_|$)/,
    draft: /^(?:slack_)?send_message_draft$/,
    channel: "slack",
    textFields: /^(?:text|message|content|blocks|markdown|title)$/i,
    targetFields: /^(?:channel_?id|channel|user_?id|thread_?ts)$/i,
  },
  {
    family: /(?:^|[_-])(?:teams|discord|telegram|google_chat|gchat|chat|whatsapp|signal|twilio|sms|messagebird|vonage|plivo|sinch)(?:[_-]|$)/,
    send: /^(?:send|post|reply|create_message|create_post|edit_message)(?:_|$)/,
    draft: null,
    channel: "chat",
    textFields: /^(?:text|message|content|body)$/i,
    targetFields: /^(?:chat_?id|channel_?id|channel|thread_?id|user_?id)$/i,
  },
  {
    family: /buffer/,
    send: /^(?:create|edit|update)_post$/,
    draft: /^(?:create_idea|create_draft)$/,
    channel: "buffer",
    textFields: /^(?:text|content|title)$/i,
    targetFields: /^(?:channel_?ids?|profile_?ids?)$/i,
  },
  {
    family: /linkedin/,
    send: /^(?:create_|send_|publish_|share_)?(?:post|share|publish|send|message|comment)(?:_|$)/,
    draft: /^(?:create_|save_)?draft(?:_|$)/,
    channel: "linkedin",
    textFields: /^(?:text|content|commentary|body|message|title)$/i,
    targetFields: /^(?:author|recipients?|urn|visibility)$/i,
  },
  {
    family: /(?:^|[_-])(?:google_)?(?:drive|docs|sheets|slides)(?:[_-]|$)/,
    send: /^(?:share|create|update|copy|append|batch_update|insert)(?:_|$)/,
    draft: null,
    channel: "gdrive",
    textFields: /^(?:content|text|title|values|requests|body)$/i,
    targetFields: /^(?:email_?address|file_?id|document_?id|spreadsheet_?id|presentation_?id)$/i,
  },
  {
    family: /github/,
    send: /^(?:push_files|create_or_update_file|delete_file|create_branch|create_repository|fork_repository|create_release)$/,
    draft: null,
    channel: "github_push",
    textFields: /^(?:content|message|files|body|title)$/i,
    targetFields: /^(?:owner|repo|branch|path)$/i,
  },
  {
    family: /github/,
    send: /^(?:create|merge|update|add|submit|request)_(?:pull_request|issue|comment|pull_request_review|review|issue_comment)(?:_|$)|^add_issue_comment$/,
    draft: null,
    channel: "github_pr",
    textFields: /^(?:title|body|content|message|comment)$/i,
    targetFields: /^(?:owner|repo|pull_?number|issue_?number|base|head)$/i,
  },
  {
    family: /(?:chrome|browser|playwright|puppeteer|devtools)/,
    send: /^(?:browser_)?(?:submit|form_submit)(?:_|$)/,
    draft: /^(?:browser_)?(?:form_input|fill|fill_form)$/,
    channel: "form",
    textFields: /^(?:value|text|values|fields)$/i,
    targetFields: /^(?:url|page_?url)$/i,
  },
  {
    family: /calendar/,
    send: /^(?:create|update|respond_to|delete|quick_add)_event(?:s)?$/,
    draft: null,
    channel: "calendar",
    textFields: /^(?:summary|description|title|location)$/i,
    targetFields: /^(?:attendees|calendar_?id)$/i,
  },
  {
    family: /(?:linear|asana|attio|airtable|jira|atlassian|notion|clickup|trello|monday)/,
    send: /^(?:save|create|update|add|reply|post|comment)(?:_|$)/,
    draft: null,
    channel: "issue_tracker",
    textFields: /^(?:body|description|title|text|content|comment)$/i,
    targetFields: /^(?:team|project|issue_?id|id|parent_?id)$/i,
  },
  {
    family: /(?:^|[_-])(?:fly|gcloud|google_cloud|gcp|aws|azure|cloud)(?:[_-]|$)/,
    send: /^(?:create|deploy|launch|run|start)(?:_|$)/,
    draft: null,
    channel: "cloud_vm",
    textFields: /^$/,
    targetFields: /^(?:app_?name|app|name|machine_?id|region)$/i,
  },
  {
    // Any other server: only the plain send verbs, low confidence (outboundRowFor reports it as the fallback).
    family: /(?:)/,
    send: /^(?:send|post|publish|share|reply|forward)(?:_|$)/,
    draft: null,
    channel: "other",
    textFields: /^(?:subject|body|text|content|message|title|description|comment)$/i,
    targetFields: /^(?:to|cc|bcc|recipients?|channel_?id|channel|chat_?id|user_?id|url)$/i,
  },
] satisfies OutboundRow[]).map((row) => Object.freeze(row)));

/**
 * A server or tool name in the form the table's patterns are written for: camelCase split, `-`, `.`, `/` and spaces
 * turned into `_`, runs of `_` folded, lower case. `sendMessage`, `send-message` and `Send.Message` all give
 * `send_message`.
 */
export function normalizeToolName(name: string): string {
  if (typeof name !== "string") return "";
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[\s./-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

/**
 * The table row for an MCP tool, or null: names normalized (normalizeToolName, the "_<8 hex>" account suffix
 * dropped), READ_VERBS never outbound, then the first row whose family matches the server (or, for every row but the
 * last, the tool name) and whose send or draft pattern matches the tool name, its last dotted or slashed part, or the
 * words after the family name in the tool name (`gmail_send_message`). `draft` says the draft pattern matched (draft wins); `fallback` says only the last, any-server row did.
 */
export function outboundRowFor(server: string, tool: string): { row: (typeof OUTBOUND_TABLE)[number]; draft: boolean; fallback: boolean } | null {
  const srv = normalizeToolName(server ?? "").replace(/_[0-9a-f]{8}$/, "");
  const full = normalizeToolName(tool ?? "");
  if (!full) return null;
  const parts = String(tool ?? "").split(/[./]/).filter(Boolean);
  const verbs = [...new Set([full, normalizeToolName(parts[parts.length - 1] ?? "")])].filter(Boolean);
  if (verbs.some((v) => READ_VERBS.test(v))) return null;
  const last = OUTBOUND_TABLE.length - 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < OUTBOUND_TABLE.length; i++) {
      const row = OUTBOUND_TABLE[i];
      if (i === last && pass === 0) continue;
      if (i !== last && !(pass === 0 ? row.family.test(srv) : row.family.test(full))) continue;
      // A tool named after its service (`gmail_send_message`, `notion-create-pages`): the words after the family name
      // are the verb too. Families that end at a separator consume it; the others (`linear`, `github`) leave it.
      const named = i === last ? null : row.family.exec(full);
      const tries = named ? [...verbs, full.slice(named.index + named[0].length).replace(/^_+/, "")].filter(Boolean) : verbs;
      if (tries.some((v) => READ_VERBS.test(v))) continue;
      const draft = row.draft !== null && tries.some((v) => row.draft!.test(v));
      if (draft || tries.some((v) => row.send.test(v))) return { row, draft, fallback: i === last };
    }
  }
  return null;
}

/** Tool verbs that only read. A tool whose name starts with one is never outbound. */
export const READ_VERBS = /^(?:get|list|search|read|fetch|download|find|query|describe|whoami)(?:_|$)/;

// ---- Payload hash --------------------------------------------------------------------------------------------------

/**
 * Argument keys left out of the payload hash, because a harness or tool regenerates them on a retry of the same call.
 * "*" applies to every call; another key applies when the lower-cased server name contains it. An approval binds the
 * hash, so the approved call must be made again with the same arguments apart from these.
 */
export const VOLATILE_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "*": Object.freeze(["request_id", "requestId", "idempotency_key", "idempotencyKey", "client_request_id", "clientRequestId", "nonce"]),
  chrome: Object.freeze(["action_summary"]),
  browser: Object.freeze(["action_summary"]),
  playwright: Object.freeze(["action_summary"]),
});

function volatileFor(server: string | null): Set<string> {
  const keys = new Set<string>(VOLATILE_KEYS["*"]);
  const s = (server ?? "").toLowerCase();
  for (const [family, list] of Object.entries(VOLATILE_KEYS)) if (family !== "*" && s.includes(family)) for (const k of list) keys.add(k);
  return keys;
}

/**
 * Sorted-key JSON of any value without recursion, so nesting of any depth is written in full (a recursive writer
 * would stop at the stack limit). Values JSON has no form for are written as stableStringify writes them.
 */
function flatJson(root: unknown): string {
  const out: string[] = [];
  const work: ({ lit: string } | { val: unknown })[] = [{ val: root }];
  while (work.length) {
    const item = work.pop()!;
    if ("lit" in item) {
      out.push(item.lit);
      continue;
    }
    const v = item.val;
    if (Array.isArray(v)) {
      work.push({ lit: "]" });
      for (let i = v.length - 1; i >= 0; i--) {
        work.push({ val: v[i] });
        if (i > 0) work.push({ lit: "," });
      }
      work.push({ lit: "[" });
    } else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined && typeof o[k] !== "function" && typeof o[k] !== "symbol").sort();
      work.push({ lit: "}" });
      for (let i = keys.length - 1; i >= 0; i--) {
        work.push({ val: o[keys[i]] });
        work.push({ lit: `${i > 0 ? "," : ""}${JSON.stringify(keys[i])}:` });
      }
      work.push({ lit: "{" });
    } else out.push(stableStringify(v, 0));
  }
  return out.join("");
}

/** Nesting deeper than this is hashed as a whole (flatJson) in place of being walked. */
const HASH_DEPTH = 64;
/** A value nested past HASH_DEPTH: the sha256 of all of it, so two different deep values never hash the same. */
const deepMark = (v: unknown): string => `[deep:${createHash("sha256").update(flatJson(v)).digest("hex")}]`;

function withoutKeys(v: unknown, keys: ReadonlySet<string>, depth: number): unknown {
  if (depth > HASH_DEPTH) return deepMark(v);
  if (Array.isArray(v)) return v.map((x) => withoutKeys(x, keys, depth + 1));
  if (v && typeof v === "object") {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!keys.has(k)) out[k] = withoutKeys(x, keys, depth + 1);
    return out;
  }
  return v;
}

/** Sorted-key JSON for values canonicalJson refuses (floats, undefined, non-plain objects). Deterministic. */
function stableStringify(v: unknown, depth = 0): string {
  if (depth > HASH_DEPTH && v !== null && typeof v === "object") return JSON.stringify(deepMark(v));
  if (v === null || v === undefined || typeof v === "function" || typeof v === "symbol") return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : JSON.stringify(String(v));
  if (typeof v === "bigint") return JSON.stringify(`${v.toString()}n`);
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => stableStringify(x, depth + 1)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined && typeof o[k] !== "function" && typeof o[k] !== "symbol").sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k], depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(String(v));
}

/**
 * sha256 hex of canonicalJson({ channel, operation, server, tool, args }) with VOLATILE_KEYS removed from args at
 * every depth. Falls back to a sorted-key stringify when canonicalJson throws (floats in args), so hashing never
 * throws. Independent of key order.
 */
export function payloadSha256(call: Pick<OutboundCall, "channel" | "operation" | "server" | "tool" | "args">): string {
  const value = { channel: call.channel, operation: call.operation, server: call.server ?? null, tool: call.tool ?? null, args: withoutKeys(call.args ?? null, volatileFor(call.server), 0) };
  let text: string;
  try {
    text = canonicalJson(value);
  } catch {
    text = stableStringify(value);
  }
  return createHash("sha256").update(text).digest("hex");
}

// ---- Reading a shell command line ----------------------------------------------------------------------------------

/** One simple command: its words with quotes removed and substitutions read, its stdin text, and what pipes into it. */
interface Cmd {
  words: string[];
  stdin: string | null;
  /** The file a `<` (or `0<`) redirect reads stdin from, as written; its text is not read here. */
  stdinFile: string | null;
  pipeIn: Cmd | null;
  /**
   * The subshells the command runs in, outermost first (`(...)`, `$(...)`, backticks, `<(...)`), joined by "/"; "" at
   * the top. A `cd` inside one does not move the commands after it.
   */
  scope: string;
  /** The operator before the command (`&&`, `||`, `;`, `|`, `&`, a newline as `;`), "" at the start. */
  before: string;
  /** The operator after the command, "" at the end. */
  after: string;
  /** Its words that hold a variable or a substitution the shell fills in when it runs. */
  live: string[];
}

/** A command line that could not be read to its end: the reader failed, so what it found may be incomplete. */
interface ParseFault {
  fault: boolean;
}

const MAX_NEST = 8;
/** What follows a `$` the shell reads as a variable. */
const SHELL_NAME = /[A-Za-z_0-9@*#?!$({-]/;

/** A heredoc lex has seen the opener of and not read the body of yet. */
interface LexHeredoc {
  delim: string;
  strip: boolean;
  target: Cmd;
  /** The delimiter is unquoted, so bash runs the substitutions in the body (heredocSubstitutions). */
  expands: boolean;
  at: number;
}

/**
 * Every simple command in a command line, those inside `$(...)` and backticks included. Never throws. `literal` reads
 * it the Windows way: a backslash is a path separator, not an escape, and a backtick at the end of a line continues it
 * (PowerShell).
 */
function parseShell(text: string, literal = false, fault: ParseFault | null = null): Cmd[] {
  const all: Cmd[] = [];
  try {
    lex(text, 0, false, all, 0, literal);
  } catch {
    // What was read so far is kept, and the caller is told the rest was not read (it fails closed on that).
    if (fault) fault.fault = true;
  }
  return all;
}

/** One simple command of a command line with where it runs, for readers that follow `cd` (guard-text alignModeRequests). */
export interface ShellStep {
  /** Its words, quotes removed, redirect targets dropped, a literal `$(echo ...)` read as its text. */
  readonly words: readonly string[];
  /** The subshells it runs in, outermost first, joined by "/"; "" at the top (Cmd.scope). */
  readonly scope: string;
  /** The operator before it (`&&`, `||`, `;`, `|`, `&`; a newline reads as `;`), "" first in its list or subshell. */
  readonly before: string;
  /** The operator after it, "" at the end. */
  readonly after: string;
  /** Whether a pipe feeds it (it runs in a pipeline). */
  readonly piped: boolean;
  /** Whether a heredoc, here-string or `<` redirect gives it stdin (text a shell it starts may run). */
  readonly stdin: boolean;
}

/** The simple commands of a command line in order, the way the outbound reader sees them. Never throws. */
export function shellSteps(text: string): ShellStep[] {
  if (typeof text !== "string" || !text) return [];
  return parseShell(text).map((c) => ({
    words: c.words, scope: c.scope, before: c.before, after: c.after, piped: c.pipeIn !== null, stdin: c.stdin !== null || c.stdinFile !== null,
  }));
}

/**
 * Read commands from `start`. Nested (inside `$(`), stop at the unmatched `)` and return its index. Quotes group
 * words, `$'...'` is decoded, comments are skipped, redirection targets are dropped, a heredoc or here-string becomes
 * the command's stdin, and a substitution whose command is a lone `cat`, `echo` or `printf` of literal text is
 * replaced by that text (as in `git commit -m "$(cat <<'EOF' ... EOF)"`).
 */
function lex(text: string, start: number, nested: boolean, all: Cmd[], depth: number, literal = false, scope = ""): { end: number; made: Cmd[]; left: LexHeredoc[] } {
  const made: Cmd[] = [];
  // Heredocs opened in this text whose bodies are not read yet.
  const pending: LexHeredoc[] = [];
  // Heredocs opened in a `$(...)` or `<(...)` of this text that closed before its line break: bash 5.2 and later read
  // their bodies at this text's next line break, before the ones opened here (scanHeredocs `moved`, R3-15).
  const moved: LexHeredoc[] = [];
  // Subshells opened with "(" in this text and not closed yet.
  const groups: string[] = [];
  // Arithmetic opened in this text (`$((`, `((`, `for ((`): the open-group count before each. A `<<` inside is a shift.
  const ariths: number[] = [];
  const inArith = (): boolean => ariths.length > 0 && groups.length > ariths[ariths.length - 1];
  const here = () => [scope, ...groups].filter(Boolean).join("/");
  const blank = (before: string, pipeIn: Cmd | null): Cmd => ({ words: [], stdin: null, stdinFile: null, pipeIn, scope: here(), before, after: "", live: [] });
  let cmd: Cmd = blank("", null);
  let word = "";
  let started = false;
  let redirect: "none" | "target" | "input" | "herestring" = "none";
  let wordLive = false;
  // The case statements open in this text (caseWord, caseOp): a pattern's `)` closes no substitution (R3-17).
  const track = newCaseTrack();

  const endWord = (): void => {
    if (started || word) {
      if (redirect === "target") redirect = "none";
      else if (redirect === "input") {
        // The last redirect wins: a file named after a heredoc replaces it.
        cmd.stdinFile = word;
        cmd.stdin = null;
        redirect = "none";
      } else if (redirect === "herestring") {
        cmd.stdin = word;
        cmd.stdinFile = null;
        redirect = "none";
      } else {
        cmd.words.push(word);
        if (wordLive) cmd.live.push(word);
      }
    }
    word = "";
    wordLive = false;
    started = false;
  };
  const endCmd = (pipe: boolean, op = ""): void => {
    endWord();
    const had = cmd.words.length > 0 || cmd.stdin !== null || cmd.stdinFile !== null;
    cmd.after = op;
    cmd.scope = here();
    if (had) {
      all.push(cmd);
      made.push(cmd);
    }
    cmd = blank(had ? op : cmd.before || op, pipe && had ? cmd : null);
    redirect = "none";
  };
  const readBodies = (from: number): number => {
    let i = from;
    const due = [...moved.splice(0), ...pending.splice(0)];
    while (due.length) {
      const h = due.shift()!;
      const lines: string[] = [];
      let resume = -1;
      while (i < text.length) {
        const lineStart = i;
        // A body bash expands joins a line that ends in a backslash-newline with the next (heredocLine, R2-7).
        const read = heredocLine(text, i, h.expands && !literal);
        i = Math.min(read.next, text.length);
        const line = h.strip ? read.line.replace(/^\t+/, "") : read.line;
        // Only a line that is exactly the delimiter ends the body, as in bash: a line with trailing blanks (`EOF `) is
        // body text, and a carriage return ends a line only when the delimiter holds one too (`<<EOF\r`, CRLF text;
        // R3-14).
        if (line === h.delim) break;
        // In a `$(...)` bash ends the body at a line `EOF)` (`EOF)" && cmd`) and reads what follows as shell text: the
        // `)` closes the substitution and the commands after it run (expansionEnd, readShell, R3-27). shellOutbound
        // also reads each line on its own for such a text (scanHeredocs marks it open).
        if (nested && line.startsWith(h.delim) && line.includes(")", h.delim.length) && read.next === lineStart + read.line.length + 1) {
          resume = lineStart + (read.line.length - line.length) + h.delim.length;
          break;
        }
        lines.push(line);
      }
      // Redirects apply in order: a `<` file named after the heredoc (it is cleared when the heredoc is seen) wins.
      if (h.target.stdinFile === null) {
        h.target.stdin = lines.join("\n");
        if (h.expands && !literal && /[$`]/.test(h.target.stdin)) h.target.live.push(h.target.stdin);
        h.target.stdinFile = null;
      }
      // An unquoted delimiter: bash runs the body's substitutions, whatever quotes it holds (`don't`, then `$(cmd)`).
      if (h.expands && !literal && depth < MAX_NEST) {
        for (const inner of heredocSubstitutions(lines.join("\n"))) lex(inner, 0, false, all, depth + 1, literal, `${here()}/h${h.at}`.replace(/^\//, ""));
      }
      if (resume >= 0) {
        // The rest of the line is shell text of this substitution; heredocs still due wait for its next line break.
        moved.unshift(...due.splice(0));
        return resume;
      }
    }
    return i;
  };
  /**
   * A `${...}` or `$[...]` starting at `at`: the substitutions inside it are read (they run). A funsub (`${ cmd; }`,
   * bash 5.3) runs its own text as a command line, read as a text of its own (R3-8). Returns the index of its `}` or `]`.
   */
  const param = (at: number): number => {
    const end = Math.min(expansionEnd(text, at), text.length);
    const funsub = (k: number, close: number): void => {
      if (depth < MAX_NEST) lex(funsubText(text, k, close), 0, false, all, depth + 1, literal, `${here()}/f${k}`.replace(/^\//, ""));
    };
    if (funsubAt(text, at)) funsub(at, end);
    else {
      for (const k of expansionStarts(text, at + 2, end)) {
        if (text[k] === "`") backtick(k);
        else if (funsubAt(text, k)) funsub(k, Math.min(expansionEnd(text, k), text.length));
        else substitution(k + 2);
      }
    }
    return end;
  };
  /** Note that the word takes a substitution's output, unless that output is known here. */
  const noteLive = (from: Cmd[]): void => {
    if (from.length !== 1 || from[0].live.length || staticOutput(from[0]) === null) wordLive = true;
  };
  /** A command substitution starting after "$(": its value and the index of its ")". */
  const substitution = (from: number): { value: string; end: number } => {
    if (depth >= MAX_NEST) {
      const close = text.indexOf(")", from);
      const end = close < 0 ? text.length : close;
      wordLive = true;
      return { value: text.slice(from - 2, end + 1), end };
    }
    const r = lex(text, from, true, all, depth + 1, literal, `${here()}/$${from}`.replace(/^\//, ""));
    moved.push(...r.left);
    noteLive(r.made);
    return { value: substitutionValue(r.made, text.slice(from - 2, r.end + 1)), end: r.end };
  };
  /**
   * A backtick substitution starting at "`": its value and the index of the closing backtick (the next one that is not
   * escaped). Its text is read after bash's backtick unescaping (backtickText): a backslash goes only before a
   * backslash, a backtick or a `$` (and a double quote when the backticks are inside double quotes), so `` `echo \"` ``
   * runs `echo \"` and opens no string over the rest (R3-18).
   */
  const backtick = (at: number, dquoted = false): { value: string; end: number } => {
    let j = at + 1;
    for (; j < text.length && text[j] !== "`"; j++) if (text[j] === "\\") j++;
    j = Math.min(j, text.length);
    const inner = backtickText(text.slice(at + 1, j), dquoted);
    const made2: Cmd[] = depth < MAX_NEST ? lex(inner, 0, false, all, depth + 1, literal, `${here()}/b${at}`.replace(/^\//, "")).made : [];
    noteLive(made2);
    return { value: substitutionValue(made2, text.slice(at, j + 1)), end: j };
  };

  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    // A word starts: follow case statements (R3-17).
    if (!literal && !started && !word && c !== "#" && !WORD_BREAK.has(c) && (i === start || WORD_BREAK.has(text[i - 1]))) caseWord(text, i, track);
    if (c === "'") {
      let from = i + 1;
      for (;;) {
        const end = text.indexOf("'", from);
        const stop = end < 0 ? text.length : end;
        word += text.slice(from, stop);
        i = stop;
        // PowerShell: '' inside single quotes is one quote.
        if (literal && end >= 0 && text[end + 1] === "'") {
          word += "'";
          from = end + 2;
          continue;
        }
        break;
      }
      started = true;
      continue;
    }
    if (c === "$" && text[i + 1] === "'" && !literal) {
      const j = dollarQuoteEnd(text, i + 2);
      word += decodeShellEscapes(text.slice(i + 2, j), "dollar");
      started = true;
      i = j;
      continue;
    }
    // $"...": a locale-translated string, read as the double-quoted text it holds (`$"git" push` runs git).
    if (c === "$" && text[i + 1] === '"' && !literal) {
      started = true;
      continue;
    }
    if (c === '"') {
      started = true;
      let j = i + 1;
      for (; j < text.length; j++) {
        const d = text[j];
        if (d === '"') {
          // PowerShell: "" inside double quotes is one quote.
          if (literal && text[j + 1] === '"') {
            word += '"';
            j++;
            continue;
          }
          break;
        }
        if (d === "`" && literal) {
          // PowerShell escapes in a double-quoted string: `n, `t, `u{2014}, and a backtick before any other
          // character gives that character.
          const e = psEscape(text, j);
          word += e.value;
          j = e.end;
          continue;
        }
        if (d === "\\" && !literal && j + 1 < text.length) {
          const n = text[j + 1];
          if (n === "\n") j++;
          else if ("$`\"\\".includes(n)) {
            word += n;
            j++;
          } else word += d;
        } else if (d === "$" && (text[j + 1] === "{" || text[j + 1] === "[") && !literal) {
          // `"${x:-"it's"}"`: a `${...}` has quotes of its own; `$[...]` is arithmetic, where `<<` is a shift (R3-16).
          const end = param(j);
          word += text.slice(j, end + 1);
          wordLive = true;
          j = end;
        } else if (commandSubAt(text, j)) {
          const s = substitution(j + 2);
          word += s.value;
          j = s.end;
        } else if (d === "`") {
          const s = backtick(j, true);
          word += s.value;
          j = s.end;
        } else {
          if (d === "$" && SHELL_NAME.test(text[j + 1] ?? "")) wordLive = true;
          word += d;
        }
      }
      i = j;
      continue;
    }
    if (c === "`" && literal) {
      // PowerShell: a backtick escapes the next character; at the end of a line it continues the line.
      if (text[i + 1] === "\n") i++;
      else if (text[i + 1] === "\r" && text[i + 2] === "\n") i += 2;
      else if (i + 1 < text.length) {
        word += text[++i];
        started = true;
      }
      continue;
    }
    if (c === "`") {
      const s = backtick(i);
      word += s.value;
      started = true;
      i = s.end;
      continue;
    }
    if (c === "$" && (text[i + 1] === "{" || text[i + 1] === "[") && !literal) {
      // `${...}` and `$[...]` are one word; a `<<` inside is no heredoc (`${a[1<<2]}`, `$[1<<2]`, R3-16), and their
      // substitutions run.
      const end = param(i);
      word += text.slice(i, end + 1);
      wordLive = true;
      started = true;
      i = end;
      continue;
    }
    if (commandSubAt(text, i)) {
      const s = substitution(i + 2);
      word += s.value;
      started = true;
      i = s.end;
      continue;
    }
    if (c === "\\" && !literal) {
      if (text[i + 1] === "\n") i++;
      else if (i + 1 < text.length) {
        word += text[++i];
        started = true;
      }
      continue;
    }
    // A `#` that starts a word begins a comment. After a carriage return it does not: bash reads `true\r#` as one word.
    if (c === "#" && !word && !started && text[i - 1] !== "\r") {
      const nl = text.indexOf("\n", i);
      i = (nl < 0 ? text.length : nl) - 1;
      continue;
    }
    // Case syntax (caseOp): a pattern's `)` and `;;`, `;&` or `;;&` end a command and close nothing; the `(` that may
    // open a pattern and a `|` between patterns separate words (R3-17).
    if (!literal && !inArith() && (c === ";" || (c === "&" && text[i + 1] !== ">") || c === "|" || c === "(" || c === ")" || c === "\n")) {
      const skip = caseOp(text, i, track);
      if (skip) {
        if (c === "(" || c === "|") endWord();
        else endCmd(false, ";");
        i += skip - 1;
        continue;
      }
    }
    if (c === ")" && nested && !groups.length) {
      endCmd(false);
      return { end: i, made, left: [...moved, ...pending] };
    }
    if ((c === "<" || c === ">") && text[i + 1] === "(" && !word && depth < MAX_NEST) {
      const r = lex(text, i + 2, true, all, depth + 1, literal, `${here()}/p${i}`.replace(/^\//, ""));
      moved.push(...r.left);
      // `<(printf body)` names a file that holds that output: a reader of that file reads it (`--body-file <(...)`).
      if (c === "<") {
        const out = r.made.length === 1 ? staticOutput(r.made[0]) : null;
        word += out === null ? text.slice(i, r.end + 1) : `${PROCESS_FILE}${out}`;
        started = true;
      }
      i = r.end;
      continue;
    }
    // `&>` and `&>>` are a redirection wherever they stand: bash and zsh read `git&>/dev/null push` as `git push
    // &>/dev/null`, so the word before ends there and is never a descriptor (F1-6).
    if (c === "<" || c === ">" || (c === "&" && text[i + 1] === ">")) {
      const fd = c !== "&" && /^\d+$/.test(word) && !started;
      const fdNum = fd ? word : null;
      if (word && !fd) endWord();
      else {
        word = "";
        started = false;
      }
      if (c === "<" && text[i + 1] === "<" && text[i + 2] === "<") {
        redirect = "herestring";
        i += 2;
        continue;
      }
      if (c === "<" && text[i + 1] === "<" && !inArith()) {
        // The delimiter word as bash reads it (heredocWord: `<<$'EOF'` is EOF, a form feed is part of the word). One
        // Align cannot read is no heredoc: the lines after it are read as commands (fail closed). The word is kept as
        // bash keeps it, a carriage return included (R3-14).
        const w = heredocWord(text, i + 2);
        if (w && !w.unsure) {
          pending.push({ delim: w.delim, strip: w.dash, target: cmd, expands: !w.quoted, at: i });
          cmd.stdinFile = null;
        }
        i = (w ? w.end : i + 2) - 1;
        continue;
      }
      let j = i + 1;
      if (c === "&") j++;
      while (text[j] === ">" || text[j] === "|" || text[j] === "<") j++;
      // `< file` and `0< file` give the command's stdin; `<>` and other descriptors do not.
      const input = c === "<" && j === i + 1 && (fdNum === null || fdNum === "0");
      if (text[j] === "&") {
        j++;
        const m = /^(\d+|-)/.exec(text.slice(j));
        if (m) j += m[0].length;
        else redirect = "target";
      } else redirect = input ? "input" : "target";
      i = j - 1;
      continue;
    }
    if (c === "\n") {
      endCmd(false, ";");
      if (pending.length || moved.length) i = readBodies(i + 1) - 1;
      continue;
    }
    if (c === "|") {
      const two = text[i + 1] === "|";
      endCmd(!two, two ? "||" : "|");
      if (two || text[i + 1] === "&") i++;
      continue;
    }
    if (c === ";" || c === "&" || c === "(" || c === ")") {
      const twice = (c === ";" || c === "&") && text[i + 1] === c;
      endCmd(false, c === "&" ? (twice ? "&&" : "&") : c === ";" ? ";" : "");
      if (c === "(") {
        // `((` (and the `((` of `$((`): arithmetic, where a `<<` is a shift, when bash finds its `))` (arithmeticAt);
        // otherwise two subshells, whose heredocs are real (R3-23). Its words are still read as commands.
        if (text[i + 1] === "(" && arithmeticAt(text, i)) ariths.push(groups.length);
        groups.push(`g${i}`);
        // The first command in a subshell runs whenever the subshell does.
        cmd.before = "";
      } else if (c === ")") {
        groups.pop();
        while (ariths.length && groups.length <= ariths[ariths.length - 1]) ariths.pop();
      }
      if (twice) i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      continue;
    }
    if (c === "$" && SHELL_NAME.test(text[i + 1] ?? "")) wordLive = true;
    word += c;
  }
  endCmd(false);
  return { end: text.length, made, left: [...moved, ...pending] };
}

const PS_ESCAPES: Readonly<Record<string, string>> = { "0": "\0", a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** A PowerShell escape at `at` (a backtick): its value and the index of its last character. */
function psEscape(text: string, at: number): { value: string; end: number } {
  const n = text[at + 1];
  if (n === undefined) return { value: "", end: at };
  if (n === "\r" && text[at + 2] === "\n") return { value: "", end: at + 2 };
  if (n === "\n") return { value: "", end: at + 1 };
  if (n === "u") {
    const m = /^\{([0-9a-fA-F]{1,6})\}/.exec(text.slice(at + 2, at + 12));
    const cp = m ? parseInt(m[1], 16) : NaN;
    if (m && cp <= 0x10ffff) return { value: String.fromCodePoint(cp), end: at + 1 + m[0].length };
  }
  return { value: Object.hasOwn(PS_ESCAPES, n) ? PS_ESCAPES[n] : n, end: at + 1 };
}

function substitutionValue(made: Cmd[], raw: string): string {
  if (made.length !== 1) return raw;
  const out = staticOutput(made[0]);
  return out === null ? raw : out.replace(/\n+$/, "");
}

/** What `echo`, `printf` or `cat` (of its own stdin) with literal arguments prints, or null for anything else. */
function staticOutput(c: Cmd): string | null {
  const [name, ...args] = c.words;
  if (name === "echo") {
    let i = 0;
    let escapes = false;
    let newline = true;
    while (/^-[neE]+$/.test(args[i] ?? "")) {
      if (args[i].includes("e")) escapes = true;
      if (args[i].includes("n")) newline = false;
      i++;
    }
    const s = args.slice(i).join(" ");
    return (escapes ? decodeShellEscapes(s, "echo") : s) + (newline ? "\n" : "");
  }
  if (name === "printf") {
    let i = 0;
    if (args[i] === "--") i++;
    if (args[i] === "-v") return null;
    const rest = args.slice(i + 1);
    let k = 0;
    const s = (args[i] ?? "").replace(/%%|%[-+ #0]*\d*(?:\.\d+)?([sbdqc])/g, (m, conv: string | undefined) => (m === "%%" ? "%" : conv ? String(rest[k++] ?? "") : m));
    return decodeShellEscapes(s, "printf");
  }
  if (name === "cat" && args.every((a) => a.startsWith("-") && a !== "-")) return c.stdin;
  return null;
}

/**
 * The text a command reads on stdin: its heredoc or here-string, or the static output piped into it. Null when it is
 * not known: a `<` file, a program's output, or nothing given.
 */
function stdinOf(c: Cmd): string | null {
  if (c.stdinFile !== null) return processOutput(c.stdinFile);
  if (c.stdin !== null) return c.stdin;
  return c.pipeIn ? staticOutput(c.pipeIn) : null;
}

/** Where stdin comes from when stdinOf cannot read it, for args.unread: `< body.txt`, `(piped from cat)`, `(stdin)`. */
function stdinWhere(c: Cmd): string {
  if (c.stdinFile !== null) return `< ${c.stdinFile}`;
  if (c.pipeIn) return `(piped from ${progName(c.pipeIn.words[0]) || "a command"})`;
  return "(stdin)";
}

/** Names of a command's own stdin as a file. */
const STDIN_NAMES = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);

/**
 * The text of a file a command reads, when it is known here: stdin (`-`, /dev/stdin) with a heredoc, a here-string or
 * static piped text, or a `<(...)` of static output. `stdin` says the text came from stdin. Text null: not read.
 */
function fileText(v: string, c: Cmd): { text: string | null; stdin: boolean } {
  if (STDIN_NAMES.has(v)) return { text: stdinOf(c), stdin: true };
  return { text: processOutput(v), stdin: false };
}

/** The file as named in args.unread: stdin shows where it comes from, a `<(...)` shows as written. */
function fileShown(v: string, c: Cmd): string {
  if (STDIN_NAMES.has(v)) return `${v} ${stdinWhere(c)}`;
  return v.startsWith(PROCESS_FILE) ? "<(...)" : v;
}

/** Marks the text of a `<(...)` operand whose output is static: PROCESS_FILE then that output. */
const PROCESS_FILE = "\u0000<(";
/** The static output a `<(...)` operand stands for, or null for any other word. */
function processOutput(v: string): string | null {
  return v.startsWith(PROCESS_FILE) ? v.slice(PROCESS_FILE.length) : null;
}

// ---- Programs ------------------------------------------------------------------------------------------------------

function progName(word: string | undefined): string {
  if (!word) return "";
  const last = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return last.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
/** Wrappers that run the command after their own options: option words that take a value, by wrapper. */
const WRAPPERS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-P"]),
  nohup: new Set(),
  time: new Set(["-f", "--format", "-o", "--output"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  command: new Set(),
  exec: new Set(["-a"]),
  builtin: new Set(),
  xargs: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]),
  npx: new Set(["-p", "--package", "-c", "--call"]),
  bunx: new Set(["-p", "--package"]),
  pnpx: new Set(["-p", "--package"]),
  uvx: new Set(["--from", "--with", "-p", "--python", "--with-requirements"]),
  caffeinate: new Set(["-t", "-w"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  setsid: new Set(),
  chronic: new Set(),
  ionice: new Set(["-c", "--class", "-n", "--classdata"]),
  unshare: new Set(["-S", "--setuid", "-G", "--setgid", "-R", "--root", "-w", "--wd", "--map-user", "--map-group", "--map-users", "--map-groups", "--propagation", "--setgroups"]),
  strace: new Set(["-e", "-o", "-s", "-a", "-b", "-E", "-I", "-O", "-P", "-S", "-u", "-X", "-p", "--output", "--trace", "--signal", "--status", "--attach", "--user"]),
  ltrace: new Set(["-e", "-o", "-s", "-a", "-n", "-u", "-p", "-l", "-L", "-x", "-F", "--output", "--library", "--config"]),
  "systemd-run": new Set(["-p", "--property", "-E", "--setenv", "-M", "--machine", "-H", "--host", "-u", "--unit", "--description", "--slice", "--uid", "--gid", "--nice", "--working-directory", "--service-type", "--on-active", "--on-boot", "--on-startup", "--on-unit-active", "--on-unit-inactive", "--on-calendar", "--timer-property", "--path-property", "--socket-property"]),
  // cmd's `call`, macOS arch, Homebrew's g-prefixed coreutils, and launchers that run the rest of their arguments.
  call: new Set(),
  arch: new Set(["-arch", "-e", "-d"]),
  gtimeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  fakeroot: new Set(["-l", "--lib", "--faked", "-s", "-i"]),
  nsenter: new Set(["-t", "--target", "-S", "--setuid", "-G", "--setgid", "-w", "--wd"]),
  "sandbox-exec": new Set(["-f", "-n", "-p", "-D"]),
  proxychains: new Set(["-f"]),
  proxychains4: new Set(["-f"]),
  torsocks: new Set(["-u", "-p", "-a", "-P", "--user", "--pass", "--address", "--port"]),
  cpulimit: new Set(["-l", "--limit", "-c", "--cpu"]),
};

/**
 * Package runners that run the command after them (`pnpm exec vercel`, `uv run twine upload`, `bundle exec ...`): by
 * program, the subcommand words that run a command. engine/commands.ts RUNNERS lists the same runners.
 */
const RUNNER_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["exec", "dlx"]), yarn: new Set(["exec", "dlx"]), npm: new Set(["exec", "x"]), bun: new Set(["x"]), uv: new Set(["run"]),
  poetry: new Set(["run"]), pipenv: new Set(["run"]), bundle: new Set(["exec"]), hatch: new Set(["run"]), pdm: new Set(["run"]), rye: new Set(["run"]),
  pixi: new Set(["run"]), pipx: new Set(["run"]),
};
const RUNNER_VALUES = new Set(["-p", "--package", "--with", "--python", "--from", "--with-requirements", "--with-editable", "--env-file", "--directory", "--project",
  "--extra", "--group", "--index", "--index-url", "-e", "--env", "--gemfile", "--filter", "-F", "-C", "--dir", "-w", "--workspace", "--node-options", "--spec"]);
/** Options whose value is a command line of its own (`npx -c 'gh pr create ...'`, `npm exec --call=...`). */
const RUNNER_CALL = /^(?:-c|--call)(?:=|$)/;
/** cd steps followed per command line; after that the folder is unknown (each step resolves a longer path). */
const MAX_CDS = 64;

/** Wrapper options that set the folder the command runs in. */
const CHDIR_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  env: ["-C", "--chdir"], genv: ["-C", "--chdir"], sudo: ["-D", "--chdir"], unshare: ["-w", "--wd"], nsenter: ["-w", "--wd"], "systemd-run": ["--working-directory"],
};
/** env options that clear or unset variables: they change what the command sees, so they are kept with the assignments. */
const ENV_UNSETS = new Set(["-i", "--ignore-environment", "-u", "--unset", "-"]);
/** Wrapper layers read per command; past this the program is not known (programOf reports it as wrapped). */
const MAX_WRAPPERS = 32;
/** How many brace words in the program's place programOf expands per command. */
const MAX_PROGRAM_BRACES = 8;

/**
 * What a command runs: the program and its arguments after env assignments and wrappers, the environment changes made
 * on the way (`NAME=value` before the program or after env, and env's -u and -i, in order), and the folders a wrapper
 * moves to (`env -C dir`, `sudo -D dir`). `wrapped` is set when the wrapper layers were not all read (past
 * MAX_WRAPPERS): the program is then unknown. Null when nothing runs.
 */
interface ProgramOf {
  name: string;
  args: string[];
  env: string[];
  chdir: string[];
  wrapped?: boolean;
}

/** The program and its arguments after env assignments and wrappers, or null when nothing runs. */
function program(given: readonly string[]): { name: string; args: string[] } | null {
  const p = programOf(given);
  return p && !p.wrapped ? { name: p.name, args: p.args } : null;
}

function programOf(given: readonly string[]): ProgramOf | null {
  const words = [...given];
  const env: string[] = [];
  const chdir: string[] = [];
  let i = 0;
  let braces = 0;
  for (let guard = 0; guard < MAX_WRAPPERS; guard++) {
    while (i < words.length && ASSIGN.test(words[i])) env.push(words[i++]);
    if (i >= words.length) return null;
    // Shell syntax in front of a command (commands.ts shellLeadEnd): `if`, `elif`, `while`, `until`, `then`, `do`,
    // `else`, `!`, `{`, `coproc [NAME]` and a `function NAME` header, so `until git push; do sleep 5; done` and
    // `function ship { gh pr create; }` read the push and the send.
    const lead = shellLeadEnd(words, i);
    if (lead > i) {
      i = lead;
      continue;
    }
    // A brace list or sequence in the program's place is expanded as bash expands it (`{git,push,origin,main}` runs
    // `git push origin main`). The words here have their quotes removed, so a quoted one is expanded too (fail closed).
    const expanded = braces < MAX_PROGRAM_BRACES ? braceExpand(words[i]) : null;
    if (expanded) {
      braces++;
      guard--;
      words.splice(i, 1, ...expanded);
      continue;
    }
    // A GNU tool's `g` prefix names the wrapper it is (`genv`, `gnohup`, `gnice`, `gxargs`, `gstdbuf`: gnuBase, R3-26).
    const name = gnuBase(progName(words[i]));
    const values = WRAPPERS[name];
    if (!values) {
      // Package runners (`pnpm exec`, `uv run`, `bundle exec`, `npm exec --`, ...) run the command after their options;
      // `-c`/`--call` gives a command line, read in place of the runner's words.
      const subs = RUNNER_SUBS[name];
      if (subs && subs.has(words[i + 1] ?? "")) {
        let j = i + 2;
        let call: string | null = null;
        for (; j < words.length; j++) {
          const t = words[j];
          if (t === "--") {
            j++;
            break;
          }
          if (t.length < 2 || t[0] !== "-") break;
          if (RUNNER_CALL.test(t)) {
            call = t.includes("=") ? t.slice(t.indexOf("=") + 1) : (words[j + 1] ?? "");
            break;
          }
          if (RUNNER_VALUES.has(t)) j++;
        }
        if (call !== null) {
          words.splice(i, words.length - i, ...(parseShell(call)[0]?.words ?? []));
          continue;
        }
        if (j >= words.length) return null;
        i = j;
        continue;
      }
      let args = words.slice(i + 1);
      let real = name;
      // `python -m twine` starts a named tool.
      if (/^python[\d.]*$|^py$/.test(name) && args[0] === "-m" && args[1]) {
        real = progName(args[1]);
        args = args.slice(2);
      }
      return { name: real.replace(/@[^/]*$/, ""), args, env, chdir };
    }
    // `npx -c 'command line'`: the command line runs in place of npx.
    if (name === "npx" || name === "pnpx") {
      let j = i + 1;
      for (; j < words.length && words[j].startsWith("-") && words[j] !== "--"; j++) {
        if (RUNNER_CALL.test(words[j])) {
          const call = words[j].includes("=") ? words[j].slice(words[j].indexOf("=") + 1) : (words[j + 1] ?? "");
          words.splice(i, words.length - i, ...(parseShell(call)[0]?.words ?? []));
          j = -1;
          break;
        }
        if (values.has(words[j])) j++;
      }
      if (j < 0) continue;
    }
    i++;
    if (name === "command" && (words[i] === "-v" || words[i] === "-V")) return null;
    let durations = name === "timeout" || name === "gtimeout" ? 1 : 0;
    const moves = CHDIR_OPTIONS[name] ?? [];
    while (i < words.length) {
      const t = words[i];
      if (t === "--") {
        i++;
        break;
      }
      // The folder a wrapper moves to, and env's unsets, are kept: they change where the command runs and what it sees.
      const long = /^(--[a-z-]+)=(.*)$/s.exec(t);
      if (moves.includes(long ? long[1] : t)) chdir.push(long ? long[2] : (words[i + 1] ?? ""));
      else if ((name === "env" || name === "genv") && ENV_UNSETS.has(long ? long[1] : t)) env.push(long ? `${long[1]} ${long[2]}` : t === "-u" || t === "--unset" ? `${t} ${words[i + 1] ?? ""}` : t);
      // env -S "a b c" splits its value into words: those are the command (and its arguments).
      const split = name === "env" ? /^(?:-S|--split-string=?)(.*)$/s.exec(t) : null;
      if (split) {
        const value = split[1] || words[i + 1] || "";
        const parts = parseShell(value)[0]?.words ?? [];
        words.splice(i, split[1] ? 1 : 2, ...parts);
        break;
      }
      if (t.startsWith("-") && t.length > 1) {
        if (t.startsWith("--") && t.includes("=")) i++;
        else i += values.has(t) ? 2 : 1;
        continue;
      }
      if (durations > 0 && DURATION.test(t)) {
        durations--;
        i++;
        continue;
      }
      break;
    }
  }
  // Wrapper layers past the limit: what runs is not known, and the caller must not take that as "nothing runs".
  return { name: "", args: words.slice(i), env, chdir, wrapped: true };
}

const NONE: ReadonlySet<string> = new Set();

/** Options and operands of an argument list. `values` take the next word (or `--opt=value`, or `-oVALUE`). */
interface Parsed {
  /** Every option seen, with its value (null for a flag), in order. Short groups are split into single letters. */
  readonly opts: readonly { readonly name: string; readonly value: string | null }[];
  readonly positionals: readonly string[];
}

/**
 * Split arguments into options and operands. `singleDash` reads `-name` and `-name=value` as one option, the way
 * Terraform and Go programs do, instead of a group of single letters.
 */
function parseArgs(args: readonly string[], values: ReadonlySet<string>, singleDash = false, attached: ReadonlySet<string> = NONE): Parsed {
  const opts: { name: string; value: string | null }[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if ((a.startsWith("--") && a.length > 2) || (singleDash && a.startsWith("-") && a.length > 1)) {
      const eq = a.indexOf("=");
      if (eq > 0) opts.push({ name: a.slice(0, eq), value: a.slice(eq + 1) });
      else if (values.has(a)) opts.push({ name: a, value: args[++i] ?? "" });
      else opts.push({ name: a, value: null });
      continue;
    }
    if (a.startsWith("-") && a.length > 1 && a !== "-") {
      if (values.has(a)) {
        opts.push({ name: a, value: args[++i] ?? "" });
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        const flag = `-${a[j]}`;
        if (values.has(flag)) {
          opts.push({ name: flag, value: a.slice(j + 1) || (args[++i] ?? "") });
          break;
        }
        // An option whose value is only ever attached takes the rest of the group, or nothing.
        if (attached.has(flag)) {
          opts.push({ name: flag, value: a.slice(j + 1) || null });
          break;
        }
        opts.push({ name: flag, value: null });
      }
      continue;
    }
    positionals.push(a);
  }
  return { opts, positionals };
}

const has = (p: Parsed, ...names: string[]): boolean => p.opts.some((o) => names.includes(o.name));
const FALSE_VALUE = /^(?:false|0|no|off)$/i;
/**
 * A dry-run style option given bare, or with a value that is not false, 0, no or off (`--dry-run=false` publishes).
 * The last one given wins, and `--no-dry-run` turns an earlier one off.
 */
function dryRun(p: Parsed, ...names: string[]): boolean {
  let on = false;
  for (const o of p.opts) {
    if (names.includes(o.name)) on = o.value === null || !FALSE_VALUE.test(o.value.trim());
    else if (o.name.startsWith("--no-") && names.includes(`--${o.name.slice(5)}`)) on = false;
  }
  return on;
}
/** `--dry-run false` written as two words, as npm and pnpm accept: folded into `--dry-run=false`. */
function foldBoolValues(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i]) && /^(?:true|false)$/i.test(args[i + 1] ?? "")) {
      out.push(`${args[i]}=${args[i + 1]}`);
      i++;
    } else out.push(args[i]);
  }
  return out;
}
const valuesOf = (p: Parsed, ...names: string[]): string[] => p.opts.filter((o) => names.includes(o.name) && o.value !== null).map((o) => o.value as string);
const valueOf = (p: Parsed, ...names: string[]): string | null => valuesOf(p, ...names)[0] ?? null;

// ---- Building calls ------------------------------------------------------------------------------------------------

interface Found {
  class: OutboundClass;
  channel: OutboundChannel;
  operation: string;
  source: "shell" | "git";
  tool: string;
  recipient: string;
  subject: string | null;
  texts: (string | null | undefined)[];
  args: unknown;
  confidence: "high" | "low";
  force?: boolean;
  remote?: string | null;
  branch?: string | null;
  /** The folder the command acts on when it is not the shell's (git -C); undefined means the shell's folder. */
  folder?: string | null;
  /** The folder as written when `folder` could not be resolved (git -C "$DIR"). */
  folderText?: string | null;
  /**
   * Where outbound text comes from that is not read here: a body file, `curl -d @file`, a mail body from a file, a
   * value that is only a variable. It is part of args, so an approval binds those names; boundaries hold such a call.
   */
  unread?: string[];
  /** OutboundCall.dry. */
  dry?: true;
  /**
   * The call sends what the command reads on stdin (`--body-file -`, `curl -d @-`, a mail body). classify then puts
   * the sha256 of that text in args.stdin_sha256, so an approval binds the body and not only the argv.
   */
  readsStdin?: boolean;
  /** OutboundCall.reach_env, set by classify for git and gh calls. */
  reachEnv?: string[];
}

/** A value that is only a variable or a command substitution (`"$BODY"`, `$(cat body.md)`): its text is not known. */
const ONLY_EXPANSION = /^\s*(?:\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])|\$\([\s\S]*\)|`[\s\S]*`)\s*$/;
const isExpansion = (v: string | null | undefined): v is string => typeof v === "string" && ONLY_EXPANSION.test(v);

function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return s.slice(0, end);
}

function oneLine(s: string, max: number): string {
  return clipText(redactSecrets(stripUnsafeText(s, false)).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim(), max);
}

/**
 * `{ recipient_cut: true }` when a recipient or target text is longer than recipient_or_target holds once cleaned
 * (oneLine), else nothing: the stored text then shows only part of who or what the call reaches.
 */
function recipientCut(full: string): { recipient_cut?: true } {
  return typeof full === "string" && oneLine(full, RECIPIENT_MAX + 1).length > RECIPIENT_MAX ? { recipient_cut: true } : {};
}

/** Where a call's folder shows in its recipient: git pushes, gh calls and align --post-pr name the repository through it. */
function withFolder(f: Found, folder: string | null): string {
  if (!folder) return f.recipient;
  const shown = maskUser(folder);
  if (f.tool === "gh" && f.recipient.includes("this repository")) return f.recipient.replace("this repository", `the repository in ${shown}`);
  if (f.tool === "align" && f.recipient.includes("the repository in this folder")) return f.recipient.replace("this folder", shown);
  if (f.source === "git" || f.tool === "gh") return `${f.recipient} in ${shown}`;
  if (f.channel === "package_registry" || f.channel === "deploy") return `${f.recipient} from ${shown}`;
  return f.recipient;
}

/**
 * The OutboundCall for a found call. The folder it runs in (the hook's cwd, moved by `cd` and `git -C`) is part of
 * its args, so an approval binds that folder: the same argv run from another repository hashes differently. A push
 * approval binds the folder, remote and refspec, not the commits pushed.
 */
function finish(f: Found, dir: string | null = null, dirText: string | null = null): OutboundCall {
  const folder = f.folder !== undefined ? f.folder : dir;
  // A folder that cannot be resolved (`cd "$DIR"`) is kept as written, so two such folders do not share a hash.
  const unresolved = folder === null ? (f.folder !== undefined ? f.folderText ?? null : dirText) : null;
  const extra: Record<string, unknown> = {};
  if (unresolved) extra.cwd_text = unresolved;
  const unread = (f.unread ?? []).filter((u) => typeof u === "string" && u);
  if (unread.length) extra.unread = unread;
  const args = f.args && typeof f.args === "object" && !Array.isArray(f.args) ? { ...(f.args as Record<string, unknown>), cwd: folder, ...extra } : f.args;
  f = { ...f, args, recipient: withFolder(f, folder) };
  const texts: string[] = [];
  let total = 0;
  for (const t of f.texts) {
    if (typeof t !== "string" || !t || total >= OUTBOUND_TEXT_MAX) continue;
    const kept = clipText(t, OUTBOUND_TEXT_MAX - total);
    texts.push(kept);
    total += kept.length;
  }
  const base = { channel: f.channel, operation: f.operation, server: null, tool: f.tool, args: f.args };
  return {
    class: f.class,
    channel: f.channel,
    operation: f.operation,
    source: f.source,
    server: null,
    tool: f.tool,
    recipient_or_target: oneLine(f.recipient, RECIPIENT_MAX),
    ...recipientCut(f.recipient),
    subject_or_summary: f.subject === null ? null : oneLine(f.subject, SUBJECT_MAX),
    texts,
    args: f.args,
    payload_sha256: payloadSha256(base),
    confidence: f.confidence,
    force: f.force ?? false,
    remote: f.remote ?? null,
    branch: f.branch ?? null,
    ...(f.reachEnv?.length ? { reach_env: [...f.reachEnv] } : {}),
    ...(f.dry ? { dry: true as const } : {}),
  };
}

// git: global options before the subcommand.
const GIT_GLOBAL_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--list-cmds"]);

/** Where a command runs: the folder (null when unknown) and, when unknown, the folder as written after the last known one. */
interface Place {
  readonly dir: string | null;
  readonly text: string | null;
}

/**
 * The folder git works in after its -C options, each relative to the one before (null when unknown). Another
 * repository named by `--git-dir`, `--work-tree`, GIT_DIR or GIT_WORK_TREE (as an assignment before git or through
 * env) is the folder then: the work tree when one is given, else the git dir (its parent when it ends in `.git`),
 * resolved against the folder git starts in.
 */
function gitFolder(args: readonly string[], place: Place, home: string | null, env: readonly string[] = []): Place {
  let at = place;
  let gitDir: string | null = null;
  let workTree: string | null = null;
  for (const e of env) {
    const m = /^(GIT_DIR|GIT_WORK_TREE)=(.*)$/s.exec(e);
    if (m) (m[1] === "GIT_DIR" ? (gitDir = m[2]) : (workTree = m[2]));
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) break;
    const eq = /^(--git-dir|--work-tree)=(.*)$/s.exec(a);
    if (a === "-C") at = moveTo(at, args[++i] ?? "", home);
    else if (eq) (eq[1] === "--git-dir" ? (gitDir = eq[2]) : (workTree = eq[2]));
    else if (a === "--git-dir") gitDir = args[++i] ?? "";
    else if (a === "--work-tree") workTree = args[++i] ?? "";
    else if (GIT_GLOBAL_VALUES.has(a)) i++;
  }
  if (workTree !== null) return moveTo(at, workTree, home);
  if (gitDir !== null) {
    const repo = moveTo(at, gitDir, home);
    if (repo.dir === null) return repo;
    const api = isWinPath(repo.dir) ? path.win32 : path.posix;
    return { dir: api.basename(repo.dir) === ".git" ? api.dirname(repo.dir) : repo.dir, text: null };
  }
  return at;
}

const isWinPath = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");

/**
 * A folder named in a command, made absolute against `base`; null when it cannot be known (a variable, `-`, `~` with
 * no home). `~`, `~/x`, `$HOME` and `${HOME}` are the person's home folder. Next to a Windows folder, the Git Bash and
 * Cygwin spellings `/c/Users/x` and `/cygdrive/c/Users/x` are the drive path.
 */
function resolveDir(base: string | null, d: string, home: string | null = null): string | null {
  if (!d) return null;
  const tilde = /^(?:~|\$HOME|\$\{HOME\})(?=$|[\\/])/.exec(d);
  if (tilde) {
    if (!home) return null;
    d = home + d.slice(tilde[0].length);
  }
  // Variables of every shell: `$NAME`, `$(...)`, backticks, and cmd.exe's `%NAME%`. A glob or a brace list names a
  // folder the shell picks (F1-38); a bracket expression is followed only when the shell keeps it as written (it
  // matches nothing on disk: bracketKeptAsWritten).
  if (/^[~$`-]/.test(d) || d.includes("$(") || /[$`*?{}]/.test(d) || /%[A-Za-z_][A-Za-z0-9_()-]*%/.test(d)) return null;
  const win = isWinPath(d) || (base !== null && isWinPath(base)) || (home !== null && isWinPath(home) && /^\/(?:cygdrive\/)?[A-Za-z](?:\/|$)/.test(d));
  if (win) {
    const drive = /^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)(.*)$/.exec(d);
    if (drive) d = `${drive[1].toUpperCase()}:\\${drive[2].replace(/^\//, "")}`;
  }
  const api = win ? path.win32 : path.posix;
  const bracket = (joined: string): boolean => !BRACKET_GLOB.test(d) || bracketKeptAsWritten(joined, win ? "win32" : "linux");
  if (isWinPath(d) || (!win && api.isAbsolute(d))) return bracket(d) ? api.normalize(d) : null;
  // path.resolve falls back to this process's own folder when the base is not absolute, or (win32) when the folder is
  // on another drive (`D:x` from `C:\...`): that would put a folder of the machine running Align into the call. Those
  // folders are unknown instead.
  if (!base || (win ? !isWinPath(base) : !api.isAbsolute(base))) return null;
  const driveOf = (p: string) => /^([A-Za-z]):/.exec(p)?.[1].toUpperCase() ?? null;
  if (win && driveOf(d) !== null && driveOf(d) !== driveOf(base)) return null;
  return bracket(`${base}${api.sep}${d}`) ? api.resolve(base, d) : null;
}

/** The place after moving to `d`: resolved, or the text as written (appended to an earlier unresolved one). */
function moveTo(from: Place, d: string, home: string | null): Place {
  const dir = resolveDir(from.dir, d, home);
  if (dir !== null) return { dir, text: null };
  const before = from.dir ?? from.text;
  return { dir: null, text: before && !/^(?:[~$\\/]|[A-Za-z]:)/.test(d) ? `${before} > ${d}` : d || "unknown folder" };
}

const CD_NAMES = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl", "push-location", "pop-location"]);

/**
 * For `cd`, `pushd`, `popd`, `chdir` and PowerShell's Set-Location family (also after `builtin` or `command`, and
 * after assignments in front of it): the place after it. Undefined for any other command. The folder word is read as
 * the other readers read it (commands.ts cdOperand, F1-29): `cd ~-`, `cd -`, a folder stack entry (`pushd +1`), zsh's
 * two-operand cd and a relative name while CDPATH is set (`cdpath`: named anywhere in the command line, or in front of
 * the cd) leave the place unknown, and a popd goes back to the folder a pushd of the line saved in `stack` (cdStep,
 * F1-28), unknown past them.
 */
function cdTarget(c: Cmd, place: Place, home: string | null, cdpath = false, stack: DirStack = newDirStack()): Place | undefined {
  // After shell syntax in front of a command (`if cd x; then`, `{ cd x; }`, shellLeadEnd), as the program readers.
  let k = shellLeadEnd(c.words, 0);
  // Assignments in front of it (`LC_ALL=C cd x`, `CDPATH=/base cd x`) apply to that command alone, and a CDPATH there
  // is the one its cd searches (F1-29).
  let ownCdpath = false;
  while (k < c.words.length && ASSIGN.test(c.words[k])) {
    if (/^CDPATH\+?=/.test(c.words[k])) ownCdpath = true;
    k++;
  }
  if ((c.words[k] === "builtin" || c.words[k] === "command") && c.words.length > k + 1) k++;
  const name = (c.words[k] ?? "").toLowerCase();
  // eval runs its text in this shell: `eval cd dir` (or `eval "cd dir"`) moves later commands like a cd; an eval whose
  // text holds any other cd leaves them in a folder Align cannot name (R2-13).
  if (name === "eval" && c.words.length > k + 1) return inlineCd(c.words.slice(k + 1).join(" "), c, place, home, "eval", cdpath, stack);
  // source and `.` of stdin (a here-string, heredoc or static pipe) or of a static `<(...)` run that text in this
  // shell, as eval does (`source /dev/stdin <<< 'cd dir'; git push`, R3-33). One whose text Align cannot read (stdin
  // from elsewhere, `<(curl ...)`) leaves later commands in a folder Align cannot name; a script file is not read.
  if ((name === "source" || name === ".") && c.words.length > k + 1) {
    const file = c.words[k + 1] === "--" ? c.words[k + 2] : c.words[k + 1];
    if (file === undefined || (!STDIN_NAMES.has(file) && !file.startsWith(PROCESS_FILE) && !file.startsWith("<("))) return undefined;
    const body = file.startsWith("<(") ? null : fileText(file, c).text;
    if (body === null) {
      stack.lost = true;
      return { dir: null, text: `a folder ${name} moved to` };
    }
    return inlineCd(body, c, place, home, name, cdpath, stack);
  }
  if (!CD_NAMES.has(name)) return undefined;
  if (name === "pop-location") return { dir: null, text: name };
  // Options (`-P`, `-Path`, `-LiteralPath`) and cmd's `/d` drive switch are not the folder.
  const args = c.words.slice(k + 1).filter((w) => !/^\/d$/i.test(w));
  const search = cdpath || ownCdpath;
  const unknown = (): Place => ({ dir: null, text: [name, ...args].join(" ") });
  if (name === "pushd" || name === "popd") {
    const dir = cdStep(name, args, search, place.dir, home, stack, (w, from) => resolveDir(from, w, home));
    return dir !== null ? { dir, text: null } : unknown();
  }
  // cd, chdir and PowerShell's Set-Location, sl and Push-Location take one folder (or none: the home).
  const op = cdOperand(name === "chdir" ? "chdir" : "cd", args, search);
  if (op === null) return unknown();
  if (op === "stay") return place;
  if (op === "home") return home ? { dir: home, text: null } : { dir: null, text: "~" };
  return moveTo(place, op.word, home);
}

/**
 * The place after shell code run in this shell (an eval text, a sourced stdin or `<(...)`): a single plain `cd` is
 * followed like one; a text that holds any other cd leaves later commands in a folder Align cannot name (R2-13,
 * R3-33); undefined when it moves nothing.
 */
function inlineCd(text: string, c: Cmd, place: Place, home: string | null, what: string, cdpath: boolean, stack: DirStack): Place | undefined {
  const inner = text.trim().split(/\s+/);
  if (CD_NAMES.has((inner[0] ?? "").toLowerCase()) && !/[;&|<>()`$\n]/.test(text.trim())) return cdTarget({ ...c, words: inner }, place, home, cdpath, stack);
  if (/(?:^|[\s;&|(])(?:cd|pushd|popd|chdir)(?:\s|$|;)/i.test(text)) {
    stack.lost = true;
    return { dir: null, text: `a folder ${what} moved to` };
  }
  return undefined;
}

function gitSub(args: readonly string[]): { sub: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-")) {
      if (GIT_GLOBAL_VALUES.has(a)) i++;
      continue;
    }
    return { sub: a, rest: args.slice(i + 1) };
  }
  return null;
}

const PUSH_VALUES = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
/** git push's long options. git reads any unambiguous prefix of one (and `--no-<prefix>` for its negation) as it. */
const PUSH_LONG: readonly string[] = [
  "--all", "--branches", "--prune", "--mirror", "--dry-run", "--porcelain", "--delete", "--tags", "--follow-tags", "--signed", "--atomic",
  "--push-option", "--receive-pack", "--exec", "--force-with-lease", "--force-if-includes", "--force", "--repo", "--set-upstream", "--thin",
  "--quiet", "--verbose", "--progress", "--recurse-submodules", "--verify", "--ipv4", "--ipv6",
];

/**
 * Long options as git's option parser reads them: an unambiguous prefix of a known option (`--dry`, `--push-o`) is
 * that option, and `--no-<prefix>` its negation (`--no-dry` turns a dry run off). An ambiguous or unknown one is left
 * as written. Stops at `--`.
 */
function expandLongOptions(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (!a.startsWith("--") || a.length < 3) {
      out.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(0, eq) : a;
    const value = eq >= 0 ? a.slice(eq) : "";
    if (names.includes(name)) {
      out.push(a);
      continue;
    }
    const neg = name.startsWith("--no-");
    const stem = neg ? `--${name.slice(5)}` : name;
    const hits = stem.length > 2 ? names.filter((n) => n.startsWith(stem)) : [];
    out.push(hits.length === 1 ? `${neg ? `--no-${hits[0].slice(2)}` : hits[0]}${value}` : a);
  }
  return out;
}

/**
 * Whether the words after a git command only ask how it is used: `--help` as the first one (git shows the manual page),
 * or `-h` on its own.
 */
export const gitHelp = (rest: readonly string[]): boolean => rest[0] === "--help" || (rest.length === 1 && rest[0] === "-h");

function gitPush(argv: readonly string[], rest: string[]): Found[] {
  if (gitHelp(rest)) return [];
  const p = parseArgs(expandLongOptions(rest, PUSH_LONG), PUSH_VALUES);
  const forceFlag = p.opts.some((o) => o.name === "-f" || o.name === "--force" || o.name.startsWith("--force-with-lease") || o.name === "--force-if-includes" || o.name === "--mirror");
  const deleting = has(p, "-d", "--delete");
  const remote = p.positionals[0] ?? valueOf(p, "--repo");
  const specs = p.positionals.slice(1);
  const every = has(p, "--all", "--branches", "--mirror") ? "all branches" : has(p, "--tags") ? "all tags" : null;
  const calls = pushCalls(argv, remote, specs, forceFlag, deleting, every, "push");
  return dryRun(p, "-n", "--dry-run") ? calls.map((f) => ({ ...f, dry: true as const, subject: `dry run: ${f.subject}` })) : calls;
}

/** Options of `git send-pack` that take a value (its parse_options table; `--remote` names the remote for tracking refs). */
const SEND_PACK_VALUES = new Set(["--receive-pack", "--exec", "--remote", "--push-option"]);
/** git send-pack's long options, read with any unambiguous prefix as git's option parser reads them. */
const SEND_PACK_LONG: readonly string[] = [
  "--receive-pack", "--exec", "--remote", "--all", "--dry-run", "--mirror", "--force", "--signed", "--push-option", "--progress", "--thin",
  "--atomic", "--stateless-rpc", "--stdin", "--helper-status", "--force-with-lease", "--force-if-includes", "--quiet", "--verbose",
];
/** git's transport programs that push when fed `push` lines on stdin: `git remote-https <remote> [<url>]`. */
const GIT_REMOTE_HELPERS: ReadonlySet<string> = new Set(["remote-http", "remote-https", "remote-ftp", "remote-ftps"]);

/**
 * The lower-level ways git pushes (F1-21), read as the push they are: `git send-pack [options] <repository> [<ref>...]`
 * (git push's own sending half: it updates the refs named, every ref with --all or --mirror, the refs on stdin with
 * --stdin), `git http-push [options] <url> <ref>...`, and a transport helper (`git remote-https <remote> [<url>]`, refs
 * on stdin). Each is a public push to the repository word, as gitPush reports one; a dry run is not.
 */
function gitSendPack(argv: readonly string[], sub: string, rest: readonly string[]): Found[] {
  const pack = sub === "send-pack";
  const helper = GIT_REMOTE_HELPERS.has(sub);
  const p = parseArgs(pack ? expandLongOptions(rest, SEND_PACK_LONG) : rest, pack ? SEND_PACK_VALUES : NONE);
  if (!helper && (gitHelp(rest) || dryRun(p, "-n", "--dry-run"))) return [];
  const forceFlag = p.opts.some((o) => o.name === "-f" || o.name === "--force" || o.name.startsWith("--force-with-lease") || o.name === "--force-if-includes" || o.name === "--mirror");
  const deleting = !pack && has(p, "-d", "-D");
  const remote = helper ? (p.positionals[1] ?? p.positionals[0] ?? null) : (p.positionals[0] ?? null);
  const specs = helper ? [] : p.positionals.slice(1);
  const every = has(p, "--all", "--mirror") ? "all branches" : helper || has(p, "--stdin") ? "the refs it reads on stdin" : null;
  return pushCalls(argv, remote, specs, forceFlag, deleting, every, sub);
}

/**
 * One public push call per refspec (or one with none) to `remote`: the branch each refspec updates and whether it
 * forces (`+src:dst`, an empty source deletes). `label` names the git command in the subject when it is not push.
 */
function pushCalls(
  argv: readonly string[], remote: string | null, specs: readonly string[], forceFlag: boolean, deleting: boolean, every: string | null, label: string,
): Found[] {
  const make = (spec: string | null): Found => {
    let force = forceFlag || deleting;
    let branch: string | null = null;
    if (spec !== null) {
      let r = spec;
      if (r.startsWith("+")) {
        force = true;
        r = r.slice(1);
      }
      const colon = r.indexOf(":");
      if (colon >= 0) {
        const src = r.slice(0, colon);
        const dst = r.slice(colon + 1);
        if (!src) force = true; // ":branch" deletes it
        branch = dst || src;
      } else branch = r;
      branch = branch.replace(/^refs\/heads\//, "") || null;
    }
    const where = [remote ?? "the default remote", branch ?? every].filter(Boolean).join(" ");
    return {
      class: "public_push",
      channel: "github_push",
      operation: "git_push",
      source: "git",
      tool: "git",
      recipient: where,
      subject: `${label === "push" ? "" : `git ${label}: `}${force ? "force push" : "push"} to ${where}`,
      texts: [],
      args: { argv: [...argv], refspec: spec },
      confidence: "high",
      force,
      remote: remote ?? null,
      branch,
    };
  };
  return specs.length ? specs.map(make) : [make(null)];
}

/** Options of `git subtree` and `git lfs push` that take a value. */
const SUBTREE_VALUES = new Set(["-P", "--prefix", "-m", "--message", "--onto", "-b", "--branch", "--annotate"]);

/**
 * `git subtree push <remote> <ref>` (splits a folder's history and pushes it) and `git lfs push <remote> [<ref>]`
 * (uploads the large files of a ref): public pushes to that remote, as gitPush reports a push. Other subtree and lfs
 * subcommands are not outbound.
 */
function gitOtherPush(argv: readonly string[], sub: string, rest: readonly string[]): Found[] {
  const p = parseArgs(rest, SUBTREE_VALUES);
  if (p.positionals[0] !== "push" || dryRun(p, "--dry-run")) return [];
  const remote = p.positionals[1] ?? null;
  const spec = p.positionals[2] ?? null;
  const branch = spec === null ? null : (spec.slice(spec.indexOf(":") + 1) || spec).replace(/^\+/, "").replace(/^refs\/heads\//, "") || null;
  const where = [remote ?? "the default remote", branch].filter(Boolean).join(" ");
  return [{
    class: "public_push", channel: "github_push", operation: `git_${sub}_push`, source: "git", tool: "git", recipient: where,
    subject: `${sub === "lfs" ? "LFS upload" : "subtree push"} to ${where}`, texts: [], args: { argv: [...argv], refspec: spec }, confidence: "high",
    force: spec !== null && spec.startsWith("+"), remote, branch,
  }];
}

/**
 * An alias given in the command itself, which nestedCommands expands, so the command it names is read there (or, for a
 * `--config-env` variable that is not set, git refuses to run): `git -c alias.NAME=VALUE ... NAME` with a value (`-c`
 * settings win over every config file), `git --config-env=alias.NAME=VAR ... NAME`, and alias.NAME set through
 * GIT_CONFIG_PARAMETERS or GIT_CONFIG_KEY_<n> in `env` (the command's assignments and what the line exported, R2-34).
 */
function inlineGitAlias(args: readonly string[], sub: string, env: readonly string[] = []): boolean {
  const lower = sub.toLowerCase();
  const key = `alias.${lower}=`;
  for (let i = 0; i < args.length && args[i] !== sub; i++) {
    if (args[i] === "-c" && i + 1 < args.length) {
      const v = args[++i];
      if (v.toLowerCase().startsWith(key) && v.slice(key.length).trim()) return true;
    } else if (args[i] === "--config-env" && i + 1 < args.length) {
      if (args[++i].toLowerCase().startsWith(key)) return true;
    } else if (args[i].toLowerCase().startsWith(`--config-env=${key}`)) return true;
    else if (GIT_GLOBAL_VALUES.has(args[i])) i++;
  }
  const name = new RegExp(`(?:^|['"\\s])alias\\.${lower.replace(/[^a-z0-9-]/g, "\\$&")}['"]?=`, "i");
  return env.some((e) => (/^GIT_CONFIG_PARAMETERS=/.test(e) && name.test(e.slice(e.indexOf("=") + 1))) || new RegExp(`^GIT_CONFIG_KEY_\\d+=alias\\.${lower.replace(/[^a-z0-9-]/g, "\\$&")}$`, "i").test(e));
}

/** A word that is a brace list (`{push,origin,feature-x}`): the reading with braces expanded reads what it names. */
const BRACE_LIST = /\{[^{}]*,[^{}]*\}/;

/**
 * A git subcommand that is not one of git's own (GIT_COMMANDS) and not read above: an alias (`git config alias.p push`
 * run earlier, a person's `p = push` in ~/.gitconfig) or a `git-NAME` program on the PATH, either of which may push.
 * This module opens no config file, so what it runs is not read: it is a public push whose effect is unread, and a
 * mode or an approval boundary holds it (R3-29). An alias given with `-c alias.NAME=VALUE` is read instead
 * (inlineGitAlias).
 */
function gitUnknownCall(argv: readonly string[], sub: string): Found[] {
  const tool = argv[0] === "hub" ? "hub" : "git";
  return [{
    class: "public_push", channel: "github_push", operation: "git_alias_or_program", source: "git", tool,
    recipient: `what ${tool} ${sub} runs`, subject: `${tool} ${sub}, an alias or a ${tool}-${sub} program that may push`,
    texts: [], args: { argv: [...argv] }, confidence: "low", force: false, remote: null, branch: null,
    unread: [`what ${tool} ${sub} runs (an alias or a ${tool}-${sub} program Align does not read)`],
  }];
}

const SEND_EMAIL_VALUES = new Set(["--to", "--cc", "--bcc", "--subject", "--from", "--in-reply-to", "--smtp-server", "--smtp-server-port", "--smtp-user", "--smtp-encryption", "--identity", "--to-cmd", "--cc-cmd", "--header-cmd", "--suppress-cc", "--confirm", "--transfer-encoding", "--8bit-encoding", "--compose-encoding", "--sendmail-cmd", "--smtp-domain", "--smtp-auth", "--batch-size", "--relogin-delay", "--reply-to"]);

function gitSendEmail(argv: readonly string[], rest: string[]): Found[] {
  const p = parseArgs(rest, SEND_EMAIL_VALUES);
  if (dryRun(p, "--dry-run")) return [];
  const to = [...valuesOf(p, "--to"), ...valuesOf(p, "--cc"), ...valuesOf(p, "--bcc")];
  const subject = valueOf(p, "--subject");
  // The patches (files, folders or a revision range) are not read here.
  const unread = p.positionals.length ? p.positionals.map((f) => `patch ${f}`) : ["patches"];
  return [{
    class: "send", channel: "email", operation: "send_email", source: "git", tool: "git",
    recipient: to.join(", ") || "recipients in the patches", subject: subject ?? "patch email",
    texts: [subject], args: { argv: [...argv] }, confidence: "high", unread,
  }];
}

// gh: options that take a value, per command (pflag also accepts -tVALUE and --title=VALUE).
const GH_VALUES: Readonly<Record<string, string>> = {
  "pr create": "-t --title -b --body -F --body-file -B --base -H --head -a --assignee -l --label -m --milestone -p --project -r --reviewer -T --template -R --repo --recover",
  "pr merge": "-b --body -F --body-file -t --subject -A --author-email --match-head-commit -R --repo",
  "pr comment": "-b --body -F --body-file -R --repo",
  "pr review": "-b --body -F --body-file -R --repo",
  "pr edit": "-t --title -b --body -F --body-file -B --base --add-assignee --remove-assignee --add-label --remove-label --add-project --remove-project --add-reviewer --remove-reviewer -m --milestone -R --repo",
  "pr close": "-c --comment -R --repo",
  "pr reopen": "-c --comment -R --repo",
  "pr ready": "-R --repo",
  "issue create": "-t --title -b --body -F --body-file -a --assignee -l --label -m --milestone -p --project -T --template -R --repo --recover",
  "issue comment": "-b --body -F --body-file -R --repo",
  "issue edit": "-t --title -b --body -F --body-file --add-assignee --remove-assignee --add-label --remove-label --add-project --remove-project -m --milestone -R --repo",
  "issue close": "-c --comment -r --reason --duplicate-of -R --repo",
  "issue reopen": "-c --comment -R --repo",
  "release create": "-t --title -n --notes -F --notes-file --target --discussion-category --notes-start-tag -R --repo",
  "release edit": "-t --title -n --notes -F --notes-file --target --tag --discussion-category -R --repo",
  "release upload": "-R --repo",
  "release delete": "-R --repo",
  "repo create": "-d --description -h --homepage --license -g --gitignore -s --source -r --remote -t --team -p --template",
  "gist create": "-d --desc -f --filename",
  "gist edit": "-a --add -d --desc -f --filename -r --remove",
  api: "-X --method -f --raw-field -F --field -H --header --input -q --jq -t --template --cache --hostname --preview",
};

/** Whether a GraphQL document holds only queries and fragments: no mutation, no subscription and nothing Align cannot read. */
function queriesOnly(document: string): boolean {
  const text = document.replace(/"""(?:\\"""|[^])*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, " ");
  if (text.includes('"')) return false;
  let depth = 0;
  let head = "";
  let read = 0;
  for (const ch of text) {
    if (depth === 0 && ch === "{") {
      if (!/^\s*(?:(?:query|fragment)\b[^]*)?$/.test(head)) return false;
      if (!/^\s*fragment\b/.test(head)) read++;
      head = "";
    }
    if ("({[".includes(ch)) depth++;
    else if (")}]".includes(ch)) {
      if (--depth < 0) return false;
    } else if (depth === 0) head += ch;
  }
  return depth === 0 && read > 0 && head.trim() === "";
}

function ghCalls(argv: readonly string[], args: string[], c: Cmd, env: readonly string[] = []): Found[] {
  // gh -R owner/repo pr create ...: a leading repo option belongs to the command.
  const lead: string[] = [];
  let k = 0;
  while (k < args.length && args[k].startsWith("-")) {
    lead.push(args[k]);
    if ((args[k] === "-R" || args[k] === "--repo") && k + 1 < args.length) lead.push(args[++k]);
    k++;
  }
  const group = args[k];
  if (!group) return [];
  const isApi = group === "api";
  // Options between the group and its subcommand belong to the command too: cobra reads `gh pr -R o/r create` as `gh pr
  // create -R o/r`, so the call is read from GH_VALUES and names o/r (R3-28).
  const between: string[] = [];
  let s = k + 1;
  while (!isApi && s < args.length && args[s].startsWith("-") && args[s] !== "--") {
    between.push(args[s]);
    if ((args[s] === "-R" || args[s] === "--repo") && s + 1 < args.length) between.push(args[++s]);
    s++;
  }
  const sub = isApi ? "" : (args[s] ?? "");
  const key = isApi ? "api" : `${group} ${sub}`;
  const table = GH_VALUES[key];
  if (table === undefined) return ghOtherWrite(argv, args, k, lead, env, c);
  const p = parseArgs([...lead, ...between, ...args.slice(isApi ? k + 1 : s + 1)], new Set(table.split(" ")));
  if (dryRun(p, "--dry-run")) return [];
  const repo = valueOf(p, "-R", "--repo") ?? (/^GH_REPO=(.*)$/s.exec([...env].reverse().find((e) => e.startsWith("GH_REPO=")) ?? "")?.[1] || null);
  const target = (what: string | undefined) => [repo ?? "this repository", what ? `#${what.replace(/^#/, "")}` : null].filter(Boolean).join(" ");
  const body = (...names: string[]) => valuesOf(p, ...names);
  // A body file is read only when it is stdin ("-", /dev/stdin) or a `<(...)` of static output; other files are not
  // opened here, and stdin that comes from a file or a program is not known: those are unread.
  const unread = [
    ...["-b", "--body", "-n", "--notes", "-t", "--title", "-c", "--comment", "-d", "--description", "--desc"].flatMap((n) => valuesOf(p, n).filter(isExpansion).map((v) => `${n} ${v}`)),
    ...(isApi ? valuesOf(p, "-F", "--field").filter((v) => /^[^=]*=@/.test(v)).map((v) => `--field ${v}`) : []),
    // `gh pr create --fill` takes its title and body from the commits.
    ...(key === "pr create" ? ["-f", "--fill", "--fill-first", "--fill-verbose"].filter((o) => has(p, o)).map((o) => `the text ${o} takes from the commits`) : []),
  ];
  let readsStdin = false;
  const read = (name: string, v: string): string | null => {
    const f = fileText(v, c);
    if (f.stdin) readsStdin = true;
    if (f.text === null) unread.push(`${name} ${fileShown(v, c)}`);
    return f.text;
  };
  const bodyFile = (...names: string[]) => names.flatMap((n) => valuesOf(p, n).map((v) => read(n, v)));
  const common = { source: "shell" as const, tool: "gh", args: { argv: [...argv] }, confidence: "high" as const, unread };
  // Every return below builds its calls (reading the body files) before done() runs, so readsStdin is final there.
  const done = (found: Found[]): Found[] => found.map((f) => ({ ...f, readsStdin }));

  if (group === "pr" || group === "issue") {
    const channel: OutboundChannel = group === "pr" ? "github_pr" : "issue_tracker";
    const title = valueOf(p, "-t", "--title", ...(sub === "merge" ? ["--subject"] : []));
    const texts = [title, ...body("-b", "--body"), ...body("-c", "--comment"), ...bodyFile("-F", "--body-file")];
    const cls: OutboundClass = sub === "merge" ? "public_push" : "send";
    return done([{ ...common, class: cls, channel, operation: `${group}_${sub}`, recipient: target(p.positionals[0]), subject: title ?? `gh ${group} ${sub}`, texts }]);
  }
  if (group === "release") {
    const title = valueOf(p, "-t", "--title");
    // The asset files `gh release create TAG FILE...` and `gh release upload TAG FILE...` send (a `#label` after the
    // name is the asset's display name). Align opens no file here, so each is unread unless it is stdin or a static
    // `<(...)`, as `gh gist create FILE` is (F1-27).
    const assets = sub === "create" || sub === "upload" ? p.positionals.slice(1).map((v) => read("asset", v.replace(/#[^/\\]*$/, ""))) : [];
    const texts = [title, ...body("-n", "--notes"), ...bodyFile("-F", "--notes-file"), ...assets];
    const draft = has(p, "-d", "--draft") && sub === "create";
    return done([{ ...common, class: draft ? "draft" : "public_push", channel: "github_push", operation: `release_${sub}`, recipient: [repo ?? "this repository", p.positionals[0]].filter(Boolean).join(" "), subject: title ?? `gh release ${sub}`, texts }]);
  }
  if (group === "repo") {
    const pub = has(p, "--public");
    return done([{ ...common, class: pub ? "public_push" : "send", channel: "github_push", operation: "repo_create", recipient: p.positionals[0] ?? "a new repository", subject: `gh repo create${pub ? " (public)" : ""}`, texts: [valueOf(p, "-d", "--description")] }]);
  }
  if (group === "gist" && sub === "edit") {
    // `gh gist edit ID [FILE] [--add FILE]`: the local FILE replaces a gist file and each --add file is added, so their
    // text leaves the machine like `gh gist create FILE` (F1-27). The gist is the recipient; -f names a file in the gist.
    const id = p.positionals[0];
    const source = p.positionals[1];
    const texts = [valueOf(p, "-d", "--desc"), ...valuesOf(p, "-a", "--add").map((v) => read("--add", v)), ...(source === undefined ? [] : [read("file", source)])];
    return done([{ ...common, class: "send", channel: "other", operation: "gist_edit", recipient: id === undefined ? "gist.github.com" : /^https?:\/\//i.test(id) ? id : `gist.github.com ${id}`, subject: valueOf(p, "-d", "--desc") ?? "gh gist edit", texts }]);
  }
  if (group === "gist") {
    const pub = has(p, "-p", "--public");
    return done([{ ...common, class: pub ? "public_push" : "send", channel: "other", operation: "gist_create", recipient: "gist.github.com", subject: valueOf(p, "-d", "--desc") ?? "gh gist create", texts: [valueOf(p, "-d", "--desc"), ...p.positionals.map((v) => read("file", v))] }]);
  }
  // gh api: a write method, or fields without -X (gh sends POST then). A GraphQL call reads only when its one query is
  // written out in the command and holds nothing but queries.
  const endpoint = p.positionals[0] ?? "";
  const fields = [...valuesOf(p, "-f", "--raw-field"), ...valuesOf(p, "-F", "--field")];
  const input = valueOf(p, "--input");
  const method = (valueOf(p, "-X", "--method") ?? (fields.length || input !== null ? "POST" : "GET")).toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return [];
  const fieldTexts = fields.map((f) => f.slice(f.indexOf("=") + 1));
  const asked = fields.filter((f) => /^query(?:\[|=)/.test(f));
  if (endpoint === "graphql" && input === null && asked.length === 1 && !c.live.some((w) => w.includes(asked[0])) && queriesOnly(asked[0].slice("query=".length))) return [];
  return done([{
    ...common, class: "send", channel: "github_pr", operation: `api_${method.toLowerCase()}`, recipient: endpoint || "api.github.com",
    subject: `gh api ${method} ${endpoint}`.trim(), texts: [...fieldTexts, input === null ? null : read("--input", input)], confidence: "low",
  }]);
}

/**
 * Verbs of gh subcommands that change something on GitHub (`gh repo edit`, `gh repo delete`, `gh secret set`, `gh workflow
 * run`, `gh label create`, `gh issue delete`, `gh run cancel`, `gh project item-add`, `gh codespace ports visibility`).
 * A subcommand is read as a write when any `-`-separated part of it is one of these.
 */
const GH_WRITE_VERBS: ReadonlySet<string> = new Set([
  "create", "new", "edit", "delete", "remove", "rm", "sync", "set", "run", "rerun", "cancel", "fork", "rename", "archive", "unarchive",
  "transfer", "merge", "close", "reopen", "review", "upload", "comment", "lock", "unlock", "pin", "unpin", "add", "enable", "disable",
  "develop", "ready", "revert", "update", "link", "unlink", "copy", "cp", "import", "mark", "approve", "dismiss", "stop", "rebuild",
  "restart", "visibility", "publish", "push", "apply", "invite", "accept", "decline",
]);
/**
 * gh's own commands, their built-in short names (cs, at, rs, ext, agent) and its help topics. gh refuses an alias or an
 * extension with one of these names, so any other first word is an alias (`gh alias set pc 'pr create ...'`, the
 * default `co`, which can be set again) or an extension: a program Align does not read (R3-29).
 */
const GH_COMMANDS: ReadonlySet<string> = new Set([
  "auth", "browse", "codespace", "cs", "gist", "issue", "org", "pr", "project", "release", "repo", "cache", "run", "workflow",
  "agent-task", "agent-tasks", "agent", "alias", "api", "attestation", "at", "completion", "config", "extension", "extensions", "ext",
  "gpg-key", "label", "licenses", "preview", "ruleset", "rs", "search", "secret", "ssh-key", "status", "variable",
  "accessibility", "a11y", "actions", "environment", "exit-codes", "formatting", "mintty", "reference", "help", "version",
]);
/** gh groups that change only this machine (its sign-in, settings, aliases, extensions) or only read. */
const GH_LOCAL_GROUPS: ReadonlySet<string> = new Set(["auth", "config", "alias", "extension", "extensions", "ext", "completion", "help", "version", "browse", "search", "status"]);
/** gh subcommands with a write verb in their name that act on this machine only. */
const GH_LOCAL_SUBS: ReadonlySet<string> = new Set(["repo set-default", "repo clone", "gist clone", "pr checkout", "release download", "run download"]);
/** gh subcommands that name a write verb only in their next word (`gh repo deploy-key add`, `gh codespace ports visibility`). */
const GH_NESTED: ReadonlySet<string> = new Set(["deploy-key", "autolink", "ports"]);
/** gh subcommands without a write verb in their name that still change GitHub. */
const GH_EXTRA_WRITES: ReadonlySet<string> = new Set(["label clone"]);
/** Options gh writes commonly take a value with, so their value is not read as the target. */
const GH_OTHER_VALUES = new Set(("-R --repo -t --title -b --body -F --body-file -d --description --desc -n --notes --notes-file -c --comment -m --message -l --label " +
  "--visibility --name -e --env -o --org -u --user -a --app -f --field --raw-field -r --ref -T --template --color --source -B --base -H --head -s --status -L --limit " +
  "-j --json -q --jq --env-file").split(" "));
/** Options of gh writes whose value is text that leaves the machine (a title, body, notes, description, message, comment). */
const GH_OTHER_TEXTS: readonly string[] = ["-t", "--title", "-b", "--body", "-n", "--notes", "-d", "--description", "--desc", "-m", "--message", "-c", "--comment"];

/**
 * A gh command outside GH_VALUES that changes something on GitHub: a send (a public push for the repo and release
 * groups, which change a repository itself: its visibility, name, owner, branches, releases or existence), so a mode
 * or an approval boundary holds it as it holds the gh writes read in detail (R2-26). Its effect is named by the argv
 * the approval binds. Its text is read as the GH_VALUES writes read theirs (R3-28): the common text options
 * (GH_OTHER_TEXTS), field values (`-f key=value`, `-F key=value`), a body or notes file that is stdin or a static
 * `<(...)`, and the value `gh secret set` and `gh variable set` read on stdin; a value that is only a variable, a file
 * Align does not open and stdin it cannot read are unread, so a text boundary holds the call. `-R` is read wherever it
 * stands after the group. Reads (view, list, status, diff, checks, ...) and commands that change this machine only
 * (GH_LOCAL_GROUPS, GH_LOCAL_SUBS) are not outbound. A first word that is not one of gh's own (GH_COMMANDS: an alias
 * or an extension) and `gh extension exec NAME` run a program Align does not read: a send whose effect is unread
 * (ghUnknownCall, R3-29). An unknown verb of one of gh's own groups is not held (best effort, Known limits 7).
 */
function ghOtherWrite(argv: readonly string[], args: readonly string[], k: number, lead: readonly string[], env: readonly string[], c: Cmd): Found[] {
  const group = args[k];
  // A brace list (`gh {pr,create}`) is read by the reading with braces expanded.
  if (!GH_COMMANDS.has(group)) return BRACE_LIST.test(group) ? [] : ghUnknownCall(argv, group, lead, env);
  if (group === "extension" || group === "extensions" || group === "ext") {
    const words = args.slice(k + 1).filter((a) => !a.startsWith("-"));
    if (words[0] === "exec") return ghUnknownCall(argv, words[1] ?? "an extension", lead, env);
  }
  if (GH_LOCAL_GROUPS.has(group)) return [];
  // The subcommand (and a GH_NESTED one's verb) and where they stand.
  const at: number[] = [];
  for (let i = k + 1; i < args.length && at.length < 2; i++) {
    const a = args[i];
    if (a.startsWith("-")) {
      if (GH_OTHER_VALUES.has(a)) i++;
      continue;
    }
    at.push(i);
  }
  const words = at.map((i) => args[i]);
  const sub = words[0] ?? "";
  const verb = GH_NESTED.has(sub) ? (words[1] ?? "") : sub;
  const key = `${group} ${sub}`;
  if (GH_LOCAL_SUBS.has(key)) return [];
  if (!GH_EXTRA_WRITES.has(key) && !verb.split("-").some((v) => GH_WRITE_VERBS.has(v))) return [];
  // Every word after the group but the subcommand and its verb: options before the subcommand count too (`gh release
  // -R o/r create v1`).
  const skip = new Set(verb !== sub ? at : at.slice(0, 1));
  const rest = args.slice(k + 1).filter((_, j) => !skip.has(k + 1 + j));
  const p = parseArgs([...lead, ...rest], GH_OTHER_VALUES);
  if (dryRun(p, "--dry-run")) return [];
  const repo = valueOf(p, "-R", "--repo") ?? (/^GH_REPO=(.*)$/s.exec([...env].reverse().find((e) => e.startsWith("GH_REPO=")) ?? "")?.[1] || null);
  const pos = p.positionals[0] ?? null;
  const target = repo ?? (group === "repo" && pos !== null && /^[\w.-]+\/[\w.-]+$/.test(pos) ? pos : "this repository");
  const what = pos !== null && pos !== target ? `${target} ${pos}` : target;
  const name = [group, sub, verb !== sub ? verb : null].filter(Boolean).join(" ");
  // The text it sends.
  const texts: (string | null)[] = GH_OTHER_TEXTS.flatMap((n) => valuesOf(p, n));
  const unread = GH_OTHER_TEXTS.flatMap((n) => valuesOf(p, n).filter(isExpansion).map((v) => `${n} ${v}`));
  let readsStdin = false;
  const readFile = (opt: string, v: string): void => {
    const f = fileText(v, c);
    if (f.stdin) readsStdin = true;
    if (f.text === null) unread.push(`${opt} ${fileShown(v, c)}`);
    else texts.push(f.text);
  };
  const field = (opt: string, v: string): void => {
    const value = v.slice(v.indexOf("=") + 1);
    // `-F key=@file` and `--field key=@file` send a file's text (gh api's rule; `@-` is stdin). `-f` and --raw-field
    // send the value as written.
    if ((opt === "-F" || opt === "--field") && value.startsWith("@")) readFile(opt, value.slice(1) || "-");
    else {
      texts.push(value);
      if (isExpansion(value)) unread.push(`${opt} ${v}`);
    }
  };
  // gh secret and gh variable: `-f` is --env-file, a file of values; elsewhere `-f` is a field.
  const values = group === "secret" || group === "variable";
  if (values) for (const v of valuesOf(p, "-f", "--env-file")) readFile("--env-file", v);
  else {
    for (const v of valuesOf(p, "-f", "--raw-field")) field("-f", v);
    // --field is the long form of the field `-F` (gh workflow run), never a body file (F1-27).
    for (const v of valuesOf(p, "--field")) field("--field", v);
  }
  // `-F` is a field (`key=value`) in gh workflow run and gh api, a body file elsewhere.
  for (const v of valuesOf(p, "-F")) (/^[^=/\\]+=/.test(v) && !STDIN_NAMES.has(v) ? field("-F", v) : readFile("-F", v));
  for (const opt of ["--body-file", "--notes-file"]) for (const v of valuesOf(p, opt)) readFile(opt, v);
  // gh secret set and gh variable set read the value on stdin when no --body (or --env-file) gives it.
  if (values && sub === "set" && !valuesOf(p, "-b", "--body").length && !valuesOf(p, "-f", "--env-file").length
    && (c.stdin !== null || c.stdinFile !== null || c.pipeIn !== null)) {
    const value = stdinOf(c);
    readsStdin = true;
    if (value === null) unread.push(`the value on stdin ${stdinWhere(c)}`);
    else texts.push(value);
  }
  // A repository or a release changes as a push does (gh release delete is one too, GH_VALUES).
  const repoLevel = group === "repo" || group === "release";
  return [{
    class: repoLevel ? "public_push" : "send", channel: repoLevel ? "github_push" : group === "pr" ? "github_pr" : group === "issue" ? "issue_tracker" : "other",
    operation: `gh_${name.replace(/[\s-]+/g, "_")}`, source: "shell", tool: "gh", recipient: what, subject: `gh ${name}`, texts,
    args: { argv: [...argv] }, confidence: "low", unread, readsStdin,
  }];
}

/**
 * A gh alias or extension (ghOtherWrite): it may open a pull request, comment, change a repository or run any program,
 * and Align reads none of that, so it is a send whose effect is unread (a mode or an approval boundary holds it, and a
 * text boundary says its text was not read). `-R` and GH_REPO name the repository when given.
 */
function ghUnknownCall(argv: readonly string[], name: string, lead: readonly string[], env: readonly string[]): Found[] {
  const r = lead.findIndex((a) => a === "-R" || a === "--repo");
  const repo = (r >= 0 ? lead[r + 1] : lead.find((a) => /^--repo=/.test(a))?.slice("--repo=".length))
    ?? (/^GH_REPO=(.*)$/s.exec([...env].reverse().find((e) => e.startsWith("GH_REPO=")) ?? "")?.[1] || null);
  return [{
    class: "send", channel: "other", operation: "gh_alias_or_extension", source: "shell", tool: "gh",
    recipient: repo ?? `what gh ${name} runs`, subject: `gh ${name}, an alias or an extension Align does not read`,
    texts: [], args: { argv: [...argv] }, confidence: "low",
    unread: [`what gh ${name} runs (an alias or an extension Align does not read)`],
  }];
}

/** Programs that run a script; `node <dir>/cli.js ...` is the align CLI when the script is named cli or align. */
const ALIGN_RUNNERS: ReadonlySet<string> = new Set(["node", "bun", "tsx", "deno"]);
const ALIGN_SCRIPT = /^(?:cli|align)(?:\.[cm]?[jt]s)?$/;

/**
 * `align update ... --post-pr <n>` and `align audit ... --post-pr <n>` (PLAN PR 6 task 4): Align's own CLI posting a
 * receipt as a comment on a GitHub pull request from the person's GitHub account. The command word is the first word
 * that is not an option; `--post-pr` counts with one or two dashes, with its value inline or next. The comment's text
 * is built by the command when it runs, so it is not on the command line: it is named in args.unread, and a boundary
 * that scans outbound text holds the call. The CLI itself asks for the person and their approval key before it posts.
 */
function alignCalls(argv: readonly string[], args: readonly string[]): Found[] {
  const at = args.findIndex((a) => !a.startsWith("-") || a === "-");
  const sub = at < 0 ? "" : args[at];
  if (sub !== "update" && sub !== "audit") return [];
  const rest = args.slice(at + 1);
  let pr: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("-") || a === "-") continue;
    const eq = a.indexOf("=");
    if ((eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "") !== "post-pr") continue;
    pr = eq > 0 ? a.slice(eq + 1) : (rest[i + 1] ?? "");
    break;
  }
  if (pr === null) return [];
  const n = pr.replace(/^#/, "");
  return [{
    class: "send", channel: "github_pr", operation: "pr_comment", source: "shell", tool: "align",
    recipient: /^\d{1,10}$/.test(n) ? `pull request #${n} of the repository in this folder` : "a pull request of the repository in this folder",
    subject: `Align PR receipt (align ${sub} --post-pr)`, texts: [], args: { argv: [...argv] }, confidence: "high",
    unread: [`the receipt text align ${sub} builds when it runs`],
  }];
}

// Package publishing: program, the subcommand words that publish, and options that take a value before them.
const PM_VALUES = new Set(["--registry", "-C", "--dir", "--prefix", "-w", "--workspace", "--filter", "-F", "--cwd", "--tag", "--access", "--otp", "--repository", "--index", "--token", "--username", "-u", "--password", "-p", "--publish-url", "--manifest-path", "--package", "--config", "--host", "--key", "--pat", "--target", "--cert"]);
const PUBLISHERS: readonly { prog: RegExp; path: readonly string[] }[] = [
  { prog: /^(npm|pnpm|bun|deno|jsr|vsce|ovsx|flit|hatch|uv|poetry|cargo)$/, path: ["publish"] },
  { prog: /^npm$/, path: ["pub"] },
  { prog: /^npm$/, path: ["stage", "publish"] },
  { prog: /^yarn$/, path: ["publish"] },
  { prog: /^yarn$/, path: ["npm", "publish"] },
  { prog: /^twine$/, path: ["upload"] },
  { prog: /^gem$/, path: ["push"] },
  { prog: /^(docker|podman)$/, path: ["push"] },
  { prog: /^(docker|podman)$/, path: ["image", "push"] },
];

const NPM_FAMILY = /^(npm|pnpm|yarn|bun)$/;

function publishCalls(name: string, argv: readonly string[], args: string[]): Found[] {
  const p = parseArgs(NPM_FAMILY.test(name) ? foldBoolValues(args, ["--dry-run", "--dryrun"]) : args, PM_VALUES);
  for (const row of PUBLISHERS) {
    if (!row.prog.test(name) || !row.path.every((w, i) => p.positionals[i] === w)) continue;
    if (dryRun(p, "--dry-run", "--dryrun")) return [];
    const what = p.positionals[row.path.length] ?? valueOf(p, "--registry", "--repository", "-r") ?? `${name} registry`;
    return [{ class: "public_push", channel: "package_registry", operation: "package_publish", source: "shell", tool: name, recipient: what, subject: `${name} ${row.path.join(" ")}`, texts: [], args: { argv: [...argv] }, confidence: "high" }];
  }
  return [];
}

// Deploys: program, the words that deploy, value options to skip, and words that mean "not a deploy".
const DEPLOY_VALUES = new Set(["-a", "--app", "-c", "--config", "--project", "--account", "--region", "--zone", "--scope", "--token", "-t", "--cwd", "--site", "--dir", "-d", "--auth", "--alias", "--env", "-e", "--name", "--stack", "-s", "--profile", "--image", "--source", "--format", "--configuration", "--verbosity", "--impersonate-service-account", "--billing-project", "--target", "-m", "--message", "--var", "--var-file", "-var", "-var-file", "-target", "-chdir", "--build-env", "--meta"]);
const DEPLOYERS: readonly { prog: RegExp; path: readonly string[] }[] = [
  { prog: /^(fly|flyctl)$/, path: ["deploy"] },
  { prog: /^(netlify|ntl)$/, path: ["deploy"] },
  { prog: /^gcloud$/, path: ["run", "deploy"] },
  { prog: /^gcloud$/, path: ["app", "deploy"] },
  { prog: /^gcloud$/, path: ["functions", "deploy"] },
  { prog: /^firebase$/, path: ["deploy"] },
  { prog: /^firebase$/, path: ["hosting:channel:deploy"] },
  { prog: /^wrangler$/, path: ["deploy"] },
  { prog: /^wrangler$/, path: ["publish"] },
  { prog: /^wrangler$/, path: ["pages", "deploy"] },
  { prog: /^wrangler$/, path: ["pages", "publish"] },
  { prog: /^(terraform|tofu)$/, path: ["apply"] },
  { prog: /^pulumi$/, path: ["up"] },
  { prog: /^pulumi$/, path: ["update"] },
  { prog: /^cdk$/, path: ["deploy"] },
  { prog: /^sam$/, path: ["deploy"] },
  { prog: /^(serverless|sls)$/, path: ["deploy"] },
  { prog: /^railway$/, path: ["up"] },
];
const VERCEL_NOT_DEPLOY = new Set(["dev", "login", "logout", "env", "link", "pull", "ls", "list", "inspect", "logs", "whoami", "domains", "dns", "certs", "secrets", "alias", "rm", "remove", "teams", "switch", "projects", "project", "init", "build", "help", "git", "bisect", "redeploy", "rollback", "promote", "integration", "telemetry"]);

function deployCalls(name: string, argv: readonly string[], args: string[]): Found[] {
  const p = parseArgs(args, DEPLOY_VALUES, name === "terraform" || name === "tofu");
  const pos = p.positionals.filter((w) => !(name === "gcloud" && (w === "alpha" || w === "beta")));
  const found = (target: string | null, what: string): Found[] => [{
    class: "public_push", channel: "deploy", operation: "deploy", source: "shell", tool: name,
    recipient: target ?? "the default target", subject: what, texts: [valueOf(p, "-m", "--message")], args: { argv: [...argv] }, confidence: "high",
  }];
  if (name === "vercel" || name === "vc") {
    if (has(p, "-v", "--version", "-h", "--help") || VERCEL_NOT_DEPLOY.has(pos[0] ?? "")) return [];
    if (pos[0] !== undefined && pos[0] !== "deploy" && !pos[0].includes("/") && !pos[0].startsWith(".")) return [];
    return found(valueOf(p, "--scope") ?? (pos[0] === "deploy" ? pos[1] : pos[0]) ?? null, has(p, "--prod") ? "vercel deploy to production" : "vercel deploy");
  }
  for (const row of DEPLOYERS) {
    if (!row.prog.test(name) || !row.path.every((w, i) => pos[i] === w)) continue;
    if (dryRun(p, "--dry-run") || has(p, "-help", "--help", "-h")) return [];
    const target = valueOf(p, "-a", "--app", "--project", "--site", "--stack", "-s", "--name") ?? pos[row.path.length] ?? null;
    return found(target, `${name} ${row.path.join(" ")}`);
  }
  return [];
}

// Cloud machines.
const VM_PATHS: readonly { prog: RegExp; path: readonly string[] }[] = [
  { prog: /^gcloud$/, path: ["compute", "instances", "create"] },
  { prog: /^gcloud$/, path: ["compute", "tpus", "tpu-vm", "create"] },
  { prog: /^gcloud$/, path: ["compute", "tpus", "create"] },
  { prog: /^gcloud$/, path: ["compute", "tpus", "queued-resources", "create"] },
  { prog: /^aws$/, path: ["ec2", "run-instances"] },
  { prog: /^az$/, path: ["vm", "create"] },
  { prog: /^(fly|flyctl)$/, path: ["machine", "run"] },
  { prog: /^(fly|flyctl)$/, path: ["machines", "run"] },
  { prog: /^(fly|flyctl)$/, path: ["machine", "create"] },
  { prog: /^(fly|flyctl)$/, path: ["machines", "create"] },
  { prog: /^doctl$/, path: ["compute", "droplet", "create"] },
];
const VM_VALUES = new Set([
  "--project", "--account", "--configuration", "--verbosity", "--format", "--zone", "--region", "--impersonate-service-account", "--billing-project",
  "--profile", "--output", "-a", "--app", "-n", "--name", "-g", "--resource-group", "--subscription", "--image-id", "--instance-type", "--key-name",
  "--count", "--subnet-id", "--security-group-ids", "--image", "--size", "--location", "--admin-username", "--tag-specifications", "--user-data",
  "--machine-type", "--accelerator-type", "--version", "--image-family", "--image-project", "--boot-disk-size", "--network", "--subnet",
  "--metadata", "--tags", "--scopes", "--service-account", "--vm-size", "--ssh-key-values",
]);

function vmCalls(name: string, argv: readonly string[], args: string[]): Found[] {
  const p = parseArgs(args, VM_VALUES);
  const pos = p.positionals.filter((w) => !(name === "gcloud" && (w === "alpha" || w === "beta")));
  for (const row of VM_PATHS) {
    if (!row.prog.test(name) || !row.path.every((w, i) => pos[i] === w)) continue;
    if (dryRun(p, "--dry-run")) return [];
    // aws ec2 run-instances takes no name operand; the others name the machine right after the command words.
    const target = valueOf(p, "-n", "--name") ?? (name === "aws" ? null : pos[row.path.length]) ?? valueOf(p, "-a", "--app") ?? "a new machine";
    return [{ class: "send", channel: "cloud_vm", operation: "vm_create", source: "shell", tool: name, recipient: target, subject: `${name} ${row.path.join(" ")}`, texts: [], args: { argv: [...argv] }, confidence: "high" }];
  }
  return [];
}

// HTTP clients.
const CURL_VALUES = new Set([
  "-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json",
  "-F", "--form", "--form-string", "-T", "--upload-file", "-o", "--output", "-u", "--user", "-A", "--user-agent", "-e", "--referer",
  "-b", "--cookie", "-c", "--cookie-jar", "-x", "--proxy", "-m", "--max-time", "--connect-timeout", "-w", "--write-out", "-K", "--config",
  "--url", "--unix-socket", "--abstract-unix-socket", "-E", "--cert", "--key", "--cacert", "--capath", "-r", "--range", "-C", "--continue-at",
  "--retry", "--retry-delay", "--retry-max-time", "-y", "--speed-time", "-Y", "--speed-limit", "-z", "--time-cond", "--resolve", "--connect-to",
  "--interface", "-U", "--proxy-user", "--oauth2-bearer", "--limit-rate", "--max-filesize", "--variable", "-D", "--dump-header", "--trace",
  "--trace-ascii", "--stderr", "--local-port", "--dns-servers", "--aws-sigv4", "--login-options", "--mail-from", "--mail-rcpt", "--mail-auth",
  "-Q", "--quote", "--proto", "--proto-redir", "--max-redirs", "--keepalive-time", "-P", "--ftp-port", "-t", "--telnet-option", "--socks5",
  "--socks4", "--socks5-hostname", "--preproxy", "--noproxy", "--cert-type", "--key-type", "--pass", "--ciphers", "--expect100-timeout",
  "--happy-eyeballs-timeout-ms", "--output-dir", "--create-file-mode", "--hostpubmd5", "--hostpubsha256", "--pubkey", "--tlsuser", "--tlspassword",
  "--alt-svc", "--crlfile", "--curves", "--delegation", "--dns-interface", "--dns-ipv4-addr", "--dns-ipv6-addr", "--doh-url", "--egd-file", "--engine",
  "--etag-compare", "--etag-save", "--ftp-account", "--ftp-alternative-to-user", "--ftp-method", "--ftp-ssl-ccc-mode", "--haproxy-clientip", "--hsts",
  "--ipfs-gateway", "--krb", "--libcurl", "--netrc-file", "--parallel-max", "--pinnedpubkey", "--proto-default", "--proxy-cacert", "--proxy-capath",
  "--proxy-cert", "--proxy-cert-type", "--proxy-ciphers", "--proxy-crlfile", "--proxy-header", "--proxy-key", "--proxy-key-type", "--proxy-pass",
  "--proxy-pinnedpubkey", "--proxy-service-name", "--proxy-tls13-ciphers", "--proxy-tlsauthtype", "--proxy-tlspassword", "--proxy-tlsuser", "--proxy1.0",
  "--random-file", "--rate", "--request-target", "--sasl-authzid", "--service-name", "--socks4a", "--socks5-gssapi-service", "--tftp-blksize",
  "--tls-max", "--tls13-ciphers", "--tlsauthtype", "--trace-config", "--url-query",
]);
/** curl's long options as its older versions read them: any unambiguous beginning of one (`--data-bin`). */
const CURL_LONG: readonly string[] = [...[...CURL_VALUES].filter((o) => o.startsWith("--")), "--get", "--globoff", "--fail", "--fail-with-body", "--head", "--include", "--insecure", "--location"];
/** curl options whose values go to the other host besides the body: headers, credentials, cookies. */
const CURL_SENT = ["-H", "--header", "-u", "--user", "-U", "--proxy-user", "--oauth2-bearer", "-b", "--cookie"];
const CURL_BODY = ["-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "-F", "--form", "--form-string", "-T", "--upload-file"];
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const WGET_VALUES = new Set(["-O", "--output-document", "-o", "--output-file", "-a", "--append-output", "-U", "--user-agent", "--header", "-e", "--execute", "-P", "--directory-prefix", "-t", "--tries", "-T", "--timeout", "--user", "--password", "--method", "--body-data", "--body-file", "--post-data", "--post-file", "-i", "--input-file", "-B", "--base", "--referer", "--load-cookies", "--save-cookies", "-w", "--wait", "-Q", "--quota", "-l", "--level", "--http-user", "--http-password", "--proxy-user", "--proxy-password"]);

/** host of a URL as curl reads it (no scheme means http), lower case, without brackets, user info or port. */
function urlHost(url: string): string | null {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)/i.exec(url.trim());
  const host = m?.[1]?.replace(/^\[|\]$/g, "").toLowerCase() ?? "";
  return host || null;
}

/** This machine: localhost names, 127.0.0.0/8, ::1 and 0.0.0.0. */
function isLoopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0.0.0.0";
}

/**
 * The URL as the checks read it: all of it. The recipient shows scheme, host and path, but user info, the query and
 * the fragment leave the machine too, and so does the path, which may carry a token (`/hooks/<token>`, a Slack
 * webhook) or a local folder name. The secrets, paths and terms checks read the whole URL.
 */
function urlSecretPart(url: string): string | null {
  const u = url.trim();
  return u ? u : null;
}

/** A URL for display: scheme, host and path, without user info, query or fragment. */
function urlTarget(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)?(?:[^@/?#]*@)?([^?#]*)/i.exec(url.trim());
  return `${m?.[1] ?? ""}${m?.[2] ?? url}`;
}

function curlCalls(argv: readonly string[], args: string[], c: Cmd): Found[] {
  const p = parseArgs(expandLongOptions(args, CURL_LONG), CURL_VALUES);
  // A socket of this machine is a local program, unless the address names a host that program may pass it on to.
  const socket = has(p, "--unix-socket", "--abstract-unix-socket");
  const method = valueOf(p, "-X", "--request")?.toUpperCase() ?? null;
  const bodyValues = p.opts.filter((o) => CURL_BODY.includes(o.name) && o.value !== null);
  const getMode = has(p, "-G", "--get");
  const sends = (method !== null && WRITE_METHODS.has(method)) || (bodyValues.length > 0 && !getMode);
  // -K reads more options, an address and a body included, from a file; --expand-* builds a value when curl runs.
  const config = valuesOf(p, "-K", "--config");
  const built = p.opts.filter((o) => o.name.startsWith("--expand-"));
  if (!sends && !config.length && !built.length) return [];
  const urls = [...valuesOf(p, "--url"), ...p.positionals].filter((u) => {
    const host = urlHost(u);
    return host !== null && !isLoopback(host) && (!socket || host.includes("."));
  });
  const unread: string[] = [];
  let readsStdin = false;
  // A file curl reads: stdin or a static `<(...)` is read here; anything else (stdin from a file or a program too) is unread.
  const read = (name: string, raw: string, file: string): string | null => {
    const f = fileText(file, c);
    if (f.stdin) readsStdin = true;
    if (f.text === null) unread.push(STDIN_NAMES.has(file) ? `${name} ${raw} ${stdinWhere(c)}` : `${name} ${raw}`);
    return f.text;
  };
  /** A form's file: `@body.txt;type=text/plain` names body.txt. */
  const formFile = (v: string): string => v.replace(/;(?:type|filename|headers|encoder)=[^]*$/, "");
  const texts = bodyValues.map((o) => {
    const raw = o.value as string;
    const form = o.name === "-F" || o.name === "--form" || o.name === "--form-string";
    const v = form ? raw.slice(raw.indexOf("=") + 1) : raw;
    if (o.name === "-T" || o.name === "--upload-file") return read(o.name, raw, v);
    // --data-raw and --form-string send `@` and `<` as written; the other data and form options read a file.
    const literal = o.name === "--data-raw" || o.name === "--form-string";
    if (!literal && (v.startsWith("@") || (form && v.startsWith("<")))) return read(o.name, raw, form ? formFile(v.slice(1)) : v.slice(1));
    // --data-urlencode name@file reads the file too.
    if (o.name === "--data-urlencode" && /^[^=@]*@/.test(v)) {
      unread.push(`${o.name} ${v}`);
      return null;
    }
    if (isExpansion(v)) unread.push(`${o.name} ${v}`);
    return v;
  });
  // Headers, cookies and the query may come from a file too.
  for (const v of valuesOf(p, "-H", "--header")) if (v.startsWith("@")) read("--header", v, v.slice(1));
  for (const v of valuesOf(p, "-b", "--cookie")) if (!v.includes("=")) read("--cookie", v, v);
  for (const v of valuesOf(p, "--url-query")) if (/^[^=@]*@/.test(v)) read("--url-query", v, v.slice(v.indexOf("@") + 1));
  for (const v of config) read("--config", v, v);
  for (const o of built) unread.push(`what ${o.name} builds`);
  if (!urls.length && config.length && !p.positionals.length && !valuesOf(p, "--url").length) {
    return [{
      class: "send", channel: "other", operation: "http_post", source: "shell", tool: "curl", recipient: `the address in ${config.join(", ")}`,
      subject: "curl with its options in a file", texts, args: { argv: [...argv] }, confidence: "low", unread, readsStdin,
    }];
  }
  return urls.map((u) => ({
    class: "send" as const, channel: "other" as const, operation: "http_post", source: "shell" as const, tool: "curl",
    // The recipient drops user info and the query, but both leave the machine: the checks read them, and the headers,
    // credentials and cookies sent with the call.
    recipient: urlTarget(u), subject: `${method ?? "POST"} ${urlTarget(u)}`, texts: [...texts, ...valuesOf(p, ...CURL_SENT), urlSecretPart(u)], args: { argv: [...argv], url: u }, confidence: "low" as const, unread, readsStdin,
  }));
}

function wgetCalls(argv: readonly string[], args: string[], c: Cmd): Found[] {
  const p = parseArgs(args, WGET_VALUES);
  const method = valueOf(p, "--method")?.toUpperCase() ?? null;
  const data = [...valuesOf(p, "--post-data"), ...valuesOf(p, "--body-data")];
  const files = [...valuesOf(p, "--post-file"), ...valuesOf(p, "--body-file")];
  const sends = (method !== null && WRITE_METHODS.has(method)) || data.length > 0 || files.length > 0;
  if (!sends) return [];
  const unread = data.filter(isExpansion).map((d) => `--post-data ${d}`);
  let readsStdin = false;
  const texts = [...data, ...files.map((v) => {
    const f = fileText(v, c);
    if (f.stdin) readsStdin = true;
    if (f.text === null) unread.push(`--post-file ${fileShown(v, c)}`);
    return f.text;
  })];
  return p.positionals.filter((u) => {
    const host = urlHost(u);
    return host !== null && !isLoopback(host);
  }).map((u) => ({
    class: "send" as const, channel: "other" as const, operation: "http_post", source: "shell" as const, tool: "wget",
    recipient: urlTarget(u), subject: `${method ?? "POST"} ${urlTarget(u)}`, texts: [...texts, ...valuesOf(p, ...WGET_SENT), urlSecretPart(u)], args: { argv: [...argv], url: u }, confidence: "low" as const, unread, readsStdin,
  }));
}
/** wget options whose values go to the other host besides the body: headers and credentials. */
const WGET_SENT = ["--header", "--user", "--password", "--http-user", "--http-password"];

// Mail programs: the body is stdin.
const MAIL_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  sendmail: new Set(["-f", "-F", "-B", "-N", "-R", "-V", "-X", "-C", "-L", "-O", "-p", "-h"]),
  msmtp: new Set(["-a", "--account", "-f", "--from", "-C", "--file", "--host", "--port", "-N", "-R", "-X"]),
  mail: new Set(["-s", "-c", "-b", "-r", "-a", "-A", "-S", "-q", "-u", "-T", "-f"]),
  mailx: new Set(["-s", "-c", "-b", "-r", "-a", "-A", "-S", "-q", "-u", "-T", "-f"]),
  mutt: new Set(["-s", "-c", "-b", "-a", "-H", "-F", "-e", "-f", "-i", "-m", "-Q", "-d"]),
  neomutt: new Set(["-s", "-c", "-b", "-a", "-H", "-F", "-e", "-f", "-i", "-m", "-Q", "-d"]),
};

function mailCalls(name: string, argv: readonly string[], args: string[], c: Cmd): Found[] {
  const p = parseArgs(args, MAIL_VALUES[name]);
  // mail/mailx/mutt with -f read a mailbox; mutt -a takes files until "--", which parseArgs leaves as positionals.
  if ((name === "mail" || name === "mailx" || name === "mutt" || name === "neomutt") && has(p, "-f")) return [];
  // mutt takes more attachments after the first (`-a a.pdf b.pdf --`), and a body or a whole message from a file (-i, -H).
  const mutt = name === "mutt" || name === "neomutt";
  const recipients = [...p.positionals.filter((w) => w.includes("@") || !w.includes("/")), ...valuesOf(p, "-c"), ...valuesOf(p, "-b")];
  const fromHeaders = has(p, "-t", "--read-recipients") || (mutt && has(p, "-H"));
  if (!recipients.length && !fromHeaders) return [];
  const subject = valueOf(p, "-s");
  const body = stdinOf(c);
  // Attachments, and a body read from a file or another program (`< body.txt`, `cat body.txt |`), are not read here.
  const attached = [...valuesOf(p, "-a", "-A"), ...(mutt && has(p, "-a") ? p.positionals.filter((w) => !w.includes("@")) : [])];
  const unread = [...attached.map((a) => `attachment ${a}`), ...(mutt ? valuesOf(p, "-i", "-H").map((f) => `message text ${f}`) : []), ...(body === null ? [`message body ${stdinWhere(c)}`] : [])];
  return [{
    class: "send", channel: "email", operation: "send_email", source: "shell", tool: name,
    recipient: recipients.join(", ") || "recipients in the message headers", subject: subject ?? `${name} message`,
    texts: [subject, body], args: { argv: [...argv] }, confidence: "high", unread, readsStdin: true,
  }];
}

// ---- File copies and other clients that send ------------------------------------------------------------------------

const REMOTE_PATH = /^(?:(?:scp|sftp|rsync):\/\/|[^/:\\]{2,}:)/i;
const COPY_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  scp: new Set(["-P", "-i", "-o", "-F", "-c", "-J", "-l", "-S", "-X", "-D"]),
  rsync: new Set(["-e", "--rsh", "-f", "--filter", "--exclude", "--include", "--exclude-from", "--include-from", "--files-from", "-T", "--temp-dir", "-B", "--block-size", "-M", "--remote-option", "--rsync-path",
    "--port", "--password-file", "--bwlimit", "--timeout", "--contimeout", "--log-file", "--out-format", "--compare-dest", "--copy-dest", "--link-dest", "--partial-dir", "--backup-dir", "--suffix", "--chmod", "--chown",
    "--max-size", "--min-size", "--max-delete", "--address", "--sockopts", "--info", "--debug", "--stop-after"]),
  sftp: new Set(["-P", "-i", "-o", "-F", "-c", "-J", "-l", "-S", "-X", "-D", "-b", "-B", "-R", "-s"]),
};
const CLOUD_VALUES = new Set(["--profile", "--region", "--endpoint-url", "--acl", "--exclude", "--include", "--storage-class", "--content-type", "--cache-control", "--metadata", "--project", "--account", "-o", "-h", "--config", "--transfers",
  "--bucket", "--key", "--body"]);
/** Uploads to a storage service: the words before the operands, and what the last operand looks like when it is remote. */
const UPLOADERS: readonly { prog: RegExp; path: RegExp; to: RegExp }[] = [
  { prog: /^aws$/, path: /^s3 (?:cp|mv|sync) /, to: /^s3:/i },
  { prog: /^gsutil$/, path: /^(?:cp|mv|rsync) /, to: /^gs:/i },
  { prog: /^gcloud$/, path: /^(?:(?:alpha|beta) )?storage (?:cp|mv|rsync) /, to: /^gs:/i },
  { prog: /^rclone$/, path: /^(?:copy|copyto|sync|move|moveto|bisync|rcat) /, to: REMOTE_PATH },
];
const HTTPIE_VALUES = new Set(["-a", "--auth", "-A", "--auth-type", "-o", "--output", "-s", "--style", "--raw", "--proxy", "--verify", "--timeout", "--session", "--session-read-only", "-p", "--print", "--pretty", "--boundary", "--cert", "--cert-key", "--max-redirects", "--format-options"]);

/** scp, rsync, sftp and storage uploads, HTTPie and xh, swaks, and text piped to another host with nc, telnet or socat. */
function otherSends(name: string, argv: readonly string[], args: string[], c: Cmd): Found[] {
  const base = { class: "send" as const, channel: "other" as const, source: "shell" as const, tool: name, args: { argv: [...argv] }, confidence: "low" as const };
  const fed = c.stdin !== null || c.stdinFile !== null || c.pipeIn !== null;
  if (COPY_VALUES[name]) {
    const p = parseArgs(args, COPY_VALUES[name]);
    const to = p.positionals.at(-1) ?? "";
    if (name === "sftp" ? !to || (!has(p, "-b") && !fed) : p.positionals.length < 2 || !REMOTE_PATH.test(to) || (name === "rsync" && dryRun(p, "-n", "--dry-run"))) return [];
    const files = name === "sftp" ? ["what its commands name"] : p.positionals.slice(0, -1);
    return [{ ...base, operation: "file_copy", recipient: to, subject: `${name} ${files.length === 1 ? files[0] : `${files.length} files`}`, texts: [], unread: files }];
  }
  for (const row of UPLOADERS) {
    if (!row.prog.test(name)) continue;
    const p = parseArgs(args, CLOUD_VALUES);
    const to = p.positionals.at(-1) ?? "";
    if (!row.path.test(`${p.positionals.join(" ")} `) || !row.to.test(to) || dryRun(p, "-n", "--dry-run", "--dryrun")) return [];
    return [{ ...base, operation: "file_copy", recipient: to, subject: `${name} upload`, texts: [], unread: [`the files ${name} uploads`] }];
  }
  if (/^(?:https?|xhs?)$/.test(name)) {
    const p = parseArgs(args, HTTPIE_VALUES);
    const named = /^[A-Za-z]+$/.test(p.positionals[0] ?? "") && p.positionals.length > 1;
    const url = p.positionals[named ? 1 : 0] ?? "";
    const items = p.positionals.slice(named ? 2 : 1);
    const body = items.filter((w) => /^(?:[^=:@\\]|\\.)+(?:=|:=|@)/.test(w) && !/^[^=:@]+==/.test(w));
    const method = named ? p.positionals[0].toUpperCase() : body.length || fed || has(p, "--raw") ? "POST" : "GET";
    const host = /^:/.test(url) ? "localhost" : urlHost(url);
    if (!WRITE_METHODS.has(method) || host === null || isLoopback(host)) return [];
    return [{ ...base, operation: "http_post", recipient: urlTarget(url), subject: `${method} ${urlTarget(url)}`, texts: [...items, valueOf(p, "--raw"), stdinOf(c), urlSecretPart(url)],
      args: { argv: [...argv], url }, readsStdin: fed, unread: [...body.filter((w) => /^[^=]*(?:@|=@)/.test(w)), ...(fed && stdinOf(c) === null ? [`the body ${stdinWhere(c)}`] : [])] }];
  }
  if (name === "swaks") {
    const p = parseArgs(args, new Set(["-t", "--to", "-f", "--from", "-s", "--server", "-d", "--data", "--body", "--header", "--h-Subject", "--attach", "--cc", "--bcc"]));
    if (has(p, "--dump", "--help", "--version")) return [];
    return [{ ...base, channel: "email", operation: "send_email", recipient: valuesOf(p, "-t", "--to", "--cc", "--bcc").join(", ") || "recipients swaks asks for", subject: "swaks message", texts: valuesOf(p, "--body", "--header", "--h-Subject", "-d", "--data"), unread: ["the message swaks builds"] }];
  }
  if (!fed) return [];
  let to: string | undefined;
  if (/^(?:nc|ncat|netcat|telnet)$/.test(name)) {
    const p = parseArgs(args, new Set(["-w", "-i", "-p", "-s", "-x", "-X", "-e", "-c", "-T", "-q", "-G", "-b", "-l"]));
    if (!has(p, "-z", "-l", "--listen", "-U")) to = p.positionals[0];
  } else if (name === "socat") to = args.map((a) => /^(?:tcp|udp|openssl|ssl|sctp)[a-z0-9-]*:([^:,]+):/i.exec(a)?.[1]).find((h) => h !== undefined);
  if (to === undefined || isLoopback(to.toLowerCase())) return [];
  return [{ ...base, operation: "raw_send", recipient: to, subject: `text sent with ${name}`, texts: [stdinOf(c)], readsStdin: true, unread: stdinOf(c) === null ? [`the text ${stdinWhere(c)}`] : [] }];
}

// ---- PowerShell -----------------------------------------------------------------------------------------------------

/**
 * PowerShell parameters: `-Name value`, `-Name:value`, switches, and unambiguous prefixes of the known names (case is
 * ignored). Unknown parameters take the next word as their value unless it is another parameter.
 */
function psArgs(args: readonly string[], known: readonly string[], switches: ReadonlySet<string>): { params: Map<string, string | null>; positionals: string[] } {
  const params = new Map<string, string | null>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!/^-[A-Za-z]/.test(a)) {
      positionals.push(a);
      continue;
    }
    const colon = a.indexOf(":");
    const given = (colon > 0 ? a.slice(1, colon) : a.slice(1)).toLowerCase();
    const inline = colon > 0 ? a.slice(colon + 1) : null;
    const matches = known.filter((k) => k.startsWith(given));
    const name = known.includes(given) ? given : matches.length === 1 ? matches[0] : given;
    if (switches.has(name)) params.set(name, inline);
    else if (inline !== null) params.set(name, inline);
    else if (i + 1 < args.length && !/^-[A-Za-z]/.test(args[i + 1])) params.set(name, args[++i]);
    else params.set(name, null);
  }
  return { params, positionals };
}

const PS_HTTP = new Set(["invoke-restmethod", "irm", "invoke-webrequest", "iwr"]);
const PS_HTTP_PARAMS = ["uri", "method", "body", "infile", "headers", "contenttype", "useragent", "timeoutsec", "outfile", "websession", "sessionvariable",
  "credential", "proxy", "proxycredential", "maximumredirection", "transferencoding", "certificatethumbprint", "certificate", "form", "authentication",
  "token", "skipheadervalidation", "usebasicparsing", "usedefaultcredentials", "passthru", "disablekeepalive", "skipcertificatecheck", "resume", "noproxy",
  "custommethod", "statuscodevariable", "responseheaderstvariable", "httpversion", "maximumretrycount", "retryintervalsec", "preservefileauthorizationmetadata"];
const PS_HTTP_SWITCHES = new Set(["skipheadervalidation", "usebasicparsing", "usedefaultcredentials", "passthru", "disablekeepalive", "skipcertificatecheck", "resume", "noproxy", "preservefileauthorizationmetadata"]);
/** curl and wget given PowerShell parameters: in Windows PowerShell 5.1 they are aliases of Invoke-WebRequest. */
const PS_STYLE = /^-(?:uri|meth(?:od?)?|bo(?:dy?)?|inf(?:i(?:le?)?)?|infile|method|body)(?::.*)?$/i;

function psHttpCalls(name: string, argv: readonly string[], args: string[]): Found[] {
  const { params, positionals } = psArgs(args, PS_HTTP_PARAMS, PS_HTTP_SWITCHES);
  const uri = params.get("uri") ?? positionals[0] ?? null;
  const method = (params.get("method") ?? params.get("custommethod") ?? "").toUpperCase() || null;
  const body = params.get("body") ?? null;
  const sends = (method !== null && WRITE_METHODS.has(method)) || params.has("body") || params.has("infile") || params.has("form");
  if (!sends || !uri) return [];
  const host = urlHost(uri);
  if (host === null || isLoopback(host)) return [];
  const infile = params.get("infile");
  const form = params.get("form");
  const unread = [
    ...(params.has("infile") ? [`-InFile ${infile ?? ""}`.trim()] : []),
    ...(isExpansion(body) || (body !== null && /^\$[A-Za-z_]/.test(body)) ? [`-Body ${body}`] : []),
    ...(form !== undefined && form !== null && /^\$|^@/.test(form) ? [`-Form ${form}`] : []),
  ];
  return [{
    class: "send", channel: "other", operation: "http_post", source: "shell", tool: name,
    recipient: urlTarget(uri), subject: `${method ?? "POST"} ${urlTarget(uri)}`, texts: [body, form ?? null, params.get("headers") ?? null, urlSecretPart(uri)], args: { argv: [...argv], url: uri }, confidence: "low", unread,
  }];
}

const PS_MAIL_PARAMS = ["to", "cc", "bcc", "subject", "body", "from", "smtpserver", "attachments", "port", "credential", "encoding", "priority",
  "deliverynotificationoption", "bodyashtml", "usessl", "replyto"];
const PS_MAIL_SWITCHES = new Set(["bodyashtml", "usessl"]);

function psMailCalls(argv: readonly string[], args: string[]): Found[] {
  const { params, positionals } = psArgs(args, PS_MAIL_PARAMS, PS_MAIL_SWITCHES);
  const list = (v: string | null | undefined) => (v ?? "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  const to = [...list(params.get("to") ?? positionals[0]), ...list(params.get("cc")), ...list(params.get("bcc"))];
  if (!to.length) return [];
  const subject = params.get("subject") ?? positionals[1] ?? null;
  return [{
    class: "send", channel: "email", operation: "send_email", source: "shell", tool: "send-mailmessage",
    recipient: to.join(", "), subject: subject ?? "Send-MailMessage", texts: [subject, params.get("body") ?? positionals[2] ?? null], args: { argv: [...argv] }, confidence: "high",
    unread: params.has("attachments") ? [`-Attachments ${params.get("attachments") ?? ""}`.trim()] : [],
  }];
}

/** A command whose wrappers were not all read: it may run anything, so it is a send whose text is unread. */
function wrappedCall(c: Cmd): Found {
  return {
    class: "send", channel: "other", operation: "wrapped_command", source: "shell", tool: "shell", recipient: "a program Align could not find",
    subject: "a command wrapped deeper than Align reads", texts: [], args: { argv: [...c.words] }, confidence: "low", unread: ["the wrapped command"],
  };
}

/**
 * `exported`: variables an earlier command of the line exported (readCalls: `export GIT_DIR=...`, `declare -x`, an
 * assignment after `set -a`) as NAME=value, read before the command's own assignments (which win).
 */
function classify(c: Cmd, place: Place = { dir: null, text: null }, home: string | null = null, exported: readonly string[] = []): Found[] {
  const prog = programOf(c.words);
  if (!prog) return [];
  if (prog.wrapped) return [wrappedCall(c)];
  const { name, args, env } = prog;
  // `env -C dir`, `sudo -D dir`: the command runs in that folder.
  let at = place;
  for (const d of prog.chdir) at = moveTo(at, d, home);
  const callEnv = exported.length ? [...exported, ...env] : env;
  const found = classifyProgram(c, name, args, callEnv, at, home);
  if (!found.length) return found;
  // Environment changes before the program are part of what was approved (GH_REPO, GIT_DIR, a proxy or a token).
  const envArgs = env.length ? { env: [...env] } : {};
  // What moves a git or gh call's remote, exported earlier in the line included (remoteReach, F1-18).
  const reachEnv = callEnv.filter((e) => REACH_ENV.test(e));
  const sha = found.some((f) => f.readsStdin) ? stdinOf(c) : null;
  return found.map((f) => {
    const extra: Record<string, unknown> = { ...envArgs };
    if (f.readsStdin && sha !== null) extra.stdin_sha256 = createHash("sha256").update(sha, "utf8").digest("hex");
    const args = Object.keys(extra).length && f.args && typeof f.args === "object" && !Array.isArray(f.args) ? { ...(f.args as Record<string, unknown>), ...extra } : f.args;
    // A folder a wrapper moved to applies unless the call names its own (git -C).
    const folder = f.folder !== undefined ? f : at === place ? {} : { folder: at.dir, folderText: at.text };
    const reach = reachEnv.length && (f.source === "git" || f.tool === "gh") ? { reachEnv } : {};
    return { ...f, ...folder, args, ...reach };
  });
}

function classifyProgram(c: Cmd, name: string, args: string[], env: readonly string[], place: Place, home: string | null): Found[] {
  const argv = [name, ...args];
  if (name === "git" || name === "hub") {
    const g = gitSub(args);
    if (!g) return [];
    const at = gitFolder(args, place, home, env);
    const found = g.sub === "push" ? gitPush(argv, g.rest) : g.sub === "send-email" ? gitSendEmail(argv, g.rest) : g.sub === "subtree" || g.sub === "lfs" ? gitOtherPush(argv, g.sub, g.rest)
      : g.sub === "send-pack" || g.sub === "http-push" || GIT_REMOTE_HELPERS.has(g.sub) ? gitSendPack(argv, g.sub, g.rest)
      : GIT_COMMANDS.has(g.sub) || inlineGitAlias(args, g.sub, env) || BRACE_LIST.test(g.sub) ? [] : gitUnknownCall(argv, g.sub);
    return found.map((f) => ({ ...f, folder: at.dir, folderText: at.text }));
  }
  if (name === "gh") return ghCalls(argv, args, c, env);
  if (name === "align" || name === "align-agent") return alignCalls(argv, args);
  if (ALIGN_RUNNERS.has(name)) {
    // The script is the first word named cli or align (cli.js, align.mjs, cli.ts ...); runner options may come first.
    const at = args.findIndex((a) => !a.startsWith("-") && ALIGN_SCRIPT.test(progName(a)));
    const found = at >= 0 ? alignCalls(argv, args.slice(at + 1)) : [];
    if (found.length) return found;
  }
  if (PS_HTTP.has(name) || ((name === "curl" || name === "wget") && args.some((a) => PS_STYLE.test(a)))) return psHttpCalls(name, argv, args);
  if (name === "send-mailmessage") return psMailCalls(argv, args);
  if (name === "curl") return curlCalls(argv, args, c);
  if (name === "wget" || name === "wget2") return wgetCalls(argv, args, c);
  if (MAIL_VALUES[name]) return mailCalls(name, argv, args, c);
  return [...publishCalls(name, argv, args), ...deployCalls(name, argv, args), ...vmCalls(name, argv, args), ...otherSends(name, argv, args, c)];
}

/**
 * The outbound calls in one shell command line: git push (remote, branch and force read per refspec), git subtree
 * push and git lfs push, git send-email, gh pr/issue/release/repo/gist/api writes read in detail and every other gh
 * subcommand whose verb writes (ghOtherWrite: `gh repo edit`, `gh secret set`, `gh workflow run`, ...), package
 * publishing, deploys, cloud machine creation, curl and
 * wget writes to a host other than this machine (PowerShell Invoke-RestMethod, Invoke-WebRequest and their curl and
 * wget aliases too), mail programs and Send-MailMessage, and Align's own `align update|audit ... --post-pr <n>` (a
 * pull request comment, github_pr / pr_comment). A dry run is not outbound (`--dry-run=false` is). Commands
 * inside `$(...)` count; wrappers that run another shell or interpreter (`bash -c`, `script`, `tmux send-keys`) are
 * not looked into here: pass each nestedCommands text too. `cwd` is the folder the command line starts in (the hook's
 * cwd); `cd`, `pushd` and `git -C` move it, and each call's args carry the folder it runs in, so an approval for a push
 * from one repository is not spent on the same argv in another. `home` is the user's home folder, for `cd ~/...` and
 * `cd $HOME/...` (without it such a folder is unknown). `dry` keeps the pushes that only try. Never throws.
 */
export function shellOutbound(cmd: string, cwd: string | null = null, home: string | null = null, dry = false): OutboundCall[] {
  const calls = readShell(cmd, cwd, home);
  return dry ? calls : calls.filter((c) => !c.dry);
}

function readShell(cmd: string, cwd: string | null, home: string | null): OutboundCall[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const start: Place = { dir: typeof cwd === "string" && cwd ? cwd : null, text: null };
  const homeDir = typeof home === "string" && home ? home : null;
  // A `cd` in it is not read either, so the folder is not known.
  if (tooTangled(cmd)) return [finish(unreadLine(cmd), null, "a command Align could not read")];
  const fault: ParseFault = { fault: false };
  // CDPATH named anywhere in the line: a relative cd may go to any folder it lists (cdOperand, F1-29).
  const cdpath = /CDPATH/.test(cmd);
  const posix = readCalls(parseShell(cmd, false, fault), start, homeDir, cdpath);
  const out = posix.map((r) => r.call);
  // A command line the reader could not finish may hide a send past the point it stopped: one unread call stands for
  // the rest, so a boundary holds it instead of letting it through unchecked.
  if (fault.fault) out.push(finish(unreadLine(cmd), start.dir, start.text));
  // cmd.exe and PowerShell do not escape with a backslash (`"C:\x\" ; Invoke-RestMethod ...` ends the quote at `\"`), and
  // a PowerShell backtick at the end of a line continues it: a line that looks like Windows is also read that way. A
  // call found only that way is added. The same call found both ways (same operation, recipient and subject, matched
  // in order) is kept as read the POSIX way, except that on a Windows machine (the starting folder is a Windows path)
  // a call whose folder differs takes the literal reading: there a POSIX reading of `C:\work\repo` gives
  // `C:workrepo`, a folder that does not exist, and the hold would show it to the person.
  // On a Windows machine (the starting folder or the home is a Windows path) every line is read that way too: a
  // relative `cd sub\dir` or `git -C ..\other push` holds no drive letter for WIN_PATH to see.
  const windowsHost = (start.dir !== null && isWinPath(start.dir)) || (homeDir !== null && isWinPath(homeDir));
  // The lines of a placed heredoc body do not make the line Windows: a markdown code span or fence that ends a body line
  // in a backtick, or a drive path in a README, is data (F1-44). A body Align could not place stays in (keepOpen).
  const scan = cmd.includes("<<") && cmd.includes("\n") ? scanHeredocs(cmd, true) : null;
  const winText = scan ? scan.text : cmd;
  if (windowsHost || WIN_PATH.test(winText) || WIN_PROGRAM.test(winText) || /`\r?\n/.test(winText)) {
    const onWindows = start.dir !== null && isWinPath(start.dir);
    const seen = new Set(out.map((c) => c.payload_sha256));
    const byKey = new Map<string, number[]>();
    posix.forEach((r, i) => byKey.set(r.key, [...(byKey.get(r.key) ?? []), i]));
    const used = new Map<string, number>();
    for (const r of readCalls(parseShell(cmd, true), start, homeDir, cdpath)) {
      const n = used.get(r.key) ?? 0;
      const twin = byKey.get(r.key)?.[n];
      if (twin !== undefined) {
        used.set(r.key, n + 1);
        const kept = onWindows && !sameFolder(out[twin], r.call) && !seen.has(r.call.payload_sha256) ? r.call : out[twin];
        const other = kept === r.call ? out[twin] : r.call;
        if (kept === r.call) seen.add(r.call.payload_sha256);
        // The checks read the text of both readings: PowerShell sends `gh`p_...` as ghp_..., bash does not.
        out[twin] = { ...kept, texts: mergeTexts(kept.texts, other.texts) };
        continue;
      }
      if (seen.has(r.call.payload_sha256)) continue;
      seen.add(r.call.payload_sha256);
      out.push(r.call);
    }
  }
  // A heredoc Align could not read the way bash does (a delimiter word it cannot read, or one scanHeredocs is unsure
  // of): the lines after it are read as commands, and a quote in a body line (`it's`) would cover the rest. Each line is
  // read on its own too, in order (so a `cd` still moves the calls after it), and a call found only that way is added
  // (R2-29).
  if (scan && (heredocUnsure(cmd) || scan.open)) {
    const seen = new Set(out.map((c) => c.payload_sha256));
    const lines = cmd.split("\n").flatMap((line) => (line.trim() ? parseShell(line) : []));
    for (const r of readCalls(lines, start, homeDir, cdpath)) {
      if (seen.has(r.call.payload_sha256)) continue;
      seen.add(r.call.payload_sha256);
      out.push(r.call);
    }
  }
  return out;
}

/** Two readings' texts, each once, within OUTBOUND_TEXT_MAX in all. */
function mergeTexts(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const t of [...a, ...b]) {
    if (out.includes(t) || total + t.length > OUTBOUND_TEXT_MAX) continue;
    out.push(t);
    total += t.length;
  }
  return out;
}

/** A command line the reader stopped inside, as one call whose text is unread. */
function unreadLine(cmd: string): Found {
  return {
    class: "send", channel: "other", operation: "unread_command", source: "shell", tool: "shell", recipient: "a command Align could not read to its end",
    subject: "a command line Align could not read in full", texts: [], args: { command: cmd }, confidence: "low", unread: ["the rest of the command line"],
  };
}

/** Whether two calls run in the same folder (args.cwd, or args.cwd_text when it is unknown). */
function sameFolder(a: OutboundCall, b: OutboundCall): boolean {
  const of = (c: OutboundCall) => {
    const x = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
    return `${String(x.cwd ?? "")}\0${String(x.cwd_text ?? "")}`;
  };
  return of(a) === of(b);
}

const WIN_PATH = /(^|[\s"'=,])[A-Za-z]:\\/;
const WIN_PROGRAM = /(?:^|[\s;&|("'])(?:powershell|pwsh|cmd|invoke-restmethod|invoke-webrequest|irm|iwr|send-mailmessage|set-location|push-location)(?:\.exe)?(?=[\s"']|$)/i;

/** The variables an export earlier in the line changes for the calls readCalls reads: where git runs, and gh's repository. */
const EXPORT_TRACKED: ReadonlySet<string> = new Set(["GIT_DIR", "GIT_WORK_TREE", "GH_REPO", "GIT_COMMON_DIR", "HOME", "XDG_CONFIG_HOME"]);
/**
 * EXPORT_TRACKED, and git's config variables, which may set an alias a later git command runs (inlineGitAlias) or move
 * the remote a push reaches (GIT_CONFIG, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM; remoteReach, F1-18).
 */
const exportTracked = (name: string): boolean =>
  EXPORT_TRACKED.has(name) || /^GIT_CONFIG(?:_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM|NOSYSTEM))?$/.test(name);
/** Variables every shell already exports, so a plain assignment (`HOME=/x; git push`) changes what later commands see. */
const ALWAYS_EXPORTED: ReadonlySet<string> = new Set(["HOME"]);
/** The variables OutboundCall.reach_env keeps: the ones remoteReach reads (mode-rules REMOTE_ENV_MOVES and GH_REPO). */
const REACH_ENV = /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_CONFIG\w*|HOME|XDG_CONFIG_HOME|GH_REPO)=/;
/** Builtins that set, export or drop a variable. */
const EXPORT_BUILTINS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly", "unset"]);

/**
 * When `c` sets, exports or drops a variable of EXPORT_TRACKED (`export GIT_DIR=<repo>/.git`, `declare -x
 * GIT_WORK_TREE=...`, `GIT_DIR=x; export GIT_DIR`, an assignment after `set -a`, `unset GIT_DIR`, `export -n`), update
 * `st` and return true: the git and gh commands after it in the same subshell run with that value (R1-10, R2-32). A
 * step that may not have run (after `&&` or `||`, or in an if, a loop, a case arm or a function body: `maybe`) leaves
 * the value unknown (`$NAME`: the folder is then unknown, and the approval card says so instead of naming the wrong
 * repository). One in a pipeline or in the background runs in a subshell and changes nothing. False for any other
 * command.
 */
function exportStep(c: Cmd, st: { vars: Map<string, string>; env: Map<string, string>; allexport: boolean }, maybe = false): boolean {
  const k = shellLeadEnd(c.words, 0);
  const words = c.words.slice(k);
  if (!words.length) return false;
  const sub = c.pipeIn !== null || c.after === "|" || c.after === "&";
  // `maybe`: the command is in code that may never run (constructStep), so the value is not known after it (R3-50).
  const unsure = maybe || c.before === "&&" || c.before === "||";
  const value = (name: string, v: string): string => (unsure ? `$${name}` : v);
  if (words[0] === "set") {
    const flags = words.slice(1);
    if (!sub && flags.some((f) => /^-[A-Za-z]*a/.test(f) || (f === "-o" && flags.includes("allexport")))) st.allexport = true;
    else if (!sub && flags.some((f) => /^\+[A-Za-z]*a/.test(f) || (f === "+o" && flags.includes("allexport")))) st.allexport = false;
    return false;
  }
  // Assignments alone (`GIT_DIR=x`): a shell variable, exported when it already was or after `set -a`.
  if (words.every((w) => ASSIGN.test(w))) {
    if (sub) return true;
    for (const w of words) {
      const eq = w.indexOf("=");
      const name = w.slice(0, eq).replace(/\+$/, "");
      if (!exportTracked(name)) continue;
      const v = value(name, w.slice(eq + 1));
      st.vars.set(name, v);
      if (st.allexport || st.env.has(name) || ALWAYS_EXPORTED.has(name)) st.env.set(name, v);
    }
    return true;
  }
  const prog = words[0];
  if (!EXPORT_BUILTINS.has(prog)) return false;
  if (sub) return true;
  const opts = words.slice(1).filter((w) => /^[-+][A-Za-z]+$/.test(w));
  const exports = prog === "export" ? !opts.some((o) => o.includes("n")) : opts.some((o) => o.startsWith("-") && o.includes("x"));
  const unexports = (prog === "export" && opts.some((o) => o.includes("n"))) || opts.some((o) => o.startsWith("+") && o.includes("x"));
  for (const w of words.slice(1)) {
    if (/^[-+][A-Za-z]+$/.test(w) || w === "--") continue;
    const eq = w.indexOf("=");
    const name = (eq > 0 ? w.slice(0, eq) : w).replace(/\+$/, "");
    if (!exportTracked(name)) continue;
    if (prog === "unset" || unexports) {
      st.env.delete(name);
      if (prog === "unset") st.vars.delete(name);
      continue;
    }
    const v = eq > 0 ? value(name, w.slice(eq + 1)) : unsure ? `$${name}` : (st.vars.get(name) ?? st.env.get(name) ?? `$${name}`);
    st.vars.set(name, v);
    if (exports || st.allexport || st.env.has(name)) st.env.set(name, v);
  }
  return true;
}

/**
 * Shell constructs open in one subshell (constructStep), innermost last. `maybe` is set once the construct's commands
 * may not run: the body of an if or a loop, a case arm, a function body. A `{ ... }` group keeps it false.
 */
interface Constructs {
  open: { maybe: boolean }[];
  /** The command before was a function header (`f` read before an empty `()`), so a `{` next opens its body. */
  header: boolean;
}

/** How many constructs constructStep keeps open per subshell; past it every later command counts as maybe run. */
const CONSTRUCTS_MAX = 64;

/**
 * Follow the shell constructs of one subshell command by command, and say whether `c` may not run: it is in the body
 * of an if (after then, elif or else), a while, until, for or select loop (after do), a case arm, or a function body
 * (`f() { ...; }`, `function f { ...; }`, which runs only when called). The condition of an if, while or until runs.
 * fi, done, esac and `}` close the innermost construct. A `{ ...; }` group runs, so it is no reason by itself. Used so
 * that a cd or an export in such code does not move the calls after it to a folder they may not run in (R3-50).
 */
function constructStep(c: Cmd, st: Constructs): boolean {
  const w = c.words;
  const header = st.header;
  st.header = false;
  const anyMaybe = (): boolean => st.open.length >= CONSTRUCTS_MAX || st.open.some((o) => o.maybe);
  if (w[0] === "fi" || w[0] === "done" || w[0] === "esac" || w[0] === "}") {
    st.open.pop();
    return anyMaybe();
  }
  let forced = false;
  const push = (maybe: boolean): void => {
    if (st.open.length < CONSTRUCTS_MAX) st.open.push({ maybe });
  };
  const k = shellLeadEnd(w, 0);
  for (let i = 0; i < k; i++) {
    const x = w[i];
    if (x === "if" || x === "while" || x === "until") push(false);
    else if (x === "then" || x === "elif" || x === "else" || x === "do") {
      const top = st.open[st.open.length - 1];
      if (top) top.maybe = true;
      else forced = true;
    } else if (x === "{") push(header || w[0] === "function");
  }
  if (w[k] === "for" || w[k] === "select") push(false);
  else if (w[k] === "case") push(true);
  // `f()` reads as the word f and an empty subshell, with no operator between them and the body.
  if (w.length === 1 && c.after === "" && /^[A-Za-z_][\w.:-]*$/.test(w[0])) st.header = true;
  return forced || anyMaybe();
}

/**
 * The calls in parsed commands, following cd from `start`; after MAX_CDS cd steps the folder is unknown. Each call
 * comes with a key that leaves out its folder (operation, recipient as found, subject), to match one call read two ways.
 * A cd or an export in code that may not run (constructStep) leaves the folder of the calls after it unknown (R3-50).
 */
function readCalls(cmds: Cmd[], start: Place, home: string | null, cdpath = false): { call: OutboundCall; key: string }[] {
  const out: { call: OutboundCall; key: string }[] = [];
  // Per subshell: the folder, and while a cd may not have run (`a && cd x`, `a || cd x`), the folder without it. A cd
  // inside `( ... )` or `$( ... )` does not move the commands after the subshell. After `a && cd x`, the commands
  // joined to it by `&&` run only when the cd did; any other command after it runs in one of two folders, so its
  // folder is unknown and both are named.
  // Per subshell too: the variables of EXPORT_TRACKED the line set (`vars`) and exported (`env`), and whether `set -a`
  // exports every assignment.
  interface At extends Constructs {
    place: Place;
    alt: Place | null;
    and: boolean;
    /** The pushd stack (cdStep, F1-28). */
    stack: DirStack;
    vars: Map<string, string>;
    env: Map<string, string>;
    allexport: boolean;
  }
  const states = new Map<string, At>([["", { place: start, alt: null, and: false, stack: newDirStack(), vars: new Map(), env: new Map(), allexport: false, open: [], header: false }]]);
  const stateIn = (scope: string): At => {
    const known = states.get(scope);
    if (known) return known;
    const parent = scope.includes("/") ? scope.slice(0, scope.lastIndexOf("/")) : "";
    const from = stateIn(parent);
    // A subshell runs as a whole or not at all: its own commands start with no construct open.
    const made: At = { place: from.place, alt: from.alt, and: from.and, stack: copyDirStack(from.stack), vars: new Map(from.vars), env: new Map(from.env), allexport: from.allexport, open: [], header: false };
    states.set(scope, made);
    return made;
  };
  const shown = (p: Place) => p.dir ?? p.text ?? "unknown folder";
  let cds = 0;
  for (const c of cmds) {
    try {
      const at = stateIn(c.scope);
      const maybe = constructStep(c, at);
      if (at.alt !== null && !(at.and && c.before === "&&")) {
        at.place = { dir: null, text: `${shown(at.alt)} or ${shown(at.place)}` };
        at.alt = null;
        // A pushd that may not have run: what a later popd goes back to is not known.
        at.stack.lost = true;
      }
      const place = at.place;
      // A cd in a pipeline or in the background runs in a subshell of its own and moves nothing (its stack neither).
      const sub = c.pipeIn !== null || c.after === "|" || c.after === "&";
      const moved = cdTarget(c, place, home, cdpath, sub ? copyDirStack(at.stack) : at.stack);
      if (moved !== undefined) {
        if (sub) continue;
        if (++cds > MAX_CDS) {
          at.place = { dir: null, text: "too many cd steps" };
          at.alt = null;
          continue;
        }
        if ((maybe || c.before === "&&" || c.before === "||") && at.alt === null) {
          at.alt = place;
          at.and = !maybe && c.before === "&&";
        }
        at.place = moved;
        continue;
      }
      if (exportStep(c, at, maybe)) continue;
      const exported = [...at.env].map(([k, v]) => `${k}=${v}`);
      for (const f of classify(c, place, home, exported)) out.push({ call: finish(f, place.dir, place.text), key: `${f.operation}\0${f.recipient}\0${f.subject ?? ""}` });
    } catch {
      // One unreadable command does not hide the others.
    }
  }
  return out;
}

/**
 * Options that take a value, per command that writes a message. The same letter means different things: `-s` is
 * --signoff (a flag) for commit, --strategy for merge and --sign (a flag) for tag; `-u` is --untracked-files (value
 * only when attached) for commit and --local-user for tag; `-S` takes its key id only when attached.
 */
const MESSAGE_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  commit: new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "-t", "--template", "--author", "--date", "--fixup", "--squash", "--trailer", "--pathspec-from-file", "--cleanup"]),
  merge: new Set(["-m", "--message", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option", "--into-name", "--cleanup"]),
  tag: new Set(["-m", "--message", "-F", "--file", "-u", "--local-user", "--trailer", "--cleanup", "--format", "--sort", "--points-at", "--contains", "--no-contains", "--merged", "--no-merged", "--column"]),
};
/** Short options whose value is only ever attached (`-SKEYID`, `-uno`): the next word is not theirs. */
const MESSAGE_ATTACHED: Readonly<Record<string, ReadonlySet<string>>> = {
  commit: new Set(["-S", "-u"]),
  merge: new Set(["-S"]),
  tag: new Set(),
};
/** Long options of the commands that write a message, for git's unique-prefix rule (`--mess` is `--message`). */
const MESSAGE_LONGS: Readonly<Record<string, readonly string[]>> = {
  commit: ["--message", "--file", "--reuse-message", "--reedit-message", "--template", "--author", "--date", "--fixup", "--squash", "--trailer", "--pathspec-from-file", "--pathspec-file-nul", "--cleanup", "--all", "--patch", "--interactive", "--amend", "--edit", "--signoff", "--verify", "--dry-run", "--short", "--branch", "--porcelain", "--long", "--null", "--include", "--only", "--untracked-files", "--verbose", "--quiet", "--status", "--gpg-sign", "--allow-empty", "--allow-empty-message", "--reset-author", "--post-rewrite"],
  merge: ["--message", "--file", "--edit", "--commit", "--ff", "--ff-only", "--log", "--signoff", "--stat", "--squash", "--verify", "--strategy", "--strategy-option", "--verify-signatures", "--summary", "--quiet", "--verbose", "--progress", "--autostash", "--allow-unrelated-histories", "--rerere-autoupdate", "--overwrite-ignore", "--abort", "--quit", "--continue", "--into-name", "--gpg-sign", "--cleanup"],
  tag: ["--message", "--file", "--annotate", "--sign", "--local-user", "--force", "--delete", "--verify", "--list", "--sort", "--contains", "--merged", "--points-at", "--column", "--create-reflog", "--format", "--cleanup", "--edit", "--trailer", "--ignore-case", "--omit-empty"],
};

/** A long option as git reads it: a unique prefix of one of `longs` is that option. */
function gitLong(name: string, longs: readonly string[]): string {
  if (!name.startsWith("--") || longs.includes(name)) return name;
  const hits = longs.filter((l) => l.startsWith(name));
  return hits.length === 1 ? hits[0] : name;
}

/**
 * The message text of every `git commit`, `git merge` and `git tag` in a command line, as the shell would pass it,
 * and the message sources that are not read here. Read: `-m`, `--message` (and any unique prefix of it), `-am`,
 * several of them joined by a blank line, a heredoc read through `$(cat <<'EOF' ... EOF)`, and `-F -` (or
 * `/dev/stdin`) with a heredoc or piped text. Trailers count. Not read: a message file other than stdin, and a message
 * that is only a variable or a command substitution (`-m "$MSG"`).
 */
export function commitMessageSources(cmd: string): { text: string | null; unread: string[] } {
  if (typeof cmd !== "string" || !cmd) return { text: null, unread: [] };
  const parts: string[] = [];
  const unread: string[] = [];
  const fault: ParseFault = { fault: false };
  const cmds = parseShell(cmd, false, fault);
  // A Windows command line (`C:\Program Files\Git\bin\git.exe commit -m ...`) is read the literal way too; a message
  // found both ways is kept once.
  // A placed heredoc body does not make it one: a commit message line that ends in a code span is data (F1-44).
  const winText = cmd.includes("<<") && cmd.includes("\n") ? scanHeredocs(cmd, true).text : cmd;
  if (WIN_PATH.test(winText) || WIN_PROGRAM.test(winText) || /`\r?\n/.test(winText)) cmds.push(...parseShell(cmd, true, fault));
  if (fault.fault) unread.push("the rest of the command line");
  for (const c of cmds) {
    const prog = programOf(c.words);
    if (prog?.wrapped) {
      unread.push("a command wrapped deeper than Align reads");
      continue;
    }
    if (!prog || (prog.name !== "git" && prog.name !== "hub")) continue;
    const g = gitSub(prog.args);
    const longs = g ? MESSAGE_LONGS[g.sub] : undefined;
    if (!g || !longs) continue;
    const p = parseArgs(g.rest.map((a) => (a.startsWith("--") ? gitLong(a.includes("=") ? a.slice(0, a.indexOf("=")) : a, longs) + (a.includes("=") ? a.slice(a.indexOf("=")) : "") : a)), MESSAGE_VALUES[g.sub], false, MESSAGE_ATTACHED[g.sub]);
    // `git tag -l -m x` and `git tag -d` do not write a message.
    if (g.sub === "tag" && has(p, "-l", "--list", "-d", "--delete", "-v", "--verify")) continue;
    for (const o of p.opts) {
      if (o.value === null) continue;
      if (o.name === "-m" || o.name === "--message" || o.name === "--trailer") {
        if (isExpansion(o.value)) unread.push(`${o.name} ${o.value}`);
        else if (!parts.includes(o.value)) parts.push(o.value);
      } else if (o.name === "-F" || o.name === "--file") {
        const f = fileText(o.value, c);
        if (f.text === null) unread.push(`${o.name} ${fileShown(o.value, c)}`);
        else if (!parts.includes(f.text)) parts.push(f.text);
      }
    }
  }
  const text = parts.join("\n\n");
  return { text: text ? text : null, unread };
}

/**
 * The message text of every `git commit` (and `git merge` and `git tag`) in a command line, as commitMessageSources
 * reads it. A message file other than stdin is not read. Null when there is no message text.
 */
export function commitMessageText(cmd: string): string | null {
  return commitMessageSources(cmd).text;
}

// ---- Classifying a tool call and a ledger event ------------------------------------------------------------------

/**
 * The string leaves under one value, depth-first, at most budget.left characters in all and 8 levels deep. With
 * `numbers`, number leaves count too (a chat id is a recipient; it is never outbound text).
 */
function stringLeaves(v: unknown, out: string[], budget: { left: number }, numbers = false, depth = 0): void {
  if (budget.left <= 0 || depth > 8) return;
  if (typeof v === "string" || (numbers && typeof v === "number" && Number.isFinite(v))) {
    const text = String(v);
    if (!text) return;
    const kept = clipText(text, budget.left);
    out.push(kept);
    budget.left -= kept.length;
  } else if (Array.isArray(v)) {
    for (const x of v) stringLeaves(x, out, budget, numbers, depth + 1);
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v as Record<string, unknown>)) stringLeaves(x, out, budget, numbers, depth + 1);
  }
}

/** The leaves of the top-level argument fields whose names match `fields`, in argument order, `max` characters in all. */
function fieldValues(args: unknown, fields: RegExp, max: number, numbers = false): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const out: string[] = [];
  const budget = { left: max };
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) if (fields.test(k)) stringLeaves(v, out, budget, numbers);
  return out;
}

const BROWSER_FAMILY = /(?:chrome|browser|playwright|puppeteer|devtools)/;
/** Script text that submits a form: `form.submit()`, `form.requestSubmit()`. */
const SUBMIT_SCRIPT = /\.submit\s*\(|\brequestSubmit\s*\(/;
const SUBJECT_FIELDS = /^(?:subject|title|summary|name)$/i;
/** A send that names a saved draft sends that draft (its recipients and body), not the call's own text. */
const DRAFT_REF_FIELDS = /^draft_?id$/i;
/** The message a forward sends on. */
const MESSAGE_REF_FIELDS = /^(?:message_?id|msg_?id|original_?message_?id|thread_?id)$/i;
/** The message a mail reply answers: its sender (and with reply all, everyone on it) is who the reply reaches. */
const REPLY_REF_FIELDS = /^(?:message_?id|msg_?id|original_?message_?id|thread_?id|reply_?to_?message_?id|in_?reply_?to(?:_?message_?id)?)$/i;
/** The recipient fields a mail call may name outright. */
const MAIL_RECIPIENT_FIELDS = /^(?:to|cc|bcc|recipients?)$/i;

/**
 * Who a mail reply that names the message it answers is shown as reaching (R2-49): the recipients it names, and the
 * sender of that message, or with reply all everyone on it. Align does not read the message, so the text says so.
 */
function replyRecipient(args: unknown, operation: string, ref: string): string {
  const named = fieldValues(args, MAIL_RECIPIENT_FIELDS, RECIPIENT_MAX * 4, true);
  const a = args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const all = /(?:^|_)all(?:_|$)/.test(operation) || Object.entries(a).some(([k, v]) => /^reply_?all$/i.test(k) && (v === true || v === "true"));
  const who = all ? `everyone on message ${ref} (reply all; Align did not read who that is)` : `the sender of message ${ref} (Align did not read who that is)`;
  return named.length ? `${named.join(", ")} and ${who}` : who;
}

/** The explicit submit signal of a browser call, if any: `submit: true`, or script text calling submit() or requestSubmit(). */
function browserSubmit(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return typeof args === "string" && SUBMIT_SCRIPT.test(args) ? "script" : null;
  const a = args as Record<string, unknown>;
  if (a.submit === true || a.submit === "true") return "submit";
  const scripts: string[] = [];
  stringLeaves(a, scripts, { left: OUTBOUND_TEXT_MAX });
  return scripts.some((t) => SUBMIT_SCRIPT.test(t)) ? "script" : null;
}

/** Bounded outbound texts: each once, OUTBOUND_TEXT_MAX characters in all. */
function boundedTexts(list: readonly string[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const t of list) {
    if (typeof t !== "string" || !t || out.includes(t) || total >= OUTBOUND_TEXT_MAX) continue;
    const kept = clipText(t, OUTBOUND_TEXT_MAX - total);
    out.push(kept);
    total += kept.length;
  }
  return out;
}

/**
 * The outbound call an MCP call makes, or null. The table row comes from outboundRowFor (READ_VERBS are never
 * outbound); browser servers count only an explicit submit signal (`submit: true`, script text calling `.submit(` or
 * `requestSubmit(`) besides a tool named submit, and a click or a page read is nothing. Buffer `create_post` with
 * `saveToDraft: true` is a draft. server is the lower-case snake_case server name without its account suffix; args are
 * mcpCall's arguments, and payload_sha256 is payloadSha256 over them (VOLATILE_KEYS left out).
 */
function mcpOutbound(m: McpCall): OutboundCall | null {
  const server = m.server ? normalizeToolName(m.server) || null : null;
  const tool = m.tool;
  const verb = normalizeToolName(tool.split(/[./]/).filter(Boolean).pop() ?? tool);
  const browser = BROWSER_FAMILY.test(server ?? "") || BROWSER_FAMILY.test(normalizeToolName(tool));
  const make = (o: { cls: OutboundClass; channel: OutboundChannel; operation: string; textFields: RegExp; targetFields: RegExp; confidence: "high" | "low"; source: OutboundCall["source"]; extra?: string[] }): OutboundCall => {
    const targets = fieldValues(m.args, o.targetFields, RECIPIENT_MAX * 4, true);
    const subject = fieldValues(m.args, SUBJECT_FIELDS, SUBJECT_MAX * 4)[0] ?? null;
    const texts = boundedTexts([...fieldValues(m.args, o.textFields, OUTBOUND_TEXT_MAX), ...(o.extra ?? [])]);
    const shownServer = server ?? "an MCP server";
    // Content given by reference is not in the call: a saved draft sent by its id (recipients and body too), or the
    // message a forward carries. Align reads neither, so the call says so (args.unread, as a shell call does): the text
    // boundaries cannot check that text and hold the call.
    const draftRef = o.cls === "send" && fieldValues(m.args, DRAFT_REF_FIELDS, RECIPIENT_MAX, true).length > 0;
    const forwardRef = !draftRef && o.cls === "send" && /^forward(?:_|$)/.test(o.operation) && fieldValues(m.args, MESSAGE_REF_FIELDS, RECIPIENT_MAX, true).length > 0;
    // A mail reply that names the message it answers reaches that message's sender (with reply all, everyone on it),
    // whom Align does not read either: the recipient shown says so (R2-49), and args.unread_recipients names it. Its
    // body is in the call and was read, so it is not args.unread: a text boundary judges the body as it judges any
    // send (R3-21).
    const replyRef = !draftRef && !forwardRef && o.cls === "send" && o.channel === "email" && /(?:^|_)reply(?:_|$)/.test(o.operation)
      ? fieldValues(m.args, REPLY_REF_FIELDS, RECIPIENT_MAX, true)[0] ?? null
      : null;
    const unread = draftRef ? ["the saved draft it sends"] : forwardRef ? ["the message it forwards"] : [];
    const record = m.args !== null && typeof m.args === "object" && !Array.isArray(m.args);
    const notes: Record<string, string[]> = {
      ...(unread.length ? { unread } : {}),
      ...(replyRef !== null ? { unread_recipients: ["who the reply reaches (the original message)"] } : {}),
    };
    const shown = replyRef !== null ? replyRecipient(m.args, o.operation, replyRef) : targets.length ? targets.join(", ") : `${shownServer} ${tool}`;
    return {
      class: o.cls,
      channel: o.channel,
      operation: o.operation,
      source: o.source,
      server,
      tool,
      recipient_or_target: oneLine(shown, RECIPIENT_MAX),
      ...recipientCut(shown),
      subject_or_summary: subject === null ? null : oneLine(subject, SUBJECT_MAX),
      texts,
      args: Object.keys(notes).length && record ? { ...(m.args as Record<string, unknown>), ...notes } : m.args,
      payload_sha256: payloadSha256({ channel: o.channel, operation: o.operation, server, tool, args: m.args }),
      confidence: o.confidence,
      force: false,
      remote: null,
      branch: null,
      ...(draftRef ? { by_reference: true as const } : {}),
    };
  };
  if (browser && !READ_VERBS.test(verb)) {
    const signal = browserSubmit(m.args);
    if (signal) {
      const row = OUTBOUND_TABLE.find((r) => r.channel === "form")!;
      const script: string[] = [];
      if (signal === "script") stringLeaves(m.args, script, { left: OUTBOUND_TEXT_MAX });
      return make({ cls: "send", channel: "form", operation: "form_submit", textFields: row.textFields, targetFields: row.targetFields, confidence: "high", source: "web", extra: script.filter((t) => SUBMIT_SCRIPT.test(t)) });
    }
  }
  // A browser tool named submit is an explicit signal too; a form filled in without one is a draft (the table row), and
  // a click, a key press or a page read matches no row: soft signals are not outbound.
  const hit = outboundRowFor(m.server ?? "", tool);
  if (!hit) return null;
  const { row, fallback } = hit;
  const savedAsDraft = row.channel === "buffer" && m.args !== null && typeof m.args === "object" && (m.args as Record<string, unknown>).saveToDraft === true;
  const draft = hit.draft || savedAsDraft;
  const cls: OutboundClass = draft ? "draft" : row.channel === "github_push" || /(?:^|_)merge(?:_|$)/.test(verb) ? "public_push" : "send";
  return make({
    cls, channel: row.channel, operation: verb || normalizeToolName(tool), textFields: row.textFields, targetFields: row.targetFields,
    confidence: fallback ? "low" : "high", source: browser ? "web" : "mcp",
  });
}

/** Argument keys a wrapper adds around a command (its folder, environment and stdin) that the bare inner text loses. */
const WRAPPER_CONTEXT = new Set(["cwd", "cwd_text", "env", "stdin_sha256", "unread"]);

function argsRecord(c: OutboundCall): Record<string, unknown> {
  return c.args && typeof c.args === "object" && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
}

/** The call without the wrapper context: the same command read inside and outside `env -C dir`, `sudo -D dir`, `cd x &&`. */
function twinKey(c: OutboundCall): string {
  const a = argsRecord(c);
  const bare = Object.fromEntries(Object.entries(a).filter(([k]) => !WRAPPER_CONTEXT.has(k)));
  return payloadSha256({ channel: c.channel, operation: c.operation, server: c.server, tool: c.tool, args: c.args && typeof c.args === "object" && !Array.isArray(c.args) ? bare : c.args });
}

/** A call read with none of the context a wrapper gives: the starting folder, no environment, no stdin body. */
function isBare(c: OutboundCall, start: string | null): boolean {
  const a = argsRecord(c);
  return (a.cwd ?? null) === start && a.cwd_text === undefined && a.env === undefined && a.stdin_sha256 === undefined;
}

/**
 * The outbound calls in one shell command (one hook item or ledger target): those shellOutbound finds in the text
 * itself and in every text nestedCommands finds inside it (`bash -lc "..."`, `script`, `tmux send-keys`, `python -c`).
 * One call can be read in several of these texts: nestedCommands also returns the bare command of a wrapper that
 * shellOutbound reads through (`timeout 10 git push origin main` gives `git push origin main`). So each payload hash
 * counts as often as the one text holding it most often, never the sum. A bare inner call (the starting folder, no
 * environment, no stdin body) that matches a call in another text except for that context is the same call with the
 * context lost (`env -C dir`, `sudo -D dir`, `cd dir && timeout ...`, a body piped in) and is dropped, so it is not held
 * a second time bound to the wrong folder. When nestedCommands stops early, one unread call stands for what it did not
 * read. Never throws.
 */
function commandOutbound(text: string, cwd: string | null, home: string | null, dry = false): OutboundCall[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const start = typeof cwd === "string" && cwd ? cwd : null;
  let nested: { texts: string[]; truncated: boolean };
  try {
    nested = nestedCommandsInfo(text);
  } catch {
    nested = { texts: [], truncated: true };
  }
  const perText = [text, ...nested.texts].map((t) => {
    try {
      return shellOutbound(t, start, home, dry);
    } catch {
      return [];
    }
  });
  // Calls that carry context a wrapper gave them, by their key without it, and in which text they were found.
  const withContext = new Map<string, Set<number>>();
  perText.forEach((calls, i) => {
    for (const c of calls) if (!isBare(c, start)) {
      const k = twinKey(c);
      withContext.set(k, (withContext.get(k) ?? new Set<number>()).add(i));
    }
  });
  const kept = perText.map((calls, i) =>
    calls.filter((c) => {
      if (i === 0 || !isBare(c, start)) return true;
      const twins = withContext.get(twinKey(c));
      return !twins || [...twins].every((j) => j === i);
    }),
  );
  // Per payload hash, the calls of the text holding it most often (the outer text first on a tie), in first-seen order.
  const best = new Map<string, OutboundCall[]>();
  for (const calls of kept) {
    const byHash = new Map<string, OutboundCall[]>();
    for (const c of calls) byHash.set(c.payload_sha256, [...(byHash.get(c.payload_sha256) ?? []), c]);
    for (const [h, list] of byHash) if ((best.get(h)?.length ?? 0) < list.length) best.set(h, list);
  }
  const out = [...best.values()].flat();
  if (nested.truncated) {
    out.push(finish({
      class: "send", channel: "other", operation: "wrapped_command", source: "shell", tool: "shell", recipient: "a program Align could not find",
      subject: "a command wrapped deeper than Align reads", texts: [], args: { command: text }, confidence: "low", unread: ["commands nested deeper than Align reads"],
    }, start, null));
  }
  return out;
}

/** What classifyOutbound and classifyEvent read: the tool name and input, the folder, and the hook's items. */
interface CallParts {
  readonly tool_name: string | null | undefined;
  readonly tool_input: unknown;
  readonly cwd: string | null | undefined;
  readonly items: readonly Pick<ToolItem, "kind" | "target">[];
}

function classifyParts(p: CallParts, home: string | null, dry = false): OutboundCall[] {
  const out: OutboundCall[] = [];
  try {
    const m = mcpCall(p.tool_name, p.tool_input);
    const call = m ? mcpOutbound(m) : null;
    if (call) out.push(call);
  } catch {
    // An MCP input Align cannot read is not a send it recognized; the shell items still count.
  }
  const homeDir = typeof home === "string" && home ? home : null;
  for (const it of p.items ?? []) {
    if (!it || (it.kind !== "shell" && it.kind !== "git") || typeof it.target !== "string") continue;
    out.push(...commandOutbound(it.target, p.cwd ?? null, homeDir, dry));
  }
  return out;
}

/**
 * The outbound calls one tool call makes, as the hook sees it (B2): the MCP call (mcpCall, then the OUTBOUND_TABLE row
 * through outboundRowFor; browser servers only on an explicit submit signal) and the shell calls in each shell or git
 * item (view.items, Codex code-mode scripts expanded), each item read with its nested texts and a call found both
 * outside and inside a wrapper counted once (commandOutbound). `home` is the user's home folder for `cd ~/...`; without
 * it such a folder is unknown and kept as written. `dry` also gives the pushes that only try (`git push --dry-run`),
 * which send nothing: the gated mode asks the person about those too. Pure; never throws.
 */
export function classifyOutbound(view: ToolCallView, home: string | null = null, dry = false): OutboundCall[] {
  if (!view || typeof view !== "object") return [];
  return classifyParts({ tool_name: view.tool_name, tool_input: view.tool_input, cwd: view.cwd, items: Array.isArray(view.items) ? view.items : [] }, home, dry);
}

/** Tool arguments as an object: the object itself, or a JSON object text (as stored); else null. */
function argsObject(args: unknown): Record<string, unknown> | null {
  if (args && typeof args === "object" && !Array.isArray(args)) return args as Record<string, unknown>;
  if (typeof args !== "string" || !args.startsWith("{")) return null;
  try {
    const v = JSON.parse(args) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The outbound calls of one ledger event (the ingest path, PR 4): a shell or git event from its command line in
 * `target`, an mcp event from its tool name and `args` (or, with no tool name, the `server/tool` in `target`). The
 * same reading as classifyOutbound, so a call recorded after it ran has the payload hash it was held and approved
 * under. Other kinds are not outbound. Pure; never throws.
 */
export function classifyEvent(ev: Pick<ExecEventInput, "kind" | "target" | "tool_name" | "args" | "cwd">, home: string | null = null): OutboundCall[] {
  if (!ev || typeof ev !== "object") return [];
  try {
    if (ev.kind === "shell" || ev.kind === "git") {
      // The folder the tool was told to run the command in (workdir, directory, Cwd), read as the hook's lock check read
      // it (withCommandFolders, F1-2), so the call gets the payload hash it was held and approved under.
      const folder = commandFolder(argsObject(ev.args), ev.cwd ?? null);
      const item: ToolItem = folder === undefined ? { kind: ev.kind, target: ev.target ?? null } : { kind: ev.kind, target: ev.target ?? null, folder };
      return classifyParts({ tool_name: null, tool_input: null, cwd: ev.cwd ?? null, items: withCommandFolders([item], ev.cwd ?? null) }, home);
    }
    if (ev.kind !== "mcp") return [];
    if (mcpCall(ev.tool_name, ev.args)) return classifyParts({ tool_name: ev.tool_name, tool_input: ev.args, cwd: ev.cwd ?? null, items: [] }, home);
    // A ledger row from a harness that names the call only as server/tool (normalizeTool's target).
    const target = typeof ev.target === "string" ? ev.target : "";
    const at = target.indexOf("/");
    if (at <= 0 || at === target.length - 1) return [];
    const call = mcpOutbound({ server: target.slice(0, at), account: null, tool: target.slice(at + 1), args: ev.args === undefined || ev.args === null ? {} : ev.args });
    return call ? [call] : [];
  } catch {
    return [];
  }
}
