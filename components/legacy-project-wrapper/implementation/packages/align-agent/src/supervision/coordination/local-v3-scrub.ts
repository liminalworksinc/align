import { isSecretField, scrubText } from "../scrub.ts";

export const LOCAL_V3_SCRUB_BYTES = 8_192;
const MAX_DEPTH = 24;
const MAX_NODES = 1_024;
const refused = () => ({ status: "refused" as const });

/**
 * Offline fixture diagnostic only. Validate bounded UTF-8/JSON and recognize scrub patterns; never return a
 * scrubbed excerpt, raw input, key names, content hash, or a judgment that anything is safe for disclosure.
 */
export function inspectLocalV3Scrub(bytes: Uint8Array, format: "json" | "text") {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > LOCAL_V3_SCRUB_BYTES ||
      (format !== "json" && format !== "text")) return refused();
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const input: unknown = format === "json" ? JSON.parse(text) : text;
    const todo: Array<[unknown, number]> = [[input, 0]];
    let nodes = 0, flagged_fields = 0;
    while (todo.length) {
      const [value, depth] = todo.pop()!;
      if (++nodes > MAX_NODES || depth > MAX_DEPTH) return refused();
      if (typeof value === "string") {
        if (!value.isWellFormed()) return refused();
        if (scrubText(value) !== value) flagged_fields++;
      } else if (Array.isArray(value)) {
        for (const item of value) todo.push([item, depth + 1]);
      } else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          if (!key.isWellFormed()) return refused();
          if (isSecretField(key)) flagged_fields++;
          else if (scrubText(key) !== key) flagged_fields++;
          // Even when a key flags the whole subtree, validate its shape and count all visited nodes.
          todo.push([item, depth + 1]);
        }
      } else if (typeof value === "number" && !Number.isFinite(value)) return refused();
    }
    return { status: "inspected" as const, flagged_fields };
  } catch {
    return refused();
  }
}
