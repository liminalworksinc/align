// The approval key, the challenges shown to a person, their signed decisions, and the standing rules those decisions
// create. Every function that answers "is this allowed" returns the refusing answer when anything is missing,
// malformed, expired, replayed or unverifiable.
import { createHash, randomBytes } from "node:crypto";
import {
  decisionAssurance, deviceIdFor, isApprovalAssurance, isApprovalKeyAlg, isAssuranceCompatible, keyAlgFor, verifyDecision,
} from "./helper.ts";
import type { VerifiedDecisionPayload } from "./helper.ts";
import { enrollScope, enrollStatement, isSafeStatement, ruleScope, scopeChallengeId } from "./statement.ts";
import type { DecisionScope } from "./statement.ts";
import { bumpPolicyRev, policyRev, v3Tx } from "./store.ts";
import type { V3Db } from "./store.ts";
import { noteWindow } from "./window-time.ts";
import type {
  ApprovalAssurance, ApprovalKeyAlg, Challenge, DecisionChoice, DecisionKind, EnrollOutcome, HelperOutcome, HelperPort, RefusalCode,
  RuleKind, RuleRecord, SignedDecision, V3Config,
} from "./types.ts";

export interface Enrollment {
  readonly deviceId: string;
  readonly publicKeyX963: string;
  readonly enrolledAt: number;
  readonly keyAlg?: ApprovalKeyAlg;
  readonly assurance?: ApprovalAssurance;
}

export interface RuleRecordWithAssurance extends RuleRecord {
  readonly assurance?: ApprovalAssurance;
}

const DECISION_KINDS: readonly DecisionKind[] = ["enroll", "repo_rule", "person_rule", "raise_limit", "scope", "resume", "relax"];
const DECISION_CHOICES: readonly DecisionChoice[] = ["always", "once"];
const RULE_DECISION_KIND: Readonly<Record<RuleKind, DecisionKind>> = Object.freeze({ repo: "repo_rule", person: "person_rule" });
/** A decision may carry a time slightly before its challenge was issued, to allow for clock rounding. */
const EARLY_DECISION_MS = 5_000;

interface ChallengeRow {
  id: string; kind: string; nonce: string; statement_sha256: string; policy_rev: number; issued_at: number; expires_at: number;
  consumed_at: number | null;
}
interface RuleRow {
  id: string; kind: RuleKind; subject: string; binding: string; item: string | null; scope: DecisionChoice; statement_sha256: string;
  decision_payload: string; decision_signature: string; device_id: string; policy_rev: number; created_at: number;
  used_at: number | null; revoked_at: number | null; revoke_reason: string | null; assurance: ApprovalAssurance;
}

function formatEnrollment(deviceId: string, publicKeyX963: string, enrolledAt: number, keyAlg: ApprovalKeyAlg, assurance: ApprovalAssurance): Enrollment {
  if (keyAlg === "ecdsa-p256" && assurance === "touch-id") {
    return Object.freeze({ deviceId, publicKeyX963, enrolledAt });
  }
  return Object.freeze({ deviceId, publicKeyX963, enrolledAt, keyAlg, assurance });
}

/** Resolve the exact key algorithm and assurance of an Enrollment record (defaults to ecdsa-p256 / touch-id for legacy records). */
export function enrollmentAssurance(enrollment: Enrollment): { readonly keyAlg: ApprovalKeyAlg; readonly assurance: ApprovalAssurance } {
  return Object.freeze({
    keyAlg: enrollment.keyAlg ?? "ecdsa-p256",
    assurance: enrollment.assurance ?? "touch-id",
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// ---- Enrollment ------------------------------------------------------------------------------------------------

/** The one approval key that is not revoked, or null. Two live keys, an inconsistent algorithm/assurance pair, or a key whose id does not match it, is null. */
export function currentEnrollment(db: V3Db): Enrollment | null {
  try {
    const rows = db.prepare("SELECT device_id, public_key, enrolled_at, key_alg, assurance FROM v3_enrollment WHERE revoked_at IS NULL").all() as
      { device_id: string; public_key: string; enrolled_at: number; key_alg: string; assurance: string }[];
    if (rows.length !== 1) return null;
    const row = rows[0];
    const alg = keyAlgFor(row.public_key);
    if (!alg || !isApprovalKeyAlg(row.key_alg) || row.key_alg !== alg) return null;
    if (!isApprovalAssurance(row.assurance) || !isAssuranceCompatible(alg, row.assurance)) return null;
    if (deviceIdFor(row.public_key) !== row.device_id) return null;
    return formatEnrollment(row.device_id, row.public_key, row.enrolled_at, alg, row.assurance);
  } catch {
    return null;
  }
}

/**
 * Create or replace the approval key. One call, one window: the helper shows the enrollment window, and the key it
 * creates signs that window's challenge once the person has confirmed. The key is stored here only when that signature
 * verifies against the key itself, matches its algorithm and assurance, and answers the challenge issued for this call.
 * Replacing a key revokes every rule and bumps the policy revision. Returns the refusal code when no key was enrolled,
 * and then nothing was changed.
 */
export async function enroll(db: V3Db, cfg: V3Config, helper: HelperPort): Promise<Enrollment | RefusalCode> {
  const helperAssurance = (helper as { readonly assurance?: unknown }).assurance;
  const expectedAssurance = isApprovalAssurance(helperAssurance) ? helperAssurance : undefined;
  let challenge: Challenge;
  try {
    challenge = createChallenge(db, cfg, {
      kind: "enroll", statement: enrollStatement(expectedAssurance), choices: ["always"], scope: { what: enrollScope(), item: null },
    });
  } catch {
    return "decision_invalid";
  }
  let outcome: EnrollOutcome;
  const askedAt = Date.now();
  try { outcome = await helper.enroll(challenge); } catch { outcome = { status: "unavailable" }; }
  noteWindow(db, "enroll", askedAt, outcome?.window);
  const now = cfg.now();
  if (outcome?.status !== "enrolled" || !outcome.decision || typeof outcome.deviceId !== "string" || typeof outcome.publicKeyX963 !== "string") {
    voidRefused(db, challenge, now);
    return outcome?.status === "cancelled" ? "decision_cancelled" : outcome?.status === "timeout" ? "decision_expired" : "not_enrolled";
  }
  const { deviceId, publicKeyX963, decision } = outcome;
  const keyAlg = keyAlgFor(publicKeyX963);
  if (!keyAlg) {
    voidRefused(db, challenge, now);
    return "decision_invalid";
  }
  try {
    if (deviceIdFor(publicKeyX963) !== deviceId) throw new TypeError("the id does not belong to the key");
  } catch {
    voidRefused(db, challenge, now);
    return "decision_invalid";
  }
  if (expectedAssurance && !isAssuranceCompatible(keyAlg, expectedAssurance)) {
    voidRefused(db, challenge, now);
    return "decision_invalid";
  }
  // The decision is checked against the key it enrolls: nobody else holds that key, and it signs only with the
  // person present. The key row is written in the same transaction that consumes the challenge.
  const accepted = acceptWith(db, { deviceId, publicKeyX963, keyAlg, assurance: expectedAssurance }, challenge, decision, now, (payload): Enrollment => {
    const assurance = decisionAssurance(payload);
    if (!isAssuranceCompatible(keyAlg, assurance)) {
      throw new TypeError("incompatible key algorithm and approval assurance");
    }
    const live = db.prepare("SELECT COUNT(*) AS n FROM v3_enrollment WHERE revoked_at IS NULL").get() as { n: number };
    if (live.n > 0) {
      db.prepare("UPDATE v3_enrollment SET revoked_at = ? WHERE revoked_at IS NULL").run(now);
      db.prepare("UPDATE v3_rules SET revoked_at = ?, revoke_reason = 're_enrolled' WHERE revoked_at IS NULL").run(now);
      bumpPolicyRev(db);
    }
    // The same key can be enrolled again after it was replaced, so the row is written with an upsert.
    db.prepare(`INSERT INTO v3_enrollment(device_id, public_key, enrolled_at, revoked_at, key_alg, assurance) VALUES (?, ?, ?, NULL, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET public_key = excluded.public_key, enrolled_at = excluded.enrolled_at,
        revoked_at = NULL, key_alg = excluded.key_alg, assurance = excluded.assurance`)
      .run(deviceId, publicKeyX963, now, keyAlg, assurance);
    return formatEnrollment(deviceId, publicKeyX963, now, keyAlg, assurance);
  });
  if (typeof accepted !== "string") return accepted.value;
  voidRefused(db, challenge, now);
  return accepted;
}

// ---- Challenges and decisions ----------------------------------------------------------------------------------

/**
 * Issue and store a challenge for one window. Its id commits to a fresh nonce and to `scope`, which says what the
 * decision is for, so the signature the helper returns cannot be used for anything else. Throws TypeError when the
 * input could never be approved: an unknown kind, no valid choice, no scope, or a statement the approval window
 * refuses to show (see isSafeStatement).
 */
export function createChallenge(db: V3Db, cfg: V3Config, input: {
  kind: DecisionKind; statement: string; choices: readonly DecisionChoice[]; detail?: string; scope: DecisionScope;
}): Challenge {
  if (!DECISION_KINDS.includes(input.kind)) throw new TypeError("createChallenge: unknown decision kind");
  if (!isSafeStatement(input.statement)) {
    throw new TypeError("createChallenge: the statement is empty or has characters the approval window refuses");
  }
  if (input.detail !== undefined && typeof input.detail !== "string") throw new TypeError("createChallenge: detail must be text");
  if (!Array.isArray(input.choices) || input.choices.length === 0 || !input.choices.every(c => DECISION_CHOICES.includes(c))) {
    throw new TypeError("createChallenge: choices must be a non-empty subset of always and once");
  }
  const choices = Object.freeze([...new Set<DecisionChoice>(input.choices)]);
  const issuedAt = cfg.now();
  const expiresAt = issuedAt + cfg.limits.challengeMs;
  if (!isTime(issuedAt) || !isTime(expiresAt) || expiresAt <= issuedAt) throw new TypeError("createChallenge: the clock or lifetime is not usable");
  const nonce = randomBytes(16).toString("hex");
  const challenge: Challenge = Object.freeze({
    v: 1 as const,
    id: scopeChallengeId(nonce, input.scope),
    nonce,
    kind: input.kind,
    issuedAt,
    expiresAt,
    policyRev: policyRev(db),
    statement: input.statement,
    statementSha256: sha256Hex(input.statement),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    choices,
  });
  db.prepare(`INSERT INTO v3_challenges(id, kind, nonce, statement_sha256, policy_rev, issued_at, expires_at, consumed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`)
    .run(challenge.id, challenge.kind, challenge.nonce, challenge.statementSha256, challenge.policyRev, issuedAt, expiresAt);
  return challenge;
}

/** True when the challenge is well formed and its statement still hashes to the value a decision would sign. */
function challengeIsConsistent(challenge: Challenge): boolean {
  return typeof challenge === "object" && challenge !== null && challenge.v === 1 &&
    typeof challenge.id === "string" && typeof challenge.nonce === "string" && DECISION_KINDS.includes(challenge.kind) &&
    isTime(challenge.issuedAt) && isTime(challenge.expiresAt) && isTime(challenge.policyRev) &&
    typeof challenge.statement === "string" && challenge.statementSha256 === sha256Hex(challenge.statement) &&
    Array.isArray(challenge.choices) && challenge.choices.every(c => DECISION_CHOICES.includes(c));
}

/**
 * Verify a decision against its challenge and consume the challenge, running `onAccept` inside the same immediate
 * transaction so the authority it creates and the consumption commit together. Returns the payload or a refusal code.
 * `onAccept` runs inside that transaction and must not begin one of its own.
 */
export function acceptDecision<T>(
  db: V3Db, challenge: Challenge, decision: SignedDecision, now: number, onAccept: (payload: VerifiedDecisionPayload) => T,
): { payload: VerifiedDecisionPayload; value: T } | RefusalCode {
  // An enrollment is signed by the key it creates and is accepted only by `enroll`. The current key never signs one.
  if (challenge?.kind === "enroll") return "decision_invalid";
  return acceptWith(db, null, challenge, decision, now, onAccept);
}

/**
 * `signer` is the key the decision must be signed by: null for the current approval key, or the key being enrolled.
 */
function acceptWith<T>(
  db: V3Db,
  signer: { readonly deviceId: string; readonly publicKeyX963: string; readonly keyAlg: ApprovalKeyAlg; readonly assurance?: ApprovalAssurance } | null,
  challenge: Challenge,
  decision: SignedDecision,
  now: number,
  onAccept: (payload: VerifiedDecisionPayload) => T,
): { payload: VerifiedDecisionPayload; value: T } | RefusalCode {
  type Accepted = { payload: VerifiedDecisionPayload; value: T } | RefusalCode;
  try {
    if (!isTime(now)) return "decision_invalid";
    return v3Tx<Accepted>(db, (): Accepted => {
      const enrolled = signer ? null : currentEnrollment(db);
      if (!signer && !enrolled) return "not_enrolled";
      const target = signer ?? {
        deviceId: enrolled!.deviceId,
        publicKeyX963: enrolled!.publicKeyX963,
        ...enrollmentAssurance(enrolled!),
      };
      const payload = verifyDecision(target.publicKeyX963, decision, {
        expectedKeyAlg: target.keyAlg,
        ...(target.assurance ? { expectedAssurance: target.assurance } : {}),
      });
      if (!payload || !challengeIsConsistent(challenge)) return "decision_invalid";
      if ((signer !== null) !== (challenge.kind === "enroll")) return "decision_invalid";
      if (payload.kind !== challenge.kind || payload.challenge_id !== challenge.id || payload.nonce !== challenge.nonce ||
          payload.statement_sha256 !== challenge.statementSha256 || payload.policy_rev !== challenge.policyRev ||
          payload.device_id !== target.deviceId || !challenge.choices.includes(payload.decision)) {
        return "decision_invalid";
      }
      // A software key says which exact content it was shown with, because that text may have come through a file
      // another program of this user can write. It must be the content this challenge was issued with.
      if (payload.v === 2 && payload.assurance === "software-key" &&
          payload.detail_sha256 !== (challenge.detail === undefined ? undefined : sha256Hex(challenge.detail))) {
        return "decision_invalid";
      }
      // The stored row is the challenge that was issued. The object passed in must still be that challenge.
      const row = db.prepare("SELECT * FROM v3_challenges WHERE id = ?").get(challenge.id) as ChallengeRow | undefined;
      if (!row || row.kind !== challenge.kind || row.nonce !== challenge.nonce || row.statement_sha256 !== challenge.statementSha256 ||
          row.policy_rev !== challenge.policyRev || row.issued_at !== challenge.issuedAt || row.expires_at !== challenge.expiresAt) {
        return "decision_invalid";
      }
      if (now > row.expires_at || payload.decided_at > row.expires_at || payload.decided_at < row.issued_at - EARLY_DECISION_MS) {
        return "decision_expired";
      }
      if (row.consumed_at !== null) return "decision_consumed";
      if (policyRev(db) !== row.policy_rev) return "decision_invalid";
      const consumed = db.prepare("UPDATE v3_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(now, row.id);
      if (Number(consumed.changes) !== 1) return "decision_consumed";
      // A throw from onAccept rolls the consumption back with everything else.
      return { payload, value: onAccept(payload) };
    }, "decision_invalid");
  } catch {
    return "decision_invalid";
  }
}

/** A challenge that ended without a decision can never be accepted later. Best effort: it also expires on its own. */
function voidChallenge(db: V3Db, challenge: Challenge, now: number): void {
  v3Tx(db, () => {
    db.prepare("UPDATE v3_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(now, challenge.id);
    return true;
  }, false);
}

/** The window is closed and its one answer was refused, so the challenge is finished. Never throws. */
function voidRefused(db: V3Db, challenge: Challenge, now: number): void {
  try { voidChallenge(db, challenge, now); } catch { /* The challenge still expires. */ }
}

/** One window: issue a challenge, show it, and map every outcome that is not a decision to its refusal code. */
async function ask(db: V3Db, cfg: V3Config, helper: HelperPort, input: {
  kind: DecisionKind; statement: string; choices: readonly DecisionChoice[]; detail?: string; scope: DecisionScope;
}): Promise<{ challenge: Challenge; decision: SignedDecision } | RefusalCode> {
  if (!currentEnrollment(db)) return "not_enrolled";
  if (input.kind === "enroll") return "decision_invalid";
  let challenge: Challenge;
  try { challenge = createChallenge(db, cfg, input); } catch { return "decision_invalid"; }
  let outcome: HelperOutcome;
  const askedAt = Date.now();
  try { outcome = await helper.decide(challenge); } catch { outcome = { status: "unavailable" }; }
  noteWindow(db, input.kind, askedAt, outcome?.window);
  if (outcome?.status === "decided" && outcome.decision) return { challenge, decision: outcome.decision };
  voidRefused(db, challenge, cfg.now());
  if (outcome?.status === "cancelled") return "decision_cancelled";
  if (outcome?.status === "timeout") return "decision_expired";
  return currentEnrollment(db) ? "decision_invalid" : "not_enrolled";
}

// ---- Rules -----------------------------------------------------------------------------------------------------

function toRecord(row: RuleRow): RuleRecordWithAssurance {
  if (row.assurance === "touch-id") {
    return Object.freeze({
      id: row.id, kind: row.kind, subject: row.subject, binding: row.binding, item: row.item, scope: row.scope, createdAt: row.created_at,
    });
  }
  return Object.freeze({
    id: row.id, kind: row.kind, subject: row.subject, binding: row.binding, item: row.item, scope: row.scope, createdAt: row.created_at,
    assurance: row.assurance,
  });
}

/** What a rule's decision was for: the rule itself, and the one request its window was about when there was one. */
function scopeOfRule(kind: RuleKind, subject: string, binding: string, item: string | null): DecisionScope {
  return { what: ruleScope(kind, subject, binding), item };
}

/**
 * The stored decision still verifies against the current approval key and still says what the row says, including
 * its recorded assurance level. The signed challenge id is rebuilt from the row's own kind, subject, binding and item,
 * so a row whose columns or assurance were edited, or a decision copied into a row for another repository, destination
 * or person, does not verify.
 */
function rowVerifies(row: RuleRow, enrollment: Enrollment | null): boolean {
  if (!enrollment || row.device_id !== enrollment.deviceId) return false;
  const meta = enrollmentAssurance(enrollment);
  if (!isApprovalAssurance(row.assurance) || row.assurance !== meta.assurance || !isAssuranceCompatible(meta.keyAlg, row.assurance)) {
    return false;
  }
  const payload = verifyDecision(
    enrollment.publicKeyX963,
    { payload: row.decision_payload, signature: row.decision_signature },
    { expectedKeyAlg: meta.keyAlg, expectedAssurance: row.assurance },
  );
  if (payload === null || payload.kind !== RULE_DECISION_KIND[row.kind] || payload.decision !== row.scope ||
      payload.statement_sha256 !== row.statement_sha256 || payload.device_id !== row.device_id || payload.policy_rev !== row.policy_rev) return false;
  if (decisionAssurance(payload) !== row.assurance) return false;
  try {
    return payload.challenge_id === scopeChallengeId(payload.nonce, scopeOfRule(row.kind, row.subject, row.binding, row.item));
  } catch {
    return false;
  }
}

/** Return the verified assurance level recorded on a live rule, or null when missing or invalid. */
export function ruleAssurance(db: V3Db, ruleId: string): ApprovalAssurance | null {
  try {
    const row = db.prepare("SELECT * FROM v3_rules WHERE id = ?").get(ruleId) as unknown as RuleRow | undefined;
    if (!row || row.revoked_at !== null || !rowVerifies(row, currentEnrollment(db))) return null;
    return row.assurance;
  } catch {
    return null;
  }
}

/**
 * Show the window and, on approval, store the rule. One call, one window. `item` names the one request the window is
 * about, when it is about one: the decision is signed for that request and the rule's subject and binding together.
 */
export async function requestRule(db: V3Db, cfg: V3Config, helper: HelperPort, input: {
  kind: RuleKind; subject: string; binding: string; statement: string; detail?: string; choices?: readonly DecisionChoice[];
  item?: string | null;
}): Promise<RuleRecordWithAssurance | RefusalCode> {
  const decisionKind = Object.hasOwn(RULE_DECISION_KIND, input.kind) ? RULE_DECISION_KIND[input.kind] : undefined;
  const item = input.item ?? null;
  if (!decisionKind || typeof input.subject !== "string" || input.subject.length === 0 || typeof input.binding !== "string" ||
      (item !== null && typeof item !== "string")) {
    return "decision_invalid";
  }
  const asked = await ask(db, cfg, helper, {
    kind: decisionKind, statement: input.statement, detail: input.detail, choices: input.choices ?? DECISION_CHOICES,
    scope: scopeOfRule(input.kind, input.subject, input.binding, item),
  });
  if (typeof asked === "string") return asked;
  const now = cfg.now();
  const accepted = acceptDecision(db, asked.challenge, asked.decision, now, (payload): RuleRecordWithAssurance => {
    const assurance = decisionAssurance(payload);
    if (payload.decision === "always") {
      // The new standing rule takes the place of whatever was live for this subject. The policy revision stays as it
      // is: the person just approved this subject again, so nothing that was allowed becomes less allowed.
      db.prepare("UPDATE v3_rules SET revoked_at = ?, revoke_reason = 'replaced' WHERE kind = ? AND subject = ? AND revoked_at IS NULL")
        .run(now, input.kind, input.subject);
    }
    const id = `r_${randomBytes(16).toString("hex")}`;
    db.prepare(`INSERT INTO v3_rules(id, kind, subject, binding, item, scope, statement_sha256, decision_payload, decision_signature,
      device_id, policy_rev, created_at, assurance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.kind, input.subject, input.binding, item, payload.decision, payload.statement_sha256, asked.decision.payload,
        asked.decision.signature, payload.device_id, payload.policy_rev, now, assurance);
    if (assurance === "touch-id") {
      return Object.freeze({ id, kind: input.kind, subject: input.subject, binding: input.binding, item, scope: payload.decision, createdAt: now });
    }
    return Object.freeze({ id, kind: input.kind, subject: input.subject, binding: input.binding, item, scope: payload.decision, createdAt: now, assurance });
  });
  if (typeof accepted !== "string") return accepted.value;
  voidRefused(db, asked.challenge, now);
  return accepted;
}

/**
 * The live rule for this exact subject and binding, with its signature re-verified against the current enrollment.
 * Null when there is none. A rule bound to anything else, for example an earlier destination, is not returned, so
 * the caller asks again. A `once` rule that has been used is not returned.
 */
export function findRule(db: V3Db, kind: RuleKind, subject: string, binding: string): RuleRecordWithAssurance | null {
  try {
    const rows = db.prepare(`SELECT * FROM v3_rules WHERE kind = ? AND subject = ? AND binding = ? AND revoked_at IS NULL
      AND (scope = 'always' OR used_at IS NULL) ORDER BY (scope = 'always') DESC, created_at DESC, rowid DESC`)
      .all(kind, subject, binding) as unknown as RuleRow[];
    if (rows.length === 0) return null;
    const enrollment = currentEnrollment(db);
    const row = rows.find(candidate => rowVerifies(candidate, enrollment));
    return row ? toRecord(row) : null;
  } catch {
    return null;
  }
}

/** A rule with scope 'once' authorizes one ask. Marks it used; returns false if it was already used or is not 'once'. */
export function consumeOnceRule(db: V3Db, ruleId: string, now: number): boolean {
  if (typeof ruleId !== "string" || !isTime(now)) return false;
  return v3Tx(db, () => {
    const result = db.prepare("UPDATE v3_rules SET used_at = ? WHERE id = ? AND scope = 'once' AND used_at IS NULL AND revoked_at IS NULL")
      .run(now, ruleId);
    return Number(result.changes) === 1;
  }, false);
}

/**
 * Still valid right now: exists, not revoked, signature verifies, and (for 'once') was used by this conversation only.
 * A `once` rule covers a single conversation, so it stops being valid as soon as a second conversation refers to it.
 */
export function ruleStillValid(db: V3Db, ruleId: string): boolean {
  try {
    const row = db.prepare("SELECT * FROM v3_rules WHERE id = ?").get(ruleId) as unknown as RuleRow | undefined;
    if (!row || row.revoked_at !== null || !rowVerifies(row, currentEnrollment(db))) return false;
    if (row.scope === "always") return true;
    if (row.scope !== "once") return false;
    const used = db.prepare("SELECT COUNT(*) AS n FROM v3_conversations WHERE rule_id = ?").get(ruleId) as { n: number };
    return used.n <= 1;
  } catch {
    return false;
  }
}

/**
 * Revoke every live rule the filter matches and return how many there were. An empty filter matches every live rule.
 * Bumps the policy revision once if at least one rule was revoked. Throws when the store cannot be written, because
 * a revocation that did not happen must not look like one that found nothing.
 */
export function revokeRules(db: V3Db, filter: { kind?: RuleKind; subject?: string; id?: string }, reason: string, now: number): number {
  if (!isTime(now) || typeof reason !== "string") throw new TypeError("revokeRules: expected a reason and a time");
  const where = ["revoked_at IS NULL"];
  const values: string[] = [];
  for (const [column, value] of [["kind", filter.kind], ["subject", filter.subject], ["id", filter.id]] as const) {
    if (value === undefined) continue;
    if (typeof value !== "string") throw new TypeError(`revokeRules: ${column} must be text`);
    where.push(`${column} = ?`);
    values.push(value);
  }
  const revoked = v3Tx(db, () => {
    const result = db.prepare(`UPDATE v3_rules SET revoked_at = ?, revoke_reason = ? WHERE ${where.join(" AND ")}`).run(now, reason, ...values);
    const count = Number(result.changes);
    if (count > 0) bumpPolicyRev(db);
    return count;
  }, -1);
  if (revoked < 0) throw new Error("Rules could not be revoked because the local store could not be written.");
  return revoked;
}

/** Every rule that could authorize something now: not revoked, not a used `once` rule, and its signature verifies. */
export function listRules(db: V3Db): RuleRecordWithAssurance[] {
  try {
    const rows = db.prepare(`SELECT * FROM v3_rules WHERE revoked_at IS NULL AND (scope = 'always' OR used_at IS NULL)
      ORDER BY created_at, rowid`).all() as unknown as RuleRow[];
    if (rows.length === 0) return [];
    const enrollment = currentEnrollment(db);
    return rows.filter(row => rowVerifies(row, enrollment)).map(toRecord);
  } catch {
    return [];
  }
}

/** A decision that was accepted, with the signature that proves it. */
export interface AcceptedDecision { readonly payload: VerifiedDecisionPayload; readonly signed: SignedDecision }

/**
 * A signed decision of kind 'raise_limit', 'scope', 'resume' or 'relax' that is not a standing rule. Shows the window and
 * returns the accepted decision or a refusal code. The window offers one approving button and Cancel. `scope` says
 * exactly what is being approved, for example the new amount of a limit, and the signature covers it. 'relax' is
 * Mission Control's decision to loosen one Align safety setting (engine/confirm.ts).
 */
export async function requestDecision(db: V3Db, cfg: V3Config, helper: HelperPort, input: {
  kind: "raise_limit" | "scope" | "resume" | "relax"; statement: string; detail?: string; scope: DecisionScope;
}): Promise<AcceptedDecision | RefusalCode> {
  if (input.kind !== "raise_limit" && input.kind !== "scope" && input.kind !== "resume" && input.kind !== "relax") return "decision_invalid";
  const asked = await ask(db, cfg, helper, {
    kind: input.kind, statement: input.statement, detail: input.detail, choices: ["always"], scope: input.scope,
  });
  if (typeof asked === "string") return asked;
  const now = cfg.now();
  const accepted = acceptDecision(db, asked.challenge, asked.decision, now, () => null);
  if (typeof accepted !== "string") return Object.freeze({ payload: accepted.payload, signed: asked.decision });
  voidRefused(db, asked.challenge, now);
  return accepted;
}

/**
 * True when a stored decision was signed by the current approval key, approves, is of this kind and is for exactly
 * this scope. For authority that is kept as a signed decision and checked each time it is read, such as a raised
 * spending limit. It does not check that the decision is unused: the caller accepted it once, when it was made.
 */
export function decisionCovers(db: V3Db, kind: DecisionKind, scope: DecisionScope, signed: { payload: unknown; signature: unknown }): boolean {
  try {
    const enrollment = currentEnrollment(db);
    if (!enrollment || typeof signed.payload !== "string" || typeof signed.signature !== "string") return false;
    const meta = enrollmentAssurance(enrollment);
    const payload = verifyDecision(
      enrollment.publicKeyX963,
      { payload: signed.payload, signature: signed.signature },
      { expectedKeyAlg: meta.keyAlg, expectedAssurance: meta.assurance },
    );
    return payload !== null && payload.kind === kind && payload.decision === "always" && payload.device_id === enrollment.deviceId &&
      payload.challenge_id === scopeChallengeId(payload.nonce, scope);
  } catch {
    return false;
  }
}
