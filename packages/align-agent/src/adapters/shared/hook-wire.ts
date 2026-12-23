// Hook-safe shared wire helpers for normalizing payloads and formatting responses.
// Imports only Node built-ins (node:path) to keep the hook hot path under 150 ms p95.
import path from "node:path";

export function safeString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function safeObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function firstNonEmptyString(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) return item;
  }
  return null;
}

function toCamel(name: string): string {
  return name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

/** Look up the first defined, non-empty field using either snake_case or camelCase keys. */
export function pickField(body: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    for (const key of [name, toCamel(name)]) {
      const value = body[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return undefined;
}

/** Decode double-encoded JSON string argument values produced by Antigravity tool payloads. */
export function unwrapDoubleEncodedArgs(args: unknown): Record<string, unknown> | string | null {
  if (args === null || args === undefined) return null;
  if (typeof args === "string") {
    const trimmed = args.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return unwrapDoubleEncodedArgs(parsed);
        }
        if (typeof parsed === "string") return parsed;
      } catch {
        /* keep original string */
      }
    }
    return args;
  }
  if (typeof args !== "object" || Array.isArray(args)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        /* keep literal string */
      }
    }
    out[k] = v;
  }
  return out;
}

/** A command as Align's shell readers take it: PowerShell separates folders with `\`, which they would read as an escape. */
export function readableCommand(tool: string | null | undefined, command: string): string {
  return tool?.toLowerCase() === "powershell" ? command.replaceAll("\\", "/") : command;
}

/** Single-quote a shell token safely for POSIX /bin/sh hook commands. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `s` as one word of a command to paste: as it is when it is plain, else quoted. */
export const shellWord = (s: string): string => (/^[A-Za-z0-9_.\/:@%+=-]+$/.test(s) ? s : shellQuote(s));

/** Cap injected model context to stay safely below each harness's character limit. */
export function truncateContext(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n[Align: context truncated to fit harness limit]";
  const budget = Math.max(0, maxChars - suffix.length);
  return text.slice(0, budget).trimEnd() + suffix;
}

/** Short user-facing summary derived from a full model-facing deny reason. */
export function shortUserDenyReason(reason: string, maxChars = 220): string {
  const first = reason.split(/\n+/)[0]?.trim() || reason.trim();
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 3).trimEnd()}...`;
}

/** Extract resolved absolute file paths from common file-tool argument keys. */
export function extractFilePaths(
  input: Record<string, unknown> | undefined,
  cwd: string | null,
  keys: readonly string[],
): string[] {
  if (!input) return [];
  const base = cwd || "/";
  const found: string[] = [];
  for (const key of keys) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) found.push(v.trim());
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) found.push(item.trim());
      }
    }
  }
  return [...new Set(found.map((p) => path.resolve(base, p)))];
}

/** Extract patch target paths from Codex apply_patch unified patch format. */
export function extractCodexPatchPaths(
  input: Record<string, unknown> | undefined,
  cwd: string | null,
): string[] {
  if (!input) return [];
  const base = cwd || "/";
  const raw: string[] = [];
  const cmd = typeof input.command === "string" ? input.command : typeof input.patch === "string" ? input.patch : null;
  if (cmd) {
    for (const m of cmd.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
      const target = (m[1] || m[2] || "").trim();
      if (target) raw.push(target);
    }
  }
  for (const key of ["file_path", "path"]) {
    if (typeof input[key] === "string" && (input[key] as string).trim()) {
      raw.push((input[key] as string).trim());
    }
  }
  return [...new Set(raw.map((p) => path.resolve(base, p)))];
}
