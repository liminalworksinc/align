// Zero-code, zero-secret Markdown PR safety receipt formatter (`align sent --share-card`).
//
// Formats a copy-ready Markdown card strictly from local transfer metadata (sandbox tier, approval assurance,
// key fingerprint, redaction count, SHA-256 digest, byte count, provider/model, and cost). Never reads blob
// contents, prompts, replies, source code, secrets, emails, or machine-local filesystem paths.
import { redactForEgress } from "./redact.ts";
import { listTransfers, type TransferRow } from "./receipts.ts";
import type { V3Db } from "./store.ts";

export type ApprovalAssurance = "touch-id" | "passkey" | "software-key" | "unknown";
export type SandboxTier = "sealed_container" | "patch_worktree" | "none" | "unknown";
export type ShareCardAction = "review" | "change" | "message" | "transfer";

export interface ShareCardTransfer {
  readonly ts: number;
  readonly direction: TransferRow["direction"];
  readonly destination: string;
  readonly model: string | null;
  readonly bytes: number;
  readonly sha256: string;
  readonly redactions: number;
  readonly outcome: TransferRow["outcome"];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly costMicros?: number | null;
}

export interface ShareCardInput {
  readonly transfer: ShareCardTransfer;
  readonly action?: ShareCardAction;
  readonly sandboxTier?: SandboxTier;
  readonly approvalAssurance?: ApprovalAssurance;
  /** Hex fingerprint of the approval key (never a private key or full public key). */
  readonly keyFingerprint?: string | null;
  /** Optional provider display name (e.g. "Anthropic", "OpenAI", "Local"). */
  readonly providerLabel?: string | null;
  /** True when the change was applied cleanly and is reversible via `align undo`. */
  readonly undoable?: boolean;
}

export interface BranchShareCardOptions {
  readonly branchName?: string | null;
}

const HEX64 = /^[a-f0-9]{64}$/;
const HEX_FINGERPRINT = /^[a-f0-9]{8,64}$/;
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;
const EM_OR_EN_DASH = /[\u2013\u2014]/g;
const LOCAL_PATH_PATTERN = /(?:file:\/\/|\/(?:Users|home|private|var|tmp|Volumes|root|opt|etc|mnt)\/|[A-Za-z]:\\(?:Users|Windows|Program Files)\\|~\/)/i;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+\S{8,}|-----BEGIN\s+[A-Z ]+-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/;
const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,80}$/;

const ASSURANCE_LABEL: Record<ApprovalAssurance, string> = {
  "touch-id": "Touch ID (Secure Enclave)",
  passkey: "Passkey (WebAuthn UV)",
  "software-key": "Software key (TTY confirmation)",
  unknown: "Local confirmation",
};

const SANDBOX_LABEL: Record<SandboxTier, string> = {
  sealed_container: "Sealed no-network container",
  patch_worktree: "Isolated git worktree (zero-Docker)",
  none: "No sandbox execution",
  unknown: "Unspecified (not recorded)",
};

const ACTION_LABEL: Record<ShareCardAction, string> = {
  review: "review",
  change: "change",
  message: "message",
  transfer: "transfer",
};

function stripUnsafeText(raw: string): string {
  return raw
    .toWellFormed()
    .replace(CONTROL_OR_BIDI, " ")
    .replace(EM_OR_EN_DASH, "-")
    .replace(/[`<>[\]()]/g, "")
    .trim();
}

function containsForbiddenContent(value: string): boolean {
  if (LOCAL_PATH_PATTERN.test(value) || EMAIL_PATTERN.test(value) || SECRET_PATTERN.test(value)) return true;
  if (redactForEgress(value).count > 0) return true;
  return false;
}

function sanitizeShortLabel(value: string | null | undefined, fallback: string, maxLen = 64): string {
  if (typeof value !== "string") return fallback;
  const cleaned = stripUnsafeText(value);
  if (!cleaned || cleaned.length > maxLen) return fallback;
  if (containsForbiddenContent(cleaned)) return fallback;
  return cleaned;
}

/** Strict key fingerprint formatter: accepts hex only and returns short `abcd...1234` form. */
export function formatKeyFingerprint(fingerprint: string | null | undefined): string | null {
  if (typeof fingerprint !== "string") return null;
  const hex = fingerprint.toLowerCase().replace(/[\s:-]/g, "");
  if (!HEX_FINGERPRINT.test(hex)) return null;
  return `${hex.slice(0, 4)}...${hex.slice(-4)}`;
}

/** Strict SHA-256 formatter: returns both short prefix and validated 64-char hex, or null. */
function validateDigest(sha256: string | null | undefined): { short: string; full: string } | null {
  if (typeof sha256 !== "string") return null;
  const lower = sha256.trim().toLowerCase();
  if (!HEX64.test(lower)) return null;
  return { short: `${lower.slice(0, 8)}...${lower.slice(-4)}`, full: lower };
}

/** Derive a clean, zero-leak provider label from an explicit label or a destination host/endpoint. */
export function inferProviderLabel(destination: string, explicit?: string | null): string {
  if (explicit) {
    const cleanExplicit = sanitizeShortLabel(explicit, "");
    if (cleanExplicit) return cleanExplicit;
  }
  const dest = typeof destination === "string" ? destination.trim() : "";
  if (!dest) return "Provider";
  const lower = dest.toLowerCase();
  if (lower.includes("api.anthropic.com") || lower.startsWith("anthropic")) return "Anthropic";
  if (lower.includes("api.openai.com") || lower.startsWith("openai")) return "OpenAI";
  if (lower.includes("127.0.0.1") || lower.includes("localhost") || lower.includes("[::1]")) return "Local";
  if (lower.startsWith("relay:") || lower.includes("/api/v2/v3/relay")) return "Teammate Relay";
  if (lower.startsWith("harness:")) return "Local Harness";
  // Extract hostname only if URL-shaped, stripping path/query/userinfo.
  try {
    const host = new URL(dest.includes("://") ? dest : `https://${dest}`).hostname.toLowerCase();
    if (/^[a-z0-9.-]{1,64}$/.test(host) && !containsForbiddenContent(host)) {
      return host;
    }
  } catch {
    // Fall through to safe default.
  }
  return "External provider";
}

function sanitizeModel(model: string | null | undefined): string {
  if (typeof model !== "string") return "unspecified";
  const cleaned = stripUnsafeText(model);
  if (!SAFE_MODEL.test(cleaned)) return "unspecified";
  if (containsForbiddenContent(cleaned)) return "unspecified";
  return cleaned;
}

function sanitizeBranch(branch: string | null | undefined): string | null {
  if (typeof branch !== "string") return null;
  const cleaned = stripUnsafeText(branch);
  if (!SAFE_BRANCH.test(cleaned) || containsForbiddenContent(cleaned)) return null;
  return cleaned;
}

function formatBytes(bytes: number): string {
  const safe = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
  return `${safe.toLocaleString("en-US")} bytes`;
}

function formatCost(costMicros: number | null | undefined, providerLabel: string): string {
  if (costMicros === null || costMicros === undefined || !Number.isSafeInteger(costMicros) || costMicros < 0) {
    return "unmetered";
  }
  if (costMicros === 0 && providerLabel === "Local") {
    return "$0.00 (local)";
  }
  const usd = costMicros / 1_000_000;
  return usd < 0.01 && usd > 0 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "unknown";
  try {
    return new Date(ts).toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    return "unknown";
  }
}

function formatRedactions(count: number): string {
  const n = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  return `${n} ${n === 1 ? "secret" : "secrets"} redacted locally`;
}

/**
 * Format a single local transfer into a crisp, copy-ready Markdown PR safety receipt card.
 * Guarantees: zero source code, zero prompt/reply text, zero secrets, zero local paths, zero em dashes.
 */
export function formatShareCard(input: ShareCardInput): string {
  const { transfer } = input;
  const action: ShareCardAction = input.action && ACTION_LABEL[input.action] ? input.action : "transfer";
  const sandboxTier: SandboxTier = input.sandboxTier && SANDBOX_LABEL[input.sandboxTier] ? input.sandboxTier : "none";
  const assurance: ApprovalAssurance = input.approvalAssurance && ASSURANCE_LABEL[input.approvalAssurance]
    ? input.approvalAssurance
    : "unknown";
  const keyShort = formatKeyFingerprint(input.keyFingerprint);
  const digest = validateDigest(transfer.sha256);
  const provider = inferProviderLabel(transfer.destination, input.providerLabel);
  const model = sanitizeModel(transfer.model);
  const cost = formatCost(transfer.costMicros, provider);
  const redactionText = formatRedactions(transfer.redactions);
  const bytesText = formatBytes(transfer.bytes);
  const recorded = formatTimestamp(transfer.ts);

  const approvalSummary = keyShort
    ? `Confirmed via ${ASSURANCE_LABEL[assurance]} (\`key: ${keyShort}\`)`
    : `Confirmed via ${ASSURANCE_LABEL[assurance]}`;
  const digestSummary = digest ? `SHA-256 \`${digest.short}\`` : "SHA-256 unavailable";
  const outcomeSuffix = input.undoable
    ? `${transfer.outcome}, undoable via \`align undo\``
    : transfer.outcome;

  const lines = [
    "<!-- align-receipt:v1 -->",
    "> **Align Safety Receipt** | Verified locally",
    `> ${SANDBOX_LABEL[sandboxTier]} | ${approvalSummary} | ${redactionText} | ${digestSummary}`,
    "> <details><summary>Transfer metadata (0 source bytes shared)</summary>",
    ">",
    `> - **Action:** \`${ACTION_LABEL[action]}\` (${outcomeSuffix})`,
    `> - **Provider / Model:** ${provider} / \`${model}\` (${bytesText}, ${cost})`,
    `> - **Sandbox:** ${SANDBOX_LABEL[sandboxTier]}`,
    `> - **Approval:** ${ASSURANCE_LABEL[assurance]}${keyShort ? ` (key \`${keyShort}\`)` : ""}`,
    `> - **Redactions:** ${redactionText}`,
    `> - **Digest (SHA-256):** \`${digest ? digest.full : "unavailable"}\``,
    `> - **Recorded:** \`${recorded}\``,
    "> </details>",
  ];
  return lines.join("\n");
}

/**
 * Format multiple transfers (e.g. `align sent --share-card --branch`) into one compact PR receipt card.
 */
export function formatBranchShareCard(inputs: readonly ShareCardInput[], options: BranchShareCardOptions = {}): string {
  if (inputs.length === 0) {
    return [
      "<!-- align-receipt:v1 -->",
      "> **Align Safety Receipt** | No transfers recorded",
    ].join("\n");
  }
  if (inputs.length === 1) {
    return formatShareCard(inputs[0]!);
  }

  let totalBytes = 0;
  let totalRedactions = 0;
  let totalCostMicros = 0;
  let anyCost = false;
  const providers = new Set<string>();
  const sandboxes = new Set<string>();

  for (const item of inputs) {
    const t = item.transfer;
    totalBytes += Number.isSafeInteger(t.bytes) && t.bytes >= 0 ? t.bytes : 0;
    totalRedactions += Number.isSafeInteger(t.redactions) && t.redactions >= 0 ? t.redactions : 0;
    if (typeof t.costMicros === "number" && Number.isSafeInteger(t.costMicros) && t.costMicros >= 0) {
      totalCostMicros += t.costMicros;
      anyCost = true;
    }
    providers.add(inferProviderLabel(t.destination, item.providerLabel));
    const tier: SandboxTier = item.sandboxTier && SANDBOX_LABEL[item.sandboxTier] ? item.sandboxTier : "none";
    sandboxes.add(SANDBOX_LABEL[tier]);
  }

  const branch = sanitizeBranch(options.branchName);
  const first = inputs[0]!;
  const assurance: ApprovalAssurance = first.approvalAssurance && ASSURANCE_LABEL[first.approvalAssurance]
    ? first.approvalAssurance
    : "unknown";
  const keyShort = formatKeyFingerprint(first.keyFingerprint);
  const providerList = [...providers].sort().join(", ");
  const costText = anyCost ? formatCost(totalCostMicros, providerList) : "unmetered";
  const header = branch ? `**Align Safety Receipt** | Branch \`${branch}\`` : "**Align Safety Receipt** | Verified locally";

  const lines = [
    "<!-- align-receipt:v1 -->",
    `> ${header}`,
    `> ${inputs.length} transfers | ${formatBytes(totalBytes)} | ${formatRedactions(totalRedactions)} | ${costText}`,
    "> <details><summary>Transfer receipts (0 source bytes shared)</summary>",
    ">",
    `> - **Providers:** ${providerList}`,
    `> - **Sandboxes:** ${[...sandboxes].sort().join(", ")}`,
    `> - **Approval:** ${ASSURANCE_LABEL[assurance]}${keyShort ? ` (key \`${keyShort}\`)` : ""}`,
  ];

  for (const item of inputs) {
    const t = item.transfer;
    const digest = validateDigest(t.sha256);
    const model = sanitizeModel(t.model);
    const action: ShareCardAction = item.action && ACTION_LABEL[item.action] ? item.action : "transfer";
    lines.push(
      `> - \`${digest ? digest.short : "unavailable"}\` | \`${action}\` | \`${model}\` | ${formatBytes(t.bytes)} | ${formatRedactions(t.redactions)} | ${t.outcome}`,
    );
  }
  lines.push("> </details>");
  return lines.join("\n");
}

function tableHasColumn(db: V3Db, table: string, column: string): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return cols.some((c) => c.name === column);
  } catch {
    return false;
  }
}

function readLocalApproval(db: V3Db): { keyFingerprint: string | null; assurance: ApprovalAssurance } {
  try {
    const hasAssurance = tableHasColumn(db, "v3_enrollment", "assurance");
    const row = hasAssurance
      ? (db.prepare("SELECT device_id, assurance FROM v3_enrollment WHERE revoked_at IS NULL ORDER BY enrolled_at DESC LIMIT 1").get() as
          | { device_id: string; assurance?: string }
          | undefined)
      : (db.prepare("SELECT device_id FROM v3_enrollment WHERE revoked_at IS NULL ORDER BY enrolled_at DESC LIMIT 1").get() as
          | { device_id: string }
          | undefined);
    if (!row) return { keyFingerprint: null, assurance: "unknown" };
    const rawAssurance = (row as { assurance?: string }).assurance;
    const assurance: ApprovalAssurance =
      rawAssurance === "touch-id" || rawAssurance === "passkey" || rawAssurance === "software-key"
        ? rawAssurance
        : "unknown";
    return { keyFingerprint: row.device_id, assurance };
  } catch {
    return { keyFingerprint: null, assurance: "unknown" };
  }
}

function readTransferContext(db: V3Db, row: TransferRow): { action: ShareCardAction; undoable: boolean; sandboxTier: SandboxTier } {
  let action: ShareCardAction = row.direction === "to_relay" || row.direction === "from_relay" ? "message" : "transfer";
  let undoable = false;
  let sandboxTier: SandboxTier = "none";

  try {
    const conv = db
      .prepare("SELECT kind FROM v3_conversations WHERE id = ?")
      .get(row.conversationId) as { kind?: string } | undefined;
    if (conv?.kind === "review" || conv?.kind === "change") {
      action = conv.kind;
    }
  } catch {
    // Conversation table optional in minimal test fixtures.
  }

  try {
    const undo = db
      .prepare("SELECT 1 AS x FROM v3_undo WHERE conversation_id = ? AND state = 'applied' LIMIT 1")
      .get(row.conversationId);
    undoable = Boolean(undo);
  } catch {
    undoable = false;
  }

  try {
    if (tableHasColumn(db, "v3_transfers", "execution_tier")) {
      const tierRow = db
        .prepare("SELECT execution_tier FROM v3_transfers WHERE id = ?")
        .get(row.id) as { execution_tier?: string | null } | undefined;
      if (tierRow?.execution_tier === "sealed_container" || tierRow?.execution_tier === "patch_worktree") {
        sandboxTier = tierRow.execution_tier;
      } else if (action === "change") {
        sandboxTier = "unknown";
      }
    } else if (action === "change") {
      sandboxTier = "unknown";
    }
  } catch {
    // Keep default sandbox tier.
  }

  return { action, undoable, sandboxTier };
}

/**
 * Load one or more local transfer records from `state.db` and format a zero-code Markdown receipt card.
 * Never reads blobs, prompts, replies, or local file paths.
 */
export function buildShareCardFromDb(
  db: V3Db,
  options: { readonly sha256Prefix?: string; readonly branch?: boolean; readonly branchName?: string; readonly limit?: number } = {},
): string | null {
  const rows = listTransfers(db, { limit: options.limit ?? 100 });
  if (rows.length === 0) return null;

  const { keyFingerprint, assurance } = readLocalApproval(db);

  if (options.sha256Prefix) {
    const prefix = options.sha256Prefix.trim().toLowerCase();
    if (!/^[a-f0-9]{4,64}$/.test(prefix)) return null;
    const matched = rows.find((r) => r.sha256.startsWith(prefix));
    if (!matched) return null;
    const ctx = readTransferContext(db, matched);
    return formatShareCard({
      transfer: matched,
      action: ctx.action,
      sandboxTier: ctx.sandboxTier,
      approvalAssurance: assurance,
      keyFingerprint,
      undoable: ctx.undoable,
    });
  }

  if (options.branch) {
    const items: ShareCardInput[] = rows.slice(0, 20).map((row) => {
      const ctx = readTransferContext(db, row);
      return {
        transfer: row,
        action: ctx.action,
        sandboxTier: ctx.sandboxTier,
        approvalAssurance: assurance,
        keyFingerprint,
        undoable: ctx.undoable,
      };
    });
    return formatBranchShareCard(items, { branchName: options.branchName });
  }

  const latest = rows[0]!;
  const ctx = readTransferContext(db, latest);
  return formatShareCard({
    transfer: latest,
    action: ctx.action,
    sandboxTier: ctx.sandboxTier,
    approvalAssurance: assurance,
    keyFingerprint,
    undoable: ctx.undoable,
  });
}
