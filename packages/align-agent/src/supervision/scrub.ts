// Secret scrubbing for everything written to args_redacted and error_summary. Runs before truncation so a secret can
// never survive by being cut in half. Patterns are deliberately broad: a false positive costs a few characters of log,
// a false negative leaks a credential into a database other tools read.

export const ARGS_MAX_BYTES = 2048;
export const ERROR_MAX_CHARS = 300;
const R = "[REDACTED]";

/** Key names whose values are always secret, wherever they appear (JSON keys, env assignments, CLI flags). */
// Suffix match: "github_token" and "client_secret" are secret, "max_tokens" and "secretary" are not.
const SECRET_KEY = /(?:api[_-]?key|apikey|secret|secret[_-]?key|token|passw(?:or)?d|private[_-]?key|access[_-]?key|credentials?|auth|authorization|session[_-]?key|cookie)$/i;

export function isSecretField(key: string): boolean { return SECRET_KEY.test(key); }

const PATTERNS: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // PEM private key blocks.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, R],
  // Provider keys with recognizable prefixes.
  [/\bsk-ant-[A-Za-z0-9_\-]{8,}/g, R],
  [/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{16,}/g, R],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, R],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\bglpat-[A-Za-z0-9_\-]{16,}/g, R],
  [/\bxox[abprs]-[A-Za-z0-9\-]{10,}/g, R],
  [/\bAIza[0-9A-Za-z_\-]{30,}/g, R],
  [/\bnpm_[A-Za-z0-9]{30,}/g, R],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, R],
  // JWTs.
  [/\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, R],
  // Authorization headers and bearer tokens.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=\-]{8,}/gi, (_m, scheme) => `${scheme} ${R}`],
  // Credentials embedded in URLs.
  // The lookbehinds in this and the key pattern below start a match only at the beginning of a run, which keeps both
  // linear: without them a long run of word characters backtracks quadratically (seen on 100 KB pasted prompts).
  [/(?<![a-z0-9+.\-])([a-z][a-z0-9+.\-]*:\/\/)([^\s:@\/]+):([^\s@\/]+)@/gi, (_m, scheme, user) => `${scheme}${user}:${R}@`],
  // AWS secret access key assignments (40 chars base64-ish) in any syntax.
  [/(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9\/+=]{30,}/gi, (_m, k) => `${k}${R}`],
  // .env style and shell assignments: NAME=value where NAME looks secret.
  [
    /\b([A-Z0-9_]*(?:API_?KEY|SECRET|SECRET_KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|AUTH))\s*=\s*("[^"]*"|'[^']*'|[^\s"'&;|]+)/gi,
    (_m, k) => `${k}=${R}`,
  ],
  // JSON / YAML style "key": "value" where the key looks secret.
  [
    /(["']?)(?<![A-Za-z0-9_\-.])([A-Za-z0-9_\-.]*(?:api[_-]?key|apikey|secret|secret[_-]?key|token|password|passwd|private[_-]?key|access[_-]?key|credentials?|authorization))\1(\s*[:=]\s*)(?!(?:Bearer|Basic|Token)\s+\[REDACTED\]|"?\[REDACTED\])("[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
    (_m, q, k, sep) => `${q}${k}${q}${sep}"${R}"`,
  ],
  // CLI flags: --password foo, --token=foo, -p'foo' is too ambiguous to catch safely and is left alone.
  [/(--?(?:password|passwd|token|api-key|apikey|secret|access-key|client-secret)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, (_m, f) => `${f}${R}`],
];

/**
 * Fields are truncated to at most 2 KB after scrubbing, so only a bounded prefix can ever be written. Scrubbing that
 * prefix (with a wide margin) instead of a 500 KB tool input keeps hooks fast and cannot leak anything: text beyond the
 * prefix never reaches the output.
 */
export const SCRUB_PREFIX_CHARS = 16_384;

/** Scrub at most the first `max` characters (callers truncate their output well below that). */
export function scrubPrefix(input: string, max = SCRUB_PREFIX_CHARS): string {
  return scrubText(input.length > max ? input.slice(0, max) : input);
}

export function scrubText(input: string): string {
  let s = input;
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep as never);
  return s;
}

/** Deep-copy a JSON-ish value replacing values under secret-looking keys, then regex-scrub every string. */
export function scrubValue(v: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth-limit]";
  if (typeof v === "string") return scrubPrefix(v);
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => scrubValue(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSecretField(k) && val != null && val !== "" ? R : scrubValue(val, depth + 1);
    }
    return out;
  }
  return v;
}

/** Truncate to a UTF-8 byte budget without splitting a code point. */
export function truncateBytes(s: string, max: number, marker = "...[truncated]"): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return s;
  const budget = Math.max(0, max - Buffer.byteLength(marker));
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // back up to a code-point boundary
  return buf.subarray(0, end).toString("utf8") + marker;
}

export function redactArgs(args: unknown): string | null {
  if (args == null) return null;
  const scrubbed = scrubValue(args);
  const text = typeof scrubbed === "string" ? scrubbed : JSON.stringify(scrubbed);
  return truncateBytes(scrubPrefix(text ?? ""), ARGS_MAX_BYTES);
}

export function redactError(err: unknown): string | null {
  if (err == null || err === "") return null;
  const text = scrubPrefix(typeof err === "string" ? err : err instanceof Error ? err.message : JSON.stringify(err), 4096);
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= ERROR_MAX_CHARS ? oneLine : oneLine.slice(0, ERROR_MAX_CHARS - 3) + "...";
}
