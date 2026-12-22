import { randomBytes } from "node:crypto";

// Authorization codes (lib/oauth/server.ts): single use, in memory, 60 seconds. They live in their own module so that
// whatever revokes a person's connected apps (lib/oauth/grants.ts) also ends the codes that would become new ones.

const CODE_TTL_MS = 60 * 1000;
const MAX_CODES = 1000;

export interface CodeEntry {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  challenge: string;
  resource: string;
  ws: string;
  user_id: string;
  scopes: string[];
  exp: number;
  used: { grant: string } | null;
  /** The person signed out everywhere, or left the workspace. An exchange that already holds this entry checks it when
   *  it writes the grant. */
  ended: boolean;
}

const g = globalThis as unknown as { __alignOAuthCodes?: Map<string, CodeEntry> };
const codes = (g.__alignOAuthCodes ??= new Map());

export function putCode(entry: Omit<CodeEntry, "exp" | "used" | "ended">): string {
  const now = Date.now();
  for (const [k, v] of codes) if (v.exp + CODE_TTL_MS < now) codes.delete(k); // kept a while past expiry to catch reuse
  while (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value!);
  const code = randomBytes(32).toString("base64url");
  codes.set(code, { ...entry, exp: now + CODE_TTL_MS, used: null, ended: false });
  return code;
}

export const findCode = (code: string): CodeEntry | undefined => codes.get(code);
export const dropCode = (code: string) => codes.delete(code);

/** End this person's outstanding codes, in one workspace or in all of them. */
export function endCodesOf(userId: string, wsId?: string) {
  for (const [k, v] of codes) {
    if (v.user_id !== userId || (wsId !== undefined && v.ws !== wsId)) continue;
    v.ended = true;
    codes.delete(k);
  }
}
