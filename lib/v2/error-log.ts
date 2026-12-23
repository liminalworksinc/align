// What a hosted server may write to its log about an unexpected error: enough to find the failing line, and nothing a
// person sent. A message can quote a body, a token, an address or a goal (SQLite's and JSON's do), so no message is
// ever logged. What is kept: the error's name and code, and where it was thrown as built file, line and column, which
// the build commit turns back into source. No imports, so instrumentation.ts can use it too. scripts/test-health.mjs
// feeds it errors that carry a marker in every field.

export const UNKNOWN_COMMIT = "UNKNOWN";
/** The commit this build was made from, set at build time (Dockerfile, ALIGN_BUILD_COMMIT), or UNKNOWN. */
export function buildCommit(env: NodeJS.ProcessEnv = process.env): string {
  const c = env.ALIGN_BUILD_COMMIT ?? "";
  return /^[0-9a-f]{40}$/.test(c) ? c : UNKNOWN_COMMIT;
}

const MAX_FRAMES = 6;
// The names and codes of the runtime, SQLite and our own classes. Anyone can set `name` on an error, so the shape is strict.
const NAME = /^(?:[A-Z][A-Za-z0-9]{0,40})?(?:Error|Exception)$/;
const CODE = /^(?:E[A-Z0-9]{2,20}|(?:ERR|SQLITE|UND_ERR)_[A-Z0-9_]{2,50})$/;
// One stack frame: "    at fn (file:line:col)" or "    at file:line:col".
const FRAME = /^\s+at (?:.* \((.+):(\d+):(\d+)\)|(?:async )?(\S+):(\d+):(\d+))$/;
// The part of a frame's path that belongs to the program, never where it is installed.
const FILE = /(?:^|\/)((?:\.next|node_modules|app|lib)\/[\w@.[\]~+/-]{1,160}\.[cm]?[jt]sx?)$|^(node:[\w/]{1,80})$/;

function framesOf(err: { message?: unknown; stack?: unknown }): string[] {
  if (typeof err.stack !== "string" || typeof err.message !== "string") return [];
  // The stack starts with the message, which can hold lines made to look like frames. Cut it off exactly, or keep nothing.
  let rest = err.stack;
  if (err.message) {
    const at = rest.indexOf(err.message);
    if (at < 0 || rest.slice(0, at).includes("\n")) return [];
    rest = rest.slice(at + err.message.length);
  }
  const out: string[] = [];
  for (const line of rest.split("\n").slice(1)) {
    const m = FRAME.exec(line);
    const file = m && FILE.exec((m[1] ?? m[4]).replace(/^file:\/\//, "").replace(/\?.*$/, ""));
    if (!m || !file) continue;
    out.push(`${file[1] ?? file[2]}:${m[2] ?? m[5]}:${m[3] ?? m[6]}`);
    if (out.length === MAX_FRAMES) break;
  }
  return out;
}

export interface SafeError {
  error: string;
  code?: string;
  sqliteCode?: number;
  at?: string[];
  cause?: SafeError;
}

/** The loggable part of any thrown value. Anything that doesn't fit a fixed shape is left out, not cleaned up. */
export function safeError(e: unknown, depth = 0): SafeError {
  const err = (e && typeof e === "object" ? e : {}) as { name?: unknown; code?: unknown; errcode?: unknown; message?: unknown; stack?: unknown; cause?: unknown };
  const out: SafeError = { error: typeof err.name === "string" && NAME.test(err.name) ? err.name : "unknown" };
  if (typeof err.code === "string" && CODE.test(err.code)) out.code = err.code;
  if (typeof err.errcode === "number") out.sqliteCode = err.errcode;
  const at = framesOf(err);
  if (at.length) out.at = at;
  if (depth === 0 && err.cause && typeof err.cause === "object") out.cause = safeError(err.cause, 1);
  return out;
}
