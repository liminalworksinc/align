// Single-use signed grants for the live v3 path. A grant lets one exact byte string go to one audience, once, before
// it expires, and only while the policy revision it was issued under is still current.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { policyRev, v3Tx } from "./store.ts";
import type { V3Db } from "./store.ts";
import type { Grant, GrantCheck, GrantClaim, GrantKind } from "./types.ts";

export interface IssuerKeys { readonly privateKey: KeyObject; readonly publicKey: KeyObject }

export const MAX_GRANT_TTL_MS = 300_000;
const statementTag = "align-v3-grant-2";
const kinds: readonly GrantKind[] = ["dispatch", "return", "relay"];
const maxAudienceChars = 300;
const maxStatementChars = 4_096;
const grantIdText = /^g_[a-f0-9]{32}$/;
const signatureText = /^[A-Za-z0-9_-]{86}$/;

// ---- Helpers shared by the grant, conversation, spend and receipt modules --------------------------------------

export const isV3Id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
export const isSha256 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const safeInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * v3Tx that also works when this handle is already inside a transaction: the work then runs in a savepoint of the
 * caller's transaction. Either way the work applies in full or not at all, and any failure returns `denied`.
 */
export function v3Atomic<T>(db: V3Db, work: () => T, denied: T): T {
  let nested: boolean;
  try { nested = db.isTransaction; } catch { return denied; }
  if (!nested) return v3Tx(db, work, denied);
  try { db.exec("SAVEPOINT v3_atomic"); } catch { return denied; }
  try {
    const value = work();
    db.exec("RELEASE v3_atomic");
    return value;
  } catch {
    try { db.exec("ROLLBACK TO v3_atomic; RELEASE v3_atomic"); } catch { /* The outer transaction cannot commit this work. */ }
    return denied;
  }
}

// ---- Issuer key ------------------------------------------------------------------------------------------------

function isEd25519(key: unknown, type: "private" | "public"): key is KeyObject {
  return typeof key === "object" && key !== null && (key as KeyObject).type === type &&
    (key as KeyObject).asymmetricKeyType === "ed25519";
}

function readIssuerKey(file: string): IssuerKeys | null {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // A key that another user could read or replace signs nothing.
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Error("The v3 issuer key must be a regular file owned by this user with mode 0600");
  }
  const privateKey = createPrivateKey(fs.readFileSync(file, "utf8"));
  if (!isEd25519(privateKey, "private")) throw new Error("The v3 issuer key must be an Ed25519 private key");
  return Object.freeze({ privateKey, publicKey: createPublicKey(privateKey) });
}

/** Ed25519 key in <home>/issuer.key (PKCS#8 PEM, mode 0600). Created on first use with an exclusive write. */
export function loadOrCreateIssuerKey(home: string): IssuerKeys {
  const file = path.join(home, "issuer.key");
  const existing = readIssuerKey(file);
  if (existing) return existing;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  // Written under a private name, then linked into place. The link never replaces a key another process created
  // first, and a crash cannot leave a partial key under the real name.
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, pem);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.linkSync(temp, file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally { fs.rmSync(temp, { force: true }); }
  const loaded = readIssuerKey(file);
  if (!loaded) throw new Error("The v3 issuer key could not be created");
  return loaded;
}

// ---- Claims and statements -------------------------------------------------------------------------------------

/** A plain validated copy, so later reads cannot observe a different value than the one checked. */
function readClaim(claim: GrantClaim): GrantClaim | null {
  try {
    if (typeof claim !== "object" || claim === null) return null;
    const { kind, audience, ruleId, conversationId, turn, step, policyRev: rev, exact } = claim;
    if (typeof exact !== "object" || exact === null) return null;
    const { sha256, byteLength } = exact;
    const account = claim.account ?? "", model = claim.model ?? "";
    if (!kinds.includes(kind) || typeof audience !== "string" || audience.length < 1 || audience.length > maxAudienceChars ||
        !isV3Id(ruleId) || !isV3Id(conversationId) || !safeInt(turn) || !safeInt(step) || !safeInt(rev) ||
        !isSha256(sha256) || !safeInt(byteLength, 1) ||
        typeof account !== "string" || account.length > maxAudienceChars || typeof model !== "string" || model.length > maxAudienceChars) return null;
    // A grant to send to the provider names the account label and the model. No other grant names either.
    const named = account.length > 0 && model.length > 0, bare = account.length === 0 && model.length === 0;
    if (!(kind === "dispatch" ? named : bare)) return null;
    return { kind, audience, ruleId, conversationId, turn, step, policyRev: rev, exact: { sha256, byteLength }, account, model };
  } catch { return null; }
}

/** Fixed positional order. The verifier compares the whole statement, never a subset of its fields. */
function statement(claim: GrantClaim, id: string, issuedAt: number, expiresAt: number): string {
  return JSON.stringify([statementTag, claim.kind, id, issuedAt, expiresAt, claim.audience, claim.ruleId, claim.conversationId,
    claim.turn, claim.step, claim.policyRev, claim.exact.sha256, claim.exact.byteLength, claim.account ?? "", claim.model ?? ""]);
}

// ---- Issue and consume -----------------------------------------------------------------------------------------

/** Sign and persist one grant in state 'issued'. Returns null on any failure. */
export function issueGrant(db: V3Db, keys: IssuerKeys, claim: GrantClaim, ttlMs: number, now: number): Grant | null {
  try {
    const c = readClaim(claim);
    if (!c || !safeInt(ttlMs, 1, MAX_GRANT_TTL_MS) || !safeInt(now, 0, Number.MAX_SAFE_INTEGER - MAX_GRANT_TTL_MS) ||
        typeof keys !== "object" || keys === null || !isEd25519(keys.privateKey, "private") ||
        !isEd25519(keys.publicKey, "public")) return null;
    const id = `g_${randomBytes(16).toString("hex")}`;
    const expiresAt = now + ttlMs;
    const text = statement(c, id, now, expiresAt);
    const signed = sign(null, Buffer.from(text, "utf8"), keys.privateKey);
    // A pair whose halves do not match would issue grants that can never be consumed.
    if (text.length > maxStatementChars || !verify(null, Buffer.from(text, "utf8"), keys.publicKey, signed)) return null;
    const signature = signed.toString("base64url");
    return v3Atomic<Grant | null>(db, () => {
      if (policyRev(db) !== c.policyRev) return null;
      db.prepare(`INSERT INTO v3_grants(id, kind, sha256, byte_length, statement, signature, rule_id, conversation_id,
        issued_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued')`)
        .run(id, c.kind, c.exact.sha256, c.exact.byteLength, text, signature, c.ruleId, c.conversationId, now, expiresAt);
      return Object.freeze({ id, statement: text, signature, expiresAt });
    }, null);
  } catch { return null; }
}

interface GrantRow {
  id: string; kind: string; sha256: string; byte_length: number; statement: string; signature: string; rule_id: string;
  conversation_id: string; issued_at: number; expires_at: number; state: string;
}

/**
 * The single check at the moment of send. In one immediate transaction: the row exists and is 'issued', the
 * signature verifies, the stored statement equals the statement re-derived from `expected` and the row's id and
 * times, `now` is before expiry, the current policy revision equals the claim's, and the SHA-256 and length of
 * `actualBytes` equal the claim's. On success the row becomes 'consumed'. On a byte mismatch the row becomes 'voided'.
 */
export function consumeGrant(db: V3Db, publicKey: KeyObject, grant: Grant, expected: GrantClaim, actualBytes: Buffer,
  now: number): GrantCheck {
  try {
    const c = readClaim(expected);
    if (!c || !isEd25519(publicKey, "public") || !safeInt(now) || !Buffer.isBuffer(actualBytes) ||
        typeof grant !== "object" || grant === null) return "invalid";
    const { id, statement: presented, signature, expiresAt } = grant;
    if (typeof id !== "string" || !grantIdText.test(id) || typeof presented !== "string" || presented.length > maxStatementChars ||
        typeof signature !== "string" || !signatureText.test(signature) || !safeInt(expiresAt)) return "invalid";
    return v3Atomic<GrantCheck>(db, () => {
      const row = db.prepare(`SELECT id, kind, sha256, byte_length, statement, signature, rule_id, conversation_id,
        issued_at, expires_at, state FROM v3_grants WHERE id = ?`).get(id) as GrantRow | undefined;
      if (!row) return "invalid";
      // The presented grant, the stored row and the expected claim must agree on the whole statement.
      if (row.statement !== presented || row.signature !== signature || row.expires_at !== expiresAt ||
          !safeInt(row.issued_at) || !safeInt(row.expires_at, row.issued_at + 1, row.issued_at + MAX_GRANT_TTL_MS) ||
          presented !== statement(c, row.id, row.issued_at, row.expires_at) || row.kind !== c.kind ||
          row.sha256 !== c.exact.sha256 || row.byte_length !== c.exact.byteLength || row.rule_id !== c.ruleId ||
          row.conversation_id !== c.conversationId ||
          !verify(null, Buffer.from(presented, "utf8"), publicKey, Buffer.from(signature, "base64url"))) return "invalid";
      if (row.state === "consumed") return "used";
      if (row.state !== "issued" || now < row.issued_at) return "invalid";
      if (now >= row.expires_at) return "expired";
      if (policyRev(db) !== c.policyRev) return "invalid";
      if (actualBytes.length !== c.exact.byteLength || sha256Hex(actualBytes) !== c.exact.sha256) {
        db.prepare("UPDATE v3_grants SET state = 'voided' WHERE id = ? AND state = 'issued'").run(id);
        return "mismatch";
      }
      const done = db.prepare("UPDATE v3_grants SET state = 'consumed', consumed_at = ? WHERE id = ? AND state = 'issued'")
        .run(now, id);
      if (Number(done.changes) !== 1) throw new Error("grant was not consumed");
      return "ok";
    }, "invalid");
  } catch { return "invalid"; }
}

// ---- Voiding ---------------------------------------------------------------------------------------------------

function voidWhere(db: V3Db, clause: string, args: string[]): number {
  return v3Atomic(db, () =>
    Number(db.prepare(`UPDATE v3_grants SET state = 'voided' WHERE state = 'issued'${clause}`).run(...args).changes), -1);
}

/** Void every outstanding grant issued under this rule. Returns how many, or -1 when the database refused the write. */
export function voidGrantsForRule(db: V3Db, ruleId: string): number {
  return typeof ruleId === "string" ? voidWhere(db, " AND rule_id = ?", [ruleId]) : -1;
}

/** Void every outstanding grant of this conversation. Returns how many, or -1 when the database refused the write. */
export function voidGrantsForConversation(db: V3Db, conversationId: string): number {
  return typeof conversationId === "string" ? voidWhere(db, " AND conversation_id = ?", [conversationId]) : -1;
}

/** Void every outstanding grant, for example at daemon start. Returns how many, or -1 when the database refused the write. */
export function voidAllGrants(db: V3Db): number {
  return voidWhere(db, "", []);
}
