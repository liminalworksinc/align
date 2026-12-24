import { z } from "zod";
import { setTokenUtil } from "better-auth/oauth2";
import { getAuth } from "./auth";
import { firebase, type FirebaseSettings } from "./config";
import { all, audit, get, onWsChange, run, tx } from "./db";
import { V2Error, conflict, notFound } from "./errors";
import { FirebaseSignInEnded, firebaseAccount, refreshIdToken } from "./firebase";
import { visibleGoals, type GoalStatus, type Measure } from "./goals";
import { nowIso, rand32 } from "./ids";
import { memberPrincipal } from "./workspaces";

// The records two people share through their own Firebase project (docs/v2/FIREBASE.md). Each person has one Firestore
// document, people/<their Firebase id>, that only they can write and only the listed people can read (firestore.rules).
// It holds a copy of what they own in the workspaces they turned on: goals that are not private, and shared sessions'
// titles, states and times. This database stays the working store; the copy is replaced as a whole, so a goal that is
// deleted or made private leaves it at the next send. Nothing here reads a prompt, a reply, a file name or an excerpt.
//
// Sending: a committed write in a shared workspace marks its sharers, and a timer sends for each at most once a minute,
// only when the copy changed. A send that fails stays marked and is tried again.

const SEND_EVERY_MS = 60_000;
const READ_EVERY_MS = 30_000;
const TIMEOUT_MS = 10_000;
const SESSION_DAYS = 30;
const MAX_SESSIONS = 100;
const MAX_GOALS = 500;
const MAX_PEOPLE = 50;
/** Firestore refuses a document over 1 MiB, so the copy stays under this many bytes (firestore.rules has the same limit). */
export const MAX_COPY_BYTES = 900_000;

const text = (max: number) => z.string().max(max);
const Copy = z.object({
  workspaces: z
    .array(
      z.object({
        id: text(200),
        name: text(400),
        goals: z
          .array(
            z.object({
              id: text(200),
              title: text(2000),
              status: z.enum(["active", "achieved", "dropped"]),
              level: z.enum(["company", "team"]),
              version: z.number().int(),
              target_share: z.number().nullable(),
              measures: z.array(z.object({ text: text(4000), target: text(4000).nullable() })).max(100),
              updated_at: text(40),
            }),
          )
          .max(MAX_GOALS),
        sessions: z
          .array(
            z.object({
              title: text(2000).nullable(),
              agent: text(40),
              repo: text(400).nullable(),
              goal: text(2000).nullable(),
              state: z.enum(["shared", "suspended", "stopped"]),
              started_at: text(40),
              updated_at: text(40),
            }),
          )
          .max(MAX_SESSIONS),
      }),
    )
    .max(200),
});
export type SharedCopy = z.infer<typeof Copy>;

export interface SharedPerson {
  email: string;
  name: string;
  updated_at: string;
  me: boolean;
  /** Null when the copy could not be read, for example because a newer Align wrote it. */
  copy: SharedCopy | null;
}

interface Runtime {
  dirty: Set<string>;
  sent: Map<string, string>;
  sentAt: Map<string, string>;
  problem: Map<string, string>;
  tokens: Map<string, { idToken: string; expiresAt: number }>;
  read: { by: string; at: number; people: SharedPerson[] } | null;
  chain: Map<string, Promise<void>>;
  timer: ReturnType<typeof setInterval> | null;
}
const g = globalThis as unknown as { __alignFirebaseShare?: Runtime };
const state = (): Runtime =>
  (g.__alignFirebaseShare ??= { dirty: new Set(), sent: new Map(), sentAt: new Map(), problem: new Map(), tokens: new Map(), read: null, chain: new Map(), timer: null });

const settings = (): FirebaseSettings => {
  const s = firebase();
  if (!s) throw notFound();
  return s;
};

const chosen = (userId: string) => new Set(all<{ wsId: string }>("SELECT wsId FROM ba_firebase_share WHERE userId = ?", userId).map((r) => r.wsId));

const isLinked = (userId: string) => !!get("SELECT 1 AS x FROM ba_account WHERE providerId = 'firebase' AND userId = ?", userId);

/** What this person's copy holds now: their own records, in the workspaces they turned on and are still in. */
export function buildCopy(userId: string, now = Date.now()): SharedCopy {
  const since = new Date(now - SESSION_DAYS * 86_400_000).toISOString();
  const on = chosen(userId);
  const rows = all<{ id: string; name: string }>("SELECT w.id, w.name FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? WHERE w.deleted_at IS NULL ORDER BY w.name, w.id", userId).filter((w) => on.has(w.id));
  return {
    workspaces: rows.map((w) => {
      const open = visibleGoals(memberPrincipal(w.id, userId)).filter((goal) => goal.visibility !== "private");
      const titles = new Map(open.map((goal) => [goal.id, goal.title]));
      return {
        id: w.id,
        name: w.name,
        goals: open
          .filter((goal) => goal.owner_id === userId)
          .slice(-MAX_GOALS)
          .map((goal) => ({
            id: goal.id,
            title: goal.title,
            status: goal.status as GoalStatus,
            level: goal.level ?? "team",
            version: goal.version,
            target_share: goal.target_share ?? null,
            measures: (JSON.parse(goal.measures_json) as Measure[]).map((m) => ({ text: m.text, target: m.target ?? null })),
            updated_at: goal.updated_at,
          })),
        sessions: all<{ title: string | null; harness: string; repo_alias: string | null; governing_goal_id: string | null; state: "shared" | "suspended" | "stopped"; started_at: string; updated_at: string }>(
          `SELECT title, harness, repo_alias, governing_goal_id, state, started_at, updated_at FROM v2_sessions
           WHERE ws_id = ? AND user_id = ? AND updated_at >= ? ORDER BY updated_at DESC, session_key LIMIT ${MAX_SESSIONS}`,
          w.id,
          userId,
          since,
        ).map((x) => ({
          title: x.title,
          agent: x.harness,
          repo: x.repo_alias,
          // A private goal's title is left out even on the person's own session.
          goal: x.governing_goal_id ? (titles.get(x.governing_goal_id) ?? null) : null,
          state: x.state,
          started_at: x.started_at,
          updated_at: x.updated_at,
        })),
      };
    }),
  };
}

const SIGN_IN_AGAIN = "Google sign-in has ended. Continue with Google again to keep sharing.";

/** An ID token for this person, renewed five minutes before it runs out. A renewed refresh token is stored. */
async function tokenFor(s: FirebaseSettings, userId: string): Promise<{ uid: string; idToken: string }> {
  const ctx = await getAuth().$context;
  const account = await firebaseAccount(userId, ctx);
  if (!account) throw conflict("google_not_linked", "Link Google from Your account first.");
  const held = state().tokens.get(account.uid);
  if (held && held.expiresAt - Date.now() > 5 * 60_000) return { uid: account.uid, idToken: held.idToken };
  if (!account.refreshToken) throw new FirebaseSignInEnded("no refresh token");
  const r = await refreshIdToken(s, account.uid, account.refreshToken);
  if (r.refreshToken !== account.refreshToken) await ctx.internalAdapter.updateAccount(account.id, { refreshToken: await setTokenUtil(r.refreshToken, ctx) });
  state().tokens.set(account.uid, { idToken: r.idToken, expiresAt: r.expiresAt });
  return { uid: account.uid, idToken: r.idToken };
}

async function firestore(s: FirebaseSettings, idToken: string, path: string, init: { method: string; body?: unknown }) {
  const res = await fetch(`${s.documentsUrl}/${path}`, {
    method: init.method,
    headers: { authorization: `Bearer ${idToken}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
  });
  if (res.status === 401) state().tokens.clear();
  if (!res.ok) throw new Error(`Firestore answered ${res.status}`);
  return res.json() as Promise<unknown>;
}

/** Send this person's copy if it changed, or delete it when nothing is shared. */
async function sendNow(s: FirebaseSettings, userId: string) {
  const rt = state();
  const person = get<{ name: string }>("SELECT name FROM ba_user WHERE id = ?", userId);
  if (!person) return;
  const copy = buildCopy(userId);
  let snapshot = JSON.stringify(copy);
  // Too large to store: the oldest sessions go first, then the send is refused.
  while (Buffer.byteLength(snapshot) > MAX_COPY_BYTES && copy.workspaces.some((w) => w.sessions.length)) {
    for (const w of copy.workspaces) w.sessions.length = Math.floor(w.sessions.length / 2);
    snapshot = JSON.stringify(copy);
  }
  if (Buffer.byteLength(snapshot) > MAX_COPY_BYTES) throw new V2Error(413, "copy_too_large", "There is too much to share. Turn off a workspace.");
  const empty = !copy.workspaces.length;
  const mark = empty ? "" : `${person.name}\n${snapshot}`;
  if (rt.sent.get(userId) === mark) return;
  const { uid, idToken } = await tokenFor(s, userId);
  if (empty) await firestore(s, idToken, `people/${encodeURIComponent(uid)}`, { method: "DELETE" });
  else {
    // The rules require the email in the document to be the one Google signed in, so it is read from the token.
    const email = (JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8")) as { email: string }).email;
    await firestore(s, idToken, `people/${encodeURIComponent(uid)}`, {
      method: "PATCH",
      body: { fields: { v: { integerValue: "1" }, email: { stringValue: email }, name: { stringValue: person.name }, snapshot: { stringValue: snapshot } } },
    });
  }
  rt.sent.set(userId, mark);
  rt.sentAt.set(userId, nowIso());
  rt.read = null;
}

/** One send at a time for each person. A failure is kept for the page and the person stays marked for another try. */
export function send(userId: string): Promise<void> {
  const rt = state();
  const next = (rt.chain.get(userId) ?? Promise.resolve()).then(async () => {
    const s = firebase();
    if (!s) return;
    rt.dirty.delete(userId);
    try {
      await sendNow(s, userId);
      rt.problem.delete(userId);
    } catch (e) {
      const ended = e instanceof FirebaseSignInEnded;
      rt.problem.set(userId, ended ? SIGN_IN_AGAIN : e instanceof V2Error ? e.message : "The last send didn't work. Align will try again in a minute.");
      // An ended sign-in can't fix itself: the next change or the next Google sign-in tries again.
      if (!ended && !(e instanceof V2Error)) rt.dirty.add(userId);
      if (!(e instanceof V2Error)) console.error("Sharing through Firebase failed:", ended ? "sign-in ended" : ((e as Error)?.message ?? "unknown").slice(0, 80));
    }
  });
  rt.chain.set(userId, next);
  return next;
}

/** Called once at startup: listen for changes, and send (or delete) what changed while the server was off. */
export function startFirebaseShare() {
  const rt = state();
  if (!firebase() || rt.timer) return;
  for (const r of all<{ userId: string }>("SELECT userId FROM ba_account WHERE providerId = 'firebase'")) rt.dirty.add(r.userId);
  onWsChange((ws) => {
    for (const r of all<{ userId: string }>("SELECT userId FROM ba_firebase_share WHERE wsId = ?", ws)) rt.dirty.add(r.userId);
  });
  const sweep = () => {
    for (const userId of [...rt.dirty]) void send(userId);
  };
  rt.timer = setInterval(sweep, SEND_EVERY_MS);
  rt.timer.unref?.();
  sweep();
}

/** Turn sharing of one workspace on or off, and send at once so the page can say what happened. */
export async function setShared(userId: string, wsId: string, on: boolean) {
  settings();
  if (memberPrincipal(wsId, userId).wsRole === null) throw notFound();
  if (on && !isLinked(userId)) throw conflict("google_not_linked", "Link Google from Your account first.");
  await tx(() => {
    const had = chosen(userId).has(wsId);
    if (had === on) return;
    const at = nowIso();
    if (on) run("INSERT INTO ba_firebase_share (id, userId, wsId, createdAt) VALUES (?, ?, ?, ?)", rand32(20), userId, wsId, at);
    else run("DELETE FROM ba_firebase_share WHERE userId = ? AND wsId = ?", userId, wsId);
    audit(wsId, userId, on ? "firebase_share.on" : "firebase_share.off", null, at);
  });
  await send(userId);
}

const Listed = z.object({
  documents: z
    .array(z.object({ name: z.string(), updateTime: z.string(), fields: z.object({ email: z.object({ stringValue: text(320) }), name: z.object({ stringValue: text(400) }), snapshot: z.object({ stringValue: z.string() }) }) }))
    .optional(),
});

function readCopy(snapshot: string): SharedCopy | null {
  try {
    return Copy.parse(JSON.parse(snapshot));
  } catch {
    return null;
  }
}

/** Everyone's copies, the caller's own first. Kept for half a minute, for the same person only. */
async function people(s: FirebaseSettings, userId: string): Promise<SharedPerson[]> {
  const rt = state();
  if (rt.read && rt.read.by === userId && Date.now() - rt.read.at < READ_EVERY_MS) return rt.read.people;
  const { uid, idToken } = await tokenFor(s, userId);
  const { documents = [] } = Listed.parse(await firestore(s, idToken, `people?pageSize=${MAX_PEOPLE}`, { method: "GET" }));
  const out = documents
    .map((d) => ({ email: d.fields.email.stringValue, name: d.fields.name.stringValue, updated_at: d.updateTime, me: d.name.endsWith(`/people/${uid}`), copy: readCopy(d.fields.snapshot.stringValue) }))
    .sort((a, b) => Number(b.me) - Number(a.me) || (a.email < b.email ? -1 : 1));
  rt.read = { by: userId, at: Date.now(), people: out };
  return out;
}

/** What the page shows: whether Google is linked, which workspaces are on, the last send, and everyone's copies. */
export async function shareView(userId: string) {
  const s = settings();
  const linked = isLinked(userId);
  const on = chosen(userId);
  const workspaces = all<{ id: string; name: string }>("SELECT w.id, w.name FROM v2_workspaces w JOIN v2_members m ON m.ws_id = w.id AND m.user_id = ? WHERE w.deleted_at IS NULL ORDER BY w.name, w.id", userId).map((w) => ({ ...w, shared: on.has(w.id) }));
  const base = { linked, allowed: [...s.emails].sort(), workspaces };
  if (!linked) return { ...base, sent_at: null, problem: null, people: [] as SharedPerson[] };
  let list: SharedPerson[] = [];
  let unread: string | null = null;
  try {
    list = await people(s, userId);
    // Google answers again after a send that failed (a new sign-in, say): send now, then show the result.
    if (state().problem.has(userId)) {
      await send(userId);
      list = await people(s, userId);
    }
  } catch (e) {
    unread = e instanceof FirebaseSignInEnded ? SIGN_IN_AGAIN : "The shared records could not be read. Try again in a minute.";
    if (!(e instanceof FirebaseSignInEnded)) console.error("Reading from Firebase failed:", ((e as Error)?.message ?? "unknown").slice(0, 80));
  }
  return { ...base, sent_at: state().sentAt.get(userId) ?? null, problem: state().problem.get(userId) ?? unread, people: list };
}

/** Before an account is deleted: remove its copy. A failure stops the deletion, so no copy is left behind unseen. */
export async function withdrawCopy(userId: string) {
  const s = firebase();
  if (!s || !isLinked(userId)) return;
  try {
    const { uid, idToken } = await tokenFor(s, userId);
    await firestore(s, idToken, `people/${encodeURIComponent(uid)}`, { method: "DELETE" });
  } catch {
    throw new V2Error(503, "shared_copy_not_deleted", "The copy of your goals and sessions in Firebase could not be deleted, so your account was not deleted either. Continue with Google again, then try once more.");
  }
  state().sent.delete(userId);
  state().read = null;
}
