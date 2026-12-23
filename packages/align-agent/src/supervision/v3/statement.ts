// The exact text a person approves. Each function is pure: the same input always gives the same statement, and the
// approval window shows that statement character for character. A decision signs the SHA-256 of the statement and the
// id of its challenge, and that id commits to what the decision is for (the scope functions further down). So every
// fact a person agrees to has to be on one of these lines, and every fact a rule is held to has to be in its scope.
//
// The repository statement gives the size of the first request. That is why a request builds its snapshot and chooses
// its files before its first window is asked for, and why that work is kept short (snapshot.ts).
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import { destinationAudience, providerDisplayName } from "./provider.ts";
import type { ApprovalAssurance, ExecutionTier, RepoRuleBinding } from "./types.ts";

// Characters the approval window refuses in a statement, because they can make the text on screen differ from the
// text that is signed: control characters other than a line feed, the Unicode line and paragraph separators, and the
// bidirectional embedding, override and isolate controls. The helper applies the same list (ApprovalChallenge.swift).
const UNSAFE_IN_STATEMENT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_OR_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

/** True when the approval window will accept this text as a statement: not empty, well formed, and nothing hidden. */
export function isSafeStatement(statement: string): boolean {
  return typeof statement === "string" && statement.length > 0 && statement.isWellFormed() && !UNSAFE_IN_STATEMENT.test(statement);
}

/**
 * One value on one line. A name or path that arrives with line breaks, control characters or direction overrides
 * cannot add a line to the statement or reorder it: each run of them becomes a single space.
 */
function plain(value: string): string {
  if (typeof value !== "string") throw new TypeError("statement: expected text");
  const text = value.toWellFormed().replace(UNSAFE_OR_BREAK, " ").trim();
  return text.length > 0 ? text : "(not named)";
}

/** A value that ends a sentence: no trailing period of its own. */
function phrase(value: string): string {
  return plain(value).replace(/[.\s]+$/, "") || "(not named)";
}

function count(n: number, one: string, many: string): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError("statement: expected a count");
  return `${n} ${n === 1 ? one : many}`;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function dollars(value: string): string {
  const text = plain(value);
  return text.startsWith("$") ? text : `$${text}`;
}

const HARNESS_NAMES: Readonly<Record<string, string>> = Object.freeze({
  antigravity: "Antigravity (which sends them to Google)",
  "claude-code": "Claude Code (which sends them to Anthropic)",
  codex: "Codex",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI (which sends them to Google)",
  opencode: "OpenCode",
});
function harnessName(id: string): string {
  return Object.hasOwn(HARNESS_NAMES, id) ? HARNESS_NAMES[id] : plain(id);
}

export function executionTierLabel(tier: ExecutionTier): string {
  return tier === "patch_worktree"
    ? "Patch-only mode (no commands run on your machine; drafted on a branch first)"
    : "Sealed container mode (no network; may run build/test commands inside container)";
}

export function repoRuleStatement(input: {
  repoName: string; repoRoot: string; binding: RepoRuleBinding; dailyLimitUsd: string;
  firstAsk: { action: "review" | "change"; files: number; bytes: number; secretsRemoved: number; leftOut: number };
  /** How many model requests one change may take. In each the model may ask to read more files. */
  requestsPerChange: number;
  executionTier?: ExecutionTier;
}): { statement: string; binding: string } {
  const { destination, actions, returnTo } = input.binding;
  const review = actions.includes("review");
  const change = actions.includes("change");
  if (!review && !change) throw new TypeError("statement: a repository rule needs at least one action");
  if (input.firstAsk.action !== "review" && input.firstAsk.action !== "change") throw new TypeError("statement: unknown action");
  if (!Number.isSafeInteger(input.firstAsk.bytes) || input.firstAsk.bytes < 0) throw new TypeError("statement: expected a size");

  const actor = destination.provider === "openai" ? "Codex" : plain(providerDisplayName(destination));
  const may = review && change ? `${actor} may review and edit this repository.`
    : review ? `${actor} may review this repository. It may not edit it.`
    : `${actor} may edit this repository.`;
  const provider = plain(providerDisplayName(destination));
  const endpoint = plain(destinationAudience(destination));
  const apps = returnTo.map(harnessName);
  const first = input.firstAsk;
  const lines = [
    `Repository: ${plain(input.repoName)} (${plain(input.repoRoot)})`,
    may,
    `Content goes to ${provider} at ${endpoint}. Account: ${phrase(destination.account)}. ` +
      `Model: ${phrase(destination.model)}. Retention: ${phrase(destination.retention)}.`,
    "Known secret formats are removed on this computer. Check the exact text for others.",
    apps.length > 0 ? `Results come back to ${list(apps)}.` : "Results are not returned to any app.",
    `Today's spending limit: ${dollars(input.dailyLimitUsd)}.`,
    `The first request is a ${first.action === "review" ? "review" : "change"}: ${count(first.files, "file", "files")}, ` +
      `${Math.ceil(first.bytes / 1024)} KB, ${count(first.secretsRemoved, "secret", "secrets")} removed, ` +
      `${count(first.leftOut, "file", "files")} left out.`,
    ...(change ? [`For a change, ${actor} chooses which files it reads, in up to ${count(input.requestsPerChange, "request", "requests")}. ` +
      "It can read every file that was not left out. Named paths limit edits only."] : []),
    ...(input.executionTier ? [`Execution mode: ${executionTierLabel(input.executionTier)}.`] : []),
    "Every change can be undone. Everything sent is listed by \"align sent\".",
  ];
  return { statement: lines.join("\n"), binding: canonicalJson(input.binding) };
}

export function personRuleStatement(input: {
  person: string; workspace: string; direction: "send" | "receive"; actions: readonly string[]; draftBranch: boolean;
}): { statement: string; binding: string } {
  if (input.direction !== "send" && input.direction !== "receive") throw new TypeError("statement: unknown direction");
  if (typeof input.draftBranch !== "boolean") throw new TypeError("statement: expected true or false");
  const person = plain(input.person);
  const workspace = plain(input.workspace);
  const kinds = input.actions.map(plain);
  const lines = [
    input.direction === "send"
      ? `You may send requests to ${person} in the workspace ${workspace}.`
      : `${person} may send requests to this Mac from the workspace ${workspace}.`,
    kinds.length > 0 ? `Kinds of request: ${list(kinds)}.` : "Kinds of request: none.",
    input.draftBranch ? "A request for changes may create a draft branch." : "A request may not create a draft branch.",
  ];
  // The subject of a person rule already names the workspace, the person and the direction.
  return { statement: lines.join("\n"), binding: canonicalJson({ actions: [...input.actions], draftBranch: input.draftBranch }) };
}

export function raiseLimitStatement(input: { day: string; spentUsd: string; currentUsd: string; newUsd: string }): string {
  const day = plain(input.day);
  return [
    `Raise the spending limit for ${day}.`,
    `Spent so far: ${dollars(input.spentUsd)}.`,
    `Limit now: ${dollars(input.currentUsd)}.`,
    `New limit: ${dollars(input.newUsd)}.`,
    `The new limit applies to ${day} only.`,
  ].join("\n");
}

export function scopeStatement(input: { repoName: string; files: readonly string[]; actor?: string }): string {
  if (input.files.length === 0) throw new TypeError("statement: there are no files to list");
  const actor = input.actor ? plain(input.actor) : "Codex";
  return [
    `Repository: ${plain(input.repoName)}`,
    `${actor} wants to change ${count(input.files.length, "file", "files")} outside the usual files:`,
    ...input.files.map(plain),
  ].join("\n");
}

/** Confirmation statement shown before applying a verified Tier 1 draft branch to the working tree. */
export function landChangeStatement(input: {
  repoName: string; branch: string; commit: string; files: readonly string[]; executionTier: ExecutionTier;
}): string {
  if (input.files.length === 0) throw new TypeError("statement: there are no files to apply");
  const shown = input.files.slice(0, 20).map(plain);
  const extra = input.files.length - shown.length;
  return [
    `Repository: ${plain(input.repoName)}`,
    `Apply ${count(input.files.length, "changed file", "changed files")} from draft branch ${plain(input.branch)} (${plain(input.commit.slice(0, 12))}) to your working tree.`,
    `Execution mode: ${executionTierLabel(input.executionTier)}.`,
    ...shown,
    ...(extra > 0 ? [`... and ${count(extra, "more file", "more files")}.`] : []),
    "Nothing is staged or committed. Cancel keeps the draft branch without touching your working tree. \"align undo\" reverses an apply.",
  ].join("\n");
}

/** The window for `align limit`, which sets the limit for every day. */
export function standingLimitStatement(input: { currentUsd: string; newUsd: string }): string {
  return [
    "Change the daily spending limit.",
    `Limit now: ${dollars(input.currentUsd)}.`,
    `New limit: ${dollars(input.newUsd)}.`,
    "The new limit applies every day until you change it.",
  ].join("\n");
}

/**
 * What is shown before an approval key is created. The key that is created signs this statement, so it says what is
 * true of that kind of key: only a Touch ID key is held by the Secure Enclave.
 */
export function enrollStatement(assurance: ApprovalAssurance = "touch-id"): string {
  if (assurance === "software-key") {
    return [
      "Create the approval key for Align on this computer.",
      "The key is a file on this computer, encrypted with a passphrase you choose next. A program running as you can copy the file.",
      "Align asks for the passphrase each time the key is used. Anyone who has the file and the passphrase can approve as you.",
      "A key that was here before stops working, and every rule approved with it ends.",
    ].join("\n");
  }
  if (assurance === "passkey") {
    return [
      "Use a passkey as the approval key for Align on this computer.",
      "The passkey stays with the device or password manager that holds it.",
      "Align asks for the passkey each time the key is used.",
      "A key that was here before stops working, and every rule approved with it ends.",
    ].join("\n");
  }
  return [
    "Create the approval key for Align on this Mac.",
    "The key stays in this Mac's Secure Enclave and cannot be copied.",
    "Align asks for Touch ID or your password each time the key is used.",
    "A key that was here before stops working, and every rule approved with it ends.",
  ].join("\n");
}

/** The window for `align on` when Align was off and this Mac already has its approval key. */
export function turnOnStatement(options?: { readonly providerName?: string; readonly executionTier?: ExecutionTier }): string {
  if (!options?.providerName && !options?.executionTier) {
    return [
      "Turn Align on for this computer.",
      "Your coding apps can then ask Codex to review or change code.",
      "Each repository and each person still needs your approval first.",
    ].join("\n");
  }
  const actor = options.providerName ? plain(options.providerName) : "your configured model";
  return [
    "Turn Align on for this computer.",
    `Your coding apps can then ask ${actor} to review or change code.`,
    ...(options.executionTier ? [`Execution mode: ${executionTierLabel(options.executionTier)}.`] : []),
    "Each repository and each person still needs your approval first.",
  ].join("\n");
}

/** The window for `align resume`. */
export function resumeStatement(): string {
  return [
    "Resume Align on this computer.",
    "New requests can start again under the rules you already approved.",
    "Requests that were held stay held until you release each one.",
  ].join("\n");
}

// ---- What a decision is for ------------------------------------------------------------------------------------
// The helper signs the id of the challenge it showed. That id is a commitment to the challenge's nonce and to what
// the decision is for, so a signature covers more than the words in the window: a rule's subject and binding, the
// amount of a limit, or the one request an "Allow once" answers. A signed decision moved to another repository,
// destination, person, amount or request no longer matches its own id. The Align server computes the same value
// (lib/v2/v3-approval.mts), and scripts/test-v3-live-relay-schema.mjs compares the two.

/**
 * `what` names the standing thing a window is about: a rule's kind, subject and binding, or a limit and its amount.
 * `item` names the single request the window is about, or is null when the window is about no single request.
 */
export interface DecisionScope { readonly what: string; readonly item: string | null }

const HEX64 = /^[a-f0-9]{64}$/;
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The challenge id for a nonce and the hashes of what the decision is for. Throws TypeError on a malformed input. */
export function challengeIdFor(nonce: string, whatSha256: string, itemSha256: string | null): string {
  if (typeof nonce !== "string" || nonce.length === 0 || !HEX64.test(whatSha256) || (itemSha256 !== null && !HEX64.test(itemSha256))) {
    throw new TypeError("challengeIdFor: expected a nonce and SHA-256 hashes");
  }
  return `ch_${sha256Hex(`${nonce}\n${whatSha256}\n${itemSha256 ?? ""}`)}`;
}

/** The hash of an item, as the server receives it when it cannot rebuild the item itself. Null for no item. */
export function itemHash(item: string | null): string | null {
  return item === null ? null : sha256Hex(item);
}

/** In the exact content of a request to a person: what comes before this says what the request is, and what follows is its text. */
export const SENT_TEXT = "\nThe exact text that is sent:\n\n";

/** How many characters of a text nobody would see: a control character, or an invisible one other than a joiner. Null when none. */
export function unseenNote(text: string): string | null {
  const count = text.replace(/\r\n?/g, "\n").match(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|[^\P{Cf}\u200c\u200d]/gu)?.length ?? 0;
  return count === 0 ? null : `Not shown in it: ${count} invisible or control ${count === 1 ? "character" : "characters"}.`;
}

/**
 * The nonce of a challenge: a commitment to a random salt and to the exact content shown with the statement. The nonce
 * is signed, so a signature answers that content and no other, without a field that an Align server would have to know.
 * Whoever shows the content makes the nonce again from what they hold and refuses when it differs.
 */
export function contentNonce(salt: string, detail: string | undefined): string {
  return sha256Hex(canonicalJson({ detail: detail ?? null, salt }));
}

export function scopeChallengeId(nonce: string, scope: DecisionScope): string {
  if (typeof scope?.what !== "string" || (scope.item !== null && typeof scope.item !== "string")) {
    throw new TypeError("scopeChallengeId: expected what the decision is for");
  }
  return challengeIdFor(nonce, sha256Hex(scope.what), itemHash(scope.item));
}

/** What a standing rule is: its kind, who or what it is for, and everything it binds. */
export function ruleScope(kind: "repo" | "person", subject: string, binding: string): string {
  return canonicalJson({ binding, kind, subject });
}

/** Who a person rule is for: the workspace, the other person and the direction. The server builds the same value. */
export function personSubject(workspace: string, person: string, direction: "send" | "receive"): string {
  return `${workspace}\0${person}\0${direction}`;
}

/**
 * Someone invited by email address, who may have no account yet. They stand where a person's id would in the rule
 * subject. No account id has this form, so an approval for an address is never good for a person, or the other way.
 */
export const inviteePerson = (email: string): string => `invite:${email}`;
/** How that person is named in the statement. It says what accepting does, because the server adds them on accept. */
export const inviteeLabel = (email: string): string => `${email}, by invite link (accepting adds them to the workspace)`;

/** One request between two people. `id` is the sender's own id when sending, and the server's id after that. */
export function relayItem(input: { purpose: "send" | "accept" | "release"; id: string; action: string; digest: string; bytes: number }): string {
  return canonicalJson({ action: input.action, bytes: input.bytes, digest: input.digest, id: input.id, purpose: input.purpose });
}

/** A spending limit and its exact amount: for one day, or standing until it is changed. */
export function limitScope(input: { day: string | null; micros: number }): string {
  return canonicalJson(input.day === null
    ? { kind: "raise_limit", micros: input.micros, scope: "standing" }
    : { day: input.day, kind: "raise_limit", micros: input.micros, scope: "day" });
}

/** Creating the approval key. The decision is signed by the key it creates, whose id is in the signed payload. */
export function enrollScope(): string {
  return canonicalJson({ kind: "enroll" });
}

/** Turning v3 back on. */
export function turnOnScope(): string {
  return canonicalJson({ kind: "resume", of: "off" });
}

/** Ending one pause. `since` is what the pause marker holds, so the approval does not end a later pause. */
export function resumeScope(input: { since: string }): string {
  return canonicalJson({ kind: "resume", of: "pause", since: input.since });
}

/** The files of one change that fall outside what was asked for. */
export function changeScope(input: { repoId: string; files: readonly string[] }): string {
  return canonicalJson({ files: [...input.files], kind: "scope", repo: input.repoId });
}

/** Commitment binding a Tier 1 draft-branch apply confirmation to the exact repo, branch, commit, files and diff digest. */
export function landChangeScope(input: {
  repoId: string; branch: string; commit: string; files: readonly string[]; diffSha256: string;
}): string {
  return canonicalJson({
    branch: input.branch,
    commit: input.commit,
    diffSha256: input.diffSha256,
    files: [...input.files],
    kind: "land_change",
    repo: input.repoId,
  });
}
