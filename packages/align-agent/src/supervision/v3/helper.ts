// The daemon's side of the approval helper: spawn it, read its one line of output, and verify what it signed.
// Nothing here decides anything on its own. A decision counts only after rules.ts has checked it against its
// challenge and consumed that challenge.
import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "./canonical.ts";
import { passkeyHelper } from "./passkey-helper.ts";
import type { PasskeyHelperOptions } from "./passkey-helper.ts";
import { ttySoftwareHelper } from "./tty-helper.ts";
import type { TtySoftwareHelperOptions } from "./tty-helper.ts";
import type {
  ApprovalAssurance, ApprovalKeyAlg, Challenge, DecisionChoice, DecisionKind, DecisionPayload, EnrollOutcome, HelperOutcome,
  HelperPort, SignedDecision, WindowTiming,
} from "./types.ts";

export interface SwiftHelperOptions { readonly binary: string; readonly keyPath: string; readonly tmpDir: string }

export interface DecisionPayloadV2 extends Omit<DecisionPayload, "v"> {
  readonly v: 2;
  readonly assurance: ApprovalAssurance;
  /** SHA-256 of the exact content that came with the statement. A software key always names it when there was any. */
  readonly detail_sha256?: string;
}
export type VerifiedDecisionPayload = DecisionPayload | DecisionPayloadV2;

export interface VerifyDecisionOptions {
  readonly expectedAssurance?: ApprovalAssurance;
  readonly expectedKeyAlg?: ApprovalKeyAlg;
}

export const APPROVAL_ASSURANCES: readonly ApprovalAssurance[] = Object.freeze(["touch-id", "passkey", "software-key"]);
export const APPROVAL_KEY_ALGS: readonly ApprovalKeyAlg[] = Object.freeze(["ecdsa-p256", "ed25519"]);
export const ASSURANCE_LABELS: Readonly<Record<ApprovalAssurance, string>> = Object.freeze({
  "touch-id": "Touch ID (Secure Enclave)",
  passkey: "Passkey (WebAuthn UV)",
  "software-key": "Software key (TTY confirmation)",
});

const DECISION_KINDS: readonly DecisionKind[] = ["enroll", "repo_rule", "person_rule", "raise_limit", "scope", "resume", "relax"];
const DECISION_CHOICES: readonly DecisionChoice[] = ["always", "once"];
const PAYLOAD_FIELDS_V1 = Object.freeze(["v", "kind", "challenge_id", "nonce", "statement_sha256", "decision", "device_id",
  "policy_rev", "decided_at", "helper_version"]);
const PAYLOAD_FIELDS_V2 = Object.freeze([...PAYLOAD_FIELDS_V1, "assurance"]);
const ED25519_PREFIX = "ed25519:";
const ED25519_PUBLIC_KEY_CHARS = 52;
const ED25519_KEY_ID_DOMAIN = Buffer.from("align-ed25519-v1\0", "utf8");
const MAX_PAYLOAD_CHARS = 4096;
const MAX_SIGNATURE_CHARS = 256;
const MAX_STDOUT_BYTES = 64 * 1024;
/** The helper refuses a challenge file larger than this. */
const MAX_CHALLENGE_BYTES = 2 * 1024 * 1024;
const MAX_WINDOW_MS = 15 * 60_000;
const EXIT_GRACE_MS = 5_000;
const HELPER_ENV = Object.freeze(["PATH", "HOME", "TMPDIR", "LANG"]);
const TRUNCATED_NOTE = "\n\n(Cut short here. The full content is longer than this window can show.)";
// Same unsafe bidi and control scalars as ApprovalChallenge.swift's isUnsafeDetailScalar (allowing \n and \t).
const UNSAFE_IN_DETAIL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function sanitizeDetail(text: string): string {
  return text.toWellFormed().replace(/\r\n?/g, "\n").replace(UNSAFE_IN_DETAIL, "");
}

// ---- Keys and signatures ---------------------------------------------------------------------------------------

export function isApprovalAssurance(value: unknown): value is ApprovalAssurance {
  return typeof value === "string" && (APPROVAL_ASSURANCES as readonly string[]).includes(value);
}

export function isApprovalKeyAlg(value: unknown): value is ApprovalKeyAlg {
  return typeof value === "string" && (APPROVAL_KEY_ALGS as readonly string[]).includes(value);
}

/** Strict non-conflation rule: Touch ID requires ECDSA P-256; an Ed25519 key can never claim Touch ID. */
export function isAssuranceCompatible(keyAlg: ApprovalKeyAlg, assurance: ApprovalAssurance): boolean {
  if (!isApprovalKeyAlg(keyAlg) || !isApprovalAssurance(assurance)) return false;
  return !(assurance === "touch-id" && keyAlg !== "ecdsa-p256");
}

/** Decode base64 and accept it only when it is the one standard encoding of those bytes. */
function strictBase64(text: unknown, maxChars: number): Buffer | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxChars) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** The 65 bytes of an uncompressed P-256 public key (0x04, X, Y), or null. */
function x963Bytes(publicKeyX963Base64: unknown): Buffer | null {
  const bytes = strictBase64(publicKeyX963Base64, 88);
  return bytes && bytes.length === 65 && bytes[0] === 0x04 ? bytes : null;
}

/** The 32 raw bytes of an `ed25519:<base64>` (52-char) public key, or null. */
function ed25519Bytes(publicKey: unknown): Buffer | null {
  if (typeof publicKey !== "string" || publicKey.length !== ED25519_PUBLIC_KEY_CHARS || !publicKey.startsWith(ED25519_PREFIX)) return null;
  const bytes = strictBase64(publicKey.slice(ED25519_PREFIX.length), 44);
  return bytes && bytes.length === 32 ? bytes : null;
}

/** Throws unless the bytes are a point on P-256. */
function importP256PublicKey(bytes: Buffer): KeyObject {
  return createPublicKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x: bytes.subarray(1, 33).toString("base64url"), y: bytes.subarray(33, 65).toString("base64url") },
  });
}

function importEd25519PublicKey(bytes: Buffer): KeyObject {
  return createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") },
  });
}

type ParsedApprovalKey =
  | { readonly alg: "ecdsa-p256"; readonly bytes: Buffer; readonly key: KeyObject }
  | { readonly alg: "ed25519"; readonly bytes: Buffer; readonly key: KeyObject };

function parseApprovalKey(publicKey: unknown): ParsedApprovalKey | null {
  const p256 = x963Bytes(publicKey);
  if (p256) {
    try { return { alg: "ecdsa-p256", bytes: p256, key: importP256PublicKey(p256) }; } catch { return null; }
  }
  const ed = ed25519Bytes(publicKey);
  if (ed) {
    try { return { alg: "ed25519", bytes: ed, key: importEd25519PublicKey(ed) }; } catch { return null; }
  }
  return null;
}

/** The algorithm of an encoded approval public key (`ecdsa-p256` or `ed25519`), or null when malformed. */
export function keyAlgFor(publicKey: unknown): ApprovalKeyAlg | null {
  return parseApprovalKey(publicKey)?.alg ?? null;
}

/**
 * First 32 hex characters of SHA-256 over the public key (raw 65-byte X9.63 for P-256, domain-separated
 * `align-ed25519-v1\0 || raw32` for `ed25519:<b64>`). Throws TypeError when the key is invalid.
 */
export function deviceIdFor(publicKey: string): string {
  const parsed = parseApprovalKey(publicKey);
  if (!parsed) throw new TypeError("deviceIdFor: expected a base64 uncompressed P-256 public key or ed25519:<base64> key");
  if (parsed.alg === "ecdsa-p256") {
    return createHash("sha256").update(parsed.bytes).digest("hex").slice(0, 32);
  }
  return createHash("sha256").update(Buffer.concat([ED25519_KEY_ID_DOMAIN, parsed.bytes])).digest("hex").slice(0, 32);
}

/** Effective assurance level carried by a verified payload. Legacy v1 payloads are Touch ID only. */
export function decisionAssurance(payload: VerifiedDecisionPayload): ApprovalAssurance {
  return payload.v === 2 ? payload.assurance : "touch-id";
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Exactly the DecisionPayload (v: 1) or DecisionPayloadV2 (v: 2) fields with the right types, or null. */
function asDecisionPayload(value: unknown): VerifiedDecisionPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  const version = p.v;
  if (version !== 1 && version !== 2) return null;
  const expectedFields = version === 1 ? PAYLOAD_FIELDS_V1 : PAYLOAD_FIELDS_V2;
  const keys = Object.keys(value);
  // Only a v: 2 payload may also name the longer text that was available with the statement.
  const hasDetail = version === 2 && Object.hasOwn(value, "detail_sha256");
  if (keys.length !== expectedFields.length + (hasDetail ? 1 : 0) || !expectedFields.every(key => Object.hasOwn(value, key))) return null;
  if (typeof p.kind !== "string" || !(DECISION_KINDS as readonly string[]).includes(p.kind)) return null;
  if (typeof p.decision !== "string" || !(DECISION_CHOICES as readonly string[]).includes(p.decision)) return null;
  if (typeof p.challenge_id !== "string" || !p.challenge_id || typeof p.nonce !== "string" || !p.nonce) return null;
  if (typeof p.statement_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.statement_sha256)) return null;
  if (typeof p.device_id !== "string" || !/^[a-f0-9]{32}$/.test(p.device_id)) return null;
  if (!isSafeCount(p.policy_rev) || !isSafeCount(p.decided_at)) return null;
  if (typeof p.helper_version !== "string" || !p.helper_version) return null;
  if (version === 1) {
    return Object.freeze({
      v: 1, kind: p.kind as DecisionKind, challenge_id: p.challenge_id, nonce: p.nonce, statement_sha256: p.statement_sha256,
      decision: p.decision as DecisionChoice, device_id: p.device_id, policy_rev: p.policy_rev, decided_at: p.decided_at,
      helper_version: p.helper_version,
    });
  }
  if (!isApprovalAssurance(p.assurance)) return null;
  if (hasDetail && (typeof p.detail_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.detail_sha256))) return null;
  return Object.freeze({
    v: 2, kind: p.kind as DecisionKind, challenge_id: p.challenge_id, nonce: p.nonce, statement_sha256: p.statement_sha256,
    decision: p.decision as DecisionChoice, device_id: p.device_id, policy_rev: p.policy_rev, decided_at: p.decided_at,
    helper_version: p.helper_version, assurance: p.assurance,
    ...(hasDetail ? { detail_sha256: p.detail_sha256 as string } : {}),
  });
}

/**
 * Verify a decision signature over canonical payload bytes:
 * - ecdsa-p256 (88-char X9.63): DER ECDSA-SHA256, accepts v: 1 (legacy Touch ID) or v: 2 with valid assurance.
 * - ed25519 (52-char ed25519:<b64>): raw 64-byte Ed25519, requires v: 2 and rejects any touch-id claim.
 */
export function verifyDecision(
  publicKey: string,
  decision: SignedDecision,
  options?: VerifyDecisionOptions,
): VerifiedDecisionPayload | null {
  try {
    const parsedKey = parseApprovalKey(publicKey);
    if (!parsedKey || typeof decision !== "object" || decision === null) return null;
    if (options?.expectedKeyAlg && parsedKey.alg !== options.expectedKeyAlg) return null;
    if (options?.expectedAssurance && !isAssuranceCompatible(parsedKey.alg, options.expectedAssurance)) return null;
    const { payload, signature } = decision;
    if (typeof payload !== "string" || payload.length === 0 || payload.length > MAX_PAYLOAD_CHARS || !payload.isWellFormed()) return null;
    const signatureBytes = strictBase64(signature, MAX_SIGNATURE_CHARS);
    if (!signatureBytes) return null;
    if (parsedKey.alg === "ecdsa-p256") {
      if (!verify("sha256", Buffer.from(payload, "utf8"), { key: parsedKey.key, dsaEncoding: "der" }, signatureBytes)) return null;
    } else {
      if (signatureBytes.length !== 64 || !verify(null, Buffer.from(payload, "utf8"), parsedKey.key, signatureBytes)) return null;
    }
    // The signature covers bytes. The checks below make sure those bytes are the single canonical encoding of a
    // well-typed payload, so two different texts can never stand for the same decision.
    const parsed = asDecisionPayload(JSON.parse(payload));
    if (!parsed || canonicalJson(parsed) !== payload) return null;
    if (parsedKey.alg === "ed25519" && parsed.v !== 2) return null;
    const effective = decisionAssurance(parsed);
    if (!isAssuranceCompatible(parsedKey.alg, effective)) return null;
    if (options?.expectedAssurance) {
      if (parsed.v === 1 && options.expectedAssurance !== "touch-id") return null;
      if (effective !== options.expectedAssurance) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// ---- Spawning the helper ---------------------------------------------------------------------------------------

interface HelperRun {
  /** Exit status, or null when the helper did not start, was killed, or wrote more than the output limit. */
  readonly code: number | null;
  /** The single JSON object the helper printed, or null when stdout was anything else. */
  readonly line: Readonly<Record<string, unknown>> | null;
}

function helperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of HELPER_ENV) {
    const value = process.env[name];
    if (typeof value === "string") env[name] = value;
  }
  return env;
}

/** Exactly one line holding one JSON object, or null. */
function parseLine(stdout: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof stdout !== "string" || !stdout.endsWith("\n")) return null;
  const line = stdout.slice(0, -1);
  if (line.length === 0 || line.includes("\n") || line.includes("\r")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Each helper whose window is open, with the folder of its challenge. When this process exits, the windows close and
 * the folders go with it: an answer given after that would reach no one, and the folder holds the request's text.
 */
const openWindows = new Map<ChildProcess, string>();
let closesOnExit = false;

function closeOnExit(): void {
  if (closesOnExit) return;
  closesOnExit = true;
  process.on("exit", () => {
    for (const [child, dir] of openWindows) {
      try { child.kill("SIGKILL"); } catch { /* It has already gone. */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Removed later by sweepStale. */ }
    }
  });
}

/**
 * Remove the challenge folders a process left when it ended without its exit handler, for example when it was killed.
 * Only folders older than the longest a window can stay open: one that is newer may belong to another process that
 * is still showing it. Best effort.
 */
function sweepStale(tmpDir: string): void {
  let names: string[];
  try { names = fs.readdirSync(tmpDir); } catch { return; }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith("challenge-")) continue;
    const dir = path.join(tmpDir, name);
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && now - stat.mtimeMs > MAX_WINDOW_MS + EXIT_GRACE_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* Best effort. */ }
  }
}

/**
 * Run the helper with an argument vector (no shell), a reduced environment, a time limit and an output limit. `dir`
 * is the folder of its challenge, removed with the helper if this process exits first.
 */
function runHelper(binary: string, args: readonly string[], timeoutMs: number, dir: string): Promise<HelperRun> {
  return new Promise(resolve => {
    try {
      const child = execFile(binary, [...args], {
        timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_STDOUT_BYTES, env: helperEnv(), encoding: "utf8",
        shell: false, windowsHide: true,
      }, (error, stdout) => {
        openWindows.delete(child);
        if (!error) return resolve({ code: 0, line: parseLine(stdout) });
        const failure = error as { code?: unknown; killed?: boolean; signal?: unknown };
        const exited = typeof failure.code === "number" && !failure.killed && !failure.signal;
        resolve({ code: exited ? failure.code as number : null, line: exited ? parseLine(stdout) : null });
      });
      closeOnExit();
      openWindows.set(child, dir);
      // The helper reads nothing from stdin. Close it, and ignore a write error if the helper has already gone.
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    } catch {
      resolve({ code: null, line: null });
    }
  });
}

/** The challenge file the helper reads. Only the contract fields are written. */
function encodeChallenge(challenge: Challenge): string {
  const fields = {
    v: challenge.v, id: challenge.id, nonce: challenge.nonce, kind: challenge.kind, issuedAt: challenge.issuedAt,
    expiresAt: challenge.expiresAt, policyRev: challenge.policyRev, statement: challenge.statement,
    statementSha256: challenge.statementSha256, choices: [...challenge.choices],
  };
  const tooLarge = new RangeError("The challenge is too large for the approval helper.");
  if (challenge.detail === undefined) {
    const encoded = canonicalJson(fields);
    if (Buffer.byteLength(encoded, "utf8") > MAX_CHALLENGE_BYTES) throw tooLarge;
    return encoded;
  }
  // The detail is shown on request and is not part of what is signed. When it would push the file past the helper's
  // limit it is cut short with a note saying so, so a long request can still be approved. Unsafe bidi/control scalars
  // and unpaired surrogates are removed/replaced so "View exact content" cannot spoof text or fail strict parsing.
  let detail = sanitizeDetail(challenge.detail);
  for (let attempt = 0; attempt < 64; attempt++) {
    const encoded = canonicalJson({ ...fields, detail });
    if (Buffer.byteLength(encoded, "utf8") <= MAX_CHALLENGE_BYTES) return encoded;
    const original = detail.endsWith(TRUNCATED_NOTE) ? detail.slice(0, -TRUNCATED_NOTE.length) : detail;
    let keep = Math.floor(original.length * 0.8);
    const last = original.charCodeAt(keep - 1);
    if (last >= 0xd800 && last <= 0xdbff) keep -= 1; // Do not split a surrogate pair.
    if (keep <= 0) break;
    detail = original.slice(0, keep) + TRUNCATED_NOTE;
  }
  throw tooLarge;
}

const UNAVAILABLE = Object.freeze({ status: "unavailable" as const });

/**
 * When the helper says it showed its window, as `{ window }` to add to an outcome, or nothing. It only says how long
 * a person waited: no decision depends on it.
 */
function shown(line: Readonly<Record<string, unknown>>): { window?: WindowTiming } {
  const { shown_at: shownAt, active_at: activeAt } = line;
  if (typeof shownAt !== "number" || !Number.isSafeInteger(shownAt) || shownAt <= 0) return {};
  const active = typeof activeAt === "number" && Number.isSafeInteger(activeAt) && activeAt > 0 ? activeAt : null;
  return { window: { shownAt, activeAt: active } };
}

function decideOutcome(run: HelperRun, kind: DecisionKind): HelperOutcome {
  const { code, line } = run;
  if (!line) return UNAVAILABLE;
  if (code === 0) {
    if (line.status === "decided" && typeof line.payload === "string" && line.payload.length > 0 &&
        typeof line.signature === "string" && line.signature.length > 0) {
      return { status: "decided", decision: { payload: line.payload, signature: line.signature }, ...shown(line) };
    }
    if (line.status === "cancelled") return { status: "cancelled", ...shown(line) };
    if (line.status === "timeout") return { status: "timeout", ...shown(line) };
    return UNAVAILABLE;
  }
  // The helper refuses a challenge that expired before its window could open. That is a timeout, not a fault.
  if (code === 2 && line.status === "invalid" && line.reason === "expired") return { status: "timeout" };
  // A helper built before a decision kind existed refuses that kind (ApprovalChallenge.swift, reason bad_kind). The
  // helper also gives bad_kind when an enroll challenge is sent to --decide (ApprovalModes.swift runDecide), because
  // a key already in use never signs an enrollment. That is a correct refusal, not an outdated helper, so only a
  // decision kind other than enroll is reported as unsupported.
  if (code === 2 && line.status === "invalid" && line.reason === "bad_kind" && kind !== "enroll") {
    return { status: "unavailable", reason: "unsupported_kind" };
  }
  return UNAVAILABLE;
}

function enrollOutcome(run: HelperRun): EnrollOutcome {
  const { code, line } = run;
  if (!line) return UNAVAILABLE;
  if (code === 0) {
    if (line.status === "cancelled") return { status: "cancelled", ...shown(line) };
    if (line.status === "timeout") return { status: "timeout", ...shown(line) };
    const { device_id: deviceId, public_key_x963: publicKeyX963, payload, signature } = line;
    if (line.status !== "enrolled" || typeof deviceId !== "string" || typeof publicKeyX963 !== "string" ||
        typeof payload !== "string" || payload.length === 0 || typeof signature !== "string" || signature.length === 0) return UNAVAILABLE;
    // The id is derived here as well, so a helper cannot report an id that does not belong to the key.
    // The Swift Touch ID helper must only enroll ECDSA P-256 keys (never Ed25519).
    try {
      if (keyAlgFor(publicKeyX963) !== "ecdsa-p256" || deviceIdFor(publicKeyX963) !== deviceId) return UNAVAILABLE;
    } catch { return UNAVAILABLE; }
    return { status: "enrolled", deviceId, publicKeyX963, decision: { payload, signature }, ...shown(line) };
  }
  if (code === 2 && line.status === "invalid" && line.reason === "expired") return { status: "timeout" };
  return UNAVAILABLE;
}

/**
 * Production HelperPort: spawns the Swift helper. The helper binary and key path come from trusted setup, never from
 * a tool argument.
 */
export function swiftHelper(options: SwiftHelperOptions): HelperPort {
  const { binary, keyPath, tmpDir } = options;
  sweepStale(tmpDir);

  /** Write the challenge where only this user can read it, show its window, and remove the file afterwards. */
  async function showWindow<T>(challenge: Challenge, argsFor: (file: string) => string[], read: (run: HelperRun) => T,
    unavailable: T, timeout: T): Promise<T> {
    let dir: string | null = null;
    try {
      if (!Number.isSafeInteger(challenge.expiresAt)) return unavailable;
      // The helper runs on the wall clock, so the time left is measured on the wall clock here too.
      const remaining = challenge.expiresAt - Date.now();
      if (remaining <= 0) return timeout;
      const body = encodeChallenge(challenge);
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      sweepStale(tmpDir);
      dir = fs.mkdtempSync(path.join(tmpDir, "challenge-"));
      fs.chmodSync(dir, 0o700);
      const file = path.join(dir, "challenge.json");
      fs.writeFileSync(file, body, { mode: 0o600, flag: "wx" });
      fs.chmodSync(file, 0o600);
      return read(await runHelper(binary, argsFor(file), Math.min(remaining, MAX_WINDOW_MS) + EXIT_GRACE_MS, dir));
    } catch {
      return unavailable;
    } finally {
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort. The directory is 0700 and holds only this challenge. */ }
      }
    }
  }

  return Object.freeze({
    /**
     * Shows the enrollment window. When the person approves it and confirms with Touch ID or their password, the
     * helper creates the approval key, replacing any key already at the key path. Nothing is written otherwise.
     */
    enroll(challenge: Challenge): Promise<EnrollOutcome> {
      return showWindow<EnrollOutcome>(challenge, file => ["--enroll", "--challenge", file, "--key", keyPath, "--force"], enrollOutcome,
        UNAVAILABLE, { status: "timeout" });
    },

    decide(challenge: Challenge): Promise<HelperOutcome> {
      return showWindow<HelperOutcome>(challenge, file => ["--decide", "--challenge", file, "--key", keyPath],
        run => decideOutcome(run, challenge.kind), UNAVAILABLE, { status: "timeout" });
    },
  });
}

// ---- Cross-OS approval helper dispatch -------------------------------------------------------------------------

export type ApprovalHelperConfig =
  | { readonly mode: "touch-id"; readonly swift: SwiftHelperOptions }
  | { readonly mode: "passkey"; readonly passkey: PasskeyHelperOptions }
  | { readonly mode: "software-key"; readonly tty: TtySoftwareHelperOptions };

export interface AssuranceHelperPort extends HelperPort {
  readonly assurance: ApprovalAssurance;
}

/** Honest human-readable label for an approval assurance level. */
export function assuranceLabel(assurance: ApprovalAssurance): string {
  return ASSURANCE_LABELS[assurance];
}

/** Pick the default approval assurance mode for the current OS and binary availability. */
export function detectDefaultApprovalMode(
  platform: NodeJS.Platform = process.platform,
  swiftBinaryAvailable = false,
): ApprovalAssurance {
  if (platform === "darwin" && swiftBinaryAvailable) return "touch-id";
  return "software-key";
}

/**
 * Dispatch across `touch-id` (macOS Swift Secure Enclave), `passkey` (WebAuthn UV), and `software-key`
 * (interactive /dev/tty Ed25519) while enforcing strict non-conflation on every enroll and decide outcome:
 * - `touch-id` requires an `ecdsa-p256` key and refuses `ed25519` or non-touch-id payloads.
 * - `software-key` requires an `ed25519` key and `v: 2` payloads with `assurance: "software-key"` (never `touch-id`).
 * - `passkey` requires `v: 2` payloads with `assurance: "passkey"` (never `touch-id`).
 */
export function createApprovalHelper(config: ApprovalHelperConfig): AssuranceHelperPort {
  const inner: HelperPort = config.mode === "touch-id"
    ? swiftHelper(config.swift)
    : config.mode === "passkey"
      ? passkeyHelper(config.passkey)
      : ttySoftwareHelper(config.tty);
  const mode = config.mode;

  function decisionMatchesMode(decision: SignedDecision, publicKey?: string): boolean {
    if (publicKey !== undefined) {
      const parsed = verifyDecision(publicKey, decision, {
        expectedAssurance: mode,
        ...(mode === "touch-id" ? { expectedKeyAlg: "ecdsa-p256" as const } : mode === "software-key" ? { expectedKeyAlg: "ed25519" as const } : {}),
      });
      return parsed !== null;
    }
    // Without the public key on hand (decide() relies on rules.ts to check the signature against the stored enrollment),
    // still fail closed if the payload JSON claims a mismatched assurance level.
    try {
      const parsed = asDecisionPayload(JSON.parse(decision.payload));
      if (!parsed || canonicalJson(parsed) !== decision.payload) return false;
      if (mode === "touch-id") return parsed.v === 1 || (parsed.v === 2 && parsed.assurance === "touch-id");
      return parsed.v === 2 && parsed.assurance === mode;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    assurance: mode,
    async enroll(challenge: Challenge): Promise<EnrollOutcome> {
      const outcome = await inner.enroll(challenge);
      if (outcome.status !== "enrolled") return outcome;
      const alg = keyAlgFor(outcome.publicKeyX963);
      if (!alg || !isAssuranceCompatible(alg, mode)) return UNAVAILABLE;
      if (mode === "software-key" && alg !== "ed25519") return UNAVAILABLE;
      if (mode === "touch-id" && alg !== "ecdsa-p256") return UNAVAILABLE;
      if (!decisionMatchesMode(outcome.decision, outcome.publicKeyX963)) return UNAVAILABLE;
      return outcome;
    },
    async decide(challenge: Challenge): Promise<HelperOutcome> {
      const outcome = await inner.decide(challenge);
      if (outcome.status !== "decided") return outcome;
      if (!decisionMatchesMode(outcome.decision)) return UNAVAILABLE;
      return outcome;
    },
  });
}
