// Remote approval tokens and remote proofs (PLAN PR 5 task 9, B10 rule 5, spec 5.8). This module is the only writer of
// the `remote_tokens` table (D13, B3).
//
// A token is the value of the buttons on one card align-d posted. Its form is
//
//   v1.<nonce, 16 bytes base64url>.<expiry, epoch ms in base 36>.<mac, base64url>
//
// where mac = HMAC-SHA256(key, "align-remote-v1\n" + action_kind + "\n" + action_id + "\n" + payload_sha256 + "\n" +
// expiry + "\n" + nonce). The key is made when align-d starts and lives only in its memory, so a token (and a proof,
// below) is good only inside the align-d process that made it: after a restart nothing made before verifies, and the
// person decides again. The table stores sha256(token), never the token.
//
// A token is spent in one transaction (consumeToken): its MAC is checked in constant time, then its expiry
// (REMOTE_TOKEN_TTL_MS, 5 minutes), that it was not used, that the button press came from the message align-d itself
// posted the card as (bindMessage), and that the pressed button is one the card offered. Only then one UPDATE with
// `consumed_at IS NULL` marks it used, so two presses at the same moment cannot both pass.
//
// A remote proof is what an approval from a phone is stored with (human_confirmations, method remote_token): a payload
// naming exactly what was approved, who pressed, on which message and with which token, signed with the same key.
// remoteVerifier accepts it only for an approved send (action_approve) or a Mission Pass (mission_pass): nothing else
// can be loosened from a phone.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { stmt, tx, type Db } from "../db/open.ts";
import type { ProofVerifier } from "../engine/confirm.ts";
import { REMOTE_TOKEN_TTL_MS } from "../engine/mc-thresholds.ts";
import type { CardSpec } from "../engine/notify.ts";
import { canonicalJson } from "../v3/canonical.ts";
import type { RemoteButton, RemoteDecisionEvent, RemoteKind } from "./transport.ts";

/** The per-boot key. `id` names it in a proof and in the verifier's device id; `secret` never leaves the process. */
export interface TokenKey {
  readonly id: string;
  readonly secret: Buffer;
}

export interface RemoteTokenRow {
  token_hash: string;
  transport: RemoteKind;
  action_kind: CardSpec["action_kind"];
  action_id: string;
  payload_sha256: string;
  allowed: RemoteButton[];
  /** The message the card was posted as; null until bindMessage. */
  message_ref: string | null;
  expires_at: number;
  created_at: number;
  consumed_at: number | null;
  consumed_by: string | null;
  decision: string | null;
}

export type ConsumeWhy = "malformed" | "unknown" | "bad_mac" | "expired" | "used" | "wrong_message" | "decision_not_allowed";
/** On a refusal `row` is the stored token when the presented token is the one align-d stored, else null. */
export type ConsumeResult = { ok: true; row: RemoteTokenRow } | { ok: false; why: ConsumeWhy; row: RemoteTokenRow | null };

/** The shape of a token. The nonce is 22 characters (16 bytes), the MAC 43 (32 bytes). */
export const TOKEN_SHAPE = /^v1\.([A-Za-z0-9_-]{22})\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{43})$/;
/** The `decision` a token carries when it was taken out of use without deciding anything (an expired card was replaced). */
export const RETIRED_DECISION = "retired";

const TOKEN_DOMAIN = "align-remote-v1";
const PROOF_DOMAIN = "align-remote-proof-v1";
const SHA256 = /^[0-9a-f]{64}$/;
const TRANSPORTS: ReadonlySet<string> = new Set<RemoteKind>(["slack", "teams", "telegram"]);
const ACTION_KINDS: ReadonlySet<string> = new Set<CardSpec["action_kind"]>(["external_action", "failover", "watch", "relax", "test"]);
const BUTTONS: ReadonlySet<string> = new Set<RemoteButton>(["approve", "deny", "failover", "pause"]);
/** The only changes a remote proof can stand for (B10 rule 5). */
const REMOTE_RELAX_KINDS: ReadonlySet<string> = new Set(["action_approve", "mission_pass"]);
const ACTION_ID_MAX = 200;
const REF_MAX = 200;
const COLS = "token_hash, transport, action_kind, action_id, payload_sha256, allowed_json, message_ref, expires_at, created_at, consumed_at, consumed_by, decision";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** sha256 (hex) of a token: what the table and external_actions.approval_token_hash hold. */
export function tokenHash(token: string): string {
  return sha256(token);
}

/** A new key from `randomBytes` (node:crypto randomBytes in align-d). Throws when it does not give the bytes asked for. */
export function newTokenKey(randomBytes: (n: number) => Buffer): TokenKey {
  const secret = Buffer.from(randomBytes(32));
  const id = Buffer.from(randomBytes(8));
  if (secret.length !== 32 || id.length !== 8) throw new Error("A remote token key needs 32 random bytes.");
  return Object.freeze({ id: `rk_${id.toString("hex")}`, secret });
}

function mac(key: TokenKey, action_kind: string, action_id: string, payload_sha256: string, exp: number, nonce: string): Buffer {
  return createHmac("sha256", key.secret).update(`${TOKEN_DOMAIN}\n${action_kind}\n${action_id}\n${payload_sha256}\n${exp}\n${nonce}`).digest();
}

/** A plain id: no line break (the MAC joins its fields with them), no control character, not empty, not too long. */
function plainId(v: unknown, max: number): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

type Raw = Record<string, unknown>;

function toRow(r: Raw): RemoteTokenRow {
  let allowed: RemoteButton[] = [];
  try {
    const v: unknown = JSON.parse(String(r.allowed_json));
    if (Array.isArray(v)) allowed = v.filter((b): b is RemoteButton => typeof b === "string" && BUTTONS.has(b));
  } catch {
    allowed = [];
  }
  const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    token_hash: String(r.token_hash),
    transport: String(r.transport) as RemoteKind,
    action_kind: String(r.action_kind) as CardSpec["action_kind"],
    action_id: String(r.action_id),
    payload_sha256: String(r.payload_sha256),
    allowed,
    message_ref: strOrNull(r.message_ref),
    expires_at: Number(r.expires_at),
    created_at: Number(r.created_at),
    consumed_at: numOrNull(r.consumed_at),
    consumed_by: strOrNull(r.consumed_by),
    decision: strOrNull(r.decision),
  };
}

/** The stored row of a token hash, or null. */
export function getToken(db: Db, token_hash: string): RemoteTokenRow | null {
  if (typeof token_hash !== "string" || !SHA256.test(token_hash)) return null;
  const r = stmt(db, `SELECT ${COLS} FROM remote_tokens WHERE token_hash = ?`).get(token_hash) as Raw | undefined;
  return r ? toRow(r) : null;
}

/**
 * Make the token for one card and store its hash. It expires REMOTE_TOKEN_TTL_MS after `now` and can decide only with
 * one of the `allowed` buttons. Throws a TypeError, storing nothing, for an unknown transport or action kind, an action
 * id that is empty, too long or holds a control character, a payload hash that is not 64 lower-case hex, or no allowed
 * button. The token is returned once and never stored.
 */
export function mintToken(
  db: Db,
  key: TokenKey,
  t: { transport: RemoteKind; action_kind: CardSpec["action_kind"]; action_id: string; payload_sha256: string; allowed: RemoteButton[] },
  now: number,
  randomBytes: (n: number) => Buffer,
): string {
  if (!t || !TRANSPORTS.has(t.transport)) throw new TypeError("A remote token needs a known transport.");
  if (!ACTION_KINDS.has(t.action_kind)) throw new TypeError("A remote token needs a known action kind.");
  if (!plainId(t.action_id, ACTION_ID_MAX)) throw new TypeError("A remote token needs an action id.");
  if (typeof t.payload_sha256 !== "string" || !SHA256.test(t.payload_sha256)) throw new TypeError("A remote token is bound to a payload hash.");
  const allowed = [...new Set(Array.isArray(t.allowed) ? t.allowed.filter((b) => BUTTONS.has(b)) : [])];
  if (!allowed.length) throw new TypeError("A remote token needs at least one allowed button.");
  if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError("A remote token needs a time.");
  const at = Math.floor(now);
  const exp = at + REMOTE_TOKEN_TTL_MS;
  const raw = Buffer.from(randomBytes(16));
  if (raw.length !== 16) throw new Error("A remote token needs 16 random bytes.");
  const nonce = raw.toString("base64url");
  const token = `v1.${nonce}.${exp.toString(36)}.${mac(key, t.action_kind, t.action_id, t.payload_sha256, exp, nonce).toString("base64url")}`;
  stmt(
    db,
    "INSERT INTO remote_tokens (token_hash, transport, action_kind, action_id, payload_sha256, allowed_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(sha256(token), t.transport, t.action_kind, t.action_id, t.payload_sha256, JSON.stringify(allowed), exp, at);
  return token;
}

/**
 * Record which message the card with this token was posted as. Once only, and only for a token not yet used: a press
 * counts only when it comes from that message. Throws a TypeError for a reference that is empty, too long or holds a
 * control character, and an Error when there is no such unbound, unused token.
 */
export function bindMessage(db: Db, token: string, message_ref: string): void {
  if (!plainId(message_ref, REF_MAX)) throw new TypeError("A card needs the reference of the message it was posted as.");
  const r = stmt(db, "UPDATE remote_tokens SET message_ref = ? WHERE token_hash = ? AND message_ref IS NULL AND consumed_at IS NULL").run(message_ref, sha256(String(token)));
  if (Number(r.changes) !== 1) throw new Error("No unused remote token to bind that message to.");
}

/**
 * Take a token out of use without deciding anything (the card it was on could not be posted, or expired and was
 * replaced). True when it was unused until now.
 */
export function retireToken(db: Db, token_hash: string, by: string | null, now: number): boolean {
  if (typeof token_hash !== "string" || !SHA256.test(token_hash) || !Number.isFinite(now)) return false;
  const r = stmt(db, "UPDATE remote_tokens SET consumed_at = ?, consumed_by = ?, decision = ? WHERE token_hash = ? AND consumed_at IS NULL")
    .run(Math.floor(now), plainId(by, REF_MAX) ? by : null, RETIRED_DECISION, token_hash);
  return Number(r.changes) === 1;
}

/**
 * Delete the rows of tokens that expired before `before`. Returns how many went. compactor.ts pruneMissionControl calls
 * this with 1 day (PLAN B12); a button pressed on a card whose row is gone is answered as no longer valid.
 */
export function pruneTokens(db: Db, before: number): number {
  if (!Number.isFinite(before)) return 0;
  return Number(stmt(db, "DELETE FROM remote_tokens WHERE expires_at < ?").run(Math.floor(before)).changes);
}

interface Parsed { nonce: string; exp: number; exp36: string; mac: Buffer }

function parseToken(token: unknown): Parsed | null {
  if (typeof token !== "string") return null;
  const m = TOKEN_SHAPE.exec(token);
  if (!m) return null;
  const exp = Number.parseInt(m[2], 36);
  // One spelling per expiry: a token re-spelled with leading zeros is not the token that was minted.
  if (!Number.isSafeInteger(exp) || exp.toString(36) !== m[2]) return null;
  const tag = Buffer.from(m[3], "base64url");
  if (tag.length !== 32 || tag.toString("base64url") !== m[3]) return null;
  return { nonce: m[1], exp, exp36: m[2], mac: tag };
}

/**
 * Whether a presented token that matches no stored hash is a stored token with another MAC: its nonce and expiry are
 * those of a token minted for this action under this key. That is a forged MAC, not an unknown token.
 */
function sameTokenOtherMac(db: Db, key: TokenKey, action_id: string, p: Parsed): boolean {
  if (!plainId(action_id, ACTION_ID_MAX)) return false;
  const rows = stmt(
    db,
    `SELECT ${COLS} FROM remote_tokens WHERE action_kind IN ('external_action','failover','watch','relax','test') AND action_id = ? AND expires_at = ?
     ORDER BY created_at DESC LIMIT 8`,
  ).all(action_id, p.exp) as Raw[];
  for (const raw of rows) {
    const r = toRow(raw);
    const real = `v1.${p.nonce}.${p.exp36}.${mac(key, r.action_kind, r.action_id, r.payload_sha256, p.exp, p.nonce).toString("base64url")}`;
    if (sha256(real) === r.token_hash) return true;
  }
  return false;
}

/**
 * Spend the token of a button press, in one transaction. The checks, in order, and what a failure is called:
 *   malformed             the token is not in the token form;
 *   unknown               no card of this align-d carries it;
 *   bad_mac               its MAC does not verify under this process's key (a token from before a restart, or a forged one);
 *   expired               more than REMOTE_TOKEN_TTL_MS passed since the card was posted;
 *   used                  it was spent (or retired) before, or another press spent it at the same moment;
 *   wrong_message         the press did not come from the message align-d posted the card as (or from another transport,
 *                         or names another action);
 *   decision_not_allowed  the pressed button is not one the card offered.
 * On success the row is marked consumed (when, by whom, which decision) and returned as it now is. A refusal changes
 * nothing; it carries the stored row when the presented token is the stored one.
 */
export function consumeToken(db: Db, key: TokenKey, ev: RemoteDecisionEvent, now: number): ConsumeResult {
  const refuse = (why: ConsumeWhy, row: RemoteTokenRow | null = null): ConsumeResult => ({ ok: false, why, row });
  const p = parseToken(ev?.approval_token);
  if (!p || !Number.isFinite(now)) return refuse("malformed");
  const at = Math.floor(now);
  const hash = sha256(ev.approval_token);
  return tx(db, (): ConsumeResult => {
    const row = getToken(db, hash);
    if (!row) return refuse(sameTokenOtherMac(db, key, ev.action_id, p) ? "bad_mac" : "unknown");
    const expected = mac(key, row.action_kind, row.action_id, row.payload_sha256, p.exp, p.nonce);
    if (expected.length !== p.mac.length || !timingSafeEqual(expected, p.mac) || row.expires_at !== p.exp) return refuse("bad_mac", row);
    if (at > p.exp) return refuse("expired", row);
    if (row.consumed_at !== null) return refuse("used", row);
    if (row.message_ref === null || row.message_ref !== ev.message_ref || row.transport !== ev.transport || row.action_id !== ev.action_id) return refuse("wrong_message", row);
    if (!BUTTONS.has(ev.decision) || !row.allowed.includes(ev.decision)) return refuse("decision_not_allowed", row);
    const r = stmt(db, "UPDATE remote_tokens SET consumed_at = ?, consumed_by = ?, decision = ? WHERE token_hash = ? AND consumed_at IS NULL")
      .run(at, plainId(ev.actor_id, REF_MAX) ? ev.actor_id : null, ev.decision, hash);
    if (Number(r.changes) !== 1) return refuse("used", row);
    return { ok: true, row: { ...row, consumed_at: at, consumed_by: plainId(ev.actor_id, REF_MAX) ? ev.actor_id : null, decision: ev.decision } };
  });
}

function proofMac(key: TokenKey, payload: string): string {
  return createHmac("sha256", key.secret).update(`${PROOF_DOMAIN}\n${payload}`).digest("base64url");
}

/**
 * The proof of one remote decision, for recordConfirmation (method remote_token): a canonical JSON payload naming
 * exactly `what` was approved (relaxWhat's text), the transport, who pressed, their workspace, the message, the spent
 * token's hash and the decision time, signed with this process's key. The token hash is single use, so no two
 * decisions share a payload.
 */
export function remoteProof(
  key: TokenKey,
  p: { what: string; transport: RemoteKind; actor_id: string; team_id: string | null; message_ref: string; token_hash: string; decided_at: number },
): { method: "remote_token"; payload: string; signature: string } {
  if (!p || typeof p.what !== "string" || !p.what) throw new TypeError("A remote proof names what it approves.");
  if (!Number.isSafeInteger(p.decided_at)) throw new TypeError("A remote proof needs a decision time.");
  const payload = canonicalJson({
    v: 1, kind: "remote_token", key_id: key.id, what: p.what, transport: p.transport, actor_id: p.actor_id, team_id: p.team_id,
    message_ref: p.message_ref, token_hash: p.token_hash, decided_at: p.decided_at,
  });
  return { method: "remote_token", payload, signature: proofMac(key, payload) };
}

/**
 * The verifier of this process's remote proofs. covers() is true only when the signature is this key's over the
 * payload, the payload names this key and exactly `what`, and `what` is an approved send or a Mission Pass: a remote
 * proof never stands for ending a lock, removing a boundary, resuming the fleet or a command-line override. Its device
 * id names the key, so confirmationCovers' cache never answers for another process's key.
 */
export function remoteVerifier(key: TokenKey): ProofVerifier {
  return {
    covers(what, proof) {
      try {
        if (typeof what !== "string" || !proof || typeof proof.payload !== "string" || typeof proof.signature !== "string") return false;
        const expected = Buffer.from(proofMac(key, proof.payload));
        const given = Buffer.from(proof.signature);
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
        const signed = JSON.parse(proof.payload) as { v?: unknown; kind?: unknown; key_id?: unknown; what?: unknown };
        if (!signed || signed.v !== 1 || signed.kind !== "remote_token" || signed.key_id !== key.id || signed.what !== what) return false;
        const named = JSON.parse(what) as { kind?: unknown } | null;
        return !!named && typeof named === "object" && typeof named.kind === "string" && REMOTE_RELAX_KINDS.has(named.kind);
      } catch {
        return false;
      }
    },
    deviceId: () => `remote:${key.id}`,
  };
}
