// Shared contracts for the live v3 path. Fixture modules under lease/, broker/, confirm/ and redaction/ are test
// doubles for the earlier rehearsal and are not imported from here.

export interface ExactBytes { readonly sha256: string; readonly byteLength: number }

export type ProviderKind = "openai" | "anthropic" | "openai-compatible";
export type ApprovalAssurance = "touch-id" | "passkey" | "software-key";
export type ApprovalKeyAlg = "ecdsa-p256" | "ed25519";
export type ExecutionTier = "patch_worktree" | "sealed_container";
export type ExecutionPreference = "auto" | "no_docker" | "docker_only";

/** The one external destination a rule can name. Every field is shown to the person and bound into the rule. */
export interface Destination {
  readonly provider: ProviderKind;
  /** "http" is permitted only for verified loopback (127.0.0.1, ::1, localhost). Omitted means "https". */
  readonly scheme?: "https" | "http";
  readonly host: string;
  /** Explicit port (443 default for https). Omitted means the default port for the scheme. */
  readonly port?: number;
  readonly path: string;
  readonly account: string;
  readonly model: string;
  readonly retention: string;
}

export interface V3Limits {
  /** Request input after redaction, in UTF-8 bytes. */
  readonly inputBytes: number;
  /**
   * The most that files nobody changed or named may add to one review, in UTF-8 bytes. The diff, changed files and
   * files named in the ask or in `paths` are not counted against it. They are limited by `inputBytes` alone.
   */
  readonly contextBytes: number;
  readonly outputTokens: number;
  readonly turnsPerConversation: number;
  readonly conversationMs: number;
  readonly stepsPerChange: number;
  readonly changeMs: number;
  /** Daily spend limit in micro-USD (1 USD = 1_000_000). */
  readonly dailyMicros: number;
  readonly grantTtlMs: number;
  readonly requestTimeoutMs: number;
  readonly challengeMs: number;
}

export interface V3PriceCard {
  /** Picodollars per token (USD per million tokens * 1e6), the unit spend/prices.ts uses. */
  readonly inputPicoPerToken: number;
  readonly outputPicoPerToken: number;
  readonly cacheReadPicoPerToken?: number;
  readonly cacheWrite5mPicoPerToken?: number;
  readonly cacheWrite1hPicoPerToken?: number;
  readonly cacheWritePicoPerToken?: number;
}

export interface V3Prices extends V3PriceCard {
  /** True when the model had no row and the highest known price was used. */
  readonly assumed: boolean;
  /** True for verified loopback endpoints metered at $0.00 (local unmetered). */
  readonly localFree?: boolean;
  /** Optional long-context rate card when total prompt tokens exceed `inputTokens`. */
  readonly over?: {
    readonly inputTokens: number;
    readonly rates: V3PriceCard;
  };
}

export interface V3Config {
  /** <ALIGN_HOME>/v3. Mode 0700. */
  readonly home: string;
  readonly destination: Destination;
  readonly limits: V3Limits;
  readonly prices: V3Prices;
  readonly now: () => number;
  /** Optional execution tier preference for align_change (patch_worktree vs sealed_container). */
  readonly executionPreference?: ExecutionPreference;
  /** True only when the user explicitly opted into HTTPS to private RFC1918 / ULA LAN hosts. */
  readonly allowLan?: boolean;
}

// ---- Redaction -------------------------------------------------------------------------------------------------

export interface RedactionReport {
  readonly text: string;
  readonly count: number;
  readonly redactedChars: number;
  readonly totalChars: number;
  readonly kinds: Readonly<Record<string, number>>;
}

// ---- Snapshot --------------------------------------------------------------------------------------------------

export type ExclusionReason = "deny_list" | "binary" | "too_large" | "symlink" | "submodule";
export interface SnapshotFile { readonly path: string; readonly blob: string; readonly bytes: number; readonly mode: string }
export interface Snapshot {
  readonly repoRoot: string;
  /** Stable identity a rule binds: sha256 of the root commit and the real path of the git common directory. */
  readonly repoId: string;
  readonly baseCommit: string;
  /** Tree of the working state at snapshot time, including uncommitted and untracked, non-ignored files. */
  readonly treeId: string;
  readonly dirty: boolean;
  /**
   * Private git object directory holding blobs and trees for uncommitted content, so a snapshot never writes into
   * the repository. Read snapshot objects with GIT_OBJECT_DIRECTORY set to this and the repository's own object
   * directory as an alternate.
   */
  readonly objectDir: string;
  /** Included files only. The tree contains exactly these paths. */
  readonly files: readonly SnapshotFile[];
  readonly excluded: readonly { readonly path: string; readonly reason: ExclusionReason }[];
}
/**
 * `over_budget`: it did not fit in one request. `not_selected`: nobody changed or named it, and the allowance for
 * such files was used by files that rank higher. The last three are for a path that was named: git ignores it, it is
 * outside the repository, or there is no such file.
 */
export type LeftOutReason = "over_budget" | "not_selected" | "mostly_redacted" | ExclusionReason |
  "ignored_by_git" | "outside_repository" | "not_found";
export interface LeftOut { readonly path: string; readonly reason: LeftOutReason }
export interface Selection {
  /** Redacted file texts that fit the budget, in send order. */
  readonly included: readonly { readonly path: string; readonly text: string; readonly redactions: number }[];
  /** Redacted diff of the snapshot against the base commit, or null when the tree is clean. */
  readonly diff: string | null;
  readonly leftOut: readonly LeftOut[];
  readonly redactions: number;
  readonly bytes: number;
}

// ---- Decisions and rules ---------------------------------------------------------------------------------------

/** relax: a Mission Control decision that loosens one Align safety setting (engine/confirm.ts, D14). */
export type DecisionKind = "enroll" | "repo_rule" | "person_rule" | "raise_limit" | "scope" | "resume" | "relax";
export type DecisionChoice = "always" | "once";

export interface Challenge {
  readonly v: 1;
  readonly id: string;
  /** Made from `salt` and `detail` (statement.ts contentNonce). Signing it signs which exact content was shown. */
  readonly nonce: string;
  /** Random for each challenge. It travels with the challenge and is never signed or sent to a server. */
  readonly salt: string;
  readonly kind: DecisionKind;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly policyRev: number;
  /** Exact text the helper renders. The decision binds its SHA-256. */
  readonly statement: string;
  readonly statementSha256: string;
  /** Optional longer text behind the "View exact content" control. The nonce commits to it. */
  readonly detail?: string;
  readonly choices: readonly DecisionChoice[];
}

/** payload is RFC 8785-style canonical JSON of DecisionPayload. signature is base64 DER ECDSA P-256 over SHA-256. */
export interface SignedDecision { readonly payload: string; readonly signature: string }
export interface DecisionPayload {
  readonly v: 1;
  readonly kind: DecisionKind;
  readonly challenge_id: string;
  readonly nonce: string;
  readonly statement_sha256: string;
  readonly decision: DecisionChoice;
  readonly device_id: string;
  readonly policy_rev: number;
  readonly decided_at: number;
  readonly helper_version: string;
}
/**
 * When the approval window was put in front of the person, and when the window program became the active one, in
 * epoch milliseconds on this Mac's clock. The window program reports them. They are outside everything that is signed.
 */
export interface WindowTiming { readonly shownAt: number; readonly activeAt: number | null }

export type HelperOutcome = { readonly status: "decided"; readonly decision: SignedDecision; readonly window?: WindowTiming } |
  {
    readonly status: "cancelled" | "timeout" | "unavailable"; readonly window?: WindowTiming;
    /**
     * `unsupported_kind`: the helper refused the challenge because it does not know its kind, as a helper built before
     * that kind existed (for example `relax`) does. `no_terminal`: a software key needs a person at a terminal, and
     * there is none. Any other failure leaves it out.
     */
    readonly reason?: "unsupported_kind" | "no_terminal";
  };

/**
 * A new approval key, with the decision that key signed about its own enrollment. The key exists only because a
 * person approved the enrollment window and confirmed with Touch ID or their password.
 */
export type EnrollOutcome =
  { readonly status: "enrolled"; readonly deviceId: string; readonly publicKeyX963: string; readonly decision: SignedDecision;
    readonly window?: WindowTiming } |
  { readonly status: "cancelled" | "timeout" | "unavailable"; readonly window?: WindowTiming };

/** The only way a person's decision enters the daemon. Production spawns the Swift helper; tests inject a software key. */
export interface HelperPort {
  /** Shows the enrollment window for this challenge and, when the person approves it, creates the approval key. */
  enroll(challenge: Challenge): Promise<EnrollOutcome>;
  decide(challenge: Challenge): Promise<HelperOutcome>;
}

export type RuleKind = "repo" | "person";
export interface RuleRecord {
  readonly id: string;
  readonly kind: RuleKind;
  /** repoId for a repo rule; `${workspace}\0${person}\0${direction}` for a person rule. */
  readonly subject: string;
  /** Canonical JSON of everything the rule binds besides the subject. */
  readonly binding: string;
  /** Canonical JSON naming the one request the approval window was about, or null when it was about no single request. */
  readonly item: string | null;
  readonly scope: DecisionChoice;
  readonly createdAt: number;
}
export interface RepoRuleBinding {
  readonly destination: Destination;
  readonly actions: readonly ("review" | "change")[];
  /** Harness ids whose sessions may receive results, for example "antigravity" or "claude-code". */
  readonly returnTo: readonly string[];
  /** A fingerprint of the provider key the rule was approved with. Never any part of the key. */
  readonly key: string;
}

// ---- Grants ----------------------------------------------------------------------------------------------------

export type GrantKind = "dispatch" | "return" | "relay";
export interface GrantClaim {
  readonly kind: GrantKind;
  /** Where the exact bytes may go: `${host}${path}` for dispatch, `harness:${harness}:${session}` for return. */
  readonly audience: string;
  readonly ruleId: string;
  readonly conversationId: string;
  readonly turn: number;
  readonly step: number;
  readonly policyRev: number;
  readonly exact: ExactBytes;
  /** For a dispatch: the account label and the model the bytes go to. Left out for a return or a relay. */
  readonly account?: string;
  readonly model?: string;
}
export interface Grant { readonly id: string; readonly statement: string; readonly signature: string; readonly expiresAt: number }
export type GrantCheck = "ok" | "invalid" | "expired" | "used" | "mismatch";

// ---- Transport and broker --------------------------------------------------------------------------------------

export type SendState = "no_send" | "sent" | "unknown";
export interface TransportResult { readonly send: SendState; readonly status: number | null; readonly body: Buffer | null }
export interface Transport {
  readonly scheme?: "https" | "http";
  readonly host: string;
  readonly port?: number;
  readonly path: string;
  /**
   * beforeWrite runs once the socket is connected, immediately before the body is written. False aborts with no_send.
   * The transport passes the fingerprint of the key it is about to send with, so the caller can refuse another key.
   */
  post(body: Buffer, options: { readonly timeoutMs: number; readonly beforeWrite: (wire?: WireFacts) => boolean }): Promise<TransportResult>;
  /**
   * The fingerprint of the key this transport would send with now, or null when it has none. A transport that holds
   * no key of its own leaves this out.
   */
  readonly keyId?: () => string | null;
}
/** What the transport knows at the moment of the write. */
export interface WireFacts { readonly keyId: string }
export interface ToolCall { readonly id: string; readonly name: string; readonly arguments: string }

/** Provider-neutral conversation message used across review and change loops. */
export type ConversationMessage =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "assistant"; readonly text: string; readonly toolCalls?: readonly ToolCall[]; readonly opaqueState?: readonly unknown[] }
  | { readonly role: "tool_result"; readonly callId: string; readonly toolName: string; readonly output: string };

/** Provider-neutral token usage including prompt cache read/write tiers. */
export interface TokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens?: number;
  readonly cacheWrite5mTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly cacheWriteUnsplitTokens?: number;
}

export interface ModelResponse {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  /** Output items to resend verbatim on the next step of a tool loop. */
  readonly outputItems: readonly unknown[];
  /** Provider-specific opaque state (e.g. OpenAI reasoning items, Anthropic thinking/redacted_thinking blocks). */
  readonly opaqueState?: readonly unknown[];
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Optional structured token usage including cache tiers. */
  readonly usage?: TokenUsage;
  /** True when the model stopped at the output limit. */
  readonly truncated?: boolean;
}
export type DispatchOutcome =
  { readonly outcome: "sent"; readonly response: ModelResponse; readonly costMicros: number } |
  { readonly outcome: "unknown"; readonly costMicros: number } |
  { readonly outcome: "refused"; readonly reason: RefusalCode; readonly httpStatus?: number };

// ---- Refusals --------------------------------------------------------------------------------------------------

export type RefusalCode =
  "v3_off" | "config_missing" | "not_enrolled" | "not_a_repo" | "no_commits" |
  "decision_cancelled" | "decision_expired" | "decision_consumed" | "decision_invalid" |
  "rule_suspended" | "nothing_to_send" | "conversation_closed" | "turn_cap_reached" | "step_cap_reached" |
  "spend_cap_reached" | "grant_mismatch" | "grant_expired" | "grant_used" | "grant_invalid" |
  "send_failed" | "send_unknown" | "bad_response" | "authority_ended" | "paused" |
  "runner_unavailable" | "stop_unconfirmed" | "patch_out_of_scope" | "patch_empty" | "branch_exists" | "nothing_to_undo" |
  "apply_failed" | "no_git_identity" | "record_failed" | "relay_unavailable" | "relay_refused" | "person_unknown" |
  "folder_unknown" | "outside_session" | "no_terminal";

export class V3Refusal extends Error {
  readonly code: RefusalCode;
  readonly next: string;
  constructor(code: RefusalCode, what: string, next: string) {
    super(what);
    this.name = "V3Refusal";
    this.code = code;
    this.next = next;
  }
}

// ---- Relay -----------------------------------------------------------------------------------------------------
// Added for requests between people (relay.ts, relay-client.ts). Nothing above this line was changed.

/** The kinds of request one person can send another. */
export type RelayAction = "message" | "review" | "change";
/** Which way a person rule points: requests this person sends, or requests they take. */
export type RelayDirection = "send" | "receive";
/** What a person rule binds besides its subject. The subject already names the workspace, the person and the direction. */
export interface PersonRuleBinding { readonly actions: readonly RelayAction[]; readonly draftBranch: boolean }
