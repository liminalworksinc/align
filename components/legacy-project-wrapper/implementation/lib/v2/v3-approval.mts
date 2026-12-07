import { createHash, createPublicKey, verify } from "node:crypto";

// What a person approves on their own computer, as the server checks it. The approval helper on a Mac shows a
// statement, and signs a decision about it with a P-256 key that needs the person present. The server never trusts
// the device token for a decision: it rebuilds the statement from its own records and verifies the signature against
// the approval key a signed-in person registered for that device.
//
// The statement text and the encoding here must stay byte for byte the same as the local agent's
// (packages/align-agent/src/supervision/v3/statement.ts, canonical.ts and helper.ts). scripts/test-v3-live-relay-schema.mjs
// compares the two on every run. Node runs this file directly, so it imports only Node's built-ins.

export const RELAY_ACTIONS = ["message", "review", "change"] as const;
export type RelayAction = typeof RELAY_ACTIONS[number];
export type RelayDirection = "send" | "receive";
export type DecisionChoice = "always" | "once";

export interface SignedDecision { payload: string; signature: string }
export interface DecisionPayload {
  v: 1; kind: string; challenge_id: string; nonce: string; statement_sha256: string; decision: DecisionChoice;
  device_id: string; policy_rev: number; decided_at: number; helper_version: string;
}

const MAX_DEPTH = 64;
const MAX_PAYLOAD_CHARS = 4096;
const MAX_SIGNATURE_CHARS = 256;
// Every kind the approval helper signs. The server acts on person_rule only; the others are known so that they are
// refused for what they are and not as malformed.
const DECISION_KINDS = ["enroll", "repo_rule", "person_rule", "raise_limit", "scope", "resume"];
const PAYLOAD_FIELDS = ["v", "kind", "challenge_id", "nonce", "statement_sha256", "decision", "device_id", "policy_rev",
  "decided_at", "helper_version"];

/** Deterministic JSON: keys sorted by UTF-16 code unit, no whitespace. Null, booleans, safe integers, strings, arrays
 *  and plain objects only. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new TypeError("canonicalJson: the value is nested too deeply");
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonicalJson: numbers must be safe integers");
    return String(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) items.push(canonicalJson(value[i], depth + 1));
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalJson: only plain objects are accepted");
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("canonicalJson: symbol keys are not accepted");
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], depth + 1)}`).join(",")}}`;
  }
  throw new TypeError(`canonicalJson: a value of type ${typeof value} is not accepted`);
}

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

// ---- the statement ----

// Control characters, the Unicode line and paragraph separators, and the bidirectional controls: each run becomes one
// space, so a name cannot add a line to the statement or reorder it.
const UNSAFE_OR_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

function plain(value: string): string {
  if (typeof value !== "string") throw new TypeError("statement: expected text");
  const text = value.toWellFormed().replace(UNSAFE_OR_BREAK, " ").trim();
  return text.length > 0 ? text : "(not named)";
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The text a person approves for a person rule, and the canonical form of what the rule binds besides its subject. */
export function personRuleStatement(input: {
  person: string; workspace: string; direction: RelayDirection; actions: readonly string[]; draftBranch: boolean;
}): { statement: string; binding: string } {
  if (input.direction !== "send" && input.direction !== "receive") throw new TypeError("statement: unknown direction");
  if (typeof input.draftBranch !== "boolean") throw new TypeError("statement: expected true or false");
  const person = plain(input.person);
  const workspace = plain(input.workspace);
  const kinds = input.actions.map(plain);
  const lines = [
    input.direction === "send"
      ? `You may send requests to ${person} in the workspace ${workspace}.`
      : `${person} may send requests to this Mac from the workspace ${workspace}.`,
    kinds.length > 0 ? `Kinds of request: ${list(kinds)}.` : "Kinds of request: none.",
    input.draftBranch ? "A request for changes may create a draft branch." : "A request may not create a draft branch.",
  ];
  return { statement: lines.join("\n"), binding: canonicalJson({ actions: [...input.actions], draftBranch: input.draftBranch }) };
}

/** How a person is named in a statement: their name and the address they sign in with. */
export const personLabel = (user: { name: string; email: string }) => `${user.name} (${user.email})`;
/** How a workspace is named in a statement: its name and its id, which never changes. */
export const workspaceLabel = (ws: { name: string; id: string }) => `${ws.name} [${ws.id}]`;

/** The kinds of request in the one order every statement uses. Null when a kind is unknown, repeated, or there is none. */
export function orderedActions(actions: readonly unknown[]): RelayAction[] | null {
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > RELAY_ACTIONS.length) return null;
  if (!actions.every((a) => (RELAY_ACTIONS as readonly unknown[]).includes(a)) || new Set(actions).size !== actions.length) return null;
  return [...(actions as RelayAction[])].sort();
}

// ---- the approval key and the signature ----

function strictBase64(text: unknown, maxChars: number): Buffer | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxChars) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

function x963Bytes(publicKey: unknown): Buffer | null {
  const bytes = strictBase64(publicKey, 88);
  return bytes && bytes.length === 65 && bytes[0] === 0x04 ? bytes : null;
}

const importKey = (bytes: Buffer) => createPublicKey({
  format: "jwk",
  key: { kty: "EC", crv: "P-256", x: bytes.subarray(1, 33).toString("base64url"), y: bytes.subarray(33, 65).toString("base64url") },
});

/** The id of an approval key: the first 32 hex characters of SHA-256 over its 65 bytes. Null when the text is not the
 *  base64 of an uncompressed P-256 public key. */
export function approvalKeyId(publicKey: unknown): string | null {
  const bytes = x963Bytes(publicKey);
  if (!bytes) return null;
  try { importKey(bytes); } catch { return null; }
  return createHash("sha256").update(bytes).digest("hex").slice(0, 32);
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function asPayload(value: unknown): DecisionPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== PAYLOAD_FIELDS.length || !PAYLOAD_FIELDS.every((key) => Object.hasOwn(value, key))) return null;
  const p = value as Record<string, unknown>;
  if (p.v !== 1 || typeof p.kind !== "string" || !DECISION_KINDS.includes(p.kind)) return null;
  if (p.decision !== "always" && p.decision !== "once") return null;
  if (typeof p.challenge_id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(p.challenge_id)) return null;
  if (typeof p.nonce !== "string" || !p.nonce) return null;
  if (typeof p.statement_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.statement_sha256)) return null;
  if (typeof p.device_id !== "string" || !/^[a-f0-9]{32}$/.test(p.device_id)) return null;
  if (!count(p.policy_rev) || !count(p.decided_at)) return null;
  if (typeof p.helper_version !== "string" || !p.helper_version) return null;
  return { v: 1, kind: p.kind, challenge_id: p.challenge_id, nonce: p.nonce, statement_sha256: p.statement_sha256,
    decision: p.decision, device_id: p.device_id, policy_rev: p.policy_rev, decided_at: p.decided_at, helper_version: p.helper_version };
}

/** Verify an ECDSA P-256 SHA-256 DER signature over the payload bytes, and that those bytes are the one canonical
 *  encoding of a well-formed decision. The parsed decision, or null. */
export function verifyDecision(publicKey: string, decision: unknown): DecisionPayload | null {
  try {
    const keyBytes = x963Bytes(publicKey);
    if (!keyBytes || typeof decision !== "object" || decision === null) return null;
    const { payload, signature } = decision as Partial<SignedDecision>;
    if (typeof payload !== "string" || payload.length === 0 || payload.length > MAX_PAYLOAD_CHARS || !payload.isWellFormed()) return null;
    const signatureBytes = strictBase64(signature, MAX_SIGNATURE_CHARS);
    if (!signatureBytes) return null;
    if (!verify("sha256", Buffer.from(payload, "utf8"), { key: importKey(keyBytes), dsaEncoding: "der" }, signatureBytes)) return null;
    const parsed = asPayload(JSON.parse(payload));
    if (!parsed || canonicalJson(parsed) !== payload) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** How long after it was signed a decision can still be presented, and how far ahead a device's clock may run. */
export const DECISION_MAX_AGE_MS = 15 * 60_000;
export const DECISION_MAX_AHEAD_MS = 5 * 60_000;

// ---- what a decision is for ----
// The helper signs the id of the challenge it showed. That id is a commitment to the challenge's nonce and to what
// the decision is for: the rule (person, workspace, direction, kinds, draft branch) and, when the window was about
// one request, that request. The server rebuilds both from its own records, so a signed decision cannot be used for
// another person, another rule or another request. The local agent computes the same value (statement.ts).

const HEX64 = /^[a-f0-9]{64}$/;

/** The challenge id for a nonce and the hashes of what the decision is for. Throws TypeError on a malformed input. */
export function challengeIdFor(nonce: string, whatSha256: string, itemSha256: string | null): string {
  if (typeof nonce !== "string" || nonce.length === 0 || !HEX64.test(whatSha256) || (itemSha256 !== null && !HEX64.test(itemSha256))) {
    throw new TypeError("challengeIdFor: expected a nonce and SHA-256 hashes");
  }
  return `ch_${sha256Hex(`${nonce}\n${whatSha256}\n${itemSha256 ?? ""}`)}`;
}

/** What a standing rule is: its kind, who or what it is for, and everything it binds. */
export function ruleScope(kind: "repo" | "person", subject: string, binding: string): string {
  return canonicalJson({ binding, kind, subject });
}

/** Who a person rule is for, as the local agent names it. */
export const personSubject = (workspace: string, person: string, direction: RelayDirection) => `${workspace}\0${person}\0${direction}`;

/** One request between two people. `id` is the sender's own id when sending, and the server's id after that. */
export function relayItem(input: { purpose: "send" | "accept" | "release"; id: string; action: string; digest: string; bytes: number }): string {
  return canonicalJson({ action: input.action, bytes: input.bytes, digest: input.digest, id: input.id, purpose: input.purpose });
}

/**
 * A signed person-rule decision, checked against the key registered for the device and against what the server built
 * itself: the statement the window showed, the rule it describes (`subject` and `binding`) and the one request it was
 * about (`itemSha256`, or null for none). The decision, or null when the signature, the key, the kind, the choice,
 * the statement, the time, or what the decision is for is wrong. It does not check that the decision is unused: the
 * caller records it in v3_relay_decisions in its own transaction.
 */
export function checkPersonDecision(input: {
  publicKey: string; keyId: string; decision: unknown; statement: string; subject: string; binding: string;
  itemSha256: string | null; choice: DecisionChoice; now: number;
}): DecisionPayload | null {
  const p = verifyDecision(input.publicKey, input.decision);
  if (!p || p.kind !== "person_rule" || p.decision !== input.choice || p.device_id !== input.keyId) return null;
  if (approvalKeyId(input.publicKey) !== input.keyId || p.statement_sha256 !== sha256Hex(input.statement)) return null;
  if (p.decided_at > input.now + DECISION_MAX_AHEAD_MS || p.decided_at < input.now - DECISION_MAX_AGE_MS) return null;
  try {
    if (p.challenge_id !== challengeIdFor(p.nonce, sha256Hex(ruleScope("person", input.subject, input.binding)), input.itemSha256)) return null;
  } catch {
    return null;
  }
  return p;
}
