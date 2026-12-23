// Where align-d listens and where every hook client connects. On macOS and Linux that is the Unix socket
// <home>/supervise.sock, the value paths.ts layout() gives (paths.ts:52, through ipcEndpoint). On Windows it is a named
// pipe, \\.\pipe\align-supervise-<16 hex>, where the hex is the first 16 hex digits of
// sha256(realpath(home) + "\0" + salt) and the salt is a random value kept in <home>/ipc-salt (PLAN D29, B6, B9).
//
// Windows: the server proves it holds the salt (DECISIONS-RUN2 D40). The pipe namespace is shared by every user on a
// Windows machine, and once align-d has listened any local user can list \\.\pipe\ and read the name; the salt is
// never rotated, so another user who copied the name could create the pipe while align-d is stopped. So on an Align
// pipe name (and only there; a socket path is untouched) every connection starts with a handshake before any HTTP:
// - the client sends a fresh random nonce of NONCE_BYTES (32) bytes;
// - align-d answers with PROOF_BYTES (32) bytes, HMAC-SHA256 keyed with the salt text (the 64 hex digits of ipc-salt)
//   over the nonce, and then serves HTTP on the same connection;
// - the client compares the answer with crypto.timingSafeEqual. A peer that closes, answers wrongly, sends more than
//   the 32 bytes, or does not answer in time is "Align is not running here": the connection is destroyed and the
//   caller gets an error with code ECONNREFUSED (and a `proof` field), so every caller takes the path it already takes
//   when align-d is unreachable. No hook payload and no /ui request is ever written to a peer that has not proved
//   itself, because endpoint.ts requestOptions hands the HTTP client the connection only after the proof.
// Time limits. The handshake has its own limit, counted from the connect call: IPC_PROOF_TIMEOUT_MS (50 ms) for the
// hook clients, whose whole request has OBSERVATION_TIMEOUT_MS = 75 ms (workspace-hook.ts:9), so 25 ms of that budget
// stay for the HTTP exchange; when a hook request has a longer wait (a mirrored lock, a Stop that reads the Proof
// Gate), ipcProofLimit gives the proof that wait minus the same 25 ms. CLI clients (align top, doctor, brief, the
// remote and wake commands) use IPC_PROOF_CLI_TIMEOUT_MS (1000 ms) through requestOptions. align-d waits
// SERVER_NONCE_WAIT_MS (1000 ms) for a client's nonce and then drops the connection.
// Where the client gets the salt: ipcEndpoint reads ipc-salt to make the name, and remembers the salt for that name in
// this process (at most SALT_MEMO_MAX names). requestOptions, probeIpc and listenIpc look the name up there, or take
// the salt as an argument. A client that has a pipe name but never read the salt (the MCP shim of a custom stdio
// adapter bakes the name, install/unified.ts adapterShimText) cannot check the proof, so it treats the pipe as
// unreachable; the win32 shim therefore calls ipcEndpoint(<home>, "win32") first (unified.ts writes that line on
// win32 only, so the POSIX shim text is unchanged).
// "Already running" (listenIpc on EADDRINUSE, probeIpc, the installer) runs the same proof against the process that
// holds the name: a proof that passes is "Supervision is already running at <pipe>"; one that fails is a different
// error saying another process holds the Align pipe name, and probeIpc answers "unproven".
//
// What is still open on Windows. The salt keeps the name from other users only while the home is private to the
// person. DECISIONS-RUN2 D41 makes align-d and `align supervise install` refuse a win32 home that is not inside the
// user profile or local application data folder, or whose access list read-back is not ok (platform/perms.ts
// checkSupervisionHome); D42 reads the access list back after icacls. With a home only the person can read, another
// user cannot learn the salt, so cannot answer the proof. Node's pipe client (libuv) opens the pipe without
// SECURITY_SQOS_PRESENT, which Windows treats as the impersonation level, so a squatting server under an account that
// holds SeImpersonatePrivilege could act as the person for the moment the client is connected; the handshake ends the
// connection when the proof fails but cannot undo what such a server does in that moment. That is from libuv's
// pipe.c as we understand it. None of the Windows paths in this module were run on a Windows machine: the handshake
// was driven on macOS with fakes and a real http.Server on a Unix socket (mc-platform-ipc).
//
// Salt size: D29 says "16 random bytes", but B6 (the shared contract) and pr6.md 2.4 and 6.10 say 64 hex, a 256-bit
// salt. This module follows B6: 32 random bytes written as 64 lowercase hex.
//
// This module imports only node: builtins (mc-platform-ipc checks the import lines), so hook clients that call
// ipcEndpoint load nothing else. node:net is loaded lazily, only inside the functions that connect or listen. The fs
// calls go through the default fs object (fs.lstatSync, not a named import), so a test can spy on them with
// mock.method; net is used the same way (net.createConnection), so a test can point a pipe name at a Unix socket.
//
// Builder decisions (beyond what PLAN pins):
// - ipcEndpoint's `create` defaults to false. With `create: true` a missing salt is made the same exclusive way
//   ensureIpcSalt makes it, without the perms call.
// - The salt is written to a private temp file in the home first (flag "wx", mode 0600) and then hard linked to
//   ipc-salt, which fails with EEXIST if another process made ipc-salt first. So ipc-salt is never seen empty or half
//   written, and two processes creating it at once agree on one salt. On a file system without hard links the salt
//   is written in place instead (exclusive create, then write).
// - The Windows name is made from the home's real path as Windows stores it (fs.realpathSync.native: links,
//   junctions, 8.3 short names, letter case), folded to lower case as platform/os.ts pathKey does, so two spellings of
//   one folder give one pipe. PLAN writes this as realpathOrSelf(home); the case fold is added because Windows paths
//   ignore case and the daemon and hook clients get the home from different places.
// - A salt file that cannot be read or is not 64 lowercase hex (one trailing newline is allowed) is never replaced:
//   ipcEndpoint then returns the "unset" name, and ensureIpcSalt throws a plain error. The salt is never rotated.
// - When ipc-salt cannot be used or made, the advice is to run align supervise install again, never only to start
//   Align again. A new salt means a new pipe name, and only install rewrites the MCP shim of a custom stdio adapter,
//   which holds the name as a fixed string (unified.ts adapterShimText, unified.ts:143).
// - The "unset" name never passes isPrivateEndpoint, so a client that checks the endpoint before connecting (the hook
//   clients through isPrivateSocket, endpoint.ts, and ui/client.ts) does not connect to it, probeIpc answers "absent"
//   for it without connecting, and listenIpc refuses to listen on it with a message that names the missing salt file.
// - probeIpc answers "listening" on connect (on a pipe: on a passing proof), "unproven" when a pipe answers but its
//   proof fails, "absent" on ENOENT, "stale" on ECONNREFUSED, and "error" for anything else or when the time runs out
//   (default 500 ms, the same limit listenPrivate used, daemon.ts:374-415).
// - The proof's HMAC key is the 64 hex characters of the salt as text (what ipc-salt holds, without the newline), so
//   both sides use the same bytes whichever way they read the file.
//
// PR 6 wiring for align-d (C4, daemon.ts): on win32 the endpoint depends on ipc-salt, and layout(home).socket is
// computed when layout() runs, which in startDaemon is before ensureHome and so before ensureIpcSalt. On a home with no
// salt yet that value is the "unset" name, and listenIpc refuses it. startDaemon must therefore work the endpoint out
// again after ensureIpcSalt, for example `const endpoint = platform === "win32" ? ipcEndpoint(lay.home, "win32") :
// lay.socket` (which also remembers the salt for listenIpc), and use that one value for the pid probe, listenIpc and
// /health socketPath. `align supervise up` must print the endpoint startDaemon used.
import crypto from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";

/** The start of every Align pipe name on Windows: \\.\pipe\align-supervise- */
export const PIPE_PREFIX = "\\\\.\\pipe\\align-supervise-";

/** The name ipcEndpoint gives on win32 when there is no usable salt. No client accepts it and it is never listened on. */
const UNSET_PIPE = PIPE_PREFIX + "unset";

/** The one pipe shape Align makes: a local pipe (\\.\, never \\server\) with exactly 16 lowercase hex digits. */
const PIPE_NAME = /^\\\\\.\\pipe\\align-supervise-[a-f0-9]{16}$/;

const SOCKET_NAME = "supervise.sock";
const SALT_FILE = "ipc-salt";
const SALT_BYTES = 32;
/** 64 lowercase hex digits, and at most one trailing newline (a file someone wrote back with an editor). */
const SALT_TEXT = /^([a-f0-9]{64})(?:\r?\n)?$/;
/** A salt as the proof uses it: exactly 64 lowercase hex digits. */
const SALT_VALUE = /^[a-f0-9]{64}$/;
/** A salt file larger than this is not one Align wrote; it is not read. */
const SALT_FILE_MAX_BYTES = 128;
const PROBE_TIMEOUT_MS = 500;

/** Bytes of the client's nonce. D40 asks for 16 or more. */
const NONCE_BYTES = 32;
/** Bytes of align-d's answer: one HMAC-SHA256. */
const PROOF_BYTES = 32;
/** How long a hook client waits for align-d's proof, counted from the connect call (75 ms budget, 25 ms kept). */
export const IPC_PROOF_TIMEOUT_MS = 50;
/** How long a CLI client waits for align-d's proof, counted from the connect call. */
export const IPC_PROOF_CLI_TIMEOUT_MS = 1000;
/** Part of a hook request's time kept for the HTTP exchange after the proof. */
const HTTP_RESERVE_MS = 25;
/** How long align-d waits for a client's nonce before it drops the connection. */
const SERVER_NONCE_WAIT_MS = 1000;
/** How many pipe names this process remembers a salt for (one per supervision home it talked to). */
const SALT_MEMO_MAX = 32;

/** Why a pipe did not prove itself: closed early, a wrong answer, no answer in time, or this process has no salt for it. */
export type IpcProofFailure = "missing" | "wrong" | "late" | "no-salt";

/** What probeIpc reports for an endpoint. */
export type IpcProbe = "listening" | "unproven" | "absent" | "stale" | "error";

/**
 * "bad": an ipc-salt file is there but cannot be used (Align leaves it alone). "failed": Align could not create one,
 * and no ipc-salt file was left behind.
 */
type SaltRead = { kind: "ok"; salt: string } | { kind: "absent" } | { kind: "bad"; why: string } | { kind: "failed"; why: string };

/** Pipe name to the salt it was made from, filled by ipcEndpoint. Oldest entries go first when it is full. */
const knownSalts = new Map<string, string>();

function remember(pipe: string, salt: string): void {
  knownSalts.delete(pipe);
  knownSalts.set(pipe, salt);
  while (knownSalts.size > SALT_MEMO_MAX) knownSalts.delete(knownSalts.keys().next().value as string);
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && code ? code : "unknown error";
}

/** Reads <home>/ipc-salt. A link, a folder, an oversized file or text that is not 64 hex is "bad", never trusted. */
function readSalt(file: string): SaltRead {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return { kind: "absent" };
    if (!st.isFile()) return { kind: "bad", why: "it is not a regular file" };
    if (st.size > SALT_FILE_MAX_BYTES) return { kind: "bad", why: "it is larger than a salt" };
    const m = SALT_TEXT.exec(fs.readFileSync(file, "utf8"));
    return m ? { kind: "ok", salt: m[1] } : { kind: "bad", why: "it does not hold 64 lowercase hex digits" };
  } catch (err) {
    if (errCode(err) === "ENOENT") return { kind: "absent" };
    return { kind: "bad", why: `it could not be read (${errCode(err)})` };
  }
}

/** Removes a file this module made, ignoring any failure (a leftover temp file is never read as a salt). */
function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* nothing more to do */
  }
}

/**
 * Writes salt into a new file at target: exclusive create (flag "wx", mode 0600), then one write. A file this call
 * created but could not fill is removed again. Returns null on success, else the error code and plain words.
 */
function writeNewFile(target: string, salt: string): { code: string; why: string } | null {
  let fd: number;
  try {
    fd = fs.openSync(target, "wx", 0o600);
  } catch (err) {
    return { code: errCode(err), why: `creating it failed (${errCode(err)})` };
  }
  try {
    fs.writeFileSync(fd, salt);
    fs.closeSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed, or closing failed: the file is removed either way */
    }
    removeQuietly(target);
    return { code: errCode(err), why: `writing it failed (${errCode(err)})` };
  }
  return null;
}

/**
 * Makes <home>/ipc-salt if it is missing, and never overwrites one that is there: an existing file's value is read
 * and returned instead (or reported "bad"). The new salt is written in full to a private temp file in the home and
 * then hard linked to ipc-salt; the link fails with EEXIST when another process made ipc-salt first, and that
 * process's salt is read and returned. So a reader never sees an empty or partly written ipc-salt. On a file system
 * that has no hard links, ipc-salt is written in place (exclusive create, then write).
 */
function createSalt(file: string): SaltRead {
  // Two rounds: the second covers an ipc-salt that another process made (or removed) while this one was creating it.
  for (let round = 0; round < 2; round++) {
    const existing = readSalt(file);
    if (existing.kind !== "absent") return existing;
    const salt = crypto.randomBytes(SALT_BYTES).toString("hex");
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const wrote = writeNewFile(temp, salt);
    if (wrote) return { kind: "failed", why: wrote.why };
    let linkCode: string | null = null;
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      linkCode = errCode(err);
    }
    removeQuietly(temp);
    if (linkCode === null) return { kind: "ok", salt };
    if (linkCode === "EEXIST") continue;
    // No hard links here (for example a FAT or network folder): write ipc-salt in place.
    const direct = writeNewFile(file, salt);
    if (!direct) return { kind: "ok", salt };
    if (direct.code === "EEXIST") continue;
    return { kind: "failed", why: direct.why };
  }
  const last = readSalt(file);
  return last.kind === "absent" ? { kind: "failed", why: "it was removed while Align was making it" } : last;
}

/**
 * The text a Windows pipe name is made from: the home's real path as Windows stores it (fs.realpathSync.native, which
 * resolves links, junctions, 8.3 short names and letter case), or the path as given when that fails, folded to lower
 * case because Windows paths ignore case (as platform/os.ts pathKey does). So C:\Users\SampleUser\.align-local and
 * c:\users\sampleuser\.align-local give one pipe.
 */
function realpathOrSelf(home: string): string {
  let real = home;
  try {
    real = fs.realpathSync.native(home);
  } catch {
    /* the path as given */
  }
  return real.toLowerCase();
}

/**
 * The endpoint align-d listens on for this home. darwin and linux: path.join(home, "supervise.sock"), with no file
 * system call. win32: PIPE_PREFIX + 16 hex of sha256(realpathOrSelf(home) + "\0" + salt), the salt read from
 * <home>/ipc-salt, and the salt is remembered for that name in this process so requestOptions, probeIpc and listenIpc
 * can run the D40 proof; when the salt is missing (and `create` is not set) or cannot be used, PIPE_PREFIX + "unset",
 * which no client accepts and which is never listened on. Never throws.
 */
export function ipcEndpoint(home: string, platform: NodeJS.Platform = process.platform, o: { create?: boolean } = {}): string {
  if (platform !== "win32") return path.join(home, SOCKET_NAME);
  const file = path.join(home, SALT_FILE);
  const got = o.create ? createSalt(file) : readSalt(file);
  if (got.kind !== "ok") return UNSET_PIPE;
  const hex = crypto.createHash("sha256").update(realpathOrSelf(home) + "\0" + got.salt).digest("hex");
  const pipe = PIPE_PREFIX + hex.slice(0, 16);
  remember(pipe, got.salt);
  return pipe;
}

/**
 * Makes sure <home>/ipc-salt exists and returns its 64 hex. Called at daemon start and by the installer only. Creates
 * the file once (exclusive, 0600) and never rotates it: a second call returns the same value and writes nothing. Each
 * call passes the file to perms.secureFile once (0600 on macOS and Linux; on Windows the file inherits the home's
 * access list). Throws a plain error, and leaves the file as it is, when the salt there cannot be used; throws a
 * different plain error when the file could not be created (nothing is left behind then).
 *
 * Order for callers (PR 6 wiring): on win32 the pipe name depends on this file, so work out the endpoint after this
 * call, with ipcEndpoint(home, "win32") (or ipcEndpoint(home, "win32", { create: true })). An endpoint computed
 * before the salt existed, such as a layout(home).socket taken at the top of startDaemon on a fresh home, is the
 * "unset" name, and listenIpc refuses it.
 */
export function ensureIpcSalt(home: string, perms: { secureFile(file: string): void }): string {
  const file = path.join(home, SALT_FILE);
  const got = createSalt(file);
  if (got.kind === "failed") {
    throw new Error(`Align could not make the file ${file}: ${got.why}. Check that the folder exists and that you can write to it, then run align supervise install again.`);
  }
  if (got.kind !== "ok") {
    const why = got.kind === "bad" ? got.why : "it is missing";
    throw new Error(`Align could not use the file ${file}: ${why}. Align does not replace this file; remove it, then run align supervise install again.`);
  }
  perms.secureFile(file);
  return got.salt;
}

/** Whether a value is an Align pipe name (the only endpoints the D40 proof applies to). */
export function isAlignPipe(endpoint: unknown): endpoint is string {
  return typeof endpoint === "string" && PIPE_NAME.test(endpoint);
}

/**
 * Whether an endpoint is one a hook client may talk to. On macOS and Linux this is the check isPrivateSocket made
 * (endpoint.ts, which now calls this): a socket owned by this user with no group or other bits. On Windows only the
 * exact Align pipe shape passes: \\.\pipe\align-supervise- and 16 lowercase hex digits (never \\server\pipe\..., never
 * another name). On Windows that is a shape check only; who holds the name is settled by the D40 proof on connect.
 */
export function isPrivateEndpoint(endpoint: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return isAlignPipe(endpoint);
  const socket = fs.lstatSync(endpoint, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  return !!socket?.isSocket() && (uid === undefined || socket.uid === uid) && !(socket.mode & 0o077);
}

/**
 * The time a hook client gives the proof when its whole request may take totalMs: totalMs less the 25 ms kept for the
 * HTTP exchange, and never less than IPC_PROOF_TIMEOUT_MS (so 50 ms on the 75 ms budget).
 */
export function ipcProofLimit(totalMs: number): number {
  return Number.isFinite(totalMs) ? Math.max(IPC_PROOF_TIMEOUT_MS, Math.floor(totalMs) - HTTP_RESERVE_MS) : IPC_PROOF_TIMEOUT_MS;
}

/** The answer align-d gives a nonce: HMAC-SHA256 keyed with the salt text. */
function proofFor(salt: string, nonce: Buffer): Buffer {
  return crypto.createHmac("sha256", salt).update(nonce).digest();
}

const PROOF_WORDS: Record<IpcProofFailure, string> = {
  missing: "it closed the connection without proving it is Align's background service",
  wrong: "it did not prove it is Align's background service (its answer was wrong)",
  late: "it did not prove it is Align's background service in time",
  "no-salt": "Align has not read the ipc-salt for this pipe, so it cannot check who is there",
};

/** An error for a failed proof. Its code is ECONNREFUSED so every caller treats it as align-d being unreachable. */
function proofError(pipe: string, kind: IpcProofFailure): NodeJS.ErrnoException & { proof: IpcProofFailure } {
  const err = new Error(`Align is not running at ${pipe}: ${PROOF_WORDS[kind]}.`) as NodeJS.ErrnoException & { proof: IpcProofFailure };
  err.code = "ECONNREFUSED";
  err.proof = kind;
  return err;
}

/** The salt to prove a pipe with: the one given (when it is 64 hex), else the one ipcEndpoint remembered, else null. */
function saltFor(pipe: string, given: string | undefined): string | null {
  if (given !== undefined) return SALT_VALUE.test(given) ? given : null;
  return knownSalts.get(pipe) ?? null;
}

/**
 * Connects to pipe and checks the D40 proof before anything else is written: sends a fresh nonce, reads exactly
 * PROOF_BYTES, compares with timingSafeEqual. Resolves with the connection, ready for HTTP; rejects with the connect
 * error as it came (ENOENT when nothing is there), or with a proof error (code ECONNREFUSED, `proof` set) when the
 * peer closes, answers wrongly, sends more than the proof, does not answer within limitMs, or salt is null (then the
 * connection is closed as soon as it opens, and nothing is sent). When the connection itself does not open within
 * limitMs the error has code ETIMEDOUT and no `proof`. A failed connection is destroyed.
 */
async function openProven(pipe: string, salt: string | null, limitMs: number): Promise<Duplex> {
  const { default: net } = await import("node:net");
  return new Promise<Duplex>((resolve, reject) => {
    let socket: ReturnType<typeof net.createConnection>;
    try {
      socket = net.createConnection(pipe);
    } catch (err) {
      reject(err);
      return;
    }
    const nonce = crypto.randomBytes(NONCE_BYTES);
    let done = false;
    let connected = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("readable", onReadable);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
    };
    const drop = (err: Error) => {
      if (done) return;
      done = true;
      cleanup();
      // The connection is thrown away; an error it reports while closing must not become an uncaught exception.
      socket.on("error", () => {});
      socket.destroy();
      reject(err);
    };
    const fail = (kind: IpcProofFailure) => drop(proofError(pipe, kind));
    const onError = (err: Error) => drop(err);
    const onEnd = () => fail("missing");
    const onConnect = () => {
      connected = true;
      if (salt === null) fail("no-salt");
      else socket.write(nonce);
    };
    const onReadable = () => {
      if (done) return;
      const answer = socket.read(PROOF_BYTES) as Buffer | null;
      if (answer === null) return;
      if (answer.length !== PROOF_BYTES || socket.readableLength > 0) {
        fail(answer.length < PROOF_BYTES ? "missing" : "wrong");
        return;
      }
      if (salt === null || !crypto.timingSafeEqual(answer, proofFor(salt, nonce))) {
        fail("wrong");
        return;
      }
      done = true;
      cleanup();
      resolve(socket);
    };
    // Before the connection opens, running out of time is a plain timeout (nothing answered); after, a late proof.
    const timer = setTimeout(() => {
      if (connected) fail("late");
      else drop(Object.assign(new Error(`Align could not connect to ${pipe} within ${limitMs} ms.`), { code: "ETIMEDOUT" }));
    }, limitMs);
    socket.once("connect", onConnect);
    socket.on("readable", onReadable);
    socket.on("error", onError);
    socket.once("end", onEnd);
  });
}

/**
 * A connection to an Align pipe that has passed the D40 proof, for an HTTP client (endpoint.ts requestOptions uses it
 * as its agent's createConnection). o.salt: the 64 hex salt, else the one ipcEndpoint remembered for this name; with
 * neither the pipe cannot be checked and the call rejects (proof "no-salt") without sending anything. o.timeoutMs:
 * the limit for connect and proof together (default IPC_PROOF_CLI_TIMEOUT_MS; a value that is not a positive finite
 * number uses the default). A name that is not an Align pipe rejects before connecting.
 */
export async function connectIpc(pipe: string, o: { salt?: string; timeoutMs?: number } = {}): Promise<Duplex> {
  if (!isAlignPipe(pipe)) throw Object.assign(new Error(`Not an Align pipe name: ${String(pipe)}`), { code: "ENOENT" });
  const limit = Number.isFinite(o.timeoutMs) && (o.timeoutMs as number) > 0 ? (o.timeoutMs as number) : IPC_PROOF_CLI_TIMEOUT_MS;
  return openProven(pipe, saltFor(pipe, o.salt), limit);
}

// The body below is daemon.ts listenPrivate (daemon.ts:374-415 now, 221-262 at base 03a2b324) moved verbatim; only
// net now comes from a lazy import.
async function listenPosix(server: Server, socketPath: string): Promise<void> {
  const { default: net } = await import("node:net");
  try {
    const existing = fs.lstatSync(socketPath);
    if (!existing.isSocket() || (process.getuid && existing.uid !== process.getuid())) {
      throw new Error(`Refusing to replace non-supervision socket path ${socketPath}`);
    }
    // Recover after an unclean shutdown only if nothing is listening and the
    // exact stale filesystem entry is still there after the probe.
    await new Promise<void>((resolve, reject) => {
      const probe = net.createConnection(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        reject(new Error(`Supervision is already running at ${socketPath}`));
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
        else reject(error);
      });
      probe.setTimeout(500, () => {
        probe.destroy();
        reject(new Error(`Could not check the existing socket at ${socketPath}`));
      });
    });
    const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
    if (current) {
      if (!current.isSocket() || current.ino !== existing.ino || current.ctimeMs !== existing.ctimeMs) {
        throw new Error(`Supervision socket changed while checking ${socketPath}`);
      }
      fs.unlinkSync(socketPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
}

/** Marks a server whose connections already pass through the proof, so a second listenIpc does not add another. */
const GATED = Symbol("align.ipc.proof");

type ConnectionListener = (socket: Duplex) => void;

/**
 * Answers one connection's nonce, then hands it on: reads exactly NONCE_BYTES (anything the client sent after them
 * stays buffered for the HTTP parser), writes the proof, and calls next. A connection that closes, errors or sends no
 * full nonce within SERVER_NONCE_WAIT_MS is destroyed and never reaches the HTTP server.
 */
function answerProof(socket: Duplex, salt: string, next: () => void): void {
  let done = false;
  const finish = (ok: boolean) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket.removeListener("readable", onReadable);
    socket.removeListener("error", onError);
    socket.removeListener("end", onEnd);
    if (!ok) {
      socket.on("error", () => {});
      socket.destroy();
    }
  };
  const onReadable = () => {
    if (done) return;
    const nonce = socket.read(NONCE_BYTES) as Buffer | null;
    if (nonce === null) return;
    if (nonce.length !== NONCE_BYTES) {
      finish(false);
      return;
    }
    finish(true);
    socket.write(proofFor(salt, nonce));
    next();
  };
  const onError = () => finish(false);
  const onEnd = () => finish(false);
  const timer = setTimeout(() => finish(false), SERVER_NONCE_WAIT_MS);
  socket.on("readable", onReadable);
  socket.on("error", onError);
  socket.once("end", onEnd);
}

/**
 * Puts the proof in front of every connection server accepts: the server's own "connection" listeners (http.Server's
 * parser among them) are taken off and called for a connection only after answerProof. Returns an undo for a listen
 * that failed. Listeners added to "connection" after this run before the proof.
 */
function gateConnections(server: Server, salt: string): () => void {
  const marked = server as Server & { [GATED]?: boolean };
  if (marked[GATED]) return () => {};
  const original = server.listeners("connection") as ConnectionListener[];
  server.removeAllListeners("connection");
  const gate = (socket: Duplex) => answerProof(socket, salt, () => {
    for (const listener of original) listener.call(server, socket);
  });
  server.on("connection", gate);
  marked[GATED] = true;
  return () => {
    server.removeListener("connection", gate);
    for (const listener of original) server.on("connection", listener);
    marked[GATED] = false;
  };
}

/** What listenIpc says when another process holds the pipe name and does not prove it belongs to this Align home. */
function squatterMessage(pipe: string): string {
  return (
    `Another process holds the Align pipe name ${pipe} and could not prove it belongs to this Align home, so it is not ` +
    "Align's background service. Align did not start. Restart the computer, or ask an administrator to find the " +
    "process that holds the pipe, then start Align again."
  );
}

/**
 * A Windows pipe is not a file: there is nothing to lstat, unlink or chmod, and a pipe is gone when its server closes.
 * libuv makes the first instance of the name, so when another process holds it listen fails with EADDRINUSE; the
 * holder is then asked for the D40 proof, and the error says which it is.
 */
async function listenPipe(server: Server, pipe: string, given: string | undefined): Promise<void> {
  if (pipe === UNSET_PIPE) {
    throw new Error(
      "Align has no pipe name to listen on yet: the ipc-salt file in its home folder is missing or cannot be used. " +
        "Run align supervise install, or start Align again.",
    );
  }
  if (!isAlignPipe(pipe)) {
    throw new Error(`Refusing to listen on a pipe name Align did not make: ${pipe}`);
  }
  const salt = saltFor(pipe, given);
  if (salt === null) {
    throw new Error(`Align cannot listen on ${pipe}: it has not read the ipc-salt for this pipe name. Run align supervise install again.`);
  }
  // The proof is in place before listen, so no connection reaches the HTTP server without it.
  const undo = gateConnections(server, salt);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error?.code !== "EADDRINUSE") {
          reject(error);
          return;
        }
        void probeIpc(pipe, PROBE_TIMEOUT_MS, { salt }).then((seen) => {
          reject(seen === "listening" ? new Error(`Supervision is already running at ${pipe}`, { cause: error }) : new Error(squatterMessage(pipe), { cause: error }));
        });
      };
      server.once("error", onError);
      server.listen(pipe, () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    undo();
    throw error;
  }
}

/**
 * Starts server on the endpoint. darwin and linux: replaces a stale socket left by an unclean stop, refuses a live
 * one ("Supervision is already running at <path>") and any path that is not this user's socket, then leaves the new
 * socket 0600. win32: puts the D40 proof in front of every connection and listens on the pipe with no file calls; a
 * pipe already in use gives "Supervision is already running at <pipe>" when its holder proves itself, else the
 * squatter error; the "unset" name (no usable ipc-salt), any name Align did not make, and a name whose salt is not
 * known (o.salt, else the one ipcEndpoint remembered) are refused. On win32 pass an endpoint computed after
 * ensureIpcSalt (see ensureIpcSalt), never one computed before the salt existed.
 */
export async function listenIpc(server: Server, endpoint: string, platform: NodeJS.Platform = process.platform, o: { salt?: string } = {}): Promise<void> {
  if (platform === "win32") return listenPipe(server, endpoint, o.salt);
  return listenPosix(server, endpoint);
}

/**
 * Whether something answers on an endpoint, by connecting to it (a liveness check that works for a socket and a
 * pipe): "listening" when the connection opens (on an Align pipe name: when the holder passes the D40 proof),
 * "unproven" when an Align pipe answers but its proof fails or this process has no salt for it (o.salt, else the one
 * ipcEndpoint remembered; a proof that does not come within timeoutMs counts as failed), "absent" when nothing is
 * there (ENOENT), "stale" when a socket file is there but nothing listens (ECONNREFUSED), and "error" for any other
 * failure or when timeoutMs (default 500) passes before a connection opens. A Windows pipe
 * path that is not Align's pipe shape (such as the "unset" name) is "absent" without a connection. Never throws.
 */
export async function probeIpc(endpoint: string, timeoutMs: number = PROBE_TIMEOUT_MS, o: { salt?: string } = {}): Promise<IpcProbe> {
  if (typeof endpoint !== "string") return "error";
  // A Windows pipe path that is not Align's own pipe shape (the "unset" name, another name, \\server\pipe\...) is not
  // connected to: whoever holds such a name is not align-d, so the answer is that nothing Align made is there.
  if (endpoint.startsWith("\\\\") && !isAlignPipe(endpoint)) return "absent";
  // A socket timeout of 0 would mean no limit at all, so anything but a positive finite number falls back to 500 ms.
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : PROBE_TIMEOUT_MS;
  if (isAlignPipe(endpoint)) {
    try {
      const socket = await openProven(endpoint, saltFor(endpoint, o.salt), limit);
      socket.destroy();
      return "listening";
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { proof?: IpcProofFailure };
      if (e?.proof) return "unproven";
      return e?.code === "ENOENT" ? "absent" : e?.code === "ECONNREFUSED" ? "stale" : "error";
    }
  }
  const { default: net } = await import("node:net");
  return new Promise((resolve) => {
    let probe: ReturnType<typeof net.createConnection>;
    let done = false;
    const finish = (answer: IpcProbe) => {
      if (done) return;
      done = true;
      probe?.destroy();
      resolve(answer);
    };
    try {
      probe = net.createConnection(endpoint);
    } catch {
      finish("error");
      return;
    }
    probe.once("connect", () => finish("listening"));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error?.code === "ENOENT" ? "absent" : error?.code === "ECONNREFUSED" ? "stale" : "error");
    });
    probe.setTimeout(limit, () => finish("error"));
  });
}
