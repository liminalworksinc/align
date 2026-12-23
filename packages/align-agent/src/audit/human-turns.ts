// Human-turn extraction for `align audit`: what counts as one turn typed by a person in Claude Code session logs and
// Codex rollouts. Pure, one line at a time. The golden fixtures in test/fixtures/audit-human-turns/ (synthetic text)
// pin the behaviour: test/audit-human-turns.test.ts must return exactly their expected turns.
import { stripPasteBlocks } from "./rules.ts";

/** Wrapper prefixes that mark injected, non-human content. */
export const SYNTHETIC_PREFIXES = [
  "<environment_context",
  "<ENVIRONMENT",
  "<INSTRUCTIONS>",
  "# AGENTS.md",
  "<in-app-browser-context",
  "<subagent_notification",
  "<heartbeat",
  "<command-args",
  "<bash-stderr",
  "<system-reminder",
  "<command-name",
  "<command-message",
  "<task-notification",
  "<teammate-message",
  "<agent-message",
  "<local-command",
  "<bash-input",
  "<bash-stdout",
  "<ide_",
  "<permissions",
  "<collaboration_mode",
  "<multi_agent_mode",
  "<turn_aborted",
  "<skills_instructions",
  "<codex_internal_context",
  "<goal_context",
  "<recommended_plugins",
  "<apps_instructions",
  "<plugins_instructions",
  "<user_instructions",
  "<image",
  "</image",
  "<user-prompt-submit-hook",
  "<cross-session-message",
  "<channel source=",
  "Another Claude session sent a message",
  "Stop hook feedback:",
  "[SYSTEM NOTIFICATION - NOT USER INPUT]",
  // Also covers "[Request interrupted by user for tool use]".
  "[Request interrupted by user",
  "Caveat: The messages below",
] as const;

const OPENER_ROLES = new Set([
  "reviewer",
  "verifier",
  "auditor",
  "judge",
  "grader",
  "critic",
  "agent",
  "subagent",
  "assistant",
]);

const ALPHANUMERIC = /[\p{Alphabetic}\p{N}]/u;

/** The first 160 bytes of `value` when that is a UTF-8 boundary, else its
 * first 160 characters. */
function openerHead(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= 160) return value;
  // a UTF-8 continuation byte is 0b10xxxxxx
  if ((bytes[160]! & 0xc0) !== 0x80) return bytes.subarray(0, 160).toString("utf8");
  return Array.from(value).slice(0, 160).join("");
}

/** Openers of machine-written prompts that arrive in the human slot:
 * dispatched reviewer / agent prompts and resume summaries. */
export function automatedOpener(value: string): boolean {
  const head = openerHead(value).replace(/[A-Z]/g, (c) => c.toLowerCase()); // ASCII only, as Rust
  const firstLine = (head.split("\n")[0] ?? "").replace(/\r$/, "");
  if (
    firstLine.startsWith("this session is being continued from a previous conversation") ||
    firstLine.startsWith("continue the conversation from where it left off")
  ) {
    return true;
  }
  for (const verb of ["review ", "audit ", "verify "]) {
    if (!firstLine.startsWith(verb)) continue;
    const rest = firstLine.slice(verb.length);
    for (const article of ["the ", "this "]) {
      if (!rest.startsWith(article)) continue;
      const object = rest.slice(article.length);
      for (const noun of ["diff", "pr", "pull request", "patch"]) {
        if (!object.startsWith(noun)) continue;
        const next = Array.from(object.slice(noun.length))[0];
        if (next === undefined || !ALPHANUMERIC.test(next)) return true;
      }
    }
  }
  for (const article of ["you are a ", "you are an ", "you are the "]) {
    if (!firstLine.startsWith(article)) continue;
    // The role word must sit in the same sentence, within the next 72
    // characters (the `{0,60}` bound of the original pattern plus a word).
    const sentence = firstLine.slice(article.length).split(".")[0] ?? "";
    const window = Array.from(sentence).slice(0, 72).join("");
    return window.split(/[^\p{Alphabetic}\p{N}]/u).some((word) => OPENER_ROLES.has(word));
  }
  return false;
}

/** Codex, its apps and its hooks wrap what they put in front of a prompt in
 * tags named with underscores (`<send_user_message_question_reply>`,
 * `<hook_context>`), and new ones appear. Such a block goes, up to its closing
 * tag; what follows it was typed. `<pasted_content>` is the person's own paste.
 * Claude Code's tags are listed above: there a `<bug_report>` is the person's. */
const CODEX_BLOCKS = /^(?:<(?!pasted_content\b)([a-z][a-z0-9]*(?:_[a-z0-9]+)+)[\s>](?:[\s\S]*<\/\1>|[\s\S]*$)\s*)+/;

/** True when a trimmed text fragment is injected or machine-written content
 * rather than something the operator typed. */
export function syntheticWrapper(value: string): boolean {
  return SYNTHETIC_PREFIXES.some((prefix) => value.startsWith(prefix)) || automatedOpener(value);
}

/** Reminders the coding tool adds inside a typed prompt, before or after the
 * person's words. */
const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/** Human turns longer than this are long dispatched prompts or pastes. A
 * short turn is a correction typed at the agent; a long one can only be a
 * standing rule restated by hand. */
export const MAX_HUMAN_TURN_CHARS = 1500;

/** Lines that are pasted material, not the operator's instruction: quoted
 * replies, table rows, email headers and address lines, reply and forward
 * separators. */
const PASTED_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*>/,
  /^\s*[|\u2500-\u257f]/,
  /^\s*(?:from|to|cc|bcc|subject|sent|date|reply-to):\s/i,
  /<[^<>\s@]+@[^<>\s]+>/,
  /^\s*on .{0,200}\bwrote:\s*$/i,
  /^\s*-{2,}\s*(?:original|forwarded) message/i,
  /^\s*begin forwarded message/i,
];

/** "This is what the API returns:" and then JSON, markup or a document that
 * opens with a heading or front matter: that was written elsewhere. JSON ends
 * with the line that closes it, at the indentation it opened with, and markup
 * with its last closing tag. Where nothing closes it, the end cannot be seen
 * and the rest of the turn goes with it. A list after the colon is kept,
 * `[ ] like this` too, because people type those. */
const JSON_OPENS = String.raw`(?:\{|\[(?![ x]\]|[^\]\n]*\]\())`;
const TAG_OPENS = String.raw`[a-z][\w.-]*(?::[\w.-]+)?(?=[\s>/])`;
const CLOSED = String.raw`${JSON_OPENS}(?:.*[\]}][ \t\r]*$|[\s\S]*?^\2[\]}].*$)|<[!?][^<>]*>|<(${TAG_OPENS})(?:[^<>]*/>|[\s\S]*</\3\s*>)`;
const OPEN = String.raw`#{1,6}[ \t]|---[ \t]*\r?$|${JSON_OPENS}|<(?:${TAG_OPENS}|[!?/])`;
const PASTED_DOCUMENT = new RegExp(String.raw`(:[ \t]*\r?\n(?:[ \t]*\r?\n)*)([ \t]*)(?:(?:${CLOSED})\s*)*(?:(?:${OPEN})[\s\S]*)?`, "gim");

/** Remove pasted material (pasted_content blocks, fenced code, documents,
 * quoted and email-like lines), keeping the operator's own lines around it. */
export function stripPastedMaterial(text: string): string {
  return stripPasteBlocks(text)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(PASTED_DOCUMENT, "$1")
    .split("\n")
    .filter((line) => line.trim() !== "" && !PASTED_LINE_PATTERNS.some((re) => re.test(line)))
    .join("\n")
    .trim();
}

/** Clean one human text fragment for detection, or null when it is not
 * human-typed (a wrapper or automated opener) or is only pasted material. */
export function cleanHumanText(text: string): string | null {
  const cleaned = text.trim();
  if (cleaned === "" || syntheticWrapper(cleaned)) return null;
  const stripped = stripPastedMaterial(cleaned);
  return stripped === "" ? null : stripped;
}

export interface HumanTurn {
  /** The operator's turn exactly as the goal-source parser reads it: typed
   * text fragments that are not wrappers, trimmed, joined by newlines. */
  readonly text: string;
  /** `text` minus pasted material: what theme detection reads. Can be empty
   * (a turn that is only a paste still counts as a human turn). */
  readonly detectText: string;
  readonly ts: string;
  /** `detectText` longer than MAX_HUMAN_TURN_CHARS: restatement evidence only. */
  readonly long: boolean;
}

/** Typed text fragments of a message's content (`text_fragments`): a bare
 * string, or `text` / `input_text` blocks. tool_result / tool_use / image
 * blocks never count. */
function textsOf(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if ((record.type === "text" || record.type === "input_text") && typeof record.text === "string") {
      out.push(record.text);
    }
  }
  return out;
}

/** `genuine_user_text`: the non-wrapper fragments without what the tool put
 * around the person's words, trimmed, newline-joined. `inFront` is what one
 * tool puts before them, besides reminders. */
export function genuineUserText(content: unknown, inFront?: RegExp): string | null {
  const fragments = textsOf(content)
    .map((fragment) => fragment.replace(REMINDER, "").trim())
    .map((fragment) => (inFront ? fragment.replace(inFront, "") : fragment))
    .filter((fragment) => fragment !== "" && !syntheticWrapper(fragment));
  return fragments.length === 0 ? null : fragments.join("\n");
}

function humanTurn(text: string, timestamp: unknown): HumanTurn {
  const detectText = stripPastedMaterial(text);
  return {
    text,
    detectText,
    ts: typeof timestamp === "string" ? timestamp : "",
    long: detectText.length > MAX_HUMAN_TURN_CHARS,
  };
}

/** Why a line is not a human turn, or the turn it carries. */
export type LineClass =
  | { readonly kind: "turn"; readonly turn: HumanTurn }
  /** a scripted run's prompt (Claude Agent SDK), skipped by default */
  | { readonly kind: "automated" }
  /** a subagent sidechain line inside an operator transcript */
  | { readonly kind: "sidechain" }
  /** something the harness wrote into the user slot */
  | { readonly kind: "synthetic" }
  /** not a user-slot line at all (assistant, tool traffic, metadata) */
  | { readonly kind: "other" };

const OTHER: LineClass = { kind: "other" };
const SYNTHETIC: LineClass = { kind: "synthetic" };

function flag(line: Record<string, unknown>, key: string): boolean {
  return line[key] === true;
}

function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

/** Claude lines the harness wrote into the user slot (`system_generated`). A
 * log that records where a prompt came from is believed: what is neither
 * "human" nor a script's own prompt ("sdk", see below) was not typed, unless
 * the same line says it was. */
function claudeSystemGenerated(line: Record<string, unknown>): boolean {
  const originKind = stringField(line.origin, "kind");
  const userType = line.userType;
  const elsewhere = (from: unknown) => typeof from === "string" && from !== "human" && from !== "sdk" && line.promptSource !== "typed";
  return (
    flag(line, "isMeta") ||
    flag(line, "isCompactSummary") ||
    flag(line, "isVisibleInTranscriptOnly") ||
    line.promptSource === "system" ||
    originKind === "task-notification" ||
    originKind === "peer" ||
    line.turnOrigin === "task_notification" ||
    line.turnOrigin === "peer" ||
    elsewhere(originKind) ||
    elsewhere(line.turnOrigin) ||
    (typeof userType === "string" && userType !== "external")
  );
}

/** Agent SDK runs (`entrypoint: sdk-cli`, `sdk-ts`, `sdk-py`). The IDE
 * extension also reports `promptSource: sdk` for typed prompts, so that
 * field only counts when no entrypoint is present (`automated_run`). */
function claudeAutomatedRun(line: Record<string, unknown>): boolean {
  const entrypoint = line.entrypoint;
  if (typeof entrypoint === "string") return entrypoint.startsWith("sdk");
  return line.promptSource === "sdk";
}

function countKind(content: unknown, kind: string): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((part) => stringField(part, "type") === kind).length;
}

function interruptionText(content: unknown): boolean {
  if (typeof content === "string") return content.trim().startsWith("[Request interrupted");
  if (!Array.isArray(content)) return false;
  return content.some((part) => (stringField(part, "text") ?? "").trim().startsWith("[Request interrupted"));
}

export interface ClassifyOptions {
  /** Read Claude Agent SDK prompts as human turns (default false, as the
   * goal-source parser's `include_automated_sessions`). */
  readonly includeAutomated?: boolean;
}

/** Classify one Claude Code session line. */
export function classifyClaudeLine(line: Record<string, unknown>, options: ClassifyOptions = {}): LineClass {
  if (line.isSidechain === true) return { kind: "sidechain" };
  if (line.type !== "user") return OTHER;
  const message = line.message;
  const content =
    message !== null && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>).content
      : undefined;
  // tool results (and an interruption riding on one) update the open turn
  if (countKind(content, "tool_result") > 0 || line.toolUseResult !== undefined) return OTHER;
  if (claudeSystemGenerated(line)) return SYNTHETIC;
  if (interruptionText(content)) return OTHER;
  const promptId = line.promptId;
  const text = typeof promptId === "string" ? genuineUserText(content) : null;
  if (text === null) return SYNTHETIC;
  if (options.includeAutomated !== true && claudeAutomatedRun(line)) return { kind: "automated" };
  return { kind: "turn", turn: humanTurn(text, line.timestamp) };
}

/** A Claude Code session line → the human turn it carries, if any. */
export function claudeHumanTurn(line: Record<string, unknown>, options: ClassifyOptions = {}): HumanTurn | null {
  const classified = classifyClaudeLine(line, options);
  return classified.kind === "turn" ? classified.turn : null;
}

/** Why a whole Codex rollout is not operator input (`SessionSkip`). */
export type CodexSkip = "subagent" | "forked_replay" | "automated";

export interface CodexSessionMeta {
  readonly sessionId: string;
  /** a reason the whole file is skipped, or null when it is a human session. */
  readonly skip: CodexSkip | null;
}

/** Classify a Codex rollout from its `session_meta` payload
 *. Only interactive originators (CLI TUI, IDE,
 * Desktop) are operator input. */
export function codexSessionDisposition(payload: Record<string, unknown>, options: ClassifyOptions = {}): CodexSkip | null {
  const automated = options.includeAutomated === true ? null : "automated";
  if (typeof payload.forked_from_id === "string" && payload.forked_from_id !== "") return "forked_replay";
  const source = payload.source;
  // `{"subagent": ...}` and any other structured source is agent-spawned
  if (source !== null && typeof source === "object" && !Array.isArray(source)) return "subagent";
  if (source === "exec" || source === "mcp") return automated;
  const threadSource = payload.thread_source;
  if (threadSource === "subagent" || threadSource === "guardian_review") return "subagent";
  if (threadSource === "automation") return automated;
  return null;
}

/** Classify a Codex rollout from its first line. A `session_meta` header
 * decides the whole file; an older rollout with no header (or an unreadable
 * first line) is read, keyed on its path. Returns null only for a line that
 * is not a session_meta header. */
export function codexSessionMeta(line: Record<string, unknown>, options: ClassifyOptions = {}): CodexSessionMeta | null {
  if (line.type !== "session_meta") return null;
  const payload = (line.payload ?? {}) as Record<string, unknown>;
  const sessionId =
    typeof payload.id === "string" ? payload.id : typeof payload.session_id === "string" ? payload.session_id : "";
  return { sessionId, skip: codexSessionDisposition(payload, options) };
}

const CODEX_REQUEST_MARKER = /^## My request(?: for Codex)?:/m;

/** Codex Desktop and the IDE prepend context blocks ("# Files mentioned by
 * the user", "# Context from my IDE setup") and put the operator's words
 * under "## My request for Codex:" or "## My request:". Keep only the request
 * (`operator_request`). */
export function codexOperatorRequest(text: string): string | null {
  const marker = text.startsWith("# ") ? CODEX_REQUEST_MARKER.exec(text) : null;
  if (!marker) return text;
  const request = text.slice(marker.index + marker[0].length).trim();
  return request === "" ? null : request;
}

/** Classify one Codex rollout line.
 * Only `response_item` user messages count (`event_msg` echoes and
 * compaction `replacement_history` replays would double-count). */
export function classifyCodexLine(line: Record<string, unknown>): LineClass {
  if (line.type !== "response_item") return OTHER;
  const payload = (line.payload ?? {}) as Record<string, unknown>;
  const message = payload.message;
  const role = typeof payload.role === "string" ? payload.role : stringField(message, "role");
  if (payload.type !== "message" || role !== "user") return OTHER;
  const content =
    payload.content !== undefined
      ? payload.content
      : message !== null && typeof message === "object" && !Array.isArray(message)
        ? (message as Record<string, unknown>).content
        : undefined;
  const genuine = genuineUserText(content, CODEX_BLOCKS);
  const text = genuine === null ? null : codexOperatorRequest(genuine);
  if (text === null) return SYNTHETIC;
  return { kind: "turn", turn: humanTurn(text, line.timestamp) };
}

/** A Codex rollout line → the human turn it carries, if any. */
export function codexHumanTurn(line: Record<string, unknown>): HumanTurn | null {
  const classified = classifyCodexLine(line);
  return classified.kind === "turn" ? classified.turn : null;
}

