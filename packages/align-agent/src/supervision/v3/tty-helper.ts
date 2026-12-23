// Cross-OS local approval helper for Linux, WSL, and SSH sessions using an Ed25519 software key stored at
// <v3Home>/confirm/software.key (mode 0600, O_NOFOLLOW, encrypted at rest with scrypt N=32768 + AES-256-GCM) and
// confirmed directly over /dev/tty (never process.stdin) with a random 6-character confirmation code.
//
// Strict non-conflation invariant: keys created or used here are always encoded as ed25519:<base64> (52 chars),
// sign only v: 2 payloads with assurance: "software-key", and can never claim "touch-id".
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync,
  randomBytes, randomInt, scryptSync, sign, timingSafeEqual,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tty from "node:tty";
import { agentMayRead } from "../../hooks/siblings.ts";
import { canonicalJson } from "./canonical.ts";
import { SENT_TEXT, contentNonce, unseenNote } from "./statement.ts";
import type {
  Challenge, DecisionChoice, EnrollOutcome, HelperOutcome, HelperPort, SignedDecision, WindowTiming,
} from "./types.ts";

export const TTY_HELPER_VERSION = "tty-software-1.0.0";
export const SOFTWARE_KEY_FILENAME = "software.key";

const ED25519_PREFIX = "ed25519:";
const ED25519_PUBLIC_KEY_CHARS = 52;
const ED25519_KEY_ID_DOMAIN = Buffer.from("align-ed25519-v1\0", "utf8");
const KEY_FILE_AAD_PREFIX = "align-software-key-v1\0";
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MAX_WINDOW_MS = 15 * 60_000;
const MAX_KEY_FILE_BYTES = 16 * 1024;
const MAX_ATTEMPTS = 3;
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";

// Same unsafe control/bidi character classes as statement.ts and ApprovalChallenge.swift.
const UNSAFE_IN_STATEMENT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_IN_DETAIL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const DECISION_CHOICES: readonly DecisionChoice[] = ["always", "once"];

export interface TtySession {
  readonly isTTY: boolean;
  /** How wide the terminal is, when it says so. */
  readonly columns?: number;
  write(text: string): void;
  readLine(options?: { readonly hidden?: boolean; readonly signal?: AbortSignal }): Promise<string | null>;
  close(): void;
}

export type TtyOpener = () => TtySession | null;

export interface TtySoftwareHelperOptions {
  /** Path to the software approval key file, typically <v3Home>/confirm/software.key. */
  readonly keyPath: string;
  /** Clock function (defaults to Date.now). */
  readonly now?: () => number;
  /** Environment checked for a coding agent's marks (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable TTY opener for deterministic tests. Production opens /dev/tty directly (never stdin). */
  readonly openTty?: TtyOpener;
  /** Injectable 6-char challenge code generator for deterministic tests. */
  readonly generateCode?: () => string;
  /** Optional explicit opt-in for unencrypted key custody on single-user headless hosts. Default false. */
  readonly allowUnencrypted?: boolean;
  /** Optional passphrase provider (e.g. OS keyring lookup) invoked instead of prompting on TTY. */
  readonly passphraseProvider?: (mode: "enroll" | "unlock") => Promise<string | null> | string | null;
  /**
   * Asked when there is no terminal to ask in: the background service waits here for `align approve` (see
   * approval-handoff.ts). Null when it cannot ask either.
   */
  readonly onHeadless?: (challenge: Challenge, mode: "enroll" | "decide") => Promise<EnrollOutcome | HelperOutcome | null>;
}

interface EncryptedSoftwareKeyEnvelope {
  readonly v: 1;
  readonly alg: "ed25519";
  readonly kdf: "scrypt";
  readonly scrypt: { readonly N: number; readonly r: number; readonly p: number; readonly salt: string };
  readonly cipher: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly public_key: string;
  readonly device_id: string;
}

interface PlainSoftwareKeyEnvelope {
  readonly v: 1;
  readonly alg: "ed25519";
  readonly kdf: "none";
  readonly private_key_pkcs8: string;
  readonly public_key: string;
  readonly device_id: string;
}

export type SoftwareKeyEnvelope = EncryptedSoftwareKeyEnvelope | PlainSoftwareKeyEnvelope;

// ---- Ed25519 encoding and key IDs ------------------------------------------------------------------------------

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function strictBase64(text: unknown, maxChars: number): Buffer | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxChars) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** Encode an Ed25519 public KeyObject as `ed25519:<base64>` (52 chars). */
export function encodeEd25519PublicKey(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new TypeError("encodeEd25519PublicKey: expected an Ed25519 public key");
  }
  const raw = Buffer.from(jwk.x, "base64url");
  if (raw.length !== 32) throw new TypeError("encodeEd25519PublicKey: expected 32 raw public key bytes");
  return `${ED25519_PREFIX}${raw.toString("base64")}`;
}

/** Derive the 32-hex domain-separated device id from an `ed25519:<base64>` public key. */
export function ed25519DeviceId(encodedPublicKey: string): string {
  if (typeof encodedPublicKey !== "string" || encodedPublicKey.length !== ED25519_PUBLIC_KEY_CHARS ||
      !encodedPublicKey.startsWith(ED25519_PREFIX)) {
    throw new TypeError("ed25519DeviceId: expected an ed25519:<base64> public key (52 chars)");
  }
  const raw = strictBase64(encodedPublicKey.slice(ED25519_PREFIX.length), 44);
  if (!raw || raw.length !== 32) throw new TypeError("ed25519DeviceId: expected 32 raw Ed25519 bytes");
  // Validate the key bytes can be imported as an Ed25519 public key.
  createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") } });
  return createHash("sha256").update(Buffer.concat([ED25519_KEY_ID_DOMAIN, raw])).digest("hex").slice(0, 32);
}

/** Generate a random 6-character confirmation code formatted as `XXX-XXX`. */
export function generateChallengeCode(): string {
  let raw = "";
  for (let i = 0; i < 6; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

/** Normalize a user-typed challenge code by stripping whitespace and hyphens and uppercasing. */
function normalizeCode(input: string): string {
  return input.trim().toUpperCase().replace(/[-\s]/g, "");
}

function codesEqual(typed: string, expected: string): boolean {
  const a = Buffer.from(normalizeCode(typed), "utf8");
  const b = Buffer.from(normalizeCode(expected), "utf8");
  return a.length === b.length && a.length === 6 && timingSafeEqual(a, b);
}

// ---- Encrypted key custody (scrypt N=32768 + AES-256-GCM, 0600, O_NOFOLLOW) ------------------------------------

function keyAad(deviceId: string, publicKey: string): Buffer {
  return Buffer.from(`${KEY_FILE_AAD_PREFIX}${deviceId}\0${publicKey}`, "utf8");
}

/** Encrypt an Ed25519 PKCS#8 private key with scrypt (N=32768, r=8, p=1) and AES-256-GCM. */
export function encryptSoftwareKey(
  privateKey: KeyObject,
  publicKeyEncoded: string,
  deviceId: string,
  passphrase: string,
): EncryptedSoftwareKeyEnvelope {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new TypeError("encryptSoftwareKey: passphrase must be non-empty");
  }
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const derived = scryptSync(Buffer.from(passphrase, "utf8"), salt, 32, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  try {
    const cipher = createCipheriv("aes-256-gcm", derived, iv);
    cipher.setAAD(keyAad(deviceId, publicKeyEncoded));
    const ciphertext = Buffer.concat([cipher.update(pkcs8), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Object.freeze({
      v: 1,
      alg: "ed25519",
      kdf: "scrypt",
      scrypt: Object.freeze({ N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("base64") }),
      cipher: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      public_key: publicKeyEncoded,
      device_id: deviceId,
    });
  } finally {
    derived.fill(0);
    pkcs8.fill(0);
  }
}

/** Decrypt (or load when explicitly unencrypted) a SoftwareKeyEnvelope and verify key-pair binding. */
export function unlockSoftwareKey(
  envelope: SoftwareKeyEnvelope,
  passphrase?: string | null,
): { readonly privateKey: KeyObject; readonly publicKey: string; readonly deviceId: string } | null {
  try {
    if (envelope.v !== 1 || envelope.alg !== "ed25519") return null;
    if (ed25519DeviceId(envelope.public_key) !== envelope.device_id) return null;
    let pkcs8: Buffer;
    if (envelope.kdf === "none") {
      const decoded = strictBase64(envelope.private_key_pkcs8, 4096);
      if (!decoded) return null;
      pkcs8 = decoded;
    } else if (envelope.kdf === "scrypt") {
      if (typeof passphrase !== "string" || passphrase.length === 0) return null;
      if (envelope.cipher !== "aes-256-gcm") return null;
      const { N, r, p, salt: saltB64 } = envelope.scrypt;
      if (!Number.isSafeInteger(N) || N < SCRYPT_N || !Number.isSafeInteger(r) || r <= 0 || !Number.isSafeInteger(p) || p <= 0) {
        return null;
      }
      const salt = strictBase64(saltB64, 64);
      const iv = strictBase64(envelope.iv, 32);
      const tag = strictBase64(envelope.tag, 32);
      const ciphertext = strictBase64(envelope.ciphertext, 8192);
      if (!salt || salt.length < 16 || !iv || iv.length !== 12 || !tag || tag.length !== 16 || !ciphertext) return null;
      const derived = scryptSync(Buffer.from(passphrase, "utf8"), salt, 32, { N, r, p, maxmem: SCRYPT_MAXMEM });
      try {
        const decipher = createDecipheriv("aes-256-gcm", derived, iv);
        decipher.setAAD(keyAad(envelope.device_id, envelope.public_key));
        decipher.setAuthTag(tag);
        pkcs8 = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } finally {
        derived.fill(0);
      }
    } else {
      return null;
    }
    try {
      const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
      if (privateKey.asymmetricKeyType !== "ed25519") return null;
      const derivedPub = encodeEd25519PublicKey(createPublicKey(privateKey));
      if (derivedPub !== envelope.public_key) return null;
      return Object.freeze({ privateKey, publicKey: envelope.public_key, deviceId: envelope.device_id });
    } finally {
      pkcs8.fill(0);
    }
  } catch {
    return null;
  }
}

/** Write a software key envelope atomically with mode 0600 inside a mode 0700 directory, refusing symlink targets. */
export function writeSoftwareKeyFile(keyPath: string, envelope: SoftwareKeyEnvelope): void {
  const dir = path.dirname(keyPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  // Refuse if an existing path at keyPath is a symlink.
  try {
    if (fs.lstatSync(keyPath).isSymbolicLink()) {
      throw new Error("Refusing to overwrite symlink at software key path");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = path.join(dir, `.software.key.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const payload = JSON.stringify(envelope) + "\n";
  try {
    fs.writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, keyPath);
    fs.chmodSync(keyPath, 0o600);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/**
 * Read a software key envelope using O_RDONLY | O_NOFOLLOW and verify that it is a regular file owned by the
 * current user with no group or world permission bits (0600). Returns null on any custody violation.
 */
export function readSoftwareKeyFile(keyPath: string): SoftwareKeyEnvelope | null {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(keyPath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    if ((stat.mode & 0o077) !== 0) return null;
    if (stat.size <= 0 || stat.size > MAX_KEY_FILE_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.v !== 1 || rec.alg !== "ed25519") return null;
    if (typeof rec.public_key !== "string" || typeof rec.device_id !== "string") return null;
    if (ed25519DeviceId(rec.public_key) !== rec.device_id) return null;
    if (rec.kdf === "scrypt") {
      if (rec.cipher !== "aes-256-gcm" || typeof rec.iv !== "string" || typeof rec.tag !== "string" ||
          typeof rec.ciphertext !== "string" || typeof rec.scrypt !== "object" || rec.scrypt === null) return null;
      return parsed as EncryptedSoftwareKeyEnvelope;
    }
    if (rec.kdf === "none") {
      if (typeof rec.private_key_pkcs8 !== "string") return null;
      return parsed as PlainSoftwareKeyEnvelope;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ---- Direct /dev/tty session (never process.stdin) -------------------------------------------------------------

/**
 * Open the controlling terminal at /dev/tty directly. Never reads process.stdin.
 * Returns null when no controlling terminal is attached (for example inside a headless background daemon).
 */
export function openDevTty(): TtySession | null {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDWR | (fs.constants.O_NOCTTY ?? 0);
    fd = fs.openSync("/dev/tty", flags);
    if (!tty.isatty(fd)) {
      fs.closeSync(fd);
      return null;
    }
  } catch {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return null;
  }

  const readStream = new tty.ReadStream(fd);
  const writeStream = new tty.WriteStream(fd);
  let closed = false;

  return {
    isTTY: true,
    columns: writeStream.columns,
    write(text: string): void {
      if (!closed) writeStream.write(text, "utf8");
    },
    readLine(options?: { readonly hidden?: boolean; readonly signal?: AbortSignal }): Promise<string | null> {
      if (closed || options?.signal?.aborted) return Promise.resolve(null);
      return new Promise((resolve) => {
        const hidden = Boolean(options?.hidden);
        let buf = "";
        let settled = false;
        const wasRaw = readStream.isRaw;

        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          readStream.off("data", onData);
          readStream.off("end", onEnd);
          readStream.off("error", onEnd);
          options?.signal?.removeEventListener("abort", onAbort);
          readStream.pause();
          if (hidden && !closed) {
            try { readStream.setRawMode(wasRaw); } catch { /* best effort */ }
          }
          resolve(value);
        };

        const onAbort = () => finish(null);
        const onEnd = () => finish(null);
        const onData = (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          for (const ch of text) {
            if (ch === "\u0003" || ch === "\u0004") {
              if (hidden && !closed) writeStream.write("\n");
              finish(null);
              return;
            }
            if (ch === "\r" || ch === "\n") {
              if (hidden && !closed) writeStream.write("\n");
              finish(buf);
              return;
            }
            if (ch === "\u007f" || ch === "\b") {
              buf = buf.slice(0, -1);
            } else {
              buf += ch;
            }
          }
        };

        if (hidden) {
          try { readStream.setRawMode(true); } catch { /* fallback if raw mode unsupported */ }
        }
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        readStream.on("data", onData);
        readStream.once("end", onEnd);
        readStream.once("error", onEnd);
        readStream.resume();
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      try { readStream.destroy(); } catch { /* ignore */ }
      try { writeStream.destroy(); } catch { /* ignore */ }
      try { fs.closeSync(fd!); } catch { /* ignore */ }
    },
  };
}

// ---- Statement sanitization, formatting and signing ------------------------------------------------------------

/** Text that may hold anything, made safe to print in a terminal. Its words and line breaks stay. */
export function sanitizeDetail(text: string): string {
  return text.toWellFormed().replace(/\r\n?/g, "\n").replace(UNSAFE_IN_DETAIL, "");
}

function challengeValid(challenge: Challenge): boolean {
  return typeof challenge === "object" && challenge !== null && challenge.v === 1 &&
    typeof challenge.id === "string" && challenge.id.length > 0 &&
    // The exact content may have reached this terminal through a file. The nonce that is signed says which content the
    // service issued, so other content is never shown or signed.
    typeof challenge.salt === "string" && (challenge.detail === undefined || typeof challenge.detail === "string") &&
    challenge.nonce === contentNonce(challenge.salt, challenge.detail) &&
    Number.isSafeInteger(challenge.issuedAt) && Number.isSafeInteger(challenge.expiresAt) &&
    Number.isSafeInteger(challenge.policyRev) && challenge.policyRev >= 0 &&
    typeof challenge.statement === "string" && challenge.statement.length > 0 &&
    challenge.statement.isWellFormed() && !UNSAFE_IN_STATEMENT.test(challenge.statement) &&
    sha256Hex(challenge.statement) === challenge.statementSha256 &&
    Array.isArray(challenge.choices) && challenge.choices.length > 0 &&
    challenge.choices.every(c => DECISION_CHOICES.includes(c));
}

/** Content up to this long is printed with the question. Longer content would push the question's words off the screen. */
const SHOWN_LINES = 40;
const SHOWN_CHARS = 3_000;

/** How many columns a text takes, at least as many as any terminal gives it. */
const cells = (text: string): number => [...text].reduce((sum, ch) => sum + (ch === "\t" ? 8 : ch.codePointAt(0)! < 0x1100 ? 1 : 2), 0);

/**
 * Text that may hold anything, in rows that each start with a mark, so that nothing in it can pass for a line of the
 * approval. A long line is broken here, between words where it can be: the terminal would go on in a row without the mark.
 */
function marked(text: string, columns: number): string {
  const room = Math.max(20, columns - 3);
  const rows: string[] = [];
  for (const line of sanitizeDetail(text).split("\n")) {
    let row = "", width = 0;
    for (const ch of line) {
      while (width + cells(ch) > room) {
        const end = /^.*\S /su.exec(row)?.[0].length ?? row.length;
        rows.push(row.slice(0, end));
        row = row.slice(end);
        width = cells(row);
      }
      row += ch;
      width += cells(ch);
    }
    rows.push(row);
  }
  return rows.map(row => `| ${row}`).join("\n");
}

function exactContent(detail: string, columns: number): string {
  const unseen = unseenNote(detail);
  return `--- Exact content ---\n${marked(detail, columns)}\n--- End exact content ---${unseen ? `\n${unseen}` : ""}`;
}

function renderPromptBox(challenge: Challenge, code: string, columns: number): string {
  const choicesText = challenge.choices.join(" | ");
  const exampleChoice = challenge.choices.includes("once") ? "once" : challenge.choices[0];
  const lines = [
    "",
    "================================================================",
    "[ALIGN APPROVAL - SOFTWARE KEY (NOT TOUCH ID)]",
    "This approval uses a local Ed25519 software key on disk.",
    "----------------------------------------------------------------",
    challenge.statement,
    "----------------------------------------------------------------",
  ];
  if (challenge.detail !== undefined) {
    const { detail } = challenge, long = detail.split("\n").length, unseen = unseenNote(detail);
    if (long <= SHOWN_LINES && detail.length <= SHOWN_CHARS) lines.push(exactContent(detail, columns));
    else {
      // What a request to a person is, how large, and which files are in it is on the screen before anything is typed.
      if (challenge.kind === "person_rule") lines.push(marked(detail.split(SENT_TEXT, 1)[0], columns));
      lines.push(`Type 'v' to view exact content (${long} lines).${unseen ? ` ${unseen}` : ""}`);
    }
  }
  lines.push(`Choices: ${choicesText} | cancel`);
  lines.push(`Confirmation code: ${code}`);
  lines.push(`Type '${exampleChoice} ${code}' to approve, or 'cancel': `);
  return lines.join("\n");
}

function parseConfirmationInput(
  line: string,
  allowedChoices: readonly DecisionChoice[],
  expectedCode: string,
): { readonly action: "view" } | { readonly action: "cancel" } | { readonly action: "approve"; readonly choice: DecisionChoice } | { readonly action: "invalid" } {
  const trimmed = line.trim();
  if (!trimmed) return { action: "invalid" };
  const lower = trimmed.toLowerCase();
  if (lower === "v" || lower === "view") return { action: "view" };
  if (lower === "cancel" || lower === "c" || lower === "n" || lower === "no" || lower === "q" || lower === "quit") {
    return { action: "cancel" };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 2) return { action: "invalid" };
  const choice = parts[0].toLowerCase() as DecisionChoice;
  if (!allowedChoices.includes(choice)) return { action: "invalid" };
  if (!codesEqual(parts[1], expectedCode)) return { action: "invalid" };
  return { action: "approve", choice };
}

/** Sign a v: 2 decision payload with raw 64-byte Ed25519 and strict assurance: "software-key". */
export function signSoftwareDecision(
  privateKey: KeyObject,
  deviceId: string,
  challenge: Challenge,
  decision: DecisionChoice,
  decidedAt: number,
): SignedDecision {
  const payload = canonicalJson({
    v: 2,
    assurance: "software-key",
    kind: challenge.kind,
    challenge_id: challenge.id,
    nonce: challenge.nonce,
    statement_sha256: challenge.statementSha256,
    decision,
    device_id: deviceId,
    policy_rev: challenge.policyRev,
    decided_at: decidedAt,
    helper_version: TTY_HELPER_VERSION,
  });
  const sig = sign(null, Buffer.from(payload, "utf8"), privateKey);
  if (sig.length !== 64) throw new Error("Ed25519 signature must be 64 bytes");
  return Object.freeze({ payload, signature: sig.toString("base64") });
}

/** What the person is told when the background service on Linux or over SSH has no terminal to ask in. */
export function headlessHandoffMessage(id: string, passkeyUrl?: string): string {
  const base = `Approval needed. Run \`align approve ${id}\` in your own terminal on the machine Align runs on, within two minutes`;
  return passkeyUrl ? `${base} or open ${passkeyUrl} to approve with a passkey.` : `${base}.`;
}

// ---- Production HelperPort -------------------------------------------------------------------------------------

/**
 * Cross-OS interactive TTY software-key HelperPort.
 * Never reads process.stdin, refuses agent-controlled shells via agentMayRead, enforces a random 6-char challenge
 * code, encrypts the Ed25519 key with scrypt (N=32768) + AES-256-GCM at mode 0600 (O_NOFOLLOW), and always signs
 * v: 2 payloads with assurance: "software-key".
 */
export function ttySoftwareHelper(options: TtySoftwareHelperOptions): HelperPort {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const openTty = options.openTty ?? openDevTty;
  const generateCode = options.generateCode ?? generateChallengeCode;
  const allowUnencrypted = Boolean(options.allowUnencrypted);

  async function runInteractive(
    challenge: Challenge,
    mode: "enroll" | "decide",
  ): Promise<{ readonly status: "approved"; readonly choice: DecisionChoice; readonly session: TtySession; readonly signal: AbortSignal; readonly window: WindowTiming } |
    { readonly status: "cancelled" | "timeout" | "unavailable"; readonly window?: WindowTiming; readonly reason?: "no_terminal" }> {
    const noTerminal = { status: "unavailable", reason: "no_terminal" } as const;
    if (!challengeValid(challenge)) return { status: "unavailable" };
    if (mode === "enroll" && (challenge.kind !== "enroll" || challenge.choices.length !== 1 || challenge.choices[0] !== "always")) {
      return { status: "unavailable" };
    }
    const remaining = challenge.expiresAt - now();
    if (remaining <= 0) return { status: "timeout" };

    // Refuse agent-controlled shells before even prompting.
    if (agentMayRead(true, env)) return noTerminal;

    const session = openTty();
    if (!session) return noTerminal;
    if (agentMayRead(session.isTTY, env)) {
      session.close();
      return noTerminal;
    }

    const shownAt = now();
    const window: WindowTiming = Object.freeze({ shownAt, activeAt: shownAt });
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, Math.min(remaining, MAX_WINDOW_MS));
    timer.unref?.();

    const code = generateCode(), columns = session.columns || 80;
    let invalidAttempts = 0;

    try {
      session.write(renderPromptBox(challenge, code, columns));
      while (!timedOut) {
        if (challenge.expiresAt - now() <= 0) {
          timedOut = true;
          break;
        }
        const line = await session.readLine({ signal: ac.signal });
        if (timedOut || ac.signal.aborted) break;
        if (line === null) {
          session.close();
          return { status: "cancelled", window };
        }
        const parsed = parseConfirmationInput(line, challenge.choices, code);
        if (parsed.action === "view") {
          if (challenge.detail !== undefined) {
            session.write(`\n${exactContent(challenge.detail, columns)}\n> `);
          } else {
            session.write("No additional content for this challenge.\n> ");
          }
          continue;
        }
        if (parsed.action === "cancel") {
          session.close();
          return { status: "cancelled", window };
        }
        if (parsed.action === "approve") {
          clearTimeout(timer);
          return { status: "approved", choice: parsed.choice, session, signal: ac.signal, window };
        }
        invalidAttempts += 1;
        if (invalidAttempts >= MAX_ATTEMPTS) {
          session.write("Too many invalid responses. Approval cancelled.\n");
          session.close();
          return { status: "cancelled", window };
        }
        session.write(`Invalid choice or code. Enter '<choice> ${code}' or 'cancel': `);
      }
      session.close();
      return { status: "timeout", window };
    } catch {
      clearTimeout(timer);
      session.close();
      return { status: "unavailable", window };
    }
  }

  async function obtainPassphrase(
    session: TtySession,
    signal: AbortSignal,
    mode: "enroll" | "unlock",
  ): Promise<string | null> {
    if (options.passphraseProvider) {
      const supplied = await options.passphraseProvider(mode);
      return typeof supplied === "string" && supplied.length > 0 ? supplied : null;
    }
    session.write(mode === "enroll"
      ? "Choose a passphrase to encrypt this software approval key: "
      : "Enter passphrase to unlock software approval key: ");
    const pass = await session.readLine({ hidden: true, signal });
    if (pass === null || pass.length === 0) return null;
    return pass;
  }

  return Object.freeze({
    async enroll(challenge: Challenge): Promise<EnrollOutcome> {
      const prompt = await runInteractive(challenge, "enroll");
      if (prompt.status !== "approved") {
        if (prompt.status === "unavailable" && options.onHeadless) {
          const delegated = await options.onHeadless(challenge, "enroll");
          if (delegated && "status" in delegated && delegated.status === "enrolled") return delegated as EnrollOutcome;
        }
        return { status: prompt.status, ...(prompt.window ? { window: prompt.window } : {}) };
      }
      const { session, signal, window } = prompt;
      try {
        if (challenge.expiresAt - now() <= 0) return { status: "timeout", window };
        let passphrase: string | null = null;
        if (!allowUnencrypted) {
          passphrase = await obtainPassphrase(session, signal, "enroll");
          if (!passphrase) return { status: signal.aborted ? "timeout" : "cancelled", window };
        }
        if (challenge.expiresAt - now() <= 0) return { status: "timeout", window };
        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const publicKeyEncoded = encodeEd25519PublicKey(publicKey);
        const deviceId = ed25519DeviceId(publicKeyEncoded);
        const envelope: SoftwareKeyEnvelope = passphrase
          ? encryptSoftwareKey(privateKey, publicKeyEncoded, deviceId, passphrase)
          : Object.freeze({
            v: 1,
            alg: "ed25519",
            kdf: "none",
            private_key_pkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
            public_key: publicKeyEncoded,
            device_id: deviceId,
          });
        writeSoftwareKeyFile(options.keyPath, envelope);
        const decision = signSoftwareDecision(privateKey, deviceId, challenge, "always", now());
        return { status: "enrolled", deviceId, publicKeyX963: publicKeyEncoded, decision, window };
      } catch {
        return { status: "unavailable", window };
      } finally {
        session.close();
      }
    },

    async decide(challenge: Challenge): Promise<HelperOutcome> {
      const envelope = readSoftwareKeyFile(options.keyPath);
      if (!envelope) return { status: "unavailable" };

      const prompt = await runInteractive(challenge, "decide");
      if (prompt.status !== "approved") {
        // Only a request that was never shown goes to another terminal, and what is answered there is the answer.
        if (prompt.status === "unavailable" && !prompt.window && options.onHeadless && challengeValid(challenge)) {
          const delegated = await options.onHeadless(challenge, "decide");
          if (delegated && delegated.status !== "enrolled") return delegated;
        }
        return { status: prompt.status, ...(prompt.window ? { window: prompt.window } : {}), ...(prompt.reason ? { reason: prompt.reason } : {}) };
      }
      const { choice, session, signal, window } = prompt;
      try {
        if (challenge.expiresAt - now() <= 0) return { status: "timeout", window };
        let unlocked: ReturnType<typeof unlockSoftwareKey> = null;
        if (envelope.kdf === "none") {
          unlocked = unlockSoftwareKey(envelope);
        } else {
          for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const passphrase = await obtainPassphrase(session, signal, "unlock");
            if (!passphrase) {
              return { status: signal.aborted ? "timeout" : "cancelled", window };
            }
            unlocked = unlockSoftwareKey(envelope, passphrase);
            if (unlocked) break;
            if (options.passphraseProvider) break;
            session.write("Incorrect passphrase.\n");
          }
        }
        if (!unlocked) return { status: "cancelled", window };
        if (challenge.expiresAt - now() <= 0) return { status: "timeout", window };
        const decision = signSoftwareDecision(unlocked.privateKey, unlocked.deviceId, challenge, choice, now());
        return { status: "decided", decision, window };
      } catch {
        return { status: "unavailable", window };
      } finally {
        session.close();
      }
    },
  });
}
