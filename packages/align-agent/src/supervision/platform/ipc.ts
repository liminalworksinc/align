// Where align-d listens and where every hook client connects. On macOS and Linux that is the Unix socket
// <home>/supervise.sock, exactly as paths.ts:39 names it today. On Windows it is a named pipe,
// \\.\pipe\align-supervise-<16 hex>, where the hex is the first 16 hex digits of
// sha256(realpath(home) + "\0" + salt) and the salt is a random value kept in <home>/ipc-salt (PLAN D29, B6, B9).
//
// What the salt does and does not do (Windows). The pipe namespace is shared by every user on a Windows machine, and
// this module cannot tell who runs a pipe server or who wrote ipc-salt (Node reports no owner for either there). So on
// Windows isPrivateEndpoint checks only the shape of the name; on macOS and Linux the socket's owner and mode are
// checked. The salt keeps the name from other users only while both of these hold:
// - The home is private to the person: inside the user profile, or limited by secureHomeAcl (platform/perms.ts). In a
//   home other users can write (for example a folder made directly under C:\, which inherits "Authenticated Users:
//   Modify"), another user can write ipc-salt before Align first starts and keep owning it. Align then uses that salt
//   (it never replaces one), so that user knows the name; and because ipcEndpoint reads the salt on every call, that
//   user can rewrite the file later and move hook clients to a new name while align-d runs. When secureHomeAcl fails
//   align-d only logs it (pr6.md 4.1 step 3), so such a home is not refused. Even when it succeeds, secureHomeAcl
//   removes only inherited entries: an explicit entry another account already has on the home, and the rights of a
//   home's owner, stay (platform/perms.ts header). So a home another user made, or added an entry to, stays open to
//   that user after { ok: true }.
// - align-d has not listened yet. Once it listens, any local user can list \\.\pipe\ and read the name, and because
//   the salt is never rotated (pr6.md 2.4) that name stays valid across restarts and reboots. Another user who copied
//   it can create the pipe while align-d is stopped (logged off, restarting, upgrading). Hook clients and `align top`
//   then connect to that user's server, which reads the hook traffic and writes the answers, and align-d fails to
//   listen with "Supervision is already running", which probeIpc and the installer also read as running.
// Node's pipe client (libuv) opens the pipe without SECURITY_SQOS_PRESENT, which Windows treats as the impersonation
// level, so such a server under an account that holds SeImpersonatePrivilege (service accounts do) can also act as the
// person. That is from libuv's pipe.c as we understand it; it was not checked on a Windows machine. PLAN "Known limits"
// does not list these cross-user cases yet, and pr6.md 6.10 says another user "cannot pre-create" the pipe. Closing
// them needs a PLAN decision (refuse a win32 home outside the profile, rotate the salt each time align-d starts, or
// have clients check a proof from the server). Until then this module claims no more than the above.
//
// Salt size: D29 says "16 random bytes", but B6 (the shared contract) and pr6.md 2.4 and 6.10 say 64 hex, a 256-bit
// salt. This module follows B6: 32 random bytes written as 64 lowercase hex.
//
// This module imports only node: builtins (mc-platform-ipc checks the import lines), so hook clients that call
// ipcEndpoint load nothing else. node:net is loaded lazily, only inside listenIpc and probeIpc. The fs calls go through
// the default fs object (fs.lstatSync, not a named import), so a test can spy on them with mock.method.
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
//   which holds the name as a fixed string (unified.ts adapterShimText bakes layout(home).socket into it).
// - The "unset" name never passes isPrivateEndpoint, so a client that checks the endpoint before connecting (the hook
//   clients through isPrivateSocket, and ui/client.ts) does not connect to it, probeIpc answers "absent" for it
//   without connecting, and listenIpc refuses to listen on it with a message that names the missing salt file.
// - probeIpc answers "listening" on connect, "absent" on ENOENT, "stale" on ECONNREFUSED, and "error" for anything
//   else or when the time runs out (default 500 ms, the same limit listenPrivate used).
//
// PR 6 wiring, which pr6.md 4.1 does not spell out: on win32 the endpoint depends on ipc-salt, and layout(home).socket
// (pr6.md 4.5) is computed when layout() runs, which in startDaemon is before ensureHome and so before ensureIpcSalt
// (4.1 step 3). On a home with no salt yet that value is the "unset" name, and listenIpc refuses it, so align-d would
// not start on its first run there. startDaemon must therefore work the endpoint out again after ensureIpcSalt, for
// example `const endpoint = platform === "win32" ? ipcEndpoint(lay.home, "win32") : lay.socket`, and use that one
// value for the pid probe (step 4), listenIpc (step 6) and /health socketPath (step 7). `align supervise up` (step 9)
// must print the endpoint startDaemon used, not a layout() value it took before startDaemon ran.
import crypto from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";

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
/** A salt file larger than this is not one Align wrote; it is not read. */
const SALT_FILE_MAX_BYTES = 128;
const PROBE_TIMEOUT_MS = 500;

/**
 * "bad": an ipc-salt file is there but cannot be used (Align leaves it alone). "failed": Align could not create one,
 * and no ipc-salt file was left behind.
 */
type SaltRead = { kind: "ok"; salt: string } | { kind: "absent" } | { kind: "bad"; why: string } | { kind: "failed"; why: string };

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
 * <home>/ipc-salt; when the salt is missing (and `create` is not set) or cannot be used, PIPE_PREFIX + "unset", which
 * no client accepts and which is never listened on. Never throws.
 */
export function ipcEndpoint(home: string, platform: NodeJS.Platform = process.platform, o: { create?: boolean } = {}): string {
  if (platform !== "win32") return path.join(home, SOCKET_NAME);
  const file = path.join(home, SALT_FILE);
  const got = o.create ? createSalt(file) : readSalt(file);
  if (got.kind !== "ok") return UNSET_PIPE;
  const hex = crypto.createHash("sha256").update(realpathOrSelf(home) + "\0" + got.salt).digest("hex");
  return PIPE_PREFIX + hex.slice(0, 16);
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

/**
 * Whether an endpoint is one a hook client may talk to. On macOS and Linux this is isPrivateSocket (endpoint.ts:18-22)
 * unchanged: a socket owned by this user with no group or other bits. On Windows only the exact Align pipe shape
 * passes: \\.\pipe\align-supervise- and 16 lowercase hex digits (never \\server\pipe\..., never another name).
 */
export function isPrivateEndpoint(endpoint: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return typeof endpoint === "string" && PIPE_NAME.test(endpoint);
  const socket = fs.lstatSync(endpoint, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  return !!socket?.isSocket() && (uid === undefined || socket.uid === uid) && !(socket.mode & 0o077);
}

// The body below is daemon.ts listenPrivate (daemon.ts:224-265 now, 221-262 at base 03a2b324) moved verbatim; only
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

/**
 * A Windows pipe is not a file: there is nothing to lstat, unlink or chmod, and a pipe is gone when its server closes.
 * libuv makes the first instance of the name, so when another process holds it listen fails with EADDRINUSE, which
 * is reported in plain words rather than letting a second server share the name.
 */
async function listenPipe(server: Server, pipe: string): Promise<void> {
  if (pipe === UNSET_PIPE) {
    throw new Error(
      "Align has no pipe name to listen on yet: the ipc-salt file in its home folder is missing or cannot be used. " +
        "Run align supervise install, or start Align again.",
    );
  }
  if (!isPrivateEndpoint(pipe, "win32")) {
    throw new Error(`Refusing to listen on a pipe name Align did not make: ${pipe}`);
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      reject(error?.code === "EADDRINUSE" ? new Error(`Supervision is already running at ${pipe}`, { cause: error }) : error);
    };
    server.once("error", onError);
    server.listen(pipe, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/**
 * Starts server on the endpoint. darwin and linux: replaces a stale socket left by an unclean stop, refuses a live
 * one ("Supervision is already running at <path>") and any path that is not this user's socket, then leaves the new
 * socket 0600. win32: listens on the pipe with no file calls; a pipe already in use gives "Supervision is already
 * running at <pipe>"; the "unset" name (no usable ipc-salt) and any name Align did not make are refused. On win32 pass
 * an endpoint computed after ensureIpcSalt (see ensureIpcSalt), never one computed before the salt existed.
 */
export async function listenIpc(server: Server, endpoint: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") return listenPipe(server, endpoint);
  return listenPosix(server, endpoint);
}

/**
 * Whether something answers on an endpoint, by connecting to it (a liveness check that works for a socket and a
 * pipe): "listening" when the connection opens, "absent" when nothing is there (ENOENT), "stale" when a socket file is
 * there but nothing listens (ECONNREFUSED), and "error" for any other failure or when timeoutMs (default 500) passes.
 * A Windows pipe path that is not Align's pipe shape (such as the "unset" name) is "absent" without a connection.
 * Never throws.
 */
export async function probeIpc(endpoint: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<"listening" | "absent" | "stale" | "error"> {
  if (typeof endpoint !== "string") return "error";
  // A Windows pipe path that is not Align's own pipe shape (the "unset" name, another name, \\server\pipe\...) is not
  // connected to: whoever holds such a name is not align-d, so the answer is that nothing Align made is there.
  if (endpoint.startsWith("\\\\") && !PIPE_NAME.test(endpoint)) return "absent";
  // A socket timeout of 0 would mean no limit at all, so anything but a positive finite number falls back to 500 ms.
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : PROBE_TIMEOUT_MS;
  const { default: net } = await import("node:net");
  return new Promise((resolve) => {
    let probe: ReturnType<typeof net.createConnection>;
    let done = false;
    const finish = (answer: "listening" | "absent" | "stale" | "error") => {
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
