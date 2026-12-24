import { X509Certificate, verify, type KeyObject } from "node:crypto";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import type { BetterAuthPlugin } from "better-auth";
import { z } from "zod";
import { firebase, type FirebaseSettings } from "./config";
import { audit, get, tx } from "./db";
import { nowIso } from "./ids";

// Google sign-in through a Firebase project the operator owns (docs/v2/FIREBASE.md). Off unless all of the
// ALIGN_FIREBASE_* settings are set (lib/v2/config.ts). The browser opens Google's window with Firebase's sign-in
// library and sends the server two things: an ID token (a signed statement of who signed in, good for an hour) and a
// refresh token. The server checks the ID token itself, against Google's published keys, before it signs anyone in.
// The refresh token is kept encrypted in ba_account, like the other providers', and is used only to read and write the
// shared records as that person (lib/v2/firebase-share.ts).

export const FIREBASE_PROVIDER = "firebase";
export const FIREBASE_SIGN_IN = "/sign-in/firebase";
export const FIREBASE_LINK = "/link-firebase";
const TIMEOUT_MS = 10_000;
const SKEW_S = 60;
/** A sign-in must have just happened: an older ID token is refused, so a leaked one can't open a session later. */
const FRESH_S = 5 * 60;

export interface FirebaseIdentity {
  uid: string;
  email: string;
  name: string;
  /** Seconds since 1970 when the person signed in to Google. */
  authTime: number;
}

/** The token is not one this server accepts. The message says why, for a log or a test, never for the person. */
export class FirebaseTokenError extends Error {}
/** A genuine Google sign-in with an email that is not on the list. */
class EmailNotListed extends FirebaseTokenError {
  readonly email: string;
  constructor(email: string) {
    super("email not allowed");
    this.email = email;
  }
}

const Header = z.object({ alg: z.literal("RS256"), kid: z.string().min(1).max(200) });
const Claims = z.object({
  iss: z.string(),
  aud: z.string(),
  sub: z.string().min(1).max(128),
  exp: z.number(),
  iat: z.number(),
  auth_time: z.number(),
  email: z.string().min(3).max(320),
  email_verified: z.literal(true),
  name: z.string().optional(),
  firebase: z.object({ sign_in_provider: z.string() }),
});

const g = globalThis as unknown as { __alignFirebaseKeys?: { url: string; until: number; keys: Map<string, KeyObject> } };

/** Google's current signing keys, kept for as long as the answer's Cache-Control says. */
async function signingKeys(s: FirebaseSettings): Promise<Map<string, KeyObject>> {
  const held = g.__alignFirebaseKeys;
  if (held && held.url === s.keysUrl && held.until > Date.now()) return held.keys;
  const res = await fetch(s.keysUrl, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  if (!res.ok) throw new Error(`signing keys answered ${res.status}`);
  const certs = z.record(z.string(), z.string()).parse(await res.json());
  const keys = new Map(Object.entries(certs).map(([kid, pem]) => [kid, new X509Certificate(pem).publicKey]));
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 300);
  g.__alignFirebaseKeys = { url: s.keysUrl, until: Date.now() + maxAge * 1000, keys };
  return keys;
}

const part = (v: string): unknown => {
  try {
    return JSON.parse(Buffer.from(v, "base64url").toString("utf8"));
  } catch {
    throw new FirebaseTokenError("not a token");
  }
};

/** Check a Firebase ID token by Firebase's published rules, and that this person may use this server: signed by Google
 *  for this project, not expired, a Google sign-in, a verified email, and that email on ALIGN_FIREBASE_EMAILS. */
export async function verifyIdToken(s: FirebaseSettings, token: string, nowS = Date.now() / 1000): Promise<FirebaseIdentity> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new FirebaseTokenError("not a token");
  const head = Header.safeParse(part(parts[0]));
  if (!head.success) throw new FirebaseTokenError("unexpected header");
  const key = (await signingKeys(s)).get(head.data.kid);
  if (!key) throw new FirebaseTokenError("unknown signing key");
  if (!verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) throw new FirebaseTokenError("bad signature");
  const body = Claims.safeParse(part(parts[1]));
  if (!body.success) throw new FirebaseTokenError("unexpected claims");
  const c = body.data;
  if (c.aud !== s.projectId || c.iss !== `https://securetoken.google.com/${s.projectId}`) throw new FirebaseTokenError("another project's token");
  if (c.exp <= nowS) throw new FirebaseTokenError("expired");
  if (c.iat > nowS + SKEW_S || c.auth_time > nowS + SKEW_S) throw new FirebaseTokenError("issued in the future");
  if (c.firebase.sign_in_provider !== "google.com") throw new FirebaseTokenError("not a Google sign-in");
  const email = c.email.trim().toLowerCase();
  if (!s.emails.has(email)) throw new EmailNotListed(email);
  return { uid: c.sub, email, name: c.name ?? "", authTime: c.auth_time };
}

const Refreshed = z.object({ id_token: z.string(), refresh_token: z.string(), user_id: z.string(), expires_in: z.coerce.number() });

/** Google no longer accepts the stored sign-in: the person has to sign in with Google again. */
export class FirebaseSignInEnded extends Error {}

/** A new ID token for `uid` from their refresh token. */
export async function refreshIdToken(s: FirebaseSettings, uid: string, refreshToken: string) {
  const res = await fetch(`${s.tokenUrl}?key=${encodeURIComponent(s.apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
  });
  if (res.status === 400 || res.status === 403) throw new FirebaseSignInEnded("refresh refused");
  if (!res.ok) throw new Error(`token service answered ${res.status}`);
  const r = Refreshed.parse(await res.json());
  const who = await verifyIdToken(s, r.id_token);
  if (who.uid !== uid || r.user_id !== uid) throw new FirebaseSignInEnded("the token belongs to another account");
  return { idToken: r.id_token, refreshToken: r.refresh_token, email: who.email, expiresAt: Date.now() + r.expires_in * 1000 };
}

const Body = z.object({ idToken: z.string().min(20).max(8192), refreshToken: z.string().min(10).max(4096) });
/** Names the email only to the person Google just signed in with it. */
const refused = (email?: string) =>
  new APIError("FORBIDDEN", { code: "cannot_sign_in", message: `${email ?? "This Google account"} can't sign in here. Choose another Google account, or ask the person who runs this Align to add ${email ? "it" : "its email address"}.` });

async function identify(s: FirebaseSettings, idToken: string): Promise<FirebaseIdentity> {
  let who: FirebaseIdentity;
  try {
    who = await verifyIdToken(s, idToken);
  } catch (e) {
    if (e instanceof FirebaseTokenError) throw refused(e instanceof EmailNotListed ? e.email : undefined);
    console.error("Google sign-in check failed:", (e as Error)?.name ?? "unknown");
    throw new APIError("SERVICE_UNAVAILABLE", { code: "google_unavailable", message: "Google's sign-in service didn't answer. Try again in a minute." });
  }
  if (Date.now() / 1000 - who.authTime > FRESH_S) throw new APIError("FORBIDDEN", { code: "sign_in_expired", message: "That Google sign-in is too old. Continue with Google again." });
  return who;
}

/** Better Auth's part: two routes, and the table of workspaces a person chose to share (dropped with their account,
 *  like every ba_ table that has a userId). It is Better Auth's table, not a numbered migration, so it exists only
 *  where Firebase is on, and at any schema the server runs. */
export function firebasePlugin(): BetterAuthPlugin | null {
  const s = firebase();
  if (!s) return null;
  return {
    id: "align-firebase",
    schema: {
      firebaseShare: {
        modelName: "ba_firebase_share",
        fields: {
          userId: { type: "string", required: true, references: { model: "ba_user", field: "id", onDelete: "cascade" } },
          wsId: { type: "string", required: true },
          createdAt: { type: "date", required: true },
        },
      },
    },
    endpoints: {
      // Signs in the account this Google account is linked to, or makes one. An account that only has the same email is
      // never taken over: its owner signs in as before and links Google from /app/account.
      signInFirebase: createAuthEndpoint(FIREBASE_SIGN_IN, { method: "POST", body: Body }, async (ctx) => {
        const who = await identify(s, ctx.body.idToken);
        const db = ctx.context.internalAdapter;
        const refreshToken = await setTokenUtil(ctx.body.refreshToken, ctx.context);
        const linked = get<{ id: string; userId: string }>("SELECT id, userId FROM ba_account WHERE providerId = ? AND accountId = ?", FIREBASE_PROVIDER, who.uid);
        let user = linked ? await db.findUserById(linked.userId) : null;
        if (linked && user) await db.updateAccount(linked.id, { refreshToken });
        else if (await db.findUserByEmail(who.email)) {
          throw new APIError("CONFLICT", { code: "account_not_linked", message: "An Align account already uses this email. Sign in the way you did before, then link Google from Your account." });
        } else {
          user = (await db.createOAuthUser({ email: who.email, emailVerified: true, name: who.name }, { providerId: FIREBASE_PROVIDER, accountId: who.uid, refreshToken })).user;
        }
        if (!user) throw refused();
        const session = await db.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ ok: true });
      }),
      // Links the Google account to the signed-in person (a recent sign-in, lib/v2/auth.ts RECENT_PATHS). The emails may
      // differ: the person is signed in and chose this. Again for the same account, it renews a sign-in that ended.
      linkFirebase: createAuthEndpoint(FIREBASE_LINK, { method: "POST", body: Body }, async (ctx) => {
        const session = await getSessionFromCtx(ctx);
        if (!session) throw new APIError("UNAUTHORIZED", { code: "unauthorized", message: "Sign in first" });
        const userId = session.user.id;
        const who = await identify(s, ctx.body.idToken);
        const db = ctx.context.internalAdapter;
        const refreshToken = await setTokenUtil(ctx.body.refreshToken, ctx.context);
        const taken = get<{ id: string; userId: string }>("SELECT id, userId FROM ba_account WHERE providerId = ? AND accountId = ?", FIREBASE_PROVIDER, who.uid);
        if (taken && taken.userId !== userId) throw new APIError("CONFLICT", { code: "already_linked", message: "That Google account is already linked to another Align account, so nothing was linked." });
        const mine = get<{ id: string }>("SELECT id FROM ba_account WHERE providerId = ? AND userId = ?", FIREBASE_PROVIDER, userId);
        if (mine && !taken) throw new APIError("CONFLICT", { code: "already_linked", message: "This Align account is already linked to a different Google account. Continue with that one." });
        if (taken) await db.updateAccount(taken.id, { refreshToken });
        else {
          await db.linkAccount({ userId, providerId: FIREBASE_PROVIDER, accountId: who.uid, refreshToken });
          await tx(() => audit(null, userId, "account.google_linked", userId, nowIso()));
        }
        return ctx.json({ ok: true });
      }),
    },
  } satisfies BetterAuthPlugin;
}

type AuthContext = Parameters<typeof decryptOAuthToken>[1];

/** The person's linked Google account, with its refresh token readable. Null when they have not linked one. */
export async function firebaseAccount(userId: string, ctx: AuthContext): Promise<{ id: string; uid: string; refreshToken: string | null } | null> {
  const a = get<{ id: string; accountId: string; refreshToken: string | null }>("SELECT id, accountId, refreshToken FROM ba_account WHERE providerId = ? AND userId = ?", FIREBASE_PROVIDER, userId);
  if (!a) return null;
  return { id: a.id, uid: a.accountId, refreshToken: a.refreshToken ? await decryptOAuthToken(a.refreshToken, ctx) : null };
}
