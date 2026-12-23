// Content that came from agent logs, files, or prompts is returned to MCP callers inside an <untrusted-text> envelope,
// so a supervising model reads it as data. A closing tag inside the content is neutralized so it cannot end the envelope.

/** The start of anything a reader could take for an envelope tag. */
const TAG = /<(?=[\s\/]*untrusted-text)/gi;

export function untrusted(source: string, text: string): string {
  const src = source.replace(/["<>&\r\n]/g, "_").slice(0, 120);
  return `<untrusted-text source="${src}">${String(text).replace(TAG, "&lt;")}</untrusted-text>`;
}

const ENVELOPE = /^<untrusted-text source="[^"<>&\r\n]*">([\s\S]*)<\/untrusted-text>$/;

/** The text inside one whole envelope, or null. Text that only starts and ends like one is not an envelope. */
export function openEnvelope(text: string): string | null {
  const body = ENVELOPE.exec(text)?.[1];
  return body === undefined || body.search(TAG) >= 0 ? null : body.replace(/&lt;(?=[\s\/]*untrusted-text)/gi, "<");
}

/** Fields whose text Align writes itself. */
const OURS = new Set(["note", "hint", "waste_note", "ingest_note", "enforcement_note", "delivery_note", "trimmed_to_fit", "stat", "unpriced_reasons", "price_note", "removed"]);
/** Fields that are never passed back as an argument, so even a single word goes in an envelope. */
const FREE_TEXT = new Set(["path", "label", "description", "options", "narrative", "projection"]);
/**
 * An id or name a caller passes back to another tool: letters, digits and path punctuation, no spaces. Such a value
 * stays as it is. An id with anything else in it goes in an envelope, and the tools accept it back that way.
 */
const IDENTIFIER = /^[\p{L}\p{N}_.@\/+~:#=,%-]{0,200}$/u;

/**
 * A tool result with every string an agent could have written in an envelope. It names what is safe, not what is
 * unsafe, so a field added later is enveloped until someone decides otherwise. Applying it twice changes nothing.
 */
export function envelopeResult<T>(value: T, key = "text", parent = ""): T {
  if (typeof value === "string") {
    if ((OURS.has(key) && parent !== "rule_spec") || openEnvelope(value) !== null) return value;
    if (IDENTIFIER.test(value) && (!FREE_TEXT.has(key) || parent === "window")) return value;
    return untrusted(key, value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => envelopeResult(v, key, parent)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [IDENTIFIER.test(k) ? k : k.slice(0, 200).replace(/[^\p{L}\p{N}_.@\/+~:#=,%-]/gu, "_"), envelopeResult(v, k, key)])) as T;
}

/** Arguments that name something a result returned: an id copied with its envelope works like the bare id. */
const ID_ARGUMENT = /(?:^|_)(?:id|ids|target|repo|repo_root|cwd|file_path|path_prefix|path_prefixes)$/;

export function openIdArguments(value: unknown, key = ""): unknown {
  if (typeof value === "string") return ID_ARGUMENT.test(key) ? (openEnvelope(value) ?? value) : value;
  if (Array.isArray(value)) return value.map((v) => openIdArguments(v, key));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, openIdArguments(v, k)]));
}
