// One text for one value: keys sorted, no spaces. Everything that is hashed or signed goes through here.
import { createHash } from "node:crypto";

export class BundleError extends Error {
  // code is a short word a program can act on, for example "tampered", "expired", "replay", "downgrade".
  constructor(code, message) {
    super(message);
    this.name = "BundleError";
    this.code = code;
  }
}
export const refuse = (code, message) => {
  throw new BundleError(code, message);
};
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isHash = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const isTime = (v) => Number.isSafeInteger(v) && v >= 0;

export function canonical(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" && Number.isFinite(v)) return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  throw new TypeError(`cannot write ${typeof v} as canonical JSON`);
}
// Reads bytes that must already be canonical, so that no byte can change without being noticed.
export function readCanonical(bytes, what) {
  let v;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    refuse("tampered", `${what} is not readable JSON`);
  }
  if (!Buffer.from(canonical(v)).equals(bytes)) refuse("tampered", `${what} is not in canonical form`);
  return v;
}
export function fields(v, names, what) {
  if (!isObj(v)) refuse("invalid", `${what} must be an object`);
  if (Object.keys(v).sort().join() !== [...names].sort().join()) refuse("invalid", `${what} must have exactly these fields: ${names.join(", ")}`);
  return v;
}
