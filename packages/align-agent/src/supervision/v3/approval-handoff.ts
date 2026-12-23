// An approval asked for where there is no terminal, answered in one. The background service of a Linux machine or an
// SSH session has no screen and no terminal to ask in, so it leaves the approval in a private folder and waits, and
// `align approve <id>` in the person's own terminal shows the same statement, asks for the confirmation code and the
// passphrase, and puts the signed answer beside it.
//
// The folder carries messages and gives no authority. The waiting side takes an answer only as it takes one from its
// own terminal: the signature must be the approval key's, over the challenge it issued itself, unexpired and unused
// (rules.ts). A file written by anything else approves nothing.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./grants.ts";
import { contentNonce } from "./statement.ts";
import { policyRev } from "./store.ts";
import type { V3Db } from "./store.ts";
import type { Challenge, EnrollOutcome, HelperOutcome, SignedDecision } from "./types.ts";

const REQUEST = /^(ap_[0-9a-f]{12})\.json$/;
const POLL_MS = 200;
/** The exact content of a request can be shown too, so the file may be as large as one request. */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_ANSWER_BYTES = 16 * 1024;
/** How long the terminal waits for the service to take the answer. The service looks several times a second. */
const PICKUP_MS = 5_000;

export const handoffFolder = (home: string): string => path.join(home, "confirm", "waiting");
/** The short id a person types. It names the file; what is approved is the whole challenge in it. */
export const handoffId = (challengeId: string): string => `ap_${challengeId.replace(/^ch_/, "").slice(0, 12)}`;

// ---- Private files ---------------------------------------------------------------------------------------------

function privateFolder(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Error("the approval folder is not a folder of this user");
  }
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** Write a whole file under a name that must be free. Nobody ever sees a part of it. */
function writeNew(file: string, value: unknown): void {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Read a file only when it is a regular file of this user that no other user can read. Null otherwise. */
function readPrivate(file: string, maxBytes: number): unknown {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > maxBytes) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    return JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

const remove = (file: string): boolean => {
  try { fs.unlinkSync(file); return true; } catch { return false; }
};

/** Nothing waits when the service starts: what an earlier run left behind is removed. Never throws. */
export function clearHandoffs(home: string): void {
  try { fs.rmSync(handoffFolder(home), { recursive: true, force: true }); } catch { /* each one also expires */ }
}

// ---- The waiting side ------------------------------------------------------------------------------------------

export interface HandoffNotice { readonly id: string; readonly expiresAt: number }
type Listener = (notice: HandoffNotice | null) => void;
const listeners = new AsyncLocalStorage<Listener>();

/** Run work whose caller can tell a person that an approval waits. `listener` hears when one starts, and null when it ends. */
export function tellHandoffs<T>(listener: Listener, work: () => T): T {
  return listeners.run(listener, work);
}

function answerFrom(value: unknown, challenge: Challenge): HelperOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const { v, challenge_id: id, outcome, decision } = value as Record<string, unknown>;
  if (v !== 1 || id !== challenge.id) return null;
  if (outcome === "cancelled") return { status: "cancelled" };
  const signed = decision as Partial<SignedDecision> | null | undefined;
  if (outcome !== "decided" || typeof signed?.payload !== "string" || typeof signed.signature !== "string") return null;
  return { status: "decided", decision: { payload: signed.payload, signature: signed.signature } };
}

/**
 * What the terminal helper calls when it has no terminal. Waits for the answer until the challenge expires. Null when
 * nobody would be told that an approval waits, so work in the background never waits for an answer that cannot come,
 * and for an approval key: one is created only in a terminal the person sits at.
 */
export function terminalHandoff(options: { readonly home: string; readonly now: () => number; readonly pollMs?: number }):
  (challenge: Challenge, mode: "enroll" | "decide") => Promise<EnrollOutcome | HelperOutcome | null> {
  return async (challenge, mode) => {
    const listener = listeners.getStore();
    if (mode !== "decide" || challenge.kind === "enroll" || !listener) return null;
    const id = handoffId(challenge.id);
    const dir = handoffFolder(options.home);
    const request = path.join(dir, `${id}.json`);
    const answer = path.join(dir, `${id}.answer`);
    const taken = path.join(dir, `.taken-${id}-${randomBytes(6).toString("hex")}`);
    try {
      privateFolder(dir);
      writeNew(request, { v: 1, challenge });
    } catch {
      return null;
    }
    try {
      listener({ id, expiresAt: challenge.expiresAt });
      while (options.now() < challenge.expiresAt) {
        // The rename gives the answer to one side only: this one, or the terminal taking it back.
        let mine = false;
        try { fs.renameSync(answer, taken); mine = true; } catch { /* not answered yet */ }
        if (mine) {
          const found = answerFrom(readPrivate(taken, MAX_ANSWER_BYTES), challenge);
          remove(taken);
          if (found) return found;
        }
        await new Promise(resolve => setTimeout(resolve, options.pollMs ?? POLL_MS));
      }
      return { status: "timeout" };
    } finally {
      for (const file of [request, answer, taken]) remove(file);
      listener(null);
    }
  };
}

// ---- The terminal side -----------------------------------------------------------------------------------------

/** The approval in a waiting file, when it is one this store issued and can still accept. Null for anything else. */
function openChallenge(db: V3Db, file: string, now: number): Challenge | null {
  const value = readPrivate(file, MAX_REQUEST_BYTES) as { v?: unknown; challenge?: Challenge } | null;
  const c = value?.challenge;
  if (value?.v !== 1 || typeof c !== "object" || c === null || typeof c.id !== "string" || typeof c.statement !== "string") return null;
  if (c.kind === "enroll" || typeof c.salt !== "string" || (c.detail !== undefined && typeof c.detail !== "string") || !Array.isArray(c.choices)) return null;
  const row = db.prepare("SELECT * FROM v3_challenges WHERE id = ?").get(c.id) as
    { kind: string; nonce: string; statement_sha256: string; policy_rev: number; issued_at: number; expires_at: number; consumed_at: number | null } | undefined;
  if (!row || row.consumed_at !== null || now >= row.expires_at || row.policy_rev !== policyRev(db)) return null;
  if (row.kind !== c.kind || row.nonce !== c.nonce || row.nonce !== contentNonce(c.salt, c.detail) || row.policy_rev !== c.policyRev || row.issued_at !== c.issuedAt || row.expires_at !== c.expiresAt ||
    row.statement_sha256 !== c.statementSha256 || sha256Hex(Buffer.from(c.statement, "utf8")) !== row.statement_sha256) return null;
  return c;
}

export interface WaitingApproval { readonly id: string; readonly challenge: Challenge }

/** The approvals waiting for an answer in a terminal, oldest first. */
export function waitingApprovals(db: V3Db, home: string, now: number): WaitingApproval[] {
  let names: string[];
  try { names = fs.readdirSync(handoffFolder(home)); } catch { return []; }
  const out: WaitingApproval[] = [];
  for (const name of names) {
    const id = REQUEST.exec(name)?.[1];
    const challenge = id ? openChallenge(db, path.join(handoffFolder(home), name), now) : null;
    if (id && challenge && handoffId(challenge.id) === id) out.push({ id, challenge });
  }
  return out.sort((a, b) => a.challenge.issuedAt - b.challenge.issuedAt || (a.id < b.id ? -1 : 1));
}

/**
 * Put the person's answer beside the approval and wait until the service has taken it. "gone": nothing was waiting any
 * more, and the answer was taken back, so it approves nothing later.
 */
export async function answerApproval(home: string, waiting: WaitingApproval, outcome: HelperOutcome, pickupMs = PICKUP_MS): Promise<"taken" | "gone"> {
  const file = path.join(handoffFolder(home), `${waiting.id}.answer`);
  const request = path.join(handoffFolder(home), `${waiting.id}.json`);
  const answer = outcome.status === "decided"
    ? { v: 1, challenge_id: waiting.challenge.id, outcome: "decided", decision: outcome.decision }
    : { v: 1, challenge_id: waiting.challenge.id, outcome: "cancelled" };
  if (!fs.existsSync(request)) return "gone";
  try { writeNew(file, answer); } catch { return "gone"; }
  for (const until = Date.now() + pickupMs; Date.now() < until;) {
    if (!fs.existsSync(file)) return "taken";
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return remove(file) ? "gone" : "taken";
}
